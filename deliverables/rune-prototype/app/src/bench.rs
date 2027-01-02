//! 目标板卡（Bench）四通道前端模型与视图（item 346）。
//!
//! 数据契约严格对齐已合并 PR #119 的 L0 契约 `host/bench-contract.js`（字段/枚举/校验码
//! 只读镜像，并由本模块测试与 JS 源码交叉核对）：
//! - `BenchRecord`: benchId / projectKey / targetId / alias / profileRef / bindings / bindingRevision
//!   （可选 collisionNonce / salt）；未知/演示字段一律拒绝。
//! - `Binding`: role(probe|serial|power|logic|ssh) / stableDeviceId / identitySource +
//!   deviceRef / probeRef / credentialRef / hostRef / hostKeyFingerprint / fingerprint /
//!   vendorId / productId。
//! - UI 槽位映射：SWD→probe、主串口/UART→serial、功耗→power、逻辑→logic；ssh 保留在类型模型中。
//!
//! 运行时事实（online/presence/verified/occupied/ambiguous、COM 端口等）只存在于
//! `DirectorySnapshot.runtime` / `DiscoveredDevice` 临时 UI 状态中，绝不写回持久 BenchRecord
//! 或 binding 字段。
//!
//! 后端 `bench_list` / `bench_resolve` / `bench_bind` 尚未在 main 实现：数据访问只通过显式
//! 注入的 `BenchProvider` 提供；生产默认路径没有 provider，显示明确的不可用状态（不静默回退
//! 到任何模拟数据）。本模块不访问真实硬件/串口/探针/WinUSB，也不发起 Host 写入或变更。

#![allow(dead_code)]

use rune::{Color, El, ScrollSpec, col, el, row, text};

use crate::host_source::{Json, parse_json, parse_json_strict};
use crate::{State, tokens};

/* ─────────────────────────── 契约常量镜像（host/bench-contract.js） ─────────────────────────── */

/// HNQ 冻结：Bench 是 permissive convenience directory（非强制准入事实），
/// 旧工具显式参数仍按原契约通过可审计 pass-through 合法使用。
pub const BENCH_DIRECTORY_MODEL: &str = "permissive-convenience-directory";
pub const BENCH_CONTRACT_VERSION: u32 = 1;
pub const BENCH_STATE_VERSION: u32 = 1;

pub const CHANNEL_KEYS: &[&str] = &["serial", "debug", "rtt", "ssh", "logic", "power"];
pub const BINDABLE_CHANNEL_ROLES: &[&str] = &["probe", "serial", "power", "logic", "ssh"];
pub const NON_BINDABLE_CHANNEL_ROLES: &[&str] = &["debug", "rtt"];
pub const STABLE_ID_ROLES: &[&str] = &["probe", "serial", "power", "logic", "ssh", "target"];
pub const STABLE_DEVICE_ID_PREFIX: &str = "bench-v1";
pub const STABLE_ID_KINDS: &[&str] = &["usb-serial", "pnp-serial", "usb-mac", "chip-uid24", "ssh-host"];
pub const STABLE_ID_CASE_RULES: &[(&str, &str)] = &[
    ("usb-serial", "case-sensitive"),
    ("pnp-serial", "case-insensitive-uppercase"),
    ("usb-mac", "case-insensitive-uppercase"),
    ("chip-uid24", "case-insensitive-lowercase"),
    ("ssh-host", "host-ref-lowercase-fingerprint-preserved"),
];
pub const TARGET_PROFILES: &[&str] = &["esp32s3", "stm32u5a5"];
pub const UNSUPPORTED_TARGET_PROFILES: &[&str] = &["arm-cortex-m"];
pub const TARGET_PROFILE_FORMATS: &[(&str, &str, &str, &str, &str)] = &[
    (
        "esp32s3",
        "esp32s3",
        "mac",
        "uppercase-colon",
        "^esp32s3:[0-9A-F]{2}(?::[0-9A-F]{2}){5}$",
    ),
    (
        "stm32u5a5",
        "stm32u5a5",
        "uid24",
        "lowercase-hex",
        "^stm32u5a5:[0-9a-f]{24}$",
    ),
];
pub const BENCH_ID_DOMAIN: &str = "skylight-bench-v1";
pub const BENCH_ID_INPUT_VERSION: u32 = 1;
pub const BENCH_ID_HEX_LENGTH: usize = 32;
pub const BENCH_ID_FIELDS: &[&str] = &["domain", "version", "projectKey", "targetId", "roleSet"];
pub const BENCH_SNAPSHOT_MAX_LENGTH: usize = 4096;

pub const BENCH_RECORD_FIELDS: &[&str] = &[
    "benchId",
    "projectKey",
    "targetId",
    "alias",
    "profileRef",
    "bindings",
    "bindingRevision",
];
pub const BENCH_RECORD_OPTIONAL_FIELDS: &[&str] = &["collisionNonce", "salt"];

pub const BINDING_FIELDS: &[&str] = &[
    "role",
    "stableDeviceId",
    "identitySource",
    "deviceRef",
    "probeRef",
    "credentialRef",
    "hostRef",
    "hostKeyFingerprint",
    "fingerprint",
    "vendorId",
    "productId",
];
pub const BINDING_REQUIRED_FIELDS: &[&str] = &["role", "stableDeviceId", "identitySource"];
pub const FORBIDDEN_SECRET_FIELDS: &[&str] = &["privateKey", "privateKeyPem", "password", "passphrase"];

pub const ROLE_ALLOWED_STABLE_ID_KINDS: &[(&str, &[&str])] = &[
    ("probe", &["usb-serial", "pnp-serial", "usb-mac"]),
    ("serial", &["usb-serial", "pnp-serial", "usb-mac"]),
    ("power", &["usb-serial", "pnp-serial", "usb-mac"]),
    ("logic", &["usb-serial", "pnp-serial", "usb-mac"]),
    ("ssh", &["ssh-host"]),
    ("target", &["usb-mac", "chip-uid24", "usb-serial", "pnp-serial"]),
];

pub const TRUSTED_IDENTITY_SOURCES: &[&str] = &[
    "usb-descriptor-serial",
    "pnp-serial-verified",
    "usb-mac",
    "chip-uid24",
    "emk-pnp-serial",
    "ssh-configured-host-key",
];
pub const CANDIDATE_ONLY_IDENTITY_SOURCES: &[&str] = &["mdns-discovery", "dns-discovery", "lan-scan"];
pub const FORBIDDEN_IDENTITY_SOURCES: &[&str] = &[
    "pnp-instance",
    "path",
    "label",
    "adapter-fallback",
    "emk-path-fallback",
    "emk850-path-fallback",
    "com-path",
    "device-path",
    "interface-path",
];
pub const IDENTITY_SOURCE_TRUSTED: &[&str] = TRUSTED_IDENTITY_SOURCES;
pub const IDENTITY_SOURCE_CANDIDATE_ONLY: &[&str] = CANDIDATE_ONLY_IDENTITY_SOURCES;
pub const IDENTITY_SOURCE_FORBIDDEN: &[&str] = FORBIDDEN_IDENTITY_SOURCES;

pub const KIND_ALLOWED_IDENTITY_SOURCES: &[(&str, &[&str])] = &[
    ("usb-serial", &["usb-descriptor-serial"]),
    ("pnp-serial", &["pnp-serial-verified", "emk-pnp-serial"]),
    ("usb-mac", &["usb-mac"]),
    ("chip-uid24", &["chip-uid24"]),
    ("ssh-host", &["ssh-configured-host-key"]),
];

pub const REQUIRED_CONFLICT_CODES: &[&str] = &[
    "bench/unstable-device-id",
    "bench/duplicate-target",
    "bench/duplicate-binding",
    "bench/binding-conflict",
    "bench/device-already-bound",
    "bench/device-ambiguous",
    "bench/identity-mismatch",
    "bench/device-in-use",
    "bench/target-unverified",
    "bench/scope-required",
    "bench/target-profile-unsupported",
    "bench/id-collision",
    "bench/revision-conflict",
];

/* ─────────────────────────── 稳定冲突码 ─────────────────────────── */

pub mod codes {
    pub const UNSTABLE_DEVICE_ID: &str = "bench/unstable-device-id";
    pub const DUPLICATE_TARGET: &str = "bench/duplicate-target";
    pub const DUPLICATE_BINDING: &str = "bench/duplicate-binding";
    pub const BINDING_CONFLICT: &str = "bench/binding-conflict";
    pub const DEVICE_ALREADY_BOUND: &str = "bench/device-already-bound";
    pub const DEVICE_AMBIGUOUS: &str = "bench/device-ambiguous";
    pub const IDENTITY_MISMATCH: &str = "bench/identity-mismatch";
    pub const DEVICE_IN_USE: &str = "bench/device-in-use";
    pub const TARGET_UNVERIFIED: &str = "bench/target-unverified";
    pub const SCOPE_REQUIRED: &str = "bench/scope-required";
    pub const TARGET_PROFILE_UNSUPPORTED: &str = "bench/target-profile-unsupported";
    pub const ID_COLLISION: &str = "bench/id-collision";
    pub const REVISION_CONFLICT: &str = "bench/revision-conflict";
    pub const UNSUPPORTED_BINDING_ROLE: &str = "bench/unsupported-binding-role";
    pub const RTT_NOT_BINDABLE: &str = "bench/rtt-not-bindable";
    pub const SECRET_FIELD_FORBIDDEN: &str = "bench/secret-field-forbidden";
    pub const INVALID_BINDING: &str = "bench/invalid-binding";
    pub const INVALID_BENCH: &str = "bench/invalid-bench";
    pub const INVALID_CREDENTIAL_REF: &str = "bench/invalid-credential-ref";
    pub const INVALID_CARD: &str = "bench/invalid-card";
    /// 前端生产路径（无注入 provider）的显式不可用码：不是后端契约冲突码，不伪装成空目录。
    pub const PROVIDER_UNAVAILABLE: &str = "bench/provider-unavailable";
    /// provider 返回的快照未通过严格验证（版本/项目/重复/引用完整性）：显式 fail-closed。
    pub const PROVIDER_SNAPSHOT_INVALID: &str = "bench/provider-snapshot-invalid";
}

pub const BENCH_ERROR_CODES: &[&str] = &[
    codes::UNSTABLE_DEVICE_ID,
    codes::DUPLICATE_TARGET,
    codes::DUPLICATE_BINDING,
    codes::BINDING_CONFLICT,
    codes::DEVICE_ALREADY_BOUND,
    codes::DEVICE_AMBIGUOUS,
    codes::IDENTITY_MISMATCH,
    codes::DEVICE_IN_USE,
    codes::TARGET_UNVERIFIED,
    codes::SCOPE_REQUIRED,
    codes::TARGET_PROFILE_UNSUPPORTED,
    codes::ID_COLLISION,
    codes::REVISION_CONFLICT,
    codes::UNSUPPORTED_BINDING_ROLE,
    codes::RTT_NOT_BINDABLE,
    codes::SECRET_FIELD_FORBIDDEN,
    codes::INVALID_BINDING,
    codes::INVALID_BENCH,
    codes::INVALID_CREDENTIAL_REF,
    codes::INVALID_CARD,
];

/* ─────────────────────────── 失败对象 ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchFailure {
    pub code: &'static str,
    pub reason: &'static str,
    pub message: String,
}

fn fail(code: &'static str, reason: &'static str, message: impl Into<String>) -> BenchFailure {
    BenchFailure {
        code,
        reason,
        message: message.into(),
    }
}

fn invalid_binding(reason: &'static str, message: impl Into<String>) -> BenchFailure {
    fail(codes::INVALID_BINDING, reason, message)
}

fn invalid_bench(reason: &'static str, message: impl Into<String>) -> BenchFailure {
    fail(codes::INVALID_BENCH, reason, message)
}

/* ─────────────────────────── 基础字符串规则 ─────────────────────────── */

fn has_control_chars(value: &str) -> bool {
    value.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x1f || code == 0x7f
    })
}

fn has_alias_unsafe_chars(value: &str) -> bool {
    value.chars().any(|ch| {
        let code = ch as u32;
        code <= 0x1f
            || (0x7f..=0x9f).contains(&code)
            || (0x202a..=0x202e).contains(&code)
            || (0x2066..=0x2069).contains(&code)
    })
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// 与 `host/bench-contract.js::isLocatorOrPathLike` 同口径：COM 号、设备/接口路径、
/// 位置型 PnP 实例与 EMK850 路径回退不得进入稳定身份或目标身份。
fn is_locator_or_path_like(value: &str) -> bool {
    if value.is_empty() || value.trim() != value || has_control_chars(value) {
        return true;
    }
    if value.contains('/') || value.contains('\\') {
        return true;
    }
    let upper = value.to_ascii_uppercase();
    if upper.starts_with("COM") {
        let rest = &upper[3..];
        if !rest.is_empty() && rest.chars().all(|ch| ch.is_ascii_digit()) {
            return true;
        }
    }
    if value.len() >= 4 && upper.starts_with("USB") && matches!(value.as_bytes().get(3), Some(b'#' | b'\\' | b'/')) {
        return true;
    }
    let lowered = value.to_ascii_lowercase();
    if lowered.contains("vid_") && lowered.contains("&pid_") {
        return true;
    }
    false
}

fn project_key_failure(project_key: &str) -> Option<BenchFailure> {
    if project_key.trim() != project_key || has_control_chars(project_key) {
        return Some(fail(
            codes::SCOPE_REQUIRED,
            "project-key-invalid",
            "projectKey must be a trimmed string without control characters",
        ));
    }
    if project_key.is_empty()
        || utf16_len(project_key) > 512
        || matches!(project_key, "__proto__" | "constructor" | "prototype")
    {
        return Some(fail(
            codes::SCOPE_REQUIRED,
            "project-key-invalid",
            "projectKey is not allowed",
        ));
    }
    None
}

/// 供 `bench_live` / `logic_live` 复用的统一项目键校验入口（与契约严格一致）。
pub(crate) fn validate_project_key_strict(project_key: &str) -> Result<(), &'static str> {
    match project_key_failure(project_key) {
        None => Ok(()),
        Some(failure) => Err(failure.reason),
    }
}

fn alias_problem(alias: &str) -> bool {
    alias.trim().is_empty() || alias.trim() != alias || utf16_len(alias) > 128 || has_alias_unsafe_chars(alias)
}

/* ─────────────────────────── 角色与 UI 映射 ─────────────────────────── */

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum BindingRole {
    Probe,
    Serial,
    Power,
    Logic,
    Ssh,
}

impl BindingRole {
    /// 契约可绑定角色顺序（probe / serial / power / logic / ssh）。
    pub const ALL: [BindingRole; 5] = [
        BindingRole::Probe,
        BindingRole::Serial,
        BindingRole::Power,
        BindingRole::Logic,
        BindingRole::Ssh,
    ];

    /// 原型四槽位顺序：SWD(probe) / 主串口(serial) / 功耗(power) / 逻辑(logic)。
    pub const FOUR_SLOTS: [BindingRole; 4] = [
        BindingRole::Probe,
        BindingRole::Serial,
        BindingRole::Power,
        BindingRole::Logic,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            BindingRole::Probe => "probe",
            BindingRole::Serial => "serial",
            BindingRole::Power => "power",
            BindingRole::Logic => "logic",
            BindingRole::Ssh => "ssh",
        }
    }

    pub fn parse(value: &str) -> Option<BindingRole> {
        match value {
            "probe" => Some(BindingRole::Probe),
            "serial" => Some(BindingRole::Serial),
            "power" => Some(BindingRole::Power),
            "logic" => Some(BindingRole::Logic),
            "ssh" => Some(BindingRole::Ssh),
            _ => None,
        }
    }

    /// 原型槽位标题（四通道 + SSH 契约角色）。
    pub fn ui_title(self) -> &'static str {
        match self {
            BindingRole::Probe => "SWD 调试",
            BindingRole::Serial => "主串口 / UART",
            BindingRole::Power => "功耗",
            BindingRole::Logic => "逻辑分析",
            BindingRole::Ssh => "SSH 目标",
        }
    }

    pub fn slot_label(self) -> &'static str {
        match self {
            BindingRole::Probe => "SWD 探针",
            BindingRole::Serial => "主串口",
            BindingRole::Power => "功耗仪",
            BindingRole::Logic => "逻辑分析",
            BindingRole::Ssh => "SSH 目标",
        }
    }

    /// 侧栏微标短标签：SWD / UART / PWR / LA（SSH 为契约扩展角色）。
    pub fn badge_short(self) -> &'static str {
        match self {
            BindingRole::Probe => "SWD",
            BindingRole::Serial => "UART",
            BindingRole::Power => "PWR",
            BindingRole::Logic => "LA",
            BindingRole::Ssh => "SSH",
        }
    }

    /// 微标完整语义（契约角色名 + 原型槽位语义），供无障碍标签与测试核对。
    pub fn badge_semantic(self) -> &'static str {
        match self {
            BindingRole::Probe => "SWD · probe",
            BindingRole::Serial => "UART · serial",
            BindingRole::Power => "PWR · power",
            BindingRole::Logic => "LA · logic",
            BindingRole::Ssh => "SSH · ssh",
        }
    }
}

fn bindable_role_problem(role: &str) -> Result<BindingRole, BenchFailure> {
    if role == "rtt" {
        return Err(fail(
            codes::RTT_NOT_BINDABLE,
            "rtt-not-bindable",
            "RTT is a derived debug capability and cannot be bound as a physical channel",
        ));
    }
    BindingRole::parse(role).ok_or_else(|| {
        fail(
            codes::UNSUPPORTED_BINDING_ROLE,
            "unsupported-binding-role",
            format!("role {role} is not a bindable bench channel"),
        )
    })
}

fn role_allowed_kinds(role: BindingRole) -> &'static [&'static str] {
    ROLE_ALLOWED_STABLE_ID_KINDS
        .iter()
        .find(|(name, _)| *name == role.as_str())
        .map(|(_, kinds)| *kinds)
        .unwrap_or(&[])
}

fn kind_allowed_sources(kind: &str) -> &'static [&'static str] {
    KIND_ALLOWED_IDENTITY_SOURCES
        .iter()
        .find(|(name, _)| *name == kind)
        .map(|(_, sources)| *sources)
        .unwrap_or(&[])
}

/* ─────────────────────────── 目标身份（targetId / profileRef） ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizedTarget {
    pub profile_ref: &'static str,
    pub target_id: String,
}

fn normalize_mac_address(value: &str) -> Option<String> {
    if value.trim() != value || has_control_chars(value) || is_locator_or_path_like(value) {
        return None;
    }
    let compact: String = value.chars().filter(|ch| *ch != ':' && *ch != '-').collect();
    if compact.len() != 12 || !compact.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return None;
    }
    let upper = compact.to_ascii_uppercase();
    let bytes = upper.as_bytes();
    let mut out = String::with_capacity(17);
    for index in 0..6 {
        if index > 0 {
            out.push(':');
        }
        out.push(bytes[index * 2] as char);
        out.push(bytes[index * 2 + 1] as char);
    }
    Some(out)
}

fn normalize_target_id(value: &str) -> Result<NormalizedTarget, BenchFailure> {
    if value.is_empty() || value.trim() != value || has_control_chars(value) {
        return Err(fail(
            codes::TARGET_UNVERIFIED,
            "target-id-required",
            "targetId must be a confirmed non-empty string",
        ));
    }
    if value.contains('/') || value.contains('\\') || is_locator_or_path_like(value) {
        return Err(fail(
            codes::TARGET_UNVERIFIED,
            "target-id-locator-like",
            "targetId must be a logical identity, not a transport locator",
        ));
    }
    let Some(colon) = value.find(':') else {
        return Err(fail(
            codes::TARGET_UNVERIFIED,
            "target-id-malformed",
            "targetId must be <profileRef>:<identity>",
        ));
    };
    if colon == 0 {
        return Err(fail(
            codes::TARGET_UNVERIFIED,
            "target-id-malformed",
            "targetId must be <profileRef>:<identity>",
        ));
    }
    let prefix = value[..colon].to_ascii_lowercase();
    let token = &value[colon + 1..];
    if !TARGET_PROFILES.contains(&prefix.as_str()) {
        return Err(fail(
            codes::TARGET_PROFILE_UNSUPPORTED,
            "target-profile-unsupported",
            format!("target profile {prefix} is not supported for bench binding"),
        ));
    }
    if prefix == "esp32s3" {
        let Some(mac) = normalize_mac_address(token) else {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "invalid-target-mac",
                "esp32s3 targetId requires a full MAC address",
            ));
        };
        let target_id = format!("esp32s3:{mac}");
        return Ok(NormalizedTarget {
            profile_ref: "esp32s3",
            target_id,
        });
    }
    let uid = token.to_ascii_lowercase();
    if uid.len() != 24 || !uid.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return Err(fail(
            codes::TARGET_UNVERIFIED,
            "invalid-target-uid24",
            "stm32u5a5 targetId requires a 24-hex UID",
        ));
    }
    let target_id = format!("stm32u5a5:{uid}");
    Ok(NormalizedTarget {
        profile_ref: "stm32u5a5",
        target_id,
    })
}

fn target_profile_problem(profile_ref: &Json) -> Result<&'static str, BenchFailure> {
    let Some(value) = profile_ref.as_str() else {
        return Err(fail(
            codes::TARGET_PROFILE_UNSUPPORTED,
            "target-profile-unsupported",
            "target profile is not supported for bench binding",
        ));
    };
    TARGET_PROFILES.iter().copied().find(|name| *name == value).ok_or_else(|| {
        fail(
            codes::TARGET_PROFILE_UNSUPPORTED,
            "target-profile-unsupported",
            format!("target profile {value} is not supported for bench binding"),
        )
    })
}

/* ─────────────────────────── 稳定设备 ID 与身份来源 ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedStableDeviceId {
    pub raw: String,
    pub role: String,
    pub kind: &'static str,
    pub canonical: String,
    pub host_ref: Option<String>,
    pub fingerprint_token: Option<String>,
}

fn valid_usb_serial_canonical(value: &str) -> bool {
    let len = value.len();
    if len == 0 || len > 128 || is_locator_or_path_like(value) {
        return false;
    }
    value
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn valid_pnp_serial_canonical(value: &str) -> bool {
    let len = value.len();
    if len == 0 || len > 128 || is_locator_or_path_like(value) {
        return false;
    }
    value
        .chars()
        .all(|ch| ch.is_ascii_uppercase() || ch.is_ascii_digit() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn valid_usb_mac_canonical(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 17 {
        return false;
    }
    for index in 0..17 {
        if index % 3 == 2 {
            if bytes[index] != b':' {
                return false;
            }
        } else if !bytes[index].is_ascii_hexdigit() || bytes[index].is_ascii_lowercase() {
            return false;
        }
    }
    true
}

fn valid_chip_uid24_canonical(value: &str) -> bool {
    value.len() == 24 && value.chars().all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
}

fn valid_host_ref(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() {
        return false;
    }
    if value.len() > 64 {
        return false;
    }
    chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

fn base64_url_char_value(ch: char) -> Option<u8> {
    match ch {
        'A'..='Z' => Some((ch as u8) - b'A'),
        'a'..='z' => Some((ch as u8) - b'a' + 26),
        '0'..='9' => Some((ch as u8) - b'0' + 52),
        '+' | '-' => Some(62),
        '/' | '_' => Some(63),
        _ => None,
    }
}

const B64URL_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// 规范 43 字符 base64/base64url 指纹载荷 → 32 字节（尾部低 2 位必须为 0，对齐合约）。
fn decode_fingerprint_token(token: &str) -> Option<[u8; 32]> {
    if token.len() != 43 {
        return None;
    }
    let mut values = [0u8; 43];
    for (index, ch) in token.chars().enumerate() {
        values[index] = base64_url_char_value(ch)?;
    }
    if values[42] & 0x03 != 0 {
        return None;
    }
    let mut bytes = [0u8; 32];
    let mut accumulator: u32 = 0;
    let mut bits = 0u32;
    let mut out_index = 0usize;
    for value in values {
        accumulator = (accumulator << 6) | u32::from(value);
        bits += 6;
        while bits >= 8 {
            bits -= 8;
            if out_index >= 32 {
                return None;
            }
            bytes[out_index] = ((accumulator >> bits) & 0xff) as u8;
            out_index += 1;
        }
    }
    if bits != 2 || out_index != 32 {
        return None;
    }
    Some(bytes)
}

fn encode_base64_url(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(43);
    let mut index = 0usize;
    while index < bytes.len() {
        let b0 = u32::from(bytes[index]);
        let b1 = if index + 1 < bytes.len() { u32::from(bytes[index + 1]) } else { 0 };
        let b2 = if index + 2 < bytes.len() { u32::from(bytes[index + 2]) } else { 0 };
        let chunk = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64URL_ALPHABET[((chunk >> 18) & 0x3f) as usize] as char);
        out.push(B64URL_ALPHABET[((chunk >> 12) & 0x3f) as usize] as char);
        let remaining = bytes.len() - index;
        if remaining > 1 {
            out.push(B64URL_ALPHABET[((chunk >> 6) & 0x3f) as usize] as char);
        }
        if remaining > 2 {
            out.push(B64URL_ALPHABET[(chunk & 0x3f) as usize] as char);
        }
        index += 3;
    }
    out
}

/// 归一化 SSH 主机密钥指纹：`SHA256:<43 base64/base64url>` → `sha256-<43 base64url>`。
pub fn normalize_ssh_fingerprint_token(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() < 7 + 43 {
        return None;
    }
    if !bytes[..7].eq_ignore_ascii_case(b"SHA256:") {
        return None;
    }
    let rest = &value[7..];
    let mut chars = rest.chars();
    let mut token = String::with_capacity(43);
    for _ in 0..43 {
        token.push(chars.next()?);
    }
    let padding: String = chars.collect();
    if !padding.is_empty() && padding != "=" && padding != "==" {
        return None;
    }
    let decoded = decode_fingerprint_token(&token)?;
    let canonical = encode_base64_url(&decoded);
    let normalized_input: String = token.chars().map(|ch| match ch {
        '+' => '-',
        '/' => '_',
        other => other,
    }).collect();
    if canonical != normalized_input {
        return None;
    }
    Some(format!("sha256-{canonical}"))
}

fn parse_ssh_host_canonical(canonical: &str) -> Option<(String, String)> {
    // 对齐 SSH_HOST_CANONICAL_PATTERN：hostRef + sha256-<43 [A-Za-z0-9_-]>。
    let (host_ref, rest) = canonical.split_once(':')?;
    if !valid_host_ref(host_ref) || !rest.starts_with("sha256-") {
        return None;
    }
    let token = &rest["sha256-".len()..];
    if token.len() != 43
        || !token
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
    {
        return None;
    }
    Some((host_ref.to_string(), token.to_string()))
}

fn stable_id_segment_syntax(value: &str) -> bool {
    !value.is_empty() && value.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-')
}

fn stable_canonical_problem(kind: &str, canonical: &str) -> Option<&'static str> {
    match kind {
        "usb-serial" => {
            if is_locator_or_path_like(canonical) {
                Some("locator-or-path")
            } else if valid_usb_serial_canonical(canonical) {
                None
            } else {
                Some("invalid-usb-serial")
            }
        }
        "pnp-serial" => {
            if is_locator_or_path_like(canonical) {
                Some("locator-or-path")
            } else if valid_pnp_serial_canonical(canonical) {
                None
            } else {
                Some("invalid-pnp-serial")
            }
        }
        "usb-mac" => {
            if valid_usb_mac_canonical(canonical) {
                None
            } else {
                Some("invalid-mac")
            }
        }
        "chip-uid24" => {
            if valid_chip_uid24_canonical(canonical) {
                None
            } else {
                Some("invalid-uid24")
            }
        }
        "ssh-host" => {
            if parse_ssh_host_canonical(canonical).is_some() {
                None
            } else {
                Some("invalid-ssh-host")
            }
        }
        _ => Some("unknown-kind"),
    }
}

fn parse_stable_device_id(value: &str) -> Result<ParsedStableDeviceId, BenchFailure> {
    if value.is_empty() || is_locator_or_path_like(value) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-malformed",
            "stableDeviceId must be a typed bench-v1 identity",
        ));
    }
    let malformed = || {
        fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-malformed",
            "stableDeviceId must match bench-v1:<role>:<kind>:<canonical>",
        )
    };
    let Some(rest) = value.strip_prefix("bench-v1:") else {
        return Err(malformed());
    };
    let Some((role, rest)) = rest.split_once(':') else {
        return Err(malformed());
    };
    let Some((kind, canonical)) = rest.split_once(':') else {
        return Err(malformed());
    };
    if !stable_id_segment_syntax(role) || !stable_id_segment_syntax(kind) || canonical.is_empty() {
        return Err(malformed());
    }
    if !STABLE_ID_ROLES.contains(&role) {
        if role == "rtt" {
            return Err(fail(
                codes::RTT_NOT_BINDABLE,
                "rtt-not-bindable",
                "RTT cannot have a stable device identity",
            ));
        }
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-role-unknown",
            format!("stableDeviceId role {role} is not allowed"),
        ));
    }
    let Some(kind_static) = STABLE_ID_KINDS.iter().copied().find(|name| *name == kind) else {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-kind-unknown",
            format!("stableDeviceId kind {kind} is not allowed"),
        ));
    };
    if let Some(problem) = stable_canonical_problem(kind_static, canonical) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            problem,
            format!("stableDeviceId canonical segment is invalid for kind {kind_static}"),
        ));
    }
    let mut host_ref = None;
    let mut fingerprint_token = None;
    if kind_static == "ssh-host" {
        if let Some((host, token)) = parse_ssh_host_canonical(canonical) {
            host_ref = Some(host);
            fingerprint_token = Some(token);
        }
    }
    Ok(ParsedStableDeviceId {
        raw: value.to_string(),
        role: role.to_string(),
        kind: kind_static,
        canonical: canonical.to_string(),
        host_ref,
        fingerprint_token,
    })
}

fn identity_source_failure(kind: &str, source_json: Option<&Json>) -> Result<String, BenchFailure> {
    let source = match source_json {
        None | Some(Json::Null) => {
            return Err(fail(
                codes::UNSTABLE_DEVICE_ID,
                "identity-source-required",
                "stable device identity requires a host-recorded identitySource",
            ));
        }
        Some(Json::String(value)) if value.is_empty() => {
            return Err(fail(
                codes::UNSTABLE_DEVICE_ID,
                "identity-source-required",
                "stable device identity requires a host-recorded identitySource",
            ));
        }
        Some(Json::String(value)) => value.clone(),
        Some(_) => {
            return Err(fail(
                codes::UNSTABLE_DEVICE_ID,
                "identity-source-invalid",
                "identitySource must be a string from the closed host enum",
            ));
        }
    };
    if FORBIDDEN_IDENTITY_SOURCES.contains(&source.as_str()) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "identity-source-forbidden",
            format!("identitySource {source} is positional/fallback and cannot prove device identity"),
        ));
    }
    if CANDIDATE_ONLY_IDENTITY_SOURCES.contains(&source.as_str()) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "identity-source-untrusted-candidate",
            format!("identitySource {source} is discovery-only and is untrusted for binding"),
        ));
    }
    if !TRUSTED_IDENTITY_SOURCES.contains(&source.as_str()) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "identity-source-unknown",
            format!("identitySource {source} is not in the closed host enum"),
        ));
    }
    if !STABLE_ID_KINDS.contains(&kind) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-kind-unknown",
            format!("stable device kind {kind} is not supported"),
        ));
    }
    if !kind_allowed_sources(kind).contains(&source.as_str()) {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "identity-source-kind-mismatch",
            format!("identitySource {source} does not match stable device kind {kind}"),
        ));
    }
    Ok(source)
}

fn credential_ref_problem(value: &Json) -> &'static str {
    let Some(text) = value.as_str() else {
        if matches!(value, Json::Null) {
            return "credential-ref-required";
        }
        return "credential-ref-invalid";
    };
    if text.is_empty() {
        return "credential-ref-required";
    }
    let Some(rest) = text.strip_prefix("credref:v1:") else {
        return "credential-ref-invalid";
    };
    if (8..=128).contains(&rest.len())
        && rest.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        ""
    } else {
        "credential-ref-invalid"
    }
}

fn valid_opaque_ref(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() || value.len() > 128 {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | ':' | '-'))
}

fn normalize_vid_pid_pair(vendor: Option<&Json>, product: Option<&Json>) -> Result<Option<(String, String)>, BenchFailure> {
    let missing = |value: Option<&Json>| matches!(value, None | Some(Json::Null));
    let vendor_missing = missing(vendor);
    let product_missing = missing(product);
    if vendor_missing && product_missing {
        return Ok(None);
    }
    if vendor_missing || product_missing {
        return Err(invalid_binding(
            "vid-pid-pair-required",
            "vendorId/productId must be 4-hex strings in pairs (auxiliary evidence only)",
        ));
    }
    let normalize = |value: Option<&Json>| -> Result<String, BenchFailure> {
        let Some(text) = value.and_then(Json::as_str) else {
            return Err(invalid_binding(
                "vid-pid-string-required",
                "vendorId/productId must be 4-hex strings in pairs (auxiliary evidence only)",
            ));
        };
        let trimmed = text.trim().to_ascii_uppercase();
        let trimmed = trimmed.strip_prefix("0X").unwrap_or(&trimmed).to_string();
        if trimmed.len() != 4 || !trimmed.chars().all(|ch| ch.is_ascii_hexdigit()) {
            return Err(invalid_binding(
                "vid-pid-invalid",
                "vendorId/productId must be 4-hex strings in pairs (auxiliary evidence only)",
            ));
        }
        Ok(trimmed)
    };
    Ok(Some((normalize(vendor)?, normalize(product)?)))
}

/* ─────────────────────────── 绑定记录（Binding） ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Binding {
    pub role: BindingRole,
    pub stable_device_id: String,
    pub identity_source: String,
    pub device_ref: Option<String>,
    pub probe_ref: Option<String>,
    pub credential_ref: Option<String>,
    pub host_ref: Option<String>,
    pub host_key_fingerprint: Option<String>,
    pub fingerprint: Option<String>,
    pub vendor_id: Option<String>,
    pub product_id: Option<String>,
}

impl Binding {
    pub fn new(role: BindingRole, stable_device_id: impl Into<String>, identity_source: impl Into<String>) -> Self {
        Self {
            role,
            stable_device_id: stable_device_id.into(),
            identity_source: identity_source.into(),
            device_ref: None,
            probe_ref: None,
            credential_ref: None,
            host_ref: None,
            host_key_fingerprint: None,
            fingerprint: None,
            vendor_id: None,
            product_id: None,
        }
    }

    pub fn with_host(mut self, host_ref: &str, fingerprint: &str, credential_ref: &str) -> Self {
        self.host_ref = Some(host_ref.to_string());
        self.host_key_fingerprint = Some(fingerprint.to_string());
        self.credential_ref = Some(credential_ref.to_string());
        self
    }

    pub fn with_probe_ref(mut self, probe_ref: &str) -> Self {
        self.probe_ref = Some(probe_ref.to_string());
        self
    }

    pub fn with_device_ref(mut self, device_ref: &str) -> Self {
        self.device_ref = Some(device_ref.to_string());
        self
    }

    pub fn with_vid_pid(mut self, vendor_id: &str, product_id: &str) -> Self {
        self.vendor_id = Some(vendor_id.to_string());
        self.product_id = Some(product_id.to_string());
        self
    }

    /// 校验并返回规范化绑定（只做契约结构校验；Host 实时证据签发不在前端范围内）。
    pub fn validated(&self) -> Result<Binding, BenchFailure> {
        binding_from_json(&self.to_json())
    }

    pub fn validate(&self) -> Result<(), BenchFailure> {
        self.validated().map(|_| ())
    }

    pub fn to_json(&self) -> Json {
        fn push_opt(entries: &mut Vec<(String, Json)>, key: &str, value: Option<String>) {
            if let Some(value) = value {
                entries.push((key.to_string(), Json::String(value)));
            }
        }
        let mut entries: Vec<(String, Json)> = Vec::new();
        entries.push(("role".to_string(), Json::String(self.role.as_str().to_string())));
        entries.push(("stableDeviceId".to_string(), Json::String(self.stable_device_id.clone())));
        entries.push(("identitySource".to_string(), Json::String(self.identity_source.clone())));
        push_opt(&mut entries, "deviceRef", self.device_ref.clone());
        push_opt(&mut entries, "probeRef", self.probe_ref.clone());
        push_opt(&mut entries, "credentialRef", self.credential_ref.clone());
        push_opt(&mut entries, "hostRef", self.host_ref.clone());
        push_opt(&mut entries, "hostKeyFingerprint", self.host_key_fingerprint.clone());
        push_opt(&mut entries, "fingerprint", self.fingerprint.clone());
        push_opt(&mut entries, "vendorId", self.vendor_id.clone());
        push_opt(&mut entries, "productId", self.product_id.clone());
        Json::Object(entries)
    }
}

fn json_entries(value: &Json) -> Option<&[(String, Json)]> {
    match value {
        Json::Object(entries) => Some(entries),
        _ => None,
    }
}

fn entry<'a>(entries: &'a [(String, Json)], key: &str) -> Option<&'a Json> {
    entries.iter().find(|(name, _)| name == key).map(|(_, value)| value)
}

/// 递归检查 Json 对象中的重复键（按解码后的键比较）；文本入口由严格解析器先拒绝。
fn duplicate_json_key(value: &Json) -> Option<String> {
    match value {
        Json::Array(items) => items.iter().find_map(duplicate_json_key),
        Json::Object(entries) => {
            let mut seen = std::collections::BTreeSet::new();
            for (key, child) in entries {
                if !seen.insert(key.as_str()) {
                    return Some(key.clone());
                }
                if let Some(duplicate) = duplicate_json_key(child) {
                    return Some(duplicate);
                }
            }
            None
        }
        _ => None,
    }
}

fn forbidden_secret_failure(value: &Json) -> Option<BenchFailure> {
    fn walk(value: &Json) -> Option<BenchFailure> {
        match value {
            Json::String(text) => {
                if text.contains("-----BEGIN") && text.contains("PRIVATE KEY-----") {
                    Some(fail(
                        codes::SECRET_FIELD_FORBIDDEN,
                        "secret-field-forbidden",
                        "binding/bench records must not contain private key material",
                    ))
                } else {
                    None
                }
            }
            Json::Array(items) => items.iter().find_map(walk),
            Json::Object(entries) => {
                for (key, child) in entries {
                    let normalized: String = key
                        .to_ascii_lowercase()
                        .chars()
                        .filter(|ch| *ch != '-' && *ch != '_')
                        .collect();
                    if matches!(normalized.as_str(), "privatekey" | "privatekeypem" | "password" | "passphrase") {
                        return Some(fail(
                            codes::SECRET_FIELD_FORBIDDEN,
                            "secret-field-forbidden",
                            format!("field {key} is forbidden; persist only credentialRef string references"),
                        ));
                    }
                    if let Some(failure) = walk(child) {
                        return Some(failure);
                    }
                }
                None
            }
            _ => None,
        }
    }
    walk(value)
}

/// 解析并校验一条 Binding JSON（契约结构校验；拒绝原型演示字段与秘密字段）。
pub fn binding_from_json(value: &Json) -> Result<Binding, BenchFailure> {
    if let Some(key) = duplicate_json_key(value) {
        return Err(invalid_binding(
            "duplicate-key",
            format!("binding JSON contains duplicate object key {key}"),
        ));
    }
    let Some(entries) = json_entries(value) else {
        return Err(invalid_binding("binding-unreadable", "binding must be a plain object"));
    };
    if let Some(failure) = forbidden_secret_failure(value) {
        return Err(failure);
    }
    let Some(role_json) = entry(entries, "role") else {
        return Err(invalid_binding("role-required", "binding.role is required"));
    };
    let Some(role_str) = role_json.as_str() else {
        return Err(fail(
            codes::UNSUPPORTED_BINDING_ROLE,
            "unsupported-binding-role",
            "role is not a bindable bench channel",
        ));
    };
    let role = bindable_role_problem(role_str)?;
    for (key, _) in entries {
        if !BINDING_FIELDS.contains(&key.as_str()) {
            return Err(invalid_binding(
                "unknown-binding-field",
                format!("binding has unknown field {key}"),
            ));
        }
    }
    if !entries.iter().any(|(key, _)| key == "stableDeviceId") {
        return Err(invalid_binding("binding-field-required", "binding is missing stableDeviceId"));
    }
    let Some(stable_json) = entry(entries, "stableDeviceId") else {
        unreachable!("checked above");
    };
    let Some(stable_device_id) = stable_json.as_str() else {
        return Err(fail(
            codes::UNSTABLE_DEVICE_ID,
            "stable-id-malformed",
            "binding.stableDeviceId must be a string",
        ));
    };
    let parsed = parse_stable_device_id(stable_device_id)?;
    if parsed.role != role.as_str() {
        return Err(fail(
            codes::IDENTITY_MISMATCH,
            "stable-id-role-mismatch",
            format!("binding role {} does not match stableDeviceId role {}", role.as_str(), parsed.role),
        ));
    }
    if !role_allowed_kinds(role).contains(&parsed.kind) {
        return Err(fail(
            codes::IDENTITY_MISMATCH,
            "role-kind-mismatch",
            format!("role {} cannot bind stable device kind {}", role.as_str(), parsed.kind),
        ));
    }
    let identity_source = identity_source_failure(parsed.kind, entry(entries, "identitySource"))?;

    let probe_ref = match entry(entries, "probeRef") {
        None => None,
        Some(value) => {
            if role != BindingRole::Probe {
                return Err(fail(
                    codes::BINDING_CONFLICT,
                    "probe-ref-not-allowed-for-role",
                    format!("role {} must not carry probeRef", role.as_str()),
                ));
            }
            let Some(text) = value.as_str() else {
                return Err(invalid_binding("probe-ref-invalid", "probeRef must be an opaque identifier"));
            };
            if !valid_opaque_ref(text) {
                return Err(invalid_binding("probe-ref-invalid", "probeRef must be an opaque identifier"));
            }
            Some(text.to_string())
        }
    };

    let device_ref = match entry(entries, "deviceRef") {
        None => None,
        Some(Json::String(text)) => Some(normalize_target_id(text)?.target_id),
        Some(_) => {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "target-id-required",
                "deviceRef must be a confirmed target identity string",
            ));
        }
    };

    let vid_pid = normalize_vid_pid_pair(entry(entries, "vendorId"), entry(entries, "productId"))?;

    let credential_ref = match entry(entries, "credentialRef") {
        None => None,
        Some(value) => {
            let problem = credential_ref_problem(value);
            if !problem.is_empty() {
                return Err(fail(
                    codes::INVALID_CREDENTIAL_REF,
                    problem,
                    "credentialRef must use the Host credential reference namespace (credref:v1:...)",
                ));
            }
            value.as_str().map(str::to_string)
        }
    };

    let mut host_ref = None;
    let mut host_key_fingerprint = None;
    let mut fingerprint = None;
    if role == BindingRole::Ssh {
        if credential_ref.is_none() {
            return Err(fail(
                codes::INVALID_CREDENTIAL_REF,
                "credential-ref-required",
                "ssh binding requires a credentialRef in the Host credential reference namespace",
            ));
        }
        if parsed.kind != "ssh-host" {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "role-kind-mismatch",
                "ssh role requires an ssh-host stableDeviceId",
            ));
        }
        let Some((canonical_host, canonical_token)) = parsed
            .host_ref
            .clone()
            .zip(parsed.fingerprint_token.clone())
        else {
            return Err(fail(
                codes::UNSTABLE_DEVICE_ID,
                "invalid-ssh-host",
                "ssh-host stableDeviceId canonical segment is malformed",
            ));
        };
        let host_value = entry(entries, "hostRef").and_then(Json::as_str);
        let Some(host_text) = host_value else {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "ssh-host-ref-required",
                "ssh binding requires a configured hostRef (+ host key fingerprint evidence)",
            ));
        };
        if !valid_host_ref(host_text) {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "ssh-host-ref-required",
                "ssh binding requires a configured hostRef (+ host key fingerprint evidence)",
            ));
        }
        if host_text != canonical_host {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "ssh-host-ref-mismatch",
                "ssh binding hostRef does not match stableDeviceId",
            ));
        }
        host_ref = Some(host_text.to_string());
        let fp_first = entry(entries, "hostKeyFingerprint");
        let fp_second = entry(entries, "fingerprint");
        let present = |value: Option<&Json>| matches!(value, Some(Json::String(_)) | Some(Json::Number(_)) | Some(Json::Bool(_)) | Some(Json::Array(_)) | Some(Json::Object(_)));
        if !present(fp_first) && !present(fp_second) {
            if matches!(fp_first, Some(Json::Null)) || matches!(fp_second, Some(Json::Null)) {
                // null 视为缺失（与契约 hasHostKeyFingerprint 一致）
            }
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "ssh-fingerprint-required",
                "ssh binding requires a verified host key fingerprint",
            ));
        }
        let mut tokens: Vec<String> = Vec::new();
        let mut normalized_host_key_fp: Option<String> = None;
        let mut normalized_fingerprint: Option<String> = None;
        for key in ["hostKeyFingerprint", "fingerprint"] {
            let Some(value) = entry(entries, key) else { continue };
            if matches!(value, Json::Null) {
                continue;
            }
            let Some(text) = value.as_str() else {
                return Err(fail(
                    codes::UNSTABLE_DEVICE_ID,
                    "ssh-fingerprint-invalid",
                    "ssh host key fingerprint must be a canonical SHA256:<43 base64> fingerprint",
                ));
            };
            let Some(token) = normalize_ssh_fingerprint_token(text) else {
                return Err(fail(
                    codes::UNSTABLE_DEVICE_ID,
                    "ssh-fingerprint-invalid",
                    "ssh host key fingerprint must be a canonical SHA256:<43 base64> fingerprint",
                ));
            };
            if key == "hostKeyFingerprint" {
                normalized_host_key_fp = Some(token.clone());
            } else {
                normalized_fingerprint = Some(token.clone());
            }
            tokens.push(token);
        }
        if tokens.is_empty() {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "ssh-fingerprint-required",
                "ssh binding requires a verified host key fingerprint",
            ));
        }
        if tokens.iter().any(|token| token != &tokens[0]) {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "ssh-fingerprint-mismatch",
                "hostKeyFingerprint and fingerprint disagree",
            ));
        }
        if tokens[0] != format!("sha256-{canonical_token}") {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "ssh-fingerprint-mismatch",
                "ssh host key fingerprint does not match stableDeviceId",
            ));
        }
        host_key_fingerprint = normalized_host_key_fp;
        fingerprint = normalized_fingerprint;
    } else {
        for key in ["hostRef", "hostKeyFingerprint", "fingerprint"] {
            if entry(entries, key).is_some() {
                return Err(fail(
                    codes::BINDING_CONFLICT,
                    "field-not-allowed-for-role",
                    format!("role {} must not carry {key}", role.as_str()),
                ));
            }
        }
    }

    let (vendor_id, product_id) = match vid_pid {
        Some((vendor, product)) => (Some(vendor), Some(product)),
        None => (None, None),
    };
    Ok(Binding {
        role,
        stable_device_id: stable_device_id.to_string(),
        identity_source,
        device_ref,
        probe_ref,
        credential_ref,
        host_ref,
        host_key_fingerprint,
        fingerprint,
        vendor_id,
        product_id,
    })
}

/* ─────────────────────────── Bench 记录（BenchRecord） ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CollisionSalt {
    Zero,
    Int(u64),
    Hex(String),
}

fn normalize_collision_salt(value: &Json) -> Result<CollisionSalt, BenchFailure> {
    match value {
        Json::Null => Ok(CollisionSalt::Zero),
        Json::Number(number) => {
            if !number.is_finite()
                || number.fract() != 0.0
                || *number < 0.0
                || *number > 9_007_199_254_740_991.0
                || (*number == 0.0 && number.is_sign_negative())
            {
                return Err(invalid_bench(
                    "collision-salt-invalid",
                    "collisionNonce/salt must be a non-negative safe integer or short hex string",
                ));
            }
            if *number == 0.0 {
                Ok(CollisionSalt::Zero)
            } else {
                Ok(CollisionSalt::Int(*number as u64))
            }
        }
        Json::String(text) => {
            if text.is_empty() || text.len() > 32 || !text.chars().all(|ch| ch.is_ascii_hexdigit()) {
                return Err(invalid_bench(
                    "collision-salt-invalid",
                    "collisionNonce/salt must be a non-negative safe integer or short hex string",
                ));
            }
            let lowered = text.to_ascii_lowercase().trim_start_matches('0').to_string();
            if lowered.is_empty() {
                Ok(CollisionSalt::Zero)
            } else {
                Ok(CollisionSalt::Hex(lowered))
            }
        }
        _ => Err(invalid_bench(
            "collision-salt-invalid",
            "collisionNonce/salt must be a non-negative safe integer or short hex string",
        )),
    }
}

fn salt_to_json(salt: &CollisionSalt) -> Json {
    match salt {
        CollisionSalt::Zero => Json::Number(0.0),
        CollisionSalt::Int(value) => Json::Number(*value as f64),
        CollisionSalt::Hex(value) => Json::String(value.clone()),
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchRecord {
    pub bench_id: String,
    pub project_key: String,
    pub target_id: String,
    pub alias: String,
    pub profile_ref: String,
    pub bindings: Vec<Binding>,
    pub binding_revision: u64,
    pub collision_nonce: Option<CollisionSalt>,
    pub salt: Option<CollisionSalt>,
}

impl BenchRecord {
    pub fn new(
        bench_id: impl Into<String>,
        project_key: impl Into<String>,
        target_id: impl Into<String>,
        alias: impl Into<String>,
        profile_ref: impl Into<String>,
        bindings: Vec<Binding>,
        binding_revision: u64,
    ) -> Self {
        Self {
            bench_id: bench_id.into(),
            project_key: project_key.into(),
            target_id: target_id.into(),
            alias: alias.into(),
            profile_ref: profile_ref.into(),
            bindings,
            binding_revision,
            collision_nonce: None,
            salt: None,
        }
    }

    pub fn binding(&self, role: BindingRole) -> Option<&Binding> {
        self.bindings.iter().find(|binding| binding.role == role)
    }

    /// 严格校验并返回规范化记录（字段白名单 / 角色枚举 / 目标身份 / 绑定约束 / 秘密字段拒绝）。
    pub fn validated(&self) -> Result<BenchRecord, BenchFailure> {
        bench_record_from_json(&self.to_json())
    }

    pub fn validate(&self) -> Result<(), BenchFailure> {
        self.validated().map(|_| ())
    }

    pub fn to_json(&self) -> Json {
        let mut entries: Vec<(String, Json)> = Vec::new();
        entries.push(("benchId".to_string(), Json::String(self.bench_id.clone())));
        entries.push(("projectKey".to_string(), Json::String(self.project_key.clone())));
        entries.push(("targetId".to_string(), Json::String(self.target_id.clone())));
        entries.push(("alias".to_string(), Json::String(self.alias.clone())));
        entries.push(("profileRef".to_string(), Json::String(self.profile_ref.clone())));
        entries.push((
            "bindings".to_string(),
            Json::Array(self.bindings.iter().map(Binding::to_json).collect()),
        ));
        entries.push(("bindingRevision".to_string(), Json::Number(self.binding_revision as f64)));
        if let Some(salt) = &self.collision_nonce {
            entries.push(("collisionNonce".to_string(), salt_to_json(salt)));
        }
        if let Some(salt) = &self.salt {
            entries.push(("salt".to_string(), salt_to_json(salt)));
        }
        Json::Object(entries)
    }

    /// 规范化持久序列化（仅契约字段；运行时事实不在其中）。
    pub fn to_json_text(&self) -> String {
        let value = self.to_json();
        let mut out = String::new();
        write_json(&value, &mut out);
        out
    }
}

fn write_json_string(value: &str, out: &mut String) {
    out.push('"');
    for ch in value.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if (ch as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", ch as u32));
            }
            ch => out.push(ch),
        }
    }
    out.push('"');
}

fn write_json(value: &Json, out: &mut String) {
    match value {
        Json::Null => out.push_str("null"),
        Json::Bool(value) => out.push_str(if *value { "true" } else { "false" }),
        Json::Number(number) => {
            if number.fract() == 0.0 && number.abs() < 9_007_199_254_740_991.0 {
                out.push_str(&format!("{}", *number as i64));
            } else {
                out.push_str(&format!("{number}"));
            }
        }
        Json::String(text) => write_json_string(text, out),
        Json::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json(item, out);
            }
            out.push(']');
        }
        Json::Object(entries) => {
            out.push('{');
            for (index, (key, child)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_json_string(key, out);
                out.push(':');
                write_json(child, out);
            }
            out.push('}');
        }
    }
}

pub(crate) fn validate_bindings_json(value: &Json) -> Result<Vec<Binding>, BenchFailure> {
    let Some(items) = value.as_array() else {
        return Err(invalid_binding("bindings-not-array", "bindings must be an array"));
    };
    let mut roles = std::collections::BTreeSet::new();
    let mut ids = std::collections::BTreeSet::new();
    for item in items {
        if let Some(entries) = json_entries(item) {
            if let Some(Json::String(role)) = entry(entries, "role") {
                if !roles.insert(role.clone()) {
                    return Err(fail(
                        codes::DUPLICATE_BINDING,
                        "duplicate-binding-role",
                        format!("binding role {role} appears more than once"),
                    ));
                }
            }
            if let Some(Json::String(id)) = entry(entries, "stableDeviceId") {
                if !ids.insert(id.clone()) {
                    return Err(fail(
                        codes::DUPLICATE_BINDING,
                        "duplicate-stable-device-id",
                        format!("stableDeviceId {id} appears more than once"),
                    ));
                }
            }
        }
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        out.push(binding_from_json(item)?);
    }
    Ok(out)
}

/// 解析并校验一条 BenchRecord JSON（字段白名单、目标 profile、绑定、revision、salt）。
pub fn bench_record_from_json(value: &Json) -> Result<BenchRecord, BenchFailure> {
    if let Some(key) = duplicate_json_key(value) {
        return Err(invalid_bench(
            "duplicate-key",
            format!("bench record JSON contains duplicate object key {key}"),
        ));
    }
    let Some(entries) = json_entries(value) else {
        return Err(invalid_bench("invalid-bench", "bench record must be a plain object"));
    };
    if let Some(failure) = forbidden_secret_failure(value) {
        return Err(failure);
    }
    let allowed = [BENCH_RECORD_FIELDS, BENCH_RECORD_OPTIONAL_FIELDS].concat();
    for (key, _) in entries {
        if !allowed.contains(&key.as_str()) {
            return Err(invalid_bench(
                "unknown-bench-field",
                format!("bench record has unknown field {key}"),
            ));
        }
    }
    for field in BENCH_RECORD_FIELDS {
        if !entries.iter().any(|(key, _)| key == field) {
            return Err(invalid_bench("bench-field-required", format!("bench record is missing {field}")));
        }
    }
    let Some(project_key) = entry(entries, "projectKey").and_then(Json::as_str) else {
        return Err(fail(codes::SCOPE_REQUIRED, "project-key-required", "projectKey is required for bench records"));
    };
    if let Some(failure) = project_key_failure(project_key) {
        return Err(failure);
    }
    let Some(profile_json) = entry(entries, "profileRef") else {
        unreachable!("required field checked above");
    };
    let profile_ref = target_profile_problem(profile_json)?;
    let target_id_raw = entry(entries, "targetId").and_then(Json::as_str).ok_or_else(|| {
        fail(codes::TARGET_UNVERIFIED, "target-unverified", "bench targetId must be a confirmed string identity")
    })?;
    let target = normalize_target_id(target_id_raw)?;
    if target.profile_ref != profile_ref {
        return Err(fail(
            codes::IDENTITY_MISMATCH,
            "target-profile-mismatch",
            format!(
                "targetId profile {} does not match bench profileRef {profile_ref}",
                target.profile_ref
            ),
        ));
    }
    let bench_id = entry(entries, "benchId").and_then(Json::as_str).ok_or_else(|| {
        invalid_bench("bench-id-invalid", "benchId must match bench-<32 lowercase hex>")
    })?;
    if bench_id.len() != 6 + BENCH_ID_HEX_LENGTH
        || !bench_id.starts_with("bench-")
        || !bench_id[6..].chars().all(|ch| ch.is_ascii_digit() || ('a'..='f').contains(&ch))
    {
        return Err(invalid_bench("bench-id-invalid", "benchId must match bench-<32 lowercase hex>"));
    }
    let alias = entry(entries, "alias").and_then(Json::as_str).ok_or_else(|| {
        invalid_bench(
            "alias-invalid",
            "bench alias must be a trimmed non-empty string of at most 128 chars without control/bidi characters",
        )
    })?;
    if alias_problem(alias) {
        return Err(invalid_bench(
            "alias-invalid",
            "bench alias must be a trimmed non-empty string of at most 128 chars without control/bidi characters",
        ));
    }
    let mut resolved_salt: Option<CollisionSalt> = None;
    let mut collision_nonce = None;
    let mut salt = None;
    for field in ["collisionNonce", "salt"] {
        let Some(value) = entry(entries, field) else { continue };
        let normalized = normalize_collision_salt(value)?;
        if let Some(existing) = &resolved_salt {
            if salt_key(existing) != salt_key(&normalized) {
                return Err(invalid_bench("collision-salt-conflict", "collisionNonce and salt disagree"));
            }
        } else {
            resolved_salt = Some(normalized.clone());
        }
        if field == "collisionNonce" {
            collision_nonce = Some(normalized);
        } else {
            salt = Some(normalized);
        }
    }
    let Some(bindings_json) = entry(entries, "bindings") else {
        unreachable!("required field checked above");
    };
    let bindings = validate_bindings_json(bindings_json)?;
    let Some(revision_json) = entry(entries, "bindingRevision") else {
        unreachable!("required field checked above");
    };
    let Some(revision_number) = revision_json.as_f64() else {
        return Err(invalid_bench(
            "binding-revision-invalid",
            "bindingRevision must be a non-negative safe integer (not -0)",
        ));
    };
    if !revision_number.is_finite()
        || revision_number.fract() != 0.0
        || revision_number < 0.0
        || revision_number > 9_007_199_254_740_991.0
        || (revision_number == 0.0 && revision_number.is_sign_negative())
    {
        return Err(invalid_bench(
            "binding-revision-invalid",
            "bindingRevision must be a non-negative safe integer (not -0)",
        ));
    }
    Ok(BenchRecord {
        bench_id: bench_id.to_string(),
        project_key: project_key.to_string(),
        target_id: target.target_id,
        alias: alias.to_string(),
        profile_ref: profile_ref.to_string(),
        bindings,
        binding_revision: revision_number as u64,
        collision_nonce,
        salt,
    })
}

fn salt_key(salt: &CollisionSalt) -> String {
    match salt {
        CollisionSalt::Zero => "0".to_string(),
        CollisionSalt::Int(value) => value.to_string(),
        CollisionSalt::Hex(value) => format!("h:{value}"),
    }
}

/// 便捷入口：JSON 文本 → 校验后的 BenchRecord。
pub fn bench_record_from_json_text(json_text: &str) -> Result<BenchRecord, BenchFailure> {
    let value = parse_json_strict(json_text).map_err(|_| invalid_bench("invalid-bench", "bench record JSON is invalid"))?;
    bench_record_from_json(&value)
}

/* ─────────────────────────── 运行时状态（与持久记录隔离） ─────────────────────────── */

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Presence {
    Online,
    Offline,
    Ambiguous,
    Unverified,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChannelBadge {
    Online,
    Offline,
    Unverified,
    Occupied,
    Ambiguous,
}

impl ChannelBadge {
    pub fn label(self) -> &'static str {
        match self {
            ChannelBadge::Online => "在线",
            ChannelBadge::Offline => "离线",
            ChannelBadge::Unverified => "未验证",
            ChannelBadge::Occupied => "占用",
            ChannelBadge::Ambiguous => "歧义",
        }
    }
}

/// 单通道运行时事实（transient UI state；绝不落入 BenchRecord bindings）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChannelRuntime {
    pub role: BindingRole,
    pub online: bool,
    pub presence: Presence,
    pub verified: bool,
    pub occupied: bool,
    pub ambiguous: bool,
    /// 运行时定位（如 COM23）；展示用，永不写入绑定字段。
    pub locator: Option<String>,
}

impl ChannelRuntime {
    pub fn online(role: BindingRole, locator: &str) -> Self {
        Self {
            role,
            online: true,
            presence: Presence::Online,
            verified: true,
            occupied: false,
            ambiguous: false,
            locator: Some(locator.to_string()),
        }
    }

    pub fn badge(&self) -> ChannelBadge {
        if self.ambiguous || self.presence == Presence::Ambiguous {
            ChannelBadge::Ambiguous
        } else if self.occupied {
            ChannelBadge::Occupied
        } else if self.presence == Presence::Online && self.online && self.verified {
            ChannelBadge::Online
        } else if self.online || self.presence != Presence::Offline {
            ChannelBadge::Unverified
        } else {
            ChannelBadge::Offline
        }
    }
}

/// 单块板卡的运行时事实（bench_resolve 唯一在线/歧义判定输入）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchRuntime {
    pub bench_id: String,
    pub online: bool,
    pub ambiguous: bool,
    pub occupied: bool,
    pub verified: bool,
    /// 目标运行时实例代次（同 benchId + 同 bindingRevision 重建目标时变化；仅运行时事实，不落盘）。
    pub target_generation: u64,
    pub channels: Vec<ChannelRuntime>,
}

impl BenchRuntime {
    pub fn for_bench(bench_id: &str, channels: Vec<ChannelRuntime>) -> Self {
        Self {
            bench_id: bench_id.to_string(),
            online: true,
            ambiguous: false,
            occupied: false,
            verified: true,
            target_generation: 1,
            channels,
        }
    }

    fn channel(&self, role: BindingRole) -> Option<&ChannelRuntime> {
        self.channels.iter().find(|channel| channel.role == role)
    }

    fn is_ambiguous(&self) -> bool {
        self.ambiguous
            || self.channels.iter().any(|channel| {
                channel.ambiguous || channel.presence == Presence::Ambiguous || channel.badge() == ChannelBadge::Ambiguous
            })
    }

    fn has_unverified_channel(&self) -> bool {
        self.channels.iter().any(|channel| {
            channel.presence == Presence::Unverified
                || (!channel.online && channel.presence == Presence::Online)
                || (channel.online && (!channel.verified || channel.presence != Presence::Online))
        })
    }

    /// 唯一在线解析门槛：必须同时满足 online=true、verified=true、无歧义且在线通道均已核验。
    fn is_verified_online(&self) -> bool {
        self.online && self.verified && !self.is_ambiguous() && !self.has_unverified_channel()
    }
}

/// 发现的物理设备（运行时发现结果；`locator` 等仅用于展示）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DiscoveredDevice {
    pub stable_device_id: String,
    pub identity_source: String,
    pub role: BindingRole,
    pub label: String,
    pub online: bool,
    pub ambiguous: bool,
    /// 运行时定位（COM 口等）——仅展示，不写入绑定。
    pub locator: Option<String>,
    /// 复合探针同硬件身份组（例如同一探针序列号下的 probe/serial/logic 接口）。
    pub composite_key: Option<String>,
}

impl DiscoveredDevice {
    pub fn new(
        role: BindingRole,
        stable_device_id: &str,
        identity_source: &str,
        label: &str,
        locator: Option<&str>,
    ) -> Self {
        Self {
            role,
            stable_device_id: stable_device_id.to_string(),
            identity_source: identity_source.to_string(),
            label: label.to_string(),
            online: true,
            ambiguous: false,
            locator: locator.map(str::to_string),
            composite_key: None,
        }
    }

    pub fn composite(mut self, key: &str) -> Self {
        self.composite_key = Some(key.to_string());
        self
    }

    pub fn offline(mut self) -> Self {
        self.online = false;
        self
    }

    pub fn ambiguous(mut self) -> Self {
        self.ambiguous = true;
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DirectorySnapshot {
    /// 快照信封/契约版本（对齐 BENCH_CONTRACT_VERSION / BENCH_STATE_VERSION）。
    pub schema_version: u32,
    pub state_version: u32,
    pub project_key: String,
    pub project_label: String,
    pub benches: Vec<BenchRecord>,
    pub runtime: Vec<BenchRuntime>,
    pub discovered: Vec<DiscoveredDevice>,
}

impl DirectorySnapshot {
    pub fn new(project_key: &str, project_label: &str) -> Self {
        Self {
            schema_version: BENCH_CONTRACT_VERSION,
            state_version: BENCH_STATE_VERSION,
            project_key: project_key.to_string(),
            project_label: project_label.to_string(),
            benches: Vec::new(),
            runtime: Vec::new(),
            discovered: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchUnavailable {
    pub code: &'static str,
    pub message: String,
}

fn default_unavailable() -> BenchUnavailable {
    BenchUnavailable {
        code: codes::PROVIDER_UNAVAILABLE,
        message: "bench_list / bench_resolve / bench_bind 尚未在 Host 实现；未注入 Bench 数据源，明窗不显示模拟板卡数据。".to_string(),
    }
}

/// 显式可注入的数据源接口（生产当前无实现；测试用 FakeBenchProvider）。
pub trait BenchProvider {
    fn load(&mut self, project_key: &str) -> Result<DirectorySnapshot, BenchUnavailable>;
}

/// 唯一在线解析结论（HNQ 冻结：bench_resolve 可省略 benchId 解析当前项目唯一在线板卡；
/// >=2 在线或歧义必须返回结构化歧义错误，绝不盲选）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolveOutcome {
    Unavailable {
        code: &'static str,
        message: String,
    },
    UniqueOnline {
        bench_id: String,
        alias: String,
    },
    NoOnlineBench,
    Ambiguous {
        code: &'static str,
        reason: &'static str,
        candidates: Vec<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AmbiguityReport {
    pub code: &'static str,
    pub reason: &'static str,
    pub summary: String,
    pub labels: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompositeOffer {
    pub probe_stable_device_id: String,
    pub composite_key: String,
    pub candidate_roles: Vec<BindingRole>,
    pub hint: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompositeMountOutcome {
    pub mounted: Vec<(BindingRole, String)>,
}

/* ─────────────────────────── BenchUi 状态机 ─────────────────────────── */

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchDraft {
    pub bench_id: String,
    pub bindings: Vec<Binding>,
    pub dirty: bool,
    /// Host 原子 CAS 基线：草稿基于该记录的 bindingRevision 创建。
    pub base_binding_revision: u64,
    /// Host 原子 CAS 基线：草稿起点时的目标逻辑身份（targetId）。
    pub base_target_id: String,
    /// Host 原子 CAS 基线：草稿起点时的目标 profile（profileRef）。
    pub base_profile_ref: String,
    /// Host 原子 CAS 基线：草稿起点时的目标运行时实例代次（无 runtime 时为 None）。
    pub base_target_generation: Option<u64>,
    /// 草稿创建时所基于的快照代次（每次成功 load/refresh 递增）。
    pub snapshot_generation: u64,
}

impl BenchDraft {
    fn new(
        bench_id: &str,
        base_binding_revision: u64,
        base_target_id: &str,
        base_profile_ref: &str,
        base_target_generation: Option<u64>,
        snapshot_generation: u64,
    ) -> Self {
        Self {
            bench_id: bench_id.to_string(),
            bindings: Vec::new(),
            dirty: false,
            base_binding_revision,
            base_target_id: base_target_id.to_string(),
            base_profile_ref: base_profile_ref.to_string(),
            base_target_generation,
            snapshot_generation,
        }
    }

    pub fn base_binding_revision(&self) -> u64 {
        self.base_binding_revision
    }

    pub fn base_target_id(&self) -> &str {
        &self.base_target_id
    }

    pub fn base_profile_ref(&self) -> &str {
        &self.base_profile_ref
    }

    pub fn base_target_generation(&self) -> Option<u64> {
        self.base_target_generation
    }

    pub fn snapshot_generation(&self) -> u64 {
        self.snapshot_generation
    }

    fn cas_conflict(&self, bench: &BenchRecord, target_generation: Option<u64>) -> Option<BenchFailure> {
        if bench.binding_revision != self.base_binding_revision {
            return Some(fail(
                codes::REVISION_CONFLICT,
                "draft-revision-conflict",
                format!(
                    "板卡 {} 的 bindingRevision 已从 {} 变为 {}；基于旧 revision 的本地草稿已失效",
                    bench.alias, self.base_binding_revision, bench.binding_revision
                ),
            ));
        }
        if bench.target_id != self.base_target_id || bench.profile_ref != self.base_profile_ref {
            return Some(fail(
                codes::IDENTITY_MISMATCH,
                "draft-target-identity-conflict",
                format!(
                    "板卡 {} 的目标身份已从 {}（{}）变为 {}（{}）；旧草稿已失效",
                    bench.alias,
                    self.base_target_id,
                    self.base_profile_ref,
                    bench.target_id,
                    bench.profile_ref
                ),
            ));
        }
        if target_generation != self.base_target_generation {
            return Some(fail(
                codes::REVISION_CONFLICT,
                "draft-target-generation-conflict",
                format!(
                    "板卡 {} 的目标实例代次已从 {:?} 变为 {:?}（同 revision 目标重建）；旧草稿已失效",
                    bench.alias, self.base_target_generation, target_generation
                ),
            ));
        }
        None
    }

    fn binding(&self, role: BindingRole) -> Option<&Binding> {
        self.bindings.iter().find(|binding| binding.role == role)
    }

    fn set(&mut self, binding: Binding) {
        self.bindings.retain(|existing| existing.role != binding.role);
        self.bindings.push(binding);
        self.dirty = true;
    }
}

/// 未来写入接口的原子 CAS 请求：expectedBindingRevision、expectedTargetId、expectedProfileRef
/// 与 expectedTargetGeneration 必须等于草稿基线且与当前快照一致；
/// Host 侧按该基线执行 compare-and-swap，过期或同 revision 目标重建即返回冲突。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BenchWriteRequest {
    pub bench_id: String,
    pub project_key: String,
    pub expected_binding_revision: u64,
    pub expected_target_id: String,
    pub expected_profile_ref: String,
    pub expected_target_generation: Option<u64>,
    pub snapshot_generation: u64,
    pub bindings: Vec<Binding>,
}

impl BenchWriteRequest {
    /// 校验写入请求的完整 CAS 基线（benchId/projectKey/bindingRevision/targetId/profileRef/targetGeneration）。
    pub fn validate_cas(
        &self,
        bench: &BenchRecord,
        target_generation: Option<u64>,
    ) -> Result<(), BenchFailure> {
        if bench.project_key != self.project_key {
            return Err(fail(
                codes::SCOPE_REQUIRED,
                "write-project-mismatch",
                format!(
                    "写入请求 projectKey {} 与板卡 {} 的 projectKey {} 不一致",
                    self.project_key, bench.bench_id, bench.project_key
                ),
            ));
        }
        if bench.bench_id != self.bench_id {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "write-bench-id-mismatch",
                format!(
                    "写入请求 benchId {} 与目标板卡 {} 不一致",
                    self.bench_id, bench.bench_id
                ),
            ));
        }
        if bench.binding_revision != self.expected_binding_revision {
            return Err(fail(
                codes::REVISION_CONFLICT,
                "draft-revision-conflict",
                format!(
                    "板卡 {} 的 bindingRevision 已从 {} 变为 {}；写入请求已过期",
                    bench.alias, self.expected_binding_revision, bench.binding_revision
                ),
            ));
        }
        if bench.target_id != self.expected_target_id || bench.profile_ref != self.expected_profile_ref {
            return Err(fail(
                codes::IDENTITY_MISMATCH,
                "draft-target-identity-conflict",
                format!(
                    "板卡 {} 的目标身份已从 {}（{}）变为 {}（{}）；写入请求已失效",
                    bench.alias,
                    self.expected_target_id,
                    self.expected_profile_ref,
                    bench.target_id,
                    bench.profile_ref
                ),
            ));
        }
        if target_generation != self.expected_target_generation {
            return Err(fail(
                codes::REVISION_CONFLICT,
                "draft-target-generation-conflict",
                format!(
                    "板卡 {} 的目标实例代次已从 {:?} 变为 {:?}（同 revision 目标重建）；写入请求已失效",
                    bench.alias, self.expected_target_generation, target_generation
                ),
            ));
        }
        Ok(())
    }
}

/// 设备所有权索引项（跨所有持久记录与本地草稿）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DeviceOwner {
    pub bench_id: String,
    pub role: BindingRole,
    pub source: &'static str,
}

struct SnapshotInvalid {
    reason: &'static str,
    message: String,
}

impl SnapshotInvalid {
    fn unavailable(&self) -> BenchUnavailable {
        BenchUnavailable {
            code: codes::PROVIDER_SNAPSHOT_INVALID,
            message: format!("目标板卡快照无效（{}）：{}", self.reason, self.message),
        }
    }

    fn failure(&self) -> BenchFailure {
        fail(codes::PROVIDER_SNAPSHOT_INVALID, self.reason, self.message.clone())
    }
}

/// provider 快照严格验证（with_provider / refresh 共用入口）：
/// 信封/契约版本、根 projectKey 与每条记录的 projectKey 必须等于当前项目、每条记录必须通过
/// BenchRecord::validated()、benchId/targetId/设备所有权/runtime 条目唯一、runtime 引用完整性。
/// 任何一项失败都 fail-closed，绝不静默取首项或继续返回 UniqueOnline。
fn validate_snapshot(project_key: &str, mut snapshot: DirectorySnapshot) -> Result<DirectorySnapshot, SnapshotInvalid> {
    let invalid = |reason: &'static str, message: String| SnapshotInvalid { reason, message };
    if snapshot.schema_version != BENCH_CONTRACT_VERSION {
        return Err(invalid(
            "schema-version",
            format!(
                "schemaVersion={} 与契约版本 {} 不一致",
                snapshot.schema_version, BENCH_CONTRACT_VERSION
            ),
        ));
    }
    if snapshot.state_version != BENCH_STATE_VERSION {
        return Err(invalid(
            "state-version",
            format!(
                "stateVersion={} 与契约状态版本 {} 不一致",
                snapshot.state_version, BENCH_STATE_VERSION
            ),
        ));
    }
    if let Some(failure) = project_key_failure(&snapshot.project_key) {
        return Err(invalid(failure.reason, format!("快照 projectKey 非法：{}", failure.message)));
    }
    if snapshot.project_key != project_key {
        return Err(invalid(
            "foreign-project",
            format!(
                "快照 projectKey {} 与当前活动项目 {} 不一致",
                snapshot.project_key, project_key
            ),
        ));
    }
    let mut bench_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut target_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut device_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut validated_benches = Vec::with_capacity(snapshot.benches.len());
    for bench in snapshot.benches.drain(..) {
        if bench.project_key != project_key {
            return Err(invalid(
                "foreign-project-record",
                format!(
                    "bench {} 的 projectKey {} 与当前活动项目 {} 不一致",
                    bench.bench_id, bench.project_key, project_key
                ),
            ));
        }
        let validated = bench.validated().map_err(|failure| {
            invalid(
                "invalid-bench-record",
                format!(
                    "bench {} 校验失败：{}（{}）",
                    bench.bench_id, failure.code, failure.reason
                ),
            )
        })?;
        if !bench_ids.insert(validated.bench_id.clone()) {
            return Err(invalid(
                "duplicate-bench-id",
                format!("快照包含重复 benchId {}", validated.bench_id),
            ));
        }
        if !target_ids.insert(validated.target_id.clone()) {
            return Err(invalid(
                "duplicate-target-id",
                format!("快照包含重复 targetId {}", validated.target_id),
            ));
        }
        for binding in &validated.bindings {
            if !device_ids.insert(binding.stable_device_id.clone()) {
                return Err(invalid(
                    "duplicate-device-owner",
                    format!("快照中 stableDeviceId {} 被多个 bench/role 绑定", binding.stable_device_id),
                ));
            }
        }
        validated_benches.push(validated);
    }
    let mut runtime_bench_ids: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    let mut validated_runtime = Vec::with_capacity(snapshot.runtime.len());
    for runtime in snapshot.runtime.drain(..) {
        if !bench_ids.contains(&runtime.bench_id) {
            return Err(invalid(
                "runtime-unknown-bench",
                format!("runtime 引用了不存在的 benchId {}", runtime.bench_id),
            ));
        }
        if !runtime_bench_ids.insert(runtime.bench_id.clone()) {
            return Err(invalid(
                "duplicate-runtime",
                format!("快照包含重复 runtime 条目 benchId {}", runtime.bench_id),
            ));
        }
        let mut roles = std::collections::BTreeSet::new();
        for channel in &runtime.channels {
            if !roles.insert(channel.role) {
                return Err(invalid(
                    "duplicate-runtime-channel",
                    format!(
                        "runtime {} 包含重复通道 {}",
                        runtime.bench_id,
                        channel.role.as_str()
                    ),
                ));
            }
        }
        validated_runtime.push(runtime);
    }
    snapshot.benches = validated_benches;
    snapshot.runtime = validated_runtime;
    Ok(snapshot)
}

pub struct BenchUi {
    provider: Option<Box<dyn BenchProvider>>,
    project_key: String,
    snapshot: Option<DirectorySnapshot>,
    snapshot_generation: u64,
    unavailable: Option<BenchUnavailable>,
    selected_bench_id: Option<String>,
    selected_channel: BindingRole,
    selected_slot: Option<BindingRole>,
    drafts: std::collections::BTreeMap<String, BenchDraft>,
    note: Option<String>,
    last_error: Option<BenchFailure>,
    /// item 346 P7：真实 Host `bench_list` 只读实时快照（不含持久 bindings 原文）。
    live_inventory: Option<crate::bench_live::LiveBenchInventory>,
    live_slots: std::collections::BTreeMap<BindingRole, String>,
    identified: Option<(String, String, String)>,
    live_unavailable: Option<crate::bench_live::LiveBenchUnavailable>,
    active_project_key: String,
    live_request_seq: u64,
    pending_list_request_id: Option<u64>,
    pending_resolve_request_id: Option<u64>,
    pending_write_request_id: Option<u64>,
    pending_live_project_key: Option<String>,
}

impl BenchUi {
    /// 生产默认路径：没有 provider，显式不可用，绝不回退到模拟数据。
    pub fn unavailable() -> Self {
        Self {
            provider: None,
            project_key: String::new(),
            snapshot: None,
            snapshot_generation: 0,
            unavailable: Some(default_unavailable()),
            selected_bench_id: None,
            selected_channel: BindingRole::Serial,
            selected_slot: Some(BindingRole::Serial),
            drafts: std::collections::BTreeMap::new(),
            note: None,
            last_error: None,
            live_inventory: None,
            live_slots: Default::default(),
            identified: None,
            live_unavailable: None,
            active_project_key: String::new(),
            live_request_seq: 0,
            pending_list_request_id: None,
            pending_resolve_request_id: None,
            pending_write_request_id: None,
            pending_live_project_key: None,
        }
    }

    /// 显式注入 provider（测试夹具或未来真实数据源接入点）；加载/快照验证失败按不可用展示。
    pub fn with_provider(project_key: &str, mut provider: Box<dyn BenchProvider>) -> Self {
        match provider.load(project_key) {
            Ok(snapshot) => match validate_snapshot(project_key, snapshot) {
                Ok(snapshot) => Self::from_snapshot(project_key, Some(provider), snapshot),
                Err(invalid) => Self {
                    provider: Some(provider),
                    project_key: project_key.to_string(),
                    snapshot: None,
                    snapshot_generation: 0,
                    unavailable: Some(invalid.unavailable()),
                    selected_bench_id: None,
                    selected_channel: BindingRole::Serial,
                    selected_slot: Some(BindingRole::Serial),
                    drafts: std::collections::BTreeMap::new(),
                    note: None,
                    last_error: Some(invalid.failure()),
                    live_inventory: None,
                    live_slots: Default::default(),
                    identified: None,
                    live_unavailable: None,
                    active_project_key: project_key.to_string(),
                    live_request_seq: 0,
                    pending_list_request_id: None,
                    pending_resolve_request_id: None,
                    pending_write_request_id: None,
                    pending_live_project_key: None,
                },
            },
            Err(unavailable) => Self {
                // 加载失败仍保留 provider：后续 refresh 可重试，但当前显式不可用。
                provider: Some(provider),
                project_key: project_key.to_string(),
                snapshot: None,
                snapshot_generation: 0,
                unavailable: Some(unavailable),
                selected_bench_id: None,
                selected_channel: BindingRole::Serial,
                selected_slot: Some(BindingRole::Serial),
                drafts: std::collections::BTreeMap::new(),
                note: None,
                last_error: None,
                live_inventory: None,
                live_slots: Default::default(),
                identified: None,
                live_unavailable: None,
                active_project_key: project_key.to_string(),
                live_request_seq: 0,
                pending_list_request_id: None,
                pending_resolve_request_id: None,
                pending_write_request_id: None,
                pending_live_project_key: None,
            },
        }
    }

    fn from_snapshot(project_key: &str, provider: Option<Box<dyn BenchProvider>>, snapshot: DirectorySnapshot) -> Self {
        let selected_bench_id = snapshot.benches.first().map(|bench| bench.bench_id.clone());
        Self {
            provider,
            project_key: project_key.to_string(),
            snapshot: Some(snapshot),
            snapshot_generation: 1,
            unavailable: None,
            selected_bench_id,
            selected_channel: BindingRole::Serial,
            selected_slot: Some(BindingRole::Serial),
            drafts: std::collections::BTreeMap::new(),
            note: None,
            last_error: None,
            live_inventory: None,
            live_slots: Default::default(),
            identified: None,
            live_unavailable: None,
            active_project_key: project_key.to_string(),
            live_request_seq: 0,
            pending_list_request_id: None,
            pending_resolve_request_id: None,
            pending_write_request_id: None,
            pending_live_project_key: None,
        }
    }

    /// 切换当前项目：清空旧项目实时盘点并失效所有在途 `request_id`，防止跨项目响应污染。
    pub fn set_active_project(&mut self, project_key: &str) {
        if self.active_project_key == project_key {
            return;
        }
        self.live_slots.clear();
        self.identified = None;
        self.active_project_key = project_key.to_string();
        self.project_key = project_key.to_string();
        self.live_inventory = None;
        self.live_unavailable = None;
        self.pending_list_request_id = None;
        self.pending_resolve_request_id = None;
        self.pending_write_request_id = None;
        self.pending_live_project_key = None;
        self.live_request_seq = self.live_request_seq.saturating_add(1);
        if self.snapshot.is_none() {
            self.selected_bench_id = None;
        }
    }

    pub fn active_project_key(&self) -> &str {
        &self.active_project_key
    }

    pub fn has_live_inventory(&self) -> bool {
        self.live_inventory.is_some()
    }

    fn next_live_seq(&mut self, project_key: &str) -> u64 {
        self.set_active_project(project_key);
        self.live_request_seq = self.live_request_seq.saturating_add(1);
        self.pending_live_project_key = Some(project_key.to_string());
        self.live_request_seq
    }

    pub fn next_live_list_request(&mut self, project_key: &str) -> u64 {
        let id = self.next_live_seq(project_key);
        self.pending_list_request_id = Some(id);
        id
    }

    pub fn next_live_resolve_request(&mut self, project_key: &str) -> u64 {
        let id = self.next_live_seq(project_key);
        self.pending_resolve_request_id = Some(id);
        id
    }

    pub fn next_live_write_request(&mut self, project_key: &str) -> u64 {
        let id = self.next_live_seq(project_key);
        self.pending_write_request_id = Some(id);
        id
    }

    /// 消费真实 Host 异步 `bench_list` / `bench_resolve` / `bench_bind` / `bench_unbind` 事件。
    /// 返回 `true` 表示事件通过项目隔离与 `request_id` 校验并已应用，`false` 表示已丢弃。
    pub fn apply_live_event(&mut self, ev: crate::bench_live::LiveBenchEvent) -> bool {
        use crate::bench_live::LiveBenchResult;
        if self.active_project_key.is_empty() || ev.project_key != self.active_project_key {
            return false;
        }
        let matches_pending = match &ev.result {
            LiveBenchResult::Listed(_) => {
                if self.pending_list_request_id == Some(ev.request_id) {
                    self.pending_list_request_id = None;
                    true
                } else {
                    false
                }
            }
            LiveBenchResult::Resolved(_) => {
                if self.pending_resolve_request_id == Some(ev.request_id) {
                    self.pending_resolve_request_id = None;
                    true
                } else {
                    false
                }
            }
            LiveBenchResult::Identified(_)
            | LiveBenchResult::Bound(_)
            | LiveBenchResult::Unbound(_) => {
                if self.pending_write_request_id == Some(ev.request_id) {
                    self.pending_write_request_id = None;
                    true
                } else {
                    false
                }
            }
        };
        if !matches_pending {
            return false;
        }
        if matches!(&ev.result, LiveBenchResult::Bound(Ok(_)) | LiveBenchResult::Unbound(Ok(_))) {
            self.live_inventory = None;
            self.pending_list_request_id = Some(self.pending_list_request_id.unwrap_or(0).max(ev.request_id));
        }
        match ev.result {
            LiveBenchResult::Listed(Ok(inventory)) => {
                if inventory.project_key != self.active_project_key {
                    return false;
                }
                let keep = self
                    .selected_bench_id
                    .as_deref()
                    .is_some_and(|id| inventory.benches.iter().any(|b| b.bench_id == id));
                if !keep {
                    self.selected_bench_id = inventory.benches.first().map(|b| b.bench_id.clone());
                }
                self.unavailable = None;
                self.live_unavailable = None;
                self.live_slots.clear();
                self.identified = None;
                self.live_inventory = Some(inventory);
                self.note = None;
                true
            }
            LiveBenchResult::Listed(Err(err)) => {
                self.live_inventory = None;
                self.live_unavailable = Some(err.clone());
                self.unavailable = Some(BenchUnavailable {
                    code: codes::PROVIDER_UNAVAILABLE,
                    message: format!("{}（{} / {}）", err.message, err.code, err.reason),
                });
                true
            }
            LiveBenchResult::Resolved(Ok(res)) => {
                self.selected_bench_id = Some(res.bench_id.clone());
                self.note = Some(format!(
                    "已解析 {}（rev {} · {} · {}）",
                    res.bench_id, res.binding_revision, res.role, res.device_ref
                ));
                true
            }
            LiveBenchResult::Resolved(Err(err)) => {
                self.note = Some(format!("解析失败（{}）：{}", err.code, err.message));
                true
            }
            LiveBenchResult::Identified(Err(err))
            | LiveBenchResult::Bound(Err(err))
            | LiveBenchResult::Unbound(Err(err)) => {
                self.live_unavailable = Some(err.clone());
                self.note = Some(format!(
                    "后端操作不可用（{}）：{}",
                    err.code, err.message
                ));
                true
            }
            LiveBenchResult::Identified(Ok(value)) => {
                if value.get("verified").and_then(Json::as_bool) != Some(true) { return false; }
                let (Some(target), Some(profile), Some(probe)) = (
                    value.get("targetId").and_then(Json::as_str),
                    value.get("profileRef").and_then(Json::as_str),
                    self.live_slots.get(&BindingRole::Probe),
                ) else { return false };
                self.identified = Some((probe.clone(), target.into(), profile.into()));
                true
            }
            LiveBenchResult::Bound(Ok(_))
            | LiveBenchResult::Unbound(Ok(_)) => {
                self.live_unavailable = None;
                self.note = Some("Host 操作已提交，请刷新实时盘点以核实最新状态".to_string());
                true
            }
        }
    }

    pub fn live_inventory(&self) -> Option<&crate::bench_live::LiveBenchInventory> {
        self.live_inventory.as_ref()
    }

    pub fn live_unavailable(&self) -> Option<&crate::bench_live::LiveBenchUnavailable> {
        self.live_unavailable.as_ref()
    }

    fn apply_snapshot(&mut self, snapshot: DirectorySnapshot) {
        self.snapshot_generation = self.snapshot_generation.wrapping_add(1);
        let keep = self
            .selected_bench_id
            .as_deref()
            .is_some_and(|id| snapshot.benches.iter().any(|bench| bench.bench_id == id));
        if !keep {
            self.selected_bench_id = snapshot.benches.first().map(|bench| bench.bench_id.clone());
        }
        let mut stale: Vec<String> = Vec::new();
        let mut conflict: Option<BenchFailure> = None;
        for (bench_id, draft) in &self.drafts {
            match snapshot.benches.iter().find(|bench| bench.bench_id == *bench_id) {
                None => {
                    stale.push(bench_id.clone());
                    let failure = fail(
                        codes::REVISION_CONFLICT,
                        "draft-bench-removed",
                        format!("板卡 {bench_id} 已从目录移除；基于旧记录的本地草稿已失效"),
                    );
                    if conflict.is_none() || self.selected_bench_id.as_deref() == Some(bench_id.as_str()) {
                        conflict = Some(failure);
                    }
                }
                Some(bench) => {
                    let target_generation = snapshot
                        .runtime
                        .iter()
                        .find(|runtime| runtime.bench_id == bench.bench_id)
                        .map(|runtime| runtime.target_generation);
                    if let Some(failure) = draft.cas_conflict(bench, target_generation) {
                        stale.push(bench_id.clone());
                        if conflict.is_none() || self.selected_bench_id.as_deref() == Some(bench_id.as_str()) {
                            conflict = Some(failure);
                        }
                    }
                }
            }
        }
        for bench_id in stale {
            self.drafts.remove(&bench_id);
        }
        if let Some(failure) = conflict {
            self.last_error = Some(failure.clone());
            self.note = Some(format!(
                "本地草稿 CAS 基线冲突（{}）：{}（重新编辑后按最新基线提交流程）",
                failure.reason, failure.message
            ));
        }
        self.snapshot = Some(snapshot);
        self.unavailable = None;
    }

    pub fn refresh(&mut self) {
        let Some(provider) = self.provider.as_mut() else {
            return;
        };
        let project_key = self.project_key.clone();
        match provider.load(&project_key) {
            Ok(snapshot) => match validate_snapshot(&project_key, snapshot) {
                Ok(snapshot) => self.apply_snapshot(snapshot),
                Err(invalid) => {
                    self.snapshot = None;
                    self.unavailable = Some(invalid.unavailable());
                    self.last_error = Some(invalid.failure());
                    self.drafts.clear();
                }
            },
            Err(unavailable) => {
                self.snapshot = None;
                self.unavailable = Some(unavailable);
                self.drafts.clear();
            }
        }
    }

    pub fn directory(&self) -> Option<&DirectorySnapshot> {
        self.snapshot.as_ref()
    }

    pub fn has_directory(&self) -> bool {
        self.snapshot.is_some()
    }

    pub fn is_unavailable(&self) -> bool {
        self.unavailable.is_some()
    }

    pub fn unavailable_reason(&self) -> Option<&BenchUnavailable> {
        self.unavailable.as_ref()
    }

    pub fn selected_bench(&self) -> Option<&BenchRecord> {
        let snapshot = self.snapshot.as_ref()?;
        let id = self.selected_bench_id.as_deref()?;
        snapshot.benches.iter().find(|bench| bench.bench_id == id)
    }

    pub fn selected_bench_id(&self) -> Option<&str> {
        self.selected_bench_id.as_deref()
    }

    pub fn selected_channel(&self) -> BindingRole {
        self.selected_channel
    }

    pub fn selected_slot(&self) -> Option<BindingRole> {
        self.selected_slot
    }

    pub fn note(&self) -> Option<&str> {
        self.note.as_deref()
    }

    pub fn last_error(&self) -> Option<&BenchFailure> {
        self.last_error.as_ref()
    }

    pub fn draft(&self) -> Option<&BenchDraft> {
        let bench_id = self.selected_bench_id.as_deref()?;
        self.drafts.get(bench_id)
    }

    pub fn draft_for(&self, bench_id: &str) -> Option<&BenchDraft> {
        self.drafts.get(bench_id)
    }

    pub fn snapshot_generation(&self) -> u64 {
        self.snapshot_generation
    }

    /// 草稿数量（按 bench 保留；切换板卡不丢弃）。
    pub fn draft_count(&self) -> usize {
        self.drafts.len()
    }

    /// 未来 Host 写入接口的原子 CAS 请求（携带草稿基线、expectedBindingRevision、
    /// expectedTargetId/expectedProfileRef 与 expectedTargetGeneration）。
    /// 若当前快照缺少目标板卡或草稿基线与当前目标 revision/身份/代次不一致，fail-closed 返回 None。
    pub fn pending_write_request(&self) -> Option<BenchWriteRequest> {
        let bench = self.selected_bench()?;
        let draft = self.draft()?;
        let target_generation = self.runtime_for(&bench.bench_id).map(|runtime| runtime.target_generation);
        if draft.cas_conflict(bench, target_generation).is_some() {
            return None;
        }
        Some(BenchWriteRequest {
            bench_id: draft.bench_id.clone(),
            project_key: self.project_key.clone(),
            expected_binding_revision: draft.base_binding_revision,
            expected_target_id: draft.base_target_id.clone(),
            expected_profile_ref: draft.base_profile_ref.clone(),
            expected_target_generation: draft.base_target_generation,
            snapshot_generation: draft.snapshot_generation,
            bindings: draft.bindings.clone(),
        })
    }

    /// 带状态更新的 CAS 写入请求校验：基线变化时立即失效旧草稿并记录冲突错误。
    pub fn validate_pending_write_request(&mut self) -> Result<Option<BenchWriteRequest>, BenchFailure> {
        let Some(bench_id) = self.selected_bench_id.clone() else {
            return Ok(None);
        };
        let Some(draft) = self.drafts.get(&bench_id).cloned() else {
            return Ok(None);
        };
        let Some((bench, target_generation)) = self.snapshot.as_ref().and_then(|snapshot| {
            let bench = snapshot.benches.iter().find(|bench| bench.bench_id == bench_id)?;
            let target_generation = snapshot
                .runtime
                .iter()
                .find(|runtime| runtime.bench_id == bench_id)
                .map(|runtime| runtime.target_generation);
            Some((bench.clone(), target_generation))
        }) else {
            self.drafts.remove(&bench_id);
            let failure = fail(
                codes::REVISION_CONFLICT,
                "draft-bench-removed",
                format!("板卡 {bench_id} 已从目录移除；本地草稿已失效"),
            );
            self.last_error = Some(failure.clone());
            self.note = Some(format!("本地草稿已失效：{}", failure.message));
            return Err(failure);
        };
        if let Some(conflict) = draft.cas_conflict(&bench, target_generation) {
            self.drafts.remove(&bench_id);
            self.last_error = Some(conflict.clone());
            self.note = Some(format!(
                "本地草稿 CAS 基线冲突（{}）：{}",
                conflict.reason, conflict.message
            ));
            return Err(conflict);
        }
        Ok(Some(BenchWriteRequest {
            bench_id: draft.bench_id,
            project_key: self.project_key.clone(),
            expected_binding_revision: draft.base_binding_revision,
            expected_target_id: draft.base_target_id,
            expected_profile_ref: draft.base_profile_ref,
            expected_target_generation: draft.base_target_generation,
            snapshot_generation: draft.snapshot_generation,
            bindings: draft.bindings,
        }))
    }

    pub(crate) fn report_failure(&mut self, failure: BenchFailure) {
        self.last_error = Some(failure);
    }

    pub fn select_bench(&mut self, bench_id: &str) {
        let exists = self
            .snapshot
            .as_ref()
            .is_some_and(|snapshot| snapshot.benches.iter().any(|bench| bench.bench_id == bench_id));
        if !exists {
            return;
        }
        if self.selected_bench_id.as_deref() != Some(bench_id) {
            self.selected_bench_id = Some(bench_id.to_string());
            // 每块板卡的本地草稿独立保留；切换板卡不清空草稿。
            self.note = None;
            self.last_error = None;
        }
    }

    pub fn select_channel(&mut self, role: BindingRole) {
        if role != BindingRole::Ssh {
            self.selected_channel = role;
        }
    }

    pub fn select_slot(&mut self, role: BindingRole) {
        self.selected_slot = Some(role);
    }

    fn runtime_for(&self, bench_id: &str) -> Option<&BenchRuntime> {
        self.snapshot
            .as_ref()?
            .runtime
            .iter()
            .find(|runtime| runtime.bench_id == bench_id)
    }

    pub fn channel_runtime(&self, bench_id: &str, role: BindingRole) -> Option<&ChannelRuntime> {
        self.runtime_for(bench_id)?.channel(role)
    }

    /// 有效绑定：草稿覆盖持久记录（草稿只在本机 UI 状态，不写入 Host）。
    pub fn effective_binding(&self, role: BindingRole) -> Option<&Binding> {
        if let Some(draft) = self.draft() {
            if let Some(binding) = draft.binding(role) {
                return Some(binding);
            }
        }
        self.persisted_binding(role)
    }

    pub fn persisted_binding(&self, role: BindingRole) -> Option<&Binding> {
        if let Some(live) = &self.live_inventory {
            let id = self.selected_bench_id.as_deref()?;
            return live.benches.iter().find(|b| b.bench_id == id)?
                .bindings.iter().find(|binding| binding.role == role);
        }
        self.selected_bench()?.binding(role)
    }

    pub fn binding_is_draft(&self, role: BindingRole) -> bool {
        self.draft().is_some_and(|draft| draft.binding(role).is_some())
    }

    /// 设备所有权索引：跨所有持久记录与全部本地草稿（按稳定设备 ID）。
    pub fn device_owner(&self, stable_id: &str) -> Option<DeviceOwner> {
        if let Some(snapshot) = self.snapshot.as_ref() {
            for bench in &snapshot.benches {
                for binding in &bench.bindings {
                    if binding.stable_device_id == stable_id {
                        return Some(DeviceOwner {
                            bench_id: bench.bench_id.clone(),
                            role: binding.role,
                            source: "persisted",
                        });
                    }
                }
            }
        }
        for (bench_id, draft) in &self.drafts {
            for binding in &draft.bindings {
                if binding.stable_device_id == stable_id {
                    return Some(DeviceOwner {
                        bench_id: bench_id.clone(),
                        role: binding.role,
                        source: "draft",
                    });
                }
            }
        }
        None
    }

    fn ownership_conflict_for(&self, bench_id: &str, role: BindingRole, stable_id: &str) -> Option<DeviceOwner> {
        let owner = self.device_owner(stable_id)?;
        if owner.bench_id == bench_id && owner.role == role {
            None
        } else {
            Some(owner)
        }
    }

    /// 候选设备是否可用于指定板卡槽位（未被其他记录/草稿占用）。
    pub fn device_available_for_slot(&self, bench_id: &str, role: BindingRole, stable_id: &str) -> bool {
        self.ownership_conflict_for(bench_id, role, stable_id).is_none()
    }

    fn ownership_failure(&self, bench_id: &str, role: BindingRole, stable_id: &str) -> Option<BenchFailure> {
        let owner = self.ownership_conflict_for(bench_id, role, stable_id)?;
        Some(fail(
            codes::DEVICE_ALREADY_BOUND,
            "device-already-bound",
            format!(
                "stableDeviceId {} 已由 {} 绑定到 {} 的 {} 槽位；受控接管需在 Host 侧显式解绑/重新分配，只读原型不静默抢占",
                stable_id,
                owner.source,
                owner.bench_id,
                owner.role.as_str()
            ),
        ))
    }

    fn draft_entry_for(&mut self, bench_id: &str) -> Result<&mut BenchDraft, BenchFailure> {
        let Some((bench, target_generation)) = self.snapshot.as_ref().and_then(|snapshot| {
            let bench = snapshot.benches.iter().find(|bench| bench.bench_id == bench_id)?;
            let target_generation = snapshot
                .runtime
                .iter()
                .find(|runtime| runtime.bench_id == bench_id)
                .map(|runtime| runtime.target_generation);
            Some((bench.clone(), target_generation))
        }) else {
            return Err(fail(codes::PROVIDER_UNAVAILABLE, "provider-unavailable", "没有可用的目标板卡数据源"));
        };
        if let Some(conflict) = self
            .drafts
            .get(bench_id)
            .and_then(|draft| draft.cas_conflict(&bench, target_generation))
        {
            return Err(conflict);
        }
        if !self.drafts.contains_key(bench_id) {
            self.drafts.insert(
                bench_id.to_string(),
                BenchDraft::new(
                    bench_id,
                    bench.binding_revision,
                    &bench.target_id,
                    &bench.profile_ref,
                    target_generation,
                    self.snapshot_generation,
                ),
            );
        }
        Ok(self.drafts.get_mut(bench_id).expect("draft inserted"))
    }

    pub fn channel_badge(&self, bench_id: &str, role: BindingRole) -> ChannelBadge {
        let Some(bench) = self
            .snapshot
            .as_ref()
            .and_then(|snapshot| snapshot.benches.iter().find(|bench| bench.bench_id == bench_id))
        else {
            return ChannelBadge::Offline;
        };
        if bench.binding(role).is_none() {
            return ChannelBadge::Offline;
        }
        let Some(runtime) = self.channel_runtime(bench_id, role) else {
            return ChannelBadge::Offline;
        };
        runtime.badge()
    }

    /// 草稿绑定一个槽位（来自发现设备；只更新本地草稿）。
    /// 所有失败路径都写入 last_error 且不修改草稿/当前选择。
    pub fn set_slot_from_device(&mut self, role: BindingRole, device: &DiscoveredDevice) -> Result<(), BenchFailure> {
        match self.try_set_slot_from_device(role, device) {
            Ok(()) => {
                self.last_error = None;
                Ok(())
            }
            Err(failure) => {
                self.last_error = Some(failure.clone());
                Err(failure)
            }
        }
    }

    fn try_set_slot_from_device(&mut self, role: BindingRole, device: &DiscoveredDevice) -> Result<(), BenchFailure> {
        let Some(bench_id) = self.selected_bench_id.clone() else {
            return Err(fail(codes::PROVIDER_UNAVAILABLE, "provider-unavailable", "没有可用的目标板卡数据源"));
        };
        if self.selected_bench().is_none() {
            return Err(fail(codes::PROVIDER_UNAVAILABLE, "provider-unavailable", "没有选中的目标板卡"));
        }
        if device.role != role {
            return Err(invalid_binding("role-kind-mismatch", "device role does not match slot role"));
        }
        if !device.online || device.ambiguous {
            return Err(fail(
                codes::DEVICE_AMBIGUOUS,
                "device-ambiguous",
                "device is offline or ambiguous and cannot be bound",
            ));
        }
        if let Some(failure) = self.ownership_failure(&bench_id, role, &device.stable_device_id) {
            return Err(failure);
        }
        let binding = Binding::new(role, device.stable_device_id.clone(), device.identity_source.clone());
        let validated = binding.validated()?;
        let draft = self.draft_entry_for(&bench_id)?;
        draft.set(validated);
        self.note = Some(format!(
            "{} 已加入本地绑定草稿（未写入 Host）",
            role.slot_label()
        ));
        Ok(())
    }

    pub fn discard_draft(&mut self) {
        if let Some(bench_id) = self.selected_bench_id.clone() {
            self.drafts.remove(&bench_id);
        }
        self.note = Some("已丢弃本地绑定草稿".to_string());
        self.last_error = None;
    }

    /// 复合探针锚点：已绑定的 SWD 探针必须在线、非歧义，且 runtime 的 verified 在线证据齐全。
    fn composite_anchor(&self) -> Result<Option<(&DiscoveredDevice, String)>, BenchFailure> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Err(fail(codes::PROVIDER_UNAVAILABLE, "provider-unavailable", "没有可用的目标板卡数据源"));
        };
        let Some(bench_id) = self.selected_bench_id.as_deref() else {
            return Ok(None);
        };
        let Some(probe_binding) = self.effective_binding(BindingRole::Probe) else {
            return Ok(None);
        };
        let Some(probe_device) = snapshot.discovered.iter().find(|device| {
            device.role == BindingRole::Probe && device.stable_device_id == probe_binding.stable_device_id
        }) else {
            return Err(fail(
                codes::DEVICE_AMBIGUOUS,
                "composite-anchor-unavailable",
                "复合探针锚点设备不在当前发现列表中，拒绝挂载",
            ));
        };
        if !probe_device.online || probe_device.ambiguous {
            return Err(fail(
                codes::DEVICE_AMBIGUOUS,
                "device-ambiguous",
                "复合探针锚点离线或歧义，拒绝挂载",
            ));
        }
        let Some(runtime) = self.runtime_for(bench_id) else {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "composite-anchor-unverified",
                "复合探针锚点缺少运行时 verified 证据，拒绝挂载",
            ));
        };
        if !runtime.online || !runtime.verified || runtime.is_ambiguous() {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "composite-anchor-unverified",
                "复合探针锚点运行时状态未验证或不在线，拒绝挂载",
            ));
        }
        let Some(channel) = runtime.channel(BindingRole::Probe) else {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "composite-anchor-unverified",
                "复合探针锚点缺少 probe 通道运行时证据，拒绝挂载",
            ));
        };
        if !channel.online
            || !channel.verified
            || channel.ambiguous
            || channel.presence != Presence::Online
            || channel.occupied
        {
            return Err(fail(
                codes::TARGET_UNVERIFIED,
                "composite-anchor-unverified",
                "复合探针锚点 probe 通道未 verified 在线或处于歧义/占用状态，拒绝挂载",
            ));
        }
        let Some(composite_key) = probe_device.composite_key.clone() else {
            return Ok(None);
        };
        Ok(Some((probe_device, composite_key)))
    }

    fn composite_plan(&self) -> Result<Option<(CompositeOffer, Vec<Binding>)>, BenchFailure> {
        let Some((probe_device, composite_key)) = self.composite_anchor()? else {
            return Ok(None);
        };
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Ok(None);
        };
        let Some(bench_id) = self.selected_bench_id.as_deref() else {
            return Ok(None);
        };
        let mut candidate_roles = Vec::new();
        let mut planned: Vec<Binding> = Vec::new();
        for role in [BindingRole::Serial, BindingRole::Logic] {
            let candidates: Vec<&DiscoveredDevice> = snapshot
                .discovered
                .iter()
                .filter(|device| {
                    device.role == role && device.composite_key.as_deref() == Some(composite_key.as_str())
                })
                .collect();
            if candidates.is_empty() {
                continue;
            }
            if candidates.len() > 1 {
                return Err(fail(
                    codes::DEVICE_AMBIGUOUS,
                    "device-ambiguous",
                    format!(
                        "{} 存在 {} 个同硬件身份候选，拒绝静默猜测",
                        role.slot_label(),
                        candidates.len()
                    ),
                ));
            }
            let device = candidates[0];
            if !device.online || device.ambiguous {
                return Err(fail(
                    codes::DEVICE_AMBIGUOUS,
                    "composite-candidate-unreliable",
                    format!("{} 复合候选离线或歧义，拒绝整组挂载", role.slot_label()),
                ));
            }
            if let Some(failure) = self.ownership_failure(bench_id, role, &device.stable_device_id) {
                return Err(failure);
            }
            let already = self
                .effective_binding(role)
                .is_some_and(|binding| binding.stable_device_id == device.stable_device_id);
            if already {
                continue;
            }
            let binding = Binding::new(role, device.stable_device_id.clone(), device.identity_source.clone()).validated()?;
            candidate_roles.push(role);
            planned.push(binding);
        }
        if candidate_roles.is_empty() {
            return Ok(None);
        }
        let hint = format!(
            "检测到复合探针 {}，可一键挂载同板串口与逻辑分析",
            probe_device
                .locator
                .clone()
                .unwrap_or_else(|| probe_device.label.clone())
        );
        Ok(Some((
            CompositeOffer {
                probe_stable_device_id: probe_device.stable_device_id.clone(),
                composite_key,
                candidate_roles,
                hint,
            },
            planned,
        )))
    }

    /// 复合探针一键挂载提示：当当前 SWD(probe) 已绑定的复合探针存在同硬件身份的
    /// 在线串口/逻辑接口索引，且至少一个槽位尚未指向该接口时提供。
    /// 锚点不可靠、候选不唯一/不可靠、或跨记录/草稿所有权冲突时不提供。
    pub fn composite_offer(&self) -> Option<CompositeOffer> {
        self.composite_plan().ok().flatten().map(|(offer, _)| offer)
    }

    /// 复合探针一键挂载：把同硬件身份的 serial / logic 接口写入本地绑定草稿。
    /// 先完成锚点/候选/所有权/绑定的全部预检（原子），任何失败都不修改任何槽位。
    pub fn mount_composite_probe(&mut self) -> Result<CompositeMountOutcome, BenchFailure> {
        match self.try_mount_composite_probe() {
            Ok(outcome) => {
                self.last_error = None;
                Ok(outcome)
            }
            Err(failure) => {
                self.last_error = Some(failure.clone());
                self.note = Some(format!("复合探针挂载失败：{}", failure.message));
                Err(failure)
            }
        }
    }

    fn try_mount_composite_probe(&mut self) -> Result<CompositeMountOutcome, BenchFailure> {
        let Some((_, planned)) = self.composite_plan()? else {
            return Ok(CompositeMountOutcome { mounted: Vec::new() });
        };
        let Some(bench_id) = self.selected_bench_id.clone() else {
            return Err(fail(codes::PROVIDER_UNAVAILABLE, "provider-unavailable", "没有选中的目标板卡"));
        };
        // 预检全部通过后才解析草稿；以下不会失败，整组一次性写入。
        let draft = self.draft_entry_for(&bench_id)?;
        let mut mounted = Vec::new();
        for binding in planned {
            let role = binding.role;
            let stable_id = binding.stable_device_id.clone();
            draft.set(binding);
            mounted.push((role, stable_id));
        }
        self.note = Some("复合探针已加入本地绑定草稿（未写入 Host）".to_string());
        Ok(CompositeMountOutcome { mounted })
    }

    /// 未归属裸设备：发现设备中未被任何持久绑定或本地草稿占用者。
    pub fn unassigned_devices(&self) -> Vec<&DiscoveredDevice> {
        let Some(snapshot) = self.snapshot.as_ref() else {
            return Vec::new();
        };
        let mut bound: Vec<&str> = Vec::new();
        for bench in &snapshot.benches {
            for binding in &bench.bindings {
                bound.push(binding.stable_device_id.as_str());
            }
        }
        for draft in self.drafts.values() {
            for binding in &draft.bindings {
                bound.push(binding.stable_device_id.as_str());
            }
        }
        snapshot
            .discovered
            .iter()
            .filter(|device| !bound.contains(&device.stable_device_id.as_str()))
            .collect()
    }

    /// 板卡解析歧义：只由当前项目的 BenchRecord + BenchRuntime 决定（发现设备歧义不阻塞）。
    fn bench_resolution_ambiguity(snapshot: &DirectorySnapshot) -> Option<AmbiguityReport> {
        let online_benches: Vec<&BenchRecord> = snapshot
            .benches
            .iter()
            .filter(|bench| {
                snapshot
                    .runtime
                    .iter()
                    .find(|runtime| runtime.bench_id == bench.bench_id)
                    .is_some_and(|runtime| runtime.online)
            })
            .collect();
        let ambiguous_benches: Vec<&BenchRecord> = snapshot
            .benches
            .iter()
            .filter(|bench| {
                snapshot
                    .runtime
                    .iter()
                    .find(|runtime| runtime.bench_id == bench.bench_id)
                    .is_some_and(BenchRuntime::is_ambiguous)
            })
            .collect();
        let multiple_online = online_benches.len() > 1;
        if !multiple_online && ambiguous_benches.is_empty() {
            return None;
        }
        let mut parts: Vec<String> = Vec::new();
        let mut labels: Vec<String> = Vec::new();
        if multiple_online {
            let names: Vec<String> = online_benches.iter().map(|bench| bench.alias.clone()).collect();
            parts.push(format!(
                "检测到 {} 块在线板卡（{}），无法自动解析唯一板卡",
                online_benches.len(),
                names.join(" / ")
            ));
            for bench in &online_benches {
                labels.push(bench.alias.clone());
            }
        }
        if !ambiguous_benches.is_empty() {
            let names: Vec<String> = ambiguous_benches.iter().map(|bench| bench.alias.clone()).collect();
            parts.push(format!("板卡实时状态歧义（{}）", names.join(" / ")));
            for bench in &ambiguous_benches {
                if !labels.contains(&bench.alias) {
                    labels.push(bench.alias.clone());
                }
            }
        }
        let reason = if multiple_online {
            "multiple-online-benches"
        } else {
            "ambiguous-runtime"
        };
        Some(AmbiguityReport {
            code: codes::DEVICE_AMBIGUOUS,
            reason,
            summary: parts.join("；"),
            labels,
        })
    }

    /// 板卡解析歧义报告（未归属发现设备的歧义单列，不参与 resolve）。
    pub fn ambiguity_report(&self) -> Option<AmbiguityReport> {
        Self::bench_resolution_ambiguity(self.snapshot.as_ref()?)
    }

    /// 未归属设备的歧义报告：仅用于提示，不影响 bench_resolve 唯一在线解析。
    pub fn unassigned_ambiguity_report(&self) -> Option<AmbiguityReport> {
        let ambiguous: Vec<&DiscoveredDevice> = self
            .unassigned_devices()
            .into_iter()
            .filter(|device| device.ambiguous)
            .collect();
        if ambiguous.is_empty() {
            return None;
        }
        let labels: Vec<String> = ambiguous.iter().map(|device| device.label.clone()).collect();
        Some(AmbiguityReport {
            code: codes::DEVICE_AMBIGUOUS,
            reason: "unassigned-device-ambiguous",
            summary: format!("未归属设备歧义（{}）", labels.join(" / ")),
            labels,
        })
    }

    /// bench_resolve 省略 benchId 时的解析结论（仅当唯一在线板卡满足 online=true && verified=true
    /// 且无歧义/未核验通道时返回 UniqueOnline；>=2 在线或 runtime 歧义报结构化歧义；
    /// 在线但未 verified/未核验状态 fail-closed 返回 Unavailable(bench/target-unverified)）。
    pub fn resolve_outcome(&self) -> ResolveOutcome {
        let Some(snapshot) = self.snapshot.as_ref() else {
            let unavailable = self.unavailable.clone().unwrap_or_else(default_unavailable);
            return ResolveOutcome::Unavailable {
                code: unavailable.code,
                message: unavailable.message,
            };
        };
        if let Some(report) = Self::bench_resolution_ambiguity(snapshot) {
            return ResolveOutcome::Ambiguous {
                code: report.code,
                reason: report.reason,
                candidates: report.labels,
            };
        }
        let online: Vec<(&BenchRecord, &BenchRuntime)> = snapshot
            .benches
            .iter()
            .filter_map(|bench| {
                snapshot
                    .runtime
                    .iter()
                    .find(|runtime| runtime.bench_id == bench.bench_id)
                    .filter(|runtime| runtime.online)
                    .map(|runtime| (bench, runtime))
            })
            .collect();
        match online.as_slice() {
            [] => ResolveOutcome::NoOnlineBench,
            [(bench, runtime)] => {
                if runtime.is_verified_online() {
                    ResolveOutcome::UniqueOnline {
                        bench_id: bench.bench_id.clone(),
                        alias: bench.alias.clone(),
                    }
                } else {
                    ResolveOutcome::Unavailable {
                        code: codes::TARGET_UNVERIFIED,
                        message: format!(
                            "在线板卡 {} 的运行时状态未通过 verified 核验（verified={}），拒绝自动解析为唯一在线板卡",
                            bench.alias, runtime.verified
                        ),
                    }
                }
            }
            _ => ResolveOutcome::Ambiguous {
                code: codes::DEVICE_AMBIGUOUS,
                reason: "multiple-online-benches",
                candidates: online.iter().map(|(bench, _)| bench.alias.clone()).collect(),
            },
        }
    }

    fn bench_online(&self, bench_id: &str) -> bool {
        self.runtime_for(bench_id).is_some_and(BenchRuntime::is_verified_online)
    }
}

impl Default for BenchUi {
    fn default() -> Self {
        Self::unavailable()
    }
}

/* ─────────────────────────── 测试夹具 provider（仅测试编译） ─────────────────────────── */

#[cfg(test)]
pub struct FakeBenchProvider {
    snapshot: DirectorySnapshot,
}

#[cfg(test)]
impl FakeBenchProvider {
    pub fn new(snapshot: DirectorySnapshot) -> Self {
        Self { snapshot }
    }
}

#[cfg(test)]
impl BenchProvider for FakeBenchProvider {
    fn load(&mut self, _project_key: &str) -> Result<DirectorySnapshot, BenchUnavailable> {
        Ok(self.snapshot.clone())
    }
}

/* ─────────────────────────── 真实 Host Bench 动作分发 ─────────────────────────── */

fn send_bench_live_op(
    s: &mut State,
    op: crate::bench_live::LiveBenchOp,
    kind: u8,
) -> bool {
    let project_key = match &op {
        crate::bench_live::LiveBenchOp::List { project_key }
        | crate::bench_live::LiveBenchOp::Resolve { project_key, .. }
        | crate::bench_live::LiveBenchOp::Identify { project_key, .. } => project_key.clone(),
        crate::bench_live::LiveBenchOp::Bind(req) => req.project_key.clone(),
        crate::bench_live::LiveBenchOp::Unbind(req) => req.project_key.clone(),
    };
    if let Err(err) = crate::bench_live::validate_project_key(&project_key) {
        s.bench.note = Some(format!("projectKey 校验失败（{}）：{}", err.code, err.message));
        return false;
    }
    let Some(cmd_tx) = s.host_cmd.as_ref() else {
        s.bench.note = Some("Host 尚未就绪，Bench 请求未发送".to_string());
        return false;
    };
    let request_id = match kind {
        0 => s.bench.next_live_list_request(&project_key),
        1 => s.bench.next_live_resolve_request(&project_key),
        _ => s.bench.next_live_write_request(&project_key),
    };
    if cmd_tx
        .try_send(crate::host_source::HostCommand::BenchLive { request_id, op, generation: crate::ui_session::generation() })
        .is_err()
    {
        s.bench.note = Some("Host 命令队列已满，Bench 请求未提交".to_string());
        return false;
    }
    s.bench.note = Some("已提交 Bench 请求…".to_string());
    true
}

pub(crate) fn request_live_list(s: &mut State) -> bool {
    let Some(project_key) = s.active_project_key() else {
        s.bench.note = Some("未选择唯一项目（projectKey），拒绝发起 bench_list".to_string());
        return false;
    };
    send_bench_live_op(
        s,
        crate::bench_live::LiveBenchOp::List { project_key },
        0,
    )
}

pub(crate) fn request_live_resolve(s: &mut State) -> bool {
    let Some(project_key) = s.active_project_key() else {
        s.bench.note = Some("未选择唯一项目（projectKey），拒绝发起 bench_resolve".to_string());
        return false;
    };
    let bench_id = s.bench.selected_bench_id().map(str::to_string);
    let role = Some(s.bench.selected_channel().as_str().to_string());
    send_bench_live_op(
        s,
        crate::bench_live::LiveBenchOp::Resolve {
            project_key,
            bench_id,
            role,
        },
        1,
    )
}

pub(crate) fn request_live_identify(s: &mut State) -> bool {
    let Some(project_key) = s.active_project_key() else {
        s.bench.note = Some("未选择唯一项目（projectKey），拒绝发起 bench_identify".to_string());
        return false;
    };
    s.bench.identified = None;
    let Some(candidate_id) = s.bench.live_slots.get(&BindingRole::Probe).cloned() else {
        s.bench.note = Some("当前无未绑定候选设备可供识别".to_string());
        return false;
    };
    send_bench_live_op(
        s,
        crate::bench_live::LiveBenchOp::Identify {
            project_key,
            candidate_id,
            profile_ref: None,
            probe_ref: None,
        },
        2,
    )
}

impl BenchUi {
    fn choose_candidate(&mut self, candidate_id: &str) -> bool {
        let Some(inventory) = self.live_inventory() else { return false };
        let Some(c) = inventory.candidates.iter().find(|c| c.candidate_id == candidate_id) else { return false };
        let Some(role) = c.role.as_deref().and_then(BindingRole::parse) else { return false };
        if inventory.observation.stale || !BindingRole::FOUR_SLOTS.contains(&role)
            || !c.available || !c.identity_verified || !c.online || c.occupied || c.ambiguous {
            return false;
        }
        if self.live_slots.get(&role).is_some_and(|id| id == candidate_id) {
            self.live_slots.remove(&role);
            return true;
        }
        if role == BindingRole::Probe { self.identified = None; self.pending_write_request_id = None; }
        self.live_slots.insert(role, candidate_id.to_string());
        true
    }

    fn live_bind_request(&self) -> Option<crate::bench_live::LiveBindRequest> {
        let inv = self.live_inventory()?;
        if inv.observation.stale || inv.project_key != self.active_project_key { return None; }
        let (bench_id, expected_revision, target_id, alias, profile_ref) =
            if let Some(id) = self.selected_bench_id() {
                let b = inv.benches.iter().find(|b| b.bench_id == id)?;
                if b.ambiguous || b.occupied || b.bindings.is_empty()
                    || self.live_slots.keys().any(|role| !b.bindings.iter().any(|slot| slot.role == *role))
                    || b.channel("ssh").is_some_and(|c| c.bound) { return None; }
                (Some(id.to_owned()), b.binding_revision, b.target_id.clone(), b.alias.clone(), b.profile_ref.clone())
            } else {
                let (probe, target, profile) = self.identified.as_ref()?;
                if self.live_slots.get(&BindingRole::Probe).is_some_and(|id| id != probe) { return None; }
                (None, 0, target.clone(), target.clone(), profile.clone())
            };
        let mut slots = Vec::new();
        for role in BindingRole::FOUR_SLOTS {
            let binding = if let Some(id) = self.live_slots.get(&role) {
                let c = inv.candidates.iter().find(|c| &c.candidate_id == id)?;
                if !c.allowed_to_bind || !c.identity_verified || !c.available || !c.online
                    || c.ambiguous || c.occupied || c.role.as_deref()? != role.as_str() { return None; }
                Binding::new(role, c.stable_device_id.clone()?, c.identity_source.clone()?)
            } else if let Some(existing) = self.persisted_binding(role) {
                existing.clone()
            } else { continue };
            slots.push(binding.to_json());
        }
        if slots.is_empty() { return None; }
        let value = Json::Array(slots);
        validate_bindings_json(&value).ok()?;
        let mut bindings_json = String::new();
        write_json(&value, &mut bindings_json);
        Some(crate::bench_live::LiveBindRequest {
            project_key: inv.project_key.clone(), bench_id, expected_revision, target_id,
            alias, profile_ref, bindings_json,
        })
    }
}

pub(crate) fn request_live_bind(s: &mut State) -> bool {
    let Some(req) = s.bench.live_bind_request() else {
        s.bench.note = Some("请选择可用槽位并核实目标身份".into());
        return false;
    };
    if s.active_project_key().as_deref() != Some(&req.project_key) { return false; }
    send_bench_live_op(s, crate::bench_live::LiveBenchOp::Bind(req), 2)
}

pub(crate) fn request_live_unbind(s: &mut State) -> bool {
    let Some(project_key) = s.active_project_key() else {
        s.bench.note = Some("未选择唯一项目（projectKey），拒绝发起 bench_unbind".to_string());
        return false;
    };
    let Some((bench_id, expected_revision)) = s.bench.live_inventory().and_then(|inv| {
        s.bench
            .selected_bench_id()
            .and_then(|id| inv.benches.iter().find(|b| b.bench_id == id))
            .filter(|_| inv.project_key == project_key && !inv.observation.stale)
            .map(|b| (b.bench_id.clone(), b.binding_revision))
    }) else {
        s.bench.note = Some("无已选目标板卡可供解绑".to_string());
        return false;
    };
    send_bench_live_op(
        s,
        crate::bench_live::LiveBenchOp::Unbind(crate::bench_live::LiveUnbindRequest {
            project_key,
            bench_id,
            expected_revision,
        }),
        2,
    )
}

fn live_action_btn(
    key: impl Into<String>,
    label: &'static str,
    t: &tokens::Tokens,
    on_press: impl Fn(&mut State, &mut rune::Tx) + 'static,
) -> El {
    row()
        .key(key.into())
        .h(22.0)
        .px(7.0)
        .radius(5.0)
        .fill(t.bg2)
        .border(0.5, t.border2)
        .hover_fill(t.hover)
        .center()
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(on_press)
        .child(text(label).font(tokens::UI_10_5).color(t.text1))
}

fn live_sidebar_section(
    s: &State,
    inventory: &crate::bench_live::LiveBenchInventory,
    t: &tokens::Tokens,
) -> El {
    let mut section = col().key("bench-live-sidebar").w_full().gap(2.0).mt(10.0);
    let stale_tag = if inventory.observation.stale { " · 陈旧" } else { "" };
    section = section.child(
        row()
            .key("bench-live-project-row")
            .w_full()
            .h(28.0)
            .px(8.0)
            .items_center()
            .justify_between()
            .gap(4.0)
            .child(
                text(format!("目标板卡 · {}{stale_tag}", inventory.project_key))
                    .font(tokens::UI_12_MED)
                    .color(if inventory.observation.stale { t.warn_ink } else { t.text3 })
                    .max_lines(1)
                    .truncate(),
            )
            .child(live_action_btn("bench-live-sidebar-refresh", "刷新", t, |s, _| {
                request_live_list(s);
            })),
    );
    for bench in &inventory.benches {
        let bench_id = bench.bench_id.clone();
        let active = s.active_view == crate::ActiveView::Bench
            && s.bench.selected_bench_id() == Some(bench.bench_id.as_str());
        let online = bench.verified_online(inventory.observation.stale);
        let mut chips = row().w_full().gap(4.0).items_center();
        for role in BindingRole::FOUR_SLOTS {
            let badge = bench
                .slot_card(role)
                .map(|c| c.badge(inventory.observation.stale))
                .unwrap_or(ChannelBadge::Unverified);
            chips = chips.child(
                text(format!("{}:{}", role.badge_short(), badge.label()))
                    .font(tokens::MONO_11)
                    .color(match badge {
                        ChannelBadge::Online => t.success_ink,
                        ChannelBadge::Offline => t.text3,
                        _ => t.warn_ink,
                    }),
            );
        }
        section = section.child(
            col()
                .key(format!("bench-live-sidebar-{}", bench.bench_id))
                .w_full()
                .px(8.0)
                .py(5.0)
                .gap(2.0)
                .radius(9.0)
                .fill(if active { t.accent_soft } else { Color::TRANSPARENT })
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(format!("板卡 {}", bench.alias))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.bench.selected_bench_id = Some(bench_id.clone());
                    if s.active_view == crate::ActiveView::Host {
                        s.bench_return_host = s.host_selected.clone();
                    }
                    s.host_selected = None;
                    s.active_view = crate::ActiveView::Bench;
                    s.bench_explicit_host = false;
                })
                .child(
                    row()
                        .w_full()
                        .items_center()
                        .gap(6.0)
                        .child(bench_dot(online, bench.ambiguous, t))
                        .child(
                            text(format!("{} · {}", bench.alias, bench.profile_ref))
                                .font(tokens::UI_12_MED)
                                .color(if active { t.accent_ink } else { t.text1 })
                                .max_lines(1)
                                .truncate(),
                        ),
                )
                .child(chips),
        );
    }
    section = section.child(
        row()
            .key("bench-live-sidebar-actions")
            .w_full()
            .px(8.0)
            .gap(4.0)
            .child(live_action_btn("bench-live-sidebar-logic", "逻辑分析仪", t, |s, _| {
                s.open_logic_view();
            })),
    );
    section
}

/* ─────────────────────────── UI 构建（Rune 原生） ─────────────────────────── */

pub(crate) fn sidebar_section(s: &State, t: &tokens::Tokens) -> El {
    let mut section = col().key("bench-sidebar").w_full().gap(2.0).mt(10.0);
    if let Some(inventory) = s.bench.live_inventory() {
        if s.bench.directory().is_none() {
            return live_sidebar_section(s, inventory, t);
        }
    }
    let Some(snapshot) = s.bench.directory() else {
        return section
            .child(unavailable_row(s, t))
            .child(
                row()
                    .key("bench-unavailable-actions")
                    .w_full()
                    .px(8.0)
                    .pt(2.0)
                    .gap(4.0)
                    .child(live_action_btn("bench-refresh-live-btn", "刷新盘点", t, |s, _| {
                        request_live_list(s);
                    }))
                    .child(live_action_btn("bench-open-logic-btn", "逻辑分析仪", t, |s, _| {
                        s.open_logic_view();
                    })),
            );
    };
    let bench_count = snapshot.benches.len();
    section = section.child(
        row()
            .key("bench-project-row")
            .w_full()
            .h(28.0)
            .px(8.0)
            .items_center()
            .justify_between()
            .child(
                text(format!("项目 · {}", snapshot.project_label))
                    .font(tokens::UI_12_MED)
                    .color(t.text3)
                    .max_lines(1)
                    .truncate(),
            )
            .child(
                text(format!("{bench_count} 板卡"))
                    .font(tokens::UI_10_5)
                    .color(t.text3)
                    .max_lines(1),
            ),
    );
    for bench in &snapshot.benches {
        section = section.child(bench_row(s, bench, snapshot, t));
        for role in BindingRole::FOUR_SLOTS {
            section = section.child(channel_row(s, bench, role, t));
        }
        if bench.binding(BindingRole::Ssh).is_some() {
            section = section.child(channel_row(s, bench, BindingRole::Ssh, t));
        }
    }
    section = section.child(
        row()
            .key("bench-unassigned-title")
            .w_full()
            .h(28.0)
            .px(8.0)
            .mt(6.0)
            .items_center()
            .child(
                text("未归属裸设备")
                    .font(tokens::UI_12_MED)
                    .color(t.text3)
                    .max_lines(1),
            ),
    );
    let unassigned = s.bench.unassigned_devices();
    if unassigned.is_empty() {
        section = section.child(
            row()
                .key("bench-unassigned-empty")
                .w_full()
                .h(28.0)
                .px(8.0)
                .items_center()
                .child(text("无未归属裸设备").font(tokens::UI_11).color(t.text3)),
        );
    } else {
        for (index, device) in unassigned.iter().enumerate() {
            section = section.child(unassigned_row(index, device, t));
        }
    }
    section
}

fn unavailable_row(s: &State, t: &tokens::Tokens) -> El {
    let message = s
        .bench
        .unavailable_reason()
        .map(|reason| reason.message.clone())
        .unwrap_or_else(|| "目标板卡数据源不可用".to_string());
    row()
        .key("bench-unavailable-row")
        .w_full()
        .min_h(34.0)
        .px(8.0)
        .py(4.0)
        .radius(9.0)
        .border(0.5, t.warn)
        .fill(t.warn_soft)
        .items_center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label("目标板卡数据源不可用")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.drawer_open = true)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(
                    text("目标板卡 · 数据源不可用")
                        .font(tokens::UI_12_STRONG)
                        .color(t.warn_ink)
                        .max_lines(1),
                )
                .child(
                    text(message)
                        .font(tokens::UI_10_5)
                        .color(t.text2)
                        .max_lines(2)
                        .truncate(),
                ),
        )
}

fn bench_dot(online: bool, ambiguous: bool, t: &tokens::Tokens) -> El {
    let color = if ambiguous {
        t.warn
    } else if online {
        t.success
    } else {
        t.border2
    };
    crate::icons::dot(6.0, color)
}

fn bench_row(s: &State, bench: &BenchRecord, snapshot: &DirectorySnapshot, t: &tokens::Tokens) -> El {
    let runtime = snapshot
        .runtime
        .iter()
        .find(|runtime| runtime.bench_id == bench.bench_id);
    let online = runtime.is_some_and(BenchRuntime::is_verified_online);
    let ambiguous = runtime
        .is_some_and(|runtime| runtime.is_ambiguous() || (runtime.online && !runtime.is_verified_online()));
    let selected = s.bench.selected_bench_id() == Some(bench.bench_id.as_str());
    let mut badges = row().key(format!("bench-badges-{}", bench.bench_id)).items_center().gap(3.0);
    for role in BindingRole::FOUR_SLOTS {
        let badge = s.bench.channel_badge(&bench.bench_id, role);
        badges = badges.child(channel_badge_chip(&bench.bench_id, role, badge, t));
    }
    let id = bench.bench_id.clone();
    let id_key = bench.bench_id.clone();
    row()
        .key(format!("bench-row-{}", bench.bench_id))
        .w_full()
        .min_h(36.0)
        .px(8.0)
        .py(4.0)
        .radius(10.0)
        .fill(if selected { t.accent_soft } else { t.bg1 })
        .border(0.5, if selected { t.accent } else { t.border1 })
        .hover_fill(t.hover)
        .items_center()
        .justify_between()
        .gap(6.0)
        .focusable(true)
        .role("button")
        .label(format!("目标板卡 {}", bench.alias))
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.enter_bench_closure(Some(&id), None);
        })
        .on_key(move |s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
            let activate = matches!(ev.key, rune::Key::Enter)
                || matches!(&ev.key, rune::Key::Text(value) if value == " ");
            if activate {
                s.enter_bench_closure(Some(&id_key), None);
                true
            } else {
                false
            }
        })
        .child(
            row()
                .items_center()
                .gap(6.0)
                .min_w(0.0)
                .grow(1.0)
                .child(bench_dot(online, ambiguous, t))
                .child(
                    text(bench.alias.clone())
                        .font(tokens::UI_13_MED)
                        .color(if selected { t.accent_ink } else { t.text1 })
                        .max_lines(1)
                        .truncate(),
                ),
        )
        .child(badges)
}

fn channel_badge_chip(bench_id: &str, role: BindingRole, badge: ChannelBadge, t: &tokens::Tokens) -> El {
    let (fill, border, ink) = match badge {
        ChannelBadge::Online => (t.success_soft, t.success, t.success_ink),
        ChannelBadge::Ambiguous => (t.warn_soft, t.warn, t.warn_ink),
        ChannelBadge::Occupied => (t.warn_soft, t.warn, t.warn_ink),
        ChannelBadge::Unverified => (t.bg2, t.border2, t.text3),
        ChannelBadge::Offline => (Color::TRANSPARENT, t.border2, t.text3),
    };
    let label = format!("{} · {}", role.badge_semantic(), badge.label());
    row()
        .key(format!("bench-badge-{}-{}", bench_id, role.as_str()))
        .h(16.0)
        .px(4.0)
        .radius(4.0)
        .fill(fill)
        .border(0.5, border)
        .center()
        .opacity(if badge == ChannelBadge::Offline { 0.55 } else { 1.0 })
        .role("status")
        .label(label)
        .child(
            text(role.badge_short())
                .font(tokens::UI_10_STRONG)
                .color(ink),
        )
}

fn channel_row(s: &State, bench: &BenchRecord, role: BindingRole, t: &tokens::Tokens) -> El {
    let binding = bench.binding(role);
    let runtime = s.bench.channel_runtime(&bench.bench_id, role);
    let badge = s.bench.channel_badge(&bench.bench_id, role);
    let bound = binding.is_some();
    let active = s.bench.selected_bench_id() == Some(bench.bench_id.as_str())
        && ((role == BindingRole::Ssh && s.bench.selected_channel() == BindingRole::Ssh)
            || s.bench.selected_channel() == role);
    let endpoint = if let Some(runtime) = runtime {
        runtime
            .locator
            .clone()
            .unwrap_or_else(|| badge.label().to_string())
    } else if let Some(binding) = binding {
        binding.stable_device_id.clone()
    } else {
        "未绑".to_string()
    };
    let dot = if !bound {
        crate::icons::dot(6.0, t.border2)
    } else {
        match badge {
            ChannelBadge::Online => crate::icons::dot(6.0, t.success),
            ChannelBadge::Ambiguous | ChannelBadge::Occupied | ChannelBadge::Unverified => crate::icons::dot(6.0, t.warn),
            ChannelBadge::Offline => crate::icons::dot(6.0, t.border2),
        }
    };
    let id = bench.bench_id.clone();
    let id_key = bench.bench_id.clone();
    row()
        .key(format!("bench-channel-{}-{}", bench.bench_id, role.as_str()))
        .w_full()
        .h(32.0)
        .pl(22.0)
        .pr(8.0)
        .radius(9.0)
        .fill(if active { t.bg3 } else { Color::TRANSPARENT })
        .border(0.5, if active { t.accent } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .items_center()
        .justify_between()
        .gap(6.0)
        .opacity(if bound { 1.0 } else { 0.55 })
        .focusable(true)
        .role("button")
        .label(format!("{} {}", role.ui_title(), badge.label()))
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.enter_bench_closure(Some(&id), Some(role));
        })
        .on_key(move |s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
            let activate = matches!(ev.key, rune::Key::Enter)
                || matches!(&ev.key, rune::Key::Text(value) if value == " ");
            if activate {
                s.enter_bench_closure(Some(&id_key), Some(role));
                true
            } else {
                false
            }
        })
        .child(
            row()
                .items_center()
                .gap(6.0)
                .min_w(0.0)
                .child(dot)
                .child(
                    text(role.ui_title())
                        .font(tokens::UI_12_MED)
                        .color(if active { t.accent_ink } else { t.text1 })
                        .max_lines(1)
                        .truncate(),
                ),
        )
        .child(
            text(endpoint)
                .font(tokens::MONO_11)
                .color(t.text3)
                .max_lines(1)
                .truncate(),
        )
}

fn unassigned_row(index: usize, device: &DiscoveredDevice, t: &tokens::Tokens) -> El {
    let warn = device.ambiguous;
    let label = device.label.clone();
    let detail = device
        .locator
        .clone()
        .map(|locator| format!("{} ({locator})", device.label))
        .unwrap_or_else(|| device.label.clone());
    row()
        .key(format!("bench-unassigned-{index}"))
        .w_full()
        .min_h(34.0)
        .px(8.0)
        .py(3.0)
        .radius(9.0)
        .border(0.5, if warn { t.warn } else { t.border2 })
        .fill(if warn { t.warn_soft } else { Color::TRANSPARENT })
        .items_center()
        .justify_between()
        .gap(6.0)
        .child(
            row()
                .items_center()
                .gap(6.0)
                .min_w(0.0)
                .grow(1.0)
                .child(crate::icons::dot(6.0, if warn { t.warn } else { t.text3 }))
                .child(
                    text(detail)
                        .font(tokens::UI_12)
                        .color(if warn { t.warn_ink } else { t.text2 })
                        .max_lines(1)
                        .truncate(),
                ),
        )
        .child(
            row()
                .key(format!("bench-unassigned-bind-{index}"))
                .h(20.0)
                .px(6.0)
                .radius(5.0)
                .fill(t.warn_soft)
                .border(0.5, t.warn)
                .center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label(format!("{} 绑定", label))
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    s.drawer_open = true;
                })
                .child(
                    text(if warn { "待归属" } else { "去绑定" })
                        .font(tokens::UI_10_5)
                        .color(t.warn_ink),
                ),
        )
}

/// 设备抽屉内的目标板卡四槽位绑定面板（生产不可用 / 真实 Host 只读盘点 / 注入数据源）。
pub(crate) fn drawer_panel(s: &State, t: &tokens::Tokens) -> El {
    if let Some(inventory) = s.bench.live_inventory() {
        let mut panel = col().key("bench-live-drawer").w_full().gap(6.0).padding(8.0).radius(11.0).fill(t.bg1).border(0.5, t.border1);
        let stale_tag = if inventory.observation.stale { " · 陈旧" } else { "" };
        panel = panel.child(
            text(format!(
                "目标板卡实时状态（只读 · {}{stale_tag}）",
                inventory.project_key
            ))
            .font(tokens::UI_12_STRONG)
            .color(if inventory.observation.stale { t.warn_ink } else { t.text1 })
            .max_lines(1)
            .truncate(),
        );
        for bench in &inventory.benches {
            let mut chips = row().w_full().gap(4.0).items_center();
            for role in BindingRole::FOUR_SLOTS {
                let badge = bench
                    .slot_card(role)
                    .map(|c| c.badge(inventory.observation.stale))
                    .unwrap_or(ChannelBadge::Unverified);
                chips = chips.child(
                    text(format!("{} {}", role.badge_short(), badge.label()))
                        .font(tokens::MONO_11)
                        .color(match badge {
                            ChannelBadge::Online => t.success_ink,
                            ChannelBadge::Offline => t.text3,
                            _ => t.warn_ink,
                        }),
                );
            }
            panel = panel.child(
                col()
                    .key(format!("bench-live-row-{}", bench.bench_id))
                    .w_full()
                    .gap(2.0)
                    .child(text(format!("{} · {}", bench.alias, bench.profile_ref)).font(tokens::UI_11).color(t.text1))
                    .child(chips),
            );
        }
        panel = panel.child(
            row()
                .key("bench-live-drawer-actions")
                .w_full()
                .gap(4.0)
                .child(live_action_btn("bench-live-refresh-btn", "刷新", t, |s, _| {
                    request_live_list(s);
                }))
                .child(live_action_btn("bench-live-resolve-btn", "解析", t, |s, _| {
                    request_live_resolve(s);
                }))
                .child(live_action_btn("bench-live-identify-btn", "识别", t, |s, _| {
                    request_live_identify(s);
                }))
                .child(live_action_btn("bench-live-bind-btn", "绑定", t, |s, _| {
                    request_live_bind(s);
                }))
                .child(live_action_btn("bench-live-unbind-btn", "解绑", t, |s, _| {
                    request_live_unbind(s);
                }))
                .child(live_action_btn("bench-live-logic-btn", "逻辑", t, |s, _| {
                    s.open_logic_view();
                })),
        );
        if let Some(note) = s.bench.note() {
            panel = panel.child(
                text(note.to_string())
                    .key("bench-live-drawer-note")
                    .font(tokens::UI_10_5)
                    .color(t.warn_ink)
                    .max_lines(2),
            );
        }
        panel = panel.child(
            text("bench_bind / bench_unbind / bench_identify 后端未实现（mcp/tool-not-implemented）")
                .key("bench-live-write-gap")
                .font(tokens::UI_10_5)
                .color(t.warn_ink)
                .max_lines(2),
        );
        return panel;
    }
    if let Some(unavailable) = s.bench.unavailable_reason() {
        return col()
            .key("bench-unavailable-drawer")
            .w_full()
            .gap(4.0)
            .padding(8.0)
            .radius(11.0)
            .fill(t.warn_soft)
            .border(0.5, t.warn)
            .child(
                text("目标板卡数据源不可用")
                    .font(tokens::UI_12_STRONG)
                    .color(t.warn_ink),
            )
            .child(
                text(unavailable.message.clone())
                    .font(tokens::UI_11)
                    .color(t.text2)
                    .max_lines(4),
            )
            .child(
                text(format!("状态码：{}", unavailable.code))
                    .font(tokens::MONO_11)
                    .color(t.text3),
            )
            .child(
                row()
                    .key("bench-unavailable-drawer-actions")
                    .w_full()
                    .gap(4.0)
                    .child(live_action_btn("bench-unavail-refresh-btn", "刷新盘点", t, |s, _| {
                        request_live_list(s);
                    }))
                    .child(live_action_btn("bench-unavail-logic-btn", "逻辑分析仪", t, |s, _| {
                        s.open_logic_view();
                    })),
            );
    }
    let Some(snapshot) = s.bench.directory() else {
        return el().key("bench-drawer-empty");
    };
    let Some(bench) = s.bench.selected_bench() else {
        return col()
            .key("bench-drawer-empty")
            .w_full()
            .padding(8.0)
            .gap(4.0)
            .child(text("当前项目尚无目标板卡记录").font(tokens::UI_12).color(t.text3));
    };
    let mut panel = col().key("bench-drawer-panel").w_full().gap(8.0);
    panel = panel.child(
        row()
            .key("bench-drawer-title-row")
            .w_full()
            .justify_between()
            .items_center()
            .gap(6.0)
            .child(
                text("设备管理 · 目标板卡四通道绑定")
                    .font(tokens::UI_11)
                    .color(t.text3)
                    .max_lines(1)
                    .truncate(),
            )
            .child(
                text(bench.profile_ref.clone())
                    .font(tokens::MONO_11)
                    .color(t.accent_ink),
            ),
    );
    let mut card = col()
        .key("bench-slot-card")
        .w_full()
        .gap(5.0)
        .padding(8.0)
        .radius(11.0)
        .fill(t.bg0)
        .border(0.5, t.border2);
    card = card.child(
        row()
            .key("bench-slot-alias")
            .w_full()
            .gap(8.0)
            .items_center()
            .child(text("板卡名称").font(tokens::UI_11).color(t.text3).w(62.0))
            .child(
                text(bench.alias.clone())
                    .font(tokens::UI_12_MED)
                    .color(t.text1)
                    .max_lines(1)
                    .truncate()
                    .grow(1.0),
            ),
    );
    for role in BindingRole::FOUR_SLOTS {
        card = card.child(slot_row(s, role, t));
    }
    if let Some(ssh) = s.bench.effective_binding(BindingRole::Ssh) {
        card = card.child(slot_row_with_binding(BindingRole::Ssh, ssh, false, t));
    }
    if let Some(offer) = s.bench.composite_offer() {
        card = card.child(composite_hint_row(s, &offer, t));
    }
    if let Some(note) = s.bench.note() {
        card = card.child(
            row()
                .key("bench-draft-note")
                .w_full()
                .padding(5.0)
                .radius(7.0)
                .fill(t.accent_soft)
                .border(0.5, t.accent)
                .child(text(note.to_string()).font(tokens::UI_11).color(t.accent_ink).max_lines(2)),
        );
    }
    if let Some(failure) = s.bench.last_error() {
        card = card.child(
            row()
                .key("bench-error-note")
                .w_full()
                .padding(5.0)
                .radius(7.0)
                .fill(t.danger_soft)
                .border(0.5, t.danger)
                .role("alert")
                .label(format!("{} · {} · {}", failure.code, failure.reason, failure.message))
                .child(
                    text(format!("{} · {} · {}", failure.code, failure.reason, failure.message))
                        .font(tokens::UI_11)
                        .color(t.danger_ink)
                        .max_lines(3),
                ),
        );
    }
    panel = panel.child(card);
    if let Some(slot) = s.bench.selected_slot() {
        panel = panel.child(candidate_picker(s, snapshot, slot, t));
    }
    panel = panel.child(hardware_list(s, snapshot, t));
    panel
}

fn slot_row(s: &State, role: BindingRole, t: &tokens::Tokens) -> El {
    let draft = s.bench.binding_is_draft(role);
    match s.bench.effective_binding(role) {
        Some(binding) => slot_row_with_binding(role, binding, draft, t),
        None => slot_row_with_binding_opt(role, None, draft, t),
    }
}

fn slot_row_with_binding(role: BindingRole, binding: &Binding, draft: bool, t: &tokens::Tokens) -> El {
    slot_row_with_binding_opt(role, Some(binding), draft, t)
}

fn slot_row_with_binding_opt(role: BindingRole, binding: Option<&Binding>, draft: bool, t: &tokens::Tokens) -> El {
    let value_text = match binding {
        Some(binding) => binding.stable_device_id.clone(),
        None => "（未绑定）".to_string(),
    };
    let value_color = if binding.is_some() { t.text1 } else { t.text3 };
    row()
        .key(format!("bench-slot-{}", role.as_str()))
        .w_full()
        .min_h(27.0)
        .px(6.0)
        .radius(7.0)
        .fill(t.bg2)
        .border(0.5, if draft { t.accent } else { t.border2 })
        .items_center()
        .gap(8.0)
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(format!("{} {}", role.slot_label(), value_text))
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| s.bench.select_slot(role))
        .child(
            text(role.slot_label())
                .font(tokens::UI_11)
                .color(t.text3)
                .w(62.0)
                .max_lines(1),
        )
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(0.0)
                .child(
                    text(value_text)
                        .font(tokens::MONO_11)
                        .color(value_color)
                        .max_lines(1)
                        .truncate(),
                )
                .child(if draft {
                    text("草稿 · 未写入 Host").font(tokens::UI_10_5).color(t.accent_ink)
                } else {
                    text("").font(tokens::UI_10_5).color(t.text3)
                }),
        )
}

fn composite_hint_row(s: &State, offer: &CompositeOffer, t: &tokens::Tokens) -> El {
    let _ = s;
    row()
        .key("bench-composite-hint")
        .w_full()
        .padding(6.0)
        .radius(7.0)
        .fill(t.accent_soft)
        .border(0.5, t.accent)
        .items_center()
        .justify_between()
        .gap(6.0)
        .child(
            text(offer.hint.clone())
                .font(tokens::UI_11)
                .color(t.accent_ink)
                .max_lines(2)
                .grow(1.0),
        )
        .child(
            row()
                .key("bench-composite-mount")
                .h(22.0)
                .px(7.0)
                .radius(5.0)
                .fill(t.accent)
                .center()
                .hover_fill(t.accent_hover)
                .focusable(true)
                .role("button")
                .label("复合探针一键挂载")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Err(failure) = s.bench.mount_composite_probe() {
                        s.bench.report_failure(failure);
                    }
                })
                .child(
                    text("一键挂载")
                        .font(tokens::UI_10_5)
                        .color(Color::srgb(0x0b1120)),
                ),
        )
}

fn candidate_picker(s: &State, snapshot: &DirectorySnapshot, slot: BindingRole, t: &tokens::Tokens) -> El {
    let mut list = col().key("bench-candidate-list").w_full().gap(4.0).padding(6.0).radius(9.0).fill(t.bg0).border(0.5, t.border2);
    list = list.child(
        row()
            .w_full()
            .justify_between()
            .items_center()
            .child(
                text(format!("可选设备 · {}", slot.slot_label()))
                    .font(tokens::UI_11)
                    .color(t.text3),
            )
            .child(
                text("按 stableDeviceId 绑定")
                    .font(tokens::UI_10_5)
                    .color(t.text3),
            ),
    );
    let selected_bench_id = s.bench.selected_bench_id();
    let candidates: Vec<&DiscoveredDevice> = snapshot
        .discovered
        .iter()
        .filter(|device| {
            device.role == slot
                && device.online
                && !device.ambiguous
                && selected_bench_id.is_some_and(|bench_id| {
                    s.bench
                        .device_available_for_slot(bench_id, slot, &device.stable_device_id)
                })
        })
        .collect();
    if candidates.is_empty() {
        list = list.child(text("无可用候选设备").font(tokens::UI_11).color(t.text3));
        return list;
    }
    for (index, device) in candidates.iter().enumerate() {
        let label = format!(
            "{} · {}",
            device.label,
            device.locator.clone().unwrap_or_else(|| "无运行时定位".to_string())
        );
        let stable_id = device.stable_device_id.clone();
        let device_clone: DiscoveredDevice = (*device).clone();
        list = list.child(
            row()
                .key(format!("bench-candidate-{}-{}", slot.as_str(), index))
                .w_full()
                .min_h(26.0)
                .px(6.0)
                .radius(6.0)
                .fill(t.bg2)
                .border(0.5, t.border1)
                .hover_fill(t.hover)
                .items_center()
                .justify_between()
                .gap(6.0)
                .focusable(true)
                .role("button")
                .label(format!("绑定 {}", stable_id))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    if let Err(failure) = s.bench.set_slot_from_device(slot, &device_clone) {
                        s.bench.report_failure(failure);
                    }
                })
                .child(
                    text(label)
                        .font(tokens::UI_11)
                        .color(t.text1)
                        .max_lines(1)
                        .truncate()
                        .grow(1.0),
                )
                .child(
                    text(device.stable_device_id.clone())
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    list
}

fn hardware_list(s: &State, snapshot: &DirectorySnapshot, t: &tokens::Tokens) -> El {
    let mut list = col().key("bench-hardware-list").w_full().gap(4.0);
    list = list.child(
        row()
            .key("bench-hardware-title")
            .w_full()
            .items_center()
            .child(
                text("在线物理硬件（USB 唯一序列号识别）")
                    .font(tokens::UI_11)
                    .color(t.text3),
            ),
    );
    if snapshot.discovered.is_empty() {
        list = list.child(text("未发现物理设备").font(tokens::UI_11).color(t.text3));
        return list;
    }
    for (index, device) in snapshot.discovered.iter().enumerate() {
        let assigned = s
            .bench
            .device_owner(&device.stable_device_id)
            .and_then(|owner| {
                snapshot
                    .benches
                    .iter()
                    .find(|bench| bench.bench_id == owner.bench_id)
                    .map(|bench| {
                        if owner.source == "draft" {
                            format!("{}（草稿）", bench.alias)
                        } else {
                            bench.alias.clone()
                        }
                    })
            });
        let warn = device.ambiguous;
        let right = match (&assigned, warn) {
            (_, true) => ("待绑定".to_string(), t.warn_ink),
            (Some(alias), false) => (format!("→ {alias}"), t.success_ink),
            (None, false) => ("未绑定".to_string(), t.text3),
        };
        let locator = device
            .locator
            .clone()
            .map(|locator| format!(" ({locator})"))
            .unwrap_or_default();
        list = list.child(
            row()
                .key(format!("bench-hw-{index}"))
                .w_full()
                .min_h(28.0)
                .px(7.0)
                .radius(8.0)
                .fill(t.bg0)
                .border(0.5, if warn { t.warn } else { t.border1 })
                .items_center()
                .justify_between()
                .gap(6.0)
                .child(
                    col()
                        .grow(1.0)
                        .min_w(0.0)
                        .child(
                            text(format!("{}{}", device.label, locator))
                                .font(tokens::MONO_11)
                                .color(if warn { t.warn_ink } else { t.text1 })
                                .max_lines(1)
                                .truncate(),
                        )
                        .child(
                            text(device.stable_device_id.clone())
                                .font(tokens::MONO_11)
                                .color(t.text3)
                                .max_lines(1)
                                .truncate(),
                        ),
                )
                .child(
                    text(right.0)
                        .font(tokens::UI_11)
                        .color(right.1)
                        .max_lines(1),
                ),
        );
    }
    list
}

fn live_closure_view(
    s: &State,
    inventory: &crate::bench_live::LiveBenchInventory,
    t: &tokens::Tokens,
) -> El {
    let mut page = col()
        .key("bench-live-closure")
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(t.bg0)
        .clip_corners([16.0, 0.0, 0.0, 0.0]);
    let stale_tag = if inventory.observation.stale { " · 观测陈旧" } else { "" };
    page = page.child(
        row()
            .key("bench-live-closure-head")
            .w_full()
            .h(40.0)
            .px(12.0)
            .items_center()
            .justify_between()
            .gap(8.0)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
            .child(
                text(format!("目标板卡实时盘点 · {}{stale_tag}", inventory.project_key))
                    .font(tokens::UI_13_MED)
                    .color(if inventory.observation.stale { t.warn_ink } else { t.text1 })
                    .max_lines(1)
                    .truncate()
                    .grow(1.0),
            )
            .child(live_action_btn("bench-live-closure-refresh", "刷新", t, |s, _| {
                request_live_list(s);
            }))
            .child(live_action_btn("bench-live-closure-resolve", "解析", t, |s, _| {
                request_live_resolve(s);
            }))
            .child(live_action_btn("bench-live-closure-identify", "识别", t, |s, _| {
                request_live_identify(s);
            }))
            .child(live_action_btn("bench-live-closure-bind", "绑定", t, |s, _| {
                request_live_bind(s);
            }))
            .child(live_action_btn("bench-live-closure-unbind", "解绑", t, |s, _| {
                request_live_unbind(s);
            }))
            .child(live_action_btn("bench-live-closure-logic", "逻辑分析仪", t, |s, _| {
                s.open_logic_view();
            }))
            .child(live_action_btn("bench-live-back-to-host", "返回 Host", t, |s, _| {
                s.return_to_host();
            })),
    );
    if let Some(note) = s.bench.note() {
        page = page.child(
            row()
                .key("bench-live-closure-note")
                .w_full()
                .px(12.0)
                .py(6.0)
                .fill(t.warn_soft)
                .child(text(note.to_string()).font(tokens::UI_11).color(t.warn_ink)),
        );
    }
    let mut body = col().w_full().grow(1.0).min_h(0.0).padding(12.0).gap(10.0).scroll(ScrollSpec { stick_bottom: false });
    for bench in &inventory.benches {
        let id = bench.bench_id.clone();
        let mut cards = row().w_full().gap(8.0);
        for role in BindingRole::FOUR_SLOTS {
            let card = bench.slot_card(role);
            let badge = card.map(|c| c.badge(inventory.observation.stale)).unwrap_or(ChannelBadge::Unverified);
            let detail = card
                .map(|c| format!("liveState={} status={} avail={}", c.live_state, c.status, c.available))
                .unwrap_or_else(|| "无实时通道卡".to_string());
            cards = cards.child(
                col()
                    .key(format!("bench-live-card-{}-{}", bench.bench_id, role.as_str()))
                    .grow(1.0)
                    .padding(8.0)
                    .gap(2.0)
                    .radius(8.0)
                    .fill(t.bg1)
                    .border(0.5, t.border1)
                    .child(text(format!("{} · {}", role.ui_title(), badge.label())).font(tokens::UI_12_STRONG).color(match badge {
                        ChannelBadge::Online => t.success_ink,
                        ChannelBadge::Offline => t.text3,
                        _ => t.warn_ink,
                    }))
                    .child(text(detail).font(tokens::MONO_11).color(t.text3).max_lines(2)),
            );
        }
        body = body.child(
            col()
                .key(format!("bench-live-entry-{}", bench.bench_id))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.bench.live_slots.clear();
                    s.bench.identified = None;
                    s.bench.selected_bench_id = Some(id.clone());
                })
                .w_full()
                .gap(6.0)
                .child(text(format!("{} ({}) · rev {}", bench.alias, bench.profile_ref, bench.binding_revision)).font(tokens::UI_12_MED).color(t.text1))
                .child(cards),
        );
    }
    if !inventory.candidates.is_empty() {
        body = body.child(text(format!("未绑定候选设备（{}）", inventory.candidates.len())).font(tokens::UI_12_MED).color(t.text2));
        for cand in &inventory.candidates {
            let id = cand.candidate_id.clone();
            body = body.child(
                text(format!("{} · {} · status={} · identity={}", cand.candidate_id, cand.channel, cand.status, cand.identity_status))
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| { s.bench.choose_candidate(&id); })
                    .font(tokens::MONO_11)
                    .color(t.text3),
            );
        }
    }
    page.child(body)
}

/// 目标板卡闭环主视图（项目 → bench → 四通道状态 + 歧义/唯一在线解析提示）。
pub(crate) fn closure_view(s: &State, t: &tokens::Tokens) -> El {
    let Some(snapshot) = s.bench.directory() else {
        if let Some(inventory) = s.bench.live_inventory() {
            return live_closure_view(s, inventory, t);
        }
        return el().key("bench-closure-empty");
    };
    let mut page = col()
        .key("bench-closure")
        .w_full()
        .h_full()
        .min_h(0.0)
        .fill(t.bg0)
        .clip_corners([16.0, 0.0, 0.0, 0.0]);
    let bench = s.bench.selected_bench();
    let title = match bench {
        Some(bench) => format!(
            "目标板卡 · {}（{}）· {}",
            bench.alias,
            bench.profile_ref,
            s.bench.selected_channel().ui_title()
        ),
        None => format!("项目 · {}", snapshot.project_label),
    };
    page = page.child(
        row()
            .key("bench-closure-head")
            .w_full()
            .h(40.0)
            .px(12.0)
            .items_center()
            .justify_between()
            .gap(8.0)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
            .child(
                text(title)
                    .font(tokens::UI_13_MED)
                    .color(t.text1)
                    .max_lines(1)
                    .truncate()
                    .grow(1.0),
            )
            .child(
                row()
                    .key("bench-back-to-host")
                    .h(24.0)
                    .px(8.0)
                    .radius(6.0)
                    .fill(t.bg2)
                    .border(0.5, t.border2)
                    .hover_fill(t.hover)
                    .center()
                    .focusable(true)
                    .role("button")
                    .label("返回 Host")
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| s.return_to_host())
                    .on_key(|s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
                        let activate = matches!(ev.key, rune::Key::Enter)
                            || matches!(&ev.key, rune::Key::Text(value) if value == " ");
                        if activate {
                            s.return_to_host();
                            true
                        } else {
                            false
                        }
                    })
                    .child(text("返回 Host").font(tokens::UI_10_5).color(t.text2)),
            )
            .child(
                text("本地只读投影 · 不写入 Host")
                    .font(tokens::UI_10_5)
                    .color(t.text3)
                    .max_lines(1),
            ),
    );
    let resolution = s.bench.resolve_outcome();
    let bench_ambiguity = s.bench.ambiguity_report();
    if let Some(report) = &bench_ambiguity {
        page = page.child(display::presence_banner(
            t,
            display::PresenceTone::Warn,
            format!("目标板卡歧义：{}", report.summary),
            Some(format!(
                "{}（{}）：明窗拒绝静默猜测，请在左下角「设备管理」点选归属。",
                report.code, report.reason
            )),
        ));
    } else {
        if let Some(report) = s.bench.unassigned_ambiguity_report() {
            page = page.child(display::presence_banner(
                t,
                display::PresenceTone::Warn,
                format!("未归属设备歧义：{}", report.summary),
                Some(format!(
                    "{}（{}）：未归属发现设备不参与 bench_resolve 唯一在线板卡解析；请在左下角「设备管理」显式归属。",
                    report.code, report.reason
                )),
            ));
        }
        match resolution {
            ResolveOutcome::UniqueOnline { alias, .. } => {
                page = page.child(
                    row()
                        .key("bench-auto-resolve")
                        .w_full()
                        .px(12.0)
                        .py(6.0)
                        .fill(t.success_soft)
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.success)
                        .items_center()
                        .gap(7.0)
                        .child(crate::icons::dot(6.0, t.success))
                        .child(
                            text(format!(
                                "已自动解析唯一在线板卡：{alias}（bench_resolve 可省略 benchId；当前项目仅此一块在线）"
                            ))
                            .font(tokens::UI_12_MED)
                            .color(t.success_ink)
                            .max_lines(2),
                        ),
                );
            }
            ResolveOutcome::NoOnlineBench => {
                page = page.child(
                    row()
                        .key("bench-auto-resolve")
                        .w_full()
                        .px(12.0)
                        .py(6.0)
                        .items_center()
                        .gap(7.0)
                        .child(crate::icons::dot(6.0, t.text3))
                        .child(
                            text("当前项目没有在线板卡：bench_resolve 不会盲目选择。")
                                .font(tokens::UI_12)
                                .color(t.text3),
                        ),
                );
            }
            ResolveOutcome::Unavailable { code, message } => {
                page = page.child(display::presence_banner(
                    t,
                    display::PresenceTone::Warn,
                    format!("目标板卡未验证：{message}"),
                    Some(format!(
                        "{code}：runtime 必须同时满足 online=true 且 verified=true 才允许唯一在线自动解析。"
                    )),
                ));
            }
            ResolveOutcome::Ambiguous { .. } => {}
        }
    }
    let mut body = col()
        .key("bench-closure-body")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .padding(12.0)
        .gap(8.0)
        .scroll(ScrollSpec { stick_bottom: false });
    if let Some(bench) = bench {
        let mut cards = row().key("bench-channel-cards").w_full().gap(8.0);
        for role in BindingRole::FOUR_SLOTS {
            cards = cards.child(channel_card(s, bench, role, t));
        }
        body = body.child(cards);
        if bench.binding(BindingRole::Ssh).is_some() {
            body = body.child(channel_card(s, bench, BindingRole::Ssh, t));
        }
        body = body.child(
            col()
                .key("bench-channel-detail")
                .w_full()
                .gap(2.0)
                .child(
                    text(format!(
                        "benchId: {} · targetId: {} · bindingRevision: {}",
                        bench.bench_id, bench.target_id, bench.binding_revision
                    ))
                    .font(tokens::MONO_11)
                    .color(t.text3)
                    .max_lines(2),
                )
                .child(
                    text("运行时在线/占用/歧义/COM 定位仅为临时 UI 状态，不写入持久绑定。")
                        .font(tokens::UI_11)
                        .color(t.text3)
                        .max_lines(2),
                ),
        );
    } else {
        body = body.child(
            text("当前项目尚无目标板卡记录")
                .font(tokens::UI_12)
                .color(t.text3),
        );
    }
    if let Some(report) = s.bench.ambiguity_report() {
        let candidates = if report.labels.is_empty() {
            "（无候选列表）".to_string()
        } else {
            report.labels.join(" / ")
        };
        body = body.child(
            text(format!("歧义候选：{candidates}"))
                .key("bench-ambiguity-candidates")
                .font(tokens::MONO_11)
                .color(t.warn_ink)
                .max_lines(2),
        );
    }
    body = body.child(
        row()
            .key("bench-legacy-passthrough-note")
            .w_full()
            .padding(8.0)
            .radius(9.0)
            .fill(t.bg1)
            .border(0.5, t.border1)
            .child(
                text("兼容策略：Bench 是便利目录（非强制准入）；未绑定 Bench 的旧工具显式参数（deviceRef / probeRef / stableId 等）仍按原契约传入，并在 Host 侧审计留痕。")
                    .font(tokens::UI_11)
                    .color(t.text2)
                    .max_lines(3),
            ),
    );
    body = body.child(
        row()
            .key("bench-backend-note")
            .w_full()
            .padding(8.0)
            .radius(9.0)
            .fill(t.bg1)
            .border(0.5, t.border1)
            .child(
                text("只读投影：bench_list / bench_resolve / bench_bind 尚未在 Host 实现；当前数据源为显式注入的 BenchProvider（测试夹具），不访问真实硬件、不写入 Host。")
                    .font(tokens::UI_11)
                    .color(t.text3)
                    .max_lines(3),
            ),
    );
    page.child(body)
}

fn channel_card(s: &State, bench: &BenchRecord, role: BindingRole, t: &tokens::Tokens) -> El {
    let binding = bench.binding(role);
    let runtime = s.bench.channel_runtime(&bench.bench_id, role);
    let badge = s.bench.channel_badge(&bench.bench_id, role);
    let status_color = match badge {
        ChannelBadge::Online => t.success_ink,
        ChannelBadge::Ambiguous | ChannelBadge::Occupied => t.warn_ink,
        ChannelBadge::Unverified => t.warn_ink,
        ChannelBadge::Offline => t.text3,
    };
    let mut card = col()
        .key(format!("bench-channel-card-{}", role.as_str()))
        .grow(1.0)
        .min_w(0.0)
        .padding(9.0)
        .gap(4.0)
        .radius(11.0)
        .fill(t.bg1)
        .border(0.5, if badge == ChannelBadge::Online { t.success } else { t.border2 });
    card = card.child(
        row()
            .w_full()
            .items_center()
            .justify_between()
            .gap(6.0)
            .child(
                text(role.ui_title())
                    .font(tokens::UI_12_STRONG)
                    .color(t.text1)
                    .max_lines(1)
                    .truncate(),
            )
            .child(channel_badge_chip(&bench.bench_id, role, badge, t)),
    );
    card = card.child(
        text(format!("{} · {}", role.badge_semantic(), badge.label()))
            .font(tokens::UI_11)
            .color(status_color)
            .max_lines(1),
    );
    card = card.child(
        text(match binding {
            Some(binding) => binding.stable_device_id.clone(),
            None => "未绑定".to_string(),
        })
        .font(tokens::MONO_11)
        .color(if binding.is_some() { t.text2 } else { t.text3 })
        .max_lines(2)
        .truncate(),
    );
    if let Some(runtime) = runtime {
        let locator = runtime
            .locator
            .clone()
            .map(|value| format!(" · 运行时定位 {value}"))
            .unwrap_or_default();
        card = card.child(
            text(format!(
                "verified={} occupied={} ambiguous={}{}",
                runtime.verified, runtime.occupied, runtime.ambiguous, locator
            ))
            .font(tokens::UI_10_5)
            .color(t.text3)
            .max_lines(2),
        );
    } else if binding.is_some() {
        card = card.child(
            text("无实时状态（运行时事实未提供）")
                .font(tokens::UI_10_5)
                .color(t.text3),
        );
    }
    card
}

/// 暴露给 `display.rs` 的可见性辅助：banner 复用既有 presence_banner 视觉。
use crate::display;

/* ─────────────────────────── 测试 ─────────────────────────── */

#[cfg(test)]
mod tests {
    use super::*;

    const PROJECT: &str = "2Mjiakongxian";
    const BENCH_ID: &str = "bench-0123456789abcdef0123456789abcdef";
    const SECOND_BENCH_ID: &str = "bench-fedcba9876543210fedcba9876543210";
    const TARGET_U5A5: &str = "stm32u5a5:0123456789abcdef01234567";
    const PROBE_ID: &str = "bench-v1:probe:usb-serial:PROBE17001300";
    const SERIAL_ID: &str = "bench-v1:serial:usb-serial:PROBE17001300:mi01";
    const POWER_ID: &str = "bench-v1:power:usb-serial:EMK3078355D";
    const LOGIC_ID: &str = "bench-v1:logic:usb-serial:PROBE17001300:mi05";
    const CH340_ID: &str = "bench-v1:serial:usb-serial:CH340SLOT4";
    const SERIALIZER: &str = "usb-descriptor-serial";

    fn full_record() -> BenchRecord {
        BenchRecord::new(
            BENCH_ID,
            PROJECT,
            TARGET_U5A5,
            "U5A5-主控板",
            "stm32u5a5",
            vec![
                Binding::new(BindingRole::Probe, PROBE_ID, SERIALIZER),
                Binding::new(BindingRole::Serial, SERIAL_ID, SERIALIZER),
                Binding::new(BindingRole::Power, POWER_ID, SERIALIZER),
                Binding::new(BindingRole::Logic, LOGIC_ID, SERIALIZER),
            ],
            0,
        )
    }

    fn full_snapshot() -> DirectorySnapshot {
        let mut snapshot = DirectorySnapshot::new(PROJECT, "2Mjiakongxian");
        snapshot.benches.push(full_record());
        snapshot.runtime.push(BenchRuntime::for_bench(
            BENCH_ID,
            vec![
                ChannelRuntime::online(BindingRole::Probe, "#17001300"),
                ChannelRuntime::online(BindingRole::Serial, "COM23"),
                ChannelRuntime::online(BindingRole::Power, "COM15"),
                ChannelRuntime::online(BindingRole::Logic, "MI_05"),
            ],
        ));
        snapshot.discovered = vec![
            DiscoveredDevice::new(BindingRole::Probe, PROBE_ID, SERIALIZER, "SkylightProbe_U5 #17001300", Some("#17001300"))
                .composite("17001300"),
            DiscoveredDevice::new(BindingRole::Serial, SERIAL_ID, SERIALIZER, "探针 #17001300 UART_A", Some("COM23"))
                .composite("17001300"),
            DiscoveredDevice::new(BindingRole::Power, POWER_ID, SERIALIZER, "PA-EMK850+ #3078355D", Some("COM15")),
            DiscoveredDevice::new(BindingRole::Logic, LOGIC_ID, SERIALIZER, "探针 #17001300 PSSI 16-bit", Some("MI_05"))
                .composite("17001300"),
            DiscoveredDevice::new(BindingRole::Serial, CH340_ID, SERIALIZER, "CH340 USB-TTL", Some("COM18")),
        ];
        snapshot
    }

    fn composite_snapshot() -> DirectorySnapshot {
        let mut snapshot = DirectorySnapshot::new(PROJECT, "2Mjiakongxian");
        snapshot.benches.push(BenchRecord::new(
            BENCH_ID,
            PROJECT,
            TARGET_U5A5,
            "U5A5-主控板",
            "stm32u5a5",
            vec![Binding::new(BindingRole::Probe, PROBE_ID, SERIALIZER)],
            0,
        ));
        snapshot.runtime.push(BenchRuntime {
            bench_id: BENCH_ID.to_string(),
            online: true,
            ambiguous: false,
            occupied: false,
            verified: true,
            target_generation: 1,
            channels: vec![ChannelRuntime::online(BindingRole::Probe, "#17001300")],
        });
        snapshot.discovered = vec![
            DiscoveredDevice::new(BindingRole::Probe, PROBE_ID, SERIALIZER, "SkylightProbe_U5 #17001300", Some("#17001300"))
                .composite("17001300"),
            DiscoveredDevice::new(BindingRole::Serial, SERIAL_ID, SERIALIZER, "探针 #17001300 UART_A", Some("COM23"))
                .composite("17001300"),
            DiscoveredDevice::new(BindingRole::Logic, LOGIC_ID, SERIALIZER, "探针 #17001300 PSSI 16-bit", Some("MI_05"))
                .composite("17001300"),
        ];
        snapshot
    }

    fn bench_state(snapshot: DirectorySnapshot) -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_selected = None;
        s.host_tabs.clear();
        s.selected = false;
        s.tab_open = false;
        s.drawer_open = true;
        s.bench = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        s
    }

    fn render_view(s: State, w: f32, h: f32) -> Vec<rune::ElementInfo> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.elements()
    }

    fn find_key<'a>(elements: &'a [rune::ElementInfo], key: &str) -> Option<&'a rune::ElementInfo> {
        elements.iter().find(|element| !element.exiting && element.key.as_deref() == Some(key))
    }

    fn has_key(elements: &[rune::ElementInfo], key: &str) -> bool {
        find_key(elements, key).is_some()
    }

    fn has_text(elements: &[rune::ElementInfo], needle: &str) -> bool {
        elements.iter().any(|element| {
            !element.exiting
                && (element.text.as_deref().is_some_and(|value| value.contains(needle))
                    || element.label.as_deref().is_some_and(|value| value.contains(needle)))
        })
    }

    fn label_of<'a>(elements: &'a [rune::ElementInfo], key: &str) -> &'a str {
        find_key(elements, key)
            .and_then(|element| element.label.as_deref())
            .unwrap_or("")
    }

    /* ── 契约常量 / 行为向量交叉核对（执行真实 host/bench-contract.js） ── */

    const CONTRACT_NODE_SCRIPT: &str = r#"
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const contract = await import(pathToFileURL(process.argv[1]).href);
const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
const constants = {};
for (const key of Object.keys(contract).sort()) {
  const value = contract[key];
  if (typeof value === 'function') continue;
  constants[key] = value instanceof RegExp ? { source: value.source, flags: value.flags } : value;
}
const utf8 = new TextEncoder().encode(JSON.stringify(constants));
let hash = 0xcbf29ce484222325n;
for (const byte of utf8) {
  hash ^= BigInt(byte);
  hash = BigInt.asUintN(64, hash * 0x100000001b3n);
}
const failure = (r) => ({ ok: false, code: r.code, reason: r.reason });
const vectors = {};
if (input.normalizeMac !== undefined) {
  vectors.normalizeMac = input.normalizeMac.map((v) => contract.normalizeMacAddress(v));
  vectors.normalizeTarget = input.normalizeTarget.map((v) => {
    const r = contract.normalizeTargetId(v);
    return r.ok ? { ok: true, targetId: r.targetId, profileRef: r.profileRef } : failure(r);
  });
  vectors.parseStable = input.parseStable.map((v) => {
    const r = contract.parseStableDeviceId(v);
    return r.ok
      ? { ok: true, role: r.role, kind: r.kind, canonical: r.canonical, caseRule: r.caseRule }
      : failure(r);
  });
  vectors.normalizeSsh = input.normalizeSsh.map((v) => contract.normalizeSshFingerprintToken(v));
  vectors.normalizeVidPid = input.normalizeVidPid.map(([v, p]) => {
    const r = contract.normalizeVidPidPair(v === null ? undefined : v, p === null ? undefined : p);
    return r.ok ? { ok: true, vidPid: r.vidPid } : { ok: false, reason: r.reason };
  });
  vectors.identitySource = input.identitySource.map(([kind, source]) => {
    const r = contract.identitySourceFailure(kind, source === null ? undefined : source);
    return r === null ? { ok: true } : failure(r);
  });
  vectors.bindableRole = input.bindableRole.map((role) => {
    const r = contract.bindableRoleProblem(role);
    return r === null ? { ok: true } : failure(r);
  });
  vectors.credentialRef = input.credentialRef.map((v) => contract.credentialRefProblem(v === null ? undefined : v));
  vectors.alias = input.alias.map((v) => contract.benchAliasProblem(v) === null);
  vectors.collisionSalt = input.collisionSalt.map((v) => {
    const r = contract.normalizeCollisionSalt(v);
    return r.ok ? { ok: true, kind: r.kind, canonical: r.canonical } : { ok: false, reason: r.reason };
  });
  {
    const r = contract.normalizeCollisionSalt(-0);
    vectors.collisionSaltNegZero = r.ok ? { ok: true, kind: r.kind, canonical: r.canonical } : { ok: false, reason: r.reason };
  }
  vectors.bindings = input.bindings.map((record) => {
    const r = contract.validateBinding(record, undefined, false);
    return r.ok ? { ok: true } : failure(r);
  });
}
process.stdout.write(JSON.stringify({ constants, constantsHash: hash.toString(16).padStart(16, '0'), vectors }));
"#;

    fn node_binary() -> std::path::PathBuf {
        let candidates: Vec<std::path::PathBuf> = [
            std::env::var("NODE_BIN").ok().map(std::path::PathBuf::from),
            Some(std::path::PathBuf::from("node")),
            Some(std::path::PathBuf::from(r"C:\Program Files\nodejs\node.exe")),
            Some(std::path::PathBuf::from("/mnt/c/Program Files/nodejs/node.exe")),
        ]
        .into_iter()
        .flatten()
        .collect();
        for candidate in candidates {
            let ok = std::process::Command::new(&candidate)
                .arg("--version")
                .output()
                .is_ok_and(|output| output.status.success());
            if ok {
                return candidate;
            }
        }
        panic!("node executable not found for cross-language contract probe");
    }

    fn contract_js_path() -> std::path::PathBuf {
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../host/bench-contract.js")
    }

    fn run_contract_probe(input: &Json) -> Json {
        use std::io::Write as _;
        let path = contract_js_path();
        let mut command = std::process::Command::new(node_binary());
        command
            .arg("--input-type=module")
            .arg("-e")
            .arg(CONTRACT_NODE_SCRIPT)
            .arg(path.to_string_lossy().to_string())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = command.spawn().unwrap_or_else(|error| panic!("spawn node: {error}"));
        {
            let mut stdin = child.stdin.take().expect("node stdin");
            let mut text = String::new();
            super::write_json(input, &mut text);
            stdin.write_all(text.as_bytes()).expect("write probe input");
        }
        let output = child.wait_with_output().expect("wait node probe");
        assert!(
            output.status.success(),
            "node contract probe failed for {}: {}",
            path.display(),
            String::from_utf8_lossy(&output.stderr)
        );
        parse_json(&String::from_utf8_lossy(&output.stdout)).expect("node probe output JSON")
    }

    fn j_str(value: &str) -> Json {
        Json::String(value.to_string())
    }

    fn j_strs(items: &[&str]) -> Json {
        Json::Array(items.iter().map(|item| j_str(item)).collect())
    }

    fn j_opt_str(value: Option<&str>) -> Json {
        value.map_or(Json::Null, j_str)
    }

    fn j_failure(code: &str, reason: &str) -> Json {
        Json::Object(vec![
            ("ok".to_string(), Json::Bool(false)),
            ("code".to_string(), j_str(code)),
            ("reason".to_string(), j_str(reason)),
        ])
    }

    fn j_failure_reason(reason: &str) -> Json {
        Json::Object(vec![
            ("ok".to_string(), Json::Bool(false)),
            ("reason".to_string(), j_str(reason)),
        ])
    }

    fn j_obj_strs(pairs: &[(&str, &str)]) -> Json {
        Json::Object(
            pairs
                .iter()
                .map(|(key, value)| (key.to_string(), j_str(value)))
                .collect(),
        )
    }

    fn j_obj_arrays(pairs: &[(&str, &[&str])]) -> Json {
        Json::Object(
            pairs
                .iter()
                .map(|(key, values)| (key.to_string(), j_strs(values)))
                .collect(),
        )
    }

    fn j_regex(source: &str, flags: &str) -> Json {
        Json::Object(vec![
            ("source".to_string(), j_str(source)),
            ("flags".to_string(), j_str(flags)),
        ])
    }

    fn json_text(value: &Json) -> String {
        let mut out = String::new();
        super::write_json(value, &mut out);
        out
    }

    fn assert_json_eq(actual: &Json, expected: &Json, label: &str) {
        assert_eq!(
            json_text(actual),
            json_text(expected),
            "contract mismatch for {label}"
        );
    }

    fn lookup_case_rule(kind: &str) -> &'static str {
        STABLE_ID_CASE_RULES
            .iter()
            .find(|(name, _)| *name == kind)
            .map(|(_, rule)| *rule)
            .unwrap_or("")
    }

    #[test]
    fn contract_constants_cross_check_against_host_bench_contract_js() {
        let path = contract_js_path();
        assert!(path.is_file(), "missing contract JS at {}", path.display());
        let probe = run_contract_probe(&Json::Object(Vec::new()));
        let constants = probe.get("constants").expect("constants");
        let as_strings: Vec<&str> = BENCH_ERROR_CODES.to_vec();
        let error_keys: &[&str] = &[
            "UNSTABLE_DEVICE_ID",
            "DUPLICATE_TARGET",
            "DUPLICATE_BINDING",
            "BINDING_CONFLICT",
            "DEVICE_ALREADY_BOUND",
            "DEVICE_AMBIGUOUS",
            "IDENTITY_MISMATCH",
            "DEVICE_IN_USE",
            "TARGET_UNVERIFIED",
            "SCOPE_REQUIRED",
            "TARGET_PROFILE_UNSUPPORTED",
            "ID_COLLISION",
            "REVISION_CONFLICT",
            "UNSUPPORTED_BINDING_ROLE",
            "RTT_NOT_BINDABLE",
            "SECRET_FIELD_FORBIDDEN",
            "INVALID_BINDING",
            "INVALID_BENCH",
            "INVALID_CREDENTIAL_REF",
            "INVALID_CARD",
        ];
        assert_eq!(error_keys.len(), as_strings.len());
        let expected_codes = Json::Object(
            error_keys
                .iter()
                .zip(as_strings.iter())
                .map(|(key, value)| ((*key).to_string(), j_str(value)))
                .collect(),
        );
        let identity_keys: &[&str] = &[
            "USB_DESCRIPTOR_SERIAL",
            "PNP_SERIAL_VERIFIED",
            "USB_MAC",
            "CHIP_UID24",
            "EMK_PNP_SERIAL",
            "SSH_CONFIGURED_HOST_KEY",
        ];
        assert_eq!(identity_keys.len(), TRUSTED_IDENTITY_SOURCES.len());
        let expected_identity_source = Json::Object(
            identity_keys
                .iter()
                .zip(TRUSTED_IDENTITY_SOURCES.iter())
                .map(|(key, value)| ((*key).to_string(), j_str(value)))
                .collect(),
        );
        let expected_profile_formats = Json::Object(
            TARGET_PROFILE_FORMATS
                .iter()
                .map(|(key, profile, kind, case_rule, pattern)| {
                    (
                        (*key).to_string(),
                        Json::Object(vec![
                            ("profileRef".to_string(), j_str(profile)),
                            ("idKind".to_string(), j_str(kind)),
                            ("caseRule".to_string(), j_str(case_rule)),
                            ("pattern".to_string(), j_str(pattern)),
                        ]),
                    )
                })
                .collect(),
        );
        let checks: Vec<(&str, Json)> = vec![
            ("BENCH_CONTRACT_VERSION", Json::Number(1.0)),
            ("BENCH_STATE_VERSION", Json::Number(1.0)),
            ("BENCH_SNAPSHOT_MAX_LENGTH", Json::Number(BENCH_SNAPSHOT_MAX_LENGTH as f64)),
            ("CHANNEL_KEYS", j_strs(CHANNEL_KEYS)),
            ("BINDABLE_CHANNEL_ROLES", j_strs(BINDABLE_CHANNEL_ROLES)),
            ("NON_BINDABLE_CHANNEL_ROLES", j_strs(NON_BINDABLE_CHANNEL_ROLES)),
            ("STABLE_ID_ROLES", j_strs(STABLE_ID_ROLES)),
            ("STABLE_DEVICE_ID_PREFIX", j_str(STABLE_DEVICE_ID_PREFIX)),
            ("STABLE_ID_KINDS", j_strs(STABLE_ID_KINDS)),
            ("STABLE_ID_CASE_RULES", j_obj_strs(STABLE_ID_CASE_RULES)),
            ("ROLE_ALLOWED_STABLE_ID_KINDS", j_obj_arrays(ROLE_ALLOWED_STABLE_ID_KINDS)),
            ("IDENTITY_SOURCE", expected_identity_source),
            ("TRUSTED_IDENTITY_SOURCES", j_strs(TRUSTED_IDENTITY_SOURCES)),
            ("CANDIDATE_ONLY_IDENTITY_SOURCES", j_strs(CANDIDATE_ONLY_IDENTITY_SOURCES)),
            ("FORBIDDEN_IDENTITY_SOURCES", j_strs(FORBIDDEN_IDENTITY_SOURCES)),
            ("KIND_ALLOWED_IDENTITY_SOURCES", j_obj_arrays(KIND_ALLOWED_IDENTITY_SOURCES)),
            ("TARGET_PROFILES", j_strs(TARGET_PROFILES)),
            ("UNSUPPORTED_TARGET_PROFILES", j_strs(UNSUPPORTED_TARGET_PROFILES)),
            ("TARGET_PROFILE_FORMATS", expected_profile_formats),
            ("BENCH_ID_DOMAIN", j_str(BENCH_ID_DOMAIN)),
            ("BENCH_ID_INPUT_VERSION", Json::Number(BENCH_ID_INPUT_VERSION as f64)),
            ("BENCH_ID_HEX_LENGTH", Json::Number(BENCH_ID_HEX_LENGTH as f64)),
            ("BENCH_ID_FIELDS", j_strs(BENCH_ID_FIELDS)),
            ("BINDING_FIELDS", j_strs(BINDING_FIELDS)),
            ("BINDING_REQUIRED_FIELDS", j_strs(BINDING_REQUIRED_FIELDS)),
            ("FORBIDDEN_SECRET_FIELDS", j_strs(FORBIDDEN_SECRET_FIELDS)),
            ("BENCH_RECORD_FIELDS", j_strs(BENCH_RECORD_FIELDS)),
            ("BENCH_RECORD_OPTIONAL_FIELDS", j_strs(BENCH_RECORD_OPTIONAL_FIELDS)),
            ("REQUIRED_CONFLICT_CODES", j_strs(REQUIRED_CONFLICT_CODES)),
            ("BENCH_ERROR_CODES", expected_codes),
            ("BENCH_CONFLICT_CODES", j_strs(BENCH_ERROR_CODES)),
            (
                "STABLE_DEVICE_ID_PATTERN",
                j_regex(r"^bench-v1:([a-z0-9-]+):([a-z0-9-]+):(.+)$", ""),
            ),
            (
                "USB_SERIAL_CANONICAL_PATTERN",
                j_regex(r"^[A-Za-z0-9._:-]{1,128}$", ""),
            ),
            (
                "PNP_SERIAL_CANONICAL_PATTERN",
                j_regex(r"^[A-Z0-9._:-]{1,128}$", ""),
            ),
            (
                "USB_MAC_CANONICAL_PATTERN",
                j_regex(r"^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$", ""),
            ),
            (
                "CHIP_UID24_CANONICAL_PATTERN",
                j_regex(r"^[0-9a-f]{24}$", ""),
            ),
            (
                "SSH_HOST_CANONICAL_PATTERN",
                j_regex(r"^[a-z][a-z0-9-]{0,63}:sha256-[A-Za-z0-9_-]{43}$", ""),
            ),
            ("HOST_REF_PATTERN", j_regex(r"^[a-z][a-z0-9-]{0,63}$", "")),
            (
                "FINGERPRINT_INPUT_PATTERN",
                j_regex(r"^SHA256:([A-Za-z0-9+/_-]{43})(?:={0,2})$", "iu"),
            ),
            ("CREDENTIAL_REF_PATTERN", j_regex(r"^credref:v1:[A-Za-z0-9_-]{8,128}$", "")),
            ("OPAQUE_REF_PATTERN", j_regex(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$", "")),
            ("BENCH_ID_PATTERN", j_regex(r"^bench-[0-9a-f]{32}$", "")),
            ("COLLISION_SALT_HEX_PATTERN", j_regex(r"^[0-9a-fA-F]{1,32}$", "u")),
        ];
        for (name, expected) in &checks {
            let actual = constants
                .get(name)
                .unwrap_or_else(|| panic!("host contract missing exported constant {name}"));
            assert_json_eq(actual, expected, name);
        }
        // 全量导出常量指纹：任何一侧（含卡片/清单常量）新增/删除/改值都会使本测试变红。
        assert_eq!(
            probe.get("constantsHash").and_then(Json::as_str),
            Some("3d4b158a51706dad"),
            "host/bench-contract.js exported constants drifted; update Rust cross-check and mirrors together"
        );
        assert_eq!(BENCH_CONTRACT_VERSION, 1);
        assert_eq!(BENCH_STATE_VERSION, 1);
    }

    fn binding_edit(base: &Json, key: &str, value: Option<Json>) -> Json {
        let mut entries = match base {
            Json::Object(entries) => entries.clone(),
            _ => panic!("binding fixture must be object"),
        };
        entries.retain(|(name, _)| name != key);
        if let Some(value) = value {
            entries.push((key.to_string(), value));
        }
        Json::Object(entries)
    }

    fn json_pairs(pairs: &[(&str, Json)]) -> Json {
        Json::Object(
            pairs
                .iter()
                .map(|(key, value)| ((*key).to_string(), value.clone()))
                .collect(),
        )
    }

    #[test]
    fn contract_behavior_vectors_match_host_bench_contract_js() {
        let fingerprint = format!("SHA256:{}", "A".repeat(43));
        let ssh_id = format!("bench-v1:ssh:ssh-host:bench-host-1:sha256-{}", "A".repeat(43));
        let ssh_json = Binding::new(BindingRole::Ssh, &ssh_id, "ssh-configured-host-key")
            .with_host("bench-host-1", &fingerprint, "credref:v1:abcdefgh")
            .to_json();

        // 归一化 / 大小写 / 格式向量（输入由 Rust 侧构造并交给真实 JS 合约执行）。
        let normalize_mac: Vec<&str> = vec![
            "AA:BB:CC:DD:EE:FF",
            "aa-bb-cc-dd-ee-ff",
            "AABBCCDDEEFF",
            "aa:bb:cc:dd:ee",
            " AA:BB:CC:DD:EE:FF",
            "COM23",
            "USB#VID_1209&PID_0001",
        ];
        let normalize_target: Vec<&str> = vec![
            "esp32s3:aa-bb-cc-dd-ee-ff",
            "esp32s3:AA:BB:CC:DD:EE:FF",
            "STM32U5A5:0123456789ABCDEF01234567",
            "stm32u5a5:0123456789abcdef01234567",
            "stm32u5a5:xyz",
            "arm-cortex-m:xyz",
            "esp32s3",
            " COM3",
            "COM23",
            "esp32s3:COM23",
            "",
        ];
        let ssh_ok_token = format!("{}E", "A".repeat(42));
        let ssh_ok_inputs = vec![
            format!("SHA256:{ssh_ok_token}"),
            format!("sha256:{ssh_ok_token}"),
            format!("SHA256:{ssh_ok_token}=="),
            format!("SHA256:{}D", "A".repeat(42)),
            format!("SHA256:{}E", "a".repeat(42)),
            "SHA256:short".to_string(),
            "not-a-fingerprint".to_string(),
        ];
        let ssh_ok_refs: Vec<&str> = ssh_ok_inputs.iter().map(String::as_str).collect();
        let parse_stable_inputs: Vec<String> = vec![
            "bench-v1:probe:usb-serial:PROBE17001300".to_string(),
            "bench-v1:probe:usb-serial:probe17001300".to_string(),
            "bench-v1:probe:pnp-serial:AB-12".to_string(),
            "bench-v1:probe:pnp-serial:ab-12".to_string(),
            "bench-v1:serial:usb-mac:AA:BB:CC:DD:EE:FF".to_string(),
            "bench-v1:serial:usb-mac:aa:bb:cc:dd:ee:ff".to_string(),
            "bench-v1:serial:usb-mac:AA-BB-CC-DD-EE-FF".to_string(),
            "bench-v1:serial:chip-uid24:0123456789abcdef01234567".to_string(),
            "bench-v1:serial:chip-uid24:0123456789ABCDEF01234567".to_string(),
            ssh_id.clone(),
            "bench-v1:rtt:usb-serial:X".to_string(),
            "bench-v1:debug:usb-serial:X".to_string(),
            "bench-v1:probe:weird:X".to_string(),
            "bench-v1:probe:usb-serial:".to_string(),
            "bench-v1:PROBE:usb-serial:X".to_string(),
            "COM23".to_string(),
            "bench-v1:probe:usb-serial:COM23".to_string(),
        ];
        let parse_stable_refs: Vec<&str> = parse_stable_inputs.iter().map(String::as_str).collect();
        let vid_pid_inputs: Vec<(Option<&str>, Option<&str>)> = vec![
            (None, None),
            (Some("0x1209"), Some("0001")),
            (Some("0x1209"), None),
            (None, Some("0001")),
            (Some("abcd"), Some("xyz")),
            (Some(" 0x1a2b "), Some(" 0X000C ")),
        ];
        let identity_source_inputs: Vec<(&str, Option<&str>)> = vec![
            ("usb-serial", None),
            ("usb-serial", Some("")),
            ("usb-serial", Some("com-path")),
            ("usb-serial", Some("mdns-discovery")),
            ("usb-serial", Some("nope")),
            ("unknown-kind", Some("usb-descriptor-serial")),
            ("usb-serial", Some("usb-mac")),
            ("pnp-serial", Some("pnp-serial-verified")),
            ("pnp-serial", Some("emk-pnp-serial")),
            ("usb-mac", Some("usb-mac")),
            ("chip-uid24", Some("chip-uid24")),
            ("ssh-host", Some("ssh-configured-host-key")),
            ("usb-serial", Some("pnp-serial-verified")),
            ("usb-serial", Some("pnp-instance")),
            ("pnp-serial", Some("lan-scan")),
        ];
        let bindable_roles = vec!["rtt", "debug", "probe", "target", "unknown", ""];
        let credential_refs = vec![
            None,
            Some(""),
            Some("credref:v1:abcdefgh"),
            Some("credref:v1:abc"),
            Some("credref:v1:abcdefgh!"),
            Some("plain-secret"),
            Some("credref:v1:abc_def-123"),
        ];
        let long_alias = "a".repeat(128);
        let too_long_alias = "a".repeat(129);
        let alias_inputs = vec![
            "U5A5-主控板",
            " U5A5",
            "U5A5 ",
            "",
            "   ",
            long_alias.as_str(),
            too_long_alias.as_str(),
            "x\u{202e}y",
            "\u{0007}",
        ];
        let collision_salt_inputs: Vec<Json> = vec![
            Json::Null,
            Json::Number(0.0),
            Json::Number(1.0),
            Json::Number(-1.0),
            Json::Number(1.5),
            Json::Number(9007199254740991.0),
            Json::Number(9007199254740992.0),
            j_str("000A"),
            j_str("00"),
            j_str("zz"),
            j_str(&"a".repeat(33)),
            j_str(""),
            Json::Bool(true),
            Json::Array(Vec::new()),
        ];
        let probe_json = full_record().binding(BindingRole::Probe).unwrap().to_json();
        let serial_json = full_record().binding(BindingRole::Serial).unwrap().to_json();
        let ssh_other_fp = format!("SHA256:{}Q", "A".repeat(42));
        let binding_cases: Vec<Json> = vec![
            probe_json.clone(),
            binding_edit(&probe_json, "password", Some(j_str("secret"))),
            binding_edit(&probe_json, "bogus", Some(Json::Bool(true))),
            binding_edit(
                &binding_edit(&probe_json, "role", Some(j_str("rtt"))),
                "bogus",
                Some(Json::Bool(true)),
            ),
            binding_edit(&probe_json, "role", Some(j_str("debug"))),
            binding_edit(&probe_json, "role", None),
            binding_edit(&probe_json, "stableDeviceId", None),
            binding_edit(&probe_json, "stableDeviceId", Some(j_str("COM23"))),
            binding_edit(
                &probe_json,
                "stableDeviceId",
                Some(j_str("bench-v1:serial:usb-serial:OTHERPROBE")),
            ),
            binding_edit(
                &binding_edit(&probe_json, "role", Some(j_str("serial"))),
                "stableDeviceId",
                Some(j_str(&ssh_id)),
            ),
            binding_edit(&serial_json, "identitySource", Some(j_str("com-path"))),
            binding_edit(&serial_json, "identitySource", Some(j_str("mdns-discovery"))),
            binding_edit(&serial_json, "identitySource", Some(Json::Null)),
            binding_edit(&serial_json, "probeRef", Some(j_str("probe-ref"))),
            binding_edit(&serial_json, "deviceRef", Some(j_str("COM23"))),
            binding_edit(&serial_json, "vendorId", Some(j_str("0x1209"))),
            binding_edit(&serial_json, "credentialRef", Some(j_str("plain"))),
            binding_edit(&serial_json, "hostRef", Some(j_str("bench-host-1"))),
            ssh_json.clone(),
            binding_edit(&ssh_json, "credentialRef", None),
            binding_edit(&ssh_json, "hostRef", None),
            binding_edit(&ssh_json, "hostKeyFingerprint", None),
            binding_edit(&ssh_json, "fingerprint", Some(j_str(&ssh_other_fp))),
            binding_edit(&ssh_json, "hostRef", Some(j_str("other-host"))),
            binding_edit(
                &serial_json,
                "stableDeviceId",
                Some(j_str("bench-v1:serial:pnp-serial:lower")),
            ),
            binding_edit(
                &probe_json,
                "stableDeviceId",
                Some(j_str("bench-v1:probe:usb-serial:COM23")),
            ),
        ];

        let mut input_pairs: Vec<(&str, Json)> = Vec::new();
        input_pairs.push(("normalizeMac", j_strs(&normalize_mac)));
        input_pairs.push(("normalizeTarget", j_strs(&normalize_target)));
        input_pairs.push((
            "parseStable",
            Json::Array(parse_stable_refs.iter().map(|v| j_str(v)).collect()),
        ));
        input_pairs.push((
            "normalizeSsh",
            Json::Array(ssh_ok_refs.iter().map(|v| j_str(v)).collect()),
        ));
        input_pairs.push((
            "normalizeVidPid",
            Json::Array(
                vid_pid_inputs
                    .iter()
                    .map(|(vendor, product)| Json::Array(vec![j_opt_str(*vendor), j_opt_str(*product)]))
                    .collect(),
            ),
        ));
        input_pairs.push((
            "identitySource",
            Json::Array(
                identity_source_inputs
                    .iter()
                    .map(|(kind, source)| Json::Array(vec![j_str(kind), j_opt_str(*source)]))
                    .collect(),
            ),
        ));
        input_pairs.push(("bindableRole", j_strs(&bindable_roles)));
        input_pairs.push((
            "credentialRef",
            Json::Array(credential_refs.iter().map(|v| j_opt_str(*v)).collect()),
        ));
        input_pairs.push(("alias", j_strs(&alias_inputs)));
        input_pairs.push(("collisionSalt", Json::Array(collision_salt_inputs.clone())));
        input_pairs.push(("bindings", Json::Array(binding_cases.clone())));
        let probe = run_contract_probe(&json_pairs(&input_pairs));
        let vectors = probe.get("vectors").expect("vectors");

        // normalizeMac
        let expected_mac = Json::Array(
            normalize_mac
                .iter()
                .map(|value| j_opt_str(normalize_mac_address(value).as_deref()))
                .collect(),
        );
        assert_json_eq(vectors.get("normalizeMac").unwrap(), &expected_mac, "normalizeMac");

        // normalizeTarget
        let expected_target = Json::Array(
            normalize_target
                .iter()
                .map(|value| match normalize_target_id(value) {
                    Ok(target) => json_pairs(&[
                        ("ok", Json::Bool(true)),
                        ("targetId", j_str(&target.target_id)),
                        ("profileRef", j_str(target.profile_ref)),
                    ]),
                    Err(failure) => j_failure(failure.code, failure.reason),
                })
                .collect(),
        );
        assert_json_eq(vectors.get("normalizeTarget").unwrap(), &expected_target, "normalizeTarget");

        // parseStable
        let expected_stable = Json::Array(
            parse_stable_refs
                .iter()
                .map(|value| match parse_stable_device_id(value) {
                    Ok(parsed) => json_pairs(&[
                        ("ok", Json::Bool(true)),
                        ("role", j_str(&parsed.role)),
                        ("kind", j_str(parsed.kind)),
                        ("canonical", j_str(&parsed.canonical)),
                        ("caseRule", j_str(lookup_case_rule(parsed.kind))),
                    ]),
                    Err(failure) => j_failure(failure.code, failure.reason),
                })
                .collect(),
        );
        assert_json_eq(vectors.get("parseStable").unwrap(), &expected_stable, "parseStable");

        // normalizeSsh
        let expected_ssh = Json::Array(
            ssh_ok_refs
                .iter()
                .map(|value| j_opt_str(normalize_ssh_fingerprint_token(value).as_deref()))
                .collect(),
        );
        assert_json_eq(vectors.get("normalizeSsh").unwrap(), &expected_ssh, "normalizeSsh");

        // normalizeVidPid
        let expected_vid_pid = Json::Array(
            vid_pid_inputs
                .iter()
                .map(|(vendor, product)| {
                    let vendor_json = j_opt_str(*vendor);
                    let product_json = j_opt_str(*product);
                    match normalize_vid_pid_pair(Some(&vendor_json), Some(&product_json)) {
                        Ok(None) => json_pairs(&[("ok", Json::Bool(true)), ("vidPid", Json::Null)]),
                        Ok(Some((vendor, product))) => json_pairs(&[
                            ("ok", Json::Bool(true)),
                            ("vidPid", j_str(&format!("{vendor}:{product}"))),
                        ]),
                        Err(failure) => j_failure_reason(failure.reason),
                    }
                })
                .collect(),
        );
        assert_json_eq(vectors.get("normalizeVidPid").unwrap(), &expected_vid_pid, "normalizeVidPid");

        // identitySource
        let expected_identity = Json::Array(
            identity_source_inputs
                .iter()
                .map(|(kind, source)| {
                    let source_json = j_opt_str(*source);
                    let result = identity_source_failure(kind, source.map(|_| &source_json));
                    match result {
                        Ok(_) => json_pairs(&[("ok", Json::Bool(true))]),
                        Err(failure) => j_failure(failure.code, failure.reason),
                    }
                })
                .collect(),
        );
        assert_json_eq(vectors.get("identitySource").unwrap(), &expected_identity, "identitySource");

        // bindableRole
        let expected_role = Json::Array(
            bindable_roles
                .iter()
                .map(|role| match bindable_role_problem(role) {
                    Ok(_) => json_pairs(&[("ok", Json::Bool(true))]),
                    Err(failure) => j_failure(failure.code, failure.reason),
                })
                .collect(),
        );
        assert_json_eq(vectors.get("bindableRole").unwrap(), &expected_role, "bindableRole");

        // credentialRef
        let expected_credential = Json::Array(
            credential_refs
                .iter()
                .map(|value| {
                    let json = j_opt_str(*value);
                    let problem = credential_ref_problem(&json);
                    if problem.is_empty() {
                        Json::Null
                    } else {
                        j_str(problem)
                    }
                })
                .collect(),
        );
        assert_json_eq(vectors.get("credentialRef").unwrap(), &expected_credential, "credentialRef");

        // alias
        let expected_alias = Json::Array(
            alias_inputs
                .iter()
                .map(|value| Json::Bool(!alias_problem(value)))
                .collect(),
        );
        assert_json_eq(vectors.get("alias").unwrap(), &expected_alias, "alias");

        // collisionSalt (+ -0)
        let salt_json = |salt: &CollisionSalt| -> Json {
            match salt {
                CollisionSalt::Zero => json_pairs(&[
                    ("ok", Json::Bool(true)),
                    ("kind", j_str("zero")),
                    ("canonical", Json::Number(0.0)),
                ]),
                CollisionSalt::Int(value) => json_pairs(&[
                    ("ok", Json::Bool(true)),
                    ("kind", j_str("int")),
                    ("canonical", Json::Number(*value as f64)),
                ]),
                CollisionSalt::Hex(value) => json_pairs(&[
                    ("ok", Json::Bool(true)),
                    ("kind", j_str("hex")),
                    ("canonical", j_str(value)),
                ]),
            }
        };
        let expected_salt = Json::Array(
            collision_salt_inputs
                .iter()
                .map(|value| match normalize_collision_salt(value) {
                    Ok(salt) => salt_json(&salt),
                    Err(failure) => j_failure_reason(failure.reason),
                })
                .collect(),
        );
        assert_json_eq(vectors.get("collisionSalt").unwrap(), &expected_salt, "collisionSalt");
        let expected_neg_zero = match normalize_collision_salt(&Json::Number(-0.0)) {
            Ok(salt) => salt_json(&salt),
            Err(failure) => j_failure_reason(failure.reason),
        };
        assert_json_eq(
            vectors.get("collisionSaltNegZero").unwrap(),
            &expected_neg_zero,
            "collisionSaltNegZero",
        );

        // binding 错误优先级向量
        let expected_bindings = Json::Array(
            binding_cases
                .iter()
                .map(|record| match binding_from_json(record) {
                    Ok(_) => json_pairs(&[("ok", Json::Bool(true))]),
                    Err(failure) => j_failure(failure.code, failure.reason),
                })
                .collect(),
        );
        assert_json_eq(vectors.get("bindings").unwrap(), &expected_bindings, "bindings");
    }


    /* ── 契约模型校验 ── */

    #[test]
    fn record_accepts_contract_shapes_and_roundtrips() {
        let record = full_record();
        assert!(record.validate().is_ok(), "{:?}", record.validate());
        assert_eq!(record.validated().unwrap(), record);
        let text = record.to_json_text();
        let parsed = bench_record_from_json_text(&text).unwrap();
        assert_eq!(parsed, record);

        // esp32s3 目标 + 大写/连字符 MAC 归一化 + optional salt。
        let esp = parse_json(
            r#"{
                "benchId": "bench-00000000000000000000000000000001",
                "projectKey": "2Mjiakongxian",
                "targetId": "esp32s3:aa-bb-cc-dd-ee-ff",
                "alias": "S3 主控板",
                "profileRef": "esp32s3",
                "bindings": [{
                    "role": "probe",
                    "stableDeviceId": "bench-v1:probe:pnp-serial:AB-12",
                    "identitySource": "pnp-serial-verified",
                    "probeRef": "cmsis-dap-v2:1209:0001:17001300",
                    "deviceRef": "esp32s3:AA:BB:CC:DD:EE:FF",
                    "vendorId": "0x1209",
                    "productId": "0001"
                }],
                "bindingRevision": 3,
                "salt": "000A"
            }"#,
        )
        .unwrap();
        let record = bench_record_from_json(&esp).unwrap();
        assert_eq!(record.target_id, "esp32s3:AA:BB:CC:DD:EE:FF");
        let binding = record.binding(BindingRole::Probe).unwrap();
        assert_eq!(binding.device_ref.as_deref(), Some("esp32s3:AA:BB:CC:DD:EE:FF"));
        assert_eq!(binding.vendor_id.as_deref(), Some("1209"));
        assert_eq!(binding.product_id.as_deref(), Some("0001"));
        assert_eq!(record.salt, Some(CollisionSalt::Hex("a".to_string())));

        // SSH 角色在类型模型中可表示，绑定字段按契约校验。
        let fingerprint = format!("SHA256:{}", "A".repeat(43));
        let ssh_id = format!("bench-v1:ssh:ssh-host:bench-host-1:sha256-{}", "A".repeat(43));
        let ssh = Binding::new(BindingRole::Ssh, &ssh_id, "ssh-configured-host-key")
            .with_host("bench-host-1", &fingerprint, "credref:v1:abcdefgh");
        assert!(ssh.validate().is_ok(), "{:?}", ssh.validate());
        let ssh_record = BenchRecord::new(
            BENCH_ID,
            PROJECT,
            TARGET_U5A5,
            "U5A5-主控板",
            "stm32u5a5",
            vec![ssh],
            0,
        );
        assert!(ssh_record.validate().is_ok(), "{:?}", ssh_record.validate());
        let expected_ssh_fp = format!("sha256-{}", "A".repeat(43));
        let normalized_ssh = ssh_record.validated().unwrap();
        assert_eq!(
            normalized_ssh.binding(BindingRole::Ssh).unwrap().host_key_fingerprint.as_deref(),
            Some(expected_ssh_fp.as_str())
        );
    }

    #[test]
    fn record_rejects_prototype_demo_fields_and_unknown_fields() {
        let base = full_record().to_json();
        let entries = json_entries(&base).unwrap();

        // 原型嵌套 channels + 演示 targetId 不得被接受。
        let mut demo = entries.to_vec();
        demo.retain(|(key, _)| key != "targetId" && key != "bindings");
        demo.push(("targetId".into(), Json::String("bench_u5a5_main".into())));
        demo.push((
            "channels".into(),
            Json::Object(vec![(
                "swd".into(),
                Json::Object(vec![("deviceId".into(), Json::String("probe:1209:0001".into()))]),
            )]),
        ));
        let failure = bench_record_from_json(&Json::Object(demo)).unwrap_err();
        assert_eq!(failure.code, codes::INVALID_BENCH);
        assert_eq!(failure.reason, "unknown-bench-field");

        // 去掉 channels 后，演示 targetId 仍被拒绝。
        let mut demo_target = entries.to_vec();
        demo_target.retain(|(key, _)| key != "targetId");
        demo_target.push(("targetId".into(), Json::String("bench_u5a5_main".into())));
        let failure = bench_record_from_json(&Json::Object(demo_target)).unwrap_err();
        assert_eq!(failure.code, codes::TARGET_UNVERIFIED);

        // 原型 binding 演示字段逐个拒绝（不得作为持久绑定字段）。
        for (field, value) in [
            ("deviceId", Json::String("probe:1209:0001:17001300".into())),
            ("currentPort", Json::String("COM23".into())),
            ("baud", Json::Number(115200.0)),
            ("voltageV", Json::Number(9.6)),
            ("maxWidth", Json::Number(16.0)),
            ("mode", Json::String("pssi_winusb".into())),
            ("derivedBy", Json::String("readonly_swd_probe".into())),
        ] {
            let mut binding = full_record().binding(BindingRole::Serial).unwrap().to_json();
            let mut binding_entries = json_entries(&binding).unwrap().to_vec();
            binding_entries.push((field.to_string(), value));
            binding = Json::Object(binding_entries);
            let failure = binding_from_json(&binding).unwrap_err();
            assert_eq!(failure.code, codes::INVALID_BINDING, "{field}: {failure:?}");
            assert_eq!(failure.reason, "unknown-binding-field", "{field}");
        }

        // 运行时事实字段也不得写进持久记录。
        for (field, value) in [
            ("online", Json::Bool(true)),
            ("presence", Json::String("online".into())),
            ("liveState", Json::String("verified-online".into())),
            ("occupied", Json::Bool(false)),
        ] {
            let mut record = entries.to_vec();
            record.push((field.to_string(), value));
            let failure = bench_record_from_json(&Json::Object(record)).unwrap_err();
            assert_eq!(failure.code, codes::INVALID_BENCH, "{field}");
            assert_eq!(failure.reason, "unknown-bench-field", "{field}");
        }
    }

    #[test]
    fn record_enforces_contract_constraints() {
        let mut record = full_record();
        record.profile_ref = "arm-cortex-m".into();
        let failure = record.validate().unwrap_err();
        assert_eq!(failure.code, codes::TARGET_PROFILE_UNSUPPORTED);

        let mut record = full_record();
        record.profile_ref = "esp32s3".into();
        let failure = record.validate().unwrap_err();
        assert_eq!(failure.code, codes::IDENTITY_MISMATCH);
        assert_eq!(failure.reason, "target-profile-mismatch");

        let mut record = full_record();
        record.bench_id = "bench_u5a5_main".into();
        let failure = record.validate().unwrap_err();
        assert_eq!(failure.code, codes::INVALID_BENCH);
        assert_eq!(failure.reason, "bench-id-invalid");

        let mut record = full_record();
        record.alias = "  U5A5 ".into();
        let failure = record.validate().unwrap_err();
        assert_eq!(failure.reason, "alias-invalid");
        record.alias = "U5A5\u{202e}主控板".into();
        assert_eq!(record.validate().unwrap_err().reason, "alias-invalid");

        let mut record = full_record();
        record.project_key = " bad".into();
        assert_eq!(record.validate().unwrap_err().code, codes::SCOPE_REQUIRED);

        // 角色枚举：debug / rtt / target 不是可绑定角色。
        for (role, code) in [
            ("debug", codes::UNSUPPORTED_BINDING_ROLE),
            ("rtt", codes::RTT_NOT_BINDABLE),
            ("target", codes::UNSUPPORTED_BINDING_ROLE),
        ] {
            let mut binding = Binding::new(BindingRole::Probe, PROBE_ID, SERIALIZER).to_json();
            let mut entries = json_entries(&binding).unwrap().to_vec();
            entries[0] = ("role".into(), Json::String(role.into()));
            binding = Json::Object(entries);
            let failure = binding_from_json(&binding).unwrap_err();
            assert_eq!(failure.code, code, "{role}");
        }

        // stableDeviceId 角色 / kind / 来源约束。
        let mut record = full_record();
        record.bindings[1].stable_device_id = "bench-v1:probe:usb-serial:OTHERPROBE".into();
        let failure = record.validate().unwrap_err();
        assert_eq!(failure.code, codes::IDENTITY_MISMATCH);
        assert_eq!(failure.reason, "stable-id-role-mismatch");
        let mut record = full_record();
        record.bindings[1].identity_source = "com-path".into();
        assert_eq!(
            record.validate().unwrap_err().reason,
            "identity-source-forbidden"
        );
        record.bindings[1].identity_source = "mdns-discovery".into();
        assert_eq!(
            record.validate().unwrap_err().reason,
            "identity-source-untrusted-candidate"
        );
        record.bindings[1].identity_source = "usb-mac".into();
        assert_eq!(
            record.validate().unwrap_err().reason,
            "identity-source-kind-mismatch"
        );

        // probeRef 只能用于 probe；role 与 stableDeviceId kind 必须匹配。
        let mut serial = Binding::new(BindingRole::Serial, SERIAL_ID, SERIALIZER);
        serial.probe_ref = Some("probe-ref".into());
        assert_eq!(
            serial.validate().unwrap_err().reason,
            "probe-ref-not-allowed-for-role"
        );
        let mut ssh_record = full_record();
        let ssh_id = format!("bench-v1:ssh:ssh-host:bench-host-1:sha256-{}", "A".repeat(43));
        let mut ssh = Binding::new(BindingRole::Ssh, &ssh_id, "ssh-configured-host-key");
        ssh.credential_ref = Some("credref:v1:abcdefgh".into());
        ssh_record.bindings.push(ssh);
        assert_eq!(
            ssh_record.validate().unwrap_err().reason,
            "ssh-host-ref-required"
        );

        // 重复角色 / 重复 stableDeviceId。
        let mut duplicate_role = full_record();
        duplicate_role.bindings.push(Binding::new(BindingRole::Serial, CH340_ID, SERIALIZER));
        assert_eq!(
            duplicate_role.validate().unwrap_err().code,
            codes::DUPLICATE_BINDING
        );
        let mut duplicate_id = full_record();
        duplicate_id.bindings.push(Binding::new(BindingRole::Logic, PROBE_ID, SERIALIZER));
        assert_eq!(
            duplicate_id.validate().unwrap_err().code,
            codes::DUPLICATE_BINDING
        );

        // revision 约束：负数/非整数在 JSON 契约层被拒绝。
        let revision_text = full_record().to_json_text();
        let negative = revision_text.replace("\"bindingRevision\":0", "\"bindingRevision\":-1");
        let failure = bench_record_from_json_text(&negative).unwrap_err();
        assert_eq!(failure.reason, "binding-revision-invalid");
        let fractional = revision_text.replace("\"bindingRevision\":0", "\"bindingRevision\":0.5");
        let failure = bench_record_from_json_text(&fractional).unwrap_err();
        assert_eq!(failure.reason, "binding-revision-invalid");

        // 秘密字段拒绝（不得把私钥/口令写进绑定）。
        let mut secret_binding = Binding::new(BindingRole::Serial, SERIAL_ID, SERIALIZER).to_json();
        let mut secret_entries = json_entries(&secret_binding).unwrap().to_vec();
        let forged_key = ["pass", "word"].concat();
        secret_entries.push((forged_key, Json::String("12345678".into())));
        secret_binding = Json::Object(secret_entries);
        let failure = binding_from_json(&secret_binding).unwrap_err();
        assert_eq!(failure.code, codes::SECRET_FIELD_FORBIDDEN);
        let mut pem_binding = Binding::new(BindingRole::Serial, SERIAL_ID, SERIALIZER);
        let pem_text = format!("{}{}{}", "-----BEGIN ", "PRIVATE KEY", "-----");
        pem_binding.device_ref = Some(pem_text);
        let failure = pem_binding.validate().unwrap_err();
        assert_eq!(failure.code, codes::SECRET_FIELD_FORBIDDEN);

        // SSH 凭据引用命名空间。
        let fingerprint = format!("SHA256:{}", "A".repeat(43));
        let ssh_id = format!("bench-v1:ssh:ssh-host:bench-host-1:sha256-{}", "A".repeat(43));
        let ssh = Binding::new(BindingRole::Ssh, &ssh_id, "ssh-configured-host-key")
            .with_host("bench-host-1", &fingerprint, "plain-secret");
        let failure = ssh.validate().unwrap_err();
        assert_eq!(failure.code, codes::INVALID_CREDENTIAL_REF);
    }

    #[test]
    fn runtime_state_stays_separate_from_persisted_record() {
        let record = full_record();
        let before = record.to_json_text();
        for runtime_field in [
            "online", "presence", "liveState", "verified", "occupied", "ambiguous",
            "currentPort", "COM23", "baud", "voltageV", "maxWidth", "mode", "derivedBy",
        ] {
            assert!(!before.contains(runtime_field), "persisted record leaked {runtime_field}");
        }
        let snapshot = full_snapshot();
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        assert_eq!(ui.channel_badge(BENCH_ID, BindingRole::Serial), ChannelBadge::Online);
        // 运行时 badge 变化不改变持久记录。
        let mut changed = full_snapshot();
        changed.runtime[0].online = false;
        changed.runtime[0].channels[1].online = false;
        changed.runtime[0].channels[1].presence = Presence::Offline;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(changed)));
        assert_eq!(ui.channel_badge(BENCH_ID, BindingRole::Serial), ChannelBadge::Offline);
        assert_eq!(ui.directory().unwrap().benches[0], record);
        assert_eq!(ui.directory().unwrap().benches[0].to_json_text(), before);
    }

    /* ── Provider / 不可用 ── */

    #[test]
    fn production_without_provider_is_explicitly_unavailable() {
        let ui = BenchUi::unavailable();
        assert!(ui.is_unavailable());
        assert!(ui.directory().is_none());
        assert!(!ui.has_directory());
        assert!(ui.unassigned_devices().is_empty());
        assert!(ui.composite_offer().is_none());
        assert!(matches!(
            ui.resolve_outcome(),
            ResolveOutcome::Unavailable { code: codes::PROVIDER_UNAVAILABLE, .. }
        ));
        let reason = ui.unavailable_reason().unwrap();
        assert_eq!(reason.code, codes::PROVIDER_UNAVAILABLE);
        assert!(reason.message.contains("bench_list"));

        // 生产默认 State：抽屉与侧栏显示显式不可用，不出现任何模拟板卡/夹具数据。
        let mut s = State::default();
        s.drawer_open = true;
        s.bench = BenchUi::unavailable();
        let elements = render_view(s, 1280.0, 820.0);
        assert!(has_key(&elements, "bench-unavailable-drawer"));
        assert!(has_text(&elements, "目标板卡数据源不可用"));
        assert!(has_key(&elements, "bench-unavailable-row"));
        assert!(!has_text(&elements, "U5A5-主控板"));
        assert!(!has_text(&elements, "CH340"));
        assert!(elements.iter().all(|element| !element.key.as_deref().unwrap_or("").starts_with("bench-row-")));
    }

    /* ── 侧栏树 / 微标 / 未归属裸设备 ── */

    #[test]
    fn sidebar_tree_shows_project_bench_four_channels_badges_and_unassigned() {
        let mut snapshot = full_snapshot();
        // logic 通道离线以覆盖在线/离线微标差异。
        snapshot.runtime[0].channels[3].online = false;
        snapshot.runtime[0].channels[3].presence = Presence::Offline;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        let s = bench_state(ui.directory().unwrap().clone());
        let elements = render_view(s, 1280.0, 900.0);

        assert!(has_key(&elements, "bench-sidebar"));
        assert!(has_key(&elements, "bench-project-row"));
        assert!(has_text(&elements, "项目 · 2Mjiakongxian"));
        assert!(has_key(&elements, &format!("bench-row-{BENCH_ID}")));
        assert!(has_text(&elements, "U5A5-主控板"));
        for role in BindingRole::FOUR_SLOTS {
            assert!(
                has_key(&elements, &format!("bench-channel-{BENCH_ID}-{}", role.as_str())),
                "missing channel row {}",
                role.as_str()
            );
            assert!(
                has_key(&elements, &format!("bench-badge-{BENCH_ID}-{}", role.as_str())),
                "missing badge {}",
                role.as_str()
            );
        }
        let probe_badge = label_of(&elements, &format!("bench-badge-{BENCH_ID}-probe"));
        assert!(probe_badge.contains("SWD") && probe_badge.contains("probe") && probe_badge.contains("在线"));
        let serial_badge = label_of(&elements, &format!("bench-badge-{BENCH_ID}-serial"));
        assert!(serial_badge.contains("UART") && serial_badge.contains("serial") && serial_badge.contains("在线"));
        let power_badge = label_of(&elements, &format!("bench-badge-{BENCH_ID}-power"));
        assert!(power_badge.contains("PWR") && power_badge.contains("power") && power_badge.contains("在线"));
        let logic_badge = label_of(&elements, &format!("bench-badge-{BENCH_ID}-logic"));
        assert!(logic_badge.contains("LA") && logic_badge.contains("logic") && logic_badge.contains("离线"));
        // 在线微标与离线微标填充不同。
        let online_fill = find_key(&elements, &format!("bench-badge-{BENCH_ID}-probe")).unwrap().fill;
        let offline_fill = find_key(&elements, &format!("bench-badge-{BENCH_ID}-logic")).unwrap().fill;
        assert_ne!(online_fill, offline_fill);

        assert!(has_key(&elements, "bench-unassigned-title"));
        assert!(has_text(&elements, "未归属裸设备"));
        assert!(has_key(&elements, "bench-unassigned-0"));
        assert!(has_text(&elements, "CH340 USB-TTL (COM18)"));
        // 已绑定设备不出现在未归属组。
        assert_eq!(ui.unassigned_devices().len(), 1);
        assert_eq!(ui.unassigned_devices()[0].stable_device_id, CH340_ID);
    }

    /* ── 设备抽屉 / stableDeviceId / 复合探针一键挂载 ── */

    #[test]
    fn drawer_slots_are_bound_by_stable_device_id() {
        let s = bench_state(full_snapshot());
        let elements = render_view(s, 1280.0, 900.0);
        assert!(has_key(&elements, "device-drawer"));
        assert!(has_key(&elements, "bench-drawer-panel"));
        for (role, stable_id) in [
            ("probe", PROBE_ID),
            ("serial", SERIAL_ID),
            ("power", POWER_ID),
            ("logic", LOGIC_ID),
        ] {
            let key = format!("bench-slot-{role}");
            assert!(has_key(&elements, &key), "missing slot {role}");
            let label = label_of(&elements, &key);
            assert!(label.contains(stable_id), "slot {role} label {label} lacks {stable_id}");
            assert!(has_text(&elements, stable_id));
        }
        // 运行时 COM 口只出现在硬件列表/候选标签中，不成为 slot 绑定值。
        let serial_slot = find_key(&elements, "bench-slot-serial").unwrap();
        let serial_label = serial_slot.label.as_deref().unwrap_or("");
        assert!(!serial_label.contains("COM23"));
        assert!(serial_label.contains(SERIAL_ID));
    }

    #[test]
    fn composite_probe_one_click_mount_fills_local_draft_by_stable_device_id() {
        let mut s = bench_state(composite_snapshot());
        s.bench.select_slot(BindingRole::Serial);
        assert_eq!(s.bench.effective_binding(BindingRole::Serial), None);
        let offer = s.bench.composite_offer().expect("composite probe offer");
        assert_eq!(offer.candidate_roles, vec![BindingRole::Serial, BindingRole::Logic]);
        assert!(offer.hint.contains("复合探针"));

        let elements = render_view(s, 1280.0, 900.0);
        assert!(has_key(&elements, "bench-composite-hint"));
        assert!(has_key(&elements, "bench-composite-mount"));
        assert!(has_text(&elements, "一键挂载"));

        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(composite_snapshot())));
        let outcome = ui.mount_composite_probe().unwrap();
        assert_eq!(
            outcome.mounted,
            vec![
                (BindingRole::Serial, SERIAL_ID.to_string()),
                (BindingRole::Logic, LOGIC_ID.to_string()),
            ]
        );
        assert_eq!(ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id, SERIAL_ID);
        assert_eq!(ui.effective_binding(BindingRole::Logic).unwrap().stable_device_id, LOGIC_ID);
        assert!(ui.binding_is_draft(BindingRole::Serial));
        assert!(ui.binding_is_draft(BindingRole::Logic));
        // 持久记录未被修改：草稿只存在于本地 UI 状态。
        assert_eq!(ui.persisted_binding(BindingRole::Serial), None);
        assert_eq!(ui.persisted_binding(BindingRole::Logic), None);
        let persisted = ui.selected_bench().unwrap().to_json_text();
        assert!(!persisted.contains(SERIAL_ID));
        assert!(!persisted.contains(LOGIC_ID));
        assert!(ui.draft().unwrap().dirty);

        // 渲染草稿与“未写入 Host”提示。
        let mut state = State::default();
        state.host_mode = true;
        state.drawer_open = true;
        state.selected = false;
        state.tab_open = false;
        state.bench = ui;
        let elements = render_view(state, 1280.0, 900.0);
        assert!(has_text(&elements, "草稿 · 未写入 Host"));
        assert!(has_key(&elements, "bench-draft-note"));
        let serial_label = label_of(&elements, "bench-slot-serial");
        assert!(serial_label.contains(SERIAL_ID));
    }

    #[test]
    fn composite_mount_refuses_ambiguous_candidates() {
        let mut snapshot = composite_snapshot();
        snapshot.discovered.push(
            DiscoveredDevice::new(BindingRole::Serial, CH340_ID, SERIALIZER, "探针 #17001300 UART_B", Some("COM24"))
                .composite("17001300"),
        );
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        let failure = ui.mount_composite_probe().unwrap_err();
        assert_eq!(failure.code, codes::DEVICE_AMBIGUOUS);
        assert_eq!(failure.reason, "device-ambiguous");
        // 拒绝盲选：任何槽位都不得进入草稿。
        assert!(ui.draft().is_none());
        assert_eq!(ui.effective_binding(BindingRole::Serial), None);
        assert_eq!(ui.effective_binding(BindingRole::Logic), None);
    }

    /* ── presence_banner / 唯一在线解析 / 歧义 ── */

    #[test]
    fn presence_banner_prompts_for_two_online_benches_and_never_blind_picks() {
        let mut snapshot = full_snapshot();
        let mut second = BenchRecord::new(
            SECOND_BENCH_ID,
            PROJECT,
            "stm32u5a5:aaaaaaaaaaaaaaaaaaaaaaaa",
            "U5A5-副板",
            "stm32u5a5",
            vec![Binding::new(BindingRole::Probe, "bench-v1:probe:usb-serial:PROBE99028811", SERIALIZER)],
            0,
        );
        second.alias = "U5A5-副板".into();
        snapshot.benches.push(second);
        snapshot.runtime.push(BenchRuntime::for_bench(
            SECOND_BENCH_ID,
            vec![ChannelRuntime::online(BindingRole::Probe, "#99028811")],
        ));

        let state = bench_state(snapshot);
        let outcome = state.bench.resolve_outcome();
        match outcome {
            ResolveOutcome::Ambiguous { code, reason, candidates } => {
                assert_eq!(code, codes::DEVICE_AMBIGUOUS);
                assert_eq!(reason, "multiple-online-benches");
                assert_eq!(candidates.len(), 2);
                assert!(candidates.contains(&"U5A5-主控板".to_string()));
                assert!(candidates.contains(&"U5A5-副板".to_string()));
            }
            other => panic!("expected ambiguity, got {other:?}"),
        }
        let elements = render_view(state, 1280.0, 900.0);
        assert!(has_key(&elements, "presence-banner"));
        assert!(has_text(&elements, "2 块在线板卡"));
        assert!(has_text(&elements, "拒绝静默猜测"));
        assert!(has_text(&elements, "bench/device-ambiguous"));
        assert!(has_key(&elements, "bench-ambiguity-candidates"));
        // 没有唯一在线自动解析展示。
        assert!(!has_key(&elements, "bench-auto-resolve"));
    }

    #[test]
    fn presence_banner_prompts_for_ambiguous_runtime_devices() {
        let mut snapshot = full_snapshot();
        snapshot.discovered.push(
            DiscoveredDevice::new(BindingRole::Probe, "bench-v1:probe:usb-serial:PROBE99028811", SERIALIZER, "探针 #99028811", Some("#99028811"))
                .ambiguous(),
        );
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        // 未归属发现设备的歧义不参与 bench_resolve：仍解析唯一在线板卡。
        assert!(ui.ambiguity_report().is_none(), "unassigned device must not create bench resolution ambiguity");
        match ui.resolve_outcome() {
            ResolveOutcome::UniqueOnline { bench_id, alias } => {
                assert_eq!(bench_id, BENCH_ID);
                assert_eq!(alias, "U5A5-主控板");
            }
            other => panic!("expected unique online, got {other:?}"),
        }
        let report = ui.unassigned_ambiguity_report().expect("unassigned ambiguity report");
        assert_eq!(report.code, codes::DEVICE_AMBIGUOUS);
        assert_eq!(report.reason, "unassigned-device-ambiguous");
        assert!(report.summary.contains("未归属设备歧义"));
        assert!(report.summary.contains("探针 #99028811"));
        // ambiguous 设备进入未归属裸设备分组并带待归属提示。
        let unassigned = ui.unassigned_devices();
        assert!(unassigned.iter().any(|device| device.ambiguous));

        let s = bench_state(ui.directory().unwrap().clone());
        let elements = render_view(s, 1280.0, 900.0);
        // banner 由解析状态驱动：唯一在线 + 未归属设备歧义，不得显示为目标板卡歧义。
        assert!(has_key(&elements, "bench-auto-resolve"));
        assert!(has_key(&elements, "presence-banner"));
        assert!(has_text(&elements, "未归属设备歧义"));
        assert!(!has_text(&elements, "目标板卡歧义"));
        assert!(has_text(&elements, "探针 #99028811"));
        assert!(has_text(&elements, "待归属"));
    }

    #[test]
    fn unique_online_resolution_ignores_unrelated_ambiguous_unassigned_serial_device() {
        const AMBIG_SERIAL_ID: &str = "bench-v1:serial:usb-serial:AMBIGSERIAL1";
        let mut snapshot = full_snapshot();
        snapshot.discovered.push(
            DiscoveredDevice::new(
                BindingRole::Serial,
                AMBIG_SERIAL_ID,
                SERIALIZER,
                "CH340 歧义串口",
                Some("COM19"),
            )
            .ambiguous(),
        );
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        match ui.resolve_outcome() {
            ResolveOutcome::UniqueOnline { bench_id, alias } => {
                assert_eq!(bench_id, BENCH_ID);
                assert_eq!(alias, "U5A5-主控板");
            }
            other => panic!("expected unique online, got {other:?}"),
        }
        assert!(ui.ambiguity_report().is_none());
        let unassigned = ui.unassigned_ambiguity_report().expect("unassigned report");
        assert!(unassigned.labels.iter().any(|label| label == "CH340 歧义串口"));
        let s = bench_state(ui.directory().unwrap().clone());
        let elements = render_view(s, 1280.0, 900.0);
        assert!(has_key(&elements, "bench-auto-resolve"));
        assert!(has_text(&elements, "已自动解析唯一在线板卡：U5A5-主控板"));
        assert!(has_key(&elements, "presence-banner"));
        assert!(has_text(&elements, "未归属设备歧义"));
        assert!(!has_text(&elements, "目标板卡歧义"));
        assert!(!has_text(&elements, "multiple-online-benches"));
        assert!(!has_text(&elements, "ambiguous-runtime"));
    }

    #[test]
    fn unique_online_bench_resolves_automatically_and_displays_it() {
        let mut snapshot = full_snapshot();
        // 第二块板卡离线：只有一块在线 → 唯一在线自动解析展示。
        snapshot.benches.push(BenchRecord::new(
            SECOND_BENCH_ID,
            PROJECT,
            "stm32u5a5:aaaaaaaaaaaaaaaaaaaaaaaa",
            "U5A5-副板",
            "stm32u5a5",
            vec![Binding::new(BindingRole::Probe, "bench-v1:probe:usb-serial:PROBE99028811", SERIALIZER)],
            0,
        ));
        let mut offline_runtime = BenchRuntime::for_bench(SECOND_BENCH_ID, vec![]);
        offline_runtime.online = false;
        snapshot.runtime.push(offline_runtime);

        let state = bench_state(snapshot);
        match state.bench.resolve_outcome() {
            ResolveOutcome::UniqueOnline { bench_id, alias } => {
                assert_eq!(bench_id, BENCH_ID);
                assert_eq!(alias, "U5A5-主控板");
            }
            other => panic!("expected unique online, got {other:?}"),
        }
        assert!(state.bench.ambiguity_report().is_none());
        let elements = render_view(state, 1280.0, 900.0);
        assert!(has_key(&elements, "bench-auto-resolve"));
        assert!(has_text(&elements, "已自动解析唯一在线板卡：U5A5-主控板"));
        assert!(!has_key(&elements, "presence-banner"));
        assert!(has_key(&elements, "bench-legacy-passthrough-note"));
        assert!(has_text(&elements, "便利目录"));
        assert!(has_text(&elements, "审计留痕"));
        assert_eq!(BENCH_DIRECTORY_MODEL, "permissive-convenience-directory");
    }

    /* ── 回归探针：快照验证 / 严格 JSON / 草稿 CAS / 所有权 / 复合锚点 / 路由 / 失败可见 ── */

    const CH341_ID: &str = "bench-v1:serial:usb-serial:CH341SLOT5";
    const BAD_SOURCE_ID: &str = "bench-v1:serial:usb-serial:BADSOURCE1";
    const SECOND_TARGET: &str = "stm32u5a5:aaaaaaaaaaaaaaaaaaaaaaaa";
    const SECOND_PROBE_ID: &str = "bench-v1:probe:usb-serial:PROBE99028811";

    struct SequenceBenchProvider {
        queue: std::collections::VecDeque<Result<DirectorySnapshot, BenchUnavailable>>,
    }

    impl SequenceBenchProvider {
        fn new(items: Vec<Result<DirectorySnapshot, BenchUnavailable>>) -> Self {
            Self {
                queue: items.into_iter().collect(),
            }
        }
    }

    impl BenchProvider for SequenceBenchProvider {
        fn load(&mut self, _project_key: &str) -> Result<DirectorySnapshot, BenchUnavailable> {
            self.queue.pop_front().unwrap_or_else(|| Err(default_unavailable()))
        }
    }

    fn state_with_ui(ui: BenchUi, drawer_open: bool) -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_selected = None;
        s.host_tabs.clear();
        s.selected = false;
        s.tab_open = false;
        s.drawer_open = drawer_open;
        s.bench = ui;
        s
    }

    fn snapshot_with_second_bench(bindings: Vec<Binding>) -> DirectorySnapshot {
        let mut snapshot = full_snapshot();
        snapshot.benches.push(BenchRecord::new(
            SECOND_BENCH_ID,
            PROJECT,
            SECOND_TARGET,
            "U5A5-副板",
            "stm32u5a5",
            bindings,
            0,
        ));
        let mut runtime = BenchRuntime::for_bench(
            SECOND_BENCH_ID,
            vec![ChannelRuntime::online(BindingRole::Probe, "#99028811")],
        );
        runtime.online = false;
        snapshot.runtime.push(runtime);
        snapshot
    }

    fn discovered_device(snapshot: &DirectorySnapshot, stable_id: &str) -> DiscoveredDevice {
        snapshot
            .discovered
            .iter()
            .find(|device| device.stable_device_id == stable_id)
            .unwrap_or_else(|| panic!("missing discovered device {stable_id}"))
            .clone()
    }

    fn candidate_labels(elements: &[rune::ElementInfo], slot: BindingRole) -> Vec<String> {
        let prefix = format!("bench-candidate-{}-", slot.as_str());
        elements
            .iter()
            .filter(|element| !element.exiting)
            .filter(|element| element.key.as_deref().is_some_and(|key| key.starts_with(&prefix)))
            .filter_map(|element| element.label.clone())
            .collect()
    }

    #[test]
    fn snapshot_validation_fails_closed_for_foreign_project_duplicates_and_references() {
        let mut foreign_root = full_snapshot();
        foreign_root.project_key = "other-project".into();
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(foreign_root)));
        assert!(ui.is_unavailable());
        assert!(!ui.has_directory());
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert_eq!(reason.code, codes::PROVIDER_SNAPSHOT_INVALID);
        assert!(reason.message.contains("foreign-project"), "{}", reason.message);
        assert!(matches!(ui.resolve_outcome(), ResolveOutcome::Unavailable { .. }));
        assert!(ui.last_error().is_some());

        let mut foreign_record = full_snapshot();
        foreign_record.benches[0].project_key = "other-project".into();
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(foreign_record)));
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert_eq!(reason.code, codes::PROVIDER_SNAPSHOT_INVALID);
        assert!(reason.message.contains("foreign-project-record"), "{}", reason.message);
        assert!(matches!(ui.resolve_outcome(), ResolveOutcome::Unavailable { .. }));

        let mut invalid_record = full_snapshot();
        invalid_record.benches[0]
            .bindings
            .push(Binding::new(BindingRole::Serial, CH340_ID, SERIALIZER));
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(invalid_record)));
        assert!(!ui.has_directory());
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert!(reason.message.contains("invalid-bench-record"), "{}", reason.message);

        let mut duplicate_bench = full_snapshot();
        duplicate_bench.benches.push(full_record());
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(duplicate_bench)));
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert!(reason.message.contains("duplicate-bench-id"), "{}", reason.message);

        let mut duplicate_target = full_snapshot();
        duplicate_target.benches.push(BenchRecord::new(
            SECOND_BENCH_ID,
            PROJECT,
            TARGET_U5A5,
            "U5A5-副板",
            "stm32u5a5",
            vec![Binding::new(BindingRole::Probe, SECOND_PROBE_ID, SERIALIZER)],
            0,
        ));
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(duplicate_target)));
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert!(reason.message.contains("duplicate-target-id"), "{}", reason.message);

        let mut duplicate_runtime = full_snapshot();
        let runtime = duplicate_runtime.runtime[0].clone();
        duplicate_runtime.runtime.push(runtime);
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(duplicate_runtime)));
        assert!(ui.is_unavailable());
        assert!(!ui.has_directory());
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert_eq!(reason.code, codes::PROVIDER_SNAPSHOT_INVALID);
        assert!(reason.message.contains("duplicate-runtime"), "{}", reason.message);
        // Duplicate runtime must not mask conflict or fall through to UniqueOnline.
        assert!(matches!(
            ui.resolve_outcome(),
            ResolveOutcome::Unavailable { code: codes::PROVIDER_SNAPSHOT_INVALID, .. }
        ));

        let mut unknown_runtime = full_snapshot();
        unknown_runtime.runtime[0].bench_id = "bench-00000000000000000000000000000000".into();
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(unknown_runtime)));
        let reason = ui.unavailable_reason().expect("unavailable reason");
        assert!(reason.message.contains("runtime-unknown-bench"), "{}", reason.message);

        let mut bad_schema_version = full_snapshot();
        bad_schema_version.schema_version = BENCH_CONTRACT_VERSION + 1;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(bad_schema_version)));
        assert_eq!(ui.unavailable_reason().unwrap().code, codes::PROVIDER_SNAPSHOT_INVALID);
        assert!(ui.unavailable_reason().unwrap().message.contains("schema-version"));

        let mut bad_state_version = full_snapshot();
        bad_state_version.state_version = BENCH_STATE_VERSION + 1;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(bad_state_version)));
        assert_eq!(ui.unavailable_reason().unwrap().code, codes::PROVIDER_SNAPSHOT_INVALID);
        assert!(ui.unavailable_reason().unwrap().message.contains("state-version"));
    }

    #[test]
    fn refresh_fails_closed_when_snapshot_is_invalid() {
        let mut invalid_runtime = full_snapshot();
        let duplicate = invalid_runtime.runtime[0].clone();
        invalid_runtime.runtime.push(duplicate);
        let provider = SequenceBenchProvider::new(vec![Ok(full_snapshot()), Ok(invalid_runtime)]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(provider));
        assert!(matches!(ui.resolve_outcome(), ResolveOutcome::UniqueOnline { .. }));
        ui.refresh();
        assert!(ui.is_unavailable());
        assert!(!ui.has_directory());
        assert!(matches!(
            ui.resolve_outcome(),
            ResolveOutcome::Unavailable { code: codes::PROVIDER_SNAPSHOT_INVALID, .. }
        ));
        assert_eq!(ui.last_error().unwrap().code, codes::PROVIDER_SNAPSHOT_INVALID);
    }

    #[test]
    fn strict_json_and_bench_text_reject_duplicate_keys_at_every_level() {
        assert!(parse_json("{\"a\":1,\"a\":2}").is_err());
        assert!(parse_json("{\"a\":{\"b\":1,\"b\":2}}").is_err());
        assert!(parse_json("[{\"x\":1,\"x\":2}]").is_err());
        assert!(parse_json("{\"a\":1,\"\\u0061\":2}").is_err());
        assert!(parse_json("{\"a\":1,\"b\":2}").is_ok());
        assert!(parse_json("{\"a\":01}").is_err());
        assert!(parse_json(&format!("{{\"a\":{}}}", "9".repeat(400))).is_err());
        assert!(parse_json_strict("{\"a\":\"raw\ncontrol\"}").is_err());
        assert!(parse_json_strict("{\"a\":1,\"b\":2}").is_ok());
        // RFC 8259 空白仅允许 SP/HTAB/LF/CR，必须拒绝 U+000C 与 U+000B。
        assert!(parse_json("\u{000c}{\"a\":1}").is_err());
        assert!(parse_json_strict("{\"a\":\u{000c}1}").is_err());
        assert!(parse_json("\u{000b}{\"a\":1}").is_err());
        assert!(parse_json_strict("{\"a\":\u{000b}1}").is_err());
        let ff_record_text = format!("\u{000c}{}", full_record().to_json_text());
        assert_eq!(bench_record_from_json_text(&ff_record_text).unwrap_err().code, codes::INVALID_BENCH);
        let vt_record_text = format!("\u{000b}{}", full_record().to_json_text());
        assert_eq!(bench_record_from_json_text(&vt_record_text).unwrap_err().code, codes::INVALID_BENCH);
        let raw_control_text = format!("{{\"alias\":\"raw\ncontrol\"}}{}", &full_record().to_json_text()[1..]);
        assert_eq!(bench_record_from_json_text(&raw_control_text).unwrap_err().code, codes::INVALID_BENCH);

        let text = full_record().to_json_text();
        assert!(text.starts_with('{'));
        for (needle, duplicate) in [
            (
                "\"alias\":",
                format!("{{\"alias\":\"dup\",{}", &text[1..]),
            ),
            (
                "\"bindings\":",
                format!("{{\"bindings\":[],{}", &text[1..]),
            ),
            (
                "\"bindingRevision\":",
                format!("{{\"bindingRevision\":99,{}", &text[1..]),
            ),
        ] {
            assert!(text.contains(needle));
            let failure = bench_record_from_json_text(&duplicate).unwrap_err();
            assert_eq!(failure.code, codes::INVALID_BENCH, "{needle}");
            assert!(
                failure.reason == "invalid-bench" || failure.reason == "duplicate-key",
                "{needle}: {:?}",
                failure
            );
        }
        let nested = text.replacen(
            "\"role\":\"probe\"",
            "\"role\":\"probe\",\"role\":\"serial\"",
            1,
        );
        assert_ne!(nested, text);
        let failure = bench_record_from_json_text(&nested).unwrap_err();
        assert_eq!(failure.code, codes::INVALID_BENCH);

        let base = full_record().to_json();
        let mut entries = match &base {
            Json::Object(entries) => entries.clone(),
            _ => panic!("record fixture must be object"),
        };
        entries.push(("alias".into(), Json::String("dup".into())));
        let failure = bench_record_from_json(&Json::Object(entries)).unwrap_err();
        assert_eq!(failure.code, codes::INVALID_BENCH);
        assert_eq!(failure.reason, "duplicate-key");
    }

    #[test]
    fn draft_cas_baseline_refresh_invalidates_on_advanced_revision() {
        let mut same_revision = full_snapshot();
        same_revision.project_label = "2Mjiakongxian（刷新）".into();
        same_revision.runtime[0].channels[1].locator = Some("COM24".into());
        let mut advanced = full_snapshot();
        advanced.benches[0].binding_revision = 1;
        advanced.benches[0].alias = "U5A5-主控板-v2".into();
        let provider = SequenceBenchProvider::new(vec![
            Ok(full_snapshot()),
            Ok(same_revision),
            Ok(advanced),
        ]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(provider));
        assert_eq!(ui.snapshot_generation(), 1);
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        let draft = ui.draft().expect("draft");
        assert_eq!(draft.base_binding_revision, 0);
        assert_eq!(draft.snapshot_generation, 1);
        assert!(draft.dirty);
        let request = ui.pending_write_request().expect("write request");
        assert_eq!(request.bench_id, BENCH_ID);
        assert_eq!(request.project_key, PROJECT);
        assert_eq!(request.expected_binding_revision, 0);
        assert_eq!(request.snapshot_generation, 1);
        assert_eq!(request.bindings.len(), 1);
        assert_eq!(request.bindings[0].stable_device_id, CH340_ID);

        ui.refresh();
        assert_eq!(ui.snapshot_generation(), 2);
        let kept = ui.draft().expect("same revision keeps draft");
        assert_eq!(kept.base_binding_revision, 0);
        assert_eq!(kept.snapshot_generation, 1);
        assert_eq!(ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id, CH340_ID);
        assert!(ui.last_error().is_none());

        ui.refresh();
        assert_eq!(ui.snapshot_generation(), 3);
        assert!(ui.draft().is_none(), "advanced revision must invalidate stale draft");
        assert!(ui.pending_write_request().is_none());
        let failure = ui.last_error().expect("revision conflict recorded");
        assert_eq!(failure.code, codes::REVISION_CONFLICT);
        assert_eq!(failure.reason, "draft-revision-conflict");
        assert_eq!(
            ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id,
            SERIAL_ID,
            "stale draft binding must not remain effective"
        );
    }

    #[test]
    fn switching_benches_preserves_per_bench_drafts_and_cross_bench_ownership() {
        let mut snapshot = snapshot_with_second_bench(vec![Binding::new(
            BindingRole::Probe,
            SECOND_PROBE_ID,
            SERIALIZER,
        )]);
        snapshot.discovered.push(DiscoveredDevice::new(
            BindingRole::Serial,
            CH341_ID,
            SERIALIZER,
            "CH340 USB-TTL",
            Some("COM20"),
        ));
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        let ch341 = discovered_device(ui.directory().unwrap(), CH341_ID);
        let serial_device = discovered_device(ui.directory().unwrap(), SERIAL_ID);

        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        assert_eq!(ui.draft_count(), 1);
        ui.select_bench(SECOND_BENCH_ID);
        assert!(ui.draft().is_none(), "second bench has no draft yet");
        assert_eq!(ui.draft_count(), 1, "switching must preserve bench A draft");
        ui.set_slot_from_device(BindingRole::Serial, &ch341).unwrap();
        assert_eq!(ui.draft_count(), 2);

        // Device bound by bench A's persisted record or draft cannot be set on bench B.
        let failure = ui.set_slot_from_device(BindingRole::Serial, &serial_device).unwrap_err();
        assert_eq!(failure.code, codes::DEVICE_ALREADY_BOUND);
        assert_eq!(failure.reason, "device-already-bound");
        assert_eq!(ui.last_error().unwrap().code, codes::DEVICE_ALREADY_BOUND);
        assert_eq!(ui.selected_bench_id(), Some(SECOND_BENCH_ID));
        assert_eq!(ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id, CH341_ID);

        // Candidate display hides devices owned by other records/drafts.
        let s = state_with_ui(ui, true);
        let elements = render_view(s, 1280.0, 900.0);
        let labels = candidate_labels(&elements, BindingRole::Serial);
        assert!(!labels.iter().any(|label| label.contains(CH340_ID)), "{labels:?}");
        assert!(!labels.iter().any(|label| label.contains(SERIAL_ID)), "{labels:?}");
        assert!(labels.iter().any(|label| label.contains(CH341_ID)), "{labels:?}");
    }

    #[test]
    fn persisted_bench_a_device_cannot_be_set_or_candidate_on_bench_b() {
        let snapshot = snapshot_with_second_bench(vec![Binding::new(
            BindingRole::Probe,
            SECOND_PROBE_ID,
            SERIALIZER,
        )]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        let serial_device = discovered_device(ui.directory().unwrap(), SERIAL_ID);
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.select_bench(SECOND_BENCH_ID);
        ui.select_slot(BindingRole::Serial);
        let failure = ui.set_slot_from_device(BindingRole::Serial, &serial_device).unwrap_err();
        assert_eq!(failure.code, codes::DEVICE_ALREADY_BOUND);
        assert_eq!(ui.last_error().unwrap().code, codes::DEVICE_ALREADY_BOUND);
        assert!(ui.draft().is_none(), "rejected bind must preserve empty draft");
        assert_eq!(ui.selected_bench_id(), Some(SECOND_BENCH_ID));
        assert_eq!(ui.selected_slot(), Some(BindingRole::Serial));

        let s = state_with_ui(ui, true);
        let elements = render_view(s, 1280.0, 900.0);
        let labels = candidate_labels(&elements, BindingRole::Serial);
        assert!(!labels.iter().any(|label| label.contains(SERIAL_ID)), "{labels:?}");
        assert!(labels.iter().any(|label| label.contains(CH340_ID)), "{labels:?}");
        // Other bench's persisted device still shows in hardware list as owned by bench A.
        assert!(has_text(&elements, "→ U5A5-主控板"));
    }

    #[test]
    fn composite_anchor_must_be_online_unambiguous_and_runtime_verified() {
        let cases: Vec<(&str, fn(&mut DirectorySnapshot))> = vec![
            ("probe-offline", |snapshot| {
                let probe = snapshot
                    .discovered
                    .iter_mut()
                    .find(|device| device.stable_device_id == PROBE_ID)
                    .unwrap();
                probe.online = false;
            }),
            ("probe-ambiguous", |snapshot| {
                let probe = snapshot
                    .discovered
                    .iter_mut()
                    .find(|device| device.stable_device_id == PROBE_ID)
                    .unwrap();
                probe.ambiguous = true;
            }),
            ("runtime-probe-unverified", |snapshot| {
                snapshot.runtime[0].channels[0].verified = false;
            }),
            ("runtime-probe-offline", |snapshot| {
                snapshot.runtime[0].channels[0].online = false;
                snapshot.runtime[0].channels[0].presence = Presence::Offline;
            }),
            ("runtime-probe-ambiguous", |snapshot| {
                snapshot.runtime[0].channels[0].ambiguous = true;
            }),
            ("runtime-probe-missing", |snapshot| {
                snapshot.runtime[0].channels.retain(|channel| channel.role != BindingRole::Probe);
            }),
            ("runtime-bench-unverified", |snapshot| {
                snapshot.runtime[0].verified = false;
            }),
            ("runtime-bench-ambiguous", |snapshot| {
                snapshot.runtime[0].ambiguous = true;
            }),
        ];
        for (name, mutate) in cases {
            let mut snapshot = composite_snapshot();
            mutate(&mut snapshot);
            let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
            assert!(ui.composite_offer().is_none(), "{name}: offer must be None");
            let failure = ui.mount_composite_probe().unwrap_err();
            assert_eq!(ui.last_error().unwrap(), &failure, "{name}");
            assert!(ui.draft().is_none(), "{name}: failed mount must not add draft");
            let elements = render_view(state_with_ui(ui, true), 1280.0, 900.0);
            let note = find_key(&elements, "bench-error-note")
                .unwrap_or_else(|| panic!("{name}: missing error alert"));
            assert_eq!(note.role, "alert", "{name}");
        }
    }

    #[test]
    fn composite_mount_rejects_whole_group_on_ownership_conflict_or_unreliable_candidate() {
        // Ownership conflict: serial composite candidate already bound by bench B.
        let mut snapshot = composite_snapshot();
        snapshot.benches.push(BenchRecord::new(
            SECOND_BENCH_ID,
            PROJECT,
            SECOND_TARGET,
            "U5A5-副板",
            "stm32u5a5",
            vec![Binding::new(BindingRole::Serial, SERIAL_ID, SERIALIZER)],
            0,
        ));
        let mut runtime = BenchRuntime::for_bench(
            SECOND_BENCH_ID,
            vec![ChannelRuntime::online(BindingRole::Serial, "COM23")],
        );
        runtime.online = false;
        snapshot.runtime.push(runtime);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        assert!(ui.composite_offer().is_none());
        let failure = ui.mount_composite_probe().unwrap_err();
        assert_eq!(failure.code, codes::DEVICE_ALREADY_BOUND);
        assert_eq!(failure.reason, "device-already-bound");
        assert_eq!(ui.last_error().unwrap().code, codes::DEVICE_ALREADY_BOUND);
        assert!(ui.draft().is_none(), "atomic: no partial composite mount");
        assert_eq!(ui.effective_binding(BindingRole::Serial), None);
        assert_eq!(ui.effective_binding(BindingRole::Logic), None);

        for (name, mutate) in [
            (
                "offline-candidate",
                (|snapshot: &mut DirectorySnapshot| {
                    let device = snapshot
                        .discovered
                        .iter_mut()
                        .find(|device| device.stable_device_id == SERIAL_ID)
                        .unwrap();
                    device.online = false;
                }) as fn(&mut DirectorySnapshot),
            ),
            ("ambiguous-candidate", |snapshot: &mut DirectorySnapshot| {
                let device = snapshot
                    .discovered
                    .iter_mut()
                    .find(|device| device.stable_device_id == SERIAL_ID)
                    .unwrap();
                device.ambiguous = true;
            }),
        ] {
            let mut snapshot = composite_snapshot();
            mutate(&mut snapshot);
            let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
            assert!(ui.composite_offer().is_none(), "{name}");
            let failure = ui.mount_composite_probe().unwrap_err();
            assert_eq!(failure.code, codes::DEVICE_AMBIGUOUS, "{name}");
            assert_eq!(failure.reason, "composite-candidate-unreliable", "{name}");
            assert_eq!(ui.last_error().unwrap(), &failure, "{name}");
            assert!(ui.draft().is_none(), "{name}: atomic no draft");
        }
    }

    #[test]
    fn bench_route_switches_from_host_session_to_closure_and_back() {
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(full_snapshot())));
        let mut s = state_with_ui(ui, false);
        s.host_mode = true;
        s.host_selected = Some("session-1".into());
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (1280.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        assert!(!has_key(&rt.elements(), "bench-closure"));

        rt.click(&format!("bench-row-{BENCH_ID}"));
        assert_eq!(rt.state.active_view, crate::ActiveView::Bench);
        assert_eq!(rt.state.host_selected, None);
        assert_eq!(rt.state.bench_return_host.as_deref(), Some("session-1"));
        assert!(has_key(&rt.elements(), "bench-closure"));
        assert!(has_key(&rt.elements(), "bench-auto-resolve"));

        rt.click("bench-back-to-host");
        assert_eq!(rt.state.active_view, crate::ActiveView::Host);
        assert_eq!(rt.state.host_selected.as_deref(), Some("session-1"));
        assert!(!has_key(&rt.elements(), "bench-closure"));

        // Channel row click must also enter the closure view and select the channel.
        rt.click(&format!("bench-channel-{BENCH_ID}-power"));
        assert_eq!(rt.state.active_view, crate::ActiveView::Bench);
        assert_eq!(rt.state.host_selected, None);
        assert_eq!(rt.state.bench.selected_channel(), BindingRole::Power);
        assert!(has_key(&rt.elements(), "bench-closure"));
    }

    #[test]
    fn narrow_window_drawer_bench_click_shows_closure() {
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(full_snapshot())));
        let mut s = state_with_ui(ui, false);
        s.sidebar_drawer_open = true;
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (800.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        assert!(has_key(&rt.elements(), "sidebar-drawer-layer"));
        assert!(has_key(&rt.elements(), "bench-sidebar"));
        assert!(has_key(&rt.elements(), &format!("bench-row-{BENCH_ID}")));
        rt.click(&format!("bench-row-{BENCH_ID}"));
        assert!(!rt.state.sidebar_drawer_open);
        assert_eq!(rt.state.active_view, crate::ActiveView::Bench);
        assert!(has_key(&rt.elements(), "bench-closure"));
    }

    #[test]
    fn keyboard_activation_opens_closure_from_bench_and_channel_rows() {
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(full_snapshot())));
        let mut s = state_with_ui(ui, false);
        s.host_mode = true;
        s.host_selected = Some("session-1".into());
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (1280.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        let bench_key = format!("bench-row-{BENCH_ID}");
        rt.update(|_, tx| tx.focus(&bench_key, true));
        rt.frame(0.0);
        rt.key(rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods::default(),
        });
        rt.frame(0.0);
        assert_eq!(rt.state.active_view, crate::ActiveView::Bench);
        assert_eq!(rt.state.host_selected, None);
        assert!(has_key(&rt.elements(), "bench-closure"));

        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(full_snapshot())));
        let mut s = state_with_ui(ui, false);
        s.host_mode = true;
        s.host_selected = Some("session-1".into());
        let mut rt = rune::Runtime::new(s, crate::display::view, (1280.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        let channel_key = format!("bench-channel-{BENCH_ID}-power");
        rt.update(|_, tx| tx.focus(&channel_key, true));
        rt.frame(0.0);
        rt.key(rune::KeyEvent {
            key: rune::Key::Enter,
            mods: rune::Mods::default(),
        });
        rt.frame(0.0);
        assert_eq!(rt.state.active_view, crate::ActiveView::Bench);
        assert_eq!(rt.state.host_selected, None);
        assert_eq!(rt.state.bench.selected_channel(), BindingRole::Power);
        assert!(has_key(&rt.elements(), "bench-closure"));
    }

    #[test]
    fn bind_and_composite_failures_render_accessible_alert_and_preserve_draft_and_selection() {
        // Candidate rejection path: online candidate with forbidden identity source is visible
        // in the picker, clicking it fails validation and must surface an alert without losing draft.
        let mut snapshot = full_snapshot();
        snapshot.discovered.push(DiscoveredDevice::new(
            BindingRole::Serial,
            BAD_SOURCE_ID,
            "com-path",
            "Bad Source TTL",
            Some("COM99"),
        ));
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot)));
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        ui.select_slot(BindingRole::Serial);
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut s = state_with_ui(ui, true);
        s.bench.select_slot(BindingRole::Serial);
        let mut rt = rune::Runtime::new(s, crate::display::view, (1280.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        let candidate_key = rt
            .elements()
            .into_iter()
            .find(|element| {
                !element.exiting
                    && element
                        .key
                        .as_deref()
                        .is_some_and(|key| key.starts_with("bench-candidate-serial-"))
                    && element
                        .label
                        .as_deref()
                        .is_some_and(|label| label.contains(BAD_SOURCE_ID))
            })
            .and_then(|element| element.key)
            .expect("invalid-source candidate should be visible");
        rt.click(&candidate_key);
        let failure = rt.state.bench.last_error().expect("candidate failure recorded").clone();
        assert_eq!(failure.code, codes::UNSTABLE_DEVICE_ID);
        assert_eq!(failure.reason, "identity-source-forbidden");
        assert_eq!(rt.state.bench.selected_bench_id(), Some(BENCH_ID));
        assert_eq!(rt.state.bench.selected_slot(), Some(BindingRole::Serial));
        assert_eq!(
            rt.state.bench.effective_binding(BindingRole::Serial).unwrap().stable_device_id,
            CH340_ID,
            "existing draft must be preserved on rejected bind"
        );
        let elements = rt.elements();
        let note = find_key(&elements, "bench-error-note").expect("error note rendered");
        assert_eq!(note.role, "alert");
        assert!(note.label.as_deref().is_some_and(|label| label.contains("identity-source-forbidden")));
        assert!(has_text(&elements, "identity-source-forbidden"));
        assert!(label_of(&elements, "bench-slot-serial").contains(CH340_ID));

        // Composite callback failure path: stale draft baseline makes mount fail from the button.
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(composite_snapshot())));
        ui.drafts.insert(
            BENCH_ID.to_string(),
            BenchDraft::new(BENCH_ID, 99, TARGET_U5A5, "stm32u5a5", Some(1), 1),
        );
        assert!(ui.pending_write_request().is_none(), "stale draft must not emit write request");
        let mut s = state_with_ui(ui, true);
        s.bench.select_slot(BindingRole::Serial);
        let mut rt = rune::Runtime::new(s, crate::display::view, (1280.0, 900.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        assert!(has_key(&rt.elements(), "bench-composite-mount"));
        rt.click("bench-composite-mount");
        let failure = rt.state.bench.last_error().expect("composite failure recorded").clone();
        assert_eq!(failure.code, codes::REVISION_CONFLICT);
        assert_eq!(failure.reason, "draft-revision-conflict");
        assert_eq!(rt.state.bench.selected_bench_id(), Some(BENCH_ID));
        assert_eq!(rt.state.bench.draft().unwrap().base_binding_revision, 99);
        let elements = rt.elements();
        let note = find_key(&elements, "bench-error-note").expect("error note rendered");
        assert_eq!(note.role, "alert");
        assert!(has_text(&elements, "draft-revision-conflict"));
    }

    #[test]
    fn resolve_outcome_requires_verified_online_runtime_and_rejects_unverified_online() {
        // 1) online=true, verified=false 不得返回 UniqueOnline，必须保持不可用（bench/target-unverified）。
        let mut unverified = full_snapshot();
        unverified.runtime[0].online = true;
        unverified.runtime[0].verified = false;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(unverified.clone())));
        match ui.resolve_outcome() {
            ResolveOutcome::Unavailable { code, message } => {
                assert_eq!(code, codes::TARGET_UNVERIFIED);
                assert!(message.contains("verified=false"), "{message}");
            }
            other => panic!("online=true, verified=false must not resolve as UniqueOnline, got {other:?}"),
        }
        let elements = render_view(bench_state(unverified), 1280.0, 900.0);
        assert!(!has_key(&elements, "bench-auto-resolve"));
        assert!(has_key(&elements, "presence-banner"));
        assert!(has_text(&elements, codes::TARGET_UNVERIFIED));

        // 2) runtime.verified=true 但在线通道未核验或处于 Unverified/矛盾状态时同样不得返回 UniqueOnline，
        //    且侧栏 channel_badge 与渲染标签必须显示为 Unverified 而非绿色在线。
        let online_elements = render_view(bench_state(full_snapshot()), 1280.0, 900.0);
        let online_badge_fill = find_key(&online_elements, &format!("bench-badge-{BENCH_ID}-serial"))
            .expect("online serial badge rendered")
            .fill;
        for (name, role, mutate) in [
            (
                "channel-online-unverified",
                BindingRole::Probe,
                (|snapshot: &mut DirectorySnapshot| {
                    snapshot.runtime[0].channels[0].online = true;
                    snapshot.runtime[0].channels[0].verified = false;
                }) as fn(&mut DirectorySnapshot),
            ),
            ("channel-presence-unverified", BindingRole::Serial, |snapshot| {
                snapshot.runtime[0].channels[1].presence = Presence::Unverified;
            }),
            ("channel-contradictory-presence", BindingRole::Serial, |snapshot| {
                snapshot.runtime[0].channels[1].online = true;
                snapshot.runtime[0].channels[1].presence = Presence::Offline;
            }),
            ("offline-presence-online-verified", BindingRole::Serial, |snapshot| {
                let channel = &mut snapshot.runtime[0].channels[1];
                channel.online = false;
                channel.presence = Presence::Online;
                channel.verified = true;
            }),
            ("offline-presence-online-unverified", BindingRole::Serial, |snapshot| {
                let channel = &mut snapshot.runtime[0].channels[1];
                channel.online = false;
                channel.presence = Presence::Online;
                channel.verified = false;
            }),
        ] {
            let mut snapshot = full_snapshot();
            mutate(&mut snapshot);
            let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(snapshot.clone())));
            assert!(
                matches!(
                    ui.resolve_outcome(),
                    ResolveOutcome::Unavailable { code: codes::TARGET_UNVERIFIED, .. }
                ),
                "{name}: expected Unavailable(TARGET_UNVERIFIED), got {:?}",
                ui.resolve_outcome()
            );
            assert_eq!(
                ui.channel_badge(BENCH_ID, role),
                ChannelBadge::Unverified,
                "{name}: expected ChannelBadge::Unverified"
            );
            let elements = render_view(bench_state(snapshot), 1280.0, 900.0);
            assert!(!has_key(&elements, "bench-auto-resolve"), "{name}: unexpected auto-resolve hint");
            let badge_key = format!("bench-badge-{BENCH_ID}-{}", role.as_str());
            let badge_label = label_of(&elements, &badge_key);
            assert!(
                badge_label.contains("未验证") && !badge_label.contains("在线"),
                "{name}: unexpected badge label {badge_label}"
            );
            let badge_fill = find_key(&elements, &badge_key).expect("badge rendered").fill;
            assert_ne!(
                badge_fill, online_badge_fill,
                "{name}: unverified badge must not reuse online fill"
            );
            let row_label = label_of(&elements, &format!("bench-channel-{BENCH_ID}-{}", role.as_str()));
            assert!(
                row_label.contains("未验证") && !row_label.contains("在线"),
                "{name}: unexpected channel row label {row_label}"
            );
        }

        // 3) 一块 online+verified 与另一块 online+unverified 同时存在：必须报多在线歧义，不得静默取前者。
        let mut mixed = snapshot_with_second_bench(vec![Binding::new(
            BindingRole::Probe,
            SECOND_PROBE_ID,
            SERIALIZER,
        )]);
        mixed.runtime[1].online = true;
        mixed.runtime[1].verified = false;
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(mixed)));
        assert!(matches!(
            ui.resolve_outcome(),
            ResolveOutcome::Ambiguous {
                code: codes::DEVICE_AMBIGUOUS,
                reason: "multiple-online-benches",
                ..
            }
        ));

        // 4) 缺失 runtime 观测不得返回 UniqueOnline。
        let mut missing_runtime = full_snapshot();
        missing_runtime.runtime.clear();
        let ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(missing_runtime)));
        assert_eq!(ui.resolve_outcome(), ResolveOutcome::NoOnlineBench);
    }

    #[test]
    fn channel_badge_preserves_priority_and_rejects_contradictory_presence() {
        let make = |online, verified, occupied, ambiguous, presence| ChannelRuntime {
            role: BindingRole::Serial,
            online,
            presence,
            verified,
            occupied,
            ambiguous,
            locator: Some("COM23".to_string()),
        };
        // 歧义优先级最高，其次占用。
        assert_eq!(make(true, true, true, true, Presence::Online).badge(), ChannelBadge::Ambiguous);
        assert_eq!(make(false, false, true, false, Presence::Ambiguous).badge(), ChannelBadge::Ambiguous);
        assert_eq!(make(true, true, true, false, Presence::Unverified).badge(), ChannelBadge::Occupied);
        assert_eq!(make(true, true, true, false, Presence::Offline).badge(), ChannelBadge::Occupied);
        // 仅 presence=Online 且 online、verified 同时成立才返回 Online。
        assert_eq!(make(true, true, false, false, Presence::Online).badge(), ChannelBadge::Online);
        // 其余矛盾或未验证状态显示 Unverified。
        assert_eq!(make(true, true, false, false, Presence::Unverified).badge(), ChannelBadge::Unverified);
        assert_eq!(make(true, true, false, false, Presence::Offline).badge(), ChannelBadge::Unverified);
        assert_eq!(make(true, false, false, false, Presence::Online).badge(), ChannelBadge::Unverified);
        assert_eq!(make(false, true, false, false, Presence::Online).badge(), ChannelBadge::Unverified);
        assert_eq!(make(false, false, false, false, Presence::Unverified).badge(), ChannelBadge::Unverified);
        // 纯离线（presence=Offline 且 online=false）保持 Offline（即使旧 verified 标志未清零）。
        assert_eq!(make(false, false, false, false, Presence::Offline).badge(), ChannelBadge::Offline);
        assert_eq!(make(false, true, false, false, Presence::Offline).badge(), ChannelBadge::Offline);
    }

    #[test]
    fn draft_cas_invalidates_on_recreated_target_identity_or_generation_with_same_revision() {
        // 场景 1：同 benchId + 同 bindingRevision(0) + 不同 targetId（目标身份重建）。
        let mut recreated_identity = full_snapshot();
        recreated_identity.benches[0].target_id = SECOND_TARGET.to_string();
        let provider = SequenceBenchProvider::new(vec![Ok(full_snapshot()), Ok(recreated_identity.clone())]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(provider));
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        let draft = ui.draft().expect("draft created");
        assert_eq!(draft.base_binding_revision(), 0);
        assert_eq!(draft.base_target_id(), TARGET_U5A5);
        assert_eq!(draft.base_profile_ref(), "stm32u5a5");
        assert_eq!(draft.base_target_generation(), Some(1));
        let request = ui.pending_write_request().expect("initial write request");
        assert_eq!(request.expected_binding_revision, 0);
        assert_eq!(request.expected_target_id, TARGET_U5A5);
        assert_eq!(request.expected_profile_ref, "stm32u5a5");
        assert_eq!(request.expected_target_generation, Some(1));
        assert!(request.validate_cas(&full_snapshot().benches[0], Some(1)).is_ok());
        let cas_err = request
            .validate_cas(&recreated_identity.benches[0], Some(1))
            .unwrap_err();
        assert_eq!(cas_err.code, codes::IDENTITY_MISMATCH);
        assert_eq!(cas_err.reason, "draft-target-identity-conflict");

        ui.refresh();
        assert!(ui.draft().is_none(), "different targetId at same revision must invalidate draft");
        assert!(ui.pending_write_request().is_none());
        let failure = ui.last_error().expect("identity conflict recorded");
        assert_eq!(failure.code, codes::IDENTITY_MISMATCH);
        assert_eq!(failure.reason, "draft-target-identity-conflict");
        assert_eq!(
            ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id,
            SERIAL_ID,
            "old draft must not be silently inherited across target identity recreation"
        );

        // 场景 2：同 benchId + 同 bindingRevision(0) + 同 targetId + 不同 target_generation（同目标重建）。
        let mut recreated_gen = full_snapshot();
        recreated_gen.runtime[0].target_generation = 2;
        let provider = SequenceBenchProvider::new(vec![Ok(full_snapshot()), Ok(recreated_gen.clone())]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(provider));
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        let request = ui.pending_write_request().expect("write request before gen change");
        let cas_err = request.validate_cas(&recreated_gen.benches[0], Some(2)).unwrap_err();
        assert_eq!(cas_err.code, codes::REVISION_CONFLICT);
        assert_eq!(cas_err.reason, "draft-target-generation-conflict");

        ui.refresh();
        assert!(ui.draft().is_none(), "different target_generation at same revision must invalidate draft");
        assert!(ui.pending_write_request().is_none());
        let failure = ui.last_error().expect("generation conflict recorded");
        assert_eq!(failure.code, codes::REVISION_CONFLICT);
        assert_eq!(failure.reason, "draft-target-generation-conflict");
        assert_eq!(
            ui.effective_binding(BindingRole::Serial).unwrap().stable_device_id,
            SERIAL_ID
        );

        // 场景 3：同 benchId + 同 bindingRevision(0) + 同 targetId，但 runtime 消失导致 generation 变为 None。
        let mut lost_runtime = full_snapshot();
        lost_runtime.runtime.clear();
        let provider = SequenceBenchProvider::new(vec![Ok(full_snapshot()), Ok(lost_runtime)]);
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(provider));
        let ch340 = discovered_device(ui.directory().unwrap(), CH340_ID);
        ui.set_slot_from_device(BindingRole::Serial, &ch340).unwrap();
        ui.refresh();
        assert!(ui.draft().is_none());
        assert!(ui.pending_write_request().is_none());
        assert_eq!(ui.last_error().unwrap().code, codes::REVISION_CONFLICT);
        assert_eq!(ui.last_error().unwrap().reason, "draft-target-generation-conflict");

        // 场景 4：validate_pending_write_request 对残留脏基线草稿 fail-closed 并清理草稿与报错。
        let mut ui = BenchUi::with_provider(PROJECT, Box::new(FakeBenchProvider::new(full_snapshot())));
        ui.drafts.insert(
            BENCH_ID.to_string(),
            BenchDraft::new(BENCH_ID, 0, TARGET_U5A5, "stm32u5a5", Some(99), 1),
        );
        assert!(ui.pending_write_request().is_none());
        let err = ui.validate_pending_write_request().unwrap_err();
        assert_eq!(err.code, codes::REVISION_CONFLICT);
        assert_eq!(err.reason, "draft-target-generation-conflict");
        assert!(ui.draft().is_none());
        assert_eq!(ui.last_error().unwrap(), &err);
    }

    #[test]
    fn live_event_clears_unavailable_and_rejects_foreign_project_and_stale_requests() {
        use crate::bench_live::{
            LiveBenchEntry, LiveBenchEvent, LiveBenchInventory, LiveBenchObservation,
            LiveBenchResult, LiveBenchUnavailable, LiveChannelCard,
        };
        let mut ui = BenchUi::unavailable();
        assert!(ui.is_unavailable());

        // Start a list request for proj-a
        let req1 = ui.next_live_list_request("proj-a");

        // Cross-project event MUST be rejected even with matching request_id.
        let foreign = LiveBenchInventory {
            project_key: "proj-b".into(),
            observation: LiveBenchObservation { generation: 1, observed_at: 1.0, stale: false },
            benches: Vec::new(),
            candidates: Vec::new(),
            bench_count: 0,
            candidate_count: 0,
            available_candidates: 0,
            unavailable_candidates: 0,
        };
        assert!(!ui.apply_live_event(LiveBenchEvent {
            request_id: req1,
            project_key: "proj-b".into(),
            result: LiveBenchResult::Listed(Ok(foreign)),
        }));
        assert!(ui.live_inventory().is_none());
        assert!(ui.is_unavailable());

        // Supersede req1 with req2; late req1 MUST be rejected.
        let req2 = ui.next_live_list_request("proj-a");
        let inv_stale = LiveBenchInventory {
            project_key: "proj-a".into(),
            observation: LiveBenchObservation { generation: 1, observed_at: 1.0, stale: true },
            benches: Vec::new(),
            candidates: Vec::new(),
            bench_count: 0,
            candidate_count: 0,
            available_candidates: 0,
            unavailable_candidates: 0,
        };
        assert!(!ui.apply_live_event(LiveBenchEvent {
            request_id: req1,
            project_key: "proj-a".into(),
            result: LiveBenchResult::Listed(Ok(inv_stale)),
        }));
        assert!(ui.live_inventory().is_none());

        // Matching req2 clears `unavailable` and populates `live_inventory`.
        let inv_ok = LiveBenchInventory {
            project_key: "proj-a".into(),
            observation: LiveBenchObservation { generation: 2, observed_at: 2.0, stale: false },
            benches: vec![LiveBenchEntry {
                bindings: vec![Binding::new(BindingRole::Serial, CH340_ID, SERIALIZER)],
                bench_id: "b1".into(),
                alias: "dev-board".into(),
                target_id: "t1".into(),
                profile_ref: "stm32u5a5".into(),
                binding_revision: 3,
                status: "online".into(),
                online: true,
                occupied: false,
                ambiguous: false,
                available: true,
                reason: None,
                channels: vec![LiveChannelCard {
                    channel: "debug".into(),
                    bound: true,
                    bindable: true,
                    derived: false,
                    identity_status: "verified".into(),
                    live_state: "verified-online".into(),
                    status: "online".into(),
                    available: true,
                    occupied: false,
                    occupied_reason: None,
                    verified_capabilities: Vec::new(),
                    unverified_capabilities: Vec::new(),
                    available_actions: Vec::new(),
                    preconditions: Vec::new(),
                    reason: None,
                }],
            }],
            candidates: Vec::new(),
            bench_count: 1,
            candidate_count: 0,
            available_candidates: 0,
            unavailable_candidates: 0,
        };
        assert!(ui.apply_live_event(LiveBenchEvent {
            request_id: req2,
            project_key: "proj-a".into(),
            result: LiveBenchResult::Listed(Ok(inv_ok.clone())),
        }));
        assert!(ui.has_live_inventory());
        assert!(!ui.is_unavailable());

        // Write error surfaces backend gap without clearing inventory.
        let write_req = ui.next_live_write_request("proj-a");
        assert!(ui.apply_live_event(LiveBenchEvent {
            request_id: write_req,
            project_key: "proj-a".into(),
            result: LiveBenchResult::Bound(Err(LiveBenchUnavailable::new(
                crate::bench_live::CODE_TOOL_NOT_IMPLEMENTED,
                "not-implemented",
                "bench_bind not implemented",
            ))),
        }));
        assert!(ui.has_live_inventory());
        assert_eq!(
            ui.live_unavailable().map(|e| e.code.as_str()),
            Some(crate::bench_live::CODE_TOOL_NOT_IMPLEMENTED)
        );
        assert_eq!(ui.persisted_binding(BindingRole::Serial).unwrap().stable_device_id, CH340_ID);
        let old = ui.next_live_list_request("proj-a");
        let write = ui.next_live_write_request("proj-a");
        assert!(ui.apply_live_event(LiveBenchEvent {
            request_id: write, project_key: "proj-a".into(),
            result: LiveBenchResult::Unbound(Ok(Json::Null)),
        }));
        assert!(!ui.apply_live_event(LiveBenchEvent {
            request_id: old, project_key: "proj-a".into(),
            result: LiveBenchResult::Listed(Ok(inv_ok.clone())),
        }));
        let mut empty = inv_ok;
        empty.benches.clear();
        empty.bench_count = 0;
        assert!(ui.apply_live_event(LiveBenchEvent {
            request_id: write, project_key: "proj-a".into(),
            result: LiveBenchResult::Listed(Ok(empty)),
        }));
        assert!(ui.persisted_binding(BindingRole::Serial).is_none());
    }
}

#[cfg(all(windows, test))]
include!("../../../../test/product-shell-client.rs");
