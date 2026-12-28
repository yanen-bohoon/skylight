//! B6：历史回看与归档查看器状态。
//!
//! 只消费 Host 的只读历史动作：`logs.sessions` / `logs.read` / `logs.prune` / `logs.settings`
//! 与 `ssh.archive.get` / `ssh.archive.now`。所有请求都经 `host_source` 白名单信封发出；
//! 查看历史只读 Host 持久化文件，不触碰串口/探针/OpenOCD（打开历史与场景零硬件请求）。

use base64::{engine::general_purpose::STANDARD, Engine};

use crate::host_source::{self, B6Op, B6Outcome, B6Request, HostCommand, Json, RpcFailure};
use crate::State;
use rune::TextEdit;

#[derive(Clone, Debug, PartialEq)]
pub struct HistorySession {
    pub session_id: String,
    pub directory_name: String,
    pub directory_index: u64,
    pub file_kind: String,
    pub bytes: u64,
    pub created_at: Option<f64>,
    pub closed_at: Option<f64>,
    pub path: String,
    pub baud_rate: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct HistoryLine {
    pub t: Option<f64>,
    pub s: String,
    pub x: String,
    pub direction: String,
    pub actor: String,
}

impl HistoryLine {
    /// 旧归档记录（只有 t/s/x）在读取层的兼容构造：TX 来源一律 unknown。
    pub fn legacy(t: Option<f64>, s: impl Into<String>, x: impl Into<String>) -> Self {
        let s = s.into();
        // 与 Host logRecordDirection 一致：旧 t/s/x 只有 tx/rx 可推导方向，其余 unknown。
        let direction = match s.as_str() {
            "tx" => "tx",
            "rx" => "rx",
            _ => "unknown",
        };
        Self { t, s, x: x.into(), direction: direction.to_string(), actor: "unknown".to_string() }
    }

    pub fn display_source(&self) -> String {
        match self.s.as_str() {
            "tx" => match self.actor.as_str() {
                "human" => "TX · human".to_string(),
                "agent" => "TX · agent".to_string(),
                _ => "TX · unknown".to_string(),
            },
            "rx" => "RX".to_string(),
            "sys" => "SYS".to_string(),
            "flash" => "FLASH".to_string(),
            other => {
                let trimmed = other.trim();
                if trimmed.is_empty() {
                    "UNKNOWN".to_string()
                } else {
                    trimmed.to_uppercase()
                }
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LogSettings {
    pub retention_days: Option<f64>,
    pub fsync_interval_ms: Option<f64>,
    pub max_project_bytes: Option<f64>,
    pub compress_on_close: Option<bool>,
    pub prune_interval_ms: Option<f64>,
    pub drain_timeout_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ArchiveView {
    pub session_id: String,
    pub host: String,
    pub user: String,
    pub port: u64,
    pub name: String,
    pub label: String,
    pub created_at: Option<f64>,
    pub closed_at: Option<f64>,
    pub cols: u64,
    pub rows: u64,
    pub lines: Vec<String>,
    pub input_count: usize,
}

#[derive(Clone, Debug)]
pub struct HistoryState {
    pub open: bool,
    pub project_key: Option<String>,
    pub sessions: Vec<HistorySession>,
    pub sessions_loaded: bool,
    pub sessions_req: Option<u64>,
    pub settings: Option<LogSettings>,
    pub settings_req: Option<u64>,
    pub settings_error: Option<String>,
    pub selected_session: Option<String>,
    pub selected_directory: Option<String>,
    pub selected_name: Option<String>,
    pub lines: Vec<HistoryLine>,
    pub next_offset: u64,
    pub eof: bool,
    pub bad_lines: u64,
    pub read_req: Option<u64>,
    pub read_error: Option<String>,
    pub read_pending: bool,
    pub prune_req: Option<u64>,
    pub prune_dry_run: bool,
    pub prune_notice: Option<String>,
    pub archive_req: Option<u64>,
    pub archive_now_req: Option<u64>,
    pub archive_session: Option<String>,
    pub archive: Option<ArchiveView>,
    pub archive_error: Option<String>,
    pub archive_now_notice: Option<String>,
    pub error: Option<String>,
    /// R2 42：历史右侧 HEX 滑块的状态（按会话 key 记）。
    pub hex_keys: std::collections::HashSet<String>,
    /// R2 43：独立日志查看器（旧 sheets.js:921-1062）。
    pub viewer_open: bool,
    pub viewer_from: TextEdit,
    pub viewer_to: TextEdit,
    pub viewer_source: u8,
    pub viewer_page: u32,
    /// 旧 archive-viewer 的 `droppedOldest`：Host 报告的最旧行丢弃数（没有报告就是 0）。
    pub viewer_dropped: u64,
}

impl Default for HistoryState {
    fn default() -> Self {
        Self {
            open: false,
            project_key: None,
            sessions: Vec::new(),
            sessions_loaded: false,
            sessions_req: None,
            settings: None,
            settings_req: None,
            settings_error: None,
            selected_session: None,
            selected_directory: None,
            selected_name: None,
            lines: Vec::new(),
            next_offset: 0,
            eof: true,
            bad_lines: 0,
            read_req: None,
            read_error: None,
            read_pending: false,
            prune_req: None,
            prune_dry_run: true,
            prune_notice: None,
            archive_req: None,
            archive_now_req: None,
            archive_session: None,
            archive: None,
            archive_error: None,
            archive_now_notice: None,
            error: None,
            hex_keys: std::collections::HashSet::new(),
            viewer_open: false,
            viewer_from: TextEdit::new("1"),
            viewer_to: TextEdit::new(""),
            viewer_source: 0,
            viewer_page: 1,
            viewer_dropped: 0,
        }
    }
}

fn str_of(value: &Json, key: &str) -> String {
    value.get(key).and_then(Json::as_str).unwrap_or("").to_string()
}

fn num_of(value: &Json, key: &str) -> Option<f64> {
    value.get(key).and_then(Json::as_f64).filter(|number| number.is_finite())
}

fn opt_str_of(value: &Json, key: &str) -> Option<String> {
    value.get(key).and_then(Json::as_str).filter(|text| !text.is_empty()).map(str::to_string)
}

fn bool_of(value: &Json, key: &str) -> Option<bool> {
    value.get(key).and_then(Json::as_bool)
}

pub fn parse_history_sessions(value: &Json) -> Vec<HistorySession> {
    let rows = value.get("sessions").and_then(Json::as_array).unwrap_or(&[]);
    rows.iter()
        .filter_map(|row| {
            let session_id = opt_str_of(row, "sessionId")?;
            let directory_name = opt_str_of(row, "directoryName")?;
            Some(HistorySession {
                session_id,
                directory_name,
                directory_index: num_of(row, "directoryIndex").unwrap_or(0.0).max(0.0) as u64,
                file_kind: row.get("fileKind").and_then(Json::as_str).unwrap_or("").to_string(),
                bytes: num_of(row, "bytes").unwrap_or(0.0).max(0.0) as u64,
                created_at: num_of(row, "createdAt"),
                closed_at: num_of(row, "closedAt"),
                path: str_of(row, "path"),
                baud_rate: num_of(row, "baudRate").unwrap_or(0.0).max(0.0) as u64,
            })
        })
        .collect()
}

pub fn parse_settings(value: &Json) -> Option<LogSettings> {
    let settings = value.get("settings")?;
    if !matches!(settings, Json::Object(_)) {
        return None;
    }
    Some(LogSettings {
        retention_days: num_of(settings, "retentionDays"),
        fsync_interval_ms: num_of(settings, "fsyncIntervalMs"),
        max_project_bytes: num_of(settings, "maxProjectBytes"),
        compress_on_close: bool_of(settings, "compressOnClose"),
        prune_interval_ms: num_of(settings, "pruneIntervalMs"),
        drain_timeout_ms: num_of(settings, "drainTimeoutMs"),
    })
}

pub fn parse_archive(value: &Json) -> Option<ArchiveView> {
    let archive = value.get("archive")?;
    if !matches!(archive, Json::Object(_)) {
        return None;
    }
    let session_id = opt_str_of(archive, "sessionId")?;
    let lines = archive
        .get("lines")
        .and_then(Json::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(Json::as_str)
                .map(host_source::strip_ansi)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Some(ArchiveView {
        session_id,
        host: str_of(archive, "host"),
        user: str_of(archive, "user"),
        port: num_of(archive, "port").unwrap_or(0.0).max(0.0) as u64,
        name: str_of(archive, "name"),
        label: str_of(archive, "label"),
        created_at: num_of(archive, "createdAt"),
        closed_at: num_of(archive, "closedAt"),
        cols: num_of(archive, "cols").unwrap_or(0.0).max(0.0) as u64,
        rows: num_of(archive, "rows").unwrap_or(0.0).max(0.0) as u64,
        lines,
        input_count: archive
            .get("inputEvents")
            .and_then(Json::as_array)
            .map(|rows| rows.len())
            .unwrap_or(0),
    })
}

/// 解码 `logs.read` 返回的 base64 NDJSON 字节（Host 已按换行对齐整行）。
pub fn decode_log_chunk(bytes: &[u8]) -> (Vec<HistoryLine>, u64) {
    let text = String::from_utf8_lossy(bytes);
    let mut lines = Vec::new();
    let mut bad = 0u64;
    for raw in text.split('\n') {
        let raw = raw.trim_end_matches('\r').trim();
        if raw.is_empty() {
            continue;
        }
        match host_source::parse_json(raw) {
            Ok(value) => {
                let Some(x) = value.get("x").and_then(Json::as_str) else {
                    bad += 1;
                    continue;
                };
                let s = value.get("s").and_then(Json::as_str).unwrap_or("sys").to_string();
                // 与 Host 回放投影同口径：s=tx/rx 直接决定方向；其余才看可信
                // direction 字段。actor 只接受明确可信的 human/agent，缺失或旧
                // 记录一律 unknown，绝不默认成 human。
                let direction = match s.as_str() {
                    "tx" => "tx".to_string(),
                    "rx" => "rx".to_string(),
                    _ => match value.get("direction").and_then(Json::as_str) {
                        Some("tx") => "tx".to_string(),
                        Some("rx") => "rx".to_string(),
                        _ => "unknown".to_string(),
                    },
                };
                let actor = match value.get("actor").and_then(Json::as_str) {
                    Some("human") => "human".to_string(),
                    Some("agent") => "agent".to_string(),
                    _ => "unknown".to_string(),
                };
                lines.push(HistoryLine {
                    t: value.get("t").and_then(Json::as_f64),
                    s,
                    x: host_source::strip_ansi(x),
                    direction,
                    actor,
                });
            }
            Err(_) => bad += 1,
        }
    }
    (lines, bad)
}

fn summary_text(value: &Json) -> String {
    match value {
        Json::Object(entries) => {
            let parts: Vec<String> = entries
                .iter()
                .filter_map(|(key, item)| match item {
                    Json::String(text) => Some(format!("{key}={text}")),
                    Json::Number(number) => Some(format!(
                        "{key}={}",
                        if number.fract() == 0.0 { format!("{number:.0}") } else { format!("{number}") }
                    )),
                    Json::Bool(flag) => Some(format!("{key}={flag}")),
                    Json::Null => Some(format!("{key}=null")),
                    _ => None,
                })
                .collect();
            if parts.is_empty() {
                "（无摘要字段）".to_string()
            } else {
                parts.join(" · ")
            }
        }
        Json::Null => "（无摘要）".to_string(),
        other => format!("{other:?}"),
    }
}

pub fn failure_text(failure: &RpcFailure) -> String {
    match (failure.code.is_empty(), failure.message.is_empty()) {
        (true, true) => "Host 请求失败（无错误详情）".to_string(),
        (true, false) => failure.message.clone(),
        (false, true) => failure.code.clone(),
        (false, false) => format!("{}（{}）", failure.message, failure.code),
    }
}

pub fn archive_failure_text(failure: &RpcFailure) -> String {
    match failure.code.as_str() {
        "ssh/archive-not-found" => "未找到该会话的 SSH 终端归档（ssh/archive-not-found）".to_string(),
        "ssh/archive-unavailable" => "SSH 终端归档不可用（ssh/archive-unavailable）".to_string(),
        "ssh/archive-failed" => format!("SSH 终端归档失败（ssh/archive-failed）：{}", failure.message),
        "session/not-found" => "会话不存在或已关闭（session/not-found）".to_string(),
        _ => failure_text(failure),
    }
}

pub fn format_time(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|value| value.is_finite()) else {
        return "-".to_string();
    };
    let total_seconds = (ms / 1000.0).floor() as i64;
    let days = total_seconds.div_euclid(86_400);
    let seconds = total_seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month as u32, day as u32)
}

pub fn format_bytes(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}

fn current_project_key(s: &State) -> Option<String> {
    if let Some(selected) = s.host_selected.as_deref() {
        if let Some(session) = s.host_sessions.iter().find(|session| session.id == selected) {
            if !session.project.is_empty() {
                return Some(session.project.clone());
            }
        }
    }
    s.host_sessions
        .iter()
        .find(|session| session.session_type == "serial" && !session.project.is_empty())
        .or_else(|| s.host_sessions.iter().find(|session| !session.project.is_empty()))
        .map(|session| session.project.clone())
}

fn next_request_id(s: &mut State) -> u64 {
    s.b6_seq = s.b6_seq.wrapping_add(1).max(1);
    s.b6_seq
}

fn send(s: &mut State, op: B6Op) -> Option<u64> {
    if !crate::startup::can_operate(s) {
        s.history.error = Some(crate::startup::RESTORING_TEXT.to_string());
        return None;
    }
    let request_id = next_request_id(s);
    let Some(tx) = &s.host_cmd else {
        s.history.error = Some("Host 命令通道未就绪".to_string());
        return None;
    };
    if tx.try_send(HostCommand::B6(B6Request { request_id, op })).is_err() {
        s.history.error = Some("历史请求队列已满或 Host 未就绪".to_string());
        return None;
    }
    Some(request_id)
}

pub fn open(s: &mut State) {
    s.history.open = true;
    s.history.error = None;
    let project = current_project_key(s);
    s.history.project_key = project;
    refresh_sessions(s);
    refresh_settings(s);
}

pub fn close(s: &mut State) {
    s.history.open = false;
}

pub fn refresh_sessions(s: &mut State) {
    let request = send(s, B6Op::LogsSessions { project_key: s.history.project_key.clone() });
    if request.is_some() {
        s.history.sessions_req = request;
        s.history.error = None;
    }
}

pub fn refresh_settings(s: &mut State) {
    let request = send(s, B6Op::LogsSettings);
    if request.is_some() {
        s.history.settings_req = request;
        s.history.settings_error = None;
    }
}

pub fn read_session(s: &mut State, session_id: &str, directory_name: &str, name: &str) {
    s.history.selected_session = Some(session_id.to_string());
    s.history.selected_directory = Some(directory_name.to_string());
    s.history.selected_name = Some(name.to_string());
    s.history.lines.clear();
    s.history.next_offset = 0;
    s.history.eof = false;
    s.history.bad_lines = 0;
    s.history.viewer_dropped = 0;
    s.history.read_error = None;
    s.history.read_pending = true;
    let request = send(
        s,
        B6Op::LogsRead {
            session_id: session_id.to_string(),
            directory_name: Some(directory_name.to_string()),
            offset_bytes: None,
            max_bytes: None,
            project_key: s.history.project_key.clone(),
        },
    );
    s.history.read_req = request;
    if request.is_none() {
        s.history.read_pending = false;
    }
}

pub fn read_more(s: &mut State) {
    if s.history.read_pending || s.history.eof {
        return;
    }
    let (Some(session_id), Some(directory_name)) = (
        s.history.selected_session.clone(),
        s.history.selected_directory.clone(),
    ) else {
        return;
    };
    s.history.read_error = None;
    s.history.read_pending = true;
    let request = send(
        s,
        B6Op::LogsRead {
            session_id,
            directory_name: Some(directory_name),
            offset_bytes: Some(s.history.next_offset),
            max_bytes: None,
            project_key: s.history.project_key.clone(),
        },
    );
    s.history.read_req = request;
    if request.is_none() {
        s.history.read_pending = false;
    }
}

pub fn prune(s: &mut State, dry_run: bool) {
    s.history.prune_dry_run = dry_run;
    s.history.prune_notice = None;
    let request = send(
        s,
        B6Op::LogsPrune {
            project_key: s.history.project_key.clone(),
            days: None,
            max_bytes: None,
            dry_run,
        },
    );
    s.history.prune_req = request;
}

pub fn archive_get(s: &mut State, session_id: &str) {
    s.history.archive_session = Some(session_id.to_string());
    s.history.archive_error = None;
    s.history.archive_now_notice = None;
    let request = send(s, B6Op::SshArchiveGet { session_id: session_id.to_string() });
    s.history.archive_req = request;
}

pub fn archive_now(s: &mut State, session_id: &str) {
    s.history.archive_session = Some(session_id.to_string());
    s.history.archive_error = None;
    s.history.archive_now_notice = None;
    let request = send(s, B6Op::SshArchiveNow { session_id: session_id.to_string() });
    s.history.archive_now_req = request;
}

/// 处理 `HostEvent::B6`（`host_adapter` 调用）。
pub fn apply_result(s: &mut State, request_id: u64, outcome: B6Outcome) {
    if s.history.sessions_req == Some(request_id) {
        s.history.sessions_req = None;
        match outcome {
            B6Outcome::Value(value) => {
                s.history.sessions = parse_history_sessions(&value);
                s.history.sessions_loaded = true;
                s.history.error = None;
            }
            B6Outcome::Failure(failure) => {
                s.history.error = Some(format!("logs.sessions 失败：{}", failure_text(&failure)));
            }
        }
        return;
    }
    if s.history.settings_req == Some(request_id) {
        s.history.settings_req = None;
        match outcome {
            B6Outcome::Value(value) => match parse_settings(&value) {
                Some(settings) => {
                    s.history.settings = Some(settings);
                    s.history.settings_error = None;
                }
                None => s.history.settings_error = Some("logs.settings 返回缺少 settings".to_string()),
            },
            B6Outcome::Failure(failure) => {
                s.history.settings_error = Some(format!("logs.settings 失败：{}", failure_text(&failure)));
            }
        }
        return;
    }
    if s.history.read_req == Some(request_id) {
        s.history.read_req = None;
        s.history.read_pending = false;
        match outcome {
            B6Outcome::Value(value) => {
                let Some(encoded) = value.get("bytes").and_then(Json::as_str) else {
                    s.history.read_error = Some("logs.read 返回缺少 bytes".to_string());
                    return;
                };
                match STANDARD.decode(encoded) {
                    Ok(bytes) => {
                        let (lines, bad) = decode_log_chunk(&bytes);
                        s.history.lines.extend(lines);
                        s.history.bad_lines = s
                            .history
                            .bad_lines
                            .saturating_add(bad)
                            .saturating_add(num_of(&value, "badLines").unwrap_or(0.0).max(0.0) as u64);
                        s.history.eof = bool_of(&value, "eof").unwrap_or(true);
                        let dropped = ["dropped", "droppedOldest", "droppedLines"]
                            .into_iter()
                            .find_map(|key| num_of(&value, key))
                            .unwrap_or(0.0)
                            .max(0.0);
                        s.history.viewer_dropped = s.history.viewer_dropped.saturating_add(dropped as u64);
                        s.history.next_offset = num_of(&value, "nextOffsetBytes")
                            .unwrap_or(s.history.next_offset as f64)
                            .max(0.0) as u64;
                        s.history.read_error = None;
                    }
                    Err(error) => s.history.read_error = Some(format!("logs.read base64 无效：{error}")),
                }
            }
            B6Outcome::Failure(failure) => {
                s.history.read_error = Some(format!("logs.read 失败：{}", failure_text(&failure)));
            }
        }
        return;
    }
    if s.history.prune_req == Some(request_id) {
        s.history.prune_req = None;
        let mode = if s.history.prune_dry_run { "预演" } else { "执行" };
        match outcome {
            B6Outcome::Value(value) => {
                s.history.prune_notice = Some(format!("logs.prune {mode}：{}", summary_text(&value)));
            }
            B6Outcome::Failure(failure) => {
                s.history.prune_notice = Some(format!("logs.prune {mode}失败：{}", failure_text(&failure)));
            }
        }
        return;
    }
    if s.history.archive_req == Some(request_id) {
        s.history.archive_req = None;
        match outcome {
            B6Outcome::Value(value) => match parse_archive(&value) {
                Some(archive) => {
                    s.history.archive_session = Some(archive.session_id.clone());
                    s.history.archive = Some(archive);
                    s.history.archive_error = None;
                }
                None => s.history.archive_error = Some("ssh.archive.get 返回缺少 archive".to_string()),
            },
            B6Outcome::Failure(failure) => {
                s.history.archive = None;
                s.history.archive_error = Some(archive_failure_text(&failure));
            }
        }
        return;
    }
    if s.history.archive_now_req == Some(request_id) {
        s.history.archive_now_req = None;
        match outcome {
            B6Outcome::Value(value) => {
                let archived = bool_of(&value, "archived").unwrap_or(false);
                let session_id = str_of(&value, "sessionId");
                let name = str_of(&value, "name");
                let lines = num_of(&value, "lines").unwrap_or(0.0).max(0.0) as u64;
                s.history.archive_now_notice = Some(format!(
                    "ssh.archive.now：archived={archived} · session={session_id} · name={name} · lines={lines}（只持久化归档，不关闭会话）"
                ));
            }
            B6Outcome::Failure(failure) => {
                s.history.archive_now_notice = Some(format!("ssh.archive.now 失败：{}", archive_failure_text(&failure)));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::parse_json;

    #[test]
    fn parses_sessions_and_settings() {
        let sessions = parse_history_sessions(
            &parse_json(r#"{"sessions":[{"sessionId":"serial-log-1","directoryName":"serial-log-1","directoryIndex":1,"fileKind":"ndjson","bytes":2048,"createdAt":1000,"closedAt":null,"path":"COM7","baudRate":115200}]}"#).unwrap(),
        );
        assert_eq!(sessions.len(), 1);
        assert_eq!(sessions[0].session_id, "serial-log-1");
        assert_eq!(sessions[0].file_kind, "ndjson");
        assert_eq!(sessions[0].bytes, 2048);
        assert_eq!(sessions[0].baud_rate, 115200);
        let settings = parse_settings(
            &parse_json(r#"{"settings":{"retentionDays":14,"fsyncIntervalMs":200,"maxProjectBytes":33554432,"compressOnClose":true,"pruneIntervalMs":3600000,"drainTimeoutMs":3000}}"#).unwrap(),
        )
        .unwrap();
        assert_eq!(settings.retention_days, Some(14.0));
        assert_eq!(settings.compress_on_close, Some(true));
    }

    #[test]
    fn decodes_ndjson_and_counts_bad_lines() {
        let raw = b"{\"t\":1000,\"s\":\"rx\",\"x\":\"boot\\n\"}\n{\"t\":1001,\"s\":\"tx\",\"x\":\"\\u001b[32mok\\u001b[0m\"}\nnot-json\n{\"t\":1002}\n";
        let (lines, bad) = decode_log_chunk(raw);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].x, "boot\n");
        assert_eq!(lines[1].x, "ok");
        assert_eq!(lines[1].s, "tx");
        assert_eq!(bad, 2);
    }

    #[test]
    fn parses_archive_and_formats_time() {
        let archive = parse_archive(
            &parse_json(r##"{"archive":{"sessionId":"ssh-1","host":"10.0.0.5","user":"root","port":22,"name":"board","label":"板卡","createdAt":1000,"closedAt":2000,"cols":120,"rows":32,"lines":["login: root","# uptime"],"inputEvents":[{"actor":"human","text":"ls\\r","at":1500}]}}"##).unwrap(),
        )
        .unwrap();
        assert_eq!(archive.session_id, "ssh-1");
        assert_eq!(archive.lines, vec!["login: root".to_string(), "# uptime".to_string()]);
        assert_eq!(archive.input_count, 1);
        assert_eq!(format_time(Some(0.0)), "1970-01-01 00:00:00");
        assert_eq!(format_time(Some(1_700_000_000_000.0)), "2023-11-14 22:13:20");
        assert_eq!(format_bytes(2048), "2.0 KiB");
    }

    #[test]
    fn logs_read_preserves_tx_actor_and_marks_legacy_unknown() {
        let human = format!(r#"{{"t":1000,"s":"tx","x":"same\n","direction":"tx","actor":"human"}}"#);
        let agent = format!(r#"{{"t":1001,"s":"tx","x":"same\n","direction":"tx","actor":"agent"}}"#);
        let legacy = format!(r#"{{"t":1002,"s":"tx","x":"same\n"}}"#);
        let rx = format!(r#"{{"t":1003,"s":"rx","x":"same\n"}}"#);
        let raw = format!("{human}\n{agent}\n{legacy}\n{rx}\n");
        let encoded = STANDARD.encode(raw.as_bytes());
        let payload = format!(
            r#"{{"bytes":"{encoded}","eof":true,"nextOffsetBytes":{},"badLines":0}}"#,
            raw.len()
        );
        let mut s = State::default();
        s.history.read_req = Some(7);
        apply_result(
            &mut s,
            7,
            B6Outcome::Value(host_source::parse_json(&payload).expect("logs.read payload")),
        );
        assert_eq!(s.history.lines.len(), 4);
        assert_eq!(s.history.lines[0].x, "same\n");
        assert_eq!(s.history.lines[0].direction, "tx");
        assert_eq!(s.history.lines[0].actor, "human");
        assert_eq!(s.history.lines[1].actor, "agent");
        assert_eq!(s.history.lines[2].direction, "tx");
        assert_eq!(s.history.lines[2].actor, "unknown", "legacy TX must stay unknown");
        assert_eq!(s.history.lines[3].direction, "rx");
        assert_eq!(s.history.lines[3].actor, "unknown");
        let labels: Vec<String> = s.history.lines.iter().map(HistoryLine::display_source).collect();
        assert_eq!(labels, vec!["TX · human", "TX · agent", "TX · unknown", "RX"]);
    }

    #[test]
    fn failure_texts_are_friendly_and_keep_code() {
        let failure = RpcFailure {
            code: "ssh/archive-not-found".to_string(),
            message: "no archive".to_string(),
            reason: String::new(),
            status: Some(200),
            transport: false,
        };
        assert!(archive_failure_text(&failure).contains("未找到"));
        let failure = RpcFailure {
            code: "logs/read".to_string(),
            message: "session/log-not-found".to_string(),
            reason: String::new(),
            status: Some(200),
            transport: false,
        };
        assert!(failure_text(&failure).contains("session/log-not-found"));
    }
}
