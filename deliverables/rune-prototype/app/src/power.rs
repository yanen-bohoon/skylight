//! 低功耗分析仪原生 Rune 视图（方案 2）。
//!
//! - 纯 UI 与离屏可测状态机：不访问真实串口/设备/探针，不改后端协议与生产值。
//! - 通过 [`PowerDataSource`] 抽象数据源（当前为 Mock-only 隔离边界，后端 item 321 契约接入后
//!   实现此 trait 并经 [`PowerPanel::refresh_from_source`] 注入更新即可）。
//! - 只读供电锁仅保护主动改压/启动/切采样率等写入动作；停止输出（`0x5F`）为 fail-safe
//!   动作，**始终豁免只读锁，无需解锁，无第二重审批**；只读观测亦始终可用。
//! - 底部常驻纯操作留痕流仅记录事实事件（Agent/人工启停、改压、切采样率、ACK、断连/重连、
//!   缺口/脏包计数、上锁/解锁/拦截与人工标点），禁止任何波形识别或告警算法文案。

use std::cell::Cell;
use std::collections::VecDeque;
use std::sync::Arc;

use rune::{
    Align, Color, Cursor, El, LineCap, Shape, StrokeStyle, TextEdit, WheelEvent, canvas_with, col,
    el, row, text, text_input,
};

use crate::State;
use crate::tokens;

pub const RATE_OPTIONS_HZ: [u32; 3] = [100, 1000, 10000];
pub const DEFAULT_RATE_HZ: u32 = 100;
pub const MIN_VOLTAGE_V: f32 = 0.0;
pub const MAX_VOLTAGE_V: f32 = 20.0;
pub const MIN_VIEW_SPAN_S: f64 = 0.05;
pub const MAX_VIEW_SPAN_S: f64 = 86_400.0;
pub const MAX_GRID_TICKS: usize = 200;
pub const MAX_SAMPLES: usize = 65_536;
pub const MAX_AUDIT_EVENTS: usize = 4_096;
pub const MAX_VISIBLE_MARKERS: usize = 16;
pub const AUDIT_VISIBLE_LINES_NORMAL: usize = 3;
pub const AUDIT_VISIBLE_LINES_COMPACT: usize = 3;

const PLOT_AXIS_L_W: f32 = 52.0;
const PLOT_AXIS_R_W: f32 = 48.0;
const PLOT_PAD_T: f32 = 6.0;
const PLOT_PAD_B: f32 = 6.0;
const PLOT_X_AXIS_H: f32 = 14.0;
/// 波形区最小高度：plot_row(48) + x 轴(14) = 62，保证最小纵分栏 + 观测抽屉下仍不溢出。
const STAGE_MIN_H: f32 = 62.0;
/// 纵分栏受限高度下的单行观测抽屉高度（完整摘要 + 固件版本）。
const OBSERVE_COMPACT_H: f32 = 22.0;
/// 解锁确认文案：窄分栏允许两行换行，保证不截断。
const UNLOCK_CONFIRM_TEXT: &str =
    "确认解锁只读锁？解锁后可改压、启停输出、切采样率；0x5F 停止始终可用。";
const DEFAULT_VOLT_LO: f32 = 9.42;
const DEFAULT_VOLT_HI: f32 = 9.72;

/// 链路状态（对齐 item 321 `linkState` 契约）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LinkState {
    Ready,
    Unknown,
    Disconnected,
    Closed,
}

impl LinkState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Ready => "已连接",
            Self::Unknown => "状态未知",
            Self::Disconnected => "已断连",
            Self::Closed => "已关闭",
        }
    }

    pub fn is_writable(self) -> bool {
        matches!(self, Self::Ready)
    }
}

/// 供电输出状态（对齐 item 321 `outputState` 契约）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OutputState {
    Unknown,
    Off,
    On,
}

impl OutputState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Unknown => "输出未知",
            Self::Off => "输出已停",
            Self::On => "供电中",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditActor {
    Agent,
    Human,
    Device,
}

impl AuditActor {
    pub fn label(self) -> &'static str {
        match self {
            Self::Agent => "Agent",
            Self::Human => "人工",
            Self::Device => "设备",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuditKind {
    Start,
    Stop,
    Pause,
    Resume,
    SetVoltage,
    SetRate,
    Ack,
    Disconnect,
    Reconnect,
    Refresh,
    Marker,
    Lock,
    Unlock,
    Rejected,
    Gap,
    DirtyPacket,
}

impl AuditKind {
    pub fn tag(self) -> &'static str {
        match self {
            Self::Start => "启动",
            Self::Stop => "停止",
            Self::Pause => "暂停",
            Self::Resume => "恢复",
            Self::SetVoltage => "改压",
            Self::SetRate => "速率",
            Self::Ack => "ACK",
            Self::Disconnect => "断连",
            Self::Reconnect => "重连",
            Self::Refresh => "查询",
            Self::Marker => "标点",
            Self::Lock => "上锁",
            Self::Unlock => "解锁",
            Self::Rejected => "拦截",
            Self::Gap => "缺口",
            Self::DirtyPacket => "脏包",
        }
    }
}

/// 单个时间桶/采样点的电流与电压数据（字段口径对齐 COM15 实测报告与 item 321 毫秒时间轴）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct PowerSample {
    pub t_s: f64,
    pub avg_ma: f32,
    pub min_ma: f32,
    pub max_ma: f32,
    pub voltage_v: f32,
    pub baseline_ma: Option<f32>,
}

/// 纯事实操作留痕记录。
#[derive(Clone, Debug, PartialEq)]
pub struct PowerAuditEvent {
    pub seq: u64,
    pub timestamp: String,
    pub t_s: Option<f64>,
    pub actor: AuditActor,
    pub kind: AuditKind,
    pub message: String,
}

/// 分析仪基础元数据（对应 `0x10`/`0x11` 版本查询与串口参数）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PowerMeta {
    pub title: String,
    pub device_name: String,
    pub firmware_version: String,
    pub port_label: String,
    pub serial_params: String,
}

/// 可替换的数据源接口（当前 Mock-only；后端 item 321 接入后可实现增量刷新与 lease/revision 对齐）。
pub trait PowerDataSource {
    fn is_mock(&self) -> bool {
        true
    }
    fn revision(&self) -> u64 {
        0
    }
    fn lease_id(&self) -> Option<&str> {
        None
    }
    fn meta(&self) -> &PowerMeta;
    fn link_state(&self) -> LinkState;
    fn output_state(&self) -> OutputState;
    fn write_blocked(&self) -> bool;
    fn paused(&self) -> bool {
        false
    }
    fn samples(&self) -> &[PowerSample];
    fn audit_events(&self) -> &[PowerAuditEvent];
    fn gap_count(&self) -> u64;
    fn dirty_packet_count(&self) -> u64;
    fn sample_rate_hz(&self) -> u32;
    fn target_voltage_v(&self) -> f32;
}

/// 读数快照（区分最新样本与悬停游标，避免把选区中点误标为“实时读数”）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Readout {
    pub label: &'static str,
    pub current_ma: f32,
    pub voltage_v: f32,
    pub power_mw: f32,
    pub valid: bool,
}

/// 选区统计结果（min / max / avg / 时长 / 样本数）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SelectionStats {
    pub start_s: f64,
    pub end_s: f64,
    pub duration_s: f64,
    pub sample_count: usize,
    pub min_ma: f32,
    pub max_ma: f32,
    pub avg_ma: f32,
    pub avg_voltage_v: f32,
    pub avg_power_mw: f32,
}

/// 确定性假数据源：基于 COM15 9.6V / ~15.29mA 实测范围生成，无物理设备访问。
pub struct MockPowerSource {
    meta: PowerMeta,
    revision: u64,
    link_state: LinkState,
    output_state: OutputState,
    write_blocked: bool,
    paused: bool,
    samples: Vec<PowerSample>,
    audit_events: Vec<PowerAuditEvent>,
    gap_count: u64,
    dirty_packet_count: u64,
    sample_rate_hz: u32,
    target_voltage_v: f32,
}

fn pseudo_rand(seed: usize) -> f32 {
    let x = ((seed as f64) * 12.9898 + 78.233).sin() * 43_758.5453;
    (x - x.floor()) as f32
}

impl Default for MockPowerSource {
    fn default() -> Self {
        let total_s = 10.0_f64;
        let count = 1000_usize;
        let dt = total_s / count as f64;
        let mut samples = Vec::with_capacity(count);
        for i in 0..count {
            let t = i as f64 * dt;
            let r1 = pseudo_rand(i + 1) - 0.5;
            let r2 = pseudo_rand(i + 777);
            let mut base = 0.0184_f32 + r1 * 0.002;
            let mut v = 9.602_f32 + r1 * 0.005;
            if (0.35..0.95).contains(&t) {
                base = 11.2 + (((t - 0.35) * 26.0).sin() as f32) * 1.6 + r1;
                v = 9.593;
            }
            if (2.65..2.95).contains(&t) {
                base = 8.9 + r1 * 0.8;
                v = 9.596;
            }
            if (3.30..3.62).contains(&t) {
                let env = (((t - 3.30) / 0.32) * std::f64::consts::PI).sin() as f32;
                base = 22.0 + env * 12.0 + r1 * 1.0;
                v = 9.556 + (1.0 - env) * 0.028;
            }
            if (3.62..6.65).contains(&t) {
                base = 15.25 + ((t * 10.0).sin() as f32) * 0.4 + r1 * 0.6;
                v = 9.597;
            }
            if (7.80..8.05).contains(&t) {
                base = 19.3 + r1 * 1.2;
                v = 9.585;
            }
            let avg_ma = base.max(0.005);
            let spread = if base > 1.0 {
                base * (0.06 + r2 * 0.08)
            } else {
                0.004 + r2 * 0.004
            };
            let min_ma = (avg_ma - spread * 0.5).max(0.004);
            let mut max_ma = avg_ma + spread * 0.8;
            // 奇数索引 345 放真实全局最高峰，确保像素列/桶聚合降采样不会丢弃极值。
            if i == 345 {
                max_ma = 46.50;
            }
            // 独立参考基线（比实测低 ~15% 并在 3.95–6.65s 保持低电平对照）。
            let baseline = if (3.95..6.65).contains(&t) {
                (0.020 + r1 * 0.002).max(0.005)
            } else {
                (avg_ma * 0.85).max(0.005)
            };
            samples.push(PowerSample {
                t_s: t,
                avg_ma,
                min_ma,
                max_ma,
                voltage_v: v,
                baseline_ma: Some(baseline),
            });
        }
        let audit_events = vec![
            PowerAuditEvent {
                seq: 1,
                timestamp: "16:48:00".into(),
                t_s: Some(0.38),
                actor: AuditActor::Agent,
                kind: AuditKind::Start,
                message: "下发 0x73 一键启动 · 9.60 V · 100 Hz".into(),
            },
            PowerAuditEvent {
                seq: 2,
                timestamp: "16:48:00".into(),
                t_s: Some(0.45),
                actor: AuditActor::Device,
                kind: AuditKind::Ack,
                message: "收到 0x73 ACK · status=0x00".into(),
            },
            PowerAuditEvent {
                seq: 3,
                timestamp: "16:48:01".into(),
                t_s: Some(0.95),
                actor: AuditActor::Device,
                kind: AuditKind::Ack,
                message: "收到 0xF7 ACK · 电压上传已开启".into(),
            },
            PowerAuditEvent {
                seq: 4,
                timestamp: "16:48:04".into(),
                t_s: Some(3.45),
                actor: AuditActor::Device,
                kind: AuditKind::DirtyPacket,
                message: "0x63 脏包计数累计 64（9B 非协议帧 62 + 末字节非零 2）".into(),
            },
            PowerAuditEvent {
                seq: 5,
                timestamp: "16:48:07".into(),
                t_s: Some(6.65),
                actor: AuditActor::Human,
                kind: AuditKind::Marker,
                message: "人工标点 · 记录时间点 6.65s".into(),
            },
        ];
        Self {
            meta: PowerMeta {
                title: "9.6V 功耗观测".into(),
                device_name: "PA-EMK850+".into(),
                firmware_version: "PA-EMK850+-KL-24090301-29004800".into(),
                port_label: "COM15".into(),
                serial_params: "115200 8N1 · DTR".into(),
            },
            revision: 1,
            link_state: LinkState::Ready,
            output_state: OutputState::On,
            write_blocked: false,
            paused: false,
            samples,
            audit_events,
            gap_count: 0,
            dirty_packet_count: 64,
            sample_rate_hz: DEFAULT_RATE_HZ,
            target_voltage_v: 9.6,
        }
    }
}

impl PowerDataSource for MockPowerSource {
    fn revision(&self) -> u64 {
        self.revision
    }
    fn meta(&self) -> &PowerMeta {
        &self.meta
    }
    fn link_state(&self) -> LinkState {
        self.link_state
    }
    fn output_state(&self) -> OutputState {
        self.output_state
    }
    fn write_blocked(&self) -> bool {
        self.write_blocked
    }
    fn paused(&self) -> bool {
        self.paused
    }
    fn samples(&self) -> &[PowerSample] {
        &self.samples
    }
    fn audit_events(&self) -> &[PowerAuditEvent] {
        &self.audit_events
    }
    fn gap_count(&self) -> u64 {
        self.gap_count
    }
    fn dirty_packet_count(&self) -> u64 {
        self.dirty_packet_count
    }
    fn sample_rate_hz(&self) -> u32 {
        self.sample_rate_hz
    }
    fn target_voltage_v(&self) -> f32 {
        self.target_voltage_v
    }
}

/// 波形渲染所需的不可变快照（供 `canvas_with` 闭包按实际 `[w, h]` 绘制）。
#[derive(Clone)]
struct WaveformSnapshot {
    samples: Arc<[PowerSample]>,
    monotonic: bool,
    audit_markers: Vec<(Option<f64>, bool)>,
    log_scale: bool,
    show_voltage: bool,
    show_baseline: bool,
    view_start_s: f64,
    view_end_s: f64,
    sel_start_s: f64,
    sel_end_s: f64,
    hover_t_s: Option<f64>,
    linked_serial_marker_t: Option<f64>,
    volt_lo: f32,
    volt_hi: f32,
}

#[derive(Clone, Copy)]
struct StatsCache {
    key: (u64, u64, u64),
    stats: SelectionStats,
}

/// 低功耗分析仪面板状态（有界环缓冲 + 缓存统计 + 真实几何渲染）。
pub struct PowerPanel {
    pub is_mock: bool,
    pub source_revision: u64,
    pub lease_id: Option<String>,
    pub bound_session_id: Option<String>,
    pub meta: PowerMeta,
    pub link_state: LinkState,
    pub output_state: OutputState,
    pub write_blocked: bool,
    pub paused: bool,
    pub samples: VecDeque<PowerSample>,
    pub samples_monotonic: bool,
    pub data_rev: u64,
    pub filtered_invalid_samples: u64,
    pub audit_events: VecDeque<PowerAuditEvent>,
    pub next_audit_seq: u64,
    pub last_audit_sec: u64,
    pub gap_count: u64,
    pub dirty_packet_count: u64,
    pub sample_rate_hz: u32,
    pub target_voltage_v: f32,
    pub voltage_input: TextEdit,
    // 视图控制
    pub log_scale: bool,
    pub show_voltage: bool,
    pub show_baseline: bool,
    pub observe_open: bool,
    // 视口与选区
    pub view_start_s: f64,
    pub view_end_s: f64,
    pub sel_start_s: f64,
    pub sel_end_s: f64,
    pub hover_t_s: Option<f64>,
    pub drag_anchor_s: Option<f64>,
    pub active_audit_idx: Option<usize>,
    // 默认只读供电锁（仅保护改压/启动/切速率；停止输出 0x5F 始终豁免）
    pub locked: bool,
    pub unlock_confirm_open: bool,
    pub status_notice: Option<String>,
    // 与分栏串口会话联动
    pub linked_serial_session_id: Option<String>,
    pub linked_serial_marker_t: Option<f64>,
    stats_cache: Cell<Option<StatsCache>>,
    samples_arc: std::cell::RefCell<Option<(u64, Arc<[PowerSample]>)>>,
}

impl Default for PowerPanel {
    fn default() -> Self {
        Self::from_source(&MockPowerSource::default())
    }
}

fn sanitize_sample(raw: &PowerSample) -> Option<PowerSample> {
    if !raw.t_s.is_finite() || raw.t_s.abs() > MAX_VIEW_SPAN_S * 100.0 {
        return None;
    }
    if !raw.avg_ma.is_finite() || !raw.min_ma.is_finite() || !raw.max_ma.is_finite() {
        return None;
    }
    let voltage_v = if raw.voltage_v.is_finite() {
        raw.voltage_v
    } else {
        0.0
    };
    let baseline_ma = raw.baseline_ma.filter(|b| b.is_finite());
    Some(PowerSample {
        t_s: raw.t_s,
        avg_ma: raw.avg_ma,
        min_ma: raw.min_ma.min(raw.max_ma),
        max_ma: raw.max_ma.max(raw.min_ma),
        voltage_v,
        baseline_ma,
    })
}

fn check_monotonic(samples: &VecDeque<PowerSample>) -> bool {
    let mut prev = f64::NEG_INFINITY;
    for s in samples {
        if !s.t_s.is_finite() || s.t_s < prev {
            return false;
        }
        prev = s.t_s;
    }
    true
}

fn parse_hhmmss_secs(ts: &str) -> Option<u64> {
    let mut parts = ts.split(':');
    let h = parts.next()?.parse::<u64>().ok()?;
    let m = parts.next()?.parse::<u64>().ok()?;
    let s = parts.next()?.parse::<u64>().ok()?;
    if m < 60 && s < 60 {
        h.checked_mul(3600)?
            .checked_add(m.checked_mul(60)?)?
            .checked_add(s)
    } else {
        None
    }
}

fn format_hhmmss(total_secs: u64) -> String {
    let s = total_secs % 86_400;
    format!("{:02}:{:02}:{:02}", s / 3600, (s / 60) % 60, s % 60)
}

impl PowerPanel {
    pub fn from_source(source: &dyn PowerDataSource) -> Self {
        let mut panel = Self {
            is_mock: source.is_mock(),
            source_revision: source.revision(),
            lease_id: source.lease_id().map(str::to_string),
            bound_session_id: None,
            meta: source.meta().clone(),
            link_state: source.link_state(),
            output_state: source.output_state(),
            write_blocked: source.write_blocked(),
            paused: source.paused(),
            samples: VecDeque::new(),
            samples_monotonic: true,
            data_rev: 1,
            filtered_invalid_samples: 0,
            audit_events: VecDeque::new(),
            next_audit_seq: 1,
            last_audit_sec: 16 * 3600 + 48 * 60,
            gap_count: source.gap_count(),
            dirty_packet_count: source.dirty_packet_count(),
            sample_rate_hz: source.sample_rate_hz().clamp(1, 10_000),
            target_voltage_v: source.target_voltage_v(),
            voltage_input: TextEdit::new(format!("{:.1}", source.target_voltage_v())),
            log_scale: true,
            show_voltage: true,
            show_baseline: false,
            observe_open: false,
            view_start_s: 0.0,
            view_end_s: 10.0,
            sel_start_s: 3.10,
            sel_end_s: 6.80,
            hover_t_s: None,
            drag_anchor_s: None,
            active_audit_idx: None,
            locked: true,
            unlock_confirm_open: false,
            status_notice: None,
            linked_serial_session_id: None,
            linked_serial_marker_t: None,
            stats_cache: Cell::new(None),
            samples_arc: std::cell::RefCell::new(None),
        };
        panel.load_source_data(source, true);
        panel
    }

    /// 用新数据源刷新面板（供后端契约接入后热替换，无需重建整个 UI）。
    pub fn refresh_from_source(&mut self, source: &dyn PowerDataSource) {
        self.is_mock = source.is_mock();
        self.source_revision = source.revision();
        self.lease_id = source.lease_id().map(str::to_string);
        self.meta = source.meta().clone();
        let next_link = source.link_state();
        self.link_state = next_link;
        self.output_state = source.output_state();
        self.write_blocked = source.write_blocked() || !next_link.is_writable();
        self.paused = source.paused();
        self.gap_count = source.gap_count();
        self.dirty_packet_count = source.dirty_packet_count();
        self.sample_rate_hz = source.sample_rate_hz().clamp(1, 10_000);
        self.target_voltage_v = source.target_voltage_v();
        self.voltage_input = TextEdit::new(format!("{:.1}", self.target_voltage_v));
        if matches!(next_link, LinkState::Disconnected | LinkState::Closed) {
            self.locked = true;
            self.unlock_confirm_open = false;
            self.drag_anchor_s = None;
            self.hover_t_s = None;
            self.paused = false;
        }
        self.load_source_data(source, false);
    }

    fn load_source_data(&mut self, source: &dyn PowerDataSource, reset_selection: bool) {
        self.samples.clear();
        self.filtered_invalid_samples = 0;
        let raw_samples = source.samples();
        let skip = raw_samples.len().saturating_sub(MAX_SAMPLES);
        for raw in &raw_samples[skip..] {
            if let Some(clean) = sanitize_sample(raw) {
                self.samples.push_back(clean);
            } else {
                self.filtered_invalid_samples = self.filtered_invalid_samples.saturating_add(1);
            }
        }
        self.samples_monotonic = check_monotonic(&self.samples);
        self.audit_events.clear();
        let raw_events = source.audit_events();
        let ev_skip = raw_events.len().saturating_sub(MAX_AUDIT_EVENTS);
        let mut max_seq = 0_u64;
        let mut max_sec = self.last_audit_sec;
        for ev in &raw_events[ev_skip..] {
            max_seq = max_seq.max(ev.seq);
            if let Some(secs) = parse_hhmmss_secs(&ev.timestamp) {
                max_sec = max_sec.max(secs);
            }
            self.audit_events.push_back(ev.clone());
        }
        self.next_audit_seq = max_seq.saturating_add(1);
        self.last_audit_sec = max_sec;
        self.bump_data_rev();

        let (lo, hi) = self.data_time_bounds();
        if reset_selection {
            self.view_start_s = lo;
            self.view_end_s = hi.max(lo + MIN_VIEW_SPAN_S);
            let span = self.view_end_s - self.view_start_s;
            self.sel_start_s = self.view_start_s + span * 0.31;
            self.sel_end_s = self.view_start_s + span * 0.68;
        } else {
            self.view_start_s = self.view_start_s.clamp(lo, hi);
            self.view_end_s = self.view_end_s.clamp(lo, hi).max(self.view_start_s + MIN_VIEW_SPAN_S);
        }
    }

    fn bump_data_rev(&mut self) {
        self.data_rev = self.data_rev.wrapping_add(1);
        self.stats_cache.set(None);
        *self.samples_arc.borrow_mut() = None;
    }

    /// 有限时间戳最小/最大值（忽略 NaN/Inf）。
    pub fn data_time_bounds(&self) -> (f64, f64) {
        let mut lo = f64::INFINITY;
        let mut hi = f64::NEG_INFINITY;
        for s in &self.samples {
            if s.t_s.is_finite() {
                if s.t_s < lo {
                    lo = s.t_s;
                }
                if s.t_s > hi {
                    hi = s.t_s;
                }
            }
        }
        if !lo.is_finite() || !hi.is_finite() {
            return (0.0, MIN_VIEW_SPAN_S);
        }
        let span = (hi - lo).clamp(0.0, MAX_VIEW_SPAN_S);
        (lo, lo + span)
    }

    #[allow(dead_code)]
    pub fn total_duration_s(&self) -> f64 {
        let (lo, hi) = self.data_time_bounds();
        (hi - lo).max(0.0)
    }

    fn append_audit(
        &mut self,
        actor: AuditActor,
        kind: AuditKind,
        t_s: Option<f64>,
        message: impl Into<String>,
    ) {
        let seq = self.next_audit_seq;
        self.next_audit_seq = self.next_audit_seq.saturating_add(1);
        // 严格单调递增时间戳，避免倒退。
        self.last_audit_sec = self.last_audit_sec.saturating_add(1);
        let timestamp = format_hhmmss(self.last_audit_sec);
        let clean_t = t_s.filter(|v| v.is_finite());
        if self.audit_events.len() >= MAX_AUDIT_EVENTS {
            self.audit_events.pop_front();
        }
        self.audit_events.push_back(PowerAuditEvent {
            seq,
            timestamp,
            t_s: clean_t,
            actor,
            kind,
            message: message.into(),
        });
        self.active_audit_idx = Some(self.audit_events.len().saturating_sub(1));
    }

    /// 读数快照：有悬停时显示游标读数，否则显示最新有效样本（不再使用选区中点）。
    pub fn latest_readout(&self) -> Readout {
        if matches!(self.link_state, LinkState::Disconnected | LinkState::Closed) {
            return Readout {
                label: "最新",
                current_ma: 0.0,
                voltage_v: 0.0,
                power_mw: 0.0,
                valid: false,
            };
        }
        let (label, sample) = if let Some(ht) = self.hover_t_s {
            ("游标", self.sample_at(ht))
        } else {
            ("最新", self.samples.back())
        };
        match sample {
            Some(s) if s.avg_ma.is_finite() && s.voltage_v.is_finite() => {
                let v = s.voltage_v.max(0.0);
                Readout {
                    label,
                    current_ma: s.avg_ma,
                    voltage_v: v,
                    power_mw: s.avg_ma * v,
                    valid: true,
                }
            }
            _ => Readout {
                label,
                current_ma: 0.0,
                voltage_v: 0.0,
                power_mw: 0.0,
                valid: false,
            },
        }
    }

    /// 按真实 `t_s` 二分查找最近样本（非单调或空时安全降级）。
    pub fn sample_at(&self, t_s: f64) -> Option<&PowerSample> {
        if self.samples.is_empty() || !t_s.is_finite() {
            return None;
        }
        if !self.samples_monotonic {
            return self
                .samples
                .iter()
                .filter(|s| s.t_s.is_finite())
                .min_by(|a, b| {
                    (a.t_s - t_s)
                        .abs()
                        .total_cmp(&(b.t_s - t_s).abs())
                });
        }
        let idx = self.samples.partition_point(|s| s.t_s < t_s);
        if idx == 0 {
            return self.samples.front();
        }
        if idx >= self.samples.len() {
            return self.samples.back();
        }
        let left = &self.samples[idx - 1];
        let right = &self.samples[idx];
        if (left.t_s - t_s).abs() <= (right.t_s - t_s).abs() {
            Some(left)
        } else {
            Some(right)
        }
    }

    /// 按真实 `t_s` 区间统计（带缓存，O(1) 命中）。
    pub fn selection_stats(&self) -> SelectionStats {
        let s0 = self.sel_start_s.min(self.sel_end_s);
        let s1 = self.sel_start_s.max(self.sel_end_s);
        let cache_key = (self.data_rev, s0.to_bits(), s1.to_bits());
        if let Some(cached) = self.stats_cache.get() {
            if cached.key == cache_key {
                return cached.stats;
            }
        }
        let mut sum_i = 0.0_f64;
        let mut sum_v = 0.0_f64;
        let mut sum_p = 0.0_f64;
        let mut min_ma = f32::INFINITY;
        let mut max_ma = f32::NEG_INFINITY;
        let mut count = 0_usize;

        if !self.samples.is_empty() && s0.is_finite() && s1.is_finite() {
            if self.samples_monotonic {
                let start = self.samples.partition_point(|s| s.t_s < s0);
                let end = self.samples.partition_point(|s| s.t_s <= s1);
                for sample in self.samples.range(start..end) {
                    if !sample.avg_ma.is_finite()
                        || !sample.min_ma.is_finite()
                        || !sample.max_ma.is_finite()
                    {
                        continue;
                    }
                    let v = if sample.voltage_v.is_finite() {
                        sample.voltage_v
                    } else {
                        0.0
                    };
                    sum_i += sample.avg_ma as f64;
                    sum_v += v as f64;
                    sum_p += (sample.avg_ma * v) as f64;
                    if sample.min_ma < min_ma {
                        min_ma = sample.min_ma;
                    }
                    if sample.max_ma > max_ma {
                        max_ma = sample.max_ma;
                    }
                    count += 1;
                }
            } else {
                for sample in &self.samples {
                    if !sample.t_s.is_finite() || sample.t_s < s0 || sample.t_s > s1 {
                        continue;
                    }
                    if !sample.avg_ma.is_finite()
                        || !sample.min_ma.is_finite()
                        || !sample.max_ma.is_finite()
                    {
                        continue;
                    }
                    let v = if sample.voltage_v.is_finite() {
                        sample.voltage_v
                    } else {
                        0.0
                    };
                    sum_i += sample.avg_ma as f64;
                    sum_v += v as f64;
                    sum_p += (sample.avg_ma * v) as f64;
                    if sample.min_ma < min_ma {
                        min_ma = sample.min_ma;
                    }
                    if sample.max_ma > max_ma {
                        max_ma = sample.max_ma;
                    }
                    count += 1;
                }
            }
        }

        let stats = if count == 0 {
            SelectionStats {
                start_s: s0,
                end_s: s1,
                duration_s: (s1 - s0).max(0.0),
                sample_count: 0,
                min_ma: 0.0,
                max_ma: 0.0,
                avg_ma: 0.0,
                avg_voltage_v: 0.0,
                avg_power_mw: 0.0,
            }
        } else {
            SelectionStats {
                start_s: s0,
                end_s: s1,
                duration_s: (s1 - s0).max(0.0),
                sample_count: count,
                min_ma: if min_ma.is_finite() { min_ma } else { 0.0 },
                max_ma: if max_ma.is_finite() { max_ma } else { 0.0 },
                avg_ma: (sum_i / count as f64) as f32,
                avg_voltage_v: (sum_v / count as f64) as f32,
                avg_power_mw: (sum_p / count as f64) as f32,
            }
        };
        self.stats_cache.set(Some(StatsCache {
            key: cache_key,
            stats,
        }));
        stats
    }

    pub fn format_selection_summary(&self) -> String {
        let st = self.selection_stats();
        format!(
            "选区 {:.2}s-{:.2}s | 时长 {:.2}s | 样本 {} | min {} | max {} | avg {} | V {:.3}V | P {:.1}mW",
            st.start_s,
            st.end_s,
            st.duration_s,
            st.sample_count,
            format_current(st.min_ma),
            format_current(st.max_ma),
            format_current(st.avg_ma),
            st.avg_voltage_v,
            st.avg_power_mw
        )
    }

    // ── 只读视图控制 ──

    pub fn toggle_scale(&mut self) {
        self.log_scale = !self.log_scale;
    }

    pub fn toggle_voltage(&mut self) {
        self.show_voltage = !self.show_voltage;
    }

    pub fn toggle_baseline(&mut self) {
        self.show_baseline = !self.show_baseline;
    }

    pub fn toggle_observe(&mut self) {
        self.observe_open = !self.observe_open;
    }

    pub fn set_selection(&mut self, a: f64, b: f64) {
        if !a.is_finite() || !b.is_finite() {
            return;
        }
        let (lo, hi) = self.data_time_bounds();
        self.sel_start_s = a.clamp(lo, hi.max(lo));
        self.sel_end_s = b.clamp(lo, hi.max(lo));
        self.stats_cache.set(None);
    }

    pub fn zoom_at(&mut self, pivot_t: f64, factor: f64) {
        if !factor.is_finite() || factor <= 0.0 {
            return;
        }
        let (lo, hi) = self.data_time_bounds();
        let total = (hi - lo).clamp(MIN_VIEW_SPAN_S, MAX_VIEW_SPAN_S);
        let old_span = (self.view_end_s - self.view_start_s).clamp(MIN_VIEW_SPAN_S, total);
        let new_span = (old_span * factor).clamp(MIN_VIEW_SPAN_S, total);
        let pivot = if pivot_t.is_finite() {
            pivot_t.clamp(self.view_start_s, self.view_end_s)
        } else {
            (self.view_start_s + self.view_end_s) * 0.5
        };
        let ratio = ((pivot - self.view_start_s) / old_span).clamp(0.0, 1.0);
        let mut ns = pivot - ratio * new_span;
        let mut ne = ns + new_span;
        if ns < lo {
            ne += lo - ns;
            ns = lo;
        }
        if ne > lo + total {
            ns -= ne - (lo + total);
            ne = lo + total;
        }
        self.view_start_s = ns.clamp(lo, lo + total);
        self.view_end_s = ne
            .clamp(self.view_start_s + MIN_VIEW_SPAN_S.min(total), lo + total);
        self.hover_t_s = None;
    }

    pub fn reset_view(&mut self) {
        let (lo, hi) = self.data_time_bounds();
        self.view_start_s = lo;
        self.view_end_s = hi.max(lo + MIN_VIEW_SPAN_S);
        self.hover_t_s = None;
    }

    /// 采集流暂停/恢复（0x70/0x71）：与链路状态分离，断连或写阻塞时不可切换。
    pub fn toggle_pause(&mut self) -> Result<bool, &'static str> {
        if self.write_blocked || !self.link_state.is_writable() {
            self.status_notice = Some("链路不可用或写阻塞，无法切换暂停".into());
            return Err("链路不可用或写阻塞，无法切换暂停");
        }
        self.paused = !self.paused;
        if self.paused {
            self.append_audit(
                AuditActor::Human,
                AuditKind::Pause,
                self.hover_t_s,
                "人工暂停采集流（0x70）",
            );
        } else {
            self.append_audit(
                AuditActor::Human,
                AuditKind::Resume,
                self.hover_t_s,
                "人工恢复采集流（0x71）",
            );
        }
        Ok(self.paused)
    }

    pub fn add_manual_marker(&mut self, note: Option<&str>) {
        let st = self.selection_stats();
        let mid = (st.start_s + st.end_s) * 0.5;
        let msg = match note.map(str::trim).filter(|s| !s.is_empty()) {
            Some(text) => format!(
                "人工标点 [{:.2}s-{:.2}s] · {} · 均值 {}",
                st.start_s,
                st.end_s,
                text,
                format_current(st.avg_ma)
            ),
            None => format!(
                "人工标点 [{:.2}s-{:.2}s] · 均值 {} · 样本 {}",
                st.start_s,
                st.end_s,
                format_current(st.avg_ma),
                st.sample_count
            ),
        };
        self.append_audit(AuditActor::Human, AuditKind::Marker, Some(mid), msg);
        self.status_notice = Some("已写入人工标点".into());
    }

    pub fn focus_audit_event(&mut self, idx: usize) {
        let Some(event) = self.audit_events.get(idx) else {
            return;
        };
        self.active_audit_idx = Some(idx);
        if let Some(t) = event.t_s {
            self.center_view_on(t);
            self.linked_serial_marker_t = Some(t);
        }
    }

    fn center_view_on(&mut self, t_s: f64) {
        if !t_s.is_finite() {
            return;
        }
        let (lo, hi) = self.data_time_bounds();
        let total = (hi - lo).max(MIN_VIEW_SPAN_S);
        let target = t_s.clamp(lo, lo + total);
        let span = (self.view_end_s - self.view_start_s).clamp(MIN_VIEW_SPAN_S, total);
        if target < self.view_start_s + span * 0.08 || target > self.view_end_s - span * 0.08 {
            let mut ns = target - span * 0.5;
            let mut ne = target + span * 0.5;
            if ns < lo {
                ne += lo - ns;
                ns = lo;
            }
            if ne > lo + total {
                ns -= ne - (lo + total);
                ne = lo + total;
            }
            self.view_start_s = ns.clamp(lo, lo + total);
            self.view_end_s = ne.clamp(self.view_start_s + MIN_VIEW_SPAN_S.min(total), lo + total);
        }
    }

    pub fn sync_from_serial_time(&mut self, t_s: f64) {
        if !t_s.is_finite() {
            return;
        }
        let (lo, hi) = self.data_time_bounds();
        let clamped = t_s.clamp(lo, hi.max(lo));
        self.linked_serial_marker_t = Some(clamped);
        self.center_view_on(clamped);
    }

    /// 供分栏串口行点击联动使用：绑定会话 id 并解析时间点（如 `[3.45s]` 或 `3.45s`），无显式时间戳时按序号映射。
    pub fn sync_from_serial_row(&mut self, session_id: &str, line_text: &str, seq: u64) {
        self.linked_serial_session_id = Some(session_id.to_string());
        let parsed = parse_serial_time_s(line_text).unwrap_or_else(|| {
            let (lo, hi) = self.data_time_bounds();
            let span = (hi - lo).max(1.0);
            lo + ((seq.saturating_sub(1) as f64) * 0.5).rem_euclid(span)
        });
        self.sync_from_serial_time(parsed);
        self.status_notice = Some(format!("已联动串口 {session_id} @ {parsed:.2}s"));
    }

    // ── 默认只读供电锁（需要显式确认解锁；停止输出 0x5F 始终豁免） ──

    pub fn request_unlock(&mut self) {
        if !self.link_state.is_writable() || self.write_blocked {
            self.status_notice = Some("链路断连或写阻塞，需先只读查询/重连".into());
            return;
        }
        if self.locked {
            self.unlock_confirm_open = true;
        }
    }

    pub fn cancel_unlock(&mut self) {
        self.unlock_confirm_open = false;
    }

    pub fn cancel_pending_confirm(&mut self) -> bool {
        if self.unlock_confirm_open {
            self.unlock_confirm_open = false;
            return true;
        }
        false
    }

    pub fn confirm_unlock(&mut self) -> Result<(), &'static str> {
        if !self.unlock_confirm_open {
            return Err("未发起解锁确认，拒绝解锁");
        }
        if !self.link_state.is_writable() || self.write_blocked {
            self.unlock_confirm_open = false;
            return Err("链路不可用或写阻塞，拒绝解锁");
        }
        if self.locked {
            self.locked = false;
            self.unlock_confirm_open = false;
            self.status_notice = Some("已解锁供电控制（停止输出始终免锁）".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Unlock,
                None,
                "人工显式确认解锁只读供电锁",
            );
        }
        Ok(())
    }

    pub fn lock(&mut self) {
        self.locked = true;
        self.unlock_confirm_open = false;
        self.status_notice = Some("已恢复只读锁（停止输出仍可用）".into());
        self.append_audit(
            AuditActor::Human,
            AuditKind::Lock,
            None,
            "人工恢复只读供电锁",
        );
    }

    fn ensure_writable(&mut self, action_desc: &str) -> Result<(), &'static str> {
        if self.write_blocked || !self.link_state.is_writable() {
            self.status_notice = Some("链路断连或写阻塞，已拒绝写命令".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                format!("写阻塞/断连拒绝{action_desc}"),
            );
            return Err("链路断连或写阻塞，请先只读查询/重连");
        }
        if self.locked {
            self.status_notice = Some("只读锁已开启，已拒绝写命令".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                format!("只读锁拒绝{action_desc}"),
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        Ok(())
    }

    /// 精确 0.1 V 步进校验，拒绝静默四舍五入与非有限值（对齐 item 321）。
    pub fn try_set_voltage(&mut self, volts: f32) -> Result<f32, &'static str> {
        self.ensure_writable(&format!("改压请求 ({volts:.2} V)"))?;
        if !volts.is_finite() || !(MIN_VOLTAGE_V..=MAX_VOLTAGE_V).contains(&volts) {
            self.status_notice = Some("电压超出范围 (0.0-20.0V)".into());
            return Err("电压超出允许范围 (0.0-20.0 V)");
        }
        let scaled = volts * 10.0;
        let rounded_tenth = scaled.round();
        if (scaled - rounded_tenth).abs() > 1e-3 {
            self.status_notice = Some("电压必须为 0.1V 精确步进".into());
            return Err("电压必须精确到 0.1 V");
        }
        let exact = rounded_tenth / 10.0;
        self.target_voltage_v = exact;
        self.voltage_input = TextEdit::new(format!("{exact:.1}"));
        self.output_state = OutputState::On;
        self.append_audit(
            AuditActor::Human,
            AuditKind::SetVoltage,
            None,
            format!("下发 0x73 设定电压 {exact:.2} V"),
        );
        self.append_audit(
            AuditActor::Device,
            AuditKind::Ack,
            None,
            "收到 0x73 ACK · status=0x00",
        );
        self.status_notice = Some(format!("已设定 {exact:.1} V"));
        Ok(exact)
    }

    pub fn try_start_output(&mut self) -> Result<(), &'static str> {
        self.ensure_writable("启动输出请求 (0x73)")?;
        self.output_state = OutputState::On;
        self.append_audit(
            AuditActor::Human,
            AuditKind::Start,
            None,
            format!("下发 0x73 启动输出 {:.2} V", self.target_voltage_v),
        );
        self.append_audit(
            AuditActor::Device,
            AuditKind::Ack,
            None,
            "收到 0x73 ACK · status=0x00",
        );
        self.status_notice = Some("已启动输出".into());
        Ok(())
    }

    /// Fail-safe 停止输出（0x5F）：**始终豁免只读供电锁，无需解锁、无第二重审批**。
    /// 仅在物理链路断连/关闭时拒绝且不篡改 `link_state`。
    pub fn try_stop_output(&mut self) -> Result<(), &'static str> {
        if matches!(self.link_state, LinkState::Disconnected | LinkState::Closed) {
            self.status_notice = Some("链路已断连，无法下发 0x5F".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                "链路断连拒绝停止输出请求 (0x5F)",
            );
            return Err("链路已断连，无法下发 0x5F");
        }
        self.output_state = OutputState::Off;
        self.unlock_confirm_open = false;
        self.append_audit(
            AuditActor::Human,
            AuditKind::Stop,
            None,
            "下发 0x5F 停止输出（免锁 fail-safe）",
        );
        self.append_audit(
            AuditActor::Device,
            AuditKind::Ack,
            None,
            "收到 0x5F ACK · 输出已关闭",
        );
        self.status_notice = Some("已停止输出 (0x5F)".into());
        Ok(())
    }

    pub fn try_cycle_sample_rate(&mut self) -> Result<u32, &'static str> {
        self.ensure_writable("切换采样率请求 (0xF5)")?;
        let next = RATE_OPTIONS_HZ
            .iter()
            .copied()
            .find(|&r| r > self.sample_rate_hz)
            .unwrap_or(RATE_OPTIONS_HZ[0]);
        self.sample_rate_hz = next;
        self.append_audit(
            AuditActor::Human,
            AuditKind::SetRate,
            None,
            format!("下发 0xF5 切换采样率 {next} Hz"),
        );
        self.append_audit(
            AuditActor::Device,
            AuditKind::Ack,
            None,
            format!("收到 0xF5 ACK · rate={next} Hz"),
        );
        self.status_notice = Some(format!("采样率已切换至 {}", format_rate_hz(next)));
        Ok(next)
    }

    /// 断连处理：输出置 unknown、写阻塞、强制重锁、清除确认与拖拽/悬停/暂停态。
    pub fn record_disconnect(&mut self) {
        self.link_state = LinkState::Disconnected;
        self.output_state = OutputState::Unknown;
        self.write_blocked = true;
        self.locked = true;
        self.unlock_confirm_open = false;
        self.drag_anchor_s = None;
        self.hover_t_s = None;
        self.paused = false;
        self.status_notice = Some("分析仪链路断连，已写阻塞并重锁".into());
        self.append_audit(
            AuditActor::Device,
            AuditKind::Disconnect,
            None,
            "分析仪链路断连 · outputState=unknown · writeBlocked=true",
        );
    }

    /// 重连后进入待只读查询核对状态（保持写阻塞直到显式刷新确认）。
    pub fn record_reconnect(&mut self) {
        self.link_state = LinkState::Unknown;
        self.output_state = OutputState::Unknown;
        self.write_blocked = true;
        self.locked = true;
        self.unlock_confirm_open = false;
        self.status_notice = Some("链路已恢复，等待只读查询确认".into());
        self.append_audit(
            AuditActor::Device,
            AuditKind::Reconnect,
            None,
            "分析仪链路重连 · 等待只读状态查询",
        );
    }

    /// 显式只读状态查询复位写阻塞（对齐 item 321）。
    pub fn refresh_readonly_state(&mut self, output: OutputState) {
        self.link_state = LinkState::Ready;
        self.output_state = output;
        self.write_blocked = false;
        self.status_notice = Some("只读状态查询完成，已解除写阻塞".into());
        self.append_audit(
            AuditActor::Device,
            AuditKind::Refresh,
            None,
            format!("只读状态查询确认 · link=ready · output={}", output.label()),
        );
    }

    /// 依据元素实际布局宽度把局部 x 转换为时间 `t_s`（使用真实 `PointerEvent.w` / `Drag.w`）。
    pub fn x_to_time(&self, x: f32, plot_width: f32) -> f64 {
        let w = plot_width.max(1.0);
        let r = (x / w).clamp(0.0, 1.0) as f64;
        self.view_start_s + r * (self.view_end_s - self.view_start_s)
    }

    fn voltage_axis_bounds(&self) -> (f32, f32) {
        let mut lo = f32::INFINITY;
        let mut hi = f32::NEG_INFINITY;
        for s in &self.samples {
            if s.voltage_v.is_finite() {
                if s.voltage_v < lo {
                    lo = s.voltage_v;
                }
                if s.voltage_v > hi {
                    hi = s.voltage_v;
                }
            }
        }
        if !lo.is_finite() || !hi.is_finite() {
            return (DEFAULT_VOLT_LO, DEFAULT_VOLT_HI);
        }
        if (hi - lo) < 0.08 {
            let mid = (lo + hi) * 0.5;
            return (mid - 0.12, mid + 0.12);
        }
        let pad = (hi - lo) * 0.18;
        (lo - pad, hi + pad)
    }

    fn shared_samples_arc(&self) -> Arc<[PowerSample]> {
        if let Some((rev, arc)) = self.samples_arc.borrow().as_ref() {
            if *rev == self.data_rev {
                return Arc::clone(arc);
            }
        }
        let vec: Vec<PowerSample> = self.samples.iter().copied().collect();
        let arc: Arc<[PowerSample]> = Arc::from(vec);
        *self.samples_arc.borrow_mut() = Some((self.data_rev, Arc::clone(&arc)));
        arc
    }

    fn waveform_snapshot(&self) -> WaveformSnapshot {
        let (volt_lo, volt_hi) = self.voltage_axis_bounds();
        let total = self.audit_events.len();
        let start = total.saturating_sub(MAX_VISIBLE_MARKERS);
        let audit_markers = self
            .audit_events
            .iter()
            .enumerate()
            .skip(start)
            .filter_map(|(idx, ev)| {
                ev.t_s
                    .filter(|t| t.is_finite())
                    .map(|t| (Some(t), self.active_audit_idx == Some(idx)))
            })
            .collect();
        WaveformSnapshot {
            samples: self.shared_samples_arc(),
            monotonic: self.samples_monotonic,
            audit_markers,
            log_scale: self.log_scale,
            show_voltage: self.show_voltage,
            show_baseline: self.show_baseline,
            view_start_s: self.view_start_s,
            view_end_s: self.view_end_s,
            sel_start_s: self.sel_start_s,
            sel_end_s: self.sel_end_s,
            hover_t_s: self.hover_t_s,
            linked_serial_marker_t: self.linked_serial_marker_t,
            volt_lo,
            volt_hi,
        }
    }
}

fn parse_serial_time_s(line_text: &str) -> Option<f64> {
    let bytes = line_text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b's' && i > 0 {
            let mut j = i;
            while j > 0 && (bytes[j - 1].is_ascii_digit() || bytes[j - 1] == b'.') {
                j -= 1;
            }
            if j < i {
                if let Ok(v) = line_text[j..i].parse::<f64>() {
                    if v.is_finite() && v >= 0.0 && v <= MAX_VIEW_SPAN_S {
                        return Some(v);
                    }
                }
            }
        }
        i += 1;
    }
    None
}

pub fn format_current(ma: f32) -> String {
    if !ma.is_finite() {
        return "—".into();
    }
    if ma.abs() < 1.0 {
        format!("{:.1} µA", ma * 1000.0)
    } else {
        format!("{ma:.2} mA")
    }
}

pub fn format_rate_hz(hz: u32) -> String {
    if hz >= 1000 && hz % 1000 == 0 {
        format!("{} kHz", hz / 1000)
    } else {
        format!("{hz} Hz")
    }
}

/// 判断当前是否应将主 Pane 渲染为低功耗分析仪视图。
/// Host 模式下仅当显式绑定会话或处于 Mock 场景预览时启用，避免把假数据误当真实会话。
pub(crate) fn is_power_active(s: &State) -> bool {
    matches!(
        s.scene,
        crate::Scene::PowerAnalyzer | crate::Scene::PowerAnalyzerLight
    ) || (s.host_mode
        && s.host_selected.as_deref().is_some_and(|id| {
            s.power.bound_session_id.as_deref() == Some(id)
                && s.host_sessions
                    .iter()
                    .any(|sess| sess.id == id && sess.session_type == "power")
        }))
}

fn time_to_x(t: f64, view_start: f64, view_end: f64, w: f32) -> f32 {
    let span = (view_end - view_start).max(1e-6);
    let r = ((t - view_start) / span) as f32;
    (r * w).clamp(0.0, w)
}

fn current_to_y(ma: f32, log_scale: bool, h: f32) -> f32 {
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    if !ma.is_finite() {
        return PLOT_PAD_T + ph;
    }
    let r = if log_scale {
        let lo = 0.008_f32.log10();
        let hi = 60.0_f32.log10();
        ((ma.clamp(0.008, 60.0).log10() - lo) / (hi - lo)).clamp(0.0, 1.0)
    } else {
        (ma / 48.0).clamp(0.0, 1.0)
    };
    PLOT_PAD_T + ph * (1.0 - r)
}

fn voltage_to_y(v: f32, volt_lo: f32, volt_hi: f32, h: f32) -> f32 {
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    let span = (volt_hi - volt_lo).max(1e-3);
    if !v.is_finite() {
        return PLOT_PAD_T + ph;
    }
    let r = ((v - volt_lo) / span).clamp(0.0, 1.0);
    PLOT_PAD_T + ph * (1.0 - r)
}

/// 安全的网格时间刻度生成（有界迭代、有限性检查，彻底杜绝超大/非有限时间戳卡死）。
fn compute_time_ticks(view_start: f64, view_end: f64) -> Vec<f64> {
    if !view_start.is_finite() || !view_end.is_finite() || view_end <= view_start {
        return Vec::new();
    }
    let raw_span = (view_end - view_start).min(MAX_VIEW_SPAN_S);
    if !raw_span.is_finite() || raw_span <= 0.0 {
        return Vec::new();
    }
    let target_step = raw_span / 8.0;
    let mag = 10.0_f64.powf(target_step.log10().floor());
    let norm = target_step / mag;
    let nice = if norm <= 1.0 {
        1.0
    } else if norm <= 2.0 {
        2.0
    } else if norm <= 5.0 {
        5.0
    } else {
        10.0
    };
    let step = nice * mag;
    if !step.is_finite() || step <= 0.0 {
        return Vec::new();
    }
    let mut ticks = Vec::with_capacity(16);
    let mut t = (view_start / step).ceil() * step;
    while ticks.len() < MAX_GRID_TICKS && t.is_finite() && t <= view_end + step * 1e-6 {
        ticks.push(t);
        let next = t + step;
        if !next.is_finite() || next <= t {
            break;
        }
        t = next;
    }
    ticks
}

#[derive(Clone, Copy)]
struct AggBucket {
    x: f32,
    min_ma: f32,
    max_ma: f32,
    avg_sum: f64,
    avg_count: usize,
    volt_sum: f64,
    volt_count: usize,
    base_sum: f64,
    base_count: usize,
}

fn aggregate_buckets(
    samples: &[PowerSample],
    monotonic: bool,
    view_start: f64,
    view_end: f64,
    plot_w: f32,
) -> Vec<AggBucket> {
    if samples.is_empty() || !view_start.is_finite() || !view_end.is_finite() || view_end <= view_start {
        return Vec::new();
    }
    let max_buckets = (plot_w.round() as usize).clamp(40, 600);
    let span = (view_end - view_start).max(1e-6);
    let slice = if monotonic {
        let i0 = samples.partition_point(|s| s.t_s < view_start);
        let i1 = samples.partition_point(|s| s.t_s <= view_end);
        &samples[i0..i1]
    } else {
        samples
    };
    if slice.is_empty() {
        return Vec::new();
    }
    let mut buckets: Vec<Option<AggBucket>> = vec![None; max_buckets];
    for s in slice {
        if !s.t_s.is_finite() || s.t_s < view_start || s.t_s > view_end {
            continue;
        }
        if !s.avg_ma.is_finite() || !s.min_ma.is_finite() || !s.max_ma.is_finite() {
            continue;
        }
        let ratio = ((s.t_s - view_start) / span).clamp(0.0, 1.0);
        let bi = ((ratio * (max_buckets - 1) as f64).round() as usize).min(max_buckets - 1);
        let x = (bi as f32 / (max_buckets.saturating_sub(1).max(1) as f32)) * plot_w;
        let entry = buckets[bi].get_or_insert(AggBucket {
            x,
            min_ma: s.min_ma,
            max_ma: s.max_ma,
            avg_sum: 0.0,
            avg_count: 0,
            volt_sum: 0.0,
            volt_count: 0,
            base_sum: 0.0,
            base_count: 0,
        });
        entry.min_ma = entry.min_ma.min(s.min_ma);
        entry.max_ma = entry.max_ma.max(s.max_ma);
        entry.avg_sum += s.avg_ma as f64;
        entry.avg_count += 1;
        if s.voltage_v.is_finite() {
            entry.volt_sum += s.voltage_v as f64;
            entry.volt_count += 1;
        }
        if let Some(bm) = s.baseline_ma.filter(|b| b.is_finite()) {
            entry.base_sum += bm as f64;
            entry.base_count += 1;
        }
    }
    buckets.into_iter().flatten().collect()
}

fn build_waveform_shape_from_snapshot(
    snap: &WaveformSnapshot,
    w: f32,
    h: f32,
    t: &tokens::Tokens,
) -> Shape {
    let w = w.max(40.0);
    let h = h.max(40.0);
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    let mut shape = Shape::new().view_box(w, h);

    // 水平参考网格
    let y_ticks: &[f32] = if snap.log_scale {
        &[0.01, 0.1, 1.0, 10.0, 40.0]
    } else {
        &[0.0, 12.0, 24.0, 36.0, 48.0]
    };
    for &tick in y_ticks {
        let y = current_to_y(tick, snap.log_scale, h);
        shape = shape.segment([0.0, y], [w, y], 0.75, LineCap::Butt, t.border1);
    }

    // 垂直时间参考网格（有界迭代）
    for tick_t in compute_time_ticks(snap.view_start_s, snap.view_end_s) {
        let x = time_to_x(tick_t, snap.view_start_s, snap.view_end_s, w);
        shape = shape.segment(
            [x, PLOT_PAD_T],
            [x, PLOT_PAD_T + ph],
            0.75,
            LineCap::Butt,
            t.border1,
        );
    }

    // 选区阴影带与边界线
    let s0 = snap.sel_start_s.min(snap.sel_end_s);
    let s1 = snap.sel_start_s.max(snap.sel_end_s);
    let sx0 = time_to_x(s0, snap.view_start_s, snap.view_end_s, w);
    let sx1 = time_to_x(s1, snap.view_start_s, snap.view_end_s, w);
    if sx1 > sx0 + 0.5 {
        shape = shape.rect([sx0, PLOT_PAD_T, sx1 - sx0, ph], t.accent_soft);
        let dash = StrokeStyle::new()
            .with_cap(LineCap::Butt)
            .with_dash_array([3.0, 3.0]);
        shape = shape.stroke_styled(
            [[sx0, PLOT_PAD_T], [sx0, PLOT_PAD_T + ph]],
            false,
            1.0,
            dash.clone(),
            t.accent.alpha(0.55),
        );
        shape = shape.stroke_styled(
            [[sx1, PLOT_PAD_T], [sx1, PLOT_PAD_T + ph]],
            false,
            1.0,
            dash,
            t.accent.alpha(0.55),
        );
    }

    // 像素列/桶聚合降采样：确保被跨越样本的 min/max 极值绝不丢失
    let buckets = aggregate_buckets(
        snap.samples.as_ref(),
        snap.monotonic,
        snap.view_start_s,
        snap.view_end_s,
        w,
    );
    if !buckets.is_empty() {
        let mut env_tris: Vec<[f32; 2]> = Vec::with_capacity(buckets.len() * 6);
        let mut avg_pts: Vec<[f32; 2]> = Vec::with_capacity(buckets.len());
        let mut volt_pts: Vec<[f32; 2]> = Vec::new();
        let mut base_pts: Vec<[f32; 2]> = Vec::new();

        let mut prev: Option<(f32, f32, f32)> = None;
        for b in &buckets {
            let avg = (b.avg_sum / b.avg_count.max(1) as f64) as f32;
            let y_avg = current_to_y(avg, snap.log_scale, h);
            let y_min = current_to_y(b.min_ma, snap.log_scale, h);
            let y_max = current_to_y(b.max_ma, snap.log_scale, h);
            avg_pts.push([b.x, y_avg]);
            if snap.show_voltage && b.volt_count > 0 {
                let v = (b.volt_sum / b.volt_count as f64) as f32;
                volt_pts.push([b.x, voltage_to_y(v, snap.volt_lo, snap.volt_hi, h)]);
            }
            if snap.show_baseline && b.base_count > 0 {
                let bm = (b.base_sum / b.base_count as f64) as f32;
                base_pts.push([b.x, current_to_y(bm, snap.log_scale, h)]);
            }
            if let Some((px, py_min, py_max)) = prev {
                env_tris.push([px, py_max]);
                env_tris.push([b.x, y_max]);
                env_tris.push([b.x, y_min]);
                env_tris.push([px, py_max]);
                env_tris.push([b.x, y_min]);
                env_tris.push([px, py_min]);
            }
            prev = Some((b.x, y_min, y_max));
        }

        if snap.show_baseline && base_pts.len() >= 2 {
            let dash = StrokeStyle::new()
                .with_cap(LineCap::Round)
                .with_dash_array([4.0, 3.0]);
            shape = shape.stroke_styled(base_pts, false, 1.3, dash, t.agent.alpha(0.70));
        }
        if !env_tris.is_empty() {
            shape = shape.triangles(env_tris, [t.accent.alpha(0.18)]);
        }
        if avg_pts.len() >= 2 {
            shape = shape.stroke(avg_pts, 1.6, t.accent);
        }
        if snap.show_voltage && volt_pts.len() >= 2 {
            let dash = StrokeStyle::new()
                .with_cap(LineCap::Round)
                .with_dash_array([3.0, 3.0]);
            shape = shape.stroke_styled(volt_pts, false, 1.15, dash, t.warn_ink.alpha(0.75));
        }
    }

    // 有界事实标点竖线
    for &(marker_t, active) in &snap.audit_markers {
        let Some(et) = marker_t else { continue };
        if et < snap.view_start_s || et > snap.view_end_s {
            continue;
        }
        let x = time_to_x(et, snap.view_start_s, snap.view_end_s, w);
        shape = shape.segment(
            [x, PLOT_PAD_T],
            [x, PLOT_PAD_T + ph],
            if active { 1.3 } else { 0.75 },
            LineCap::Butt,
            if active { t.accent } else { t.border2 },
        );
    }

    // 分栏串口时间联动竖线
    if let Some(mt) = snap.linked_serial_marker_t {
        if mt >= snap.view_start_s && mt <= snap.view_end_s {
            let x = time_to_x(mt, snap.view_start_s, snap.view_end_s, w);
            shape = shape.segment(
                [x, PLOT_PAD_T],
                [x, PLOT_PAD_T + ph],
                1.4,
                LineCap::Butt,
                t.success_ink.alpha(0.85),
            );
        }
    }

    // 悬停十字光标
    if let Some(ht) = snap.hover_t_s {
        if ht >= snap.view_start_s && ht <= snap.view_end_s {
            let hx = time_to_x(ht, snap.view_start_s, snap.view_end_s, w);
            shape = shape.segment(
                [hx, PLOT_PAD_T],
                [hx, PLOT_PAD_T + ph],
                1.0,
                LineCap::Butt,
                t.text3.alpha(0.55),
            );
        }
    }

    shape
}

/// 公开给单测/外部几何校验的波形 Shape 构建器（使用传入真实 `[w, h]`）。
pub fn build_waveform_shape(p: &PowerPanel, w: f32, h: f32, t: &tokens::Tokens) -> Shape {
    let snap = p.waveform_snapshot();
    build_waveform_shape_from_snapshot(&snap, w, h, t)
}

fn on_solid_fg(t: &tokens::Tokens) -> Color {
    // 浅/深主题按钮实底白字或深底反白：避免低对比度硬编码色。
    if t.dark {
        Color::srgb(0x0B1120)
    } else {
        Color::WHITE
    }
}

fn chip_button(
    key: &'static str,
    label: impl Into<String>,
    aria_label: impl Into<String>,
    active: bool,
    active_color: Color,
    active_bg: Color,
    t: &tokens::Tokens,
    on_press: fn(&mut State, &mut rune::Tx),
) -> El {
    let text_str = label.into();
    let border = if active {
        t.border1.mix(active_color, 0.45)
    } else {
        t.border4
    };
    let fg = if active { active_color } else { t.text2 };
    let bg = if active { active_bg } else { Color::TRANSPARENT };
    row()
        .key(key)
        .h(22.0)
        .min_w(22.0)
        .px(5.0)
        .radius(6.0)
        .border(0.5, border)
        .fill(bg)
        .center()
        .focusable(true)
        .role("button")
        .label(aria_label.into())
        .opacity(if active { 1.0 } else { 0.80 })
        .on_press(on_press)
        .child(text(text_str).font(tokens::UI_11).color(fg).max_lines(1))
}

fn header_row(p: &PowerPanel, t: &tokens::Tokens, narrow: bool) -> El {
    let mock_tag = if p.is_mock { " · Mock" } else { "" };
    let sub = format!(
        "{} · {} · {} Hz{mock_tag}",
        p.meta.device_name, p.meta.port_label, p.sample_rate_hz
    );
    // 优先级：链路断连/关闭 > 输出已停/未知 > 供电中
    let (pill_text, pill_fg, pill_bg, pill_dot) = match p.link_state {
        LinkState::Disconnected => (
            "链路已断连 · 写阻塞".to_string(),
            t.danger_ink,
            t.danger_soft,
            t.danger,
        ),
        LinkState::Closed => (
            "链路已关闭 · 只读".to_string(),
            t.text2,
            t.bg3,
            t.text3,
        ),
        LinkState::Unknown => (
            "状态未知 · 待查询".to_string(),
            t.warn_ink,
            t.warn_soft,
            t.warn,
        ),
        LinkState::Ready => match p.output_state {
            OutputState::Off => (
                if p.locked {
                    "输出已停 · 只读锁".to_string()
                } else {
                    "输出已停 · 已解锁".to_string()
                },
                t.danger_ink,
                t.danger_soft,
                t.danger,
            ),
            OutputState::Unknown => (
                "输出未知 · 待查询".to_string(),
                t.warn_ink,
                t.warn_soft,
                t.warn,
            ),
            OutputState::On => {
                if p.locked {
                    (
                        format!("{:.1}V 供电 · 只读锁", p.target_voltage_v),
                        t.success_ink,
                        t.success_soft,
                        t.success,
                    )
                } else {
                    (
                        format!("{:.1}V 供电 · 已解锁", p.target_voltage_v),
                        t.warn_ink,
                        t.warn_soft,
                        t.warn,
                    )
                }
            }
        },
    };
    let stop_disabled = matches!(p.link_state, LinkState::Disconnected | LinkState::Closed);
    let mut header = row()
        .key(if narrow { "power-header-main" } else { "power-header" })
        .w_full()
        .h(26.0)
        .min_h(26.0)
        .max_h(26.0)
        .px(8.0)
        .gap(6.0)
        .items_center()
        .fill(t.bg0)
        .shrink_by(0.0)
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .gap(6.0)
                .items_center()
                .child(
                    text(p.meta.title.clone())
                        .font(tokens::UI_12_MED)
                        .color(t.text1)
                        .max_lines(1)
                        .truncate()
                        .shrink_by(0.0),
                )
                .child(
                    text(sub)
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    // 窄分栏（横向分栏半宽）下 notice 单独占第二行，避免被停止/锁定按钮挤出截断。
    if let Some(notice) = p.status_notice.as_deref() {
        if !narrow {
            header = header.child(
                text(notice)
                    .key("power-notice")
                    .font(tokens::UI_11)
                    .color(t.accent_ink)
                    .max_lines(1)
                    .truncate()
                    .shrink_by(0.0),
            );
        }
    }
    header = header
        // Fail-safe 停止输出 0x5F：始终常驻，不受只读锁限制，单次明确操作即可。
        .child(
            row()
                .key("power-stop-output")
                .h(22.0)
                .px(8.0)
                .radius(6.0)
                .fill(if stop_disabled { t.bg3 } else { t.danger_soft })
                .border(
                    0.5,
                    if stop_disabled {
                        t.border2
                    } else {
                        t.border1.mix(t.danger, 0.45)
                    },
                )
                .center()
                .focusable(!stop_disabled)
                .disabled(stop_disabled)
                .role("button")
                .label("停止输出 0x5F（免锁）")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    let _ = s.power.try_stop_output();
                })
                .shrink_by(0.0)
                .child(
                    text("停止 0x5F")
                        .font(tokens::UI_11)
                        .color(if stop_disabled { t.text3 } else { t.danger_ink })
                        .max_lines(1),
                ),
        )
        .child(
            row()
                .key("power-lock-pill")
                .h(22.0)
                .px(8.0)
                .radius(999.0)
                .fill(pill_bg)
                .border(0.5, t.border1.mix(pill_dot, 0.45))
                .items_center()
                .gap(5.0)
                .focusable(true)
                .role("button")
                .label(pill_text.clone())
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if s.power.write_blocked || !s.power.link_state.is_writable() {
                        s.power.status_notice = Some("链路断连/写阻塞，需先只读查询".into());
                    } else if s.power.locked {
                        s.power.request_unlock();
                    } else {
                        s.power.lock();
                    }
                })
                .shrink_by(0.0)
                .child(el().size(6.0, 6.0).radius(3.0).fill(pill_dot))
                .child(text(pill_text).font(tokens::UI_11).color(pill_fg).max_lines(1)),
        );
    if narrow {
        let mut outer = col()
            .key("power-header")
            .w_full()
            .shrink_by(0.0)
            .child(header);
        if let Some(notice) = p.status_notice.as_deref() {
            outer = outer.child(
                row()
                    .key("power-notice-row")
                    .w_full()
                    .h(18.0)
                    .min_h(18.0)
                    .max_h(18.0)
                    .px(8.0)
                    .items_center()
                    .clip_rounded(0.0)
                    .shrink_by(0.0)
                    .child(
                        text(notice)
                            .key("power-notice")
                            .font(tokens::UI_11)
                            .color(t.accent_ink)
                            .grow(1.0)
                            .min_w(0.0)
                            .max_lines(1)
                            .truncate(),
                    ),
            );
        }
        outer
    } else {
        header
    }
}

fn lock_banner(p: &PowerPanel, t: &tokens::Tokens) -> Option<El> {
    if p.locked && p.unlock_confirm_open {
        return Some(
            row()
                .key("power-unlock-confirm")
                .w_full()
                .h(32.0)
                .min_h(32.0)
                .max_h(32.0)
                .px(10.0)
                .fill(t.warn_soft)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.warn, 0.45))
                .items_center()
                .gap(6.0)
                .shrink_by(0.0)
                .child(
                    text(UNLOCK_CONFIRM_TEXT)
                        .key("power-unlock-confirm-text")
                        .font(tokens::UI_11)
                        .color(t.warn_ink)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(2),
                )
                .child(
                    row()
                        .key("power-unlock-confirm-btn")
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.warn)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("确认解锁")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            let _ = s.power.confirm_unlock();
                        })
                        .shrink_by(0.0)
                        .child(
                            text("确认解锁")
                                .font(tokens::UI_11)
                                .color(on_solid_fg(t))
                                .max_lines(1),
                        ),
                )
                .child(
                    row()
                        .key("power-unlock-cancel-btn")
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("取消解锁")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.power.cancel_unlock())
                        .shrink_by(0.0)
                        .child(text("取消").font(tokens::UI_11).color(t.text2).max_lines(1)),
                ),
        );
    }
    if !p.locked {
        return Some(
            row()
                .key("power-control-bar")
                .w_full()
                .h(30.0)
                .min_h(30.0)
                .max_h(30.0)
                .px(10.0)
                .fill(t.warn_soft)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.warn, 0.40))
                .items_center()
                .gap(6.0)
                .shrink_by(0.0)
                .child(
                    text("电压(V)")
                        .font(tokens::UI_11)
                        .color(t.warn_ink)
                        .max_lines(1),
                )
                .child(
                    text_input(&p.voltage_input, tokens::MONO_12)
                        .key("power-voltage-input")
                        .label("设定电压")
                        .w(58.0)
                        .h(22.0)
                        .px(5.0)
                        .radius(5.0)
                        .fill(t.bg0)
                        .border(0.5, t.border3)
                        .color(t.text1)
                        .align_y(Align::Center)
                        .on_edit(|s: &mut State| &mut s.power.voltage_input),
                )
                .child(
                    row()
                        .key("power-apply-voltage")
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("下发 0x73")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            match s.power.voltage_input.text.trim().parse::<f32>() {
                                Ok(v) => {
                                    let _ = s.power.try_set_voltage(v);
                                }
                                Err(_) => {
                                    s.power.status_notice = Some("电压格式无效".into());
                                }
                            }
                        })
                        .child(text("下发 0x73").font(tokens::UI_11).color(t.text1).max_lines(1)),
                )
                .child(
                    row()
                        .key("power-start-output")
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.success_soft)
                        .border(0.5, t.border1.mix(t.success, 0.45))
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("启动输出")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            let _ = s.power.try_start_output();
                        })
                        .child(text("启动").font(tokens::UI_11).color(t.success_ink).max_lines(1)),
                )
                .child(el().grow(1.0))
                .child(
                    row()
                        .key("power-relock")
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("恢复只读锁")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.power.lock())
                        .child(text("上锁").font(tokens::UI_11).color(t.text2).max_lines(1)),
                ),
        );
    }
    None
}

/// 严格固定 34px 高度、不换行，避免窄宽/分栏下膨胀变高。
fn pane_actions_bar(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let rd = p.latest_readout();
    let i_text = if rd.valid {
        format_current(rd.current_ma)
    } else {
        "—".into()
    };
    let v_text = if rd.valid {
        format!("{:.2}V", rd.voltage_v)
    } else {
        "—".into()
    };
    let p_text = if rd.valid {
        format!("{:.1}mW", rd.power_mw)
    } else {
        "—".into()
    };
    let status_text = format!(
        "{} · 缺{} 脏{}",
        p.link_state.label(),
        p.gap_count,
        p.dirty_packet_count
    );
    row()
        .key("power-pane-actions")
        .w_full()
        .h(34.0)
        .min_h(34.0)
        .max_h(34.0)
        .fill(t.bg2)
        .border_sides([0.5, 0.0, 0.5, 0.0], t.border1)
        .px(6.0)
        .gap(4.0)
        .items_center()
        .clip_rounded(0.0)
        .shrink_by(0.0)
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .gap(5.0)
                .items_center()
                .clip_rounded(0.0)
                .child(text(rd.label).font(tokens::UI_11).color(t.text3).max_lines(1))
                .child(text(i_text).font(tokens::MONO_12_STRONG).color(t.accent).max_lines(1))
                .child(text(v_text).font(tokens::MONO_11).color(t.warn_ink).max_lines(1))
                .child(text(p_text).font(tokens::MONO_11).color(t.text2).max_lines(1))
                .child(
                    text(status_text)
                        .key("power-stream-status")
                        .font(tokens::MONO_11)
                        .color(if matches!(p.link_state, LinkState::Disconnected | LinkState::Closed) {
                            t.danger_ink
                        } else if p.dirty_packet_count > 0 || p.gap_count > 0 {
                            t.warn_ink
                        } else {
                            t.text3
                        })
                        .max_lines(1)
                        .truncate(),
                ),
        )
        .child(
            row()
                .key("power-action-chips")
                .gap(3.0)
                .items_center()
                .child(chip_button(
                    "power-scale-toggle",
                    if p.log_scale { "Log" } else { "Lin" },
                    if p.log_scale { "切换线性坐标（当前对数）" } else { "切换对数坐标（当前线性）" },
                    true,
                    t.accent_ink,
                    t.accent_soft,
                    t,
                    |s, _| s.power.toggle_scale(),
                ))
                .child(chip_button(
                    "power-volt-toggle",
                    "V",
                    if p.show_voltage { "隐藏电压副轴（当前显示）" } else { "显示电压副轴（当前隐藏）" },
                    p.show_voltage,
                    t.warn_ink,
                    t.warn_soft,
                    t,
                    |s, _| s.power.toggle_voltage(),
                ))
                .child(chip_button(
                    "power-baseline-toggle",
                    "基线",
                    if p.show_baseline { "隐藏基线叠图（当前显示）" } else { "显示基线叠图（当前隐藏）" },
                    p.show_baseline,
                    t.agent,
                    t.agent_soft,
                    t,
                    |s, _| s.power.toggle_baseline(),
                ))
                .child(chip_button(
                    "power-rate-toggle",
                    format_rate_hz(p.sample_rate_hz),
                    "切换采样率 0xF5",
                    !p.locked && p.link_state.is_writable(),
                    t.text1,
                    t.bg3,
                    t,
                    |s, _| {
                        let _ = s.power.try_cycle_sample_rate();
                    },
                ))
                .child(chip_button(
                    "power-observe-toggle",
                    "观测",
                    if p.observe_open { "收起观测抽屉" } else { "展开观测抽屉" },
                    p.observe_open,
                    t.success_ink,
                    t.success_soft,
                    t,
                    |s, _| s.power.toggle_observe(),
                ))
                .child(chip_button(
                    "power-pause-toggle",
                    if p.paused { "继续" } else { "暂停" },
                    if p.paused { "恢复采集流 0x71" } else { "暂停采集流 0x70" },
                    p.paused,
                    t.warn_ink,
                    t.warn_soft,
                    t,
                    |s, _| {
                        let _ = s.power.toggle_pause();
                    },
                ))
                .child(chip_button(
                    "power-reset-view",
                    "复位",
                    "复位波形视口",
                    false,
                    t.text2,
                    t.bg3,
                    t,
                    |s, _| s.power.reset_view(),
                )),
        )
}

fn observe_drawer(p: &PowerPanel, t: &tokens::Tokens, compact: bool) -> Option<El> {
    if !p.observe_open {
        return None;
    }
    let summary = format!(
        "只读观测 · {} · {} · {} · 缺口 {} · 脏包 {} · 过滤非法点 {}",
        p.meta.device_name,
        p.meta.port_label,
        p.link_state.label(),
        p.gap_count,
        p.dirty_packet_count,
        p.filtered_invalid_samples
    );
    let firmware = format!("固件 {}", p.meta.firmware_version);
    if compact {
        // 纵向分栏受限高度：保留单行可读摘要（完整摘要文本在 label / 观测块中可见），
        // 事件明细仍由底部 3 行操作留痕展示，避免固定区总和超过 power pane 导致遮挡。
        return Some(
            row()
                .key("power-obs-block")
                .w_full()
                .h(OBSERVE_COMPACT_H)
                .min_h(OBSERVE_COMPACT_H)
                .max_h(OBSERVE_COMPACT_H)
                .fill(t.bg2)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
                .px(10.0)
                .gap(8.0)
                .items_center()
                .clip_rounded(0.0)
                .shrink_by(0.0)
                .child(
                    text(summary)
                        .key("power-obs-summary")
                        .font(tokens::UI_11)
                        .color(t.text3)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                )
                .child(
                    text(firmware)
                        .key("power-obs-firmware")
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate()
                        .shrink_by(0.0),
                ),
        );
    }
    let mut drawer = col()
        .key("power-obs-block")
        .w_full()
        .max_h(88.0)
        .shrink_by(0.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
        .px(10.0)
        .py(5.0)
        .gap(2.0)
        .clip_rounded(0.0)
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(
                    text(summary)
                        .key("power-obs-summary")
                        .font(tokens::UI_11)
                        .color(t.text3)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                )
                .child(
                    text(firmware)
                        .key("power-obs-firmware")
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    for ev in p.audit_events.iter().rev().take(3) {
        drawer = drawer.child(
            row()
                .w_full()
                .gap(6.0)
                .items_center()
                .child(text(ev.timestamp.clone()).font(tokens::MONO_11).color(t.text3).max_lines(1))
                .child(text(ev.actor.label()).font(tokens::UI_11).color(t.agent).max_lines(1))
                .child(
                    text(ev.message.clone())
                        .font(tokens::MONO_11)
                        .color(t.text2)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    Some(drawer)
}

fn waveform_stage(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let snap = p.waveform_snapshot();
    let theme = *t;
    let (volt_lo, volt_hi) = (snap.volt_lo, snap.volt_hi);
    let y_labels: &[&str] = if p.log_scale {
        &["40mA", "10mA", "1mA", "100µA", "10µA"]
    } else {
        &["48mA", "36mA", "24mA", "12mA", "0mA"]
    };
    let canvas_label = format!(
        "功耗波形视口 {} 模式，时间 {:.2}s 至 {:.2}s，选区 {:.2}s 至 {:.2}s",
        if p.log_scale { "对数" } else { "线性" },
        p.view_start_s,
        p.view_end_s,
        p.sel_start_s.min(p.sel_end_s),
        p.sel_start_s.max(p.sel_end_s),
    );

    let stage = col()
        .key("power-wave-stage")
        .w_full()
        .grow(1.0)
        .min_h(STAGE_MIN_H)
        .min_w(0.0)
        .fill(t.bg0)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .clip_rounded(0.0);

    // 顶部有界事实标点条（横向可滚动，防止窄分栏裁切不可达）
    let mut strip = row()
        .key("power-marker-strip")
        .w_full()
        .h(18.0)
        .px(4.0)
        .gap(4.0)
        .items_center()
        .scroll_x()
        .clip_rounded(0.0);
    let ev_len = p.audit_events.len();
    let ev_start = ev_len.saturating_sub(MAX_VISIBLE_MARKERS);
    for idx in ev_start..ev_len {
        let Some(ev) = p.audit_events.get(idx) else {
            continue;
        };
        let Some(et) = ev.t_s else { continue };
        if et < p.view_start_s || et > p.view_end_s {
            continue;
        }
        let active = p.active_audit_idx == Some(idx);
        let label = format!("{} {:.2}s", ev.kind.tag(), et);
        strip = strip.child(
            row()
                .key(format!("power-marker-{idx}"))
                .h(15.0)
                .px(5.0)
                .radius(4.0)
                .fill(if active { t.accent_soft } else { t.bg2 })
                .border(0.5, if active { t.accent } else { t.border2 })
                .center()
                .focusable(true)
                .role("button")
                .label(format!("{} {}", ev.actor.label(), label))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.power.focus_audit_event(idx);
                })
                .child(
                    text(label)
                        .font(tokens::MONO_11)
                        .color(if active { t.accent_ink } else { t.text2 })
                        .max_lines(1),
                ),
        );
    }

    // 左侧 Y 轴标签（弹性列布局，永不溢出）
    let mut left_axis = col()
        .key("power-axis-left")
        .w(PLOT_AXIS_L_W)
        .h_full()
        .py(PLOT_PAD_T)
        .pr(5.0)
        .justify_between()
        .items_end();
    for &lbl in y_labels {
        left_axis = left_axis.child(text(lbl).font(tokens::MONO_11).color(t.text3).max_lines(1));
    }

    // 中间绘图视口：canvas_with + PointerEvent.w/h + Drag.w/h 全用真实布局尺寸
    let plot_area = el()
        .key("power-waveform-viewport")
        .grow(1.0)
        .h_full()
        .min_w(40.0)
        .min_h(40.0)
        .cursor(Cursor::Crosshair)
        .clip_rounded(0.0)
        .on_pointer_move_local(|s: &mut State, ev: rune::PointerEvent, _tx: &mut rune::Tx| {
            let t_s = s.power.x_to_time(ev.x, ev.w);
            s.power.hover_t_s = Some(t_s);
        })
        .on_hover_change(|s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if !over {
                s.power.hover_t_s = None;
            }
        })
        .on_drag(|s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| {
            let t_s = s.power.x_to_time(d.x, d.w);
            match d.phase {
                rune::Phase::Down => {
                    s.power.drag_anchor_s = Some(t_s);
                    s.power.set_selection(t_s, t_s);
                }
                rune::Phase::Move => {
                    if let Some(anchor) = s.power.drag_anchor_s {
                        s.power.set_selection(anchor, t_s);
                    }
                }
                rune::Phase::Up => {
                    s.power.drag_anchor_s = None;
                    if (s.power.sel_end_s - s.power.sel_start_s).abs() < 0.02 {
                        s.power.set_selection(t_s - 0.15, t_s + 0.15);
                    }
                }
            }
        })
        .on_wheel(|s: &mut State, ev: WheelEvent, _tx: &mut rune::Tx| {
            // 横向滚轮/触控板横向滑动交给子树里的 marker strip 横向滚动视口，
            // 不让父级 plot 的缩放吞掉 dx；仅纵向主导滚轮缩放波形。
            if ev.dy == 0.0 || ev.dx.abs() > ev.dy.abs() {
                return false;
            }
            let pivot = s
                .power
                .hover_t_s
                .unwrap_or_else(|| (s.power.view_start_s + s.power.view_end_s) * 0.5);
            let factor = if ev.dy < 0.0 { 0.72 } else { 1.38 };
            s.power.zoom_at(pivot, factor);
            true
        })
        .on_double_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.power.reset_view();
        })
        .child(
            canvas_with(move |[w, h], _scale| {
                build_waveform_shape_from_snapshot(&snap, w, h, &theme)
            })
            .key("power-waveform-canvas")
            .label(canvas_label)
            .w_full()
            .h_full(),
        );

    let mut plot_row = row()
        .key("power-plot-row")
        .w_full()
        .grow(1.0)
        .min_h(48.0)
        .min_w(0.0)
        .child(left_axis)
        .child(plot_area.child(strip.absolute(0.0, 2.0)));

    // 右侧电压副轴标签（弹性列布局，永不画到邻近分栏）
    if p.show_voltage {
        let mid_v = (volt_lo + volt_hi) * 0.5;
        let right_axis = col()
            .key("power-axis-right")
            .w(PLOT_AXIS_R_W)
            .h_full()
            .py(PLOT_PAD_T)
            .pl(4.0)
            .justify_between()
            .items_start()
            .child(
                text(format!("{volt_hi:.2}V"))
                    .font(tokens::MONO_11)
                    .color(t.warn_ink)
                    .max_lines(1),
            )
            .child(
                text(format!("{mid_v:.2}V"))
                    .font(tokens::MONO_11)
                    .color(t.warn_ink)
                    .max_lines(1),
            )
            .child(
                text(format!("{volt_lo:.2}V"))
                    .font(tokens::MONO_11)
                    .color(t.warn_ink)
                    .max_lines(1),
            );
        plot_row = plot_row.child(right_axis);
    }

    // 底部 X 轴时间行
    let x_row = row()
        .key("power-axis-bottom")
        .w_full()
        .h(PLOT_X_AXIS_H)
        .pl(PLOT_AXIS_L_W)
        .pr(if p.show_voltage { PLOT_AXIS_R_W } else { 0.0 })
        .items_center()
        .justify_between()
        .child(
            text(format!("{:.2}s", p.view_start_s))
                .font(tokens::MONO_11)
                .color(t.text3)
                .max_lines(1),
        )
        .child(
            text("拖拽框选 · 滚轮缩放 · 双击复位")
                .font(tokens::UI_11)
                .color(t.text3)
                .max_lines(1)
                .truncate(),
        )
        .child(
            text(format!("{:.2}s", p.view_end_s))
                .font(tokens::MONO_11)
                .color(t.text3)
                .max_lines(1),
        );

    stage.child(plot_row).child(x_row)
}

/// 底部常驻纯操作留痕流（正常 3–4 行，纵向分栏紧凑 2 行；仅记录事实，禁止波形识别/告警算法文案）。
fn audit_trail(p: &PowerPanel, t: &tokens::Tokens, compact: bool) -> El {
    let visible = if compact {
        AUDIT_VISIBLE_LINES_COMPACT
    } else {
        AUDIT_VISIBLE_LINES_NORMAL
    };
    let total = p.audit_events.len();
    let start = total.saturating_sub(visible);
    let mut list = col()
        .key("power-audit-trail")
        .w_full()
        .px(10.0)
        .py(2.0)
        .gap(1.0)
        .fill(t.bg0)
        .clip_rounded(0.0)
        .shrink_by(0.0);
    for (offset, ev) in p.audit_events.iter().skip(start).enumerate() {
        let idx = start + offset;
        let active = p.active_audit_idx == Some(idx);
        let (badge_fg, badge_bg) = match ev.actor {
            AuditActor::Agent => (t.agent, t.agent_soft),
            AuditActor::Device => (t.success_ink, t.success_soft),
            AuditActor::Human => (t.human, t.human_soft),
        };
        let msg_color = match ev.kind {
            AuditKind::Rejected | AuditKind::Disconnect | AuditKind::Stop => t.danger_ink,
            AuditKind::Gap | AuditKind::DirtyPacket | AuditKind::Unlock => t.warn_ink,
            AuditKind::Ack | AuditKind::Reconnect | AuditKind::Refresh => t.success_ink,
            AuditKind::Start | AuditKind::SetVoltage | AuditKind::SetRate | AuditKind::Marker => {
                t.accent_ink
            }
            _ => t.text1,
        };
        let aria_label = format!("{} {} {}", ev.timestamp, ev.actor.label(), ev.message);
        list = list.child(
            row()
                .key(format!("power-audit-row-{idx}"))
                .w_full()
                .h(if compact { 15.0 } else { 16.0 })
                .px(5.0)
                .radius(4.0)
                .fill(if active { t.accent_soft } else { Color::TRANSPARENT })
                .items_center()
                .gap(6.0)
                .focusable(true)
                .role("button")
                .label(aria_label)
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.power.focus_audit_event(idx);
                })
                .child(
                    text(ev.timestamp.clone())
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .w(52.0)
                        .max_lines(1),
                )
                .child(
                    row()
                        .h(15.0)
                        .px(5.0)
                        .radius(3.0)
                        .fill(badge_bg)
                        .center()
                        .child(text(ev.actor.label()).font(tokens::UI_11).color(badge_fg).max_lines(1)),
                )
                .child(
                    text(ev.message.clone())
                        .font(tokens::MONO_11)
                        .color(msg_color)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    list
}

/// 严格固定 36px 高度、不换行，避免窄宽/分栏下膨胀变高。
fn bottom_selection_bar(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let st = p.selection_stats();
    let stats_text = format!(
        "{:.2}s-{:.2}s ({:.2}s, {}点) min {} max {} avg {}",
        st.start_s,
        st.end_s,
        st.duration_s,
        st.sample_count,
        format_current(st.min_ma),
        format_current(st.max_ma),
        format_current(st.avg_ma),
    );
    row()
        .key("power-bottom-bar")
        .w_full()
        .h(36.0)
        .min_h(36.0)
        .max_h(36.0)
        .px(10.0)
        .gap(8.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .items_center()
        .clip_rounded(0.0)
        .shrink_by(0.0)
        .child(
            text(stats_text)
                .font(tokens::MONO_11)
                .color(t.text1)
                .grow(1.0)
                .min_w(0.0)
                .max_lines(1)
                .truncate(),
        )
        .child(
            row()
                .gap(6.0)
                .items_center()
                .child(
                    row()
                        .key("power-pin-marker")
                        .h(24.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("人工标点")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            s.power.add_manual_marker(None);
                        })
                        .shrink_by(0.0)
                        .child(text("标点").font(tokens::UI_11).color(t.text2).max_lines(1)),
                )
                .child(
                    row()
                        .key("power-copy-summary")
                        .h(24.0)
                        .px(9.0)
                        .radius(6.0)
                        .fill(t.accent)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("复制摘要")
                        .on_press(|s: &mut State, tx: &mut rune::Tx| {
                            let summary = s.power.format_selection_summary();
                            tx.copy(summary);
                            s.power.status_notice = Some("已复制选区摘要".into());
                        })
                        .shrink_by(0.0)
                        .child(
                            text("复制")
                                .font(tokens::UI_11)
                                .color(on_solid_fg(t))
                                .max_lines(1),
                        ),
                ),
        )
}

/// 渲染主 Pane 内的低功耗分析仪视图。
pub(crate) fn view(s: &State, t: &tokens::Tokens) -> El {
    let p = &s.power;
    let compact = s.host_split.is_some() && s.host_split_vertical;
    let narrow_split = s.host_split.is_some() && !s.host_split_vertical;
    let mut pane = col()
        .key("power-pane")
        .grow(1.0)
        .w_full()
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .clip_rounded(0.0)
        .child(header_row(p, t, narrow_split));
    if let Some(banner) = lock_banner(p, t) {
        pane = pane.child(banner);
    }
    pane = pane.child(pane_actions_bar(p, t));
    if let Some(obs) = observe_drawer(p, t, compact) {
        pane = pane.child(obs);
    }
    pane.child(waveform_stage(p, t))
        .child(audit_trail(p, t, compact))
        .child(bottom_selection_bar(p, t))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn forbidden_algorithm_terms() -> &'static [&'static str] {
        &[
            "未睡死",
            "深睡平台",
            "射频后未回落",
            "告警：",
            "STOP2 blocked",
            "RF峰",
            "保活脉冲",
            "波形识别",
            "自动告警",
            "根因推断",
        ]
    }

    fn assert_factual_message(msg: &str) {
        for bad in forbidden_algorithm_terms() {
            assert!(!msg.contains(bad), "操作留痕禁止算法/告警文案 {bad}: {msg}");
        }
    }

    struct SingleSampleSource {
        meta: PowerMeta,
        samples: Vec<PowerSample>,
        events: Vec<PowerAuditEvent>,
        link: LinkState,
        output: OutputState,
    }

    impl PowerDataSource for SingleSampleSource {
        fn meta(&self) -> &PowerMeta {
            &self.meta
        }
        fn link_state(&self) -> LinkState {
            self.link
        }
        fn output_state(&self) -> OutputState {
            self.output
        }
        fn write_blocked(&self) -> bool {
            !self.link.is_writable()
        }
        fn samples(&self) -> &[PowerSample] {
            &self.samples
        }
        fn audit_events(&self) -> &[PowerAuditEvent] {
            &self.events
        }
        fn gap_count(&self) -> u64 {
            0
        }
        fn dirty_packet_count(&self) -> u64 {
            0
        }
        fn sample_rate_hz(&self) -> u32 {
            100
        }
        fn target_voltage_v(&self) -> f32 {
            3.3
        }
    }

    fn test_meta() -> PowerMeta {
        PowerMeta {
            title: "测试会话".into(),
            device_name: "DEV".into(),
            firmware_version: "FW".into(),
            port_label: "COM1".into(),
            serial_params: "115200 8N1".into(),
        }
    }

    #[test]
    fn mock_and_generated_audit_events_are_strictly_factual_and_monotonic() {
        let mut panel = PowerPanel::default();
        assert_eq!(panel.dirty_packet_count, 64);
        assert_eq!(panel.gap_count, 0);
        assert_eq!(panel.sample_rate_hz, DEFAULT_RATE_HZ);

        // 触发多种生成型审计事件，全部校验纯事实约束与时间单调性。
        let _ = panel.try_set_voltage(5.0);
        let _ = panel.try_cycle_sample_rate();
        panel.add_manual_marker(Some("复核"));
        let _ = panel.try_stop_output();
        panel.request_unlock();
        let _ = panel.confirm_unlock();
        let _ = panel.try_set_voltage(5.0);
        panel.lock();
        panel.record_disconnect();
        panel.record_reconnect();
        panel.refresh_readonly_state(OutputState::Off);

        let mut prev_sec = 0_u64;
        for ev in &panel.audit_events {
            assert_factual_message(&ev.message);
            let sec = parse_hhmmss_secs(&ev.timestamp).expect("合法 HH:MM:SS");
            assert!(sec >= prev_sec, "审计时间戳不得倒退: {sec} < {prev_sec}");
            prev_sec = sec;
        }
    }

    #[test]
    fn failsafe_stop_works_while_locked_and_unlock_guards_other_writes() {
        let mut panel = PowerPanel::default();
        assert!(panel.locked, "默认处于只读锁");
        assert_eq!(panel.output_state, OutputState::On);

        // 主动写命令必须被锁拦截
        assert!(panel.try_set_voltage(5.0).is_err());
        assert_eq!(panel.target_voltage_v, 9.6);
        assert!(panel.try_start_output().is_err());
        assert!(panel.try_cycle_sample_rate().is_err());
        assert_eq!(panel.sample_rate_hz, DEFAULT_RATE_HZ);

        // Fail-safe 停止输出（0x5F）在锁定态必须单次成功，无需先解锁！
        assert_eq!(panel.try_stop_output(), Ok(()));
        assert_eq!(panel.output_state, OutputState::Off);
        assert!(panel.locked, "停止输出后仍保持只读锁");
        assert!(panel.observe_open == false); // 只读观测独立可用
        panel.toggle_observe();
        assert!(panel.observe_open);

        // 未发起 request_unlock 直接 confirm_unlock 必须被拒绝
        assert!(panel.confirm_unlock().is_err());
        assert!(panel.locked);

        // 发起 -> 取消 仍锁定
        panel.request_unlock();
        assert!(panel.locked);
        assert!(panel.unlock_confirm_open);
        panel.cancel_unlock();
        assert!(panel.locked);

        // 显式确认解锁后才能改压/切采样率/启动输出
        panel.request_unlock();
        assert!(panel.confirm_unlock().is_ok());
        assert!(!panel.locked);
        // 拒绝非 0.1V 精确步进、NaN、越界
        assert!(panel.try_set_voltage(5.05).is_err());
        assert!(panel.try_set_voltage(f32::NAN).is_err());
        assert!(panel.try_set_voltage(25.0).is_err());
        assert_eq!(panel.try_set_voltage(5.0), Ok(5.0));
        assert_eq!(panel.try_cycle_sample_rate(), Ok(1000));
        assert_eq!(panel.try_start_output(), Ok(()));
        assert_eq!(panel.output_state, OutputState::On);

        // 重新上锁后再次阻断主动写，但停止依然豁免
        panel.lock();
        assert!(panel.try_set_voltage(3.3).is_err());
        assert_eq!(panel.try_stop_output(), Ok(()));
        assert_eq!(panel.output_state, OutputState::Off);
    }

    #[test]
    fn disconnect_resets_state_blocks_writes_and_requires_readonly_refresh() {
        let mut panel = PowerPanel::default();
        panel.request_unlock();
        assert!(panel.confirm_unlock().is_ok());
        panel.drag_anchor_s = Some(2.0);
        panel.hover_t_s = Some(3.0);
        panel.paused = true;

        panel.record_disconnect();
        assert_eq!(panel.link_state, LinkState::Disconnected);
        assert_eq!(panel.output_state, OutputState::Unknown);
        assert!(panel.write_blocked);
        assert!(panel.locked);
        assert!(!panel.unlock_confirm_open);
        assert!(panel.drag_anchor_s.is_none());
        assert!(panel.hover_t_s.is_none());
        assert!(!panel.paused);

        // 断连下所有命令均失败，且不得把 Disconnected 偷偷改回 Ready/Paused
        assert!(panel.try_set_voltage(3.3).is_err());
        assert!(panel.try_start_output().is_err());
        assert!(panel.try_stop_output().is_err());
        assert!(panel.toggle_pause().is_err());
        assert_eq!(panel.link_state, LinkState::Disconnected);

        // 重连后仍写阻塞，显式只读查询才解除
        panel.record_reconnect();
        assert_eq!(panel.link_state, LinkState::Unknown);
        assert!(panel.write_blocked);
        assert!(panel.try_set_voltage(3.3).is_err());

        panel.refresh_readonly_state(OutputState::Off);
        assert_eq!(panel.link_state, LinkState::Ready);
        assert_eq!(panel.output_state, OutputState::Off);
        assert!(!panel.write_blocked);
    }

    #[test]
    fn selection_stats_matches_independent_oracle_and_handles_edge_timestamps() {
        let mut panel = PowerPanel::default();
        panel.set_selection(3.10, 6.80);
        let s0 = 3.10;
        let s1 = 6.80;
        let st = panel.selection_stats();

        // 独立 oracle 遍历全部样本
        let in_range: Vec<&PowerSample> = panel
            .samples
            .iter()
            .filter(|s| s.t_s >= s0 && s.t_s <= s1)
            .collect();
        assert_eq!(st.sample_count, in_range.len());
        let expected_avg: f32 = (in_range.iter().map(|s| s.avg_ma as f64).sum::<f64>()
            / in_range.len() as f64) as f32;
        let expected_v: f32 = (in_range.iter().map(|s| s.voltage_v as f64).sum::<f64>()
            / in_range.len() as f64) as f32;
        let expected_min = in_range
            .iter()
            .map(|s| s.min_ma)
            .fold(f32::INFINITY, f32::min);
        let expected_max = in_range
            .iter()
            .map(|s| s.max_ma)
            .fold(f32::NEG_INFINITY, f32::max);
        assert!((st.avg_ma - expected_avg).abs() < 1e-4);
        assert!((st.avg_voltage_v - expected_v).abs() < 1e-4);
        assert!((st.min_ma - expected_min).abs() < 1e-4);
        assert!((st.max_ma - expected_max).abs() < 1e-4);

        // 等时间戳：选区不在 5.0 时样本数必须为 0
        let eq_src = SingleSampleSource {
            meta: test_meta(),
            samples: (0..20)
                .map(|_| PowerSample {
                    t_s: 5.0,
                    avg_ma: 10.0,
                    min_ma: 9.0,
                    max_ma: 11.0,
                    voltage_v: 3.3,
                    baseline_ma: None,
                })
                .collect(),
            events: Vec::new(),
            link: LinkState::Ready,
            output: OutputState::On,
        };
        let mut eq_panel = PowerPanel::from_source(&eq_src);
        eq_panel.set_selection(1.0, 2.0);
        eq_panel.sel_start_s = 1.0;
        eq_panel.sel_end_s = 2.0;
        assert_eq!(eq_panel.selection_stats().sample_count, 0);
        eq_panel.sel_start_s = 5.0;
        eq_panel.sel_end_s = 5.0;
        assert_eq!(eq_panel.selection_stats().sample_count, 20);
    }

    #[test]
    fn huge_and_non_finite_timestamps_never_hang_and_format_safely() {
        for bad_t in [1e12_f64, f64::INFINITY, f64::NEG_INFINITY, f64::NAN] {
            let src = SingleSampleSource {
                meta: test_meta(),
                samples: vec![
                    PowerSample {
                        t_s: 0.0,
                        avg_ma: 1.0,
                        min_ma: 1.0,
                        max_ma: 1.0,
                        voltage_v: 3.3,
                        baseline_ma: None,
                    },
                    PowerSample {
                        t_s: bad_t,
                        avg_ma: f32::NAN,
                        min_ma: 1.0,
                        max_ma: f32::INFINITY,
                        voltage_v: f32::NAN,
                        baseline_ma: None,
                    },
                ],
                events: Vec::new(),
                link: LinkState::Ready,
                output: OutputState::On,
            };
            let mut panel = PowerPanel::from_source(&src);
            panel.reset_view();
            let ticks = compute_time_ticks(panel.view_start_s, panel.view_end_s);
            assert!(ticks.len() <= MAX_GRID_TICKS);
            let shape = build_waveform_shape(&panel, 600.0, 300.0, &tokens::dark());
            assert!(!shape.is_empty());
        }
        assert_eq!(format_current(f32::NAN), "—");
        assert_eq!(format_current(f32::INFINITY), "—");
        assert_eq!(compute_time_ticks(0.0, 1e12).len() <= MAX_GRID_TICKS, true);
        assert!(compute_time_ticks(0.0, f64::INFINITY).is_empty());
    }

    #[test]
    fn bucket_downsampling_preserves_odd_index_spike_extremes() {
        let base_src = MockPowerSource::default();
        let mut spike_samples = base_src.samples.clone();
        spike_samples[1].avg_ma = 999.0;
        spike_samples[1].max_ma = 1000.0;
        spike_samples[3].min_ma = 0.001;
        let spike_src = SingleSampleSource {
            meta: base_src.meta.clone(),
            samples: spike_samples,
            events: Vec::new(),
            link: LinkState::Ready,
            output: OutputState::On,
        };
        let mut p_base = PowerPanel::from_source(&base_src);
        let p_spike = PowerPanel::from_source(&spike_src);
        let t = tokens::dark();
        let b_base = aggregate_buckets(&p_base.samples.make_contiguous().to_vec(), true, 0.0, 10.0, 360.0);
        let b_spike = aggregate_buckets(&spike_src.samples, true, 0.0, 10.0, 360.0);
        let max_base = b_base.iter().map(|b| b.max_ma).fold(0.0_f32, f32::max);
        let max_spike = b_spike.iter().map(|b| b.max_ma).fold(0.0_f32, f32::max);
        let min_spike = b_spike.iter().map(|b| b.min_ma).fold(f32::INFINITY, f32::min);
        assert!((max_base - 46.50).abs() < 1e-2, "奇数索引 345 的 46.5mA 尖峰必须保留");
        assert!((max_spike - 1000.0).abs() < 1e-2, "奇数索引 1 的 1000mA 尖峰必须保留");
        assert!((min_spike - 0.001).abs() < 1e-4, "奇数索引 3 的 0.001mA 下界谷值必须保留");
        for b in &b_spike {
            let avg = (b.avg_sum / b.avg_count.max(1) as f64) as f32;
            assert!(b.min_ma <= avg + 1e-3, "桶 min={} 不得高于 avg={}", b.min_ma, avg);
            assert!(b.max_ma >= avg - 1e-3, "桶 max={} 不得低于 avg={}", b.max_ma, avg);
        }

        // 独立逐桶 oracle：逐桶校验 x、min、max、avg_sum/avg_count、volt、baseline，
        // 直接钉住 avg_sum 误累加 max_ma（或任何字段错位）的变异。
        #[derive(Clone, Copy)]
        struct Oracle {
            x: f32,
            min_ma: f32,
            max_ma: f32,
            avg_sum: f64,
            avg_count: usize,
            volt_sum: f64,
            volt_count: usize,
            base_sum: f64,
            base_count: usize,
        }
        let oracle = |samples: &[PowerSample],
                      monotonic: bool,
                      view_start: f64,
                      view_end: f64,
                      plot_w: f32|
         -> Vec<Oracle> {
            let max_buckets = (plot_w.round() as usize).clamp(40, 600);
            let span = view_end - view_start;
            let mut out: Vec<Option<Oracle>> = vec![None; max_buckets];
            for smp in samples {
                if monotonic && (smp.t_s < view_start || smp.t_s > view_end) {
                    continue;
                }
                if !monotonic && (smp.t_s < view_start || smp.t_s > view_end) {
                    continue;
                }
                if !smp.t_s.is_finite()
                    || !smp.avg_ma.is_finite()
                    || !smp.min_ma.is_finite()
                    || !smp.max_ma.is_finite()
                {
                    continue;
                }
                let ratio = ((smp.t_s - view_start) / span).clamp(0.0, 1.0);
                let bi = ((ratio * (max_buckets - 1) as f64).round() as usize).min(max_buckets - 1);
                let x = (bi as f32 / (max_buckets.saturating_sub(1).max(1) as f32)) * plot_w;
                let e = out[bi].get_or_insert(Oracle {
                    x,
                    min_ma: smp.min_ma,
                    max_ma: smp.max_ma,
                    avg_sum: 0.0,
                    avg_count: 0,
                    volt_sum: 0.0,
                    volt_count: 0,
                    base_sum: 0.0,
                    base_count: 0,
                });
                e.min_ma = e.min_ma.min(smp.min_ma);
                e.max_ma = e.max_ma.max(smp.max_ma);
                e.avg_sum += smp.avg_ma as f64;
                e.avg_count += 1;
                if smp.voltage_v.is_finite() {
                    e.volt_sum += smp.voltage_v as f64;
                    e.volt_count += 1;
                }
                if let Some(bm) = smp.baseline_ma.filter(|b| b.is_finite()) {
                    e.base_sum += bm as f64;
                    e.base_count += 1;
                }
            }
            out.into_iter().flatten().collect()
        };
        let mut saw_avg_ne_max = false;
        for w in [40.0_f32, 243.0, 360.0, 471.0, 704.0, 960.0] {
            for monotonic in [false, true] {
                let got = aggregate_buckets(&spike_src.samples, monotonic, 0.0, 10.0, w);
                let exp = oracle(&spike_src.samples, monotonic, 0.0, 10.0, w);
                assert_eq!(got.len(), exp.len(), "w={w} monotonic={monotonic}: 桶数量必须一致");
                for (g, e) in got.iter().zip(exp.iter()) {
                    assert!((g.x - e.x).abs() < 1e-4, "w={w}: x={} exp={}", g.x, e.x);
                    assert!((g.min_ma - e.min_ma).abs() < 1e-5, "w={w}: min={} exp={}", g.min_ma, e.min_ma);
                    assert!((g.max_ma - e.max_ma).abs() < 1e-5, "w={w}: max={} exp={}", g.max_ma, e.max_ma);
                    assert_eq!(g.avg_count, e.avg_count, "w={w}: avg_count");
                    assert!((g.avg_sum - e.avg_sum).abs() < 1e-6, "w={w}: avg_sum={} exp={}", g.avg_sum, e.avg_sum);
                    let got_avg = (g.avg_sum / g.avg_count.max(1) as f64) as f32;
                    let exp_avg = (e.avg_sum / e.avg_count.max(1) as f64) as f32;
                    assert!((got_avg - exp_avg).abs() < 1e-4, "w={w}: avg={got_avg} exp={exp_avg}");
                    if (got_avg - g.max_ma).abs() > 0.5 {
                        saw_avg_ne_max = true;
                    }
                    assert_eq!(g.volt_count, e.volt_count, "w={w}: volt_count");
                    assert!((g.volt_sum - e.volt_sum).abs() < 1e-5, "w={w}: volt_sum");
                    assert_eq!(g.base_count, e.base_count, "w={w}: base_count");
                    assert!((g.base_sum - e.base_sum).abs() < 1e-5, "w={w}: base_sum");
                }
            }
        }
        assert!(saw_avg_ne_max, "oracle 数据必须存在 avg 与 max 显著不同的桶，才能拦截 avg_sum 错累加 max");

        let s_base = build_waveform_shape(&p_base, 360.0, 200.0, &t);
        let s_spike = build_waveform_shape(&p_spike, 360.0, 200.0, &t);
        assert_ne!(s_base.retained_bytes(), s_spike.retained_bytes());
    }

    #[test]
    fn shape_toggles_change_actual_geometry_and_pointer_mapping_uses_real_width() {
        let mut p = PowerPanel::default();
        let t = tokens::dark();
        p.show_voltage = false;
        p.show_baseline = false;
        let s_only_i = build_waveform_shape(&p, 800.0, 320.0, &t);
        p.show_voltage = true;
        let s_i_v = build_waveform_shape(&p, 800.0, 320.0, &t);
        p.show_baseline = true;
        let s_all = build_waveform_shape(&p, 800.0, 320.0, &t);
        assert!(s_i_v.retained_bytes() > s_only_i.retained_bytes(), "电压开关必须真正改变几何");
        assert!(s_all.retained_bytes() > s_i_v.retained_bytes(), "基线开关必须真正改变几何");

        // 真实宽度映射往返：75% 处必须对应 75% 视口时间
        let span = p.view_end_s - p.view_start_s;
        for w in [320.0_f32, 471.0, 704.0, 960.0] {
            let t75 = p.x_to_time(w * 0.75, w);
            assert!((t75 - (p.view_start_s + span * 0.75)).abs() < 1e-3);
        }
    }

    #[test]
    fn ring_caps_bound_samples_and_audit_events() {
        let mut panel = PowerPanel::default();
        for i in 0..(MAX_AUDIT_EVENTS + 50) {
            panel.append_audit(AuditActor::Human, AuditKind::Marker, Some(1.0), format!("标点 {i}"));
        }
        assert_eq!(panel.audit_events.len(), MAX_AUDIT_EVENTS);

        let src = SingleSampleSource {
            meta: test_meta(),
            samples: (0..(MAX_SAMPLES + 128))
                .map(|i| PowerSample {
                    t_s: i as f64 * 0.001,
                    avg_ma: 1.0,
                    min_ma: 1.0,
                    max_ma: 1.0,
                    voltage_v: 3.3,
                    baseline_ma: None,
                })
                .collect(),
            events: Vec::new(),
            link: LinkState::Ready,
            output: OutputState::On,
        };
        panel.refresh_from_source(&src);
        assert_eq!(panel.samples.len(), MAX_SAMPLES);
    }

    fn render_rt(s: State, w: f32, h: f32) -> rune::Runtime<State> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt
    }

    fn rect_of(els: &[rune::ElementInfo], key: &str) -> [f32; 4] {
        els.iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing element key={key}"))
            .rect
    }

    fn info_of<'a>(els: &'a [rune::ElementInfo], key: &str) -> &'a rune::ElementInfo {
        els.iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing element key={key}"))
    }

    fn assert_rect_inside(tag: &str, key: &str, r: [f32; 4], pane: [f32; 4]) {
        assert!(
            r[0] >= pane[0] - 0.5
                && r[1] >= pane[1] - 0.5
                && r[0] + r[2] <= pane[0] + pane[2] + 0.5
                && r[1] + r[3] <= pane[1] + pane[3] + 0.5,
            "{tag}: {key} rect={r:?} overflows pane={pane:?}"
        );
    }

    fn assert_visible_both_axes(tag: &str, key: &str, info: &rune::ElementInfo) {
        let (r, v) = (info.rect, info.visible);
        assert!(
            r[2] > 0.5 && r[3] > 0.5,
            "{tag}: {key} collapsed rect={r:?}"
        );
        assert!(
            v[2] > 0.5 && v[3] > 0.5,
            "{tag}: {key} zero visible axis visible={v:?} rect={r:?}"
        );
        assert!(
            v[2] >= r[2] - 1.0 && v[3] >= r[3] - 1.0,
            "{tag}: {key} clipped visible={v:?} rect={r:?}"
        );
    }

    fn render_app_rt(s: State, w: f32, h: f32) -> rune::Runtime<State> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let spec = rune::AppSpec::<State> {
            on_key: Some(crate::escape_dropdown),
            ..rune::AppSpec::new(
                "skylight-power-test",
                (w, h),
                State::default,
                crate::display::view,
            )
        };
        let mut rt = rune::App::new(spec).headless_runtime((w, h), rune::Env::new(true, 1.0));
        rt.state = s;
        rt.frame(0.0);
        rt
    }

    fn test_session(id: &str, name: &str, path: &str, kind: &str) -> crate::host_source::SessionInfo {
        crate::host_source::SessionInfo {
            id: id.into(),
            name: name.into(),
            path: path.into(),
            baud: 115200,
            project: String::new(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: kind.into(),
            state: "connected".into(),
            presence: String::new(),
            active: false,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: String::new(),
            agent: String::new(),
            opened_at: 0.0,
            data_bits: 8,
            parity: "none".into(),
            stop_bits: 1,
            flow: "none".into(),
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

    fn split_state(vertical: bool) -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        let power_id = "power-1".to_string();
        let serial_id = "serial-1".to_string();
        s.host_sessions = vec![
            test_session(&power_id, "9.6V 功耗观测", "COM15", "power"),
            test_session(&serial_id, "启动与休眠日志", "COM23", "serial"),
        ];
        s.host_tabs = vec![power_id.clone(), serial_id.clone()];
        s.host_selected = Some(power_id.clone());
        s.power.bound_session_id = Some(power_id);
        s.host_buffers.insert(
            serial_id.clone(),
            crate::SessionBuffer {
                lines: VecDeque::from([crate::LogLine::new(
                    1,
                    "[3.45s] UART2 tx done".to_string(),
                )]),
                next_seq: 2,
                lines_revision: 1,
                ..Default::default()
            },
        );
        crate::host_adapter::host_toggle_split(&mut s);
        if vertical {
            crate::host_adapter::host_toggle_split(&mut s);
        }
        s
    }

    #[test]
    fn offscreen_layout_bounds_fixed_bars_no_overlap_and_locked_stop_visible() {
        let action_keys = [
            "power-scale-toggle",
            "power-volt-toggle",
            "power-baseline-toggle",
            "power-rate-toggle",
            "power-observe-toggle",
            "power-pause-toggle",
            "power-reset-view",
            "power-stop-output",
            "power-lock-pill",
        ];
        let notice_text = "只读锁已开启，已拒绝写命令";

        // 真实子矩形双轴断言辅助：控件/固定栏/audit 行/pane 内全部区域 + 与 serial 不重叠。
        let assert_layout = |els: &[rune::ElementInfo],
                             pane: [f32; 4],
                             serial: Option<[f32; 4]>,
                             vertical: bool,
                             observe: bool,
                             mode: &str,
                             tag: &str| {
            // 1) 任何带 power-* key 的元素 rect 都不得越出 power pane（marker chip 在横向滚动
            //    视口内可位于滚动内容坐标，单列校验其滚动容器即可）。
            for info in els.iter().filter(|e| {
                !e.exiting
                    && e.key
                        .as_deref()
                        .is_some_and(|k| k.starts_with("power-") && !k.starts_with("power-marker-"))
            }) {
                let key = info.key.as_deref().unwrap();
                assert_rect_inside(tag, key, info.rect, pane);
            }
            // 2) 9 个交互控件 + 固定栏/按钮双轴完整可见。
            let mut critical: Vec<&str> = action_keys.to_vec();
            critical.extend([
                "power-header",
                "power-pane-actions",
                "power-wave-stage",
                "power-waveform-viewport",
                "power-axis-left",
                "power-axis-bottom",
                "power-marker-strip",
                "power-audit-trail",
                "power-bottom-bar",
                "power-pin-marker",
                "power-copy-summary",
            ]);
            if observe {
                critical.extend(["power-obs-block", "power-obs-summary", "power-obs-firmware"]);
            }
            match mode {
                "unlocked" => critical.extend([
                    "power-control-bar",
                    "power-voltage-input",
                    "power-apply-voltage",
                    "power-start-output",
                    "power-relock",
                ]),
                "confirm" => critical.extend([
                    "power-unlock-confirm",
                    "power-unlock-confirm-text",
                    "power-unlock-confirm-btn",
                    "power-unlock-cancel-btn",
                ]),
                _ => {}
            }
            for key in critical {
                let info = info_of(els, key);
                assert_visible_both_axes(tag, key, info);
                assert_rect_inside(tag, key, info.rect, pane);
            }
            for key in action_keys {
                let r = rect_of(els, key);
                assert!(
                    r[2] >= 18.0 && r[3] >= 18.0,
                    "{tag}: control {key} collapsed rect={r:?}"
                );
            }
            let rules = [
                ("power-pane-actions", 34.0),
                ("power-bottom-bar", 36.0),
                ("power-pin-marker", 24.0),
                ("power-copy-summary", 24.0),
                ("power-wave-stage", STAGE_MIN_H),
            ];
            for (key, min_h) in rules {
                let info = info_of(els, key);
                assert!(
                    info.rect[3] >= min_h - 1.0,
                    "{tag}: {key} height={} < {min_h}",
                    info.rect[3]
                );
                if key == "power-pane-actions" || key == "power-bottom-bar" {
                    assert!(
                        (info.rect[3] - min_h).abs() <= 1.0,
                        "{tag}: {key} fixed height={} expected {min_h}",
                        info.rect[3]
                    );
                }
            }
            let bottom = info_of(els, "power-bottom-bar");
            assert!(
                bottom.visible[3] >= bottom.rect[3] - 1.0 && bottom.visible[3] >= 35.0,
                "{tag}: bottom bar visible={:?} rect={:?}",
                bottom.visible,
                bottom.rect
            );
            // 3) audit 保留 3 行且逐行双轴可见、rect 在 pane 内。
            let audit_rows: Vec<&rune::ElementInfo> = els
                .iter()
                .filter(|e| {
                    !e.exiting
                        && e.key
                            .as_deref()
                            .is_some_and(|k| k.starts_with("power-audit-row-"))
                })
                .collect();
            assert!(
                audit_rows.len() >= 3,
                "{tag}: audit trail must show >=3 rows, got {}",
                audit_rows.len()
            );
            for row in &audit_rows {
                assert_visible_both_axes(tag, row.key.as_deref().unwrap(), row);
                assert_rect_inside(tag, row.key.as_deref().unwrap(), row.rect, pane);
                assert!(
                    row.visible[3] >= 14.0,
                    "{tag}: audit row {} visible height={}",
                    row.key.as_deref().unwrap(),
                    row.visible[3]
                );
            }
            let audit = info_of(els, "power-audit-trail");
            assert!(
                audit.rect[3] >= 3.0 * 14.0,
                "{tag}: audit trail too short: {}",
                audit.rect[3]
            );
            // 4) 纵向固定区顺序无重叠（header/banner/control/actions/obs/stage/audit/bottom）。
            let stage = rect_of(els, "power-wave-stage");
            let header_r = rect_of(els, "power-header");
            let mut prev_bottom = header_r[1] + header_r[3];
            if mode == "confirm" {
                let r = rect_of(els, "power-unlock-confirm");
                assert!(
                    prev_bottom <= r[1] + 0.5,
                    "{tag}: header bottom {prev_bottom} overlaps unlock confirm top {}",
                    r[1]
                );
                prev_bottom = r[1] + r[3];
            } else if mode == "unlocked" {
                let r = rect_of(els, "power-control-bar");
                assert!(
                    prev_bottom <= r[1] + 0.5,
                    "{tag}: header bottom {prev_bottom} overlaps control bar top {}",
                    r[1]
                );
                prev_bottom = r[1] + r[3];
            }
            let actions_r = rect_of(els, "power-pane-actions");
            assert!(
                prev_bottom <= actions_r[1] + 0.5,
                "{tag}: banner/header bottom {prev_bottom} overlaps actions top {}",
                actions_r[1]
            );
            prev_bottom = actions_r[1] + actions_r[3];
            if observe {
                let o = rect_of(els, "power-obs-block");
                assert!(
                    prev_bottom <= o[1] + 0.5,
                    "{tag}: actions bottom {prev_bottom} overlaps observe top {}",
                    o[1]
                );
                assert!(
                    o[3] >= OBSERVE_COMPACT_H - 1.0 || !vertical,
                    "{tag}: observe block collapsed h={}",
                    o[3]
                );
                prev_bottom = o[1] + o[3];
            }
            assert!(
                prev_bottom <= stage[1] + 0.5,
                "{tag}: observe/actions bottom {prev_bottom} overlaps stage top {}",
                stage[1]
            );
            assert!(
                stage[1] + stage[3] <= audit.rect[1] + 0.5,
                "{tag}: stage bottom {} overlaps audit top {}",
                stage[1] + stage[3],
                audit.rect[1]
            );
            assert!(
                audit.rect[1] + audit.rect[3] <= bottom.rect[1] + 0.5,
                "{tag}: audit bottom {} overlaps bottom bar top {}",
                audit.rect[1] + audit.rect[3],
                bottom.rect[1]
            );
            assert!(
                bottom.rect[1] + bottom.rect[3] <= pane[1] + pane[3] + 0.5,
                "{tag}: bottom bar {bottom:?} overflows pane bottom {}",
                pane[1] + pane[3]
            );
            if observe && vertical {
                let summary = info_of(els, "power-obs-summary");
                assert!(
                    summary.text.as_deref().is_some_and(|t| t.starts_with("只读观测")),
                    "{tag}: compact observe summary text missing"
                );
                assert!(
                    !summary.text_cut,
                    "{tag}: compact observe summary truncated rect={:?}",
                    summary.rect
                );
            }
            // 5) 与 serial pane 真矩形不重叠。
            if let Some(sp) = serial {
                if vertical {
                    for key in ["power-header", "power-obs-block", "power-wave-stage", "power-audit-trail", "power-bottom-bar"] {
                        if key == "power-obs-block" && !observe {
                            continue;
                        }
                        let r = rect_of(els, key);
                        assert!(
                            r[1] + r[3] <= sp[1] + 0.5,
                            "{tag}: {key} rect={r:?} overlaps serial={sp:?}"
                        );
                    }
                    assert!(
                        pane[1] + pane[3] <= sp[1] + 0.5,
                        "{tag}: power pane={pane:?} overlaps serial={sp:?}"
                    );
                } else {
                    assert!(
                        pane[0] + pane[2] <= sp[0] + 0.5,
                        "{tag}: power pane={pane:?} overlaps serial={sp:?}"
                    );
                }
            }
            // 6) notice 必须完整可见（无截断），窄分栏走第二行但仍在此断言。
            let notice = info_of(els, "power-notice");
            assert_eq!(notice.text.as_deref(), Some(notice_text));
            assert!(
                !notice.text_cut,
                "{tag}: power-notice truncated rect={:?}",
                notice.rect
            );
            assert_visible_both_axes(tag, "power-notice", notice);
            assert_rect_inside(tag, "power-notice", notice.rect, pane);
            // 7) 解锁确认长文案不得截断。
            if mode == "confirm" {
                let confirm = info_of(els, "power-unlock-confirm-text");
                assert_eq!(confirm.text.as_deref(), Some(UNLOCK_CONFIRM_TEXT));
                assert!(
                    !confirm.text_cut,
                    "{tag}: unlock confirm text truncated rect={:?} visible={:?}",
                    confirm.rect,
                    confirm.visible
                );
            }
        };

        // 1) 1280x820 单栏：34/36 固定高、78–80% 主波形区、所有按钮可见、status_notice 可见
        let mut s = State::default();
        s.host_mode = false;
        s.scene = crate::Scene::PowerAnalyzer;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        s.power.status_notice = Some("NOTICE_VISIBLE_TEST".into());
        let rt = render_rt(s, 1280.0, 820.0);
        let els = rt.elements();
        let pane = rect_of(&els, "power-pane");
        let actions = rect_of(&els, "power-pane-actions");
        let bottom = rect_of(&els, "power-bottom-bar");
        let stage = rect_of(&els, "power-wave-stage");
        let vp = rect_of(&els, "power-waveform-viewport");
        let notice = info_of(&els, "power-notice");
        assert_eq!(notice.text.as_deref(), Some("NOTICE_VISIBLE_TEST"));
        assert!((actions[3] - 34.0).abs() <= 1.0, "actions 高={}", actions[3]);
        assert!((bottom[3] - 36.0).abs() <= 1.0, "bottom 高={}", bottom[3]);
        assert!(
            stage[3] / pane[3] >= 0.78,
            "1280x820 stage 占比需>=78%: {}/{} ({:.1}%)",
            stage[3],
            pane[3],
            stage[3] / pane[3] * 100.0
        );
        assert!(
            vp[3] / pane[3] >= 0.76,
            "1280x820 viewport 占比过低: {}/{} ({:.1}%)",
            vp[3],
            pane[3],
            vp[3] / pane[3] * 100.0
        );
        assert!(bottom[1] + bottom[3] <= pane[1] + pane[3] + 1.0);
        for key in action_keys {
            let info = info_of(&els, key);
            assert_visible_both_axes("1280x820 single", key, info);
            assert_rect_inside("1280x820 single", key, info.rect, pane);
        }
        assert_visible_both_axes("1280x820 single", "power-bottom-bar", info_of(&els, "power-bottom-bar"));
        assert_visible_both_axes("1280x820 single", "power-pin-marker", info_of(&els, "power-pin-marker"));
        assert_visible_both_axes("1280x820 single", "power-copy-summary", info_of(&els, "power-copy-summary"));

        // 2) 1024x640 单栏：固定高、无溢出、所有按钮可见、3 行审计
        let mut s_min = State::default();
        s_min.host_mode = false;
        s_min.scene = crate::Scene::PowerAnalyzerLight;
        s_min.dark = false;
        s_min.appearance_choice = crate::theme::MODE_LIGHT;
        s_min.selected = true;
        s_min.tab_open = true;
        let rt_min = render_rt(s_min, 1024.0, 640.0);
        let els_min = rt_min.elements();
        let pane_min = rect_of(&els_min, "power-pane");
        let act_min = rect_of(&els_min, "power-pane-actions");
        let bot_min = rect_of(&els_min, "power-bottom-bar");
        assert!((act_min[3] - 34.0).abs() <= 1.0);
        assert!((bot_min[3] - 36.0).abs() <= 1.0);
        for key in action_keys {
            let info = info_of(&els_min, key);
            assert_visible_both_axes("1024x640 single", key, info);
            assert_rect_inside("1024x640 single", key, info.rect, pane_min);
        }

        // 3) 横向/纵向分栏 × 观测抽屉开/关 × 锁定/解锁确认/已解锁 × 1024x640/1280x820：
        //    真双轴可见、pane 内、固定区互不重叠、与 serial 不重叠、3 行 audit 完整。
        for (w, h, vert) in [
            (1280.0, 820.0, false),
            (1024.0, 640.0, false),
            (1280.0, 820.0, true),
            (1024.0, 640.0, true),
        ] {
            for observe in [false, true] {
                for mode in ["locked", "confirm", "unlocked"] {
                    let mut st = split_state(vert);
                    if observe {
                        st.power.toggle_observe();
                        assert!(st.power.observe_open);
                    }
                    match mode {
                        "confirm" => st.power.request_unlock(),
                        "unlocked" => {
                            st.power.request_unlock();
                            assert!(st.power.confirm_unlock().is_ok());
                        }
                        _ => {}
                    }
                    st.power.status_notice = Some(notice_text.into());
                    let rt_sp = render_rt(st, w, h);
                    let els_sp = rt_sp.elements();
                    let pp = rect_of(&els_sp, "power-pane");
                    let sp = rect_of(&els_sp, "split-pane-serial-1");
                    let tag = format!("{w}x{h} vert={vert} obs={observe} mode={mode}");
                    assert_layout(&els_sp, pp, Some(sp), vert, observe, mode, &tag);
                    if vert {
                        let bot = rect_of(&els_sp, "power-bottom-bar");
                        assert!(
                            bot[1] + bot[3] <= sp[1] + 0.5,
                            "{tag}: 纵向分栏 bottom({bot:?}) 不得遮挡 serial({sp:?})"
                        );
                    } else {
                        assert!(
                            pp[0] + pp[2] <= sp[0] + 0.5,
                            "{tag}: 横向分栏 power({pp:?}) 不得溢出到 serial({sp:?})"
                        );
                    }
                    // 窄横向分栏 notice 应为独立第二行（完整可见），不挤占主行。
                    if !vert {
                        let header = info_of(&els_sp, "power-header");
                        assert!(
                            header.rect[3] >= 26.0 + 18.0 - 1.0,
                            "{tag}: narrow notice row missing header_h={}",
                            header.rect[3]
                        );
                        let notice_row = info_of(&els_sp, "power-notice-row");
                        assert_visible_both_axes(&tag, "power-notice-row", notice_row);
                    }
                }
            }
        }
    }

    #[test]
    fn split_view_has_unique_element_keys_including_origin_badges() {
        for vert in [false, true] {
            let rt = render_rt(split_state(vert), 1024.0, 640.0);
            let els = rt.elements();
            let mut seen = std::collections::HashSet::new();
            let mut dups = Vec::new();
            for e in els.iter().filter(|e| !e.exiting) {
                if let Some(k) = e.key.as_deref() {
                    if !seen.insert(k.to_string()) {
                        dups.push(k.to_string());
                    }
                }
            }
            dups.sort();
            dups.dedup();
            assert!(
                dups.is_empty(),
                "vert={vert}: split view has duplicate element keys: {dups:?}"
            );
        }
    }

    #[test]
    fn serial_row_click_syncs_power_marker_via_ui_handler() {
        let mut rt = render_rt(split_state(false), 1280.0, 820.0);
        assert_eq!(rt.state.power.linked_serial_session_id, None);
        assert_eq!(rt.state.power.linked_serial_marker_t, None);
        rt.try_click("split-line-serial-1-0")
            .expect("串口分栏行必须可真实点击");
        rt.frame(0.016);
        assert_eq!(
            rt.state.power.linked_serial_session_id.as_deref(),
            Some("serial-1")
        );
        assert_eq!(rt.state.power.linked_serial_marker_t, Some(3.45));
    }

    #[test]
    fn runtime_pointer_drag_wheel_and_escape_use_real_viewport_geometry() {
        let mut s = State::default();
        s.host_mode = false;
        s.scene = crate::Scene::PowerAnalyzer;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        let mut rt = render_app_rt(s, 1280.0, 820.0);
        let vp = rect_of(&rt.elements(), "power-waveform-viewport");
        let y_mid = vp[1] + vp[3] * 0.5;
        let x25 = vp[0] + vp[2] * 0.25;
        let x75 = vp[0] + vp[2] * 0.75;
        let (lo, hi) = rt.state.power.data_time_bounds();
        let span = hi - lo;

        // 指针移动到真实 75% 处必须映射为精确 0.75*span（杀死硬编码 760 宽度变异）
        rt.pointer_move(x75, y_mid);
        rt.frame(0.016);
        let ht = rt.state.power.hover_t_s.expect("hover_t_s 应被写入");
        assert!((ht - (lo + span * 0.75)).abs() < 0.05, "ht={ht}");

        // 真实拖拽框选 25% -> 75%
        rt.pointer_down(x25, y_mid);
        rt.frame(0.016);
        rt.pointer_move(x75, y_mid);
        rt.frame(0.016);
        rt.pointer_up(x75, y_mid);
        rt.frame(0.016);
        assert!(
            (rt.state.power.sel_start_s - (lo + span * 0.25)).abs() < 0.05,
            "sel_start_s={} expected={}",
            rt.state.power.sel_start_s,
            lo + span * 0.25
        );
        assert!(
            (rt.state.power.sel_end_s - (lo + span * 0.75)).abs() < 0.05,
            "sel_end_s={} expected={}",
            rt.state.power.sel_end_s,
            lo + span * 0.75
        );

        // 滚轮缩放
        rt.pointer_move(x75, y_mid);
        rt.frame(1.0 / 60.0);
        let before_span = rt.state.power.view_end_s - rt.state.power.view_start_s;
        let _ = rt.wheel_event(WheelEvent::new(0.0, -120.0).at(x75, y_mid));
        rt.frame(1.0 / 60.0);
        let after_span = rt.state.power.view_end_s - rt.state.power.view_start_s;
        assert!(
            (after_span / before_span - 0.72).abs() < 0.05,
            "before={before_span} after={after_span}"
        );

        // 锁定态点击解锁 -> 经真实 Runtime Key::Escape（AppSpec::on_key=escape_dropdown）取消
        rt.try_click("power-lock-pill").expect("lock pill 可点击");
        assert!(rt.state.power.unlock_confirm_open);
        rt.key(rune::KeyEvent { key: rune::Key::Escape, mods: rune::Mods::NONE });
        rt.frame(1.0 / 60.0);
        assert!(
            !rt.state.power.unlock_confirm_open,
            "Runtime Key::Escape 必须经 AppSpec::on_key 取消解锁确认"
        );
        assert!(rt.state.power.locked);
    }

    #[test]
    fn stop_output_button_ui_path_works_while_locked_and_unlocked() {
        let mut s = State::default();
        s.host_mode = false;
        s.scene = crate::Scene::PowerAnalyzer;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        let mut rt = render_rt(s, 1024.0, 640.0);
        assert!(rt.state.power.locked);
        assert_eq!(rt.state.power.output_state, OutputState::On);

        // 锁定态真实点击 header 停止输出按钮必须下发 fail-safe 停止（0x5F）且保持只读锁。
        rt.try_click("power-stop-output")
            .expect("锁定态 power-stop-output 必须可真实点击");
        rt.frame(1.0 / 60.0);
        assert_eq!(
            rt.state.power.output_state,
            OutputState::Off,
            "锁定态点击停止按钮必须把输出置为 Off"
        );
        assert!(rt.state.power.locked, "停止输出后仍保持只读锁");

        // 解锁确认 -> 启动输出 -> 解锁态停止输出，全部经真实 UI 控件路径。
        rt.try_click("power-lock-pill").expect("lock pill 可点击");
        assert!(rt.state.power.unlock_confirm_open);
        rt.try_click("power-unlock-confirm-btn")
            .expect("确认解锁按钮可点击");
        rt.frame(1.0 / 60.0);
        assert!(!rt.state.power.locked);
        rt.try_click("power-start-output")
            .expect("解锁态启动输出按钮可点击");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.power.output_state, OutputState::On);
        rt.try_click("power-stop-output")
            .expect("解锁态 power-stop-output 可点击");
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.power.output_state, OutputState::Off);
        assert!(!rt.state.power.locked);
    }

    #[test]
    fn marker_strip_horizontal_wheel_scrolls_without_zooming_plot() {
        // 1024x640 横分栏（最窄 power pane）下：默认 5 marker 与 16 marker 均需
        // 支持横向滚轮滚动，把最右 marker 带入可见区并可真实点击；横向滚轮不得缩放波形。
        for (extra, last_idx) in [(0_usize, 4_usize), (11_usize, 15_usize)] {
            let mut s = split_state(false);
            for i in 0..extra {
                s.power.append_audit(
                    AuditActor::Human,
                    AuditKind::Marker,
                    Some(0.6 + i as f64 * 0.45),
                    format!("追加标点 {i}"),
                );
            }
            let mut rt = render_rt(s, 1024.0, 640.0);
            let els = rt.elements();
            let strip = info_of(&els, "power-marker-strip");
            assert_eq!(
                strip.scroll_axes,
                [true, false],
                "marker strip 必须启用横向滚动 scroll_x()"
            );
            let (max_x, _) = rt.scroll_max_f64("power-marker-strip").unwrap_or((0.0, 0.0));
            assert!(
                max_x > 1.0,
                "markers={} 在窄横分栏必须产生横向溢出 max_x={max_x}",
                extra + 5
            );
            let (cx, cy) = (
                strip.rect[0] + strip.rect[2] * 0.5,
                strip.rect[1] + strip.rect[3] * 0.5,
            );
            let span_before = rt.state.power.view_end_s - rt.state.power.view_start_s;
            // 横向滚轮（触控板/横向滚轮 dx 主导、dy=0）优先滚动 marker strip。
            rt.wheel_event(WheelEvent::new(-10000.0, 0.0).at(cx, cy));
            for _ in 0..24 {
                rt.frame(1.0 / 60.0);
            }
            let (offset_x, _) = rt
                .scroll_offset_f64("power-marker-strip")
                .expect("marker strip 必须有滚动偏移状态");
            assert!(
                offset_x > 1.0,
                "横向滚轮必须真正滚动 marker strip 而不是被父级 on_wheel 吞掉: offset_x={offset_x}"
            );
            assert!(
                offset_x >= max_x - 1.0,
                "应能滚动到最右端: offset_x={offset_x} max_x={max_x}"
            );
            let span_after = rt.state.power.view_end_s - rt.state.power.view_start_s;
            assert!(
                (span_after - span_before).abs() < 1e-6,
                "strip 横向滚轮不得缩放波形: before={span_before} after={span_after}"
            );
            let last_key = format!("power-marker-{last_idx}");
            let els2 = rt.elements();
            let last = info_of(&els2, &last_key);
            assert!(
                last.visible[2] > 1.0 && last.visible[3] > 1.0,
                "{last_key} 滚动后必须进入可见区 visible={:?} rect={:?}",
                last.visible,
                last.rect
            );
            rt.try_click(&last_key)
                .expect("滚动后最后 marker 必须可真实点击");
            rt.frame(1.0 / 60.0);
            assert_eq!(
                rt.state.power.active_audit_idx,
                Some(last_idx),
                "点击最后 marker 必须聚焦对应审计事件"
            );
        }

        // 竖直滚轮落在 strip 上时仍走 plot 缩放（纵向/横向路由互不冲突）。
        let mut rt = render_rt(split_state(false), 1024.0, 640.0);
        let els = rt.elements();
        let vp = rect_of(&els, "power-waveform-viewport");
        let strip = rect_of(&els, "power-marker-strip");
        let before = rt.state.power.view_end_s - rt.state.power.view_start_s;
        let _ = rt.wheel_event(
            WheelEvent::new(0.0, -120.0).at(vp[0] + vp[2] * 0.5, strip[1] + strip[3] * 0.5),
        );
        rt.frame(1.0 / 60.0);
        let after = rt.state.power.view_end_s - rt.state.power.view_start_s;
        assert!(
            (after / before - 0.72).abs() < 0.05,
            "竖直滚轮在 strip 上仍应缩放波形: before={before} after={after}"
        );
    }

    #[test]
    fn pause_checks_write_blocked_and_rate_and_hhmmss_edge_cases() {
        let mut p = PowerPanel::default();
        p.link_state = LinkState::Ready;
        p.write_blocked = true;
        assert!(p.toggle_pause().is_err(), "write_blocked 时禁止切换暂停");
        p.write_blocked = false;
        assert_eq!(p.toggle_pause(), Ok(true));

        // 非预设速率 50Hz 下一次应升至 100Hz，而不是跳到 1000Hz
        p.sample_rate_hz = 50;
        p.request_unlock();
        assert!(p.confirm_unlock().is_ok());
        assert_eq!(p.try_cycle_sample_rate(), Ok(100));

        // parse_hhmmss_secs 对 u64::MAX 安全返回 None 不溢出
        assert_eq!(parse_hhmmss_secs(&format!("{}:00:00", u64::MAX)), None);
        assert_eq!(parse_hhmmss_secs("16:48:07"), Some(16 * 3600 + 48 * 60 + 7));
    }
}
