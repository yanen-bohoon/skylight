//! item 243 PR-2：Rune 侧人机协同调试接管交互与结构化交接摘要模型。
//!
//! 只消费 Host 壳专用 `shell.debug.takeover` 扩展协议的字段：
//! - 发起接管（`acquire`）附带可选 `measurementPoint` / `measurementIntent`；
//! - 接管期单步（`step`）、临时断点（`breakpoint_temp_set`）、运行至断点（`run_to_breakpoint`）；
//! - 显式交还（`release`）展示结构化交接摘要，明确区分本次读回 PC 与历史 PC（标旧），
//!   明确提示「原任务未通知 / 图片未上传，请手动贴回原聊天续接」并提供一键复制；
//! - 严禁自动恢复 CPU、严禁伪造未读回的 PC 或交接事实。

use rune::TextEdit;

use crate::host_source::Json;

/// 交接摘要的固定降级提示（Host 无原任务通知与图片上传能力）。
pub(crate) const HANDOFF_DELIVERY_NOTICE: &str =
    "原任务未通知 / 图片未上传，请手动贴回原聊天续接";

/// 复制成功提示持续时长（与日志复制提示 2.5s 同口径）。
pub(crate) const HANDOFF_COPY_TTL_SECS: f64 = 2.5;

/// `shell.debug.takeover` 扩展参数（全部可选，缺省不序列化）。
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct DebugTakeoverOptions {
    pub handoff_id: Option<String>,
    pub measurement_point: Option<String>,
    pub measurement_intent: Option<String>,
    pub address: Option<String>,
    pub length: Option<u8>,
    pub wait_timeout_ms: Option<u32>,
}

/// 历史 PC 记录（与本次读回 PC 严格分列，永远标旧）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct HistoricalPcInfo {
    pub pc: String,
    pub stale: bool,
    pub superseded: bool,
    pub source: String,
    pub reason: Option<String>,
}

/// 断点摘要条目（用于临时断点台账与交还清理差异展示）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct BreakpointItem {
    pub handle: String,
    pub address: String,
    pub length: Option<u64>,
    pub temporary: bool,
}

impl BreakpointItem {
    pub(crate) fn compact_label(&self) -> String {
        let addr = if self.address.is_empty() { "地址未知" } else { self.address.as_str() };
        match (self.handle.is_empty(), self.length) {
            (false, Some(len)) => format!("{}@{}({len}B)", self.handle, addr),
            (false, None) => format!("{}@{}", self.handle, addr),
            (true, Some(len)) => format!("{addr}({len}B)"),
            (true, None) => addr.to_string(),
        }
    }
}

/// 交还时 Host 返回的临时断点清理差异。
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub(crate) struct BreakpointDiff {
    pub added: Vec<BreakpointItem>,
    pub removed: Vec<BreakpointItem>,
    pub preserved: Vec<BreakpointItem>,
    pub remaining_temporary: Vec<BreakpointItem>,
    pub added_count: u64,
    pub removed_count: u64,
    pub preserved_count: u64,
    pub remaining_temporary_count: u64,
    pub changed: bool,
    pub preserved_original: bool,
}

impl BreakpointDiff {
    pub(crate) fn summary_line(&self) -> String {
        format!(
            "新增 {} · 已清 {} · 残留临时 {} · 原断点保留 {}",
            self.added_count,
            self.removed_count,
            self.remaining_temporary_count,
            self.preserved_count,
        )
    }

    pub(crate) fn detail_line(&self) -> Option<String> {
        let mut parts: Vec<String> = Vec::new();
        if !self.removed.is_empty() {
            let items: Vec<String> = self.removed.iter().map(BreakpointItem::compact_label).collect();
            parts.push(format!("已清临时：{}", items.join(", ")));
        }
        if !self.remaining_temporary.is_empty() {
            let items: Vec<String> = self
                .remaining_temporary
                .iter()
                .map(BreakpointItem::compact_label)
                .collect();
            parts.push(format!("残留临时：{}", items.join(", ")));
        }
        if !self.preserved.is_empty() {
            let items: Vec<String> = self.preserved.iter().map(BreakpointItem::compact_label).collect();
            parts.push(format!("原断点保留：{}", items.join(", ")));
        }
        if parts.is_empty() {
            None
        } else {
            Some(parts.join("；"))
        }
    }
}

/// 显式交还（`release`）返回的结构化交接摘要。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DebugHandoffSummary {
    pub handoff_id: String,
    pub session_id: String,
    pub generation: u64,
    pub stop_id: Option<String>,
    pub cpu_state: String,
    pub cpu_halted: bool,
    pub cpu_stale: bool,
    pub cpu_source: String,
    pub cpu_reason: Option<String>,
    /// 本次成功回读的 halted PC；离线/读回失败/运行中必须为 `None`，绝不以历史 PC 替代。
    pub pc: Option<String>,
    pub pc_unavailable: bool,
    pub historical_pc: Option<HistoricalPcInfo>,
    pub stop_reason: Option<String>,
    pub hit_handle: Option<String>,
    pub hit_address: Option<String>,
    pub hit_temporary: bool,
    pub breakpoint_diff: BreakpointDiff,
    pub measurement_point: Option<String>,
    pub measurement_intent: Option<String>,
    pub agent_task_notified: bool,
    pub image_uploaded: bool,
    pub delivery_message: String,
    pub manual_paste_back_required: bool,
    pub manual_continuation_required: bool,
    pub readback_ok: bool,
    pub readback_reason: Option<String>,
}

/// 交接摘要对当前 CPU 状态的统一裁决（顶部状态芯片与正文 CPU 字段共用同一判据）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HandoffCpuVerdict {
    /// 本次回读成功且新鲜确认 CPU 处于 halted。
    ConfirmedHalted,
    /// 本次回读成功且新鲜确认 CPU 处于非 halted（如 running）。
    ConfirmedOther,
    /// CPU 状态陈旧、未知或本次 readback 失败，当前状态未确认。
    Unconfirmed,
}

impl DebugHandoffSummary {
    pub(crate) fn matches(&self, session_id: &str, generation: u64) -> bool {
        self.session_id == session_id && self.generation == generation
    }

    pub(crate) fn cpu_verdict(&self) -> HandoffCpuVerdict {
        if self.cpu_stale
            || !self.readback_ok
            || self.cpu_state.is_empty()
            || self.cpu_state == "unknown"
        {
            HandoffCpuVerdict::Unconfirmed
        } else if self.cpu_halted || self.cpu_state == "halted" {
            HandoffCpuVerdict::ConfirmedHalted
        } else {
            HandoffCpuVerdict::ConfirmedOther
        }
    }

    /// 交接摘要顶部状态芯片文案（与 `cpu_display` 共用 `cpu_verdict`，绝不互相矛盾）。
    pub(crate) fn status_badge_label(&self) -> &'static str {
        match self.cpu_verdict() {
            HandoffCpuVerdict::ConfirmedHalted => "CPU 保持 halted · 未自动恢复",
            HandoffCpuVerdict::ConfirmedOther => "已交还 · 未自动恢复",
            HandoffCpuVerdict::Unconfirmed => "已交还 · CPU 状态未确认 · 未自动恢复",
        }
    }

    pub(crate) fn cpu_display(&self) -> String {
        match self.cpu_verdict() {
            HandoffCpuVerdict::ConfirmedHalted => "halted（已暂停，未自动恢复）".to_string(),
            HandoffCpuVerdict::ConfirmedOther => self.cpu_state.clone(),
            HandoffCpuVerdict::Unconfirmed => {
                let reason = self
                    .cpu_reason
                    .as_deref()
                    .or(self.readback_reason.as_deref());
                if self.cpu_stale {
                    match reason {
                        Some(reason) => format!("未知 · 陈旧（{reason}）"),
                        None => "未知 · 陈旧".to_string(),
                    }
                } else if !self.readback_ok {
                    match reason {
                        Some(reason) => format!("未知 · 未确认（{reason}）"),
                        None => "未知 · 未确认".to_string(),
                    }
                } else {
                    "未知".to_string()
                }
            }
        }
    }

    pub(crate) fn current_pc_display(&self) -> String {
        match self.pc.as_deref() {
            Some(pc) => pc.to_string(),
            None if self.pc_unavailable => "无（halted 未读回 PC）".to_string(),
            None if !self.readback_ok => match self.readback_reason.as_deref() {
                Some(reason) => format!("无（本次未读回：{reason}）"),
                None => "无（本次未读回）".to_string(),
            },
            None => "无（本次未读回）".to_string(),
        }
    }

    pub(crate) fn historical_pc_display(&self) -> Option<String> {
        let hist = self.historical_pc.as_ref()?;
        let status = if hist.superseded {
            "旧 · 已被本次读回替代"
        } else {
            "旧 · 仅历史记录，非本次读回"
        };
        Some(format!("{}（{}）", hist.pc, status))
    }

    pub(crate) fn stop_reason_display(&self) -> String {
        let base = self.stop_reason.as_deref().unwrap_or("无");
        match (self.hit_handle.as_deref(), self.hit_address.as_deref()) {
            (Some(handle), Some(addr)) => {
                let kind = if self.hit_temporary { "临时断点" } else { "原断点" };
                format!("{base} · 命中 {handle}@{addr}（{kind}）")
            }
            (None, Some(addr)) => format!("{base} · 命中 {addr}"),
            (Some(handle), None) => format!("{base} · 命中 {handle}"),
            (None, None) => base.to_string(),
        }
    }

    /// 供一键复制贴回原聊天的结构化交接摘要文本。
    pub(crate) fn format_clipboard_text(&self) -> String {
        let mut lines = vec![
            "[Skylight 调试交接摘要]".to_string(),
            format!("handoffId: {}", self.handoff_id),
            format!(
                "sessionId: {} | generation: {} | stopId: {}",
                self.session_id,
                self.generation,
                self.stop_id.as_deref().unwrap_or("无"),
            ),
            format!("CPU: {}", self.cpu_display()),
            format!("当前 PC: {}", self.current_pc_display()),
        ];
        if let Some(hist) = self.historical_pc_display() {
            lines.push(format!("历史 PC（旧）: {hist}"));
        }
        lines.push(format!("停止原因: {}", self.stop_reason_display()));
        lines.push(format!("临时断点清理差异: {}", self.breakpoint_diff.summary_line()));
        if let Some(detail) = self.breakpoint_diff.detail_line() {
            lines.push(format!("断点明细: {detail}"));
        }
        lines.push(format!(
            "测点: {}",
            self.measurement_point.as_deref().unwrap_or("未填写")
        ));
        lines.push(format!(
            "测量意图: {}",
            self.measurement_intent.as_deref().unwrap_or("未填写")
        ));
        lines.push(format!(
            "送达状态: agentTaskNotified={} | imageUploaded={}",
            self.agent_task_notified, self.image_uploaded
        ));
        lines.push(format!("交接提示: {HANDOFF_DELIVERY_NOTICE}"));
        if !self.delivery_message.trim().is_empty()
            && self.delivery_message.trim() != HANDOFF_DELIVERY_NOTICE
        {
            lines.push(format!("说明: {}", self.delivery_message.trim()));
        }
        lines.join("\n")
    }
}

/// 接管期最近一次受控动作的结果投影（`breakpoint_temp_set` / `step` / `run_to_breakpoint` 等）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DebugActionResult {
    pub op: String,
    pub summary: String,
    pub stop_id: Option<String>,
    pub stop_reason: Option<String>,
    pub pc: Option<String>,
    pub before_pc: Option<String>,
    pub after_pc: Option<String>,
    pub hit_handle: Option<String>,
    pub hit_address: Option<String>,
    pub hit_temporary: bool,
    pub reached_target: Option<bool>,
    pub already_set: Option<bool>,
    pub temporary_count: Option<u64>,
    pub original_count: Option<u64>,
}

/// 绑定到单个 `(session_id, generation)` 的接管期本地台账（不含乐观状态，只存 Host 读回）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DebugTakeoverSessionState {
    pub session_id: String,
    pub generation: u64,
    pub temp_breakpoints: Vec<BreakpointItem>,
    pub temporary_count: u64,
    pub original_count: Option<u64>,
    pub last_action: Option<DebugActionResult>,
}

impl DebugTakeoverSessionState {
    pub(crate) fn new(session_id: String, generation: u64) -> Self {
        Self {
            session_id,
            generation,
            temp_breakpoints: Vec::new(),
            temporary_count: 0,
            original_count: None,
            last_action: None,
        }
    }

    pub(crate) fn matches(&self, session_id: &str, generation: u64) -> bool {
        self.session_id == session_id && self.generation == generation
    }

    pub(crate) fn upsert_temp_breakpoint(&mut self, item: BreakpointItem) {
        if let Some(existing) = self
            .temp_breakpoints
            .iter_mut()
            .find(|bp| (!item.handle.is_empty() && bp.handle == item.handle) || bp.address == item.address)
        {
            *existing = item;
        } else {
            self.temp_breakpoints.push(item);
        }
        self.temporary_count = self.temporary_count.max(self.temp_breakpoints.len() as u64);
    }
}

/// 本地多调试目标缓存条目上限（与 Host `handoffArchive` 的 64 条同口径，保证有界）。
pub(crate) const TAKEOVER_CACHE_LIMIT: usize = 64;

/// 多调试目标隔离键：会话 + 代次 + 该轮接管 ID（Host `handoffId`）。
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct DebugTakeoverKey {
    pub session_id: String,
    pub generation: u64,
    pub handoff_id: Option<String>,
}

impl DebugTakeoverKey {
    pub(crate) fn new(session_id: impl Into<String>, generation: u64, handoff_id: Option<String>) -> Self {
        Self { session_id: session_id.into(), generation, handoff_id }
    }

    pub(crate) fn for_handoff(summary: &DebugHandoffSummary) -> Self {
        Self::new(summary.session_id.clone(), summary.generation, Some(summary.handoff_id.clone()))
    }

    fn matches_session_generation(&self, session_id: &str, generation: Option<u64>) -> bool {
        self.session_id == session_id && generation.is_none_or(|g| self.generation == g)
    }
}

/// 单个接管目标的断点输入草稿（地址/长度/超时按目标隔离）。
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct DebugTakeoverBpDraft {
    pub address: TextEdit,
    pub length: u8,
    pub wait_timeout_ms: TextEdit,
}

impl Default for DebugTakeoverBpDraft {
    fn default() -> Self {
        Self {
            address: TextEdit::new(""),
            length: 4,
            wait_timeout_ms: TextEdit::new(""),
        }
    }
}

/// 单个已交还交接摘要（复制提示随摘要独立保存）。
#[derive(Clone, Debug)]
pub(crate) struct DebugHandoffSlot {
    pub summary: DebugHandoffSummary,
    pub copied_until: f64,
}

fn trim_keyed_cache<K: Ord + Clone, V>(map: &mut std::collections::BTreeMap<K, V>, keep: &K) {
    while map.len() > TAKEOVER_CACHE_LIMIT {
        let Some(oldest) = map.keys().find(|key| *key != keep).cloned() else {
            break;
        };
        map.remove(&oldest);
    }
}

/// 挂在 `State` 上的调试接管交互面板状态。
#[derive(Clone, Debug)]
pub(crate) struct DebugTakeoverPanel {
    pub measurement_point: TextEdit,
    pub measurement_intent: TextEdit,
    bp_drafts: std::collections::BTreeMap<DebugTakeoverKey, DebugTakeoverBpDraft>,
    ledgers: std::collections::BTreeMap<DebugTakeoverKey, DebugTakeoverSessionState>,
    handoffs: Vec<(DebugTakeoverKey, DebugHandoffSlot)>,
}

impl Default for DebugTakeoverPanel {
    fn default() -> Self {
        Self {
            measurement_point: TextEdit::new(""),
            measurement_intent: TextEdit::new(""),
            bp_drafts: std::collections::BTreeMap::new(),
            ledgers: std::collections::BTreeMap::new(),
            handoffs: Vec::new(),
        }
    }
}

impl DebugTakeoverPanel {
    pub(crate) fn reset_acquire_draft(&mut self) {
        self.measurement_point = TextEdit::new("");
        self.measurement_intent = TextEdit::new("");
    }

    pub(crate) fn bp_draft(&self, key: &DebugTakeoverKey) -> DebugTakeoverBpDraft {
        self.bp_drafts.get(key).cloned().unwrap_or_default()
    }

    pub(crate) fn bp_draft_mut(&mut self, key: &DebugTakeoverKey) -> &mut DebugTakeoverBpDraft {
        if !self.bp_drafts.contains_key(key) {
            self.bp_drafts.insert(key.clone(), DebugTakeoverBpDraft::default());
            trim_keyed_cache(&mut self.bp_drafts, key);
        }
        self.bp_drafts.get_mut(key).expect("inserted bp draft")
    }

    pub(crate) fn toggle_bp_length_for(&mut self, key: &DebugTakeoverKey) {
        let draft = self.bp_draft_mut(key);
        draft.length = if draft.length == 2 { 4 } else { 2 };
    }

    pub(crate) fn clear_bp_drafts_for(&mut self, session_id: &str, generation: Option<u64>) {
        self.bp_drafts
            .retain(|key, _| !key.matches_session_generation(session_id, generation));
    }

    pub(crate) fn clear_bp_draft_for_key(&mut self, key: &DebugTakeoverKey) {
        self.bp_drafts.remove(key);
    }

    pub(crate) fn ledger_for(&self, key: &DebugTakeoverKey) -> Option<&DebugTakeoverSessionState> {
        self.ledgers.get(key)
    }

    pub(crate) fn ensure_ledger(&mut self, key: &DebugTakeoverKey) -> &mut DebugTakeoverSessionState {
        if !self.ledgers.contains_key(key) {
            self.ledgers.insert(
                key.clone(),
                DebugTakeoverSessionState::new(key.session_id.clone(), key.generation),
            );
            trim_keyed_cache(&mut self.ledgers, key);
        }
        self.ledgers.get_mut(key).expect("inserted ledger")
    }

    pub(crate) fn clear_session_state_for(&mut self, session_id: &str, generation: Option<u64>) {
        self.ledgers
            .retain(|key, _| !key.matches_session_generation(session_id, generation));
    }

    pub(crate) fn clear_session_state_for_key(&mut self, key: &DebugTakeoverKey) {
        self.ledgers.remove(key);
    }

    /// 保存一条交接摘要；按会话/代次/接管 ID 独立保存，复制状态不跨摘要共享。
    pub(crate) fn put_handoff(&mut self, summary: DebugHandoffSummary) {
        let key = DebugTakeoverKey::for_handoff(&summary);
        self.handoffs.retain(|(existing, _)| existing != &key);
        self.handoffs.push((
            key,
            DebugHandoffSlot { summary, copied_until: 0.0 },
        ));
        while self.handoffs.len() > TAKEOVER_CACHE_LIMIT {
            self.handoffs.remove(0);
        }
    }

    /// 当前选中目标对应的最新一条交接摘要。
    pub(crate) fn handoff_slot(
        &self,
        session_id: &str,
        generation: u64,
    ) -> Option<(&DebugTakeoverKey, &DebugHandoffSlot)> {
        self.handoffs
            .iter()
            .rev()
            .find(|(key, _)| key.session_id == session_id && key.generation == generation)
            .map(|(key, slot)| (key, slot))
    }

    pub(crate) fn mark_handoff_copied(&mut self, key: &DebugTakeoverKey, until: f64) {
        if let Some((_, slot)) = self.handoffs.iter_mut().find(|(existing, _)| existing == key) {
            slot.copied_until = until;
        }
    }

    pub(crate) fn dismiss_handoff_selected(&mut self, session_id: &str, generation: u64) -> bool {
        if let Some(index) = self
            .handoffs
            .iter()
            .rposition(|(key, _)| key.session_id == session_id && key.generation == generation)
        {
            self.handoffs.remove(index);
            true
        } else {
            false
        }
    }

    /// 清理到期的复制提示并返回（是否有变化，下一个到期时刻）。
    pub(crate) fn expire_handoff_copy(&mut self, now: f64) -> (bool, Option<f64>) {
        let mut changed = false;
        let mut next = None;
        for (_, slot) in self.handoffs.iter_mut() {
            if slot.copied_until > 0.0 {
                if now >= slot.copied_until {
                    slot.copied_until = 0.0;
                    changed = true;
                } else {
                    next = Some(next.map_or(slot.copied_until, |value: f64| value.min(slot.copied_until)));
                }
            }
        }
        (changed, next)
    }

    pub(crate) fn clear_handoff_for(&mut self, session_id: &str, generation: Option<u64>) {
        self.handoffs
            .retain(|(key, _)| !key.matches_session_generation(session_id, generation));
    }

    pub(crate) fn clear_handoff_for_key(&mut self, key: &DebugTakeoverKey) {
        self.handoffs.retain(|(existing, _)| existing != key);
    }

    pub(crate) fn invalidate_mismatched_generation(&mut self, session_id: &str, live_generation: u64) {
        let stale = |key: &DebugTakeoverKey| key.session_id == session_id && key.generation != live_generation;
        self.bp_drafts.retain(|key, _| !stale(key));
        self.ledgers.retain(|key, _| !stale(key));
        self.handoffs.retain(|(key, _)| !stale(key));
    }

    pub(crate) fn retain_sessions(&mut self, present: impl Fn(&str) -> bool) {
        self.bp_drafts.retain(|key, _| present(&key.session_id));
        self.ledgers.retain(|key, _| present(&key.session_id));
        self.handoffs.retain(|(key, _)| present(&key.session_id));
    }
}

// ────────────────────────────── 本地参数校验 ──────────────────────────────

pub(crate) fn trimmed_opt(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 校验并规范化断点十六进制地址（与 Host `breakpointAddressProblem` 同口径：`0x[0-9a-fA-F]+`）。
pub(crate) fn normalize_hex_address(raw: &str) -> Result<String, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("breakpoint-address-invalid");
    }
    let hex = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .ok_or("breakpoint-address-invalid")?;
    if hex.is_empty() || hex.len() > 16 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("breakpoint-address-invalid");
    }
    let parsed = u64::from_str_radix(hex, 16).map_err(|_| "breakpoint-address-invalid")?;
    // Host 用 Number.isSafeInteger 校验（2^53 - 1）。
    if parsed > ((1u64 << 53) - 1) {
        return Err("breakpoint-address-invalid");
    }
    Ok(format!("0x{}", hex.to_ascii_lowercase()))
}

/// 校验运行至断点等待超时（空串表示沿用 Host 默认；否则必须是 50..=60000 的整数）。
pub(crate) fn parse_wait_timeout_ms(raw: &str) -> Result<Option<u32>, &'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value = trimmed
        .parse::<u32>()
        .map_err(|_| "wait-timeout-invalid")?;
    if !(50..=60_000).contains(&value) {
        return Err("wait-timeout-invalid");
    }
    Ok(Some(value))
}

// ────────────────────────────── Host 响应解析 ──────────────────────────────

fn opt_str(value: &Json, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Json::as_str)
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

fn opt_u64(value: &Json, key: &str) -> Option<u64> {
    value
        .get(key)
        .and_then(Json::as_f64)
        .filter(|number| number.is_finite() && *number >= 0.0)
        .map(|number| number as u64)
}

fn opt_bool(value: &Json, key: &str) -> Option<bool> {
    value.get(key).and_then(Json::as_bool)
}

fn parse_breakpoint_item(value: &Json, default_temporary: bool) -> Option<BreakpointItem> {
    let handle = opt_str(value, "handle").unwrap_or_default();
    let address = opt_str(value, "address").unwrap_or_default();
    if handle.is_empty() && address.is_empty() {
        return None;
    }
    Some(BreakpointItem {
        handle,
        address,
        length: opt_u64(value, "length"),
        temporary: opt_bool(value, "temporary").unwrap_or(default_temporary),
    })
}

fn parse_breakpoint_list(value: Option<&Json>, default_temporary: bool) -> Vec<BreakpointItem> {
    value
        .and_then(Json::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| parse_breakpoint_item(item, default_temporary))
                .collect()
        })
        .unwrap_or_default()
}

fn parse_historical_pc(value: Option<&Json>) -> Option<HistoricalPcInfo> {
    let obj = value?;
    let pc = opt_str(obj, "pc")?;
    Some(HistoricalPcInfo {
        pc,
        // 历史 PC 永远标旧，绝不冒充当前读回 PC。
        stale: opt_bool(obj, "stale").unwrap_or(true),
        superseded: opt_bool(obj, "superseded").unwrap_or(false),
        source: opt_str(obj, "source").unwrap_or_else(|| "recorded".to_string()),
        reason: opt_str(obj, "reason"),
    })
}

/// 解析 Host `shell.debug.takeover` `release` 响应里的 `handoff` 结构化交接摘要。
/// 若响应未附带 `handoff` 对象（如旧测试夹具），返回 `None`，绝不伪造摘要。
pub(crate) fn parse_handoff_summary(value: &Json) -> Option<DebugHandoffSummary> {
    let handoff = value.get("handoff")?;
    if !matches!(handoff, Json::Object(_)) {
        return None;
    }
    let handoff_id = opt_str(handoff, "handoffId").or_else(|| opt_str(value, "handoffId"))?;
    let session_id = opt_str(handoff, "sessionId").or_else(|| opt_str(value, "sessionId"))?;
    let generation = opt_u64(handoff, "generation")
        .or_else(|| opt_u64(value, "generation"))
        .unwrap_or(0);
    let stop_obj = handoff.get("stop");
    let stop_id = opt_str(handoff, "stopId")
        .or_else(|| stop_obj.and_then(|stop| opt_str(stop, "stopId")));
    let cpu_obj = handoff.get("cpu");
    let cpu_state = cpu_obj
        .and_then(|cpu| opt_str(cpu, "state"))
        .or_else(|| opt_str(handoff, "cpuState"))
        .unwrap_or_else(|| "unknown".to_string());
    let cpu_stale = cpu_obj.and_then(|cpu| opt_bool(cpu, "stale")).unwrap_or(false);
    let cpu_halted = cpu_obj
        .and_then(|cpu| opt_bool(cpu, "halted"))
        .unwrap_or(cpu_state == "halted");
    let cpu_source = cpu_obj
        .and_then(|cpu| opt_str(cpu, "source"))
        .unwrap_or_else(|| "unknown".to_string());
    let cpu_reason = cpu_obj.and_then(|cpu| opt_str(cpu, "reason"));

    let readback_obj = handoff.get("readback");
    let readback_ok = readback_obj
        .and_then(|rb| opt_bool(rb, "ok"))
        .unwrap_or(!cpu_stale);
    let readback_reason = readback_obj.and_then(|rb| opt_str(rb, "reason"));
    let pc_unavailable = readback_obj
        .and_then(|rb| opt_bool(rb, "pcUnavailable"))
        .unwrap_or(false);
    // 本次 PC 严格取自 handoff.pc / readback.pc，绝不回退到 historicalPc。
    let pc = opt_str(handoff, "pc").or_else(|| readback_obj.and_then(|rb| opt_str(rb, "pc")));
    let historical_pc = parse_historical_pc(
        handoff
            .get("historicalPc")
            .or_else(|| value.get("historicalPc")),
    );

    let hit_obj = handoff.get("hit");
    let stop_reason = opt_str(handoff, "stopReason")
        .or_else(|| stop_obj.and_then(|stop| opt_str(stop, "reason")))
        .or_else(|| hit_obj.and_then(|hit| opt_str(hit, "reason")));
    let hit_handle = hit_obj
        .and_then(|hit| opt_str(hit, "handle"))
        .or_else(|| stop_obj.and_then(|stop| opt_str(stop, "handle")));
    let hit_address = hit_obj
        .and_then(|hit| opt_str(hit, "address"))
        .or_else(|| stop_obj.and_then(|stop| opt_str(stop, "address")));
    let hit_temporary = hit_obj
        .and_then(|hit| opt_bool(hit, "temporary"))
        .or_else(|| stop_obj.and_then(|stop| opt_bool(stop, "temporary")))
        .unwrap_or(false);

    let breakpoint_diff = if let Some(diff) = handoff.get("breakpointDiff") {
        let added = parse_breakpoint_list(
            diff.get("temporaryAdded").or_else(|| diff.get("added")),
            true,
        );
        let removed = parse_breakpoint_list(
            diff.get("temporaryRemoved").or_else(|| diff.get("removed")),
            true,
        );
        let preserved = parse_breakpoint_list(
            diff.get("originalPreserved").or_else(|| diff.get("preserved")),
            false,
        );
        let remaining_temporary = parse_breakpoint_list(diff.get("remainingTemporary"), true);
        let counts = diff.get("counts");
        let added_count = counts
            .and_then(|c| opt_u64(c, "added"))
            .unwrap_or(added.len() as u64);
        let removed_count = counts
            .and_then(|c| opt_u64(c, "removed"))
            .unwrap_or(removed.len() as u64);
        let preserved_count = counts
            .and_then(|c| opt_u64(c, "preserved"))
            .unwrap_or(preserved.len() as u64);
        let remaining_temporary_count = counts
            .and_then(|c| opt_u64(c, "remainingTemporary"))
            .unwrap_or(remaining_temporary.len() as u64);
        BreakpointDiff {
            added,
            removed,
            preserved,
            remaining_temporary,
            added_count,
            removed_count,
            preserved_count,
            remaining_temporary_count,
            changed: opt_bool(diff, "changed").unwrap_or(added_count > 0 || removed_count > 0),
            preserved_original: opt_bool(diff, "preservedOriginal").unwrap_or(true),
        }
    } else {
        BreakpointDiff::default()
    };

    let measurement_obj = handoff.get("measurement");
    let measurement_point = measurement_obj
        .and_then(|m| opt_str(m, "point"))
        .or_else(|| opt_str(handoff, "measurementPoint"))
        .or_else(|| opt_str(value, "measurementPoint"));
    let measurement_intent = measurement_obj
        .and_then(|m| opt_str(m, "intent"))
        .or_else(|| opt_str(handoff, "measurementIntent"))
        .or_else(|| opt_str(value, "measurementIntent"));

    let delivery_obj = handoff
        .get("delivery")
        .or_else(|| value.get("delivery"));
    let agent_task_notified = delivery_obj
        .and_then(|d| opt_bool(d, "agentTaskNotified"))
        .or_else(|| opt_bool(handoff, "agentTaskNotified"))
        .or_else(|| opt_bool(value, "agentTaskNotified"))
        .unwrap_or(false);
    let image_uploaded = delivery_obj
        .and_then(|d| opt_bool(d, "imageUploaded"))
        .or_else(|| opt_bool(handoff, "imageUploaded"))
        .or_else(|| opt_bool(value, "imageUploaded"))
        .unwrap_or(false);
    let manual_paste_back_required = delivery_obj
        .and_then(|d| opt_bool(d, "manualPasteBackRequired"))
        .unwrap_or(true);
    let manual_continuation_required = delivery_obj
        .and_then(|d| opt_bool(d, "manualContinuationRequired"))
        .unwrap_or(true);
    let delivery_message = delivery_obj
        .and_then(|d| opt_str(d, "message"))
        .unwrap_or_else(|| HANDOFF_DELIVERY_NOTICE.to_string());

    Some(DebugHandoffSummary {
        handoff_id,
        session_id,
        generation,
        stop_id,
        cpu_state,
        cpu_halted,
        cpu_stale,
        cpu_source,
        cpu_reason,
        pc,
        pc_unavailable,
        historical_pc,
        stop_reason,
        hit_handle,
        hit_address,
        hit_temporary,
        breakpoint_diff,
        measurement_point,
        measurement_intent,
        agent_task_notified,
        image_uploaded,
        delivery_message,
        manual_paste_back_required,
        manual_continuation_required,
        readback_ok,
        readback_reason,
    })
}

/// 解析接管期控制动作（`breakpoint_temp_set` / `step` / `run_to_breakpoint` 等）的 Host 响应，
/// 返回结果投影以及可能新增/复用的临时断点条目。
pub(crate) fn parse_action_result(
    op: &str,
    value: &Json,
) -> (Option<DebugActionResult>, Option<BreakpointItem>) {
    match op {
        "breakpoint_temp_set" => {
            let handle = opt_str(value, "handle").unwrap_or_default();
            let address = opt_str(value, "address").unwrap_or_default();
            let length = opt_u64(value, "length");
            let already_set = opt_bool(value, "alreadySet").unwrap_or(false);
            let temporary_count = opt_u64(value, "temporaryBreakpoints");
            let original_count = opt_u64(value, "originalBreakpoints");
            let item = if !handle.is_empty() || !address.is_empty() {
                Some(BreakpointItem {
                    handle: handle.clone(),
                    address: address.clone(),
                    length,
                    temporary: opt_bool(value, "temporary").unwrap_or(true),
                })
            } else {
                None
            };
            let label = item
                .as_ref()
                .map(BreakpointItem::compact_label)
                .unwrap_or_else(|| "临时断点".to_string());
            let mut summary = if already_set {
                format!("临时断点已存在 · {label}")
            } else {
                format!("已设临时断点 · {label}")
            };
            if let Some(temp) = temporary_count {
                if let Some(orig) = original_count {
                    summary.push_str(&format!(" · 临时 {temp} / 原断点 {orig}（原断点未改）"));
                } else {
                    summary.push_str(&format!(" · 临时 {temp}"));
                }
            }
            let result = DebugActionResult {
                op: op.to_string(),
                summary,
                stop_id: None,
                stop_reason: None,
                pc: None,
                before_pc: None,
                after_pc: None,
                hit_handle: if handle.is_empty() { None } else { Some(handle) },
                hit_address: if address.is_empty() { None } else { Some(address) },
                hit_temporary: true,
                reached_target: None,
                already_set: Some(already_set),
                temporary_count,
                original_count,
            };
            (Some(result), item)
        }
        "step" => {
            let before_pc = opt_str(value, "beforePc");
            let after_pc = opt_str(value, "afterPc");
            let pc = opt_str(value, "pc").or_else(|| after_pc.clone());
            let stop_id = opt_str(value, "stopId");
            let stop_reason = opt_str(value, "stopReason").or_else(|| Some("step".to_string()));
            let temporary_count = opt_u64(value, "temporaryBreakpoints");
            let pc_part = match (before_pc.as_deref(), pc.as_deref()) {
                (Some(before), Some(after)) => format!("PC {before} -> {after}"),
                (None, Some(after)) => format!("PC {after}"),
                _ => "PC 未知".to_string(),
            };
            let mut summary = format!("单步完成 · {pc_part}");
            if let Some(stop) = stop_id.as_deref() {
                summary.push_str(&format!(" · {stop}"));
            }
            let result = DebugActionResult {
                op: op.to_string(),
                summary,
                stop_id,
                stop_reason,
                pc,
                before_pc,
                after_pc,
                hit_handle: None,
                hit_address: None,
                hit_temporary: false,
                reached_target: None,
                already_set: None,
                temporary_count,
                original_count: None,
            };
            (Some(result), None)
        }
        "run_to_breakpoint" => {
            let pc = opt_str(value, "pc");
            let stop_id = opt_str(value, "stopId");
            let stop_reason = opt_str(value, "stopReason");
            let hit_obj = value.get("hit");
            let hit_handle = hit_obj.and_then(|hit| opt_str(hit, "handle"));
            let hit_address = hit_obj.and_then(|hit| opt_str(hit, "address"));
            let hit_temporary = hit_obj
                .and_then(|hit| opt_bool(hit, "temporary"))
                .unwrap_or(false);
            let reached_target = opt_bool(value, "reachedTarget");
            let temporary_count = opt_u64(value, "temporaryBreakpoints");
            let target_item = value.get("target").and_then(|target| {
                let handle = opt_str(target, "handle").unwrap_or_default();
                let is_temp = opt_bool(target, "temporary")
                    .unwrap_or_else(|| handle.starts_with("tbp-"));
                if is_temp {
                    parse_breakpoint_item(target, true)
                } else {
                    None
                }
            });
            let mut parts = vec![if reached_target == Some(true) {
                "已命中目标断点".to_string()
            } else {
                "运行至断点已停止".to_string()
            }];
            if let Some(pc_val) = pc.as_deref() {
                parts.push(format!("PC {pc_val}"));
            }
            if let Some(stop) = stop_id.as_deref() {
                parts.push(stop.to_string());
            }
            if let (Some(handle), Some(addr)) = (hit_handle.as_deref(), hit_address.as_deref()) {
                let tag = if hit_temporary { "临时" } else { "原断点" };
                parts.push(format!("{handle}@{addr}（{tag}）"));
            }
            let result = DebugActionResult {
                op: op.to_string(),
                summary: parts.join(" · "),
                stop_id,
                stop_reason,
                pc,
                before_pc: None,
                after_pc: None,
                hit_handle,
                hit_address,
                hit_temporary,
                reached_target,
                already_set: None,
                temporary_count,
                original_count: None,
            };
            (Some(result), target_item)
        }
        _ => (None, None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::parse_json;

    #[test]
    fn hex_address_and_wait_timeout_validation_matches_host_contract() {
        assert_eq!(normalize_hex_address("0x403C8AB8"), Ok("0x403c8ab8".to_string()));
        assert_eq!(normalize_hex_address(" 0X403c8ab9 "), Ok("0x403c8ab9".to_string()));
        assert!(normalize_hex_address("").is_err());
        assert!(normalize_hex_address("403c8ab8").is_err());
        assert!(normalize_hex_address("0x").is_err());
        assert!(normalize_hex_address("0xZZZZ").is_err());

        assert_eq!(parse_wait_timeout_ms(""), Ok(None));
        assert_eq!(parse_wait_timeout_ms("  "), Ok(None));
        assert_eq!(parse_wait_timeout_ms("50"), Ok(Some(50)));
        assert_eq!(parse_wait_timeout_ms("60000"), Ok(Some(60_000)));
        assert!(parse_wait_timeout_ms("49").is_err());
        assert!(parse_wait_timeout_ms("60001").is_err());
        assert!(parse_wait_timeout_ms("abc").is_err());
    }

    #[test]
    fn parse_handoff_summary_separates_fresh_pc_from_stale_historical_pc_and_formats_copy() {
        let json = parse_json(r#"{
            "action":"release",
            "takeoverActive":false,
            "handoffId":"handoff-dbg-1-g2-1",
            "handoff":{
                "handoffId":"handoff-dbg-1-g2-1",
                "sessionId":"dbg-1",
                "generation":2,
                "stopId":"stop-5",
                "cpu":{"state":"halted","halted":true,"source":"openocd"},
                "cpuState":"halted",
                "pc":null,
                "historicalPc":{"pc":"0x403c8000","stale":true,"source":"recorded","superseded":false,"reason":"no-fresh-pc-readback"},
                "stopReason":"breakpoint_hit",
                "hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
                "breakpointDiff":{
                    "temporaryAdded":[{"handle":"tbp-1","address":"0x403c8ab8","length":4,"temporary":true}],
                    "temporaryRemoved":[{"handle":"tbp-1","address":"0x403c8ab8","length":4,"temporary":true}],
                    "originalPreserved":[{"handle":"bp-1","address":"0x403c8000","length":4}],
                    "remainingTemporary":[],
                    "changed":true,
                    "preservedOriginal":true,
                    "counts":{"added":1,"removed":1,"preserved":1,"remainingTemporary":0}
                },
                "measurement":{"point":"TP12 / UART_TX","intent":"确认波特率寄存器"},
                "agentTaskNotified":false,
                "imageUploaded":false,
                "delivery":{
                    "agentTaskNotified":false,
                    "imageUploaded":false,
                    "manualPasteBackRequired":true,
                    "manualContinuationRequired":true,
                    "message":"Host 无原 Agent 任务通知与图片上传能力：原 Agent 任务未通知、图片未上传；请人工将本交接摘要与图片贴回原聊天并手动续接原任务。"
                },
                "readback":{"ok":false,"source":"recorded","state":"halted","pc":null,"reason":"link-offline"}
            }
        }"#).expect("handoff json");

        let summary = parse_handoff_summary(&json).expect("parsed handoff");
        assert_eq!(summary.handoff_id, "handoff-dbg-1-g2-1");
        assert_eq!(summary.session_id, "dbg-1");
        assert_eq!(summary.generation, 2);
        assert_eq!(summary.stop_id.as_deref(), Some("stop-5"));
        assert!(summary.cpu_halted);
        assert!(summary.pc.is_none(), "离线未读回时当前 PC 必须为空，不能用历史 PC 顶替");
        let hist = summary.historical_pc.as_ref().expect("historicalPc");
        assert_eq!(hist.pc, "0x403c8000");
        assert!(hist.stale);
        assert!(!hist.superseded);
        assert_eq!(summary.breakpoint_diff.added_count, 1);
        assert_eq!(summary.breakpoint_diff.removed_count, 1);
        assert_eq!(summary.breakpoint_diff.preserved_count, 1);
        assert_eq!(summary.breakpoint_diff.remaining_temporary_count, 0);
        assert_eq!(summary.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(summary.measurement_intent.as_deref(), Some("确认波特率寄存器"));
        assert!(!summary.agent_task_notified);
        assert!(!summary.image_uploaded);

        let copied = summary.format_clipboard_text();
        for expected in [
            "handoffId: handoff-dbg-1-g2-1",
            "sessionId: dbg-1 | generation: 2 | stopId: stop-5",
            "当前 PC: 无（本次未读回：link-offline）",
            "历史 PC（旧）: 0x403c8000（旧 · 仅历史记录，非本次读回）",
            "停止原因: breakpoint_hit · 命中 tbp-1@0x403c8ab8（临时断点）",
            "新增 1 · 已清 1 · 残留临时 0 · 原断点保留 1",
            "测点: TP12 / UART_TX",
            "测量意图: 确认波特率寄存器",
            HANDOFF_DELIVERY_NOTICE,
        ] {
            assert!(copied.contains(expected), "copied text missing {expected}:\n{copied}");
        }
    }

    #[test]
    fn parse_action_result_maps_temp_breakpoint_step_and_run_to_breakpoint() {
        let bp_json = parse_json(r#"{
            "action":"breakpoint_temp_set",
            "handle":"tbp-1",
            "address":"0x403c8ab8",
            "length":4,
            "temporary":true,
            "alreadySet":false,
            "temporaryBreakpoints":1,
            "originalBreakpoints":2
        }"#).expect("bp json");
        let (res, item) = parse_action_result("breakpoint_temp_set", &bp_json);
        let res = res.expect("bp result");
        let item = item.expect("bp item");
        assert_eq!(item.handle, "tbp-1");
        assert_eq!(item.address, "0x403c8ab8");
        assert_eq!(item.length, Some(4));
        assert!(res.summary.contains("tbp-1@0x403c8ab8(4B)"));
        assert!(res.summary.contains("临时 1 / 原断点 2"));

        let step_json = parse_json(r#"{
            "action":"step",
            "beforePc":"0x403c8ab8",
            "afterPc":"0x403c8abb",
            "pc":"0x403c8abb",
            "stopId":"stop-8",
            "stopReason":"step",
            "temporaryBreakpoints":1
        }"#).expect("step json");
        let (res, item) = parse_action_result("step", &step_json);
        assert!(item.is_none());
        let res = res.expect("step result");
        assert_eq!(res.stop_id.as_deref(), Some("stop-8"));
        assert!(res.summary.contains("0x403c8ab8 -> 0x403c8abb"));

        let run_json = parse_json(r#"{
            "action":"run_to_breakpoint",
            "pc":"0x403c8ab8",
            "stopId":"stop-9",
            "stopReason":"breakpoint_hit",
            "reachedTarget":true,
            "hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
            "target":{"handle":"tbp-1","address":"0x403c8ab8","length":4},
            "temporaryBreakpoints":1
        }"#).expect("run json");
        let (res, item) = parse_action_result("run_to_breakpoint", &run_json);
        let res = res.expect("run result");
        let item = item.expect("target temp bp");
        assert_eq!(item.handle, "tbp-1");
        assert_eq!(res.reached_target, Some(true));
        assert!(res.summary.contains("已命中目标断点"));
        assert!(res.summary.contains("PC 0x403c8ab8"));
        assert!(res.summary.contains("stop-9"));
    }

    #[test]
    fn handoff_cpu_verdict_and_status_badge_agree_across_stale_unknown_readback_failed_and_fresh() {
        let make = |cpu_state: &str, cpu_halted: bool, cpu_stale: bool, readback_ok: bool| {
            let reason = if cpu_stale || !readback_ok {
                r#","reason":"state-read-failed""#
            } else {
                ""
            };
            let json = parse_json(&format!(
                r#"{{
                    "action":"release","handoffId":"h-1",
                    "handoff":{{
                        "handoffId":"h-1","sessionId":"dbg-1","generation":2,
                        "cpu":{{"state":"{cpu_state}","halted":{cpu_halted},"stale":{cpu_stale}{reason}}},
                        "readback":{{"ok":{readback_ok},"state":"{cpu_state}","pc":null{reason}}},
                        "breakpointDiff":{{"counts":{{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}}
                    }}
                }}"#
            ))
            .expect("handoff json");
            parse_handoff_summary(&json).expect("parsed")
        };

        let fresh_halted = make("halted", true, false, true);
        assert_eq!(fresh_halted.cpu_verdict(), HandoffCpuVerdict::ConfirmedHalted);
        assert_eq!(fresh_halted.status_badge_label(), "CPU 保持 halted · 未自动恢复");
        assert!(fresh_halted.cpu_display().contains("halted"));

        let fresh_running = make("running", false, false, true);
        assert_eq!(fresh_running.cpu_verdict(), HandoffCpuVerdict::ConfirmedOther);
        assert_eq!(fresh_running.status_badge_label(), "已交还 · 未自动恢复");
        assert_eq!(fresh_running.cpu_display(), "running");

        for (label, case) in [
            ("stale", make("halted", true, true, false)),
            ("unknown", make("unknown", false, false, true)),
            ("readback_failed", make("halted", true, false, false)),
        ] {
            assert_eq!(case.cpu_verdict(), HandoffCpuVerdict::Unconfirmed, "{label}");
            assert_eq!(
                case.status_badge_label(),
                "已交还 · CPU 状态未确认 · 未自动恢复",
                "{label}"
            );
            assert!(
                !case.status_badge_label().contains("CPU 保持 halted"),
                "{label}: 不得宣称 CPU 保持 halted"
            );
            assert!(case.cpu_display().starts_with("未知"), "{label}: {}", case.cpu_display());
        }
    }

    fn handoff_summary_fixture(session_id: &str, generation: u64, handoff_id: &str) -> DebugHandoffSummary {
        let json = parse_json(&format!(
            r#"{{
                "action":"release","handoffId":"{handoff_id}",
                "handoff":{{
                    "handoffId":"{handoff_id}","sessionId":"{session_id}","generation":{generation},
                    "cpu":{{"state":"halted","halted":true}},
                    "measurement":{{"point":"P","intent":"I"}},
                    "breakpointDiff":{{"counts":{{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}}
                }}
            }}"#
        ))
        .expect("handoff json");
        parse_handoff_summary(&json).expect("handoff summary")
    }

    #[test]
    fn panel_isolates_target_drafts_ledgers_and_handoffs_and_bounds_cache() {
        let mut panel = DebugTakeoverPanel::default();
        let a = DebugTakeoverKey::new("dbg-a", 2, Some("handoff-a-g2".into()));
        let b = DebugTakeoverKey::new("dbg-b", 2, Some("handoff-b-g2".into()));
        {
            let draft = panel.bp_draft_mut(&a);
            draft.address = TextEdit::new("0x403c8ab8");
            draft.length = 2;
            draft.wait_timeout_ms = TextEdit::new("1500");
        }
        assert_eq!(panel.bp_draft(&a).address.text, "0x403c8ab8");
        let fresh_b = panel.bp_draft(&b);
        assert_eq!(fresh_b.address.text, "", "B 草稿地址独立为空");
        assert_eq!(fresh_b.length, 4, "B 草稿长度独立默认 4");
        assert_eq!(fresh_b.wait_timeout_ms.text, "", "B 草稿超时独立为空");
        panel.toggle_bp_length_for(&b);
        panel.toggle_bp_length_for(&b);
        assert_eq!(panel.bp_draft(&a).length, 2, "切换 B 长度不得改 A");
        assert_eq!(panel.bp_draft(&b).length, 4);

        panel.ensure_ledger(&a).temporary_count = 1;
        panel.ensure_ledger(&b).temporary_count = 2;
        assert_eq!(panel.ledger_for(&a).map(|st| st.temporary_count), Some(1));
        assert_eq!(panel.ledger_for(&b).map(|st| st.temporary_count), Some(2));
        panel.clear_session_state_for("dbg-a", Some(2));
        assert!(panel.ledger_for(&a).is_none(), "只清 A 台账");
        assert!(panel.ledger_for(&b).is_some(), "B 台账保留");

        panel.put_handoff(handoff_summary_fixture("dbg-a", 2, "handoff-a-g2"));
        panel.put_handoff(handoff_summary_fixture("dbg-b", 2, "handoff-b-g2"));
        let key_a = panel.handoff_slot("dbg-a", 2).expect("A summary").0.clone();
        let key_b = panel.handoff_slot("dbg-b", 2).expect("B summary").0.clone();
        panel.mark_handoff_copied(&key_a, 2.5);
        assert_eq!(panel.handoff_slot("dbg-a", 2).expect("A").1.copied_until, 2.5);
        assert_eq!(panel.handoff_slot("dbg-b", 2).expect("B").1.copied_until, 0.0, "复制状态不串");
        assert!(panel.dismiss_handoff_selected("dbg-b", 2));
        assert!(panel.handoff_slot("dbg-b", 2).is_none(), "只收起 B 摘要");
        assert!(panel.handoff_slot("dbg-a", 2).is_some(), "A 摘要保留");
        assert!(panel.handoff_slot("dbg-a", 2).expect("A").0 == &key_a);
        let _ = key_b;
        let (changed, next) = panel.expire_handoff_copy(3.0);
        assert!(changed, "到期复制提示应清除");
        assert_eq!(next, None);
        assert_eq!(panel.handoff_slot("dbg-a", 2).expect("A").1.copied_until, 0.0);

        // 本地缓存有界：超出上限后仍保留最新写入项，且各缓存不超过上限。
        let mut latest = None;
        for index in 0..(TAKEOVER_CACHE_LIMIT + 12) {
            let key = DebugTakeoverKey::new(
                format!("board-{index}"),
                1,
                Some(format!("handoff-{index}")),
            );
            panel.bp_draft_mut(&key).address = TextEdit::new(format!("0x{index:x}"));
            panel.ensure_ledger(&key).temporary_count = index as u64;
            panel.put_handoff(handoff_summary_fixture(
                &format!("board-{index}"),
                1,
                &format!("handoff-{index}"),
            ));
            latest = Some(key);
        }
        assert!(panel.bp_drafts.len() <= TAKEOVER_CACHE_LIMIT);
        assert!(panel.ledgers.len() <= TAKEOVER_CACHE_LIMIT);
        assert!(panel.handoffs.len() <= TAKEOVER_CACHE_LIMIT);
        let latest = latest.expect("latest key");
        assert!(panel.bp_drafts.contains_key(&latest), "最新草稿不被自身写入淘汰");
        assert!(panel.ledgers.contains_key(&latest), "最新台账不被自身写入淘汰");
        assert!(panel.handoff_slot(&latest.session_id, 1).is_some(), "最新摘要保留");
    }
}
