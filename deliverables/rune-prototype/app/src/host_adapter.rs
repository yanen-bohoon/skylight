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
    if let Some(rows) = crate::private_shell::projects() { s.host_projects = rows; }
    if s.host_legacy {
        // 旧的隔离只读路径（R1）：要求 SKYLIGHT_HOME/INSTANCE + `.host-isolated.json`，
        // 保留给定向测试与历史证据；正常入口不走这里。B2 起也接受会话控制命令。
        let discovery = std::env::var("SKYLIGHT_DISCOVERY").ok();
        let stop_tx = host_source::spawn_with_stop(discovery, tx, cmd_rx);
        s.logic_stop_tx = Some(stop_tx);
        return;
    }
    // 正式生产入口启用客户端自动更新（仅非 debug Windows 构建生效；见 update 模块）。
    crate::update::enable(s);
    // 生产入口：首帧不等待 Host。数据面先起并静默等待共享发现；生命周期线程在后台
    // 解析/附着/拉起 Host，失败后停在重试通道上，由「重试」按钮重新执行发现/启动。
    let shared: host_source::SharedDiscovery = Arc::new(std::sync::Mutex::new(None));
    // 有界容量 1：连续点击「重试」合并成一个待处理请求，不会堆积令牌。
    let (retry_tx, retry_rx) = sync_channel::<()>(1);
    s.host_retry = Some(retry_tx);
    let wake = Arc::new(host_source::SharedWake::new());
    let stop_tx = host_source::spawn_shared_with_stop(Arc::clone(&shared), Arc::clone(&wake), tx.clone(), cmd_rx);
    s.logic_stop_tx = Some(stop_tx);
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
    s.logic_stop_tx = None;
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
    // PR-B：debug 会话只显示 takeover 主区，不维护日志 buffer；切换离开时不得把 debug
    // 选中态写进 host_buffers。
    if !s
        .host_sessions
        .iter()
        .any(|session| session.id == id && !session.is_debug())
    {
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
    if matches!(
        command,
        HostCommand::Ssh(..)
            | HostCommand::Serial(..)
            | HostCommand::Retry { .. }
            | HostCommand::SessionEdit { .. }
            | HostCommand::DebugTakeover { .. }
    ) && crate::update::hardware_update_block_reason(s).is_some()
    {
        s.host_action_error = Some(crate::update::UPDATE_IN_PROGRESS_MESSAGE.to_string());
        return false;
    }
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
    let target = s
        .host_sessions
        .iter()
        .find(|session| session.id == id)
        .cloned();
    // 清理未确认的会话已离开 Host 观测列表，但保留一条可重新选中的本地现场行。
    let cleanup_target = target.is_none()
        && s.debug_cleanup_failed
            .as_ref()
            .is_some_and(|failure| failure.session_id == id);
    if target.is_none() && !cleanup_target {
        return false;
    }
    // PR-B：调试会话/清理未确认现场可以选中，但不进 tab/buffer，选择本身也不向 Host 发写动作。
    // 切到其它会话时保留清理未确认快照，不能让 A 的现场因切换而消失。
    if target.as_ref().is_some_and(|session| session.is_debug()) || cleanup_target {
        if s.host_selected.as_deref() == Some(id) {
            s.selected = true;
            s.tab_open = true;
            return true;
        }
        let previous = s.host_selected.clone();
        let previous_non_debug = previous.as_deref().is_some_and(|prev| {
            s.host_sessions
                .iter()
                .any(|session| session.id == prev && !session.is_debug())
        });
        if previous_non_debug {
            save_active_buffer(s);
        }
        if let Some(prev) = previous.as_deref() {
            if previous_non_debug && !s.host_tabs.iter().any(|tab| tab == prev) {
                s.host_tabs.push(prev.to_string());
            }
        }
        s.host_split = None;
        s.host_split_vertical = false;
        s.host_selected = Some(id.to_string());
        s.selected = true;
        s.tab_open = true;
        s.debug_confirm = None;
        s.debug_error = None;
        s.mark_dirty(
            region::LOG
                | region::SIDEBAR
                | region::STATUS
                | region::TERMINAL
                | region::SEND
                | region::OVERLAY
                | region::TOPBAR
                | region::SPLIT
                | region::OBSERVE,
        );
        return true;
    }
    s.debug_confirm = None;
    s.debug_error = None;
    if s.host_selected.as_deref() == Some(id) {
        s.selected = true;
        s.tab_open = true;
        crate::persistent::sync_selected(s, false);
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
    // 切回持久会话时强制刷新补齐后台期间的轮次/时间线；已记录的实时行保留显示直到回包。
    crate::persistent::sync_selected(s, true);
    s.mark_dirty(region::LOG | region::SIDEBAR | region::STATUS | region::TERMINAL | region::SEND | region::OVERLAY | region::TOPBAR | region::SPLIT);
    true
}

/// 用户点击会话/ tab：选择并向 Host 发 `sessions.activate`（E12 的写入仍走这一条）。
pub(crate) fn activate_host_session(s: &mut State, id: &str) -> bool {
    let ok = select_host_session(s, id);
    // 调试会话是观测/接管目标：选择不触发 sessions.activate（零写动作）。
    let debug = s
        .host_sessions
        .iter()
        .any(|session| session.id == id && session.is_debug());
    if ok && s.host_mode && !debug {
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

/// PR-B / item 243：打开接管/断开的二次确认框（仅基于当前 Host 观测；请求中途不重复打开）。
pub(crate) fn debug_confirm_open(s: &mut State, kind: crate::DebugConfirmKind) {
    if s.debug_pending.is_some() {
        return;
    }
    let Some(id) = s.host_selected.clone() else { return };
    let Some(session) = s
        .host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())
    else {
        return;
    };
    let Some(debug) = session.debug.as_ref() else { return };
    if debug.generation == 0 || session.state != "open" {
        return;
    }
    if matches!(kind, crate::DebugConfirmKind::Disconnect) && !debug.takeover_active() {
        return;
    }
    if matches!(kind, crate::DebugConfirmKind::Takeover) {
        s.debug_takeover.reset_acquire_draft();
    }
    s.debug_confirm = Some(crate::DebugConfirm {
        key: takeover_key_from_debug(&id, debug),
        kind,
    });
    s.mark_dirty(region::OVERLAY | region::SIDEBAR | region::LOG | region::STATUS | region::OBSERVE);
}

pub(crate) fn debug_confirm_cancel(s: &mut State) {
    if s.debug_confirm.take().is_some() {
        s.mark_dirty(region::OVERLAY | region::SIDEBAR | region::LOG | region::STATUS | region::OBSERVE);
    }
}

/// 确认框「确认接管 / 确认断开」：只在确认时发一次壳专用 Host 动作。
pub(crate) fn debug_confirm_accept(s: &mut State) {
    let Some(confirm) = s.debug_confirm.take() else { return };
    let Some(session) = s
        .host_sessions
        .iter()
        .find(|session| session.id == confirm.key.session_id && session.is_debug())
    else {
        return;
    };
    let Some(debug) = session.debug.as_ref() else { return };
    if debug.generation != confirm.key.generation || session.state != "open" {
        return;
    }
    if takeover_key_from_debug(&confirm.key.session_id, debug) != confirm.key {
        return;
    }
    match confirm.kind {
        crate::DebugConfirmKind::Takeover => {
            let options = crate::debug_takeover::DebugTakeoverOptions {
                measurement_point: crate::debug_takeover::trimmed_opt(
                    &s.debug_takeover.measurement_point.text,
                ),
                measurement_intent: crate::debug_takeover::trimmed_opt(
                    &s.debug_takeover.measurement_intent.text,
                ),
                ..Default::default()
            };
            let _ = debug_request_with_options(s, "acquire", options);
        }
        crate::DebugConfirmKind::Disconnect => {
            let options = crate::debug_takeover::DebugTakeoverOptions {
                handoff_id: confirm.key.handoff_id.clone(),
                ..Default::default()
            };
            let _ = debug_request_with_options(s, "close", options);
        }
    }
}

fn active_takeover_handoff_options(s: &State) -> crate::debug_takeover::DebugTakeoverOptions {
    let Some(id) = s.host_selected.as_deref() else {
        return crate::debug_takeover::DebugTakeoverOptions::default();
    };
    let Some(takeover) = s
        .host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())
        .and_then(|session| session.debug.as_ref())
        .filter(|debug| debug.takeover_active())
        .and_then(|debug| debug.takeover.as_ref())
    else {
        return crate::debug_takeover::DebugTakeoverOptions::default();
    };
    crate::debug_takeover::DebugTakeoverOptions {
        handoff_id: takeover.handoff_id.clone(),
        measurement_point: takeover.measurement_point.clone(),
        measurement_intent: takeover.measurement_intent.clone(),
        ..Default::default()
    }
}

/// 发送一次人工接管动作：绑定当前 sessionId+generation；Host 读回前不乐观更新任何字段。
/// `release` 自动附带当前接管绑定的 handoffId / 测点 / 测量意图，且绝不自动恢复 CPU。
pub(crate) fn debug_request(s: &mut State, op: &str) -> bool {
    let options = match op {
        "release" => active_takeover_handoff_options(s),
        "close" | "halt" | "resume" | "step" => {
            crate::debug_takeover::DebugTakeoverOptions {
                handoff_id: active_takeover_handoff_options(s).handoff_id,
                ..Default::default()
            }
        }
        _ => crate::debug_takeover::DebugTakeoverOptions::default(),
    };
    debug_request_with_options(s, op, options)
}

/// 从观测行构造隔离键：仅有效接管携带 handoffId，未接管/已交还视为无接管 ID。
pub(crate) fn takeover_key_from_debug(
    session_id: &str,
    debug: &host_source::DebugSessionInfo,
) -> crate::debug_takeover::DebugTakeoverKey {
    let handoff_id = if debug.takeover_active() {
        debug.takeover.as_ref().and_then(|takeover| takeover.handoff_id.clone())
    } else {
        None
    };
    crate::debug_takeover::DebugTakeoverKey::new(session_id, debug.generation, handoff_id)
}

/// 当前观测行（不要求处于接管中）的精确隔离键；代次不匹配返回 None。
fn row_takeover_key_for(
    s: &State,
    session_id: &str,
    generation: u64,
) -> Option<crate::debug_takeover::DebugTakeoverKey> {
    let debug = s
        .host_sessions
        .iter()
        .find(|session| session.id == session_id && session.is_debug())?
        .debug
        .as_ref()?;
    if debug.generation != generation {
        return None;
    }
    Some(takeover_key_from_debug(session_id, debug))
}

/// 当前选中的接管目标隔离键（会话 + 代次 + 接管 ID）。
fn selected_takeover_key(s: &State) -> Option<crate::debug_takeover::DebugTakeoverKey> {
    let id = s.host_selected.as_deref()?;
    let debug = s
        .host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())?
        .debug
        .as_ref()?;
    if !debug.takeover_active() {
        return None;
    }
    Some(takeover_key_from_debug(id, debug))
}

fn takeover_key_for(
    s: &State,
    session_id: &str,
    generation: u64,
) -> Option<crate::debug_takeover::DebugTakeoverKey> {
    let debug = s
        .host_sessions
        .iter()
        .find(|session| session.id == session_id && session.is_debug())?
        .debug
        .as_ref()?;
    if debug.generation != generation || !debug.takeover_active() {
        return None;
    }
    Some(takeover_key_from_debug(session_id, debug))
}

fn selected_debug_generation(s: &State) -> Option<(String, u64)> {
    let id = s.host_selected.as_deref()?;
    let debug = s
        .host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())?
        .debug
        .as_ref()?;
    Some((id.to_string(), debug.generation))
}

fn selected_takeover_online_ready(s: &State) -> bool {
    let Some(id) = s.host_selected.as_deref() else {
        return false;
    };
    s.host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())
        .filter(|session| session.state == "open")
        .and_then(|session| session.debug.as_ref())
        .is_some_and(|debug| {
            debug.generation > 0
                && debug.takeover_active()
                && debug.link_state != "offline"
                && !debug.effectively_stale()
        })
}

/// 切换当前选中接管目标的断点长度草稿（2B/4B），按目标隔离。
pub(crate) fn debug_toggle_bp_length(s: &mut State) {
    if let Some(key) = selected_takeover_key(s) {
        s.debug_takeover.toggle_bp_length_for(&key);
        s.mark_dirty(region::LOG | region::OBSERVE);
    }
}

/// 接管期设置临时断点（`breakpoint_temp_set`）：先做本地十六进制地址校验，不合法不发请求。
pub(crate) fn debug_request_temp_breakpoint(s: &mut State) -> bool {
    if s.debug_pending.is_some() || !selected_takeover_online_ready(s) {
        return false;
    }
    let Some(id) = s.host_selected.clone() else { return false };
    let Some(key) = selected_takeover_key(s) else { return false };
    let draft = s.debug_takeover.bp_draft(&key);
    let address = match crate::debug_takeover::normalize_hex_address(&draft.address.text) {
        Ok(addr) => addr,
        Err(reason) => {
            s.debug_error = Some(crate::DebugError {
                session_id: id,
                code: "invalid_argument".to_string(),
                reason: reason.to_string(),
            });
            s.mark_dirty(region::ALL);
            return false;
        }
    };
    let length = if draft.length == 2 { 2 } else { 4 };
    let options = crate::debug_takeover::DebugTakeoverOptions {
        handoff_id: active_takeover_handoff_options(s).handoff_id,
        address: Some(address),
        length: Some(length),
        ..Default::default()
    };
    debug_request_with_options(s, "breakpoint_temp_set", options)
}

/// 接管期指令级单步（`step`）。
pub(crate) fn debug_request_step(s: &mut State) -> bool {
    debug_request(s, "step")
}

/// 接管期运行至断点（`run_to_breakpoint`）：地址留空则沿用已设临时断点；
/// 若填写了地址或超时，先做本地格式校验，不合法不发请求。
pub(crate) fn debug_request_run_to_breakpoint(s: &mut State) -> bool {
    if s.debug_pending.is_some() || !selected_takeover_online_ready(s) {
        return false;
    }
    let Some(id) = s.host_selected.clone() else { return false };
    let Some(key) = selected_takeover_key(s) else { return false };
    let draft = s.debug_takeover.bp_draft(&key);
    let raw_addr = draft.address.text.trim();
    let address = if raw_addr.is_empty() {
        None
    } else {
        match crate::debug_takeover::normalize_hex_address(raw_addr) {
            Ok(addr) => Some(addr),
            Err(reason) => {
                s.debug_error = Some(crate::DebugError {
                    session_id: id,
                    code: "invalid_argument".to_string(),
                    reason: reason.to_string(),
                });
                s.mark_dirty(region::ALL);
                return false;
            }
        }
    };
    let wait_timeout_ms = match crate::debug_takeover::parse_wait_timeout_ms(&draft.wait_timeout_ms.text) {
        Ok(ms) => ms,
        Err(reason) => {
            s.debug_error = Some(crate::DebugError {
                session_id: id,
                code: "invalid_argument".to_string(),
                reason: reason.to_string(),
            });
            s.mark_dirty(region::ALL);
            return false;
        }
    };
    let length = address.as_ref().map(|_| if draft.length == 2 { 2 } else { 4 });
    let options = crate::debug_takeover::DebugTakeoverOptions {
        handoff_id: active_takeover_handoff_options(s).handoff_id,
        address,
        length,
        wait_timeout_ms,
        ..Default::default()
    };
    debug_request_with_options(s, "run_to_breakpoint", options)
}

/// 收起当前选中目标的交接摘要卡片（纯本地 UI 动作，零 Host 请求；其它目标摘要不受影响）。
pub(crate) fn debug_dismiss_handoff(s: &mut State) {
    let Some((session_id, generation)) = selected_debug_generation(s) else {
        return;
    };
    if s.debug_takeover.dismiss_handoff_selected(&session_id, generation) {
        s.mark_dirty(region::LOG | region::OBSERVE);
    }
}

/// 发送一次人工接管动作（带可选扩展参数）：绑定当前 sessionId+generation；
/// Host 读回前不乐观更新任何字段。
pub(crate) fn debug_request_with_options(
    s: &mut State,
    op: &str,
    options: crate::debug_takeover::DebugTakeoverOptions,
) -> bool {
    if s.debug_pending.is_some() {
        return false;
    }
    let Some(id) = s.host_selected.clone() else { return false };
    if crate::update::hardware_update_block_reason(s).is_some() {
        s.debug_error = Some(crate::DebugError {
            session_id: id,
            code: crate::update::UPDATE_IN_PROGRESS_CODE.to_string(),
            reason: crate::update::UPDATE_IN_PROGRESS_MESSAGE.to_string(),
        });
        s.mark_dirty(region::OVERLAY | region::STATUS);
        return false;
    }
    let Some(session) = s
        .host_sessions
        .iter()
        .find(|session| session.id == id && session.is_debug())
        .cloned()
    else {
        return false;
    };
    let Some(debug) = session.debug.as_ref() else { return false };
    if debug.generation == 0 || session.state != "open" {
        return false;
    }
    match op {
        "acquire" => {
            if debug.takeover_active() {
                return false;
            }
        }
        "release" | "halt" | "resume" | "close" | "step" | "breakpoint_temp_set" | "run_to_breakpoint" => {
            if !debug.takeover_active() {
                return false;
            }
        }
        _ => return false,
    }
    if matches!(op, "halt" | "resume" | "step" | "breakpoint_temp_set" | "run_to_breakpoint") {
        if debug.link_state == "offline" || debug.effectively_stale() {
            return false;
        }
    }
    if op == "step" && !(debug.cpu_halted || debug.cpu_state == "halted") {
        return false;
    }
    let project_key = if debug.project_key.trim().is_empty() {
        session.project.clone()
    } else {
        debug.project_key.clone()
    };
    if project_key.trim().is_empty() {
        return false;
    }
    // 新动作在跨窗口/进程范围内唯一；同一次待决动作重试沿用已生成的 request_id，
    // 不会被 Host 旧请求号的幂等缓存冒充成功。
    s.debug_request_seq = s.debug_request_seq.wrapping_add(1);
    let request_id = s.debug_request_seq;
    let pending_key = takeover_key_from_debug(&id, debug);
    let command = HostCommand::DebugTakeover {
        request_id,
        op: op.to_string(),
        project_key,
        session_id: id.clone(),
        generation: debug.generation,
        options,
    };
    let sent = match &s.host_cmd {
        Some(tx) => tx.try_send(command).map_err(|_| "window/busy"),
        None => Err("host/not-ready"),
    };
    match sent {
        Ok(()) => {
            s.debug_pending = Some(crate::DebugPending {
                request_id,
                key: pending_key,
                op: op.to_string(),
            });
            s.debug_error = None;
            s.debug_confirm = None;
            s.mark_dirty(region::ALL);
            true
        }
        Err(code) => {
            s.debug_error = Some(crate::DebugError {
                session_id: id,
                code: code.to_string(),
                reason: String::new(),
            });
            s.debug_confirm = None;
            s.mark_dirty(region::ALL);
            false
        }
    }
}

fn apply_debug_observation(
    s: &mut State,
    observation: host_source::DebugSessionInfo,
    expected_key: &crate::debug_takeover::DebugTakeoverKey,
) -> bool {
    let Some(session) = s
        .host_sessions
        .iter_mut()
        .find(|session| session.id == observation.session_id && session.is_debug())
    else {
        return false;
    };
    // 读回必须与发起动作的精确目标键一致：代次或同代次接管 ID 已变化时不得覆盖新接管。
    if observation.session_id != expected_key.session_id
        || observation.generation != expected_key.generation
    {
        return false;
    }
    let Some(current_debug) = session.debug.as_ref() else {
        return false;
    };
    if takeover_key_from_debug(&observation.session_id, current_debug) != *expected_key {
        return false;
    }
    if let Some(expected_handoff) = expected_key.handoff_id.as_deref() {
        if observation.takeover_active()
            && observation
                .takeover
                .as_ref()
                .and_then(|takeover| takeover.handoff_id.as_deref())
                != Some(expected_handoff)
        {
            return false;
        }
    }
    session.state = observation.state.clone();
    // 生命周期与链路分离：presence 只跟 link.state，open 生命周期不因离线/stale 改写。
    session.presence = match observation.link_state.as_str() {
        "online" => "online".to_string(),
        "offline" => "offline".to_string(),
        _ => "unknown".to_string(),
    };
    session.agent = observation.agent.clone();
    session.debug = Some(observation);
    true
}

/// 清理未确认：会话已离开工作区观测，但主区/侧栏保持该会话的未确认现场，
/// 不显示已断开；切换会话和后续列表刷新都不得清除该快照。
fn mark_debug_cleanup_failure(
    s: &mut State,
    session_id: &str,
    generation: u64,
    code: String,
    reason: String,
) {
    let snapshot = s
        .host_sessions
        .iter()
        .find(|session| session.id == session_id && session.is_debug())
        .map(|session| {
            let debug = session.debug.as_ref();
            (
                session.name.clone(),
                session.project.clone(),
                debug.map(|debug| debug.device_ref.clone()).unwrap_or_else(|| session.path.clone()),
                debug.map(|debug| debug.probe_ref.clone()).unwrap_or_default(),
                debug.map(|debug| debug.agent.clone()).unwrap_or_else(|| session.agent.clone()),
            )
        });
    let (name, project, device_ref, probe_ref, agent) = snapshot.unwrap_or_else(|| {
        (
            session_id.to_string(),
            String::new(),
            String::new(),
            String::new(),
            String::new(),
        )
    });
    s.debug_cleanup_failed = Some(crate::DebugCleanupFailure {
        session_id: session_id.to_string(),
        name,
        project,
        generation,
        device_ref,
        probe_ref,
        agent,
        code,
        reason,
    });
    s.host_sessions.retain(|session| {
        !(session.id == session_id
            && session.is_debug()
            && session.debug.as_ref().is_some_and(|debug| debug.generation == generation))
    });
    if s.host_selected.as_deref() == Some(session_id) {
        s.selected = true;
        s.tab_open = true;
    }
}

fn debug_row_generation(s: &State, session_id: &str) -> Option<u64> {
    s.host_sessions
        .iter()
        .find(|session| session.id == session_id && session.is_debug())
        .and_then(|session| session.debug.as_ref())
        .map(|debug| debug.generation)
}

fn clear_debug_error_for(s: &mut State, session_id: &str) {
    if s.debug_error
        .as_ref()
        .is_some_and(|error| error.session_id == session_id)
    {
        s.debug_error = None;
    }
}

fn clear_debug_cleanup_for(s: &mut State, session_id: &str, generation: u64) {
    if s.debug_cleanup_failed.as_ref().is_some_and(|failure| {
        failure.session_id == session_id && failure.generation == generation
    }) {
        s.debug_cleanup_failed = None;
    }
}

fn clear_debug_confirm_for(s: &mut State, session_id: &str, generation: u64) {
    if s.debug_confirm.as_ref().is_some_and(|confirm| {
        confirm.key.session_id == session_id && confirm.key.generation == generation
    }) {
        s.debug_confirm = None;
    }
}

/// PR-B：处理人工接管动作的 Host 读回；只在 success 后更新观测，不应用乐观状态。
/// 回执必须完整匹配 pending 的请求号、会话、代次与动作；代次已前进时旧回执不得
/// 改写、删除新行或给新行制造错误/清理未确认。
fn apply_debug_takeover_result(
    s: &mut State,
    request_id: u64,
    session_id: String,
    generation: u64,
    op: String,
    outcome: Result<host_source::Json, host_source::RpcFailure>,
) {
    let pending_key = s.debug_pending.as_ref().and_then(|pending| {
        (pending.request_id == request_id
            && pending.key.session_id == session_id
            && pending.key.generation == generation
            && pending.op == op)
            .then(|| pending.key.clone())
    });
    let Some(pending_key) = pending_key else {
        return;
    };
    s.debug_pending = None;
    let selected = s.host_selected.as_deref() == Some(session_id.as_str());
    let row_generation = debug_row_generation(s, &session_id);
    let row_matches = row_generation == Some(generation);
    let row_key = row_takeover_key_for(s, &session_id, generation);
    let exact_row_target = row_key.as_ref() == Some(&pending_key);
    let close_row_gone = op == "close" && row_generation.is_none();
    let release_expected_inactive = if op == "release" && pending_key.handoff_id.is_some() {
        s.host_sessions
            .iter()
            .find(|session| session.id == session_id && session.is_debug())
            .and_then(|session| session.debug.as_ref())
            .is_some_and(|debug| {
                debug.generation == generation
                    && debug.state == "open"
                    && !debug.takeover_active()
            })
    } else {
        false
    };
    // 同一会话/代次内接管 ID 已切换（或代次已推进）：旧 pending 的迟到回执整体作废，
    // 不得覆盖、写回或清理当前接管的行状态、草稿、台账与交接摘要。
    // release 列表先到属于本次交还的预期状态变化：仍按原请求和 h1 精确收取摘要，不回写旧观测。
    if !exact_row_target && !close_row_gone && !release_expected_inactive {
        return;
    }
    match outcome {
        Ok(value) => {
            if op == "close" {
                let final_state_unknown = value
                    .get("finalStateUnknown")
                    .and_then(host_source::Json::as_bool)
                    .unwrap_or(false);
                if final_state_unknown {
                    // close 响应 ok=true 但 finalStateUnknown=true（如恢复未核验）同样不得宣称已断开：
                    // 如实保留「清理未确认」现场与结构化码/原因，不自动恢复/重试。
                    let register_cleanup_failed = value
                        .get("cleanup")
                        .and_then(|cleanup| cleanup.get("debugRegisterCleanup"))
                        .and_then(|cleanup| cleanup.get("ok"))
                        .and_then(host_source::Json::as_bool)
                        == Some(false);
                    let reason = if register_cleanup_failed {
                        "debug-register-cleanup-failed".to_string()
                    } else {
                        value
                            .get("finalCores")
                            .and_then(host_source::Json::as_array)
                            .and_then(|cores| cores.first())
                            .and_then(|core| core.get("reason"))
                            .and_then(host_source::Json::as_str)
                            .filter(|reason| !reason.is_empty())
                            .map(str::to_string)
                            .or_else(|| {
                                value
                                    .get("cleanup")
                                    .and_then(|cleanup| cleanup.get("manualPause"))
                                    .and_then(host_source::Json::as_str)
                                    .filter(|value| *value == "resume_failed")
                                    .map(str::to_string)
                            })
                            .unwrap_or_else(|| "final-state-unknown".to_string())
                    };
                    mark_debug_cleanup_failure(
                        s,
                        &session_id,
                        generation,
                        "state_unknown".to_string(),
                        reason.clone(),
                    );
                    s.debug_takeover.clear_session_state_for_key(&pending_key);
                    s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                    s.debug_takeover.clear_handoff_for_key(&pending_key);
                    if selected {
                        s.debug_error = Some(crate::DebugError {
                            session_id: session_id.clone(),
                            code: "state_unknown".to_string(),
                            reason,
                        });
                    }
                    clear_debug_confirm_for(s, &session_id, generation);
                    s.mark_dirty(region::ALL);
                    return;
                }
                // 关闭成功：只移除与本次回执精确目标一致的调试行。
                if row_matches {
                    clear_debug_error_for(s, &session_id);
                    s.debug_takeover.clear_session_state_for_key(&pending_key);
                    s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                    s.debug_takeover.clear_handoff_for_key(&pending_key);
                    s.host_sessions.retain(|session| {
                        !(session.id == session_id
                            && session.is_debug()
                            && session
                                .debug
                                .as_ref()
                                .is_some_and(|debug| debug.generation == generation))
                    });
                    clear_debug_cleanup_for(s, &session_id, generation);
                    if selected {
                        let next = s
                            .host_sessions
                            .iter()
                            .find(|session| session.active && !session.is_debug())
                            .or_else(|| s.host_sessions.iter().find(|session| !session.is_debug()))
                            .map(|session| session.id.clone());
                        s.host_selected = None;
                        s.selected = false;
                        s.tab_open = false;
                        if let Some(next) = next {
                            select_host_session(s, &next);
                        } else {
                            clear_host_log(s);
                        }
                    }
                } else if row_generation.is_none() && selected {
                    // 行已在列表刷新中消失：仍按成功回执收尾，不把选中留在已不存在的会话上。
                    s.debug_takeover.clear_session_state_for_key(&pending_key);
                    s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                    s.debug_takeover.clear_handoff_for_key(&pending_key);
                    let next = s
                        .host_sessions
                        .iter()
                        .find(|session| session.active && !session.is_debug())
                        .or_else(|| s.host_sessions.iter().find(|session| !session.is_debug()))
                        .map(|session| session.id.clone());
                    s.host_selected = None;
                    s.selected = false;
                    s.tab_open = false;
                    if let Some(next) = next {
                        select_host_session(s, &next);
                    } else {
                        clear_host_log(s);
                    }
                }
                clear_debug_confirm_for(s, &session_id, generation);
            } else if row_matches {
                let mut observation_rejected = false;
                let parsed_observation = if exact_row_target {
                    host_source::parse_debug_observation(&value)
                } else {
                    None
                };
                if let Some(mut observation) = parsed_observation {
                    if observation.session_id == session_id && observation.generation == generation {
                        if op == "acquire" {
                            if let Some(takeover) = observation.takeover.as_mut() {
                                let opt = |key: &str| {
                                    value
                                        .get(key)
                                        .and_then(host_source::Json::as_str)
                                        .map(str::trim)
                                        .filter(|text| !text.is_empty())
                                        .map(str::to_string)
                                };
                                if takeover.handoff_id.is_none() {
                                    takeover.handoff_id = opt("handoffId");
                                }
                                if takeover.measurement_point.is_none() {
                                    takeover.measurement_point = value
                                        .get("measurement")
                                        .and_then(|m| m.get("point"))
                                        .and_then(host_source::Json::as_str)
                                        .map(str::trim)
                                        .filter(|text| !text.is_empty())
                                        .map(str::to_string)
                                        .or_else(|| opt("measurementPoint"));
                                }
                                if takeover.measurement_intent.is_none() {
                                    takeover.measurement_intent = value
                                        .get("measurement")
                                        .and_then(|m| m.get("intent"))
                                        .and_then(host_source::Json::as_str)
                                        .map(str::trim)
                                        .filter(|text| !text.is_empty())
                                        .map(str::to_string)
                                        .or_else(|| opt("measurementIntent"));
                                }
                            }
                        }
                        if !apply_debug_observation(s, observation, &pending_key) {
                            observation_rejected = true;
                        }
                    }
                }
                if observation_rejected {
                    clear_debug_confirm_for(s, &session_id, generation);
                    s.mark_dirty(region::ALL);
                    return;
                }
                clear_debug_error_for(s, &session_id);
                match op.as_str() {
                    "acquire" => {
                        let handoff_id = takeover_key_for(s, &session_id, generation)
                            .and_then(|key| key.handoff_id)
                            .or_else(|| {
                                value
                                    .get("handoffId")
                                    .and_then(host_source::Json::as_str)
                                    .map(str::trim)
                                    .filter(|text| !text.is_empty())
                                    .map(str::to_string)
                            });
                        let key = crate::debug_takeover::DebugTakeoverKey::new(
                            session_id.clone(),
                            generation,
                            handoff_id,
                        );
                        s.debug_takeover.clear_handoff_for_key(&pending_key);
                        s.debug_takeover.clear_session_state_for_key(&pending_key);
                        s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                        s.debug_takeover.ensure_ledger(&key);
                    }
                    "release" => {
                        s.debug_takeover.clear_session_state_for_key(&pending_key);
                        s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                        if let Some(handoff) = crate::debug_takeover::parse_handoff_summary(&value) {
                            let matches_pending_handoff = pending_key
                                .handoff_id
                                .as_deref()
                                .is_none_or(|expected| handoff.handoff_id == expected);
                            if handoff.matches(&session_id, generation) && matches_pending_handoff {
                                s.debug_takeover.put_handoff(handoff);
                            }
                        }
                    }
                    "breakpoint_temp_set" | "step" | "run_to_breakpoint" => {
                        let (action_result, bp_item) =
                            crate::debug_takeover::parse_action_result(&op, &value);
                        if action_result.is_some() || bp_item.is_some() {
                            let state = s.debug_takeover.ensure_ledger(&pending_key);
                            if let Some(item) = bp_item {
                                state.upsert_temp_breakpoint(item);
                            }
                            if let Some(res) = action_result {
                                if let Some(count) = res.temporary_count {
                                    state.temporary_count = count;
                                }
                                if let Some(orig) = res.original_count {
                                    state.original_count = Some(orig);
                                }
                                state.last_action = Some(res);
                            }
                        }
                    }
                    _ => {}
                }
                clear_debug_confirm_for(s, &session_id, generation);
            } else {
                // 行已消失：不改写当前行，仅清确认（若仍属于同一绑定）。
                clear_debug_confirm_for(s, &session_id, generation);
            }
        }
        Err(failure) => {
            let code = failure.code;
            let reason = failure.reason;
            if op == "close" && code == "state_unknown" {
                mark_debug_cleanup_failure(
                    s,
                    &session_id,
                    generation,
                    code.clone(),
                    reason.clone(),
                );
                s.debug_takeover.clear_session_state_for_key(&pending_key);
                s.debug_takeover.clear_bp_draft_for_key(&pending_key);
                s.debug_takeover.clear_handoff_for_key(&pending_key);
                if selected {
                    s.debug_error = Some(crate::DebugError { session_id: session_id.clone(), code, reason });
                }
                clear_debug_confirm_for(s, &session_id, generation);
                s.mark_dirty(region::ALL);
                return;
            }
            if row_matches || row_generation.is_none() {
                if row_generation.is_none() || selected {
                    clear_debug_error_for(s, &session_id);
                }
                if selected {
                    s.debug_error = Some(crate::DebugError { session_id: session_id.clone(), code, reason });
                }
                clear_debug_confirm_for(s, &session_id, generation);
            } else {
                // 目标已变化：不得把错误挂到新接管行上。
                clear_debug_confirm_for(s, &session_id, generation);
            }
        }
    }
    s.mark_dirty(region::ALL);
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

fn apply_sessions(s: &mut State, mut list: Vec<SessionInfo>) {
    s.host_sessions_loaded = true;
    s.host_sessions_updated_at = Some(s.now);
    let previous = s.host_selected.clone();
    let previous_cleanup = s.debug_cleanup_failed.clone();
    // 断开请求在途时，session.closed 事件可能先于 /rpc 结果到达：暂时保留该待断开
    // 调试行（即使已切到其它会话），待 Host 读回成功/清理未确认后再移出。
    let closing_pending = s
        .debug_pending
        .as_ref()
        .filter(|pending| pending.op == "close")
        .cloned();
    let pending_close_session = closing_pending.as_ref().and_then(|pending| {
        s.host_sessions
            .iter()
            .find(|session| session.id == pending.key.session_id && session.is_debug())
            .filter(|session| {
                session.debug.as_ref().is_some_and(|debug| {
                    debug.generation == pending.key.generation
                        && takeover_key_from_debug(&session.id, debug) == pending.key
                })
            })
            .cloned()
    });
    s.host_optimistic
        .retain(|o| !list.iter().any(|session| session.name == o.name || session.path == o.name));
    if let (Some(pending), Some(previous_session)) = (closing_pending.as_ref(), pending_close_session.as_ref()) {
        if !list.iter().any(|session| session.id == pending.key.session_id) {
            list.push(previous_session.clone());
        }
    }
    s.host_sessions = list;
    // pending 必须绑定当前观测的完整隔离键（sessionId + generation + 接管 ID）：
    // 代次推进、同代次 handoff 变化或行消失时立即作废旧在途动作，迟到的旧回执不得再改新行。
    // release 的预期状态变化（同代次 open 且无接管）保留 pending，以便列表先到时仍按 h1 精确收取摘要。
    if let Some(pending) = s.debug_pending.clone() {
        let still_current = s
            .host_sessions
            .iter()
            .find(|session| session.id == pending.key.session_id && session.is_debug())
            .is_some_and(|session| {
                session.debug.as_ref().is_some_and(|debug| {
                    let row_key = takeover_key_from_debug(&session.id, debug);
                    let exact = row_key == pending.key;
                    let release_expected_inactive = pending.op == "release"
                        && pending.key.handoff_id.is_some()
                        && debug.generation == pending.key.generation
                        && debug.state == "open"
                        && !debug.takeover_active()
                        && row_key.handoff_id.is_none();
                    debug.generation == pending.key.generation
                        && (exact || release_expected_inactive)
                        && (pending.op == "close" || debug.state == "open")
                })
            });
        if !still_current {
            s.debug_pending = None;
        }
    }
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
    // debug 会话留在 host_sessions 供工作区树与主区选中观测；不进 tab/buffer/日志订阅。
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
    let observe_ids: Vec<String> = s.host_sessions.iter().map(|session| session.id.clone()).collect();
    s.observe_reading.retain(|id, _| observe_ids.contains(id));
    s.host_action_error = None;

    let debug_selected_present = previous.as_deref().is_some_and(|id| {
        s.host_sessions
            .iter()
            .any(|session| session.id == id && session.is_debug())
    });
    let cleanup_selected = previous_cleanup
        .as_ref()
        .is_some_and(|failure| Some(failure.session_id.as_str()) == previous.as_deref());
    // 二次确认必须始终绑定当前观测的完整目标键（会话 + 代次 + 接管 ID）；
    // 代次变化、同代次接管 ID 换轮、会话关闭或移除立即失效。
    if let Some(confirm) = s.debug_confirm.clone() {
        let valid = s
            .host_sessions
            .iter()
            .find(|session| session.id == confirm.key.session_id && session.is_debug())
            .and_then(|session| session.debug.as_ref())
            .is_some_and(|debug| {
                debug.generation == confirm.key.generation
                    && debug.state == "open"
                    && takeover_key_from_debug(&confirm.key.session_id, debug) == confirm.key
            });
        if !valid {
            s.debug_confirm = None;
        }
    }
    // 接管期断点草稿、操作台账与交接摘要严格绑定 (sessionId, generation, 接管 ID)：
    // 代次推进或会话移除立即作废，同代次刷新保留，且只清理当前行精确键、不波及其它轮次。
    let debug_rows: Vec<(String, u64, bool, crate::debug_takeover::DebugTakeoverKey)> = s
        .host_sessions
        .iter()
        .filter(|session| session.is_debug())
        .filter_map(|session| {
            session.debug.as_ref().map(|debug| {
                (
                    session.id.clone(),
                    debug.generation,
                    debug.takeover_active(),
                    takeover_key_from_debug(&session.id, debug),
                )
            })
        })
        .collect();
    for (session_id, generation, takeover_active, row_key) in &debug_rows {
        s.debug_takeover
            .invalidate_mismatched_generation(session_id, *generation);
        if !takeover_active {
            s.debug_takeover.clear_session_state_for_key(row_key);
            s.debug_takeover.clear_bp_draft_for_key(row_key);
        }
    }
    let present_debug_ids: Vec<String> = s
        .host_sessions
        .iter()
        .filter(|session| session.is_debug())
        .map(|session| session.id.clone())
        .collect();
    s.debug_takeover
        .retain_sessions(|id| present_debug_ids.iter().any(|present| present == id));
    if !debug_selected_present {
        if let Some(error) = s.debug_error.clone() {
            let keep = cleanup_selected
                || s
                    .host_sessions
                    .iter()
                    .any(|session| session.id == error.session_id && session.is_debug());
            if !keep {
                s.debug_error = None;
            }
        }
    }
    // 清理未确认快照是用户切换/列表刷新后仍须保留的本地现场，不随选中或行消失清除。

    if debug_selected_present || cleanup_selected {
        // 保持调试会话选中（观测/接管不受 sessions 列表刷新影响；关窗/切换不自动释放）。
        s.selected = true;
        s.tab_open = true;
    } else {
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
    }
    normalize_split(s);
    crate::flash::sync(s);
    crate::persistent::sync_selected(s, false);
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
        crate::persistent::note_log_state(s, session_id, &status);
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
        crate::persistent::note_log_state(s, session_id, &status);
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
        // LogReset 先做一次原子替换（清空旧实时缓冲并灌入快照）。
        crate::persistent::on_log_reset(s, session_id, &lines);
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
        crate::persistent::on_log_reset(s, session_id, &lines);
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
        // 后台与选中会话都计入持久实时记录；写入后切回即可看到。
        crate::persistent::note_live_lines(s, session_id, &lines);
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
        crate::persistent::note_live_lines(s, session_id, &lines);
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
                s.host_sessions_updated_at = None;
            }
            s.host_running = running;
            s.host_version = version.clone();
            crate::persistent::on_host_status(s, running);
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
        HostEvent::DebugTakeover { request_id, session_id, generation, op, outcome } => {
            apply_debug_takeover_result(s, request_id, session_id, generation, op, outcome);
        }
        HostEvent::BenchLive(ev) => {
            s.bench.apply_live_event(ev);
            s.mark_dirty(region::SIDEBAR | region::OBSERVE | region::STATUS);
        }
        HostEvent::LogicLive(ev) => {
            let is_opened_ok =
                matches!(ev.result, crate::logic_live::LogicLiveResult::Opened(Ok(_)));
            let is_samples_ok =
                matches!(ev.result, crate::logic_live::LogicLiveResult::Samples(Ok(_)));
            let is_closed_ok =
                matches!(ev.result, crate::logic_live::LogicLiveResult::Closed(Ok(_)));
            // 严格先过状态机（request_id / project_key / session_id / STOP 屏障）：
            // 被拒绝的过期或跨项目事件绝不得修改 s.logic_analyzer！
            if s.logic_live.apply_event(ev) {
                if is_samples_ok {
                    if let Some(cap) = s.logic_live.latest_capture.clone() {
                        s.logic_analyzer = Some(
                            crate::logic_analyzer::LogicAnalyzerState::from_live_capture(cap),
                        );
                    }
                } else if is_closed_ok || is_opened_ok || s.logic_live.latest_capture.is_none() {
                    // 打开新会话或关闭会话时必须清掉旧波形，避免跨会话/跨项目残留。
                    s.logic_analyzer = None;
                }
            }
            s.mark_dirty(region::OBSERVE | region::STATUS | region::TERMINAL | region::SIDEBAR);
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
        HostEvent::PersistentRounds { request_id, dev_session_id, offset, cursor, outcome } => {
            crate::persistent::apply_rounds_result(
                s, request_id, &dev_session_id, offset, cursor, outcome,
            );
        }
        HostEvent::PersistentTimeline {
            request_id,
            dev_session_id,
            round_id,
            event_offset,
            offset_bytes,
            outcome,
        } => {
            crate::persistent::apply_timeline_result(
                s,
                request_id,
                &dev_session_id,
                &round_id,
                event_offset,
                offset_bytes,
                outcome,
            );
        }
        HostEvent::PrivateProject { key, generation } => {
            if generation != 0 && generation == crate::private_shell::generation()
                && crate::private_shell::selected().as_deref() == Some(&key) {
                s.bench.set_active_project(&key);
                s.set_logic_project(&key);
                s.mark_dirty(region::SIDEBAR | region::STATUS | region::TOPBAR | region::OVERLAY);
            }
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
            s.host_sessions_updated_at = None;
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
            s.host_sessions_updated_at = None;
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
            project_key: String::new(),
            object_key: String::new(),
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
            close_reason: String::new(),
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
            direction: String::new(),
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
            cpu_stale: false,
            link_state: "online".to_string(),
            occupancy: "busy".to_string(),
            agent: "agent-alpha".to_string(),
            stale: false,
            takeover: None,
        });
        apply_sessions(&mut s, vec![session("s1"), debug_row]);
        assert_eq!(s.host_sessions.len(), 2, "只读观测行留在工作区列表投影中");
        assert!(s.host_sessions.iter().any(|item| item.id == "dbg-1" && item.is_debug()));
        assert_eq!(s.host_tabs, vec!["s1".to_string()], "debug 观测行不得进入 tab");
        assert_eq!(s.host_selected.as_deref(), Some("s1"), "有普通会话时默认仍是普通会话");
        assert_eq!(s.host_buffers.contains_key("dbg-1"), false, "debug 观测行不得建日志 buffer");
        assert!(select_host_session(&mut s, "dbg-1"), "debug 行可被选中观测");
        assert_eq!(s.host_selected.as_deref(), Some("dbg-1"));
        assert_eq!(s.host_tabs, vec!["s1".to_string()], "选中 debug 仍不得进入 tab");
        assert!(!s.host_buffers.contains_key("dbg-1"), "选中 debug 不得建日志 buffer");
        let (tx, rx) = sync_channel(4);
        s.host_cmd = Some(tx);
        assert!(activate_host_session(&mut s, "dbg-1"));
        assert!(rx.try_recv().is_err(), "选中/激活调试会话不得向 Host 发 sessions.activate");
        assert_eq!(s.host_selected.as_deref(), Some("dbg-1"));

        apply_sessions(&mut s, vec![session("s1")]);
        assert!(!s.host_sessions.iter().any(|item| item.is_debug()), "关闭后观测行随列表消失");
    }

    fn debug_session_row(generation: u64, link: &str, cpu: &str, halted: bool, stale: bool, takeover: Option<(u64, &str)>) -> SessionInfo {
        let mut row = session("dbg-1");
        row.name = "dbg-1".to_string();
        row.path = "esp32s3:AA".to_string();
        row.session_type = "debug".to_string();
        row.state = "open".to_string();
        row.presence = if link == "offline" { "offline".to_string() } else { "online".to_string() };
        row.opened_by = "agent".to_string();
        row.agent = "agent-alpha".to_string();
        let takeover_info = takeover.map(|(generation_id, actor)| host_source::DebugTakeoverInfo {
            active: true,
            actor: actor.to_string(),
            kind: "shell".to_string(),
            session_id: "dbg-1".to_string(),
            generation: generation_id,
            handoff_id: None,
            measurement_point: None,
            measurement_intent: None,
            acquired_at: 10.0,
            accepted_operations: host_source::AcceptedOperationsInfo::default(),
        });
        row.debug = Some(host_source::DebugSessionInfo {
            session_id: "dbg-1".to_string(),
            project_key: "demo".to_string(),
            device_ref: "esp32s3:AA".to_string(),
            probe_ref: "usb-jtag:AA".to_string(),
            state: "open".to_string(),
            generation,
            cpu_state: cpu.to_string(),
            cpu_halted: halted,
            cpu_source: "openocd".to_string(),
            cpu_stale: stale,
            link_state: link.to_string(),
            occupancy: "busy".to_string(),
            agent: "agent-alpha".to_string(),
            stale,
            takeover: takeover_info,
        });
        row
    }

    fn debug_handoff_row(
        generation: u64,
        handoff_id: Option<&str>,
        cpu: &str,
        halted: bool,
    ) -> SessionInfo {
        let mut row = debug_session_row(
            generation,
            "online",
            cpu,
            halted,
            false,
            Some((generation, "human")),
        );
        if let Some(takeover) = row
            .debug
            .as_mut()
            .and_then(|debug| debug.takeover.as_mut())
        {
            takeover.handoff_id = handoff_id.map(str::to_string);
        }
        row
    }

    fn takeover_observation_json(
        generation: u64,
        cpu: &str,
        halted: bool,
        handoff_id: Option<&str>,
    ) -> String {
        let takeover = match handoff_id {
            Some(handoff_id) => format!(
                "{{\"active\":true,\"actor\":\"human\",\"kind\":\"shell\",\"sessionId\":\"dbg-1\",\"generation\":{generation},\"handoffId\":\"{handoff_id}\",\"acquiredAt\":10}}"
            ),
            None => "null".to_string(),
        };
        format!(
            "{{\"sessionId\":\"dbg-1\",\"projectKey\":\"demo\",\"deviceRef\":\"esp32s3:AA\",\"probeRef\":\"usb-jtag:AA\",\"state\":\"open\",\"generation\":{generation},\"cpu\":{{\"state\":\"{cpu}\",\"halted\":{halted},\"source\":\"openocd\",\"stale\":false}},\"cpuHalted\":{halted},\"link\":{{\"state\":\"online\"}},\"stale\":false,\"occupancy\":\"busy\",\"agent\":\"agent-alpha\",\"takeover\":{takeover}}}"
        )
    }

    fn handoff_summary_json(
        session_id: &str,
        generation: u64,
        handoff_id: &str,
        stop_id: &str,
    ) -> host_source::Json {
        host_source::parse_json(&format!(
            r#"{{"action":"release","handoffId":"{handoff_id}","handoff":{{"handoffId":"{handoff_id}","sessionId":"{session_id}","generation":{generation},"stopId":"{stop_id}","cpu":{{"state":"halted","halted":true}},"measurement":{{"point":"P","intent":"I"}},"breakpointDiff":{{"counts":{{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}}}}}}"#
        ))
        .expect("handoff summary json")
    }

    fn release_result_json(handoff_id: &str, stop_id: &str) -> host_source::Json {
        let observation = takeover_observation_json(2, "halted", true, None);
        host_source::parse_json(&format!(
            r#"{{"action":"release","takeoverActive":false,"handoffId":"{handoff_id}","handoff":{{"handoffId":"{handoff_id}","sessionId":"dbg-1","generation":2,"stopId":"{stop_id}","cpu":{{"state":"halted","halted":true}},"measurement":{{"point":"P","intent":"I"}},"breakpointDiff":{{"counts":{{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}}}},"observation":{observation}}}"#
        ))
        .expect("release result json")
    }

    fn seed_takeover_local_state(
        s: &mut State,
        key: &crate::debug_takeover::DebugTakeoverKey,
        handoff_id: &str,
        tag: &str,
    ) {
        {
            let draft = s.debug_takeover.bp_draft_mut(key);
            draft.address = TextEdit::new("0x4000BEEF");
            draft.length = 2;
            draft.wait_timeout_ms = TextEdit::new("777");
        }
        let step_json = host_source::parse_json(&format!(
            r#"{{"action":"step","beforePc":"0x40001000","afterPc":"0x40001004","pc":"0x40001004","stopId":"stop-{tag}","stopReason":"step","temporaryBreakpoints":1}}"#
        ))
        .expect("seed step json");
        let (action, _) = crate::debug_takeover::parse_action_result("step", &step_json);
        let bp_json = host_source::parse_json(&format!(
            r#"{{"action":"breakpoint_temp_set","handle":"tbp-{tag}","address":"0x4000beef","length":2,"temporary":true,"alreadySet":false,"temporaryBreakpoints":1,"originalBreakpoints":3}}"#
        ))
        .expect("seed bp json");
        let (_, bp) = crate::debug_takeover::parse_action_result("breakpoint_temp_set", &bp_json);
        {
            let state = s.debug_takeover.ensure_ledger(key);
            if let Some(item) = bp {
                state.upsert_temp_breakpoint(item);
            }
            if let Some(res) = action {
                state.original_count = Some(3);
                state.last_action = Some(res);
            }
        }
        let summary = crate::debug_takeover::parse_handoff_summary(&handoff_summary_json(
            "dbg-1",
            2,
            handoff_id,
            &format!("stop-{tag}"),
        ))
        .expect("seed handoff summary");
        s.debug_takeover.put_handoff(summary);
    }

    fn assert_takeover_local_state(
        s: &State,
        key: &crate::debug_takeover::DebugTakeoverKey,
        handoff_id: &str,
        tag: &str,
    ) {
        let draft = s.debug_takeover.bp_draft(key);
        assert_eq!(draft.address.text, "0x4000BEEF", "草稿地址被覆盖");
        assert_eq!(draft.length, 2, "草稿长度被覆盖");
        assert_eq!(draft.wait_timeout_ms.text, "777", "草稿超时被覆盖");
        let expected_stop = format!("stop-{tag}");
        let expected_bp = format!("tbp-{tag}");
        let ledger = s.debug_takeover.ledger_for(key).expect("台账保留");
        assert_eq!(
            ledger
                .last_action
                .as_ref()
                .and_then(|action| action.stop_id.as_deref()),
            Some(expected_stop.as_str()),
            "台账最近动作被覆盖"
        );
        assert!(
            ledger.temp_breakpoints.iter().any(|bp| bp.handle == expected_bp),
            "台账临时断点被覆盖"
        );
        assert_eq!(ledger.original_count, Some(3));
        let (slot_key, slot) = s
            .debug_takeover
            .handoff_slot("dbg-1", 2)
            .expect("交接摘要保留");
        assert_eq!(slot_key, key, "交接摘要键被覆盖");
        assert_eq!(slot.summary.handoff_id, handoff_id, "交接摘要接管 ID 被覆盖");
        assert_eq!(
            slot.summary.stop_id.as_deref(),
            Some(expected_stop.as_str()),
            "交接摘要 stopId 被覆盖"
        );
    }

    fn rotated_h1_fixture() -> (
        State,
        std::sync::mpsc::Receiver<HostCommand>,
        crate::debug_takeover::DebugTakeoverKey,
        crate::debug_takeover::DebugTakeoverKey,
    ) {
        let mut s = host_state();
        apply_sessions(
            &mut s,
            vec![
                session("s1"),
                debug_handoff_row(2, Some("handoff-h1"), "halted", true),
            ],
        );
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(16);
        s.host_cmd = Some(tx);
        let h1 = crate::debug_takeover::DebugTakeoverKey::new(
            "dbg-1",
            2,
            Some("handoff-h1".to_string()),
        );
        let h2 = crate::debug_takeover::DebugTakeoverKey::new(
            "dbg-1",
            2,
            Some("handoff-h2".to_string()),
        );
        (s, rx, h1, h2)
    }

    fn rotate_to_h2(s: &mut State) {
        apply_sessions(
            s,
            vec![
                session("s1"),
                debug_handoff_row(2, Some("handoff-h2"), "running", false),
            ],
        );
    }

    fn takeover_observation(generation: u64, cpu: &str, halted: bool, takeover_active: bool) -> host_source::Json {
        let takeover = if takeover_active {
            format!("{{\"active\":true,\"actor\":\"human\",\"kind\":\"shell\",\"sessionId\":\"dbg-1\",\"generation\":{generation},\"acquiredAt\":10}}")
        } else {
            "null".to_string()
        };
        host_source::parse_json(&format!(
            "{{\"observation\":{{\"sessionId\":\"dbg-1\",\"projectKey\":\"demo\",\"deviceRef\":\"esp32s3:AA\",\"probeRef\":\"usb-jtag:AA\",\"state\":\"open\",\"generation\":{generation},\"cpu\":{{\"state\":\"{cpu}\",\"halted\":{halted},\"source\":\"openocd\",\"stale\":false}},\"cpuHalted\":{halted},\"link\":{{\"state\":\"online\"}},\"stale\":false,\"occupancy\":\"busy\",\"agent\":\"agent-alpha\",\"takeover\":{takeover}}}}}"
        )).expect("observation json")
    }

    fn cleanup_failure_failure() -> host_source::RpcFailure {
        host_source::RpcFailure {
            code: "state_unknown".to_string(),
            message: "调试寄存器清理未完成核验".to_string(),
            reason: "debug-register-cleanup-failed".to_string(),
            status: Some(200),
            transport: false,
        }
    }

    fn recv_debug_takeover(
        rx: &std::sync::mpsc::Receiver<HostCommand>,
        op: &str,
        session_id: &str,
        generation: u64,
    ) -> u64 {
        recv_debug_takeover_with_options(rx, op, session_id, generation).0
    }

    fn recv_debug_takeover_with_options(
        rx: &std::sync::mpsc::Receiver<HostCommand>,
        op: &str,
        session_id: &str,
        generation: u64,
    ) -> (u64, crate::debug_takeover::DebugTakeoverOptions) {
        match rx.try_recv().expect("debug takeover command") {
            HostCommand::DebugTakeover {
                request_id,
                op: got_op,
                project_key,
                session_id: got_session,
                generation: got_generation,
                options,
            } => {
                assert_eq!(got_op, op, "op");
                assert_eq!(project_key, "demo", "project");
                assert_eq!(got_session, session_id, "session");
                assert_eq!(got_generation, generation, "generation");
                (request_id, options)
            }
            other => panic!("expected DebugTakeover, got {other:?}"),
        }
    }

    #[test]
    fn debug_takeover_confirm_request_response_never_optimistic_and_cleanup_snapshot() {
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, None)]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);

        assert!(!debug_request(&mut s, "halt"), "未接管不能暂停 CPU");
        assert!(rx.try_recv().is_err());
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Takeover);
        assert!(rx.try_recv().is_err(), "打开确认框不得发请求");
        assert_eq!(s.debug_confirm.as_ref().map(|c| c.kind), Some(crate::DebugConfirmKind::Takeover));
        debug_confirm_cancel(&mut s);
        assert!(s.debug_confirm.is_none());
        assert!(rx.try_recv().is_err());

        debug_confirm_open(&mut s, crate::DebugConfirmKind::Takeover);
        debug_confirm_accept(&mut s);
        let acquire_request = recv_debug_takeover(&rx, "acquire", "dbg-1", 2);
        let pending = s.debug_pending.clone().expect("pending");
        assert_eq!(pending.request_id, acquire_request);
        assert_eq!(pending.op, "acquire");
        assert_eq!(pending.key.generation, 2);
        let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap();
        assert!(!row.debug.as_ref().unwrap().takeover_active(), "Host 读回前不得乐观显示已接管");
        assert_eq!(row.debug.as_ref().unwrap().cpu_state, "halted");
        assert!(!debug_request(&mut s, "acquire"), "在途期间不重复发请求");

        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: acquire_request,
            session_id: "dbg-1".to_string(),
            generation: 2,
            op: "acquire".to_string(),
            outcome: Ok(takeover_observation(2, "halted", true, true)),
        });
        assert!(s.debug_pending.is_none());
        let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap();
        assert!(row.debug.as_ref().unwrap().takeover_active(), "读回后显示已接管");
        assert_eq!(row.debug.as_ref().unwrap().agent, "agent-alpha", "接管不替换原持有 Agent");
        assert_eq!(row.debug.as_ref().unwrap().cpu_state, "halted");

        // 切换到普通会话/再切回：不自动交还、不自动恢复 CPU、不自动断开。
        assert!(select_host_session(&mut s, "s1"));
        assert!(rx.try_recv().is_err(), "切换会话不得发 release/close/halt/resume");
        assert!(s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap().debug.as_ref().unwrap().takeover_active());
        assert!(select_host_session(&mut s, "dbg-1"));
        assert!(rx.try_recv().is_err());

        // 断开确认 → close 请求：在途时即便 sessions 列表先移除调试行也保留当前选中与现场。
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        assert_eq!(s.debug_confirm.as_ref().map(|c| c.kind), Some(crate::DebugConfirmKind::Disconnect));
        debug_confirm_accept(&mut s);
        let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);
        assert_ne!(close_request, acquire_request, "新动作必须使用新 requestId");
        assert_eq!(s.debug_pending.as_ref().map(|p| p.op.as_str()), Some("close"));
        apply_sessions(&mut s, vec![session("s1")]);
        assert_eq!(s.host_selected.as_deref(), Some("dbg-1"), "close 在途时列表刷新不得错误切走");
        assert!(s.host_sessions.iter().any(|item| item.id == "dbg-1"), "close 结果前保留调试行");
        assert!(rx.try_recv().is_err(), "列表刷新不自动重试或恢复");

        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: close_request,
            session_id: "dbg-1".to_string(),
            generation: 2,
            op: "close".to_string(),
            outcome: Err(cleanup_failure_failure()),
        });
        assert!(s.debug_pending.is_none());
        assert!(!s.host_sessions.iter().any(|item| item.is_debug()), "清理未确认后会话离开列表");
        let failure = s.debug_cleanup_failed.as_ref().expect("cleanup snapshot");
        assert_eq!(failure.session_id, "dbg-1");
        assert_eq!(failure.device_ref, "esp32s3:AA");
        assert_eq!(failure.probe_ref, "usb-jtag:AA");
        assert_eq!(failure.code, "state_unknown");
        assert_eq!(failure.reason, "debug-register-cleanup-failed");
        assert_eq!(s.host_selected.as_deref(), Some("dbg-1"), "保持清理未确认现场");
        assert!(s.selected && s.tab_open);
        assert_eq!(
            s.debug_error.as_ref().map(|e| (e.code.as_str(), e.reason.as_str())),
            Some(("state_unknown", "debug-register-cleanup-failed"))
        );
        apply_sessions(&mut s, vec![session("s1")]);
        assert!(s.debug_cleanup_failed.is_some(), "后续列表刷新不得吞掉清理未确认");
        assert!(rx.try_recv().is_err(), "清理失败后不得自动重试/恢复/重连");
    }

    #[test]
    fn debug_takeover_generation_change_invalidates_confirm_and_stale_errors_keep_observation() {
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);

        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        assert!(s.debug_confirm.is_some());
        // 代次变化：旧确认框作废，旧 takeover 绑定不再生效。
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(3, "online", "halted", true, false, Some((2, "human")))]);
        assert!(s.debug_confirm.is_none(), "代次变化必须使旧确认失效");
        assert!(!s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap().debug.as_ref().unwrap().takeover_active());
        assert!(rx.try_recv().is_err());
        assert!(!debug_request(&mut s, "release"), "新代次未重新接管，旧绑定不可交还");
        assert!(rx.try_recv().is_err());

        // 离线/陈旧：暂停/恢复不发请求；断开与交还仍可用。
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(3, "offline", "unknown", false, true, Some((3, "human")))]);
        assert!(!debug_request(&mut s, "halt"));
        assert!(!debug_request(&mut s, "resume"));
        assert!(rx.try_recv().is_err(), "离线/陈旧时不得发暂停或恢复");
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        assert!(s.debug_confirm.is_some(), "离线/陈旧仍可确认断开");
        debug_confirm_cancel(&mut s);
        assert!(debug_request(&mut s, "release"));
        let release_request = recv_debug_takeover(&rx, "release", "dbg-1", 3);

        // 失败读回只展示 code · reason，不改观测或乐观改状态。
        let before_cpu = s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap().debug.as_ref().unwrap().cpu_state.clone();
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_request,
            session_id: "dbg-1".to_string(),
            generation: 3,
            op: "release".to_string(),
            outcome: Err(host_source::RpcFailure {
                code: "busy".to_string(),
                message: "in-flight".to_string(),
                reason: "session-taken-over".to_string(),
                status: Some(200),
                transport: false,
            }),
        });
        let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap();
        assert!(row.debug.as_ref().unwrap().takeover_active(), "失败不改变已观测代次/接管状态");
        assert_eq!(row.debug.as_ref().unwrap().cpu_state, before_cpu);
        assert_eq!(s.debug_error.as_ref().map(|e| (e.code.as_str(), e.reason.as_str())), Some(("busy", "session-taken-over")));
    }

    #[test]
    fn debug_close_ok_with_final_state_unknown_still_shows_cleanup_unconfirmed() {
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        debug_confirm_accept(&mut s);
        let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);
        let value = host_source::parse_json(
            "{\"action\":\"close\",\"closed\":true,\"finalStateUnknown\":true,\"cleanup\":{\"debugRegisterCleanup\":{\"ok\":true},\"manualPause\":\"left_halted_manual\"},\"finalCores\":[{\"state\":\"unknown\",\"reason\":\"outcome-unknown\"}]}"
        ).expect("close json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: close_request,
            session_id: "dbg-1".to_string(),
            generation: 2,
            op: "close".to_string(),
            outcome: Ok(value),
        });
        assert!(!s.host_sessions.iter().any(|item| item.is_debug()), "行随 Host 观测移除");
        let failure = s.debug_cleanup_failed.as_ref().expect("finalStateUnknown 必须显示清理未确认");
        assert_eq!(failure.code, "state_unknown");
        assert_eq!(failure.reason, "outcome-unknown");
        assert_eq!(s.host_selected.as_deref(), Some("dbg-1"), "不得宣称已断开并切走");
        assert_eq!(
            s.debug_error.as_ref().map(|e| (e.code.as_str(), e.reason.as_str())),
            Some(("state_unknown", "outcome-unknown"))
        );
        assert!(rx.try_recv().is_err(), "不得自动恢复/重试/重连");
    }


    #[test]
    fn debug_old_generation_receipts_never_mutate_new_row() {
        // 第 2 代 acquire 在途 → 列表刷新到同 ID 第 3 代 → 第 2 代成功回执迟到：
        // 不得把第 3 代行覆盖成第 2 代或改成旧接管态。
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "running", false, false, None)]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);
        assert!(debug_request(&mut s, "acquire"));
        let acquire_request = recv_debug_takeover(&rx, "acquire", "dbg-1", 2);
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(3, "online", "running", false, false, None)]);
        assert!(s.debug_pending.is_none(), "列表推进到新代次后旧 pending 立即作废");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: acquire_request,
            session_id: "dbg-1".to_string(),
            generation: 2,
            op: "acquire".to_string(),
            outcome: Ok(takeover_observation(2, "halted", true, true)),
        });
        let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").expect("gen3 row");
        let debug = row.debug.as_ref().unwrap();
        assert_eq!(debug.generation, 3, "旧代次回执不得把新行覆盖回第 2 代");
        assert!(!debug.takeover_active(), "旧代次 takeover 不得应用到新行");
        assert_eq!(debug.cpu_state, "running", "旧代次 CPU 观测不得覆盖新行");
        assert!(s.debug_error.is_none());
        assert!(rx.try_recv().is_err());

        // 请求号、会话、代次、动作必须全部匹配；任一不匹配不得消耗 pending 或改行。
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);
        assert!(debug_request(&mut s, "release"));
        let release_request = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        for (session_id, generation, op) in [("other", 2, "release"), ("dbg-1", 3, "release"), ("dbg-1", 2, "acquire")] {
            apply_host_event(&mut s, HostEvent::DebugTakeover {
                request_id: release_request,
                session_id: session_id.to_string(),
                generation,
                op: op.to_string(),
                outcome: Ok(takeover_observation(2, "running", false, false)),
            });
            assert_eq!(s.debug_pending.as_ref().map(|pending| pending.request_id), Some(release_request), "不匹配回执不得清 pending");
            let debug = s.host_sessions.iter().find(|item| item.id == "dbg-1").unwrap().debug.as_ref().unwrap();
            assert_eq!(debug.generation, 2);
            assert!(debug.takeover_active(), "不匹配回执不得改行");
            assert_eq!(debug.cpu_state, "halted");
        }

        // 旧代次失败回执迟到：不得把错误挂到新代次行上。
        let mut s = host_state();
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(8);
        s.host_cmd = Some(tx);
        assert!(debug_request(&mut s, "release"));
        let release_request = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        apply_sessions(&mut s, vec![session("s1"), debug_session_row(3, "online", "running", false, false, None)]);
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_request,
            session_id: "dbg-1".to_string(),
            generation: 2,
            op: "release".to_string(),
            outcome: Err(host_source::RpcFailure {
                code: "busy".to_string(),
                message: "stale".to_string(),
                reason: "session-taken-over".to_string(),
                status: Some(200),
                transport: false,
            }),
        });
        let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").expect("gen3 row");
        assert_eq!(row.debug.as_ref().unwrap().generation, 3);
        assert_eq!(row.debug.as_ref().unwrap().cpu_state, "running");
        assert!(s.debug_error.is_none(), "旧代次失败不得写到新行");
    }

    #[test]
    fn debug_old_generation_close_results_do_not_remove_or_mark_new_row() {
        for case in 0..3 {
            let mut s = host_state();
            apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
            select_host_session(&mut s, "dbg-1");
            let (tx, rx) = sync_channel(8);
            s.host_cmd = Some(tx);
            debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
            debug_confirm_accept(&mut s);
            let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);
            // 列表刷新到同 ID 第 3 代，旧第 2 代 close 回执随后到达。
            apply_sessions(&mut s, vec![session("s1"), debug_session_row(3, "online", "running", false, false, None)]);
            assert!(s.debug_pending.is_none());
            let outcome = match case {
                0 => Ok(host_source::parse_json("{\"action\":\"close\",\"closed\":true}").expect("clean close")),
                1 => Ok(host_source::parse_json(
                    "{\"action\":\"close\",\"closed\":true,\"finalStateUnknown\":true,\"cleanup\":{\"debugRegisterCleanup\":{\"ok\":true},\"manualPause\":\"left_halted_manual\"},\"finalCores\":[{\"state\":\"unknown\",\"reason\":\"outcome-unknown\"}]}"
                ).expect("final unknown")),
                _ => Err(cleanup_failure_failure()),
            };
            apply_host_event(&mut s, HostEvent::DebugTakeover {
                request_id: close_request,
                session_id: "dbg-1".to_string(),
                generation: 2,
                op: "close".to_string(),
                outcome,
            });
            let row = s.host_sessions.iter().find(|item| item.id == "dbg-1").expect("gen3 row must survive old close");
            assert_eq!(row.debug.as_ref().unwrap().generation, 3, "case={case}");
            assert_eq!(s.host_selected.as_deref(), Some("dbg-1"), "case={case}");
            assert!(s.debug_cleanup_failed.is_none(), "case={case}: 旧 close 不得给新行造清理未确认");
            assert!(s.debug_error.is_none(), "case={case}");
        }
    }

    #[test]
    fn debug_request_ids_are_unique_across_window_restarts() {
        let mut ids = Vec::new();
        for _ in 0..2 {
            let mut s = host_state();
            apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "running", false, false, None)]);
            select_host_session(&mut s, "dbg-1");
            let (tx, rx) = sync_channel(8);
            s.host_cmd = Some(tx);
            assert!(debug_request(&mut s, "acquire"));
            let request_id = recv_debug_takeover(&rx, "acquire", "dbg-1", 2);
            assert_eq!(s.debug_pending.as_ref().map(|pending| pending.request_id), Some(request_id));
            ids.push(request_id);
        }
        assert_ne!(ids[0], ids[1], "两个窗口的同会话/同代次/同动作必须使用不同 requestId");
    }

    #[test]
    fn debug_cleanup_failure_survives_switch_and_refresh_for_error_and_final_state_unknown() {
        for case in 0..2 {
            let mut s = host_state();
            apply_sessions(&mut s, vec![session("s1"), debug_session_row(2, "online", "halted", true, false, Some((2, "human")))]);
            select_host_session(&mut s, "dbg-1");
            let (tx, rx) = sync_channel(8);
            s.host_cmd = Some(tx);
            debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
            debug_confirm_accept(&mut s);
            let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);

            // 断开 A 在途切到 B；A 行在 Host 列表刷新中消失仍保留 pending close 行。
            assert!(select_host_session(&mut s, "s1"));
            apply_sessions(&mut s, vec![session("s1")]);
            assert_eq!(s.host_selected.as_deref(), Some("s1"), "切到 B 后不得被旧请求切回");
            assert!(s.host_sessions.iter().any(|item| item.id == "dbg-1" && item.is_debug()), "close 在途保留 A 行");

            let outcome = if case == 0 {
                Err(cleanup_failure_failure())
            } else {
                Ok(host_source::parse_json(
                    "{\"action\":\"close\",\"closed\":true,\"finalStateUnknown\":true,\"cleanup\":{\"debugRegisterCleanup\":{\"ok\":true},\"manualPause\":\"left_halted_manual\"},\"finalCores\":[{\"state\":\"unknown\",\"reason\":\"outcome-unknown\"}]}"
                ).expect("final unknown"))
            };
            apply_host_event(&mut s, HostEvent::DebugTakeover {
                request_id: close_request,
                session_id: "dbg-1".to_string(),
                generation: 2,
                op: "close".to_string(),
                outcome,
            });
            assert!(s.debug_pending.is_none());
            assert_eq!(s.host_selected.as_deref(), Some("s1"), "清理未确认不得强行切走已选的 B");
            assert!(!s.host_sessions.iter().any(|item| item.id == "dbg-1" && item.is_debug()), "A 从 Host 列表移除");
            let failure = s.debug_cleanup_failed.as_ref().expect("A 清理未确认快照");
            assert_eq!(failure.session_id, "dbg-1");
            assert_eq!(failure.name, "dbg-1");
            assert_eq!(failure.project, "demo");
            assert_eq!(failure.device_ref, "esp32s3:AA");
            assert_eq!(failure.probe_ref, "usb-jtag:AA");
            assert_eq!(failure.agent, "agent-alpha");
            assert_eq!(failure.generation, 2);
            assert_eq!(failure.code, "state_unknown");
            assert_eq!(failure.reason, if case == 0 { "debug-register-cleanup-failed" } else { "outcome-unknown" });

            // 下一次列表刷新不得清掉 A 的记录。
            apply_sessions(&mut s, vec![session("s1")]);
            assert_eq!(s.host_selected.as_deref(), Some("s1"));
            let failure = s.debug_cleanup_failed.as_ref().expect("刷新后仍保留 A");
            assert_eq!(failure.reason, if case == 0 { "debug-register-cleanup-failed" } else { "outcome-unknown" });

            // 清理未确认行可重新选中查看；再切回 B 后记录仍在。
            assert!(select_host_session(&mut s, "dbg-1"), "清理未确认行仍可选中");
            assert_eq!(s.host_selected.as_deref(), Some("dbg-1"));
            assert!(select_host_session(&mut s, "s1"));
            assert_eq!(s.host_selected.as_deref(), Some("s1"));
            assert!(s.debug_cleanup_failed.is_some(), "切回 B 后 A 清理未确认仍保留");
            apply_sessions(&mut s, vec![session("s1")]);
            assert!(s.debug_cleanup_failed.is_some(), "再次刷新仍保留 A");
        }
    }

    #[test]
    fn debug_takeover_pr2_commands_handoff_and_cross_generation_invalidation() {
        let mut s = host_state();
        apply_sessions(
            &mut s,
            vec![session("s1"), debug_session_row(2, "online", "halted", true, false, None)],
        );
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(16);
        s.host_cmd = Some(tx);

        // 1. 发起接管携带测点与测量意图。
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Takeover);
        s.debug_takeover.measurement_point = TextEdit::new(" TP12 / UART_TX ");
        s.debug_takeover.measurement_intent = TextEdit::new(" 核对波特率分频 ");
        debug_confirm_accept(&mut s);
        let (acquire_req, acquire_opts) = recv_debug_takeover_with_options(&rx, "acquire", "dbg-1", 2);
        assert_eq!(acquire_opts.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(acquire_opts.measurement_intent.as_deref(), Some("核对波特率分频"));
        let acquire_reply = host_source::parse_json(r#"{
            "action":"acquire",
            "takeoverActive":true,
            "handoffId":"handoff-dbg-1-g2-1",
            "measurement":{"point":"TP12 / UART_TX","intent":"核对波特率分频"},
            "observation":{
                "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                "state":"open","generation":2,
                "cpu":{"state":"halted","halted":true,"source":"openocd","stale":false},
                "cpuHalted":true,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                "takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"handoffId":"handoff-dbg-1-g2-1","measurement":{"point":"TP12 / UART_TX","intent":"核对波特率分频"},"acquiredAt":10}
            }
        }"#).expect("acquire json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: acquire_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "acquire".into(),
            outcome: Ok(acquire_reply),
        });
        let takeover = s.host_sessions[1].debug.as_ref().unwrap().takeover.as_ref().unwrap();
        assert_eq!(takeover.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(takeover.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(takeover.measurement_intent.as_deref(), Some("核对波特率分频"));

        // 2. 非法地址不发 RPC，展示结构化错误；合法地址发 breakpoint_temp_set。
        let takeover_key = crate::debug_takeover::DebugTakeoverKey::new(
            "dbg-1",
            2,
            Some("handoff-dbg-1-g2-1".into()),
        );
        s.debug_takeover.bp_draft_mut(&takeover_key).address = TextEdit::new("not-hex");
        assert!(!debug_request_temp_breakpoint(&mut s));
        assert!(rx.try_recv().is_err(), "非法地址不得发请求");
        assert_eq!(
            s.debug_error.as_ref().map(|e| (e.code.as_str(), e.reason.as_str())),
            Some(("invalid_argument", "breakpoint-address-invalid"))
        );

        s.debug_takeover.bp_draft_mut(&takeover_key).address = TextEdit::new("0x403C8AB8");
        s.debug_takeover.bp_draft_mut(&takeover_key).length = 2;
        assert!(debug_request_temp_breakpoint(&mut s));
        let (bp_req, bp_opts) = recv_debug_takeover_with_options(&rx, "breakpoint_temp_set", "dbg-1", 2);
        assert_eq!(bp_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(bp_opts.address.as_deref(), Some("0x403c8ab8"));
        assert_eq!(bp_opts.length, Some(2));
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: bp_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "breakpoint_temp_set".into(),
            outcome: Ok(host_source::parse_json(r#"{
                "action":"breakpoint_temp_set","handle":"tbp-1","address":"0x403c8ab8","length":2,
                "temporary":true,"alreadySet":false,"temporaryBreakpoints":1,"originalBreakpoints":1
            }"#).expect("bp reply")),
        });
        let st = s.debug_takeover.ledger_for(&takeover_key).expect("session state");
        assert_eq!(st.temp_breakpoints.len(), 1);
        assert_eq!(st.temp_breakpoints[0].handle, "tbp-1");
        assert_eq!(st.original_count, Some(1));

        // 3. 单步（step）命令与结果映射。
        assert!(debug_request_step(&mut s));
        let (step_req, step_opts) = recv_debug_takeover_with_options(&rx, "step", "dbg-1", 2);
        assert_eq!(step_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: step_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "step".into(),
            outcome: Ok(host_source::parse_json(r#"{
                "action":"step","beforePc":"0x403c8ab8","afterPc":"0x403c8abb","pc":"0x403c8abb",
                "stopId":"stop-3","stopReason":"step","temporaryBreakpoints":1
            }"#).expect("step reply")),
        });
        assert_eq!(
            s.debug_takeover.ledger_for(&takeover_key).and_then(|st| st.last_action.as_ref()).and_then(|a| a.stop_id.as_deref()),
            Some("stop-3")
        );

        // 4. 运行至断点（run_to_breakpoint）：先检超时校验，再发合法命令。
        s.debug_takeover.bp_draft_mut(&takeover_key).wait_timeout_ms = TextEdit::new("10");
        assert!(!debug_request_run_to_breakpoint(&mut s));
        assert!(rx.try_recv().is_err(), "超范围超时不得发请求");
        assert_eq!(
            s.debug_error.as_ref().map(|e| (e.code.as_str(), e.reason.as_str())),
            Some(("invalid_argument", "wait-timeout-invalid"))
        );

        s.debug_takeover.bp_draft_mut(&takeover_key).wait_timeout_ms = TextEdit::new("2500");
        assert!(debug_request_run_to_breakpoint(&mut s));
        let (run_req, run_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-1", 2);
        assert_eq!(run_opts.address.as_deref(), Some("0x403c8ab8"));
        assert_eq!(run_opts.length, Some(2));
        assert_eq!(run_opts.wait_timeout_ms, Some(2500));
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: run_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "run_to_breakpoint".into(),
            outcome: Ok(host_source::parse_json(r#"{
                "action":"run_to_breakpoint","pc":"0x403c8ab8","stopId":"stop-4","stopReason":"breakpoint_hit",
                "reachedTarget":true,"hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
                "target":{"handle":"tbp-1","address":"0x403c8ab8","length":2},
                "temporaryBreakpoints":1,
                "observation":{
                    "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                    "state":"open","generation":2,
                    "cpu":{"state":"halted","halted":true,"source":"openocd","stale":false},
                    "cpuHalted":true,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                    "takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"handoffId":"handoff-dbg-1-g2-1","measurement":{"point":"TP12 / UART_TX","intent":"核对波特率分频"},"acquiredAt":10}
                }
            }"#).expect("run reply")),
        });
        assert_eq!(
            s.debug_takeover.ledger_for(&takeover_key).and_then(|st| st.last_action.as_ref()).and_then(|a| a.reached_target),
            Some(true)
        );

        // 5. 显式交还（release）：携带 handoffId/测点/测量意图，解析交接摘要，保持 CPU halted 且绝不自动 resume。
        assert!(debug_request(&mut s, "release"));
        let (release_req, release_opts) = recv_debug_takeover_with_options(&rx, "release", "dbg-1", 2);
        assert_eq!(release_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(release_opts.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(release_opts.measurement_intent.as_deref(), Some("核对波特率分频"));
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Ok(host_source::parse_json(r#"{
                "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-1",
                "handoff":{
                    "handoffId":"handoff-dbg-1-g2-1","sessionId":"dbg-1","generation":2,"stopId":"stop-4",
                    "cpu":{"state":"halted","halted":true,"source":"openocd"},
                    "cpuState":"halted","pc":"0x403c8ab8",
                    "historicalPc":{"pc":"0x403c8000","stale":true,"source":"recorded","superseded":true,"reason":"previous-last-known-pc"},
                    "stopReason":"breakpoint_hit",
                    "hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
                    "breakpointDiff":{
                        "temporaryAdded":[{"handle":"tbp-1","address":"0x403c8ab8","length":2,"temporary":true}],
                        "temporaryRemoved":[{"handle":"tbp-1","address":"0x403c8ab8","length":2,"temporary":true}],
                        "originalPreserved":[{"handle":"bp-1","address":"0x403c8000","length":4}],
                        "remainingTemporary":[],
                        "counts":{"added":1,"removed":1,"preserved":1,"remainingTemporary":0}
                    },
                    "measurement":{"point":"TP12 / UART_TX","intent":"核对波特率分频"},
                    "agentTaskNotified":false,"imageUploaded":false,
                    "delivery":{"agentTaskNotified":false,"imageUploaded":false,"manualPasteBackRequired":true,"manualContinuationRequired":true,"message":"Host 无原 Agent 任务通知与图片上传能力"},
                    "readback":{"ok":true,"source":"openocd","state":"halted","pc":"0x403c8ab8"}
                },
                "observation":{
                    "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                    "state":"open","generation":2,
                    "cpu":{"state":"halted","halted":true,"source":"openocd","stale":false},
                    "cpuHalted":true,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                    "takeover":null
                }
            }"#).expect("release reply")),
        });
        assert!(rx.try_recv().is_err(), "release 后绝不得自动发送 resume");
        let debug = s.host_sessions[1].debug.as_ref().unwrap();
        assert!(!debug.takeover_active());
        assert!(debug.cpu_halted && debug.cpu_state == "halted", "release 必须保持 CPU halted");
        assert!(s.debug_takeover.ledger_for(&takeover_key).is_none(), "交还后清空临时断点台账");
        let handoff = s
            .debug_takeover
            .handoff_slot("dbg-1", 2)
            .map(|(_, slot)| &slot.summary)
            .expect("交接摘要已记录");
        assert_eq!(handoff.handoff_id, "handoff-dbg-1-g2-1");
        assert_eq!(handoff.pc.as_deref(), Some("0x403c8ab8"));
        assert_eq!(handoff.historical_pc.as_ref().map(|h| h.pc.as_str()), Some("0x403c8000"));

        // 同代次刷新保留交接摘要；代次推进到 3 立即作废旧代次交接摘要。
        apply_sessions(
            &mut s,
            vec![session("s1"), debug_session_row(2, "online", "halted", true, false, None)],
        );
        assert!(s.debug_takeover.handoff_slot("dbg-1", 2).is_some(), "同代次刷新保留交接摘要");
        apply_sessions(
            &mut s,
            vec![session("s1"), debug_session_row(3, "online", "running", false, false, None)],
        );
        assert!(s.debug_takeover.handoff_slot("dbg-1", 2).is_none(), "代次推进必须作废旧代次交接摘要");
    }

    #[test]
    fn debug_same_generation_handoff_rotation_rejects_stale_step_bp_and_run_results() {
        // 1. 在途 step：同会话同代次 h1 -> h2 后旧 pending 立即作废，迟到 step + 旧 observation 不得覆盖 h2。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        assert!(debug_request_step(&mut s));
        let step_req = recv_debug_takeover(&rx, "step", "dbg-1", 2);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1.clone()));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none(), "同代次 handoff 变化必须立即作废旧 pending");
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        let stale_step = host_source::parse_json(&format!(
            r#"{{"action":"step","beforePc":"0x403c8ab8","afterPc":"0x403c8abb","pc":"0x403c8abb","stopId":"stop-from-h1","stopReason":"step","temporaryBreakpoints":1,"observation":{}}}"#,
            takeover_observation_json(2, "halted", true, Some("handoff-h1"))
        ))
        .expect("stale step json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: step_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "step".into(),
            outcome: Ok(stale_step),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active());
        assert_eq!(debug.cpu_state, "running", "旧 observation 不得把 h2 行覆盖回 h1 状态");
        assert_eq!(
            debug.takeover.as_ref().unwrap().handoff_id.as_deref(),
            Some("handoff-h2"),
            "旧 observation 不得把 h2 接管 ID 覆盖成 h1"
        );
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        assert!(s.debug_takeover.ledger_for(&h1).is_none(), "旧 h1 回执不得写入台账");
        assert!(s.debug_error.is_none());

        // 2. 在途 breakpoint_temp_set：迟到旧回执不得写 h2 台账或清 h2 草稿。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        s.debug_takeover.bp_draft_mut(&h1).address = TextEdit::new("0x40001234");
        s.debug_takeover.bp_draft_mut(&h1).length = 4;
        assert!(debug_request_temp_breakpoint(&mut s));
        let bp_req = recv_debug_takeover(&rx, "breakpoint_temp_set", "dbg-1", 2);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1.clone()));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none());
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        let stale_bp = host_source::parse_json(&format!(
            r#"{{"action":"breakpoint_temp_set","handle":"tbp-from-h1","address":"0x40001234","length":4,"temporary":true,"alreadySet":false,"temporaryBreakpoints":1,"originalBreakpoints":1,"observation":{}}}"#,
            takeover_observation_json(2, "halted", true, Some("handoff-h1"))
        ))
        .expect("stale bp json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: bp_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "breakpoint_temp_set".into(),
            outcome: Ok(stale_bp),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert_eq!(debug.cpu_state, "running");
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
        assert!(
            !s.debug_takeover
                .ledger_for(&h2)
                .unwrap()
                .temp_breakpoints
                .iter()
                .any(|bp| bp.handle == "tbp-from-h1"),
            "旧断点回执不得污染 h2 台账"
        );
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        assert!(s.debug_takeover.ledger_for(&h1).is_none());

        // 3. 在途 run_to_breakpoint：迟到旧回执不得改写 h2 动作/断点台账。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        s.debug_takeover.bp_draft_mut(&h1).address = TextEdit::new("0x40001234");
        s.debug_takeover.bp_draft_mut(&h1).length = 4;
        s.debug_takeover.bp_draft_mut(&h1).wait_timeout_ms = TextEdit::new("2500");
        assert!(debug_request_run_to_breakpoint(&mut s));
        let run_req = recv_debug_takeover(&rx, "run_to_breakpoint", "dbg-1", 2);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1.clone()));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none());
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        let stale_run = host_source::parse_json(&format!(
            r#"{{"action":"run_to_breakpoint","pc":"0x403c8ab8","stopId":"stop-from-h1","stopReason":"breakpoint_hit","reachedTarget":true,"hit":{{"reason":"breakpoint_hit","handle":"tbp-from-h1","address":"0x40001234","temporary":true}},"target":{{"handle":"tbp-from-h1","address":"0x40001234","length":4}},"temporaryBreakpoints":1,"observation":{}}}"#,
            takeover_observation_json(2, "halted", true, Some("handoff-h1"))
        ))
        .expect("stale run json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: run_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "run_to_breakpoint".into(),
            outcome: Ok(stale_run),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert_eq!(debug.cpu_state, "running");
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
        assert!(
            !s.debug_takeover
                .ledger_for(&h2)
                .unwrap()
                .temp_breakpoints
                .iter()
                .any(|bp| bp.handle == "tbp-from-h1"),
            "旧运行回执不得污染 h2 临时断点台账"
        );
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        assert!(s.debug_takeover.ledger_for(&h1).is_none());
    }

    #[test]
    fn debug_same_generation_handoff_rotation_rejects_stale_release_and_cleanup_failures() {
        // 1. release 成功回执迟到：不得清 h2 台账/草稿，也不得把旧 h1 摘要顶到最新。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        assert!(debug_request(&mut s, "release"));
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1.clone()));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none());
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Ok(release_result_json("handoff-h1", "stop-from-h1")),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active(), "旧 release 观察不得把 h2 行改为已交还");
        assert_eq!(debug.cpu_state, "running");
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        assert!(s.debug_takeover.ledger_for(&h1).is_none());

        // 2. release 失败回执迟到：不得把错误挂到 h2 上或触碰 h2 状态。
        let (mut s, rx, _h1, h2) = rotated_h1_fixture();
        assert!(debug_request(&mut s, "release"));
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none());
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Err(host_source::RpcFailure {
                code: "busy".to_string(),
                message: "stale".to_string(),
                reason: "session-taken-over".to_string(),
                status: Some(200),
                transport: false,
            }),
        });
        assert!(s.debug_error.is_none(), "旧 release 失败不得挂到 h2");
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active());
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));

        // 3. close 清理失败/finalStateUnknown 迟到：不得移除 h2 行、造清理未确认或清空 h2 状态。
        for case in 0..2 {
            let (mut s, rx, _h1, h2) = rotated_h1_fixture();
            debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
            debug_confirm_accept(&mut s);
            let close_req = recv_debug_takeover(&rx, "close", "dbg-1", 2);
            rotate_to_h2(&mut s);
            assert!(s.debug_pending.is_none());
            seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
            let outcome = if case == 0 {
                Ok(host_source::parse_json(
                    "{\"action\":\"close\",\"closed\":true,\"finalStateUnknown\":true,\"cleanup\":{\"debugRegisterCleanup\":{\"ok\":true},\"manualPause\":\"left_halted_manual\"},\"finalCores\":[{\"state\":\"unknown\",\"reason\":\"outcome-unknown\"}]}",
                )
                .expect("final unknown close"))
            } else {
                Err(cleanup_failure_failure())
            };
            apply_host_event(&mut s, HostEvent::DebugTakeover {
                request_id: close_req,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "close".into(),
                outcome,
            });
            let debug = s
                .host_sessions
                .iter()
                .find(|item| item.id == "dbg-1")
                .expect("h2 行必须保留")
                .debug
                .as_ref()
                .unwrap();
            assert!(debug.takeover_active(), "case={case}");
            assert_eq!(debug.cpu_state, "running", "case={case}");
            assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
            assert_eq!(s.host_selected.as_deref(), Some("dbg-1"), "case={case}");
            assert!(s.debug_cleanup_failed.is_none(), "case={case}: 旧 close 不得造清理未确认");
            assert!(s.debug_error.is_none(), "case={case}: 旧 close 不得挂错误");
            assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        }
    }

    #[test]
    fn debug_same_generation_handoff_rotation_rejects_stale_acquire_receipt() {
        let mut s = host_state();
        apply_sessions(
            &mut s,
            vec![
                session("s1"),
                debug_session_row(2, "online", "running", false, false, None),
            ],
        );
        select_host_session(&mut s, "dbg-1");
        let (tx, rx) = sync_channel(16);
        s.host_cmd = Some(tx);
        assert!(debug_request(&mut s, "acquire"));
        let acquire_req = recv_debug_takeover(&rx, "acquire", "dbg-1", 2);
        let cold_key = crate::debug_takeover::DebugTakeoverKey::new("dbg-1", 2, None);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(cold_key));
        let h2 = crate::debug_takeover::DebugTakeoverKey::new(
            "dbg-1",
            2,
            Some("handoff-h2".to_string()),
        );
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none(), "同代次出现新 handoff 必须立即作废旧 acquire pending");
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        let stale_acquire = host_source::parse_json(&format!(
            r#"{{"action":"acquire","takeoverActive":true,"handoffId":"handoff-h1","measurement":{{"point":null,"intent":null}},"observation":{}}}"#,
            takeover_observation_json(2, "halted", true, Some("handoff-h1"))
        ))
        .expect("stale acquire json");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: acquire_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "acquire".into(),
            outcome: Ok(stale_acquire),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active());
        assert_eq!(debug.cpu_state, "running", "旧 acquire observation 不得覆盖 h2 行");
        assert_eq!(
            debug.takeover.as_ref().unwrap().handoff_id.as_deref(),
            Some("handoff-h2"),
            "旧 acquire 回执不得把接管 ID 改回 h1"
        );
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
        let h1 = crate::debug_takeover::DebugTakeoverKey::new(
            "dbg-1",
            2,
            Some("handoff-h1".to_string()),
        );
        assert!(s.debug_takeover.ledger_for(&h1).is_none(), "旧 acquire 回执不得新建 h1 台账");
        assert!(s.debug_error.is_none());
    }

    #[test]
    fn debug_release_list_first_and_receipt_first_collect_exact_h1_summary_without_touching_h2() {
        // 1. 列表先到：同代次 open、无接管的列表是本次 release 的预期状态变化，保留 pending 并收取 h1 摘要。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        assert!(debug_request(&mut s, "release"));
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1.clone()));
        // 列表刷新与 release 回调都只按当前/h1 精确键清理，不得清掉同代次 h2 的本地草稿/台账。
        s.debug_takeover.bp_draft_mut(&h2).address = TextEdit::new("0x4000CAFE");
        s.debug_takeover.ensure_ledger(&h2).original_count = Some(9);
        apply_sessions(
            &mut s,
            vec![
                session("s1"),
                debug_session_row(2, "online", "running", false, false, None),
            ],
        );
        assert_eq!(
            s.debug_pending.as_ref().map(|pending| pending.request_id),
            Some(release_req),
            "列表先到不得丢弃本次 release 的 pending"
        );
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Ok(release_result_json("handoff-h1", "stop-list-first")),
        });
        assert!(s.debug_pending.is_none());
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(!debug.takeover_active());
        assert_eq!(debug.cpu_state, "running", "列表先到后旧 release observation 不得回写行状态");
        assert!(!debug.cpu_halted);
        let (slot_key, slot) = s
            .debug_takeover
            .handoff_slot("dbg-1", 2)
            .expect("列表先到仍须收取 h1 交接摘要");
        assert_eq!(slot_key, &h1);
        assert_eq!(slot.summary.handoff_id, "handoff-h1");
        assert_eq!(slot.summary.stop_id.as_deref(), Some("stop-list-first"));
        assert!(s.debug_takeover.ledger_for(&h1).is_none());
        assert_eq!(s.debug_takeover.bp_draft(&h2).address.text, "0x4000CAFE", "不得清除 h2 草稿");
        assert_eq!(
            s.debug_takeover.ledger_for(&h2).and_then(|state| state.original_count),
            Some(9),
            "不得清除 h2 台账"
        );

        // 2. 回执先到：pending 仍按 h1 精确结算并收取摘要，同时不触碰 h2 本地状态。
        let (mut s, rx, h1, h2) = rotated_h1_fixture();
        assert!(debug_request(&mut s, "release"));
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        s.debug_takeover.bp_draft_mut(&h2).address = TextEdit::new("0x4000CAFE");
        s.debug_takeover.ensure_ledger(&h2).original_count = Some(9);
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Ok(release_result_json("handoff-h1", "stop-receipt-first")),
        });
        assert!(s.debug_pending.is_none());
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(!debug.takeover_active());
        let (slot_key, slot) = s
            .debug_takeover
            .handoff_slot("dbg-1", 2)
            .expect("回执先到须收取 h1 交接摘要");
        assert_eq!(slot_key, &h1);
        assert_eq!(slot.summary.handoff_id, "handoff-h1");
        assert_eq!(slot.summary.stop_id.as_deref(), Some("stop-receipt-first"));
        assert_eq!(s.debug_takeover.bp_draft(&h2).address.text, "0x4000CAFE");
        assert_eq!(
            s.debug_takeover.ledger_for(&h2).and_then(|state| state.original_count),
            Some(9)
        );

        // 3. 列表先到后、回执前换到 h2：旧 pending 立即作废，旧 h1 release 回执不得触碰 h2。
        let (mut s, rx, _h1, h2) = rotated_h1_fixture();
        assert!(debug_request(&mut s, "release"));
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        apply_sessions(
            &mut s,
            vec![
                session("s1"),
                debug_session_row(2, "online", "running", false, false, None),
            ],
        );
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.request_id), Some(release_req));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none(), "列表先到后再换 h2 必须立即作废旧 release pending");
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: release_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "release".into(),
            outcome: Ok(release_result_json("handoff-h1", "stop-midway-h1")),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active());
        assert_eq!(debug.cpu_state, "running");
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");
    }

    #[test]
    fn debug_confirm_binds_exact_handoff_key_and_active_controls_pass_it() {
        // 1. 打开旧 h1 断开确认后同代次换 h2：刷新即失效，旧确认零发令。
        let (mut s, rx, h1, _h2) = rotated_h1_fixture();
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        assert_eq!(
            s.debug_confirm.as_ref().map(|confirm| confirm.key.clone()),
            Some(h1.clone())
        );
        rotate_to_h2(&mut s);
        assert!(s.debug_confirm.is_none(), "同代次换 h2 必须作废旧断开确认");
        debug_confirm_accept(&mut s);
        assert!(rx.try_recv().is_err(), "旧确认不得向 Host 发 close");
        assert!(s.debug_pending.is_none());

        // 2. 未经过刷新但提交时目标键已是 h2：提交校验必须零发令。
        let (mut s, rx, _h1, _h2) = rotated_h1_fixture();
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        s.host_sessions
            .iter_mut()
            .find(|item| item.id == "dbg-1")
            .unwrap()
            .debug
            .as_mut()
            .unwrap()
            .takeover
            .as_mut()
            .unwrap()
            .handoff_id = Some("handoff-h2".to_string());
        debug_confirm_accept(&mut s);
        assert!(rx.try_recv().is_err(), "提交时目标键不符不得发 close");
        assert!(s.debug_pending.is_none());

        // 3. 正常同轮：刷新保留确认，提交发送携带 h1 的 close，成功回执正常移除行。
        let (mut s, rx, h1, _h2) = rotated_h1_fixture();
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        apply_sessions(
            &mut s,
            vec![
                session("s1"),
                debug_handoff_row(2, Some("handoff-h1"), "halted", true),
            ],
        );
        assert!(s.debug_confirm.is_some(), "同轮同接管 ID 刷新必须保留断开确认");
        debug_confirm_accept(&mut s);
        let (close_req, close_opts) =
            recv_debug_takeover_with_options(&rx, "close", "dbg-1", 2);
        assert_eq!(
            close_opts.handoff_id.as_deref(),
            Some("handoff-h1"),
            "close 必须携带发起轮次接管 ID"
        );
        assert_eq!(s.debug_pending.as_ref().map(|pending| pending.key.clone()), Some(h1));
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: close_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "close".into(),
            outcome: Ok(host_source::parse_json("{\"action\":\"close\",\"closed\":true}")
                .expect("close json")),
        });
        assert!(s.debug_pending.is_none());
        assert!(!s.host_sessions.iter().any(|item| item.id == "dbg-1" && item.is_debug()));

        // 4. 提交 close 后、Host 回执前换到 h2：旧 close pending 作废，迟到回执不得关闭或污染 h2。
        let (mut s, rx, _h1, h2) = rotated_h1_fixture();
        debug_confirm_open(&mut s, crate::DebugConfirmKind::Disconnect);
        debug_confirm_accept(&mut s);
        let (close_req, close_opts) =
            recv_debug_takeover_with_options(&rx, "close", "dbg-1", 2);
        assert_eq!(close_opts.handoff_id.as_deref(), Some("handoff-h1"));
        rotate_to_h2(&mut s);
        assert!(s.debug_pending.is_none(), "提交后到达 Host 前换轮必须作废旧 close pending");
        seed_takeover_local_state(&mut s, &h2, "handoff-h2", "h2");
        apply_host_event(&mut s, HostEvent::DebugTakeover {
            request_id: close_req,
            session_id: "dbg-1".into(),
            generation: 2,
            op: "close".into(),
            outcome: Ok(host_source::parse_json(
                "{\"action\":\"close\",\"closed\":true,\"finalStateUnknown\":true,\"cleanup\":{\"debugRegisterCleanup\":{\"ok\":true},\"manualPause\":\"left_halted_manual\"},\"finalCores\":[{\"state\":\"unknown\",\"reason\":\"outcome-unknown\"}]}",
            )
            .expect("stale close json")),
        });
        let debug = s
            .host_sessions
            .iter()
            .find(|item| item.id == "dbg-1")
            .expect("h2 行必须保留")
            .debug
            .as_ref()
            .unwrap();
        assert!(debug.takeover_active());
        assert_eq!(debug.cpu_state, "running");
        assert_eq!(debug.takeover.as_ref().unwrap().handoff_id.as_deref(), Some("handoff-h2"));
        assert!(s.debug_cleanup_failed.is_none());
        assert!(s.debug_error.is_none());
        assert_takeover_local_state(&s, &h2, "handoff-h2", "h2");

        // 5. 有接管 ID 的 halt / resume 也必须携带发起轮次 ID，并绑定精确 pending key。
        for op in ["halt", "resume"] {
            let (mut s, rx, h1, _h2) = rotated_h1_fixture();
            assert!(debug_request(&mut s, op), "{op} request");
            let (request_id, opts) =
                recv_debug_takeover_with_options(&rx, op, "dbg-1", 2);
            assert_eq!(
                opts.handoff_id.as_deref(),
                Some("handoff-h1"),
                "{op} 必须携带发起轮次接管 ID"
            );
            assert_eq!(
                s.debug_pending.as_ref().map(|pending| (pending.request_id, pending.key.clone())),
                Some((request_id, h1))
            );
        }
    }

    #[test]
    fn logic_live_stale_samples_do_not_overwrite_analyzer_and_closed_clears_it() {
        use crate::logic_live::{
            CaptureLifecycle, LogicLiveEvent, LogicLiveResult, LogicSessionSummary,
            parse_samples_page,
        };
        let mut s = State::default();
        s.logic_live.set_project_key("proj-a");
        let open_id = s.logic_live.next_open_request("proj-a");
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: open_id,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: None,
                result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                    session_id: "logic-1".into(),
                    device_ref: "sky:1".into(),
                    project_key: String::new(),
                    capture_state: CaptureLifecycle::Streaming,
                    dirty: false,
                    lease_id: Some("l1".into()),
                    revision: 1,
                    generation: 1,
                })),
            }),
        );
        assert_eq!(s.logic_live.active_session_id.as_deref(), Some("logic-1"));
        assert_eq!(s.logic_live.project_key.as_deref(), Some("proj-a"));

        // First valid samples page populates s.logic_analyzer.
        let p1 = parse_samples_page(
            &host_source::parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-1","generation":1,"revision":1,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[1,0],"eof":false,"nextOffset":2,"nextCursor":"c1","complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let req_p1 = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: req_p1,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: Some("logic-1".into()),
                result: LogicLiveResult::Samples(Ok(p1)),
            }),
        );
        assert_eq!(
            s.logic_analyzer.as_ref().unwrap().capture.samples,
            vec![1, 0]
        );

        // Foreign-project samples event MUST be rejected without overwriting s.logic_analyzer.
        let bad_proj = parse_samples_page(
            &host_source::parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-9","generation":9,"revision":9,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[0,0,0],"eof":true,"complete":true}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let bad_req = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: bad_req,
                is_stop: false,
                project_key: Some("proj-foreign".into()),
                session_id: Some("logic-1".into()),
                result: LogicLiveResult::Samples(Ok(bad_proj)),
            }),
        );
        assert_eq!(
            s.logic_analyzer.as_ref().unwrap().capture.samples,
            vec![1, 0]
        );

        // Second page appends (pagination accumulation reflected in s.logic_analyzer).
        let p2 = parse_samples_page(
            &host_source::parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-1","generation":1,"revision":1,"width":8,"offsetBytes":2,"sampleStart":2,"samples":[0,1],"eof":true,"complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let req_p2 = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: req_p2,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: Some("logic-1".into()),
                result: LogicLiveResult::Samples(Ok(p2)),
            }),
        );
        assert_eq!(
            s.logic_analyzer.as_ref().unwrap().capture.samples,
            vec![1, 0, 0, 1]
        );

        // Closed(Ok) clears s.logic_analyzer.
        let close_req = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: close_req,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: Some("logic-1".into()),
                result: LogicLiveResult::Closed(Ok("logic-1".into())),
            }),
        );
        assert!(s.logic_analyzer.is_none());
        assert!(s.logic_live.active_session_id.is_none());
    }

    #[test]
    fn direct_stop_bypasses_full_host_cmd_channel() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::{Duration, Instant};
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        listener.set_nonblocking(true).expect("nonblocking");
        let port = listener.local_addr().unwrap().port();
        let saw_stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_stop_srv = Arc::clone(&saw_stop);
        let saw_endpoint_race = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let saw_race_srv = Arc::clone(&saw_endpoint_race);
        let srv = thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            while Instant::now() < deadline && !saw_stop_srv.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                        let mut buf = [0u8; 4096];
                        let n = stream.read(&mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]).to_string();
                        if req.contains("\"action\":\"stop\"") {
                            assert!(!req.contains("expectedDeviceRef"));
                            assert!(!req.contains("leaseId"));
                            let body = r#"{"ok":true,"value":{"sessionId":"logic-1","captureState":"stream_stopped","dirty":false,"revision":5,"generation":1}}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = stream.write_all(resp.as_bytes());
                            saw_stop_srv.store(true, Ordering::SeqCst);
                        } else {
                            // Ignore background WS/session discovery requests from spawn_shared_with_stop.
                            saw_race_srv.store(true, Ordering::SeqCst);
                            let body = r#"{"sessions":[]}"#;
                            let resp = format!(
                                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                                body.len()
                            );
                            let _ = stream.write_all(resp.as_bytes());
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(10));
                    }
                    Err(_) => break,
                }
            }
        });

        // Fill a 1-slot host_cmd channel so run_commands would be completely blocked/full.
        let (full_cmd_tx, _blocked_cmd_rx) = sync_channel::<HostCommand>(1);
        full_cmd_tx.try_send(HostCommand::RefreshSessions).unwrap();
        assert!(full_cmd_tx.try_send(HostCommand::RefreshSessions).is_err());

        let hub = EventHub::new(None);
        let shared: host_source::SharedDiscovery = Arc::new(std::sync::Mutex::new(Some(
            host_source::Discovery {
                url: format!("http://127.0.0.1:{port}"),
                token: "tok".into(),
                pid: 1,
            },
        )));
        let wake = Arc::new(host_source::SharedWake::new());
        let (_cmd_tx, cmd_rx) = sync_channel::<HostCommand>(1);
        let stop_tx = host_source::spawn_shared_with_stop(
            shared,
            wake,
            EventSink::new(Arc::clone(&hub)),
            cmd_rx,
        );

        let mut s = State::default();
        s.host_cmd = Some(full_cmd_tx);
        s.logic_stop_tx = Some(stop_tx);
        s.logic_live.set_project_key("proj-a");
        s.logic_live.active_session_id = Some("logic-1".into());
        s.logic_live.capture_state = crate::logic_live::CaptureLifecycle::Streaming;

        // Allow background worker a brief moment to copy SharedDiscovery into SharedEndpoint.
        thread::sleep(Duration::from_millis(80));
        // UI STOP submission succeeds immediately even though host_cmd is full!
        crate::display::submit_logic_stop(&mut s, "proj-a".into(), "logic-1".into());
        assert_eq!(
            s.logic_live.capture_state,
            crate::logic_live::CaptureLifecycle::Stopping
        );
        srv.join().unwrap();
        // Drain control events until the stop worker posts the result (up to 2s).
        let drain_deadline = Instant::now() + Duration::from_secs(2);
        while s.logic_live.capture_state == crate::logic_live::CaptureLifecycle::Stopping
            && Instant::now() < drain_deadline
        {
            let limits = crate::event_hub::adaptive_limits(hub.depth(), 0.0, 0.0).1;
            let drained = hub.drain(&limits);
            if drained.control.is_empty() {
                thread::sleep(Duration::from_millis(10));
            } else {
                for ev in drained.control {
                    apply_host_event(&mut s, ev);
                }
            }
        }
        if saw_stop.load(Ordering::SeqCst) {
            assert_eq!(
                s.logic_live.capture_state,
                crate::logic_live::CaptureLifecycle::StreamStopped
            );
            assert!(!s.logic_live.dirty);
        } else {
            // If endpoint wasn't yet ready, STOP must fail closed into Unknown + dirty (never silently ignored).
            assert_eq!(
                s.logic_live.capture_state,
                crate::logic_live::CaptureLifecycle::Unknown
            );
            assert!(s.logic_live.dirty);
            let _ = saw_endpoint_race.load(Ordering::SeqCst);
        }
    }

    #[test]
    fn first_read_after_capture_change_never_uses_previous_cursor() {
        use crate::logic_live::{LogicLiveEvent, LogicLiveOp, LogicLiveResult, LogicControlAck, parse_samples_page};
        let mut s = State::default();
        s.set_logic_project("proj-a");
        s.logic_live.active_session_id = Some("logic-1".into());
        let json = host_source::parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"A","generation":3,"revision":2,"width":8,"samples":[0,1],"eof":false,"nextOffset":2,"nextCursor":"c1","complete":true}"#,
        ).unwrap();
        for result in [
            LogicLiveResult::Samples(Ok(parse_samples_page(&json).unwrap())),
            LogicLiveResult::Started(Ok(LogicControlAck {
                session_id: Some("logic-1".into()), capture_state: None, dirty: Some(false),
                revision: Some(3), generation: Some(4), lease_id: None, capture_id: Some("B".into()),
            })),
        ] {
            let request_id = s.logic_live.next_cmd_request_id();
            assert!(s.logic_live.apply_event(LogicLiveEvent {
                request_id, is_stop: false, project_key: Some("proj-a".into()),
                session_id: Some("logic-1".into()), result,
            }));
            let op = crate::display::build_live_read_samples_op(&s, "proj-a".into(), "logic-1".into());
            let LogicLiveOp::ReadSamples { capture_id, generation, cursor, offset_bytes, .. } = op else { panic!() };
            if generation == Some(3) {
                assert_eq!(cursor.as_deref(), Some("c1"));
                assert_eq!(offset_bytes, Some(2));
            } else {
                assert_eq!(generation, Some(4));
                assert_eq!(capture_id.as_deref(), Some("B"));
                assert_eq!((cursor, offset_bytes), (None, None));
            }
        }
    }

    #[test]
    fn prod_read_limit_is_16384_switch_and_opened_clear_analyzer_and_uncategorized_fails_closed() {
        use crate::logic_live::{
            CaptureLifecycle, LOGIC_MAX_PAGE_BYTES, LogicLiveEvent, LogicLiveOp, LogicLiveResult,
            LogicSessionSummary, parse_samples_page,
        };
        let mut s = State::default();
        s.set_logic_project("proj-a");
        s.bench.set_active_project("proj-a");
        s.host_projects.push(host_source::ProjectInfo {
            key: "proj-a".into(),
            name: "Project A".into(),
            folders: Vec::new(),
            legacy: false,
        });
        let open1 = s.logic_live.next_open_request("proj-a");
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: open1,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: None,
                result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                    session_id: "logic-1".into(),
                    device_ref: "sky:1".into(),
                    project_key: String::new(),
                    capture_state: CaptureLifecycle::BurstDone,
                    dirty: false,
                    lease_id: Some("l1".into()),
                    revision: 1,
                    generation: 1,
                })),
            }),
        );

        // Production read op builder MUST obey Host maxPageBytes = 16384.
        let op = crate::display::build_live_read_samples_op(&s, "proj-a".into(), "logic-1".into());
        match op {
            LogicLiveOp::ReadSamples { limit, .. } => {
                assert_eq!(limit, Some(LOGIC_MAX_PAGE_BYTES));
                assert_eq!(limit, Some(16_384));
            }
            _ => panic!("expected ReadSamples op"),
        }

        // Load samples into s.logic_analyzer.
        let page = parse_samples_page(
            &host_source::parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-1","generation":1,"revision":1,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[1,0,1,0],"eof":true,"complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let req_s = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: req_s,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: Some("logic-1".into()),
                result: LogicLiveResult::Samples(Ok(page)),
            }),
        );
        assert!(s.logic_analyzer.is_some());

        // Rejected Opened(Ok) (explicit conflicting projectKey) must NOT clear current waveform.
        let open_bad = s.logic_live.next_open_request("proj-a");
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: open_bad,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: None,
                result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                    session_id: "logic-bad".into(),
                    device_ref: "sky:9".into(),
                    project_key: "proj-other".into(),
                    capture_state: CaptureLifecycle::Idle,
                    dirty: false,
                    lease_id: None,
                    revision: 2,
                    generation: 1,
                })),
            }),
        );
        assert!(s.logic_analyzer.is_some());

        // Accepted new Opened(Ok) MUST clear previous session's waveform.
        let open2 = s.logic_live.next_open_request("proj-a");
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: open2,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: None,
                result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                    session_id: "logic-2".into(),
                    device_ref: "sky:2".into(),
                    project_key: String::new(),
                    capture_state: CaptureLifecycle::Idle,
                    dirty: false,
                    lease_id: Some("l2".into()),
                    revision: 1,
                    generation: 0,
                })),
            }),
        );
        assert!(s.logic_analyzer.is_none());

        // Reload samples under proj-a, then switch project -> MUST clear s.logic_analyzer.
        let page2 = parse_samples_page(
            &host_source::parse_json_strict(
                r#"{"sessionId":"logic-2","captureId":"cap-2","generation":1,"revision":1,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[0,1],"eof":true,"complete":true}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let req_s2 = s.logic_live.next_cmd_request_id();
        apply_host_event(
            &mut s,
            HostEvent::LogicLive(LogicLiveEvent {
                request_id: req_s2,
                is_stop: false,
                project_key: Some("proj-a".into()),
                session_id: Some("logic-2".into()),
                result: LogicLiveResult::Samples(Ok(page2)),
            }),
        );
        assert!(s.logic_analyzer.is_some());
        s.set_logic_project("proj-b");
        assert!(s.logic_analyzer.is_none());

        // Selected session with `uncategorized` project_key MUST fail-closed return None.
        let mut sess = session("s-uncat");
        sess.project_key = "uncategorized".into();
        s.host_sessions.push(sess);
        s.host_selected = Some("s-uncat".into());
        assert_eq!(s.active_project_key(), None);
    }

}
