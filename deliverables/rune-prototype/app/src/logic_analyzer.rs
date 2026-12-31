//! 8/16-bit digital logic analyzer UI (Scheme 2) for Skylight Rune frontend.
//!
//! Pure Rune UI + replaceable `LogicDataSource` trait + deterministic `MockLogicDataSource`.
//! Does NOT connect to physical hardware or real backend, does NOT write to user directories,
//! and does NOT include any waveform recognition / anomaly alerting algorithms.

use std::fmt::Write as _;

use rune::{
    Color, El, LineCap, LineJoin, Path, ScrollSpec, Shape, StrokeStyle, canvas, col, el, row, text,
};

use crate::{State, tokens};

/// Maximum number of pure-fact operation stream entries retained in memory.
pub const MAX_OP_LOGS: usize = 200;
/// Minimum visible time window span (microseconds) to keep zoom bounded.
pub const MIN_SPAN_US: f64 = 0.5;
/// Maximum finite timestamp magnitude accepted into axis formatting and coordinate math.
pub const MAX_TIME_US: f64 = 1.0e12;
/// Fixed/minimum heights for key bars (Scheme 2 layout contract).
pub const PANE_ACTIONS_H: f32 = 34.0;
pub const BOTTOM_BAR_H: f32 = 36.0;
pub const RULER_H: f32 = 24.0;
pub const WAVE_BOTTOM_PAD_H: f32 = 16.0;
pub const LABEL_COL_W_WIDE: f32 = 108.0;
pub const LABEL_COL_W_COMPACT: f32 = 76.0;
/// Maximum decoded bubbles rendered in one viewport pass.
const MAX_RENDERED_BUBBLES: usize = 64;
/// Maximum ruler grid ticks rendered in one viewport pass.
const MAX_RULER_TICKS: usize = 24;
/// Maximum vertices emitted per channel step trace to stay well within GPU stroke bounds.
const MAX_TRACE_POINTS: usize = 4096;

const DEFAULT_CHANNEL_NAMES: [&str; 16] = [
    "D0 · SPI_SCK",
    "D1 · SPI_CS#",
    "D2 · SPI_MOSI",
    "D3 · SPI_MISO",
    "D4 · I2C_SCL",
    "D5 · I2C_SDA",
    "D6 · UART_TX",
    "D7 · IRQ",
    "D8 · BUS_8",
    "D9 · BUS_9",
    "D10 · BUS_10",
    "D11 · BUS_11",
    "D12 · AUX_12",
    "D13 · AUX_13",
    "D14 · AUX_14",
    "D15 · AUX_15",
];

const CHANNEL_COLORS_DARK: [u32; 16] = [
    0x7AAAFF, 0x67D690, 0xF7AD31, 0xA78BFA,
    0x38BDF8, 0xFB7185, 0x34D399, 0xFBBF24,
    0x94A3B8, 0x94A3B8, 0x94A3B8, 0x94A3B8,
    0x64748B, 0x64748B, 0x64748B, 0x64748B,
];

const CHANNEL_COLORS_LIGHT: [u32; 16] = [
    0x2563EB, 0x1A7F37, 0xB45309, 0x6D28D9,
    0x0284C7, 0xBE123C, 0x059669, 0xA16207,
    0x475569, 0x475569, 0x475569, 0x475569,
    0x64748B, 0x64748B, 0x64748B, 0x64748B,
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LogicWidth {
    Bits8,
    Bits16,
}

impl LogicWidth {
    pub fn channel_count(self) -> usize {
        match self {
            Self::Bits8 => 8,
            Self::Bits16 => 16,
        }
    }

    pub fn mask(self) -> u16 {
        match self {
            Self::Bits8 => 0x00FF,
            Self::Bits16 => 0xFFFF,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Bits8 => "8-bit 数字",
            Self::Bits16 => "16-bit 数字",
        }
    }

    pub fn short_label(self) -> &'static str {
        match self {
            Self::Bits8 => "8-bit",
            Self::Bits16 => "16-bit",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaptureMode {
    Burst1MiB,
    Stream,
}

impl CaptureMode {
    pub fn toggle(self) -> Self {
        match self {
            Self::Burst1MiB => Self::Stream,
            Self::Stream => Self::Burst1MiB,
        }
    }

    pub fn chip_label(self) -> &'static str {
        match self {
            Self::Burst1MiB => "Burst 1MiB",
            Self::Stream => "Stream 连续",
        }
    }

    pub fn meta_label(self) -> &'static str {
        match self {
            Self::Burst1MiB => "Burst 1 MiB",
            Self::Stream => "Stream 连续流",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ClockSource {
    ExternalPdck,
    Tim4,
    Internal,
}

impl ClockSource {
    pub fn next(self) -> Self {
        match self {
            Self::ExternalPdck => Self::Tim4,
            Self::Tim4 => Self::Internal,
            Self::Internal => Self::ExternalPdck,
        }
    }

    pub fn chip_label(self) -> &'static str {
        match self {
            Self::ExternalPdck => "外置 PDCK",
            Self::Tim4 => "TIM4",
            Self::Internal => "片内自驱",
        }
    }

    pub fn meta_label(self) -> &'static str {
        match self {
            Self::ExternalPdck => "外置 PDCK (25 MSPS)",
            Self::Tim4 => "TIM4 (PD12→PA6)",
            Self::Internal => "片内自驱 (1.23 MSPS)",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConnectionState {
    Ready,
    Capturing,
    Disconnected,
}

impl ConnectionState {
    pub fn label(self) -> &'static str {
        match self {
            Self::Ready => "就绪",
            Self::Capturing => "采集中",
            Self::Disconnected => "已断开",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct HardwareCounters {
    pub ovr: u64,
    pub dma_err: u64,
    pub seq_gaps: u64,
    pub dropped_bytes: u64,
    pub transfer_bytes: u64,
    pub transfer_ms: f64,
    pub frames: u64,
}

impl HardwareCounters {
    pub fn has_anomaly(&self) -> bool {
        self.ovr > 0 || self.dma_err > 0 || self.seq_gaps > 0 || self.dropped_bytes > 0
    }

    pub fn rate_mb_s(&self) -> Option<f64> {
        if !self.transfer_ms.is_finite() || self.transfer_ms <= 0.0 || self.transfer_bytes == 0 {
            return None;
        }
        let mb = self.transfer_bytes as f64 / (1024.0 * 1024.0);
        let secs = self.transfer_ms / 1000.0;
        let rate = mb / secs;
        rate.is_finite().then_some(rate)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpActor {
    Agent,
    Device,
    Human,
}

impl OpActor {
    pub fn label(self) -> &'static str {
        match self {
            Self::Agent => "Agent",
            Self::Device => "设备",
            Self::Human => "人工",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OpTone {
    Normal,
    Command,
    Ok,
    Warn,
}

/// Pure-fact operation stream entry (zero algorithm inference or alerts).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OpFactEvent {
    pub timestamp_label: String,
    pub actor: OpActor,
    pub fact: String,
    pub tone: OpTone,
}

/// Lightweight protocol decode bubble hook (optional overlay supplied by data source).
#[derive(Clone, Debug, PartialEq)]
pub struct ProtocolBubble {
    pub channel: usize,
    pub t0_us: f64,
    pub t1_us: f64,
    pub label: String,
}

/// Snapshot produced by a `LogicDataSource`.
#[derive(Clone, Debug)]
pub struct LogicCapture {
    pub device_label: String,
    pub samples: Vec<u16>,
    pub dt_us: f64,
    pub origin_us: f64,
    pub reported_sample_count: u64,
    pub counters: HardwareCounters,
    pub connection: ConnectionState,
    pub channel_names: Vec<String>,
    pub decode_bubbles: Vec<ProtocolBubble>,
}

impl LogicCapture {
    /// Returns a safe, finite sample period in microseconds (or `0.0` if invalid).
    pub fn safe_dt_us(&self) -> f64 {
        if self.dt_us.is_finite() && self.dt_us > 0.0 && self.dt_us <= MAX_TIME_US {
            self.dt_us
        } else {
            0.0
        }
    }

    /// Returns a safe, finite origin timestamp in microseconds (clamped to `[-MAX_TIME_US, MAX_TIME_US]`).
    pub fn safe_origin_us(&self) -> f64 {
        if self.origin_us.is_finite() {
            self.origin_us.clamp(-MAX_TIME_US, MAX_TIME_US)
        } else {
            0.0
        }
    }

    /// Total duration covered by the captured samples (clamped to safe finite bounds).
    pub fn total_span_us(&self) -> f64 {
        let dt = self.safe_dt_us();
        if self.samples.is_empty() || dt <= 0.0 {
            return 0.0;
        }
        let span = self.samples.len() as f64 * dt;
        if span.is_finite() && span > 0.0 {
            span.min(MAX_TIME_US)
        } else {
            0.0
        }
    }

    pub fn channel_name(&self, ch: usize) -> &str {
        self.channel_names
            .get(ch)
            .map(String::as_str)
            .or_else(|| DEFAULT_CHANNEL_NAMES.get(ch).copied())
            .unwrap_or("D?")
    }

    pub fn time_to_index(&self, t_us: f64) -> usize {
        if self.samples.is_empty() {
            return 0;
        }
        let dt = self.safe_dt_us();
        if dt <= 0.0 || !t_us.is_finite() {
            return 0;
        }
        let rel = t_us - self.safe_origin_us();
        if rel <= 0.0 {
            return 0;
        }
        let idx = (rel / dt).floor();
        if !idx.is_finite() || idx <= 0.0 {
            0
        } else if idx >= (self.samples.len() - 1) as f64 {
            self.samples.len() - 1
        } else {
            idx as usize
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LogicCaptureRequest {
    pub width: LogicWidth,
    pub mode: CaptureMode,
    pub clock: ClockSource,
    pub capture_seq: u64,
}

/// Replaceable data source boundary for future backend integration (item 326).
pub trait LogicDataSource {
    fn source_label(&self) -> &str;
    fn is_mock(&self) -> bool {
        false
    }
    fn capture(&mut self, req: &LogicCaptureRequest) -> Result<LogicCapture, String>;
    fn initial_facts(&self) -> Vec<OpFactEvent>;
}

/// Deterministic mock data source for pure Rune UI preview and unit/offscreen testing.
#[derive(Clone, Debug)]
pub struct MockLogicDataSource {
    pub overflow: bool,
    pub disconnected: bool,
    pub empty: bool,
    pub custom_counters: Option<HardwareCounters>,
    pub seed_offset: u64,
}

impl Default for MockLogicDataSource {
    fn default() -> Self {
        Self {
            overflow: false,
            disconnected: false,
            empty: false,
            custom_counters: None,
            seed_offset: 0,
        }
    }
}

impl MockLogicDataSource {
    pub fn with_overflow(mut self, counters: HardwareCounters) -> Self {
        self.overflow = counters.has_anomaly();
        self.custom_counters = Some(counters);
        self
    }

    pub fn with_disconnected(mut self) -> Self {
        self.disconnected = true;
        self
    }

    pub fn with_empty(mut self) -> Self {
        self.empty = true;
        self
    }

    fn build_samples(&self, seed: u64) -> (Vec<u16>, Vec<ProtocolBubble>) {
        if self.empty {
            return (Vec::new(), Vec::new());
        }
        const N: usize = 5000;
        const TOTAL_US: f64 = 200.0;
        let dt_us = TOTAL_US / N as f64;
        let mosi_bytes: [u8; 4] = [0x9F, 0x00, 0x00, 0x00];
        let miso_bytes: [u8; 4] = [0x00, 0xEF, 0x40, 0x18];
        let spi_start = 28.0_f64;
        let bit_us = 4.0_f64;

        let mut bubbles = Vec::with_capacity(8);
        for b in 0..4usize {
            let t0 = spi_start + (b * 8) as f64 * bit_us;
            let t1 = spi_start + ((b + 1) * 8) as f64 * bit_us;
            bubbles.push(ProtocolBubble {
                channel: 2,
                t0_us: t0,
                t1_us: t1,
                label: format!("0x{:02X}", mosi_bytes[b]),
            });
            bubbles.push(ProtocolBubble {
                channel: 3,
                t0_us: t0,
                t1_us: t1,
                label: format!("0x{:02X}", miso_bytes[b]),
            });
        }

        let seed_f = (seed % 16) as f64;
        let mut samples = Vec::with_capacity(N);
        for i in 0..N {
            let t = i as f64 * dt_us;
            let mut w: u16 = 0;

            // D1: CS# active low around the SPI burst
            let cs_low = t >= spi_start - 4.0 && t <= spi_start + 32.0 * bit_us + 4.0;
            if !cs_low {
                w |= 1 << 1;
            }

            // D0: SPI_SCK, D2: MOSI, D3: MISO
            if t >= spi_start && t < spi_start + 32.0 * bit_us {
                let rel = t - spi_start;
                let bit_idx = (rel / bit_us).floor() as usize;
                let phase = (rel % bit_us) / bit_us;
                let byte_idx = (bit_idx / 8).min(3);
                let in_bit = 7 - (bit_idx % 8);
                if phase >= 0.5 {
                    w |= 1 << 0;
                }
                if ((mosi_bytes[byte_idx] >> in_bit) & 1) != 0 {
                    w |= 1 << 2;
                }
                if ((miso_bytes[byte_idx] >> in_bit) & 1) != 0 {
                    w |= 1 << 3;
                }
            }

            // D4/D5: I2C bursts at 10..24 us and 166..190 us
            if (10.0..24.0).contains(&t) || (166.0..190.0).contains(&t) {
                let cyc = (t / 1.25).floor() as u64;
                if cyc % 2 == 1 {
                    w |= 1 << 4;
                }
                if ((cyc.wrapping_mul(7).wrapping_add(seed)) % 3) != 0 {
                    w |= 1 << 5;
                }
            } else {
                w |= (1 << 4) | (1 << 5);
            }

            // D6: UART pulse train
            let u_bit = ((t + seed_f * 3.0) / 8.68).floor() as u32;
            if !(40.0..=140.0).contains(&t) || (((0xA55Au32 >> (u_bit % 16)) & 1) != 0) {
                w |= 1 << 6;
            }

            // D7: Short IRQ pulse
            if (158.0..=164.0).contains(&t) {
                w |= 1 << 7;
            }

            // D8..D15: Deterministic parallel bus counter
            let cnt = (((t / 2.0).floor() as u64).wrapping_add(seed) & 0xFF) as u16;
            w |= cnt << 8;
            samples.push(w);
        }

        (samples, bubbles)
    }
}

impl LogicDataSource for MockLogicDataSource {
    fn source_label(&self) -> &str {
        "Mock (本地确定性数据源)"
    }

    fn is_mock(&self) -> bool {
        true
    }

    fn capture(&mut self, req: &LogicCaptureRequest) -> Result<LogicCapture, String> {
        if self.disconnected {
            return Err("数据源已断开，无法执行单次抓取".to_string());
        }
        let seed = self.seed_offset.wrapping_add(req.capture_seq);
        let (samples, decode_bubbles) = self.build_samples(seed);
        let counters = self.custom_counters.unwrap_or_else(|| {
            if self.overflow {
                HardwareCounters {
                    ovr: 2,
                    dma_err: 1,
                    seq_gaps: 3,
                    dropped_bytes: 1024,
                    transfer_bytes: 1_048_576,
                    transfer_ms: 103.6,
                    frames: 2098,
                }
            } else {
                HardwareCounters {
                    ovr: 0,
                    dma_err: 0,
                    seq_gaps: 0,
                    dropped_bytes: 0,
                    transfer_bytes: 1_048_576,
                    transfer_ms: 103.6,
                    frames: 2098,
                }
            }
        });
        let reported_sample_count = if self.empty { 0 } else { 524_288 };
        Ok(LogicCapture {
            device_label: "SkylightProbe_U5 · MI_05 WinUSB".to_string(),
            samples,
            dt_us: 0.04, // 25 MSPS (40 ns)
            origin_us: 0.0,
            reported_sample_count,
            counters,
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles,
        })
    }

    fn initial_facts(&self) -> Vec<OpFactEvent> {
        let conn_fact = if self.disconnected {
            "数据源状态：已断开（仅展示上次缓存）".to_string()
        } else if self.overflow {
            "采集完成 · 524,288 样本 · ovr=2 dma_err=1 seq_gaps=3 dropped=1024 B".to_string()
        } else {
            "采集完成 · 524,288 样本 · ovr=0 dma_err=0 · SKYL 回传 9.65 MiB/s".to_string()
        };
        vec![
            OpFactEvent {
                timestamp_label: "19:35:02".to_string(),
                actor: OpActor::Agent,
                fact: "LA_CONFIG width=8-bit mode=Burst(1 MiB) clk=外置 PDCK".to_string(),
                tone: OpTone::Command,
            },
            OpFactEvent {
                timestamp_label: "19:35:03".to_string(),
                actor: OpActor::Device,
                fact: conn_fact,
                tone: if self.disconnected || self.overflow {
                    OpTone::Warn
                } else {
                    OpTone::Ok
                },
            },
            OpFactEvent {
                timestamp_label: "19:35:11".to_string(),
                actor: OpActor::Human,
                fact: "游标记录 [28.00 µs – 60.00 µs] Δt=32.00 µs (31.25 kHz)".to_string(),
                tone: OpTone::Normal,
            },
        ]
    }
}

/// Strictly bounded measurement summary for cursor range `[t1_us, t2_us]`.
#[derive(Clone, Debug, PartialEq)]
pub struct MeasurementSummary {
    pub t1_us: f64,
    pub t2_us: f64,
    pub dt_us: f64,
    pub freq_label: String,
    pub d0_rising_edges: u64,
    pub d0_duty_pct: f64,
    pub sample_count: usize,
}

/// Safely format a microsecond timestamp with bounded unit scaling.
pub fn format_time_us(t_us: f64) -> String {
    if !t_us.is_finite() {
        return "—".to_string();
    }
    let clamped = t_us.clamp(-MAX_TIME_US, MAX_TIME_US);
    let abs = clamped.abs();
    if abs >= 1_000_000.0 {
        format!("{:.2} s", clamped / 1_000_000.0)
    } else if abs >= 1_000.0 {
        format!("{:.2} ms", clamped / 1_000.0)
    } else if abs > 0.0 && abs < 1.0 {
        format!("{:.0} ns", clamped * 1_000.0)
    } else {
        format!("{clamped:.2} µs")
    }
}

/// Safely format frequency derived from `dt_us`.
pub fn format_freq_from_dt(dt_us: f64) -> String {
    if !dt_us.is_finite() || dt_us <= 0.0 {
        return "—".to_string();
    }
    let freq_khz = 1000.0 / dt_us;
    if !freq_khz.is_finite() || freq_khz <= 0.0 {
        return "—".to_string();
    }
    if freq_khz >= 1_000_000.0 {
        format!("{:.2} GHz", freq_khz / 1_000_000.0)
    } else if freq_khz >= 1_000.0 {
        format!("{:.2} MHz", freq_khz / 1_000.0)
    } else if freq_khz >= 1.0 {
        format!("{:.2} kHz", freq_khz)
    } else {
        format!("{:.2} Hz", freq_khz * 1_000.0)
    }
}

/// Sanitize and clamp `[start, end]` into `[origin, origin + total_span]`.
pub fn sanitize_time_window(start: f64, end: f64, origin: f64, total_span: f64) -> (f64, f64) {
    let safe_origin = if origin.is_finite() {
        origin.clamp(-MAX_TIME_US, MAX_TIME_US)
    } else {
        0.0
    };
    let safe_span = if total_span.is_finite() && total_span > 0.0 {
        total_span.min(MAX_TIME_US)
    } else {
        0.0
    };
    if safe_span <= 0.0 {
        return (safe_origin, safe_origin);
    }
    let max_t = safe_origin + safe_span;
    let mut s = if start.is_finite() { start } else { safe_origin };
    let mut e = if end.is_finite() { end } else { max_t };
    if s > e {
        std::mem::swap(&mut s, &mut e);
    }
    s = s.clamp(safe_origin, max_t);
    e = e.clamp(safe_origin, max_t);
    let min_span = MIN_SPAN_US.min(safe_span);
    if e - s < min_span {
        e = (s + min_span).min(max_t);
        s = (e - min_span).max(safe_origin);
    }
    (s, e)
}

/// Compute dual-cursor measurements on digital channel D0 over `[t1_us, t2_us]`.
pub fn measure_window(capture: &LogicCapture, t1_us: f64, t2_us: f64) -> MeasurementSummary {
    let origin = capture.safe_origin_us();
    let total_span = capture.total_span_us();
    if capture.samples.is_empty() || total_span <= 0.0 {
        return MeasurementSummary {
            t1_us: origin,
            t2_us: origin,
            dt_us: 0.0,
            freq_label: "—".to_string(),
            d0_rising_edges: 0,
            d0_duty_pct: 0.0,
            sample_count: 0,
        };
    }
    let (s0, s1) = sanitize_time_window(t1_us, t2_us, origin, total_span);
    let dt_us = (s1 - s0).max(0.0);
    let i0 = capture.time_to_index(s0);
    let i1 = capture.time_to_index(s1).max(i0.saturating_add(1)).min(capture.samples.len());
    let sample_count = i1.saturating_sub(i0);
    let mut edges: u64 = 0;
    let mut high_count: usize = 0;
    for i in i0..i1 {
        let b = capture.samples[i] & 1;
        if b != 0 {
            high_count += 1;
        }
        if i > i0 {
            let prev = capture.samples[i - 1] & 1;
            if prev == 0 && b != 0 {
                edges = edges.saturating_add(1);
            }
        }
    }
    let duty = if sample_count > 0 {
        (high_count as f64 / sample_count as f64) * 100.0
    } else {
        0.0
    };
    MeasurementSummary {
        t1_us: s0,
        t2_us: s1,
        dt_us,
        freq_label: format_freq_from_dt(dt_us),
        d0_rising_edges: edges,
        d0_duty_pct: duty.clamp(0.0, 100.0),
        sample_count,
    }
}

/// Export current time window and visible channels (plus measurement summary header) as CSV.
pub fn export_csv(
    capture: &LogicCapture,
    view_start_us: f64,
    view_end_us: f64,
    width: LogicWidth,
    meas: &MeasurementSummary,
) -> String {
    let ch_count = width.channel_count();
    let mut out = String::new();
    let _ = writeln!(
        out,
        "# Skylight Logic Analyzer CSV ({}, source={})",
        width.short_label(),
        capture.device_label
    );
    let _ = writeln!(
        out,
        "# cursor_t1_us={:.3},cursor_t2_us={:.3},dt_us={:.3},freq={},d0_rising_edges={},d0_duty_pct={:.1}",
        meas.t1_us,
        meas.t2_us,
        meas.dt_us,
        meas.freq_label,
        meas.d0_rising_edges,
        meas.d0_duty_pct
    );
    let _ = writeln!(
        out,
        "# ovr={},dma_err={},seq_gaps={},dropped_bytes={}",
        capture.counters.ovr,
        capture.counters.dma_err,
        capture.counters.seq_gaps,
        capture.counters.dropped_bytes
    );

    let _ = write!(out, "time_us,word_hex");
    for ch in 0..ch_count {
        let _ = write!(out, ",D{ch}");
    }
    out.push('\n');

    let origin = capture.safe_origin_us();
    let total_span = capture.total_span_us();
    let dt = capture.safe_dt_us();
    if capture.samples.is_empty() || total_span <= 0.0 || dt <= 0.0 {
        return out;
    }

    let (vs, ve) = sanitize_time_window(view_start_us, view_end_us, origin, total_span);
    let i0 = capture.time_to_index(vs);
    let i1 = capture.time_to_index(ve).min(capture.samples.len().saturating_sub(1));
    let mask = width.mask();
    let hex_digits = if ch_count > 8 { 4 } else { 2 };

    // Keep exported CSV bounded to a sensible size per click while preserving endpoints.
    const MAX_CSV_ROWS: usize = 5000;
    let span_rows = i1.saturating_sub(i0).saturating_add(1);
    let stride = (span_rows / MAX_CSV_ROWS).max(1);
    let mut i = i0;
    while i <= i1 {
        let t = origin + i as f64 * dt;
        let w = capture.samples[i] & mask;
        let _ = write!(out, "{t:.3},0x{w:0hex_digits$X}");
        for ch in 0..ch_count {
            let bit = (w >> ch) & 1;
            let _ = write!(out, ",{bit}");
        }
        out.push('\n');
        i = i.saturating_add(stride);
    }
    out
}

/// Interactive state for the Rune 8/16-bit digital logic analyzer pane.
pub struct LogicAnalyzerState {
    pub width: LogicWidth,
    pub mode: CaptureMode,
    pub clock: ClockSource,
    pub show_decode: bool,
    pub obs_open: bool,
    pub view_start_us: f64,
    pub view_end_us: f64,
    pub t1_us: f64,
    pub t2_us: f64,
    pub hover_t_us: Option<f64>,
    pub capture: LogicCapture,
    pub capture_count: u64,
    pub capturing: bool,
    pub op_logs: Vec<OpFactEvent>,
    pub last_status: Option<String>,
    pub last_csv: Option<String>,
    pub source_label: String,
    pub source_is_mock: bool,
    source: Box<dyn LogicDataSource>,
}

impl LogicAnalyzerState {
    pub fn from_source(mut source: Box<dyn LogicDataSource>, width: LogicWidth) -> Self {
        let source_label = source.source_label().to_string();
        let source_is_mock = source.is_mock();
        let req = LogicCaptureRequest {
            width,
            mode: CaptureMode::Burst1MiB,
            clock: ClockSource::ExternalPdck,
            capture_seq: 0,
        };
        let mut op_logs = source.initial_facts();
        let capture = match source.capture(&req) {
            Ok(cap) => cap,
            Err(err) => {
                op_logs.push(OpFactEvent {
                    timestamp_label: "19:35:04".to_string(),
                    actor: OpActor::Device,
                    fact: err,
                    tone: OpTone::Warn,
                });
                LogicCapture {
                    device_label: "SkylightProbe_U5 · MI_05 WinUSB".to_string(),
                    samples: Vec::new(),
                    dt_us: 0.04,
                    origin_us: 0.0,
                    reported_sample_count: 0,
                    counters: HardwareCounters::default(),
                    connection: ConnectionState::Disconnected,
                    channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
                    decode_bubbles: Vec::new(),
                }
            }
        };
        let origin = capture.safe_origin_us();
        let span = capture.total_span_us();
        let (view_start_us, view_end_us) = (origin, origin + span);
        let (t1_us, t2_us) = if span > 60.0 {
            (origin + 28.0, origin + 60.0)
        } else {
            (origin, origin + span)
        };
        let mut state = Self {
            width,
            mode: CaptureMode::Burst1MiB,
            clock: ClockSource::ExternalPdck,
            show_decode: true,
            obs_open: false,
            view_start_us,
            view_end_us,
            t1_us,
            t2_us,
            hover_t_us: None,
            capture,
            capture_count: 1,
            capturing: false,
            op_logs,
            last_status: None,
            last_csv: None,
            source_label,
            source_is_mock,
            source,
        };
        state.trim_op_logs();
        state
    }

    pub fn mock(width: LogicWidth) -> Self {
        Self::from_source(Box::new(MockLogicDataSource::default()), width)
    }

    fn trim_op_logs(&mut self) {
        if self.op_logs.len() > MAX_OP_LOGS {
            let overflow = self.op_logs.len() - MAX_OP_LOGS;
            self.op_logs.drain(0..overflow);
        }
    }

    fn push_fact(&mut self, actor: OpActor, fact: String, tone: OpTone) {
        let idx = self.op_logs.len() % 60;
        self.op_logs.push(OpFactEvent {
            timestamp_label: format!("19:35:{idx:02}"),
            actor,
            fact,
            tone,
        });
        self.trim_op_logs();
    }

    pub fn set_width(&mut self, width: LogicWidth) {
        if self.width == width {
            return;
        }
        self.width = width;
        self.push_fact(
            OpActor::Human,
            format!("LA_WIDTH width={}", width.short_label()),
            OpTone::Command,
        );
    }

    pub fn toggle_mode(&mut self) {
        self.mode = self.mode.toggle();
        self.push_fact(
            OpActor::Human,
            format!("LA_MODE mode={}", self.mode.meta_label()),
            OpTone::Command,
        );
    }

    pub fn cycle_clock(&mut self) {
        self.clock = self.clock.next();
        self.push_fact(
            OpActor::Human,
            format!("LA_CLK clk={}", self.clock.meta_label()),
            OpTone::Command,
        );
    }

    pub fn toggle_decode(&mut self) {
        self.show_decode = !self.show_decode;
    }

    pub fn toggle_obs(&mut self) {
        self.obs_open = !self.obs_open;
    }

    pub fn reset_view(&mut self) {
        let origin = self.capture.safe_origin_us();
        let span = self.capture.total_span_us();
        self.view_start_us = origin;
        self.view_end_us = origin + span;
    }

    pub fn zoom_around(&mut self, pivot_ratio: f64, factor: f64) {
        let origin = self.capture.safe_origin_us();
        let total = self.capture.total_span_us();
        if total <= 0.0 || !factor.is_finite() || factor <= 0.0 {
            return;
        }
        let (old_s, old_e) = sanitize_time_window(self.view_start_us, self.view_end_us, origin, total);
        let old_span = (old_e - old_s).max(MIN_SPAN_US.min(total));
        let ratio = if pivot_ratio.is_finite() {
            pivot_ratio.clamp(0.0, 1.0)
        } else {
            0.5
        };
        let pivot = old_s + ratio * old_span;
        let min_span = MIN_SPAN_US.min(total);
        let new_span = (old_span * factor).clamp(min_span, total);
        let mut ns = pivot - ratio * new_span;
        let mut ne = ns + new_span;
        if ns < origin {
            ne += origin - ns;
            ns = origin;
        }
        let max_t = origin + total;
        if ne > max_t {
            ns -= ne - max_t;
            ne = max_t;
        }
        let (s, e) = sanitize_time_window(ns, ne, origin, total);
        self.view_start_us = s;
        self.view_end_us = e;
    }

    pub fn pan_by_ratio(&mut self, delta_ratio: f64) {
        let origin = self.capture.safe_origin_us();
        let total = self.capture.total_span_us();
        if total <= 0.0 || !delta_ratio.is_finite() {
            return;
        }
        let (old_s, old_e) = sanitize_time_window(self.view_start_us, self.view_end_us, origin, total);
        let span = old_e - old_s;
        let max_t = origin + total;
        let shift = span * delta_ratio;
        let ns = (old_s + shift).clamp(origin, (max_t - span).max(origin));
        self.view_start_us = ns;
        self.view_end_us = ns + span;
    }

    pub fn set_cursors(&mut self, t1_us: f64, t2_us: f64) {
        let origin = self.capture.safe_origin_us();
        let total = self.capture.total_span_us();
        let (s, e) = sanitize_time_window(t1_us, t2_us, origin, total);
        self.t1_us = s;
        self.t2_us = e;
    }

    pub fn can_capture(&self) -> bool {
        !self.capturing && self.capture.connection != ConnectionState::Disconnected
    }

    pub fn trigger_capture(&mut self) -> Result<(), String> {
        if !self.can_capture() {
            let reason = if self.capturing {
                "正在采集中，忽略重复抓取".to_string()
            } else {
                "数据源已断开，无法抓取".to_string()
            };
            self.last_status = Some(reason.clone());
            return Err(reason);
        }
        self.capturing = true;
        let next_seq = self.capture_count.saturating_add(1);
        let req = LogicCaptureRequest {
            width: self.width,
            mode: self.mode,
            clock: self.clock,
            capture_seq: next_seq,
        };
        let result = self.source.capture(&req);
        self.capturing = false;
        match result {
            Ok(cap) => {
                self.capture_count = next_seq;
                let samples = cap.reported_sample_count;
                let ovr = cap.counters.ovr;
                let dma_err = cap.counters.dma_err;
                let gaps = cap.counters.seq_gaps;
                let anomaly = cap.counters.has_anomaly();
                self.capture = cap;
                let origin = self.capture.safe_origin_us();
                let span = self.capture.total_span_us();
                let (s, e) = sanitize_time_window(self.view_start_us, self.view_end_us, origin, span);
                self.view_start_us = s;
                self.view_end_us = e;
                self.push_fact(
                    OpActor::Human,
                    format!(
                        "触发单次抓取 #{} · {} · {}",
                        self.capture_count,
                        self.width.short_label(),
                        self.mode.chip_label()
                    ),
                    OpTone::Command,
                );
                self.push_fact(
                    OpActor::Device,
                    format!(
                        "采集完成 · {} 样本 · ovr={ovr} dma_err={dma_err} seq_gaps={gaps}",
                        crate::log_model::with_commas(samples as usize)
                    ),
                    if anomaly { OpTone::Warn } else { OpTone::Ok },
                );
                self.last_status = Some(format!("抓取 #{} 完成", self.capture_count));
                Ok(())
            }
            Err(err) => {
                self.capture.connection = ConnectionState::Disconnected;
                self.push_fact(OpActor::Device, err.clone(), OpTone::Warn);
                self.last_status = Some(err.clone());
                Err(err)
            }
        }
    }

    pub fn measurement(&self) -> MeasurementSummary {
        measure_window(&self.capture, self.t1_us, self.t2_us)
    }

    pub fn pin_measurement(&mut self) {
        let m = self.measurement();
        let fact = format!(
            "游标记录 [{} – {}] Δt={} ({}) D0_edges={}",
            format_time_us(m.t1_us),
            format_time_us(m.t2_us),
            format_time_us(m.dt_us),
            m.freq_label,
            m.d0_rising_edges
        );
        self.push_fact(OpActor::Human, fact, OpTone::Normal);
        self.last_status = Some("已记入操作流".to_string());
    }

    pub fn export_current_csv(&mut self) -> String {
        let meas = self.measurement();
        let csv = export_csv(
            &self.capture,
            self.view_start_us,
            self.view_end_us,
            self.width,
            &meas,
        );
        let row_count = csv.lines().filter(|l| !l.starts_with('#')).count().saturating_sub(1);
        self.last_csv = Some(csv.clone());
        self.last_status = Some(format!("已生成 CSV ({row_count} 行)"));
        csv
    }

    pub fn summary_text(&self) -> String {
        let m = self.measurement();
        format!(
            "LA {} [{}–{}] Δt={} ({}) D0_edges={} D0_duty={:.1}% ovr={} dma_err={} seq_gaps={} dropped={}B",
            self.width.short_label(),
            format_time_us(m.t1_us),
            format_time_us(m.t2_us),
            format_time_us(m.dt_us),
            m.freq_label,
            m.d0_rising_edges,
            m.d0_duty_pct,
            self.capture.counters.ovr,
            self.capture.counters.dma_err,
            self.capture.counters.seq_gaps,
            self.capture.counters.dropped_bytes
        )
    }

    pub fn copy_summary(&mut self) -> String {
        let summary = self.summary_text();
        self.last_status = Some("已生成摘要".to_string());
        summary
    }
}

/// Safe viewport geometry computed from available pane width and height.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct WaveformGeometry {
    pub total_w: f32,
    pub total_h: f32,
    pub label_w: f32,
    pub plot_x0: f32,
    pub plot_x1: f32,
    pub plot_w: f32,
    pub plot_y0: f32,
    pub plot_y1: f32,
    pub plot_h: f32,
    pub row_h: f32,
    pub ch_count: usize,
}

pub fn compute_waveform_geometry(total_w: f32, total_h: f32, width: LogicWidth) -> WaveformGeometry {
    let w = if total_w.is_finite() { total_w.max(220.0) } else { 640.0 };
    let h = if total_h.is_finite() { total_h.max(160.0) } else { 320.0 };
    let label_w = if w < 520.0 { LABEL_COL_W_COMPACT } else { LABEL_COL_W_WIDE };
    let plot_x0 = label_w;
    let plot_x1 = (w - 10.0).max(plot_x0 + 40.0);
    let plot_w = (plot_x1 - plot_x0).max(40.0);
    let plot_y0 = RULER_H;
    let plot_y1 = (h - WAVE_BOTTOM_PAD_H).max(plot_y0 + 80.0);
    let plot_h = (plot_y1 - plot_y0).max(80.0);
    let ch_count = width.channel_count();
    let row_h = plot_h / ch_count as f32;
    WaveformGeometry {
        total_w: w,
        total_h: h,
        label_w,
        plot_x0,
        plot_x1,
        plot_w,
        plot_y0,
        plot_y1,
        plot_h,
        row_h,
        ch_count,
    }
}

fn channel_color(ch: usize, dark: bool) -> Color {
    let hex = if dark {
        CHANNEL_COLORS_DARK[ch % CHANNEL_COLORS_DARK.len()]
    } else {
        CHANNEL_COLORS_LIGHT[ch % CHANNEL_COLORS_LIGHT.len()]
    };
    Color::srgb(hex)
}

fn ruler_step_us(span_us: f64) -> f64 {
    if !span_us.is_finite() || span_us <= 0.0 {
        return 1.0;
    }
    let raw = span_us / 8.0;
    let exp = raw.log10().floor();
    let pow10 = 10.0_f64.powf(exp);
    let frac = raw / pow10;
    let nice = if frac <= 1.0 {
        1.0
    } else if frac <= 2.0 {
        2.0
    } else if frac <= 5.0 {
        5.0
    } else {
        10.0
    };
    (nice * pow10).max(1e-6)
}

fn build_waveform_shape(
    la: &LogicAnalyzerState,
    geom: WaveformGeometry,
    t: &tokens::Tokens,
) -> (Shape, Vec<(f32, String)>, Vec<(f32, f32, f32, String, Color)>) {
    let mut shape = Shape::new().view_box(geom.total_w, geom.total_h);
    let mut ruler_labels: Vec<(f32, String)> = Vec::new();
    let mut decode_overlays: Vec<(f32, f32, f32, String, Color)> = Vec::new();

    let origin = la.capture.safe_origin_us();
    let total_span = la.capture.total_span_us();
    let (vs, ve) = sanitize_time_window(la.view_start_us, la.view_end_us, origin, total_span);
    let span = (ve - vs).max(0.0);

    let x_of = |time_us: f64| -> f32 {
        if span <= 0.0 || !time_us.is_finite() {
            return geom.plot_x0;
        }
        let ratio = ((time_us - vs) / span).clamp(-0.5, 1.5);
        geom.plot_x0 + ratio as f32 * geom.plot_w
    };

    // Ruler baseline & label column separator
    shape = shape.line(
        [0.0, geom.plot_y0],
        [geom.total_w, geom.plot_y0],
        0.75,
        LineCap::Butt,
        t.border2,
    );
    shape = shape.line(
        [geom.plot_x0, geom.plot_y0],
        [geom.plot_x0, geom.plot_y1],
        0.75,
        LineCap::Butt,
        t.border2,
    );

    // Ruler vertical grid lines + bounded ticks
    if span > 0.0 {
        let step = ruler_step_us(span);
        let first_tick = (vs / step).ceil() * step;
        let mut tick = first_tick;
        let mut count = 0usize;
        while tick <= ve + step * 1e-6 && count < MAX_RULER_TICKS {
            let x = x_of(tick);
            if x >= geom.plot_x0 && x <= geom.plot_x1 {
                shape = shape.line(
                    [x, geom.plot_y0],
                    [x, geom.plot_y1],
                    0.75,
                    LineCap::Butt,
                    t.border1,
                );
                ruler_labels.push((x, format_time_us(tick)));
            }
            tick += step;
            count += 1;
        }
    }

    // T1-T2 selection band + cursor lines
    if span > 0.0 {
        let (c0, c1) = sanitize_time_window(la.t1_us, la.t2_us, origin, total_span);
        let sx0 = x_of(c0).clamp(geom.plot_x0, geom.plot_x1);
        let sx1 = x_of(c1).clamp(geom.plot_x0, geom.plot_x1);
        if sx1 > sx0 {
            shape = shape.rect(
                [sx0, geom.plot_y0, sx1 - sx0, geom.plot_h],
                t.accent_soft,
            );
        }
        let dash = StrokeStyle::new()
            .with_cap(LineCap::Butt)
            .with_join(LineJoin::Miter)
            .with_dash_array([3.0, 3.0]);
        let p0 = Path::new()
            .move_to([sx0, geom.plot_y0])
            .line_to([sx0, geom.plot_y1]);
        shape = shape.stroke_path_styled(&p0, 1.0, &dash, t.accent.alpha(0.75));
        if (sx1 - sx0).abs() > 0.5 {
            let p1 = Path::new()
                .move_to([sx1, geom.plot_y0])
                .line_to([sx1, geom.plot_y1]);
            shape = shape.stroke_path_styled(&p1, 1.0, &dash, t.accent.alpha(0.75));
        }
    }

    // Channel rows & digital waveforms
    let dt = la.capture.safe_dt_us();
    let samples = &la.capture.samples;
    let i0 = la.capture.time_to_index(vs);
    let i1 = la
        .capture
        .time_to_index(ve)
        .min(samples.len().saturating_sub(1));
    let px_span = (geom.plot_w.floor() as usize).max(1);
    let samples_per_px = if !samples.is_empty() && i1 > i0 {
        (i1 - i0) as f64 / px_span as f64
    } else {
        0.0
    };

    for ch in 0..geom.ch_count {
        let y_top = geom.plot_y0 + ch as f32 * geom.row_h;
        let y_bot = y_top + geom.row_h;
        let y_hi = y_top + geom.row_h * 0.22;
        let y_lo = y_bot - geom.row_h * 0.22;
        let col = channel_color(ch, t.dark);

        // Row horizontal divider + color tick bar on label column
        shape = shape.line([0.0, y_bot], [geom.total_w, y_bot], 0.75, LineCap::Butt, t.border1);
        shape = shape.rect(
            [6.0, y_top + geom.row_h * 0.26, 3.0, (geom.row_h * 0.48).max(4.0)],
            col,
        );

        if samples.is_empty() || dt <= 0.0 || span <= 0.0 {
            continue;
        }

        if samples_per_px > 2.5 {
            // High-density min/max digital envelope per pixel column (preserves glitches).
            let mut run_start_px: Option<(usize, bool)> = None;
            let flush_run = |s: Shape, start: usize, end: usize, hi: bool| -> Shape {
                let yy = if hi { y_hi } else { y_lo };
                s.rect(
                    [geom.plot_x0 + start as f32, yy - 0.65, (end - start + 1) as f32, 1.3],
                    col,
                )
            };
            for px in 0..px_span {
                let a = i0 + (px as f64 * samples_per_px).floor() as usize;
                let b = (i0 + ((px + 1) as f64 * samples_per_px).floor() as usize)
                    .min(samples.len().saturating_sub(1));
                let mut has0 = false;
                let mut has1 = false;
                for &sample in &samples[a..=b] {
                    if ((sample >> ch) & 1) != 0 {
                        has1 = true;
                    } else {
                        has0 = true;
                    }
                    if has0 && has1 {
                        break;
                    }
                }
                if has0 && has1 {
                    if let Some((rs, rhi)) = run_start_px.take() {
                        shape = flush_run(shape, rs, px.saturating_sub(1), rhi);
                    }
                    shape = shape.rect(
                        [geom.plot_x0 + px as f32, y_hi, 1.0, (y_lo - y_hi).max(1.0)],
                        col.alpha(0.32),
                    );
                } else {
                    let hi = has1;
                    match run_start_px {
                        Some((rs, rhi)) if rhi == hi => {
                            let _ = rs;
                        }
                        Some((rs, rhi)) => {
                            shape = flush_run(shape, rs, px.saturating_sub(1), rhi);
                            run_start_px = Some((px, hi));
                        }
                        None => run_start_px = Some((px, hi)),
                    }
                }
            }
            if let Some((rs, rhi)) = run_start_px {
                shape = flush_run(shape, rs, px_span.saturating_sub(1), rhi);
            }
        } else {
            // Exact digital step polyline when zoomed in.
            let mut prev_bit = ((samples[i0] >> ch) & 1) != 0;
            let x0 = x_of(origin + i0 as f64 * dt).clamp(geom.plot_x0, geom.plot_x1);
            let mut path = Path::new().move_to([x0, if prev_bit { y_hi } else { y_lo }]);
            let mut pts = 1usize;
            for (offset, &sample) in samples[i0..=i1].iter().enumerate().skip(1) {
                let bit = ((sample >> ch) & 1) != 0;
                if bit != prev_bit && pts + 2 < MAX_TRACE_POINTS {
                    let i = i0 + offset;
                    let x = x_of(origin + i as f64 * dt).clamp(geom.plot_x0, geom.plot_x1);
                    path = path
                        .line_to([x, if prev_bit { y_hi } else { y_lo }])
                        .line_to([x, if bit { y_hi } else { y_lo }]);
                    prev_bit = bit;
                    pts += 2;
                }
            }
            let x_end = x_of(origin + i1 as f64 * dt).clamp(geom.plot_x0, geom.plot_x1);
            path = path.line_to([x_end, if prev_bit { y_hi } else { y_lo }]);
            let stroke_w = if geom.ch_count > 8 { 1.15 } else { 1.4 };
            let style = StrokeStyle::new()
                .with_cap(LineCap::Butt)
                .with_join(LineJoin::Miter);
            shape = shape.stroke_path_styled(&path, stroke_w, &style, col);
        }

        // Optional lightweight protocol decode bubbles hook (e.g., MOSI/MISO)
        if la.show_decode && geom.row_h >= 22.0 {
            for bubble in la.capture.decode_bubbles.iter().filter(|b| b.channel == ch) {
                if decode_overlays.len() >= MAX_RENDERED_BUBBLES {
                    break;
                }
                let bx0 = x_of(bubble.t0_us);
                let bx1 = x_of(bubble.t1_us);
                if bx1 < geom.plot_x0 || bx0 > geom.plot_x1 || (bx1 - bx0) < 28.0 {
                    continue;
                }
                let left = bx0.max(geom.plot_x0 + 2.0);
                let right = bx1.min(geom.plot_x1 - 2.0);
                let bw = right - left;
                if bw < 26.0 {
                    continue;
                }
                let by = y_top + geom.row_h * 0.22;
                let bh = (geom.row_h * 0.56).max(12.0);
                decode_overlays.push((left, by, bw.max(26.0), bubble.label.clone(), col));
                let _ = bh;
            }
        }
    }

    // Hover crosshair
    if let Some(ht) = la.hover_t_us {
        if ht.is_finite() && ht >= vs && ht <= ve && span > 0.0 {
            let hx = x_of(ht).clamp(geom.plot_x0, geom.plot_x1);
            shape = shape.line(
                [hx, geom.plot_y0],
                [hx, geom.plot_y1],
                0.85,
                LineCap::Butt,
                t.text3.alpha(0.55),
            );
        }
    }

    (shape, ruler_labels, decode_overlays)
}

fn chip_button(
    key: &'static str,
    label: impl Into<String>,
    t: &tokens::Tokens,
    active_accent: bool,
    active_success: bool,
    disabled: bool,
    on_press: impl Fn(&mut State, &mut rune::Tx) + 'static,
) -> El {
    let label_str = label.into();
    let (bg, border, fg, opacity) = if active_accent {
        (t.accent_soft, t.accent, t.accent_ink, 1.0)
    } else if active_success {
        (t.success_soft, t.success.alpha(0.45), t.success_ink, 1.0)
    } else {
        (Color::TRANSPARENT, t.border2, t.text2, 0.82)
    };
    row()
        .key(key)
        .h(22.0)
        .px(7.0)
        .radius(8.0)
        .fill(bg)
        .border(0.5, border)
        .center()
        .opacity(if disabled { 0.45 } else { opacity })
        .focusable(!disabled)
        .disabled(disabled)
        .role("button")
        .label(label_str.clone())
        .on_press(on_press)
        .child(text(label_str).font(tokens::UI_11).color(fg).max_lines(1))
}

fn session_header(la: &LogicAnalyzerState, t: &tokens::Tokens, compact: bool) -> El {
    let anomaly = la.capture.counters.has_anomaly();
    let disconnected = la.capture.connection == ConnectionState::Disconnected;
    let (pill_bg, pill_fg, pill_text) = if disconnected {
        (
            t.danger_soft,
            t.danger_ink,
            "● 已断开".to_string(),
        )
    } else if anomaly {
        (
            t.warn_soft,
            t.warn_ink,
            format!(
                "● 溢出 ovr={} · {} 样本",
                la.capture.counters.ovr,
                crate::log_model::with_commas(la.capture.reported_sample_count as usize)
            ),
        )
    } else {
        (
            t.success_soft,
            t.success_ink,
            format!(
                "● {} · {} 样本",
                la.capture.connection.label(),
                crate::log_model::with_commas(la.capture.reported_sample_count as usize)
            ),
        )
    };

    let source_suffix = if la.source_is_mock { " · Mock" } else { "" };
    let subtitle = format!(
        "{} · {} · {} · {}{source_suffix}",
        la.capture.device_label,
        la.width.label(),
        la.mode.meta_label(),
        la.clock.meta_label(),
    );

    row()
        .key("la-session-head")
        .w_full()
        .px(14.0)
        .pt(if compact { 6.0 } else { 10.0 })
        .pb(if compact { 4.0 } else { 6.0 })
        .gap(8.0)
        .items_center()
        .justify_between()
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(
                    text("数字逻辑采集 · PSSI 8/16-bit")
                        .font(if compact { tokens::UI_14_MED } else { tokens::UI_16_MED })
                        .color(t.text1)
                        .max_lines(1)
                        .truncate(),
                )
                .child(
                    text(subtitle)
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        )
        .child(
            row()
                .key("la-status-pill")
                .h(20.0)
                .px(8.0)
                .radius(10.0)
                .fill(pill_bg)
                .center()
                .child(text(pill_text).font(tokens::UI_11).color(pill_fg).max_lines(1)),
        )
}

fn pane_actions_bar(la: &LogicAnalyzerState, t: &tokens::Tokens) -> El {
    let anomaly = la.capture.counters.has_anomaly();
    let can_capture = la.can_capture();

    let seg = row()
        .key("la-width-seg")
        .padding(2.0)
        .radius(8.0)
        .fill(t.bg0)
        .border(0.5, t.border2)
        .gap(2.0)
        .items_center()
        .child(
            row()
                .key("la-width-8")
                .h(20.0)
                .px(8.0)
                .radius(6.0)
                .fill(if la.width == LogicWidth::Bits8 { t.bg3 } else { Color::TRANSPARENT })
                .center()
                .focusable(true)
                .role("button")
                .label("8-bit 数字")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        la.set_width(LogicWidth::Bits8);
                    }
                })
                .child(
                    text("8-bit 数字")
                        .font(tokens::UI_11)
                        .color(if la.width == LogicWidth::Bits8 { t.accent_ink } else { t.text3 })
                        .max_lines(1),
                ),
        )
        .child(
            row()
                .key("la-width-16")
                .h(20.0)
                .px(8.0)
                .radius(6.0)
                .fill(if la.width == LogicWidth::Bits16 { t.bg3 } else { Color::TRANSPARENT })
                .center()
                .focusable(true)
                .role("button")
                .label("16-bit 数字")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        la.set_width(LogicWidth::Bits16);
                    }
                })
                .child(
                    text("16-bit 数字")
                        .font(tokens::UI_11)
                        .color(if la.width == LogicWidth::Bits16 { t.accent_ink } else { t.text3 })
                        .max_lines(1),
                ),
        );

    let obs_label = format!("观测 · ovr={}", la.capture.counters.ovr);
    let capture_btn = row()
        .key("la-capture-btn")
        .h(22.0)
        .px(9.0)
        .radius(8.0)
        .fill(if can_capture { t.accent } else { t.bg3 })
        .center()
        .opacity(if can_capture { 1.0 } else { 0.55 })
        .focusable(can_capture)
        .disabled(!can_capture)
        .role("button")
        .label("单次抓取")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                let _ = la.trigger_capture();
            }
        })
        .child(
            text("● 单次抓取")
                .font(tokens::UI_11)
                .color(if can_capture { Color::srgb(0x0B1120) } else { t.text3 })
                .max_lines(1),
        );

    row()
        .key("la-pane-actions")
        .w_full()
        .min_h(PANE_ACTIONS_H)
        .px(12.0)
        .py(4.0)
        .fill(t.bg2)
        .border_sides([0.5, 0.0, 0.5, 0.0], t.border1)
        .gap(6.0)
        .flex_wrap()
        .items_center()
        .justify_between()
        .child(
            row()
                .gap(5.0)
                .flex_wrap()
                .items_center()
                .child(seg)
                .child(chip_button(
                    "la-mode-chip",
                    la.mode.chip_label(),
                    t,
                    false,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.toggle_mode();
                        }
                    },
                ))
                .child(chip_button(
                    "la-clock-chip",
                    la.clock.chip_label(),
                    t,
                    false,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.cycle_clock();
                        }
                    },
                ))
                .child(chip_button(
                    "la-decode-chip",
                    "SPI 解码",
                    t,
                    la.show_decode,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.toggle_decode();
                        }
                    },
                )),
        )
        .child(
            row()
                .gap(5.0)
                .flex_wrap()
                .items_center()
                .child(chip_button(
                    "la-obs-chip",
                    obs_label,
                    t,
                    false,
                    la.obs_open && !anomaly,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.toggle_obs();
                        }
                    },
                ))
                .child(chip_button(
                    "la-zoom-in",
                    "放大",
                    t,
                    false,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.zoom_around(0.5, 0.72);
                        }
                    },
                ))
                .child(chip_button(
                    "la-zoom-out",
                    "缩小",
                    t,
                    false,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.zoom_around(0.5, 1.38);
                        }
                    },
                ))
                .child(chip_button(
                    "la-reset-view",
                    "复位视图",
                    t,
                    false,
                    false,
                    false,
                    |s, _| {
                        if let Some(la) = s.logic_analyzer.as_mut() {
                            la.reset_view();
                        }
                    },
                ))
                .child(capture_btn),
        )
}

fn observation_drawer(la: &LogicAnalyzerState, t: &tokens::Tokens) -> El {
    let c = &la.capture.counters;
    let anomaly = c.has_anomaly();
    let status_text = if anomaly { "存在硬件异常计数" } else { "硬件完整" };
    let status_color = if anomaly { t.warn_ink } else { t.success_ink };
    let dot_color = if anomaly { t.warn } else { t.success };
    let rate_text = match c.rate_mb_s() {
        Some(r) => format!("{r:.2} MiB/s"),
        None => "—".to_string(),
    };
    col()
        .key("la-obs-drawer")
        .w_full()
        .px(14.0)
        .py(6.0)
        .gap(2.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
        .child(
            row()
                .w_full()
                .min_h(20.0)
                .items_center()
                .justify_between()
                .gap(8.0)
                .child(
                    row()
                        .gap(6.0)
                        .items_center()
                        .child(el().size(6.0, 6.0).radius(3.0).fill(dot_color))
                        .child(
                            text(format!(
                                "PSSI+GPDMA1 · ovr={} · dma_err={} · seq_gaps={} · dropped={} B",
                                c.ovr, c.dma_err, c.seq_gaps, c.dropped_bytes
                            ))
                            .font(tokens::MONO_11)
                            .color(t.text2)
                            .max_lines(1)
                            .truncate(),
                        ),
                )
                .child(text(status_text).font(tokens::UI_11).color(status_color).max_lines(1)),
        )
        .child(
            row()
                .w_full()
                .min_h(20.0)
                .items_center()
                .justify_between()
                .gap(8.0)
                .child(
                    text(format!(
                        "SKYL 回传 · {} B / {:.1} ms = {}（{} 帧）",
                        crate::log_model::with_commas(c.transfer_bytes as usize),
                        if c.transfer_ms.is_finite() { c.transfer_ms } else { 0.0 },
                        rate_text,
                        crate::log_model::with_commas(c.frames as usize)
                    ))
                    .font(tokens::MONO_11)
                    .color(t.text2)
                    .max_lines(1)
                    .truncate(),
                )
                .child(
                    text(la.source_label.clone())
                        .font(tokens::UI_11)
                        .color(t.text3)
                        .max_lines(1),
                ),
        )
}

fn waveform_viewport(
    la: &LogicAnalyzerState,
    t: &tokens::Tokens,
    geom: WaveformGeometry,
) -> El {
    let (shape, ruler_labels, decode_overlays) = build_waveform_shape(la, geom, t);
    let mut layer = el()
        .key("la-wave-viewport")
        .w_full()
        .grow(1.0)
        .min_h(160.0)
        .fill(t.bg0)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .clip_corners([0.0; 4])
        .child(
            canvas(shape)
                .key("la-wave-canvas")
                .absolute(0.0, 0.0)
                .size(geom.total_w, geom.total_h),
        );

    // Ruler tick labels
    for (idx, (x, label)) in ruler_labels.into_iter().enumerate() {
        let tx = (x - 24.0).clamp(geom.plot_x0, (geom.total_w - 52.0).max(geom.plot_x0));
        layer = layer.child(
            text(label)
                .key(format!("la-tick-{idx}"))
                .absolute(tx, 5.0)
                .font(tokens::MONO_11)
                .color(t.text3)
                .max_lines(1),
        );
    }

    // Channel labels on left column
    for ch in 0..geom.ch_count {
        let y_top = geom.plot_y0 + ch as f32 * geom.row_h;
        let lbl_y = y_top + (geom.row_h - 14.0).max(0.0) * 0.5;
        let font = if geom.ch_count > 8 || geom.label_w < 90.0 {
            tokens::UI_10_5
        } else {
            tokens::MONO_11
        };
        layer = layer.child(
            text(la.capture.channel_name(ch).to_string())
                .key(format!("la-ch-label-{ch}"))
                .absolute(13.0, lbl_y)
                .w((geom.label_w - 16.0).max(40.0))
                .font(font)
                .color(t.text2)
                .max_lines(1)
                .truncate(),
        );
    }

    // Lightweight protocol decode bubble overlays
    for (idx, (bx, by, bw, label, border_color)) in decode_overlays.into_iter().enumerate() {
        let bh = (geom.row_h * 0.56).max(12.0);
        layer = layer.child(
            row()
                .key(format!("la-decode-bubble-{idx}"))
                .absolute(bx, by)
                .size(bw, bh)
                .fill(t.bg2.alpha(0.92))
                .border(0.8, border_color)
                .radius(3.0)
                .center()
                .child(
                    text(label)
                        .font(tokens::UI_10_5)
                        .color(t.text1)
                        .max_lines(1),
                ),
        );
    }

    // Empty / disconnected overlay notice
    if la.capture.samples.is_empty() {
        let msg = if la.capture.connection == ConnectionState::Disconnected {
            "数据源已断开 · 暂无数字样本"
        } else {
            "暂无采样数据 · 点击单次抓取获取"
        };
        layer = layer.child(
            row()
                .key("la-wave-empty")
                .absolute(geom.plot_x0 + 16.0, geom.plot_y0 + geom.plot_h * 0.42)
                .px(10.0)
                .py(6.0)
                .radius(8.0)
                .fill(t.bg2)
                .border(0.5, t.border2)
                .child(text(msg).font(tokens::UI_12).color(t.text2)),
        );
    }

    layer
}

fn op_stream_panel(la: &LogicAnalyzerState, t: &tokens::Tokens, compact: bool) -> El {
    let stream_h = if compact { 76.0 } else { 96.0 };
    let mut list = col()
        .key("la-op-stream")
        .w_full()
        .h(stream_h)
        .px(14.0)
        .py(5.0)
        .gap(2.0)
        .fill(t.bg0)
        .scroll(ScrollSpec { stick_bottom: true });

    for (idx, item) in la.op_logs.iter().enumerate() {
        let (role_bg, role_fg) = match item.actor {
            OpActor::Agent => (t.accent_soft, t.accent_ink),
            OpActor::Device => (t.success_soft, t.success_ink),
            OpActor::Human => (t.warn_soft, t.warn_ink),
        };
        let txt_color = match item.tone {
            OpTone::Ok => t.success_ink,
            OpTone::Command => t.accent_ink,
            OpTone::Warn => t.warn_ink,
            OpTone::Normal => t.text2,
        };
        list = list.child(
            row()
                .key(format!("la-op-row-{idx}"))
                .w_full()
                .min_h(19.0)
                .gap(8.0)
                .items_center()
                .child(
                    text(item.timestamp_label.clone())
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .w(58.0)
                        .max_lines(1),
                )
                .child(
                    row()
                        .h(17.0)
                        .min_w(44.0)
                        .px(6.0)
                        .radius(4.0)
                        .fill(role_bg)
                        .center()
                        .child(text(item.actor.label()).font(tokens::UI_10_5).color(role_fg)),
                )
                .child(
                    text(item.fact.clone())
                        .font(tokens::MONO_11)
                        .color(txt_color)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    list
}

fn bottom_measurement_bar(la: &LogicAnalyzerState, t: &tokens::Tokens) -> El {
    let m = la.measurement();
    let meas_text = row()
        .gap(10.0)
        .flex_wrap()
        .items_center()
        .child(
            text(format!(
                "T1–T2 {}–{}",
                format_time_us(m.t1_us),
                format_time_us(m.t2_us)
            ))
            .font(tokens::MONO_11)
            .color(t.text2),
        )
        .child(
            text(format!("Δt {} ({})", format_time_us(m.dt_us), m.freq_label))
                .font(tokens::MONO_11)
                .color(t.accent_ink),
        )
        .child(
            text(format!("D0 上升沿 {}", m.d0_rising_edges))
                .font(tokens::MONO_11)
                .color(t.text2),
        )
        .child(
            text(format!("D0 占空比 {:.1}%", m.d0_duty_pct))
                .font(tokens::MONO_11)
                .color(t.text2),
        );

    let mut right = row().gap(6.0).items_center();
    if let Some(status) = la.last_status.as_deref() {
        right = right.child(
            text(status)
                .key("la-bottom-status")
                .font(tokens::UI_11)
                .color(t.success_ink)
                .max_lines(1),
        );
    }
    right = right
        .child(
            row()
                .key("la-pin-meas")
                .h(24.0)
                .px(9.0)
                .radius(7.0)
                .fill(t.bg3)
                .border(0.5, t.border2)
                .center()
                .focusable(true)
                .role("button")
                .label("记入时间线")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        la.pin_measurement();
                    }
                })
                .child(text("记入时间线").font(tokens::UI_11).color(t.text2).max_lines(1)),
        )
        .child(
            row()
                .key("la-export-csv")
                .h(24.0)
                .px(9.0)
                .radius(7.0)
                .fill(t.bg3)
                .border(0.5, t.border2)
                .center()
                .focusable(true)
                .role("button")
                .label("导出 CSV")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        let _ = la.export_current_csv();
                    }
                })
                .child(text("导出 CSV").font(tokens::UI_11).color(t.text2).max_lines(1)),
        )
        .child(
            row()
                .key("la-copy-summary")
                .h(24.0)
                .px(9.0)
                .radius(7.0)
                .fill(t.accent)
                .center()
                .focusable(true)
                .role("button")
                .label("复制摘要")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        let _ = la.copy_summary();
                    }
                })
                .child(
                    text("复制摘要")
                        .font(tokens::UI_11)
                        .color(Color::srgb(0x0B1120))
                        .max_lines(1),
                ),
        );

    row()
        .key("la-bottom-bar")
        .w_full()
        .min_h(BOTTOM_BAR_H)
        .px(12.0)
        .py(5.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .gap(8.0)
        .flex_wrap()
        .items_center()
        .justify_between()
        .child(meas_text)
        .child(right)
}

/// Render the 8/16-bit digital logic analyzer primary pane inside Rune's content area.
pub(crate) fn logic_pane(
    s: &State,
    t: &tokens::Tokens,
    avail_w: f32,
    avail_h: f32,
) -> El {
    let Some(la) = s.logic_analyzer.as_ref() else {
        return el().key("la-pane-empty");
    };
    let compact = avail_h < 420.0;
    let header_est = if compact { 44.0 } else { 54.0 };
    let obs_est = if la.obs_open { 54.0 } else { 0.0 };
    let op_est = if compact { 76.0 } else { 96.0 };
    let wave_h = (avail_h - header_est - PANE_ACTIONS_H - obs_est - op_est - BOTTOM_BAR_H)
        .max(160.0);
    let geom = compute_waveform_geometry(avail_w, wave_h, la.width);

    let mut pane = col()
        .key("la-primary-pane")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .child(session_header(la, t, compact))
        .child(pane_actions_bar(la, t));
    if la.obs_open {
        pane = pane.child(observation_drawer(la, t));
    }
    pane.child(waveform_viewport(la, t, geom))
        .child(op_stream_panel(la, t, compact))
        .child(bottom_measurement_bar(la, t))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn find_el<'a>(elements: &'a [rune::ElementInfo], key: &str) -> Option<&'a rune::ElementInfo> {
        elements.iter().find(|e| !e.exiting && e.key.as_deref() == Some(key))
    }

    fn has_text(elements: &[rune::ElementInfo], needle: &str) -> bool {
        elements.iter().any(|e| {
            !e.exiting
                && (e.text.as_deref().is_some_and(|s| s.contains(needle))
                    || e.label.as_deref().is_some_and(|s| s.contains(needle)))
        })
    }

    fn rects_overlap(a: &rune::ElementInfo, b: &rune::ElementInfo) -> bool {
        let [ax0, ay0, aw, ah] = a.rect;
        let [bx0, by0, bw, bh] = b.rect;
        let ax1 = ax0 + aw;
        let ay1 = ay0 + ah;
        let bx1 = bx0 + bw;
        let by1 = by0 + bh;
        ax0 < bx1 - 0.5 && ax1 > bx0 + 0.5 && ay0 < by1 - 0.5 && ay1 > by0 + 0.5
    }

    fn render_la(s: State, w: f32, h: f32) -> Vec<rune::ElementInfo> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.elements()
    }

    fn la_state(width: LogicWidth) -> State {
        let mut s = State::default();
        s.logic_analyzer = Some(LogicAnalyzerState::mock(width));
        s.selected = true;
        s.tab_open = true;
        s.host_mode = true;
        s.host_preview = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_sessions = vec![
            crate::r1_scene_session("la-1", "并口采集 · PSSI", "MI_05", 0, "demo", "logic", "open", "online", "human", "", 1730000000000.0),
            crate::r1_scene_session("s2", "COM23 · 启动日志", "COM23", 115200, "demo", "serial", "open", "online", "human", "", 1730000000000.0),
        ];
        s.host_tabs = vec!["la-1".into(), "s2".into()];
        s.host_selected = Some("la-1".into());
        let mut buf = crate::SessionBuffer::default();
        buf.lines.push_back(crate::log_model::LogLine::new(
            1,
            "[SPI-FLASH] JEDEC=0xEF 0x40 0x18".into(),
        ));
        s.host_buffers.insert("s2".into(), buf);
        s
    }

    #[test]
    fn mock_data_source_produces_deterministic_digital_samples_and_no_adc_text() {
        let mut src = MockLogicDataSource::default();
        assert!(src.is_mock());
        let req = LogicCaptureRequest {
            width: LogicWidth::Bits16,
            mode: CaptureMode::Burst1MiB,
            clock: ClockSource::ExternalPdck,
            capture_seq: 0,
        };
        let cap_a = src.capture(&req).expect("capture succeeds");
        let cap_b = src.capture(&req).expect("capture succeeds");
        assert_eq!(cap_a.samples.len(), 5000);
        assert_eq!(cap_a.samples, cap_b.samples, "deterministic mock");
        assert_eq!(cap_a.decode_bubbles.len(), 8);
        assert!(!cap_a.counters.has_anomaly());
        for name in &cap_a.channel_names {
            assert!(!name.to_uppercase().contains("ADC"));
        }
        let s = la_state(LogicWidth::Bits8);
        let els = render_la(s, 1280.0, 820.0);
        assert!(!has_text(&els, "ADC"));
        assert!(!has_text(&els, "12-bit"));
        assert!(!has_text(&els, "电压"));
    }

    #[test]
    fn host_mode_never_shows_mock_logic_analyzer_unconditionally() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert!(s.logic_analyzer.is_none());
        let els = render_la(s, 1280.0, 820.0);
        assert!(find_el(&els, "la-primary-pane").is_none());
    }

    #[test]
    fn measurement_math_computes_exact_dt_freq_edges_and_duty() {
        let la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        let m = measure_window(&la.capture, 28.0, 60.0);
        assert!((m.dt_us - 32.0).abs() < 1e-6);
        assert_eq!(m.freq_label, "31.25 kHz");
        // SPI SCK runs at 250 kHz (4 us period) across 28..60 us => 8 cycles => 8 rising edges.
        assert_eq!(m.d0_rising_edges, 8);
        assert!((m.d0_duty_pct - 50.0).abs() < 2.0);
    }

    #[test]
    fn zoom_and_pan_stay_strictly_bounded() {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        for _ in 0..40 {
            la.zoom_around(0.5, 0.5);
        }
        assert!(la.view_end_us - la.view_start_us >= MIN_SPAN_US - 1e-6);
        assert!(la.view_start_us >= 0.0);
        assert!(la.view_end_us <= 200.0 + 1e-6);

        for _ in 0..10 {
            la.zoom_around(0.5, 4.0);
        }
        assert!((la.view_start_us - 0.0).abs() < 1e-6);
        assert!((la.view_end_us - 200.0).abs() < 1e-6);

        la.zoom_around(0.25, 0.25);
        la.pan_by_ratio(-10.0);
        assert!((la.view_start_us - 0.0).abs() < 1e-6);
        la.pan_by_ratio(10.0);
        assert!((la.view_end_us - 200.0).abs() < 1e-6);
    }

    #[test]
    fn non_finite_and_huge_timestamps_and_empty_capture_are_safe() {
        assert_eq!(format_time_us(f64::NAN), "—");
        assert_eq!(format_time_us(f64::INFINITY), "—");
        assert_eq!(format_freq_from_dt(0.0), "—");
        assert_eq!(format_freq_from_dt(-5.0), "—");
        assert_eq!(format_freq_from_dt(f64::NAN), "—");
        let (s, e) = sanitize_time_window(f64::NAN, f64::INFINITY, 0.0, 200.0);
        assert_eq!((s, e), (0.0, 200.0));
        let (hs, he) = sanitize_time_window(1e30, -1e30, 0.0, 200.0);
        assert_eq!((hs, he), (0.0, 200.0));

        let empty_src = MockLogicDataSource::default().with_empty();
        let mut la = LogicAnalyzerState::from_source(Box::new(empty_src), LogicWidth::Bits8);
        assert!(la.capture.samples.is_empty());
        let m = la.measurement();
        assert_eq!(m.sample_count, 0);
        assert_eq!(m.freq_label, "—");
        let csv = la.export_current_csv();
        assert!(csv.contains("time_us,word_hex,D0"));
        assert_eq!(csv.lines().filter(|l| !l.starts_with('#')).count(), 1);
    }

    #[test]
    fn overflow_and_disconnect_state_machine_constraints() {
        let ovr_counters = HardwareCounters {
            ovr: 4,
            dma_err: 2,
            seq_gaps: 7,
            dropped_bytes: 2048,
            transfer_bytes: 524_288,
            transfer_ms: 50.0,
            frames: 1024,
        };
        let src = MockLogicDataSource::default().with_overflow(ovr_counters);
        let mut la = LogicAnalyzerState::from_source(Box::new(src), LogicWidth::Bits8);
        assert!(la.capture.counters.has_anomaly());
        la.toggle_obs();
        let mut s = la_state(LogicWidth::Bits8);
        s.logic_analyzer = Some(la);
        let els = render_la(s, 1280.0, 820.0);
        assert!(has_text(&els, "ovr=4"));
        assert!(has_text(&els, "dma_err=2"));
        assert!(has_text(&els, "seq_gaps=7"));
        assert!(has_text(&els, "dropped=2048 B"));

        let disc_src = MockLogicDataSource::default().with_disconnected();
        let mut disc = LogicAnalyzerState::from_source(Box::new(disc_src), LogicWidth::Bits8);
        assert!(!disc.can_capture());
        assert!(disc.trigger_capture().is_err());
        assert_eq!(disc.capture.connection, ConnectionState::Disconnected);
    }

    #[test]
    fn csv_export_matches_width_and_cursor_metadata() {
        let mut la8 = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la8.set_cursors(28.0, 60.0);
        let csv8 = la8.export_current_csv();
        assert!(csv8.contains("time_us,word_hex,D0,D1,D2,D3,D4,D5,D6,D7\n"));
        assert!(!csv8.contains(",D8"));
        assert!(csv8.contains("d0_rising_edges=8"));

        let mut la16 = LogicAnalyzerState::mock(LogicWidth::Bits16);
        let csv16 = la16.export_current_csv();
        assert!(csv16.contains(",D15\n"));
    }

    #[test]
    fn offscreen_layout_bounds_8ch_16ch_1024x640_and_splits_no_overlap() {
        // 1) 8-channel at 1024x640
        let els = render_la(la_state(LogicWidth::Bits8), 1024.0, 640.0);
        let actions = find_el(&els, "la-pane-actions").expect("actions bar");
        let wave = find_el(&els, "la-wave-viewport").expect("wave viewport");
        let ops = find_el(&els, "la-op-stream").expect("op stream");
        let bottom = find_el(&els, "la-bottom-bar").expect("bottom bar");
        assert!(actions.rect[3] >= PANE_ACTIONS_H - 0.5);
        assert!(bottom.rect[3] >= BOTTOM_BAR_H - 0.5);
        assert!(wave.rect[3] >= 160.0);
        assert!(!rects_overlap(actions, wave));
        assert!(!rects_overlap(wave, ops));
        assert!(!rects_overlap(ops, bottom));
        assert!(find_el(&els, "la-ch-label-7").is_some());
        assert!(find_el(&els, "la-ch-label-8").is_none());

        // 2) 16-channel at 1280x820
        let els16 = render_la(la_state(LogicWidth::Bits16), 1280.0, 820.0);
        assert!(find_el(&els16, "la-ch-label-15").is_some());
        assert!(find_el(&els16, "la-pane-actions").is_some());
        assert!(find_el(&els16, "la-bottom-bar").is_some());

        // 3) Horizontal split at 1024x640
        let mut sh = la_state(LogicWidth::Bits8);
        sh.host_split = Some("s2".into());
        sh.host_split_vertical = false;
        let elsh = render_la(sh, 1024.0, 640.0);
        let primary_h = find_el(&elsh, "la-primary-pane").expect("primary pane");
        let split_h = find_el(&elsh, "split-pane-s2")
            .or_else(|| find_el(&elsh, "split-log-s2"))
            .expect("split pane");
        assert!(!rects_overlap(primary_h, split_h));
        assert!(find_el(&elsh, "la-pane-actions").expect("actions").rect[3] >= PANE_ACTIONS_H - 0.5);
        assert!(find_el(&elsh, "la-bottom-bar").expect("bottom").rect[3] >= BOTTOM_BAR_H - 0.5);

        // 4) Vertical split at 1024x640
        let mut sv = la_state(LogicWidth::Bits8);
        sv.host_split = Some("s2".into());
        sv.host_split_vertical = true;
        let elsv = render_la(sv, 1024.0, 640.0);
        let primary_v = find_el(&elsv, "la-primary-pane").expect("primary pane");
        let split_v = find_el(&elsv, "split-pane-s2")
            .or_else(|| find_el(&elsv, "split-log-s2"))
            .expect("split pane");
        assert!(!rects_overlap(primary_v, split_v));
    }

    #[test]
    fn op_stream_records_pure_facts_and_stays_bounded() {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        let before = la.op_logs.len();
        la.pin_measurement();
        assert_eq!(la.op_logs.len(), before + 1);
        assert!(la.op_logs.last().unwrap().fact.contains("游标记录"));
        for _ in 0..(MAX_OP_LOGS + 30) {
            la.toggle_mode();
        }
        assert!(la.op_logs.len() <= MAX_OP_LOGS);
    }
}
