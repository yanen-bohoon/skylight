//! 展示层（R4 Standards 2 拆分）：Rune 原生控件/图标/树/日志视口/弹层/抽屉
//! 的视图构建。只读取模型状态，不改行为与视觉（纯结构移动）。
use super::*;
use crate::SessionBuffer;
use crate::host_adapter::{
    activate_host_session, host_cancel_rename, host_close_session, host_open_rename, host_retry_session,
    host_submit_rename, host_subscribed_to, host_toggle_split,
};
use crate::log_model::{
    format_hex_bytes, format_rate, match_ranges, truncate_tab_name, with_commas, LogSource,
};
use std::ops::Range;

use rune::{
    Color, Cx, El, GrowthSpec, ScrollSpec, Shadow, TextEdit, TextHighlight, col, el, row, text,
    text_input, memo,
};

use crate::Scene;

pub(crate) fn view(s: &State, cx: &mut Cx<State>) -> El {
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
    if s.history.open {
        root = root
            .child(history_scrim(&t))
            .child(history_dialog(s, &t));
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
    if s.host_rename.is_some() {
        sb = sb.child(host_rename_card(s, t));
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
    } else if s.host_legacy {
        ("HOST 隔离".to_string(), t.shell_success_ink, t.success_soft)
    } else {
        ("HOST 已连接".to_string(), t.shell_success_ink, t.success_soft)
    };
    row()
        .key("host-status")
        .h(18.0)
        .px(7.0)
        .radius(9.0)
        .fill(fill)
        .center()
        .help(if s.host_mode {
            if s.host_legacy {
                "数据源：Host（隔离实例；discovery/rpc/events）"
            } else {
                "数据源：Host（生产入口；discovery/rpc/events；串口可写）"
            }
        } else {
            "数据源：夹具（BENCH-SIMULATED）"
        })
        .child(text(label).font(tokens::UI_11_TIGHT).color(ink))
}

fn new_session_button(s: &State, t: &tokens::Tokens) -> El {
    row()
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
        .focusable(true)
        .role("button")
        .label("新会话")
        .child(icons::icon16(icons::NEW_CHAT, 16.0, t.text1, 1.0))
        .child(
            text("新会话")
                .font(tokens::UI_14_MED22)
                .color(t.text1),
        )
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            if s.host_mode {s.serial.opening=!s.serial.opening;s.ssh.form=false;s.ssh.password=TextEdit::new("").secure();return;}
            s.new_session_open = !s.new_session_open;
            s.selected = false;
            s.tab_open = false;
        })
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
                    None,
                ))
                .child(header_icon(
                    "tree-history",
                    icons::HISTORY,
                    t,
                    "历史会话（日志与 SSH 归档）",
                    Some(|s: &mut State, _tx: &mut rune::Tx| {
                        s.settings_open = false;
                        s.drawer_open = false;
                        crate::history::open(s);
                    }),
                ))
                .child(header_icon(
                    "tree-new",
                    icons::FOLDER_PLUS,
                    t,
                    "新建项目会话",
                    Some(|s: &mut State, _tx: &mut rune::Tx| {
                        s.new_session_open = !s.new_session_open;
                        if s.new_session_open {
                            s.selected = false;
                            s.tab_open = false;
                        }
                    }),
                )),
        )
}

fn header_icon(
    key: &'static str,
    path: &'static str,
    t: &tokens::Tokens,
    label: &'static str,
    action: Option<fn(&mut State, &mut rune::Tx)>,
) -> El {
    let enabled = action.is_some();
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
    if let Some(handler) = action {
        button = button.on_press(handler);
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
    let mut projects: Vec<&str> = Vec::new();
    for session in &s.host_sessions {
        let project = if session.project.is_empty() { "未分类" } else { session.project.as_str() };
        if !projects.contains(&project) {
            projects.push(project);
        }
    }
    for project in projects {
        tree = tree.child(
            row()
                .key(format!("host-project-{project}"))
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
        for session in s.host_sessions.iter().filter(|session| {
            let key = if session.project.is_empty() { "未分类" } else { session.project.as_str() };
            key == project
        }) {
            tree = tree.child(host_session_row(s, session, t));
        }
    }
    tree
}

fn host_session_row(s: &State, session: &host_source::SessionInfo, t: &tokens::Tokens) -> El {
    let subscribed = host_subscribed_to(s, &session.id);
    let selected = s.host_selected.as_deref() == Some(session.id.as_str());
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
    let id_for_close = session.id.clone();
    let id_for_retry = session.id.clone();
    let tag = if session.session_type == "ssh" {
        "SSH"
    } else if subscribed {
        "已订阅"
    } else {
        "连接中"
    };
    let accessibility = format!("{}（{tag}）", session.title());
    let mut row = row()
        .key(format!("host-session-{}", session.id))
        .w(280.0)
        .h(42.0)
        .mx(10.0)
        .pl(12.0)
        .pr(8.0)
        .radius(12.0)
        .fill(if selected { t.hover } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            let _ = activate_host_session(s, &id);
        })
        .child(icons::dot(6.0, dot))
        .child(
            col()
                .grow(1.0)
                .gap(1.0)
                .child(
                    text(session.title())
                        .font(tokens::UI_14)
                        .color(t.text1)
                        .truncate(),
                )
                .child(
                    text(format!("{} · {}", session.endpoint(), tag))
                        .font(tokens::UI_12)
                        .color(t.text2)
                        .truncate(),
                ),
        );
    if session.state == "error" {
        row = row.child(
            el().key(format!("host-retry-{}", session.id))
                .h(24.0)
                .px(6.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(format!("重试 {}", session.title()))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    host_retry_session(s, &id_for_retry);
                })
                .child(text("重试").font(tokens::UI_12).color(t.warn)),
        );
    }
    if session.state != "closing" {
        row = row.child(
            el().key(format!("host-close-row-{}", session.id))
                .size(24.0, 24.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(format!("关闭 {}", session.title()))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    host_close_session(s, &id_for_close);
                })
                .child(icons::icon(icons::CLOSE, 11.0, t.text3)),
        );
    }
    row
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
        .child({
            let can_split = s.host_mode && s.host_tabs.len() > 1;
            let split_on = s.host_split.is_some();
            let icon = if split_on { icons::LAYOUT_SPLIT } else { icons::LAYOUT_SINGLE };
            el().key("layout-toggle")
                .size(36.0, 36.0)
                .radius(18.0)
                .fill(t.bg2)
                .border(0.5, t.border3)
                .center()
                .hover_fill(t.bg3)
                .focusable(can_split)
                .disabled(!can_split)
                .role("button")
                .label(if can_split { if split_on { "退出分栏" } else { "左右分栏" } } else { "切换布局（需要至少两个会话）" })
                .help(if can_split { "左右分栏" } else { "需要至少两个会话" })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| host_toggle_split(s))
                .child(icons::icon_stroke(
                    icon,
                    16.0,
                    if can_split { t.text2 } else { t.text3 },
                    1.8,
                ))
        })
}

// ────────────────────────────── 内容区 ──────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum HostBannerTone {
    Muted,
    Warn,
    Danger,
}

/// 只有异常/证据性状态才返回内容；正常「已连接」与未订阅都不占常驻行。
pub(crate) fn host_stream_banner_state(s: &State) -> Option<(String, HostBannerTone)> {
    use host_source::LogStreamState;
    if !s.host_mode {
        return None;
    }
    if let Some(error) = &s.host_error {
        return Some((format!("Host 连接失败：{error}"), HostBannerTone::Danger));
    }
    if !s.host_running {
        return Some(("正在连接 Host…".to_string(), HostBannerTone::Muted));
    }
    let active_id = s.host_selected.as_deref()?;
    if !s.host_subscriptions.contains_key(active_id) {
        return None;
    }
    let st = &s.host_status;
    let state_text = match st.state {
        LogStreamState::Connecting => "连接中",
        LogStreamState::Streaming => "已连接",
        LogStreamState::Reconnecting => "重连中（stale）",
    };
    let mut parts = vec![format!(
        "订阅源 {} · 日志流：{}",
        active_id, state_text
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
    let evidential = warn
        || matches!(st.state, LogStreamState::Connecting)
        || st.reconnects > 0
        || st.snapshot_rebaseline
        || st.snapshot_archived_lines > 0;
    if !evidential {
        return None;
    }
    Some((
        parts.join(" · "),
        if warn { HostBannerTone::Warn } else { HostBannerTone::Muted },
    ))
}

fn host_stream_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    let (summary, tone) = host_stream_banner_state(s)?;
    let color = match tone {
        HostBannerTone::Muted => t.text2,
        HostBannerTone::Warn => t.warn,
        HostBannerTone::Danger => t.danger,
    };
    Some(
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
            ),
    )
}

// ────────────────────────────── B6：只读观测（窗口零 debug 请求） ──────────────────────────────

/// 状态条 + 可展开记录 + 只读现场。全部内容来自 `devices.list`/`devices.state` 的本地投影；
/// 展开/收起只改窗口状态，不向 Host 发任何请求。
fn observation_block(s: &State, session_id: &str, t: &tokens::Tokens, compact: bool) -> Option<El> {
    let session = host_session(s, session_id)?;
    let reading = s.observe_reading.get(session_id).map(String::as_str);
    let view = crate::observe::session_view(&s.observe, session, reading)?;
    let open = s.observe_open.get(session_id).copied().unwrap_or(false);
    let device_label = if view.device.alias.is_empty() {
        view.device.device_id.clone()
    } else {
        format!("{} · {}", view.device.alias, view.device.device_id)
    };
    let latest = view
        .state
        .and_then(|info| info.feedback_text.clone().or_else(|| info.recent_text.clone()))
        .or_else(|| {
            view.records.last().map(|record| {
                if record.text.is_empty() {
                    format!("{} · {}", record.action, record.phase)
                } else {
                    record.text.clone()
                }
            })
        })
        .unwrap_or_else(|| "尚无调试反馈".to_string())
        .replace('\n', " ");
    let mut counts = format!("窗口 {} 条", view.records.len());
    if let Some(total) = view.operations_total {
        counts.push_str(&format!(
            " · Host 最近窗口 {}/{}",
            view.operations_returned.unwrap_or(0),
            total
        ));
        if view.operations_truncated || view.records_truncated {
            counts.push_str("（已截断）");
        }
    }
    let reading_label = reading
        .and_then(|key| view.records.iter().find(|record| record.key == key))
        .map(|record| format!("展开中 {}", record.operation_label()))
        .unwrap_or_default();
    let toggle_key = format!("b6-strip-{session_id}");
    let toggle_id = session_id.to_string();
    let mut strip = row()
        .key(format!("b6-strip-row-{session_id}"))
        .w_full()
        .h(30.0)
        .fill(t.agent_soft)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.agent.alpha(0.35))
        .pl(if compact { 6.0 } else { 10.0 })
        .pr(8.0)
        .gap(if compact { 4.0 } else { 7.0 })
        .items_center()
        .child(icons::dot(6.0, if view.list_error.is_some() { t.warn } else { t.agent }))
        .child(
            text(if compact { "只读" } else { "只读观测" })
                .font(tokens::UI_11_TIGHT)
                .color(t.agent)
                .max_lines(1),
        )
        .child(
            text(device_label)
                .font(tokens::UI_12_STRONG)
                .color(t.text1)
                .grow(1.0)
                .min_w(0.0)
                .max_lines(1)
                .truncate(),
        );
    if compact {
        strip = strip.child(
            text(format!("{} 条", view.records.len()))
                .font(tokens::MONO_11)
                .color(t.text3)
                .max_lines(1),
        );
    } else {
        strip = strip
            .child(
                text(latest)
                    .key(format!("b6-latest-{session_id}"))
                    .font(tokens::UI_12)
                    .color(t.text2)
                    .grow(1.0)
                    .min_w(0.0)
                    .max_lines(1)
                    .truncate(),
            )
            .child(
                text(counts)
                    .key(format!("b6-counts-{session_id}"))
                    .font(tokens::MONO_11)
                    .color(t.text3)
                    .max_lines(1),
            );
        if !reading_label.is_empty() {
            strip = strip.child(
                text(reading_label)
                    .font(tokens::MONO_11)
                    .color(t.agent)
                    .max_lines(1),
            );
        }
    }
    let mut block = col()
        .key(format!("b6-observe-{session_id}"))
        .w_full()
        .fill(t.bg1)
        .child(
            strip.child(
                el()
                    .key(toggle_key)
                    .h(22.0)
                    .px(8.0)
                    .radius(6.0)
                    .border(0.5, t.border4)
                    .center()
                    .hover_fill(t.hover)
                    .focusable(true)
                    .role("button")
                    .label(if open { "收起观测记录" } else { "展开观测记录" })
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                        let value = s.observe_open.entry(toggle_id.clone()).or_insert(false);
                        *value = !*value;
                    })
                    .child(
                        text(if open { "收起记录" } else { "展开记录" })
                            .font(tokens::UI_11)
                            .color(t.text1),
                    ),
            ),
        );
    if let Some(error) = view.list_error.as_ref() {
        block = block.child(
            text(format!("设备只读观测暂不可用：{error}"))
                .key(format!("b6-list-error-{session_id}"))
                .font(tokens::UI_11)
                .color(t.warn_ink)
                .max_lines(2)
                .pl(10.0)
                .pr(10.0)
                .py(3.0),
        );
    }
    if let Some(error) = view.state.and_then(|info| info.error.as_ref()) {
        block = block.child(
            text(format!("设备状态读取失败（保留上一拍）：{error}"))
                .key(format!("b6-state-error-{session_id}"))
                .font(tokens::UI_11)
                .color(t.danger)
                .max_lines(2)
                .pl(10.0)
                .pr(10.0)
                .py(3.0),
        );
    }
    if !open {
        return Some(block);
    }
    let (visible, pinned) = crate::observe::visible_records(&view.records, reading);
    let limit = if compact { 3 } else { 5 };
    if visible.is_empty() {
        block = block.child(
            text("暂无调试操作记录（Agent 未发起时为空；窗口不会主动发起）")
                .key(format!("b6-records-empty-{session_id}"))
                .font(tokens::UI_11)
                .color(t.text3)
                .pl(10.0)
                .py(4.0),
        );
    }
    let mut rows = col().key(format!("b6-records-{session_id}")).w_full();
    for record in visible.iter().take(limit) {
        let selected = reading == Some(record.key.as_str());
        let pinned_row = pinned && visible.first().is_some_and(|first| first.key == record.key);
        let status = match record.snapshot_state.as_str() {
            "available" if record.body_available() => "正文可用",
            "expired" => "已过期",
            "evicted" => "已淘汰",
            "mismatch" => "不匹配",
            "unknown" => "有效期未知",
            "none" => "无快照",
            _ => record.snapshot_state.as_str(),
        };
        let status_color = if record.body_available() {
            t.success_ink
        } else if record.snapshot_state == "none" {
            t.text3
        } else {
            t.danger
        };
        let mut label = String::new();
        if pinned_row {
            label.push_str("已固定 · ");
        }
        label.push_str(&format!(
            "{} · {} · {}",
            crate::observe::format_ms(record.observed_at),
            if record.action.is_empty() { "-" } else { &record.action },
            if record.phase.is_empty() { "-" } else { &record.phase }
        ));
        if !record.text.is_empty() {
            label.push_str(" · ");
            label.push_str(&record.text.replace('\n', " "));
        }
        if let Some(notice) = record.body_notice.as_ref() {
            label.push_str(" · ");
            label.push_str(notice);
        }
        // 以记录 key 而不是行号做键：新增操作只会移动位置，展开目标不会串行。
        let row_key = crate::observe::record_ui_key(session_id, &record.key);
        let click_id = session_id.to_string();
        let click_key = record.key.clone();
        rows = rows.child(
            row()
                .key(row_key)
                .w_full()
                .min_h(24.0)
                .px(10.0)
                .py(2.0)
                .gap(6.0)
                .items_center()
                .fill(if selected { t.agent_soft } else { t.bg1 })
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(format!("展开只读现场 {}", record.operation_label()))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    let already = s
                        .observe_reading
                        .get(&click_id)
                        .map(String::as_str)
                        == Some(click_key.as_str());
                    if already {
                        s.observe_reading.remove(&click_id);
                    } else {
                        s.observe_reading.insert(click_id.clone(), click_key.clone());
                    }
                    s.observe_open.insert(click_id.clone(), true);
                })
                .child(icons::dot(
                    5.0,
                    if record.body_available() {
                        t.success
                    } else if record.snapshot_state == "none" {
                        t.text3
                    } else {
                        t.danger
                    },
                ))
                .child(
                    text(label)
                        .font(tokens::MONO_11)
                        .color(if selected { t.text1 } else { t.text2 })
                        .grow(1.0)
                        .max_lines(1)
                        .truncate(),
                )
                .child(text(status).font(tokens::UI_11).color(status_color).max_lines(1)),
        );
    }
    block = block.child(rows);
    if let Some(record) = reading.and_then(|key| view.records.iter().find(|record| record.key == key)) {
        block = block.child(observation_scene(s, session_id, record, pinned, t, compact));
    }
    Some(block)
}

fn observation_scene(
    s: &State,
    session_id: &str,
    record: &crate::observe::OperationRecord,
    pinned: bool,
    t: &tokens::Tokens,
    compact: bool,
) -> El {
    let close_id = session_id.to_string();
    let slug = crate::observe::record_key_slug(&record.key);
    let mut scene = col()
        .key(format!("b6-scene-{session_id}"))
        .w_full()
        .fill(t.bg2)
        .border_sides([0.0, 0.5, 0.0, 0.0], t.border2)
        .px(10.0)
        .py(5.0)
        .gap(2.0)
        .child(
            row()
                .w_full()
                .h(22.0)
                .items_center()
                .gap(6.0)
                .child(icons::icon(icons::TERMINAL, 13.0, t.agent))
                .child(
                    text("只读现场（本地展开，零请求）")
                        .font(tokens::UI_11_TIGHT)
                        .color(t.agent),
                )
                .child(el().grow(1.0))
                .child(
                    text(format!("op={}", record.operation_label()))
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1),
                )
                .child(
                    el()
                        .key(format!("b6-scene-close-{session_id}"))
                        .size(20.0, 20.0)
                        .radius(5.0)
                        .center()
                        .hover_fill(t.hover)
                        .focusable(true)
                        .role("button")
                        .label("收起只读现场")
                        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                            s.observe_reading.remove(&close_id);
                        })
                        .child(icons::icon(icons::CLOSE, 11.0, t.text2)),
                ),
        );
    if pinned {
        scene = scene.child(
            text("该记录已滑出 Host 最近 16 条窗口：窗口侧保留引用，正文到期自动撤回，不显示旧值。")
                .font(tokens::UI_11)
                .color(t.warn_ink)
                .max_lines(2),
        );
    }
    let mut body = col()
        .key(format!("b6-scene-body-{session_id}-{slug}"))
        .w_full()
        .max_h(if compact { 150.0 } else { 240.0 })
        .scroll(ScrollSpec { stick_bottom: false });
    for (index, line) in crate::observe::scene_lines(record).iter().enumerate() {
        let color = match line.tone {
            crate::observe::SceneTone::Normal => t.text1,
            crate::observe::SceneTone::Muted => t.text3,
            crate::observe::SceneTone::Warn => t.warn_ink,
            crate::observe::SceneTone::Danger => t.danger,
        };
        body = body.child(
            text(line.text.clone())
                .key(format!("b6-scene-line-{session_id}-{slug}-{index}"))
                .font(tokens::MONO_11)
                .color(color)
                .max_lines(2)
                .selectable(true),
        );
    }
    scene.child(body).child(
        text("展开/收起只改本地视图；窗口侧零 debug.* 请求。")
            .font(tokens::UI_11)
            .color(t.text3),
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
        .clip_corners([16.0, 0.0, 0.0, 0.0]);
    let serial_selected = s
        .host_selected
        .as_deref()
        .and_then(|id| host_session(s, id))
        .is_some_and(|session| session.session_type == "serial");
    let body=if s.ssh.form {body.child(ssh_form(s,t))}
        else if s.host_mode && (s.serial.opening || serial::target(s).is_some() || (s.flash.open && serial_selected)) {
            let body = body.child(serial_tools(s,t));
            if s.flash.open && serial_selected { body.child(flash_panel(s,t)) } else { body }
        }else{body};
    if s.selected || s.tab_open {
        let mut page = body.child(tabs(s, t));
        if s.host_mode {
            if let Some(banner) = host_stream_banner(s, t) {
                page = page.child(banner);
            }
            if let Some(banner) = host_action_error_banner(s, t) {
                page = page.child(banner);
            }
        }
        if s.ssh.id.is_some() && s.ssh.id==s.host_selected{
            let terminal=ssh_terminal(s,t);
            if let Some(id)=&s.host_split{return page.child(row().grow(1.).min_h(0.).child(terminal).child(split_pane(s,id,t)))}
            return page.child(terminal)
        }
        if let Some(banner) = flash_banner(s, t) {
            page = page.child(banner);
        }
        if s.host_mode {
            if let Some(split_id) = s.host_split.clone() {
                let mut active_pane = col()
                    .key("pane-active")
                    .grow(1.0)
                    .min_w(0.0)
                    .min_h(0.0)
                    .fill(t.bg0);
                if let Some(id) = s.host_selected.as_deref() {
                    if let Some(block) = observation_block(s, id, t, false) {
                        active_pane = active_pane.child(block);
                    }
                }
                page = page.child(
                    row()
                        .key("split-panes")
                        .w_full()
                        .grow(1.0)
                        .min_h(0.0)
                        .gap(0.5)
                        .fill(t.border1)
                        .child(
                            active_pane
                                .child(pane_actions(s, t))
                                .child(log_area(s, t))
                                .child(send_bar(s, t)),
                        )
                        .child(split_pane(s, &split_id, t)),
                );
                return page;
            }
            if let Some(id) = s.host_selected.as_deref() {
                if let Some(block) = observation_block(s, id, t, false) {
                    page = page.child(block);
                }
            }
        }
        page.child(pane_actions(s, t))
            .child(log_area(s, t))
            .child(send_bar(s, t))
    } else {
        let mut page = body;
        if s.host_mode {
            if let Some(banner) = host_stream_banner(s, t) {
                page = page.child(banner);
            }
            if let Some(banner) = host_action_error_banner(s, t) {
                page = page.child(banner);
            }
        }
        if s.scene == Scene::TerminalReplay {
            page.child(terminal_replay_view(s, t))
        } else {
            page.child(empty_state(t))
        }
    }
}

fn host_action_error_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    let message = s.host_action_error.as_ref()?;
    Some(
        row()
            .key("host-action-error")
            .w_full()
            .h(30.0)
            .fill(t.danger.alpha(0.12))
            .border_sides([0.0, 0.0, 0.5, 0.0], t.danger.alpha(0.4))
            .pl(9.0)
            .pr(6.0)
            .gap(7.0)
            .items_center()
            .child(icons::dot(6.0, t.danger))
            .child(
                text(format!("会话操作失败：{message}"))
                    .font(tokens::UI_12)
                    .color(t.danger)
                    .grow(1.0)
                    .truncate(),
            )
            .child(
                el().key("host-action-error-dismiss")
                    .h(22.0)
                    .px(6.0)
                    .radius(6.0)
                    .center()
                    .hover_fill(t.hover)
                    .focusable(true)
                    .role("button")
                    .label("关闭错误提示")
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| s.host_action_error = None)
                    .child(text("知道了").font(tokens::UI_12).color(t.text2)),
            ),
    )
}

fn split_pane(s: &State, id: &str, t: &tokens::Tokens) -> El {
    let session = host_session(s, id);
    let title = session.map(|s| s.title()).unwrap_or_else(|| id.to_string());
    let dot = match session {
        Some(session) if session.online() => t.success,
        Some(session) if session.state == "error" => t.danger,
        Some(session) if session.session_type == "ssh" => t.accent,
        _ => t.warn,
    };
    let id_click = id.to_string();
    let buffer: Option<&SessionBuffer> = s.host_buffers.get(id);
    let line_count = buffer.map_or(0, |b| b.lines.len());
    let mut log = col()
        .key(format!("split-log-{id}"))
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .px(10.0)
        .pt(6.0)
        .gap(2.0);
    if let Some(buffer) = buffer {
        let skip = buffer.lines.len().saturating_sub(120);
        for (seq, line) in buffer.lines.iter().enumerate().skip(skip) {
            log = log.child(
                text(line.text.to_string())
                    .key(format!("split-line-{id}-{seq}"))
                    .font(tokens::MONO_12)
                    .color(t.success_ink)
                    .max_lines(1)
                    .selectable(true),
            );
        }
    }
    if line_count == 0 {
        log = log.child(
            text(if session.is_some_and(|session| session.session_type == "ssh") {
                "SSH 终端（B4 接入）"
            } else {
                "等待该会话日志…"
            })
            .font(tokens::UI_12)
            .color(t.text3),
        );
    }
    let state_text = match session.map(|session| session.state.as_str()) {
        Some(state) => state.to_string(),
        None => "unknown".to_string(),
    };
    col()
        .key(format!("split-pane-{id}"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .child(
            row()
                .key(format!("split-head-{id}"))
                .w_full()
                .h(34.0)
                .fill(t.bg2)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .pl(9.0)
                .pr(8.0)
                .gap(6.0)
                .items_center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label(format!("激活分栏会话 {title}"))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    let _ = activate_host_session(s, &id_click);
                })
                .child(icons::dot(6.0, dot))
                .child(
                    text(truncate_tab_name(&title))
                        .font(tokens::UI_12_STRONG)
                        .color(t.text1)
                        .grow(1.0)
                        .max_lines(1),
                )
                .child(text("点击激活").font(tokens::UI_12).color(t.text3)),
        )
        .child(observation_block(s, id, t, true).unwrap_or_else(|| col().key(format!("split-observe-none-{id}"))))
        .child(log)
        .child(
            row()
                .key(format!("split-foot-{id}"))
                .w_full()
                .h(24.0)
                .fill(t.bg1)
                .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                .pl(10.0)
                .items_center()
                .child(
                    text(format!("{} · {state_text} · {line_count} 行", id))
                        .font(tokens::UI_12)
                        .color(t.text3),
                ),
        )
}

fn host_rename_card(s: &State, t: &tokens::Tokens) -> El {
    let edit = &s.host_rename.as_ref().expect("rename").1;
    col()
        .key("host-rename-card")
        .w(285.0)
        .ml(8.0)
        .mb(8.0)
        .radius(12.0)
        .fill(t.bg1)
        .border(0.5, t.accent)
        .px(10.0)
        .py(9.0)
        .gap(7.0)
        .child(text("重命名会话").font(tokens::UI_12_MED).color(t.text1))
        .child(
            text_input(edit, tokens::UI_13)
            .key("host-rename-input")
            .label("会话名称")
            .w_full()
            .h(28.0)
            .radius(8.0)
            .fill(t.bg3)
            .border(0.5, t.border4)
            .px(7.0)
            .pt(4.0)
            .color(t.text1)
            .placeholder("1–40 个字符", t.text3)
            .placeholder_font(tokens::UI_12)
            .on_edit(|s: &mut State| &mut s.host_rename.as_mut().expect("rename").1),
        )
        .child(
            row()
                .w_full()
                .h(28.0)
                .gap(6.0)
                .child(
                    el()
                        .key("host-rename-save")
                        .grow(1.0)
                        .h(28.0)
                        .radius(8.0)
                        .fill(t.accent)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("保存名称")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| host_submit_rename(s))
                        .child(text("保存").font(tokens::UI_12).color(Color::WHITE)),
                )
                .child(
                    el()
                        .key("host-rename-cancel")
                        .grow(1.0)
                        .h(28.0)
                        .radius(8.0)
                        .border(0.5, t.border4)
                        .fill(t.bg2)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("取消改名")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| host_cancel_rename(s))
                        .child(text("取消").font(tokens::UI_12).color(t.text1)),
                ),
        )
}

fn flash_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    let (summary, tone) = crate::flash::banner_state(s)?;
    let (ink, fill, border) = match tone {
        crate::flash::BannerTone::Warn => (t.warn, t.warn.alpha(0.12), Color::srgb(0x7D581B)),
        crate::flash::BannerTone::Danger => (t.danger, t.danger.alpha(0.12), t.danger.alpha(0.4)),
        crate::flash::BannerTone::Muted => (t.text2, t.bg2, t.border1),
    };
    Some(
        row()
            .key("flash-banner")
            .w_full()
            .h(30.0)
            .fill(fill)
            .border_sides([0.0, 0.0, 0.5, 0.0], border)
            .pl(9.0)
            .pr(8.0)
            .gap(7.0)
            .items_center()
            .child(icons::dot(6.0, ink))
            .child(
                text(summary)
                    .key("flash-banner-text")
                    .font(tokens::UI_12_MED)
                    .color(ink)
                    .truncate(),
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
    let mut bar = row()
        .key("tabs")
        .w_full()
        .h(41.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(8.0)
        .pr(8.0)
        .pt(5.0)
        .gap(6.0);
    if !s.host_mode {
        return bar.child(fixture_tab(s, t));
    }
    if s.host_tabs.is_empty() {
        return bar.child(
            col()
                .key("tab-active")
                .h(30.0)
                .pt(1.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(0.5, t.border3)
                .child(
                    row()
                        .h(26.0)
                        .pl(11.0)
                        .pr(7.0)
                        .items_center()
                        .gap(6.0)
                        .child(icons::dot(6.0, t.text3))
                        .child(text("HOST").font(tokens::UI_12_STRONG).color(t.text3)),
                ),
        );
    }
    for id in &s.host_tabs {
        let session = host_session(s, id);
        let title = match session {
            Some(session) => {
                if session.path.is_empty() { session.title() } else { session.path.clone() }
            }
            None => id.clone(),
        };
        let dot = match session {
            Some(session) if session.online() => t.success,
            Some(session) if session.state == "error" => t.danger,
            Some(session) if session.presence == "suspended" => t.accent,
            Some(session) if session.session_type == "ssh" => t.accent,
            _ => t.warn,
        };
        let active = s.host_selected.as_deref() == Some(id.as_str());
        let id_click = id.clone();
        let id_close = id.clone();
        let mut tab = col()
            .key(format!("tab-{id}"))
            .h(30.0)
            .pt(1.0)
            .radius(8.0)
            .fill(if active { t.bg3 } else { Color::TRANSPARENT })
            .border(0.5, if active { t.border3 } else { Color::TRANSPARENT })
            .clip_corners([8.0, 8.0, 8.0, 8.0])
            .hover_fill(t.bg2)
            .focusable(true)
            .role("tab")
            .label(format!("会话 {title}"))
            .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                let _ = activate_host_session(s, &id_click);
            })
            .child(
                row()
                    .h(26.0)
                    .pl(11.0)
                    .pr(7.0)
                    .items_center()
                    .gap(6.0)
                    .child(icons::dot(6.0, dot))
                    .child(
                        text(truncate_tab_name(&title))
                            .font(tokens::UI_12_STRONG)
                            .color(if active { t.accent } else { t.text2 })
                            .max_w(96.0)
                            .max_lines(1),
                    )
                    .child(
                        el().key(format!("tab-close-{id}"))
                            .size(24.0, 24.0)
                            .radius(4.0)
                            .center()
                            .hover_fill(t.hover)
                            .focusable(true)
                            .role("button")
                            .label(format!("关闭会话 {title}"))
                            .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                                host_close_session(s, &id_close);
                            })
                            .child(icons::icon(icons::CLOSE, 11.0, if active { t.accent } else { t.text3 })),
                    ),
            );
        if active {
            tab = tab.child(el().w_full().h(2.0).fill(t.accent));
        }
        bar = bar.child(tab);
    }
    if s.host_selected.is_some() {
        bar = bar.child(el().grow(1.0)).child(
            el().key("host-rename-open")
                .h(26.0)
                .px(8.0)
                .radius(8.0)
                .center()
                .hover_fill(t.bg3)
                .focusable(true)
                .role("button")
                .label("重命名当前会话")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| host_open_rename(s))
                .child(text("改名").font(tokens::UI_12).color(t.text2)),
        );
    }
    bar
}

fn fixture_tab(s: &State, t: &tokens::Tokens) -> El {
    let (tab_label, tab_dot) = (
        "BENCH-SIMULATED".to_string(),
        if crate::flash::flashing_now(s) { t.accent } else { t.success },
    );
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
        .child(el().w_full().h(2.0).fill(t.accent))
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
        .pt(if crate::flash::flashing_now(s) { 1.0 } else { 0.0 })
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
    if s.serial.vt.is_some() && s.serial.vt==serial::target(s){
        let screen=s.serial.parser.screen();
        let mut pane=col().key("serial-vt").grow(1.).min_h(0.).fill(t.bg0).padding(8.).focusable(true).on_key(serial::key);
        let (rows,cols)=screen.size();
        let (y,x)=screen.cursor_position();
        pane=pane.child(text(format!("VT {cols}×{rows} · {} · 光标 {},{}",if screen.alternate_screen(){"ALT"}else{"主屏"},y+1,x+1)).font(tokens::UI_12).color(t.accent));
        for r in 0..rows {pane=pane.child(vt_row(screen,r,t));}
        return pane;
    }
    let hidden_above = s.first_visible;
    let visible = s.visible_count();
    let hidden_below = s
        .lines
        .len()
        .min(visible)
        .saturating_sub(s.last_visible.max(s.first_visible));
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
    let agent_color = t.agent;
    let agent_bg = t.agent.alpha(0.09);
    let term = s.search_term().to_string();
    let total_rows = s.total_rows();
    let visible = s.visible_count();
    let hex_view = s.hex_view;
    let revision = s.log_revision;
    let dark = s.dark;
    let copy_texts = s.copy_snapshot();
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
                        } else {
                            format!("log-extra-{i}").into()
                        }
                    },
                    move |s: &State, i| {
                        if i >= visible {
                            return row().key(format!("log-extra-{i}")).h(0.0);
                        }
                        let identity = s.lines.get(i).map_or(0, |line| line.identity);
                        let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                        let source = s.lines.get(i).map_or(LogSource::Serial, |line| line.source);
                        return memo(format!("log-row-{seq}"), (identity, hex_view, dark, &term), || {
                            let line = s.lines.get(i).map(|line| line.text.as_str()).unwrap_or("");
                            let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                            let display = if hex_view {
                                format_hex_bytes(line)
                            } else {
                                line.to_string()
                            };
                            let color = if hex_view {
                                accent_ink
                            } else if source == LogSource::Agent {
                                agent_color
                            } else {
                                text_color
                            };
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
                            let mut r = row()
                                .key(format!("log-row-{seq}"))
                                .w_full()
                                .h(27.0)
                                .pl(10.0)
                                .pr(10.0)
                                .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
                                .items_center()
                                .gap(5.0);
                            match source {
                                LogSource::Flash => {
                                    r = r.child(
                                        row()
                                            .h(18.0)
                                            .px(4.0)
                                            .radius(4.0)
                                            .fill(flash_tag_bg)
                                            .center()
                                            .child(text("烧录").font(tokens::MONO_12_STRONG18).color(flash_tag_ink)),
                                    );
                                }
                                LogSource::Agent => {
                                    r = r.fill(agent_bg).child(
                                        row()
                                            .h(18.0)
                                            .px(4.0)
                                            .radius(4.0)
                                            .fill(agent_bg)
                                            .center()
                                            .child(text("AI").font(tokens::MONO_12_STRONG18).color(agent_color)),
                                    );
                                }
                                _ => {}
                            }
                            r.child(label)
                        });
                    },
                )
                .virtual_rows_version((revision, visible))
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
    let flashing = crate::flash::flashing_now(s);
    let readonly = flashing || (s.host_mode && serial::target(s).is_none());
    let border = if s.send_focused && !readonly { 1.0 } else { 0.5 };
    let border_color = if s.send_focused && !readonly { t.accent } else { t.border4 };
    let send_bg = if readonly {
        if s.dark {
            Color::srgb(0x333B4B)
        } else {
            Color::srgb(0xD8E3FB)
        }
    } else {
        t.accent
    };
    let send_fg = if readonly { t.text2 } else { Color::WHITE };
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
                .opacity(if flashing { 0.7 } else { 1.0 })
                .on_edit(|s: &mut State| &mut s.send).on_submit(|s: &mut State,_|serial::send(s)),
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
        .child(tc_select("send-ending", ["CRLF","LF","CR","无"][s.serial.ending], t, readonly || s.send_mode==1))
        .child(tc_select("send-encoding", if s.serial.ascii {"ASCII"}else{"UTF-8"}, t, readonly || s.send_mode==1))
        .child(
            row()
                .key("send-button")
                .h(28.0)
                .px(8.0)
                .radius(8.0)
                .fill(send_bg)
                .center()
                .focusable(false)
                .disabled(readonly || !s.host_mode)
                .on_press(|s:&mut State,_:&mut rune::Tx|serial::send(s))
                .role("button")
                .label("发送")
                .help("发送到当前串口")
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
        .disabled(dimmed)
        .on_press(move |s:&mut State,_:&mut rune::Tx|if key=="send-ending"{s.serial.ending=(s.serial.ending+1)%4}else{s.serial.ascii=!s.serial.ascii})
        .role("button")
        .label(value)
        .help("点击切换")
        .child(text(value).font(tokens::UI_13).color(t.text1))
        .child(icons::tri_down(10.0, 6.0, t.text1));
    if dimmed { button.opacity(0.7) } else { button }
}

// ────────────────────────── 设置弹层 ──────────────────────────

// ────────────────────────── 历史 / 归档弹层（B6） ──────────────────────────

fn history_scrim(t: &tokens::Tokens) -> El {
    el()
        .key("history-scrim")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .backdrop_blur(2.0)
        .fill(t.scrim)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| crate::history::close(s))
}

fn history_button<F, K>(
    key: K,
    label: impl Into<String>,
    t: &tokens::Tokens,
    enabled: bool,
    action: F,
) -> El
where
    K: rune::IntoMemoKey,
    F: Fn(&mut State, &mut rune::Tx) + 'static,
{
    let label = label.into();
    el()
        .key(key)
        .h(22.0)
        .px(8.0)
        .radius(6.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .center()
        .hover_fill(t.hover)
        .focusable(enabled)
        .disabled(!enabled)
        .role("button")
        .label(label.clone())
        .on_press(action)
        .child(text(label).font(tokens::UI_11).color(t.text1))
}

fn history_note_text(message: String, color: Color, t: &tokens::Tokens) -> El {
    let _ = t;
    text(message).font(tokens::UI_11).color(color).max_lines(3)
}

/// 动态插入/移除的说明行必须带 key，避免 Rune 把后续兄弟节点的状态错位复用。
fn history_note(key: String, message: String, color: Color, t: &tokens::Tokens) -> El {
    history_note_text(message, color, t).key(key)
}

fn settings_summary(settings: &crate::history::LogSettings) -> String {
    let retention = settings
        .retention_days
        .map(|days| format!("{days:.0} 天"))
        .unwrap_or_else(|| "-".to_string());
    let fsync = settings
        .fsync_interval_ms
        .map(|ms| format!("{ms:.0}ms"))
        .unwrap_or_else(|| "-".to_string());
    let max_project = settings
        .max_project_bytes
        .map(|bytes| crate::history::format_bytes(bytes.max(0.0) as u64))
        .unwrap_or_else(|| "-".to_string());
    let compress = settings
        .compress_on_close
        .map(|flag| if flag { "开" } else { "关" })
        .unwrap_or("-");
    let prune = settings
        .prune_interval_ms
        .map(|ms| format!("{ms:.0}ms"))
        .unwrap_or_else(|| "-".to_string());
    format!("保留 {retention} · fsync {fsync} · 项目上限 {max_project} · 关闭压缩 {compress} · prune {prune}")
}

fn history_dialog(s: &State, t: &tokens::Tokens) -> El {
    let project = s
        .history
        .project_key
        .clone()
        .unwrap_or_else(|| "全部/未分类".to_string());
    let settings_line = match s.history.settings.as_ref() {
        Some(settings) => settings_summary(settings),
        None => "logs.settings 读取中…".to_string(),
    };
    let settings_color = if s.history.settings_error.is_some() { t.danger } else { t.text3 };
    let sessions = s.history.sessions.clone();
    let selected_session = s.history.selected_session.clone();
    let ssh_sessions: Vec<(String, String)> = s
        .host_sessions
        .iter()
        .filter(|session| session.session_type == "ssh")
        .map(|session| (session.id.clone(), session.name.clone()))
        .collect();
    let references = crate::observe::archive_references(&s.observe);

    let mut left = col()
        .key("history-left")
        .w(330.0)
        .h_full()
        .min_h(0.0)
        .gap(6.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(
            row()
                .key("history-left-head")
                .w_full()
                .items_center()
                .gap(6.0)
                .child(text("日志会话（logs.sessions）").font(tokens::UI_12_STRONG).color(t.text1))
                .child(el().grow(1.0))
                .child(history_button(
                    "history-refresh-left",
                    "刷新",
                    t,
                    true,
                    |s: &mut State, _tx: &mut rune::Tx| {
                        crate::history::refresh_sessions(s);
                        crate::history::refresh_settings(s);
                    },
                )),
        )
        .child(history_note(
            "history-settings-line".to_string(),
            settings_line,
            settings_color,
            t,
        ));
    if let Some(error) = s.history.settings_error.as_ref() {
        left = left.child(history_note("history-settings-error".to_string(), format!("设置读取失败：{error}"), t.danger, t));
    }
    if let Some(error) = s.history.error.as_ref() {
        left = left.child(history_note("history-sessions-error".to_string(), format!("会话列表失败：{error}"), t.danger, t));
    }
    if sessions.is_empty() {
        left = left.child(history_note(
            "history-sessions-empty".to_string(),
            if s.history.sessions_loaded {
                "没有可读日志会话（Host 归档为空）".to_string()
            } else {
                "读取日志会话列表…".to_string()
            },
            t.text3,
            t,
        ));
    }
    for session in &sessions {
        let selected = selected_session.as_deref() == Some(session.session_id.as_str());
        let sid = session.session_id.clone();
        let dir = session.directory_name.clone();
        let name = session.session_id.clone();
        let row_key = format!("history-session-{}", session.session_id);
        let detail = format!(
            "{} · {} · {} · {} · {}",
            session.session_id,
            if session.path.is_empty() { "-" } else { &session.path },
            crate::history::format_time(session.created_at),
            crate::history::format_bytes(session.bytes),
            if session.file_kind.is_empty() { "-" } else { &session.file_kind }
        );
        left = left.child(
            row()
                .key(row_key)
                .w_full()
                .min_h(30.0)
                .px(8.0)
                .py(3.0)
                .gap(6.0)
                .items_center()
                .radius(6.0)
                .fill(if selected { t.accent_soft } else { t.bg2 })
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(format!("读取日志会话 {}", session.session_id))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    crate::history::read_session(s, &sid, &dir, &name);
                })
                .child(icons::icon(icons::HISTORY, 13.0, t.accent))
                .child(
                    text(detail)
                        .font(tokens::MONO_11)
                        .color(if selected { t.text1 } else { t.text2 })
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    if let Some(error) = s.history.read_error.as_ref() {
        left = left.child(history_note("history-read-error".to_string(), format!("日志读取失败：{error}"), t.danger, t));
    }
    left = left.child(
        row()
            .key("history-prune-row")
            .w_full()
            .items_center()
            .gap(6.0)
            .child(history_button("history-prune-dry", "prune 预演", t, true, |s: &mut State, _tx: &mut rune::Tx| {
                crate::history::prune(s, true)
            }))
            .child(history_button("history-prune-run", "prune 执行", t, true, |s: &mut State, _tx: &mut rune::Tx| {
                crate::history::prune(s, false)
            }))
            .child(
                text("仅经 Host 动作；窗口不删文件")
                    .font(tokens::UI_11)
                    .color(t.text3),
            ),
    );
    if let Some(notice) = s.history.prune_notice.as_ref() {
        left = left.child(history_note("history-prune-notice".to_string(), notice.clone(), t.text2, t));
    }
    left = left.child(
        row()
            .key("history-ssh-head")
            .w_full()
            .items_center()
            .gap(6.0)
            .child(text("SSH 终端归档（ssh.archive.get/now）").font(tokens::UI_12_STRONG).color(t.text1)),
    );
    if ssh_sessions.is_empty() {
        left = left.child(history_note(
            "history-ssh-empty".to_string(),
            "当前没有 SSH 会话；归档读取仍可查看 Host 已存归档。".to_string(),
            t.text3,
            t,
        ));
    }
    for (id, name) in &ssh_sessions {
        let get_id = id.clone();
        let now_id = id.clone();
        left = left.child(
            row()
                .key(format!("history-ssh-{id}"))
                .w_full()
                .min_h(26.0)
                .items_center()
                .gap(4.0)
                .child(
                    text(format!("{name} · {id}"))
                        .font(tokens::MONO_11)
                        .color(t.text2)
                        .grow(1.0)
                        .max_lines(1)
                        .truncate(),
                )
                .child(history_button(
                    format!("history-archive-get-{id}"),
                    "读归档",
                    t,
                    true,
                    move |s: &mut State, _tx: &mut rune::Tx| {
                        crate::history::archive_get(s, &get_id);
                    },
                ))
                .child(history_button(
                    format!("history-archive-now-{id}"),
                    "立即归档",
                    t,
                    true,
                    move |s: &mut State, _tx: &mut rune::Tx| {
                        crate::history::archive_now(s, &now_id);
                    },
                )),
        );
    }
    if let Some(error) = s.history.archive_error.as_ref() {
        left = left.child(history_note("history-archive-error".to_string(), format!("归档读取失败：{error}"), t.danger, t));
    }
    if let Some(notice) = s.history.archive_now_notice.as_ref() {
        left = left.child(history_note("history-archive-now-notice".to_string(), notice.clone(), t.text2, t));
    }
    if let Some(archive) = s.history.archive.as_ref() {
        left = left.child(history_note(
            "history-archive-note".to_string(),
            format!(
                "归档 {} · {}@{}:{} · 行 {} · 输入 {} · 创建 {}",
                archive.session_id,
                archive.user,
                archive.host,
                archive.port,
                archive.lines.len(),
                archive.input_count,
                crate::history::format_time(archive.created_at)
            ),
            t.success_ink,
            t,
        ));
    }
    left = left.child(
        row()
            .key("history-debug-head")
            .w_full()
            .items_center()
            .gap(6.0)
            .child(text("Debug 只读引用（本窗口）").font(tokens::UI_12_STRONG).color(t.text1)),
    );
    left = left.child(history_note(
        "history-debug-note".to_string(),
        "归档只承诺持久引用；正文是否可读取决于 Host 快照。引用失效时保留 operationId/快照标识并显示正文不可用。".to_string(),
        t.text3,
        t,
    ));
    if references.is_empty() {
        left = left.child(history_note(
            "history-debug-empty".to_string(),
            "尚无调试引用（Agent 未发起时为空；窗口不主动发起 debug.*）".to_string(),
            t.text3,
            t,
        ));
    }
    for reference in references.iter().take(12) {
        let status = crate::observe::reference_status_text(reference);
        let label = format!(
            "op={} · snap={} · {} · {}",
            reference.operation_id.as_deref().unwrap_or("-"),
            reference.snapshot_id.as_deref().unwrap_or("-"),
            if reference.action.is_empty() { "-" } else { &reference.action },
            status
        );
        left = left.child(history_note(
            format!(
                "history-ref-{}",
                crate::observe::record_key_slug(&format!(
                    "{}|{}",
                    reference.operation_id.as_deref().unwrap_or("-"),
                    reference.snapshot_id.as_deref().unwrap_or("-")
                ))
            ),
            label,
            if reference.body_available { t.success_ink } else { t.warn_ink },
            t,
        ));
    }

    let right = history_viewer(s, t);
    col()
        .key("history-dialog")
        .absolute(210.0, 56.0)
        .w(860.0)
        .h(700.0)
        .radius(20.0)
        .fill(t.bg2)
        .border(0.5, t.border3)
        .box_shadow(Shadow { x: 0.0, y: 8.0, blur: 24.0, spread: 0.0, color: Color::srgba(0x00000059), inset: false })
        .px(14.0)
        .py(12.0)
        .gap(10.0)
        .child(
            row()
                .key("history-head")
                .w_full()
                .h(30.0)
                .items_center()
                .gap(8.0)
                .child(icons::icon(icons::HISTORY, 16.0, t.text2))
                .child(text("历史与归档").font(tokens::UI_16_MED).color(t.text1))
                .child(text(format!("项目：{project}")).font(tokens::UI_11).color(t.text3))
                .child(el().grow(1.0))
                .child(history_button("history-refresh", "刷新", t, true, |s: &mut State, _tx: &mut rune::Tx| {
                    crate::history::refresh_sessions(s);
                    crate::history::refresh_settings(s);
                }))
                .child(
                    el()
                        .key("history-close")
                        .size(26.0, 26.0)
                        .radius(6.0)
                        .center()
                        .hover_fill(t.hover)
                        .focusable(true)
                        .role("button")
                        .label("关闭历史")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| crate::history::close(s))
                        .child(icons::icon(icons::CLOSE, 13.0, t.text2)),
                ),
        )
        .child(
            row()
                .key("history-body")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .gap(12.0)
                .child(left)
                .child(right),
        )
        .child(
            text("只读历史查看：不连接串口/探针/OpenOCD，不写日志文件；prune 仅在点击后经 Host 动作执行。")
                .font(tokens::UI_11)
                .color(t.text3),
        )
}

fn history_viewer(s: &State, t: &tokens::Tokens) -> El {
    let mut right = col()
        .key("history-viewer")
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .min_h(0.0)
        .gap(6.0);
    let archive_session = s.history.archive_session.clone();
    let selected = s.history.selected_session.clone();
    let archive = s.history.archive.as_ref();
    if let Some(archive) = archive {
        right = right.child(
            row()
                .key("history-archive-head")
                .w_full()
                .items_center()
                .gap(6.0)
                .child(
                    text(format!(
                        "SSH 归档 · {} · {}@{}:{} · {}×{}",
                        archive.name,
                        archive.user,
                        archive.host,
                        archive.port,
                        archive.cols,
                        archive.rows
                    ))
                    .font(tokens::UI_12_STRONG)
                    .color(t.text1)
                    .grow(1.0)
                    .max_lines(1)
                    .truncate(),
                )
                .child(history_button(
                    "history-archive-refresh",
                    "重新读取",
                    t,
                    true,
                    move |s: &mut State, _tx: &mut rune::Tx| {
                        if let Some(id) = s.history.archive_session.clone() {
                            crate::history::archive_get(s, &id);
                        }
                    },
                )),
        );
        right = right.child(
            history_note_text(
                format!(
                    "创建 {} · 关闭 {} · 行 {} · 输入事件 {} · 归档只保留引用，正文由 Host 归档决定",
                    crate::history::format_time(archive.created_at),
                    crate::history::format_time(archive.closed_at),
                    archive.lines.len(),
                    archive.input_count
                ),
                t.text3,
                t,
            )
            .key("history-archive-meta"),
        );
        let mut lines = col().key("history-archive-lines").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false });
        for (index, line) in archive.lines.iter().take(1200).enumerate() {
            lines = lines.child(
                text(line.clone())
                    .key(format!("history-archive-line-{index}"))
                    .font(tokens::MONO_11)
                    .color(t.text1)
                    .selectable(true),
            );
        }
        if archive.lines.len() > 1200 {
            lines = lines.child(
                history_note_text(
                    format!("仅显示前 1200 行（共 {} 行）", archive.lines.len()),
                    t.text3,
                    t,
                )
                .key("history-archive-more"),
            );
        }
        return right.child(lines);
    }
    let Some(session_id) = selected else {
        return right
            .child(
                history_note_text(
                    if archive_session.is_some() {
                        "正在读取 SSH 归档…".to_string()
                    } else {
                        "从左侧选择日志会话或 SSH 归档。打开查看器不触碰硬件。".to_string()
                    },
                    t.text3,
                    t,
                )
                .key("history-viewer-empty"),
            );
    };
    let name = s
        .history
        .selected_name
        .clone()
        .unwrap_or_else(|| session_id.clone());
    let directory = s.history.selected_directory.clone();
    let reread_id = session_id.clone();
    let reread_dir = directory.clone().unwrap_or_default();
    let reread_name = name.clone();
    right = right.child(
        row()
            .key("history-log-head")
            .w_full()
            .items_center()
            .gap(6.0)
            .child(
                text(format!("日志 · {name}"))
                    .font(tokens::UI_12_STRONG)
                    .color(t.text1)
                    .grow(1.0)
                    .max_lines(1),
            )
            .child(history_button(
                "history-read-more",
                "继续读取",
                t,
                !s.history.eof && !s.history.read_pending,
                |s: &mut State, _tx: &mut rune::Tx| crate::history::read_more(s),
            ))
            .child(history_button(
                "history-reread",
                "从头读取",
                t,
                !s.history.read_pending,
                move |s: &mut State, _tx: &mut rune::Tx| {
                    crate::history::read_session(s, &reread_id, &reread_dir, &reread_name);
                },
            )),
    );
    right = right.child(
        history_note_text(
            format!(
                "已读 {} 行 · offset {} · eof={} · badLines={}{}",
                s.history.lines.len(),
                s.history.next_offset,
                s.history.eof,
                s.history.bad_lines,
                if s.history.read_pending { " · 读取中…" } else { "" }
            ),
            t.text3,
            t,
        )
        .key("history-log-meta"),
    );
    if let Some(error) = s.history.read_error.as_ref() {
        right = right.child(
            history_note_text(format!("读取失败：{error}"), t.danger, t)
                .key("history-log-error"),
        );
    }
    if s.history.lines.is_empty() {
        right = right.child(
            history_note_text(
                if s.history.read_pending {
                    "读取日志页…".to_string()
                } else {
                    "该页没有可显示的行。".to_string()
                },
                t.text3,
                t,
            )
            .key("history-log-empty"),
        );
    }
    let mut lines = col().key("history-log-lines").w_full().grow(1.0).min_h(0.0).scroll(ScrollSpec { stick_bottom: false });
    for (index, line) in s.history.lines.iter().take(1600).enumerate() {
        let color = match line.s.as_str() {
            "rx" => t.success_ink,
            "tx" => t.accent_ink,
            "flash" => t.warn_ink,
            _ => t.text3,
        };
        let text_line = format!(
            "[{}] {} {}",
            crate::history::format_time(line.t),
            line.s,
            line.x.trim_end_matches('\n')
        );
        lines = lines.child(
            text(text_line)
                .key(format!("history-line-{index}"))
                .font(tokens::MONO_11)
                .color(color)
                .max_lines(1)
                .selectable(true),
        );
    }
    if s.history.lines.len() > 1600 {
        lines = lines.child(
            history_note_text(
                format!("仅显示前 1600 行（已读 {} 行）", s.history.lines.len()),
                t.text3,
                t,
            )
            .key("history-log-more"),
        );
    }
    right.child(lines)
}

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

fn flash_button(t: &tokens::Tokens, key: &'static str, title: &'static str, f: fn(&mut State)) -> El {
    row()
        .key(key)
        .h(26.)
        .px(9.)
        .radius(7.)
        .center()
        .fill(t.bg3)
        .hover_fill(t.hover)
        .role("button")
        .label(title)
        .on_press(move |s: &mut State, _: &mut rune::Tx| f(s))
        .child(text(title).font(tokens::UI_12).color(t.text1))
}

/// B5 烧录面板：计划/校验/确认、取消（安全点）、结果与有界输出摘要。
/// 进度不合成百分比：只展示 Host 真实会话 presence、日志流里的烧录/工作流来源行计数与结果回包。
fn flash_panel(s: &State, t: &tokens::Tokens) -> El {
    let p = &s.flash;
    let busy = p.busy();
    let field = |edit: &TextEdit, key: &'static str, hint: &'static str, width: Option<f32>| {
        let mut input = text_input(edit, tokens::MONO_12)
            .key(key)
            .h(26.)
            .px(6.)
            .pt(4.)
            .radius(6.)
            .fill(t.bg3)
            .color(t.text1)
            .placeholder(hint, t.text3);
        if let Some(w) = width {
            input = input.w(w);
        } else {
            input = input.grow(1.0);
        }
        input
    };
    let form = row()
        .key("flash-form")
        .w_full()
        .items_center()
        .gap(6.)
        .child(text("烧录").font(tokens::UI_12_MED).color(t.text1))
        .child(
            field(&p.firmware, "flash-firmware", "固件路径（如 firmware/ok.bin）", None).on_edit(
                |s: &mut State| {
                    s.flash.invalidate_plan();
                    &mut s.flash.firmware
                },
            ),
        )
        .child(
            field(&p.offset, "flash-offset", "偏移 0x10000", Some(110.)).on_edit(|s: &mut State| {
                s.flash.invalidate_plan();
                &mut s.flash.offset
            }),
        )
        .child(
            field(&p.chip, "flash-chip", "期望芯片（可选）", Some(120.)).on_edit(|s: &mut State| {
                s.flash.invalidate_plan();
                &mut s.flash.chip
            }),
        )
        .child(
            field(&p.baud, "flash-baud", "波特率", Some(78.)).on_edit(|s: &mut State| {
                s.flash.invalidate_plan();
                &mut s.flash.baud
            }),
        )
        .child(
            row()
                .key("flash-verify")
                .h(26.)
                .px(6.)
                .gap(4.)
                .radius(6.)
                .items_center()
                .hover_fill(t.hover)
                .role("checkbox")
                .label("校验")
                .on_press(|s: &mut State, _: &mut rune::Tx| crate::flash::toggle_verify(s))
                .child(checkbox(p.verify, 14.0, t))
                .child(text("校验").font(tokens::UI_12).color(t.text1)),
        );
    let can_cancel = busy && p.in_flight_action() == Some("flash") && !p.cancel_requested();
    let actions = row()
        .key("flash-actions")
        .w_full()
        .items_center()
        .gap(6.)
        .child(flash_button(t, "flash-plan", "生成计划", crate::flash::plan).disabled(busy))
        .child(
            flash_button(t, "flash-start", "确认烧录", crate::flash::start)
                .disabled(busy || !p.plan_matches()),
        )
        .child(flash_button(t, "flash-cancel", "取消烧录", crate::flash::cancel).disabled(!can_cancel))
        .child(
            text(crate::flash::status_line(s))
                .key("flash-status")
                .font(tokens::UI_12)
                .color(t.text2)
                .truncate(),
        );
    let mut panel = col()
        .key("flash-panel")
        .w_full()
        .fill(t.bg1)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .px(10.)
        .pt(6.)
        .pb(7.)
        .gap(4.)
        .child(form)
        .child(actions);
    if !p.note.is_empty() {
        panel = panel.child(
            row()
                .key("flash-note-row")
                .w_full()
                .h(18.0)
                .items_center()
                .child(
                    text(p.note.clone())
                        .key("flash-note")
                        .font(tokens::UI_12)
                        .color(t.warn_ink)
                        .max_lines(1),
                ),
        );
    }
    if let Some(plan) = &p.plan {
        if p.plan_matches() {
            for (i, line) in crate::flash::plan_lines(plan).into_iter().enumerate() {
                panel = panel.child(
                    row()
                        .key(format!("flash-plan-row-{i}"))
                        .w_full()
                        .h(18.0)
                        .items_center()
                        .child(
                            text(line)
                                .key(format!("flash-plan-line-{i}"))
                                .font(tokens::MONO_11)
                                .color(t.text2)
                                .selectable(true)
                                .max_lines(1),
                        ),
                );
            }
        }
    }
    if let Some(outcome) = &p.outcome {
        let color = if outcome.ok {
            if outcome.cancel_not_honored {
                t.warn_ink
            } else {
                t.success_ink
            }
        } else if outcome.cancelled {
            t.warn_ink
        } else {
            t.danger
        };
        for (i, line) in crate::flash::result_lines(outcome).into_iter().enumerate() {
            panel = panel.child(
                row()
                    .key(format!("flash-result-row-{i}"))
                    .w_full()
                    .h(18.0)
                    .items_center()
                    .child(
                        text(line)
                            .key(format!("flash-result-line-{i}"))
                            .font(tokens::MONO_11)
                            .color(color)
                            .selectable(true)
                            .max_lines(1),
                    ),
            );
        }
    }
    panel
}

fn serial_tools(s: &State, t: &tokens::Tokens) -> El {
    use serial::Op;
    let bar = row()
        .key("serial-tools")
        .w_full()
        .h(38.)
        .items_center()
        .px(10.)
        .gap(6.)
        .fill(t.bg1);
    let button = |id: &'static str, label: &'static str, f: fn(&mut State)| {
        row()
            .key(id)
            .h(26.)
            .px(9.)
            .radius(7.)
            .fill(t.bg3)
            .hover_fill(t.hover)
            .center()
            .role("button")
            .label(label)
            .on_press(move |s: &mut State, _: &mut rune::Tx| f(s))
            .child(text(label).font(tokens::UI_12).color(t.text1))
    };
    if s.serial.opening {
        return bar.child(button("ssh-new","SSH",|s|s.ssh.form=true))
            .child(text("串口").font(tokens::UI_12).color(t.text2))
            .child(
                text_input(&s.serial.path, tokens::MONO_12)
                    .key("serial-path")
                    .w(180.)
                    .h(26.)
                    .fill(t.bg3)
                    .color(t.text1)
                    .on_edit(|s: &mut State| &mut s.serial.path),
            )
            .child(text("波特率").font(tokens::UI_12).color(t.text2))
            .child(
                text_input(&s.serial.baud, tokens::MONO_12)
                    .key("serial-baud")
                    .w(90.)
                    .h(26.)
                    .fill(t.bg3)
                    .color(t.text1)
                    .on_edit(|s: &mut State| &mut s.serial.baud),
            )
            .child(button("serial-open", "连接", serial::open))
            .child(button("serial-cancel", "取消", |s| {
                s.serial.opening = false
            }));
    }
    let mut bar = bar
        .child(button(
            "serial-toggle",
            if s.serial.vt.is_some() {
                "日志"
            } else {
                "VT 终端"
            },
            serial::toggle,
        ))
        .child(button("serial-read", "读取", |s| {
            serial::request(s, Op::Read)
        }))
        .child(button("serial-snapshot", "快照", |s| {
            serial::request(s, Op::Snapshot)
        }))
        .child(button("serial-wait", "等待状态", |s| {
            serial::request(s, Op::Wait)
        }))
        .child(button(
            "serial-flash",
            if s.flash.open {
                "收起烧录"
            } else {
                "烧录"
            },
            crate::flash::toggle,
        ));
    if s.serial.vt.is_some() {
        bar = bar.child(button("serial-size", "切换尺寸", |s| {
            let screen = s.serial.parser.screen_mut();
            if screen.size().1 == 80 {
                screen.set_size(30, 100)
            } else {
                screen.set_size(24, 80)
            }
        }));
    }
    bar.child(
        text(s.serial.note.clone())
            .font(tokens::UI_12)
            .color(t.text2),
    )
}

fn vt_color(c: vt100::Color, default: Color) -> Color {
    let rgb = match c {
        vt100::Color::Default => return default,
        vt100::Color::Rgb(r, g, b) => u32::from_be_bytes([0, r, g, b]),
        vt100::Color::Idx(n @ 0..=15) => [
            0x151820, 0xcc4747, 0x249457, 0xb18c27, 0x5077d0, 0xa653b0, 0x308d9f, 0xbfc3cc,
            0x747c88, 0xff6666, 0x4ed780, 0xffdf61, 0x669eff, 0xee88ff, 0x56d9e7, 0xffffff,
        ][n as usize],
        vt100::Color::Idx(n @ 16..=231) => {
            let v = n - 16;
            let component = |i: u8| [0, 95, 135, 175, 215, 255][i as usize];
            u32::from_be_bytes([0, component(v / 36), component(v / 6 % 6), component(v % 6)])
        }
        vt100::Color::Idx(n) => u32::from(8 + (n - 232) * 10) * 0x010101,
    };
    Color::srgb(rgb)
}

// Group adjacent cells by style. Width comes from terminal columns, including CJK continuations.
fn vt_row(screen: &vt100::Screen, r: u16, t: &tokens::Tokens) -> El {
    let mut line = row().h(16.);
    let cols = screen.size().1;
    let style = |x| {
        let cell = screen.cell(r, x).unwrap();
        (
            cell.fgcolor(),
            cell.bgcolor(),
            cell.bold(),
            cell.inverse() ^ (!screen.hide_cursor() && screen.cursor_position() == (r, x)),
        )
    };
    let mut x = 0;
    while x < cols {
        let start = x;
        let attr = style(x);
        let mut run = String::new();
        while x < cols && style(x) == attr {
            let c = screen.cell(r, x).unwrap();
            if !c.is_wide_continuation() {
                run.push_str(if c.contents().is_empty() {
                    " "
                } else {
                    c.contents()
                });
            }
            x += 1;
        }
        let mut fg = vt_color(attr.0, t.text1);
        let mut bg = vt_color(attr.1, t.bg0);
        if attr.3 {
            std::mem::swap(&mut fg, &mut bg);
        }
        line = line.child(
            row().w(f32::from(x - start) * 7.25).h(16.).fill(bg).child(
                text(run)
                    .font(if attr.2 {
                        tokens::MONO_12_MED
                    } else {
                        tokens::MONO_12
                    })
                    .color(fg),
            ),
        );
    }
    line
}

fn ssh_button(t: &tokens::Tokens, key: &'static str, title: &'static str, f: fn(&mut State)) -> El {
    row()
        .key(key)
        .h(28.)
        .px(9.)
        .radius(7.)
        .center()
        .fill(t.bg3)
        .hover_fill(t.hover)
        .role("button")
        .label(title)
        .on_press(move |s: &mut State, _: &mut rune::Tx| f(s))
        .child(text(title).font(tokens::UI_12).color(t.text1))
}
fn ssh_form(s: &State, t: &tokens::Tokens) -> El {
    use ssh::Op;
    let p = &s.ssh;
    let field = |edit: &TextEdit, key: &'static str, hint: &'static str, width: f32| {
        text_input(edit, tokens::MONO_12)
            .key(key)
            .w(width)
            .h(28.)
            .px(6.)
            .pt(4.)
            .radius(6.)
            .fill(t.bg3)
            .color(t.text1)
            .placeholder(hint, t.text3)
    };
    let mut form = row()
        .items_center()
        .gap(6.)
        .h(36.)
        .child(text("SSH").font(tokens::UI_13).color(t.text1))
        .child(ssh_button(
            t,
            "ssh-mode",
            if p.managed {
                "安装托管密钥"
            } else {
                "已有档案"
            },
            |s| {
                s.ssh.managed = !s.ssh.managed;
                s.ssh.password = TextEdit::new("").secure();
            },
        ));
    if p.managed {
        form = form
            .child(
                field(&p.host, "ssh-host", "主机", 135.).on_edit(|s: &mut State| &mut s.ssh.host),
            )
            .child(field(&p.port, "ssh-port", "端口", 60.).on_edit(|s: &mut State| &mut s.ssh.port))
            .child(field(&p.user, "ssh-user", "用户", 96.).on_edit(|s: &mut State| &mut s.ssh.user))
            .child(
                field(&p.password, "ssh-password", "首次安装密码", 130.)
                    .secure()
                    .on_edit(|s: &mut State| &mut s.ssh.password),
            );
    } else {
        form = form
            .child(
                field(&p.profile, "ssh-profile", "档案 ID", 205.)
                    .on_edit(|s: &mut State| &mut s.ssh.profile),
            )
            .child(ssh_button(t, "ssh-profiles", "列出档案", |s| {
                ssh::request(s, Op::Profiles)
            }))
            .child(ssh_button(t, "ssh-changes", "主机密钥变更", |s| {
                ssh::request(s, Op::Changes)
            }));
    }
    col()
        .fill(t.bg1)
        .px(10.)
        .child(
            form.child(ssh_button(
                t,
                "ssh-open",
                if p.managed {
                    "安装并连接"
                } else {
                    "连接"
                },
                ssh::open,
            ))
            .child(ssh_button(t, "ssh-cancel", "取消", |s| {
                s.ssh.form = false;
                s.serial.opening = false;
                s.ssh.password = TextEdit::new("").secure();
            })),
        )
        .child(text(p.note.clone()).font(tokens::UI_12).color(t.text2))
}
fn ssh_terminal(s: &State, t: &tokens::Tokens) -> El {
    use ssh::Op;
    let p = &s.ssh;
    let screen = p.parser.screen();
    let (rows, cols) = screen.size();
    let tools = row()
        .gap(5.)
        .items_center()
        .h(38.)
        .child(
            text(format!(
                "SSH · {cols}×{rows} {} · {} · 排队 {}",
                if screen.alternate_screen() { "ALT" } else { "" },
                p.owner,
                p.waiting
            ))
            .font(tokens::UI_12)
            .color(t.accent),
        )
        .child(ssh_button(t, "ssh-interrupt", "中断", |s| {
            ssh::request(s, Op::Interrupt)
        }))
        .child(ssh_button(t, "ssh-resize", "尺寸", |s| {
            let op = if s.ssh.parser.screen().size().1 == 80 {
                Op::Resize(100, 30)
            } else {
                Op::Resize(80, 24)
            };
            ssh::request(s, op)
        }))
        .child(ssh_button(t, "ssh-snapshot", "快照", |s| {
            ssh::request(s, Op::Snapshot)
        }))
        .child(ssh_button(t, "ssh-read", "记录", |s| {
            ssh::request(s, Op::Read)
        }))
        .child(ssh_button(t, "ssh-wait", "等待", |s| {
            ssh::request(s, Op::Wait)
        }))
        .child(ssh_button(t, "ssh-guard", "命令守卫", |s| {
            ssh::request(s, Op::Guard)
        }));
    let mut pane = col()
        .key("ssh-vt")
        .focusable(true)
        .on_key(ssh::key)
        .grow(1.)
        .min_h(0.)
        .fill(t.bg0);
    for r in 0..rows.min(60) {
        pane = pane.child(vt_row(screen, r, t));
    }
    let input = row()
        .items_center()
        .gap(6.)
        .h(40.)
        .child(
            text_input(&p.input, tokens::MONO_12)
                .key("ssh-input")
                .grow(1.)
                .h(28.)
                .fill(t.bg3)
                .radius(7.)
                .px(6.)
                .pt(4.)
                .color(t.text1)
                .placeholder("手动输入 · Enter 发送", t.text3)
                .read_only(!p.connected)
                .on_edit(|s: &mut State| &mut s.ssh.input)
                .on_submit(|s: &mut State, _| ssh::submit(s, false)),
        )
        .child(
            ssh_button(t, "ssh-send", "手动发送", |s| ssh::submit(s, false)).disabled(!p.connected),
        )
        .child(
            ssh_button(t, "ssh-exec", "受守卫执行", |s| ssh::submit(s, true))
                .disabled(!p.connected),
        );
    col()
        .grow(1.)
        .min_w(0.)
        .min_h(0.)
        .px(10.)
        .child(tools)
        .child(pane)
        .child(text(p.note.clone()).font(tokens::UI_12).color(t.text2))
        .child(input)
}
