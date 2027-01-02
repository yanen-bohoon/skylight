//! B1：生产 Host 生命周期（discovery / 锁 / hello / 健康检查 / 拉起 / 附着 / 关闭）。
//!
//! 对齐 `app/lock.mjs` 的 L1–L5：先问命名管道 hello；没有回应再读 `host.lock.json` 判主人生死；
//! 确认死者才删锁并 spawn；spawn 后以 hello + `/health` + 发现文件三证判就绪。
//! 与旧壳的差别只在“怎么启动进程”：本模块通过 `host_runtime` 单点适配层拿 `{program,args,cwd}`，
//! 打包选型（node.exe / Node SEA / Electron 承载）以后只改适配层。
//!
//! 边界：不接设备、不改 Host 协议；`--instance` 只在测试隔离时追加，正常启动没有。
//! 数据面仍是 `host_source` 的只读 RPC/事件流（B1 骨架）；写能力在后续批次逐项接入。

use crate::host_runtime;
use crate::host_source::{self, Json};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

/// 与 `host/protocol.js` 的 `PROTOCOL_VERSION` 对齐；不一致宁可拒绝，不做跨协议猜测。
pub(crate) const PROTOCOL_VERSION: u64 = 3;
pub(crate) const DEV_SESSION_MODEL_VERSION: u64 = 1;
pub(crate) const DEV_SESSION_MODEL_FIELD: &str = "devSessionModelVersion";
const HOST_START_MS: u64 = 60_000;
const READY_POLL_MS: u64 = 100;
const HELLO_TIMEOUT_MS: u64 = 1_500;
const HELLO_RETRY_GAP_MS: u64 = 150;
const DISCOVERY_REREAD_MS: u64 = 1_000;
const STARTING_POLL_LIMIT: u32 = 50;
const HEALTH_TIMEOUT_MS: u64 = 1_500;
const STDERR_TAIL_CHARS: usize = 4_096;
const SILENT_HELLO_LIMIT: u32 = 5;

/// 已解析并校验过的发现文件内容（只保留数据面需要的地址/token，以及生命周期用的 pid/路径）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedDiscovery {
    pub url: String,
    pub token: String,
    pub pid: u32,
    pub file: PathBuf,
}

/// 一次成功启动/附着的 Host。`owned=true` 表示本进程拉起、退出时负责关闭；
/// 附着到别的实例（旧壳/CLI 已拉起）时 `owned=false`，关闭窗口不杀别人的 Host。
pub(crate) struct HostSession {
    pub discovery: ResolvedDiscovery,
    pub owned: bool,
    /// 子进程句柄仅用于持有/等待；窗口关闭路径绝不杀它（Host 自行判空闲退出）。
    _child: Option<Child>,
}

/// 跨 UI/生命周期线程的句柄：安装会话、关闭时优雅停机。`closing` 处理“启动还没完成就关窗”的竞态。
pub(crate) struct HostControl {
    state: Mutex<ControlState>,
}

struct ControlState {
    session: Option<HostSession>,
    closing: bool,
}

impl HostControl {
    pub(crate) fn new() -> Self {
        Self {
            state: Mutex::new(ControlState {
                session: None,
                closing: false,
            }),
        }
    }

    /// 安装成功启动的会话。返回 `false` 表示窗口已经在关闭：调用方不要再起数据面线程；
    /// 只丢掉句柄，绝不发停机 RPC、绝不杀子进程（Host 自行判空闲退出）。
    pub(crate) fn install(&self, session: HostSession) -> bool {
        let mut state = match self.state.lock() {
            Ok(state) => state,
            Err(poisoned) => poisoned.into_inner(),
        };
        if state.closing {
            drop(state);
            drop(session);
            return false;
        }
        state.session = Some(session);
        true
    }

    /// 关窗（×/Alt+F4/系统关窗/析构）：只断开本窗口的 Host 连接，不发停机 RPC、不杀子进程。
    pub(crate) fn disconnect(&self) {
        let session = {
            let mut state = match self.state.lock() {
                Ok(state) => state,
                Err(poisoned) => poisoned.into_inner(),
            };
            state.closing = true;
            state.session.take()
        };
        drop(session);
    }
}

struct HostPaths {
    directory: PathBuf,
    pipe: String,
    lock_file: PathBuf,
    instance: String,
}

/// 生产入口：解析路径、尝试附着；没有存活 Host 才拉起。返回错误字符串（含
/// `host/already-running`、`host/protocol-mismatch`、`host/permission-denied` 等契约前缀）给 UI 如实显示。
pub(crate) fn ensure_host() -> Result<HostSession, String> {
    let paths = resolve_paths()?;
    ensure_host_with_runtime(&paths, None, &[])
}

fn ensure_host_with_runtime(
    paths: &HostPaths,
    runtime_override: Option<host_runtime::HostRuntime>,
    extra_env: &[(&str, Option<&str>)],
) -> Result<HostSession, String> {
    match probe_existing(paths) {
        Probe::Attached(session) => Ok(session),
        Probe::Rejected(reason) => Err(reason),
        Probe::Alive(reason) => Err(format!("host/already-running: {reason}")),
        Probe::NoHost(lock) => spawn_host_with_env(paths, lock, runtime_override, extra_env),
    }
}

/// 诊断入口用：只报告管道/锁/发现目录的技术状态，不输出 token 或发现文件内容。
pub(crate) fn diagnostics_lines() -> Vec<String> {
    let mut lines = Vec::new();
    match resolve_paths() {
        Ok(paths) => {
            lines.push(format!("管道: {}", paths.pipe));
            lines.push(format!(
                "锁文件: {}（{}）",
                paths.lock_file.display(),
                if paths.lock_file.exists() { "存在" } else { "不存在" }
            ));
            let discoveries = fs::read_dir(&paths.directory)
                .map(|entries| {
                    entries
                        .filter_map(|entry| entry.ok())
                        .filter(|entry| {
                            let name = entry.file_name().to_string_lossy().into_owned();
                            name.starts_with("host-") && name.ends_with(".json")
                        })
                        .count()
                })
                .unwrap_or(0);
            lines.push(format!(
                "发现目录: {}（{discoveries} 个 host-*.json）",
                paths.directory.display()
            ));
            lines.push(format!(
                "实例: {}",
                if paths.instance.is_empty() {
                    "(默认)"
                } else {
                    paths.instance.as_str()
                }
            ));
        }
        Err(error) => lines.push(format!("生命周期路径解析失败: {error}")),
    }
    lines
}

// ────────────────────────────── 路径与管道 ──────────────────────────────

fn resolve_paths() -> Result<HostPaths, String> {
    if let Some((directory, instance, pipe)) = crate::private_shell::discovery() {
        let directory = PathBuf::from(directory);
        if !directory.is_absolute() || !is_valid_skylight_pipe(&pipe, &instance) {
            return Err("invalid Host discovery path".into());
        }
        return Ok(HostPaths { pipe, lock_file: directory.join("host.lock.json"), directory, instance });
    }
    let home = user_home()?;
    let instance = instance_from_env()?;
    let directory = host_directory(&home);
    Ok(HostPaths {
        pipe: pipe_path_for(&home.to_string_lossy(), &instance),
        lock_file: directory.join("host.lock.json"),
        directory,
        instance,
    })
}

/// Node `os.homedir()` 的 Windows 口径：`USERPROFILE`，缺失时 `HOMEDRIVE`+`HOMEPATH`。
fn user_home() -> Result<PathBuf, String> {
    #[cfg(windows)]
    {
        if let Ok(value) = std::env::var("USERPROFILE") {
            if !value.trim().is_empty() {
                return Ok(PathBuf::from(value));
            }
        }
        let drive = std::env::var("HOMEDRIVE").unwrap_or_default();
        let tail = std::env::var("HOMEPATH").unwrap_or_default();
        if !drive.trim().is_empty() && !tail.trim().is_empty() {
            return Ok(PathBuf::from(format!("{drive}{tail}")));
        }
        Err("找不到用户主目录（USERPROFILE/HOMEDRIVE+HOMEPATH 均为空）".to_string())
    }
    #[cfg(not(windows))]
    {
        std::env::var("HOME")
            .ok()
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .ok_or_else(|| "找不到用户主目录（HOME 为空）".to_string())
    }
}

/// `resolveHostDirectory`：显式 `SKYLIGHT_HOME`/旧名优先；否则平台状态目录 + `skylight`。
fn host_directory(home: &Path) -> PathBuf {
    let configured = std::env::var("SKYLIGHT_HOME")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| {
            std::env::var("IO_WORKBENCH_HOME")
                .ok()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
        });
    if let Some(base) = configured {
        return PathBuf::from(base).join("skylight");
    }
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join("AppData").join("Local"));
        return base.join("skylight");
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var("XDG_STATE_HOME")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local").join("state"));
        base.join("skylight")
    }
}

/// 测试并行隔离：`SKYLIGHT_INSTANCE`（与 Host 的 `--instance` 同一个名字）。正常启动为空。
fn instance_from_env() -> Result<String, String> {
    let value = std::env::var("SKYLIGHT_INSTANCE").unwrap_or_default();
    let value = value.trim().to_string();
    if value.is_empty() {
        return Ok(String::new());
    }
    if !valid_instance_name(&value) {
        return Err(format!(
            "SKYLIGHT_INSTANCE '{value}' 不是合法实例名（1..64 的 [A-Za-z0-9._-]，且不能是 . / ..）"
        ));
    }
    Ok(value)
}

fn valid_instance_name(instance: &str) -> bool {
    (1..=64).contains(&instance.len())
        && instance != "."
        && instance != ".."
        && instance
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

/// 与 `app/announce.mjs` 的 `canonicalizeHome` 同口径：Windows 下同目录的大小写、
/// 正反斜杠与尾斜杠差异归一到磁盘规范路径，避免桌面与 MCP 派生不同管道名；
/// 非 Windows 或合成测试路径保持原样。
fn canonicalize_home(home: &str) -> String {
    let trimmed = home.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    #[cfg(windows)]
    {
        let bytes = trimmed.as_bytes();
        let is_win_drive = bytes.len() >= 2
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':';
        let is_unc = trimmed.starts_with(r"\\");
        if !is_win_drive && !is_unc {
            return trimmed.to_string();
        }
        if let Ok(real) = fs::canonicalize(trimmed) {
            let text = real.to_string_lossy();
            if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
                return format!(r"\\{rest}");
            }
            return text.strip_prefix(r"\\?\").unwrap_or(&text).to_string();
        }
        let mut normalized = trimmed.replace('/', "\\");
        while normalized.ends_with('\\') && normalized.len() > 3 {
            normalized.pop();
        }
        if normalized.len() == 2 && normalized.as_bytes()[1] == b':' {
            normalized.push('\\');
        }
        return normalized;
    }
    #[cfg(not(windows))]
    {
        trimmed.to_string()
    }
}

fn pipe_path_for(home: &str, instance: &str) -> String {
    let canonical = canonicalize_home(home);
    let digest = sha256_hex(canonical.as_bytes());
    let id = &digest[..12];
    let suffix = if instance.is_empty() { String::new() } else { format!(".{instance}") };
    #[cfg(windows)]
    {
        format!(r"\\.\pipe\skylight.{id}{suffix}")
    }
    #[cfg(not(windows))]
    {
        std::env::temp_dir()
            .join(format!("skylight.{id}{suffix}.sock"))
            .to_string_lossy()
            .into_owned()
    }
}

/// 校验 `host.lock.json` 里记录的管道是否属于本实例域的合法 Skylight 管道名：
/// 绝不连任意外部管道，也不允许生产默认实例与隔离 `--instance` 跨界附着。
fn is_valid_skylight_pipe(pipe: &str, instance: &str) -> bool {
    #[cfg(windows)]
    {
        let Some(rest) = pipe.strip_prefix(r"\\.\pipe\skylight.") else {
            return false;
        };
        if rest.len() < 12 {
            return false;
        }
        let (hash, tail) = rest.split_at(12);
        if !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return false;
        }
        if instance.is_empty() {
            tail.is_empty()
        } else {
            tail == format!(".{instance}")
        }
    }
    #[cfg(not(windows))]
    {
        let path = Path::new(pipe);
        if path.parent() != Some(std::env::temp_dir().as_path()) {
            return false;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            return false;
        };
        let Some(rest) = name.strip_prefix("skylight.").and_then(|s| s.strip_suffix(".sock")) else {
            return false;
        };
        if rest.len() < 12 {
            return false;
        }
        let (hash, tail) = rest.split_at(12);
        if !hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
            return false;
        }
        if instance.is_empty() {
            tail.is_empty()
        } else {
            tail == format!(".{instance}")
        }
    }
}

// ────────────────────────────── 附着判定（L1/L2） ──────────────────────────────

enum Probe {
    Attached(HostSession),
    Alive(String),
    Rejected(String),
    NoHost(Option<LockFile>),
}

enum HelloOutcome {
    Reply(Json),
    NotFound,
    PermissionDenied(String),
    NoAnswer(String),
}

fn check_hello_versions(answer: &Json, pipe: &str) -> Result<(), String> {
    match hello_protocol(answer) {
        Some(version) if version == PROTOCOL_VERSION => {}
        Some(version) => {
            return Err(format!(
                "host/protocol-mismatch: 主机 protocol={version}，启动器要 {PROTOCOL_VERSION}（pipe={pipe}）"
            ));
        }
        None => {
            return Err(format!(
                "host/protocol-mismatch: hello 缺少 protocol（pipe={pipe}）"
            ));
        }
    }
    match hello_model_version(answer) {
        Some(version) if version == DEV_SESSION_MODEL_VERSION => Ok(()),
        Some(version) => Err(format!(
            "host/protocol-mismatch: 主机 devSessionModelVersion={version}，启动器要 {DEV_SESSION_MODEL_VERSION}（pipe={pipe}）"
        )),
        None => Err(format!(
            "host/protocol-mismatch: hello 缺少 devSessionModelVersion（pipe={pipe}）"
        )),
    }
}

fn is_valid_hello_envelope(answer: &Json) -> bool {
    answer.get("v").and_then(Json::as_f64) == Some(1.0)
        && answer.get("op").and_then(Json::as_str) == Some("hello")
        && answer.get("ok").and_then(Json::as_bool) == Some(true)
}

fn evaluate_hello_answer(
    initial: Json,
    target_pipe: &str,
    paths: &HostPaths,
    expected_pid: Option<u32>,
) -> Probe {
    let mut answer = initial;
    if !is_valid_hello_envelope(&answer) {
        return Probe::Alive(format!("hello 形状无效（pipe={target_pipe}）"));
    }
    if let Err(reason) = check_hello_versions(&answer, target_pipe) {
        return Probe::Rejected(reason);
    }
    // Host 刚绑上管道、尚在写发现文件或切换到 running 时短暂等待，不立即误判为形状无效。
    if answer.get("state").and_then(Json::as_str) == Some("starting") {
        for _ in 0..STARTING_POLL_LIMIT {
            thread::sleep(Duration::from_millis(READY_POLL_MS));
            match hello_detailed(target_pipe, HELLO_TIMEOUT_MS) {
                HelloOutcome::Reply(next) => {
                    answer = next;
                    if !is_valid_hello_envelope(&answer) {
                        return Probe::Alive(format!("hello 形状无效（pipe={target_pipe}）"));
                    }
                    if let Err(reason) = check_hello_versions(&answer, target_pipe) {
                        return Probe::Rejected(reason);
                    }
                    if answer.get("state").and_then(Json::as_str) != Some("starting") {
                        break;
                    }
                }
                HelloOutcome::PermissionDenied(err) => {
                    return Probe::Rejected(format!(
                        "host/permission-denied: 无法访问 Host 管道 {target_pipe}（{err}）；请确认桌面与 MCP 使用同一用户与权限级别"
                    ));
                }
                HelloOutcome::NotFound | HelloOutcome::NoAnswer(_) => break,
            }
        }
    }
    if answer.get("state").and_then(Json::as_str) == Some("starting") {
        return Probe::Alive(format!("Host 仍在启动中（state=starting，pipe={target_pipe}）"));
    }
    let Some(pid) = hello_pid(&answer) else {
        return Probe::Alive(format!("hello 形状无效（pipe={target_pipe}）"));
    };
    if let Some(expected) = expected_pid {
        if pid != expected {
            return Probe::Alive(format!(
                "lock-pid-mismatch: host.lock.json pid={expected}，管道 hello pid={pid}（pipe={target_pipe}）"
            ));
        }
    }
    match ready_from_hello(&answer, paths, pid) {
        Ok(discovery) => Probe::Attached(HostSession { discovery, owned: false, _child: None }),
        Err(error)
            if error.starts_with("host/protocol-mismatch:")
                || error.starts_with("host/permission-denied:") =>
        {
            Probe::Rejected(error)
        }
        Err(error) => Probe::Alive(error),
    }
}

fn probe_existing(paths: &HostPaths) -> Probe {
    for attempt in 0..=1u32 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(HELLO_RETRY_GAP_MS));
        }
        match hello_detailed(&paths.pipe, HELLO_TIMEOUT_MS) {
            HelloOutcome::Reply(answer) => {
                return evaluate_hello_answer(answer, &paths.pipe, paths, None);
            }
            HelloOutcome::PermissionDenied(err) => {
                return Probe::Rejected(format!(
                    "host/permission-denied: 无法访问 Host 管道 {}（{}）；请确认桌面与 MCP 使用同一用户与权限级别",
                    paths.pipe, err
                ));
            }
            HelloOutcome::NotFound | HelloOutcome::NoAnswer(_) => continue,
        }
    }
    match read_lock(&paths.lock_file) {
        Err(error) => Probe::Alive(format!(
            "lock-file-unreadable: {}（{}）",
            paths.lock_file.display(),
            error
        )),
        Ok(None) => Probe::NoHost(None),
        Ok(Some(lock)) => {
            // 同一锁目录里记录了另一条同域 Skylight 管道（例如 MCP 与桌面共享 LOCALAPPDATA
            // 但 USERPROFILE 不同）：先通过该管道做完整 hello + pid + 协议 + /health 核验。
            if let Some(lock_pipe) = lock.pipe.as_deref() {
                if lock_pipe != paths.pipe && is_valid_skylight_pipe(lock_pipe, &paths.instance) {
                    match hello_detailed(lock_pipe, HELLO_TIMEOUT_MS) {
                        HelloOutcome::Reply(answer) => {
                            return evaluate_hello_answer(answer, lock_pipe, paths, Some(lock.pid));
                        }
                        HelloOutcome::PermissionDenied(err) => {
                            return Probe::Rejected(format!(
                                "host/permission-denied: 无法访问锁记录的 Host 管道 {}（{}）；请确认桌面与 MCP 使用同一用户与权限级别",
                                lock_pipe, err
                            ));
                        }
                        HelloOutcome::NotFound | HelloOutcome::NoAnswer(_) => {}
                    }
                }
            }
            if owner_is_dead(&lock) {
                Probe::NoHost(Some(lock))
            } else {
                Probe::Alive(format!(
                    "owner-alive (pid={}, expected_pipe={}, lock_pipe={}, lock_file={})",
                    lock.pid,
                    paths.pipe,
                    lock.pipe.as_deref().unwrap_or("none"),
                    paths.lock_file.display()
                ))
            }
        }
    }
}

fn ready_from_hello(answer: &Json, paths: &HostPaths, pid: u32) -> Result<ResolvedDiscovery, String> {
    let discovery = discovery_from_hello(answer, paths, pid)?;
    let health = health_pid(&discovery)?;
    if health != pid {
        return Err(format!(
            "health-pid-mismatch: /health 报 pid={health}，hello 报 pid={pid}"
        ));
    }
    Ok(discovery)
}

fn discovery_from_hello(answer: &Json, paths: &HostPaths, pid: u32) -> Result<ResolvedDiscovery, String> {
    let explicit = answer
        .get("discoveryFile")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    for attempt in 0..=1u32 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(DISCOVERY_REREAD_MS));
        }
        let candidate = explicit
            .clone()
            .or_else(|| find_discovery_for_pid(&paths.directory, pid));
        let Some(file) = candidate else {
            if attempt == 0 {
                continue;
            }
            return Err(format!("Host（pid={pid}）没有写出发现文件"));
        };
        match read_discovery(&file, Some(pid)) {
            Ok(discovery) => return Ok(discovery),
            Err(error) if error.starts_with("host/permission-denied:") || error.starts_with("host/protocol-mismatch:") => {
                return Err(error);
            }
            Err(error) => {
                if attempt == 0 && !file.exists() {
                    continue;
                }
                return Err(error);
            }
        }
    }
    Err(format!("Host（pid={pid}）没有写出发现文件"))
}

fn find_discovery_for_pid(directory: &Path, pid: u32) -> Option<PathBuf> {
    let prefix = format!("host-{pid}-");
    let entries = fs::read_dir(directory).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with(&prefix) && name.ends_with(".json") {
            let path = entry.path();
            if read_discovery(&path, Some(pid)).is_ok() {
                return Some(path);
            }
        }
    }
    None
}

fn read_discovery(path: &Path, expected_pid: Option<u32>) -> Result<ResolvedDiscovery, String> {
    let text = fs::read_to_string(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::PermissionDenied {
            format!("host/permission-denied: 无权读取发现文件 {}（{error}）", path.display())
        } else {
            format!("读发现文件 {} 失败：{error}", path.display())
        }
    })?;
    let value = host_source::parse_json(&text)
        .map_err(|error| format!("发现文件 JSON 无效（{}）：{error}", path.display()))?;
    if value.get("v").and_then(Json::as_f64) != Some(1.0) {
        return Err(format!("发现文件 {} 不是 v1", path.display()));
    }
    if value.get("protocol").and_then(Json::as_f64) != Some(PROTOCOL_VERSION as f64) {
        return Err(format!(
            "host/protocol-mismatch: 发现文件 {} 的 protocol 不匹配（要 {PROTOCOL_VERSION}）",
            path.display()
        ));
    }
    if value.get(DEV_SESSION_MODEL_FIELD).and_then(Json::as_f64) != Some(DEV_SESSION_MODEL_VERSION as f64) {
        return Err(format!(
            "host/protocol-mismatch: 发现文件 {} 的 devSessionModelVersion 不匹配（要 {DEV_SESSION_MODEL_VERSION}）",
            path.display()
        ));
    }
    let url = value
        .get("url")
        .and_then(Json::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("发现文件 {} 缺少 url", path.display()))?;
    host_source::split_url(url)?;
    let token = value
        .get("token")
        .and_then(Json::as_str)
        .filter(|value| valid_root_token(value))
        .ok_or_else(|| format!("发现文件 {} 的 token 形状无效（应为 43 字符 base64url）", path.display()))?;
    let pid = positive_integer(value.get("pid"))
        .ok_or_else(|| format!("发现文件 {} 缺少合法 pid", path.display()))?;
    if let Some(expected) = expected_pid {
        if pid != expected {
            return Err(format!(
                "发现文件 {} 的 pid={pid} 与 hello/锁的 pid={expected} 不一致",
                path.display()
            ));
        }
    }
    Ok(ResolvedDiscovery {
        url: url.to_string(),
        token: token.to_string(),
        pid,
        file: path.to_path_buf(),
    })
}

fn valid_root_token(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
}

fn positive_integer(value: Option<&Json>) -> Option<u32> {
    let number = value?.as_f64()?;
    if number <= 0.0 || number.fract() != 0.0 || number > u32::MAX as f64 {
        return None;
    }
    Some(number as u32)
}

// ────────────────────────────── 锁（L2） ──────────────────────────────

#[derive(Clone, Debug)]
struct LockFile {
    pid: u32,
    pipe: Option<String>,
    discovery_file: Option<PathBuf>,
}

fn read_lock(path: &Path) -> Result<Option<LockFile>, String> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.to_string()),
    };
    parse_lock(&text)
}

fn parse_lock(text: &str) -> Result<Option<LockFile>, String> {
    let value = host_source::parse_json(text).map_err(|error| format!("JSON 无效：{error}"))?;
    if value.get("v").and_then(Json::as_f64) != Some(1.0) {
        return Err("不是 v1 host.lock.json".to_string());
    }
    let pid = positive_integer(value.get("pid")).ok_or_else(|| "缺少合法 pid".to_string())?;
    let pipe = value
        .get("pipe")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string);
    let discovery_file = value
        .get("discoveryFile")
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    Ok(Some(LockFile { pid, pipe, discovery_file }))
}

fn owner_is_dead(lock: &LockFile) -> bool {
    if let Some(file) = &lock.discovery_file {
        if let Ok(discovery) = read_discovery(file, None) {
            if let Ok(health) = health_pid(&discovery) {
                if health != lock.pid {
                    return true;
                }
            }
        }
    }
    !pid_alive(lock.pid)
}

// ────────────────────────────── 拉起（L3/L4/L5） ──────────────────────────────

fn spawn_host_with_env(
    paths: &HostPaths,
    takeover: Option<LockFile>,
    runtime_override: Option<host_runtime::HostRuntime>,
    extra_env: &[(&str, Option<&str>)],
) -> Result<HostSession, String> {
    if takeover.is_some() {
        // 只在 L2 三证齐全（无 hello、主人已死、线索可解析）后才走到这里。
        if let Err(error) = fs::remove_file(&paths.lock_file) {
            if error.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("接管时删除 host.lock.json 失败：{error}"));
            }
        }
    }
    let base_runtime = match runtime_override {
        Some(runtime) => runtime,
        None => host_runtime::resolve()?,
    };
    let runtime = host_runtime::with_instance(base_runtime, &paths.instance);
    let mut command = Command::new(&runtime.program);
    command
        .args(&runtime.args)
        .current_dir(&runtime.cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    for (key, value) in extra_env {
        match value {
            Some(val) => {
                command.env(key, val);
            }
            None => {
                command.env_remove(key);
            }
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = command
        .spawn()
        .map_err(|error| format!("启动 Host 进程失败（{}）：{error}", runtime.program.display()))?;
    let tail = Arc::new(Mutex::new(String::new()));
    if let Some(stderr) = child.stderr.take() {
        spawn_stderr_reader(stderr, Arc::clone(&tail));
    }

    let deadline = Instant::now() + Duration::from_millis(HOST_START_MS);
    let mut last_error = "Host 尚未就绪".to_string();
    let mut silent_hellos = 0u32;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // 并发启动竞态：另一个启动器先赢，我们的 Host 以 already-running 退出。
                match probe_existing(paths) {
                    Probe::Attached(session) => return Ok(session),
                    Probe::Rejected(reason) => return Err(reason),
                    _ => {}
                }
                let detail = stderr_tail(&tail);
                return Err(format!(
                    "Host 进程提前退出（{status}）{}",
                    if detail.is_empty() { String::new() } else { format!("：{detail}") }
                ));
            }
            Ok(None) => {}
            Err(error) => return Err(format!("等待 Host 进程失败：{error}")),
        }

        if pipe_exists(&paths.pipe) {
            match hello_detailed(&paths.pipe, HELLO_TIMEOUT_MS) {
                HelloOutcome::Reply(answer) => {
                    silent_hellos = 0;
                    if let Some(pid) = hello_pid(&answer) {
                        if hello_protocol(&answer) == Some(PROTOCOL_VERSION)
                            && hello_model_version(&answer) == Some(DEV_SESSION_MODEL_VERSION)
                        {
                            match ready_from_hello(&answer, paths, pid) {
                                Ok(discovery) => {
                                    return Ok(HostSession {
                                        discovery,
                                        owned: true,
                                        _child: Some(child),
                                    });
                                }
                                Err(error) => last_error = error,
                            }
                        } else {
                            let reason = check_hello_versions(&answer, &paths.pipe)
                                .err()
                                .unwrap_or_else(|| "host/protocol-mismatch: hello protocol/devSessionModelVersion 不匹配".to_string());
                            let _ = child.kill();
                            let _ = child.wait();
                            return Err(reason);
                        }
                    } else if let Err(reason) = check_hello_versions(&answer, &paths.pipe) {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(reason);
                    }
                }
                HelloOutcome::PermissionDenied(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "host/permission-denied: 无法访问 Host 管道 {}（{}）",
                        paths.pipe, err
                    ));
                }
                HelloOutcome::NotFound => {
                    silent_hellos += 1;
                    if silent_hellos >= SILENT_HELLO_LIMIT {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!(
                            "Host 管道存在但 {SILENT_HELLO_LIMIT} 次 hello 无回应"
                        ));
                    }
                }
                HelloOutcome::NoAnswer(reason) => {
                    last_error = reason;
                    silent_hellos += 1;
                    if silent_hellos >= SILENT_HELLO_LIMIT {
                        let _ = child.kill();
                        let _ = child.wait();
                        return Err(format!(
                            "Host 管道存在但 {SILENT_HELLO_LIMIT} 次 hello 无回应（{last_error}）"
                        ));
                    }
                }
            }
        }

        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!(
                "Host 在 {}s 内未就绪：{last_error}",
                HOST_START_MS / 1_000
            ));
        }
        thread::sleep(Duration::from_millis(READY_POLL_MS));
    }
}

fn spawn_stderr_reader(mut stderr: impl Read + Send + 'static, tail: Arc<Mutex<String>>) {
    thread::spawn(move || {
        let mut buffer = [0u8; 1_024];
        loop {
            match stderr.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let chunk = String::from_utf8_lossy(&buffer[..count]);
                    if let Ok(mut tail) = tail.lock() {
                        tail.push_str(&chunk);
                        if tail.len() > STDERR_TAIL_CHARS {
                            let mut cut = tail.len() - STDERR_TAIL_CHARS;
                            while !tail.is_char_boundary(cut) {
                                cut += 1;
                            }
                            tail.drain(..cut);
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });
}

fn stderr_tail(tail: &Arc<Mutex<String>>) -> String {
    match tail.lock() {
        Ok(tail) => tail.trim().to_string(),
        Err(poisoned) => poisoned.into_inner().trim().to_string(),
    }
}

// ────────────────────────────── 健康检查与关闭 ──────────────────────────────

fn health_pid(discovery: &ResolvedDiscovery) -> Result<u32, String> {
    let (host, port) = host_source::split_url(&discovery.url)?;
    let (status, text) = host_source::http_request_with(
        &host,
        port,
        "GET",
        "/health",
        None,
        None,
        Duration::from_millis(HEALTH_TIMEOUT_MS),
    )?;
    if status != 200 {
        return Err(format!("/health HTTP {status}"));
    }
    let value = host_source::parse_json(&text).map_err(|error| format!("/health JSON 无效：{error}"))?;
    if value.get("ok").and_then(Json::as_bool) != Some(true) {
        return Err("/health 未返回 ok=true".to_string());
    }
    positive_integer(value.get("pid")).ok_or_else(|| "/health 缺少合法 pid".to_string())
}


// ────────────────────────────── 平台原语 ──────────────────────────────

fn hello_detailed(pipe: &str, timeout_ms: u64) -> HelloOutcome {
    let pipe = pipe.to_string();
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let _ = tx.send(hello_blocking_detailed(&pipe, timeout_ms));
    });
    match rx.recv_timeout(Duration::from_millis(timeout_ms)) {
        Ok(outcome) => outcome,
        Err(_) => HelloOutcome::NoAnswer("hello 超时".to_string()),
    }
}

#[cfg(windows)]
fn hello_blocking_detailed(pipe: &str, timeout_ms: u64) -> HelloOutcome {
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    let mut file = loop {
        match fs::OpenOptions::new().read(true).write(true).open(pipe) {
            Ok(file) => break file,
            Err(error) => {
                let raw = error.raw_os_error();
                if raw == Some(win::ERROR_ACCESS_DENIED as i32)
                    || error.kind() == std::io::ErrorKind::PermissionDenied
                {
                    return HelloOutcome::PermissionDenied(error.to_string());
                }
                if raw == Some(win::ERROR_FILE_NOT_FOUND as i32)
                    || error.kind() == std::io::ErrorKind::NotFound
                {
                    return HelloOutcome::NotFound;
                }
                if raw == Some(win::ERROR_PIPE_BUSY as i32) {
                    let now = Instant::now();
                    if now >= deadline {
                        return HelloOutcome::NoAnswer("管道持续繁忙".to_string());
                    }
                    let wait_ms = deadline
                        .saturating_duration_since(now)
                        .as_millis()
                        .min(250) as u32;
                    let wide: Vec<u16> = pipe.encode_utf16().chain(std::iter::once(0)).collect();
                    // SAFETY: NUL 结尾宽字符串在调用期间有效。
                    unsafe {
                        let _ = win::WaitNamedPipeW(wide.as_ptr(), wait_ms.max(1));
                    }
                    continue;
                }
                return HelloOutcome::NoAnswer(error.to_string());
            }
        }
    };
    if let Err(error) = file.write_all(b"{\"v\":1,\"op\":\"hello\"}\n") {
        return HelloOutcome::NoAnswer(error.to_string());
    }
    let mut line = Vec::new();
    let mut byte = [0u8; 1];
    loop {
        match file.read(&mut byte) {
            Ok(0) => return HelloOutcome::NoAnswer("管道提前 EOF".to_string()),
            Ok(_) => {
                if byte[0] == b'\n' {
                    break;
                }
                line.push(byte[0]);
                if line.len() > 64 * 1024 {
                    return HelloOutcome::NoAnswer("hello 响应过长".to_string());
                }
            }
            Err(error) => return HelloOutcome::NoAnswer(error.to_string()),
        }
    }
    match host_source::parse_json(&String::from_utf8_lossy(&line)) {
        Ok(json) => HelloOutcome::Reply(json),
        Err(error) => HelloOutcome::NoAnswer(format!("hello JSON 无效：{error}")),
    }
}

#[cfg(not(windows))]
fn hello_blocking_detailed(pipe: &str, timeout_ms: u64) -> HelloOutcome {
    use std::os::unix::net::UnixStream;
    let mut stream = match UnixStream::connect(pipe) {
        Ok(stream) => stream,
        Err(error) => {
            return match error.kind() {
                std::io::ErrorKind::PermissionDenied => {
                    HelloOutcome::PermissionDenied(error.to_string())
                }
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => {
                    HelloOutcome::NotFound
                }
                _ => HelloOutcome::NoAnswer(error.to_string()),
            };
        }
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    if let Err(error) = stream.write_all(b"{\"v\":1,\"op\":\"hello\"}\n") {
        return HelloOutcome::NoAnswer(error.to_string());
    }
    let mut reader = std::io::BufReader::new(stream);
    let mut line = String::new();
    match std::io::BufRead::read_line(&mut reader, &mut line) {
        Ok(0) => HelloOutcome::NoAnswer("套接字提前 EOF".to_string()),
        Ok(_) => match host_source::parse_json(&line) {
            Ok(json) => HelloOutcome::Reply(json),
            Err(error) => HelloOutcome::NoAnswer(format!("hello JSON 无效：{error}")),
        },
        Err(error) => HelloOutcome::NoAnswer(error.to_string()),
    }
}

fn hello_pid(answer: &Json) -> Option<u32> {
    if answer.get("v").and_then(Json::as_f64) != Some(1.0) {
        return None;
    }
    if answer.get("op").and_then(Json::as_str) != Some("hello") {
        return None;
    }
    if answer.get("ok").and_then(Json::as_bool) != Some(true) {
        return None;
    }
    if answer.get("state").and_then(Json::as_str) != Some("running") {
        return None;
    }
    positive_integer(answer.get("pid"))
}

fn hello_protocol(answer: &Json) -> Option<u64> {
    let value = answer.get("protocol")?.as_f64()?;
    if value < 0.0 || value.fract() != 0.0 {
        return None;
    }
    Some(value as u64)
}

fn hello_model_version(answer: &Json) -> Option<u64> {
    let value = answer.get(DEV_SESSION_MODEL_FIELD)?.as_f64()?;
    if value < 0.0 || value.fract() != 0.0 {
        return None;
    }
    Some(value as u64)
}

#[cfg(windows)]
fn pipe_exists(pipe: &str) -> bool {
    let wide: Vec<u16> = pipe.encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: 指针指向以 NUL 结尾、在调用期间存活的宽字符串；timeout=0 不阻塞。
    unsafe { win::WaitNamedPipeW(wide.as_ptr(), 0) != 0 }
}

#[cfg(not(windows))]
fn pipe_exists(pipe: &str) -> bool {
    Path::new(pipe).exists()
}

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    // SAFETY: 只查询进程状态；句柄在任何成功路径上关闭。
    // `ERROR_ACCESS_DENIED` 与 POSIX `EPERM` 同口径：进程存在但权限更高/不同，必须判活，
    // 绝不可误判已死而删除存活 Host 的 `host.lock.json` 或重复拉起实例。
    unsafe {
        let handle = win::OpenProcess(win::PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return win::GetLastError() == win::ERROR_ACCESS_DENIED;
        }
        let mut code = 0u32;
        let ok = win::GetExitCodeProcess(handle, &mut code);
        let _ = win::CloseHandle(handle);
        ok != 0 && code == win::STILL_ACTIVE
    }
}

#[cfg(not(windows))]
fn pid_alive(pid: u32) -> bool {
    Path::new(&format!("/proc/{pid}")).exists()
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        pub fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        pub fn GetExitCodeProcess(handle: *mut c_void, code: *mut u32) -> i32;
        pub fn CloseHandle(handle: *mut c_void) -> i32;
        pub fn WaitNamedPipeW(name: *const u16, timeout: u32) -> i32;
        pub fn GetLastError() -> u32;
    }
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const STILL_ACTIVE: u32 = 259;
    pub const ERROR_FILE_NOT_FOUND: u32 = 2;
    pub const ERROR_ACCESS_DENIED: u32 = 5;
    pub const ERROR_PIPE_BUSY: u32 = 231;
}

// ────────────────────────────── SHA-256（管道名与 Node 逐字一致） ──────────────────────────────

fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let mut message = data.to_vec();
    let bit_len = (data.len() as u64).wrapping_mul(8);
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in chunk.chunks_exact(4).enumerate() {
            w[index] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    let mut out = String::with_capacity(64);
    for word in state {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b"abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
            "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
        );
    }

    #[cfg(windows)]
    #[test]
    fn pipe_name_matches_node_contract() {
        // 期望值由 Node `createHash('sha256').update(home).digest('hex').slice(0,12)` 实算。
        assert_eq!(
            pipe_path_for(r"C:\Users\Administrator", ""),
            r"\\.\pipe\skylight.73d43c3e9117"
        );
        assert_eq!(
            pipe_path_for(r"C:\Users\Administrator", "b1"),
            r"\\.\pipe\skylight.73d43c3e9117.b1"
        );
        // 大小写、正斜杠、尾斜杠差异必须归一到同一管道名，避免与 MCP 分裂。
        let dir = std::env::temp_dir().join(format!("RunePipeCase-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir");
        let base = dir.to_string_lossy().into_owned();
        let expected = pipe_path_for(&base, "");
        assert_eq!(pipe_path_for(&base.to_lowercase(), ""), expected);
        assert_eq!(pipe_path_for(&format!("{base}\\"), ""), expected);
        assert_eq!(pipe_path_for(&base.replace('\\', "/"), ""), expected);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn skylight_pipe_validator_enforces_instance_boundary() {
        #[cfg(windows)]
        {
            assert!(is_valid_skylight_pipe(r"\\.\pipe\skylight.73d43c3e9117", ""));
            assert!(!is_valid_skylight_pipe(r"\\.\pipe\skylight.73d43c3e9117.iso1", ""));
            assert!(is_valid_skylight_pipe(r"\\.\pipe\skylight.73d43c3e9117.iso1", "iso1"));
            assert!(!is_valid_skylight_pipe(r"\\.\pipe\skylight.73d43c3e9117.iso2", "iso1"));
            assert!(!is_valid_skylight_pipe(r"\\.\pipe\other.73d43c3e9117", ""));
            assert!(!is_valid_skylight_pipe(r"\\.\pipe\skylight.NOTHEX123456", ""));
        }
    }

    /// 零 npm 依赖的隔离测试桩 Host（仅用 Node 内置模块）：在无 node_modules 的 cargo test CI
    /// 中真实监听命名管道与回环 /health，支持先报 state=starting 再切 running、写 lock/discovery 与协议错配。
    fn write_stub_host_script(dir: &Path) -> PathBuf {
        let script = dir.join("stub-host.mjs");
        let source = r#"import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const pipe = process.env.STUB_PIPE;
const dir = process.env.STUB_DIR;
const startingMs = Number(process.env.STUB_STARTING_MS ?? '0');
const protocol = Number(process.env.STUB_PROTOCOL ?? '3');
const modelVersion = Number(process.env.STUB_MODEL ?? '1');
const omitHelloProtocol = process.env.STUB_OMIT_HELLO_PROTOCOL === '1';
const omitHelloModel = process.env.STUB_OMIT_HELLO_MODEL === '1';
const token = randomBytes(32).toString('base64url');
const suffix = token.replace(/[^0-9a-z]/gi, '').slice(0, 8).toLowerCase() || 'anon';
const discoveryFile = path.join(dir, `host-${process.pid}-${suffix}.json`);
const lockFile = path.join(dir, 'host.lock.json');
const startedAt = Date.now();
let state = startingMs > 0 ? 'starting' : 'running';

fs.mkdirSync(dir, { recursive: true });
const httpServer = http.createServer((req, res) => {
  if (req.url === '/health') {
    const body = JSON.stringify({ ok: true, pid: process.pid, state, protocol, devSessionModelVersion: modelVersion });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});

httpServer.listen(0, '127.0.0.1', () => {
  const { port } = httpServer.address();
  const url = `http://127.0.0.1:${port}`;
  const publish = () => {
    fs.writeFileSync(discoveryFile, JSON.stringify({
      v: 1, pid: process.pid, url, token, startedAt, protocol, devSessionModelVersion: modelVersion, lock: lockFile,
    }));
    fs.writeFileSync(lockFile, JSON.stringify({
      v: 1, pid: process.pid, pipe, discoveryFile, startedAt,
    }));
    state = 'running';
  };
  const pipeServer = net.createServer((socket) => {
    socket.on('error', () => {});
    let buf = '';
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\n');
      if (idx < 0) return;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        if (msg?.v === 1 && msg?.op === 'hello') {
          const hello = {
            v: 1, op: 'hello', ok: true, pid: process.pid, state, startedAt, discoveryFile,
          };
          if (!omitHelloProtocol) hello.protocol = protocol;
          if (!omitHelloModel) hello.devSessionModelVersion = modelVersion;
          socket.write(`${JSON.stringify(hello)}\n`);
        }
      } catch {}
    });
  });
  pipeServer.listen(pipe, () => {
    if (startingMs > 0) setTimeout(publish, startingMs);
    else publish();
  });
});
"#;
        fs::write(&script, source).expect("write stub host script");
        script
    }

    fn stub_host_runtime(script: &Path) -> host_runtime::HostRuntime {
        let resolved = host_runtime::resolve().expect("node runtime");
        host_runtime::HostRuntime {
            program: resolved.program,
            args: vec![script.to_string_lossy().into_owned()],
            cwd: script.parent().expect("script parent").to_path_buf(),
        }
    }

    #[test]
    fn item263_isolated_cold_start_attach_and_rejection() {
        // 隔离临时根目录：与生产用户目录、默认管道、node_modules 零共享。
        let root = std::env::temp_dir().join(format!("rune-item263-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let user_profile = root.join("DesktopHome");
        let mcp_home = root.join("McpCustomHome");
        let local_app_data = user_profile.join("AppData").join("Local");
        let shared_dir = local_app_data.join("skylight");
        let temp_dir = root.join("tmp");
        fs::create_dir_all(&mcp_home).expect("mcp home");
        fs::create_dir_all(&shared_dir).expect("shared dir");
        fs::create_dir_all(&temp_dir).expect("temp dir");
        let stub_script = write_stub_host_script(&root);
        let stub_runtime = stub_host_runtime(&stub_script);

        let desktop_home_str = user_profile.to_string_lossy().into_owned();
        let mcp_home_str = mcp_home.to_string_lossy().into_owned();
        let shared_dir_str = shared_dir.to_string_lossy().into_owned();

        // ① 损坏锁文件必须被拒绝且绝不被盲删。
        let corrupt_dir = root.join("corrupt").join("skylight");
        fs::create_dir_all(&corrupt_dir).expect("corrupt dir");
        let corrupt_lock = corrupt_dir.join("host.lock.json");
        fs::write(&corrupt_lock, "{bad-json").expect("write corrupt lock");
        let corrupt_paths = HostPaths {
            directory: corrupt_dir.clone(),
            pipe: pipe_path_for(&corrupt_dir.to_string_lossy(), "corrupt"),
            lock_file: corrupt_lock.clone(),
            instance: "corrupt".to_string(),
        };
        let corrupt_err = ensure_host_with_runtime(&corrupt_paths, Some(stub_runtime.clone()), &[])
            .err()
            .expect("corrupt lock must be rejected");
        assert!(corrupt_err.contains("lock-file-unreadable"), "{corrupt_err}");
        assert!(corrupt_lock.exists(), "损坏的 host.lock.json 不得被盲删");

        // ② 模拟 MCP 带自定义 USERPROFILE 但共享 LOCALAPPDATA 先启动 Host（含死锁接管与 state=starting 过渡），
        //    桌面用自己的 USERPROFILE + 共享 LOCALAPPDATA 调 ensure_host_with_runtime 必须附着到同一 Host。
        let mcp_paths = HostPaths {
            directory: shared_dir.clone(),
            pipe: pipe_path_for(&mcp_home_str, ""),
            lock_file: shared_dir.join("host.lock.json"),
            instance: String::new(),
        };
        let desktop_paths = HostPaths {
            directory: shared_dir.clone(),
            pipe: pipe_path_for(&desktop_home_str, ""),
            lock_file: shared_dir.join("host.lock.json"),
            instance: String::new(),
        };
        assert_ne!(mcp_paths.pipe, desktop_paths.pipe, "前置：两端默认管道不同");

        // 先放一个死 PID 的遗留锁与残留发现文件，验证 ③ 死锁接管后冷启成功。
        fs::write(
            &mcp_paths.lock_file,
            format!(
                r#"{{"v":1,"pid":999999,"pipe":"{}","discoveryFile":"{}","startedAt":1}}"#,
                mcp_paths.pipe.replace('\\', "\\\\"),
                shared_dir.join("host-999999-deadbeef.json").to_string_lossy().replace('\\', "\\\\")
            ),
        )
        .expect("write stale lock");
        let mcp_env: Vec<(&str, Option<&str>)> = vec![
            ("STUB_PIPE", Some(mcp_paths.pipe.as_str())),
            ("STUB_DIR", Some(shared_dir_str.as_str())),
            ("STUB_STARTING_MS", Some("250")),
            ("STUB_PROTOCOL", Some("3")),
            ("STUB_MODEL", Some("1")),
        ];

        let mut spawned = ensure_host_with_runtime(&mcp_paths, Some(stub_runtime.clone()), &mcp_env)
            .expect("MCP 端应接管死锁并经 state=starting 冷启 Host");
        let host_pid = spawned.discovery.pid;
        assert!(spawned.owned, "首次冷启应为 owned=true");
        assert_eq!(health_pid(&spawned.discovery).expect("health"), host_pid);

        // 桌面端以不同 USERPROFILE + 共享 host.lock.json 附着：必须经 lock.pipe 附着同一存活 Host，不重复拉起。
        let attached = ensure_host_with_runtime(&desktop_paths, None, &[])
            .expect("桌面应附着到 MCP 已启动的存活 Host，而非报 host/already-running");
        assert!(!attached.owned, "附着到已有 Host 应为 owned=false");
        assert_eq!(attached.discovery.pid, host_pid, "附着 pid 必须与存活 Host 一致");
        assert_eq!(attached.discovery.url, spawned.discovery.url);

        // ④ 附着遇到 state=starting（Host 刚绑上管道尚未写完 discovery）：probe_existing 必须等待并附着成功。
        let starting_dir = root.join("starting").join("skylight");
        fs::create_dir_all(&starting_dir).expect("starting dir");
        let starting_paths = HostPaths {
            directory: starting_dir.clone(),
            pipe: pipe_path_for(&starting_dir.to_string_lossy(), "startwait"),
            lock_file: starting_dir.join("host.lock.json"),
            instance: "startwait".to_string(),
        };
        let mut starting_child = Command::new(&stub_runtime.program)
            .args(&stub_runtime.args)
            .current_dir(&stub_runtime.cwd)
            .env("STUB_PIPE", &starting_paths.pipe)
            .env("STUB_DIR", starting_dir.to_string_lossy().as_ref())
            .env("STUB_STARTING_MS", "350")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn starting stub");
        let wait_pipe_deadline = Instant::now() + Duration::from_secs(5);
        while !pipe_exists(&starting_paths.pipe) && Instant::now() < wait_pipe_deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(pipe_exists(&starting_paths.pipe), "starting 桩管道应已就绪");
        let attached_after_starting = ensure_host_with_runtime(&starting_paths, None, &[])
            .expect("probe_existing 遇到 state=starting 应等待并附着，而非报 hello 形状无效");
        assert!(!attached_after_starting.owned);
        assert_eq!(attached_after_starting.discovery.pid, starting_child.id());
        let _ = starting_child.kill();
        let _ = starting_child.wait();

        // ⑤ 真实管道协议错配：返回确切 host/protocol-mismatch，不外包 host/already-running、不删锁、不重复拉起。
        let mismatch_dir = root.join("mismatch").join("skylight");
        fs::create_dir_all(&mismatch_dir).expect("mismatch dir");
        let mismatch_paths = HostPaths {
            directory: mismatch_dir.clone(),
            pipe: pipe_path_for(&mismatch_dir.to_string_lossy(), "protobad"),
            lock_file: mismatch_dir.join("host.lock.json"),
            instance: "protobad".to_string(),
        };
        let mut mismatch_child = Command::new(&stub_runtime.program)
            .args(&stub_runtime.args)
            .current_dir(&stub_runtime.cwd)
            .env("STUB_PIPE", &mismatch_paths.pipe)
            .env("STUB_DIR", mismatch_dir.to_string_lossy().as_ref())
            .env("STUB_STARTING_MS", "0")
            .env("STUB_PROTOCOL", "2")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn mismatch stub");
        let mismatch_deadline = Instant::now() + Duration::from_secs(5);
        while (!pipe_exists(&mismatch_paths.pipe) || !mismatch_paths.lock_file.exists())
            && Instant::now() < mismatch_deadline
        {
            thread::sleep(Duration::from_millis(20));
        }
        let mismatch_err = ensure_host_with_runtime(&mismatch_paths, None, &[])
            .err()
            .expect("协议不符必须被拒绝");
        assert!(mismatch_err.starts_with("host/protocol-mismatch:"), "{mismatch_err}");
        assert!(mismatch_paths.lock_file.exists(), "协议不符不得删除 host.lock.json");
        let _ = mismatch_child.kill();
        let _ = mismatch_child.wait();

        // 清理测试子进程与临时目录。
        if let Some(mut child) = spawned._child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn item277_hello_missing_or_mismatched_versions_rejected() {
        let root = std::env::temp_dir().join(format!(
            "rune-item277-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("clock")
                .as_nanos()
        ));
        fs::create_dir_all(&root).expect("temp root");
        let script = write_stub_host_script(&root);
        let stub_runtime = stub_host_runtime(&script);

        let cases = [
            (
                "missing-proto",
                vec![("STUB_OMIT_HELLO_PROTOCOL", "1")],
                "hello 缺少 protocol",
            ),
            (
                "missing-model",
                vec![("STUB_OMIT_HELLO_MODEL", "1")],
                "hello 缺少 devSessionModelVersion",
            ),
            (
                "bad-proto",
                vec![("STUB_PROTOCOL", "2")],
                "主机 protocol=2，启动器要 3",
            ),
            (
                "bad-model",
                vec![("STUB_MODEL", "2")],
                "主机 devSessionModelVersion=2，启动器要 1",
            ),
        ];

        for (instance, envs, expected_fragment) in cases {
            let dir = root.join(instance).join("skylight");
            fs::create_dir_all(&dir).expect("case dir");
            let paths = HostPaths {
                directory: dir.clone(),
                pipe: pipe_path_for(&dir.to_string_lossy(), instance),
                lock_file: dir.join("host.lock.json"),
                instance: instance.to_string(),
            };
            let mut cmd = Command::new(&stub_runtime.program);
            cmd.args(&stub_runtime.args)
                .current_dir(&stub_runtime.cwd)
                .env("STUB_PIPE", &paths.pipe)
                .env("STUB_DIR", dir.to_string_lossy().as_ref())
                .env("STUB_STARTING_MS", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            for (k, v) in envs {
                cmd.env(k, v);
            }
            let mut child = cmd.spawn().expect("spawn stub");
            let deadline = Instant::now() + Duration::from_secs(5);
            while (!pipe_exists(&paths.pipe) || !paths.lock_file.exists())
                && Instant::now() < deadline
            {
                thread::sleep(Duration::from_millis(20));
            }
            assert!(pipe_exists(&paths.pipe), "{instance}: stub pipe ready");
            let err = ensure_host_with_runtime(&paths, None, &[])
                .err()
                .unwrap_or_else(|| panic!("{instance}: expected host/protocol-mismatch"));
            assert!(
                err.starts_with("host/protocol-mismatch:"),
                "{instance}: unexpected classification: {err}"
            );
            assert!(
                err.contains(expected_fragment),
                "{instance}: expected '{expected_fragment}' in '{err}'"
            );
            assert!(
                paths.lock_file.exists(),
                "{instance}: rejection must preserve host.lock.json"
            );
            let _ = child.kill();
            let _ = child.wait();
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn instance_names_follow_the_host_contract() {
        for valid in ["a", "b1", "a.b_c-1", &"x".repeat(64)] {
            assert!(valid_instance_name(valid), "应接受 {valid}");
        }
        for invalid in ["", ".", "..", "bad/name", "bad name", &"x".repeat(65)] {
            assert!(!valid_instance_name(invalid), "应拒绝 {invalid}");
        }
    }

    #[test]
    fn discovery_requires_v1_loopback_and_real_token_shape() {
        let dir = std::env::temp_dir().join(format!("rune-b1-discovery-{}", std::process::id()));
        fs::create_dir_all(&dir).expect("temp dir");
        let token = "a".repeat(43);
        let good = dir.join("host-42-aaaaaaaa.json");
        fs::write(
            &good,
            format!(r#"{{"v":1,"pid":42,"protocol":{PROTOCOL_VERSION},"devSessionModelVersion":{DEV_SESSION_MODEL_VERSION},"url":"http://127.0.0.1:12345","token":"{token}"}}"#),
        )
        .expect("write");
        let parsed = read_discovery(&good, Some(42)).expect("valid discovery");
        assert_eq!(parsed.url, "http://127.0.0.1:12345");
        assert_eq!(parsed.token, token);
        assert_eq!(parsed.pid, 42);

        let bad_url = dir.join("host-43-aaaaaaaa.json");
        fs::write(
            &bad_url,
            format!(r#"{{"v":1,"pid":43,"protocol":{PROTOCOL_VERSION},"devSessionModelVersion":{DEV_SESSION_MODEL_VERSION},"url":"http://192.168.1.2:12345","token":"{token}"}}"#),
        )
        .expect("write");
        assert!(read_discovery(&bad_url, None).is_err(), "非回环地址必须拒绝");

        let bad_token = dir.join("host-44-aaaaaaaa.json");
        fs::write(
            &bad_token,
            format!(r#"{{"v":1,"pid":44,"protocol":{PROTOCOL_VERSION},"devSessionModelVersion":{DEV_SESSION_MODEL_VERSION},"url":"http://127.0.0.1:12345","token":"short"}}"#),
        )
        .expect("write");
        assert!(read_discovery(&bad_token, None).is_err(), "非 43 字符 token 必须拒绝");

        let pid_mismatch = dir.join("host-45-aaaaaaaa.json");
        fs::write(
            &pid_mismatch,
            format!(r#"{{"v":1,"pid":45,"protocol":{PROTOCOL_VERSION},"devSessionModelVersion":{DEV_SESSION_MODEL_VERSION},"url":"http://127.0.0.1:12345","token":"{token}"}}"#),
        )
        .expect("write");
        assert!(read_discovery(&pid_mismatch, Some(46)).is_err(), "pid 不一致必须拒绝");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn lock_parser_is_strict() {
        let lock = parse_lock(r#"{"v":1,"pid":123,"pipe":"\\\\.\\pipe\\x","discoveryFile":"C:\\x\\host-123-a.json"}"#)
            .expect("valid lock")
            .expect("some");
        assert_eq!(lock.pid, 123);
        assert_eq!(
            lock.discovery_file.as_deref().map(|path| path.to_string_lossy().into_owned()),
            Some(r"C:\x\host-123-a.json".to_string())
        );
        assert!(parse_lock("{}").is_err(), "缺 v/pid 必须拒绝");
        assert!(parse_lock(r#"{"v":2,"pid":1}"#).is_err(), "非 v1 必须拒绝");
        assert!(parse_lock(r#"{"v":1,"pid":-1}"#).is_err(), "负 pid 必须拒绝");
    }

    /// 嵌入 Host 方案守卫：关窗/析构只断开连接，绝不发停机 RPC、绝不杀子进程
    /// （Host 自行判空闲退出）；生命周期模块不再提供显式停止 RPC。
    #[test]
    fn lifecycle_module_only_disconnects_on_close() {
        let source = include_str!("host_lifecycle.rs");
        let production = match source.find("#[cfg(test)]") {
            Some(at) => &source[..at],
            None => source,
        };
        assert!(
            !production.contains("host.shutdown"),
            "已移除显式停止入口，生命周期不得再发 host.shutdown"
        );
        assert!(
            !production.contains("request_stop"),
            "已移除显式停止入口，生命周期不得保留 request_stop"
        );
        assert!(!production.contains("fn shutdown_session"), "旧的关窗强杀停机函数必须删除");
        let disconnect_at = production.find("pub(crate) fn disconnect(&self)").expect("disconnect 必须存在");
        let disconnect_end = production[disconnect_at..]
            .find("\n}\n")
            .map(|offset| disconnect_at + offset)
            .expect("disconnect 必须在 impl 末尾");
        let disconnect_body = &production[disconnect_at..disconnect_end];
        assert!(!disconnect_body.contains("request_stop"), "disconnect 不得发显式停止");
        assert!(!disconnect_body.contains("shutdown"), "disconnect 不得发 host.shutdown");
        assert!(!disconnect_body.contains(".kill("), "disconnect 不得杀子进程");
        let adapter = include_str!("host_adapter.rs");
        let adapter_prod = match adapter.find("#[cfg(test)]") {
            Some(at) => &adapter[..at],
            None => adapter,
        };
        let on_close_at = adapter_prod.find("pub(crate) fn on_close(s: &mut State)").expect("on_close 必须存在");
        let on_close_end = adapter_prod[on_close_at..]
            .find("pub(crate) fn on_close_request")
            .map(|offset| on_close_at + offset)
            .expect("on_close_request 必须紧跟 on_close");
        let on_close_body = &adapter_prod[on_close_at..on_close_end];
        assert!(!on_close_body.contains("request_stop"), "关窗路径不得发停止 RPC");
        assert!(!on_close_body.contains("shutdown"), "关窗路径不得发 host.shutdown");
        let close_req_at = adapter_prod.find("pub(crate) fn on_close_request").expect("on_close_request 必须存在");
        let close_req_end = adapter_prod[close_req_at..]
            .find("pub(crate) fn host_subscribed_to")
            .map(|offset| close_req_at + offset)
            .expect("host_subscribed_to 必须紧跟 on_close_request");
        let close_req_body = &adapter_prod[close_req_at..close_req_end];
        assert!(!close_req_body.contains("shutdown_phase"), "关窗请求不得进入确认/停止状态机");
        assert!(!adapter_prod.contains("stop_menu_"), "已删除的停止菜单链路不得残留");
        for forbidden in [
            "serial.open",
            "serial.write",
            "serial.close",
            "serial.flash",
            "ssh.open",
            "ssh.write",
            "ssh.close",
            "sessions.open",
            "sessions.close",
            "sessions.activate",
            "host.restart",
        ] {
            assert!(
                !production.contains(forbidden),
                "B1 生命周期出现越界写动作 {forbidden}"
            );
        }
    }
}
