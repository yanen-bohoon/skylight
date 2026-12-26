//! 启动策略：并行准备，首次显示即可用（替换「立即可见 / 200ms 首屏」）。
//!
//! - 隐藏建窗并并行做本地布局恢复与 Host 发现/复用/启动；隐藏窗口不绘制/编码首帧
//!   （Rune 对 `visible(false)` 建的窗口不出帧），`ui_ready` 以首个 poll 完成（布局已恢复、
//!   视图状态就绪）为准，正常情况下在 `ui_ready && sessions_confirmed` 时一次性显示完整可用
//!   工作区，显示后首帧由 `open()` 触发的重绘绘制并呈现。
//! - 显示条件：`show_ready = ui_ready && (sessions_confirmed || elapsed >= 2000ms || host_failed)`；
//!   自进程启动最多等 Host 2 秒；超时解除显示等待并显示局部提示继续后台恢复；
//!   明确失败（`Error`/`HostStopped` 且非重试中）立即解除等待并提供诊断/重试。
//! - 未知态：Host 未确认（`host_running && host_sessions_loaded && !host_error && !host_stopped`）
//!   前不报告在线/离线/已连接，不显示「暂无活动会话」空态，不发送任何设备操作 RPC。
//! - 分级提示从进程启动起算：隐藏 ≤2s 期间与 2s 超时 show 当帧不显示提示；
//!   show 后 >=3s「本地服务正在恢复」、>=10s 或失败带重试与诊断入口；恢复后自动撤下。
//! - 忙碌光标：双击启动到窗口显示前使用 Windows 原生启动忙碌光标
//!   (`IDC_APPSTARTING` / `Cursor::Progress`)，不改全局光标、不加启动页。
//! - 指标默认静默：仅 `SKYLIGHT_STARTUP_METRICS=1` 时向 stderr 输出 `STARTUP_METRICS ...`。

use std::sync::atomic::{AtomicBool, Ordering};

use crate::State;

/// 自进程启动起最多等待 Host 确认的时长（秒）。
pub(crate) const SHOW_WAIT_TIMEOUT_S: f64 = 2.0;
pub(crate) const RECOVERING_AFTER_S: f64 = 3.0;
pub(crate) const RETRY_AFTER_S: f64 = 10.0;

pub(crate) const RECOVERING_TEXT: &str = "本地服务正在恢复";
pub(crate) const RESTORING_TEXT: &str = "本地服务恢复中";
pub(crate) const FAILED_TEXT: &str = "本地服务连接失败";
pub(crate) const STOPPED_TEXT: &str = "本地服务已停止";
pub(crate) const PILL_RESTORING_TEXT: &str = "恢复中";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Phase {
    Starting,
    Ready,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HintLevel {
    None,
    Recovering,
    Retry,
}

/// 一次性显示的原因（与 `window_shown` 指标 `reason` 字段一致）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum ShowReason {
    SessionsConfirmed,
    Timeout,
    Failure,
}

impl ShowReason {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::SessionsConfirmed => "sessions_confirmed",
            Self::Timeout => "timeout",
            Self::Failure => "failure",
        }
    }
}

/// 启动忙碌光标的纯状态机（主窗口显示前为 Busy，显示后恢复 Normal；禁用时始终 Normal）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BusyCursorState {
    Normal,
    Busy,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BusyCursorEffect {
    None,
    Enter,
    Leave,
}

pub(crate) fn busy_cursor_state(enabled: bool, shown: bool) -> BusyCursorState {
    if enabled && !shown {
        BusyCursorState::Busy
    } else {
        BusyCursorState::Normal
    }
}

pub(crate) fn busy_cursor_transition(
    enabled: bool,
    shown: bool,
    previous: BusyCursorState,
) -> BusyCursorEffect {
    match (previous, busy_cursor_state(enabled, shown)) {
        (BusyCursorState::Normal, BusyCursorState::Busy) => BusyCursorEffect::Enter,
        (BusyCursorState::Busy, BusyCursorState::Normal) => BusyCursorEffect::Leave,
        _ => BusyCursorEffect::None,
    }
}

pub(crate) fn phase_name(phase: Phase) -> &'static str {
    match phase {
        Phase::Starting => "starting",
        Phase::Ready => "ready",
        Phase::Failed => "failed",
    }
}

/// Host 是否已确认（运行中 + 会话列表已到达 + 无错误 + 未停止）。
/// 非 Host 夹具模式始终视为已确认。
pub(crate) fn confirmed(s: &State) -> bool {
    !s.host_mode
        || (s.host_running
            && s.host_sessions_loaded
            && s.host_error.is_none()
            && !s.host_stopped)
}

/// 是否允许发送设备操作/写操作 RPC：未知态一律禁止。
pub(crate) fn can_operate(s: &State) -> bool {
    confirmed(s)
}

pub(crate) fn phase(s: &State) -> Phase {
    if !s.host_mode {
        return Phase::Ready;
    }
    if s.host_error.is_some() || s.host_stopped {
        return Phase::Failed;
    }
    if confirmed(s) {
        Phase::Ready
    } else {
        Phase::Starting
    }
}

/// 明确失败且不在重试中：立即解除显示等待。
pub(crate) fn host_failed(s: &State) -> bool {
    !s.host_retrying.load(Ordering::SeqCst) && phase(s) == Phase::Failed
}

/// 进程启动以来的秒数（`s.now` 由 poll 注入；`startup_epoch` 在首拍对齐进程启动时刻）。
pub(crate) fn elapsed(s: &State) -> f64 {
    if s.startup_epoch.is_finite() {
        (s.now - s.startup_epoch).max(0.0)
    } else {
        0.0
    }
}

/// 显示条件（完全不依赖 `on_frame_presented` / `on_frame_encoded`；`ui_ready` 由首个 poll 完成置位）：
/// `ui_ready && (sessions_confirmed || elapsed >= 2s || host_failed)`。
pub(crate) fn show_ready(s: &State) -> bool {
    if s.window_shown || !s.ui_ready {
        return false;
    }
    confirmed(s) || elapsed(s) >= SHOW_WAIT_TIMEOUT_S || host_failed(s)
}

/// 满足显示条件时的唯一原因（优先级：已确认 > 明确失败 > 2s 超时）。
pub(crate) fn show_reason(s: &State) -> ShowReason {
    if confirmed(s) {
        ShowReason::SessionsConfirmed
    } else if host_failed(s) {
        ShowReason::Failure
    } else {
        ShowReason::Timeout
    }
}

pub(crate) fn hint_level(s: &State) -> HintLevel {
    match phase(s) {
        Phase::Ready => HintLevel::None,
        Phase::Failed => HintLevel::Retry,
        Phase::Starting => {
            // 隐藏 ≤2s 期间与 2s 超时 show 当帧不显示提示；之后从进程启动起算分级阈值。
            if !s.window_shown || elapsed(s) <= SHOW_WAIT_TIMEOUT_S {
                return HintLevel::None;
            }
            let elapsed = elapsed(s);
            if elapsed >= RETRY_AFTER_S {
                HintLevel::Retry
            } else if elapsed >= RECOVERING_AFTER_S {
                HintLevel::Recovering
            } else {
                // 隐藏 ≤2s 与 2s 超时 show 当帧不显示提示；之后从 3s「恢复中」开始衔接。
                HintLevel::None
            }
        }
    }
}

/// 下一个需要唤醒的提示阈值时刻（`s.now` 时钟）；仅启动中且未到 10s 时返回。
pub(crate) fn next_wake(s: &State) -> Option<f64> {
    if phase(s) != Phase::Starting || !s.startup_epoch.is_finite() {
        return None;
    }
    for threshold in [
        SHOW_WAIT_TIMEOUT_S,
        RECOVERING_AFTER_S,
        RETRY_AFTER_S,
    ] {
        let due = s.startup_epoch + threshold;
        if s.now < due {
            return Some(due);
        }
    }
    None
}

/// 仅 `SKYLIGHT_STARTUP_METRICS=1` 时开启（其它任何值一律关闭，与文档一致）。
fn metrics_flag(raw: Option<&str>) -> bool {
    matches!(raw.map(str::trim), Some("1"))
}

pub(crate) fn metrics_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| metrics_flag(std::env::var("SKYLIGHT_STARTUP_METRICS").ok().as_deref()))
}

fn metric_value(value: &str) -> String {
    if value.is_empty() {
        return String::new();
    }
    if value.chars().any(|ch| ch.is_whitespace() || ch == '=') {
        format!("{value:?}")
    } else {
        value.to_string()
    }
}

/// 仅 `SKYLIGHT_STARTUP_METRICS=1` 时向 stderr 输出一行启动指标（默认静默）。
pub(crate) fn emit(event: &str, fields: &[(&str, String)]) {
    if !metrics_enabled() {
        return;
    }
    let mut line = format!(
        "STARTUP_METRICS event={event} ms={:.3}",
        crate::process_elapsed_ms()
    );
    for (key, value) in fields {
        line.push_str(&format!(" {key}={}", metric_value(value)));
    }
    eprintln!("{line}");
}

/// 首次实际显示（首次 presented，进程启动 → `on_frame_presented`），只记一次。
pub(crate) fn emit_first_frame_presented(ms: f64) {
    static SENT: AtomicBool = AtomicBool::new(false);
    if !metrics_enabled() || SENT.swap(true, Ordering::SeqCst) {
        return;
    }
    eprintln!("STARTUP_METRICS event=first_frame_presented ms={ms:.3}");
}

pub(crate) fn push_diag(s: &mut State, line: String) {
    s.startup_diag.push(line);
    if s.startup_diag.len() > 32 {
        let excess = s.startup_diag.len() - 32;
        s.startup_diag.drain(0..excess);
    }
}

/// 新一轮启动/重试/重连：重置一次性指标与首日志标记。
pub(crate) fn reset_cycle_metrics(s: &mut State) {
    s.startup_metrics_host_ready = false;
    s.startup_metrics_sessions = false;
    s.startup_metrics_log_attached = false;
    s.startup_metrics_log_line = false;
}

pub(crate) fn toggle_diagnostics(s: &mut State) {
    s.startup_diag_open = !s.startup_diag_open;
    if s.startup_diag_open {
        emit(
            "diagnostics_open",
            &[
                ("attempt", s.startup_retry_count.to_string()),
                ("phase", phase_name(phase(s)).to_string()),
            ],
        );
    }
    s.mark_dirty(crate::region::ALL);
}

/// 诊断入口展示的技术细节（错误、重试次数、生命周期发现/锁状态、启动事件尾部）。
/// 正常提示条不展示这些内容。
pub(crate) fn diagnostics_lines(s: &State) -> Vec<String> {
    let mut lines = Vec::new();
    let phase = match phase(s) {
        Phase::Starting => "启动中",
        Phase::Ready => "已就绪",
        Phase::Failed => "失败",
    };
    lines.push(format!(
        "阶段: {phase} · 已等待 {:.1}s · 重试 {} 次",
        elapsed(s),
        s.startup_retry_count
    ));
    lines.push(format!(
        "Host: {} · 版本 {} · 已确认会话 {} · 已加载 tab {}",
        if s.host_running { "运行中" } else { "未运行" },
        if s.host_version.is_empty() {
            "-"
        } else {
            s.host_version.as_str()
        },
        if confirmed(s) { s.host_sessions.len() } else { 0 },
        s.host_tabs.len()
    ));
    lines.push(format!(
        "最近错误: {}",
        s.host_error.as_deref().unwrap_or("无")
    ));
    if s.host_stopped {
        lines.push("Host 状态: 已停止".to_string());
    }
    lines.extend(crate::host_lifecycle::diagnostics_lines());
    if !s.startup_diag.is_empty() {
        lines.push(format!("启动事件（最近 {} 条）:", s.startup_diag.len()));
        for entry in s.startup_diag.iter().rev().take(8).rev() {
            lines.push(format!("  {entry}"));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    fn starting() -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_error = None;
        s.host_stopped = false;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s
    }

    #[test]
    fn show_waits_for_ui_ready_and_confirmation_until_two_seconds_or_failure() {
        let mut s = starting();
        s.ui_ready = true;
        assert!(!show_ready(&s), "未确认且 <2s 不显示");
        s.now = 1.999;
        assert!(!show_ready(&s));
        s.now = 2.0;
        assert!(show_ready(&s));
        assert_eq!(show_reason(&s), ShowReason::Timeout);

        let mut s = starting();
        s.ui_ready = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert!(show_ready(&s), "ui_ready + confirmed 立即一次性显示");
        assert_eq!(show_reason(&s), ShowReason::SessionsConfirmed);

        let mut s = starting();
        s.ui_ready = true;
        s.host_error = Some("spawn failed".into());
        assert!(show_ready(&s), "明确失败立即显示");
        assert_eq!(show_reason(&s), ShowReason::Failure);

        // 重试中不算明确失败。
        let mut s = starting();
        s.ui_ready = true;
        s.host_error = Some("spawn failed".into());
        s.host_retrying.store(true, Ordering::SeqCst);
        assert!(!show_ready(&s));

        let mut s = starting();
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert!(!show_ready(&s), "ui_ready 未完成不显示");
    }

    #[test]
    fn show_ignores_presented_and_stops_after_one_show() {
        // 显示判断只看 ui_ready + (confirmed|timeout|failure)，与 presented 计数无关；
        // 一旦 window_shown=true 就不再满足 show_ready（一次性 show，无双实现）。
        let mut s = starting();
        s.ui_ready = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert!(show_ready(&s));
        s.window_shown = true;
        assert!(!show_ready(&s), "显示后不再重入显示等待");
        s.now = 20.0;
        assert!(!show_ready(&s), "超时也不能再次触发 show");

        // 2s 超时 show 后后台恢复确认，仍不重入显示等待。
        let mut s = starting();
        s.ui_ready = true;
        s.now = 2.0;
        assert!(show_ready(&s));
        s.window_shown = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert!(!show_ready(&s));
    }

    #[test]
    fn timeout_show_keeps_recovery_hint_until_confirmed() {
        let mut s = starting();
        s.ui_ready = true;
        s.now = 2.0;
        s.window_shown = true;
        assert_eq!(hint_level(&s), HintLevel::None, "2s 超时 show 当帧无提示");
        s.now = 3.0;
        assert_eq!(hint_level(&s), HintLevel::Recovering, "3s 局部恢复提示");
        s.now = 9.9;
        assert_eq!(hint_level(&s), HintLevel::Recovering);
        s.now = 10.0;
        assert_eq!(hint_level(&s), HintLevel::Retry, "10s 带重试/诊断入口");
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert_eq!(hint_level(&s), HintLevel::None, "恢复后自动撤下提示");
    }

    #[test]
    fn host_stopped_is_an_explicit_failure_unless_retrying() {
        let mut s = starting();
        s.ui_ready = true;
        s.host_stopped = true;
        assert!(show_ready(&s));
        assert_eq!(show_reason(&s), ShowReason::Failure);
        s.host_retrying.store(true, Ordering::SeqCst);
        assert!(!show_ready(&s), "重试中不是明确失败，继续等待");
    }

    #[test]
    fn hidden_startup_has_no_banner_and_hint_thresholds_start_after_show() {
        let mut s = starting();
        s.ui_ready = true;
        for t in [0.0, 1.0, 1.999] {
            s.now = t;
            assert_eq!(hint_level(&s), HintLevel::None, "隐藏期不显示提示");
        }
        s.now = 2.0;
        s.window_shown = true;
        assert_eq!(hint_level(&s), HintLevel::None, "2s 超时 show 当帧无提示");
        s.now = 3.0;
        assert_eq!(hint_level(&s), HintLevel::Recovering);
        s.now = 10.0;
        assert_eq!(hint_level(&s), HintLevel::Retry);
    }

    #[test]
    fn busy_cursor_predicate_and_transitions() {
        assert_eq!(busy_cursor_state(true, false), BusyCursorState::Busy);
        assert_eq!(busy_cursor_state(true, true), BusyCursorState::Normal);
        assert_eq!(busy_cursor_state(false, false), BusyCursorState::Normal);
        assert_eq!(busy_cursor_state(false, true), BusyCursorState::Normal);
        assert_eq!(
            busy_cursor_transition(true, false, BusyCursorState::Normal),
            BusyCursorEffect::Enter
        );
        assert_eq!(
            busy_cursor_transition(true, false, BusyCursorState::Busy),
            BusyCursorEffect::None
        );
        assert_eq!(
            busy_cursor_transition(true, true, BusyCursorState::Busy),
            BusyCursorEffect::Leave
        );
        assert_eq!(
            busy_cursor_transition(true, true, BusyCursorState::Normal),
            BusyCursorEffect::None
        );
        assert_eq!(
            busy_cursor_transition(false, false, BusyCursorState::Normal),
            BusyCursorEffect::None
        );
    }

    #[test]
    fn thresholds_are_three_and_ten_seconds_after_show() {
        let mut s = starting();
        s.window_shown = true;
        s.now = 2.999;
        assert_eq!(hint_level(&s), HintLevel::None);
        s.now = 3.0;
        assert_eq!(hint_level(&s), HintLevel::Recovering);
        s.now = 9.999;
        assert_eq!(hint_level(&s), HintLevel::Recovering);
        s.now = 10.0;
        assert_eq!(hint_level(&s), HintLevel::Retry);
    }

    #[test]
    fn unknown_state_blocks_operations_until_host_confirmed() {
        let mut s = starting();
        assert!(!confirmed(&s));
        assert!(!can_operate(&s));
        assert_eq!(phase(&s), Phase::Starting);
        s.host_running = true;
        assert!(!confirmed(&s), "运行中但会话列表未到仍未知");
        s.host_sessions_loaded = true;
        assert!(confirmed(&s), "运行中 + 会话已确认");
        assert!(can_operate(&s));
        assert_eq!(phase(&s), Phase::Ready);
        assert_eq!(hint_level(&s), HintLevel::None);
        s.host_error = Some("boom".into());
        assert!(!confirmed(&s));
        assert_eq!(phase(&s), Phase::Failed);
        assert_eq!(hint_level(&s), HintLevel::Retry);
        s.host_error = None;
        s.host_stopped = true;
        assert_eq!(phase(&s), Phase::Failed);
        assert_eq!(hint_level(&s), HintLevel::Retry);
    }

    #[test]
    fn next_wake_hits_each_threshold_then_stops() {
        let mut s = starting();
        s.now = 0.2;
        assert_eq!(next_wake(&s), Some(2.0));
        s.now = 1.5;
        assert_eq!(next_wake(&s), Some(2.0));
        s.now = 2.0;
        assert_eq!(next_wake(&s), Some(3.0));
        s.now = 4.0;
        assert_eq!(next_wake(&s), Some(10.0));
        s.now = 10.0;
        assert_eq!(next_wake(&s), None);
        s.host_error = Some("x".into());
        assert_eq!(next_wake(&s), None, "失败态不再等待阈值");
    }

    #[test]
    fn diagnostics_include_error_retry_and_lifecycle_details() {
        let mut s = starting();
        s.host_error = Some("host/spawn-failed: boom".into());
        s.startup_retry_count = 2;
        push_diag(&mut s, "retry attempt=2".into());
        let lines = diagnostics_lines(&s);
        let joined = lines.join("\n");
        assert!(joined.contains("失败"));
        assert!(joined.contains("重试 2 次"));
        assert!(joined.contains("host/spawn-failed: boom"));
        assert!(joined.contains("管道:"));
        assert!(joined.contains("锁文件:"));
        assert!(joined.contains("retry attempt=2"));
    }

    #[test]
    fn metrics_flag_accepts_only_one() {
        assert!(metrics_flag(Some("1")));
        assert!(metrics_flag(Some(" 1 ")), "trim 后为 1");
        for value in [None, Some(""), Some("0"), Some("false"), Some("true"), Some("2")] {
            assert!(!metrics_flag(value), "仅 =1 开启：{value:?}");
        }
    }

    #[test]
    fn toggle_diagnostics_flips_flag_and_marks_dirty() {
        let mut s = starting();
        s.pending_dirty = 0;
        toggle_diagnostics(&mut s);
        assert!(s.startup_diag_open);
        assert_ne!(s.pending_dirty, 0);
        toggle_diagnostics(&mut s);
        assert!(!s.startup_diag_open);
    }
}
