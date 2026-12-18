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

mod icons;
mod tokens;

use std::ops::Range;

use rune::tok::type_;
use rune::{
    AppSpec, Color, Cx, El, GrowthSpec, ScrollSpec, TextEdit, col, el, row, text, text_input,
};

#[derive(Clone, Copy, PartialEq)]
enum Scene {
    Idle,
    LogActive,
    LogScrolled,
}

struct State {
    scene: Scene,
    sidebar_open: bool,
    selected: bool,
    tab_open: bool,
    lines: Vec<String>,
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
    send: TextEdit,
    search: TextEdit,
    send_focused: bool,
    filter_count: u32,
}

const TOTAL_LINES: usize = 1000;
const LINE_BYTES: usize = 78;
const MAX_LINES: usize = 2000;

fn fixture_line(index: usize) -> String {
    let mut line = format!("B{index:08} ");
    line.extend(std::iter::repeat_n('x', LINE_BYTES - line.len()));
    line
}

fn fixture_lines() -> Vec<String> {
    (0..TOTAL_LINES).map(fixture_line).collect()
}

impl Default for State {
    fn default() -> Self {
        Self {
            scene: Scene::LogActive,
            sidebar_open: true,
            selected: true,
            tab_open: true,
            lines: fixture_lines(),
            live: true,
            next_append: 0.0,
            auto_scroll: true,
            pin_bottom: true,
            pending_bottom: false,
            first_visible: 0,
            last_visible: 0,
            thumb_top: 524.0,
            send: TextEdit::new(""),
            search: TextEdit::new(""),
            send_focused: false,
            filter_count: 0,
        }
    }
}

impl State {
    fn append_line(&mut self) {
        let index = self.lines.len();
        self.lines.push(fixture_line(index));
        if self.lines.len() > MAX_LINES {
            self.lines.remove(0);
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

fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    let mut changed = false;
    if s.pending_bottom {
        s.pending_bottom = false;
        tx.scroll_to_bottom_instant("log");
        changed = true;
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

fn view(s: &State, _: &mut Cx<State>) -> El {
    let t = tokens::dark();
    col()
        .key("root")
        .w_full()
        .h_full()
        .fill(t.bg0)
        .child(topbar(s, &t))
        .child(
            row()
                .key("body")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .child(sidebar(s, &t))
                .child(content(s, &t)),
        )
}

fn topbar(s: &State, t: &tokens::Tokens) -> El {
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
        .child(el().key("titlebar-system-inset").w(138.0).h_full())
}

fn sidebar(s: &State, t: &tokens::Tokens) -> El {
    let width = if s.sidebar_open { 302.0 } else { 0.0 };
    col()
        .key("sh-sidebar")
        .w(width)
        .h_full()
        .min_w(0.0)
        .fill(t.sidebar)
        .clip_x()
        .child(brand_row(t))
        .child(new_session_button(t))
        .child(section_header(t))
        .child(tree(s, t))
        .child(el().grow(1.0))
        .child(sidebar_bottom(t))
}

fn brand_row(t: &tokens::Tokens) -> El {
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
        .child(
            row()
                .key("host-status")
                .h(18.0)
                .px(8.0)
                .radius(9.0)
                .fill(t.success_soft)
                .center()
                .child(text("已连接").font(tokens::UI_11).color(t.success_ink)),
        )
}

fn new_session_button(t: &tokens::Tokens) -> El {
    row()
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
        .focusable(true)
        .role("button")
        .label("新会话")
        .child(icons::icon(icons::PLUS_CIRCLE, 16.0, t.text1))
        .child(text("新会话").font(tokens::UI_14).color(t.text1))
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
    if s.scene == Scene::Idle {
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
                .child(icons::dot(6.0, t.success))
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

fn sidebar_bottom(t: &tokens::Tokens) -> El {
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

fn content(s: &State, t: &tokens::Tokens) -> El {
    let mut body = col()
        .key("sh-content")
        .grow(1.0)
        .h_full()
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .corners([16.0, 0.0, 0.0, 0.0])
        .clip_corners([16.0, 0.0, 0.0, 0.0])
        .child(device_card(t));
    body = match s.scene {
        Scene::Idle => body.child(empty_state(t)),
        Scene::LogActive | Scene::LogScrolled => body
            .child(tabs(s, t))
            .child(pane_actions(s, t))
            .child(log_area(s, t))
            .child(send_bar(s, t)),
    };
    body
}

fn device_card(t: &tokens::Tokens) -> El {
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
        .child(text("未发现设备").font(tokens::UI_13).color(t.text1))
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
                .label("重试")
                .child(text("重试").font(tokens::UI_13_MED).color(t.text1)),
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

fn tabs(_s: &State, t: &tokens::Tokens) -> El {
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
                .child(icons::dot(6.0, t.success))
                .child(
                    text("BENCH-SIMULATED")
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
            text(format!("{} 行", with_commas(s.lines.len())))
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
    let hidden_above = s.first_visible;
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
                    s.lines.len(),
                    27.0,
                    |_: &State, i| format!("log-{i}").into(),
                    move |s: &State, i| {
                        let line = s.lines.get(i).map(String::as_str).unwrap_or("");
                        row()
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
    let border = if s.send_focused { 1.0 } else { 0.5 };
    let border_color = if s.send_focused { t.accent } else { t.border2 };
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
                .placeholder("输入要发送的内容…", t.text3)
                .placeholder_font(tokens::UI_12)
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
                .fill(t.accent)
                .center()
                .hover_fill(t.accent_hover)
                .focusable(true)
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

fn main() {
    let app = rune::App::new(AppSpec::<State> {
        scenes: SCENES,
        min_size: Some((1024.0, 640.0)),
        families: (
            "Microsoft YaHei UI,Microsoft YaHei,Segoe UI,sans-serif",
            "Cascadia Mono,Consolas,Courier New,monospace",
        ),
        poll: Some(poll),
        ..AppSpec::new("Skylight Prototype", (1280.0, 820.0), State::default, view)
    });
    // 参考图是 Chromium 的 Windows 文本栅格（DirectWrite + Skia gamma）；用同一模式，
    // 字形覆盖率与像素相位才对得上。
    app.font_smoothing(rune::FontSmoothing::ClearType).run();
}
