//! 日志模型层（R4 Standards 2 拆分）：稳定行模型、追加/溢出、暂停/复制、
//! 搜索/HEX 投影与格式化。行为与拆分前 `main.rs` 完全一致（纯结构移动）。
use std::ops::Range;
use std::{cell::RefCell, collections::VecDeque, rc::Rc};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::{LINE_BYTES, MAX_LINES, State, TOTAL_LINES};

/// 日志行来源（B5）：保留 Host 日志流的 `source`，窗口按它显示来源标记。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum LogSource {
    Serial,
    Flash,
    Agent,
    Human,
    Device,
}

impl LogSource {
    pub(crate) fn from_host(value: &str) -> Self {
        match value {
            "flash" => Self::Flash,
            "agent" => Self::Agent,
            "human" => Self::Human,
            "device" => Self::Device,
            _ => Self::Serial,
        }
    }
}

/// 稳态行：`seq` 是模型里的稳定行号（溢出丢最旧行后存活行不变，虚拟行 key 用它）。
#[derive(Clone)]
pub(crate) struct LogLine {
    pub(crate) seq: u64,
    pub(crate) text: Rc<String>,
    pub(crate) identity: u64,
    pub(crate) source: LogSource,
}

impl LogLine {
    pub(crate) fn new(seq: u64, text: String) -> Self {
        Self::with_source(seq, text, LogSource::Serial)
    }

    pub(crate) fn with_source(seq: u64, text: String, source: LogSource) -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self { seq, text: Rc::new(text), identity: NEXT_ID.fetch_add(1, Ordering::Relaxed), source }
    }
}

/// Only the current document is cached; selection owns its frozen Rc independently.
#[derive(Default)]
pub(crate) struct CopySnapshot {
    cache: RefCell<Option<((u64, usize), Rc<Vec<Rc<String>>>)>>,
}

pub(crate) fn fixture_line(index: usize) -> String {
    let mut line = format!("B{index:08} ");
    line.extend(std::iter::repeat_n('x', LINE_BYTES - line.len()));
    line
}

pub(crate) fn fixture_line_entry(seq: u64) -> LogLine {
    LogLine::new(seq, fixture_line(seq as usize))
}

pub(crate) fn fixture_lines() -> VecDeque<LogLine> {
    (0..TOTAL_LINES as u64).map(fixture_line_entry).collect()
}

impl State {
    pub(crate) fn visible_count(&self) -> usize {
        if self.paused {
            self.lines.len().saturating_sub(self.pending_count)
        } else {
            self.lines.len()
        }
    }

    pub(crate) fn total_rows(&self) -> usize {
        self.visible_count()
    }

    /// 头部「N 行」按现有版模型口径显示缓冲总行数（暂停时也包含待显示的新日志）。
    pub(crate) fn line_total_rows(&self) -> usize {
        self.lines.len()
    }

    /// B5：当前缓冲里来自烧录（`source:"flash"`）的行数（真实数据，非合成进度）。
    pub(crate) fn flash_line_count(&self) -> usize {
        self.lines.iter().filter(|line| line.source == LogSource::Flash).count()
    }

    pub(crate) fn append_line(&mut self) {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.lines.push_back(fixture_line_entry(seq));
        if self.lines.len() > MAX_LINES {
            self.lines.pop_front();
        }
        if self.paused {
            self.pending_count = self.pending_count.saturating_add(1).min(MAX_LINES);
        }
        self.log_revision = self.log_revision.wrapping_add(1);
    }

    pub(crate) fn append_perf_line(&mut self) {
        let seq = self.next_seq;
        self.next_seq += 1;
        let mut text = format!("B{seq:08} ");
        text.extend(std::iter::repeat_n('x', 990 - text.len()));
        self.lines.push_back(LogLine::new(seq, text));
        if self.lines.len() > MAX_LINES {
            self.lines.pop_front();
        }
        if self.paused {
            self.pending_count = self.pending_count.saturating_add(1).min(MAX_LINES);
        }
        self.log_revision = self.log_revision.wrapping_add(1);
    }

    pub(crate) fn copy_payload(&self) -> String {
        let rows = self.copy_snapshot();
        let mut out = String::new();
        for (i, text) in rows.iter().enumerate() {
            if i > 0 { out.push('\n'); }
            out.push_str(text);
        }
        out
    }

    pub(crate) fn copy_snapshot(&self) -> Rc<Vec<Rc<String>>> {
        let key = (self.log_revision, self.visible_count());
        let mut cache = self.copy_snapshot.cache.borrow_mut();
        if let Some((old, rows)) = cache.as_ref() {
            if *old == key { return rows.clone(); }
        }
        let rows = Rc::new(self.lines.iter().take(key.1).map(|line| line.text.clone()).collect::<Vec<_>>());
        *cache = Some((key, rows.clone()));
        rows
    }

    pub(crate) fn search_term(&self) -> &str {
        self.search.text.trim()
    }

    pub(crate) fn send_placeholder(&self) -> &'static str {
        if crate::flash::flashing_now(self) {
            "烧录中，串口暂停，不能发送"
        } else if self.host_mode && crate::serial::target(self).is_none() {
            "当前会话不可发送"
        } else {
            "输入要发送的内容…"
        }
    }
}

pub(crate) fn with_commas(value: usize) -> String {
    let digits = value.to_string();
    let mut out = String::new();
    for (i, ch) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(ch);
    }
    out
}

pub(crate) fn format_rate(bps: u32) -> String {
    if bps == 0 {
        "0 B/s".to_string()
    } else {
        format!("{bps} B/s")
    }
}

pub(crate) fn match_ranges(text: &str, term: &str) -> Vec<Range<usize>> {
    let term = term.trim();
    if term.is_empty() {
        return Vec::new();
    }
    let lower_text = text.to_lowercase();
    let lower_term = term.to_lowercase();
    if lower_text.len() != text.len() || lower_term.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut start = 0;
    while let Some(pos) = lower_text[start..].find(&lower_term) {
        let a = start + pos;
        let b = a + lower_term.len();
        if !text.is_char_boundary(a) || !text.is_char_boundary(b) {
            break;
        }
        out.push(a..b);
        start = b;
    }
    out
}

pub(crate) fn format_hex_bytes(text: &str) -> String {
    let bytes = text.as_bytes();
    let limit = bytes.len().min(2048);
    let mut out = String::new();
    for (index, byte) in bytes[..limit].iter().enumerate() {
        if index > 0 {
            out.push(' ');
        }
        out.push_str(&format!("{byte:02x}"));
    }
    if bytes.len() > limit {
        out.push_str(" …");
    }
    out
}

pub(crate) fn truncate_tab_name(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() > 8 {
        let mut out: String = chars[..8].iter().collect();
        out.push('…');
        out
    } else {
        value.to_string()
    }
}

/// R2 27：旧 model-helpers.js `parseAnsiSegments` 的 SGR 配色子集。
/// 返回（去转义后的文本段, 颜色码 30-37/90-97）。
pub(crate) fn ansi_segments(text: &str) -> Vec<(String, Option<u8>)> {
    let chars: Vec<char> = text.chars().collect();
    if !chars.iter().any(|c| (*c as u32) < 0x20 && *c != '\t' && *c != '\n') {
        return vec![(text.to_string(), None)];
    }
    let mut out: Vec<(String, Option<u8>)> = Vec::new();
    let mut plain = String::new();
    let mut color: Option<u8> = None;
    let mut i = 0usize;
    while i < chars.len() {
        let c = chars[i];
        if c == '\u{1b}' && i + 1 < chars.len() {
            let next = chars[i + 1];
            if next == '[' {
                let mut end = i + 2;
                while end < chars.len() && (chars[end] as u32) < 0x40 {
                    end += 1;
                }
                if end >= chars.len() {
                    break;
                }
                if chars[end] == 'm' {
                    if !plain.is_empty() {
                        out.push((std::mem::take(&mut plain), color));
                    }
                    let raw: String = chars[i + 2..end].iter().collect();
                    let codes: Vec<u8> = if raw.is_empty() {
                        vec![0]
                    } else {
                        raw.split(';')
                            .map(|x| x.parse::<u8>().unwrap_or(0))
                            .collect()
                    };
                    for code in codes {
                        if code == 0 || code == 39 {
                            color = None;
                        } else if (30..=37).contains(&code) || (90..=97).contains(&code) {
                            color = Some(code);
                        }
                    }
                }
                i = end + 1;
                continue;
            }
            if next == ']' {
                let mut end = i + 2;
                while end < chars.len() && chars[end] != '\u{7}' {
                    if chars[end] == '\u{1b}' && end + 1 < chars.len() && chars[end + 1] == '\\' {
                        break;
                    }
                    end += 1;
                }
                i = (end + 2).min(chars.len());
                continue;
            }
            i += 2;
            continue;
        }
        if c == '\u{8}' {
            plain.pop();
            i += 1;
            continue;
        }
        if (c as u32) < 0x20 && c != '\t' && c != '\n' {
            i += 1;
            continue;
        }
        plain.push(c);
        i += 1;
    }
    if !plain.is_empty() {
        out.push((plain, color));
    }
    out.retain(|(text, _)| !text.is_empty());
    out
}

/// R2 27：折行占几行（CJK 按 2 格、tab 按 8 格，与旧 log-view.js visualLength 一致）。
pub(crate) fn visual_length(text: &str) -> usize {
    let mut width = 0usize;
    for ch in text.chars() {
        let code = ch as u32;
        if code == 9 {
            width += 8;
        } else if (0x1100..=0x115f).contains(&code)
            || (0x2e80..=0xa4cf).contains(&code)
            || (0xac00..=0xd7a3).contains(&code)
            || (0xf900..=0xfaff).contains(&code)
            || (0xfe30..=0xfe4f).contains(&code)
            || (0xff00..=0xff60).contains(&code)
            || (0xffe0..=0xffe6).contains(&code)
        {
            width += 2;
        } else {
            width += 1;
        }
    }
    width
}

/// R2 27：已量到列宽（log_wrap_cols > 0）时按列数贪心折行，否则 1 行（单行省略）。
pub(crate) fn log_wrap_row_count(text: &str, cols: usize) -> usize {
    if cols == 0 {
        return 1;
    }
    let width = visual_length(text).max(1);
    width.div_ceil(cols).max(1)
}

pub(crate) fn log_row_height(text: &str, cols: usize) -> f32 {
    let rows = log_wrap_row_count(text, cols);
    if rows <= 1 {
        27.0
    } else {
        27.0 + (rows - 1) as f32 * 19.8
    }
}
