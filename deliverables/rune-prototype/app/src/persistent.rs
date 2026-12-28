//! PR-3：持久会话视觉阶段——Rune 侧栏对象/主题模型、右栏按轮时间线、懒加载与恢复。
//!
//! 数据面只读：`sessions.persistent.rounds` 分页读取轮次摘要（最新在前），
//! `sessions.persistent.timeline` 按轮懒加载事件 + 原始归档 NDJSON（base64）。
//! 原始终端流在导出/渲染层转成原生 ANSI span（非整图、非审批 UI）。

use std::collections::{HashMap, VecDeque};
use std::rc::Rc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use rune::{Color, Curve, Easing, El, GrowthSpec, ScrollSpec, Span, col, el, row, text};

use crate::host_source::{
    self, HostCommand, Json, LogEntry, LogStatus, LogStreamState, PersistentGap, PersistentRoundsPage,
    PersistentRoundSummary, PersistentTimeline, PersistentTimelineEvent, RpcFailure, SessionInfo,
};
use crate::rows::ansi_span_color;
use crate::tokens;
use crate::State;

pub(crate) const ROUNDS_PAGE: u64 = 20;
/// Host `sessions.persistent.rounds` 单页上限（1..200）。
const MAX_ROUNDS_PAGE: u64 = 200;
pub(crate) const EVENTS_PAGE: u64 = 200;
pub(crate) const ARCHIVE_PAGE_BYTES: u64 = 64 * 1024;
const MAX_LIVE_LINES: usize = 5000;
/// 淘汰缺口可核验行身份的有界证据容量；超出后明确累计为未核实缺口，不静默丢失。
const MAX_TRACKED_MISSING: usize = MAX_LIVE_LINES;
/// `archive_consumed` 消费账本条目上限；超出后按最旧消费顺序回收，避免长会话无界增长。
const MAX_ARCHIVE_CONSUMED_ENTRIES: usize = MAX_TRACKED_MISSING;
const ROW_HEIGHT: f32 = 30.0;

/// 窄窗阈值（逻辑像素）：低于此宽度侧栏改为覆盖抽屉。
pub(crate) const NARROW_BREAKPOINT: f32 = 960.0;

pub(crate) fn is_narrow(width: f32) -> bool {
    width.is_finite() && width < NARROW_BREAKPOINT
}

/// 主题状态：与“选中”完全分离（选中只影响行底色/描边，不改变状态点与状态文字）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TopicStatusKind {
    Active,
    Opening,
    Interrupted,
    Error,
    Offline,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct TopicStatus {
    pub kind: TopicStatusKind,
    pub label: String,
}

pub(crate) fn topic_status(session: &SessionInfo) -> TopicStatus {
    let label = if session.state == "opening" || session.state == "connecting" || session.state == "reconnecting" {
        TopicStatusKind::Opening
    } else if session.state == "error" || session.state == "ambiguous" {
        TopicStatusKind::Error
    } else if session.interrupted || session.state == "interrupted" {
        TopicStatusKind::Interrupted
    } else if session.online() {
        TopicStatusKind::Active
    } else {
        TopicStatusKind::Offline
    };
    let text = match label {
        TopicStatusKind::Active => "进行中",
        TopicStatusKind::Opening => "打开中",
        TopicStatusKind::Interrupted => "已中断",
        TopicStatusKind::Error => "异常",
        TopicStatusKind::Offline => "",
    };
    TopicStatus { kind: label, label: text.to_string() }
}

pub(crate) fn status_dot_color(kind: TopicStatusKind, t: &tokens::Tokens) -> Color {
    match kind {
        TopicStatusKind::Active => t.success,
        TopicStatusKind::Opening => t.warn,
        TopicStatusKind::Interrupted => t.warn,
        TopicStatusKind::Error => t.danger,
        TopicStatusKind::Offline => t.text3,
    }
}

pub(crate) fn status_label_color(kind: TopicStatusKind, t: &tokens::Tokens) -> Color {
    match kind {
        TopicStatusKind::Active => t.shell_success_ink,
        TopicStatusKind::Opening => t.warn_ink,
        TopicStatusKind::Interrupted => t.warn_ink,
        TopicStatusKind::Error => t.danger_ink,
        TopicStatusKind::Offline => t.text3,
    }
}

/// 持久卡（非 debug 且有 devSessionId）使用轮次视图。
pub(crate) fn is_persistent_session(session: &SessionInfo) -> bool {
    !session.is_debug() && !session.dev_session_id.is_empty()
}

pub(crate) fn project_key_of(session: &SessionInfo) -> String {
    if !session.project_key.trim().is_empty() {
        session.project_key.clone()
    } else if !session.project.trim().is_empty() {
        session.project.clone()
    } else {
        crate::projects::UNCATEGORIZED_KEY.to_string()
    }
}

pub(crate) fn object_key_of(session: &SessionInfo) -> String {
    if !session.object_key.trim().is_empty() {
        return session.object_key.clone();
    }
    let name = object_label(session);
    format!("{}:{}", session.session_type, name)
}

pub(crate) fn object_label(session: &SessionInfo) -> String {
    if !session.object_name.trim().is_empty() {
        return session.object_name.clone();
    }
    if session.session_type == "ssh" {
        if !session.user.is_empty() && !session.host.is_empty() {
            return format!("{}@{}", session.user, session.host);
        }
        if !session.host.is_empty() {
            return session.host.clone();
        }
    }
    if !session.path.trim().is_empty() {
        return session.path.clone();
    }
    if !session.name.trim().is_empty() {
        return session.name.clone();
    }
    "未命名对象".to_string()
}

/// 对象行右侧端点提示：串口 COM 路径、SSH、或通道类型。
pub(crate) fn object_endpoint_hint(session: &SessionInfo) -> String {
    match session.session_type.as_str() {
        "ssh" => "SSH".to_string(),
        "debug" => "DEBUG".to_string(),
        _ => {
            if !session.path.trim().is_empty() {
                session.path.trim().to_string()
            } else if session.baud > 0 {
                session.baud.to_string()
            } else {
                "串口".to_string()
            }
        }
    }
}

/// 主题展示名：命名主题用 topicName；默认主题显示「默认会话」。
pub(crate) fn topic_label(session: &SessionInfo) -> String {
    if !session.topic_name.trim().is_empty() {
        return session.topic_name.trim().to_string();
    }
    if session.is_default {
        return "默认会话".to_string();
    }
    if !session.name.trim().is_empty() {
        return session.name.trim().to_string();
    }
    if !session.dev_session_id.is_empty() {
        return session.dev_session_id.clone();
    }
    session.title()
}

pub(crate) fn topic_match_text(session: &SessionInfo) -> String {
    format!(
        "{} {} {} {} {} {} {} {}",
        topic_label(session),
        session.title(),
        session.name,
        session.topic_name,
        session.topic_id,
        session.dev_session_id,
        object_label(session),
        session.endpoint()
    )
    .to_lowercase()
}

pub(crate) fn object_match_text(sessions: &[&SessionInfo]) -> String {
    let mut out = String::new();
    if let Some(first) = sessions.first() {
        out.push_str(&object_label(first));
        out.push(' ');
        out.push_str(&object_endpoint_hint(first));
        out.push(' ');
        out.push_str(&first.object_key);
        out.push(' ');
        out.push_str(&first.path);
        out.push(' ');
        out.push_str(&first.session_type);
        out.push(' ');
        if !first.agent.is_empty() {
            out.push_str(&first.agent);
            out.push(' ');
        }
    }
    out.to_lowercase()
}

fn now_epoch_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as f64)
        .unwrap_or(0.0)
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = y - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = m as i64;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_since_epoch(ms: f64) -> i64 {
    (ms.floor() as i64).div_euclid(86_400_000)
}

fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    (y + i64::from(m <= 2), m as u32, d as u32)
}

/// 当前应用所在时区在给定 UTC 毫秒时间点的偏移（含 DST），配合可注入偏移的纯函数稳定测试。
/// Unix 直接复用 libc 的平台 `tm`/`time_t` 定义，避免手写结构体随 libc/ABI 漂移。
#[cfg(unix)]
fn system_offset_ms(ms: f64) -> i64 {
    let secs = (ms / 1000.0).floor() as libc::time_t;
    unsafe {
        use std::sync::Once;
        static TZSET: Once = Once::new();
        TZSET.call_once(|| libc::tzset());
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&secs, &mut tm).is_null() {
            return 0;
        }
        let local_days = days_from_civil(
            tm.tm_year as i64 + 1900,
            (tm.tm_mon + 1) as u32,
            tm.tm_mday as u32,
        );
        let local_ms = local_days * 86_400_000
            + tm.tm_hour as i64 * 3_600_000
            + tm.tm_min as i64 * 60_000
            + tm.tm_sec as i64 * 1000;
        local_ms - (secs as i64) * 1000
    }
}

#[cfg(windows)]
fn system_offset_ms(ms: f64) -> i64 {
    #[repr(C)]
    struct SystemTime {
        year: u16,
        month: u16,
        day_of_week: u16,
        day: u16,
        hour: u16,
        minute: u16,
        second: u16,
        milliseconds: u16,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SystemTimeToTzSpecificLocalTime(
            time_zone: *const core::ffi::c_void,
            universal: *const SystemTime,
            local: *mut SystemTime,
        ) -> i32;
    }
    let total_ms = if ms.is_finite() { ms.floor() as i64 } else { 0 };
    let utc_secs = total_ms.div_euclid(1000);
    let utc_days = utc_secs.div_euclid(86_400);
    let rem = utc_secs.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(utc_days);
    let utc = SystemTime {
        year: year as u16,
        month: month as u16,
        day_of_week: 0,
        day: day as u16,
        hour: (rem / 3600) as u16,
        minute: ((rem % 3600) / 60) as u16,
        second: (rem % 60) as u16,
        milliseconds: total_ms.rem_euclid(1000) as u16,
    };
    let mut local: SystemTime = unsafe { std::mem::zeroed() };
    let okay = unsafe {
        SystemTimeToTzSpecificLocalTime(core::ptr::null(), &utc, &mut local)
    };
    if okay == 0 {
        return 0;
    }
    let local_days = days_from_civil(local.year as i64, local.month as u32, local.day as u32);
    let local_ms = local_days * 86_400_000
        + local.hour as i64 * 3_600_000
        + local.minute as i64 * 60_000
        + local.second as i64 * 1000;
    local_ms - utc_secs * 1000
}

#[cfg(not(any(unix, windows)))]
fn system_offset_ms(_ms: f64) -> i64 {
    0
}

fn local_offset_for(ms: f64) -> i64 {
    if ms.is_finite() && ms > 0.0 {
        system_offset_ms(ms)
    } else {
        0
    }
}

fn local_day_at(ms: f64, offset_ms: i64) -> i64 {
    days_since_epoch(ms + offset_ms as f64)
}

fn month_day_at(ms: f64, offset_ms: i64) -> (u32, u32) {
    let (_, month, day) = civil_from_days(local_day_at(ms, offset_ms));
    (month, day)
}

fn weekday_cn(day: i64) -> &'static str {
    const NAMES: [&str; 7] = ["周四", "周五", "周六", "周日", "周一", "周二", "周三"];
    NAMES[day.rem_euclid(7) as usize]
}

pub(crate) fn format_hm_with_offset(ms: f64, offset_ms: i64) -> String {
    if !ms.is_finite() || ms <= 0.0 {
        return "--:--".to_string();
    }
    let local = ms + offset_ms as f64;
    let day_ms = (local.floor() as i64).rem_euclid(86_400_000);
    let secs = day_ms / 1000;
    format!("{:02}:{:02}", secs / 3600, (secs % 3600) / 60)
}

pub(crate) fn format_hm(ms: f64) -> String {
    format_hm_with_offset(ms, local_offset_for(ms))
}

pub(crate) fn format_event_time_with_offset(ms: f64, offset_ms: i64) -> String {
    if !ms.is_finite() || ms <= 0.0 {
        return "--:--:--".to_string();
    }
    let local = ms + offset_ms as f64;
    let day_ms = (local.floor() as i64).rem_euclid(86_400_000);
    let secs = day_ms / 1000;
    format!(
        "{:02}:{:02}:{:02}",
        secs / 3600,
        (secs % 3600) / 60,
        secs % 60
    )
}

pub(crate) fn format_event_time(ms: f64) -> String {
    format_event_time_with_offset(ms, local_offset_for(ms))
}

fn relative_time_label_at(at_ms: f64, now_ms: f64, at_offset_ms: i64, now_offset_ms: i64) -> String {
    if !at_ms.is_finite() || at_ms <= 0.0 {
        return String::new();
    }
    if !now_ms.is_finite() || now_ms <= 0.0 {
        return format_hm_with_offset(at_ms, at_offset_ms);
    }
    let diff = local_day_at(now_ms, now_offset_ms) - local_day_at(at_ms, at_offset_ms);
    if diff <= 0 {
        format_hm_with_offset(at_ms, at_offset_ms)
    } else if diff == 1 {
        "昨天".to_string()
    } else if (2..7).contains(&diff) {
        weekday_cn(local_day_at(at_ms, at_offset_ms)).to_string()
    } else {
        let (m, d) = month_day_at(at_ms, at_offset_ms);
        format!("{m}月{d}日")
    }
}

pub(crate) fn relative_time_label_at_fixed(at_ms: f64, now_ms: f64, offset_ms: i64) -> String {
    relative_time_label_at(at_ms, now_ms, offset_ms, offset_ms)
}

pub(crate) fn relative_time_label(at_ms: f64) -> String {
    let now = now_epoch_ms();
    relative_time_label_at(at_ms, now, local_offset_for(at_ms), local_offset_for(now))
}

fn format_round_label_with_offsets(
    round_number: u64,
    opened_at: f64,
    now_ms: f64,
    opened_offset_ms: i64,
    now_offset_ms: i64,
) -> String {
    let number = if round_number == 0 { 1 } else { round_number };
    if !opened_at.is_finite() || opened_at <= 0.0 {
        return format!("第 {number} 轮");
    }
    let hm = format_hm_with_offset(opened_at, opened_offset_ms);
    let now = if now_ms.is_finite() && now_ms > 0.0 { now_ms } else { now_epoch_ms() };
    let diff = local_day_at(now, now_offset_ms) - local_day_at(opened_at, opened_offset_ms);
    let prefix = if diff <= 0 {
        "今天".to_string()
    } else if diff == 1 {
        "昨天".to_string()
    } else if (2..7).contains(&diff) {
        weekday_cn(local_day_at(opened_at, opened_offset_ms)).to_string()
    } else {
        let (m, d) = month_day_at(opened_at, opened_offset_ms);
        format!("{m}月{d}日")
    };
    format!("第 {number} 轮 · {prefix} {hm}")
}

pub(crate) fn format_round_label_fixed(
    round_number: u64,
    opened_at: f64,
    now_ms: f64,
    offset_ms: i64,
) -> String {
    format_round_label_with_offsets(round_number, opened_at, now_ms, offset_ms, offset_ms)
}

pub(crate) fn format_round_label(round_number: u64, opened_at: f64, now_ms: f64) -> String {
    let now = if now_ms.is_finite() && now_ms > 0.0 { now_ms } else { now_epoch_ms() };
    format_round_label_with_offsets(
        round_number,
        opened_at,
        now,
        local_offset_for(opened_at),
        local_offset_for(now),
    )
}

/* ────────────────────────────── 懒加载模型 ────────────────────────────── */

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ArchiveLine {
    pub(crate) t: Option<f64>,
    /// rx / tx / flash / sys
    pub(crate) s: String,
    /// 原始文本（可含 ANSI SGR 转义，渲染层原生解析为 span）
    pub(crate) x: String,
    pub(crate) direction: String,
    pub(crate) actor: String,
    pub(crate) seq: u64,
}

#[derive(Default, Clone, Debug, PartialEq)]
pub(crate) struct SessionMeta {
    dev_session_id: String,
    state: String,
    online: bool,
    active_round_id: String,
    round_count: u64,
    latest_round_number: u64,
    live_session_id: String,
    interrupted: bool,
    gap_count: u64,
    close_reason: String,
}

impl SessionMeta {
    fn from_session(session: &SessionInfo) -> Self {
        Self {
            dev_session_id: session.dev_session_id.clone(),
            state: session.state.clone(),
            online: session.online(),
            active_round_id: session.active_round_id.clone(),
            round_count: session.round_count,
            latest_round_number: session.latest_round_number,
            live_session_id: session.live_session_id.clone(),
            interrupted: session.interrupted,
            gap_count: session.gap_count,
            close_reason: session.close_reason.clone(),
        }
    }

    fn is_empty(&self) -> bool {
        self.dev_session_id.is_empty()
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct ArchivePoolEntry {
    /// 当前归档快照中该身份的已加载记录数。
    pub(crate) loaded: u64,
    /// 已回收并合并进归档索引的消费次数；同页重读时保留，避免已消费记录重新获得额度。
    pub(crate) consumed: u64,
}

#[derive(Default)]
pub(crate) struct RoundState {
    pub(crate) summary: Option<PersistentRoundSummary>,
    pub(crate) events: Vec<PersistentTimelineEvent>,
    pub(crate) events_total: u64,
    pub(crate) events_loading: bool,
    pub(crate) events_loaded: bool,
    pub(crate) events_error: Option<String>,
    pub(crate) raw_lines: Vec<ArchiveLine>,
    raw_pending: Vec<u8>,
    raw_seq: u64,
    pub(crate) archive_available: bool,
    pub(crate) archive_eof: bool,
    pub(crate) archive_reason: String,
    pub(crate) archive_bad_lines: u64,
    pub(crate) next_offset_bytes: u64,
    pub(crate) archive_loading: bool,
    pub(crate) archive_loaded: bool,
    pub(crate) archive_error: Option<String>,
    /// 当前在途时间线请求是否用于从旧 EOF 追补被淘汰的实时行。
    pub(crate) archive_backfill_active: bool,
    /// 尝试追补后 Host 已到 EOF 仍无法覆盖缺口（或归档不可用）。
    pub(crate) archive_backfill_exhausted: bool,
    /// 实时淘汰发生时时间线正忙/尚未加载，完成后继续发起追补。
    pub(crate) archive_backfill_pending: bool,
    /// 已加载归档行的身份索引（每条归档记录只计一次），并内嵌已回收合并的消费次数；
    /// 可用余量 = `loaded - consumed - archive_consumed`，避免另存一份完整身份。
    pub(crate) archive_pool: HashMap<LineIdentity, ArchivePoolEntry>,
    /// 尚未回收的近期归档消费次数；归档范围重读时保留，避免同一记录重复抵扣。
    /// 条目数由 `MAX_ARCHIVE_CONSUMED_ENTRIES` 有界约束，超出后把最旧条目并入 `archive_pool`。
    pub(crate) archive_consumed: HashMap<LineIdentity, u64>,
    archive_consumed_order: VecDeque<LineIdentity>,
    pub(crate) gaps: Vec<PersistentGap>,
    pub(crate) request: Option<u64>,
    pub(crate) error: Option<String>,
}

impl RoundState {
    fn loaded(&self) -> bool {
        self.events_loaded || self.archive_loaded
    }
    fn busy(&self) -> bool {
        self.request.is_some() || self.events_loading || self.archive_loading
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RecoveryKind {
    Pending,
    Success,
    Failed,
}

#[derive(Clone, Debug, PartialEq)]
struct RecoveryBanner {
    text: String,
    kind: RecoveryKind,
}

/// 按会话 + 轮次独立维护实时日志记录（选中/后台 LogReset、Append、LogState 都写入同一视图）。
#[derive(Default)]
pub(crate) struct LiveRoundState {
    pub(crate) lines: Vec<ArchiveLine>,
    pub(crate) seq: u64,
    /// 尚未核销的淘汰缺口总数（可核验缺失 + 超出有界证据容量的未核实缺口）。
    pub(crate) dropped: u64,
    /// 可核验缺失行身份 → 出现次数；每条归档记录最多核销其中一次出现。
    pub(crate) missing: HashMap<LineIdentity, u64>,
    pub(crate) missing_tracked: u64,
    /// 超出有界证据容量、无法靠归档记录自动核销的缺口计数。
    pub(crate) missing_unverified: u64,
    pub(crate) status: Option<LogStatus>,
}

#[derive(Default)]
pub(crate) struct SessionViewState {
    pub(crate) meta: SessionMeta,
    /// 轮次摘要按 Host 顺序（最新在前）；渲染时逆序为时间顺序。
    pub(crate) rounds: Vec<PersistentRoundSummary>,
    pub(crate) rounds_total: u64,
    pub(crate) rounds_loaded: bool,
    pub(crate) rounds_loading: bool,
    pub(crate) rounds_error: Option<String>,
    pub(crate) rounds_request: Option<u64>,
    pub(crate) rounds_refresh_latest: bool,
    /// Host #44 稳定游标与显式 hasMore（旧 Host 缺省时按 offset/total 回落）。
    pub(crate) rounds_next_cursor: Option<String>,
    pub(crate) rounds_has_more: bool,
    pub(crate) timelines: HashMap<String, RoundState>,
    pub(crate) live_rounds: HashMap<String, LiveRoundState>,
    pub(crate) live_round_id: String,
    pub(crate) pin_bottom: bool,
    pub(crate) follow_suspended: bool,
    pub(crate) at_bottom: Option<bool>,
    pub(crate) show_back_to_bottom: bool,
    pub(crate) near_top: bool,
    recovery: Option<RecoveryBanner>,
    recovery_await_round: Option<String>,
}

impl SessionViewState {
    fn new(meta: SessionMeta) -> Self {
        Self {
            meta,
            pin_bottom: true,
            ..Default::default()
        }
    }

    pub(crate) fn has_more_rounds(&self) -> bool {
        self.rounds_loaded && !self.rounds_loading && self.rounds_has_more
    }

    pub(crate) fn latest_round(&self) -> Option<&PersistentRoundSummary> {
        self.rounds.first()
    }

    fn set_recovery(&mut self, text: impl Into<String>, kind: RecoveryKind) {
        self.recovery = Some(RecoveryBanner { text: text.into(), kind });
    }
}

#[derive(Default)]
pub(crate) struct PersistentState {
    pub(crate) sessions: HashMap<String, SessionViewState>,
    pub(crate) request_seq: u64,
    pub(crate) revision: u64,
    pub(crate) last_host_running: bool,
}

impl PersistentState {
    pub(crate) fn bump(&mut self) {
        self.revision = self.revision.wrapping_add(1).max(1);
    }
    pub(crate) fn next_request(&mut self) -> u64 {
        self.request_seq += 1;
        self.request_seq
    }
}

fn failure_text(failure: &RpcFailure) -> String {
    let message = failure.message.trim();
    let code = failure.code.trim();
    match (message.is_empty(), code.is_empty()) {
        (false, false) => format!("{message}（{code}）"),
        (false, true) => message.to_string(),
        (true, false) => code.to_string(),
        (true, true) => "请求失败".to_string(),
    }
}

fn enqueue(s: &mut State, command: HostCommand) -> bool {
    if let Some(tx) = &s.host_cmd {
        tx.try_send(command).is_ok()
    } else {
        false
    }
}

pub(crate) fn request_rounds(s: &mut State, dev_session_id: &str, offset: u64, limit: u64) -> bool {
    request_rounds_page(s, dev_session_id, offset, limit, None)
}

fn request_rounds_page(
    s: &mut State,
    dev_session_id: &str,
    offset: u64,
    limit: u64,
    cursor: Option<String>,
) -> bool {
    let Some(view) = s.persistent.sessions.get(dev_session_id) else {
        return false;
    };
    if view.rounds_loading && (offset > 0 || cursor.is_some()) {
        return false;
    }
    let had_channel = s.host_cmd.is_some();
    let request_id = s.persistent.next_request();
    let sent = enqueue(
        s,
        HostCommand::PersistentRounds {
            request_id,
            dev_session_id: dev_session_id.to_string(),
            offset,
            limit,
            cursor: cursor.clone(),
        },
    );
    if let Some(view) = s.persistent.sessions.get_mut(dev_session_id) {
        view.rounds_request = if sent { Some(request_id) } else { None };
        if sent {
            view.rounds_loading = true;
            view.rounds_error = None;
        } else {
            view.rounds_loading = false;
            if had_channel {
                view.rounds_error = Some("轮次请求未送达 Host".to_string());
            }
        }
    }
    s.persistent.bump();
    sent
}

fn request_timeline(
    s: &mut State,
    dev_session_id: &str,
    round_id: &str,
    event_offset: u64,
    event_limit: u64,
    offset_bytes: u64,
    max_bytes: Option<u64>,
    initial_reset: bool,
    backfill: bool,
) -> bool {
    let had_channel = s.host_cmd.is_some();
    let request_id = s.persistent.next_request();
    let sent = enqueue(
        s,
        HostCommand::PersistentTimeline {
            request_id,
            dev_session_id: dev_session_id.to_string(),
            round_id: round_id.to_string(),
            event_offset,
            event_limit,
            offset_bytes,
            max_bytes,
        },
    );
    if let Some(view) = s.persistent.sessions.get_mut(dev_session_id) {
        let round = view.timelines.entry(round_id.to_string()).or_default();
        round.request = if sent { Some(request_id) } else { None };
        round.events_loading = sent;
        round.archive_loading = sent;
        round.archive_backfill_active = sent && backfill;
        if sent {
            round.events_error = None;
            round.archive_error = None;
            round.error = None;
        } else {
            round.events_loading = false;
            round.archive_loading = false;
            if had_channel {
                round.error = Some("时间线请求未送达 Host".to_string());
            }
        }
        if initial_reset && sent {
            round.events_loaded = false;
        }
    }
    s.persistent.bump();
    sent
}

pub(crate) fn retry_rounds(s: &mut State, dev_session_id: &str) {
    let limit = s
        .persistent
        .sessions
        .get(dev_session_id)
        .map(|view| {
            let loaded = view.rounds.len() as u64;
            if loaded == 0 { ROUNDS_PAGE } else { loaded.clamp(ROUNDS_PAGE, MAX_ROUNDS_PAGE) }
        })
        .unwrap_or(ROUNDS_PAGE);
    let _ = request_rounds(s, dev_session_id, 0, limit);
}

pub(crate) fn load_more_rounds(s: &mut State, dev_session_id: &str) {
    let request = s.persistent.sessions.get(dev_session_id).and_then(|view| {
        if view.rounds_loading || !view.has_more_rounds() {
            return None;
        }
        if let Some(cursor) = view.rounds_next_cursor.clone() {
            Some((0, ROUNDS_PAGE, Some(cursor)))
        } else {
            // 旧 Host 无游标时，offset 取从最新轮起连续无断口的窗口长度；头部刷新产生断口时
            // 不能拿合并后的总长度当 offset（否则会跳过断口整段）。
            let mut contiguous = 0u64;
            let mut previous: Option<u64> = None;
            for round in &view.rounds {
                if let Some(prev) = previous {
                    if round.round_number.saturating_add(1) != prev {
                        break;
                    }
                }
                contiguous += 1;
                previous = Some(round.round_number);
            }
            let offset = contiguous.max(1).min(view.rounds.len() as u64);
            Some((offset, ROUNDS_PAGE, None))
        }
    });
    if let Some((offset, limit, cursor)) = request {
        let _ = request_rounds_page(s, dev_session_id, offset, limit, cursor);
    }
}

pub(crate) fn load_round_timeline(s: &mut State, dev_session_id: &str, round_id: &str) {
    let loaded = s
        .persistent
        .sessions
        .get(dev_session_id)
        .and_then(|view| view.timelines.get(round_id))
        .is_some_and(|round| round.loaded() || round.busy());
    if loaded {
        return;
    }
    let _ = request_timeline(
        s,
        dev_session_id,
        round_id,
        0,
        EVENTS_PAGE,
        0,
        Some(ARCHIVE_PAGE_BYTES),
        true,
        false,
    );
}

pub(crate) fn retry_round_timeline(s: &mut State, dev_session_id: &str, round_id: &str) {
    let _ = request_timeline(
        s,
        dev_session_id,
        round_id,
        0,
        EVENTS_PAGE,
        0,
        Some(ARCHIVE_PAGE_BYTES),
        true,
        false,
    );
}

pub(crate) fn load_more_events(s: &mut State, dev_session_id: &str, round_id: &str) {
    let Some(view) = s.persistent.sessions.get(dev_session_id) else { return };
    let Some(round) = view.timelines.get(round_id) else { return };
    if round.busy() || round.events.len() as u64 >= round.events_total {
        return;
    }
    let event_offset = round.events.len() as u64;
    let offset_bytes = if round.archive_loaded { round.next_offset_bytes } else { 0 };
    let _ = request_timeline(
        s,
        dev_session_id,
        round_id,
        event_offset,
        EVENTS_PAGE,
        offset_bytes,
        Some(ARCHIVE_PAGE_BYTES),
        false,
        false,
    );
}

/// 请求一页归档；`allow_eof_tail` 允许从上次 EOF 的字节偏移继续追补实时淘汰缺口。
fn request_archive_page(
    s: &mut State,
    dev_session_id: &str,
    round_id: &str,
    allow_eof_tail: bool,
) -> bool {
    let request = {
        let Some(view) = s.persistent.sessions.get(dev_session_id) else { return false };
        let Some(round) = view.timelines.get(round_id) else { return false };
        if round.busy() || !round.archive_available {
            return false;
        }
        let live_dropped = view.live_rounds.get(round_id).map_or(0, |live| live.dropped);
        let tail_backfill = allow_eof_tail && live_dropped > 0;
        let eof_blocked = round.archive_eof && !tail_backfill;
        if eof_blocked || round.archive_backfill_exhausted {
            return false;
        }
        let offset_bytes = round.next_offset_bytes;
        // 常规续页不能 0 偏移空转；追补允许旧 EOF 就是 0（空归档后来追加）。
        if offset_bytes == 0 && !tail_backfill {
            return false;
        }
        let event_offset = round.events.len() as u64;
        let event_limit = if event_offset < round.events_total {
            EVENTS_PAGE.min(round.events_total - event_offset).max(1)
        } else {
            1
        };
        (offset_bytes, event_offset, event_limit, live_dropped > 0)
    };
    if request.0 == 0 && request.1 == 0 {
        // offset 0 + event 0 会被 apply_timeline_result 视为 reset；追补空归档时重新读取首屏是正确语义，
        // 但仍在请求前清掉旧原始行，保证后续整页来自同一快照。
        if let Some(round) = s
            .persistent
            .sessions
            .get_mut(dev_session_id)
            .and_then(|view| view.timelines.get_mut(round_id))
        {
            round.raw_lines.clear();
            round.raw_pending.clear();
            round.raw_seq = 0;
            round.archive_bad_lines = 0;
            reset_archive_pool_snapshot(round);
        }
    }
    request_timeline(
        s,
        dev_session_id,
        round_id,
        request.1,
        request.2,
        request.0,
        Some(ARCHIVE_PAGE_BYTES),
        false,
        request.3,
    )
}

/// 归档快照重读前把已加载计数归零，但保留已并入索引的消费次数，防止重读后恢复额度。
fn reset_archive_pool_snapshot(round: &mut RoundState) {
    for entry in round.archive_pool.values_mut() {
        entry.loaded = 0;
    }
    round.archive_pool.retain(|_, entry| entry.consumed > 0);
}

fn request_next_archive(s: &mut State, dev_session_id: &str, round_id: &str) -> bool {
    request_archive_page(s, dev_session_id, round_id, false)
}

/// 有归档且实时淘汰产生缺口时，从旧 EOF 追补；归档不可用或追补已到 EOF 仍缺则保留明确缺口。
fn kick_live_backfill(s: &mut State, dev_session_id: &str, round_id: &str) -> bool {
    let should_request = {
        let Some(view) = s.persistent.sessions.get_mut(dev_session_id) else { return false };
        let dropped = view.live_rounds.get(round_id).map_or(0, |live| live.dropped);
        let Some(round) = view.timelines.get_mut(round_id) else { return false };
        if dropped == 0 {
            round.archive_backfill_exhausted = false;
            round.archive_backfill_pending = false;
            return false;
        }
        if !round.archive_loaded {
            round.archive_backfill_pending = true;
            return false;
        }
        if !round.archive_available {
            round.archive_backfill_exhausted = true;
            round.archive_backfill_pending = false;
            return false;
        }
        if round.archive_backfill_exhausted {
            round.archive_backfill_pending = false;
            return false;
        }
        if round.busy() {
            round.archive_backfill_pending = true;
            return false;
        }
        true
    };
    if !should_request {
        return false;
    }
    let sent = request_archive_page(s, dev_session_id, round_id, true);
    if let Some(round) = s
        .persistent
        .sessions
        .get_mut(dev_session_id)
        .and_then(|view| view.timelines.get_mut(round_id))
    {
        round.archive_backfill_pending = !sent;
    }
    sent
}

fn retry_archive_gap(s: &mut State, dev_session_id: &str, round_id: &str) {
    if let Some(round) = s
        .persistent
        .sessions
        .get_mut(dev_session_id)
        .and_then(|view| view.timelines.get_mut(round_id))
    {
        round.archive_backfill_exhausted = false;
        round.archive_backfill_pending = false;
    }
    let _ = kick_live_backfill(s, dev_session_id, round_id);
}

/// 选中/列表刷新时同步当前选中的持久会话；相同元数据重复 apply 不发重复请求。
pub(crate) fn sync_selected(s: &mut State, force: bool) {
    let Some(session) = s
        .host_sessions
        .iter()
        .find(|session| s.host_selected.as_deref() == Some(session.id.as_str()))
        .cloned()
    else {
        return;
    };
    if !is_persistent_session(&session) {
        return;
    }
    // 持久视图键始终是稳定的 dev_session_id，运行期 session.id/live_session_id 只用于日志订阅匹配。
    let key = session.dev_session_id.clone();
    let meta = SessionMeta::from_session(&session);
    let mut initial = false;
    let mut refresh = false;
    let mut recovered = false;
    let mut limit = ROUNDS_PAGE;
    {
        let ps = &mut s.persistent;
        let view = ps
            .sessions
            .entry(key.clone())
            .or_insert_with(|| SessionViewState::new(meta.clone()));
        if view.meta.is_empty() {
            view.meta = meta.clone();
            initial = true;
        } else if view.meta != meta {
            let old = view.meta.clone();
            recovered = (!old.online && meta.online)
                || (old.state == "interrupted" && meta.state != "interrupted")
                || (old.state != meta.state && meta.online);
            // 任一观测字段变化都刷新轮次窗口（深睡重连/新轮/中断/缺口/closeReason）。
            refresh = force || recovered || old != meta;
            // 刷新请求覆盖当前已加载的轮次窗口，避免已加载的旧轮被丢掉。
            limit = (view.rounds.len() as u64).clamp(ROUNDS_PAGE, MAX_ROUNDS_PAGE);
            view.meta = meta.clone();
            if recovered {
                view.recovery_await_round = None;
                if meta.online {
                    // 成功文案必须等实际刷新回包后再显示。
                    view.set_recovery("连接已恢复 · 正在刷新最新轮次", RecoveryKind::Pending);
                } else {
                    view.set_recovery("会话中断 · 等待恢复", RecoveryKind::Failed);
                }
            } else if meta.interrupted || (old.online && !meta.online) {
                // 新一轮中断/断线：清除或替换旧恢复横幅，避免成功横幅残留。
                view.recovery_await_round = None;
                view.set_recovery("会话中断 · 等待恢复", RecoveryKind::Failed);
            }
        } else if force {
            refresh = true;
            limit = (view.rounds.len() as u64).clamp(ROUNDS_PAGE, MAX_ROUNDS_PAGE);
        } else if !view.rounds_loaded
            && !view.rounds_loading
            && view.rounds_error.is_none()
            && view.rounds_request.is_none()
        {
            // 首次渲染测试/通道晚就绪：没有通道时不记录失败，下次同步再试。
            initial = true;
        }
        if initial {
            view.rounds_refresh_latest = true;
        }
        if refresh {
            view.rounds_refresh_latest = true;
        }
        if !meta.active_round_id.is_empty() {
            view.live_round_id = meta.active_round_id.clone();
        }
    }
    if initial || refresh {
        let _ = request_rounds(s, &key, 0, limit);
    }
    if recovered {
        s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
    }
}

/// Host 运行状态变化：重启恢复后强制刷新选中的持久会话（保留旧数据直到回包）。
pub(crate) fn on_host_status(s: &mut State, running: bool) {
    let previous = s.persistent.last_host_running;
    s.persistent.last_host_running = running;
    if running && !previous {
        sync_selected(s, true);
    } else if !running {
        let mut changed = false;
        for view in s.persistent.sessions.values_mut() {
            if view.recovery.is_some() {
                // Host 断链：不得保留旧的恢复成功横幅。
                view.recovery_await_round = None;
                view.set_recovery("连接中断 · 等待恢复", RecoveryKind::Failed);
                changed = true;
            }
        }
        if changed {
            s.persistent.bump();
            s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
        }
    }
}

fn sort_rounds_newest_first(rounds: &mut [PersistentRoundSummary]) {
    rounds.sort_by(|a, b| {
        b.round_number
            .cmp(&a.round_number)
            .then_with(|| {
                b.opened_at
                    .partial_cmp(&a.opened_at)
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
            .then_with(|| b.round_id.cmp(&a.round_id))
    });
}

pub(crate) fn apply_rounds_result(
    s: &mut State,
    request_id: u64,
    dev_session_id: &str,
    offset: u64,
    cursor: Option<String>,
    outcome: Result<PersistentRoundsPage, RpcFailure>,
) {
    let mut request_latest: Option<String> = None;
    let mut next_archive: Option<String> = None;
    let mut head_refresh_limit: Option<u64> = None;
    let is_head = offset == 0 && cursor.is_none();
    {
        let Some(view) = s.persistent.sessions.get_mut(dev_session_id) else {
            return;
        };
        if view.rounds_request != Some(request_id) {
            return;
        }
        view.rounds_request = None;
        view.rounds_loading = false;
        match outcome {
            Ok(page) => {
                let previous_total = view.rounds_total;
                if is_head {
                    // 头部刷新按轮次区间合并：保留已加载旧窗口和顺序，但分页状态始终取新头页。
                    // 新页可能与旧窗口重叠（连续）或隔着一整页/多页（断开）；沿用旧游标会在
                    // 断开处漏掉整段轮次（旧页 even hasMore=false 时更会永久卡死），Host 重启后
                    // 旧游标也会失效。新头页游标总是指向当前 Host 列表里紧邻新窗口的下一轮，
                    // 旧窗口继续保留，后续翻页按轮次号去重补齐断口。
                    let mut merged: Vec<PersistentRoundSummary> = page.rounds.clone();
                    for existing in &view.rounds {
                        if !merged.iter().any(|incoming| incoming.round_id == existing.round_id) {
                            merged.push(existing.clone());
                        }
                    }
                    sort_rounds_newest_first(&mut merged);
                    view.rounds = merged;
                    view.rounds_has_more = page.has_more;
                    view.rounds_next_cursor = page.next_cursor.clone();
                } else {
                    for round in page.rounds.iter() {
                        if !view.rounds.iter().any(|existing| existing.round_id == round.round_id) {
                            view.rounds.push(round.clone());
                        }
                    }
                    sort_rounds_newest_first(&mut view.rounds);
                    view.rounds_has_more = page.has_more;
                    view.rounds_next_cursor = page.next_cursor.clone();
                }
                view.rounds_total = page.total.max(view.rounds.len() as u64);
                view.rounds_loaded = true;
                view.rounds_error = None;
                let loaded_after_page = view.rounds.len() as u64;
                let total_grew = page.total > previous_total && previous_total > 0;
                let has_unseen_newer = !page.has_more && page.total > loaded_after_page;
                if !is_head && (total_grew || has_unseen_newer) {
                    // 翻页期间头部插入新轮：旧游标仍定位旧页，但新轮只能经头部窗口刷新进入。
                    head_refresh_limit = Some(loaded_after_page.clamp(ROUNDS_PAGE, MAX_ROUNDS_PAGE));
                }
                // 摘要刷新同步到已加载轮次，保留事件/原始流，避免重连时闪空。
                for round in view.rounds.clone() {
                    if let Some(tl) = view.timelines.get_mut(&round.round_id) {
                        tl.summary = Some(round);
                    }
                }
                let newest = view.rounds.first().cloned();
                if let Some(newest) = newest {
                    let refresh_latest = view.rounds_refresh_latest || is_head;
                    let busy = view
                        .timelines
                        .get(&newest.round_id)
                        .is_some_and(RoundState::busy);
                    let needs_load = match view.timelines.get(&newest.round_id) {
                        None => true,
                        Some(tl) => !tl.loaded() && !tl.busy(),
                    };
                    if refresh_latest && busy {
                        view.rounds_refresh_latest = true;
                    } else if refresh_latest || needs_load {
                        view.rounds_refresh_latest = false;
                        request_latest = Some(newest.round_id.clone());
                    } else {
                        view.rounds_refresh_latest = false;
                    }
                    if let Some(tl) = view.timelines.get(&newest.round_id) {
                        if tl.archive_available && !tl.archive_eof && !tl.busy() {
                            next_archive = Some(newest.round_id.clone());
                        }
                    }
                } else {
                    view.rounds_refresh_latest = false;
                }
                if is_head {
                    let pending_recovery = view
                        .recovery
                        .as_ref()
                        .is_some_and(|banner| banner.kind == RecoveryKind::Pending);
                    if pending_recovery {
                        if let Some(round_id) = &request_latest {
                            view.recovery_await_round = Some(round_id.clone());
                            view.set_recovery("连接已恢复 · 正在加载最新轮次", RecoveryKind::Pending);
                        } else if let Some(newest) = view.rounds.first().map(|round| round.round_id.clone()) {
                            let busy = view.timelines.get(&newest).is_some_and(RoundState::busy)
                                || view.rounds_refresh_latest;
                            if busy {
                                view.recovery_await_round = Some(newest);
                                view.set_recovery("连接已恢复 · 正在加载最新轮次", RecoveryKind::Pending);
                            } else {
                                view.recovery_await_round = None;
                                view.set_recovery("连接已恢复 · 已重新加载最新轮次", RecoveryKind::Success);
                            }
                        } else {
                            view.recovery_await_round = None;
                            view.set_recovery("连接已恢复 · 已重新加载最新轮次", RecoveryKind::Success);
                        }
                    }
                }
            }
            Err(failure) => {
                let message = failure_text(&failure);
                view.rounds_error = Some(message.clone());
                view.rounds_loaded = true;
                if cursor.is_some() {
                    // Host 重启/游标密钥变化后旧游标失效：不要继续复用；重试会回到头部换取新游标。
                    view.rounds_next_cursor = None;
                }
                view.recovery_await_round = None;
                let should_mark_failure = view.recovery.as_ref().is_some_and(|banner| {
                    banner.kind == RecoveryKind::Pending || banner.kind == RecoveryKind::Success
                });
                if should_mark_failure {
                    let recovered_text = view
                        .recovery
                        .as_ref()
                        .is_some_and(|banner| banner.text.starts_with("连接已恢复"));
                    let text = if recovered_text {
                        format!("连接已恢复 · 刷新失败：{message}")
                    } else {
                        format!("刷新失败：{message}")
                    };
                    view.set_recovery(text, RecoveryKind::Failed);
                }
            }
        }
    }
    s.persistent.bump();
    if let Some(limit) = head_refresh_limit {
        let _ = request_rounds(s, dev_session_id, 0, limit);
    }
    if let Some(round_id) = request_latest {
        if let Some(view) = s.persistent.sessions.get(dev_session_id) {
            if let Some(tl) = view.timelines.get(&round_id) {
                if tl.loaded() || tl.busy() {
                    // 已加载轮次在恢复刷新时重读最新覆盖；保留旧内容直到回包。
                    let _ = request_timeline(
                        s,
                        dev_session_id,
                        &round_id,
                        0,
                        EVENTS_PAGE,
                        0,
                        Some(ARCHIVE_PAGE_BYTES),
                        false,
                        false,
                    );
                } else {
                    load_round_timeline(s, dev_session_id, &round_id);
                }
            } else {
                load_round_timeline(s, dev_session_id, &round_id);
            }
        }
    }
    if let Some(round_id) = next_archive {
        request_next_archive(s, dev_session_id, &round_id);
    }
    s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
}

fn parse_archive_line(value: &Json) -> Option<ArchiveLine> {
    let x = value.get("x").and_then(Json::as_str)?.to_string();
    let s = value
        .get("s")
        .and_then(Json::as_str)
        .unwrap_or("sys")
        .to_string();
    let direction = match s.as_str() {
        "tx" | "rx" => s.clone(),
        _ => value
            .get("direction")
            .and_then(Json::as_str)
            .unwrap_or("unknown")
            .to_string(),
    };
    let actor = match value.get("actor").and_then(Json::as_str) {
        Some("human") => "human".to_string(),
        Some("agent") => "agent".to_string(),
        _ => String::new(),
    };
    Some(ArchiveLine {
        t: value.get("t").and_then(Json::as_f64),
        s,
        x,
        direction,
        actor,
        seq: 0,
    })
}

fn decode_archive_page(round: &mut RoundState, encoded: &str, eof: bool) -> u64 {
    let Ok(bytes) = STANDARD.decode(encoded.as_bytes()) else {
        return 1;
    };
    round.raw_pending.extend_from_slice(&bytes);
    let mut bad = 0u64;
    loop {
        let Some(pos) = round.raw_pending.iter().position(|byte| *byte == b'\n') else {
            break;
        };
        let mut line: Vec<u8> = round.raw_pending.drain(..=pos).collect();
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        match host_source::parse_json(trimmed) {
            Ok(value) => {
                if let Some(mut parsed) = parse_archive_line(&value) {
                    round.raw_seq += 1;
                    parsed.seq = round.raw_seq;
                    round.raw_lines.push(parsed);
                } else {
                    bad += 1;
                }
            }
            Err(_) => bad += 1,
        }
    }
    if eof && !round.raw_pending.is_empty() {
        let line = std::mem::take(&mut round.raw_pending);
        let text = String::from_utf8_lossy(&line);
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            match host_source::parse_json(trimmed) {
                Ok(value) => {
                    if let Some(mut parsed) = parse_archive_line(&value) {
                        round.raw_seq += 1;
                        parsed.seq = round.raw_seq;
                        round.raw_lines.push(parsed);
                    } else {
                        bad += 1;
                    }
                }
                Err(_) => bad += 1,
            }
        }
    }
    bad
}

fn merge_gaps(target: &mut Vec<PersistentGap>, incoming: &[PersistentGap]) {
    for gap in incoming {
        if !target.iter().any(|existing| {
            existing.at == gap.at
                && existing.reason == gap.reason
                && existing.detail == gap.detail
                && existing.directory_name == gap.directory_name
        }) {
            target.push(gap.clone());
        }
    }
}

pub(crate) fn apply_timeline_result(
    s: &mut State,
    request_id: u64,
    dev_session_id: &str,
    round_id: &str,
    event_offset: u64,
    offset_bytes: u64,
    outcome: Result<PersistentTimeline, RpcFailure>,
) {
    let mut continue_archive = false;
    {
        let Some(view) = s.persistent.sessions.get_mut(dev_session_id) else { return };
        let await_recovery = view.recovery_await_round.as_deref() == Some(round_id);
        let (reset, recovery_failure) = {
            let Some(round) = view.timelines.get_mut(round_id) else { return };
            if round.request != Some(request_id) {
                return;
            }
            round.request = None;
            round.events_loading = false;
            round.archive_loading = false;
            let was_backfill = round.archive_backfill_active;
            round.archive_backfill_active = false;
            let reset = event_offset == 0 && offset_bytes == 0;
            match outcome {
                Ok(timeline) => {
                    if reset {
                        round.events.clear();
                        round.raw_lines.clear();
                        round.raw_pending.clear();
                        round.raw_seq = 0;
                        round.gaps.clear();
                        round.archive_bad_lines = 0;
                        reset_archive_pool_snapshot(round);
                    }
                    let raw_before = round.raw_lines.len();
                    round.events_total = timeline.events_total;
                    for event in timeline.events {
                        if !round.events.iter().any(|existing| existing.seq == event.seq) {
                            round.events.push(event);
                        }
                    }
                    round.events.sort_by_key(|event| event.seq);
                    round.events_loaded = true;
                    round.events_error = None;
                    round.summary = Some(timeline.round.clone());
                    if let Some(summary) = view.rounds.iter_mut().find(|item| item.round_id == round_id) {
                        *summary = timeline.round.clone();
                    }
                    round.archive_available = timeline.archive_available;
                    round.archive_reason = timeline.archive_reason.clone();
                    round.archive_eof = timeline.archive_eof;
                    if offset_bytes == 0 {
                        round.next_offset_bytes = timeline.next_offset_bytes;
                        round.archive_bad_lines = 0;
                    } else if timeline.next_offset_bytes > round.next_offset_bytes {
                        round.next_offset_bytes = timeline.next_offset_bytes;
                    }
                    if timeline.archive_available {
                        let bad = decode_archive_page(round, &timeline.archive_bytes_base64, timeline.archive_eof);
                        round.archive_bad_lines = round
                            .archive_bad_lines
                            .saturating_add(timeline.archive_bad_lines)
                            .saturating_add(bad);
                    } else {
                        round.archive_bad_lines = round
                            .archive_bad_lines
                            .saturating_add(timeline.archive_bad_lines);
                    }
                    let decoded_archive = round.raw_lines.len().saturating_sub(raw_before) as u64;
                    // 新解出的归档行进入身份计数池；既有页与后续页共用同一本账，严格一对一。
                    if timeline.archive_available && raw_before < round.raw_lines.len() {
                        let new_identities: Vec<LineIdentity> = round.raw_lines[raw_before..]
                            .iter()
                            .map(archive_line_identity)
                            .collect();
                        for identity in new_identities {
                            round.archive_pool.entry(identity).or_default().loaded += 1;
                        }
                    }
                    let archive_progress = decoded_archive > 0
                        || timeline.next_offset_bytes > offset_bytes;
                    let mut remaining_gap = 0u64;
                    if let Some(live) = view.live_rounds.get_mut(round_id) {
                        let _ = reconcile_missing_with_archive(round, live);
                        remaining_gap = live.dropped;
                    }
                    if !timeline.archive_available {
                        if remaining_gap > 0 {
                            round.archive_backfill_exhausted = true;
                        }
                    } else if was_backfill {
                        if remaining_gap == 0 {
                            round.archive_backfill_exhausted = false;
                            round.archive_backfill_pending = false;
                        } else if timeline.archive_eof || !archive_progress {
                            // 已从旧 EOF 追到当前归档末尾仍缺行，或 Host 不再推进偏移：
                            // 明确保留缺口，不再谎称可恢复，也避免空转重发。
                            round.archive_backfill_exhausted = true;
                            round.archive_backfill_pending = false;
                        } else {
                            round.archive_backfill_exhausted = false;
                        }
                    } else if remaining_gap > 0 && timeline.archive_eof {
                        // 新归档快照到 EOF 后仍存在淘汰缺口：再给一次从该 EOF 追补的机会。
                        round.archive_backfill_exhausted = false;
                    }
                    if !timeline.archive_available && timeline.archive_reason != "no-archive" && !timeline.archive_reason.is_empty() {
                        let reason = timeline.archive_reason.as_str();
                        let already_marked = timeline.gaps.iter().any(|gap| gap.reason == reason)
                            || timeline.round.gaps.iter().any(|gap| gap.reason == reason)
                            || round.gaps.iter().any(|gap| gap.reason == reason);
                        if !already_marked {
                            let synthetic = PersistentGap {
                                at: timeline.round.opened_at,
                                reason: timeline.archive_reason.clone(),
                                detail: String::new(),
                                directory_name: timeline.round.archive_directory_name.clone(),
                            };
                            let mut incoming = timeline.gaps.clone();
                            incoming.push(synthetic);
                            merge_gaps(&mut round.gaps, &incoming);
                        } else {
                            merge_gaps(&mut round.gaps, &timeline.gaps);
                        }
                    }
                    merge_gaps(&mut round.gaps, &timeline.gaps);
                    merge_gaps(&mut round.gaps, &timeline.round.gaps);
                    round.archive_loaded = true;
                    round.archive_error = None;
                    round.error = None;
                    // 不再按 20000 行硬截断：Host 仍有归档时持续翻页直到 EOF。
                    if timeline.archive_available
                        && !timeline.archive_eof
                        && round.next_offset_bytes > offset_bytes
                    {
                        continue_archive = true;
                    }
                    // 快照完整加载到 EOF 后，清掉既未在本快照出现也无消费记录的陈旧索引条目。
                    if timeline.archive_available && timeline.archive_eof && !continue_archive {
                        round.archive_pool.retain(|_, entry| entry.loaded > 0 || entry.consumed > 0);
                    }
                    (reset, None)
                }
                Err(failure) => {
                    let message = failure_text(&failure);
                    if reset {
                        round.events_error = Some(message.clone());
                        round.archive_error = Some(message.clone());
                    } else {
                        round.events_error = Some(message.clone());
                        round.archive_error = Some(message);
                    }
                    round.error = Some(failure_text(&failure));
                    if was_backfill
                        && view.live_rounds.get(round_id).is_some_and(|live| live.dropped > 0)
                    {
                        round.archive_backfill_exhausted = true;
                        round.archive_backfill_pending = false;
                    }
                    (reset, Some(failure_text(&failure)))
                }
            }
        };
        if reset && await_recovery {
            view.recovery_await_round = None;
            if let Some(message) = recovery_failure {
                view.set_recovery(format!("连接已恢复 · 刷新失败：{message}"), RecoveryKind::Failed);
            } else {
                view.set_recovery("连接已恢复 · 已重新加载最新轮次", RecoveryKind::Success);
            }
        }
    }
    s.persistent.bump();
    if continue_archive {
        request_next_archive(s, dev_session_id, round_id);
    }
    // 旧 EOF 追补或归档不可用时都要重新核算实时淘汰缺口。
    let _ = kick_live_backfill(s, dev_session_id, round_id);
    // 若刷新请求在时间线繁忙期间到达，回包后补一拍最新轮刷新。
    let pending_latest = s
        .persistent
        .sessions
        .get_mut(dev_session_id)
        .and_then(|view| {
            if view.rounds_refresh_latest
                && view.latest_round().is_some_and(|round| round.round_id == round_id)
                && !view.rounds_loading
            {
                view.rounds_refresh_latest = false;
                Some(view.latest_round().map(|round| round.round_id.clone()))
            } else {
                None
            }
        })
        .flatten();
    if let Some(round_id) = pending_latest {
        let loaded = s
            .persistent
            .sessions
            .get(dev_session_id)
            .and_then(|view| view.timelines.get(&round_id))
            .is_some_and(|round| round.loaded() || round.busy());
        if loaded {
            let _ = request_timeline(
                s,
                dev_session_id,
                &round_id,
                0,
                EVENTS_PAGE,
                0,
                Some(ARCHIVE_PAGE_BYTES),
                false,
                false,
            );
        } else {
            load_round_timeline(s, dev_session_id, &round_id);
        }
    }
    s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
}

/// 对齐 `host/log-archive.js` 的 `recordKindOf`：TX 方向是线上事实；无 TX 标记的
/// agent 工作流行是 sys；flash 是 flash；其余（含缺 source/kind 的 RX）都是 rx。
fn archive_kind_of(source: &str, kind: &str, direction: &str) -> &'static str {
    if kind == "tx" || direction == "tx" || source == "human" {
        "tx"
    } else if source == "agent" {
        "sys"
    } else if source == "flash" {
        "flash"
    } else {
        "rx"
    }
}

/// 把实时 `LogEntry` 投影成与归档 NDJSON 等价的记录字段，供去重身份一对一匹配。
/// 只有可信来源的 TX 才写 direction/actor；sys/flash 的方向按 Host 读取规则为 unknown。
fn archive_line_from_entry(seq: u64, line: &LogEntry) -> ArchiveLine {
    let source = line.source.as_str();
    let s_code = archive_kind_of(source, line.kind.as_str(), line.direction.as_str());
    let direction = match s_code {
        "tx" => "tx",
        "rx" => "rx",
        _ => "unknown",
    };
    let actor = if s_code == "tx" && matches!(source, "agent" | "human") {
        source.to_string()
    } else {
        String::new()
    };
    ArchiveLine {
        t: line.host_time,
        s: s_code.to_string(),
        x: line.text.trim_end_matches(['\r', '\n']).to_string(),
        direction: direction.to_string(),
        actor,
        seq,
    }
}

fn persistent_session_for_runtime(s: &State, runtime_id: &str) -> Option<SessionInfo> {
    s.host_sessions
        .iter()
        .find(|session| {
            is_persistent_session(session)
                && (session.live_session_id == runtime_id || session.id == runtime_id)
        })
        .cloned()
}

fn view_for_session_mut<'a>(
    persistent: &'a mut PersistentState,
    session: &SessionInfo,
) -> Option<&'a mut SessionViewState> {
    let key = session.dev_session_id.clone();
    if key.is_empty() {
        return None;
    }
    let view = persistent.sessions.entry(key).or_insert_with(|| {
        let mut view = SessionViewState::new(SessionMeta::from_session(session));
        if !session.active_round_id.is_empty() {
            view.live_round_id = session.active_round_id.clone();
        }
        view
    });
    if view.live_round_id.is_empty() && !session.active_round_id.is_empty() {
        view.live_round_id = session.active_round_id.clone();
    }
    Some(view)
}

fn live_round_key(session: &SessionInfo, view: &SessionViewState) -> String {
    if !session.active_round_id.is_empty() {
        return session.active_round_id.clone();
    }
    if !view.meta.active_round_id.is_empty() {
        return view.meta.active_round_id.clone();
    }
    view.live_round_id.clone()
}

fn track_missing_line(live: &mut LiveRoundState, line: &ArchiveLine) {
    live.dropped = live.dropped.saturating_add(1);
    if live.missing_tracked < MAX_TRACKED_MISSING as u64 {
        let identity = line_identity(line.t, &line.s, &line.direction, &line.actor, &line.x);
        *live.missing.entry(identity).or_insert(0) += 1;
        live.missing_tracked += 1;
    } else {
        // 有界证据策略：再多的淘汰只累计未核实缺口，不无限扩容也不把缺口冒充可核验。
        live.missing_unverified = live.missing_unverified.saturating_add(1);
    }
}

fn apply_live_cap(live: &mut LiveRoundState) -> u64 {
    if live.lines.len() > MAX_LIVE_LINES {
        let drop = live.lines.len() - MAX_LIVE_LINES;
        let evicted: Vec<ArchiveLine> = live.lines.drain(..drop).collect();
        for line in &evicted {
            track_missing_line(live, line);
        }
        drop as u64
    } else {
        0
    }
}

fn bake_archive_consumed(round: &mut RoundState, identity: LineIdentity) {
    let Some(consumed) = round.archive_consumed.remove(&identity) else {
        return;
    };
    let entry = round.archive_pool.entry(identity).or_default();
    entry.consumed = entry.consumed.saturating_add(consumed);
}

fn reclaim_archive_consumed(round: &mut RoundState) {
    while round.archive_consumed.len() > MAX_ARCHIVE_CONSUMED_ENTRIES {
        let Some(identity) = round.archive_consumed_order.pop_front() else {
            let Some(identity) = round.archive_consumed.keys().next().cloned() else {
                break;
            };
            bake_archive_consumed(round, identity);
            continue;
        };
        bake_archive_consumed(round, identity);
    }
}

/// 用已加载归档记录的身份计数净额（总账 - 已核销）一对一核销缺失项；
/// 同一归档出现只能消费一次，重读同一归档范围也不会重复核销。
fn reconcile_missing_with_archive(round: &mut RoundState, live: &mut LiveRoundState) -> u64 {
    if live.missing.is_empty() {
        return 0;
    }
    let keys: Vec<LineIdentity> = live.missing.keys().cloned().collect();
    let mut recovered = 0u64;
    for key in keys {
        let need = live.missing.get(&key).copied().unwrap_or(0);
        if need == 0 {
            continue;
        }
        let (loaded, baked) = round
            .archive_pool
            .get(&key)
            .map_or((0, 0), |entry| (entry.loaded, entry.consumed));
        let consumed = round.archive_consumed.get(&key).copied().unwrap_or(0);
        let available = loaded.saturating_sub(baked).saturating_sub(consumed);
        if available == 0 {
            continue;
        }
        let take = need.min(available);
        let value = round.archive_consumed.entry(key.clone()).or_insert(0);
        let newly_consumed = *value == 0;
        *value += take;
        if newly_consumed {
            round.archive_consumed_order.push_back(key.clone());
        }
        let remaining = need - take;
        if remaining == 0 {
            live.missing.remove(&key);
        } else {
            live.missing.insert(key, remaining);
        }
        live.missing_tracked = live.missing_tracked.saturating_sub(take);
        live.dropped = live.dropped.saturating_sub(take);
        recovered += take;
    }
    reclaim_archive_consumed(round);
    recovered
}

pub(crate) fn note_live_lines(s: &mut State, session_id: &str, lines: &[LogEntry]) {
    let Some(session) = persistent_session_for_runtime(s, session_id) else {
        return;
    };
    let dev_session_id = session.dev_session_id.clone();
    let Some(view) = view_for_session_mut(&mut s.persistent, &session) else {
        return;
    };
    let round_id = live_round_key(&session, view);
    let live = view.live_rounds.entry(round_id.clone()).or_default();
    for line in lines {
        live.seq += 1;
        let seq = live.seq;
        live.lines.push(archive_line_from_entry(seq, line));
    }
    let dropped_now = apply_live_cap(live);
    if dropped_now > 0 {
        if let Some(round) = s
            .persistent
            .sessions
            .get_mut(&dev_session_id)
            .and_then(|view| view.timelines.get_mut(&round_id))
        {
            round.archive_backfill_exhausted = false;
            round.archive_backfill_pending = false;
        }
    }
    s.persistent.bump();
    if dropped_now > 0 {
        // 有归档时立即从旧 EOF 追补（旧 archive_eof=true 也允许）；归档不可用则保留明确缺口。
        let _ = kick_live_backfill(s, &dev_session_id, &round_id);
        // 既有归档页已包含的缺失行立即按身份/次数一对一核销，无需等空追补页。
        let recovered = {
            let Some(view) = s.persistent.sessions.get_mut(&dev_session_id) else { return };
            let (timelines, live_rounds) = (&mut view.timelines, &mut view.live_rounds);
            match (timelines.get_mut(&round_id), live_rounds.get_mut(&round_id)) {
                (Some(round), Some(live)) => reconcile_missing_with_archive(round, live),
                _ => 0,
            }
        };
        if recovered > 0 {
            s.persistent.bump();
        }
    }
    s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
}

/// LogReset：清理旧实时缓冲并灌入重置快照（单次原子替换，后台会话同样生效）。
/// 尚未从归档补齐的淘汰缺口计数跨越 reset 保留，直到归档追补确认覆盖。
pub(crate) fn on_log_reset(s: &mut State, session_id: &str, lines: &[LogEntry]) {
    let Some(session) = persistent_session_for_runtime(s, session_id) else {
        return;
    };
    let dev_session_id = session.dev_session_id.clone();
    let Some(view) = view_for_session_mut(&mut s.persistent, &session) else {
        return;
    };
    let round_id = live_round_key(&session, view);
    let live = view.live_rounds.entry(round_id.clone()).or_default();
    let carried_dropped = live.dropped;
    live.lines.clear();
    live.seq = 0;
    // 保留 carried_dropped：归档不可用/尚未追补时，旧缺口不能被一次 reset 抹掉。
    live.dropped = carried_dropped;
    for line in lines {
        live.seq += 1;
        let seq = live.seq;
        live.lines.push(archive_line_from_entry(seq, line));
    }
    let dropped_now = apply_live_cap(live);
    let has_gap = live.dropped > 0;
    if dropped_now > 0 {
        if let Some(round) = s
            .persistent
            .sessions
            .get_mut(&dev_session_id)
            .and_then(|view| view.timelines.get_mut(&round_id))
        {
            round.archive_backfill_exhausted = false;
            round.archive_backfill_pending = false;
        }
    }
    s.persistent.bump();
    if has_gap {
        let _ = kick_live_backfill(s, &dev_session_id, &round_id);
        let recovered = {
            let Some(view) = s.persistent.sessions.get_mut(&dev_session_id) else { return };
            let (timelines, live_rounds) = (&mut view.timelines, &mut view.live_rounds);
            match (timelines.get_mut(&round_id), live_rounds.get_mut(&round_id)) {
                (Some(round), Some(live)) => reconcile_missing_with_archive(round, live),
                _ => 0,
            }
        };
        if recovered > 0 {
            s.persistent.bump();
        }
    }
    s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
}

/// 运行期日志流状态（断线/重连/缺行）：后台与选中会话都记入其当前轮次视图。
pub(crate) fn note_log_state(s: &mut State, session_id: &str, status: &LogStatus) {
    let Some(session) = persistent_session_for_runtime(s, session_id) else {
        return;
    };
    let Some(view) = view_for_session_mut(&mut s.persistent, &session) else {
        return;
    };
    let round_id = live_round_key(&session, view);
    let live = view.live_rounds.entry(round_id).or_default();
    if live.status.as_ref() == Some(status) {
        return;
    }
    live.status = Some(status.clone());
    if status.state == LogStreamState::Reconnecting && view.recovery.is_some() {
        view.recovery_await_round = None;
        view.set_recovery("实时流中断 · 等待恢复", RecoveryKind::Failed);
    } else if status.state == LogStreamState::Streaming
        && view.recovery.as_ref().is_some_and(|banner| banner.text.starts_with("实时流中断"))
    {
        view.recovery = None;
    }
    s.persistent.bump();
    s.mark_dirty(crate::region::LOG | crate::region::SIDEBAR | crate::region::STATUS);
}

/* ────────────────────────────── 视图渲染 ────────────────────────────── */

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tone {
    Normal,
    Muted,
    Warn,
    Success,
}

impl Tone {
    fn color(self, t: &tokens::Tokens) -> Color {
        match self {
            Tone::Normal => t.text1,
            Tone::Muted => t.text3,
            Tone::Warn => t.warn_ink,
            Tone::Success => t.success_ink,
        }
    }
}

#[derive(Clone)]
struct Badge {
    label: String,
    fg: Color,
    bg: Color,
}

#[derive(Clone)]
enum RowKind {
    LoadEarlier { label: String, disabled: bool },
    RoundHeader { round_id: String, label: String, interrupted: bool, loaded: bool },
    Gap { text: String },
    Meta { text: String, tone: Tone },
    Event {
        time: String,
        badge: Badge,
        text: String,
        tone: Tone,
    },
    Raw {
        time: String,
        badge: Badge,
        text: String,
        spans: Rc<[Span]>,
        tone: Tone,
    },
    LoadRound { round_id: String, label: String },
    Loading { text: String },
    Error { text: String, retry_round: Option<String>, key: String },
    LoadMoreEvents { round_id: String, label: String },
    LoadMoreArchive { round_id: String, label: String },
    Empty { text: String },
}

#[derive(Clone)]
struct TimelineRow {
    key: String,
    copy: String,
    kind: RowKind,
}

fn event_badge_text(event: &PersistentTimelineEvent) -> (&'static str, Badge, Tone) {
    // 事件来源：agent / device / system / human；agent 用强调蓝，设备绿色，系统灰，人类琥珀。
    let source = event.source.as_str();
    match source {
        "agent" => (
            "Agent",
            Badge { label: "Agent".into(), fg: Color::WHITE, bg: Color::TRANSPARENT },
            Tone::Normal,
        ),
        "device" => (
            "设备",
            Badge { label: "设备".into(), fg: Color::WHITE, bg: Color::TRANSPARENT },
            Tone::Normal,
        ),
        "human" => (
            "人类",
            Badge { label: "人类".into(), fg: Color::WHITE, bg: Color::TRANSPARENT },
            Tone::Normal,
        ),
        _ => (
            "系统",
            Badge { label: "系统".into(), fg: Color::WHITE, bg: Color::TRANSPARENT },
            Tone::Muted,
        ),
    }
}

fn event_text(event: &PersistentTimelineEvent, is_ssh: bool) -> String {
    let kind = event.kind.as_str();
    let detail = event.detail.trim();
    let base = match kind {
        "opened" => if is_ssh { "打开 SSH 会话" } else { "打开串口" }.to_string(),
        "closed" => {
            if is_ssh { "关闭 SSH 会话" } else { "关闭串口" }.to_string()
        }
        "attached" => "面板接入".to_string(),
        "disconnected" => "连接断开".to_string(),
        "reconnected" => "重新连接".to_string(),
        "interrupted" => {
            if detail == "host-restart" || detail == "host_restart" {
                "主机重启，本轮中断".to_string()
            } else {
                "本轮中断".to_string()
            }
        }
        "gap" => "日志缺口".to_string(),
        "state" => "状态变更".to_string(),
        "operation" => "操作".to_string(),
        "flash" => "烧录".to_string(),
        "" => "事件".to_string(),
        other => other.to_string(),
    };
    match (kind, detail) {
        (_, "") => base,
        ("opened" | "closed" | "attached", _) => base,
        ("interrupted", "host-restart" | "host_restart") => base,
        _ => format!("{base} · {detail}"),
    }
}

fn raw_badge_and_tone(line: &ArchiveLine, t: &tokens::Tokens) -> (Badge, Tone) {
    match line.s.as_str() {
        "rx" => {
            let lower = line.x.to_lowercase();
            let warn = ["disconnected", "error", "fail", "断连", "断开", "超时"]
                .iter()
                .any(|word| lower.contains(word));
            (
                Badge {
                    label: "设备".into(),
                    fg: t.shell_success_ink,
                    bg: t.success_soft,
                },
                if warn { Tone::Warn } else { Tone::Normal },
            )
        }
        "tx" => {
            if line.actor == "agent" {
                (
                    Badge {
                        label: "Agent".into(),
                        fg: t.accent_ink,
                        bg: t.accent_soft,
                    },
                    Tone::Normal,
                )
            } else if line.actor == "human" {
                (
                    Badge {
                        label: "人类".into(),
                        fg: t.warn_ink,
                        bg: t.warn_soft,
                    },
                    Tone::Normal,
                )
            } else {
                (
                    Badge {
                        label: "发送".into(),
                        fg: t.text2,
                        bg: t.bg2,
                    },
                    Tone::Normal,
                )
            }
        }
        "flash" => (
            Badge { label: "烧录".into(), fg: t.accent_ink, bg: t.accent_soft },
            Tone::Normal,
        ),
        _ => (
            Badge { label: "系统".into(), fg: t.warn_ink, bg: t.warn_soft },
            Tone::Warn,
        ),
    }
}

fn raw_text(line: &ArchiveLine) -> String {
    line.x
        .trim_end_matches(['\r', '\n'])
        .replace(['\r', '\n'], " ")
}

fn ansi_spans_for(raw: &str, base: Color, t: &tokens::Tokens) -> (String, Rc<[Span]>) {
    let segments = crate::log_model::ansi_segments(raw);
    let mut display = String::new();
    let mut spans: Vec<Span> = Vec::new();
    for (piece, code) in segments {
        let start = display.len();
        display.push_str(&piece);
        let end = display.len();
        if let Some(code) = code {
            spans.push(Span::new(start, end).color(ansi_span_color(code, t)));
        }
    }
    if display.is_empty() {
        display.push_str(raw);
    }
    let _ = base;
    (display, spans.into())
}

fn plain_archive_text(raw: &str) -> String {
    crate::log_model::ansi_segments(raw)
        .into_iter()
        .map(|(piece, _)| piece)
        .collect::<Vec<_>>()
        .join("")
}

fn gap_text(gap: &PersistentGap) -> String {
    let label = match gap.reason.as_str() {
        "archive-pruned" => "归档已裁剪",
        "archive-missing" => "归档缺失",
        "log-missing" => "日志缺失",
        "no-archive" => "暂无归档",
        other if !other.is_empty() => other,
        _ => "记录缺失",
    };
    if gap.reason == "archive-pruned" || gap.reason == "archive-missing" || gap.reason == "log-missing" {
        if gap.detail.is_empty() {
            format!("日志缺口：{label}（{}）", gap.reason)
        } else {
            format!("日志缺口：{label}（{} · {}）", gap.reason, gap.detail)
        }
    } else if gap.detail.is_empty() {
        format!("日志缺口：{label}")
    } else {
        format!("日志缺口：{label} · {}", gap.detail)
    }
}

fn badge_el(badge: &Badge, t: &tokens::Tokens) -> El {
    let (fg, bg) = if badge.bg == Color::TRANSPARENT {
        // event 徽标：按 source 分配色，使用与 raw 相同的语义令牌。
        match badge.label.as_str() {
            "Agent" => (t.accent_ink, t.accent_soft),
            "设备" => (t.shell_success_ink, t.success_soft),
            "人类" => (t.warn_ink, t.warn_soft),
            _ => (t.text2, t.bg2),
        }
    } else {
        (badge.fg, badge.bg)
    };
    el()
        .h(18.0)
        .min_w(38.0)
        .px(6.0)
        .radius(5.0)
        .fill(bg)
        .center()
        .child(text(badge.label.clone()).font(tokens::UI_10_STRONG).color(fg))
}

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct LineIdentity {
    t: Option<i64>,
    s: String,
    direction: String,
    actor: String,
    x: String,
}

/// 去重匹配文本：实时流已 `strip_ansi`，归档保留原始转义码；两边先按渲染层同一条
/// ANSI/控制符规则归一，再去掉行尾换行。原始归档 `x` 不做改动，继续供彩色 span 渲染。
fn archive_match_text(text: &str) -> String {
    crate::log_model::strip_terminal_sequences(text)
        .trim_end_matches(['\r', '\n'])
        .to_string()
}

fn line_identity(
    t: Option<f64>,
    s: &str,
    direction: &str,
    actor: &str,
    x: &str,
) -> LineIdentity {
    LineIdentity {
        t: t.filter(|value| value.is_finite()).map(|value| value.round() as i64),
        s: s.to_string(),
        direction: direction.to_string(),
        actor: actor.to_string(),
        x: archive_match_text(x),
    }
}

fn archive_line_identity(line: &ArchiveLine) -> LineIdentity {
    line_identity(line.t, &line.s, &line.direction, &line.actor, &line.x)
}

fn rows_for_session(s: &State, session: &SessionInfo, now_ms: f64, t: &tokens::Tokens) -> Vec<TimelineRow> {
    let Some(view) = s.persistent.sessions.get(&session.dev_session_id) else {
        return vec![TimelineRow {
            key: "persistent-empty".into(),
            copy: "正在加载会话…".into(),
            kind: RowKind::Empty { text: "正在加载会话…".into() },
        }];
    };
    let mut rows: Vec<TimelineRow> = Vec::new();
    let has_more = view.rounds_loaded && view.rounds_has_more;
    if !view.rounds_loaded && view.rounds_loading {
        rows.push(TimelineRow {
            key: "persistent-rounds-loading".into(),
            copy: "正在加载轮次…".into(),
            kind: RowKind::Loading { text: "正在加载轮次…".into() },
        });
    } else if has_more {
        let label = if view.rounds_loading {
            "正在加载更早轮次…".to_string()
        } else {
            format!(
                "加载更早轮次（已显示 {} / {}）",
                view.rounds.len(),
                view.rounds_total
            )
        };
        rows.push(TimelineRow {
            key: "persistent-load-earlier-rounds".into(),
            copy: label.clone(),
            kind: RowKind::LoadEarlier { label, disabled: view.rounds_loading },
        });
    }
    if let Some(error) = &view.rounds_error {
        rows.push(TimelineRow {
            key: "persistent-rounds-error".into(),
            copy: format!("轮次加载失败：{error} · 重试"),
            kind: RowKind::Error {
                text: format!("轮次加载失败：{error}"),
                retry_round: None,
                key: "persistent-retry-rounds".into(),
            },
        });
    }
    if view.rounds_loaded && view.rounds.is_empty() && view.rounds_error.is_none() {
        rows.push(TimelineRow {
            key: "persistent-rounds-empty".into(),
            copy: "暂无轮次".into(),
            kind: RowKind::Empty { text: "暂无轮次".into() },
        });
    }
    // 恢复横幅：待刷新/失败用提示样式，只有实际刷新成功后才用成功样式。
    if let Some(banner) = &view.recovery {
        rows.push(TimelineRow {
            key: "persistent-recovered-banner".into(),
            copy: banner.text.clone(),
            kind: RowKind::Meta {
                text: banner.text.clone(),
                tone: if banner.kind == RecoveryKind::Success { Tone::Success } else { Tone::Warn },
            },
        });
    }
    let is_ssh = session.session_type == "ssh";
    // 轮次按时间升序（旧→新）：Host 返回最新在前。
    for round in view.rounds.iter().rev() {
        let round_state = view.timelines.get(&round.round_id);
        let label = format_round_label(round.round_number, round.opened_at, now_ms);
        let loaded = round_state.is_some_and(|rs| rs.loaded());
        let interrupted = round.state == "interrupted"
            || round.close_reason == "host-restart"
            || round.close_reason == "host_restart";
        rows.push(TimelineRow {
            key: format!("persistent-round-{}", round.round_id),
            copy: label.clone(),
            kind: RowKind::RoundHeader {
                round_id: round.round_id.clone(),
                label,
                interrupted,
                loaded,
            },
        });
        if interrupted {
            let marker = if round.close_reason == "host-restart" || round.close_reason == "host_restart" {
                format!("本轮中断 · 主机重启（{}）", round.round_id)
            } else {
                format!("本轮中断（{}）", round.round_id)
            };
            rows.push(TimelineRow {
                key: format!("persistent-round-interrupted-{}", round.round_id),
                copy: marker.clone(),
                kind: RowKind::Meta {
                    text: marker,
                    tone: Tone::Warn,
                },
            });
        }
        if round.reconnects > 0 {
            let marker = format!("本轮重连 {} 次", round.reconnects);
            rows.push(TimelineRow {
                key: format!("persistent-round-reconnect-{}", round.round_id),
                copy: marker.clone(),
                kind: RowKind::Meta {
                    text: marker,
                    tone: Tone::Warn,
                },
            });
        }
        let gap_count = round.gap_count as usize;
        let Some(rs) = round_state else {
            rows.push(TimelineRow {
                key: format!("persistent-load-round-{}", round.round_id),
                copy: format!("加载第 {} 轮", round.round_number),
                kind: RowKind::LoadRound {
                    round_id: round.round_id.clone(),
                    label: format!("展开第 {} 轮 · 按需加载", round.round_number),
                },
            });
            continue;
        };
        if let Some(error) = &rs.error {
            rows.push(TimelineRow {
                key: format!("persistent-round-error-{}", round.round_id),
                copy: format!("第 {} 轮加载失败：{error}", round.round_number),
                kind: RowKind::Error {
                    text: format!("第 {} 轮加载失败：{error}", round.round_number),
                    retry_round: Some(round.round_id.clone()),
                    key: format!("persistent-retry-round-{}", round.round_id),
                },
            });
        }
        let mut merged_gaps: Vec<PersistentGap> = Vec::new();
        merge_gaps(&mut merged_gaps, &round.gaps);
        merge_gaps(&mut merged_gaps, &rs.gaps);
        if gap_count == 0 && merged_gaps.is_empty() && rs.error.is_some() {
            // 错误已单独显示。
        }
        if merged_gaps.is_empty() && gap_count > 0 {
            let marker = format!("日志缺口：共 {gap_count} 处");
            rows.push(TimelineRow {
                key: format!("persistent-gap-count-{}", round.round_id),
                copy: marker.clone(),
                kind: RowKind::Gap { text: marker },
            });
        }
        if !rs.loaded() && !rs.busy() {
            rows.push(TimelineRow {
                key: format!("persistent-load-round-{}", round.round_id),
                copy: format!("加载第 {} 轮", round.round_number),
                kind: RowKind::LoadRound {
                    round_id: round.round_id.clone(),
                    label: format!("展开第 {} 轮 · 按需加载", round.round_number),
                },
            });
            continue;
        }
        if rs.busy() && !rs.loaded() {
            rows.push(TimelineRow {
                key: format!("persistent-round-loading-{}", round.round_id),
                copy: format!("正在加载第 {} 轮…", round.round_number),
                kind: RowKind::Loading { text: format!("正在加载第 {} 轮…", round.round_number) },
            });
            continue;
        }
        // 合并事件 + 原始归档行 + 活动轮实时追加，按时间稳定排序。
        #[derive(Clone)]
        enum Item {
            Gap(PersistentGap),
            Event(PersistentTimelineEvent),
            Raw(ArchiveLine),
        }
        let mut items: Vec<(f64, u8, u64, Item)> = Vec::new();
        for (i, gap) in merged_gaps.iter().enumerate() {
            items.push((gap.at, 0, i as u64, Item::Gap(gap.clone())));
        }
        for event in &rs.events {
            items.push((event.at, 1, event.seq, Item::Event(event.clone())));
        }
        let mut raw_seq = 0u64;
        let mut archive_counts: HashMap<LineIdentity, u64> = HashMap::new();
        for line in &rs.raw_lines {
            raw_seq += 1;
            *archive_counts.entry(archive_line_identity(line)).or_insert(0) += 1;
            items.push((line.t.unwrap_or(0.0), 2, raw_seq, Item::Raw(line.clone())));
        }
        // 已被淘汰补缺消费的归档出现（含已回收并入归档索引的）仍作为归档行显示，
        // 但不能再次抵扣实时窗口中的同身份行，否则会静默少显示一条仍在窗口内的记录。
        for (identity, entry) in &rs.archive_pool {
            let consumed = entry
                .consumed
                .saturating_add(rs.archive_consumed.get(identity).copied().unwrap_or(0));
            if consumed > 0 {
                if let Some(remaining) = archive_counts.get_mut(identity) {
                    *remaining = remaining.saturating_sub(consumed);
                }
            }
        }
        // 所有归档页（含 >64 KiB 后页）与实时行做身份精确的一对多计数去重：
        // 相同文本但方向/来源/操作者/精确时间不同的独立记录都保留。
        let live_bucket = view.live_rounds.get(&round.round_id);
        let mut rendered_live_count = 0usize;
        if let Some(live_bucket) = live_bucket {
            for line in &live_bucket.lines {
                let identity = line_identity(line.t, &line.s, &line.direction, &line.actor, &line.x);
                if let Some(remaining) = archive_counts.get_mut(&identity) {
                    if *remaining > 0 {
                        *remaining -= 1;
                        continue;
                    }
                }
                raw_seq += 1;
                let mut line = line.clone();
                line.seq = 1_000_000 + line.seq;
                rendered_live_count += 1;
                items.push((line.t.unwrap_or(0.0), 3, raw_seq, Item::Raw(line)));
            }
        }
        items.sort_by(|a, b| {
            a.0.partial_cmp(&b.0)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.1.cmp(&b.1))
                .then(a.2.cmp(&b.2))
        });
        let mut gap_index = 0usize;
        let mut event_row_index = 0usize;
        let mut raw_row_index = 0usize;
        for (_, _, _, item) in items {
            match item {
                Item::Gap(gap) => {
                    let text = gap_text(&gap);
                    rows.push(TimelineRow {
                        key: format!("persistent-gap-{}-{}", round.round_id, gap_index),
                        copy: text.clone(),
                        kind: RowKind::Gap { text },
                    });
                    gap_index += 1;
                }
                Item::Event(event) => {
                    let (_, mut badge, tone) = event_badge_text(&event);
                    let (fg, bg) = badge_colors(&event.source, t);
                    badge.fg = fg;
                    badge.bg = bg;
                    let text = event_text(&event, is_ssh);
                    let mut tone = tone;
                    if event.kind == "interrupted" || event.kind == "gap" {
                        tone = Tone::Warn;
                    } else if event.kind == "reconnected" || event.kind == "opened" {
                        tone = Tone::Normal;
                    }
                    let time = format_event_time(event.at);
                    let copy = format!("{time} [{}] {text}", badge.label);
                    rows.push(TimelineRow {
                        key: format!(
                            "persistent-event-{}-{}",
                            round.round_id,
                            if event.seq > 0 { event.seq } else { event_row_index as u64 }
                        ),
                        copy,
                        kind: RowKind::Event { time, badge, text, tone },
                    });
                    event_row_index += 1;
                }
                Item::Raw(line) => {
                    let (badge, tone) = raw_badge_and_tone(&line, t);
                    let raw = raw_text(&line);
                    let copy_text = plain_archive_text(&raw);
                    let (display, spans) = ansi_spans_for(&raw, tone.color(t), t);
                    let time = format_event_time(line.t.unwrap_or(0.0));
                    let copy = format!("{time} [{}] {copy_text}", badge.label);
                    rows.push(TimelineRow {
                        key: format!("persistent-raw-{}-{}", round.round_id, line.seq.max(raw_row_index as u64 + 1)),
                        copy,
                        kind: RowKind::Raw { time, badge, text: display, spans, tone },
                    });
                    raw_row_index += 1;
                }
            }
        }
        if rs.events_total > rs.events.len() as u64 && !rs.busy() {
            rows.push(TimelineRow {
                key: format!("persistent-load-more-events-{}", round.round_id),
                copy: format!("加载更多事件（已显示 {} / {}）", rs.events.len(), rs.events_total),
                kind: RowKind::LoadMoreEvents {
                    round_id: round.round_id.clone(),
                    label: format!(
                        "加载更多事件（已显示 {} / {}）",
                        rs.events.len(),
                        rs.events_total
                    ),
                },
            });
        }
        if rs.archive_loading && rs.archive_loaded && !rs.archive_eof {
            rows.push(TimelineRow {
                key: format!("persistent-archive-loading-{}", round.round_id),
                copy: "正在加载更多原始流…".into(),
                kind: RowKind::Loading { text: "正在加载更多原始流…".into() },
            });
        }
        if !rs.archive_available {
            let reason = if rs.archive_reason.is_empty() { "no-archive" } else { rs.archive_reason.as_str() };
            if reason != "no-archive"
                && !merged_gaps.iter().any(|gap| gap.reason == reason || gap.reason.starts_with("archive") || gap.reason == "log-missing")
            {
                let text = gap_text(&PersistentGap {
                    at: round.opened_at,
                    reason: reason.to_string(),
                    detail: String::new(),
                    directory_name: round.archive_directory_name.clone(),
                });
                rows.push(TimelineRow {
                    key: format!("persistent-gap-archive-{}", round.round_id),
                    copy: text.clone(),
                    kind: RowKind::Gap { text },
                });
            }
        }
        if rs.archive_bad_lines > 0 {
            let text = format!("归档含 {} 行损坏记录（已跳过）", rs.archive_bad_lines);
            rows.push(TimelineRow {
                key: format!("persistent-archive-bad-{}", round.round_id),
                copy: text.clone(),
                kind: RowKind::Gap { text },
            });
        }
        if let Some(live_bucket) = live_bucket {
            if live_bucket.dropped > 0 {
                let unverified = live_bucket.missing_unverified;
                let tracked = live_bucket.missing_tracked;
                let recoverability = if !rs.archive_available {
                    "归档不可用，无法补齐"
                } else if rs.archive_backfill_exhausted {
                    "归档追补后仍缺行，无法补齐"
                } else if rs.archive_loading {
                    "正在从归档旧 EOF 追补"
                } else if rs.archive_eof {
                    "可从归档旧 EOF 追补"
                } else {
                    "归档可继续补齐"
                };
                let detail = if !rs.archive_available {
                    if unverified > 0 {
                        format!("归档不可用，含 {unverified} 条未核实缺口，无法补齐")
                    } else {
                        recoverability.to_string()
                    }
                } else if unverified > 0 {
                    if tracked > 0 {
                        format!(
                            "含 {unverified} 条未核实缺口，超出核验容量，无法自动核销；可核验 {tracked} 条：{recoverability}"
                        )
                    } else {
                        format!("含 {unverified} 条未核实缺口，超出核验容量，无法自动核销")
                    }
                } else {
                    recoverability.to_string()
                };
                let text = format!(
                    "实时缓冲超出上限，已淘汰 {} 条较旧行（{detail}）",
                    live_bucket.dropped
                );
                rows.push(TimelineRow {
                    key: format!("persistent-live-dropped-{}", round.round_id),
                    copy: text.clone(),
                    kind: RowKind::Gap { text },
                });
            }
            if let Some(status) = &live_bucket.status {
                let mut parts: Vec<String> = Vec::new();
                if status.state != LogStreamState::Streaming {
                    let reason = if status.reason.trim().is_empty() {
                        "连接中断"
                    } else {
                        status.reason.trim()
                    };
                    parts.push(format!("实时流中断：{reason}"));
                }
                if status.reconnects > 0 {
                    parts.push(format!("重连 {} 次", status.reconnects));
                }
                if status.gap_lines > 0 {
                    parts.push(format!("缺行 {}", status.gap_lines));
                }
                if status.server_dropped_lines > 0 {
                    parts.push(format!("服务端丢弃 {}", status.server_dropped_lines));
                }
                if status.snapshot_truncated_lines > 0 {
                    parts.push(format!("快照截断 {}", status.snapshot_truncated_lines));
                }
                if !parts.is_empty() {
                    let text = format!("实时流状态 · {}", parts.join(" · "));
                    rows.push(TimelineRow {
                        key: format!("persistent-live-status-{}", round.round_id),
                        copy: text.clone(),
                        kind: RowKind::Gap { text },
                    });
                }
            }
        }
        let live_gap = live_bucket.map_or(0, |bucket| bucket.dropped);
        let more_regular = rs.archive_available
            && !rs.archive_eof
            && rs.next_offset_bytes > 0;
        let gap_tail = rs.archive_available
            && rs.archive_eof
            && live_gap > 0
            && !rs.archive_backfill_exhausted;
        if (more_regular || gap_tail) && !rs.archive_loading && !rs.busy() {
            let label = if gap_tail {
                format!("从归档旧 EOF 追补缺口（仍缺 {} 条）", live_gap)
            } else {
                format!(
                    "加载更多原始流（已加载 {} 行）",
                    rs.raw_lines.len() + rendered_live_count
                )
            };
            rows.push(TimelineRow {
                key: format!("persistent-load-more-archive-{}", round.round_id),
                copy: label.clone(),
                kind: RowKind::LoadMoreArchive {
                    round_id: round.round_id.clone(),
                    label,
                },
            });
        }
        if rs.loaded() && rs.events.is_empty() && rs.raw_lines.is_empty() && rendered_live_count == 0 && merged_gaps.is_empty() && rs.archive_available && rs.archive_eof && rs.events_total == 0 {
            let marker = "本轮暂无记录".to_string();
            rows.push(TimelineRow {
                key: format!("persistent-round-empty-{}", round.round_id),
                copy: marker.clone(),
                kind: RowKind::Empty { text: marker },
            });
        }
    }
    if rows.is_empty() {
        rows.push(TimelineRow {
            key: "persistent-empty".into(),
            copy: "暂无会话记录".into(),
            kind: RowKind::Empty { text: "暂无会话记录".into() },
        });
    }
    rows
}

fn badge_colors(source: &str, t: &tokens::Tokens) -> (Color, Color) {
    match source {
        "agent" => (t.accent_ink, t.accent_soft),
        "device" => (t.shell_success_ink, t.success_soft),
        "human" => (t.warn_ink, t.warn_soft),
        _ => (t.text2, t.bg2),
    }
}

fn build_timeline_row(item: &TimelineRow, theme: &tokens::Tokens, dev_session_id: &str, round_hint: &str) -> El {
    let base = row()
        .key(item.key.clone())
        .w_full()
        .h(ROW_HEIGHT)
        .px(14.0)
        .items_center()
        .gap(8.0)
        .hover_fill(theme.bg2)
        .hover_motion(
            Curve::tween(0.08, Easing::EASE_OUT),
            Curve::tween(0.08, Easing::EASE_OUT),
        );
    match &item.kind {
        RowKind::LoadEarlier { label, disabled } => {
            let dev = dev_session_id.to_string();
            let is_disabled = *disabled;
            let mut el = base
                .justify_center()
                .focusable(!is_disabled)
                .disabled(is_disabled)
                .role("button")
                .label(label.clone())
                .child(
                    text(label.clone())
                        .font(tokens::UI_12_MED)
                        .color(if is_disabled { theme.text3 } else { theme.accent_ink }),
                );
            if !is_disabled {
                el = el.on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    load_more_rounds(s, &dev);
                });
            }
            el
        }
        RowKind::RoundHeader { round_id, label, interrupted, loaded } => {
            let rid = round_id.clone();
            let dev = dev_session_id.to_string();
            let is_loaded = *loaded;
            let line = el().h(1.0).grow(1.0).fill(theme.border2);
            let mut header = base
                .gap(10.0)
                .focusable(true)
                .role("button")
                .label(label.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    if !is_loaded {
                        load_round_timeline(s, &dev, &rid);
                    }
                })
                .child(line.clone())
                .child(
                    text(label.clone())
                        .font(tokens::UI_12_MED)
                        .color(if *interrupted { theme.warn_ink } else { theme.text2 }),
                )
                .child(line);
            if *interrupted {
                header = header.key(format!("persistent-round-{}", round_id));
            }
            header
        }
        RowKind::Gap { text: label } => base
            .fill(theme.warn_soft)
            .child(text("⚠").font(tokens::UI_12).color(theme.warn_ink))
            .child(
                text(label.clone())
                    .font(tokens::UI_12_MED)
                    .color(theme.warn_ink)
                    .max_lines(1)
                    .truncate()
                    .selectable(true),
            )
            .child(el().grow(1.0)),
        RowKind::Meta { text: label, tone, .. } => base
            .fill(if *tone == Tone::Success { theme.success_soft } else { theme.warn_soft })
            .child(el().w(68.0))
            .child(
                text(label.clone())
                    .font(tokens::UI_11)
                    .color(tone.color(theme))
                    .max_lines(1)
                    .truncate()
                    .selectable(true),
            )
            .child(el().grow(1.0)),
        RowKind::Event { time, badge, text: label, tone } => base
            .child(
                text(time.clone())
                    .font(tokens::MONO_11)
                    .color(theme.text3)
                    .w(64.0)
                    .max_lines(1)
                    .selectable(true),
            )
            .child(badge_el(badge, theme))
            .child(
                text(label.clone())
                    .font(tokens::UI_12)
                    .color(tone.color(theme))
                    .max_lines(1)
                    .truncate()
                    .grow(1.0)
                    .selectable(true),
            ),
        RowKind::Raw { time, badge, text: label, spans, tone } => {
            let mut content = text(label.clone())
                .font(tokens::MONO_12)
                .color(tone.color(theme))
                .max_lines(1)
                .truncate()
                .grow(1.0)
                .selectable(true);
            if !spans.is_empty() {
                content = content.spans_shared(Rc::clone(spans));
            }
            base
                .child(
                    text(time.clone())
                        .font(tokens::MONO_11)
                        .color(theme.text3)
                        .w(64.0)
                        .max_lines(1)
                        .selectable(true),
                )
                .child(badge_el(badge, theme))
                .child(content)
        }
        RowKind::LoadRound { round_id, label } => {
            let rid = round_id.clone();
            let dev = dev_session_id.to_string();
            base.pl(48.0)
                .focusable(true)
                .role("button")
                .label(label.clone())
                .hover_fill(theme.bg2)
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    load_round_timeline(s, &dev, &rid);
                })
                .child(
                    text(label.clone())
                        .font(tokens::UI_12)
                        .color(theme.accent_ink),
                )
                .child(el().grow(1.0))
        }
        RowKind::Loading { text: label } => base
            .justify_center()
            .child(
                text(label.clone())
                    .font(tokens::UI_12)
                    .color(theme.text3),
            ),
        RowKind::Error { text: label, retry_round, key } => {
            let dev = dev_session_id.to_string();
            let rid = retry_round.clone();
            base.fill(theme.danger_soft)
                .child(
                    text(label.clone())
                        .font(tokens::UI_12)
                        .color(theme.danger_ink)
                        .max_lines(1)
                        .truncate()
                        .grow(1.0),
                )
                .child(
                    el()
                        .key(key.clone())
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(theme.bg2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label(format!("重试 {}", round_hint))
                        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                            match &rid {
                                Some(round_id) => retry_round_timeline(s, &dev, round_id),
                                None => retry_rounds(s, &dev),
                            }
                        })
                        .child(text("重试").font(tokens::UI_11).color(theme.danger_ink)),
                )
        }
        RowKind::LoadMoreEvents { round_id, label } => {
            let rid = round_id.clone();
            let dev = dev_session_id.to_string();
            base.pl(48.0)
                .focusable(true)
                .role("button")
                .label(label.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    load_more_events(s, &dev, &rid);
                })
                .child(text(label.clone()).font(tokens::UI_12).color(theme.accent_ink))
                .child(el().grow(1.0))
        }
        RowKind::LoadMoreArchive { round_id, label } => {
            let rid = round_id.clone();
            let dev = dev_session_id.to_string();
            base.pl(48.0)
                .focusable(true)
                .role("button")
                .label(label.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    let eof_gap = s
                        .persistent
                        .sessions
                        .get(&dev)
                        .and_then(|view| {
                            let dropped = view
                                .live_rounds
                                .get(&rid)
                                .map_or(0, |live| live.dropped);
                            view.timelines
                                .get(&rid)
                                .filter(|round| round.archive_eof && dropped > 0)
                                .map(|_| ())
                        })
                        .is_some();
                    if eof_gap {
                        retry_archive_gap(s, &dev, &rid);
                    } else {
                        request_next_archive(s, &dev, &rid);
                    }
                })
                .child(text(label.clone()).font(tokens::UI_12).color(theme.accent_ink))
                .child(el().grow(1.0))
        }
        RowKind::Empty { text: label } => base
            .justify_center()
            .child(
                text(label.clone())
                    .font(tokens::UI_12)
                    .color(theme.text3),
            ),
    }
}

fn header_status(session: &SessionInfo) -> (&'static str, TopicStatusKind) {
    let status = topic_status(session);
    match status.kind {
        TopicStatusKind::Active => ("已连接", TopicStatusKind::Active),
        TopicStatusKind::Opening => ("打开中", TopicStatusKind::Opening),
        TopicStatusKind::Interrupted => ("已中断", TopicStatusKind::Interrupted),
        TopicStatusKind::Error => ("连接失败", TopicStatusKind::Error),
        TopicStatusKind::Offline => ("未连接", TopicStatusKind::Offline),
    }
}

fn persistent_header(s: &State, session: &SessionInfo, t: &tokens::Tokens) -> El {
    let title = topic_label(session);
    let object = object_label(session);
    let endpoint = if session.session_type == "ssh" {
        if !session.user.is_empty() && !session.host.is_empty() {
            format!("{}@{}", session.user, session.host)
        } else if !session.host.is_empty() {
            session.host.clone()
        } else {
            object.clone()
        }
    } else if !session.path.is_empty() {
        if session.baud > 0 {
            format!("{} · {}", session.path, session.baud)
        } else {
            session.path.clone()
        }
    } else {
        session.endpoint()
    };
    let (status_label, kind) = header_status(session);
    let status_color = status_dot_color(kind, t);
    let status_text_color = status_label_color(kind, t);
    let subtitle = format!("{object} · {endpoint}");
    let gap_badge = if session.gap_count > 0 {
        Some(format!("缺口 {}", session.gap_count))
    } else if session.interrupted {
        Some("中断".to_string())
    } else {
        None
    };
    let mut head = col()
        .key("persistent-header")
        .w_full()
        .fill(t.bg0)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .px(22.0)
        .pt(14.0)
        .pb(12.0)
        .gap(4.0)
        .child(
            row()
                .w_full()
                .items_center()
                .gap(8.0)
                .child(
                    text(title)
                        .key("persistent-title")
                        .font(tokens::UI_18_24_STRONG)
                        .color(t.text1)
                        .grow(1.0)
                        .max_lines(1)
                        .truncate()
                        .selectable(true),
                )
                .child(
                    row()
                        .key("persistent-status")
                        .h(22.0)
                        .px(8.0)
                        .radius(999.0)
                        .fill(if kind == TopicStatusKind::Active { t.success_soft } else if kind == TopicStatusKind::Offline { t.bg2 } else { t.warn_soft })
                        .items_center()
                        .gap(5.0)
                        .child(
                            crate::icons::dot(6.0, status_color)
                                .key("persistent-status-dot"),
                        )
                        .child(
                            text(status_label)
                                .key("persistent-status-text")
                                .font(tokens::UI_11)
                                .color(status_text_color),
                        ),
                ),
        )
        .child(
            row()
                .w_full()
                .items_center()
                .gap(8.0)
                .child(
                    text(subtitle)
                        .key("persistent-subtitle")
                        .font(tokens::UI_12)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate()
                        .selectable(true),
                )
                .child({
                    let mut meta = row().items_center().gap(6.0);
                    if !session.topic_name.is_empty() {
                        meta = meta.child(
                            text(format!("主题 · {}", session.topic_name))
                                .font(tokens::UI_11)
                                .color(t.text2),
                        );
                    }
                    meta
                })
                .child(el().grow(1.0))
                .child({
                    if let Some(label) = gap_badge {
                        let is_gap = session.gap_count > 0;
                        row()
                            .key("persistent-header-gap")
                            .h(20.0)
                            .px(7.0)
                            .radius(6.0)
                            .fill(if is_gap { t.warn_soft } else { t.warn_soft })
                            .center()
                            .child(
                                text(label)
                                    .font(tokens::UI_10_5)
                                    .color(t.warn_ink),
                            )
                    } else {
                        el().w(0.0)
                    }
                }),
        );
    if s.host_mode && crate::startup::confirmed(s) {
        if let Some(error) = host_error_banner(s, t) {
            head = head.child(error);
        }
    }
    head
}

fn host_error_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    let error = s.host_action_error.as_deref()?;
    Some(
        row()
            .key("host-action-error")
            .w_full()
            .min_h(32.0)
            .px(10.0)
            .py(5.0)
            .radius(8.0)
            .fill(t.danger_soft)
            .items_center()
            .gap(7.0)
            .role("alert")
            .child(crate::icons::dot(6.0, t.danger))
            .child(
                text(error.to_string())
                    .key("host-action-error-text")
                    .font(tokens::UI_12)
                    .color(t.danger)
                    .max_lines(2)
                    .grow(1.0),
            ),
    )
}

fn timeline_view(s: &State, session: &SessionInfo, t: &tokens::Tokens) -> El {
    let dev_session_id = session.dev_session_id.clone();
    let now_ms = now_epoch_ms();
    let rows = Rc::new(rows_for_session(s, session, now_ms, t));
    let copy_texts: Rc<Vec<String>> = Rc::new(rows.iter().map(|row| row.copy.clone()).collect());
    let revision = s.persistent.revision;
    let row_count = rows.len();
    let rows_for_key = Rc::clone(&rows);
    let rows_for_build = Rc::clone(&rows);
    let dev_for_visible = dev_session_id.clone();
    let dev_for_at = dev_session_id.clone();
    let dev_for_far = dev_session_id.clone();
    let dev_for_near = dev_session_id.clone();
    let theme = *t;
    let view_state = s.persistent.sessions.get(&dev_session_id);
    let pin_bottom = view_state.map_or(true, |view| view.pin_bottom);
    let show_back = view_state.is_some_and(|view| view.show_back_to_bottom);
    let at_bottom = view_state.and_then(|view| view.at_bottom);
    let timeline = col()
        .key("persistent-timeline")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg0)
        .scroll(ScrollSpec { stick_bottom: pin_bottom })
        .scroll_anchor()
        .freeze_while_selected(true)
        .focusable(true)
        .role("region")
        .label("持久会话时间线")
        .on_at_bottom_if(move |s: &mut State, at: bool| {
            let changed = if let Some(view) = s.persistent.sessions.get_mut(&dev_for_at) {
                let previous = view.at_bottom;
                view.at_bottom = Some(at);
                if previous.is_none() || previous == Some(at) {
                    false
                } else if !at && view.pin_bottom {
                    view.pin_bottom = false;
                    view.follow_suspended = true;
                    true
                } else if at && view.follow_suspended {
                    view.follow_suspended = false;
                    view.pin_bottom = true;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if changed {
                s.mark_dirty(crate::region::LOG);
            }
            changed
        })
        .on_scroll_tail_gap_if(80.0, move |s: &mut State, far: bool| {
            let dev = dev_for_far.clone();
            let changed = if let Some(view) = s.persistent.sessions.get_mut(&dev) {
                if view.show_back_to_bottom != far {
                    view.show_back_to_bottom = far;
                    true
                } else {
                    false
                }
            } else {
                false
            };
            if changed {
                s.mark_dirty(crate::region::LOG);
            }
            changed
        })
        .on_near_top_if(120.0, move |s: &mut State, near: bool| {
            let dev = dev_for_near.clone();
            let should_load = if let Some(view) = s.persistent.sessions.get_mut(&dev) {
                let changed = view.near_top != near;
                view.near_top = near;
                let load = changed && near && view.has_more_rounds();
                (changed, load)
            } else {
                (false, false)
            };
            if should_load.1 {
                load_more_rounds(s, &dev);
            }
            should_load.0
        })
        .child(
            col()
                .key("persistent-rows")
                .w_full()
                .pb(12.0)
                .growth(GrowthSpec::default())
                .selection_group(true)
                .virtual_rows_key_with(
                    row_count,
                    ROW_HEIGHT,
                    move |_s: &State, i, emit| {
                        if let Some(row) = rows_for_key.get(i) {
                            emit(&row.key);
                        } else {
                            emit("persistent-missing");
                        }
                    },
                    move |_s: &State, i| {
                        let Some(item_row) = rows_for_build.get(i) else {
                            return row().h(0.0);
                        };
                        let round_hint = match &item_row.kind {
                            RowKind::RoundHeader { round_id, .. } => round_id.as_str(),
                            RowKind::Error { retry_round: Some(id), .. } => id.as_str(),
                            _ => "",
                        };
                        build_timeline_row(item_row, &theme, &dev_for_visible, round_hint)
                    },
                )
                .virtual_rows_version(revision)
                .virtual_overscan(0.5, 0.25)
                .virtual_document_copy(revision, move |range| {
                    let start = range.start();
                    let end = range.end();
                    let srow = start.row_index();
                    let erow = end.row_index();
                    if srow == erow {
                        return copy_texts
                            .get(srow)?
                            .get(start.byte_offset()..end.byte_offset())
                            .map(str::to_owned);
                    }
                    let mut out = String::new();
                    out.push_str(copy_texts.get(srow)?.get(start.byte_offset()..)?);
                    for r in (srow + 1)..erow {
                        out.push('\n');
                        out.push_str(copy_texts.get(r)?);
                    }
                    out.push('\n');
                    out.push_str(copy_texts.get(erow)?.get(..end.byte_offset())?);
                    Some(out)
                }),
        );
    let _ = at_bottom;
    let mut wrap = col()
        .key("persistent-timeline-wrap")
        .w_full()
        .grow(1.0)
        .min_h(0.0);
    wrap = wrap.child(timeline);
    if show_back {
        let dev = dev_session_id.clone();
        wrap = wrap.child(
            row()
                .absolute(0.0, 0.0)
                .w_full()
                .h_full()
                .items_end()
                .justify_end()
                .pr(22.0)
                .pb(18.0)
                .child(
                    row()
                        .key("persistent-back-to-bottom")
                        .h(30.0)
                        .px(12.0)
                        .radius(15.0)
                        .fill(t.bg3)
                        .border(0.5, t.border3)
                        .items_center()
                        .gap(6.0)
                        .focusable(true)
                        .role("button")
                        .label("回到底部")
                        .on_press(move |s: &mut State, tx: &mut rune::Tx| {
                            if let Some(view) = s.persistent.sessions.get_mut(&dev) {
                                view.pin_bottom = true;
                                view.follow_suspended = false;
                                view.show_back_to_bottom = false;
                            }
                            tx.scroll_to_bottom("persistent-timeline");
                        })
                        .child(crate::icons::tri_down(8.0, 6.0, t.text2))
                        .child(text("回到底部").font(tokens::UI_12_MED).color(t.text1)),
                ),
        );
    }
    wrap
}

pub(crate) fn pane(s: &State, session: &SessionInfo, t: &tokens::Tokens) -> El {
    col()
        .key("persistent-pane")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg0)
        .child(persistent_header(s, session, t))
        .child(timeline_view(s, session, t))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_adapter::{apply_host_event, select_host_session};
    use crate::host_source::{HostEvent, PersistentRoundsPage};
    use std::sync::mpsc::{Receiver, sync_channel};
    use rune::TextEdit;

    fn persistent_session(
        id: &str,
        project: &str,
        object_key: &str,
        object_name: &str,
        topic_name: &str,
        is_default: bool,
        state: &str,
        presence: &str,
        live_session_id: &str,
        path: &str,
        round_count: u64,
        latest_round: u64,
        active_round_id: &str,
        interrupted: bool,
        gap_count: u64,
        close_reason: &str,
    ) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: if topic_name.is_empty() && is_default { path.to_string() } else { topic_name.to_string() },
            path: path.to_string(),
            baud: 115200,
            project: project.to_string(),
            project_key: project.to_string(),
            object_key: object_key.to_string(),
            session_type: "serial".to_string(),
            state: state.to_string(),
            presence: presence.to_string(),
            active: false,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: "human".to_string(),
            agent: String::new(),
            opened_at: now_epoch_ms() - 3_600_000.0,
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
            dev_session_id: id.to_string(),
            topic_id: if is_default { "default".to_string() } else { format!("topic-{id}") },
            topic_name: if is_default { String::new() } else { topic_name.to_string() },
            is_default,
            round_count,
            active_round_id: active_round_id.to_string(),
            interrupted,
            gap_count,
            close_reason: close_reason.to_string(),
            live_session_id: live_session_id.to_string(),
            object_name: object_name.to_string(),
            topic_count: 1,
            latest_round_number: latest_round,
            debug: None,
        }
    }

    fn legacy_session(id: &str, project: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: "COM9".to_string(),
            path: "COM9".to_string(),
            baud: 115200,
            project: project.to_string(),
            project_key: project.to_string(),
            object_key: String::new(),
            session_type: "serial".to_string(),
            state: "open".to_string(),
            presence: "online".to_string(),
            active: true,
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
            live_session_id: id.to_string(),
            object_name: String::new(),
            topic_count: 0,
            latest_round_number: 0,
            debug: None,
        }
    }

    fn state_with(sessions: Vec<SessionInfo>, select_id: &str) -> (State, Receiver<HostCommand>) {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.live = false;
        let (tx, rx) = sync_channel(256);
        s.host_cmd = Some(tx);
        let mut list = sessions;
        if let Some(session) = list.iter_mut().find(|session| session.id == select_id) {
            session.active = true;
        }
        apply_host_event(&mut s, HostEvent::Sessions(list));
        if s.host_selected.as_deref() != Some(select_id) {
            let _ = select_host_session(&mut s, select_id);
        }
        (s, rx)
    }

    fn expect_rounds_command(rx: &Receiver<HostCommand>) -> (u64, String, u64, u64) {
        loop {
            match rx.try_recv().expect("rounds command") {
                HostCommand::PersistentRounds { request_id, dev_session_id, offset, limit, cursor } => {
                    assert!(cursor.is_none(), "legacy offset helper 不应收到 cursor: {cursor:?}");
                    return (request_id, dev_session_id, offset, limit);
                }
                HostCommand::Activate(_) => continue,
                other => panic!("expected PersistentRounds, got {other:?}"),
            }
        }
    }

    fn expect_timeline_command(rx: &Receiver<HostCommand>) -> (u64, String, String, u64, u64, Option<u64>) {
        loop {
            match rx.try_recv().expect("timeline command") {
                HostCommand::PersistentTimeline {
                    request_id,
                    dev_session_id,
                    round_id,
                    event_offset,
                    event_limit,
                    offset_bytes,
                    max_bytes,
                } => {
                    let _ = event_limit;
                    return (request_id, dev_session_id, round_id, event_offset, offset_bytes, max_bytes);
                }
                HostCommand::Activate(_) => continue,
                other => panic!("expected PersistentTimeline, got {other:?}"),
            }
        }
    }

    fn gap(at: f64, reason: &str, detail: &str) -> PersistentGap {
        PersistentGap {
            at,
            reason: reason.to_string(),
            detail: detail.to_string(),
            directory_name: "sess-dir".to_string(),
        }
    }

    fn round(
        id: &str,
        number: u64,
        opened_at: f64,
        state: &str,
        close_reason: &str,
        reconnects: u64,
        gaps: Vec<PersistentGap>,
    ) -> PersistentRoundSummary {
        PersistentRoundSummary {
            round_id: id.to_string(),
            run_id: id.to_string(),
            round_number: number,
            dev_session_id: "ps_1".to_string(),
            state: state.to_string(),
            opened_at,
            closed_at: None,
            close_reason: close_reason.to_string(),
            generation: 1,
            reconnects,
            event_count: 2,
            gap_count: gaps.len() as u64,
            archive_available: true,
            archive_directory_name: "sess-dir".to_string(),
            gaps,
        }
    }

    fn event(seq: u64, at: f64, kind: &str, source: &str, detail: &str) -> PersistentTimelineEvent {
        PersistentTimelineEvent {
            seq,
            at,
            kind: kind.to_string(),
            source: source.to_string(),
            generation: 1,
            actor: source.to_string(),
            actor_kind: "shell".to_string(),
            agent: if source == "agent" { "codex".to_string() } else { String::new() },
            detail: detail.to_string(),
        }
    }

    struct RawLine<'a> {
        t: f64,
        s: &'a str,
        x: &'a str,
        actor: Option<&'a str>,
    }

    fn raw<'a>(t: f64, s: &'a str, x: &'a str) -> RawLine<'a> {
        RawLine { t, s, x, actor: None }
    }

    fn raw_actor<'a>(t: f64, s: &'a str, x: &'a str, actor: &'a str) -> RawLine<'a> {
        RawLine { t, s, x, actor: Some(actor) }
    }

    fn encode_raw(lines: &[RawLine<'_>]) -> (String, u64) {
        let mut text = String::new();
        for line in lines {
            let escaped = line
                .x
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
                .replace('\x1b', "\\u001b");
            let actor = line
                .actor
                .map(|actor| format!(r#","actor":"{actor}""#))
                .unwrap_or_default();
            text.push_str(&format!(
                r#"{{"t":{:.0},"s":"{}","x":"{}"{}}}"#,
                line.t, line.s, escaped, actor
            ));
            text.push('\n');
        }
        let bytes = text.len() as u64;
        (STANDARD.encode(text.as_bytes()), bytes)
    }

    fn timeline(
        round_summary: &PersistentRoundSummary,
        events: Vec<PersistentTimelineEvent>,
        raw_lines: &[RawLine<'_>],
        available: bool,
        reason: &str,
        gaps: Vec<PersistentGap>,
        eof: bool,
        events_total: u64,
    ) -> PersistentTimeline {
        let (encoded, bytes) = if available {
            encode_raw(raw_lines)
        } else {
            (String::new(), 0)
        };
        PersistentTimeline {
            dev_session_id: round_summary.dev_session_id.clone(),
            round: round_summary.clone(),
            events_total: events_total.max(events.len() as u64),
            events,
            archive_available: available,
            archive_bytes_base64: encoded,
            archive_eof: eof,
            archive_reason: reason.to_string(),
            archive_bad_lines: 0,
            next_offset_bytes: bytes,
            gaps,
        }
    }

    fn respond_rounds(
        s: &mut State,
        rx: &Receiver<HostCommand>,
        total: u64,
        rounds: Vec<PersistentRoundSummary>,
    ) -> (u64, String) {
        let (request_id, dev, offset, limit) = expect_rounds_command(rx);
        let has_more = total > offset.saturating_add(rounds.len() as u64);
        let page = PersistentRoundsPage {
            dev_session_id: dev.clone(),
            total,
            offset,
            limit,
            rounds,
            next_cursor: None,
            has_more,
        };
        apply_host_event(
            s,
            HostEvent::PersistentRounds {
                request_id,
                dev_session_id: dev.clone(),
                offset,
                cursor: None,
                outcome: Ok(page),
            },
        );
        (request_id, dev)
    }

    fn respond_timeline(
        s: &mut State,
        rx: &Receiver<HostCommand>,
        result: PersistentTimeline,
    ) {
        let (request_id, dev, round_id, event_offset, offset_bytes, _max) = expect_timeline_command(rx);
        apply_host_event(
            s,
            HostEvent::PersistentTimeline {
                request_id,
                dev_session_id: dev,
                round_id,
                event_offset,
                offset_bytes,
                outcome: Ok(result),
            },
        );
    }

    fn render(s: State, w: f32, h: f32, scale: f32) -> rune::Runtime<State> {
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, scale));
        rt.frame(0.0);
        rt.frame(0.0);
        rt
    }

    fn settle(rt: &mut rune::Runtime<State>) {
        for _ in 0..30 {
            rt.frame(0.02);
        }
    }

    fn find_key(rt: &rune::Runtime<State>, key: &str) -> Option<rune::ElementInfo> {
        rt.elements()
            .into_iter()
            .find(|element| !element.exiting && element.key.as_deref() == Some(key))
    }

    fn texts(rt: &rune::Runtime<State>) -> Vec<String> {
        rt.elements()
            .into_iter()
            .filter(|element| !element.exiting)
            .filter_map(|element| element.text)
            .collect()
    }

    fn has_text(rt: &rune::Runtime<State>, needle: &str) -> bool {
        texts(rt).iter().any(|text| text.contains(needle))
    }

    fn default_rounds_1_and_2() -> (Vec<PersistentRoundSummary>, Vec<PersistentRoundSummary>, PersistentTimeline) {
        let now = now_epoch_ms();
        let r1 = round("run_1", 23, now - 86_400_000.0, "closed", "closed", 0, vec![]);
        let r2 = round("run_2", 24, now - 60_000.0, "open", "", 0, vec![]);
        let items = vec![
            event(1, now - 59_000.0, "opened", "agent", ""),
            event(2, now - 29_000.0, "closed", "agent", ""),
        ];
        let raw_lines = [
            raw(now - 58_000.0, "rx", "WiFi connected\n"),
            raw_actor(now - 57_000.0, "tx", "AT+CWJAP?\n", "agent"),
            raw(now - 30_000.0, "rx", "WiFi disconnected\n"),
        ];
        let tl = timeline(&r2, items, &raw_lines, true, "", vec![], true, 5);
        (vec![r2.clone(), r1], vec![r2], tl)
    }

    #[test]
    fn time_labels_are_pure_and_stable() {
        let shanghai = 8 * 3_600_000;
        let now = 1_700_000_000_000.0; // 2023-11-14 22:13:20 UTC = 2023-11-15 06:13:20 Asia/Shanghai
        let yesterday = now - 86_400_000.0;
        assert!(format_round_label_fixed(23, yesterday, now, shanghai).starts_with("第 23 轮 · 昨天 "));
        assert!(format_round_label_fixed(24, now, now, shanghai).starts_with("第 24 轮 · 今天 06:13"));
        assert_eq!(format_event_time_with_offset(now, shanghai), "06:13:20");
        assert_eq!(format_hm_with_offset(now, shanghai), "06:13");
        assert!(format_round_label_fixed(1, 0.0, now, shanghai).contains("第 1 轮"));
        let t = tokens::dark();
        let (display, spans) = ansi_spans_for("\x1b[31m红灯\x1b[0m 正常", t.text1, &t);
        assert_eq!(display, "红灯 正常");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].color, Some(t.danger));
    }

    #[test]
    fn time_labels_follow_local_timezone_across_midnight_year_and_weekday_boundaries() {
        let shanghai = 8 * 3_600_000;
        // 本地 2024-01-01 00:00:00（UTC 2023-12-31 16:00:00）
        let local_new_year = 1_704_038_400_000.0;
        let now = local_new_year + 1_800_000.0; // 本地 00:30
        let one_second_before = local_new_year - 1_000.0; // 本地 2023-12-31 23:59:59
        assert_eq!(format_event_time_with_offset(local_new_year, shanghai), "00:00:00");
        assert_eq!(format_event_time_with_offset(one_second_before, shanghai), "23:59:59");
        assert_eq!(format_hm_with_offset(one_second_before, shanghai), "23:59");
        // 跨年、昨天/今天边界不能按 UTC 日界（UTC 下两者仍在同一天 2023-12-31）。
        assert_eq!(format_event_time_with_offset(one_second_before, 0), "15:59:59");
        assert_eq!(
            format_round_label_fixed(3, one_second_before, now, shanghai),
            "第 3 轮 · 昨天 23:59"
        );
        assert!(format_round_label_fixed(4, local_new_year, now, shanghai).starts_with("第 4 轮 · 今天 00:00"));
        // 星期按本地日期计算：本地 2023-12-30 23:00 为周六，距本地周一 2024-01-01 00:30 两天。
        let saturday_night = local_new_year - 3_600_000.0 - 86_400_000.0;
        assert_eq!(
            format_round_label_fixed(5, saturday_night, now, shanghai),
            "第 5 轮 · 周六 23:00"
        );
        assert_eq!(relative_time_label_at_fixed(one_second_before, now, shanghai), "昨天");
        assert_eq!(relative_time_label_at_fixed(saturday_night, now, shanghai), "周六");
        assert_eq!(relative_time_label_at_fixed(local_new_year, now, shanghai), "00:00");
        // 超过 7 天回落到本地月日（跨年样本是 12 月 31 日，不是 UTC 01 月 01 日）。
        let jan10 = local_new_year + 9.0 * 86_400_000.0 + 1_800_000.0;
        assert!(format_round_label_fixed(6, one_second_before, jan10, shanghai).contains("12月31日 23:59"));
    }

    #[test]
    fn offscreen_1280x800_renders_hierarchy_fixed_header_rounds_ansi_and_no_approval() {
        let now = now_epoch_ms();
        let mut selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "WiFi 断连排查", false,
            "open", "online", "serial-log-1", "COM3", 2, 24, "run_2", false, 0, "",
        );
        selected.opened_at = now - 3_600_000.0;
        let mut other = persistent_session(
            "ps_2", "proj-a", "serial:esp32", "ESP32-S3", "默认会话", true,
            "open", "online", "serial-log-2", "COM3", 1, 1, "run_old", false, 0, "",
        );
        other.topic_count = 2;
        let mut offline = persistent_session(
            "ps_3", "proj-a", "serial:c6", "ESP32-C6", "默认会话", true,
            "closed", "offline", "", "COM8", 1, 1, "run_c6", false, 0, "closed",
        );
        offline.topic_count = 1;
        let mut ssh = persistent_session(
            "ps_4", "proj-b", "ssh:build", "Ubuntu 构建机", "固件编译", false,
            "interrupted", "offline", "", "dev@build.local", 1, 1, "run_ssh", true, 1, "host-restart",
        );
        ssh.session_type = "ssh".to_string();
        ssh.host = "build.local".to_string();
        ssh.user = "dev".to_string();
        ssh.path = String::new();
        ssh.topic_count = 2;

        let (mut s, rx) = state_with(vec![selected, other, offline, ssh], "ps_1");
        let (rounds, _latest, tl) = default_rounds_1_and_2();
        respond_rounds(&mut s, &rx, 2, rounds);
        respond_timeline(&mut s, &rx, tl);
        // Make sure no approval UI existed in data.
        let rt = render(s, 1280.0, 800.0, 1.0);
        let sidebar = find_key(&rt, "sh-sidebar").expect("sidebar");
        assert!((sidebar.rect[2] - 320.0).abs() < 1.0, "default width 320, rect={:?}", sidebar.rect);
        assert!(find_key(&rt, "host-project-proj-a").is_some());
        assert!(find_key(&rt, "host-object-proj-a-serial:esp32").is_some());
        assert!(find_key(&rt, "host-session-ps_1").is_some());
        assert!(find_key(&rt, "host-session-ps_2").is_some());
        assert!(find_key(&rt, "host-session-ps_3").is_none(), "单主题离线对象默认折叠");
        assert!(find_key(&rt, "host-project-proj-b").is_some());
        assert!(has_text(&rt, "WiFi 断连排查"));
        assert!(has_text(&rt, "ESP32-S3 · COM3 · 115200"));
        assert!(has_text(&rt, "已连接"));
        assert!(has_text(&rt, "第 23 轮"));
        assert!(has_text(&rt, "第 24 轮"));
        assert!(has_text(&rt, "打开串口"));
        assert!(has_text(&rt, "WiFi connected"));
        assert!(has_text(&rt, "WiFi disconnected"));
        assert!(has_text(&rt, "AT+CWJAP?"));
        // ANSI escaped raw stream is stripped for visible text (native spans attached separately).
        assert!(!texts(&rt).iter().any(|text| text.contains('\x1b')));
        let mut rt = rt;
        rt.click("host-object-proj-a-serial:c6");
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(find_key(&rt, "host-session-ps_3").is_some(), "展开后离线对象显示主题行");
        // Selected active row keeps status independently of selection fill.
        let selected_row = find_key(&rt, "host-session-ps_1").expect("selected row");
        let active_dot = find_key(&rt, "topic-status-dot-ps_1").expect("active dot");
        assert_eq!(active_dot.fill, tokens::dark().success, "状态点仍是进行中绿点");
        assert!(has_text(&rt, "进行中"));
        assert_ne!(selected_row.fill, Color::TRANSPARENT, "选中底色独立于状态");
        let offline_dot = find_key(&rt, "topic-status-dot-ps_3").expect("offline dot");
        assert_eq!(offline_dot.fill, tokens::dark().text3, "离线灰点不受其它行选中影响");
        // No approval UI strings in persistent view.
        for word in ["审批", "批准", "拒绝", "Approve", "approval", "Deny"] {
            assert!(!has_text(&rt, word), "persistent view must not render approval UI: {word}");
        }
        // Header stays outside scroll: header exists and timeline is scrollable region.
        assert!(find_key(&rt, "persistent-header").is_some());
        assert!(find_key(&rt, "persistent-timeline").is_some());
    }

    #[test]
    fn narrow_window_uses_drawer_and_browsing_does_not_change_route() {
        let mut selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "WiFi 断连排查", false,
            "open", "online", "serial-log-1", "COM3", 2, 24, "run_2", false, 0, "",
        );
        selected.active = true;
        let mut offline = persistent_session(
            "ps_3", "proj-a", "serial:c6", "ESP32-C6", "默认会话", true,
            "closed", "offline", "", "COM8", 1, 1, "run_c6", false, 0, "closed",
        );
        offline.active = false;
        let (mut s, rx) = state_with(vec![selected, offline], "ps_1");
        let (rounds, _, tl) = default_rounds_1_and_2();
        respond_rounds(&mut s, &rx, 2, rounds);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 720.0, 600.0, 1.0);
        assert!(find_key(&rt, "sh-sidebar").is_none(), "窄窗不占主区宽度");
        assert!(find_key(&rt, "sidebar-drawer-panel").is_none());
        rt.click("sidebar-toggle");
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(find_key(&rt, "sidebar-drawer-panel").is_some());
        assert!(find_key(&rt, "sidebar-drawer-scrim").is_some());
        // Object row toggling is browse-only: selection and route unchanged, no Host command.
        let before_selected = rt.state.host_selected.clone();
        let before_tabs = rt.state.host_tabs.clone();
        let (tx, rx2) = sync_channel(16);
        rt.state.host_cmd = Some(tx);
        rt.click("host-object-proj-a-serial:c6");
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected, before_selected);
        assert_eq!(rt.state.host_tabs, before_tabs);
        assert!(rx2.try_recv().is_err(), "对象展开不向 Host 发命令");
        assert!(find_key(&rt, "host-session-ps_3").is_some(), "展开后显示单主题");
        // Search changes only query; parent object/project retained; no route change.
        rt.update(|s, _| {
            s.tree_search_open = true;
            s.tree_search = TextEdit::new("WiFi");
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(find_key(&rt, "host-project-proj-a").is_some());
        assert!(find_key(&rt, "host-object-proj-a-serial:esp32").is_some());
        assert!(find_key(&rt, "host-session-ps_1").is_some());
        assert!(find_key(&rt, "host-session-ps_3").is_none());
        assert_eq!(rt.state.host_selected, before_selected);
        assert_eq!(rt.state.host_tabs, before_tabs);
        assert!(rx2.try_recv().is_err());
        rt.update(|s, _| {
            s.tree_search = TextEdit::new("");
            s.tree_search_open = false;
        });
        rt.frame(0.0);
        rt.frame(0.0);
        // Clicking topic selects and closes drawer.
        rt.click("host-session-ps_3");
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected.as_deref(), Some("ps_3"));
        assert!(!rt.state.sidebar_drawer_open, "选中主题后抽屉自动关闭");
    }

    #[test]
    fn scale_150_percent_renders_persistent_pane() {
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "WiFi 断连排查", false,
            "open", "online", "serial-log-1", "COM3", 2, 24, "run_2", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let (rounds, _, tl) = default_rounds_1_and_2();
        respond_rounds(&mut s, &rx, 2, rounds);
        respond_timeline(&mut s, &rx, tl);
        let rt = render(s, 1280.0, 800.0, 1.5);
        assert!(find_key(&rt, "persistent-header").is_some());
        assert!(has_text(&rt, "WiFi 断连排查"));
        assert!(has_text(&rt, "WiFi connected"));
        assert!(find_key(&rt, "host-session-ps_1").is_some());
    }

    #[test]
    fn single_to_multi_topic_expands_object_without_changing_selection() {
        let selected = persistent_session(
            "ps_other", "proj-a", "serial:other", "其它板", "其它主题", false,
            "open", "online", "serial-other", "COM1", 1, 1, "run_other", false, 0, "",
        );
        let single = persistent_session(
            "ps_c6", "proj-a", "serial:c6", "ESP32-C6", "默认会话", true,
            "closed", "offline", "", "COM8", 1, 1, "run_c6", false, 0, "closed",
        );
        let mut s = {
            let (mut s, _rx) = state_with(vec![selected, single.clone()], "ps_other");
            s.host_cmd = None;
            s
        };
        // 单主题未选中对象默认折叠。
        s.host_mode = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.live = false;
        let rt0 = render(s, 1280.0, 800.0, 1.0);
        assert!(find_key(&rt0, "host-object-proj-a-serial:c6").is_some());
        assert!(find_key(&rt0, "host-session-ps_c6").is_none(), "单主题默认折叠");
        let mut s = rt0.state;
        let before_selected = s.host_selected.clone();
        let added = persistent_session(
            "ps_c6_named", "proj-a", "serial:c6", "ESP32-C6", "蓝牙配网", false,
            "closed", "offline", "", "COM8", 1, 1, "run_c6_named", false, 0, "closed",
        );
        let mut list: Vec<SessionInfo> = s
            .host_sessions
            .iter()
            .map(|session| {
                let mut copy = session.clone();
                copy.topic_count = if copy.id.starts_with("ps_c6") { 2 } else { copy.topic_count };
                copy
            })
            .collect();
        list.push(added);
        apply_host_event(&mut s, HostEvent::Sessions(list));
        let rt1 = render(s, 1280.0, 800.0, 1.0);
        assert_eq!(rt1.state.host_selected, before_selected, "会话刷新不改当前选中");
        assert!(find_key(&rt1, "host-session-ps_c6").is_some(), "单→多主题后对象展开");
        assert!(find_key(&rt1, "host-session-ps_c6_named").is_some());
        assert_eq!(rt1.state.host_selected.as_deref(), Some("ps_other"));
    }

    #[test]
    fn hundred_rounds_one_topic_row_lazy_pages_and_preserves_anchor() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "长跑主题", false,
            "open", "online", "serial-log-1", "COM3", 100, 100, "run_100", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let mut page1: Vec<PersistentRoundSummary> = (0..20)
            .map(|index| {
                let number = 100 - index as u64;
                round(&format!("run_{number}"), number, now - (number as f64) * 60_000.0, if number == 100 { "open" } else { "closed" }, if number == 100 { "" } else { "closed" }, 0, vec![])
            })
            .collect();
        page1.sort_by(|a, b| b.round_number.cmp(&a.round_number));
        let (_req, _dev) = respond_rounds(&mut s, &rx, 100, page1.clone());
        let tl = timeline(&page1[0], vec![event(1, now - 50_000.0, "opened", "agent", "")], &[raw(now - 40_000.0, "rx", "tick 100\n")], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        let topic_rows = rt
            .elements()
            .into_iter()
            .filter(|element| !element.exiting && element.key.as_deref() == Some("host-session-ps_1"))
            .count();
        assert_eq!(topic_rows, 1, "百轮同一主题只渲染一条侧栏行");
        assert!(has_text(&rt, "第 100 轮"));
        // Only latest round timeline requested/included; older rounds lazy.
        assert!(find_key(&rt, "persistent-load-round-run_99").is_some() || has_text(&rt, "第 99 轮"));
        // Clicking lazy round 99 requests its timeline.
        let (tx, rx2) = sync_channel(16);
        rt.state.host_cmd = Some(tx);
        rt.update(|_, tx| tx.scroll_to_instant("persistent-timeline", 0.0, 1_000_000.0));
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("persistent-load-round-run_99");
        let lazy = expect_timeline_command(&rx2);
        assert_eq!(lazy.2, "run_99");
        let tl99 = timeline(&page1[1], vec![event(1, now - 120_000.0, "opened", "human", "")], &[raw(now - 119_000.0, "rx", "tick 99\n")], true, "", vec![], true, 1);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentTimeline {
                    request_id: lazy.0,
                    dev_session_id: lazy.1,
                    round_id: lazy.2,
                    event_offset: lazy.3,
                    offset_bytes: lazy.4,
                    outcome: Ok(tl99),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "tick 99"));
        // Scroll to a middle offset that is outside the near-top zone first, then near top.
        rt.update(|_, tx| tx.scroll_to_instant("persistent-timeline", 0.0, 400.0));
        rt.frame(0.0);
        rt.frame(0.0);
        rt.update(|_, tx| tx.scroll_to_instant("persistent-timeline", 0.0, 80.0));
        rt.frame(0.0);
        rt.frame(0.0);
        // Near-top lazy prefetch requests the next older page (offset 20).
        let (request_id, dev, offset, limit) = expect_rounds_command(&rx2);
        assert_eq!(offset, 20);
        assert_eq!(limit, ROUNDS_PAGE);
        let before_offset = rt.scroll_offset_f64("persistent-timeline").map(|(_, y)| y).unwrap_or(0.0);
        let before_anchor_y = find_key(&rt, "persistent-round-run_81").map(|element| element.rect[1]);
        let mut page2: Vec<PersistentRoundSummary> = (0..20)
            .map(|index| {
                let number = 80 - index as u64;
                round(&format!("run_{number}"), number, now - (number as f64) * 60_000.0, "closed", "closed", 0, vec![])
            })
            .collect();
        page2.sort_by(|a, b| b.round_number.cmp(&a.round_number));
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id,
                    dev_session_id: dev,
                    offset,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 100,
                        offset,
                        limit,
                        rounds: page2,
                        next_cursor: None,
                        has_more: 100 > offset + 20,
                    }),
                },
            );
        });
        settle(&mut rt);
        let after_offset = rt.scroll_offset_f64("persistent-timeline").map(|(_, y)| y).unwrap_or(0.0);
        assert!(after_offset > before_offset + 100.0, "prepend 后锚点保持，offset {before_offset} -> {after_offset}");
        let after_anchor_y = find_key(&rt, "persistent-round-run_81").map(|element| element.rect[1]);
        if let (Some(before_y), Some(after_y)) = (before_anchor_y, after_anchor_y) {
            assert!((after_y - before_y).abs() < 12.0, "锚定轮位置保持 y {before_y} -> {after_y}");
        }
        // Explicit load-earlier button remains available and requests offset 40 once.
        rt.update(|_, tx| tx.scroll_to_instant("persistent-timeline", 0.0, 0.0));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(find_key(&rt, "persistent-load-earlier-rounds").is_some());
        rt.click("persistent-load-earlier-rounds");
        let (_req3, _dev3, offset3, _limit3) = expect_rounds_command(&rx2);
        assert_eq!(offset3, 40);
        assert_eq!(rt.state.host_selected.as_deref(), Some("ps_1"));
    }

    #[test]
    fn long_chinese_english_text_is_rendered_without_panics() {
        let long_topic = "超长中文主题名称用于验证窄侧栏和右栏标题不会被截断到崩溃同时包含English words and punctuation 0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        let long_raw = "很长的一行中文输出加上 very long English payload 0123456789 abcdefghijklmnopqrstuvwxyz ABCDEFGHIJKLMNOPQRSTUVWXYZ 持续输出";
        let mut selected = persistent_session(
            "ps_1", "proj-long", "serial:long", "很长很长的对象名称 ESP32-S3-DevKitC-1-N16R8 开发板", long_topic, false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        selected.opened_at = now_epoch_ms();
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now_epoch_ms(), "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let tl = timeline(&r, vec![event(1, now_epoch_ms(), "opened", "agent", "")], &[raw(now_epoch_ms(), "rx", &format!("{long_raw}\n"))], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, long_topic), "主题全文进入可访问文本/复制文本");
        assert!(has_text(&rt, long_raw), "长原始行全文可复制");
        let title = find_key(&rt, "persistent-title").expect("title");
        assert!(title.rect[2] > 10.0 && title.rect[3] > 10.0);
        for element in rt.elements() {
            if !element.exiting {
                assert!(element.rect.iter().all(|value| value.is_finite()));
            }
        }
    }

    #[test]
    fn deep_sleep_reconnect_refreshes_keeps_old_content_and_marks_recovery() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "WiFi 断连排查", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r1 = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r1.clone()]);
        let tl1 = timeline(&r1, vec![event(1, now - 59_000.0, "opened", "agent", "")], &[raw(now - 58_000.0, "rx", "before sleep\n")], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl1);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "before sleep"));
        // Deep sleep: offline / interrupted; old timeline must remain visible.
        let mut offline = rt.state.host_sessions[0].clone();
        offline.state = "interrupted".to_string();
        offline.presence = "offline".to_string();
        offline.live_session_id = String::new();
        offline.interrupted = true;
        offline.close_reason = "host-restart".to_string();
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![offline.clone()])));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "before sleep"), "离线/中断时保留旧时间线");
        assert!(has_text(&rt, "已中断"), "texts={:?}", texts(&rt));
        let (tx, rx2) = sync_channel(16);
        rt.state.host_cmd = Some(tx);
        // Reconnect with new round.
        let mut online = offline.clone();
        online.state = "open".to_string();
        online.presence = "online".to_string();
        online.live_session_id = "serial-log-1".to_string();
        online.interrupted = false;
        online.close_reason = String::new();
        online.round_count = 2;
        online.latest_round_number = 2;
        online.active_round_id = "run_2".to_string();
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![online.clone()])));
        rt.frame(0.0);
        assert!(has_text(&rt, "before sleep"), "刷新回包前不清空旧内容");
        let (rreq, rdev, roffset, _rlimit) = expect_rounds_command(&rx2);
        let r2 = round("run_2", 2, now - 10_000.0, "open", "", 1, vec![]);
        let r1_after = round("run_1", 1, now - 60_000.0, "interrupted", "host-restart", 0, vec![]);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id: rreq,
                    dev_session_id: rdev,
                    offset: roffset,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 2,
                        offset: roffset,
                        limit: ROUNDS_PAGE,
                        rounds: vec![r2.clone(), r1_after],
                        next_cursor: None,
                        has_more: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        assert!(has_text(&rt, "before sleep"), "轮次刷新后仍保留旧时间线直到回包");
        let (treq, tdev, tround, tevent, toffset, _tmax) = expect_timeline_command(&rx2);
        assert_eq!(tround, "run_2");
        let tl2 = timeline(&r2, vec![event(1, now - 9_000.0, "reconnected", "system", "link-up"), event(2, now - 8_000.0, "opened", "agent", "")], &[raw(now - 7_000.0, "rx", "after wake\n")], true, "", vec![], true, 2);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentTimeline {
                    request_id: treq,
                    dev_session_id: tdev,
                    round_id: tround,
                    event_offset: tevent,
                    offset_bytes: toffset,
                    outcome: Ok(tl2),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "after wake"));
        assert!(has_text(&rt, "重新连接"));
        assert!(has_text(&rt, "连接已恢复"), "恢复横幅可见");
        assert!(has_text(&rt, "主机重启"), "旧轮中断原因可见");
        assert!(has_text(&rt, "已连接"));
    }

    #[test]
    fn cross_project_tree_isolation_search_keeps_parents_and_browse_keeps_route() {
        let mut a1 = persistent_session(
            "ps_a1", "proj-a", "serial:board", "ESP32-S3", "WiFi 断连排查", false,
            "open", "online", "serial-a1", "COM3", 1, 1, "run_a1", false, 0, "",
        );
        a1.active = true;
        let mut b1 = persistent_session(
            "ps_b1", "proj-b", "serial:board", "ESP32-S3", "蓝牙配网", false,
            "open", "online", "serial-b1", "COM4", 1, 1, "run_b1", false, 0, "",
        );
        b1.active = false;
        let mut b_default = persistent_session(
            "ps_b0", "proj-b", "serial:board", "ESP32-S3", "默认会话", true,
            "closed", "offline", "", "COM4", 1, 1, "run_b0", false, 0, "closed",
        );
        b_default.topic_count = 2;
        b1.topic_count = 2;
        let (mut s, rx) = state_with(vec![a1, b1, b_default], "ps_a1");
        let r = round("run_a1", 1, now_epoch_ms(), "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let tl = timeline(&r, vec![event(1, now_epoch_ms(), "opened", "agent", "")], &[raw(now_epoch_ms(), "rx", "A\n")], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        // Same objectKey in two projects renders two distinct object rows.
        assert!(find_key(&rt, "host-object-proj-a-serial:board").is_some());
        assert!(find_key(&rt, "host-object-proj-b-serial:board").is_some());
        let (tx, rx2) = sync_channel(16);
        rt.state.host_cmd = Some(tx);
        let before = rt.state.host_selected.clone();
        // Search topic in project B keeps project B parent and hides project A.
        rt.update(|s, _| {
            s.tree_search_open = true;
            s.tree_search = TextEdit::new("蓝牙");
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(find_key(&rt, "host-project-proj-b").is_some(), "命中主题保留项目父级");
        assert!(find_key(&rt, "host-object-proj-b-serial:board").is_some(), "命中主题保留对象父级");
        assert!(find_key(&rt, "host-session-ps_b1").is_some());
        assert!(find_key(&rt, "host-session-ps_b0").is_none(), "命中主题时同对象未命中兄弟主题隐藏，父级保留");
        assert!(find_key(&rt, "host-project-proj-a").is_none());
        assert_eq!(rt.state.host_selected, before, "搜索不改路由");
        assert!(rx2.try_recv().is_err(), "搜索不发 Host 命令");
        // Clicking object row only expands/collapses.
        rt.update(|s, _| {
            s.tree_search = TextEdit::new("");
            s.tree_search_open = false;
        });
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("host-object-proj-b-serial:board");
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected, before);
        assert!(rx2.try_recv().is_err());
        // Project row click also only toggles.
        rt.click("host-project-proj-b");
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected, before);
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn pruned_archive_renders_gap_markers_and_keeps_events_readable() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "裁剪主题", false,
            "interrupted", "offline", "", "COM3", 1, 1, "run_1", true, 1, "host-restart",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "interrupted", "host-restart", 0, vec![gap(now - 40_000.0, "archive-pruned", "capacity")]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let tl = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "human", ""), event(2, now - 20_000.0, "interrupted", "system", "host-restart")],
            &[],
            false,
            "archive-pruned",
            vec![gap(now - 40_000.0, "archive-pruned", "capacity")],
            true,
            2,
        );
        respond_timeline(&mut s, &rx, tl);
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "日志缺口"));
        assert!(has_text(&rt, "归档已裁剪"));
        assert!(has_text(&rt, "打开串口"));
        assert!(has_text(&rt, "主机重启，本轮中断"));
        assert!(has_text(&rt, "本轮中断 · 主机重启"));
        assert!(find_key(&rt, "persistent-gap-run_1-0").is_some());
        let gap_rows = rt
            .elements()
            .into_iter()
            .filter(|element| !element.exiting && element.key.as_deref().is_some_and(|key| key.starts_with("persistent-gap-run_1-")))
            .count();
        assert_eq!(gap_rows, 1, "同一归档缺口不重复渲染");
        assert!(has_text(&rt, "已中断"));
    }

    #[test]
    fn high_frequency_output_sticks_bottom_and_back_to_bottom_button_returns() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "高频主题", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let raw_texts: Vec<String> = (0..400).map(|i| format!("line-{i:03}\n")).collect();
        let raw_lines: Vec<RawLine<'_>> = raw_texts
            .iter()
            .enumerate()
            .map(|(i, text)| raw(now - 50_000.0 + i as f64 * 10.0, "rx", text.as_str()))
            .collect();
        let tl = timeline(&r, vec![event(1, now - 60_000.0, "opened", "agent", "")], &raw_lines, true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        let (_, max_y) = rt.scroll_max_f64("persistent-timeline").expect("scroll max");
        let (_, initial_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll offset");
        assert!(max_y > 200.0, "高频内容可滚动 max={max_y}");
        assert!(initial_y > max_y - 80.0, "初始贴底 offset={initial_y} max={max_y}");
        assert!(has_text(&rt, "line-399") || find_key(&rt, "persistent-raw-run_1-400").is_some() || has_text(&rt, "line-398"));
        // Live append while pinned bottom follows.
        rt.update(|s, _| {
            let lines: Vec<LogEntry> = (400..460)
                .map(|i| LogEntry {
                    seq: i as u64,
                    text: format!("live-{i:03}\n"),
                    source: "device".to_string(),
                    kind: "data".to_string(),
                    direction: String::new(),
                    host_time: Some(now + i as f64),
                })
                .collect();
            note_live_lines(s, "serial-log-1", &lines);
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let (_, after_append_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll offset");
        let (_, max_after) = rt.scroll_max_f64("persistent-timeline").expect("scroll max");
        assert!(after_append_y > initial_y, "贴底跟随追加 offset {initial_y} -> {after_append_y}");
        assert!(after_append_y > max_after - 120.0, "仍在底部附近");
        assert!(has_text(&rt, "live-459") || find_key(&rt, "persistent-raw-run_1-1000459").is_some() || has_text(&rt, "live-458"));
        // Scroll to top: follow suspended + back-to-bottom appears.
        rt.update(|_, tx| tx.scroll_to_instant("persistent-timeline", 0.0, 0.0));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(!rt.state.persistent.sessions["ps_1"].pin_bottom);
        assert!(find_key(&rt, "persistent-back-to-bottom").is_some(), "远离底部显示回到底部");
        rt.click("persistent-back-to-bottom");
        settle(&mut rt);
        let (_, returned_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll offset");
        let (_, max_final) = rt.scroll_max_f64("persistent-timeline").expect("scroll max");
        assert!(rt.state.persistent.sessions["ps_1"].pin_bottom);
        assert!(returned_y > max_final - 80.0, "回到底部 offset={returned_y} max={max_final}");
    }

    #[test]
    fn legacy_log_ansi_scroll_send_input_and_persistent_selection_copy_still_work() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.live = false;
        let (tx, _rx) = sync_channel(16);
        s.host_cmd = Some(tx);
        apply_host_event(&mut s, HostEvent::Sessions(vec![legacy_session("legacy-1", "proj-a")]));
        assert_eq!(s.host_selected.as_deref(), Some("legacy-1"));
        s.host_subscriptions.insert("legacy-1".to_string(), 1);
        apply_host_event(
            &mut s,
            HostEvent::LogReset {
                session_id: "legacy-1".to_string(),
                generation: 1,
                connection: 1,
                lines: vec![
                    LogEntry {
                        seq: 1,
                        text: "\x1b[31mERR\x1b[0m boot".to_string(),
                        source: "device".to_string(),
                        kind: "data".to_string(),
                        direction: String::new(),
                        host_time: Some(1000.0),
                    },
                    LogEntry {
                        seq: 2,
                        text: "second line".to_string(),
                        source: "device".to_string(),
                        kind: "data".to_string(),
                        direction: String::new(),
                        host_time: Some(2000.0),
                    },
                ],
            },
        );
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        assert!(find_key(&rt, "log").is_some(), "旧会话日志视口仍在");
        assert!(find_key(&rt, "send-bar").is_some(), "旧会话发送栏仍在");
        assert!(find_key(&rt, "send-input").is_some());
        assert!(has_text(&rt, "ERR boot"));
        // Type into send input via focus + text key.
        rt.click("send-input");
        rt.frame(0.0);
        rt.key(rune::KeyEvent { key: rune::Key::Text("A".into()), mods: rune::Mods::NONE });
        rt.key(rune::KeyEvent { key: rune::Key::Text("B".into()), mods: rune::Mods::NONE });
        rt.frame(0.0);
        assert_eq!(rt.state.send.text, "AB");
        // Type into tree search too (keyboard input intact).
        rt.update(|s, _| s.tree_search_open = true);
        rt.frame(0.0);
        rt.click("tree-search-input");
        rt.key(rune::KeyEvent { key: rune::Key::Text("C".into()), mods: rune::Mods::NONE });
        rt.frame(0.0);
        assert_eq!(rt.state.tree_search.text, "C");

        // Persistent raw row native selection/copy.
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "复制主题", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut ps, prx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 1000.0, "open", "", 0, vec![]);
        respond_rounds(&mut ps, &prx, 1, vec![r.clone()]);
        let tl = timeline(&r, vec![event(1, now - 900.0, "opened", "agent", "")], &[raw(now - 800.0, "rx", "\x1b[32mselectable payload\x1b[0m\n")], true, "", vec![], true, 1);
        respond_timeline(&mut ps, &prx, tl);
        let mut prt = render(ps, 1280.0, 800.0, 1.0);
        let row = find_key(&prt, "persistent-raw-run_1-1").expect("raw row");
        let (x0, y0) = (row.rect[0] + 80.0, row.rect[1] + row.rect[3] * 0.5);
        let (x1, _) = (row.rect[0] + row.rect[2] - 20.0, y0);
        prt.pointer_down(x0, y0);
        prt.pointer_move(x0 + 20.0, y0);
        prt.pointer_move((x0 + x1) * 0.5, y0);
        prt.pointer_move(x1, y0);
        prt.pointer_up(x1, y0);
        prt.frame(0.0);
        prt.frame(0.0);
        let clipboard = rune::clipboard::memory();
        prt.use_clipboard(&clipboard);
        let selected_text = prt.selected_text().unwrap_or_default();
        prt.key(rune::KeyEvent {
            key: rune::Key::Command('c'),
            mods: rune::Mods { cmd: true, ctrl: true, ..rune::Mods::NONE },
        });
        prt.frame(0.0);
        let copied = clipboard.text().unwrap_or_default();
        assert!(
            selected_text.contains("payload") || copied.contains("payload"),
            "选区/复制应覆盖原始流行文本 selected={selected_text:?} copied={copied:?}"
        );
        let copied_str = copied.to_string();
        assert!(!selected_text.contains('\x1b') && !copied_str.contains('\x1b'), "复制文本不含 ANSI 控制符");
    }
    #[test]
    fn sidebar_resizer_clamps_248_to_440_and_double_click_resets_320() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "侧栏宽度", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 1000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let tl = timeline(&r, vec![event(1, now - 900.0, "opened", "agent", "")], &[raw(now - 800.0, "rx", "ok\n")], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        let resizer = find_key(&rt, "sidebar-resizer").expect("resizer");
        let (sx, sy) = (resizer.rect[0] + resizer.rect[2] * 0.5, resizer.rect[1] + 200.0);
        rt.pointer_move(sx, sy);
        rt.pointer_down(sx, sy);
        rt.frame(0.016);
        rt.pointer_move(sx + 300.0, sy);
        for _ in 0..4 { rt.frame(0.016); }
        rt.pointer_up(sx + 300.0, sy);
        settle(&mut rt);
        assert!((rt.state.sidebar_width - 440.0).abs() < 0.5, "拖宽上限 440: {}", rt.state.sidebar_width);
        let resizer = find_key(&rt, "sidebar-resizer").expect("resizer at max");
        let (sx, sy) = (resizer.rect[0] + resizer.rect[2] * 0.5, resizer.rect[1] + 200.0);
        rt.pointer_move(sx, sy);
        rt.pointer_down(sx, sy);
        rt.frame(0.016);
        rt.pointer_move(sx - 600.0, sy);
        for _ in 0..4 { rt.frame(0.016); }
        rt.pointer_up(sx - 600.0, sy);
        settle(&mut rt);
        assert!((rt.state.sidebar_width - 248.0).abs() < 0.5, "拖窄下限 248: {}", rt.state.sidebar_width);
        let resizer = find_key(&rt, "sidebar-resizer").expect("resizer at min");
        let (sx, sy) = (resizer.rect[0] + resizer.rect[2] * 0.5, resizer.rect[1] + 200.0);
        rt.pointer_move(sx, sy);
        for _ in 0..2 {
            rt.pointer_down(sx, sy);
            rt.pointer_up(sx, sy);
        }
        settle(&mut rt);
        assert!((rt.state.sidebar_width - 320.0).abs() < 0.01, "双击复位 320: {}", rt.state.sidebar_width);
        assert!((find_key(&rt, "sh-sidebar").expect("sidebar").rect[2] - 320.0).abs() < 1.0);
    }

    #[test]
    fn host_restart_reconnect_refreshes_without_flashing_empty_state() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "重启恢复", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r1 = round("run_1", 1, now - 60_000.0, "closed", "host-restart", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r1.clone()]);
        let tl1 = timeline(&r1, vec![event(1, now - 59_000.0, "opened", "agent", "")], &[raw(now - 58_000.0, "rx", "before restart\n")], true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl1);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "before restart"));
        let (tx, rx2) = sync_channel(16);
        rt.state.host_cmd = Some(tx);
        rt.update(|s, _| apply_host_event(s, HostEvent::Status { running: false, version: "1".into() }));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "before restart"), "Host 离线期间保留旧时间线");
        rt.update(|s, _| apply_host_event(s, HostEvent::Status { running: true, version: "1".into() }));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "before restart"), "重连刷新回包前保留旧时间线");
        let (req, dev, offset, limit) = expect_rounds_command(&rx2);
        assert_eq!(offset, 0);
        assert!(limit >= ROUNDS_PAGE);
        let r2 = round("run_2", 2, now - 5_000.0, "open", "", 1, vec![]);
        let r1b = round("run_1", 1, now - 60_000.0, "closed", "host-restart", 0, vec![]);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id: req,
                    dev_session_id: dev,
                    offset,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 2,
                        offset,
                        limit,
                        rounds: vec![r2.clone(), r1b],
                        next_cursor: None,
                        has_more: false,
                    }),
                },
            );
        });
        let (treq, tdev, tround, tevent, toffset, _max) = expect_timeline_command(&rx2);
        assert_eq!(tround, "run_2");
        let tl2 = timeline(&r2, vec![event(1, now - 4_000.0, "reconnected", "system", ""), event(2, now - 3_000.0, "opened", "agent", "")], &[raw(now - 2_000.0, "rx", "after restart\n")], true, "", vec![], true, 2);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentTimeline {
                    request_id: treq,
                    dev_session_id: tdev,
                    round_id: tround,
                    event_offset: tevent,
                    offset_bytes: toffset,
                    outcome: Ok(tl2),
                },
            );
        });
        settle(&mut rt);
        assert!(has_text(&rt, "after restart"), "重启后新流可见");
        assert!(has_text(&rt, "重新连接"));
        assert!(find_key(&rt, "persistent-timeline").is_some());
    }

    #[test]
    fn wheel_and_keyboard_scroll_toggle_persistent_follow_without_regressing_selection() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "滚动键盘", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let raw_texts: Vec<String> = (0..120).map(|i| format!("wheel-line-{i:03}\n")).collect();
        let raw_lines: Vec<RawLine<'_>> = raw_texts
            .iter()
            .enumerate()
            .map(|(i, text)| raw(now - 50_000.0 + i as f64 * 10.0, "rx", text.as_str()))
            .collect();
        let tl = timeline(&r, vec![event(1, now - 60_000.0, "opened", "agent", "")], &raw_lines, true, "", vec![], true, 1);
        respond_timeline(&mut s, &rx, tl);
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        let timeline = find_key(&rt, "persistent-timeline").expect("timeline");
        let (cx, cy) = (timeline.rect[0] + timeline.rect[2] * 0.5, timeline.rect[1] + timeline.rect[3] * 0.5);
        let header_y_before = find_key(&rt, "persistent-header").expect("header").rect[1];
        let (_, bottom_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll");
        assert!(bottom_y > 200.0);
        // Wheel scrolls the timeline and suspends bottom-follow.
        rt.wheel(cx, cy, 360.0);
        settle(&mut rt);
        let (_, wheel_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll");
        assert!(wheel_y < bottom_y - 20.0, "滚轮向上滚屏 {bottom_y} -> {wheel_y}");
        assert!(!rt.state.persistent.sessions["ps_1"].pin_bottom, "滚轮离底后取消贴底跟随");
        let header_y_after = find_key(&rt, "persistent-header").expect("header").rect[1];
        assert!((header_y_after - header_y_before).abs() < 0.5, "固定标题不随内容滚动");
        // End key returns to bottom and resumes follow.
        rt.key(rune::KeyEvent { key: rune::Key::End, mods: rune::Mods::NONE });
        settle(&mut rt);
        let (_, end_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll");
        let (_, max_y) = rt.scroll_max_f64("persistent-timeline").expect("max");
        assert!(end_y > max_y - 40.0, "End 回到末尾 {end_y}/{max_y}");
        // PageUp scrolls up a page; PageDown returns down.
        rt.key(rune::KeyEvent { key: rune::Key::PageUp, mods: rune::Mods::NONE });
        settle(&mut rt);
        let (_, page_up_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll");
        assert!(page_up_y < end_y - 100.0, "PageUp 翻页 {end_y} -> {page_up_y}");
        rt.key(rune::KeyEvent { key: rune::Key::PageDown, mods: rune::Mods::NONE });
        settle(&mut rt);
        let (_, page_down_y) = rt.scroll_offset_f64("persistent-timeline").expect("scroll");
        assert!(page_down_y > page_up_y + 100.0, "PageDown 翻页 {page_up_y} -> {page_down_y}");
        // Selection still works while scrolled and header remains fixed.
        let row_key = rt
            .elements()
            .into_iter()
            .find(|element| !element.exiting && element.key.as_deref().is_some_and(|key| key.starts_with("persistent-raw-run_1-")))
            .and_then(|element| element.key);
        assert!(row_key.is_some(), "scrolled viewport still mounts raw rows");
    }
    #[test]
    fn archive_continuation_buffers_partial_ndjson_lines_and_auto_pages() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "归档分页", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let first_line = format!(
            "{{\"t\":{:.0},\"s\":\"rx\",\"x\":\"\\u001b[32mhello-paged\\u001b[0m\\n\"}}\n",
            now - 50_000.0
        );
        let second_line = format!(
            "{{\"t\":{:.0},\"s\":\"tx\",\"x\":\"second-page\\n\",\"actor\":\"agent\"}}\n",
            now - 40_000.0
        );
        let combined = format!("{first_line}{second_line}");
        let all_bytes = combined.as_bytes();
        let split = first_line.len() / 2;
        let first_b64 = STANDARD.encode(&all_bytes[..split]);
        let second_b64 = STANDARD.encode(&all_bytes[split..]);
        let mut page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            false,
            2,
        );
        page1.archive_bytes_base64 = first_b64;
        page1.next_offset_bytes = split as u64;
        page1.archive_eof = false;
        let (req, dev, round_id, ev_off, off_bytes, _max) = expect_timeline_command(&rx);
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req,
                dev_session_id: dev,
                round_id,
                event_offset: ev_off,
                offset_bytes: off_bytes,
                outcome: Ok(page1),
            },
        );
        // Partial line stays buffered until continuation; continuation auto-request carries byte offset.
        let (req2, dev2, round2, ev_off2, off_bytes2, _max2) = expect_timeline_command(&rx);
        assert_eq!(round2, "run_1");
        assert_eq!(off_bytes2, split as u64);
        assert_eq!(ev_off2, 1);
        let mut page2 = timeline(
            &r,
            vec![event(2, now - 30_000.0, "closed", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            2,
        );
        page2.archive_bytes_base64 = second_b64;
        page2.next_offset_bytes = all_bytes.len() as u64;
        let tl = page2;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req2,
                dev_session_id: dev2,
                round_id: round2,
                event_offset: ev_off2,
                offset_bytes: off_bytes2,
                outcome: Ok(tl),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "hello-paged"), "跨页半行拼成完整原始行");
        assert!(has_text(&rt, "second-page"));
        assert!(has_text(&rt, "关闭串口"), "事件第二页也加载");
        assert!(find_key(&rt, "persistent-raw-run_1-1").is_some());
        assert!(find_key(&rt, "persistent-raw-run_1-2").is_some());
        assert!(!texts(&rt).iter().any(|text| text.contains('\x1b')));
        // eof reached: no further timeline request.
        assert!(rx.try_recv().is_err(), "归档 EOF 后不再自动请求");
    }
    #[test]
    fn live_lines_arriving_during_initial_timeline_load_are_kept_without_archive_duplicates() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "并发实时行", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let (req, dev, round_id, ev_off, off_bytes, _max) = expect_timeline_command(&rx);
        // Live append arrives while timeline RPC is in flight: one duplicate of archive line + one new line.
        note_live_lines(
            &mut s,
            "serial-log-1",
            &[
                LogEntry {
                    seq: 1,
                    text: "wifi-old\n".into(),
                    source: "device".into(),
                    kind: "data".into(),
                    direction: String::new(),
                    host_time: Some(now - 50_000.0),
                },
                LogEntry {
                    seq: 2,
                    text: "live-before\n".into(),
                    source: "device".into(),
                    kind: "data".into(),
                    direction: String::new(),
                    host_time: Some(now - 1_000.0),
                },
            ],
        );
        let tl = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(now - 50_000.0, "rx", "wifi-old\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req,
                dev_session_id: dev,
                round_id,
                event_offset: ev_off,
                offset_bytes: off_bytes,
                outcome: Ok(tl),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        let old_count = texts(&rt).iter().filter(|text| text.as_str() == "wifi-old").count();
        assert_eq!(old_count, 1, "归档和实时重复行只显示一次");
        assert!(has_text(&rt, "live-before"), "回包前到达的新实时行不丢");
    }

    fn realistic_persistent_session(
        dev_id: &str,
        runtime_id: &str,
        object_key: &str,
        topic: &str,
        state: &str,
        presence: &str,
        active_round_id: &str,
    ) -> SessionInfo {
        let mut session = persistent_session(
            dev_id,
            "proj-a",
            object_key,
            "ESP32-S3",
            topic,
            false,
            state,
            presence,
            runtime_id,
            "COM3",
            1,
            1,
            active_round_id,
            state == "interrupted",
            0,
            if state == "open" { "" } else { "closed" },
        );
        session.id = if runtime_id.is_empty() {
            dev_id.to_string()
        } else {
            runtime_id.to_string()
        };
        session.live_session_id = runtime_id.to_string();
        session.dev_session_id = dev_id.to_string();
        session
    }

    fn live_entry(seq: u64, text: &str, source: &str, at: f64) -> LogEntry {
        live_entry_full(seq, text, source, "data", "", at)
    }

    fn live_entry_full(
        seq: u64,
        text: &str,
        source: &str,
        kind: &str,
        direction: &str,
        at: f64,
    ) -> LogEntry {
        LogEntry {
            seq,
            text: text.to_string(),
            source: source.to_string(),
            kind: kind.to_string(),
            direction: direction.to_string(),
            host_time: Some(at),
        }
    }

    fn expect_rounds_command_full(
        rx: &Receiver<HostCommand>,
    ) -> (u64, String, u64, u64, Option<String>) {
        loop {
            match rx.try_recv().expect("rounds command") {
                HostCommand::PersistentRounds { request_id, dev_session_id, offset, limit, cursor } => {
                    return (request_id, dev_session_id, offset, limit, cursor);
                }
                HostCommand::Activate(_) => continue,
                other => panic!("expected PersistentRounds, got {other:?}"),
            }
        }
    }

    #[test]
    fn real_parser_online_card_uses_dev_session_id_for_persistent_rpcs_and_runtime_id_for_live_lines() {
        let now = now_epoch_ms();
        let value = crate::host_source::parse_json(r#"{
            "sessions":[
                {"id":"serial-log-1","name":"COM18","path":"COM18","baudRate":115200,"sessionType":"serial","state":"open","presence":"online"}
            ],
            "persistentSessions":[
                {"devSessionId":"ps_live","projectKey":"proj-a","project":"demo","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"serial","role":"serial","name":"COM18","objectName":"ESP32-S3","state":"open","presence":"online","live":true,"connected":true,"liveSessionId":"serial-log-1","activeRoundId":"run_1","latestRoundId":"run_1","roundCount":1,"latestRoundNumber":1,"path":"COM18","baudRate":115200,"createdAt":1000,"updatedAt":2000,"lastOpenedAt":1500}
            ]
        }"#).expect("json");
        let list = crate::host_source::parse_sessions_value(&value).expect("parse sessions");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "serial-log-1", "真实解析器在线卡运行期 id 是 liveSessionId");
        assert_eq!(list[0].dev_session_id, "ps_live");
        assert_eq!(list[0].live_session_id, "serial-log-1");
        let (mut s, rx) = state_with(list, "serial-log-1");
        let (req, dev, offset, limit) = expect_rounds_command(&rx);
        assert_eq!(dev, "ps_live", "持久轮次 RPC 必须使用 devSessionId，而不是运行期 serial-log-1");
        assert_eq!(offset, 0);
        let mut r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        r.dev_session_id = "ps_live".to_string();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req,
                dev_session_id: dev,
                offset,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_live".into(),
                    total: 1,
                    offset,
                    limit,
                    rounds: vec![r.clone()],
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        let (treq, tdev, tround, tevent, toffset, _max) = expect_timeline_command(&rx);
        assert_eq!(tdev, "ps_live", "持久时间线 RPC 必须使用 devSessionId");
        assert_eq!(tround, "run_1");
        let tl = timeline(
            &r,
            vec![event(1, now - 59_000.0, "opened", "agent", "")],
            &[raw(now - 58_000.0, "rx", "real-fixture-line\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: treq,
                dev_session_id: tdev,
                round_id: tround,
                event_offset: tevent,
                offset_bytes: toffset,
                outcome: Ok(tl),
            },
        );
        let mut rt = render(s, 1280.0, 800.0, 1.0);
        assert_eq!(rt.state.host_selected.as_deref(), Some("serial-log-1"));
        assert!(find_key(&rt, "host-session-serial-log-1").is_some());
        assert!(has_text(&rt, "real-fixture-line"), "选中真实解析器在线卡后可渲染时间线");
        rt.update(|s, _| {
            note_live_lines(
                s,
                "serial-log-1",
                &[live_entry(2, "runtime-live-line\n", "device", now - 1_000.0)],
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "runtime-live-line"));
    }

    #[test]
    fn background_append_reset_and_disconnect_reach_persistent_view_and_reset_snapshot_survives_empty_archive() {
        let now = now_epoch_ms();
        let a = realistic_persistent_session(
            "ps_a",
            "serial-a",
            "serial:a",
            "后台主题",
            "open",
            "online",
            "run_a",
        );
        let b = realistic_persistent_session(
            "ps_b",
            "serial-b",
            "serial:b",
            "当前主题",
            "open",
            "online",
            "run_b",
        );
        let (mut s, rx) = state_with(vec![a, b], "serial-a");
        s.host_subscriptions.insert("serial-a".to_string(), 1);
        s.host_subscriptions.insert("serial-b".to_string(), 1);
        let mut r_a = round("run_a", 1, now - 60_000.0, "open", "", 0, vec![]);
        r_a.dev_session_id = "ps_a".into();
        respond_rounds(&mut s, &rx, 1, vec![r_a.clone()]);
        let tl_a = timeline(
            &r_a,
            vec![event(1, now - 59_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, tl_a);

        assert!(select_host_session(&mut s, "serial-b"));
        let (breq, bdev, boffset, blimit) = expect_rounds_command(&rx);
        assert_eq!(bdev, "ps_b");
        let mut r_b = round("run_b", 1, now - 50_000.0, "open", "", 0, vec![]);
        r_b.dev_session_id = "ps_b".into();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: breq,
                dev_session_id: bdev,
                offset: boffset,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_b".into(),
                    total: 1,
                    offset: boffset,
                    limit: blimit,
                    rounds: vec![r_b.clone()],
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        let (btreq, btdev, btround, btevent, btoffset, _) = expect_timeline_command(&rx);
        assert_eq!(btdev, "ps_b");
        let tl_b = timeline(
            &r_b,
            vec![event(1, now - 49_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: btreq,
                dev_session_id: btdev,
                round_id: btround,
                event_offset: btevent,
                offset_bytes: btoffset,
                outcome: Ok(tl_b),
            },
        );

        // A 在后台继续输出 + 断线 + 重订阅 LogReset 快照（归档为空）。
        apply_host_event(
            &mut s,
            HostEvent::LogAppend {
                session_id: "serial-a".into(),
                generation: 1,
                connection: 1,
                lines: vec![live_entry(1, "bg-before-reset\n", "device", now - 5_000.0)],
            },
        );
        let mut status = LogStatus::default();
        status.state = LogStreamState::Reconnecting;
        status.reason = "连接断开".into();
        status.reconnects = 1;
        apply_host_event(
            &mut s,
            HostEvent::LogState {
                session_id: "serial-a".into(),
                generation: 1,
                connection: 1,
                status,
            },
        );
        apply_host_event(
            &mut s,
            HostEvent::LogReset {
                session_id: "serial-a".into(),
                generation: 1,
                connection: 2,
                lines: vec![live_entry(2, "reset-snapshot\n", "device", now - 1_000.0)],
            },
        );

        assert!(select_host_session(&mut s, "serial-a"));
        let (areq, adev, aoffset, alimit) = expect_rounds_command(&rx);
        assert_eq!(adev, "ps_a", "切回 A 时轮次刷新使用其 devSessionId");
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: areq,
                dev_session_id: adev,
                offset: aoffset,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_a".into(),
                    total: 1,
                    offset: aoffset,
                    limit: alimit,
                    rounds: vec![r_a.clone()],
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        let (atreq, atdev, atround, atevent, atoffset, _) = expect_timeline_command(&rx);
        assert_eq!(atdev, "ps_a");
        assert_eq!(atround, "run_a");
        let tl_a_empty = timeline(
            &r_a,
            vec![event(1, now - 59_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: atreq,
                dev_session_id: atdev,
                round_id: atround,
                event_offset: atevent,
                offset_bytes: atoffset,
                outcome: Ok(tl_a_empty),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(
            has_text(&rt, "reset-snapshot"),
            "归档为空且重订阅后无新输出时仍显示 LogReset 快照"
        );
        assert!(!has_text(&rt, "bg-before-reset"), "LogReset 原子替换掉旧实时行");
        assert!(has_text(&rt, "实时流中断"), "后台断线事件进入对应持久视图");
    }

    #[test]
    fn live_dedup_is_one_to_one_by_direction_source_actor_and_exact_time() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "去重语义",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            1,
            1,
            "run_1",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let req = expect_timeline_command(&rx);
        let t0 = now - 50_000.0;
        let t2 = now - 48_000.0;
        note_live_lines(
            &mut s,
            "serial-log-1",
            &[
                live_entry(1, "OK\n", "device", t0),
                live_entry(2, "OK\n", "device", t0 + 1_000.0),
                live_entry(3, "AT\n", "agent", t2),
                live_entry(4, "AT\n", "device", t2),
            ],
        );
        let tl = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(t0, "rx", "OK\n"), raw(t2, "rx", "AT\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req.0,
                dev_session_id: req.1,
                round_id: req.2,
                event_offset: req.3,
                offset_bytes: req.4,
                outcome: Ok(tl),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        let ok_count = texts(&rt).iter().filter(|text| text.as_str() == "OK").count();
        let at_count = texts(&rt).iter().filter(|text| text.as_str() == "AT").count();
        assert_eq!(ok_count, 2, "同文但不同精确时间的独立日志不能被归档误删");
        assert_eq!(at_count, 2, "设备回显与 Agent 发送同文同时间仍按方向/来源独立保留");
    }

    #[test]
    fn archive_continuation_beyond_64kib_participates_in_same_dedup_set() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "分页去重",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            1,
            1,
            "run_1",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let (req1, dev1, round1, ev1, off1, _max1) = expect_timeline_command(&rx);
        assert_eq!(off1, 0);
        let page1_texts: Vec<String> = (0..700)
            .map(|i| format!("page-one-{i:04}-{}\n", "x".repeat(60)))
            .collect();
        let page1_raw: Vec<RawLine<'_>> = page1_texts
            .iter()
            .enumerate()
            .map(|(i, text)| raw(now - 55_000.0 + i as f64, "rx", text.as_str()))
            .collect();
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &page1_raw,
            true,
            "",
            vec![],
            false,
            1,
        );
        assert!(
            page1.next_offset_bytes > 64 * 1024,
            "第一页应超过 64 KiB 以触发后续页: {}",
            page1.next_offset_bytes
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req1,
                dev_session_id: dev1,
                round_id: round1,
                event_offset: ev1,
                offset_bytes: off1,
                outcome: Ok(page1.clone()),
            },
        );
        let (req2, dev2, round2, ev2, off2, _max2) = expect_timeline_command(&rx);
        assert_eq!(off2, page1.next_offset_bytes);
        assert!(off2 > 64 * 1024);
        let t_b = now - 1_000.0;
        note_live_lines(
            &mut s,
            "serial-log-1",
            &[live_entry(1, "page-b\n", "device", t_b)],
        );
        let mut page2 = timeline(
            &r,
            vec![event(2, now - 30_000.0, "closed", "agent", "")],
            &[raw(t_b, "rx", "page-b\n")],
            true,
            "",
            vec![],
            true,
            2,
        );
        page2.next_offset_bytes = page1.next_offset_bytes + page2.next_offset_bytes;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req2,
                dev_session_id: dev2,
                round_id: round2,
                event_offset: ev2,
                offset_bytes: off2,
                outcome: Ok(page2),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        let b_count = texts(&rt).iter().filter(|text| text.as_str() == "page-b").count();
        assert_eq!(b_count, 1, "后页归档行也必须参与同一去重集合");
    }

    #[test]
    fn archive_bad_lines_are_visible_and_archive_paging_has_no_20k_dead_end() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "坏行与上限",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            1,
            1,
            "run_1",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let (req1, dev1, round1, ev1, off1, _max1) = expect_timeline_command(&rx);
        let mut page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(now - 50_000.0, "rx", "bad-lines-page\n")],
            true,
            "",
            vec![],
            false,
            1,
        );
        page1.archive_bad_lines = 3;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req1,
                dev_session_id: dev1,
                round_id: round1,
                event_offset: ev1,
                offset_bytes: off1,
                outcome: Ok(page1.clone()),
            },
        );
        let (req2, dev2, round2, ev2, off2, _max2) = expect_timeline_command(&rx);
        assert_eq!(off2, page1.next_offset_bytes);
        if let Some(round) = s
            .persistent
            .sessions
            .get_mut("ps_1")
            .and_then(|view| view.timelines.get_mut("run_1"))
        {
            let dummy = ArchiveLine {
                t: Some(now - 40_000.0),
                s: "rx".into(),
                x: "dummy".into(),
                direction: "rx".into(),
                actor: String::new(),
                seq: 0,
            };
            round.raw_lines = vec![dummy; 20_000];
            round.raw_seq = 20_000;
        }
        let mut page2 = timeline(
            &r,
            vec![event(2, now - 20_000.0, "closed", "agent", "")],
            &[raw(now - 19_000.0, "rx", "after-20k\n")],
            true,
            "",
            vec![],
            false,
            2,
        );
        page2.next_offset_bytes = page1.next_offset_bytes + page2.next_offset_bytes;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req2,
                dev_session_id: dev2,
                round_id: round2,
                event_offset: ev2,
                offset_bytes: off2,
                outcome: Ok(page2),
            },
        );
        let (_req3, _dev3, round3, _ev3, off3, _max3) = expect_timeline_command(&rx);
        assert_eq!(round3, "run_1");
        assert!(off3 > off2, "达到 20k 后仍继续发下一页 offset: {off3} > {off2}");
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "归档含 3 行损坏记录"), "坏行数必须可见");
    }

    #[test]
    fn max_live_lines_eviction_is_observable_and_keeps_latest_lines() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "实时上限",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            1,
            1,
            "run_1",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let tl = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, tl);
        let lines: Vec<LogEntry> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| live_entry(i + 1, &format!("live-cap-{i}\n"), "device", now - 10_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &lines);
        let dropped = s
            .persistent
            .sessions
            .get("ps_1")
            .and_then(|view| view.live_rounds.get("run_1"))
            .map_or(0, |live| live.dropped);
        assert_eq!(dropped, 5, "淘汰最旧行数量可观察");
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 5 条"), "淘汰提示必须渲染给用户");
        assert!(has_text(&rt, &format!("live-cap-{}", MAX_LIVE_LINES + 4)));
    }

    #[test]
    fn rounds_pagination_uses_host_cursor_and_head_refresh_absorbs_inserted_round() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "游标分页",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            24,
            24,
            "run_24",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let make_round = |number: u64| {
            let mut r = round(
                &format!("run_{number}"),
                number,
                now - (number as f64) * 60_000.0,
                if number == 24 { "open" } else { "closed" },
                if number == 24 { "" } else { "closed" },
                0,
                vec![],
            );
            r.dev_session_id = "ps_1".into();
            r
        };
        let (req1, dev1, off1, _lim1) = expect_rounds_command(&rx);
        assert_eq!(off1, 0);
        let page1: Vec<PersistentRoundSummary> = (5..=24).rev().map(make_round).collect();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req1,
                dev_session_id: dev1,
                offset: off1,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 24,
                    offset: 0,
                    limit: ROUNDS_PAGE,
                    rounds: page1,
                    next_cursor: Some("host-cursor-1".into()),
                    has_more: true,
                }),
            },
        );
        let (treq1, tdev1, tround1, tev1, toff1, _) = expect_timeline_command(&rx);
        assert_eq!(tround1, "run_24");
        let tl24 = timeline(
            &make_round(24),
            vec![event(1, now - 50_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: treq1,
                dev_session_id: tdev1,
                round_id: tround1,
                event_offset: tev1,
                offset_bytes: toff1,
                outcome: Ok(tl24),
            },
        );
        assert!(s.persistent.sessions["ps_1"].has_more_rounds());
        load_more_rounds(&mut s, "ps_1");
        let (req2, dev2, off2, _lim2, cursor2) = expect_rounds_command_full(&rx);
        assert_eq!(dev2, "ps_1");
        assert_eq!(cursor2.as_deref(), Some("host-cursor-1"), "翻页必须回传 Host 稳定游标");
        assert_eq!(off2, 0, "cursor 模式不再发 offset");
        let page2: Vec<PersistentRoundSummary> = (1..=4).rev().map(make_round).collect();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req2,
                dev_session_id: dev2,
                offset: off2,
                cursor: cursor2,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 25,
                    offset: 3,
                    limit: ROUNDS_PAGE,
                    rounds: page2,
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        assert_eq!(s.persistent.sessions["ps_1"].rounds.len(), 24);
        let (req3, dev3, off3, _lim3, cursor3) = expect_rounds_command_full(&rx);
        assert_eq!(dev3, "ps_1");
        assert_eq!(cursor3, None, "头部刷新回到第一页");
        assert_eq!(off3, 0);
        let mut head_rounds = vec![make_round(25)];
        for number in (2..=24).rev() {
            head_rounds.push(make_round(number));
        }
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req3,
                dev_session_id: dev3,
                offset: off3,
                cursor: cursor3,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 25,
                    offset: 0,
                    limit: 24,
                    rounds: head_rounds,
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            assert_eq!(view.rounds.len(), 25, "新轮与全部旧轮均在本地");
            assert_eq!(view.rounds.first().map(|r| r.round_id.as_str()), Some("run_25"));
            assert_eq!(view.rounds.last().map(|r| r.round_id.as_str()), Some("run_1"));
            assert!(!view.has_more_rounds(), "hasMore 采用 Host 显式值不再卡在 24/25");
        }
        let (treq25, tdev25, tround25, tev25, toff25, _) = expect_timeline_command(&rx);
        assert_eq!(tround25, "run_25");
        let tl25 = timeline(
            &make_round(25),
            vec![event(1, now, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: treq25,
                dev_session_id: tdev25,
                round_id: tround25,
                event_offset: tev25,
                offset_bytes: toff25,
                outcome: Ok(tl25),
            },
        );
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "第 25 轮"), "新插入的轮次经头部刷新进入时间线");
    }

    #[test]
    fn recovery_banner_waits_for_refresh_success_and_clears_on_failure_or_new_interruption() {
        let now = now_epoch_ms();
        let online_session = persistent_session(
            "ps_1",
            "proj-a",
            "serial:esp32",
            "ESP32-S3",
            "恢复横幅",
            false,
            "open",
            "online",
            "serial-log-1",
            "COM3",
            1,
            1,
            "run_1",
            false,
            0,
            "",
        );
        let (mut s, rx) = state_with(vec![online_session.clone()], "ps_1");
        let r1 = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r1.clone()]);
        let tl1 = timeline(
            &r1,
            vec![event(1, now - 59_000.0, "opened", "agent", "")],
            &[],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, tl1);
        let mut rt = render(s, 1280.0, 800.0, 1.0);

        let mut offline = online_session.clone();
        offline.state = "interrupted".into();
        offline.presence = "offline".into();
        offline.live_session_id = String::new();
        offline.interrupted = true;
        offline.close_reason = "host-restart".into();
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![offline.clone()])));
        rt.frame(0.0);
        rt.frame(0.0);
        let (tx2, rx2) = sync_channel(32);
        rt.state.host_cmd = Some(tx2);
        let mut online = offline.clone();
        online.state = "open".into();
        online.presence = "online".into();
        online.live_session_id = "serial-log-1".into();
        online.interrupted = false;
        online.close_reason = String::new();
        online.round_count = 2;
        online.latest_round_number = 2;
        online.active_round_id = "run_2".into();
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![online.clone()])));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "正在刷新最新轮次"));
        assert!(!has_text(&rt, "已重新加载最新轮次"), "回包前不得提前宣称成功");
        let (req_fail, dev_fail, off_fail, _lim_fail) = expect_rounds_command(&rx2);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id: req_fail,
                    dev_session_id: dev_fail,
                    offset: off_fail,
                    cursor: None,
                    outcome: Err(RpcFailure {
                        code: "host/fail".into(),
                        message: "boom".into(),
                        reason: String::new(),
                        status: None,
                        transport: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "刷新失败"), "失败横幅替换待刷新提示");
        assert!(!has_text(&rt, "已重新加载最新轮次"));

        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![offline.clone()])));
        rt.frame(0.0);
        let (tx3, rx3) = sync_channel(32);
        rt.state.host_cmd = Some(tx3);
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![online.clone()])));
        rt.frame(0.0);
        rt.frame(0.0);
        let (req_ok, dev_ok, off_ok, lim_ok) = expect_rounds_command(&rx3);
        let r2 = round("run_2", 2, now - 10_000.0, "open", "", 1, vec![]);
        let r1b = round("run_1", 1, now - 60_000.0, "interrupted", "host-restart", 0, vec![]);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id: req_ok,
                    dev_session_id: dev_ok,
                    offset: off_ok,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 2,
                        offset: off_ok,
                        limit: lim_ok,
                        rounds: vec![r2.clone(), r1b],
                        next_cursor: None,
                        has_more: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        let (treq_fail, tdev_fail, tround_fail, tev_fail, toff_fail, _) =
            expect_timeline_command(&rx3);
        assert_eq!(tround_fail, "run_2");
        assert!(has_text(&rt, "正在加载最新轮次"));
        assert!(!has_text(&rt, "已重新加载最新轮次"));
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentTimeline {
                    request_id: treq_fail,
                    dev_session_id: tdev_fail,
                    round_id: tround_fail,
                    event_offset: tev_fail,
                    offset_bytes: toff_fail,
                    outcome: Err(RpcFailure {
                        code: "host/fail".into(),
                        message: "timeline-boom".into(),
                        reason: String::new(),
                        status: None,
                        transport: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "刷新失败"));
        assert!(!has_text(&rt, "已重新加载最新轮次"));

        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![offline.clone()])));
        rt.frame(0.0);
        let (tx4, rx4) = sync_channel(32);
        rt.state.host_cmd = Some(tx4);
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![online.clone()])));
        rt.frame(0.0);
        rt.frame(0.0);
        let (req_ok2, dev_ok2, off_ok2, lim_ok2) = expect_rounds_command(&rx4);
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentRounds {
                    request_id: req_ok2,
                    dev_session_id: dev_ok2,
                    offset: off_ok2,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 2,
                        offset: off_ok2,
                        limit: lim_ok2,
                        rounds: vec![
                            r2.clone(),
                            round("run_1", 1, now - 60_000.0, "interrupted", "host-restart", 0, vec![]),
                        ],
                        next_cursor: None,
                        has_more: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        let (treq_ok, tdev_ok, tround_ok, tev_ok, toff_ok, _) = expect_timeline_command(&rx4);
        let tl2 = timeline(
            &r2,
            vec![
                event(1, now - 9_000.0, "reconnected", "system", ""),
                event(2, now - 8_000.0, "opened", "agent", ""),
            ],
            &[raw(now - 7_000.0, "rx", "after-recovery\n")],
            true,
            "",
            vec![],
            true,
            2,
        );
        rt.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::PersistentTimeline {
                    request_id: treq_ok,
                    dev_session_id: tdev_ok,
                    round_id: tround_ok,
                    event_offset: tev_ok,
                    offset_bytes: toff_ok,
                    outcome: Ok(tl2),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(has_text(&rt, "已重新加载最新轮次"), "实际刷新成功后才显示成功横幅");
        rt.update(|s, _| apply_host_event(s, HostEvent::Sessions(vec![offline])));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(!has_text(&rt, "已重新加载最新轮次"), "再次中断后成功横幅不得残留");
        assert!(has_text(&rt, "等待恢复"));
    }

    #[test]
    fn real_frame_rx_workflow_and_ansi_dedup_matches_host_archive_rules() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "真实帧去重", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let (req, dev, round_id, ev_off, off_bytes, _max) = expect_timeline_command(&rx);
        let archive_raw = [
            raw(1_000.0, "rx", "OK\n"),
            raw(2_001.0, "sys", "plan ready\n"),
            raw(3_002.0, "rx", "\x1b[31mRED\x1b[0m\n"),
            raw_actor(4_003.0, "tx", "[AI] go\n", "agent"),
        ];
        let tl = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &archive_raw,
            true,
            "",
            vec![],
            true,
            1,
        );
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: req,
                dev_session_id: dev,
                round_id,
                event_offset: ev_off,
                offset_bytes: off_bytes,
                outcome: Ok(tl),
            },
        );
        // 真实 Host 帧：缺 source/kind 的 RX、"agent" 无 TX 方向的工作流、彩色 RX、
        // 带 direction=tx 的 Agent TX，以及一条同文同时间的独立 RX。
        let frame = host_source::parse_json(r#"{
            "type":"snapshot",
            "lines":[
                {"seq":1,"text":"OK","hostTime":1000},
                {"seq":2,"text":"plan ready","hostTime":2001,"source":"agent","kind":"plan"},
                {"seq":3,"text":"\u001b[31mRED\u001b[0m","hostTime":3002},
                {"seq":4,"text":"[AI] go","hostTime":4003,"source":"agent","kind":"input","direction":"tx"},
                {"seq":5,"text":"OK","hostTime":1000}
            ]
        }"#).expect("frame json");
        let mut tracker = crate::host_source::StreamTracker::new(2000);
        let parsed = tracker.process(&frame).snapshot.expect("snapshot lines");
        assert_eq!(parsed.len(), 5);
        assert_eq!(parsed[0].direction, "");
        assert_eq!(parsed[2].text, "RED", "实时流完成 strip_ansi");
        assert_eq!(parsed[3].direction, "tx");
        note_live_lines(&mut s, "serial-log-1", &parsed);
        {
            let live = s
                .persistent
                .sessions
                .get("ps_1")
                .and_then(|view| view.live_rounds.get("run_1"))
                .expect("live bucket");
            assert_eq!(live.lines[0].s, "rx", "缺 source/kind 的 Host 行归档为 rx");
            assert_eq!(live.lines[0].direction, "rx");
            assert_eq!(live.lines[1].s, "sys", "无 TX 标记的 agent 工作流归档为 sys");
            assert_eq!(live.lines[1].direction, "unknown");
            assert_eq!(live.lines[2].s, "rx");
            assert_eq!(live.lines[3].s, "tx");
            assert_eq!(live.lines[3].actor, "agent");
        }
        let rt = render(s, 1280.0, 800.0, 1.0);
        let texts = texts(&rt);
        let count = |needle: &str| texts.iter().filter(|text| text.as_str() == needle).count();
        assert_eq!(count("OK"), 2, "一条归档只消费一条实时记录，同文独立 RX 仍保留");
        assert_eq!(count("plan ready"), 1, "工作流行归档 sys 与实时 sys 一对一去重");
        assert_eq!(count("RED"), 1, "实时 strip_ansi 与归档原始 ANSI 统一匹配文本");
        assert_eq!(count("[AI] go"), 1, "direction=tx 的 Agent 行归档 tx/agent 对齐");
        let raw = &rt
            .state
            .persistent
            .sessions["ps_1"]
            .timelines["run_1"]
            .raw_lines;
        assert!(
            raw.iter().any(|line| line.x.contains('\x1b')),
            "归档保留原始转义码供 ANSI 渲染"
        );
        assert!(has_text(&rt, "系统"), "工作流行使用系统标记");
        assert!(has_text(&rt, "Agent"), "Agent TX 使用 Agent 标记");
    }

    #[test]
    fn rounds_head_refresh_merges_disjoint_windows_and_old_has_more_false() {
        for initial_has_more in [true, false] {
            let now = now_epoch_ms();
            let selected = persistent_session(
                "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "跨页合并", false,
                "open", "online", "serial-log-1", "COM3", 24, 24, "run_24", false, 0, "",
            );
            let (mut s, rx) = state_with(vec![selected], "ps_1");
            let make_round = |number: u64| {
                let mut r = round(
                    &format!("run_{number}"),
                    number,
                    now - (number as f64) * 60_000.0,
                    if number == 24 { "open" } else { "closed" },
                    if number == 24 { "" } else { "closed" },
                    0,
                    vec![],
                );
                r.dev_session_id = "ps_1".into();
                r
            };
            let (req1, dev1, off1, _lim1) = expect_rounds_command(&rx);
            assert_eq!(off1, 0);
            let page1: Vec<PersistentRoundSummary> = (5..=24).rev().map(make_round).collect();
            apply_host_event(
                &mut s,
                HostEvent::PersistentRounds {
                    request_id: req1,
                    dev_session_id: dev1,
                    offset: off1,
                    cursor: None,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 24,
                        offset: 0,
                        limit: ROUNDS_PAGE,
                        rounds: page1,
                        next_cursor: if initial_has_more { Some("cursor-4".into()) } else { None },
                        has_more: initial_has_more,
                    }),
                },
            );
            let (treq1, tdev1, tround1, tev1, toff1, _) = expect_timeline_command(&rx);
            assert_eq!(tround1, "run_24");
            let tl24 = timeline(&make_round(24), vec![], &[], true, "", vec![], true, 0);
            apply_host_event(
                &mut s,
                HostEvent::PersistentTimeline {
                    request_id: treq1,
                    dev_session_id: tdev1,
                    round_id: tround1,
                    event_offset: tev1,
                    offset_bytes: toff1,
                    outcome: Ok(tl24),
                },
            );
            crate::persistent::sync_selected(&mut s, true);
            let (req2, dev2, off2, _lim2, cursor2) = expect_rounds_command_full(&rx);
            assert_eq!(dev2, "ps_1");
            assert_eq!(off2, 0);
            assert_eq!(cursor2, None);
            let page2: Vec<PersistentRoundSummary> = (26..=45).rev().map(make_round).collect();
            apply_host_event(
                &mut s,
                HostEvent::PersistentRounds {
                    request_id: req2,
                    dev_session_id: dev2,
                    offset: off2,
                    cursor: cursor2,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 45,
                        offset: 0,
                        limit: ROUNDS_PAGE,
                        rounds: page2,
                        next_cursor: Some("cursor-25".into()),
                        has_more: true,
                    }),
                },
            );
            let (treq2, tdev2, tround2, tev2, toff2, _) = expect_timeline_command(&rx);
            assert_eq!(tround2, "run_45");
            let tl45 = timeline(&make_round(45), vec![], &[], true, "", vec![], true, 0);
            apply_host_event(
                &mut s,
                HostEvent::PersistentTimeline {
                    request_id: treq2,
                    dev_session_id: tdev2,
                    round_id: tround2,
                    event_offset: tev2,
                    offset_bytes: toff2,
                    outcome: Ok(tl45),
                },
            );
            {
                let view = &s.persistent.sessions["ps_1"];
                assert_eq!(view.rounds.len(), 40, "旧窗口与新窗口均保留");
                assert_eq!(view.rounds.first().map(|r| r.round_number), Some(45));
                assert_eq!(view.rounds.last().map(|r| r.round_number), Some(5));
                assert_eq!(
                    view.rounds_next_cursor.as_deref(),
                    Some("cursor-25"),
                    "断开窗口必须改用新头页游标，不能沿用旧游标或旧 hasMore=false"
                );
                assert!(view.has_more_rounds());
            }
            load_more_rounds(&mut s, "ps_1");
            let (req3, dev3, off3, _lim3, cursor3) = expect_rounds_command_full(&rx);
            assert_eq!(dev3, "ps_1");
            assert_eq!(off3, 0);
            assert_eq!(cursor3.as_deref(), Some("cursor-25"));
            let page3: Vec<PersistentRoundSummary> = (6..=25).rev().map(make_round).collect();
            apply_host_event(
                &mut s,
                HostEvent::PersistentRounds {
                    request_id: req3,
                    dev_session_id: dev3,
                    offset: off3,
                    cursor: cursor3,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 45,
                        offset: 19,
                        limit: ROUNDS_PAGE,
                        rounds: page3,
                        next_cursor: Some("cursor-5".into()),
                        has_more: true,
                    }),
                },
            );
            assert_eq!(s.persistent.sessions["ps_1"].rounds.len(), 41);
            load_more_rounds(&mut s, "ps_1");
            let (req4, dev4, off4, _lim4, cursor4) = expect_rounds_command_full(&rx);
            assert_eq!(dev4, "ps_1");
            assert_eq!(off4, 0);
            assert_eq!(cursor4.as_deref(), Some("cursor-5"));
            let page4: Vec<PersistentRoundSummary> = (1..=5).rev().map(make_round).collect();
            apply_host_event(
                &mut s,
                HostEvent::PersistentRounds {
                    request_id: req4,
                    dev_session_id: dev4,
                    offset: off4,
                    cursor: cursor4,
                    outcome: Ok(PersistentRoundsPage {
                        dev_session_id: "ps_1".into(),
                        total: 45,
                        offset: 40,
                        limit: ROUNDS_PAGE,
                        rounds: page4,
                        next_cursor: None,
                        has_more: false,
                    }),
                },
            );
            let view = &s.persistent.sessions["ps_1"];
            assert_eq!(view.rounds.len(), 45, "所有轮次最终可达且无重复");
            let numbers: Vec<u64> = view.rounds.iter().map(|r| r.round_number).collect();
            let expected: Vec<u64> = (1..=45).rev().collect();
            assert_eq!(numbers, expected, "保持最新在前的完整顺序");
            let mut ids: Vec<&str> = view.rounds.iter().map(|r| r.round_id.as_str()).collect();
            ids.sort_unstable();
            ids.dedup();
            assert_eq!(ids.len(), 45);
            assert!(!view.has_more_rounds());
        }
    }

    #[test]
    fn rounds_stale_cursor_after_host_restart_recovers_via_fresh_head_cursor() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "重启游标", false,
            "open", "online", "serial-log-1", "COM3", 24, 24, "run_24", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let make_round = |number: u64| {
            let mut r = round(
                &format!("run_{number}"),
                number,
                now - (number as f64) * 60_000.0,
                if number == 24 { "open" } else { "closed" },
                if number == 24 { "" } else { "closed" },
                0,
                vec![],
            );
            r.dev_session_id = "ps_1".into();
            r
        };
        let (req1, dev1, off1, _lim1) = expect_rounds_command(&rx);
        let page1: Vec<PersistentRoundSummary> = (5..=24).rev().map(make_round).collect();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req1,
                dev_session_id: dev1,
                offset: off1,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 24,
                    offset: 0,
                    limit: ROUNDS_PAGE,
                    rounds: page1.clone(),
                    next_cursor: Some("old-key-cursor".into()),
                    has_more: true,
                }),
            },
        );
        let (treq1, tdev1, tround1, tev1, toff1, _) = expect_timeline_command(&rx);
        let tl24 = timeline(&make_round(24), vec![], &[], true, "", vec![], true, 0);
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: treq1,
                dev_session_id: tdev1,
                round_id: tround1,
                event_offset: tev1,
                offset_bytes: toff1,
                outcome: Ok(tl24),
            },
        );
        load_more_rounds(&mut s, "ps_1");
        let (req_bad, dev_bad, _off_bad, _lim_bad, cursor_bad) = expect_rounds_command_full(&rx);
        assert_eq!(cursor_bad.as_deref(), Some("old-key-cursor"));
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req_bad,
                dev_session_id: dev_bad,
                offset: 0,
                cursor: cursor_bad,
                outcome: Err(RpcFailure {
                    code: "session/validation-failed".into(),
                    message: "分页游标无效".into(),
                    reason: String::new(),
                    status: Some(200),
                    transport: false,
                }),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            assert_eq!(view.rounds.len(), 20, "游标失效不丢已加载窗口");
            assert!(view.rounds_error.as_deref().is_some_and(|e| e.contains("分页游标无效")));
            assert!(view.rounds_next_cursor.is_none(), "失效旧游标不得继续复用");
        }
        retry_rounds(&mut s, "ps_1");
        let (req_retry, dev_retry, off_retry, _lim_retry, cursor_retry) =
            expect_rounds_command_full(&rx);
        assert_eq!(dev_retry, "ps_1");
        assert_eq!(off_retry, 0);
        assert_eq!(cursor_retry, None, "重试回到头部换取新游标");
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req_retry,
                dev_session_id: dev_retry,
                offset: 0,
                cursor: None,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 24,
                    offset: 0,
                    limit: ROUNDS_PAGE,
                    rounds: page1,
                    next_cursor: Some("new-key-cursor".into()),
                    has_more: true,
                }),
            },
        );
        let (treq_r, tdev_r, tround_r, tev_r, toff_r, _) = expect_timeline_command(&rx);
        assert_eq!(tround_r, "run_24");
        let tl24_refresh = timeline(&make_round(24), vec![], &[], true, "", vec![], true, 0);
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: treq_r,
                dev_session_id: tdev_r,
                round_id: tround_r,
                event_offset: tev_r,
                offset_bytes: toff_r,
                outcome: Ok(tl24_refresh),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            assert_eq!(view.rounds_next_cursor.as_deref(), Some("new-key-cursor"));
            assert!(view.rounds_error.is_none());
        }
        load_more_rounds(&mut s, "ps_1");
        let (req_ok, dev_ok, _off_ok, _lim_ok, cursor_ok) = expect_rounds_command_full(&rx);
        assert_eq!(cursor_ok.as_deref(), Some("new-key-cursor"));
        let tail: Vec<PersistentRoundSummary> = (1..=4).rev().map(make_round).collect();
        apply_host_event(
            &mut s,
            HostEvent::PersistentRounds {
                request_id: req_ok,
                dev_session_id: dev_ok,
                offset: 20,
                cursor: cursor_ok,
                outcome: Ok(PersistentRoundsPage {
                    dev_session_id: "ps_1".into(),
                    total: 24,
                    offset: 20,
                    limit: ROUNDS_PAGE,
                    rounds: tail,
                    next_cursor: None,
                    has_more: false,
                }),
            },
        );
        let view = &s.persistent.sessions["ps_1"];
        assert_eq!(view.rounds.len(), 24, "新游标恢复后补齐全部旧轮且不重复");
        let numbers: Vec<u64> = view.rounds.iter().map(|r| r.round_number).collect();
        assert_eq!(numbers, (1..=24).rev().collect::<Vec<_>>());
        assert!(!view.has_more_rounds());
    }

    #[test]
    fn live_eviction_backfills_from_old_archive_eof_and_survives_unavailable_archive_reset() {
        let now = now_epoch_ms();
        // 场景一：上次归档已 EOF，追加超过实时上限后从旧 EOF 追补。
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "追补缺口", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected.clone()], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(500.0, "rx", "archive-old\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        let old_eof = page1.next_offset_bytes;
        assert!(old_eof > 0);
        respond_timeline(&mut s, &rx, page1);
        let live_texts: Vec<String> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| format!("cap-{i}\n"))
            .collect();
        let live_lines: Vec<LogEntry> = live_texts
            .iter()
            .enumerate()
            .map(|(i, text)| live_entry(i as u64 + 1, text, "device", 1_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        let evicted: Vec<RawLine<'_>> = live_texts[..5]
            .iter()
            .enumerate()
            .map(|(i, text)| raw(1_000.0 + i as f64, "rx", text.as_str()))
            .collect();
        let (breq, bdev, bround, bev, boff, _bmax) = expect_timeline_command(&rx);
        assert_eq!(bround, "run_1");
        assert_eq!(boff, old_eof, "即使 archive_eof=true 也必须从旧 EOF 发起追补");
        let mut backfill = timeline(&r, vec![], &evicted, true, "", vec![], true, 1);
        backfill.next_offset_bytes = old_eof + backfill.next_offset_bytes;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(backfill),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            assert_eq!(view.live_rounds["run_1"].dropped, 0, "归档追补覆盖后缺口归零");
            assert!(
                view.timelines["run_1"].raw_lines.iter().any(|line| line.x.contains("cap-0")),
                "被淘汰旧行从旧 EOF 归档追回"
            );
        }
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(!has_text(&rt, "已淘汰 5 条"), "补齐后不再误报缺口");

        // 场景二：归档不可用，淘汰缺口必须在 reset 后继续可见且明确不可恢复。
        let (mut s2, rx2) = state_with(vec![selected], "ps_1");
        s2.host_subscriptions.insert("serial-log-1".to_string(), 1);
        respond_rounds(&mut s2, &rx2, 1, vec![r.clone()]);
        let unavailable = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[],
            false,
            "log-archive-unavailable",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s2, &rx2, unavailable);
        let live_lines2: Vec<LogEntry> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| live_entry(i + 1, &format!("gap-{i}\n"), "device", 2_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s2, "serial-log-1", &live_lines2);
        assert!(rx2.try_recv().is_err(), "归档不可用时不得发无效追补请求");
        assert_eq!(
            s2.persistent.sessions["ps_1"].live_rounds["run_1"].dropped,
            5
        );
        let mut rt2 = render(s2, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt2, "已淘汰 5 条"));
        assert!(has_text(&rt2, "无法补齐"), "不得谎称归档可继续补齐");
        assert!(!has_text(&rt2, "归档可继续补齐"));
        rt2.update(|s, _| {
            apply_host_event(
                s,
                HostEvent::LogReset {
                    session_id: "serial-log-1".into(),
                    generation: 1,
                    connection: 1,
                    lines: vec![live_entry(1, "after-reset\n", "device", 3_000.0)],
                },
            );
        });
        rt2.frame(0.0);
        rt2.frame(0.0);
        assert_eq!(
            rt2.state.persistent.sessions["ps_1"].live_rounds["run_1"].dropped,
            5,
            "LogReset 不得清掉尚未补齐的淘汰缺口计数"
        );
        assert!(has_text(&rt2, "已淘汰 5 条"), "reset 后缺口仍可见");
        assert!(has_text(&rt2, "无法补齐"));
        assert!(has_text(&rt2, "after-reset"));
    }

    #[test]
    fn live_eviction_tail_backfill_empty_eof_keeps_explicit_gap() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "空追补", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(500.0, "rx", "archive-old\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, page1.clone());
        let lines: Vec<LogEntry> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| live_entry(i + 1, &format!("lost-{i}\n"), "device", 1_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &lines);
        let (breq, bdev, bround, bev, boff, _) = expect_timeline_command(&rx);
        assert_eq!(boff, page1.next_offset_bytes);
        let mut empty = timeline(&r, vec![], &[], true, "", vec![], true, 1);
        empty.next_offset_bytes = boff;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(empty),
            },
        );
        let view = &s.persistent.sessions["ps_1"];
        assert_eq!(view.live_rounds["run_1"].dropped, 5);
        assert!(view.timelines["run_1"].archive_backfill_exhausted);
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 5 条"));
        assert!(has_text(&rt, "无法补齐"));
        assert!(!has_text(&rt, "归档可继续补齐"));
        assert!(
            find_key(&rt, "persistent-load-more-archive-run_1").is_none(),
            "追补已到 EOF 仍缺行时不再提供误导性的可恢复入口"
        );
    }

    #[test]
    fn live_eviction_gap_does_not_clear_for_unrelated_tail_lines() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "无关追补", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(500.0, "rx", "archive-old\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        let old_eof = page1.next_offset_bytes;
        respond_timeline(&mut s, &rx, page1);
        let live_texts: Vec<String> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| format!("cap-{i}\n"))
            .collect();
        let live_lines: Vec<LogEntry> = live_texts
            .iter()
            .enumerate()
            .map(|(i, text)| live_entry(i as u64 + 1, text, "device", 1_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        let (breq, bdev, bround, bev, boff, _) = expect_timeline_command(&rx);
        assert_eq!(bround, "run_1");
        assert_eq!(boff, old_eof);
        // 旧 EOF 追补只返回仍留在实时窗口的 cap-5..9，根本不含已淘汰的 cap-0..4。
        let tail: Vec<RawLine<'_>> = live_texts[5..10]
            .iter()
            .enumerate()
            .map(|(i, text)| raw(1_005.0 + i as f64, "rx", text.as_str()))
            .collect();
        let mut backfill = timeline(&r, vec![], &tail, true, "", vec![], true, 1);
        backfill.next_offset_bytes = old_eof + backfill.next_offset_bytes;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(backfill),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 5, "相似页行数不得抵消 cap-0..4 的 5 条缺口");
            assert_eq!(live.missing_tracked, 5);
            let missing_texts: Vec<&str> = live.missing.keys().map(|key| key.x.as_str()).collect();
            for i in 0..5 {
                assert!(
                    missing_texts.contains(&format!("cap-{i}").as_str()),
                    "缺失身份应保留 cap-{i}"
                );
            }
            assert!(
                view.timelines["run_1"].raw_lines.iter().any(|line| line.x.contains("cap-5")),
                "追补页确实已合并 cap-5..9"
            );
        }
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 5 条"), "用户仍需看到明确缺行提示");
        assert!(has_text(&rt, "无法补齐"));
    }

    #[test]
    fn live_eviction_gap_reconciles_existing_archive_and_empty_tail_eof() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "既有归档核销", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let live_texts: Vec<String> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| format!("cap-{i}\n"))
            .collect();
        let initial_archive: Vec<RawLine<'_>> = live_texts[..5]
            .iter()
            .enumerate()
            .map(|(i, text)| raw(1_000.0 + i as f64, "rx", text.as_str()))
            .collect();
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &initial_archive,
            true,
            "",
            vec![],
            true,
            1,
        );
        let old_eof = page1.next_offset_bytes;
        respond_timeline(&mut s, &rx, page1);
        let live_lines: Vec<LogEntry> = live_texts
            .iter()
            .enumerate()
            .map(|(i, text)| live_entry(i as u64 + 1, text, "device", 1_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 0, "既有归档页已含 cap-0..4，应立即核销为 0");
            assert!(live.missing.is_empty());
            assert_eq!(live.missing_tracked, 0);
        }
        let (breq, bdev, bround, bev, boff, _) = expect_timeline_command(&rx);
        assert_eq!(boff, old_eof);
        let mut empty = timeline(&r, vec![], &[], true, "", vec![], true, 1);
        empty.next_offset_bytes = boff;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(empty),
            },
        );
        let view = &s.persistent.sessions["ps_1"];
        assert_eq!(view.live_rounds["run_1"].dropped, 0, "空追补页不得把已核销缺口谎报为不可恢复");
        assert!(!view.timelines["run_1"].archive_backfill_exhausted);
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(!has_text(&rt, "已淘汰 5 条"), "既有归档已覆盖缺口时不得显示缺行提示");
        assert!(!has_text(&rt, "无法补齐"));
    }

    #[test]
    fn live_gap_partial_archive_coverage_cancels_one_missing_per_record() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "一对一核销", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        // 既有归档只有一个 "dup" 记录和 cap-2；cap-0/cap-1 是两条同身份缺失项。
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[
                raw(1_000.0, "rx", "dup\n"),
                raw(1_002.0, "rx", "cap-2\n"),
            ],
            true,
            "",
            vec![],
            true,
            1,
        );
        let old_eof = page1.next_offset_bytes;
        respond_timeline(&mut s, &rx, page1);
        let live_specs: Vec<(String, f64)> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| match i {
                0 | 1 => ("dup\n".to_string(), 1_000.0),
                2 | 3 | 4 => (format!("cap-{i}\n"), 1_000.0 + i as f64),
                _ => (format!("cap-{i}\n"), 1_000.0 + i as f64),
            })
            .collect();
        let live_lines: Vec<LogEntry> = live_specs
            .iter()
            .enumerate()
            .map(|(i, (text, at))| live_entry(i as u64 + 1, text, "device", *at))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(
                live.dropped, 3,
                "一条归档 dup 只能核销一条缺失；剩 1 dup + cap-3 + cap-4 = 3"
            );
            assert_eq!(
                live.missing.values().sum::<u64>(),
                3,
                "缺失身份计数应保留一条尚未核销的 dup"
            );
            assert!(live.missing.keys().any(|key| key.x == "dup" && live.missing.get(key) == Some(&1)));
        }
        let (breq, bdev, bround, bev, boff, _) = expect_timeline_command(&rx);
        assert_eq!(boff, old_eof);
        // 后续追补页只部分覆盖：补到 dup 和 cap-3，cap-4 仍缺。
        let mut backfill = timeline(
            &r,
            vec![],
            &[raw(1_000.0, "rx", "dup\n"), raw(1_003.0, "rx", "cap-3\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        backfill.next_offset_bytes = old_eof + backfill.next_offset_bytes;
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(backfill),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 1, "部分追补后仅剩 cap-4");
            assert_eq!(live.missing.len(), 1);
            assert!(live.missing.keys().any(|key| key.x == "cap-4"));
        }
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 1 条"));
    }

    #[test]
    fn osc_bel_and_st_title_sequences_dedup_render_and_preserve_archive_color() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "OSC 去重", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let bel_raw = "\x1b]0;title\x07\x1b[31mOK\x1b[0m\n";
        let st_raw = "\x1b]0;other\x1b\\\x1b[32mOK\x1b[0m\n";
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(1_000.0, "rx", bel_raw), raw(2_001.0, "rx", st_raw)],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, page1);
        let frame = host_source::parse_json(r#"{
            "type":"snapshot",
            "lines":[
                {"seq":1,"text":"\u001b]0;title\u0007\u001b[31mOK\u001b[0m","hostTime":1000},
                {"seq":2,"text":"\u001b]0;other\u001b\\\u001b[32mOK\u001b[0m","hostTime":2001}
            ]
        }"#).expect("OSC frame json");
        let mut tracker = crate::host_source::StreamTracker::new(2000);
        let parsed = tracker.process(&frame).snapshot.expect("snapshot lines");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].text, "OK", "BEL 终止 OSC 标题剥离后正文为 OK");
        assert_eq!(parsed[1].text, "OK", "ST 终止 OSC 标题剥离后正文为 OK");
        note_live_lines(&mut s, "serial-log-1", &parsed);
        assert_eq!(s.persistent.sessions["ps_1"].live_rounds["run_1"].lines.len(), 2);
        let rt = render(s, 1280.0, 800.0, 1.0);
        let rendered = texts(&rt);
        let ok_count = rendered.iter().filter(|text| text.as_str() == "OK").count();
        assert_eq!(ok_count, 2, "BEL/ST 两行各只显示一次，不得同时显示归档与实时副本");
        assert!(!rendered.iter().any(|text| text.contains("]0;") || text.contains("title") || text.contains("other")));
        let raw_lines = &rt
            .state
            .persistent
            .sessions["ps_1"]
            .timelines["run_1"]
            .raw_lines;
        assert_eq!(raw_lines.len(), 2);
        assert!(raw_lines[0].x.contains("\x1b]0;title\x07\x1b[31mOK\x1b[0m"));
        assert!(raw_lines[1].x.contains("\x1b]0;other\x1b\\\x1b[32mOK\x1b[0m"));
        assert_eq!(
            crate::log_model::ansi_segments(&raw_lines[0].x),
            vec![("OK".to_string(), Some(31)), ("\n".to_string(), None)],
            "归档原始 BEL OSC 色彩码保留"
        );
        assert_eq!(
            crate::log_model::ansi_segments(&raw_lines[1].x),
            vec![("OK".to_string(), Some(32)), ("\n".to_string(), None)],
            "归档原始 ST OSC 色彩码保留"
        );
    }

    #[test]
    fn live_gap_tracking_is_bounded_and_reports_unverified_excess() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "有界缺口", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let unavailable = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[],
            false,
            "log-archive-unavailable",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, unavailable);
        let extra = 10usize;
        let lines: Vec<LogEntry> = (0..(MAX_LIVE_LINES + MAX_TRACKED_MISSING + extra))
            .map(|i| live_entry(i as u64 + 1, &format!("bounded-{i}\n"), "device", 1_000.0 + i as f64))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &lines);
        let live = &s.persistent.sessions["ps_1"].live_rounds["run_1"];
        assert_eq!(live.missing.len(), MAX_TRACKED_MISSING, "缺失身份证据必须保持有界");
        assert_eq!(live.missing_tracked, MAX_TRACKED_MISSING as u64);
        assert_eq!(live.missing_unverified, extra as u64);
        assert_eq!(live.dropped, (MAX_TRACKED_MISSING + extra) as u64);
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 5010 条"));
        assert!(has_text(&rt, "含 10 条未核实缺口"));
        assert!(has_text(&rt, "无法补齐"));
    }

    #[test]
    fn live_eviction_consumed_archive_does_not_hide_still_live_duplicate() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "跨淘汰边界", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(1_000.0, "rx", "dup\n"), raw(1_002.0, "rx", "cap-2\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        respond_timeline(&mut s, &rx, page1);
        let live_specs: Vec<(String, f64)> = (0..(MAX_LIVE_LINES as u64 + 1))
            .map(|i| match i {
                0 | 1 => ("dup\n".to_string(), 1_000.0),
                2 => ("cap-2\n".to_string(), 1_002.0),
                _ => (format!("cap-{i}\n"), 1_000.0 + i as f64),
            })
            .collect();
        let live_lines: Vec<LogEntry> = live_specs
            .iter()
            .enumerate()
            .map(|(i, (text, at))| live_entry(i as u64 + 1, text, "device", *at))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 0, "首条 dup 被既有归档核销");
            assert_eq!(
                live.lines.iter().filter(|line| line.x == "dup").count(),
                1,
                "第二条同身份 dup 仍在实时窗口"
            );
        }
        let session = s.host_sessions.iter().find(|item| item.active).expect("selected session").clone();
        let theme = crate::tokens::dark();
        let rows = rows_for_session(&s, &session, now_epoch_ms(), &theme);
        let dup_rows = rows
            .iter()
            .filter(|row| matches!(&row.kind, RowKind::Raw { text, .. } if text == "dup"))
            .count();
        assert_eq!(dup_rows, 2, "归档 dup + 仍在窗口的第二条 dup 必须渲染 2 行");
    }

    #[test]
    fn archive_reread_same_page_keeps_eviction_gap_ledger_idempotent() {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "同页重读", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let page1 = timeline(
            &r,
            vec![event(1, now - 60_000.0, "opened", "agent", "")],
            &[raw(1_000.0, "rx", "dup\n"), raw(1_002.0, "rx", "cap-2\n")],
            true,
            "",
            vec![],
            true,
            1,
        );
        let old_eof = page1.next_offset_bytes;
        respond_timeline(&mut s, &rx, page1.clone());
        let live_specs: Vec<(String, f64)> = (0..(MAX_LIVE_LINES as u64 + 5))
            .map(|i| match i {
                0 | 1 => ("dup\n".to_string(), 1_000.0),
                2 | 3 | 4 => (format!("cap-{i}\n"), 1_000.0 + i as f64),
                _ => (format!("cap-{i}\n"), 1_000.0 + i as f64),
            })
            .collect();
        let live_lines: Vec<LogEntry> = live_specs
            .iter()
            .enumerate()
            .map(|(i, (text, at))| live_entry(i as u64 + 1, text, "device", *at))
            .collect();
        note_live_lines(&mut s, "serial-log-1", &live_lines);
        {
            let view = &s.persistent.sessions["ps_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 3, "既有归档核销一条 dup 和 cap-2 后剩 3 条");
            assert_eq!(live.missing_tracked, 3);
            assert_eq!(live.missing_unverified, 0);
        }
        let (breq, bdev, bround, bev, boff, _) = expect_timeline_command(&rx);
        assert_eq!(boff, old_eof);
        let mut empty = timeline(&r, vec![], &[], true, "", vec![], true, 1);
        empty.next_offset_bytes = boff; // 旧 EOF 空页且偏移不变
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: breq,
                dev_session_id: bdev,
                round_id: bround,
                event_offset: bev,
                offset_bytes: boff,
                outcome: Ok(empty),
            },
        );
        assert_eq!(s.persistent.sessions["ps_1"].live_rounds["run_1"].dropped, 3);

        retry_round_timeline(&mut s, "ps_1", "run_1");
        let (rreq, rdev, rround, rev, roff, _) = expect_timeline_command(&rx);
        assert_eq!(rev, 0);
        assert_eq!(roff, 0, "retry 从 0 重读同一首屏");
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id: rreq,
                dev_session_id: rdev,
                round_id: rround,
                event_offset: rev,
                offset_bytes: roff,
                outcome: Ok(page1),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let round = &view.timelines["run_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(
                live.dropped, 3,
                "重读相同归档首屏不得让已消耗 dup 再次核销缺口"
            );
            assert_eq!(live.missing_tracked, 3);
            assert_eq!(live.missing_unverified, 0);
            let dup_identity = archive_line_identity(
                round
                    .raw_lines
                    .iter()
                    .find(|line| line.x.trim_end_matches(['\r', '\n']) == "dup")
                    .expect("same-page raw dup"),
            );
            assert_eq!(
                round.archive_pool.get(&dup_identity).map(|entry| entry.loaded),
                Some(1)
            );
            assert_eq!(
                round.archive_pool.get(&dup_identity).map(|entry| entry.consumed),
                Some(0)
            );
            assert_eq!(round.archive_consumed.get(&dup_identity), Some(&1));
        }
        let rt = render(s, 1280.0, 800.0, 1.0);
        assert!(has_text(&rt, "已淘汰 3 条"));
    }

    struct HostArchiveRecord {
        t: f64,
        s: String,
        x: String,
    }

    impl HostArchiveRecord {
        fn raw_line(&self) -> RawLine<'_> {
            RawLine {
                t: self.t,
                s: &self.s,
                x: &self.x,
                actor: None,
            }
        }
    }

    #[derive(Default)]
    struct HostArchiveModel {
        records: Vec<HostArchiveRecord>,
        ends: Vec<u64>,
        total: u64,
    }

    impl HostArchiveModel {
        fn push_line(&mut self, t: f64, text: &str) {
            let record = HostArchiveRecord {
                t,
                s: "rx".to_string(),
                x: text.to_string(),
            };
            let len = encode_raw(&[record.raw_line()]).1;
            self.total += len;
            self.ends.push(self.total);
            self.records.push(record);
        }

        fn page(&self, offset: u64) -> (Vec<RawLine<'_>>, bool, u64) {
            let start = self.ends.partition_point(|end| *end <= offset);
            if start >= self.records.len() {
                return (Vec::new(), true, offset);
            }
            let mut end = start;
            let mut bytes = 0u64;
            while end < self.records.len() {
                let prev = if end == 0 { 0 } else { self.ends[end - 1] };
                let len = self.ends[end] - prev;
                if end > start && bytes + len > ARCHIVE_PAGE_BYTES {
                    break;
                }
                bytes += len;
                end += 1;
            }
            let lines: Vec<RawLine<'_>> = self.records[start..end]
                .iter()
                .map(HostArchiveRecord::raw_line)
                .collect();
            (lines, offset + bytes >= self.total, offset + bytes)
        }
    }

    fn drain_host_timeline_pages(
        s: &mut State,
        rx: &Receiver<HostCommand>,
        archive: &HostArchiveModel,
        round_summary: &PersistentRoundSummary,
    ) -> usize {
        let mut pages = 0usize;
        while let Ok(command) = rx.try_recv() {
            match command {
                HostCommand::PersistentTimeline {
                    request_id,
                    dev_session_id,
                    round_id,
                    event_offset,
                    offset_bytes,
                    ..
                } => {
                    let (raw_lines, eof, next_offset) = archive.page(offset_bytes);
                    let mut page = timeline(
                        round_summary,
                        Vec::new(),
                        &raw_lines,
                        true,
                        "",
                        Vec::new(),
                        eof,
                        1,
                    );
                    page.next_offset_bytes = next_offset;
                    apply_host_event(
                        s,
                        HostEvent::PersistentTimeline {
                            request_id,
                            dev_session_id,
                            round_id,
                            event_offset,
                            offset_bytes,
                            outcome: Ok(page),
                        },
                    );
                    pages += 1;
                }
                HostCommand::Activate(_) => {}
                other => panic!("long-session harness: unexpected host command {other:?}"),
            }
        }
        pages
    }

    struct LedgerMeasurement {
        total_lines: usize,
        entries: usize,
        active_approx_bytes: usize,
        fifo_entries: usize,
        fifo_capacity: usize,
        fifo_approx_bytes: usize,
        baked_entries: usize,
        pool_entries: usize,
        pool_consumed_extra_bytes: usize,
        raw_lines: usize,
        dropped: u64,
    }

    fn identity_string_heap(identity: &LineIdentity) -> usize {
        identity.s.capacity()
            + identity.direction.capacity()
            + identity.actor.capacity()
            + identity.x.capacity()
    }

    fn measure_archive_consumed_ledger(total_lines: usize) -> LedgerMeasurement {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "长会话账本", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let (request_id, dev_session_id, round_id, event_offset, offset_bytes, _) =
            expect_timeline_command(&rx);
        let empty = timeline(&r, Vec::new(), &[], true, "", Vec::new(), true, 1);
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id,
                dev_session_id,
                round_id,
                event_offset,
                offset_bytes,
                outcome: Ok(empty),
            },
        );
        let mut archive = HostArchiveModel::default();
        let mut emitted = 0usize;
        let mut pages = 0usize;
        let mut next_chunk = MAX_LIVE_LINES;
        while emitted < total_lines {
            let want = next_chunk.min(total_lines - emitted);
            let mut lines = Vec::with_capacity(want);
            for index in 0..want {
                let line_index = emitted + index;
                let text = format!("long-session-{line_index}\n");
                let at = 10_000.0 + line_index as f64;
                archive.push_line(at, &text);
                lines.push(live_entry(line_index as u64 + 1, &text, "device", at));
            }
            note_live_lines(&mut s, "serial-log-1", &lines);
            pages += drain_host_timeline_pages(&mut s, &rx, &archive, &r);
            emitted += want;
            next_chunk = 500;
        }
        let view = &s.persistent.sessions["ps_1"];
        let round = &view.timelines["run_1"];
        let live = &view.live_rounds["run_1"];
        assert_eq!(live.dropped, 0, "归档已覆盖全部淘汰缺口");
        assert_eq!(live.missing_unverified, 0);
        let entries = round.archive_consumed.len();
        let active_approx_bytes = round.archive_consumed.capacity()
            * (std::mem::size_of::<(LineIdentity, u64)>() + 1)
            + round
                .archive_consumed
                .keys()
                .map(identity_string_heap)
                .sum::<usize>();
        let fifo_entries = round.archive_consumed_order.len();
        let fifo_capacity = round.archive_consumed_order.capacity();
        let fifo_approx_bytes = fifo_capacity * std::mem::size_of::<LineIdentity>()
            + round
                .archive_consumed_order
                .iter()
                .map(identity_string_heap)
                .sum::<usize>();
        let baked_entries = round
            .archive_pool
            .values()
            .filter(|entry| entry.consumed > 0)
            .count();
        let pool_consumed_extra_bytes = round.archive_pool.capacity()
            * (std::mem::size_of::<ArchivePoolEntry>() - std::mem::size_of::<u64>());
        assert!(pages > 0);
        LedgerMeasurement {
            total_lines,
            entries,
            active_approx_bytes,
            fifo_entries,
            fifo_capacity,
            fifo_approx_bytes,
            baked_entries,
            pool_entries: round.archive_pool.len(),
            pool_consumed_extra_bytes,
            raw_lines: round.raw_lines.len(),
            dropped: live.dropped,
        }
    }

    #[test]
    fn archive_consumed_ledger_is_bounded_during_long_session_output() {
        let measurements: Vec<LedgerMeasurement> = [6_000usize, 10_000usize, 100_000usize]
            .into_iter()
            .map(measure_archive_consumed_ledger)
            .collect();
        for m in &measurements {
            eprintln!(
                "archive_consumed_ledger total_lines={} entries={} active_approx_bytes={} fifo_entries={} fifo_capacity={} fifo_approx_bytes={} baked_entries={} pool_entries={} pool_consumed_extra_bytes={} raw_lines={} dropped={}",
                m.total_lines,
                m.entries,
                m.active_approx_bytes,
                m.fifo_entries,
                m.fifo_capacity,
                m.fifo_approx_bytes,
                m.baked_entries,
                m.pool_entries,
                m.pool_consumed_extra_bytes,
                m.raw_lines,
                m.dropped
            );
        }
        assert_eq!(
            measurements[0].entries, 1_000,
            "未达上限前仍需逐条记录已消费归档出现"
        );
        assert_eq!(measurements[0].fifo_entries, measurements[0].entries);
        assert_eq!(
            measurements[0].baked_entries, 0,
            "未越界前不应并入归档索引"
        );
        for m in &measurements {
            assert!(
                m.entries <= MAX_ARCHIVE_CONSUMED_ENTRIES,
                "消费映射必须有界：{} 行输出后 {} 条",
                m.total_lines,
                m.entries
            );
            assert_eq!(
                m.fifo_entries, m.entries,
                "FIFO 队列必须与消费映射同界且同步：{} 行输出后",
                m.total_lines
            );
            assert!(
                m.fifo_capacity <= MAX_ARCHIVE_CONSUMED_ENTRIES * 2,
                "FIFO 队列容量必须有界：{} 行输出后容量 {}",
                m.total_lines,
                m.fifo_capacity
            );
            assert!(
                m.active_approx_bytes < 3_000_000,
                "消费映射含键字符串内存必须有界：{} 行输出后约 {} 字节",
                m.total_lines,
                m.active_approx_bytes
            );
            assert!(
                m.fifo_approx_bytes < 2_000_000,
                "FIFO 队列含克隆键字符串内存必须有界：{} 行输出后约 {} 字节",
                m.total_lines,
                m.fifo_approx_bytes
            );
            assert!(
                m.pool_consumed_extra_bytes < 2_000_000,
                "并入归档索引的消费字段增量必须有界：{} 行输出后约 {} 字节",
                m.total_lines,
                m.pool_consumed_extra_bytes
            );
            assert!(
                m.baked_entries <= m.pool_entries,
                "并入归档索引的消费条目不得超过索引条目"
            );
        }
        assert_eq!(
            measurements[1].entries, MAX_ARCHIVE_CONSUMED_ENTRIES,
            "长会话到达上限后应保持有界"
        );
        assert_eq!(
            measurements[2].entries, measurements[1].entries,
            "输出量增加 10 倍时账本条目数不得继续增长"
        );
        assert_eq!(
            measurements[2].fifo_entries, MAX_ARCHIVE_CONSUMED_ENTRIES,
            "输出量增加 10 倍时 FIFO 队列条目数不得继续增长"
        );
        assert_eq!(
            measurements[2].baked_entries,
            measurements[2].total_lines - MAX_LIVE_LINES - MAX_ARCHIVE_CONSUMED_ENTRIES,
            "超出有界映射的消费记录全部并入归档索引"
        );
    }

    fn archive_raw_lines(texts: &[String]) -> Vec<RawLine<'_>> {
        texts
            .iter()
            .enumerate()
            .map(|(index, text)| raw(1_000.0 + index as f64, "rx", text.as_str()))
            .collect()
    }

    fn setup_archive_consumed_over_cap(
    ) -> (State, Receiver<HostCommand>, PersistentRoundSummary, Vec<String>) {
        let now = now_epoch_ms();
        let selected = persistent_session(
            "ps_1", "proj-a", "serial:esp32", "ESP32-S3", "越界核销", false,
            "open", "online", "serial-log-1", "COM3", 1, 1, "run_1", false, 0, "",
        );
        let (mut s, rx) = state_with(vec![selected], "ps_1");
        let r = round("run_1", 1, now - 60_000.0, "open", "", 0, vec![]);
        respond_rounds(&mut s, &rx, 1, vec![r.clone()]);
        let texts: Vec<String> = (0..=MAX_LIVE_LINES)
            .map(|index| format!("arch-{index}\n"))
            .collect();
        let page = {
            let raw_lines = archive_raw_lines(&texts);
            timeline(
                &r,
                vec![event(1, now - 60_000.0, "opened", "agent", "")],
                &raw_lines,
                true,
                "",
                vec![],
                true,
                1,
            )
        };
        respond_timeline(&mut s, &rx, page);
        let initial_live: Vec<LogEntry> = texts[..MAX_LIVE_LINES]
            .iter()
            .enumerate()
            .map(|(index, text)| {
                live_entry(index as u64 + 1, text, "device", 1_000.0 + index as f64)
            })
            .collect();
        note_live_lines(&mut s, "serial-log-1", &initial_live);
        for k in 0..=MAX_LIVE_LINES {
            let (text, at) = if k == 0 {
                (
                    texts[MAX_LIVE_LINES].clone(),
                    1_000.0 + MAX_LIVE_LINES as f64,
                )
            } else {
                (format!("pad-{k}\n"), 2_000_000.0 + k as f64)
            };
            note_live_lines(
                &mut s,
                "serial-log-1",
                &[live_entry(3_000_000 + k as u64, &text, "device", at)],
            );
        }
        while rx.try_recv().is_ok() {}
        (s, rx, r, texts)
    }

    fn evict_reclaimed_identity_without_new_archive(
        s: &mut State,
        rx: &Receiver<HostCommand>,
        texts: &[String],
    ) -> LineIdentity {
        let mut window_lines = Vec::with_capacity(MAX_LIVE_LINES);
        window_lines.push(live_entry(1, &texts[0], "device", 1_000.0));
        for index in 1..MAX_LIVE_LINES {
            let text = format!("window-{index}\n");
            window_lines.push(live_entry(
                index as u64 + 1,
                &text,
                "device",
                4_000_000.0 + index as f64,
            ));
        }
        on_log_reset(s, "serial-log-1", &window_lines);
        note_live_lines(
            s,
            "serial-log-1",
            &[live_entry(9_999_999, "trigger\n", "device", 5_000_000.0)],
        );
        while rx.try_recv().is_ok() {}
        line_identity(Some(1_000.0), "rx", "rx", "", &texts[0])
    }

    #[test]
    fn reclaimed_archive_consumption_survives_duplicate_eviction_reread_and_render() {
        let (mut s, rx, r, texts) = setup_archive_consumed_over_cap();
        let identity0 = line_identity(Some(1_000.0), "rx", "rx", "", &texts[0]);
        let identity_last = line_identity(
            Some(1_000.0 + MAX_LIVE_LINES as f64),
            "rx",
            "rx",
            "",
            &texts[MAX_LIVE_LINES],
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let round = &view.timelines["run_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 0, "越界前 5001 条同归档淘汰均已核销");
            assert_eq!(round.archive_consumed.len(), MAX_ARCHIVE_CONSUMED_ENTRIES);
            assert!(
                round.archive_consumed.get(&identity0).is_none(),
                "最旧消费条目已从近期映射回收"
            );
            let entry0 = round.archive_pool.get(&identity0).expect("identity0 in pool");
            assert_eq!(
                (entry0.loaded, entry0.consumed),
                (1, 1),
                "回收的消费次数必须并入归档索引，不得恢复额度"
            );
            assert_eq!(round.archive_consumed.get(&identity_last), Some(&1));
        }

        // 已并入索引的消费不得遮掉仍在实时窗口的同身份行。
        on_log_reset(
            &mut s,
            "serial-log-1",
            &[live_entry(1, &texts[0], "device", 1_000.0)],
        );
        {
            let session = s
                .host_sessions
                .iter()
                .find(|item| item.active)
                .expect("selected session")
                .clone();
            let theme = crate::tokens::dark();
            let rows = rows_for_session(&s, &session, now_epoch_ms(), &theme);
            let arch0_rows = rows
                .iter()
                .filter(|row| matches!(&row.kind, RowKind::Raw { text, .. } if text == "arch-0"))
                .count();
            assert_eq!(
                arch0_rows, 2,
                "归档行 + 仍在实时窗口的同身份行都必须显示"
            );
        }

        // 回收后再次淘汰首个同身份记录且不追加归档：必须保留明确缺口。
        let identity0 = evict_reclaimed_identity_without_new_archive(&mut s, &rx, &texts);
        {
            let view = &s.persistent.sessions["ps_1"];
            let round = &view.timelines["run_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(
                live.dropped, 1,
                "已消费的归档出现不得在回收后再次抵扣"
            );
            assert_eq!(live.missing.get(&identity0), Some(&1));
            assert_eq!(live.missing_tracked, 1);
            assert!(round.archive_consumed.get(&identity0).is_none());
            let entry0 = round.archive_pool.get(&identity0).expect("identity0 in pool");
            assert_eq!((entry0.loaded, entry0.consumed), (1, 1));
        }

        // 同页重读仍不得让已并入索引的消费重新获得额度。
        retry_round_timeline(&mut s, "ps_1", "run_1");
        let (request_id, dev_session_id, round_id, event_offset, offset_bytes, _) =
            expect_timeline_command(&rx);
        assert_eq!((event_offset, offset_bytes), (0, 0));
        let page = {
            let raw_lines = archive_raw_lines(&texts);
            timeline(&r, Vec::new(), &raw_lines, true, "", Vec::new(), true, 1)
        };
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id,
                dev_session_id,
                round_id,
                event_offset,
                offset_bytes,
                outcome: Ok(page),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let round = &view.timelines["run_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(
                live.dropped, 1,
                "同页重读后已并入索引的消费不得重新获得额度"
            );
            assert_eq!(live.missing.get(&identity0), Some(&1));
            assert_eq!(round.archive_consumed.len(), MAX_ARCHIVE_CONSUMED_ENTRIES);
            let entry0 = round.archive_pool.get(&identity0).expect("identity0 in pool");
            assert_eq!((entry0.loaded, entry0.consumed), (1, 1));
            assert_eq!(round.archive_pool.len(), MAX_LIVE_LINES + 1);
        }
    }

    #[test]
    fn archive_reread_reconsumes_only_genuinely_new_same_identity_record() {
        let (mut s, rx, r, texts) = setup_archive_consumed_over_cap();
        let identity0 = evict_reclaimed_identity_without_new_archive(&mut s, &rx, &texts);
        {
            let live = &s.persistent.sessions["ps_1"].live_rounds["run_1"];
            assert_eq!(live.dropped, 1);
        }

        // 归档真正新增一条同身份记录后才可再核销一次。
        retry_round_timeline(&mut s, "ps_1", "run_1");
        let (request_id, dev_session_id, round_id, event_offset, offset_bytes, _) =
            expect_timeline_command(&rx);
        let page = {
            let mut raw_lines = archive_raw_lines(&texts);
            raw_lines.push(raw(1_000.0, "rx", texts[0].as_str()));
            timeline(&r, Vec::new(), &raw_lines, true, "", Vec::new(), true, 1)
        };
        apply_host_event(
            &mut s,
            HostEvent::PersistentTimeline {
                request_id,
                dev_session_id,
                round_id,
                event_offset,
                offset_bytes,
                outcome: Ok(page),
            },
        );
        {
            let view = &s.persistent.sessions["ps_1"];
            let round = &view.timelines["run_1"];
            let live = &view.live_rounds["run_1"];
            assert_eq!(live.dropped, 0, "新增同身份归档记录可核销缺口");
            assert!(live.missing.is_empty());
            assert_eq!(round.archive_consumed.len(), MAX_ARCHIVE_CONSUMED_ENTRIES);
            assert_eq!(round.archive_consumed.get(&identity0), Some(&1));
            let entry0 = round.archive_pool.get(&identity0).expect("identity0 in pool");
            assert_eq!(
                (entry0.loaded, entry0.consumed),
                (2, 1),
                "新增记录计入 loaded，旧消费仍留在索引内"
            );
            let identity1 = line_identity(Some(1_001.0), "rx", "rx", "", &texts[1]);
            let entry1 = round.archive_pool.get(&identity1).expect("identity1 in pool");
            assert_eq!((entry1.loaded, entry1.consumed), (1, 1));
        }

        // 第二次淘汰同身份记录不再有新增归档可核销。
        let identity0 = evict_reclaimed_identity_without_new_archive(&mut s, &rx, &texts);
        {
            let live = &s.persistent.sessions["ps_1"].live_rounds["run_1"];
            assert_eq!(live.dropped, 1, "真正新增的一条归档只能再核销一次");
            assert_eq!(live.missing.get(&identity0), Some(&1));
        }
    }

}
