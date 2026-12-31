//! 低功耗分析仪原生 Rune 视图（方案 2）。
//!
//! - 纯 UI 与离屏可测状态机：不访问真实串口/设备/探针，不改后端协议与生产值。
//! - 通过 [`PowerDataSource`] 抽象数据源（当前由 [`MockPowerSource`] 提供确定性假数据，
//!   后端契约确定后直接替换实现即可）。
//! - 底部 3–4 行操作留痕流仅记录纯事实事件（Agent/人工启停、改压、切采样率、ACK、
//!   断连/重连、缺口/脏包计数、锁定/解锁/拦截与人工标点），不包含任何波形识别或告警算法文案。

use std::cell::Cell;

use rune::{
    Align, Color, Cursor, El, LineCap, Shape, StrokeStyle, TextEdit, WheelEvent, canvas, col, el,
    row, text, text_input,
};

use crate::State;
use crate::tokens;

pub const RATE_OPTIONS_HZ: [u32; 3] = [100, 1000, 10000];
pub const MIN_VOLTAGE_V: f32 = 0.8;
pub const MAX_VOLTAGE_V: f32 = 20.0;
pub const MIN_VIEW_SPAN_S: f64 = 0.25;
pub const AUDIT_VISIBLE_LINES: usize = 4;

const PLOT_PAD_L: f32 = 54.0;
const PLOT_PAD_R: f32 = 48.0;
const PLOT_PAD_T: f32 = 10.0;
const PLOT_PAD_B: f32 = 22.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionState {
    Connected,
    Paused,
    Disconnected,
}

impl ConnectionState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Connected => "已连接",
            Self::Paused => "已暂停",
            Self::Disconnected => "已断连",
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
            Self::Marker => "标点",
            Self::Lock => "上锁",
            Self::Unlock => "解锁",
            Self::Rejected => "拦截",
            Self::Gap => "缺口",
            Self::DirtyPacket => "脏包",
        }
    }
}

/// 单个时间桶/采样点的电流与电压数据（字段口径对齐 COM15 实测报告）。
/// - 电流：int32_LE / 100_000.0 = mA（10 nA/LSB）
/// - 电压：int32_LE / 100.0 = V（精度=0）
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

/// 可替换的数据源接口：后端契约确定后直接实现此 trait 即可接入真实流。
pub trait PowerDataSource {
    fn meta(&self) -> &PowerMeta;
    fn connection(&self) -> ConnectionState;
    fn samples(&self) -> &[PowerSample];
    fn audit_events(&self) -> &[PowerAuditEvent];
    fn gap_count(&self) -> u64;
    fn dirty_packet_count(&self) -> u64;
    fn sample_rate_hz(&self) -> u32;
    fn target_voltage_v(&self) -> f32;
    fn output_enabled(&self) -> bool;
}

/// 实时读数快照。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LiveReadout {
    pub current_ma: f32,
    pub voltage_v: f32,
    pub power_mw: f32,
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
    connection: ConnectionState,
    samples: Vec<PowerSample>,
    audit_events: Vec<PowerAuditEvent>,
    gap_count: u64,
    dirty_packet_count: u64,
    sample_rate_hz: u32,
    target_voltage_v: f32,
    output_enabled: bool,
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
                base = 22.0 + env * 16.2 + r1 * 1.2;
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
                base * (0.07 + r2 * 0.13)
            } else {
                0.004 + r2 * 0.004
            };
            let min_ma = (avg_ma - spread * 0.6).max(0.004);
            let mut max_ma = avg_ma + spread * 0.95;
            if i == 345 {
                max_ma = 38.732;
            }
            let baseline = if (3.95..6.65).contains(&t) {
                (0.0186 + r1 * 0.002).max(0.005)
            } else {
                avg_ma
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
                message: "下发 0x73 一键启动 · 9.60 V · 1000 Hz".into(),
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
            connection: ConnectionState::Connected,
            samples,
            audit_events,
            gap_count: 0,
            dirty_packet_count: 64,
            sample_rate_hz: 1000,
            target_voltage_v: 9.6,
            output_enabled: true,
        }
    }
}

impl PowerDataSource for MockPowerSource {
    fn meta(&self) -> &PowerMeta {
        &self.meta
    }
    fn connection(&self) -> ConnectionState {
        self.connection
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
    fn output_enabled(&self) -> bool {
        self.output_enabled
    }
}

/// 低功耗分析仪面板状态。
pub struct PowerPanel {
    pub meta: PowerMeta,
    pub connection: ConnectionState,
    pub samples: Vec<PowerSample>,
    pub audit_events: Vec<PowerAuditEvent>,
    pub next_audit_seq: u64,
    pub gap_count: u64,
    pub dirty_packet_count: u64,
    pub sample_rate_hz: u32,
    pub target_voltage_v: f32,
    pub voltage_input: TextEdit,
    pub output_enabled: bool,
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
    pub waveform_size: Cell<(f32, f32)>,
    pub active_audit_idx: Option<usize>,
    // 默认只读供电锁（未解锁不能改压/启停/停止输出，解锁需显式确认）
    pub locked: bool,
    pub unlock_confirm_open: bool,
    pub stop_confirm_open: bool,
    pub status_notice: Option<String>,
    // 与分栏串口会话联动
    pub linked_serial_session_id: Option<String>,
    pub linked_serial_marker_t: Option<f64>,
}

impl Default for PowerPanel {
    fn default() -> Self {
        Self::from_source(&MockPowerSource::default())
    }
}

impl PowerPanel {
    pub fn from_source(source: &dyn PowerDataSource) -> Self {
        let samples = source.samples().to_vec();
        let total = samples
            .last()
            .map_or(10.0, |s| s.t_s.max(MIN_VIEW_SPAN_S));
        let audit_events = source.audit_events().to_vec();
        let next_audit_seq = audit_events.iter().map(|e| e.seq).max().unwrap_or(0) + 1;
        let target_v = source.target_voltage_v();
        Self {
            meta: source.meta().clone(),
            connection: source.connection(),
            samples,
            audit_events,
            next_audit_seq,
            gap_count: source.gap_count(),
            dirty_packet_count: source.dirty_packet_count(),
            sample_rate_hz: source.sample_rate_hz(),
            target_voltage_v: target_v,
            voltage_input: TextEdit::new(format!("{target_v:.1}")),
            output_enabled: source.output_enabled(),
            log_scale: true,
            show_voltage: true,
            show_baseline: false,
            observe_open: false,
            view_start_s: 0.0,
            view_end_s: total,
            sel_start_s: (total * 0.31).min(total),
            sel_end_s: (total * 0.68).min(total),
            hover_t_s: None,
            drag_anchor_s: None,
            waveform_size: Cell::new((760.0, 420.0)),
            active_audit_idx: None,
            locked: true,
            unlock_confirm_open: false,
            stop_confirm_open: false,
            status_notice: None,
            linked_serial_session_id: None,
            linked_serial_marker_t: None,
        }
    }

    pub fn total_duration_s(&self) -> f64 {
        self.samples
            .last()
            .map_or(10.0, |s| s.t_s.max(MIN_VIEW_SPAN_S))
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
        let secs = 48 * 60 + (seq % 60) as u64;
        let timestamp = format!("16:{:02}:{:02}", (secs / 60) % 60, secs % 60);
        self.audit_events.push(PowerAuditEvent {
            seq,
            timestamp,
            t_s,
            actor,
            kind,
            message: message.into(),
        });
        self.active_audit_idx = Some(self.audit_events.len() - 1);
    }

    pub fn latest_readout(&self) -> LiveReadout {
        if !self.output_enabled || self.connection == ConnectionState::Disconnected {
            return LiveReadout {
                current_ma: 0.0,
                voltage_v: 0.0,
                power_mw: 0.0,
            };
        }
        let sample = self.hover_t_s.and_then(|t| self.sample_at(t)).or_else(|| {
            let s0 = self.sel_start_s.min(self.sel_end_s);
            let s1 = self.sel_start_s.max(self.sel_end_s);
            let mid = (s0 + s1) * 0.5;
            self.sample_at(mid)
        });
        match sample {
            Some(s) => {
                let current_ma = s.avg_ma;
                let voltage_v = self.target_voltage_v + (s.voltage_v - 9.6);
                let power_mw = current_ma * voltage_v.max(0.0);
                LiveReadout {
                    current_ma,
                    voltage_v: voltage_v.max(0.0),
                    power_mw,
                }
            }
            None => LiveReadout {
                current_ma: 0.0,
                voltage_v: self.target_voltage_v,
                power_mw: 0.0,
            },
        }
    }

    pub fn sample_at(&self, t_s: f64) -> Option<&PowerSample> {
        if self.samples.is_empty() {
            return None;
        }
        let idx = self.time_to_index(t_s);
        self.samples.get(idx)
    }

    fn time_to_index(&self, t_s: f64) -> usize {
        if self.samples.len() <= 1 {
            return 0;
        }
        let total = self.total_duration_s();
        let ratio = (t_s / total).clamp(0.0, 1.0);
        ((ratio * (self.samples.len() - 1) as f64).round() as usize)
            .min(self.samples.len() - 1)
    }

    pub fn selection_stats(&self) -> SelectionStats {
        let s0 = self.sel_start_s.min(self.sel_end_s);
        let s1 = self.sel_start_s.max(self.sel_end_s);
        if self.samples.is_empty() {
            return SelectionStats {
                start_s: s0,
                end_s: s1,
                duration_s: (s1 - s0).max(0.0),
                sample_count: 0,
                min_ma: 0.0,
                max_ma: 0.0,
                avg_ma: 0.0,
                avg_voltage_v: 0.0,
                avg_power_mw: 0.0,
            };
        }
        let i0 = self.time_to_index(s0);
        let i1 = self.time_to_index(s1).max(i0);
        let mut sum_i = 0.0_f64;
        let mut sum_v = 0.0_f64;
        let mut min_ma = f32::INFINITY;
        let mut max_ma = f32::NEG_INFINITY;
        let mut count = 0_usize;
        for sample in &self.samples[i0..=i1] {
            sum_i += sample.avg_ma as f64;
            sum_v += sample.voltage_v as f64;
            if sample.min_ma < min_ma {
                min_ma = sample.min_ma;
            }
            if sample.max_ma > max_ma {
                max_ma = sample.max_ma;
            }
            count += 1;
        }
        let avg_ma = if count > 0 {
            (sum_i / count as f64) as f32
        } else {
            0.0
        };
        let avg_v = if count > 0 {
            (sum_v / count as f64) as f32
        } else {
            0.0
        };
        SelectionStats {
            start_s: s0,
            end_s: s1,
            duration_s: (s1 - s0).max(0.0),
            sample_count: count,
            min_ma: if min_ma.is_finite() { min_ma } else { 0.0 },
            max_ma: if max_ma.is_finite() { max_ma } else { 0.0 },
            avg_ma,
            avg_voltage_v: avg_v,
            avg_power_mw: avg_ma * avg_v,
        }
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
        let total = self.total_duration_s();
        self.sel_start_s = a.clamp(0.0, total);
        self.sel_end_s = b.clamp(0.0, total);
    }

    pub fn zoom_at(&mut self, pivot_t: f64, factor: f64) {
        let total = self.total_duration_s();
        let old_span = (self.view_end_s - self.view_start_s).max(MIN_VIEW_SPAN_S);
        let new_span = (old_span * factor).clamp(MIN_VIEW_SPAN_S, total);
        let pivot = pivot_t.clamp(self.view_start_s, self.view_end_s);
        let ratio = ((pivot - self.view_start_s) / old_span).clamp(0.0, 1.0);
        let mut ns = pivot - ratio * new_span;
        let mut ne = ns + new_span;
        if ns < 0.0 {
            ne -= ns;
            ns = 0.0;
        }
        if ne > total {
            ns -= ne - total;
            ne = total;
        }
        self.view_start_s = ns.max(0.0);
        self.view_end_s = ne.min(total).max(self.view_start_s + MIN_VIEW_SPAN_S.min(total));
    }

    pub fn reset_view(&mut self) {
        self.view_start_s = 0.0;
        self.view_end_s = self.total_duration_s();
    }

    pub fn toggle_pause(&mut self) {
        match self.connection {
            ConnectionState::Connected => {
                self.connection = ConnectionState::Paused;
                self.append_audit(
                    AuditActor::Human,
                    AuditKind::Pause,
                    self.hover_t_s,
                    "人工暂停采集流（0x70）",
                );
            }
            ConnectionState::Paused => {
                self.connection = ConnectionState::Connected;
                self.append_audit(
                    AuditActor::Human,
                    AuditKind::Resume,
                    self.hover_t_s,
                    "人工恢复采集流（0x71）",
                );
            }
            ConnectionState::Disconnected => {
                self.status_notice = Some("设备已断连，无法切换暂停".into());
            }
        }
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
            let total = self.total_duration_s();
            let span = (self.view_end_s - self.view_start_s).max(MIN_VIEW_SPAN_S);
            if t < self.view_start_s + span * 0.1 || t > self.view_end_s - span * 0.1 {
                let mut ns = t - span * 0.5;
                let mut ne = t + span * 0.5;
                if ns < 0.0 {
                    ne -= ns;
                    ns = 0.0;
                }
                if ne > total {
                    ns -= ne - total;
                    ne = total;
                }
                self.view_start_s = ns.max(0.0);
                self.view_end_s = ne.min(total);
            }
            self.linked_serial_marker_t = Some(t);
        }
    }

    pub fn sync_from_serial_time(&mut self, t_s: f64) {
        let total = self.total_duration_s();
        let clamped = t_s.clamp(0.0, total);
        self.linked_serial_marker_t = Some(clamped);
        let span = (self.view_end_s - self.view_start_s).max(MIN_VIEW_SPAN_S);
        if clamped < self.view_start_s + span * 0.08 || clamped > self.view_end_s - span * 0.08 {
            let mut ns = clamped - span * 0.5;
            let mut ne = clamped + span * 0.5;
            if ns < 0.0 {
                ne -= ns;
                ns = 0.0;
            }
            if ne > total {
                ns -= ne - total;
                ne = total;
            }
            self.view_start_s = ns.max(0.0);
            self.view_end_s = ne.min(total);
        }
    }

    // ── 默认只读供电锁（需要显式确认解锁） ──

    pub fn request_unlock(&mut self) {
        if self.locked {
            self.unlock_confirm_open = true;
            self.stop_confirm_open = false;
        }
    }

    pub fn cancel_unlock(&mut self) {
        self.unlock_confirm_open = false;
    }

    pub fn confirm_unlock(&mut self) {
        if self.locked {
            self.locked = false;
            self.unlock_confirm_open = false;
            self.status_notice = Some("已解锁供电控制".into());
            self.append_audit(AuditActor::Human, AuditKind::Unlock, None, "人工显式确认解锁只读供电锁");
        }
    }

    pub fn lock(&mut self) {
        self.locked = true;
        self.unlock_confirm_open = false;
        self.stop_confirm_open = false;
        self.status_notice = Some("已恢复只读锁".into());
        self.append_audit(AuditActor::Human, AuditKind::Lock, None, "人工恢复只读供电锁");
    }

    pub fn try_set_voltage(&mut self, volts: f32) -> Result<f32, &'static str> {
        if self.locked {
            self.status_notice = Some("只读锁已开启，拒绝改压".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                format!("只读锁拒绝改压请求 ({volts:.2} V)"),
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        if !volts.is_finite() || !(MIN_VOLTAGE_V..=MAX_VOLTAGE_V).contains(&volts) {
            self.status_notice = Some("电压超出范围 (0.8-20.0V)".into());
            return Err("电压超出允许范围 (0.8-20.0 V)");
        }
        let rounded = (volts * 10.0).round() / 10.0;
        self.target_voltage_v = rounded;
        self.voltage_input = TextEdit::new(format!("{rounded:.1}"));
        self.output_enabled = true;
        self.connection = ConnectionState::Connected;
        self.append_audit(
            AuditActor::Human,
            AuditKind::SetVoltage,
            None,
            format!("下发 0x73 设定电压 {rounded:.2} V"),
        );
        self.append_audit(
            AuditActor::Device,
            AuditKind::Ack,
            None,
            "收到 0x73 ACK · status=0x00",
        );
        self.status_notice = Some(format!("已设定 {rounded:.1} V"));
        Ok(rounded)
    }

    pub fn try_start_output(&mut self) -> Result<(), &'static str> {
        if self.locked {
            self.status_notice = Some("只读锁已开启，拒绝启动输出".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                "只读锁拒绝启动输出请求 (0x73)",
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        self.output_enabled = true;
        self.connection = ConnectionState::Connected;
        self.stop_confirm_open = false;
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

    pub fn request_stop_output(&mut self) -> Result<(), &'static str> {
        if self.locked {
            self.status_notice = Some("只读锁已开启，拒绝停止输出".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                "只读锁拒绝停止输出请求 (0x5F)",
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        self.stop_confirm_open = true;
        Ok(())
    }

    pub fn try_stop_output(&mut self) -> Result<(), &'static str> {
        if self.locked {
            self.status_notice = Some("只读锁已开启，拒绝停止输出".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                "只读锁拒绝停止输出请求 (0x5F)",
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        self.output_enabled = false;
        self.stop_confirm_open = false;
        self.connection = ConnectionState::Paused;
        self.append_audit(
            AuditActor::Human,
            AuditKind::Stop,
            None,
            "人工确认下发 0x5F 停止输出",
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
        if self.locked {
            self.status_notice = Some("只读锁已开启，拒绝切换采样率".into());
            self.append_audit(
                AuditActor::Human,
                AuditKind::Rejected,
                None,
                "只读锁拒绝切换采样率请求 (0xF5)",
            );
            return Err("只读锁已开启，请先显式确认解锁");
        }
        let idx = RATE_OPTIONS_HZ
            .iter()
            .position(|&r| r == self.sample_rate_hz)
            .unwrap_or(0);
        let next = RATE_OPTIONS_HZ[(idx + 1) % RATE_OPTIONS_HZ.len()];
        self.sample_rate_hz = next;
        self.append_audit(
            AuditActor::Human,
            AuditKind::SetRate,
            None,
            format!("下发 0xF5 切换采样率 {} Hz", next),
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

    pub fn record_disconnect(&mut self) {
        self.connection = ConnectionState::Disconnected;
        self.append_audit(
            AuditActor::Device,
            AuditKind::Disconnect,
            None,
            "分析仪链路断连",
        );
    }

    pub fn record_reconnect(&mut self) {
        self.connection = ConnectionState::Connected;
        self.append_audit(
            AuditActor::Device,
            AuditKind::Reconnect,
            None,
            "分析仪链路重连",
        );
    }

    pub fn x_to_time(&self, x: f32, width: f32) -> f64 {
        let w = width.max(PLOT_PAD_L + PLOT_PAD_R + 40.0);
        let plot_w = (w - PLOT_PAD_L - PLOT_PAD_R).max(1.0);
        let r = ((x - PLOT_PAD_L) / plot_w).clamp(0.0, 1.0) as f64;
        self.view_start_s + r * (self.view_end_s - self.view_start_s)
    }
}

pub fn format_current(ma: f32) -> String {
    if ma.abs() < 1.0 {
        format!("{:.1} µA", ma * 1000.0)
    } else {
        format!("{ma:.2} mA")
    }
}

pub fn format_rate_hz(hz: u32) -> String {
    if hz >= 1000 {
        format!("{} kHz", hz / 1000)
    } else {
        format!("{hz} Hz")
    }
}

/// 判断当前是否应将主 Pane 渲染为低功耗分析仪视图。
pub(crate) fn is_power_active(s: &State) -> bool {
    matches!(
        s.scene,
        crate::Scene::PowerAnalyzer | crate::Scene::PowerAnalyzerLight
    ) || (s.host_mode
        && s.host_selected.as_deref().is_some_and(|id| {
            s.host_sessions
                .iter()
                .any(|sess| sess.id == id && sess.session_type == "power")
        }))
}

fn time_to_x(t: f64, view_start: f64, view_end: f64, w: f32) -> f32 {
    let span = (view_end - view_start).max(1e-6);
    let r = ((t - view_start) / span) as f32;
    PLOT_PAD_L + r * (w - PLOT_PAD_L - PLOT_PAD_R).max(1.0)
}

fn current_to_y(ma: f32, log_scale: bool, h: f32) -> f32 {
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    let r = if log_scale {
        let lo = 0.008_f32.log10();
        let hi = 60.0_f32.log10();
        ((ma.clamp(0.008, 60.0).log10() - lo) / (hi - lo)).clamp(0.0, 1.0)
    } else {
        (ma / 45.0).clamp(0.0, 1.0)
    };
    PLOT_PAD_T + ph * (1.0 - r)
}

fn voltage_to_y(v: f32, h: f32) -> f32 {
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    let r = ((v - 9.42) / 0.30).clamp(0.0, 1.0);
    PLOT_PAD_T + ph * (1.0 - r)
}

/// 生成原生矢量波形 [`Shape`]（网格 + 选区带 + 包络三角带 + 均值电流 + 电压副轴 + 基线叠图 + 事件竖线 + 游标）。
pub fn build_waveform_shape(p: &PowerPanel, w: f32, h: f32, t: &tokens::Tokens) -> Shape {
    let w = w.max(260.0);
    let h = h.max(120.0);
    let pw = (w - PLOT_PAD_L - PLOT_PAD_R).max(1.0);
    let ph = (h - PLOT_PAD_T - PLOT_PAD_B).max(1.0);
    let mut shape = Shape::new().view_box(w, h);

    // 水平参考网格
    let y_ticks: &[f32] = if p.log_scale {
        &[0.01, 0.1, 1.0, 10.0, 40.0]
    } else {
        &[0.0, 10.0, 20.0, 30.0, 40.0]
    };
    for &tick in y_ticks {
        let y = current_to_y(tick, p.log_scale, h);
        shape = shape.segment(
            [PLOT_PAD_L, y],
            [PLOT_PAD_L + pw, y],
            0.75,
            LineCap::Butt,
            t.border1,
        );
    }

    // 垂直时间参考网格
    let span = (p.view_end_s - p.view_start_s).max(MIN_VIEW_SPAN_S);
    let step = if span > 5.0 {
        1.0
    } else if span > 2.0 {
        0.5
    } else {
        0.2
    };
    let mut tick_t = (p.view_start_s / step).ceil() * step;
    while tick_t <= p.view_end_s + 1e-6 {
        let x = time_to_x(tick_t, p.view_start_s, p.view_end_s, w);
        shape = shape.segment(
            [x, PLOT_PAD_T],
            [x, PLOT_PAD_T + ph],
            0.75,
            LineCap::Butt,
            t.border1,
        );
        tick_t += step;
    }

    // 选区阴影带与左右边界线
    let s0 = p.sel_start_s.min(p.sel_end_s);
    let s1 = p.sel_start_s.max(p.sel_end_s);
    let sx0 = time_to_x(s0, p.view_start_s, p.view_end_s, w).clamp(PLOT_PAD_L, PLOT_PAD_L + pw);
    let sx1 = time_to_x(s1, p.view_start_s, p.view_end_s, w).clamp(PLOT_PAD_L, PLOT_PAD_L + pw);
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

    if !p.samples.is_empty() {
        let i0 = p.time_to_index(p.view_start_s).saturating_sub(1);
        let i1 = (p.time_to_index(p.view_end_s) + 1).min(p.samples.len() - 1);
        let stride = ((i1 - i0) / 360).max(1);

        let mut env_tris: Vec<[f32; 2]> = Vec::new();
        let mut avg_pts: Vec<[f32; 2]> = Vec::new();
        let mut volt_pts: Vec<[f32; 2]> = Vec::new();
        let mut base_pts: Vec<[f32; 2]> = Vec::new();

        let mut prev_x = 0.0_f32;
        let mut prev_y_min = 0.0_f32;
        let mut prev_y_max = 0.0_f32;
        let mut has_prev = false;

        let mut i = i0;
        while i <= i1 {
            let s = &p.samples[i];
            let x = time_to_x(s.t_s, p.view_start_s, p.view_end_s, w)
                .clamp(PLOT_PAD_L, PLOT_PAD_L + pw);
            let y_avg = current_to_y(s.avg_ma, p.log_scale, h);
            let y_min = current_to_y(s.min_ma, p.log_scale, h);
            let y_max = current_to_y(s.max_ma, p.log_scale, h);
            avg_pts.push([x, y_avg]);
            if p.show_voltage {
                volt_pts.push([x, voltage_to_y(s.voltage_v, h)]);
            }
            if p.show_baseline {
                if let Some(bm) = s.baseline_ma {
                    base_pts.push([x, current_to_y(bm, p.log_scale, h)]);
                }
            }
            if has_prev {
                // 使用两个三角形拼成无自交的 Min-Max 包络四边形
                env_tris.push([prev_x, prev_y_max]);
                env_tris.push([x, y_max]);
                env_tris.push([x, y_min]);
                env_tris.push([prev_x, prev_y_max]);
                env_tris.push([x, y_min]);
                env_tris.push([prev_x, prev_y_min]);
            }
            prev_x = x;
            prev_y_min = y_min;
            prev_y_max = y_max;
            has_prev = true;

            if i == i1 {
                break;
            }
            i = (i + stride).min(i1);
        }

        // 基线叠图（虚线）
        if p.show_baseline && base_pts.len() >= 2 {
            let dash = StrokeStyle::new()
                .with_cap(LineCap::Round)
                .with_dash_array([4.0, 3.0]);
            shape = shape.stroke_styled(base_pts, false, 1.3, dash, t.agent.alpha(0.70));
        }

        // Min-Max 包络带
        if !env_tris.is_empty() {
            shape = shape.triangles(env_tris, [t.accent.alpha(0.16)]);
        }

        // 均值电流折线
        if avg_pts.len() >= 2 {
            shape = shape.stroke(avg_pts, 1.6, t.accent);
        }

        // 电压副轴折线（虚线）
        if p.show_voltage && volt_pts.len() >= 2 {
            let dash = StrokeStyle::new()
                .with_cap(LineCap::Round)
                .with_dash_array([3.0, 3.0]);
            shape = shape.stroke_styled(volt_pts, false, 1.15, dash, t.warn_ink.alpha(0.72));
        }
    }

    // 事实操作留痕竖线
    for (idx, ev) in p.audit_events.iter().enumerate() {
        let Some(et) = ev.t_s else { continue };
        if et < p.view_start_s || et > p.view_end_s {
            continue;
        }
        let x = time_to_x(et, p.view_start_s, p.view_end_s, w);
        let active = p.active_audit_idx == Some(idx);
        let color = if active {
            t.accent
        } else {
            t.border2
        };
        shape = shape.segment(
            [x, PLOT_PAD_T],
            [x, PLOT_PAD_T + ph],
            if active { 1.3 } else { 0.75 },
            LineCap::Butt,
            color,
        );
    }

    // 分栏串口时间联动竖线
    if let Some(mt) = p.linked_serial_marker_t {
        if mt >= p.view_start_s && mt <= p.view_end_s {
            let x = time_to_x(mt, p.view_start_s, p.view_end_s, w);
            shape = shape.segment(
                [x, PLOT_PAD_T],
                [x, PLOT_PAD_T + ph],
                1.2,
                LineCap::Butt,
                t.success_ink.alpha(0.75),
            );
        }
    }

    // 悬停十字光标
    if let Some(ht) = p.hover_t_s {
        if ht >= p.view_start_s && ht <= p.view_end_s {
            let hx = time_to_x(ht, p.view_start_s, p.view_end_s, w);
            shape = shape.segment(
                [hx, PLOT_PAD_T],
                [hx, PLOT_PAD_T + ph],
                1.0,
                LineCap::Butt,
                t.text3.alpha(0.55),
            );
            if let Some(sample) = p.sample_at(ht) {
                let hy = current_to_y(sample.avg_ma, p.log_scale, h);
                shape = shape.rounded_rect([hx - 3.5, hy - 3.5, 7.0, 7.0], 3.5, t.accent);
            }
        }
    }

    shape
}

fn chip_button(
    key: &'static str,
    label: impl Into<String>,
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
        .px(8.0)
        .radius(8.0)
        .border(0.5, border)
        .fill(bg)
        .center()
        .focusable(true)
        .role("button")
        .label(text_str.clone())
        .opacity(if active { 1.0 } else { 0.72 })
        .on_press(on_press)
        .child(text(text_str).font(tokens::UI_11).color(fg))
}

fn header_row(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let sub = format!(
        "{} · {} · {} · 0xF5={} Hz",
        p.meta.device_name, p.meta.port_label, p.meta.serial_params, p.sample_rate_hz
    );
    let (pill_text, pill_fg, pill_bg, pill_dot) = if !p.output_enabled {
        (
            if p.locked {
                "输出已断开 (0x5F) · 只读锁".to_string()
            } else {
                "输出已断开 (0x5F) · 已解锁".to_string()
            },
            t.danger_ink,
            t.danger_soft,
            t.danger,
        )
    } else if p.connection == ConnectionState::Disconnected {
        (
            "链路已断连 · 只读".to_string(),
            t.danger_ink,
            t.danger_soft,
            t.danger,
        )
    } else if p.locked {
        (
            format!("{:.2} V 供电中 · 只读锁", p.target_voltage_v),
            t.success_ink,
            t.success_soft,
            t.success,
        )
    } else {
        (
            format!("{:.2} V 供电中 · 已解锁", p.target_voltage_v),
            t.warn_ink,
            t.warn_soft,
            t.warn,
        )
    };
    row()
        .key("power-header")
        .w_full()
        .px(16.0)
        .pt(10.0)
        .pb(8.0)
        .items_center()
        .gap(12.0)
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(2.0)
                .child(
                    text(p.meta.title.clone())
                        .font(tokens::UI_16_MED)
                        .color(t.text1)
                        .max_lines(1),
                )
                .child(
                    text(sub)
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1),
                ),
        )
        .child(
            row()
                .key("power-lock-pill")
                .h(22.0)
                .px(10.0)
                .radius(999.0)
                .fill(pill_bg)
                .border(0.5, t.border1.mix(pill_dot, 0.45))
                .items_center()
                .gap(6.0)
                .focusable(true)
                .role("button")
                .label(pill_text.clone())
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if s.power.locked {
                        s.power.request_unlock();
                    } else {
                        s.power.lock();
                    }
                })
                .child(el().size(6.0, 6.0).radius(3.0).fill(pill_dot))
                .child(text(pill_text).font(tokens::UI_11).color(pill_fg)),
        )
}

fn lock_banner(p: &PowerPanel, t: &tokens::Tokens) -> Option<El> {
    if p.locked && p.unlock_confirm_open {
        return Some(
            row()
                .key("power-unlock-confirm")
                .w_full()
                .px(14.0)
                .py(6.0)
                .fill(t.warn_soft)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.warn, 0.45))
                .items_center()
                .gap(8.0)
                .flex_wrap()
                .child(
                    text("确认解锁供电只读锁？解锁后将允许改压、启停与停止输出（0x5F）。")
                        .font(tokens::UI_12)
                        .color(t.warn_ink)
                        .grow(1.0),
                )
                .child(
                    row()
                        .key("power-unlock-confirm-btn")
                        .h(24.0)
                        .px(10.0)
                        .radius(6.0)
                        .fill(t.warn)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("确认解锁")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.power.confirm_unlock())
                        .child(text("确认解锁").font(tokens::UI_11).color(Color::srgb(0x111111))),
                )
                .child(
                    row()
                        .key("power-unlock-cancel-btn")
                        .h(24.0)
                        .px(10.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("取消")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.power.cancel_unlock())
                        .child(text("取消").font(tokens::UI_11).color(t.text2)),
                ),
        );
    }
    if !p.locked {
        let mut bar = row()
            .key("power-control-bar")
            .w_full()
            .px(14.0)
            .py(6.0)
            .fill(t.warn_soft)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.warn, 0.40))
            .items_center()
            .gap(8.0)
            .flex_wrap()
            .child(
                text("已解锁输出控制 · 设定电压(V)：")
                    .font(tokens::UI_12)
                    .color(t.warn_ink),
            )
            .child(
                text_input(&p.voltage_input, tokens::MONO_12)
                    .key("power-voltage-input")
                    .label("设定电压")
                    .w(64.0)
                    .h(24.0)
                    .px(6.0)
                    .radius(6.0)
                    .fill(t.bg0)
                    .border(0.5, t.border3)
                    .color(t.text1)
                    .align_y(Align::Center)
                    .on_edit(|s: &mut State| &mut s.power.voltage_input),
            )
            .child(
                row()
                    .key("power-apply-voltage")
                    .h(24.0)
                    .px(9.0)
                    .radius(6.0)
                    .fill(t.bg3)
                    .border(0.5, t.border2)
                    .center()
                    .focusable(true)
                    .role("button")
                    .label("下发 0x73")
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                        let parsed = s.power.voltage_input.text.trim().parse::<f32>();
                        match parsed {
                            Ok(v) => {
                                let _ = s.power.try_set_voltage(v);
                            }
                            Err(_) => {
                                s.power.status_notice = Some("电压格式无效".into());
                            }
                        }
                    })
                    .child(text("下发 0x73").font(tokens::UI_11).color(t.text1)),
            );
        if p.stop_confirm_open {
            bar = bar
                .child(
                    row()
                        .key("power-stop-confirm")
                        .h(24.0)
                        .px(9.0)
                        .radius(6.0)
                        .fill(t.danger)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("确认停止 0x5F")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            let _ = s.power.try_stop_output();
                        })
                        .child(text("确认停止 0x5F").font(tokens::UI_11).color(Color::WHITE)),
                )
                .child(
                    row()
                        .key("power-stop-cancel")
                        .h(24.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("取消停止")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            s.power.stop_confirm_open = false;
                        })
                        .child(text("取消").font(tokens::UI_11).color(t.text2)),
                );
        } else {
            bar = bar.child(
                row()
                    .key("power-stop-output")
                    .h(24.0)
                    .px(9.0)
                    .radius(6.0)
                    .fill(t.danger_soft)
                    .border(0.5, t.border1.mix(t.danger, 0.45))
                    .center()
                    .focusable(true)
                    .role("button")
                    .label("停止输出 0x5F")
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                        let _ = s.power.request_stop_output();
                    })
                    .child(text("停止输出 0x5F").font(tokens::UI_11).color(t.danger_ink)),
            );
        }
        bar = bar.child(el().grow(1.0)).child(
            row()
                .key("power-relock")
                .h(24.0)
                .px(9.0)
                .radius(6.0)
                .fill(t.bg3)
                .border(0.5, t.border2)
                .center()
                .focusable(true)
                .role("button")
                .label("恢复只读锁")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.power.lock())
                .child(text("恢复只读锁").font(tokens::UI_11).color(t.text2)),
        );
        return Some(bar);
    }
    None
}

fn pane_actions_bar(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let rd = p.latest_readout();
    let status_text = format!(
        "{} · 缺口 {} · 脏包 {}",
        p.connection.label(),
        p.gap_count,
        p.dirty_packet_count
    );
    row()
        .key("power-pane-actions")
        .w_full()
        .min_h(34.0)
        .fill(t.bg2)
        .border_sides([0.5, 0.0, 0.5, 0.0], t.border1)
        .px(12.0)
        .py(4.0)
        .gap(10.0)
        .flex_wrap()
        .items_center()
        .child(
            row()
                .gap(10.0)
                .items_center()
                .child(
                    row()
                        .gap(4.0)
                        .items_center()
                        .child(text("I").font(tokens::UI_11).color(t.text3))
                        .child(
                            text(format_current(rd.current_ma))
                                .font(tokens::MONO_12_STRONG)
                                .color(t.accent),
                        ),
                )
                .child(
                    row()
                        .gap(4.0)
                        .items_center()
                        .child(text("V").font(tokens::UI_11).color(t.text3))
                        .child(
                            text(format!("{:.3} V", rd.voltage_v))
                                .font(tokens::MONO_12_STRONG)
                                .color(t.warn_ink),
                        ),
                )
                .child(
                    row()
                        .gap(4.0)
                        .items_center()
                        .child(text("P").font(tokens::UI_11).color(t.text3))
                        .child(
                            text(format!("{:.1} mW", rd.power_mw))
                                .font(tokens::MONO_12_STRONG)
                                .color(t.text1),
                        ),
                )
                .child(
                    text(status_text)
                        .key("power-stream-status")
                        .font(tokens::MONO_11)
                        .color(if p.connection == ConnectionState::Disconnected {
                            t.danger_ink
                        } else if p.dirty_packet_count > 0 || p.gap_count > 0 {
                            t.warn_ink
                        } else {
                            t.text3
                        }),
                ),
        )
        .child(el().grow(1.0))
        .child(
            row()
                .gap(5.0)
                .items_center()
                .flex_wrap()
                .child(chip_button(
                    "power-scale-toggle",
                    if p.log_scale { "Log" } else { "Linear" },
                    true,
                    t.accent_ink,
                    t.accent_soft,
                    t,
                    |s, _| s.power.toggle_scale(),
                ))
                .child(chip_button(
                    "power-volt-toggle",
                    "电压",
                    p.show_voltage,
                    t.warn_ink,
                    t.warn_soft,
                    t,
                    |s, _| s.power.toggle_voltage(),
                ))
                .child(chip_button(
                    "power-baseline-toggle",
                    "基线",
                    p.show_baseline,
                    t.agent,
                    t.agent_soft,
                    t,
                    |s, _| s.power.toggle_baseline(),
                ))
                .child(chip_button(
                    "power-rate-toggle",
                    format_rate_hz(p.sample_rate_hz),
                    !p.locked,
                    t.text1,
                    t.bg3,
                    t,
                    |s, _| {
                        let _ = s.power.try_cycle_sample_rate();
                    },
                ))
                .child(chip_button(
                    "power-observe-toggle",
                    format!("观测 · 脏包 {}", p.dirty_packet_count),
                    p.observe_open,
                    t.success_ink,
                    t.success_soft,
                    t,
                    |s, _| s.power.toggle_observe(),
                ))
                .child(chip_button(
                    "power-pause-toggle",
                    if p.connection == ConnectionState::Paused {
                        "继续"
                    } else {
                        "暂停"
                    },
                    p.connection == ConnectionState::Paused,
                    t.warn_ink,
                    t.warn_soft,
                    t,
                    |s, _| s.power.toggle_pause(),
                ))
                .child(chip_button(
                    "power-reset-view",
                    "复位",
                    false,
                    t.text2,
                    t.bg3,
                    t,
                    |s, _| s.power.reset_view(),
                )),
        )
}

fn observe_drawer(p: &PowerPanel, t: &tokens::Tokens) -> Option<El> {
    if !p.observe_open {
        return None;
    }
    let summary = format!(
        "只读观测 · {} · {} · {} · 缺口 {} · 脏包 {}",
        p.meta.device_name,
        p.meta.port_label,
        p.connection.label(),
        p.gap_count,
        p.dirty_packet_count
    );
    let mut drawer = col()
        .key("power-obs-block")
        .w_full()
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
        .px(14.0)
        .py(8.0)
        .gap(4.0)
        .child(
            row()
                .w_full()
                .items_center()
                .child(text(summary).font(tokens::UI_11).color(t.text3).grow(1.0))
                .child(
                    text(format!("固件 {}", p.meta.firmware_version))
                        .font(tokens::MONO_11)
                        .color(t.text3),
                ),
        );
    let recent = p.audit_events.iter().rev().take(3);
    for ev in recent {
        drawer = drawer.child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(text(ev.timestamp.clone()).font(tokens::MONO_11).color(t.text3))
                .child(text(ev.actor.label()).font(tokens::UI_11).color(t.accent_ink))
                .child(
                    text(ev.message.clone())
                        .font(tokens::MONO_11)
                        .color(t.text2)
                        .max_lines(1),
                ),
        );
    }
    Some(drawer)
}

fn waveform_stage(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let (w, h) = p.waveform_size.get();
    let w = w.max(260.0);
    let h = h.max(120.0);

    let y_labels: &[(&str, f32)] = if p.log_scale {
        &[
            ("40mA", 40.0),
            ("10mA", 10.0),
            ("1mA", 1.0),
            ("100µA", 0.1),
            ("10µA", 0.01),
        ]
    } else {
        &[
            ("40mA", 40.0),
            ("30mA", 30.0),
            ("20mA", 20.0),
            ("10mA", 10.0),
            ("0mA", 0.0),
        ]
    };

    let mut stage = col()
        .key("power-wave-stage")
        .w_full()
        .grow(1.0)
        .min_h(160.0)
        .fill(t.bg0)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1);

    // 顶部极简事实标点条
    let mut strip = row()
        .key("power-marker-strip")
        .w_full()
        .h(22.0)
        .px(PLOT_PAD_L)
        .gap(6.0)
        .items_center()
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1);
    for (idx, ev) in p.audit_events.iter().enumerate() {
        let Some(et) = ev.t_s else { continue };
        if et < p.view_start_s || et > p.view_end_s {
            continue;
        }
        let active = p.active_audit_idx == Some(idx);
        let label = format!("{} {:.2}s", ev.kind.tag(), et);
        strip = strip.child(
            row()
                .key(format!("power-marker-{idx}"))
                .h(16.0)
                .px(6.0)
                .radius(4.0)
                .fill(if active { t.accent_soft } else { t.bg2 })
                .border(0.5, if active { t.accent } else { t.border2 })
                .center()
                .focusable(true)
                .role("button")
                .label(label.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.power.focus_audit_event(idx);
                })
                .child(
                    text(label)
                        .font(tokens::MONO_11)
                        .color(if active { t.accent_ink } else { t.text2 }),
                ),
        );
    }
    stage = stage.child(strip);

    // 主画布层
    let mut plot = el()
        .key("power-waveform-viewport")
        .w_full()
        .grow(1.0)
        .min_h(120.0)
        .cursor(Cursor::Crosshair)
        .on_pointer_move_local(|s: &mut State, ev: rune::PointerEvent, _tx: &mut rune::Tx| {
            let (cw, _) = s.power.waveform_size.get();
            let t_s = s.power.x_to_time(ev.x, cw);
            s.power.hover_t_s = Some(t_s);
        })
        .on_hover_change(|s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if !over {
                s.power.hover_t_s = None;
            }
        })
        .on_drag(|s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| {
            let (cw, _) = s.power.waveform_size.get();
            let t_s = s.power.x_to_time(d.x, cw);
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
                    if (s.power.sel_end_s - s.power.sel_start_s).abs() < 0.03 {
                        let center = t_s;
                        s.power.set_selection(center - 0.3, center + 0.3);
                    }
                }
            }
        })
        .on_wheel(|s: &mut State, ev: WheelEvent, _tx: &mut rune::Tx| {
            let (cw, _) = s.power.waveform_size.get();
            let pivot = s.power.hover_t_s.unwrap_or_else(|| {
                (s.power.view_start_s + s.power.view_end_s) * 0.5
            });
            let _ = cw;
            let factor = if ev.dy < 0.0 { 0.72 } else { 1.38 };
            s.power.zoom_at(pivot, factor);
            true
        })
        .on_double_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.power.reset_view();
        })
        .child(
            canvas(build_waveform_shape(p, w, h, t))
                .key("power-waveform-canvas")
                .w_full()
                .h_full(),
        );

    // 左侧 Y 轴标签
    for &(label, val) in y_labels {
        let y = (current_to_y(val, p.log_scale, h) - 7.0).max(0.0);
        plot = plot.child(
            text(label)
                .font(tokens::MONO_11)
                .color(t.text3)
                .absolute(6.0, y),
        );
    }

    // 右侧电压副轴标签
    if p.show_voltage {
        for &vv in &[9.64_f32, 9.56, 9.48] {
            let y = (voltage_to_y(vv, h) - 7.0).max(0.0);
            plot = plot.child(
                text(format!("{vv:.2}V"))
                    .font(tokens::MONO_11)
                    .color(t.warn_ink)
                    .absolute((w - PLOT_PAD_R + 4.0).max(0.0), y),
            );
        }
    }

    // 底部操作提示与当前视口时间窗
    plot = plot.child(
        text(format!(
            "视口 {:.2}s-{:.2}s · 拖拽框选 · 滚轮缩放 · 双击复位",
            p.view_start_s, p.view_end_s
        ))
        .font(tokens::MONO_11)
        .color(t.text3)
        .absolute(PLOT_PAD_L, (h - 17.0).max(0.0)),
    );

    stage.child(plot)
}

/// 底部常驻 3–4 行极简纯操作留痕流（仅记录事实，禁止任何波形识别/告警算法文案）。
fn audit_trail(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let total = p.audit_events.len();
    let start = total.saturating_sub(AUDIT_VISIBLE_LINES);
    let mut list = col()
        .key("power-audit-trail")
        .w_full()
        .px(14.0)
        .py(6.0)
        .gap(3.0)
        .fill(t.bg0);
    for (offset, ev) in p.audit_events[start..].iter().enumerate() {
        let idx = start + offset;
        let active = p.active_audit_idx == Some(idx);
        let (badge_fg, badge_bg) = match ev.actor {
            AuditActor::Agent => (t.accent_ink, t.accent_soft),
            AuditActor::Device => (t.success_ink, t.success_soft),
            AuditActor::Human => (t.warn_ink, t.human_soft),
        };
        let msg_color = match ev.kind {
            AuditKind::Rejected | AuditKind::Disconnect | AuditKind::Stop => t.danger_ink,
            AuditKind::Gap | AuditKind::DirtyPacket | AuditKind::Unlock => t.warn_ink,
            AuditKind::Ack | AuditKind::Reconnect => t.success_ink,
            AuditKind::Start | AuditKind::SetVoltage | AuditKind::SetRate | AuditKind::Marker => {
                t.accent_ink
            }
            _ => t.text1,
        };
        list = list.child(
            row()
                .key(format!("power-audit-row-{idx}"))
                .w_full()
                .h(20.0)
                .px(6.0)
                .radius(5.0)
                .fill(if active { t.accent_soft } else { Color::TRANSPARENT })
                .items_center()
                .gap(8.0)
                .focusable(true)
                .role("button")
                .label(ev.message.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.power.focus_audit_event(idx);
                })
                .child(
                    text(ev.timestamp.clone())
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .w(56.0),
                )
                .child(
                    row()
                        .h(16.0)
                        .px(6.0)
                        .radius(4.0)
                        .fill(badge_bg)
                        .center()
                        .child(text(ev.actor.label()).font(tokens::UI_11).color(badge_fg)),
                )
                .child(
                    text(ev.message.clone())
                        .font(tokens::MONO_11)
                        .color(msg_color)
                        .max_lines(1),
                ),
        );
    }
    list
}

fn bottom_selection_bar(p: &PowerPanel, t: &tokens::Tokens) -> El {
    let st = p.selection_stats();
    let span_text = format!(
        "选区 {:.2}s–{:.2}s · 时长 {:.2}s · 样本 {}",
        st.start_s, st.end_s, st.duration_s, st.sample_count
    );
    row()
        .key("power-bottom-bar")
        .w_full()
        .min_h(36.0)
        .px(14.0)
        .py(5.0)
        .gap(10.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .items_center()
        .flex_wrap()
        .child(
            row()
                .gap(10.0)
                .items_center()
                .flex_wrap()
                .child(text(span_text).font(tokens::MONO_11).color(t.text2))
                .child(
                    text(format!("min {}", format_current(st.min_ma)))
                        .font(tokens::MONO_11)
                        .color(t.text1),
                )
                .child(
                    text(format!("max {}", format_current(st.max_ma)))
                        .font(tokens::MONO_11)
                        .color(t.text1),
                )
                .child(
                    text(format!("avg {}", format_current(st.avg_ma)))
                        .font(tokens::MONO_12_STRONG)
                        .color(t.accent),
                ),
        )
        .child(el().grow(1.0))
        .child(
            row()
                .gap(6.0)
                .items_center()
                .child(
                    row()
                        .key("power-pin-marker")
                        .h(24.0)
                        .px(9.0)
                        .radius(7.0)
                        .fill(t.bg3)
                        .border(0.5, t.border2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("人工标点")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            s.power.add_manual_marker(None);
                        })
                        .child(text("标点").font(tokens::UI_11).color(t.text2)),
                )
                .child(
                    row()
                        .key("power-copy-summary")
                        .h(24.0)
                        .px(10.0)
                        .radius(7.0)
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
                        .child(
                            text("复制摘要")
                                .font(tokens::UI_11)
                                .color(Color::srgb(0x0B1120)),
                        ),
                ),
        )
}

/// 渲染主 Pane 内的低功耗分析仪视图。
pub(crate) fn view(s: &State, t: &tokens::Tokens) -> El {
    let p = &s.power;
    let mut pane = col()
        .key("power-pane")
        .grow(1.0)
        .w_full()
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .child(header_row(p, t));
    if let Some(banner) = lock_banner(p, t) {
        pane = pane.child(banner);
    }
    pane = pane.child(pane_actions_bar(p, t));
    if let Some(obs) = observe_drawer(p, t) {
        pane = pane.child(obs);
    }
    if let Some(notice) = p.status_notice.as_deref() {
        pane = pane.child(
            row()
                .key("power-notice")
                .w_full()
                .px(14.0)
                .py(2.0)
                .fill(t.bg2)
                .child(text(notice).font(tokens::UI_11).color(t.accent_ink)),
        );
    }
    pane.child(waveform_stage(p, t))
        .child(audit_trail(p, t))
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
        ]
    }

    #[test]
    fn mock_source_uses_pure_factual_audit_trail() {
        let panel = PowerPanel::default();
        assert!(!panel.samples.is_empty());
        assert!(!panel.audit_events.is_empty());
        assert_eq!(panel.dirty_packet_count, 64);
        assert_eq!(panel.gap_count, 0);
        for ev in &panel.audit_events {
            for bad in forbidden_algorithm_terms() {
                assert!(
                    !ev.message.contains(bad),
                    "操作留痕禁止包含算法/告警文案: {bad} in {}",
                    ev.message
                );
            }
        }
    }

    #[test]
    fn selection_stats_computes_min_max_avg_duration_and_count() {
        let mut panel = PowerPanel::default();
        panel.set_selection(3.10, 6.80);
        let st = panel.selection_stats();
        assert!((st.start_s - 3.10).abs() < 1e-6);
        assert!((st.end_s - 6.80).abs() < 1e-6);
        assert!((st.duration_s - 3.70).abs() < 1e-6);
        assert!(st.sample_count > 100);
        assert!(st.min_ma > 0.0);
        assert!(st.max_ma >= st.avg_ma);
        assert!(st.avg_ma >= st.min_ma);
        assert!(st.max_ma >= 38.0);
    }

    #[test]
    fn readonly_lock_rejects_writes_until_explicit_unlock_confirmation() {
        let mut panel = PowerPanel::default();
        assert!(panel.locked, "默认必须处于只读锁");
        let base_v = panel.target_voltage_v;
        let base_rate = panel.sample_rate_hz;

        assert!(panel.try_set_voltage(5.0).is_err());
        assert_eq!(panel.target_voltage_v, base_v);
        assert!(panel.try_stop_output().is_err());
        assert!(panel.output_enabled);
        assert!(panel.try_start_output().is_err());
        assert!(panel.try_cycle_sample_rate().is_err());
        assert_eq!(panel.sample_rate_hz, base_rate);

        // 请求解锁本身不得直接解锁
        panel.request_unlock();
        assert!(panel.locked);
        assert!(panel.unlock_confirm_open);

        // 取消解锁仍保持锁定
        panel.cancel_unlock();
        assert!(panel.locked);
        assert!(!panel.unlock_confirm_open);

        // 显式确认后才能改压、切采样率、停止输出
        panel.request_unlock();
        panel.confirm_unlock();
        assert!(!panel.locked);
        assert_eq!(panel.try_set_voltage(5.0), Ok(5.0));
        assert_eq!(panel.target_voltage_v, 5.0);
        assert_eq!(panel.try_cycle_sample_rate(), Ok(10000));
        assert!(panel.try_stop_output().is_ok());
        assert!(!panel.output_enabled);
        assert!(panel.try_start_output().is_ok());
        assert!(panel.output_enabled);

        // 重新上锁后再次拒绝写入
        panel.lock();
        assert!(panel.locked);
        assert!(panel.try_set_voltage(3.3).is_err());
        assert_eq!(panel.target_voltage_v, 5.0);
    }

    #[test]
    fn viewport_zoom_reset_and_scale_toggles_behave_correctly() {
        let mut panel = PowerPanel::default();
        let total = panel.total_duration_s();
        assert_eq!(panel.view_start_s, 0.0);
        assert!((panel.view_end_s - total).abs() < 1e-6);

        panel.zoom_at(5.0, 0.5);
        assert!(panel.view_end_s - panel.view_start_s < total);
        assert!(panel.view_start_s >= 0.0 && panel.view_end_s <= total);

        // 极端放大应夹到 MIN_VIEW_SPAN_S
        panel.zoom_at(5.0, 0.001);
        assert!((panel.view_end_s - panel.view_start_s) >= MIN_VIEW_SPAN_S - 1e-6);

        panel.reset_view();
        assert_eq!(panel.view_start_s, 0.0);
        assert!((panel.view_end_s - total).abs() < 1e-6);

        let y_low_log = current_to_y(0.01, true, 300.0);
        let y_high_log = current_to_y(10.0, true, 300.0);
        assert!(y_high_log < y_low_log, "Log 坐标应随电流增大而上移");

        let y_low_lin = current_to_y(0.01, false, 300.0);
        let y_mid_lin = current_to_y(1.0, false, 300.0);
        // Log 模式下 0.01 -> 1.0 的垂直跨度应明显大于 Linear 模式
        let log_span = (current_to_y(0.01, true, 300.0) - current_to_y(1.0, true, 300.0)).abs();
        let lin_span = (y_low_lin - y_mid_lin).abs();
        assert!(log_span > lin_span * 2.0);
    }

    #[test]
    fn shape_reflects_voltage_and_baseline_toggles() {
        let mut panel = PowerPanel::default();
        let t = tokens::dark();
        panel.show_voltage = false;
        panel.show_baseline = false;
        let shape_base = build_waveform_shape(&panel, 800.0, 320.0, &t);

        panel.show_voltage = true;
        let shape_with_v = build_waveform_shape(&panel, 800.0, 320.0, &t);

        panel.show_baseline = true;
        let shape_with_both = build_waveform_shape(&panel, 800.0, 320.0, &t);

        assert!(!shape_base.is_empty());
        assert!(shape_with_v.retained_bytes() >= shape_base.retained_bytes());
        assert!(shape_with_both.retained_bytes() >= shape_with_v.retained_bytes());
    }

    #[test]
    fn manual_marker_and_serial_sync_update_state_factually() {
        let mut panel = PowerPanel::default();
        let before = panel.audit_events.len();
        panel.set_selection(2.0, 4.0);
        panel.add_manual_marker(Some("复核窗口"));
        assert_eq!(panel.audit_events.len(), before + 1);
        let last = panel.audit_events.last().unwrap();
        assert_eq!(last.actor, AuditActor::Human);
        assert_eq!(last.kind, AuditKind::Marker);
        assert!(last.message.contains("人工标点"));
        assert!(last.message.contains("2.00s-4.00s"));

        panel.zoom_at(1.0, 0.2);
        panel.sync_from_serial_time(8.5);
        assert_eq!(panel.linked_serial_marker_t, Some(8.5));
        assert!(panel.view_start_s <= 8.5 && panel.view_end_s >= 8.5);
    }

    fn render_power_view(s: State, w: f32, h: f32) -> Vec<rune::ElementInfo> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.elements()
    }

    fn has_key(elements: &[rune::ElementInfo], key: &str) -> bool {
        elements
            .iter()
            .any(|el| !el.exiting && el.key.as_deref() == Some(key))
    }

    #[test]
    fn offscreen_render_dark_light_obs_and_split_mirror() {
        // 深色单栏
        let mut s = State::default();
        s.scene = crate::Scene::PowerAnalyzer;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        let els = render_power_view(s, 1280.0, 820.0);
        assert!(has_key(&els, "power-pane"));
        assert!(has_key(&els, "power-pane-actions"));
        assert!(has_key(&els, "power-waveform-canvas"));
        assert!(has_key(&els, "power-audit-trail"));
        assert!(has_key(&els, "power-bottom-bar"));
        assert!(!has_key(&els, "power-obs-block"));
        assert!(!has_key(&els, "power-control-bar"));

        // 展开观测抽屉 + 浅色主题 + 解锁确认条
        let mut s2 = State::default();
        s2.scene = crate::Scene::PowerAnalyzerLight;
        s2.dark = false;
        s2.appearance_choice = crate::theme::MODE_LIGHT;
        s2.selected = true;
        s2.tab_open = true;
        s2.power.observe_open = true;
        s2.power.request_unlock();
        let els2 = render_power_view(s2, 1280.0, 820.0);
        assert!(has_key(&els2, "power-obs-block"));
        assert!(has_key(&els2, "power-unlock-confirm"));

        // 与串口会话左右分栏镜像
        let mut s3 = State::default();
        s3.host_mode = true;
        s3.host_running = true;
        s3.host_sessions_loaded = true;
        s3.scene = crate::Scene::PowerAnalyzer;
        s3.dark = true;
        s3.appearance_choice = crate::theme::MODE_DARK;
        s3.selected = true;
        s3.tab_open = true;
        let power_id = "power-1".to_string();
        let serial_id = "serial-1".to_string();
        let test_session = |id: &str, name: &str, path: &str, kind: &str| {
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
        };
        s3.host_sessions = vec![
            test_session(&power_id, "9.6V 功耗观测", "COM15", "power"),
            test_session(&serial_id, "启动与休眠日志", "COM23", "serial"),
        ];
        s3.host_tabs = vec![power_id.clone(), serial_id.clone()];
        s3.host_selected = Some(power_id);
        s3.host_split = None;
        s3.host_buffers.insert(
            serial_id.clone(),
            crate::SessionBuffer {
                lines: std::collections::VecDeque::from([crate::LogLine::new(
                    1,
                    "[UART2] boot ok".to_string(),
                )]),
                next_seq: 2,
                lines_revision: 1,
                ..Default::default()
            },
        );
        // 复用现有分栏键逻辑：单栏 -> 左右分栏 -> 上下分栏 -> 单栏
        crate::host_adapter::host_toggle_split(&mut s3);
        assert_eq!(s3.host_split.as_deref(), Some(serial_id.as_str()));
        assert!(!s3.host_split_vertical);
        let els3 = render_power_view(s3, 1280.0, 820.0);
        assert!(has_key(&els3, "split-panes"));
        assert!(has_key(&els3, "power-pane"));
        assert!(has_key(&els3, "split-pane-serial-1"));
    }
}
