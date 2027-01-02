//! 目标板卡（Bench）真实 Host 数据源客户端（item 346 P7，仅 Rune 端）。
//!
//! 职责边界：
//! - 每次请求先做严格项目身份校验（拒绝空值、空白、控制字符、`uncategorized`），并校验
//!   Host 返回的 `projectKey` 与当前项目完全一致（跨项目响应一律 fail-closed）。
//! - 本模块不修改 Host、不访问真实硬件、不包含任何 Mock 数据源。

#![allow(dead_code)]

use std::sync::mpsc::{self, SyncSender};
use std::thread;
use std::time::Duration;

use crate::bench::{BindingRole, ChannelBadge, Presence, validate_project_key_strict};
use crate::host_source::{Json, http_request_with, json_escape, parse_json_strict};

pub const BENCH_MCP_ENDPOINT: &str = "/mcp";
pub const BENCH_MCP_TIMEOUT: Duration = Duration::from_secs(10);

pub const CODE_MODULE_DISABLED: &str = "mcp/module-disabled";
pub const CODE_TOOL_NOT_IMPLEMENTED: &str = "mcp/tool-not-implemented";
pub const CODE_DISCOVERY_UNAVAILABLE: &str = "bench/discovery-unavailable";
pub const CODE_SCOPE_REQUIRED: &str = "bench/scope-required";
pub const CODE_NOT_FOUND: &str = "bench/not-found";
pub const CODE_OFFLINE: &str = "bench/offline";
pub const CODE_AMBIGUOUS: &str = "bench/device-ambiguous";
pub const CODE_INVALID_RESPONSE: &str = "bench/invalid-response";
pub const CODE_TRANSPORT: &str = "host/transport";
pub const CODE_HOST_NOT_READY: &str = "host/not-ready";
pub const CODE_QUEUE_FULL: &str = "window/busy";

/// Host 连接目标（与 `host_source::Endpoint` 同形状，仅限回环地址）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostTarget {
    pub host: String,
    pub port: u16,
    pub token: String,
    pub(crate) private_epoch: Option<u64>,
}

impl HostTarget {
    pub(crate) fn private(generation: u64) -> Self {
        Self { host: String::new(), port: 0, token: String::new(), private_epoch: Some(generation) }
    }
    pub(crate) fn private_generation(&self) -> Option<u64> {
        self.private_epoch
    }
}

/// 显式不可用/缺口报告（绝不把后端未就绪伪装成空目录或模拟成功）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveBenchUnavailable {
    pub code: String,
    pub reason: String,
    pub message: String,
}

impl LiveBenchUnavailable {
    pub fn new(
        code: impl Into<String>,
        reason: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            code: code.into(),
            reason: reason.into(),
            message: message.into(),
        }
    }

    pub fn is_backend_gap(&self) -> bool {
        matches!(
            self.code.as_str(),
            CODE_TOOL_NOT_IMPLEMENTED | CODE_MODULE_DISABLED | CODE_DISCOVERY_UNAVAILABLE
        )
    }
}

/// 实时观测元数据（来自 `bench_list.observation`）。
#[derive(Clone, Debug, PartialEq)]
pub struct LiveBenchObservation {
    pub generation: u64,
    pub observed_at: f64,
    pub stale: bool,
}

/// 单个通道实时卡片（对齐 `host/bench-discovery.js` 输出字段）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveChannelCard {
    pub channel: String,
    pub bound: bool,
    pub bindable: bool,
    pub derived: bool,
    pub identity_status: String,
    pub live_state: String,
    pub status: String,
    pub available: bool,
    pub occupied: bool,
    pub occupied_reason: Option<String>,
    pub verified_capabilities: Vec<String>,
    pub unverified_capabilities: Vec<String>,
    pub available_actions: Vec<String>,
    pub preconditions: Vec<String>,
    pub reason: Option<String>,
}

impl LiveChannelCard {
    pub fn role(&self) -> Option<BindingRole> {
        match self.channel.as_str() {
            "debug" | "probe" => Some(BindingRole::Probe),
            "serial" => Some(BindingRole::Serial),
            "power" => Some(BindingRole::Power),
            "logic" => Some(BindingRole::Logic),
            "ssh" => Some(BindingRole::Ssh),
            _ => None,
        }
    }

    /// 转换为 UI 徽标；对齐真实 Host `host/bench-discovery.js` 输出：
    /// 在线卡片必须同时满足 `liveState == "verified-online"`、`status == "online"`、`available == true`；
    /// 当观测整体陈旧（stale）或仅出现未核验 `"online"` 时，绝不显示“在线”。
    pub fn badge(&self, observation_stale: bool) -> ChannelBadge {
        if self.live_state == "ambiguous" {
            ChannelBadge::Ambiguous
        } else if self.occupied || self.live_state == "occupied" {
            ChannelBadge::Occupied
        } else if observation_stale {
            if self.status == "offline" || self.live_state == "offline" {
                ChannelBadge::Offline
            } else {
                ChannelBadge::Unverified
            }
        } else if self.live_state == "verified-online" && self.status == "online" && self.available {
            ChannelBadge::Online
        } else if self.status == "offline" && self.live_state == "offline" {
            ChannelBadge::Offline
        } else {
            ChannelBadge::Unverified
        }
    }

    pub fn presence(&self, observation_stale: bool) -> Presence {
        match self.badge(observation_stale) {
            ChannelBadge::Online => Presence::Online,
            ChannelBadge::Offline => Presence::Offline,
            ChannelBadge::Ambiguous => Presence::Ambiguous,
            ChannelBadge::Occupied | ChannelBadge::Unverified => Presence::Unverified,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveBenchEntry {
    pub bindings: Vec<crate::bench::Binding>,
    pub bench_id: String,
    pub alias: String,
    pub target_id: String,
    pub profile_ref: String,
    pub binding_revision: u64,
    pub status: String,
    pub online: bool,
    pub occupied: bool,
    pub ambiguous: bool,
    pub available: bool,
    pub reason: Option<String>,
    /// 四通道及扩展通道实时状态（键：serial / debug / rtt / ssh / logic / power）。
    pub channels: Vec<LiveChannelCard>,
}

impl LiveBenchEntry {
    pub fn channel(&self, key: &str) -> Option<&LiveChannelCard> {
        self.channels.iter().find(|card| card.channel == key)
    }

    /// 按原型四槽位顺序（SWD=debug / UART=serial / PWR=power / LA=logic）取通道卡。
    pub fn slot_card(&self, role: BindingRole) -> Option<&LiveChannelCard> {
        let key = match role {
            BindingRole::Probe => "debug",
            BindingRole::Serial => "serial",
            BindingRole::Power => "power",
            BindingRole::Logic => "logic",
            BindingRole::Ssh => "ssh",
        };
        self.channel(key)
    }

    /// 只有观测新鲜、板卡在线、无歧义、可用时才报在线。
    pub fn verified_online(&self, observation_stale: bool) -> bool {
        !observation_stale && self.online && self.available && !self.ambiguous && !self.occupied
    }
}

/// 一个未绑定候选设备的只读盘点条目。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveCandidateEntry {
    pub candidate_id: String,
    pub channel: String,
    pub role: Option<String>,
    pub status: String,
    pub identity_status: String,
    pub identity_verified: bool,
    pub stable_device_id: Option<String>,
    pub identity_source: Option<String>,
    pub candidate_source: Option<String>,
    pub online: bool,
    pub occupied: bool,
    pub ambiguous: bool,
    pub available: bool,
    pub allowed_to_bind: bool,
    pub reason: Option<String>,
    pub preconditions: Vec<String>,
}

/// `bench_list` 完整只读实时快照。
#[derive(Clone, Debug, PartialEq)]
pub struct LiveBenchInventory {
    pub project_key: String,
    pub observation: LiveBenchObservation,
    pub benches: Vec<LiveBenchEntry>,
    pub candidates: Vec<LiveCandidateEntry>,
    pub bench_count: u64,
    pub candidate_count: u64,
    pub available_candidates: u64,
    pub unavailable_candidates: u64,
}

/// `bench_resolve` 成功结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveBenchResolution {
    pub bench_id: String,
    pub binding_revision: u64,
    pub role: String,
    pub profile_ref: String,
    pub device_ref: String,
    pub probe_ref: Option<String>,
}

/// `bench_bind` 写入参数（前端严格契约，后端未就绪时 Host 返回 `mcp/tool-not-implemented`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveBindRequest {
    pub project_key: String,
    pub bench_id: Option<String>,
    pub expected_revision: u64,
    pub target_id: String,
    pub alias: String,
    pub profile_ref: String,
    /// 已校验的 `bindings` JSON 数组文本（绝不包含 secrets/hostEvidence）。
    pub bindings_json: String,
}

/// `bench_unbind` 写入参数（CAS expectedRevision）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveUnbindRequest {
    pub project_key: String,
    pub bench_id: String,
    pub expected_revision: u64,
}

/// 后台异步 Bench 请求种类。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LiveBenchOp {
    List { project_key: String },
    Resolve {
        project_key: String,
        bench_id: Option<String>,
        role: Option<String>,
    },
    Identify {
        project_key: String,
        candidate_id: String,
        profile_ref: Option<String>,
        probe_ref: Option<String>,
    },
    Bind(LiveBindRequest),
    Unbind(LiveUnbindRequest),
}

/// 后台异步 Bench 响应结果。
#[derive(Clone, Debug)]
pub enum LiveBenchResult {
    Listed(Result<LiveBenchInventory, LiveBenchUnavailable>),
    Resolved(Result<LiveBenchResolution, LiveBenchUnavailable>),
    Identified(Result<Json, LiveBenchUnavailable>),
    Bound(Result<Json, LiveBenchUnavailable>),
    Unbound(Result<Json, LiveBenchUnavailable>),
}

/// 异步请求事件（携带 `request_id` 供主线程丢弃过期响应）。
#[derive(Clone, Debug)]
pub struct LiveBenchEvent {
    pub request_id: u64,
    pub project_key: String,
    pub result: LiveBenchResult,
}

/// 严格校验项目键：非空、无前后空白、无控制字符、禁止保留键 `uncategorized`。
pub fn validate_project_key(project_key: &str) -> Result<String, LiveBenchUnavailable> {
    if let Err(reason) = validate_project_key_strict(project_key) {
        return Err(LiveBenchUnavailable::new(
            CODE_SCOPE_REQUIRED,
            reason,
            format!("projectKey 无效（{reason}）：拒绝发起 Bench 请求"),
        ));
    }
    if project_key == "uncategorized" {
        return Err(LiveBenchUnavailable::new(
            CODE_SCOPE_REQUIRED,
            "reserved-project-key",
            "projectKey 不能使用保留键 uncategorized",
        ));
    }
    Ok(project_key.to_string())
}

fn require_string(obj: &Json, key: &str) -> Result<String, LiveBenchUnavailable> {
    obj.get(key)
        .and_then(Json::as_str)
        .map(str::to_string)
        .ok_or_else(|| {
            LiveBenchUnavailable::new(
                CODE_INVALID_RESPONSE,
                "missing-field",
                format!("Host Bench 响应缺少字符串字段 {key}"),
            )
        })
}

fn optional_string(obj: &Json, key: &str) -> Option<String> {
    match obj.get(key) {
        Some(Json::String(value)) if !value.is_empty() => Some(value.clone()),
        _ => None,
    }
}

fn require_u64(obj: &Json, key: &str) -> Result<u64, LiveBenchUnavailable> {
    let raw = obj.get(key).and_then(Json::as_f64).ok_or_else(|| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "missing-integer",
            format!("Host Bench 响应缺少整数字段 {key}"),
        )
    })?;
    if !raw.is_finite() || raw < 0.0 || raw.fract() != 0.0 || raw > (u64::MAX as f64) {
        return Err(LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "invalid-integer",
            format!("Host Bench 响应字段 {key} 不是合法非负整数"),
        ));
    }
    Ok(raw as u64)
}

fn optional_bool(obj: &Json, key: &str) -> bool {
    obj.get(key).and_then(Json::as_bool).unwrap_or(false)
}

fn string_vec(obj: &Json, key: &str) -> Vec<String> {
    obj.get(key)
        .and_then(Json::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Json::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_channel_card(channel: &str, value: &Json) -> Result<LiveChannelCard, LiveBenchUnavailable> {
    let actual_channel = optional_string(value, "channel").unwrap_or_else(|| channel.to_string());
    if actual_channel != channel {
        return Err(LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "channel-mismatch",
            format!("通道卡片 key={channel} 与字段 channel={actual_channel} 不一致"),
        ));
    }
    Ok(LiveChannelCard {
        channel: actual_channel,
        bound: optional_bool(value, "bound"),
        bindable: optional_bool(value, "bindable"),
        derived: optional_bool(value, "derived"),
        identity_status: optional_string(value, "identityStatus").unwrap_or_else(|| "unbound".to_string()),
        live_state: optional_string(value, "liveState").unwrap_or_else(|| "offline".to_string()),
        status: optional_string(value, "status").unwrap_or_else(|| "offline".to_string()),
        available: optional_bool(value, "available"),
        occupied: optional_bool(value, "occupied"),
        occupied_reason: optional_string(value, "occupiedReason"),
        verified_capabilities: string_vec(value, "verifiedCapabilities"),
        unverified_capabilities: string_vec(value, "unverifiedCapabilities"),
        available_actions: string_vec(value, "availableActions"),
        preconditions: string_vec(value, "preconditions"),
        reason: optional_string(value, "reason"),
    })
}

fn parse_channel_cards(value: &Json) -> Result<Vec<LiveChannelCard>, LiveBenchUnavailable> {
    let Some(Json::Object(entries)) = value.get("channels") else {
        return Ok(Vec::new());
    };
    let mut cards = Vec::with_capacity(entries.len());
    for (key, card_json) in entries {
        cards.push(parse_channel_card(key, card_json)?);
    }
    Ok(cards)
}

/// 解析 `bench_list` 的载荷 JSON（已从 MCP `content[0].text` 解包且 `ok == true`）。
pub fn parse_bench_list_payload(
    expected_project_key: &str,
    payload: &Json,
) -> Result<LiveBenchInventory, LiveBenchUnavailable> {
    let project_key = require_string(payload, "projectKey")?;
    if project_key != expected_project_key {
        return Err(LiveBenchUnavailable::new(
            CODE_SCOPE_REQUIRED,
            "foreign-project",
            format!("Host 返回 projectKey={project_key} 与当前项目 {expected_project_key} 不一致，已拒绝"),
        ));
    }
    let obs = payload.get("observation").ok_or_else(|| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "missing-observation",
            "Host bench_list 响应缺少 observation 元数据",
        )
    })?;
    let observation = LiveBenchObservation {
        generation: require_u64(obs, "generation")?,
        observed_at: obs
            .get("observedAt")
            .and_then(Json::as_f64)
            .filter(|v| v.is_finite())
            .unwrap_or(0.0),
        stale: optional_bool(obs, "stale"),
    };
    let bench_rows = payload.get("benches").and_then(Json::as_array).ok_or_else(|| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "missing-benches",
            "Host bench_list 响应缺少 benches 数组",
        )
    })?;
    let mut benches = Vec::with_capacity(bench_rows.len());
    for row in bench_rows {
        let bindings = match row.get("bindings") {
            None => Vec::new(),
            Some(value) => crate::bench::validate_bindings_json(value)
                .ok().filter(|rows| rows.iter().all(|b| b.role != BindingRole::Ssh))
                .ok_or_else(|| LiveBenchUnavailable::new(
                    CODE_INVALID_RESPONSE, "invalid-bindings", "Invalid persisted slots",
                ))?,
        };
        benches.push(LiveBenchEntry {
            bindings,
            bench_id: require_string(row, "benchId")?,
            alias: optional_string(row, "alias").unwrap_or_default(),
            target_id: require_string(row, "targetId")?,
            profile_ref: require_string(row, "profileRef")?,
            binding_revision: require_u64(row, "bindingRevision")?,
            status: optional_string(row, "status").unwrap_or_else(|| "bound-offline".to_string()),
            online: optional_bool(row, "online"),
            occupied: optional_bool(row, "occupied"),
            ambiguous: optional_bool(row, "ambiguous"),
            available: optional_bool(row, "available"),
            reason: optional_string(row, "reason"),
            channels: parse_channel_cards(row)?,
        });
    }
    let candidate_rows = payload
        .get("candidates")
        .and_then(Json::as_array)
        .ok_or_else(|| {
            LiveBenchUnavailable::new(
                CODE_INVALID_RESPONSE,
                "missing-candidates",
                "Host bench_list 响应缺少 candidates 数组",
            )
        })?;
    let mut candidates = Vec::with_capacity(candidate_rows.len());
    for row in candidate_rows {
        candidates.push(LiveCandidateEntry {
            candidate_id: require_string(row, "candidateId")?,
            channel: optional_string(row, "channel").unwrap_or_default(),
            role: optional_string(row, "role"),
            status: optional_string(row, "status").unwrap_or_else(|| "candidate".to_string()),
            identity_status: optional_string(row, "identityStatus")
                .unwrap_or_else(|| "candidate-unverified".to_string()),
            identity_verified: optional_bool(row, "identityVerified"),
            stable_device_id: optional_string(row, "stableDeviceId"),
            identity_source: optional_string(row, "identitySource"),
            candidate_source: optional_string(row, "candidateSource"),
            online: optional_bool(row, "online"),
            occupied: optional_bool(row, "occupied"),
            ambiguous: optional_bool(row, "ambiguous"),
            available: optional_bool(row, "available"),
            allowed_to_bind: optional_bool(row, "allowedToBind"),
            reason: optional_string(row, "reason"),
            preconditions: string_vec(row, "preconditions"),
        });
    }
    let counts = payload.get("counts");
    let bench_count = counts
        .and_then(|c| require_u64(c, "benches").ok())
        .unwrap_or(benches.len() as u64);
    let candidate_count = counts
        .and_then(|c| require_u64(c, "candidates").ok())
        .unwrap_or(candidates.len() as u64);
    let available_candidates = counts
        .and_then(|c| require_u64(c, "availableCandidates").ok())
        .unwrap_or_else(|| candidates.iter().filter(|c| c.available).count() as u64);
    let unavailable_candidates = counts
        .and_then(|c| require_u64(c, "unavailableCandidates").ok())
        .unwrap_or_else(|| candidates.iter().filter(|c| !c.available).count() as u64);

    Ok(LiveBenchInventory {
        project_key,
        observation,
        benches,
        candidates,
        bench_count,
        candidate_count,
        available_candidates,
        unavailable_candidates,
    })
}

/// 解析 `bench_resolve` 载荷 JSON。
pub fn parse_bench_resolve_payload(payload: &Json) -> Result<LiveBenchResolution, LiveBenchUnavailable> {
    Ok(LiveBenchResolution {
        bench_id: require_string(payload, "benchId")?,
        binding_revision: require_u64(payload, "bindingRevision")?,
        role: require_string(payload, "role")?,
        profile_ref: require_string(payload, "profileRef")?,
        device_ref: require_string(payload, "deviceRef")?,
        probe_ref: optional_string(payload, "probeRef"),
    })
}

/// 从 JSON-RPC `/mcp` 响应文本解包 `{ ok, ... }` 工具载荷。
fn unwrap_mcp_tool_payload(status: u16, body: &str) -> Result<Json, LiveBenchUnavailable> {
    if status == 401 || status == 403 {
        return Err(LiveBenchUnavailable::new(
            CODE_SCOPE_REQUIRED,
            "unauthorized",
            format!("Host /mcp 拒绝访问（HTTP {status}）"),
        ));
    }
    if status != 200 {
        return Err(LiveBenchUnavailable::new(
            format!("http/{status}"),
            "http-error",
            format!("Host /mcp 返回 HTTP {status}"),
        ));
    }
    let rpc = parse_json_strict(body).map_err(|err| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "invalid-json",
            format!("Host /mcp 响应不是合法 JSON：{err}"),
        )
    })?;
    if let Some(error) = rpc.get("error") {
        let code = optional_string(error, "code").unwrap_or_else(|| {
            error
                .get("code")
                .and_then(Json::as_f64)
                .map(|n| format!("jsonrpc/{}", n as i64))
                .unwrap_or_else(|| CODE_INVALID_RESPONSE.to_string())
        });
        let message = optional_string(error, "message").unwrap_or_else(|| "MCP 协议错误".to_string());
        return Err(LiveBenchUnavailable::new(code, "jsonrpc-error", message));
    }
    let result = rpc.get("result").ok_or_else(|| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "missing-result",
            "Host /mcp 响应缺少 result 字段",
        )
    })?;
    let content_text = result
        .get("content")
        .and_then(Json::as_array)
        .and_then(|items| items.first())
        .and_then(|item| item.get("text"))
        .and_then(Json::as_str)
        .ok_or_else(|| {
            LiveBenchUnavailable::new(
                CODE_INVALID_RESPONSE,
                "missing-content",
                "Host /mcp 响应缺少 content[0].text",
            )
        })?;
    let payload = parse_json_strict(content_text).map_err(|err| {
        LiveBenchUnavailable::new(
            CODE_INVALID_RESPONSE,
            "invalid-payload-json",
            format!("Host Bench 工具载荷不是合法 JSON：{err}"),
        )
    })?;
    let is_error = result.get("isError").and_then(Json::as_bool).unwrap_or(false);
    if is_error || payload.get("ok").and_then(Json::as_bool) != Some(true) {
        let err = payload.get("error");
        let code = err
            .and_then(|e| optional_string(e, "code"))
            .unwrap_or_else(|| CODE_INVALID_RESPONSE.to_string());
        let reason = err
            .and_then(|e| e.get("details"))
            .and_then(|d| optional_string(d, "reason"))
            .unwrap_or_else(|| "tool-error".to_string());
        let message = err
            .and_then(|e| optional_string(e, "message"))
            .unwrap_or_else(|| format!("Bench 工具返回失败（{code}）"));
        return Err(LiveBenchUnavailable::new(code, reason, message));
    }
    Ok(payload)
}

fn call_mcp_tool(
    target: &HostTarget,
    request_id: u64,
    tool_name: &str,
    arguments_json: &str,
    timeout: Duration,
) -> Result<Json, LiveBenchUnavailable> {
    if let Some(epoch) = target.private_generation() {
        let action = tool_name.replacen('_', ".", 1);
        let response = crate::private_shell::call(epoch, &action, arguments_json, false, timeout)
            .map_err(|e| LiveBenchUnavailable::new(CODE_TRANSPORT, "private-pipe", e))?;
        if response.get("ok").and_then(Json::as_bool) != Some(true) {
            let code = response.get("error").and_then(|e| optional_string(e, "code"))
                .unwrap_or_else(|| CODE_INVALID_RESPONSE.to_string());
            return Err(LiveBenchUnavailable::new(code, "private-denied", "Host rejected Bench request"));
        }
        return response.get("value").cloned().ok_or_else(||
            LiveBenchUnavailable::new(CODE_INVALID_RESPONSE, "missing-value", "Missing Host result"));
    }
    let body = format!(
        "{{\"jsonrpc\":\"2.0\",\"id\":{request_id},\"method\":\"tools/call\",\"params\":{{\"name\":\"{}\",\"arguments\":{arguments_json}}}}}",
        json_escape(tool_name)
    );
    let (status, text) = http_request_with(
        &target.host,
        target.port,
        "POST",
        BENCH_MCP_ENDPOINT,
        Some(&target.token),
        Some(&body),
        timeout,
    )
    .map_err(|err| LiveBenchUnavailable::new(CODE_TRANSPORT, "transport-error", err))?;
    unwrap_mcp_tool_payload(status, &text)
}

fn reject_forbidden_bind_secrets(bindings_json: &str) -> Result<(), LiveBenchUnavailable> {
    let parsed = parse_json_strict(bindings_json).map_err(|err| {
        LiveBenchUnavailable::new(
            "bench/invalid-binding",
            "invalid-bindings-json",
            format!("bindings JSON 无效：{err}"),
        )
    })?;
    let Some(rows) = parsed.as_array() else {
        return Err(LiveBenchUnavailable::new(
            "bench/invalid-binding",
            "bindings-not-array",
            "bindings 必须是数组",
        ));
    };
    if rows.is_empty() {
        return Err(LiveBenchUnavailable::new(
            "bench/invalid-binding",
            "bindings-empty",
            "bindings 不能为空",
        ));
    }
    for row in rows {
        for forbidden in ["privateKey", "privateKeyPem", "password", "passphrase", "hostEvidence"] {
            if row.get(forbidden).is_some() {
                return Err(LiveBenchUnavailable::new(
                    "bench/secret-field-forbidden",
                    "forbidden-client-field",
                    format!("禁止客户端提交敏感/伪造证据字段：{forbidden}"),
                ));
            }
        }
        if row.get("role").and_then(Json::as_str) == Some("rtt") {
            return Err(LiveBenchUnavailable::new(
                "bench/rtt-not-bindable",
                "rtt-not-bindable",
                "RTT 是派生能力，不可作为物理通道绑定",
            ));
        }
    }
    Ok(())
}

/// 同步执行一次 Bench MCP 请求（供独立后台线程调用；禁止在 UI 线程直接调用）。
pub fn execute_bench_op(
    target: &HostTarget,
    request_id: u64,
    op: &LiveBenchOp,
    timeout: Duration,
) -> LiveBenchResult {
    match op {
        LiveBenchOp::List { project_key } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(err) => return LiveBenchResult::Listed(Err(err)),
            };
            let args = format!("{{\"project\":\"{}\",\"includeBindings\":true}}", json_escape(&project));
            let res = call_mcp_tool(target, request_id, "bench_list", &args, timeout)
                .and_then(|payload| parse_bench_list_payload(&project, &payload));
            LiveBenchResult::Listed(res)
        }
        LiveBenchOp::Resolve { project_key, bench_id, role } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(err) => return LiveBenchResult::Resolved(Err(err)),
            };
            let mut fields = vec![format!("\"project\":\"{}\"", json_escape(&project))];
            if let Some(id) = bench_id {
                fields.push(format!("\"benchId\":\"{}\"", json_escape(id)));
            }
            if let Some(r) = role {
                fields.push(format!("\"role\":\"{}\"", json_escape(r)));
            }
            let args = format!("{{{}}}", fields.join(","));
            let res = call_mcp_tool(target, request_id, "bench_resolve", &args, timeout)
                .and_then(|payload| parse_bench_resolve_payload(&payload));
            LiveBenchResult::Resolved(res)
        }
        LiveBenchOp::Identify {
            project_key,
            candidate_id,
            profile_ref,
            probe_ref,
        } => {
            let project = match validate_project_key(project_key) {
                Ok(p) => p,
                Err(err) => return LiveBenchResult::Identified(Err(err)),
            };
            let mut fields = vec![
                format!("\"project\":\"{}\"", json_escape(&project)),
                format!("\"candidateId\":\"{}\"", json_escape(candidate_id)),
            ];
            if let Some(p) = profile_ref {
                fields.push(format!("\"profileRef\":\"{}\"", json_escape(p)));
            }
            if let Some(p) = probe_ref {
                fields.push(format!("\"probeRef\":\"{}\"", json_escape(p)));
            }
            let args = format!("{{{}}}", fields.join(","));
            let res = call_mcp_tool(target, request_id, "bench_identify", &args, timeout);
            LiveBenchResult::Identified(res)
        }
        LiveBenchOp::Bind(req) => {
            let project = match validate_project_key(&req.project_key) {
                Ok(p) => p,
                Err(err) => return LiveBenchResult::Bound(Err(err)),
            };
            if let Err(err) = reject_forbidden_bind_secrets(&req.bindings_json) {
                return LiveBenchResult::Bound(Err(err));
            }
            let mut fields = vec![
                format!("\"project\":\"{}\"", json_escape(&project)),
                format!("\"expectedRevision\":{}", req.expected_revision),
                format!("\"targetId\":\"{}\"", json_escape(&req.target_id)),
                format!("\"alias\":\"{}\"", json_escape(&req.alias)),
                format!("\"profileRef\":\"{}\"", json_escape(&req.profile_ref)),
                format!("\"bindings\":{}", req.bindings_json),
            ];
            if let Some(id) = &req.bench_id {
                fields.push(format!("\"benchId\":\"{}\"", json_escape(id)));
            }
            let args = format!("{{{}}}", fields.join(","));
            let res = call_mcp_tool(target, request_id, "bench_bind", &args, timeout);
            LiveBenchResult::Bound(res)
        }
        LiveBenchOp::Unbind(req) => {
            let project = match validate_project_key(&req.project_key) {
                Ok(p) => p,
                Err(err) => return LiveBenchResult::Unbound(Err(err)),
            };
            let args = format!(
                "{{\"project\":\"{}\",\"benchId\":\"{}\",\"expectedRevision\":{}}}",
                json_escape(&project),
                json_escape(&req.bench_id),
                req.expected_revision
            );
            let res = call_mcp_tool(target, request_id, "bench_unbind", &args, timeout);
            LiveBenchResult::Unbound(res)
        }
    }
}

/// 异步非阻塞 Bench 工作句柄（独立线程 + 有界队列，永不阻塞 UI 线程）。
pub struct LiveBenchClient {
    tx: SyncSender<(HostTarget, u64, LiveBenchOp)>,
}

pub(crate) fn dispatch_bench_op(
    target: &HostTarget, request_id: u64, op: LiveBenchOp, on_event: impl Fn(LiveBenchEvent),
) {
    let project_key = match &op {
        LiveBenchOp::List { project_key }
        | LiveBenchOp::Resolve { project_key, .. }
        | LiveBenchOp::Identify { project_key, .. } => project_key.clone(),
        LiveBenchOp::Bind(req) => req.project_key.clone(),
        LiveBenchOp::Unbind(req) => req.project_key.clone(),
    };
    let result = execute_bench_op(target, request_id, &op, BENCH_MCP_TIMEOUT);
    let refresh = matches!(&result,
        LiveBenchResult::Bound(Ok(_)) | LiveBenchResult::Unbound(Ok(_)));
    on_event(LiveBenchEvent { request_id, project_key: project_key.clone(), result });
    if refresh {
        let list = LiveBenchOp::List { project_key: project_key.clone() };
        let result = execute_bench_op(target, request_id, &list, BENCH_MCP_TIMEOUT);
        on_event(LiveBenchEvent { request_id, project_key, result });
    }
}

impl LiveBenchClient {
    pub fn spawn<F>(on_event: F) -> Self
    where
        F: Fn(LiveBenchEvent) + Send + 'static,
    {
        let (tx, rx) = mpsc::sync_channel::<(HostTarget, u64, LiveBenchOp)>(8);
        thread::spawn(move || {
            while let Ok((target, request_id, op)) = rx.recv() {
                dispatch_bench_op(&target, request_id, op, &on_event);
            }
        });
        Self { tx }
    }

    pub fn submit(
        &self,
        target: HostTarget,
        request_id: u64,
        op: LiveBenchOp,
    ) -> Result<(), LiveBenchUnavailable> {
        self.tx.try_send((target, request_id, op)).map_err(|_| {
            LiveBenchUnavailable::new(CODE_QUEUE_FULL, "queue-full", "Bench 请求队列已满")
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};

    fn spawn_fake_mcp_host(
        status: u16,
        tool_payload_json: &str,
        is_error: bool,
    ) -> (HostTarget, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let port = listener.local_addr().unwrap().port();
        let captured = Arc::new(Mutex::new(Vec::new()));
        let captured_clone = Arc::clone(&captured);
        let payload = tool_payload_json.to_string();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0u8; 8192];
                let n = stream.read(&mut buf).unwrap_or(0);
                captured_clone
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).to_string());
                let escaped = json_escape(&payload);
                let body = format!(
                    "{{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"{escaped}\"}}],\"isError\":{}}}}}",
                    if is_error { "true" } else { "false" }
                );
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (
            HostTarget {
                private_epoch: None,
                host: "127.0.0.1".to_string(),
                port,
                token: "test-token".to_string(),
            },
            captured,
            handle,
        )
    }

    fn sample_bench_list_payload(project_key: &str, stale: bool) -> String {
        format!(
            r#"{{
  "ok": true,
  "projectKey": "{project_key}",
  "observation": {{"generation": 7, "observedAt": 1730000000000, "stale": {stale}}},
  "benches": [{{
    "benchId": "bench-0123456789abcdef0123456789abcdef",
    "alias": "U5-Main",
    "targetId": "stm32u5a5:00112233445566778899aabb",
    "profileRef": "stm32u5a5",
    "bindingRevision": 3,
    "bindings": [
      {{"role":"probe","stableDeviceId":"bench-v1:probe:usb-serial:PROBE1","identitySource":"usb-descriptor-serial"}},
      {{"role":"serial","stableDeviceId":"bench-v1:serial:usb-serial:SERIAL1","identitySource":"usb-descriptor-serial"}},
      {{"role":"power","stableDeviceId":"bench-v1:power:usb-serial:POWER1","identitySource":"usb-descriptor-serial"}},
      {{"role":"logic","stableDeviceId":"bench-v1:logic:usb-serial:LOGIC1","identitySource":"usb-descriptor-serial"}}
    ],
    "status": "bound-online",
    "online": true,
    "occupied": false,
    "ambiguous": false,
    "available": true,
    "reason": null,
    "channels": {{
      "debug": {{"channel":"debug","bound":true,"bindable":false,"identityStatus":"bound","liveState":"verified-online","status":"online","available":true,"verifiedCapabilities":["debug"],"unverifiedCapabilities":["control"],"availableActions":["debug-open"],"preconditions":[]}},
      "serial": {{"channel":"serial","bound":true,"bindable":true,"identityStatus":"bound","liveState":"verified-online","status":"online","available":true,"verifiedCapabilities":["serial","stream"],"unverifiedCapabilities":["control"],"availableActions":["open"],"preconditions":[]}},
      "power": {{"channel":"power","bound":true,"bindable":true,"identityStatus":"bound","liveState":"occupied","status":"unverified","available":false,"occupied":true,"occupiedReason":"session-occupied","verifiedCapabilities":[],"unverifiedCapabilities":["power"],"availableActions":[],"preconditions":["release-occupancy"],"reason":"channel-occupied"}},
      "logic": {{"channel":"logic","bound":true,"bindable":true,"identityStatus":"bound","liveState":"offline","status":"offline","available":false,"verifiedCapabilities":[],"unverifiedCapabilities":["logic"],"availableActions":[],"preconditions":["device-online"],"reason":"channel-offline"}},
      "rtt": {{"channel":"rtt","bound":false,"bindable":false,"derived":true,"identityStatus":"unbound","liveState":"offline","status":"offline","available":false,"verifiedCapabilities":[],"unverifiedCapabilities":["rtt"],"availableActions":[],"preconditions":["debug-session-active"],"reason":"rtt-unverified"}},
      "ssh": {{"channel":"ssh","bound":false,"bindable":true,"identityStatus":"unbound","liveState":"offline","status":"offline","available":false,"verifiedCapabilities":[],"unverifiedCapabilities":["ssh"],"availableActions":[],"preconditions":["bound"],"reason":"not-bound"}}
    }}
  }}],
  "candidates": [{{
    "candidateId": "candidate-0123456789abcdef",
    "channel": "logic",
    "role": "logic",
    "status": "identity-verified",
    "identityStatus": "unbound",
    "identityVerified": true,
    "stableDeviceId": "bench-v1:logic:usb-serial:ABC123",
    "identitySource": "usb-descriptor-serial",
    "candidateSource": null,
    "online": true,
    "occupied": false,
    "available": true,
    "allowedToBind": true,
    "reason": null,
    "preconditions": []
  }}],
  "counts": {{"benches": 1, "candidates": 1, "availableCandidates": 1, "unavailableCandidates": 0}}
}}"#
        )
    }

    #[test]
    fn bench_list_parses_four_channel_live_state_and_stale_guard() {
        let payload = sample_bench_list_payload("proj-a", false);
        let (target, captured, handle) = spawn_fake_mcp_host(200, &payload, false);
        let res = execute_bench_op(
            &target,
            1,
            &LiveBenchOp::List { project_key: "proj-a".into() },
            Duration::from_secs(3),
        );
        handle.join().unwrap();
        let req = captured.lock().unwrap()[0].clone();
        assert!(req.contains("POST /mcp HTTP/1.1"));
        assert!(req.contains("\"name\":\"bench_list\""));
        assert!(req.contains("x-skylight-token: test-token"));

        let LiveBenchResult::Listed(Ok(inv)) = res else {
            panic!("expected Listed(Ok), got {res:?}");
        };
        assert_eq!(inv.project_key, "proj-a");
        assert_eq!(inv.benches.len(), 1);
        let bench = &inv.benches[0];
        assert!(req.contains("\"includeBindings\":true"));
        assert_eq!(bench.bindings.len(), 4);
        assert!(bench.verified_online(false));
        assert!(!bench.verified_online(true), "stale observation must never claim online");
        assert_eq!(bench.slot_card(BindingRole::Probe).unwrap().badge(false), ChannelBadge::Online);
        assert_eq!(bench.slot_card(BindingRole::Probe).unwrap().badge(true), ChannelBadge::Unverified);
        assert_eq!(bench.slot_card(BindingRole::Serial).unwrap().badge(false), ChannelBadge::Online);
        assert_eq!(bench.slot_card(BindingRole::Power).unwrap().badge(false), ChannelBadge::Occupied);
        assert_eq!(bench.slot_card(BindingRole::Logic).unwrap().badge(false), ChannelBadge::Offline);
        assert_eq!(inv.candidates.len(), 1);
        assert!(inv.candidates[0].allowed_to_bind);
    }

    #[test]
    fn bench_list_rejects_foreign_project_payload() {
        let payload = sample_bench_list_payload("proj-b", false);
        let (target, _captured, handle) = spawn_fake_mcp_host(200, &payload, false);
        let res = execute_bench_op(
            &target,
            1,
            &LiveBenchOp::List { project_key: "proj-a".into() },
            Duration::from_secs(3),
        );
        handle.join().unwrap();
        let LiveBenchResult::Listed(Err(err)) = res else {
            panic!("expected scope error, got {res:?}");
        };
        assert_eq!(err.code, CODE_SCOPE_REQUIRED);
        assert_eq!(err.reason, "foreign-project");
    }

    #[test]
    fn bench_list_surfaces_module_disabled_and_discovery_unavailable() {
        let disabled = r#"{"ok":false,"error":{"code":"mcp/module-disabled","message":"MCP module bench-list is disabled","details":{"reason":"module-disabled"}}}"#;
        let (target, _captured, handle) = spawn_fake_mcp_host(200, disabled, true);
        let res = execute_bench_op(
            &target,
            1,
            &LiveBenchOp::List { project_key: "proj-a".into() },
            Duration::from_secs(3),
        );
        handle.join().unwrap();
        let LiveBenchResult::Listed(Err(err)) = res else {
            panic!("expected module-disabled error");
        };
        assert_eq!(err.code, CODE_MODULE_DISABLED);
        assert!(err.is_backend_gap());
    }

    #[test]
    fn bench_bind_unbind_identify_report_not_implemented_gap_never_fake_ok() {
        let not_impl = r#"{"ok":false,"error":{"code":"mcp/tool-not-implemented","message":"bench_bind is not implemented in this package yet","details":{"reason":"tool-not-implemented"}}}"#;
        let (target, _captured, handle) = spawn_fake_mcp_host(200, not_impl, true);
        let res = execute_bench_op(
            &target,
            1,
            &LiveBenchOp::Bind(LiveBindRequest {
                project_key: "proj-a".into(),
                bench_id: None,
                expected_revision: 0,
                target_id: "stm32u5a5:00112233445566778899aabb".into(),
                alias: "U5".into(),
                profile_ref: "stm32u5a5".into(),
                bindings_json: r#"[{"role":"serial","stableDeviceId":"bench-v1:serial:usb-serial:ABC123","identitySource":"usb-descriptor-serial"}]"#.into(),
            }),
            Duration::from_secs(3),
        );
        handle.join().unwrap();
        let LiveBenchResult::Bound(Err(err)) = res else {
            panic!("expected tool-not-implemented, got {res:?}");
        };
        assert_eq!(err.code, CODE_TOOL_NOT_IMPLEMENTED);
        assert!(err.is_backend_gap());

        let (target2, _captured2, handle2) = spawn_fake_mcp_host(200, not_impl, true);
        let res2 = execute_bench_op(
            &target2,
            2,
            &LiveBenchOp::Unbind(LiveUnbindRequest {
                project_key: "proj-a".into(),
                bench_id: "bench-0123456789abcdef0123456789abcdef".into(),
                expected_revision: 1,
            }),
            Duration::from_secs(3),
        );
        handle2.join().unwrap();
        let LiveBenchResult::Unbound(Err(err2)) = res2 else {
            panic!("expected tool-not-implemented for unbind");
        };
        assert_eq!(err2.code, CODE_TOOL_NOT_IMPLEMENTED);
    }

    #[test]
    fn bench_rejects_invalid_project_and_forbidden_secret_fields_before_network() {
        let dead = HostTarget {
            private_epoch: None,
            host: "127.0.0.1".into(),
            port: 1,
            token: "tok".into(),
        };
        for bad in ["", "  ", "uncategorized", "bad\nkey"] {
            let LiveBenchResult::Listed(Err(err)) = execute_bench_op(
                &dead,
                1,
                &LiveBenchOp::List { project_key: bad.into() },
                Duration::from_millis(200),
            ) else {
                panic!("bad project {bad:?} must fail before network");
            };
            assert_eq!(err.code, CODE_SCOPE_REQUIRED);
        }
        let LiveBenchResult::Bound(Err(secret_err)) = execute_bench_op(
            &dead,
            2,
            &LiveBenchOp::Bind(LiveBindRequest {
                project_key: "proj-a".into(),
                bench_id: None,
                expected_revision: 0,
                target_id: "stm32u5a5:00112233445566778899aabb".into(),
                alias: "U5".into(),
                profile_ref: "stm32u5a5".into(),
                bindings_json: r#"[{"role":"ssh","stableDeviceId":"x","identitySource":"ssh-configured-host-key","password":"secret"}]"#.into(),
            }),
            Duration::from_millis(200),
        ) else {
            panic!("secret field must be rejected before network");
        };
        assert_eq!(secret_err.code, "bench/secret-field-forbidden");
    }

    #[test]
    fn raw_online_without_verified_online_live_state_stays_unverified() {
        let card = LiveChannelCard {
            channel: "serial".into(),
            bound: true,
            bindable: true,
            derived: false,
            identity_status: "bound".into(),
            live_state: "online".into(),
            status: "online".into(),
            available: true,
            occupied: false,
            occupied_reason: None,
            verified_capabilities: vec!["serial".into()],
            unverified_capabilities: Vec::new(),
            available_actions: Vec::new(),
            preconditions: Vec::new(),
            reason: None,
        };
        assert_eq!(card.badge(false), ChannelBadge::Unverified);
        let verified = LiveChannelCard { live_state: "verified-online".into(), ..card };
        assert_eq!(verified.badge(false), ChannelBadge::Online);
        assert_eq!(verified.badge(true), ChannelBadge::Unverified);
    }

    #[test]
    fn bench_resolve_parses_unique_resolution() {
        let payload = r#"{"ok":true,"benchId":"bench-0123456789abcdef0123456789abcdef","bindingRevision":4,"role":"probe","profileRef":"stm32u5a5","deviceRef":"stm32u5a5:00112233445566778899aabb","probeRef":"probe-abc"}"#;
        let (target, _captured, handle) = spawn_fake_mcp_host(200, payload, false);
        let LiveBenchResult::Resolved(Ok(res)) = execute_bench_op(
            &target,
            1,
            &LiveBenchOp::Resolve {
                project_key: "proj-a".into(),
                bench_id: None,
                role: Some("probe".into()),
            },
            Duration::from_secs(3),
        ) else {
            panic!("expected Resolved(Ok)");
        };
        handle.join().unwrap();
        assert_eq!(res.binding_revision, 4);
        assert_eq!(res.probe_ref.as_deref(), Some("probe-abc"));
    }
}
