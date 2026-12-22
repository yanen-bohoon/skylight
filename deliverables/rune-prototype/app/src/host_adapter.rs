//! Host 适配层（B2）：全部已订阅会话的日志事件路由、会话 tab/分栏状态、
//! 会话控制命令（activate/rename/close/retry）、Host 事件投影与按区域标记脏状态。
use rune::{TextEdit, Waker};
use std::sync::Arc;
use std::sync::mpsc::sync_channel;
use std::thread;

use crate::event_hub::{EventHub, EventSink};

use crate::host_lifecycle::{self, HostControl};
use crate::host_source::{self, HostCommand, HostEvent, LogEntry, LogStatus, SessionInfo};
use crate::log_model::{LogLine, LogSource};
use crate::{MAX_LINES, SessionBuffer, State, region};

pub(crate) fn setup_host(s: &mut State, waker: Waker) {
    // R2 截图夹具：场景已把 host_running 置真（静态 Host 投影），不要再拉起真实 Host。
    if !s.host_mode || s.host_running {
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
    // 生产入口：先解析/拉起/附着 Host（可能耗时），不能阻塞 UI 线程，因此整体放到后台线程。
    let control = Arc::new(HostControl::new());
    s.host_control = Some(Arc::clone(&control));
    thread::spawn(move || match host_lifecycle::ensure_host() {
        Ok(session) => {
            let discovery = session.discovery.clone();
            // 窗口可能在启动期间关闭：install 返回 false 时它会关掉刚拉起的 Host，
            // 这里不能再起数据面线程（否则会连一个正在退出的 Host）。
            if control.install(session) {
                host_source::spawn_resolved(discovery.url, discovery.token, discovery.pid, tx, cmd_rx);
            }
        }
        Err(error) => {
            tx.publish(HostEvent::Error(error));
        }
    });
}

/// 关窗（×/Alt+F4/系统关窗/析构）：只断开本窗口的 Host 订阅与连接；
/// 不发 `host.shutdown`、不杀子进程。Host 由自己判空闲退出（最后客户端离开且无续跑任务）。
pub(crate) fn on_close(s: &mut State) {
    s.host_cmd = None;
    s.host_hub = None;
    if let Some(control) = s.host_control.take() {
        control.disconnect();
    }
}

// ────────────────────────────── 显式「停止主机并退出」/ 精简 P6（嵌入式 Host 方案）──────────────────────────────

/// 窗口 ×/Alt+F4/系统关窗一律直接关窗：不弹确认、不发停机。
pub(crate) fn on_close_request(_s: &mut State, _tx: &mut rune::Tx) -> rune::CloseResponse {
    rune::CloseResponse::Close
}

/// 菜单「停止主机并退出」可执行的唯一判据：本应用有停止权限 + Host 独占且占用已知。
pub(crate) fn stop_menu_enabled(s: &State) -> bool {
    s.host_mode
        && s.host_running
        && s.host_occupancy_known
        && s.host_occupancy_exclusive
        && s.host_occupancy_reasons.is_empty()
        && s.shutdown_phase == 0
}

/// 菜单禁用时就地说明原因；未知占用一律保守禁用。
pub(crate) fn stop_menu_reason(s: &State) -> String {
    if !s.host_mode {
        return "当前不是 Host 模式".to_string();
    }
    if !s.host_running {
        return "主机未运行".to_string();
    }
    if !s.host_occupancy_known {
        return "占用情况未知".to_string();
    }
    if !s.host_occupancy_reasons.is_empty() {
        return s.host_occupancy_reasons.join("；");
    }
    if !s.host_occupancy_exclusive {
        return "当前不独占".to_string();
    }
    String::new()
}

/// 显式停止会断开的会话数（P6 只在有实际影响时出现一次）。
pub(crate) fn stop_impact_count(s: &State) -> usize {
    s.host_sessions
        .iter()
        .filter(|x| matches!(x.state.as_str(), "opening" | "open" | "closing"))
        .count()
}

fn reset_shutdown_fields(s: &mut State) {
    s.shutdown_done = 0;
    s.shutdown_total = 0;
    s.shutdown_failed = 0;
    s.shutdown_error.clear();
    s.shutdown_stopped_reason.clear();
    s.shutdown_started_at = 0.0;
    s.shutdown_deadline = 0.0;
}

/// 菜单点击：独占已知且有影响 → 精简 P6 确认一次；无影响 → 直接执行。
pub(crate) fn stop_host_and_exit(s: &mut State) {
    if !stop_menu_enabled(s) {
        return;
    }
    reset_shutdown_fields(s);
    s.shutdown_entry = 2;
    s.shutdown_phase = 1;
    if stop_impact_count(s) == 0 {
        shutdown_begin(s);
    }
}

/// P6 的 [停止并退出] / 失败后的 [重试]：进入停止进度。
pub(crate) fn shutdown_begin(s: &mut State) {
    if s.shutdown_phase != 1 && s.shutdown_phase != 3 {
        return;
    }
    s.shutdown_phase = 2;
    s.shutdown_started_at = s.now;
    s.shutdown_deadline = s.now + 60.0;
    s.shutdown_done = 0;
    s.shutdown_total = 0;
    s.shutdown_failed = 0;
    s.shutdown_error.clear();
    let control = s.host_control.clone();
    if let Some(control) = control {
        control.begin_stop_attempt();
        std::thread::spawn(move || control.request_stop("menu"));
    }
}

pub(crate) fn shutdown_cancel(s: &mut State) {
    if s.shutdown_phase == 1 || s.shutdown_phase == 3 {
        s.shutdown_phase = 0;
    }
}

/// 失败/超时后只关窗：走正常关窗路径（断订阅、不断主机、不杀子进程）。
pub(crate) fn shutdown_close_window(s: &mut State, tx: &mut rune::Tx) {
    s.shutdown_phase = 0;
    tx.close_window();
}

/// 每帧推进显式停止状态机：等待时原处显示进度，成功自动关窗，失败/超时留在原窗口。
pub(crate) fn shutdown_poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    if s.shutdown_phase != 2 {
        return false;
    }
    if s.host_stopped {
        s.shutdown_phase = 0;
        s.host_running = false;
        reset_shutdown_fields(s);
        tx.close_window();
        return true;
    }
    if let Some(control) = &s.host_control {
        if let Some(result) = control.take_stop_result() {
            if let Err(message) = result {
                s.shutdown_phase = 3;
                s.shutdown_error = message;
                return true;
            }
        }
    }
    if now >= s.shutdown_deadline {
        s.shutdown_phase = 3;
        s.shutdown_stopped_reason = "shutdown-timeout".to_string();
        s.shutdown_error = "shutdown-timeout · 停止超时：主机未在 60 秒内停止".to_string();
        return true;
    }
    tx.wake_at((now + 0.1).min(s.shutdown_deadline));
    false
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
    if let Some(buffer) = s.host_buffers.get_mut(id) {
        let lines_revision = buffer.lines_revision.wrapping_add(1);
        *buffer = SessionBuffer { lines_revision, ..SessionBuffer::default() };
    }
    if s.host_split.as_deref() == Some(id) {
        s.clear_log_row_cache();
        s.mark_dirty(region::SPLIT);
    }
}

fn send_command(s: &mut State, command: HostCommand) {
    if let Some(tx) = &s.host_cmd {
        if tx.try_send(command).is_err() {
            s.host_action_error = Some("会话命令队列已满或 Host 未就绪".to_string());
        }
    } else {
        s.host_action_error = Some("Host 命令通道未就绪".to_string());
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
    if !s.host_sessions.iter().any(|session| session.id == id) {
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
        send_command(s, HostCommand::Activate(Some(id.to_string())));
    }
    ok
}

pub(crate) fn host_close_session(s: &mut State, id: &str) {
    if s.host_mode {
        send_command(s, HostCommand::Close { session_id: id.to_string() });
    }
}

pub(crate) fn host_retry_session(s: &mut State, id: &str) {
    if s.host_mode {
        send_command(s, HostCommand::Retry { session_id: id.to_string() });
    }
}

pub(crate) fn host_open_rename(s: &mut State) {
    let Some(id) = s.host_selected.clone() else { return };
    let Some(session) = host_session(s, &id) else { return };
    let name = session.name.clone();
    s.host_rename = Some((id, TextEdit::new(name)));
}

pub(crate) fn host_submit_rename(s: &mut State) {
    let Some((id, edit)) = s.host_rename.take() else { return };
    let name = edit.text.trim().to_string();
    if name.is_empty() {
        s.host_action_error = Some("改名后的名字不能为空".to_string());
        return;
    }
    if name.chars().count() > 40 {
        s.host_action_error = Some("改名后的名字必须是 1–40 个字符".to_string());
        return;
    }
    s.rename_pending = Some(id.clone());
    s.rename_pending_name = name.clone();
    s.rename_pending_at = s.now + 3.0;
    send_command(s, HostCommand::Rename { session_id: id, name });
}

pub(crate) fn host_cancel_rename(s: &mut State) {
    s.host_rename = None;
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
    s.host_split = replacement;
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
    let ids: Vec<String> = s.host_sessions.iter().map(|session| session.id.clone()).collect();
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
        .find(|session| session.active)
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
        let following = s.auto_scroll && s.pin_bottom;
        if following {
            s.pin_bottom = true;
            s.pending_bottom = true;
            s.auto_scroll = true;
            s.first_visible = 0;
            s.last_visible = s.lines.len();
            s.thumb_top = 13.0;
        }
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
            }
            s.host_running = running;
            s.host_version = version;
            if running {
                s.host_error = None;
            } else {
                // 重连后重新拉取项目注册表（就绪时 poll 只发一次并 latch）。
                s.host_projects_requested = false;
            }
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
                    clear_host_log(s);
                } else {
                    reset_buffer(s, &id);
                }
                if s.host_selected.is_none() && s.host_sessions.iter().any(|session| session.id == id) {
                    select_host_session(s, &id);
                }
                s.mark_dirty(region::SIDEBAR | region::TOPBAR | region::STATUS | region::LOG | region::SPLIT | region::TERMINAL | region::OVERLAY);
            }
            None => {
                s.host_subscriptions.clear();
                s.host_buffers.clear();
                s.host_queue_drops.clear();
                s.host_control_drops = Default::default();
                if s.serial.note.starts_with("控制队列溢出") {
                    s.serial.note.clear();
                }
                if s.host_action_error
                    .as_deref()
                    .is_some_and(|error| error.contains("控制队列溢出"))
                {
                    s.host_action_error = None;
                }
                s.host_projects_requested = false;
                clear_host_log(s);
                let active_present = s
                    .host_selected
                    .as_ref()
                    .is_some_and(|id| s.host_sessions.iter().any(|session| &session.id == id));
                if !active_present {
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
        HostEvent::Flash { request_id, outcome } => {
            crate::flash::receive(s, request_id, outcome);
            s.mark_dirty(region::OVERLAY | region::STATUS | region::SIDEBAR | region::LOG | region::SPLIT | region::TOPBAR);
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
                    if projects != s.host_projects {
                        s.host_projects = projects;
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
        HostEvent::HostStopping { done, total, failed } => {
            // 显式停止的进度只信 host.stopping（等待时原处显示）。
            if s.shutdown_phase == 2 {
                s.shutdown_done = done;
                s.shutdown_total = total;
                s.shutdown_failed = failed;
            }
            s.mark_dirty(region::OVERLAY | region::STATUS);
        }
        HostEvent::HostStopped { reason } => {
            // 成功由 shutdown_poll 自动关窗；这里不再切 P12。
            s.host_stopped = true;
            s.host_running = false;
            s.host_projects_requested = false;
            s.shutdown_stopped_reason = reason;
            s.mark_dirty(region::OVERLAY | region::TOPBAR | region::SIDEBAR | region::STATUS);
        }
        HostEvent::Occupancy { exclusive, reasons } => {
            s.host_occupancy_known = true;
            s.host_occupancy_exclusive = exclusive;
            s.host_occupancy_reasons = reasons;
            s.mark_dirty(region::TOPBAR | region::STATUS | region::SIDEBAR | region::OVERLAY);
        }
        HostEvent::Error(message) => {
            s.host_error = Some(message);
            s.host_running = false;
            s.host_projects_requested = false;
            s.mark_dirty(region::TOPBAR | region::SIDEBAR | region::STATUS | region::OVERLAY);
        }
    }
}
