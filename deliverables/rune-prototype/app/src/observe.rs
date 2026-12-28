//! B6：Debug 只读观测模型（只消费 Host shell-only `devices.list` / `devices.state` 的
//! `recent`、`debugOperations`、`snapshotExcerpt`、`experimentExcerpt`）。
//!
//! 窗口零 `debug.*`：本模块只把 Host 返回的事实做只读投影——合并同 `operationId` 的记录、
//! 按设备缓存最多 64 条、本拍未重新裁决的快照按 `expiresAt` 撤回正文并保留操作标识。
//! 不发起任何调试动作、不补读、不伪造缺失值。

use std::collections::{HashMap, HashSet};

use crate::host_source::{Json, SessionInfo};

/// 每条设备最多保留的过程记录数（窗口侧只读缓存，超出丢最旧；与 Electron v1.3 同口径）。
pub const MAX_RECORDS_PER_DEVICE: usize = 64;
/// 面板里默认展示的最近记录行数；展开的记录即使滑出最近列表也会置顶保留。
pub const VISIBLE_RECORD_ROWS: usize = 5;

#[derive(Clone, Debug, PartialEq)]
pub struct BindingClue {
    pub kind: String,
    pub value: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EndpointView {
    pub endpoint_id: String,
    pub kind: String,
    pub locator: String,
    pub binding: String,
    pub device_id: Option<String>,
    pub present: bool,
    pub binding_evidence: Vec<BindingClue>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeviceView {
    pub device_id: String,
    pub project_key: String,
    pub alias: String,
    pub binding: String,
    pub endpoints: Vec<EndpointView>,
    /// 仅持久身份证据（`device-identity` / `board-id`）的值，用于与会话 `stableId` 字面匹配。
    pub identity_values: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct DeviceList {
    pub devices: Vec<DeviceView>,
    pub unbound_endpoints: Vec<EndpointView>,
    pub captured_at: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EvidenceRef {
    pub kind: String,
    pub snapshot_id: Option<String>,
    pub operation_id: Option<String>,
    pub session_id: Option<String>,
    pub captured_at: Option<f64>,
    pub observed_at: Option<f64>,
    pub expires_at: Option<f64>,
    pub expired: bool,
    pub reason: Option<String>,
}

#[derive(Clone, Debug)]
pub struct OperationRecord {
    pub key: String,
    pub device_id: String,
    pub operation_id: Option<String>,
    pub operation_key: Option<String>,
    pub action: String,
    pub phase: String,
    pub core_state: Option<String>,
    pub restore: Option<String>,
    pub session_id: Option<String>,
    pub observed_at: Option<f64>,
    pub host_time: Option<f64>,
    pub snapshot_id: Option<String>,
    pub snapshot_state: String,
    pub snapshot_expires_at: Option<f64>,
    pub expired: bool,
    pub expired_reason: Option<String>,
    pub stale: bool,
    pub stale_reason: Option<String>,
    pub capture_status: Option<String>,
    pub before: Option<String>,
    pub after: Option<String>,
    pub stop_id: Option<String>,
    pub error: Option<String>,
    pub warning: Option<String>,
    pub simulated: bool,
    pub text: String,
    pub evidence_ref: Option<EvidenceRef>,
    pub result: Option<Json>,
    pub snapshot_excerpt: Option<Json>,
    pub experiment_excerpt: Option<Json>,
    pub experiment_notice: Option<String>,
    pub excerpt_omitted: bool,
    pub body_notice: Option<String>,
    pub first_seen_at: f64,
    pub last_seen_at: f64,
}

impl OperationRecord {
    pub fn body_available(&self) -> bool {
        self.snapshot_excerpt.is_some()
    }

    pub fn operation_label(&self) -> String {
        self.operation_id
            .clone()
            .or_else(|| self.operation_key.clone())
            .unwrap_or_else(|| self.key.clone())
    }
}

#[derive(Clone, Debug, Default)]
pub struct DeviceStateInfo {
    pub feedback_text: Option<String>,
    pub feedback_source: Option<String>,
    pub feedback_observed_at: Option<f64>,
    pub feedback_action: Option<String>,
    pub feedback_operation_id: Option<String>,
    pub latest_key: Option<String>,
    pub recent_text: Option<String>,
    pub recent_source: Option<String>,
    pub recent_time: Option<f64>,
    pub operations_total: Option<u64>,
    pub operations_returned: Option<u64>,
    pub operations_limit: Option<u64>,
    pub operations_truncated: bool,
    pub operations_omitted: Option<u64>,
    pub error: Option<String>,
    pub state_at: Option<f64>,
}

#[derive(Clone, Debug, Default)]
pub struct Store {
    pub devices: Vec<DeviceView>,
    pub unbound: Vec<EndpointView>,
    pub list_at: Option<f64>,
    pub list_error: Option<String>,
    pub states: HashMap<String, DeviceStateInfo>,
    pub records: HashMap<String, Vec<OperationRecord>>,
}

#[derive(Clone, Debug)]
pub struct SessionObserveView<'a> {
    pub device: &'a DeviceView,
    pub state: Option<&'a DeviceStateInfo>,
    pub records: Vec<&'a OperationRecord>,
    pub reading_key: Option<String>,
    pub records_total: usize,
    pub records_truncated: bool,
    pub operations_total: Option<u64>,
    pub operations_returned: Option<u64>,
    pub operations_limit: Option<u64>,
    pub operations_truncated: bool,
    pub list_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SceneTone {
    Normal,
    Muted,
    Warn,
    Danger,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SceneLine {
    pub tone: SceneTone,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ReferenceView {
    pub device_id: String,
    pub operation_id: Option<String>,
    pub snapshot_id: Option<String>,
    pub action: String,
    pub phase: String,
    pub observed_at: Option<f64>,
    pub snapshot_state: String,
    pub body_available: bool,
    pub body_notice: Option<String>,
}

// ────────────────────────────── JSON 小工具 ──────────────────────────────

fn obj<'a>(value: Option<&'a Json>) -> Option<&'a Json> {
    match value {
        Some(value @ Json::Object(_)) => Some(value),
        _ => None,
    }
}

fn arr<'a>(value: Option<&'a Json>) -> &'a [Json] {
    value.and_then(Json::as_array).unwrap_or(&[])
}

fn s(value: Option<&Json>) -> Option<String> {
    value
        .and_then(Json::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn s_any(value: Option<&Json>) -> String {
    value.and_then(Json::as_str).unwrap_or("").to_string()
}

fn n(value: Option<&Json>) -> Option<f64> {
    value.and_then(Json::as_f64).filter(|number| number.is_finite())
}

fn u64_of(value: Option<&Json>) -> Option<u64> {
    n(value).map(|number| if number > 0.0 { number as u64 } else { 0 })
}

fn b(value: Option<&Json>) -> Option<bool> {
    value.and_then(Json::as_bool)
}

fn field<'a>(value: &'a Json, key: &str) -> Option<&'a Json> {
    value.get(key)
}

fn nested<'a>(value: &'a Json, keys: &[&str]) -> Option<&'a Json> {
    let mut current = value;
    for key in keys {
        current = current.get(key)?;
    }
    Some(current)
}

fn opt_text(value: &Json, key: &str) -> Option<String> {
    s(field(value, key))
}

fn restore_of(value: &Json) -> Option<String> {
    match field(value, "restore") {
        Some(Json::String(text)) if !text.is_empty() => Some(text.clone()),
        Some(Json::Object(_)) => s(field(value, "restore").and_then(|v| v.get("status"))).or(Some("unknown".to_string())),
        _ => None,
    }
}

fn parse_evidence_ref(value: Option<&Json>) -> Option<EvidenceRef> {
    let value = obj(value)?;
    Some(EvidenceRef {
        kind: s_any(field(value, "kind")),
        snapshot_id: opt_text(value, "snapshotId"),
        operation_id: opt_text(value, "operationId"),
        session_id: opt_text(value, "sessionId"),
        captured_at: n(field(value, "capturedAt")),
        observed_at: n(field(value, "observedAt")),
        expires_at: n(field(value, "expiresAt")),
        expired: b(field(value, "expired")).unwrap_or(false),
        reason: opt_text(value, "reason"),
    })
}

// ────────────────────────────── 设备列表与匹配 ──────────────────────────────

fn parse_clue(value: &Json) -> Option<BindingClue> {
    let kind = s_any(field(value, "kind"));
    let value = s_any(field(value, "value"));
    if kind.is_empty() && value.is_empty() {
        return None;
    }
    Some(BindingClue { kind, value })
}

fn parse_endpoint(value: &Json) -> Option<EndpointView> {
    let endpoint_id = s(field(value, "endpointId"))?;
    Some(EndpointView {
        endpoint_id,
        kind: s_any(field(value, "kind")),
        locator: s_any(field(value, "locator")),
        binding: s_any(field(value, "binding")),
        device_id: opt_text(value, "deviceId"),
        present: b(field(value, "present")).unwrap_or(false),
        binding_evidence: arr(field(value, "bindingEvidence"))
            .iter()
            .filter_map(parse_clue)
            .collect(),
    })
}

fn parse_device(value: &Json) -> Option<DeviceView> {
    let device_id = s(field(value, "deviceId"))?;
    let mut identity_values = Vec::new();
    for clue in arr(field(value, "identityEvidence")) {
        let kind = s_any(field(clue, "kind"));
        if kind != "device-identity" && kind != "board-id" {
            continue;
        }
        if let Some(identity) = s(field(clue, "value")) {
            if !identity_values.contains(&identity) {
                identity_values.push(identity);
            }
        }
    }
    Some(DeviceView {
        device_id,
        project_key: s_any(field(value, "projectKey")),
        alias: s_any(field(value, "alias")),
        binding: s_any(field(value, "binding")),
        endpoints: arr(field(value, "endpoints"))
            .iter()
            .filter_map(parse_endpoint)
            .collect(),
        identity_values,
    })
}

pub fn parse_device_list(json: &Json) -> DeviceList {
    DeviceList {
        devices: arr(field(json, "devices"))
            .iter()
            .filter_map(parse_device)
            .collect(),
        unbound_endpoints: arr(field(json, "unboundEndpoints"))
            .iter()
            .filter_map(parse_endpoint)
            .collect(),
        captured_at: n(field(json, "capturedAt")),
    }
}

/// 按会话自己的端点线索匹配设备（与 Electron v1.3 同口径：只认 `locator` /
/// `bindingEvidence[].value` 与 `path`/`stableId` 字面相等，不看当前焦点、不按名字猜）。
///
/// 补充：真实 Host 里串口会话端点通常是未绑定端点（deviceId 为空），而调试设备只带
/// USB-JTAG 探针端点；此时允许用**持久身份证据**（`device-identity`/`board-id`）与会话
/// `stableId` 字面相等来关联，且只在唯一设备（或唯一 confirmed）时成立。
pub fn device_for_session<'a>(list: &'a DeviceList, session: &SessionInfo) -> Option<&'a DeviceView> {
    device_for_devices(&list.devices, session)
}

/// 同一匹配逻辑，可直接对窗口缓存的设备数组使用（`session_view` 不再重建 DeviceList）。
pub fn device_for_devices<'a>(
    devices: &'a [DeviceView],
    session: &SessionInfo,
) -> Option<&'a DeviceView> {
    let mut keys: Vec<&str> = Vec::new();
    if !session.path.is_empty() {
        keys.push(session.path.as_str());
    }
    if !session.stable_id.is_empty() {
        keys.push(session.stable_id.as_str());
    }
    if keys.is_empty() {
        return None;
    }
    let mut matches: Vec<&DeviceView> = if session.is_debug() {
        // PR-B：调试会话的观测投影只带 deviceRef；只与设备列表里的 deviceId /
        // 端点 locator 字面匹配，不按名字或当前焦点猜测。
        devices
            .iter()
            .filter(|device| {
                keys.contains(&device.device_id.as_str())
                    || device
                        .endpoints
                        .iter()
                        .any(|endpoint| keys.contains(&endpoint.locator.as_str()))
            })
            .collect()
    } else {
        devices
            .iter()
            .filter(|device| {
                device.endpoints.iter().any(|endpoint| {
                    endpoint.kind == "serial"
                        && (keys.contains(&endpoint.locator.as_str())
                            || endpoint
                                .binding_evidence
                                .iter()
                                .any(|clue| keys.contains(&clue.value.as_str())))
                })
            })
            .collect()
    };
    if matches.is_empty() && !session.stable_id.is_empty() {
        matches = devices
            .iter()
            .filter(|device| {
                device
                    .identity_values
                    .iter()
                    .any(|value| value == &session.stable_id)
            })
            .collect();
    }
    if matches.is_empty() {
        return None;
    }
    if matches.len() == 1 {
        return Some(matches[0]);
    }
    let confirmed: Vec<&DeviceView> = matches
        .iter()
        .copied()
        .filter(|device| device.binding == "confirmed")
        .collect();
    if confirmed.len() == 1 {
        return Some(confirmed[0]);
    }
    None
}

pub fn apply_device_list(store: &mut Store, json: &Json, sessions: &[SessionInfo], at: f64) {
    let parsed = parse_device_list(json);
    let mut wanted: Vec<String> = Vec::new();
    for session in sessions
        .iter()
        .filter(|session| session.session_type == "serial" || session.is_debug())
    {
        if let Some(device) = device_for_session(&parsed, session) {
            if !wanted.contains(&device.device_id) {
                wanted.push(device.device_id.clone());
            }
        }
    }
    store.devices = parsed.devices;
    store.unbound = parsed.unbound_endpoints;
    store.list_at = Some(at);
    store.list_error = None;
    // 与 Electron v1.3 同口径：设备不在当前会话匹配集合里就清理它的缓存与反馈。
    store.states.retain(|device_id, _| wanted.contains(device_id));
    store.records.retain(|device_id, _| wanted.contains(device_id));
}

pub fn set_list_error(store: &mut Store, message: String, at: f64) {
    store.list_error = Some(message);
    store.list_at = Some(at);
}

pub fn apply_device_state_error(store: &mut Store, device_id: &str, message: String, at: f64) {
    let state = store.states.entry(device_id.to_string()).or_default();
    state.error = Some(message);
    state.state_at = Some(at);
}

// ────────────────────────────── 记录解析与合并 ──────────────────────────────

fn short_text_hash(text: &str) -> String {
    let mut hash: u32 = 5381;
    for ch in text.chars() {
        hash = hash.wrapping_mul(33).wrapping_add(ch as u32);
    }
    format!("{hash:x}")
}

pub fn record_key_of(feedback: &Json, evidence_ref: Option<&EvidenceRef>) -> Option<String> {
    let result = obj(field(feedback, "result"));
    let operation_id = opt_text(feedback, "operationId")
        .or_else(|| result.and_then(|value| opt_text(value, "operationId")));
    if let Some(operation_id) = operation_id {
        return Some(format!("op:{operation_id}"));
    }
    if let Some(operation_key) = opt_text(feedback, "operationKey") {
        return Some(format!("host:{operation_key}"));
    }
    let ref_value = evidence_ref
        .cloned()
        .or_else(|| parse_evidence_ref(field(feedback, "evidenceRef")));
    let action = opt_text(feedback, "action")
        .or_else(|| result.and_then(|value| opt_text(value, "action")))
        .unwrap_or_default();
    let phase = opt_text(feedback, "phase")
        .or_else(|| result.and_then(|value| opt_text(value, "phase")))
        .unwrap_or_default();
    let observed_at = n(field(feedback, "observedAt"))
        .or_else(|| n(field(feedback, "hostTime")))
        .map(|value| format!("{value:.0}"))
        .unwrap_or_default();
    let snapshot_id = opt_text(feedback, "snapshotId")
        .or_else(|| ref_value.as_ref().and_then(|value| value.snapshot_id.clone()))
        .unwrap_or_default();
    let session_id = opt_text(feedback, "sessionId")
        .or_else(|| result.and_then(|value| opt_text(value, "sessionId")))
        .unwrap_or_default();
    let text = field(feedback, "text").and_then(Json::as_str).unwrap_or("");
    Some(format!(
        "fb:{action}|{phase}|{observed_at}|{snapshot_id}|{session_id}|{}",
        short_text_hash(text)
    ))
}

fn notice_for(state: &str, _reason: &str) -> String {
    match state {
        "expired" => "正文已过期".to_string(),
        "evicted" => "正文已淘汰".to_string(),
        "mismatch" => "正文不可用（作用域不匹配）".to_string(),
        "unknown" => "正文不可用（有效期未知）".to_string(),
        _ => "正文不可用".to_string(),
    }
}

fn excerpt_state(excerpt: &Json) -> (bool, String, Option<String>) {
    let available = b(field(excerpt, "available")).unwrap_or(false);
    let state = s(field(excerpt, "state")).unwrap_or_else(|| {
        if available { "available".to_string() } else { "expired".to_string() }
    });
    let reason = s(field(excerpt, "reason"));
    (available, state, reason)
}

fn build_record(
    device_id: &str,
    feedback: &Json,
    evidence_override: Option<&Json>,
    now: f64,
    existing: Option<&OperationRecord>,
) -> Option<OperationRecord> {
    if field(feedback, "source").and_then(Json::as_str) != Some("debug") {
        return None;
    }
    let result = obj(field(feedback, "result")).cloned();
    let result_ref = result.as_ref();
    let evidence_ref = parse_evidence_ref(field(feedback, "evidenceRef"))
        .or_else(|| parse_evidence_ref(evidence_override))
        .or_else(|| result_ref.and_then(|value| parse_evidence_ref(field(value, "evidenceRef"))));
    let key = record_key_of(feedback, evidence_ref.as_ref())?;
    let operation_id = opt_text(feedback, "operationId")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "operationId")));
    let action = opt_text(feedback, "action")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "action")))
        .unwrap_or_default();
    let phase = opt_text(feedback, "phase")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "phase")))
        .unwrap_or_default();
    let core_state = opt_text(feedback, "coreState")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "coreState")));
    let restore = restore_of(feedback).or_else(|| result_ref.and_then(restore_of));
    let session_id = opt_text(feedback, "sessionId")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "sessionId")));
    let observed_at = n(field(feedback, "observedAt"))
        .or_else(|| n(field(feedback, "hostTime")))
        .or_else(|| result_ref.and_then(|value| n(field(value, "observedAt"))))
        .or_else(|| result_ref.and_then(|value| n(field(value, "hostTime"))));
    let host_time = n(field(feedback, "hostTime"));
    let snapshot_id = opt_text(feedback, "snapshotId")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "snapshotId")))
        .or_else(|| evidence_ref.as_ref().and_then(|value| value.snapshot_id.clone()));
    let host_snapshot_state = opt_text(feedback, "snapshotState")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "snapshotState")));
    let host_expired = b(field(feedback, "expired"))
        .or_else(|| result_ref.and_then(|value| b(field(value, "expired"))))
        .unwrap_or(false);
    let host_expired_reason = opt_text(feedback, "expiredReason")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "expiredReason")));
    let snapshot_expires_at = n(field(feedback, "snapshotExpiresAt"))
        .or_else(|| result_ref.and_then(|value| n(field(value, "snapshotExpiresAt"))))
        .or_else(|| evidence_ref.as_ref().and_then(|value| value.expires_at));
    let stale = b(field(feedback, "stale")).unwrap_or(false);
    let stale_reason = opt_text(feedback, "staleReason");
    let capture_status = opt_text(feedback, "captureStatus")
        .or_else(|| result_ref.and_then(|value| opt_text(value, "captureStatus")));
    let before = opt_text(feedback, "before");
    let after = opt_text(feedback, "after");
    let stop_id = opt_text(feedback, "stopId");
    let error = opt_text(feedback, "error");
    let warning = opt_text(feedback, "warning");
    let simulated = b(field(feedback, "simulated")).unwrap_or(false);
    let text = field(feedback, "text").and_then(Json::as_str).unwrap_or("").to_string();
    let excerpt_omitted = b(field(feedback, "excerptOmitted")).unwrap_or(false);

    let incoming_snapshot = obj(field(feedback, "snapshotExcerpt")).cloned();
    let incoming_experiment = obj(field(feedback, "experimentExcerpt")).cloned();

    let mut snapshot_excerpt: Option<Json> = None;
    let mut snapshot_state = "none".to_string();
    let mut expired = false;
    let mut expired_reason: Option<String> = None;
    let mut body_notice: Option<String> = None;

    if let Some(excerpt) = incoming_snapshot.as_ref() {
        let (available, state, reason) = excerpt_state(excerpt);
        if available {
            snapshot_excerpt = Some(excerpt.clone());
            snapshot_state = "available".to_string();
        } else {
            snapshot_state = state;
            expired = true;
            expired_reason = reason.clone();
            body_notice = Some(notice_for(
                &snapshot_state,
                reason.as_deref().unwrap_or("snapshot-unavailable"),
            ));
        }
    } else if let Some(previous) = existing {
        // 本拍没带摘要（旧 Host/非 capture 操作/预算省略）时保留窗口已缓存的同一操作摘要，
        // 避免轮询抖动把已看到的现场擦掉。
        snapshot_excerpt = previous.snapshot_excerpt.clone();
        snapshot_state = previous.snapshot_state.clone();
        expired = previous.expired;
        expired_reason = previous.expired_reason.clone();
        body_notice = previous.body_notice.clone();
    }

    if snapshot_id.is_none() && snapshot_excerpt.is_none() && existing.is_none() {
        snapshot_state = "none".to_string();
    }
    if snapshot_id.is_some() && snapshot_excerpt.is_none() && body_notice.is_none() {
        // 没有任何摘要时，按 Host 的 snapshotState/expired 如实裁决；Host 说 available 但
        // 没带摘要（如 16 KiB 预算省略）则明确提示「未附带」，不伪造正文。
        let host_state = host_snapshot_state.clone().unwrap_or_else(|| "available".to_string());
        if host_expired || matches!(host_state.as_str(), "expired" | "evicted" | "mismatch") {
            snapshot_state = if host_state == "available" { "expired".to_string() } else { host_state };
            expired = true;
            expired_reason = host_expired_reason
                .clone()
                .or_else(|| Some("snapshot-unavailable".to_string()));
            body_notice = Some(notice_for(
                &snapshot_state,
                expired_reason.as_deref().unwrap_or("snapshot-unavailable"),
            ));
        } else {
            snapshot_state = "available".to_string();
            body_notice = Some(if excerpt_omitted {
                "正文不可用".to_string()
            } else {
                "正文不可用".to_string()
            });
        }
    }
    if snapshot_id.is_none() {
        snapshot_state = "none".to_string();
        expired = false;
        expired_reason = None;
        snapshot_excerpt = None;
        body_notice = None;
    }

    let mut experiment_excerpt: Option<Json> = None;
    let mut experiment_notice: Option<String> = None;
    if let Some(excerpt) = incoming_experiment.as_ref() {
        let (available, _state, _reason) = excerpt_state(excerpt);
        if available {
            experiment_excerpt = Some(excerpt.clone());
        } else {
            experiment_notice = Some("复验正文不可用".to_string());
        }
    } else if let Some(previous) = existing {
        experiment_excerpt = previous.experiment_excerpt.clone();
        experiment_notice = previous.experiment_notice.clone();
    }

    Some(OperationRecord {
        key,
        device_id: device_id.to_string(),
        operation_id,
        operation_key: opt_text(feedback, "operationKey"),
        action,
        phase,
        core_state,
        restore,
        session_id,
        observed_at,
        host_time,
        snapshot_id,
        snapshot_state,
        snapshot_expires_at,
        expired,
        expired_reason,
        stale,
        stale_reason,
        capture_status,
        before,
        after,
        stop_id,
        error,
        warning,
        simulated,
        text,
        evidence_ref,
        result,
        snapshot_excerpt,
        experiment_excerpt,
        experiment_notice,
        excerpt_omitted,
        body_notice,
        first_seen_at: existing.map(|record| record.first_seen_at).unwrap_or(now),
        last_seen_at: now,
    })
}

fn remember_record(
    store: &mut Store,
    device_id: &str,
    feedback: &Json,
    evidence_override: Option<&Json>,
    now: f64,
    fresh: &mut HashSet<String>,
) {
    if field(feedback, "source").and_then(Json::as_str) != Some("debug") {
        return;
    }
    let incoming_has_snapshot_info = field(feedback, "snapshotId").is_some()
        || obj(field(feedback, "snapshotExcerpt")).is_some();
    let key = match record_key_of(feedback, None) {
        Some(key) => key,
        None => return,
    };
    let list = store.records.entry(device_id.to_string()).or_default();
    let existing = list.iter().find(|record| record.key == key).cloned();
    let Some(record) = build_record(device_id, feedback, evidence_override, now, existing.as_ref()) else {
        return;
    };
    let list = store.records.entry(device_id.to_string()).or_default();
    if let Some(index) = list.iter().position(|item| item.key == key) {
        list[index] = record;
    } else {
        list.push(record);
    }
    while list.len() > MAX_RECORDS_PER_DEVICE {
        list.remove(0);
    }
    if incoming_has_snapshot_info {
        fresh.insert(key);
    }
}

fn withdraw_record(record: &mut OperationRecord, state: &str, reason: &str) {
    record.snapshot_excerpt = None;
    record.snapshot_state = state.to_string();
    record.expired = state != "unknown";
    record.expired_reason = Some(reason.to_string());
    record.body_notice = Some(notice_for(state, reason));
    if let Some(evidence) = record.evidence_ref.as_mut() {
        evidence.expired = record.expired;
        evidence.reason = Some(reason.to_string());
    }
}

fn validate_cached_snapshots(store: &mut Store, device_id: &str, fresh: &HashSet<String>, now: f64) {
    let Some(list) = store.records.get_mut(device_id) else {
        return;
    };
    for record in list.iter_mut() {
        if record.snapshot_id.is_none() {
            continue;
        }
        // Host 已明确裁决为过期/淘汰/不匹配：正文已清空，只保留标识与提示。
        if matches!(record.snapshot_state.as_str(), "expired" | "evicted" | "mismatch") {
            record.snapshot_excerpt = None;
            if record.body_notice.is_none() {
                let reason = record.expired_reason.clone().unwrap_or_else(|| "snapshot-unavailable".to_string());
                record.body_notice = Some(notice_for(&record.snapshot_state.clone(), &reason));
            }
            continue;
        }
        let deadline = record
            .snapshot_excerpt
            .as_ref()
            .and_then(|excerpt| n(field(excerpt, "expiresAt")))
            .or_else(|| record.evidence_ref.as_ref().and_then(|evidence| evidence.expires_at))
            .or(record.snapshot_expires_at);
        let trusted = deadline.is_some_and(|deadline| now >= record.last_seen_at && deadline.is_finite());
        let is_fresh = fresh.contains(&record.key);
        if record.snapshot_excerpt.is_none() {
            // Host 说 available 但未带摘要（预算省略/旧 Host）：新鲜时保留「未附带」提示；
            // 不再新鲜后按有效期裁决，期限不明则如实标无法确认。
            if is_fresh {
                continue;
            }
            if trusted && now <= deadline.unwrap_or(f64::NEG_INFINITY) {
                continue;
            }
            if trusted {
                withdraw_record(record, "expired", "snapshot-expired");
            } else {
                withdraw_record(record, "unknown", "snapshot-validity-unknown");
            }
            continue;
        }
        let host_invalid = record.expired
            || record
                .evidence_ref
                .as_ref()
                .is_some_and(|evidence| evidence.expired)
            || record.snapshot_state != "available";
        if !host_invalid && (is_fresh || (trusted && now <= deadline.unwrap_or(f64::NEG_INFINITY))) {
            continue;
        }
        let state = if record.snapshot_state == "evicted" || record.snapshot_state == "mismatch" {
            record.snapshot_state.clone()
        } else if host_invalid || trusted {
            "expired".to_string()
        } else {
            "unknown".to_string()
        };
        let reason = match state.as_str() {
            "evicted" => "snapshot-not-found",
            "mismatch" => "scope-mismatch",
            "unknown" => "snapshot-validity-unknown",
            _ => "snapshot-expired",
        };
        withdraw_record(record, &state, reason);
    }
}

pub fn apply_device_state(store: &mut Store, device_id: &str, json: &Json, now: f64) {
    if field(json, "deviceId").and_then(Json::as_str) != Some(device_id) {
        apply_device_state_error(store, device_id, "devices.state 返回了别的 deviceId".to_string(), now);
        return;
    }
    let recent = obj(field(json, "recent"));
    let mut fresh: HashSet<String> = HashSet::new();
    let mut info = DeviceStateInfo::default();
    info.state_at = Some(now);

    if let Some(recent) = recent {
        let recent_evidence = field(recent, "evidenceRef");
        let feedback = obj(field(recent, "feedback"));
        let mut latest_key = None;
        if let Some(feedback) = feedback {
            let source = s_any(field(feedback, "source"));
            let text = field(feedback, "text").and_then(Json::as_str).unwrap_or("").to_string();
            let observed = n(field(feedback, "observedAt")).or_else(|| n(field(feedback, "hostTime")));
            info.recent_text = if text.is_empty() { None } else { Some(text.clone()) };
            info.recent_source = if source.is_empty() { None } else { Some(source.clone()) };
            info.recent_time = observed;
            if source == "debug" {
                let key = record_key_of(feedback, None);
                remember_record(store, device_id, feedback, recent_evidence, now, &mut fresh);
                info.feedback_text = info.recent_text.clone();
                info.feedback_source = Some(source);
                info.feedback_observed_at = observed;
                info.feedback_action = opt_text(feedback, "action");
                info.feedback_operation_id = opt_text(feedback, "operationId");
                latest_key = key;
            }
        }
        let operations = obj(field(recent, "debugOperations"));
        if let Some(operations) = operations {
            let rows = arr(field(operations, "operations"));
            for operation in rows.iter().rev() {
                if obj(Some(operation)).is_some() {
                    remember_record(store, device_id, operation, None, now, &mut fresh);
                }
            }
            info.operations_total = u64_of(field(operations, "total"));
            info.operations_returned = u64_of(field(operations, "returned")).or(Some(rows.len() as u64));
            info.operations_limit = u64_of(field(operations, "limit"));
            info.operations_truncated = b(field(operations, "truncated")).unwrap_or(false);
            info.operations_omitted = u64_of(field(operations, "omitted"));
        }
        if info.feedback_text.is_none() {
            // 最新反馈不是 debug（例如串口回退反馈）：strip 用 recent_text，记录只保留 debug 操作。
            if let Some(list) = store.records.get(device_id) {
                if let Some(last) = list.last() {
                    latest_key = Some(last.key.clone());
                }
            }
        }
        info.latest_key = latest_key;
    } else {
        info.latest_key = store
            .records
            .get(device_id)
            .and_then(|list| list.last())
            .map(|record| record.key.clone());
    }

    store.states.insert(device_id.to_string(), info);
    validate_cached_snapshots(store, device_id, &fresh, now);
}

// ────────────────────────────── 视图与场景正文 ──────────────────────────────

fn record_order_key(record: &OperationRecord) -> f64 {
    record
        .observed_at
        .unwrap_or(record.first_seen_at)
}

pub fn session_view<'a>(
    store: &'a Store,
    session: &SessionInfo,
    reading_key: Option<&str>,
) -> Option<SessionObserveView<'a>> {
    if session.session_type != "serial" {
        return None;
    }
    let device = device_for_devices(&store.devices, session)?;
    let state = store.states.get(&device.device_id);
    let mut records: Vec<&OperationRecord> = store
        .records
        .get(&device.device_id)
        .map(|list| list.iter().collect())
        .unwrap_or_default();
    records.sort_by(|left, right| {
        record_order_key(left)
            .partial_cmp(&record_order_key(right))
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| left.first_seen_at.partial_cmp(&right.first_seen_at).unwrap_or(std::cmp::Ordering::Equal))
    });
    let records_len = records.len();
    let operations_total = state.and_then(|info| info.operations_total);
    let records_total = operations_total
        .map(|total| total.max(records_len as u64) as usize)
        .unwrap_or(records_len);
    Some(SessionObserveView {
        device,
        state,
        records,
        reading_key: reading_key.map(str::to_string),
        records_total,
        records_truncated: records_total > records_len,
        operations_total,
        operations_returned: state.and_then(|info| info.operations_returned),
        operations_limit: state.and_then(|info| info.operations_limit),
        operations_truncated: state.is_some_and(|info| info.operations_truncated),
        list_error: store.list_error.clone(),
    })
}

/// 面板可见记录：最近 N 条；若展开的记录滑出最近列表，把它置顶保留（跨 16 条用例）。
pub fn visible_records<'a>(
    records: &[&'a OperationRecord],
    reading_key: Option<&str>,
) -> (Vec<&'a OperationRecord>, bool) {
    let mut visible: Vec<&OperationRecord> = Vec::new();
    let mut pinned = false;
    if let Some(key) = reading_key {
        if let Some(record) = records.iter().find(|record| record.key == key) {
            let start = records.len().saturating_sub(VISIBLE_RECORD_ROWS);
            if !records[start..].iter().any(|item| item.key == record.key) {
                visible.push(record);
                pinned = true;
            }
        }
    }
    let start = records.len().saturating_sub(VISIBLE_RECORD_ROWS);
    for record in &records[start..] {
        if visible.iter().any(|item| item.key == record.key) {
            continue;
        }
        visible.push(record);
    }
    (visible, pinned)
}

pub fn record_key_slug(key: &str) -> String {
    key.chars()
        .map(|ch| if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' { ch } else { '-' })
        .collect()
}

pub fn record_ui_key(session_id: &str, record_key: &str) -> String {
    format!("b6-rec-{session_id}-{}", record_key_slug(record_key))
}

pub fn scene_ui_key(session_id: &str, record_key: &str) -> String {
    format!("b6-scene-{session_id}-{}", record_key_slug(record_key))
}

pub fn format_ms(value: Option<f64>) -> String {
    match value {
        Some(ms) if ms.is_finite() => format!("{ms:.0}"),
        _ => "-".to_string(),
    }
}

fn push_line(lines: &mut Vec<SceneLine>, tone: SceneTone, text: impl Into<String>) {
    lines.push(SceneLine { tone, text: text.into() });
}

fn excerpt_str(excerpt: &Json, keys: &[&str]) -> Option<String> {
    let value = nested(excerpt, keys)?;
    match value {
        Json::String(text) => Some(text.clone()),
        Json::Number(number) => Some(if number.fract() == 0.0 {
            format!("{number:.0}")
        } else {
            format!("{number}")
        }),
        Json::Bool(flag) => Some(if *flag { "true".to_string() } else { "false".to_string() }),
        _ => None,
    }
}

fn excerpt_bool(excerpt: &Json, keys: &[&str]) -> Option<bool> {
    nested(excerpt, keys).and_then(Json::as_bool)
}

fn excerpt_arr<'a>(excerpt: &'a Json, keys: &[&str]) -> &'a [Json] {
    nested(excerpt, keys)
        .and_then(Json::as_array)
        .unwrap_or(&[])
}

/// 把一条操作记录渲染成只读现场行（纯函数，便于单测）。
/// 原则：正文只在 Host 摘要仍可读时展示；过期/淘汰/未知后只保留操作标识与缺失提示，
/// 绝不继续显示旧寄存器/变量值，也不补造缺失字段。
pub fn scene_lines(record: &OperationRecord) -> Vec<SceneLine> {
    let mut lines = Vec::new();
    let op_label = record.operation_label();
    push_line(
        &mut lines,
        SceneTone::Normal,
        format!(
            "只读现场 · op={} · action={} · phase={} · core={} · restore={}",
            op_label,
            if record.action.is_empty() { "-" } else { &record.action },
            if record.phase.is_empty() { "-" } else { &record.phase },
            record.core_state.as_deref().unwrap_or("-"),
            record.restore.as_deref().unwrap_or("-"),
        ),
    );
    if record.stale {
        push_line(
            &mut lines,
            SceneTone::Warn,
            format!(
                "观测已陈旧（stale{}）",
                record
                    .stale_reason
                    .as_deref()
                    .map(|reason| format!(": {reason}"))
                    .unwrap_or_default()
            ),
        );
    }

    match (&record.snapshot_id, &record.snapshot_excerpt) {
        (Some(snapshot_id), Some(excerpt)) if record.body_available() => {
            push_line(
                &mut lines,
                SceneTone::Normal,
                format!(
                    "快照 {} · state=available · capturedAt={} · expiresAt={} · completeness={} · captureStatus={} · staleRun={}",
                    snapshot_id,
                    format_ms(n(field(excerpt, "capturedAt"))),
                    format_ms(n(field(excerpt, "expiresAt"))),
                    excerpt_str(excerpt, &["completeness"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_str(excerpt, &["captureStatus"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_bool(excerpt, &["staleRun"]).map(|flag| flag.to_string()).unwrap_or_else(|| "-".to_string()),
                ),
            );
            // 源码位置：Host 没有 DWARF/行表，行号/上下文如实标未采集。
            let pc = excerpt_str(excerpt, &["source", "pc"]).unwrap_or_else(|| "-".to_string());
            let symbol = excerpt_str(excerpt, &["source", "symbol", "name"])
                .or_else(|| excerpt_str(excerpt, &["source", "symbolStatus"]))
                .unwrap_or_else(|| "-".to_string());
            let line_text = if excerpt_bool(excerpt, &["source", "line", "available"]) == Some(true) {
                format!(
                    "{}:{}",
                    excerpt_str(excerpt, &["source", "line", "file"]).unwrap_or_else(|| "?".to_string()),
                    excerpt_str(excerpt, &["source", "line", "line"]).unwrap_or_else(|| "?".to_string())
                )
            } else {
                format!(
                    "未采集（{}）",
                    excerpt_str(excerpt, &["source", "line", "reason"]).unwrap_or_else(|| "no-line-table".to_string())
                )
            };
            push_line(
                &mut lines,
                SceneTone::Normal,
                format!("源码：PC={pc} · 符号={symbol} · 行号={line_text}"),
            );
            // 寄存器
            let register_items = excerpt_arr(excerpt, &["registers", "items"]);
            if excerpt_bool(excerpt, &["registers", "captured"]) == Some(true) && !register_items.is_empty() {
                let parts: Vec<String> = register_items
                    .iter()
                    .filter_map(|item| {
                        let name = s(field(item, "name"))?;
                        let value = s(field(item, "value")).unwrap_or_else(|| "-".to_string());
                        Some(format!("{name}={value}"))
                    })
                    .collect();
                let total = excerpt_str(excerpt, &["registers", "total"]).unwrap_or_else(|| parts.len().to_string());
                let truncated = excerpt_bool(excerpt, &["registers", "truncated"]).unwrap_or(false);
                push_line(
                    &mut lines,
                    SceneTone::Normal,
                    format!(
                        "寄存器（{}/{}）：{}{}",
                        parts.len(),
                        total,
                        parts.join(" "),
                        if truncated { "（已截断）" } else { "" }
                    ),
                );
            } else {
                push_line(
                    &mut lines,
                    SceneTone::Muted,
                    format!(
                        "寄存器：未采集（{}）",
                        excerpt_str(excerpt, &["registers", "reason"]).unwrap_or_else(|| "not-requested".to_string())
                    ),
                );
            }
            // 变量
            let variable_items = excerpt_arr(excerpt, &["variables", "items"]);
            if !variable_items.is_empty() {
                let truncated = excerpt_bool(excerpt, &["variables", "truncated"]).unwrap_or(false);
                let total = excerpt_str(excerpt, &["variables", "total"]).unwrap_or_else(|| variable_items.len().to_string());
                for (index, item) in variable_items.iter().enumerate() {
                    let name = s(field(item, "name")).unwrap_or_else(|| format!("var{index}"));
                    let value = s(field(item, "value")).unwrap_or_else(|| "-".to_string());
                    let status = s(field(item, "status")).unwrap_or_else(|| "-".to_string());
                    let symbol_match = s(field(item, "symbolMatch")).unwrap_or_else(|| "-".to_string());
                    let suffix = if index == 0 && truncated {
                        format!("（仅显示前 {} / 共 {}）", variable_items.len(), total)
                    } else {
                        String::new()
                    };
                    push_line(
                        &mut lines,
                        if status == "ok" { SceneTone::Normal } else { SceneTone::Warn },
                        format!("变量 {name}={value}（status={status} symbolMatch={symbol_match}）{suffix}"),
                    );
                }
            } else {
                push_line(
                    &mut lines,
                    SceneTone::Muted,
                    format!(
                        "变量：未采集（{}）",
                        excerpt_str(excerpt, &["variables", "reason"]).unwrap_or_else(|| "not-requested".to_string())
                    ),
                );
            }
            // 任务
            let task_items = excerpt_arr(excerpt, &["tasks", "items"]);
            if !task_items.is_empty() {
                let truncated = excerpt_bool(excerpt, &["tasks", "truncated"]).unwrap_or(false);
                let total = excerpt_str(excerpt, &["tasks", "total"]).unwrap_or_else(|| task_items.len().to_string());
                for (index, item) in task_items.iter().enumerate() {
                    let status = s(field(item, "status")).unwrap_or_else(|| "-".to_string());
                    let current = s(field(item, "currentTcbPointer")).unwrap_or_else(|| "-".to_string());
                    let note = s(field(item, "note")).unwrap_or_else(|| "-".to_string());
                    let suffix = if index == 0 && truncated {
                        format!("（仅显示前 {} / 共 {}）", task_items.len(), total)
                    } else {
                        String::new()
                    };
                    push_line(
                        &mut lines,
                        if status == "ok" { SceneTone::Normal } else { SceneTone::Muted },
                        format!("任务 {index}：currentTcb={current} status={status} note={note}{suffix}"),
                    );
                }
            } else if excerpt_bool(excerpt, &["tasks", "captured"]) != Some(true) {
                push_line(
                    &mut lines,
                    SceneTone::Muted,
                    format!(
                        "任务：未采集（{}）",
                        excerpt_str(excerpt, &["tasks", "reason"]).unwrap_or_else(|| "not-requested".to_string())
                    ),
                );
            }
            // 内存
            let memory = excerpt_arr(excerpt, &["memory"]);
            if !memory.is_empty() {
                for block in memory.iter().take(2) {
                    let address = s(field(block, "address")).unwrap_or_else(|| "-".to_string());
                    let length = excerpt_str(block, &["length"]).unwrap_or_else(|| "-".to_string());
                    let captured = excerpt_str(block, &["capturedBytes"]).unwrap_or_else(|| "-".to_string());
                    let bytes: Vec<String> = arr(field(block, "bytes"))
                        .iter()
                        .filter_map(Json::as_str)
                        .take(8)
                        .map(str::to_string)
                        .collect();
                    let truncated = excerpt_bool(block, &["truncated"]).unwrap_or(false);
                    push_line(
                        &mut lines,
                        SceneTone::Normal,
                        format!(
                            "内存 {address} len={length} captured={captured} bytes=[{}]{}",
                            bytes.join(" "),
                            if truncated { "（已截断）" } else { "" }
                        ),
                    );
                }
            }
            // 栈
            if let Some(stack) = obj(field(excerpt, "stack")) {
                let pointer = excerpt_str(stack, &["pointer"]).unwrap_or_else(|| "-".to_string());
                let depth = excerpt_str(stack, &["depth"]).unwrap_or_else(|| "-".to_string());
                let words: Vec<String> = arr(field(stack, "words"))
                    .iter()
                    .filter_map(Json::as_str)
                    .take(8)
                    .map(str::to_string)
                    .collect();
                let truncated = excerpt_bool(stack, &["truncated"]).unwrap_or(false);
                push_line(
                    &mut lines,
                    SceneTone::Normal,
                    format!(
                        "栈：pointer={pointer} depth={depth} words=[{}]{}",
                        words.join(" "),
                        if truncated { "（已截断）" } else { "" }
                    ),
                );
            }
            // 停止原因
            if let Some(stop) = obj(field(excerpt, "stop")) {
                push_line(
                    &mut lines,
                    SceneTone::Normal,
                    format!(
                        "停止：stopId={} reason={} matched={}",
                        excerpt_str(stop, &["stopId"]).unwrap_or_else(|| "-".to_string()),
                        excerpt_str(stop, &["reason"]).unwrap_or_else(|| "-".to_string()),
                        excerpt_str(stop, &["matched"]).unwrap_or_else(|| "-".to_string()),
                    ),
                );
            }
            // 缺失项
            let missing = excerpt_arr(excerpt, &["missing"]);
            if !missing.is_empty() {
                let parts: Vec<String> = missing
                    .iter()
                    .take(6)
                    .map(|item| {
                        format!(
                            "{}:{}:{}",
                            s(field(item, "kind")).unwrap_or_else(|| "-".to_string()),
                            s(field(item, "name")).unwrap_or_else(|| "-".to_string()),
                            s(field(item, "reason")).unwrap_or_else(|| "-".to_string())
                        )
                    })
                    .collect();
                let total = excerpt_str(excerpt, &["missingTotal"]).unwrap_or_else(|| missing.len().to_string());
                push_line(
                    &mut lines,
                    SceneTone::Warn,
                    format!("缺失项（{}）：{}", total, parts.join("; ")),
                );
            }
            push_line(
                &mut lines,
                SceneTone::Muted,
                format!(
                    "预算：budgetExhausted={} elapsedMs={} missingTotal={}",
                    excerpt_str(excerpt, &["budgetExhausted"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_str(excerpt, &["elapsedMs"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_str(excerpt, &["missingTotal"]).unwrap_or_else(|| "-".to_string()),
                ),
            );
        }
        (Some(snapshot_id), _) => {
            // 正文不可用：保留操作/快照标识并明确提示，绝不显示旧值。
            push_line(
                &mut lines,
                SceneTone::Danger,
                record
                    .body_notice
                    .clone()
                    .unwrap_or_else(|| "正文不可用".to_string()),
            );
            push_line(
                &mut lines,
                SceneTone::Muted,
                format!(
                    "操作标识：op={} · snapshot={} · state={}",
                    op_label, snapshot_id, record.snapshot_state
                ),
            );
        }
        (None, _) => {
            push_line(
                &mut lines,
                SceneTone::Muted,
                format!(
                    "无快照正文（action={} · phase={}）",
                    if record.action.is_empty() { "-" } else { &record.action },
                    if record.phase.is_empty() { "-" } else { &record.phase }
                ),
            );
        }
    }

    if record.excerpt_omitted {
        push_line(
            &mut lines,
            SceneTone::Warn,
            "快照摘要已省略",
        );
    }
    if let Some(excerpt) = record.experiment_excerpt.as_ref() {
        let experiment_id = excerpt_str(excerpt, &["experimentId"]).unwrap_or_else(|| "-".to_string());
        let state = excerpt_str(excerpt, &["state"]).unwrap_or_else(|| "-".to_string());
        let verdict = excerpt_str(excerpt, &["verdict"]).unwrap_or_else(|| "-".to_string());
        let pass = excerpt_str(excerpt, &["pass"]).unwrap_or_else(|| "-".to_string());
        let valid = excerpt_str(excerpt, &["counts", "valid"]).unwrap_or_else(|| "-".to_string());
        let abnormal = excerpt_str(excerpt, &["counts", "abnormal"]).unwrap_or_else(|| "-".to_string());
        let invalid = excerpt_str(excerpt, &["counts", "invalid"]).unwrap_or_else(|| "-".to_string());
        push_line(
            &mut lines,
            SceneTone::Normal,
            format!(
                "复验 {experiment_id} · state={state} · verdict={verdict} · pass={pass} · valid={valid} abnormal={abnormal} invalid={invalid}"
            ),
        );
        let abnormal_samples = excerpt_arr(excerpt, &["abnormal", "samples"]);
        for sample in abnormal_samples.iter().take(3) {
            push_line(
                &mut lines,
                SceneTone::Warn,
                format!(
                    "异常样本 {} · deltaMs={} · invalidReason={}",
                    excerpt_str(sample, &["ref"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_str(sample, &["deltaMs"]).unwrap_or_else(|| "-".to_string()),
                    excerpt_str(sample, &["invalidReason"]).unwrap_or_else(|| "-".to_string()),
                ),
            );
        }
    } else if let Some(notice) = record.experiment_notice.as_ref() {
        push_line(&mut lines, SceneTone::Warn, notice.clone());
    }
    if let Some(error) = record.error.as_ref().filter(|text| !text.is_empty()) {
        push_line(&mut lines, SceneTone::Danger, format!("错误：{error}"));
    }
    if let Some(warning) = record.warning.as_ref().filter(|text| !text.is_empty()) {
        push_line(&mut lines, SceneTone::Warn, format!("警告：{warning}"));
    }
    lines
}

pub fn archive_references(store: &Store) -> Vec<ReferenceView> {
    let mut references: Vec<ReferenceView> = Vec::new();
    let mut device_ids: Vec<&String> = store.records.keys().collect();
    device_ids.sort();
    for device_id in device_ids {
        let Some(list) = store.records.get(device_id) else {
            continue;
        };
        for record in list {
            if record.snapshot_id.is_none() && record.operation_id.is_none() {
                continue;
            }
            references.push(ReferenceView {
                device_id: device_id.clone(),
                operation_id: record.operation_id.clone(),
                snapshot_id: record.snapshot_id.clone(),
                action: record.action.clone(),
                phase: record.phase.clone(),
                observed_at: record.observed_at,
                snapshot_state: record.snapshot_state.clone(),
                body_available: record.body_available(),
                body_notice: record.body_notice.clone(),
            });
        }
    }
    // 归档视图优先列快照引用：正文是否可读取决于 Host 快照，失效引用保留操作标识；
    // 其余仅有 operationId 的操作引用随后按时间排列。
    references.sort_by(|left, right| {
        right
            .snapshot_id
            .is_some()
            .cmp(&left.snapshot_id.is_some())
            .then_with(|| {
                right
                    .observed_at
                    .unwrap_or(0.0)
                    .partial_cmp(&left.observed_at.unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    references
}

pub fn reference_status_text(reference: &ReferenceView) -> String {
    if reference.snapshot_id.is_none() {
        return "操作引用（无快照正文）".to_string();
    }
    if reference.body_available {
        "正文可用".to_string()
    } else {
        reference
            .body_notice
            .clone()
            .unwrap_or_else(|| "正文不可用".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::parse_json;

    fn session(id: &str, path: &str, stable_id: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: path.to_string(),
            baud: 115200,
            project: "p".to_string(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: "serial".to_string(),
            state: "open".to_string(),
            presence: "online".to_string(),
            active: false,
            unread: false,
            stable_id: stable_id.to_string(),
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

    fn device_list_json() -> Json {
        parse_json(r#"{
          "projectKey":"p","capturedAt":1000,
          "devices":[
            {"deviceId":"esp32s3:AA","projectKey":"p","alias":"A","binding":"confirmed",
             "identityEvidence":[{"kind":"device-identity","value":"AA"}],
             "endpoints":[
               {"endpointId":"usb-jtag:AA","kind":"probe","locator":"usb-jtag://x/AA","binding":"confirmed","deviceId":"esp32s3:AA","present":true,"bindingEvidence":[{"kind":"device-identity","value":"AA"}]},
               {"endpointId":"serial:COM7","kind":"serial","locator":"COM7","binding":"confirmed","deviceId":"esp32s3:AA","present":true,"bindingEvidence":[{"kind":"session-port","value":"COM7"},{"kind":"pnp","value":"PNP-A"}]}
             ]},
            {"deviceId":"esp32s3:BB","projectKey":"p","alias":"B","binding":"confirmed",
             "identityEvidence":[{"kind":"device-identity","value":"BB"}],
             "endpoints":[
               {"endpointId":"usb-jtag:BB","kind":"probe","locator":"usb-jtag://x/BB","binding":"confirmed","deviceId":"esp32s3:BB","present":true,"bindingEvidence":[{"kind":"device-identity","value":"BB"}]}
             ]}
          ],
          "unboundEndpoints":[{"endpointId":"serial:COM11","kind":"serial","locator":"COM11","binding":"candidate","deviceId":null,"present":true,"bindingEvidence":[{"kind":"session-port","value":"COM11"},{"kind":"pnp","value":"PNP-B"}]}]
        }"#).unwrap()
    }

    fn feedback_json(op: &str, snapshot: &str, expires: f64, available: bool, pc: &str) -> Json {
        let available_text = if available { "true" } else { "false" };
        let excerpt = if available {
            format!(r#"{{"available":true,"snapshotId":"{snapshot}","capturedAt":1000,"expiresAt":{expires},"completeness":"complete","captureStatus":"complete","staleRun":false,"source":{{"pc":"{pc}","symbol":null,"symbolStatus":"elf-not-retained","line":{{"available":false,"reason":"no-line-table"}}}},"registers":{{"captured":true,"total":3,"truncated":false,"items":[{{"name":"pc","value":"{pc}"}},{{"name":"ps","value":"0x00060920"}},{{"name":"a1","value":"0x3fcdb1a0"}}]}},"variables":{{"captured":false,"total":0,"truncated":false,"reason":"elf-not-captured","items":[]}},"tasks":{{"captured":false,"total":0,"truncated":false,"reason":"elf-not-captured","items":[]}},"memory":[],"stack":null,"stop":{{"stopId":"stop-1","matched":true,"reason":"capture"}},"missing":[],"missingTotal":0,"budgetExhausted":false,"elapsedMs":5,"sizeBytes":500}}"#)
        } else {
            format!(r#"{{"available":false,"snapshotId":"{snapshot}","state":"expired","reason":"snapshot-expired"}}"#)
        };
        parse_json(&format!(r#"{{
          "text":"[dbg] op={op} · action=debug.control.capture · phase=succeeded · core=running · restore=resumed · session=dbg-1 · source=real",
          "hostTime":1000,"observedAt":1000,"source":"debug","sessionId":"dbg-1",
          "operationKey":"op:{op}","operationId":"{op}","action":"debug.control.capture","phase":"succeeded",
          "coreState":"running","restore":"resumed","snapshotId":"{snapshot}","snapshotState":"{state}",
          "snapshotExpiresAt":{expires},"expired":{expired},"expiredReason":{reason},"stale":false,"staleReason":null,
          "captureStatus":"complete","before":"running","after":"running","stopId":"stop-1","error":null,"warning":null,
          "evidenceRef":{{"kind":"snapshot","snapshotId":"{snapshot}","sessionId":"dbg-1","operationId":"{op}","capturedAt":1000,"observedAt":1000,"expiresAt":{expires},"expired":{expired}}},
          "snapshotExcerpt":{excerpt},"experimentExcerpt":null,"simulated":false
        }}"#,
          state = if available { "available" } else { "expired" },
          expired = if available { "false" } else { "true" },
          reason = if available { "null" } else { "\"snapshot-expired\"" },
        )).unwrap()
    }

    fn state_json(device_id: &str, feedback: Option<&Json>, operations: &[Json], total: u64) -> Json {
        let fb = feedback.map(|value| value_text(value)).unwrap_or_else(|| "null".to_string());
        let ops = operations.iter().map(value_text).collect::<Vec<_>>().join(",");
        let truncated = if total > operations.len() as u64 { "true" } else { "false" };
        let omitted = total.saturating_sub(operations.len() as u64);
        let json = format!(r#"{{
          "deviceId":"{device_id}","capturedAt":1000,
          "recent":{{
            "feedback":{fb},
            "evidenceRef":null,
            "debugOperations":{{"operations":[{ops}],"truncated":{truncated},"limit":16,"total":{total},"omitted":{omitted}}}
          }}
        }}"#);
        parse_json(&json).unwrap()
    }

    fn value_text(value: &Json) -> String {
        fn render(value: &Json) -> String {
            match value {
                Json::Null => "null".to_string(),
                Json::Bool(flag) => flag.to_string(),
                Json::Number(number) => format!("{number}"),
                Json::String(text) => format!("\"{}\"", text.replace('\\', "\\\\").replace('"', "\\\"")),
                Json::Array(items) => format!("[{}]", items.iter().map(render).collect::<Vec<_>>().join(",")),
                Json::Object(entries) => format!(
                    "{{{}}}",
                    entries
                        .iter()
                        .map(|(key, item)| format!("\"{key}\":{}", render(item)))
                        .collect::<Vec<_>>()
                        .join(",")
                ),
            }
        }
        render(value)
    }

    #[test]
    fn device_list_matches_by_serial_endpoint_and_identity_evidence() {
        let list = parse_device_list(&device_list_json());
        let a = session("s1", "COM7", "");
        let b = session("s2", "COM11", "BB");
        let none = session("s3", "COM99", "ZZ");
        assert_eq!(device_for_session(&list, &a).map(|d| d.device_id.as_str()), Some("esp32s3:AA"));
        assert_eq!(device_for_session(&list, &b).map(|d| d.device_id.as_str()), Some("esp32s3:BB"));
        assert!(device_for_session(&list, &none).is_none());
    }

    #[test]
    fn record_merges_same_operation_and_keeps_cached_body_when_excerpt_omitted() {
        let mut store = Store::default();
        let list = device_list_json();
        apply_device_list(&mut store, &list, &[session("s1", "COM7", "AA")], 1000.0);
        let fb = feedback_json("op-1", "snap-1", 601000.0, true, "0x42015a2b");
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&fb), &[fb.clone()], 1), 1000.0);
        let records = store.records.get("esp32s3:AA").unwrap();
        assert_eq!(records.len(), 1);
        assert!(records[0].body_available());
        // 后续同 operationId 的阶段推进（不带摘要）不能擦掉已缓存的正文。
        let update = parse_json(r#"{"text":"[dbg] op=op-1 · phase=succeeded","hostTime":1100,"observedAt":1100,"source":"debug","sessionId":"dbg-1","operationId":"op-1","action":"debug.control.capture","phase":"succeeded","snapshotId":"snap-1","snapshotState":"available","evidenceRef":null,"result":null}"#).unwrap();
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&update), &[], 1), 1100.0);
        let record = &store.records.get("esp32s3:AA").unwrap()[0];
        assert!(record.body_available());
        assert_eq!(record.observed_at, Some(1100.0));
    }

    #[test]
    fn host_reported_expired_or_evicted_withdraws_body_and_keeps_identifier() {
        let mut store = Store::default();
        apply_device_list(&mut store, &device_list_json(), &[session("s1", "COM7", "AA")], 1000.0);
        let fb = feedback_json("op-1", "snap-1", 601000.0, true, "0x42015a2b");
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&fb), &[fb.clone()], 1), 1000.0);
        let expired = feedback_json("op-1", "snap-1", 601000.0, false, "0x42015a2b");
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&expired), &[expired.clone()], 1), 2000.0);
        let record = &store.records.get("esp32s3:AA").unwrap()[0];
        assert!(!record.body_available());
        assert_eq!(record.snapshot_state, "expired");
        assert!(record.snapshot_excerpt.is_none());
        let lines = scene_lines(record);
        let text = lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>().join("\n");
        assert!(text.contains("正文已过期"));
        assert!(text.contains("op=op-1"));
        assert!(!text.contains("0x42015a2b"), "过期后不得继续显示旧寄存器值：{text}");
    }

    #[test]
    fn cross_16_sliding_record_stays_expanded_then_withdraws_on_expiry_tick() {
        let mut store = Store::default();
        apply_device_list(&mut store, &device_list_json(), &[session("s1", "COM7", "AA")], 1000.0);
        let mut operations: Vec<Json> = Vec::new();
        let old = feedback_json("op-1", "snap-1", 20000.0, true, "0x42015a2b");
        // Host 返回 16 条（新→旧）：op-1 最初可见。
        operations.push(old.clone());
        for index in 2..=16 {
            operations.push(feedback_json(&format!("op-{index}"), &format!("snap-{index}"), 900000.0, true, "0x42015a2b"));
        }
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&old), &operations, 16), 1000.0);
        let reading = "op:op-1";
        assert!(store.records.get("esp32s3:AA").unwrap().iter().any(|r| r.key == reading));
        assert!(store.records.get("esp32s3:AA").unwrap().iter().find(|r| r.key == reading).unwrap().body_available());

        // 下一拍：16 条最新操作把 op-1 滑出 Host 返回列表；窗口缓存保留且仍展开。
        let mut next: Vec<Json> = Vec::new();
        for index in 2..=17 {
            let expiry = if index == 17 { 20000.0 } else { 900000.0 };
            next.push(feedback_json(&format!("op-{index}"), &format!("snap-{index}"), expiry, true, "0x42015a2b"));
        }
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", None, &next, 17), 5000.0);
        let records: Vec<&OperationRecord> = store.records.get("esp32s3:AA").unwrap().iter().collect();
        assert!(records.iter().any(|r| r.key == reading), "滑出 Host 列表后窗口缓存仍保留旧现场");
        let (visible, pinned) = visible_records(&records, Some(reading));
        assert!(pinned, "展开的旧记录应置顶保留");
        assert_eq!(visible[0].key, reading);
        let old_record = records.iter().find(|r| r.key == reading).unwrap();
        assert!(old_record.body_available(), "未到期时保持正文");
        assert!(scene_lines(old_record).iter().any(|line| line.text.contains("0x42015a2b")));

        // 到期后的下一拍（Host 不再返回 op-1）：按本机与 Host 共用的毫秒时间撤回正文。
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", None, &next, 17), 20001.0);
        let records: Vec<&OperationRecord> = store.records.get("esp32s3:AA").unwrap().iter().collect();
        let old_record = records.iter().find(|r| r.key == reading).unwrap();
        assert!(!old_record.body_available(), "到期后正文必须撤回");
        assert_eq!(old_record.snapshot_state, "expired");
        assert_eq!(old_record.expired_reason.as_deref(), Some("snapshot-expired"));
        let lines = scene_lines(old_record);
        let text = lines.iter().map(|line| line.text.as_str()).collect::<Vec<_>>().join("\n");
        assert!(text.contains("正文已过期"), "{text}");
        assert!(text.contains("op=op-1"), "保留操作标识：{text}");
        assert!(!text.contains("0x42015a2b"), "不得继续显示旧值：{text}");
        // 归档引用同样保留标识并明确正文不可用。
        let refs = archive_references(&store);
        assert_eq!(refs[0].operation_id.as_deref(), Some("op-1"), "归档视图优先列快照引用");
        let reference = refs.iter().find(|reference| reference.operation_id.as_deref() == Some("op-1")).unwrap();
        assert_eq!(reference.snapshot_state, "expired");
        assert!(!reference.body_available);
        assert!(reference_status_text(reference).contains("正文已过期"));
    }

    #[test]
    fn record_without_deadline_becomes_unknown_only_after_leaving_fresh_set() {
        let mut store = Store::default();
        apply_device_list(&mut store, &device_list_json(), &[session("s1", "COM7", "AA")], 1000.0);
        let fb = parse_json(r#"{"text":"[dbg] op=op-x","hostTime":1000,"observedAt":1000,"source":"debug","sessionId":"dbg-1","operationId":"op-x","action":"debug.control.capture","phase":"succeeded","snapshotId":"snap-x","snapshotState":"available","evidenceRef":null,"snapshotExcerpt":{"available":true,"snapshotId":"snap-x"},"result":null}"#).unwrap();
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", Some(&fb), &[fb.clone()], 1), 1000.0);
        assert!(store.records.get("esp32s3:AA").unwrap()[0].body_available());
        // 新鲜时保留；下一拍 Host 不再返回它且无 expiresAt → 无法确认。
        apply_device_state(&mut store, "esp32s3:AA", &state_json("esp32s3:AA", None, &[], 1), 2000.0);
        let record = &store.records.get("esp32s3:AA").unwrap()[0];
        assert!(!record.body_available());
        assert_eq!(record.snapshot_state, "unknown");
        assert_eq!(record.expired_reason.as_deref(), Some("snapshot-validity-unknown"));
        assert!(scene_lines(record).iter().any(|line| line.text.contains("有效期未知")));
    }

    #[test]
    fn scene_reports_honest_gaps_and_experiment_excerpt() {
        let record = OperationRecord {
            key: "op:op-exp".to_string(),
            device_id: "d".to_string(),
            operation_id: Some("op-exp".to_string()),
            operation_key: None,
            action: "debug.experiment".to_string(),
            phase: "armed".to_string(),
            core_state: Some("running".to_string()),
            restore: None,
            session_id: Some("dbg-1".to_string()),
            observed_at: Some(1000.0),
            host_time: Some(1000.0),
            snapshot_id: None,
            snapshot_state: "none".to_string(),
            snapshot_expires_at: None,
            expired: false,
            expired_reason: None,
            stale: false,
            stale_reason: None,
            capture_status: None,
            before: None,
            after: None,
            stop_id: None,
            error: None,
            warning: None,
            simulated: false,
            text: String::new(),
            evidence_ref: None,
            result: None,
            snapshot_excerpt: None,
            experiment_excerpt: Some(parse_json(r#"{"available":true,"experimentId":"exp-1","state":"completed","verdict":"pass","pass":true,"counts":{"valid":3,"abnormal":1,"invalid":0},"abnormal":{"count":1,"samples":[{"ref":"experiment:exp-1#sample:2","deltaMs":2500,"invalidReason":"outlier"}]}}"#).unwrap()),
            experiment_notice: None,
            excerpt_omitted: false,
            body_notice: None,
            first_seen_at: 1000.0,
            last_seen_at: 1000.0,
        };
        let text = scene_lines(&record).iter().map(|line| line.text.clone()).collect::<Vec<_>>().join("\n");
        assert!(text.contains("无快照正文"));
        assert!(text.contains("复验 exp-1"));
        assert!(text.contains("异常样本 experiment:exp-1#sample:2"));
        // 缺失字段不补造。
        assert!(text.contains("core=running"));
    }
}
