//! 8/16-bit digital logic analyzer UI (Scheme 2) for Skylight Rune frontend.
//!
//! Pure Rune UI + replaceable `LogicDataSource` trait + deterministic `MockLogicDataSource`.
//! Follows item 326 timebase precision rules: integer sample index is the exact primary axis;
//! seconds/frequency are shown ONLY when the capture has a known exact clock (TIM4 or explicitly
//! calibrated external clock). Unknown or self-clock captures expose sample indices only and
//! never claim "hardware complete" or fabricate nanosecond precision.
//!
//! Does NOT connect to physical hardware or real backend, does NOT write to user directories,
//! and does NOT include any waveform recognition / anomaly alerting algorithms.

use std::fmt::Write as _;

use rune::{
    Color, El, LineCap, LineJoin, Path, ScrollSpec, Shape, StrokeStyle, canvas, col, el, row, text,
};

use crate::{State, tokens};

/// Maximum number of pure-fact operation stream entries retained in memory.
pub const MAX_OP_LOGS: usize = 200;
/// Maximum number of operation stream rows instantiated in one UI frame.
const VISIBLE_OP_ROWS: usize = 24;
/// Maximum samples accepted per capture view (bounded memory/CPU guard).
pub const MAX_CAPTURE_SAMPLES: usize = 250_000;
/// Minimum visible window span in samples.
pub const MIN_SPAN_SAMPLES: usize = 4;
/// Minimum continuous-segment length for reliable period/frequency/edge
/// assessment. Segments shorter than this are still measured sample-exactly
/// inside themselves, but are marked `short` / limited and never spliced.
pub const MIN_RELIABLE_SEGMENT_SAMPLES: usize = 4;
/// Maximum finite timestamp magnitude accepted into axis formatting.
pub const MAX_TIME_US: f64 = 1.0e12;
/// Fixed heights for Scheme 2 chrome bars (never wrap).
pub const PANE_ACTIONS_H: f32 = 34.0;
pub const BOTTOM_BAR_H: f32 = 36.0;
pub const RULER_H: f32 = 22.0;
pub const WAVE_BOTTOM_PAD_H: f32 = 8.0;
pub const LABEL_COL_W_WIDE: f32 = 108.0;
pub const LABEL_COL_W_COMPACT: f32 = 72.0;
/// Maximum decoded bubbles accepted / rendered in one viewport pass.
pub const MAX_DECODE_BUBBLES: usize = 256;
const MAX_RENDERED_BUBBLES: usize = 64;
const MAX_BUBBLE_LABEL_CHARS: usize = 32;
const MAX_CHANNEL_NAME_CHARS: usize = 48;
/// Maximum ruler grid ticks rendered in one viewport pass.
const MAX_RULER_TICKS: usize = 24;
/// Maximum vertices emitted per channel step trace.
const MAX_TRACE_POINTS: usize = 4096;
/// Maximum data rows emitted by CSV export (strict ceiling including rows
/// selected for a lossy display summary when the view span exceeds this cap).
pub const MAX_CSV_ROWS: usize = 5000;
/// Marker terms used by the lossy CSV status disclosure.
const LOSSY_STATUS_ZH: &str = "有损显示摘要";
const LOSSY_STATUS_EN: &str = "lossy display summary";
/// Compact lossy marker kept visible in narrow bottom bars and truncated wide bars.
const LOSSY_STATUS_COMPACT: &str = "有损摘要·短脉冲不保证(lossy)";
/// Below this pane width the bottom measurement bar switches to compact chrome.
const BOTTOM_BAR_NARROW_W: f32 = 560.0;
/// In wide bars below this width the full status competes with the action buttons,
/// so the compact non-truncating lossy marker is shown alongside it.
const BOTTOM_BAR_WIDE_MARKER_W: f32 = 800.0;
/// Readable minimum width reserved for the measurement range text (channel, sample
/// span and time scale). Secondary edge stats and the truncatable lossy status give
/// way before the range drops below this. The elided prefix `D0 [0,6000) Δt=6.00 ms…`
/// is 23 glyphs: ~139px in Consolas (0.55em) and ~152px in Cascadia Mono / Courier
/// New (0.6em, the Windows CI fallback). 180px leaves ~18% margin so a wider system
/// mono font cannot elide the time scale into `Δt=…`.
const BOTTOM_BAR_RANGE_MIN_W: f32 = 180.0;
/// Below this pane width even a single-line narrow bar cannot keep both the compact
/// lossy marker (~141.5px), the four compact actions (~142.9px incl. gaps) and the
/// range minimum with bar padding/gaps (20 + 180 + 8 + 8 + 141.5 + 5 + 142.9 ≈ 506px).
/// The bar switches to a full-width range line above a marker + actions row, so the
/// range keeps the entire bar content width instead of only the leftover slack.
const BOTTOM_BAR_NARROW_STACK_W: f32 = 520.0;
/// In wide lossy bars the range, disclosure (full status and compact wide marker
/// below 800px) and actions cannot share one line while reserving the 180px range
/// minimum until the untruncated status (~503px), four wide actions (~219px), edge
/// stats (~73px), range minimum, padding and gaps fit: ≈1060px (the 1080px threshold
/// keeps a margin above that). Below this the bar stacks a range + disclosure line
/// above the action row and drops edge stats.
const BOTTOM_BAR_WIDE_STACK_W: f32 = 1080.0;
/// Baseline stacking threshold for wide non-lossy bars. A status message shares the single
/// line with the range, the secondary edge stats and the four wide actions; the 5000-row
/// non-lossy export status `CSV 就绪 (5000 行，内存)` is ~127px, the edge stats ~73px and
/// the four wide actions ~219px, so keeping the 180px range minimum needs
/// 20 + 180 + 8 + 72.578 + 8 + 127.281 + 5 + 219.31 ≈ 640px. Below 700px the bar always
/// stacks range + edge stats + status on the first line and the actions on the second.
/// Status strings from `LogicDataSource::reconnect()` / capture errors are arbitrary and
/// unbounded, so at or above this floor the bar does NOT assume the short CSV text: it
/// measures the actual status, edge stats and action widths and also stacks whenever the
/// single line would not fit them. Lossy bars keep their own wider thresholds.
const BOTTOM_BAR_STATUS_STACK_W: f32 = 700.0;
/// Sub-pixel guard added to the measured single-line requirement so floating-point rounding
/// can never put the flex row at exact zero slack with a sub-pixel overlap.
const BOTTOM_BAR_STATUS_FIT_MARGIN: f32 = 0.5;
/// Below this reported width inside the stacked narrow bar the compact marker (~141.5px)
/// and standard compact actions (~142.9px) leave too little room in the actions row:
/// 12 + 141.5 + 6 + 142.9 ≈ 302px against a 285.5px pane. The display layer clamps the
/// width it hands the pane to 320px for the minimum window, so the slim threshold sits
/// just above that clamp. Slimmer action chips (~104.9px) restore ~21px of slack at the
/// 285.5px minimum pane while keeping every label fully visible.
const BOTTOM_BAR_SLIM_ACTIONS_W: f32 = 330.0;
/// Stacked status/marker line height: 13 + 22px action row = 35px, which fits the
/// 36px bar inside its 0.5px top border clip without a 1px top crop.
const BOTTOM_BAR_STACK_FONT: rune::TextStyle = rune::TextStyle::new(10.5, 400.0).lh(13.0);
/// Range text line height inside the stacked bars: 11px mono in a 13px line keeps
/// the range line (13px) + action row (22px) = 35px within the 36px bar.
const BOTTOM_BAR_RANGE_STACK_FONT: rune::TextStyle = rune::TextStyle::new(11.0, 400.0).lh(13.0).mono();
/// Legacy free-text CSV metadata field cap retained for tests; the CSV metadata
/// encoder itself is lossless and never truncates.
#[cfg_attr(not(test), allow(dead_code))]
const MAX_CSV_LABEL_LEN: usize = 128;
/// Pixel threshold for grabbing T1/T2 cursor handles.
const CURSOR_GRAB_PX: f32 = 10.0;

pub(crate) const DEFAULT_CHANNEL_NAMES: [&str; 16] = [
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
    /// External PDCK: rate is UNKNOWN unless explicitly calibrated.
    ExternalPdck,
    /// TIM4 timer clock: known exact rate when `clk_actual_hz > 0`.
    Tim4,
    /// Internal software/GPDMA self-clock: non-uniform, seconds are NOT derivable.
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
            Self::ExternalPdck => "外置 PDCK",
            Self::Tim4 => "TIM4 (PD12→PA6)",
            Self::Internal => "片内自驱 (非均匀)",
        }
    }

    pub fn code(self) -> u8 {
        match self {
            Self::ExternalPdck => 0,
            Self::Tim4 => 1,
            Self::Internal => 2,
        }
    }
}

/// Timebase precision contract aligned with item 326 (`getRateInfo` / `sampleTime`).
#[derive(Clone, Debug, PartialEq)]
pub struct RateInfo {
    pub known: bool,
    pub hz: Option<f64>,
    pub calibrated: bool,
    pub precise: bool,
    pub self_clock: bool,
    pub source: String,
    pub note: String,
}

impl RateInfo {
    /// TIM4 timer clock: known exact rate with `calibrated: false, precise: true` (matches item 326 `getRateInfo`).
    pub fn tim4(hz: f64) -> Self {
        if hz.is_finite() && hz > 0.0 {
            let dt = 1_000_000.0 / hz;
            let exact = dt.is_finite() && dt > 0.0 && dt <= MAX_TIME_US;
            Self {
                known: exact,
                hz: exact.then_some(hz),
                calibrated: false,
                precise: exact,
                self_clock: false,
                source: "TIM4".to_string(),
                note: if exact {
                    format!("TIM4 已知速率 ({:.2} MSPS 精确)", hz / 1_000_000.0)
                } else {
                    "TIM4 速率超出安全显示范围；仅样本索引精确".to_string()
                },
            }
        } else {
            Self::unknown("TIM4 速率无效；仅样本索引精确")
        }
    }

    pub fn external_calibrated(hz: f64) -> Self {
        if hz.is_finite() && hz > 0.0 {
            let dt = 1_000_000.0 / hz;
            let exact = dt.is_finite() && dt > 0.0 && dt <= MAX_TIME_US;
            Self {
                known: exact,
                hz: exact.then_some(hz),
                calibrated: exact,
                precise: exact,
                self_clock: false,
                source: "external-calibrated".to_string(),
                note: if exact {
                    format!("外置时钟已标定 ({:.2} MSPS)", hz / 1_000_000.0)
                } else {
                    "外置标定速率超出安全显示范围；仅样本索引精确".to_string()
                },
            }
        } else {
            Self::external_uncalibrated()
        }
    }

    pub fn external_uncalibrated() -> Self {
        Self {
            known: false,
            hz: None,
            calibrated: false,
            precise: false,
            self_clock: false,
            source: "external-uncalibrated".to_string(),
            note: "外置时钟未标定；仅样本索引精确，不推算秒值".to_string(),
        }
    }

    pub fn self_clock(note: impl Into<String>) -> Self {
        Self {
            known: false,
            hz: None,
            calibrated: false,
            precise: false,
            self_clock: true,
            source: "self-clock".to_string(),
            note: note.into(),
        }
    }

    pub fn unknown(note: impl Into<String>) -> Self {
        Self {
            known: false,
            hz: None,
            calibrated: false,
            precise: false,
            self_clock: false,
            source: "unknown".to_string(),
            note: note.into(),
        }
    }

    /// True only when exact seconds/dt may be derived from integer sample indices AND `dt_us <= MAX_TIME_US`.
    pub fn is_exact(&self) -> bool {
        !self.self_clock
            && self.known
            && (self.precise || self.calibrated)
            && self.hz.is_some_and(|hz| {
                if !hz.is_finite() || hz <= 0.0 {
                    return false;
                }
                let dt = 1_000_000.0 / hz;
                dt.is_finite() && dt > 0.0 && dt <= MAX_TIME_US
            })
    }

    /// Exact sample period in microseconds, or `None` when unknown / self-clock.
    pub fn dt_us(&self) -> Option<f64> {
        if !self.is_exact() {
            return None;
        }
        let dt = 1_000_000.0 / self.hz?;
        (dt.is_finite() && dt > 0.0 && dt <= MAX_TIME_US).then_some(dt)
    }

    pub fn badge_label(&self) -> String {
        if let Some(hz) = self.hz.filter(|_| self.is_exact()) {
            let label = if hz >= 1_000_000.0 {
                format!("{:.2} MSPS", hz / 1_000_000.0)
            } else if hz >= 1_000.0 {
                format!("{:.2} kSPS", hz / 1_000.0)
            } else {
                format!("{hz:.0} SPS")
            };
            format!("{} · {label}", self.source)
        } else if self.self_clock {
            "自时钟 · 仅样本索引".to_string()
        } else {
            "速率未知 · 仅样本索引".to_string()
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
    pub seq: u64,
    pub capture_id: u64,
    pub timestamp_label: String,
    pub actor: OpActor,
    pub fact: String,
    pub tone: OpTone,
}

/// Lightweight protocol decode bubble hook (optional overlay supplied by data source).
/// Indexed by exact sample indices `[start_idx, end_idx)`.
#[derive(Clone, Debug, PartialEq)]
pub struct ProtocolBubble {
    pub channel: usize,
    pub start_idx: usize,
    pub end_idx: usize,
    pub label: String,
}

/// One continuous run of samples in the concatenated capture vector.
/// Indices are concatenated sample indices `[start, end)` (not original
/// timeline positions across a gap).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SampleSegment {
    pub start: usize,
    pub end: usize,
}

impl SampleSegment {
    pub fn len(self) -> usize {
        self.end.saturating_sub(self.start)
    }

    pub fn is_empty(self) -> bool {
        self.end <= self.start
    }

    pub fn contains(self, idx: usize) -> bool {
        self.start <= idx && idx < self.end
    }
}

/// A discontinuity in the concatenated sample stream, aligned with item 338
/// backend `breaks` / `gapRanges` semantics.
///
/// `start_sample` / `end_sample` are concatenated sample indices. Missing
/// duration is unknown, so ordinary breaks are zero-width boundaries
/// (`start_sample == end_sample`): samples before and after are adjacent in the
/// vector but NOT continuous in the original capture timeline. An excluded
/// range (`end_sample > start_sample`) removes corrupted samples (for example a
/// 16-bit break falling inside a sample). `taint_to_end` is the fail-closed
/// break-table overflow sentinel: the suffix from `start_sample` onward is
/// untrusted and excluded from measurement.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptureGap {
    pub start_sample: usize,
    pub end_sample: usize,
    pub at_sample: usize,
    pub reasons: Vec<String>,
    pub taint_to_end: bool,
    pub overflow: bool,
    pub aligned: bool,
}

impl CaptureGap {
    pub fn boundary(at_sample: usize, reason: &str) -> Self {
        Self {
            start_sample: at_sample,
            end_sample: at_sample,
            at_sample,
            reasons: vec![reason.to_string()],
            taint_to_end: false,
            overflow: false,
            aligned: true,
        }
    }

    pub fn excluded_range(
        start_sample: usize,
        end_sample: usize,
        at_sample: usize,
        reason: &str,
    ) -> Self {
        if end_sample < start_sample {
            // Malformed range: never silently collapse to a zero-width break at
            // `start_sample` (which would leave earlier windows "reliable").
            // Fail closed by tainting the capture suffix and recording the raw
            // endpoints for diagnostics.
            let marker = format!(
                "invalid-excluded-range(start={start_sample},end={end_sample})"
            );
            let mut reasons = vec![marker.clone()];
            if !reason.trim().is_empty() && reason != marker {
                reasons.push(reason.to_string());
            }
            return Self {
                start_sample: 0,
                end_sample: 0,
                at_sample,
                reasons,
                taint_to_end: true,
                overflow: false,
                aligned: false,
            };
        }
        Self {
            start_sample,
            end_sample,
            at_sample,
            reasons: vec![reason.to_string()],
            taint_to_end: false,
            overflow: false,
            aligned: true,
        }
    }

    pub fn taint_to_end(at_sample: usize, reason: &str) -> Self {
        Self {
            start_sample: at_sample,
            end_sample: at_sample,
            at_sample,
            reasons: vec![reason.to_string()],
            taint_to_end: true,
            overflow: true,
            aligned: true,
        }
    }

    pub fn reason(&self) -> &str {
        self.reasons.first().map(String::as_str).unwrap_or("discontinuity")
    }

    pub fn is_zero_width(&self) -> bool {
        self.end_sample <= self.start_sample
    }
}

/// Continuity layout in concatenated sample-index space.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CaptureContinuity {
    /// Gap positions are known. `segments` are the continuous runs inside the
    /// requested range; `gap_ranges` are the gaps that split or exclude samples
    /// in that range; `crosses_gap` is true when the range is not one continuous
    /// run or contains excluded/tentatively-tainted samples.
    Known {
        segments: Vec<SampleSegment>,
        gap_ranges: Vec<CaptureGap>,
        crosses_gap: bool,
    },
    /// At least one gap position is unknown (fail-closed). Continuity MUST NOT
    /// be asserted and measurement must not return unqualified reliable values.
    UnknownGapPositions { reason: String },
}

/// Loss counter class that a known gap position can serve as evidence for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LossKind {
    SeqGap,
    DroppedBytes,
    Ovr,
}

/// Structured source-supplied reconciliation coverage for one loss counter.
///
/// The producer asserts `covered_amount` events/bytes are accounted for by the
/// listed `positions` (`[start_sample, end_sample]` point or range references).
/// Each referenced position must be in bounds and overlap a valid, non-reversed
/// gap in `LogicCapture::gaps` whose reasons classify as the same loss kind.
/// The bare `*_located` boolean flags are never accepted as proof on their own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GapLossCoverage {
    pub covered_amount: u64,
    pub positions: Vec<(usize, usize)>,
}

impl GapLossCoverage {
    pub fn for_ranges(covered_amount: u64, positions: Vec<(usize, usize)>) -> Self {
        Self {
            covered_amount,
            positions,
        }
    }
}

/// Snapshot produced by a `LogicDataSource`.
#[derive(Clone, Debug)]
pub struct LogicCapture {
    pub capture_id: u64,
    pub device_label: String,
    pub width: LogicWidth,
    pub mode: CaptureMode,
    pub clk_src: ClockSource,
    pub rate: RateInfo,
    pub origin_us: f64,
    pub samples: Vec<u16>,
    pub reported_sample_count: u64,
    pub complete: bool,
    pub timeout: bool,
    pub integrity_reasons: Vec<String>,
    pub counters: HardwareCounters,
    pub connection: ConnectionState,
    pub channel_names: Vec<String>,
    pub decode_bubbles: Vec<ProtocolBubble>,
    /// Known discontinuity/gap ranges in concatenated sample-index space
    /// (item 338 `breaks` / `gapRanges` semantics).
    pub gaps: Vec<CaptureGap>,
    /// Explicit fail-closed marker for gaps known to exist whose positions are
    /// unknown (for example `seq_gaps > 0` without break offsets). When set (or
    /// derived from unreconciled loss counters), no window may claim continuity.
    /// This field stores only explicit/source-provided markers; derived
    /// unreconciled-counter state is computed dynamically by
    /// `unknown_gap_position_reason()` and never materialized here.
    pub unknown_gap_reason: Option<String>,
    /// Source-supplied complete reconciliation proof for `counters.seq_gaps`:
    /// `true` asserts every sequence-gap event counted by the producer has been
    /// located and represented in `gaps`. This is a provenance proof, never
    /// inferred from `seq_gaps == gaps.len()` count equality.
    pub seq_gaps_located: bool,
    /// Source-supplied complete reconciliation proof for `counters.dropped_bytes`.
    pub dropped_bytes_located: bool,
    /// Source-supplied complete reconciliation proof for `counters.ovr`.
    pub ovr_located: bool,
    /// Structured provenance coverage for `counters.seq_gaps` (preferred
    /// proof): coverage amount plus gap position references. When `None`, the
    /// legacy boolean flag only reconciles if typed `seq-gap` gap positions in
    /// `gaps` derive sufficient coverage.
    pub seq_gap_coverage: Option<GapLossCoverage>,
    /// Structured provenance coverage for `counters.dropped_bytes`.
    pub dropped_byte_coverage: Option<GapLossCoverage>,
    /// Structured provenance coverage for `counters.ovr`.
    pub ovr_coverage: Option<GapLossCoverage>,
}

#[cfg(test)]
std::thread_local! {
    static CONTINUITY_EXCLUDED_COMPARISONS: std::cell::Cell<usize> =
        const { std::cell::Cell::new(0) };
}

impl LogicCapture {
    /// Returns a safe, finite origin timestamp in microseconds (only meaningful when `rate.is_exact()`).
    pub fn safe_origin_us(&self) -> f64 {
        if self.origin_us.is_finite() {
            self.origin_us.clamp(-MAX_TIME_US, MAX_TIME_US)
        } else {
            0.0
        }
    }

    pub fn sample_len(&self) -> usize {
        self.samples.len()
    }

    /// Capture-level proof that concatenated sample indices map linearly onto
    /// absolute time. Requires an exact clock AND no known discontinuity of any
    /// kind (zero-width break, excluded range, taint-to-end, overflow) AND no
    /// unknown-gap-position reason anywhere in the capture.
    pub fn absolute_time_axis_available(&self) -> bool {
        self.rate.is_exact()
            && self.gaps.is_empty()
            && !self.gaps
                .iter()
                .any(|gap| gap.taint_to_end || gap.overflow || gap.end_sample < gap.start_sample)
            && self.unknown_gap_position_reason().is_none()
            && self.counters.ovr == 0
            && self.counters.seq_gaps == 0
            && self.counters.dropped_bytes == 0
    }

    /// Short machine-readable reason why absolute time is unavailable.
    fn time_axis_fallback_reason(&self) -> String {
        if !self.rate.is_exact() {
            return if self.rate.self_clock {
                "self-clock".to_string()
            } else {
                "rate-unknown".to_string()
            };
        }
        if self
            .gaps
            .iter()
            .any(|gap| gap.taint_to_end || gap.overflow || gap.end_sample < gap.start_sample)
        {
            return "taint-to-end".to_string();
        }
        if let Some(reason) = self.unknown_gap_position_reason() {
            return reason;
        }
        if !self.gaps.is_empty() {
            return "known-gap".to_string();
        }
        if self.counters.ovr > 0 {
            return format!("ovr={}", self.counters.ovr);
        }
        "not-provable".to_string()
    }

    pub fn exact_sample_time_us(&self, sample_idx: usize) -> Option<f64> {
        if !self.absolute_time_axis_available() {
            return None;
        }
        let dt = self.rate.dt_us()?;
        let t = self.safe_origin_us() + sample_idx as f64 * dt;
        t.is_finite().then(|| t.clamp(-MAX_TIME_US, MAX_TIME_US))
    }

    pub fn channel_name(&self, ch: usize) -> &str {
        self.channel_names
            .get(ch)
            .map(String::as_str)
            .or_else(|| DEFAULT_CHANNEL_NAMES.get(ch).copied())
            .unwrap_or("D?")
    }

    /// Map a microsecond timestamp to a sample index when exact rate is known.
    /// Returns `samples.len()` (exclusive end) if `rel / dt` overflows to `+inf`.
    pub fn time_to_index(&self, t_us: f64) -> Option<usize> {
        if !self.absolute_time_axis_available() {
            return None;
        }
        let dt = self.rate.dt_us()?;
        if self.samples.is_empty() || !t_us.is_finite() {
            return Some(0);
        }
        let rel = t_us - self.safe_origin_us();
        if rel <= 0.0 {
            return Some(0);
        }
        let q = rel / dt;
        if !q.is_finite() || q >= self.samples.len() as f64 {
            Some(self.samples.len())
        } else {
            Some(q.floor() as usize)
        }
    }

    /// Return the unknown-gap reason when loss counters prove gaps exist but no
    /// break positions were supplied. An explicit `unknown_gap_reason` always
    /// wins (fail-closed), even if some known gaps are also present.
    pub fn unknown_gap_position_reason(&self) -> Option<String> {
        if let Some(reason) = self.unknown_gap_reason.as_deref() {
            // Blankness detection is deliberately separate from the value:
            // the explicit marker is returned verbatim so leading/trailing
            // whitespace and control bytes survive into structured summaries
            // and lossless CSV export. Only the derived counters below carry
            // normalized numbering text.
            if !reason.trim().is_empty() {
                return Some(reason.to_string());
            }
        }
        self.derived_unknown_gap_reason()
    }

    /// True when any reason on `gap` marks the break-table taint sentinel.
    /// This is a gap-level classification, so a merged/co-located reason such
    /// as `break-table-overflow-ovr` or a companion `"ovr"` entry still makes
    /// the whole gap a sentinel.
    fn gap_is_break_table_sentinel(gap: &CaptureGap) -> bool {
        gap.reasons
            .iter()
            .any(|reason| reason.to_ascii_lowercase().contains("break-table-overflow"))
    }

    /// True when `gap` carries reason evidence for `kind`. A break-table
    /// overflow sentinel gap (any reason containing `break-table-overflow`)
    /// NEVER counts as hardware-`ovr` evidence, even when another reason on
    /// the same gap mentions `ovr`/`overflow`. Real hardware OVR and a
    /// break-table overflow can coexist only as separate gaps.
    fn gap_matches_loss_kind(gap: &CaptureGap, kind: LossKind) -> bool {
        if kind == LossKind::Ovr && Self::gap_is_break_table_sentinel(gap) {
            return false;
        }
        gap.reasons.iter().any(|reason| {
            let lower = reason.to_ascii_lowercase();
            match kind {
                LossKind::SeqGap => lower.contains("seq"),
                LossKind::DroppedBytes => lower.contains("drop"),
                LossKind::Ovr => lower.contains("ovr") || lower.contains("overflow"),
            }
        })
    }

    /// A gap can serve as evidence only when it is a well-formed range whose
    /// endpoints (and anchor) lie inside the capture.
    fn gap_location_is_valid(gap: &CaptureGap, len: usize) -> bool {
        gap.end_sample >= gap.start_sample
            && gap.start_sample <= len
            && gap.end_sample <= len
            && gap.at_sample <= len
    }

    /// Whether a coverage reference intersects `gap` with real sample
    /// semantics.
    ///
    /// Non-zero-width gaps are half-open sample ranges
    /// `[gap.start_sample, gap.end_sample)` (for example `excluded_range(6, 10)`
    /// excludes samples 6..=9; sample 10 belongs to the next continuous
    /// segment), so a position that only touches the exclusive end or starts
    /// after it carries no intersection evidence:
    /// - a point position `(p, p)` references sample `p` and matches only when
    ///   `gap.start_sample <= p < gap.end_sample`;
    /// - a range position `(start, end)` (`start < end`) is the half-open range
    ///   `[start, end)` and must strictly intersect:
    ///   `start < gap.end_sample && end > gap.start_sample`.
    ///
    /// A truly zero-width gap is a boundary at a single sample point and is
    /// matched only by a position that contains that point (a point
    /// `(p, p)` with `p == gap.start_sample`, or a half-open range with
    /// `start <= gap.start_sample < end`).
    fn position_intersects_gap(gap: &CaptureGap, start: usize, end: usize) -> bool {
        let sample = gap.start_sample;
        if gap.is_zero_width() {
            if start == end {
                start == sample
            } else {
                start <= sample && sample < end
            }
        } else if start == end {
            gap.start_sample <= start && start < gap.end_sample
        } else {
            start < gap.end_sample && end > gap.start_sample
        }
    }

    /// A coverage position `[start, end]` is valid evidence for `kind` when it
    /// is in range and genuinely intersects at least one valid typed gap in
    /// `self.gaps`.
    fn position_references_kind(&self, kind: LossKind, start: usize, end: usize) -> bool {
        let len = self.samples.len();
        if start > end || start > len || end > len {
            return false;
        }
        self.gaps.iter().any(|gap| {
            Self::gap_location_is_valid(gap, len)
                && Self::gap_matches_loss_kind(gap, kind)
                && Self::position_intersects_gap(gap, start, end)
        })
    }

    /// Structured coverage is accepted only when it covers at least `required`
    /// events/bytes and every referenced position matches a valid typed gap.
    fn coverage_is_valid(&self, kind: LossKind, required: u64, coverage: &GapLossCoverage) -> bool {
        coverage.covered_amount >= required
            && !coverage.positions.is_empty()
            && coverage
                .positions
                .iter()
                .all(|&(start, end)| self.position_references_kind(kind, start, end))
    }

    /// Coverage derived from typed gap positions when a source only set the
    /// legacy boolean flag (no structured coverage record): each matching
    /// `seq` point/range contributes at least one event (a range contributes
    /// its width), matching `dropped` ranges contribute their non-zero width,
    /// and matching `ovr` positions contribute one event each.
    fn derived_covered_amount(&self, kind: LossKind) -> u64 {
        let len = self.samples.len();
        let mut total: u64 = 0;
        for gap in &self.gaps {
            if !Self::gap_location_is_valid(gap, len) || !Self::gap_matches_loss_kind(gap, kind) {
                continue;
            }
            let width = gap.end_sample.saturating_sub(gap.start_sample) as u64;
            let amount = match kind {
                LossKind::SeqGap => width.max(1),
                LossKind::DroppedBytes => width,
                LossKind::Ovr => 1,
            };
            total = total.saturating_add(amount);
        }
        total
    }

    fn loss_is_reconciled(
        &self,
        kind: LossKind,
        required: u64,
        located_flag: bool,
        coverage: Option<&GapLossCoverage>,
    ) -> bool {
        if !located_flag {
            return false;
        }
        match coverage {
            Some(coverage) => self.coverage_is_valid(kind, required, coverage),
            None => self.derived_covered_amount(kind) >= required,
        }
    }

    fn derived_unknown_gap_reason(&self) -> Option<String> {
        // Aggregate loss counters are reconciled ONLY by source-supplied
        // provenance evidence (structured coverage or typed gap positions that
        // derive sufficient coverage), never by bare booleans or
        // `seq_gaps == gaps.len()` count equality. Each non-zero counter without
        // its matching proof stays fail-closed as unreconciled; a proven counter
        // no longer blocks local measurement, while known `gaps` still keep
        // their per-segment / non-continuous restrictions and
        // `integrity_status()` still reports the hardware anomaly.
        let mut causes = Vec::new();
        if self.counters.seq_gaps > 0
            && !self.loss_is_reconciled(
                LossKind::SeqGap,
                self.counters.seq_gaps,
                self.seq_gaps_located,
                self.seq_gap_coverage.as_ref(),
            )
        {
            causes.push(format!("unreconciled seq_gaps={}", self.counters.seq_gaps));
        }
        if self.counters.dropped_bytes > 0
            && !self.loss_is_reconciled(
                LossKind::DroppedBytes,
                self.counters.dropped_bytes,
                self.dropped_bytes_located,
                self.dropped_byte_coverage.as_ref(),
            )
        {
            causes.push(format!(
                "unreconciled dropped={} B",
                self.counters.dropped_bytes
            ));
        }
        if self.counters.ovr > 0
            && !self.loss_is_reconciled(
                LossKind::Ovr,
                self.counters.ovr,
                self.ovr_located,
                self.ovr_coverage.as_ref(),
            )
        {
            causes.push(format!("unreconciled ovr={}", self.counters.ovr));
        }
        if causes.is_empty() {
            return None;
        }
        if self.gaps.is_empty() {
            Some(format!(
                "检测到数据缺口但位置未知（{}）",
                causes.join("，")
            ))
        } else {
            Some(format!(
                "检测到数据缺口但损失未全部定位（{}；仅登记 {} 处已知缺口，无法逐项对账）",
                causes.join("，"),
                self.gaps.len()
            ))
        }
    }

    /// Clamp/sort/coalesce known gaps. Derived unknown-gap state is recomputed
    /// dynamically from counters plus reconciliation proof in
    /// `unknown_gap_position_reason()`; this method never materializes derived
    /// text into `unknown_gap_reason`, so repeated normalization stays
    /// idempotent and later proof updates take effect immediately.
    pub fn normalize_gaps(&mut self) {
        let len = self.samples.len();
        for gap in &mut self.gaps {
            if gap.end_sample < gap.start_sample {
                // Malformed excluded range constructed as a raw struct literal:
                // fail closed instead of silently widening to zero-width.
                let raw_start = gap.start_sample;
                let raw_end = gap.end_sample;
                let marker = format!(
                    "invalid-excluded-range(start={raw_start},end={raw_end})"
                );
                if !gap.reasons.iter().any(|r| r == &marker) {
                    gap.reasons.insert(0, marker);
                }
                gap.taint_to_end = true;
                gap.aligned = false;
                gap.start_sample = 0;
                gap.end_sample = 0;
            }
            if gap.overflow {
                // Invariant: a break-table overflow always taints the suffix.
                gap.taint_to_end = true;
            }
            gap.start_sample = gap.start_sample.min(len);
            gap.end_sample = gap.end_sample.max(gap.start_sample).min(len);
            gap.at_sample = gap.at_sample.min(len);
            gap.reasons.retain(|reason| !reason.trim().is_empty());
            if gap.reasons.is_empty() {
                gap.reasons.push("discontinuity".to_string());
            }
        }
        self.gaps.sort_by_key(|gap| (gap.start_sample, gap.end_sample));
        let mut merged: Vec<CaptureGap> = Vec::new();
        for gap in self.gaps.drain(..) {
            if let Some(last) = merged.last_mut() {
                if last.start_sample == gap.start_sample
                    && last.end_sample == gap.end_sample
                    && last.taint_to_end == gap.taint_to_end
                {
                    for reason in gap.reasons {
                        if !last.reasons.contains(&reason) {
                            last.reasons.push(reason);
                        }
                    }
                    last.overflow |= gap.overflow;
                    last.aligned &= gap.aligned;
                    continue;
                }
            }
            merged.push(gap);
        }
        self.gaps = merged;
        if self
            .unknown_gap_reason
            .as_deref()
            .is_some_and(|reason| reason.trim().is_empty())
        {
            self.unknown_gap_reason = None;
        }
    }

    /// Continuity over the whole capture.
    pub fn continuity(&self) -> CaptureContinuity {
        self.continuity_in(0, self.samples.len())
    }

    /// Known continuous segments over the whole capture, or the explicit
    /// unknown-gap-position reason (fail-closed).
    pub fn continuous_segments(&self) -> Result<Vec<SampleSegment>, String> {
        match self.continuity() {
            CaptureContinuity::Known { segments, .. } => Ok(segments),
            CaptureContinuity::UnknownGapPositions { reason } => Err(reason),
        }
    }

    /// Clone the capture's gaps with malformed raw reversed ranges
    /// (`end_sample < start_sample`, for example `CaptureGap` struct literals
    /// that bypassed `excluded_range()` / `normalize_gaps()`) repaired exactly
    /// like `normalize_gaps()` does: a diagnostic
    /// `invalid-excluded-range(start=...,end=...)` marker, a capture-wide
    /// taint suffix (`start_sample = end_sample = 0`, `taint_to_end = true`).
    fn repaired_gaps_for_view(&self) -> Vec<CaptureGap> {
        self.gaps
            .iter()
            .map(|raw_gap| {
                if raw_gap.end_sample < raw_gap.start_sample {
                    let mut fixed = raw_gap.clone();
                    let marker = format!(
                        "invalid-excluded-range(start={},end={})",
                        raw_gap.start_sample, raw_gap.end_sample
                    );
                    if !fixed.reasons.iter().any(|r| r == &marker) {
                        fixed.reasons.insert(0, marker);
                    }
                    fixed.start_sample = 0;
                    fixed.end_sample = 0;
                    fixed.taint_to_end = true;
                    fixed.aligned = false;
                    fixed
                } else {
                    raw_gap.clone()
                }
            })
            .collect()
    }

    /// Continuity layout for half-open concatenated sample range `[raw_start, raw_end)`.
    /// Mirrors item 338 `buildWindowSegmentation`:
    /// - zero-width breaks cut only strictly inside the window;
    /// - excluded ranges remove samples and split segments;
    /// - `taint_to_end` excludes the whole suffix from the earliest dropped break;
    /// - unknown gap positions fail closed instead of pretending continuity.
    pub fn continuity_in(&self, raw_start: usize, raw_end: usize) -> CaptureContinuity {
        let len = self.samples.len();
        let (lo, hi) = if raw_start <= raw_end {
            (raw_start, raw_end)
        } else {
            (raw_end, raw_start)
        };
        let start = lo.min(len);
        let end = hi.min(len);
        if let Some(reason) = self.unknown_gap_position_reason() {
            return CaptureContinuity::UnknownGapPositions { reason };
        }
        // Repair malformed raw reversed gaps before any window handling so a
        // zero-width window cannot bypass the fail-closed taint suffix.
        let repaired_gaps = self.repaired_gaps_for_view();
        if end <= start {
            // A zero-width cursor window inside a taint/overflow suffix is still
            // covered by that suffix; report the gap instead of pretending the
            // cursor is clean.
            let mut gap_ranges: Vec<CaptureGap> = Vec::new();
            for gap in &repaired_gaps {
                if !(gap.taint_to_end || gap.overflow) {
                    continue;
                }
                if start >= gap.start_sample {
                    let mut entry = gap.clone();
                    entry.end_sample = entry.end_sample.max(end);
                    gap_ranges.push(entry);
                }
            }
            gap_ranges.sort_by_key(|gap| (gap.start_sample, gap.end_sample));
            let crosses_gap = !gap_ranges.is_empty();
            return CaptureContinuity::Known {
                segments: Vec::new(),
                gap_ranges,
                crosses_gap,
            };
        }
        let mut gaps: Vec<&CaptureGap> = repaired_gaps.iter().collect();
        gaps.sort_by_key(|gap| (gap.start_sample, gap.end_sample));
        let mut cuts: Vec<usize> = vec![start, end];
        let mut excluded: Vec<(usize, usize)> = Vec::new();
        let mut gap_ranges: Vec<CaptureGap> = Vec::new();
        let mut crosses_gap = false;
        for gap in gaps {
            if gap.taint_to_end || gap.overflow {
                if gap.start_sample >= end {
                    continue;
                }
                let rel_start = gap.start_sample.max(start);
                if rel_start >= end {
                    continue;
                }
                if rel_start > start {
                    cuts.push(rel_start);
                }
                excluded.push((rel_start, end));
                crosses_gap = true;
                let mut entry = gap.clone();
                entry.end_sample = entry.end_sample.max(end);
                gap_ranges.push(entry);
                continue;
            }
            if gap.is_zero_width() {
                let at = gap.start_sample;
                // A break exactly at a window boundary does not split the window.
                if at > start && at < end {
                    cuts.push(at);
                    crosses_gap = true;
                    gap_ranges.push(gap.clone());
                }
                continue;
            }
            if gap.start_sample < end && gap.end_sample > start {
                let rel_start = gap.start_sample.max(start);
                let rel_end = gap.end_sample.min(end);
                if rel_end > rel_start {
                    excluded.push((rel_start, rel_end));
                    cuts.push(rel_start);
                    cuts.push(rel_end);
                    crosses_gap = true;
                    // Keep absolute capture-space start/end, matching item 338 gapRanges.
                    gap_ranges.push(gap.clone());
                }
            }
        }
        cuts.sort_unstable();
        cuts.dedup();
        excluded.sort_by_key(|range| (range.0, range.1));
        let mut merged_excluded: Vec<(usize, usize)> = Vec::new();
        for (ex_start, ex_end) in excluded {
            if let Some(last) = merged_excluded.last_mut() {
                if ex_start <= last.1 {
                    last.1 = last.1.max(ex_end);
                    continue;
                }
            }
            merged_excluded.push((ex_start, ex_end));
        }
        let mut segments: Vec<SampleSegment> = Vec::new();
        let mut ex_idx = 0usize;
        for pair in cuts.windows(2) {
            let seg_start = pair[0];
            let seg_end = pair[1];
            if seg_end <= seg_start {
                continue;
            }
            let mut cursor = seg_start;
            // `cuts` is strictly increasing and `merged_excluded` is sorted and
            // disjoint, so advance `ex_idx` monotonically for an O(|cuts| + |excluded|) scan.
            while ex_idx < merged_excluded.len() {
                #[cfg(test)]
                CONTINUITY_EXCLUDED_COMPARISONS.with(|c| c.set(c.get() + 1));
                let (ex_start, ex_end) = merged_excluded[ex_idx];
                if ex_end <= cursor {
                    ex_idx += 1;
                    continue;
                }
                if ex_start >= seg_end {
                    break;
                }
                if ex_start > cursor {
                    segments.push(SampleSegment {
                        start: cursor,
                        end: ex_start,
                    });
                }
                if ex_end <= seg_end {
                    cursor = ex_end;
                    ex_idx += 1;
                    if cursor >= seg_end {
                        break;
                    }
                } else {
                    cursor = seg_end;
                    break;
                }
            }
            if cursor < seg_end {
                segments.push(SampleSegment {
                    start: cursor,
                    end: seg_end,
                });
            }
        }
        gap_ranges.sort_by_key(|gap| (gap.start_sample, gap.end_sample));
        CaptureContinuity::Known {
            segments,
            gap_ranges,
            crosses_gap,
        }
    }

    /// Explicit integrity evaluation: NEVER claims "complete" if disconnected, truncated,
    /// timed out, carrying hardware anomalies, or using an unknown / self-clock rate.
    pub fn integrity_status(&self) -> IntegrityStatus {
        if self.connection == ConnectionState::Disconnected {
            return IntegrityStatus::Disconnected;
        }
        let mut reasons = Vec::new();
        for reason in &self.integrity_reasons {
            push_unique_reason(&mut reasons, reason);
        }
        if self.timeout {
            reasons.push("采样超时".to_string());
        }
        if !self.complete {
            reasons.push("抓取未完成".to_string());
        }
        if (self.samples.len() as u64) != self.reported_sample_count {
            reasons.push(format!(
                "样本数不一致（实际 {} / 上报 {}）",
                self.samples.len(),
                self.reported_sample_count
            ));
        }
        if self.counters.ovr > 0 {
            reasons.push(format!("ovr={}", self.counters.ovr));
        }
        if self.counters.dma_err > 0 {
            reasons.push(format!("dma_err={}", self.counters.dma_err));
        }
        if self.counters.seq_gaps > 0 {
            reasons.push(format!("seq_gaps={}", self.counters.seq_gaps));
        }
        if self.counters.dropped_bytes > 0 {
            reasons.push(format!("dropped={} B", self.counters.dropped_bytes));
        }
        if !self.rate.is_exact() {
            let reason = if self.rate.self_clock {
                "自时钟（非均匀，仅样本索引精确）".to_string()
            } else {
                "采样率未知（仅样本索引精确）".to_string()
            };
            reasons.push(reason);
        }
        for gap in &self.gaps {
            for reason in &gap.reasons {
                push_unique_reason(&mut reasons, reason);
            }
        }
        if let Some(reason) = self.unknown_gap_position_reason() {
            push_unique_reason(&mut reasons, &reason);
        }

        let has_gap = !self.gaps.is_empty();
        let has_taint_or_overflow = self.gaps.iter().any(|gap| gap.taint_to_end || gap.overflow);
        if self.counters.ovr > 0 {
            IntegrityStatus::Overflow(reasons)
        } else if self.counters.has_anomaly() {
            IntegrityStatus::HardwareAnomaly(reasons)
        } else if self.timeout || !self.complete || (self.samples.len() as u64) != self.reported_sample_count {
            IntegrityStatus::Incomplete(reasons)
        } else if has_gap
            || has_taint_or_overflow
            || self.unknown_gap_position_reason().is_some()
        {
            IntegrityStatus::Discontinuous(reasons)
        } else if !self.rate.is_exact() {
            IntegrityStatus::UnknownRate(reasons)
        } else {
            IntegrityStatus::Complete
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IntegrityStatus {
    Complete,
    UnknownRate(Vec<String>),
    Incomplete(Vec<String>),
    HardwareAnomaly(Vec<String>),
    Overflow(Vec<String>),
    /// Known gaps/excluded ranges, taint-to-end/overflow sentinels, or an
    /// unknown-gap-position marker make the capture non-continuous even when
    /// hardware counters are all zero. Locally continuous segments remain
    /// measurable, but the capture must never claim "Complete".
    Discontinuous(Vec<String>),
    Disconnected,
}

impl IntegrityStatus {
    pub fn short_label(&self) -> &'static str {
        match self {
            Self::Complete => "完整（速率已知）",
            Self::UnknownRate(_) => "未知速率 · 仅样本索引",
            Self::Incomplete(_) => "不完整",
            Self::HardwareAnomaly(_) => "硬件异常",
            Self::Overflow(_) => "硬件溢出",
            Self::Discontinuous(_) => "含缺口/断点",
            Self::Disconnected => "已断开",
        }
    }

    pub fn reasons(&self) -> &[String] {
        match self {
            Self::Complete | Self::Disconnected => &[],
            Self::UnknownRate(r)
            | Self::Incomplete(r)
            | Self::HardwareAnomaly(r)
            | Self::Overflow(r)
            | Self::Discontinuous(r) => r.as_slice(),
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

/// Replaceable **synchronous snapshot** data source boundary (Mock-only / preview phase).
///
/// NOTE: This trait does NOT perform live streaming, subscription, or background cancellation.
/// Connecting the merged item 326 backend (`host/logic-session.js` / `host/logic-stream.js`)
/// requires extending this boundary with async capture handles, incremental frame cursors,
/// and generation/cancel semantics.
pub trait LogicDataSource {
    fn source_label(&self) -> &str;
    fn is_mock(&self) -> bool {
        false
    }
    fn is_streaming(&self) -> bool {
        false
    }
    fn max_samples(&self) -> usize {
        MAX_CAPTURE_SAMPLES
    }
    fn reconnect(&mut self) -> Result<(), String> {
        Ok(())
    }
    fn capture(&mut self, req: &LogicCaptureRequest) -> Result<LogicCapture, String>;
}

/// Deterministic mock data source for unit/offscreen testing only (excluded from production builds).
#[cfg(test)]
#[derive(Clone, Debug)]
pub struct MockLogicDataSource {
    pub overflow: bool,
    pub disconnected: bool,
    pub empty: bool,
    pub timeout: bool,
    pub reported_override: Option<u64>,
    pub custom_counters: Option<HardwareCounters>,
    /// Explicitly calibrated external clock frequency (Hz). `None` keeps ExternalPdck uncalibrated.
    pub calibrated_external_hz: Option<f64>,
    /// Known TIM4 clock frequency (Hz).
    pub tim4_hz: f64,
    pub sample_count: usize,
    pub seed_offset: u64,
}

#[cfg(test)]
impl Default for MockLogicDataSource {
    fn default() -> Self {
        Self {
            overflow: false,
            disconnected: false,
            empty: false,
            timeout: false,
            reported_override: None,
            custom_counters: None,
            calibrated_external_hz: None,
            tim4_hz: 25_000_000.0,
            sample_count: 5000,
            seed_offset: 0,
        }
    }
}

#[cfg(test)]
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

    pub fn with_calibrated_external(mut self, hz: f64) -> Self {
        self.calibrated_external_hz = Some(hz);
        self
    }

    pub fn with_sample_count(mut self, count: usize) -> Self {
        self.sample_count = count.min(MAX_CAPTURE_SAMPLES);
        self
    }

    pub fn with_reported_override(mut self, reported: u64) -> Self {
        self.reported_override = Some(reported);
        self
    }

    fn rate_for_clock(&self, clock: ClockSource) -> RateInfo {
        match clock {
            ClockSource::Tim4 => RateInfo::tim4(self.tim4_hz),
            ClockSource::ExternalPdck => match self.calibrated_external_hz {
                Some(hz) => RateInfo::external_calibrated(hz),
                None => RateInfo::external_uncalibrated(),
            },
            ClockSource::Internal => {
                RateInfo::self_clock("片内自驱（非均匀）；不可推算秒值，仅样本索引精确")
            }
        }
    }

    fn build_samples(
        &self,
        width: LogicWidth,
        mode: CaptureMode,
        clock: ClockSource,
        seed: u64,
    ) -> (Vec<u16>, Vec<ProtocolBubble>) {
        if self.empty || self.sample_count == 0 {
            return (Vec::new(), Vec::new());
        }
        let n = self.sample_count.min(MAX_CAPTURE_SAMPLES);
        let mask = width.mask();
        let mosi_bytes: [u8; 4] = [0x9F, 0x00, 0x00, 0x00];
        let miso_bytes: [u8; 4] = [0x00, 0xEF, 0x40, 0x18];
        // SPI burst: sample 700..3900 (32 bits x 100 samples/bit = 3200 samples; 4 us/bit @ 25 MSPS).
        let spi_start: usize = 700;
        let spb: usize = 100;

        let mut bubbles = Vec::new();
        if n >= spi_start + 32 * spb {
            for b in 0..4usize {
                let s0 = spi_start + b * 8 * spb;
                let s1 = spi_start + (b + 1) * 8 * spb;
                bubbles.push(ProtocolBubble {
                    channel: 2,
                    start_idx: s0,
                    end_idx: s1,
                    label: format!("0x{:02X}", mosi_bytes[b]),
                });
                bubbles.push(ProtocolBubble {
                    channel: 3,
                    start_idx: s0,
                    end_idx: s1,
                    label: format!("0x{:02X}", miso_bytes[b]),
                });
            }
        }

        let mode_shift: usize = if mode == CaptureMode::Stream { 17 } else { 0 };
        let clk_shift: usize = clock.code() as usize * 3;
        let shift = (seed as usize).wrapping_add(mode_shift).wrapping_add(clk_shift);
        let mut samples = Vec::with_capacity(n);
        for i in 0..n {
            let mut w: u16 = 0;

            // D1: CS# active low around the SPI burst
            let cs_low = i + 100 >= spi_start && i <= spi_start + 32 * spb + 100;
            if !cs_low {
                w |= 1 << 1;
            }

            // D0: SPI_SCK, D2: MOSI, D3: MISO
            if i >= spi_start && i < spi_start + 32 * spb {
                let rel = i - spi_start;
                let bit_idx = rel / spb;
                let phase = rel % spb;
                let byte_idx = (bit_idx / 8).min(3);
                let in_bit = 7 - (bit_idx % 8);
                if phase >= spb / 2 {
                    w |= 1 << 0;
                }
                if ((mosi_bytes[byte_idx] >> in_bit) & 1) != 0 {
                    w |= 1 << 2;
                }
                if ((miso_bytes[byte_idx] >> in_bit) & 1) != 0 {
                    w |= 1 << 3;
                }
            }

            // D4/D5: I2C bursts
            if (250..600).contains(&i) || (4150..4750).contains(&i) {
                let cyc = i / 31;
                if cyc % 2 == 1 {
                    w |= 1 << 4;
                }
                if ((cyc.wrapping_mul(7).wrapping_add(shift)) % 3) != 0 {
                    w |= 1 << 5;
                }
            } else {
                w |= (1 << 4) | (1 << 5);
            }

            // D6: UART pulse train
            let u_bit = (i.wrapping_add(shift * 5)) / 217;
            if !(1000..=3500).contains(&i) || (((0xA55Au32 >> (u_bit % 16)) & 1) != 0) {
                w |= 1 << 6;
            }

            // D7: Short IRQ pulse
            if (3950..=4100).contains(&i) {
                w |= 1 << 7;
            }

            // D8..D15: Parallel bus counter (strictly masked to 0 when width == Bits8)
            if width == LogicWidth::Bits16 {
                let cnt = ((i / 50).wrapping_add(shift) & 0xFF) as u16;
                w |= cnt << 8;
            }
            samples.push(w & mask);
        }

        (samples, bubbles)
    }
}

#[cfg(test)]
impl LogicDataSource for MockLogicDataSource {
    fn source_label(&self) -> &str {
        "Mock 本地预览夹具（非真实设备）"
    }

    fn is_mock(&self) -> bool {
        true
    }

    fn reconnect(&mut self) -> Result<(), String> {
        self.disconnected = false;
        Ok(())
    }

    fn capture(&mut self, req: &LogicCaptureRequest) -> Result<LogicCapture, String> {
        if self.disconnected {
            return Err("Mock 数据源已断开，无法执行单次抓取".to_string());
        }
        let seed = self.seed_offset.wrapping_add(req.capture_seq);
        let (samples, decode_bubbles) = self.build_samples(req.width, req.mode, req.clock, seed);
        let bytes_per_sample = if req.width == LogicWidth::Bits16 { 2u64 } else { 1u64 };
        let actual_bytes = samples.len() as u64 * bytes_per_sample;
        let counters = self.custom_counters.unwrap_or_else(|| {
            if self.overflow {
                HardwareCounters {
                    ovr: 2,
                    dma_err: 1,
                    seq_gaps: 3,
                    dropped_bytes: 1024,
                    transfer_bytes: actual_bytes,
                    transfer_ms: 12.5,
                    frames: (actual_bytes / 512).max(1),
                }
            } else {
                HardwareCounters {
                    ovr: 0,
                    dma_err: 0,
                    seq_gaps: 0,
                    dropped_bytes: 0,
                    transfer_bytes: actual_bytes,
                    transfer_ms: 0.0,
                    frames: (actual_bytes / 512).max(1),
                }
            }
        });
        let reported_sample_count = self.reported_override.unwrap_or(samples.len() as u64);
        let rate = self.rate_for_clock(req.clock);
        let complete = !self.timeout;
        Ok(LogicCapture {
            capture_id: req.capture_seq,
            device_label: "Mock-Probe (本地预览夹具)".to_string(),
            width: req.width,
            mode: req.mode,
            clk_src: req.clock,
            rate,
            origin_us: 0.0,
            samples,
            reported_sample_count,
            complete,
            timeout: self.timeout,
            integrity_reasons: Vec::new(),
            counters,
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles,
            gaps: Vec::new(),
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        })
    }
}

/// Continuity classification of a measured cursor window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MeasurementContinuity {
    /// Window lies inside one known continuous segment (no gap splits/excludes it).
    Continuous,
    /// Window crosses or excludes known gaps; statistics are computed strictly
    /// per continuous segment and never across a gap boundary.
    Segmented { gap_count: usize, segment_count: usize },
    /// Gap positions are unknown; the window is fail-closed unmeasurable.
    UnknownGaps { reason: String },
}

/// Reliability of window-level measurement values.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeasurementReliability {
    /// Window-level values are reliable (single continuous, long-enough segment).
    Reliable,
    /// Window-level values are limited/annotated unreliable (cross-gap or short segment).
    Limited,
    /// No reliable measurement can be produced (unknown gap positions or no segment).
    Unmeasurable,
}

/// Measurement over one continuous segment clipped to the cursor window.
/// All deltas, periods and pulses are computed strictly inside `[start, end)`;
/// each segment resets its previous level, so no cross-gap edge or period is
/// ever synthesized from the concatenated vector.
#[derive(Clone, Debug, PartialEq)]
pub struct SegmentMeasurement {
    pub index: usize,
    pub start: usize,
    pub end: usize,
    pub sample_count: usize,
    /// Exact duration of this contiguous segment when the clock rate is exact.
    pub duration_us: Option<f64>,
    pub rising_edges: u64,
    pub falling_edges: u64,
    pub high_count: usize,
    pub duty_pct: Option<f64>,
    pub period_duty_pct: Option<f64>,
    pub pulse_high_avg_samples: Option<f64>,
    pub pulse_low_avg_samples: Option<f64>,
    pub period_avg_samples: Option<f64>,
    pub period_min_samples: Option<usize>,
    pub period_max_samples: Option<usize>,
    pub period_first_samples: Option<usize>,
    pub signal_freq_label: Option<String>,
    pub truncated_start: bool,
    pub truncated_end: bool,
    pub low_pulse_open_at_start: bool,
    pub low_pulse_open_at_end: bool,
    pub first_level: bool,
    pub last_level: bool,
    /// True when shorter than `MIN_RELIABLE_SEGMENT_SAMPLES`.
    pub short: bool,
    /// Convenience mirror of `!short`.
    pub reliable: bool,
    /// Limitation codes for this segment (for example `short-segment`).
    pub reasons: Vec<String>,
}

/// Strictly bounded measurement summary over half-open integer sample range `[i0, i1)`.
#[derive(Clone, Debug, PartialEq)]
pub struct MeasurementSummary {
    pub channel: usize,
    pub i0: usize,
    pub i1: usize,
    /// Cursor window length `i1 - i0` in concatenated sample-index space.
    pub sample_count: usize,
    pub reversed_selection: bool,
    /// Window duration in microseconds. `None` when the rate is unknown OR when
    /// the window crosses/is affected by a gap: the concatenated index span is
    /// NOT the original time span because missing duration is unknown.
    pub dt_us: Option<f64>,
    pub inv_dt_label: String,
    pub rising_edges: u64,
    pub falling_edges: u64,
    pub high_count: usize,
    /// Window high ratio over scanned continuous samples
    /// (`high_count / samples_scanned * 100.0`).
    pub duty_pct: Option<f64>,
    /// Average duty cycle across complete rising-to-rising periods (matches item 326 `dutyCycle.avg`).
    /// Only populated for a single continuous window; per-segment values live in `segments`.
    pub period_duty_pct: Option<f64>,
    pub pulse_high_avg_samples: Option<f64>,
    pub pulse_low_avg_samples: Option<f64>,
    pub period_avg_samples: Option<f64>,
    pub signal_freq_label: Option<String>,
    pub truncated_start: bool,
    pub truncated_end: bool,
    pub low_pulse_open_at_start: bool,
    pub low_pulse_open_at_end: bool,
    /// Continuity classification for this window.
    pub continuity: MeasurementContinuity,
    /// Reliability of window-level values.
    pub reliability: MeasurementReliability,
    /// Convenience mirror of `reliability == MeasurementReliability::Reliable`.
    pub reliable: bool,
    /// Machine-readable limitation codes (`known-gap`, `unknown-gap`,
    /// `short-segment`, `no-continuous-segment`).
    pub unreliable_reasons: Vec<String>,
    /// Window gap reasons plus preserved global anomaly/incomplete reasons
    /// (aligned with item 338 `completenessReasons`).
    pub incomplete_reasons: Vec<String>,
    /// Global capture anomaly/incomplete reasons, preserved unfiltered even for
    /// a locally continuous window.
    pub global_reasons: Vec<String>,
    /// Number of continuous samples actually scanned (excludes excluded gaps).
    pub samples_scanned: usize,
    /// Original contiguous span in samples. `Some(sample_count)` only for a
    /// single continuous window; `None` across/with unknown gaps.
    pub original_span_samples: Option<usize>,
    /// Number of gap entries affecting this window.
    pub gap_count: usize,
    /// Number of continuous segments measured within this window.
    pub segment_count: usize,
    /// Per-segment measurements (never spliced across gaps).
    pub segments: Vec<SegmentMeasurement>,
    /// A high/low pulse was open at a continuous-segment boundary (item 338
    /// `highPulseOpenAtSegmentBoundary` / `lowPulseOpenAtSegmentBoundary`).
    pub high_pulse_open_at_segment_boundary: bool,
    pub low_pulse_open_at_segment_boundary: bool,
}

/// Safely format a microsecond timestamp with bounded unit scaling.
/// Uses higher precision when `span_us` is small relative to `t_us` so large offsets stay distinct.
pub fn format_time_us(t_us: f64) -> String {
    format_time_us_for_span(t_us, t_us.abs().max(1.0))
}

pub fn format_time_us_for_span(t_us: f64, span_us: f64) -> String {
    if !t_us.is_finite() {
        return "—".to_string();
    }
    let abs = t_us.abs();
    let safe_span = if span_us.is_finite() && span_us > 0.0 { span_us } else { 1.0 };
    if abs >= 1_000_000.0 {
        let dec = if safe_span < 10_000.0 { 6 } else if safe_span < 100_000.0 { 4 } else { 2 };
        format!("{:.dec$} s", t_us / 1_000_000.0)
    } else if abs >= 1_000.0 {
        let dec = if safe_span < 10.0 { 6 } else if safe_span < 100.0 { 4 } else { 2 };
        format!("{:.dec$} ms", t_us / 1_000.0)
    } else if abs > 0.0 && abs < 0.001 {
        format!("{:.2} ps", t_us * 1_000_000.0)
    } else if abs > 0.0 && abs < 1.0 {
        let ns = t_us * 1_000.0;
        if ns.abs() < 1.0 {
            format!("{ns:.3} ns")
        } else {
            format!("{ns:.1} ns")
        }
    } else {
        format!("{t_us:.2} µs")
    }
}

/// Safely format frequency derived from a positive finite period in microseconds.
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

/// Sanitize and clamp half-open sample index window `[start, end)` into `[0, len]`.
pub fn sanitize_sample_window(start: usize, end: usize, len: usize) -> (usize, usize) {
    if len == 0 {
        return (0, 0);
    }
    let (mut s, mut e) = if start <= end { (start, end) } else { (end, start) };
    s = s.min(len);
    e = e.min(len);
    let min_span = MIN_SPAN_SAMPLES.min(len);
    if e - s < min_span {
        e = s.saturating_add(min_span).min(len);
        s = e.saturating_sub(min_span);
    }
    (s, e)
}

fn push_unique_reason(list: &mut Vec<String>, reason: &str) {
    // Structured collection keeps the RAW reason bytes (including control
    // characters and surrounding whitespace) so summaries and CSV export can
    // round-trip them byte-exactly. Single-line sanitization happens only at
    // rendering boundaries (`display_reason`, `single_line_reason_list`,
    // bookmarks, bottom bar, observation drawer).
    if reason.is_empty() {
        return;
    }
    if !list.iter().any(|existing| existing == reason) {
        list.push(reason.to_string());
    }
}

/// Replace control characters (including CR/LF/tabs/VT/FF/NEL) and the Unicode
/// line/paragraph separators (U+2028, U+2029) with spaces so a reason or status
/// always renders on exactly one physical line in UI text, summaries and
/// bookmarks. This is a DISPLAY-only transform: it must never be applied to
/// structured summaries, CSV metadata or `last_status`, which keep raw bytes.
fn sanitize_single_line(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_control() || matches!(ch, '\u{2028}' | '\u{2029}') {
            out.push(' ');
        } else {
            out.push(ch);
        }
    }
    out
}

/// Single-line display rendering for one raw reason: controls become spaces
/// and surrounding whitespace is dropped. Display-only boundary helper.
fn display_reason(raw: &str) -> String {
    sanitize_single_line(raw).trim().to_string()
}

/// Unified limitation reasons for summary / bookmark / bottom bar / CSV:
/// merge window gap/global reasons (`incomplete_reasons`) with reliability
/// codes (`unreliable_reasons`), de-duplicated, preserving order. Raw reason
/// bytes are preserved; display callers pass the result through
/// `single_line_reason_list`, while CSV callers percent-encode it directly.
fn combined_measurement_reasons(m: &MeasurementSummary) -> Vec<String> {
    let mut reasons = Vec::new();
    for reason in m.incomplete_reasons.iter().chain(m.unreliable_reasons.iter()) {
        push_unique_reason(&mut reasons, reason);
    }
    reasons
}

fn single_line_reason_list(reasons: &[String]) -> String {
    reasons
        .iter()
        .map(|reason| display_reason(reason))
        .filter(|reason| !reason.is_empty())
        .collect::<Vec<_>>()
        .join(";")
}

/// Global anomaly/incomplete reasons for a capture, preserved unfiltered and
/// raw (single-line sanitization belongs to display boundaries only).
fn capture_global_reasons(capture: &LogicCapture) -> Vec<String> {
    let status = capture.integrity_status();
    let mut reasons = status.reasons().to_vec();
    if matches!(status, IntegrityStatus::Disconnected) && reasons.is_empty() {
        reasons.push("数据源已断开".to_string());
    }
    for reason in &capture.integrity_reasons {
        push_unique_reason(&mut reasons, reason);
    }
    reasons
}

/// Measure one continuous segment `[start, end)` strictly inside itself.
/// Matches item 326 `measureChannel` per-segment scan semantics, resetting the
/// previous level at the segment boundary.
fn measure_segment(
    capture: &LogicCapture,
    ch: usize,
    start: usize,
    end: usize,
    index: usize,
    dt_per_sample: Option<f64>,
) -> SegmentMeasurement {
    let len = end.saturating_sub(start);
    let bit_at = |idx: usize| -> bool { ((capture.samples[idx] >> ch) & 1) != 0 };
    let first_bit = bit_at(start);
    let last_bit = bit_at(end - 1);

    let mut previous = first_bit;
    let mut high_count = if first_bit { 1usize } else { 0usize };
    let mut rising_edges = 0u64;
    let mut falling_edges = 0u64;
    let mut edges = 0u64;
    let mut first_edge_rising: Option<bool> = None;
    let mut last_rising: Option<usize> = None;
    let mut last_falling: Option<usize> = None;
    let mut current_high_samples: Option<usize> = None;
    let mut high_runs: Vec<usize> = Vec::new();
    let mut low_runs: Vec<usize> = Vec::new();
    let mut periods: Vec<usize> = Vec::new();
    let mut duties: Vec<f64> = Vec::new();

    for idx in (start + 1)..end {
        let cur = bit_at(idx);
        if cur {
            high_count += 1;
        }
        if cur != previous {
            edges += 1;
            if first_edge_rising.is_none() {
                first_edge_rising = Some(cur);
            }
            if cur {
                rising_edges += 1;
                if let Some(lf) = last_falling {
                    low_runs.push(idx - lf);
                }
                if let Some(lr) = last_rising {
                    let period = idx - lr;
                    periods.push(period);
                    if let Some(h) = current_high_samples {
                        if h > 0 {
                            duties.push(h as f64 / period as f64);
                        }
                    }
                }
                last_rising = Some(idx);
                current_high_samples = None;
            } else {
                falling_edges += 1;
                if let Some(lr) = last_rising {
                    let width = idx - lr;
                    high_runs.push(width);
                    current_high_samples = Some(width);
                }
                last_falling = Some(idx);
            }
        }
        previous = cur;
    }

    let low_pulse_open_at_start = edges > 0 && first_edge_rising == Some(true);
    let low_pulse_open_at_end = edges > 0 && !previous && first_edge_rising.is_some();
    let truncated_start = first_bit || low_pulse_open_at_start;
    let truncated_end = last_bit || (edges > 0 && !previous);

    let avg = |xs: &[usize]| -> Option<f64> {
        if xs.is_empty() {
            None
        } else {
            Some(xs.iter().sum::<usize>() as f64 / xs.len() as f64)
        }
    };
    let pulse_high_avg_samples = avg(&high_runs);
    let pulse_low_avg_samples = avg(&low_runs);
    let period_avg_samples = avg(&periods);
    let period_duty_pct = if duties.is_empty() {
        None
    } else {
        Some((duties.iter().sum::<f64>() / duties.len() as f64) * 100.0)
    };
    let period_min_samples = periods.iter().copied().min();
    let period_max_samples = periods.iter().copied().max();
    let period_first_samples = periods.first().copied();

    let duty_pct = if len == 0 {
        None
    } else {
        Some(((high_count as f64 / len as f64) * 100.0).clamp(0.0, 100.0))
    };
    let duration_us = dt_per_sample.map(|dt| len as f64 * dt);
    let signal_freq_label = match (dt_per_sample, period_avg_samples) {
        (Some(dt), Some(p)) if p > 0.0 => Some(format_freq_from_dt(p * dt)),
        _ => None,
    };
    let short = len < MIN_RELIABLE_SEGMENT_SAMPLES;
    let mut reasons = Vec::new();
    if short {
        reasons.push("short-segment".to_string());
    }

    SegmentMeasurement {
        index,
        start,
        end,
        sample_count: len,
        duration_us,
        rising_edges,
        falling_edges,
        high_count,
        duty_pct,
        period_duty_pct,
        pulse_high_avg_samples,
        pulse_low_avg_samples,
        period_avg_samples,
        period_min_samples,
        period_max_samples,
        period_first_samples,
        signal_freq_label,
        truncated_start,
        truncated_end,
        low_pulse_open_at_start,
        low_pulse_open_at_end,
        first_level: first_bit,
        last_level: last_bit,
        short,
        reliable: !short,
        reasons,
    }
}

fn segment_boundary_open_flags(segments: &[SegmentMeasurement]) -> (bool, bool) {
    let mut high_open = false;
    let mut low_open = false;
    for (idx, segment) in segments.iter().enumerate() {
        if idx > 0 {
            if segment.first_level {
                high_open = true;
            } else {
                low_open = true;
            }
        }
        if idx + 1 < segments.len() {
            if segment.last_level {
                high_open = true;
            } else {
                low_open = true;
            }
        }
    }
    (high_open, low_open)
}

/// Compute exact cursor measurements on `channel` over half-open sample range `[i0, i1)`.
/// Aligned with item 326: integer sample indices are exact; seconds/frequency are computed
/// ONLY when `capture.rate.is_exact()`.
///
/// Gap/segment semantics align with item 338: measurement is performed strictly
/// inside continuous segments, never across a break. Crossing a known gap or
/// having unknown gap positions never treats the concatenated vector as
/// continuous, and Δt / original span is withheld whenever missing duration is
/// unknown.
pub fn measure_sample_window(
    capture: &LogicCapture,
    channel: usize,
    raw_i0: usize,
    raw_i1: usize,
) -> MeasurementSummary {
    let ch = channel.min(capture.width.channel_count().saturating_sub(1));
    let len = capture.samples.len();
    let reversed_selection = raw_i0 > raw_i1;
    let (a, b) = if reversed_selection { (raw_i1, raw_i0) } else { (raw_i0, raw_i1) };
    let i0 = a.min(len);
    let i1 = b.min(len);
    let sample_count = i1.saturating_sub(i0);
    let global_reasons = capture_global_reasons(capture);

    if sample_count == 0 {
        let unknown_reason = capture.unknown_gap_position_reason();
        // Reuse the same malformed raw reversed range repair as `continuity_in`
        // so the zero-sample path reports the `invalid-excluded-range` marker
        // and taint reason instead of the raw gap text.
        let repaired_gaps = capture.repaired_gaps_for_view();
        let mut affected_gaps: Vec<&CaptureGap> = Vec::new();
        let mut in_tainted_or_gap_region = false;
        let mut global_taint = false;
        for gap in &repaired_gaps {
            let is_taint = gap.taint_to_end || gap.overflow;
            if is_taint {
                global_taint = true;
                if i0 >= gap.start_sample {
                    in_tainted_or_gap_region = true;
                    affected_gaps.push(gap);
                }
            } else if i0 >= gap.start_sample && i0 <= gap.end_sample {
                // Zero-width break exactly at the cursor, or cursor inside /
                // on the boundary of an excluded range.
                in_tainted_or_gap_region = true;
                affected_gaps.push(gap);
            }
        }
        if global_taint {
            // An empty cursor window in a capture carrying a taint/overflow
            // sentinel must never claim reliable continuity.
            in_tainted_or_gap_region = true;
        }
        let mut incomplete_reasons = Vec::new();
        let mut unreliable_reasons = Vec::new();
        let (continuity, reliability, reliable, gap_count) =
            if let Some(reason) = unknown_reason {
                push_unique_reason(&mut incomplete_reasons, &reason);
                unreliable_reasons.push("unknown-gap".to_string());
                (
                    MeasurementContinuity::UnknownGaps { reason },
                    MeasurementReliability::Unmeasurable,
                    false,
                    0usize,
                )
            } else if in_tainted_or_gap_region {
                for gap in &affected_gaps {
                    for reason in &gap.reasons {
                        push_unique_reason(&mut incomplete_reasons, reason);
                    }
                }
                push_unique_reason(
                    &mut incomplete_reasons,
                    "empty-window-in-tainted-or-gap-region",
                );
                unreliable_reasons.push("empty-window-in-tainted-or-gap-region".to_string());
                let gap_count = affected_gaps.len().max(1);
                (
                    MeasurementContinuity::Segmented {
                        gap_count,
                        segment_count: 0,
                    },
                    MeasurementReliability::Unmeasurable,
                    false,
                    gap_count,
                )
            } else {
                (
                    MeasurementContinuity::Continuous,
                    MeasurementReliability::Reliable,
                    true,
                    0usize,
                )
            };
        for reason in &global_reasons {
            push_unique_reason(&mut incomplete_reasons, reason);
        }
        return MeasurementSummary {
            channel: ch,
            i0,
            i1,
            sample_count: 0,
            reversed_selection,
            dt_us: None,
            inv_dt_label: "—".to_string(),
            rising_edges: 0,
            falling_edges: 0,
            high_count: 0,
            duty_pct: None,
            period_duty_pct: None,
            pulse_high_avg_samples: None,
            pulse_low_avg_samples: None,
            period_avg_samples: None,
            signal_freq_label: None,
            truncated_start: false,
            truncated_end: false,
            low_pulse_open_at_start: false,
            low_pulse_open_at_end: false,
            continuity,
            reliability,
            reliable,
            unreliable_reasons,
            incomplete_reasons,
            global_reasons,
            samples_scanned: 0,
            original_span_samples: None,
            gap_count,
            segment_count: 0,
            segments: Vec::new(),
            high_pulse_open_at_segment_boundary: false,
            low_pulse_open_at_segment_boundary: false,
        };
    }

    let dt = capture.rate.dt_us();
    match capture.continuity_in(i0, i1) {
        CaptureContinuity::UnknownGapPositions { reason } => {
            let mut incomplete_reasons = Vec::new();
            push_unique_reason(&mut incomplete_reasons, &reason);
            for item in &global_reasons {
                push_unique_reason(&mut incomplete_reasons, item);
            }
            MeasurementSummary {
                channel: ch,
                i0,
                i1,
                sample_count,
                reversed_selection,
                dt_us: None,
                inv_dt_label: "—".to_string(),
                rising_edges: 0,
                falling_edges: 0,
                high_count: 0,
                duty_pct: None,
                period_duty_pct: None,
                pulse_high_avg_samples: None,
                pulse_low_avg_samples: None,
                period_avg_samples: None,
                signal_freq_label: None,
                truncated_start: false,
                truncated_end: false,
                low_pulse_open_at_start: false,
                low_pulse_open_at_end: false,
                continuity: MeasurementContinuity::UnknownGaps { reason },
                reliability: MeasurementReliability::Unmeasurable,
                reliable: false,
                unreliable_reasons: vec!["unknown-gap".to_string()],
                incomplete_reasons,
                global_reasons,
                samples_scanned: 0,
                original_span_samples: None,
                gap_count: 0,
                segment_count: 0,
                segments: Vec::new(),
                high_pulse_open_at_segment_boundary: false,
                low_pulse_open_at_segment_boundary: false,
            }
        }
        CaptureContinuity::Known {
            segments: raw_segments,
            gap_ranges,
            crosses_gap,
        } => {
            let seg_measures: Vec<SegmentMeasurement> = raw_segments
                .iter()
                .enumerate()
                .map(|(idx, seg)| measure_segment(capture, ch, seg.start, seg.end, idx, dt))
                .collect();
            let gap_count = gap_ranges.len();
            let mut incomplete_reasons: Vec<String> = Vec::new();
            for gap in &gap_ranges {
                for reason in &gap.reasons {
                    push_unique_reason(&mut incomplete_reasons, reason);
                }
            }
            for reason in &global_reasons {
                push_unique_reason(&mut incomplete_reasons, reason);
            }

            if crosses_gap {
                let segment_count = seg_measures.len();
                let samples_scanned: usize = seg_measures.iter().map(|seg| seg.sample_count).sum();
                let rising_edges: u64 = seg_measures.iter().map(|seg| seg.rising_edges).sum();
                let falling_edges: u64 = seg_measures.iter().map(|seg| seg.falling_edges).sum();
                let high_count: usize = seg_measures.iter().map(|seg| seg.high_count).sum();
                let duty_pct = if samples_scanned > 0 {
                    Some(
                        ((high_count as f64 / samples_scanned as f64) * 100.0)
                            .clamp(0.0, 100.0),
                    )
                } else {
                    None
                };
                let has_short = seg_measures.iter().any(|seg| seg.short);
                let mut unreliable_reasons = vec!["known-gap".to_string()];
                if has_short {
                    unreliable_reasons.push("short-segment".to_string());
                }
                let reliability = if seg_measures.is_empty() {
                    unreliable_reasons.push("no-continuous-segment".to_string());
                    MeasurementReliability::Unmeasurable
                } else {
                    MeasurementReliability::Limited
                };
                let (high_boundary, low_boundary) =
                    segment_boundary_open_flags(&seg_measures);
                let truncated_start = seg_measures
                    .first()
                    .is_some_and(|seg| seg.truncated_start);
                let truncated_end = seg_measures.last().is_some_and(|seg| seg.truncated_end);
                let low_open_start = seg_measures
                    .first()
                    .is_some_and(|seg| seg.low_pulse_open_at_start);
                let low_open_end = seg_measures
                    .last()
                    .is_some_and(|seg| seg.low_pulse_open_at_end);
                return MeasurementSummary {
                    channel: ch,
                    i0,
                    i1,
                    sample_count,
                    reversed_selection,
                    // Original span across a discontinuity is unknown: never use
                    // concatenated indices as a fake Δt.
                    dt_us: None,
                    inv_dt_label: "—".to_string(),
                    rising_edges,
                    falling_edges,
                    high_count,
                    duty_pct,
                    // Per-segment stats live in `segments`; do not mix them into a
                    // single window-level period/frequency.
                    period_duty_pct: None,
                    pulse_high_avg_samples: None,
                    pulse_low_avg_samples: None,
                    period_avg_samples: None,
                    signal_freq_label: None,
                    truncated_start,
                    truncated_end,
                    low_pulse_open_at_start: low_open_start,
                    low_pulse_open_at_end: low_open_end,
                    continuity: MeasurementContinuity::Segmented {
                        gap_count,
                        segment_count,
                    },
                    reliability,
                    reliable: false,
                    unreliable_reasons,
                    incomplete_reasons,
                    global_reasons,
                    samples_scanned,
                    original_span_samples: None,
                    gap_count,
                    segment_count,
                    segments: seg_measures,
                    high_pulse_open_at_segment_boundary: high_boundary,
                    low_pulse_open_at_segment_boundary: low_boundary,
                };
            }

            // No gap affects this window: one continuous segment `[i0, i1)`.
            let seg = if seg_measures.len() == 1
                && seg_measures[0].start == i0
                && seg_measures[0].end == i1
            {
                seg_measures[0].clone()
            } else {
                measure_segment(capture, ch, i0, i1, 0, dt)
            };
            let short = sample_count < MIN_RELIABLE_SEGMENT_SAMPLES;
            let mut unreliable_reasons = Vec::new();
            if short {
                unreliable_reasons.push("short-segment".to_string());
            }
            let reliability = if unreliable_reasons.is_empty() {
                MeasurementReliability::Reliable
            } else {
                MeasurementReliability::Limited
            };
            let dt_us = dt.map(|dt| sample_count as f64 * dt);
            let inv_dt_label = dt_us.map_or_else(|| "—".to_string(), format_freq_from_dt);
            let signal_freq_label = match (dt, seg.period_avg_samples) {
                (Some(dt), Some(p)) if p > 0.0 => Some(format_freq_from_dt(p * dt)),
                _ => None,
            };
            MeasurementSummary {
                channel: ch,
                i0,
                i1,
                sample_count,
                reversed_selection,
                dt_us,
                inv_dt_label,
                rising_edges: seg.rising_edges,
                falling_edges: seg.falling_edges,
                high_count: seg.high_count,
                duty_pct: seg.duty_pct,
                period_duty_pct: seg.period_duty_pct,
                pulse_high_avg_samples: seg.pulse_high_avg_samples,
                pulse_low_avg_samples: seg.pulse_low_avg_samples,
                period_avg_samples: seg.period_avg_samples,
                signal_freq_label,
                truncated_start: seg.truncated_start,
                truncated_end: seg.truncated_end,
                low_pulse_open_at_start: seg.low_pulse_open_at_start,
                low_pulse_open_at_end: seg.low_pulse_open_at_end,
                continuity: MeasurementContinuity::Continuous,
                reliability,
                reliable: reliability == MeasurementReliability::Reliable,
                unreliable_reasons,
                incomplete_reasons,
                global_reasons,
                samples_scanned: sample_count,
                original_span_samples: Some(sample_count),
                gap_count: 0,
                segment_count: 1,
                segments: vec![seg],
                high_pulse_open_at_segment_boundary: false,
                low_pulse_open_at_segment_boundary: false,
            }
        }
    }
}

/// Losslessly percent-encode free text embedded in comma-delimited
/// `# key=value,...` CSV metadata comments (device label, rate source, fallback
/// reason, window/segment reason lists).
///
/// Encoding works on raw UTF-8 bytes and never truncates, normalizes, or
/// rewrites content, so the inverse decode is byte-exact:
/// `%` -> `%25`, `,` -> `%2C`, `"` -> `%22`, `'` -> `%27`, `=` -> `%3D`,
/// `;` -> `%3B`, `+` -> `%2B`, and every control byte (`< 0x20` or `0x7F`,
/// including CR/LF/tab/NUL) -> uppercase `%XX`. All other bytes (including
/// multi-byte UTF-8 sequences) pass through unchanged. The wire form therefore
/// never contains a raw `,` `"` `=` `;` or control byte, can never forge a
/// pseudo field (`reliability=`, `time_axis=`, ...), quote, or physical line,
/// and `=abc` / `'=abc` (or any other formula prefix) stay distinct and
/// reversible. Safe strings such as `TIM4`, `seq-gap` and `short-segment` are
/// unchanged, keeping `# time_axis=exact,rate_source=...` prefixes intact.
fn escape_csv_meta_value(raw: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out: Vec<u8> = Vec::with_capacity(raw.len() + 8);
    let push_hex = |out: &mut Vec<u8>, byte: u8| {
        out.push(b'%');
        out.push(HEX[(byte >> 4) as usize]);
        out.push(HEX[(byte & 0x0F) as usize]);
    };
    for &byte in raw.as_bytes() {
        match byte {
            b'%' => out.extend_from_slice(b"%25"),
            b',' => out.extend_from_slice(b"%2C"),
            b'"' => out.extend_from_slice(b"%22"),
            b'\'' => out.extend_from_slice(b"%27"),
            b'=' => out.extend_from_slice(b"%3D"),
            b';' => out.extend_from_slice(b"%3B"),
            b'+' => out.extend_from_slice(b"%2B"),
            0x00..=0x1F | 0x7F => push_hex(&mut out, byte),
            _ => out.push(byte),
        }
    }
    String::from_utf8(out).expect("percent-encoding preserves UTF-8")
}

fn segment_frequency_hz(seg: &SegmentMeasurement) -> Option<f64> {
    let period = seg.period_avg_samples?;
    if period <= 0.0 || seg.sample_count == 0 {
        return None;
    }
    let dt = seg.duration_us? / seg.sample_count as f64;
    if !dt.is_finite() || dt <= 0.0 {
        return None;
    }
    let hz = 1_000_000.0 / (period * dt);
    hz.is_finite().then_some(hz)
}

/// Normalized half-open sample bounds `[vs, ve)` for a CSV export request.
fn csv_view_bounds(
    capture: &LogicCapture,
    view_start_idx: usize,
    view_end_idx: usize,
) -> (usize, usize) {
    let len = capture.samples.len();
    if len == 0 {
        (0, 0)
    } else {
        let a = view_start_idx.min(len);
        let b = view_end_idx.min(len);
        if a <= b { (a, b) } else { (b, a) }
    }
}

/// True when CSV export would decimate the requested view into a lossy display summary.
fn csv_export_is_lossy_summary(
    capture: &LogicCapture,
    view_start_idx: usize,
    view_end_idx: usize,
) -> bool {
    let (vs, ve) = csv_view_bounds(capture, view_start_idx, view_end_idx);
    ve.saturating_sub(vs) > MAX_CSV_ROWS
}

/// True when a status line carries the lossy CSV display-summary disclosure.
fn status_reports_lossy_summary(status: &str) -> bool {
    status.contains(LOSSY_STATUS_ZH) && status.contains(LOSSY_STATUS_EN)
}

/// Export current sample window and visible capture channels as CSV.
/// Always includes `sample_index`; emits `time_us` ONLY when `capture.rate.is_exact()`.
///
/// Row cap: at most `MAX_CSV_ROWS` data rows. When `span_rows > MAX_CSV_ROWS`
/// the export becomes a **lossy display summary**: it selects genuine samples
/// per bucket while staying `<= MAX_CSV_ROWS`. Every non-final bucket emits its
/// first sample plus at most one differing sample (the highest-valued differing
/// word in that bucket). The final bucket always emits the genuine final sample
/// `ve - 1`: if a differing sample earlier than `ve - 1` exists, it emits the
/// highest-valued such differing sample before the final sample (so the final
/// bucket's first sample can be omitted); if the final sample is the highest
/// differing sample, it emits the bucket's first sample before the final sample;
/// if every sample in the bucket matches, it emits only the final sample. Every
/// emitted row has a real `sample_index` and its unmodified sample value, but
/// this is NOT a min/max or bitwise envelope and it does NOT guarantee
/// preserving every short pulse on every channel; some pulses are omitted.
///
/// If a future requirement needs provable per-bit pulse retention, it requires
/// paged raw-sample export or another safe lossless representation (not
/// implemented by this preview).
pub fn export_csv(
    capture: &LogicCapture,
    view_start_idx: usize,
    view_end_idx: usize,
    meas: &MeasurementSummary,
) -> String {
    let width = capture.width;
    let ch_count = width.channel_count();
    // Absolute time is emitted only when continuity is provable capture-wide:
    // exact rate AND no known gap/taint/overflow/unknown-gap marker.
    let exact_time = capture.absolute_time_axis_available();
    let safe_device = escape_csv_meta_value(&capture.device_label);
    let safe_rate_source = escape_csv_meta_value(&capture.rate.source);
    let mut out = String::new();
    let _ = writeln!(
        out,
        "# Skylight Logic Analyzer CSV ({}, device={safe_device})",
        width.short_label()
    );
    if exact_time {
        let hz = capture.rate.hz.unwrap_or(0.0);
        let _ = writeln!(
            out,
            "# time_axis=exact,rate_source={safe_rate_source},rate_hz={hz:.3}"
        );
    } else {
        let safe_reason = escape_csv_meta_value(&capture.time_axis_fallback_reason());
        let _ = writeln!(
            out,
            "# time_axis=sample_index_only,rate_source={safe_rate_source},self_clock={},reason={safe_reason}",
            capture.rate.self_clock
        );
    }
    let dt_str = meas.dt_us.map_or_else(|| "unavailable".to_string(), |v| format!("{v:.3}"));
    let freq_str = meas
        .signal_freq_label
        .as_deref()
        .unwrap_or("unavailable");
    let duty_str = meas.duty_pct.map_or_else(|| "unavailable".to_string(), |v| format!("{v:.2}"));
    let _ = writeln!(
        out,
        "# cursor_i0={},cursor_i1={},sample_count={},ch=D{},rising={},falling={},duty_pct={duty_str},dt_us={dt_str},signal_freq={freq_str},truncated_start={},truncated_end={}",
        meas.i0,
        meas.i1,
        meas.sample_count,
        meas.channel,
        meas.rising_edges,
        meas.falling_edges,
        meas.truncated_start,
        meas.truncated_end
    );
    let _ = writeln!(
        out,
        "# ovr={},dma_err={},seq_gaps={},dropped_bytes={},complete={},timeout={}",
        capture.counters.ovr,
        capture.counters.dma_err,
        capture.counters.seq_gaps,
        capture.counters.dropped_bytes,
        capture.complete,
        capture.timeout
    );
    let continuity_label = match &meas.continuity {
        MeasurementContinuity::Continuous => "continuous",
        MeasurementContinuity::Segmented { .. } => "segmented",
        MeasurementContinuity::UnknownGaps { .. } => "unknown-gap-position",
    };
    let reliability_label = match meas.reliability {
        MeasurementReliability::Reliable => "reliable",
        MeasurementReliability::Limited => "limited",
        MeasurementReliability::Unmeasurable => "unmeasurable",
    };
    let original_span = meas
        .original_span_samples
        .map_or_else(|| "unavailable".to_string(), |span| span.to_string());
    let window_reasons = combined_measurement_reasons(meas);
    let reasons_csv = window_reasons
        .iter()
        .map(|reason| escape_csv_meta_value(reason))
        .collect::<Vec<_>>()
        .join(";");
    let _ = writeln!(
        out,
        "# continuity={continuity_label},reliability={reliability_label},reliable={},segments={},gaps={},samples_scanned={},original_span_samples={original_span},reasons={reasons_csv}",
        meas.reliable,
        meas.segment_count,
        meas.gap_count,
        meas.samples_scanned,
    );
    for seg in &meas.segments {
        let seg_dt = seg
            .duration_us
            .map_or_else(|| "unavailable".to_string(), |v| format!("{v:.3}"));
        // Short segments never extrapolate derived period/frequency statistics,
        // even if the observed edges happen to yield one period.
        let seg_freq = if seg.short {
            "unavailable".to_string()
        } else {
            segment_frequency_hz(seg)
                .map_or_else(|| "unavailable".to_string(), |v| format!("{v:.3}"))
        };
        let seg_duty = seg
            .duty_pct
            .map_or_else(|| "unavailable".to_string(), |v| format!("{v:.2}"));
        let opt_avg = |value: Option<f64>| {
            value.map_or_else(|| "unavailable".to_string(), |v| format!("{v:.3}"))
        };
        let opt_usize = |value: Option<usize>| {
            value.map_or_else(|| "unavailable".to_string(), |v| v.to_string())
        };
        let period_avg = if seg.short {
            "unavailable".to_string()
        } else {
            opt_avg(seg.period_avg_samples)
        };
        let period_min = if seg.short {
            "unavailable".to_string()
        } else {
            opt_usize(seg.period_min_samples)
        };
        let period_max = if seg.short {
            "unavailable".to_string()
        } else {
            opt_usize(seg.period_max_samples)
        };
        let period_first = if seg.short {
            "unavailable".to_string()
        } else {
            opt_usize(seg.period_first_samples)
        };
        let period_duty = if seg.short {
            "unavailable".to_string()
        } else {
            seg.period_duty_pct
                .map_or_else(|| "unavailable".to_string(), |v| format!("{v:.2}"))
        };
        let seg_reasons = seg
            .reasons
            .iter()
            .map(|reason| escape_csv_meta_value(reason))
            .collect::<Vec<_>>()
            .join(";");
        let seg_reliability = if seg.reliable { "reliable" } else { "limited" };
        let _ = writeln!(
            out,
            "# segment i0={},i1={},sample_count={},short_segment={},continuity={continuity_label},reliability={seg_reliability},dt_us={seg_dt},freq_hz={seg_freq},duty_pct={seg_duty},reasons={seg_reasons},period_avg_samples={period_avg},period_min_samples={period_min},period_max_samples={period_max},period_first_samples={period_first},period_duty_pct={period_duty},pulse_high_avg_samples={},pulse_low_avg_samples={},rising={},falling={}",
            seg.start,
            seg.end,
            seg.sample_count,
            seg.short,
            opt_avg(seg.pulse_high_avg_samples),
            opt_avg(seg.pulse_low_avg_samples),
            seg.rising_edges,
            seg.falling_edges,
        );
    }

    let (vs, ve) = csv_view_bounds(capture, view_start_idx, view_end_idx);
    let span_rows = ve.saturating_sub(vs);
    let decimated = span_rows > MAX_CSV_ROWS;
    if decimated {
        let _ = writeln!(
            out,
            "# decimated=lossy_display_summary,original_rows={span_rows},max_rows={MAX_CSV_ROWS},lossless=false,all_short_pulses_preserved=false"
        );
        let _ = writeln!(
            out,
            "# lossy_summary=lossy display summary: cannot guarantee preserving every short pulse on every channel. Rows are genuine samples selected from buckets. Provable per-bit pulse retention requires paged raw samples or a safe lossless representation (not implemented in this preview)"
        );
    }

    let _ = write!(out, "sample_index");
    if exact_time {
        let _ = write!(out, ",time_us");
    }
    let _ = write!(out, ",word_hex");
    for ch in 0..ch_count {
        let _ = write!(out, ",D{ch}");
    }
    out.push('\n');

    if span_rows == 0 {
        return out;
    }

    let mask = width.mask();
    let hex_digits = if ch_count > 8 { 4 } else { 2 };
    let write_row = |buf: &mut String, idx: usize, word: u16| {
        let w = word & mask;
        let _ = write!(buf, "{idx}");
        if exact_time {
            if let Some(t_us) = capture.exact_sample_time_us(idx) {
                let _ = write!(buf, ",{t_us:.3}");
            }
        }
        let _ = write!(buf, ",0x{w:0hex_digits$X}");
        for ch in 0..ch_count {
            let _ = write!(buf, ",{}", (w >> ch) & 1);
        }
        buf.push('\n');
    };

    if !decimated {
        for idx in vs..ve {
            write_row(&mut out, idx, capture.samples[idx]);
        }
        return out;
    }

    // Lossy display summary (real-sample bucketed selection): EVERY emitted row carries a
    // genuine `sample_index` AND its exact unmodified sample value `capture.samples[idx] & mask`
    // (never synthetic OR/AND). Each non-final bucket keeps its first sample plus at most ONE
    // differing sample (the highest-valued differing word in that bucket), so short pulses on
    // other bits/positions inside the same bucket may be omitted; it is not a min/max or per-bit
    // envelope. The final bucket always emits the genuine final sample `ve - 1` and at most one
    // earlier row: when a differing sample earlier than `ve - 1` exists it emits the highest-valued
    // such sample (omitting the final bucket's first sample); when the final sample itself is the
    // highest differing sample it emits the bucket's first sample; when every sample in the bucket
    // matches it emits only the final sample. All within `<= MAX_CSV_ROWS`. Provable per-bit pulse
    // retention would require paged raw-sample export or a safe lossless representation (not
    // implemented here).
    let max_buckets = (MAX_CSV_ROWS / 2).max(1);
    let bucket_size = (span_rows + max_buckets - 1) / max_buckets; // ceil_div
    let mut emitted = 0usize;
    let mut last_emitted_idx: Option<usize> = None;
    let mut start = vs;
    while start < ve && emitted < MAX_CSV_ROWS {
        let end = (start + bucket_size).min(ve);
        let is_last_bucket = end == ve;
        let first_val = capture.samples[start] & mask;
        let mut diff_idx: Option<usize> = None;
        let mut max_val = first_val;
        for idx in (start + 1)..end {
            let w = capture.samples[idx] & mask;
            if w != first_val && (diff_idx.is_none() || w > max_val) {
                diff_idx = Some(idx);
                max_val = w;
            }
        }
        if is_last_bucket {
            let final_idx = ve - 1;
            if let Some(d_idx) = diff_idx {
                if d_idx < final_idx && emitted + 2 <= MAX_CSV_ROWS {
                    write_row(&mut out, d_idx, capture.samples[d_idx]);
                    emitted += 1;
                    last_emitted_idx = Some(d_idx);
                } else if emitted + 2 <= MAX_CSV_ROWS && start < final_idx {
                    write_row(&mut out, start, capture.samples[start]);
                    emitted += 1;
                    last_emitted_idx = Some(start);
                }
            }
            if last_emitted_idx != Some(final_idx) && emitted < MAX_CSV_ROWS {
                write_row(&mut out, final_idx, capture.samples[final_idx]);
                emitted += 1;
                last_emitted_idx = Some(final_idx);
            }
        } else {
            write_row(&mut out, start, capture.samples[start]);
            emitted += 1;
            last_emitted_idx = Some(start);
            if let Some(d_idx) = diff_idx {
                if emitted + 1 < MAX_CSV_ROWS {
                    write_row(&mut out, d_idx, capture.samples[d_idx]);
                    emitted += 1;
                    last_emitted_idx = Some(d_idx);
                }
            }
        }
        start = end;
    }
    let _ = last_emitted_idx;
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DragMode {
    None,
    Cursor0,
    Cursor1,
    BoxSelect { anchor_idx: usize },
    Pan { start_view_start: usize, start_view_end: usize },
}

/// Interactive state for the Rune 8/16-bit digital logic analyzer pane.
pub struct LogicAnalyzerState {
    /// Requested width for the NEXT capture (never retroactively reinterprets current capture).
    pub requested_width: LogicWidth,
    pub mode: CaptureMode,
    pub clock: ClockSource,
    pub show_decode: bool,
    pub obs_open: bool,
    /// Active view window in half-open integer sample indices `[view_start_idx, view_end_idx)`.
    pub view_start_idx: usize,
    pub view_end_idx: usize,
    /// Active cursor selection (may be reversed during drag; `measurement()` reports `reversed_selection`).
    pub cursor_a_idx: usize,
    pub cursor_b_idx: usize,
    /// Channel selected for measurement readout (`0..capture.width.channel_count()`).
    pub measure_channel: usize,
    pub hover_idx: Option<usize>,
    drag_mode: DragMode,
    pub capture: LogicCapture,
    pub capture_count: u64,
    pub capturing: bool,
    pub op_logs: Vec<OpFactEvent>,
    next_op_seq: u64,
    pub last_status: Option<String>,
    pub last_csv: Option<String>,
    pub source_label: String,
    pub source_is_mock: bool,
    pub trace_truncated: bool,
    /// Cached measurement summary keyed by `(capture_id, cursor_a, cursor_b, measure_channel)`.
    /// Uses `RefCell` so read-only render passes populate and reuse the cache.
    meas_cache: std::cell::RefCell<Option<((u64, usize, usize, usize), MeasurementSummary)>>,
    meas_recompute_count: std::cell::Cell<u64>,
    /// Live viewport geometry updated on every layout pass (used by wheel zoom/pan and hover).
    last_geom: std::cell::Cell<WaveformGeometry>,
    source: Box<dyn LogicDataSource>,
}

fn sanitize_capture(cap: &mut LogicCapture, max_samples: usize) {
    if cap.samples.len() > max_samples {
        cap.samples.truncate(max_samples);
        cap.complete = false;
        cap.integrity_reasons
            .push(format!("超过前端上限 {max_samples} 样本已截断"));
    }
    let mask = cap.width.mask();
    for s in &mut cap.samples {
        *s &= mask;
    }
    if cap.channel_names.len() > 16 {
        cap.channel_names.truncate(16);
    }
    for name in &mut cap.channel_names {
        if name.chars().count() > MAX_CHANNEL_NAME_CHARS {
            *name = name.chars().take(MAX_CHANNEL_NAME_CHARS).collect();
        }
    }
    if cap.decode_bubbles.len() > MAX_DECODE_BUBBLES {
        cap.decode_bubbles.truncate(MAX_DECODE_BUBBLES);
    }
    for b in &mut cap.decode_bubbles {
        if b.label.chars().count() > MAX_BUBBLE_LABEL_CHARS {
            b.label = b.label.chars().take(MAX_BUBBLE_LABEL_CHARS).collect();
        }
    }
    cap.normalize_gaps();
}

impl LogicAnalyzerState {
    pub fn from_source(mut source: Box<dyn LogicDataSource>, width: LogicWidth) -> Self {
        let source_label = source.source_label().to_string();
        let source_is_mock = source.is_mock();
        let max_samples = source.max_samples().min(MAX_CAPTURE_SAMPLES);
        let req = LogicCaptureRequest {
            width,
            mode: CaptureMode::Burst1MiB,
            clock: ClockSource::Tim4,
            capture_seq: 1,
        };
        let capture = match source.capture(&req) {
            Ok(mut cap) => {
                sanitize_capture(&mut cap, max_samples);
                cap
            }
            Err(err) => LogicCapture {
                capture_id: 1,
                device_label: if source_is_mock {
                    "Mock-Probe (本地预览夹具)".to_string()
                } else {
                    "Logic Source".to_string()
                },
                width,
                mode: req.mode,
                clk_src: req.clock,
                rate: RateInfo::unknown("数据源已断开"),
                origin_us: 0.0,
                samples: Vec::new(),
                reported_sample_count: 0,
                complete: false,
                timeout: false,
                integrity_reasons: vec![err],
                counters: HardwareCounters::default(),
                connection: ConnectionState::Disconnected,
                channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
                decode_bubbles: Vec::new(),
                gaps: Vec::new(),
                unknown_gap_reason: None,
                seq_gaps_located: false,
                dropped_bytes_located: false,
                ovr_located: false,
                seq_gap_coverage: None,
                dropped_byte_coverage: None,
                ovr_coverage: None,
            },
        };
        let len = capture.samples.len();
        let (cursor_a_idx, cursor_b_idx) = if len >= 1500 {
            (700, 1500)
        } else {
            (0, len)
        };
        let mut state = Self {
            requested_width: width,
            mode: req.mode,
            clock: req.clock,
            show_decode: true,
            obs_open: false,
            view_start_idx: 0,
            view_end_idx: len,
            cursor_a_idx,
            cursor_b_idx,
            measure_channel: 0,
            hover_idx: None,
            drag_mode: DragMode::None,
            capture,
            capture_count: 1,
            capturing: false,
            op_logs: Vec::new(),
            next_op_seq: 1,
            last_status: None,
            last_csv: None,
            source_label,
            source_is_mock,
            trace_truncated: false,
            meas_cache: std::cell::RefCell::new(None),
            meas_recompute_count: std::cell::Cell::new(0),
            last_geom: std::cell::Cell::new(compute_waveform_geometry(640.0, 320.0, width)),
            source,
        };
        state.record_capture_fact();
        state
    }

    #[cfg(test)]
    pub fn mock(width: LogicWidth) -> Self {
        Self::from_source(Box::new(MockLogicDataSource::default()), width)
    }

    /// Build a live (non-mock) state from a real Host `logic.read samples` capture.
    /// Does not attach any mock generator; subsequent captures are driven asynchronously
    /// through `logic_live`.
    pub fn from_live_capture(capture: LogicCapture) -> Self {
        struct LiveReadonlySource;
        impl LogicDataSource for LiveReadonlySource {
            fn source_label(&self) -> &str {
                "Host Logic"
            }
            fn capture(&mut self, _req: &LogicCaptureRequest) -> Result<LogicCapture, String> {
                Err("请通过真实 Host 异步会话发起抓取（生产模式禁止 Mock）".to_string())
            }
        }
        let width = capture.width;
        let len = capture.samples.len();
        let (cursor_a_idx, cursor_b_idx) = (0, len);
        let mut state = Self {
            requested_width: width,
            mode: capture.mode,
            clock: capture.clk_src,
            show_decode: true,
            obs_open: false,
            view_start_idx: 0,
            view_end_idx: len,
            cursor_a_idx,
            cursor_b_idx,
            measure_channel: 0,
            hover_idx: None,
            drag_mode: DragMode::None,
            capture,
            capture_count: 1,
            capturing: false,
            op_logs: Vec::new(),
            next_op_seq: 1,
            last_status: None,
            last_csv: None,
            source_label: "Host Logic".to_string(),
            source_is_mock: false,
            trace_truncated: false,
            meas_cache: std::cell::RefCell::new(None),
            meas_recompute_count: std::cell::Cell::new(0),
            last_geom: std::cell::Cell::new(compute_waveform_geometry(640.0, 320.0, width)),
            source: Box::new(LiveReadonlySource),
        };
        state.record_capture_fact();
        state
    }

    fn trim_op_logs(&mut self) {
        if self.op_logs.len() > MAX_OP_LOGS {
            let overflow = self.op_logs.len() - MAX_OP_LOGS;
            self.op_logs.drain(0..overflow);
        }
    }

    fn push_fact(&mut self, actor: OpActor, fact: String, tone: OpTone) {
        let seq = self.next_op_seq;
        self.next_op_seq = self.next_op_seq.saturating_add(1);
        self.op_logs.push(OpFactEvent {
            seq,
            capture_id: self.capture.capture_id,
            timestamp_label: format!("#{seq:04}"),
            actor,
            fact,
            tone,
        });
        self.trim_op_logs();
    }

    fn record_capture_fact(&mut self) {
        let status = self.capture.integrity_status();
        let prefix = if self.source_is_mock { "[Mock] " } else { "" };
        let c = &self.capture.counters;
        let fact = format!(
            "{prefix}采集 #{} · {} · {} · {} · 实际 {} / 上报 {} 样本 · ovr={} dma_err={} seq_gaps={} dropped={} B · {}",
            self.capture.capture_id,
            self.capture.width.short_label(),
            self.capture.mode.chip_label(),
            self.capture.clk_src.chip_label(),
            crate::log_model::with_commas(self.capture.samples.len()),
            crate::log_model::with_commas(self.capture.reported_sample_count as usize),
            c.ovr,
            c.dma_err,
            c.seq_gaps,
            c.dropped_bytes,
            status.short_label(),
        );
        let tone = match status {
            IntegrityStatus::Complete => OpTone::Ok,
            IntegrityStatus::UnknownRate(_)
            | IntegrityStatus::Incomplete(_)
            | IntegrityStatus::HardwareAnomaly(_)
            | IntegrityStatus::Overflow(_)
            | IntegrityStatus::Discontinuous(_)
            | IntegrityStatus::Disconnected => OpTone::Warn,
        };
        self.push_fact(OpActor::Device, fact, tone);
    }

    /// Update requested width. Does NOT reinterpret existing captured samples;
    /// re-captures if connected, otherwise records pending width for the next capture.
    pub fn set_width(&mut self, width: LogicWidth) {
        if self.requested_width == width && self.capture.width == width {
            return;
        }
        self.requested_width = width;
        self.measure_channel = self.measure_channel.min(width.channel_count().saturating_sub(1));
        *self.meas_cache.borrow_mut() = None;
        self.push_fact(
            OpActor::Human,
            format!("配置请求宽度 width={}（不重解释旧样本）", width.short_label()),
            OpTone::Command,
        );
        if self.can_capture() {
            let _ = self.trigger_capture();
        } else {
            self.last_status = Some(format!("待重抓: {}", width.short_label()));
        }
    }

    pub fn toggle_mode(&mut self) {
        self.mode = self.mode.toggle();
        self.push_fact(
            OpActor::Human,
            format!("LA_MODE mode={}", self.mode.meta_label()),
            OpTone::Command,
        );
        if !self.can_capture() {
            self.last_status = Some(format!("待重抓: 模式 {}", self.mode.chip_label()));
        }
    }

    pub fn cycle_clock(&mut self) {
        self.clock = self.clock.next();
        self.push_fact(
            OpActor::Human,
            format!("LA_CLK clk={}", self.clock.meta_label()),
            OpTone::Command,
        );
        if self.can_capture() {
            let _ = self.trigger_capture();
        } else {
            self.last_status = Some(format!("待重抓: 时钟 {}", self.clock.chip_label()));
        }
    }

    pub fn cycle_measure_channel(&mut self) {
        let count = self.capture.width.channel_count().max(1);
        self.measure_channel = (self.measure_channel + 1) % count;
        *self.meas_cache.borrow_mut() = None;
    }

    pub fn step_measure_channel(&mut self, delta: isize) {
        let count = self.capture.width.channel_count().max(1) as isize;
        let next = (self.measure_channel as isize + delta).rem_euclid(count) as usize;
        self.measure_channel = next;
        *self.meas_cache.borrow_mut() = None;
    }

    pub fn toggle_decode(&mut self) {
        self.show_decode = !self.show_decode;
    }

    pub fn toggle_obs(&mut self) {
        self.obs_open = !self.obs_open;
    }

    pub fn reset_view(&mut self) {
        self.view_start_idx = 0;
        self.view_end_idx = self.capture.samples.len();
    }

    pub fn zoom_around(&mut self, pivot_ratio: f64, factor: f64) {
        let len = self.capture.samples.len();
        if len == 0 || !factor.is_finite() || factor <= 0.0 {
            return;
        }
        let (old_s, old_e) = sanitize_sample_window(self.view_start_idx, self.view_end_idx, len);
        let old_span = (old_e - old_s).max(MIN_SPAN_SAMPLES.min(len)) as f64;
        let ratio = if pivot_ratio.is_finite() {
            pivot_ratio.clamp(0.0, 1.0)
        } else {
            0.5
        };
        let pivot = old_s as f64 + ratio * old_span;
        let min_span = MIN_SPAN_SAMPLES.min(len) as f64;
        let new_span = (old_span * factor).clamp(min_span, len as f64);
        let mut ns = (pivot - ratio * new_span).round();
        let mut ne = ns + new_span.round();
        if ns < 0.0 {
            ne -= ns;
            ns = 0.0;
        }
        if ne > len as f64 {
            ns -= ne - len as f64;
            ne = len as f64;
        }
        let (s, e) = sanitize_sample_window(ns.max(0.0) as usize, ne.max(0.0) as usize, len);
        self.view_start_idx = s;
        self.view_end_idx = e;
    }

    pub fn pan_by_ratio(&mut self, delta_ratio: f64) {
        let len = self.capture.samples.len();
        if len == 0 || !delta_ratio.is_finite() {
            return;
        }
        let (old_s, old_e) = sanitize_sample_window(self.view_start_idx, self.view_end_idx, len);
        let span = old_e - old_s;
        if span >= len {
            self.view_start_idx = 0;
            self.view_end_idx = len;
            return;
        }
        let clamped_ratio = delta_ratio.clamp(-1.0e6, 1.0e6);
        let shift_f = (span as f64 * clamped_ratio).round();
        let max_start = len - span;
        let ns = if shift_f <= -(old_s as f64) {
            0
        } else if shift_f >= (max_start - old_s) as f64 {
            max_start
        } else {
            (old_s as isize).saturating_add(shift_f as isize).clamp(0, max_start as isize) as usize
        };
        self.view_start_idx = ns;
        self.view_end_idx = ns + span;
    }

    pub fn set_cursors_idx(&mut self, a: usize, b: usize) {
        let len = self.capture.samples.len();
        self.cursor_a_idx = a.min(len);
        self.cursor_b_idx = b.min(len);
        *self.meas_cache.borrow_mut() = None;
    }

    /// Map a viewport-local X coordinate to a sample index using the actual rendered width.
    pub fn sample_idx_at_x(&self, local_x: f32, viewport_w: f32) -> usize {
        let len = self.capture.samples.len();
        if len == 0 {
            return 0;
        }
        let label_w = if viewport_w < 520.0 {
            LABEL_COL_W_COMPACT
        } else {
            LABEL_COL_W_WIDE
        };
        let plot_w = (viewport_w - label_w - 10.0).max(1.0);
        let ratio = ((local_x - label_w) / plot_w).clamp(0.0, 1.0) as f64;
        let (vs, ve) = sanitize_sample_window(self.view_start_idx, self.view_end_idx, len);
        let span = (ve - vs) as f64;
        (vs as f64 + ratio * span).round().clamp(0.0, len as f64) as usize
    }

    fn x_of_sample_idx(&self, idx: usize, geom: WaveformGeometry) -> f32 {
        let len = self.capture.samples.len();
        if len == 0 {
            return geom.plot_x0;
        }
        let (vs, ve) = sanitize_sample_window(self.view_start_idx, self.view_end_idx, len);
        let span = (ve - vs).max(1) as f64;
        let ratio = ((idx as f64 - vs as f64) / span).clamp(-0.5, 1.5);
        geom.plot_x0 + ratio as f32 * geom.plot_w
    }

    pub fn handle_drag(&mut self, d: &rune::Drag) {
        self.handle_drag_params(
            d.phase,
            d.x,
            d.start_x,
            d.dx,
            d.w,
            d.h,
            d.cancelled || d.escaped,
        );
    }

    pub fn handle_drag_params(
        &mut self,
        phase: rune::Phase,
        x: f32,
        start_x: f32,
        dx: f32,
        w: f32,
        h: f32,
        cancelled: bool,
    ) {
        let len = self.capture.samples.len();
        if len == 0 {
            self.drag_mode = DragMode::None;
            return;
        }
        let vw = if w.is_finite() && w > 20.0 {
            w
        } else {
            self.last_geom.get().total_w
        };
        let geom = compute_waveform_geometry(vw, h.max(80.0), self.capture.width);
        match phase {
            rune::Phase::Down => {
                let x_a = self.x_of_sample_idx(self.cursor_a_idx, geom);
                let x_b = self.x_of_sample_idx(self.cursor_b_idx, geom);
                if (start_x - x_a).abs() <= CURSOR_GRAB_PX {
                    self.drag_mode = DragMode::Cursor0;
                } else if (start_x - x_b).abs() <= CURSOR_GRAB_PX {
                    self.drag_mode = DragMode::Cursor1;
                } else if start_x < geom.plot_x0 {
                    self.drag_mode = DragMode::Pan {
                        start_view_start: self.view_start_idx,
                        start_view_end: self.view_end_idx,
                    };
                } else {
                    let anchor = self.sample_idx_at_x(start_x, vw);
                    self.cursor_a_idx = anchor;
                    self.cursor_b_idx = anchor;
                    *self.meas_cache.borrow_mut() = None;
                    self.drag_mode = DragMode::BoxSelect { anchor_idx: anchor };
                }
            }
            rune::Phase::Move => {
                if cancelled {
                    self.drag_mode = DragMode::None;
                    return;
                }
                match self.drag_mode {
                    DragMode::Cursor0 => {
                        let idx = self.sample_idx_at_x(x, vw);
                        self.cursor_a_idx = idx;
                        *self.meas_cache.borrow_mut() = None;
                    }
                    DragMode::Cursor1 => {
                        let idx = self.sample_idx_at_x(x, vw);
                        self.cursor_b_idx = idx;
                        *self.meas_cache.borrow_mut() = None;
                    }
                    DragMode::BoxSelect { anchor_idx } => {
                        let cur = self.sample_idx_at_x(x, vw);
                        self.cursor_a_idx = anchor_idx;
                        self.cursor_b_idx = cur;
                        *self.meas_cache.borrow_mut() = None;
                    }
                    DragMode::Pan {
                        start_view_start,
                        start_view_end,
                    } => {
                        let span = start_view_end.saturating_sub(start_view_start);
                        if span < len && geom.plot_w > 1.0 {
                            let shift =
                                ((-dx / geom.plot_w) as f64 * span as f64).round() as isize;
                            let max_start = (len - span) as isize;
                            let ns = (start_view_start as isize + shift).clamp(0, max_start) as usize;
                            self.view_start_idx = ns;
                            self.view_end_idx = ns + span;
                        }
                    }
                    DragMode::None => {}
                }
            }
            rune::Phase::Up => {
                self.drag_mode = DragMode::None;
            }
        }
    }

    pub fn handle_hover(&mut self, local_x: f32, viewport_w: f32) {
        if self.capture.samples.is_empty() {
            self.hover_idx = None;
            return;
        }
        let idx = self.sample_idx_at_x(local_x, viewport_w);
        self.hover_idx = Some(idx.min(self.capture.samples.len().saturating_sub(1)));
    }

    pub fn handle_wheel(&mut self, ev: &rune::WheelEvent) -> bool {
        self.handle_wheel_params(ev.x, ev.dx, ev.dy)
    }

    pub fn handle_wheel_params(&mut self, x: f32, dx: f32, dy: f32) -> bool {
        let len = self.capture.samples.len();
        if len == 0 {
            return false;
        }
        let geom = self.last_geom.get();
        let pivot = ((x - geom.plot_x0) / geom.plot_w.max(1.0)).clamp(0.0, 1.0) as f64;
        if dy.abs() > 0.01 {
            let factor = if dy < 0.0 { 0.72 } else { 1.38 };
            self.zoom_around(pivot, factor);
            return true;
        }
        if dx.abs() > 0.01 {
            let delta = (dx / geom.plot_w.max(1.0)) as f64;
            self.pan_by_ratio(delta);
            return true;
        }
        false
    }

    pub fn handle_key(&mut self, ev: &rune::KeyEvent) -> bool {
        match ev.key {
            rune::Key::Escape => {
                if self.drag_mode != DragMode::None {
                    self.drag_mode = DragMode::None;
                    return true;
                }
                if self.obs_open {
                    self.obs_open = false;
                    return true;
                }
                false
            }
            rune::Key::Left => {
                self.pan_by_ratio(-0.12);
                true
            }
            rune::Key::Right => {
                self.pan_by_ratio(0.12);
                true
            }
            rune::Key::Up => {
                self.step_measure_channel(-1);
                true
            }
            rune::Key::Down => {
                self.step_measure_channel(1);
                true
            }
            rune::Key::Home => {
                self.reset_view();
                true
            }
            rune::Key::Text(ref ch) if ch == "+" || ch == "=" => {
                self.zoom_around(0.5, 0.72);
                true
            }
            rune::Key::Text(ref ch) if ch == "-" => {
                self.zoom_around(0.5, 1.38);
                true
            }
            rune::Key::Text(ref ch) if ch == "0" => {
                self.reset_view();
                true
            }
            _ => false,
        }
    }

    pub fn can_capture(&self) -> bool {
        !self.capturing && self.capture.connection != ConnectionState::Disconnected
    }

    pub fn reconnect(&mut self) -> Result<(), String> {
        let res = self.source.reconnect();
        match res {
            Ok(()) => {
                self.capture.connection = ConnectionState::Ready;
                self.push_fact(OpActor::Device, "数据源已重连".to_string(), OpTone::Ok);
                self.last_status = Some("已重连".to_string());
                Ok(())
            }
            Err(err) => {
                self.push_fact(OpActor::Device, err.clone(), OpTone::Warn);
                self.last_status = Some(err.clone());
                Err(err)
            }
        }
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
            width: self.requested_width,
            mode: self.mode,
            clock: self.clock,
            capture_seq: next_seq,
        };
        let max_samples = self.source.max_samples().min(MAX_CAPTURE_SAMPLES);
        let result = self.source.capture(&req);
        self.capturing = false;
        match result {
            Ok(mut cap) => {
                sanitize_capture(&mut cap, max_samples);
                self.capture_count = next_seq;
                self.capture = cap;
                let len = self.capture.samples.len();
                let (vs, ve) = sanitize_sample_window(self.view_start_idx, self.view_end_idx, len);
                self.view_start_idx = vs;
                self.view_end_idx = ve;
                self.cursor_a_idx = self.cursor_a_idx.min(len);
                self.cursor_b_idx = self.cursor_b_idx.min(len);
                self.measure_channel = self
                    .measure_channel
                    .min(self.capture.width.channel_count().saturating_sub(1));
                *self.meas_cache.borrow_mut() = None;
                // Clear stale facts from previous capture generation to keep stream factual.
                self.op_logs.clear();
                self.push_fact(
                    OpActor::Human,
                    format!(
                        "触发单次抓取 #{next_seq} · {} · {} · {}",
                        self.requested_width.short_label(),
                        self.mode.chip_label(),
                        self.clock.chip_label()
                    ),
                    OpTone::Command,
                );
                self.record_capture_fact();
                self.last_status = Some(format!("抓取 #{next_seq} 完成"));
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
        let key = (
            self.capture.capture_id,
            self.cursor_a_idx,
            self.cursor_b_idx,
            self.measure_channel,
        );
        if let Some((cached_key, ref summary)) = *self.meas_cache.borrow() {
            if cached_key == key {
                return summary.clone();
            }
        }
        self.meas_recompute_count
            .set(self.meas_recompute_count.get().saturating_add(1));
        let summary = measure_sample_window(
            &self.capture,
            self.measure_channel,
            self.cursor_a_idx,
            self.cursor_b_idx,
        );
        *self.meas_cache.borrow_mut() = Some((key, summary.clone()));
        summary
    }

    pub fn measurement_cached(&mut self) -> MeasurementSummary {
        self.measurement()
    }

    pub fn pin_measurement(&mut self) {
        let m = self.measurement_cached();
        let reasons = combined_measurement_reasons(&m);
        let reasons_text = single_line_reason_list(&reasons);
        let reasons_suffix = if reasons_text.is_empty() {
            String::new()
        } else {
            format!(" · reasons={reasons_text}")
        };
        let fact = match &m.continuity {
            MeasurementContinuity::UnknownGaps { reason } => format!(
                "书签 D{} [{}, {}) 缺口位置未知·不可测量（{}）{reasons_suffix}",
                m.channel,
                m.i0,
                m.i1,
                display_reason(reason)
            ),
            MeasurementContinuity::Segmented { segment_count, .. } => {
                if m.segments.is_empty() {
                    format!(
                        "书签 D{} [{}, {}) 跨缺口·无连续段·不可测量{reasons_suffix}",
                        m.channel, m.i0, m.i1
                    )
                } else {
                    let seg_edges: Vec<String> = m
                        .segments
                        .iter()
                        .map(|seg| format!("↑{}↓{}", seg.rising_edges, seg.falling_edges))
                        .collect();
                    format!(
                        "书签 D{} [{}, {}) 跨缺口·{}段·Δt未知·不可靠 ↑{} ↓{} 分段[{}]{reasons_suffix}",
                        m.channel,
                        m.i0,
                        m.i1,
                        segment_count,
                        m.rising_edges,
                        m.falling_edges,
                        seg_edges.join(" ")
                    )
                }
            }
            MeasurementContinuity::Continuous => {
                let time_part = match m.dt_us {
                    Some(dt) => format!("Δt={} (1/Δt={})", format_time_us(dt), m.inv_dt_label),
                    None => format!("ΔN={} 样本（速率未知）", m.sample_count),
                };
                let limit_part = if m.reliable {
                    String::new()
                } else {
                    format!(" [{}·不可靠]", m.unreliable_reasons.join(","))
                };
                format!(
                    "书签 D{} [{}, {}) {time_part}{limit_part} ↑{} ↓{}",
                    m.channel, m.i0, m.i1, m.rising_edges, m.falling_edges
                )
            }
        };
        let fact = if matches!(&m.continuity, MeasurementContinuity::Continuous) {
            format!("{fact}{reasons_suffix}")
        } else {
            fact
        };
        self.push_fact(OpActor::Human, fact, OpTone::Normal);
        self.last_status = Some("已记入本地操作流".to_string());
    }

    pub fn export_current_csv(&mut self) -> String {
        let meas = self.measurement_cached();
        let lossy = csv_export_is_lossy_summary(
            &self.capture,
            self.view_start_idx,
            self.view_end_idx,
        );
        let csv = export_csv(&self.capture, self.view_start_idx, self.view_end_idx, &meas);
        let row_count = csv.lines().filter(|l| !l.starts_with('#')).count().saturating_sub(1);
        self.last_csv = Some(csv.clone());
        self.last_status = Some(if lossy {
            format!(
                "{LOSSY_STATUS_ZH} ({LOSSY_STATUS_EN})：不能保证保留每个通道的全部短脉冲；CSV 就绪，{row_count} 行，内存"
            )
        } else {
            format!("CSV 就绪 ({row_count} 行，内存)")
        });
        csv
    }

    pub fn summary_text(&self) -> String {
        let m = self.measurement();
        let time_part = match &m.continuity {
            MeasurementContinuity::UnknownGaps { reason } => {
                format!(
                    "dt=unavailable(unknown_gap_positions; {})",
                    display_reason(reason)
                )
            }
            MeasurementContinuity::Segmented {
                gap_count,
                segment_count,
            } => format!(
                "dt=unavailable(known_gap; gaps={gap_count},segments={segment_count})"
            ),
            MeasurementContinuity::Continuous => match m.dt_us {
                Some(dt) => format!("dt={} (1/dt={})", format_time_us(dt), m.inv_dt_label),
                None => "dt=unavailable(sample_index_only)".to_string(),
            },
        };
        let duty_part = m.duty_pct.map_or_else(|| "—".to_string(), |d| format!("{d:.1}%"));
        let reliability_part = if m.reliable { "reliable" } else { "unreliable" };
        let all_reasons = combined_measurement_reasons(&m);
        let reasons_text = single_line_reason_list(&all_reasons);
        let reasons_part = if reasons_text.is_empty() {
            String::new()
        } else {
            format!(" reasons={reasons_text}")
        };
        format!(
            "LA {} D{} [{}, {}) {time_part} ↑{} ↓{} duty={duty_part} reliability={reliability_part}{reasons_part} ovr={} dma_err={} seq_gaps={} dropped={}B status={}",
            self.capture.width.short_label(),
            m.channel,
            m.i0,
            m.i1,
            m.rising_edges,
            m.falling_edges,
            self.capture.counters.ovr,
            self.capture.counters.dma_err,
            self.capture.counters.seq_gaps,
            self.capture.counters.dropped_bytes,
            self.capture.integrity_status().short_label(),
        )
    }

    pub fn copy_summary(&mut self) -> String {
        let summary = self.summary_text();
        self.last_status = Some("摘要已生成（内存）".to_string());
        summary
    }
}

/// Safe viewport geometry computed from actual pane width and height.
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
    let w = if total_w.is_finite() { total_w.max(120.0) } else { 640.0 };
    let h = if total_h.is_finite() { total_h.max(60.0) } else { 320.0 };
    let label_w = if w < 520.0 { LABEL_COL_W_COMPACT } else { LABEL_COL_W_WIDE };
    let label_w = label_w.min((w * 0.32).max(40.0));
    let plot_x0 = label_w;
    let plot_x1 = (w - 8.0).max(plot_x0 + 24.0);
    let plot_w = (plot_x1 - plot_x0).max(24.0);
    let plot_y0 = RULER_H.min(h * 0.3);
    let plot_y1 = (h - WAVE_BOTTOM_PAD_H).max(plot_y0 + 24.0);
    let plot_h = (plot_y1 - plot_y0).max(24.0);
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

fn nice_index_step(span: usize) -> usize {
    if span <= 8 {
        return 1;
    }
    let raw = (span as f64) / 7.0;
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
    (nice * pow10).max(1.0) as usize
}

fn build_ruler_ticks(vs: usize, ve: usize, step: usize) -> Vec<usize> {
    let safe_step = step.max(1);
    let mut ticks = Vec::new();
    let first = ((vs + safe_step - 1) / safe_step) * safe_step;
    let mut idx = first;
    let mut count = 0usize;
    while idx <= ve && count < MAX_RULER_TICKS {
        ticks.push(idx);
        match idx.checked_add(safe_step) {
            Some(next) if next > idx => idx = next,
            _ => break,
        }
        count += 1;
    }
    ticks
}

/// Returns `(shape, ruler_labels, decode_overlays, trace_truncated, channel_path_sigs)`.
fn build_waveform_shape(
    la: &LogicAnalyzerState,
    geom: WaveformGeometry,
    t: &tokens::Tokens,
) -> (Shape, Vec<(f32, String)>, Vec<(f32, f32, f32, String, Color)>, bool) {
    let mut shape = Shape::new().view_box(geom.total_w, geom.total_h);
    let mut ruler_labels: Vec<(f32, String)> = Vec::new();
    let mut decode_overlays: Vec<(f32, f32, f32, String, Color)> = Vec::new();
    let mut trace_truncated = false;

    let samples = &la.capture.samples;
    let len = samples.len();
    let (vs, ve) = sanitize_sample_window(la.view_start_idx, la.view_end_idx, len);
    let span = ve.saturating_sub(vs);

    let x_of = |idx: usize| -> f32 {
        if span == 0 {
            return geom.plot_x0;
        }
        let ratio = ((idx as f64 - vs as f64) / span as f64).clamp(-0.5, 1.5);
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

    // Ruler ticks (always driven by integer sample indices; seconds shown only when rate is exact!)
    if span > 0 {
        let step = nice_index_step(span);
        let span_us = la.capture.rate.dt_us().map(|dt| span as f64 * dt).unwrap_or(1.0);
        for idx in build_ruler_ticks(vs, ve, step) {
            let x = x_of(idx);
            if x >= geom.plot_x0 && x <= geom.plot_x1 {
                shape = shape.line(
                    [x, geom.plot_y0],
                    [x, geom.plot_y1],
                    0.75,
                    LineCap::Butt,
                    t.border1,
                );
                let label = match la.capture.exact_sample_time_us(idx) {
                    Some(t_us) => format_time_us_for_span(t_us, span_us),
                    None => format!("idx {idx}"),
                };
                ruler_labels.push((x, label));
            }
        }
    }

    // Cursor selection band + dashed cursor lines
    if len > 0 && span > 0 {
        let c0 = la.cursor_a_idx.min(la.cursor_b_idx).min(len);
        let c1 = la.cursor_a_idx.max(la.cursor_b_idx).min(len);
        let sx0 = x_of(c0).clamp(geom.plot_x0, geom.plot_x1);
        let sx1 = x_of(c1).clamp(geom.plot_x0, geom.plot_x1);
        if sx1 > sx0 {
            shape = shape.rect([sx0, geom.plot_y0, sx1 - sx0, geom.plot_h], t.accent_soft);
        }
        let dash = StrokeStyle::new()
            .with_cap(LineCap::Butt)
            .with_join(LineJoin::Miter)
            .with_dash_array([3.0, 3.0]);
        let p0 = Path::new()
            .move_to([sx0, geom.plot_y0])
            .line_to([sx0, geom.plot_y1]);
        shape = shape.stroke_path_styled(&p0, 1.0, &dash, t.accent.alpha(0.8));
        if (sx1 - sx0).abs() > 0.5 {
            let p1 = Path::new()
                .move_to([sx1, geom.plot_y0])
                .line_to([sx1, geom.plot_y1]);
            shape = shape.stroke_path_styled(&p1, 1.0, &dash, t.accent.alpha(0.8));
        }
    }

    let px_span = (geom.plot_w.floor() as usize).max(1);
    let samples_per_px = if span > 0 {
        span as f64 / px_span as f64
    } else {
        0.0
    };
    let mask = la.capture.width.mask();

    // Single-pass bitwise OR/AND envelope computation across ALL channels simultaneously (16x faster!)
    let envelopes: Option<Vec<(u16, u16)>> = if span > 0 && samples_per_px > 2.5 {
        let mut envs = Vec::with_capacity(px_span);
        for px in 0..px_span {
            let a = vs + (px as f64 * samples_per_px).floor() as usize;
            let b = (vs + ((px + 1) as f64 * samples_per_px).floor() as usize)
                .max(a + 1)
                .min(ve);
            let mut acc_or: u16 = 0;
            let mut acc_and: u16 = mask;
            for &raw in &samples[a..b] {
                let w = raw & mask;
                acc_or |= w;
                acc_and &= w;
                if acc_or == mask && acc_and == 0 {
                    break;
                }
            }
            envs.push((acc_and, acc_or));
        }
        Some(envs)
    } else {
        None
    };

    for ch in 0..geom.ch_count {
        let y_top = geom.plot_y0 + ch as f32 * geom.row_h;
        let y_bot = y_top + geom.row_h;
        let y_hi = y_top + geom.row_h * 0.22;
        let y_lo = y_bot - geom.row_h * 0.22;
        let col = channel_color(ch, t.dark);

        shape = shape.line([0.0, y_bot], [geom.total_w, y_bot], 0.75, LineCap::Butt, t.border1);
        shape = shape.rect(
            [4.0, y_top + geom.row_h * 0.26, 3.0, (geom.row_h * 0.48).max(2.0)],
            col,
        );

        if span == 0 {
            continue;
        }

        if let Some(ref envs) = envelopes {
            let bit_mask: u16 = 1u16 << ch;
            let mut run_start_px: Option<(usize, bool)> = None;
            let flush_run = |s: Shape, start: usize, end: usize, hi: bool| -> Shape {
                let yy = if hi { y_hi } else { y_lo };
                s.rect(
                    [geom.plot_x0 + start as f32, yy - 0.65, (end - start + 1) as f32, 1.3],
                    col,
                )
            };
            for (px, &(acc_and, acc_or)) in envs.iter().enumerate() {
                let has1 = (acc_or & bit_mask) != 0;
                let has0 = (acc_and & bit_mask) == 0;
                if has0 && has1 {
                    if let Some((rs, rhi)) = run_start_px.take() {
                        shape = flush_run(shape, rs, px.saturating_sub(1), rhi);
                    }
                    shape = shape.rect(
                        [geom.plot_x0 + px as f32, y_hi, 1.0, (y_lo - y_hi).max(1.0)],
                        col.alpha(0.32),
                    );
                } else {
                    match run_start_px {
                        Some((_, rhi)) if rhi == has1 => {}
                        Some((rs, rhi)) => {
                            shape = flush_run(shape, rs, px.saturating_sub(1), rhi);
                            run_start_px = Some((px, has1));
                        }
                        None => run_start_px = Some((px, has1)),
                    }
                }
            }
            if let Some((rs, rhi)) = run_start_px {
                shape = flush_run(shape, rs, px_span.saturating_sub(1), rhi);
            }
        } else {
            let mut prev_bit = ((samples[vs] >> ch) & 1) != 0;
            let x0 = x_of(vs).clamp(geom.plot_x0, geom.plot_x1);
            let mut path = Path::new().move_to([x0, if prev_bit { y_hi } else { y_lo }]);
            let mut pts = 1usize;
            for idx in (vs + 1)..ve {
                let bit = ((samples[idx] >> ch) & 1) != 0;
                if bit != prev_bit {
                    if pts + 2 >= MAX_TRACE_POINTS {
                        trace_truncated = true;
                        break;
                    }
                    let x = x_of(idx).clamp(geom.plot_x0, geom.plot_x1);
                    path = path
                        .line_to([x, if prev_bit { y_hi } else { y_lo }])
                        .line_to([x, if bit { y_hi } else { y_lo }]);
                    prev_bit = bit;
                    pts += 2;
                }
            }
            let x_end = x_of(ve.saturating_sub(1)).clamp(geom.plot_x0, geom.plot_x1);
            path = path.line_to([x_end, if prev_bit { y_hi } else { y_lo }]);
            let stroke_w = if geom.ch_count > 8 { 1.15 } else { 1.4 };
            let style = StrokeStyle::new()
                .with_cap(LineCap::Butt)
                .with_join(LineJoin::Miter);
            shape = shape.stroke_path_styled(&path, stroke_w, &style, col);
        }

        // Optional lightweight protocol decode bubble hook (sample-index based)
        if la.show_decode && geom.row_h >= 22.0 {
            for bubble in la.capture.decode_bubbles.iter().filter(|b| b.channel == ch) {
                if decode_overlays.len() >= MAX_RENDERED_BUBBLES {
                    break;
                }
                if bubble.end_idx <= bubble.start_idx || bubble.start_idx >= len {
                    continue;
                }
                let bx0 = x_of(bubble.start_idx);
                let bx1 = x_of(bubble.end_idx.min(len));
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
                let clipped_label: String = bubble.label.chars().take(MAX_BUBBLE_LABEL_CHARS).collect();
                decode_overlays.push((left, by, bw, clipped_label, col));
            }
        }
    }

    // Hover crosshair
    if let Some(hi) = la.hover_idx {
        if hi >= vs && hi < ve && span > 0 {
            let hx = x_of(hi).clamp(geom.plot_x0, geom.plot_x1);
            shape = shape.line(
                [hx, geom.plot_y0],
                [hx, geom.plot_y1],
                0.85,
                LineCap::Butt,
                t.text3.alpha(0.6),
            );
        }
    }

    (shape, ruler_labels, decode_overlays, trace_truncated)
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
    chip_button_px(key, label, t, active_accent, active_success, disabled, 6.0, on_press)
}

fn chip_button_px(
    key: &'static str,
    label: impl Into<String>,
    t: &tokens::Tokens,
    active_accent: bool,
    active_success: bool,
    disabled: bool,
    pad_x: f32,
    on_press: impl Fn(&mut State, &mut rune::Tx) + 'static,
) -> El {
    let label_str = label.into();
    let (bg, border, fg, opacity) = if active_accent {
        (t.accent_soft, t.accent, t.accent_ink, 1.0)
    } else if active_success {
        (t.success_soft, t.success.alpha(0.45), t.success_ink, 1.0)
    } else {
        (Color::TRANSPARENT, t.border2, t.text2, 0.85)
    };
    row()
        .key(key)
        .h(22.0)
        .px(pad_x)
        .radius(7.0)
        .fill(bg)
        .border(0.5, border)
        .center()
        .opacity(if disabled { 0.45 } else { opacity })
        .focusable(!disabled)
        .disabled(disabled)
        .role("button")
        .label(label_str.clone())
        .on_press(on_press)
        .child(text(label_str).font(tokens::UI_10_5).color(fg).max_lines(1).truncate())
}

/// Visible labels of the four bottom-bar measurement actions, shared by the rendered chips
/// and the measured width used for bottom-bar fit decisions so the two can never drift.
fn bottom_action_labels(channel: usize, narrow: bool) -> [String; 4] {
    [
        format!("D{channel}"),
        if narrow { "书签" } else { "记入操作流" }.to_string(),
        if narrow { "CSV" } else { "生成 CSV" }.to_string(),
        if narrow { "摘要" } else { "生成摘要" }.to_string(),
    ]
}

/// Width of `text` on one unwrapped line in `style`, as the runtime lays it out (measured
/// against the active window text system while the view runs).
fn measured_text_width(text: &str, style: rune::TextStyle) -> f32 {
    rune::text::measure(text, &[], style, None).0
}

/// Exact laid-out width of the four wide action chips in the bottom bar: measured label
/// widths plus each chip's horizontal padding (6px, 7px for the accent summary chip) and
/// the 5px gaps between the four chips.
fn bottom_wide_actions_width(channel: usize) -> f32 {
    let labels = bottom_action_labels(channel, false);
    let chip = |label: &str, pad_x: f32| measured_text_width(label, tokens::UI_10_5) + pad_x * 2.0;
    chip(&labels[0], 6.0)
        + chip(&labels[1], 6.0)
        + chip(&labels[2], 6.0)
        + chip(&labels[3], 7.0)
        + 5.0 * 3.0
}

/// Minimum pane width at which a wide non-lossy bottom bar can keep its single line: 10px
/// bar padding on each side, the 180px range minimum, the 8px gap and measured edge stats
/// on the left group, the 8px group gap, the measured status width, the 5px gap and the
/// measured four wide actions on the right group. Stacking when `avail_w` is below this
/// keeps every item inside the bar and pairwise non-overlapping regardless of status length.
fn bottom_status_single_line_need(status: &str, edge_text: &str, channel: usize) -> f32 {
    let status_w = measured_text_width(status, tokens::UI_10_5);
    let edge_w = measured_text_width(edge_text, tokens::MONO_11);
    let actions_w = bottom_wide_actions_width(channel);
    20.0 + BOTTOM_BAR_RANGE_MIN_W
        + 8.0
        + edge_w
        + 8.0
        + status_w
        + 5.0
        + actions_w
        + BOTTOM_BAR_STATUS_FIT_MARGIN
}

/// The four bottom-bar measurement actions in one row. `pad_x: Some(px)` shrinks the
/// chip horizontal padding for the ultra-narrow stacked bar; `None` keeps the
/// standard 6px chip padding used everywhere else.
fn bottom_actions(
    t: &tokens::Tokens,
    channel: usize,
    narrow: bool,
    pad_x: Option<f32>,
    gap: f32,
) -> El {
    let [cycle_label, pin_label, csv_label, summary_label] = bottom_action_labels(channel, narrow);
    let chip = |key: &'static str,
                label: String,
                on_press: Box<dyn Fn(&mut State, &mut rune::Tx)>|
     -> El {
        match pad_x {
            Some(px) => chip_button_px(key, label, t, false, false, false, px, on_press),
            None => chip_button(key, label, t, false, false, false, on_press),
        }
    };
    let cycle_btn = chip(
        "la-ch-cycle",
        cycle_label,
        Box::new(|s, _| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                la.cycle_measure_channel();
            }
        }),
    );
    let pin_btn = chip(
        "la-pin-meas",
        pin_label,
        Box::new(|s, _| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                la.pin_measurement();
            }
        }),
    );
    let csv_btn = chip(
        "la-export-csv",
        csv_label,
        Box::new(|s, _| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                let _ = la.export_current_csv();
            }
        }),
    );
    let summary_btn = row()
        .key("la-copy-summary")
        .h(22.0)
        .px(match pad_x {
            Some(px) => px + 1.0,
            None => 7.0,
        })
        .radius(7.0)
        .fill(t.accent)
        .center()
        .focusable(true)
        .role("button")
        .label("生成摘要")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                let _ = la.copy_summary();
            }
        })
        .child(
            text(summary_label)
                .font(tokens::UI_10_5)
                .color(Color::srgb(0x0B1120))
                .max_lines(1),
        );
    row()
        .gap(gap)
        .items_center()
        .min_w(0.0)
        .shrink()
        .child(cycle_btn)
        .child(pin_btn)
        .child(csv_btn)
        .child(summary_btn)
}

fn session_header(la: &LogicAnalyzerState, t: &tokens::Tokens, header_h: f32) -> El {
    let status = la.capture.integrity_status();
    let (pill_bg, pill_fg, pill_text) = match &status {
        IntegrityStatus::Complete => (
            t.success_soft,
            t.success_ink,
            format!("● 完整 · {} 样本", crate::log_model::with_commas(la.capture.samples.len())),
        ),
        IntegrityStatus::UnknownRate(_) => (
            t.warn_soft,
            t.warn_ink,
            format!(
                "● {} · {} 样本",
                status.short_label(),
                crate::log_model::with_commas(la.capture.samples.len())
            ),
        ),
        IntegrityStatus::Incomplete(_) => (
            t.warn_soft,
            t.warn_ink,
            format!(
                "● 不完整 · {}/{}",
                la.capture.samples.len(),
                la.capture.reported_sample_count
            ),
        ),
        IntegrityStatus::HardwareAnomaly(_) => (
            t.warn_soft,
            t.warn_ink,
            format!(
                "● 硬件异常 dma={} gap={}",
                la.capture.counters.dma_err, la.capture.counters.seq_gaps
            ),
        ),
        IntegrityStatus::Overflow(_) => (
            t.warn_soft,
            t.warn_ink,
            format!("● 溢出 ovr={}", la.capture.counters.ovr),
        ),
        IntegrityStatus::Discontinuous(_) => (
            t.warn_soft,
            t.warn_ink,
            format!(
                "● {} · {} 样本",
                status.short_label(),
                crate::log_model::with_commas(la.capture.samples.len())
            ),
        ),
        IntegrityStatus::Disconnected => (t.danger_soft, t.danger_ink, "● 已断开".to_string()),
    };

    let mock_tag = if la.source_is_mock { "[Mock 预览·非真实设备] " } else { "" };
    let subtitle = format!(
        "{mock_tag}{} · {} · {} · {}",
        la.capture.device_label,
        la.capture.width.short_label(),
        la.capture.mode.chip_label(),
        la.capture.rate.badge_label(),
    );

    row()
        .key("la-session-head")
        .w_full()
        .h(header_h)
        .px(12.0)
        .gap(8.0)
        .items_center()
        .justify_between()
        .clip_corners([0.0; 4])
        .child(
            row()
                .grow(1.0)
                .min_w(0.0)
                .gap(8.0)
                .items_center()
                .child(
                    text("数字逻辑 · PSSI")
                        .font(tokens::UI_13_MED)
                        .color(t.text1)
                        .max_lines(1),
                )
                .child(
                    text(subtitle)
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .grow(1.0)
                        .min_w(0.0)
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
                .child(text(pill_text).font(tokens::UI_10_5).color(pill_fg).max_lines(1).truncate()),
        )
}

fn pane_actions_bar(la: &LogicAnalyzerState, t: &tokens::Tokens, avail_w: f32) -> El {
    let narrow = avail_w < 540.0;
    let status = la.capture.integrity_status();
    let anomaly = !matches!(status, IntegrityStatus::Complete);
    let can_capture = la.can_capture();

    let seg = row()
        .key("la-width-seg")
        .padding(1.5)
        .radius(7.0)
        .fill(t.bg0)
        .border(0.5, t.border2)
        .gap(1.0)
        .items_center()
        .child(
            row()
                .key("la-width-8")
                .h(19.0)
                .px(6.0)
                .radius(5.0)
                .fill(if la.requested_width == LogicWidth::Bits8 { t.bg3 } else { Color::TRANSPARENT })
                .center()
                .focusable(true)
                .role("button")
                .label(if la.requested_width == LogicWidth::Bits8 {
                    "8-bit 数字（已选中）"
                } else {
                    "8-bit 数字"
                })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        la.set_width(LogicWidth::Bits8);
                    }
                })
                .child(
                    text(if narrow { "8b" } else { "8-bit" })
                        .font(tokens::UI_10_5)
                        .color(if la.requested_width == LogicWidth::Bits8 { t.accent_ink } else { t.text3 })
                        .max_lines(1),
                ),
        )
        .child(
            row()
                .key("la-width-16")
                .h(19.0)
                .px(6.0)
                .radius(5.0)
                .fill(if la.requested_width == LogicWidth::Bits16 { t.bg3 } else { Color::TRANSPARENT })
                .center()
                .focusable(true)
                .role("button")
                .label(if la.requested_width == LogicWidth::Bits16 {
                    "16-bit 数字（已选中）"
                } else {
                    "16-bit 数字"
                })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    if let Some(la) = s.logic_analyzer.as_mut() {
                        la.set_width(LogicWidth::Bits16);
                    }
                })
                .child(
                    text(if narrow { "16b" } else { "16-bit" })
                        .font(tokens::UI_10_5)
                        .color(if la.requested_width == LogicWidth::Bits16 { t.accent_ink } else { t.text3 })
                        .max_lines(1),
                ),
        );

    let obs_label = if narrow {
        format!("观测·{}", la.capture.counters.ovr)
    } else {
        format!("观测 · ovr={}", la.capture.counters.ovr)
    };
    let capture_btn = row()
        .key("la-capture-btn")
        .h(22.0)
        .px(7.0)
        .radius(7.0)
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
            text(if narrow { "抓取" } else { "● 单次抓取" })
                .font(tokens::UI_10_5)
                .color(if can_capture { Color::srgb(0x0B1120) } else { t.text3 })
                .max_lines(1),
        );

    let mut left = row().gap(4.0).items_center().min_w(0.0).child(seg);
    if !narrow {
        left = left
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
            ));
    } else {
        left = left.child(chip_button(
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
        ));
    }

    let mut right = row()
        .gap(4.0)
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
        ));
    if !narrow {
        right = right
            .child(chip_button("la-zoom-in", "＋", t, false, false, false, |s, _| {
                if let Some(la) = s.logic_analyzer.as_mut() {
                    la.zoom_around(0.5, 0.72);
                }
            }))
            .child(chip_button("la-zoom-out", "－", t, false, false, false, |s, _| {
                if let Some(la) = s.logic_analyzer.as_mut() {
                    la.zoom_around(0.5, 1.38);
                }
            }))
            .child(chip_button("la-reset-view", "复位", t, false, false, false, |s, _| {
                if let Some(la) = s.logic_analyzer.as_mut() {
                    la.reset_view();
                }
            }));
    }
    right = right.child(capture_btn);

    row()
        .key("la-pane-actions")
        .w_full()
        .h(PANE_ACTIONS_H)
        .px(10.0)
        .fill(t.bg2)
        .border_sides([0.5, 0.0, 0.5, 0.0], t.border1)
        .gap(6.0)
        .items_center()
        .justify_between()
        .clip_corners([0.0; 4])
        .child(left)
        .child(right)
}

fn observation_drawer(la: &LogicAnalyzerState, t: &tokens::Tokens, obs_h: f32) -> El {
    let c = &la.capture.counters;
    let status = la.capture.integrity_status();
    let (status_color, dot_color) = match status {
        IntegrityStatus::Complete => (t.success_ink, t.success),
        IntegrityStatus::Disconnected => (t.danger_ink, t.danger),
        _ => (t.warn_ink, t.warn),
    };
    let display_reasons: Vec<String> = status
        .reasons()
        .iter()
        .map(|reason| display_reason(reason))
        .filter(|reason| !reason.is_empty())
        .collect();
    let reasons = if display_reasons.is_empty() {
        la.capture.rate.note.clone()
    } else {
        display_reasons.join("；")
    };
    let compact_obs = obs_h <= 38.0;
    let line_h = if compact_obs { 15.0 } else { 16.0 };
    col()
        .key("la-obs-drawer")
        .w_full()
        .h(obs_h)
        .px(12.0)
        .py(if compact_obs { 2.0 } else { 3.0 })
        .gap(1.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
        .clip_corners([0.0; 4])
        .child(
            row()
                .w_full()
                .h(line_h)
                .items_center()
                .justify_between()
                .gap(8.0)
                .child(
                    row()
                        .gap(5.0)
                        .min_w(0.0)
                        .grow(1.0)
                        .items_center()
                        .child(el().size(6.0, 6.0).radius(3.0).fill(dot_color))
                        .child(
                            text(format!(
                                "ovr={} · dma_err={} · seq_gaps={} · dropped={} B · {}/{} 样本",
                                c.ovr,
                                c.dma_err,
                                c.seq_gaps,
                                c.dropped_bytes,
                                la.capture.samples.len(),
                                la.capture.reported_sample_count,
                            ))
                            .font(tokens::MONO_11)
                            .color(t.text2)
                            .max_lines(1)
                            .truncate(),
                        ),
                )
                .child(
                    text(status.short_label())
                        .font(tokens::UI_10_5)
                        .color(status_color)
                        .max_lines(1),
                ),
        )
        .child(
            row()
                .w_full()
                .h(line_h)
                .items_center()
                .justify_between()
                .gap(8.0)
                .child(
                    text(reasons)
                        .font(tokens::UI_10_5)
                        .color(t.text3)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                )
                .child(
                    text(la.source_label.clone())
                        .font(tokens::UI_10_5)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        )
}

fn waveform_viewport(
    la: &LogicAnalyzerState,
    t: &tokens::Tokens,
    geom: WaveformGeometry,
) -> El {
    let (shape, ruler_labels, decode_overlays, trace_truncated) = build_waveform_shape(la, geom, t);
    let m = la.measurement();
    let a11y_label = format!(
        "数字逻辑波形 {} 通道，共 {} 样本，测量 D{} [{}, {})，状态 {}",
        geom.ch_count,
        la.capture.samples.len(),
        m.channel,
        m.i0,
        m.i1,
        la.capture.integrity_status().short_label(),
    );

    let vw = geom.total_w;
    let mut layer = el()
        .key("la-wave-viewport")
        .w_full()
        .h(geom.total_h)
        .fill(t.bg0)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .clip_corners([0.0; 4])
        .focusable(true)
        .role("img")
        .label(a11y_label)
        .on_drag(|s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                la.handle_drag(d);
            }
        })
        .on_pointer_move_local(move |s: &mut State, ev: rune::PointerEvent, _tx: &mut rune::Tx| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                la.handle_hover(ev.x, vw);
            }
        })
        .on_hover_change(|s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if !over {
                if let Some(la) = s.logic_analyzer.as_mut() {
                    la.hover_idx = None;
                }
            }
        })
        .on_wheel(|s: &mut State, ev: rune::WheelEvent, _tx: &mut rune::Tx| -> bool {
            s.logic_analyzer.as_mut().is_some_and(|la| la.handle_wheel(&ev))
        })
        .on_double_press(|s: &mut State, _tx: &mut rune::Tx| {
            if let Some(la) = s.logic_analyzer.as_mut() {
                la.reset_view();
            }
        })
        .on_key(|s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
            s.logic_analyzer.as_mut().is_some_and(|la| la.handle_key(ev))
        })
        .child(
            canvas(shape)
                .key("la-wave-canvas")
                .absolute(0.0, 0.0)
                .size(geom.total_w, geom.total_h),
        );

    // Ruler tick labels
    for (idx, (x, label)) in ruler_labels.into_iter().enumerate() {
        let tx = (x - 22.0).clamp(geom.plot_x0, (geom.total_w - 50.0).max(geom.plot_x0));
        layer = layer.child(
            text(label)
                .key(format!("la-tick-{idx}"))
                .absolute(tx, 4.0)
                .font(tokens::UI_10_5)
                .color(t.text3)
                .max_lines(1),
        );
    }

    // Channel labels: step label stride AND drop any trailing label that would overlap
    // the previous label or clip below `plot_y1` (never clamp a label back onto its neighbor!).
    let label_h = 13.0_f32;
    let label_step = ((label_h / geom.row_h.max(1.0)).ceil() as usize).max(1);
    let mut last_bottom: f32 = geom.plot_y0 - 1.0;
    for ch in (0..geom.ch_count).step_by(label_step) {
        let y_top = geom.plot_y0 + ch as f32 * geom.row_h;
        let lbl_y = y_top + (geom.row_h - label_h).max(0.0) * 0.5;
        if lbl_y < last_bottom + 0.5 || lbl_y + label_h > geom.plot_y1 + 0.5 {
            continue;
        }
        last_bottom = lbl_y + label_h;
        let lbl_text = if geom.label_w < 90.0 {
            format!("D{ch}")
        } else {
            la.capture.channel_name(ch).to_string()
        };
        let is_meas_ch = ch == la.measure_channel;
        layer = layer.child(
            text(lbl_text)
                .key(format!("la-ch-label-{ch}"))
                .absolute(10.0, lbl_y)
                .w((geom.label_w - 13.0).max(24.0))
                .h(label_h)
                .font(tokens::UI_10_5)
                .color(if is_meas_ch { t.accent_ink } else { t.text2 })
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
                .px(3.0)
                .fill(t.bg2.alpha(0.92))
                .border(0.8, border_color)
                .radius(3.0)
                .center()
                .clip_corners([3.0; 4])
                .child(
                    text(label)
                        .font(tokens::UI_10_5)
                        .color(t.text1)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }

    // Subtle hint when decode bubbles are hidden by compact row height or trace vertices truncated
    if trace_truncated {
        layer = layer.child(
            text("抽样显示")
                .key("la-trace-truncated")
                .absolute((geom.plot_x1 - 54.0).max(geom.plot_x0), geom.plot_y1 - 14.0)
                .font(tokens::UI_10_5)
                .color(t.warn_ink)
                .max_lines(1),
        );
    } else if la.show_decode && geom.row_h < 22.0 && !la.capture.decode_bubbles.is_empty() {
        layer = layer.child(
            text("行高紧凑·解码气泡已折叠")
                .key("la-decode-folded")
                .absolute((geom.plot_x1 - 132.0).max(geom.plot_x0), geom.plot_y0 + 2.0)
                .font(tokens::UI_10_5)
                .color(t.text3)
                .max_lines(1),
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
                .absolute(geom.plot_x0 + 12.0, (geom.plot_y0 + geom.plot_h * 0.36).max(geom.plot_y0))
                .px(10.0)
                .py(5.0)
                .radius(8.0)
                .fill(t.bg2)
                .border(0.5, t.border2)
                .child(text(msg).font(tokens::UI_11).color(t.text2).max_lines(1).truncate()),
        );
    }

    layer
}

fn op_stream_panel(la: &LogicAnalyzerState, t: &tokens::Tokens, stream_h: f32) -> El {
    let mut list = col()
        .key("la-op-stream")
        .w_full()
        .h(stream_h)
        .px(12.0)
        .py(3.0)
        .gap(1.0)
        .fill(t.bg0)
        .clip_corners([0.0; 4])
        .scroll(ScrollSpec { stick_bottom: true });

    let start = la.op_logs.len().saturating_sub(VISIBLE_OP_ROWS);
    for (idx, item) in la.op_logs.iter().enumerate().skip(start) {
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
                .h(16.0)
                .gap(6.0)
                .items_center()
                .child(
                    text(item.timestamp_label.clone())
                        .font(tokens::UI_10_5)
                        .color(t.text3)
                        .w(42.0)
                        .max_lines(1),
                )
                .child(
                    row()
                        .h(14.0)
                        .min_w(38.0)
                        .px(4.0)
                        .radius(3.0)
                        .fill(role_bg)
                        .center()
                        .child(text(item.actor.label()).font(tokens::UI_10_5).color(role_fg)),
                )
                .child(
                    text(item.fact.clone())
                        .font(tokens::UI_10_5)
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

fn bottom_measurement_bar(la: &LogicAnalyzerState, t: &tokens::Tokens, avail_w: f32) -> El {
    let narrow = avail_w < BOTTOM_BAR_NARROW_W;
    let m = la.measurement();
    let rev = if m.reversed_selection { "⇄" } else { "" };
    let global_tag = match la.capture.integrity_status() {
        IntegrityStatus::Incomplete(_) => "·全局不完整",
        IntegrityStatus::HardwareAnomaly(_) | IntegrityStatus::Overflow(_) => "·全局异常",
        IntegrityStatus::Discontinuous(_) => "·全局含缺口",
        IntegrityStatus::Disconnected => "·已断开",
        IntegrityStatus::Complete | IntegrityStatus::UnknownRate(_) => "",
    };
    let trunc = if m.truncated_start || m.truncated_end { " [截断]" } else { "" };
    let all_reasons = combined_measurement_reasons(&m);
    let reasons_text = single_line_reason_list(&all_reasons);
    let reasons_suffix = if reasons_text.is_empty() {
        String::new()
    } else {
        format!(" · reasons={reasons_text}")
    };
    let range_text = match &m.continuity {
        MeasurementContinuity::UnknownGaps { .. } => format!(
            "{rev}D{} [{},{}) 缺口位置未知·不可测量{reasons_suffix}{global_tag}",
            m.channel, m.i0, m.i1
        ),
        MeasurementContinuity::Segmented { segment_count, .. } => {
            if m.segments.is_empty() {
                format!(
                    "{rev}D{} [{},{}) 跨缺口·无连续段·不可测量{reasons_suffix}{global_tag}",
                    m.channel, m.i0, m.i1
                )
            } else {
                let short_tag = if m
                    .unreliable_reasons
                    .iter()
                    .any(|reason| reason == "short-segment")
                {
                    "·短段"
                } else {
                    ""
                };
                format!(
                    "{rev}D{} [{},{}) 跨缺口·{}段·Δt未知·不可靠{short_tag}{trunc}{reasons_suffix}{global_tag}",
                    m.channel, m.i0, m.i1, segment_count
                )
            }
        }
        MeasurementContinuity::Continuous => {
            let unreliable_suffix = if m.reliable {
                String::new()
            } else {
                let mut labels: Vec<&str> = Vec::new();
                if m.unreliable_reasons
                    .iter()
                    .any(|reason| reason == "short-segment")
                {
                    labels.push("短段");
                }
                if labels.is_empty() {
                    " [不可靠]".to_string()
                } else {
                    format!(" [{}·不可靠]", labels.join("·"))
                }
            };
            match m.dt_us {
                Some(dt) => {
                    let sig = m
                        .signal_freq_label
                        .as_deref()
                        .map_or(String::new(), |f| format!(" · f≈{f}"));
                    format!(
                        "{rev}D{} [{},{}) Δt={} 1/Δt={}{sig}{trunc}{unreliable_suffix}{reasons_suffix}{global_tag}",
                        m.channel,
                        m.i0,
                        m.i1,
                        format_time_us(dt),
                        m.inv_dt_label
                    )
                }
                None => format!(
                    "{rev}D{} [{},{}) ΔN={} 样本 (速率未知){trunc}{unreliable_suffix}{reasons_suffix}{global_tag}",
                    m.channel, m.i0, m.i1, m.sample_count
                ),
            }
        }
    };
    let edge_text = match &m.continuity {
        MeasurementContinuity::UnknownGaps { .. } => "边沿/周期不可测".to_string(),
        MeasurementContinuity::Segmented { .. } => {
            if m.segments.is_empty() {
                "无连续段".to_string()
            } else {
                let parts: Vec<String> = m
                    .segments
                    .iter()
                    .map(|seg| format!("↑{}↓{}", seg.rising_edges, seg.falling_edges))
                    .collect();
                let duty = m
                    .duty_pct
                    .map_or_else(|| "—".to_string(), |duty| format!("{duty:.1}%"));
                format!("分段 {} · {duty}", parts.join(" "))
            }
        }
        MeasurementContinuity::Continuous => match m.duty_pct {
            Some(duty) => format!("↑{} ↓{} · {:.1}%", m.rising_edges, m.falling_edges, duty),
            None => "↑0 ↓0".to_string(),
        },
    };

    let lossy_status = la
        .last_status
        .as_deref()
        .filter(|status| status_reports_lossy_summary(status));
    let lossy = lossy_status.is_some();
    // `last_status` can be an arbitrary source-provided `String` (reconnect/capture
    // errors) containing explicit CR/LF or other single-line-unsafe controls, which
    // Rune lays out as additional physical lines even under `max_lines(1)`. Fold the
    // status to one line once here so the fit measurement, the drawn text and the
    // truncation/marker help all consume the same normalized single-line text.
    let status_text = la.last_status.as_deref().map(sanitize_single_line);
    let lossy_status_text = lossy_status.map(sanitize_single_line);
    let compact_marker = |status: &str, font: rune::TextStyle| {
        text(LOSSY_STATUS_COMPACT)
            .key("la-bottom-status")
            .font(font)
            .color(t.warn_ink)
            .nowrap()
            .help(status.to_string())
    };
    let narrow_stacked = narrow && avail_w < BOTTOM_BAR_NARROW_STACK_W;
    let wide_marker = !narrow && lossy && avail_w < BOTTOM_BAR_WIDE_MARKER_W;
    // Any wide status (lossy disclosure or the plain CSV/error/operation status) must make
    // the bar fit-aware: below the stacking threshold the single line would overflow and
    // push the status over the edge stats. Non-lossy bars stack at the narrower
    // BOTTOM_BAR_STATUS_STACK_W floor and keep the edge stats on the first line; at or above
    // the floor the decision also uses the status's actual measured width (status strings
    // from source reconnect/capture errors are arbitrary), so a longer status stacks instead
    // of overlapping the edge stats or clipping the actions.
    let status_stacked = !narrow
        && !lossy
        && status_text.as_deref().is_some_and(|status| {
            avail_w < BOTTOM_BAR_STATUS_STACK_W
                || avail_w < bottom_status_single_line_need(status, &edge_text, la.measure_channel)
        });
    let wide_stacked =
        !narrow && ((lossy && avail_w < BOTTOM_BAR_WIDE_STACK_W) || status_stacked);
    // Edge stats are secondary: the roomy single-line bars keep them, while the stacked
    // lossy bar (and every narrow bar, which uses compact chrome) gives their width to the
    // range and the lossy disclosure. Non-lossy stacked bars keep them on the range line.
    let show_edge = !narrow && !wide_stacked;

    if narrow_stacked || wide_stacked {
        // Two-line bar: the top line carries the range at full bar content width (plus
        // the lossy disclosure in wide bars), the bottom line carries the compact
        // marker (narrow lossy) and the four actions. Line heights 13 + 22 = 35 fit
        // inside the 36px bar, and the range never competes with the marker/actions
        // for horizontal slack.
        let bar_pad = if wide_stacked { 10.0 } else { 6.0 };
        let mut line1 = row()
            .w_full()
            .gap(8.0)
            .items_center()
            .min_w(0.0)
            .child(
                text(range_text.clone())
                    .key("la-bottom-range")
                    .font(BOTTOM_BAR_RANGE_STACK_FONT)
                    .color(t.accent_ink)
                    .grow(1.0)
                    .min_w(BOTTOM_BAR_RANGE_MIN_W)
                    .max_lines(1)
                    .truncate(),
            );
        if wide_stacked {
            // Non-lossy stacked bars keep the secondary edge stats beside the range; the
            // status after them is shrinkable, so a long message truncates instead of
            // overflowing the bar, while the plain CSV confirmation fits untruncated.
            if !lossy {
                line1 = line1.child(
                    text(edge_text.clone())
                        .key("la-bottom-edge")
                        .font(BOTTOM_BAR_RANGE_STACK_FONT)
                        .color(t.text2)
                        .nowrap(),
                );
            }
            if let Some(status) = status_text.as_deref() {
                line1 = line1.child(
                    text(status)
                        .key("la-bottom-status")
                        .font(BOTTOM_BAR_STACK_FONT)
                        .color(t.success_ink)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate()
                        // A truncated status (long source error) still exposes its full text
                        // as tooltip/accessible help; untruncated status carries no tooltip.
                        .help_when_truncated(status.to_string()),
                );
            }
            if wide_marker {
                if let Some(status) = lossy_status_text.as_deref() {
                    line1 = line1.child(
                        text(LOSSY_STATUS_COMPACT)
                            .key("la-bottom-status-marker")
                            .font(BOTTOM_BAR_STACK_FONT)
                            .color(t.warn_ink)
                            .nowrap()
                            .help(status.to_string()),
                    );
                }
            }
        }
        let slim = narrow_stacked && avail_w < BOTTOM_BAR_SLIM_ACTIONS_W;
        let actions = bottom_actions(
            t,
            m.channel,
            narrow,
            if slim { Some(2.0) } else { None },
            if slim { 3.0 } else { 5.0 },
        );
        let line2 = if narrow_stacked {
            if let Some(status) = lossy_status_text.as_deref() {
                row()
                    .w_full()
                    .gap(6.0)
                    .items_center()
                    .justify_between()
                    .min_w(0.0)
                    .child(compact_marker(status, BOTTOM_BAR_STACK_FONT))
                    .child(actions)
            } else {
                row()
                    .w_full()
                    .items_center()
                    .justify_end()
                    .min_w(0.0)
                    .child(actions)
            }
        } else {
            row()
                .w_full()
                .items_center()
                .justify_end()
                .min_w(0.0)
                .child(actions)
        };
        return col()
            .key("la-bottom-bar")
            .w_full()
            .h(BOTTOM_BAR_H)
            .px(bar_pad)
            .fill(t.bg1)
            .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
            .gap(0.0)
            .justify_center()
            .clip_corners([0.0; 4])
            .child(line1)
            .child(line2);
    }

    let mut right = row().gap(5.0).items_center().min_w(0.0).shrink();
    if narrow {
        // Narrow chrome drops the long status text, but CSV export remains reachable,
        // so a lossy export keeps a compact, non-truncating marker in the bar.
        if let Some(status) = lossy_status_text.as_deref() {
            right = right.child(compact_marker(status, tokens::UI_10_5));
        }
    } else {
        // Wide single-line bars only reach here when the measured status fits beside the
        // range, edge stats and actions; the tooltip gate still exposes the full text if a
        // wider runtime font ever cuts it.
        if let Some(status) = status_text.as_deref() {
            right = right.child(
                text(status)
                    .key("la-bottom-status")
                    .font(tokens::UI_10_5)
                    .color(t.success_ink)
                    .max_lines(1)
                    .truncate()
                    .help_when_truncated(status.to_string()),
            );
        }
    }
    right = right.child(bottom_actions(t, m.channel, narrow, None, 5.0));

    row()
        .key("la-bottom-bar")
        .w_full()
        .h(BOTTOM_BAR_H)
        .px(10.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .gap(8.0)
        .items_center()
        .justify_between()
        .clip_corners([0.0; 4])
        .child({
            let mut left = row()
                .gap(8.0)
                .grow(1.0)
                .min_w(BOTTOM_BAR_RANGE_MIN_W)
                .items_center()
                .child(
                    text(range_text)
                        .key("la-bottom-range")
                        .font(tokens::MONO_11)
                        .color(t.accent_ink)
                        .grow(1.0)
                        .min_w(BOTTOM_BAR_RANGE_MIN_W)
                        .max_lines(1)
                        .truncate(),
                );
            if narrow {
                left = left.child(el().size(0.0, 0.0));
            } else if show_edge {
                left = left.child(
                    text(edge_text)
                        .key("la-bottom-edge")
                        .font(tokens::MONO_11)
                        .color(t.text2)
                        .max_lines(1),
                );
            }
            left
        })
        .child(right)
}

/// Render the 8/16-bit digital logic analyzer primary pane inside Rune's content area.
/// Strictly allocates child heights so `sum(children) <= avail_h` in ALL window/split sizes.
pub(crate) fn logic_pane(
    s: &State,
    t: &tokens::Tokens,
    avail_w: f32,
    avail_h: f32,
) -> El {
    let Some(la) = s.logic_analyzer.as_ref() else {
        return el().key("la-pane-empty");
    };
    let safe_h = if avail_h.is_finite() { avail_h.max(180.0) } else { 560.0 };
    let header_h = if safe_h < 320.0 { 28.0 } else { 34.0 };
    let obs_h = if la.obs_open {
        if safe_h < 320.0 { 38.0 } else { 44.0 }
    } else {
        0.0
    };
    let op_h = if safe_h >= 460.0 {
        60.0
    } else if safe_h >= 320.0 {
        44.0
    } else if la.obs_open {
        20.0
    } else {
        32.0
    };
    let fixed_h = header_h + PANE_ACTIONS_H + obs_h + op_h + BOTTOM_BAR_H;
    let wave_h = (safe_h - fixed_h).max(40.0);
    let geom = compute_waveform_geometry(avail_w, wave_h, la.capture.width);
    // Keep live viewport geometry synced for wheel zoom/pan and hover coordinate math.
    la.last_geom.set(geom);

    let mut pane = col()
        .key("la-primary-pane")
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .h(safe_h)
        .clip_corners([0.0; 4])
        .fill(t.bg0)
        .child(session_header(la, t, header_h))
        .child(pane_actions_bar(la, t, avail_w));
    if la.obs_open {
        pane = pane.child(observation_drawer(la, t, obs_h));
    }
    pane.child(waveform_viewport(la, t, geom))
        .child(op_stream_panel(la, t, op_h))
        .child(bottom_measurement_bar(la, t, avail_w))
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

    fn rect_inside(child: &rune::ElementInfo, parent: &rune::ElementInfo, tol: f32) -> bool {
        let [cx, cy, cw, ch] = child.rect;
        let [px, py, pw, ph] = parent.rect;
        cx >= px - tol && cy >= py - tol && cx + cw <= px + pw + tol && cy + ch <= py + ph + tol
    }

    fn render_la_rt(s: State, w: f32, h: f32) -> rune::Runtime<State> {
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut rt = rune::Runtime::new(s, crate::display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt
    }

    fn render_la(s: State, w: f32, h: f32) -> Vec<rune::ElementInfo> {
        render_la_rt(s, w, h).elements()
    }

    fn la_state(width: LogicWidth) -> State {
        let mut s = State::default();
        s.scene = crate::Scene::LogicAnalyzer;
        s.logic_analyzer = Some(LogicAnalyzerState::mock(width));
        s.selected = true;
        s.tab_open = true;
        s.host_mode = true;
        s.host_preview = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_sessions = vec![
            crate::r1_scene_session("logic-test-1", "Logic Test Session", "TEST", 0, "preview", "logic", "open", "online", "human", "", 1730000000000.0),
            crate::r1_scene_session("s2", "串口日志镜像", "SIM_UART", 115200, "preview", "serial", "open", "online", "human", "", 1730000000000.0),
        ];
        s.host_tabs = vec!["logic-test-1".into(), "s2".into()];
        s.host_selected = Some("logic-test-1".into());
        let mut buf = crate::SessionBuffer::default();
        buf.lines.push_back(crate::log_model::LogLine::new(
            1,
            "[MOCK] sample log line".into(),
        ));
        s.host_buffers.insert("s2".into(), buf);
        s
    }

    fn assert_no_child_overlap_with_split(els: &[rune::ElementInfo], split_key: &str) {
        let split = find_el(els, split_key)
            .or_else(|| find_el(els, "split-log-s2"))
            .expect("split pane");
        let primary = find_el(els, "la-primary-pane").expect("primary pane");
        assert!(!rects_overlap(primary, split), "primary overlaps split");
        for key in [
            "la-session-head",
            "la-pane-actions",
            "la-obs-drawer",
            "la-wave-viewport",
            "la-wave-canvas",
            "la-op-stream",
            "la-bottom-bar",
        ] {
            if let Some(child) = find_el(els, key) {
                assert!(
                    !rects_overlap(child, split),
                    "{key} ({:?}) overlaps split ({:?})",
                    child.rect,
                    split.rect
                );
                assert!(
                    rect_inside(child, primary, 1.5),
                    "{key} ({:?}) overflows primary ({:?})",
                    child.rect,
                    primary.rect
                );
            }
        }
    }

    #[test]
    fn clock_sources_obey_item326_precision_rules() {
        let mut src = MockLogicDataSource::default();
        // External uncalibrated => unknown rate, sample index only, NOT complete
        let ext = src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits8,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::ExternalPdck,
                capture_seq: 1,
            })
            .unwrap();
        assert!(!ext.rate.is_exact());
        assert!(ext.rate.dt_us().is_none());
        assert!(matches!(ext.integrity_status(), IntegrityStatus::UnknownRate(_)));

        // Internal self-clock => non-uniform, NO fake 1.23 MSPS / 25 MSPS
        let internal = src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits8,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::Internal,
                capture_seq: 2,
            })
            .unwrap();
        assert!(internal.rate.self_clock);
        assert!(!internal.rate.is_exact());
        assert!(!internal.rate.badge_label().contains("MSPS"));
        assert!(matches!(internal.integrity_status(), IntegrityStatus::UnknownRate(_)));

        // Unknown rate still preserves ALL samples in measurement and CSV (sample_index only)
        let m = measure_sample_window(&internal, 0, 0, internal.samples.len());
        assert_eq!(m.sample_count, 5000);
        assert!(m.dt_us.is_none());
        let csv = export_csv(&internal, 0, internal.samples.len(), &m);
        assert!(csv.contains("# time_axis=sample_index_only"));
        assert!(csv.contains("sample_index,word_hex,D0"));
        assert!(!csv.contains("time_us,word_hex"));
        assert_eq!(csv.lines().filter(|l| !l.starts_with('#')).count(), 5001);

        // TIM4 => exact known rate, Complete
        let tim4 = src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits8,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::Tim4,
                capture_seq: 3,
            })
            .unwrap();
        assert!(tim4.rate.is_exact());
        assert_eq!(tim4.integrity_status(), IntegrityStatus::Complete);
        assert!(tim4.exact_sample_time_us(100).is_some());

        // Calibrated external => exact known rate
        let mut cal_src = MockLogicDataSource::default().with_calibrated_external(10_000_000.0);
        let cal = cal_src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits8,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::ExternalPdck,
                capture_seq: 4,
            })
            .unwrap();
        assert!(cal.rate.is_exact());
        assert!((cal.rate.dt_us().unwrap() - 0.1).abs() < 1e-9);
    }

    #[test]
    fn width_contract_masks_8bit_and_prevents_silent_reinterpretation() {
        let mut src = MockLogicDataSource::default();
        let cap8 = src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits8,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::Tim4,
                capture_seq: 1,
            })
            .unwrap();
        assert_eq!(cap8.width, LogicWidth::Bits8);
        assert!(cap8.samples.iter().all(|&s| (s & 0xFF00) == 0), "8-bit high byte must be 0");

        let cap16 = src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits16,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::Tim4,
                capture_seq: 1,
            })
            .unwrap();
        assert_eq!(cap16.width, LogicWidth::Bits16);
        assert!(cap16.samples.iter().any(|&s| (s & 0xFF00) != 0), "16-bit high byte has data");

        // Switching width while disconnected must NOT reinterpret old 8-bit capture as 16-bit.
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture.connection = ConnectionState::Disconnected;
        la.set_width(LogicWidth::Bits16);
        assert_eq!(la.capture.width, LogicWidth::Bits8);
        assert_eq!(la.requested_width, LogicWidth::Bits16);
    }

    #[test]
    fn measurement_oracle_covers_full_window_edges_truncation_and_signals() {
        let make_cap = |samples: Vec<u16>, rate: RateInfo| LogicCapture {
            capture_id: 1,
            device_label: "Oracle".to_string(),
            width: LogicWidth::Bits8,
            mode: CaptureMode::Burst1MiB,
            clk_src: ClockSource::Tim4,
            rate,
            origin_us: 0.0,
            reported_sample_count: samples.len() as u64,
            samples,
            complete: true,
            timeout: false,
            integrity_reasons: Vec::new(),
            counters: HardwareCounters::default(),
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles: Vec::new(),
            gaps: Vec::new(),
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        };

        // 1) Full 5000-sample window reports 5000 (not 4999)
        let la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        let full = measure_sample_window(&la.capture, 0, 0, 5000);
        assert_eq!(full.sample_count, 5000);

        // 2) All-high 100 samples => 100% duty, 0 edges, truncated start & end, NO signal freq
        let all_hi = make_cap(vec![1; 100], RateInfo::tim4(1_000_000.0));
        let mh = measure_sample_window(&all_hi, 0, 0, 100);
        assert_eq!(mh.sample_count, 100);
        assert_eq!(mh.rising_edges, 0);
        assert_eq!(mh.falling_edges, 0);
        assert_eq!(mh.duty_pct, Some(100.0));
        assert!(mh.truncated_start && mh.truncated_end);
        assert!(mh.signal_freq_label.is_none());

        // 3) All-low 2 samples @ 10 us/sample => count=2, duty=0%
        let two_lo = make_cap(vec![0, 0], RateInfo::tim4(100_000.0));
        let ml = measure_sample_window(&two_lo, 0, 0, 2);
        assert_eq!(ml.sample_count, 2);
        assert_eq!(ml.duty_pct, Some(0.0));

        // 4) Single pulse at last sample index 99 is included
        let mut last_hi = vec![0u16; 100];
        last_hi[99] = 1;
        let mp = measure_sample_window(&make_cap(last_hi, RateInfo::tim4(1_000_000.0)), 0, 0, 100);
        assert_eq!(mp.sample_count, 100);
        assert_eq!(mp.rising_edges, 1);
        assert_eq!(mp.high_count, 1);
        assert_eq!(mp.duty_pct, Some(1.0));
        assert!(mp.truncated_end);

        // 5) Periodic 250 kHz square wave (period = 4 samples @ 1 MHz => 250 kHz)
        let sq: Vec<u16> = (0..100).map(|i| if (i % 4) >= 2 { 1 } else { 0 }).collect();
        let ms = measure_sample_window(&make_cap(sq, RateInfo::tim4(1_000_000.0)), 0, 0, 100);
        assert_eq!(ms.signal_freq_label.as_deref(), Some("250.00 kHz"));
        assert_eq!(ms.duty_pct, Some(50.0));
        assert_eq!(ms.period_avg_samples, Some(4.0));

        // 6) Exact duty denominator (kills sample_count+1 mutation)
        let one_of_two = make_cap(vec![1, 0], RateInfo::tim4(1_000_000.0));
        let md = measure_sample_window(&one_of_two, 0, 0, 2);
        assert_eq!(md.duty_pct, Some(50.0));

        // 7) Zero-width and reversed cursors
        let zero = measure_sample_window(&one_of_two, 0, 1, 1);
        assert_eq!(zero.sample_count, 0);
        assert!(zero.duty_pct.is_none());
        let rev = measure_sample_window(&one_of_two, 0, 2, 0);
        assert!(rev.reversed_selection);
        assert_eq!(rev.sample_count, 2);

        // 8) Non-D0 channel measurement (D2)
        let mut ch2 = vec![0u16; 10];
        ch2[3] = 1 << 2;
        ch2[4] = 1 << 2;
        let m2 = measure_sample_window(&make_cap(ch2, RateInfo::tim4(1_000_000.0)), 2, 0, 10);
        assert_eq!(m2.rising_edges, 1);
        assert_eq!(m2.falling_edges, 1);
        assert_eq!(m2.high_count, 2);
        assert_eq!(m2.duty_pct, Some(20.0));
    }

    #[test]
    fn zoom_pan_drag_wheel_and_key_interactions_actually_mutate_state() {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        assert_eq!((la.view_start_idx, la.view_end_idx), (0, 5000));
        la.zoom_around(0.5, 0.5);
        assert!((la.view_end_idx - la.view_start_idx) < 3000, "zoom_in must shrink span");
        let mid_before = (la.view_start_idx + la.view_end_idx) / 2;
        la.pan_by_ratio(0.2);
        let mid_after = (la.view_start_idx + la.view_end_idx) / 2;
        assert!(mid_after > mid_before, "pan right must advance viewport");

        // Box-select drag updates cursors using anchor
        la.handle_drag_params(rune::Phase::Down, 200.0, 200.0, 0.0, 600.0, 200.0, false);
        let anchor = la.cursor_a_idx;
        la.handle_drag_params(rune::Phase::Move, 400.0, 200.0, 200.0, 600.0, 200.0, false);
        assert_eq!(la.cursor_a_idx, anchor, "drag must keep anchor");
        assert!(la.cursor_b_idx > la.cursor_a_idx, "drag must advance end cursor");
        la.handle_drag_params(rune::Phase::Up, 400.0, 200.0, 200.0, 600.0, 200.0, false);

        // Hover updates hover_idx
        la.handle_hover(300.0, 600.0);
        assert!(la.hover_idx.is_some());

        // Wheel zooms
        let span_before_wheel = la.view_end_idx - la.view_start_idx;
        assert!(la.handle_wheel_params(300.0, 0.0, -120.0));
        assert!((la.view_end_idx - la.view_start_idx) < span_before_wheel);

        // Key resets & steps channel
        la.handle_key(&rune::KeyEvent { key: rune::Key::Up, mods: rune::Mods::default() });
        assert_eq!(la.measure_channel, 7);
        la.handle_key(&rune::KeyEvent {
            key: rune::Key::Text("0".to_string()),
            mods: rune::Mods::default(),
        });
        assert_eq!((la.view_start_idx, la.view_end_idx), (0, 5000));
    }

    #[test]
    fn csv_escapes_formulas_adds_sample_index_marks_lossy_summary_and_caps_rows() {
        let mut samples = vec![0u16; 12_000];
        for i in (1..12_000).step_by(2) {
            samples[i] = 1; // alternating single-sample pulses
        }
        samples[11_999] = 1;
        let cap = LogicCapture {
            capture_id: 1,
            device_label: "Probe, \"X\"\n=HYPERLINK(\"http://evil\")".to_string(),
            width: LogicWidth::Bits8,
            mode: CaptureMode::Burst1MiB,
            clk_src: ClockSource::Tim4,
            rate: RateInfo::tim4(10_000_000.0),
            origin_us: 0.0,
            reported_sample_count: samples.len() as u64,
            samples,
            complete: true,
            timeout: false,
            integrity_reasons: Vec::new(),
            counters: HardwareCounters::default(),
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles: Vec::new(),
            gaps: Vec::new(),
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        };
        let meas = measure_sample_window(&cap, 0, 0, 12_000);
        let csv = export_csv(&cap, 0, 12_000, &meas);
        assert!(!csv.lines().any(|l| l.starts_with("=HYPERLINK")));
        assert!(csv.contains("sample_index,time_us,word_hex,D0"));
        assert!(csv.contains("# decimated=lossy_display_summary"));
        assert!(csv.contains("lossy display summary"));
        assert!(csv.contains("cannot guarantee preserving every short pulse on every channel"));
        assert!(!csv.contains("minmax_envelope"));
        let data_rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
        assert!(data_rows.len() <= MAX_CSV_ROWS, "got {} rows", data_rows.len());
        assert!(
            data_rows.iter().any(|r| r.contains(",0x01,1,")),
            "selected genuine samples keep observed 0x01 values (not a per-pulse guarantee)"
        );
        assert!(data_rows.last().unwrap().starts_with("11999,"), "last sample must be included");
    }

    #[test]
    fn integrity_status_and_completeness_reflect_mismatch_disconnect_and_dma_err() {
        // Mismatched sample count (5000 actual vs 524288 reported) => Incomplete
        let mut src = MockLogicDataSource::default().with_reported_override(524_288);
        let mut la = LogicAnalyzerState::from_source(Box::new(src.clone()), LogicWidth::Bits8);
        assert!(matches!(la.capture.integrity_status(), IntegrityStatus::Incomplete(_)));
        la.toggle_obs();
        let mut s = la_state(LogicWidth::Bits8);
        s.logic_analyzer = Some(la);
        let els = render_la(s, 1280.0, 820.0);
        assert!(!has_text(&els, "硬件完整"));
        assert!(has_text(&els, "不完整"));

        // dma_err=1, ovr=0 => HardwareAnomaly (NOT "溢出 ovr=0")
        let dma_src = MockLogicDataSource::default().with_overflow(HardwareCounters {
            ovr: 0,
            dma_err: 1,
            seq_gaps: 0,
            dropped_bytes: 0,
            transfer_bytes: 5000,
            transfer_ms: 1.0,
            frames: 10,
        });
        let la_dma = LogicAnalyzerState::from_source(Box::new(dma_src), LogicWidth::Bits8);
        assert!(matches!(la_dma.capture.integrity_status(), IntegrityStatus::HardwareAnomaly(_)));
        let mut sd = la_state(LogicWidth::Bits8);
        sd.logic_analyzer = Some(la_dma);
        let elsd = render_la(sd, 1280.0, 820.0);
        assert!(has_text(&elsd, "硬件异常"));
        assert!(!has_text(&elsd, "● 溢出 ovr=0"));

        // Disconnected => Disconnected (NOT "硬件完整"), can reconnect & retry
        let disc = MockLogicDataSource::default().with_disconnected();
        let mut lad = LogicAnalyzerState::from_source(Box::new(disc), LogicWidth::Bits8);
        assert!(!lad.can_capture());
        assert!(lad.trigger_capture().is_err());
        assert_eq!(lad.capture.integrity_status(), IntegrityStatus::Disconnected);
        assert!(lad.reconnect().is_ok());
        assert!(lad.can_capture());
        let _ = src.reconnect();
    }

    #[test]
    fn offscreen_layout_bounds_78pct_exact_bars_canvas_match_and_no_split_overlap() {
        // 1) 1280x820 single pane: ~78% waveform viewport, exact 34/36 bars, canvas matches viewport
        let els = render_la(la_state(LogicWidth::Bits8), 1280.0, 820.0);
        let pane = find_el(&els, "la-primary-pane").unwrap();
        let actions = find_el(&els, "la-pane-actions").unwrap();
        let wave = find_el(&els, "la-wave-viewport").unwrap();
        let canvas = find_el(&els, "la-wave-canvas").unwrap();
        let ops = find_el(&els, "la-op-stream").unwrap();
        let bottom = find_el(&els, "la-bottom-bar").unwrap();
        assert!((actions.rect[3] - PANE_ACTIONS_H).abs() < 0.5, "actions={}", actions.rect[3]);
        assert!((bottom.rect[3] - BOTTOM_BAR_H).abs() < 0.5, "bottom={}", bottom.rect[3]);
        assert!((canvas.rect[2] - wave.rect[2]).abs() < 1.0, "canvas w mismatch");
        assert!((canvas.rect[3] - wave.rect[3]).abs() < 1.0, "canvas h mismatch");
        let ratio = wave.rect[3] / pane.rect[3];
        assert!(ratio >= 0.74, "wave/pane ratio too low: {ratio:.3}");
        assert!(!rects_overlap(actions, wave));
        assert!(!rects_overlap(wave, ops));
        assert!(!rects_overlap(ops, bottom));

        // 2) 1024x640 single pane
        let els1024 = render_la(la_state(LogicWidth::Bits8), 1024.0, 640.0);
        assert!((find_el(&els1024, "la-pane-actions").unwrap().rect[3] - PANE_ACTIONS_H).abs() < 0.5);
        assert!((find_el(&els1024, "la-bottom-bar").unwrap().rect[3] - BOTTOM_BAR_H).abs() < 0.5);

        // 3) 1024x640 horizontal split
        let mut sh = la_state(LogicWidth::Bits8);
        sh.host_split = Some("s2".into());
        sh.host_split_vertical = false;
        let elsh = render_la(sh, 1024.0, 640.0);
        assert_no_child_overlap_with_split(&elsh, "split-pane-s2");
        assert!((find_el(&elsh, "la-pane-actions").unwrap().rect[3] - PANE_ACTIONS_H).abs() < 0.5);
        assert!((find_el(&elsh, "la-bottom-bar").unwrap().rect[3] - BOTTOM_BAR_H).abs() < 0.5);

        // 4) 1024x640 vertical split (without AND with obs drawer!)
        let mut sv = la_state(LogicWidth::Bits8);
        sv.host_split = Some("s2".into());
        sv.host_split_vertical = true;
        let elsv = render_la(sv, 1024.0, 640.0);
        assert_no_child_overlap_with_split(&elsv, "split-pane-s2");

        let mut svo = la_state(LogicWidth::Bits8);
        svo.host_split = Some("s2".into());
        svo.host_split_vertical = true;
        svo.logic_analyzer.as_mut().unwrap().toggle_obs();
        let elsvo = render_la(svo, 1024.0, 640.0);
        assert_no_child_overlap_with_split(&elsvo, "split-pane-s2");

        // 5) 1024x640 vertical split 16ch: rendered channel labels must NOT overlap
        let mut sv16 = la_state(LogicWidth::Bits16);
        sv16.host_split = Some("s2".into());
        sv16.host_split_vertical = true;
        let elsv16 = render_la(sv16, 1024.0, 640.0);
        assert_no_child_overlap_with_split(&elsv16, "split-pane-s2");
        let labels: Vec<&rune::ElementInfo> = (0..16)
            .filter_map(|ch| find_el(&elsv16, &format!("la-ch-label-{ch}")))
            .collect();
        for i in 0..labels.len() {
            for j in (i + 1)..labels.len() {
                assert!(
                    !rects_overlap(labels[i], labels[j]),
                    "label overlap {:?} vs {:?}",
                    labels[i].key,
                    labels[j].key
                );
            }
        }

        // 6) 1024x640 vertical split + obs drawer + 16ch (kills P2-2 label overlap)
        let mut sv16o = la_state(LogicWidth::Bits16);
        sv16o.host_split = Some("s2".into());
        sv16o.host_split_vertical = true;
        sv16o.logic_analyzer.as_mut().unwrap().toggle_obs();
        let elsv16o = render_la(sv16o, 1024.0, 640.0);
        assert_no_child_overlap_with_split(&elsv16o, "split-pane-s2");
        let labels_o: Vec<&rune::ElementInfo> = (0..16)
            .filter_map(|ch| find_el(&elsv16o, &format!("la-ch-label-{ch}")))
            .collect();
        for i in 0..labels_o.len() {
            for j in (i + 1)..labels_o.len() {
                assert!(
                    !rects_overlap(labels_o[i], labels_o[j]),
                    "obs+16ch label overlap {:?} ({:?}) vs {:?} ({:?})",
                    labels_o[i].key,
                    labels_o[i].rect,
                    labels_o[j].key,
                    labels_o[j].rect
                );
            }
        }
    }

    #[test]
    fn op_stream_has_no_algorithms_advancing_timestamps_and_clears_on_recapture() {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        assert!(!la.op_logs.iter().any(|e| e.fact.contains("游标记录") || e.fact.contains("524,288")));
        la.pin_measurement();
        assert!(la.op_logs.last().unwrap().fact.contains("书签"));
        for _ in 0..(MAX_OP_LOGS + 30) {
            la.toggle_mode();
        }
        assert!(la.op_logs.len() <= MAX_OP_LOGS);
        let ts_a = la.op_logs.last().unwrap().timestamp_label.clone();
        la.toggle_mode();
        let ts_b = la.op_logs.last().unwrap().timestamp_label.clone();
        assert_ne!(ts_a, ts_b, "timestamps must keep advancing past MAX_OP_LOGS");

        // Fresh capture clears previous capture facts
        la.trigger_capture().unwrap();
        assert_eq!(la.op_logs.len(), 2);
        assert!(!la.op_logs.iter().any(|e| e.fact.contains("自动识别") || e.fact.contains("告警") || e.fact.contains("根因")));

        // Verify mock UI contains no ADC/12-bit/voltage or auto-alert text
        let els = render_la(la_state(LogicWidth::Bits8), 1280.0, 820.0);
        for forbidden in ["ADC", "12-bit", "电压", "自动识别", "自动协议", "告警", "根因"] {
            assert!(!has_text(&els, forbidden), "forbidden UI text found: {forbidden}");
        }
    }

    #[test]
    fn host_mode_and_scene_switch_never_leak_mock_logic_analyzer() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        let els = render_la(s, 1280.0, 820.0);
        assert!(find_el(&els, "la-primary-pane").is_none());

        let mut s2 = la_state(LogicWidth::Bits8);
        s2.scene = crate::Scene::Idle; // switched away from LogicAnalyzer
        let els2 = render_la(s2, 1280.0, 820.0);
        assert!(find_el(&els2, "la-primary-pane").is_none(), "stale Mock must not render outside Scene::LogicAnalyzer");

        // Switching selected tab to s2 (serial) hides logic panel even inside Scene::LogicAnalyzer (P3-4)
        let mut s3 = la_state(LogicWidth::Bits8);
        s3.host_selected = Some("s2".into());
        let els3 = render_la(s3, 1280.0, 820.0);
        assert!(find_el(&els3, "la-primary-pane").is_none(), "selecting serial tab must not render logic panel");
    }

    #[test]
    fn wheel_zoom_uses_live_viewport_geometry_across_widths() {
        // 1280x820 single pane => viewport width 960, label_w 108, plot_w 844
        let s1280 = la_state(LogicWidth::Bits8);
        let _ = render_la(s1280, 1280.0, 820.0);
        let mut la_wide = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la_wide
            .last_geom
            .set(compute_waveform_geometry(960.0, 576.0, LogicWidth::Bits8));
        assert_eq!(la_wide.last_geom.get().label_w, LABEL_COL_W_WIDE);
        assert!(la_wide.handle_wheel_params(500.0, 0.0, -120.0));
        // Expected pivot = (500 - 108) / 844 = 0.46445; new_span = 3600; start = 0.46445 * 1400 ~= 650
        assert!(
            (la_wide.view_start_idx as isize - 650).abs() <= 4,
            "960px wheel start={} expected ~650",
            la_wide.view_start_idx
        );

        // 1024x640 horizontal split => viewport width 345.5, compact label_w 72, plot_w 265.5
        let mut la_narrow = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la_narrow
            .last_geom
            .set(compute_waveform_geometry(345.5, 384.0, LogicWidth::Bits8));
        assert_eq!(la_narrow.last_geom.get().label_w, LABEL_COL_W_COMPACT);
        assert!(la_narrow.handle_wheel_params(200.0, 0.0, -120.0));
        // Expected pivot = (200 - 72) / 265.5 = 0.4821; start = 0.4821 * 1400 ~= 675
        assert!(
            (la_narrow.view_start_idx as isize - 675).abs() <= 5,
            "345.5px wheel start={} expected ~675",
            la_narrow.view_start_idx
        );

        // Extreme finite pan_by_ratio must not overflow/panic (P3-5)
        la_narrow.pan_by_ratio(1.0e300);
        assert_eq!(la_narrow.view_end_idx, la_narrow.capture.samples.len());
        la_narrow.pan_by_ratio(-1.0e300);
        assert_eq!(la_narrow.view_start_idx, 0);
    }

    #[test]
    fn csv_lossy_summary_final_bucket_matches_documented_selection() {
        // Span 5001 with MAX_CSV_ROWS=5000 => bucket_size=3, final bucket [4998, 5001).
        let export_rows = |samples: Vec<u16>| {
            let cap = make_continuity_cap(samples.clone(), Vec::new());
            let meas = measure_sample_window(&cap, 0, 0, 5001);
            let csv = export_csv(&cap, 0, 5001, &meas);
            let rows: Vec<String> = csv
                .lines()
                .filter(|l| !l.starts_with('#'))
                .skip(1)
                .map(str::to_string)
                .collect();
            assert!(rows.len() <= MAX_CSV_ROWS, "got {} rows", rows.len());
            for row in &rows {
                let cols: Vec<&str> = row.split(',').collect();
                let idx: usize = cols[0].parse().unwrap();
                let hex_val = u16::from_str_radix(cols[2].trim_start_matches("0x"), 16).unwrap();
                assert_eq!(hex_val, samples[idx] & 0xFF, "synthetic value at sample_index={idx}");
            }
            rows
        };

        // A differing sample earlier than the final sample exists: emit the highest-valued
        // differing sample (4999=0x22) and the genuine final sample (5000=0x00); the final
        // bucket's first sample (4998=0x11) is omitted, matching the documented contract.
        let mut samples = vec![0u16; 5001];
        samples[4998] = 0x11;
        samples[4999] = 0x22;
        samples[5000] = 0x00;
        let rows = export_rows(samples);
        assert!(rows.iter().any(|r| r.starts_with("4999,") && r.contains(",0x22,")));
        assert!(rows.iter().any(|r| r.starts_with("5000,") && r.contains(",0x00,")));
        assert!(!rows.iter().any(|r| r.starts_with("4998,")), "final bucket first sample is omitted");
        assert!(rows.last().unwrap().starts_with("5000,"));

        // The final sample is the highest differing sample: emit the bucket's first sample
        // (4998=0x00) and the genuine final sample (5000=0x22); the earlier differing sample
        // (4999=0x11) is not selected.
        let mut final_highest = vec![0u16; 5001];
        final_highest[4998] = 0x00;
        final_highest[4999] = 0x11;
        final_highest[5000] = 0x22;
        let rows = export_rows(final_highest);
        assert!(rows.iter().any(|r| r.starts_with("4998,") && r.contains(",0x00,")));
        assert!(rows.iter().any(|r| r.starts_with("5000,") && r.contains(",0x22,")));
        assert!(!rows.iter().any(|r| r.starts_with("4999,")));
        assert!(rows.last().unwrap().starts_with("5000,"));

        // Every sample in the final bucket matches: emit only the genuine final sample.
        let rows = export_rows(vec![0u16; 5001]);
        assert!(rows.iter().any(|r| r.starts_with("5000,") && r.contains(",0x00,")));
        assert!(!rows.iter().any(|r| r.starts_with("4998,") || r.starts_with("4999,")));
        assert!(rows.last().unwrap().starts_with("5000,"));
    }

    #[test]
    fn csv_lossy_status_remains_visible_in_narrow_split_and_560_threshold_layouts() {
        let lossy_state = || {
            let cap = make_continuity_cap(vec![0u16; 6000], Vec::new());
            let mut state = la_with_capture(cap, 0, 6000);
            let csv = state.logic_analyzer.as_mut().unwrap().export_current_csv();
            assert!(csv.contains("# decimated=lossy_display_summary"));
            let status = state
                .logic_analyzer
                .as_ref()
                .unwrap()
                .last_status
                .clone()
                .expect("lossy export status");
            assert!(status.starts_with(LOSSY_STATUS_ZH), "{status}");
            assert!(status.contains(LOSSY_STATUS_EN), "{status}");
            assert!(status.contains("不能保证保留每个通道的全部短脉冲"), "{status}");
            state
        };
        let assert_fully_visible = |el: &rune::ElementInfo, ctx: &str| {
            for (axis, name) in ["x", "y", "width", "height"].iter().enumerate() {
                assert!(
                    (el.visible[axis] - el.rect[axis]).abs() <= 0.5,
                    "{ctx}: {:?} clipped on {name}: rect={:?} visible={:?}",
                    el.key,
                    el.rect,
                    el.visible
                );
            }
        };
        let assert_bar_actions_inside = |els: &[rune::ElementInfo], bar: &rune::ElementInfo, ctx: &str| {
            for key in ["la-ch-cycle", "la-pin-meas", "la-export-csv", "la-copy-summary"] {
                let button = find_el(els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
                assert!(
                    rect_inside(button, bar, 0.5),
                    "{ctx}: {key} overflows bottom bar: {:?} vs {:?}",
                    button.rect,
                    bar.rect
                );
                assert_fully_visible(button, &format!("{ctx}: {key}"));
            }
        };
        let assert_compact_marker = |marker: &rune::ElementInfo, bar: &rune::ElementInfo, ctx: &str| {
            assert_eq!(marker.text.as_deref(), Some(LOSSY_STATUS_COMPACT), "{ctx}");
            let text = marker.text.as_deref().unwrap();
            assert!(text.contains("有损"), "{ctx}: {text}");
            assert!(text.contains("lossy"), "{ctx}: {text}");
            assert!(text.contains("短脉冲不保证"), "{ctx}: {text}");
            assert!(!marker.text_cut, "{ctx}: compact lossy marker must not be truncated");
            assert!(marker.rect[2] > 0.0 && marker.visible[2] > 0.0, "{ctx}: marker not visible");
            let text_w = marker
                .text_size
                .map(|s| s[0])
                .expect("compact marker text_size");
            assert!(
                marker.rect[2] + 0.5 >= text_w,
                "{ctx}: marker clipped: rect={:?} text_w={text_w}",
                marker.rect
            );
            // Fully visible in BOTH dimensions: a stacked marker must not lose its top
            // pixel to the bottom bar's clip, so visible equals rect on every edge.
            assert_fully_visible(marker, &format!("{ctx}: compact marker"));
            assert!(
                rect_inside(marker, bar, 0.5),
                "{ctx}: marker outside bottom bar: {:?} vs {:?}",
                marker.rect,
                bar.rect
            );
            assert!(
                marker
                    .help
                    .as_deref()
                    .is_some_and(|h| h.contains("不能保证保留每个通道的全部短脉冲")),
                "{ctx}: marker help must carry full short-pulse warning"
            );
        };
        let displayed = |rt: &rune::Runtime<State>, key: &str, ctx: &str| -> String {
            rt.element_details(key)
                .and_then(|d| d.displayed_text().map(str::to_owned))
                .unwrap_or_else(|| panic!("{ctx}: missing drawn text for {key}"))
        };
        // Compares the text Rune actually draws (ElementDetails::displayed_text) against
        // the un-elided ElementInfo.text source: a cut element must draw a leading source
        // prefix ending in '…', never the whole source or a bare ellipsis.
        let assert_drawn_prefix = |rt: &rune::Runtime<State>,
                                   el: &rune::ElementInfo,
                                   key: &str,
                                   ctx: &str|
         -> String {
            let source = el.text.as_deref().unwrap_or("");
            let drawn = displayed(rt, key, ctx);
            if el.text_cut {
                let prefix = drawn.strip_suffix('…').unwrap_or_else(|| {
                    panic!("{ctx}: cut {key} must draw an elided prefix ending in …: {drawn:?}")
                });
                assert!(!prefix.is_empty(), "{ctx}: cut {key} drew only an ellipsis: {drawn:?}");
                assert!(
                    source.starts_with(prefix),
                    "{ctx}: {key} drawn prefix {drawn:?} is not a leading prefix of the source {source:?}"
                );
                assert_ne!(drawn, source, "{ctx}: cut {key} must not draw the whole source");
            } else {
                assert_eq!(drawn, source, "{ctx}: uncut {key} must draw its whole source");
            }
            drawn
        };
        let short_pulse_warning = "不能保证保留每个通道的全部短脉冲";
        // Checks the drawn text, not the un-elided source. Wherever the drawn prefix
        // reaches the elidable "CSV 就绪…" tail, the short-pulse warning must already be
        // complete before it, so moving the warning after the tail turns this red. A cut
        // prefix that stops before the warning is allowed only because the compact marker
        // drawn whole in the same bar carries the warning (asserted by the callers).
        let assert_drawn_warning_before_csv_tail = |drawn: &str, ctx: &str| {
            if let Some(tail_start) = drawn.find("CSV 就绪") {
                let warn_end = drawn
                    .find(short_pulse_warning)
                    .map(|i| i + short_pulse_warning.len())
                    .unwrap_or_else(|| {
                        panic!("{ctx}: drawn CSV tail without the short-pulse warning: {drawn:?}")
                    });
                assert!(
                    warn_end <= tail_start,
                    "{ctx}: drawn short-pulse warning must precede the elidable CSV tail: {drawn:?}"
                );
            }
        };
        let assert_compact_marker_drawn = |rt: &rune::Runtime<State>, key: &str, ctx: &str| {
            let drawn = displayed(rt, key, ctx);
            assert!(
                drawn.contains("短脉冲不保证"),
                "{ctx}: compact marker drawn text lost the short-pulse warning: {drawn:?}"
            );
            assert!(
                drawn.contains("有损") && drawn.contains("lossy"),
                "{ctx}: compact marker drawn text: {drawn:?}"
            );
        };

        for (width, narrow) in [(559.0f32, true), (560.0f32, false)] {
            let rt = render_la_rt(lossy_state(), width, 640.0);
            let els = rt.elements();
            let ctx = format!("width={width}");
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            assert!(
                (pane.rect[2] - width).abs() < 0.5,
                "{ctx}: pane width={} does not hit threshold",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert_bar_actions_inside(&els, bar, &ctx);
            let export = find_el(&els, "la-export-csv").expect("CSV button");
            if narrow {
                let marker = find_el(&els, "la-bottom-status").expect("compact narrow status");
                assert_compact_marker(marker, bar, &ctx);
                assert_compact_marker_drawn(&rt, "la-bottom-status", &ctx);
                assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
            } else {
                let marker = find_el(&els, "la-bottom-status-marker").expect("compact wide marker");
                assert_compact_marker(marker, bar, &ctx);
                assert_compact_marker_drawn(&rt, "la-bottom-status-marker", &ctx);
                assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
                let full = find_el(&els, "la-bottom-status").expect("full wide status");
                assert!(full.rect[2] > 0.0 && full.visible[2] > 0.0, "{ctx}: full status not visible");
                assert_fully_visible(full, &format!("{ctx}: full status"));
                assert!(rect_inside(full, bar, 0.5), "{ctx}: full status outside bottom bar");
                let full_text = full.text.as_deref().unwrap_or("");
                assert!(full_text.starts_with(LOSSY_STATUS_ZH), "{ctx}: {full_text}");
                assert!(full_text.contains(LOSSY_STATUS_EN), "{ctx}: {full_text}");
                assert!(full_text.contains(short_pulse_warning), "{ctx}: {full_text}");
                // At the 560px threshold the full single-line status is cut by design; the
                // drawn prefix must be a real elided source prefix, and the compact
                // non-truncating marker drawn whole beside it keeps the warning visible
                // when the prefix stops before the warning.
                assert!(full.text_cut, "{ctx}: expected truncated status text at threshold");
                let drawn = assert_drawn_prefix(&rt, full, "la-bottom-status", &ctx);
                assert_drawn_warning_before_csv_tail(&drawn, &ctx);
                if !drawn.contains(short_pulse_warning) {
                    assert_compact_marker_drawn(&rt, "la-bottom-status-marker", &ctx);
                }
            }
        }

        // 799/800 threshold: bidirectionally pin the compact wide marker and whether the
        // full status is truncated. Widening `avail_w < 800` to `<= 800` must fail here.
        for (width, expect_compact_marker, expect_full_cut) in
            [(799.0f32, true, true), (800.0f32, false, false)]
        {
            let rt = render_la_rt(lossy_state(), width, 640.0);
            let els = rt.elements();
            let ctx = format!("width={width}");
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            assert!(
                (pane.rect[2] - width).abs() < 0.5,
                "{ctx}: pane width={} does not hit threshold",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert_bar_actions_inside(&els, bar, &ctx);
            let full = find_el(&els, "la-bottom-status").expect("full status");
            assert!(full.rect[2] > 0.0 && full.visible[2] > 0.0, "{ctx}: full status not visible");
            assert_fully_visible(full, &format!("{ctx}: full status"));
            assert!(rect_inside(full, bar, 0.5), "{ctx}: full status outside bottom bar");
            assert_eq!(
                full.text_cut, expect_full_cut,
                "{ctx}: full status text_cut={} expected {expect_full_cut}",
                full.text_cut
            );
            let full_text = full.text.as_deref().unwrap_or("");
            assert!(full_text.starts_with(LOSSY_STATUS_ZH), "{ctx}: {full_text}");
            assert!(full_text.contains(LOSSY_STATUS_EN), "{ctx}: {full_text}");
            assert!(full_text.contains(short_pulse_warning), "{ctx}: {full_text}");
            let drawn = assert_drawn_prefix(&rt, full, "la-bottom-status", &ctx);
            assert_drawn_warning_before_csv_tail(&drawn, &ctx);
            let wide_marker = find_el(&els, "la-bottom-status-marker");
            assert_eq!(
                wide_marker.is_some(),
                expect_compact_marker,
                "{ctx}: compact wide marker presence"
            );
            if let Some(marker) = wide_marker {
                assert_compact_marker(marker, bar, &ctx);
                assert_compact_marker_drawn(&rt, "la-bottom-status-marker", &ctx);
                let export = find_el(&els, "la-export-csv").expect("CSV button");
                assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
                if !drawn.contains(short_pulse_warning) {
                    assert_compact_marker_drawn(&rt, "la-bottom-status-marker", &ctx);
                }
            } else {
                // Untruncated full status draws its whole source, so the drawn text itself
                // must show the short-pulse warning complete before the CSV tail.
                assert!(
                    drawn.contains(short_pulse_warning) && drawn.contains("CSV 就绪"),
                    "{ctx}: uncut drawn status must carry warning and CSV tail: {drawn:?}"
                );
            }
        }

        // 1024x640 horizontal split: primary pane is narrower than the 560px threshold,
        // CSV export is reachable, and the lossy marker must remain in the element tree.
        let mut split = lossy_state();
        split.host_split = Some("s2".into());
        split.host_split_vertical = false;
        let rt = render_la_rt(split, 1024.0, 640.0);
        let els = rt.elements();
        let pane = find_el(&els, "la-primary-pane").expect("split pane");
        assert!(pane.rect[2] < BOTTOM_BAR_NARROW_W, "split pane width={}", pane.rect[2]);
        let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
        assert_bar_actions_inside(&els, bar, "1024x640 split");
        let export = find_el(&els, "la-export-csv").expect("split CSV button");
        let marker = find_el(&els, "la-bottom-status").expect("split compact status");
        assert_compact_marker(marker, bar, "1024x640 split");
        assert_compact_marker_drawn(&rt, "la-bottom-status", "1024x640 split");
        assert!(rect_inside(marker, pane, 1.5), "split marker outside primary pane");
        assert!(!rects_overlap(marker, export), "split marker overlaps CSV button");

        // Minimum supported window (1024x640) + widest sidebar (440) + horizontal split:
        // the primary pane is 285.5 wide and enters the compact layout. The compact lossy
        // marker and all four actions must be fully visible (visible rect == rect on every
        // edge) and pairwise disjoint inside the bottom bar.
        let mut min_split = lossy_state();
        min_split.host_split = Some("s2".into());
        min_split.host_split_vertical = false;
        min_split.sidebar_width = 440.0;
        min_split.sidebar_open = true;
        let rt = render_la_rt(min_split, 1024.0, 640.0);
        let els = rt.elements();
        let pane = find_el(&els, "la-primary-pane").expect("min-window split pane");
        assert!(
            (pane.rect[2] - 285.5).abs() < 0.5,
            "min-window max-sidebar split pane width={}",
            pane.rect[2]
        );
        let bar = find_el(&els, "la-bottom-bar").expect("min-window split bottom bar");
        assert!(rect_inside(bar, pane, 1.5), "min-window split bar outside pane");
        assert_bar_actions_inside(&els, bar, "1024x640 max-sidebar split");
        let marker = find_el(&els, "la-bottom-status").expect("min-window split compact status");
        assert_compact_marker(marker, bar, "1024x640 max-sidebar split");
        assert_compact_marker_drawn(&rt, "la-bottom-status", "1024x640 max-sidebar split");
        assert!(rect_inside(marker, pane, 1.5), "min-window split marker outside primary pane");
        let mut action_rects = Vec::new();
        for key in ["la-ch-cycle", "la-pin-meas", "la-export-csv", "la-copy-summary"] {
            let button = find_el(&els, key).unwrap_or_else(|| panic!("missing {key}"));
            assert_fully_visible(button, &format!("min-window split {key}"));
            assert!(
                rect_inside(button, bar, 0.5),
                "min-window split {key} outside bar: {:?} vs {:?}",
                button.rect,
                bar.rect
            );
            assert!(
                !rects_overlap(marker, button),
                "min-window split marker overlaps {key}: {:?} vs {:?}",
                marker.rect,
                button.rect
            );
            action_rects.push((key, button));
        }
        for i in 0..action_rects.len() {
            for j in (i + 1)..action_rects.len() {
                assert!(
                    !rects_overlap(action_rects[i].1, action_rects[j].1),
                    "min-window split actions overlap: {} {:?} vs {} {:?}",
                    action_rects[i].0,
                    action_rects[i].1.rect,
                    action_rects[j].0,
                    action_rects[j].1.rect
                );
            }
        }

        // 1280x820 wide layout above the marker threshold still shows the full status without
        // cutting the warning; no compact duplicate is needed there.
        let rt = render_la_rt(lossy_state(), 1280.0, 820.0);
        let els = rt.elements();
        let full = find_el(&els, "la-bottom-status").expect("wide full status");
        assert!(!full.text_cut, "1280x820 full status should fit");
        assert_fully_visible(full, "1280x820 full status");
        assert!(find_el(&els, "la-bottom-status-marker").is_none());
        assert!(full.text.as_deref().unwrap().starts_with(LOSSY_STATUS_ZH));
        assert!(full.text.as_deref().unwrap().contains(LOSSY_STATUS_EN));
        assert!(full.text.as_deref().unwrap().contains(short_pulse_warning));
        let drawn = assert_drawn_prefix(&rt, full, "la-bottom-status", "1280x820");
        assert!(
            drawn.contains(short_pulse_warning) && drawn.contains("CSV 就绪"),
            "1280x820 drawn status must carry warning and CSV tail: {drawn:?}"
        );
        assert_drawn_warning_before_csv_tail(&drawn, "1280x820");
    }

    #[test]
    fn lossy_range_text_keeps_readable_width_and_drawn_prefix_across_layout_widths() {
        let lossy_state = || {
            let cap = make_continuity_cap(vec![0u16; 6000], Vec::new());
            let mut state = la_with_capture(cap, 0, 6000);
            let csv = state.logic_analyzer.as_mut().unwrap().export_current_csv();
            assert!(csv.contains("# decimated=lossy_display_summary"));
            state
        };
        let assert_fully_visible = |el: &rune::ElementInfo, ctx: &str| {
            for (axis, name) in ["x", "y", "width", "height"].iter().enumerate() {
                assert!(
                    (el.visible[axis] - el.rect[axis]).abs() <= 0.5,
                    "{ctx}: {:?} clipped on {name}: rect={:?} visible={:?}",
                    el.key,
                    el.rect,
                    el.visible
                );
            }
        };
        let assert_range_readable = |rt: &rune::Runtime<State>,
                                     els: &[rune::ElementInfo],
                                     bar: &rune::ElementInfo,
                                     ctx: &str| {
            let range = find_el(els, "la-bottom-range")
                .unwrap_or_else(|| panic!("{ctx}: missing bottom range text"));
            assert!(
                range.rect[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range rect width {} is below the readable minimum {}",
                range.rect[2],
                BOTTOM_BAR_RANGE_MIN_W
            );
            assert!(
                range.visible[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range visible width {} is below the readable minimum {}: rect={:?} visible={:?}",
                range.visible[2],
                BOTTOM_BAR_RANGE_MIN_W,
                range.rect,
                range.visible
            );
            assert_fully_visible(range, &format!("{ctx}: range"));
            assert!(
                rect_inside(range, bar, 0.5),
                "{ctx}: range outside bottom bar: {:?} vs {:?}",
                range.rect,
                bar.rect
            );
            for key in [
                "la-bottom-edge",
                "la-bottom-status",
                "la-bottom-status-marker",
                "la-ch-cycle",
                "la-pin-meas",
                "la-export-csv",
                "la-copy-summary",
            ] {
                if let Some(other) = find_el(els, key) {
                    assert!(
                        !rects_overlap(range, other),
                        "{ctx}: range overlaps {key}: {:?} vs {:?}",
                        range.rect,
                        other.rect
                    );
                }
            }
            let source = range.text.as_deref().unwrap_or("");
            let drawn = rt
                .element_details("la-bottom-range")
                .and_then(|d| d.displayed_text().map(str::to_owned))
                .unwrap_or_else(|| panic!("{ctx}: missing drawn range text"));
            // The drawn prefix (not the un-elided ElementInfo.text) must keep the
            // measurement channel, sample span and time scale with its unit visible.
            // `D0 [0,6000) Δt=6.00 ms…` is 23 glyphs, ~152px in a 0.6em mono font;
            // the reserved range width must exceed that with margin on every width.
            assert!(
                drawn.starts_with("D0 [0,6000) Δt=6.00 ms"),
                "{ctx}: drawn range text lost channel/span/time scale: {drawn:?} (rect width {})",
                range.rect[2]
            );
            assert!(
                range.rect[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5
                    && range.rect[2] >= 152.0 * 1.1,
                "{ctx}: range rect width {} lacks margin over the 0.6em mono prefix (~152px)",
                range.rect[2]
            );
            if range.text_cut {
                let prefix = drawn.strip_suffix('…').unwrap_or_else(|| {
                    panic!("{ctx}: cut range must draw an elided prefix ending in …: {drawn:?}")
                });
                assert!(!prefix.is_empty(), "{ctx}: range drew only an ellipsis: {drawn:?}");
                assert!(
                    source.starts_with(prefix),
                    "{ctx}: drawn range {drawn:?} is not a leading prefix of {source:?}"
                );
            } else {
                assert_eq!(drawn, source, "{ctx}: uncut range must draw its whole source");
            }
        };
        let assert_actions_inside = |els: &[rune::ElementInfo], bar: &rune::ElementInfo, ctx: &str| {
            let mut rects = Vec::new();
            for key in ["la-ch-cycle", "la-pin-meas", "la-export-csv", "la-copy-summary"] {
                let button = find_el(els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
                assert!(
                    rect_inside(button, bar, 0.5),
                    "{ctx}: {key} overflows bottom bar: {:?} vs {:?}",
                    button.rect,
                    bar.rect
                );
                assert_fully_visible(button, &format!("{ctx}: {key}"));
                for (other_key, other) in &rects {
                    assert!(
                        !rects_overlap(button, other),
                        "{ctx}: actions overlap: {key} {:?} vs {other_key} {:?}",
                        button.rect,
                        other.rect
                    );
                }
                rects.push((key, button.clone()));
            }
        };

        // 440px sidebar + horizontal split: primary pane widths 329.5, 330 and 330.5
        // straddle the old 330 stacking cliff. All three must keep a readable range and a
        // stacked compact marker that is fully visible in both dimensions.
        for (win, pane_w) in [(1112.0f32, 329.5f32), (1113.0, 330.0), (1114.0, 330.5)] {
            let mut st = lossy_state();
            st.host_split = Some("s2".into());
            st.host_split_vertical = false;
            st.sidebar_width = 440.0;
            st.sidebar_open = true;
            let rt = render_la_rt(st, win, 640.0);
            let els = rt.elements();
            let ctx = format!("split window={win} pane={pane_w}");
            let pane = find_el(&els, "la-primary-pane").expect("split pane");
            assert!(
                (pane.rect[2] - pane_w).abs() < 0.5,
                "{ctx}: pane width={} expected {pane_w}",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert!(rect_inside(bar, pane, 1.5), "{ctx}: bar outside pane");
            assert_range_readable(&rt, &els, bar, &ctx);
            assert_actions_inside(&els, bar, &ctx);
            let marker = find_el(&els, "la-bottom-status").expect("stacked compact marker");
            assert_eq!(marker.text.as_deref(), Some(LOSSY_STATUS_COMPACT), "{ctx}");
            assert!(!marker.text_cut, "{ctx}: compact marker must not be truncated");
            assert_fully_visible(marker, &format!("{ctx}: stacked compact marker"));
            assert!(
                rect_inside(marker, bar, 0.5),
                "{ctx}: stacked marker outside bottom bar: {:?} vs {:?}",
                marker.rect,
                bar.rect
            );
            let export = find_el(&els, "la-export-csv").expect("CSV button");
            assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
        }

        // Single-pane pane widths across both thresholds (519.5/520 narrow stacking, 559/560
        // narrow/wide, 799/800 marker, 939.5/940 status stacking) and the minimum 285.5 pane
        // all keep the range readable.
        for width in [
            285.5f32, 329.5, 330.0, 330.5, 350.0, 400.0, 429.5, 430.0, 500.0, 519.5, 520.0,
            559.0, 560.0, 600.0, 700.0, 799.0, 800.0, 820.0, 900.0, 939.5, 940.0, 1280.0,
        ] {
            let rt = render_la_rt(lossy_state(), width, 640.0);
            let els = rt.elements();
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            let pane_w = pane.rect[2];
            let expected_pane = if width == 1280.0 { 960.0 } else { width };
            let ctx = format!("window={width} pane={pane_w}");
            assert!(
                (pane_w - expected_pane).abs() < 0.5,
                "{ctx}: pane width={pane_w} expected {expected_pane}"
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert_range_readable(&rt, &els, bar, &ctx);
            assert_actions_inside(&els, bar, &ctx);
            let export = find_el(&els, "la-export-csv").expect("CSV button");
            if pane_w < BOTTOM_BAR_NARROW_W {
                let marker = find_el(&els, "la-bottom-status").expect("compact narrow marker");
                assert_eq!(marker.text.as_deref(), Some(LOSSY_STATUS_COMPACT), "{ctx}");
                assert!(!marker.text_cut, "{ctx}: compact marker must not be truncated");
                assert_fully_visible(marker, &format!("{ctx}: compact narrow marker"));
                assert!(rect_inside(marker, bar, 0.5), "{ctx}: narrow marker outside bar");
                assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
                assert!(find_el(&els, "la-bottom-status-marker").is_none(), "{ctx}");
            } else {
                let full = find_el(&els, "la-bottom-status").expect("full status");
                assert!(full.rect[2] > 0.0 && full.visible[2] > 0.0, "{ctx}: full status not visible");
                assert_fully_visible(full, &format!("{ctx}: full status"));
                assert!(rect_inside(full, bar, 0.5), "{ctx}: full status outside bottom bar");
                let wide_marker = find_el(&els, "la-bottom-status-marker");
                assert_eq!(
                    wide_marker.is_some(),
                    pane_w < BOTTOM_BAR_WIDE_MARKER_W,
                    "{ctx}: compact wide marker presence"
                );
                assert_eq!(
                    full.text_cut,
                    wide_marker.is_some(),
                    "{ctx}: full status cut={} with marker present={}",
                    full.text_cut,
                    wide_marker.is_some()
                );
                if let Some(marker) = wide_marker {
                    assert_eq!(marker.text.as_deref(), Some(LOSSY_STATUS_COMPACT), "{ctx}");
                    assert!(!marker.text_cut, "{ctx}: compact wide marker must not be truncated");
                    assert_fully_visible(marker, &format!("{ctx}: compact wide marker"));
                    assert!(rect_inside(marker, bar, 0.5), "{ctx}: wide marker outside bar");
                    assert!(!rects_overlap(marker, export), "{ctx}: marker overlaps CSV button");
                }
            }
        }
    }

    #[test]
    fn csv_decimation_keeps_genuine_sample_values_and_final_sample() {
        let mut samples = vec![0u16; 6000];
        samples[5997] = 1;
        samples[5999] = 0; // final sample is 0 even though bucket contains 1
        samples[1001] = 1; // single-sample pulse selected as the bucket's differing sample
        let cap = LogicCapture {
            capture_id: 1,
            device_label: "RealIdx".to_string(),
            width: LogicWidth::Bits8,
            mode: CaptureMode::Burst1MiB,
            clk_src: ClockSource::Tim4,
            rate: RateInfo::tim4(10_000_000.0),
            origin_us: 0.0,
            reported_sample_count: samples.len() as u64,
            samples: samples.clone(),
            complete: true,
            timeout: false,
            integrity_reasons: Vec::new(),
            counters: HardwareCounters::default(),
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles: Vec::new(),
            gaps: Vec::new(),
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        };
        let meas = measure_sample_window(&cap, 0, 0, 6000);
        let csv = export_csv(&cap, 0, 6000, &meas);
        let data_rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
        assert!(data_rows.len() <= MAX_CSV_ROWS);
        // Every single row's word_hex must equal the genuine sample at that sample_index!
        for row in &data_rows {
            let cols: Vec<&str> = row.split(',').collect();
            let idx: usize = cols[0].parse().unwrap();
            let hex_val = u16::from_str_radix(cols[2].trim_start_matches("0x"), 16).unwrap();
            assert_eq!(hex_val, samples[idx] & 0xFF, "synthetic value at sample_index={idx}");
        }
        assert!(data_rows.last().unwrap().starts_with("5999,"), "must end at real final sample");
        assert!(data_rows.last().unwrap().contains(",0x00,0,"), "final sample 5999 must be 0x00");
        assert!(
            data_rows.iter().any(|r| r.contains(",0x01,1,")),
            "the bucket's selected differing sample must be emitted with its genuine value"
        );
    }

    #[test]
    fn csv_lossy_summary_cannot_guarantee_same_bucket_pulses_on_different_bits() {
        // 6000 rows with MAX_CSV_ROWS=5000 => bucket_size = ceil(6000/2500) = 3.
        // Bucket [0,3) has independent single-sample pulses on D0 (idx 1) and D1 (idx 2);
        // bucket [3000,3003) has independent pulses on D2 (idx 3001) and D3 (idx 3002).
        // The lossy display summary selects only ONE differing sample per bucket, so one
        // pulse in each bucket is provably omitted; this test pins that real limitation.
        let mut samples = vec![0u16; 6000];
        samples[1] = 0x01;
        samples[2] = 0x02;
        samples[3001] = 0x04;
        samples[3002] = 0x08;
        let cap = make_continuity_cap(samples.clone(), Vec::new());
        let meas = measure_sample_window(&cap, 0, 0, 6000);
        let csv = export_csv(&cap, 0, 6000, &meas);
        let data_rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
        assert!(data_rows.len() <= MAX_CSV_ROWS, "got {} rows", data_rows.len());
        // Every emitted row is a genuine sample with its real index and unmodified value.
        for row in &data_rows {
            let cols: Vec<&str> = row.split(',').collect();
            let idx: usize = cols[0].parse().unwrap();
            let hex_val = u16::from_str_radix(cols[2].trim_start_matches("0x"), 16).unwrap();
            assert_eq!(hex_val, samples[idx] & 0xFF, "synthetic value at sample_index={idx}");
        }
        // The higher-valued differing sample is kept; the other bit's short pulse is dropped.
        assert!(
            data_rows.iter().any(|r| r.starts_with("2,") && r.contains(",0x02,0,1,")),
            "selected D1 pulse must be emitted: {data_rows:?}"
        );
        assert!(
            !data_rows.iter().any(|r| r.starts_with("1,")),
            "D0 pulse is not guaranteed in the lossy summary"
        );
        assert!(
            data_rows.iter().any(|r| r.starts_with("3002,") && r.contains(",0x08,0,0,0,1,")),
            "selected D3 pulse must be emitted"
        );
        assert!(
            !data_rows.iter().any(|r| r.starts_with("3001,")),
            "D2 pulse is not guaranteed in the lossy summary"
        );
        assert!(data_rows.last().unwrap().starts_with("5999,"));
        assert!(csv.contains("# decimated=lossy_display_summary"));
        assert!(csv.contains("all_short_pulses_preserved=false"));
        assert!(csv.contains("Provable per-bit pulse retention requires paged raw samples"));
        assert!(!csv.contains("minmax_envelope"));
    }

    #[test]
    fn csv_lossy_summary_keeps_multiple_distinct_nonzero_word_values_genuinely() {
        // Bucket [300,303): 0x11 (first), 0x22, 0x44 => keeps 0x11 and 0x44, omits 0x22.
        // Bucket [600,603): 0x0F (first), 0x01, 0x03 => keeps 0x0F and 0x03, omits 0x01.
        // Bucket [900,903): 0x5A (first), 0xA5, 0x5A => keeps both distinct non-zero values.
        let mut samples = vec![0u16; 6000];
        samples[300] = 0x11;
        samples[301] = 0x22;
        samples[302] = 0x44;
        samples[600] = 0x0F;
        samples[601] = 0x01;
        samples[602] = 0x03;
        samples[900] = 0x5A;
        samples[901] = 0xA5;
        samples[902] = 0x5A;
        let cap = make_continuity_cap(samples.clone(), Vec::new());
        let meas = measure_sample_window(&cap, 0, 0, 6000);
        let csv = export_csv(&cap, 0, 6000, &meas);
        let data_rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
        assert!(data_rows.len() <= MAX_CSV_ROWS);
        for row in &data_rows {
            let cols: Vec<&str> = row.split(',').collect();
            let idx: usize = cols[0].parse().unwrap();
            let hex_val = u16::from_str_radix(cols[2].trim_start_matches("0x"), 16).unwrap();
            assert_eq!(hex_val, samples[idx] & 0xFF, "synthetic value at sample_index={idx}");
        }
        // Multiple distinct non-zero values survive with their genuine values.
        for expected in ["300,", "302,", "600,", "602,", "900,", "901,"] {
            assert!(
                data_rows.iter().any(|r| r.starts_with(expected)),
                "expected genuine sample row {expected}"
            );
        }
        assert!(data_rows.iter().any(|r| r.starts_with("302,") && r.contains(",0x44,")));
        assert!(data_rows.iter().any(|r| r.starts_with("602,") && r.contains(",0x03,")));
        assert!(data_rows.iter().any(|r| r.starts_with("900,") && r.contains(",0x5A,")));
        assert!(data_rows.iter().any(|r| r.starts_with("901,") && r.contains(",0xA5,")));
        // Values not selected as the bucket's single differing sample are omitted; the
        // export never fabricates OR/AND/summed values such as 0x66 or 0x13.
        assert!(!data_rows.iter().any(|r| r.starts_with("301,") || r.contains(",0x66,")));
        assert!(!data_rows.iter().any(|r| r.starts_with("601,") || r.contains(",0x13,")));
        assert!(!data_rows.iter().any(|r| r.contains(",0x22,") || r.contains(",0x01,")));
    }

    #[test]
    fn csv_lossy_summary_final_sample_cap_and_threshold_boundary() {
        // Build a capture whose final sample is a non-zero value distinct from its bucket.
        let mut samples = vec![0u16; 6000];
        samples[5997] = 0x01;
        samples[5998] = 0x01;
        samples[5999] = 0xA5;
        let cap = make_continuity_cap(samples.clone(), Vec::new());
        let meas = measure_sample_window(&cap, 0, 0, 6000);
        let csv = export_csv(&cap, 0, 6000, &meas);
        let data_rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
        assert!(data_rows.len() <= MAX_CSV_ROWS);
        let last = data_rows.last().unwrap();
        assert!(last.starts_with("5999,"), "final sample must be last: {last}");
        assert!(last.contains(",0xA5,"), "final sample value must be genuine: {last}");
        for row in &data_rows {
            let cols: Vec<&str> = row.split(',').collect();
            let idx: usize = cols[0].parse().unwrap();
            let hex_val = u16::from_str_radix(cols[2].trim_start_matches("0x"), 16).unwrap();
            assert_eq!(hex_val, samples[idx] & 0xFF);
        }

        // Strict row cap across spans above and below the 5000-row threshold.
        for span in [5000usize, 5001, 5002, 6000, 12_000, 250_000] {
            let mut samples = vec![0u16; span];
            if span > 0 {
                samples[span - 1] = 0xA5;
                if span > 10 {
                    samples[span / 2] = 0x3C;
                }
            }
            let cap = make_continuity_cap(samples, Vec::new());
            let meas = measure_sample_window(&cap, 0, 0, span);
            let csv = export_csv(&cap, 0, span, &meas);
            let rows: Vec<&str> = csv.lines().filter(|l| !l.starts_with('#')).skip(1).collect();
            assert!(rows.len() <= MAX_CSV_ROWS, "span={span} produced {} rows", rows.len());
            assert!(rows.last().unwrap().starts_with(&format!("{},", span - 1)));
            if span <= MAX_CSV_ROWS {
                assert_eq!(rows.len(), span, "non-decimated span must keep all rows");
                assert!(!csv.contains("lossy_display_summary"), "span={span} must not be lossy");
                assert!(!csv.contains("# decimated="), "span={span} must not be decimated");
            } else {
                assert!(csv.contains("# decimated=lossy_display_summary"), "span={span}");
                assert!(csv.contains("lossy display summary"), "span={span}");
                assert!(csv.contains("all_short_pulses_preserved=false"), "span={span}");
            }
        }
    }

    #[test]
    fn csv_lossy_summary_is_disclosed_in_visible_status_and_csv_comment() {
        // Decimated export (> 5000 rows): visible status + CSV comment must disclose lossiness.
        let cap = make_continuity_cap(vec![0u16; 6000], Vec::new());
        let state = la_with_capture(cap, 0, 6000);
        let mut state_mut = state;
        let csv = state_mut.logic_analyzer.as_mut().unwrap().export_current_csv();
        let status = state_mut
            .logic_analyzer
            .as_ref()
            .unwrap()
            .last_status
            .clone()
            .expect("visible last_status");
        assert!(status.contains("有损显示摘要"), "{status}");
        assert!(status.contains("lossy display summary"), "{status}");
        assert!(status.contains("不能保证保留每个通道的全部短脉冲"), "{status}");
        assert!(!status.contains("minmax_envelope"), "{status}");

        let els = render_la(state_mut, 1280.0, 820.0);
        let status_el = find_el(&els, "la-bottom-status").expect("visible bottom status element");
        let visible_status = status_el.text.as_deref().unwrap_or("");
        assert!(visible_status.contains("有损显示摘要"), "{visible_status}");
        assert!(visible_status.contains("lossy display summary"), "{visible_status}");
        assert!(visible_status.contains("不能保证保留每个通道的全部短脉冲"), "{visible_status}");
        assert!(has_text(&els, "有损显示摘要"));
        assert!(has_text(&els, "lossy display summary"));

        assert!(csv.contains("# decimated=lossy_display_summary,original_rows=6000,max_rows=5000,lossless=false,all_short_pulses_preserved=false"));
        assert!(csv.contains("# lossy_summary=lossy display summary: cannot guarantee preserving every short pulse on every channel"));
        assert!(csv.contains("paged raw samples or a safe lossless representation (not implemented in this preview)"));
        assert!(!csv.contains("minmax_envelope"));
        assert!(!csv.contains("glitch"));

        // Non-decimated export (<= 5000 rows): no lossy notice or decimated comment.
        let cap_ok = make_continuity_cap(vec![0u16; 5000], Vec::new());
        let mut state_ok = la_with_capture(cap_ok, 0, 5000);
        let csv_ok = state_ok.logic_analyzer.as_mut().unwrap().export_current_csv();
        let status_ok = state_ok
            .logic_analyzer
            .as_ref()
            .unwrap()
            .last_status
            .clone()
            .unwrap();
        assert!(status_ok.contains("CSV 就绪 (5000 行，内存)"), "{status_ok}");
        assert!(!status_ok.contains("有损"), "{status_ok}");
        assert!(!status_ok.contains("lossy"), "{status_ok}");
        assert!(!csv_ok.contains("lossy_display_summary"));
        assert!(!csv_ok.contains("# decimated="));
    }

    #[test]
    fn nonlossy_csv_export_status_geometry_stays_inside_bar_without_overlap() {
        // Non-lossy 5000-row export (no decimation): last_status is the plain CSV
        // confirmation, so none of the lossy stacking/marker rules apply. The wide bar
        // must still be fit-aware: range, edge stats, status and the four actions stay
        // fully visible inside the bar and pairwise non-overlapping from the 560px wide
        // threshold up past the narrow single-line boundary.
        let nonlossy_state = || {
            let cap = make_continuity_cap(vec![0u16; 5000], Vec::new());
            let mut state = la_with_capture(cap, 0, 5000);
            let csv = state.logic_analyzer.as_mut().unwrap().export_current_csv();
            assert!(!csv.contains("# decimated="), "5000 rows must not be decimated");
            assert!(!csv.contains("lossy_display_summary"));
            let status = state
                .logic_analyzer
                .as_ref()
                .unwrap()
                .last_status
                .clone()
                .expect("non-lossy export status");
            assert_eq!(status, "CSV 就绪 (5000 行，内存)");
            assert!(!status_reports_lossy_summary(&status), "{status}");
            state
        };
        let assert_fully_visible = |el: &rune::ElementInfo, ctx: &str| {
            for (axis, name) in ["x", "y", "width", "height"].iter().enumerate() {
                assert!(
                    (el.visible[axis] - el.rect[axis]).abs() <= 0.5,
                    "{ctx}: {:?} clipped on {name}: rect={:?} visible={:?}",
                    el.key,
                    el.rect,
                    el.visible
                );
            }
        };
        let displayed = |rt: &rune::Runtime<State>, key: &str, ctx: &str| -> String {
            rt.element_details(key)
                .and_then(|d| d.displayed_text().map(str::to_owned))
                .unwrap_or_else(|| panic!("{ctx}: missing drawn text for {key}"))
        };
        let action_keys = [
            "la-ch-cycle",
            "la-pin-meas",
            "la-export-csv",
            "la-copy-summary",
        ];
        for width in [559.0f32, 560.0, 600.0, 631.0, 632.0, 633.0, 699.5, 700.0, 700.5, 800.0] {
            let rt = render_la_rt(nonlossy_state(), width, 640.0);
            let els = rt.elements();
            let ctx = format!("non-lossy width={width}");
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            assert!(
                (pane.rect[2] - width).abs() < 0.5,
                "{ctx}: pane width={} does not hit threshold",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert!(rect_inside(bar, pane, 1.5), "{ctx}: bar outside pane");
            assert!(
                find_el(&els, "la-bottom-status-marker").is_none(),
                "{ctx}: non-lossy bar must not show the lossy compact marker"
            );

            let mut items: Vec<(&str, rune::ElementInfo)> = Vec::new();
            let range = find_el(&els, "la-bottom-range").expect("bottom range");
            assert_fully_visible(range, &format!("{ctx}: range"));
            assert!(
                rect_inside(range, bar, 0.5),
                "{ctx}: range outside bottom bar: {:?} vs {:?}",
                range.rect,
                bar.rect
            );
            assert!(
                range.rect[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range rect width {} is below the readable minimum {}",
                range.rect[2],
                BOTTOM_BAR_RANGE_MIN_W
            );
            assert!(
                range.visible[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range visible width {} is below the readable minimum {}",
                range.visible[2],
                BOTTOM_BAR_RANGE_MIN_W
            );
            let drawn_range = displayed(&rt, "la-bottom-range", &ctx);
            assert!(
                drawn_range.starts_with("D0 [0,5000)"),
                "{ctx}: drawn range lost channel/span: {drawn_range:?}"
            );
            items.push(("range", range.clone()));

            if pane.rect[2] < BOTTOM_BAR_NARROW_W {
                // Narrow chrome drops the edge stats and the long status text; only the
                // range and the four compact actions remain, and the lossy compact marker
                // is absent for a non-lossy export.
                assert!(
                    find_el(&els, "la-bottom-edge").is_none(),
                    "{ctx}: narrow bar must not draw edge stats"
                );
                assert!(
                    find_el(&els, "la-bottom-status").is_none(),
                    "{ctx}: narrow bar has no status text"
                );
            } else {
                let edge = find_el(&els, "la-bottom-edge").expect("wide edge stats");
                assert_fully_visible(edge, &format!("{ctx}: edge"));
                assert!(
                    rect_inside(edge, bar, 0.5),
                    "{ctx}: edge outside bottom bar: {:?} vs {:?}",
                    edge.rect,
                    bar.rect
                );
                assert!(!edge.text_cut, "{ctx}: edge stats must not be truncated");
                let drawn_edge = displayed(&rt, "la-bottom-edge", &ctx);
                assert!(!drawn_edge.is_empty(), "{ctx}: edge drawn text is empty");
                items.push(("edge", edge.clone()));

                let status = find_el(&els, "la-bottom-status").expect("wide status");
                assert_eq!(status.text.as_deref(), Some("CSV 就绪 (5000 行，内存)"));
                assert!(
                    !status.text_cut,
                    "{ctx}: non-lossy CSV status must stay fully drawn: rect={:?}",
                    status.rect
                );
                assert_fully_visible(status, &format!("{ctx}: status"));
                assert!(
                    rect_inside(status, bar, 0.5),
                    "{ctx}: status outside bottom bar: {:?} vs {:?}",
                    status.rect,
                    bar.rect
                );
                let drawn_status = displayed(&rt, "la-bottom-status", &ctx);
                assert_eq!(
                    drawn_status, "CSV 就绪 (5000 行，内存)",
                    "{ctx}: essential CSV feedback lost"
                );
                items.push(("status", status.clone()));
            }

            for key in action_keys {
                let button = find_el(&els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
                assert_fully_visible(button, &format!("{ctx}: {key}"));
                assert!(
                    rect_inside(button, bar, 0.5),
                    "{ctx}: {key} outside bottom bar: {:?} vs {:?}",
                    button.rect,
                    bar.rect
                );
                items.push((key, button.clone()));
            }
            for i in 0..items.len() {
                for j in (i + 1)..items.len() {
                    assert!(
                        !rects_overlap(&items[i].1, &items[j].1),
                        "{ctx}: {} {:?} overlaps {} {:?}",
                        items[i].0,
                        items[i].1.rect,
                        items[j].0,
                        items[j].1.rect
                    );
                }
            }
        }
    }

    /// Test double for the public `LogicDataSource` boundary: `reconnect()` returns the
    /// configured error, and `capture()` fails once `fail_capture` is set, so the real
    /// `LogicAnalyzerState::reconnect()` / `trigger_capture()` error paths can be exercised
    /// without hand-assigning `last_status`.
    struct ErrorPathLogicDataSource {
        inner: MockLogicDataSource,
        reconnect_error: Option<String>,
        capture_error: Option<String>,
        fail_capture: std::rc::Rc<std::cell::Cell<bool>>,
    }

    impl LogicDataSource for ErrorPathLogicDataSource {
        fn source_label(&self) -> &str {
            "ErrorPath 探针数据源"
        }

        fn is_mock(&self) -> bool {
            false
        }

        fn reconnect(&mut self) -> Result<(), String> {
            match &self.reconnect_error {
                Some(err) => Err(err.clone()),
                None => self.inner.reconnect(),
            }
        }

        fn capture(&mut self, req: &LogicCaptureRequest) -> Result<LogicCapture, String> {
            if self.fail_capture.get() {
                if let Some(err) = &self.capture_error {
                    return Err(err.clone());
                }
            }
            self.inner.capture(req)
        }
    }

    #[test]
    fn nonlossy_source_error_status_fits_without_overlap_and_exposes_help() {
        // Status strings from the replaceable data source boundary are arbitrary and
        // unbounded: `reconnect()` and a failed `trigger_capture()` copy the source's error
        // String into `last_status`. The wide non-lossy bar must measure the real status
        // width and stack instead of overlapping the edge stats or clipping the actions.
        let normal_error = "capture 失败: 无法打开 COM23，端口被占用";
        let long_error = format!("capture 失败: {}", "详细诊断信息".repeat(12));
        let action_keys = [
            "la-ch-cycle",
            "la-pin-meas",
            "la-export-csv",
            "la-copy-summary",
        ];
        let assert_fully_visible = |el: &rune::ElementInfo, ctx: &str| {
            for (axis, name) in ["x", "y", "width", "height"].iter().enumerate() {
                assert!(
                    (el.visible[axis] - el.rect[axis]).abs() <= 0.5,
                    "{ctx}: {:?} clipped on {name}: rect={:?} visible={:?}",
                    el.key,
                    el.rect,
                    el.visible
                );
            }
        };
        let displayed = |rt: &rune::Runtime<State>, key: &str, ctx: &str| -> String {
            rt.element_details(key)
                .and_then(|d| d.displayed_text().map(str::to_owned))
                .unwrap_or_else(|| panic!("{ctx}: missing drawn text for {key}"))
        };
        let reconnect_state = |error: &str| -> State {
            let source = ErrorPathLogicDataSource {
                inner: MockLogicDataSource::default(),
                reconnect_error: Some(error.to_string()),
                capture_error: None,
                fail_capture: std::rc::Rc::new(std::cell::Cell::new(false)),
            };
            let mut la = LogicAnalyzerState::from_source(Box::new(source), LogicWidth::Bits8);
            la.view_start_idx = 0;
            la.view_end_idx = la.capture.samples.len();
            la.cursor_a_idx = 0;
            la.cursor_b_idx = la.capture.samples.len();
            *la.meas_cache.borrow_mut() = None;
            assert!(la.reconnect().is_err(), "reconnect error must surface");
            assert_eq!(la.last_status.as_deref(), Some(error));
            let mut s = la_state(LogicWidth::Bits8);
            s.logic_analyzer = Some(la);
            s
        };
        let trigger_capture_state = |error: &str| -> State {
            let fail_capture = std::rc::Rc::new(std::cell::Cell::new(false));
            let source = ErrorPathLogicDataSource {
                inner: MockLogicDataSource::default(),
                reconnect_error: None,
                capture_error: Some(error.to_string()),
                fail_capture: fail_capture.clone(),
            };
            let mut la = LogicAnalyzerState::from_source(Box::new(source), LogicWidth::Bits8);
            la.view_start_idx = 0;
            la.view_end_idx = la.capture.samples.len();
            la.cursor_a_idx = 0;
            la.cursor_b_idx = la.capture.samples.len();
            *la.meas_cache.borrow_mut() = None;
            fail_capture.set(true);
            assert!(la.trigger_capture().is_err(), "capture error must surface");
            assert_eq!(la.last_status.as_deref(), Some(error));
            let mut s = la_state(LogicWidth::Bits8);
            s.logic_analyzer = Some(la);
            s
        };
        let assert_bar = |state: State,
                          width: f32,
                          expected_status: &str,
                          expect_cut: bool,
                          ctx: &str| {
            let rt = render_la_rt(state, width, 640.0);
            let els = rt.elements();
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            assert!(
                (pane.rect[2] - width).abs() < 0.5,
                "{ctx}: pane width={} does not hit {width}",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert!(rect_inside(bar, pane, 1.5), "{ctx}: bar outside pane");
            assert!(
                find_el(&els, "la-bottom-status-marker").is_none(),
                "{ctx}: non-lossy bar must not show the lossy compact marker"
            );

            let mut items: Vec<(&str, rune::ElementInfo)> = Vec::new();
            let range = find_el(&els, "la-bottom-range").expect("bottom range");
            assert_fully_visible(range, &format!("{ctx}: range"));
            assert!(
                rect_inside(range, bar, 0.5),
                "{ctx}: range outside bottom bar: {:?} vs {:?}",
                range.rect,
                bar.rect
            );
            assert!(
                range.visible[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range visible width {} is below the readable minimum {}",
                range.visible[2],
                BOTTOM_BAR_RANGE_MIN_W
            );
            let drawn_range = displayed(&rt, "la-bottom-range", ctx);
            assert!(
                drawn_range.starts_with("D0 [0,5000)"),
                "{ctx}: drawn range lost channel/span: {drawn_range:?}"
            );
            items.push(("range", range.clone()));

            let edge = find_el(&els, "la-bottom-edge").expect("wide edge stats");
            assert_fully_visible(edge, &format!("{ctx}: edge"));
            assert!(
                rect_inside(edge, bar, 0.5),
                "{ctx}: edge outside bottom bar: {:?} vs {:?}",
                edge.rect,
                bar.rect
            );
            assert!(!edge.text_cut, "{ctx}: edge stats must not be truncated");
            let drawn_edge = displayed(&rt, "la-bottom-edge", ctx);
            assert!(!drawn_edge.is_empty(), "{ctx}: edge drawn text is empty");
            items.push(("edge", edge.clone()));

            let status = find_el(&els, "la-bottom-status").expect("wide status");
            assert_eq!(status.text.as_deref(), Some(expected_status));
            assert_fully_visible(status, &format!("{ctx}: status"));
            assert!(
                rect_inside(status, bar, 0.5),
                "{ctx}: status outside bottom bar: {:?} vs {:?}",
                status.rect,
                bar.rect
            );
            assert!(
                status.rect[2] > 0.0 && status.visible[2] > 0.0,
                "{ctx}: status not visible: rect={:?} visible={:?}",
                status.rect,
                status.visible
            );
            let drawn_status = displayed(&rt, "la-bottom-status", ctx);
            assert_eq!(
                status.text_cut, expect_cut,
                "{ctx}: status text_cut={} expected {expect_cut}: rect={:?}",
                status.text_cut, status.rect
            );
            if expect_cut {
                let prefix = drawn_status.strip_suffix('…').unwrap_or_else(|| {
                    panic!("{ctx}: cut status must draw an elided prefix ending in …: {drawn_status:?}")
                });
                assert!(!prefix.is_empty(), "{ctx}: cut status drew only an ellipsis");
                assert!(
                    expected_status.starts_with(prefix),
                    "{ctx}: drawn status {drawn_status:?} is not a prefix of {expected_status:?}"
                );
                assert_eq!(
                    status.help.as_deref(),
                    Some(expected_status),
                    "{ctx}: truncated non-lossy status must expose its full text in help"
                );
            } else {
                assert_eq!(
                    drawn_status, expected_status,
                    "{ctx}: uncut status must draw its whole source"
                );
            }
            items.push(("status", status.clone()));

            let mut action_rects = Vec::new();
            for key in action_keys {
                let button = find_el(&els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
                assert_fully_visible(button, &format!("{ctx}: {key}"));
                assert!(
                    rect_inside(button, bar, 0.5),
                    "{ctx}: {key} outside bottom bar: {:?} vs {:?}",
                    button.rect,
                    bar.rect
                );
                action_rects.push((key, button.rect));
                items.push((key, button.clone()));
            }
            for i in 0..action_rects.len() {
                for j in (i + 1)..action_rects.len() {
                    let (ak, ar) = &action_rects[i];
                    let (bk, br) = &action_rects[j];
                    assert!(
                        ar[0] + ar[2] <= br[0] + 0.5 || br[0] + br[2] <= ar[0] + 0.5,
                        "{ctx}: actions overlap: {ak} {ar:?} vs {bk} {br:?}"
                    );
                }
            }
            // The measured action width used for fit decisions must equal the laid-out span
            // of the four wide action chips (the first chip starts at the group's left edge).
            let cycle = find_el(&els, "la-ch-cycle").expect("cycle action");
            let summary = find_el(&els, "la-copy-summary").expect("summary action");
            let action_span = summary.rect[0] + summary.rect[2] - cycle.rect[0];
            assert!(
                (action_span - bottom_wide_actions_width(0)).abs() <= 0.5,
                "{ctx}: measured action width {} does not match laid-out span {action_span}",
                bottom_wide_actions_width(0)
            );
            for i in 0..items.len() {
                for j in (i + 1)..items.len() {
                    assert!(
                        !rects_overlap(&items[i].1, &items[j].1),
                        "{ctx}: {} {:?} overlaps {} {:?}",
                        items[i].0,
                        items[i].1.rect,
                        items[j].0,
                        items[j].1.rect
                    );
                }
            }
        };

        // 700px with a common error and 800px/700px with a long diagnostic error, all via
        // the real LogicDataSource::reconnect() error path.
        assert_bar(
            reconnect_state(normal_error),
            700.0,
            normal_error,
            false,
            "reconnect normal error width=700",
        );
        assert_bar(
            reconnect_state(&long_error),
            800.0,
            &long_error,
            true,
            "reconnect long error width=800",
        );
        assert_bar(
            reconnect_state(&long_error),
            700.0,
            &long_error,
            true,
            "reconnect long error width=700",
        );
        // Stacked-range long errors truncate the status but must expose the full text via
        // help (same accessibility fallback as the lossy compact marker).
        for width in [560.0f32, 699.5] {
            assert_bar(
                reconnect_state(&long_error),
                width,
                &long_error,
                true,
                &format!("reconnect long error width={width}"),
            );
        }
        // The failed capture path (`trigger_capture()`) writes the same last_status.
        assert_bar(
            trigger_capture_state(normal_error),
            700.0,
            normal_error,
            false,
            "trigger_capture normal error width=700",
        );
        assert_bar(
            trigger_capture_state(&long_error),
            800.0,
            &long_error,
            true,
            "trigger_capture long error width=800",
        );
    }

    #[test]
    fn multiline_source_error_status_folds_to_one_line_and_keeps_bar_geometry() {
        // `LogicDataSource::reconnect()` / `trigger_capture()` return arbitrary `String`
        // errors, and `last_status` keeps them verbatim. Explicit CR/LF and Unicode line
        // separators must be folded before both width measurement and drawing: otherwise
        // Rune lays the status out as 2+ physical lines inside the fixed 36px bar and the
        // taller first line pushes the status and the four actions out of the bar's clip.
        let counterexample = "capture 失败:\n无法打开 COM23，端口被占用";
        let three_lines = "串口打开失败:\r\n无法配置 COM23\n端口被占用\u{2028}请关闭其他程序\u{2029}然后重试";
        let long_multiline = format!(
            "抓取失败:\n{}\n{}\r\n{}",
            "详细诊断信息".repeat(6),
            "请检查端口占用".repeat(4),
            "然后重试"
        );
        for raw in [counterexample, three_lines, long_multiline.as_str()] {
            assert!(
                raw.chars().any(|c| c == '\n' || c == '\r' || c == '\u{2028}' || c == '\u{2029}'),
                "fixture must contain explicit line breaks: {raw:?}"
            );
            let folded = sanitize_single_line(raw);
            assert!(
                !folded.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
                "folded status must be single-line safe: {folded:?}"
            );
            assert!(folded.contains(' '), "line breaks must fold to spaces: {folded:?}");
        }
        let reconnect_state = |error: &str| -> State {
            let source = ErrorPathLogicDataSource {
                inner: MockLogicDataSource::default(),
                reconnect_error: Some(error.to_string()),
                capture_error: None,
                fail_capture: std::rc::Rc::new(std::cell::Cell::new(false)),
            };
            let mut la = LogicAnalyzerState::from_source(Box::new(source), LogicWidth::Bits8);
            la.view_start_idx = 0;
            la.view_end_idx = la.capture.samples.len();
            la.cursor_a_idx = 0;
            la.cursor_b_idx = la.capture.samples.len();
            *la.meas_cache.borrow_mut() = None;
            assert!(la.reconnect().is_err(), "reconnect error must surface");
            assert_eq!(la.last_status.as_deref(), Some(error));
            let mut s = la_state(LogicWidth::Bits8);
            s.logic_analyzer = Some(la);
            s
        };
        let trigger_capture_state = |error: &str| -> State {
            let fail_capture = std::rc::Rc::new(std::cell::Cell::new(false));
            let source = ErrorPathLogicDataSource {
                inner: MockLogicDataSource::default(),
                reconnect_error: None,
                capture_error: Some(error.to_string()),
                fail_capture: fail_capture.clone(),
            };
            let mut la = LogicAnalyzerState::from_source(Box::new(source), LogicWidth::Bits8);
            la.view_start_idx = 0;
            la.view_end_idx = la.capture.samples.len();
            la.cursor_a_idx = 0;
            la.cursor_b_idx = la.capture.samples.len();
            *la.meas_cache.borrow_mut() = None;
            fail_capture.set(true);
            assert!(la.trigger_capture().is_err(), "capture error must surface");
            assert_eq!(la.last_status.as_deref(), Some(error));
            let mut s = la_state(LogicWidth::Bits8);
            s.logic_analyzer = Some(la);
            s
        };
        let action_keys = [
            "la-ch-cycle",
            "la-pin-meas",
            "la-export-csv",
            "la-copy-summary",
        ];
        let assert_fully_visible = |el: &rune::ElementInfo, ctx: &str| {
            for (axis, name) in ["x", "y", "width", "height"].iter().enumerate() {
                assert!(
                    (el.visible[axis] - el.rect[axis]).abs() <= 0.5,
                    "{ctx}: {:?} clipped on {name}: rect={:?} visible={:?}",
                    el.key,
                    el.rect,
                    el.visible
                );
            }
        };
        let displayed = |rt: &rune::Runtime<State>, key: &str, ctx: &str| -> String {
            rt.element_details(key)
                .and_then(|d| d.displayed_text().map(str::to_owned))
                .unwrap_or_else(|| panic!("{ctx}: missing drawn text for {key}"))
        };
        let assert_bar = |state: State, width: f32, raw_status: &str, ctx: &str| {
            let expected = sanitize_single_line(raw_status);
            let rt = render_la_rt(state, width, 640.0);
            let els = rt.elements();
            let pane = find_el(&els, "la-primary-pane").expect("pane");
            assert!(
                (pane.rect[2] - width).abs() < 0.5,
                "{ctx}: pane width={} does not hit {width}",
                pane.rect[2]
            );
            let bar = find_el(&els, "la-bottom-bar").expect("bottom bar");
            assert!(rect_inside(bar, pane, 1.5), "{ctx}: bar outside pane");
            assert!(
                (bar.rect[3] - BOTTOM_BAR_H).abs() < 0.5,
                "{ctx}: bar height={} expected {BOTTOM_BAR_H}",
                bar.rect[3]
            );
            assert!(
                find_el(&els, "la-bottom-status-marker").is_none(),
                "{ctx}: non-lossy bar must not show the lossy compact marker"
            );

            let mut items: Vec<(&str, rune::ElementInfo)> = Vec::new();
            let range = find_el(&els, "la-bottom-range").expect("bottom range");
            assert_fully_visible(range, &format!("{ctx}: range"));
            assert!(
                rect_inside(range, bar, 0.5),
                "{ctx}: range outside bottom bar: {:?} vs {:?}",
                range.rect,
                bar.rect
            );
            assert!(
                range.rect[2] >= BOTTOM_BAR_RANGE_MIN_W - 0.5,
                "{ctx}: range rect width {} is below the readable minimum {}",
                range.rect[2],
                BOTTOM_BAR_RANGE_MIN_W
            );
            let drawn_range = displayed(&rt, "la-bottom-range", ctx);
            assert!(
                drawn_range.starts_with("D0 [0,5000)"),
                "{ctx}: drawn range lost channel/span: {drawn_range:?}"
            );
            items.push(("range", range.clone()));

            let edge = find_el(&els, "la-bottom-edge").expect("wide edge stats");
            assert_fully_visible(edge, &format!("{ctx}: edge"));
            assert!(
                rect_inside(edge, bar, 0.5),
                "{ctx}: edge outside bottom bar: {:?} vs {:?}",
                edge.rect,
                bar.rect
            );
            assert!(!edge.text_cut, "{ctx}: edge stats must not be truncated");
            assert!(
                !displayed(&rt, "la-bottom-edge", ctx).is_empty(),
                "{ctx}: edge drawn text is empty"
            );
            items.push(("edge", edge.clone()));

            let status = find_el(&els, "la-bottom-status").expect("wide status");
            assert_eq!(
                status.text.as_deref(),
                Some(expected.as_str()),
                "{ctx}: status source must be the folded single-line text"
            );
            // Single-line contract: one line of 10.5-11px text is at most ~16px high;
            // explicit line breaks previously produced 26-28px tall two-line rects.
            assert!(
                status.rect[3] <= 16.0 && status.visible[3] <= 16.0,
                "{ctx}: status exceeds single-line height: rect={:?} visible={:?}",
                status.rect,
                status.visible
            );
            assert_fully_visible(&status, &format!("{ctx}: status"));
            assert!(
                rect_inside(&status, bar, 0.5),
                "{ctx}: status outside bottom bar: {:?} vs {:?}",
                status.rect,
                bar.rect
            );
            assert!(
                status.rect[2] > 0.0 && status.visible[2] > 0.0,
                "{ctx}: status not visible: rect={:?} visible={:?}",
                status.rect,
                status.visible
            );
            let drawn_status = displayed(&rt, "la-bottom-status", ctx);
            assert!(
                !drawn_status
                    .chars()
                    .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
                "{ctx}: drawn status must be flattened to one line: {drawn_status:?}"
            );
            if status.text_cut {
                let prefix = drawn_status.strip_suffix('…').unwrap_or_else(|| {
                    panic!("{ctx}: cut status must draw an elided prefix ending in …: {drawn_status:?}")
                });
                assert!(!prefix.is_empty(), "{ctx}: cut status drew only an ellipsis");
                assert!(
                    expected.starts_with(prefix),
                    "{ctx}: drawn status {drawn_status:?} is not a prefix of {expected:?}"
                );
                assert_ne!(drawn_status, expected, "{ctx}: cut status must not draw its whole source");
                assert_eq!(
                    status.help.as_deref(),
                    Some(expected.as_str()),
                    "{ctx}: truncated status must expose the folded full text in help"
                );
            } else {
                assert_eq!(
                    drawn_status, expected,
                    "{ctx}: uncut status must draw the whole folded source"
                );
                assert!(
                    status.help.is_none(),
                    "{ctx}: untruncated status must not carry help: {:?}",
                    status.help
                );
            }
            items.push(("status", status.clone()));

            for key in action_keys {
                let button = find_el(&els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
                assert_fully_visible(button, &format!("{ctx}: {key}"));
                assert!(
                    rect_inside(button, bar, 0.5),
                    "{ctx}: {key} outside bottom bar: {:?} vs {:?}",
                    button.rect,
                    bar.rect
                );
                items.push((key, button.clone()));
            }
            for i in 0..items.len() {
                for j in (i + 1)..items.len() {
                    assert!(
                        !rects_overlap(&items[i].1, &items[j].1),
                        "{ctx}: {} {:?} overlaps {} {:?}",
                        items[i].0,
                        items[i].1.rect,
                        items[j].0,
                        items[j].1.rect
                    );
                }
            }
        };

        for width in [560.0f32, 699.5, 700.0, 800.0] {
            assert_bar(
                reconnect_state(counterexample),
                width,
                counterexample,
                &format!("reconnect newline counterexample width={width}"),
            );
            assert_bar(
                trigger_capture_state(three_lines),
                width,
                three_lines,
                &format!("trigger_capture three-line error width={width}"),
            );
            assert_bar(
                reconnect_state(&long_multiline),
                width,
                &long_multiline,
                &format!("reconnect long multi-line error width={width}"),
            );
            assert_bar(
                trigger_capture_state(&long_multiline),
                width,
                &long_multiline,
                &format!("trigger_capture long multi-line error width={width}"),
            );
        }
    }

    #[test]
    fn multiline_lossy_status_folds_before_compact_marker_help() {
        // The lossy compact marker is constant text; its help carries the full status and
        // must also be folded to one line if a source-style status contains line breaks.
        let raw = format!("{LOSSY_STATUS_ZH} ({LOSSY_STATUS_EN})：第一行\n第二行\u{2028}第三行\u{2029}第四行");
        let expected = sanitize_single_line(&raw);
        assert!(raw.contains('\n') && raw.contains('\u{2028}') && raw.contains('\u{2029}'));
        assert!(
            !expected.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
            "folded status must be single-line safe: {expected:?}"
        );
        let state = || {
            let cap = make_continuity_cap(vec![0u16; 6000], Vec::new());
            let mut state = la_with_capture(cap, 0, 6000);
            state.logic_analyzer.as_mut().unwrap().last_status = Some(raw.clone());
            state
        };
        for (width, key) in [(500.0f32, "la-bottom-status"), (560.0, "la-bottom-status-marker")] {
            let rt = render_la_rt(state(), width, 640.0);
            let els = rt.elements();
            let ctx = format!("lossy newline status width={width}");
            let marker = find_el(&els, key).unwrap_or_else(|| panic!("{ctx}: missing {key}"));
            assert_eq!(marker.text.as_deref(), Some(LOSSY_STATUS_COMPACT), "{ctx}");
            assert_eq!(
                marker.help.as_deref(),
                Some(expected.as_str()),
                "{ctx}: compact marker help must be the folded full status"
            );
            let help = marker.help.as_deref().unwrap();
            assert!(
                !help.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')),
                "{ctx}: compact marker help must not contain line breaks: {help:?}"
            );
        }
    }

    #[test]
    fn measurement_matches_item326_pulse_avg_and_low_open_truncation() {
        let make_cap = |samples: Vec<u16>| LogicCapture {
            capture_id: 1,
            device_label: "Oracle".to_string(),
            width: LogicWidth::Bits8,
            mode: CaptureMode::Burst1MiB,
            clk_src: ClockSource::Tim4,
            rate: RateInfo::tim4(1_000_000.0),
            origin_us: 0.0,
            reported_sample_count: samples.len() as u64,
            samples,
            complete: true,
            timeout: false,
            integrity_reasons: Vec::new(),
            counters: HardwareCounters::default(),
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles: Vec::new(),
            gaps: Vec::new(),
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        };

        // Two complete high pulses of width 4 and 2 => avg 3.0 (kills P2-1!)
        let cap = make_cap(vec![0, 0, 1, 1, 1, 1, 0, 0, 1, 1, 0]);
        let m = measure_sample_window(&cap, 0, 0, 11);
        assert_eq!(m.pulse_high_avg_samples, Some(3.0));
        assert_eq!(m.pulse_low_avg_samples, Some(2.0));
        assert_eq!(m.period_avg_samples, Some(6.0));
        assert!(m.low_pulse_open_at_start);
        assert!(m.truncated_start);

        // Low-start with rising edge => truncated_start true (matches item 326)
        let cap2 = make_cap(vec![0, 0, 1, 1, 0]);
        let m2 = measure_sample_window(&cap2, 0, 0, 5);
        assert!(m2.low_pulse_open_at_start);
        assert!(m2.truncated_start);
        assert!(m2.truncated_end);

        // TIM4 calibrated==false, precise==true (matches item 326) & slow rate not exact (P3-2)
        let tim4 = RateInfo::tim4(1_000_000.0);
        assert!(!tim4.calibrated);
        assert!(tim4.precise);
        assert!(tim4.is_exact());
        let slow = RateInfo::external_calibrated(1.0e-7); // dt = 1e13 us > MAX_TIME_US
        assert!(!slow.is_exact());
        assert!(slow.dt_us().is_none());
    }

    #[test]
    fn measurement_cache_is_populated_by_render_and_datasource_is_mock_snapshot() {
        let la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        assert!(la.source_is_mock);
        assert!(!la.source.is_streaming());
        let _ = la.measurement();
        let c1 = la.meas_recompute_count.get();
        let _ = la.measurement();
        let c2 = la.meas_recompute_count.get();
        assert_eq!(c1, 1);
        assert_eq!(c2, 1, "consecutive measurement() calls must reuse cache (P2-3)");

        // Disconnected toggle_mode/cycle_clock sets pending recapture status (P3-3)
        let mut disc = LogicAnalyzerState::from_source(
            Box::new(MockLogicDataSource::default().with_disconnected()),
            LogicWidth::Bits8,
        );
        disc.toggle_mode();
        assert!(disc.last_status.as_deref().unwrap_or("").contains("待重抓"));
        disc.cycle_clock();
        assert!(disc.last_status.as_deref().unwrap_or("").contains("待重抓"));
    }

    #[test]
    fn kills_mesc2_channel_bits_ruler_cap_and_bubble_cap() {
        // 1) Ruler tick cap enforced (kills deleting MAX_RULER_TICKS)
        let ticks = build_ruler_ticks(0, 10_000, 1);
        assert_eq!(ticks.len(), MAX_RULER_TICKS);

        // 2) Bubble render cap enforced (kills deleting MAX_RENDERED_BUBBLES)
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits16);
        let mut bubbles = Vec::new();
        for ch in 0..16usize {
            for b in 0..8usize {
                bubbles.push(ProtocolBubble {
                    channel: ch,
                    start_idx: b * 500,
                    end_idx: b * 500 + 400,
                    label: format!("B{ch}_{b}"),
                });
            }
        }
        la.capture.decode_bubbles = bubbles;
        la.view_start_idx = 0;
        la.view_end_idx = 4000;
        let geom = compute_waveform_geometry(1600.0, 900.0, LogicWidth::Bits16);
        assert!(geom.row_h >= 22.0);
        let (_shape, _ticks, rendered_bubbles, _trunc) =
            build_waveform_shape(&la, geom, &tokens::dark());
        assert_eq!(rendered_bubbles.len(), MAX_RENDERED_BUBBLES);

        // 3) Rendering MUST distinguish channel bit1 from bit0 in BOTH step and envelope modes
        //    (kills bit0-only mutation!)
        let mut s_ch0 = LogicAnalyzerState::mock(LogicWidth::Bits8);
        let mut s_ch1 = LogicAnalyzerState::mock(LogicWidth::Bits8);
        s_ch0.capture.samples = vec![0b01; 100]; // D0=1, D1=0
        s_ch1.capture.samples = vec![0b10; 100]; // D0=0, D1=1
        s_ch0.view_start_idx = 0;
        s_ch0.view_end_idx = 100;
        s_ch1.view_start_idx = 0;
        s_ch1.view_end_idx = 100;
        let g_step = compute_waveform_geometry(600.0, 300.0, LogicWidth::Bits8);
        let (sh0, _, _, _) = build_waveform_shape(&s_ch0, g_step, &tokens::dark());
        let (sh1, _, _, _) = build_waveform_shape(&s_ch1, g_step, &tokens::dark());
        assert_ne!(format!("{sh0:?}"), format!("{sh1:?}"), "step trace must use channel bit");

        // Envelope mode (span=4000 over plot_w=482 => samples_per_px > 2.5)
        s_ch0.capture.samples = (0..4000).map(|i| if i % 2 == 0 { 0b01 } else { 0b00 }).collect();
        s_ch1.capture.samples = (0..4000).map(|i| if i % 2 == 0 { 0b10 } else { 0b00 }).collect();
        s_ch0.view_end_idx = 4000;
        s_ch1.view_end_idx = 4000;
        let (eh0, _, _, _) = build_waveform_shape(&s_ch0, g_step, &tokens::dark());
        let (eh1, _, _, _) = build_waveform_shape(&s_ch1, g_step, &tokens::dark());
        assert_ne!(format!("{eh0:?}"), format!("{eh1:?}"), "envelope must use channel bit");
    }

    #[test]
    fn waveform_shape_tracks_channel_bits_and_handles_large_origin_and_perf() {
        // Channel bit isolation: D0 != D1 in mock capture
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        let d0 = la.capture.samples.iter().map(|s| s & 1).collect::<Vec<_>>();
        let d1 = la.capture.samples.iter().map(|s| (s >> 1) & 1).collect::<Vec<_>>();
        assert_ne!(d0, d1);

        // Large origin formatting stays distinct across 1 us span
        let a = format_time_us_for_span(1.0e12, 1.0);
        let b = format_time_us_for_span(1.0e12 + 1.0, 1.0);
        assert_ne!(a, b);

        // Subnormal dt maps overflow to samples.len() (end index), not 0
        let mut sub = la.capture.clone();
        sub.rate = RateInfo::tim4(1.0e308); // dt ~ 1e-302, subnormal/overflow test
        let idx = sub.time_to_index(1.0);
        assert_eq!(idx, Some(sub.samples.len()));

        // Bounded bubbles
        let mut big_src = MockLogicDataSource::default().with_sample_count(200_000);
        let cap = big_src
            .capture(&LogicCaptureRequest {
                width: LogicWidth::Bits16,
                mode: CaptureMode::Burst1MiB,
                clock: ClockSource::Tim4,
                capture_seq: 1,
            })
            .unwrap();
        let t0 = std::time::Instant::now();
        la.capture = cap;
        la.view_start_idx = 0;
        la.view_end_idx = 200_000;
        let geom = compute_waveform_geometry(960.0, 560.0, LogicWidth::Bits16);
        let (_shape, ticks, _bubbles, _trunc) = build_waveform_shape(&la, geom, &tokens::dark());
        let elapsed_ms = t0.elapsed().as_millis();
        assert!(ticks.len() <= MAX_RULER_TICKS);
        assert!(elapsed_ms < 250, "200k 16ch single-pass shape build too slow: {elapsed_ms}ms");
    }

    fn make_continuity_cap(samples: Vec<u16>, gaps: Vec<CaptureGap>) -> LogicCapture {
        make_continuity_cap_full(samples, gaps, HardwareCounters::default())
    }

    fn make_continuity_cap_full(
        samples: Vec<u16>,
        gaps: Vec<CaptureGap>,
        counters: HardwareCounters,
    ) -> LogicCapture {
        LogicCapture {
            capture_id: 1,
            device_label: "Continuity Oracle".to_string(),
            width: LogicWidth::Bits8,
            mode: CaptureMode::Burst1MiB,
            clk_src: ClockSource::Tim4,
            rate: RateInfo::tim4(1_000_000.0),
            origin_us: 0.0,
            reported_sample_count: samples.len() as u64,
            samples,
            complete: true,
            timeout: false,
            integrity_reasons: Vec::new(),
            counters,
            connection: ConnectionState::Ready,
            channel_names: DEFAULT_CHANNEL_NAMES.iter().map(|s| (*s).to_string()).collect(),
            decode_bubbles: Vec::new(),
            gaps,
            unknown_gap_reason: None,
            seq_gaps_located: false,
            dropped_bytes_located: false,
            ovr_located: false,
            seq_gap_coverage: None,
            dropped_byte_coverage: None,
            ovr_coverage: None,
        }
    }

    fn period_segments_capture() -> LogicCapture {
        let mut samples = Vec::new();
        for i in 0..10usize {
            samples.push(if i % 2 == 0 { 1 } else { 0 });
        }
        for i in 0..20usize {
            samples.push(if i % 9 < 4 { 1 } else { 0 });
        }
        for i in 0..10usize {
            samples.push(if i % 2 == 0 { 1 } else { 0 });
        }
        make_continuity_cap(
            samples,
            vec![
                CaptureGap::boundary(10, "seq-gap"),
                CaptureGap::boundary(30, "bad-frame"),
            ],
        )
    }

    fn la_with_capture(cap: LogicCapture, a: usize, b: usize) -> State {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        let len = la.capture.samples.len();
        la.view_start_idx = 0;
        la.view_end_idx = len;
        la.cursor_a_idx = a.min(len);
        la.cursor_b_idx = b.min(len);
        la.measure_channel = 0;
        *la.meas_cache.borrow_mut() = None;
        let mut s = la_state(LogicWidth::Bits8);
        s.logic_analyzer = Some(la);
        s
    }

    #[test]
    fn capture_continuity_locates_segments_and_marks_unknown_gap_positions() {
        let mut cap = make_continuity_cap(
            vec![0u16; 20],
            vec![
                CaptureGap::boundary(5, "seq-gap"),
                CaptureGap::excluded_range(12, 14, 14, "bad-frame"),
            ],
        );
        cap.normalize_gaps();
        assert_eq!(cap.unknown_gap_position_reason(), None);
        match cap.continuity() {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 0, end: 5 },
                        SampleSegment { start: 5, end: 12 },
                        SampleSegment { start: 14, end: 20 },
                    ]
                );
                assert_eq!(gap_ranges.len(), 2);
                assert!(crosses_gap);
                assert_eq!(gap_ranges[0].reason(), "seq-gap");
                assert_eq!(
                    (gap_ranges[1].start_sample, gap_ranges[1].end_sample),
                    (12, 14)
                );
            }
            other => panic!("expected known continuity, got {other:?}"),
        }
        assert_eq!(cap.continuous_segments().unwrap().len(), 3);

        // A break exactly at a window boundary does not split/taint the window.
        match cap.continuity_in(0, 5) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert_eq!(segments, vec![SampleSegment { start: 0, end: 5 }]);
                assert!(gap_ranges.is_empty());
                assert!(!crosses_gap);
            }
            other => panic!("expected continuous window, got {other:?}"),
        }
        match cap.continuity_in(5, 12) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert_eq!(segments, vec![SampleSegment { start: 5, end: 12 }]);
                assert!(!crosses_gap);
            }
            other => panic!("expected continuous window, got {other:?}"),
        }
        // Interior breakpoint plus excluded range split the window.
        match cap.continuity_in(2, 10) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 2, end: 5 },
                        SampleSegment { start: 5, end: 10 },
                    ]
                );
                assert!(crosses_gap);
            }
            other => panic!("expected segmented window, got {other:?}"),
        }
        match cap.continuity_in(10, 16) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 10, end: 12 },
                        SampleSegment { start: 14, end: 16 },
                    ]
                );
                assert_eq!(gap_ranges.len(), 1);
                assert!(crosses_gap);
            }
            other => panic!("expected excluded-range segmentation, got {other:?}"),
        }

        // taint_to_end (break-table overflow sentinel) excludes the whole suffix.
        let taint = make_continuity_cap(
            vec![0u16; 20],
            vec![CaptureGap::taint_to_end(8, "break-table-overflow")],
        );
        match taint.continuity() {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert_eq!(segments, vec![SampleSegment { start: 0, end: 8 }]);
                assert_eq!(gap_ranges.len(), 1);
                assert!(gap_ranges[0].taint_to_end);
                assert!(crosses_gap);
            }
            other => panic!("expected tainted continuity, got {other:?}"),
        }
        match taint.continuity_in(10, 15) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(segments.is_empty());
                assert_eq!(gap_ranges.len(), 1);
                assert_eq!(gap_ranges[0].end_sample, 15);
                assert!(crosses_gap);
            }
            other => panic!("expected tainted window, got {other:?}"),
        }
        let tm = measure_sample_window(&taint, 0, 10, 15);
        assert_eq!(
            tm.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 1,
                segment_count: 0,
            }
        );
        assert_eq!(tm.reliability, MeasurementReliability::Unmeasurable);
        assert!(tm.segments.is_empty());
        assert!(tm
            .unreliable_reasons
            .contains(&"no-continuous-segment".to_string()));
        assert!(tm.incomplete_reasons.contains(&"break-table-overflow".to_string()));

        // Derived unknown gap positions from seq_gaps without offsets.
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 2;
        let mut unknown = make_continuity_cap_full(vec![0u16; 12], Vec::new(), counters);
        assert!(unknown
            .unknown_gap_position_reason()
            .unwrap()
            .contains("seq_gaps=2"));
        assert!(matches!(
            unknown.continuity(),
            CaptureContinuity::UnknownGapPositions { .. }
        ));
        assert!(unknown.continuous_segments().is_err());
        unknown.normalize_gaps();
        // Derived unreconciled state is computed dynamically and never
        // materialized into the explicit `unknown_gap_reason` field.
        assert!(unknown.unknown_gap_reason.is_none());
        assert!(unknown
            .unknown_gap_position_reason()
            .unwrap()
            .contains("seq_gaps=2"));

        // Explicit unknown marker wins (fail-closed) even when known gaps exist.
        let mut explicit =
            make_continuity_cap(vec![0u16; 12], vec![CaptureGap::boundary(4, "seq-gap")]);
        explicit.unknown_gap_reason = Some("缺口位置丢失".to_string());
        match explicit.continuity() {
            CaptureContinuity::UnknownGapPositions { reason } => {
                assert!(reason.contains("缺口位置丢失"));
            }
            other => panic!("explicit unknown gap must win, got {other:?}"),
        }
    }

    #[test]
    fn known_gaps_measure_per_continuous_segment_without_splicing_periods_or_edges() {
        let cap = period_segments_capture();
        let m = measure_sample_window(&cap, 0, 0, 40);
        assert_eq!(m.sample_count, 40);
        assert_eq!(m.samples_scanned, 40);
        assert_eq!(m.gap_count, 2);
        assert_eq!(m.segment_count, 3);
        assert_eq!(
            m.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 2,
                segment_count: 3,
            }
        );
        assert_eq!(m.reliability, MeasurementReliability::Limited);
        assert!(!m.reliable);
        assert!(m.unreliable_reasons.contains(&"known-gap".to_string()));
        assert!(!m.unreliable_reasons.contains(&"short-segment".to_string()));
        assert!(m.dt_us.is_none());
        assert_eq!(m.inv_dt_label, "—");
        assert!(m.original_span_samples.is_none());
        assert!(m.period_avg_samples.is_none());
        assert!(m.signal_freq_label.is_none());
        assert!(m.period_duty_pct.is_none());
        assert!(m.pulse_high_avg_samples.is_none());
        assert!(m.pulse_low_avg_samples.is_none());
        assert_eq!(m.segments.len(), 3);
        let means: Vec<Option<f64>> = m.segments.iter().map(|s| s.period_avg_samples).collect();
        assert_eq!(
            means,
            vec![Some(2.0), Some(9.0), Some(2.0)],
            "true periods [2,9,2] must never be spliced into [2,3,2]"
        );
        let mins: Vec<usize> = m
            .segments
            .iter()
            .map(|s| s.period_min_samples.unwrap())
            .collect();
        let maxs: Vec<usize> = m
            .segments
            .iter()
            .map(|s| s.period_max_samples.unwrap())
            .collect();
        let firsts: Vec<usize> = m
            .segments
            .iter()
            .map(|s| s.period_first_samples.unwrap())
            .collect();
        assert_eq!(mins, vec![2, 9, 2]);
        assert_eq!(maxs, vec![2, 9, 2]);
        assert_eq!(firsts, vec![2, 9, 2]);
        assert!(m.segments.iter().all(|s| !s.short && s.reliable));
        assert_eq!(
            m.segments.iter().map(|s| s.duration_us).collect::<Vec<_>>(),
            vec![Some(10.0), Some(20.0), Some(10.0)]
        );
        assert_eq!(m.segments[0].signal_freq_label.as_deref(), Some("500.00 kHz"));
        assert_eq!(
            m.segments[1].signal_freq_label.as_deref(),
            Some("111.11 kHz")
        );
        assert_eq!(m.segments[2].signal_freq_label.as_deref(), Some("500.00 kHz"));
        assert_eq!(m.rising_edges, 10);
        assert_eq!(m.falling_edges, 12);
        assert!(m.incomplete_reasons.contains(&"seq-gap".to_string()));
        assert!(m.incomplete_reasons.contains(&"bad-frame".to_string()));
        // Known gaps now also surface globally (capture is not "Complete"), while
        // local segments remain measurable.
        assert!(m.global_reasons.contains(&"seq-gap".to_string()));
        assert!(m.global_reasons.contains(&"bad-frame".to_string()));

        // Negative control: concatenating the same samples without gap metadata
        // fabricates a boundary rising edge (low -> high across segment A -> B).
        let mut naive = cap.clone();
        naive.gaps.clear();
        naive.unknown_gap_reason = None;
        let nm = measure_sample_window(&naive, 0, 0, 40);
        assert_eq!(nm.rising_edges, 11);
        assert_eq!(nm.segments[0].period_min_samples, Some(2));
        assert_eq!(nm.segments[0].period_max_samples, Some(9));
        assert!(
            (nm.segments[0].period_avg_samples.unwrap() - 3.6).abs() < 1e-9,
            "naive splice mixes periods across boundaries: {:?}",
            nm.segments[0].period_avg_samples
        );

        // Boundary level change high -> low must not synthesize a falling edge.
        let cap2 = make_continuity_cap(
            vec![0, 0, 0, 1, 0, 0, 0, 0],
            vec![CaptureGap::boundary(4, "seq-gap")],
        );
        let m2 = measure_sample_window(&cap2, 0, 0, 8);
        assert_eq!(m2.rising_edges, 1);
        assert_eq!(m2.falling_edges, 0);
        assert_eq!(m2.segments.len(), 2);
        assert_eq!(m2.segments[0].rising_edges, 1);
        assert_eq!(m2.segments[0].falling_edges, 0);
        assert!(m2.segments[0].truncated_end);
        assert_eq!(m2.segments[1].rising_edges, 0);
        assert_eq!(m2.segments[1].falling_edges, 0);
        assert!(m2.high_pulse_open_at_segment_boundary);
        assert!(m2.low_pulse_open_at_segment_boundary);
        let mut naive2 = cap2.clone();
        naive2.gaps.clear();
        naive2.unknown_gap_reason = None;
        let nm2 = measure_sample_window(&naive2, 0, 0, 8);
        assert_eq!(
            nm2.falling_edges, 1,
            "naive concatenation fabricates a boundary falling edge"
        );
    }

    #[test]
    fn unknown_gap_positions_fail_closed_and_preserve_global_anomaly_reasons() {
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 2;
        let cap = make_continuity_cap_full(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            Vec::new(),
            counters,
        );
        let m = measure_sample_window(&cap, 0, 0, 10);
        assert!(matches!(
            m.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(m.reliability, MeasurementReliability::Unmeasurable);
        assert!(!m.reliable);
        assert_eq!(m.unreliable_reasons, vec!["unknown-gap".to_string()]);
        assert_eq!(m.samples_scanned, 0);
        assert_eq!(m.segment_count, 0);
        assert!(m.segments.is_empty());
        assert_eq!(m.rising_edges, 0);
        assert_eq!(m.falling_edges, 0);
        assert_eq!(m.high_count, 0);
        assert!(m.duty_pct.is_none());
        assert!(m.period_avg_samples.is_none());
        assert!(m.signal_freq_label.is_none());
        assert!(m.dt_us.is_none());
        assert!(m.original_span_samples.is_none());
        assert!(m.global_reasons.iter().any(|r| r.contains("seq_gaps=2")));
        assert!(m.incomplete_reasons.iter().any(|r| r.contains("seq_gaps=2")));
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("位置未知")));

        // Explicit unknown marker without counters also fails closed.
        let mut explicit = make_continuity_cap(vec![1, 0, 1, 0, 1, 0, 1, 0], Vec::new());
        explicit.unknown_gap_reason = Some("序号缺口位置丢失".to_string());
        let me = measure_sample_window(&explicit, 0, 0, 8);
        assert!(matches!(
            me.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(me.reliability, MeasurementReliability::Unmeasurable);
        assert!(me
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("序号缺口位置丢失")));

        // Hardware overflow / stream drop counters without break offsets also
        // fail closed instead of claiming continuous measurement.
        let mut ovr_counters = HardwareCounters::default();
        ovr_counters.ovr = 1;
        let ovr_cap = make_continuity_cap_full(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            Vec::new(),
            ovr_counters,
        );
        let mo = measure_sample_window(&ovr_cap, 0, 0, 10);
        assert!(matches!(
            mo.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(mo.reliability, MeasurementReliability::Unmeasurable);
        assert!(mo.global_reasons.iter().any(|r| r.contains("ovr=1")));
        assert!(mo.incomplete_reasons.iter().any(|r| r.contains("ovr=1")));
        assert!(mo.incomplete_reasons.iter().any(|r| r.contains("位置未知")));
        assert!(ovr_cap
            .unknown_gap_position_reason()
            .unwrap()
            .contains("ovr=1"));

        let mut drop_counters = HardwareCounters::default();
        drop_counters.dropped_bytes = 4;
        let drop_cap = make_continuity_cap_full(
            vec![1, 0, 1, 0, 1, 0, 1, 0],
            Vec::new(),
            drop_counters,
        );
        let mdrop = measure_sample_window(&drop_cap, 0, 0, 8);
        assert!(matches!(
            mdrop.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(mdrop.reliability, MeasurementReliability::Unmeasurable);
        assert!(mdrop
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("dropped=4 B")));

        // Offscreen bottom bar: explicit unknown/unmeasurable, no Δt/f numbers.
        let state = la_with_capture(cap.clone(), 0, 10);
        let els = render_la(state, 1280.0, 820.0);
        assert!(has_text(&els, "缺口位置未知"));
        assert!(has_text(&els, "不可测量"));
        assert!(has_text(&els, "全局异常"));
        assert!(!has_text(&els, "Δt="));
        assert!(!has_text(&els, "f≈"));

        // Bookmark/summary/CSV do not fabricate a concatenated Δt.
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        la.cursor_a_idx = 0;
        la.cursor_b_idx = 10;
        *la.meas_cache.borrow_mut() = None;
        la.pin_measurement();
        let fact = &la.op_logs.last().unwrap().fact;
        assert!(fact.contains("缺口位置未知"));
        assert!(fact.contains("不可测量"));
        assert!(!fact.contains("Δt="));
        let summary = la.summary_text();
        assert!(summary.contains("unknown_gap_positions"));
        assert!(summary.contains("seq_gaps=2"));
        let csv = la.export_current_csv();
        assert!(csv.contains("# continuity=unknown-gap-position,reliability=unmeasurable"));
        assert!(csv.contains("dt_us=unavailable"));
        assert!(csv.contains("original_span_samples=unavailable"));
    }

    #[test]
    fn short_segments_cross_gap_windows_and_original_time_span_are_limited() {
        // Short-only segments (each 2 samples) separated by known gaps.
        let samples: Vec<u16> = (0..12).map(|i| if i % 2 == 0 { 1 } else { 0 }).collect();
        let gaps = vec![
            CaptureGap::boundary(2, "seq-gap"),
            CaptureGap::boundary(4, "seq-gap"),
            CaptureGap::boundary(6, "seq-gap"),
            CaptureGap::boundary(8, "seq-gap"),
            CaptureGap::boundary(10, "seq-gap"),
        ];
        let cap = make_continuity_cap(samples, gaps);
        let m = measure_sample_window(&cap, 0, 0, 12);
        assert_eq!(
            m.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 5,
                segment_count: 6,
            }
        );
        assert_eq!(m.reliability, MeasurementReliability::Limited);
        assert!(!m.reliable);
        assert!(m.unreliable_reasons.contains(&"known-gap".to_string()));
        assert!(m.unreliable_reasons.contains(&"short-segment".to_string()));
        assert_eq!(m.samples_scanned, 12);
        assert_eq!(m.segments.len(), 6);
        assert!(m.segments.iter().all(|seg| seg.short && !seg.reliable));
        assert!(m.segments.iter().all(|seg| seg.sample_count == 2));
        assert!(m.incomplete_reasons.contains(&"seq-gap".to_string()));

        let state = la_with_capture(cap, 0, 12);
        let els = render_la(state, 1280.0, 820.0);
        assert!(has_text(&els, "跨缺口"));
        assert!(has_text(&els, "6段"));
        assert!(has_text(&els, "短段"));
        assert!(has_text(&els, "不可靠"));
        assert!(has_text(&els, "Δt未知"));
        assert!(!has_text(&els, "Δt="));
        assert!(!has_text(&els, "f≈"));

        // Cross-gap window vs windows strictly inside a segment: original time span.
        let cap2 = make_continuity_cap(
            (0..20)
                .map(|i| if i % 4 >= 2 { 1 } else { 0 })
                .collect(),
            vec![CaptureGap::boundary(8, "seq-gap")],
        );
        let inside_first = measure_sample_window(&cap2, 0, 2, 6);
        assert_eq!(inside_first.continuity, MeasurementContinuity::Continuous);
        assert_eq!(inside_first.reliability, MeasurementReliability::Reliable);
        assert!(inside_first.reliable);
        assert_eq!(inside_first.dt_us, Some(4.0)); // 4 samples @ 1 MHz, not concatenated gap span
        assert_eq!(inside_first.original_span_samples, Some(4));
        assert_eq!(inside_first.segments.len(), 1);
        assert_eq!(inside_first.segments[0].duration_us, Some(4.0));
        assert_eq!(inside_first.inv_dt_label, "250.00 kHz");

        let inside_second = measure_sample_window(&cap2, 0, 10, 14);
        assert_eq!(inside_second.continuity, MeasurementContinuity::Continuous);
        assert!(inside_second.reliable);
        assert_eq!(inside_second.dt_us, Some(4.0));
        assert_eq!(inside_second.original_span_samples, Some(4));

        // A window starting exactly at the break boundary is continuous (post-gap).
        let after_boundary = measure_sample_window(&cap2, 0, 8, 12);
        assert_eq!(after_boundary.continuity, MeasurementContinuity::Continuous);
        assert!(after_boundary.reliable);
        assert_eq!(after_boundary.dt_us, Some(4.0));
        assert_eq!(after_boundary.original_span_samples, Some(4));

        let cross = measure_sample_window(&cap2, 0, 6, 10);
        assert_eq!(
            cross.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 1,
                segment_count: 2,
            }
        );
        assert_eq!(cross.reliability, MeasurementReliability::Limited);
        assert!(!cross.reliable);
        assert!(
            cross.dt_us.is_none(),
            "cross-gap Δt must not use concatenated indices as original span"
        );
        assert_eq!(cross.inv_dt_label, "—");
        assert!(cross.original_span_samples.is_none());
        assert_eq!(cross.samples_scanned, 4);
        assert_eq!(cross.sample_count, 4);
        assert_eq!(cross.segments.len(), 2);
        assert_eq!(
            (cross.segments[0].start, cross.segments[0].end),
            (6, 8)
        );
        assert_eq!(
            (cross.segments[1].start, cross.segments[1].end),
            (8, 10)
        );
        assert_eq!(cross.segments[0].duration_us, Some(2.0));
        assert_eq!(cross.segments[1].duration_us, Some(2.0));
        assert_eq!(cross.rising_edges, 0);
        assert_eq!(cross.falling_edges, 0);
        assert!(cross.high_pulse_open_at_segment_boundary);
        assert!(cross.low_pulse_open_at_segment_boundary);
        assert!(cross.unreliable_reasons.contains(&"short-segment".to_string()));

        // Long segments on both sides of a gap: not short, still limited/segmented.
        let cross_long = measure_sample_window(&cap2, 0, 4, 12);
        assert_eq!(
            cross_long.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 1,
                segment_count: 2,
            }
        );
        assert!(!cross_long
            .unreliable_reasons
            .contains(&"short-segment".to_string()));
        assert_eq!(cross_long.segments.len(), 2);
        assert!(cross_long.segments.iter().all(|seg| !seg.short && seg.reliable));
        assert!(cross_long.dt_us.is_none());
        assert_eq!(cross_long.samples_scanned, 8);

        // Mixed long/short segments: each segment carries its own reliability and
        // any short segment marks the window-level limitation too.
        let mixed_cap = make_continuity_cap(
            (0..12).map(|i| if i % 2 == 0 { 1 } else { 0 }).collect(),
            vec![
                CaptureGap::boundary(6, "seq-gap"),
                CaptureGap::boundary(8, "seq-gap"),
            ],
        );
        let mixed = measure_sample_window(&mixed_cap, 0, 0, 12);
        assert_eq!(
            mixed.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 2,
                segment_count: 3,
            }
        );
        assert!(mixed.unreliable_reasons.contains(&"known-gap".to_string()));
        assert!(mixed.unreliable_reasons.contains(&"short-segment".to_string()));
        assert_eq!(mixed.samples_scanned, 12);
        assert_eq!(
            mixed.segments.iter().map(|seg| seg.sample_count).collect::<Vec<_>>(),
            vec![6, 2, 4]
        );
        assert_eq!(
            mixed.segments.iter().map(|seg| seg.short).collect::<Vec<_>>(),
            vec![false, true, false]
        );
        assert_eq!(
            mixed.segments.iter().map(|seg| seg.reliable).collect::<Vec<_>>(),
            vec![true, false, true]
        );
        assert_eq!(mixed.rising_edges, 3);
        assert_eq!(mixed.falling_edges, 6);
        assert!(mixed.dt_us.is_none());
        assert!(mixed.period_avg_samples.is_none());
        assert!(mixed.signal_freq_label.is_none());
        let mixed_state = la_with_capture(mixed_cap, 0, 12);
        let mixed_els = render_la(mixed_state, 1280.0, 820.0);
        assert!(has_text(&mixed_els, "跨缺口"));
        assert!(has_text(&mixed_els, "3段"));
        assert!(has_text(&mixed_els, "短段"));
        assert!(!has_text(&mixed_els, "Δt="));
        assert!(!has_text(&mixed_els, "f≈"));

        // Single continuous window shorter than MIN_RELIABLE_SEGMENT_SAMPLES.
        let short_window = measure_sample_window(&cap2, 0, 0, 2);
        assert_eq!(short_window.continuity, MeasurementContinuity::Continuous);
        assert_eq!(short_window.reliability, MeasurementReliability::Limited);
        assert_eq!(
            short_window.unreliable_reasons,
            vec!["short-segment".to_string()]
        );
        assert_eq!(short_window.dt_us, Some(2.0));
        let short_state = la_with_capture(cap2, 0, 2);
        let short_els = render_la(short_state, 1280.0, 820.0);
        assert!(has_text(&short_els, "短段·不可靠"));
        assert!(has_text(&short_els, "Δt="));
    }

    #[test]
    fn bottom_bar_reports_continuous_reliable_and_segmented_unreliable_semantics() {
        // Positive: default mock capture is continuous and reliable.
        let default_state = la_state(LogicWidth::Bits8);
        let els = render_la(default_state, 1280.0, 820.0);
        assert!(has_text(&els, "Δt="));
        assert!(has_text(&els, "f≈"));
        assert!(!has_text(&els, "不可靠"));
        assert!(!has_text(&els, "跨缺口"));
        assert!(!has_text(&els, "缺口位置未知"));

        // Segmented state: bottom shows cross-gap semantics, never Δt/f.
        let cap = period_segments_capture();
        let state = la_with_capture(cap.clone(), 0, 40);
        let els = render_la(state, 1280.0, 820.0);
        let bottom = find_el(&els, "la-bottom-bar").expect("bottom bar");
        assert!((bottom.rect[3] - BOTTOM_BAR_H).abs() < 0.5);
        assert!(has_text(&els, "跨缺口"));
        assert!(has_text(&els, "3段"));
        assert!(has_text(&els, "Δt未知"));
        assert!(has_text(&els, "不可靠"));
        assert!(has_text(&els, "分段"));
        assert!(!has_text(&els, "Δt="));
        assert!(!has_text(&els, "f≈"));
        assert!(!has_text(&els, "缺口位置未知"));
        // Per-segment edge counts appear in the bottom bar in segment order.
        assert!(has_text(&els, "↑4↓5 ↑2↓2 ↑4↓5"));

        // Summary/CSV/bookmark preserve segmentation and lack fake Δt.
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        la.cursor_a_idx = 0;
        la.cursor_b_idx = 40;
        *la.meas_cache.borrow_mut() = None;
        let summary = la.summary_text();
        assert!(summary.contains("known_gap; gaps=2,segments=3"));
        assert!(summary.contains("reliability=unreliable"));
        assert!(summary.contains("reasons=seq-gap;bad-frame"));
        la.pin_measurement();
        let fact = &la.op_logs.last().unwrap().fact;
        assert!(fact.contains("跨缺口·3段·Δt未知·不可靠"));
        assert!(!fact.contains("Δt="));
        let csv = la.export_current_csv();
        assert!(csv.contains(
            "# continuity=segmented,reliability=limited,reliable=false,segments=3,gaps=2"
        ));
        assert!(csv.contains("dt_us=unavailable"));
        assert!(csv.contains("original_span_samples=unavailable"));
        assert!(!csv.contains("signal_freq=500.00 kHz"));
    }

    fn ruler_labels_for(cap: LogicCapture) -> Vec<String> {
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        let len = la.capture.samples.len();
        la.view_start_idx = 0;
        la.view_end_idx = len;
        let geom = compute_waveform_geometry(960.0, 400.0, LogicWidth::Bits8);
        let (_shape, labels, _overlays, _trunc) =
            build_waveform_shape(&la, geom, &tokens::dark());
        labels.into_iter().map(|(_, label)| label).collect()
    }

    #[test]
    fn p1_1_absolute_time_axis_fails_closed_on_gaps_unknown_and_taint() {
        // Continuous exact-rate capture: absolute time is provable.
        let cont = make_continuity_cap(vec![0u16; 16], Vec::new());
        assert!(cont.absolute_time_axis_available());
        assert!(cont.exact_sample_time_us(15).is_some());
        assert_eq!(cont.exact_sample_time_us(10), Some(10.0));
        assert_eq!(cont.time_to_index(5.0), Some(5));
        let cont_m = measure_sample_window(&cont, 0, 0, 16);
        assert_eq!(cont_m.dt_us, Some(16.0));
        let cont_csv = export_csv(&cont, 0, 16, &cont_m);
        assert!(cont_csv.contains("# time_axis=exact"));
        assert!(cont_csv.contains("sample_index,time_us,word_hex,D0"));
        assert!(cont_csv.lines().any(|l| l.starts_with("15,15.000,0x00,0,")));
        let cont_labels = ruler_labels_for(cont.clone());
        assert!(!cont_labels.is_empty());
        assert!(
            cont_labels.iter().any(|l| !l.starts_with("idx ")),
            "continuous exact ruler must show time labels: {cont_labels:?}"
        );

        // 1) Known zero-width break: no absolute time / CSV column / ruler time.
        let known_gap = make_continuity_cap(
            vec![0u16; 16],
            vec![CaptureGap::boundary(8, "seq-gap")],
        );
        assert!(!known_gap.absolute_time_axis_available());
        assert!(known_gap.exact_sample_time_us(4).is_none());
        assert!(known_gap.time_to_index(4.0).is_none());
        let km = measure_sample_window(&known_gap, 0, 0, 16);
        assert!(km.dt_us.is_none());
        let kcsv = export_csv(&known_gap, 0, 16, &km);
        assert!(kcsv.contains("# time_axis=sample_index_only"));
        assert!(!kcsv.contains("time_axis=exact"));
        assert!(!kcsv.contains("sample_index,time_us"));
        assert!(kcsv.contains("reason=known-gap"));
        for row in kcsv.lines().filter(|l| !l.starts_with('#')) {
            assert_eq!(row.split(',').count(), 10, "no time_us column: {row}");
        }
        let klabels = ruler_labels_for(known_gap.clone());
        assert!(!klabels.is_empty());
        assert!(
            klabels.iter().all(|l| l.starts_with("idx ")),
            "gap ruler must fall back to sample indices: {klabels:?}"
        );
        assert!(klabels.iter().all(|l| !l.contains("µs") && !l.contains("ms")));

        // 2) Unknown gap positions (counters without offsets).
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 2;
        let unknown = make_continuity_cap_full(vec![0u16; 16], Vec::new(), counters);
        assert!(!unknown.absolute_time_axis_available());
        let um = measure_sample_window(&unknown, 0, 0, 16);
        assert!(um.dt_us.is_none());
        let ucsv = export_csv(&unknown, 0, 16, &um);
        assert!(ucsv.contains("# time_axis=sample_index_only"));
        assert!(!ucsv.contains("time_axis=exact"));
        assert!(!ucsv.contains("sample_index,time_us"));
        assert!(ucsv.contains("seq_gaps=2"));
        for row in ucsv.lines().filter(|l| !l.starts_with('#')) {
            assert_eq!(row.split(',').count(), 10);
        }
        let ulabels = ruler_labels_for(unknown);
        assert!(ulabels.iter().all(|l| l.starts_with("idx ")));

        // 3) taint_to_end capture.
        let tainted = make_continuity_cap(
            vec![0u16; 16],
            vec![CaptureGap::taint_to_end(4, "break-table-overflow")],
        );
        assert!(!tainted.absolute_time_axis_available());
        let tm = measure_sample_window(&tainted, 0, 0, 16);
        assert!(tm.dt_us.is_none());
        let tcsv = export_csv(&tainted, 0, 16, &tm);
        assert!(tcsv.contains("# time_axis=sample_index_only"));
        assert!(!tcsv.contains("time_axis=exact"));
        assert!(!tcsv.contains("sample_index,time_us"));
        assert!(tcsv.contains("reason=taint-to-end"));
        for row in tcsv.lines().filter(|l| !l.starts_with('#')) {
            assert_eq!(row.split(',').count(), 10);
        }
        let tlabels = ruler_labels_for(tainted);
        assert!(tlabels.iter().all(|l| l.starts_with("idx ")));
        assert!(tlabels.iter().all(|l| !l.contains("µs")));
    }

    #[test]
    fn p1_2_unreconciled_loss_counters_stay_fail_closed_with_known_gap() {
        // Expert counterexample: seq_gaps=2 with only one located gap must NOT
        // let window [6,10) claim Continuous/Reliable with dt_us=Some(4.0).
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 2;
        let mut cap = make_continuity_cap_full(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            vec![CaptureGap::boundary(4, "seq-gap")],
            counters,
        );
        assert!(cap
            .unknown_gap_position_reason()
            .unwrap()
            .contains("seq_gaps=2"));
        assert!(matches!(
            cap.continuity_in(6, 10),
            CaptureContinuity::UnknownGapPositions { .. }
        ));
        let m = measure_sample_window(&cap, 0, 6, 10);
        assert!(matches!(
            m.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(m.reliability, MeasurementReliability::Unmeasurable);
        assert!(!m.reliable);
        assert!(m.dt_us.is_none());
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("unreconciled seq_gaps=2")));
        cap.normalize_gaps();
        // Derived state stays dynamic: normalize_gaps() must not freeze the
        // unreconciled text into the explicit field (later reconciliation proof
        // must take effect immediately).
        assert!(cap.unknown_gap_reason.is_none());
        assert!(cap
            .unknown_gap_position_reason()
            .unwrap()
            .contains("seq_gaps=2"));
        assert!(!cap.absolute_time_axis_available());
        let csv = export_csv(&cap, 0, 12, &m);
        assert!(!csv.contains("time_axis=exact"));
        assert!(csv.contains("seq_gaps=2"));

        // Zero loss counters with located known breaks remain "known gap"
        // (limited across the gap, locally measurable inside a segment), not
        // "position unknown".
        let clean = period_segments_capture();
        assert!(clean.unknown_gap_position_reason().is_none());
        let local = measure_sample_window(&clean, 0, 0, 10);
        assert_eq!(local.continuity, MeasurementContinuity::Continuous);
        assert_eq!(local.reliability, MeasurementReliability::Reliable);
        assert_eq!(local.dt_us, Some(10.0));
        let cross = measure_sample_window(&clean, 0, 0, 40);
        assert_eq!(
            cross.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 2,
                segment_count: 3,
            }
        );
        assert!(cross.dt_us.is_none());
    }

    #[test]
    fn p1_3_invalid_excluded_range_taints_capture_and_fails_closed() {
        let bad = CaptureGap::excluded_range(8, 2, 2, "bad-frame");
        assert!(bad.taint_to_end);
        assert!(bad.is_zero_width());
        let joined = bad.reasons.join(";");
        assert!(joined.contains("invalid-excluded-range(start=8,end=2)"));

        let cap = make_continuity_cap(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            vec![CaptureGap::excluded_range(8, 2, 2, "bad-frame")],
        );
        let m = measure_sample_window(&cap, 0, 0, 8);
        assert!(!m.reliable);
        assert_ne!(m.reliability, MeasurementReliability::Reliable);
        assert!(m.dt_us.is_none());
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("invalid-excluded-range")));
        match cap.continuity_in(0, 8) {
            CaptureContinuity::Known {
                gap_ranges,
                crosses_gap,
                ..
            } => {
                assert!(crosses_gap);
                assert!(gap_ranges.iter().any(|g| g.taint_to_end));
            }
            other => panic!("invalid excluded range must taint, got {other:?}"),
        }

        // Raw struct literal bypassing the constructor is normalized the same way.
        let raw_gap = CaptureGap {
            start_sample: 8,
            end_sample: 2,
            at_sample: 2,
            reasons: vec!["raw-bad".to_string()],
            taint_to_end: false,
            overflow: false,
            aligned: true,
        };
        let mut raw_cap = make_continuity_cap(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            vec![raw_gap],
        );
        raw_cap.normalize_gaps();
        assert!(raw_cap.gaps[0].taint_to_end);
        assert!(raw_cap.gaps[0]
            .reasons
            .iter()
            .any(|r| r.contains("invalid-excluded-range(start=8,end=2)")));
        let rm = measure_sample_window(&raw_cap, 0, 0, 8);
        assert!(!rm.reliable);
        assert!(rm.dt_us.is_none());

        // Valid start == end zero-width exclusion keeps legacy semantics.
        let zero = make_continuity_cap(
            vec![1, 0, 1, 0, 1, 0, 1, 0],
            vec![CaptureGap::excluded_range(4, 4, 4, "zero")],
        );
        assert!(!zero.gaps[0].taint_to_end);
        let zm = measure_sample_window(&zero, 0, 0, 8);
        assert_eq!(
            zm.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 1,
                segment_count: 2,
            }
        );
        assert!(zm.dt_us.is_none());

        // Valid start < end exclusion removes samples as before.
        let good = make_continuity_cap(
            vec![0u16; 20],
            vec![CaptureGap::excluded_range(12, 14, 14, "bad-frame")],
        );
        assert!(!good.gaps[0].taint_to_end);
        let gm = measure_sample_window(&good, 0, 0, 20);
        assert_eq!(gm.samples_scanned, 18);
        assert_eq!(gm.segments.len(), 2);
        assert!(gm.dt_us.is_none());
    }

    #[test]
    fn p2_4_reasons_unified_across_summary_bookmark_bottom_bar_csv_and_injection_safe() {
        // Injection payload inside a gap reason; every CSV physical line must
        // be either a '#' comment or a numeric sample_index row.
        let cap = make_continuity_cap(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            vec![CaptureGap::boundary(5, "foo,\nFORGED_ROW")],
        );
        let m = measure_sample_window(&cap, 0, 0, 10);
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("FORGED_ROW")));
        // Structured MeasurementSummary keeps the raw reason bytes (including
        // CR/LF) for lossless CSV export; single-line sanitization happens only
        // at display boundaries (render/summary/bookmark) and CSV percent-encodes
        // raw bytes so no physical line can be forged.
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r == "foo,\nFORGED_ROW"));

        let state = la_with_capture(cap.clone(), 0, 10);
        let els = render_la(state, 1280.0, 820.0);
        assert!(has_text(&els, "FORGED_ROW"));
        for el in &els {
            if let Some(txt) = el.text.as_deref() {
                assert!(!txt.contains('\n'), "bottom/UI reason leaked newline: {txt:?}");
            }
        }

        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap.clone();
        la.cursor_a_idx = 0;
        la.cursor_b_idx = 10;
        *la.meas_cache.borrow_mut() = None;
        let summary = la.summary_text();
        assert!(!summary.contains('\n'));
        assert!(summary.contains("FORGED_ROW"));
        assert!(summary.contains("known-gap"));
        la.pin_measurement();
        let fact = &la.op_logs.last().unwrap().fact;
        assert!(!fact.contains('\n'));
        assert!(fact.contains("FORGED_ROW"));
        assert!(fact.contains("known-gap"));

        let csv = la.export_current_csv();
        for line in csv.lines() {
            assert!(
                line.starts_with('#')
                    || line.starts_with("sample_index")
                    || line.chars().next().is_some_and(|c| c.is_ascii_digit()),
                "forged CSV line: {line:?}"
            );
            assert_ne!(line.trim(), "FORGED_ROW");
        }
        let reasons_line = csv
            .lines()
            .find(|l| l.starts_with("# continuity="))
            .expect("reasons line");
        assert!(reasons_line.contains("known-gap"));
        assert!(reasons_line.contains("FORGED_ROW"));
        assert!(csv.contains("segmented"));
        assert!(csv.contains("reliability=limited"));

        // Free-text device/rate-source injection cannot break the comment block.
        let mut injected = make_continuity_cap(
            vec![0u16; 8],
            vec![CaptureGap::boundary(4, "seq-gap")],
        );
        injected.device_label = "Dev,\nFORGED_ROW".to_string();
        injected.rate.source = "src\nFORGED_ROW".to_string();
        let im = measure_sample_window(&injected, 0, 0, 8);
        let icsv = export_csv(&injected, 0, 8, &im);
        assert!(icsv.lines().all(|l| l.starts_with('#')
            || l.starts_with("sample_index")
            || l.chars().next().is_some_and(|c| c.is_ascii_digit())));
        assert!(!icsv.lines().any(|l| l.trim() == "FORGED_ROW"));

        // Unified reasons: a short continuous window must include BOTH its own
        // `short-segment` reliability code and global gap reasons everywhere.
        let short_cap = make_continuity_cap(
            vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0],
            vec![CaptureGap::boundary(6, "seq-gap")],
        );
        let sm = measure_sample_window(&short_cap, 0, 0, 2);
        assert_eq!(sm.reliability, MeasurementReliability::Limited);
        assert!(sm.unreliable_reasons.contains(&"short-segment".to_string()));
        assert!(sm.incomplete_reasons.contains(&"seq-gap".to_string()));
        let short_state = la_with_capture(short_cap.clone(), 0, 2);
        let short_els = render_la(short_state, 1280.0, 820.0);
        assert!(has_text(&short_els, "short-segment"));
        assert!(has_text(&short_els, "seq-gap"));
        let mut sla = LogicAnalyzerState::mock(LogicWidth::Bits8);
        sla.capture = short_cap;
        sla.cursor_a_idx = 0;
        sla.cursor_b_idx = 2;
        *sla.meas_cache.borrow_mut() = None;
        let short_summary = sla.summary_text();
        assert!(short_summary.contains("short-segment"));
        assert!(short_summary.contains("seq-gap"));
        sla.pin_measurement();
        let short_fact = &sla.op_logs.last().unwrap().fact;
        assert!(short_fact.contains("short-segment"));
        assert!(short_fact.contains("seq-gap"));
        let short_csv = sla.export_current_csv();
        let short_reasons_line = short_csv
            .lines()
            .find(|l| l.starts_with("# continuity="))
            .unwrap();
        assert!(short_reasons_line.contains("short-segment"));
        assert!(short_reasons_line.contains("seq-gap"));

        // Structured per-segment records: multi-segment window with a short
        // middle segment.
        let mixed_cap = make_continuity_cap(
            (0..12).map(|i| if i % 2 == 0 { 1 } else { 0 }).collect(),
            vec![
                CaptureGap::boundary(6, "seq-gap"),
                CaptureGap::boundary(8, "seq-gap"),
            ],
        );
        let mixed_m = measure_sample_window(&mixed_cap, 0, 0, 12);
        let mixed_csv = export_csv(&mixed_cap, 0, 12, &mixed_m);
        let seg_lines: Vec<&str> = mixed_csv
            .lines()
            .filter(|l| l.starts_with("# segment "))
            .collect();
        assert_eq!(seg_lines.len(), 3, "one structured record per segment: {seg_lines:?}");
        assert!(seg_lines[0].contains("i0=0,i1=6,sample_count=6,short_segment=false"));
        assert!(seg_lines[0].contains("reliability=reliable"));
        assert!(seg_lines[1].contains("i0=6,i1=8,sample_count=2,short_segment=true"));
        assert!(seg_lines[1].contains("reliability=limited"));
        assert!(seg_lines[1].contains("reasons=short-segment"));
        assert!(seg_lines[2].contains("i0=8,i1=12,sample_count=4,short_segment=false"));
        for line in &seg_lines {
            assert!(line.starts_with("# segment i0="));
            assert!(!line.contains('\n'));
            assert!(line.contains("dt_us="));
            assert!(line.contains("freq_hz="));
            assert!(line.contains("duty_pct="));
        }
    }

    #[test]
    fn p2_4_unknown_gap_reason_verbatim_in_summary_bottom_bar_and_csv() {
        let mut cap = make_continuity_cap(vec![1, 0, 1, 0, 1, 0, 1, 0], Vec::new());
        cap.unknown_gap_reason = Some("LOST-POS-42".to_string());
        let state = la_with_capture(cap.clone(), 0, 8);
        let els = render_la(state, 1280.0, 820.0);
        assert!(has_text(&els, "LOST-POS-42"));

        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        la.cursor_a_idx = 0;
        la.cursor_b_idx = 8;
        *la.meas_cache.borrow_mut() = None;
        let summary = la.summary_text();
        assert!(summary.contains("LOST-POS-42"));
        assert!(summary.contains("unknown_gap_positions"));
        let csv = la.export_current_csv();
        let reasons_line = csv
            .lines()
            .find(|l| l.starts_with("# continuity="))
            .unwrap();
        assert!(reasons_line.contains("LOST-POS-42"));
        assert!(reasons_line.contains("unknown-gap"));
    }

    #[test]
    fn p2_5_integrity_status_never_complete_for_gaps_taint_overflow_or_unknown() {
        // 1) Known gap, zero counters.
        let gap_cap = make_continuity_cap(
            vec![0u16; 16],
            vec![CaptureGap::boundary(8, "seq-gap")],
        );
        let gap_status = gap_cap.integrity_status();
        assert!(!matches!(gap_status, IntegrityStatus::Complete));
        assert!(matches!(gap_status, IntegrityStatus::Discontinuous(_)));
        assert!(gap_status.reasons().iter().any(|r| r == "seq-gap"));
        assert_eq!(gap_status.short_label(), "含缺口/断点");
        // Local segment inside the capture remains measurable per existing rules.
        let local = measure_sample_window(&gap_cap, 0, 2, 6);
        assert_eq!(local.continuity, MeasurementContinuity::Continuous);
        assert_eq!(local.reliability, MeasurementReliability::Reliable);
        assert_eq!(local.dt_us, Some(4.0));

        // 2) taint_to_end sentinel (which carries the overflow flag), zero counters.
        let taint_cap = make_continuity_cap(
            vec![0u16; 16],
            vec![CaptureGap::taint_to_end(4, "break-table-overflow")],
        );
        let taint_status = taint_cap.integrity_status();
        assert!(!matches!(taint_status, IntegrityStatus::Complete));
        assert!(matches!(taint_status, IntegrityStatus::Discontinuous(_)));
        assert!(taint_status
            .reasons()
            .iter()
            .any(|r| r.contains("break-table-overflow")));

        // 3) Raw overflow gap (overflow=true, taint_to_end=false), zero counters.
        let overflow_gap = CaptureGap {
            start_sample: 4,
            end_sample: 4,
            at_sample: 4,
            reasons: vec!["break-table-overflow".to_string()],
            taint_to_end: false,
            overflow: true,
            aligned: true,
        };
        let overflow_cap = make_continuity_cap(vec![0u16; 16], vec![overflow_gap]);
        let overflow_status = overflow_cap.integrity_status();
        assert!(!matches!(overflow_status, IntegrityStatus::Complete));
        assert!(matches!(overflow_status, IntegrityStatus::Discontinuous(_)));

        // 4) Explicit unknown_gap_reason with zero counters and no gaps.
        let mut unknown_cap = make_continuity_cap(vec![0u16; 16], Vec::new());
        unknown_cap.unknown_gap_reason = Some("LOST-POS-42".to_string());
        let unknown_status = unknown_cap.integrity_status();
        assert!(!matches!(unknown_status, IntegrityStatus::Complete));
        assert!(matches!(unknown_status, IntegrityStatus::Discontinuous(_)));
        assert!(unknown_status
            .reasons()
            .iter()
            .any(|r| r.contains("LOST-POS-42")));

        // Derived unknown gap with zero gaps but non-zero counters stays non-Complete.
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 2;
        let derived_cap = make_continuity_cap_full(vec![0u16; 16], Vec::new(), counters);
        assert!(!matches!(derived_cap.integrity_status(), IntegrityStatus::Complete));
    }

    #[test]
    fn p2_6_overflow_promotes_taint_and_empty_window_in_tainted_region_is_unreliable() {
        let raw_overflow = CaptureGap {
            start_sample: 4,
            end_sample: 4,
            at_sample: 4,
            reasons: vec!["break-table-overflow".to_string()],
            taint_to_end: false,
            overflow: true,
            aligned: true,
        };
        let samples = vec![1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0];
        let cap = make_continuity_cap(samples.clone(), vec![raw_overflow.clone()]);

        // Defense in depth: continuity checks `overflow || taint_to_end` even
        // before normalization.
        match cap.continuity_in(6, 10) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(segments.is_empty());
                assert_eq!(gap_ranges.len(), 1);
                assert!(crosses_gap);
            }
            other => panic!("overflow suffix must be tainted, got {other:?}"),
        }
        let m = measure_sample_window(&cap, 0, 6, 10);
        assert_ne!(m.continuity, MeasurementContinuity::Continuous);
        assert!(!matches!(
            m.reliability,
            MeasurementReliability::Reliable
        ));
        assert!(!m.reliable);
        assert!(m.dt_us.is_none());
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("break-table-overflow")));

        // Normalization closes the invariant overflow => taint_to_end.
        let mut normalized = cap.clone();
        normalized.normalize_gaps();
        assert!(normalized.gaps[0].taint_to_end);
        assert!(normalized.gaps[0].overflow);

        // Empty cursor [7,7) inside the tainted suffix (from sample 4) must
        // never claim Reliable; both raw and normalized captures fail closed.
        for test_cap in [&cap, &normalized] {
            let empty = measure_sample_window(test_cap, 0, 7, 7);
            assert_eq!(empty.sample_count, 0);
            assert_eq!(empty.reliability, MeasurementReliability::Unmeasurable);
            assert!(!empty.reliable);
            assert!(empty.dt_us.is_none());
            assert!(empty
                .unreliable_reasons
                .contains(&"empty-window-in-tainted-or-gap-region".to_string()));
            assert!(empty
                .incomplete_reasons
                .contains(&"empty-window-in-tainted-or-gap-region".to_string()));
        }

        // Empty cursor at a known zero-width break / excluded range is also
        // restricted.
        let break_cap = make_continuity_cap(
            samples.clone(),
            vec![CaptureGap::boundary(4, "seq-gap")],
        );
        let at_break = measure_sample_window(&break_cap, 0, 4, 4);
        assert!(!at_break.reliable);
        assert!(at_break
            .unreliable_reasons
            .contains(&"empty-window-in-tainted-or-gap-region".to_string()));
        let excluded_cap = make_continuity_cap(
            samples.clone(),
            vec![CaptureGap::excluded_range(4, 6, 6, "bad-frame")],
        );
        for pos in [4usize, 5, 6] {
            let at_excluded = measure_sample_window(&excluded_cap, 0, pos, pos);
            assert!(!at_excluded.reliable, "pos={pos}");
            assert!(at_excluded
                .unreliable_reasons
                .contains(&"empty-window-in-tainted-or-gap-region".to_string()));
        }

        // Non-polluted ordinary empty window keeps existing reasonable semantics.
        let clean = make_continuity_cap(samples, Vec::new());
        let zero = measure_sample_window(&clean, 0, 2, 2);
        assert_eq!(zero.sample_count, 0);
        assert!(zero.duty_pct.is_none());
        assert_eq!(zero.reliability, MeasurementReliability::Reliable);
        assert!(zero.reliable);
        assert!(zero.unreliable_reasons.is_empty());
    }

    fn p_test_alt_samples(len: usize) -> Vec<u16> {
        (0..len).map(|i| if i % 2 == 0 { 1 } else { 0 }).collect()
    }

    /// Decoder matching `escape_csv_meta_value` for lossless round-trip tests:
    /// byte-level `%XX` uppercase-hex decoding with UTF-8 validation.
    fn decode_csv_meta_value(encoded: &str) -> String {
        let bytes = encoded.as_bytes();
        let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
        let mut i = 0usize;
        while i < bytes.len() {
            if bytes[i] == b'%' {
                assert!(i + 2 < bytes.len(), "truncated percent escape in {encoded:?}");
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap();
                let byte = u8::from_str_radix(hex, 16)
                    .unwrap_or_else(|_| panic!("invalid percent escape %{hex} in {encoded:?}"));
                out.push(byte);
                i += 3;
            } else {
                out.push(bytes[i]);
                i += 1;
            }
        }
        String::from_utf8(out).expect("decoded metadata bytes must be valid UTF-8")
    }

    /// Parse a `# key=value,...` (or `# segment i0=...,i1=...`) metadata comment
    /// with a real key/value grammar: split top-level fields on commas, split
    /// each field on its first `=`, then decode the escaped value.
    fn parse_csv_meta_pairs(line: &str) -> Vec<(String, String)> {
        let body = line.strip_prefix("# ").unwrap_or(line);
        let body = body.strip_prefix("segment ").unwrap_or(body);
        body.split(',')
            .filter_map(|field| {
                let (key, value) = field.split_once('=')?;
                Some((key.to_string(), decode_csv_meta_value(value)))
            })
            .collect()
    }

    fn csv_meta_value(line: &str, key: &str) -> Option<String> {
        parse_csv_meta_pairs(line)
            .into_iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v)
    }

    #[test]
    fn p1_4_loss_reconciliation_proof_controls_unknown_gap_state() {
        let mut counters = HardwareCounters::default();
        counters.seq_gaps = 1;

        // (a) Proof missing: one located boundary with seq_gaps=1 still fails
        // closed. Counts are never used as an equality proof.
        let cap = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![CaptureGap::boundary(4, "seq-gap")],
            counters,
        );
        assert!(cap
            .unknown_gap_position_reason()
            .unwrap()
            .contains("unreconciled seq_gaps=1"));
        let m = measure_sample_window(&cap, 0, 0, 4);
        assert!(matches!(
            m.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(m.reliability, MeasurementReliability::Unmeasurable);
        assert!(m.dt_us.is_none());
        assert!(m
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("unreconciled seq_gaps=1")));

        // (b) Proof present: both with and without normalize_gaps, the counter
        // is reconciled; known-gap segment restrictions stay in force and the
        // absolute time axis still refuses to publish time_us.
        for normalize in [false, true] {
            let mut cap = make_continuity_cap_full(
                p_test_alt_samples(12),
                vec![CaptureGap::boundary(4, "seq-gap")],
                counters,
            );
            cap.seq_gaps_located = true;
            if normalize {
                cap.normalize_gaps();
            }
            assert!(
                cap.unknown_gap_position_reason().is_none(),
                "located seq_gaps proof must reconcile (normalize={normalize})"
            );
            let local = measure_sample_window(&cap, 0, 0, 4);
            assert_eq!(local.continuity, MeasurementContinuity::Continuous);
            assert_eq!(local.reliability, MeasurementReliability::Reliable);
            assert_eq!(local.dt_us, Some(4.0));
            let cross = measure_sample_window(&cap, 0, 0, 8);
            assert_eq!(
                cross.continuity,
                MeasurementContinuity::Segmented {
                    gap_count: 1,
                    segment_count: 2,
                }
            );
            assert_eq!(cross.reliability, MeasurementReliability::Limited);
            assert!(cross.dt_us.is_none());
            assert!(!cap.absolute_time_axis_available());
            let csv = export_csv(&cap, 0, 8, &cross);
            assert!(csv.contains("# time_axis=sample_index_only"));
            assert!(!csv.contains("time_axis=exact"));
            assert!(!csv.contains("sample_index,time_us"));
            // Hardware counters still surface a non-Complete integrity status.
            assert!(!matches!(cap.integrity_status(), IntegrityStatus::Complete));
            assert!(matches!(
                cap.integrity_status(),
                IntegrityStatus::HardwareAnomaly(_)
            ));
        }

        // A bare bool cannot reconcile seq_gaps=5 from only two seq-typed
        // positions (derived coverage 2 < 5); the source must supply
        // structured coverage whose amount reaches the counter and whose
        // positions reference located seq gaps. Known gaps still segment.
        let mut many_counters = HardwareCounters::default();
        many_counters.seq_gaps = 5;
        let mut many = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![
                CaptureGap::boundary(4, "seq-gap"),
                CaptureGap::boundary(8, "seq-gap"),
            ],
            many_counters,
        );
        many.seq_gaps_located = true;
        assert!(many
            .unknown_gap_position_reason()
            .unwrap()
            .contains("unreconciled seq_gaps=5"));
        assert!(matches!(
            measure_sample_window(&many, 0, 0, 4).continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        many.seq_gap_coverage = Some(GapLossCoverage::for_ranges(5, vec![(4, 4), (8, 8)]));
        assert!(many.unknown_gap_position_reason().is_none());
        assert_eq!(
            measure_sample_window(&many, 0, 0, 4).reliability,
            MeasurementReliability::Reliable
        );
        let many_cross = measure_sample_window(&many, 0, 0, 12);
        assert!(matches!(
            many_cross.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 2,
                segment_count: 3
            }
        ));
        assert!(many_cross.dt_us.is_none());

        // (c) dropped_bytes proof restores segment-local measurement while an
        // unproven ovr counter still fails closed; ovr proof then reconciles.
        // Position evidence must be type-matched: a `seq-gap` boundary cannot
        // prove `dropped_bytes`, and a `break-table-overflow` taint sentinel
        // cannot prove hardware `ovr`.
        let mut drop_and_ovr = HardwareCounters::default();
        drop_and_ovr.dropped_bytes = 4;
        drop_and_ovr.ovr = 1;
        let mut drop_cap = make_continuity_cap_full(
            p_test_alt_samples(16),
            vec![
                CaptureGap::boundary(4, "seq-gap"),
                CaptureGap::excluded_range(10, 14, 10, "dma-drop"),
                CaptureGap::boundary(14, "ovr"),
            ],
            drop_and_ovr,
        );
        drop_cap.dropped_bytes_located = true;
        let partial = drop_cap.unknown_gap_position_reason().unwrap();
        assert!(partial.contains("unreconciled ovr=1"), "{partial}");
        assert!(!partial.contains("dropped"), "{partial}");
        assert!(matches!(
            measure_sample_window(&drop_cap, 0, 0, 4).continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        // Structured dropped coverage pins the exact bytes and gap reference.
        drop_cap.dropped_byte_coverage =
            Some(GapLossCoverage::for_ranges(4, vec![(10, 14)]));
        assert!(!drop_cap
            .unknown_gap_position_reason()
            .unwrap()
            .contains("dropped"));
        drop_cap.ovr_located = true;
        assert!(drop_cap.unknown_gap_position_reason().is_none());
        let drop_local = measure_sample_window(&drop_cap, 0, 0, 4);
        assert_eq!(drop_local.continuity, MeasurementContinuity::Continuous);
        assert_eq!(drop_local.dt_us, Some(4.0));
        assert!(!drop_local
            .incomplete_reasons
            .iter()
            .any(|r| r.contains("unreconciled")));
        // Counter ovr proof does not taint; only CaptureGap.overflow does.
        let drop_cross = measure_sample_window(&drop_cap, 0, 0, 8);
        assert_eq!(
            drop_cross.continuity,
            MeasurementContinuity::Segmented {
                gap_count: 1,
                segment_count: 2
            }
        );
        assert!(drop_cross.dt_us.is_none());

        let mut ovr_counters = HardwareCounters::default();
        ovr_counters.ovr = 1;
        let mut sentinel_only = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![CaptureGap::taint_to_end(4, "break-table-overflow")],
            ovr_counters,
        );
        sentinel_only.ovr_located = true;
        assert!(sentinel_only
            .unknown_gap_position_reason()
            .unwrap()
            .contains("unreconciled ovr=1"));
        // Gap-level sentinel precedence: ANY reason containing
        // `break-table-overflow` (including a merged string) makes the whole
        // gap a break-table sentinel that can never stand in for hardware OVR,
        // even when other reasons on the same gap mention ovr/overflow. This
        // applies to the legacy boolean derivation path.
        for reasons in [
            vec!["break-table-overflow".to_string(), "ovr".to_string()],
            vec!["ovr".to_string(), "break-table-overflow".to_string()],
            vec!["break-table-overflow-ovr".to_string()],
        ] {
            let mut sentinel_gap = CaptureGap::taint_to_end(4, "break-table-overflow");
            sentinel_gap.reasons = reasons.clone();
            let mut legacy = make_continuity_cap_full(
                p_test_alt_samples(12),
                vec![sentinel_gap],
                ovr_counters,
            );
            legacy.ovr_located = true;
            assert!(
                legacy
                    .unknown_gap_position_reason()
                    .unwrap()
                    .contains("unreconciled ovr=1"),
                "legacy OVR proof accepted break-table sentinel reasons={reasons:?}"
            );
            assert!(matches!(
                measure_sample_window(&legacy, 0, 0, 4).continuity,
                MeasurementContinuity::UnknownGaps { .. }
            ));
        }
        // Hardware overflow wording on a non-sentinel gap still proves OVR.
        let mut hardware_legacy = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![CaptureGap::boundary(4, "hardware-overflow")],
            ovr_counters,
        );
        hardware_legacy.ovr_located = true;
        assert!(hardware_legacy.unknown_gap_position_reason().is_none());
        let mut ovr_flag_cap = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![
                CaptureGap::taint_to_end(4, "break-table-overflow"),
                CaptureGap::boundary(3, "ovr"),
            ],
            ovr_counters,
        );
        ovr_flag_cap.ovr_located = true;
        ovr_flag_cap.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(3, 3)]));
        assert!(ovr_flag_cap.unknown_gap_position_reason().is_none());
        match ovr_flag_cap.continuity_in(6, 10) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert!(segments.is_empty());
                assert!(crosses_gap);
            }
            other => panic!("overflow gap flag must still taint: {other:?}"),
        }
        assert!(!measure_sample_window(&ovr_flag_cap, 0, 6, 10).reliable);

        // (d) Explicit unknown_gap_reason always wins, even with all proofs set.
        let mut explicit = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![CaptureGap::boundary(4, "seq-gap")],
            counters,
        );
        explicit.seq_gaps_located = true;
        explicit.dropped_bytes_located = true;
        explicit.ovr_located = true;
        explicit.unknown_gap_reason = Some("LOST-POS-42".to_string());
        assert_eq!(
            explicit.unknown_gap_position_reason().as_deref(),
            Some("LOST-POS-42")
        );
        let em = measure_sample_window(&explicit, 0, 0, 4);
        assert!(matches!(
            em.continuity,
            MeasurementContinuity::UnknownGaps { .. }
        ));
        assert_eq!(em.reliability, MeasurementReliability::Unmeasurable);
        assert!(em.dt_us.is_none());

        // (e) normalize_gaps is idempotent and never pollutes unknown_gap_reason.
        let mut idem = make_continuity_cap_full(
            p_test_alt_samples(12),
            vec![CaptureGap::boundary(4, "seq-gap")],
            counters,
        );
        idem.normalize_gaps();
        assert!(idem.unknown_gap_reason.is_none());
        assert!(idem.unknown_gap_position_reason().is_some());
        let snapshot_gaps = idem.gaps.clone();
        idem.normalize_gaps();
        assert_eq!(idem.gaps, snapshot_gaps);
        assert!(idem.unknown_gap_reason.is_none());
        idem.seq_gaps_located = true;
        assert!(idem.unknown_gap_position_reason().is_none());
        idem.seq_gaps_located = false;
        assert!(idem.unknown_gap_position_reason().is_some());

        let mut explicit_kept =
            make_continuity_cap(p_test_alt_samples(12), vec![CaptureGap::boundary(4, "seq-gap")]);
        explicit_kept.unknown_gap_reason = Some("LOST-POS-42".to_string());
        explicit_kept.normalize_gaps();
        assert_eq!(
            explicit_kept.unknown_gap_reason.as_deref(),
            Some("LOST-POS-42")
        );
        assert_eq!(
            explicit_kept.unknown_gap_position_reason().as_deref(),
            Some("LOST-POS-42")
        );
    }

    #[test]
    fn p1_5_provenance_proof_requires_coverage_positions_types_and_bounds() {
        let samples = p_test_alt_samples(12);

        // (a) Contradictory proof: non-zero counters + true flags + no gaps
        // must stay fail-closed for every counter class.
        let mutators: [fn(&mut HardwareCounters); 3] = [
            |c| c.seq_gaps = 2,
            |c| c.dropped_bytes = 4,
            |c| c.ovr = 1,
        ];
        for mutate in mutators {
            let mut counters = HardwareCounters::default();
            mutate(&mut counters);
            let mut cap = make_continuity_cap_full(samples.clone(), Vec::new(), counters);
            cap.seq_gaps_located = true;
            cap.dropped_bytes_located = true;
            cap.ovr_located = true;
            assert!(
                cap.unknown_gap_position_reason().is_some(),
                "bool flags without any gap locations must not prove {counters:?}"
            );
            let m = measure_sample_window(&cap, 0, 0, 4);
            assert!(!m.reliable);
            assert_eq!(m.reliability, MeasurementReliability::Unmeasurable);
            assert!(m.dt_us.is_none());
        }

        // (b) A bare bool with typed gaps plus structured coverage is accepted;
        // without the coverage record the derived amount must reach the counter.
        let mut seq_two = HardwareCounters::default();
        seq_two.seq_gaps = 2;
        let gaps_two = vec![
            CaptureGap::excluded_range(4, 6, 4, "seq-gap"),
            CaptureGap::excluded_range(8, 10, 8, "seq-gap"),
        ];
        let mut proven = make_continuity_cap_full(samples.clone(), gaps_two.clone(), seq_two);
        proven.seq_gaps_located = true;
        proven.seq_gap_coverage =
            Some(GapLossCoverage::for_ranges(2, vec![(4, 6), (8, 10)]));
        assert!(proven.unknown_gap_position_reason().is_none());
        assert_eq!(
            measure_sample_window(&proven, 0, 0, 4).reliability,
            MeasurementReliability::Reliable
        );
        assert!(!proven.absolute_time_axis_available());

        // (c) Type matching: a `bad-frame` boundary at a matching position can
        // never prove `seq_gaps`, neither through the compat path nor through
        // a structured coverage reference.
        let mut seq_five = HardwareCounters::default();
        seq_five.seq_gaps = 5;
        let mut unrelated = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "bad-frame")],
            seq_five,
        );
        unrelated.seq_gaps_located = true;
        assert!(unrelated
            .unknown_gap_position_reason()
            .unwrap()
            .contains("unreconciled seq_gaps=5"));
        let mut seq_one = HardwareCounters::default();
        seq_one.seq_gaps = 1;
        let mut wrong_kind_coverage = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "bad-frame")],
            seq_one,
        );
        wrong_kind_coverage.seq_gaps_located = true;
        wrong_kind_coverage.seq_gap_coverage =
            Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(wrong_kind_coverage
            .unknown_gap_position_reason()
            .is_some());

        // (d) Coverage amount must reach the counter and positions must be
        // non-empty and reference an existing typed gap in bounds.
        let base_gaps = vec![CaptureGap::boundary(4, "seq-gap")];
        let mut too_small = make_continuity_cap_full(samples.clone(), base_gaps.clone(), seq_two);
        too_small.seq_gaps_located = true;
        too_small.seq_gap_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(too_small
            .unknown_gap_position_reason()
            .unwrap()
            .contains("unreconciled seq_gaps=2"));
        let mut empty_positions =
            make_continuity_cap_full(samples.clone(), base_gaps.clone(), seq_one);
        empty_positions.seq_gaps_located = true;
        empty_positions.seq_gap_coverage = Some(GapLossCoverage::for_ranges(1, Vec::new()));
        assert!(empty_positions.unknown_gap_position_reason().is_some());
        let mut out_of_bounds =
            make_continuity_cap_full(samples.clone(), base_gaps.clone(), seq_one);
        out_of_bounds.seq_gaps_located = true;
        out_of_bounds.seq_gap_coverage =
            Some(GapLossCoverage::for_ranges(1, vec![(40, 40)]));
        assert!(out_of_bounds.unknown_gap_position_reason().is_some());
        let mut unmatched_position =
            make_continuity_cap_full(samples.clone(), base_gaps.clone(), seq_one);
        unmatched_position.seq_gaps_located = true;
        unmatched_position.seq_gap_coverage =
            Some(GapLossCoverage::for_ranges(1, vec![(9, 9)]));
        assert!(unmatched_position.unknown_gap_position_reason().is_some());
        // Malformed raw reversed ranges are not valid position evidence.
        let mut malformed = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap {
                start_sample: 8,
                end_sample: 2,
                at_sample: 8,
                reasons: vec!["seq-gap".to_string()],
                taint_to_end: false,
                overflow: false,
                aligned: true,
            }],
            seq_one.clone(),
        );
        malformed.seq_gaps_located = true;
        malformed.seq_gap_coverage = Some(GapLossCoverage::for_ranges(1, vec![(8, 8)]));
        assert!(malformed.unknown_gap_position_reason().is_some());

        // (e) Dropped bytes and ovr use the same amount + typed-position rule.
        let mut dropped_four = HardwareCounters::default();
        dropped_four.dropped_bytes = 4;
        let mut dropped_cap = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::excluded_range(6, 10, 6, "dma-drop")],
            dropped_four,
        );
        dropped_cap.dropped_bytes_located = true;
        dropped_cap.dropped_byte_coverage =
            Some(GapLossCoverage::for_ranges(4, vec![(6, 10)]));
        assert!(dropped_cap.unknown_gap_position_reason().is_none());
        // A zero-width dropped boundary derives no byte coverage.
        let mut dropped_zero_width = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(6, "dma-drop")],
            dropped_four,
        );
        dropped_zero_width.dropped_bytes_located = true;
        assert!(dropped_zero_width.unknown_gap_position_reason().is_some());

        let mut ovr_one = HardwareCounters::default();
        ovr_one.ovr = 1;
        let mut ovr_cap = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(6, "ovr")],
            ovr_one,
        );
        ovr_cap.ovr_located = true;
        ovr_cap.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(6, 6)]));
        assert!(ovr_cap.unknown_gap_position_reason().is_none());

        // (e2) Half-open intersection semantics for non-zero-width gaps.
        // [6,10) excludes samples 6..=9; positions that only touch the
        // exclusive end (10,10)/(10,11) or start after it (11,12) are not
        // intersection evidence. A true intersection range [6,10) and a point
        // on an excluded sample are valid.
        let mut dropped_six = HardwareCounters::default();
        dropped_six.dropped_bytes = 4;
        let mut half_open = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::excluded_range(6, 10, 6, "dma-drop")],
            dropped_six,
        );
        half_open.dropped_bytes_located = true;
        for position in [(10usize, 10usize), (10, 11), (11, 12), (6, 6)] {
            half_open.dropped_byte_coverage =
                Some(GapLossCoverage::for_ranges(4, vec![position]));
            if position == (6, 6) {
                // Sample 6 is excluded by [6,10), so the point intersects it.
                assert!(half_open.unknown_gap_position_reason().is_none());
            } else {
                assert!(
                    half_open.unknown_gap_position_reason().is_some(),
                    "position {position:?} touches/starts after exclusive end of [6,10)"
                );
            }
        }
        half_open.dropped_byte_coverage = Some(GapLossCoverage::for_ranges(4, vec![(6, 10)]));
        assert!(half_open.unknown_gap_position_reason().is_none());

        // Non-zero-width seq range [4,6): point (6,6) touches the exclusive
        // end and is rejected; range (4,6) is a real intersection.
        let mut seq_range = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::excluded_range(4, 6, 4, "seq-gap")],
            seq_two,
        );
        seq_range.seq_gaps_located = true;
        seq_range.seq_gap_coverage = Some(GapLossCoverage::for_ranges(2, vec![(6, 6)]));
        assert!(seq_range.unknown_gap_position_reason().is_some());
        seq_range.seq_gap_coverage = Some(GapLossCoverage::for_ranges(2, vec![(4, 6)]));
        assert!(seq_range.unknown_gap_position_reason().is_none());
        // A true zero-width boundary is still addressable by its point and by
        // a half-open range containing it, but not by an adjacent point.
        let mut zero_boundary = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "seq-gap")],
            seq_one.clone(),
        );
        zero_boundary.seq_gaps_located = true;
        zero_boundary.seq_gap_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(zero_boundary.unknown_gap_position_reason().is_none());
        for position in [(3usize, 3usize), (5, 5), (3, 4), (5, 6)] {
            zero_boundary.seq_gap_coverage =
                Some(GapLossCoverage::for_ranges(1, vec![position]));
            assert!(
                zero_boundary.unknown_gap_position_reason().is_some(),
                "position {position:?} does not contain zero-width boundary at 4"
            );
        }
        for position in [(4usize, 4usize), (4, 5), (4, 6), (0, 5)] {
            zero_boundary.seq_gap_coverage =
                Some(GapLossCoverage::for_ranges(1, vec![position]));
            assert!(
                zero_boundary.unknown_gap_position_reason().is_none(),
                "position {position:?} contains zero-width boundary at 4"
            );
        }

        // (e3) Structured OVR coverage uses the same gap-level sentinel
        // exclusion: mixed sentinel reasons never prove OVR even at a matching
        // position; a separate hardware-overflow gap does.
        for reasons in [
            vec!["break-table-overflow".to_string(), "ovr".to_string()],
            vec!["ovr".to_string(), "break-table-overflow".to_string()],
            vec!["break-table-overflow-ovr".to_string()],
        ] {
            let mut sentinel_gap = CaptureGap::taint_to_end(4, "break-table-overflow");
            sentinel_gap.reasons = reasons.clone();
            let mut structured = make_continuity_cap_full(
                samples.clone(),
                vec![sentinel_gap],
                ovr_one.clone(),
            );
            structured.ovr_located = true;
            structured.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
            assert!(
                structured.unknown_gap_position_reason().is_some(),
                "structured OVR coverage accepted sentinel reasons={reasons:?}"
            );
        }
        let mut hardware_structured = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "hardware-overflow")],
            ovr_one.clone(),
        );
        hardware_structured.ovr_located = true;
        hardware_structured.ovr_coverage =
            Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(hardware_structured.unknown_gap_position_reason().is_none());
        // Real hardware OVR and a break-table sentinel coexist as SEPARATE
        // gaps; only the independent OVR gap covers the counter.
        let mut separate = make_continuity_cap_full(
            samples.clone(),
            vec![
                CaptureGap::taint_to_end(8, "break-table-overflow"),
                CaptureGap::boundary(4, "ovr"),
            ],
            ovr_one.clone(),
        );
        separate.ovr_located = true;
        separate.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(separate.unknown_gap_position_reason().is_none());
        separate.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(8, 8)]));
        assert!(separate.unknown_gap_position_reason().is_some());

        // (f) Zero counters ignore flags and coverage (never invent a gap).
        let mut zero = make_continuity_cap(samples.clone(), Vec::new());
        zero.seq_gaps_located = true;
        zero.dropped_bytes_located = true;
        zero.ovr_located = true;
        zero.seq_gap_coverage = Some(GapLossCoverage::for_ranges(0, Vec::new()));
        assert!(zero.unknown_gap_position_reason().is_none());
        let zm = measure_sample_window(&zero, 0, 0, 4);
        assert!(zm.reliable);
        assert_eq!(zm.reliability, MeasurementReliability::Reliable);
    }

    #[test]
    fn p2_7_csv_metadata_free_text_is_delimited_and_lossless_roundtrip() {
        let inject_reason = "seq-gap,reliability=reliable,time_axis=exact";
        let mut cap = make_continuity_cap(
            p_test_alt_samples(8),
            vec![CaptureGap::boundary(4, inject_reason)],
        );
        cap.device_label = "Device,reliability=reliable".to_string();
        cap.rate.source = "clock,time_axis=exact".to_string();
        let m = measure_sample_window(&cap, 0, 0, 8);
        assert_eq!(m.reliability, MeasurementReliability::Limited);
        let csv = export_csv(&cap, 0, 8, &m);

        // Every physical line stays well-formed; no free-text value can inject
        // a reliability=reliable or time_axis=exact pseudo field anywhere.
        let mut lines = csv.lines();
        let first = lines.next().expect("first csv line");
        assert!(first.starts_with("# Skylight Logic Analyzer CSV ("));
        let device_encoded = first
            .split_once("device=")
            .map(|(_, rest)| rest.trim_end_matches(')'))
            .expect("device field");
        assert_eq!(decode_csv_meta_value(device_encoded), cap.device_label);
        assert!(!first.contains("reliability=reliable"), "{first}");
        assert!(!first
            .split(',')
            .skip(1)
            .any(|field| field.starts_with("reliability=")));

        let mut saw_time_axis = false;
        let mut saw_continuity = false;
        for line in csv.lines().filter(|line| line.starts_with('#')) {
            if line.starts_with("# time_axis=") {
                saw_time_axis = true;
                let fields = parse_csv_meta_pairs(line);
                assert_eq!(
                    fields
                        .iter()
                        .filter(|(k, _)| k == "time_axis")
                        .map(|(_, v)| v.as_str())
                        .collect::<Vec<_>>(),
                    vec!["sample_index_only"]
                );
                assert_eq!(
                    csv_meta_value(line, "rate_source").as_deref(),
                    Some("clock,time_axis=exact")
                );
                assert!(!line.contains("time_axis=exact"), "{line}");
                assert!(!line.split(',').skip(1).any(|f| f == "time_axis=exact"));
            }
            if line.starts_with("# continuity=") {
                saw_continuity = true;
                let fields = parse_csv_meta_pairs(line);
                // No duplicate keys, no forged reliability=reliable.
                let mut keys: Vec<&str> = fields.iter().map(|(k, _)| k.as_str()).collect();
                keys.sort_unstable();
                keys.windows(2).for_each(|pair| assert_ne!(pair[0], pair[1], "{line}"));
                assert_eq!(
                    fields
                        .iter()
                        .filter(|(k, _)| k == "reliability")
                        .map(|(_, v)| v.as_str())
                        .collect::<Vec<_>>(),
                    vec!["limited"]
                );
                assert!(!line.split(',').any(|f| f == "reliability=reliable"));
                let reasons = csv_meta_value(line, "reasons").expect("reasons field");
                assert!(
                    reasons.split(';').any(|item| item == inject_reason),
                    "lossless reason round-trip failed: {reasons:?} from {line}"
                );
                let payload = line.split_once(",reasons=").map(|(_, p)| p).unwrap_or("");
                assert_eq!(payload.split(',').count(), 1, "{line}");
            }
            if !line.starts_with("# Skylight") {
                let pairs = parse_csv_meta_pairs(line);
                let reliability_count = pairs.iter().filter(|(k, _)| k == "reliability").count();
                let time_axis_count = pairs.iter().filter(|(k, _)| k == "time_axis").count();
                if line.starts_with("# continuity=") || line.starts_with("# segment ") {
                    assert_eq!(
                        reliability_count, 1,
                        "exactly one reliability field expected in {line}"
                    );
                } else {
                    assert_eq!(
                        reliability_count, 0,
                        "pseudo reliability field in {line}"
                    );
                }
                if line.starts_with("# time_axis=") {
                    assert_eq!(time_axis_count, 1, "duplicate time_axis in {line}");
                } else {
                    assert_eq!(
                        time_axis_count, 0,
                        "pseudo time_axis field in {line}"
                    );
                }
            }
            assert!(!line.contains('\r'));
        }
        assert!(saw_time_axis);
        assert!(saw_continuity);

        // Mixed `%` + pseudo-field payload with an explicit unknown marker:
        // round-trips losslessly on all free-text metadata keys.
        let mut pct = make_continuity_cap(
            p_test_alt_samples(8),
            vec![CaptureGap::boundary(4, "100%,reliability=reliable")],
        );
        pct.device_label = "100%,reliability=reliable".to_string();
        pct.rate.source = "100%,time_axis=exact".to_string();
        pct.unknown_gap_reason = Some("LOST-POS-42".to_string());
        let pm = measure_sample_window(&pct, 0, 0, 8);
        let pcsv = export_csv(&pct, 0, 8, &pm);
        let pfirst = pcsv.lines().next().unwrap();
        assert_eq!(
            decode_csv_meta_value(
                pfirst
                    .split_once("device=")
                    .map(|(_, rest)| rest.trim_end_matches(')'))
                    .unwrap()
            ),
            pct.device_label
        );
        let pcontinuity = pcsv
            .lines()
            .find(|line| line.starts_with("# continuity="))
            .expect("continuity line");
        assert_eq!(
            csv_meta_value(pcontinuity, "reasons")
                .unwrap()
                .split(';')
                .filter(|item| *item == "100%,reliability=reliable" || *item == "LOST-POS-42")
                .count(),
            2,
            "{pcontinuity}"
        );
        for line in pcsv.lines().filter(|line| line.starts_with('#')) {
            assert!(
                !line.split(',').any(|f| f == "reliability=reliable"),
                "pseudo field leaked: {line}"
            );
            assert!(
                !line.split(',').any(|f| f == "time_axis=exact"),
                "pseudo field leaked: {line}"
            );
            assert!(!line.contains('\r'));
        }
        let paxis = pcsv
            .lines()
            .find(|line| line.starts_with("# time_axis="))
            .unwrap();
        assert_eq!(
            csv_meta_value(paxis, "rate_source").as_deref(),
            Some("100%,time_axis=exact")
        );
    }

    fn assert_csv_meta_wire_safe(encoded: &str) {
        let bytes = encoded.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            let byte = bytes[i];
            if byte == b'%' {
                assert!(i + 2 < bytes.len(), "truncated escape in {encoded:?}");
                let hex = &encoded[i + 1..i + 3];
                assert!(
                    hex.bytes()
                        .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b)),
                    "non-uppercase percent escape %{hex} in {encoded:?}"
                );
                i += 3;
            } else {
                assert!(
                    !matches!(byte, b',' | b'"' | b'\'' | b'=' | b';' | b'+'),
                    "raw metadata delimiter {:?} in {encoded:?}",
                    byte as char
                );
                assert!(
                    byte >= 0x20 && byte != 0x7F,
                    "raw control byte 0x{byte:02X} in {encoded:?}"
                );
                i += 1;
            }
        }
    }

    #[test]
    fn p2_9_csv_meta_percent_encoding_is_byte_lossless_and_injective() {
        let roundtrip = |raw: &str| -> String {
            let encoded = escape_csv_meta_value(raw);
            assert_csv_meta_wire_safe(&encoded);
            let decoded = decode_csv_meta_value(&encoded);
            assert_eq!(decoded, raw, "lossy round-trip for {raw:?} via {encoded:?}");
            assert_eq!(encoded.is_empty(), raw.is_empty());
            encoded
        };

        // Controls are percent-encoded byte-exactly, never normalized to spaces.
        let controls = "A\nB\r\tC\u{0001}D\u{0000}E\u{007F}F";
        let encoded_controls = roundtrip(controls);
        assert!(!encoded_controls.contains('\n'));
        assert!(!encoded_controls.contains('\r'));
        assert!(!encoded_controls.contains('\t'));
        assert!(encoded_controls.contains("%0A"));
        assert!(encoded_controls.contains("%0D"));
        assert!(encoded_controls.contains("%09"));
        assert!(encoded_controls.contains("%00"));
        assert!(encoded_controls.contains("%01"));
        assert!(encoded_controls.contains("%7F"));

        // Formula prefixes encode reversibly and no longer collide with a
        // literal apostrophe payload.
        assert_eq!(roundtrip("=1+2"), "%3D1%2B2");
        assert_eq!(roundtrip("=abc"), "%3Dabc");
        assert_eq!(roundtrip("'=abc"), "%27%3Dabc");
        assert_ne!(escape_csv_meta_value("=abc"), escape_csv_meta_value("'=abc"));
        roundtrip("+cmd");
        roundtrip("-2");
        roundtrip("@SUM(A1)");

        // Free text is never truncated at MAX_CSV_LABEL_LEN.
        let mut long = "a".repeat(MAX_CSV_LABEL_LEN);
        long.push_str("Z,\n中文✓");
        let encoded_long = roundtrip(&long);
        assert!(encoded_long.len() > MAX_CSV_LABEL_LEN);

        // Percent sequences, delimiters and quotes are all lossless.
        let punctuation = "100%2C,\"quoted\"=value+'x';tail";
        let encoded_punctuation = roundtrip(punctuation);
        assert!(encoded_punctuation.contains("%25"));
        assert!(encoded_punctuation.contains("%2C"));
        assert!(encoded_punctuation.contains("%22"));
        assert!(encoded_punctuation.contains("%3D"));
        assert!(encoded_punctuation.contains("%27"));
        assert!(encoded_punctuation.contains("%2B"));
        assert!(encoded_punctuation.contains("%3B"));
        // Non-ASCII UTF-8 passes through unchanged and round-trips.
        roundtrip("设备·中文✓ αβγ");

        // Semicolon-delimited reason lists split unambiguously: a `;` inside a
        // reason is escaped, then each item decodes independently.
        let list = ["alpha;beta", "gamma", "=x,y;z"];
        let encoded_list = list
            .iter()
            .map(|value| escape_csv_meta_value(value))
            .collect::<Vec<_>>()
            .join(";");
        let decoded_list: Vec<String> = encoded_list
            .split(';')
            .map(decode_csv_meta_value)
            .collect();
        assert_eq!(decoded_list, list);

        // End-to-end: CSV metadata lines stay single-line/well-formed and the
        // structured parser restores the exact free-text payloads.
        let raw_reason = "seq-gap,reliability=reliable,time_axis=exact\nFORGED_ROW=1;LOST-POS-42";
        let mut cap = make_continuity_cap(
            p_test_alt_samples(14),
            vec![CaptureGap::boundary(6, raw_reason)],
        );
        cap.device_label = "Device,=\"SUM(A1)\"\r\n'quote'".to_string();
        cap.rate.source = "clock,time_axis=exact;\n=1+2".to_string();
        let m = measure_sample_window(&cap, 0, 0, 14);
        let csv = export_csv(&cap, 0, 14, &m);
        assert!(!csv.contains('\r'));
        assert!(!csv.lines().any(|line| line == "FORGED_ROW=1"));
        let first = csv.lines().next().unwrap();
        let device = first
            .split_once("device=")
            .unwrap()
            .1
            .strip_suffix(')')
            .unwrap();
        assert_eq!(decode_csv_meta_value(device), cap.device_label);
        let mut saw_axis = false;
        let mut saw_continuity = false;
        for line in csv.lines().filter(|line| line.starts_with('#')) {
            if line.starts_with("# Skylight") {
                continue;
            }
            assert!(!line.contains('\r'));
            let fields = parse_csv_meta_pairs(line);
            let mut keys: Vec<&str> = fields.iter().map(|(k, _)| k.as_str()).collect();
            keys.sort_unstable();
            keys.windows(2).for_each(|pair| assert_ne!(pair[0], pair[1], "{line}"));
            if line.starts_with("# time_axis=") {
                saw_axis = true;
                assert_eq!(
                    csv_meta_value(line, "rate_source").as_deref(),
                    Some(cap.rate.source.as_str())
                );
            }
            if line.starts_with("# continuity=") {
                saw_continuity = true;
                // Split the wire payload on the unescaped list separator first,
                // then decode each item independently.
                let wire_reasons = line
                    .split_once(",reasons=")
                    .map(|(_, payload)| payload)
                    .expect("wire reasons field");
                // Structured reasons keep their raw bytes (including CR/LF and
                // any control characters); CSV encodes them losslessly and the
                // wire splits on the raw semicolon list separator only.
                let decoded_items: Vec<String> = wire_reasons
                    .split(';')
                    .map(decode_csv_meta_value)
                    .collect();
                assert!(
                    decoded_items.iter().any(|item| item == raw_reason),
                    "lossless reason round-trip failed: {decoded_items:?} from {line}"
                );
                assert!(decoded_items
                    .iter()
                    .any(|item| item.contains("FORGED_ROW=1") && item.contains('\n')));
            }
        }
        assert!(saw_axis && saw_continuity);

        // End-to-end raw control bytes: window reason and explicit unknown
        // marker with C0/DEL/CR/LF/TAB plus a semicolon list all round-trip
        // byte-exactly from the original source text through the CSV encoder.
        let raw_controls = "reason-start\u{1}\r\n\t\u{7F}reason-end;tail";
        let mut controls_cap = make_continuity_cap(
            p_test_alt_samples(14),
            vec![CaptureGap::boundary(6, raw_controls)],
        );
        controls_cap.device_label = raw_controls.to_string();
        controls_cap.rate.source = raw_controls.to_string();
        let controls_m = measure_sample_window(&controls_cap, 0, 0, 14);
        assert!(
            controls_m.incomplete_reasons.iter().any(|r| r == raw_controls),
            "structured summary must retain raw window reason bytes: {:?}",
            controls_m.incomplete_reasons
        );
        assert!(
            controls_m.global_reasons.iter().any(|r| r == raw_controls),
            "structured summary must retain raw global reason bytes: {:?}",
            controls_m.global_reasons
        );
        let controls_csv = export_csv(&controls_cap, 0, 14, &controls_m);
        assert!(!controls_csv.contains('\r'));
        let controls_first = controls_csv.lines().next().unwrap();
        let controls_device = controls_first
            .split_once("device=")
            .unwrap()
            .1
            .strip_suffix(')')
            .unwrap();
        assert_eq!(decode_csv_meta_value(controls_device), raw_controls);
        let controls_line = controls_csv
            .lines()
            .find(|line| line.starts_with("# continuity="))
            .unwrap();
        let controls_wire = controls_line
            .split_once(",reasons=")
            .map(|(_, payload)| payload)
            .expect("wire reasons field");
        let controls_items: Vec<String> = controls_wire
            .split(';')
            .map(decode_csv_meta_value)
            .collect();
        assert!(
            controls_items.iter().any(|item| item == raw_controls),
            "raw control bytes lost before CSV encoding: {controls_items:?}"
        );
        assert!(controls_items.iter().any(|item| item == "known-gap"));

        // Explicit unknown marker: leading/trailing whitespace and control
        // bytes are preserved verbatim through time-axis reason= and the
        // continuity reason list.
        let marker = " \r\n\t\u{1}  marker-start\u{1}\r\n\t\u{7F}marker-end;tail  \t\u{2}\r\n ";
        let mut explicit_cap = make_continuity_cap(p_test_alt_samples(8), Vec::new());
        explicit_cap.unknown_gap_reason = Some(marker.to_string());
        assert_eq!(
            explicit_cap.unknown_gap_position_reason().as_deref(),
            Some(marker),
            "explicit unknown_gap_reason must not be trimmed or rewritten"
        );
        let explicit_m = measure_sample_window(&explicit_cap, 0, 0, 8);
        assert!(explicit_m
            .incomplete_reasons
            .iter()
            .any(|r| r == marker));
        let explicit_csv = export_csv(&explicit_cap, 0, 8, &explicit_m);
        assert!(!explicit_csv.contains('\r'));
        let explicit_axis = explicit_csv
            .lines()
            .find(|line| line.starts_with("# time_axis="))
            .unwrap();
        let axis_reason = explicit_axis
            .split_once(",reason=")
            .map(|(_, payload)| payload)
            .expect("time-axis reason field");
        assert_eq!(decode_csv_meta_value(axis_reason), marker);
        let explicit_line = explicit_csv
            .lines()
            .find(|line| line.starts_with("# continuity="))
            .unwrap();
        let explicit_wire = explicit_line
            .split_once(",reasons=")
            .map(|(_, payload)| payload)
            .expect("wire reasons field");
        let explicit_items: Vec<String> = explicit_wire
            .split(';')
            .map(decode_csv_meta_value)
            .collect();
        assert!(
            explicit_items.iter().any(|item| item == marker),
            "explicit unknown reason lost bytes in continuity line: {explicit_items:?}"
        );

        // Display boundaries still sanitize to a single physical line.
        let mut state = LogicAnalyzerState::mock(LogicWidth::Bits8);
        state.capture = controls_cap.clone();
        state.cursor_a_idx = 0;
        state.cursor_b_idx = 14;
        *state.meas_cache.borrow_mut() = None;
        let summary = state.summary_text();
        assert!(!summary.contains('\n') && !summary.contains('\r'));
        assert!(summary.contains("reason-start"));
        state.pin_measurement();
        assert!(!state.op_logs.last().unwrap().fact.contains('\n'));
    }

    #[test]
    fn p2_8_segment_rows_emit_exact_sample_domain_metrics() {
        let cap = period_segments_capture();
        let m = measure_sample_window(&cap, 0, 0, 40);
        let csv = export_csv(&cap, 0, 40, &m);
        let seg_lines: Vec<&str> = csv
            .lines()
            .filter(|line| line.starts_with("# segment "))
            .collect();
        assert_eq!(seg_lines.len(), 3);
        assert_eq!(m.segments.len(), 3);

        let avgs: Vec<f64> = seg_lines
            .iter()
            .map(|line| csv_meta_value(line, "period_avg_samples").unwrap().parse().unwrap())
            .collect();
        assert_eq!(avgs, vec![2.0, 9.0, 2.0]);
        let mins: Vec<String> = seg_lines
            .iter()
            .map(|line| csv_meta_value(line, "period_min_samples").unwrap())
            .collect();
        let maxs: Vec<String> = seg_lines
            .iter()
            .map(|line| csv_meta_value(line, "period_max_samples").unwrap())
            .collect();
        let firsts: Vec<String> = seg_lines
            .iter()
            .map(|line| csv_meta_value(line, "period_first_samples").unwrap())
            .collect();
        assert_eq!(mins, vec!["2", "9", "2"]);
        assert_eq!(maxs, vec!["2", "9", "2"]);
        assert_eq!(firsts, vec!["2", "9", "2"]);

        for (line, seg) in seg_lines.iter().zip(m.segments.iter()) {
            assert_eq!(
                csv_meta_value(line, "i0").unwrap(),
                seg.start.to_string()
            );
            assert_eq!(csv_meta_value(line, "i1").unwrap(), seg.end.to_string());
            assert_eq!(
                csv_meta_value(line, "rising").unwrap(),
                seg.rising_edges.to_string()
            );
            assert_eq!(
                csv_meta_value(line, "falling").unwrap(),
                seg.falling_edges.to_string()
            );
            assert_eq!(
                csv_meta_value(line, "period_min_samples").unwrap(),
                seg.period_min_samples.unwrap().to_string()
            );
            assert_eq!(
                csv_meta_value(line, "period_max_samples").unwrap(),
                seg.period_max_samples.unwrap().to_string()
            );
            assert_eq!(
                csv_meta_value(line, "period_first_samples").unwrap(),
                seg.period_first_samples.unwrap().to_string()
            );
            let avg: f64 = csv_meta_value(line, "period_avg_samples")
                .unwrap()
                .parse()
                .unwrap();
            assert!((avg - seg.period_avg_samples.unwrap()).abs() < 1e-3);
            let high: f64 = csv_meta_value(line, "pulse_high_avg_samples")
                .unwrap()
                .parse()
                .unwrap();
            assert!(
                (high - seg.pulse_high_avg_samples.unwrap()).abs() < 1e-3,
                "{line}"
            );
            let low: f64 = csv_meta_value(line, "pulse_low_avg_samples")
                .unwrap()
                .parse()
                .unwrap();
            assert!(
                (low - seg.pulse_low_avg_samples.unwrap()).abs() < 1e-3,
                "{line}"
            );
            let duty: f64 = csv_meta_value(line, "period_duty_pct")
                .unwrap()
                .parse()
                .unwrap();
            assert!(
                (duty - seg.period_duty_pct.unwrap()).abs() < 0.011,
                "{line}"
            );
            assert_eq!(csv_meta_value(line, "short_segment").unwrap(), "false");
            assert_eq!(csv_meta_value(line, "reliability").unwrap(), "reliable");
        }

        // Short segment: all derived period/frequency fields are unavailable
        // and never extrapolated.
        let short_cap = make_continuity_cap(
            p_test_alt_samples(14),
            vec![
                CaptureGap::boundary(6, "seq-gap"),
                CaptureGap::boundary(8, "bad-frame"),
            ],
        );
        let short_m = measure_sample_window(&short_cap, 0, 0, 14);
        let short_csv = export_csv(&short_cap, 0, 14, &short_m);
        let short_lines: Vec<&str> = short_csv
            .lines()
            .filter(|line| line.starts_with("# segment "))
            .collect();
        assert_eq!(short_lines.len(), 3);
        let short_line = short_lines[1];
        assert_eq!(csv_meta_value(short_line, "short_segment").unwrap(), "true");
        assert_eq!(csv_meta_value(short_line, "reliability").unwrap(), "limited");
        for key in [
            "period_avg_samples",
            "period_min_samples",
            "period_max_samples",
            "period_first_samples",
            "freq_hz",
            "period_duty_pct",
        ] {
            assert_eq!(
                csv_meta_value(short_line, key).as_deref(),
                Some("unavailable"),
                "{key} must not extrapolate on a short segment: {short_line}"
            );
        }
        assert!(short_line.contains("period_avg_samples=unavailable"));
        assert!(short_line.contains("freq_hz=unavailable"));
    }

    #[test]
    fn p3_raw_reversed_gap_without_normalize_fails_closed() {
        let raw_reversed = CaptureGap {
            start_sample: 8,
            end_sample: 2,
            at_sample: 8,
            reasons: vec!["raw-bad".to_string()],
            taint_to_end: false,
            overflow: false,
            aligned: true,
        };
        let cap = make_continuity_cap(p_test_alt_samples(12), vec![raw_reversed]);
        assert!(cap.gaps[0].end_sample < cap.gaps[0].start_sample);

        // Every window — including zero-width cursor windows before and after
        // the malformed range — must fail closed through the same repaired
        // taint-suffix semantics, without requiring normalize_gaps() first.
        for (start, end) in [(0usize, 7usize), (7, 7), (0, 0), (11, 12)] {
            let m = measure_sample_window(&cap, 0, start, end);
            assert!(!m.reliable, "[{start},{end})");
            assert_eq!(
                m.reliability,
                MeasurementReliability::Unmeasurable,
                "[{start},{end})"
            );
            assert!(m.dt_us.is_none(), "[{start},{end})");
            assert!(
                m.incomplete_reasons
                    .iter()
                    .any(|r| r.contains("invalid-excluded-range(start=8,end=2)")),
                "[{start},{end}) omitted marker: {:?}",
                m.incomplete_reasons
            );
            match cap.continuity_in(start, end) {
                CaptureContinuity::Known {
                    segments,
                    gap_ranges,
                    crosses_gap,
                } => {
                    assert!(segments.is_empty(), "[{start},{end}) segments={segments:?}");
                    assert!(crosses_gap, "[{start},{end}) must cross the repaired gap");
                    assert!(
                        gap_ranges.iter().any(|gap| gap.taint_to_end
                            && gap.reasons.iter().any(|r| {
                                r == "invalid-excluded-range(start=8,end=2)"
                            })),
                        "[{start},{end}) omitted taint/marker: {gap_ranges:?}"
                    );
                }
                other => panic!(
                    "raw reversed range must fail closed for [{start},{end}): {other:?}"
                ),
            }
        }

        let m = measure_sample_window(&cap, 0, 0, 7);
        assert!(!cap.absolute_time_axis_available());
        let csv = export_csv(&cap, 0, 7, &m);
        assert!(csv.contains("# time_axis=sample_index_only"));
        assert!(!csv.contains("sample_index,time_us"));

        // Ordinary zero-width windows in a clean capture keep their existing
        // reliable/empty-continuity semantics.
        let clean = make_continuity_cap(p_test_alt_samples(12), Vec::new());
        let clean_zero = measure_sample_window(&clean, 0, 2, 2);
        assert!(clean_zero.reliable);
        assert_eq!(clean_zero.reliability, MeasurementReliability::Reliable);
        match clean.continuity_in(2, 2) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(segments.is_empty());
                assert!(gap_ranges.is_empty());
                assert!(!crosses_gap);
            }
            other => panic!("clean zero window must stay known: {other:?}"),
        }

        // normalize_gaps() keeps producing the same fail-closed semantics.
        let mut normalized = cap.clone();
        normalized.normalize_gaps();
        assert!(normalized.gaps[0].taint_to_end);
        assert!(normalized.gaps[0]
            .reasons
            .iter()
            .any(|r| r == "invalid-excluded-range(start=8,end=2)"));
        let nm = measure_sample_window(&normalized, 0, 0, 7);
        assert!(!nm.reliable);
        assert!(nm.dt_us.is_none());
    }

    #[test]
    fn p1_6_half_open_coverage_and_gap_level_ovr_sentinel_regressions() {
        let samples = p_test_alt_samples(16);

        // P1 (a): half-open excluded range [6,10) — only positions with a real
        // sample intersection may reconcile dropped_bytes. (10,10)/(10,11)
        // touch or start at the exclusive end; (11,12) starts after it.
        let mut dropped = HardwareCounters::default();
        dropped.dropped_bytes = 4;
        let mut drop_cap = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::excluded_range(6, 10, 6, "dma-drop")],
            dropped,
        );
        drop_cap.dropped_bytes_located = true;
        for position in [(10usize, 10usize), (10, 11), (11, 12)] {
            drop_cap.dropped_byte_coverage =
                Some(GapLossCoverage::for_ranges(4, vec![position]));
            assert!(
                drop_cap.unknown_gap_position_reason().is_some(),
                "position {position:?} must not prove [6,10)"
            );
            let m = measure_sample_window(&drop_cap, 0, 0, 4);
            assert!(matches!(
                m.continuity,
                MeasurementContinuity::UnknownGaps { .. }
            ));
            assert!(!m.reliable);
            assert!(m.dt_us.is_none());
        }
        drop_cap.dropped_byte_coverage = Some(GapLossCoverage::for_ranges(4, vec![(6, 10)]));
        assert!(drop_cap.unknown_gap_position_reason().is_none());
        let local = measure_sample_window(&drop_cap, 0, 0, 4);
        assert!(local.reliable);
        assert_eq!(local.dt_us, Some(4.0));

        // Start-adjacent/no-overlap negative control: position (0,6) ends at
        // the exclusive start of a nonzero range [6,10) and is rejected.
        drop_cap.dropped_byte_coverage = Some(GapLossCoverage::for_ranges(4, vec![(0, 6)]));
        assert!(drop_cap.unknown_gap_position_reason().is_some());

        // Half-open seq range [4,6): (6,6) only touches the exclusive end.
        let mut seq_counters = HardwareCounters::default();
        seq_counters.seq_gaps = 2;
        let mut seq_range = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::excluded_range(4, 6, 4, "seq-gap")],
            seq_counters.clone(),
        );
        seq_range.seq_gaps_located = true;
        for position in [(6usize, 6usize), (6, 7), (7, 8)] {
            seq_range.seq_gap_coverage = Some(GapLossCoverage::for_ranges(2, vec![position]));
            assert!(
                seq_range.unknown_gap_position_reason().is_some(),
                "position {position:?} must not prove [4,6)"
            );
        }
        seq_range.seq_gap_coverage = Some(GapLossCoverage::for_ranges(2, vec![(4, 6)]));
        assert!(seq_range.unknown_gap_position_reason().is_none());

        // True zero-width seq boundary at 4 stays addressable by (4,4).
        let mut seq_point = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "seq-gap")],
            seq_counters,
        );
        seq_point.seq_gaps_located = true;
        seq_point.seq_gap_coverage = Some(GapLossCoverage::for_ranges(2, vec![(4, 4)]));
        assert!(seq_point.unknown_gap_position_reason().is_none());
        assert!(measure_sample_window(&seq_point, 0, 0, 4).reliable);

        // P1 (b): gap-level break-table-overflow sentinel exclusion for mixed
        // reasons on BOTH the legacy boolean and structured coverage paths.
        for reasons in [
            vec!["break-table-overflow".to_string(), "ovr".to_string()],
            vec!["ovr".to_string(), "break-table-overflow".to_string()],
            vec!["break-table-overflow-ovr".to_string()],
        ] {
            let mut counters = HardwareCounters::default();
            counters.ovr = 1;
            let mut sentinel_gap = CaptureGap::taint_to_end(4, "break-table-overflow");
            sentinel_gap.reasons = reasons.clone();
            let mut legacy = make_continuity_cap_full(
                samples.clone(),
                vec![sentinel_gap.clone()],
                counters,
            );
            legacy.ovr_located = true;
            assert!(
                legacy
                    .unknown_gap_position_reason()
                    .unwrap()
                    .contains("unreconciled ovr=1"),
                "legacy OVR proof accepted sentinel reasons={reasons:?}"
            );
            let mut structured = legacy.clone();
            structured.ovr_coverage =
                Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
            assert!(
                structured
                    .unknown_gap_position_reason()
                    .unwrap()
                    .contains("unreconciled ovr=1"),
                "structured OVR coverage accepted sentinel reasons={reasons:?}"
            );
        }

        // Hardware overflow positive control (legacy and structured).
        let mut ovr_counters = HardwareCounters::default();
        ovr_counters.ovr = 1;
        let mut hardware = make_continuity_cap_full(
            samples.clone(),
            vec![CaptureGap::boundary(4, "hardware-overflow")],
            ovr_counters.clone(),
        );
        hardware.ovr_located = true;
        assert!(hardware.unknown_gap_position_reason().is_none());
        hardware.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(hardware.unknown_gap_position_reason().is_none());

        // Real OVR and the sentinel must be submitted as separate gaps.
        let mut separate = make_continuity_cap_full(
            samples,
            vec![
                CaptureGap::taint_to_end(8, "break-table-overflow"),
                CaptureGap::boundary(4, "ovr"),
            ],
            ovr_counters,
        );
        separate.ovr_located = true;
        separate.ovr_coverage = Some(GapLossCoverage::for_ranges(1, vec![(4, 4)]));
        assert!(separate.unknown_gap_position_reason().is_none());
    }

    #[test]
    fn p2_10_window_reason_raw_control_bytes_survive_to_csv_end_to_end() {
        let raw_reason = "reason-start\u{1}\r\n\t\u{7F}reason-end;tail";
        let mut cap = make_continuity_cap(
            p_test_alt_samples(14),
            vec![CaptureGap::boundary(6, raw_reason)],
        );
        let m = measure_sample_window(&cap, 0, 0, 14);
        assert!(m.incomplete_reasons.iter().any(|r| r == raw_reason));
        assert!(m.global_reasons.iter().any(|r| r == raw_reason));
        let csv = export_csv(&cap, 0, 14, &m);
        assert!(!csv.contains('\r'));
        let line = csv
            .lines()
            .find(|line| line.starts_with("# continuity="))
            .unwrap();
        let wire = line
            .split_once(",reasons=")
            .map(|(_, payload)| payload)
            .unwrap();
        let decoded: Vec<String> = wire.split(';').map(decode_csv_meta_value).collect();
        assert!(decoded.iter().any(|item| item == raw_reason), "{decoded:?}");
        assert!(decoded.iter().any(|item| item == "known-gap"));
        // The wire payload itself never carries raw control bytes or raw
        // semicolon list separators from the reason text.
        assert!(wire
            .bytes()
            .all(|b| b != b'\r' && b != b'\n' && b != b'\t' && b != 0x01 && b != 0x7F));

        // Bottom bar / summary / bookmark stay single-line and sanitized.
        let state = la_with_capture(cap.clone(), 0, 14);
        let els = render_la(state, 1280.0, 820.0);
        for el in &els {
            if let Some(txt) = el.text.as_deref() {
                assert!(!txt.contains('\n') && !txt.contains('\r'), "{txt:?}");
            }
        }
        let mut la = LogicAnalyzerState::mock(LogicWidth::Bits8);
        la.capture = cap;
        la.cursor_a_idx = 0;
        la.cursor_b_idx = 14;
        *la.meas_cache.borrow_mut() = None;
        let summary = la.summary_text();
        assert!(!summary.contains('\n') && !summary.contains('\r'));
        la.pin_measurement();
        assert!(!la.op_logs.last().unwrap().fact.contains('\n'));
    }

    fn count_continuity_excluded_comparisons<R>(f: impl FnOnce() -> R) -> (R, usize) {
        CONTINUITY_EXCLUDED_COMPARISONS.with(|c| c.set(0));
        let result = f();
        let comparisons = CONTINUITY_EXCLUDED_COMPARISONS.with(|c| c.get());
        (result, comparisons)
    }

    fn make_disjoint_excluded_capture(gap_count: usize) -> LogicCapture {
        // Place each 1-sample excluded gap at [3k + 2, 3k + 3), leaving g + 1
        // continuous 2-sample segments in [0, 3g + 2).
        let len = gap_count * 3 + 2;
        let gaps: Vec<CaptureGap> = (0..gap_count)
            .map(|k| {
                let start = k * 3 + 2;
                CaptureGap::excluded_range(start, start + 1, start, "seq-gap")
            })
            .collect();
        make_continuity_cap(vec![0u16; len], gaps)
    }

    fn expected_disjoint_segments(gap_count: usize) -> Vec<SampleSegment> {
        (0..=gap_count)
            .map(|k| SampleSegment {
                start: k * 3,
                end: k * 3 + 2,
            })
            .collect()
    }

    #[test]
    fn continuity_in_linear_scan_matches_disjoint_gap_count_and_measurement_path() {
        let mut counts = Vec::new();
        for gap_count in [100usize, 1000usize] {
            let cap = make_disjoint_excluded_capture(gap_count);
            let len = cap.samples.len();
            let expected = expected_disjoint_segments(gap_count);

            let (continuity, comparisons) =
                count_continuity_excluded_comparisons(|| cap.continuity_in(0, len));
            match continuity {
                CaptureContinuity::Known {
                    segments,
                    gap_ranges,
                    crosses_gap,
                } => {
                    assert!(crosses_gap);
                    assert_eq!(gap_ranges.len(), gap_count);
                    assert_eq!(segments.len(), gap_count + 1);
                    assert_eq!(segments, expected);
                }
                other => panic!("expected known continuity, got {other:?}"),
            }
            // Previously O(g^2): 15_150 comparisons at g=100 and 1_501_500 at g=1000.
            // With monotonic excluded index advancement: 2 * g comparisons exactly.
            assert_eq!(
                comparisons,
                gap_count * 2,
                "gap_count={gap_count} comparisons={comparisons}"
            );
            counts.push(comparisons);

            // Also verify the LogicAnalyzerState::measurement() call path.
            let state = la_with_capture(cap, 0, len);
            let la = state.logic_analyzer.as_ref().unwrap();
            let (summary, meas_comparisons) =
                count_continuity_excluded_comparisons(|| la.measurement());
            assert_eq!(summary.gap_count, gap_count);
            assert_eq!(summary.segment_count, gap_count + 1);
            assert_eq!(summary.segments.len(), gap_count + 1);
            assert_eq!(meas_comparisons, gap_count * 2);
            for (seg, exp) in summary.segments.iter().zip(expected.iter()) {
                assert_eq!((seg.start, seg.end), (exp.start, exp.end));
            }
        }
        assert_eq!(counts[1], counts[0] * 10);
    }

    #[test]
    fn continuity_in_multi_gap_boundaries_preserve_exact_segments() {
        // Overlapping + adjacent excluded ranges, zero-width breaks inside kept,
        // inside excluded, and on excluded boundaries, plus a taint_to_end suffix.
        let mut gaps = vec![
            CaptureGap::taint_to_end(24, "break-table-overflow"),
            CaptureGap::boundary(26, "break-in-taint"),
            CaptureGap::boundary(20, "kept-split"),
            CaptureGap::excluded_range(12, 16, 12, "adj-right"),
            CaptureGap::excluded_range(8, 12, 8, "adj-left"),
            CaptureGap::excluded_range(10, 14, 10, "overlap-mid"),
            CaptureGap::boundary(11, "break-in-excluded"),
            CaptureGap::boundary(16, "break-at-ex-end"),
            CaptureGap::boundary(8, "break-at-ex-start"),
            CaptureGap::boundary(4, "kept-split-early"),
            CaptureGap::excluded_range(0, 2, 0, "leading-excluded"),
            CaptureGap::boundary(0, "break-at-origin"),
        ];
        // Intentionally unsorted input order.
        gaps.reverse();
        let cap = make_continuity_cap(vec![0u16; 30], gaps);

        // Full capture view.
        let (full, full_comparisons) =
            count_continuity_excluded_comparisons(|| cap.continuity_in(0, 30));
        match full {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert!(crosses_gap);
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 2, end: 4 },
                        SampleSegment { start: 4, end: 8 },
                        SampleSegment { start: 16, end: 20 },
                        SampleSegment { start: 20, end: 24 },
                    ]
                );
            }
            other => panic!("expected known continuity, got {other:?}"),
        }
        assert!(full_comparisons <= 20, "full_comparisons={full_comparisons}");

        // Window starting and ending strictly inside merged excluded ranges.
        match cap.continuity_in(9, 25) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert!(crosses_gap);
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 16, end: 20 },
                        SampleSegment { start: 20, end: 24 },
                    ]
                );
            }
            other => panic!("expected known continuity, got {other:?}"),
        }

        // Window entirely inside merged excluded range [8, 16).
        match cap.continuity_in(9, 15) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert!(crosses_gap);
                assert!(segments.is_empty());
            }
            other => panic!("expected known continuity, got {other:?}"),
        }

        // Window bounded exactly by zero-width breaks [4, 8): continuous, no split.
        match cap.continuity_in(4, 8) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(!crosses_gap);
                assert!(gap_ranges.is_empty());
                assert_eq!(segments, vec![SampleSegment { start: 4, end: 8 }]);
            }
            other => panic!("expected known continuity, got {other:?}"),
        }

        // Trailing excluded range touching window end [20, 26).
        match cap.continuity_in(20, 26) {
            CaptureContinuity::Known {
                segments,
                crosses_gap,
                ..
            } => {
                assert!(crosses_gap);
                assert_eq!(segments, vec![SampleSegment { start: 20, end: 24 }]);
            }
            other => panic!("expected known continuity, got {other:?}"),
        }
    }

    #[test]
    fn continuity_in_exact_boundary_and_empty_merged_cases() {
        // Excluded gaps covering the entire capture end-to-end when merged.
        let covered = make_continuity_cap(
            vec![0u16; 9],
            vec![
                CaptureGap::excluded_range(0, 3, 0, "g0"),
                CaptureGap::excluded_range(3, 6, 3, "g1"),
                CaptureGap::excluded_range(6, 9, 6, "g2"),
            ],
        );
        match covered.continuity_in(0, 9) {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(crosses_gap);
                assert_eq!(gap_ranges.len(), 3);
                assert!(segments.is_empty());
            }
            other => panic!("expected known continuity, got {other:?}"),
        }

        // Non-excluded zero-width breaks only: merged_excluded is empty, 0 comparisons.
        let breaks_only = make_continuity_cap(
            vec![0u16; 12],
            vec![
                CaptureGap::boundary(3, "b0"),
                CaptureGap::boundary(6, "b1"),
                CaptureGap::boundary(9, "b2"),
            ],
        );
        let (continuity, comparisons) =
            count_continuity_excluded_comparisons(|| breaks_only.continuity_in(0, 12));
        assert_eq!(comparisons, 0);
        match continuity {
            CaptureContinuity::Known {
                segments,
                gap_ranges,
                crosses_gap,
            } => {
                assert!(crosses_gap);
                assert_eq!(gap_ranges.len(), 3);
                assert_eq!(
                    segments,
                    vec![
                        SampleSegment { start: 0, end: 3 },
                        SampleSegment { start: 3, end: 6 },
                        SampleSegment { start: 6, end: 9 },
                        SampleSegment { start: 9, end: 12 },
                    ]
                );
            }
            other => panic!("expected known continuity, got {other:?}"),
        }
    }
}
