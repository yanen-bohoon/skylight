//! 客户端自动更新策略与后台调度（Rune）。
//!
//! 职责边界：
//! - 策略（纯状态机）：默认 `stable`，`nightly` 显式可选；未配置可信公钥、验签/校验失败
//!   或更新源不可用时只记录 unavailable/rejected 并保留当前版本，不触碰安装目录；
//! - 安全空闲门：处于调试（debug 会话/待决接管）、烧录（flash 挂起）或采集（在线会话/
//!   日志订阅）时只延后更新（`Deferred`），不弹审批确认；空闲后直接应用；
//! - 执行：后台线程调用随包 Node（`host_runtime::resolve()`）运行
//!   `app/update/runner.mjs --mode check|apply --install-dir ... --channel ...`，由 Node
//!   侧验签/校验/复用 b7-package 的 install.ps1 / rollback.ps1；Rust 不直接改安装目录。
//!
//! 仅正式 Windows 构建（非 debug）在生产入口启用；场景/夹具、开发构建与测试默认关闭，
//! 不会在无窗口/无真实安装目录下触发真实更新。

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;

use rune::Waker;

use crate::host_source::{self, Json};
use crate::State;

/// 启动后首次查验延迟（避免抢占首屏与 Host 就绪）。
pub(crate) const INITIAL_DELAY_S: f64 = 30.0;
/// 两次更新查验间隔（6 小时）。
pub(crate) const CHECK_INTERVAL_S: f64 = 6.0 * 3600.0;
/// 已就绪但被活动占用时的复评间隔（秒）。
pub(crate) const DEFERRED_POLL_S: f64 = 5.0;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Channel {
    #[default]
    Stable,
    Nightly,
}

impl Channel {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Nightly => "nightly",
        }
    }

    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "" | "stable" => Some(Self::Stable),
            "nightly" => Some(Self::Nightly),
            _ => None,
        }
    }

    /// 未设置/空值 = 默认稳定版；未知通道 fail-closed。
    pub(crate) fn from_raw(raw: Option<&str>) -> Result<Self, &'static str> {
        match raw {
            None => Ok(Self::Stable),
            Some(value) => Self::parse(value).ok_or("channel-invalid"),
        }
    }
}

/// 当前设备活动：任一为真都不得执行自动更新。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Activity {
    pub(crate) debugging: bool,
    pub(crate) flashing: bool,
    pub(crate) collecting: bool,
}

impl Activity {
    pub(crate) fn is_idle(self) -> bool {
        !self.debugging && !self.flashing && !self.collecting
    }

    pub(crate) fn postpone_reason(self) -> Option<&'static str> {
        if self.debugging {
            Some("debugging")
        } else if self.flashing {
            Some("flashing")
        } else if self.collecting {
            Some("collecting")
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Phase {
    #[default]
    Idle,
    Checking,
    Ready,
    Deferred,
    Applying,
    Applied,
    UpToDate,
    Unavailable,
    Rejected,
    RolledBack,
    RollbackFailed,
}

impl Phase {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Checking => "checking",
            Self::Ready => "ready",
            Self::Deferred => "deferred",
            Self::Applying => "applying",
            Self::Applied => "applied",
            Self::UpToDate => "up-to-date",
            Self::Unavailable => "unavailable",
            Self::Rejected => "rejected",
            Self::RolledBack => "rolled-back",
            Self::RollbackFailed => "rollback-failed",
        }
    }
}

/// 可报告给诊断/测试的更新状态；不包含公钥、签名或路径等敏感材料。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Status {
    pub(crate) phase: Phase,
    pub(crate) reason: String,
    pub(crate) current_version: String,
    pub(crate) available_version: String,
    pub(crate) deferred_reason: Option<&'static str>,
    pub(crate) checked_at: Option<f64>,
    pub(crate) applied_version: Option<String>,
    pub(crate) rolled_back: bool,
    pub(crate) rollback_invoked: bool,
}

impl Default for Status {
    fn default() -> Self {
        Self {
            phase: Phase::Idle,
            reason: String::new(),
            current_version: String::new(),
            available_version: String::new(),
            deferred_reason: None,
            checked_at: None,
            applied_version: None,
            rolled_back: false,
            rollback_invoked: false,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum WorkerKind {
    Check,
    Apply,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct RunnerOutcome {
    pub(crate) status: Phase,
    pub(crate) ok: bool,
    pub(crate) reason: String,
    pub(crate) version: Option<String>,
    pub(crate) current_version: Option<String>,
    pub(crate) rollback_invoked: bool,
}

/// 状态机的下一步动作（不包含审批确认：Ready + 空闲直接 `Apply`）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Action {
    None,
    Apply,
    Defer,
}

/// 纯决策：只有已就绪且空闲才应用；调试/烧录/采集中只延后。
pub(crate) fn next_action(phase: Phase, activity: Activity) -> Action {
    if phase != Phase::Ready {
        return Action::None;
    }
    if activity.is_idle() {
        Action::Apply
    } else {
        Action::Defer
    }
}

pub(crate) fn initial_next_check(now: f64) -> f64 {
    now + INITIAL_DELAY_S
}

pub(crate) fn following_next_check(now: f64) -> f64 {
    now + CHECK_INTERVAL_S
}

/// 从 Host 会话投影判定是否处于调试/烧录/采集活动。
pub(crate) fn activity_from(
    flashing_selected: bool,
    debug_pending: bool,
    sessions: &[host_source::SessionInfo],
    has_log_subscription: bool,
) -> Activity {
    let debugging = debug_pending
        || sessions
            .iter()
            .any(|session| session.is_debug() && session.state != "closed" && session.state != "error");
    let flashing = flashing_selected
        || sessions
            .iter()
            .any(|session| session.session_type == "serial" && session.presence == "suspended");
    let collecting = has_log_subscription
        || sessions
            .iter()
            .any(|session| !session.is_debug() && session.state == "open" && session.presence == "online");
    Activity {
        debugging,
        flashing,
        collecting,
    }
}

pub(crate) fn activity_of(s: &State) -> Activity {
    activity_from(
        crate::flash::flashing_now(s),
        s.debug_pending.is_some() || s.debug_confirm.is_some(),
        &s.host_sessions,
        !s.host_subscriptions.is_empty(),
    )
}

#[derive(Clone)]
struct WorkerContext {
    program: PathBuf,
    runner: PathBuf,
    cwd: PathBuf,
    install_dir: PathBuf,
}

fn runner_context() -> Result<WorkerContext, String> {
    let runtime = crate::host_runtime::resolve()?;
    let runner = runtime.cwd.join("app").join("update").join("runner.mjs");
    if !runner.is_file() {
        return Err(format!("更新入口缺失：{}", runner.display()));
    }
    let install_dir = if cfg!(debug_assertions) {
        runtime.cwd.clone()
    } else {
        let exe = std::env::current_exe()
            .map_err(|error| format!("无法解析当前可执行文件路径：{error}"))?;
        exe.parent()
            .map(|parent| parent.to_path_buf())
            .ok_or_else(|| format!("无法解析安装目录：{}", exe.display()))?
    };
    Ok(WorkerContext {
        program: runtime.program,
        runner,
        cwd: runtime.cwd,
        install_dir,
    })
}

/// 解析 runner 单行 JSON 输出；未知状态按 fail-closed 归为 `Rejected`。
pub(crate) fn parse_runner_result(stdout: &str) -> Result<RunnerOutcome, String> {
    let text = stdout.trim();
    if text.is_empty() {
        return Err("更新脚本没有输出".to_string());
    }
    let json = match host_source::parse_json(text) {
        Ok(value) => value,
        Err(first_error) => {
            let mut parsed = None;
            for line in text.lines().rev() {
                let line = line.trim();
                if !line.starts_with('{') {
                    continue;
                }
                if let Ok(value) = host_source::parse_json(line) {
                    parsed = Some(value);
                    break;
                }
            }
            parsed.ok_or(first_error)?
        }
    };
    let ok = json.get("ok").and_then(Json::as_bool).unwrap_or(false);
    let raw_status = json
        .get("status")
        .and_then(Json::as_str)
        .ok_or_else(|| "更新脚本输出缺少 status".to_string())?;
    let reason = json
        .get("reason")
        .and_then(Json::as_str)
        .unwrap_or("")
        .to_string();
    let version = json.get("version").and_then(Json::as_str).map(str::to_string);
    let current_version = json
        .get("currentVersion")
        .and_then(Json::as_str)
        .map(str::to_string);
    let rollback_invoked = json
        .get("rollbackInvoked")
        .and_then(Json::as_bool)
        .unwrap_or(false);
    let status = match raw_status {
        "ready" => Phase::Ready,
        "up-to-date" => Phase::UpToDate,
        "unavailable" => Phase::Unavailable,
        "rejected" => Phase::Rejected,
        "applied" => Phase::Applied,
        "rolled-back" => Phase::RolledBack,
        "rollback-failed" => Phase::RollbackFailed,
        "deferred" => Phase::Deferred,
        "nothing-staged" => Phase::Idle,
        _ => Phase::Rejected,
    };
    Ok(RunnerOutcome {
        status,
        ok,
        reason: if status == Phase::Rejected && reason.is_empty() {
            "unknown-runner-status".to_string()
        } else {
            reason
        },
        version,
        current_version,
        rollback_invoked,
    })
}

fn run_worker(
    kind: WorkerKind,
    context: &WorkerContext,
    channel: Channel,
    idle: bool,
) -> Result<RunnerOutcome, String> {
    let mut command = Command::new(&context.program);
    command
        .arg(&context.runner)
        .arg("--mode")
        .arg(match kind {
            WorkerKind::Check => "check",
            WorkerKind::Apply => "apply",
        })
        .arg("--install-dir")
        .arg(&context.install_dir)
        .arg("--channel")
        .arg(channel.as_str())
        .current_dir(&context.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if kind == WorkerKind::Apply && idle {
        command.arg("--idle");
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let output = command
        .output()
        .map_err(|error| format!("启动更新脚本失败（{}）：{error}", context.program.display()))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    match parse_runner_result(&stdout) {
        Ok(outcome) => Ok(outcome),
        Err(error) => {
            let tail: String = stderr.trim().chars().take(200).collect();
            if tail.is_empty() {
                Err(format!(
                    "更新脚本输出非法（退出码 {:?}）：{error}",
                    output.status.code()
                ))
            } else {
                Err(format!(
                    "更新脚本输出非法（退出码 {:?}）：{error}；{tail}",
                    output.status.code()
                ))
            }
        }
    }
}

pub(crate) struct Update {
    enabled: bool,
    channel: Channel,
    pub(crate) status: Status,
    next_check_at: f64,
    in_flight: Option<(WorkerKind, Receiver<Result<RunnerOutcome, String>>)>,
}

impl Default for Update {
    fn default() -> Self {
        Self {
            enabled: false,
            channel: Channel::Stable,
            status: Status::default(),
            next_check_at: 0.0,
            in_flight: None,
        }
    }
}

impl Update {
    fn start_worker(
        &mut self,
        kind: WorkerKind,
        idle: bool,
        waker: Option<Waker>,
    ) -> bool {
        let context = match runner_context() {
            Ok(context) => context,
            Err(error) => {
                self.status.phase = Phase::Unavailable;
                self.status.reason = error;
                return false;
            }
        };
        let (sender, receiver) = mpsc::channel();
        let channel = self.channel;
        thread::spawn(move || {
            let outcome = run_worker(kind, &context, channel, idle);
            let _ = sender.send(outcome);
            if let Some(waker) = waker {
                (waker)();
            }
        });
        self.in_flight = Some((kind, receiver));
        true
    }

    pub(crate) fn apply_outcome(&mut self, kind: WorkerKind, outcome: RunnerOutcome, now: f64) {
        match kind {
            WorkerKind::Check => {
                self.status.checked_at = Some(now);
                if let Some(version) = outcome.current_version.clone() {
                    self.status.current_version = version;
                }
                if let Some(version) = outcome.version.clone() {
                    self.status.available_version = version;
                }
                self.status.deferred_reason = None;
                self.status.reason = outcome.reason.clone();
                self.status.phase = match outcome.status {
                    Phase::Ready => Phase::Ready,
                    Phase::UpToDate => Phase::UpToDate,
                    Phase::Unavailable => Phase::Unavailable,
                    _ => Phase::Rejected,
                };
                if self.status.phase == Phase::Rejected && self.status.reason.is_empty() {
                    self.status.reason = "update-rejected".to_string();
                }
            }
            WorkerKind::Apply => match outcome.status {
                Phase::Applied if outcome.ok => {
                    let applied = outcome.version.unwrap_or_default();
                    self.status.phase = Phase::Applied;
                    self.status.reason.clear();
                    self.status.deferred_reason = None;
                    self.status.rolled_back = false;
                    self.status.rollback_invoked = false;
                    if !applied.is_empty() {
                        self.status.current_version = applied.clone();
                        self.status.available_version = applied.clone();
                        self.status.applied_version = Some(applied);
                    }
                }
                Phase::RolledBack => {
                    self.status.phase = Phase::RolledBack;
                    self.status.reason = if outcome.reason.is_empty() {
                        "rolled-back".to_string()
                    } else {
                        outcome.reason
                    };
                    self.status.deferred_reason = None;
                    self.status.rolled_back = true;
                    self.status.rollback_invoked = outcome.rollback_invoked;
                    if let Some(version) = outcome.current_version {
                        self.status.current_version = version;
                    }
                }
                Phase::RollbackFailed => {
                    self.status.phase = Phase::RollbackFailed;
                    self.status.reason = if outcome.reason.is_empty() {
                        "rollback-failed".to_string()
                    } else {
                        outcome.reason
                    };
                    self.status.deferred_reason = None;
                    self.status.rolled_back = false;
                    self.status.rollback_invoked = outcome.rollback_invoked;
                }
                Phase::Deferred => {
                    // runner 判定忙碌时保持 Ready，由下一拍复评（fail-closed 不执行）。
                    self.status.phase = Phase::Ready;
                    self.status.deferred_reason = Some("deferred-activity-busy");
                    self.status.reason = outcome.reason;
                }
                Phase::Idle => {
                    // 无暂存更新：停在 Idle，等下一次周期查验，避免立即重入。
                    self.status.phase = Phase::Idle;
                    self.status.deferred_reason = None;
                    self.status.reason = if outcome.reason.is_empty() {
                        "nothing-staged".to_string()
                    } else {
                        outcome.reason
                    };
                }
                Phase::Unavailable => {
                    self.status.phase = Phase::Unavailable;
                    self.status.reason = if outcome.reason.is_empty() {
                        "unavailable".to_string()
                    } else {
                        outcome.reason
                    };
                    self.status.deferred_reason = None;
                }
                other => {
                    self.status.phase = match other {
                        Phase::Rejected => Phase::Rejected,
                        _ => Phase::Rejected,
                    };
                    self.status.reason = if outcome.reason.is_empty() {
                        "update-rejected".to_string()
                    } else {
                        outcome.reason
                    };
                    self.status.deferred_reason = None;
                }
            },
        }
    }

    pub(crate) fn poll(
        &mut self,
        now: f64,
        activity: Activity,
        waker: Option<Waker>,
        tx: &mut rune::Tx,
    ) {
        if let Some((kind, receiver)) = self.in_flight.take() {
            match receiver.try_recv() {
                Ok(Ok(outcome)) => self.apply_outcome(kind, outcome, now),
                Ok(Err(error)) => {
                    self.status.phase = Phase::Unavailable;
                    self.status.reason = error;
                }
                Err(mpsc::TryRecvError::Empty) => {
                    self.in_flight = Some((kind, receiver));
                    return;
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.status.phase = Phase::Unavailable;
                    self.status.reason = "update-worker-disconnected".to_string();
                }
            }
        }
        if self.in_flight.is_some() {
            return;
        }
        match self.status.phase {
            Phase::Ready => match next_action(self.status.phase, activity) {
                Action::Apply => {
                    self.status.deferred_reason = None;
                    if self.start_worker(WorkerKind::Apply, true, waker) {
                        self.status.phase = Phase::Applying;
                    }
                }
                Action::Defer => {
                    self.status.deferred_reason = activity.postpone_reason();
                    tx.wake_at(now + DEFERRED_POLL_S);
                }
                Action::None => {}
            },
            Phase::Checking | Phase::Applying => {}
            _ => {
                if self.next_check_at <= 0.0 {
                    self.next_check_at = initial_next_check(now);
                }
                if now >= self.next_check_at {
                    self.next_check_at = following_next_check(now);
                    if self.start_worker(WorkerKind::Check, false, waker) {
                        self.status.phase = Phase::Checking;
                        self.status.reason.clear();
                    }
                } else {
                    tx.wake_at(self.next_check_at);
                }
            }
        }
    }
}

/// 生产入口在真实 Host 生命周期启动前调用（仅正式 Windows 构建生效）。
pub(crate) fn enable(s: &mut State) {
    if !cfg!(all(windows, not(debug_assertions))) {
        return;
    }
    if std::env::var("SKYLIGHT_UPDATE_DISABLE").ok().as_deref() == Some("1") {
        return;
    }
    let raw = std::env::var("SKYLIGHT_UPDATE_CHANNEL").ok();
    match Channel::from_raw(raw.as_deref()) {
        Ok(channel) => {
            s.update.enabled = true;
            s.update.channel = channel;
            s.update.next_check_at = 0.0;
            s.update.status = Status::default();
        }
        Err(reason) => {
            s.update.enabled = false;
            s.update.status.phase = Phase::Unavailable;
            s.update.status.reason = reason.to_string();
        }
    }
}

/// 每拍 poll 调用：先判定活动，再推进更新状态机/后台 worker。
pub(crate) fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) {
    if !s.update.enabled {
        return;
    }
    let activity = activity_of(s);
    let waker = s.waker.clone();
    s.update.poll(now, activity, waker, tx);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(kind: &str, state: &str, presence: &str) -> host_source::SessionInfo {
        host_source::SessionInfo {
            id: format!("{kind}-1"),
            name: "s".to_string(),
            path: "COM7".to_string(),
            baud: 115200,
            project: "p".to_string(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: kind.to_string(),
            state: state.to_string(),
            presence: presence.to_string(),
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

    #[test]
    fn channel_defaults_to_stable_and_nightly_is_opt_in() {
        assert_eq!(Channel::default(), Channel::Stable);
        assert_eq!(Channel::from_raw(None), Ok(Channel::Stable));
        assert_eq!(Channel::from_raw(Some("")), Ok(Channel::Stable));
        assert_eq!(Channel::from_raw(Some("stable")), Ok(Channel::Stable));
        assert_eq!(Channel::from_raw(Some(" Nightly ")), Ok(Channel::Nightly));
        assert_eq!(Channel::from_raw(Some("beta")), Err("channel-invalid"));
        assert_eq!(Channel::Stable.as_str(), "stable");
        assert_eq!(Channel::Nightly.as_str(), "nightly");
    }

    #[test]
    fn idle_gate_defers_debug_flash_and_collective_activity_without_confirmation() {
        let idle = Activity::default();
        assert!(idle.is_idle());
        assert_eq!(idle.postpone_reason(), None);
        assert_eq!(next_action(Phase::Ready, idle), Action::Apply);

        for (activity, reason) in [
            (Activity { debugging: true, ..Activity::default() }, "debugging"),
            (Activity { flashing: true, ..Activity::default() }, "flashing"),
            (Activity { collecting: true, ..Activity::default() }, "collecting"),
        ] {
            assert!(!activity.is_idle());
            assert_eq!(activity.postpone_reason(), Some(reason));
            assert_eq!(next_action(Phase::Ready, activity), Action::Defer);
        }
        assert_eq!(next_action(Phase::Checking, idle), Action::None);
        assert_eq!(next_action(Phase::Applying, idle), Action::None);
        assert_eq!(next_action(Phase::Idle, idle), Action::None);
        assert_eq!(next_action(Phase::RolledBack, idle), Action::None);
    }

    #[test]
    fn activity_detection_covers_debug_flash_and_collecting_sessions() {
        let idle_session = session("serial", "closed", "offline");
        assert!(activity_from(false, false, &[idle_session.clone()], false).is_idle());
        assert_eq!(
            activity_from(false, true, &[idle_session.clone()], false).postpone_reason(),
            Some("debugging")
        );
        let debug = session("debug", "open", "online");
        assert_eq!(
            activity_from(false, false, &[debug], false).postpone_reason(),
            Some("debugging")
        );
        let flashed = session("serial", "open", "suspended");
        assert_eq!(
            activity_from(false, false, &[flashed], false).postpone_reason(),
            Some("flashing")
        );
        let collecting = session("serial", "open", "online");
        let activity = activity_from(false, false, &[collecting.clone()], false);
        assert_eq!(activity.postpone_reason(), Some("collecting"));
        let subscribed = activity_from(false, false, &[idle_session], true);
        assert_eq!(subscribed.postpone_reason(), Some("collecting"));
        let _ = collecting;
    }

    #[test]
    fn runner_status_parsing_is_fail_closed() {
        let ready = parse_runner_result(
            r#"{"ok":true,"status":"ready","version":"0.6.0","channel":"stable","currentVersion":"0.5.0"}"#,
        )
        .expect("ready");
        assert_eq!(ready.status, Phase::Ready);
        assert_eq!(ready.version.as_deref(), Some("0.6.0"));
        assert_eq!(ready.current_version.as_deref(), Some("0.5.0"));

        let rejected = parse_runner_result(
            r#"{"ok":false,"status":"rejected","reason":"manifest-signature-invalid"}"#,
        )
        .expect("rejected");
        assert_eq!(rejected.status, Phase::Rejected);
        assert_eq!(rejected.reason, "manifest-signature-invalid");

        let applied = parse_runner_result(
            r#"{"ok":true,"status":"applied","version":"0.6.0","previousVersion":"0.5.0"}"#,
        )
        .expect("applied");
        assert_eq!(applied.status, Phase::Applied);
        assert!(applied.ok);

        let rolled = parse_runner_result(
            r#"{"ok":false,"status":"rolled-back","reason":"post-install-verification-failed","rollbackInvoked":true,"restoredVersion":"0.5.0"}"#,
        )
        .expect("rolled-back");
        assert_eq!(rolled.status, Phase::RolledBack);
        assert!(rolled.rollback_invoked);

        let unknown = parse_runner_result(r#"{"ok":true,"status":"mystery","version":"9.9.9"}"#).expect("unknown");
        assert_eq!(unknown.status, Phase::Rejected);
        assert_eq!(unknown.reason, "unknown-runner-status");
        assert!(parse_runner_result("not json").is_err());
        assert!(parse_runner_result("").is_err());
    }

    #[test]
    fn update_state_machine_reports_unavailable_rejected_applied_and_rollback() {
        let mut update = Update::default();
        update.enabled = true;
        let now = 100.0;

        update.apply_outcome(
            WorkerKind::Check,
            RunnerOutcome {
                status: Phase::Rejected,
                ok: false,
                reason: "manifest-signature-invalid".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: false,
            },
            now,
        );
        assert_eq!(update.status.phase, Phase::Rejected);
        assert_eq!(update.status.reason, "manifest-signature-invalid");
        assert_eq!(update.status.current_version, "0.5.0");
        assert_eq!(update.status.applied_version, None);
        assert_eq!(update.status.checked_at, Some(now));

        update.apply_outcome(
            WorkerKind::Check,
            RunnerOutcome {
                status: Phase::Ready,
                ok: true,
                reason: String::new(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: false,
            },
            now,
        );
        assert_eq!(update.status.phase, Phase::Ready);
        assert_eq!(update.status.available_version, "0.6.0");

        update.apply_outcome(
            WorkerKind::Apply,
            RunnerOutcome {
                status: Phase::RolledBack,
                ok: false,
                reason: "post-install-verification-failed".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: true,
            },
            now,
        );
        assert_eq!(update.status.phase, Phase::RolledBack);
        assert_eq!(update.status.current_version, "0.5.0");
        assert!(update.status.rolled_back);
        assert!(update.status.rollback_invoked);
        assert_eq!(update.status.applied_version, None);

        let mut second = Update::default();
        second.apply_outcome(
            WorkerKind::Check,
            RunnerOutcome {
                status: Phase::Ready,
                ok: true,
                reason: String::new(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: false,
            },
            now,
        );
        second.apply_outcome(
            WorkerKind::Apply,
            RunnerOutcome {
                status: Phase::Applied,
                ok: true,
                reason: String::new(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.6.0".to_string()),
                rollback_invoked: false,
            },
            now,
        );
        assert_eq!(second.status.phase, Phase::Applied);
        assert_eq!(second.status.current_version, "0.6.0");
        assert_eq!(second.status.applied_version.as_deref(), Some("0.6.0"));
        assert!(!second.status.rolled_back);

        let mut third = Update::default();
        third.apply_outcome(
            WorkerKind::Apply,
            RunnerOutcome {
                status: Phase::RollbackFailed,
                ok: false,
                reason: "rollback-failed".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: true,
            },
            now,
        );
        assert_eq!(third.status.phase, Phase::RollbackFailed);
        assert!(third.status.rollback_invoked);
        assert!(!third.status.rolled_back);
    }

    #[test]
    fn schedule_waits_initial_delay_then_checks_every_interval() {
        assert_eq!(initial_next_check(10.0), 10.0 + INITIAL_DELAY_S);
        assert_eq!(following_next_check(10.0), 10.0 + CHECK_INTERVAL_S);
        assert!(INITIAL_DELAY_S > 0.0);
        assert!(CHECK_INTERVAL_S > INITIAL_DELAY_S);
        assert!(DEFERRED_POLL_S > 0.0);
        assert_eq!(Phase::RolledBack.as_str(), "rolled-back");
        assert_eq!(Phase::Unavailable.as_str(), "unavailable");
    }
}
