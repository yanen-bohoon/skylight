use super::*;
use crate::vt::{VtSnapshot, VtWorker};
use base64::{Engine, engine::general_purpose::STANDARD};
use host_source::{HostCommand, Json};
use rune::{Key, KeyEvent};

/// 串口 raw 请求等待回执的初始上限（秒）；超时后显式报错并以新 token 重试。
const SERIAL_RAW_TIMEOUT_S: f64 = 1.0;
/// 连续超时后 watchdog 超时指数退避上限，避免慢 Host 下每秒堆积重复 Raw RPC。
const SERIAL_RAW_TIMEOUT_MAX_S: f64 = 8.0;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Op {
    Open(u32),
    /// R1：旧 sidebar 新建会话卡带项目/名称/存在策略等完整参数的 serial.open。
    OpenJson(String),
    Write(String),
    Read,
    Snapshot,
    Wait,
    /// P1/R-F2：raw 读取请求必须携带 VT 代次与单调请求 token，Host 原样回传用于拒绝迟到回执。
    Raw { offset: u64, generation: u64, token: u64 },
}

#[derive(Default)]
struct Draft {
    text: String,
    mode: usize,
    ending: usize,
    ascii: bool,
}

pub struct Panel {
    owner: Option<String>,
    drafts: std::collections::HashMap<String, Draft>,
    pub path: TextEdit,
    pub baud: TextEdit,
    pub opening: bool,
    pub ending: usize,
    pub ascii: bool,
    pub note: String,
    pub vt: Option<String>,
    /// P1：VT 后台解析线程与最新快照；前台只读快照（不做 vt100 解析/解码）。
    pub vt_worker: VtWorker,
    pub screen: std::sync::Arc<VtSnapshot>,
    pub(crate) vt_generation: u64,
    offset: u64,
    pub(crate) busy: bool,
    pub(crate) busy_since: f64,
    pub(crate) next: f64,
    /// 单调请求序号（不随代次/切换复位，保证 token 身份唯一）。
    raw_seq: u64,
    /// 当前唯一有效的在途 Raw 请求 token；超时/复位/收到回执后失效。
    raw_in_flight: Option<u64>,
    /// 当前 watchdog 超时（连续超时时指数增长，成功 outcome 后复位）。
    raw_timeout_s: f64,
}
impl Default for Panel {
    fn default() -> Self {
        Self {
            owner: None,
            drafts: Default::default(),
            path: TextEdit::new(""),
            baud: TextEdit::new("115200"),
            opening: false,
            ending: 0,
            ascii: false,
            note: String::new(),
            vt: None,
            vt_worker: VtWorker::default(),
            screen: std::sync::Arc::new(VtSnapshot::blank(0, 24, 80)),
            vt_generation: 0,
            offset: 0,
            busy: false,
            busy_since: 0.,
            next: 0.,
            raw_seq: 0,
            raw_in_flight: None,
            raw_timeout_s: SERIAL_RAW_TIMEOUT_S,
        }
    }
}
pub fn target(s: &State) -> Option<String> {
    let id = s.host_selected.as_ref()?;
    let session = host_session(s, id)?;
    (s.host_mode && session.session_type == "serial" && session.online())
        .then(|| id.clone())
}
/// 串口 VT 是否处于活动状态：仅当当前选中目标就是打开的 VT 会话（与 `poll` 一致）。
fn active(s: &State) -> bool {
    s.serial
        .vt
        .as_ref()
        .is_some_and(|vt| target(s).as_ref() == Some(vt))
}
/// 清掉串口 VT 自身产生的旧 action error（复位/切代后不残留到新屏幕提示）。
fn clear_serial_action_error(s: &mut State) {
    if s.host_action_error.as_deref().is_some_and(|error| {
        error.starts_with("串口")
            || error.starts_with("控制队列溢出，串口")
            || error == "VT 后台队列不可用"
            || error.starts_with("RX ")
    }) {
        s.host_action_error = None;
    }
}
fn enqueue(s: &mut State, id: String, op: Op) -> bool {
    if s.host_cmd
        .as_ref()
        .is_some_and(|tx| tx.try_send(HostCommand::Serial(id, op)).is_ok())
    {
        true
    } else {
        s.host_action_error = Some("Host 未连接或命令队列已满".into());
        false
    }
}
pub fn open(s: &mut State) {
    let path = s.serial.path.text.trim().to_owned();
    if let Ok(baud @ 1..) = s.serial.baud.text.parse::<u32>() {
        if !path.is_empty() && path.len() <= 256 {
            if enqueue(s, path, Op::Open(baud)) {
                s.serial.opening = false;
            }
            return;
        }
    }
    s.host_action_error = Some("请填写串口路径和正整数波特率".into());
}
pub fn request(s: &mut State, op: Op) {
    if let Some(id) = target(s) {
        enqueue(s, id, op);
    }
}
fn encode(text: &str, hex: bool, ending: usize, ascii: bool) -> Result<Vec<u8>, &'static str> {
    // 返回旧 sendErrorLabel 的 code（display.rs send_error_label 负责文案）。
    if text.is_empty() {
        return Err("serialLog/empty-payload");
    }
    if text.len() > 196608 {
        return Err("serialLog/invalid-encoding");
    }
    let bytes = if hex {
        let digits: Vec<_> = text.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
        if digits.is_empty() || digits.len() % 2 != 0 || !digits.iter().all(u8::is_ascii_hexdigit) {
            return Err("serialLog/invalid-hex");
        }
        digits
            .chunks_exact(2)
            .map(|p| {
                ((p[0] as char).to_digit(16).unwrap() * 16 + (p[1] as char).to_digit(16).unwrap())
                    as u8
            })
            .collect()
    } else {
        let msg = format!("{}{}", text, ["\r\n", "\n", "\r", ""][ending]);
        if ascii && !msg.is_ascii() {
            return Err("serialLog/non-ascii");
        }
        msg.into_bytes()
    };
    if bytes.len() > 65536 {
        return Err("serialLog/invalid-encoding");
    }
    Ok(bytes)
}
pub fn send(s: &mut State) {
    let Some(id) = target(s) else { return };
    s.send_error = None;
    match encode(
        &s.send.text,
        s.send_mode == 1,
        s.serial.ending,
        s.serial.ascii,
    ) {
        Ok(bytes) => {
            if enqueue(s, id, Op::Write(STANDARD.encode(bytes))) {
                s.send = TextEdit::new("")
            }
        }
        Err(code) => s.send_error = Some(code.to_string()),
    }
}
/// 启动/重建面板的 VT 后台解析器，并把代次推进（旧代次排队字节/结果作废）。
fn reset_vt(s: &mut State, rows: u16, cols: u16) {
    let generation = s.serial.vt_generation.wrapping_add(1);
    s.serial.vt_generation = generation;
    s.serial.vt_worker.ensure_started(s.waker.clone());
    s.serial.vt_worker.reset(generation, rows, cols);
    s.serial.screen = std::sync::Arc::new(VtSnapshot::blank(generation, rows, cols));
    s.serial.offset = 0;
    s.serial.busy = false;
    s.serial.busy_since = 0.;
    s.serial.next = 0.;
    // R-F2：旧代次在途 Raw 回执随代次切换失效，watchdog 状态归零。
    s.serial.raw_in_flight = None;
    s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
    s.serial.note.clear();
    clear_serial_action_error(s);
    s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::SEND | region::TOPBAR);
}
pub fn toggle(s: &mut State) {
    s.serial.vt = if s.serial.vt.is_some() {
        None
    } else {
        target(s)
    };
    reset_vt(s, 24, 80);
}
pub fn sync_draft(s: &mut State) {
    if !s.host_mode {
        return;
    }
    let waker = s.waker.clone();
    let mut reset = false;
    {
        let panel = &mut s.serial;
        if panel.owner != s.host_selected {
            if let Some(id) = panel.owner.take() {
                panel.drafts.insert(
                    id,
                    Draft {
                        text: s.send.text.clone(),
                        mode: s.send_mode,
                        ending: panel.ending,
                        ascii: panel.ascii,
                    },
                );
            }
            panel.owner = s.host_selected.clone();
            let d = panel
                .owner
                .as_ref()
                .and_then(|id| panel.drafts.remove(id))
                .unwrap_or_default();
            s.send = TextEdit::new(d.text);
            s.send_mode = d.mode;
            panel.ending = d.ending;
            panel.ascii = d.ascii;
            panel.vt = None;
            panel.note.clear();
            let generation = panel.vt_generation.wrapping_add(1);
            panel.vt_generation = generation;
            panel.vt_worker.ensure_started(waker);
            panel.vt_worker.reset(generation, 24, 80);
            panel.screen = std::sync::Arc::new(VtSnapshot::blank(generation, 24, 80));
            panel.offset = 0;
            panel.busy = false;
            panel.busy_since = 0.;
            panel.next = 0.;
            panel.raw_in_flight = None;
            panel.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
            reset = true;
        }
        panel
            .drafts
            .retain(|id, _| s.host_sessions.iter().any(|h| &h.id == id));
    }
    if reset {
        clear_serial_action_error(s);
        s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::SEND | region::TOPBAR);
    }
}
/// 消费 VT 后台线程的快照与串口 raw 结果（只搬运不可变快照/元数据，不做解析）。
pub fn poll_worker(s: &mut State) -> bool {
    let mut dirty = false;
    // F1：仅在 VT 激活（当前目标 == vt）且快照代次与当前面板代次一致时写回，
    // 绝不把旧代次/非活动快照写进新代次。
    if !active(s) {
        return false;
    }
    let generation = s.serial.vt_generation;
    if let Some(snapshot) = s
        .serial
        .vt_worker
        .take_new_snapshot(s.serial.screen.revision, generation)
    {
        if snapshot.generation == generation {
            s.serial.screen = snapshot;
            s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG);
            dirty = true;
        }
    }
    for outcome in s.serial.vt_worker.take_outcomes() {
        if s.serial.vt.as_ref() != Some(&outcome.session_id)
            || s.serial.vt_generation != outcome.generation
            || s.serial.offset != outcome.offset
            || !s.serial.busy
        {
            continue;
        }
        s.serial.busy = false;
        s.serial.busy_since = 0.;
        s.serial.raw_in_flight = None;
        s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
        if let Some(error) = outcome.error {
            s.serial.vt = None;
            s.serial.offset = outcome.offset;
            s.serial.note = format!("RX 解析失败：{error}");
            s.host_action_error = Some(error);
            s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::TOPBAR | region::SEND);
            dirty = true;
            continue;
        }
        s.serial.offset = outcome.new_offset;
        if s.host_action_error.as_deref() == Some("串口 RX 回执丢失，已重试") {
            s.host_action_error = None;
        }
        if outcome.lost > 0. {
            s.serial.note = format!("归档缺失 {} B", outcome.lost);
        } else if s.serial.note.starts_with("串口 RX")
            || s.serial.note.starts_with("控制队列溢出")
            || s.serial.note.starts_with("VT 后台")
        {
            s.serial.note.clear();
        }
        s.mark_dirty(region::STATUS | region::TERMINAL | region::LOG);
        dirty = true;
    }
    dirty
}
pub fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    let mut dirty = poll_worker(s);
    let Some(id) = s.serial.vt.clone() else {
        return dirty;
    };
    if target(s) != Some(id.clone()) {
        s.serial.vt = None;
        s.serial.busy = false;
        s.serial.busy_since = 0.;
        s.serial.raw_in_flight = None;
        s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
        clear_serial_action_error(s);
        s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::SEND);
        dirty = true;
        return dirty;
    }
    // F3/R-F2：仅在等待 Raw 回执（有当前 token）时启用 watchdog；超时失效旧 token，
    // 显式报错并以新 token 重试；连续超时指数延长超时，避免慢 Host 每秒堆积 RPC。
    if s.serial.busy
        && s.serial.raw_in_flight.is_some()
        && now - s.serial.busy_since >= s.serial.raw_timeout_s
    {
        s.serial.busy = false;
        s.serial.busy_since = 0.;
        s.serial.next = now;
        s.serial.raw_in_flight = None;
        s.serial.raw_timeout_s = (s.serial.raw_timeout_s * 2.0).min(SERIAL_RAW_TIMEOUT_MAX_S);
        s.serial.note = "串口 RX 回执超时，重试中".into();
        s.host_action_error = Some("串口 RX 回执丢失，已重试".into());
        s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::TOPBAR);
        dirty = true;
    }
    if !s.serial.busy && now >= s.serial.next {
        s.serial.raw_seq = s.serial.raw_seq.wrapping_add(1).max(1);
        let token = s.serial.raw_seq;
        let op = Op::Raw {
            offset: s.serial.offset,
            generation: s.serial.vt_generation,
            token,
        };
        s.serial.busy = enqueue(s, id, op);
        if s.serial.busy {
            s.serial.busy_since = now;
            s.serial.raw_in_flight = Some(token);
        } else {
            s.serial.busy_since = 0.;
            s.serial.raw_in_flight = None;
            s.serial.note = "串口 RX 请求发送失败，将重试".into();
            s.mark_dirty(region::STATUS | region::LOG);
            dirty = true;
        }
        s.serial.next = now + 0.15;
    }
    tx.wake_at(now + 0.15);
    dirty
}

/// F3：控制队列溢出导致串口 raw 回执可能丢失时，显式记录并复位 busy 让下一轮重试。
pub(crate) fn recover_from_control_drops(s: &mut State, drops: crate::event_hub::QueueDrops) -> bool {
    if !active(s) {
        return false;
    }
    // 控制队列溢出可能丢失回执：当前 token 作废，按原 offset 用新 token 重试。
    s.serial.raw_in_flight = None;
    s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
    if s.serial.busy {
        s.serial.busy = false;
        s.serial.busy_since = 0.;
        s.serial.next = 0.;
        s.serial.note = format!(
            "控制队列溢出（{} 事件/{} 行），串口 RX 回执丢失，已重试",
            drops.dropped_events, drops.dropped_lines
        );
        s.host_action_error = Some("控制队列溢出，串口 RX 回执可能丢失，已重试".into());
        s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::TOPBAR | region::SEND);
    } else {
        s.serial.note = format!(
            "控制队列溢出 {} 事件/{} 行",
            drops.dropped_events, drops.dropped_lines
        );
        s.mark_dirty(region::STATUS | region::LOG);
    }
    true
}
pub fn receive(s: &mut State, id: String, op: Op, result: Result<Json, String>) {
    if let Op::Raw {
        offset,
        generation: op_generation,
        token,
    } = op
    {
        // R-F2：仅接受当前激活会话、当前 VT 代次、当前 offset 且 token 仍是唯一在途请求的回执；
        // 旧代次/旧 token 的迟到回执直接忽略（不计错误、不清 busy、不写新屏幕/offset）。
        let Some(expected_token) = s.serial.raw_in_flight else {
            return;
        };
        if s.serial.vt.as_ref() != Some(&id)
            || s.serial.vt_generation != op_generation
            || s.serial.offset != offset
            || expected_token != token
            || !s.serial.busy
        {
            return;
        }
        s.serial.raw_in_flight = None;
        // P1：base64 解码与 vt100 解析都在后台 VT 线程；前台只转交原始结果。
        let generation = s.serial.vt_generation;
        if !s
            .serial
            .vt_worker
            .send_serial_raw(generation, id, offset, result)
        {
            s.serial.busy = false;
            s.serial.busy_since = 0.;
            s.serial.next = 0.;
            s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
            s.serial.note = "VT 后台队列满，RX 页未处理，将重试".into();
            s.host_action_error = Some("VT 后台队列不可用".into());
            s.mark_dirty(region::STATUS | region::TERMINAL | region::TOPBAR | region::LOG);
            return;
        }
        // 回执已转交后台解析；保持 busy，直到后台 outcome 在 poll_worker 中推进 offset。
        s.serial.busy = true;
        s.serial.busy_since = s.now;
        s.serial.raw_timeout_s = SERIAL_RAW_TIMEOUT_S;
        return;
    }
    match result {
        Err(e) => {
            if matches!(op, Op::Write(_)) {
                // 旧 terminal-view.js sendErrorLabel：写失败落面板操作条，不进顶部错误条。
                s.send_error = Some(e);
            } else {
                s.host_action_error = Some(format!("{id} · {e}"));
            }
        }
        Ok(value) => {
            if matches!(&op, Op::Write(_)) {
                s.send_error = None;
            }
            let msg = match op {
                Op::Open(_) | Op::OpenJson(_) => {
                    if let Some(id) = value
                        .get("session")
                        .and_then(|v| v.get("id"))
                        .and_then(Json::as_str)
                    {
                        activate_host_session(s, id);
                    }
                    "已连接".into()
                }
                Op::Write(_) => format!(
                    "手动发送 {} B",
                    value
                        .get("bytesWritten")
                        .and_then(Json::as_f64)
                        .unwrap_or(0.)
                ),
                Op::Read | Op::Snapshot => {
                    let lines = value.get("lines").and_then(Json::as_array).unwrap_or(&[]);
                    format!(
                        "{op:?} · {} 行 {}",
                        lines.len(),
                        lines
                            .last()
                            .and_then(|l| l.get("text"))
                            .and_then(Json::as_str)
                            .unwrap_or("")
                    )
                }
                Op::Wait => format!(
                    "状态 {}",
                    value
                        .get("event")
                        .and_then(Json::as_str)
                        .or_else(|| value.get("status").and_then(Json::as_str))
                        .unwrap_or("在线")
                ),
                Op::Raw { .. } => unreachable!(),
            };
            s.serial.note = format!("{id} · {msg}").chars().take(48).collect();
        }
    }
}
pub fn key(s: &mut State, ev: &KeyEvent, _: &mut rune::Tx) -> bool {
    if s.serial.vt.is_none() || s.serial.vt != target(s) {
        return false;
    }
    let Some(data) = key_data(ev, s.serial.screen.application_cursor) else {
        return false;
    };
    if !data.is_empty() && data.len() <= 65536 {
        request(s, Op::Write(STANDARD.encode(data)));
    }
    true
}
pub fn key_data(ev: &KeyEvent, application: bool) -> Option<String> {
    let prefix = if application { "\x1bO" } else { "\x1b[" };
    let data = match &ev.key {
        Key::Text(t) if ev.mods.ctrl && t.len() == 1 => {
            ((t.as_bytes()[0] & 31) as char).to_string()
        }
        Key::Text(t) => t.clone(),
        Key::Enter => "\r".into(),
        Key::Backspace => "\x7f".into(),
        Key::Tab => "\t".into(),
        Key::Escape => "\x1b".into(),
        Key::Delete => "\x1b[3~".into(),
        Key::PageUp => "\x1b[5~".into(),
        Key::PageDown => "\x1b[6~".into(),
        Key::Up => format!("{prefix}A"),
        Key::Down => format!("{prefix}B"),
        Key::Right => format!("{prefix}C"),
        Key::Left => format!("{prefix}D"),
        Key::Home => format!("{prefix}H"),
        Key::End => format!("{prefix}F"),
        _ => return None,
    };
    Some(data)
}
#[cfg(test)]
mod tests {
    use super::*;

    fn serial_state() -> (State, std::sync::mpsc::Receiver<HostCommand>) {
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(16);
        let mut s = State::default();
        s.host_mode = true;
        s.host_selected = Some("S".into());
        s.host_sessions.push(host_source::SessionInfo {
            id: "S".into(),
            name: "S".into(),
            path: "/dev/ttyS0".into(),
            baud: 115200,
            project: String::new(),
            session_type: "serial".into(),
            state: "open".into(),
            presence: "online".into(),
            active: true,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: "human".into(),
            agent: String::new(),
            opened_at: 0.0,
            data_bits: 8,
            parity: "none".into(),
            stop_bits: 1,
            flow: "none".into(),
            presence_policy: "strict".into(),
            port: 0,
            external: false,
            error_code: String::new(),
            error_message: String::new(),
            host_key_notice: false,
            key_status: String::new(),
        });
        s.host_cmd = Some(command_tx);
        (s, command_rx)
    }

    fn wait_screen(s: &mut State, expected: &str) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while std::time::Instant::now() < deadline {
            s.serial.vt_worker.wait_idle_for_test();
            poll_worker(s);
            if s.serial.screen.contents() == expected {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        panic!(
            "等待串口屏幕 {expected:?} 超时，实际 {:?}",
            s.serial.screen.contents()
        );
    }

    fn recv_raw(rx: &std::sync::mpsc::Receiver<HostCommand>) -> (String, u64, u64, u64) {
        match rx.try_recv().expect("应发送 Op::Raw") {
            HostCommand::Serial(id, Op::Raw {
                offset,
                generation,
                token,
            }) => (id, offset, generation, token),
            other => panic!("unexpected {other:?}"),
        }
    }

    fn raw_page(offset: u64, text: &str) -> Result<Json, String> {
        let bytes = STANDARD.encode(text.as_bytes());
        Ok(host_source::parse_json(&format!(
            r#"{{"bytes":"{bytes}","byteOffset":{offset}}}"#
        ))
        .unwrap())
    }

    fn active_serial_vt(s: &mut State, generation: u64) {
        s.serial.vt = Some("S".into());
        s.serial.vt_generation = generation;
        s.serial.vt_worker.ensure_started(None);
        s.serial.vt_worker.reset(generation, 24, 80);
        s.serial.vt_worker.wait_idle_for_test();
        s.serial.screen = std::sync::Arc::new(VtSnapshot::blank(generation, 24, 80));
    }

    #[test]
    fn send_bytes() {
        assert!(encode("中", false, 0, true).is_err());
        assert_eq!(encode("A", false, 0, true).unwrap(), [65, 13, 10]);
        assert_eq!(encode("00 ff", true, 0, false).unwrap(), [0, 255]);
        for bad in ["a", " ", "gg"] {
            assert!(encode(bad, true, 0, false).is_err())
        }
        assert!(encode(&"x".repeat(65537), false, 3, false).is_err());
    }

    #[test]
    fn reset_switch_and_inactive_poll_never_show_stale_screen() {
        let (mut s, _rx) = serial_state();
        s.serial.vt = Some("S".into());
        s.serial.vt_generation = 1;
        s.serial.vt_worker.ensure_started(None);
        s.serial.vt_worker.reset(1, 24, 80);
        s.serial.vt_worker.wait_idle_for_test();
        s.serial.screen = std::sync::Arc::new(VtSnapshot::blank(1, 24, 80));
        assert!(s.serial.vt_worker.send_bytes(1, b"old".to_vec()));
        wait_screen(&mut s, "old");

        // 重建/重连：reset_vt 推进代次并立即清空本地屏幕，旧代次快照不得写回。
        reset_vt(&mut s, 24, 80);
        assert_eq!(s.serial.vt_generation, 2);
        assert_eq!(s.serial.screen.generation, 2);
        assert!(s.serial.screen.contents().is_empty());
        assert!(s.serial.raw_in_flight.is_none());
        poll_worker(&mut s);
        s.serial.vt_worker.wait_idle_for_test();
        poll_worker(&mut s);
        assert!(
            s.serial.screen.contents().is_empty(),
            "reset 后旧内容不得显示"
        );

        assert!(s.serial.vt_worker.send_bytes(2, b"new".to_vec()));
        wait_screen(&mut s, "new");

        // 非激活（VT 关闭）时后台即使产生新快照也不得写回面板 screen。
        s.serial.vt = None;
        assert!(s.serial.vt_worker.send_bytes(2, b"hidden".to_vec()));
        s.serial.vt_worker.wait_idle_for_test();
        poll_worker(&mut s);
        assert_eq!(s.serial.screen.contents(), "new");

        // active 定义为 serial::target(s) == vt：vt 仍打开但目标已不是它时也不得写回。
        s.serial.vt = Some("S".into());
        s.host_selected = Some("OTHER".into());
        assert!(s.serial.vt_worker.send_bytes(2, b"mismatch".to_vec()));
        s.serial.vt_worker.wait_idle_for_test();
        assert!(!poll_worker(&mut s), "目标不一致时 poll_worker 不得写回");
        assert_eq!(s.serial.screen.contents(), "new");
        s.host_selected = Some("S".into());
        assert!(poll_worker(&mut s), "目标恢复后活动 VT 接纳最新快照");
        assert_eq!(s.serial.screen.contents(), "newhiddenmismatch");
    }

    #[test]
    fn sync_draft_switch_starts_new_generation_blank() {
        let (mut s, _rx) = serial_state();
        sync_draft(&mut s);
        assert!(s.serial.vt.is_none());
        assert_eq!(s.serial.screen.generation, s.serial.vt_generation);
        assert!(s.serial.screen.contents().is_empty());
        let old_revision = s.serial.screen.revision;
        let old_generation = s.serial.vt_generation;
        s.host_selected = Some("B".into());
        sync_draft(&mut s);
        assert!(s.serial.vt_generation > old_generation);
        assert_eq!(s.serial.screen.generation, s.serial.vt_generation);
        assert!(s.serial.screen.revision > old_revision);
        assert!(s.serial.screen.contents().is_empty());
        assert!(!s.serial.busy);
        assert_eq!(s.serial.offset, 0);
        assert!(s.serial.raw_in_flight.is_none());
        assert_eq!(s.serial.raw_timeout_s, SERIAL_RAW_TIMEOUT_S);
    }

    #[test]
    fn raw_outcome_advances_offset_and_reports_explicit_error() {
        let (mut s, _rx) = serial_state();
        active_serial_vt(&mut s, 7);
        s.serial.offset = 0;
        s.serial.busy = true;
        let page = host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":0,"lostBytes":12}"#,
        )
        .unwrap();
        assert!(s.serial.vt_worker.send_serial_raw(7, "S".into(), 0, Ok(page)));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while s.serial.offset != 5 && std::time::Instant::now() < deadline {
            s.serial.vt_worker.wait_idle_for_test();
            poll_worker(&mut s);
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(s.serial.offset, 5);
        assert!(!s.serial.busy);
        assert!(s.serial.note.contains("归档缺失 12"));
        wait_screen(&mut s, "hello");

        s.serial.busy = true;
        let bad = host_source::parse_json(
            r#"{"bytes":"aGVsbG8=","byteOffset":99}"#,
        )
        .unwrap();
        assert!(s.serial.vt_worker.send_serial_raw(7, "S".into(), 5, Ok(bad)));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while s.serial.vt.is_some() && std::time::Instant::now() < deadline {
            s.serial.vt_worker.wait_idle_for_test();
            poll_worker(&mut s);
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert!(s.serial.vt.is_none(), "解析错误后显式停用并报错");
        assert_eq!(s.serial.offset, 5);
        assert!(!s.serial.busy);
        assert!(s.serial.note.contains("RX 解析失败"));
        assert!(s
            .host_action_error
            .as_deref()
            .is_some_and(|error| error.contains("RX 页越界")));
    }

    #[test]
    fn reset_then_late_old_raw_zero_response_is_ignored() {
        let (mut s, rx) = serial_state();
        active_serial_vt(&mut s, 1);
        s.serial.offset = 0;
        s.serial.next = 0.0;
        let mut tx = rune::Tx::default();
        poll(&mut s, 1.0, &mut tx);
        let (id, offset, generation, old_token) = recv_raw(&rx);
        assert_eq!((id.as_str(), offset, generation), ("S", 0, 1));
        assert!(s.serial.busy);
        assert_eq!(s.serial.raw_in_flight, Some(old_token));
        let old_op = Op::Raw {
            offset: 0,
            generation: 1,
            token: old_token,
        };

        // 关闭/重开或切换后 reset 到新代次，offset 同样回到 0。
        reset_vt(&mut s, 24, 80);
        assert_eq!(s.serial.vt_generation, 2);
        assert_eq!(s.serial.offset, 0);
        assert!(!s.serial.busy);
        assert!(s.serial.raw_in_flight.is_none());
        let blank_revision = s.serial.screen.revision;

        // 旧代次同 offset(0) 回执迟到：必须忽略（不写新屏幕/offset/busy、不触发解析）。
        receive(&mut s, "S".into(), old_op.clone(), raw_page(0, "oldpage"));
        assert!(!s.serial.busy);
        assert!(s.serial.raw_in_flight.is_none());
        assert_eq!(s.serial.offset, 0);
        assert_eq!(s.serial.vt_generation, 2);
        assert!(s.serial.vt.is_some());
        s.serial.vt_worker.wait_idle_for_test();
        assert!(!poll_worker(&mut s));
        assert_eq!(s.serial.screen.revision, blank_revision);
        assert!(s.serial.screen.contents().is_empty());

        // 新代次发出新的 Raw（代次=2 且新 token），旧 token 回执仍不得污染它。
        poll(&mut s, 1.5, &mut tx);
        let (id, offset, generation, new_token) = recv_raw(&rx);
        assert_eq!((id.as_str(), offset, generation), ("S", 0, 2));
        assert_ne!(new_token, old_token);
        assert!(s.serial.busy);
        assert_eq!(s.serial.raw_in_flight, Some(new_token));
        receive(&mut s, "S".into(), old_op, raw_page(0, "oldpage"));
        assert!(s.serial.busy);
        assert_eq!(s.serial.raw_in_flight, Some(new_token));
        assert_eq!(s.serial.offset, 0);
        s.serial.vt_worker.wait_idle_for_test();
        assert!(!poll_worker(&mut s));
        assert!(s.serial.screen.contents().is_empty());
    }

    #[test]
    fn watchdog_retry_issues_new_token_and_ignores_old_response() {
        let (mut s, rx) = serial_state();
        active_serial_vt(&mut s, 1);
        s.serial.offset = 0;
        s.serial.next = 0.0;
        let mut tx = rune::Tx::default();
        poll(&mut s, 1.0, &mut tx);
        let (_, _, generation, first_token) = recv_raw(&rx);
        assert_eq!(generation, 1);
        let first_op = Op::Raw {
            offset: 0,
            generation: 1,
            token: first_token,
        };
        assert_eq!(s.serial.raw_timeout_s, 1.0);

        // 1s 超时：显式报错并立即用新 token 重试，下一次超时延长到 2s。
        assert!(poll(&mut s, 2.0, &mut tx));
        assert!(s.serial.note.contains("超时"));
        assert!(s
            .host_action_error
            .as_deref()
            .is_some_and(|error| error.contains("丢失")));
        assert!(s.serial.busy, "超时后同一轮立即重试");
        assert_eq!(s.serial.busy_since, 2.0);
        assert_eq!(s.serial.raw_timeout_s, 2.0);
        let (_, offset, generation, retry_token) = recv_raw(&rx);
        assert_eq!((offset, generation), (0, 1));
        assert_ne!(retry_token, first_token);
        assert_eq!(s.serial.raw_in_flight, Some(retry_token));
        assert!(!poll(&mut s, 2.1, &mut tx));
        assert!(rx.try_recv().is_err(), "新请求在途时不得重复发送");

        // 旧 token 回执迟到：不误清 busy/offset，也不写旧页。
        s.now = 2.1;
        receive(&mut s, "S".into(), first_op, raw_page(0, "stale"));
        assert!(s.serial.busy);
        assert_eq!(s.serial.busy_since, 2.0);
        assert_eq!(s.serial.raw_in_flight, Some(retry_token));
        assert_eq!(s.serial.offset, 0);
        s.serial.vt_worker.wait_idle_for_test();
        assert!(!poll_worker(&mut s));
        assert!(s.serial.screen.contents().is_empty());

        // 当前 token 回执被接受并交给 worker；outcome 推进 offset/屏幕并复位退避。
        receive(
            &mut s,
            "S".into(),
            Op::Raw {
                offset: 0,
                generation: 1,
                token: retry_token,
            },
            raw_page(0, "hello"),
        );
        assert!(s.serial.raw_in_flight.is_none());
        assert!(s.serial.busy, "等待 worker outcome 期间保持 busy");
        wait_screen(&mut s, "hello");
        assert!(!s.serial.busy);
        assert_eq!(s.serial.offset, 5);
        assert_eq!(s.serial.raw_timeout_s, SERIAL_RAW_TIMEOUT_S);
        assert!(s.serial.note.is_empty(), "note={}", s.serial.note);
        assert!(s.host_action_error.is_none());
    }

    #[test]
    fn slow_host_over_one_second_does_not_pile_up_raw_requests() {
        let (mut s, rx) = serial_state();
        active_serial_vt(&mut s, 1);
        s.serial.offset = 0;
        s.serial.next = 0.0;
        let mut tx = rune::Tx::default();
        poll(&mut s, 1.0, &mut tx);
        let (_, _, _, first_token) = recv_raw(&rx);
        let first_op = Op::Raw {
            offset: 0,
            generation: 1,
            token: first_token,
        };

        // 首次 1s 超时重试换 token；随后 timeout 退避到 2s，不再每秒堆积。
        assert!(poll(&mut s, 2.0, &mut tx));
        let (_, _, _, retry_token) = recv_raw(&rx);
        assert_ne!(retry_token, first_token);
        assert_eq!(s.serial.raw_timeout_s, 2.0);

        // 原请求 1.6s 后才回执（旧 token）→ 忽略，不误改当前重试请求状态。
        s.now = 2.6;
        receive(&mut s, "S".into(), first_op, raw_page(0, "old"));
        assert!(s.serial.busy);
        assert_eq!(s.serial.busy_since, 2.0);
        assert_eq!(s.serial.raw_in_flight, Some(retry_token));
        assert_eq!(s.serial.offset, 0);
        s.serial.vt_worker.wait_idle_for_test();
        assert!(!poll_worker(&mut s));
        assert!(s.serial.screen.contents().is_empty());

        // 重试发出后 1.5s（旧逻辑 1s 会再发第三个请求）仍不得新增 RPC/超时。
        assert!(!poll(&mut s, 3.5, &mut tx));
        assert!(s.serial.busy);
        assert_eq!(s.serial.busy_since, 2.0);
        assert_eq!(s.serial.raw_in_flight, Some(retry_token));
        assert!(rx.try_recv().is_err(), "退避窗口内不得堆积重复 Raw RPC");

        // 慢 Host 的当前 token 回执正常生效。
        s.now = 3.6;
        receive(
            &mut s,
            "S".into(),
            Op::Raw {
                offset: 0,
                generation: 1,
                token: retry_token,
            },
            raw_page(0, "slow-ok"),
        );
        wait_screen(&mut s, "slow-ok");
        assert_eq!(s.serial.offset, 7);
        assert!(!s.serial.busy);
        assert_eq!(s.serial.raw_timeout_s, SERIAL_RAW_TIMEOUT_S);
    }

    #[test]
    fn raw_queue_full_reports_explicit_error_and_recovers_with_new_token() {
        let (mut s, rx) = serial_state();
        active_serial_vt(&mut s, 7);
        s.serial.offset = 0;
        s.serial.busy = true;
        s.serial.busy_since = 1.0;
        s.serial.raw_seq = 11;
        s.serial.raw_in_flight = Some(11);
        s.serial.vt_worker.set_parse_delay_for_test(120);
        assert!(s.serial.vt_worker.send_bytes(7, b"warm".to_vec()));
        assert!(s.serial.vt_worker.wait_busy_for_test(std::time::Duration::from_secs(2)));
        let mut accepted = 0usize;
        while s.serial.vt_worker.send_bytes(7, vec![b'a'; 4]) {
            accepted += 1;
            assert!(
                accepted < crate::vt::VT_QUEUE_MAX_COMMANDS + 16,
                "队列应已满并拒绝"
            );
        }
        assert!(accepted > 0);
        let started = std::time::Instant::now();
        receive(
            &mut s,
            "S".into(),
            Op::Raw {
                offset: 0,
                generation: 7,
                token: 11,
            },
            raw_page(0, "page"),
        );
        assert!(
            started.elapsed() < std::time::Duration::from_millis(80),
            "VT 队列满时 receive 不得阻塞: {:?}",
            started.elapsed()
        );
        assert!(!s.serial.busy);
        assert!(s.serial.raw_in_flight.is_none());
        assert_eq!(s.serial.next, 0.0);
        assert!(s.serial.note.contains("VT 后台队列满"));
        assert_eq!(s.host_action_error.as_deref(), Some("VT 后台队列不可用"));

        s.serial.vt_worker.set_parse_delay_for_test(0);
        s.serial.vt_worker.wait_idle_for_test();
        let mut tx = rune::Tx::default();
        poll(&mut s, 2.0, &mut tx);
        let (id, offset, generation, token) = recv_raw(&rx);
        assert_eq!((id.as_str(), offset, generation), ("S", 0, 7));
        assert!(token > 11, "恢复后必须换新 token: {token}");
        assert!(s.serial.busy);
        assert_eq!(s.serial.raw_in_flight, Some(token));
    }

    #[test]
    fn control_queue_overflow_resets_busy_and_retries() {
        let (mut s, rx) = serial_state();
        s.serial.vt = Some("S".into());
        s.serial.vt_generation = 1;
        s.serial.busy = true;
        s.serial.busy_since = 0.5;
        s.serial.next = 0.5;
        s.serial.raw_seq = 5;
        s.serial.raw_in_flight = Some(5);
        let drops = crate::event_hub::QueueDrops {
            dropped_events: 2,
            dropped_lines: 0,
        };
        assert!(recover_from_control_drops(&mut s, drops));
        assert!(!s.serial.busy);
        assert!(s.serial.raw_in_flight.is_none());
        assert!(s.serial.note.contains("控制队列溢出"));
        assert!(s
            .host_action_error
            .as_deref()
            .is_some_and(|error| error.contains("控制队列溢出")));
        let mut tx = rune::Tx::default();
        poll(&mut s, 1.0, &mut tx);
        assert!(s.serial.busy);
        let (id, offset, generation, token) = recv_raw(&rx);
        assert_eq!((id.as_str(), offset, generation), ("S", 0, 1));
        assert_eq!(token, 6, "控制溢出恢复后换新 token");
        assert_eq!(s.serial.raw_in_flight, Some(token));
    }
}
