//! 日志模型层（R4 Standards 2 拆分）：稳定行模型、追加/溢出、暂停/复制、
//! 搜索/HEX 投影与格式化。行为与拆分前 `main.rs` 完全一致（纯结构移动）。
use std::ops::Range;
use std::{cell::RefCell, collections::VecDeque, rc::Rc};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::{LINE_BYTES, MAX_LINES, State, TOTAL_LINES};

/// 稳态行：`seq` 是模型里的稳定行号（溢出丢最旧行后存活行不变，虚拟行 key 用它）。
#[derive(Clone)]
pub(crate) struct LogLine {
    pub(crate) seq: u64,
    pub(crate) text: Rc<String>,
    pub(crate) identity: u64,
}

impl LogLine {
    pub(crate) fn new(seq: u64, text: String) -> Self {
        static NEXT_ID: AtomicU64 = AtomicU64::new(1);
        Self { seq, text: Rc::new(text), identity: NEXT_ID.fetch_add(1, Ordering::Relaxed) }
    }
}

/// Only the current document is cached; selection owns its frozen Rc independently.
#[derive(Default)]
pub(crate) struct CopySnapshot {
    cache: RefCell<Option<((u64, usize, bool), Rc<Vec<Rc<String>>>)>>,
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
        self.visible_count() + if self.flashing { 3 } else { 0 }
    }

    /// 头部「N 行」按现有版模型口径显示缓冲总行数（暂停时也包含待显示的新日志）。
    pub(crate) fn line_total_rows(&self) -> usize {
        self.lines.len() + if self.flashing { 3 } else { 0 }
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

    pub(crate) fn row_text(&self, i: usize) -> String {
        let visible = self.visible_count();
        if i < visible {
            return self.lines.get(i).map(|line| line.text.as_ref().clone()).unwrap_or_default();
        }
        if self.flashing {
            if i == visible {
                return "benchmark-simulation started; serial session suspended for esptool.".to_string();
            }
            let percent = (i - visible - 1) * 10;
            return format!("SIMULATED {percent}%");
        }
        String::new()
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
        let key = (self.log_revision, self.visible_count(), self.flashing);
        let mut cache = self.copy_snapshot.cache.borrow_mut();
        if let Some((old, rows)) = cache.as_ref() {
            if *old == key { return rows.clone(); }
        }
        let mut rows: Vec<_> = self.lines.iter().take(key.1).map(|line| line.text.clone()).collect();
        if self.flashing {
            for i in key.1..self.total_rows() { rows.push(Rc::new(self.row_text(i))); }
        }
        let rows = Rc::new(rows);
        *cache = Some((key, rows.clone()));
        rows
    }

    pub(crate) fn search_term(&self) -> &str {
        self.search.text.trim()
    }

    pub(crate) fn send_placeholder(&self) -> &'static str {
        if self.host_mode && crate::serial::target(self).is_none() {
            "当前会话不可发送"
        } else if self.flashing {
            "烧录中，串口暂停，不能发送"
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
