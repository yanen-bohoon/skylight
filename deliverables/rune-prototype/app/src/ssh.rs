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
    Profiles(String),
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
    /// Host PTY 流代次：用于 Host 侧帧/快照所有权过滤（Watch/Frame 仍用 Host 代次）。
    pub(crate) generation: u64,
    /// VT 屏幕 epoch：与 Host 流代次分离；reset/重连及 `screen` 回放都会推进该 epoch 并重建
    /// worker，旧 epoch 的在途解析结果一律作废（R-F1）。
    pub(crate) vt_generation: u64,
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
            screen: std::sync::Arc::new(VtSnapshot::blank(0, 24, 80)),
            connecting: false,
            origin: "human".into(),
            collapsed: false,
            error: None,
            generation: 0,
            vt_generation: 0,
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
    if crate::update::hardware_update_block_reason(s).is_some() {
        s.ssh.error = Some(format!(
            "{} · {}",
            crate::update::UPDATE_IN_PROGRESS_MESSAGE,
            crate::update::UPDATE_IN_PROGRESS_CODE
        ));
        s.host_action_error = Some(crate::update::UPDATE_IN_PROGRESS_MESSAGE.to_string());
        return false;
    }
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.into());
        return false;
    }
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
    // N1：SSH 不依赖日志订阅，切走/切回/重连时清掉旧会话的溢出账本与 EventHub 队列，
    // 避免旧「终端队列溢出」note 在新代次里重现。
    for stale in [s.ssh.id.as_deref(), id.as_deref()].into_iter().flatten() {
        s.host_queue_drops.remove(stale);
        if let Some(hub) = s.host_hub.clone() {
            hub.reset_session(stale);
        }
    }
    let vt_generation = s.ssh.vt_generation.wrapping_add(1);
    let p = &mut s.ssh;
    p.generation = next;
    p.vt_generation = vt_generation;
    p.id = id;
    p.connected = false;
    p.owner = "同步中".into();
    p.waiting = 0;
    p.input = TextEdit::new("");
    p.vt_worker.ensure_started(waker);
    p.vt_worker.reset(vt_generation, 24, 80);
    p.screen = std::sync::Arc::new(VtSnapshot::blank(vt_generation, 24, 80));
    p.note.clear();
    s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::TOPBAR | region::SIDEBAR);
}
pub fn open(s: &mut State) {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.into());
        return;
    }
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
    let Some(project) = crate::projects::selectable_project_key(&p.project) else {
        let message = crate::projects::project_key_problem(&p.project)
            .unwrap_or("projectKey must be explicitly provided");
        p.error = Some(format!("ssh/project-required · {message}"));
        return;
    };
    let mut fields: Vec<String> = vec![
        format!(r#""host":"{}""#, json_escape(&host)),
        format!(r#""user":"{}""#, json_escape(&user)),
        format!(r#""port":{port}"#),
        format!(r#""projectKey":"{}""#, json_escape(&project)),
    ];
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
    // 仅在成功入队后清密码/错误；未确认或队列满时保留输入，错误由 host_action_error 可见提示。
    if enqueue(s, String::new(), Op::Open(Options(opts))) {
        let p = &mut s.ssh;
        p.password = TextEdit::new("").secure();
        p.error = None;
        p.connecting = true;
        p.origin = "human".into();
        p.note = "正在登录…".into();
    }
}
pub fn request(s: &mut State, op: Op) {
    if let Op::Profiles(raw_project) = op {
        let Some(project) = crate::projects::selectable_project_key(&raw_project) else {
            let message = crate::projects::project_key_problem(&raw_project)
                .unwrap_or("projectKey must be explicitly provided");
            s.ssh.error = Some(format!("ssh/project-required · {message}"));
            return;
        };
        enqueue(s, String::new(), Op::Profiles(project));
        return;
    }
    if matches!(op, Op::Guard) {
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
            if !p.vt_worker.send_bytes(p.vt_generation, bytes) {
                // F2：非阻塞投递失败必须显式进入错误状态，等待 screen 快照/重连恢复；
                // 不静默丢字节，也不让 UI 线程等待。
                p.connected = false;
                p.note = "终端解析队列满，屏幕可能未同步，请重建屏幕或重连".into();
                s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::LOG | region::TOPBAR);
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
                    // R-F1：screen 回放推进独立 VT epoch 并重建 worker/清空旧命令，
                    // 回放前在途的同 Host 代次旧快照因 epoch 不匹配被丢弃。
                    let replay_epoch = p.vt_generation.wrapping_add(1);
                    p.vt_generation = replay_epoch;
                    p.vt_worker.reset(replay_epoch, rows, cols);
                    let queued = p.vt_worker.screen_snapshot(
                        replay_epoch,
                        rows,
                        cols,
                        field(&v, "snapshot").as_bytes().to_vec(),
                    );
                    // 立即以新 epoch 的空白快照替换本地屏幕；旧 epoch/revision 较低的
                    // 在途解析结果不得覆盖回放空白，直到新 epoch 的 replay 快照到达。
                    p.screen = std::sync::Arc::new(VtSnapshot::blank(replay_epoch, rows, cols));
                    if queued {
                        p.connected = v.get("error").is_none()
                            && !matches!(field(&v, "state"), "error" | "disconnected");
                        if !p.connected {
                            p.connecting = false;
                            p.note = "屏幕不可用或会话已断开".into();
                        } else if p.note.starts_with("终端解析队列") {
                            p.note.clear();
                        }
                    } else {
                        p.connected = false;
                        p.connecting = false;
                        p.note = "终端解析队列满，未能重建屏幕".into();
                    }
                } else if !p.vt_worker.resize(p.vt_generation, rows, cols) {
                    p.connecting = false;
                    p.note = "终端解析队列满，尺寸未应用".into();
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

/// 前台消费后台解析好的 SSH 屏幕快照：仅当 SSH 面板激活且代次匹配时写回。
pub fn poll_worker(s: &mut State) -> bool {
    if s.ssh.id.is_none() {
        return false;
    }
    let generation = s.ssh.vt_generation;
    if let Some(snapshot) = s
        .ssh
        .vt_worker
        .take_new_snapshot(s.ssh.screen.revision, generation)
    {
        if snapshot.generation == generation {
            s.ssh.screen = snapshot;
            s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG);
            return true;
        }
    }
    false
}

/// F3：SSH 会话队列溢出时在终端 note/顶部状态条可见（不依赖日志 stream 订阅）。
pub(crate) fn note_queue_overflow(s: &mut State, id: &str, drops: crate::event_hub::QueueDrops) -> bool {
    if s.ssh.id.as_deref() != Some(id) || s.host_selected.as_deref() != Some(id) {
        return false;
    }
    if drops.dropped_events == 0 && drops.dropped_lines == 0 {
        return false;
    }
    s.ssh.note = format!(
        "终端队列溢出 {} 事件/{} 行",
        drops.dropped_events, drops.dropped_lines
    );
    s.mark_dirty(region::TERMINAL | region::STATUS | region::LOG | region::TOPBAR);
    true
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
        s.ssh.vt_generation = 4;
        s.ssh.vt_worker.ensure_started(None);
        s.ssh.vt_worker.reset(4, 24, 80);
        s.ssh.vt_worker.wait_idle_for_test();
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(4, 24, 80));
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
    fn reset_reconnect_and_screen_replay_never_show_old_content() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.ssh.generation = 1;
        s.ssh.vt_generation = 1;
        s.ssh.connected = true;
        s.ssh.vt_worker.ensure_started(None);
        s.ssh.vt_worker.reset(1, 24, 80);
        s.ssh.vt_worker.wait_idle_for_test();
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(1, 24, 80));
        frame(&mut s, 1, Frame::Bytes(b"old-content".to_vec()));
        wait_snapshot(&mut s);
        assert_eq!(s.ssh.screen.contents(), "old-content");

        // 重置/重连到新代次后，立即及后台空闲后都不得显示旧内容。
        s.ssh.generation = 2;
        s.ssh.vt_generation = 2;
        s.ssh.vt_worker.reset(2, 24, 80);
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(2, 24, 80));
        poll_worker(&mut s);
        assert_eq!(s.ssh.generation, 2);
        assert!(s.ssh.screen.contents().is_empty());
        s.ssh.vt_worker.wait_idle_for_test();
        poll_worker(&mut s);
        assert!(
            s.ssh.screen.contents().is_empty(),
            "旧代次内容不得泄漏到重置后的屏幕"
        );

        // 当前代次已有输出，再收到 screen 回放：本地先清空；后台旧快照即使 revision 不同
        // 也不能因为“不同”而覆盖新空白（必须要求 revision 更新）。
        frame(&mut s, 2, Frame::Bytes(b"old-gen2".to_vec()));
        wait_snapshot(&mut s);
        assert_eq!(s.ssh.screen.contents(), "old-gen2");
        let replay = host_source::parse_json(
            r#"{"type":"screen","rows":24,"cols":80,"snapshot":"replayed"}"#,
        )
        .unwrap();
        frame(&mut s, 2, Frame::Control(replay));
        assert_eq!(
            s.ssh.screen.contents(),
            "",
            "screen 回放必须先清空本地旧画面"
        );
        poll_worker(&mut s); // 后台尚未处理但旧 worker 快照可能仍在；不得写回 old-gen2
        assert_ne!(s.ssh.screen.contents(), "old-gen2");
        s.ssh.vt_worker.wait_idle_for_test();
        poll_worker(&mut s);
        assert_eq!(s.ssh.screen.contents(), "replayed");
        assert!(s.ssh.connected);
    }

    #[test]
    fn queue_overflow_sets_explicit_error_and_screen_recovers() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.ssh.generation = 1;
        s.ssh.vt_generation = 1;
        s.ssh.connected = true;
        s.ssh.vt_worker.ensure_started(None);
        s.ssh.vt_worker.reset(1, 24, 80);
        s.ssh.vt_worker.wait_idle_for_test();
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(1, 24, 80));
        s.ssh.vt_worker.set_parse_delay_for_test(120);
        assert!(s.ssh.vt_worker.send_bytes(1, b"warm".to_vec()));
        assert!(s.ssh.vt_worker.wait_busy_for_test(std::time::Duration::from_secs(2)));
        for _ in 0..crate::vt::VT_QUEUE_MAX_COMMANDS {
            assert!(s.ssh.vt_worker.send_bytes(1, vec![b'a'; 16]));
        }
        let started = std::time::Instant::now();
        frame(&mut s, 1, Frame::Bytes(b"overflow".to_vec()));
        assert!(
            started.elapsed() < std::time::Duration::from_millis(80),
            "队列满时 frame 必须非阻塞显式失败: {:?}",
            started.elapsed()
        );
        assert!(!s.ssh.connected);
        assert!(s.ssh.note.contains("解析队列满"));
        s.ssh.vt_worker.set_parse_delay_for_test(0);
        s.ssh.vt_worker.wait_idle_for_test();
        // 通过 Host screen 快照恢复：显式错误清除、连接状态恢复、新画面生效。
        frame(
            &mut s,
            1,
            Frame::Control(
                host_source::parse_json(
                    r#"{"type":"screen","rows":24,"cols":80,"snapshot":"recovered"}"#,
                )
                .unwrap(),
            ),
        );
        assert!(s.ssh.connected);
        assert!(s.ssh.note.is_empty());
        s.ssh.vt_worker.wait_idle_for_test();
        poll_worker(&mut s);
        assert_eq!(s.ssh.screen.contents(), "recovered");
    }

    #[test]
    fn poll_worker_ignores_stale_generation_snapshot() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.ssh.generation = 2;
        s.ssh.vt_generation = 2;
        s.ssh.vt_worker.ensure_started(None);
        // 旧 epoch worker 先发布空快照；开始解析旧字节后，再为本 epoch 创建 blank，
        // 让旧快照完成时取得比 blank 更大的全局 revision（隔离 generation 谓词）。
        s.ssh.vt_worker.reset(1, 24, 80);
        s.ssh.vt_worker.wait_idle_for_test();
        s.ssh.vt_worker.set_parse_delay_for_test(150);
        assert!(s.ssh.vt_worker.send_bytes(1, b"stale-gen".to_vec()));
        assert!(s.ssh.vt_worker.wait_busy_for_test(std::time::Duration::from_secs(2)));
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(2, 24, 80));
        let blank_revision = s.ssh.screen.revision;
        s.ssh.vt_worker.set_parse_delay_for_test(0);
        s.ssh.vt_worker.wait_idle_for_test();
        // 旧快照 revision 大于 blank revision，但 generation 不匹配必须拒绝。
        assert!(
            s.ssh
                .vt_worker
                .take_new_snapshot(blank_revision, 2)
                .is_none(),
            "generation 不匹配时即使 revision 更大也不得返回旧快照"
        );
        assert!(!poll_worker(&mut s));
        assert!(s.ssh.screen.contents().is_empty());
        assert_eq!(s.ssh.screen.revision, blank_revision);
    }

    #[test]
    fn screen_replay_while_worker_busy_advances_epoch_and_never_shows_old_bytes() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.ssh.generation = 1;
        s.ssh.vt_generation = 1;
        s.ssh.connected = true;
        s.ssh.vt_worker.ensure_started(None);
        s.ssh.vt_worker.reset(1, 24, 80);
        s.ssh.vt_worker.wait_idle_for_test();
        s.ssh.screen = std::sync::Arc::new(VtSnapshot::blank(1, 24, 80));
        s.ssh.vt_worker.set_parse_delay_for_test(150);
        frame(&mut s, 1, Frame::Bytes(b"old-content".to_vec()));
        assert!(s.ssh.vt_worker.wait_busy_for_test(std::time::Duration::from_secs(2)));
        let old_epoch = s.ssh.vt_generation;

        // worker 正在锁外处理旧 Bytes 时收到同 Host 代次的 screen 回放。
        let replay = host_source::parse_json(
            r#"{"type":"screen","rows":24,"cols":80,"snapshot":"replayed"}"#,
        )
        .unwrap();
        frame(&mut s, 1, Frame::Control(replay));
        assert!(s.ssh.vt_generation > old_epoch, "screen 回放必须推进 VT epoch");
        assert_eq!(s.ssh.generation, 1, "Host 流代次不变（所有权过滤仍用 Host 代次）");
        assert_eq!(s.ssh.screen.generation, s.ssh.vt_generation);
        assert!(s.ssh.screen.contents().is_empty());

        // 保留 parse_delay：旧代码下旧批次完成后会先发布旧快照，随后 replay 批次仍延迟
        // 150ms，测试循环可稳定观察到旧内容覆盖回放空白（旧实现必红）；新 epoch 下旧批次
        // 被丢弃，循环始终只看到空白直到 replay 快照到达。
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        loop {
            poll_worker(&mut s);
            let contents = s.ssh.screen.contents();
            assert_ne!(
                contents, "old-content",
                "screen 回放后任何一次 poll_worker 都不得看到旧内容"
            );
            if contents == "replayed" {
                break;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "等待回放屏幕超时，当前 {contents:?}"
            );
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        assert_eq!(s.ssh.screen.contents(), "replayed");
        assert_eq!(s.ssh.screen.generation, s.ssh.vt_generation);
    }

    #[test]
    fn note_queue_overflow_is_visible_for_active_ssh() {
        let mut s = State::default();
        s.ssh.id = Some("X".into());
        s.host_selected = Some("X".into());
        let drops = crate::event_hub::QueueDrops {
            dropped_events: 3,
            dropped_lines: 7,
        };
        assert!(note_queue_overflow(&mut s, "X", drops));
        assert!(s.ssh.note.contains("3 事件/7 行"));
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
    fn open_failure_keeps_password_and_sets_visible_error() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.ssh.host = TextEdit::new("10.0.0.5");
        s.ssh.user = TextEdit::new("root");
        s.ssh.port = TextEdit::new("22");
        s.ssh.password = TextEdit::new("secret-pw").secure();
        open(&mut s);
        assert_eq!(s.ssh.password.text, "secret-pw", "失败保留密码输入");
        assert!(!s.ssh.connecting);
        assert_eq!(s.host_action_error.as_deref(), Some(crate::startup::RESTORING_TEXT));
        assert!(s.ssh.error.is_none(), "提示由 host_action_error 呈现，不额外清空/覆盖");
    }

    #[test]
    fn open_requires_real_project_and_never_omits_project_key() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_error = None;
        s.host_stopped = false;
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        s.ssh.host = TextEdit::new("10.0.0.5");
        s.ssh.user = TextEdit::new("root");
        s.ssh.port = TextEdit::new("22");

        for bad in ["", "   ", "uncategorized"] {
            s.ssh.project = bad.into();
            s.ssh.error = None;
            open(&mut s);
            assert!(rx.try_recv().is_err(), "bad={bad:?} 不得发送 ssh.open");
            assert!(s
                .ssh
                .error
                .as_deref()
                .is_some_and(|error| error.starts_with("ssh/project-required · ")));
            assert!(!s.ssh.connecting);
        }

        s.ssh.project = " alpha ".into();
        s.ssh.error = None;
        open(&mut s);
        match rx.try_recv() {
            Ok(HostCommand::Ssh(id, Op::Open(Options(json)))) => {
                assert!(id.is_empty());
                assert!(json.contains(r#""projectKey":"alpha""#), "json={json}");
            }
            _ => panic!("应发送含真实项目键的 ssh.open"),
        }
        assert!(s.ssh.connecting);
        assert!(s.ssh.error.is_none());
    }

    #[test]
    fn request_profiles_guards_empty_or_uncategorized_project() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_error = None;
        s.host_stopped = false;
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        for bad in ["", "   ", "uncategorized"] {
            s.ssh.error = None;
            request(&mut s, Op::Profiles(bad.into()));
            assert!(rx.try_recv().is_err(), "bad={bad:?} 不得发送档案请求");
            assert!(s
                .ssh
                .error
                .as_deref()
                .is_some_and(|error| error.starts_with("ssh/project-required · ")));
        }
        request(&mut s, Op::Profiles(" alpha ".into()));
        match rx.try_recv() {
            Ok(HostCommand::Ssh(id, Op::Profiles(project))) => {
                assert!(id.is_empty());
                assert_eq!(project, "alpha");
            }
            _ => panic!("应发送真实项目的档案请求"),
        }
    }

    #[test]
    fn redact() {
        assert!(!format!("{:?}", Op::Open(Options("secret".into()))).contains("secret"));
    }
}
