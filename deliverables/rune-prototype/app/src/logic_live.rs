//! 逻辑分析仪真实 Host 数据源客户端与异步工作线程（item 346 P7，仅 Rune 端）。
//!
//! 关键约束：
//! - 严禁 Mock 回退：无会话/模块未启用/权限拒绝/通信失败一律显式不可用；
//! - 项目身份校验：发起前拒绝空值、空白、控制字符、`uncategorized`；
//! - 人机权限与审计边界：默认固定 `client.kind = "shell"`，绝不伪造 `kind: "mcp"` 注册
//!   项目令牌绕过 Host `authorizeHostAction`（当前 Host `logic-service.js` 要求
//!   `scope.level === "project"`，而 root token 为 `global`，此后端缺口显式呈现为
//!   `logic/authorization-denied`）；
//! - 异步不阻塞：普通命令（list/open/close/status/config/start/read/edges）与 `stop`
//!   使用**两条独立线程与有界通道**；`stop` 不携带前置条件（expectedDeviceRef/leaseId/
//!   revision），任何慢请求都不会阻塞 `stop` 提交；
//! - `stop` 失败/超时/结果不确定时强制置 `CaptureLifecycle::Unknown` 与 `dirty = true`，
//!   UI 明确显示“未知”（绝不伪装成已停止），并引导通过只读 `status` 对账恢复。

#![allow(dead_code)]

use base64::Engine as _;
use std::sync::mpsc::{self, SyncSender};
use std::thread;
use std::time::Duration;

use crate::bench::validate_project_key_strict;
use crate::bench_live::HostTarget;
use crate::host_source::{Json, http_request_with, json_escape, parse_json_strict};
use crate::logic_analyzer::{
    CaptureMode, ClockSource, ConnectionState, DEFAULT_CHANNEL_NAMES, HardwareCounters,
    LogicCapture, LogicWidth, RateInfo,
};

pub const LOGIC_RPC_ENDPOINT: &str = "/rpc";
pub const LOGIC_CMD_TIMEOUT: Duration = Duration::from_secs(10);
pub const LOGIC_STOP_TIMEOUT: Duration = Duration::from_secs(6);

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
    pub confirmed_stopped: bool,
}

/// `logic.read samples` 解析后的分页结果（携带可直接进入 `LogicAnalyzerState` 的 `LogicCapture`）。
#[derive(Clone, Debug)]
pub struct LogicSamplesPage {
    pub session_id: String,
    pub capture_id: String,
    pub generation: u64,
    pub revision: u64,
    pub eof: bool,
    pub next_offset: Option<u64>,
    pub next_cursor: Option<String>,
    pub complete: bool,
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
    Configured(Result<Json, LogicLiveError>),
    Started(Result<CaptureLifecycle, LogicLiveError>),
    Samples(Result<LogicSamplesPage, LogicLiveError>),
    Stopped(Result<LogicStopResult, LogicLiveError>),
}

#[derive(Clone, Debug)]
pub struct LogicLiveEvent {
    pub request_id: u64,
    pub is_stop: bool,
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
    pub stop_seq: u64,
    pub applied_stop_seq: u64,
    pub pending_stop: bool,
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
            stop_seq: 0,
            applied_stop_seq: 0,
            pending_stop: false,
        }
    }

    pub fn is_active_for(&self, selected_session_id: Option<&str>) -> bool {
        match (self.active_session_id.as_deref(), selected_session_id) {
            (Some(active), Some(selected)) => active == selected,
            _ => false,
        }
    }

    pub fn next_stop_request(&mut self, project_key: &str, session_id: &str) -> LogicStopRequest {
        self.stop_seq = self.stop_seq.saturating_add(1);
        self.pending_stop = true;
        self.capture_state = CaptureLifecycle::Stopping;
        LogicStopRequest {
            stop_seq: self.stop_seq,
            project_key: project_key.to_string(),
            session_id: session_id.to_string(),
        }
    }

    /// 供主线程消费异步事件（含独立 `stop` 通道乱序防护与未知态保持）。
    pub fn apply_event(&mut self, ev: LogicLiveEvent) {
        if ev.is_stop {
            if ev.request_id < self.applied_stop_seq {
                return;
            }
            self.applied_stop_seq = ev.request_id;
            self.pending_stop = false;
            match ev.result {
                LogicLiveResult::Stopped(Ok(stopped)) if stopped.confirmed_stopped => {
                    self.capture_state = stopped.capture_state;
                    self.dirty = stopped.dirty;
                    self.last_error = None;
                    self.last_status_note = Some(format!(
                        "STOP 已确认：{}",
                        self.capture_state.label()
                    ));
                }
                LogicLiveResult::Stopped(Ok(stopped)) => {
                    // 未确认已停止：强制按未知态处理，禁止显示“已停止”。
                    self.capture_state = CaptureLifecycle::Unknown;
                    self.dirty = true;
                    let _ = stopped;
                    self.last_status_note = Some("STOP 未确认，当前状态未知，请执行 status 对账".to_string());
                }
                LogicLiveResult::Stopped(Err(err)) => {
                    self.capture_state = CaptureLifecycle::Unknown;
                    self.dirty = true;
                    self.last_status_note = Some(format!(
                        "STOP 失败，当前状态未知（{}）：{} — 请执行 status 对账",
                        err.code, err.message
                    ));
                    self.last_error = Some(err);
                }
                _ => {}
            }
            return;
        }

        match ev.result {
            LogicLiveResult::Listed(Ok(list)) => {
                self.unavailable = None;
                self.last_error = None;
                self.devices = list.devices;
                self.sessions = list.sessions;
            }
            LogicLiveResult::Listed(Err(err)) => {
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
            }
            LogicLiveResult::Opened(Ok(session)) => {
                self.unavailable = None;
                self.last_error = None;
                self.active_session_id = Some(session.session_id);
                self.device_ref = Some(session.device_ref);
                self.project_key = Some(session.project_key);
                self.lease_id = session.lease_id;
                self.revision = session.revision;
                self.generation = session.generation;
                self.capture_state = session.capture_state;
                self.dirty = session.dirty;
            }
            LogicLiveResult::Opened(Err(err)) => {
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
            }
            LogicLiveResult::Closed(Ok(closed_id)) => {
                if self.active_session_id.as_deref() == Some(closed_id.as_str()) {
                    self.active_session_id = None;
                    self.lease_id = None;
                    self.capture_state = CaptureLifecycle::Idle;
                    self.dirty = false;
                }
            }
            LogicLiveResult::Closed(Err(err)) => {
                self.last_error = Some(err);
            }
            LogicLiveResult::Status(Ok(status)) => {
                self.unavailable = None;
                self.last_error = None;
                self.revision = status.revision;
                self.generation = status.generation;
                if let Some(lease_id) = status.lease_id {
                    self.lease_id = Some(lease_id);
                }
                self.capture_state = status.capture_state;
                self.dirty = status.dirty;
                if status.reconciled {
                    self.last_status_note = Some(format!(
                        "已通过只读 status 对账：{}",
                        self.capture_state.label()
                    ));
                }
            }
            LogicLiveResult::Status(Err(err)) => {
                if err.is_unavailable_gap() {
                    self.unavailable = Some(err.clone());
                }
                self.last_error = Some(err);
            }
            LogicLiveResult::Configured(Ok(_)) => {
                self.last_error = None;
            }
            LogicLiveResult::Configured(Err(err)) => {
                self.last_error = Some(err);
            }
            LogicLiveResult::Started(Ok(state)) => {
                self.last_error = None;
                self.capture_state = state;
            }
            LogicLiveResult::Started(Err(err)) => {
                self.last_error = Some(err);
            }
            LogicLiveResult::Samples(Ok(page)) => {
                self.unavailable = None;
                self.last_error = None;
                self.revision = page.revision;
                self.generation = page.generation;
                self.latest_capture = Some(page.capture);
            }
            LogicLiveResult::Samples(Err(err)) => {
                self.last_error = Some(err);
            }
            LogicLiveResult::Stopped(_) => {}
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

fn parse_session_summary(value: &Json) -> Result<LogicSessionSummary, LogicLiveError> {
    let session_id = optional_string(value, "sessionId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-session-id", "响应缺少 sessionId")
    })?;
    let device_ref = optional_string(value, "deviceRef").unwrap_or_default();
    let project_key = optional_string(value, "projectKey").unwrap_or_default();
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

fn parse_list_value(value: &Json) -> Result<LogicListSnapshot, LogicLiveError> {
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
            sessions.push(parse_session_summary(row)?);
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
        confirmed_stopped,
    }
}

/// 解析 `logic.read samples` 响应，严格保留完整度/缺口/溢出/时钟不确定性语义。
pub fn parse_samples_page(value: &Json) -> Result<LogicSamplesPage, LogicLiveError> {
    let session_id = optional_string(value, "sessionId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-session-id", "samples 响应缺少 sessionId")
    })?;
    let capture_id = optional_string(value, "captureId").ok_or_else(|| {
        LogicLiveError::new(CODE_INVALID_RESPONSE, "missing-capture-id", "samples 响应缺少 captureId")
    })?;
    let generation = optional_u64(value, "generation").unwrap_or(0);
    let revision = optional_u64(value, "revision").unwrap_or(0);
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
    let mode = match optional_string(value, "mode").as_deref() {
        Some("stream") => CaptureMode::Stream,
        _ => CaptureMode::Burst1MiB,
    };
    let phase_unknown = optional_bool(value, "phaseUnknown").unwrap_or(false);
    let samples_suppressed = optional_bool(value, "samplesSuppressed").unwrap_or(false);

    let samples: Vec<u16> = if samples_suppressed {
        Vec::new()
    } else if let Some(arr) = value.get("samples").and_then(Json::as_array) {
        let mask = width.mask();
        arr.iter()
            .filter_map(Json::as_f64)
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| (v as u16) & mask)
            .collect()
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
            LogicWidth::Bits16 => raw
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect(),
        }
    } else {
        Vec::new()
    };

    let capture_obj = value.get("capture");
    let status_obj = capture_obj.and_then(|c| c.get("status"));
    let integrity_obj = value.get("integrity");
    let clk_src_num = status_obj
        .and_then(|s| optional_u64(s, "clk_src"))
        .or_else(|| value.get("rate").and_then(|r| optional_u64(r, "clkSrc")))
        .unwrap_or(0);
    let clk_src = match clk_src_num {
        1 => ClockSource::Tim4,
        2 | 3 => ClockSource::Internal,
        _ => ClockSource::ExternalPdck,
    };
    let hz = value
        .get("rate")
        .and_then(|r| r.get("hz").or_else(|| r.get("sampleRateHz")))
        .and_then(Json::as_f64)
        .filter(|v| v.is_finite() && *v > 0.0)
        .or_else(|| {
            status_obj
                .and_then(|s| s.get("clk_actual_hz"))
                .and_then(Json::as_f64)
                .filter(|v| v.is_finite() && *v > 0.0)
        });
    let rate = match (clk_src, hz) {
        (ClockSource::Tim4, Some(f)) => RateInfo::tim4(f),
        (ClockSource::Tim4, None) => RateInfo::unknown("TIM4 频率未知（仅样本索引精确）"),
        (ClockSource::ExternalPdck, Some(f))
            if value
                .get("rate")
                .and_then(|r| r.get("exact").or_else(|| r.get("calibrated")))
                .and_then(Json::as_bool)
                == Some(true) =>
        {
            RateInfo::external_calibrated(f)
        }
        (ClockSource::ExternalPdck, _) => RateInfo::external_uncalibrated(),
        (ClockSource::Internal, _) => {
            RateInfo::self_clock("自时钟采样（非均匀，仅样本索引精确）")
        }
    };

    let counters = HardwareCounters {
        ovr: status_obj
            .and_then(|s| optional_u64(s, "pssi_ovr_count"))
            .unwrap_or(0),
        dma_err: status_obj
            .and_then(|s| optional_u64(s, "dma_error_count"))
            .unwrap_or(0),
        seq_gaps: integrity_obj
            .and_then(|i| optional_u64(i, "seqGaps"))
            .unwrap_or(0),
        dropped_bytes: status_obj
            .and_then(|s| optional_u64(s, "stream_dropped_bytes"))
            .unwrap_or(0),
        transfer_bytes: status_obj
            .and_then(|s| optional_u64(s, "stream_bytes_sent").or_else(|| optional_u64(s, "bytes_captured")))
            .unwrap_or(0),
        transfer_ms: 0.0,
        frames: status_obj
            .and_then(|s| optional_u64(s, "stream_chunks"))
            .unwrap_or(0),
    };

    let mut integrity_reasons = Vec::new();
    if let Some(arr) = integrity_obj.and_then(|i| i.get("reasons")).and_then(Json::as_array) {
        for r in arr.iter().filter_map(Json::as_str) {
            if !r.is_empty() && !integrity_reasons.contains(&r.to_string()) {
                integrity_reasons.push(r.to_string());
            }
        }
    }
    if let Some(arr) = value.get("incompleteReasons").and_then(Json::as_array) {
        for r in arr.iter().filter_map(Json::as_str) {
            if !r.is_empty() && !integrity_reasons.contains(&r.to_string()) {
                integrity_reasons.push(r.to_string());
            }
        }
    }
    if phase_unknown && !integrity_reasons.iter().any(|r| r.contains("phase")) {
        integrity_reasons.push("16-bit 字节相位未知，样本不完整".to_string());
    }
    let overwritten = optional_u64(value, "hostRingOverwritten").unwrap_or(0);
    if overwritten > 0 {
        integrity_reasons.push(format!("Host 环形缓冲已覆盖 {overwritten} 字节"));
    }

    let host_complete = optional_bool(value, "complete").unwrap_or(false)
        && optional_bool(integrity_obj.unwrap_or(&Json::Null), "ok").unwrap_or(true)
        && !phase_unknown
        && !samples_suppressed
        && overwritten == 0;
    let reported_sample_count = status_obj
        .and_then(|s| optional_u64(s, "samples_captured"))
        .unwrap_or(samples.len() as u64);

    let capture = LogicCapture {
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
        timeout: false,
        integrity_reasons,
        counters,
        connection: ConnectionState::Ready,
        channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
        decode_bubbles: Vec::new(),
        gaps: Vec::new(),
        unknown_gap_reason: if overwritten > 0 {
            Some(format!("Host ring overwritten {overwritten} bytes"))
        } else {
            None
        },
        seq_gaps_located: false,
        dropped_bytes_located: false,
        ovr_located: false,
        seq_gap_coverage: None,
        dropped_byte_coverage: None,
        ovr_coverage: None,
    };

    Ok(LogicSamplesPage {
        session_id,
        capture_id,
        generation,
        revision,
        eof: optional_bool(value, "eof").unwrap_or(false),
        next_offset: optional_u64(value, "nextOffset"),
        next_cursor: optional_string(value, "nextCursor"),
        complete: host_complete,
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
            let params = format!("{{\"projectKey\":\"{}\",\"action\":\"list\"}}", json_escape(&project));
            LogicLiveResult::Listed(
                call_logic_rpc(target, "logic.session", &params, timeout)
                    .and_then(|v| parse_list_value(&v)),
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
                    .and_then(|v| parse_session_summary(&v)),
            )
        }
        LogicLiveOp::SessionClose { project_key, session_id } => {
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
            LogicLiveResult::Configured(call_logic_rpc(target, "logic.capture", &params, timeout))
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
                call_logic_rpc(target, "logic.capture", &params, timeout).map(|v| {
                    optional_string(&v, "captureState")
                        .map(|s| CaptureLifecycle::from_host_state(&s))
                        .unwrap_or(CaptureLifecycle::BurstRunning)
                }),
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
                call_logic_rpc(target, "logic.capture", &params, timeout).map(|v| {
                    optional_string(&v, "captureState")
                        .map(|s| CaptureLifecycle::from_host_state(&s))
                        .unwrap_or(CaptureLifecycle::Streaming)
                }),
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
                let session_id = match &op {
                    LogicLiveOp::SessionClose { session_id, .. }
                    | LogicLiveOp::SessionStatus { session_id, .. }
                    | LogicLiveOp::CaptureConfig { session_id, .. }
                    | LogicLiveOp::CaptureStartBurst { session_id, .. }
                    | LogicLiveOp::CaptureStartStream { session_id, .. }
                    | LogicLiveOp::ReadSamples { session_id, .. } => Some(session_id.clone()),
                    LogicLiveOp::SessionList { .. } | LogicLiveOp::SessionOpen { .. } => None,
                };
                let result = execute_logic_op(&target, &op, LOGIC_CMD_TIMEOUT);
                cmd_cb(LogicLiveEvent {
                    request_id,
                    is_stop: false,
                    session_id,
                    result,
                });
            }
        });

        let stop_cb = std::sync::Arc::clone(&on_event);
        thread::spawn(move || {
            while let Ok((target, req)) = stop_rx.recv() {
                let request_id = req.stop_seq;
                let session_id = Some(req.session_id.clone());
                let result = execute_logic_stop(&target, &req, LOGIC_STOP_TIMEOUT);
                stop_cb(LogicLiveEvent {
                    request_id,
                    is_stop: true,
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
                            r#"{"ok":true,"value":{"sessionId":"logic-1","captureState":"stream_stopped","dirty":false}}"#,
                        );
                    } else {
                        // Hold the general command lane open until STOP finishes.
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
            host: "127.0.0.1".into(),
            port,
            token: "tok".into(),
        };

        client
            .submit(target.clone(), 1, LogicLiveOp::SessionList { project_key: "proj-a".into() })
            .unwrap();
        let started = Instant::now();
        let mut state = LogicLiveState::default();
        let stop_req = state.next_stop_request("proj-a", "logic-1");
        client.submit_stop(target, stop_req).unwrap();

        let first = ev_rx.recv_timeout(Duration::from_secs(2)).expect("STOP must not wait on list");
        assert!(first.is_stop, "STOP must overtake blocked command lane");
        assert!(started.elapsed() < Duration::from_secs(2));
        state.apply_event(first);
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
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
    fn failed_or_uncertain_stop_marks_state_unknown_and_never_stopped() {
        let mut state = LogicLiveState::default();
        state.unavailable = None;
        state.active_session_id = Some("logic-1".into());
        state.capture_state = CaptureLifecycle::Streaming;

        let req = state.next_stop_request("proj-a", "logic-1");
        let timeout_err = LogicLiveError {
            code: CODE_TIMEOUT.into(),
            reason: "stop-timeout".into(),
            message: "STOP timed out".into(),
            executed: Some(true),
            outcome: Some("unknown".into()),
        };
        state.apply_event(LogicLiveEvent {
            request_id: req.stop_seq,
            is_stop: true,
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Stopped(Err(timeout_err)),
        });
        assert_eq!(state.capture_state, CaptureLifecycle::Unknown);
        assert!(state.dirty);
        assert!(state.status_badge_text().contains("未知"));
        assert!(!state.status_badge_text().contains("已停止"));

        // Reconcile via read-only status clears Unknown only when Host confirms clean non-running state.
        state.apply_event(LogicLiveEvent {
            request_id: 2,
            is_stop: false,
            session_id: Some("logic-1".into()),
            result: LogicLiveResult::Status(Ok(LogicStatusSnapshot {
                session_id: "logic-1".into(),
                capture_state: CaptureLifecycle::StreamStopped,
                dirty: false,
                revision: 5,
                generation: 2,
                lease_id: Some("lease-1".into()),
                capture_id: Some("cap-1".into()),
                complete: Some(false),
                reconciled: true,
            })),
        });
        assert_eq!(state.capture_state, CaptureLifecycle::StreamStopped);
        assert!(!state.dirty);
    }

    #[test]
    fn parse_samples_base64_preserves_width_integrity_and_self_clock() {
        let b64 = base64::engine::general_purpose::STANDARD.encode([0x01u8, 0x02, 0x03, 0x04]);
        let json = parse_json_strict(&format!(
            r#"{{
  "sessionId": "logic-1",
  "captureId": "cap-7",
  "generation": 2,
  "revision": 4,
  "mode": "stream",
  "width": 16,
  "dataBase64": "{b64}",
  "eof": true,
  "complete": true,
  "hostRingOverwritten": 0,
  "integrity": {{"ok": true, "reasons": [], "seqGaps": 0}},
  "rate": {{"hz": 0, "clkSrc": 2, "exact": false}},
  "capture": {{"status": {{"clk_src": 2, "samples_captured": 2, "pssi_ovr_count": 0, "dma_error_count": 0, "stream_dropped_bytes": 0}}}}
}}"#
        ))
        .unwrap();
        let page = parse_samples_page(&json).unwrap();
        assert_eq!(page.capture.samples, vec![0x0201u16, 0x0403u16]);
        assert!(matches!(page.capture.integrity_status(), IntegrityStatus::UnknownRate(_)));

        // Overflow or ring overwrite must never claim Complete.
        let bad = parse_json_strict(&format!(
            r#"{{
  "sessionId": "logic-1",
  "captureId": "cap-8",
  "generation": 3,
  "revision": 5,
  "mode": "burst",
  "width": 8,
  "dataBase64": "{b64}",
  "eof": true,
  "complete": true,
  "hostRingOverwritten": 16,
  "integrity": {{"ok": false, "reasons": ["overflow"], "seqGaps": 1}},
  "rate": {{"hz": 25000000, "clkSrc": 1, "exact": true}},
  "capture": {{"status": {{"clk_src": 1, "samples_captured": 4, "pssi_ovr_count": 2, "dma_error_count": 0, "stream_dropped_bytes": 0}}}}
}}"#
        ))
        .unwrap();
        let bad_page = parse_samples_page(&bad).unwrap();
        assert!(!bad_page.complete);
        assert!(matches!(bad_page.capture.integrity_status(), IntegrityStatus::Overflow(_)));
    }
}
