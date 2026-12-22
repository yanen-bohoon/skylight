//! P1：VT 后台解析器。
//!
//! 串口 raw 页的 base64 解码、`vt100` 解析/重排，以及 SSH 终端字节/屏幕快照解析全部放到
//! 独立后台线程执行；UI 线程只消费不可变快照（行已按样式合并成 run）和串口 raw 结果，
//! 不再在前台做任何 VT 解析或 base64 解码。输入队列有界（命令数 + 字节数双上限），
//! 满时对必须送达的字节流施加背压（阻塞等待）而不是静默丢字节；切换会话/重连/resize
//! 通过带代次的 `Reset`/`Resize` 命令顺序执行，旧代次字节与旧结果被明确丢弃。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::{self, JoinHandle};

use base64::{Engine, engine::general_purpose::STANDARD};
use rune::Waker;

use crate::host_source::Json;

/// 输入命令数上限。
pub(crate) const VT_QUEUE_MAX_COMMANDS: usize = 128;
/// 输入字节上限（仅统计 Bytes/Snapshot 数据；串口单页 ≤ 32 KiB）。
pub(crate) const VT_QUEUE_MAX_BYTES: usize = 512 * 1024;
/// 后台每批最多处理的命令数，处理完一批就发布一次快照。
const VT_BATCH_COMMANDS: usize = 32;
/// 串口 raw 单页上限（与旧前台校验一致）。
const VT_RAW_PAGE_MAX_BYTES: usize = 32_768;

static NEXT_SNAPSHOT_REVISION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum VtColor {
    Default,
    Indexed(u8),
    Rgb(u8, u8, u8),
}

impl VtColor {
    fn from_vt(color: vt100::Color) -> Self {
        match color {
            vt100::Color::Default => Self::Default,
            vt100::Color::Idx(index) => Self::Indexed(index),
            vt100::Color::Rgb(r, g, b) => Self::Rgb(r, g, b),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct VtStyle {
    pub(crate) fg: VtColor,
    pub(crate) bg: VtColor,
    pub(crate) bold: bool,
}

/// 同一行里相邻同风格单元格合并成的片段；`cols` 是终端列宽（CJK 占 2 列）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct VtRun {
    pub(crate) text: String,
    pub(crate) cols: u16,
    pub(crate) style: VtStyle,
}

/// 不可变屏幕快照：UI 只读它来绘制、查询光标/应用光标键模式。
#[derive(Clone, Debug)]
pub(crate) struct VtSnapshot {
    pub(crate) revision: u64,
    pub(crate) rows: u16,
    pub(crate) cols: u16,
    pub(crate) alternate_screen: bool,
    pub(crate) hide_cursor: bool,
    pub(crate) cursor: (u16, u16),
    pub(crate) application_cursor: bool,
    rows_runs: Vec<Vec<VtRun>>,
}

impl VtSnapshot {
    pub(crate) fn blank(rows: u16, cols: u16) -> Self {
        let rows = rows.max(1);
        let cols = cols.max(1);
        let style = VtStyle {
            fg: VtColor::Default,
            bg: VtColor::Default,
            bold: false,
        };
        let runs = vec![vec![VtRun {
            text: " ".repeat(cols as usize),
            cols,
            style,
        }]];
        Self {
            revision: 0,
            rows,
            cols,
            alternate_screen: false,
            hide_cursor: true,
            cursor: (0, 0),
            application_cursor: false,
            rows_runs: (0..rows).map(|_| runs[0].clone()).collect(),
        }
    }

    pub(crate) fn row_runs(&self, row: u16) -> &[VtRun] {
        self.rows_runs
            .get(row as usize)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// 测试/诊断用：与旧 `vt100::Screen::contents()` 相同的可见文本（去行尾空格、去尾部空行）。
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn contents(&self) -> String {
        let mut lines: Vec<String> = self
            .rows_runs
            .iter()
            .map(|runs| {
                let mut line = String::new();
                for run in runs {
                    line.push_str(&run.text);
                }
                line.trim_end().to_string()
            })
            .collect();
        while lines.last().is_some_and(|line| line.is_empty()) {
            lines.pop();
        }
        lines.join("\n")
    }
}

fn snapshot_from_screen(screen: &vt100::Screen) -> VtSnapshot {
    let (rows, cols) = screen.size();
    let cursor = screen.cursor_position();
    let hide_cursor = screen.hide_cursor();
    let mut rows_runs = Vec::with_capacity(rows as usize);
    for row in 0..rows {
        let mut runs: Vec<VtRun> = Vec::new();
        let style_at = |col: u16| -> VtStyle {
            if let Some(cell) = screen.cell(row, col) {
                let mut fg = VtColor::from_vt(cell.fgcolor());
                let mut bg = VtColor::from_vt(cell.bgcolor());
                let inverse = cell.inverse() ^ (!hide_cursor && cursor == (row, col));
                if inverse {
                    std::mem::swap(&mut fg, &mut bg);
                }
                VtStyle {
                    fg,
                    bg,
                    bold: cell.bold(),
                }
            } else {
                VtStyle {
                    fg: VtColor::Default,
                    bg: VtColor::Default,
                    bold: false,
                }
            }
        };
        let mut col = 0u16;
        while col < cols {
            let start = col;
            let style = style_at(col);
            let mut text = String::new();
            while col < cols && style_at(col) == style {
                if let Some(cell) = screen.cell(row, col) {
                    if !cell.is_wide_continuation() {
                        let contents = cell.contents();
                        if contents.is_empty() {
                            text.push(' ');
                        } else {
                            text.push_str(contents);
                        }
                    }
                } else {
                    text.push(' ');
                }
                col += 1;
            }
            runs.push(VtRun {
                text,
                cols: col - start,
                style,
            });
        }
        rows_runs.push(runs);
    }
    VtSnapshot {
        revision: NEXT_SNAPSHOT_REVISION.fetch_add(1, Ordering::Relaxed),
        rows,
        cols,
        alternate_screen: screen.alternate_screen(),
        hide_cursor,
        cursor,
        application_cursor: screen.application_cursor(),
        rows_runs,
    }
}

/// 串口 raw 页在后台完成解码/解析后的结果（UI 据此推进 offset / 错误 / 归档缺失提示）。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct SerialRawOutcome {
    pub(crate) generation: u64,
    pub(crate) session_id: String,
    pub(crate) offset: u64,
    pub(crate) new_offset: u64,
    pub(crate) lost: f64,
    pub(crate) error: Option<String>,
}

enum VtCommand {
    Reset {
        generation: u64,
        rows: u16,
        cols: u16,
    },
    Resize {
        generation: u64,
        rows: u16,
        cols: u16,
    },
    Snapshot {
        generation: u64,
        rows: u16,
        cols: u16,
        bytes: Vec<u8>,
    },
    Bytes {
        generation: u64,
        bytes: Vec<u8>,
    },
    SerialRaw {
        generation: u64,
        session_id: String,
        offset: u64,
        result: Result<Json, String>,
    },
    Shutdown,
}

impl VtCommand {
    fn bytes_len(&self) -> usize {
        match self {
            VtCommand::Snapshot { bytes, .. } | VtCommand::Bytes { bytes, .. } => bytes.len(),
            _ => 0,
        }
    }
}

struct VtShared {
    queue: VecDeque<VtCommand>,
    queued_bytes: usize,
    snapshot: Arc<VtSnapshot>,
    outcomes: VecDeque<SerialRawOutcome>,
    generation: u64,
    waker: Option<Waker>,
    busy: bool,
    shutdown: bool,
    processed_commands: u64,
    dropped_stale_commands: u64,
}

/// 每个终端面板一个后台解析线程（懒启动、Drop 时停止）。
pub(crate) struct VtWorker {
    shared: Option<Arc<(Mutex<VtShared>, Condvar)>>,
    handle: Option<JoinHandle<()>>,
}

impl Default for VtWorker {
    fn default() -> Self {
        Self {
            shared: None,
            handle: None,
        }
    }
}

impl Drop for VtWorker {
    fn drop(&mut self) {
        if let Some(shared) = self.shared.take() {
            {
                let (lock, cv) = &*shared;
                let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
                inner.shutdown = true;
                inner.queue.clear();
                inner.queued_bytes = 0;
                cv.notify_all();
            }
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }
}

impl VtWorker {
    /// 确保后台解析线程已启动；`waker` 在快照/结果更新时唤醒 UI poll。
    pub(crate) fn ensure_started(&mut self, waker: Option<Waker>) {
        if let Some(shared) = &self.shared {
            if let Some(waker) = waker {
                let (lock, _) = &**shared;
                lock.lock().unwrap_or_else(|e| e.into_inner()).waker = Some(waker);
            }
            return;
        }
        let shared = Arc::new((
            Mutex::new(VtShared {
                queue: VecDeque::new(),
                queued_bytes: 0,
                snapshot: Arc::new(VtSnapshot::blank(24, 80)),
                outcomes: VecDeque::new(),
                generation: 0,
                waker,
                busy: false,
                shutdown: false,
                processed_commands: 0,
                dropped_stale_commands: 0,
            }),
            Condvar::new(),
        ));
        let thread_shared = Arc::clone(&shared);
        let handle = thread::Builder::new()
            .name("rune-vt-parse".to_string())
            .spawn(move || vt_worker_loop(thread_shared))
            .expect("spawn VT parser thread");
        self.shared = Some(shared);
        self.handle = Some(handle);
    }

    pub(crate) fn is_started(&self) -> bool {
        self.shared.is_some()
    }

    fn lock_shared(&self) -> Option<std::sync::MutexGuard<'_, VtShared>> {
        let shared = self.shared.as_ref()?;
        let (lock, _) = &**shared;
        Some(lock.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// 重置解析器到指定代次/尺寸，并丢弃尚未处理的旧命令（切换会话/重连/开关 VT）。
    pub(crate) fn reset(&mut self, generation: u64, rows: u16, cols: u16) {
        let Some(shared) = self.shared.clone() else { return };
        {
            let (lock, cv) = &*shared;
            let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
            // 旧代次的排队字节/结果在此明确丢弃（会话切换/重连）。
            inner.dropped_stale_commands = inner
                .dropped_stale_commands
                .saturating_add(inner.queue.len() as u64);
            inner.queue.clear();
            inner.queued_bytes = 0;
            inner.outcomes.clear();
            inner.queue.push_back(VtCommand::Reset {
                generation,
                rows,
                cols,
            });
            cv.notify_all();
        }
    }

    pub(crate) fn resize(&mut self, generation: u64, rows: u16, cols: u16) -> bool {
        self.push_blocking(VtCommand::Resize {
            generation,
            rows,
            cols,
        })
    }

    pub(crate) fn screen_snapshot(
        &mut self,
        generation: u64,
        rows: u16,
        cols: u16,
        bytes: Vec<u8>,
    ) -> bool {
        self.push_blocking(VtCommand::Snapshot {
            generation,
            rows,
            cols,
            bytes,
        })
    }

    /// 投递终端字节流。队列满时有界等待后台消费（背压）；若后台不可用/等待超时
    /// 返回 `false` 由调用方显式报错，而不是静默丢字节。
    pub(crate) fn send_bytes(&mut self, generation: u64, bytes: Vec<u8>) -> bool {
        if bytes.is_empty() {
            return true;
        }
        self.push_blocking(VtCommand::Bytes { generation, bytes })
    }

    /// 投递串口 raw 页结果（含 base64 原文；解码与校验在后台完成）。
    pub(crate) fn send_serial_raw(
        &mut self,
        generation: u64,
        session_id: String,
        offset: u64,
        result: Result<Json, String>,
    ) -> bool {
        let Some(shared) = self.shared.clone() else {
            return false;
        };
        let (lock, cv) = &*shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        if inner.shutdown {
            return false;
        }
        if inner.queue.len() >= VT_QUEUE_MAX_COMMANDS {
            return false;
        }
        inner.queue.push_back(VtCommand::SerialRaw {
            generation,
            session_id,
            offset,
            result,
        });
        cv.notify_all();
        true
    }

    fn push_blocking(&mut self, command: VtCommand) -> bool {
        self.ensure_started(None);
        let Some(shared) = self.shared.clone() else { return false };
        let (lock, cv) = &*shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        let bytes = command.bytes_len();
        while !inner.shutdown
            && (inner.queue.len() >= VT_QUEUE_MAX_COMMANDS
                || (bytes > 0
                    && !inner.queue.is_empty()
                    && inner.queued_bytes + bytes > VT_QUEUE_MAX_BYTES))
        {
            // 有界等待：后台线程正常解析时这里几乎不会阻塞；超时返回失败由调用方显式报错。
            let (guard, timeout) = cv
                .wait_timeout(inner, std::time::Duration::from_secs(5))
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
            if timeout.timed_out() {
                return false;
            }
        }
        if inner.shutdown {
            return false;
        }
        inner.queued_bytes += bytes;
        inner.queue.push_back(command);
        cv.notify_all();
        true
    }

    /// UI 轮询：若有新快照则取回；没有则返回 `None`（避免 UI 每帧加锁）。
    pub(crate) fn take_new_snapshot(&self, seen_revision: u64) -> Option<Arc<VtSnapshot>> {
        let shared = self.shared.as_ref()?;
        let (lock, _) = &**shared;
        let inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        if inner.snapshot.revision != seen_revision {
            Some(Arc::clone(&inner.snapshot))
        } else {
            None
        }
    }

    pub(crate) fn take_outcomes(&self) -> Vec<SerialRawOutcome> {
        let Some(shared) = self.shared.as_ref() else {
            return Vec::new();
        };
        let (lock, _) = &**shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        inner.outcomes.drain(..).collect()
    }

    #[cfg(test)]
    pub(crate) fn wait_idle_for_test(&self) {
        let Some(shared) = self.shared.as_ref() else { return };
        let (lock, cv) = &**shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        let start = std::time::Instant::now();
        while (!inner.queue.is_empty() || inner.busy) && start.elapsed() < std::time::Duration::from_secs(5) {
            let (guard, _) = cv
                .wait_timeout(inner, std::time::Duration::from_millis(20))
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
        }
        assert!(inner.queue.is_empty() && !inner.busy, "VT 后台未在超时内空闲");
    }

    #[cfg(test)]
    pub(crate) fn processed_commands_for_test(&self) -> u64 {
        self.lock_shared().map_or(0, |inner| inner.processed_commands)
    }
}

fn vt_worker_loop(shared: Arc<(Mutex<VtShared>, Condvar)>) {
    let (lock, cv) = &*shared;
    let mut parser = vt100::Parser::new(24, 80, 0);
    let mut current_generation = 0u64;
    loop {
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        while inner.queue.is_empty() && !inner.shutdown {
            inner = cv.wait(inner).unwrap_or_else(|e| e.into_inner());
        }
        if inner.shutdown {
            return;
        }
        inner.busy = true;
        let mut batch = Vec::new();
        while batch.len() < VT_BATCH_COMMANDS {
            let Some(command) = inner.queue.pop_front() else {
                break;
            };
            inner.queued_bytes = inner.queued_bytes.saturating_sub(command.bytes_len());
            batch.push(command);
        }
        cv.notify_all();
        let mut changed = false;
        let mut outcomes: Vec<SerialRawOutcome> = Vec::new();
        for command in batch {
            inner.processed_commands = inner.processed_commands.saturating_add(1);
            match command {
                VtCommand::Shutdown => {
                    inner.shutdown = true;
                }
                VtCommand::Reset {
                    generation,
                    rows,
                    cols,
                } => {
                    current_generation = generation;
                    inner.generation = generation;
                    parser = vt100::Parser::new(rows.max(1), cols.max(1), 0);
                    changed = true;
                }
                VtCommand::Snapshot {
                    generation,
                    rows,
                    cols,
                    bytes,
                } => {
                    current_generation = generation;
                    inner.generation = generation;
                    parser = vt100::Parser::new(rows.max(1), cols.max(1), 0);
                    parser.process(&bytes);
                    changed = true;
                }
                VtCommand::Resize {
                    generation,
                    rows,
                    cols,
                } => {
                    if generation == current_generation {
                        parser.screen_mut().set_size(rows.max(1), cols.max(1));
                        changed = true;
                    }
                }
                VtCommand::Bytes { generation, bytes } => {
                    if generation == current_generation {
                        parser.process(&bytes);
                        changed = true;
                    } else {
                        inner.dropped_stale_commands = inner.dropped_stale_commands.saturating_add(1);
                    }
                }
                VtCommand::SerialRaw {
                    generation,
                    session_id,
                    offset,
                    result,
                } => {
                    let outcome = decode_serial_raw(
                        generation,
                        current_generation,
                        session_id,
                        offset,
                        result,
                        &mut parser,
                    );
                    if generation == current_generation && outcome.error.is_none() {
                        changed = true;
                    }
                    outcomes.push(outcome);
                }
            }
        }
        if changed {
            let snapshot = Arc::new(snapshot_from_screen(parser.screen()));
            inner.snapshot = snapshot;
        }
        for outcome in outcomes {
            inner.outcomes.push_back(outcome);
        }
        inner.busy = false;
        let waker = inner.waker.clone();
        let has_work = !inner.queue.is_empty();
        cv.notify_all();
        drop(inner);
        if waker.is_some() && (changed || has_work) {
            if let Some(waker) = waker {
                (waker)();
            }
        }
    }
}

fn decode_serial_raw(
    generation: u64,
    current_generation: u64,
    session_id: String,
    offset: u64,
    result: Result<Json, String>,
    parser: &mut vt100::Parser,
) -> SerialRawOutcome {
    let fail = |error: String| SerialRawOutcome {
        generation,
        session_id: session_id.clone(),
        offset,
        new_offset: offset,
        lost: 0.0,
        error: Some(error),
    };
    let value = match result {
        Ok(value) => value,
        Err(error) => return fail(error),
    };
    let encoded = value.get("bytes").and_then(Json::as_str).unwrap_or("!");
    let bytes = match STANDARD.decode(encoded) {
        Ok(bytes) => bytes,
        Err(_) => return fail("RX base64 无效".to_string()),
    };
    if bytes.len() > VT_RAW_PAGE_MAX_BYTES
        || value.get("byteOffset").and_then(Json::as_f64) != Some(offset as f64)
    {
        return fail("RX 页越界".to_string());
    }
    let lost = value.get("lostBytes").and_then(Json::as_f64).unwrap_or(0.0);
    if generation == current_generation {
        parser.process(&bytes);
    }
    SerialRawOutcome {
        generation,
        session_id,
        offset,
        new_offset: offset + bytes.len() as u64,
        lost,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_chunked_bytes_off_ui_thread_and_publishes_styled_runs() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.send_bytes(1, b"\x1b[31mhi\x1b[0m".to_vec());
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0).expect("snapshot");
        assert_eq!(snapshot.contents(), "hi");
        let runs = snapshot.row_runs(0);
        assert_eq!(runs[0].text, "hi");
        assert_eq!(runs[0].style.fg, VtColor::Indexed(1));
        // CJK 跨块字节不得拆坏（vt100 流式解析）。
        let rev = snapshot.revision;
        worker.send_bytes(1, vec![0xe4]);
        worker.send_bytes(1, vec![0xb8]);
        worker.send_bytes(1, vec![0xad]);
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(rev).expect("snapshot2");
        assert_eq!(snapshot.contents(), "hi中");
    }

    #[test]
    fn alternate_screen_cursor_and_application_mode_survive_snapshot() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.send_bytes(1, b"hello\x1b[?1049h\x1b[2J\x1b[Htest\x1b[?1h".to_vec());
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0).expect("snapshot");
        assert!(snapshot.alternate_screen);
        assert_eq!(snapshot.contents(), "test");
        assert!(snapshot.application_cursor);
        assert_eq!(snapshot.cursor, (0, 4), "写入 test 后光标位于第 5 列");
        // 光标/反色样式合并已由后台快照按 run 预分组（旧 vt_row 的前台语义）。
        let run = &snapshot.row_runs(0)[0];
        assert_eq!(run.style.fg, VtColor::Default);
        assert_eq!(run.style.bg, VtColor::Default);
        // 离开 alt 屏后恢复主屏。
        worker.send_bytes(1, b"\x1b[?1049l\x1b[?1l".to_vec());
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(snapshot.revision).expect("snapshot3");
        assert!(!snapshot.alternate_screen);
        assert!(!snapshot.application_cursor);
    }

    #[test]
    fn reset_message_and_generation_gate_drop_stale_bytes() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.send_bytes(1, b"old".to_vec());
        worker.wait_idle_for_test();
        let old = worker.take_new_snapshot(0).expect("old snapshot");
        assert_eq!(old.contents(), "old");

        // 切换到新代次：旧代次字节被丢弃；Reset 清空屏幕。
        worker.reset(2, 30, 100);
        worker.send_bytes(1, b"stale".to_vec());
        worker.send_bytes(2, b"new".to_vec());
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(old.revision).expect("new snapshot");
        assert_eq!(snapshot.contents(), "new");
        assert_eq!((snapshot.rows, snapshot.cols), (30, 100));

        // 屏幕快照控制（SSH `type:screen`）：重建解析器并喂入快照字节。
        worker.screen_snapshot(2, 40, 120, b"\x1b[32mok\x1b[0m".to_vec());
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(snapshot.revision).expect("screen snapshot");
        assert_eq!(snapshot.contents(), "ok");
        assert_eq!((snapshot.rows, snapshot.cols), (40, 120));
        assert_eq!(snapshot.row_runs(0)[0].style.fg, VtColor::Indexed(2));

        // resize 只改当前代次尺寸。
        worker.resize(2, 24, 80);
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(snapshot.revision).expect("resized");
        assert_eq!((snapshot.rows, snapshot.cols), (24, 80));
        assert_eq!(snapshot.contents(), "ok");
    }

    #[test]
    fn serial_raw_decodes_and_validates_on_worker_and_reports_offset() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(7, 24, 80);
        worker.wait_idle_for_test();
        let page = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":0,"lostBytes":12}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 0, Ok(page)));
        worker.wait_idle_for_test();
        let outcomes = worker.take_outcomes();
        assert_eq!(outcomes.len(), 1);
        let outcome = &outcomes[0];
        assert_eq!(outcome.generation, 7);
        assert_eq!(outcome.offset, 0);
        assert_eq!(outcome.new_offset, 5);
        assert_eq!(outcome.lost, 12.0);
        assert!(outcome.error.is_none());
        let snapshot = worker.take_new_snapshot(0).expect("snapshot");
        assert_eq!(snapshot.contents(), "hello");

        let page = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":5}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 5, Ok(page)));
        worker.wait_idle_for_test();
        let outcomes = worker.take_outcomes();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].new_offset, 10);
        let snapshot = worker
            .take_new_snapshot(snapshot.revision)
            .expect("snapshot2");
        assert_eq!(snapshot.contents(), "hellohello");

        // 越界/错误在后台判定并返回错误，不再由前台解码。
        let bad = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":99}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 10, Ok(bad)));
        worker.wait_idle_for_test();
        let outcomes = worker.take_outcomes();
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].error.as_deref(), Some("RX 页越界"));
        assert_eq!(outcomes[0].new_offset, 10);
    }

    #[test]
    fn blank_snapshot_has_rows_and_cols() {
        let blank = VtSnapshot::blank(2, 5);
        assert_eq!(blank.rows, 2);
        assert_eq!(blank.cols, 5);
        assert!(blank.hide_cursor);
        assert_eq!(blank.contents(), "");
    }
}
