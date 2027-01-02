//! 逻辑分析仪真实 Host 数据源客户端与异步工作线程（item 346 P7，仅 Rune 端）。
//!
//! 关键约束：
//! - 严禁 Mock 回退：无会话/模块未启用/权限拒绝/通信失败一律显式不可用；
//! - 项目身份校验：发起前拒绝空值、空白、控制字符、`uncategorized`；
//! - Host `logic.session open` 返回的 `snapshot()` 不回显 `projectKey`，客户端保留已校验的
//!   请求 `projectKey`（绝不写回空串覆盖，避免 STOP 在本地校验失败）；
//! - 人机权限与审计边界：默认固定 `client.kind = "shell"`，绝不伪造 `kind: "mcp"` 注册
//!   项目令牌绕过 Host `authorizeHostAction`（当前 Host `logic-service.js` 要求
//!   `scope.level === "project"`，而 root token 为 `global`，此后端缺口显式呈现为
//!   `logic/authorization-denied`）；
//! - 异步不阻塞：普通命令（list/open/close/status/config/start/read）与 `stop`
//!   使用**两条独立线程与有界通道**；`stop` 不携带前置条件（expectedDeviceRef/leaseId/
//!   revision），任何慢请求或 `run_commands` 阻塞都不会阻塞 `stop` 提交；
//! - 乱序与迟到屏障：按 `(request_id, project_key, session_id, stop_seq)` 严格过滤；
//!   `stop` 超时/失败/未确认置 `CaptureLifecycle::Unknown` 与 `dirty = true`，
//!   任何在 `stop` 之前发出的晚到 `Started(Ok)` / `Status(Ok)` / `Configured(Ok)` /
//!   `Samples(Ok)` 都不得清掉 `Unknown`/`dirty`；只有新发起的只读 `status` 对账
//!   确认干净非运行态才可恢复；
//! - 采样完整性：完整解析 Host `rate`（`source`/`known`/`calibrated`/`precise`/`hz`）、
//!   `capture.breaks[]` / `breaksOverflow` / `firstDroppedOffsetBytes`、
//!   `integrity.badFrames` / `flags(TIMEOUT)` / `leftoverBytes`、`eof` / `sampleStart`，
//!   严格拒绝非法样本元素、显式记录 16-bit 奇尾字节，绝不静默丢弃或伪造线性时间轴。

#![allow(dead_code)]

use base64::Engine as _;
use std::sync::mpsc::{self, SyncSender};
use std::thread;
use std::time::Duration;

use crate::bench::validate_project_key_strict;
use crate::bench_live::HostTarget;
use crate::host_source::{Json, http_request_with, json_escape, parse_json_strict};
use crate::logic_analyzer::{
    CaptureGap, CaptureMode, ClockSource, ConnectionState, DEFAULT_CHANNEL_NAMES,
    HardwareCounters, LogicCapture, LogicWidth, RateInfo,
};

pub const LOGIC_RPC_ENDPOINT: &str = "/rpc";
pub const LOGIC_CMD_TIMEOUT: Duration = Duration::from_secs(10);
pub const LOGIC_STOP_TIMEOUT: Duration = Duration::from_secs(6);
/// 对齐 Host `host/logic-contract.js` 的 `LOGIC_LIMITS.maxPageBytes = 16384`。
pub const LOGIC_MAX_PAGE_BYTES: u32 = 16_384;
const PAGE_NOT_EOF_REASON: &str = "分页未结束（eof=false）";

pub const LA_STAT_FLAG_TIMEOUT: u64 = 1 << 1;
pub const LA_STAT_FLAG_OVR: u64 = 1 << 2;
pub const LA_STAT_FLAG_DMA_ERR: u64 = 1 << 3;

pub const CODE_MODULE_DISABLED: &str = "logic-module-disabled";
pub const CODE_AUTH_DENIED: &str = "logic/authorization-denied";
pub const CODE_AUDIT_UNAVAILABLE: &str = "logic/audit-unavailable";
pub const CODE_STATE_UNKNOWN: &str = "logic/state-unknown";
pub const CODE_SCOPE_REQUIRED: &str = "logic/scope-required";
pub const CODE_INVALID_RESPONSE: &str = "logic/invalid-response";
pub const CODE_TIMEOUT: &str = "logic/timeout";
pub const CODE_TRANSPORT: &str = "host/transport";
pub const CODE_QUEUE_FULL: &str = "window/busy";

/// 结构化逻辑分析仪错误/不可用原因。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicLiveError {
    pub code: String,
    pub reason: String,
    pub message: String,
    pub executed: Option<bool>,
    pub outcome: Option<String>,
}

impl LogicLiveError {
    pub fn new(
        code: impl Into<String>,
        reason: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            reason: reason.into(),
            message: message.into(),
            executed: None,
            outcome: None,
        }
    }

    pub fn is_unavailable_gap(&self) -> bool {
        matches!(
            self.code.as_str(),
            CODE_MODULE_DISABLED | CODE_AUTH_DENIED | CODE_AUDIT_UNAVAILABLE | "logic/unsupported"
        ) || self.reason == "logic-module-disabled"
            || self.reason == "token-scope-required"
            || self.reason == "logic-service-unavailable"
    }

    pub fn is_uncertain_stop(&self) -> bool {
        self.outcome.as_deref() == Some("unknown")
            || self.code == CODE_STATE_UNKNOWN
            || self.code == CODE_TIMEOUT
            || self.code == CODE_TRANSPORT
            || self.executed != Some(false)
    }
}

/// 逻辑分析仪会话抓取生命周期（`Unknown` 必须显式显示“未知”并禁止盲写）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureLifecycle {
    Idle,
    BurstRunning,
    BurstDone,
    Streaming,
    StreamStopped,
    Stopping,
    Unknown,
    Error,
}

impl CaptureLifecycle {
    pub fn from_host_state(state: &str) -> Self {
        match state {
            "idle" => Self::Idle,
            "burst_running" => Self::BurstRunning,
            "burst_done" => Self::BurstDone,
            "streaming" => Self::Streaming,
            "stream_stopped" => Self::StreamStopped,
            "error" => Self::Error,
            _ => Self::Unknown,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Idle => "空闲",
            Self::BurstRunning => "突发采集中",
            Self::BurstDone => "突发完成",
            Self::Streaming => "流式采集中",
            Self::StreamStopped => "已停止",
            Self::Stopping => "正在停止",
            Self::Unknown => "未知",
            Self::Error => "异常",
        }
    }
}

/// 真实 Host 设备发现项。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicDeviceSummary {
    pub device_ref: String,
    pub stable_id: String,
    pub serial_number: String,
    pub profile: String,
}

/// 真实 Host 会话摘要。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicSessionSummary {
    pub session_id: String,
    pub device_ref: String,
    pub project_key: String,
    pub capture_state: CaptureLifecycle,
    pub dirty: bool,
    pub lease_id: Option<String>,
    pub revision: u64,
    pub generation: u64,
}

/// `config` / `start_burst` / `start_stream` 返回的 CAS 版本与状态确认。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicControlAck {
    pub session_id: Option<String>,
    pub capture_state: Option<CaptureLifecycle>,
    pub dirty: Option<bool>,
    pub revision: Option<u64>,
    pub generation: Option<u64>,
    pub lease_id: Option<String>,
    pub capture_id: Option<String>,
}

/// `logic.session list` 返回。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicListSnapshot {
    pub devices: Vec<LogicDeviceSummary>,
    pub sessions: Vec<LogicSessionSummary>,
    pub invalid_device_count: u64,
}

/// `logic.session status` 对账结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicStatusSnapshot {
    pub session_id: String,
    pub capture_state: CaptureLifecycle,
    pub dirty: bool,
    pub revision: u64,
    pub generation: u64,
    pub lease_id: Option<String>,
    pub capture_id: Option<String>,
    pub complete: Option<bool>,
    pub reconciled: bool,
}

/// `logic.capture stop` 结果（只有 `confirmed_stopped == true` 才能宣称已停止）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicStopResult {
    pub session_id: String,
    pub capture_state: CaptureLifecycle,
    pub dirty: bool,
    pub revision: Option<u64>,
    pub generation: Option<u64>,
    pub lease_id: Option<String>,
    pub confirmed_stopped: bool,
}

/// `logic.read samples` 解析后的分页结果（携带可直接进入 `LogicAnalyzerState` 的 `LogicCapture`）。
#[derive(Clone, Debug)]
pub struct LogicSamplesPage {
    pub session_id: String,
    pub capture_id: String,
    pub generation: u64,
    pub revision: u64,
    pub offset_bytes: u64,
    pub sample_start: usize,
    pub leftover_bytes: u64,
    pub eof: bool,
    pub next_offset: Option<u64>,
    pub next_cursor: Option<String>,
    /// 当前分页（含历史页）是否已满足完整条件（非尾页 `eof=false` 时必为 `false`）。
    pub complete: bool,
    /// Host 捕获级完整性（不含当前页 `eof` 门控，供跨页合并使用）。
    pub capture_complete: bool,
    /// Host `capture.status.samples_captured` 是否显式返回。
    pub reported_count_explicit: bool,
    pub capture: LogicCapture,
}

/// 逻辑分析仪普通请求（与 `stop` 通道物理隔离）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LogicLiveOp {
    SessionList { project_key: String },
    SessionOpen {
        project_key: String,
        device_ref: Option<String>,
        stable_id: Option<String>,
        serial_number: Option<String>,
    },
    SessionClose {
        project_key: String,
        session_id: String,
    },
    SessionStatus {
        project_key: String,
        session_id: String,
        refresh: bool,
    },
    CaptureConfig {
        project_key: String,
        session_id: String,
        width: u8,
        clk_src: u8,
        sample_count: u32,
        flags: u8,
        clk_param: u32,
        pattern_mask: u16,
        expected_device_ref: Option<String>,
        lease_id: Option<String>,
        revision: Option<u64>,
    },
    CaptureStartBurst {
        project_key: String,
        session_id: String,
        expected_device_ref: Option<String>,
        lease_id: Option<String>,
        revision: Option<u64>,
    },
    CaptureStartStream {
        project_key: String,
        session_id: String,
        expected_device_ref: Option<String>,
        lease_id: Option<String>,
        revision: Option<u64>,
    },
    ReadSamples {
        project_key: String,
        session_id: String,
        capture_id: Option<String>,
        generation: Option<u64>,
        cursor: Option<String>,
        offset_bytes: Option<u64>,
        limit: Option<u32>,
    },
}

/// 独立 `stop` 请求：永不携带前置条件（expectedDeviceRef/leaseId/revision）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LogicStopRequest {
    pub stop_seq: u64,
    pub project_key: String,
    pub session_id: String,
}

#[derive(Clone, Debug)]
pub enum LogicLiveResult {
    Listed(Result<LogicListSnapshot, LogicLiveError>),
    Opened(Result<LogicSessionSummary, LogicLiveError>),
    Closed(Result<String, LogicLiveError>),
    Status(Result<LogicStatusSnapshot, LogicLiveError>),
    Configured(Result<LogicControlAck, LogicLiveError>),
    Started(Result<LogicControlAck, LogicLiveError>),
    Samples(Result<LogicSamplesPage, LogicLiveError>),
    Stopped(Result<LogicStopResult, LogicLiveError>),
}

#[derive(Clone, Debug)]
pub struct LogicLiveEvent {
    pub request_id: u64,
    pub is_stop: bool,
    pub project_key: Option<String>,
    pub session_id: Option<String>,
    pub result: LogicLiveResult,
}

/// UI 侧实时逻辑状态机（生产默认 `Unavailable`，绝不使用 Mock）。
#[derive(Clone, Debug)]
pub struct LogicLiveState {
    pub active_session_id: Option<String>,
    pub device_ref: Option<String>,
    pub project_key: Option<String>,
    pub lease_id: Option<String>,
    pub revision: u64,
    pub generation: u64,
    pub capture_state: CaptureLifecycle,
    pub dirty: bool,
    pub devices: Vec<LogicDeviceSummary>,
    pub sessions: Vec<LogicSessionSummary>,
    pub unavailable: Option<LogicLiveError>,
    pub last_error: Option<LogicLiveError>,
    pub last_status_note: Option<String>,
    pub latest_capture: Option<LogicCapture>,
    /// 当前分页累积状态（同 captureId + generation 时追加，避免丢掉首页数据）。
    pub active_capture_id: Option<String>,
    pub next_offset: Option<u64>,
    pub next_cursor: Option<String>,
    pub eof: bool,
    pub capture_complete_so_far: bool,
    pub capture_reported_explicit: bool,
    /// 请求与乱序/迟到屏障。
    pub cmd_request_seq: u64,
    pub latest_applied_cmd_id: u64,
    pub min_cmd_id_after_stop: u64,
    pub stop_seq: u64,
    pub applied_stop_seq: u64,
    pub pending_stop: bool,
    /// 选中会话/项目变更代次（用于失效旧会话的在途响应）。
    pub session_epoch: u64,
    /// 当前在途 `logic.session open` 的已校验上下文（用于兼容旧版 Host `open` 省略 `projectKey`）。
    /// 仅当请求 ID、项目键与代次完全匹配且未过期时才允许沿用已验证上下文。
    pub pending_open_request_id: Option<u64>,
    pub pending_open_project_key: Option<String>,
    pub pending_open_epoch: Option<u64>,
    /// 生产 UI 下一次抓取配置（8/16-bit、TIM4/External、样本数）。
    pub ui_width: u8,
    pub ui_clk_src: u8,
    pub ui_sample_count: u32,
}

impl Default for LogicLiveState {
    fn default() -> Self {
        Self::unavailable(LogicLiveError::new(
            CODE_AUTH_DENIED,
            "not-connected",
            "尚未连接真实 Host 逻辑分析仪会话（生产模式禁止 Mock 回退）",
        ))
    }
}

impl LogicLiveState {
    pub fn unavailable(err: LogicLiveError) -> Self {
        Self {
            active_session_id: None,
            device_ref: None,
            project_key: None,
            lease_id: None,
            revision: 0,
            generation: 0,
            capture_state: CaptureLifecycle::Unknown,
            dirty: false,
            devices: Vec::new(),
            sessions: Vec::new(),
            unavailable: Some(err),
            last_error: None,
            last_status_note: None,
            latest_capture: None,
            active_capture_id: None,
            next_offset: None,
            next_cursor: None,
            eof: false,
            capture_complete_so_far: false,
            capture_reported_explicit: false,
            cmd_request_seq: 0,
            latest_applied_cmd_id: 0,
            min_cmd_id_after_stop: 0,
            stop_seq: 0,
            applied_stop_seq: 0,
            pending_stop: false,
            session_epoch: 0,
            pending_open_request_id: None,
            pending_open_project_key: None,
            pending_open_epoch: None,
            ui_width: 8,
            ui_clk_src: 1,
            ui_sample_count: 1024,
        }
    }

    pub fn is_active_for(&self, selected_session_id: Option<&str>) -> bool {
        match (self.active_session_id.as_deref(), selected_session_id) {
            (Some(active), Some(selected)) => active == selected,
            _ => false,
        }
    }

    /// 切换项目时重置会话、分页与旧请求屏障，防止跨项目晚到响应污染状态。
    pub fn set_project_key(&mut self, project_key: &str) {
        if self.project_key.as_deref() == Some(project_key) {
            return;
        }
        self.project_key = if project_key.is_empty() {
            None
        } else {
            Some(project_key.to_string())
        };
        self.active_session_id = None;
        self.device_ref = None;
        self.lease_id = None;
        self.revision = 0;
        self.generation = 0;
        self.capture_state = CaptureLifecycle::Unknown;
        self.dirty = false;
        self.devices.clear();
        self.sessions.clear();
        self.latest_capture = None;
        self.active_capture_id = None;
        self.next_offset = None;
        self.next_cursor = None;
        self.eof = false;
        self.capture_complete_so_far = false;
        self.capture_reported_explicit = false;
        self.pending_stop = false;
        self.min_cmd_id_after_stop = self.cmd_request_seq;
        self.latest_applied_cmd_id = self.cmd_request_seq;
        self.pending_open_request_id = None;
        self.pending_open_project_key = None;
        self.pending_open_epoch = None;
        self.session_epoch = self.session_epoch.saturating_add(1);
    }

    pub fn next_cmd_request_id(&mut self) -> u64 {
        self.cmd_request_seq = self.cmd_request_seq.saturating_add(1);
        self.cmd_request_seq
    }

    /// 登记一次已校验项目上下文的 `logic.session open` 请求，返回唯一 `request_id`。
    /// 旧版 Host 的 `open` 响应省略 `projectKey` 时，只有与本上下文完全匹配且未过期的响应才会被接受。
    pub fn next_open_request(&mut self, project_key: &str) -> u64 {
        let req_id = self.next_cmd_request_id();
        self.pending_open_request_id = Some(req_id);
        self.pending_open_project_key = Some(project_key.to_string());
        self.pending_open_epoch = Some(self.session_epoch);
        req_id
    }

    pub fn next_stop_request(&mut self, project_key: &str, session_id: &str) -> LogicStopRequest {
        self.stop_seq = self.stop_seq.saturating_add(1);
        self.pending_stop = true;
        self.capture_state = CaptureLifecycle::Stopping;
        // 屏障：所有在此 STOP 之前或同时发出的普通命令都不得在晚到时洗掉 Unknown/dirty。
        self.min_cmd_id_after_stop = self.cmd_request_seq;
        LogicStopRequest {
            stop_seq: self.stop_seq,
            project_key: project_key.to_string(),
            session_id: session_id.to_string(),
        }
    }

    fn matches_project(&self, ev_project: Option<&str>) -> bool {
        match (self.project_key.as_deref(), ev_project) {
            (Some(current), Some(incoming)) => current == incoming,
            (Some(_), None) => false,
            (None, _) => true,
        }
    }

    fn matches_active_session(&self, ev_session: Option<&str>) -> bool {
        match (self.active_session_id.as_deref(), ev_session) {
            (Some(active), Some(incoming)) => active == incoming,
            _ => false,
        }
    }

    fn blocked_by_stop_barrier(&self, request_id: u64) -> bool {
        // 永久屏障：凡在最近一次 STOP 或切项目之前/同时发出的命令（<= min_cmd_id_after_stop），
        // 即使 STOP 已确认成功清掉了 pending_stop / Unknown / dirty，晚到时也一律拒绝。
        request_id <= self.min_cmd_id_after_stop
    }

    fn update_capture(&mut self, generation: Option<u64>, id: Option<&str>) {
        let generation = generation.unwrap_or(self.generation);
        if generation == self.generation
            && (id.is_none() || id == self.active_capture_id.as_deref())
        {
            return;
        }
        self.generation = generation;
        self.active_capture_id = id.map(str::to_owned);
        self.latest_capture = None;
        self.next_cursor = None;
        self.next_offset = None;
        self.eof = false;
        self.capture_complete_so_far = false;
        self.capture_reported_explicit = false;
    }

    fn apply_control_ack(&mut self, ack: &LogicControlAck) {
        if let Some(rev) = ack.revision {
            self.revision = rev;
        }
        self.update_capture(ack.generation, ack.capture_id.as_deref());
        if let Some(lease) = &ack.lease_id {
            self.lease_id = Some(lease.clone());
        }
    }

    /// 供主线程消费异步事件；返回 `true` 表示事件被接受并应用，`false` 表示过期/错配已丢弃。
    pub fn apply_event(&mut self, ev: LogicLiveEvent) -> bool {
        if ev.is_stop {
            if !self.matches_project(ev.project_key.as_deref()) {
                return false;
            }
            if !self.matches_active_session(ev.session_id.as_deref()) {
                return false;
            }
            if ev.request_id <= self.applied_stop_seq || ev.request_id < self.stop_seq {
                return false;
            }
            self.applied_stop_seq = ev.request_id;
            self.pending_stop = false;
            match ev.result {
                LogicLiveResult::Stopped(Ok(stopped)) if stopped.confirmed_stopped => {
                    if let Some(rev) = stopped.revision {
                        self.revision = rev;
                    }
                    if let Some(generation) = stopped.generation {
                        self.update_capture(Some(generation), None);
                    }
                    if let Some(lease) = stopped.lease_id {
                        self.lease_id = Some(lease);
                    }
                    self.capture_state = stopped.capture_state;
                    self.dirty = stopped.dirty;
                    // STOP 确认后仍锁死此前全部在途命令，防止晚到 Started/Status 覆盖 StreamStopped。
                    self.latest_applied_cmd_id =
                        self.latest_applied_cmd_id.max(self.min_cmd_id_after_stop);
                    self.last_error = None;
                    self.last_status_note = Some(format!(
                        "STOP 已确认：{}",
                        self.capture_state.label()
                    ));
                }
                LogicLiveResult::Stopped(Ok(stopped)) => {
                    if let Some(rev) = stopped.revision {
                        self.revision = rev;
                    }
                    if let Some(generation) = stopped.generation {
                        self.update_capture(Some(generation), None);
                    }
                    // 未确认已停止：强制按未知态处理，禁止显示“已停止”。
                    self.capture_state = CaptureLifecycle::Unknown;
                    self.dirty = true;
                    self.min_cmd_id_after_stop = self.cmd_request_seq.max(self.min_cmd_id_after_stop);
                    self.latest_applied_cmd_id =
                        self.latest_applied_cmd_id.max(self.min_cmd_id_after_stop);
                    self.last_status_note = Some("STOP 未确认，当前状态未知，请执行 status 对账".to_string());
                }
                LogicLiveResult::Stopped(Err(err)) => {
                    self.capture_state = CaptureLifecycle::Unknown;
                    self.dirty = true;
                    self.min_cmd_id_after_stop = self.cmd_request_seq.max(self.min_cmd_id_after_stop);
                    self.latest_applied_cmd_id =
                        self.latest_applied_cmd_id.max(self.min_cmd_id_after_stop);
                    self.last_status_note = Some(format!(
                        "STOP 失败，当前状态未知（{}）：{} — 请执行 status 对账",
                        err.code, err.message
                    ));
                    self.last_error = Some(err);
                }
                _ => return false,
            }
            return true;
        }

        if !self.matches_project(ev.project_key.as_deref()) {
            return false;
        }
        // 严格 <=：拦截旧命令、同 ID 重复回放，以及切出又切回同项目时边界上刚发出的旧 ID。
        if ev.request_id <= self.latest_applied_cmd_id {
            return false;
        }

        match ev.result {
            LogicLiveResult::Listed(Ok(list)) => {
                self.latest_applied_cmd_id = ev.request_id;
                if self.project_key.is_none() {
                    self.project_key = ev.project_key;
                }
                self.unavailable = None;
                self.last_error = None;
                self.devices = list.devices;
                self.sessions = list.sessions;
                true
            }
            LogicLiveResult::Listed(Err(err)) => {
                self.latest_applied_cmd_id = ev.request_id;
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Opened(Ok(session)) => {
                if self.pending_stop {
                    return false;
                }
                let Some(ev_project) = ev.project_key.as_deref() else {
                    return false;
                };
                if validate_project_key(ev_project).is_err() {
                    return false;
                }
                let current_project = match self.project_key.as_deref() {
                    Some(p) if p == ev_project => p,
                    _ => return false,
                };
                // 显式返回的 projectKey 与请求/当前项目不一致时一律 fail-closed 拒绝！
                if !session.project_key.is_empty() && session.project_key != current_project {
                    self.last_error = Some(LogicLiveError::new(
                        CODE_SCOPE_REQUIRED,
                        "project-key-mismatch",
                        format!(
                            "Host open 返回的 projectKey（{}）与当前项目（{}）冲突，已拒绝",
                            session.project_key, current_project
                        ),
                    ));
                    return false;
                }
                // 兼容三版 Host `open` 省略 projectKey：仅沿用已验证、请求与当前项目匹配且未过期的上下文。
                if session.project_key.is_empty() {
                    let context_matches = self.pending_open_request_id == Some(ev.request_id)
                        && self.pending_open_project_key.as_deref() == Some(current_project)
                        && self.pending_open_epoch == Some(self.session_epoch)
                        && ev.request_id > self.min_cmd_id_after_stop;
                    if !context_matches {
                        self.last_error = Some(LogicLiveError::new(
                            CODE_SCOPE_REQUIRED,
                            "stale-or-unverified-open",
                            "Host open 缺少 projectKey 且与当前未过期上下文不匹配，已拒绝",
                        ));
                        return false;
                    }
                }
                // 保持已验证的项目上下文（绝不用空串覆盖），不把客户端键当成授权依据。
                let preserved_project = current_project.to_string();
                self.pending_open_request_id = None;
                self.pending_open_project_key = None;
                self.pending_open_epoch = None;
                self.latest_applied_cmd_id = ev.request_id;
                self.session_epoch = self.session_epoch.saturating_add(1);
                self.unavailable = None;
                self.last_error = None;
                self.active_session_id = Some(session.session_id);
                self.device_ref = Some(session.device_ref);
                self.project_key = Some(preserved_project);
                self.lease_id = session.lease_id;
                self.revision = session.revision;
                self.generation = session.generation;
                self.capture_state = session.capture_state;
                self.dirty = session.dirty;
                self.latest_capture = None;
                self.active_capture_id = None;
                self.next_offset = None;
                self.next_cursor = None;
                self.eof = false;
                self.capture_complete_so_far = false;
                self.capture_reported_explicit = false;
                true
            }
            LogicLiveResult::Opened(Err(err)) => {
                if self.pending_open_request_id == Some(ev.request_id) {
                    self.pending_open_request_id = None;
                    self.pending_open_project_key = None;
                    self.pending_open_epoch = None;
                }
                self.latest_applied_cmd_id = ev.request_id;
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Closed(Ok(closed_id)) => {
                if !self.matches_active_session(Some(closed_id.as_str())) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.pending_open_request_id = None;
                self.pending_open_project_key = None;
                self.pending_open_epoch = None;
                self.session_epoch = self.session_epoch.saturating_add(1);
                self.active_session_id = None;
                self.device_ref = None;
                self.lease_id = None;
                self.capture_state = CaptureLifecycle::Idle;
                self.dirty = false;
                self.pending_stop = false;
                self.latest_capture = None;
                self.active_capture_id = None;
                self.next_offset = None;
                self.next_cursor = None;
                self.eof = false;
                self.capture_complete_so_far = false;
                self.capture_reported_explicit = false;
                self.last_error = None;
                true
            }
            LogicLiveResult::Closed(Err(err)) => {
                if !self.matches_active_session(ev.session_id.as_deref()) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Status(Ok(status)) => {
                if !self.matches_active_session(Some(status.session_id.as_str())) {
                    return false;
                }
                // STOP 前发出的迟到 status 绝不得洗掉 Unknown / dirty！
                if self.blocked_by_stop_barrier(ev.request_id) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.unavailable = None;
                self.last_error = None;
                self.revision = status.revision;
                self.update_capture(Some(status.generation), status.capture_id.as_deref());
                if let Some(lease_id) = status.lease_id {
                    self.lease_id = Some(lease_id);
                }
                self.capture_state = status.capture_state;
                self.dirty = status.dirty;
                if status.reconciled || (!status.dirty && status.capture_state != CaptureLifecycle::Unknown) {
                    self.last_status_note = Some(format!(
                        "已通过只读 status 对账：{}",
                        self.capture_state.label()
                    ));
                }
                true
            }
            LogicLiveResult::Status(Err(err)) => {
                if !self.matches_active_session(ev.session_id.as_deref()) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Configured(Ok(ack)) => {
                if !self.matches_active_session(ack.session_id.as_deref().or(ev.session_id.as_deref())) {
                    return false;
                }
                if self.blocked_by_stop_barrier(ev.request_id) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.apply_control_ack(&ack);
                self.last_error = None;
                self.last_status_note = Some(format!("配置已应用（rev {}）", self.revision));
                true
            }
            LogicLiveResult::Configured(Err(err)) => {
                if !self.matches_active_session(ev.session_id.as_deref()) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Started(Ok(ack)) => {
                if !self.matches_active_session(ack.session_id.as_deref().or(ev.session_id.as_deref())) {
                    return false;
                }
                // 迟到的 Started(Ok) 绝不得把 STOP 超时/失败后的 Unknown 洗成运行中！
                if self.blocked_by_stop_barrier(ev.request_id) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.apply_control_ack(&ack);
                if let Some(state) = ack.capture_state {
                    self.capture_state = state;
                }
                if let Some(dirty) = ack.dirty {
                    self.dirty = dirty;
                }
                self.last_error = None;
                self.last_status_note = Some(format!(
                    "采集状态：{}（rev {}）",
                    self.capture_state.label(),
                    self.revision
                ));
                true
            }
            LogicLiveResult::Started(Err(err)) => {
                if !self.matches_active_session(ev.session_id.as_deref()) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Samples(Ok(page)) => {
                if !self.matches_active_session(Some(page.session_id.as_str())) {
                    return false;
                }
                if self.blocked_by_stop_barrier(ev.request_id) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.unavailable = None;
                self.last_error = None;
                self.revision = page.revision;
                self.update_capture(Some(page.generation), Some(&page.capture_id));
                self.eof = page.eof;
                self.next_offset = page.next_offset;
                self.next_cursor = page.next_cursor.clone();

                let same_capture = self.active_capture_id.as_deref() == Some(page.capture_id.as_str())
                    && self
                        .latest_capture
                        .as_ref()
                        .is_some_and(|prev| prev.capture_id == page.generation.max(1));

                if same_capture && page.offset_bytes > 0 {
                    let prev_cap_ok = self.capture_complete_so_far;
                    let prev_reported_explicit = self.capture_reported_explicit;
                    if let Some(prev) = self.latest_capture.as_mut() {
                        let pagination_gap = merge_samples_page(prev, &page);
                        let cap_ok = prev_cap_ok && page.capture_complete && !pagination_gap;
                        let reported_explicit =
                            prev_reported_explicit || page.reported_count_explicit;
                        self.capture_complete_so_far = cap_ok;
                        self.capture_reported_explicit = reported_explicit;
                        if page.eof {
                            prev.integrity_reasons
                                .retain(|r| r != PAGE_NOT_EOF_REASON);
                            if !reported_explicit && cap_ok {
                                prev.reported_sample_count = prev.samples.len() as u64;
                            }
                        } else if !prev
                            .integrity_reasons
                            .iter()
                            .any(|r| r == PAGE_NOT_EOF_REASON)
                        {
                            prev.integrity_reasons.push(PAGE_NOT_EOF_REASON.to_string());
                        }
                        prev.complete = cap_ok && page.eof;
                    } else {
                        self.capture_complete_so_far = page.capture_complete;
                        self.capture_reported_explicit = page.reported_count_explicit;
                        self.latest_capture = Some(page.capture);
                    }
                } else {
                    self.active_capture_id = Some(page.capture_id);
                    self.capture_complete_so_far = page.capture_complete;
                    self.capture_reported_explicit = page.reported_count_explicit;
                    self.latest_capture = Some(page.capture);
                }
                true
            }
            LogicLiveResult::Samples(Err(err)) => {
                if !self.matches_active_session(ev.session_id.as_deref()) {
                    return false;
                }
                self.latest_applied_cmd_id = ev.request_id;
                self.last_error = Some(err);
                true
            }
            LogicLiveResult::Stopped(_) => false,
        }
    }

    pub fn status_badge_text(&self) -> String {
        if let Some(err) = &self.unavailable {
            return format!("不可用 · {}", err.code);
        }
        if self.capture_state == CaptureLifecycle::Unknown || self.dirty {
            return "未知（需 status 对账）".to_string();
        }
        self.capture_state.label().to_string()
    }
}

/// 将同一 `(captureId, generation)` 的后续分页追加进已有捕获；
/// 若 `sample_start` 相对现有长度存在跳跃或重叠，显式插入断点与未知缺口标记（绝不静默拼接）。
/// Host `capture.breaks` 已携带捕获全局 `offsetSamples`，绝不做位移偏移（避免全局 0 断点漂移）。
fn merge_samples_page(dest: &mut LogicCapture, page: &LogicSamplesPage) -> bool {
    let prev_len = dest.samples.len();
    let mut has_pagination_gap = false;
    if page.sample_start > prev_len {
        let reason = format!(
            "分页样本跳跃（prev_end={prev_len}, sampleStart={}）",
            page.sample_start
        );
        dest.gaps.push(CaptureGap::taint_to_end(prev_len, &reason));
        dest.unknown_gap_reason = Some(reason.clone());
        if !dest.integrity_reasons.contains(&reason) {
            dest.integrity_reasons.push(reason);
        }
        has_pagination_gap = true;
    }
    if page.sample_start < prev_len {
        let reason = format!(
            "分页样本重叠/回退（prev_end={prev_len}, sampleStart={}）",
            page.sample_start
        );
        dest.gaps.push(CaptureGap::taint_to_end(page.sample_start, &reason));
        dest.unknown_gap_reason = Some(reason.clone());
        if !dest.integrity_reasons.contains(&reason) {
            dest.integrity_reasons.push(reason);
        }
        has_pagination_gap = true;
    } else {
        dest.samples.extend_from_slice(&page.capture.samples);
    }
    for gap in page.capture.gaps.clone() {
        if !dest.gaps.contains(&gap) {
            dest.gaps.push(gap);
        }
    }
    for reason in &page.capture.integrity_reasons {
        if reason != PAGE_NOT_EOF_REASON && !dest.integrity_reasons.contains(reason) {
            dest.integrity_reasons.push(reason.clone());
        }
    }
    if dest.unknown_gap_reason.is_none() {
        dest.unknown_gap_reason = page.capture.unknown_gap_reason.clone();
    }
    dest.timeout |= page.capture.timeout;
    dest.counters.ovr = dest.counters.ovr.max(page.capture.counters.ovr);
    dest.counters.dma_err = dest.counters.dma_err.max(page.capture.counters.dma_err);
    dest.counters.seq_gaps = dest.counters.seq_gaps.max(page.capture.counters.seq_gaps);
    dest.counters.dropped_bytes = dest
        .counters
        .dropped_bytes
        .max(page.capture.counters.dropped_bytes);
    dest.reported_sample_count = dest
        .reported_sample_count
        .max(page.capture.reported_sample_count);
    dest.normalize_gaps();
    has_pagination_gap
}

/// 严格校验项目键（拒绝空值、前后空白、控制字符、`uncategorized`）。
pub fn validate_project_key(project_key: &str) -> Result<String, LogicLiveError> {
    if let Err(reason) = validate_project_key_strict(project_key) {
        return Err(LogicLiveError::new(
            CODE_SCOPE_REQUIRED,
            reason,
            format!("projectKey 无效（{reason}）：拒绝发起逻辑分析仪请求"),
        ));
    }
    if project_key == "uncategorized" {
        return Err(LogicLiveError::new(
            CODE_SCOPE_REQUIRED,
            "reserved-project-key",
            "projectKey 不能使用保留键 uncategorized",
        ));
    }
    Ok(project_key.to_string())
}

fn optional_string(obj: &Json, key: &str) -> Option<String> {
    match obj.get(key) {
        Some(Json::String(v)) if !v.is_empty() => Some(v.clone()),
        _ => None,
    }
}

fn optional_u64(obj: &Json, key: &str) -> Option<u64> {
    obj.get(key)
        .and_then(Json::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0 && v.fract() == 0.0 && *v <= u64::MAX as f64)
        .map(|v| v as u64)
}

fn optional_bool(obj: &Json, key: &str) -> Option<bool> {
    obj.get(key).and_then(Json::as_bool)
}

/// 调用 Host `POST /rpc`（固定 `client.kind = "shell"`，绝不伪造 `mcp` 绕过权限审计）。
fn call_logic_rpc(
    target: &HostTarget,
    action: &str,
    params_json: &str,
    timeout: Duration,
) -> Result<Json, LogicLiveError> {
    if let Some(epoch) = target.ui_generation() {
        let result = crate::ui_session::call(epoch, action, params_json, false, timeout)
            .map_err(|e| LogicLiveError::new(CODE_TRANSPORT, "ui-session", e))?;
        if result.get("ok").and_then(Json::as_bool) == Some(true) {
            return Ok(result.get("value").cloned().unwrap_or(Json::Null));
        }
        let code = result.get("error").and_then(|e| optional_string(e, "code"))
            .unwrap_or_else(|| CODE_INVALID_RESPONSE.to_string());
        return Err(LogicLiveError::new(code, "ui-denied", "Host rejected Logic request"));
    }
    let body = format!(
        "{{\"action\":\"{}\",\"params\":{params_json},\"client\":{{\"kind\":\"shell\"}}}}",
        json_escape(action)
    );
    let (status, text) = http_request_with(
        &target.host,
        target.port,
        "POST",
        LOGIC_RPC_ENDPOINT,
        Some(&target.token),
        Some(&body),
        timeout,
    )
    .map_err(|err| {
        let mut e = LogicLiveError::new(CODE_TRANSPORT, "transport-error", err);
        e.outcome = Some("unknown".to_string());
        e
    })?;
    let parsed = parse_json_strict(&text).map_err(|err| {
        let mut e = LogicLiveError::new(
            CODE_INVALID_RESPONSE,
            "invalid-json",
            format!("Host logic 响应不是合法 JSON：{err}"),
        );
        e.outcome = Some("unknown".to_string());
        e
    })?;
    if status == 200 && parsed.get("ok").and_then(Json::as_bool) == Some(true) {
        return Ok(parsed.get("value").cloned().unwrap_or(Json::Null));
    }
    let err_obj = parsed.get("error");
    let raw_code = err_obj
        .and_then(|e| optional_string(e, "code"))
        .unwrap_or_else(|| format!("http/{status}"));
    let reason = err_obj
        .and_then(|e| e.get("details"))
        .and_then(|d| optional_string(d, "reason"))
        .unwrap_or_else(|| "logic-error".to_string());
    let code = if reason == "logic-module-disabled" {
        CODE_MODULE_DISABLED.to_string()
    } else {
        raw_code
    };
    let message = err_obj
        .and_then(|e| optional_string(e, "message"))
        .unwrap_or_else(|| format!("Host logic 请求失败（HTTP {status}）"));
    let mut e = LogicLiveError::new(code, reason, message);
    e.executed = parsed.get("executed").and_then(Json::as_bool);
    e.outcome = optional_string(&parsed, "outcome");
    Err(e)
}

fn parse_session_summary(
    value: &Json,
    fallback_project_key: Option<&str>,
) -> Result<LogicSessionSummary, LogicLiveError> {
    let session_id = optional_string(value, "sessionId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-session-id", "响应缺少 sessionId")
    })?;
    let device_ref = optional_string(value, "deviceRef").unwrap_or_default();
    // Host `logic.session open` 的 snapshot() 不回显 projectKey：保留已校验的请求 projectKey。
    let project_key = optional_string(value, "projectKey")
        .or_else(|| fallback_project_key.map(str::to_string))
        .unwrap_or_default();
    let capture_state = optional_string(value, "captureState")
        .map(|s| CaptureLifecycle::from_host_state(&s))
        .unwrap_or(CaptureLifecycle::Unknown);
    Ok(LogicSessionSummary {
        session_id,
        device_ref,
        project_key,
        capture_state,
        dirty: optional_bool(value, "dirty").unwrap_or(false),
        lease_id: optional_string(value, "leaseId"),
        revision: optional_u64(value, "revision").unwrap_or(0),
        generation: optional_u64(value, "generation").unwrap_or(0),
    })
}

fn parse_control_ack(value: &Json, fallback_state: Option<CaptureLifecycle>) -> LogicControlAck {
    LogicControlAck {
        session_id: optional_string(value, "sessionId"),
        capture_state: optional_string(value, "captureState")
            .map(|s| CaptureLifecycle::from_host_state(&s))
            .or(fallback_state),
        dirty: optional_bool(value, "dirty"),
        revision: optional_u64(value, "revision"),
        generation: optional_u64(value, "generation"),
        lease_id: optional_string(value, "leaseId"),
        capture_id: optional_string(value, "captureId"),
    }
}

fn parse_list_value(value: &Json, project_key: &str) -> Result<LogicListSnapshot, LogicLiveError> {
    let devices = value
        .get("devices")
        .and_then(Json::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| {
                    Some(LogicDeviceSummary {
                        device_ref: optional_string(row, "deviceRef")?,
                        stable_id: optional_string(row, "stableId").unwrap_or_default(),
                        serial_number: optional_string(row, "serialNumber").unwrap_or_default(),
                        profile: optional_string(row, "profile").unwrap_or_default(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    let mut sessions = Vec::new();
    if let Some(rows) = value.get("sessions").and_then(Json::as_array) {
        for row in rows {
            let summary = parse_session_summary(row, Some(project_key))?;
            if !summary.project_key.is_empty() && summary.project_key != project_key {
                return Err(LogicLiveError::new(
                    CODE_SCOPE_REQUIRED,
                    "project-key-mismatch",
                    format!(
                        "Host list 返回了跨项目会话（{} != {}），已拒绝",
                        summary.project_key, project_key
                    ),
                ));
            }
            sessions.push(summary);
        }
    }
    Ok(LogicListSnapshot {
        devices,
        sessions,
        invalid_device_count: optional_u64(value, "invalidDeviceCount").unwrap_or(0),
    })
}

fn parse_status_value(value: &Json) -> Result<LogicStatusSnapshot, LogicLiveError> {
    let session_id = optional_string(value, "sessionId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-session-id", "status 响应缺少 sessionId")
    })?;
    let capture_state = optional_string(value, "captureState")
        .map(|s| CaptureLifecycle::from_host_state(&s))
        .unwrap_or(CaptureLifecycle::Unknown);
    Ok(LogicStatusSnapshot {
        session_id,
        capture_state,
        dirty: optional_bool(value, "dirty").unwrap_or(true),
        revision: optional_u64(value, "revision").unwrap_or(0),
        generation: optional_u64(value, "generation").unwrap_or(0),
        lease_id: optional_string(value, "leaseId"),
        capture_id: optional_string(value, "captureId"),
        complete: optional_bool(value, "complete"),
        reconciled: optional_bool(value, "reconciled").unwrap_or(false),
    })
}

fn parse_stop_value(session_id: &str, value: &Json) -> LogicStopResult {
    let state = optional_string(value, "captureState")
        .map(|s| CaptureLifecycle::from_host_state(&s))
        .unwrap_or(CaptureLifecycle::Unknown);
    let dirty = optional_bool(value, "dirty").unwrap_or(true);
    let confirmed_stopped = !dirty
        && matches!(
            state,
            CaptureLifecycle::Idle | CaptureLifecycle::BurstDone | CaptureLifecycle::StreamStopped
        );
    LogicStopResult {
        session_id: optional_string(value, "sessionId").unwrap_or_else(|| session_id.to_string()),
        capture_state: if confirmed_stopped {
            state
        } else {
            CaptureLifecycle::Unknown
        },
        dirty: !confirmed_stopped || dirty,
        revision: optional_u64(value, "revision"),
        generation: optional_u64(value, "generation"),
        lease_id: optional_string(value, "leaseId"),
        confirmed_stopped,
    }
}

fn parse_host_rate(value: &Json, status_obj: Option<&Json>) -> (ClockSource, RateInfo) {
    let rate_obj = value.get("rate");
    let source = rate_obj
        .and_then(|r| optional_string(r, "source"))
        .unwrap_or_default();
    let known = rate_obj.and_then(|r| optional_bool(r, "known")).unwrap_or(false);
    let calibrated = rate_obj
        .and_then(|r| optional_bool(r, "calibrated"))
        .unwrap_or(false);
    let precise = rate_obj
        .and_then(|r| optional_bool(r, "precise"))
        .unwrap_or(false);
    let hz = rate_obj
        .and_then(|r| r.get("hz"))
        .and_then(Json::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .or_else(|| {
            rate_obj
                .and_then(|r| r.get("clk_actual_hz"))
                .and_then(Json::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
        })
        .or_else(|| {
            status_obj
                .and_then(|s| s.get("clk_actual_hz"))
                .and_then(Json::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
        });
    let clk_src_num = status_obj.and_then(|s| optional_u64(s, "clk_src"));
    match source.as_str() {
        "tim4" => match (known && precise, hz) {
            (true, Some(f)) => (ClockSource::Tim4, RateInfo::tim4(f)),
            _ => (ClockSource::Tim4, RateInfo::unknown("TIM4 频率未知（仅样本索引精确）")),
        },
        "external" => match (known && calibrated && precise, hz) {
            (true, Some(f)) => (ClockSource::ExternalPdck, RateInfo::external_calibrated(f)),
            _ => (ClockSource::ExternalPdck, RateInfo::external_uncalibrated()),
        },
        "self-clock" => (
            ClockSource::Internal,
            RateInfo::self_clock("自时钟采样（非均匀，仅样本索引精确）"),
        ),
        _ => match clk_src_num {
            Some(1) => match hz {
                Some(f) if known && precise => (ClockSource::Tim4, RateInfo::tim4(f)),
                _ => (ClockSource::Tim4, RateInfo::unknown("TIM4 频率未知（仅样本索引精确）")),
            },
            Some(2 | 3) => (
                ClockSource::Internal,
                RateInfo::self_clock("自时钟采样（非均匀，仅样本索引精确）"),
            ),
            Some(0) => (ClockSource::ExternalPdck, RateInfo::external_uncalibrated()),
            _ => (
                ClockSource::ExternalPdck,
                RateInfo::unknown("时钟源未知（仅样本索引精确）"),
            ),
        },
    }
}

fn push_unique(list: &mut Vec<String>, item: impl Into<String>) {
    let text = item.into();
    if !text.is_empty() && !list.contains(&text) {
        list.push(text);
    }
}

fn parse_breaks(
    value: &Json,
    capture_obj: Option<&Json>,
    width: LogicWidth,
    reasons_out: &mut Vec<String>,
) -> (Vec<CaptureGap>, bool, Option<String>) {
    let sample_bytes = if width == LogicWidth::Bits16 { 2 } else { 1 };
    let breaks_arr = capture_obj
        .and_then(|c| c.get("breaks"))
        .and_then(Json::as_array)
        .or_else(|| value.get("breaks").and_then(Json::as_array));
    let mut gaps = Vec::new();
    let mut unknown_reason: Option<String> = None;

    if let Some(rows) = breaks_arr {
        for row in rows {
            let offset_samples = optional_u64(row, "offsetSamples")
                .or_else(|| optional_u64(row, "offsetBytes").map(|b| b / sample_bytes))
                .unwrap_or(0) as usize;
            let aligned = optional_bool(row, "aligned").unwrap_or(true);
            let phase_unknown = optional_bool(row, "phaseUnknown").unwrap_or(false);
            let overflow = optional_bool(row, "overflow").unwrap_or(false);
            let taint_to_end = optional_bool(row, "taintToEnd").unwrap_or(false);
            let mut break_reasons = Vec::new();
            if let Some(r) = optional_string(row, "reason") {
                push_unique(&mut break_reasons, r);
            }
            if let Some(arr) = row.get("reasons").and_then(Json::as_array) {
                for r in arr.iter().filter_map(Json::as_str) {
                    push_unique(&mut break_reasons, r);
                }
            }
            let primary = break_reasons
                .first()
                .cloned()
                .unwrap_or_else(|| "break".to_string());
            for r in &break_reasons {
                push_unique(reasons_out, r.clone());
            }
            if overflow || taint_to_end {
                gaps.push(CaptureGap::taint_to_end(offset_samples, &primary));
                if unknown_reason.is_none() {
                    unknown_reason = Some(primary);
                }
            } else if !aligned || phase_unknown {
                gaps.push(CaptureGap {
                    start_sample: offset_samples,
                    end_sample: offset_samples,
                    at_sample: offset_samples,
                    reasons: break_reasons,
                    taint_to_end: true,
                    overflow: false,
                    aligned: false,
                });
                if unknown_reason.is_none() {
                    unknown_reason = Some(primary);
                }
            } else {
                let mut g = CaptureGap::boundary(offset_samples, &primary);
                g.reasons = break_reasons;
                gaps.push(g);
            }
        }
    }

    let breaks_overflow = capture_obj
        .and_then(|c| optional_bool(c, "breaksOverflow"))
        .or_else(|| optional_bool(value, "breaksOverflow"))
        .unwrap_or(false);
    if breaks_overflow {
        let first_dropped = capture_obj
            .and_then(|c| optional_u64(c, "firstDroppedOffsetBytes"))
            .or_else(|| optional_u64(value, "firstDroppedOffsetBytes"))
            .map(|b| (b / sample_bytes) as usize)
            .unwrap_or(0);
        let msg = "breaks-table-overflow".to_string();
        push_unique(reasons_out, msg.clone());
        gaps.push(CaptureGap::taint_to_end(first_dropped, &msg));
        if unknown_reason.is_none() {
            unknown_reason = Some(msg);
        }
    }

    (gaps, breaks_overflow, unknown_reason)
}

/// 解析 `logic.read samples` 响应，严格保留完整度/缺口/断点/坏帧/超时/奇尾字节/时钟语义。
pub fn parse_samples_page(value: &Json) -> Result<LogicSamplesPage, LogicLiveError> {
    let session_id = optional_string(value, "sessionId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-session-id", "samples 响应缺少 sessionId")
    })?;
    let capture_id = optional_string(value, "captureId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-capture-id", "samples 响应缺少 captureId")
    })?;
    let generation = optional_u64(value, "generation").unwrap_or(0);
    let revision = optional_u64(value, "revision").unwrap_or(0);
    let offset_bytes = optional_u64(value, "offsetBytes").unwrap_or(0);
    let width_num = optional_u64(value, "width").unwrap_or(8);
    let width = match width_num {
        8 => LogicWidth::Bits8,
        16 => LogicWidth::Bits16,
        other => {
            return Err(LogicLiveError::new(
                CODE_INVALID_RESPONSE,
                "invalid-width",
                format!("不支持的逻辑采样位宽：{other}"),
            ));
        }
    };
    let sample_bytes = if width == LogicWidth::Bits16 { 2 } else { 1 };
    let sample_start = optional_u64(value, "sampleStart")
        .unwrap_or(offset_bytes / sample_bytes) as usize;
    let mode = match optional_string(value, "mode").as_deref() {
        Some("stream") => CaptureMode::Stream,
        _ => CaptureMode::Burst1MiB,
    };
    let phase_unknown = optional_bool(value, "phaseUnknown")
        .or_else(|| value.get("capture").and_then(|c| optional_bool(c, "phaseUnknown")))
        .unwrap_or(false);
    let samples_suppressed = optional_bool(value, "samplesSuppressed").unwrap_or(false);
    let mut leftover_bytes = optional_u64(value, "leftoverBytes").unwrap_or(0);

    let mut integrity_reasons = Vec::new();
    let samples: Vec<u16> = if samples_suppressed {
        Vec::new()
    } else if let Some(arr) = value.get("samples").and_then(Json::as_array) {
        let max_val = u64::from(width.mask());
        let mut out = Vec::with_capacity(arr.len());
        for (idx, item) in arr.iter().enumerate() {
            let Some(n) = item.as_f64() else {
                return Err(LogicLiveError::new(
                    CODE_INVALID_RESPONSE,
                    "invalid-sample-element",
                    format!("samples[{idx}] 不是数字"),
                ));
            };
            if !n.is_finite() || n < 0.0 || n.fract() != 0.0 || (n as u64) > max_val {
                return Err(LogicLiveError::new(
                    CODE_INVALID_RESPONSE,
                    "invalid-sample-value",
                    format!("samples[{idx}]={n} 超出 {}-bit 无符号整数范围", width.channel_count()),
                ));
            }
            out.push(n as u16);
        }
        out
    } else if let Some(b64) = optional_string(value, "dataBase64") {
        let raw = base64::engine::general_purpose::STANDARD
            .decode(b64.as_bytes())
            .map_err(|err| {
                LogicLiveError::new(
                    CODE_INVALID_RESPONSE,
                    "invalid-base64",
                    format!("dataBase64 解码失败：{err}"),
                )
            })?;
        match width {
            LogicWidth::Bits8 => raw.into_iter().map(u16::from).collect(),
            LogicWidth::Bits16 => {
                if raw.len() % 2 != 0 {
                    leftover_bytes = leftover_bytes.max(1);
                    push_unique(&mut integrity_reasons, "16-bit base64 存在奇尾字节");
                }
                raw.chunks_exact(2)
                    .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                    .collect()
            }
        }
    } else {
        Vec::new()
    };

    let capture_obj = value.get("capture");
    let status_obj = capture_obj.and_then(|c| c.get("status"));
    let integrity_obj = value.get("integrity");
    let (clk_src, rate) = parse_host_rate(value, status_obj);

    let bad_frames = integrity_obj
        .and_then(|i| optional_u64(i, "badFrames"))
        .unwrap_or(0);
    let flags = integrity_obj
        .and_then(|i| optional_u64(i, "flags").or_else(|| optional_u64(i, "statusFlags")))
        .or_else(|| status_obj.and_then(|s| optional_u64(s, "flags")))
        .unwrap_or(0);
    let flag_timeout = (flags & LA_STAT_FLAG_TIMEOUT) != 0;
    let flag_ovr = (flags & LA_STAT_FLAG_OVR) != 0;
    let flag_dma_err = (flags & LA_STAT_FLAG_DMA_ERR) != 0;

    let counters = HardwareCounters {
        ovr: status_obj
            .and_then(|s| optional_u64(s, "pssi_ovr_count"))
            .or_else(|| integrity_obj.and_then(|i| optional_u64(i, "pssi_ovr_count")))
            .unwrap_or(0)
            .max(u64::from(flag_ovr)),
        dma_err: status_obj
            .and_then(|s| optional_u64(s, "dma_error_count"))
            .or_else(|| integrity_obj.and_then(|i| optional_u64(i, "dma_error_count")))
            .unwrap_or(0)
            .max(u64::from(flag_dma_err)),
        seq_gaps: integrity_obj
            .and_then(|i| optional_u64(i, "seqGaps"))
            .unwrap_or(0),
        dropped_bytes: status_obj
            .and_then(|s| optional_u64(s, "stream_dropped_bytes"))
            .or_else(|| integrity_obj.and_then(|i| optional_u64(i, "stream_dropped_bytes")))
            .unwrap_or(0),
        transfer_bytes: status_obj
            .and_then(|s| {
                optional_u64(s, "stream_bytes_sent").or_else(|| optional_u64(s, "bytes_captured"))
            })
            .unwrap_or(0),
        transfer_ms: 0.0,
        frames: status_obj
            .and_then(|s| optional_u64(s, "stream_chunks"))
            .unwrap_or(0),
    };

    if let Some(arr) = integrity_obj.and_then(|i| i.get("reasons")).and_then(Json::as_array) {
        for r in arr.iter().filter_map(Json::as_str) {
            push_unique(&mut integrity_reasons, r);
        }
    }
    if let Some(arr) = value.get("incompleteReasons").and_then(Json::as_array) {
        for r in arr.iter().filter_map(Json::as_str) {
            push_unique(&mut integrity_reasons, r);
        }
    }
    if let Some(arr) = value.get("reasons").and_then(Json::as_array) {
        for r in arr.iter().filter_map(Json::as_str) {
            push_unique(&mut integrity_reasons, r);
        }
    }
    let (gaps, breaks_overflow, break_unknown_reason) =
        parse_breaks(value, capture_obj, width, &mut integrity_reasons);

    if bad_frames > 0 {
        push_unique(&mut integrity_reasons, format!("badFrames={bad_frames}"));
    }
    if leftover_bytes > 0 {
        push_unique(&mut integrity_reasons, format!("leftoverBytes={leftover_bytes}"));
    }
    if flag_timeout {
        push_unique(&mut integrity_reasons, "flags-timeout");
    }
    if flag_ovr {
        push_unique(&mut integrity_reasons, "flags-ovr");
    }
    if flag_dma_err {
        push_unique(&mut integrity_reasons, "flags-dma-err");
    }
    if phase_unknown && !integrity_reasons.iter().any(|r| r.contains("phase")) {
        push_unique(&mut integrity_reasons, "16-bit 字节相位未知，样本不完整");
    }
    let overwritten = optional_u64(value, "hostRingOverwritten").unwrap_or(0);
    if overwritten > 0 {
        push_unique(
            &mut integrity_reasons,
            format!("Host 环形缓冲已覆盖 {overwritten} 字节"),
        );
    }

    let unknown_gap_reason = if overwritten > 0 {
        Some(format!("Host ring overwritten {overwritten} bytes"))
    } else if bad_frames > 0 {
        Some(format!("SKYL badFrames={bad_frames}"))
    } else if leftover_bytes > 0 {
        Some(format!("leftoverBytes={leftover_bytes}"))
    } else if phase_unknown {
        Some("16-bit phase unknown".to_string())
    } else if flag_ovr {
        Some("flags-ovr".to_string())
    } else if flag_dma_err {
        Some("flags-dma-err".to_string())
    } else {
        break_unknown_reason
    };

    let eof = optional_bool(value, "eof").unwrap_or(false);
    if !eof {
        push_unique(&mut integrity_reasons, PAGE_NOT_EOF_REASON);
    }
    let integrity_ok = integrity_obj
        .and_then(|i| optional_bool(i, "ok"))
        .unwrap_or(true);
    let integrity_complete = integrity_obj
        .and_then(|i| optional_bool(i, "complete"))
        .unwrap_or(true);
    let capture_complete = optional_bool(value, "complete").unwrap_or(false)
        && integrity_ok
        && integrity_complete
        && !phase_unknown
        && !samples_suppressed
        && !flag_timeout
        && !flag_ovr
        && !flag_dma_err
        && !breaks_overflow
        && gaps.is_empty()
        && bad_frames == 0
        && leftover_bytes == 0
        && overwritten == 0
        && !counters.has_anomaly();
    // 非尾页（eof=false）绝不得上报为 complete=true。
    let host_complete = capture_complete && eof;

    let explicit_reported = status_obj.and_then(|s| optional_u64(s, "samples_captured"));
    let reported_count_explicit = explicit_reported.is_some();
    let reported_sample_count = explicit_reported.unwrap_or(if eof {
        samples.len() as u64
    } else {
        0
    });

    let mut capture = LogicCapture {
        capture_id: generation.max(1),
        device_label: format!("Host · {session_id}"),
        width,
        mode,
        clk_src,
        rate,
        origin_us: 0.0,
        samples,
        reported_sample_count,
        complete: host_complete,
        timeout: flag_timeout,
        integrity_reasons,
        counters,
        connection: ConnectionState::Ready,
        channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
        decode_bubbles: Vec::new(),
        gaps,
        unknown_gap_reason,
        seq_gaps_located: false,
        dropped_bytes_located: false,
        ovr_located: false,
        seq_gap_coverage: None,
        dropped_byte_coverage: None,
        ovr_coverage: None,
    };
    capture.normalize_gaps();

    Ok(LogicSamplesPage {
        session_id,
        capture_id,
        generation,
        revision,
        offset_bytes,
        sample_start,
        leftover_bytes,
        eof,
        next_offset: optional_u64(value, "nextOffset"),
        next_cursor: optional_string(value, "nextCursor"),
        complete: host_complete,
        capture_complete,
        reported_count_explicit,
        capture,
    })
}

fn append_preconditions(
    fields: &mut Vec<String>,
    expected_device_ref: &Option<String>,
    lease_id: &Option<String>,
    revision: Option<u64>,
) {
    if let Some(d) = expected_device_ref {
        fields.push(format!("\"expectedDeviceRef\":\"{}\"", json_escape(d)));
    }
    if let Some(l) = lease_id {
        fields.push(format!("\"leaseId\":\"{}\"", json_escape(l)));
    }
    if let Some(r) = revision {
        fields.push(format!("\"revision\":{r}"));
    }
}

/// 同步执行一次普通逻辑分析仪 RPC（仅供后台命令线程调用）。
pub fn execute_logic_op(
    target: &HostTarget,
    op: &LogicLiveOp,
    timeout: Duration,
) -> LogicLiveResult {
    match op {
        LogicLiveOp::SessionList { project_key } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Listed(Err(e)),
            };
            let params = format!(
                "{{\"projectKey\":\"{}\",\"action\":\"list\"}}",
                json_escape(&project)
            );
            LogicLiveResult::Listed(
                call_logic_rpc(target, "logic.session", &params, timeout)
                    .and_then(|v| parse_list_value(&v, &project)),
            )
        }
        LogicLiveOp::SessionOpen {
            project_key,
            device_ref,
            stable_id,
            serial_number,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Opened(Err(e)),
            };
            let mut fields = vec![
                format!("\"projectKey\":\"{}\"", json_escape(&project)),
                "\"action\":\"open\"".to_string(),
            ];
            if let Some(v) = device_ref {
                fields.push(format!("\"deviceRef\":\"{}\"", json_escape(v)));
            } else if let Some(v) = stable_id {
                fields.push(format!("\"stableId\":\"{}\"", json_escape(v)));
            } else if let Some(v) = serial_number {
                fields.push(format!("\"serialNumber\":\"{}\"", json_escape(v)));
            }
            let params = format!("{{{}}}", fields.join(","));
            LogicLiveResult::Opened(
                call_logic_rpc(target, "logic.session", &params, timeout)
                    // 保留 Host 是否显式回显 projectKey 的真实语义，供状态机严格校验兼容上下文与冲突。
                    .and_then(|v| parse_session_summary(&v, None)),
            )
        }
        LogicLiveOp::SessionClose {
            project_key,
            session_id,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Closed(Err(e)),
            };
            let params = format!(
                "{{\"projectKey\":\"{}\",\"action\":\"close\",\"sessionId\":\"{}\"}}",
                json_escape(&project),
                json_escape(session_id)
            );
            LogicLiveResult::Closed(
                call_logic_rpc(target, "logic.session", &params, timeout)
                    .map(|_| session_id.clone()),
            )
        }
        LogicLiveOp::SessionStatus {
            project_key,
            session_id,
            refresh,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Status(Err(e)),
            };
            let params = format!(
                "{{\"projectKey\":\"{}\",\"action\":\"status\",\"sessionId\":\"{}\",\"refresh\":{}}}",
                json_escape(&project),
                json_escape(session_id),
                if *refresh { "true" } else { "false" }
            );
            LogicLiveResult::Status(
                call_logic_rpc(target, "logic.session", &params, timeout)
                    .and_then(|v| parse_status_value(&v)),
            )
        }
        LogicLiveOp::CaptureConfig {
            project_key,
            session_id,
            width,
            clk_src,
            sample_count,
            flags,
            clk_param,
            pattern_mask,
            expected_device_ref,
            lease_id,
            revision,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Configured(Err(e)),
            };
            let mut fields = vec![
                format!("\"projectKey\":\"{}\"", json_escape(&project)),
                "\"action\":\"config\"".to_string(),
                format!("\"sessionId\":\"{}\"", json_escape(session_id)),
                format!(
                    "\"config\":{{\"width\":{width},\"clkSrc\":{clk_src},\"sampleCount\":{sample_count},\"flags\":{flags},\"clkParam\":{clk_param},\"patternMask\":{pattern_mask}}}"
                ),
            ];
            append_preconditions(&mut fields, expected_device_ref, lease_id, *revision);
            let params = format!("{{{}}}", fields.join(","));
            LogicLiveResult::Configured(
                call_logic_rpc(target, "logic.capture", &params, timeout)
                    .map(|v| parse_control_ack(&v, None)),
            )
        }
        LogicLiveOp::CaptureStartBurst {
            project_key,
            session_id,
            expected_device_ref,
            lease_id,
            revision,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Started(Err(e)),
            };
            let mut fields = vec![
                format!("\"projectKey\":\"{}\"", json_escape(&project)),
                "\"action\":\"start_burst\"".to_string(),
                format!("\"sessionId\":\"{}\"", json_escape(session_id)),
            ];
            append_preconditions(&mut fields, expected_device_ref, lease_id, *revision);
            let params = format!("{{{}}}", fields.join(","));
            LogicLiveResult::Started(
                call_logic_rpc(target, "logic.capture", &params, timeout)
                    .map(|v| parse_control_ack(&v, Some(CaptureLifecycle::BurstRunning))),
            )
        }
        LogicLiveOp::CaptureStartStream {
            project_key,
            session_id,
            expected_device_ref,
            lease_id,
            revision,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Started(Err(e)),
            };
            let mut fields = vec![
                format!("\"projectKey\":\"{}\"", json_escape(&project)),
                "\"action\":\"start_stream\"".to_string(),
                format!("\"sessionId\":\"{}\"", json_escape(session_id)),
            ];
            append_preconditions(&mut fields, expected_device_ref, lease_id, *revision);
            let params = format!("{{{}}}", fields.join(","));
            LogicLiveResult::Started(
                call_logic_rpc(target, "logic.capture", &params, timeout)
                    .map(|v| parse_control_ack(&v, Some(CaptureLifecycle::Streaming))),
            )
        }
        LogicLiveOp::ReadSamples {
            project_key,
            session_id,
            capture_id,
            generation,
            cursor,
            offset_bytes,
            limit,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(e) => return LogicLiveResult::Samples(Err(e)),
            };
            let mut fields = vec![
                format!("\"projectKey\":\"{}\"", json_escape(&project)),
                "\"action\":\"samples\"".to_string(),
                format!("\"sessionId\":\"{}\"", json_escape(session_id)),
            ];
            if let Some(c) = capture_id {
                fields.push(format!("\"captureId\":\"{}\"", json_escape(c)));
            }
            if let Some(g) = generation {
                fields.push(format!("\"generation\":{g}"));
            }
            if let Some(cur) = cursor {
                fields.push(format!("\"cursor\":\"{}\"", json_escape(cur)));
            }
            if let Some(off) = offset_bytes {
                fields.push(format!("\"offsetBytes\":{off}"));
            }
            if let Some(lim) = limit {
                if *lim == 0 || *lim > LOGIC_MAX_PAGE_BYTES {
                    return LogicLiveResult::Samples(Err(LogicLiveError::new(
                        "logic/invalid-argument",
                        "invalid-limit",
                        format!("limit={lim} 超出 Host 上限 {LOGIC_MAX_PAGE_BYTES}"),
                    )));
                }
                fields.push(format!("\"limit\":{lim}"));
            }
            let params = format!("{{{}}}", fields.join(","));
            LogicLiveResult::Samples(
                call_logic_rpc(target, "logic.read", &params, timeout)
                    .and_then(|v| parse_samples_page(&v)),
            )
        }
    }
}

/// 同步执行一次独立 `stop`（绝不携带前置条件）。
pub fn execute_logic_stop(
    target: &HostTarget,
    req: &LogicStopRequest,
    timeout: Duration,
) -> LogicLiveResult {
    if let Some(epoch) = target.ui_generation() {
        let response = crate::ui_session::call(epoch, "stop", "{}", true, timeout);
        let reply = response.as_ref().ok();
        let value = reply.and_then(|reply| reply.get("value"));
        let ok = reply.and_then(|r| optional_bool(r, "ok")) == Some(true);
        return LogicLiveResult::Stopped(match value {
            Some(v) if ok && optional_bool(v, "stopped") == Some(true) => {
                Ok(parse_stop_value(&req.session_id, v))
            }
            Some(v) if optional_bool(v, "accepted") == Some(true) => {
                let mut err = LogicLiveError::new(CODE_TRANSPORT, "stop-accepted", "STOP 已受理，停机未确认");
                err.outcome = Some("unknown".into());
                Err(err)
            }
            _ => {
                let mut err = LogicLiveError::new(CODE_TRANSPORT, "stop-unconfirmed", "STOP 未确认");
                err.outcome = Some("unknown".into());
                Err(err)
            }
        });
    }
    let project = match validate_project_key(&req.project_key) {
        Ok(p) => p,
        Err(e) => return LogicLiveResult::Stopped(Err(e)),
    };
    let params = format!(
        "{{\"projectKey\":\"{}\",\"action\":\"stop\",\"sessionId\":\"{}\"}}",
        json_escape(&project),
        json_escape(&req.session_id)
    );
    LogicLiveResult::Stopped(
        call_logic_rpc(target, "logic.capture", &params, timeout)
            .map(|v| parse_stop_value(&req.session_id, &v)),
    )
}

/// 双通道异步客户端：普通命令线程与独立 `stop` 线程完全隔离。
pub struct LiveLogicClient {
    cmd_tx: SyncSender<(HostTarget, u64, LogicLiveOp)>,
    stop_tx: SyncSender<(HostTarget, LogicStopRequest)>,
}

impl LiveLogicClient {
    pub fn spawn<F>(on_event: F) -> Self
    where
        F: Fn(LogicLiveEvent) + Send + Sync + 'static,
    {
        let on_event = std::sync::Arc::new(on_event);
        let (cmd_tx, cmd_rx) = mpsc::sync_channel::<(HostTarget, u64, LogicLiveOp)>(8);
        let (stop_tx, stop_rx) = mpsc::sync_channel::<(HostTarget, LogicStopRequest)>(4);

        let cmd_cb = std::sync::Arc::clone(&on_event);
        thread::spawn(move || {
            while let Ok((target, request_id, op)) = cmd_rx.recv() {
                let (project_key, session_id) = match &op {
                    LogicLiveOp::SessionClose {
                        project_key,
                        session_id,
                    }
                    | LogicLiveOp::SessionStatus {
                        project_key,
                        session_id,
                        ..
                    }
                    | LogicLiveOp::CaptureConfig {
                        project_key,
                        session_id,
                        ..
                    }
                    | LogicLiveOp::CaptureStartBurst {
                        project_key,
                        session_id,
                        ..
                    }
                    | LogicLiveOp::CaptureStartStream {
                        project_key,
                        session_id,
                        ..
                    }
                    | LogicLiveOp::ReadSamples {
                        project_key,
                        session_id,
                        ..
                    } => (Some(project_key.clone()), Some(session_id.clone())),
                    LogicLiveOp::SessionList { project_key }
                    | LogicLiveOp::SessionOpen { project_key, .. } => {
                        (Some(project_key.clone()), None)
                    }
                };
                let result = execute_logic_op(&target, &op, LOGIC_CMD_TIMEOUT);
                cmd_cb(LogicLiveEvent {
                    request_id,
                    is_stop: false,
                    project_key,
                    session_id,
                    result,
                });
            }
        });

        let stop_cb = std::sync::Arc::clone(&on_event);
        thread::spawn(move || {
            while let Ok((target, req)) = stop_rx.recv() {
                let request_id = req.stop_seq;
                let project_key = Some(req.project_key.clone());
                let session_id = Some(req.session_id.clone());
                let result = execute_logic_stop(&target, &req, LOGIC_STOP_TIMEOUT);
                stop_cb(LogicLiveEvent {
                    request_id,
                    is_stop: true,
                    project_key,
                    session_id,
                    result,
                });
            }
        });

        Self { cmd_tx, stop_tx }
    }

    pub fn submit(
        &self,
        target: HostTarget,
        request_id: u64,
        op: LogicLiveOp,
    ) -> Result<(), LogicLiveError> {
        self.cmd_tx.try_send((target, request_id, op)).map_err(|_| {
            LogicLiveError::new(CODE_QUEUE_FULL, "queue-full", "逻辑分析仪请求队列已满")
        })
    }

    /// 独立通道提交 STOP：绝不被普通命令阻塞，失败即返回错误供 UI 标未知。
    pub fn submit_stop(
        &self,
        target: HostTarget,
        req: LogicStopRequest,
    ) -> Result<(), LogicLiveError> {
        self.stop_tx.try_send((target, req)).map_err(|_| {
            let mut e = LogicLiveError::new(
                CODE_QUEUE_FULL,
                "stop-queue-full",
                "STOP 通道已满，当前抓取状态未知",
            );
            e.outcome = Some("unknown".to_string());
            e
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::logic_analyzer::IntegrityStatus;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Barrier, Mutex};
    use std::time::Instant;

    fn read_http_req(stream: &mut std::net::TcpStream) -> String {
        let mut buf = [0u8; 8192];
        let n = stream.read(&mut buf).unwrap_or(0);
        String::from_utf8_lossy(&buf[..n]).to_string()
    }

    fn write_http_json(stream: &mut std::net::TcpStream, status: u16, body: &str) {
        let resp = format!(
            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = stream.write_all(resp.as_bytes());
    }

    fn spawn_single_host(
        status: u16,
        body: &str,
    ) -> (HostTarget, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        let resp_body = body.to_string();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                captured_clone.lock().unwrap().push(read_http_req(&mut stream));
                write_http_json(&mut stream, status, &resp_body);
            }
        });
        (
            HostTarget {
                ui_epoch: None,
                host: "127.0.0.1".into(),
                port,
                token: "root-token".into(),
            },
            captured,
            handle,
        )
    }

    #[test]
    fn logic_rejects_invalid_project_key_before_network() {
        let dead = HostTarget {
            ui_epoch: None,
            host: "127.0.0.1".into(),
            port: 1,
            token: "tok".into(),
        };
        for bad in ["", "  ", "uncategorized", "bad\tkey"] {
            let LogicLiveResult::Listed(Err(err)) = execute_logic_op(
                &dead,
                &LogicLiveOp::SessionList { project_key: bad.into() },
                Duration::from_millis(200),
            ) else {
                panic!("bad projectKey {bad:?} must be rejected before network");
            };
            assert_eq!(err.code, CODE_SCOPE_REQUIRED);
        }
    }

    #[test]
    fn logic_sends_shell_kind_and_surfaces_auth_and_disabled_gaps() {
        let auth_denied = r#"{"ok":false,"error":{"code":"logic/authorization-denied","message":"logic action is not authorized for this subject: token-scope-required","details":{"reason":"token-scope-required"}},"executed":false,"outcome":"not-executed"}"#;
        let (target, captured, handle) = spawn_single_host(403, auth_denied);
        let LogicLiveResult::Listed(Err(err)) = execute_logic_op(
            &target,
            &LogicLiveOp::SessionList { project_key: "proj-a".into() },
            Duration::from_secs(3),
        ) else {
            panic!("expected authorization denied");
        };
        handle.join().unwrap();
        let raw_req = captured.lock().unwrap()[0].clone();
        assert!(raw_req.contains("\"client\":{\"kind\":\"shell\"}"), "must never spoof mcp");
        assert_eq!(err.code, CODE_AUTH_DENIED);
        assert_eq!(err.reason, "token-scope-required");
        assert!(err.is_unavailable_gap());

        let disabled = r#"{"ok":false,"error":{"code":"host/internal","message":"逻辑分析仪模块未启用","details":{"reason":"logic-module-disabled"}}}"#;
        let (target2, _, handle2) = spawn_single_host(404, disabled);
        let LogicLiveResult::Listed(Err(err2)) = execute_logic_op(
            &target2,
            &LogicLiveOp::SessionList { project_key: "proj-a".into() },
            Duration::from_secs(3),
        ) else {
            panic!("expected module disabled");
        };
        handle2.join().unwrap();
        assert_eq!(err2.code, CODE_MODULE_DISABLED);
        assert!(err2.is_unavailable_gap());
    }

    #[test]
    fn open_without_project_key_preserves_requested_project_for_stop() {
        // Real Host `logic-session.js` snapshot() omits `projectKey`.
        let open_body = r#"{"ok":true,"value":{"sessionId":"logic-42","deviceRef":"sky:001","captureState":"idle","dirty":false,"leaseId":"lease-9","revision":1,"generation":0}}"#;
        let (target, _, handle) = spawn_single_host(200, open_body);
        let res = execute_logic_op(
            &target,
            &LogicLiveOp::SessionOpen {
                project_key: "proj-a".into(),
                device_ref: Some("sky:001".into()),
                stable_id: None,
                serial_number: None,
            },
            Duration::from_secs(3),
        );
        handle.join().unwrap();

        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        let id = state.next_open_request("proj-a");
        assert!(state.apply_event(LogicLiveEvent {
            request_id: id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: None,
            result: res,
        }));
        assert_eq!(state.project_key.as_deref(), Some("proj-a"));
        assert_eq!(state.active_session_id.as_deref(), Some("logic-42"));
        let pk = state.project_key.clone().unwrap();
        let sid = state.active_session_id.clone().unwrap();
        let stop_req = state.next_stop_request(&pk, &sid);
        assert!(validate_project_key(&stop_req.project_key).is_ok());
    }

    #[test]
    fn open_missing_project_key_rejects_expired_or_switched_context_and_explicit_conflict() {
        // 1. Legacy open omitting projectKey after project switch MUST be rejected.
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        let open_a = state.next_open_request("proj-a");
        state.set_project_key("proj-b");
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: open_a,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-stale".into(),
                device_ref: "sky:001".into(),
                project_key: String::new(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                lease_id: Some("lease-a".into()),
                revision: 1,
                generation: 0,
            })),
        }));
        assert!(state.active_session_id.is_none());
        assert_eq!(state.project_key.as_deref(), Some("proj-b"));

        // 2. Legacy open omitting projectKey with unverified/mismatched request_id MUST be rejected.
        let open_b = state.next_open_request("proj-b");
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: open_b + 5,
            is_stop: false,
            project_key: Some("proj-b".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-unverified".into(),
                device_ref: "sky:002".into(),
                project_key: String::new(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                lease_id: None,
                revision: 1,
                generation: 0,
            })),
        }));
        assert!(state.active_session_id.is_none());

        // 3. Explicit conflicting projectKey MUST be rejected even with matching request_id.
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: open_b,
            is_stop: false,
            project_key: Some("proj-b".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-conflict".into(),
                device_ref: "sky:003".into(),
                project_key: "proj-other".into(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                lease_id: Some("lease-x".into()),
                revision: 2,
                generation: 1,
            })),
        }));
        assert!(state.active_session_id.is_none());
        assert_eq!(
            state.last_error.as_ref().map(|e| e.reason.as_str()),
            Some("project-key-mismatch")
        );

        // 4. Legacy open omitting projectKey issued BEFORE a STOP barrier MUST be rejected.
        let open_pre_stop = state.next_open_request("proj-b");
        let _stop_req = state.next_stop_request("proj-b", "logic-prev");
        // STOP fails -> Unknown + dirty, pending_stop cleared
        state.pending_stop = false;
        state.capture_state = CaptureLifecycle::Unknown;
        state.dirty = true;
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: open_pre_stop,
            is_stop: false,
            project_key: Some("proj-b".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-pre-stop".into(),
                device_ref: "sky:004".into(),
                project_key: String::new(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                lease_id: None,
                revision: 3,
                generation: 1,
            })),
        }));
        assert!(state.active_session_id.is_none());
        assert_eq!(state.capture_state, CaptureLifecycle::Unknown);
        assert!(state.dirty);

        // 5. Fresh matching open omitting projectKey succeeds and allows STOP on active session.
        let open_ok = state.next_open_request("proj-b");
        assert!(state.apply_event(LogicLiveEvent {
            request_id: open_ok,
            is_stop: false,
            project_key: Some("proj-b".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-ok".into(),
                device_ref: "sky:005".into(),
                project_key: String::new(),
                capture_state: CaptureLifecycle::Streaming,
                dirty: false,
                lease_id: Some("lease-ok".into()),
                revision: 4,
                generation: 2,
            })),
        }));
        assert_eq!(state.active_session_id.as_deref(), Some("logic-ok"));
        assert_eq!(state.project_key.as_deref(), Some("proj-b"));
        let stop2 = state.next_stop_request("proj-b", "logic-ok");
        assert!(state.apply_event(LogicLiveEvent {
            request_id: stop2.stop_seq,
            is_stop: true,
            project_key: Some("proj-b".into()),
            session_id: Some("logic-ok".into()),
            result: LogicLiveResult::Stopped(Ok(LogicStopResult {
                session_id: "logic-ok".into(),
                capture_state: CaptureLifecycle::StreamStopped,
                dirty: false,
                revision: Some(5),
                generation: Some(2),
                lease_id: Some("lease-ok".into()),
                confirmed_stopped: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert!(!state.dirty);
    }

    #[test]
    fn control_acks_update_revision_and_generation_for_cas() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        let open_id = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: open_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: None,
            result: LogicLiveResult::Opened(Ok(LogicSessionSummary {
                session_id: "logic-1".into(),
                device_ref: "sky:1".into(),
                project_key: "proj-a".into(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                lease_id: Some("l1".into()),
                revision: 1,
                generation: 0,
            })),
        }));

        let cfg_id = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: cfg_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Configured(Ok(LogicControlAck {
                session_id: Some("logic-1".into()),
                capture_state: Some(CaptureLifecycle::Idle),
                dirty: Some(false),
                revision: Some(2),
                generation: Some(0),
                lease_id: Some("l1".into()),
                capture_id: None,
            })),
        }));
        assert_eq!(state.revision, 2);

        let start_id = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: start_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Started(Ok(LogicControlAck {
                session_id: Some("logic-1".into()),
                capture_state: Some(CaptureLifecycle::Streaming),
                dirty: Some(false),
                revision: Some(3),
                generation: Some(7),
                lease_id: Some("l1".into()),
                capture_id: Some("cap-7".into()),
            })),
        }));
        assert_eq!(state.revision, 3);
        assert_eq!(state.generation, 7);
        assert_eq!(state.active_capture_id.as_deref(), Some("cap-7"));
    }

    #[test]
    fn stop_is_independent_of_blocked_command_lane_and_omits_preconditions() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let release_slow = Arc::new(Barrier::new(2));
        let release_slow_srv = Arc::clone(&release_slow);
        let stop_seen = Arc::new(Mutex::new(None::<String>));
        let stop_seen_srv = Arc::clone(&stop_seen);

        let srv = thread::spawn(move || {
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let req = read_http_req(&mut stream);
                let stop_seen_inner = Arc::clone(&stop_seen_srv);
                let release_inner = Arc::clone(&release_slow_srv);
                thread::spawn(move || {
                    if req.contains("\"action\":\"stop\"") {
                        *stop_seen_inner.lock().unwrap() = Some(req);
                        write_http_json(
                            &mut stream,
                            200,
                            r#"{"ok":true,"value":{"sessionId":"logic-1","captureState":"stream_stopped","dirty":false,"revision":4,"generation":1}}"#,
                        );
                    } else {
                        release_inner.wait();
                        write_http_json(
                            &mut stream,
                            200,
                            r#"{"ok":true,"value":{"devices":[],"sessions":[],"invalidDeviceCount":0}}"#,
                        );
                    }
                });
            }
        });

        let (ev_tx, ev_rx) = mpsc::channel();
        let client = LiveLogicClient::spawn(move |ev| {
            let _ = ev_tx.send(ev);
        });
        let target = HostTarget {
            ui_epoch: None,
            host: "127.0.0.1".into(),
            port,
            token: "tok".into(),
        };

        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        let list_id = state.next_cmd_request_id();
        client
            .submit(
                target.clone(),
                list_id,
                LogicLiveOp::SessionList { project_key: "proj-a".into() },
            )
            .unwrap();
        let started = Instant::now();
        let stop_req = state.next_stop_request("proj-a", "logic-1");
        client.submit_stop(target, stop_req).unwrap();

        let first = ev_rx.recv_timeout(Duration::from_secs(2)).expect("STOP must not wait on list");
        assert!(first.is_stop, "STOP must overtake blocked command lane");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(state.apply_event(first));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert_eq!(state.revision, 4);
        assert!(!state.dirty);

        let raw_stop = stop_seen.lock().unwrap().clone().unwrap();
        assert!(!raw_stop.contains("expectedDeviceRef"));
        assert!(!raw_stop.contains("leaseId"));
        assert!(!raw_stop.contains("revision"));

        release_slow.wait();
        let second = ev_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(!second.is_stop);
        srv.join().unwrap();
    }

    #[test]
    fn late_started_and_status_before_stop_never_clear_unknown_or_dirty() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        state.capture_state = CaptureLifecycle::Streaming;

        let in_flight_start = state.next_cmd_request_id();
        let in_flight_status = state.next_cmd_request_id();
        let stop_req = state.next_stop_request("proj-a", "logic-1");

        // STOP times out -> Unknown + dirty
        assert!(state.apply_event(LogicLiveEvent {
            request_id: stop_req.stop_seq,
            is_stop: true,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Stopped(Err(LogicLiveError {
                code: CODE_TIMEOUT.into(),
                reason: "stop-timeout".into(),
                message: "STOP timed out".into(),
                executed: Some(true),
                outcome: Some("unknown".into()),
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::Unknown);
        assert!(state.dirty);

        // Late Started(Ok) issued before STOP must be rejected!
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: in_flight_start,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Started(Ok(LogicControlAck {
                session_id: Some("logic-1".into()),
                capture_state: Some(CaptureLifecycle::Streaming),
                dirty: Some(false),
                revision: Some(9),
                generation: Some(2),
                lease_id: None,
                capture_id: None,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::Unknown);
        assert!(state.dirty);

        // Late Status(Ok) issued before STOP must also be rejected!
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: in_flight_status,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::StreamStopped,
                dirty: false,
                revision: 9,
                generation: 2,
                lease_id: None,
                capture_id: None,
                complete: Some(true),
                reconciled: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::Unknown);
        assert!(state.dirty);

        // Fresh Status(Ok) issued AFTER STOP reconciles cleanly.
        let fresh_status = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: fresh_status,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::StreamStopped,
                dirty: false,
                revision: 10,
                generation: 2,
                lease_id: Some("lease-1".into()),
                capture_id: Some("cap-1".into()),
                complete: Some(false),
                reconciled: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert!(!state.dirty);
    }

    #[test]
    fn parse_samples_preserves_breaks_bad_frames_timeout_odd_tail_and_rate() {
        // Real Host TIM4 rate shape + breaks[] + badFrames => MUST NOT claim exact linear time axis or Complete!
        let b64 = base64::engine::general_purpose::STANDARD.encode([0x01u8, 0x02, 0x03, 0x04, 0x05]);
        let json = parse_json_strict(&format!(
            r#"{{
  "sessionId": "logic-1",
  "captureId": "cap-7",
  "generation": 2,
  "revision": 4,
  "mode": "stream",
  "width": 16,
  "offsetBytes": 0,
  "sampleStart": 0,
  "dataBase64": "{b64}",
  "eof": false,
  "nextOffset": 4,
  "nextCursor": "cur-2",
  "complete": true,
  "hostRingOverwritten": 0,
  "integrity": {{"ok": true, "complete": true, "badFrames": 2, "flags": 2, "reasons": [], "seqGaps": 0}},
  "rate": {{"source": "tim4", "mechanism": "tim4-pwm", "hz": 25000000, "known": true, "calibrated": false, "precise": true, "clk_actual_hz": 25000000}},
  "capture": {{
    "breaksOverflow": true,
    "firstDroppedOffsetBytes": 2,
    "breaks": [{{"offsetBytes": 2, "offsetSamples": 1, "aligned": false, "phaseUnknown": true, "reason": "seq-gap", "reasons": ["seq-gap"]}}],
    "status": {{"clk_src": 1, "clk_actual_hz": 25000000, "samples_captured": 2, "pssi_ovr_count": 0, "dma_error_count": 0, "stream_dropped_bytes": 0, "flags": 2}}
  }}
}}"#
        ))
        .unwrap();
        let page = parse_samples_page(&json).unwrap();
        assert!(!page.eof);
        assert_eq!(page.next_cursor.as_deref(), Some("cur-2"));
        assert_eq!(page.leftover_bytes, 1, "odd 16-bit base64 trailing byte must not be dropped silently");
        assert!(!page.complete);
        assert!(page.capture.timeout);
        assert!(!page.capture.gaps.is_empty());
        assert!(!page.capture.absolute_time_axis_available());
        assert!(!matches!(page.capture.integrity_status(), IntegrityStatus::Complete));

        // Invalid sample element must fail closed instead of being silently skipped.
        let bad_arr = parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"cap-9","generation":1,"revision":1,"width":8,"samples":[1,999,2],"complete":true,"eof":true}"#,
        )
        .unwrap();
        assert!(parse_samples_page(&bad_arr).is_err());

        // Self-clock real Host shape: source=self-clock, known=false, hz=null.
        let self_clk = parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"cap-10","generation":1,"revision":1,"width":8,"samples":[0,1,0,1],"complete":true,"eof":true,"rate":{"source":"self-clock","mechanism":"sw-toggle","hz":null,"known":false,"calibrated":false,"precise":false,"clk_actual_hz":0}}"#,
        )
        .unwrap();
        let sc_page = parse_samples_page(&self_clk).unwrap();
        assert!(matches!(sc_page.capture.integrity_status(), IntegrityStatus::UnknownRate(_)));
    }

    #[test]
    fn capture_change_discards_only_previous_capture_pagination() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        let page = parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"A","generation":3,"revision":2,"width":8,"samples":[0,1],"eof":false,"nextOffset":2,"nextCursor":"c1","complete":true}"#,
        ).unwrap();
        let request_id = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id, is_stop: false, project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Samples(Ok(parse_samples_page(&page).unwrap())),
        }));
        state.update_capture(Some(3), Some("A"));
        assert_eq!(state.next_cursor.as_deref(), Some("c1"));
        assert_eq!(state.next_offset, Some(2));
        state.apply_control_ack(&LogicControlAck {
            session_id: Some("logic-1".into()), capture_state: None, dirty: Some(false),
            revision: Some(3), generation: Some(3), lease_id: None, capture_id: Some("B".into()),
        });
        assert_eq!(state.active_capture_id.as_deref(), Some("B"));
        assert!(state.latest_capture.is_none() && !state.eof);
        assert_eq!((state.next_cursor.take(), state.next_offset), (None, None));
        state.next_offset = Some(4);
        state.update_capture(Some(4), Some("B"));
        assert_eq!(state.next_offset, None);
    }

    #[test]
    fn pagination_accumulates_pages_and_records_sample_start_jump() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        state.capture_state = CaptureLifecycle::BurstDone;

        let p1_json = parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"cap-1","generation":3,"revision":2,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[0,1],"eof":false,"nextOffset":2,"nextCursor":"c1","complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}"#,
        )
        .unwrap();
        let p2_json = parse_json_strict(
            r#"{"sessionId":"logic-1","captureId":"cap-1","generation":3,"revision":2,"width":8,"offsetBytes":2,"sampleStart":2,"samples":[1,0],"eof":true,"complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}"#,
        )
        .unwrap();
        let id1 = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: id1,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Samples(Ok(parse_samples_page(&p1_json).unwrap())),
        }));
        assert!(!state.eof);
        assert!(!state.latest_capture.as_ref().unwrap().complete, "non-EOF page must not be marked complete");
        assert_eq!(state.latest_capture.as_ref().unwrap().reported_sample_count, 0);
        let id2 = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: id2,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Samples(Ok(parse_samples_page(&p2_json).unwrap())),
        }));
        assert!(state.eof);
        let merged = state.latest_capture.as_ref().unwrap();
        assert_eq!(merged.samples, vec![0, 1, 1, 0]);
        assert!(merged.complete, "clean capture reaching EOF should become complete");
        assert_eq!(merged.reported_sample_count, 4);
    }

    #[test]
    fn read_samples_rejects_limit_above_host_max_16384_before_network() {
        let dead = HostTarget {
            ui_epoch: None,
            host: "127.0.0.1".into(),
            port: 1,
            token: "tok".into(),
        };
        for bad in [0u32, LOGIC_MAX_PAGE_BYTES + 1, 65536] {
            let LogicLiveResult::Samples(Err(err)) = execute_logic_op(
                &dead,
                &LogicLiveOp::ReadSamples {
                    project_key: "proj-a".into(),
                    session_id: "logic-1".into(),
                    capture_id: Some("cap-1".into()),
                    generation: Some(1),
                    cursor: None,
                    offset_bytes: Some(0),
                    limit: Some(bad),
                },
                Duration::from_millis(200),
            ) else {
                panic!("limit={bad} must be rejected before network");
            };
            assert_eq!(err.code, "logic/invalid-argument");
            assert_eq!(err.reason, "invalid-limit");
        }
    }

    #[test]
    fn confirmed_stop_still_rejects_late_started_status_and_replays_and_project_roundtrip() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        state.capture_state = CaptureLifecycle::Streaming;

        let in_flight_start = state.next_cmd_request_id();
        let in_flight_status = state.next_cmd_request_id();
        let stop_req = state.next_stop_request("proj-a", "logic-1");

        // Independent STOP confirms StreamStopped first.
        assert!(state.apply_event(LogicLiveEvent {
            request_id: stop_req.stop_seq,
            is_stop: true,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Stopped(Ok(LogicStopResult {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::StreamStopped,
                dirty: false,
                revision: Some(5),
                generation: Some(2),
                lease_id: Some("l1".into()),
                confirmed_stopped: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert!(!state.dirty);

        // Duplicate STOP replay MUST be rejected.
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: stop_req.stop_seq,
            is_stop: true,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Stopped(Err(LogicLiveError::new(
                CODE_TIMEOUT,
                "replay",
                "replayed stop error",
            ))),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);

        // Late Started(Ok) and Status(Ok) issued BEFORE confirmed STOP MUST still be rejected!
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: in_flight_start,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Started(Ok(LogicControlAck {
                session_id: Some("logic-1".into()),
                capture_state: Some(CaptureLifecycle::Streaming),
                dirty: Some(false),
                revision: Some(9),
                generation: Some(3),
                lease_id: None,
                capture_id: None,
            })),
        }));
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: in_flight_status,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::Streaming,
                dirty: false,
                revision: 9,
                generation: 3,
                lease_id: None,
                capture_id: None,
                complete: Some(false),
                reconciled: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert_eq!(state.revision, 5);

        // Fresh Status issued AFTER STOP succeeds, but duplicate replay of the same ID fails.
        let fresh_id = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: fresh_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::Idle,
                dirty: false,
                revision: 6,
                generation: 2,
                lease_id: Some("l1".into()),
                capture_id: None,
                complete: Some(false),
                reconciled: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::Idle);
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: fresh_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::Streaming,
                dirty: false,
                revision: 99,
                generation: 99,
                lease_id: None,
                capture_id: None,
                complete: Some(false),
                reconciled: true,
            })),
        }));
        assert_eq!(state.capture_state, CaptureLifecycle::Idle);

        // Project roundtrip A -> B -> A must reject the boundary ID issued before switching away.
        let boundary_id = state.next_cmd_request_id();
        state.set_project_key("proj-b");
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-2".into());
        assert!(!state.apply_event(LogicLiveEvent {
            request_id: boundary_id,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-2".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-2".into(),
                capture_state: CaptureLifecycle::Streaming,
                dirty: false,
                revision: 77,
                generation: 77,
                lease_id: None,
                capture_id: None,
                complete: Some(false),
                reconciled: true,
            })),
        }));
        assert_eq!(state.revision, 0);
    }

    #[test]
    fn non_eof_page_not_complete_global_zero_break_stays_at_zero_and_ovr_dma_flags_preserved() {
        let mut state = LogicLiveState::default();
        state.set_project_key("proj-a");
        state.active_session_id = Some("logic-1".into());
        state.capture_state = CaptureLifecycle::BurstDone;

        // Global break at offsetSamples=0 repeated across page 1 (eof=false) and page 2 (eof=true).
        let p1 = parse_samples_page(
            &parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-z","generation":1,"revision":1,"width":8,"offsetBytes":0,"sampleStart":0,"samples":[0,1],"eof":false,"nextOffset":2,"nextCursor":"c1","complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000},"capture":{"breaks":[{"offsetBytes":0,"offsetSamples":0,"aligned":true,"reason":"start-break"}]}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        assert!(!p1.complete);
        assert!(!p1.capture.complete);
        assert!(!matches!(p1.capture.integrity_status(), IntegrityStatus::Complete));
        assert_eq!(p1.capture.gaps[0].at_sample, 0);

        let id1 = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: id1,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Samples(Ok(p1)),
        }));

        let p2 = parse_samples_page(
            &parse_json_strict(
                r#"{"sessionId":"logic-1","captureId":"cap-z","generation":1,"revision":1,"width":8,"offsetBytes":2,"sampleStart":2,"samples":[1,0],"eof":true,"complete":true,"rate":{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000},"capture":{"breaks":[{"offsetBytes":0,"offsetSamples":0,"aligned":true,"reason":"start-break"}]}}"#,
            )
            .unwrap(),
        )
        .unwrap();
        let id2 = state.next_cmd_request_id();
        assert!(state.apply_event(LogicLiveEvent {
            request_id: id2,
            is_stop: false,
            project_key: Some("proj-a".into()),
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Samples(Ok(p2)),
        }));
        let merged = state.latest_capture.as_ref().unwrap();
        assert!(!merged.complete);
        assert_eq!(merged.gaps.len(), 1, "global offset-0 break must not drift or duplicate at page boundary");
        assert_eq!(merged.gaps[0].at_sample, 0);

        // OVR and DMA_ERR flag bits must be preserved even when counters are 0.
        let flags_val = LA_STAT_FLAG_OVR | LA_STAT_FLAG_DMA_ERR;
        let flagged = parse_samples_page(
            &parse_json_strict(&format!(
                r#"{{"sessionId":"logic-1","captureId":"cap-f","generation":2,"revision":2,"width":8,"samples":[0,1],"eof":true,"complete":true,"integrity":{{"ok":true,"complete":true,"flags":{flags_val},"pssi_ovr_count":0,"dma_error_count":0}},"rate":{{"source":"tim4","hz":1000000,"known":true,"calibrated":false,"precise":true,"clk_actual_hz":1000000}}}}"#
            ))
            .unwrap(),
        )
        .unwrap();
        assert!(!flagged.complete);
        assert!(!flagged.capture.complete);
        assert!(flagged.capture.counters.ovr >= 1);
        assert!(flagged.capture.counters.dma_err >= 1);
        assert!(flagged.capture.integrity_reasons.iter().any(|r| r == "flags-ovr"));
        assert!(flagged.capture.integrity_reasons.iter().any(|r| r == "flags-dma-err"));
    }
}
