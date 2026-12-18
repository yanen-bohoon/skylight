//! Host 只读接入：discovery → /rpc（host.status / sessions.list）→ /events 与 /serialLog/stream。
//!
//! 只依赖 std（HTTP/1.1 + WebSocket 客户端都手写）。所有动作都是只读的；不调用 open/write/close。
//! 数据源通过 `SKYLIGHT_SOURCE=host` 打开，discovery 文件由 `SKYLIGHT_DISCOVERY` 指定，或从
//! `SKYLIGHT_HOME\skylight\host-*.json` 里取最新一份。

use rune::Waker;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::mpsc::Sender;
use std::thread;
use std::time::{Duration, SystemTime};

/// 原型对 Host 允许的 RPC 动作白名单（第五批只读守卫）。
///
/// `rpc()` 在发请求前强制检查，仓库测试同时静态扫描所有调用点：加任何写动作（open /
/// write / close / activate / shutdown…）都会让 `cargo test` 变红。新增只读动作也必须
/// 显式改这里并重新评审只读边界。
const ALLOWED_RPC_ACTIONS: &[&str] = &["host.status", "sessions.list"];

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

#[derive(Debug)]
pub enum HostEvent {
    Status { running: bool, version: String },
    Sessions(Vec<SessionInfo>),
    LogReset(Vec<(u64, String)>),
    LogAppend(Vec<(u64, String)>),
    Error(String),
}

/// 后台启动只读接入；数据通过 `tx` 回传，每次回传后 `waker` 唤醒 UI。
pub fn spawn(discovery: Option<String>, tx: Sender<HostEvent>, waker: Waker) {
    thread::spawn(move || run(discovery, tx, waker));
}

fn run(discovery: Option<String>, tx: Sender<HostEvent>, waker: Waker) {
    let file = match discovery_file(discovery) {
        Ok(file) => file,
        Err(error) => {
            let _ = tx.send(HostEvent::Error(error));
            (waker)();
            return;
        }
    };
    let mut last_error = String::new();
    let mut log_started = false;
    loop {
        let discovered = match read_discovery(&file) {
            Ok(value) => value,
            Err(error) => {
                if error != last_error {
                    let _ = tx.send(HostEvent::Error(error.clone()));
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
                let _ = tx.send(HostEvent::Error(error));
                (waker)();
                return;
            }
        };
        let status = rpc(&host, port, &discovered.token, "host.status", "{}");
        if let Ok(value) = status {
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
            let _ = tx.send(HostEvent::Status { running, version });
            (waker)();
        }
        let mut sessions = fetch_sessions(&host, port, &discovered.token).unwrap_or_default();
        let _ = tx.send(HostEvent::Sessions(sessions.clone()));
        (waker)();
        if !log_started {
            if let Some(first) = sessions.iter().find(|session| session.session_type == "serial") {
                start_log(
                    host.clone(),
                    port,
                    discovered.token.clone(),
                    first.id.clone(),
                    tx.clone(),
                    waker.clone(),
                );
                log_started = true;
            }
        }
        // /events：首帧 sessions.reset；之后任何 session/host 事件都重新拉一次只读快照。
        loop {
            let path = format!("/events?token={}", percent(&discovered.token));
            let mut stream = match ws_connect(&host, port, &path) {
                Ok(stream) => stream,
                Err(error) => {
                    if error != last_error {
                        let _ = tx.send(HostEvent::Error(error.clone()));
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
                if let Ok(value) = rpc(&host, port, &discovered.token, "host.status", "{}") {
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
                    let _ = tx.send(HostEvent::Status { running, version });
                }
                sessions = fetch_sessions(&host, port, &discovered.token).unwrap_or_default();
                let _ = tx.send(HostEvent::Sessions(sessions.clone()));
                if !log_started {
                    if let Some(first) = sessions.iter().find(|session| session.session_type == "serial") {
                        start_log(
                            host.clone(),
                            port,
                            discovered.token.clone(),
                            first.id.clone(),
                            tx.clone(),
                            waker.clone(),
                        );
                        log_started = true;
                    }
                }
                (waker)();
            }
            thread::sleep(Duration::from_secs(1));
        }
    }
}

fn start_log(host: String, port: u16, token: String, session_id: String, tx: Sender<HostEvent>, waker: Waker) {
    thread::spawn(move || loop {
        let path = format!(
            "/serialLog/stream?sessionId={}&token={}",
            percent(&session_id),
            percent(&token)
        );
        let mut stream = match ws_connect(&host, port, &path) {
            Ok(stream) => stream,
            Err(_) => {
                thread::sleep(Duration::from_secs(1));
                continue;
            }
        };
        let mut next_seq = 1u64;
        while let Ok(Some(text)) = ws_read_text(&mut stream) {
            let Ok(frame) = parse_json(&text) else { continue };
            let kind = frame.get("type").and_then(Json::as_str).unwrap_or("");
            if kind != "snapshot" && kind != "data" {
                continue;
            }
            let lines = frame
                .get("lines")
                .and_then(Json::as_array)
                .map(|rows| {
                    rows.iter()
                        .filter_map(|row| {
                            let text = row.get("text").and_then(Json::as_str)?;
                            let seq = row.get("seq").and_then(Json::as_f64).map(|n| n as u64);
                            Some((seq, strip_ansi(text)))
                        })
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if kind == "snapshot" {
                next_seq = 1;
                let mut out = Vec::with_capacity(lines.len());
                for (seq, text) in lines {
                    let seq = seq.unwrap_or(next_seq);
                    next_seq = seq + 1;
                    out.push((seq, text));
                }
                let _ = tx.send(HostEvent::LogReset(out));
            } else if !lines.is_empty() {
                let mut out = Vec::with_capacity(lines.len());
                for (seq, text) in lines {
                    let seq = seq.unwrap_or(next_seq);
                    next_seq = next_seq.max(seq + 1);
                    out.push((seq, text));
                }
                let _ = tx.send(HostEvent::LogAppend(out));
            }
            (waker)();
        }
        thread::sleep(Duration::from_secs(1));
    });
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
        })
        .filter(|session| !session.id.is_empty())
        .collect())
}

// ────────────────────────────── discovery ──────────────────────────────

struct Discovery {
    url: String,
    token: String,
}

fn discovery_file(explicit: Option<String>) -> Result<PathBuf, String> {
    if let Some(path) = explicit.filter(|value| !value.trim().is_empty()) {
        return Ok(PathBuf::from(path));
    }
    let home = std::env::var("SKYLIGHT_HOME")
        .map_err(|_| "Host 只读接入需要 SKYLIGHT_DISCOVERY 或 SKYLIGHT_HOME".to_string())?;
    let directory = Path::new(&home).join("skylight");
    let mut best: Option<(SystemTime, PathBuf)> = None;
    for entry in fs::read_dir(&directory).map_err(|error| format!("读不到 {}: {error}", directory.display()))? {
        let Ok(entry) = entry else { continue };
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !(name.starts_with("host-") && name.ends_with(".json")) {
            continue;
        }
        let modified = entry.metadata().and_then(|meta| meta.modified()).unwrap_or(SystemTime::UNIX_EPOCH);
        if best.as_ref().map_or(true, |(at, _)| modified > *at) {
            best = Some((modified, entry.path()));
        }
    }
    best.map(|(_, path)| path)
        .ok_or_else(|| format!("{} 里没有 host-*.json（Host 未启动或已被清理）", directory.display()))
}

fn read_discovery(path: &PathBuf) -> Result<Discovery, String> {
    let text = fs::read_to_string(path).map_err(|error| format!("读 discovery 失败: {error}"))?;
    let value = parse_json(&text).map_err(|error| format!("discovery JSON 无效: {error}"))?;
    let url = value.get("url").and_then(Json::as_str).unwrap_or("").to_string();
    let token = value.get("token").and_then(Json::as_str).unwrap_or("").to_string();
    if !url.starts_with("http://") || token.is_empty() {
        return Err("discovery 缺少 http url 或 token".to_string());
    }
    Ok(Discovery { url, token })
}

// ────────────────────────────── HTTP ──────────────────────────────

fn split_url(url: &str) -> Result<(String, u16), String> {
    let rest = url.strip_prefix("http://").ok_or("只支持 http://127.0.0.1 Host")?;
    let (host, port) = rest.rsplit_once(':').ok_or("Host URL 缺少端口")?;
    let port = port.trim_end_matches('/').parse::<u16>().map_err(|_| "Host 端口无效".to_string())?;
    Ok((host.to_string(), port))
}

fn rpc(host: &str, port: u16, token: &str, action: &str, params: &str) -> Result<Json, String> {
    if !ALLOWED_RPC_ACTIONS.contains(&action) {
        return Err(format!("只读守卫：不允许的 Host 动作 {action}"));
    }
    let body = format!(
        "{{\"action\":\"{}\",\"params\":{},\"client\":{{\"kind\":\"shell\"}}}}",
        action, params
    );
    let (status, text) = http_request(host, port, "/rpc", Some(token), Some(&body))?;
    if status != 200 {
        return Err(format!("{action} HTTP {status}"));
    }
    let value = parse_json(&text).map_err(|error| format!("{action} JSON 无效: {error}"))?;
    if value.get("ok").and_then(Json::as_bool) != Some(true) {
        return Err(format!("{action} 失败: {}", text.chars().take(200).collect::<String>()));
    }
    Ok(value.get("value").cloned().unwrap_or(Json::Null))
}

fn http_request(host: &str, port: u16, path: &str, token: Option<&str>, body: Option<&str>) -> Result<(u16, String), String> {
    let mut stream = TcpStream::connect((host, port)).map_err(|error| format!("连接 Host 失败: {error}"))?;
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .map_err(|error| error.to_string())?;
    let body = body.unwrap_or("");
    let mut request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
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
    let request = format!(
        "GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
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
            0x1 | 0x2 => return Ok(Some(String::from_utf8_lossy(&payload).to_string())),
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

fn strip_ansi(text: &str) -> String {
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
enum Json {
    Null,
    Bool(bool),
    Number(f64),
    String(String),
    Array(Vec<Json>),
    Object(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Object(entries) => entries.iter().find(|(name, _)| name == key).map(|(_, value)| value),
            _ => None,
        }
    }
    fn as_str(&self) -> Option<&str> {
        match self {
            Json::String(value) => Some(value),
            _ => None,
        }
    }
    fn as_f64(&self) -> Option<f64> {
        match self {
            Json::Number(value) => Some(*value),
            _ => None,
        }
    }
    fn as_bool(&self) -> Option<bool> {
        match self {
            Json::Bool(value) => Some(*value),
            _ => None,
        }
    }
    fn as_array(&self) -> Option<&[Json]> {
        match self {
            Json::Array(values) => Some(values),
            _ => None,
        }
    }
}

fn parse_json(text: &str) -> Result<Json, String> {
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
                            let mut code = 0u32;
                            for _ in 0..4 {
                                let digit = self.peek().and_then(|b| (b as char).to_digit(16)).ok_or("JSON \\u 无效")?;
                                self.at += 1;
                                code = code * 16 + digit;
                            }
                            if let Some(ch) = char::from_u32(code) {
                                let mut buf = [0u8; 4];
                                out.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                            }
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

    /// 评审口径的动作白名单：只有两条只读查询。改动这里 = 改只读边界，必须重新评审。
    const EXPECTED_RPC_ACTIONS: &[&str] = &["host.status", "sessions.list"];

    /// 写动作/写端点禁用词：在生产代码任何位置出现都算越界（注释里也别写全名）。
    const FORBIDDEN_TOKENS: &[&str] = &[
        "serial.open",
        "serial.write",
        "serial.close",
        "serial.reset",
        "serial.setsignals",
        "sessions.open",
        "sessions.close",
        "sessions.activate",
        "host.shutdown",
        "host.restart",
        "ssh.open",
        "ssh.write",
        "ssh.close",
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
        let bytes = source.as_bytes();
        let mut actions = Vec::new();
        let mut from = 0usize;
        while let Some(found) = find_from(bytes, b"rpc(", from) {
            from = found + 4;
            // 注释里的 `rpc()` 不是调用（文档会提到它）。
            let line_start = source[..found].rfind('\n').map_or(0, |at| at + 1);
            if source[line_start..found].contains("//") {
                continue;
            }
            let before = source[..found].trim_end();
            if before.ends_with("fn") {
                continue; // 函数定义，不是调用
            }
            if before.chars().last().is_some_and(|ch| ch.is_alphanumeric() || ch == '_') {
                continue; // 更长标识符（如 myrpc()）
            }
            let Some(close) = matching_paren(bytes, found + 3) else { continue };
            let args = split_top_level(&source[found + 4..close]);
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
    fn whitelist_is_exactly_two_readonly_actions() {
        assert_eq!(ALLOWED_RPC_ACTIONS, EXPECTED_RPC_ACTIONS, "只读白名单被改动：新增动作必须重新评审");
    }

    #[test]
    fn rpc_call_sites_stay_readonly() {
        let mut actions = rpc_call_actions(production_source());
        actions.sort();
        actions.dedup();
        let expected: Vec<String> = EXPECTED_RPC_ACTIONS.iter().map(|action| action.to_string()).collect();
        assert_eq!(actions, expected, "host_source.rs 的 rpc 调用出现白名单之外/无法静态判定的动作");
    }

    #[test]
    fn production_source_has_no_write_tokens() {
        let source = production_source().to_ascii_lowercase();
        for token in FORBIDDEN_TOKENS {
            assert!(!source.contains(*token), "只读守卫：生产代码出现写动作 {token}");
        }
    }

    #[test]
    fn rpc_rejects_write_action_before_network() {
        // 端口取一个刚释放的本地端口：守卫若失效，错误会是“连接 Host 失败”，断言随即变红。
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind ephemeral port");
        let port = listener.local_addr().expect("local addr").port();
        drop(listener);
        let error = super::rpc("127.0.0.1", port, "token", "serial.write", "{}").unwrap_err();
        assert!(error.contains("只读守卫"), "写动作必须在发起连接前被拒绝，实际：{error}");
    }
}
