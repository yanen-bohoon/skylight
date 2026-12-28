//! Host 适配层（B2）：全部已订阅会话的日志事件路由、会话 tab/分栏状态、
//! 会话控制命令（activate/rename/close/retry）、Host 事件投影与按区域标记脏状态。
use rune::{TextEdit, Waker};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::sync::mpsc::sync_channel;
use std::thread;

use crate::event_hub::{EventHub, EventSink};

use crate::host_lifecycle::{self, HostControl};
use crate::host_source::{self, HostCommand, HostEvent, LogEntry, LogStatus, SessionInfo};
use crate::log_model::{LogLine, LogSource};
use crate::{MAX_LINES, SessionBuffer, State, region};

/// 是否应启动真实 Host 数据面/生命周期（纯谓词）：非 Host 模式、已运行的静态夹具与
/// `host_preview` 场景夹具一律跳过；旧隔离只读路径（`host_legacy`）仍保留启动。
pub(crate) fn should_setup_host(s: &State) -> bool {
    s.host_mode && !s.host_running && !s.host_preview
}

pub(crate) fn setup_host(s: &mut State, waker: Waker) {
    // 启动隐藏期忙碌光标初值：由 State 状态机持有，避免进程级全局量与重复计算。
    s.startup_busy_cursor = crate::startup::busy_cursor_state(
        crate::startup_busy_cursor_enabled(),
        false,
    );
    // R2 截图夹具：场景已把 host_running 置真（静态 Host 投影）；
    // r1-startup 等未知态首帧夹具以 host_preview 显式标记：都不启动真实 Host 生命周期。
    if !should_setup_host(s) {
        return;
    }
    let hub = EventHub::new(Some(waker.clone()));
    let tx = EventSink::new(Arc::clone(&hub));
    let (cmd_tx, cmd_rx) = sync_channel::<HostCommand>(32);
    s.host_hub = Some(hub);
    s.waker = Some(waker);
    s.host_cmd = Some(cmd_tx);
    if s.host_legacy {
        // 旧的隔离只读路径（R1）：要求 SKYLIGHT_HOME/INSTANCE + `.host-isolated.json`，
        // 保留给定向测试与历史证据；正常入口不走这里。B2 起也接受会话控制命令。
        let discovery = std::env::var("SKYLIGHT_DISCOVERY").ok();
        host_source::spawn(discovery, tx, cmd_rx);
        return;
    }
    // 生产入口：首帧不等待 Host。数据面先起并静默等待共享发现；生命周期线程在后台
    // 解析/附着/拉起 Host，失败后停在重试通道上，由「重试」按钮重新执行发现/启动。
    let shared: host_source::SharedDiscovery = Arc::new(std::sync::Mutex::new(None));
    // 有界容量 1：连续点击「重试」合并成一个待处理请求，不会堆积令牌。
    let (retry_tx, retry_rx) = sync_channel::<()>(1);
    s.host_retry = Some(retry_tx);
    let wake = Arc::new(host_source::SharedWake::new());
    host_source::spawn_shared(Arc::clone(&shared), Arc::clone(&wake), tx.clone(), cmd_rx);
    let control = Arc::new(HostControl::new());
    s.host_control = Some(Arc::clone(&control));
    // 后台确认/失败时解除重试中标记（与启动隐藏期的 2s 超时/失败解除等待配合）。
    let retrying = s.host_retrying.clone();
    thread::spawn(move || loop {
        if let Ok(mut guard) = shared.lock() {
            *guard = None;
        }
        // 重试立即生效：中止数据面当前 WebSocket 读，不等 15s 读超时。
        wake.abort();
        match host_lifecycle::ensure_host() {
            Ok(session) => {
                retrying.store(false, Ordering::SeqCst);
                let discovery = session.discovery.clone();
                // 窗口可能在启动期间关闭：install 返回 false 时只丢弃句柄，不杀子进程，
                // 这里也不能再写共享发现（否则数据面会连一个正在退出的 Host）。
                if !control.install(session) {
                    break;
                }
                if let Ok(mut guard) = shared.lock() {
                    *guard = Some(host_source::Discovery {
                        url: discovery.url,
                        token: discovery.token,
                        pid: discovery.pid,
                    });
                }
                // 本次尝试期间用户点过重试：成功后吸收掉，不再重复拉起/断开。
                while retry_rx.try_recv().is_ok() {}
            }
            Err(error) => {
                retrying.store(false, Ordering::SeqCst);
                tx.publish(HostEvent::Error(error));
                // 尝试期间点过重试：立即再试一次；否则等待下一次重试。
                if retry_rx.try_recv().is_ok() {
                    continue;
                }
            }
        }
        // 等待「重试」；关窗时 host_retry 被丢弃，recv 返回 Err，线程退出。
        if retry_rx.recv().is_err() {
            break;
        }
    });
}

/// 关窗（×/Alt+F4/系统关窗/析构）：只断开本窗口的 Host 订阅与连接；
/// 不发 `host.shutdown`、不杀子进程。Host 由自己判空闲退出（最后客户端离开且无续跑任务）。
pub(crate) fn on_close(s: &mut State) {
    crate::layout::persist(s);
    s.host_cmd = None;
    s.host_hub = None;
    s.host_retry = None;
    if let Some(control) = s.host_control.take() {
        control.disconnect();
    }
}

// ────────────────────────────── 关窗 ──────────────────────────────

/// 窗口 ×/Alt+F4/系统关窗一律直接关窗：不弹确认、不发停机。
pub(crate) fn on_close_request(s: &mut State, _tx: &mut rune::Tx) -> rune::CloseResponse {
    crate::layout::persist(s);
    rune::CloseResponse::Close
}

/// 重试入口（>10s 或失败时可见）：重新执行 Host 发现/启动（后台线程），保留现有内容与布局。
pub(crate) fn retry_host(s: &mut State) {
    if !s.host_mode || s.host_preview {
        return;
    }
    s.startup_retry_count = s.startup_retry_count.saturating_add(1);
    let attempt = s.startup_retry_count;
    s.host_retrying.store(true, Ordering::SeqCst);
    s.host_error = None;
    s.host_stopped = false;
    s.host_running = false;
    s.host_sessions_loaded = false;
    s.host_action_error = None;
    crate::startup::reset_cycle_metrics(s);
    crate::startup::push_diag(s, format!("retry attempt={attempt}"));
    crate::startup::emit(
        "retry",
        &[
            ("attempt", attempt.to_string()),
            ("phase", crate::startup::phase_name(crate::startup::phase(s)).to_string()),
        ],
    );
    if let Some(tx) = &s.host_retry {
        // 有界通道容量 1：已有待处理重试时返回 Full，合并即可（不堆积令牌、不阻塞 UI）。
        let _ = tx.try_send(());
    }
    // 隔离只读路径没有生命周期线程：数据面每秒重读发现文件，这里只清状态等它自动重连。
    s.mark_dirty(region::ALL);
}

pub(crate) fn host_subscribed_to(s: &State, id: &str) -> bool {
    s.host_subscriptions.contains_key(id)
}

pub(crate) fn host_session<'a>(s: &'a State, id: &str) -> Option<&'a SessionInfo> {
    s.host_sessions.iter().find(|session| session.id == id)
}

fn save_active_buffer(s: &mut State) {
    let Some(id) = s.host_selected.clone() else {
        return;
    };
    if !s.host_sessions.iter().any(|session| session.id == id) {
        return;
    }
    let buffer = SessionBuffer {
        lines: std::mem::take(&mut s.lines),
        next_seq: s.next_seq,
        host_connection: s.host_connection,
        host_status: s.host_status.clone(),
        host_dropped_lines: s.host_dropped_lines,
        pending_count: s.pending_count,
        paused: s.paused,
        auto_scroll: s.auto_scroll,
        pin_bottom: s.pin_bottom,
        pending_bottom: s.pending_bottom,
        first_visible: s.first_visible,
        last_visible: s.last_visible,
        thumb_top: s.thumb_top,
        lines_revision: s.log_key_revision,
    };
    s.host_buffers.insert(id, buffer);
}

fn load_active_buffer(s: &mut State, id: &str) {
    let buffer = s.host_buffers.remove(id).unwrap_or_default();
    s.lines = buffer.lines;
    s.next_seq = buffer.next_seq;
    s.host_connection = buffer.host_connection;
    s.host_status = buffer.host_status;
    if let Some(drops) = s.host_queue_drops.get(id).copied() {
        // 背景会话在缓冲建立前/溢出期间记录的队列缺口，切回活动视图时也要可见。
        s.host_status.queue_dropped_events = s.host_status.queue_dropped_events.max(drops.dropped_events);
        s.host_status.queue_dropped_lines = s.host_status.queue_dropped_lines.max(drops.dropped_lines);
    }
    s.host_dropped_lines = buffer.host_dropped_lines;
    s.pending_count = buffer.pending_count;
    s.paused = buffer.paused;
    s.auto_scroll = buffer.auto_scroll;
    s.pin_bottom = buffer.pin_bottom;
    s.pending_bottom = buffer.pending_bottom;
    s.first_visible = buffer.first_visible;
    s.last_visible = buffer.last_visible;
    s.thumb_top = buffer.thumb_top;
    s.log_revision = s.log_revision.wrapping_add(1);
    s.log_key_revision = s.log_key_revision.wrapping_add(1);
    s.clear_log_row_cache();
    s.mark_dirty(region::LOG | region::SIDEBAR | region::STATUS | region::TERMINAL | region::SEND | region::OVERLAY);
}

/// 清空当前活动视图（不影响其他会话的缓冲）。
pub(crate) fn clear_host_log(s: &mut State) {
    let buffer = SessionBuffer::default();
    s.lines = buffer.lines;
    s.next_seq = buffer.next_seq;
    s.host_connection = buffer.host_connection;
    s.host_status = buffer.host_status;
    s.host_dropped_lines = buffer.host_dropped_lines;
    s.pending_count = buffer.pending_count;
    s.paused = buffer.paused;
    s.auto_scroll = buffer.auto_scroll;
    s.pin_bottom = buffer.pin_bottom;
    s.pending_bottom = buffer.pending_bottom;
    s.first_visible = buffer.first_visible;
    s.last_visible = buffer.last_visible;
    s.thumb_top = buffer.thumb_top;
    s.log_revision = s.log_revision.wrapping_add(1);
    s.log_key_revision = s.log_key_revision.wrapping_add(1);
    s.clear_log_row_cache();
    s.mark_dirty(region::LOG | region::SIDEBAR | region::STATUS | region::TERMINAL | region::SEND | region::OVERLAY);
}

fn reset_buffer(s: &mut State, id: &str) {
    // 新订阅代次：保留现有缓冲内容直到新快照（LogReset）原地替换，只重置流连接代次/状态。
    if let Some(buffer) = s.host_buffers.get_mut(id) {
        buffer.host_connection = 0;
        buffer.host_status = LogStatus::default();
        buffer.pending_count = 0;
    }
    if s.host_split.as_deref() == Some(id) {
        s.clear_log_row_cache();
        s.mark_dirty(region::SPLIT);
    }
}

fn send_command(s: &mut State, command: HostCommand) -> bool {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return false;
    }
    if let Some(tx) = &s.host_cmd {
        if tx.try_send(command).is_err() {
            s.host_action_error = Some("会话命令队列已满或 Host 未就绪".to_string());
            return false;
        }
        true
    } else {
        s.host_action_error = Some("Host 命令通道未就绪".to_string());
        false
    }
}

/// 选择会话（不向 Host 发 activate；事件驱动的自动选择走这里）。
pub(crate) fn select_host_session(s: &mut State, id: &str) -> bool {
    if !s.host_mode {
        s.host_selected = Some(id.to_string());
        s.selected = true;
        s.tab_open = true;
        return true;
    }
    if !s.host_sessions.iter().any(|session| session.id == id && !session.is_debug()) {
        return false;
    }
    if s.host_selected.as_deref() == Some(id) {
        s.selected = true;
        s.tab_open = true;
        return true;
    }
    let previous = s.host_selected.clone();
    save_active_buffer(s);
    if let Some(prev) = previous.as_deref() {
        if s.host_sessions.iter().any(|session| session.id == prev)
            && !s.host_tabs.iter().any(|tab| tab == prev)
        {
            s.host_tabs.push(prev.to_string());
        }
    }
    if !s.host_tabs.iter().any(|tab| tab == id) {
        s.host_tabs.push(id.to_string());
    }
    if s.host_split.as_deref() == Some(id) {
        s.host_split = previous.filter(|prev| {
            prev != id && s.host_sessions.iter().any(|session| &session.id == prev)
        });
    }
    s.host_selected = Some(id.to_string());
    crate::serial::sync_draft(s);
    load_active_buffer(s, id);
    s.selected = true;
    s.tab_open = true;
    s.mark_dirty(region::LOG | region::SIDEBAR | region::STATUS | region::TERMINAL | region::SEND | region::OVERLAY | region::TOPBAR | region::SPLIT);
    true
}

/// 用户点击会话/ tab：选择并向 Host 发 `sessions.activate`（E12 的写入仍走这一条）。
pub(crate) fn activate_host_session(s: &mut State, id: &str) -> bool {
    let ok = select_host_session(s, id);
    if ok && s.host_mode {
        let _ = send_command(s, HostCommand::Activate(id.to_string()));
    }
    ok
}

pub(crate) fn host_close_session(s: &mut State, id: &str) {
    if s.host_mode {
        let _ = send_command(s, HostCommand::Close { session_id: id.to_string() });
    }
}

pub(crate) fn host_retry_session(s: &mut State, id: &str) {
    if s.host_mode {
        let _ = send_command(s, HostCommand::Retry { session_id: id.to_string() });
    }
}

pub(crate) fn host_open_rename(s: &mut State) {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return;
    }
    let Some(id) = s.host_selected.clone() else { return };
    let Some(session) = host_session(s, &id) else { return };
    let name = session.name.clone();
    s.host_rename = Some((id, TextEdit::new(name)));
}

pub(crate) fn host_submit_rename(s: &mut State) {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return;
    }
    let Some((id, name)) = s
        .host_rename
        .as_ref()
        .map(|(id, edit)| (id.clone(), edit.text.trim().to_string()))
    else {
        return;
    };
    if name.is_empty() {
        s.host_action_error = Some("改名后的名字不能为空".to_string());
        return;
    }
    if name.chars().count() > 40 {
        s.host_action_error = Some("改名后的名字必须是 1–40 个字符".to_string());
        return;
    }
    // 发送失败/未确认时保留编辑内容（不丢用户输入），由 host_action_error 提示。
    if send_command(s, HostCommand::Rename { session_id: id.clone(), name: name.clone() }) {
        s.host_rename = None;
        s.rename_pending = Some(id);
        s.rename_pending_name = name;
        s.rename_pending_at = s.now + 3.0;
    }
}

pub(crate) fn host_cancel_rename(s: &mut State) {
    s.host_rename = None;
}

/// 打开会话编辑模态（右键会话「编辑」）：预填会话名与串口参数。
pub(crate) fn host_open_session_edit(s: &mut State, id: &str) {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return;
    }
    let Some(session) = host_session(s, id).cloned() else { return };
    s.host_menu = None;
    s.project_menu = None;
    s.host_rename_inline = None;
    s.project_rename_inline = None;
    s.host_action_error = None;
    s.session_edit = Some(crate::SessionEdit::open(&session));
}

/// 校验并提交会话编辑：只有发生变化的字段会发给 Host（先改名、再串口参数）。
pub(crate) fn host_submit_session_edit(s: &mut State) {
    if !crate::startup::can_operate(s) {
        if let Some(edit) = s.session_edit.as_mut() {
            edit.submitting = false;
            edit.error = Some(crate::startup::RESTORING_TEXT.to_string());
        } else {
            s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        }
        return;
    }
    let mut close = false;
    let mut prepared: Option<(u64, String, Option<String>, Option<host_source::SerialConfigPatch>)> = None;
    if let Some(edit) = s.session_edit.as_mut() {
        if edit.submitting {
            return;
        }
        match edit.validate() {
            Ok(plan) => {
                if plan.name.is_none() && plan.serial.is_none() {
                    close = true;
                } else {
                    let request_id = s.session_edit_seq + 1;
                    edit.request_id = request_id;
                    edit.submitting = true;
                    edit.error = None;
                    prepared = Some((request_id, edit.session_id.clone(), plan.name, plan.serial));
                }
            }
            Err(message) => edit.error = Some(message),
        }
    } else {
        return;
    }
    if close {
        s.session_edit = None;
        return;
    }
    let Some((request_id, session_id, name, serial)) = prepared else { return };
    s.session_edit_seq = request_id;
    let command = HostCommand::SessionEdit { request_id, session_id, name, serial };
    let failure = if let Some(tx) = &s.host_cmd {
        if tx.try_send(command).is_err() {
            Some("会话命令队列已满或 Host 未就绪".to_string())
        } else {
            None
        }
    } else {
        Some("Host 命令通道未就绪".to_string())
    };
    if let Some(message) = failure {
        if let Some(edit) = s.session_edit.as_mut() {
            edit.submitting = false;
            edit.error = Some(message);
        }
    }
}

pub(crate) fn host_cancel_session_edit(s: &mut State) {
    s.session_edit = None;
}

/// 打开项目原地改名（右键项目组标题「编辑」）；未注册/旧项目不可编辑。
pub(crate) fn host_open_project_rename(s: &mut State, key: &str) {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return;
    }
    let Some(project) = s.host_projects.iter().find(|project| project.key == key) else { return };
    if project.legacy {
        return;
    }
    let name = project.name.clone();
    s.project_menu = None;
    s.host_menu = None;
    s.host_rename_inline = None;
    s.project_rename_inline = Some((key.to_string(), TextEdit::new(name)));
}

/// 项目原地改名提交（Enter/失焦）：本地先按 Host 同口径校验与查重，再发 `projects.rename`。
/// 返回是否已提交/收尾；未确认或校验/发送失败时保留编辑内容（不丢用户输入）。
pub(crate) fn host_submit_project_rename(s: &mut State) -> bool {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return false;
    }
    let Some((key, text)) = s
        .project_rename_inline
        .as_ref()
        .map(|(key, edit)| (key.clone(), edit.text.clone()))
    else {
        return false;
    };
    let name = match crate::projects::normalize_project_name(&text) {
        Ok(name) => name,
        Err(message) => {
            s.host_action_error = Some(message.to_string());
            return false;
        }
    };
    let Some(project) = s.host_projects.iter().find(|project| project.key == key) else {
        return false;
    };
    if project.legacy {
        s.host_action_error = Some(format!("旧项目不支持重命名：{key}"));
        return false;
    }
    if project.name == name {
        s.project_rename_inline = None;
        return true;
    }
    let lowered = name.to_lowercase();
    if s.host_projects
        .iter()
        .any(|other| other.key != key && other.name.to_lowercase() == lowered)
    {
        s.host_action_error = Some(format!("项目名称已存在：{name}"));
        return false;
    }
    let request_id = s.project_rename_seq + 1;
    s.project_rename_seq = request_id;
    s.host_action_error = None;
    if !send_command(s, HostCommand::ProjectRename { request_id, key, name }) {
        return false;
    }
    s.project_rename_inline = None;
    true
}

pub(crate) fn host_cancel_project_rename(s: &mut State) {
    s.project_rename_inline = None;
}

pub(crate) fn host_toggle_split(s: &mut State) {
    if !s.host_mode {
        return;
    }
    // R1 item 8：单栏 → 左右分栏 → 上下分栏 → 单栏。
    if s.host_split.is_some() {
        if !s.host_split_vertical {
            s.host_split_vertical = true;
            return;
        }
        s.host_split = None;
        s.host_split_vertical = false;
        return;
    }
    let active = s.host_selected.as_deref();
    let other = s
        .host_tabs
        .iter()
        .find(|id| Some(id.as_str()) != active && s.host_sessions.iter().any(|session| &session.id == *id))
        .cloned();
    s.host_split = other;
    s.host_split_vertical = false;
}

/// 分栏第一屏只能有一个会话：如果分栏目标变成活动会话，自动换成另一个 tab。
fn normalize_split(s: &mut State) {
    let active = s.host_selected.clone();
    let needs_new = match &s.host_split {
        Some(id) => {
            Some(id) != active.as_ref()
                && s.host_sessions.iter().any(|session| &session.id == id)
                && s.host_tabs.iter().any(|tab| tab == id)
        }
        None => return,
    };
    if needs_new {
        return;
    }
    let replacement = s
        .host_tabs
        .iter()
        .find(|id| Some(*id) != active.as_ref() && s.host_sessions.iter().any(|session| &session.id == *id))
        .cloned();
    if replacement.is_none() {
        s.host_split_vertical = false;
    }
    s.host_split = replacement;
}

/// 启动确认后的簿记：首次确认发 `sessions_confirmed` 指标/诊断；恢复后自动收起诊断面板。
fn note_startup_confirmed(s: &mut State) {
    if !s.host_mode || !crate::startup::confirmed(s) {
        return;
    }
    if !s.startup_metrics_sessions {
        s.startup_metrics_sessions = true;
        let count = s.host_sessions.len();
        let selected = s.host_selected.clone().unwrap_or_default();
        crate::startup::push_diag(
            s,
            format!("sessions_confirmed count={count} selected={selected}"),
        );
        crate::startup::emit(
            "sessions_confirmed",
            &[
                ("count", count.to_string()),
                ("selected", selected),
                ("tabs", s.host_tabs.len().to_string()),
            ],
        );
    }
    if s.startup_diag_open {
        s.startup_diag_open = false;
        s.mark_dirty(region::OVERLAY | region::TOPBAR | region::SIDEBAR | region::STATUS);
    }
}

fn note_log_attached(s: &mut State, session_id: &str, connection: u64) {
    if !s.host_mode || s.startup_metrics_log_attached {
        return;
    }
    s.startup_metrics_log_attached = true;
    crate::startup::push_diag(
        s,
        format!("log_attached session={session_id} connection={connection}"),
    );
    crate::startup::emit(
        "first_log_attached",
        &[
            ("session", session_id.to_string()),
            ("connection", connection.to_string()),
        ],
    );
}

fn note_first_log_line(s: &mut State, session_id: &str, lines: usize) {
    if !s.host_mode || s.startup_metrics_log_line || lines == 0 {
        return;
    }
    s.startup_metrics_log_line = true;
    crate::startup::push_diag(s, format!("first_log_line session={session_id} lines={lines}"));
    crate::startup::emit(
        "first_log_line_applied",
        &[
            ("session", session_id.to_string()),
            ("lines", lines.to_string()),
        ],
    );
}

fn apply_sessions(s: &mut State, list: Vec<SessionInfo>) {
    s.host_sessions_loaded = true;
    let previous = s.host_selected.clone();
    // R1 item 20：真实会话到达后清掉对应乐观「打开中」行。
    s.host_optimistic
        .retain(|o| !list.iter().any(|session| session.name == o.name || session.path == o.name));
    s.host_sessions = list;
    // R3 51：改名回执（新名到达）→ 清 pending / 旧失败；失败经 ActionError 或 3s 超时。
    if let Some(id) = s.rename_pending.clone() {
        if s.host_sessions
            .iter()
            .any(|session| session.id == id && session.name == s.rename_pending_name)
        {
            s.rename_pending = None;
            s.rename_failed = None;
        }
    }
    // debug 会话是只读观测条目：留在 host_sessions 供工作区树呈现，但不进 tab/选择/buffer。
    let ids: Vec<String> = s
        .host_sessions
        .iter()
        .filter(|session| !session.is_debug())
        .map(|session| session.id.clone())
        .collect();
    s.host_tabs.retain(|id| ids.contains(id));
    for id in &ids {
        if !s.host_tabs.contains(id) {
            s.host_tabs.push(id.clone());
        }
    }
    s.host_buffers.retain(|id, _| ids.contains(id));
    s.host_queue_drops.retain(|id, _| ids.contains(id));
    s.observe_reading.retain(|id, _| ids.contains(id));
    s.host_action_error = None;

    let host_active = s
        .host_sessions
        .iter()
        .find(|session| session.active && !session.is_debug())
        .map(|session| session.id.clone());
    let previous_present = previous.as_ref().is_some_and(|id| ids.contains(id));
    let desired = if previous_present {
        previous.clone()
    } else {
        host_active
            .or_else(|| {
                s.host_sessions
                    .iter()
                    .find(|session| session.session_type == "serial")
                    .map(|session| session.id.clone())
            })
            .or_else(|| ids.first().cloned())
    };
    match desired {
        Some(id) => {
            if previous.as_deref() != Some(id.as_str()) {
                if previous_present {
                    save_active_buffer(s);
                    if let Some(prev) = previous.as_deref() {
                        if !s.host_tabs.iter().any(|tab| tab == prev) {
                            s.host_tabs.push(prev.to_string());
                        }
                    }
                } else {
                    clear_host_log(s);
                }
                s.host_selected = Some(id.clone());
                load_active_buffer(s, &id);
            }
            s.selected = true;
            s.tab_open = true;
        }
        None => {
            clear_host_log(s);
            s.host_selected = None;
            s.selected = false;
            s.tab_open = false;
        }
    }
    normalize_split(s);
    crate::flash::sync(s);
    note_startup_confirmed(s);
    s.mark_dirty(region::SIDEBAR | region::TOPBAR | region::STATUS | region::LOG | region::SPLIT | region::TERMINAL | region::SEND | region::OBSERVE | region::OVERLAY);
}

fn event_generation_ok(s: &State, session_id: &str, generation: u64) -> bool {
    s.host_subscriptions.get(session_id).copied() == Some(generation)
}

fn apply_buffer_log_state(s: &mut State, id: &str, connection: u64, status: LogStatus) {
    let drops = s.host_queue_drops.get(id).copied().unwrap_or_default();
    let split_visible = s.host_split.as_deref() == Some(id);
    let buffer = s.host_buffers.entry(id.to_string()).or_default();
    buffer.host_connection = connection;
    let mut status = status;
    status.queue_dropped_events = status.queue_dropped_events.max(drops.dropped_events);
    status.queue_dropped_lines = status.queue_dropped_lines.max(drops.dropped_lines);
    buffer.host_status = status;
    if split_visible {
        s.mark_dirty(region::SPLIT);
    }
}

fn log_line_of(entry: LogEntry) -> LogLine {
    LogLine::with_source(entry.seq, entry.text, LogSource::from_host(&entry.source))
        .with_host_time(entry.host_time)
}

fn apply_buffer_log_reset(s: &mut State, id: &str, connection: u64, lines: Vec<LogEntry>) {
    let buffer = s.host_buffers.entry(id.to_string()).or_default();
    buffer.host_connection = connection;
    let next_seq = lines.iter().fold(1u64, |acc, entry| acc.max(entry.seq.saturating_add(1)));
    let trimmed = lines.len().saturating_sub(MAX_LINES);
    buffer.host_dropped_lines += trimmed as u64;
    buffer.lines = lines
        .into_iter()
        .skip(trimmed)
        .map(log_line_of)
        .collect();
    buffer.next_seq = next_seq;
    buffer.pending_count = if buffer.paused { buffer.lines.len() } else { 0 };
    buffer.lines_revision = buffer.lines_revision.wrapping_add(1);
    if s.host_split.as_deref() == Some(id) {
        s.mark_dirty(region::SPLIT);
    }
}

fn apply_buffer_log_append(s: &mut State, id: &str, connection: u64, lines: Vec<LogEntry>) {
    let buffer = s.host_buffers.entry(id.to_string()).or_default();
    buffer.host_connection = connection;
    let added = lines.len();
    for entry in lines {
        buffer.next_seq = buffer.next_seq.max(entry.seq.saturating_add(1));
        buffer.lines.push_back(log_line_of(entry));
    }
    if buffer.lines.len() > MAX_LINES {
        let excess = buffer.lines.len() - MAX_LINES;
        buffer.lines.drain(0..excess);
        buffer.host_dropped_lines += excess as u64;
    }
    if buffer.paused {
        buffer.pending_count = buffer.pending_count.saturating_add(added).min(MAX_LINES);
    }
    buffer.lines_revision = buffer.lines_revision.wrapping_add(1);
    if s.host_split.as_deref() == Some(id) {
        s.mark_dirty(region::SPLIT);
    }
}

fn apply_log_state(s: &mut State, session_id: &str, generation: u64, connection: u64, status: LogStatus) {
    if !event_generation_ok(s, session_id, generation) || connection == 0 {
        s.host_stale_discarded += 1;
        return;
    }
    note_log_attached(s, session_id, connection);
    if s.host_selected.as_deref() == Some(session_id) {
        if connection < s.host_connection {
            s.host_stale_discarded += 1;
            return;
        }
        s.host_connection = connection;
        let drops = s.host_queue_drops.get(session_id).copied().unwrap_or_default();
        let mut status = status;
        status.queue_dropped_events = status.queue_dropped_events.max(drops.dropped_events);
        status.queue_dropped_lines = status.queue_dropped_lines.max(drops.dropped_lines);
        s.host_status = status;
        s.mark_dirty(region::STATUS | region::TOPBAR | region::SIDEBAR);
    } else {
        let current = s.host_buffers.get(session_id).map_or(0, |buffer| buffer.host_connection);
        if connection < current {
            s.host_stale_discarded += 1;
            return;
        }
        apply_buffer_log_state(s, session_id, connection, status);
    }
}

fn apply_log_reset(s: &mut State, session_id: &str, generation: u64, connection: u64, lines: Vec<LogEntry>) {
    if !event_generation_ok(s, session_id, generation) || connection == 0 {
        s.host_stale_discarded += 1;
        return;
    }
    note_log_attached(s, session_id, connection);
    if s.host_selected.as_deref() == Some(session_id) {
        if connection < s.host_connection {
            s.host_stale_discarded += 1;
            return;
        }
        s.host_connection = connection;
        let next_seq = lines.iter().fold(1u64, |acc, entry| acc.max(entry.seq.saturating_add(1)));
        let trimmed = lines.len().saturating_sub(MAX_LINES);
        s.host_dropped_lines += trimmed as u64;
        s.lines = lines
            .into_iter()
            .skip(trimmed)
            .map(log_line_of)
            .collect();
        s.next_seq = next_seq;
        s.pending_count = if s.paused { s.lines.len() } else { 0 };
        s.log_revision = s.log_revision.wrapping_add(1);
        s.log_key_revision = s.log_key_revision.wrapping_add(1);
        s.clear_log_row_cache();
        let applied = s.lines.len();
        let following = s.auto_scroll && s.pin_bottom;
        if following {
            s.pin_bottom = true;
            s.pending_bottom = true;
            s.auto_scroll = true;
            s.first_visible = 0;
            s.last_visible = s.lines.len();
            s.thumb_top = 13.0;
        }
        note_first_log_line(s, session_id, applied);
        s.mark_dirty(region::LOG | region::SPLIT | region::STATUS);
    } else {
        let current = s.host_buffers.get(session_id).map_or(0, |buffer| buffer.host_connection);
        if connection < current {
            s.host_stale_discarded += 1;
            return;
        }
        apply_buffer_log_reset(s, session_id, connection, lines);
    }
}

fn apply_log_append(s: &mut State, session_id: &str, generation: u64, connection: u64, lines: Vec<LogEntry>) {
    if !event_generation_ok(s, session_id, generation) || connection == 0 {
        s.host_stale_discarded += 1;
        return;
    }
    note_log_attached(s, session_id, connection);
    if s.host_selected.as_deref() == Some(session_id) {
        if connection < s.host_connection {
            s.host_stale_discarded += 1;
            return;
        }
        s.host_connection = connection;
        let added = lines.len();
        for entry in lines {
            s.next_seq = s.next_seq.max(entry.seq.saturating_add(1));
            s.lines.push_back(log_line_of(entry));
        }
        let mut overflowed = false;
        if s.lines.len() > MAX_LINES {
            let excess = s.lines.len() - MAX_LINES;
            s.lines.drain(0..excess);
            s.host_dropped_lines += excess as u64;
            overflowed = excess > 0;
        }
        if s.paused {
            s.pending_count = s.pending_count.saturating_add(added).min(MAX_LINES);
        }
        s.log_revision = s.log_revision.wrapping_add(1);
        if overflowed {
            // 键前缀在溢出丢最旧行后整体前移，需要让虚拟列表全量重核 key。
            s.log_key_revision = s.log_key_revision.wrapping_add(1);
        }
        let applied = s.lines.len();
        note_first_log_line(s, session_id, applied);
        s.mark_dirty(region::LOG | region::SPLIT | region::STATUS);
    } else {
        let current = s.host_buffers.get(session_id).map_or(0, |buffer| buffer.host_connection);
        if connection < current {
            s.host_stale_discarded += 1;
            return;
        }
        apply_buffer_log_append(s, session_id, connection, lines);
    }
}

pub(crate) fn apply_host_event(s: &mut State, event: HostEvent) {
    match event {
        HostEvent::Status { running, version } => {
            if !running && s.host_running {
                s.host_stopped = true;
            }
            if running {
                s.host_stopped = false;
            } else {
                // 未知态：运行中标志/会话确认失效，保留已有内容直到重新确认。
                s.host_sessions_loaded = false;
            }
            s.host_running = running;
            s.host_version = version.clone();
            if running {
                s.host_retrying.store(false, Ordering::SeqCst);
                s.host_error = None;
                if !s.startup_metrics_host_ready {
                    s.startup_metrics_host_ready = true;
                    crate::startup::push_diag(s, format!("host_ready version={version}"));
                    crate::startup::emit("host_ready", &[("version", version.clone())]);
                }
            } else {
                // 重连后重新拉取项目注册表（就绪时 poll 只发一次并 latch）。
                s.host_projects_requested = false;
                crate::startup::reset_cycle_metrics(s);
            }
            note_startup_confirmed(s);
            s.mark_dirty(region::TOPBAR | region::SIDEBAR | region::STATUS);
        }
        HostEvent::Sessions(list) => {
            apply_sessions(s, list);
            s.mark_dirty(
                region::TOPBAR | region::SIDEBAR | region::STATUS | region::LOG | region::SPLIT
                    | region::TERMINAL | region::SEND | region::OBSERVE | region::OVERLAY,
            );
        }
        HostEvent::Subscription { session_id, generation } => match session_id {
            Some(id) => {
                if s.host_subscriptions.get(&id).copied() == Some(generation) {
                    return;
                }
                s.host_subscriptions.insert(id.clone(), generation);
                // N1：新订阅代次清空旧溢出账本，避免旧计数污染新代次状态条。
                s.host_queue_drops.remove(&id);
                if s.ssh.id.as_deref() == Some(id.as_str())
                    && s.ssh.note.starts_with("终端队列溢出")
                {
                    s.ssh.note.clear();
                }
                if s.host_selected.as_deref() == Some(id.as_str()) {
                    // 日志原地更新：保留现有行直到新代次快照（LogReset）替换，只重置连接代次/流状态。
                    s.host_connection = 0;
                    s.host_status = LogStatus::default();
                    s.host_dropped_lines = 0;
                    s.pending_count = 0;
                    s.mark_dirty(region::LOG | region::STATUS | region::SPLIT);
                } else {
                    reset_buffer(s, &id);
                }
                if s.host_selected.is_none() && s.host_sessions.iter().any(|session| session.id == id) {
                    select_host_session(s, &id);
                }
                s.mark_dirty(region::SIDEBAR | region::TOPBAR | region::STATUS | region::LOG | region::SPLIT | region::TERMINAL | region::OVERLAY);
            }
            None => {
                let confirmed = crate::startup::confirmed(s);
                s.host_subscriptions.clear();
                // 异常/重试期间保留可见日志与分栏缓冲，恢复后由新快照原地替换；
                // 正常连接下端点变化仍按旧规则清空。
                if confirmed {
                    s.host_buffers.clear();
                }
                s.host_queue_drops.clear();
                s.host_control_drops = Default::default();
                if s.host_action_error
                    .as_deref()
                    .is_some_and(|error| error.contains("控制队列溢出"))
                {
                    s.host_action_error = None;
                }
                s.host_projects_requested = false;
                if confirmed {
                    clear_host_log(s);
                } else {
                    s.host_connection = 0;
                    s.host_status = LogStatus::default();
                    s.pending_count = 0;
                    s.mark_dirty(region::LOG | region::STATUS | region::SPLIT);
                }
                let active_present = s
                    .host_selected
                    .as_ref()
                    .is_some_and(|id| s.host_sessions.iter().any(|session| &session.id == id));
                // 仅已确认时按当前会话投影清理不存在的选中；未确认（恢复布局/重试窗口）
                // 保留恢复的 host_selected/selected/tab_open，等待 Sessions 对账。
                if confirmed && !active_present {
                    s.host_selected = None;
                    s.selected = false;
                    s.tab_open = false;
                }
                s.mark_dirty(region::SIDEBAR | region::TOPBAR | region::STATUS | region::LOG | region::SPLIT | region::TERMINAL | region::OVERLAY);
            }
        },
        HostEvent::Unsubscribed { session_id } => {
            s.host_subscriptions.remove(&session_id);
            s.host_buffers.remove(&session_id);
            s.host_queue_drops.remove(&session_id);
            if s.ssh.id.as_deref() == Some(session_id.as_str())
                && s.ssh.note.starts_with("终端队列溢出")
            {
                s.ssh.note.clear();
            }
            s.host_tabs.retain(|id| id != &session_id);
            if s.host_split.as_deref() == Some(session_id.as_str()) {
                s.host_split = None;
            }
            if s.host_selected.as_deref() == Some(session_id.as_str()) {
                clear_host_log(s);
                let next = s
                    .host_tabs
                    .iter()
                    .find(|id| s.host_sessions.iter().any(|session| &session.id == *id))
                    .cloned();
                s.host_selected = None;
                match next {
                    Some(id) => {
                        select_host_session(s, &id);
                    }
                    None => {
                        s.selected = false;
                        s.tab_open = false;
                    }
                }
            }
            normalize_split(s);
            s.mark_dirty(region::SIDEBAR | region::TOPBAR | region::STATUS | region::LOG | region::SPLIT | region::TERMINAL | region::OVERLAY);
        }
        HostEvent::Ssh(id, name, result) => {
            crate::ssh::receive(s, id, name, result);
            s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::SIDEBAR | region::TOPBAR | region::OVERLAY);
        }
        HostEvent::Pty(_, generation, frame) => {
            crate::ssh::frame(s, generation, frame);
            s.mark_dirty(region::TERMINAL | region::STATUS);
        }
        HostEvent::Serial(id, op, result) => {
            crate::serial::receive(s, id, op, result);
            s.mark_dirty(region::TERMINAL | region::STATUS | region::SEND | region::LOG | region::SIDEBAR | region::TOPBAR | region::OVERLAY);
        }
        HostEvent::ActionError(message) => {
            // R3 51 / AUD-0406：改名失败走底部 toast 列表 + 行左 danger 竖条（旧 rename.js:461-487）。
            if let Some(id) = s.rename_pending.take() {
                s.rename_failed = Some(id.clone());
                let now = s.now;
                s.push_rename_toast("改名失败", message, true, id, now);
            } else {
                s.host_action_error = Some(message);
            }
            s.mark_dirty(region::OVERLAY | region::STATUS | region::SIDEBAR | region::TOPBAR);
        }
        HostEvent::LogState { session_id, generation, connection, status } => {
            apply_log_state(s, &session_id, generation, connection, status);
        }
        HostEvent::LogReset { session_id, generation, connection, lines } => {
            apply_log_reset(s, &session_id, generation, connection, lines);
        }
        HostEvent::LogAppend { session_id, generation, connection, lines } => {
            apply_log_append(s, &session_id, generation, connection, lines);
        }
        HostEvent::DeviceList { json, at } => {
            crate::observe::apply_device_list(&mut s.observe, &json, &s.host_sessions, at);
            let ids: Vec<String> = s.host_sessions.iter().map(|session| session.id.clone()).collect();
            s.observe_reading.retain(|id, _| ids.contains(id));
            s.mark_dirty(region::OBSERVE | region::STATUS | region::SIDEBAR);
        }
        HostEvent::Ports { request_id, outcome } => {
            // 只认最新一轮请求（旧响应直接丢）；失败保留上一拍目录，只记录原因。
            if request_id != s.ports_seq {
                return;
            }
            match outcome {
                Ok(value) => {
                    s.ports = host_source::parse_ports(&value);
                    s.ports_error = None;
                    // 选择值已不在目录里时保留旧值（卡片会把它补成第一项，旧卡片同样处理）。
                }
                Err(failure) => {
                    s.ports_error = Some(if failure.message.is_empty() {
                        failure.code
                    } else {
                        format!("{}（{}）", failure.message, failure.code)
                    });
                }
            }
            s.mark_dirty(region::SIDEBAR | region::OVERLAY | region::SEND);
        }
        HostEvent::DeviceState { device_id, json, at } => {
            crate::observe::apply_device_state(&mut s.observe, &device_id, &json, at);
            s.mark_dirty(region::OBSERVE | region::SIDEBAR);
        }
        HostEvent::DeviceStateError { device_id, message, at } => {
            crate::observe::apply_device_state_error(&mut s.observe, &device_id, message, at);
            s.mark_dirty(region::OBSERVE | region::SIDEBAR);
        }
        HostEvent::DevicePollError { message, at } => {
            crate::observe::set_list_error(&mut s.observe, message, at);
            s.mark_dirty(region::OBSERVE | region::STATUS | region::SIDEBAR);
        }
        HostEvent::B6 { request_id, outcome } => {
            crate::history::apply_result(s, request_id, outcome);
            s.mark_dirty(region::OVERLAY | region::OBSERVE | region::SIDEBAR);
        }
        HostEvent::ProjectsList { request_id, outcome } => {
            if request_id != s.projects_seq {
                return;
            }
            // N4：响应后保持 host_projects_requested latch，不立即重发 ProjectsList。
            // 只有列表实际变化（或对话框可见错误）时才标记脏，避免每帧空重绘污染指标。
            match outcome {
                Ok(projects) => {
                    let changed = projects != s.host_projects;
                    if changed {
                        s.host_projects = projects;
                    }
                    let filled = crate::display::fill_new_session_project_default(s);
                    if changed || filled {
                        s.mark_dirty(
                            region::OVERLAY | region::SIDEBAR | region::STATUS | region::TOPBAR,
                        );
                    }
                }
                Err(failure) => {
                    if s.project_dialog.open {
                        s.project_dialog.error = Some(if failure.message.is_empty() {
                            failure.code
                        } else {
                            format!("{}（{}）", failure.message, failure.code)
                        });
                        s.mark_dirty(
                            region::OVERLAY | region::SIDEBAR | region::STATUS | region::TOPBAR,
                        );
                    }
                }
            }
        }
        HostEvent::ProjectCreated { request_id, outcome } => {
            match outcome {
                Ok(project) => {
                    if !s.host_projects.iter().any(|entry| entry.key == project.key) {
                        s.host_projects.push(project);
                    }
                    crate::display::fill_new_session_project_default(s);
                    s.project_dialog.close();
                    let request_id = s.projects_seq + 1;
                    let sent = s.host_cmd.as_ref().is_some_and(|tx| {
                        tx.try_send(HostCommand::ProjectsList { request_id }).is_ok()
                    });
                    if sent {
                        s.projects_seq = request_id;
                        s.host_projects_requested = true;
                    } else {
                        // 发送失败则由 poll 下一帧重试；成功则保持 latch，避免重复请求。
                        s.host_projects_requested = false;
                    }
                }
                Err(failure) => {
                    if request_id != s.project_dialog.last_request {
                        return;
                    }
                    s.project_dialog.submitting = false;
                    let message = if failure.message.is_empty() { failure.code } else { failure.message };
                    s.project_dialog.error = Some(message);
                }
            }
            s.mark_dirty(region::OVERLAY | region::SIDEBAR | region::STATUS | region::TOPBAR);
        }
        HostEvent::ProjectRenamed { request_id, outcome } => {
            if request_id != s.project_rename_seq {
                return;
            }
            match outcome {
                Ok(project) => {
                    if let Some(entry) = s.host_projects.iter_mut().find(|entry| entry.key == project.key) {
                        *entry = project;
                    } else {
                        s.host_projects.push(project);
                    }
                    let request_id = s.projects_seq + 1;
                    let sent = s.host_cmd.as_ref().is_some_and(|tx| {
                        tx.try_send(HostCommand::ProjectsList { request_id }).is_ok()
                    });
                    if sent {
                        s.projects_seq = request_id;
                        s.host_projects_requested = true;
                    } else {
                        s.host_projects_requested = false;
                    }
                }
                Err(failure) => {
                    let message = if failure.message.is_empty() { failure.code } else { failure.message };
                    let now = s.now;
                    s.push_rename_toast("项目改名失败", message.clone(), true, String::new(), now);
                    s.host_action_error = Some(message);
                }
            }
            s.mark_dirty(region::OVERLAY | region::SIDEBAR | region::STATUS | region::TOPBAR);
        }
        HostEvent::SessionEdit { request_id, outcome } => {
            let mut close = false;
            if let Some(edit) = s.session_edit.as_mut() {
                if edit.request_id != request_id {
                    return;
                }
                match outcome {
                    Ok(_) => close = true,
                    Err(failure) => {
                        edit.submitting = false;
                        edit.error = Some(if failure.message.is_empty() {
                            failure.code
                        } else {
                            failure.message
                        });
                    }
                }
            } else {
                return;
            }
            if close {
                s.session_edit = None;
            }
            s.mark_dirty(region::OVERLAY | region::SIDEBAR | region::STATUS | region::TOPBAR);
        }
        // 本应用不再提供显式停止入口，Host 的停止进度/占用事件仅保留协议投影。
        HostEvent::HostStopping { .. } => {}
        HostEvent::HostStopped { reason } => {
            s.host_retrying.store(false, Ordering::SeqCst);
            s.host_stopped = true;
            s.host_running = false;
            s.host_sessions_loaded = false;
            s.host_projects_requested = false;
            crate::startup::reset_cycle_metrics(s);
            crate::startup::push_diag(s, format!("host_stopped reason={reason}"));
            s.mark_dirty(region::OVERLAY | region::TOPBAR | region::SIDEBAR | region::STATUS);
        }
        HostEvent::Occupancy { .. } => {}
        HostEvent::Error(message) => {
            s.host_retrying.store(false, Ordering::SeqCst);
            s.host_error = Some(message.clone());
            s.host_running = false;
            s.host_sessions_loaded = false;
            s.host_projects_requested = false;
            crate::startup::reset_cycle_metrics(s);
            crate::startup::push_diag(s, format!("error: {message}"));
            crate::startup::emit(
                "host_error",
                &[
                    ("phase", crate::startup::phase_name(crate::startup::phase(s)).to_string()),
                    ("error", message),
                ],
            );
            s.mark_dirty(region::TOPBAR | region::SIDEBAR | region::STATUS | region::OVERLAY);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(id: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: format!("COM-{id}"),
            baud: 115200,
            project: "demo".to_string(),
            session_type: "serial".to_string(),
            state: "open".to_string(),
            presence: "online".to_string(),
            active: false,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: "human".to_string(),
            agent: String::new(),
            opened_at: 0.0,
            data_bits: 8,
            parity: "none".to_string(),
            stop_bits: 1,
            flow: "none".to_string(),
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
            live_session_id: String::new(),
            object_name: String::new(),
            topic_count: 0,
            latest_round_number: 0,
            debug: None,
        }
    }

    fn entry(seq: u64, text: &str) -> LogEntry {
        LogEntry {
            seq,
            text: text.to_string(),
            source: "serial".to_string(),
            kind: String::new(),
            host_time: None,
        }
    }

    fn host_state() -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_sessions = vec![session("s1"), session("s2")];
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.selected = false;
        s.tab_open = false;
        s.lines.clear();
        s.next_seq = 1;
        s.live = false;
        s.host_subscriptions.clear();
        s.host_tabs.clear();
        s.host_split = None;
        s.host_buffers.clear();
        s.host_cmd = None;
        s.host_connection = 0;
        s.host_stale_discarded = 0;
        s
    }

    #[test]
    fn stale_generation_connection_and_zero_events_are_discarded() {
        let mut s = host_state();
        s.host_selected = Some("s1".to_string());
        s.host_subscriptions.insert("s1".to_string(), 2);
        apply_log_reset(&mut s, "s1", 2, 1, vec![entry(1, "one"), entry(2, "two")]);
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.host_connection, 1);

        apply_log_append(&mut s, "s1", 1, 1, vec![entry(3, "stale-generation")]);
        apply_log_append(&mut s, "s1", 2, 0, vec![entry(3, "zero-connection")]);
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.host_stale_discarded, 2);

        apply_log_append(&mut s, "s1", 2, 1, vec![entry(3, "three")]);
        assert_eq!(s.lines.len(), 3);
        assert_eq!(s.lines[2].text.as_ref(), "three");

        apply_log_state(&mut s, "s1", 2, 5, LogStatus::default());
        assert_eq!(s.host_connection, 5);
        apply_log_append(&mut s, "s1", 2, 4, vec![entry(4, "older-connection")]);
        assert_eq!(s.lines.len(), 3);
        assert_eq!(s.host_stale_discarded, 3);
    }

    #[test]
    fn non_selected_session_buffer_is_isolated_and_restored_on_select() {
        let mut s = host_state();
        crate::host_adapter::select_host_session(&mut s, "s1");
        assert_eq!(s.host_selected.as_deref(), Some("s1"));
        assert!(s.host_tabs.contains(&"s1".to_string()));
        s.host_subscriptions.insert("s2".to_string(), 1);
        apply_log_reset(&mut s, "s2", 1, 1, vec![entry(7, "s2-line")]);
        apply_log_append(&mut s, "s2", 1, 1, vec![entry(8, "s2-line-2")]);
        assert!(s.lines.is_empty(), "非选中会话日志不得污染当前活动区");
        assert_eq!(s.host_buffers.get("s2").map(|b| b.lines.len()), Some(2));

        select_host_session(&mut s, "s2");
        assert_eq!(s.host_selected.as_deref(), Some("s2"));
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.lines[0].text.as_ref(), "s2-line");

        apply_log_append(&mut s, "s2", 1, 1, vec![entry(9, "s2-line-3")]);
        select_host_session(&mut s, "s1");
        assert_eq!(s.host_buffers.get("s2").map(|b| b.lines.len()), Some(3));
        assert!(s.lines.is_empty());
    }

    #[test]
    fn split_toggle_cycles_single_horizontal_vertical_and_tracks_tabs() {
        let mut s = host_state();
        select_host_session(&mut s, "s1");
        select_host_session(&mut s, "s2");
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string()]);
        host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("s1"));
        assert!(!s.host_split_vertical);
        host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("s1"));
        assert!(s.host_split_vertical);
        host_toggle_split(&mut s);
        assert_eq!(s.host_split, None);
        assert!(!s.host_split_vertical);
    }

    #[test]
    fn rename_validates_length_and_queues_command_when_operational() {
        let mut s = host_state();
        select_host_session(&mut s, "s1");
        let (tx, rx) = sync_channel(4);
        s.host_cmd = Some(tx);

        host_open_rename(&mut s);
        assert_eq!(s.host_rename.as_ref().map(|(id, _)| id.as_str()), Some("s1"));
        s.host_rename.as_mut().unwrap().1 = TextEdit::new("   ");
        host_submit_rename(&mut s);
        assert_eq!(s.host_action_error.as_deref(), Some("改名后的名字不能为空"));
        assert!(rx.try_recv().is_err());

        s.host_rename.as_mut().unwrap().1 = TextEdit::new(&"名".repeat(41));
        host_submit_rename(&mut s);
        assert_eq!(s.host_action_error.as_deref(), Some("改名后的名字必须是 1–40 个字符"));
        assert!(rx.try_recv().is_err());

        s.host_rename.as_mut().unwrap().1 = TextEdit::new(" 新名字 ");
        host_submit_rename(&mut s);
        assert_eq!(
            rx.try_recv().unwrap(),
            HostCommand::Rename { session_id: "s1".to_string(), name: "新名字".to_string() }
        );
        assert!(s.host_rename.is_none());
        assert_eq!(s.rename_pending.as_deref(), Some("s1"));
    }
    #[test]
    fn debug_sessions_stay_in_tree_projection_but_never_become_tabs_or_selection() {
        let mut s = host_state();
        let mut debug_row = session("dbg-1");
        debug_row.session_type = "debug".to_string();
        debug_row.state = "open".to_string();
        debug_row.debug = Some(crate::host_source::DebugSessionInfo {
            session_id: "dbg-1".to_string(),
            project_key: "demo".to_string(),
            device_ref: "esp32s3:AA".to_string(),
            probe_ref: "usb-jtag:AA".to_string(),
            state: "open".to_string(),
            generation: 2,
            cpu_state: "halted".to_string(),
            cpu_halted: true,
            cpu_source: "openocd".to_string(),
            link_state: "online".to_string(),
            occupancy: "busy".to_string(),
            agent: "agent-alpha".to_string(),
        });
        apply_sessions(&mut s, vec![session("s1"), debug_row]);
        assert_eq!(s.host_sessions.len(), 2, "只读观测行留在工作区列表投影中");
        assert!(s.host_sessions.iter().any(|item| item.id == "dbg-1" && item.is_debug()));
        assert_eq!(s.host_tabs, vec!["s1".to_string()], "debug 观测行不得进入 tab");
        assert_eq!(s.host_selected.as_deref(), Some("s1"), "debug 观测行不得被选中");
        assert_eq!(s.host_buffers.contains_key("dbg-1"), false, "debug 观测行不得建日志 buffer");
        assert!(!select_host_session(&mut s, "dbg-1"), "只读 debug 行不可选择/激活");
        assert_eq!(s.host_selected.as_deref(), Some("s1"));

        apply_sessions(&mut s, vec![session("s1")]);
        assert!(!s.host_sessions.iter().any(|item| item.is_debug()), "关闭后观测行随列表消失");
    }

}
