//! Host 回环 RPC 白名单、事件和日志订阅。
//! 数据源通过 `SKYLIGHT_SOURCE=host` 打开。隔离约定（R1）：
//! - 必须设置 `SKYLIGHT_HOME`（隔离 home）与 `SKYLIGHT_INSTANCE`（与隔离 Host 的 `--instance` 一致）；
//! - 只接受该 home 下 `.host-isolated.json` 标记所记录的 pid 对应的
//!   `skylight/host-<pid>-<token8>.json`；显式 `SKYLIGHT_DISCOVERY` 也必须在同一目录且 pid 一致；
//! - 不按修改时间挑「最新 discovery」；URL 只接受回环地址（127.0.0.1 / ::1）。

use crate::event_hub::EventSink;
use crate::host_lifecycle::{DEV_SESSION_MODEL_FIELD, DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION};
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Receiver;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime};

/// B5：会话、串口（含烧录）、SSH 终端和只读配置查询。
/// B6：壳专用 `devices.list`/`devices.state`（含 `recent`）与只读历史/归档
/// （`logs.sessions/read/prune/settings`、`ssh.archive.get/now`）。
/// 窗口不调用任何调试工具动作（`debug.*` 只由 Agent 经 `/mcp` 发起）。
const ALLOWED_RPC_ACTIONS: &[&str] = &[
    "host.status",
    "sessions.list",
    "sessions.get",
    "sessions.activate",
    "sessions.rename",
    "sessions.close",
    "sessions.retry",
        "serial.open", "serial.write", "serial.configure",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "shell.ssh.guard", "shell.ssh.profiles",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "shell.ports",
        "projects.list", "projects.create", "projects.rename",
        "sessions.persistent.rounds", "sessions.persistent.timeline",
    // PR-B：仅调试会话人工接管（壳专用能力；root+shell 身份）。窗口不调用调试五工具动作。
    "shell.debug.takeover",
];

/// B6：只读观测轮询间隔（与 Electron v1.3 `DEVICE_STATUS_POLL_MS` 同口径）。
const DEVICE_POLL_MS: u64 = 2000;

/// 客户端日志模型硬上限；snapshot 进入事件队列前也裁到这里，避免一次事件过大。
pub(crate) const MAX_SNAPSHOT_LINES: usize = 2000;

/// 回环 URL 的唯一合法形式提示；`split_url` 的报错文案与它保持一致。
const LOOPBACK_URL_HINT: &str =
    "Host URL 必须是回环地址 http://127.0.0.1:端口 或 http://[::1]:端口";


#[derive(Clone, Debug, PartialEq)]
pub struct SessionInfo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub baud: u64,
    pub project: String,
    /// PR-3：项目稳定键（Host `projectKey`；旧运行期行回落 `project`）。
    pub project_key: String,
    /// PR-3：对象层稳定键（Host `objectKey`），用于项目→对象→主题树分组。
    pub object_key: String,
    pub session_type: String,
    pub state: String,
    pub presence: String,
    pub active: bool,
    pub unread: bool,
    /// B6：会话的 PnP 稳定标识（Host `sessions.list` 的 `stableId`），用于与会话端点线索匹配。
    pub stable_id: String,
    /// R2 (F13)：SSH 标签名 `user@host` 的 Host 投影字段。
    pub user: String,
    pub host: String,
    /// R1（item 19）：来源徽标 / 悬停浮窗的 Host 投影字段。
    pub opened_by: String,
    pub agent: String,
    pub opened_at: f64,
    /// 旧悬停卡「串口参数」行：Host `sessions.list` 的帧参数（`dataBits/parity/stopBits/flow`）。
    pub data_bits: u8,
    pub parity: String,
    pub stop_bits: u8,
    pub flow: String,
    /// SSH 端口（旧悬停卡 SSH 详情行）。
    pub port: u64,
    /// 旧 `card.external`：宿主投影有 `external:true` 时悬停卡多一行「外部」。
    pub external: bool,
    /// 旧 `card.error.code/message`：悬停卡与草稿卡的结构化错误块。
    pub error_code: String,
    pub error_message: String,
    /// 旧 `card.hostKeyNotice`：SSH 连接前的主机指纹变更提示。
    pub host_key_notice: bool,
    /// 旧 SSH 卡片 `.dsl-key-status`：Host `sessions.list` 的 `keyStatus`。
    pub key_status: String,
    /// 明窗 PR-1：持久会话卡叠加字段（`sessions.list.persistentSessions`）。空串表示旧运行期行。
    pub dev_session_id: String,
    pub topic_id: String,
    pub topic_name: String,
    pub is_default: bool,
    pub round_count: u64,
    pub active_round_id: String,
    pub interrupted: bool,
    pub gap_count: u64,
    /// 最近一轮关闭原因（如 host-restart/closed）。
    pub close_reason: String,
    /// 当前实际在线的运行期会话 id（离线/已关闭卡为空，不参与日志订阅）。
    pub live_session_id: String,
    /// 视图树需要的对象层字段：对象展示名、同对象主题数（仅 1 条默认会话时可直接打开对象行）。
    pub object_name: String,
    pub topic_count: u64,
    pub latest_round_number: u64,
    /// 观测投影：debug 会话的只读状态（`sessions.list.debugSessions` 或合入的 debug 行）。
    pub debug: Option<DebugSessionInfo>,
}

/// item 253：接管相关只读状态里尚未结算的已接受操作（Host 只读台账投影）。
#[derive(Clone, Debug, PartialEq)]
pub struct AcceptedOperationsInfo {
    /// `pending` / `settled` / `unknown`（缺失、陈旧、离线或读取失败时必须按 `unknown` 处理）。
    pub state: String,
    pub pending: Option<u64>,
    pub settled: Option<bool>,
    pub observed_at: Option<f64>,
    pub source: String,
    pub reason: Option<String>,
    /// 已结算时的完成证据级别：`transport-confirmed`（仅本地驱动确认）或 `device-executed`（设备级完成）。
    pub evidence: Option<String>,
}

impl Default for AcceptedOperationsInfo {
    fn default() -> Self {
        Self {
            state: "unknown".to_string(),
            pending: None,
            settled: None,
            observed_at: None,
            source: String::new(),
            reason: None,
            evidence: None,
        }
    }
}

impl AcceptedOperationsInfo {
    pub fn is_pending(&self) -> bool {
        self.state == "pending" || self.pending.is_some_and(|count| count > 0)
    }

    /// 只有 Host 明确给出已结算且有可核验证据（settled:true、零待办、观察时间、来源、
    /// 可识别的完成证据级别）时才为真。
    pub fn is_verifiably_settled(&self) -> bool {
        let evidence_known = matches!(
            self.evidence.as_deref(),
            None | Some("none") | Some("device-executed") | Some("transport-confirmed")
        );
        self.state == "settled"
            && self.pending == Some(0)
            && self.settled == Some(true)
            && evidence_known
            && self.observed_at.is_some_and(|value| value.is_finite() && value > 0.0)
            && !self.source.trim().is_empty()
    }
}

/// 接管面板的已接受操作静稳判据（证据缺失、陈旧、离线或未知一律不得报静稳）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AcceptedOperationsVerdict {
    Pending,
    /// 仅有本地驱动/流写入确认证据，不能宣称设备级已静稳。
    TransportConfirmed,
    Settled,
    Unknown,
}

/// PR-B / item 243：本机人工主动接管的观测投影（与 sessionId + generation 绑定）。
#[derive(Clone, Debug, PartialEq)]
pub struct DebugTakeoverInfo {
    pub active: bool,
    pub actor: String,
    pub kind: String,
    pub session_id: String,
    pub generation: u64,
    pub handoff_id: Option<String>,
    pub measurement_point: Option<String>,
    pub measurement_intent: Option<String>,
    pub acquired_at: f64,
    pub accepted_operations: AcceptedOperationsInfo,
}

/// debug-tool-service 的只读会话观测（与 Host `sessions.list`/`/events sessions.reset` 共用数据源）。
#[derive(Clone, Debug, PartialEq)]
pub struct DebugSessionInfo {
    pub session_id: String,
    pub project_key: String,
    pub device_ref: String,
    pub probe_ref: String,
    pub state: String,
    pub generation: u64,
    pub cpu_state: String,
    pub cpu_halted: bool,
    pub cpu_source: String,
    pub cpu_stale: bool,
    pub link_state: String,
    pub occupancy: String,
    pub agent: String,
    pub stale: bool,
    pub takeover: Option<DebugTakeoverInfo>,
}

impl DebugSessionInfo {
    /// 人工接管是否有效绑定到当前会话与代次。
    pub fn takeover_active(&self) -> bool {
        self.takeover.as_ref().is_some_and(|takeover| {
            takeover.active && takeover.generation == self.generation && takeover.session_id == self.session_id
        })
    }

    /// item 253：接管面板的已接受操作状态裁决；离线/陈旧/未知/无接管绑定不得显示已静稳。
    pub fn accepted_operations_verdict(&self) -> AcceptedOperationsVerdict {
        if !self.takeover_active() {
            return AcceptedOperationsVerdict::Unknown;
        }
        let Some(takeover) = self.takeover.as_ref() else {
            return AcceptedOperationsVerdict::Unknown;
        };
        let operations = &takeover.accepted_operations;
        // 未知/未证实（例如本地请求已返回但传输或远端执行尚未确认）优先按未知处理，
        // 即使 Host 同时报告了未结算计数，也不能降级成“进行中”或静稳。
        if operations.state == "unknown" {
            return AcceptedOperationsVerdict::Unknown;
        }
        if operations.is_pending() {
            return AcceptedOperationsVerdict::Pending;
        }
        if self.state != "open" || self.link_state != "online" || self.stale_marker() {
            return AcceptedOperationsVerdict::Unknown;
        }
        if operations.is_verifiably_settled() {
            match operations.evidence.as_deref() {
                Some("transport-confirmed") => AcceptedOperationsVerdict::TransportConfirmed,
                Some("device-executed") | Some("none") | None => AcceptedOperationsVerdict::Settled,
                _ => AcceptedOperationsVerdict::Unknown,
            }
        } else {
            AcceptedOperationsVerdict::Unknown
        }
    }

    /// 与 #30 F1 同口径的陈旧判据：链路离线或 CPU 观测已被标 stale（不把空闲计时当陈旧）。
    pub fn effectively_stale(&self) -> bool {
        self.link_state == "offline" || self.cpu_stale
    }

    /// 需要独立展示 `陈旧` 的判据：上述链路/CPU 陈旧，或 Host 观测投影自身已过期。
    pub fn stale_marker(&self) -> bool {
        self.effectively_stale() || self.stale
    }

    /// 工作区树里的只读摘要：先放 CPU / 链路 / 陈旧 / 占用等关键状态，再放 deviceRef /
    /// probeRef / 持有 Agent，避免窄行单行截断时把 CPU 等关键字段遮住。
    /// 陈旧观测不把 lastKnownState/cpu_state 冒充当前事实：显示 `CPU 未知` 并独立标 `陈旧`。
    pub fn summary(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        let stale = self.stale_marker();
        parts.push(if stale || self.cpu_state.is_empty() || self.cpu_state == "unknown" {
            "CPU 未知".to_string()
        } else if self.cpu_halted {
            "CPU 已暂停".to_string()
        } else {
            format!("CPU {}", self.cpu_state)
        });
        parts.push(format!(
            "链路 {}",
            match self.link_state.as_str() {
                "online" => "在线",
                "offline" => "离线",
                _ => "未知",
            }
        ));
        if stale {
            parts.push("陈旧".to_string());
        }
        parts.push(format!(
            "占用 {}",
            match self.occupancy.as_str() {
                "busy" => "占用中",
                "idle" => "空闲",
                _ => "未知",
            }
        ));
        let device = if self.device_ref.is_empty() { "设备未知" } else { self.device_ref.as_str() };
        parts.push(device.to_string());
        if !self.probe_ref.is_empty() {
            parts.push(format!("探针 {}", self.probe_ref));
        }
        if !self.agent.is_empty() {
            parts.push(format!("Agent {}", self.agent));
        }
        parts.join(" · ")
    }
}

impl SessionInfo {
    pub fn is_debug(&self) -> bool {
        self.session_type == "debug" || self.debug.is_some()
    }

    pub fn endpoint(&self) -> String {
        if let Some(debug) = &self.debug {
            debug.summary()
        } else if self.session_type == "ssh" {
            self.path.clone()
        } else if self.baud > 0 {
            format!("{} · {}", self.path, self.baud)
        } else {
            self.path.clone()
        }
    }

    pub fn title(&self) -> String {
        if self.name.trim().is_empty() {
            self.path.clone()
        } else {
            self.name.clone()
        }
    }

    pub fn online(&self) -> bool {
        self.state == "open" && self.presence == "online"
    }
}

/// R5 §5：`shell.ports` 的单个端口（Host `serial-port-catalog.js` 形状的只读子集）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PortInfo {
    pub path: String,
    /// 旧版卡片标签 `path · name`；Host 没给 friendlyName 时回落 path。
    pub name: String,
    pub manufacturer: String,
    pub stable_id: String,
    pub kind: String,
    pub in_use: bool,
}

/// 解析 `shell.ports` 的 `value.ports`（无参数动作；只读枚举，不打开任何端口）。
pub(crate) fn parse_ports(value: &Json) -> Vec<PortInfo> {
    let Some(rows) = value.get("ports").and_then(Json::as_array) else {
        return Vec::new();
    };
    let text = |row: &Json, key: &str| row.get(key).and_then(Json::as_str).unwrap_or("").to_string();
    rows.iter()
        .filter_map(|row| {
            let path = text(row, "path");
            if path.is_empty() {
                return None;
            }
            let name = text(row, "name");
            Some(PortInfo {
                name: if name.is_empty() { path.clone() } else { name },
                path,
                manufacturer: text(row, "manufacturer"),
                stable_id: text(row, "stableId"),
                kind: text(row, "kind"),
                in_use: row.get("inUse").and_then(Json::as_bool).unwrap_or(false),
            })
        })
        .collect()
}

/// 持久化项目注册表投影（壳专用 `projects.list`/`projects.create`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectInfo {
    pub key: String,
    pub name: String,
    pub folders: Vec<String>,
    /// 旧数据合并项目（未持久化，不支持重命名）；来自 Host 列表的 `legacy` 标记。
    pub legacy: bool,
}

fn parse_project_row(row: &Json) -> Option<ProjectInfo> {
    let key = row.get("key").and_then(Json::as_str).unwrap_or("").trim().to_string();
    if key.is_empty() {
        return None;
    }
    let name = row.get("name").and_then(Json::as_str).unwrap_or("").trim().to_string();
    let folders = row
        .get("folders")
        .and_then(Json::as_array)
        .map(|values| values.iter().filter_map(Json::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    Some(ProjectInfo {
        name: if name.is_empty() { key.clone() } else { name },
        key,
        folders,
        legacy: row.get("legacy").and_then(Json::as_bool).unwrap_or(false),
    })
}

/// 解析 `projects.list` 的 `value.projects`。
pub(crate) fn parse_projects(value: &Json) -> Vec<ProjectInfo> {
    let Some(rows) = value.get("projects").and_then(Json::as_array) else {
        return Vec::new();
    };
    rows.iter().filter_map(parse_project_row).collect()
}

/// 解析 `projects.create` 的 `value.project`。
pub(crate) fn parse_project(value: &Json) -> Option<ProjectInfo> {
    value.get("project").and_then(parse_project_row)
}

/// 构造 `projects.create` 参数（名称与源文件夹都由 Host 再次校验与规范化）。
pub(crate) fn project_create_params(name: &str, folders: &[String]) -> String {
    let folders = folders
        .iter()
        .map(|folder| format!("\"{}\"", json_escape(folder)))
        .collect::<Vec<_>>()
        .join(",");
    format!("{{\"name\":\"{}\",\"folders\":[{}]}}", json_escape(name), folders)
}

/// 构造 `projects.rename` 参数（键与名称都由 Host 再次校验）。
pub(crate) fn project_rename_params(key: &str, name: &str) -> String {
    format!(
        "{{\"key\":\"{}\",\"name\":\"{}\"}}",
        json_escape(key),
        json_escape(name)
    )
}

/// 串口会话编辑里要提交的帧参数增量（只带发生变化、且非 None 的字段）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct SerialConfigPatch {
    pub baud_rate: Option<u64>,
    pub data_bits: Option<u8>,
    pub parity: Option<String>,
    pub stop_bits: Option<u8>,
    pub flow: Option<String>,
}

impl SerialConfigPatch {
    pub(crate) fn is_empty(&self) -> bool {
        self.baud_rate.is_none()
            && self.data_bits.is_none()
            && self.parity.is_none()
            && self.stop_bits.is_none()
            && self.flow.is_none()
    }

    /// 拼进 `serial.configure` 的 `{...}` 字段串（不含外层花括号，不含 devSessionId）。
    pub(crate) fn json_fields(&self) -> String {
        let mut fields: Vec<String> = Vec::new();
        if let Some(rate) = self.baud_rate {
            fields.push(format!("\"baudRate\":{rate}"));
        }
        if let Some(bits) = self.data_bits {
            fields.push(format!("\"dataBits\":{bits}"));
        }
        if let Some(parity) = &self.parity {
            fields.push(format!("\"parity\":\"{}\"", json_escape(parity)));
        }
        if let Some(stop) = self.stop_bits {
            fields.push(format!("\"stopBits\":{stop}"));
        }
        if let Some(flow) = &self.flow {
            fields.push(format!("\"flow\":\"{}\"", json_escape(flow)));
        }
        fields.join(",")
    }
}

/// 构造 `serial.configure` 参数（devSessionId + 增量字段）。
pub(crate) fn serial_configure_params(session_id: &str, patch: &SerialConfigPatch) -> String {
    format!(
        "{{\"devSessionId\":\"{}\",{}}}",
        json_escape(session_id),
        patch.json_fields()
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogStreamState {
    Connecting,
    Streaming,
    Reconnecting,
}

impl Default for LogStreamState {
    fn default() -> Self {
        Self::Connecting
    }
}

/// 日志流可见状态（R1）：连接态、忽略帧、重复/缺口、snapshot 截断、队列溢出。
#[derive(Clone, Debug, PartialEq)]
pub struct LogStatus {
    pub state: LogStreamState,
    pub reason: String,
    pub ignored_frames: u64,
    pub duplicate_seq: u64,
    pub gap_lines: u64,
    pub server_dropped_lines: u64,
    pub snapshot_truncated_lines: u64,
    pub snapshot_archived_lines: u64,
    pub snapshot_rebaseline: bool,
    pub reconnects: u64,
    pub queue_dropped_events: u64,
    pub queue_dropped_lines: u64,
    pub last_ignored_type: String,
}

impl Default for LogStatus {
    fn default() -> Self {
        Self {
            state: LogStreamState::Connecting,
            reason: String::new(),
            ignored_frames: 0,
            duplicate_seq: 0,
            gap_lines: 0,
            server_dropped_lines: 0,
            snapshot_truncated_lines: 0,
            snapshot_archived_lines: 0,
            snapshot_rebaseline: false,
            reconnects: 0,
            queue_dropped_events: 0,
            queue_dropped_lines: 0,
            last_ignored_type: String::new(),
        }
    }
}

#[derive(Debug)]
pub enum HostEvent {
    Ssh(String, &'static str, Result<Json,String>),
    Pty(String, u64, crate::ssh::Frame),
    Serial(String, crate::serial::Op, Result<Json,String>),
    Status { running: bool, version: String },
    /// 自带 Host 的运行期占用快照（`host.status.host.occupancy`）。
    Occupancy { exclusive: bool, reasons: Vec<String> },
    Sessions(Vec<SessionInfo>),
    /// B2：某会话已订阅（`Some`，带代次）；`None` 表示 Host 端点变化，全部订阅已清空。
    Subscription { session_id: Option<String>, generation: u64 },
    /// B2：某会话已取消订阅（关闭/不再在列表中）。
    Unsubscribed { session_id: String },
    /// B2：会话控制动作失败（不把 Host 判为断开）。
    ActionError(String),
    /// 日志流状态（连接/重连、忽略帧、重复/缺口、snapshot 截断、队列溢出）。
    LogState {
        session_id: String,
        generation: u64,
        connection: u64,
        status: LogStatus,
    },
    LogReset {
        session_id: String,
        generation: u64,
        connection: u64,
        lines: Vec<LogEntry>,
    },
    LogAppend {
        session_id: String,
        generation: u64,
        connection: u64,
        lines: Vec<LogEntry>,
    },
    /// B6：`devices.list` 只读投影（壳专用；无任何调试动作调用）。
    DeviceList { json: Json, at: f64 },
    /// R5 §5：`shell.ports` 的原始信封结果（只读端口目录）。
    Ports { request_id: u64, outcome: Result<Json, RpcFailure> },
    /// 项目注册表列表结果（壳专用 `projects.list`）。
    ProjectsList { request_id: u64, outcome: Result<Vec<ProjectInfo>, RpcFailure> },
    /// 项目创建结果（壳专用 `projects.create`）。
    ProjectCreated { request_id: u64, outcome: Result<ProjectInfo, RpcFailure> },
    /// 项目重命名结果（壳专用 `projects.rename`）。
    ProjectRenamed { request_id: u64, outcome: Result<ProjectInfo, RpcFailure> },
    /// 会话编辑结果（`sessions.rename` 后可接 `serial.configure`，按序执行）。
    SessionEdit { request_id: u64, outcome: Result<Json, RpcFailure> },
    /// B6：某匹配设备的 `devices.state` 只读投影（含 `recent`）。
    DeviceState { device_id: String, json: Json, at: f64 },
    /// PR-B：人工主动接管动作（acquire/release/halt/resume/close）的 Host 读回结果。
    DebugTakeover {
        request_id: u64,
        session_id: String,
        generation: u64,
        op: String,
        outcome: Result<Json, RpcFailure>,
    },
    /// B6：单设备状态读取失败（保留上一拍数据并提示）。
    DeviceStateError { device_id: String, message: String, at: f64 },
    /// B6：设备列表轮询失败（保留上一拍数据并提示）。
    DevicePollError { message: String, at: f64 },
    /// B6：历史/归档只读请求的结果。
    B6 { request_id: u64, outcome: B6Outcome },
    /// PR-3：持久会话轮次摘要分页结果（懒加载，最新在前）。
    PersistentRounds {
        request_id: u64,
        dev_session_id: String,
        offset: u64,
        cursor: Option<String>,
        outcome: Result<PersistentRoundsPage, RpcFailure>,
    },
    /// PR-3：持久会话单轮时间线懒加载结果（事件 + 原始归档分页）。
    PersistentTimeline {
        request_id: u64,
        dev_session_id: String,
        round_id: String,
        event_offset: u64,
        offset_bytes: u64,
        outcome: Result<PersistentTimeline, RpcFailure>,
    },
    /// item 346 P7：真实 Host Bench `/mcp` 异步结果（不写入 ALLOWED_RPC_ACTIONS）。
    BenchLive(crate::bench_live::LiveBenchEvent),
    /// item 346 P7：真实 Host Logic 分析仪异步结果（含独立 STOP 通道）。
    LogicLive(crate::logic_live::LogicLiveEvent),
    /// R3 50：`host.stopping{done,total,failed}`（旧 shutdown.js 的退出中进度）。
    HostStopping { done: u32, total: u32, failed: u32 },
    /// 显式停止成功事件（`host.stopped{reason}`）：Rune 收到后自动关窗。
    HostStopped { reason: String },
    Error(String),
}

/// B5：日志流里的一行，保留 Host 的 `source`（serial/device/flash/agent/human）与 `kind`。
#[derive(Clone, Debug, PartialEq)]
pub struct LogEntry {
    pub seq: u64,
    pub text: String,
    pub source: String,
    pub kind: String,
    /// Host 结构化方向字段（tx/rx，旧行可能为空）；归档 kind/source 判定需要它。
    pub direction: String,
    /// 旧 log-view.js line.hostTime（Host 行时间戳，epoch ms）。
    pub host_time: Option<f64>,
}

fn log_host_time(row: &Json) -> Option<f64> {
    match row.get("hostTime") {
        Some(Json::Number(n)) => Some(*n).filter(|v| v.is_finite()),
        Some(Json::String(text)) => text.trim().parse::<f64>().ok().filter(|v| v.is_finite()),
        _ => None,
    }
}

/// B6：Host 信封 `{ok:false,error:{code,message}}` 或传输失败的结构化错误。
#[derive(Debug, Clone, PartialEq)]
pub struct RpcFailure {
    pub code: String,
    pub message: String,
    /// Host error.details.reason（结构化原因，如 session-taken-over / debug-register-cleanup-failed）。
    pub reason: String,
    pub status: Option<u16>,
    pub transport: bool,
}

/// B6：历史/归档只读请求种类（全部在动作白名单内，无写动作）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum B6Op {
    LogsSessions { project_key: Option<String> },
    LogsSettings,
    LogsRead {
        session_id: String,
        directory_name: Option<String>,
        offset_bytes: Option<u64>,
        max_bytes: Option<u64>,
        project_key: Option<String>,
    },
    LogsPrune {
        project_key: Option<String>,
        days: Option<u64>,
        max_bytes: Option<u64>,
        dry_run: bool,
    },
    SshArchiveGet { session_id: String },
    SshArchiveNow { session_id: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct B6Request {
    pub request_id: u64,
    pub op: B6Op,
}

#[derive(Debug)]
pub enum B6Outcome {
    Value(Json),
    Failure(RpcFailure),
}

/// B2/B5：会话控制与运行期命令。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HostCommand {
    Ssh(String, crate::ssh::Op),
    Serial(String, crate::serial::Op),
    Activate(String),
    Rename { session_id: String, name: String },
    Close { session_id: String },
    Retry { session_id: String },
    /// B6：历史/归档只读请求（经独立单槽线程，不阻塞输入/会话命令）。
    B6(B6Request),
    /// R5 §5：新建会话打开期间的端口目录轮询（只读 `shell.ports`，独立线程）。
    PortsList { request_id: u64 },
    /// 自动更新空闲门前刷新 Host 会话快照（确认无在途设备操作/状态可信）。
    RefreshSessions,
    /// 项目注册表查询/创建/重命名（壳专用，经独立单槽线程，不阻塞会话命令）。
    ProjectsList { request_id: u64 },
    ProjectCreate { request_id: u64, name: String, folders: Vec<String> },
    ProjectRename { request_id: u64, key: String, name: String },
    /// 编辑会话：改名（可选）→ 串口参数（可选），任一失败返回结构化错误。
    SessionEdit {
        request_id: u64,
        session_id: String,
        name: Option<String>,
        serial: Option<SerialConfigPatch>,
    },
    /// PR-B / item 243：调试会话人工主动接管（壳专用 `shell.debug.takeover`）。
    DebugTakeover {
        request_id: u64,
        op: String,
        project_key: String,
        session_id: String,
        generation: u64,
        options: crate::debug_takeover::DebugTakeoverOptions,
    },
    /// PR-3：持久会话轮次摘要懒加载（Host 稳定游标优先于 offset）。
    PersistentRounds {
        request_id: u64,
        dev_session_id: String,
        offset: u64,
        limit: u64,
        cursor: Option<String>,
    },
    /// PR-3：持久会话单轮时间线懒加载（含原始归档分页）。
    PersistentTimeline {
        request_id: u64,
        dev_session_id: String,
        round_id: String,
        event_offset: u64,
        event_limit: u64,
        offset_bytes: u64,
        max_bytes: Option<u64>,
    },
    /// item 346 P7：真实 Host Bench `/mcp` 请求（经独立后台线程，不阻塞输入）。
    BenchLive {
        request_id: u64,
        op: crate::bench_live::LiveBenchOp,
    },
    /// item 346 P7：真实 Host Logic 普通请求（与 STOP 通道物理隔离）。
    LogicLive {
        request_id: u64,
        op: crate::logic_live::LogicLiveOp,
    },
    /// item 346 P7：独立可提交的 Logic STOP（走专用线程，不被慢请求阻塞）。
    LogicStop(crate::logic_live::LogicStopRequest),
}

#[derive(Clone, Debug)]
struct Endpoint {
    host: String,
    port: u16,
    token: String,
}

type SharedEndpoint = Arc<Mutex<Option<Endpoint>>>;

/// 后台启动 Host 数据面（含多会话订阅与会话控制命令）；数据通过有界 `tx` 回传。
pub fn spawn(
    discovery: Option<String>,
    tx: EventSink,
    commands: Receiver<HostCommand>,
) {
    let _ = spawn_with_stop(discovery, tx, commands);
}

/// item 346 P7：返回独立 `LogicStopRequest` 发送端，直通专用 STOP 线程（完全绕过 `run_commands` 阻塞队列）。
pub(crate) fn spawn_with_stop(
    discovery: Option<String>,
    tx: EventSink,
    commands: Receiver<HostCommand>,
) -> std::sync::mpsc::SyncSender<crate::logic_live::LogicStopRequest> {
    spawn_with_commands(
        DiscoverySource::Legacy { explicit: discovery },
        None,
        tx,
        Some(commands),
    )
}

/// B1/B2：生产入口的生命周期模块已经把 discovery 解析/校验完（hello + /health + 发现文件）。
/// 数据面共用一份可更新的发现（重试/重新拉起 Host 后由生命周期线程写入新地址），
/// 等待期间静默轮询，不把「尚未就绪」当成连接错误；`wake` 让重试立即中止旧 WS 读。
pub(crate) fn spawn_shared(
    discovery: SharedDiscovery,
    wake: Arc<SharedWake>,
    tx: EventSink,
    commands: Receiver<HostCommand>,
) {
    let _ = spawn_shared_with_stop(discovery, wake, tx, commands);
}

/// item 346 P7：生产入口共用；返回的 `logic_stop_tx` 与 `endpoint` 共享，但不经过 `run_commands`。
pub(crate) fn spawn_shared_with_stop(
    discovery: SharedDiscovery,
    wake: Arc<SharedWake>,
    tx: EventSink,
    commands: Receiver<HostCommand>,
) -> std::sync::mpsc::SyncSender<crate::logic_live::LogicStopRequest> {
    spawn_with_commands(
        DiscoverySource::Shared(discovery),
        Some(wake),
        tx,
        Some(commands),
    )
}

fn spawn_with_commands(
    source: DiscoverySource,
    wake: Option<Arc<SharedWake>>,
    tx: EventSink,
    commands: Option<Receiver<HostCommand>>,
) -> std::sync::mpsc::SyncSender<crate::logic_live::LogicStopRequest> {
    let endpoint: SharedEndpoint = Arc::new(Mutex::new(None));
    let shared_sessions: Arc<Mutex<Vec<SessionInfo>>> = Arc::new(Mutex::new(Vec::new()));
    let shared_confirmed = Arc::new(AtomicBool::new(false));
    let worker_endpoint = Arc::clone(&endpoint);
    let run_sessions = Arc::clone(&shared_sessions);
    let run_confirmed = Arc::clone(&shared_confirmed);
    let run_tx = tx.clone();
    thread::spawn(move || {
        run(
            source,
            run_tx,
            worker_endpoint,
            run_sessions,
            run_confirmed,
            wake,
        )
    });
    // B6：只读观测轮询线程（devices.list → 匹配会话的 devices.state），每 2s 一拍；
    // 没有匹配设备时只发 devices.list，绝不调用任何调试工具动作；未确认前不发。
    let poll_endpoint = Arc::clone(&endpoint);
    let poll_sessions = Arc::clone(&shared_sessions);
    let poll_confirmed = Arc::clone(&shared_confirmed);
    let poll_tx = tx.clone();
    thread::spawn(move || {
        device_poll_loop(poll_endpoint, poll_sessions, poll_confirmed, poll_tx)
    });
    // item 346 P7：真正独立于 `run_commands` 的 STOP 专用线程与有界通道。
    // UI 按钮直接向该通道提交，即使 `host_cmd` 饱和或 `run_commands` 阻塞在慢 RPC 上也能立即发出。
    let (logic_stop_tx, logic_stop_rx) =
        std::sync::mpsc::sync_channel::<crate::logic_live::LogicStopRequest>(4);
    {
        let stop_endpoint = Arc::clone(&endpoint);
        let stop_events = tx.clone();
        thread::spawn(move || {
            while let Ok(req) = logic_stop_rx.recv() {
                let current = stop_endpoint.lock().ok().and_then(|guard| guard.clone());
                let event = match current {
                    Some(ep) => {
                        let target = crate::bench_live::HostTarget {
                            host: ep.host,
                            port: ep.port,
                            token: ep.token,
                        };
                        let result = crate::logic_live::execute_logic_stop(
                            &target,
                            &req,
                            crate::logic_live::LOGIC_STOP_TIMEOUT,
                        );
                        crate::logic_live::LogicLiveEvent {
                            request_id: req.stop_seq,
                            is_stop: true,
                            project_key: Some(req.project_key),
                            session_id: Some(req.session_id),
                            result,
                        }
                    }
                    None => {
                        let mut err = crate::logic_live::LogicLiveError::new(
                            crate::logic_live::CODE_TRANSPORT,
                            "host-not-ready",
                            "Host 尚未就绪，STOP 未发送，当前状态未知",
                        );
                        err.outcome = Some("unknown".to_string());
                        crate::logic_live::LogicLiveEvent {
                            request_id: req.stop_seq,
                            is_stop: true,
                            project_key: Some(req.project_key),
                            session_id: Some(req.session_id),
                            result: crate::logic_live::LogicLiveResult::Stopped(Err(err)),
                        }
                    }
                };
                send_main(&stop_events, HostEvent::LogicLive(event));
            }
        });
    }
    let direct_stop_tx = logic_stop_tx.clone();
    if let Some(receiver) = commands {
        thread::spawn(move || {
            run_commands(receiver, endpoint, tx, shared_sessions, logic_stop_tx)
        });
    }
    direct_stop_tx
}

enum ProjectCommand {
    List { request_id: u64 },
    Create { request_id: u64, name: String, folders: Vec<String> },
    Rename { request_id: u64, key: String, name: String },
}

enum PersistentCommand {
    Rounds {
        request_id: u64,
        dev_session_id: String,
        offset: u64,
        limit: u64,
        cursor: Option<String>,
    },
    Timeline {
        request_id: u64,
        dev_session_id: String,
        round_id: String,
        event_offset: u64,
        event_limit: u64,
        offset_bytes: u64,
        max_bytes: Option<u64>,
    },
}

fn run_commands(
    commands: Receiver<HostCommand>,
    endpoint: SharedEndpoint,
    tx: EventSink,
    _shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
    logic_stop_tx: std::sync::mpsc::SyncSender<crate::logic_live::LogicStopRequest>,
) {
    // Slow exec/wait must never hold up human input or Ctrl+C.
    let (slow, rx) = std::sync::mpsc::sync_channel::<(Endpoint,String,crate::ssh::Op)>(1);
    let events = tx.clone();
    thread::spawn(move || while let Ok((ep,id,op))=rx.recv(){
        ssh_rpc(&ep,id,op,&events);
    });
    // B6：历史/归档只读请求单独一条小队列线程，不阻塞会话命令与输入。
    let (b6_tx, b6_rx) = std::sync::mpsc::sync_channel::<(Endpoint, B6Request)>(4);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, request)) = b6_rx.recv() {
            let outcome = b6_rpc(&ep, &request);
            send_main(&events, HostEvent::B6 { request_id: request.request_id, outcome });
        });
    }
    // PR-B / item 243：人工主动接管（acquire/release/halt/resume/close/step/breakpoint_temp_set/run_to_breakpoint）
    // 经独立单槽线程，不阻塞输入；Host 响应（含读回观测与交接摘要）由主线程按 request_id 核对。
    let (takeover_tx, takeover_rx) = std::sync::mpsc::sync_channel::<(
        Endpoint, u64, String, String, String, u64, crate::debug_takeover::DebugTakeoverOptions,
    )>(2);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, request_id, op, project_key, session_id, generation, options)) = takeover_rx.recv() {
            let params = debug_takeover_params_with_options(
                &op,
                &project_key,
                &session_id,
                generation,
                request_id,
                &options,
            );
            let timeout = if op == "run_to_breakpoint" {
                let wait_ms = u64::from(options.wait_timeout_ms.unwrap_or(10_000));
                Duration::from_millis(wait_ms.saturating_add(15_000).max(20_000))
            } else {
                Duration::from_secs(20)
            };
            let outcome = rpc_envelope(
                &ep.host, ep.port, &ep.token, "shell.debug.takeover", &params, timeout,
            );
            send_main(&events, HostEvent::DebugTakeover {
                request_id, session_id, generation, op, outcome,
            });
        });
    }
    // R5 §5：端口目录轮询也走独立单槽线程；丢弃过期请求由主线程按 request_id 过滤。
    let (ports_tx, ports_rx) = std::sync::mpsc::sync_channel::<(Endpoint, u64)>(2);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, request_id)) = ports_rx.recv() {
            let outcome = rpc_envelope(&ep.host, ep.port, &ep.token, "shell.ports", "{}", Duration::from_secs(10));
            send_main(&events, HostEvent::Ports { request_id, outcome });
        });
    }
    // item 346 P7：Bench `/mcp` 异步工作线程（独立于会话控制）。
    let (bench_tx, bench_rx) =
        std::sync::mpsc::sync_channel::<(Endpoint, u64, crate::bench_live::LiveBenchOp)>(8);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, request_id, op)) = bench_rx.recv() {
            let project_key = match &op {
                crate::bench_live::LiveBenchOp::List { project_key }
                | crate::bench_live::LiveBenchOp::Resolve { project_key, .. }
                | crate::bench_live::LiveBenchOp::Identify { project_key, .. } => project_key.clone(),
                crate::bench_live::LiveBenchOp::Bind(req) => req.project_key.clone(),
                crate::bench_live::LiveBenchOp::Unbind(req) => req.project_key.clone(),
            };
            let target = crate::bench_live::HostTarget {
                host: ep.host,
                port: ep.port,
                token: ep.token,
            };
            let result = crate::bench_live::execute_bench_op(
                &target,
                request_id,
                &op,
                crate::bench_live::BENCH_MCP_TIMEOUT,
            );
            send_main(
                &events,
                HostEvent::BenchLive(crate::bench_live::LiveBenchEvent {
                    request_id,
                    project_key,
                    result,
                }),
            );
        });
    }
    // item 346 P7：Logic 普通命令线程与独立 STOP 线程物理隔离。
    let (logic_tx, logic_rx) =
        std::sync::mpsc::sync_channel::<(Endpoint, u64, crate::logic_live::LogicLiveOp)>(8);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, request_id, op)) = logic_rx.recv() {
            let (project_key, session_id) = match &op {
                crate::logic_live::LogicLiveOp::SessionClose { project_key, session_id }
                | crate::logic_live::LogicLiveOp::SessionStatus { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureConfig { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureStartBurst { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureStartStream { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::ReadSamples { project_key, session_id, .. } => {
                    (Some(project_key.clone()), Some(session_id.clone()))
                }
                crate::logic_live::LogicLiveOp::SessionList { project_key }
                | crate::logic_live::LogicLiveOp::SessionOpen { project_key, .. } => {
                    (Some(project_key.clone()), None)
                }
            };
            let target = crate::bench_live::HostTarget {
                host: ep.host,
                port: ep.port,
                token: ep.token,
            };
            let result = crate::logic_live::execute_logic_op(
                &target,
                &op,
                crate::logic_live::LOGIC_CMD_TIMEOUT,
            );
            send_main(
                &events,
                HostEvent::LogicLive(crate::logic_live::LogicLiveEvent {
                    request_id,
                    is_stop: false,
                    project_key,
                    session_id,
                    result,
                }),
            );
        });
    }
    // 项目注册表读写也走独立单槽线程，避免阻塞会话命令；请求由主线程按 request_id 过滤。
    let (projects_tx, projects_rx) = std::sync::mpsc::sync_channel::<(Endpoint, ProjectCommand)>(4);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, command)) = projects_rx.recv() {
            match command {
                ProjectCommand::List { request_id } => {
                    let outcome = rpc_envelope(
                        &ep.host, ep.port, &ep.token, "projects.list", "{}", Duration::from_secs(10),
                    )
                    .map(|value| parse_projects(&value));
                    send_main(&events, HostEvent::ProjectsList { request_id, outcome });
                }
                ProjectCommand::Create { request_id, name, folders } => {
                    let params = project_create_params(&name, &folders);
                    let outcome = rpc_envelope(
                        &ep.host, ep.port, &ep.token, "projects.create", &params, Duration::from_secs(10),
                    )
                    .and_then(|value| parse_project(&value).ok_or_else(|| RpcFailure {
                        code: "host/invalid-json".to_string(),
                        message: "projects.create 响应缺少 project".to_string(),
                        reason: String::new(),
                        status: Some(200),
                        transport: false,
                    }));
                    send_main(&events, HostEvent::ProjectCreated { request_id, outcome });
                }
                ProjectCommand::Rename { request_id, key, name } => {
                    let params = project_rename_params(&key, &name);
                    let outcome = rpc_envelope(
                        &ep.host, ep.port, &ep.token, "projects.rename", &params, Duration::from_secs(10),
                    )
                    .and_then(|value| parse_project(&value).ok_or_else(|| RpcFailure {
                        code: "host/invalid-json".to_string(),
                        message: "projects.rename 响应缺少 project".to_string(),
                        reason: String::new(),
                        status: Some(200),
                        transport: false,
                    }));
                    send_main(&events, HostEvent::ProjectRenamed { request_id, outcome });
                }
            }
        });
    }
    // PR-3：持久会话轮次/时间线懒加载走独立队列线程，不阻塞会话命令与输入。
    let (persistent_tx, persistent_rx) = std::sync::mpsc::sync_channel::<(Endpoint, PersistentCommand)>(8);
    {
        let events = tx.clone();
        thread::spawn(move || while let Ok((ep, command)) = persistent_rx.recv() {
            match command {
                PersistentCommand::Rounds { request_id, dev_session_id, offset, limit, cursor } => {
                    let outcome = persistent_rounds_page_rpc(
                        &ep.host, ep.port, &ep.token, &dev_session_id, offset, limit, cursor.as_deref(),
                    );
                    send_main(&events, HostEvent::PersistentRounds {
                        request_id,
                        dev_session_id,
                        offset,
                        cursor,
                        outcome,
                    });
                }
                PersistentCommand::Timeline {
                    request_id,
                    dev_session_id,
                    round_id,
                    event_offset,
                    event_limit,
                    offset_bytes,
                    max_bytes,
                } => {
                    let outcome = persistent_timeline_rpc(
                        &ep.host,
                        ep.port,
                        &ep.token,
                        &dev_session_id,
                        &round_id,
                        event_offset,
                        event_limit,
                        offset_bytes,
                        max_bytes,
                    );
                    send_main(&events, HostEvent::PersistentTimeline {
                        request_id,
                        dev_session_id,
                        round_id,
                        event_offset,
                        offset_bytes,
                        outcome,
                    });
                }
            }
        });
    }
    let stream_generation=Arc::new(AtomicU64::new(0));
    while let Ok(command) = commands.recv() {
        let current = endpoint.lock().ok().and_then(|guard| guard.clone());
        if let HostCommand::BenchLive { request_id, op } = command {
            let project_key = match &op {
                crate::bench_live::LiveBenchOp::List { project_key }
                | crate::bench_live::LiveBenchOp::Resolve { project_key, .. }
                | crate::bench_live::LiveBenchOp::Identify { project_key, .. } => project_key.clone(),
                crate::bench_live::LiveBenchOp::Bind(req) => req.project_key.clone(),
                crate::bench_live::LiveBenchOp::Unbind(req) => req.project_key.clone(),
            };
            let op_kind = match &op {
                crate::bench_live::LiveBenchOp::List { .. } => 0u8,
                crate::bench_live::LiveBenchOp::Resolve { .. } => 1,
                crate::bench_live::LiveBenchOp::Identify { .. } => 2,
                crate::bench_live::LiveBenchOp::Bind(_) => 3,
                crate::bench_live::LiveBenchOp::Unbind(_) => 4,
            };
            let mk_err = |code: &str, reason: &str, msg: &str| {
                let err = crate::bench_live::LiveBenchUnavailable::new(code, reason, msg);
                let result = match op_kind {
                    0 => crate::bench_live::LiveBenchResult::Listed(Err(err)),
                    1 => crate::bench_live::LiveBenchResult::Resolved(Err(err)),
                    2 => crate::bench_live::LiveBenchResult::Identified(Err(err)),
                    3 => crate::bench_live::LiveBenchResult::Bound(Err(err)),
                    _ => crate::bench_live::LiveBenchResult::Unbound(Err(err)),
                };
                HostEvent::BenchLive(crate::bench_live::LiveBenchEvent {
                    request_id,
                    project_key: project_key.clone(),
                    result,
                })
            };
            match current {
                Some(ep) => {
                    if bench_tx.try_send((ep, request_id, op)).is_err() {
                        send_main(&tx, mk_err(crate::bench_live::CODE_QUEUE_FULL, "queue-full", "Bench 请求队列已满"));
                    }
                }
                None => send_main(&tx, mk_err(crate::bench_live::CODE_HOST_NOT_READY, "host-not-ready", "Host 尚未就绪")),
            }
            continue;
        }
        if let HostCommand::LogicLive { request_id, op } = command {
            let (project_key, session_id) = match &op {
                crate::logic_live::LogicLiveOp::SessionClose { project_key, session_id }
                | crate::logic_live::LogicLiveOp::SessionStatus { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureConfig { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureStartBurst { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::CaptureStartStream { project_key, session_id, .. }
                | crate::logic_live::LogicLiveOp::ReadSamples { project_key, session_id, .. } => {
                    (Some(project_key.clone()), Some(session_id.clone()))
                }
                crate::logic_live::LogicLiveOp::SessionList { project_key }
                | crate::logic_live::LogicLiveOp::SessionOpen { project_key, .. } => {
                    (Some(project_key.clone()), None)
                }
            };
            let op_kind = match &op {
                crate::logic_live::LogicLiveOp::SessionList { .. } => 0u8,
                crate::logic_live::LogicLiveOp::SessionOpen { .. } => 1,
                crate::logic_live::LogicLiveOp::SessionClose { .. } => 2,
                crate::logic_live::LogicLiveOp::SessionStatus { .. } => 3,
                crate::logic_live::LogicLiveOp::CaptureConfig { .. } => 4,
                crate::logic_live::LogicLiveOp::CaptureStartBurst { .. }
                | crate::logic_live::LogicLiveOp::CaptureStartStream { .. } => 5,
                crate::logic_live::LogicLiveOp::ReadSamples { .. } => 6,
            };
            let mk_err = |code: &str, reason: &str, msg: &str| {
                let err = crate::logic_live::LogicLiveError::new(code, reason, msg);
                let result = match op_kind {
                    0 => crate::logic_live::LogicLiveResult::Listed(Err(err)),
                    1 => crate::logic_live::LogicLiveResult::Opened(Err(err)),
                    2 => crate::logic_live::LogicLiveResult::Closed(Err(err)),
                    3 => crate::logic_live::LogicLiveResult::Status(Err(err)),
                    4 => crate::logic_live::LogicLiveResult::Configured(Err(err)),
                    5 => crate::logic_live::LogicLiveResult::Started(Err(err)),
                    _ => crate::logic_live::LogicLiveResult::Samples(Err(err)),
                };
                HostEvent::LogicLive(crate::logic_live::LogicLiveEvent {
                    request_id,
                    is_stop: false,
                    project_key: project_key.clone(),
                    session_id: session_id.clone(),
                    result,
                })
            };
            match current {
                Some(ep) => {
                    if logic_tx.try_send((ep, request_id, op)).is_err() {
                        send_main(&tx, mk_err(crate::logic_live::CODE_QUEUE_FULL, "queue-full", "逻辑分析仪请求队列已满"));
                    }
                }
                None => send_main(&tx, mk_err(crate::logic_live::CODE_TRANSPORT, "host-not-ready", "Host 尚未就绪")),
            }
            continue;
        }
        if let HostCommand::LogicStop(req) = command {
            let stop_seq = req.stop_seq;
            let project_key = req.project_key.clone();
            let session_id = req.session_id.clone();
            if logic_stop_tx.try_send(req).is_err() {
                let mut err = crate::logic_live::LogicLiveError::new(
                    crate::logic_live::CODE_QUEUE_FULL,
                    "stop-queue-full",
                    "STOP 通道已满，当前状态未知",
                );
                err.outcome = Some("unknown".to_string());
                send_main(
                    &tx,
                    HostEvent::LogicLive(crate::logic_live::LogicLiveEvent {
                        request_id: stop_seq,
                        is_stop: true,
                        project_key: Some(project_key),
                        session_id: Some(session_id),
                        result: crate::logic_live::LogicLiveResult::Stopped(Err(err)),
                    }),
                );
            }
            continue;
        }
        if let HostCommand::RefreshSessions = command {
            if let Some(ep) = current {
                if let Ok(list) = fetch_sessions(&ep.host, ep.port, &ep.token) {
                    send_main(&tx, HostEvent::Sessions(list));
                }
            }
            continue;
        }
        if let HostCommand::B6(request) = command {
            let request_id = request.request_id;
            match current {
                Some(ep) => {
                    if b6_tx.try_send((ep, request)).is_err() {
                        send_main(
                            &tx,
                            HostEvent::B6 {
                                request_id,
                                outcome: B6Outcome::Failure(RpcFailure {
                                    code: "window/busy".to_string(),
                                    message: "历史请求队列已满".to_string(),
                                    reason: String::new(),
                                    status: None,
                                    transport: false,
                                }),
                            },
                        );
                    }
                }
                None => send_main(
                    &tx,
                    HostEvent::B6 {
                        request_id,
                        outcome: B6Outcome::Failure(RpcFailure {
                            code: "host/not-ready".to_string(),
                            message: "Host 尚未就绪".to_string(),
                            reason: String::new(),
                            status: None,
                            transport: false,
                        }),
                    },
                ),
            }
            continue;
        }
        if let HostCommand::DebugTakeover { request_id, op, project_key, session_id, generation, options } = command {
            let failure = |code: &str, message: &str| RpcFailure {
                code: code.to_string(),
                message: message.to_string(),
                reason: String::new(),
                status: None,
                transport: false,
            };
            match current {
                Some(ep) => {
                    let queued = takeover_tx.try_send((
                        ep, request_id, op.clone(), project_key, session_id.clone(), generation, options,
                    ));
                    if queued.is_err() {
                        send_main(&tx, HostEvent::DebugTakeover {
                            request_id, session_id, generation, op,
                            outcome: Err(failure("window/busy", "接管请求队列已满")),
                        });
                    }
                }
                None => send_main(&tx, HostEvent::DebugTakeover {
                    request_id, session_id, generation, op,
                    outcome: Err(failure("host/not-ready", "Host 尚未就绪")),
                }),
            }
            continue;
        }
        let project_failure = |code: &str, message: &str| RpcFailure {
            code: code.to_string(),
            message: message.to_string(),
            reason: String::new(),
            status: None,
            transport: false,
        };
        if let HostCommand::ProjectsList { request_id } = command {
            match current {
                Some(ep) => {
                    if projects_tx.try_send((ep, ProjectCommand::List { request_id })).is_err() {
                        send_main(
                            &tx,
                            HostEvent::ProjectsList {
                                request_id,
                                outcome: Err(project_failure("window/busy", "项目请求队列已满")),
                            },
                        );
                    }
                }
                None => send_main(
                    &tx,
                    HostEvent::ProjectsList {
                        request_id,
                        outcome: Err(project_failure("host/not-ready", "Host 尚未就绪")),
                    },
                ),
            }
            continue;
        }
        if let HostCommand::ProjectCreate { request_id, name, folders } = command {
            match current {
                Some(ep) => {
                    if projects_tx.try_send((ep, ProjectCommand::Create { request_id, name, folders })).is_err() {
                        send_main(
                            &tx,
                            HostEvent::ProjectCreated {
                                request_id,
                                outcome: Err(project_failure("window/busy", "项目请求队列已满")),
                            },
                        );
                    }
                }
                None => send_main(
                    &tx,
                    HostEvent::ProjectCreated {
                        request_id,
                        outcome: Err(project_failure("host/not-ready", "Host 尚未就绪")),
                    },
                ),
            }
            continue;
        }
        if let HostCommand::ProjectRename { request_id, key, name } = command {
            match current {
                Some(ep) => {
                    if projects_tx.try_send((ep, ProjectCommand::Rename { request_id, key, name })).is_err() {
                        send_main(
                            &tx,
                            HostEvent::ProjectRenamed {
                                request_id,
                                outcome: Err(project_failure("window/busy", "项目请求队列已满")),
                            },
                        );
                    }
                }
                None => send_main(
                    &tx,
                    HostEvent::ProjectRenamed {
                        request_id,
                        outcome: Err(project_failure("host/not-ready", "Host 尚未就绪")),
                    },
                ),
            }
            continue;
        }
        if let HostCommand::SessionEdit { request_id, session_id, name, serial } = command {
            let outcome = match current {
                Some(ep) => {
                    let outcome = session_edit_rpc(&ep, &session_id, name, serial);
                    if let Ok(list) = fetch_sessions(&ep.host, ep.port, &ep.token) {
                        send_main(&tx, HostEvent::Sessions(list));
                    }
                    outcome
                }
                None => Err(RpcFailure {
                    code: "host/not-ready".to_string(),
                    message: "Host 尚未就绪".to_string(),
                    reason: String::new(),
                    status: None,
                    transport: false,
                }),
            };
            send_main(&tx, HostEvent::SessionEdit { request_id, outcome });
            continue;
        }
        if let HostCommand::PortsList { request_id } = command {
            match current {
                Some(ep) => {
                    let _ = ports_tx.try_send((ep, request_id));
                }
                None => send_main(
                    &tx,
                    HostEvent::Ports {
                        request_id,
                        outcome: Err(RpcFailure {
                            code: "host/not-ready".to_string(),
                            message: "Host 尚未就绪".to_string(),
                            reason: String::new(),
                            status: None,
                            transport: false,
                        }),
                    },
                ),
            }
            continue;
        }
        if let HostCommand::PersistentRounds { request_id, dev_session_id, offset, limit, cursor } = command {
            let failure = |code: &str, message: &str| RpcFailure {
                code: code.to_string(),
                message: message.to_string(),
                reason: String::new(),
                status: None,
                transport: false,
            };
            match current {
                Some(ep) => {
                    if persistent_tx.try_send((ep, PersistentCommand::Rounds {
                        request_id, dev_session_id: dev_session_id.clone(), offset, limit, cursor: cursor.clone(),
                    })).is_err() {
                        send_main(&tx, HostEvent::PersistentRounds {
                            request_id,
                            dev_session_id,
                            offset,
                            cursor,
                            outcome: Err(failure("window/busy", "轮次请求队列已满")),
                        });
                    }
                }
                None => send_main(&tx, HostEvent::PersistentRounds {
                    request_id,
                    dev_session_id,
                    offset,
                    cursor,
                    outcome: Err(failure("host/not-ready", "Host 尚未就绪")),
                }),
            }
            continue;
        }
        if let HostCommand::PersistentTimeline {
            request_id,
            dev_session_id,
            round_id,
            event_offset,
            event_limit,
            offset_bytes,
            max_bytes,
        } = command {
            let failure = |code: &str, message: &str| RpcFailure {
                code: code.to_string(),
                message: message.to_string(),
                reason: String::new(),
                status: None,
                transport: false,
            };
            match current {
                Some(ep) => {
                    if persistent_tx.try_send((ep, PersistentCommand::Timeline {
                        request_id,
                        dev_session_id: dev_session_id.clone(),
                        round_id: round_id.clone(),
                        event_offset,
                        event_limit,
                        offset_bytes,
                        max_bytes,
                    })).is_err() {
                        send_main(&tx, HostEvent::PersistentTimeline {
                            request_id,
                            dev_session_id,
                            round_id,
                            event_offset,
                            offset_bytes,
                            outcome: Err(failure("window/busy", "时间线请求队列已满")),
                        });
                    }
                }
                None => send_main(&tx, HostEvent::PersistentTimeline {
                    request_id,
                    dev_session_id,
                    round_id,
                    event_offset,
                    offset_bytes,
                    outcome: Err(failure("host/not-ready", "Host 尚未就绪")),
                }),
            }
            continue;
        }
        if let HostCommand::Ssh(id,op)=command {
            use crate::ssh::Op;
            if let Op::Watch(generation)=op {
                stream_generation.store(generation,Ordering::SeqCst);
                if !id.is_empty(){
                    start_pty(endpoint.clone(),id,generation,stream_generation.clone(),tx.clone());
                }
                continue
            }
            if let Some(ep)=current{
                if matches!(op,Op::Exec(_)|Op::Wait|Op::Open(_)){
                    if slow.try_send((ep,id,op)).is_err(){
                        send_main(&tx,HostEvent::ActionError("SSH 操作队列已满".into()));
                    }
                }else{ssh_rpc(&ep,id,op,&tx);}
            }else{send_main(&tx,HostEvent::ActionError("Host 尚未就绪".into()));}
            continue
        }
        if let HostCommand::Serial(id, op) = command {
            use crate::serial::Op;
            let result = current.as_ref().ok_or_else(|| "Host 尚未就绪".to_owned()).and_then(|ep| {
                let (h,p,t) = (&ep.host,ep.port,&ep.token);
                let id = json_escape(&id);
                match &op {
                    Op::OpenJson(json) => rpc(h,p,t,"serial.open",json),
                    Op::Write(data) => rpc(h,p,t,"serial.write",&format!(r#"{{"devSessionId":"{id}","encoding":"base64","data":"{data}"}}"#)),
                }
            });
            if matches!(op,Op::OpenJson(_)) && result.is_ok() {
                if let Some(ep)=current {
                    if let Ok(list)=fetch_sessions(&ep.host,ep.port,&ep.token) {
                        send_main(&tx,HostEvent::Sessions(list));
                    }
                }
            }
            send_main(&tx,HostEvent::Serial(id,op,result));
                continue;
        }
        let Some(ep) = current else {
            send_main(&tx, HostEvent::ActionError("Host 尚未就绪".to_string()));
                continue;
        };
        let outcome = run_one_command(&ep, command);
        match outcome {
            Ok(()) => {
                if let Ok(sessions) = fetch_sessions(&ep.host, ep.port, &ep.token) {
                    send_main(&tx, HostEvent::Sessions(sessions));
                }
            }
            Err(error) => send_main(&tx, HostEvent::ActionError(error)),
        }
    }
}

fn run_one_command(ep: &Endpoint, command: HostCommand) -> Result<(), String> {
    match command {
        HostCommand::Ssh(..) | HostCommand::Serial(..) | HostCommand::B6(..) | HostCommand::PortsList { .. } | HostCommand::RefreshSessions | HostCommand::ProjectsList { .. } | HostCommand::ProjectCreate { .. } | HostCommand::ProjectRename { .. } | HostCommand::SessionEdit { .. } | HostCommand::DebugTakeover { .. } | HostCommand::PersistentRounds { .. } | HostCommand::PersistentTimeline { .. } | HostCommand::BenchLive { .. } | HostCommand::LogicLive { .. } | HostCommand::LogicStop(..) => unreachable!(),
        HostCommand::Activate(id) => {
            let params = format!("{{\"devSessionId\":\"{}\"}}", json_escape(&id));
            rpc(&ep.host, ep.port, &ep.token, "sessions.activate", &params).map(|_| ())
        }
        HostCommand::Rename { session_id, name } => {
            let params = format!(
                "{{\"devSessionId\":\"{}\",\"name\":\"{}\"}}",
                json_escape(&session_id),
                json_escape(&name)
            );
            rpc(&ep.host, ep.port, &ep.token, "sessions.rename", &params).map(|_| ())
        }
        HostCommand::Close { session_id } => {
            let params = format!("{{\"devSessionId\":\"{}\"}}", json_escape(&session_id));
            rpc(&ep.host, ep.port, &ep.token, "sessions.close", &params).map(|_| ())
        }
        HostCommand::Retry { session_id } => {
            let params = format!("{{\"devSessionId\":\"{}\"}}", json_escape(&session_id));
            rpc(&ep.host, ep.port, &ep.token, "sessions.retry", &params).map(|_| ())
        }
    }
}

/// 编辑会话的两步 RPC：先 `sessions.rename`（给了新名时），再 `serial.configure`（给了参数增量时）。
/// 任一失败立即返回结构化 `RpcFailure`；前一步成功、后一步失败时由调用方刷新会话列表，
/// 弹窗按失败原因保持打开。
fn session_edit_rpc(
    ep: &Endpoint,
    session_id: &str,
    name: Option<String>,
    serial: Option<SerialConfigPatch>,
) -> Result<Json, RpcFailure> {
    let mut last = Json::Null;
    if let Some(name) = name {
        let params = format!(
            "{{\"devSessionId\":\"{}\",\"name\":\"{}\"}}",
            json_escape(session_id),
            json_escape(&name)
        );
        rpc_envelope(&ep.host, ep.port, &ep.token, "sessions.rename", &params, Duration::from_secs(10))?;
    }
    if let Some(patch) = serial {
        if !patch.is_empty() {
            let params = serial_configure_params(session_id, &patch);
            last = rpc_envelope(
                &ep.host,
                ep.port,
                &ep.token,
                "serial.configure",
                &params,
                Duration::from_secs(10),
            )?;
        }
    }
    Ok(last)
}

fn ssh_rpc(ep: &Endpoint, id: String, op: crate::ssh::Op, tx: &EventSink) {
    use crate::ssh::Op;
    let (h, p, t) = (&ep.host, ep.port, &ep.token);
    let sid = json_escape(&id);
    let params = format!(r#"{{"devSessionId":"{sid}"}}"#);
    let (name, result) = match op {
        Op::Open(options) => ("连接", rpc(h, p, t, "ssh.open", &options.0)),
        Op::Write(bytes) => (
            "输入",
            rpc(
                h,
                p,
                t,
                "ssh.write",
                &format!(r#"{{"devSessionId":"{sid}","data":"{bytes}","encoding":"base64"}}"#),
            ),
        ),
        Op::Exec(cmd) => (
            "执行",
            rpc(
                h,
                p,
                t,
                "ssh.exec",
                &format!(
                    r#"{{"devSessionId":"{sid}","command":"{}","timeoutMs":6000,"maxChars":4096}}"#,
                    json_escape(&cmd)
                ),
            ),
        ),
        Op::Snapshot => (
            "快照",
            rpc(
                h,
                p,
                t,
                "ssh.snapshot",
                &format!(r#"{{"devSessionId":"{sid}","maxRows":40,"maxChars":8192}}"#),
            ),
        ),
        Op::Read => (
            "记录",
            rpc(
                h,
                p,
                t,
                "ssh.read",
                &format!(r#"{{"devSessionId":"{sid}","mode":"transcript","limit":20}}"#),
            ),
        ),
        Op::Wait => (
            "等待",
            rpc(
                h,
                p,
                t,
                "ssh.wait",
                &format!(r#"{{"devSessionId":"{sid}","timeoutMs":2000}}"#),
            ),
        ),
        Op::Interrupt => ("中断", rpc(h, p, t, "ssh.interrupt", &params)),
        Op::Resize(cols, rows) => (
            "尺寸",
            rpc(
                h,
                p,
                t,
                "ssh.resize",
                &format!(r#"{{"devSessionId":"{sid}","cols":{cols},"rows":{rows}}}"#),
            ),
        ),
        Op::Guard => ("守卫", rpc(h, p, t, "shell.ssh.guard", "{}")),
        Op::Profiles(project) => (
            "档案",
            rpc(
                h,
                p,
                t,
                "shell.ssh.profiles",
                &format!(r#"{{"projectKey":"{}"}}"#, json_escape(&project)),
            ),
        ),
        Op::Watch(_) => unreachable!(),
    };
    if name == "连接" && result.is_ok() {
        if let Ok(list) = fetch_sessions(h, p, t) {
            send_main(tx, HostEvent::Sessions(list));
        }
    }
    send_main(tx, HostEvent::Ssh(id, name, result));
}

fn start_pty(
    endpoint: SharedEndpoint,
    id: String,
    generation: u64,
    active: Arc<AtomicU64>,
    tx: EventSink,
) {
    use crate::ssh::Frame;
    thread::spawn(move || {
        let current = || active.load(Ordering::SeqCst) == generation;
        let emit = |frame| tx.publish(HostEvent::Pty(id.clone(), generation, frame));
        while current() {
            let Some(ep) = endpoint.lock().ok().and_then(|g| g.clone()) else {
                thread::sleep(Duration::from_millis(500));
                continue;
            };
            let path = format!(
                "/channel/stream?screen=1&devSessionId={}&token={}",
                percent(&id),
                percent(&ep.token)
            );
            if let Ok(mut socket) = ws_connect(&ep.host, ep.port, &path) {
                // Peek on idle connections so cancellation doesn't tear a partial frame.
                while current() {
                    if !endpoint.lock().ok().is_some_and(|g| {
                        g.as_ref()
                            .is_some_and(|e| e.token == ep.token && e.port == ep.port)
                    }) {
                        break;
                    }
                    let _ = socket.set_read_timeout(Some(Duration::from_millis(500)));
                    match socket.peek(&mut [0u8; 1]) {
                        Err(e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
                            ) =>
                        {
                            continue;
                        }
                        Ok(1) => {}
                        _ => break,
                    }
                    let _ = socket.set_read_timeout(Some(Duration::from_secs(10)));
                    let Ok(Some((opcode, data))) = ws_read_frame(&mut socket) else {
                        break;
                    };
                    if opcode == 2 {
                        for chunk in data.chunks(16384) {
                            if !current() || !emit(Frame::Bytes(chunk.to_vec())) {
                                return;
                            }
                        }
                    } else {
                        let Some(v) = std::str::from_utf8(&data)
                            .ok()
                            .and_then(|s| parse_json(s).ok())
                        else {
                            break;
                        };
                        let kind = v.get("type").and_then(Json::as_str);
                        let reconnect = kind == Some("stats");
                        let exit = kind == Some("exit");
                        if !emit(Frame::Control(v)) || exit {
                            return;
                        }
                        if reconnect {
                            break;
                        }
                    }
                }
            }
            if !current() || !emit(Frame::Offline) {
                return;
            }
            thread::sleep(Duration::from_millis(900));
        }
    });
}

pub(crate) fn json_escape(text: &str) -> String {
    let mut out = String::new();
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// discovery 来源：旧的隔离只读路径每次重读文件；生产入口用生命周期线程写入的共享发现。
enum DiscoverySource {
    Legacy { explicit: Option<String> },
    Shared(SharedDiscovery),
}

impl DiscoverySource {
    /// `Ok(None)` 表示生产入口的 Host 尚未就绪/正在重试：静默等待，不报连接错误。
    fn load(&self) -> Result<Option<Discovery>, String> {
        match self {
            DiscoverySource::Shared(discovery) => Ok(discovery
                .lock()
                .ok()
                .and_then(|guard| guard.clone())),
            DiscoverySource::Legacy { explicit } => {
                let home = match std::env::var("SKYLIGHT_HOME") {
                    Ok(value) if !value.trim().is_empty() => PathBuf::from(value),
                    _ => {
                        return Err(
                            "Host 只读接入需要 SKYLIGHT_HOME（隔离 home）与 SKYLIGHT_INSTANCE（与隔离 Host 的 --instance 一致）"
                                .to_string(),
                        );
                    }
                };
                let instance = match std::env::var("SKYLIGHT_INSTANCE") {
                    Ok(value) if !value.trim().is_empty() => value,
                    _ => {
                        return Err(
                            "Host 只读接入需要 SKYLIGHT_HOME（隔离 home）与 SKYLIGHT_INSTANCE（与隔离 Host 的 --instance 一致）"
                                .to_string(),
                        );
                    }
                };
                load_discovery(explicit.as_deref(), &home, &instance).map(Some)
            }
        }
    }
}

fn send_main(tx: &EventSink, event: HostEvent) {
    // 所有事件统一进 EventHub：会话事件按会话分队列，其余走控制队列；溢出显式记账。
    tx.publish(event);
}

fn run(
    source: DiscoverySource,
    tx: EventSink,
    shared_endpoint: SharedEndpoint,
    shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
    shared_confirmed: Arc<AtomicBool>,
    wake: Option<Arc<SharedWake>>,
) {
    let mut last_error = String::new();
    let mut next_generation = 0u64;
    let mut subscriptions: HashMap<String, (u64, Arc<AtomicU64>)> = HashMap::new();
    let mut last_endpoint: Option<(String, u16, String)> = None;
    loop {
        let discovered = match source.load() {
            Ok(Some(value)) => value,
            Ok(None) => {
                // 生产入口：生命周期线程尚未给出可用 Host（首次启动/重试中）。
                // 清掉旧连接状态并静默等待，由生命周期线程负责报告错误与重试。
                if !subscriptions.is_empty() || last_endpoint.is_some() {
                    cancel_all_subscriptions(&mut subscriptions, &mut next_generation, &tx);
                    last_endpoint = None;
                    shared_confirmed.store(false, Ordering::SeqCst);
                    if let Ok(mut guard) = shared_endpoint.lock() {
                        *guard = None;
                    }
                    if let Ok(mut guard) = shared_sessions.lock() {
                        guard.clear();
                    }
                }
                last_error.clear();
                thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(error) => {
                if !subscriptions.is_empty() {
                    cancel_all_subscriptions(&mut subscriptions, &mut next_generation, &tx);
                    last_endpoint = None;
                    if let Ok(mut guard) = shared_endpoint.lock() {
                        *guard = None;
                    }
                }
                shared_confirmed.store(false, Ordering::SeqCst);
                if error != last_error {
                    send_main(&tx, HostEvent::Error(error.clone()));
                    last_error = error;
                }
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        let (host, port) = match split_url(&discovered.url) {
            Ok(pair) => pair,
            Err(error) => {
                send_main(&tx, HostEvent::Error(error));
                return;
            }
        };
        let endpoint = (host.clone(), port, discovered.token.clone());
        if last_endpoint.as_ref() != Some(&endpoint) {
            if last_endpoint.is_some() || !subscriptions.is_empty() {
                cancel_all_subscriptions(&mut subscriptions, &mut next_generation, &tx);
            }
            last_endpoint = Some(endpoint);
            last_error.clear();
            shared_confirmed.store(false, Ordering::SeqCst);
            if let Ok(mut guard) = shared_sessions.lock() {
                guard.clear();
            }
        }
        if let Ok(mut guard) = shared_endpoint.lock() {
            *guard = Some(Endpoint {
                host: host.clone(),
                port,
                token: discovered.token.clone(),
            });
        }
        let status_running = match rpc(&host, port, &discovered.token, "host.status", "{}") {
            Ok(value) => {
                let (running, version) = project_host_status(&value);
                let (exclusive, reasons) = project_host_occupancy(&value);
                send_main(&tx, HostEvent::Status { running, version });
                send_main(&tx, HostEvent::Occupancy { exclusive, reasons });
                if !running {
                    shared_confirmed.store(false, Ordering::SeqCst);
                }
                last_error.clear();
                running
            }
            Err(_) => {
                shared_confirmed.store(false, Ordering::SeqCst);
                false
            }
        };
        match fetch_sessions(&host, port, &discovered.token) {
            Ok(sessions) => {
                if let Ok(mut guard) = shared_sessions.lock() {
                    *guard = sessions.clone();
                }
                send_main(&tx, HostEvent::Sessions(sessions.clone()));
                reconcile_subscriptions(
                    &mut subscriptions,
                    &mut next_generation,
                    &sessions,
                    &host,
                    port,
                    &discovered.token,
                    &tx,
                );
                shared_confirmed.store(status_running, Ordering::SeqCst);
                last_error.clear();
            }
            Err(error) => {
                shared_confirmed.store(false, Ordering::SeqCst);
                if error != last_error {
                    send_main(&tx, HostEvent::Error(error.clone()));
                    last_error = error;
                }
            }
        }
        // /events：首帧 sessions.reset；之后任何 session/host 事件都重新拉一次快照并核对订阅。
        loop {
            // R5 后续：旧壳注册为 `client=shell&shellPid=<host pid>&window=open`，Host 据此
            // 报 host.status.shell.attached=true 并在 host.window.show 时跳过重复拉起。
            let path = format!(
                "/events?client=shell&shellPid={}&window=open&token={}",
                discovered.pid,
                percent(&discovered.token)
            );
            let wake_epoch = wake.as_ref().map(|wake| wake.epoch());
            let mut stream = match ws_connect(&host, port, &path) {
                Ok(stream) => stream,
                Err(error) => {
                    shared_confirmed.store(false, Ordering::SeqCst);
                    if error != last_error {
                        send_main(&tx, HostEvent::Error(error.clone()));
                        last_error = error;
                                    }
                    thread::sleep(Duration::from_secs(1));
                    break;
                }
            };
            if let (Some(wake), Some(epoch)) = (wake.as_ref(), wake_epoch) {
                if !wake.register(&stream, epoch) {
                    break;
                }
            }
            while let Ok(Some(text)) = ws_read_text(&mut stream) {
                let Ok(frame) = parse_json(&text) else { continue };
                let kind = frame.get("type").and_then(Json::as_str).unwrap_or("");
                if !(kind.starts_with("session.") || kind == "sessions.reset" || kind.starts_with("host.")) {
                    continue;
                }
                // R3 50：旧 shutdown.js 的退出进度只来自 host.stopping / host.stopped 两个事件。
                if kind == "host.stopping" {
                    let data = frame.get("data");
                    let num = |key: &str| {
                        data.and_then(|d| d.get(key)).and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u32
                    };
                    send_main(&tx, HostEvent::HostStopping { done: num("done"), total: num("total"), failed: num("failed") });
                            }
                if kind == "host.stopped" {
                    let reason = frame
                        .get("data")
                        .and_then(|d| d.get("reason"))
                        .and_then(Json::as_str)
                        .unwrap_or("")
                        .to_string();
                    shared_confirmed.store(false, Ordering::SeqCst);
                    send_main(&tx, HostEvent::HostStopped { reason });
                            }
                let status_running = match rpc(&host, port, &discovered.token, "host.status", "{}") {
                    Ok(value) => {
                        let (running, version) = project_host_status(&value);
                        let (exclusive, reasons) = project_host_occupancy(&value);
                        send_main(&tx, HostEvent::Status { running, version });
                        send_main(&tx, HostEvent::Occupancy { exclusive, reasons });
                        if !running {
                            shared_confirmed.store(false, Ordering::SeqCst);
                        }
                        last_error.clear();
                        running
                    }
                    Err(_) => {
                        shared_confirmed.store(false, Ordering::SeqCst);
                        false
                    }
                };
                match fetch_sessions(&host, port, &discovered.token) {
                    Ok(sessions) => {
                        if let Ok(mut guard) = shared_sessions.lock() {
                            *guard = sessions.clone();
                        }
                        send_main(&tx, HostEvent::Sessions(sessions.clone()));
                        reconcile_subscriptions(
                            &mut subscriptions,
                            &mut next_generation,
                            &sessions,
                            &host,
                            port,
                            &discovered.token,
                            &tx,
                        );
                        shared_confirmed.store(status_running, Ordering::SeqCst);
                    }
                    Err(error) => {
                        shared_confirmed.store(false, Ordering::SeqCst);
                        if error != last_error {
                            send_main(&tx, HostEvent::Error(error.clone()));
                            last_error = error;
                        }
                    }
                }
                    }
            if let (Some(wake), Some(epoch)) = (wake.as_ref(), wake_epoch) {
                wake.clear(epoch);
            }
            shared_confirmed.store(false, Ordering::SeqCst);
            thread::sleep(Duration::from_secs(1));
        }
    }
}

fn cancel_all_subscriptions(
    subscriptions: &mut HashMap<String, (u64, Arc<AtomicU64>)>,
    next_generation: &mut u64,
    tx: &EventSink,
) {
    for (_, (_, active)) in subscriptions.drain() {
        active.store(0, Ordering::SeqCst);
    }
    *next_generation += 1;
    send_main(
        tx,
        HostEvent::Subscription {
            session_id: None,
            generation: *next_generation,
        },
    );
}

/// B2：订阅集合的纯计划（便于单测）：返回 (要新增订阅的串口 id, 要取消的旧 id)。
fn plan_subscriptions(subscribed: &[String], sessions: &[SessionInfo]) -> (Vec<String>, Vec<String>) {
    let desired: Vec<String> = sessions
        .iter()
        .filter(|session| session.session_type == "serial")
        .filter_map(|session| {
            if !session.live_session_id.is_empty() {
                Some(session.live_session_id.clone())
            } else if session.dev_session_id.is_empty() {
                // 旧运行期行（或测试夹具）没有持久卡元数据：仍按运行期 id 订阅。
                Some(session.id.clone())
            } else {
                // 持久卡离线/已关闭/已中断：卡片保留，但不再订阅日志流。
                None
            }
        })
        .collect();
    let subscribe = desired
        .iter()
        .filter(|id| !subscribed.iter().any(|current| current == *id))
        .cloned()
        .collect();
    let unsubscribe = subscribed
        .iter()
        .filter(|id| !desired.iter().any(|next| next == *id))
        .cloned()
        .collect();
    (subscribe, unsubscribe)
}

/// B2：所有串口会话都订阅日志流（多会话同时订阅）；SSH 日志/终端流归 B4。
#[allow(clippy::too_many_arguments)]
fn reconcile_subscriptions(
    subscriptions: &mut HashMap<String, (u64, Arc<AtomicU64>)>,
    next_generation: &mut u64,
    sessions: &[SessionInfo],
    host: &str,
    port: u16,
    token: &str,
    tx: &EventSink,
) {
    let current: Vec<String> = subscriptions.keys().cloned().collect();
    let (subscribe, unsubscribe) = plan_subscriptions(&current, sessions);
    for session_id in unsubscribe {
        if let Some((_, active)) = subscriptions.remove(&session_id) {
            active.store(0, Ordering::SeqCst);
            send_main(tx, HostEvent::Unsubscribed { session_id });
        }
    }
    for session_id in subscribe {
        *next_generation += 1;
        let generation = *next_generation;
        let active = Arc::new(AtomicU64::new(generation));
        send_main(
            tx,
            HostEvent::Subscription {
                session_id: Some(session_id.clone()),
                generation,
            },
        );
        start_log(
            host.to_string(),
            port,
            token.to_string(),
            session_id.clone(),
            generation,
            active.clone(),
            tx.clone(),
        );
        subscriptions.insert(session_id, (generation, active));
    }
}

// ────────────────────────────── 日志流帧与缺口统计（R1） ──────────────────────────────

pub(crate) struct FrameResult {
    pub(crate) snapshot: Option<Vec<LogEntry>>,
    pub(crate) append: Vec<LogEntry>,
    pub(crate) status_changed: bool,
}

pub(crate) struct StreamTracker {
    max_lines: usize,
    status: LogStatus,
    next_seq: u64,
    last_seq: Option<u64>,
    first_snapshot_seen: bool,
    received_data_lines: u64,
    server_baseline_seen: bool,
}

fn nonneg_u64(value: Option<&Json>) -> Option<u64> {
    value.and_then(Json::as_f64).map(|n| {
        if n.is_finite() && n > 0.0 { n as u64 } else { 0 }
    })
}

impl StreamTracker {
    pub(crate) fn new(max_lines: usize) -> Self {
        Self {
            max_lines,
            status: LogStatus::default(),
            next_seq: 1,
            last_seq: None,
            first_snapshot_seen: false,
            received_data_lines: 0,
            server_baseline_seen: false,
        }
    }

    fn mark_connecting(&mut self) {
        self.status.state = LogStreamState::Connecting;
        self.status.reason.clear();
    }

    fn mark_reconnecting(&mut self, reason: String) {
        self.status.state = LogStreamState::Reconnecting;
        self.status.reason = reason;
        self.status.reconnects += 1;
        self.last_seq = None;
        self.received_data_lines = 0;
        self.server_baseline_seen = false;
    }

    fn note_ignored(&mut self, kind: &str) {
        self.status.ignored_frames += 1;
        self.status.last_ignored_type = kind.to_string();
    }

    fn note_malformed(&mut self) {
        self.note_ignored("<malformed>");
    }

    fn apply_stream_accounting(&mut self, frame: &Json, delivered_lines: u64) -> bool {
        let mut changed = false;
        if let Some(dropped) = nonneg_u64(frame.get("streamDroppedLines")) {
            if dropped > self.status.server_dropped_lines {
                self.status.server_dropped_lines = dropped;
                changed = true;
            }
        }
        if let Some(expected) = nonneg_u64(frame.get("streamLines")) {
            if !self.server_baseline_seen {
                self.server_baseline_seen = true;
                self.received_data_lines = 0;
            }
            self.received_data_lines = self.received_data_lines.saturating_add(delivered_lines);
            if expected > self.received_data_lines {
                let deficit = expected - self.received_data_lines;
                self.status.gap_lines += deficit;
                self.received_data_lines = expected;
                changed = true;
            }
        }
        changed
    }

    pub(crate) fn process(&mut self, frame: &Json) -> FrameResult {
        let kind = frame.get("type").and_then(Json::as_str).unwrap_or("");
        match kind {
            "snapshot" => self.process_snapshot(frame),
            "data" => self.process_data(frame),
            // `stats` 是 Host 周期性状态帧，属于正常流，不计入「忽略帧」、不触发警告；
            // 仍要把它携带的 streamLines/streamDroppedLines 计入流记账（语义不变）。
            "stats" => {
                let changed = self.apply_stream_accounting(frame, 0);
                FrameResult {
                    snapshot: None,
                    append: Vec::new(),
                    status_changed: changed,
                }
            }
            _ => {
                let label = if kind.is_empty() { "<missing>" } else { kind };
                self.note_ignored(label);
                self.apply_stream_accounting(frame, 0);
                FrameResult {
                    snapshot: None,
                    append: Vec::new(),
                    status_changed: true,
                }
            }
        }
    }

    fn process_snapshot(&mut self, frame: &Json) -> FrameResult {
        let rows = frame.get("lines").and_then(Json::as_array).unwrap_or(&[]);
        // Keep raw references until the retained tail is known; discarded snapshot rows
        // need sequence accounting, but no ANSI decoding or owned text.
        let mut retained = std::collections::VecDeque::with_capacity(self.max_lines);
        let mut valid = 0usize;
        let mut next = 1u64;
        for row in rows {
            let Some(text) = row.get("text").and_then(Json::as_str) else { continue };
            let seq = row
                .get("seq")
                .and_then(Json::as_f64)
                .map(|n| n as u64)
                .unwrap_or(next);
            next = seq.saturating_add(1);
            valid += 1;
            let source = row.get("source").and_then(Json::as_str).unwrap_or("");
            let kind = row.get("kind").and_then(Json::as_str).unwrap_or("");
            let direction = row.get("direction").and_then(Json::as_str).unwrap_or("");
            retained.push_back((seq, text, source, kind, direction, log_host_time(row)));
            if retained.len() > self.max_lines { retained.pop_front(); }
        }
        let frame_dropped = nonneg_u64(frame.get("droppedLines")).unwrap_or(0);
        let archived = nonneg_u64(frame.get("archivedLines")).unwrap_or(0);
        let trimmed = valid.saturating_sub(self.max_lines);
        let lines: Vec<LogEntry> = retained
            .into_iter()
            .map(|(seq, text, source, kind, direction, host_time)| LogEntry {
                seq,
                text: strip_ansi(text),
                source: source.to_string(),
                kind: kind.to_string(),
                direction: direction.to_string(),
                host_time,
            })
            .collect();
        let rebaseline = self.first_snapshot_seen;
        self.first_snapshot_seen = true;
        self.status.snapshot_rebaseline = rebaseline;
        self.status.snapshot_truncated_lines = frame_dropped.saturating_add(trimmed as u64);
        self.status.snapshot_archived_lines = archived;
        self.last_seq = lines.last().map(|line| line.seq);
        self.next_seq = self.last_seq.map(|seq| seq.saturating_add(1)).unwrap_or(1);
        // 新连接/新 snapshot 的流计数器从这一帧重新起算。
        self.server_baseline_seen = true;
        self.received_data_lines = nonneg_u64(frame.get("streamLines")).unwrap_or(0);
        if let Some(dropped) = nonneg_u64(frame.get("streamDroppedLines")) {
            self.status.server_dropped_lines = self.status.server_dropped_lines.max(dropped);
        }
        self.status.state = LogStreamState::Streaming;
        self.status.reason.clear();
        FrameResult {
            snapshot: Some(lines),
            append: Vec::new(),
            status_changed: true,
        }
    }

    fn process_data(&mut self, frame: &Json) -> FrameResult {
        let rows = frame.get("lines").and_then(Json::as_array).unwrap_or(&[]);
        let mut out = Vec::with_capacity(rows.len());
        let mut duplicates = 0u64;
        let mut gaps = 0u64;
        let mut next = self.next_seq;
        let mut last = self.last_seq;
        for row in rows {
            let Some(text) = row.get("text").and_then(Json::as_str) else { continue };
            let seq_opt = row.get("seq").and_then(Json::as_f64).map(|n| n as u64);
            let seq = seq_opt.unwrap_or(next);
            if let Some(prev) = last {
                if seq <= prev {
                    duplicates += 1;
                    continue;
                }
                if seq > prev.saturating_add(1) {
                    gaps += seq - prev - 1;
                }
            }
            let source = row.get("source").and_then(Json::as_str).unwrap_or("");
            let kind = row.get("kind").and_then(Json::as_str).unwrap_or("");
            let direction = row.get("direction").and_then(Json::as_str).unwrap_or("");
            out.push(LogEntry {
                seq,
                text: strip_ansi(text),
                source: source.to_string(),
                kind: kind.to_string(),
                direction: direction.to_string(),
                host_time: log_host_time(row),
            });
            last = Some(seq);
            next = seq.saturating_add(1);
        }
        self.last_seq = last;
        self.next_seq = next;
        self.status.duplicate_seq += duplicates;
        self.status.gap_lines += gaps;
        let mut changed = duplicates > 0 || gaps > 0;
        changed |= self.apply_stream_accounting(frame, rows.len() as u64);
        FrameResult {
            snapshot: None,
            append: out,
            status_changed: changed,
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn emit_status_if_changed(
    tracker: &StreamTracker,
    sink: &EventSink,
    last_sent: &mut Option<LogStatus>,
    session_id: &str,
    generation: u64,
    connection: u64,
) -> bool {
    let status = tracker.status.clone();
    if last_sent.as_ref() == Some(&status) {
        return false;
    }
    let sent = sink.publish(HostEvent::LogState {
        session_id: session_id.to_string(),
        generation,
        connection,
        status: status.clone(),
    });
    if sent {
        *last_sent = Some(status);
    }
    true
}

#[allow(clippy::too_many_arguments)]
fn start_log(
    host: String,
    port: u16,
    token: String,
    session_id: String,
    generation: u64,
    active: Arc<AtomicU64>,
    tx: EventSink,
) {
    thread::spawn(move || {
        let mut tracker = StreamTracker::new(MAX_SNAPSHOT_LINES);
        let mut last_status: Option<LogStatus> = None;
        let mut connection = 0u64;
        loop {
            if active.load(Ordering::SeqCst) != generation {
                return;
            }
            connection += 1;
            let path = format!(
                "/channel/stream?devSessionId={}&token={}",
                percent(&session_id),
                percent(&token)
            );
            let mut stream = match ws_connect(&host, port, &path) {
                Ok(stream) => stream,
                Err(error) => {
                    if active.load(Ordering::SeqCst) != generation {
                        return;
                    }
                    tracker.mark_reconnecting(format!("连接失败: {error}"));
                    emit_status_if_changed(
                        &tracker,
                        &tx,
                        &mut last_status,
                        &session_id,
                        generation,
                        connection,
                    );
                    thread::sleep(Duration::from_secs(1));
                    continue;
                }
            };
            tracker.mark_connecting();
            emit_status_if_changed(
                &tracker,
                &tx,
                &mut last_status,
                &session_id,
                generation,
                connection,
            );
            loop {
                if active.load(Ordering::SeqCst) != generation {
                    return;
                }
                match ws_read_text(&mut stream) {
                    Ok(Some(text)) => {
                        if active.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        let frame = match parse_json(&text) {
                            Ok(frame) => frame,
                            Err(_) => {
                                tracker.note_malformed();
                                emit_status_if_changed(
                                    &tracker,
                                    &tx,
                                    &mut last_status,
                                    &session_id,
                                    generation,
                                    connection,
                                );
                                continue;
                            }
                        };
                        let result = tracker.process(&frame);
                        if result.status_changed || result.snapshot.is_some() {
                            emit_status_if_changed(
                                &tracker,
                                &tx,
                                &mut last_status,
                                &session_id,
                                generation,
                                connection,
                            );
                        }
                        if let Some(lines) = result.snapshot {
                            tx.publish(HostEvent::LogReset {
                                session_id: session_id.clone(),
                                generation,
                                connection,
                                lines,
                            });
                        }
                        if !result.append.is_empty() {
                            tx.publish(HostEvent::LogAppend {
                                session_id: session_id.clone(),
                                generation,
                                connection,
                                lines: result.append,
                            });
                        }
                    }
                    Ok(None) => {
                        if active.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        tracker.mark_reconnecting("日志流已关闭".to_string());
                        emit_status_if_changed(
                            &tracker,
                            &tx,
                            &mut last_status,
                            &session_id,
                            generation,
                            connection,
                        );
                        thread::sleep(Duration::from_secs(1));
                        break;
                    }
                    Err(error) => {
                        if active.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        tracker.mark_reconnecting(format!("读取失败: {error}"));
                        emit_status_if_changed(
                            &tracker,
                            &tx,
                            &mut last_status,
                            &session_id,
                            generation,
                            connection,
                        );
                        thread::sleep(Duration::from_secs(1));
                        break;
                    }
                }
            }
        }
    });
}

/// 唯一的 host.status JSON 投影（R4 Standards 2 去重）：状态是否 running 与版本字符串。
fn project_host_status(value: &Json) -> (bool, String) {
    let running = value
        .get("host")
        .and_then(|host| host.get("state"))
        .and_then(Json::as_str)
        .map(|state| state == "running")
        .unwrap_or(false);
    let version = value
        .get("host")
        .and_then(|host| host.get("version"))
        .and_then(Json::as_str)
        .unwrap_or("")
        .to_string();
    (running, version)
}

/// 唯一的 host.status 占用投影：独占与否 + 就地说明原因。
fn project_host_occupancy(value: &Json) -> (bool, Vec<String>) {
    let Some(occupancy) = value.get("host").and_then(|host| host.get("occupancy")) else {
        return (false, vec!["占用情况未知".to_string()]);
    };
    let exclusive = occupancy.get("exclusive").and_then(Json::as_bool).unwrap_or(false);
    let reasons = occupancy
        .get("reasons")
        .and_then(Json::as_array)
        .map(|items| items.iter().filter_map(Json::as_str).map(str::to_string).collect())
        .unwrap_or_else(|| vec!["占用情况未知".to_string()]);
    (exclusive, reasons)
}

/// 解析 `sessions.list` 的 `value`：有 `persistentSessions` 时以持久卡叠加层为准
/// （离线/已关闭/已中断卡保留，实时状态/在线运行期 id 来自 Host 叠加字段）；
/// 没有该字段（旧 Host / 桩）时退回旧 `sessions` 运行期行解析。
pub(crate) fn parse_sessions_value(value: &Json) -> Result<Vec<SessionInfo>, String> {
    let mut list: Vec<SessionInfo> = if let Some(rows) = value.get("persistentSessions").and_then(Json::as_array) {
        rows.iter().filter_map(parse_persistent_session).collect()
    } else {
        let rows = value.get("sessions").and_then(Json::as_array).ok_or("sessions.list missing sessions")?;
        rows.iter().filter_map(parse_runtime_session).collect()
    };
    // 观测投影：debug 会话是只读运行期条目，不受持久卡叠加层影响；`debugSessions` 是权威列表。
    // 纯 Debug 持久卡先用 liveSessionId 建行（id 可能与实时 sessionId 相同），不能因此丢弃
    // 权威实时观测：同 ID 且同代次时用实时观测覆盖 debug 投影，同时保留持久身份字段；
    // 代次不一致禁止跨代套用，也不生成重复行。
    let mut absorb_debug = |list: &mut Vec<SessionInfo>, session: SessionInfo| {
        if let Some(existing) = list.iter_mut().find(|existing| existing.id == session.id) {
            if existing.is_debug() {
                merge_authoritative_debug(existing, session);
            }
        } else {
            list.push(session);
        }
    };
    let mut authoritative_debug_ids: Vec<String> = Vec::new();
    if let Some(rows) = value.get("debugSessions").and_then(Json::as_array) {
        for row in rows {
            if let Some(session) = parse_debug_session(row) {
                authoritative_debug_ids.push(session.id.clone());
                absorb_debug(&mut list, session);
            }
        }
    }
    // 旧 Host/桩只有合入 `sessions` 的 debug 行时从该行回退解析；已有权威 debugSessions 的
    // 同一 sessionId 不再被旧 `sessions` 行覆盖，仍按 sessionId 去重。
    if let Some(rows) = value.get("sessions").and_then(Json::as_array) {
        for row in rows {
            if is_debug_row(row) {
                if let Some(session) = parse_debug_session(row) {
                    if !authoritative_debug_ids.iter().any(|id| id == &session.id) {
                        absorb_debug(&mut list, session);
                    }
                }
            }
        }
    }
    Ok(list)
}

/// 把权威实时观测合并进同 ID 的持久 Debug 行：保留持久卡身份字段
/// （devSessionId/topic/round/object 等），只替换实时状态与 debug 投影。
/// 代次不同说明不是同一运行会话代次，禁止跨代套用（保留原持久行、不产生重复行）。
fn merge_authoritative_debug(existing: &mut SessionInfo, live: SessionInfo) {
    let Some(live_debug) = live.debug else {
        return;
    };
    if let Some(current) = existing.debug.as_mut() {
        if current.generation != live_debug.generation {
            // 不同代次：不把实时观测套到旧持久行上，也不让旧代次接管在权威实时行前进下残留。
            current.takeover = None;
            return;
        }
    }
    existing.state = live.state;
    existing.presence = live.presence;
    if !live.agent.is_empty() {
        existing.agent = live.agent;
    }
    if existing.dev_session_id.is_empty() && !live.dev_session_id.is_empty() {
        existing.dev_session_id = live.dev_session_id;
    }
    if existing.live_session_id.is_empty() && !live.live_session_id.is_empty() {
        existing.live_session_id = live.live_session_id;
    }
    existing.debug = Some(live_debug);
}

fn is_debug_row(row: &Json) -> bool {
    row.get("sessionType").and_then(Json::as_str) == Some("debug")
        || row.get("source").and_then(Json::as_str) == Some("debug")
        || (row.get("cpu").is_some() && row.get("link").is_some())
}

fn parse_debug_info(row: &Json) -> Option<DebugSessionInfo> {
    let text = |key: &str| row.get(key).and_then(Json::as_str).unwrap_or("").to_string();
    let session_id = {
        let declared = text("sessionId");
        if declared.is_empty() { text("id") } else { declared }
    };
    if session_id.is_empty() {
        return None;
    }
    let cpu = row.get("cpu");
    let link = row.get("link");
    let owner = row.get("owner");
    let cpu_state = {
        let value = cpu.and_then(|v| v.get("state")).and_then(Json::as_str).unwrap_or("");
        if value.is_empty() { "unknown".to_string() } else { value.to_string() }
    };
    let cpu_halted = cpu
        .and_then(|v| v.get("halted"))
        .and_then(Json::as_bool)
        .or_else(|| row.get("cpuHalted").and_then(Json::as_bool))
        .unwrap_or(cpu_state == "halted");
    let cpu_source = cpu.and_then(|v| v.get("source")).and_then(Json::as_str).unwrap_or("").to_string();
    let cpu_stale = cpu.and_then(|v| v.get("stale")).and_then(Json::as_bool).unwrap_or(false);
    let stale = row.get("stale").and_then(Json::as_bool).unwrap_or(false);
    let generation = row.get("generation").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64;
    let takeover = row
        .get("takeover")
        .filter(|value| {
            if value.get("active").and_then(Json::as_bool) != Some(true) {
                return false;
            }
            // 禁止跨代套用：接管摘要声明的代次/会话必须与当前观测绑定。
            if value
                .get("generation")
                .and_then(Json::as_f64)
                .is_some_and(|declared| declared.max(0.0) as u64 != generation)
            {
                return false;
            }
            if value
                .get("sessionId")
                .and_then(Json::as_str)
                .is_some_and(|declared| declared != session_id)
            {
                return false;
            }
            true
        })
        .map(|value| {
            let opt_field = |obj: &Json, key: &str| {
                obj.get(key)
                    .and_then(Json::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            };
            let measurement = value.get("measurement");
            let accepted_operations = value
                .get("acceptedOperations")
                .map(|ops| {
                    let state = ops.get("state").and_then(Json::as_str).unwrap_or("").trim();
                    let pending = ops
                        .get("pending")
                        .and_then(Json::as_f64)
                        .filter(|count| count.is_finite() && *count >= 0.0)
                        .map(|count| count as u64)
                        .or_else(|| {
                            ops.get("unsettled")
                                .and_then(Json::as_array)
                                .map(|items| items.len() as u64)
                        });
                    AcceptedOperationsInfo {
                        state: if state.is_empty() { "unknown".to_string() } else { state.to_string() },
                        pending,
                        settled: ops.get("settled").and_then(Json::as_bool),
                        observed_at: ops
                            .get("observedAt")
                            .and_then(Json::as_f64)
                            .filter(|value| value.is_finite()),
                        source: ops
                            .get("source")
                            .and_then(Json::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                        reason: ops
                            .get("reason")
                            .and_then(Json::as_str)
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(str::to_string),
                        evidence: ops
                            .get("evidence")
                            .and_then(Json::as_str)
                            .map(str::trim)
                            .filter(|text| !text.is_empty())
                            .map(str::to_string),
                    }
                })
                .unwrap_or_default();
            DebugTakeoverInfo {
                active: true,
                actor: value.get("actor").and_then(Json::as_str).unwrap_or("human").to_string(),
                kind: value.get("kind").and_then(Json::as_str).unwrap_or("shell").to_string(),
                session_id: value
                    .get("sessionId")
                    .and_then(Json::as_str)
                    .unwrap_or(session_id.as_str())
                    .to_string(),
                generation: value.get("generation").and_then(Json::as_f64).unwrap_or(generation as f64).max(0.0) as u64,
                handoff_id: opt_field(value, "handoffId"),
                measurement_point: measurement
                    .and_then(|m| opt_field(m, "point"))
                    .or_else(|| opt_field(value, "measurementPoint")),
                measurement_intent: measurement
                    .and_then(|m| opt_field(m, "intent"))
                    .or_else(|| opt_field(value, "measurementIntent")),
                acquired_at: value.get("acquiredAt").and_then(Json::as_f64).unwrap_or(0.0),
                accepted_operations,
            }
        });
    let link_state = {
        let value = link.and_then(|v| v.get("state")).and_then(Json::as_str).unwrap_or("");
        if value.is_empty() { "unknown".to_string() } else { value.to_string() }
    };
    let occupancy = {
        let value = row.get("occupancy").and_then(Json::as_str).unwrap_or("");
        if value.is_empty() { "unknown".to_string() } else { value.to_string() }
    };
    let agent = {
        let declared = text("agent");
        if !declared.is_empty() {
            declared
        } else {
            owner.and_then(|v| v.get("agent")).and_then(Json::as_str).unwrap_or("").to_string()
        }
    };
    let project_key = {
        let declared = text("projectKey");
        if declared.is_empty() { text("project") } else { declared }
    };
    Some(DebugSessionInfo {
        session_id,
        project_key,
        device_ref: text("deviceRef"),
        probe_ref: text("probeRef"),
        state: text("state"),
        generation,
        cpu_state,
        cpu_halted,
        cpu_source,
        cpu_stale,
        link_state,
        occupancy,
        agent,
        stale,
        takeover,
    })
}

/// PR-B：解析 `shell.debug.takeover` 读回信封里的 `value.observation`（与观测投影同形）。
pub(crate) fn parse_debug_observation(value: &Json) -> Option<DebugSessionInfo> {
    parse_debug_info(value.get("observation")?)
}

fn parse_debug_session(row: &Json) -> Option<SessionInfo> {
    let observation = parse_debug_info(row)?;
    let text = |key: &str| row.get(key).and_then(Json::as_str).unwrap_or("").to_string();
    let id = observation.session_id.clone();
    let name = {
        let declared = text("name");
        if declared.trim().is_empty() { id.clone() } else { declared }
    };
    let state = if observation.state.is_empty() { "unknown".to_string() } else { observation.state.clone() };
    // 生命周期 state 与链路 presence 分开：session open 不因离线/stale 被改写，presence 只跟 link.state。
    let presence = match observation.link_state.as_str() {
        "online" => "online".to_string(),
        "offline" => "offline".to_string(),
        _ => "unknown".to_string(),
    };
    let opened_by = row
        .get("owner")
        .and_then(|owner| owner.get("actor"))
        .and_then(Json::as_str)
        .filter(|actor| !actor.is_empty())
        .unwrap_or("agent")
        .to_string();
    Some(SessionInfo {
        id,
        name,
        path: observation.device_ref.clone(),
        baud: 0,
        project: if observation.project_key.is_empty() { text("project") } else { observation.project_key.clone() },
        project_key: observation.project_key.clone(),
        object_key: String::new(),
        session_type: "debug".to_string(),
        state,
        presence,
        active: false,
        unread: false,
        stable_id: String::new(),
        user: String::new(),
        host: String::new(),
        opened_by,
        agent: observation.agent.clone(),
        opened_at: row.get("openedAt").and_then(Json::as_f64).unwrap_or(0.0),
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
        dev_session_id: text("devSessionId"),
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
        debug: Some(observation),
    })
}

fn parse_runtime_session(row: &Json) -> Option<SessionInfo> {
    let id = row.get("id").and_then(Json::as_str).unwrap_or("").to_string();
    if id.is_empty() {
        return None;
    }
    let project = {
        let declared = row.get("project").and_then(Json::as_str).unwrap_or("");
        if declared.is_empty() {
            row.get("projectKey").and_then(Json::as_str).unwrap_or("").to_string()
        } else {
            declared.to_string()
        }
    };
    let project_key = {
        let declared = row.get("projectKey").and_then(Json::as_str).unwrap_or("");
        if declared.is_empty() { project.clone() } else { declared.to_string() }
    };
    Some(SessionInfo {
        id: id.clone(),
        name: row.get("name").and_then(Json::as_str).unwrap_or("").to_string(),
        path: row.get("path").and_then(Json::as_str).unwrap_or("").to_string(),
        baud: row.get("baudRate").and_then(Json::as_f64).unwrap_or(0.0) as u64,
        project,
        project_key,
        object_key: row.get("objectKey").and_then(Json::as_str).unwrap_or("").to_string(),
        session_type: row.get("sessionType").and_then(Json::as_str).unwrap_or("").to_string(),
        state: row.get("state").and_then(Json::as_str).unwrap_or("").to_string(),
        presence: row.get("presence").and_then(Json::as_str).unwrap_or("").to_string(),
        active: row.get("active").and_then(Json::as_bool).unwrap_or(false),
        unread: row.get("unread").and_then(Json::as_bool).unwrap_or(false),
        stable_id: row.get("stableId").and_then(Json::as_str).unwrap_or("").to_string(),
        user: row.get("user").and_then(Json::as_str).unwrap_or("").to_string(),
        host: row.get("host").and_then(Json::as_str).unwrap_or("").to_string(),
        opened_by: row.get("openedBy").and_then(Json::as_str).unwrap_or("human").to_string(),
        agent: row.get("agent").and_then(Json::as_str).unwrap_or("").to_string(),
        opened_at: row.get("openedAt").and_then(Json::as_f64).unwrap_or(0.0),
        data_bits: row.get("dataBits").and_then(Json::as_f64).unwrap_or(8.0) as u8,
        parity: row.get("parity").and_then(Json::as_str).unwrap_or("none").to_string(),
        stop_bits: row.get("stopBits").and_then(Json::as_f64).unwrap_or(1.0) as u8,
        flow: row.get("flow").and_then(Json::as_str).unwrap_or("none").to_string(),
        port: row.get("port").and_then(Json::as_f64).unwrap_or(0.0) as u64,
        external: row.get("external").and_then(Json::as_bool).unwrap_or(false),
        error_code: row
            .get("error")
            .and_then(|error| error.get("code"))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        error_message: row
            .get("error")
            .and_then(|error| error.get("message"))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        host_key_notice: row.get("hostKeyNotice").is_some_and(|value| !matches!(value, Json::Null)),
        key_status: row.get("keyStatus").and_then(Json::as_str).unwrap_or("").to_string(),
        dev_session_id: String::new(),
        topic_id: String::new(),
        topic_name: String::new(),
        is_default: false,
        round_count: 0,
        active_round_id: String::new(),
        interrupted: false,
        gap_count: 0,
        close_reason: String::new(),
        live_session_id: id,
        object_name: String::new(),
        topic_count: 0,
        latest_round_number: 0,
        debug: if is_debug_row(row) { parse_debug_info(row) } else { None },
    })
}

fn parse_persistent_session(row: &Json) -> Option<SessionInfo> {
    let text = |key: &str| row.get(key).and_then(Json::as_str).unwrap_or("").to_string();
    let dev_session_id = text("devSessionId");
    if dev_session_id.is_empty() {
        return None;
    }
    let live_session_id = text("liveSessionId");
    let id = if live_session_id.is_empty() {
        dev_session_id.clone()
    } else {
        live_session_id.clone()
    };
    let path = text("path");
    let label = text("label");
    let name = {
        let declared = text("name");
        if !declared.trim().is_empty() {
            declared
        } else if !label.is_empty() {
            label
        } else {
            path.clone()
        }
    };
    let session_type = {
        let declared = text("sessionType");
        if declared.is_empty() { text("role") } else { declared }
    };
    let state = {
        let declared = text("state");
        if declared.is_empty() { "closed".to_string() } else { declared }
    };
    let presence = {
        let declared = text("presence");
        if declared.is_empty() {
            if state == "open" { "online".to_string() } else { "offline".to_string() }
        } else {
            declared
        }
    };
    let first_operator = row
        .get("operators")
        .and_then(Json::as_array)
        .and_then(|operators| operators.first());
    let operator_text = |key: &str| {
        first_operator
            .and_then(|operator| operator.get(key))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string()
    };
    let name_placeholder = name.clone();
    Some(SessionInfo {
        id,
        name,
        path,
        baud: row.get("baudRate").and_then(Json::as_f64).unwrap_or(0.0) as u64,
        project: {
            let declared = text("project");
            if declared.is_empty() { text("projectKey") } else { declared }
        },
        project_key: {
            let declared = text("projectKey");
            if declared.is_empty() { text("project") } else { declared }
        },
        object_key: text("objectKey"),
        session_type,
        state,
        presence,
        active: row.get("active").and_then(Json::as_bool).unwrap_or(false),
        unread: row.get("unread").and_then(Json::as_bool).unwrap_or(false),
        stable_id: text("stableId"),
        user: text("user"),
        host: text("host"),
        opened_by: {
            let declared = text("openedBy");
            if !declared.is_empty() {
                declared
            } else {
                let actor = operator_text("actor");
                if actor.is_empty() { "human".to_string() } else { actor }
            }
        },
        agent: {
            let declared = text("agent");
            if !declared.is_empty() { declared } else { operator_text("agent") }
        },
        opened_at: row
            .get("lastOpenedAt")
            .and_then(Json::as_f64)
            .or_else(|| row.get("createdAt").and_then(Json::as_f64))
            .unwrap_or(0.0),
        data_bits: row.get("dataBits").and_then(Json::as_f64).unwrap_or(8.0) as u8,
        parity: row.get("parity").and_then(Json::as_str).unwrap_or("none").to_string(),
        stop_bits: row.get("stopBits").and_then(Json::as_f64).unwrap_or(1.0) as u8,
        flow: row.get("flow").and_then(Json::as_str).unwrap_or("none").to_string(),
        port: row.get("port").and_then(Json::as_f64).unwrap_or(0.0) as u64,
        external: false,
        error_code: String::new(),
        error_message: String::new(),
        host_key_notice: false,
        key_status: row.get("keyStatus").and_then(Json::as_str).unwrap_or("").to_string(),
        dev_session_id,
        topic_id: text("topicId"),
        topic_name: text("topicName"),
        is_default: row.get("isDefault").and_then(Json::as_bool).unwrap_or(false),
        round_count: row.get("roundCount").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        active_round_id: row
            .get("activeRoundId")
            .and_then(Json::as_str)
            .or_else(|| row.get("latestRoundId").and_then(Json::as_str))
            .unwrap_or("")
            .to_string(),
        interrupted: row.get("interrupted").and_then(Json::as_bool).unwrap_or(false),
        gap_count: row.get("gapCount").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        close_reason: text("closeReason"),
        live_session_id,
        object_name: {
            let declared = text("objectName");
            if declared.is_empty() { name_placeholder } else { declared }
        },
        topic_count: row.get("objectTopicCount").and_then(Json::as_f64).unwrap_or(1.0).max(1.0) as u64,
        latest_round_number: row.get("latestRoundNumber").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        debug: if is_debug_row(row) { parse_debug_info(row) } else { None },
    })
}

fn fetch_sessions(host: &str, port: u16, token: &str) -> Result<Vec<SessionInfo>, String> {
    let value = rpc(host, port, token, "sessions.list", "{}")?;
    parse_sessions_value(&value)
}

/// 明窗 PR-1：单轮摘要（懒加载，不内联完整事件流）。
#[derive(Clone, Debug, PartialEq)]
pub struct PersistentGap {
    pub at: f64,
    pub reason: String,
    pub detail: String,
    pub directory_name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PersistentRoundSummary {
    pub round_id: String,
    pub run_id: String,
    pub round_number: u64,
    pub dev_session_id: String,
    pub state: String,
    pub opened_at: f64,
    pub closed_at: Option<f64>,
    pub close_reason: String,
    pub generation: u64,
    pub reconnects: u64,
    pub event_count: u64,
    pub gap_count: u64,
    pub archive_available: bool,
    pub archive_directory_name: String,
    pub gaps: Vec<PersistentGap>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PersistentRoundsPage {
    pub dev_session_id: String,
    pub total: u64,
    pub offset: u64,
    pub limit: u64,
    pub rounds: Vec<PersistentRoundSummary>,
    /// Host #44 稳定游标：原样回传给下一轮 `sessions.persistent.rounds`。
    pub next_cursor: Option<String>,
    /// 是否还有更早轮次：Host #44 显式 `hasMore` 优先，旧 Host 按 total/offset/len 回落。
    pub has_more: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PersistentTimelineEvent {
    pub seq: u64,
    pub at: f64,
    pub kind: String,
    /// 事件来源：agent / device / system / human。
    pub source: String,
    pub generation: u64,
    pub actor: String,
    pub actor_kind: String,
    pub agent: String,
    pub detail: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct PersistentTimeline {
    pub dev_session_id: String,
    pub round: PersistentRoundSummary,
    pub events_total: u64,
    pub events: Vec<PersistentTimelineEvent>,
    /// 原始归档仍按 base64 透出（与 `logs.read` 同一字节契约）；裁剪只标 gap，不删摘要。
    pub archive_available: bool,
    pub archive_bytes_base64: String,
    pub archive_eof: bool,
    pub archive_reason: String,
    pub archive_bad_lines: u64,
    pub next_offset_bytes: u64,
    pub gaps: Vec<PersistentGap>,
}

fn parse_gaps(row: &Json) -> Vec<PersistentGap> {
    row.get("gaps")
        .and_then(Json::as_array)
        .map(|rows| {
            rows.iter()
                .map(|gap| PersistentGap {
                    at: gap.get("at").and_then(Json::as_f64).unwrap_or(0.0),
                    reason: gap.get("reason").and_then(Json::as_str).unwrap_or("").to_string(),
                    detail: gap.get("detail").and_then(Json::as_str).unwrap_or("").to_string(),
                    directory_name: gap.get("directoryName").and_then(Json::as_str).unwrap_or("").to_string(),
                })
                .collect()
        })
        .unwrap_or_default()
}

fn parse_round_summary(row: &Json) -> PersistentRoundSummary {
    let text = |key: &str| row.get(key).and_then(Json::as_str).unwrap_or("").to_string();
    PersistentRoundSummary {
        round_id: text("roundId"),
        run_id: text("runId"),
        round_number: row.get("roundNumber").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        dev_session_id: text("devSessionId"),
        state: text("state"),
        opened_at: row.get("openedAt").and_then(Json::as_f64).unwrap_or(0.0),
        closed_at: row.get("closedAt").and_then(Json::as_f64),
        close_reason: text("closeReason"),
        generation: row.get("generation").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        reconnects: row.get("reconnects").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        event_count: row.get("eventCount").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        gap_count: row.get("gapCount").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
        archive_available: row.get("archive").is_some_and(|archive| !matches!(archive, Json::Null)),
        archive_directory_name: row
            .get("archive")
            .and_then(|archive| archive.get("directoryName"))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        gaps: parse_gaps(row),
    }
}

/// 解析 `sessions.persistent.rounds` 的 `value`。
pub fn parse_persistent_rounds(value: &Json) -> Vec<PersistentRoundSummary> {
    value
        .get("rounds")
        .and_then(Json::as_array)
        .map(|rows| rows.iter().map(parse_round_summary).collect())
        .unwrap_or_default()
}

/// 解析 `sessions.persistent.rounds` 的完整分页信封（带 total/offset/limit）。
pub fn parse_persistent_rounds_page(value: &Json) -> Option<PersistentRoundsPage> {
    let rounds = value.get("rounds").and_then(Json::as_array)?;
    let parsed: Vec<PersistentRoundSummary> = rounds.iter().map(parse_round_summary).collect();
    let offset = value.get("offset").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64;
    let limit = value.get("limit").and_then(Json::as_f64).unwrap_or(parsed.len() as f64).max(0.0) as u64;
    let total = value
        .get("total")
        .and_then(Json::as_f64)
        .unwrap_or(parsed.len() as f64)
        .max(0.0) as u64;
    let next_cursor = value
        .get("nextCursor")
        .and_then(Json::as_str)
        .filter(|cursor| !cursor.is_empty())
        .map(str::to_string);
    let has_more = value
        .get("hasMore")
        .and_then(Json::as_bool)
        .unwrap_or_else(|| next_cursor.is_some() || offset.saturating_add(parsed.len() as u64) < total);
    Some(PersistentRoundsPage {
        dev_session_id: value
            .get("devSessionId")
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        total,
        offset,
        limit,
        rounds: parsed,
        next_cursor,
        has_more,
    })
}

/// 解析 `sessions.persistent.timeline` 的 `value`。
pub fn parse_persistent_timeline(value: &Json) -> Option<PersistentTimeline> {
    let round = value.get("round")?;
    let events_node = value.get("events");
    let events: Vec<PersistentTimelineEvent> = events_node
        .and_then(|node| node.get("items"))
        .and_then(Json::as_array)
        .map(|rows| {
            rows.iter()
                .map(|event| PersistentTimelineEvent {
                    seq: event.get("seq").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
                    at: event.get("at").and_then(Json::as_f64).unwrap_or(0.0),
                    kind: event.get("kind").and_then(Json::as_str).unwrap_or("").to_string(),
                    source: {
                        let declared = event.get("source").and_then(Json::as_str).unwrap_or("");
                        if !declared.is_empty() {
                            declared.to_string()
                        } else {
                            let actor = event.get("actor").and_then(Json::as_str).unwrap_or("");
                            let agent = event.get("agent").and_then(Json::as_str).unwrap_or("");
                            if actor == "human" { "human".to_string() } else if actor == "agent" || !agent.is_empty() { "agent".to_string() } else { "system".to_string() }
                        }
                    },
                    generation: event.get("generation").and_then(Json::as_f64).unwrap_or(0.0).max(0.0) as u64,
                    actor: event.get("actor").and_then(Json::as_str).unwrap_or("").to_string(),
                    actor_kind: event.get("actorKind").and_then(Json::as_str).unwrap_or("").to_string(),
                    agent: event.get("agent").and_then(Json::as_str).unwrap_or("").to_string(),
                    detail: event.get("detail").and_then(Json::as_str).unwrap_or("").to_string(),
                })
                .collect()
        })
        .unwrap_or_default();
    let archive = value.get("archive");
    let archive_node = archive.filter(|node| !matches!(node, Json::Null));
    let gaps = archive_node
        .map(parse_gaps)
        .filter(|gaps| !gaps.is_empty())
        .unwrap_or_else(|| parse_gaps(round));
    Some(PersistentTimeline {
        dev_session_id: value
            .get("devSessionId")
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        round: parse_round_summary(round),
        events_total: events_node
            .and_then(|node| node.get("total"))
            .and_then(Json::as_f64)
            .unwrap_or(events.len() as f64)
            .max(0.0) as u64,
        events,
        archive_available: archive_node
            .and_then(|node| node.get("available"))
            .and_then(Json::as_bool)
            .unwrap_or(false),
        archive_bytes_base64: archive_node
            .and_then(|node| node.get("bytes"))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        archive_eof: archive_node
            .and_then(|node| node.get("eof"))
            .and_then(Json::as_bool)
            .unwrap_or(true),
        archive_reason: archive_node
            .and_then(|node| node.get("reason"))
            .and_then(Json::as_str)
            .unwrap_or("")
            .to_string(),
        archive_bad_lines: archive_node
            .and_then(|node| node.get("badLines"))
            .and_then(Json::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64,
        next_offset_bytes: archive_node
            .and_then(|node| node.get("nextOffsetBytes"))
            .and_then(Json::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64,
        gaps,
    })
}

/// 明窗 PR-1 懒加载：按持久会话读取轮次摘要（最新在前）。
fn fetch_persistent_rounds(
    host: &str,
    port: u16,
    token: &str,
    dev_session_id: &str,
    offset: u64,
    limit: u64,
) -> Result<Vec<PersistentRoundSummary>, String> {
    let params = persistent_rounds_params(dev_session_id, offset, limit, None);
    let value = rpc(host, port, token, "sessions.persistent.rounds", &params)?;
    Ok(parse_persistent_rounds(&value))
}

fn persistent_rounds_params(
    dev_session_id: &str,
    offset: u64,
    limit: u64,
    cursor: Option<&str>,
) -> String {
    if let Some(cursor) = cursor {
        // Host #44 校验 cursor 与 offset 不能同时给出；游标模式省略 offset。
        return format!(
            "{{\"devSessionId\":\"{}\",\"limit\":{},\"cursor\":\"{}\"}}",
            json_escape(dev_session_id),
            limit,
            json_escape(cursor)
        );
    }
    format!(
        "{{\"devSessionId\":\"{}\",\"offset\":{},\"limit\":{}}}",
        json_escape(dev_session_id),
        offset,
        limit
    )
}

fn persistent_rounds_page_rpc(
    host: &str,
    port: u16,
    token: &str,
    dev_session_id: &str,
    offset: u64,
    limit: u64,
    cursor: Option<&str>,
) -> Result<PersistentRoundsPage, RpcFailure> {
    let params = persistent_rounds_params(dev_session_id, offset, limit, cursor);
    let value = rpc_envelope(
        host,
        port,
        token,
        "sessions.persistent.rounds",
        &params,
        Duration::from_secs(10),
    )?;
    parse_persistent_rounds_page(&value).ok_or_else(|| RpcFailure {
        code: "host/invalid-json".to_string(),
        message: "sessions.persistent.rounds 响应缺少 rounds".to_string(),
        reason: String::new(),
        status: Some(200),
        transport: false,
    })
}

/// 明窗 PR-1 懒加载：按持久会话 + 轮次读取事件时间线（含原始归档分页/gap）。
fn fetch_persistent_timeline(
    host: &str,
    port: u16,
    token: &str,
    dev_session_id: &str,
    round_id: &str,
    event_offset: u64,
    event_limit: u64,
) -> Result<PersistentTimeline, String> {
    let params = persistent_timeline_params(
        dev_session_id,
        round_id,
        event_offset,
        event_limit,
        0,
        None,
    );
    let value = rpc(host, port, token, "sessions.persistent.timeline", &params)?;
    parse_persistent_timeline(&value).ok_or_else(|| "sessions.persistent.timeline missing round".to_string())
}

fn persistent_timeline_params(
    dev_session_id: &str,
    round_id: &str,
    event_offset: u64,
    event_limit: u64,
    offset_bytes: u64,
    max_bytes: Option<u64>,
) -> String {
    let mut params = format!(
        "{{\"devSessionId\":\"{}\",\"roundId\":\"{}\",\"eventOffset\":{},\"eventLimit\":{},\"offsetBytes\":{}",
        json_escape(dev_session_id),
        json_escape(round_id),
        event_offset,
        event_limit,
        offset_bytes
    );
    if let Some(max_bytes) = max_bytes {
        params.push_str(&format!(",\"maxBytes\":{max_bytes}"));
    }
    params.push('}');
    params
}

fn persistent_timeline_rpc(
    host: &str,
    port: u16,
    token: &str,
    dev_session_id: &str,
    round_id: &str,
    event_offset: u64,
    event_limit: u64,
    offset_bytes: u64,
    max_bytes: Option<u64>,
) -> Result<PersistentTimeline, RpcFailure> {
    let params = persistent_timeline_params(
        dev_session_id,
        round_id,
        event_offset,
        event_limit,
        offset_bytes,
        max_bytes,
    );
    let value = rpc_envelope(
        host,
        port,
        token,
        "sessions.persistent.timeline",
        &params,
        Duration::from_secs(20),
    )?;
    parse_persistent_timeline(&value).ok_or_else(|| RpcFailure {
        code: "host/invalid-json".to_string(),
        message: "sessions.persistent.timeline 响应缺少 round".to_string(),
        reason: String::new(),
        status: Some(200),
        transport: false,
    })
}

// ────────────────────────────── discovery 与隔离校验（R1） ──────────────────────────────

#[derive(Clone, Debug)]
pub(crate) struct Discovery {
    pub(crate) url: String,
    pub(crate) token: String,
    /// Host 进程 pid（旧壳 `/events` 的 `shellPid` 报的是主机 pid，见 shell/main.mjs:195）。
    pub(crate) pid: u32,
}

/// 生产入口生命周期线程与数据面共享的当前发现（`None` = 尚未就绪/重试中）。
pub(crate) type SharedDiscovery = Arc<Mutex<Option<Discovery>>>;

/// 重试唤醒：生命周期线程清空发现时递增 epoch 并 shutdown 当前数据面 WebSocket，
/// 让阻塞在 15s 读超时上的 `ws_read_text` 立即返回，不等超时。
pub(crate) struct SharedWake {
    epoch: AtomicU64,
    stream: Mutex<Option<(u64, TcpStream)>>,
}

impl SharedWake {
    pub(crate) fn new() -> Self {
        Self {
            epoch: AtomicU64::new(0),
            stream: Mutex::new(None),
        }
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub(crate) fn abort(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut guard) = self.stream.lock() {
            if let Some((_, stream)) = guard.take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }

    /// 登记当前 WS 的连接句柄；若登记前 epoch 已变化（重试发生在连接过程中），立即中止并返回 false。
    fn register(&self, stream: &TcpStream, epoch: u64) -> bool {
        let Ok(clone) = stream.try_clone() else {
            return false;
        };
        let Ok(mut guard) = self.stream.lock() else {
            return false;
        };
        if self.epoch.load(Ordering::SeqCst) != epoch {
            let _ = clone.shutdown(Shutdown::Both);
            return false;
        }
        *guard = Some((epoch, clone));
        true
    }

    fn clear(&self, epoch: u64) {
        if let Ok(mut guard) = self.stream.lock() {
            if guard.as_ref().is_some_and(|(current, _)| *current == epoch) {
                *guard = None;
            }
        }
    }
}

#[derive(Clone, Debug)]
struct IsolationMarker {
    pid: u64,
}

fn valid_instance_name(instance: &str) -> bool {
    let len = instance.len();
    (1..=64).contains(&len)
        && instance != "."
        && instance != ".."
        && instance.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

fn normalize_path(path: &Path) -> String {
    let resolved = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let mut text = resolved.to_string_lossy().replace('/', "\\");
    while text.len() > 3 && text.ends_with('\\') {
        text.pop();
    }
    if cfg!(windows) { text.to_ascii_lowercase() } else { text }
}

fn same_path(left: &Path, right: &Path) -> bool {
    normalize_path(left) == normalize_path(right)
}

/// discovery 文件名的约定：`host-<pid>-<token8>.json`；返回 `(pid, token8)`。
fn parse_discovery_filename(name: &str) -> Option<(u64, String)> {
    let rest = name.strip_prefix("host-")?.strip_suffix(".json")?;
    let (pid_text, suffix) = rest.split_once('-')?;
    if suffix.is_empty() || suffix.len() > 8 || !suffix.chars().all(|ch| ch.is_ascii_alphanumeric()) {
        return None;
    }
    let pid = pid_text.parse::<u64>().ok()?;
    if pid == 0 {
        return None;
    }
    Some((pid, suffix.to_ascii_lowercase()))
}

fn discovery_token_suffix(token: &str) -> String {
    let cleaned: String = token
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase();
    if cleaned.is_empty() {
        "anon".to_string()
    } else {
        cleaned.chars().take(8).collect()
    }
}

fn strip_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

fn read_isolation_marker(home: &Path, expected_instance: &str) -> Result<IsolationMarker, String> {
    if !valid_instance_name(expected_instance) {
        return Err(format!(
            "SKYLIGHT_INSTANCE '{expected_instance}' 不是隔离 Host 接受的实例名（1..64 的 [A-Za-z0-9._-]，且不能是 . / ..）"
        ));
    }
    let marker_path = home.join(".host-isolated.json");
    let text = fs::read_to_string(&marker_path).map_err(|_| {
        format!(
            "隔离校验失败：{} 缺少隔离标记 .host-isolated.json（只接受 host-isolated.ps1 start 创建的隔离 Host）",
            home.display()
        )
    })?;
    let value = parse_json(strip_bom(&text)).map_err(|error| format!("隔离标记 JSON 无效: {error}"))?;
    let tool = value.get("tool").and_then(Json::as_str).unwrap_or("");
    if tool != "host-isolated.ps1" {
        return Err(format!("隔离标记 tool='{tool}' 不是 host-isolated.ps1"));
    }
    let instance = value.get("instance").and_then(Json::as_str).unwrap_or("").to_string();
    if instance != expected_instance {
        return Err(format!(
            "隔离标记实例 '{instance}' 与 SKYLIGHT_INSTANCE '{expected_instance}' 不一致"
        ));
    }
    let recorded_home = value.get("hostHome").and_then(Json::as_str).unwrap_or("");
    if recorded_home.trim().is_empty() {
        return Err("隔离标记缺少 hostHome，无法证明目录归属".to_string());
    }
    if !same_path(Path::new(recorded_home), home) {
        return Err(format!(
            "隔离标记 hostHome '{recorded_home}' 与 SKYLIGHT_HOME '{}' 不一致",
            home.display()
        ));
    }
    let host_entry = value.get("hostEntry").and_then(Json::as_str).unwrap_or("");
    if host_entry.trim().is_empty() {
        return Err("隔离标记缺少 hostEntry，无法证明入口归属".to_string());
    }
    let pid = nonneg_u64(value.get("pid")).ok_or_else(|| "隔离标记缺少 pid".to_string())?;
    if pid == 0 {
        return Err("隔离标记 pid 无效".to_string());
    }
    Ok(IsolationMarker { pid })
}

fn resolve_discovery_file(
    home: &Path,
    marker: &IsolationMarker,
    explicit: Option<&str>,
) -> Result<PathBuf, String> {
    let directory = home.join("skylight");
    let canonical_dir = fs::canonicalize(&directory)
        .map_err(|error| format!("读不到 {}: {error}", directory.display()))?;
    if let Some(path) = explicit.filter(|value| !value.trim().is_empty()) {
        let candidate = PathBuf::from(path);
        let canonical = fs::canonicalize(&candidate)
            .map_err(|error| format!("读 discovery 失败 {}: {error}", candidate.display()))?;
        if canonical.parent() != Some(canonical_dir.as_path()) {
            return Err(format!(
                "SKYLIGHT_DISCOVERY 必须是 SKYLIGHT_HOME/skylight 下的隔离发现文件：{}",
                candidate.display()
            ));
        }
        let name = canonical.file_name().and_then(|name| name.to_str()).unwrap_or("");
        let Some((pid, _)) = parse_discovery_filename(name) else {
            return Err(format!("discovery 文件名不符合 host-<pid>-<token8>.json：{name}"));
        };
        if pid != marker.pid {
            return Err(format!(
                "discovery pid {pid} 与隔离标记 pid {} 不一致",
                marker.pid
            ));
        }
        return Ok(canonical);
    }
    let mut found = Vec::new();
    for entry in fs::read_dir(&directory)
        .map_err(|error| format!("读不到 {}: {error}", directory.display()))?
    {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if let Some((pid, _)) = parse_discovery_filename(&name) {
            if pid == marker.pid {
                found.push(entry.path());
            }
        }
    }
    match found.len() {
        0 => Err(format!(
            "{} 里没有隔离标记 pid {} 的 host-<pid>-<token8>.json（Host 未启动或已被清理）",
            directory.display(),
            marker.pid
        )),
        1 => Ok(found.remove(0)),
        count => Err(format!(
            "{} 里隔离标记 pid {} 对应 {count} 份 discovery，拒绝按最新修改时间猜测",
            directory.display(),
            marker.pid
        )),
    }
}

fn read_discovery(path: &Path, home: &Path, marker: &IsolationMarker) -> Result<Discovery, String> {
    let text = fs::read_to_string(path).map_err(|error| format!("读 discovery 失败: {error}"))?;
    let value = parse_json(strip_bom(&text)).map_err(|error| format!("discovery JSON 无效: {error}"))?;
    let url = value.get("url").and_then(Json::as_str).unwrap_or("").to_string();
    let token = value.get("token").and_then(Json::as_str).unwrap_or("").to_string();
    if !url.starts_with("http://") || token.is_empty() {
        return Err("discovery 缺少 http url 或 token".to_string());
    }
    let pid = nonneg_u64(value.get("pid")).ok_or_else(|| "discovery 缺少 pid".to_string())?;
    if pid != marker.pid {
        return Err(format!(
            "discovery pid {pid} 与隔离标记 pid {} 不一致",
            marker.pid
        ));
    }
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("");
    let Some((_, suffix)) = parse_discovery_filename(name) else {
        return Err(format!("discovery 文件名不符合 host-<pid>-<token8>.json：{name}"));
    };
    if suffix != discovery_token_suffix(&token) {
        return Err(format!(
            "discovery 文件名 token 后缀 {suffix} 与 discovery.token 不一致"
        ));
    }
    let directory = fs::canonicalize(home.join("skylight"))
        .map_err(|error| format!("读不到隔离 discovery 目录: {error}"))?;
    let canonical = fs::canonicalize(path).map_err(|error| format!("读 discovery 失败: {error}"))?;
    if canonical.parent() != Some(directory.as_path()) {
        return Err("discovery 不在 SKYLIGHT_HOME/skylight 下".to_string());
    }
    let _ = split_url(&url)?;
    if value.get("protocol").and_then(Json::as_f64) != Some(PROTOCOL_VERSION as f64) {
        return Err(format!(
            "discovery 的 protocol 不匹配（要 {PROTOCOL_VERSION}）"
        ));
    }
    if value.get(DEV_SESSION_MODEL_FIELD).and_then(Json::as_f64) != Some(DEV_SESSION_MODEL_VERSION as f64) {
        return Err(format!(
            "discovery 的 devSessionModelVersion 不匹配（要 {DEV_SESSION_MODEL_VERSION}）"
        ));
    }
    Ok(Discovery { url, token, pid: pid.min(u32::MAX as u64) as u32 })
}

fn load_discovery(explicit: Option<&str>, home: &Path, instance: &str) -> Result<Discovery, String> {
    let marker = read_isolation_marker(home, instance)?;
    let path = resolve_discovery_file(home, &marker, explicit)?;
    read_discovery(&path, home, &marker)
}

// ────────────────────────────── HTTP ──────────────────────────────

pub(crate) fn split_url(url: &str) -> Result<(String, u16), String> {
    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| LOOPBACK_URL_HINT.to_string())?;
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let (host, port) = rest.rsplit_once(':').ok_or("Host URL 缺少端口")?;
    let port = port.parse::<u16>().map_err(|_| "Host 端口无效".to_string())?;
    if port == 0 {
        return Err("Host 端口无效".to_string());
    }
    let host = host.trim();
    let normalized = match host {
        "127.0.0.1" => "127.0.0.1",
        "[::1]" | "::1" => "::1",
        _ => return Err(format!("{LOOPBACK_URL_HINT}（实际：{url}）")),
    };
    Ok((normalized.to_string(), port))
}

fn host_authority(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn rpc(host: &str, port: u16, token: &str, action: &str, params: &str) -> Result<Json, String> {
    if !ALLOWED_RPC_ACTIONS.contains(&action) {
        return Err(format!("只读守卫：不允许的 Host 动作 {action}"));
    }
    let body = format!(
        "{{\"action\":\"{}\",\"params\":{},\"client\":{{\"kind\":\"shell\"}}}}",
        action, params
    );
    let (status, text) = if action=="ssh.open" {
        http_request_with(host,port,"POST","/rpc",Some(token),Some(&body),Duration::from_secs(90))?
    }else{
        http_request(host, port, "/rpc", Some(token), Some(&body))?
    };
    if status != 200 {
        return Err(format!("{action} HTTP {status}"));
    }
    let value = parse_json(&text).map_err(|error| format!("{action} JSON 无效: {error}"))?;
    if value.get("ok").and_then(Json::as_bool) != Some(true) {
        if action.starts_with("ssh.") {
            let code=value.get("error").and_then(|e|e.get("code")).and_then(Json::as_str).unwrap_or("ssh/unknown");
            return Err(crate::ssh::failure(code));
        }
        return Err(format!("{action} 失败: {}", text.chars().take(200).collect::<String>()));
    }
    Ok(value.get("value").cloned().unwrap_or(Json::Null))
}

fn http_request(host: &str, port: u16, path: &str, token: Option<&str>, body: Option<&str>) -> Result<(u16, String), String> {
    http_request_with(host, port, "POST", path, token, body, Duration::from_secs(10))
}

// ────────────────────────────── B6：信封 RPC / 只读观测轮询 ──────────────────────────────

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as f64)
        .unwrap_or(0.0)
}

/// B6：`/rpc` 通用信封调用（只允许白名单动作，固定 `client.kind = "shell"`）。
/// 与 `rpc` 的差异：保留 Host 的 `{ok:false,error:{code,message}}` 结构化错误，
/// 供历史/归档查看器如实显示 `session/log-not-found`、`ssh/archive-not-found` 等错误码。
fn rpc_envelope(
    host: &str,
    port: u16,
    token: &str,
    action: &str,
    params: &str,
    timeout: Duration,
) -> Result<Json, RpcFailure> {
    if !ALLOWED_RPC_ACTIONS.contains(&action) {
        return Err(RpcFailure {
            code: "guard/forbidden".to_string(),
            message: format!("只读守卫：不允许的 Host 动作 {action}"),
            reason: String::new(),
            status: None,
            transport: false,
        });
    }
    let body = format!(
        "{{\"action\":\"{}\",\"params\":{},\"client\":{{\"kind\":\"shell\"}}}}",
        action, params
    );
    let (status, text) = http_request_with(host, port, "POST", "/rpc", Some(token), Some(&body), timeout)
        .map_err(|error| RpcFailure {
            code: "host/transport".to_string(),
            message: error,
            reason: String::new(),
            status: None,
            transport: true,
        })?;
    match parse_json(&text) {
        Ok(value) => {
            if status == 200 && value.get("ok").and_then(Json::as_bool) == Some(true) {
                return Ok(value.get("value").cloned().unwrap_or(Json::Null));
            }
            if let Some(error) = value.get("error") {
                let code = error
                    .get("code")
                    .and_then(Json::as_str)
                    .unwrap_or("host/error")
                    .to_string();
                let message = error
                    .get("message")
                    .and_then(Json::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| text.chars().take(200).collect());
                let reason = error
                    .get("details")
                    .and_then(|details| details.get("reason"))
                    .and_then(Json::as_str)
                    .unwrap_or("")
                    .to_string();
                return Err(RpcFailure {
                    code,
                    message,
                    reason,
                    status: Some(status),
                    transport: false,
                });
            }
            Err(RpcFailure {
                code: if status == 200 { "host/error".to_string() } else { format!("http/{status}") },
                message: text.chars().take(200).collect(),
                reason: String::new(),
                status: Some(status),
                transport: false,
            })
        }
        Err(_) => Err(RpcFailure {
            code: if status == 200 { "host/invalid-json".to_string() } else { format!("http/{status}") },
            message: text.chars().take(200).collect(),
            reason: String::new(),
            status: Some(status),
            transport: false,
        }),
    }
}

/// PR-B / item 243：`shell.debug.takeover` 参数（sessionId+generation 绑定 + 每次动作唯一 requestId + 可选扩展字段）。
fn debug_takeover_params_with_options(
    op: &str,
    project_key: &str,
    session_id: &str,
    generation: u64,
    request_id: u64,
    options: &crate::debug_takeover::DebugTakeoverOptions,
) -> String {
    let mut parts = vec![
        format!("\"projectKey\":\"{}\"", json_escape(project_key)),
        format!("\"op\":\"{}\"", json_escape(op)),
        format!("\"sessionId\":\"{}\"", json_escape(session_id)),
        format!("\"generation\":{generation}"),
        format!("\"requestId\":\"window-takeover-{request_id}-{op}-{generation}\""),
    ];
    if let Some(handoff_id) = options.handoff_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"handoffId\":\"{}\"", json_escape(handoff_id)));
    }
    if let Some(point) = options.measurement_point.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"measurementPoint\":\"{}\"", json_escape(point)));
    }
    if let Some(intent) = options.measurement_intent.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"measurementIntent\":\"{}\"", json_escape(intent)));
    }
    if let Some(address) = options.address.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("\"address\":\"{}\"", json_escape(address)));
    }
    if let Some(length) = options.length {
        parts.push(format!("\"length\":{length}"));
    }
    if let Some(wait_timeout_ms) = options.wait_timeout_ms {
        parts.push(format!("\"waitTimeoutMs\":{wait_timeout_ms}"));
    }
    format!("{{{}}}", parts.join(","))
}

/// PR-B：`shell.debug.takeover` 基础参数（无扩展字段）。
#[cfg_attr(not(test), allow(dead_code))]
fn debug_takeover_params(
    op: &str,
    project_key: &str,
    session_id: &str,
    generation: u64,
    request_id: u64,
) -> String {
    debug_takeover_params_with_options(
        op,
        project_key,
        session_id,
        generation,
        request_id,
        &crate::debug_takeover::DebugTakeoverOptions::default(),
    )
}

fn b6_project_params(project_key: &Option<String>) -> String {
    match project_key.as_deref().filter(|project| !project.is_empty()) {
        Some(project) => format!("{{\"projectKey\":\"{}\"}}", json_escape(project)),
        None => "{}".to_string(),
    }
}

fn b6_read_params(
    session_id: &str,
    directory_name: Option<&str>,
    offset_bytes: Option<u64>,
    max_bytes: Option<u64>,
    project_key: &Option<String>,
) -> String {
    let mut parts = vec![format!("\"devSessionId\":\"{}\"", json_escape(session_id))];
    if let Some(directory) = directory_name {
        parts.push(format!("\"directoryName\":\"{}\"", json_escape(directory)));
    }
    if let Some(offset) = offset_bytes {
        parts.push(format!("\"offsetBytes\":{offset}"));
    }
    if let Some(max_bytes) = max_bytes {
        parts.push(format!("\"maxBytes\":{max_bytes}"));
    }
    // Host `logs.read` 的 `P_LOGS_READ` 表未列 projectKey，但处理器用 `projectKeyOf(ctx)`
    // 从 `ctx.params.projectKey` 解析根作用域的项目；Host 不拒绝未知参数，这里如实附带。
    if let Some(project) = project_key.as_deref().filter(|project| !project.is_empty()) {
        parts.push(format!("\"projectKey\":\"{}\"", json_escape(project)));
    }
    format!("{{{}}}", parts.join(","))
}

fn b6_prune_params(
    project_key: &Option<String>,
    days: Option<u64>,
    max_bytes: Option<u64>,
    dry_run: bool,
) -> String {
    let mut parts = Vec::new();
    if let Some(project) = project_key.as_deref().filter(|project| !project.is_empty()) {
        parts.push(format!("\"projectKey\":\"{}\"", json_escape(project)));
    }
    if let Some(days) = days {
        parts.push(format!("\"days\":{days}"));
    }
    if let Some(max_bytes) = max_bytes {
        parts.push(format!("\"maxBytes\":{max_bytes}"));
    }
    parts.push(format!("\"dryRun\":{dry_run}"));
    format!("{{{}}}", parts.join(","))
}

fn b6_rpc(ep: &Endpoint, request: &B6Request) -> B6Outcome {
    let timeout = Duration::from_secs(20);
    let (host, port, token) = (&ep.host, ep.port, &ep.token);
    let result = match &request.op {
        B6Op::LogsSessions { project_key } => {
            let params = b6_project_params(project_key);
            rpc_envelope(host, port, token, "logs.sessions", &params, timeout)
        }
        B6Op::LogsSettings => rpc_envelope(host, port, token, "logs.settings", "{}", timeout),
        B6Op::LogsRead { session_id, directory_name, offset_bytes, max_bytes, project_key } => {
            let params = b6_read_params(
                session_id,
                directory_name.as_deref(),
                *offset_bytes,
                *max_bytes,
                project_key,
            );
            rpc_envelope(host, port, token, "logs.read", &params, timeout)
        }
        B6Op::LogsPrune { project_key, days, max_bytes, dry_run } => {
            let params = b6_prune_params(project_key, *days, *max_bytes, *dry_run);
            rpc_envelope(host, port, token, "logs.prune", &params, timeout)
        }
        B6Op::SshArchiveGet { session_id } => {
            let params = format!("{{\"devSessionId\":\"{}\"}}", json_escape(session_id));
            rpc_envelope(host, port, token, "ssh.archive.get", &params, timeout)
        }
        B6Op::SshArchiveNow { session_id } => {
            let params = format!("{{\"devSessionId\":\"{}\"}}", json_escape(session_id));
            rpc_envelope(host, port, token, "ssh.archive.now", &params, timeout)
        }
    };
    match result {
        Ok(value) => B6Outcome::Value(value),
        Err(failure) => B6Outcome::Failure(failure),
    }
}

/// 只读观测轮询的前置谓词：endpoint 已建立且 Host 已确认（未确认窗口不发任何设备 RPC）。
fn device_poll_allowed(endpoint_present: bool, confirmed: bool) -> bool {
    endpoint_present && confirmed
}

/// B6：每拍 `devices.list` 一次，再对当前会话匹配到的设备各 `devices.state` 一次。
/// 没有任何匹配设备时不会多发请求；全程只读，不触发调试会话/进程/硬件动作。
/// 未确认（Host 启动/重试窗口）时延后到已确认后再发。
fn device_poll_loop(
    endpoint: SharedEndpoint,
    shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
    confirmed: Arc<AtomicBool>,
    tx: EventSink,
) {
    let mut last_error = String::new();
    loop {
        let current = endpoint.lock().ok().and_then(|guard| guard.clone());
        let Some(ep) = current else {
            thread::sleep(Duration::from_millis(250));
            continue;
        };
        if !device_poll_allowed(true, confirmed.load(Ordering::SeqCst)) {
            thread::sleep(Duration::from_millis(250));
            continue;
        }
        let sessions = shared_sessions.lock().map(|guard| guard.clone()).unwrap_or_default();
        let at = now_ms();
        match rpc_envelope(&ep.host, ep.port, &ep.token, "devices.list", "{}", Duration::from_secs(10)) {
            Ok(value) => {
                last_error.clear();
                let list = crate::observe::parse_device_list(&value);
                let mut wanted: Vec<String> = Vec::new();
                for session in sessions
                    .iter()
                    .filter(|session| session.session_type == "serial" || session.is_debug())
                {
                    if let Some(device) = crate::observe::device_for_session(&list, session) {
                        if !wanted.contains(&device.device_id) {
                            wanted.push(device.device_id.clone());
                        }
                    }
                }
                send_main(&tx, HostEvent::DeviceList { json: value, at });
                for device_id in wanted {
                    let params = format!("{{\"deviceId\":\"{}\"}}", json_escape(&device_id));
                    let state_at = now_ms();
                    match rpc_envelope(&ep.host, ep.port, &ep.token, "devices.state", &params, Duration::from_secs(10)) {
                        Ok(json) => send_main(&tx, HostEvent::DeviceState { device_id, json, at: state_at }),
                        Err(failure) => {
                            let message = if failure.message.is_empty() {
                                failure.code.clone()
                            } else {
                                format!("{}（{}）", failure.message, failure.code)
                            };
                            send_main(&tx, HostEvent::DeviceStateError { device_id, message, at: state_at });
                        }
                    }
                }
                    }
            Err(failure) => {
                let message = if failure.message.is_empty() {
                    failure.code.clone()
                } else {
                    format!("{}（{}）", failure.message, failure.code)
                };
                if message != last_error {
                    last_error = message.clone();
                    send_main(&tx, HostEvent::DevicePollError { message, at });
                            }
            }
        }
        thread::sleep(Duration::from_millis(DEVICE_POLL_MS));
    }
}

/// B1 生命周期层复用：/health 用 GET 且要 1.5s 超时；/rpc 的关闭动作用 POST。
/// 只暴露底层请求原语，动作白名单仍由 `rpc()` 与生命周期模块各自把关。
#[allow(clippy::too_many_arguments)]
pub(crate) fn http_request_with(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    use std::net::ToSocketAddrs;
    let addr = (host, port)
        .to_socket_addrs()
        .map_err(|error| format!("解析 Host 地址失败: {error}"))?
        .next()
        .ok_or_else(|| "无法解析 Host 地址".to_string())?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|error| format!("连接 Host 失败: {error}"))?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| error.to_string())?;
    let body = body.unwrap_or("");
    let authority = host_authority(host, port);
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
        body.len()
    );
    if let Some(token) = token {
        request.push_str(&format!("x-skylight-token: {token}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream.write_all(request.as_bytes()).map_err(|error| error.to_string())?;
    let mut buffer = Vec::new();
    stream.read_to_end(&mut buffer).map_err(|error| error.to_string())?;
    parse_http_response(&buffer)
}

fn parse_http_response(buffer: &[u8]) -> Result<(u16, String), String> {
    let split = find_bytes(buffer, b"\r\n\r\n").ok_or("HTTP 响应缺少头结束")?;
    let head = String::from_utf8_lossy(&buffer[..split]);
    let mut lines = head.lines();
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .ok_or("HTTP 状态行无效")?;
    let mut chunked = false;
    for line in lines {
        if let Some((key, value)) = line.split_once(':') {
            if key.eq_ignore_ascii_case("transfer-encoding") && value.to_ascii_lowercase().contains("chunked") {
                chunked = true;
            }
        }
    }
    let body = &buffer[split + 4..];
    let bytes = if chunked { decode_chunked(body)? } else { body.to_vec() };
    Ok((status, String::from_utf8_lossy(&bytes).to_string()))
}

fn decode_chunked(mut body: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = find_bytes(body, b"\r\n").ok_or("chunked 缺少长度行")?;
        let line = String::from_utf8_lossy(&body[..line_end]);
        let size = usize::from_str_radix(line.split(';').next().unwrap_or("").trim(), 16)
            .map_err(|_| "chunked 长度无效".to_string())?;
        body = &body[line_end + 2..];
        if size == 0 {
            break;
        }
        if body.len() < size + 2 {
            return Err("chunked 数据不完整".to_string());
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size + 2..];
    }
    Ok(out)
}

fn find_bytes(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

// ────────────────────────────── WebSocket ──────────────────────────────

fn ws_connect(host: &str, port: u16, path: &str) -> Result<TcpStream, String> {
    let mut stream = TcpStream::connect((host, port)).map_err(|error| format!("连接 Host 失败: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
        .map_err(|error| error.to_string())?;
    let key = websocket_key();
    let authority = host_authority(host, port);
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {authority}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
    );
    stream.write_all(request.as_bytes()).map_err(|error| error.to_string())?;
    let mut head = Vec::new();
    let mut byte = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        let read = stream.read(&mut byte).map_err(|error| error.to_string())?;
        if read == 0 {
            return Err("WebSocket 握手被关闭".to_string());
        }
        head.push(byte[0]);
        if head.len() > 16 * 1024 {
            return Err("WebSocket 握手头过大".to_string());
        }
    }
    let text = String::from_utf8_lossy(&head);
    if !text.starts_with("HTTP/1.1 101") {
        return Err(format!("WebSocket 握手失败: {}", text.lines().next().unwrap_or("")));
    }
    Ok(stream)
}

fn ws_read_text(stream: &mut TcpStream) -> Result<Option<String>, String> {
    Ok(ws_read_frame(stream)?.map(|(_,bytes)|String::from_utf8_lossy(&bytes).into_owned()))
}
fn ws_read_frame(stream: &mut TcpStream) -> Result<Option<(u8,Vec<u8>)>, String> {
    loop {
        let mut header = [0u8; 2];
        stream.read_exact(&mut header).map_err(|error| error.to_string())?;
        let opcode = header[0] & 0x0f;
        let masked = header[1] & 0x80 != 0;
        let mut length = (header[1] & 0x7f) as usize;
        if length == 126 {
            let mut ext = [0u8; 2];
            stream.read_exact(&mut ext).map_err(|error| error.to_string())?;
            length = u16::from_be_bytes(ext) as usize;
        } else if length == 127 {
            let mut ext = [0u8; 8];
            stream.read_exact(&mut ext).map_err(|error| error.to_string())?;
            length = u64::from_be_bytes(ext) as usize;
        }
        if length > 16 * 1024 * 1024 {
            return Err("WebSocket 帧过大".to_string());
        }
        let mut mask = [0u8; 4];
        if masked {
            stream.read_exact(&mut mask).map_err(|error| error.to_string())?;
        }
        let mut payload = vec![0u8; length];
        stream.read_exact(&mut payload).map_err(|error| error.to_string())?;
        if masked {
            for (index, byte) in payload.iter_mut().enumerate() {
                *byte ^= mask[index % 4];
            }
        }
        match opcode {
            0x1 | 0x2 => return Ok(Some((opcode,payload))),
            0x8 => return Ok(None),
            0x9 => {
                let pong = masked_frame(0xA, &payload);
                stream.write_all(&pong).map_err(|error| error.to_string())?;
            }
            _ => {}
        }
    }
}

fn masked_frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(payload.len() + 10);
    frame.push(0x80 | opcode);
    if payload.len() < 126 {
        frame.push(0x80 | payload.len() as u8);
    } else if payload.len() <= u16::MAX as usize {
        frame.push(0x80 | 126);
        frame.extend_from_slice(&(payload.len() as u16).to_be_bytes());
    } else {
        frame.push(0x80 | 127);
        frame.extend_from_slice(&(payload.len() as u64).to_be_bytes());
    }
    let mask = [0x21u8, 0x43, 0x65, 0x87];
    frame.extend_from_slice(&mask);
    for (index, byte) in payload.iter().enumerate() {
        frame.push(byte ^ mask[index % 4]);
    }
    frame
}

fn websocket_key() -> String {
    let nanos = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0x9E3779B97F4A7C15);
    let mut bytes = [0u8; 16];
    let mut state = nanos ^ (std::process::id() as u64).wrapping_mul(0x9E3779B97F4A7C15);
    for byte in &mut bytes {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        *byte = state as u8;
    }
    base64(&bytes)
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let value = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((value >> 18) & 63) as usize] as char);
        out.push(TABLE[((value >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { TABLE[((value >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { TABLE[(value & 63) as usize] as char } else { '=' });
    }
    out
}

fn percent(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn strip_ansi(text: &str) -> String {
    // 与归档渲染 `log_model::ansi_segments` 共用同一控制序列语义（SGR/OSC BEL/ST/控制符）。
    crate::log_model::strip_terminal_sequences(text)
}

// ────────────────────────────── JSON ──────────────────────────────

#[derive(Clone, Debug)]
pub(crate) enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    pub(crate) fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(name, _)| name == key).map(|(_, value)| value),
            _ => None,
        }
    }
    pub(crate) fn as_str(&self) -> Option<&str> {
        match self {
            Json::String(value) => Some(value),
            _ => None,
        }
    }
    pub(crate) fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Number(value) => Some(*value),
            _ => None,
        }
    }
    pub(crate) fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(value) => Some(*value),
            _ => None,
        }
    }
    pub(crate) fn as_array(&self) -> Option<&[Json]> {
        match self {
            Json::Array(values) => Some(values),
            _ => None,
        }
    }
}

pub(crate) const JSON_MAX_DEPTH: usize = 128;

/// 严格 JSON 解析：拒绝重复对象键（解码后比较）、非规范数字与超深嵌套，
/// 与 `host/bench-registry.js::parseJsonStrict` 的重复键拒绝语义一致（不留首项掩盖重复键）。
pub(crate) fn parse_json(text: &str) -> Result<Json, String> {
    parse_json_with(text, false)
}

/// 面向 bench 文本输入的更严格 JSON 解析：在重复键/数字/深度之外再拒绝未转义控制字符。
pub(crate) fn parse_json_strict(text: &str) -> Result<Json, String> {
    parse_json_with(text, true)
}

fn parse_json_with(text: &str, reject_raw_controls: bool) -> Result<Json, String> {
    let mut parser = Parser { bytes: text.as_bytes(), at: 0, reject_raw_controls };
    let value = parser.value(0)?;
    parser.ws();
    if parser.at != parser.bytes.len() {
        return Err("JSON 尾部有多余字符".to_string());
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    at: usize,
    reject_raw_controls: bool,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.at < self.bytes.len()
            && matches!(self.bytes[self.at], b' ' | b'\t' | b'\n' | b'\r')
        {
            self.at += 1;
        }
    }
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }
    fn value(&mut self, depth: usize) -> Result<Json, String> {
        if depth > JSON_MAX_DEPTH {
            return Err("JSON 嵌套超过最大深度".to_string());
        }
        self.ws();
        match self.peek() {
            Some(b'n') => { self.expect(b"null")?; Ok(Json::Null) }
            Some(b't') => { self.expect(b"true")?; Ok(Json::Bool(true)) }
            Some(b'f') => { self.expect(b"false")?; Ok(Json::Bool(false)) }
            Some(b'"') => Ok(Json::String(self.string()?)),
            Some(b'[') => {
                self.at += 1;
                let mut values = Vec::new();
                self.ws();
                if self.peek() == Some(b']') { self.at += 1; return Ok(Json::Array(values)); }
                loop {
                    values.push(self.value(depth + 1)?);
                    self.ws();
                    match self.peek() {
                        Some(b',') => self.at += 1,
                        Some(b']') => { self.at += 1; break; }
                        _ => return Err("JSON 数组缺少逗号/括号".to_string()),
                    }
                }
                Ok(Json::Array(values))
            }
            Some(b'{') => {
                self.at += 1;
                let mut entries = Vec::new();
                let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
                self.ws();
                if self.peek() == Some(b'}') { self.at += 1; return Ok(Json::Object(entries)); }
                loop {
                    self.ws();
                    let key = self.string()?;
                    if !seen.insert(key.clone()) {
                        return Err(format!("JSON 对象包含重复键: {key}"));
                    }
                    self.ws();
                    if self.peek() != Some(b':') { return Err("JSON 对象缺少冒号".to_string()); }
                    self.at += 1;
                    entries.push((key, self.value(depth + 1)?));
                    self.ws();
                    match self.peek() {
                        Some(b',') => self.at += 1,
                        Some(b'}') => { self.at += 1; break; }
                        _ => return Err("JSON 对象缺少逗号/括号".to_string()),
                    }
                }
                Ok(Json::Object(entries))
            }
            Some(b'-') | Some(b'0'..=b'9') => self.number(),
            _ => Err("JSON 值无效".to_string()),
        }
    }
    fn expect(&mut self, literal: &[u8]) -> Result<(), String> {
        if self.bytes.get(self.at..self.at + literal.len()) == Some(literal) {
            self.at += literal.len();
            Ok(())
        } else {
            Err("JSON 字面量无效".to_string())
        }
    }
    fn hex4(&mut self) -> Result<u16, String> {
        let mut unit = 0u16;
        for _ in 0..4 {
            let digit = self
                .peek()
                .and_then(|b| (b as char).to_digit(16))
                .ok_or("JSON \\u 无效")?;
            self.at += 1;
            unit = unit * 16 + digit as u16;
        }
        Ok(unit)
    }
    fn string(&mut self) -> Result<String, String> {
        if self.peek() != Some(b'"') { return Err("JSON 字符串缺少引号".to_string()); }
        self.at += 1;
        let mut out: Vec<u8> = Vec::new();
        while let Some(byte) = self.peek() {
            self.at += 1;
            match byte {
                b'"' => return Ok(String::from_utf8_lossy(&out).to_string()),
                b'\\' => {
                    let escape = self.peek().ok_or("JSON 转义不完整")?;
                    self.at += 1;
                    match escape {
                        b'"' => out.push(b'"'),
                        b'\\' => out.push(b'\\'),
                        b'/' => out.push(b'/'),
                        b'b' => out.push(8),
                        b'f' => out.push(12),
                        b'n' => out.push(b'\n'),
                        b'r' => out.push(b'\r'),
                        b't' => out.push(b'\t'),
                        b'u' => {
                            let unit = self.hex4()?;
                            let code = if (0xD800..=0xDBFF).contains(&unit) {
                                // UTF-16 高代理：必须紧跟 \u 低代理，组合成 U+10000..U+10FFFF。
                                if self.peek() != Some(b'\\') {
                                    return Err("JSON 非法代理对：高代理后缺少低代理".to_string());
                                }
                                self.at += 1;
                                if self.peek() != Some(b'u') {
                                    return Err("JSON 非法代理对：高代理后缺少 \\u 低代理".to_string());
                                }
                                self.at += 1;
                                let low = self.hex4()?;
                                if !(0xDC00..=0xDFFF).contains(&low) {
                                    return Err("JSON 非法代理对：低代理超出范围".to_string());
                                }
                                0x10000
                                    + (((unit as u32 - 0xD800) << 10) | (low as u32 - 0xDC00))
                            } else if (0xDC00..=0xDFFF).contains(&unit) {
                                return Err("JSON 非法代理：孤立低代理".to_string());
                            } else {
                                unit as u32
                            };
                            let Some(ch) = char::from_u32(code) else {
                                return Err("JSON \\u 码点无效".to_string());
                            };
                            let mut buf = [0u8; 4];
                            out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                        }
                        _ => return Err("JSON 转义无效".to_string()),
                    }
                }
                _ => {
                    if self.reject_raw_controls && byte < 0x20 {
                        return Err("JSON 字符串包含未转义控制字符".to_string());
                    }
                    out.push(byte);
                }
            }
        }
        Err("JSON 字符串未结束".to_string())
    }
    fn number(&mut self) -> Result<Json, String> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        match self.peek() {
            Some(b'0') => {
                self.at += 1;
                if matches!(self.peek(), Some(b'0'..=b'9')) {
                    return Err("JSON 数字无效".to_string());
                }
            }
            Some(b'1'..=b'9') => {
                while matches!(self.peek(), Some(b'0'..=b'9')) {
                    self.at += 1;
                }
            }
            _ => return Err("JSON 数字无效".to_string()),
        }
        if self.peek() == Some(b'.') {
            self.at += 1;
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err("JSON 数字无效".to_string());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.at += 1;
            }
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            if !matches!(self.peek(), Some(b'0'..=b'9')) {
                return Err("JSON 数字无效".to_string());
            }
            while matches!(self.peek(), Some(b'0'..=b'9')) {
                self.at += 1;
            }
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.at]).map_err(|_| "JSON 数字无效".to_string())?;
        let value = slice.parse::<f64>().map_err(|_| "JSON 数字无效".to_string())?;
        if !value.is_finite() {
            return Err("JSON 数字超出范围".to_string());
        }
        Ok(Json::Number(value))
    }
}

// ────────────────────────────── 只读守卫测试（第五批） ──────────────────────────────

#[cfg(test)]
mod readonly_guard {
    use super::ALLOWED_RPC_ACTIONS;

    /// B5/B6：会话、串口（含烧录）、SSH 动作、壳专用设备只读观测与历史/归档的精确集合。
    /// 未授权 SSH 动作、`host.shutdown`/`host.restart` 与所有调试工具动作仍禁止；
    /// 改动这里必须重新评审。
    const EXPECTED_RPC_ACTIONS: &[&str] = &[
        "host.status",
        "sessions.list",
        "sessions.get",
        "sessions.activate",
        "sessions.rename",
        "sessions.close",
        "sessions.retry",
        "serial.open", "serial.write", "serial.configure",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "shell.ssh.guard", "shell.ssh.profiles",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "shell.ports",
        "projects.list", "projects.create", "projects.rename",
        "sessions.persistent.rounds", "sessions.persistent.timeline",
        "shell.debug.takeover",
    ];
    /// host_source.rs 里静态出现的 rpc / rpc_envelope 调用点（sessions.get 由 Host 提供，当前 UI 未直接调用）。
    const EXPECTED_CALL_SITES: &[&str] = &[
        "host.status",
        "sessions.list",
        "sessions.activate",
        "sessions.rename",
        "sessions.close",
        "sessions.retry",
        "serial.open", "serial.write", "serial.configure",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "shell.ssh.guard", "shell.ssh.profiles",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "shell.ports",
        "projects.list", "projects.create", "projects.rename",
        "sessions.persistent.rounds", "sessions.persistent.timeline",
        "shell.debug.takeover",
    ];

    /// 写动作/写端点禁用词：在生产代码任何位置出现都算越界（注释里也别写全名）。
    /// B6 起调试五工具只允许 Agent 经 `/mcp` 发起：窗口侧生产代码不得出现任何 `debug.*` 动作名。
    const FORBIDDEN_TOKENS: &[&str] = &[
        "serial.close",
        "serial.reset",
        "serial.setsignals",
        "sessions.open",
        "host.shutdown",
        "host.restart",
        "ssh.guard.set",
        "ssh.close",
        "debug.session",
        "debug.inspect",
        "debug.control",
        "debug.trace",
        "debug.experiment",
    ];

    /// 守卫只扫生产代码：`#[cfg(test)]` 之前的全文（守卫自己的字面量不参与）。
    fn production_source() -> &'static str {
        let source = include_str!("host_source.rs");
        match source.find("#[cfg(test)]") {
            Some(at) => &source[..at],
            None => source,
        }
    }

    fn find_from(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
        haystack.get(from..)?.windows(needle.len()).position(|window| window == needle).map(|at| at + from)
    }

    /// 从 `(` 开始找配对的 `)`；跳过字符串字面量里的括号（RPC 参数里可能有 JSON）。
    fn matching_paren(bytes: &[u8], open: usize) -> Option<usize> {
        let mut depth = 0usize;
        let mut index = open;
        let mut in_string = false;
        while index < bytes.len() {
            let byte = bytes[index];
            if in_string {
                if byte == b'\\' {
                    index += 2;
                    continue;
                }
                if byte == b'"' {
                    in_string = false;
                }
            } else {
                match byte {
                    b'"' => in_string = true,
                    b'(' => depth += 1,
                    b')' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(index);
                        }
                    }
                    _ => {}
                }
            }
            index += 1;
        }
        None
    }

    /// 按顶层逗号切参数；字符串里的逗号与嵌套括号不切。
    fn split_top_level(text: &str) -> Vec<&str> {
        let bytes = text.as_bytes();
        let mut parts = Vec::new();
        let mut start = 0usize;
        let mut depth = 0i32;
        let mut in_string = false;
        let mut index = 0usize;
        while index < bytes.len() {
            let byte = bytes[index];
            if in_string {
                if byte == b'\\' {
                    index += 2;
                    continue;
                }
                if byte == b'"' {
                    in_string = false;
                }
            } else {
                match byte {
                    b'"' => in_string = true,
                    b'(' | b'[' | b'{' => depth += 1,
                    b')' | b']' | b'}' => depth -= 1,
                    b',' if depth == 0 => {
                        parts.push(&text[start..index]);
                        start = index + 1;
                    }
                    _ => {}
                }
            }
            index += 1;
        }
        parts.push(&text[start..]);
        parts
    }

    fn string_literals(text: &str) -> Vec<String> {
        let bytes = text.as_bytes();
        let mut out = Vec::new();
        let mut index = 0usize;
        while index < bytes.len() {
            if bytes[index] == b'"' {
                index += 1;
                let mut value = String::new();
                while index < bytes.len() && bytes[index] != b'"' {
                    if bytes[index] == b'\\' {
                        index += 1;
                        if index >= bytes.len() {
                            break;
                        }
                    }
                    value.push(bytes[index] as char);
                    index += 1;
                }
                out.push(value);
            }
            index += 1;
        }
        out
    }

    /// 所有 `rpc(...)` 调用的第 4 个参数（动作名）。动态表达式记为 `<dynamic:…>`，测试按红处理。
    fn rpc_call_actions(source: &str) -> Vec<String> {
        call_actions(source, "rpc(", 3, 4)
    }

    /// 所有 `rpc_envelope(...)` 调用的第 4 个参数（动作名）。
    fn envelope_call_actions(source: &str) -> Vec<String> {
        call_actions(source, "rpc_envelope(", 12, 13)
    }

    fn call_actions(source: &str, needle: &str, name_len: usize, args_start: usize) -> Vec<String> {
        let bytes = source.as_bytes();
        let mut actions = Vec::new();
        let mut from = 0usize;
        while let Some(found) = find_from(bytes, needle.as_bytes(), from) {
            from = found + needle.len();
            // 注释里的 `rpc()` 不是调用（文档会提到它）。
            let line_start = source[..found].rfind('\n').map_or(0, |at| at + 1);
            if source[line_start..found].contains("//") {
                continue;
            }
            let before = source[..found].trim_end();
            if before.ends_with("fn") {
                continue; // 函数定义，不是调用
            }
            if before.chars().last().is_some_and(|ch| ch.is_alphanumeric() || ch == '_')
                && found > 0
                && {
                    let prev = bytes[found - 1] as char;
                    prev.is_alphanumeric() || prev == '_'
                }
            {
                continue; // 更长标识符（如 myrpc()）；`match rpc(...)` 这种前面有空白的仍算调用
            }
            let open = found + name_len;
            let Some(close) = matching_paren(bytes, open) else { continue };
            let args = split_top_level(&source[found + args_start..close]);
            match args.get(3) {
                Some(action) => {
                    let literals = string_literals(action);
                    if literals.len() == 1 {
                        actions.push(literals[0].clone());
                    } else {
                        actions.push(format!("<dynamic:{}>", action.trim()));
                    }
                }
                None => actions.push("<missing-action>".to_string()),
            }
        }
        actions
    }

    #[test]
    fn whitelist_is_exactly_b6_actions() {
        assert_eq!(ALLOWED_RPC_ACTIONS, EXPECTED_RPC_ACTIONS, "动作白名单被改动：新增动作必须重新评审");
        assert!(
            ALLOWED_RPC_ACTIONS.iter().all(|action| !action.starts_with("debug.")),
            "窗口侧白名单不得出现任何调试工具动作"
        );
    }

    #[test]
    fn rpc_call_sites_stay_in_b6_whitelist() {
        let mut actions = rpc_call_actions(production_source());
        actions.extend(envelope_call_actions(production_source()));
        actions.sort();
        actions.dedup();
        let mut expected: Vec<String> = EXPECTED_CALL_SITES.iter().map(|action| action.to_string()).collect();
        expected.sort();
        assert_eq!(actions, expected, "host_source.rs 的 rpc/rpc_envelope 调用出现白名单之外/无法静态判定的动作");
    }

    #[test]
    fn production_source_has_no_unapproved_write_tokens() {
        let source = production_source().to_ascii_lowercase();
        for token in FORBIDDEN_TOKENS {
            assert!(!source.contains(*token), "只读守卫：生产代码出现写动作 {token}");
        }
    }

    #[test]
    fn rpc_rejects_forbidden_serial_reset_before_network() {
        // 端口取一个刚释放的本地端口：守卫若失效，错误会是“连接 Host 失败”，断言随即变红。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        let error = super::rpc("127.0.0.1", port, "token", "serial.reset", "{}").unwrap_err();
        assert!(error.contains("只读守卫"), "写动作必须在发起连接前被拒绝，实际：{error}");
    }

    /// R5 §5 现场验证：对真实运行中的 Host 调 `shell.ports`，再用 Rune 的生产解析路径
    /// `parse_ports` 读回。默认忽略；验证时传 `R5_HOST_URL`/`R5_HOST_TOKEN` 后跑
    /// `cargo test -- --ignored live_ports_list`。
    #[test]
    #[ignore = "live Host: set R5_HOST_URL and R5_HOST_TOKEN"]
    fn live_ports_list_uses_production_parse_path() {
        let url = std::env::var("R5_HOST_URL").expect("R5_HOST_URL");
        let token = std::env::var("R5_HOST_TOKEN").expect("R5_HOST_TOKEN");
        let rest = url.strip_prefix("http://").expect("http url");
        let (host, port) = rest.rsplit_once(':').expect("host:port");
        let value = super::rpc_envelope(
            host,
            port.parse().expect("port"),
            &token,
            "shell.ports",
            "{}",
            std::time::Duration::from_secs(10),
        )
        .expect("shell.ports");
        let ports = super::parse_ports(&value);
        println!(
            "R5_PORTS={:?}",
            ports
                .iter()
                .map(|port| (port.path.clone(), port.name.clone(), port.in_use))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn project_parsing_and_create_params_are_escaped() {
        let value = super::parse_json(
            r#"{"projects":[{"key":"embedded-a","name":"嵌入式 A","folders":["C:\\Work\\EmbA"]},{"key":"legacy"}]}"#,
        )
        .unwrap();
        let projects = super::parse_projects(&value);
        assert_eq!(projects.len(), 2);
        assert_eq!(projects[0].key, "embedded-a");
        assert_eq!(projects[0].name, "嵌入式 A");
        assert_eq!(projects[0].folders, vec!["C:\\Work\\EmbA"]);
        assert_eq!(projects[1].name, "legacy");
        assert!(projects[1].folders.is_empty());
        let created = super::parse_json(
            r#"{"project":{"key":"project","name":"项目","folders":["C:\\Work\\\"A"]}}"#,
        )
        .unwrap();
        let parsed = super::parse_project(&created).unwrap();
        assert_eq!(parsed.name, "项目");
        assert_eq!(parsed.folders, vec!["C:\\Work\\\"A"]);
        assert_eq!(
            super::project_create_params("项目 \"A\"", &["C:\\Work\\A".to_string()]),
            r#"{"name":"项目 \"A\"","folders":["C:\\Work\\A"]}"#
        );
    }

    #[test]
    fn rpc_envelope_rejects_debug_tool_action_before_network() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        let error = super::rpc_envelope(
            "127.0.0.1",
            port,
            "token",
            "debug.session",
            "{}",
            std::time::Duration::from_millis(200),
        )
        .unwrap_err();
        assert!(error.message.contains("只读守卫"), "调试动作必须在发起连接前被拒绝，实际：{}", error.message);
        assert_eq!(error.code, "guard/forbidden");
    }

    #[test]
    fn b6_param_builders_emit_expected_json() {
        assert_eq!(super::b6_project_params(&Some("p".to_string())), r#"{"projectKey":"p"}"#);
        assert_eq!(super::b6_project_params(&None), "{}");
        assert_eq!(
            super::b6_read_params("s1", Some("dir-1"), Some(100), Some(4096), &Some("p".to_string())),
            r#"{"devSessionId":"s1","directoryName":"dir-1","offsetBytes":100,"maxBytes":4096,"projectKey":"p"}"#
        );
        assert_eq!(
            super::b6_read_params("s1", None, None, None, &None),
            r#"{"devSessionId":"s1"}"#
        );
        assert_eq!(
            super::b6_prune_params(&Some("p".to_string()), None, None, true),
            r#"{"projectKey":"p","dryRun":true}"#
        );
    }
}

// ────────────────────────────── R1：编码 / 隔离 / 流缺口 / 纯事件夹具测试 ──────────────────────────────

#[cfg(test)]
mod r1_review_fixes {
    use super::*;
    use std::sync::atomic::AtomicU64 as TestAtomicU64;

    static TEMP_COUNTER: TestAtomicU64 = TestAtomicU64::new(0);

    struct TempHome(PathBuf);

    impl TempHome {
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn temp_home(label: &str) -> TempHome {
        let n = TEMP_COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "rune-r1-{}-{label}-{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("skylight")).expect("create temp skylight dir");
        TempHome(dir)
    }

    fn json_escape(text: &str) -> String {
        text.replace('\\', "\\\\").replace('"', "\\\"")
    }

    fn write_marker(home: &Path, instance: &str, pid: u64, recorded_home: &Path) {
        let body = format!(
            "{{\"tool\":\"host-isolated.ps1\",\"instance\":\"{instance}\",\"hostHome\":\"{}\",\"hostEntry\":\"C:\\\\repo\\\\app\\\\main.mjs\",\"pid\":{pid},\"startedAt\":\"2026-12-19T00:00:00Z\"}}",
            json_escape(&recorded_home.display().to_string())
        );
        fs::write(home.join(".host-isolated.json"), body).expect("write marker");
    }

    fn write_discovery(home: &Path, pid: u64, token: &str, url: &str, body_pid: Option<u64>) -> PathBuf {
        let suffix = discovery_token_suffix(token);
        let path = home.join("skylight").join(format!("host-{pid}-{suffix}.json"));
        let body_pid = body_pid.unwrap_or(pid);
        let body = format!(
            "{{\"v\":1,\"pid\":{body_pid},\"url\":\"{}\",\"token\":\"{}\",\"startedAt\":1,\"protocol\":{PROTOCOL_VERSION},\"devSessionModelVersion\":{DEV_SESSION_MODEL_VERSION}}}",
            json_escape(url),
            json_escape(token)
        );
        fs::write(&path, body).expect("write discovery");
        path
    }

    const TOKEN: &str = "abcdefgh_ijklmnopqrstuvwxyz0123456789ABC-DEF";
    const TOKEN2: &str = "zyxwvuts_ijklmnopqrstuvwxyz0123456789ABC-DEF";
    const LOOPBACK_URL: &str = "http://127.0.0.1:45678";

    // ── S5-7：UTF-16 代理对 ──

    #[test]
    fn json_raw_chinese_emoji_and_surrogate_pairs() {
        assert_eq!(parse_json("\"中文日志\"").unwrap().as_str(), Some("中文日志"));
        assert_eq!(parse_json("\"😀\"").unwrap().as_str(), Some("😀"));
        assert_eq!(parse_json(r#""\uD83D\uDE00""#).unwrap().as_str(), Some("😀"));
        assert_eq!(parse_json(r#""\ud83d\ude00""#).unwrap().as_str(), Some("😀"));
        assert_eq!(
            parse_json(r#""中文\uD83D\uDE00混排😀""#).unwrap().as_str(),
            Some("中文😀混排😀")
        );
        assert_eq!(parse_json(r#""\u4e2d\u6587""#).unwrap().as_str(), Some("中文"));
    }

    #[test]
    fn json_rejects_lone_or_broken_surrogates() {
        for bad in [
            r#""\uD83D""#,
            r#""\uDE00""#,
            r#""\uD83Dx""#,
            r#""\uD83D\u0041""#,
            r#""\uD83D\uDE0""#,
            r#""\uDC00\uD800""#,
            r#""\uZZZZ""#,
        ] {
            assert!(parse_json(bad).is_err(), "应当拒绝非法代理/转义：{bad}");
        }
    }

    #[test]
    fn json_whitespace_strictly_follows_rfc8259_and_rejects_form_feed_and_vtab() {
        // RFC 8259 §2 仅允许 SP (0x20), HTAB (0x09), LF (0x0A), CR (0x0D)。
        let valid = " \t\r\n{\t\"a\" \r\n:\t[ 1 ,\n2 ]\r}\n ";
        assert!(parse_json(valid).is_ok());
        assert!(parse_json_strict(valid).is_ok());
        // 字符串内的合法转义 \f 仍应接受，但原始 U+000C / U+000B 控制字符严格解析必须拒绝。
        assert_eq!(parse_json_strict(r#""\f""#).unwrap().as_str(), Some("\u{000c}"));
        assert!(parse_json_strict("\"\u{000c}\"").is_err());
        assert!(parse_json_strict("\"\u{000b}\"").is_err());

        for bad in [
            "\u{000c}{\"a\":1}",
            "{\"a\":1}\u{000c}",
            "{\u{000c}\"a\":1}",
            "{\"a\"\u{000c}:1}",
            "{\"a\":\u{000c}1}",
            "{\"a\":1\u{000c},\"b\":2}",
            "[1,\u{000c}2]",
            "\u{000b}{\"a\":1}",
            "{\"a\":1}\u{000b}",
            "{\u{000b}\"a\":1}",
            "{\"a\":\u{000b}1}",
            "[1,\u{000b}2]",
        ] {
            assert!(parse_json(bad).is_err(), "parse_json 必须拒绝非 RFC 8259 空白：{bad:?}");
            assert!(
                parse_json_strict(bad).is_err(),
                "parse_json_strict 必须拒绝非 RFC 8259 空白：{bad:?}"
            );
        }
    }

    // ── S5-8：回环强制 ──

    #[test]
    fn split_url_accepts_only_loopback() {
        assert_eq!(
            split_url("http://127.0.0.1:1234").unwrap(),
            ("127.0.0.1".to_string(), 1234)
        );
        assert_eq!(
            split_url("http://[::1]:1234").unwrap(),
            ("::1".to_string(), 1234)
        );
        assert_eq!(split_url("http://127.0.0.1:1234/").unwrap().1, 1234);
        for bad in [
            "http://192.0.2.1:1234",
            "https://127.0.0.1:1234",
            "http://localhost:1234",
            "http://127.0.0.1.evil:1234",
            "http://0.0.0.0:1234",
            "http://127.0.0.1",
            "http://127.0.0.1:0",
        ] {
            assert!(split_url(bad).is_err(), "应当拒绝非回环/无效 URL：{bad}");
        }
        let error = split_url("http://192.0.2.1:1234").unwrap_err();
        assert!(error.contains("回环"), "错误文案应说明回环约束，实际：{error}");
    }

    // ── S5-9：discovery 隔离校验 ──

    #[test]
    fn discovery_accepts_only_isolated_marker_home_instance_and_pid() {
        let temp = temp_home("valid");
        let home = temp.path();
        write_marker(home, "p4", 4242, home);
        let file = write_discovery(home, 4242, TOKEN, LOOPBACK_URL, None);

        let explicit = load_discovery(Some(file.to_str().unwrap()), home, "p4").expect("显式 discovery 通过");
        assert_eq!(explicit.url, LOOPBACK_URL);
        let scanned = load_discovery(None, home, "p4").expect("按标记 pid 找到 discovery");
        assert_eq!(scanned.url, LOOPBACK_URL);

        // Windows PowerShell 5.1 的 Set-Content -Encoding UTF8 会带 BOM；标记解析必须兼容。
        let marker_path = home.join(".host-isolated.json");
        let marker_text = fs::read_to_string(&marker_path).unwrap();
        fs::write(&marker_path, format!("{}{}", '\u{feff}', marker_text)).unwrap();
        let with_bom = load_discovery(Some(file.to_str().unwrap()), home, "p4")
            .expect("带 BOM 的隔离标记也应接受");
        assert_eq!(with_bom.url, LOOPBACK_URL);
    }

    #[test]
    fn discovery_rejects_missing_marker_wrong_instance_and_wrong_home() {
        let temp = temp_home("marker");
        let home = temp.path();
        write_discovery(home, 4242, TOKEN, LOOPBACK_URL, None);
        let error = load_discovery(None, home, "p4").unwrap_err();
        assert!(error.contains("隔离标记"), "缺标记应拒绝：{error}");

        write_marker(home, "p4", 4242, home);
        let error = load_discovery(None, home, "p5").unwrap_err();
        assert!(error.contains("不一致"), "实例不匹配应拒绝：{error}");

        let other = temp_home("other");
        write_marker(home, "p4", 4242, other.path());
        let error = load_discovery(None, home, "p4").unwrap_err();
        assert!(error.contains("hostHome"), "目录不匹配应拒绝：{error}");

        let error = load_discovery(None, home, "../bad").unwrap_err();
        assert!(error.contains("实例名"), "非法实例名应拒绝：{error}");
    }

    #[test]
    fn discovery_rejects_outside_path_pid_mismatch_token_mismatch_and_ambiguous() {
        let temp = temp_home("pids");
        let home = temp.path();
        write_marker(home, "p4", 4242, home);
        let valid = write_discovery(home, 4242, TOKEN, LOOPBACK_URL, None);

        // 显式路径不在 SKYLIGHT_HOME/skylight 下
        let outside = temp_home("outside");
        let outside_file = write_discovery(outside.path(), 4242, TOKEN, LOOPBACK_URL, None);
        let error = load_discovery(Some(outside_file.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("SKYLIGHT_HOME/skylight"), "目录外应拒绝：{error}");

        // 文件名 pid 与标记 pid 不一致
        let wrong_pid = write_discovery(home, 9999, TOKEN, LOOPBACK_URL, None);
        let error = load_discovery(Some(wrong_pid.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("pid"), "pid 不一致应拒绝：{error}");

        // discovery 内容 pid 与标记不一致
        fs::write(&valid, format!("{{\"pid\":9999,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN}\"}}")).unwrap();
        let error = load_discovery(Some(valid.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("discovery pid"), "内容 pid 不一致应拒绝：{error}");

        // token 后缀与文件名不一致
        fs::write(&valid, format!("{{\"pid\":4242,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN2}\"}}")).unwrap();
        let error = load_discovery(Some(valid.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("token"), "token 后缀不一致应拒绝：{error}");

        // 同 pid 两份 discovery：拒绝按最新修改时间猜
        fs::write(&valid, format!("{{\"pid\":4242,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN}\"}}")).unwrap();
        write_discovery(home, 4242, TOKEN2, LOOPBACK_URL, None);
        let error = load_discovery(None, home, "p4").unwrap_err();
        assert!(error.contains("拒绝按最新"), "多份 discovery 应拒绝：{error}");
    }

    #[test]
    fn discovery_ignores_other_pid_even_if_newer_and_rejects_non_loopback() {
        let temp = temp_home("scan");
        let home = temp.path();
        write_marker(home, "p4", 100, home);
        let mine = write_discovery(home, 100, TOKEN, LOOPBACK_URL, None);
        // 其他 pid 的文件（哪怕更晚写出）不得被挑中
        write_discovery(home, 200, TOKEN2, "http://127.0.0.1:45679", None);
        let found = load_discovery(None, home, "p4").expect("只匹配标记 pid");
        assert_eq!(found.url, LOOPBACK_URL);
        assert!(mine.exists());

        // discovery URL 不是回环：即使文件/标记都匹配也拒绝
        fs::write(&mine, format!("{{\"pid\":100,\"url\":\"http://192.0.2.1:1234\",\"token\":\"{TOKEN}\"}}")).unwrap();
        let error = load_discovery(None, home, "p4").unwrap_err();
        assert!(error.contains("回环"), "非回环 URL 应拒绝：{error}");
    }

    #[test]
    fn discovery_rejects_wrong_protocol_or_dev_session_model_version() {
        let temp = temp_home("versions");
        let home = temp.path();
        write_marker(home, "p4", 4242, home);
        let file = write_discovery(home, 4242, TOKEN, LOOPBACK_URL, None);

        // protocol 999 拒绝
        fs::write(&file, format!(
            "{{\"v\":1,\"pid\":4242,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN}\",\"startedAt\":1,\"protocol\":999,\"devSessionModelVersion\":{DEV_SESSION_MODEL_VERSION}}}"
        )).unwrap();
        let error = load_discovery(Some(file.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("protocol"), "错误 protocol 应拒绝：{error}");

        // devSessionModelVersion 999 拒绝
        fs::write(&file, format!(
            "{{\"v\":1,\"pid\":4242,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN}\",\"startedAt\":1,\"protocol\":{PROTOCOL_VERSION},\"devSessionModelVersion\":999}}"
        )).unwrap();
        let error = load_discovery(Some(file.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("devSessionModelVersion"), "错误 modelVersion 应拒绝：{error}");

        // 缺 devSessionModelVersion 拒绝
        fs::write(&file, format!(
            "{{\"v\":1,\"pid\":4242,\"url\":\"{LOOPBACK_URL}\",\"token\":\"{TOKEN}\",\"startedAt\":1,\"protocol\":{PROTOCOL_VERSION}}}"
        )).unwrap();
        let error = load_discovery(Some(file.to_str().unwrap()), home, "p4").unwrap_err();
        assert!(error.contains("devSessionModelVersion"), "缺 modelVersion 应拒绝：{error}");
    }

    // ── S4-3/4：流跟踪与缺口/重复/忽略/截断 ──

    fn snapshot_json(lines: &[(Option<u64>, &str)], extra: &str) -> Json {
        let rows = lines
            .iter()
            .map(|(seq, text)| match seq {
                Some(seq) => format!("{{\"seq\":{seq},\"text\":\"{text}\"}}"),
                None => format!("{{\"text\":\"{text}\"}}"),
            })
            .collect::<Vec<_>>()
            .join(",");
        let extra = if extra.is_empty() { String::new() } else { format!(",{extra}") };
        parse_json(&format!("{{\"type\":\"snapshot\",\"lines\":[{rows}]{extra}}}")).unwrap()
    }

    fn log_entry(seq: u64, text: &str) -> LogEntry {
        LogEntry { seq, text: text.to_string(), source: String::new(), kind: String::new(), direction: String::new(), host_time: None }
    }

    fn data_json(lines: &[(Option<u64>, &str)], extra: &str) -> Json {
        let rows = lines
            .iter()
            .map(|(seq, text)| match seq {
                Some(seq) => format!("{{\"seq\":{seq},\"text\":\"{text}\"}}"),
                None => format!("{{\"text\":\"{text}\"}}"),
            })
            .collect::<Vec<_>>()
            .join(",");
        let extra = if extra.is_empty() { String::new() } else { format!(",{extra}") };
        parse_json(&format!("{{\"type\":\"data\",\"lines\":[{rows}]{extra}}}")).unwrap()
    }

    #[test]
    fn stream_snapshot_truncates_to_limit_and_reports_rebaseline() {
        let mut tracker = StreamTracker::new(5);
        let lines: Vec<(Option<u64>, String)> = (1..=8).map(|n| (None, format!("L{n}"))).collect();
        let refs: Vec<(Option<u64>, &str)> = lines.iter().map(|(s, t)| (*s, t.as_str())).collect();
        let frame = snapshot_json(&refs, "\"droppedLines\":3,\"archivedLines\":2");
        let result = tracker.process(&frame);
        let out = result.snapshot.expect("snapshot output");
        assert_eq!(out.len(), 5);
        assert_eq!(out[0].seq, 4, "保留最新 5 行");
        assert_eq!(tracker.status.snapshot_truncated_lines, 3 + 3);
        assert_eq!(tracker.status.snapshot_archived_lines, 2);
        assert!(!tracker.status.snapshot_rebaseline);
        assert_eq!(tracker.status.state, LogStreamState::Streaming);

        tracker.mark_reconnecting("断开".to_string());
        assert_eq!(tracker.status.state, LogStreamState::Reconnecting);
        assert_eq!(tracker.status.reconnects, 1);
        let second = snapshot_json(&[(None, "R1"), (None, "R2")], "\"droppedLines\":7");
        let result = tracker.process(&second);
        let out = result.snapshot.expect("reconnect snapshot");
        assert_eq!(out.len(), 2);
        assert!(tracker.status.snapshot_rebaseline, "重连后的 snapshot 标记为重新基线");
        assert_eq!(tracker.status.snapshot_truncated_lines, 7);
    }

    #[test]
    fn stream_reports_ignored_frames_and_duplicate_or_gap_sequences() {
        let mut tracker = StreamTracker::new(2000);
        tracker.process(&snapshot_json(&[(Some(1), "a"), (Some(2), "b")], ""));
        assert_eq!(tracker.status.duplicate_seq, 0);
        assert_eq!(tracker.status.gap_lines, 0);

        let ignored_frames: Vec<Json> = vec![
            parse_json("{\"type\":\"state\",\"state\":\"connected\"}").unwrap(),
            parse_json("{\"type\":\"dropped\",\"count\":1}").unwrap(),
            parse_json("{\"type\":\"ping\"}").unwrap(),
        ];
        for frame in &ignored_frames {
            let result = tracker.process(frame);
            assert!(result.status_changed);
            assert!(result.snapshot.is_none());
            assert!(result.append.is_empty());
        }
        assert_eq!(tracker.status.ignored_frames, 3);
        assert_eq!(tracker.status.last_ignored_type, "ping");
        tracker.note_malformed();
        assert_eq!(tracker.status.ignored_frames, 4);

        // Host 周期性 `stats` 状态帧不是异常：不计忽略帧，也不改写 last_ignored_type。
        let stats = parse_json("{\"type\":\"stats\",\"totalLines\":2}").unwrap();
        let stats_result = tracker.process(&stats);
        assert!(!stats_result.status_changed, "无流记账变化时 stats 不触发状态变更");
        assert!(stats_result.snapshot.is_none());
        assert!(stats_result.append.is_empty());
        assert_eq!(tracker.status.ignored_frames, 4);
        assert_eq!(tracker.status.last_ignored_type, "<malformed>");
        // stats 仍参与流记账：streamDroppedLines 增长时标 status_changed，但不算忽略帧。
        let stats_dropped = parse_json("{\"type\":\"stats\",\"streamDroppedLines\":3}").unwrap();
        let stats_dropped_result = tracker.process(&stats_dropped);
        assert!(stats_dropped_result.status_changed);
        assert_eq!(tracker.status.server_dropped_lines, 3);
        assert_eq!(tracker.status.ignored_frames, 4);
        assert_eq!(tracker.status.last_ignored_type, "<malformed>");

        let ok = tracker.process(&data_json(&[(Some(3), "c")], ""));
        assert_eq!(ok.append.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![3]);

        let dup = tracker.process(&data_json(&[(Some(3), "dup")], ""));
        assert!(dup.append.is_empty(), "重复 seq 不得追加");
        assert_eq!(tracker.status.duplicate_seq, 1);

        let gap = tracker.process(&data_json(&[(Some(5), "e")], ""));
        assert_eq!(gap.append.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![5]);
        assert_eq!(tracker.status.gap_lines, 1, "缺 seq 4");

        let mixed = tracker.process(&data_json(&[(Some(9), "i"), (Some(8), "old")], ""));
        assert_eq!(mixed.append.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![9]);
        assert_eq!(tracker.status.gap_lines, 4, "缺 6,7,8");
        assert_eq!(tracker.status.duplicate_seq, 2);
    }

    #[test]
    fn stream_reports_server_side_dropped_lines_from_frame_accounting() {
        let mut tracker = StreamTracker::new(2000);
        tracker.process(&parse_json(
            "{\"type\":\"snapshot\",\"lines\":[],\"streamSeq\":1,\"streamLines\":0,\"streamDroppedLines\":0}",
        ).unwrap());
        tracker.process(&data_json(&[(None, "a"), (None, "b")], "\"streamSeq\":2,\"streamLines\":2,\"streamDroppedLines\":0"));
        assert_eq!(tracker.status.gap_lines, 0);
        // 服务端掉了 2 行：streamLines 从 2 跳到 6，但本帧只带来 2 行
        tracker.process(&data_json(&[(None, "e"), (None, "f")], "\"streamSeq\":4,\"streamLines\":6,\"streamDroppedLines\":2"));
        assert_eq!(tracker.status.gap_lines, 2);
        assert_eq!(tracker.status.server_dropped_lines, 2);
    }

    #[test]
    fn stream_preserves_host_source_and_kind_on_snapshot_and_data() {
        let mut tracker = StreamTracker::new(2000);
        let snapshot = parse_json(
            "{\"type\":\"snapshot\",\"lines\":[{\"seq\":1,\"text\":\"boot\",\"source\":\"device\"},{\"seq\":2,\"text\":\"plan ready\",\"source\":\"agent\",\"kind\":\"plan\"}]}",
        )
        .unwrap();
        let out = tracker.process(&snapshot).snapshot.expect("snapshot");
        assert_eq!(out[0].source, "device");
        assert_eq!(out[1].source, "agent");
        assert_eq!(out[1].kind, "plan");
        let data = parse_json(
            "{\"type\":\"data\",\"lines\":[{\"seq\":3,\"text\":\"\\u001b[32mWriting\\u001b[0m\",\"source\":\"flash\"}]}",
        )
        .unwrap();
        let appended = tracker.process(&data).append;
        assert_eq!(appended.len(), 1);
        assert_eq!(appended[0].source, "flash");
        assert_eq!(appended[0].text, "Writing");
        assert_eq!(appended[0].kind, "");
    }

    // ── S4-1/6：纯事件夹具（A/B/SSH、关闭重建、断线、重复与跳号）──

    fn session(id: &str, kind: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: format!("COM-{id}"),
            baud: if kind == "serial" { 115200 } else { 0 },
            project: "demo".to_string(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: kind.to_string(),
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

    #[test]
    fn r1_pure_event_fixture_replay() {
        // TEMP 纯事件夹具：不启窗口、不启 Host、不连网络，只用真实函数串联复验评审场景。
        let mut trace = Vec::new();
        let a = session("A", "serial");
        let b = session("B", "serial");
        let ssh = session("S", "ssh");
        let list = vec![ssh.clone(), a.clone(), b.clone()];

        let (subscribe, unsubscribe) = plan_subscriptions(&[], &list);
        assert_eq!(subscribe, vec!["A".to_string(), "B".to_string()]);
        assert!(unsubscribe.is_empty());
        trace.push("A/B/SSH: 串口 A、B 同时订阅（SSH 不订阅）".to_string());

        let current = vec!["A".to_string(), "B".to_string()];
        let (subscribe, unsubscribe) = plan_subscriptions(&current, &list);
        assert!(subscribe.is_empty() && unsubscribe.is_empty());
        trace.push("点击/刷新 B/SSH: 订阅集合不变".to_string());

        // A 关闭：B 保持订阅，只取消 A
        let closed = vec![ssh.clone(), b.clone()];
        let (subscribe, unsubscribe) = plan_subscriptions(&current, &closed);
        assert!(subscribe.is_empty());
        assert_eq!(unsubscribe, vec!["A".to_string()]);
        trace.push("A 关闭: 只取消 A，B 保持订阅（旧 A 事件按代次丢弃）".to_string());

        // 全部串口关闭 → 取消 B
        let (subscribe, unsubscribe) = plan_subscriptions(&["B".to_string()], &[ssh.clone()]);
        assert!(subscribe.is_empty());
        assert_eq!(unsubscribe, vec!["B".to_string()]);
        trace.push("串口全关: 取消全部日志订阅".to_string());

        // A 重建（同 id） → 新增订阅重新 snapshot
        let (subscribe, unsubscribe) = plan_subscriptions(&[], &[ssh.clone(), a.clone()]);
        assert_eq!(subscribe, vec!["A".to_string()]);
        assert!(unsubscribe.is_empty());
        trace.push("A 重建: 新订阅 + 新代次 + snapshot 重新基线".to_string());

        // 流层：断线 → 重连 snapshot；重复/跳号/忽略帧计数
        let mut tracker = StreamTracker::new(2000);
        tracker.process(&snapshot_json(&[(Some(10), "A10"), (Some(11), "A11")], "\"droppedLines\":0"));
        tracker.process(&data_json(&[(Some(11), "A11-dup")], ""));
        let gap = tracker.process(&data_json(&[(Some(14), "A14")], ""));
        assert_eq!(gap.append.iter().map(|e| e.seq).collect::<Vec<_>>(), vec![14]);
        let stats = tracker.process(&parse_json("{\"type\":\"stats\"}").unwrap());
        assert!(!stats.status_changed);
        assert_eq!(tracker.status.duplicate_seq, 1);
        assert_eq!(tracker.status.gap_lines, 2);
        assert_eq!(tracker.status.ignored_frames, 0, "stats 是正常状态帧，不计忽略帧");
        assert_eq!(tracker.status.last_ignored_type, "");
        tracker.mark_reconnecting("断线".to_string());
        let rebaseline = tracker.process(&snapshot_json(&[(Some(20), "A20")], "\"droppedLines\":5"));
        assert!(tracker.status.snapshot_rebaseline);
        assert_eq!(tracker.status.snapshot_truncated_lines, 5);
        assert_eq!(tracker.status.reconnects, 1);
        assert_eq!(rebaseline.snapshot.unwrap().len(), 1);
        trace.push(format!(
            "断线/重复/跳号/忽略: dup={} gap={} ignored={} reconnects={} snapshot_truncated={} rebaseline={}",
            tracker.status.duplicate_seq,
            tracker.status.gap_lines,
            tracker.status.ignored_frames,
            tracker.status.reconnects,
            tracker.status.snapshot_truncated_lines,
            tracker.status.snapshot_rebaseline
        ));
        for line in &trace {
            println!("FIXTURE_R1 {line}");
        }
    }
    #[test]
    fn project_host_status_reads_running_and_version() {
        let running = parse_json(r#"{"host":{"state":"running","version":"0.4.0"}}"#).unwrap();
        assert_eq!(project_host_status(&running), (true, "0.4.0".to_string()));
        let stopped = parse_json(r#"{"host":{"state":"stopped"}}"#).unwrap();
        assert_eq!(project_host_status(&stopped), (false, String::new()));
        let missing = parse_json("{}").unwrap();
        assert_eq!(project_host_status(&missing), (false, String::new()));
    }

    #[test]
    fn project_host_occupancy_reads_exclusive_and_reasons() {
        let value = parse_json(r#"{"host":{"occupancy":{"exclusive":true,"reasons":[]}}}"#).unwrap();
        assert_eq!(project_host_occupancy(&value), (true, Vec::<String>::new()));
        let shared = parse_json(r#"{"host":{"occupancy":{"exclusive":false,"reasons":["仍有 1 个其他客户端连接（mcp）","烧录进行中"]}}}"#).unwrap();
        assert_eq!(project_host_occupancy(&shared), (false, vec!["仍有 1 个其他客户端连接（mcp）".to_string(), "烧录进行中".to_string()]));
        assert_eq!(project_host_occupancy(&parse_json("{}").unwrap()), (false, vec!["占用情况未知".to_string()]));
    }


    fn capture_command(command: HostCommand) -> (String, Json) {
        use std::io::Write;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buffer = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                let read = stream.read(&mut chunk).expect("read");
                if read == 0 {
                    break;
                }
                buffer.extend_from_slice(&chunk[..read]);
                if let Some(head_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                    let head = String::from_utf8_lossy(&buffer[..head_end]);
                    let length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("Content-Length: "))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if buffer.len() >= head_end + 4 + length {
                        break;
                    }
                }
            }
            let split = buffer.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
            let body = String::from_utf8_lossy(&buffer[split + 4..]).to_string();
            let reply = "{\"ok\":true,\"value\":{}}";
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                reply.len(),
                reply
            );
            stream.write_all(response.as_bytes()).expect("write");
            body
        });
        let endpoint = Endpoint { host: "127.0.0.1".to_string(), port, token: "t".to_string() };
        run_one_command(&endpoint, command).expect("command ok");
        let body = handle.join().expect("server thread");
        let value = parse_json(&body).expect("request json");
        let action = value.get("action").and_then(Json::as_str).unwrap_or("").to_string();
        (action, value.get("params").cloned().unwrap_or(Json::Null))
    }

    #[test]
    fn project_rename_and_serial_configure_params_escape() {
        assert_eq!(
            super::project_rename_params("k\"1", "新 \"项目\"\n"),
            r#"{"key":"k\"1","name":"新 \"项目\"\n"}"#
        );
        let mut patch = super::SerialConfigPatch::default();
        assert!(patch.is_empty());
        patch.baud_rate = Some(115200);
        patch.data_bits = Some(7);
        patch.parity = Some("even".to_string());
        patch.stop_bits = Some(2);
        patch.flow = Some("rtscts".to_string());
        assert!(!patch.is_empty());
        assert_eq!(
            patch.json_fields(),
            r#""baudRate":115200,"dataBits":7,"parity":"even","stopBits":2,"flow":"rtscts""#
        );
        assert_eq!(
            super::serial_configure_params("s\"1", &patch),
            r#"{"devSessionId":"s\"1","baudRate":115200,"dataBits":7,"parity":"even","stopBits":2,"flow":"rtscts"}"#
        );
        let only_baud = super::SerialConfigPatch { baud_rate: Some(9600), ..Default::default() };
        assert_eq!(
            super::serial_configure_params("s1", &only_baud),
            r#"{"devSessionId":"s1","baudRate":9600}"#
        );
    }

    fn read_request(stream: &mut std::net::TcpStream) -> String {
        use std::io::Read;
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = stream.read(&mut chunk).expect("read");
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(head_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buffer[..head_end]);
                let length = head
                    .lines()
                    .find_map(|line| line.strip_prefix("Content-Length: "))
                    .and_then(|value| value.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                if buffer.len() >= head_end + 4 + length {
                    break;
                }
            }
        }
        let split = buffer.windows(4).position(|window| window == b"\r\n\r\n").unwrap();
        String::from_utf8_lossy(&buffer[split + 4..]).to_string()
    }

    fn write_reply(stream: &mut std::net::TcpStream, reply: &str) {
        use std::io::Write;
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            reply.len(),
            reply
        );
        stream.write_all(response.as_bytes()).expect("write");
    }

    #[test]
    fn session_edit_rpc_runs_rename_then_configure_in_order() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for reply in ["{\"ok\":true,\"value\":{}}", "{\"ok\":true,\"value\":{\"session\":{}}}"] {
                let (mut stream, _) = listener.accept().expect("accept");
                seen.push(read_request(&mut stream));
                write_reply(&mut stream, reply);
            }
            seen
        });
        let endpoint = Endpoint { host: "127.0.0.1".to_string(), port, token: "t".to_string() };
        let patch = super::SerialConfigPatch {
            baud_rate: Some(230400),
            parity: Some("odd".to_string()),
            ..Default::default()
        };
        let outcome = super::session_edit_rpc(
            &endpoint,
            "s1",
            Some("新名".to_string()),
            Some(patch),
        )
        .expect("edit ok");
        assert!(outcome.get("session").is_some());
        let seen = handle.join().expect("server");
        assert_eq!(seen.len(), 2);
        let first = parse_json(&seen[0]).expect("json1");
        assert_eq!(first.get("action").and_then(Json::as_str), Some("sessions.rename"));
        assert_eq!(first.get("params").and_then(|p| p.get("name")).and_then(Json::as_str), Some("新名"));
        let second = parse_json(&seen[1]).expect("json2");
        assert_eq!(second.get("action").and_then(Json::as_str), Some("serial.configure"));
        let params = second.get("params").expect("params");
        assert_eq!(params.get("devSessionId").and_then(Json::as_str), Some("s1"));
        assert_eq!(params.get("baudRate").and_then(Json::as_f64), Some(230400.0));
        assert_eq!(params.get("parity").and_then(Json::as_str), Some("odd"));
        assert!(params.get("dataBits").is_none());
    }

    #[test]
    fn session_edit_rpc_stops_after_rename_failure() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_request(&mut stream);
            write_reply(&mut stream, "{\"ok\":false,\"error\":{\"code\":\"session/not-found\",\"message\":\"missing\"}}");
            drop(listener);
            request
        });
        let endpoint = Endpoint { host: "127.0.0.1".to_string(), port, token: "t".to_string() };
        let patch = super::SerialConfigPatch { baud_rate: Some(9600), ..Default::default() };
        let failure = super::session_edit_rpc(&endpoint, "s1", Some("新名".to_string()), Some(patch))
            .expect_err("rename failure");
        assert_eq!(failure.code, "session/not-found");
        let request = handle.join().expect("server");
        let value = parse_json(&request).expect("json");
        assert_eq!(value.get("action").and_then(Json::as_str), Some("sessions.rename"));
    }

    #[test]
    fn b2_commands_send_exact_action_and_escaped_params() {
        let (action, params) = capture_command(HostCommand::Activate("a\"b".to_string()));
        assert_eq!(action, "sessions.activate");
        assert_eq!(params.get("devSessionId").and_then(Json::as_str), Some("a\"b"));
        let (action, params) = capture_command(HostCommand::Rename {
            session_id: "s1".to_string(),
            name: "新 \"名\"\n".to_string(),
        });
        assert_eq!(action, "sessions.rename");
        assert_eq!(params.get("name").and_then(Json::as_str), Some("新 \"名\"\n"));
        let (action, _) = capture_command(HostCommand::Close { session_id: "s2".to_string() });
        assert_eq!(action, "sessions.close");
        let (action, _) = capture_command(HostCommand::Retry { session_id: "s3".to_string() });
        assert_eq!(action, "sessions.retry");
        assert_eq!(super::json_escape("a\"b\\c\nd\u{1}"), "a\\\"b\\\\c\\nd\\u0001");
    }


    #[test]
    fn device_poll_waits_for_endpoint_and_confirmation() {
        assert!(!device_poll_allowed(false, false));
        assert!(!device_poll_allowed(false, true), "无 endpoint 不发");
        assert!(!device_poll_allowed(true, false), "未确认窗口不发 devices.*");
        assert!(device_poll_allowed(true, true), "已确认后照常轮询");
    }

    #[test]
    fn shared_wake_abort_unblocks_active_ws_and_rejects_stale_epoch() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let addr = listener.local_addr().unwrap();
        let client = TcpStream::connect(addr).expect("connect");
        let (server, _) = listener.accept().expect("accept");
        let wake = SharedWake::new();
        let epoch = wake.epoch();
        assert!(wake.register(&client, epoch));
        wake.abort();
        assert_ne!(wake.epoch(), epoch);
        assert!(!wake.register(&client, epoch), "重试后旧 epoch 不再登记");
        let mut probe = client.try_clone().expect("clone");
        probe
            .set_read_timeout(Some(Duration::from_millis(200)))
            .unwrap();
        let mut buf = [0u8; 1];
        let started = std::time::Instant::now();
        let outcome = probe.read(&mut buf);
        assert!(
            started.elapsed() < Duration::from_millis(150),
            "abort 立即唤醒阻塞读（不等 15s 超时）：{outcome:?}"
        );
        drop(server);
    }

    #[test]
    fn persistent_overlay_keeps_offline_cards_and_subscribes_only_live_serial() {
        let value = parse_json(r#"{
            "sessions":[{"id":"serial-log-1","name":"COM18","path":"COM18","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"}],
            "persistentStorage":{"status":"ready","degraded":false,"writable":true,"reason":null,"message":null,"sequence":0,"journalTailUncommitted":false},
            "persistentSessions":[
                {"devSessionId":"ps_live","projectKey":"p","project":"demo","topicId":"default","topicName":null,"isDefault":true,"sessionType":"serial","role":"serial","name":"COM18","objectName":"ESP32-S3","state":"open","presence":"online","live":true,"liveSessionId":"serial-log-1","objectTopicCount":2,"latestRoundNumber":5,"liveRoundId":"run_1","activeRoundId":"run_1","latestRoundId":"run_1","roundCount":5,"generation":2,"interrupted":false,"gapCount":0,"path":"COM18","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001\\A","createdAt":1000,"updatedAt":2000,"lastOpenedAt":1500},
                {"devSessionId":"ps_closed","projectKey":"p","project":"demo","topicId":"default","topicName":null,"isDefault":true,"sessionType":"serial","role":"serial","name":"COM18","objectName":"ESP32-S3","state":"closed","presence":"offline","live":false,"liveSessionId":null,"objectTopicCount":2,"latestRoundNumber":3,"liveRoundId":"run_9","activeRoundId":null,"latestRoundId":"run_9","roundCount":3,"generation":1,"interrupted":false,"gapCount":1,"closeReason":"closed","path":"COM18","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001\\A","createdAt":1000,"updatedAt":1500,"lastOpenedAt":1200},
                {"devSessionId":"ps_ssh","projectKey":"p","project":"demo","topicId":"default","topicName":null,"isDefault":true,"sessionType":"ssh","role":"ssh","name":"dev@build.local","objectName":"Ubuntu 构建机","state":"interrupted","presence":"offline","live":false,"liveSessionId":null,"objectTopicCount":1,"latestRoundNumber":1,"activeRoundId":null,"latestRoundId":"run_ssh","roundCount":1,"generation":1,"interrupted":true,"gapCount":0,"closeReason":"host-restart","host":"build.local","user":"dev","port":22,"createdAt":1000,"updatedAt":1500,"lastOpenedAt":1200}
            ]
        }"#).expect("json");
        let list = super::parse_sessions_value(&value).expect("parse");
        assert_eq!(list.len(), 3, "持久卡离线/中断也保留，不因无实时连接删除");
        let live = &list[0];
        assert_eq!(live.id, "serial-log-1");
        assert_eq!(live.dev_session_id, "ps_live");
        assert_eq!(live.topic_id, "default");
        assert!(live.is_default);
        assert_eq!(live.round_count, 5);
        assert_eq!(live.object_name, "ESP32-S3");
        assert_eq!(live.topic_count, 2);
        assert_eq!(live.latest_round_number, 5);
        assert_eq!(live.active_round_id, "run_1");
        assert!(live.online());
        let closed = &list[1];
        assert_eq!(closed.id, "ps_closed", "离线卡用稳定持久 id，不冒充运行期 id");
        assert_eq!(closed.dev_session_id, "ps_closed");
        assert!(!closed.online());
        assert_eq!(closed.gap_count, 1);
        assert_eq!(closed.state, "closed");
        let interrupted = &list[2];
        assert_eq!(interrupted.state, "interrupted");
        assert!(interrupted.interrupted);
        assert_eq!(interrupted.host, "build.local");
        assert_eq!(interrupted.user, "dev");
        assert_eq!(interrupted.port, 22);
        assert_eq!(interrupted.object_name, "Ubuntu 构建机");
        assert_eq!(interrupted.topic_count, 1, "仅一条默认会话的对象可据此直接打开对象行");

        let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
        assert_eq!(subscribe, vec!["serial-log-1".to_string()], "只订阅在线串口运行期 id");
        assert!(unsubscribe.is_empty());
        // 实时连接消失后：离线卡仍在列表里，但取消日志订阅。
        let (subscribe, unsubscribe) = super::plan_subscriptions(&["serial-log-1".to_string()], &list[1..]);
        assert!(subscribe.is_empty());
        assert_eq!(unsubscribe, vec!["serial-log-1".to_string()]);

        // 旧 Host 无 persistentSessions 时保持旧运行期行解析与订阅不变。
        let legacy = parse_json(r#"{"sessions":[{"id":"serial-log-2","name":"COM18","path":"COM18","sessionType":"serial","state":"open","presence":"online"}]}"#).unwrap();
        let legacy_list = super::parse_sessions_value(&legacy).unwrap();
        assert_eq!(legacy_list.len(), 1);
        assert_eq!(legacy_list[0].live_session_id, "serial-log-2");
        assert_eq!(super::plan_subscriptions(&[], &legacy_list).0, vec!["serial-log-2".to_string()]);
    }

    #[test]
    fn persistent_rounds_and_timeline_are_lazy_and_preserve_gaps() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let replies = [
                r#"{"ok":true,"value":{"devSessionId":"ps_1","projectKey":"p","topicId":"default","topicName":null,"isDefault":true,"total":2,"offset":0,"limit":10,"rounds":[{"roundId":"run_2","runId":"run_2","roundNumber":2,"devSessionId":"ps_1","projectKey":"p","topicId":"default","state":"open","openedAt":2000,"closedAt":null,"closeReason":null,"generation":2,"reconnects":1,"eventCount":4,"gapCount":0,"archive":{"sessionId":"s2"},"gaps":[]},{"roundId":"run_1","runId":"run_1","roundNumber":1,"devSessionId":"ps_1","projectKey":"p","topicId":"default","state":"interrupted","openedAt":1000,"closedAt":1500,"closeReason":"host-restart","generation":1,"reconnects":0,"eventCount":2,"gapCount":1,"archive":{"sessionId":"s1"},"gaps":[{"at":1400,"reason":"archive-pruned","detail":"capacity","directoryName":"serial-log-1"}]}]}}"#,
                r#"{"ok":true,"value":{"devSessionId":"ps_1","projectKey":"p","topicId":"default","round":{"roundId":"run_1","runId":"run_1","roundNumber":1,"devSessionId":"ps_1","projectKey":"p","topicId":"default","state":"interrupted","openedAt":1000,"closedAt":1500,"closeReason":"host-restart","generation":1,"reconnects":0,"eventCount":2,"gapCount":1,"archive":{"sessionId":"s1"},"gaps":[{"at":1400,"reason":"archive-pruned","detail":"capacity","directoryName":"serial-log-1"}]},"events":{"total":2,"offset":0,"limit":10,"items":[{"seq":1,"at":1000,"kind":"opened","source":"human","generation":1,"actor":"human","actorKind":"shell","agent":null,"detail":null},{"seq":2,"at":1500,"kind":"interrupted","source":"system","generation":1,"actor":"system","actorKind":"host","agent":null,"detail":"host-restart"}]},"archive":{"available":false,"bytes":"","eof":true,"badLines":0,"nextOffsetBytes":0,"reason":"archive-pruned","gaps":[{"at":1400,"reason":"archive-pruned","detail":"capacity","directoryName":"serial-log-1"}]}}}"#,
            ];
            for reply in replies {
                let (mut stream, _) = listener.accept().expect("accept");
                seen.push(read_request(&mut stream));
                write_reply(&mut stream, reply);
            }
            seen
        });
        let rounds = super::fetch_persistent_rounds("127.0.0.1", port, "t", "ps_1", 0, 10).expect("rounds");
        assert_eq!(rounds.len(), 2);
        assert_eq!(rounds[0].round_id, "run_2");
        assert_eq!(rounds[0].round_number, 2, "视图按轮次号分组（第 N 轮）");
        assert_eq!(rounds[0].state, "open");
        assert_eq!(rounds[0].generation, 2);
        assert_eq!(rounds[0].reconnects, 1);
        assert_eq!(rounds[1].state, "interrupted");
        assert_eq!(rounds[1].close_reason, "host-restart");
        assert_eq!(rounds[1].gap_count, 1);
        assert_eq!(rounds[1].gaps[0].reason, "archive-pruned");

        let timeline = super::fetch_persistent_timeline("127.0.0.1", port, "t", "ps_1", "run_1", 0, 10).expect("timeline");
        assert_eq!(timeline.dev_session_id, "ps_1");
        assert_eq!(timeline.round.round_id, "run_1");
        assert_eq!(timeline.events_total, 2);
        assert_eq!(timeline.events.iter().map(|event| event.kind.as_str()).collect::<Vec<_>>(), vec!["opened", "interrupted"]);
        assert_eq!(timeline.events[0].source, "human");
        assert_eq!(timeline.events[1].source, "system");
        assert_eq!(timeline.events[1].detail, "host-restart");
        assert!(!timeline.archive_available);
        assert_eq!(timeline.archive_reason, "archive-pruned");
        assert_eq!(timeline.gaps.len(), 1, "裁剪只记缺口，摘要与事件仍可读");
        assert_eq!(timeline.gaps[0].directory_name, "serial-log-1");

        let seen = handle.join().expect("server");
        let rounds_req = parse_json(&seen[0]).expect("rounds request");
        assert_eq!(rounds_req.get("action").and_then(Json::as_str), Some("sessions.persistent.rounds"));
        assert_eq!(rounds_req.get("params").and_then(|p| p.get("devSessionId")).and_then(Json::as_str), Some("ps_1"));
        assert_eq!(rounds_req.get("params").and_then(|p| p.get("limit")).and_then(Json::as_f64), Some(10.0));
        let timeline_req = parse_json(&seen[1]).expect("timeline request");
        assert_eq!(timeline_req.get("action").and_then(Json::as_str), Some("sessions.persistent.timeline"));
        assert_eq!(timeline_req.get("params").and_then(|p| p.get("roundId")).and_then(Json::as_str), Some("run_1"));
        assert_eq!(timeline_req.get("params").and_then(|p| p.get("eventLimit")).and_then(Json::as_f64), Some(10.0));
    }

    #[test]
    fn persistent_rounds_page_parses_host_cursor_and_cursor_params_omit_offset() {
        let value = parse_json(r#"{
            "devSessionId":"ps_1","total":24,"offset":0,"limit":20,"nextCursor":"opaque-cursor","hasMore":true,
            "rounds":[{"roundId":"run_24","runId":"run_24","roundNumber":24,"devSessionId":"ps_1","state":"open","openedAt":2000,"closedAt":null,"closeReason":null,"generation":1,"reconnects":0,"eventCount":1,"gapCount":0,"archive":null,"gaps":[]}]
        }"#).expect("json");
        let page = super::parse_persistent_rounds_page(&value).expect("page");
        assert_eq!(page.next_cursor.as_deref(), Some("opaque-cursor"));
        assert!(page.has_more);
        assert_eq!(page.rounds.len(), 1);
        let cursor_params = super::persistent_rounds_params("ps_1", 0, 20, Some("opaque-cursor"));
        let parsed = parse_json(&cursor_params).expect("params json");
        assert_eq!(parsed.get("cursor").and_then(Json::as_str), Some("opaque-cursor"));
        assert_eq!(parsed.get("limit").and_then(Json::as_f64), Some(20.0));
        assert!(parsed.get("offset").is_none(), "Host #44 禁止 cursor 与 offset 同时提交");
        let legacy = parse_json(r#"{"devSessionId":"ps_1","total":24,"offset":24,"limit":20,"rounds":[]}"#).expect("legacy");
        let legacy_page = super::parse_persistent_rounds_page(&legacy).expect("legacy page");
        assert_eq!(legacy_page.next_cursor, None);
        assert!(!legacy_page.has_more);
    }

    #[test]
    fn debug_observation_sessions_parse_and_stay_out_of_serial_subscriptions() {
        let value = parse_json(r#"{
            "sessions":[
                {"id":"serial-log-1","name":"COM18","path":"COM18","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"},
                {"id":"dbg-1","devSessionId":"dbg-1","channelId":"dbg-1:debug","source":"debug","sessionType":"debug","name":"dbg-1","projectKey":"p","project":"p","state":"open","generation":3,"deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":10},"cpuHalted":true,"link":{"state":"online","source":"openocd"},"occupancy":"busy","agent":"agent-alpha","owner":{"actor":"agent","agent":"agent-alpha"},"openedAt":10}
            ],
            "persistentSessions":[
                {"devSessionId":"ps_live","projectKey":"p","project":"demo","sessionType":"serial","role":"serial","name":"COM18","state":"open","presence":"online","live":true,"liveSessionId":"serial-log-1","path":"COM18","baudRate":115200}
            ],
            "debugSessions":[
                {"sessionId":"dbg-1","devSessionId":"dbg-1","channelId":"dbg-1:debug","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":3,"cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":10},"cpuHalted":true,"link":{"state":"online","source":"openocd"},"occupancy":"busy","agent":"agent-alpha","owner":{"actor":"agent","agent":"agent-alpha"},"openedAt":10}
            ]
        }"#).expect("json");
        let list = super::parse_sessions_value(&value).expect("parse");
        assert_eq!(list.len(), 2, "持久串口卡与只读 debug 会话各一条");
        assert_eq!(list[0].id, "serial-log-1");
        let debug_row = list.iter().find(|row| row.id == "dbg-1").expect("debug row");
        assert!(debug_row.is_debug());
        assert_eq!(debug_row.session_type, "debug");
        assert_eq!(debug_row.project, "p");
        assert_eq!(debug_row.state, "open");
        assert_eq!(debug_row.agent, "agent-alpha");
        assert_eq!(debug_row.opened_by, "agent");
        assert_eq!(debug_row.live_session_id, "", "debug 观测行不参与串口日志订阅");
        let info = debug_row.debug.as_ref().expect("debug info");
        assert_eq!(info.session_id, "dbg-1");
        assert_eq!(info.project_key, "p");
        assert_eq!(info.device_ref, "esp32s3:AA");
        assert_eq!(info.probe_ref, "usb-jtag:AA");
        assert_eq!(info.generation, 3);
        assert_eq!(info.cpu_state, "halted");
        assert!(info.cpu_halted);
        assert_eq!(info.link_state, "online");
        assert_eq!(info.occupancy, "busy");
        assert_eq!(info.agent, "agent-alpha");
        let summary = debug_row.endpoint();
        for part in ["esp32s3:AA", "usb-jtag:AA", "CPU 已暂停", "链路 在线", "占用 占用中", "Agent agent-alpha"] {
            assert!(summary.contains(part), "summary={summary} missing {part}");
        }
        let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
        assert_eq!(subscribe, vec!["serial-log-1".to_string()], "只订阅串口 live id，debug 行不进日志订阅");
        assert!(unsubscribe.is_empty());

        // 关闭后 debugSessions 为空：只剩持久串口卡，不再有 debug 行。
        let closed = parse_json(r#"{
            "sessions":[{"id":"serial-log-1","name":"COM18","path":"COM18","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"}],
            "persistentSessions":[{"devSessionId":"ps_live","projectKey":"p","project":"demo","sessionType":"serial","role":"serial","name":"COM18","state":"open","presence":"online","live":true,"liveSessionId":"serial-log-1","path":"COM18","baudRate":115200}],
            "debugSessions":[]
        }"#).expect("closed json");
        let closed_list = super::parse_sessions_value(&closed).expect("closed parse");
        assert_eq!(closed_list.len(), 1);
        assert!(!closed_list.iter().any(|row| row.is_debug()));

        // 旧 Host/桩只有合入 sessions 的 debug 行（没有 debugSessions 数组）时也从行解析。
        let fallback = parse_json(r#"{
            "sessions":[
                {"id":"dbg-2","devSessionId":"dbg-2","channelId":"dbg-2:debug","source":"debug","sessionType":"debug","name":"dbg-2","projectKey":"p","project":"p","state":"open","generation":1,"deviceRef":"esp32s3:BB","probeRef":"usb-jtag:BB","cpu":{"state":"running","halted":false},"cpuHalted":false,"link":{"state":"online"},"occupancy":"idle","agent":"agent-beta","owner":{"actor":"agent","agent":"agent-beta"}}
            ]
        }"#).expect("fallback json");
        let fallback_list = super::parse_sessions_value(&fallback).expect("fallback parse");
        assert_eq!(fallback_list.len(), 1);
        assert_eq!(fallback_list[0].debug.as_ref().map(|info| info.device_ref.as_str()), Some("esp32s3:BB"));
        assert!(super::plan_subscriptions(&[], &fallback_list).0.is_empty());
    }

    #[test]
    fn debug_session_open_offline_keeps_lifecycle_and_marks_stale_cpu_independently() {
        // open 生命周期与 link.state 分离：链路离线/stale 不得把 session 写成 closed；
        // presence 只跟 link.state，summary 用独立的 `陈旧` + `CPU 未知`，不把 lastKnownState 当当前读数。
        let offline = parse_json(r#"{
            "sessionId":"dbg-1","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
            "state":"open","generation":4,
            "cpu":{"state":"unknown","halted":false,"source":"openocd","observedAt":10,"stale":true,"reason":"link-offline","lastKnownState":"halted","offlineObservedAt":20},
            "cpuHalted":false,
            "link":{"state":"offline","source":"openocd","reason":"device-lost","observedAt":20},
            "stale":true,"occupancy":"busy","agent":"agent-alpha",
            "owner":{"actor":"agent","agent":"agent-alpha"}
        }"#).expect("offline debug json");
        let row = super::parse_debug_session(&offline).expect("offline debug row");
        assert_eq!(row.state, "open", "link 离线不关闭会话生命周期");
        assert_eq!(row.presence, "offline", "presence 跟 link.state，不跟 open 映射");
        assert!(!row.online(), "open+offline 不得被当成在线");
        let info = row.debug.as_ref().expect("debug info");
        assert_eq!(info.link_state, "offline");
        assert_eq!(info.cpu_state, "unknown");
        assert!(info.cpu_stale, "CPU 观测被标 stale");
        assert!(info.stale, "观测投影 stale");
        assert!(info.stale_marker(), "stale 独立标记生效");
        assert!(!info.cpu_halted, "stale 观测不得冒充已暂停");
        let summary = row.endpoint();
        for part in ["CPU 未知", "链路 离线", "陈旧", "esp32s3:AA", "Agent agent-alpha"] {
            assert!(summary.contains(part), "summary={summary} missing {part}");
        }
        assert!(!summary.contains("CPU 已暂停"), "不得把 lastKnownState 当当前事实: {summary}");
        assert!(!summary.contains("halted"), "不得泄漏 lastKnownState 原文: {summary}");
    }

    #[test]
    fn debug_session_first_replug_clears_stale_and_restores_link_online_without_closing_session() {
        let offline = parse_json(r#"{
            "sessionId":"dbg-1","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
            "state":"open","generation":5,
            "cpu":{"state":"unknown","halted":false,"source":"openocd","observedAt":10,"stale":true,"reason":"link-offline","lastKnownState":"running","offlineObservedAt":20},
            "cpuHalted":false,
            "link":{"state":"offline","source":"openocd","reason":"device-lost","observedAt":20},
            "stale":true,"occupancy":"busy","agent":"agent-alpha",
            "owner":{"actor":"agent","agent":"agent-alpha"}
        }"#).expect("offline debug json");
        let before = super::parse_debug_session(&offline).expect("offline debug row");
        assert_eq!(before.state, "open");
        assert_eq!(before.presence, "offline");
        assert!(before.debug.as_ref().expect("info").stale_marker());
        assert!(before.endpoint().contains("陈旧"));
        assert!(before.endpoint().contains("CPU 未知"));

        // 首次重插：Host 在线恢复后重建核观测并清除 stale/lastKnownState，session 仍保持 open。
        let replug = parse_json(r#"{
            "sessionId":"dbg-1","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
            "state":"open","generation":5,
            "cpu":{"state":"running","halted":false,"source":"openocd","observedAt":30},
            "cpuHalted":false,
            "link":{"state":"online","source":"openocd","observedAt":30},
            "stale":false,"occupancy":"busy","agent":"agent-alpha",
            "owner":{"actor":"agent","agent":"agent-alpha"}
        }"#).expect("replug debug json");
        let after = super::parse_debug_session(&replug).expect("replug debug row");
        assert_eq!(after.state, "open", "重插不改变会话 open 生命周期");
        assert_eq!(after.presence, "online", "重插后 presence 随 link.state 在线");
        assert!(after.online());
        let info = after.debug.as_ref().expect("replug info");
        assert_eq!(info.link_state, "online");
        assert!(!info.cpu_stale);
        assert!(!info.stale);
        assert!(!info.stale_marker(), "重插后陈旧标记清除");
        let summary = after.endpoint();
        for part in ["CPU running", "链路 在线", "占用 占用中"] {
            assert!(summary.contains(part), "summary={summary} missing {part}");
        }
        assert!(!summary.contains("陈旧"), "summary={summary}");
        assert!(!summary.contains("CPU 未知"), "summary={summary}");
    }

    #[test]
    fn persistent_overlay_serial_then_debug_keeps_serial_identity_and_debug_projection() {
        let value = parse_json(r#"{
            "sessions":[
                {"id":"serial-log-1","name":"COM18","path":"COM18","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"}
            ],
            "persistentSessions":[
                {"devSessionId":"ps_shared","projectKey":"p","project":"demo","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"serial","role":"serial","channelRoles":["serial","debug"],"targetDeviceId":"esp32s3:AA","name":"COM18","objectName":"ESP32-S3","state":"open","presence":"online","live":true,"connected":true,"channelId":"serial-log-1:serial","liveSessionId":"serial-log-1","liveRoundId":"run_serial","activeRoundId":"run_serial","latestRoundId":"run_debug","roundCount":2,"runIds":["run_serial","run_debug"],"generation":1,"interrupted":false,"gapCount":0,"path":"COM18","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001\\A","createdAt":1000,"updatedAt":2000,"lastOpenedAt":1500}
            ],
            "debugSessions":[
                {"sessionId":"dbg-1","devSessionId":"ps_shared","channelId":"dbg-1:debug","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":3,"cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":10},"cpuHalted":true,"link":{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"},"occupancy":"busy","agent":"agent-alpha","owner":{"actor":"agent","kind":"mcp","agent":"agent-alpha","clientId":7},"openedAt":10}
            ]
        }"#).expect("json");
        let list = super::parse_sessions_value(&value).expect("parse");
        assert_eq!(list.len(), 2, "串口卡与独立 Debug 观测行都必须保留");
        let serial = list.iter().find(|row| row.id == "serial-log-1").expect("serial card");
        assert_eq!(serial.session_type, "serial");
        assert_eq!(serial.dev_session_id, "ps_shared");
        assert_eq!(serial.live_session_id, "serial-log-1");
        assert_eq!(serial.path, "COM18");
        assert_eq!(serial.stable_id, "USB\\VID_303A&PID_1001\\A");
        assert!(serial.debug.is_none());
        let debug = list.iter().find(|row| row.id == "dbg-1").expect("debug row");
        assert_eq!(debug.session_type, "debug");
        assert!(debug.is_debug());
        let info = debug.debug.as_ref().expect("debug info");
        assert_eq!(info.session_id, "dbg-1");
        assert_eq!(info.device_ref, "esp32s3:AA");
        assert_eq!(info.probe_ref, "usb-jtag:AA");
        let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
        assert_eq!(subscribe, vec!["serial-log-1".to_string()], "只订阅串口 live id");
        assert!(unsubscribe.is_empty());
        let (subscribe, unsubscribe) = super::plan_subscriptions(&["dbg-1".to_string()], &list);
        assert_eq!(subscribe, vec!["serial-log-1".to_string()], "旧 Debug 订阅不得保留");
        assert_eq!(unsubscribe, vec!["dbg-1".to_string()], "Debug 运行期 id 不得作为串口日志订阅");
    }

    #[test]
    fn persistent_overlay_pure_debug_card_keeps_debug_projection_and_no_serial_subscription() {
        let value = parse_json(r#"{
            "sessions":[],
            "persistentSessions":[
                {"devSessionId":"ps_debug","projectKey":"p","project":"demo","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"debug","role":"debug","channelRoles":["debug"],"targetDeviceId":"esp32s3:AA","sessionId":"dbg-1","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","deviceId":"esp32s3:AA","name":"dbg-1","objectName":"esp32s3:AA","state":"open","presence":"online","live":true,"connected":true,"channelId":"dbg-1:debug","liveSessionId":"dbg-1","activeRoundId":"run_debug","latestRoundId":"run_debug","roundCount":1,"generation":3,"cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":10},"cpuHalted":true,"link":{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"},"occupancy":"busy","agent":"agent-alpha","owner":{"actor":"agent","kind":"mcp","agent":"agent-alpha","clientId":7},"createdAt":10,"updatedAt":10,"lastOpenedAt":10}
            ],
            "debugSessions":[
                {"sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"p","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":3,"cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":10},"cpuHalted":true,"link":{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"},"occupancy":"busy","agent":"agent-alpha","owner":{"actor":"agent","kind":"mcp","agent":"agent-alpha","clientId":7},"openedAt":10}
            ]
        }"#).expect("json");
        let list = super::parse_sessions_value(&value).expect("parse");
        assert_eq!(list.len(), 1, "同 id 的 Debug 持久卡与观测行去重为一条");
        let row = &list[0];
        assert_eq!(row.id, "dbg-1");
        assert_eq!(row.session_type, "debug");
        assert_eq!(row.dev_session_id, "ps_debug");
        assert!(row.is_debug());
        let info = row.debug.as_ref().expect("纯 Debug 持久卡必须保留 DebugSessionInfo");
        assert_eq!(info.session_id, "dbg-1");
        assert_eq!(info.device_ref, "esp32s3:AA");
        assert_eq!(info.probe_ref, "usb-jtag:AA");
        assert_eq!(info.cpu_state, "halted");
        assert!(info.cpu_halted);
        assert_eq!(info.link_state, "online");
        assert_eq!(info.occupancy, "busy");
        assert_eq!(info.agent, "agent-alpha");
        let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
        assert!(subscribe.is_empty(), "纯 Debug 不得触发串口日志订阅");
        assert!(unsubscribe.is_empty());
    }

    #[test]
    fn persistent_overlay_debug_closed_then_serial_projects_serial_identity_path_and_subscription() {
        let value = parse_json(r#"{
            "sessions":[
                {"id":"serial-log-1","name":"COM7","path":"COM7","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"}
            ],
            "persistentSessions":[
                {"devSessionId":"ps_debug_then_serial","projectKey":"p","project":"demo","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"serial","role":"serial","channelRoles":["debug","serial"],"targetDeviceId":"esp32s3:AA","name":"COM7","objectName":"COM7","state":"open","presence":"online","live":true,"connected":true,"channelId":"serial-log-1:serial","liveSessionId":"serial-log-1","activeRoundId":"run_serial","latestRoundId":"run_serial","roundCount":2,"runIds":["run_debug","run_serial"],"generation":1,"interrupted":false,"gapCount":0,"path":"COM7","baudRate":115200,"stableId":"USB\\VID_303A&PID_1001\\A","createdAt":1000,"updatedAt":2000,"lastOpenedAt":1500}
            ],
            "debugSessions":[]
        }"#).expect("json");
        let list = super::parse_sessions_value(&value).expect("parse");
        assert_eq!(list.len(), 1);
        let row = &list[0];
        assert_eq!(row.id, "serial-log-1");
        assert_eq!(row.session_type, "serial");
        assert_eq!(row.path, "COM7");
        assert_eq!(row.stable_id, "USB\\VID_303A&PID_1001\\A");
        assert_eq!(row.live_session_id, "serial-log-1");
        assert!(row.debug.is_none());
        let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
        assert_eq!(subscribe, vec!["serial-log-1".to_string()], "先 Debug 后串口仍按串口 live id 订阅");
        assert!(unsubscribe.is_empty());
        let (subscribe, unsubscribe) = super::plan_subscriptions(&["serial-log-1".to_string()], &list);
        assert!(subscribe.is_empty(), "已订阅串口 id 不重复订阅");
        assert!(unsubscribe.is_empty());
    }

    #[test]
    fn debug_takeover_request_params_keep_same_retry_key_and_differ_across_windows() {
        let first = super::debug_takeover_params("acquire", "p", "dbg-1", 2, 1001);
        let retry = super::debug_takeover_params("acquire", "p", "dbg-1", 2, 1001);
        assert_eq!(first, retry, "同一次待决动作重试必须沿用原 requestId/key");
        assert!(first.contains("\"requestId\":\"window-takeover-1001-acquire-2\""), "first={first}");
        let other_window = super::debug_takeover_params("acquire", "p", "dbg-1", 2, 2002);
        assert_ne!(first, other_window, "跨窗口的新动作必须使用不同 requestId/key");
        assert!(other_window.contains("\"requestId\":\"window-takeover-2002-acquire-2\""), "other={other_window}");
        let other_action = super::debug_takeover_params("acquire", "p", "dbg-1", 2, 1002);
        assert_ne!(first, other_action, "同一窗口的新动作必须使用不同 requestId/key");
    }

    #[test]
    fn debug_takeover_extended_params_serialize_only_present_optional_fields() {
        let acquire = super::debug_takeover_params_with_options(
            "acquire",
            "demo",
            "dbg-1",
            2,
            101,
            &crate::debug_takeover::DebugTakeoverOptions {
                measurement_point: Some("TP12 / UART_TX".into()),
                measurement_intent: Some("确认初始化寄存器".into()),
                ..Default::default()
            },
        );
        let parsed = parse_json(&acquire).expect("acquire json");
        assert_eq!(parsed.get("op").and_then(Json::as_str), Some("acquire"));
        assert_eq!(parsed.get("measurementPoint").and_then(Json::as_str), Some("TP12 / UART_TX"));
        assert_eq!(parsed.get("measurementIntent").and_then(Json::as_str), Some("确认初始化寄存器"));
        assert!(parsed.get("address").is_none());
        assert!(parsed.get("length").is_none());
        assert!(parsed.get("waitTimeoutMs").is_none());

        let temp_bp = super::debug_takeover_params_with_options(
            "breakpoint_temp_set",
            "demo",
            "dbg-1",
            2,
            102,
            &crate::debug_takeover::DebugTakeoverOptions {
                address: Some("0x403c8ab8".into()),
                length: Some(4),
                ..Default::default()
            },
        );
        let parsed = parse_json(&temp_bp).expect("bp json");
        assert_eq!(parsed.get("op").and_then(Json::as_str), Some("breakpoint_temp_set"));
        assert_eq!(parsed.get("address").and_then(Json::as_str), Some("0x403c8ab8"));
        assert_eq!(parsed.get("length").and_then(Json::as_f64), Some(4.0));

        let run_bp = super::debug_takeover_params_with_options(
            "run_to_breakpoint",
            "demo",
            "dbg-1",
            2,
            103,
            &crate::debug_takeover::DebugTakeoverOptions {
                address: Some("0x403c8ab8".into()),
                length: Some(2),
                wait_timeout_ms: Some(1500),
                ..Default::default()
            },
        );
        let parsed = parse_json(&run_bp).expect("run json");
        assert_eq!(parsed.get("op").and_then(Json::as_str), Some("run_to_breakpoint"));
        assert_eq!(parsed.get("address").and_then(Json::as_str), Some("0x403c8ab8"));
        assert_eq!(parsed.get("length").and_then(Json::as_f64), Some(2.0));
        assert_eq!(parsed.get("waitTimeoutMs").and_then(Json::as_f64), Some(1500.0));

        let release = super::debug_takeover_params_with_options(
            "release",
            "demo",
            "dbg-1",
            2,
            104,
            &crate::debug_takeover::DebugTakeoverOptions {
                handoff_id: Some("handoff-dbg-1-g2-1".into()),
                measurement_point: Some("TP12".into()),
                measurement_intent: Some("核对波形".into()),
                ..Default::default()
            },
        );
        let parsed = parse_json(&release).expect("release json");
        assert_eq!(parsed.get("op").and_then(Json::as_str), Some("release"));
        assert_eq!(parsed.get("handoffId").and_then(Json::as_str), Some("handoff-dbg-1-g2-1"));
        assert_eq!(parsed.get("measurementPoint").and_then(Json::as_str), Some("TP12"));
        assert_eq!(parsed.get("measurementIntent").and_then(Json::as_str), Some("核对波形"));
    }

    #[test]
    fn parse_debug_observation_preserves_handoff_id_and_measurement_metadata() {
        let json = parse_json(r#"{
            "observation":{
                "sessionId":"dbg-1",
                "projectKey":"demo",
                "deviceRef":"esp32s3:AA",
                "probeRef":"usb-jtag:AA",
                "state":"open",
                "generation":2,
                "cpu":{"state":"halted","halted":true,"source":"openocd"},
                "link":{"state":"online"},
                "occupancy":"busy",
                "agent":"agent-alpha",
                "takeover":{
                    "active":true,
                    "actor":"human",
                    "kind":"shell",
                    "sessionId":"dbg-1",
                    "generation":2,
                    "handoffId":"handoff-dbg-1-g2-1",
                    "measurement":{"point":"TP12 / UART_TX","intent":"测波特率分频"},
                    "acquiredAt":100
                }
            }
        }"#).expect("obs json");
        let obs = super::parse_debug_observation(&json).expect("parsed obs");
        let takeover = obs.takeover.expect("takeover");
        assert_eq!(takeover.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(takeover.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(takeover.measurement_intent.as_deref(), Some("测波特率分频"));
    }

    const PURE_DEBUG_PERSISTENT_NO_TAKEOVER: &str = r#"{
        "devSessionId":"ps_debug","projectKey":"p","project":"p","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"debug","role":"debug","channelRoles":["debug"],"targetDeviceId":"esp32s3:AA","sessionId":"dbg-1","deviceId":"esp32s3:AA","probeRef":"usb-jtag:AA","deviceRef":"esp32s3:AA","name":"dbg-1","objectName":"esp32s3:AA","state":"open","presence":"online","live":true,"connected":true,"channelId":"dbg-1:debug","liveSessionId":"dbg-1","activeRoundId":"run_debug","latestRoundId":"run_debug","roundCount":1,"generation":2,"cpu":{"state":"running","halted":false,"source":"openocd","observedAt":1},"cpuHalted":false,"link":{"state":"online"},"occupancy":"idle","agent":"agent-stale","owner":{"actor":"agent","agent":"agent-stale"},"createdAt":10,"updatedAt":10,"lastOpenedAt":10
    }"#;

    #[test]
    fn persistent_pure_debug_dual_list_uses_authoritative_takeover_and_keeps_identity_across_refresh_reopen() {
        // 纯 Debug 持久卡先以 liveSessionId=dbg-1 建行；同 ID 同代次的权威 debugSessions
        // 必须覆盖实时观测（含 takeover），同时保留持久卡身份字段，不得重复建行。
        let active = parse_json(&format!(r#"{{
            "sessions":[],
            "persistentSessions":[{PURE_DEBUG_PERSISTENT_NO_TAKEOVER}],
            "debugSessions":[{{
                "sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"p",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":2,
                "cpu":{{"state":"halted","halted":true,"source":"openocd","observedAt":10}},"cpuHalted":true,
                "link":{{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"}},
                "occupancy":"busy","agent":"agent-alpha","owner":{{"actor":"agent","kind":"mcp","agent":"agent-alpha","clientId":7}},
                "takeover":{{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"acquiredAt":10}},
                "openedAt":10
            }}]
        }}"#)).expect("active dual list json");
        for pass in ["首次解析", "刷新重解析"] {
            let list = super::parse_sessions_value(&active).expect("active parse");
            assert_eq!(list.len(), 1, "{pass}: 同 ID 不得重复建行");
            let row = &list[0];
            assert_eq!(row.id, "dbg-1");
            assert_eq!(row.session_type, "debug");
            assert_eq!(row.dev_session_id, "ps_debug", "{pass}: 保留持久卡身份");
            assert_eq!(row.live_session_id, "dbg-1");
            assert_eq!(row.round_count, 1, "{pass}: 保留持久轮次元数据");
            assert_eq!(row.active_round_id, "run_debug");
            assert_eq!(row.object_name, "esp32s3:AA");
            assert!(row.is_default);
            assert_eq!(row.agent, "agent-alpha", "{pass}: 权威实时观测覆盖旧持久投影");
            let info = row.debug.as_ref().expect("debug info");
            assert_eq!(info.generation, 2);
            assert_eq!(info.cpu_state, "halted", "{pass}: 权威 CPU 观测生效");
            assert!(info.cpu_halted);
            assert_eq!(info.occupancy, "busy");
            assert!(info.takeover_active(), "{pass}: 界面必须拿到已接管标识与交还入口");
            let takeover = info.takeover.as_ref().expect("takeover");
            assert_eq!(takeover.actor, "human");
            assert_eq!(takeover.kind, "shell");
            assert_eq!(takeover.generation, 2);
            let (subscribe, unsubscribe) = super::plan_subscriptions(&[], &list);
            assert!(subscribe.is_empty());
            assert!(unsubscribe.is_empty());
        }

        // 交还后 Host 权威观测 takeover=null：刷新只回到只读，不残留已接管/交还入口。
        let released = parse_json(&format!(r#"{{
            "sessions":[],
            "persistentSessions":[{PURE_DEBUG_PERSISTENT_NO_TAKEOVER}],
            "debugSessions":[{{
                "sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"p",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":2,
                "cpu":{{"state":"running","halted":false,"source":"openocd","observedAt":20}},"cpuHalted":false,
                "link":{{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"}},
                "occupancy":"busy","agent":"agent-alpha","takeover":null,"openedAt":10
            }}]
        }}"#)).expect("released dual list json");
        let list = super::parse_sessions_value(&released).expect("released parse");
        assert_eq!(list.len(), 1, "交还后仍只有一条持久卡行");
        let row = &list[0];
        assert_eq!(row.id, "dbg-1");
        assert_eq!(row.dev_session_id, "ps_debug");
        let info = row.debug.as_ref().expect("debug info");
        assert!(!info.takeover_active(), "交还后回只读");
        assert!(info.takeover.is_none());
        assert_eq!(info.cpu_state, "running");

        // 重开同一持久对象的新会话（新 liveSessionId + 新代次）：保留同一 devSessionId 的
        // 持久卡身份并应用新会话的接管；不得套用旧代次 id/接管。
        let reopened = parse_json(r#"{
            "sessions":[],
            "persistentSessions":[{
                "devSessionId":"ps_debug","projectKey":"p","project":"p","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"debug","role":"debug","channelRoles":["debug"],"targetDeviceId":"esp32s3:AA","sessionId":"dbg-2","deviceId":"esp32s3:AA","probeRef":"usb-jtag:AA","deviceRef":"esp32s3:AA","name":"dbg-2","objectName":"esp32s3:AA","state":"open","presence":"online","live":true,"connected":true,"channelId":"dbg-2:debug","liveSessionId":"dbg-2","activeRoundId":"run_debug_2","latestRoundId":"run_debug_2","roundCount":2,"generation":3,"cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":30},"cpuHalted":true,"link":{"state":"online"},"occupancy":"idle","agent":"agent-stale","owner":{"actor":"agent","agent":"agent-stale"},"createdAt":10,"updatedAt":30,"lastOpenedAt":30
            }],
            "debugSessions":[{
                "sessionId":"dbg-2","devSessionId":"ps_debug","channelId":"dbg-2:debug","projectKey":"p",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":3,
                "cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":30},"cpuHalted":true,
                "link":{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"},
                "occupancy":"busy","agent":"agent-beta","owner":{"actor":"agent","kind":"mcp","agent":"agent-beta","clientId":8},
                "takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-2","generation":3,"acquiredAt":30},
                "openedAt":30
            }]
        }"#).expect("reopened dual list json");
        let list = super::parse_sessions_value(&reopened).expect("reopened parse");
        assert_eq!(list.len(), 1, "重开后同一持久对象仍只一条行");
        let row = &list[0];
        assert_eq!(row.id, "dbg-2");
        assert_eq!(row.dev_session_id, "ps_debug");
        assert_eq!(row.round_count, 2);
        assert_eq!(row.active_round_id, "run_debug_2");
        let info = row.debug.as_ref().expect("debug info");
        assert_eq!(info.session_id, "dbg-2");
        assert_eq!(info.generation, 3);
        assert!(info.takeover_active(), "重开新代次的权威接管可见");
    }

    #[test]
    fn persistent_pure_debug_dual_list_never_applies_cross_generation_takeover() {
        // 持久卡 gen2 与实时行 gen3 同 ID 时不是同一运行会话代次：禁止跨代套用接管，
        // 仍保留持久行与持久身份、不生成重复行。
        let value = parse_json(r#"{
            "sessions":[],
            "persistentSessions":[{
                "devSessionId":"ps_debug","projectKey":"p","project":"p","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"debug","role":"debug","channelRoles":["debug"],"targetDeviceId":"esp32s3:AA","sessionId":"dbg-1","deviceId":"esp32s3:AA","probeRef":"usb-jtag:AA","deviceRef":"esp32s3:AA","name":"dbg-1","objectName":"esp32s3:AA","state":"open","presence":"online","live":true,"connected":true,"channelId":"dbg-1:debug","liveSessionId":"dbg-1","activeRoundId":"run_debug","latestRoundId":"run_debug","roundCount":1,"generation":2,"cpu":{"state":"running","halted":false,"source":"openocd","observedAt":1},"cpuHalted":false,"link":{"state":"online"},"occupancy":"idle","agent":"agent-old","owner":{"actor":"agent","agent":"agent-old"},"createdAt":10,"updatedAt":10,"lastOpenedAt":10
            }],
            "debugSessions":[{
                "sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"p",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":3,
                "cpu":{"state":"halted","halted":true,"source":"openocd","observedAt":30},"cpuHalted":true,
                "link":{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"},
                "occupancy":"busy","agent":"agent-beta","owner":{"actor":"agent","kind":"mcp","agent":"agent-beta","clientId":8},
                "takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":3,"acquiredAt":30},
                "openedAt":30
            }]
        }"#).expect("cross-gen dual list json");
        let list = super::parse_sessions_value(&value).expect("cross-gen parse");
        assert_eq!(list.len(), 1, "跨代同 ID 不得重复行");
        let row = &list[0];
        assert_eq!(row.id, "dbg-1");
        assert_eq!(row.dev_session_id, "ps_debug");
        let info = row.debug.as_ref().expect("debug info");
        assert_eq!(info.generation, 2, "不套用其它代次的观测");
        assert!(info.takeover.is_none(), "不套用其它代次的接管");
        assert!(!info.takeover_active());

        // 即使同一观测内携带错配代次的 takeover 摘要也拒绝套用。
        let mismatched = parse_json(r#"{
            "sessions":[],
            "persistentSessions":[],
            "debugSessions":[{
                "sessionId":"dbg-9","devSessionId":"ps_debug","channelId":"dbg-9:debug","projectKey":"p",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":4,
                "cpu":{"state":"halted","halted":true},"cpuHalted":true,"link":{"state":"online"},
                "occupancy":"busy","agent":"agent-beta",
                "takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-9","generation":3,"acquiredAt":30},
                "openedAt":30
            }]
        }"#).expect("mismatched takeover json");
        let list = super::parse_sessions_value(&mismatched).expect("mismatched parse");
        let info = list[0].debug.as_ref().expect("debug info");
        assert_eq!(info.generation, 4);
        assert!(info.takeover.is_none(), "takeover 代次与观测代次不一致不得保留");
        assert!(!info.takeover_active());
    }


    fn accepted_operations_observation(takeover_extra: &str, link: &str, stale: bool, cpu_stale: bool) -> DebugSessionInfo {
        let takeover = if takeover_extra.is_empty() {
            r#""takeover":{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"acquiredAt":10}"#.to_string()
        } else {
            format!(r#""takeover":{{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"acquiredAt":10,{takeover_extra}}}"#)
        };
        let json = parse_json(&format!(
            r#"{{"observation":{{"sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":2,"cpu":{{"state":"halted","halted":true,"source":"openocd","stale":{cpu_stale}}},"cpuHalted":true,"link":{{"state":"{link}"}},"stale":{stale},"occupancy":"busy","agent":"agent-alpha",{takeover}}}}}"#
        )).expect("accepted operations observation json");
        parse_debug_observation(&json).expect("parsed observation")
    }

    #[test]
    fn accepted_operations_pending_and_settled_verdicts_require_verifiable_evidence() {
        use super::AcceptedOperationsVerdict;

        // 已接受操作未结算：明确报待完成，不报静稳。
        let pending = accepted_operations_observation(
            r#""settled":false,"acceptedOperations":{"state":"pending","settled":false,"pending":1,"observedAt":100,"source":"host-accepted-operation-ledger","unsettled":[{"kind":"serial.write"}]}"#,
            "online",
            false,
            false,
        );
        assert_eq!(pending.accepted_operations_verdict(), AcceptedOperationsVerdict::Pending);
        assert!(pending.takeover.as_ref().unwrap().accepted_operations.is_pending());
        assert!(!pending.takeover.as_ref().unwrap().accepted_operations.is_verifiably_settled());

        // 全部结算且有新鲜可核验证据：才允许静稳。
        let settled = accepted_operations_observation(
            r#""settled":true,"acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger","unsettled":[]}"#,
            "online",
            false,
            false,
        );
        assert_eq!(settled.accepted_operations_verdict(), AcceptedOperationsVerdict::Settled);
        assert!(settled.takeover.as_ref().unwrap().accepted_operations.is_verifiably_settled());
        assert_eq!(settled.takeover.as_ref().unwrap().accepted_operations.pending, Some(0));

        // 仅本地驱动写回调确认：不得宣称“已静稳”，单独归为“传输已确认”。
        let transport_confirmed = accepted_operations_observation(
            r#""settled":true,"acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger","evidence":"transport-confirmed","unsettled":[]}"#,
            "online",
            false,
            false,
        );
        assert_eq!(transport_confirmed.accepted_operations_verdict(), AcceptedOperationsVerdict::TransportConfirmed);
        assert!(transport_confirmed.takeover.as_ref().unwrap().accepted_operations.is_verifiably_settled());

        // 只有设备级完成证据才允许“已静稳”。
        let device_executed = accepted_operations_observation(
            r#""settled":true,"acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger","evidence":"device-executed","unsettled":[]}"#,
            "online",
            false,
            false,
        );
        assert_eq!(device_executed.accepted_operations_verdict(), AcceptedOperationsVerdict::Settled);
    }

    #[test]
    fn accepted_operations_missing_stale_offline_or_unknown_never_claims_settled() {
        use super::AcceptedOperationsVerdict;

        // 旧版 Host 无 acceptedOperations 字段：按未知处理，不得静稳。
        let legacy = accepted_operations_observation("", "online", false, false);
        assert_eq!(legacy.accepted_operations_verdict(), AcceptedOperationsVerdict::Unknown);
        assert_eq!(legacy.takeover.as_ref().unwrap().accepted_operations.state, "unknown");
        assert!(!legacy.takeover.as_ref().unwrap().accepted_operations.is_verifiably_settled());

        // 字段存在但状态未知或证据缺失（source / observedAt / pending）：不得静稳。
        for extra in [
            r#""acceptedOperations":{"state":"unknown","settled":null,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger"}"#,
            r#""acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":""}"#,
            r#""acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":0,"source":"host-accepted-operation-ledger"}"#,
            r#""acceptedOperations":{"state":"settled","settled":true,"pending":0,"source":"host-accepted-operation-ledger"}"#,
            r#""acceptedOperations":{"state":"settled","settled":true,"pending":null,"observedAt":100,"source":"host-accepted-operation-ledger"}"#,
            // P2：settled 缺失或为 null 时即使其余字段齐全也不得判静稳。
            r#""acceptedOperations":{"state":"settled","pending":0,"observedAt":100,"source":"host-accepted-operation-ledger"}"#,
            r#""acceptedOperations":{"state":"settled","settled":null,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger"}"#,
            // 未证实状态即使带未结算计数，也按未知处理而不是静稳/进行中。
            r#""acceptedOperations":{"state":"unknown","settled":null,"pending":1,"observedAt":100,"source":"host-accepted-operation-ledger","reason":"transport-confirmation-pending"}"#,
            // 未识别的完成证据级别不得冒充静稳。
            r#""acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger","evidence":"unsupported-level"}"#,
            r#""acceptedOperations":"settled""#,
        ] {
            let obs = accepted_operations_observation(extra, "online", false, false);
            assert_eq!(
                obs.accepted_operations_verdict(),
                AcceptedOperationsVerdict::Unknown,
                "extra={extra}"
            );
            assert!(!obs.takeover.as_ref().unwrap().accepted_operations.is_verifiably_settled(), "extra={extra}");
        }

        let settled_extra = r#""settled":true,"acceptedOperations":{"state":"settled","settled":true,"pending":0,"observedAt":100,"source":"host-accepted-operation-ledger","unsettled":[]}"#;
        // 离线：即使台账报 settled 也不得显示静稳。
        let offline = accepted_operations_observation(settled_extra, "offline", true, false);
        assert_eq!(offline.accepted_operations_verdict(), AcceptedOperationsVerdict::Unknown);
        // 观测陈旧：不得显示静稳。
        let stale = accepted_operations_observation(settled_extra, "online", true, false);
        assert_eq!(stale.accepted_operations_verdict(), AcceptedOperationsVerdict::Unknown);
        // CPU 观测陈旧：按陈旧口径不得显示静稳。
        let cpu_stale = accepted_operations_observation(settled_extra, "online", false, true);
        assert_eq!(cpu_stale.accepted_operations_verdict(), AcceptedOperationsVerdict::Unknown);
    }

    #[test]
    fn strip_ansi_matches_archive_osc_bel_and_st_semantics() {
        for raw in [
            "\x1b]0;title\x07OK",
            "\x1b]0;title\x1b\\OK",
            "\x1b]0;title\x07\x1b[31mOK\x1b[0m",
            "\x1b]0;title\x1b\\\x1b[32mOK\x1b[0m",
        ] {
            assert_eq!(strip_ansi(raw), "OK", "raw={raw:?}");
            let archive_plain: String = crate::log_model::ansi_segments(raw)
                .into_iter()
                .map(|(piece, _)| piece)
                .collect();
            assert_eq!(
                strip_ansi(raw),
                archive_plain,
                "实时剥离与归档解析必须同义: raw={raw:?}"
            );
        }
    }

}
