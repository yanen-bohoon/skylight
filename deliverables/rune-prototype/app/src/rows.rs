//! P2 统一日志行管线：主日志视口与副栏共用不可变行内容投影、有界行缓存与虚拟行 key。
//!
//! - `RowContent` 只依赖行内容与投影选项（HEX / ESP 解析 / 折行列数），与主题和选中态无关；
//!   普通文本行直接共享 `LogLine.text` 的 `Rc<str>`，避免整行 `to_string()` 复制。
//! - `RowKey` 覆盖所有影响行元素绘制/交互的选项（作用域、行身份、时间/级别列、折行、主题、
//!   选中、搜索高亮词、字体 token）。
//! - `RowCache` 是固定容量的 LRU（行元素 + 行内容两层）；主日志与副栏共用同一缓存实例，
//!   主题切换只清行元素（内容投影与主题无关），会话切换/清空显式清空。
//! - `VtRowCache` 是终端网格（串口 VT / SSH）的行缓存，键含后台快照行签名与代次；
//!   代次切换只清理该面板旧代次条目，容量固定。
use std::collections::HashMap;
use std::hash::Hash;
use std::ops::Range;
use std::rc::Rc;

use rune::{El, Span, TextHighlight};

use crate::log_model::{
    ansi_segments, format_hex_bytes, log_row_height, match_ranges, parse_esp_log_line, LogLine,
    LogSource,
};

/// 行元素 / 内容 / 终端行缓存容量（有界 LRU）。
pub(crate) const ROW_CACHE_CAPACITY: usize = 512;
pub(crate) const CONTENT_CACHE_CAPACITY: usize = 4096;
pub(crate) const VT_ROW_CACHE_CAPACITY: usize = 2048;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RowScope {
    Main,
    Split,
}

/// 行内容投影的缓存键。`identity` 是 `LogLine` 的唯一内容修订号。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct ContentKey {
    pub(crate) scope: RowScope,
    pub(crate) identity: u64,
    pub(crate) hex: bool,
    pub(crate) parse: bool,
    pub(crate) wrap_cols: usize,
}

/// 统一行元素使用的字体 token（显式进入 RowKey，避免不同字体共用同一缓存项）。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RowFont {
    Mono12Log,
    Mono12,
}

/// 行在所属列表里的稳定键身份（主日志 = seq；副栏 = 会话 id）。
/// 副栏虚拟行 key 的缓冲枚举下标由 `emit_split_key` 单独生成：溢出丢弃最旧行时下标会前移，
/// 但同一行身份/内容不变，行缓存仍可复用（根 key 由虚拟行运行时按 key 回调覆盖）。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) enum RowLineKey {
    Main { seq: u64 },
    Split { id: Rc<str> },
}

/// 主日志/副栏渲染行元素的完整缓存键。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct RowKey {
    pub(crate) content: ContentKey,
    pub(crate) line: RowLineKey,
    pub(crate) font: RowFont,
    pub(crate) show_time: bool,
    pub(crate) show_level: bool,
    pub(crate) dark: bool,
    pub(crate) selected: bool,
    /// 搜索命中行才带词条；未命中行始终为 None，切换搜索词时未命中行仍命中缓存。
    pub(crate) highlight: Option<Rc<str>>,
}

/// ESP 解析出的 `(device_time)` 标签与 `tag:` 前缀（避开对原始行的重复解析）。
pub(crate) struct ParsedRow {
    pub(crate) device_time: u64,
    pub(crate) tag: Rc<str>,
}

/// ANSI 彩色片段（字节区间 + SGR 颜色码）；颜色到主题色映射在行元素构建时完成。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct ColorSpan {
    pub(crate) start: u32,
    pub(crate) end: u32,
    pub(crate) code: u8,
}

/// 不可变行内容投影：与主题无关，可在主日志/副栏及主题切换间复用。
pub(crate) struct RowContent {
    pub(crate) display: Rc<str>,
    pub(crate) color_spans: Rc<[ColorSpan]>,
    pub(crate) parsed: Option<ParsedRow>,
    pub(crate) level: Option<char>,
    pub(crate) source: LogSource,
    pub(crate) row_height: f32,
    pub(crate) hex: bool,
    pub(crate) scope: RowScope,
}

/// 缓存行条目：构建好的行元素（命中时直接克隆 El，子节点共享）。
pub(crate) struct RowEntry {
    pub(crate) el: El,
}

/// 从 `LogLine` 构建内容投影（行为与 P1 `log_viewport_inner` / `split_pane_inner` 一致）。
pub(crate) fn build_content(line: &LogLine, key: ContentKey) -> RowContent {
    if key.scope == RowScope::Split {
        // 副栏保持旧行为：直接显示原始行文本（不剥离 ANSI、不做 ESP 解析），与行共享 Rc。
        return RowContent {
            display: Rc::clone(&line.text),
            color_spans: Rc::from([]),
            parsed: None,
            level: None,
            source: line.source,
            row_height: 0.0,
            hex: false,
            scope: RowScope::Split,
        };
    }
    let raw = &*line.text;
    let has_control = raw
        .chars()
        .any(|c| (c as u32) < 0x20 && c != '\t' && c != '\n');
    let mut stripped: Option<String> = None;
    let mut color_spans: Vec<ColorSpan> = Vec::new();
    if has_control && !key.hex {
        let segments = ansi_segments(raw);
        let mut out = String::new();
        let mut offset = 0usize;
        for (piece, code) in &segments {
            if let Some(code) = *code {
                color_spans.push(ColorSpan {
                    start: offset as u32,
                    end: (offset + piece.len()) as u32,
                    code,
                });
            }
            out.push_str(piece);
            offset += piece.len();
        }
        stripped = Some(out);
    }
    let parsed = if !key.hex && key.parse {
        parse_esp_log_line(raw)
    } else {
        None
    };
    let parsed_row = parsed.as_ref().map(|parsed| ParsedRow {
        device_time: parsed.device_time,
        tag: Rc::from(parsed.tag),
    });
    let display: Rc<str> = if key.hex {
        Rc::from(format_hex_bytes(raw))
    } else if let Some(parsed) = parsed.as_ref() {
        Rc::from(format!(
            "({}) {}: {}",
            parsed.device_time, parsed.tag, parsed.message
        ))
    } else if let Some(stripped) = stripped {
        Rc::from(stripped)
    } else {
        // 无控制字符的普通行：零拷贝共享 LogLine.text。
        Rc::clone(&line.text)
    };
    let level = if key.hex {
        None
    } else if let Some(parsed) = parsed.as_ref() {
        Some(parsed.level)
    } else {
        match line.source {
            LogSource::Agent | LogSource::Flash => Some('V'),
            LogSource::Human => Some('W'),
            _ => None,
        }
    };
    let row_height = log_row_height(&display, key.wrap_cols);
    RowContent {
        display,
        color_spans: Rc::from(color_spans),
        parsed: parsed_row,
        level,
        source: line.source,
        row_height,
        hex: key.hex,
        scope: RowScope::Main,
    }
}

pub(crate) fn main_content_key(
    line: &LogLine,
    hex: bool,
    parse: bool,
    wrap_cols: usize,
) -> ContentKey {
    ContentKey {
        scope: RowScope::Main,
        identity: line.identity,
        hex,
        parse,
        wrap_cols,
    }
}

pub(crate) fn split_content_key(line: &LogLine) -> ContentKey {
    ContentKey {
        scope: RowScope::Split,
        identity: line.identity,
        hex: false,
        parse: false,
        wrap_cols: 0,
    }
}

pub(crate) fn highlight_ranges(content: &RowContent, term: &str) -> Vec<Range<usize>> {
    if content.scope != RowScope::Main || content.hex || term.is_empty() {
        return Vec::new();
    }
    match_ranges(&content.display, term)
}

pub(crate) fn build_highlights(
    ranges: &[Range<usize>],
    hit_bg: rune::Color,
    text_color: rune::Color,
) -> Vec<TextHighlight> {
    ranges
        .iter()
        .cloned()
        .map(|range| {
            TextHighlight::new(range, hit_bg)
                .color(text_color)
                .pad(0.0)
                .radius(2.0)
                .vpad(0.0)
        })
        .collect()
}

pub(crate) fn ansi_span_color(code: u8, t: &crate::tokens::Tokens) -> rune::Color {
    match code {
        30 | 90 => t.text3,
        31 | 91 | 37 | 97 => t.danger,
        32 | 92 => t.success,
        33 | 93 => t.warn,
        34 | 94 | 35 | 95 | 36 | 96 => t.accent,
        _ => t.text1,
    }
}

pub(crate) fn build_spans(content: &RowContent, t: &crate::tokens::Tokens) -> Rc<[Span]> {
    if content.color_spans.is_empty() {
        return Rc::from([]);
    }
    content
        .color_spans
        .iter()
        .map(|span| {
            Span::new(span.start as usize, span.end as usize)
                .color(ansi_span_color(span.code, t))
        })
        .collect::<Vec<_>>()
        .into()
}

/// 固定容量 O(1) LRU：哈希表索引 + 侵入式双向链表；容量满时淘汰表尾最久未用项。
struct LruNode<K, V> {
    key: K,
    value: V,
    prev: Option<usize>,
    next: Option<usize>,
}

struct LruMap<K, V> {
    capacity: usize,
    map: HashMap<K, usize>,
    nodes: Vec<Option<LruNode<K, V>>>,
    free: Vec<usize>,
    head: Option<usize>,
    tail: Option<usize>,
    len: usize,
}

impl<K: Eq + Hash + Clone, V> LruMap<K, V> {
    fn new(capacity: usize) -> Self {
        Self {
            capacity,
            map: HashMap::new(),
            nodes: Vec::new(),
            free: Vec::new(),
            head: None,
            tail: None,
            len: 0,
        }
    }

    fn unlink(&mut self, idx: usize) {
        let (prev, next) = {
            let node = self.nodes[idx].as_ref().expect("live LRU node");
            (node.prev, node.next)
        };
        if let Some(prev) = prev {
            self.nodes[prev].as_mut().expect("live LRU prev").next = next;
        } else {
            self.head = next;
        }
        if let Some(next) = next {
            self.nodes[next].as_mut().expect("live LRU next").prev = prev;
        } else {
            self.tail = prev;
        }
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = None;
        }
    }

    fn push_front(&mut self, idx: usize) {
        let old_head = self.head;
        if let Some(node) = self.nodes[idx].as_mut() {
            node.prev = None;
            node.next = old_head;
        }
        if let Some(head) = old_head {
            self.nodes[head].as_mut().expect("live LRU head").prev = Some(idx);
        } else {
            self.tail = Some(idx);
        }
        self.head = Some(idx);
    }

    fn touch(&mut self, idx: usize) {
        if self.head != Some(idx) {
            self.unlink(idx);
            self.push_front(idx);
        }
    }

    fn get_touch(&mut self, key: &K) -> Option<V>
    where
        V: Clone,
    {
        let idx = *self.map.get(key)?;
        let value = self.nodes[idx].as_ref()?.value.clone();
        self.touch(idx);
        Some(value)
    }

    /// 插入/替换；若淘汰了旧项返回 true。
    fn insert(&mut self, key: K, value: V) -> bool {
        if self.capacity == 0 {
            return false;
        }
        if let Some(&idx) = self.map.get(&key) {
            if let Some(node) = self.nodes[idx].as_mut() {
                node.value = value;
            }
            self.touch(idx);
            return false;
        }
        let evicted = self.len >= self.capacity;
        let idx = if evicted {
            let tail = self.tail.expect("capacity > 0 with full LRU has tail");
            self.unlink(tail);
            let old = self.nodes[tail].take().expect("live LRU tail");
            self.map.remove(&old.key);
            tail
        } else {
            self.free.pop().unwrap_or_else(|| {
                self.nodes.push(None);
                self.nodes.len() - 1
            })
        };
        self.nodes[idx] = Some(LruNode {
            key: key.clone(),
            value,
            prev: None,
            next: None,
        });
        self.map.insert(key, idx);
        self.push_front(idx);
        if !evicted {
            self.len += 1;
        }
        evicted
    }

    fn retain(&mut self, mut keep: impl FnMut(&K) -> bool) -> usize {
        let before = self.len;
        let mut dead = Vec::new();
        for (idx, node) in self.nodes.iter().enumerate() {
            if let Some(node) = node {
                if !keep(&node.key) {
                    dead.push(idx);
                }
            }
        }
        for idx in dead {
            self.unlink(idx);
            if let Some(node) = self.nodes[idx].take() {
                self.map.remove(&node.key);
                self.free.push(idx);
                self.len -= 1;
            }
        }
        before - self.len
    }

    fn len(&self) -> usize {
        self.len
    }

    fn clear(&mut self) {
        self.map.clear();
        self.nodes.clear();
        self.free.clear();
        self.head = None;
        self.tail = None;
        self.len = 0;
    }
}

/// 行缓存统计（P1_METRICS 扩展输出）。
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct RowCacheStats {
    pub(crate) row_hits: u64,
    pub(crate) row_misses: u64,
    pub(crate) main_row_hits: u64,
    pub(crate) main_row_misses: u64,
    pub(crate) split_row_hits: u64,
    pub(crate) split_row_misses: u64,
    pub(crate) content_hits: u64,
    pub(crate) content_misses: u64,
    pub(crate) row_evictions: u64,
    pub(crate) content_evictions: u64,
    pub(crate) row_clears: u64,
    pub(crate) theme_clears: u64,
}

pub(crate) struct RowCache {
    entries: LruMap<RowKey, Rc<RowEntry>>,
    contents: LruMap<ContentKey, Rc<RowContent>>,
    dark: Option<bool>,
    stats: RowCacheStats,
}

impl RowCache {
    pub(crate) fn new(row_capacity: usize, content_capacity: usize) -> Self {
        Self {
            entries: LruMap::new(row_capacity),
            contents: LruMap::new(content_capacity),
            dark: None,
            stats: RowCacheStats::default(),
        }
    }

    /// 每帧开始同步主题：主题变化时只清理行元素（内容投影与主题无关）。
    pub(crate) fn begin_frame(&mut self, dark: bool) {
        if let Some(previous) = self.dark {
            if previous != dark {
                self.entries.clear();
                self.stats.theme_clears = self.stats.theme_clears.saturating_add(1);
            }
        }
        self.dark = Some(dark);
    }

    /// 会话切换/清空时调用：行元素与内容投影全部清理。
    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.contents.clear();
        self.stats.row_clears = self.stats.row_clears.saturating_add(1);
    }

    pub(crate) fn get_content(&mut self, key: &ContentKey) -> Option<Rc<RowContent>> {
        let value = self.contents.get_touch(key);
        if value.is_some() {
            self.stats.content_hits = self.stats.content_hits.saturating_add(1);
        }
        value
    }

    pub(crate) fn insert_content(&mut self, key: ContentKey, content: Rc<RowContent>) {
        self.stats.content_misses = self.stats.content_misses.saturating_add(1);
        if self.contents.insert(key, content) {
            self.stats.content_evictions = self.stats.content_evictions.saturating_add(1);
        }
    }

    pub(crate) fn get_row(&mut self, key: &RowKey) -> Option<Rc<RowEntry>> {
        let value = self.entries.get_touch(key);
        if value.is_some() {
            self.stats.row_hits = self.stats.row_hits.saturating_add(1);
            if key.content.scope == RowScope::Split {
                self.stats.split_row_hits = self.stats.split_row_hits.saturating_add(1);
            } else {
                self.stats.main_row_hits = self.stats.main_row_hits.saturating_add(1);
            }
        }
        value
    }

    pub(crate) fn insert_row(&mut self, key: RowKey, entry: Rc<RowEntry>) {
        self.stats.row_misses = self.stats.row_misses.saturating_add(1);
        if key.content.scope == RowScope::Split {
            self.stats.split_row_misses = self.stats.split_row_misses.saturating_add(1);
        } else {
            self.stats.main_row_misses = self.stats.main_row_misses.saturating_add(1);
        }
        if self.entries.insert(key, entry) {
            self.stats.row_evictions = self.stats.row_evictions.saturating_add(1);
        }
    }

    pub(crate) fn stats(&self) -> RowCacheStats {
        self.stats
    }

    pub(crate) fn row_len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn content_len(&self) -> usize {
        self.contents.len()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) enum VtPane {
    Serial,
    Ssh,
}

impl VtPane {
    fn index(self) -> usize {
        match self {
            VtPane::Serial => 0,
            VtPane::Ssh => 1,
        }
    }
}

/// 终端行缓存键：面板 + 代次 + 行号 + 列数 + 后台行签名 + 主题。
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct VtRowKey {
    pub(crate) pane: VtPane,
    pub(crate) generation: u64,
    pub(crate) row: u16,
    pub(crate) cols: u16,
    pub(crate) signature: u64,
    pub(crate) dark: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct VtRowCacheStats {
    pub(crate) hits: u64,
    pub(crate) misses: u64,
    pub(crate) serial_hits: u64,
    pub(crate) serial_misses: u64,
    pub(crate) ssh_hits: u64,
    pub(crate) ssh_misses: u64,
    pub(crate) evictions: u64,
    pub(crate) generation_purges: u64,
    pub(crate) theme_clears: u64,
}

pub(crate) struct VtRowCache {
    entries: LruMap<VtRowKey, El>,
    dark: Option<bool>,
    pane_generation: [Option<u64>; 2],
    stats: VtRowCacheStats,
}

impl VtRowCache {
    pub(crate) fn new(capacity: usize) -> Self {
        Self {
            entries: LruMap::new(capacity),
            dark: None,
            pane_generation: [None, None],
            stats: VtRowCacheStats::default(),
        }
    }

    pub(crate) fn begin_frame(&mut self, dark: bool) {
        if let Some(previous) = self.dark {
            if previous != dark {
                self.clear();
                self.stats.theme_clears = self.stats.theme_clears.saturating_add(1);
            }
        }
        self.dark = Some(dark);
    }

    /// 面板代次变化时清理该面板旧代次条目（切换会话/重连/reset）。
    pub(crate) fn note_generation(&mut self, pane: VtPane, generation: u64) {
        let slot = pane.index();
        if self.pane_generation[slot] == Some(generation) {
            return;
        }
        let removed = self
            .entries
            .retain(|key| key.pane != pane || key.generation == generation);
        if removed > 0 {
            self.stats.generation_purges = self
                .stats
                .generation_purges
                .saturating_add(removed as u64);
        }
        self.pane_generation[slot] = Some(generation);
    }

    pub(crate) fn get(&mut self, key: &VtRowKey) -> Option<El> {
        let value = self.entries.get_touch(key);
        if value.is_some() {
            self.stats.hits = self.stats.hits.saturating_add(1);
            match key.pane {
                VtPane::Serial => {
                    self.stats.serial_hits = self.stats.serial_hits.saturating_add(1);
                }
                VtPane::Ssh => {
                    self.stats.ssh_hits = self.stats.ssh_hits.saturating_add(1);
                }
            }
        }
        value
    }

    pub(crate) fn insert(&mut self, key: VtRowKey, el: El) {
        self.stats.misses = self.stats.misses.saturating_add(1);
        match key.pane {
            VtPane::Serial => {
                self.stats.serial_misses = self.stats.serial_misses.saturating_add(1);
            }
            VtPane::Ssh => {
                self.stats.ssh_misses = self.stats.ssh_misses.saturating_add(1);
            }
        }
        if self.entries.insert(key, el) {
            self.stats.evictions = self.stats.evictions.saturating_add(1);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.pane_generation = [None, None];
    }

    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    pub(crate) fn stats(&self) -> VtRowCacheStats {
        self.stats
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::log_model::LogLine;

    fn content_key(line: &LogLine, hex: bool, parse: bool, wrap_cols: usize) -> ContentKey {
        main_content_key(line, hex, parse, wrap_cols)
    }

    fn main_key(line: &LogLine, ck: ContentKey, selected: bool, dark: bool) -> RowKey {
        RowKey {
            content: ck,
            line: RowLineKey::Main { seq: line.seq },
            font: RowFont::Mono12Log,
            show_time: false,
            show_level: false,
            dark,
            selected,
            highlight: None,
        }
    }

    fn split_key(line: &LogLine, id: &str) -> RowKey {
        RowKey {
            content: split_content_key(line),
            line: RowLineKey::Split { id: Rc::from(id) },
            font: RowFont::Mono12,
            show_time: false,
            show_level: false,
            dark: false,
            selected: false,
            highlight: None,
        }
    }

    #[test]
    fn content_projection_matches_p1_main_and_split_semantics() {
        let line = LogLine::new(1, "B0 plain text".to_string());
        let key = content_key(&line, false, true, 0);
        let content = build_content(&line, key);
        assert!(Rc::ptr_eq(&content.display, &line.text), "普通文本零拷贝共享行文本");
        assert!(content.color_spans.is_empty());
        assert!(content.parsed.is_none());
        assert_eq!(content.level, None);
        assert_eq!(content.row_height, 27.0);
        assert_eq!(content.scope, RowScope::Main);

        // 副栏：原始文本、不解析、不剥 ANSI，共享同一 Rc。
        let split = build_content(&line, split_content_key(&line));
        assert!(Rc::ptr_eq(&split.display, &line.text));
        assert_eq!(split.scope, RowScope::Split);
        assert_eq!(split.level, None);
        assert!(split.parsed.is_none());
        assert!(split.color_spans.is_empty());

        // ANSI：去转义文本 + 彩色片段（颜色码留给主题映射）。
        let ansi = LogLine::new(2, "a\u{1b}[31mred\u{1b}[0mz".to_string());
        let ansi_content = build_content(&ansi, content_key(&ansi, false, true, 0));
        assert_eq!(ansi_content.display.as_ref(), "aredz");
        assert_eq!(
            &*ansi_content.color_spans,
            &[ColorSpan { start: 1, end: 4, code: 31 }]
        );
        let tokens = crate::tokens::dark();
        let spans = build_spans(&ansi_content, &tokens);
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].start, 1);
        assert_eq!(spans[0].end, 4);
        assert_eq!(spans[0].color, Some(tokens.danger));
        // 副栏保留 ANSI 原文（与旧 split 输出一致）。
        let ansi_split = build_content(&ansi, split_content_key(&ansi));
        assert!(Rc::ptr_eq(&ansi_split.display, &ansi.text));
        assert!(ansi_split.color_spans.is_empty());

        // ESP 解析：显示 `(deviceTime) tag: message`，记录解析标签/级别。
        let esp = LogLine::new(3, "I (123) APP: hello".to_string());
        let parsed = build_content(&esp, content_key(&esp, false, true, 0));
        assert_eq!(parsed.display.as_ref(), "(123) APP: hello");
        let parts = parsed.parsed.as_ref().expect("parsed parts");
        assert_eq!(parts.device_time, 123);
        assert_eq!(parts.tag.as_ref(), "APP");
        assert_eq!(parsed.level, Some('I'));
        // parse_on=false：保留原文，无解析标签。
        let raw = build_content(&esp, content_key(&esp, false, false, 0));
        assert!(Rc::ptr_eq(&raw.display, &esp.text));
        assert!(raw.parsed.is_none());
        assert_eq!(raw.level, None);

        // HEX：展开字节、无级别；来源级别规则保持旧版（Agent/Flash=V, Human=W）。
        let hex = build_content(&esp, content_key(&esp, true, true, 0));
        assert_eq!(hex.display.as_ref(), "49 20 28 31 32 33 29 20 41 50 50 3a 20 68 65 6c 6c 6f");
        assert!(hex.hex);
        assert_eq!(hex.level, None);
        let human = LogLine::with_source(4, "hi".to_string(), LogSource::Human);
        assert_eq!(build_content(&human, content_key(&human, false, true, 0)).level, Some('W'));
        let agent = LogLine::with_source(5, "hi".to_string(), LogSource::Agent);
        assert_eq!(build_content(&agent, content_key(&agent, false, true, 0)).level, Some('V'));
        let flash = LogLine::with_source(6, "hi".to_string(), LogSource::Flash);
        assert_eq!(build_content(&flash, content_key(&flash, false, true, 0)).level, Some('V'));

        // 折行高度：列宽变化进入 ContentKey 并改变行高。
        let long = LogLine::new(7, "x".repeat(120));
        let single = build_content(&long, content_key(&long, false, true, 0));
        assert_eq!(single.row_height, 27.0);
        let wrapped = build_content(&long, content_key(&long, false, true, 40));
        assert!(wrapped.row_height > 27.0);
        assert_ne!(content_key(&long, false, true, 0), content_key(&long, false, true, 40));
    }

    #[test]
    fn row_cache_reuses_entries_and_isolates_render_options() {
        let mut cache = RowCache::new(8, 8);
        cache.begin_frame(true);
        let line = LogLine::new(9, "needle B0 text".to_string());
        let ck = content_key(&line, false, true, 0);
        assert!(cache.get_content(&ck).is_none());
        let content = Rc::new(build_content(&line, ck));
        cache.insert_content(ck, Rc::clone(&content));
        assert_eq!(cache.content_len(), 1);
        assert!(Rc::ptr_eq(&cache.get_content(&ck).unwrap(), &content));

        let key = main_key(&line, ck, false, true);
        assert!(cache.get_row(&key).is_none());
        let entry = Rc::new(RowEntry { el: rune::text("row") });
        cache.insert_row(key.clone(), Rc::clone(&entry));
        let hit = cache.get_row(&key).expect("row hit");
        assert!(Rc::ptr_eq(&hit, &entry), "命中复用同一行条目/El");
        assert_eq!(cache.row_len(), 1);

        // 选中态只使行元素失效，内容投影仍命中。
        let selected_key = main_key(&line, ck, true, true);
        assert!(cache.get_row(&selected_key).is_none());
        cache.insert_row(selected_key, Rc::new(RowEntry { el: rune::text("selected") }));
        assert_eq!(cache.stats().main_row_misses, 2);
        assert_eq!(cache.stats().main_row_hits, 1);
        let _ = cache.get_content(&ck).unwrap();
        assert_eq!(cache.stats().content_hits, 2);
        assert_eq!(cache.stats().content_misses, 1);
        assert_eq!(cache.content_len(), 1);

        // 搜索：未命中行的 key（highlight=None）与无搜索时完全相同；命中行带词条。
        assert!(highlight_ranges(&content, "nomatch").is_empty());
        assert_eq!(highlight_ranges(&content, "needle"), vec![0..6]);
        let mut search_key = main_key(&line, ck, false, true);
        search_key.highlight = Some(Rc::from("needle"));
        assert_ne!(search_key, key);
        assert!(cache.get_row(&search_key).is_none());
        // 不同搜索词但未命中：仍复用同一个无高亮 key。
        let mut miss_key = main_key(&line, ck, false, true);
        assert!(highlight_ranges(&content, "other-word").is_empty());
        miss_key.highlight = None;
        assert_eq!(miss_key, key);
        assert!(cache.get_row(&miss_key).is_some());

        // 副栏行与主日志行使用不同 scope/font/line key。
        let split = split_key(&line, "s2");
        assert_ne!(split.content, ck);
        assert_ne!(split.font, RowFont::Mono12Log);
        assert!(cache.get_row(&split).is_none());
        cache.insert_row(split.clone(), Rc::new(RowEntry { el: rune::text("split") }));
        assert_eq!(cache.stats().split_row_misses, 1);
        assert!(cache.get_row(&split).is_some());
        assert_eq!(cache.stats().split_row_hits, 1);
    }

    #[test]
    fn row_cache_is_bounded_lru_and_theme_clear_keeps_contents() {
        let mut cache = RowCache::new(2, 2);
        cache.begin_frame(false);
        let lines: Vec<LogLine> = (0..3)
            .map(|i| LogLine::new(i as u64 + 1, format!("line {i}")))
            .collect();
        let keys: Vec<ContentKey> = lines.iter().map(|line| content_key(line, false, true, 0)).collect();
        for (i, line) in lines.iter().enumerate() {
            let content = Rc::new(build_content(line, keys[i]));
            cache.insert_content(keys[i], Rc::clone(&content));
            let entry = Rc::new(RowEntry { el: rune::text(format!("r{i}")) });
            cache.insert_row(main_key(line, keys[i], false, false), entry);
        }
        assert_eq!(cache.content_len(), 2, "内容缓存有界");
        assert_eq!(cache.row_len(), 2, "行缓存有界");
        assert_eq!(cache.stats().content_evictions, 1);
        assert_eq!(cache.stats().row_evictions, 1);
        // 最旧的内容项（第 1 行）已被淘汰；第 2、3 行仍在。
        assert!(cache.get_content(&keys[0]).is_none());
        assert!(cache.get_content(&keys[1]).is_some());
        assert!(cache.get_content(&keys[2]).is_some());

        // 主题切换：行元素清空，内容投影保留；再次构建内容命中。
        let entries_before = cache.row_len();
        assert!(entries_before > 0);
        let contents_before = cache.content_len();
        cache.begin_frame(true);
        assert_eq!(cache.row_len(), 0, "主题切换清空行元素");
        assert_eq!(cache.content_len(), contents_before, "内容投影与主题无关");
        assert_eq!(cache.stats().theme_clears, 1);
        let content = cache.get_content(&keys[1]).expect("主题切换后内容仍命中");
        assert_eq!(content.display.as_ref(), "line 1");
        // 同主题重复 begin_frame 不再清空。
        let entry = Rc::new(RowEntry { el: rune::text("again") });
        cache.insert_row(main_key(&lines[1], keys[1], false, true), entry);
        assert_eq!(cache.row_len(), 1);
        cache.begin_frame(true);
        assert_eq!(cache.row_len(), 1);
        assert_eq!(cache.stats().theme_clears, 1);

        // 会话切换/清空：行元素与内容投影都清空。
        cache.clear();
        assert_eq!(cache.row_len(), 0);
        assert_eq!(cache.content_len(), 0);
        assert_eq!(cache.stats().row_clears, 1);
    }

    #[test]
    fn lru_map_refreshes_on_get_and_update_evicts_tail_in_constant_order() {
        let mut lru = LruMap::new(3);
        assert!(!lru.insert("a", 1));
        assert!(!lru.insert("b", 2));
        assert!(!lru.insert("c", 3));
        assert_eq!(lru.get_touch(&"a"), Some(1));
        // 访问 a 后，b 成为最久未用；插入 d 淘汰 b。
        assert!(lru.insert("d", 4));
        assert_eq!(lru.len(), 3);
        assert_eq!(lru.get_touch(&"b"), None);
        assert_eq!(lru.get_touch(&"a"), Some(1));
        assert_eq!(lru.get_touch(&"c"), Some(3));
        assert_eq!(lru.get_touch(&"d"), Some(4));

        // 替换已有键更新值并移到最新，不淘汰。
        assert!(!lru.insert("c", 30));
        assert_eq!(lru.len(), 3);
        assert_eq!(lru.get_touch(&"c"), Some(30));

        // retain 删除不保留项并回收槽位；后续插入不增长容量。
        assert_eq!(lru.retain(|key| *key != "a"), 1);
        assert_eq!(lru.len(), 2);
        assert_eq!(lru.get_touch(&"a"), None);
        assert!(!lru.insert("e", 5));
        assert!(lru.insert("f", 6), "满容量插入淘汰最久未用的 d");
        assert_eq!(lru.len(), 3);
        assert_eq!(lru.get_touch(&"d"), None);
        assert_eq!(lru.get_touch(&"f"), Some(6));

        // 容量 0 不存储；clear 全部释放。
        let mut empty = LruMap::<&str, i32>::new(0);
        assert!(!empty.insert("x", 1));
        assert_eq!(empty.len(), 0);
        lru.clear();
        assert_eq!(lru.len(), 0);
        assert_eq!(lru.get_touch(&"e"), None);
    }

    #[test]
    fn caches_respect_configured_capacity_under_large_workloads() {
        let mut cache = RowCache::new(ROW_CACHE_CAPACITY, 64);
        cache.begin_frame(false);
        let total = ROW_CACHE_CAPACITY + 50;
        for i in 0..total {
            let line = LogLine::new(i as u64 + 1, format!("line {i}"));
            let ck = content_key(&line, false, true, 0);
            cache.insert_content(ck, Rc::new(build_content(&line, ck)));
            cache.insert_row(
                main_key(&line, ck, false, false),
                Rc::new(RowEntry { el: rune::text("row") }),
            );
        }
        assert_eq!(cache.row_len(), ROW_CACHE_CAPACITY);
        assert_eq!(cache.content_len(), 64);
        assert_eq!(cache.stats().row_evictions as usize, total - ROW_CACHE_CAPACITY);
        assert_eq!(cache.stats().content_evictions as usize, total - 64);

        let mut vt = VtRowCache::new(VT_ROW_CACHE_CAPACITY);
        vt.begin_frame(false);
        vt.note_generation(VtPane::Serial, 1);
        let vt_total = VT_ROW_CACHE_CAPACITY + 10;
        for i in 0..vt_total {
            vt.insert(
                VtRowKey {
                    pane: VtPane::Serial,
                    generation: 1,
                    row: i as u16,
                    cols: 80,
                    signature: i as u64,
                    dark: false,
                },
                rune::text("vt-row"),
            );
        }
        assert_eq!(vt.len(), VT_ROW_CACHE_CAPACITY);
        assert_eq!(vt.stats().evictions as usize, vt_total - VT_ROW_CACHE_CAPACITY);
    }

    #[test]
    fn vt_row_cache_is_bounded_and_purges_old_generation_only() {
        let mut cache = VtRowCache::new(2);
        cache.begin_frame(false);
        let key = |pane: VtPane, generation: u64, row: u16, signature: u64| VtRowKey {
            pane,
            generation,
            row,
            cols: 80,
            signature,
            dark: false,
        };
        cache.note_generation(VtPane::Serial, 1);
        let serial_a = key(VtPane::Serial, 1, 0, 10);
        let serial_b = key(VtPane::Serial, 1, 1, 10);
        cache.insert(serial_a.clone(), rune::text("serial-a"));
        cache.insert(serial_b.clone(), rune::text("serial-b"));
        assert_eq!(cache.len(), 2);
        assert!(cache.get(&serial_a).is_some());
        assert_eq!(cache.stats().serial_hits, 1);
        assert_eq!(cache.stats().serial_misses, 2);

        // 第 3 行淘汰最久未用的 serial_b（serial_a 刚被访问）。
        cache.insert(key(VtPane::Serial, 1, 2, 10), rune::text("serial-c"));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.stats().evictions, 1);
        assert!(cache.get(&serial_b).is_none());

        // SSH 面板独立代次；Serial 切到代次 2 只清旧代次 Serial，保留 SSH/新代次。
        cache.insert(key(VtPane::Ssh, 1, 0, 20), rune::text("ssh"));
        cache.note_generation(VtPane::Ssh, 1);
        cache.note_generation(VtPane::Serial, 2);
        assert!(cache.stats().generation_purges >= 1);
        assert!(cache.get(&key(VtPane::Ssh, 1, 0, 20)).is_some());
        assert!(cache.get(&serial_a).is_none(), "旧代次条目被清理");
        cache.insert(key(VtPane::Serial, 2, 0, 10), rune::text("new-gen"));
        assert!(cache.get(&key(VtPane::Serial, 2, 0, 10)).is_some());

        // 主题切换清空全部终端行条目。
        let before_theme = cache.len();
        assert!(before_theme > 0);
        cache.begin_frame(true);
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.stats().theme_clears, 1);
        cache.clear();
        assert_eq!(cache.len(), 0);
    }
}
