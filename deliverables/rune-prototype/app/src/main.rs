//! 明窗（Skylight 0.4.0）× Rune 一比一复刻原型 —— 第一批：主窗空闲态 + 活跃日志态。
//!
//! 参考图：`screenshots/S01-main-dark-empty-0.4.0.png`、`S04-log-active-dark-0.4.0.png`、
//! `S05-log-scrolled-dark-0.4.0.png`（安装版 0.4.0 实拍，1280×820、DPR1、深色）。
//! 所有可见元素都是 Rune 原生控件/矢量图标拼出来的，没有整图贴图。
//!
//! 运行：
//!   rune-skylight-prototype.exe --scene idle|log-active|log-scrolled
//!   rune-skylight-prototype.exe            # 默认 log-active + 持续追加（交互）
//! 截图：
//!   rune-skylight-prototype.exe --snap out.png --scene log-active --size 1280x820 --scale 1

mod host_source;
mod icons;
mod tokens;

use std::ops::Range;
use std::sync::mpsc::Receiver;

use rune::tok::type_;
use rune::{
    AppSpec, Color, Cx, El, GrowthSpec, ScrollSpec, TextEdit, Waker, col, el, row, text, text_input,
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
}

#[derive(Clone)]
struct LogLine {
    /// 玩家模型里的稳定行号：溢出丢最旧行后，存活行的 seq 不变（虚拟行 key 用它）。
    seq: u64,
    text: String,
}

struct State {
    scene: Scene,
    sidebar_open: bool,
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
    // 第三批：主题与代表性界面。
    dark: bool,
    settings_open: bool,
    new_session_open: bool,
    drawer_open: bool,
    flashing: bool,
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
    // 第四批：Host 只读接入。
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
        Self {
            scene: Scene::LogActive,
            sidebar_open: true,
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
            dark: true,
            settings_open: false,
            new_session_open: false,
            drawer_open: false,
            flashing: false,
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
    fn append_line(&mut self) {
        let seq = self.next_seq;
        self.next_seq += 1;
        self.lines.push(fixture_line_entry(seq));
        if self.lines.len() > MAX_LINES {
            self.lines.remove(0);
        }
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
    }

    fn total_rows(&self) -> usize {
        self.lines.len() + if self.flashing { 3 } else { 0 }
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
        // 对齐 O1b：浅色设置的空背景基准（不建会话）。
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
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = true;
        s.first_visible = 982;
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
            for (seq, text) in lines {
                s.next_seq = s.next_seq.max(seq.saturating_add(1));
                s.lines.push(LogLine { seq, text });
            }
            if s.lines.len() > MAX_LINES {
                let excess = s.lines.len() - MAX_LINES;
                s.lines.drain(0..excess);
                s.host_dropped_lines += excess as u64;
            }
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
                // 对齐仓库 perf 口径：900 行/s、每 33ms 一批（约 30 行）。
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
        .pl(10.0)
        .pr(10.0)
        .child(
            el().key("sidebar-toggle")
                .size(28.0, 28.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(if s.sidebar_open {
                    "收起侧栏"
                } else {
                    "展开侧栏"
                })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.sidebar_open = !s.sidebar_open)
                .child(icons::icon(icons::TOGGLE, 17.0, t.text2)),
        )
        .child(
            row()
                .key("settings")
                .h(26.0)
                .px(8.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("设置")
                .child(text("设置").font(type_::BODY).color(t.text2)),
        )
        .child(el().key("titlebar-drag").h_full().grow(1.0).window_drag())
        // 参考图右侧 138px 是 Windows titleBarOverlay 的系统三键预留区。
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
        .clip_x()
        .child(brand_row(s, t))
        .child(new_session_button(s, t));
    if s.new_session_open {
        sb = sb.child(new_session_card(s, t));
    }
    sb.child(section_header(t))
        .child(tree(s, t))
        .child(el().grow(1.0))
        .child(sidebar_bottom(s, t))
}

fn brand_row(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("brand")
        .w_full()
        .h(51.0)
        .items_center()
        .pl(14.0)
        .gap(8.0)
        .child(icons::icon_stroke(icons::BRAND, 24.0, t.text1, 1.5))
        .child(text("DSH").font(tokens::UI_18).color(t.text1))
        .child(
            row()
                .key("brand-pane")
                .h(20.0)
                .px(6.0)
                .radius(6.0)
                .fill(t.text1)
                .center()
                .child(text("PANE").font(tokens::BRAND_BADGE).color(t.bg0)),
        )
        .child(host_status_pill(s, t))
}

fn host_status_pill(s: &State, t: &tokens::Tokens) -> El {
    let (label, ink, fill) = if !s.host_mode {
        ("已连接".to_string(), t.success_ink, t.success_soft)
    } else if let Some(_error) = &s.host_error {
        ("HOST 错误".to_string(), t.danger, t.danger_soft)
    } else if !s.host_running {
        ("HOST 连接中".to_string(), t.warn, t.warn_soft)
    } else if s.host_status.state == host_source::LogStreamState::Reconnecting {
        ("HOST 重连中".to_string(), t.warn, t.warn_soft)
    } else {
        ("HOST 只读".to_string(), t.success_ink, t.success_soft)
    };
    row()
        .key("host-status")
        .h(18.0)
        .px(8.0)
        .radius(9.0)
        .fill(fill)
        .center()
        .help(if s.host_mode {
            "数据源：Host（只读；discovery/rpc/events）"
        } else {
            "数据源：夹具（BENCH-SIMULATED）"
        })
        .child(text(label).font(tokens::UI_11).color(ink))
}

fn new_session_button(s: &State, t: &tokens::Tokens) -> El {
    let readonly = s.host_mode;
    let mut button = row()
        .key("new-session")
        .w(286.0)
        .h(38.0)
        .mx(8.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border2)
        .center()
        .gap(6.0)
        .hover_fill(t.bg3)
        .focusable(!readonly)
        .role("button")
        .label(if readonly { "新会话（只读）" } else { "新会话" })
        .child(icons::icon(icons::PLUS_CIRCLE, 16.0, if readonly { t.text3 } else { t.text1 }))
        .child(
            text(if readonly { "新会话（只读）" } else { "新会话" })
                .font(tokens::UI_14)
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

fn section_header(t: &tokens::Tokens) -> El {
    row()
        .key("workspace-header")
        .w_full()
        .h(30.0)
        .mt(8.0)
        .pl(16.0)
        .pr(8.0)
        .items_center()
        .justify_between()
        .child(text("工作区").font(tokens::UI_13_MED).color(t.text1))
        .child(
            row()
                .gap(2.0)
                .items_center()
                .child(header_icon("tree-search", icons::SEARCH, t, "搜索会话"))
                .child(header_icon("tree-history", icons::HISTORY, t, "历史会话"))
                .child(header_icon(
                    "tree-new",
                    icons::FOLDER_PLUS,
                    t,
                    "新建项目会话",
                )),
        )
}

fn header_icon(
    key: &'static str,
    path: &'static str,
    t: &tokens::Tokens,
    label: &'static str,
) -> El {
    el().key(key)
        .size(28.0, 28.0)
        .radius(6.0)
        .center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(label)
        .child(icons::icon(path, 15.0, t.text2))
}

fn tree(s: &State, t: &tokens::Tokens) -> El {
    if s.host_mode {
        return host_tree(s, t);
    }
    if !s.selected && !s.tab_open {
        return col().key("tree").w_full().mt(8.0);
    }
    col()
        .key("tree")
        .w_full()
        .mt(8.0)
        .gap(2.0)
        .child(project_row(t))
        .child(session_row(s, t))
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
            .w(286.0)
            .h(32.0)
            .mx(8.0)
            .pl(16.0)
            .pr(8.0)
            .radius(8.0)
            .items_center()
            .gap(8.0)
            .child(icons::icon(icons::FOLDER, 16.0, t.accent))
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
        .h(34.0)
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
                        .max_lines(1),
                )
                .child(
                    text(format!("{} · {}", session.endpoint(), tag))
                        .font(tokens::MONO_12)
                        .color(if subscribed { t.text2 } else { t.text3 })
                        .max_lines(1),
                ),
        );
    if subscribed { row } else { row.opacity(0.6) }
}

fn project_row(t: &tokens::Tokens) -> El {
    row()
        .key("project-row")
        .w(286.0)
        .h(32.0)
        .mx(8.0)
        .pl(16.0)
        .pr(8.0)
        .radius(8.0)
        .items_center()
        .gap(8.0)
        .hover_fill(t.hover)
        .focusable(true)
        .role("treeitem")
        .label("baseline-main")
        .child(icons::icon(icons::FOLDER, 16.0, t.accent))
        .child(
            text("baseline-main")
                .font(tokens::UI_14)
                .color(t.text1)
                .max_lines(1),
        )
}

fn session_row(s: &State, t: &tokens::Tokens) -> El {
    let selected = s.selected;
    col()
        .key("session-row")
        .w(280.0)
        .h(34.0)
        .mx(10.0)
        .pl(26.0)
        .pr(10.0)
        .py(1.0)
        .radius(12.0)
        .fill(if selected {
            t.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(t.hover)
        .justify_center()
        .focusable(true)
        .role("treeitem")
        .label("log viewport simulated serial")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.selected = true;
            s.tab_open = true;
        })
        .child(
            row()
                .h(18.0)
                .items_center()
                .gap(10.0)
                .child(
                    row()
                        .key("human-badge")
                        .h(18.0)
                        .px(5.0)
                        .radius(4.0)
                        .fill(t.human_soft)
                        .center()
                        .child(text("human").font(tokens::UI_11).color(t.human)),
                )
                .child(icons::dot(6.0, if s.flashing { t.accent } else { t.success }))
                .child(
                    text("log viewport simulated serial")
                        .font(tokens::UI_14)
                        .color(t.text1)
                        .max_w(170.0)
                        .max_lines(1),
                ),
        )
        .child(
            text("BENCH-SIMULATED · 921600")
                .font(tokens::MONO_12)
                .color(t.text2)
                .max_lines(1),
        )
}

fn sidebar_bottom(_s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("sidebar-bottom")
        .w(281.0)
        .h(36.0)
        .mx(8.0)
        .mb(8.0)
        .items_center()
        .gap(7.0)
        .child(
            row()
                .key("device-manage")
                .grow(1.0)
                .h(32.0)
                .radius(10.0)
                .fill(t.bg2)
                .pl(12.0)
                .gap(8.0)
                .items_center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label("设备管理")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.drawer_open = !s.drawer_open)
                .child(icons::icon(icons::CHIP, 14.0, t.text2))
                .child(text("设备管理").font(tokens::UI_14).color(t.text1)),
        )
        .child(
            el().key("layout-toggle")
                .size(28.0, 28.0)
                .radius(14.0)
                .fill(t.bg2)
                .center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label("切换布局")
                .child(icons::icon(icons::LAYOUT, 14.0, t.text2)),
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
                .max_lines(1),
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
        page.child(empty_state(t))
    }
}

fn flash_banner(t: &tokens::Tokens) -> El {
    row()
        .key("flash-banner")
        .w_full()
        .h(30.0)
        .mt(1.0)
        .fill(t.warn.alpha(0.12))
        .border_sides([0.0, 0.0, 0.5, 0.0], t.warn.alpha(0.35))
        .pl(14.0)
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
                t.warn,
            )
        } else if !s.host_running {
            ("正在连接 Host…".to_string(), t.warn)
        } else {
            ("未订阅会话（固定订阅首个串口会话）".to_string(), t.text2)
        }
    } else {
        ("未发现设备".to_string(), t.text1)
    };
    col()
        .key("device-card")
        .w_full()
        .h(93.0)
        .mx(1.0)
        .mt(1.0)
        .radius(12.0)
        .fill(t.card)
        .pt(8.0)
        .px(16.0)
        .pb(8.0)
        .child(text("设备状态").font(tokens::UI_13_MED).color(t.text1))
        .child(
            text(subtitle)
                .font(tokens::UI_13)
                .color(subtitle_color)
                .max_lines(1),
        )
        .child(el().grow(1.0))
        .child(
            row()
                .key("device-retry")
                .h(28.0)
                .w_full()
                .radius(8.0)
                .fill(t.bg1)
                .border(0.5, t.border2)
                .center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label(if s.host_mode { "只读" } else { "重试" })
                .disabled(s.host_mode)
                .child(
                    text(if s.host_mode { "只读" } else { "重试" })
                        .font(tokens::UI_13_MED)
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
        .center()
        .child(icons::icon_stroke(icons::TERMINAL, 40.0, t.text3, 1.6))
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
        .px(8.0)
        .pt(8.0)
        .pb(3.0)
        .items_center()
        .gap(6.0)
        .child(
            row()
                .key("tab-active")
                .h(30.0)
                .pl(10.0)
                .pr(6.0)
                .radius(8.0)
                .fill(t.bg3)
                .border_sides([0.0, 0.0, 2.0, 0.0], t.accent)
                .items_center()
                .gap(6.0)
                .child(icons::dot(6.0, tab_dot))
                .child(
                    text(tab_label)
                        .font(tokens::UI_12_STRONG)
                        .color(t.accent)
                        .max_w(76.0)
                        .max_lines(1),
                )
                .child(
                    el().key("tab-close")
                        .size(24.0, 24.0)
                        .radius(4.0)
                        .center()
                        .hover_fill(t.hover)
                        .focusable(true)
                        .role("button")
                        .label("关闭会话")
                        .child(icons::icon(icons::CLOSE, 11.0, t.accent)),
                ),
        )
}

fn pane_actions(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("pane-actions")
        .w_full()
        .h(35.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .px(14.0)
        .gap(5.0)
        .items_center()
        .child(text("RX").font(tokens::UI_12).color(t.text3))
        .child(text("0 B/s").font(tokens::MONO_12_STRONG).color(t.text1))
        .child(el().w(0.5).h(14.0).fill(t.border2))
        .child(
            text(format!("{} 行", with_commas(s.total_rows())))
                .font(tokens::UI_12)
                .color(t.text1),
        )
        .child(
            row()
                .key("autoscroll-toggle")
                .h(24.0)
                .px(8.0)
                .radius(8.0)
                .border(
                    0.5,
                    if s.auto_scroll {
                        t.success.alpha(0.35)
                    } else {
                        t.border2
                    },
                )
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("自动滚动")
                .on_press(|s: &mut State, tx: &mut rune::Tx| {
                    s.auto_scroll = !s.auto_scroll;
                    s.pin_bottom = s.auto_scroll;
                    if s.auto_scroll {
                        tx.scroll_to_bottom("log");
                    }
                })
                .child(
                    text("自动滚动")
                        .font(tokens::UI_11)
                        .color(if s.auto_scroll {
                            t.success_ink
                        } else {
                            t.text3
                        }),
                ),
        )
        .child(
            row()
                .key("hex-toggle")
                .h(24.0)
                .px(8.0)
                .radius(8.0)
                .border(0.5, t.border2)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("HEX")
                .child(text("HEX").font(tokens::UI_11).color(t.text2)),
        )
        .child(el().grow(1.0))
        .child(search_box(s, t))
        .child(
            row()
                .key("filter-summary")
                .h(24.0)
                .px(6.0)
                .radius(8.0)
                .border(0.5, t.border2)
                .center()
                .gap(4.0)
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("过滤")
                .child(icons::icon(icons::FILTER, 12.0, t.text2))
                .child(
                    text(format!("过滤 {}", s.filter_count))
                        .font(tokens::UI_12)
                        .color(t.text2),
                ),
        )
        .child(pane_icon_button("pane-copy", icons::COPY, t, "复制日志"))
        .child(pane_icon_button("pane-pause", icons::PAUSE, t, "暂停日志"))
        .child(pane_icon_button("pane-clear", icons::CLEAR, t, "清空日志"))
}

fn search_box(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("log-search")
        .w(234.0)
        .h(26.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border2)
        .items_center()
        .pl(8.0)
        .pr(4.0)
        .gap(5.0)
        .child(icons::icon(icons::SEARCH, 13.0, t.text3))
        .child(
            text_input(&s.search, tokens::UI_12)
                .key("log-search-input")
                .label("在可见日志中搜索")
                .grow(1.0)
                .h(24.0)
                .placeholder("在可见日志中搜索", t.text3)
                .placeholder_font(tokens::UI_12)
                .on_edit(|s: &mut State| &mut s.search),
        )
}

fn pane_icon_button(
    key: &'static str,
    path: &'static str,
    t: &tokens::Tokens,
    label: &'static str,
) -> El {
    el().key(key)
        .size(25.0, 25.0)
        .radius(6.0)
        .center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(label)
        .child(icons::icon(path, 14.0, t.text2))
}

fn log_area(s: &State, t: &tokens::Tokens) -> El {
    let hidden_above = if s.flashing { s.total_rows().saturating_sub(21) } else { s.first_visible };
    let hidden_below = s
        .lines
        .len()
        .saturating_sub(s.last_visible.max(s.first_visible));
    let mut area = col().key("log-area").w_full().grow(1.0).min_h(0.0).pb(3.0);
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
                        .font(tokens::MONO_12)
                        .color(t.text3),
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
                    tx.scroll_to_bottom("log");
                })
                .child(
                    text(format!("… 下方还有 {hidden_below} 行 · 跳到底部"))
                        .font(tokens::MONO_12)
                        .color(t.text3),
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
    let row_border = t.border1;
    let flash_tag_bg = t.success_soft;
    let agent_color = t.agent;
    col()
        .key("log")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg1)
        .clip_x()
        .scroll(ScrollSpec {
            stick_bottom: s.pin_bottom,
        })
        .on_at_bottom(|_: &mut State, _at: bool| {})
        .child(
            col()
                .key("log-rows")
                .w_full()
                .pb(1.0)
                .growth(GrowthSpec::default())
                .virtual_rows(
                    s.total_rows(),
                    27.0,
                    |s: &State, i| {
                        let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                        format!("log-{seq}").into()
                    },
                    move |s: &State, i| {
                        if i < s.lines.len() {
                            let line = s.lines.get(i).map(|line| line.text.as_str()).unwrap_or("");
                            return row()
                                .key(format!("log-row-{i}"))
                                .w_full()
                                .h(27.0)
                                .pl(10.0)
                                .pr(8.0)
                                .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                                .items_center()
                                .child(
                                    text(line)
                                        .font(tokens::MONO_12)
                                        .color(text_color)
                                        .selectable(true)
                                        .max_lines(1),
                                );
                        }
                        if i == s.lines.len() {
                            return row()
                                .key("log-workflow")
                                .w_full()
                                .h(27.0)
                                .pl(10.0)
                                .pr(8.0)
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
                        let percent = (i - s.lines.len() - 1) * 10;
                        row()
                            .key(format!("log-flash-{i}"))
                            .w_full()
                            .h(27.0)
                            .pl(10.0)
                            .pr(8.0)
                            .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                            .items_center()
                            .gap(8.0)
                            .child(
                                row()
                                    .h(18.0)
                                    .px(4.0)
                                    .radius(4.0)
                                    .fill(flash_tag_bg)
                                    .center()
                                    .child(text("烧录").font(tokens::UI_11).color(text_color)),
                            )
                            .child(
                                text(format!("SIMULATED {percent}%"))
                                    .font(tokens::MONO_12)
                                    .color(text_color)
                                    .selectable(true)
                                    .max_lines(1),
                            )
                    },
                )
                .on_visible_rows(|s: &mut State, rows: Range<usize>| {
                    let first = rows.start;
                    let last = rows.end;
                    if s.first_visible != first || s.last_visible != last {
                        s.first_visible = first;
                        s.last_visible = last;
                        let visible = last.saturating_sub(first).max(1);
                        let denom = s.lines.len().saturating_sub(visible).max(1);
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
    let editable = !s.flashing && !s.host_mode;
    let border = if s.send_focused && editable { 1.0 } else { 0.5 };
    let border_color = if s.send_focused && editable { t.accent } else { t.border2 };
    let placeholder = if s.host_mode {
        "只读接入：不发送"
    } else if s.flashing {
        "烧录中，串口暂停，不能发送"
    } else {
        "输入要发送的内容…"
    };
    row()
        .key("send-bar")
        .w_full()
        .h(37.0)
        .fill(t.bg1)
        .pl(8.0)
        .pr(8.0)
        .gap(4.0)
        .items_center()
        .child(
            text_input(&s.send, tokens::UI_12)
                .key("send-input")
                .label("发送内容")
                .grow(1.0)
                .h(28.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(border, border_color)
                .px(8.0)
                .placeholder(placeholder, t.text3)
                .placeholder_font(tokens::UI_12)
                .read_only(s.host_mode)
                .on_edit(|s: &mut State| &mut s.send),
        )
        .child(
            row()
                .key("send-mode")
                .h(28.0)
                .radius(8.0)
                .border(0.5, t.border2)
                .items_center()
                .padding(2.0)
                .child(
                    row()
                        .key("send-mode-text")
                        .h(24.0)
                        .px(8.0)
                        .radius(6.0)
                        .fill(t.bg3)
                        .center()
                        .child(text("文本").font(tokens::UI_12).color(t.text1)),
                )
                .child(
                    row()
                        .key("send-mode-hex")
                        .h(24.0)
                        .px(8.0)
                        .radius(6.0)
                        .center()
                        .hover_fill(t.hover)
                        .child(text("HEX").font(tokens::UI_12).color(t.text3)),
                ),
        )
        .child(select_box("send-ending", "CRLF", t))
        .child(select_box("send-encoding", "UTF-8", t))
        .child(
            row()
                .key("send-button")
                .h(28.0)
                .px(14.0)
                .radius(8.0)
                .fill(if editable { t.accent } else { t.accent.alpha(0.4) })
                .center()
                .hover_fill(t.accent_hover)
                .focusable(editable)
                .role("button")
                .label("发送")
                .child(text("发送").font(tokens::UI_12_MED).color(Color::WHITE)),
        )
}

fn select_box(key: &'static str, value: &'static str, t: &tokens::Tokens) -> El {
    row()
        .key(key)
        .h(28.0)
        .px(8.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border2)
        .items_center()
        .gap(4.0)
        .hover_fill(t.bg4)
        .focusable(true)
        .role("button")
        .label(value)
        .child(text(value).font(tokens::UI_12).color(t.text1))
        .child(icons::icon(icons::CHEVRON, 12.0, t.text3))
}


// ────────────────────────── 第三批：代表性界面 ──────────────────────────

fn scrim(t: &tokens::Tokens) -> El {
    el()
        .key("scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(t.scrim)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.settings_open = false;
            s.drawer_open = false;
        })
}

fn settings_dialog(s: &State, t: &tokens::Tokens) -> El {
    let dialog_bg = t.bg2;
    let selected_border = if s.dark {
        Color::srgb(0x979DA6)
    } else {
        Color::srgb(0x61666B)
    };
    let scope = ["全部项目", "当前项目", "当前会话"][s.scope_choice.min(2)];
    let send_mode = ["发送栏", "命令行"][s.send_mode_choice.min(1)];
    col()
        .key("settings")
        .absolute(360.0, 95.0)
        .w(560.0)
        .h(633.0)
        .radius(28.0)
        .fill(dialog_bg)
        .border(0.5, t.border2)
        .shadow(12.0, 48.0, Color::srgba(0x00000073))
        .px(12.0)
        .pt(12.0)
        .pb(14.0)
        .child(
            row()
                .key("settings-head")
                .h(36.0)
                .items_center()
                .gap(8.0)
                .child(icons::icon(icons::SLIDERS, 14.0, t.text2))
                .child(text("设置").font(tokens::UI_16_MED).color(t.text1))
                .child(el().grow(1.0))
                .child(
                    el()
                        .key("settings-close")
                        .size(24.0, 24.0)
                        .radius(6.0)
                        .center()
                        .hover_fill(t.hover)
                        .focusable(true)
                        .role("button")
                        .label("关闭设置")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.settings_open = false)
                        .child(icons::icon(icons::CLOSE, 14.0, t.text2)),
                ),
        )
        .child(
            text("外观")
                .font(tokens::UI_13_MED)
                .color(t.text1)
                .mt(20.0),
        )
        .child(
            row()
                .key("appearance")
                .w_full()
                .h(72.0)
                .mt(6.0)
                .gap(8.0)
                .child(appearance_card(0, icons::SUN, "浅色", s, t, selected_border))
                .child(appearance_card(1, icons::MOON, "深色", s, t, selected_border))
                .child(appearance_card(2, icons::MONITOR, "跟随系统", s, t, selected_border)),
        )
        .child(
            field_row(
                "可见范围",
                select_control("settings-scope", scope, t)
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                        s.scope_choice = (s.scope_choice + 1) % 3;
                    }),
                t,
            )
            .mt(30.0),
        )
        .child(field_row(
            "发送方式",
            select_control("settings-send-mode", send_mode, t).on_press(
                |s: &mut State, _tx: &mut rune::Tx| {
                    s.send_mode_choice = (s.send_mode_choice + 1) % 2;
                },
            ),
            t,
        ))
        .child(check_row("解析", s.parse_on, t).on_press(
            |s: &mut State, _tx: &mut rune::Tx| s.parse_on = !s.parse_on,
        ))
        .child(check_row("时间戳", s.timestamps_on, t).on_press(
            |s: &mut State, _tx: &mut rune::Tx| s.timestamps_on = !s.timestamps_on,
        ))
        .child(check_row("级别", s.levels_on, t).on_press(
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
                .on_edit(|s: &mut State| &mut s.retention),
            t,
        ))
        .child(
            text("SSH 命令黑名单")
                .font(tokens::UI_13_MED)
                .color(t.text1)
                .mt(12.0),
        )
        .child(
            row()
                .key("blacklist")
                .w_full()
                .h(26.0)
                .mt(4.0)
                .pl(34.0)
                .gap(14.0)
                .items_center()
                .child(blacklist_item(0, "A类", s, t))
                .child(blacklist_item(1, "B类", s, t))
                .child(blacklist_item(2, "C类", s, t))
                .child(blacklist_item(3, "自定义", s, t)),
        )
        .child(el().grow(1.0))
        .child(
            row()
                .key("settings-footer")
                .w_full()
                .h(28.0)
                .justify_end()
                .child(
                    row()
                        .key("settings-save")
                        .h(28.0)
                        .px(14.0)
                        .radius(8.0)
                        .fill(t.accent)
                        .center()
                        .hover_fill(t.accent_hover)
                        .focusable(true)
                        .role("button")
                        .label("保存设置")
                        .child(text("保存设置").font(tokens::UI_13_MED).color(Color::WHITE)),
                ),
        )
}

fn appearance_card(
    choice: usize,
    path: &'static str,
    label: &'static str,
    s: &State,
    t: &tokens::Tokens,
    selected_border: Color,
) -> El {
    let selected = s.appearance_choice == choice;
    col()
        .key(format!("appearance-{choice}"))
        .grow(1.0)
        .h(72.0)
        .radius(8.0)
        .fill(if selected { t.bg4 } else if s.dark { t.bg3 } else { t.bg2 })
        .border(0.5, if selected { selected_border } else { t.border2 })
        .center()
        .gap(4.0)
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.appearance_choice = choice;
            s.dark = choice != 0;
        })
        .child(icons::icon(path, 16.0, t.text1))
        .child(text(label).font(tokens::UI_13).color(t.text1))
}

fn field_row(label: &'static str, control: El, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .h(38.0)
        .items_center()
        .gap(10.0)
        .child(text(label).font(tokens::UI_13).color(t.text1).w(156.0))
        .child(control.grow(1.0))
}

fn select_control(key: &'static str, value: &'static str, t: &tokens::Tokens) -> El {
    row()
        .key(key)
        .h(28.0)
        .w_full()
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border2)
        .px(8.0)
        .items_center()
        .justify_between()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(value)
        .child(text(value).font(tokens::UI_13).color(t.text1))
        .child(icons::icon(icons::CHEVRON, 12.0, t.text3))
}

fn check_row(label: &'static str, on: bool, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .h(38.0)
        .items_center()
        .child(text(label).font(tokens::UI_13).color(t.text1).w(156.0))
        .child(
            row()
                .w_full()
                .pl(181.0)
                .items_center()
                .child(checkbox(on, t)),
        )
}

fn checkbox(on: bool, t: &tokens::Tokens) -> El {
    el()
        .size(16.0, 16.0)
        .radius(4.0)
        .fill(if on { t.accent } else { Color::TRANSPARENT })
        .border(0.5, if on { t.accent } else { t.border3 })
        .center()
        .child(if on {
            icons::icon_stroke(icons::CHECK, 11.0, Color::WHITE, 2.0)
        } else {
            el()
        })
}

fn blacklist_item(index: usize, label: &'static str, s: &State, t: &tokens::Tokens) -> El {
    let on = s.blacklist[index];
    row()
        .key(format!("blacklist-{index}"))
        .h(24.0)
        .gap(6.0)
        .items_center()
        .focusable(true)
        .role("checkbox")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.blacklist[index] = !s.blacklist[index];
        })
        .child(checkbox(on, t))
        .child(text(label).font(tokens::UI_13).color(t.text1))
}

fn number_input<'a>(edit: &'a TextEdit, key: &'static str, t: &tokens::Tokens) -> El {
    text_input(edit, tokens::UI_13)
        .key(key)
        .h(28.0)
        .w_full()
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border2)
        .px(8.0)
}

fn new_session_card(s: &State, t: &tokens::Tokens) -> El {
    col()
        .key("new-session-card")
        .w(284.0)
        .mx(10.0)
        .mt(8.0)
        .h(157.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.accent)
        .child(
            row()
                .h(36.0)
                .pl(10.0)
                .gap(7.0)
                .items_center()
                .child(icons::dot(6.0, t.accent))
                .child(text("新建会话").font(tokens::UI_14_MED).color(t.text1)),
        )
        .child(
            row()
                .h(52.0)
                .mt(12.0)
                .px(10.0)
                .gap(6.0)
                .child(new_type_card(0, icons::CHIP, "COM 口连接", s, t))
                .child(new_type_card(1, icons::TERMINAL, "SSH 远程登录", s, t)),
        )
        .child(
            row()
                .key("new-session-cancel")
                .h(29.0)
                .mt(20.0)
                .mx(10.0)
                .radius(8.0)
                .border(0.5, t.border2)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label("取消")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.new_session_open = false)
                .child(text("取消").font(tokens::UI_13_MED).color(t.text1)),
        )
}

fn new_type_card(
    kind: u8,
    path: &'static str,
    label: &'static str,
    s: &State,
    t: &tokens::Tokens,
) -> El {
    let selected = s.new_session_type == kind;
    col()
        .key(format!("new-type-{kind}"))
        .grow(1.0)
        .h(52.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(if selected { 1.0 } else { 0.5 }, if selected { t.accent } else { t.border2 })
        .pl(8.0)
        .pt(6.0)
        .gap(2.0)
        .hover_fill(t.bg4)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| s.new_session_type = kind)
        .child(icons::icon(path, 16.0, if selected { t.accent } else { t.text2 }))
        .child(text(label).font(tokens::UI_12_MED).color(t.text1))
}

fn device_drawer(_s: &State, t: &tokens::Tokens) -> El {
    col()
        .key("device-drawer")
        .absolute(8.0, 454.0)
        .w(288.0)
        .h(318.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border2)
        .shadow(8.0, 24.0, Color::srgba(0x00000059))
        .py(8.0)
        .child(device_row("COM20", "COM20", t))
        .child(device_row("COM19", "COM19", t))
}

fn device_row(title: &'static str, endpoint: &'static str, t: &tokens::Tokens) -> El {
    row()
        .key(format!("device-{title}"))
        .w_full()
        .h(52.0)
        .pl(4.0)
        .pr(4.0)
        .items_center()
        .child(
            col()
                .grow(1.0)
                .gap(1.0)
                .child(text(title).font(tokens::UI_13_MED).color(t.text1))
                .child(text(endpoint).font(tokens::MONO_11).color(t.text2)),
        )
        .child(device_action("连接", t))
        .child(device_action("删除", t))
}

fn device_action(label: &'static str, t: &tokens::Tokens) -> El {
    row()
        .h(24.0)
        .px(6.0)
        .radius(6.0)
        .center()
        .hover_fill(t.hover)
        .focusable(true)
        .role("button")
        .label(label)
        .child(text(label).font(tokens::UI_11).color(t.text1))
}

static PROCESS_START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

fn main() {
    let _ = PROCESS_START.set(std::time::Instant::now());
    let app = rune::App::new(AppSpec::<State> {
        scenes: SCENES,
        min_size: Some((1024.0, 640.0)),
        setup: Some(setup_host),
        families: (
            "Microsoft YaHei UI,Microsoft YaHei,Segoe UI,sans-serif",
            "Cascadia Mono,Consolas,Courier New,monospace",
        ),
        poll: Some(poll),
        ..AppSpec::new("Skylight Prototype", (1280.0, 820.0), State::default, view)
    });
    // Windows：无原生标题栏，Rune 自己画 40px 标题栏带并叠加系统样式的三键
    // （最小化/最大化/关闭），同时保留缩放边、Aero Snap 与 Alt+Space 窗口菜单。
    // 等价于 Electron 的 titleBarStyle:'hidden' + titleBarOverlay，视觉与参考一致。
    let app = app
        .titlebar(rune::Titlebar::new(40.0))
        .on_ready(|_| {
            if let Some(start) = PROCESS_START.get() {
                eprintln!("FIRST_SCREEN_MS={}", start.elapsed().as_millis());
            }
        });
    // 参考图是 Chromium 的 Windows 文本栅格（DirectWrite + Skia gamma）；用同一模式，
    // 字形覆盖率与像素相位才对得上。
    app.font_smoothing(rune::FontSmoothing::ClearType).run();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 回归：环形缓冲溢出丢最旧行后，存活行的 seq（虚拟行 key）不得变。
    /// 旧实现用 Vec 下标当 key，remove(0) 后所有 key 平移，已挂载行会被错误复用。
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
        // 丢一行后，原 index 10 的行落到 index 9，seq 与文本不变。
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

        // 旧订阅代次 / 非当前源 / 旧连接代次的事件全部丢弃，不混入当前日志。
        log_reset(&mut s, "A", 0, 1, vec![(9, "old-gen".into())]);
        log_append(&mut s, "B", 1, 1, vec![(3, "wrong-source".into())]);
        log_append(&mut s, "A", 1, 0, vec![(3, "conn-zero".into())]);
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.host_stale_discarded, 3);

        // 断线：状态可见（Reconnecting），旧行保留但标记 stale；旧连接追加仍被丢弃。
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

        // 重连后新连接 snapshot + 追加正常接收。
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

        // A 关闭（无串口）→ 未订阅并清空日志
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

        // 旧 A 事件（旧代次）仍然被丢弃
        log_append(&mut s, "A", 1, 1, vec![(2, "stale".into())]);
        assert!(s.lines.is_empty());

        // A 重建：新代次、新连接，snapshot 可用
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

        // 跟随态才吸底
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
}
