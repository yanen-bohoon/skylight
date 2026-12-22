use super::*;
use crate::vt::{VtSnapshot, VtWorker};
use base64::{Engine, engine::general_purpose::STANDARD};
use host_source::{HostCommand, Json, json_escape};
use rune::{KeyEvent, Tx};
#[derive(Clone, PartialEq, Eq)]
pub struct Options(pub String);
impl std::fmt::Debug for Options {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SSH options [redacted]")
    }
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op {
    Open(Options),
    Write(String),
    Exec(String),
    Snapshot,
    Read,
    Wait,
    Interrupt,
    Resize(u16, u16),
    Guard,
    Profiles,
    Changes,
    Watch(u64),
}
#[derive(Debug)]
pub enum Frame {
    Control(Json),
    Bytes(Vec<u8>),
    Offline,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileOption {
    pub id: String,
    pub alias: String,
    pub key_status: String,
}
pub struct Panel {
    pub form: bool,
    /// R5 §7：旧 SSH_AUTH_MODES 顺序 legacy=0 / external=1 / managed=2。
    pub auth_mode: u8,
    pub project: String,
    pub name: TextEdit,
    pub profile: TextEdit,
    pub profiles: Vec<ProfileOption>,
    pub host: TextEdit,
    pub user: TextEdit,
    pub port: TextEdit,
    pub identity: TextEdit,
    pub password: TextEdit,
    pub input: TextEdit,
    pub note: String,
    pub owner: String,
    pub waiting: usize,
    pub connected: bool,
    pub id: Option<String>,
    /// P1：SSH 终端 VT 后台解析线程与最新不可变快照（前台只读快照）。
    pub vt_worker: VtWorker,
    pub screen: std::sync::Arc<VtSnapshot>,
    /// 旧 SSH 草稿卡：连接中（按钮「正在登录…」禁用）、来源、密钥状态、结构化错误。
    pub connecting: bool,
    pub origin: String,
    pub collapsed: bool,
    pub error: Option<String>,
    pub(crate) generation: u64,
}
impl Default for Panel {
    fn default() -> Self {
        Self {
            form: false,
            auth_mode: 0,
            project: String::new(),
            name: TextEdit::new(""),
            profile: TextEdit::new(""),
            profiles: Vec::new(),
            host: TextEdit::new(""),
            user: TextEdit::new(""),
            port: TextEdit::new("22"),
            identity: TextEdit::new(""),
            password: TextEdit::new("").secure(),
            input: TextEdit::new(""),
            note: String::new(),
            owner: String::new(),
            waiting: 0,
            connected: false,
            id: None,
            vt_worker: VtWorker::default(),
            screen: std::sync::Arc::new(VtSnapshot::blank(24, 80)),
            connecting: false,
            origin: "human".into(),
            collapsed: false,
            error: None,
            generation: 0,
        }
    }
}
pub fn failure(code: &str) -> String {
    let label = match code {
        "ssh/auth-failed" => "认证失败",
        "ssh/key-not-authorized" => "密钥未授权",
        "ssh/host-key-verification-failed" => "主机密钥校验失败，请核实指纹",
        "ssh/host-not-found" => "主机不存在",
        "ssh/connection-failed" => "连接失败",
        "terminal/command-blocked" => "命令被 Host 守卫拦截",
        "terminal/busy" => "终端输入正忙或租约已撤销",
        "ssh/profile-not-found" => "档案不存在",
        _ => "SSH 操作失败",
    };
    format!("{label} · {code}")
}
fn enqueue(s: &mut State, id: String, op: Op) -> bool {
    if s.host_cmd
        .as_ref()
        .is_some_and(|tx| tx.try_send(HostCommand::Ssh(id, op)).is_ok())
    {
        true
    } else {
        s.host_action_error = Some("SSH 队列满或 Host 未连接".into());
        false
    }
}
pub fn sync(s: &mut State) {
    let id = s
        .host_selected
        .as_ref()
        .filter(|id| host_session(s, id).is_some_and(|h| h.session_type == "ssh" && h.online()))
        .cloned();
    if id == s.ssh.id {
        return;
    }
    let next = s.ssh.generation + 1;
    if !enqueue(s, id.clone().unwrap_or_default(), Op::Watch(next)) {
        return;
    }
    let waker = s.waker.clone();
    let p = &mut s.ssh;
    p.generation = next;
    p.id = id;
    p.connected = false;
    p.owner = "同步中".into();
    p.waiting = 0;
    p.input = TextEdit::new("");
    p.vt_worker.ensure_started(waker);
    p.vt_worker.reset(next, 24, 80);
    p.screen = std::sync::Arc::new(VtSnapshot::blank(24, 80));
    p.note.clear();
    s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::TOPBAR | region::SIDEBAR);
}
pub fn open(s: &mut State) {
    let p = &mut s.ssh;
    let host = p.host.text.trim().to_string();
    let user = p.user.text.trim().to_string();
    if host.is_empty() || user.is_empty() {
        p.error = Some("ssh/host-required · 请填写 SSH 主机和用户".into());
        return;
    }
    let Ok(port @ 1..=65535) = p.port.text.trim().parse::<u16>() else {
        p.error = Some("ssh/invalid-port · SSH 端口无效".into());
        return;
    };
    let mut fields: Vec<String> = vec![
        format!(r#""host":"{}""#, json_escape(&host)),
        format!(r#""user":"{}""#, json_escape(&user)),
        format!(r#""port":{port}"#),
    ];
    if !p.project.trim().is_empty() {
        fields.push(format!(r#""projectKey":"{}""#, json_escape(p.project.trim())));
    }
    if !p.name.text.trim().is_empty() {
        fields.push(format!(r#""name":"{}""#, json_escape(p.name.text.trim())));
    }
    match p.auth_mode {
        2 => {
            if !p.profile.text.trim().is_empty() {
                fields.push(format!(r#""profileId":"{}""#, json_escape(p.profile.text.trim())));
                if !p.password.text.is_empty() {
                    fields.push(format!(r#""password":"{}""#, json_escape(&p.password.text)));
                }
            } else {
                if p.password.text.is_empty() {
                    p.error = Some("ssh/password-required · 托管密钥需要主机、用户与首次安装密码".into());
                    return;
                }
                fields.push(r#""managedKey":true"#.to_string());
                fields.push(format!(r#""password":"{}""#, json_escape(&p.password.text)));
            }
        }
        1 => {
            if p.identity.text.trim().is_empty() {
                p.error = Some("ssh/identity-required · 已有密钥需要身份文件".into());
                return;
            }
            fields.push(format!(r#""identityFile":"{}""#, json_escape(p.identity.text.trim())));
            if !p.password.text.is_empty() {
                fields.push(format!(r#""password":"{}""#, json_escape(&p.password.text)));
            }
        }
        _ => {
            if !p.password.text.is_empty() {
                fields.push(format!(r#""password":"{}""#, json_escape(&p.password.text)));
            }
        }
    }
    let opts = format!("{{{}}}", fields.join(","));
    p.password = TextEdit::new("").secure();
    p.error = None;
    if enqueue(s, String::new(), Op::Open(Options(opts))) {
        s.ssh.connecting = true;
        s.ssh.origin = "human".into();
        s.ssh.note = "正在登录…".into();
    }
}
pub fn request(s: &mut State, op: Op) {
    if matches!(op, Op::Guard | Op::Profiles | Op::Changes) {
        enqueue(s, String::new(), op);
        return;
    }
    if let Some(id) = s
        .ssh
        .id
        .clone()
        .filter(|id| Some(id) == s.host_selected.as_ref() && s.ssh.connected)
    {
        enqueue(s, id, op);
    }
}
pub fn submit(s: &mut State, exec: bool) {
    let text = &s.ssh.input.text;
    if !s.ssh.connected || text.is_empty() || text.len() > 65535 {
        return;
    }
    let op = if exec {
        Op::Exec(text.clone())
    } else {
        Op::Write(STANDARD.encode(format!("{text}\r")))
    };
    if let Some(id) = s
        .ssh
        .id
        .clone()
        .filter(|id| Some(id) == s.host_selected.as_ref())
    {
        if enqueue(s, id, op) {
            s.ssh.input = TextEdit::new("");
        }
    }
}
pub fn key(s: &mut State, ev: &KeyEvent, _: &mut Tx) -> bool {
    if !s.ssh.connected {
        return false;
    }
    let Some(data) = serial::key_data(ev, s.ssh.screen.application_cursor) else {
        return false;
    };
    if !data.is_empty() && data.len() <= 65536 {
        request(s, Op::Write(STANDARD.encode(data)))
    }
    true
}
fn field<'a>(v: &'a Json, key: &str) -> &'a str {
    v.get(key).and_then(Json::as_str).unwrap_or("")
}
fn items<'a>(v: &'a Json, key: &str) -> &'a [Json] {
    v.get(key).and_then(Json::as_array).unwrap_or(&[])
}
fn owner(p: &mut Panel, v: &Json) {
    p.owner = match field(v, "owner") {
        "human" => "人工",
        "agent" => "Agent",
        _ => "空闲",
    }
    .into();
    p.waiting = items(v, "waiting").len();
}
pub fn frame(s: &mut State, generation: u64, frame: Frame) {
    let p = &mut s.ssh;
    if p.generation != generation || p.id.is_none() {
        return;
    }
    match frame {
        Frame::Offline => {
            p.connected = false;
            p.owner = "重连中".into();
            s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND);
        }
        // P1：字节流交给后台 VT 线程（有界输入队列 + 顺序解析），前台不做 vt100 解析。
        Frame::Bytes(bytes) => {
            if !p.vt_worker.send_bytes(generation, bytes) {
                p.connected = false;
                p.note = "终端解析队列不可用，屏幕可能未同步".into();
                s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::LOG);
            }
        }
        Frame::Control(v) => match field(&v, "type") {
            "ready" => {
                if let Some(input) = v.get("session").and_then(|session| session.get("input")) {
                    owner(p, input)
                }
                s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND);
            }
            "input-state" => {
                owner(p, &v);
                s.mark_dirty(region::STATUS | region::SEND);
            }
            "screen" | "resize" => {
                let size = |key, default| {
                    v.get(key)
                        .and_then(Json::as_f64)
                        .map(|n| n as u16)
                        .unwrap_or(default)
                        .clamp(1, 1000)
                };
                let (rows, cols) = (size("rows", 24), size("cols", 80));
                if field(&v, "type") == "screen" {
                    let queued = p.vt_worker.screen_snapshot(
                        generation,
                        rows,
                        cols,
                        field(&v, "snapshot").as_bytes().to_vec(),
                    );
                    if queued {
                        p.screen = std::sync::Arc::new(VtSnapshot::blank(rows, cols));
                        p.connected = v.get("error").is_none()
                            && !matches!(field(&v, "state"), "error" | "disconnected");
                        if !p.connected {
                            p.connecting = false;
                            p.note = "屏幕不可用或会话已断开".into();
                        }
                    } else {
                        p.connected = false;
                        p.note = "终端解析队列不可用，未能重建屏幕".into();
                    }
                } else if !p.vt_worker.resize(generation, rows, cols) {
                    p.connecting = false;
                    p.note = "终端解析队列不可用，尺寸未应用".into();
                }
                s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::LOG);
            }
            "stats" => {
                p.note = "输出有缺口，正在恢复屏幕".into();
                p.connected = false;
                s.mark_dirty(region::STATUS | region::SEND | region::TERMINAL);
            }
            "exit" | "state"
                if field(&v, "type") == "exit"
                    || matches!(field(&v, "state"), "error" | "disconnected") =>
            {
                p.connected = false;
                p.connecting = false;
                p.owner = "已断开".into();
                s.mark_dirty(region::STATUS | region::SEND | region::TERMINAL);
            }
            _ => {}
        },
    }
}

/// 前台消费后台解析好的 SSH 屏幕快照（有更新时替换并标记终端区域脏）。
pub fn poll_worker(s: &mut State) -> bool {
    if let Some(snapshot) = s.ssh.vt_worker.take_new_snapshot(s.ssh.screen.revision) {
        s.ssh.screen = snapshot;
        s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG);
        return true;
    }
    false
}

pub fn receive(s: &mut State, id: String, name: &str, result: Result<Json, String>) {
    if !id.is_empty() && s.ssh.id.as_ref() != Some(&id) {
        return;
    }
    let v = match result {
        Ok(v) => v,
        Err(e) => {
            s.ssh.connecting = false;
            s.ssh.note = e.clone();
            s.ssh.error = Some(e);
            return;
        }
    };
    let msg = match name {
        "连接" => {
            s.ssh.connecting = false;
            s.ssh.error = None;
            if let Some(session) = v.get("session") {
                activate_host_session(s, field(session, "id"));
                s.ssh.form = false;
                s.serial.opening = false;
            }
            "已连接".into()
        }
        "档案" => {
            s.ssh.profiles = items(&v, "profiles")
                .iter()
                .filter_map(|profile| {
                    let id = field(profile, "id").trim();
                    if id.is_empty() {
                        return None;
                    }
                    Some(ProfileOption {
                        id: id.to_string(),
                        alias: field(profile, "alias").to_string(),
                        key_status: field(profile, "keyStatus").to_string(),
                    })
                })
                .collect();
            format!("{} 个档案", s.ssh.profiles.len())
        }
        "主机密钥" => format!("最近 {} 条变更", items(&v, "changes").len()),
        "守卫" => {
            let g = v.get("guard").unwrap_or(&Json::Null);
            // R3 49：守卫快照进 state，供二级规则表/使用计数/自定义增删（旧 sheets.js:220-335）。
            crate::guard::apply_snapshot(s, g);
            let enabled = g.get("enabled").unwrap_or(&Json::Null);
            format!(
                "启用 {} · 自定义 {} 条",
                ["A", "B", "C", "custom"]
                    .into_iter()
                    .filter(|k| enabled.get(k).and_then(Json::as_bool) == Some(true))
                    .collect::<Vec<_>>()
                    .join("/"),
                items(g, "custom").len()
            )
        }
        "快照" => items(&v, "lines")
            .last()
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        "记录" => field(&v, "text").lines().last().unwrap_or("").to_string(),
        "执行" => field(&v, "stdout").lines().last().unwrap_or("").to_string(),
        "等待" => {
            if v.get("matched").and_then(Json::as_bool) == Some(true) {
                "已匹配".into()
            } else {
                "未匹配".into()
            }
        }
        _ => "完成".into(),
    };
    s.ssh.note = format!("{name} · {msg}").chars().take(72).collect();
}
#[cfg(test)]
mod tests {
    use super::*;
    fn wait_snapshot(s: &mut State) {
        let start = std::time::Instant::now();
        while start.elapsed() < std::time::Duration::from_secs(5) {
            poll_worker(s);
            s.ssh.vt_worker.wait_idle_for_test();
            poll_worker(s);
            if !s.ssh.screen.contents().is_empty() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        panic!("等待 SSH 屏幕快照超时");
    }

    #[test]
    fn stream_generation_and_ownership() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.ssh.generation = 4;
        s.ssh.vt_worker.ensure_started(None);
        s.ssh.vt_worker.reset(4, 24, 80);
        frame(&mut s, 3, Frame::Bytes(b"stale".to_vec()));
        std::thread::sleep(std::time::Duration::from_millis(20));
        poll_worker(&mut s);
        assert!(s.ssh.screen.contents().is_empty());
        // 后台线程从未收到 stale（generation 不匹配）；screen 快照重建屏幕。
        frame(
            &mut s,
            4,
            Frame::Control(
                host_source::parse_json(
                    r#"{"type":"screen","snapshot":"hi","cols":100,"rows":30}"#,
                )
                .unwrap(),
            ),
        );
        frame(&mut s, 4, Frame::Bytes(vec![0xe4]));
        frame(&mut s, 4, Frame::Bytes(vec![0xb8, 0xad]));
        wait_snapshot(&mut s);
        assert_eq!(s.ssh.screen.contents(), "hi中");
        assert_eq!((s.ssh.screen.rows, s.ssh.screen.cols), (30, 100));
        frame(
            &mut s,
            4,
            Frame::Control(
                host_source::parse_json(r#"{"type":"input-state","owner":"agent","waiting":[{}]}"#)
                    .unwrap(),
            ),
        );
        assert_eq!(s.ssh.owner, "Agent");
        assert_eq!(s.ssh.waiting, 1);
        frame(&mut s, 4, Frame::Offline);
        assert!(!s.ssh.connected);
    }
    #[test]
    fn codes() {
        for code in [
            "ssh/auth-failed",
            "ssh/key-not-authorized",
            "ssh/host-key-verification-failed",
            "ssh/host-not-found",
            "ssh/connection-failed",
            "terminal/command-blocked",
            "terminal/busy",
        ] {
            assert!(!failure(code).starts_with("SSH 操作失败"));
        }
    }
    #[test]
    fn redact() {
        assert!(!format!("{:?}", Op::Open(Options("secret".into()))).contains("secret"));
    }
}
