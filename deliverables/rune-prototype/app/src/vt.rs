//! P1：VT 后台解析器。
//!
//! 串口 raw 页的 base64 解码、`vt100` 解析/重排，以及 SSH 终端字节/屏幕快照解析全部放到
//! 独立后台线程执行；UI 线程只消费不可变快照（行已按样式合并成 run）和串口 raw 结果，
//! 不再在前台做任何 VT 解析或 base64 解码。输入队列有界（命令数 + 字节数双上限）；
//! UI 投递完全非阻塞，队列满时返回失败，由调用方显式设置可见错误/状态，不静默丢字节。
//! 后台线程只在取批次/发布结果的短临界区内持锁，解析与快照构建都在锁外执行。
//! 切换会话/重连/resize 通过代次校验；reset 立即以新 revision/代次发布空快照，旧代次
//! 排队命令与旧结果被丢弃，UI 只接受当前代次且 revision 更新的快照。
//! （`take_new_snapshot`/`take_outcomes` 使用 try_lock，避免 UI 被后台发布短暂阻塞。）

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

/// 全局单调递增的快照 revision；空白快照也占用新 revision，绝不复用 0 作为跨代次哨兵。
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
    pub(crate) text: Arc<str>,
    pub(crate) cols: u16,
    pub(crate) style: VtStyle,
}

/// P2：行渲染签名（列宽、样式、文本字节）；只有签名变化的行需要重建行元素。
fn row_signature_of(runs: &[VtRun]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mix = |hash: &mut u64, bytes: &[u8]| {
        for byte in bytes {
            *hash ^= u64::from(*byte);
            *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    mix(&mut hash, &(runs.len() as u32).to_le_bytes());
    for run in runs {
        mix(&mut hash, &run.cols.to_le_bytes());
        let style = run.style;
        let (tag, r, g, b) = match style.fg {
            VtColor::Default => (0u8, 0u8, 0u8, 0u8),
            VtColor::Indexed(index) => (1, index, 0, 0),
            VtColor::Rgb(r, g, b) => (2, r, g, b),
        };
        mix(&mut hash, &[tag, r, g, b]);
        let (tag, r, g, b) = match style.bg {
            VtColor::Default => (0u8, 0u8, 0u8, 0u8),
            VtColor::Indexed(index) => (1, index, 0, 0),
            VtColor::Rgb(r, g, b) => (2, r, g, b),
        };
        mix(&mut hash, &[tag, r, g, b]);
        mix(&mut hash, &[u8::from(style.bold)]);
        mix(&mut hash, &(run.text.len() as u32).to_le_bytes());
        mix(&mut hash, run.text.as_bytes());
    }
    hash
}

/// 不可变屏幕快照：UI 只读它来绘制、查询光标/应用光标键模式。
#[derive(Clone, Debug)]
pub(crate) struct VtSnapshot {
    pub(crate) revision: u64,
    /// 产生该快照的终代会话代次；UI 写回前必须与当前代次匹配。
    pub(crate) generation: u64,
    pub(crate) rows: u16,
    pub(crate) cols: u16,
    pub(crate) alternate_screen: bool,
    pub(crate) cursor: (u16, u16),
    pub(crate) application_cursor: bool,
    rows_runs: Vec<Vec<VtRun>>,
    row_signatures: Vec<u64>,
}

impl VtSnapshot {
    pub(crate) fn blank(generation: u64, rows: u16, cols: u16) -> Self {
        let rows = rows.max(1);
        let cols = cols.max(1);
        let style = VtStyle {
            fg: VtColor::Default,
            bg: VtColor::Default,
            bold: false,
        };
        let runs = vec![VtRun {
            text: Arc::from(" ".repeat(cols as usize)),
            cols,
            style,
        }];
        let signature = row_signature_of(&runs);
        Self {
            revision: NEXT_SNAPSHOT_REVISION.fetch_add(1, Ordering::Relaxed),
            generation,
            rows,
            cols,
            alternate_screen: false,
            cursor: (0, 0),
            application_cursor: false,
            rows_runs: (0..rows).map(|_| runs.clone()).collect(),
            row_signatures: vec![signature; rows as usize],
        }
    }

    pub(crate) fn row_runs(&self, row: u16) -> &[VtRun] {
        self.rows_runs
            .get(row as usize)
            .map(Vec::as_slice)
            .unwrap_or(&[])
    }

    /// 行渲染签名（颜色/反显/粗体/列宽/文本变化时会改变；光标反显计入样式）。
    pub(crate) fn row_signature(&self, row: u16) -> u64 {
        self.row_signatures.get(row as usize).copied().unwrap_or(0)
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

fn snapshot_from_screen(screen: &vt100::Screen, generation: u64) -> VtSnapshot {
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
                text: Arc::from(text),
                cols: col - start,
                style,
            });
        }
        rows_runs.push(runs);
    }
    let row_signatures = rows_runs.iter().map(|runs| row_signature_of(runs)).collect();
    VtSnapshot {
        revision: NEXT_SNAPSHOT_REVISION.fetch_add(1, Ordering::Relaxed),
        generation,
        rows,
        cols,
        alternate_screen: screen.alternate_screen(),
        cursor,
        application_cursor: screen.application_cursor(),
        rows_runs,
        row_signatures,
    }
}

/// P2 测试辅助：从字节直接构建快照（与后台路径共用 `snapshot_from_screen`）。
#[cfg(test)]
pub(crate) fn snapshot_for_test(
    generation: u64,
    rows: u16,
    cols: u16,
    bytes: &[u8],
) -> VtSnapshot {
    let mut parser = vt100::Parser::new(rows.max(1), cols.max(1), 0);
    parser.process(bytes);
    snapshot_from_screen(parser.screen(), generation)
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
    /// UI 当前期望的代次；reset 同步更新，后台发布结果时校验，旧代次结果丢弃。
    generation: u64,
    waker: Option<Waker>,
    shutdown: bool,
    #[cfg(test)]
    busy: bool,
    #[cfg(test)]
    parse_delay_ms: u64,
    #[cfg(test)]
    snapshot_build_delay_ms: u64,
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
                snapshot: Arc::new(VtSnapshot::blank(0, 24, 80)),
                outcomes: VecDeque::new(),
                generation: 0,
                waker,
                shutdown: false,
                #[cfg(test)]
                busy: false,
                #[cfg(test)]
                parse_delay_ms: 0,
                #[cfg(test)]
                snapshot_build_delay_ms: 0,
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

    /// 重置解析器到指定代次/尺寸，并丢弃尚未处理的旧命令（切换会话/重连/开关 VT）。
    /// 立即以新 revision、新 generation 发布空快照，避免旧快照在新代次继续可见。
    pub(crate) fn reset(&mut self, generation: u64, rows: u16, cols: u16) {
        let Some(shared) = self.shared.clone() else { return };
        let (lock, cv) = &*shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        inner.queue.clear();
        inner.queued_bytes = 0;
        inner.outcomes.clear();
        inner.generation = generation;
        inner.snapshot = Arc::new(VtSnapshot::blank(generation, rows, cols));
        inner.queue.push_back(VtCommand::Reset {
            generation,
            rows,
            cols,
        });
        cv.notify_all();
    }

    /// 非阻塞投递 resize；队列满/后台不可用时返回 `false`，由 UI 设置可见错误。
    pub(crate) fn resize(&mut self, generation: u64, rows: u16, cols: u16) -> bool {
        self.try_push(VtCommand::Resize {
            generation,
            rows,
            cols,
        })
    }

    /// 非阻塞投递屏幕快照重建；队列满/后台不可用时返回 `false`。
    pub(crate) fn screen_snapshot(
        &mut self,
        generation: u64,
        rows: u16,
        cols: u16,
        bytes: Vec<u8>,
    ) -> bool {
        self.try_push(VtCommand::Snapshot {
            generation,
            rows,
            cols,
            bytes,
        })
    }

    /// 非阻塞投递终端字节流。队列满时立即返回 `false`，由调用方显式报错/恢复，
    /// 不在 UI 线程等待，也不静默丢字节。
    pub(crate) fn send_bytes(&mut self, generation: u64, bytes: Vec<u8>) -> bool {
        if bytes.is_empty() {
            return true;
        }
        self.try_push(VtCommand::Bytes { generation, bytes })
    }

    /// 非阻塞投递串口 raw 页结果（含 base64 原文；解码与校验在后台完成）。
    pub(crate) fn send_serial_raw(
        &mut self,
        generation: u64,
        session_id: String,
        offset: u64,
        result: Result<Json, String>,
    ) -> bool {
        self.try_push(VtCommand::SerialRaw {
            generation,
            session_id,
            offset,
            result,
        })
    }

    fn try_push(&mut self, command: VtCommand) -> bool {
        self.ensure_started(None);
        let Some(shared) = self.shared.as_ref() else {
            return false;
        };
        let (lock, cv) = &**shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        if inner.shutdown {
            return false;
        }
        let bytes = command.bytes_len();
        if inner.queue.len() >= VT_QUEUE_MAX_COMMANDS {
            return false;
        }
        if bytes > 0 && inner.queued_bytes.saturating_add(bytes) > VT_QUEUE_MAX_BYTES {
            return false;
        }
        inner.queued_bytes = inner.queued_bytes.saturating_add(bytes);
        inner.queue.push_back(command);
        cv.notify_all();
        true
    }

    /// UI 轮询：只接受当前代次且 revision 更新的快照；使用 try_lock，后台解析/发布期间
    /// 不会阻塞 UI。没有新快照或锁被短暂占用时返回 `None`。
    pub(crate) fn take_new_snapshot(
        &self,
        seen_revision: u64,
        expected_generation: u64,
    ) -> Option<Arc<VtSnapshot>> {
        let shared = self.shared.as_ref()?;
        let (lock, _) = &**shared;
        let inner = match lock.try_lock() {
            Ok(inner) => inner,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return None,
        };
        if inner.snapshot.generation == expected_generation
            && inner.snapshot.revision > seen_revision
        {
            Some(Arc::clone(&inner.snapshot))
        } else {
            None
        }
    }

    /// 轮询串口结果；try_lock 避免 UI 等待后台短临界区。
    pub(crate) fn take_outcomes(&self) -> Vec<SerialRawOutcome> {
        let Some(shared) = self.shared.as_ref() else {
            return Vec::new();
        };
        let (lock, _) = &**shared;
        let mut inner = match lock.try_lock() {
            Ok(inner) => inner,
            Err(std::sync::TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => return Vec::new(),
        };
        inner.outcomes.drain(..).collect()
    }

    #[cfg(test)]
    pub(crate) fn set_parse_delay_for_test(&self, delay_ms: u64) {
        let Some(shared) = self.shared.as_ref() else { return };
        let (lock, _) = &**shared;
        lock.lock()
            .unwrap_or_else(|e| e.into_inner())
            .parse_delay_ms = delay_ms;
    }

    #[cfg(test)]
    pub(crate) fn set_snapshot_build_delay_for_test(&self, delay_ms: u64) {
        let Some(shared) = self.shared.as_ref() else { return };
        let (lock, _) = &**shared;
        lock.lock()
            .unwrap_or_else(|e| e.into_inner())
            .snapshot_build_delay_ms = delay_ms;
    }

    #[cfg(test)]
    pub(crate) fn wait_busy_for_test(&self, timeout: std::time::Duration) -> bool {
        let Some(shared) = self.shared.as_ref() else { return false };
        let (lock, cv) = &**shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        let start = std::time::Instant::now();
        while !inner.busy && !inner.shutdown && start.elapsed() < timeout {
            let (guard, _) = cv
                .wait_timeout(inner, std::time::Duration::from_millis(5))
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
        }
        inner.busy
    }

    #[cfg(test)]
    pub(crate) fn wait_idle_for_test(&self) {
        let Some(shared) = self.shared.as_ref() else { return };
        let (lock, cv) = &**shared;
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        let start = std::time::Instant::now();
        while (!inner.queue.is_empty() || inner.busy)
            && start.elapsed() < std::time::Duration::from_secs(5)
        {
            let (guard, _) = cv
                .wait_timeout(inner, std::time::Duration::from_millis(20))
                .unwrap_or_else(|e| e.into_inner());
            inner = guard;
        }
        assert!(
            inner.queue.is_empty() && !inner.busy,
            "VT 后台未在超时内空闲"
        );
    }
}

fn vt_worker_loop(shared: Arc<(Mutex<VtShared>, Condvar)>) {
    let (lock, cv) = &*shared;
    let mut parser = vt100::Parser::new(24, 80, 0);
    let mut current_generation = 0u64;
    let mut raw_next_offset = 0u64;
    loop {
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        while inner.queue.is_empty() && !inner.shutdown {
            inner = cv.wait(inner).unwrap_or_else(|e| e.into_inner());
        }
        if inner.shutdown {
            return;
        }
        let mut batch = Vec::new();
        while batch.len() < VT_BATCH_COMMANDS {
            let Some(command) = inner.queue.pop_front() else {
                break;
            };
            inner.queued_bytes = inner.queued_bytes.saturating_sub(command.bytes_len());
            batch.push(command);
        }
        #[cfg(test)]
        let parse_delay_ms = inner.parse_delay_ms;
        #[cfg(test)]
        let snapshot_build_delay_ms = inner.snapshot_build_delay_ms;
        #[cfg(test)]
        {
            inner.busy = true;
        }
        cv.notify_all();
        drop(inner);

        // 解析与快照构建都在锁外进行；只有取批次/发布结果时短暂持锁。
        #[cfg(test)]
        if parse_delay_ms > 0 {
            thread::sleep(std::time::Duration::from_millis(parse_delay_ms));
        }
        let mut changed = false;
        let mut outcomes: Vec<SerialRawOutcome> = Vec::new();
        for command in batch {
            match command {
                VtCommand::Reset {
                    generation,
                    rows,
                    cols,
                } => {
                    current_generation = generation;
                    raw_next_offset = 0;
                    parser = vt100::Parser::new(rows.max(1), cols.max(1), 0);
                    // reset 已同步发布新代次空快照；只有后续字节/控制命令才需要发布新快照。
                    changed = false;
                }
                VtCommand::Snapshot {
                    generation,
                    rows,
                    cols,
                    bytes,
                } => {
                    current_generation = generation;
                    raw_next_offset = 0;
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
                    }
                }
                VtCommand::SerialRaw {
                    generation,
                    session_id,
                    offset,
                    result,
                } => {
                    if generation == current_generation && offset < raw_next_offset {
                        // 重试窗口内重复送达的同一页：不重复解析，也不推进 offset。
                        outcomes.push(SerialRawOutcome {
                            generation,
                            session_id,
                            offset,
                            new_offset: raw_next_offset,
                            lost: 0.0,
                            error: None,
                        });
                        continue;
                    }
                    let outcome = decode_serial_raw(
                        generation,
                        current_generation,
                        session_id,
                        offset,
                        result,
                        &mut parser,
                    );
                    if generation == current_generation && outcome.error.is_none() {
                        raw_next_offset = outcome.new_offset;
                        changed = true;
                    }
                    outcomes.push(outcome);
                }
            }
        }
        let snapshot = changed.then(|| {
            // 测试钩子：模拟大尺寸快照构建耗时（仍在锁外构建，不持有 UI 所需互斥锁）。
            #[cfg(test)]
            if snapshot_build_delay_ms > 0 {
                thread::sleep(std::time::Duration::from_millis(snapshot_build_delay_ms));
            }
            Arc::new(snapshot_from_screen(parser.screen(), current_generation))
        });
        let mut inner = lock.lock().unwrap_or_else(|e| e.into_inner());
        if inner.shutdown {
            return;
        }
        // reset 在后台处理期间切换了代次：丢弃旧代次快照/结果，绝不覆盖新代次空白快照。
        let accepted = inner.generation == current_generation;
        if accepted {
            if let Some(snapshot) = snapshot {
                inner.snapshot = snapshot;
            }
            for outcome in outcomes {
                if outcome.generation == current_generation {
                    inner.outcomes.push_back(outcome);
                }
            }
        }
        #[cfg(test)]
        {
            inner.busy = false;
        }
        let waker = inner.waker.clone();
        let has_work = !inner.queue.is_empty();
        cv.notify_all();
        drop(inner);
        if waker.is_some() && (has_work || (accepted && changed)) {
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
    use std::time::{Duration, Instant};

    use super::*;

    fn wait_outcomes(worker: &VtWorker, expected: usize) -> Vec<SerialRawOutcome> {
        let start = Instant::now();
        loop {
            worker.wait_idle_for_test();
            let outcomes = worker.take_outcomes();
            if outcomes.len() >= expected || start.elapsed() > Duration::from_secs(2) {
                return outcomes;
            }
            std::thread::yield_now();
        }
    }

    #[test]
    fn parses_chunked_bytes_off_ui_thread_and_publishes_styled_runs() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        assert!(worker.send_bytes(1, b"\x1b[31mhi\x1b[0m".to_vec()));
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0, 1).expect("snapshot");
        assert_eq!(snapshot.generation, 1);
        assert_eq!(snapshot.contents(), "hi");
        let runs = snapshot.row_runs(0);
        assert_eq!(runs[0].text.as_ref(), "hi");
        assert_eq!(runs[0].style.fg, VtColor::Indexed(1));
        // CJK 跨块字节不得拆坏（vt100 流式解析）。
        let rev = snapshot.revision;
        assert!(worker.send_bytes(1, vec![0xe4]));
        assert!(worker.send_bytes(1, vec![0xb8]));
        assert!(worker.send_bytes(1, vec![0xad]));
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(rev, 1).expect("snapshot2");
        assert_eq!(snapshot.contents(), "hi中");
    }

    #[test]
    fn alternate_screen_cursor_and_application_mode_survive_snapshot() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        assert!(worker.send_bytes(
            1,
            b"hello\x1b[?1049h\x1b[2J\x1b[Htest\x1b[?1h".to_vec()
        ));
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0, 1).expect("snapshot");
        assert!(snapshot.alternate_screen);
        assert_eq!(snapshot.contents(), "test");
        assert!(snapshot.application_cursor);
        assert_eq!(snapshot.cursor, (0, 4), "写入 test 后光标位于第 5 列");
        // 光标/反色样式合并已由后台快照按 run 预分组（旧 vt_row 的前台语义）。
        let run = &snapshot.row_runs(0)[0];
        assert_eq!(run.style.fg, VtColor::Default);
        assert_eq!(run.style.bg, VtColor::Default);
        // 离开 alt 屏后恢复主屏。
        assert!(worker.send_bytes(1, b"\x1b[?1049l\x1b[?1l".to_vec()));
        worker.wait_idle_for_test();
        let snapshot = worker
            .take_new_snapshot(snapshot.revision, 1)
            .expect("snapshot3");
        assert!(!snapshot.alternate_screen);
        assert!(!snapshot.application_cursor);
    }

    #[test]
    fn reset_message_and_generation_gate_drop_stale_bytes() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        assert!(worker.send_bytes(1, b"old".to_vec()));
        worker.wait_idle_for_test();
        let old = worker.take_new_snapshot(0, 1).expect("old snapshot");
        assert_eq!(old.contents(), "old");

        // 切换到新代次：立即得到新代次+新 revision 的空快照，旧内容不泄漏。
        worker.reset(2, 30, 100);
        let blank = worker
            .take_new_snapshot(old.revision, 2)
            .expect("blank after reset");
        assert_eq!(blank.generation, 2);
        assert!(blank.revision > old.revision);
        assert_eq!(blank.contents(), "");
        assert_eq!((blank.rows, blank.cols), (30, 100));
        assert!(
            worker.take_new_snapshot(0, 1).is_none(),
            "旧代次请求不得取到新代次快照"
        );

        // 旧代次字节被丢弃；新代次字节生效。
        assert!(worker.send_bytes(1, b"stale".to_vec()));
        assert!(worker.send_bytes(2, b"new".to_vec()));
        worker.wait_idle_for_test();
        let snapshot = worker
            .take_new_snapshot(blank.revision, 2)
            .expect("new snapshot");
        assert_eq!(snapshot.generation, 2);
        assert_eq!(snapshot.contents(), "new");
        assert_eq!((snapshot.rows, snapshot.cols), (30, 100));

        // 屏幕快照控制（SSH `type:screen`）：重建解析器并喂入快照字节。
        assert!(worker.screen_snapshot(2, 40, 120, b"\x1b[32mok\x1b[0m".to_vec()));
        worker.wait_idle_for_test();
        let snapshot = worker
            .take_new_snapshot(snapshot.revision, 2)
            .expect("screen snapshot");
        assert_eq!(snapshot.contents(), "ok");
        assert_eq!((snapshot.rows, snapshot.cols), (40, 120));
        assert_eq!(snapshot.row_runs(0)[0].style.fg, VtColor::Indexed(2));

        // resize 只改当前代次尺寸。
        assert!(worker.resize(2, 24, 80));
        worker.wait_idle_for_test();
        let snapshot = worker
            .take_new_snapshot(snapshot.revision, 2)
            .expect("resized");
        assert_eq!((snapshot.rows, snapshot.cols), (24, 80));
        assert_eq!(snapshot.contents(), "ok");
    }

    #[test]
    fn reset_during_background_parse_never_republishes_old_generation() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.wait_idle_for_test();
        worker.set_parse_delay_for_test(120);
        assert!(worker.send_bytes(1, b"old-content".to_vec()));
        assert!(worker.wait_busy_for_test(Duration::from_secs(2)));
        worker.reset(2, 24, 80);
        worker.set_parse_delay_for_test(0);
        let blank = worker.take_new_snapshot(0, 2).expect("new blank");
        assert_eq!(blank.generation, 2);
        assert_eq!(blank.contents(), "");
        worker.wait_idle_for_test();
        assert!(
            worker.take_new_snapshot(blank.revision, 2).is_none(),
            "旧代次解析结果不得发布到新代次"
        );
        assert!(worker.send_bytes(2, b"fresh".to_vec()));
        worker.wait_idle_for_test();
        let fresh = worker
            .take_new_snapshot(blank.revision, 2)
            .expect("fresh snapshot");
        assert_eq!(fresh.contents(), "fresh");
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
        let outcomes = wait_outcomes(&worker, 1);
        assert_eq!(outcomes.len(), 1);
        let outcome = &outcomes[0];
        assert_eq!(outcome.generation, 7);
        assert_eq!(outcome.offset, 0);
        assert_eq!(outcome.new_offset, 5);
        assert_eq!(outcome.lost, 12.0);
        assert!(outcome.error.is_none());
        let snapshot = worker.take_new_snapshot(0, 7).expect("snapshot");
        assert_eq!(snapshot.contents(), "hello");

        let page = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":5}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 5, Ok(page)));
        let outcomes = wait_outcomes(&worker, 1);
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].new_offset, 10);
        let snapshot = worker
            .take_new_snapshot(snapshot.revision, 7)
            .expect("snapshot2");
        assert_eq!(snapshot.contents(), "hellohello");

        // 越界/错误在后台判定并返回错误，不再由前台解码。
        let bad = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":99}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 10, Ok(bad)));
        let outcomes = wait_outcomes(&worker, 1);
        assert_eq!(outcomes.len(), 1);
        assert_eq!(outcomes[0].error.as_deref(), Some("RX 页越界"));
        assert_eq!(outcomes[0].new_offset, 10);
    }

    #[test]
    fn duplicate_serial_raw_page_is_not_parsed_twice() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(7, 24, 80);
        worker.wait_idle_for_test();
        let page = crate::host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":0}"#,
        )
        .unwrap();
        assert!(worker.send_serial_raw(7, "A".to_string(), 0, Ok(page.clone())));
        assert!(worker.send_serial_raw(7, "A".to_string(), 0, Ok(page)));
        let outcomes = wait_outcomes(&worker, 2);
        assert_eq!(outcomes.len(), 2);
        assert!(outcomes.iter().all(|o| o.error.is_none()));
        assert_eq!(outcomes[1].new_offset, 5);
        let snapshot = worker.take_new_snapshot(0, 7).expect("snapshot");
        assert_eq!(snapshot.contents(), "hello", "重复页不得二次写入解析器");
    }

    #[test]
    fn ui_poll_and_enqueue_never_wait_for_background_parse_and_queue_rejects_explicitly() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.wait_idle_for_test();
        let baseline = worker.take_new_snapshot(0, 1).expect("baseline");
        worker.set_parse_delay_for_test(120);
        assert!(worker.send_bytes(1, b"warm".to_vec()));
        assert!(worker.wait_busy_for_test(Duration::from_secs(2)));

        // 后台处理大输入期间，UI 轮询/投递都必须立即可返回。
        let started = Instant::now();
        assert!(worker
            .take_new_snapshot(baseline.revision, 1)
            .is_none());
        assert!(worker.take_outcomes().is_empty());
        assert!(worker.send_bytes(1, b"tail".to_vec()));
        assert!(
            started.elapsed() < Duration::from_millis(80),
            "UI 轮询/投递被后台解析阻塞: {:?}",
            started.elapsed()
        );

        // 后台仍忙时填满命令队列；队列满必须显式返回 false，不能等待或静默吞掉。
        let started = Instant::now();
        let mut accepted = 0usize;
        let mut rejected = 0usize;
        for _ in 0..(VT_QUEUE_MAX_COMMANDS + 16) {
            if worker.send_bytes(1, vec![b'a'; 16]) {
                accepted += 1;
            } else {
                rejected += 1;
            }
        }
        assert!(accepted >= VT_QUEUE_MAX_COMMANDS - 1);
        assert!(rejected > 0, "队列满必须显式拒绝");
        assert!(
            started.elapsed() < Duration::from_millis(80),
            "队列满时投递被阻塞: {:?}",
            started.elapsed()
        );
        worker.set_parse_delay_for_test(0);
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0, 1).expect("snapshot");
        assert_eq!(snapshot.generation, 1);
        assert_eq!((snapshot.rows, snapshot.cols), (24, 80));
        assert!(!snapshot.contents().is_empty(), "已接受的队列命令应被处理");
    }

    #[test]
    fn large_surface_snapshot_is_built_off_lock_so_poll_stays_bounded() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.wait_idle_for_test();
        let baseline = worker.take_new_snapshot(0, 1).expect("baseline");
        worker.set_parse_delay_for_test(80);
        assert!(worker.screen_snapshot(1, 400, 1000, b"head".to_vec()));
        assert!(worker.wait_busy_for_test(Duration::from_secs(2)));
        let started = Instant::now();
        assert!(worker
            .take_new_snapshot(baseline.revision, 1)
            .is_none());
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "大尺寸快照构建期间 UI 轮询有界: {:?}",
            started.elapsed()
        );
        worker.set_parse_delay_for_test(0);
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0, 1).expect("large snapshot");
        assert_eq!((snapshot.rows, snapshot.cols), (400, 1000));
        assert_eq!(snapshot.contents(), "head");
    }

    #[test]
    fn large_snapshot_build_does_not_block_send_bytes_or_take_outcomes() {
        let mut worker = VtWorker::default();
        worker.ensure_started(None);
        worker.reset(1, 24, 80);
        worker.wait_idle_for_test();
        let baseline = worker.take_new_snapshot(0, 1).expect("baseline");
        worker.set_snapshot_build_delay_for_test(120);
        assert!(worker.screen_snapshot(1, 400, 1000, b"head".to_vec()));
        assert!(worker.wait_busy_for_test(Duration::from_secs(2)));

        // 大表面快照构建期间（锁外），UI 的 send_bytes / take_outcomes / take_new_snapshot
        // 都必须立即返回且不丢状态。
        let started = Instant::now();
        assert!(worker
            .take_new_snapshot(baseline.revision, 1)
            .is_none());
        assert!(worker.take_outcomes().is_empty());
        assert!(worker.send_bytes(1, b"tail".to_vec()));
        assert!(
            started.elapsed() < Duration::from_millis(50),
            "大快照构建期间 UI 投递/取结果被阻塞: {:?}",
            started.elapsed()
        );
        worker.set_snapshot_build_delay_for_test(0);
        worker.wait_idle_for_test();
        let snapshot = worker.take_new_snapshot(0, 1).expect("large snapshot");
        assert_eq!((snapshot.rows, snapshot.cols), (400, 1000));
        assert_eq!(snapshot.contents(), "headtail");
    }

    #[test]
    fn blank_snapshot_has_rows_cols_generation_and_unique_revision() {
        let blank = VtSnapshot::blank(3, 2, 5);
        assert_eq!(blank.generation, 3);
        assert_eq!(blank.rows, 2);
        assert_eq!(blank.cols, 5);
        assert!(blank.revision > 0);
        assert_eq!(blank.contents(), "");
        let other = VtSnapshot::blank(4, 2, 5);
        assert!(other.revision > blank.revision);
    }

    #[test]
    fn p2_row_signatures_track_color_cursor_wide_chars_and_alternate_screen() {
        let base = snapshot_for_test(1, 4, 10, b"hi");
        let same = snapshot_for_test(2, 4, 10, b"hi");
        let sig = |s: &VtSnapshot, r: u16| s.row_signature(r);
        for r in 0..4 {
            assert_eq!(sig(&base, r), sig(&same, r), "相同内容/样式/光标行签名一致");
        }
        assert_ne!(sig(&base, 0), sig(&base, 1), "文本行与空白行签名不同");

        let red = snapshot_for_test(1, 4, 10, b"\x1b[31mhi\x1b[0m");
        assert_ne!(sig(&base, 0), sig(&red, 0));
        assert_eq!(sig(&base, 1), sig(&red, 1), "未变化行签名不变");

        // 反显 + 颜色：fg/bg 互换后的有效样式进入签名（默认色反显互换后无视觉差异）。
        let reverse = snapshot_for_test(1, 4, 10, b"\x1b[31;7mhi\x1b[0m");
        assert_ne!(sig(&red, 0), sig(&reverse, 0));

        // 光标反显落在着色单元格上改变该行样式签名。
        let cursor_on_colored = snapshot_for_test(1, 4, 10, b"\x1b[31mhi\x1b[1;1H");
        assert_ne!(sig(&red, 0), sig(&cursor_on_colored, 0));

        // 宽字符（CJK 2 列）保留 cols 与文本，签名变化。
        let wide = snapshot_for_test(1, 4, 10, "中".as_bytes());
        assert_ne!(sig(&base, 0), sig(&wide, 0));
        let run = &wide.row_runs(0)[0];
        assert!(run.text.starts_with('中'));
        assert_eq!(run.cols, 10);

        // 备用屏：alternate_screen 标记与内容/签名同步变化。
        let alt = snapshot_for_test(1, 4, 10, b"\x1b[?1049hALT");
        assert!(alt.alternate_screen);
        assert_ne!(sig(&base, 0), sig(&alt, 0));
        assert_eq!(alt.contents(), "ALT");
        assert_eq!(sig(&base, 1), sig(&alt, 1));

        // 空白快照所有行签名一致。
        let blank = VtSnapshot::blank(1, 4, 10);
        for r in 0..4 {
            assert_eq!(sig(&blank, r), sig(&blank, 0));
        }
    }
}
