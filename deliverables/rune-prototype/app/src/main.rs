//! 明窗（Skylight 0.4.0）× Rune 一比一复刻原型。
//!
//! 参考图：`screenshots/S01–S12`（安装版 0.4.0 实拍，1280×820、DPR1）。
//! 布局/颜色/图标逐条对照 `shell/window.html`、`client-src/lib/panel-css.js` 与 `client-src/ui/*.js` 的实测值。
//! 所有可见元素都是 Rune 原生控件/矢量图标，没有整图贴图。
//!
//! 运行：
//!   rune-skylight-prototype.exe --scene idle|log-active|log-scrolled|...
//! 截图：
//!   rune-skylight-prototype.exe --snap out.png --scene idle --size 1280x820 --scale 1

mod host_source;
mod icons;
mod terminal_replay;
mod tokens;

use std::ops::Range;
use std::sync::mpsc::Receiver;

use rune::{
    AppSpec, Color, Cx, El, GrowthSpec, ScrollSpec, Shadow, TextEdit, TextHighlight, Waker, col, el,
    row, text, text_input,
};

#[derive(Clone, Copy, PartialEq)]
enum Scene {
    Idle,
    LogActive,
    LogScrolled,
    Settings,
    SettingsLight,
    NewSession,
    DeviceDrawer,
    Flashing,
    LogLight,
    TerminalReplay,
}

#[derive(Clone)]
struct LogLine {
    /// 玩家模型里的稳定行号：溢出丢最旧行后，存活行的 seq 不变（虚拟行 key 用它）。
    seq: u64,
    text: String,
}

struct State {
    scene: Scene,
    dark: bool,
    sidebar_open: bool,
    project_open: bool,
    selected: bool,
    tab_open: bool,
    lines: Vec<LogLine>,
    next_seq: u64,
    /// 交互模式下持续追加；场景下关闭，保证截图确定性。
    live: bool,
    next_append: f64,
    /// 自动滚动开关（药丸的按下态）。
    auto_scroll: bool,
    /// 滚动视口是否钉底；S04 顶部态与药丸解耦。
    pin_bottom: bool,
    pending_bottom: bool,
    first_visible: usize,
    last_visible: usize,
    /// 视觉滚动条滑块距日志视口顶部的距离（参考图是 6px 宽、约 11px 高的拇指）。
    thumb_top: f32,
    /// 拖动滚动条时的起点（指针在轨道内的 y）与拇指起始位置。
    thumb_drag_y: f32,
    thumb_drag_base: f32,
    /// 性能采样模式的追加速率（行/秒，0 = 关闭）；由 `SKYLIGHT_PERF_FEED` 开启。
    perf_feed: f64,
    perf_accum: f64,
    perf_last: f64,
    send: TextEdit,
    search: TextEdit,
    send_focused: bool,
    filter_count: u32,
    // 代表性界面。
    settings_open: bool,
    new_session_open: bool,
    drawer_open: bool,
    flashing: bool,
    rx_bps: u32,
    appearance_choice: usize,
    scope_choice: usize,
    send_mode_choice: usize,
    parse_on: bool,
    timestamps_on: bool,
    levels_on: bool,
    max_lines: TextEdit,
    max_bytes: TextEdit,
    retention: TextEdit,
    blacklist: [bool; 4],
    new_session_type: u8,
    // S3：本地交互。
    paused: bool,
    pending_count: usize,
    hex_view: bool,
    send_mode: usize,
    at_bottom: Option<bool>,
    follow_suspended: bool,
    copy_status: Option<&'static str>,
    log_revision: u64,
    // 最小终端回放（固定 TerminalScreen 录制）。
    terminal_lines: Vec<String>,
    terminal_cols: usize,
    terminal_rows: usize,
    terminal_alt_screen: bool,
    // Host 只读接入。
    host_mode: bool,
    host_running: bool,
    host_version: String,
    host_sessions: Vec<host_source::SessionInfo>,
    host_selected: Option<String>,
    host_error: Option<String>,
    host_rx: Option<Receiver<host_source::HostEvent>>,
    /// 当前固定订阅（首个串口会话）与订阅代次；UI 只接受同源同代次事件。
    host_subscription: Option<HostSubscription>,
    /// 当前日志流连接代次；旧连接事件丢弃。
    host_connection: u64,
    host_status: host_source::LogStatus,
    /// 客户端因 2000 行上限丢掉的最旧行累计数。
    host_dropped_lines: u64,
    /// 被丢弃的旧会话/旧代次/旧连接事件数（诊断用）。
    host_stale_discarded: u64,
}

#[derive(Clone, Debug)]
struct HostSubscription {
    session_id: String,
    generation: u64,
}

const TOTAL_LINES: usize = 1000;
const LINE_BYTES: usize = 78;
const MAX_LINES: usize = 2000;
/// Host 事件队列容量（有界）与每帧最多处理事件数（批量上限）。
const HOST_EVENT_QUEUE: usize = 256;
const MAX_HOST_EVENTS_PER_POLL: usize = 64;

fn fixture_line(index: usize) -> String {
    let mut line = format!("B{index:08} ");
    line.extend(std::iter::repeat_n('x', LINE_BYTES - line.len()));
    line
}

fn fixture_line_entry(seq: u64) -> LogLine {
    LogLine { seq, text: fixture_line(seq as usize) }
}

fn fixture_lines() -> Vec<LogLine> {
    (0..TOTAL_LINES as u64).map(fixture_line_entry).collect()
}

impl Default for State {
    fn default() -> Self {
        let host_mode = std::env::var("SKYLIGHT_SOURCE")
            .map(|value| value.eq_ignore_ascii_case("host"))
            .unwrap_or(false);
        let perf_feed = std::env::var("SKYLIGHT_PERF_FEED")
            .ok()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| *value > 0.0)
            .unwrap_or(0.0);
        let recording = terminal_replay::load_recording();
        Self {
            scene: Scene::LogActive,
            dark: true,
            sidebar_open: true,
            project_open: true,
            selected: !host_mode,
            tab_open: !host_mode,
            lines: if host_mode { Vec::new() } else { fixture_lines() },
            next_seq: if host_mode { 1 } else { TOTAL_LINES as u64 },
            live: !host_mode && perf_feed == 0.0,
            next_append: 0.0,
            auto_scroll: true,
            pin_bottom: true,
            pending_bottom: false,
            first_visible: 0,
            last_visible: 0,
            thumb_top: 524.0,
            thumb_drag_y: 0.0,
            thumb_drag_base: 0.0,
            perf_feed,
            perf_accum: 0.0,
            perf_last: 0.0,
            send: TextEdit::new(""),
            search: TextEdit::new(""),
            send_focused: false,
            filter_count: 0,
            settings_open: false,
            new_session_open: false,
            drawer_open: false,
            flashing: false,
            rx_bps: 0,
            appearance_choice: 1,
            scope_choice: 0,
            send_mode_choice: 0,
            parse_on: true,
            timestamps_on: false,
            levels_on: false,
            max_lines: TextEdit::new("100000"),
            max_bytes: TextEdit::new("33554432"),
            retention: TextEdit::new(""),
            blacklist: [true, false, false, false],
            new_session_type: 0,
            paused: false,
            pending_count: 0,
            hex_view: false,
            send_mode: 0,
            at_bottom: None,
            follow_suspended: false,
            copy_status: None,
            log_revision: 1,
            terminal_lines: recording.lines,
            terminal_cols: recording.cols,
            terminal_rows: recording.rows,
            terminal_alt_screen: recording.alt_screen,
            host_mode,
            host_running: false,
            host_version: String::new(),
            host_sessions: Vec::new(),
            host_selected: None,
            host_error: None,
            host_rx: None,
            host_subscription: None,
            host_connection: 0,
            host_status: host_source::LogStatus::default(),
            host_dropped_lines: 0,
            host_stale_discarded: 0,
        }
    }
}

impl State {
    fn visible_count(&self) -> usize {
        if self.paused {
            self.lines.len().saturating_sub(self.pending_count)
        } else {
            self.lines.len()
        }
    }

    fn total_rows(&self) -> usize {
        self.visible_count() + if self.flashing { 3 } else { 0 }
    }

    /// 头部「N 行」按现有版模型口径显示缓冲总行数（暂停时也包含待显示的新日志）。
    fn line_total_rows(&self) -> usize {
        self.lines.len() + if self.flashing { 3 } else { 0 }
    }

    fn append_line(&mut self) {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.lines.push(fixture_line_entry(seq));
        if self.lines.len() > MAX_LINES {
            self.lines.remove(0);
        }
        if self.paused {
            self.pending_count += 1;
        }
        self.log_revision = self.log_revision.wrapping_add(1);
    }

    fn append_perf_line(&mut self) {
        let seq = self.next_seq;
        self.next_seq += 1;
        let mut text = format!("B{seq:08} ");
        text.extend(std::iter::repeat_n('x', 990 - text.len()));
        self.lines.push(LogLine { seq, text });
        if self.lines.len() > MAX_LINES {
            self.lines.remove(0);
        }
        if self.paused {
            self.pending_count += 1;
        }
        self.log_revision = self.log_revision.wrapping_add(1);
    }

    fn row_text(&self, i: usize) -> String {
        let visible = self.visible_count();
        if i < visible {
            return self.lines.get(i).map(|line| line.text.clone()).unwrap_or_default();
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

    fn copy_payload(&self) -> String {
        let visible = self.visible_count();
        let mut out = Vec::with_capacity(visible + if self.flashing { 3 } else { 0 });
        for i in 0..self.total_rows() {
            if i < visible {
                out.push(self.lines[i].text.clone());
            } else if self.flashing {
                if i == visible {
                    out.push("benchmark-simulation started; serial session suspended for esptool.".to_string());
                } else {
                    out.push(format!("SIMULATED {}%", (i - visible - 1) * 10));
                }
            }
        }
        out.join("\n")
    }

    fn search_term(&self) -> &str {
        self.search.text.trim()
    }

    fn send_placeholder(&self) -> &'static str {
        if self.host_mode {
            "只读接入：不发送"
        } else if self.flashing {
            "烧录中，串口暂停，不能发送"
        } else {
            "输入要发送的内容…"
        }
    }
}

const SCENES: &[(&str, fn(&mut State))] = &[
    ("idle", |s| {
        s.scene = Scene::Idle;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.first_visible = 0;
        s.last_visible = 0;
        s.thumb_top = 13.0;
    }),
    ("log-active", |s| {
        s.scene = Scene::LogActive;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.first_visible = 0;
        s.last_visible = 21;
        s.thumb_top = 13.0;
        s.send_focused = true;
    }),
    ("log-scrolled", |s| {
        s.scene = Scene::LogScrolled;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = true;
        s.first_visible = 979;
        s.last_visible = TOTAL_LINES;
        s.thumb_top = 524.0;
        s.send_focused = true;
    }),
    ("settings", |s| {
        s.scene = Scene::Settings;
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    ("settings-light", |s| {
        s.scene = Scene::SettingsLight;
        s.dark = false;
        s.settings_open = true;
        s.appearance_choice = 0;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    ("new-session", |s| {
        s.scene = Scene::NewSession;
        s.dark = true;
        s.new_session_open = true;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    ("device-drawer", |s| {
        s.scene = Scene::DeviceDrawer;
        s.dark = true;
        s.drawer_open = true;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    ("flashing", |s| {
        s.scene = Scene::Flashing;
        s.dark = true;
        s.selected = true;
        s.tab_open = true;
        s.flashing = true;
        s.rx_bps = 78;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = true;
        s.first_visible = 983;
        s.last_visible = 1003;
        s.thumb_top = 524.0;
        s.send_focused = false;
    }),
    ("log-2000", |s| {
        s.scene = Scene::LogActive;
        s.dark = true;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.lines = (0..2000u64).map(fixture_line_entry).collect();
        s.next_seq = 2000;
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.first_visible = 0;
        s.last_visible = 21;
        s.thumb_top = 13.0;
    }),
    ("log-overflow", |s| {
        s.scene = Scene::LogActive;
        s.dark = true;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.lines = (0..(MAX_LINES + 5) as u64).map(fixture_line_entry).collect();
        while s.lines.len() > MAX_LINES {
            s.lines.remove(0);
        }
        s.next_seq = (MAX_LINES + 5) as u64;
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.first_visible = 0;
        s.last_visible = 21;
        s.thumb_top = 13.0;
    }),
    ("log-light", |s| {
        s.scene = Scene::LogLight;
        s.dark = false;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = true;
        s.first_visible = 979;
        s.last_visible = TOTAL_LINES;
        s.thumb_top = 524.0;
        s.send_focused = true;
    }),
    ("terminal-replay", |s| {
        s.scene = Scene::TerminalReplay;
        s.dark = true;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.auto_scroll = false;
        s.pin_bottom = false;
    }),
];

fn with_commas(value: usize) -> String {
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

fn format_rate(bps: u32) -> String {
    if bps == 0 {
        "0 B/s".to_string()
    } else {
        format!("{bps} B/s")
    }
}

fn match_ranges(text: &str, term: &str) -> Vec<Range<usize>> {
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

fn format_hex_bytes(text: &str) -> String {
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

fn truncate_tab_name(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() > 8 {
        let mut out: String = chars[..8].iter().collect();
        out.push('…');
        out
    } else {
        value.to_string()
    }
}

// ────────────────────────────── Host 数据源（R1 保留） ──────────────────────────────

fn setup_host(s: &mut State, waker: Waker) {
    if !s.host_mode {
        return;
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(HOST_EVENT_QUEUE);
    s.host_rx = Some(rx);
    let discovery = std::env::var("SKYLIGHT_DISCOVERY").ok();
    host_source::spawn(discovery, tx, waker);
}

fn host_event_is_current(s: &State, session_id: &str, generation: u64, connection: u64) -> bool {
    let Some(sub) = &s.host_subscription else { return false };
    if connection == 0 || sub.session_id != session_id || sub.generation != generation {
        return false;
    }
    connection >= s.host_connection
}

fn host_subscribed_to(s: &State, id: &str) -> bool {
    s.host_subscription
        .as_ref()
        .is_some_and(|sub| sub.session_id == id)
}

fn select_host_session(s: &mut State, id: &str) -> bool {
    if s.host_mode && !host_subscribed_to(s, id) {
        return false;
    }
    s.host_selected = Some(id.to_string());
    s.selected = true;
    s.tab_open = true;
    true
}

fn clear_host_log(s: &mut State) {
    s.lines.clear();
    s.next_seq = 1;
    s.host_connection = 0;
    s.host_status = host_source::LogStatus::default();
    s.host_dropped_lines = 0;
    s.pending_count = 0;
    s.log_revision = s.log_revision.wrapping_add(1);
}

fn apply_host_event(s: &mut State, event: host_source::HostEvent) {
    match event {
        host_source::HostEvent::Status { running, version } => {
            s.host_running = running;
            s.host_version = version;
            if running {
                s.host_error = None;
            }
        }
        host_source::HostEvent::Sessions(list) => {
            let subscribed = s.host_subscription.as_ref().map(|sub| sub.session_id.clone());
            s.host_sessions = list;
            match subscribed {
                Some(id) => {
                    s.host_selected = Some(id);
                    s.selected = true;
                    s.tab_open = true;
                }
                None => {
                    s.host_selected = None;
                    s.selected = false;
                    s.tab_open = false;
                }
            }
        }
        host_source::HostEvent::Subscription {
            session_id,
            generation,
        } => match session_id {
            Some(id) => {
                let same = s
                    .host_subscription
                    .as_ref()
                    .is_some_and(|sub| sub.session_id == id && sub.generation == generation);
                if !same {
                    s.host_subscription = Some(HostSubscription {
                        session_id: id.clone(),
                        generation,
                    });
                    s.host_selected = Some(id);
                    s.selected = true;
                    s.tab_open = true;
                    clear_host_log(s);
                }
            }
            None => {
                s.host_subscription = None;
                s.host_selected = None;
                s.selected = false;
                s.tab_open = false;
                clear_host_log(s);
            }
        },
        host_source::HostEvent::LogState {
            session_id,
            generation,
            connection,
            status,
        } => {
            if !host_event_is_current(s, &session_id, generation, connection) {
                s.host_stale_discarded += 1;
                return;
            }
            s.host_connection = connection;
            s.host_status = status;
        }
        host_source::HostEvent::LogReset {
            session_id,
            generation,
            connection,
            lines,
        } => {
            if !host_event_is_current(s, &session_id, generation, connection) {
                s.host_stale_discarded += 1;
                return;
            }
            s.host_connection = connection;
            let next_seq = lines
                .iter()
                .fold(1u64, |acc, (seq, _)| acc.max(seq.saturating_add(1)));
            let trimmed = lines.len().saturating_sub(MAX_LINES);
            s.host_dropped_lines += trimmed as u64;
            s.lines = lines
                .into_iter()
                .skip(trimmed)
                .map(|(seq, text)| LogLine { seq, text })
                .collect();
            s.next_seq = next_seq;
            s.pending_count = if s.paused { s.lines.len() } else { 0 };
            s.log_revision = s.log_revision.wrapping_add(1);
            // snapshot 不打断查看：只有跟随态（auto_scroll 且 pin_bottom）才吸底。
            let following = s.auto_scroll && s.pin_bottom;
            if following {
                s.pin_bottom = true;
                s.pending_bottom = true;
                s.auto_scroll = true;
                s.first_visible = 0;
                s.last_visible = s.lines.len();
                s.thumb_top = 13.0;
            }
        }
        host_source::HostEvent::LogAppend {
            session_id,
            generation,
            connection,
            lines,
        } => {
            if !host_event_is_current(s, &session_id, generation, connection) {
                s.host_stale_discarded += 1;
                return;
            }
            s.host_connection = connection;
            let added = lines.len();
            for (seq, text) in lines {
                s.next_seq = s.next_seq.max(seq.saturating_add(1));
                s.lines.push(LogLine { seq, text });
            }
            if s.lines.len() > MAX_LINES {
                let excess = s.lines.len() - MAX_LINES;
                s.lines.drain(0..excess);
                s.host_dropped_lines += excess as u64;
            }
            if s.paused {
                s.pending_count += added;
            }
            s.log_revision = s.log_revision.wrapping_add(1);
        }
        host_source::HostEvent::Error(message) => {
            s.host_error = Some(message);
            s.host_running = false;
        }
    }
}

fn take_host_events(
    rx: Option<&Receiver<host_source::HostEvent>>,
    limit: usize,
) -> (Vec<host_source::HostEvent>, bool) {
    let mut events = Vec::new();
    let Some(rx) = rx else { return (events, false) };
    while events.len() < limit {
        match rx.try_recv() {
            Ok(event) => events.push(event),
            Err(std::sync::mpsc::TryRecvError::Empty)
            | Err(std::sync::mpsc::TryRecvError::Disconnected) => return (events, false),
        }
    }
    (events, true)
}

fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    let mut changed = false;
    let (host_events, more_host_events) =
        take_host_events(s.host_rx.as_ref(), MAX_HOST_EVENTS_PER_POLL);
    if !host_events.is_empty() {
        for event in host_events {
            apply_host_event(s, event);
        }
        tx.instant();
        changed = true;
    }
    if more_host_events {
        tx.wake_at(now + 1.0 / 60.0);
    }
    if s.pending_bottom {
        s.pending_bottom = false;
        tx.scroll_to_bottom_instant("log");
        changed = true;
    }
    if s.perf_feed > 0.0 {
        if s.perf_last <= 0.0 {
            s.perf_last = now;
            tx.wake_at(now + 1.0 / 60.0);
        } else {
            let dt = (now - s.perf_last).max(0.0);
            s.perf_last = now;
            s.perf_accum += dt * s.perf_feed;
            let batches = (s.perf_accum / 30.0).floor();
            if batches >= 1.0 {
                s.perf_accum -= batches * 30.0;
                let count = (batches as usize).min(30);
                for _ in 0..count {
                    for _ in 0..30 {
                        s.append_perf_line();
                    }
                }
                changed = true;
            }
            tx.wake_at(now + 1.0 / 60.0);
        }
    }
    if s.live {
        if s.next_append <= 0.0 {
            s.next_append = now + 0.35;
            tx.wake_at(s.next_append);
        } else if now >= s.next_append {
            s.append_line();
            s.next_append = now + 0.35;
            tx.wake_at(s.next_append);
            changed = true;
        }
    }
    changed
}

// ────────────────────────────── 壳层 ──────────────────────────────

fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = if s.dark { tokens::dark() } else { tokens::light() };
    let trailing = cx.chrome_insets().trailing.max(138.0);
    let mut root = col()
        .key("window")
        .w_full()
        .h_full()
        .fill(t.bg0)
        .child(topbar(s, &t, trailing))
        .child(
            row()
                .key("body")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(sidebar(s, &t))
                .child(content(s, &t)),
        );
    if s.settings_open {
        root = root
            .child(scrim(&t))
            .child(settings_dialog(s, &t));
    }
    if s.drawer_open {
        root = root.child(device_drawer(s, &t));
    }
    root
}

fn topbar(s: &State, t: &tokens::Tokens, trailing: f32) -> El {
    row()
        .key("sh-topbar")
        .w_full()
        .h(40.0)
        .fill(t.sidebar)
        .items_center()
        .pl(12.0)
        .pr(12.0)
        .gap(12.0)
        .child(
            el().key("sidebar-toggle")
                .size(28.0, 28.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(if s.sidebar_open { "收起侧栏" } else { "展开侧栏" })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.sidebar_open = !s.sidebar_open)
                .child(icons::icon_stroke(icons::TOGGLE, 17.0, t.text2, 1.7)),
        )
        .child(
            row()
                .key("settings")
                .h(26.0)
                .px(12.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("设置")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    s.settings_open = !s.settings_open;
                    if s.settings_open {
                        s.drawer_open = false;
                    }
                })
                .child(text("设置").font(tokens::UI_14).color(t.text2)),
        )
        .child(el().key("titlebar-drag").h_full().grow(1.0).window_drag())
        .child(el().key("titlebar-system-inset").w(trailing).h_full())
}

fn sidebar(s: &State, t: &tokens::Tokens) -> El {
    let width = if s.sidebar_open { 302.0 } else { 0.0 };
    let mut sb = col()
        .key("sh-sidebar")
        .w(width)
        .h_full()
        .min_w(0.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.5, 0.0, 0.0], t.border1)
        .clip_x()
        .child(brand_row(s, t))
        .child(new_session_button(s, t));
    if s.new_session_open {
        sb = sb.child(new_session_card(s, t));
    }
    sb.child(section_header(s, t))
        .child(tree(s, t))
        .child(el().grow(1.0))
        .child(sidebar_bottom(s, t))
}

fn brand_row(s: &State, t: &tokens::Tokens) -> El {
    let brand_color = if s.dark { Color::WHITE } else { t.text1 };
    row()
        .key("brand")
        .w_full()
        .h(40.0)
        .mt(6.0)
        .items_center()
        .pl(16.0)
        .gap(5.0)
        .child(
            row()
                .mt(1.0)
                .items_center()
                .gap(5.0)
                .child(icons::brand(24.0, brand_color))
                .child(text("DSH").font(tokens::UI_18).color(brand_color))
                .child(
                    row()
                        .key("brand-pane")
                        .h(18.0)
                        .px(7.0)
                        .radius(4.0)
                        .fill(brand_color)
                        .center()
                        .child(text("PANE").font(tokens::BRAND_BADGE).color(t.bg0)),
                ),
        )
        .child(el().ml(2.0).child(host_status_pill(s, t)))
}

fn host_status_pill(s: &State, t: &tokens::Tokens) -> El {
    let (label, ink, fill) = if !s.host_mode {
        ("已连接".to_string(), t.shell_success_ink, t.success_soft)
    } else if let Some(_error) = &s.host_error {
        ("HOST 错误".to_string(), t.danger, t.danger_soft)
    } else if !s.host_running {
        ("HOST 连接中".to_string(), t.warn_ink, t.warn_soft)
    } else if s.host_status.state == host_source::LogStreamState::Reconnecting {
        ("HOST 重连中".to_string(), t.warn_ink, t.warn_soft)
    } else {
        ("HOST 只读".to_string(), t.shell_success_ink, t.success_soft)
    };
    row()
        .key("host-status")
        .h(18.0)
        .px(7.0)
        .radius(9.0)
        .fill(fill)
        .center()
        .help(if s.host_mode {
            "数据源：Host（只读；discovery/rpc/events）"
        } else {
            "数据源：夹具（BENCH-SIMULATED）"
        })
        .child(text(label).font(tokens::UI_11_TIGHT).color(ink))
}

fn new_session_button(s: &State, t: &tokens::Tokens) -> El {
    let readonly = s.host_mode;
    let mut button = row()
        .key("new-session")
        .w(277.0)
        .h(38.0)
        .ml(12.0)
        .mt(6.0)
        .mb(6.0)
        .radius(12.0)
        .fill(t.bg4)
        .border(0.5, t.border3)
        .center()
        .gap(6.0)
        .hover_fill(t.bg3)
        .focusable(!readonly)
        .role("button")
        .label(if readonly { "新会话（只读）" } else { "新会话" })
        .child(icons::icon16(icons::NEW_CHAT, 16.0, if readonly { t.text3 } else { t.text1 }, 1.0))
        .child(
            text(if readonly { "新会话（只读）" } else { "新会话" })
                .font(tokens::UI_14_MED22)
                .color(if readonly { t.text3 } else { t.text1 }),
        );
    if readonly {
        button = button.opacity(0.55).disabled(true);
    } else {
        button = button.on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.new_session_open = !s.new_session_open;
            s.selected = false;
            s.tab_open = false;
        });
    }
    button
}

fn section_header(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("workspace-header")
        .w_full()
        .h(36.0)
        .pl(20.0)
        .pr(13.0)
        .items_center()
        .justify_between()
        .child(text("工作区").font(tokens::UI_14).color(t.text3))
        .child(
            row()
                .gap(4.0)
                .items_center()
                .child(header_icon(
                    "tree-search",
                    icons::SEARCH,
                    t,
                    "搜索会话（原型未实现）",
                    false,
                ))
                .child(header_icon(
                    "tree-history",
                    icons::HISTORY,
                    t,
                    "历史会话（原型未实现）",
                    false,
                ))
                .child(header_icon(
                    "tree-new",
                    icons::FOLDER_PLUS,
                    t,
                    "新建项目会话",
                    true,
                )),
        )
}

fn header_icon(
    key: &'static str,
    path: &'static str,
    t: &tokens::Tokens,
    label: &'static str,
    enabled: bool,
) -> El {
    let mut button = el().key(key)
        .size(28.0, 28.0)
        .radius(6.0)
        .center()
        .hover_fill(t.hover)
        .focusable(enabled)
        .role("button")
        .label(label)
        .help(if enabled { label } else { "原型未实现" })
        .disabled(!enabled)
        .child(icons::icon(path, 16.0, t.text2));
    if enabled {
        button = button.on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.new_session_open = !s.new_session_open;
            if s.new_session_open {
                s.selected = false;
                s.tab_open = false;
            }
        });
    }
    button
}

fn tree(s: &State, t: &tokens::Tokens) -> El {
    if s.host_mode {
        return host_tree(s, t);
    }
    if !s.selected && !s.tab_open {
        return col().key("tree").w_full().mt(8.0);
    }
    let mut tree = col().key("tree").w_full();
    tree = tree.child(project_row(s, t));
    if s.project_open {
        tree = tree.child(session_row(s, t));
    }
    tree
}

fn project_row(s: &State, t: &tokens::Tokens) -> El {
    let label = text("baseline-main")
        .font(tokens::UI_14)
        .color(t.text1)
        .max_lines(1);
    let icon = if s.project_open {
        icons::folder_open(16.0, t.accent)
    } else {
        icons::icon16(icons::FOLDER_CLOSED, 16.0, t.accent, 1.0)
    };
    row()
        .key("project-row")
        .w(286.0)
        .h(32.0)
        .ml(8.0)
        .pl(12.0)
        .pr(8.0)
        .radius(12.0)
        .items_center()
        .gap(6.0)
        .hover_fill(t.hover)
        .focusable(true)
        .role("treeitem")
        .label("baseline-main")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.project_open = !s.project_open)
        .child(icon)
        .child(label)
}

fn session_row(s: &State, t: &tokens::Tokens) -> El {
    let selected = s.selected;
    col()
        .key("session-row")
        .w(279.0)
        .h(46.0)
        .ml(11.0)
        .mt(2.0)
        .pl(31.0)
        .pr(8.0)
        .py(3.0)
        .radius(12.0)
        .fill(if selected { t.hover } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .justify_center()
        .gap(1.0)
        .focusable(true)
        .role("treeitem")
        .label("log viewport simulated serial")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.selected = true;
            s.tab_open = true;
        })
        .child(
            row()
                .h(20.0)
                .items_center()
                .gap(6.0)
                .child(
                    row()
                        .key("human-badge")
                        .h(16.0)
                        .min_w(16.0)
                        .px(5.0)
                        .radius(5.0)
                        .fill(t.human_soft)
                        .center()
                        .child(text("human").font(tokens::UI_10_STRONG).color(t.human)),
                )
                .child(
                    row()
                        .w(16.0)
                        .h(20.0)
                        .center()
                        .child(icons::dot(6.0, t.success)),
                )
                .child(
                    text("log viewport simulated serial")
                        .font(tokens::UI_14_MED)
                        .color(t.text1)
                        .truncate()
                        .grow(1.0),
                ),
        )
        .child(
            text("BENCH-SIMULATED · 921600")
                .font(tokens::UI_12)
                .color(t.text3)
                .truncate(),
        )
}

fn host_selected_session(s: &State) -> Option<&host_source::SessionInfo> {
    let id = s.host_selected.as_deref()?;
    s.host_sessions.iter().find(|session| session.id == id)
}

fn host_tree(s: &State, t: &tokens::Tokens) -> El {
    let mut tree = col().key("tree").w_full().mt(8.0).gap(2.0);
    if s.host_sessions.is_empty() {
        return tree;
    }
    let project = s
        .host_sessions
        .iter()
        .map(|session| session.project.as_str())
        .find(|project| !project.is_empty())
        .unwrap_or("未分类");
    tree = tree.child(
        row()
            .key("host-project")
            .w(280.0)
            .h(32.0)
            .mx(10.0)
            .pl(16.0)
            .pr(8.0)
            .radius(8.0)
            .items_center()
            .gap(8.0)
            .child(icons::folder_open(16.0, t.accent))
            .child(text(project.to_string()).font(tokens::UI_14).color(t.text1).max_lines(1)),
    );
    for session in &s.host_sessions {
        tree = tree.child(host_session_row(s, session, t));
    }
    tree
}

fn host_session_row(s: &State, session: &host_source::SessionInfo, t: &tokens::Tokens) -> El {
    let subscribed = host_subscribed_to(s, &session.id);
    let selected = subscribed && s.host_selected.as_deref() == Some(session.id.as_str());
    let dot = if session.online() {
        t.success
    } else if session.state == "error" {
        t.danger
    } else if session.presence == "suspended" {
        t.accent
    } else {
        t.warn
    };
    let id = session.id.clone();
    let tag = if subscribed { "已订阅" } else { "未订阅" };
    let accessibility = format!("{}（{tag}）", session.title());
    let row = row()
        .key(format!("host-session-{}", session.id))
        .w(280.0)
        .h(42.0)
        .mx(10.0)
        .pl(12.0)
        .pr(8.0)
        .radius(12.0)
        .fill(if selected { t.hover } else { Color::TRANSPARENT })
        .hover_fill(if subscribed { t.hover } else { Color::TRANSPARENT })
        .focusable(subscribed)
        .role("treeitem")
        .label(accessibility)
        .disabled(!subscribed)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            let _ = select_host_session(s, &id);
        })
        .child(icons::dot(6.0, dot))
        .child(
            col()
                .grow(1.0)
                .gap(1.0)
                .child(
                    text(session.title())
                        .font(tokens::UI_14)
                        .color(if subscribed { t.text1 } else { t.text3 })
                        .truncate(),
                )
                .child(
                    text(format!("{} · {}", session.endpoint(), tag))
                        .font(tokens::UI_12)
                        .color(if subscribed { t.text2 } else { t.text3 })
                        .truncate(),
                ),
        );
    if subscribed { row } else { row.opacity(0.6) }
}

fn sidebar_bottom(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("sidebar-bottom")
        .w(302.0)
        .h(36.0)
        .pl(8.0)
        .pr(9.0)
        .mb(6.0)
        .items_center()
        .gap(4.0)
        .child(
            row()
                .key("device-manage")
                .grow(1.0)
                .h(36.0)
                .radius(12.0)
                .fill(t.bg2)
                .pl(8.0)
                .pr(8.0)
                .gap(6.0)
                .items_center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label("设备管理")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.drawer_open = !s.drawer_open)
                .child(icons::icon_stroke(icons::DEVICE_TOGGLE, 16.0, t.text2, 1.6))
                .child(text("设备管理").font(tokens::UI_14).color(t.text2)),
        )
        .child(
            el().key("layout-toggle")
                .size(36.0, 36.0)
                .radius(18.0)
                .fill(t.bg2)
                .border(0.5, t.border3)
                .center()
                .hover_fill(t.bg3)
                .focusable(false)
                .disabled(true)
                .role("button")
                .label("切换布局（原型未实现）")
                .help("原型未实现")
                .child(icons::icon_stroke(icons::LAYOUT_SINGLE, 16.0, t.text2, 1.8)),
        )
}

// ────────────────────────────── 内容区 ──────────────────────────────

fn host_stream_banner(s: &State, t: &tokens::Tokens) -> El {
    use host_source::LogStreamState;
    let (summary, color) = if let Some(sub) = &s.host_subscription {
        let st = &s.host_status;
        let state_text = match st.state {
            LogStreamState::Connecting => "连接中",
            LogStreamState::Streaming => "已连接",
            LogStreamState::Reconnecting => "重连中（stale）",
        };
        let mut parts = vec![format!(
            "订阅源 {} · 日志流：{}",
            sub.session_id, state_text
        )];
        if matches!(st.state, LogStreamState::Reconnecting) && !st.reason.is_empty() {
            parts.push(st.reason.clone());
        }
        if st.reconnects > 0 {
            parts.push(format!("重连 {}", st.reconnects));
        }
        if st.snapshot_rebaseline {
            parts.push("snapshot 重新基线（无 since 回放）".to_string());
        }
        if st.snapshot_truncated_lines > 0 || st.snapshot_archived_lines > 0 {
            parts.push(format!(
                "snapshot 截断 {} 行/归档 {} 行",
                st.snapshot_truncated_lines, st.snapshot_archived_lines
            ));
        }
        if st.gap_lines > 0 {
            parts.push(format!("缺口 {} 行", st.gap_lines));
        }
        if st.duplicate_seq > 0 {
            parts.push(format!("重复 {} 行", st.duplicate_seq));
        }
        if st.ignored_frames > 0 {
            parts.push(format!(
                "忽略帧 {}（{}）",
                st.ignored_frames, st.last_ignored_type
            ));
        }
        if st.server_dropped_lines > 0 {
            parts.push(format!("服务端丢行 {}", st.server_dropped_lines));
        }
        if s.host_dropped_lines > 0 {
            parts.push(format!("客户端丢行 {}", s.host_dropped_lines));
        }
        if st.queue_dropped_events > 0 || st.queue_dropped_lines > 0 {
            parts.push(format!(
                "队列溢出 {} 事件/{} 行",
                st.queue_dropped_events, st.queue_dropped_lines
            ));
        }
        let warn = matches!(st.state, LogStreamState::Reconnecting)
            || st.snapshot_truncated_lines > 0
            || st.gap_lines > 0
            || st.duplicate_seq > 0
            || st.ignored_frames > 0
            || st.server_dropped_lines > 0
            || s.host_dropped_lines > 0
            || st.queue_dropped_events > 0
            || st.queue_dropped_lines > 0;
        (parts.join(" · "), if warn { t.warn } else { t.text2 })
    } else {
        ("未订阅（固定订阅首个串口会话）".to_string(), t.text3)
    };
    row()
        .key("host-stream-banner")
        .w_full()
        .h(24.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(14.0)
        .pr(8.0)
        .items_center()
        .child(
            text(summary)
                .font(tokens::MONO_11)
                .color(color)
                .truncate(),
        )
}

fn content(s: &State, t: &tokens::Tokens) -> El {
    let body = col()
        .key("sh-content")
        .grow(1.0)
        .h_full()
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .corners([16.0, 0.0, 0.0, 0.0])
        .clip_corners([16.0, 0.0, 0.0, 0.0])
        .child(device_card(s, t));
    if s.selected || s.tab_open {
        let mut page = body.child(tabs(s, t));
        if s.host_mode {
            page = page.child(host_stream_banner(s, t));
        }
        if s.flashing {
            page = page.child(flash_banner(t));
        }
        page.child(pane_actions(s, t))
            .child(log_area(s, t))
            .child(send_bar(s, t))
    } else {
        let mut page = body;
        if s.host_mode {
            page = page.child(host_stream_banner(s, t));
        }
        if s.scene == Scene::TerminalReplay {
            page.child(terminal_replay_view(s, t))
        } else {
            page.child(empty_state(t))
        }
    }
}

fn flash_banner(t: &tokens::Tokens) -> El {
    row()
        .key("flash-banner")
        .w_full()
        .h(30.0)
        .fill(t.warn.alpha(0.12))
        .border_sides([0.0, 0.0, 0.5, 0.0], Color::srgb(0x7D581B))
        .pl(9.0)
        .gap(7.0)
        .items_center()
        .child(icons::dot(6.0, t.warn))
        .child(text("烧录中").font(tokens::UI_12_MED).color(t.warn))
}

fn device_card(s: &State, t: &tokens::Tokens) -> El {
    let (subtitle, subtitle_color) = if s.host_mode {
        if s.host_error.is_some() {
            ("Host 连接失败".to_string(), t.danger)
        } else if let Some(session) = host_selected_session(s) {
            (
                format!(
                    "{} · {} · 源 {}",
                    session.endpoint(),
                    session.presence,
                    session.id
                ),
                t.text1,
            )
        } else if let Some(sub) = &s.host_subscription {
            (
                format!("等待会话 {} · 源 {}", sub.session_id, sub.session_id),
                t.warn_ink,
            )
        } else if !s.host_running {
            ("正在连接 Host…".to_string(), t.warn_ink)
        } else {
            ("未订阅会话（固定订阅首个串口会话）".to_string(), t.text2)
        }
    } else {
        ("未发现设备".to_string(), t.text1)
    };
    let retry_label = if s.host_mode { "只读" } else { "重试" };
    col()
        .key("device-card")
        .w_full()
        .h(95.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border1)
        .pt(8.0)
        .px(13.0)
        .pb(9.0)
        .gap(4.0)
        .child(text("设备状态").font(tokens::UI_13_MED).color(t.text1))
        .child(
            text(subtitle)
                .font(tokens::UI_13)
                .color(subtitle_color)
                .truncate(),
        )
        .child(
            row()
                .key("device-retry")
                .h(30.0)
                .w_full()
                .radius(8.0)
                .fill(t.bg1)
                .border(0.5, t.border4)
                .center()
                .hover_fill(t.bg2)
                .focusable(false)
                .disabled(true)
                .role("button")
                .label("重试（原型未实现）")
                .help("原型未实现")
                .child(
                    text(retry_label)
                        .font(tokens::UI_13)
                        .color(if s.host_mode { t.text3 } else { t.text1 }),
                ),
        )
}

fn empty_state(t: &tokens::Tokens) -> El {
    col()
        .key("empty-state")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .pb(2.0)
        .center()
        .child(icons::icon_stroke(icons::TERMINAL, 42.0, t.text3, 1.8).opacity(0.45))
}

fn terminal_replay_view(s: &State, t: &tokens::Tokens) -> El {
    let line = terminal_replay::display_line(&s.terminal_lines);
    col()
        .key("terminal-replay")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .px(10.0)
        .pt(8.0)
        .gap(6.0)
        .child(
            text(format!(
                "TerminalScreen 回放（只读一行 · {}×{} · altScreen={}）",
                s.terminal_cols, s.terminal_rows, s.terminal_alt_screen
            ))
            .font(tokens::UI_12)
            .color(t.text3),
        )
        .child(
            row()
                .key("terminal-replay-row")
                .w_full()
                .h(27.0)
                .fill(t.bg1)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .pl(10.0)
                .items_center()
                .child(
                    text(line.clone())
                        .key("terminal-replay-line")
                        .font(tokens::MONO_12)
                        .color(t.text1)
                        .selectable(true)
                        .max_lines(1),
                ),
        )
}

fn tabs(s: &State, t: &tokens::Tokens) -> El {
    let (tab_label, tab_dot) = if s.host_mode {
        match host_selected_session(s) {
            Some(session) => {
                let dot = if session.online() {
                    t.success
                } else if session.state == "error" {
                    t.danger
                } else if session.presence == "suspended" {
                    t.accent
                } else {
                    t.warn
                };
                (
                    if session.path.is_empty() { session.title() } else { session.path.clone() },
                    dot,
                )
            }
            None => ("HOST".to_string(), t.text3),
        }
    } else {
        (
            "BENCH-SIMULATED".to_string(),
            if s.flashing { t.accent } else { t.success },
        )
    };
    row()
        .key("tabs")
        .w_full()
        .h(41.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(8.0)
        .pr(8.0)
        .pt(5.0)
        .gap(6.0)
        .child(
            col()
                .key("tab-active")
                .h(30.0)
                .pt(1.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(0.5, t.border3)
                .clip_corners([8.0, 8.0, 8.0, 8.0])
                .child(
                    row()
                        .h(26.0)
                        .pl(11.0)
                        .pr(7.0)
                        .items_center()
                        .gap(6.0)
                        .child(icons::dot(6.0, tab_dot))
                        .child(
                            text(truncate_tab_name(&tab_label))
                                .font(tokens::UI_12_STRONG)
                                .color(t.accent)
                                .max_w(96.0)
                                .max_lines(1),
                        )
                        .child(
                            el().key("tab-close")
                                .size(24.0, 24.0)
                                .radius(4.0)
                                .center()
                                .hover_fill(t.hover)
                                .focusable(false)
                                .disabled(true)
                                .role("button")
                                .label("关闭会话（原型未实现）")
                                .help("原型未实现")
                                .child(icons::icon(icons::CLOSE, 11.0, t.accent)),
                        ),
                )
                .child(el().w_full().h(2.0).fill(t.accent)),
        )
}

fn pane_actions(s: &State, t: &tokens::Tokens) -> El {
    let term = s.search_term().to_string();
    let mut actions = row()
        .key("pane-actions")
        .w_full()
        .h(34.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(6.0)
        .pr(6.0)
        .pt(if s.flashing { 1.0 } else { 0.0 })
        .pb(2.0)
        .gap(3.0)
        .items_center()
        .child(
            row()
                .gap(4.0)
                .items_center()
                .child(text("RX").font(tokens::UI_12).color(t.text2))
                .child(
                    text(format_rate(s.rx_bps))
                        .font(tokens::MONO_12_STRONG)
                        .color(t.text1),
                ),
        )
        .child(
            row()
                .gap(4.0)
                .items_center()
                .child(
                    text(with_commas(s.line_total_rows()))
                        .font(tokens::MONO_12_STRONG)
                        .color(t.text1),
                )
                .child(text("行").font(tokens::UI_12).color(t.text2)),
        );
    let auto_border = if s.auto_scroll {
        if s.dark { Color::srgb(0x306344) } else { Color::srgb(0xA4C7B1) }
    } else {
        t.border4
    };
    actions = actions.child(
        row()
            .key("autoscroll-toggle")
            .h(23.0)
            .pl(9.0)
            .pr(9.0)
            .radius(8.0)
            .border(0.5, auto_border)
            .center()
            .hover_fill(t.hover)
            .focusable(true)
            .role("button")
            .label("自动滚动")
            .on_press(|s: &mut State, tx: &mut rune::Tx| {
                s.auto_scroll = !s.auto_scroll;
                s.pin_bottom = s.auto_scroll;
                s.follow_suspended = false;
                if s.auto_scroll {
                    tx.scroll_to_bottom("log");
                }
            })
            .child(
                text("自动滚动")
                    .font(tokens::UI_12)
                    .color(if s.auto_scroll { t.success_ink } else { t.text2 }),
            ),
    );
    let hex_color = if s.hex_view { t.success_ink } else { t.text2 };
    let hex_border = if s.hex_view {
        if s.dark { Color::srgb(0x306344) } else { Color::srgb(0xA4C7B1) }
    } else {
        t.border4
    };
    let mut hex_button = row()
        .key("hex-toggle")
        .h(23.0)
        .pl(9.0)
        .pr(9.0)
        .radius(8.0)
        .border(0.5, hex_border)
        .center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label("HEX")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.hex_view = !s.hex_view;
        })
        .child(text("HEX").font(tokens::UI_12).color(hex_color));
    if !s.hex_view {
        hex_button = hex_button.opacity(0.55);
    }
    actions = actions.child(hex_button);
    if let Some(status) = s.copy_status {
        actions = actions.child(
            text(status)
                .key("copy-status")
                .font(tokens::UI_12)
                .color(t.success_ink),
        );
    }
    actions = actions
        .child(el().grow(1.0))
        .child(
            row()
                .key("log-search")
                .w(240.0)
                .h(26.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(0.5, t.border4)
                .items_center()
                .pl(7.0)
                .pr(8.0)
                .gap(6.0)
                .child(icons::icon(icons::SEARCH, 13.0, t.text3))
                .child(
                    text_input(&s.search, tokens::UI_12)
                        .key("log-search-input")
                        .label("搜索")
                        .grow(1.0)
                        .h(26.0)
                        .pt(4.0)
                        .pl(1.0)
                        .color(t.text1)
                        .placeholder("在可见日志中搜索", t.text3)
                        .placeholder_font(tokens::UI_12)
                        .on_edit(|s: &mut State| &mut s.search),
                ),
        )
        .child(
            row()
                .key("filter-summary")
                .w(67.0)
                .h(25.0)
                .px(7.0)
                .radius(8.0)
                .fill(t.bg1)
                .border(0.5, t.border4)
                .center()
                .gap(5.0)
                .focusable(false)
                .disabled(true)
                .role("button")
                .label("过滤（原型未实现）")
                .help("原型未实现：过滤浮层")
                .child(icons::icon(icons::FILTER, 12.0, t.text2))
                .child(
                    text(format!("过滤 {}", s.filter_count))
                        .font(tokens::UI_12)
                        .color(t.text2),
                ),
        );
    let copy_icon = if s.copy_status.is_some() { icons::COPY } else { icons::COPY };
    actions = actions
        .child(pane_icon_button(
            "pane-copy",
            copy_icon,
            t,
            "复制日志",
            Some(|s: &mut State, tx: &mut rune::Tx| {
                let payload = s.copy_payload();
                tx.copy(payload);
                s.copy_status = Some("已复制。");
            }),
        ))
        .child(pane_icon_button(
            "pane-pause",
            if s.paused { icons::PLAY } else { icons::PAUSE },
            t,
            if s.paused { "继续日志" } else { "暂停日志" },
            Some(|s: &mut State, _tx: &mut rune::Tx| {
                if s.paused {
                    s.paused = false;
                    s.pending_count = 0;
                } else {
                    s.paused = true;
                    s.pending_count = 0;
                }
                s.log_revision = s.log_revision.wrapping_add(1);
            }),
        ))
        .child(pane_icon_button(
            "pane-clear",
            icons::CLEAR,
            t,
            "清空日志",
            Some(|s: &mut State, _tx: &mut rune::Tx| {
                s.lines.clear();
                s.pending_count = 0;
                s.copy_status = None;
                s.first_visible = 0;
                s.last_visible = 0;
                s.thumb_top = 13.0;
                s.log_revision = s.log_revision.wrapping_add(1);
            }),
        ));
    let _ = term;
    actions
}

fn pane_icon_button(
    key: &'static str,
    path: &'static str,
    t: &tokens::Tokens,
    label: &'static str,
    handler: Option<fn(&mut State, &mut rune::Tx)>,
) -> El {
    let mut button = el().key(key)
        .size(25.0, 25.0)
        .radius(6.0)
        .center()
        .hover_fill(t.hover)
        .focusable(handler.is_some())
        .role("button")
        .label(label)
        .child(icons::icon(path, 14.0, t.text2));
    if let Some(f) = handler {
        button = button.on_press(f);
    }
    button
}

fn log_area(s: &State, t: &tokens::Tokens) -> El {
    let hidden_above = s.first_visible;
    let visible = s.visible_count();
    let hidden_below = s
        .lines
        .len()
        .min(visible)
        .saturating_sub(s.last_visible.max(s.first_visible));
    let hidden_below = if s.flashing {
        s.total_rows().saturating_sub(s.last_visible.max(s.first_visible).min(s.total_rows()))
    } else {
        hidden_below
    };
    let mut area = col().key("log-area").w_full().grow(1.0).min_h(0.0);
    if hidden_above > 0 {
        area = area.child(
            row()
                .key("log-above")
                .w_full()
                .h(20.0)
                .fill(t.bg2)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .pl(10.0)
                .items_center()
                .child(
                    text(format!("… 上方还有 {hidden_above} 行"))
                        .font(tokens::UI_12)
                        .color(t.text2),
                ),
        );
    }
    area = area.child(log_stack(s, t));
    if hidden_below > 0 {
        area = area.child(
            row()
                .key("log-below")
                .w_full()
                .h(20.0)
                .fill(t.bg2)
                .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                .pl(10.0)
                .items_center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label("跳到底部")
                .on_press(|s: &mut State, tx: &mut rune::Tx| {
                    s.auto_scroll = true;
                    s.pin_bottom = true;
                    s.follow_suspended = false;
                    tx.scroll_to_bottom("log");
                })
                .child(
                    text(format!("… 下方还有 {hidden_below} 行 · 跳到底部"))
                        .font(tokens::UI_13)
                        .color(t.text2),
                ),
        );
    }
    area
}

fn log_stack(s: &State, t: &tokens::Tokens) -> El {
    let thumb = s.thumb_top.clamp(13.0, 524.0);
    row()
        .key("log-stack")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .child(log_viewport(s, t))
        .child(
            col()
                .key("log-scrollbar")
                .w(10.0)
                .h_full()
                .fill(t.bg2)
                .on_drag(|s: &mut State, drag: &mut rune::Drag, tx: &mut rune::Tx| {
                    match drag.phase {
                        rune::Phase::Down => {
                            s.thumb_drag_y = drag.y;
                            s.thumb_drag_base = s.thumb_top;
                        }
                        rune::Phase::Move => {
                            let top =
                                (s.thumb_drag_base + (drag.y - s.thumb_drag_y)).clamp(13.0, 527.0);
                            let frac = (top - 13.0) / 514.0;
                            let visible =
                                s.last_visible.saturating_sub(s.first_visible).max(1);
                            let max_index = s.total_rows().saturating_sub(visible);
                            tx.scroll_to_instant("log", 0.0, frac * max_index as f32 * 27.0);
                        }
                        rune::Phase::Up => {}
                    }
                })
                .child(
                    el().key("log-thumb")
                        .absolute(2.0, thumb)
                        .size(6.0, 11.0)
                        .radius(3.0)
                        .fill(Color::srgb(0x9F9F9F)),
                ),
        )
}

fn log_viewport(s: &State, t: &tokens::Tokens) -> El {
    let text_color = t.success_ink;
    let hit_bg = t.warn.alpha(0.24);
    let row_border = t.border1;
    let flash_tag_bg = t.success.alpha(0.12);
    let flash_tag_ink = t.success_ink;
    let accent_ink = t.accent_ink;
    let text1_color = t.text1;
    let agent_color = t.agent;
    let agent_bg = t.agent.alpha(0.09);
    let term = s.search_term().to_string();
    let total_rows = s.total_rows();
    let visible = s.visible_count();
    let hex_view = s.hex_view;
    let revision = s.log_revision;
    let texts: Vec<String> = (0..total_rows).map(|i| s.row_text(i)).collect();
    let copy_texts = texts.clone();
    col()
        .key("log")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg1)
        .clip_x()
        .pb(4.0)
        .scroll(ScrollSpec {
            stick_bottom: s.pin_bottom,
        })
        .freeze_while_selected(true)
        .on_at_bottom(|s: &mut State, at: bool| {
            let prev = s.at_bottom;
            s.at_bottom = Some(at);
            if prev.is_none() || prev == Some(at) {
                return;
            }
            if !at && s.auto_scroll {
                s.auto_scroll = false;
                s.pin_bottom = false;
                s.follow_suspended = true;
            } else if at && s.follow_suspended {
                s.follow_suspended = false;
                s.auto_scroll = true;
                s.pin_bottom = true;
            }
        })
        .child(
            col()
                .key("log-rows")
                .w_full()
                .pb(0.0)
                .growth(GrowthSpec::default())
                .selection_group(true)
                .virtual_rows(
                    total_rows,
                    27.0,
                    |s: &State, i| {
                        let visible = s.visible_count();
                        if i < visible {
                            let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                            format!("log-{seq}").into()
                        } else if s.flashing {
                            if i == visible {
                                "log-workflow".into()
                            } else {
                                format!("log-flash-{}", (i - visible - 1) * 10).into()
                            }
                        } else {
                            format!("log-extra-{i}").into()
                        }
                    },
                    move |s: &State, i| {
                        if i < visible {
                            let line = s.lines.get(i).map(|line| line.text.as_str()).unwrap_or("");
                            let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                            let display = if hex_view {
                                format_hex_bytes(line)
                            } else {
                                line.to_string()
                            };
                            let color = if hex_view { accent_ink } else { text_color };
                            let mut label = text(display)
                                .font(tokens::MONO_12)
                                .color(color)
                                .selectable(true)
                                .max_lines(1);
                            if !hex_view && !term.is_empty() {
                                let highlights: Vec<TextHighlight> = match_ranges(line, &term)
                                    .into_iter()
                                    .map(|range| {
                                        TextHighlight::new(range, hit_bg)
                                            .pad(0.0)
                                            .radius(2.0)
                                            .vpad(0.0)
                                    })
                                    .collect();
                                if !highlights.is_empty() {
                                    label = label.text_highlights(highlights);
                                }
                            }
                            return row()
                                .key(format!("log-row-{seq}"))
                                .w_full()
                                .h(27.0)
                                .pl(10.0)
                                .pr(10.0)
                                .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                                .items_center()
                                .child(label);
                        }
                        if i == visible {
                            return row()
                                .key("log-workflow")
                                .w_full()
                                .h(27.0)
                                .pl(10.0)
                                .pr(10.0)
                                .fill(agent_bg)
                                .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                                .items_center()
                                .child(
                                    text("benchmark-simulation started; serial session suspended for esptool.")
                                        .font(tokens::MONO_12)
                                        .color(agent_color)
                                        .selectable(true)
                                        .max_lines(1),
                                );
                        }
                        let percent = (i - visible - 1) * 10;
                        row()
                            .key(format!("log-flash-{percent}"))
                            .w_full()
                            .h(27.0)
                            .pl(10.0)
                            .pr(10.0)
                            .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                            .items_center()
                            .gap(5.0)
                            .child(
                                row()
                                    .h(18.0)
                                    .px(4.0)
                                    .radius(4.0)
                                    .fill(flash_tag_bg)
                                    .center()
                                    .child(text("烧录").font(tokens::MONO_12_STRONG18).color(flash_tag_ink)),
                            )
                            .child(
                                text(format!("SIMULATED {percent}%"))
                                    .font(tokens::MONO_12)
                                    .color(text1_color)
                                    .selectable(true)
                                    .max_lines(1),
                            )
                    },
                )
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
                })
                .on_visible_rows(|s: &mut State, rows: Range<usize>| {
                    let first = rows.start;
                    let last = rows.end;
                    if s.first_visible != first || s.last_visible != last {
                        s.first_visible = first;
                        s.last_visible = last;
                        let visible = last.saturating_sub(first).max(1);
                        let denom = s.total_rows().saturating_sub(visible).max(1);
                        let frac = (first as f32 / denom as f32).clamp(0.0, 1.0);
                        s.thumb_top = 13.0 + frac * 514.0;
                        true
                    } else {
                        false
                    }
                }),
        )
}

fn send_bar(s: &State, t: &tokens::Tokens) -> El {
    let readonly = s.host_mode || s.flashing;
    let border = if s.send_focused && !readonly { 1.0 } else { 0.5 };
    let border_color = if s.send_focused && !readonly { t.accent } else { t.border4 };
    let send_bg = if s.flashing || s.host_mode {
        if s.dark {
            Color::srgb(0x333B4B)
        } else {
            Color::srgb(0xD8E3FB)
        }
    } else {
        t.accent
    };
    let send_fg = if s.flashing || s.host_mode { t.text2 } else { Color::WHITE };
    row()
        .key("send-bar")
        .w_full()
        .h(37.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .pl(6.0)
        .pr(6.0)
        .pt(5.0)
        .gap(5.0)
        .items_start()
        .child(
            text_input(&s.send, tokens::MONO_12)
                .key("send-input")
                .label("发送内容")
                .grow(1.0)
                .h(28.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(border, border_color)
                .px(7.0)
                .pt(4.0)
                .color(t.text1)
                .placeholder(s.send_placeholder(), t.text3)
                .placeholder_font(tokens::UI_12)
                .read_only(readonly)
                .opacity(if s.flashing { 0.7 } else { 1.0 })
                .on_edit(|s: &mut State| &mut s.send),
        )
        .child(
            row()
                .key("send-mode")
                .w(73.0)
                .h(28.0)
                .radius(8.0)
                .border(0.5, t.border4)
                .fill(t.bg2)
                .items_center()
                .padding(1.0)
                .gap(1.0)
                .child(send_mode_button(0, "文本", s, t))
                .child(send_mode_button(1, "HEX", s, t)),
        )
        .child(tc_select("send-ending", "CRLF", t, s.flashing))
        .child(tc_select("send-encoding", "UTF-8", t, s.flashing))
        .child(
            row()
                .key("send-button")
                .h(28.0)
                .px(8.0)
                .radius(8.0)
                .fill(send_bg)
                .center()
                .focusable(false)
                .disabled(true)
                .role("button")
                .label("发送（原型未实现）")
                .help("原型未实现：只读原型不发送")
                .child(text("发送").font(tokens::UI_13).color(send_fg)),
        )
}

fn send_mode_button(mode: usize, label: &'static str, s: &State, t: &tokens::Tokens) -> El {
    let on = s.send_mode == mode;
    let mut button = row()
        .key(if mode == 0 { "send-mode-text" } else { "send-mode-hex" })
        .grow(1.0)
        .h(24.0)
        .px(0.0)
        .radius(3.0)
        .fill(if on { t.bg1 } else { Color::TRANSPARENT });
    if on {
        button = button.box_shadow(Shadow {
            x: 0.0,
            y: 0.0,
            blur: 0.0,
            spread: 0.5,
            color: t.border4,
            inset: false,
        });
    }
    button
        .center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| s.send_mode = mode)
        .child(
            text(label)
                .font(tokens::UI_12)
                .color(if on { t.text1 } else { t.text2 }),
        )
}

fn tc_select(key: &'static str, value: &'static str, t: &tokens::Tokens, dimmed: bool) -> El {
    let button = row()
        .key(key)
        .w(62.0)
        .h(28.0)
        .px(4.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .items_center()
        .justify_between()
        .focusable(false)
        .disabled(true)
        .role("button")
        .label(format!("{value}（原型未实现）"))
        .help("原型未实现：只读下拉")
        .child(text(value).font(tokens::UI_13).color(t.text1))
        .child(icons::tri_down(10.0, 6.0, t.text1));
    if dimmed { button.opacity(0.7) } else { button }
}

// ────────────────────────── 设置弹层 ──────────────────────────

fn scrim(t: &tokens::Tokens) -> El {
    el()
        .key("scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .backdrop_blur(2.0)
        .fill(t.scrim)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.settings_open = false;
            s.drawer_open = false;
        })
}

fn settings_dialog(s: &State, t: &tokens::Tokens) -> El {
    let selected_border = if s.dark {
        Color::srgb(0x979DA6)
    } else {
        Color::srgb(0x61666B)
    };
    let scope = ["全部项目", "当前项目", "当前会话"][s.scope_choice.min(2)];
    let send_mode = ["发送栏", "命令行"][s.send_mode_choice.min(1)];
    col()
        .key("settings")
        .absolute(360.0, 92.0)
        .w(560.0)
        .radius(28.0)
        .fill(t.bg2)
        .box_shadow(Shadow {
            x: 0.0,
            y: 0.0,
            blur: 0.0,
            spread: 0.5,
            color: t.border4,
            inset: false,
        })
        .box_shadow(Shadow {
            x: 0.0,
            y: 3.0,
            blur: 8.0,
            spread: 0.0,
            color: Color::srgba(0x0000000A),
            inset: false,
        })
        .box_shadow(Shadow {
            x: 0.0,
            y: 0.0,
            blur: 20.0,
            spread: 0.0,
            color: Color::srgba(0x0000000D),
            inset: false,
        })
        .px(14.0)
        .pt(14.0)
        .pb(14.0)
        .child(
            row()
                .key("settings-head")
                .w_full()
                .h(30.0)
                .items_center()
                .gap(8.0)
                .mb(10.0)
                .child(icons::icon(icons::SETTINGS, 16.0, t.text2))
                .child(text("设置").font(tokens::UI_16_MED).color(t.text1))
                .child(el().grow(1.0))
                .child(
                    el()
                        .key("settings-close")
                        .size(30.0, 30.0)
                        .radius(8.0)
                        .center()
                        .hover_fill(t.hover)
                        .focusable(true)
                        .role("button")
                        .label("关闭设置")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.settings_open = false)
                        .child(icons::icon(icons::CLOSE, 17.0, t.text2)),
                ),
        )
        .child(
            col()
                .key("settings-body")
                .w_full()
                .gap(6.0)
                .child(
                    col()
                        .key("appearance")
                        .w_full()
                        .pt(16.0)
                        .pb(17.0)
                        .gap(8.0)
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
                        .child(text("外观").font(tokens::UI_14_LH22).color(t.text1))
                        .child(
                            row()
                                .w_full()
                                .h(81.0)
                                .gap(8.0)
                                .child(appearance_card(0, "浅色", s, t, selected_border))
                                .child(appearance_card(1, "深色", s, t, selected_border))
                                .child(appearance_card(2, "跟随系统", s, t, selected_border)),
                        ),
                )
                .child(field_row(
                    "可见范围",
                    select_control("settings-scope", scope, t).on_press(
                        |s: &mut State, _tx: &mut rune::Tx| {
                            s.scope_choice = (s.scope_choice + 1) % 3;
                        },
                    ),
                    t,
                ))
                .child(field_row(
                    "发送方式",
                    select_control("settings-send-mode", send_mode, t).on_press(
                        |s: &mut State, _tx: &mut rune::Tx| {
                            s.send_mode_choice = (s.send_mode_choice + 1) % 2;
                        },
                    ),
                    t,
                ))
                .child(check_field_row(
                    "解析",
                    "settings-parse",
                    s.parse_on,
                    t,
                    |s: &mut State, _tx: &mut rune::Tx| s.parse_on = !s.parse_on,
                ))
                .child(check_field_row(
                    "时间戳",
                    "settings-timestamps",
                    s.timestamps_on,
                    t,
                    |s: &mut State, _tx: &mut rune::Tx| s.timestamps_on = !s.timestamps_on,
                ))
                .child(check_field_row(
                    "级别",
                    "settings-level",
                    s.levels_on,
                    t,
                    |s: &mut State, _tx: &mut rune::Tx| s.levels_on = !s.levels_on,
                ))
                .child(field_row(
                    "最大日志行数",
                    number_input(&s.max_lines, "settings-max-lines", t)
                        .on_edit(|s: &mut State| &mut s.max_lines),
                    t,
                ))
                .child(field_row(
                    "最大日志字节数",
                    number_input(&s.max_bytes, "settings-max-bytes", t)
                        .on_edit(|s: &mut State| &mut s.max_bytes),
                    t,
                ))
                .child(field_row(
                    "日志保留天数",
                    number_input(&s.retention, "settings-retention", t)
                        .placeholder("未设置", t.text3)
                        .placeholder_font(tokens::UI_12)
                        .on_edit(|s: &mut State| &mut s.retention),
                    t,
                ))
                .child(guard_section(s, t)),
        )
        .child(
            row()
                .key("settings-footer")
                .w_full()
                .h(30.0)
                .mt(10.0)
                .justify_end()
                .child(
                    row()
                        .key("settings-save")
                        .h(30.0)
                        .px(11.0)
                        .radius(8.0)
                        .fill(t.accent)
                        .center()
                        .focusable(false)
                        .disabled(true)
                        .role("button")
                        .label("保存设置（原型未实现）")
                        .help("原型未实现：只读原型不写 Host 设置")
                        .child(
                            text("保存设置")
                                .font(tokens::UI_13)
                                .color(Color::WHITE),
                        ),
                ),
        )
}

fn appearance_card(
    choice: usize,
    label: &'static str,
    s: &State,
    t: &tokens::Tokens,
    selected_border: Color,
) -> El {
    let selected = s.appearance_choice == choice;
    let cube = if s.dark {
        Color::srgb(0x353638)
    } else {
        Color::srgb(0xF5F6F7)
    };
    let selected_fill = if s.dark {
        Color::srgb(0x43454A)
    } else {
        Color::srgb(0xEBEEF2)
    };
    let hover = if s.dark {
        Color::srgba(0xFFFFFF14)
    } else {
        Color::srgba(0x2631480F)
    };
    col()
        .key(format!("appearance-{choice}"))
        .grow(1.0)
        .h(81.0)
        .radius(20.0)
        .fill(if selected { selected_fill } else { cube })
        .border(0.5, if selected { selected_border } else { Color::TRANSPARENT })
        .items_center()
        .pt(20.0)
        .gap(4.0)
        .hover_fill(hover)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.appearance_choice = choice;
            s.dark = choice != 0;
        })
        .child(icons::theme(choice, 16.0, t.text1))
        .child(text(label).font(tokens::UI_13).color(t.text1))
}

fn field_row(label: &'static str, control: El, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .h(29.0)
        .mb(4.0)
        .items_center()
        .gap(8.0)
        .child(text(label).font(tokens::UI_12).color(t.text2).w(156.0).max_lines(1))
        .child(control.grow(1.0))
}

fn check_field_row(
    label: &'static str,
    key: &'static str,
    on: bool,
    t: &tokens::Tokens,
    handler: fn(&mut State, &mut rune::Tx),
) -> El {
    row()
        .key(key)
        .w_full()
        .h(29.0)
        .mb(4.0)
        .items_center()
        .gap(8.0)
        .child(text(label).font(tokens::UI_12).color(t.text2).w(156.0).max_lines(1))
        .child(
            row()
                .grow(1.0)
                .justify_center()
                .focusable(true)
                .role("checkbox")
                .label(label)
                .on_press(handler)
                .child(checkbox(on, 13.0, t)),
        )
}

fn select_control(key: &'static str, value: &'static str, t: &tokens::Tokens) -> El {
    row()
        .key(key)
        .h(29.0)
        .w_full()
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .px(8.0)
        .items_center()
        .justify_between()
        .hover_fill(t.bg4)
        .focusable(true)
        .role("button")
        .label(value)
        .child(text(value).font(tokens::UI_13).color(t.text1))
        .child(icons::icon(icons::CHEVRON, 10.0, t.text2))
}

fn guard_section(s: &State, t: &tokens::Tokens) -> El {
    let mut options = row().w_full().mt(8.0).gap(14.0).items_center();
    for (index, label) in ["A类", "B类", "C类", "自定义"].iter().enumerate() {
        let on = s.blacklist[index];
        options = options.child(
            row()
                .key(format!("blacklist-{index}"))
                .h(18.0)
                .gap(6.0)
                .items_center()
                .focusable(true)
                .role("checkbox")
                .label(*label)
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.blacklist[index] = !s.blacklist[index];
                })
                .child(text(*label).font(tokens::UI_12).color(t.text1))
                .child(checkbox(on, 14.0, t)),
        );
    }
    col()
        .key("guard")
        .w_full()
        .mt(10.0)
        .pt(10.0)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .child(text("SSH 命令黑名单").font(tokens::UI_13_MED).color(t.text1))
        .child(options)
}

fn checkbox(on: bool, size: f32, t: &tokens::Tokens) -> El {
    if on {
        let fill = if size >= 14.0 {
            t.accent
        } else if t.dark {
            Color::srgb(0x99C8FF)
        } else {
            Color::srgb(0x0075FF)
        };
        let ink = if t.dark { Color::srgb(0x3B3B3B) } else { Color::WHITE };
        el()
            .size(size, size)
            .radius(2.5)
            .fill(fill)
            .center()
            .child(icons::check_mark(size, ink))
    } else {
        let bg = if t.dark { Color::srgb(0x3B3B3B) } else { Color::WHITE };
        let line = if t.dark { Color::srgb(0x858585) } else { Color::srgb(0x767676) };
        el()
            .size(size, size)
            .radius(2.5)
            .fill(bg)
            .border(1.0, line)
    }
}

fn number_input<'a>(edit: &'a TextEdit, key: &'static str, t: &tokens::Tokens) -> El {
    // 参考里 .dsl-panel input { font: inherit } 覆盖了 .dsl-input 的 12px：数字框实际 13px。
    text_input(edit, tokens::UI_13)
        .key(key)
        .h(29.0)
        .w_full()
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .px(8.0)
        .pt(5.0)
        .color(t.text1)
        .placeholder_font(tokens::UI_13)
}

// ────────────────────────── 新建会话 / 设备抽屉 ──────────────────────────

fn new_session_card(s: &State, t: &tokens::Tokens) -> El {
    col()
        .key("new-session-card")
        .w(285.0)
        .h(162.0)
        .ml(8.0)
        .mb(8.0)
        .pt(1.0)
        .radius(12.0)
        .fill(t.bg1)
        .border(0.5, t.accent)
        .clip_corners([12.0, 12.0, 12.0, 12.0])
        .child(
            row()
                .key("new-session-head")
                .w_full()
                .h(45.0)
                .fill(t.bg2)
                .border_sides([0.0, 0.0, 0.5, 0.0], Color::srgba(0xFFFFFF05))
                .pl(10.0)
                .pr(10.0)
                .gap(8.0)
                .items_center()
                .child(icons::dot(6.0, t.accent))
                .child(text("新建会话").font(tokens::UI_12_MED).color(t.text1)),
        )
        .child(
            col()
                .key("new-session-body")
                .w_full()
                .grow(1.0)
                .px(11.0)
                .pt(7.0)
                .pb(10.0)
                .gap(6.0)
                .child(
                    row()
                        .w_full()
                        .h(60.0)
                        .gap(6.0)
                        .child(new_type_card(0, icons::TERMINAL, "COM 口连接", t, true))
                        .child(new_type_card(1, icons::TERMINAL, "SSH 远程登录", t, false)),
                )
                .child(
                    row()
                        .key("new-session-cancel")
                        .w_full()
                        .h(30.0)
                        .mt(2.0)
                        .radius(8.0)
                        .border(0.5, t.border4)
                        .fill(t.bg1)
                        .center()
                        .hover_fill(t.bg2)
                        .focusable(true)
                        .role("button")
                        .label("取消")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.new_session_open = false)
                        .child(text("取消").font(tokens::UI_13).color(t.text1)),
                ),
        )
}

fn new_type_card(
    kind: u8,
    icon: &'static str,
    label: &'static str,
    t: &tokens::Tokens,
    terminal_icon: bool,
) -> El {
    let _ = kind;
    col()
        .key(format!("new-type-{kind}"))
        .grow(1.0)
        .h(60.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border2)
        .pl(10.0)
        .pt(10.0)
        .gap(4.0)
        .hover_fill(t.bg3)
        .focusable(false)
        .disabled(true)
        .role("button")
        .label(format!("{label}（原型未实现）"))
        .help("原型未实现：需要写 Host")
        .child(if terminal_icon { icons::icon(icon, 18.0, t.accent) } else { icons::serial_log(18.0, t.accent) })
        .child(text(label).font(tokens::UI_12_MED).color(t.text1))
}

fn device_drawer(_s: &State, t: &tokens::Tokens) -> El {
    let shadow = Shadow {
        x: 0.0,
        y: 8.0,
        blur: 24.0,
        spread: 0.0,
        color: Color::srgba(0x00000059),
        inset: false,
    };
    let inset = Shadow {
        x: 0.0,
        y: 0.0,
        blur: 0.0,
        spread: 0.5,
        color: t.border2,
        inset: true,
    };
    col()
        .key("device-drawer")
        .absolute(6.0, 452.0)
        .w(289.0)
        .h(320.0)
        .radius(16.0)
        .fill(t.bg2)
        .border(0.5, t.border3)
        .box_shadow(shadow)
        .box_shadow(inset)
        .padding(5.0)
        .child(
            col()
                .w_full()
                .grow(1.0)
                .pt(2.0)
                .pb(4.0)
                .gap(8.0)
                .child(device_row("COM20", "COM20", t))
                .child(device_row("COM19", "COM19", t)),
        )
}

fn device_row(title: &'static str, endpoint: &'static str, t: &tokens::Tokens) -> El {
    row()
        .key(format!("device-{title}"))
        .w_full()
        .h(44.0)
        .pl(10.0)
        .pr(10.0)
        .gap(8.0)
        .items_center()
        .child(el().size(6.0, 6.0))
        .child(
            col()
                .grow(1.0)
                .gap(1.0)
                .child(
                    text(title)
                        .font(tokens::UI_14)
                        .color(t.text1)
                        .truncate(),
                )
                .child(
                    text(endpoint)
                        .font(tokens::UI_12_LH20)
                        .color(t.text1)
                        .truncate(),
                ),
        )
        .child(device_action("连接", title, t))
        .child(device_action("删除", title, t))
}

fn device_action(label: &'static str, title: &'static str, t: &tokens::Tokens) -> El {
    row()
        .h(24.0)
        .px(7.0)
        .radius(8.0)
        .center()
        .focusable(false)
        .disabled(true)
        .role("button")
        .label(format!("{label}（原型未实现）"))
        .help("原型未实现")
        .child(text(label).font(tokens::UI_11).color(t.text1))
}

static PROCESS_START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// R3 性能复测用的可选真窗口帧日志（仅设置 `SKYLIGHT_R3_FRAME_LOG` 时打开/注册回调；
/// 未设置时应用路径不打开文件、不注册 frame hook，避免影响正常原型运行）。
struct R3FrameLog {
    out: std::io::BufWriter<std::fs::File>,
}

impl R3FrameLog {
    fn line(&mut self, text: &str) {
        use std::io::Write;
        let _ = self.out.write_all(text.as_bytes());
        let _ = self.out.write_all(b"\n");
        let _ = self.out.flush();
    }
}

fn r3_epoch_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

fn r3_ms_since(at: std::time::Instant, start: std::time::Instant) -> f64 {
    at.checked_duration_since(start)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(-1.0)
}

fn r3_opt_ms(value: Option<std::time::Instant>, start: std::time::Instant) -> String {
    value
        .map(|at| format!("{:.3}", r3_ms_since(at, start)))
        .unwrap_or_default()
}

fn r3_opt_f64(value: Option<f64>) -> String {
    value.map(|v| format!("{v:.3}")).unwrap_or_default()
}

fn r3_row(fields: &[String]) -> String {
    fields.join(",")
}

fn open_r3_frame_log(path: &str) -> Option<std::rc::Rc<std::cell::RefCell<R3FrameLog>>> {
    match std::fs::File::create(path) {
        Ok(file) => {
            let mut log = R3FrameLog {
                out: std::io::BufWriter::new(file),
            };
            log.line("kind,seq,epoch_ms,elapsed_ms,outcome,started_ms,at_ms,update_ms,encode_ms,present_returned_ms,target_ms,presented_ms,refresh_hz,exec,pacing,drawable");
            Some(std::rc::Rc::new(std::cell::RefCell::new(log)))
        }
        Err(error) => {
            eprintln!("R3_FRAME_LOG_OPEN_FAILED path={path} error={error}");
            None
        }
    }
}

fn main() {
    let _ = PROCESS_START.set(std::time::Instant::now());
    let start = PROCESS_START
        .get()
        .copied()
        .unwrap_or_else(std::time::Instant::now);
    let r3_log_path = std::env::var("SKYLIGHT_R3_FRAME_LOG")
        .ok()
        .filter(|path| !path.trim().is_empty());
    let r3_log = r3_log_path.as_deref().and_then(open_r3_frame_log);
    let r3_log_ready = r3_log.clone();
    let r3_log_encoded = r3_log.clone();
    let r3_log_presented = r3_log;
    let app = rune::App::new(AppSpec::<State> {
        scenes: SCENES,
        min_size: Some((1024.0, 640.0)),
        setup: Some(setup_host),
        // 参考 CSS 的字体栈是 Inter/HarmonyOS/PingFang/YaHei 与 Cascadia/JetBrains/Consolas；
        // 本机实际只有 Microsoft YaHei 与 Consolas（02 号文档 §7 风险 14），Chromium 也回退到它们。
        // Rune 用内置 Inter 兜底会让拉丁字形宽度偏离参考，这里直接列实际命中的系统字体。
        families: (
            "Microsoft YaHei,Microsoft YaHei UI,Segoe UI,sans-serif",
            "Consolas,Cascadia Mono,JetBrains Mono,Courier New,monospace",
        ),
        poll: Some(poll),
        ..AppSpec::new("Skylight Prototype", (1280.0, 820.0), State::default, view)
    });
    let mut app = app.titlebar(rune::Titlebar::new(40.0)).on_ready(move |_| {
        if let Some(start) = PROCESS_START.get() {
            eprintln!("FIRST_SCREEN_MS={}", start.elapsed().as_millis());
            if let Some(log) = &r3_log_ready {
                let mut fields = vec![
                    "ready".to_string(),
                    String::new(),
                    r3_epoch_ms().to_string(),
                    format!("{:.3}", start.elapsed().as_secs_f64() * 1000.0),
                ];
                fields.resize(16, String::new());
                log.borrow_mut().line(&r3_row(&fields));
            }
        }
    });
    if let Some(log) = r3_log_encoded {
        app = app.on_frame_encoded(move |f| {
            let seq = f.seq();
            let outcome = match f.outcome() {
                rune::FrameOutcome::Drawn => "Drawn",
                rune::FrameOutcome::Unchanged => "Unchanged",
                rune::FrameOutcome::Skipped => "Skipped",
                _ => "Other",
            };
            let fields = vec![
                "enc".to_string(),
                seq.to_string(),
                r3_epoch_ms().to_string(),
                format!("{:.3}", r3_ms_since(f.at(), start)),
                outcome.to_string(),
                r3_opt_ms(f.started(), start),
                r3_opt_ms(Some(f.at()), start),
                r3_opt_f64(f.update_ms()),
                r3_opt_f64(f.encode_ms()),
                r3_opt_ms(f.present_returned(), start),
                r3_opt_ms(f.presents_at(), start),
                String::new(),
                r3_opt_f64(f.refresh_hz()),
                f.exec_path().as_str().to_string(),
                f.pacing_code().as_str().to_string(),
                f.drawable_seq().map(|v| v.to_string()).unwrap_or_default(),
            ];
            log.borrow_mut().line(&r3_row(&fields));
        });
    }
    if let Some(log) = r3_log_presented {
        app = app.on_frame_presented(move |p| {
            let presented = p.presented_at().map(|at| r3_ms_since(at, start));
            let presented_text = presented.map(|v| format!("{v:.3}")).unwrap_or_default();
            let mut fields = vec![
                "pres".to_string(),
                p.seq().to_string(),
                r3_epoch_ms().to_string(),
                presented_text.clone(),
                if presented.is_some() { "presented" } else { "none" }.to_string(),
            ];
            fields.resize(11, String::new());
            fields.push(presented_text); // presented_ms (column 12)
            fields.resize(16, String::new());
            log.borrow_mut().line(&r3_row(&fields));
        });
    }
    app.font_smoothing(rune::FontSmoothing::ClearType).run();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归：环形缓冲溢出丢最旧行后，存活行的 seq（虚拟行 key）不得变。
    #[test]
    fn overflow_keeps_stable_line_keys() {
        let mut s = State::default();
        s.lines.clear();
        s.next_seq = 0;
        for _ in 0..(MAX_LINES + 5) {
            s.append_line();
        }
        assert_eq!(s.lines.len(), MAX_LINES);
        assert_eq!(s.lines[0].seq, 5);
        assert_eq!(s.lines[MAX_LINES - 1].seq, (MAX_LINES + 4) as u64);
        let survivor = s.lines[10].seq;
        let survivor_text = s.lines[10].text.clone();
        s.append_line();
        assert_eq!(s.lines[9].seq, survivor);
        assert_eq!(s.lines[9].text, survivor_text);
        assert_eq!(s.lines[MAX_LINES - 1].seq, (MAX_LINES + 5) as u64);
    }

    fn host_state() -> State {
        let mut s = State::default();
        s.host_mode = true;
        s.selected = false;
        s.tab_open = false;
        s.lines.clear();
        s.next_seq = 1;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = false;
        s.host_subscription = None;
        s.host_connection = 0;
        s.host_status = host_source::LogStatus::default();
        s.host_dropped_lines = 0;
        s.host_stale_discarded = 0;
        s
    }

    fn host_si(id: &str, session_type: &str) -> host_source::SessionInfo {
        host_source::SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: format!("COM-{id}"),
            baud: 115200,
            project: "demo".to_string(),
            session_type: session_type.to_string(),
            state: "open".to_string(),
            presence: "online".to_string(),
        }
    }

    fn status_with(state: host_source::LogStreamState) -> host_source::LogStatus {
        let mut status = host_source::LogStatus::default();
        status.state = state;
        status
    }

    fn subscribe(s: &mut State, id: &str, generation: u64) {
        apply_host_event(
            s,
            host_source::HostEvent::Subscription {
                session_id: Some(id.to_string()),
                generation,
            },
        );
    }

    fn log_state(
        s: &mut State,
        id: &str,
        generation: u64,
        connection: u64,
        status: host_source::LogStatus,
    ) {
        apply_host_event(
            s,
            host_source::HostEvent::LogState {
                session_id: id.to_string(),
                generation,
                connection,
                status,
            },
        );
    }

    fn log_reset(
        s: &mut State,
        id: &str,
        generation: u64,
        connection: u64,
        lines: Vec<(u64, String)>,
    ) {
        apply_host_event(
            s,
            host_source::HostEvent::LogReset {
                session_id: id.to_string(),
                generation,
                connection,
                lines,
            },
        );
    }

    fn log_append(
        s: &mut State,
        id: &str,
        generation: u64,
        connection: u64,
        lines: Vec<(u64, String)>,
    ) {
        apply_host_event(
            s,
            host_source::HostEvent::LogAppend {
                session_id: id.to_string(),
                generation,
                connection,
                lines,
            },
        );
    }

    #[test]
    fn host_events_bind_source_and_generation() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("S", "ssh"),
                host_si("A", "serial"),
                host_si("B", "serial"),
            ]),
        );
        assert!(!s.selected, "未订阅时不选任何会话");
        subscribe(&mut s, "A", 1);
        assert_eq!(s.host_selected.as_deref(), Some("A"));
        assert!(s.selected && s.tab_open);
        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        log_reset(
            &mut s,
            "A",
            1,
            1,
            vec![(1, "a1".into()), (2, "a2".into())],
        );
        assert_eq!(s.lines.len(), 2);

        log_reset(&mut s, "A", 0, 1, vec![(9, "old-gen".into())]);
        log_append(&mut s, "B", 1, 1, vec![(3, "wrong-source".into())]);
        log_append(&mut s, "A", 1, 0, vec![(3, "conn-zero".into())]);
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.host_stale_discarded, 3);

        let mut down = status_with(host_source::LogStreamState::Reconnecting);
        down.reason = "读取失败: timed out".into();
        down.reconnects = 1;
        log_state(&mut s, "A", 1, 2, down);
        assert_eq!(s.host_status.state, host_source::LogStreamState::Reconnecting);
        assert_eq!(s.host_status.reconnects, 1);
        assert_eq!(s.lines.len(), 2);
        log_append(&mut s, "A", 1, 1, vec![(3, "stale-conn".into())]);
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.host_stale_discarded, 4);

        let mut up = status_with(host_source::LogStreamState::Streaming);
        up.reconnects = 1;
        up.snapshot_rebaseline = true;
        up.snapshot_truncated_lines = 4;
        log_state(&mut s, "A", 1, 2, up);
        log_reset(&mut s, "A", 1, 2, vec![(10, "a10".into())]);
        log_append(&mut s, "A", 1, 2, vec![(11, "a11".into())]);
        assert_eq!(
            s.lines.iter().map(|line| line.seq).collect::<Vec<_>>(),
            vec![10, 11]
        );
        assert!(s.host_status.snapshot_rebaseline);
        assert_eq!(s.host_status.snapshot_truncated_lines, 4);
    }

    #[test]
    fn unsubscribed_sessions_cannot_be_selected_and_close_rebuild_clears_log() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("A", "serial"),
                host_si("B", "serial"),
                host_si("S", "ssh"),
            ]),
        );
        subscribe(&mut s, "A", 1);
        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        log_append(&mut s, "A", 1, 1, vec![(1, "a1".into())]);

        assert!(!select_host_session(&mut s, "B"), "B 不是订阅源，禁止选择");
        assert!(!select_host_session(&mut s, "S"), "SSH 不是订阅源，禁止选择");
        assert_eq!(s.host_selected.as_deref(), Some("A"));
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.lines[0].text, "a1");
        assert!(select_host_session(&mut s, "A"));

        apply_host_event(
            &mut s,
            host_source::HostEvent::Subscription {
                session_id: None,
                generation: 2,
            },
        );
        assert!(s.host_subscription.is_none());
        assert!(s.host_selected.is_none());
        assert!(!s.selected && !s.tab_open);
        assert!(s.lines.is_empty());

        log_append(&mut s, "A", 1, 1, vec![(2, "stale".into())]);
        assert!(s.lines.is_empty());

        subscribe(&mut s, "A", 3);
        log_state(&mut s, "A", 3, 1, status_with(host_source::LogStreamState::Streaming));
        log_append(&mut s, "A", 3, 1, vec![(9, "a9".into())]);
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.lines[0].seq, 9);
        assert_eq!(s.host_selected.as_deref(), Some("A"));
    }

    #[test]
    fn log_reset_trims_to_max_lines_and_counts_client_drops() {
        let mut s = host_state();
        subscribe(&mut s, "A", 1);
        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        let lines: Vec<(u64, String)> = (0..(MAX_LINES as u64 + 5))
            .map(|index| (index, format!("L{index}")))
            .collect();
        log_reset(&mut s, "A", 1, 1, lines);
        assert_eq!(s.lines.len(), MAX_LINES);
        assert_eq!(s.lines[0].seq, 5);
        assert_eq!(s.lines[MAX_LINES - 1].seq, MAX_LINES as u64 + 4);
        assert_eq!(s.next_seq, MAX_LINES as u64 + 5);
        assert_eq!(s.host_dropped_lines, 5);

        log_append(
            &mut s,
            "A",
            1,
            1,
            vec![
                (MAX_LINES as u64 + 5, "n1".into()),
                (MAX_LINES as u64 + 6, "n2".into()),
                (MAX_LINES as u64 + 7, "n3".into()),
            ],
        );
        assert_eq!(s.lines.len(), MAX_LINES);
        assert_eq!(s.lines[0].seq, 8);
        assert_eq!(s.host_dropped_lines, 8);
    }

    #[test]
    fn snapshot_does_not_interrupt_scrolled_view() {
        let mut s = host_state();
        subscribe(&mut s, "A", 1);
        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.first_visible = 7;
        s.last_visible = 20;
        s.thumb_top = 123.0;
        log_reset(
            &mut s,
            "A",
            1,
            1,
            vec![(1, "x1".into()), (2, "x2".into()), (3, "x3".into())],
        );
        assert_eq!(s.first_visible, 7, "滚离状态保持");
        assert_eq!(s.last_visible, 20);
        assert_eq!(s.thumb_top, 123.0);
        assert!(!s.pin_bottom && !s.auto_scroll && !s.pending_bottom);

        s.auto_scroll = true;
        s.pin_bottom = true;
        log_reset(&mut s, "A", 1, 1, vec![(4, "x4".into())]);
        assert!(s.pin_bottom);
        assert!(s.pending_bottom);
        assert_eq!(s.last_visible, 1);
    }

    #[test]
    fn poll_batch_limits_host_events() {
        let (tx, rx) =
            std::sync::mpsc::sync_channel::<host_source::HostEvent>(MAX_HOST_EVENTS_PER_POLL * 2);
        for index in 0..(MAX_HOST_EVENTS_PER_POLL + 5) {
            tx.try_send(host_source::HostEvent::Error(format!("e{index}")))
                .unwrap();
        }
        let (first, more) = take_host_events(Some(&rx), MAX_HOST_EVENTS_PER_POLL);
        assert_eq!(first.len(), MAX_HOST_EVENTS_PER_POLL);
        assert!(more, "达到批量上限时标记还有剩余事件");
        let (second, more_after) = take_host_events(Some(&rx), MAX_HOST_EVENTS_PER_POLL);
        assert_eq!(second.len(), 5);
        assert!(!more_after);
    }

    // ────────── S3：本地交互模型测试 ──────────

    #[test]
    fn search_matches_case_insensitive_ranges() {
        let ranges = match_ranges("B00000001 xxxx", "  B0000  ");
        assert_eq!(ranges, vec![0..5]);
        let ranges = match_ranges("abc ABC", "abc");
        assert_eq!(ranges, vec![0..3, 4..7]);
        assert!(match_ranges("abc", "   ").is_empty());
    }

    #[test]
    fn hex_view_formats_utf8_bytes_like_reference() {
        assert_eq!(format_hex_bytes("ok"), "6f 6b");
        assert_eq!(format_hex_bytes("A"), "41");
        assert_eq!(format_hex_bytes("中"), "e4 b8 ad");
    }

    #[test]
    fn pause_freezes_visible_rows_and_resume_releases_pending() {
        let mut s = State::default();
        s.lines = fixture_lines();
        s.next_seq = TOTAL_LINES as u64;
        s.paused = true;
        s.pending_count = 0;
        let before = s.visible_count();
        s.append_line();
        s.append_line();
        assert_eq!(s.lines.len(), TOTAL_LINES + 2);
        assert_eq!(s.visible_count(), before, "暂停期间可见行冻结");
        assert_eq!(s.pending_count, 2);
        assert_eq!(s.total_rows(), before);
        s.paused = false;
        s.pending_count = 0;
        assert_eq!(s.visible_count(), TOTAL_LINES + 2);
    }

    #[test]
    fn clear_resets_view_but_keeps_sequence_monotonic() {
        let mut s = State::default();
        s.lines = fixture_lines();
        s.next_seq = TOTAL_LINES as u64;
        let next = s.next_seq;
        s.lines.clear();
        s.pending_count = 0;
        assert_eq!(s.visible_count(), 0);
        assert_eq!(s.total_rows(), 0);
        s.append_line();
        assert_eq!(s.lines[0].seq, next, "清空后新行仍用单调 seq（稳定 key）");
    }

    #[test]
    fn at_bottom_transitions_suspend_and_restore_follow() {
        let mut s = State::default();
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.at_bottom = Some(true);
        // 模拟回调逻辑：滚离底部
        let at = false;
        let prev = s.at_bottom;
        s.at_bottom = Some(at);
        if prev.is_some() && prev != Some(at) && !at && s.auto_scroll {
            s.auto_scroll = false;
            s.pin_bottom = false;
            s.follow_suspended = true;
        }
        assert!(!s.auto_scroll && !s.pin_bottom && s.follow_suspended);
        // 回到底部
        let at = true;
        let prev = s.at_bottom;
        s.at_bottom = Some(at);
        if prev.is_some() && prev != Some(at) && at && s.follow_suspended {
            s.follow_suspended = false;
            s.auto_scroll = true;
            s.pin_bottom = true;
        }
        assert!(s.auto_scroll && s.pin_bottom && !s.follow_suspended);
    }

    #[test]
    fn copy_payload_joins_lines_without_ui_chrome() {
        let mut s = State::default();
        s.lines = vec![
            LogLine { seq: 1, text: "line one".into() },
            LogLine { seq: 2, text: "line two".into() },
        ];
        s.flashing = false;
        assert_eq!(s.copy_payload(), "line one\nline two");
        s.paused = true;
        s.pending_count = 1;
        assert_eq!(s.copy_payload(), "line one", "暂停时复制仍只含冻结可见行");
    }

    #[test]
    fn terminal_replay_recording_loads_and_draws_one_line() {
        let s = State::default();
        assert!(!s.terminal_lines.is_empty(), "固定 TerminalScreen 录制应加载");
        let line = terminal_replay::display_line(&s.terminal_lines);
        assert_eq!(line, "skylight-terminal-replay");
        assert_eq!(s.terminal_cols, 80);
        assert!(s.terminal_rows >= 2);
        assert!(!s.terminal_alt_screen);
    }
}
