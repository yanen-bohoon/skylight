//! B5 烧录：`serial.flash` 入口（计划/校验/确认）、进度与结果、取消（安全点）与设备丢失呈现。
//!
//! Host 契约（以 `host/flash-tool.js` / `host/actions.js` 为准）：
//! - 参数 `action ∈ {probe, plan, flash, erase}`，`firmwarePath`/`offset` 必填（plan/flash），
//!   可选 `expectedChip`/`baudRate`/`verify`/`timeoutMs`/`waitForDeviceMs`；结果信封是工具级
//!   `{ok:true, action, ...}` / `{ok:false, error}`，**不包 `value`**。
//! - 进度没有独立事件或百分比：真实数据是日志流里的 `source:"flash"`（esptool 输出）与
//!   `source:"agent"`（plan/start/probe/success/failure/resume/offline 工作流行），以及会话
//!   `presence:"suspended"`（挂起窗口）与恢复后的 `online`。窗口不合成百分比。
//! - 取消 = 断开 `/rpc` 连接（Host 的取消通道）；`serial.flash` 是 `finish` 策略：只在写入前
//!   安全点生效，写入开始后不中断，结果由同一 `x-skylight-operation-id` 重放取回。
//! - 设备丢失由 Host 按 `presencePolicy` 区分：严格会话置 `error`/`offline`，间歇会话保留并
//!   进入 `waiting-device`（公开 `open`/`offline`）。

use crate::host_source::{json_escape, FlashRequest, FlashRpcOutcome, HostCommand, Json};
use crate::State;
use rune::TextEdit;

/// Host 回包尾部上限（`host/flash-tool.js` 的 `MAX_OUTPUT_BYTES` = 8 KiB）。
pub(crate) const MAX_RESULT_CHARS: usize = 8 * 1024;
const EXCERPT_LINES: usize = 4;
const EXCERPT_LINE_CHARS: usize = 140;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Fields {
    pub firmware: String,
    pub offset: String,
    pub chip: String,
    pub baud: String,
    pub verify: bool,
}

impl Fields {
    /// `serial.flash` 的参数对象（只含 `FLASH_PARAMETERS` 里定义的字段；未知字段不发）。
    pub(crate) fn params_json(&self, action: &str) -> Result<String, String> {
        let firmware = self.firmware.trim();
        let offset = self.offset.trim();
        if firmware.is_empty() {
            return Err("请填写固件路径".into());
        }
        if offset.is_empty() {
            return Err("请填写偏移（例如 0x10000）".into());
        }
        if firmware.chars().count() > 1024 || offset.chars().count() > 32 {
            return Err("固件路径或偏移过长".into());
        }
        let mut params = format!(
            r#"{{"action":"{}","firmwarePath":"{}","offset":"{}""#,
            json_escape(action),
            json_escape(firmware),
            json_escape(offset)
        );
        let chip = self.chip.trim();
        if !chip.is_empty() {
            if chip.chars().count() > 64 {
                return Err("芯片名过长".into());
            }
            params.push_str(&format!(r#","expectedChip":"{}""#, json_escape(chip)));
        }
        let baud = self.baud.trim();
        if !baud.is_empty() {
            let value: u32 = baud.parse().map_err(|_| "波特率必须是正整数".to_string())?;
            if value == 0 {
                return Err("波特率必须是正整数".into());
            }
            params.push_str(&format!(r#","baudRate":{value}"#));
        }
        params.push_str(&format!(r#","verify":{}"#, self.verify));
        params.push('}');
        Ok(params)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Plan {
    pub firmware_path: String,
    pub size: u64,
    pub sha256: String,
    pub port: String,
    pub chip: String,
    pub offset: String,
    pub baud_rate: u64,
    pub verify: bool,
    pub command_preview: String,
    pub fields: Fields,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Outcome {
    pub ok: bool,
    pub action: String,
    pub code: String,
    pub message: String,
    pub cancelled: bool,
    pub cancel_not_honored: bool,
    pub verification: String,
    pub duration_ms: Option<u64>,
    pub exit_code: Option<i64>,
    pub output_truncated: bool,
    pub output_omitted_chars: u64,
    pub stdout_chars: usize,
    pub stderr_chars: usize,
    pub stdout_tail: Vec<String>,
    pub stderr_tail: Vec<String>,
}

#[derive(Clone, Debug)]
struct InFlight {
    request_id: u64,
    action: String,
    #[allow(dead_code)]
    operation_id: String,
    fields: Fields,
    cancel_requested: bool,
}

pub(crate) struct Panel {
    pub open: bool,
    pub firmware: TextEdit,
    pub offset: TextEdit,
    pub chip: TextEdit,
    pub baud: TextEdit,
    pub verify: bool,
    pub plan: Option<Plan>,
    request: Option<InFlight>,
    pub outcome: Option<Outcome>,
    pub note: String,
    owner: Option<String>,
    session_presence: String,
    pub device_lost: bool,
    next_request: u64,
}

impl Default for Panel {
    fn default() -> Self {
        Self {
            open: false,
            firmware: TextEdit::new(""),
            offset: TextEdit::new(""),
            chip: TextEdit::new(""),
            baud: TextEdit::new("115200"),
            verify: true,
            plan: None,
            request: None,
            outcome: None,
            note: String::new(),
            owner: None,
            session_presence: String::new(),
            device_lost: false,
            next_request: 1,
        }
    }
}

impl Panel {
    pub(crate) fn fields(&self) -> Fields {
        Fields {
            firmware: self.firmware.text.clone(),
            offset: self.offset.text.clone(),
            chip: self.chip.text.clone(),
            baud: self.baud.text.clone(),
            verify: self.verify,
        }
    }

    pub(crate) fn plan_matches(&self) -> bool {
        self.plan.as_ref().is_some_and(|plan| plan.fields == self.fields())
    }

    pub(crate) fn invalidate_plan(&mut self) {
        self.plan = None;
    }

    pub(crate) fn busy(&self) -> bool {
        self.request.is_some()
    }

    pub(crate) fn in_flight_action(&self) -> Option<&str> {
        self.request.as_ref().map(|request| request.action.as_str())
    }

    pub(crate) fn cancel_requested(&self) -> bool {
        self.request.as_ref().is_some_and(|request| request.cancel_requested)
    }
}

fn enqueue(s: &mut State, request: FlashRequest) -> bool {
    match &s.host_cmd {
        Some(tx) => match tx.try_send(HostCommand::Flash(request)) {
            Ok(()) => true,
            Err(_) => {
                s.host_action_error = Some("烧录队列已满或 Host 未就绪".into());
                false
            }
        },
        None => {
            s.host_action_error = Some("Host 命令通道未就绪".into());
            false
        }
    }
}

fn next_request_id(s: &mut State) -> (u64, String) {
    let id = s.flash.next_request;
    s.flash.next_request = s.flash.next_request.saturating_add(1);
    (id, format!("rune-b5-{}-{id}", std::process::id()))
}

pub(crate) fn toggle(s: &mut State) {
    if !s.host_mode {
        return;
    }
    s.flash.open = !s.flash.open;
}

pub(crate) fn toggle_verify(s: &mut State) {
    s.flash.verify = !s.flash.verify;
    s.flash.invalidate_plan();
}

pub(crate) fn plan(s: &mut State) {
    if !s.host_mode {
        return;
    }
    if s.flash.request.is_some() {
        s.flash.note = "已有烧录请求在进行中".into();
        return;
    }
    let fields = s.flash.fields();
    let params = match fields.params_json("plan") {
        Ok(params) => params,
        Err(message) => {
            s.host_action_error = Some(message);
            return;
        }
    };
    let (request_id, operation_id) = next_request_id(s);
    if enqueue(
        s,
        FlashRequest {
            request_id,
            action: "plan".into(),
            params,
            operation_id: operation_id.clone(),
        },
    ) {
        s.flash.request = Some(InFlight {
            request_id,
            action: "plan".into(),
            operation_id,
            fields,
            cancel_requested: false,
        });
        s.flash.plan = None;
        s.flash.outcome = None;
        s.flash.device_lost = false;
        s.flash.note = "正在生成烧录计划…".into();
    }
}

pub(crate) fn start(s: &mut State) {
    if !s.host_mode {
        return;
    }
    if s.flash.request.is_some() {
        s.flash.note = "已有烧录请求在进行中".into();
        return;
    }
    let Some(plan) = s.flash.plan.clone() else {
        s.flash.note = "请先生成烧录计划".into();
        return;
    };
    let fields = s.flash.fields();
    if fields != plan.fields {
        s.flash.plan = None;
        s.flash.note = "字段已修改，请重新生成计划".into();
        return;
    }
    let params = match fields.params_json("flash") {
        Ok(params) => params,
        Err(message) => {
            s.host_action_error = Some(message);
            return;
        }
    };
    let (request_id, operation_id) = next_request_id(s);
    if enqueue(
        s,
        FlashRequest {
            request_id,
            action: "flash".into(),
            params,
            operation_id: operation_id.clone(),
        },
    ) {
        s.flash.request = Some(InFlight {
            request_id,
            action: "flash".into(),
            operation_id,
            fields,
            cancel_requested: false,
        });
        s.flash.outcome = None;
        s.flash.device_lost = false;
        s.flash.note = "烧录请求已发送…".into();
    }
}

pub(crate) fn cancel(s: &mut State) {
    let Some(request) = s.flash.request.as_ref() else {
        return;
    };
    if request.action != "flash" {
        s.flash.note = "计划请求不支持取消".into();
        return;
    }
    if request.cancel_requested {
        return;
    }
    let request_id = request.request_id;
    if let Some(request) = s.flash.request.as_mut() {
        request.cancel_requested = true;
    }
    if let Some(tx) = &s.host_cmd {
        let _ = tx.try_send(HostCommand::FlashCancel(request_id));
    }
    s.flash.note = "已请求取消".into();
}

/// 选中串口会话的 presence / 设备丢失迁移（由 `apply_sessions` 与 `poll` 调用）。
pub(crate) fn sync(s: &mut State) {
    if !s.host_mode {
        return;
    }
    let selected = s.host_selected.clone();
    if s.flash.owner != selected {
        s.flash.owner = selected.clone();
        s.flash.plan = None;
        s.flash.outcome = None;
        s.flash.note.clear();
        s.flash.device_lost = false;
        s.flash.session_presence.clear();
    }
    let Some(id) = selected else { return };
    let Some(session) = s.host_sessions.iter().find(|session| session.id == id) else {
        return;
    };
    if session.session_type != "serial" {
        return;
    }
    let presence = session.presence.clone();
    if presence != s.flash.session_presence {
        let old = std::mem::replace(&mut s.flash.session_presence, presence.clone());
        if presence == "online" {
            // 恢复/重试成功后不再保留设备丢失状态。
            s.flash.device_lost = false;
        } else if old == "suspended" && presence != "suspended" {
            s.flash.device_lost = true;
        }
    }
}

pub(crate) fn receive(s: &mut State, request_id: u64, outcome: FlashRpcOutcome) {
    let Some(inflight) = s.flash.request.clone() else {
        return;
    };
    if inflight.request_id != request_id {
        return;
    }
    s.flash.request = None;
    match outcome {
        FlashRpcOutcome::Transport(message) => {
            let cancelled_before_send =
                inflight.cancel_requested && message.contains("取消发生在请求发送前");
            s.flash.outcome = Some(Outcome {
                ok: false,
                action: inflight.action.clone(),
                code: if cancelled_before_send {
                    "client/cancelled-before-send".into()
                } else {
                    String::new()
                },
                message: if cancelled_before_send {
                    message
                } else {
                    format!("Host 请求失败：{message}")
                },
                cancelled: cancelled_before_send,
                cancel_not_honored: false,
                verification: String::new(),
                duration_ms: None,
                exit_code: None,
                output_truncated: false,
                output_omitted_chars: 0,
                stdout_chars: 0,
                stderr_chars: 0,
                stdout_tail: Vec::new(),
                stderr_tail: Vec::new(),
            });
            s.flash.note = if cancelled_before_send {
                "已取消：请求尚未发送到 Host".into()
            } else {
                "烧录请求未取得 Host 结果".into()
            };
        }
        FlashRpcOutcome::Result { json, status: _, cancelled } => {
            let ok = json.get("ok").and_then(Json::as_bool).unwrap_or(false);
            let action = json
                .get("action")
                .and_then(Json::as_str)
                .unwrap_or(inflight.action.as_str())
                .to_string();
            if ok && action == "plan" {
                if let Some(plan) = parse_plan(&json, &inflight.fields) {
                    s.flash.plan = Some(plan);
                    s.flash.note = if inflight.cancel_requested {
                        "计划已生成 · 取消未生效".into()
                    } else {
                        "计划已生成".into()
                    };
                } else {
                    let mut failed = Outcome::simple(false, "plan", "flash/invalid-plan", "Host 返回的 plan 缺少必要字段");
                    failed.message = "Host 返回的 plan 缺少必要字段".into();
                    s.flash.outcome = Some(failed);
                    s.flash.note = "计划回包无法解析".into();
                }
                return;
            }
            if ok {
                let mut parsed = parse_outcome(true, &action, &json, false);
                parsed.cancel_not_honored = inflight.cancel_requested && inflight.action == "flash";
                s.flash.note = if parsed.cancel_not_honored {
                    "已请求取消 · 本次已完成".into()
                } else if action == "erase" {
                    "擦除完成".into()
                } else {
                    "烧录完成".into()
                };
                s.flash.outcome = Some(parsed);
                return;
            }
            let code = json
                .get("error")
                .and_then(|error| error.get("code"))
                .and_then(Json::as_str)
                .unwrap_or("flash/unknown")
                .to_string();
            let message = json
                .get("error")
                .and_then(|error| error.get("message"))
                .and_then(Json::as_str)
                .unwrap_or("")
                .to_string();
            let cancelled_flag = cancelled
                || json.get("cancelled").and_then(Json::as_bool) == Some(true)
                || code == "session/aborted";
            let mut parsed = parse_outcome(false, &action, &json, cancelled_flag);
            parsed.code = code.clone();
            parsed.message = message;
            if code == "flash/device-lost" {
                s.flash.device_lost = true;
            }
            s.flash.note = if parsed.cancelled {
                "已取消：未写入".into()
            } else if code == "flash/device-lost" {
                format!("设备丢失（{code}）：{}", failure_label(&code))
            } else {
                format!("烧录失败：{} · {code}", failure_label(&code))
            };
            s.flash.outcome = Some(parsed);
        }
    }
}

impl Outcome {
    fn simple(ok: bool, action: &str, code: &str, message: &str) -> Self {
        Self {
            ok,
            action: action.to_string(),
            code: code.to_string(),
            message: message.to_string(),
            cancelled: false,
            cancel_not_honored: false,
            verification: String::new(),
            duration_ms: None,
            exit_code: None,
            output_truncated: false,
            output_omitted_chars: 0,
            stdout_chars: 0,
            stderr_chars: 0,
            stdout_tail: Vec::new(),
            stderr_tail: Vec::new(),
        }
    }
}

fn parse_plan(json: &Json, fields: &Fields) -> Option<Plan> {
    let firmware_path = json.get("firmwarePath").and_then(Json::as_str)?.to_string();
    let firmware = json.get("firmware");
    let size = json
        .get("size")
        .and_then(Json::as_f64)
        .or_else(|| firmware.and_then(|value| value.get("size")).and_then(Json::as_f64))? as u64;
    let sha256 = json
        .get("sha256")
        .and_then(Json::as_str)
        .or_else(|| firmware.and_then(|value| value.get("sha256")).and_then(Json::as_str))?
        .to_string();
    Some(Plan {
        firmware_path,
        size,
        sha256,
        port: json.get("port").and_then(Json::as_str).unwrap_or("").to_string(),
        chip: json.get("chip").and_then(Json::as_str).unwrap_or("").to_string(),
        offset: json.get("offset").and_then(Json::as_str).unwrap_or("").to_string(),
        baud_rate: json.get("baudRate").and_then(Json::as_f64).unwrap_or(0.0) as u64,
        verify: json.get("verify").and_then(Json::as_bool).unwrap_or(fields.verify),
        command_preview: json.get("commandPreview").and_then(Json::as_str).unwrap_or("").to_string(),
        fields: fields.clone(),
    })
}

fn parse_outcome(ok: bool, action: &str, json: &Json, cancelled: bool) -> Outcome {
    let stdout = bounded_text(json.get("stdout").and_then(Json::as_str).unwrap_or(""));
    let stderr = bounded_text(json.get("stderr").and_then(Json::as_str).unwrap_or(""));
    Outcome {
        ok,
        action: action.to_string(),
        code: String::new(),
        message: String::new(),
        cancelled,
        cancel_not_honored: false,
        verification: json.get("verification").and_then(Json::as_str).unwrap_or("").to_string(),
        duration_ms: json.get("durationMs").and_then(Json::as_f64).map(|value| value.max(0.0) as u64),
        exit_code: json.get("exitCode").and_then(Json::as_f64).map(|value| value as i64),
        output_truncated: json.get("outputTruncated").and_then(Json::as_bool) == Some(true),
        output_omitted_chars: json
            .get("outputOmittedChars")
            .and_then(Json::as_f64)
            .unwrap_or(0.0)
            .max(0.0) as u64,
        stdout_chars: stdout.chars().count(),
        stderr_chars: stderr.chars().count(),
        stdout_tail: excerpt_lines(&stdout),
        stderr_tail: excerpt_lines(&stderr),
    }
}

/// 只保留最后 `MAX_RESULT_CHARS` 个字符（Host 已裁到 8 KiB 尾部，这里防御性再裁一次）。
fn bounded_text(text: &str) -> String {
    let count = text.chars().count();
    if count <= MAX_RESULT_CHARS {
        return text.to_string();
    }
    text.chars().skip(count - MAX_RESULT_CHARS).collect()
}

fn excerpt_lines(text: &str) -> Vec<String> {
    let mut lines: Vec<&str> = text.split('\n').map(|line| line.trim_end_matches('\r')).collect();
    while lines.last().is_some_and(|line| line.is_empty()) {
        lines.pop();
    }
    lines
        .into_iter()
        .rev()
        .take(EXCERPT_LINES)
        .rev()
        .map(|line| clip_chars(line, EXCERPT_LINE_CHARS))
        .collect()
}

fn clip_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit).collect();
    out.push('…');
    out
}

pub(crate) fn failure_label(code: &str) -> &'static str {
    match code {
        "flash/invalid-plan" => "烧录计划无效",
        "flash/firmware-missing" => "固件文件不存在或为空",
        "flash/esptool-missing" => "esptool 不可用",
        "flash/port-busy" => "串口被占用或已有烧录在飞",
        "flash/driver-missing" => "串口驱动缺失",
        "flash/device-lost" => "烧录期间设备丢失",
        "flash/port-not-found" => "串口未找到",
        "flash/timeout" => "esptool 超时",
        "flash/aborted" => "esptool 被中止",
        "flash/chip-mismatch" => "芯片不匹配",
        "flash/write-failed" => "写入失败",
        "flash/probe-failed" => "探测失败",
        "flash/resume-failed" => "烧录后恢复串口失败",
        "flash/unavailable" => "烧录面不可用",
        "session/not-found" => "没有可用的串口会话",
        "session/aborted" => "操作已取消",
        "session/already-active" => "操作仍在进行",
        "session/validation-failed" => "参数或请求号无效",
        "device/offline" => "设备离线",
        "device/timeout" => "等待设备超时",
        "device/ambiguous" => "多个设备匹配，需人工选择端口",
        "host/unauthorized" => "Host 鉴权失败",
        _ => "烧录操作失败",
    }
}

pub(crate) fn plan_lines(plan: &Plan) -> Vec<String> {
    let mut lines = vec![
        format!(
            "计划：{} · {} B · SHA-256 {}",
            clip_chars(&plan.firmware_path, 96),
            plan.size,
            plan.sha256
        ),
        format!(
            "端口 {} · 芯片 {} · 偏移 {} · 波特率 {} · 校验 {}",
            plan.port,
            plan.chip,
            plan.offset,
            plan.baud_rate,
            if plan.verify { "开" } else { "关" }
        ),
    ];
    if !plan.command_preview.is_empty() {
        lines.push(format!("命令：{}", clip_chars(&plan.command_preview, 160)));
    }
    lines
}

pub(crate) fn result_lines(outcome: &Outcome) -> Vec<String> {
    let mut lines = Vec::new();
    if outcome.ok {
        let mut head = format!("结果：成功（{}）", if outcome.action.is_empty() { "flash" } else { &outcome.action });
        if !outcome.verification.is_empty() {
            head.push_str(&format!(" · 校验 {}", outcome.verification));
        }
        if let Some(ms) = outcome.duration_ms {
            head.push_str(&format!(" · {ms} ms"));
        }
        if let Some(code) = outcome.exit_code {
            head.push_str(&format!(" · exit {code}"));
        }
        lines.push(head);
        if outcome.cancel_not_honored {
            lines.push("取消未生效：写入已开始".into());
        }
    } else if outcome.cancelled {
        lines.push(format!(
            "结果：已取消（{} · 安全点）",
            if outcome.code.is_empty() { "session/aborted" } else { &outcome.code }
        ));
    } else {
        let code = if outcome.code.is_empty() { "transport" } else { outcome.code.as_str() };
        lines.push(format!(
            "结果：失败（{}） · {} · {code}",
            if outcome.action.is_empty() { "flash" } else { &outcome.action },
            failure_label(code)
        ));
        if !outcome.message.is_empty() {
            lines.push(format!("原因：{}", clip_chars(&outcome.message, 160)));
        }
        if let Some(ms) = outcome.duration_ms {
            lines.push(format!("耗时 {ms} ms"));
        }
    }
    if outcome.output_truncated {
        let mut note = String::from("输出已截断（Host 仅保留 8 KiB 尾部");
        if outcome.output_omitted_chars > 0 {
            note.push_str(&format!("，省略 {} 字符", outcome.output_omitted_chars));
        }
        note.push('）');
        lines.push(note);
    }
    for line in &outcome.stdout_tail {
        lines.push(format!("stdout 尾部：{line}"));
    }
    for line in &outcome.stderr_tail {
        lines.push(format!("stderr 尾部：{line}"));
    }
    lines
}

pub(crate) fn status_line(s: &State) -> String {
    let p = &s.flash;
    let flash_lines = s.flash_line_count();
    let presence = if p.session_presence.is_empty() { "—" } else { p.session_presence.as_str() };
    let mut parts = Vec::new();
    if let Some(request) = &p.request {
        if request.action == "flash" {
            if request.cancel_requested {
                parts.push("已请求取消".to_string());
            } else {
                parts.push("烧录请求进行中 · 等待 Host 响应".to_string());
            }
        } else {
            parts.push("正在生成计划…".to_string());
        }
    } else if p.device_lost {
        parts.push("设备丢失".to_string());
    } else {
        parts.push("空闲".to_string());
    }
    parts.push(format!("会话 presence={presence}"));
    parts.push(format!("本会话烧录输出 {flash_lines} 行"));
    if let Some(outcome) = &p.outcome {
        if outcome.ok && outcome.cancel_not_honored {
            parts.push("取消未生效".to_string());
        }
    }
    parts.join(" · ")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BannerTone {
    Warn,
    Danger,
    Muted,
}

/// 烧录窗口是否挂起：Host 模式下由会话投影 `presence == "suspended"` 驱动（flashing/resuming），
/// 夹具场景（`--scene flashing`）仅用于视觉基线。
pub(crate) fn flashing_now(s: &State) -> bool {
    if !s.host_mode {
        return s.fixture_flashing;
    }
    let Some(id) = s.host_selected.as_deref() else {
        return false;
    };
    s.host_sessions
        .iter()
        .any(|session| session.id == id && session.session_type == "serial" && session.presence == "suspended")
}

pub(crate) fn banner_state(s: &State) -> Option<(String, BannerTone)> {
    if flashing_now(s) {
        if !s.host_mode {
            return Some(("烧录中".to_string(), BannerTone::Warn));
        }
        if s.flash.cancel_requested() {
            return Some((
                "烧录中 · 已请求取消".to_string(),
                BannerTone::Warn,
            ));
        }
        return Some((
            "烧录中 · 串口已挂起".to_string(),
            BannerTone::Warn,
        ));
    }
    if !s.host_mode {
        return None;
    }
    if s.flash.in_flight_action() == Some("flash") {
        return Some(("烧录请求已发送".to_string(), BannerTone::Muted));
    }
    if s.flash.device_lost {
        let Some(id) = s.host_selected.as_deref() else {
            return None;
        };
        let Some(session) = s.host_sessions.iter().find(|session| session.id == id) else {
            return None;
        };
        if session.session_type == "serial" && !session.online() {
            if session.state == "error" {
                return Some((
                    "设备丢失 · 严格会话已置错误".to_string(),
                    BannerTone::Danger,
                ));
            }
            return Some((
                format!("设备丢失 · 等待设备（{} / {}）", session.state, session.presence),
                BannerTone::Warn,
            ));
        }
    }
    None
}

/// ui-copy 截图场景：把 Panel 置为「烧录中 · 已请求取消」的界面状态（--scene 入口专用）。
pub(crate) fn scene_mark_cancel_requested(s: &mut State) {
    s.flash.request = Some(InFlight {
        request_id: 0,
        action: "flash".to_string(),
        operation_id: "ui-copy".to_string(),
        fields: s.flash.fields(),
        cancel_requested: true,
    });
}

/// ui-copy 截图场景：让 Panel 归属当前选中会话，避免首帧 sync 清掉夹具状态。
pub(crate) fn scene_claim_owner(s: &mut State) {
    s.flash.owner = s.host_selected.clone();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fields() -> Fields {
        Fields {
            firmware: r"C:\rune-b5\ok.bin".into(),
            offset: "0x10000".into(),
            chip: "esp32s3".into(),
            baud: "115200".into(),
            verify: true,
        }
    }

    #[test]
    fn params_json_only_carries_contract_fields() {
        let json = fields().params_json("flash").unwrap();
        let parsed = crate::host_source::parse_json(&json).unwrap();
        assert_eq!(parsed.get("action").and_then(Json::as_str), Some("flash"));
        assert_eq!(parsed.get("firmwarePath").and_then(Json::as_str), Some(r"C:\rune-b5\ok.bin"));
        assert_eq!(parsed.get("offset").and_then(Json::as_str), Some("0x10000"));
        assert_eq!(parsed.get("expectedChip").and_then(Json::as_str), Some("esp32s3"));
        assert_eq!(parsed.get("baudRate").and_then(Json::as_f64), Some(115200.0));
        assert_eq!(parsed.get("verify").and_then(Json::as_bool), Some(true));
        let minimal = Fields {
            firmware: "C:\\fw.bin".into(),
            offset: "0x0".into(),
            chip: "".into(),
            baud: "".into(),
            verify: false,
        }
        .params_json("plan")
        .unwrap();
        let parsed = crate::host_source::parse_json(&minimal).unwrap();
        assert!(parsed.get("expectedChip").is_none(), "未填芯片不发 expectedChip");
        assert!(parsed.get("baudRate").is_none(), "未填波特率不发 baudRate");
        assert_eq!(parsed.get("verify").and_then(Json::as_bool), Some(false));
        assert!(fields().params_json("").unwrap().contains(r#""action":"""#));
    }

    #[test]
    fn params_json_rejects_missing_or_invalid_fields() {
        let mut bad = fields();
        bad.firmware = "  ".into();
        assert!(bad.params_json("plan").unwrap_err().contains("固件路径"));
        let mut bad = fields();
        bad.offset = "".into();
        assert!(bad.params_json("plan").unwrap_err().contains("偏移"));
        let mut bad = fields();
        bad.baud = "abc".into();
        assert!(bad.params_json("plan").unwrap_err().contains("波特率"));
        let mut bad = fields();
        bad.baud = "0".into();
        assert!(bad.params_json("plan").unwrap_err().contains("波特率"));
    }

    #[test]
    fn plan_and_outcome_parse_raw_tool_envelope_and_bound_output() {
        let plan_json = crate::host_source::parse_json(
            r#"{"ok":true,"action":"plan","firmwarePath":"C:\\rune-b5\\ok.bin","firmware":{"path":"C:\\rune-b5\\ok.bin","size":4,"sha256":"abcd"},"port":"COM7","chip":"esp32s3","offset":"0x10000","baudRate":115200,"verify":true,"commandPreview":"python -m esptool write_flash 0x10000 C:\\rune-b5\\ok.bin"}"#,
        )
        .unwrap();
        let plan = parse_plan(&plan_json, &fields()).expect("plan");
        assert_eq!(plan.size, 4);
        assert_eq!(plan.sha256, "abcd");
        assert_eq!(plan.port, "COM7");
        assert_eq!(plan.chip, "esp32s3");
        let lines = plan_lines(&plan);
        assert!(lines[0].contains("SHA-256 abcd"));
        assert!(lines[1].contains("校验 开"));
        assert!(lines[2].starts_with("命令："));

        let huge = "x".repeat(MAX_RESULT_CHARS + 100);
        let ok_json = crate::host_source::parse_json(&format!(
            r#"{{"ok":true,"action":"flash","verification":"passed","durationMs":1234,"exitCode":0,"stdout":"{}\nline tail","stderr":"warn","outputTruncated":true,"outputOmittedChars":40000}}"#,
            huge
        ))
        .unwrap();
        let outcome = parse_outcome(true, "flash", &ok_json, false);
        assert_eq!(outcome.stdout_chars, MAX_RESULT_CHARS);
        assert!(outcome.output_truncated);
        assert_eq!(outcome.output_omitted_chars, 40000);
        assert!(outcome.stdout_tail.last().is_some_and(|line| line == "line tail"));
        assert!(outcome.stdout_tail.len() <= EXCERPT_LINES);
        let lines = result_lines(&outcome);
        assert!(lines[0].contains("校验 passed"));
        assert!(lines.iter().any(|line| line.contains("输出已截断") && line.contains("40000")));
        assert!(lines.iter().any(|line| line.starts_with("stderr 尾部：warn")));
    }

    #[test]
    fn failure_and_cancel_labels_cover_host_codes() {
        for code in [
            "flash/invalid-plan",
            "flash/firmware-missing",
            "flash/esptool-missing",
            "flash/port-busy",
            "flash/driver-missing",
            "flash/device-lost",
            "flash/port-not-found",
            "flash/timeout",
            "flash/aborted",
            "flash/chip-mismatch",
            "flash/write-failed",
            "flash/probe-failed",
            "flash/resume-failed",
            "flash/unavailable",
            "session/not-found",
            "session/aborted",
            "device/offline",
            "device/timeout",
            "device/ambiguous",
        ] {
            assert_ne!(failure_label(code), "烧录操作失败", "{code} 缺本地说明");
        }
        let cancelled_json = crate::host_source::parse_json(
            r#"{"ok":false,"error":{"code":"session/aborted","message":"operation cancelled","details":{"reason":"caller"}},"cancelled":true}"#,
        )
        .unwrap();
        let outcome = parse_outcome(false, "flash", &cancelled_json, true);
        let lines = result_lines(&outcome);
        assert!(lines[0].contains("已取消"));
    }

    #[test]
    fn cancel_not_honored_is_shown_with_the_finish_result() {
        let mut outcome = parse_outcome(true, "flash", &crate::host_source::parse_json(r#"{"ok":true,"action":"flash"}"#).unwrap(), false);
        outcome.cancel_not_honored = true;
        let lines = result_lines(&outcome);
        assert!(lines.iter().any(|line| line.contains("取消未生效")));
    }
}
