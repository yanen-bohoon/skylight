use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use host_source::{HostCommand, Json};
use rune::{Key, KeyEvent};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Op {
    Open(u32),
    /// R1：旧 sidebar 新建会话卡带项目/名称/存在策略等完整参数的 serial.open。
    OpenJson(String),
    Write(String),
    Read,
    Snapshot,
    Wait,
    Raw(u64),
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
    pub parser: vt100::Parser,
    offset: u64,
    busy: bool,
    next: f64,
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
            parser: vt100::Parser::new(24, 80, 0),
            offset: 0,
            busy: false,
            next: 0.,
        }
    }
}
pub fn target(s: &State) -> Option<String> {
    let id = s.host_selected.as_ref()?;
    let session = host_session(s, id)?;
    (s.host_mode && session.session_type == "serial" && session.online())
        .then(|| id.clone())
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
pub fn toggle(s: &mut State) {
    s.serial.vt = if s.serial.vt.is_some() {
        None
    } else {
        target(s)
    };
    s.serial.parser = vt100::Parser::new(24, 80, 0);
    s.serial.offset = 0;
    s.serial.next = 0.;
}
pub fn sync_draft(s: &mut State) {
    if !s.host_mode {
        return;
    }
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
    }
    panel
        .drafts
        .retain(|id, _| s.host_sessions.iter().any(|h| &h.id == id));
}
pub fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) {
    let Some(id) = s.serial.vt.clone() else {
        return;
    };
    if target(s) != Some(id.clone()) {
        s.serial.vt = None;
        return;
    }
    if !s.serial.busy && now >= s.serial.next {
        s.serial.busy = enqueue(s, id, Op::Raw(s.serial.offset));
        s.serial.next = now + 0.15;
    }
    tx.wake_at(now + 0.15);
}
pub fn receive(s: &mut State, id: String, op: Op, result: Result<Json, String>) {
    if let Op::Raw(offset) = op {
        s.serial.busy = false;
        if s.serial.vt.as_ref() != Some(&id) || s.serial.offset != offset {
            return;
        }
        let page = result.and_then(|v| {
            let bytes = STANDARD
                .decode(v.get("bytes").and_then(Json::as_str).unwrap_or("!"))
                .map_err(|_| "RX base64 无效".to_owned())?;
            if bytes.len() > 32768
                || v.get("byteOffset").and_then(Json::as_f64) != Some(offset as f64)
            {
                return Err("RX 页越界".into());
            }
            Ok((
                bytes,
                v.get("lostBytes").and_then(Json::as_f64).unwrap_or(0.),
            ))
        });
        match page {
            Ok((bytes, lost)) => {
                s.serial.parser.process(&bytes);
                s.serial.offset += bytes.len() as u64;
                if lost > 0. {
                    s.serial.note = format!("归档缺失 {lost} B")
                }
            }
            Err(e) => {
                s.serial.vt = None;
                s.host_action_error = Some(e)
            }
        }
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
                Op::Raw(_) => unreachable!(),
            };
            s.serial.note = format!("{id} · {msg}").chars().take(48).collect();
        }
    }
}
pub fn key(s: &mut State, ev: &KeyEvent, _: &mut rune::Tx) -> bool {
    if s.serial.vt.is_none() || s.serial.vt != target(s) {
        return false;
    }
    let Some(data) = key_data(ev, s.serial.parser.screen().application_cursor()) else {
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
    fn vt_chunks_and_alt() {
        let mut p = Panel::default().parser;
        p.process(b"hello\x1b[?104");
        p.process(b"9h\x1b[Htest");
        assert!(p.screen().alternate_screen());
        assert_eq!(p.screen().contents(), "test");
        p.process(b"\x1b[?1049l");
        assert_eq!(p.screen().contents(), "hello");
    }
}
