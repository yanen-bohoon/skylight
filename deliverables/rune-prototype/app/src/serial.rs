use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use host_source::{HostCommand, Json};
use rune::{Key, KeyEvent};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Op {
    /// R1：旧 sidebar 新建会话卡带项目/名称/存在策略等完整参数的 serial.open。
    OpenJson(String),
    Write(String),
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
    pub ending: usize,
    pub ascii: bool,
}
impl Default for Panel {
    fn default() -> Self {
        Self {
            owner: None,
            drafts: Default::default(),
            ending: 0,
            ascii: false,
        }
    }
}
pub fn target(s: &State) -> Option<String> {
    if !crate::startup::can_operate(s) {
        return None;
    }
    let id = s.host_selected.as_ref()?;
    let session = host_session(s, id)?;
    (s.host_mode && session.session_type == "serial" && session.online())
        .then(|| id.clone())
}
fn enqueue(s: &mut State, id: String, op: Op) -> bool {
    if crate::update::hardware_update_block_reason(s).is_some() {
        s.send_error = Some(crate::update::UPDATE_IN_PROGRESS_CODE.to_string());
        s.host_action_error = Some(crate::update::UPDATE_IN_PROGRESS_MESSAGE.to_string());
        return false;
    }
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.into());
        return false;
    }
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
pub fn sync_draft(s: &mut State) {
    if !s.host_mode {
        return;
    }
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
            reset = true;
        }
        panel
            .drafts
            .retain(|id, _| s.host_sessions.iter().any(|h| &h.id == id));
    }
    if reset {
        s.mark_dirty(region::STATUS | region::LOG | region::SEND | region::TOPBAR);
    }
}
pub fn receive(s: &mut State, id: String, op: Op, result: Result<Json, String>) {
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
                Op::OpenJson(_) => {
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
            };
            let _ = msg;
        }
    }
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
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_selected = Some("S".into());
        s.host_sessions.push(host_source::SessionInfo {
            id: "S".into(),
            name: "S".into(),
            path: "/dev/ttyS0".into(),
            baud: 115200,
            project: String::new(),
            project_key: String::new(),
            object_key: String::new(),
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
            port: 0,
            external: false,
            error_code: String::new(),
            error_message: String::new(),
            host_key_notice: false,
            key_status: String::new(),
            dev_session_id: String::new(),
            topic_id: String::new(),
            topic_name: String::new(),
            is_default: false,
            round_count: 0,
            active_round_id: String::new(),
            interrupted: false,
            gap_count: 0,
            close_reason: String::new(),
            live_session_id: String::new(),
            object_name: String::new(),
            topic_count: 0,
            latest_round_number: 0,
            debug: None,
        });
        s.host_cmd = Some(command_tx);
        (s, command_rx)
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
    fn sync_draft_keeps_per_session_send_draft() {
        let (mut s, _rx) = serial_state();
        sync_draft(&mut s);
        s.send = TextEdit::new("hello");
        s.host_selected = Some("B".into());
        sync_draft(&mut s);
        assert_eq!(s.send.text, "");
        s.send = TextEdit::new("other");
        s.host_selected = Some("S".into());
        sync_draft(&mut s);
        assert_eq!(s.send.text, "hello");
    }
}
