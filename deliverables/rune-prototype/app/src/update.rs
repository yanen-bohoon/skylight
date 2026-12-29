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
//! 仅正式 Windows 构建（非 debug）才进入生产入口；在发布 feed 与内置信任公钥随安装交付前，
//! `PRODUCTION_UPDATE_CONFIGURED=false` 明确保持客户端禁用（reason=`production-update-not-configured`），
//! 场景/夹具、开发构建与测试默认关闭，不会在无窗口/无真实安装目录下触发真实更新。

use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;

use rune::Waker;

use crate::host_source::{self, HostCommand, Json};
use crate::State;

/// 启动后首次查验延迟（避免抢占首屏与 Host 就绪）。
pub(crate) const INITIAL_DELAY_S: f64 = 30.0;
/// 两次更新查验间隔（6 小时）。
pub(crate) const CHECK_INTERVAL_S: f64 = 6.0 * 3600.0;
/// 已就绪但被活动占用时的复评间隔（秒）。
pub(crate) const DEFERRED_POLL_S: f64 = 5.0;
/// 与 Host 共用的活动门/租约文件路径与原因（与 host/update-activity-lease.js 对齐）。
pub(crate) const UPDATE_IN_PROGRESS_CODE: &str = "device/busy";
pub(crate) const UPDATE_IN_PROGRESS_REASON: &str = "update-in-progress";
pub(crate) const UPDATE_IN_PROGRESS_MESSAGE: &str = "更新进行中，硬件操作已延后";
/// Host 会话快照新鲜度：超过该窗口未刷新视为陈旧，不允许自动更新。
pub(crate) const HOST_SNAPSHOT_TTL_S: f64 = 30.0;
/// 更新空闲门前刷新 Host 会话快照的周期（秒）。
pub(crate) const HOST_SNAPSHOT_REFRESH_S: f64 = 10.0;
/// 生产更新配置门：发布 HTTPS feed、签名清单流程与固定信任公钥随安装交付前保持禁用。
pub(crate) const PRODUCTION_UPDATE_CONFIGURED: bool = false;
pub(crate) const PRODUCTION_UPDATE_DISABLED_REASON: &str = "production-update-not-configured";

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

/// 共享活动租约文件的只读投影：缺失/有效占用/不可读（fail-closed）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum LeaseFileState {
    #[default]
    Absent,
    Active,
    Unreadable,
}

/// Host 在途硬件操作台账的只读投影：空/有在途/不可读（fail-closed）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum ActiveOpsState {
    #[default]
    Empty,
    Present,
    Unreadable,
}

/// 开始更新前对 Rune 侧 Host 状态可信度与在途操作的判定结果。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct HostGate {
    /// 状态不可信/未知/离线/陈旧/读取失败的原因；`Some` 时不得视为空闲。
    pub(crate) untrusted: Option<&'static str>,
    /// 共享租约正在安装/回滚/恢复（禁止再启动安装，也禁止新硬件操作）。
    pub(crate) lease_active: bool,
    /// Host 仍有未结算的在途硬件操作（延后更新，等旧操作完成）。
    pub(crate) active_operations: bool,
}

impl HostGate {
    pub(crate) fn is_idle(self) -> bool {
        self.untrusted.is_none() && !self.lease_active && !self.active_operations
    }
}

/// 开始更新前的 Host 快照（纯数据，便于确定性单测）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct HostGateSnapshot {
    pub(crate) host_mode: bool,
    pub(crate) host_running: bool,
    pub(crate) host_stopped: bool,
    pub(crate) host_error: bool,
    pub(crate) host_cmd_present: bool,
    pub(crate) sessions_loaded: bool,
    pub(crate) sessions_updated_at: Option<f64>,
    pub(crate) now: f64,
    pub(crate) lease: LeaseFileState,
    pub(crate) active_ops: ActiveOpsState,
}

/// 当前设备活动：调试/烧录/采集或 Host 状态不可信/有在途操作/更新租约占用时都不得执行自动更新。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Activity {
    pub(crate) debugging: bool,
    pub(crate) flashing: bool,
    pub(crate) collecting: bool,
    pub(crate) host: HostGate,
}

impl Activity {
    pub(crate) fn is_idle(self) -> bool {
        !self.debugging && !self.flashing && !self.collecting && self.host.is_idle()
    }

    pub(crate) fn postpone_reason(self) -> Option<&'static str> {
        if let Some(reason) = self.host.untrusted {
            Some(reason)
        } else if self.host.lease_active {
            Some(UPDATE_IN_PROGRESS_REASON)
        } else if self.host.active_operations {
            Some("host-operation-in-progress")
        } else if self.debugging {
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
        host: HostGate::default(),
    }
}

fn env_nonempty(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

/// 与 Node `resolveStorageRoot` 对齐：显式 SKYLIGHT_HOME/旧名优先，否则平台状态目录/skylight。
fn storage_root() -> PathBuf {
    if let Some(base) = env_nonempty("SKYLIGHT_HOME").or_else(|| env_nonempty("IO_WORKBENCH_HOME")) {
        return PathBuf::from(base);
    }
    #[cfg(windows)]
    let base = env_nonempty("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| {
        let home = env_nonempty("USERPROFILE")
            .or_else(|| env_nonempty("HOME"))
            .map(PathBuf::from)
            .unwrap_or_default();
        home.join("AppData").join("Local")
    });
    #[cfg(not(windows))]
    let base = env_nonempty("XDG_STATE_HOME").map(PathBuf::from).unwrap_or_else(|| {
        let home = env_nonempty("HOME").map(PathBuf::from).unwrap_or_default();
        home.join(".local").join("state")
    });
    base.join("skylight")
}

fn activity_lease_path() -> PathBuf {
    storage_root().join("update").join("activity-lease.json")
}

fn host_active_operations_path() -> PathBuf {
    storage_root().join("update").join("host-hardware-active.json")
}

fn read_text_optional(path: &std::path::Path) -> Result<Option<String>, ()> {
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err(()),
    }
}

/// 解析共享租约内容：字段非法 JSON 损坏一律 fail-closed 为 Unreadable。
pub(crate) fn parse_lease_state(text: &str) -> LeaseFileState {
    let Ok(json) = host_source::parse_json(text) else {
        return LeaseFileState::Unreadable;
    };
    let schema_ok = json.get("schemaVersion").and_then(Json::as_f64) == Some(1.0);
    let product_ok = json.get("product").and_then(Json::as_str) == Some("Skylight");
    let state_ok = matches!(
        json.get("state").and_then(Json::as_str),
        Some("applying" | "rolling-back" | "recovering")
    );
    if schema_ok && product_ok && state_ok {
        LeaseFileState::Active
    } else {
        LeaseFileState::Unreadable
    }
}

/// 解析 Host 在途操作台账：缺失/空视为空；非空占位时更新延后；损坏 fail-closed。
pub(crate) fn parse_active_operations_state(text: &str) -> ActiveOpsState {
    let Ok(json) = host_source::parse_json(text) else {
        return ActiveOpsState::Unreadable;
    };
    if json.get("schemaVersion").and_then(Json::as_f64) != Some(1.0) {
        return ActiveOpsState::Unreadable;
    }
    match json.get("operations").and_then(Json::as_array) {
        Some(operations) if operations.is_empty() => ActiveOpsState::Empty,
        Some(_) => ActiveOpsState::Present,
        None => ActiveOpsState::Unreadable,
    }
}

fn read_lease_state_at(path: &std::path::Path) -> LeaseFileState {
    match read_text_optional(path) {
        Ok(None) => LeaseFileState::Absent,
        Ok(Some(text)) => parse_lease_state(&text),
        Err(()) => LeaseFileState::Unreadable,
    }
}

fn read_active_operations_state_at(path: &std::path::Path) -> ActiveOpsState {
    match read_text_optional(path) {
        Ok(None) => ActiveOpsState::Empty,
        Ok(Some(text)) => parse_active_operations_state(&text),
        Err(()) => ActiveOpsState::Unreadable,
    }
}

/// 纯判定：未知、离线、陈旧、读取失败、在途旧操作与已存在租约都不得视为空闲。
pub(crate) fn host_gate_from(snapshot: HostGateSnapshot) -> HostGate {
    let mut gate = HostGate::default();
    if !snapshot.host_mode {
        return gate;
    }
    match snapshot.lease {
        LeaseFileState::Absent => {}
        LeaseFileState::Active => gate.lease_active = true,
        LeaseFileState::Unreadable => gate.untrusted = Some("host-state-unreadable"),
    }
    if gate.untrusted.is_none() {
        if snapshot.host_stopped {
            gate.untrusted = Some("host-offline");
        } else if snapshot.host_error {
            gate.untrusted = Some("host-state-unreadable");
        } else if !snapshot.host_running || !snapshot.host_cmd_present || !snapshot.sessions_loaded {
            gate.untrusted = Some("host-state-unknown");
        } else {
            match snapshot.sessions_updated_at {
                None => gate.untrusted = Some("host-snapshot-missing"),
                Some(updated_at) if snapshot.now - updated_at > HOST_SNAPSHOT_TTL_S => {
                    gate.untrusted = Some("host-snapshot-stale");
                }
                Some(_) => {}
            }
        }
    }
    match snapshot.active_ops {
        ActiveOpsState::Empty => {}
        ActiveOpsState::Present => gate.active_operations = true,
        ActiveOpsState::Unreadable => {
            if gate.untrusted.is_none() {
                gate.untrusted = Some("host-state-unreadable");
            }
        }
    }
    gate
}

/// 用当前 State 与磁盘共享文件计算活动门（Host 模式下 Host 未确认/离线/陈旧/读取失败都不算空闲）。
pub(crate) fn activity_of(s: &State) -> Activity {
    let mut activity = activity_from(
        crate::flash::flashing_now(s),
        s.debug_pending.is_some() || s.debug_confirm.is_some(),
        &s.host_sessions,
        !s.host_subscriptions.is_empty(),
    );
    if s.host_mode {
        activity.host = host_gate_from(HostGateSnapshot {
            host_mode: true,
            host_running: s.host_running,
            host_stopped: s.host_stopped,
            host_error: s.host_error.is_some(),
            host_cmd_present: s.host_cmd.is_some(),
            sessions_loaded: s.host_sessions_loaded,
            sessions_updated_at: s.host_sessions_updated_at,
            now: s.now,
            lease: read_lease_state_at(&activity_lease_path()),
            active_ops: read_active_operations_state_at(&host_active_operations_path()),
        });
    }
    activity
}

/// 更新空闲门：Host 连续静默时定期刷新会话快照，避免把陈旧快照当成空闲。
fn refresh_host_snapshot(s: &mut State, now: f64) {
    if !s.host_mode || !s.host_running || s.host_stopped || s.host_error.is_some() {
        return;
    }
    let stale = match s.host_sessions_updated_at {
        None => true,
        Some(updated_at) => now - updated_at >= HOST_SNAPSHOT_REFRESH_S,
    };
    if !stale || now < s.host_sessions_refresh_at {
        return;
    }
    let sent = s
        .host_cmd
        .as_ref()
        .is_some_and(|tx| tx.try_send(HostCommand::RefreshSessions).is_ok());
    if sent {
        s.host_sessions_refresh_seq = s.host_sessions_refresh_seq.wrapping_add(1);
        s.host_sessions_refresh_at = now + 2.0;
    }
}

/// 硬件操作门的纯判定：安装/回滚期间（或共享租约占用/不可读）拒绝新的写控制/烧录/调试/采集。
pub(crate) fn hardware_block_from(
    phase: Phase,
    host_mode: bool,
    lease: LeaseFileState,
) -> Option<&'static str> {
    if matches!(phase, Phase::Applying | Phase::RollbackFailed) {
        return Some(UPDATE_IN_PROGRESS_REASON);
    }
    if host_mode && matches!(lease, LeaseFileState::Active | LeaseFileState::Unreadable) {
        return Some(UPDATE_IN_PROGRESS_REASON);
    }
    None
}

/// Rune 侧共同活动门：覆盖整个安装/回滚 worker 期间与共享租约文件；回滚完成后才放开。
pub(crate) fn hardware_update_block_reason(s: &State) -> Option<&'static str> {
    let lease = if s.host_mode {
        read_lease_state_at(&activity_lease_path())
    } else {
        LeaseFileState::Absent
    };
    hardware_block_from(s.update.status.phase, s.host_mode, lease)
}

/// 生产更新配置门：发布 feed/签名清单/固定公钥交付前返回禁用原因。
pub(crate) fn production_gate() -> Result<(), &'static str> {
    if PRODUCTION_UPDATE_CONFIGURED {
        Ok(())
    } else {
        Err(PRODUCTION_UPDATE_DISABLED_REASON)
    }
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
                    Phase::Applied if outcome.ok => {
                        let applied = outcome.version.clone().unwrap_or_default();
                        self.status.rolled_back = false;
                        self.status.rollback_invoked = false;
                        if !applied.is_empty() {
                            self.status.current_version = applied.clone();
                            self.status.available_version = applied.clone();
                            self.status.applied_version = Some(applied);
                        }
                        Phase::Applied
                    }
                    Phase::RolledBack => {
                        self.status.rolled_back = true;
                        self.status.rollback_invoked = outcome.rollback_invoked;
                        if let Some(version) = outcome.current_version.clone() {
                            self.status.current_version = version;
                        }
                        Phase::RolledBack
                    }
                    Phase::RollbackFailed => {
                        self.status.rolled_back = false;
                        self.status.rollback_invoked = outcome.rollback_invoked;
                        Phase::RollbackFailed
                    }
                    Phase::Deferred => {
                        self.status.deferred_reason = Some(match outcome.reason.as_str() {
                            "host-operation-in-progress" => "host-operation-in-progress",
                            UPDATE_IN_PROGRESS_REASON => UPDATE_IN_PROGRESS_REASON,
                            _ => "deferred-activity-busy",
                        });
                        Phase::Ready
                    }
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
                    // runner 判定忙碌/在途操作/租约占用时保持 Ready，由下一拍复评（fail-closed 不执行）。
                    self.status.phase = Phase::Ready;
                    self.status.deferred_reason = Some(match outcome.reason.as_str() {
                        "host-operation-in-progress" => "host-operation-in-progress",
                        UPDATE_IN_PROGRESS_REASON
                        | "update-lease-invalid"
                        | "update-lease-unreadable"
                        | "update-lease-lock-busy" => UPDATE_IN_PROGRESS_REASON,
                        _ => "deferred-activity-busy",
                    });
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
    if let Err(reason) = production_gate() {
        s.update.enabled = false;
        s.update.status = Status::default();
        s.update.status.phase = Phase::Unavailable;
        s.update.status.reason = reason.to_string();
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
    refresh_host_snapshot(s, now);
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

    fn fresh_snapshot() -> HostGateSnapshot {
        HostGateSnapshot {
            host_mode: true,
            host_running: true,
            host_stopped: false,
            host_error: false,
            host_cmd_present: true,
            sessions_loaded: true,
            sessions_updated_at: Some(100.0),
            now: 100.0,
            lease: LeaseFileState::Absent,
            active_ops: ActiveOpsState::Empty,
        }
    }

    #[test]
    fn host_gate_rejects_unknown_offline_stale_unreadable_and_in_flight_operations() {
        let fresh = host_gate_from(fresh_snapshot());
        assert_eq!(fresh, HostGate::default());
        assert!(Activity { host: fresh, ..Activity::default() }.is_idle());

        let missing_channel = host_gate_from(HostGateSnapshot {
            host_cmd_present: false,
            ..fresh_snapshot()
        });
        assert_eq!(missing_channel.untrusted, Some("host-state-unknown"));
        assert!(!missing_channel.is_idle());

        let not_loaded = host_gate_from(HostGateSnapshot {
            sessions_loaded: false,
            ..fresh_snapshot()
        });
        assert_eq!(not_loaded.untrusted, Some("host-state-unknown"));

        let offline = host_gate_from(HostGateSnapshot {
            host_stopped: true,
            host_running: false,
            ..fresh_snapshot()
        });
        assert_eq!(offline.untrusted, Some("host-offline"));

        let read_failure = host_gate_from(HostGateSnapshot {
            host_error: true,
            ..fresh_snapshot()
        });
        assert_eq!(read_failure.untrusted, Some("host-state-unreadable"));

        let missing_snapshot = host_gate_from(HostGateSnapshot {
            sessions_updated_at: None,
            ..fresh_snapshot()
        });
        assert_eq!(missing_snapshot.untrusted, Some("host-snapshot-missing"));

        let stale = host_gate_from(HostGateSnapshot {
            now: 100.0 + HOST_SNAPSHOT_TTL_S + 0.5,
            ..fresh_snapshot()
        });
        assert_eq!(stale.untrusted, Some("host-snapshot-stale"));

        let unreadable_lease = host_gate_from(HostGateSnapshot {
            lease: LeaseFileState::Unreadable,
            ..fresh_snapshot()
        });
        assert_eq!(unreadable_lease.untrusted, Some("host-state-unreadable"));

        let unreadable_active = host_gate_from(HostGateSnapshot {
            active_ops: ActiveOpsState::Unreadable,
            ..fresh_snapshot()
        });
        assert_eq!(unreadable_active.untrusted, Some("host-state-unreadable"));

        let active_lease = host_gate_from(HostGateSnapshot {
            lease: LeaseFileState::Active,
            ..fresh_snapshot()
        });
        assert_eq!(active_lease.untrusted, None);
        assert!(active_lease.lease_active);
        assert!(!active_lease.is_idle());

        let old_operation = host_gate_from(HostGateSnapshot {
            active_ops: ActiveOpsState::Present,
            ..fresh_snapshot()
        });
        assert_eq!(old_operation.untrusted, None);
        assert!(old_operation.active_operations);
        assert!(!old_operation.is_idle());
    }

    #[test]
    fn activity_defers_for_untrusted_host_or_pending_operation_and_resumes_when_settled() {
        let untrusted = Activity {
            host: host_gate_from(HostGateSnapshot {
                host_stopped: true,
                host_running: false,
                ..fresh_snapshot()
            }),
            ..Activity::default()
        };
        assert_eq!(untrusted.postpone_reason(), Some("host-offline"));
        assert_eq!(next_action(Phase::Ready, untrusted), Action::Defer);

        let stale = Activity {
            host: host_gate_from(HostGateSnapshot {
                now: 100.0 + HOST_SNAPSHOT_TTL_S + 1.0,
                ..fresh_snapshot()
            }),
            ..Activity::default()
        };
        assert_eq!(stale.postpone_reason(), Some("host-snapshot-stale"));
        assert_eq!(next_action(Phase::Ready, stale), Action::Defer);

        let pending = Activity {
            host: host_gate_from(HostGateSnapshot {
                active_ops: ActiveOpsState::Present,
                ..fresh_snapshot()
            }),
            ..Activity::default()
        };
        assert_eq!(pending.postpone_reason(), Some("host-operation-in-progress"));
        assert_eq!(next_action(Phase::Ready, pending), Action::Defer);

        let lease = Activity {
            host: host_gate_from(HostGateSnapshot {
                lease: LeaseFileState::Active,
                ..fresh_snapshot()
            }),
            ..Activity::default()
        };
        assert_eq!(lease.postpone_reason(), Some("update-in-progress"));
        assert_eq!(next_action(Phase::Ready, lease), Action::Defer);

        // 旧操作延迟结算后（台账清空、快照仍新鲜）恢复 Apply。
        let settled = Activity {
            host: host_gate_from(HostGateSnapshot {
                active_ops: ActiveOpsState::Empty,
                ..fresh_snapshot()
            }),
            ..Activity::default()
        };
        assert!(settled.is_idle());
        assert_eq!(settled.postpone_reason(), None);
        assert_eq!(next_action(Phase::Ready, settled), Action::Apply);
    }

    #[test]
    fn shared_activity_files_parse_fail_closed() {
        assert_eq!(
            parse_lease_state(r#"{"schemaVersion":1,"product":"Skylight","state":"applying"}"#),
            LeaseFileState::Active
        );
        assert_eq!(
            parse_lease_state(r#"{"schemaVersion":1,"product":"Skylight","state":"rolling-back"}"#),
            LeaseFileState::Active
        );
        assert_eq!(
            parse_lease_state(r#"{"schemaVersion":1,"product":"Skylight","state":"recovering"}"#),
            LeaseFileState::Active
        );
        assert_eq!(parse_lease_state("{not-json"), LeaseFileState::Unreadable);
        assert_eq!(
            parse_lease_state(r#"{"schemaVersion":1,"product":"Skylight","state":"other"}"#),
            LeaseFileState::Unreadable
        );
        assert_eq!(parse_lease_state(r#"{"schemaVersion":1}"#), LeaseFileState::Unreadable);

        assert_eq!(
            parse_active_operations_state(r#"{"schemaVersion":1,"operations":[]}"#),
            ActiveOpsState::Empty
        );
        assert_eq!(
            parse_active_operations_state(r#"{"schemaVersion":1,"operations":[{"token":"t"}]}"#),
            ActiveOpsState::Present
        );
        assert_eq!(
            parse_active_operations_state(r#"{"schemaVersion":1}"#),
            ActiveOpsState::Unreadable
        );
        assert_eq!(parse_active_operations_state("broken"), ActiveOpsState::Unreadable);
        let missing = std::env::temp_dir()
            .join(format!("skylight-update-missing-{}", std::process::id()))
            .join("activity-lease.json");
        assert_eq!(read_lease_state_at(&missing), LeaseFileState::Absent);
    }

    #[test]
    fn applying_and_rollback_phases_block_hardware_operations_until_released() {
        for phase in [Phase::Applying, Phase::RollbackFailed] {
            assert_eq!(
                hardware_block_from(phase, false, LeaseFileState::Absent),
                Some(UPDATE_IN_PROGRESS_REASON)
            );
        }
        assert_eq!(
            hardware_block_from(Phase::Applied, true, LeaseFileState::Active),
            Some(UPDATE_IN_PROGRESS_REASON)
        );
        assert_eq!(
            hardware_block_from(Phase::Applied, true, LeaseFileState::Unreadable),
            Some(UPDATE_IN_PROGRESS_REASON)
        );
        assert_eq!(
            hardware_block_from(Phase::RolledBack, true, LeaseFileState::Absent),
            None
        );
        assert_eq!(
            hardware_block_from(Phase::Ready, false, LeaseFileState::Active),
            None
        );

        let mut state = State::default();
        state.update.status.phase = Phase::Applying;
        assert_eq!(
            hardware_update_block_reason(&state),
            Some(UPDATE_IN_PROGRESS_REASON)
        );
        state.update.status.phase = Phase::RollbackFailed;
        assert_eq!(
            hardware_update_block_reason(&state),
            Some(UPDATE_IN_PROGRESS_REASON)
        );
        state.update.status.phase = Phase::RolledBack;
        assert_eq!(hardware_update_block_reason(&state), None);
    }

    #[test]
    fn production_update_stays_explicitly_disabled_until_feed_and_key_are_delivered() {
        assert!(!PRODUCTION_UPDATE_CONFIGURED);
        assert_eq!(production_gate(), Err("production-update-not-configured"));
        assert_eq!(PRODUCTION_UPDATE_DISABLED_REASON, "production-update-not-configured");
    }

    #[test]
    fn check_outcome_reports_recovered_apply_rollback_and_deferred_reasons() {
        let mut update = Update::default();
        update.apply_outcome(
            WorkerKind::Check,
            RunnerOutcome {
                status: Phase::Applied,
                ok: true,
                reason: String::new(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.6.0".to_string()),
                rollback_invoked: false,
            },
            1.0,
        );
        assert_eq!(update.status.phase, Phase::Applied);
        assert_eq!(update.status.applied_version.as_deref(), Some("0.6.0"));
        assert_eq!(update.status.current_version, "0.6.0");

        let mut rolled = Update::default();
        rolled.apply_outcome(
            WorkerKind::Check,
            RunnerOutcome {
                status: Phase::RolledBack,
                ok: false,
                reason: "update-transaction-recovered".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: Some("0.5.0".to_string()),
                rollback_invoked: true,
            },
            2.0,
        );
        assert_eq!(rolled.status.phase, Phase::RolledBack);
        assert!(rolled.status.rolled_back);
        assert!(rolled.status.rollback_invoked);
        assert_eq!(rolled.status.current_version, "0.5.0");

        let mut deferred = Update::default();
        deferred.apply_outcome(
            WorkerKind::Apply,
            RunnerOutcome {
                status: Phase::Deferred,
                ok: true,
                reason: "host-operation-in-progress".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: None,
                rollback_invoked: false,
            },
            3.0,
        );
        assert_eq!(deferred.status.phase, Phase::Ready);
        assert_eq!(deferred.status.deferred_reason, Some("host-operation-in-progress"));

        deferred.apply_outcome(
            WorkerKind::Apply,
            RunnerOutcome {
                status: Phase::Deferred,
                ok: true,
                reason: "update-in-progress".to_string(),
                version: Some("0.6.0".to_string()),
                current_version: None,
                rollback_invoked: false,
            },
            4.0,
        );
        assert_eq!(deferred.status.deferred_reason, Some("update-in-progress"));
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
