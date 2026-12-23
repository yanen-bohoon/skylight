//! 启动体验状态机：未知态语义、分级提示、重试/诊断入口与可选启动指标。
//!
//! - 未知态：Host 未确认（`host_running && host_sessions_loaded && !host_error && !host_stopped`）
//!   前不报告在线/离线/已连接，不显示「暂无活动会话」空态，不发送任何设备操作 RPC。
//! - 分级提示从进程启动起算：<1s 无提示；>=1s 本地轻提示；>=3s「本地服务正在恢复」；
//!   >=10s 或失败提供重试与诊断入口；恢复后自动撤下。
//! - 指标默认静默：仅 `SKYLIGHT_STARTUP_METRICS=1` 时向 stderr 输出 `STARTUP_METRICS ...`。

use std::sync::atomic::{AtomicBool, Ordering};

use crate::State;

pub(crate) const LIGHT_HINT_AFTER_S: f64 = 1.0;
pub(crate) const RECOVERING_AFTER_S: f64 = 3.0;
pub(crate) const RETRY_AFTER_S: f64 = 10.0;

pub(crate) const LIGHT_HINT_TEXT: &str = "正在恢复本地服务…";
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
    Light,
    Recovering,
    Retry,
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

/// 进程启动以来的秒数（`s.now` 由 poll 注入；`startup_epoch` 在首拍对齐进程启动时刻）。
pub(crate) fn elapsed(s: &State) -> f64 {
    if s.startup_epoch.is_finite() {
        (s.now - s.startup_epoch).max(0.0)
    } else {
        0.0
    }
}

pub(crate) fn hint_level(s: &State) -> HintLevel {
    match phase(s) {
        Phase::Ready => HintLevel::None,
        Phase::Failed => HintLevel::Retry,
        Phase::Starting => {
            let elapsed = elapsed(s);
            if elapsed >= RETRY_AFTER_S {
                HintLevel::Retry
            } else if elapsed >= RECOVERING_AFTER_S {
                HintLevel::Recovering
            } else if elapsed >= LIGHT_HINT_AFTER_S {
                HintLevel::Light
            } else {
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
    for threshold in [LIGHT_HINT_AFTER_S, RECOVERING_AFTER_S, RETRY_AFTER_S] {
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

/// 首帧呈现（进程启动 → 首个 `on_frame_presented`），只记一次。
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
    fn thresholds_are_one_three_and_ten_seconds() {
        let mut s = starting();
        s.now = 0.999;
        assert_eq!(hint_level(&s), HintLevel::None);
        s.now = 1.0;
        assert_eq!(hint_level(&s), HintLevel::Light);
        s.now = 2.999;
        assert_eq!(hint_level(&s), HintLevel::Light);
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
        assert_eq!(next_wake(&s), Some(1.0));
        s.now = 1.5;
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
