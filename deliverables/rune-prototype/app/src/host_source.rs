//! Host 回环 RPC 白名单、事件和日志订阅。
//! 数据源通过 `SKYLIGHT_SOURCE=host` 打开。隔离约定（R1）：
//! - 必须设置 `SKYLIGHT_HOME`（隔离 home）与 `SKYLIGHT_INSTANCE`（与隔离 Host 的 `--instance` 一致）；
//! - 只接受该 home 下 `.host-isolated.json` 标记所记录的 pid 对应的
//!   `skylight/host-<pid>-<token8>.json`；显式 `SKYLIGHT_DISCOVERY` 也必须在同一目录且 pid 一致；
//! - 不按修改时间挑「最新 discovery」；URL 只接受回环地址（127.0.0.1 / ::1）。

use rune::Waker;
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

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
        "serial.open", "serial.write", "serial.read", "serial.snapshot", "serial.wait", "serial.raw.read", "serial.flash",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "ssh.guard.get", "ssh.profiles.list", "ssh.hostkey.changes",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "ports.list",
        "projects.list", "projects.create",
];

/// B6：只读观测轮询间隔（与 Electron v1.3 `DEVICE_STATUS_POLL_MS` 同口径）。
const DEVICE_POLL_MS: u64 = 2000;

/// B5：`serial.flash` 的动作名（唯一调用点是 `flash_rpc`，带 `x-skylight-operation-id` 与取消重放）。
const FLASH_ACTION: &str = "serial.flash";

/// 客户端日志模型硬上限；snapshot 进入事件队列前也裁到这里，避免一次事件过大。
const MAX_SNAPSHOT_LINES: usize = 2000;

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
    /// 旧悬停卡「在线策略 / 稳定 ID」行：Host 的 `presencePolicy`（缺省 strict）与 `stableId`。
    pub presence_policy: String,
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
}

impl SessionInfo {
    pub fn endpoint(&self) -> String {
        if self.session_type == "ssh" {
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

/// R5 §5：`ports.list` 的单个端口（Host `serial-port-catalog.js` 形状的只读子集）。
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

/// 解析 `ports.list` 的 `value.ports`（无参数动作；只读枚举，不打开任何端口）。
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
    Pty(u64, crate::ssh::Frame),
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
    /// B5：`serial.flash` 的结果（原始工具信封 `{ok,...}` 或传输错误）。
    Flash { request_id: u64, outcome: FlashRpcOutcome },
    /// B6：`devices.list` 只读投影（壳专用；无任何调试动作调用）。
    DeviceList { json: Json, at: f64 },
    /// R5 §5：`ports.list` 的原始信封结果（只读端口目录）。
    Ports { request_id: u64, outcome: Result<Json, RpcFailure> },
    /// 项目注册表列表结果（壳专用 `projects.list`）。
    ProjectsList { request_id: u64, outcome: Result<Vec<ProjectInfo>, RpcFailure> },
    /// 项目创建结果（壳专用 `projects.create`）。
    ProjectCreated { request_id: u64, outcome: Result<ProjectInfo, RpcFailure> },
    /// B6：某匹配设备的 `devices.state` 只读投影（含 `recent`）。
    DeviceState { device_id: String, json: Json, at: f64 },
    /// B6：单设备状态读取失败（保留上一拍数据并提示）。
    DeviceStateError { device_id: String, message: String, at: f64 },
    /// B6：设备列表轮询失败（保留上一拍数据并提示）。
    DevicePollError { message: String, at: f64 },
    /// B6：历史/归档只读请求的结果。
    B6 { request_id: u64, outcome: B6Outcome },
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

/// B5：一次烧录请求。`params` 是 `serial.flash` 的完整参数对象 JSON（由 `flash` 模块构造）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlashRequest {
    pub request_id: u64,
    pub action: String,
    pub params: String,
    pub operation_id: String,
}

/// B5：烧录请求的终态。`Result` 携带 Host 原样的 `{ok,...}` 信封；`cancelled` 表示经由取消后的重放取回。
#[derive(Debug)]
pub enum FlashRpcOutcome {
    Result { json: Json, status: u16, cancelled: bool },
    Transport(String),
}

/// B6：Host 信封 `{ok:false,error:{code,message}}` 或传输失败的结构化错误。
#[derive(Debug, Clone, PartialEq)]
pub struct RpcFailure {
    pub code: String,
    pub message: String,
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

/// B2/B5：会话控制与烧录命令。烧录走独立的单槽线程，不阻塞输入/会话命令。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HostCommand {
    Ssh(String, crate::ssh::Op),
    Serial(String, crate::serial::Op),
    Activate(Option<String>),
    Rename { session_id: String, name: String },
    Close { session_id: String },
    Retry { session_id: String },
    Flash(FlashRequest),
    FlashCancel(u64),
    /// B6：历史/归档只读请求（经独立单槽线程，不阻塞输入/会话命令）。
    B6(B6Request),
    /// R5 §5：新建会话打开期间的端口目录轮询（只读 `ports.list`，独立线程）。
    PortsList { request_id: u64 },
    /// 项目注册表查询与创建（壳专用，经独立单槽线程，不阻塞会话命令）。
    ProjectsList { request_id: u64 },
    ProjectCreate { request_id: u64, name: String, folders: Vec<String> },
}

#[derive(Clone, Debug)]
struct Endpoint {
    host: String,
    port: u16,
    token: String,
}

type SharedEndpoint = Arc<Mutex<Option<Endpoint>>>;

/// B5：在飞烧录请求的取消开关与连接句柄。取消 = 断开 HTTP 连接（Host 的取消通道），
/// 由 Host 按 `finish` 策略在安全点收尾；随后用同一 operationId 重放取回终态。
struct FlashControl {
    request_id: AtomicU64,
    cancelled: AtomicBool,
    stream: Mutex<Option<TcpStream>>,
}

impl FlashControl {
    fn new() -> Self {
        Self {
            request_id: AtomicU64::new(0),
            cancelled: AtomicBool::new(false),
            stream: Mutex::new(None),
        }
    }

    fn begin(&self, request_id: u64) {
        self.request_id.store(request_id, Ordering::SeqCst);
        self.cancelled.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.stream.lock() {
            *guard = None;
        }
    }

    fn is_current(&self, request_id: u64) -> bool {
        self.request_id.load(Ordering::SeqCst) == request_id
    }

    fn is_cancelled(&self, request_id: u64) -> bool {
        self.is_current(request_id) && self.cancelled.load(Ordering::SeqCst)
    }

    fn attach(&self, stream: &TcpStream, request_id: u64) -> bool {
        if !self.is_current(request_id) {
            return false;
        }
        let clone = stream.try_clone().ok();
        if let Ok(mut guard) = self.stream.lock() {
            *guard = clone;
        }
        if self.cancelled.load(Ordering::SeqCst) {
            self.shutdown_stream();
            return false;
        }
        true
    }

    fn clear(&self, request_id: u64) {
        if self.is_current(request_id) {
            if let Ok(mut guard) = self.stream.lock() {
                *guard = None;
            }
        }
    }

    fn cancel(&self, request_id: u64) -> bool {
        if !self.is_current(request_id) {
            return false;
        }
        self.cancelled.store(true, Ordering::SeqCst);
        self.shutdown_stream();
        true
    }

    fn shutdown_stream(&self) {
        if let Ok(mut guard) = self.stream.lock() {
            if let Some(stream) = guard.take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
    }
}

/// 后台启动 Host 数据面（含多会话订阅与会话控制命令）；数据通过有界 `tx` 回传。
pub fn spawn(
    discovery: Option<String>,
    tx: SyncSender<HostEvent>,
    waker: Waker,
    commands: Receiver<HostCommand>,
) {
    spawn_with_commands(DiscoverySource::Legacy { explicit: discovery }, tx, waker, Some(commands));
}

/// B1/B2：生产入口的生命周期模块已经把 discovery 解析/校验完（hello + /health + 发现文件），
/// 这里直接用固定地址连数据面；不再要求 `SKYLIGHT_HOME`/隔离标记。
pub(crate) fn spawn_resolved(
    url: String,
    token: String,
    pid: u32,
    tx: SyncSender<HostEvent>,
    waker: Waker,
    commands: Receiver<HostCommand>,
) {
    spawn_with_commands(
        DiscoverySource::Fixed(Discovery { url, token, pid }),
        tx,
        waker,
        Some(commands),
    );
}

fn spawn_with_commands(
    source: DiscoverySource,
    tx: SyncSender<HostEvent>,
    waker: Waker,
    commands: Option<Receiver<HostCommand>>,
) {
    let endpoint: SharedEndpoint = Arc::new(Mutex::new(None));
    let shared_sessions: Arc<Mutex<Vec<SessionInfo>>> = Arc::new(Mutex::new(Vec::new()));
    let worker_endpoint = Arc::clone(&endpoint);
    let run_sessions = Arc::clone(&shared_sessions);
    let run_tx = tx.clone();
    let run_waker = waker.clone();
    thread::spawn(move || run(source, run_tx, run_waker, worker_endpoint, run_sessions));
    // B6：只读观测轮询线程（devices.list → 匹配会话的 devices.state），每 2s 一拍；
    // 没有匹配设备时只发 devices.list，绝不调用任何调试工具动作。
    let poll_endpoint = Arc::clone(&endpoint);
    let poll_sessions = Arc::clone(&shared_sessions);
    let poll_tx = tx.clone();
    let poll_waker = waker.clone();
    thread::spawn(move || device_poll_loop(poll_endpoint, poll_sessions, poll_tx, poll_waker));
    if let Some(receiver) = commands {
        let flash_control = Arc::new(FlashControl::new());
        thread::spawn(move || {
            run_commands(receiver, endpoint, tx, waker, flash_control, shared_sessions)
        });
    }
}

enum ProjectCommand {
    List { request_id: u64 },
    Create { request_id: u64, name: String, folders: Vec<String> },
}

fn run_commands(
    commands: Receiver<HostCommand>,
    endpoint: SharedEndpoint,
    tx: SyncSender<HostEvent>,
    waker: Waker,
    flash_control: Arc<FlashControl>,
    _shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
) {
    // Slow exec/wait must never hold up human input or Ctrl+C.
    let (slow, rx) = std::sync::mpsc::sync_channel::<(Endpoint,String,crate::ssh::Op)>(1);
    let (events,wake)=(tx.clone(),waker.clone());
    thread::spawn(move || while let Ok((ep,id,op))=rx.recv(){
        ssh_rpc(&ep,id,op,&events);
        wake();
    });
    // B5：烧录单独一条单槽线程；取消命令由本循环直接处理，不等烧录返回。
    let (flash_tx, flash_rx) = std::sync::mpsc::sync_channel::<(Endpoint, FlashRequest)>(1);
    {
        let (events, wake, control) = (tx.clone(), waker.clone(), Arc::clone(&flash_control));
        thread::spawn(move || while let Ok((ep, request)) = flash_rx.recv() {
            let outcome = flash_rpc(&ep, &request, &control);
            control.clear(request.request_id);
            send_main(&events, HostEvent::Flash { request_id: request.request_id, outcome });
            wake();
        });
    }
    // B6：历史/归档只读请求单独一条小队列线程，不阻塞会话命令与输入。
    let (b6_tx, b6_rx) = std::sync::mpsc::sync_channel::<(Endpoint, B6Request)>(4);
    {
        let (events, wake) = (tx.clone(), waker.clone());
        thread::spawn(move || while let Ok((ep, request)) = b6_rx.recv() {
            let outcome = b6_rpc(&ep, &request);
            send_main(&events, HostEvent::B6 { request_id: request.request_id, outcome });
            wake();
        });
    }
    // R5 §5：端口目录轮询也走独立单槽线程；丢弃过期请求由主线程按 request_id 过滤。
    let (ports_tx, ports_rx) = std::sync::mpsc::sync_channel::<(Endpoint, u64)>(2);
    {
        let (events, wake) = (tx.clone(), waker.clone());
        thread::spawn(move || while let Ok((ep, request_id)) = ports_rx.recv() {
            let outcome = rpc_envelope(&ep.host, ep.port, &ep.token, "ports.list", "{}", Duration::from_secs(10));
            send_main(&events, HostEvent::Ports { request_id, outcome });
            wake();
        });
    }
    // 项目注册表读写也走独立单槽线程，避免阻塞会话命令；请求由主线程按 request_id 过滤。
    let (projects_tx, projects_rx) = std::sync::mpsc::sync_channel::<(Endpoint, ProjectCommand)>(4);
    {
        let (events, wake) = (tx.clone(), waker.clone());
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
                        status: Some(200),
                        transport: false,
                    }));
                    send_main(&events, HostEvent::ProjectCreated { request_id, outcome });
                }
            }
            wake();
        });
    }
    let stream_generation=Arc::new(AtomicU64::new(0));
    while let Ok(command) = commands.recv() {
        let current = endpoint.lock().ok().and_then(|guard| guard.clone());
        if let HostCommand::Flash(request) = command {
            let request_id = request.request_id;
            match current {
                Some(ep) => {
                    flash_control.begin(request_id);
                    if flash_tx.try_send((ep, request)).is_err() {
                        flash_control.clear(request_id);
                        send_main(&tx, HostEvent::ActionError("烧录队列已满：同时只允许一个烧录请求".into()));
                    }
                }
                None => send_main(&tx, HostEvent::ActionError("Host 尚未就绪".into())),
            }
            waker();
            continue;
        }
        if let HostCommand::FlashCancel(request_id) = command {
            flash_control.cancel(request_id);
            waker();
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
                            status: None,
                            transport: false,
                        }),
                    },
                ),
            }
            waker();
            continue;
        }
        let project_failure = |code: &str, message: &str| RpcFailure {
            code: code.to_string(),
            message: message.to_string(),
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
            waker();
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
            waker();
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
                            status: None,
                            transport: false,
                        }),
                    },
                ),
            }
            waker();
            continue;
        }
        if let HostCommand::Ssh(id,op)=command {
            use crate::ssh::Op;
            if let Op::Watch(generation)=op {
                stream_generation.store(generation,Ordering::SeqCst);
                if !id.is_empty(){
                    start_pty(endpoint.clone(),id,generation,stream_generation.clone(),tx.clone(),waker.clone());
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
            waker();
            continue
        }
        if let HostCommand::Serial(id, op) = command {
            use crate::serial::Op;
            let result = current.as_ref().ok_or_else(|| "Host 尚未就绪".to_owned()).and_then(|ep| {
                let (h,p,t) = (&ep.host,ep.port,&ep.token);
                let id = json_escape(&id);
                match &op {
                    Op::Open(baud) => rpc(h,p,t,"serial.open",&format!(r#"{{"path":"{id}","baudRate":{baud}}}"#)),
                    Op::OpenJson(json) => rpc(h,p,t,"serial.open",json),
                    Op::Write(data) => rpc(h,p,t,"serial.write",&format!(r#"{{"sessionId":"{id}","encoding":"base64","data":"{data}"}}"#)),
                    Op::Read => rpc(h,p,t,"serial.read",&format!(r#"{{"sessionId":"{id}","maxLines":32,"maxBytes":8192}}"#)),
                    Op::Snapshot => rpc(h,p,t,"serial.snapshot",&format!(r#"{{"sessionId":"{id}","maxLines":32}}"#)),
                    Op::Wait => rpc(h,p,t,"serial.wait",&format!(r#"{{"sessionId":"{id}","timeoutMs":500}}"#)),
                    Op::Raw(offset) => rpc(h,p,t,"serial.raw.read",&format!(r#"{{"sessionId":"{id}","byteOffset":{offset},"maxBytes":32768}}"#)),
                }
            });
            if matches!(op,Op::Open(_) | Op::OpenJson(_)) && result.is_ok() {
                if let Some(ep)=current {
                    if let Ok(list)=fetch_sessions(&ep.host,ep.port,&ep.token) {
                        send_main(&tx,HostEvent::Sessions(list));
                    }
                }
            }
            send_main(&tx,HostEvent::Serial(id,op,result));
            (waker)();
            continue;
        }
        let Some(ep) = current else {
            send_main(&tx, HostEvent::ActionError("Host 尚未就绪".to_string()));
            (waker)();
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
        (waker)();
    }
}

fn run_one_command(ep: &Endpoint, command: HostCommand) -> Result<(), String> {
    match command {
        HostCommand::Ssh(..) | HostCommand::Serial(..) | HostCommand::Flash(..) | HostCommand::FlashCancel(..) | HostCommand::B6(..) | HostCommand::PortsList { .. } | HostCommand::ProjectsList { .. } | HostCommand::ProjectCreate { .. } => unreachable!(),
        HostCommand::Activate(target) => {
            let params = match target {
                Some(id) => format!("{{\"sessionId\":\"{}\"}}", json_escape(&id)),
                None => "{\"sessionId\":null}".to_string(),
            };
            rpc(&ep.host, ep.port, &ep.token, "sessions.activate", &params).map(|_| ())
        }
        HostCommand::Rename { session_id, name } => {
            let params = format!(
                "{{\"sessionId\":\"{}\",\"name\":\"{}\"}}",
                json_escape(&session_id),
                json_escape(&name)
            );
            rpc(&ep.host, ep.port, &ep.token, "sessions.rename", &params).map(|_| ())
        }
        HostCommand::Close { session_id } => {
            let params = format!("{{\"sessionId\":\"{}\"}}", json_escape(&session_id));
            rpc(&ep.host, ep.port, &ep.token, "sessions.close", &params).map(|_| ())
        }
        HostCommand::Retry { session_id } => {
            let params = format!("{{\"sessionId\":\"{}\"}}", json_escape(&session_id));
            rpc(&ep.host, ep.port, &ep.token, "sessions.retry", &params).map(|_| ())
        }
    }
}

fn ssh_rpc(ep: &Endpoint, id: String, op: crate::ssh::Op, tx: &SyncSender<HostEvent>) {
    use crate::ssh::Op;
    let (h, p, t) = (&ep.host, ep.port, &ep.token);
    let sid = json_escape(&id);
    let params = format!(r#"{{"sessionId":"{sid}"}}"#);
    let (name, result) = match op {
        Op::Open(options) => ("连接", rpc(h, p, t, "ssh.open", &options.0)),
        Op::Write(bytes) => (
            "输入",
            rpc(
                h,
                p,
                t,
                "ssh.write",
                &format!(r#"{{"sessionId":"{sid}","data":"{bytes}","encoding":"base64"}}"#),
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
                    r#"{{"sessionId":"{sid}","command":"{}","timeoutMs":6000,"maxChars":4096}}"#,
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
                &format!(r#"{{"sessionId":"{sid}","maxRows":40,"maxChars":8192}}"#),
            ),
        ),
        Op::Read => (
            "记录",
            rpc(
                h,
                p,
                t,
                "ssh.read",
                &format!(r#"{{"sessionId":"{sid}","mode":"transcript","limit":20}}"#),
            ),
        ),
        Op::Wait => (
            "等待",
            rpc(
                h,
                p,
                t,
                "ssh.wait",
                &format!(r#"{{"sessionId":"{sid}","timeoutMs":2000}}"#),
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
                &format!(r#"{{"sessionId":"{sid}","cols":{cols},"rows":{rows}}}"#),
            ),
        ),
        Op::Guard => ("守卫", rpc(h, p, t, "ssh.guard.get", "{}")),
        Op::Profiles => ("档案", rpc(h, p, t, "ssh.profiles.list", "{}")),
        Op::Changes => (
            "主机密钥",
            rpc(h, p, t, "ssh.hostkey.changes", r#"{"limit":10}"#),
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
    tx: SyncSender<HostEvent>,
    wake: Waker,
) {
    use crate::ssh::Frame;
    thread::spawn(move || {
        let current = || active.load(Ordering::SeqCst) == generation;
        let emit = |frame| {
            let ok = tx.send(HostEvent::Pty(generation, frame)).is_ok();
            wake();
            ok
        };
        while current() {
            let Some(ep) = endpoint.lock().ok().and_then(|g| g.clone()) else {
                thread::sleep(Duration::from_millis(500));
                continue;
            };
            let path = format!(
                "/serialLog/ssh/terminal/stream?screen=1&sessionId={}&token={}",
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

/// discovery 来源：旧的隔离只读路径每次重读文件；生产入口用生命周期层给的一份固定结果。
enum DiscoverySource {
    Legacy { explicit: Option<String> },
    Fixed(Discovery),
}

impl DiscoverySource {
    fn load(&self) -> Result<Discovery, String> {
        match self {
            DiscoverySource::Fixed(discovery) => Ok(discovery.clone()),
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
                load_discovery(explicit.as_deref(), &home, &instance)
            }
        }
    }
}

fn send_main(tx: &SyncSender<HostEvent>, event: HostEvent) {
    // 控制事件（订阅/状态/会话/错误）走阻塞 send，队列满时给 UI 反压而不是静默丢订阅；
    // 日志数据帧在 LogEmitter 里走 try_send，溢出计入缺口统计。
    let _ = tx.send(event);
}

fn run(
    source: DiscoverySource,
    tx: SyncSender<HostEvent>,
    waker: Waker,
    shared_endpoint: SharedEndpoint,
    shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
) {
    let mut last_error = String::new();
    let mut next_generation = 0u64;
    let mut subscriptions: HashMap<String, (u64, Arc<AtomicU64>)> = HashMap::new();
    let mut last_endpoint: Option<(String, u16, String)> = None;
    loop {
        let discovered = match source.load() {
            Ok(value) => value,
            Err(error) => {
                if !subscriptions.is_empty() {
                    cancel_all_subscriptions(&mut subscriptions, &mut next_generation, &tx);
                    last_endpoint = None;
                    if let Ok(mut guard) = shared_endpoint.lock() {
                        *guard = None;
                    }
                }
                if error != last_error {
                    send_main(&tx, HostEvent::Error(error.clone()));
                    last_error = error;
                    (waker)();
                }
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        let (host, port) = match split_url(&discovered.url) {
            Ok(pair) => pair,
            Err(error) => {
                send_main(&tx, HostEvent::Error(error));
                (waker)();
                return;
            }
        };
        let endpoint = (host.clone(), port, discovered.token.clone());
        if last_endpoint.as_ref() != Some(&endpoint) {
            if last_endpoint.is_some() || !subscriptions.is_empty() {
                cancel_all_subscriptions(&mut subscriptions, &mut next_generation, &tx);
                (waker)();
            }
            last_endpoint = Some(endpoint);
        }
        if let Ok(mut guard) = shared_endpoint.lock() {
            *guard = Some(Endpoint {
                host: host.clone(),
                port,
                token: discovered.token.clone(),
            });
        }
        if let Ok(value) = rpc(&host, port, &discovered.token, "host.status", "{}") {
            let (running, version) = project_host_status(&value);
            let (exclusive, reasons) = project_host_occupancy(&value);
            send_main(&tx, HostEvent::Status { running, version });
            send_main(&tx, HostEvent::Occupancy { exclusive, reasons });
            (waker)();
        }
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
                    &waker,
                );
                (waker)();
            }
            Err(error) => {
                if error != last_error {
                    send_main(&tx, HostEvent::Error(error.clone()));
                    last_error = error;
                    (waker)();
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
            let mut stream = match ws_connect(&host, port, &path) {
                Ok(stream) => stream,
                Err(error) => {
                    if error != last_error {
                        send_main(&tx, HostEvent::Error(error.clone()));
                        last_error = error;
                        (waker)();
                    }
                    thread::sleep(Duration::from_secs(1));
                    break;
                }
            };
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
                    (waker)();
                }
                if kind == "host.stopped" {
                    let reason = frame
                        .get("data")
                        .and_then(|d| d.get("reason"))
                        .and_then(Json::as_str)
                        .unwrap_or("")
                        .to_string();
                    send_main(&tx, HostEvent::HostStopped { reason });
                    (waker)();
                }
                if let Ok(value) = rpc(&host, port, &discovered.token, "host.status", "{}") {
                    let (running, version) = project_host_status(&value);
                    let (exclusive, reasons) = project_host_occupancy(&value);
                    send_main(&tx, HostEvent::Status { running, version });
                    send_main(&tx, HostEvent::Occupancy { exclusive, reasons });
                }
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
                            &waker,
                        );
                    }
                    Err(error) => {
                        if error != last_error {
                            send_main(&tx, HostEvent::Error(error.clone()));
                            last_error = error;
                        }
                    }
                }
                (waker)();
            }
            thread::sleep(Duration::from_secs(1));
        }
    }
}

fn cancel_all_subscriptions(
    subscriptions: &mut HashMap<String, (u64, Arc<AtomicU64>)>,
    next_generation: &mut u64,
    tx: &SyncSender<HostEvent>,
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
        .map(|session| session.id.clone())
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
    tx: &SyncSender<HostEvent>,
    waker: &Waker,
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
            waker.clone(),
        );
        subscriptions.insert(session_id, (generation, active));
    }
}

// ────────────────────────────── 日志流帧与缺口统计（R1） ──────────────────────────────

struct FrameResult {
    snapshot: Option<Vec<LogEntry>>,
    append: Vec<LogEntry>,
    status_changed: bool,
}

struct StreamTracker {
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
    fn new(max_lines: usize) -> Self {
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

    fn process(&mut self, frame: &Json) -> FrameResult {
        let kind = frame.get("type").and_then(Json::as_str).unwrap_or("");
        match kind {
            "snapshot" => self.process_snapshot(frame),
            "data" => self.process_data(frame),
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
            retained.push_back((seq, text, source, kind, log_host_time(row)));
            if retained.len() > self.max_lines { retained.pop_front(); }
        }
        let frame_dropped = nonneg_u64(frame.get("droppedLines")).unwrap_or(0);
        let archived = nonneg_u64(frame.get("archivedLines")).unwrap_or(0);
        let trimmed = valid.saturating_sub(self.max_lines);
        let lines: Vec<LogEntry> = retained
            .into_iter()
            .map(|(seq, text, source, kind, host_time)| LogEntry {
                seq,
                text: strip_ansi(text),
                source: source.to_string(),
                kind: kind.to_string(),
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
            out.push(LogEntry {
                seq,
                text: strip_ansi(text),
                source: source.to_string(),
                kind: kind.to_string(),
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

struct LogEmitter {
    tx: SyncSender<HostEvent>,
    dropped_events: u64,
    dropped_lines: u64,
}

impl LogEmitter {
    fn new(tx: SyncSender<HostEvent>) -> Self {
        Self {
            tx,
            dropped_events: 0,
            dropped_lines: 0,
        }
    }

    fn send(&mut self, mut event: HostEvent) -> bool {
        if let HostEvent::LogReset { lines, .. } | HostEvent::LogAppend { lines, .. } = &mut event {
            let excess = lines.len().saturating_sub(MAX_SNAPSHOT_LINES);
            if excess > 0 {
                lines.drain(..excess);
                self.dropped_lines += excess as u64;
            }
        }
        let lines = match &event {
            HostEvent::LogReset { lines, .. } | HostEvent::LogAppend { lines, .. } => lines.len() as u64,
            _ => 0,
        };
        match self.tx.try_send(event) {
            Ok(()) => true,
            Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {
                self.dropped_events += 1;
                self.dropped_lines += lines;
                false
            }
        }
    }
}

fn status_with_queue(tracker: &StreamTracker, emitter: &LogEmitter) -> LogStatus {
    let mut status = tracker.status.clone();
    status.queue_dropped_events = emitter.dropped_events;
    status.queue_dropped_lines = emitter.dropped_lines;
    status
}

#[allow(clippy::too_many_arguments)]
fn emit_status_if_changed(
    tracker: &StreamTracker,
    emitter: &mut LogEmitter,
    last_sent: &mut Option<LogStatus>,
    session_id: &str,
    generation: u64,
    connection: u64,
) -> bool {
    let status = status_with_queue(tracker, emitter);
    if last_sent.as_ref() == Some(&status) {
        return false;
    }
    let sent = emitter.send(HostEvent::LogState {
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
    tx: SyncSender<HostEvent>,
    waker: Waker,
) {
    thread::spawn(move || {
        let mut tracker = StreamTracker::new(MAX_SNAPSHOT_LINES);
        let mut emitter = LogEmitter::new(tx);
        let mut last_status: Option<LogStatus> = None;
        let mut connection = 0u64;
        loop {
            if active.load(Ordering::SeqCst) != generation {
                return;
            }
            connection += 1;
            let path = format!(
                "/serialLog/stream?sessionId={}&token={}",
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
                        &mut emitter,
                        &mut last_status,
                        &session_id,
                        generation,
                        connection,
                    );
                    (waker)();
                    thread::sleep(Duration::from_secs(1));
                    continue;
                }
            };
            tracker.mark_connecting();
            emit_status_if_changed(
                &tracker,
                &mut emitter,
                &mut last_status,
                &session_id,
                generation,
                connection,
            );
            (waker)();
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
                                    &mut emitter,
                                    &mut last_status,
                                    &session_id,
                                    generation,
                                    connection,
                                );
                                (waker)();
                                continue;
                            }
                        };
                        let result = tracker.process(&frame);
                        let mut notify = false;
                        if result.status_changed || result.snapshot.is_some() {
                            notify |= emit_status_if_changed(
                                &tracker,
                                &mut emitter,
                                &mut last_status,
                                &session_id,
                                generation,
                                connection,
                            );
                        }
                        if let Some(lines) = result.snapshot {
                            notify = true;
                            emitter.send(HostEvent::LogReset {
                                session_id: session_id.clone(),
                                generation,
                                connection,
                                lines,
                            });
                        }
                        if !result.append.is_empty() {
                            notify = true;
                            emitter.send(HostEvent::LogAppend {
                                session_id: session_id.clone(),
                                generation,
                                connection,
                                lines: result.append,
                            });
                        }
                        // 入队失败由 emitter 累计；补发一次状态，把队列溢出计数带出去。
                        if last_status.as_ref().is_none_or(|status|
                            status.queue_dropped_events != emitter.dropped_events ||
                            status.queue_dropped_lines != emitter.dropped_lines
                        ) {
                            notify |= emit_status_if_changed(
                                &tracker,
                                &mut emitter,
                                &mut last_status,
                                &session_id,
                                generation,
                                connection,
                            );
                        }
                        if notify { (waker)(); }
                    }
                    Ok(None) => {
                        if active.load(Ordering::SeqCst) != generation {
                            return;
                        }
                        tracker.mark_reconnecting("日志流已关闭".to_string());
                        emit_status_if_changed(
                            &tracker,
                            &mut emitter,
                            &mut last_status,
                            &session_id,
                            generation,
                            connection,
                        );
                        (waker)();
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
                            &mut emitter,
                            &mut last_status,
                            &session_id,
                            generation,
                            connection,
                        );
                        (waker)();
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

fn fetch_sessions(host: &str, port: u16, token: &str) -> Result<Vec<SessionInfo>, String> {
    let value = rpc(host, port, token, "sessions.list", "{}")?;
    let rows = value.get("sessions").and_then(Json::as_array).ok_or("sessions.list missing sessions")?;
    Ok(rows
        .iter()
        .map(|row| SessionInfo {
            id: row.get("id").and_then(Json::as_str).unwrap_or("").to_string(),
            name: row.get("name").and_then(Json::as_str).unwrap_or("").to_string(),
            path: row.get("path").and_then(Json::as_str).unwrap_or("").to_string(),
            baud: row.get("baudRate").and_then(Json::as_f64).unwrap_or(0.0) as u64,
            project: row.get("project").and_then(Json::as_str).unwrap_or("").to_string(),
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
            presence_policy: row.get("presencePolicy").and_then(Json::as_str).unwrap_or("strict").to_string(),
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
        })
        .filter(|session| !session.id.is_empty())
        .collect())
}

// ────────────────────────────── discovery 与隔离校验（R1） ──────────────────────────────

#[derive(Clone, Debug)]
struct Discovery {
    url: String,
    token: String,
    /// Host 进程 pid（旧壳 `/events` 的 `shellPid` 报的是主机 pid，见 shell/main.mjs:195）。
    pid: u32,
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
                return Err(RpcFailure {
                    code,
                    message,
                    status: Some(status),
                    transport: false,
                });
            }
            Err(RpcFailure {
                code: if status == 200 { "host/error".to_string() } else { format!("http/{status}") },
                message: text.chars().take(200).collect(),
                status: Some(status),
                transport: false,
            })
        }
        Err(_) => Err(RpcFailure {
            code: if status == 200 { "host/invalid-json".to_string() } else { format!("http/{status}") },
            message: text.chars().take(200).collect(),
            status: Some(status),
            transport: false,
        }),
    }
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
    let mut parts = vec![format!("\"sessionId\":\"{}\"", json_escape(session_id))];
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
            let params = format!("{{\"sessionId\":\"{}\"}}", json_escape(session_id));
            rpc_envelope(host, port, token, "ssh.archive.get", &params, timeout)
        }
        B6Op::SshArchiveNow { session_id } => {
            let params = format!("{{\"sessionId\":\"{}\"}}", json_escape(session_id));
            rpc_envelope(host, port, token, "ssh.archive.now", &params, timeout)
        }
    };
    match result {
        Ok(value) => B6Outcome::Value(value),
        Err(failure) => B6Outcome::Failure(failure),
    }
}

/// B6：每拍 `devices.list` 一次，再对当前会话匹配到的设备各 `devices.state` 一次。
/// 没有任何匹配设备时不会多发请求；全程只读，不触发调试会话/进程/硬件动作。
fn device_poll_loop(
    endpoint: SharedEndpoint,
    shared_sessions: Arc<Mutex<Vec<SessionInfo>>>,
    tx: SyncSender<HostEvent>,
    waker: Waker,
) {
    let mut last_error = String::new();
    loop {
        let current = endpoint.lock().ok().and_then(|guard| guard.clone());
        let Some(ep) = current else {
            thread::sleep(Duration::from_millis(250));
            continue;
        };
        let sessions = shared_sessions.lock().map(|guard| guard.clone()).unwrap_or_default();
        let at = now_ms();
        match rpc_envelope(&ep.host, ep.port, &ep.token, "devices.list", "{}", Duration::from_secs(10)) {
            Ok(value) => {
                last_error.clear();
                let list = crate::observe::parse_device_list(&value);
                let mut wanted: Vec<String> = Vec::new();
                for session in sessions.iter().filter(|session| session.session_type == "serial") {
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
                (waker)();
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
                    (waker)();
                }
            }
        }
        thread::sleep(Duration::from_millis(DEVICE_POLL_MS));
    }
}

enum FlashHttpError {
    /// 请求还没发出去就取消了（未进入 Host，不能重放）。
    NotSent(String),
    Io(String),
}

/// B5：`serial.flash` 的 HTTP 调用。请求体信封与其它动作一致，但：
/// - 结果信封是工具级 `{ok:true, ...}` / `{ok:false, error}`（不包 `value`）；
/// - 带 `x-skylight-operation-id`，取消 = 断开连接（Host 的取消通道，`finish` 策略），
///   之后按同一请求号重放取回终态（Host 保留 64 条 / 256 KiB 已知终态）；
/// - 读超时覆盖 Host 的 RPC 期限上限（900s），取消时由 shutdown 立即打断。
fn flash_rpc(ep: &Endpoint, request: &FlashRequest, control: &FlashControl) -> FlashRpcOutcome {
    if !ALLOWED_RPC_ACTIONS.contains(&FLASH_ACTION) {
        return FlashRpcOutcome::Transport(format!("只读守卫：不允许的 Host 动作 {FLASH_ACTION}"));
    }
    let body = format!(
        "{{\"action\":\"{FLASH_ACTION}\",\"params\":{},\"client\":{{\"kind\":\"shell\"}}}}",
        request.params
    );
    let timeout = Duration::from_secs(960);
    match flash_http_post(ep, &body, &request.operation_id, timeout, Some((control, request.request_id))) {
        Ok((status, text)) => parse_flash_response(status, &text, false),
        Err(FlashHttpError::NotSent(message)) => FlashRpcOutcome::Transport(message),
        Err(FlashHttpError::Io(error)) => {
            if control.is_cancelled(request.request_id) {
                replay_flash_after_cancel(ep, &body, &request.operation_id)
            } else {
                FlashRpcOutcome::Transport(error)
            }
        }
    }
}

fn parse_flash_response(status: u16, text: &str, cancelled: bool) -> FlashRpcOutcome {
    match parse_json(text) {
        Ok(value) if value.get("ok").and_then(Json::as_bool).is_some() => {
            FlashRpcOutcome::Result { json: value, status, cancelled }
        }
        _ => FlashRpcOutcome::Transport(format!(
            "serial.flash HTTP {status}: {}",
            text.chars().take(200).collect::<String>()
        )),
    }
}

fn flash_http_post(
    ep: &Endpoint,
    body: &str,
    operation_id: &str,
    timeout: Duration,
    control: Option<(&FlashControl, u64)>,
) -> Result<(u16, String), FlashHttpError> {
    let mut stream = TcpStream::connect((ep.host.as_str(), ep.port))
        .map_err(|error| FlashHttpError::NotSent(format!("连接 Host 失败: {error}")))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|error| FlashHttpError::NotSent(error.to_string()))?;
    if let Some((ctl, id)) = control {
        if !ctl.attach(&stream, id) {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(FlashHttpError::NotSent("取消发生在请求发送前（未进入 Host）".to_string()));
        }
    }
    let authority = host_authority(&ep.host, ep.port);
    let mut request = format!(
        "POST /rpc HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\nx-skylight-token: {}\r\n",
        body.len(),
        ep.token
    );
    if !operation_id.is_empty() {
        request.push_str(&format!("x-skylight-operation-id: {operation_id}\r\n"));
    }
    request.push_str("\r\n");
    request.push_str(body);
    if let Err(error) = stream.write_all(request.as_bytes()) {
        if let Some((ctl, id)) = control {
            ctl.clear(id);
        }
        let cancelled = control.is_some_and(|(ctl, id)| ctl.is_cancelled(id));
        let message = if cancelled {
            "取消发生在请求发送前（未进入 Host）".to_string()
        } else {
            format!("写入 Host 失败: {error}")
        };
        return Err(FlashHttpError::NotSent(message));
    }
    // 读响应时分片等待：取消由另一个线程置位，这里轮询到取消就断开连接（Host 的取消通道）。
    let started = Instant::now();
    let poll = Duration::from_millis(150);
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let remaining = timeout.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            if let Some((ctl, id)) = control {
                ctl.clear(id);
            }
            return Err(FlashHttpError::Io("等待 Host 响应超时".to_string()));
        }
        let _ = stream.set_read_timeout(Some(poll.min(remaining)));
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock
                        | std::io::ErrorKind::TimedOut
                        | std::io::ErrorKind::Interrupted
                ) =>
            {
                if let Some((ctl, id)) = control {
                    if ctl.is_cancelled(id) {
                        ctl.shutdown_stream();
                        ctl.clear(id);
                        return Err(FlashHttpError::Io("取消：已断开 /rpc 连接".to_string()));
                    }
                }
            }
            Err(error) => {
                if let Some((ctl, id)) = control {
                    ctl.clear(id);
                }
                if control.is_some_and(|(ctl, id)| ctl.is_cancelled(id)) {
                    return Err(FlashHttpError::Io("取消：已断开 /rpc 连接".to_string()));
                }
                return Err(FlashHttpError::Io(error.to_string()));
            }
        }
    }
    if let Some((ctl, id)) = control {
        ctl.clear(id);
    }
    parse_http_response(&buffer).map_err(FlashHttpError::Io)
}

fn replay_flash_after_cancel(ep: &Endpoint, body: &str, operation_id: &str) -> FlashRpcOutcome {
    let deadline = std::time::Instant::now() + Duration::from_secs(420);
    loop {
        thread::sleep(Duration::from_millis(250));
        if let Ok((status, text)) = flash_http_post(ep, body, operation_id, Duration::from_secs(15), None) {
            if let Ok(value) = parse_json(&text) {
                let ok = value.get("ok").and_then(Json::as_bool);
                if ok == Some(false) {
                    let code = value.get("error").and_then(|e| e.get("code")).and_then(Json::as_str).unwrap_or("");
                    let reason = value
                        .get("error")
                        .and_then(|e| e.get("details"))
                        .and_then(|d| d.get("reason"))
                        .and_then(Json::as_str)
                        .unwrap_or("");
                    if code == "session/already-active" && reason == "operation-in-progress" {
                        if std::time::Instant::now() < deadline {
                            continue;
                        }
                        return FlashRpcOutcome::Transport(
                            "取消后等待 Host 收尾超时（操作可能仍在 Host 中）".to_string(),
                        );
                    }
                }
                return FlashRpcOutcome::Result { json: value, status, cancelled: true };
            }
        }
        if std::time::Instant::now() >= deadline {
            return FlashRpcOutcome::Transport("取消后未能取回 Host 终态".to_string());
        }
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
    let mut stream = TcpStream::connect((host, port)).map_err(|error| format!("连接 Host 失败: {error}"))?;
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
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                while let Some(next) = chars.next() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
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

pub(crate) fn parse_json(text: &str) -> Result<Json, String> {
    let mut parser = Parser { bytes: text.as_bytes(), at: 0 };
    let value = parser.value()?;
    parser.ws();
    if parser.at != parser.bytes.len() {
        return Err("JSON 尾部有多余字符".to_string());
    }
    Ok(value)
}

struct Parser<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl Parser<'_> {
    fn ws(&mut self) {
        while self.at < self.bytes.len() && self.bytes[self.at].is_ascii_whitespace() {
            self.at += 1;
        }
    }
    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.at).copied()
    }
    fn value(&mut self) -> Result<Json, String> {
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
                    values.push(self.value()?);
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
                self.ws();
                if self.peek() == Some(b'}') { self.at += 1; return Ok(Json::Object(entries)); }
                loop {
                    self.ws();
                    let key = self.string()?;
                    self.ws();
                    if self.peek() != Some(b':') { return Err("JSON 对象缺少冒号".to_string()); }
                    self.at += 1;
                    entries.push((key, self.value()?));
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
                _ => out.push(byte),
            }
        }
        Err("JSON 字符串未结束".to_string())
    }
    fn number(&mut self) -> Result<Json, String> {
        let start = self.at;
        while self.peek().is_some_and(|b| matches!(b, b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')) {
            self.at += 1;
        }
        let slice = std::str::from_utf8(&self.bytes[start..self.at]).map_err(|_| "JSON 数字无效".to_string())?;
        slice.parse::<f64>().map(Json::Number).map_err(|_| "JSON 数字无效".to_string())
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
        "serial.open", "serial.write", "serial.read", "serial.snapshot", "serial.wait", "serial.raw.read", "serial.flash",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "ssh.guard.get", "ssh.profiles.list", "ssh.hostkey.changes",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "ports.list",
        "projects.list", "projects.create",
    ];
    /// host_source.rs 里静态出现的 rpc / rpc_envelope 调用点（sessions.get 由 Host 提供，当前 UI 未直接调用）。
    const EXPECTED_CALL_SITES: &[&str] = &[
        "host.status",
        "sessions.list",
        "sessions.activate",
        "sessions.rename",
        "sessions.close",
        "sessions.retry",
        "serial.open", "serial.write", "serial.read", "serial.snapshot", "serial.wait", "serial.raw.read",
        "ssh.open", "ssh.write", "ssh.exec", "ssh.snapshot", "ssh.read", "ssh.wait",
        "ssh.interrupt", "ssh.resize", "ssh.guard.get", "ssh.profiles.list", "ssh.hostkey.changes",
        "devices.list", "devices.state",
        "logs.sessions", "logs.read", "logs.prune", "logs.settings",
        "ssh.archive.get", "ssh.archive.now",
        "ports.list",
        "projects.list", "projects.create",
    ];

    /// 写动作/写端点禁用词：在生产代码任何位置出现都算越界（注释里也别写全名）。
    /// B5 起 `serial.flash` 经 `flash_rpc` 白名单放行，但只允许带 operationId 与取消重放。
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
        assert!(ALLOWED_RPC_ACTIONS.contains(&super::FLASH_ACTION));
        assert_eq!(super::FLASH_ACTION, "serial.flash");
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
    fn flash_rpc_is_the_only_flash_call_site_and_uses_operation_headers() {
        let source = production_source();
        assert!(source.contains("fn flash_rpc("), "烧录入口必须独立成 flash_rpc");
        assert!(source.contains("x-skylight-operation-id"), "烧录必须带请求号以支持取消后重放");
        assert!(source.contains("flash_http_post"), "烧录 HTTP 调用必须走统一入口");
        assert!(
            source.contains("\\\"action\\\":\\\"{FLASH_ACTION}\\\""),
            "烧录请求体的动作名必须来自白名单常量"
        );
        let occurrences = source.matches("\"serial.flash\"").count();
        assert_eq!(occurrences, 2, "serial.flash 字面量只应出现在白名单与 FLASH_ACTION 常量各一次，实际 {occurrences}");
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

    /// R5 §5 现场验证：对真实运行中的 Host 调 `ports.list`，再用 Rune 的生产解析路径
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
            "ports.list",
            "{}",
            std::time::Duration::from_secs(10),
        )
        .expect("ports.list");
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
            r#"{"sessionId":"s1","directoryName":"dir-1","offsetBytes":100,"maxBytes":4096,"projectKey":"p"}"#
        );
        assert_eq!(
            super::b6_read_params("s1", None, None, None, &None),
            r#"{"sessionId":"s1"}"#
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
            "{{\"v\":1,\"pid\":{body_pid},\"url\":\"{}\",\"token\":\"{}\",\"startedAt\":1,\"protocol\":2}}",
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
        LogEntry { seq, text: text.to_string(), source: String::new(), kind: String::new(), host_time: None }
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
            parse_json("{\"type\":\"stats\",\"totalLines\":2}").unwrap(),
            parse_json("{\"type\":\"state\",\"state\":\"connected\"}").unwrap(),
            parse_json("{\"type\":\"dropped\",\"count\":1}").unwrap(),
        ];
        for frame in &ignored_frames {
            let result = tracker.process(frame);
            assert!(result.status_changed);
            assert!(result.snapshot.is_none());
            assert!(result.append.is_empty());
        }
        assert_eq!(tracker.status.ignored_frames, 3);
        assert_eq!(tracker.status.last_ignored_type, "dropped");
        tracker.note_malformed();
        assert_eq!(tracker.status.ignored_frames, 4);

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

    #[test]
    fn bounded_queue_counts_overflow_events_and_lines() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<HostEvent>(1);
        let mut emitter = LogEmitter::new(tx);
        assert!(emitter.send(HostEvent::Status { running: true, version: "0.4.0".into() }));
        assert!(!emitter.send(HostEvent::LogAppend {
            session_id: "A".into(),
            generation: 1,
            connection: 1,
            lines: vec![log_entry(1, "a"), log_entry(2, "b")],
        }));
        assert!(!emitter.send(HostEvent::LogReset {
            session_id: "A".into(),
            generation: 1,
            connection: 1,
            lines: vec![log_entry(3, "c"), log_entry(4, "d"), log_entry(5, "e")],
        }));
        assert_eq!(emitter.dropped_events, 2);
        assert_eq!(emitter.dropped_lines, 5);
        match rx.try_recv().unwrap() {
            HostEvent::Status { running, .. } => assert!(running),
            other => panic!("unexpected first event: {other:?}"),
        }
        let tracker = StreamTracker::new(2000);
        let status = status_with_queue(&tracker, &emitter);
        assert_eq!(status.queue_dropped_events, 2);
        assert_eq!(status.queue_dropped_lines, 5);
    }

    #[test]
    fn queued_append_retains_bounded_tail_and_accounts_discarded_prefix() {
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        let mut emitter = LogEmitter::new(tx);
        assert!(emitter.send(HostEvent::LogAppend {
            session_id: "fixture".into(), generation: 1, connection: 1,
            lines: (0..MAX_SNAPSHOT_LINES as u64 + 7).map(|seq| log_entry(seq, &format!("中文{seq}"))).collect(),
        }));
        let HostEvent::LogAppend { lines, .. } = rx.recv().unwrap() else { panic!("append") };
        assert_eq!(lines.len(), MAX_SNAPSHOT_LINES);
        assert_eq!(lines.first().unwrap().seq, 7);
        assert_eq!(lines.last().unwrap().seq, MAX_SNAPSHOT_LINES as u64 + 6);
        assert_eq!(emitter.dropped_lines, 7);
        assert_eq!(emitter.dropped_events, 0);
    }

    // ── S4-1/6：纯事件夹具（A/B/SSH、关闭重建、断线、重复与跳号）──

    fn session(id: &str, kind: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: format!("COM-{id}"),
            baud: if kind == "serial" { 115200 } else { 0 },
            project: "demo".to_string(),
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
            presence_policy: "strict".to_string(),
            port: 0,
            external: false,
            error_code: String::new(),
            error_message: String::new(),
            host_key_notice: false,
            key_status: String::new(),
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
        tracker.process(&parse_json("{\"type\":\"stats\"}").unwrap());
        assert_eq!(tracker.status.duplicate_seq, 1);
        assert_eq!(tracker.status.gap_lines, 2);
        assert_eq!(tracker.status.ignored_frames, 1);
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
    fn b2_commands_send_exact_action_and_escaped_params() {
        let (action, params) = capture_command(HostCommand::Activate(Some("a\"b".to_string())));
        assert_eq!(action, "sessions.activate");
        assert_eq!(params.get("sessionId").and_then(Json::as_str), Some("a\"b"));
        let (action, params) = capture_command(HostCommand::Activate(None));
        assert_eq!(action, "sessions.activate");
        assert!(matches!(params.get("sessionId"), Some(Json::Null)));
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

    fn read_http_request(stream: &mut TcpStream) -> String {
        use std::io::Read;
        stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut buffer = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            let read = stream.read(&mut chunk).unwrap_or(0);
            if read == 0 {
                break;
            }
            buffer.extend_from_slice(&chunk[..read]);
            if let Some(head_end) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buffer[..head_end]);
                let length = head
                    .lines()
                    .find_map(|line| {
                        let (key, value) = line.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                if buffer.len() >= head_end + 4 + length {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&buffer).to_string()
    }

    fn write_http_response(stream: &mut TcpStream, status: u16, body: &str) {
        use std::io::Write;
        let reason = if status == 200 { "OK" } else { "Bad Request" };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(response.as_bytes()).unwrap();
        let _ = stream.shutdown(std::net::Shutdown::Both);
    }

    #[test]
    fn flash_rpc_sends_operation_id_and_reads_raw_tool_envelope() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let request = read_http_request(&mut stream);
            let reply = r#"{"ok":true,"action":"plan","firmwarePath":"C:\\fw\\app.bin","size":4,"sha256":"abcd","port":"COM7","chip":"esp32","offset":"0x10000","baudRate":115200,"verify":true,"commandPreview":"python -m esptool"}"#;
            write_http_response(&mut stream, 200, reply);
            request
        });
        let endpoint = Endpoint { host: "127.0.0.1".to_string(), port, token: "t".to_string() };
        let control = FlashControl::new();
        control.begin(1);
        let request = FlashRequest {
            request_id: 1,
            action: "plan".to_string(),
            params: r#"{"action":"plan","firmwarePath":"C:\\fw\\app.bin","offset":"0x10000","verify":true}"#.to_string(),
            operation_id: "op-plan-1".to_string(),
        };
        let outcome = flash_rpc(&endpoint, &request, &control);
        let sent = handle.join().expect("server thread");
        assert!(sent.starts_with("POST /rpc HTTP/1.1"), "请求行：{sent}");
        assert!(sent.contains("x-skylight-token: t"), "令牌头：{sent}");
        assert!(sent.contains("x-skylight-operation-id: op-plan-1"), "请求号头：{sent}");
        assert!(sent.contains("\"action\":\"serial.flash\""), "动作名：{sent}");
        assert!(sent.contains("\"client\":{\"kind\":\"shell\"}"), "客户端种类：{sent}");
        match outcome {
            FlashRpcOutcome::Result { json, status, cancelled } => {
                assert_eq!(status, 200);
                assert!(!cancelled);
                assert_eq!(json.get("ok").and_then(Json::as_bool), Some(true));
                assert_eq!(json.get("action").and_then(Json::as_str), Some("plan"));
                assert_eq!(json.get("sha256").and_then(Json::as_str), Some("abcd"));
                assert!(json.get("value").is_none(), "serial.flash 不包 value 信封");
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }

    #[test]
    fn flash_rpc_cancel_disconnects_then_replays_until_settled() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_server = Arc::clone(&seen);
        let server = std::thread::spawn(move || {
            let (mut first, _) = listener.accept().expect("accept first");
            let first_request = read_http_request(&mut first);
            seen_server.lock().unwrap().push(format!("first:{first_request}"));
            // 客户端取消 = 断开连接：读到 EOF 后本连接结束（不写响应）。
            let mut buf = [0u8; 1];
            let _ = first.read(&mut buf);
            let (mut second, _) = listener.accept().expect("accept replay 1");
            let replay1 = read_http_request(&mut second);
            seen_server.lock().unwrap().push(format!("replay1:{replay1}"));
            write_http_response(
                &mut second,
                400,
                r#"{"ok":false,"error":{"code":"session/already-active","message":"operation op-cancel-1 is still in progress","details":{"operationId":"op-cancel-1","reason":"operation-in-progress"}}}"#,
            );
            let (mut third, _) = listener.accept().expect("accept replay 2");
            let replay2 = read_http_request(&mut third);
            seen_server.lock().unwrap().push(format!("replay2:{replay2}"));
            write_http_response(
                &mut third,
                400,
                r#"{"ok":false,"error":{"code":"session/aborted","message":"operation cancelled","details":{"operationId":"op-cancel-1","reason":"caller"}},"cancelled":true}"#,
            );
        });
        let endpoint = Endpoint { host: "127.0.0.1".to_string(), port, token: "t".to_string() };
        let control = Arc::new(FlashControl::new());
        control.begin(7);
        let worker = {
            let endpoint = endpoint.clone();
            let control = Arc::clone(&control);
            std::thread::spawn(move || {
                let request = FlashRequest {
                    request_id: 7,
                    action: "flash".to_string(),
                    params: r#"{"action":"flash","firmwarePath":"C:\\fw\\app.bin","offset":"0x10000","verify":true}"#.to_string(),
                    operation_id: "op-cancel-1".to_string(),
                };
                flash_rpc(&endpoint, &request, &control)
            })
        };
        std::thread::sleep(Duration::from_millis(150));
        assert!(control.cancel(7), "取消必须命中在飞请求");
        let outcome = worker.join().expect("worker");
        server.join().expect("server");
        let entries = seen.lock().unwrap().clone();
        assert_eq!(entries.len(), 3, "首次请求 + 两次重放：{entries:?}");
        assert!(entries[0].starts_with("first:"));
        assert!(entries[1].contains("x-skylight-operation-id: op-cancel-1"));
        assert!(entries[2].contains("x-skylight-operation-id: op-cancel-1"));
        assert_eq!(entries[1].split_once("\r\n\r\n").unwrap().1, entries[2].split_once("\r\n\r\n").unwrap().1, "重放参数必须逐字一致");
        match outcome {
            FlashRpcOutcome::Result { json, status, cancelled } => {
                assert_eq!(status, 400);
                assert!(cancelled, "经由取消后重放取回的结果标记 cancelled");
                assert_eq!(json.get("cancelled").and_then(Json::as_bool), Some(true));
                assert_eq!(json.get("error").and_then(|e| e.get("code")).and_then(Json::as_str), Some("session/aborted"));
            }
            other => panic!("unexpected outcome: {other:?}"),
        }
    }
}
