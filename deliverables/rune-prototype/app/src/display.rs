//! 展示层（R4 Standards 2 拆分）：Rune 原生控件/图标/树/日志视口/弹层/抽屉
//! 的视图构建。只读取模型状态，不改行为与视觉（纯结构移动）。
use super::*;
use crate::SessionBuffer;
use crate::host_adapter::{
    activate_host_session, debug_confirm_accept, debug_confirm_cancel, debug_confirm_open,
    debug_dismiss_handoff, debug_request, debug_request_run_to_breakpoint, debug_request_step,
    debug_request_temp_breakpoint, host_cancel_rename, host_close_session, host_submit_rename,
    host_toggle_split, select_host_session,
};
use crate::log_model::{
    format_hex_bytes, format_host_time, format_rate, truncate_tab_name, with_commas, LogSource,
};
use crate::rows::{
    build_content, build_highlights, build_spans, highlight_ranges, main_content_key,
    split_content_key, ContentKey, RowContent, RowEntry, RowFont, RowKey, RowLineKey, RowScope,
    VtRowKey,
};
use std::ops::Range;
use std::rc::Rc;

use rune::{
    Align, Color, Cursor, Curve, Cx, Easing, El, GrowthSpec, OverscrollBehavior, ScrollSpec, Shadow, Side,
    Span, TextEdit, WheelEvent, col, el, memo, rich, row, text, text_input,
};

use crate::Scene;
use crate::vt::{VtColor, VtSnapshot};

pub(crate) fn view(s: &State, cx: &mut Cx<State>) -> El {
    // R3 61：跟随系统 = 读系统偏好（`cx.system_dark()` 是 `prefers-color-scheme` 的 Rune 等价）。
    crate::theme::set_system_dark(cx.system_dark());
    // 布局持久化：记录当前窗口尺寸（view 只有 &State，用 Cell 回写，poll 防抖落盘）。
    let window_size = cx.window_size();
    if window_size.0.is_finite() && window_size.1.is_finite() && window_size.0 > 0.0 && window_size.1 > 0.0 {
        s.layout_window.set(window_size);
    }
    let dark = crate::theme::is_dark(s);
    let t = if dark { tokens::dark() } else { tokens::light() };
    // P2：主题切换时仅清理依赖主题的已构建行元素（主副栏/终端共用）。
    s.begin_render_frame(dark);
    // R3 63：旧 window.html:210 :focus-visible = 2px solid --sh-focus；按钮 offset 1（251,268,306）。
    // Rune 的 focus_ring 只在键盘焦点画（等价 :focus-visible），默认 offset 1 覆盖按钮。
    // 旧 panel-css.js:105-108 的面板 2px primary 60% = accent 60%（panel_focus 见下）。
    let _panel_focus = t.accent.alpha(0.6);
    cx.foreground(t.text1);
    cx.focus_ring(2.0, 1.0, t.focus);
    // R1-NEW-01：旧版 Electron titleBarOverlay（shell/main.mjs:115-124）：底色=侧栏色（顶栏已铺），
    // symbolColor=--sh-text-2、高度=titlebar 40 - 1 = 39（不盖顶栏底部发丝线）。Rune 的 caption
    // buttons 默认黑/白，这里按旧版把符号色与高度设到同一值。
    cx.caption_color(t.text2);
    cx.titlebar_height(39.0);
    // R1 F6：旧 panel-css.js:104 button { cursor:pointer } 与各禁用 not-allowed 的全局默认。
    cx.press_cursor(Cursor::Pointer);
    cx.disabled_cursor(Cursor::NotAllowed);
    let trailing = cx.chrome_insets().trailing.max(138.0);
    let win_w = cx.window_size().0;
    let win_h = cx.window_size().1;
    let narrow = crate::persistent::is_narrow(win_w);
    let mut body = row()
        .key("body")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        // R1 item 3：`.sh-main` 铺侧栏底色，内容区左上 16px 圆角缺口露出侧栏色。
        .fill(t.sidebar);
    if !narrow {
        body = body.child(sidebar(s, &t, win_h, s.sidebar_open, s.sidebar_width, !s.sidebar_resizing));
    }
    body = body.child(content(s, &t));
    let mut root = col()
        .key("window")
        .w_full()
        .h_full()
        .fill(t.bg0)
        .child(topbar(s, &t, trailing, narrow))
        .child(body);
    // PR-3 窄窗抽屉：覆盖主区，不挤压内容；点遮罩或选中主题关闭。
    if narrow && s.sidebar_drawer_open {
        root = root.child(sidebar_drawer(s, &t, win_w, win_h));
    }
    // R1 F2：旧版 z token（tokens.mjs:154-158）menu20 < hovercard25 < context-menu28 < dialog30
    // < toast40。Rune 无 z-index，根视图的后加子节点在上——按旧 z 从低到高追加。
    if s.drawer_open {
        root = root.child(device_drawer(s, &t, cx.window_size().1));
    }
    if s.hovercard_show.is_some() {
        root = root.child(host_hovercard(s, &t, cx.window_size().0, cx.window_size().1));
    }
    if s.project_menu.is_some() {
        root = root.child(project_context_menu(s, &t, cx.window_size().0, cx.window_size().1));
    }
    if s.host_menu.is_some() {
        root = root.child(host_context_menu(s, &t, cx.window_size().0, cx.window_size().1));
    }
    if s.settings_open {
        root = root.child(settings_overlay(s, &t, cx.window_size().0, cx.window_size().1));
        if s.guard_class.is_some() {
            root = root.child(guard_sheet(s, &t, cx.window_size().1));
        }
    }
    if s.history.open {
        // R2 40：scrim flex 居中 + padding 28（旧 panel-css.js:1581-1597 的 .dsl-scrim）。
        root = root.child(history_overlay(s, &t, cx.window_size().1));
    }
    // R1 15：480px 新建会话模态（dialog 30）。
    if s.new_session_modal {
        root = root.child(new_session_modal(s, &t, cx.window_size().1));
    }
    // 独立「创建项目」对话框（dialog 30）。
    if s.project_dialog.open {
        root = root.child(project_create_dialog(s, &t, cx.window_size().1));
    }
    // 会话编辑模态（右键会话「编辑」）。
    if s.session_edit.is_some() {
        root = root.child(session_edit_modal(s, &t, cx.window_size().1));
    }
    // PR-B：人工接管/断开的二次确认（只有字段 + 一句后果）。
    if let Some(modal) = debug_confirm_modal(s, &t, cx.window_size().1) {
        root = root.child(modal);
    }
    // R2 39：过滤弹层（dialog 30）。
    if s.filter_open {
        root = root.child(filter_sheet(s, &t));
    }
    // R2 43/44：独立日志查看器与归档查看（旧 sheet）。
    if s.history.viewer_open {
        root = root.child(log_viewer_sheet(s, &t, cx.window_size().0, cx.window_size().1));
    }
    if s.history.archive.is_some()
        || s.history.archive_req.is_some()
        || s.history.archive_error.is_some()
    {
        root = root.child(archive_sheet(s, &t, cx.window_size().0, cx.window_size().1));
    }
    // R5 §7：旧版 select 的浮层列表（设置/新会话/SSH/历史/发送栏等共用）。
    if let Some(dropdown) = dropdown_overlay(s, &t) {
        root = root.child(dropdown);
    }
    // R3 65/51：底部居中 toast（z-toast 40，最后）。
    if let Some(toast) = rename_toasts(s, &t, cx.window_size().0) {
        root = root.child(toast);
    }
    root
}

// ────────────────────── 面板弹层共用：旧 .dsl-scrim / 阴影 / hover 令牌 ──────────────────────

/// 旧 `.dsl-scrim`（panel-css.js:1581-1591）：`background: color-mix(in srgb, var(--dsl-bg=bg0) 72%, transparent)`
/// + `backdrop-filter: blur(2px)` + `padding: 28px 16px` + `overflow: auto` + `align-items: flex-start; justify-content: center`；
/// 旧 sheet 用 `margin: auto` 在可滚动容器里水平居中（内容超高时随容器滚动，不裁切）。
fn panel_scrim(key: &'static str, t: &tokens::Tokens) -> El {
    col()
        .key(key)
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .px(16.0)
        .pt(28.0)
        .pb(28.0)
        .items_center()
        .backdrop_blur(2.0)
        .fill(t.bg0.alpha(0.72))
        .scroll(ScrollSpec { stick_bottom: false })
}

/// 旧 `--dsl-elevation-prominent`（panel-css.js:53）：0 0 0 .5px border4 + 0 3 8 4% + 0 0 20 5%。
/// 与壳 `--sh-elevation-prominent` 同形（border-l4 / border4）；所有 `.dsl-sheet` 共用。
fn apply_elevation_prominent(mut el: El, t: &tokens::Tokens) -> El {
    for shadow in shutdown_card_shadow(t) {
        el = el.box_shadow(shadow);
    }
    el
}

/// 旧壳 `--sh-scrim`（window.html:60/180）：深 rgba(0,0,0,.50) = 0x00000080 / 浅 rgba(0,0,0,.32) = 0x00000052。
/// 显式按主题取值，避免任何路径把浅色遮罩写成深色值。
fn shell_scrim(t: &tokens::Tokens) -> Color {
    if t.dark {
        Color::srgba(0x00000080)
    } else {
        Color::srgba(0x00000052)
    }
}

/// 旧 `.dsl-*` 悬停令牌：`--dsl-hover = --dsw-alias-interactive-bg-hover → 桥接 --sh-bg-2 = bg2`
/// （深 #2C2C2E / 浅 #F7F8FA）。壳侧 `.sh-*` 才用 `--sh-interactive-hover`（t.hover）。
fn dsl_hover(t: &tokens::Tokens) -> Color {
    t.bg2
}

// ────────────────────── R5 §3/§4/§7：输入框与旧版 select 浮层 ──────────────────────

/// 旧 `.dsl-input` / `.dsl-select`：高 29、padding 0 8、border .5、radius 8、bg control、12px。
const DSL_CONTROL_H: f32 = 29.0;

/// 所有单行输入的统一实现：固定高里的文字用 `align_y(Center)` 垂直居中（不再用 pt 硬顶）。
fn input_control<'a>(edit: &'a TextEdit, style: rune::TextStyle, t: &tokens::Tokens) -> El {
    text_input(edit, style)
        .h(DSL_CONTROL_H)
        .px(8.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .color(t.text1)
        .align_y(Align::Center)
}

/// R5 §4：旧 `.dsl-field` —— 58px 标签列 + gap 8 + 29 高控件 + margin-bottom 4。
fn dsl_field(label: &'static str, control: El, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .min_h(DSL_CONTROL_H)
        .mb(4.0)
        .items_center()
        .gap(8.0)
        .child(
            text(label)
                .font(tokens::UI_12)
                .color(t.text2)
                .w(58.0)
                .max_lines(1)
                .truncate(),
        )
        .child(control.grow(1.0))
}

/// 旧 `.dsl-select` 的收起态：padding-left 8 / padding-right 24（旧 padding-right:24px），
/// 文本区右界留到 24px，8px 箭头贴右 7px（旧两枚 4×4 三角占 15..7 from right）。
/// 旧 `.dsl-select:hover` 不改背景（只保持 border-color），所以没有 hover_fill。
fn dropdown_trigger(
    id: crate::DropdownId,
    key: &'static str,
    value: String,
    t: &tokens::Tokens,
) -> El {
    row()
        .key(key)
        .h(DSL_CONTROL_H)
        .grow(1.0)
        .pl(8.0)
        .pr(7.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .items_center()
        .justify_between()
        .focusable(true)
        .role("button")
        .label(value.clone())
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.dropdown_open = if s.dropdown_open == Some(id) { None } else { Some(id) };
        })
        .child(
            text(value)
                .font(tokens::UI_12_TNUM)
                .color(t.text1)
                .grow(1.0)
                .pr(9.0)
                .max_lines(1)
                .truncate()
                .align_y(Align::Center),
        )
        .child(icons::select_chevron(t.text2))
}

struct DropdownItem {
    value: String,
    label: String,
    disabled: bool,
}

fn item(value: impl Into<String>, label: impl Into<String>) -> DropdownItem {
    DropdownItem { value: value.into(), label: label.into(), disabled: false }
}

fn dropdown_trigger_dim(
    id: crate::DropdownId,
    key: &'static str,
    value: String,
    t: &tokens::Tokens,
    dimmed: bool,
) -> El {
    let trigger = dropdown_trigger(id, key, value, t);
    if dimmed {
        trigger.disabled(true).opacity(0.75)
    } else {
        trigger
    }
}

fn dropdown_trigger_state(
    id: crate::DropdownId,
    key: &'static str,
    value: String,
    t: &tokens::Tokens,
    dimmed: bool,
) -> El {
    dropdown_trigger_dim(id, key, value, t, dimmed)
}

fn dropdown_available(s: &State, id: crate::DropdownId) -> bool {
    use crate::DropdownId::*;
    match id {
        SettingsScope | SettingsSendMode => s.settings_open,
        FilterTagMode => s.filter_open,
        HistoryViewerSource => s.history.viewer_open,
        NewSessionProject | NewSessionPort | NewSessionBaud => {
            s.new_session_open && s.new_session_stage == 1
        }
        NewSessionModalProject | NewSessionModalPort | NewSessionModalBaud
        | NewSessionDataBits | NewSessionParity | NewSessionStopBits | NewSessionFlow => {
            s.new_session_modal && s.new_session_modal_type == 0
        }
        NewSessionModalAuthMode | NewSessionModalProfile => {
            s.new_session_modal && s.new_session_modal_type == 1
        }
        NewSessionModalBranch => s.new_session_modal,
        SessionEditDataBits | SessionEditParity | SessionEditStopBits | SessionEditFlow => {
            s.session_edit.as_ref().is_some_and(|edit| edit.is_serial)
        }
        SshProject | SshAuthMode | SshProfile => s.ssh.form,
        SendEnding | SendEncoding => true,
    }
}

/// 端口名可能已带 ` (COM19)`/`(COM19)`/`（COM19）` 尾缀（Windows 友好名如
/// `USB 串行设备 (COM19)`）：显示时去掉该尾缀，避免与前面的 path 重复。
/// 去后为空或只剩 path 时回落到 path；其余保持原样。仅用于显示层，不改存储值。
fn port_label_detail<'a>(path: &'a str, detail: &'a str) -> &'a str {
    let path = path.trim();
    if path.is_empty() || detail.is_empty() {
        return detail;
    }
    let trimmed = detail.trim_end();
    let lower_path = path.to_lowercase();
    for (open, close) in [('(', ')'), ('（', '）')] {
        let Some(rest) = trimmed.strip_suffix(close) else { continue };
        if rest.len() < path.len() + open.len_utf8() {
            continue;
        }
        let split = rest.len() - path.len();
        if !rest.is_char_boundary(split) {
            continue;
        }
        let (prefix, candidate) = rest.split_at(split);
        if candidate.to_lowercase() != lower_path {
            continue;
        }
        let Some(head) = prefix.strip_suffix(open) else { continue };
        let head = head.strip_suffix(' ').unwrap_or(head);
        let head = head.strip_suffix('　').unwrap_or(head);
        if head.is_empty() || head.eq_ignore_ascii_case(path) {
            return path;
        }
        return head;
    }
    detail
}

/// 旧新建会话卡选项标签：`path · name`（name 去重后缺省回落 path）。
fn port_display_label(port: &host_source::PortInfo) -> String {
    let detail = port_label_detail(&port.path, &port.name);
    if detail.is_empty() || detail == port.path {
        port.path.clone()
    } else {
        format!("{} · {}", port.path, detail)
    }
}

/// 旧 480 模态选项标签：`path · manufacturer || name`（manufacturer 优先；回落 name 同样去重）。
fn port_modal_display_label(port: &host_source::PortInfo) -> String {
    let raw = if !port.manufacturer.is_empty() { &port.manufacturer } else { &port.name };
    let detail = port_label_detail(&port.path, raw);
    if detail.is_empty() || detail == port.path {
        port.path.clone()
    } else {
        format!("{} · {}", port.path, detail)
    }
}

/// 侧栏卡空项恒为「选择检测到的 COM 口」；480 模态空项按 ports 是否为空
/// 显示「（没有检测到串口）」/「请选择端口」（旧 new-session.js:888-896）。
fn port_placeholder(s: &State, modal: bool) -> &'static str {
    if modal {
        if s.ports.is_empty() { "（没有检测到串口）" } else { "请选择端口" }
    } else {
        "选择检测到的 COM 口"
    }
}

fn selected_port_label(s: &State, modal: bool) -> String {
    if let Some(port) = s.ports.iter().find(|port| port.path == s.new_session_port) {
        return if modal { port_modal_display_label(port) } else { port_display_label(port) };
    }
    if !s.new_session_port.is_empty() {
        return s.new_session_port.clone();
    }
    port_placeholder(s, modal).to_string()
}

fn project_label(s: &State) -> String {
    crate::projects::project_choice_label(&s.new_session_project, &s.host_projects)
}

fn ssh_project_label(s: &State) -> String {
    crate::projects::project_choice_label(&s.ssh.project, &s.host_projects)
}

fn sort_project_keys(keys: &mut [String], registered: &[host_source::ProjectInfo]) {
    keys.sort_by(|a, b| {
        let left = crate::projects::project_display_name(a, registered);
        let right = crate::projects::project_display_name(b, registered);
        left.to_lowercase()
            .cmp(&right.to_lowercase())
            .then_with(|| left.cmp(&right))
            .then_with(|| a.cmp(b))
    });
}

/// 真实可选项目键：注册项目（含 0 会话）+ 会话项目 + 当前选择；
/// 按显示名排序，空/uncategorized 永不进入候选或发往 Host（D9）。
fn selectable_project_keys(s: &State) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        if let Some(key) = crate::projects::selectable_project_key(raw) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    };
    for project in &s.host_projects {
        push(&project.key);
    }
    for session in &s.host_sessions {
        push(&session.project);
    }
    push(&s.new_session_project);
    push(&s.ssh.project);
    sort_project_keys(&mut keys, &s.host_projects);
    keys
}

/// 旧 `#newSessionProjects`：注册项目（含 0 会话）+ 会话项目 + 当前选择，
/// 排除空/未分组，用注册名显示并按名称排序；永不把原始 `uncategorized` 画出去。
fn project_items(s: &State) -> Vec<DropdownItem> {
    let mut items = vec![item("", "不分组（默认）")];
    for key in selectable_project_keys(s) {
        let label = crate::projects::project_display_name(&key, &s.host_projects);
        items.push(item(key, label));
    }
    items
}

/// 新会话草稿的默认项目：优先已注册真实项目，其次已有会话的真实项目（与下拉同排序）。
fn default_new_session_project(s: &State) -> String {
    let mut keys: Vec<String> = Vec::new();
    let mut push = |raw: &str| {
        if let Some(key) = crate::projects::selectable_project_key(raw) {
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    };
    for project in &s.host_projects {
        push(&project.key);
    }
    for session in &s.host_sessions {
        push(&session.project);
    }
    sort_project_keys(&mut keys, &s.host_projects);
    keys.into_iter().next().unwrap_or_default()
}

/// 项目注册表晚到且新会话卡仍停在类型选择时，补上真实项目默认值（不覆盖用户已选）。
pub(crate) fn fill_new_session_project_default(s: &mut State) -> bool {
    if !(s.new_session_open && s.new_session_stage == 0) {
        return false;
    }
    if crate::projects::selectable_project_key(&s.new_session_project).is_some() {
        return false;
    }
    let default = default_new_session_project(s);
    if default.is_empty() {
        return false;
    }
    s.new_session_project = default;
    true
}

fn port_items(s: &State, disable_in_use: bool, modal: bool) -> Vec<DropdownItem> {
    let mut items = vec![item("", port_placeholder(s, modal))];
    if !s.new_session_port.is_empty() && !s.ports.iter().any(|port| port.path == s.new_session_port) {
        items.push(item(s.new_session_port.clone(), s.new_session_port.clone()));
    }
    for port in &s.ports {
        let label = if modal { port_modal_display_label(port) } else { port_display_label(port) };
        let mut entry = item(port.path.clone(), label);
        entry.disabled = disable_in_use && port.in_use;
        items.push(entry);
    }
    items
}

fn data_bits_items() -> Vec<DropdownItem> {
    [5u8, 6, 7, 8].into_iter().map(|bits| item(bits.to_string(), bits.to_string())).collect()
}

fn parity_items() -> Vec<DropdownItem> {
    vec![item("0", "none"), item("1", "even"), item("2", "odd")]
}

fn parity_label(value: u8) -> &'static str {
    match value {
        1 => "even",
        2 => "odd",
        _ => "none",
    }
}

fn stop_bits_items() -> Vec<DropdownItem> {
    vec![item("1", "1"), item("2", "2")]
}

fn flow_items() -> Vec<DropdownItem> {
    vec![item("0", "none"), item("1", "rtscts")]
}

fn flow_label(value: u8) -> &'static str {
    if value == 1 { "rtscts" } else { "none" }
}

fn ssh_mode_label(mode: u8) -> &'static str {
    match mode {
        1 => "已有密钥",
        2 => "托管密钥",
        _ => "临时密码",
    }
}

fn profile_items(s: &State, empty_label: &'static str) -> Vec<DropdownItem> {
    let mut items = vec![item("", empty_label)];
    for profile in &s.ssh.profiles {
        let label = if profile.alias.is_empty() {
            profile.id.clone()
        } else {
            format!("{} · {}", profile.alias, profile.id)
        };
        items.push(item(profile.id.clone(), label));
    }
    items
}

fn branch_items(s: &State) -> Vec<DropdownItem> {
    let mut items = vec![item("", "未分组（不借枝）")];
    for option in project_items(s).into_iter().skip(1) {
        items.push(option);
    }
    items
}

fn branch_label(s: &State) -> String {
    if crate::projects::project_group_key(&s.new_session_project) == crate::projects::UNCATEGORIZED_KEY {
        "未分组（不借枝）".to_string()
    } else {
        crate::projects::project_display_name(&s.new_session_project, &s.host_projects)
    }
}


fn new_session_profile_label(s: &State) -> String {
    if s.new_session_profile.is_empty() {
        "新建档案".to_string()
    } else {
        s.ssh
            .profiles
            .iter()
            .find(|profile| profile.id == s.new_session_profile)
            .map(|profile| {
                if profile.alias.is_empty() {
                    profile.id.clone()
                } else {
                    format!("{} · {}", profile.alias, profile.id)
                }
            })
            .unwrap_or_else(|| s.new_session_profile.clone())
    }
}

fn baud_items(current: u32) -> Vec<DropdownItem> {
    let rates = [9600u32, 19200, 38400, 57600, 115200, 230400, 460800, 921600];
    let mut items: Vec<DropdownItem> = Vec::new();
    // 旧 `BAUD_RATES.includes(card.baudRate) ? BAUD_RATES : [card.baudRate, ...BAUD_RATES]`。
    if !rates.contains(&current) {
        items.push(item(current.to_string(), current.to_string()));
    }
    items.extend(rates.into_iter().map(|rate| item(rate.to_string(), rate.to_string())));
    items
}

fn dropdown_data(s: &State, id: crate::DropdownId) -> (&'static str, f32, Vec<DropdownItem>, String) {
    use crate::DropdownId::*;
    match id {
        SettingsScope => (
            "settings-scope",
            220.0,
            vec![item("0", "全部项目"), item("1", "当前项目"), item("2", "当前会话")],
            s.scope_choice.to_string(),
        ),
        SettingsSendMode => (
            "settings-send-mode",
            220.0,
            vec![item("0", "发送栏"), item("1", "命令行")],
            s.send_mode_choice.to_string(),
        ),
        FilterTagMode => (
            "filter-tag-mode",
            180.0,
            vec![item("0", "前缀匹配"), item("1", "精确匹配")],
            s.filter_tag_mode.to_string(),
        ),
        HistoryViewerSource => (
            "log-viewer-source",
            140.0,
            vec![item("0", "全部"), item("1", "RX"), item("2", "TX"), item("3", "SYS")],
            s.history.viewer_source.to_string(),
        ),
        NewSessionProject => (
            "new-session-project",
            220.0,
            project_items(s),
            s.new_session_project.clone(),
        ),
        NewSessionPort => (
            "new-session-port",
            240.0,
            port_items(s, false, false),
            s.new_session_port.clone(),
        ),
        NewSessionBaud => (
            "new-session-baud",
            160.0,
            baud_items(s.new_session_baud),
            s.new_session_baud.to_string(),
        ),
        NewSessionModalProject => (
            "new-session-modal-project",
            240.0,
            project_items(s),
            s.new_session_project.clone(),
        ),
        NewSessionModalPort => (
            "new-session-modal-port",
            280.0,
            port_items(s, true, true),
            s.new_session_port.clone(),
        ),
        NewSessionModalBaud => (
            "new-session-modal-baud",
            180.0,
            baud_items(s.new_session_baud),
            s.new_session_baud.to_string(),
        ),
        NewSessionDataBits => (
            "new-session-data-bits",
            120.0,
            data_bits_items(),
            s.new_session_data_bits.to_string(),
        ),
        NewSessionParity => (
            "new-session-parity",
            140.0,
            parity_items(),
            s.new_session_parity.to_string(),
        ),
        NewSessionStopBits => (
            "new-session-stop-bits",
            120.0,
            stop_bits_items(),
            s.new_session_stop_bits.to_string(),
        ),
        NewSessionFlow => (
            "new-session-flow",
            160.0,
            flow_items(),
            s.new_session_flow.to_string(),
        ),
        SessionEditDataBits => {
            let value = s.session_edit.as_ref().map(|edit| edit.data_bits).unwrap_or(8);
            ("session-edit-data-bits", 120.0, data_bits_items(), value.to_string())
        }
        SessionEditParity => {
            let value = s
                .session_edit
                .as_ref()
                .map(|edit| edit.parity.clone())
                .unwrap_or_else(|| "none".to_string());
            (
                "session-edit-parity",
                140.0,
                vec![item("none", "none"), item("even", "even"), item("odd", "odd")],
                value,
            )
        }
        SessionEditStopBits => {
            let value = s.session_edit.as_ref().map(|edit| edit.stop_bits).unwrap_or(1);
            ("session-edit-stop-bits", 120.0, stop_bits_items(), value.to_string())
        }
        SessionEditFlow => {
            let value = s
                .session_edit
                .as_ref()
                .map(|edit| edit.flow.clone())
                .unwrap_or_else(|| "none".to_string());
            (
                "session-edit-flow",
                160.0,
                vec![item("none", "none"), item("rtscts", "rtscts")],
                value,
            )
        }
        NewSessionModalAuthMode => (
            "new-session-modal-auth-mode",
            200.0,
            vec![
                item("0", "临时密码"),
                item("1", "已有密钥"),
                item("2", "托管密钥"),
            ],
            s.new_session_auth_mode.to_string(),
        ),
        NewSessionModalProfile => (
            "new-session-modal-profile",
            240.0,
            profile_items(s, "新建档案"),
            s.new_session_profile.clone(),
        ),
        NewSessionModalBranch => (
            "new-session-modal-branch",
            240.0,
            branch_items(s),
            s.new_session_project.clone(),
        ),
        SshProject => (
            "ssh-project",
            200.0,
            project_items(s),
            s.ssh.project.clone(),
        ),
        SshAuthMode => (
            "ssh-mode",
            200.0,
            vec![
                item("0", "临时密码"),
                item("1", "已有密钥"),
                item("2", "托管密钥"),
            ],
            s.ssh.auth_mode.to_string(),
        ),
        SshProfile => (
            "ssh-profile",
            240.0,
            profile_items(s, "新建托管密钥"),
            s.ssh.profile.text.clone(),
        ),
        SendEnding => (
            "send-ending",
            120.0,
            vec![item("0", "CRLF"), item("1", "LF"), item("2", "CR"), item("3", "无")],
            s.serial.ending.to_string(),
        ),
        SendEncoding => (
            "send-encoding",
            120.0,
            vec![item("utf8", "UTF-8"), item("ascii", "ASCII")],
            if s.serial.ascii { "ascii".to_string() } else { "utf8".to_string() },
        ),
    }
}

/// 统一持久会话的端口选择：写 path/name/stableId/kind 并重置 baudRate；
/// 自动恢复是会话固有能力，不再由旧开关控制。
fn select_new_session_port(s: &mut State, port: Option<&host_source::PortInfo>, value: &str) {
    if let Some(port) = port {
        s.new_session_port = port.path.clone();
        s.new_session_port_name = if port.name.is_empty() { port.path.clone() } else { port.name.clone() };
        s.new_session_port_stable = if port.stable_id.is_empty() {
            port.path.clone()
        } else {
            port.stable_id.clone()
        };
        s.new_session_port_kind = if port.kind == "native" || port.kind == "bridge" {
            port.kind.clone()
        } else {
            "unknown".into()
        };
        s.new_session_stable = TextEdit::new(s.new_session_port_stable.clone());
        s.new_session_baud = 115200;
    } else if value.is_empty() {
        s.new_session_port.clear();
        s.new_session_port_name.clear();
        s.new_session_port_stable.clear();
        s.new_session_port_kind = "unknown".into();
        s.new_session_stable = TextEdit::new("");
    } else {
        // 端口目录里暂时没有当前值（例如刚拔掉）：保留手填路径，不伪造 kind/native 重连。
        s.new_session_port = value.to_string();
        s.new_session_port_name = value.to_string();
        s.new_session_port_stable = value.to_string();
        s.new_session_port_kind = "unknown".into();
        s.new_session_stable = TextEdit::new(value.to_string());
    }
}

fn apply_dropdown_pick(s: &mut State, id: crate::DropdownId, value: &str) {
    use crate::DropdownId::*;
    match id {
        SettingsScope => s.scope_choice = value.parse().unwrap_or(0).min(2),
        SettingsSendMode => s.send_mode_choice = value.parse().unwrap_or(0).min(1),
        FilterTagMode => s.filter_tag_mode = value.parse().unwrap_or(0).min(1),
        HistoryViewerSource => s.history.viewer_source = value.parse().unwrap_or(0).min(3),
        NewSessionProject | NewSessionModalProject => {
            s.new_session_project = value.to_string();
        }
        NewSessionPort | NewSessionModalPort => {
            let port = s.ports.iter().find(|port| port.path == value).cloned();
            select_new_session_port(s, port.as_ref(), value);
        }
        NewSessionBaud | NewSessionModalBaud => {
            if let Ok(rate) = value.parse::<u32>() {
                s.new_session_baud = rate;
            }
        }
        NewSessionDataBits => s.new_session_data_bits = value.parse().unwrap_or(8).clamp(5, 8),
        NewSessionParity => s.new_session_parity = value.parse().unwrap_or(0).min(2),
        NewSessionStopBits => s.new_session_stop_bits = if value == "2" { 2 } else { 1 },
        NewSessionFlow => s.new_session_flow = if value == "1" { 1 } else { 0 },
        SessionEditDataBits => {
            if let Some(edit) = s.session_edit.as_mut() {
                edit.data_bits = value.parse().unwrap_or(8).clamp(5, 8);
            }
        }
        SessionEditParity => {
            if let Some(edit) = s.session_edit.as_mut() {
                if matches!(value, "none" | "even" | "odd") {
                    edit.parity = value.to_string();
                }
            }
        }
        SessionEditStopBits => {
            if let Some(edit) = s.session_edit.as_mut() {
                edit.stop_bits = if value == "2" { 2 } else { 1 };
            }
        }
        SessionEditFlow => {
            if let Some(edit) = s.session_edit.as_mut() {
                edit.flow = if value == "rtscts" { "rtscts".to_string() } else { "none".to_string() };
            }
        }
        NewSessionModalAuthMode => {
            s.new_session_auth_mode = value.parse().unwrap_or(0).min(2);
            s.new_session_profile.clear();
            s.new_session_password = TextEdit::new("").secure();
        }
        NewSessionModalProfile => s.new_session_profile = value.to_string(),
        NewSessionModalBranch => s.new_session_project = value.to_string(),
        SshProject => s.ssh.project = value.to_string(),
        SshAuthMode => {
            s.ssh.auth_mode = value.parse().unwrap_or(0).min(2);
            s.ssh.profile = TextEdit::new("");
            s.ssh.password = TextEdit::new("").secure();
        }
        SshProfile => {
            s.ssh.profile = TextEdit::new(value);
        }
        SendEnding => s.serial.ending = value.parse().unwrap_or(0).min(3),
        SendEncoding => s.serial.ascii = value == "ascii",
    }
    s.dropdown_open = None;
}

/// R5 §7：旧版 select 的浮层列表。点在列表外（整屏透明层）或按 Esc 关闭；同一时刻只开一个。
fn dropdown_overlay(s: &State, t: &tokens::Tokens) -> Option<El> {
    let id = s.dropdown_open?;
    if !dropdown_available(s, id) {
        return None;
    }
    let (anchor, width, options, current) = dropdown_data(s, id);
    let mut list = col()
        .key("dropdown-list")
        .w(width)
        .padding(4.0)
        .gap(1.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border3)
        .box_shadow(Shadow {
            x: 0.0,
            y: 4.0,
            blur: 16.0,
            spread: 0.0,
            color: if t.dark { Color::srgba(0x00000066) } else { Color::srgba(0x0F172A26) },
            inset: false,
        })
        .anchored(anchor, Side::Bottom, Align::Start, 4.0);
    for option in options {
        let selected = option.value == current;
        let mut option_row = row()
            .key(format!("dropdown-option-{}", option.value))
            .w_full()
            .h(26.0)
            .px(8.0)
            .radius(6.0)
            .items_center()
            .fill(if selected { t.accent_soft } else { Color::TRANSPARENT })
            .child(
                text(option.label)
                    .font(tokens::UI_12_TNUM)
                    .color(if option.disabled { t.text3 } else { t.text1 })
                    .max_lines(1)
                    .truncate()
                    .align_y(Align::Center),
            );
        if option.disabled {
            option_row = option_row.opacity(0.6);
        } else {
            let value = option.value.clone();
            option_row = option_row
                .hover_fill(t.hover)
                .focusable(true)
                .role("button")
                .label(value.clone())
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| apply_dropdown_pick(s, id, &value));
        }
        list = list.child(option_row);
    }
    Some(
        el()
            .key("dropdown-scrim")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .on_press(|s: &mut State, _tx: &mut rune::Tx| s.dropdown_open = None)
            .child(list),
    )
}

fn topbar(s: &State, t: &tokens::Tokens, trailing: f32, narrow: bool) -> El {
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
                // R1 item 2：旧版 .sh-topbar-toggle 圆角 8（不是 6）。
                .radius(8.0)
                .center()
                .hover_fill(t.hover)
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(true)
                .role("button")
                .label(if narrow {
                    if s.sidebar_drawer_open { "收起侧栏" } else { "展开侧栏" }
                } else if s.sidebar_open { "收起侧栏" } else { "展开侧栏" })
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    if narrow {
                        s.sidebar_drawer_open = !s.sidebar_drawer_open;
                    } else {
                        s.sidebar_open = !s.sidebar_open;
                    }
                })
                .child(icons::icon_stroke(icons::TOGGLE, 17.0, t.text2, 1.7).group_color(t.text1)),
        )
        .child(
            row()
                .key("settings")
                .h(26.0)
                .px(12.0)
                .radius(6.0)
                .center()
                .hover_fill(t.hover)
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(true)
                .role("button")
                .label("设置")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    s.settings_open = !s.settings_open;
                    if s.settings_open {
                        s.drawer_open = false;
                        // R3 49：旧 setSettingsOpen 打开时 refreshGuard / refreshSettings。
                        crate::ssh::request(s, crate::ssh::Op::Guard);
                        crate::history::refresh_settings(s);
                    } else {
                        s.guard_class = None;
                    }
                })
                .child(text("设置").font(tokens::UI_14).color(t.text2).group_color(t.text1)),
        )
        .child(el().key("titlebar-drag").h_full().grow(1.0).window_drag())
        .child(el().key("titlebar-system-inset").w(trailing).h_full())
}

fn sidebar(s: &State, t: &tokens::Tokens, win_h: f32, open: bool, sidebar_width: f32, animate: bool) -> El {
    let width = if open { sidebar_width } else { 0.0 };
    let mut sb = col()
        .key("sh-sidebar")
        .h_full()
        .min_h(0.0)
        .min_w(0.0)
        .fill(t.sidebar)
        .border_sides([0.0, if open { 0.5 } else { 0.0 }, 0.0, 0.0], t.border1)
        .clip_x();
    // R1 item 4：展开/收起 180ms 宽度过渡（拖动时直接跟手，不走动画）。
    sb = if !animate {
        sb.w(width)
    } else {
        sb.animated_width(width, Curve::ease_in_out(0.18))
    };
    let mut inner = col()
        .w_full()
        .h_full()
        .min_h(0.0)
        // R1 item 4：收起时子项 visibility:hidden。
        .opacity(if open { 1.0 } else { 0.0 })
        .child(brand_row(s, t))
        .child(new_session_button(s, t, sidebar_width));
    // 旧 window.html:886/537-539：#sh-sidebar-sheet-slot 位于新建会话按钮与树之间，
    // 容器 max-height 60% + overflow-y:auto；卡片叠放间距 8（卡自身 mb 8）。
    if s.new_session_open || s.ssh.form {
        let mut sheet = col()
            .key("sh-sidebar-sheet")
            .w_full()
            // 顶栏 40 高，侧栏内容高度 = 窗口高 - 40；60% 相对侧栏内容区。
            .max_h(((win_h - 40.0).max(0.0) * 0.6).max(0.0))
            .min_h(0.0)
            .scroll(ScrollSpec { stick_bottom: false });
        if s.new_session_open {
            sheet = sheet.child(new_session_card(s, t));
        }
        if s.ssh.form {
            sheet = sheet.child(ssh_form_card(s, t));
        }
        inner = inner.child(sheet);
    }
    // R1 item 6：`.sh-sidebar-body` 是树（含树头）的滚动容器，底部一行固定不被挤压。
    let body = col()
        .key("sh-sidebar-body")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(section_header(s, t))
        // R1-18/19 复核：树区左右 8 = 旧 sidebar padding（section_header 改 pl12 → 绝对20；
        // skeleton 8+8=16、tree_empty 12+8=20），树行 w_full 无 margin 随拖宽伸缩。
        .child(
            col()
                .w_full()
                .px(8.0)
                .child(tree(s, t))
                // item 346：项目 → 目标板卡 → 四通道会话 + 未归属裸设备（或显式不可用态）。
                .child(crate::bench::sidebar_section(s, t)),
        );
    inner = inner.child(body);
    inner = inner.child(sidebar_bottom(s, t));
    // R1 item 5：侧栏右缘 6px 拖宽带。
    inner = inner.child(sidebar_resizer(s, t, sidebar_width));
    sb.child(inner)
}

/// PR-3 窄窗抽屉：覆盖主区的侧栏（高 = 窗口高 - 40 顶栏），带遮罩与右缘拖宽。
fn sidebar_drawer(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    let height = (win_h - 40.0).max(0.0);
    let drawer_w = s.sidebar_width.min((win_w - 36.0).max(220.0));
    let mut panel = col()
        .key("sidebar-drawer-panel")
        .absolute(0.0, 0.0)
        .w(drawer_w)
        .h(height)
        .fill(t.sidebar)
        .clip_x();
    let sidebar_el = sidebar(s, t, win_h, true, drawer_w, false);
    panel = panel.child(sidebar_el);
    el()
        .key("sidebar-drawer-layer")
        .absolute(0.0, 40.0)
        .w(win_w)
        .h(height)
        .child(
            el().key("sidebar-drawer-scrim")
                .absolute(0.0, 0.0)
                .w_full()
                .h_full()
                .fill(shell_scrim(t))
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    s.sidebar_drawer_open = false;
                }),
        )
        .child(
            col()
                .key("sidebar-drawer-surface")
                .absolute(0.0, 0.0)
                .w(drawer_w)
                .h(height)
                .box_shadow(Shadow {
                    x: 4.0,
                    y: 0.0,
                    blur: 18.0,
                    spread: 0.0,
                    color: Color::srgba(0x00000066),
                    inset: false,
                })
                .child(panel),
        )
}

/// R1 item 5：旧 `shell/window.html:513-535` 的 `.sh-sidebar-resizer`（6px 拖宽带，
// 悬停/拖动露 1px accent 线，双击复位 320；拖动 248..440）。
fn sidebar_resizer(s: &State, t: &tokens::Tokens, sidebar_width: f32) -> El {
    let visible = s.sidebar_resizer_hover || s.sidebar_resizing;
    // R1 F7：旧 ::after 是 absolute right:0 width:1（贴侧栏最右缘），并 80ms transition。
    let line = el()
        .key("sidebar-resizer-line")
        .absolute(5.0, 0.0)
        .w(1.0)
        .h_full()
        .fill(t.accent)
        .opacity(if visible { 1.0 } else { 0.0 })
        .opacity_motion(Curve::tween(0.08, Easing::EASE_OUT));
    el().key("sidebar-resizer")
        .absolute((sidebar_width - 6.0).max(0.0), 0.0)
        .w(6.0)
        .h_full()
        .cursor(Cursor::ResizeColumn)
        .on_hover_change(|s: &mut State, over: bool, _tx: &mut rune::Tx| {
            s.sidebar_resizer_hover = over;
        })
        .on_drag(|s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| match d.phase {
            rune::Phase::Down => {
                s.sidebar_drag_base = s.sidebar_width;
                s.sidebar_resizing = true;
            }
            rune::Phase::Move => {
                s.sidebar_width = (s.sidebar_drag_base + d.dx).clamp(248.0, 440.0).round();
            }
            rune::Phase::Up => {
                s.sidebar_resizing = false;
            }
        })
        .on_double_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.sidebar_width = 320.0;
        })
        .child(line)
}

fn brand_row(s: &State, t: &tokens::Tokens) -> El {
    let brand_color = if crate::theme::is_dark(s) { Color::WHITE } else { t.text1 };
    row()
        .key("brand")
        .w_full()
        .h(40.0)
        .mt(6.0)
        .items_center()
        .pl(16.0)
        // R1 item 9：旧版品牌内 gap 5、HOST 胶囊再 margin-left 2（--sh-sidebar-brand gap 5 + .sh-chip margin-left 2）。
        .gap(5.0)
        .child(icons::skylight_cn_en(24.0, brand_color).mt(1.0))
        .child(host_status_pill(s, t).ml(2.0))
}

/// R1 item 10：旧版 `shell-wiring.js:85-112` + `i18n.js:602-607` 的 HOST 胶囊文案/颜色。
/// 启动体验：Host 确认前一律「恢复中」（不误报在线/离线）；确认后 已连接 / 正在重连（N/3），
/// 失败/停止显示 主机异常 / 已停止。
pub(crate) fn host_status_label(s: &State) -> String {
    if !s.host_mode {
        "已连接".to_string()
    } else if s.host_error.is_some() {
        "主机异常".to_string()
    } else if s.host_stopped {
        "已停止".to_string()
    } else if !crate::startup::confirmed(s) {
        crate::startup::PILL_RESTORING_TEXT.to_string()
    } else if s.host_status.state == host_source::LogStreamState::Reconnecting {
        let attempt = s.host_status.reconnects.clamp(1, 3);
        format!("正在重连（{attempt}/3）")
    } else {
        "已连接".to_string()
    }
}

fn host_status_pill(s: &State, t: &tokens::Tokens) -> El {
    let label = host_status_label(s);
    let (ink, fill) = if !s.host_mode {
        (t.shell_success_ink, t.success_soft)
    } else if s.host_error.is_some() {
        (t.danger_ink, t.danger_soft)
    } else if s.host_stopped {
        (t.text3, t.bg3)
    } else if !crate::startup::confirmed(s)
        || s.host_status.state == host_source::LogStreamState::Reconnecting
    {
        (t.warn_ink, t.warn_soft)
    } else {
        (t.shell_success_ink, t.success_soft)
    };
    row()
        .key("host-status")
        .h(18.0)
        .px(7.0)
        .radius(9.0)
        .fill(fill)
        .center()
        .help(if s.host_mode { "数据源：Host" } else { "数据源：夹具" })
        .child(text(label).font(tokens::UI_11_TIGHT).color(ink))
}

/// 新会话入口可用：仅 Host 已确认（未知/失败/停止态禁用并提示「本地服务恢复中」）。
fn host_can_new_session(s: &State) -> bool {
    !s.host_mode || crate::startup::can_operate(s)
}

fn reset_new_session_draft(s: &mut State) {
    let default_project = default_new_session_project(s);
    s.new_session_stage = 0;
    s.new_session_project = default_project;
    s.new_session_name = TextEdit::new("");
    s.new_session_port.clear();
    s.new_session_port_name.clear();
    s.new_session_port_stable.clear();
    s.new_session_port_kind = "unknown".into();
    s.new_session_stable = TextEdit::new("");
    s.new_session_baud = 115200;
    s.new_session_host = TextEdit::new("");
    s.new_session_user = TextEdit::new("");
    s.new_session_ssh_port = TextEdit::new("22");
    s.new_session_password = TextEdit::new("").secure();
    s.new_session_identity = TextEdit::new("");
    s.new_session_auth_mode = 1;
    s.new_session_profile.clear();
    s.new_session_data_bits = 8;
    s.new_session_parity = 0;
    s.new_session_stop_bits = 1;
    s.new_session_flow = 0;
    s.new_session_rts = false;
    s.new_session_dtr = false;
    s.new_session_advanced = false;
    s.new_session_error = None;
    s.new_session_connecting = false;
    s.new_session_connect_at = 0.0;
    s.dropdown_open = None;
}

fn open_new_session_card(s: &mut State) {
    reset_new_session_draft(s);
    s.new_session_open = true;
    s.new_session_modal = false;
    s.selected = false;
    s.tab_open = false;
}

fn new_session_button(s: &State, t: &tokens::Tokens, sidebar_width: f32) -> El {
    let enabled = host_can_new_session(s);
    let fg = if enabled { t.text1 } else { t.text3 };
    // 旧 shell/window.html:399-430：`.sh-sidebar-new { margin: 6px 4px; }` + `.sh-new-session-btn { width: 100% }`。
    // 壳侧栏自身左右内边距 8（--sh-space-4），故按钮宽 = 侧栏宽 - 8*2 - 4*2 = 侧栏宽 - 24（320 时 = 296）；
    // 拖宽/收窄侧栏时按钮随侧栏伸缩（不再固定 278）。左右外边距 8+4=12 与旧布局同位置。
    let width = (sidebar_width - 24.0).max(0.0);
    let mut button = row()
        .key("new-session")
        .w(width)
        .h(38.0)
        .ml(12.0)
        .mr(12.0)
        .mt(6.0)
        .mb(6.0)
        .radius(12.0)
        .fill(t.bg4)
        .border(0.5, t.border3)
        .center()
        .gap(6.0)
        .opacity(if enabled { 1.0 } else { 0.6 })
        .focusable(enabled)
        .disabled(!enabled)
        .role("button")
        .label("新建会话")
        .child(icons::icon16(icons::NEW_CHAT, 16.0, fg, 1.0))
        .child(
            text("新会话")
                .font(tokens::UI_14_MED22)
                .color(fg),
        )
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            if !host_can_new_session(s) {
                return;
            }
            if s.new_session_open {
                s.new_session_open = false;
            } else {
                open_new_session_card(s);
            }
        });
    if enabled {
        // 旧 `.sh-new-session-btn:hover:not(:disabled)`：禁用态不触发悬停变色。
        button = button
            .hover_fill(t.bg3)
            .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT));
    }
    button
}

fn section_header(s: &State, t: &tokens::Tokens) -> El {
    // R1 item 17：旧版树头 padding 0 4px 0 12px（+ 侧栏 8 → 20/12）；搜索可展开输入框。
    if s.tree_search_open {
        return row()
            .key("workspace-header")
            .w_full()
            .h(36.0)
            .pl(20.0)
            .pr(12.0)
            .items_center()
            .gap(4.0)
            .child(
                text_input(&s.tree_search, tokens::UI_14)
                    .key("tree-search-input")
                    .grow(1.0)
                    .h(28.0)
                    .px(8.0)
                    .radius(8.0)
                    .border(0.5, t.border3)
                    .fill(Color::TRANSPARENT)
                    .color(t.text1)
                    .align_y(Align::Center)
                    .placeholder("搜索会话", t.text3)
                    .on_edit(|s: &mut State| &mut s.tree_search)
                    .on_input_key(|s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
                        if ev.key == rune::Key::Escape {
                            s.tree_search_open = false;
                            s.tree_search = TextEdit::new("");
                            true
                        } else {
                            false
                        }
                    }),
            )
            .child(
                el().key("tree-search-close")
                    .size(28.0, 28.0)
                    .radius(8.0)
                    .center()
                    .hover_fill(t.hover)
                    .hover_group()
                    .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                    .focusable(true)
                    .role("button")
                    .label("关闭搜索")
                    .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                        s.tree_search_open = false;
                        s.tree_search = TextEdit::new("");
                    })
                    .child(icons::icon(icons::CLOSE, 14.0, t.text2).group_color(t.text1)),
            );
    }
    row()
        .key("workspace-header")
        .w_full()
        .h(36.0)
        .pl(20.0)
        .pr(12.0)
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
                    "搜索会话",
                    Some(|s: &mut State, _tx: &mut rune::Tx| s.tree_search_open = true),
                ))
                .child(header_icon(
                    "tree-history",
                    icons::HISTORY,
                    t,
                    "历史",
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
                    "创建项目",
                    Some(|s: &mut State, _tx: &mut rune::Tx| {
                        s.project_dialog.open_new();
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
        // R1 item 17：旧版 .sh-tree-head-btn 圆角 8。
        .radius(8.0)
        .center()
        .hover_fill(t.hover)
        .hover_group()
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(enabled)
        .role("button")
        .label(label)
        .help(if enabled { label } else { "不可用" })
        .disabled(!enabled)
        // R3 64：图标键禁用 .6 透明度（旧 .sh-icon-btn:disabled）。
        .opacity(if enabled { 1.0 } else { 0.6 })
        .child(icons::icon(path, 16.0, t.text2).group_color(t.text1));
    if let Some(handler) = action {
        button = button.on_press(handler);
    }
    button
}

fn tree(s: &State, t: &tokens::Tokens) -> El {
    if s.host_mode || s.preview_host_tree {
        return host_tree(s, t);
    }
    // R1 item 23：旧版空态不是空列——未选中时也保留树（项目/会话）；Host 空树另有空态块。
    let mut tree = col().key("tree").w_full().gap(2.0);
    tree = tree.child(project_row(s, t));
    if s.project_open {
        tree = tree.child(session_row(s, t));
    }
    tree
}

/// R1 item 7：旧 `tree.js:1910-1928` 的 6 行启动骨架（行高 46、左 8、6px 点 + 8px 条 bg3）。
fn tree_skeleton(t: &tokens::Tokens) -> El {
    let mut out = col().key("tree-skeleton").w_full();
    for index in 0..6usize {
        out = out.child(
            row()
                .key(format!("tree-skeleton-{index}"))
                .w_full()
                .h(46.0)
                .pl(8.0)
                .items_center()
                .gap(8.0)
                .child(el().size(6.0, 6.0).radius(3.0).fill(t.border3))
                .child(
                    el().h(8.0)
                        .w(64.0 + (index % 3) as f32 * 18.0)
                        .radius(4.0)
                        .fill(t.bg3),
                ),
        );
    }
    out
}

/// R1 item 23 / R5 §6：旧版空态容器（padding 16/12）保留；`.sh-tree-empty-new` 在壳里
/// `display:none`（侧栏大「新建会话」是唯一入口），所以空树只留空容器不写文字。
fn tree_empty(_s: &State, _t: &tokens::Tokens) -> El {
    el().key("tree-empty").w_full().px(12.0).py(16.0)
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
        .w_full()
        .h(32.0)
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
        .w_full()
        .h(46.0)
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

fn is_rename_key(ev: &rune::KeyEvent) -> bool {
    // 旧 rename.js:131-143 isRenameKey：无修饰的 F2 才开行内改名。
    matches!(ev.key, rune::Key::Function(2)) && ev.mods.is_empty()
}

pub(crate) fn host_submit_inline_rename(s: &mut State, id: &str, name: String) -> bool {
    if !crate::startup::can_operate(s) {
        s.host_action_error = Some(crate::startup::RESTORING_TEXT.to_string());
        return false;
    }
    if name.is_empty() {
        s.host_action_error = Some("名称不能为空".into());
        return false;
    }
    let Some(tx) = &s.host_cmd else {
        s.host_action_error = Some("Host 命令通道未就绪".into());
        return false;
    };
    if tx
        .try_send(host_source::HostCommand::Rename {
            session_id: id.to_string(),
            name: name.clone(),
        })
        .is_err()
    {
        s.host_action_error = Some("会话命令队列已满或 Host 未就绪".into());
        return false;
    }
    s.rename_pending = Some(id.to_string());
    s.rename_pending_name = name;
    s.rename_pending_at = s.now + 3.0;
    true
}

/// Enter 提交内联改名：只有发送成功才关闭编辑；未确认/校验/队列失败保留输入并显示错误。
pub(crate) fn commit_inline_rename(s: &mut State) -> bool {
    let Some((id, name)) = s
        .host_rename_inline
        .as_ref()
        .map(|(id, edit)| (id.clone(), edit.text.trim().to_string()))
    else {
        return false;
    };
    if host_submit_inline_rename(s, &id, name) {
        s.host_rename_inline = None;
        true
    } else {
        s.mark_dirty(region::OVERLAY | region::STATUS | region::SIDEBAR | region::TOPBAR);
        false
    }
}

/// Host 确认前按未知态展示上次布局里的会话（只读占位，不触发任何 RPC）。
fn host_unknown_session_row(s: &State, id: &str, t: &tokens::Tokens) -> El {
    let selected = s.host_selected.as_deref() == Some(id);
    col()
        .key(format!("host-session-{id}"))
        .w_full()
        .h(46.0)
        .pl(31.0)
        .pr(5.0)
        .py(3.0)
        .radius(12.0)
        .fill(if selected { t.hover } else { Color::TRANSPARENT })
        .justify_center()
        .gap(1.0)
        .focusable(true)
        .role("treeitem")
        .label(format!("{id}（恢复中）"))
        .opacity(0.85)
        .child(
            row()
                .h(20.0)
                .w_full()
                .items_center()
                .gap(6.0)
                .child(el().w(16.0).h(20.0).center().child(icons::dot(6.0, t.warn)))
                .child(
                    text(id.to_string())
                        .font(tokens::UI_14_MED)
                        .color(t.text1)
                        .truncate()
                        .grow(1.0),
                ),
        )
        .child(
            text("恢复中 · 状态未知")
                .font(tokens::UI_12)
                .color(t.text3)
                .truncate(),
        )
}

fn origin_badge(session: &host_source::SessionInfo, t: &tokens::Tokens) -> (String, Color, Color) {
    if session.opened_by == "human" || session.agent.is_empty() {
        // 旧 tree.js:1316-1323：human 与无 agent 的 ai 都走 human 琥珀档。
        return if session.opened_by == "human" {
            ("human".to_string(), t.human_soft, t.human)
        } else {
            ("ai".to_string(), t.human_soft, t.human)
        };
    }
    let mut hash: u32 = 0;
    for ch in session.agent.chars() {
        hash = hash.wrapping_mul(31).wrapping_add(ch as u32);
    }
    let tones = [
        (t.agent_soft, t.agent),
        (t.accent_soft, t.accent),
        (t.success_soft, t.success),
        (t.warn_soft, t.warn),
    ];
    let (bg, fg) = tones[(hash as usize) % tones.len()];
    let label: String = session.agent.to_lowercase().chars().take(5).collect();
    (label, bg, fg)
}

fn session_state_dot(session: &host_source::SessionInfo, t: &tokens::Tokens) -> Color {
    match session.state.as_str() {
        "opening" => t.warn,
        "closing" => t.border3,
        "error" => t.danger,
        _ => t.success,
    }
}

fn host_tree(s: &State, t: &tokens::Tokens) -> El {
    let mut tree = col().key("tree").w_full().gap(2.0);
    let confirmed = !s.host_mode || crate::startup::confirmed(s);
    if !confirmed && s.host_sessions.is_empty() && s.host_projects.is_empty() {
        // 未确认：无恢复布局 → 骨架；有恢复布局 → 上次 tab 会话按未知态展示。
        if s.host_tabs.is_empty() {
            return tree.child(tree_skeleton(t));
        }
        let mut ids: Vec<String> = Vec::new();
        if let Some(selected) = &s.host_selected {
            ids.push(selected.clone());
        }
        for id in &s.host_tabs {
            if !ids.contains(id) {
                ids.push(id.clone());
            }
        }
        for id in ids {
            tree = tree.child(host_unknown_session_row(s, &id, t));
        }
        return tree;
    }
    let cleanup_visible = s.debug_cleanup_failed.as_ref().filter(|failure| {
        !s.host_sessions
            .iter()
            .any(|session| session.id == failure.session_id && session.is_debug())
    });
    if s.host_sessions.is_empty() && s.host_projects.is_empty() && cleanup_visible.is_none() {
        // 只有 Host 确认「确实没有会话」且无本地清理未确认现场时才显示空态。
        return tree.child(tree_empty(s, t));
    }
    let query = if s.tree_search_open { s.tree_search.text.trim().to_lowercase() } else { String::new() };
    let searching = !query.is_empty();
    // 旧 tree.js:204-210：displayName + endpointLabel + project + agent 四段匹配；
    // PR-3 追加对象层与主题字段，且搜索保留命中的父级（项目/对象行不被过滤掉）。
    let matches_legacy = |session: &host_source::SessionInfo| {
        if query.is_empty() {
            return true;
        }
        let label = crate::projects::project_display_name(&crate::persistent::project_key_of(session), &s.host_projects);
        format!(
            "{} {} {} {} {} {}",
            session.title(),
            session.endpoint(),
            label,
            session.agent,
            crate::persistent::object_label(session),
            crate::persistent::topic_label(session)
        )
        .to_lowercase()
        .contains(&query)
    };
    let cleanup_matches = |failure: &crate::DebugCleanupFailure| {
        if query.is_empty() {
            return true;
        }
        let label = crate::projects::project_display_name(&failure.project, &s.host_projects);
        format!(
            "{} {} {} {} {} {}",
            failure.name,
            failure.session_id,
            failure.device_ref,
            failure.code,
            failure.reason,
            label
        )
            .to_lowercase()
            .contains(&query)
    };
    let mut keys: Vec<String> = Vec::new();
    for project in &s.host_projects {
        keys.push(project.key.clone());
    }
    for session in &s.host_sessions {
        let key = crate::projects::project_group_key(&crate::persistent::project_key_of(session));
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    if let Some(failure) = cleanup_visible {
        let key = crate::projects::project_group_key(&failure.project);
        if !keys.contains(&key) {
            keys.push(key);
        }
    }
    if !keys.iter().any(|key| key == crate::projects::UNCATEGORIZED_KEY) {
        let has_ungrouped = s.host_sessions.iter().any(|session| {
            crate::projects::project_group_key(&crate::persistent::project_key_of(session))
                == crate::projects::UNCATEGORIZED_KEY
        }) || cleanup_visible.is_some_and(|failure| {
            crate::projects::project_group_key(&failure.project) == crate::projects::UNCATEGORIZED_KEY
        });
        if has_ungrouped {
            keys.push(crate::projects::UNCATEGORIZED_KEY.to_string());
        }
    }
    for key in keys {
        let label = crate::projects::project_display_name(&key, &s.host_projects);
        let project_hit = query.is_empty()
            || label.to_lowercase().contains(&query)
            || key.to_lowercase().contains(&query);
        let sessions_in_project: Vec<&host_source::SessionInfo> = s
            .host_sessions
            .iter()
            .filter(|session| {
                crate::projects::project_group_key(&crate::persistent::project_key_of(session)) == key
            })
            .collect();
        // PR-3：项目 → 对象 → 主题；对象键为 Host objectKey（缺省按通道+对象名回落）。
        let mut groups: Vec<(String, Vec<&host_source::SessionInfo>)> = Vec::new();
        for session in sessions_in_project.iter().copied() {
            if crate::persistent::is_persistent_session(session) {
                let object_key = crate::persistent::object_key_of(session);
                if let Some((_, items)) = groups.iter_mut().find(|(existing, _)| existing == &object_key) {
                    items.push(session);
                } else {
                    groups.push((object_key, vec![session]));
                }
            }
        }
        struct ObjectRender<'a> {
            key: String,
            sessions: Vec<&'a host_source::SessionInfo>,
        }
        let mut objects: Vec<ObjectRender<'_>> = Vec::new();
        for (object_key, items) in groups {
            let object_text = crate::persistent::object_match_text(&items);
            let object_hit = project_hit || object_text.contains(&query);
            let topics: Vec<&host_source::SessionInfo> = items
                .into_iter()
                .filter(|session| {
                    if !searching || object_hit {
                        true
                    } else {
                        crate::persistent::topic_match_text(session).contains(&query)
                    }
                })
                .collect();
            if !topics.is_empty() {
                objects.push(ObjectRender { key: object_key, sessions: topics });
            }
        }
        let legacy_in_project: Vec<&host_source::SessionInfo> = sessions_in_project
            .iter()
            .copied()
            .filter(|session| !crate::persistent::is_persistent_session(session))
            .filter(|session| !searching || project_hit || matches_legacy(session))
            .collect();
        let cleanup_in_project: Vec<&crate::DebugCleanupFailure> = cleanup_visible
            .filter(|failure| {
                crate::projects::project_group_key(&failure.project) == key
                    && cleanup_matches(failure)
            })
            .into_iter()
            .collect();
        let registered = s.host_projects.iter().any(|entry| entry.key == key);
        if searching
            && !project_hit
            && objects.is_empty()
            && legacy_in_project.is_empty()
            && cleanup_in_project.is_empty()
        {
            continue;
        }
        if !searching && !registered && objects.is_empty() && legacy_in_project.is_empty() && cleanup_in_project.is_empty() {
            continue;
        }
        let count = objects.iter().map(|object| object.sessions.len()).sum::<usize>()
            + legacy_in_project.len()
            + cleanup_in_project.len();
        // 旧 tree.js:961：搜索时全展开（SEARCH_EXPANDED_MEMORY），不藏命中行。
        let expanded = searching || !s.host_project_collapsed.contains(&key);
        let child_active = objects.iter().any(|object| {
            object
                .sessions
                .iter()
                .any(|session| s.host_selected.as_deref() == Some(session.id.as_str()))
        }) || legacy_in_project
            .iter()
            .any(|session| s.host_selected.as_deref() == Some(session.id.as_str()))
            || cleanup_in_project
                .iter()
                .any(|failure| s.host_selected.as_deref() == Some(failure.session_id.as_str()));
        tree = tree.child(host_project_row(s, t, &key, &label, count, expanded, child_active));
        if !expanded {
            continue;
        }
        for object in objects {
            let Some(first) = object.sessions.first().copied() else { continue };
            let toggle_key = format!("{key}\u{0}{}", object.key);
            let default_expanded = object.sessions.len() > 1
                || object
                    .sessions
                    .iter()
                    .any(|session| s.host_selected.as_deref() == Some(session.id.as_str()));
            let object_expanded = if searching {
                true
            } else if s.host_object_collapsed.contains(&toggle_key) {
                false
            } else if s.host_object_expanded.contains(&toggle_key) {
                true
            } else {
                default_expanded
            };
            let selected_inside = object
                .sessions
                .iter()
                .any(|session| s.host_selected.as_deref() == Some(session.id.as_str()));
            let aggregate = object_aggregate_status(&object.sessions);
            tree = tree.child(host_object_row(
                s,
                t,
                &key,
                &object.key,
                first,
                &object.sessions,
                aggregate,
                object_expanded,
                selected_inside,
                default_expanded,
            ));
            if object_expanded {
                for session in &object.sessions {
                    tree = tree.child(host_topic_row(s, session, t));
                }
            }
        }
        for session in legacy_in_project {
            tree = tree.child(host_session_row(s, session, t));
        }
        for failure in cleanup_in_project {
            tree = tree.child(host_cleanup_failure_row(s, failure, t));
        }
    }
    // R1 item 20：乐观「打开中」行（旧 tree.js:1550,1573-1580）。
    for optimistic in &s.host_optimistic {
        tree = tree.child(host_optimistic_row(optimistic, t));
    }
    tree
}

fn object_aggregate_status(sessions: &[&host_source::SessionInfo]) -> crate::persistent::TopicStatusKind {
    use crate::persistent::TopicStatusKind::*;
    let mut result = Offline;
    for session in sessions {
        let kind = crate::persistent::topic_status(session).kind;
        result = match (result, kind) {
            (_, Active) => Active,
            (Active, _) => Active,
            (_, Interrupted) | (Interrupted, _) => Interrupted,
            (_, Opening) => Opening,
            (Opening, _) => Opening,
            (_, Error) => Error,
            (Error, _) => Error,
            _ => Offline,
        };
    }
    result
}

fn host_object_row(
    s: &State,
    t: &tokens::Tokens,
    project: &str,
    object_key: &str,
    first: &host_source::SessionInfo,
    sessions: &[&host_source::SessionInfo],
    aggregate: crate::persistent::TopicStatusKind,
    expanded: bool,
    selected_inside: bool,
    default_expanded: bool,
) -> El {
    let toggle_key = format!("{project}\u{0}{object_key}");
    let object_key_toggle = toggle_key.clone();
    let object_key_hover = toggle_key.clone();
    let hovered = s.tree_hover_project.as_deref() == Some(toggle_key.as_str());
    let name = crate::persistent::object_label(first);
    let hint = crate::persistent::object_endpoint_hint(first);
    let accessibility = format!(
        "{} {}（{} 个主题）",
        name,
        hint,
        sessions.len()
    );
    let icon_color = if selected_inside { t.accent } else { t.text2 };
    let dot_color = crate::persistent::status_dot_color(aggregate, t);
    let icon_path = if first.session_type == "ssh" {
        icons::SERVER_OBJECT
    } else {
        icons::CHIP_OBJECT
    };
    row()
        .key(format!("host-object-{project}-{object_key}"))
        .w_full()
        .h(32.0)
        .pl(20.0)
        .pr(8.0)
        .radius(10.0)
        .fill(if hovered { t.hover } else { Color::TRANSPARENT })
        .items_center()
        .gap(6.0)
        .hover_fill(t.hover)
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            // 浏览对象只切换展开/折叠，不改选中路由、不发 Host 命令。
            let is_expanded = if s.host_object_collapsed.contains(&object_key_toggle) {
                false
            } else if s.host_object_expanded.contains(&object_key_toggle) {
                true
            } else {
                default_expanded
            };
            if is_expanded {
                s.host_object_expanded.remove(&object_key_toggle);
                s.host_object_collapsed.insert(object_key_toggle.clone());
            } else {
                s.host_object_collapsed.remove(&object_key_toggle);
                s.host_object_expanded.insert(object_key_toggle.clone());
            }
        })
        .on_hover_change(move |s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.tree_hover_project = Some(object_key_hover.clone());
            } else if s.tree_hover_project.as_deref() == Some(object_key_hover.as_str()) {
                s.tree_hover_project = None;
            }
        })
        .child(
            el()
                .w(14.0)
                .h(20.0)
                .center()
                .child(if hovered {
                    let tri = icons::tri_down(8.0, 7.0, t.text3);
                    if expanded { tri } else { tri.rotate(-std::f32::consts::FRAC_PI_2) }
                } else {
                    icons::icon(icon_path, 13.0, icon_color)
                }),
        )
        .child(
            text(name)
                .font(tokens::UI_14)
                .color(if selected_inside { t.text1 } else { t.text2 })
                .max_lines(1)
                .truncate()
                .grow(1.0),
        )
        .child(
            row()
                .items_center()
                .gap(5.0)
                .child(crate::icons::dot(5.0, dot_color))
                .child(
                    text(hint)
                        .font(tokens::MONO_11)
                        .color(t.text3)
                        .max_lines(1)
                        .truncate(),
                ),
        )
}

fn host_topic_row(s: &State, session: &host_source::SessionInfo, t: &tokens::Tokens) -> El {
    let selected = s.host_selected.as_deref() == Some(session.id.as_str());
    let hovered = s.host_session_hover.as_deref() == Some(session.id.as_str());
    let status = crate::persistent::topic_status(session);
    let dot_color = crate::persistent::status_dot_color(status.kind, t);
    let label_color = crate::persistent::status_label_color(status.kind, t);
    let name = crate::persistent::topic_label(session);
    let time_label = crate::persistent::relative_time_label(session.opened_at);
    let status_text = if status.label.is_empty() {
        time_label.clone()
    } else {
        status.label.clone()
    };
    let accessibility = format!(
        "{}（{}）{}",
        name,
        crate::persistent::object_label(session),
        if status.label.is_empty() { time_label.clone() } else { status.label.clone() }
    );
    let id = session.id.clone();
    let id_hover = session.id.clone();
    let id_menu = session.id.clone();
    row()
        .key(format!("host-session-{}", session.id))
        .w_full()
        .h(34.0)
        .pl(38.0)
        .pr(8.0)
        .radius(10.0)
        .border_sides([2.0, 0.0, 2.0, 0.0], if selected { t.accent } else { Color::TRANSPARENT })
        .fill(if selected {
            t.accent_soft
        } else if hovered {
            t.hover
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(t.hover)
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .items_center()
        .gap(6.0)
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .opacity(if session.state == "opening" { 0.75 } else { 1.0 })
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            let _ = activate_host_session(s, &id);
            s.sidebar_drawer_open = false;
            s.host_menu = None;
            s.project_menu = None;
            s.host_rename_inline = None;
            s.rename_failed = None;
        })
        .on_hover_change(move |s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.host_session_hover = Some(id_hover.clone());
            } else if s.host_session_hover.as_deref() == Some(id_hover.as_str()) {
                s.host_session_hover = None;
            }
        })
        .on_secondary_press(move |s: &mut State, p: rune::PointerPress, _tx: &mut rune::Tx| {
            s.project_menu = None;
            s.rename_failed = None;
            s.host_menu = Some((id_menu.clone(), p.x, p.y));
        })
        .child(
            el()
                .w(10.0)
                .h(20.0)
                .center()
                .child(crate::icons::dot(6.0, dot_color).key(format!("topic-status-dot-{}", session.id))),
        )
        .child(
            text(name)
                .font(tokens::UI_14_MED)
                .color(if selected { t.accent_ink } else { t.text1 })
                .max_lines(1)
                .truncate()
                .grow(1.0),
        )
        .child(
            text(status_text)
                .key(format!("topic-status-label-{}", session.id))
                .font(tokens::UI_11)
                .color(if selected && status.kind == crate::persistent::TopicStatusKind::Active {
                    label_color
                } else if status.label.is_empty() {
                    t.text3
                } else {
                    label_color
                })
                .max_lines(1),
        )
}

fn host_project_row(
    s: &State,
    t: &tokens::Tokens,
    project: &str,
    label: &str,
    count: usize,
    expanded: bool,
    child_active: bool,
) -> El {
    let hovered = s.tree_hover_project.as_deref() == Some(project);
    let project_for_toggle = project.to_string();
    let project_for_hover = project.to_string();
    let project_for_menu = project.to_string();
    // 只有已注册（且非旧数据）的项目组标题可原地改名；未分组/未知键不可编辑。
    let editable = s
        .host_projects
        .iter()
        .any(|entry| entry.key == project && !entry.legacy);
    let editing = s.project_rename_inline.as_ref().is_some_and(|(key, _)| key == project);
    let icon_color = if child_active { t.accent } else { t.text3 };
    // 旧 window.html:467-475：文件夹常驻，悬停换三角（展开时旋转 90°）；文件夹只在子会话被选中时 accent。
    let lead = if hovered {
        let tri = icons::tri_down(8.0, 7.0, t.text3);
        el().w(16.0).h(20.0).center().child(if expanded { tri } else { tri.rotate(-std::f32::consts::FRAC_PI_2) })
    } else {
        el().w(16.0).h(20.0).center().child(if expanded {
            icons::folder_open(16.0, icon_color)
        } else {
            icons::icon16(icons::FOLDER_CLOSED, 16.0, icon_color, 1.0)
        })
    };
    let mut row = row()
        .key(format!("host-project-{project}"))
        .w_full()
        .h(32.0)
        .pl(9.0)
        .pr(5.0)
        .radius(12.0)
        .border_sides([0.0, 3.0, 0.0, 3.0], Color::TRANSPARENT)
        .fill(if hovered { t.hover } else { Color::TRANSPARENT })
        .items_center()
        .gap(6.0)
        .hover_fill(t.hover)
        .focusable(true)
        .role("treeitem")
        .label(project.to_string())
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            if crate::private_shell::connected() {
                s.bench.set_active_project("");
                s.set_logic_project("");
                if let Some(hub) = &s.host_hub {
                    crate::private_shell::request_selection(project_for_toggle.clone(), hub.clone());
                }
            }
            if s.host_project_collapsed.contains(&project_for_toggle) {
                s.host_project_collapsed.remove(&project_for_toggle);
            } else {
                s.host_project_collapsed.insert(project_for_toggle.clone());
            }
        })
        .on_hover_change(move |s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.tree_hover_project = Some(project_for_hover.clone());
            } else if s.tree_hover_project.as_deref() == Some(project_for_hover.as_str()) {
                s.tree_hover_project = None;
            }
        })
        .child(lead);
    let name_node = if editing {
        let edit = &s.project_rename_inline.as_ref().expect("project rename").1;
        text_input(edit, tokens::UI_14_MED)
            .key(format!("project-rename-inline-{project}"))
            .grow(1.0)
            .h(24.0)
            .px(6.0)
            .radius(4.0)
            .fill(t.bg1)
            .border(1.0, t.accent)
            .border_dash(4.0, 3.0)
            .color(t.text1)
            .align_y(Align::Center)
            .autofocus()
            .on_edit(|s: &mut State| &mut s.project_rename_inline.as_mut().expect("project rename").1)
            .on_input_key(|s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
                match ev.key {
                    rune::Key::Enter => {
                        crate::host_adapter::host_submit_project_rename(s);
                        true
                    }
                    rune::Key::Escape => {
                        s.project_rename_inline = None;
                        true
                    }
                    _ => false,
                }
            })
            // 失焦提交；点击输入框外任意位置也提交（Enter/失焦/外点三条路径幂等）。
            .on_focus_change(|s: &mut State, focused, _tx: &mut rune::Tx| {
                if !focused && s.project_rename_inline.is_some() {
                    crate::host_adapter::host_submit_project_rename(s);
                }
            })
            .on_any_press(|s: &mut State, btn, p, _tx: &mut rune::Tx| {
                if btn == rune::PointerButton::Primary
                    && (p.x < 0.0 || p.y < 0.0 || p.x > p.w || p.y > p.h)
                    && s.project_rename_inline.is_some()
                {
                    crate::host_adapter::host_submit_project_rename(s);
                }
            })
    } else {
        text(label.to_string()).font(tokens::UI_14).color(t.text1).max_lines(1).grow(1.0)
    };
    row = row.child(name_node);
    if editable {
        row = row.on_secondary_press(move |s: &mut State, p: rune::PointerPress, _tx: &mut rune::Tx| {
            s.host_menu = None;
            s.host_rename_inline = None;
            s.project_menu = Some((project_for_menu.clone(), p.x, p.y));
        });
    }
    if hovered {
        // 旧 window.html:450-456：计数与 ⋯ 只在悬停出现。
        row = row.child(text(count.to_string()).font(tokens::UI_11).color(t.text3));
        row = row.child(
            el().key(format!("host-project-menu-{project}"))
                .size(20.0, 20.0)
                .center()
                .role("button")
                .label(format!("{} 菜单", project))
                .child(text("⋯").font(tokens::UI_14).color(t.text3)),
        );
    }
    row
}

fn host_session_row(s: &State, session: &host_source::SessionInfo, t: &tokens::Tokens) -> El {
    if session.is_debug() {
        return host_debug_session_row(s, session, t);
    }
    let selected = s.host_selected.as_deref() == Some(session.id.as_str());
    let hovered = s.host_session_hover.as_deref() == Some(session.id.as_str());
    // Host 确认前状态未知：点用 warn，不显示在线/失败/打开中等过期状态。
    let known = crate::startup::confirmed(s);
    let dot = if known { session_state_dot(session, t) } else { t.warn };
    let (origin_label, origin_bg, origin_fg) = origin_badge(session, t);
    let id = session.id.clone();
    let id_for_hover = session.id.clone();
    let id_for_menu = session.id.clone();
    let id_for_key = session.id.clone();
    let id_for_drag = session.id.clone();
    let editing = s.host_rename_inline.as_ref().is_some_and(|(eid, _)| eid == &session.id);
    let failed = known && session.state == "error";
    let rename_failed = s.rename_failed.as_deref() == Some(session.id.as_str());
    let dragging = s.host_drag_id.as_deref() == Some(session.id.as_str());
    let is_drop = s.host_drop_id.as_deref() == Some(session.id.as_str());
    let accessibility = format!("{}（{}）", session.title(), session.endpoint());

    let name_node: El = if editing {
        let edit = &s.host_rename_inline.as_ref().expect("rename").1;
        text_input(edit, tokens::UI_14_MED)
            .key(format!("host-rename-inline-{}", session.id))
            .w(240.0)
            .h(22.0)
            .px(6.0)
            .radius(4.0)
            .fill(t.bg1)
            .border(1.0, t.accent)
            .border_dash(4.0, 3.0)
            .color(t.text1)
            .align_y(Align::Center)
            .autofocus()
            .on_edit(|s: &mut State| &mut s.host_rename_inline.as_mut().expect("rename").1)
            .on_input_key(|s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
                match ev.key {
                    rune::Key::Enter => {
                        commit_inline_rename(s);
                        true
                    }
                    rune::Key::Escape => {
                        s.host_rename_inline = None;
                        true
                    }
                    _ => false,
                }
            })
            // 点击行内输入框之外的任意位置取消（被动观察，不吞掉这一次点击）。
            .on_any_press(|s: &mut State, btn, p, _tx: &mut rune::Tx| {
                if btn == rune::PointerButton::Primary
                    && (p.x < 0.0 || p.y < 0.0 || p.x > p.w || p.y > p.h)
                {
                    s.host_rename_inline = None;
                }
            })
            .on_focus_change(|s: &mut State, focused, _tx: &mut rune::Tx| {
                if !focused {
                    s.host_rename_inline = None;
                }
            })
    } else {
        text(session.title())
            .font(tokens::UI_14_MED)
            .color(t.text1)
            .truncate()
            .grow(1.0)
    };

    let mut row_el = col()
        .key(format!("host-session-{}", session.id))
        .w_full()
        .h(46.0)
        .pl(31.0)
        .pr(5.0)
        .py(3.0)
        .radius(12.0)
        .border_sides([0.0, 3.0, 0.0, 3.0], Color::TRANSPARENT)
        .fill(if selected || hovered { t.hover } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .justify_center()
        .gap(1.0)
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .opacity(if dragging { 0.45 } else if session.state == "opening" { 0.7 } else { 1.0 })
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            let _ = activate_host_session(s, &id);
            s.host_menu = None;
            s.project_menu = None;
            s.host_rename_inline = None;
            s.rename_failed = None;
        })
        .on_drag(move |s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| {
            // R1 item 20：旧 tree.js:1500-1508 的拖动排序。
            match d.phase {
                rune::Phase::Down => {
                    s.host_drag_id = Some(id_for_drag.clone());
                    s.host_drag_from = s.host_sessions.iter().position(|x| x.id == id_for_drag).unwrap_or(0);
                }
                rune::Phase::Move => {
                    if s.host_drag_id.is_some() {
                        let delta = (d.dy / 48.0).round() as i32;
                        let target = (s.host_drag_from as i32 + delta).clamp(0, s.host_sessions.len().saturating_sub(1) as i32) as usize;
                        let target_id = s.host_sessions.get(target).map(|x| x.id.clone());
                        s.host_drop_id = target_id.filter(|tid| tid != &id_for_drag);
                    }
                }
                rune::Phase::Up => {
                    if let Some(target_id) = s.host_drop_id.take() {
                        if let (Some(from), Some(to)) = (
                            s.host_sessions.iter().position(|x| x.id == id_for_drag),
                            s.host_sessions.iter().position(|x| *x.id == target_id),
                        ) {
                            let item = s.host_sessions.remove(from);
                            let to = if from < to { to.saturating_sub(1) } else { to };
                            s.host_sessions.insert(to, item);
                        }
                    }
                    s.host_drag_id = None;
                }
            }
        })
        .on_hover_change(move |s: &mut State, over: bool, tx: &mut rune::Tx| {
            if over {
                s.host_session_hover = Some(id_for_hover.clone());
                if s.hovercard_show.as_deref() == Some(id_for_hover.as_str()) {
                    s.hovercard_hide_at = None;
                } else if s.hovercard_pending.as_ref().map(|(i, _)| i) != Some(&id_for_hover) {
                    s.hovercard_pending = Some((id_for_hover.clone(), s.now + 0.8));
                    s.hovercard_show = None;
                    tx.wake_at(s.now + 0.8);
                }
            } else {
                if s.host_session_hover.as_deref() == Some(id_for_hover.as_str()) {
                    s.host_session_hover = None;
                }
                if s.hovercard_pending.as_ref().is_some_and(|(i, _)| i == &id_for_hover) {
                    s.hovercard_pending = None;
                }
                if s.hovercard_show.as_deref() == Some(id_for_hover.as_str()) {
                    s.hovercard_hide_at = Some(s.now + 0.2);
                    tx.wake_at(s.now + 0.2);
                }
            }
        })
        .on_pointer_move_local(move |s: &mut State, ev: rune::PointerEvent, _tx: &mut rune::Tx| {
            // 旧 placeHoverCard 的锚点取行矩形；这里用指针窗坐标近似。
            s.hovercard_anchor = (if ev.window_x > 0.0 { ev.window_x } else { s.sidebar_width }, ev.window_y);
        })
        .on_secondary_press(move |s: &mut State, p: rune::PointerPress, _tx: &mut rune::Tx| {
            s.project_menu = None;
            s.host_rename_inline = None;
            s.host_menu = Some((id_for_menu.clone(), p.x, p.y));
        })
        .on_key(move |s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
            if is_rename_key(ev) {
                if !crate::startup::can_operate(s) {
                    return true;
                }
                if let Some(session) = s.host_sessions.iter().find(|x| x.id == id_for_key).cloned() {
                    s.host_menu = None;
                    s.host_rename_inline = Some((session.id.clone(), TextEdit::new(session.name.clone())));
                }
                return true;
            }
            false
        });
    if is_drop {
        row_el = row_el.box_shadow(Shadow { x: 0.0, y: 2.0, blur: 0.0, spread: 0.0, color: t.accent, inset: true });
    }
    if failed || rename_failed {
        // 旧 tree.js:1549：失败行左侧 danger 竖条；用 inset shadow，保留 3px 透明 paint inset。
        row_el = row_el.box_shadow(Shadow { x: 2.0, y: 0.0, blur: 0.0, spread: 0.0, color: t.danger, inset: true });
    }
    let mut top = row()
        .h(20.0)
        .w_full()
        .items_center()
        .gap(6.0)
        .child(
            el().key(format!("origin-badge-{}", session.id))
                .h(16.0)
                .min_w(16.0)
                .px(5.0)
                .radius(5.0)
                .fill(origin_bg)
                .center()
                .child(text(origin_label).font(tokens::UI_10_STRONG).color(origin_fg)),
        )
        .child(el().w(16.0).h(20.0).center().child(icons::dot(6.0, dot)))
        .child(name_node);
    // 旧 SSH 卡片 aside：.dsl-key-status（managed/external/warn）与 hostkey 警示点。
    if known && session.session_type == "ssh" && !session.key_status.is_empty() {
        let (label, fg, bg) = match session.key_status.as_str() {
            "managed" => ("托管密钥", t.success_ink, t.success_soft),
            "external" => ("已有密钥", t.agent, t.agent_soft),
            "needs-reauthorization" => ("需重新授权", t.warn, t.warn_soft),
            _ => ("密钥", t.text2, t.bg2),
        };
        top = top.child(
            el().key("tree-key-status")
                .h(18.0)
                .px(6.0)
                .radius(4.0)
                .fill(bg)
                .center()
                .child(text(label).font(tokens::UI_10_5).color(fg)),
        );
    }
    if known && session.host_key_notice {
        top = top.child(
            el().key("tree-hostkey-warn")
                .size(16.0, 16.0)
                .radius(4.0)
                .fill(t.warn_soft)
                .center()
                .help("主机密钥已变更")
                .child(text("!").font(tokens::UI_10_STRONG).color(t.warn)),
        );
    }
    if known && session.state == "opening" {
        top = top.child(
            el().key("tree-opening-pill")
                .px(6.0)
                .h(18.0)
                .radius(9.0)
                .fill(t.bg3)
                .center()
                .child(text("打开中").font(tokens::UI_11).color(t.warn)),
        );
    }
    if failed {
        top = top.child(
            el().key("tree-error-pill")
                .px(6.0)
                .h(18.0)
                .radius(9.0)
                .fill(t.bg3)
                .center()
                .child(text("打开失败").font(tokens::UI_11).color(t.danger)),
        );
    }
    row_el.child(top).child(
        text(session.endpoint())
            .font(tokens::UI_12)
            .color(t.text3)
            .truncate(),
    )
}

/// 调试行状态点只按 link.state 选色（online 绿 / offline 警示 / 未知灰），
/// 不按生命周期 state 或 presence 选绿；session open 仍是独立生命周期。
fn debug_row_dot_color(
    debug: Option<&host_source::DebugSessionInfo>,
    state: &str,
    t: &tokens::Tokens,
) -> Color {
    if let Some(debug) = debug {
        return match debug.link_state.as_str() {
            "online" => t.success,
            "offline" => t.warn,
            _ => t.text3,
        };
    }
    match state {
        "open" => t.success,
        "opening" => t.warn,
        "error" => t.danger,
        _ => t.text3,
    }
}

/// debug 会话行：默认只读但可被选中查看；无内联动作按钮、无右键/拖拽/重命名。
/// 接管期间常驻 `已接管` 徽标（即使切换到其他会话也保留，提醒 Agent 控制已被阻塞）。
fn host_debug_session_row(s: &State, session: &host_source::SessionInfo, t: &tokens::Tokens) -> El {
    let (origin_label, origin_bg, origin_fg) = origin_badge(session, t);
    let debug = session.debug.as_ref();
    let taken_over = debug.is_some_and(|debug| debug.takeover_active());
    let dot = debug_row_dot_color(debug, session.state.as_str(), t);
    let selected = s.host_selected.as_deref() == Some(session.id.as_str());
    let hovered = s.host_session_hover.as_deref() == Some(session.id.as_str());
    let accessibility = format!("调试会话 {}（{}）", session.title(), session.endpoint());
    let summary = debug
        .map(|debug| debug.summary())
        .unwrap_or_else(|| session.endpoint());
    let click_id = session.id.clone();
    let hover_id = session.id.clone();
    col()
        .key(format!("host-debug-session-{}", session.id))
        .w_full()
        .h(46.0)
        .pl(31.0)
        .pr(5.0)
        .py(3.0)
        .radius(12.0)
        .border_sides([0.0, 3.0, 0.0, 3.0], Color::TRANSPARENT)
        .fill(if selected || hovered { t.hover } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .justify_center()
        .gap(1.0)
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            select_host_session(s, &click_id);
            s.host_menu = None;
            s.project_menu = None;
            s.host_rename_inline = None;
            s.rename_failed = None;
        })
        .on_hover_change(move |s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.host_session_hover = Some(hover_id.clone());
            } else if s.host_session_hover.as_deref() == Some(hover_id.as_str()) {
                s.host_session_hover = None;
            }
        })
        .child(
            row()
                .h(20.0)
                .w_full()
                .items_center()
                .gap(6.0)
                .child(
                    el().key(format!("origin-badge-{}", session.id))
                        .h(16.0)
                        .min_w(16.0)
                        .px(5.0)
                        .radius(5.0)
                        .fill(origin_bg)
                        .center()
                        .child(text(origin_label).font(tokens::UI_10_STRONG).color(origin_fg)),
                )
                .child(el().w(16.0).h(20.0).center().child(icons::dot(6.0, dot).key("debug-row-dot")))
                .child(text(session.title()).font(tokens::UI_14_MED).color(t.text1).truncate().grow(1.0))
                .child(
                    el().key("debug-readonly-badge")
                        .h(18.0)
                        .px(6.0)
                        .radius(9.0)
                        .fill(if taken_over { t.human_soft } else { t.bg3 })
                        .center()
                        .child(
                            text(if taken_over { "已接管" } else { "只读" })
                                .font(tokens::UI_11)
                                .color(if taken_over { t.human } else { t.text3 }),
                        ),
                ),
        )
        .child(text(summary).font(tokens::UI_12).color(t.text3).truncate())
}

/// 清理未确认的调试会话行：即使已切到其它会话或 Host 列表不再返回该行，
/// 仍在侧栏保留可重新选中的本地现场行；无内联动作按钮。
fn host_cleanup_failure_row(
    s: &State,
    failure: &crate::DebugCleanupFailure,
    t: &tokens::Tokens,
) -> El {
    let selected = s.host_selected.as_deref() == Some(failure.session_id.as_str());
    let hovered = s.host_session_hover.as_deref() == Some(failure.session_id.as_str());
    let title = if failure.name.trim().is_empty() {
        failure.session_id.clone()
    } else {
        failure.name.clone()
    };
    let detail = if failure.reason.is_empty() {
        failure.code.clone()
    } else {
        format!("{} · {}", failure.code, failure.reason)
    };
    let summary = if failure.device_ref.is_empty() {
        detail.clone()
    } else {
        format!("{} · {}", failure.device_ref, detail)
    };
    let accessibility = format!("调试会话 {}（清理未确认：{}）", title, detail);
    let click_id = failure.session_id.clone();
    let hover_id = failure.session_id.clone();
    col()
        .key(format!("host-debug-session-{}", failure.session_id))
        .w_full()
        .h(46.0)
        .pl(31.0)
        .pr(5.0)
        .py(3.0)
        .radius(12.0)
        .border_sides([0.0, 3.0, 0.0, 3.0], Color::TRANSPARENT)
        .fill(if selected || hovered { t.hover } else { Color::TRANSPARENT })
        .hover_fill(t.hover)
        .justify_center()
        .gap(1.0)
        .focusable(true)
        .role("treeitem")
        .label(accessibility)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            select_host_session(s, &click_id);
            s.host_menu = None;
            s.project_menu = None;
            s.host_rename_inline = None;
            s.rename_failed = None;
        })
        .on_hover_change(move |s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.host_session_hover = Some(hover_id.clone());
            } else if s.host_session_hover.as_deref() == Some(hover_id.as_str()) {
                s.host_session_hover = None;
            }
        })
        .child(
            row()
                .h(20.0)
                .w_full()
                .items_center()
                .gap(6.0)
                .child(
                    el().key(format!("origin-badge-{}", failure.session_id))
                        .h(16.0)
                        .min_w(16.0)
                        .px(5.0)
                        .radius(5.0)
                        .fill(t.bg3)
                        .center()
                        .child(text("调试").font(tokens::UI_10_STRONG).color(t.text2)),
                )
                .child(el().w(16.0).h(20.0).center().child(icons::dot(6.0, t.warn).key("debug-row-dot")))
                .child(text(title).font(tokens::UI_14_MED).color(t.text1).truncate().grow(1.0))
                .child(
                    el().key("debug-cleanup-badge")
                        .h(18.0)
                        .px(6.0)
                        .radius(9.0)
                        .fill(t.danger_soft)
                        .center()
                        .child(text("清理未确认").font(tokens::UI_11).color(t.danger)),
                ),
        )
        .child(text(summary).font(tokens::UI_12).color(t.text3).truncate())
}

fn debug_badge(key: &'static str, label: &'static str, fg: Color, bg: Color, _t: &tokens::Tokens) -> El {
    el()
        .key(key)
        .h(22.0)
        .px(8.0)
        .radius(999.0)
        .fill(bg)
        .center()
        .child(text(label).font(tokens::UI_11).color(fg))
}

fn debug_status_chip(key: &'static str, label: String, fg: Color, bg: Color, _t: &tokens::Tokens) -> El {
    el()
        .key(key)
        .h(22.0)
        .px(8.0)
        .radius(999.0)
        .fill(bg)
        .center()
        .child(text(label).font(tokens::UI_11).color(fg))
}

/// PR-B 动作按钮：tone 0 次按钮 / 1 主按钮 / 2 危险按钮；禁用时保留原标签。
fn debug_action_button(
    key: &'static str,
    label: &'static str,
    tone: u8,
    enabled: bool,
    t: &tokens::Tokens,
    action: fn(&mut State),
) -> El {
    let mut button = el()
        .key(key)
        .h(28.0)
        .px(10.0)
        .radius(8.0)
        .center()
        .focusable(enabled)
        .role("button")
        .label(label);
    button = match tone {
        1 => button.fill(if enabled { t.accent } else { t.bg3 }).border(0.5, t.accent),
        2 => button.fill(if enabled { t.danger_soft } else { t.bg3 }).border(0.5, if enabled { t.danger } else { t.border4 }),
        _ => button.fill(t.bg1).border(0.5, t.border4),
    };
    if enabled {
        button = match tone {
            1 => button.hover_fill(t.accent_hover).hover_border(t.accent_hover),
            2 => button.hover_fill(t.danger_soft),
            _ => button.hover_fill(t.bg2),
        };
    } else {
        button = button.disabled(true).opacity(0.55);
    }
    let color = if tone == 1 && enabled {
        Color::WHITE
    } else if !enabled {
        t.text3
    } else if tone == 2 {
        t.danger
    } else {
        t.text1
    };
    button
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            if enabled {
                action(s);
            }
        })
        .child(text(label).font(tokens::UI_12).color(color))
}

fn debug_field_value(key: &'static str, value: String, t: &tokens::Tokens) -> El {
    row()
        .key(key)
        .grow(1.0)
        .h(29.0)
        .px(8.0)
        .radius(8.0)
        .border(0.5, t.border4)
        .fill(t.bg1)
        .items_center()
        .child(
            text(value)
                .font(tokens::MONO_12)
                .color(t.text1)
                .max_lines(1)
                .truncate(),
        )
}

fn debug_confirm_value_row(
    key: &'static str,
    label: &'static str,
    value: String,
    t: &tokens::Tokens,
) -> El {
    modal_field(label, debug_field_value(key, value, t), t)
}

fn debug_confirm_modal(s: &State, t: &tokens::Tokens, win_h: f32) -> Option<El> {
    let confirm = s.debug_confirm.as_ref()?;
    let session = host_session(s, &confirm.key.session_id)?;
    let debug = session.debug.as_ref()?;
    if confirm.key.generation != debug.generation
        || session.state != "open"
        || crate::host_adapter::takeover_key_from_debug(&session.id, debug) != confirm.key
    {
        return None;
    }
    let (title, consequence, submit_label) = match confirm.kind {
        crate::DebugConfirmKind::Takeover => ("接管调试会话", "接管后 Agent 控制将被拒绝", "确认接管"),
        crate::DebugConfirmKind::Disconnect => ("断开调试会话", "断开后保持当前 CPU 状态", "确认断开"),
    };
    let mut body = col()
        .key("debug-confirm-body")
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(8.0)
        .child(debug_confirm_value_row("debug-confirm-session", "会话", session.id.clone(), t))
        .child(debug_confirm_value_row("debug-confirm-device", "设备", debug.device_ref.clone(), t))
        .child(debug_confirm_value_row("debug-confirm-probe", "探针", debug.probe_ref.clone(), t))
        .child(debug_confirm_value_row(
            "debug-confirm-generation",
            "代次",
            confirm.key.generation.to_string(),
            t,
        ));
    if matches!(confirm.kind, crate::DebugConfirmKind::Takeover) {
        body = body
            .child(modal_field(
                "测点",
                input_control(&s.debug_takeover.measurement_point, tokens::UI_12, t)
                    .key("debug-confirm-measurement-point")
                    .label("测点")
                    .grow(1.0)
                    .placeholder("可选，如 TP12 / UART_TX", t.text3)
                    .on_edit(|s: &mut State| &mut s.debug_takeover.measurement_point),
                t,
            ))
            .child(modal_field(
                "测量意图",
                input_control(&s.debug_takeover.measurement_intent, tokens::UI_12, t)
                    .key("debug-confirm-measurement-intent")
                    .label("测量意图")
                    .grow(1.0)
                    .placeholder("可选，如核对停机现场或寄存器", t.text3)
                    .on_edit(|s: &mut State| &mut s.debug_takeover.measurement_intent),
                t,
            ));
    }
    body = body.child(
        text(consequence)
            .key("debug-confirm-consequence")
            .font(tokens::UI_12)
            .color(t.text1)
            .max_lines(2),
    );
    Some(
        col()
            .key("debug-confirm-overlay")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .fill(t.bg0.alpha(0.72))
            .backdrop_blur(2.0)
            .items_center()
            .pt((win_h * 0.12).max(12.0))
            .on_press(|s: &mut State, _tx: &mut rune::Tx| debug_confirm_cancel(s))
            .on_escape(|s: &mut State, _tx: &mut rune::Tx| debug_confirm_cancel(s))
            .child(
                col()
                    .key("debug-confirm-modal")
                    .w(420.0)
                    .radius(28.0)
                    .fill(t.bg2)
                    .box_shadow(shutdown_card_shadow(t)[0])
                    .box_shadow(shutdown_card_shadow(t)[1])
                    .box_shadow(shutdown_card_shadow(t)[2])
                    .child(
                        row()
                            .key("debug-confirm-head")
                            .w_full()
                            .h(48.0)
                            .pl(16.0)
                            .pr(16.0)
                            .gap(8.0)
                            .items_center()
                            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                            .child(text(title).font(tokens::UI_16_MED).color(t.text1)),
                    )
                    .child(body)
                    .child(
                        row()
                            .key("debug-confirm-foot")
                            .w_full()
                            .h(52.0)
                            .pl(16.0)
                            .pr(16.0)
                            .gap(8.0)
                            .justify_end()
                            .items_center()
                            .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                            .child(new_session_action_state(
                                "debug-confirm-cancel",
                                "取消",
                                false,
                                true,
                                t,
                                |s| debug_confirm_cancel(s),
                            ))
                            .child(new_session_action_state(
                                "debug-confirm-submit",
                                submit_label,
                                true,
                                true,
                                t,
                                |s| debug_confirm_accept(s),
                            )),
                    ),
            ),
    )
}

fn debug_handoff_row(
    key: &'static str,
    label: &'static str,
    value: String,
    badge: Option<(&'static str, &'static str, Color, Color)>,
    t: &tokens::Tokens,
) -> El {
    let mut value_row = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(6.0)
        .items_center()
        .flex_wrap();
    if let Some((badge_key, badge_text, fg, bg)) = badge {
        value_row = value_row.child(debug_badge(badge_key, badge_text, fg, bg, t));
    }
    value_row = value_row.child(
        text(value)
            .font(tokens::MONO_12)
            .color(t.text1)
            .max_lines(3)
            .grow(1.0),
    );
    row()
        .key(key)
        .w_full()
        .gap(10.0)
        .items_start()
        .child(
            text(label)
                .font(tokens::UI_12)
                .color(t.text2)
                .w(104.0)
                .max_lines(1),
        )
        .child(value_row)
}

/// item 243 PR-2：显式交还（`release`）后的结构化交接摘要卡片。
/// 明确区分本次读回 PC 与历史 PC（标旧），明确提示原任务未通知 / 图片未上传，
/// 支持一键复制结构化交接摘要，且绝不自动恢复 CPU。
fn debug_handoff_card(
    s: &State,
    key: &crate::debug_takeover::DebugTakeoverKey,
    slot: &crate::debug_takeover::DebugHandoffSlot,
    t: &tokens::Tokens,
) -> El {
    let handoff = &slot.summary;
    let copied = slot.copied_until > s.now;
    let copy_label = if copied { "已复制交接摘要" } else { "复制交接摘要" };
    let copy_payload = handoff.format_clipboard_text();
    let copy_key = key.clone();
    let status_label = handoff.status_badge_label();
    let (status_fg, status_bg) = match handoff.cpu_verdict() {
        crate::debug_takeover::HandoffCpuVerdict::ConfirmedHalted => (t.warn_ink, t.warn_soft),
        crate::debug_takeover::HandoffCpuVerdict::ConfirmedOther
        | crate::debug_takeover::HandoffCpuVerdict::Unconfirmed => (t.text2, t.bg3),
    };
    let copy_btn = el()
        .key("debug-handoff-copy")
        .h(26.0)
        .px(10.0)
        .radius(8.0)
        .fill(t.accent)
        .hover_fill(t.accent_hover)
        .border(0.5, t.accent)
        .center()
        .focusable(true)
        .role("button")
        .label(copy_label)
        .on_press(move |s: &mut State, tx: &mut rune::Tx| {
            tx.copy(copy_payload.clone());
            s.debug_takeover.mark_handoff_copied(
                &copy_key,
                s.now + crate::debug_takeover::HANDOFF_COPY_TTL_SECS,
            );
            s.mark_dirty(region::LOG | region::OBSERVE);
        })
        .child(text(copy_label).font(tokens::UI_12).color(Color::WHITE));

    let dismiss_btn = debug_action_button(
        "debug-handoff-dismiss",
        "收起",
        0,
        true,
        t,
        debug_dismiss_handoff,
    );

    let head = row()
        .key("debug-handoff-head")
        .w_full()
        .gap(8.0)
        .items_center()
        .flex_wrap()
        .child(
            text("交接摘要")
                .key("debug-handoff-title")
                .font(tokens::UI_14_MED)
                .color(t.text1),
        )
        .child(debug_status_chip(
            "debug-handoff-id",
            handoff.handoff_id.clone(),
            t.text1,
            t.bg1,
            t,
        ))
        .child(debug_badge(
            "debug-handoff-status",
            status_label,
            status_fg,
            status_bg,
            t,
        ))
        .child(el().grow(1.0))
        .child(copy_btn)
        .child(dismiss_btn);

    let mut notice = col()
        .key("debug-handoff-notice")
        .w_full()
        .px(10.0)
        .py(7.0)
        .gap(3.0)
        .radius(8.0)
        .fill(t.warn_soft)
        .border(0.5, t.border1.mix(t.warn, 0.4))
        .role("alert")
        .child(
            text(crate::debug_takeover::HANDOFF_DELIVERY_NOTICE)
                .key("debug-handoff-notice-text")
                .font(tokens::UI_12_STRONG)
                .color(t.warn_ink)
                .max_lines(2),
        );
    let extra_msg = handoff.delivery_message.trim();
    if !extra_msg.is_empty() && extra_msg != crate::debug_takeover::HANDOFF_DELIVERY_NOTICE {
        notice = notice.child(
            text(extra_msg.to_string())
                .key("debug-handoff-delivery-detail")
                .font(tokens::UI_11)
                .color(t.text2)
                .max_lines(2),
        );
    }

    let bp_diff_text = match handoff.breakpoint_diff.detail_line() {
        Some(detail) => format!("{}（{}）", handoff.breakpoint_diff.summary_line(), detail),
        None => handoff.breakpoint_diff.summary_line(),
    };
    let measurement_text = format!(
        "测点：{} · 测量意图：{}",
        handoff.measurement_point.as_deref().unwrap_or("未填写"),
        handoff.measurement_intent.as_deref().unwrap_or("未填写"),
    );

    let mut fields = col()
        .key("debug-handoff-fields")
        .w_full()
        .gap(6.0)
        .child(debug_handoff_row(
            "debug-handoff-identity",
            "会话 / 代次 / 停机",
            format!(
                "{} · 代次 {} · stopId {}",
                handoff.session_id,
                handoff.generation,
                handoff.stop_id.as_deref().unwrap_or("无"),
            ),
            None,
            t,
        ))
        .child(debug_handoff_row(
            "debug-handoff-cpu-pc",
            "CPU / 当前 PC",
            format!(
                "CPU {} · 当前 PC {}",
                handoff.cpu_display(),
                handoff.current_pc_display(),
            ),
            None,
            t,
        ));
    if let Some(hist_text) = handoff.historical_pc_display() {
        fields = fields.child(debug_handoff_row(
            "debug-handoff-historical-pc",
            "历史 PC（旧）",
            hist_text,
            Some(("debug-handoff-historical-pc-badge", "旧", t.warn_ink, t.warn_soft)),
            t,
        ));
    }
    fields = fields
        .child(debug_handoff_row(
            "debug-handoff-stop-reason",
            "停止原因",
            handoff.stop_reason_display(),
            None,
            t,
        ))
        .child(debug_handoff_row(
            "debug-handoff-bp-diff",
            "临时断点清理",
            bp_diff_text,
            None,
            t,
        ))
        .child(debug_handoff_row(
            "debug-handoff-measurement",
            "测点 / 测量意图",
            measurement_text,
            None,
            t,
        ));

    col()
        .key("debug-handoff-card")
        .w_full()
        .px(12.0)
        .py(10.0)
        .gap(8.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
        .child(head)
        .child(notice)
        .child(fields)
}

/// PR-B / item 243：选中的调试会话主区。消费观测投影与壳专用 `shell.debug.takeover` 读回：
/// 支持接管（带测点/测量意图）、暂停/恢复、单步、临时断点、运行至断点、断开与显式交还摘要；
/// 不开放新建/重连/普通断点/寄存器/内存/复位/烧录/实验，也不自动恢复 CPU 或停止 Agent 任务。
fn debug_pane(s: &State, t: &tokens::Tokens) -> Option<El> {
    let selected = s.host_selected.as_deref()?;
    let live_session = host_session(s, selected)
        .filter(|session| session.is_debug())
        .cloned();
    // 同 ID 新代次已回到观测列表时显示新行；否则才消费清理未确认快照。
    let cleanup = if live_session.is_none() {
        s.debug_cleanup_failed
            .as_ref()
            .filter(|failure| failure.session_id == selected)
            .cloned()
    } else {
        None
    };
    let session = if cleanup.is_some() { None } else { live_session };
    if cleanup.is_none() && session.is_none() {
        return None;
    }
    let id = selected.to_string();
    let cleanup_active = cleanup.is_some();
    let pending_op = s
        .debug_pending
        .as_ref()
        .filter(|pending| pending.key.session_id == id)
        .map(|pending| pending.op.clone());
    let pending = pending_op.is_some();
    let debug = session.as_ref().and_then(|session| session.debug.as_ref());
    let error = s
        .debug_error
        .as_ref()
        .filter(|error| error.session_id == id)
        .map(|error| (error.code.clone(), error.reason.clone()))
        .or_else(|| cleanup.as_ref().map(|failure| (failure.code.clone(), failure.reason.clone())));
    let generation = cleanup
        .as_ref()
        .map(|failure| failure.generation)
        .or_else(|| debug.map(|debug| debug.generation))
        .unwrap_or(0);
    let device_ref = cleanup
        .as_ref()
        .map(|failure| failure.device_ref.clone())
        .or_else(|| debug.map(|debug| debug.device_ref.clone()))
        .unwrap_or_default();
    let probe_ref = cleanup
        .as_ref()
        .map(|failure| failure.probe_ref.clone())
        .or_else(|| debug.map(|debug| debug.probe_ref.clone()))
        .unwrap_or_default();
    let agent = cleanup
        .as_ref()
        .map(|failure| failure.agent.clone())
        .or_else(|| debug.map(|debug| debug.agent.clone()))
        .unwrap_or_default();
    let state = session.as_ref().map(|session| session.state.as_str()).unwrap_or("open");
    let link_state = debug.map(|debug| debug.link_state.as_str()).unwrap_or("unknown");
    let stale = !cleanup_active && debug.is_some_and(|debug| debug.stale_marker());
    let takeover_active = debug.is_some_and(|debug| debug.takeover_active());
    let cpu_state = debug.map(|debug| debug.cpu_state.as_str()).unwrap_or("unknown");
    let cpu_halted = debug.is_some_and(|debug| debug.cpu_halted || debug.cpu_state == "halted");
    let occupancy = debug.map(|debug| debug.occupancy.as_str()).unwrap_or("unknown");
    let cpu_unknown = cleanup_active || stale || cpu_state.is_empty() || cpu_state == "unknown";
    let (cpu_label, cpu_fg, cpu_bg) = if cpu_unknown {
        ("CPU 未知", t.text3, t.bg3)
    } else if cpu_halted {
        ("CPU 已暂停", t.warn_ink, t.warn_soft)
    } else if cpu_state == "running" {
        ("CPU 运行中", t.success_ink, t.success_soft)
    } else {
        ("CPU 未知", t.text3, t.bg3)
    };
    let (occupancy_label, occupancy_fg, occupancy_bg) = if !cleanup_active && occupancy == "busy" {
        ("占用中", t.warn_ink, t.warn_soft)
    } else {
        ("占用未知", t.text3, t.bg3)
    };
    let online_clean = !cleanup_active
        && state == "open"
        && link_state == "online"
        && !stale
        && debug.is_none_or(|debug| !debug.stale_marker());
    let (origin_label, origin_bg, origin_fg) = match &session {
        Some(session) => origin_badge(session, t),
        None => ("调试".to_string(), t.bg3, t.text2),
    };
    let (badge_label, badge_fg, badge_bg) = if cleanup_active {
        ("清理未确认", t.danger, t.danger_soft)
    } else if pending && pending_op.as_deref() == Some("close") {
        ("断开中", t.warn_ink, t.warn_soft)
    } else if takeover_active {
        ("已接管", t.human, t.human_soft)
    } else {
        ("只读", t.text3, t.bg3)
    };

    let mut head = row()
        .key("debug-pane-head")
        .w_full()
        .h(40.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(10.0)
        .pr(10.0)
        .gap(8.0)
        .items_center()
        .child(
            el().key("origin-badge")
                .h(16.0)
                .min_w(16.0)
                .px(5.0)
                .radius(5.0)
                .fill(origin_bg)
                .center()
                .child(text(origin_label).font(tokens::UI_10_STRONG).color(origin_fg)),
        )
        .child(
            text(format!("调试会话 {id}"))
                .key("debug-pane-title")
                .font(tokens::UI_14_MED)
                .color(t.text1)
                .max_lines(1),
        )
        .child(debug_badge("debug-state-badge", badge_label, badge_fg, badge_bg, t));
    if pending {
        head = head.child(debug_badge("debug-pending-badge", "请求中", t.warn_ink, t.warn_soft, t));
    }
    head = head.child(el().grow(1.0));
    if !cleanup_active && !takeover_active {
        let can_open = !pending && state == "open" && generation > 0;
        head = head.child(debug_action_button(
            "debug-takeover-open",
            "主动接管…",
            1,
            can_open,
            t,
            |s| debug_confirm_open(s, crate::DebugConfirmKind::Takeover),
        ));
    }

    let mut status = row()
        .key("debug-status-strip")
        .w_full()
        .min_h(34.0)
        .px(10.0)
        .py(4.0)
        .gap(6.0)
        .flex_wrap()
        .items_center()
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .child(debug_status_chip("debug-cpu-badge", cpu_label.to_string(), cpu_fg, cpu_bg, t));
    if link_state == "online" {
        status = status.child(debug_status_chip("debug-link-badge", "在线".to_string(), t.success_ink, t.success_soft, t));
    } else if link_state == "offline" {
        status = status.child(debug_status_chip("debug-link-badge", "离线".to_string(), t.danger, t.danger_soft, t));
    }
    if stale {
        status = status.child(debug_status_chip("debug-stale-badge", "陈旧".to_string(), t.warn_ink, t.warn_soft, t));
    }
    status = status
        .child(debug_status_chip("debug-occupancy-badge", occupancy_label.to_string(), occupancy_fg, occupancy_bg, t))
        .child(debug_status_chip(
            "debug-generation-label",
            format!("代次 {generation}"),
            t.text2,
            t.bg1,
            t,
        ));
    if !device_ref.is_empty() {
        status = status.child(debug_status_chip(
            "debug-device-label",
            format!("设备 {device_ref}"),
            t.text2,
            t.bg1,
            t,
        ));
    }
    if !probe_ref.is_empty() {
        status = status.child(debug_status_chip(
            "debug-probe-label",
            format!("探针 {probe_ref}"),
            t.text2,
            t.bg1,
            t,
        ));
    }
    if !agent.is_empty() {
        status = status.child(debug_status_chip(
            "debug-agent-label",
            format!("Agent {agent}"),
            t.text2,
            t.bg1,
            t,
        ));
    }

    let mut page = col()
        .key("debug-pane")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg0)
        .child(head)
        .child(status);
    if takeover_active && !cleanup_active {
        let halt_enabled = !pending && online_clean && !cpu_halted;
        let resume_enabled = !pending && online_clean && cpu_halted;
        let step_enabled = !pending && online_clean && cpu_halted;
        let bp_enabled = !pending && online_clean;
        let close_enabled = !pending;
        let release_enabled = !pending;
        let takeover_info = debug.and_then(|d| d.takeover.as_ref());
        let mut bar = row()
            .key("debug-takeover-bar")
            .w_full()
            .min_h(46.0)
            .px(10.0)
            .py(6.0)
            .gap(8.0)
            .flex_wrap()
            .items_center()
            .fill(t.human_soft)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.human)
            .child(debug_badge("debug-takeover-badge", "已接管", Color::WHITE, t.human, t))
            .child(text("控制方 Human").font(tokens::UI_12_STRONG).color(t.text1));
        if let Some(handoff_id) = takeover_info.and_then(|info| info.handoff_id.as_deref()) {
            bar = bar.child(debug_status_chip(
                "debug-takeover-handoff-id",
                handoff_id.to_string(),
                t.text2,
                t.bg1,
                t,
            ));
        }
        if pending {
            bar = bar.child(debug_badge("debug-takeover-pending", "请求中", t.warn_ink, t.warn_soft, t));
        }
        let operations_verdict = if crate::startup::confirmed(s) {
            debug
                .map(|debug| debug.accepted_operations_verdict())
                .unwrap_or(host_source::AcceptedOperationsVerdict::Unknown)
        } else {
            // 读取失败/Host 未确认：不得沿用旧观测把已接受操作显示成静稳。
            host_source::AcceptedOperationsVerdict::Unknown
        };
        let (ops_label, ops_fg, ops_bg) = match operations_verdict {
            host_source::AcceptedOperationsVerdict::Pending => {
                ("尚有已接受操作未结束", t.warn_ink, t.warn_soft)
            }
            host_source::AcceptedOperationsVerdict::TransportConfirmed => {
                ("传输已确认", t.success_ink, t.success_soft)
            }
            host_source::AcceptedOperationsVerdict::Settled => {
                ("已静稳", t.success_ink, t.success_soft)
            }
            host_source::AcceptedOperationsVerdict::Unknown => ("操作状态未知", t.text3, t.bg3),
        };
        bar = bar.child(debug_status_chip(
            "debug-takeover-operations",
            ops_label.to_string(),
            ops_fg,
            ops_bg,
            t,
        ));
        bar = bar
            .child(el().grow(1.0))
            .child(debug_action_button("debug-halt", "暂停 CPU", 0, halt_enabled, t, |s| {
                let _ = debug_request(s, "halt");
            }))
            .child(debug_action_button("debug-resume", "恢复运行", 0, resume_enabled, t, |s| {
                let _ = debug_request(s, "resume");
            }))
            .child(debug_action_button("debug-step", "单步", 0, step_enabled, t, |s| {
                let _ = debug_request_step(s);
            }))
            .child(debug_action_button("debug-disconnect", "断开", 2, close_enabled, t, |s| {
                debug_confirm_open(s, crate::DebugConfirmKind::Disconnect);
            }))
            .child(debug_action_button("debug-release", "交还 Agent", 0, release_enabled, t, |s| {
                let _ = debug_request(s, "release");
            }));
        page = page.child(bar);

        if let Some(info) = takeover_info {
            if info.measurement_point.is_some() || info.measurement_intent.is_some() {
                let mut meas = row()
                    .key("debug-takeover-measurement")
                    .w_full()
                    .min_h(28.0)
                    .px(10.0)
                    .py(4.0)
                    .gap(10.0)
                    .flex_wrap()
                    .items_center()
                    .fill(t.bg2)
                    .border_sides([0.0, 0.0, 0.5, 0.0], t.border1);
                if let Some(point) = info.measurement_point.as_deref() {
                    meas = meas.child(
                        text(format!("测点：{point}"))
                            .key("debug-takeover-measurement-point")
                            .font(tokens::UI_12)
                            .color(t.text1),
                    );
                }
                if let Some(intent) = info.measurement_intent.as_deref() {
                    meas = meas.child(
                        text(format!("测量意图：{intent}"))
                            .key("debug-takeover-measurement-intent")
                            .font(tokens::UI_12)
                            .color(t.text2),
                    );
                }
                page = page.child(meas);
            }
        }

        let bp_key = crate::debug_takeover::DebugTakeoverKey::new(
            id.clone(),
            generation,
            takeover_info.and_then(|info| info.handoff_id.clone()),
        );
        let bp_draft = s.debug_takeover.bp_draft(&bp_key);
        let len_label = if bp_draft.length == 2 { "2B" } else { "4B" };
        let address_edit_key = bp_key.clone();
        let timeout_edit_key = bp_key.clone();
        let bp_bar = row()
            .key("debug-takeover-bp-bar")
            .w_full()
            .min_h(40.0)
            .px(10.0)
            .py(5.0)
            .gap(6.0)
            .flex_wrap()
            .items_center()
            .fill(t.bg2)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
            .child(text("临时断点").font(tokens::UI_12).color(t.text2))
            .child(
                input_control(&bp_draft.address, tokens::MONO_12, t)
                    .key("debug-bp-address-input")
                    .label("临时断点地址")
                    .w(168.0)
                    .placeholder("地址 0x...", t.text3)
                    .on_edit(move |s: &mut State| {
                        &mut s.debug_takeover.bp_draft_mut(&address_edit_key).address
                    }),
            )
            .child(debug_action_button(
                "debug-bp-length-toggle",
                len_label,
                0,
                !pending,
                t,
                |s| crate::host_adapter::debug_toggle_bp_length(s),
            ))
            .child(
                input_control(&bp_draft.wait_timeout_ms, tokens::MONO_12, t)
                    .key("debug-bp-timeout-input")
                    .label("临时断点等待超时（毫秒）")
                    .w(88.0)
                    .placeholder("超时 ms", t.text3)
                    .on_edit(move |s: &mut State| {
                        &mut s.debug_takeover.bp_draft_mut(&timeout_edit_key).wait_timeout_ms
                    }),
            )
            .child(debug_action_button(
                "debug-bp-temp-set",
                "设临时断点",
                0,
                bp_enabled,
                t,
                |s| {
                    let _ = debug_request_temp_breakpoint(s);
                },
            ))
            .child(debug_action_button(
                "debug-run-to-bp",
                "运行至断点",
                1,
                bp_enabled,
                t,
                |s| {
                    let _ = debug_request_run_to_breakpoint(s);
                },
            ));
        page = page.child(bp_bar);

        if let Some(session_state) = s.debug_takeover.ledger_for(&bp_key) {
            let has_bps = !session_state.temp_breakpoints.is_empty() || session_state.temporary_count > 0;
            if has_bps || session_state.last_action.is_some() {
                let mut activity = col()
                    .key("debug-takeover-activity")
                    .w_full()
                    .px(10.0)
                    .py(5.0)
                    .gap(4.0)
                    .fill(t.bg1)
                    .border_sides([0.0, 0.0, 0.5, 0.0], t.border1);
                if has_bps {
                    let list = if session_state.temp_breakpoints.is_empty() {
                        format!("{} 个（交还时自动清理，原断点不受影响）", session_state.temporary_count)
                    } else {
                        let items: Vec<String> = session_state
                            .temp_breakpoints
                            .iter()
                            .map(|bp| bp.compact_label())
                            .collect();
                        format!("{} 个：{}", session_state.temporary_count.max(items.len() as u64), items.join(", "))
                    };
                    let mut bp_line = format!("临时断点台账：{list}");
                    if let Some(orig) = session_state.original_count {
                        bp_line.push_str(&format!(" · 原断点 {orig} 保留"));
                    }
                    activity = activity.child(
                        text(bp_line)
                            .key("debug-temp-bp-list")
                            .font(tokens::MONO_12)
                            .color(t.text2)
                            .max_lines(2),
                    );
                }
                if let Some(action) = session_state.last_action.as_ref() {
                    activity = activity.child(
                        text(format!("最近动作：{}", action.summary))
                            .key("debug-last-action")
                            .font(tokens::MONO_12)
                            .color(t.text1)
                            .max_lines(2),
                    );
                }
                page = page.child(activity);
            }
        }
    }
    if !cleanup_active && !takeover_active {
        if let Some((key, slot)) = s.debug_takeover.handoff_slot(&id, generation) {
            page = page.child(debug_handoff_card(s, key, slot, t));
        }
    }
    if let Some((code, reason)) = error {
        let message = if reason.is_empty() { code } else { format!("{code} · {reason}") };
        page = page.child(
            row()
                .key("debug-error")
                .w_full()
                .min_h(28.0)
                .px(10.0)
                .py(4.0)
                .gap(7.0)
                .items_center()
                .fill(t.danger_soft)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.danger, 0.35))
                .role("alert")
                .child(icons::dot(6.0, t.danger))
                .child(
                    text(message)
                        .key("debug-error-text")
                        .font(tokens::MONO_12)
                        .color(t.danger)
                        .max_lines(2)
                        .grow(1.0),
                ),
        );
    }
    if !cleanup_active {
        if let Some(chip) = observe_chip(s, &id, t) {
            page = page.child(
                row()
                    .key("debug-observe-bar")
                    .w_full()
                    .min_h(34.0)
                    .px(10.0)
                    .gap(6.0)
                    .items_center()
                    .fill(t.bg2)
                    .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                    .child(chip),
            );
        }
        if let Some(block) = observation_block(s, &id, t, false) {
            page = page.child(block);
        }
    }
    Some(page.child(el().grow(1.0)))
}

fn host_optimistic_row(optimistic: &OptimisticOpen, t: &tokens::Tokens) -> El {
    let mut row_el = col()
        .key(format!("host-optimistic-{}", optimistic.id))
        .w_full()
        .h(46.0)
        .pl(31.0)
        .pr(8.0)
        .py(3.0)
        .radius(12.0)
        .opacity(0.7)
        .justify_center()
        .gap(1.0)
        .child(
            row()
                .h(20.0)
                .w_full()
                .items_center()
                .gap(6.0)
                .child(icons::dot(6.0, if optimistic.state == 1 { t.danger } else { t.warn }))
                .child(text(optimistic.name.clone()).font(tokens::UI_14_MED).color(t.text1).truncate())
                .child(
                    el().px(6.0)
                        .h(18.0)
                        .radius(9.0)
                        .fill(t.bg3)
                        .center()
                        .child(text(if optimistic.state == 1 { "打开失败" } else { "打开中" }).font(tokens::UI_11).color(if optimistic.state == 1 { t.danger } else { t.warn })),
                ),
        )
        .child(text(optimistic.project.clone()).font(tokens::UI_12).color(t.text3));
    if optimistic.state == 1 {
        row_el = row_el.border_sides([0.0, 0.0, 0.0, 2.0], t.danger);
    }
    row_el
}

/// R1 item 22：旧 `shell/window.html:634-699` 的会话行右键毛玻璃菜单（只有“重命名 F2”）。
fn host_context_menu(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    let (id, x, y) = s.host_menu.as_ref().cloned().unwrap_or_default();
    let _name = host_session(s, &id).map(|session| session.title()).unwrap_or_default();
    let can_operate = crate::startup::can_operate(s);
    // 旧 placeMenu：先贴触发点，再按视口夹住（宽 max-content 144..360）。
    let px = x.clamp(12.0, (win_w - 12.0 - 360.0).max(12.0));
    let py = y.clamp(12.0, (win_h - 12.0 - 44.0).max(12.0));
    let fill = if crate::theme::is_dark(s) { Color::srgba(0x303136A3) } else { Color::srgba(0xFCFDFEB3) };
    // 旧 window.html:74-77/184-188/650：`--sh-menu-elevation` = 0 0 0 .5px border-3（深）/ border-1（浅）
    // + 0 3px 8px 4% + 0 0 20px 5%；浅色菜单三色 #0F1115 / #353638 / #ADB2B8。
    let (menu_ring, menu_label, menu_icon) = if crate::theme::is_dark(s) {
        (t.border3, Color::srgb(0xF9FAFB), Color::srgb(0xEBEEF2))
    } else {
        (t.border1, Color::srgb(0x0F1115), Color::srgb(0x353638))
    };
    let menu = col()
        .key("tree-context-menu")
        .absolute(px, py)
        .w_fit()
        .min_w(144.0)
        .max_w(360.0)
        .padding(4.0)
        .radius(16.0)
        .fill(fill)
        .backdrop_blur(rune::BackdropBlur::new(40.0).saturate(1.5))
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 0.0, spread: 0.5, color: menu_ring, inset: false })
        .box_shadow(Shadow { x: 0.0, y: 3.0, blur: 8.0, spread: 0.0, color: Color::srgba(0x0000000A), inset: false })
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 20.0, spread: 0.0, color: Color::srgba(0x0000000D), inset: false })
        .transition(rune::Transition::opacity())
        .transition_motion(rune::Curve::tween(0.04, rune::Easing::EASE_OUT), rune::Curve::tween(0.04, rune::Easing::EASE_OUT))
        .child(
            row()
                .key("tree-context-menu-rename")
                .w_full()
                .h(34.0)
                .px(8.0)
                .py(6.0)
                .gap(6.0)
                .radius(12.0)
                .items_center()
                .hover_fill(if crate::theme::is_dark(s) { Color::srgba(0xFFFFFF14) } else { Color::srgba(0x2631480F) })
                .focusable(can_operate)
                .disabled(!can_operate)
                .role("menuitem")
                .label("编辑")
                .help(if can_operate { "编辑会话" } else { crate::startup::RESTORING_TEXT })
                .opacity(if can_operate { 1.0 } else { 0.55 })
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    crate::host_adapter::host_open_session_edit(s, &id);
                })
                .child(icons::icon_stroke(icons::RENAME, 14.0, menu_icon, 1.6))
                .child(text("编辑").font(tokens::UI_13).color(menu_label).grow(1.0)),
        )
        // 左键点击菜单之外的任意位置自动关闭（被动观察，不吞点击/滚轮/选择）。
        .on_any_press(|s: &mut State, btn, p, _tx: &mut rune::Tx| {
            if btn == rune::PointerButton::Primary
                && (p.x < 0.0 || p.y < 0.0 || p.x > p.w || p.y > p.h)
            {
                s.host_menu = None;
            }
        })
        .on_escape(|s: &mut State, _tx: &mut rune::Tx| s.host_menu = None);
    menu
}

/// 项目组标题右键菜单：只有「编辑」（原地改名）。未注册/旧项目不会打开此菜单。
fn project_context_menu(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    let (key, x, y) = s.project_menu.as_ref().cloned().unwrap_or_default();
    let can_operate = crate::startup::can_operate(s);
    let px = x.clamp(12.0, (win_w - 12.0 - 360.0).max(12.0));
    let py = y.clamp(12.0, (win_h - 12.0 - 44.0).max(12.0));
    let fill = if crate::theme::is_dark(s) { Color::srgba(0x303136A3) } else { Color::srgba(0xFCFDFEB3) };
    let (menu_ring, menu_label, menu_icon) = if crate::theme::is_dark(s) {
        (t.border3, Color::srgb(0xF9FAFB), Color::srgb(0xEBEEF2))
    } else {
        (t.border1, Color::srgb(0x0F1115), Color::srgb(0x353638))
    };
    col()
        .key("project-context-menu")
        .absolute(px, py)
        .w_fit()
        .min_w(144.0)
        .max_w(360.0)
        .padding(4.0)
        .radius(16.0)
        .fill(fill)
        .backdrop_blur(rune::BackdropBlur::new(40.0).saturate(1.5))
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 0.0, spread: 0.5, color: menu_ring, inset: false })
        .box_shadow(Shadow { x: 0.0, y: 3.0, blur: 8.0, spread: 0.0, color: Color::srgba(0x0000000A), inset: false })
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 20.0, spread: 0.0, color: Color::srgba(0x0000000D), inset: false })
        .transition(rune::Transition::opacity())
        .transition_motion(rune::Curve::tween(0.04, rune::Easing::EASE_OUT), rune::Curve::tween(0.04, rune::Easing::EASE_OUT))
        .child(
            row()
                .key("project-context-menu-rename")
                .w_full()
                .h(34.0)
                .px(8.0)
                .py(6.0)
                .gap(6.0)
                .radius(12.0)
                .items_center()
                .hover_fill(if crate::theme::is_dark(s) { Color::srgba(0xFFFFFF14) } else { Color::srgba(0x2631480F) })
                .focusable(can_operate)
                .disabled(!can_operate)
                .role("menuitem")
                .label("编辑")
                .help(if can_operate { "重命名项目" } else { crate::startup::RESTORING_TEXT })
                .opacity(if can_operate { 1.0 } else { 0.55 })
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    crate::host_adapter::host_open_project_rename(s, &key);
                })
                .child(icons::icon_stroke(icons::RENAME, 14.0, menu_icon, 1.6))
                .child(text("编辑").font(tokens::UI_13).color(menu_label).grow(1.0)),
        )
        .on_any_press(|s: &mut State, btn, p, _tx: &mut rune::Tx| {
            if btn == rune::PointerButton::Primary
                && (p.x < 0.0 || p.y < 0.0 || p.x > p.w || p.y > p.h)
            {
                s.project_menu = None;
            }
        })
        .on_escape(|s: &mut State, _tx: &mut rune::Tx| s.project_menu = None)
}

fn relative_time_label(opened_at: f64) -> String {
    if opened_at <= 0.0 {
        return String::new();
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(opened_at);
    let seconds = ((now_ms - opened_at) / 1000.0).max(0.0) as u64;
    if seconds < 60 { "刚刚".into() }
    else if seconds < 3600 { format!("{} 分钟前", seconds / 60) }
    else if seconds < 86400 { format!("{} 小时前", seconds / 3600) }
    else { format!("{} 天前", seconds / 86400) }
}

/// 旧 `error-copy.js` 的 CONNECTION_ERROR_INFO 文案子集（悬停卡 / SSH 草稿卡共用）。
/// 未列出的码按旧 DEFAULT_CONNECTION_ERROR：「连接错误」/「无法打开会话。」。
fn connection_error_copy(code: &str) -> (String, String) {
    let (title, body) = match code {
        "port/busy" => ("串口被占用", "串口正被其他程序占用。请关闭占用该 COM 口的程序（如串口助手、烧录工具或其他 IDE），然后重试。"),
        "port/not-found" => ("串口已不存在", "该端口已从系统中移除。请重新插拔开发板，或刷新端口列表后重新选择。"),
        "port/driver-missing" => ("串口驱动缺失", "设备存在，但 CP210x/CH340 驱动尚未就绪。请安装对应驱动后刷新端口。"),
        "port/unsupported" => ("不支持的串口设备", "该设备没有提供可用的 COM/CDC 接口，无法作为串口打开；请选择其他端口。"),
        "port/open-failed" | "session/open-failed" | "serialLog/session-open-failed" => ("无法打开会话", "会话打开失败；请查看下面的原始错误信息并重试。"),
        "session/close-failed" | "serialLog/session-close-failed" => ("无法关闭会话", "会话关闭失败，端口或远端可能仍被占用；请重试或检查状态。"),
        "session/close-timeout" => ("串口关闭超时", "驱动仍握有串口句柄，这次断开没有真正完成。请稍后再试一次；仍然失败请重新插拔设备或重启宿主。"),
        "session/worker-close-timeout" => ("子进程仍占用串口", "负责读写串口的子进程没有退出，串口句柄还没交还，这次断开没有真正完成。请稍后再试一次；仍然失败请重启宿主。"),
        "serialLog/stream-error" => ("日志流错误", "连接中断或日志流报告错误；已有日志会保留。"),
        "session/closed" => ("会话已关闭", "会话已经结束；请重新连接以继续查看日志。"),
        "stream/overflow" => ("日志数据被丢弃", "客户端消费过慢，部分日志数据已丢弃；已有日志会保留。"),
        "reconnect/timeout" => ("重连超时", "在超时时间内未能重新连接；请检查连接后重试。"),
        "device/offline" => ("设备离线", "设备当前不在线。会话会保留等待设备重新出现，无需重新打开。"),
        "device/timeout" => ("等待设备超时", "在限定时间内没有等到设备唤醒；请检查电源或线缆，然后重试。"),
        "device/ambiguous" => ("多设备匹配歧义", "多个设备匹配同一稳定 ID，面板不会自动选择；请刷新端口并人工确认。"),
        "ssh/validation-failed" | "serialLog/ssh-invalid" => ("SSH 登录信息不完整", "请填写主机和用户；端口必须是 1–65535。"),
        "ssh/project-required" => ("请选择项目", "新建 SSH 会话需要选择真实项目，不能使用不分组。"),
        "ssh/terminal-open-failed" | "serialLog/ssh-open-failed" | "ssh/profile-not-found" | "ssh/bootstrap-cancelled" => ("SSH 登录失败", "无法建立 SSH 会话；请检查主机、用户、端口和身份文件。"),
        "serialLog/ssh-unavailable" => ("SSH 登录不可用", "Host 尚未提供 SSH 登录接口；请更新 Host 插件后重试。"),
        "ssh/auth-failed" => ("SSH 认证失败", "服务器拒绝了认证。请检查身份文件和密码后重试；密码仅用于本次会话，不会保存。"),
        "ssh/host-not-found" => ("SSH 主机不可达", "无法解析或连接该主机；请检查主机名、网络和端口。"),
        "ssh/connection-failed" => ("SSH 连接失败", "SSH 客户端在认证完成前退出；请检查网络、端口和服务端 SSH 配置。"),
        "ssh/spawn-failed" => ("无法启动 SSH 客户端", "Host 无法启动系统 ssh.exe；请确认 OpenSSH 客户端已安装且路径可用。"),
        "ssh/key-not-authorized" | "ssh/key-missing" => ("SSH 密钥未授权", "目标机不认可该档案密钥；请用一次性密码重新安装密钥。"),
        "ssh/bootstrap-blocked" => ("需要人工恢复", "没有可用密码或控制台，无法自动安装密钥；请先在目标机配置 SSH 密钥。"),
        "ssh/host-key-verification-failed" => ("SSH 主机密钥校验失败", "服务器的主机密钥与本机 known_hosts 不一致。请确认服务器身份后更新 known_hosts，再重试。"),
        "host/shutting-down" => ("Host 正在退出", "主机正在关闭，写操作暂时不可用；请稍后重试。"),
        "host/unauthorized" => ("Host 未授权", "本窗口没有访问 Host 的令牌；请重新启动应用。"),
        _ => ("连接错误", "无法打开会话。"),
    };
    (title.to_string(), body.to_string())
}

/// 旧 HOVER_DOT_BY_STATE（cards.js:1018-1034）+ i18n state* 文案；未知状态回落「空闲」。
fn hover_status_row(t: &tokens::Tokens, state: &str) -> (String, Color) {
    let done = Color::srgb(0x22C55E);
    let warn = Color::srgb(0xF59E0B);
    let error = if t.dark { Color::srgb(0xF25A5A) } else { Color::srgb(0xEC1313) };
    let idle = if t.dark { Color::srgb(0x545557) } else { Color::srgb(0xD4D4D4) };
    match state {
        "connected" | "open" => ("已连接".to_string(), done),
        "connecting" | "opening" => ("连接中".to_string(), warn),
        "reconnecting" | "waiting-device" | "ambiguous" | "flashing" | "resuming" => {
            ("连接中".to_string(), warn)
        }
        "disconnecting" | "closing" => ("断开中".to_string(), idle),
        "disconnected" | "closed" => ("已断开".to_string(), idle),
        "error" => ("错误".to_string(), error),
        _ => ("空闲".to_string(), idle),
    }
}

/// R1 item 21：旧 `shell/window.html:542-631` 的 244px 会话悬停详情浮窗（固定深色面）。
/// 内容/对齐/字段逐条照 `cards.js:1050-1156` 的 SessionHoverContent：
/// 标题（displayName || label || endpointLabel || —）→ 项目槽（不再单列 path）→ 时间 →
/// 状态点行（含 external「外部」）→ 详情（值右对齐）→ hostKeyNotice → error 两行。
fn host_hovercard(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    let id = s.hovercard_show.as_deref().unwrap_or("");
    let Some(session) = host_session(s, id) else {
        return el().key("sh-hovercard");
    };
    let _ = t;
    let text1 = Color::srgb(0xFFFFFF);
    let text2 = Color::srgb(0xCFD3D6);
    let text3 = Color::srgb(0xADB2B8);
    let divider = Color::srgba(0xFFFFFF1F);
    let title = if !session.name.trim().is_empty() {
        session.name.clone()
    } else if !session.path.trim().is_empty() {
        session.path.clone()
    } else if !session.endpoint().trim().is_empty() {
        session.endpoint()
    } else {
        "—".to_string()
    };
    // 旧 path 槽显示 info.project（未分组不占一行）；注册项目显示名称而非键。
    let project = if crate::projects::project_group_key(&session.project) == crate::projects::UNCATEGORIZED_KEY {
        String::new()
    } else {
        crate::projects::project_display_name(&session.project, &s.host_projects)
    };
    let time = relative_time_label(session.opened_at);
    let (state_label, dot_color) = if crate::startup::confirmed(s) {
        hover_status_row(t, &session.state)
    } else {
        ("状态未知".to_string(), Color::srgb(0xF59E0B))
    };
    let mut status_rows: Vec<(String, Color)> = vec![(state_label, dot_color)];
    if session.external {
        status_rows.push((
            "外部".to_string(),
            if t.dark { Color::srgb(0x545557) } else { Color::srgb(0xD4D4D4) },
        ));
    }
    let (anchor_x, anchor_y) = s.hovercard_anchor;
    let (margin, gap, width) = (8.0f32, 8.0f32, 244.0f32);
    let max_h = (win_h - margin * 2.0).max(0.0);
    let mut card = col()
        .key("sh-hovercard")
        .absolute(
            (anchor_x + gap).clamp(margin, (win_w - margin - width).max(margin)),
            // 旧 placeHoverCard：以行矩形为锚并整体限制在视口内（高度未知时按内容估值）。
            (anchor_y - 8.0).clamp(margin, (win_h - 260.0).max(margin)),
        )
        .w(width)
        .px(16.0)
        .py(12.0)
        .radius(16.0)
        .fill(Color::srgb(0x2C2C2E))
        // 旧 --sh-hovercard-shadow：0 0 1px rgba(0,0,0,.2) + 0 0 4px rgba(0,0,0,.02) + 0 12px 32px rgba(0,0,0,.08)。
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 1.0, spread: 0.0, color: Color::srgba(0x00000033), inset: false })
        .box_shadow(Shadow { x: 0.0, y: 0.0, blur: 4.0, spread: 0.0, color: Color::srgba(0x00000005), inset: false })
        .box_shadow(Shadow { x: 0.0, y: 12.0, blur: 32.0, spread: 0.0, color: Color::srgba(0x00000014), inset: false })
        .max_h(max_h)
        .gap(8.0)
        .clip_x()
        .scroll(ScrollSpec { stick_bottom: false })
        .on_hover_change(|s: &mut State, over: bool, _tx: &mut rune::Tx| {
            if over {
                s.hovercard_hide_at = None;
            } else {
                s.hovercard_hide_at = Some(s.now + 0.2);
            }
        });
    let mut content_rows = 1usize; // title
    card = card.child(
        text(title)
            .font(rune::TextStyle::new(14.0, 400.0).lh(20.0))
            .color(text1)
            .wrap_anywhere(),
    );
    if !project.is_empty() {
        content_rows += 1;
        card = card.child(text(project).font(rune::TextStyle::new(12.0, 400.0).lh(16.0)).color(text2));
    }
    if !time.is_empty() {
        content_rows += 1;
        card = card.child(text(time).font(rune::TextStyle::new(12.0, 400.0).lh(16.0)).color(text2));
    }
    for (label, dot) in &status_rows {
        content_rows += 1;
        card = card.child(
            row()
                .gap(8.0)
                .items_center()
                .child(icons::dot(10.0, *dot))
                .child(text(label.clone()).font(rune::TextStyle::new(12.0, 400.0).lh(20.0)).color(text3)),
        );
    }
    // 详情行：justify-between + 值右对齐（旧 .sh-hovercard-detail / -value）。
    let detail = |label: &'static str, value: String| -> El {
        row()
            .w_full()
            .items_baseline()
            .justify_between()
            .gap(12.0)
            .child(text(label).font(rune::TextStyle::new(12.0, 400.0).lh(16.0)).color(text3))
            .child(
                row()
                    .grow(1.0)
                    .min_w(0.0)
                    .justify_end()
                    .child(
                        text(value)
                            .font(rune::TextStyle::new(12.0, 400.0).lh(16.0))
                            .color(text2)
                            .max_w_full()
                            .wrap_anywhere(),
                    ),
            )
    };
    let mut details: Vec<(&'static str, String)> = Vec::new();
    if session.session_type == "ssh" {
        if !session.host.is_empty() {
            details.push(("主机", session.host.clone()));
        }
        if !session.user.is_empty() {
            details.push(("用户", session.user.clone()));
        }
        if session.port > 0 {
            details.push(("端口", session.port.to_string()));
        }
    } else {
        details.push(("端口", session.path.clone()));
        let mut params = Vec::new();
        if session.baud > 0 {
            params.push(session.baud.to_string());
        }
        let parity = match session.parity.as_str() {
            "even" => "E",
            "odd" => "O",
            _ => "N",
        };
        params.push(format!("{}{}{}", session.data_bits, parity, session.stop_bits));
        if session.flow == "rtscts" {
            params.push("RTS/CTS".to_string());
        }
        details.push(("串口参数", params.join(" · ")));
        if !session.stable_id.is_empty() {
            details.push(("稳定 ID", session.stable_id.clone()));
        }
    }
    let origin = match session.opened_by.as_str() {
        "ai" => "Agent",
        "human" => "Human",
        _ => "",
    };
    if !origin.is_empty() {
        details.push(("来源", origin.to_string()));
    }
    let mut details_col = col().w_full().pt(8.0).gap(6.0).border_sides([0.5, 0.0, 0.0, 0.0], divider);
    for (label, value) in &details {
        content_rows += 1;
        details_col = details_col.child(detail(label, value.clone()));
    }
    card = card.child(details_col);
    if session.host_key_notice {
        content_rows += 1;
        card = card.child(
            text("主机指纹已变化，已自动信任并更新")
                .font(rune::TextStyle::new(12.0, 400.0).lh(16.0))
                .color(Color::srgb(0xF59E0B))
                .wrap_anywhere(),
        );
    }
    if !session.error_code.is_empty() {
        content_rows += 2;
        let (title, body) = connection_error_copy(&session.error_code);
        card = card.child(
            col()
                .gap(2.0)
                .child(text(title).font(rune::TextStyle::new(12.0, 500.0).lh(16.0)).color(Color::srgb(0xF25A5A)))
                .child(text(body).font(rune::TextStyle::new(12.0, 400.0).lh(16.0)).color(Color::srgb(0xF25A5A)).wrap_anywhere()),
        );
    }
    // 旧 placeHoverCard：右/左优先，放不下再上下；maxHeight = 视口高 - 2*8，内容超出走浮窗自身滚动。
    // 高度按内容行数量算（标题 20、其余 16/20 + 详情 6 间距 + 上下 padding 24），不再用固定 176。
    let content_h = 24.0
        + 20.0
        + (content_rows.saturating_sub(1) as f32) * 16.0
        + if details.is_empty() { 0.0 } else { 8.0 + (details.len().saturating_sub(1) as f32) * 6.0 };
    let h = content_h.min(max_h);
    let clamp_x = |x: f32| x.min((win_w - margin - width).max(margin)).max(margin);
    let clamp_y = |y: f32| y.min((win_h - margin - h).max(margin)).max(margin);
    let fits_right = anchor_x + gap + width <= win_w - margin;
    let fits_left = anchor_x - gap - width >= margin;
    let top_aligned = anchor_y + h <= win_h - margin;
    let low_top = win_h - margin - h;
    let left = if fits_right {
        anchor_x + gap
    } else if fits_left {
        anchor_x - gap - width
    } else {
        win_w - margin - width
    };
    let top = if top_aligned { anchor_y } else { low_top };
    card.absolute(clamp_x(left), clamp_y(top))
}

fn sidebar_bottom(s: &State, t: &tokens::Tokens) -> El {
    row()
        .key("sidebar-bottom")
        .w_full()
        .h(36.0)
        .pl(8.0)
        .pr(8.0)
        // R1 F8：旧 .sh-device-drawer margin: 4px 0 6px（--sh-space-2 / --sh-space-3）。
        .mt(4.0)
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
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(true)
                .role("button")
                .label("设备管理")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.drawer_open = !s.drawer_open)
                .child(icons::icon_stroke(icons::DEVICE_TOGGLE, 16.0, t.text2, 1.6).group_color(t.text1))
                .child(text("设备管理").font(tokens::UI_14).color(t.text2).group_color(t.text1)),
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
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(can_split)
                .disabled(!can_split)
                // 旧 window.html:729 `.sh-layout-cycle:disabled` 没有 :disabled 样式（无透明度变化）。
                .role("button")
                .label(if can_split { if split_on { "退出分栏" } else { "左右分栏" } } else { "切换布局" })
                .help(if can_split { "左右分栏" } else { "需要至少两个会话" })
                .on_press(|s: &mut State, _tx: &mut rune::Tx| host_toggle_split(s))
                .child(icons::icon_stroke(
                    icon,
                    16.0,
                    t.text2,
                    1.8,
                ).group_color(t.text1))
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
/// F3：控制队列溢出对所有界面可见；SSH 会话没有日志 stream 订阅时，其会话队列溢出
/// 也必须从 host_queue_drops / host_status 直接汇总到状态条，不依赖串口订阅存在。
pub(crate) fn host_stream_banner_state(s: &State) -> Option<(String, HostBannerTone)> {
    use host_source::LogStreamState;
    if !s.host_mode {
        return None;
    }
    // 启动/恢复/失败由 startup_banner 统一呈现；未知态不叠加旧连接/错误条。
    if !crate::startup::confirmed(s) {
        return None;
    }
    let control_overflow = (s.host_control_drops.dropped_events > 0
        || s.host_control_drops.dropped_lines > 0)
        .then(|| {
            format!(
                "控制队列溢出 {} 事件/{} 行",
                s.host_control_drops.dropped_events, s.host_control_drops.dropped_lines
            )
        });
    let active_id = s.host_selected.as_deref();
    let ssh_active = active_id.is_some_and(|id| {
        host_session(s, id).is_some_and(|session| session.session_type == "ssh")
    });
    let active_drops = active_id
        .and_then(|id| s.host_queue_drops.get(id).copied())
        .unwrap_or_default();
    let mut parts: Vec<String> = Vec::new();
    let mut warn = false;
    let mut evidential = false;
    let st = &s.host_status;
    let subscribed = active_id.is_some_and(|id| s.host_subscriptions.contains_key(id));
    if subscribed {
        let active_id = active_id.unwrap_or_default();
        let state_text = match st.state {
            LogStreamState::Connecting => "连接中",
            LogStreamState::Streaming => "已连接",
            LogStreamState::Reconnecting => "重连中（stale）",
        };
        parts.push(format!(
            "订阅源 {} · 日志流：{}",
            active_id, state_text
        ));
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
        let dropped_events = st.queue_dropped_events.max(active_drops.dropped_events);
        let dropped_lines = st.queue_dropped_lines.max(active_drops.dropped_lines);
        if dropped_events > 0 || dropped_lines > 0 {
            parts.push(format!(
                "队列溢出 {} 事件/{} 行",
                dropped_events, dropped_lines
            ));
        }
        warn = matches!(st.state, LogStreamState::Reconnecting)
            || st.snapshot_truncated_lines > 0
            || st.gap_lines > 0
            || st.duplicate_seq > 0
            || st.ignored_frames > 0
            || st.server_dropped_lines > 0
            || s.host_dropped_lines > 0
            || dropped_events > 0
            || dropped_lines > 0;
        evidential = warn
            || matches!(st.state, LogStreamState::Connecting)
            || st.reconnects > 0
            || st.snapshot_rebaseline
            || st.snapshot_archived_lines > 0;
    } else if ssh_active {
        let dropped_events = st.queue_dropped_events.max(active_drops.dropped_events);
        let dropped_lines = st.queue_dropped_lines.max(active_drops.dropped_lines);
        if dropped_events > 0 || dropped_lines > 0 {
            parts.push(format!(
                "SSH 终端 {} · 队列溢出 {} 事件/{} 行",
                active_id.unwrap_or_default(),
                dropped_events,
                dropped_lines
            ));
            warn = true;
            evidential = true;
        }
    }
    if let Some(control) = &control_overflow {
        parts.push(control.clone());
        warn = true;
        evidential = true;
    }
    if !evidential {
        return None;
    }
    Some((
        parts.join(" · "),
        if warn { HostBannerTone::Warn } else { HostBannerTone::Muted },
    ))
}

#[derive(Clone, Copy)]
pub(crate) enum PresenceTone {
    Warn,
    Danger,
    Primary,
    Success,
    Muted,
}

/// R2 32：旧 panel-css.js:1278-1436 的 `.dsl-presence` 双行彩色条 —— padding 6/9、12px/1.45、
/// 标题 + 副文，底色按 warn/danger/primary/success 混色。
pub(crate) fn presence_banner(
    t: &tokens::Tokens,
    tone: PresenceTone,
    title: impl Into<String>,
    body: Option<String>,
) -> El {
    let (bg, border, ink) = match tone {
        PresenceTone::Warn => (t.warn_soft, t.border1.mix(t.warn, 0.35), t.warn),
        PresenceTone::Danger => (t.danger_soft, t.border1.mix(t.danger, 0.35), t.danger),
        PresenceTone::Primary => (t.bg1.mix(t.accent, 0.08), t.border1.mix(t.accent, 0.30), t.accent),
        PresenceTone::Success => (t.success_soft, t.border1.mix(t.success, 0.35), t.success_ink),
        PresenceTone::Muted => (t.bg1.mix(t.text3, 0.08), t.border1.mix(t.text3, 0.30), t.text3),
    };
    let mut main = col().gap(1.0).child(
        text(title.into())
            .font(tokens::UI_12_STRONG)
            .color(ink)
            .max_lines(2),
    );
    if let Some(body) = body {
        main = main.child(
            text(body)
                .font(rune::TextStyle::new(12.0, 400.0).lh(17.4))
                .color(t.text2)
                .max_lines(3),
        );
    }
    row()
        .key("presence-banner")
        .w_full()
        .fill(bg)
        .border_sides([0.0, 0.0, 0.5, 0.0], border)
        .px(9.0)
        .py(6.0)
        .gap(7.0)
        .items_start()
        .child(icons::dot(6.0, ink).mt(5.0))
        .child(main.grow(1.0).min_w(0.0))
}

/// R2 32：按 terminal-view.js:451-704 的状态机返回当前全部 presence 条（可多条同时出现）。
fn host_presence_banners(s: &State, t: &tokens::Tokens) -> Vec<El> {
    use host_source::LogStreamState;
    let mut out = Vec::new();
    if !s.host_mode || !crate::startup::confirmed(s) {
        return out;
    }
    if let Some(session) = s.host_selected.as_deref().and_then(|id| host_session(s, id)) {
        match session.state.as_str() {
            "flashing" => out.push(presence_banner(t, PresenceTone::Warn, "烧录中", None)),
            "waiting-device" => out.push(presence_banner(t, PresenceTone::Warn, "等待设备唤醒", None)),
            "ambiguous" => out.push(presence_banner(t, PresenceTone::Danger, "多设备匹配歧义", None)),
            _ => {}
        }
    }
    if s.host_subscriptions.get(s.host_selected.as_deref().unwrap_or("")).is_some() {
        if matches!(s.host_status.state, LogStreamState::Reconnecting) {
            let body = if s.host_status.reason.is_empty() {
                None
            } else {
                Some(s.host_status.reason.clone())
            };
            out.push(presence_banner(t, PresenceTone::Primary, "正在重连", body));
        }
        if s.host_status.gap_lines > 0 {
            out.push(presence_banner(
                t,
                PresenceTone::Warn,
                format!("数据不连续：已丢弃 {} 行", s.host_status.gap_lines),
                None,
            ));
        }
        if s.host_dropped_lines > 0 {
            out.push(presence_banner(
                t,
                PresenceTone::Warn,
                format!("Host 缓冲：真丢 {} 行", s.host_dropped_lines),
                None,
            ));
        }
        if s.host_status.snapshot_truncated_lines > 0 {
            out.push(presence_banner(
                t,
                PresenceTone::Warn,
                format!("数据不连续：已丢弃 {} 行", s.host_status.snapshot_truncated_lines),
                None,
            ));
        }
        // R2 32：终端串流状态（terminal-view.js:451-704 的 stream-silent / frozen / close-failed / debug-waiting 等）。
        if s.stream_silent_secs > 0 {
            out.push(presence_banner(
                t,
                PresenceTone::Danger,
                format!("数据流已中断 {} 秒", s.stream_silent_secs),
                None,
            ));
        }
        if s.stream_frozen_skipped > 0 {
            out.push(presence_banner(
                t,
                PresenceTone::Muted,
                "正在断开…（已停止刷新）",
                Some(format!("冻结期间已跳过 {} 帧（到达但未显示）", s.stream_frozen_skipped)),
            ));
        }
        if s.close_failed {
            out.push(presence_banner(
                t,
                PresenceTone::Danger,
                "断开失败，已恢复刷新",
                None,
            ));
        }
        if s.debug_waiting {
            out.push(presence_banner(
                t,
                PresenceTone::Warn,
                "调试等待",
                None,
            ));
        }
    }
    out
}

fn host_stream_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    // R2 32：旧版双行彩色条语言：标题 + 副文，padding 6/9、12/1.45。
    let (summary, tone) = host_stream_banner_state(s)?;
    let (title, body) = match summary.split_once(" · ") {
        Some((a, b)) => (a.to_string(), Some(b.to_string())),
        None => (summary.clone(), None),
    };
    let tone = match tone {
        HostBannerTone::Muted => PresenceTone::Muted,
        HostBannerTone::Warn => PresenceTone::Warn,
        HostBannerTone::Danger => PresenceTone::Danger,
    };
    Some(presence_banner(t, tone, title, body).key("host-stream-banner"))
}

/// 启动提示条投影：隐藏 ≤2s 与 2s show 当帧无提示；>=3s「本地服务正在恢复」；
/// >=10s 或失败带重试/诊断入口；重试中显示恢复中。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StartupBannerState {
    pub text: String,
    pub tone: HostBannerTone,
    pub retry: bool,
    pub diagnostics: bool,
}

pub(crate) fn startup_banner_state(s: &State) -> Option<StartupBannerState> {
    use crate::startup::HintLevel;
    if !s.host_mode || crate::startup::confirmed(s) {
        return None;
    }
    let level = crate::startup::hint_level(s);
    // 隐藏期 / <3s 不显示任何提示（即使诊断已打开）；阈值提示从 Recovering 起。
    if level == HintLevel::None {
        return None;
    }
    let (text, tone, retry, diagnostics) = match level {
        HintLevel::None => return None,
        HintLevel::Recovering => (
            crate::startup::RECOVERING_TEXT.to_string(),
            HostBannerTone::Warn,
            false,
            false,
        ),
        HintLevel::Retry => {
            if s.host_stopped {
                (
                    crate::startup::STOPPED_TEXT.to_string(),
                    HostBannerTone::Danger,
                    true,
                    true,
                )
            } else if s.host_error.is_some() || s.host_retrying.load(std::sync::atomic::Ordering::SeqCst) {
                (
                    crate::startup::FAILED_TEXT.to_string(),
                    HostBannerTone::Danger,
                    true,
                    true,
                )
            } else {
                (
                    crate::startup::RECOVERING_TEXT.to_string(),
                    HostBannerTone::Warn,
                    true,
                    true,
                )
            }
        }
    };
    Some(StartupBannerState {
        text,
        tone,
        retry,
        diagnostics: diagnostics || s.startup_diag_open,
    })
}

fn startup_banner_button(
    key: &'static str,
    label: &'static str,
    t: &tokens::Tokens,
    ink: Color,
    handler: impl Fn(&mut State) + 'static,
) -> El {
    row()
        .key(key)
        .h(24.0)
        .px(8.0)
        .radius(6.0)
        .border(0.5, t.border1.mix(ink, 0.4))
        .fill(t.bg1)
        .center()
        .focusable(true)
        .role("button")
        .label(label)
        .hover_fill(t.bg3)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| handler(s))
        .child(text(label).font(tokens::UI_12).color(ink))
}

/// 分级启动提示条 + 可展开诊断面板（技术细节只在诊断面板展示）。
fn startup_banner(s: &State, t: &tokens::Tokens) -> Option<El> {
    let state = startup_banner_state(s)?;
    let (bg, border, ink) = match state.tone {
        HostBannerTone::Muted => (t.bg1.mix(t.text3, 0.08), t.border1.mix(t.text3, 0.30), t.text3),
        HostBannerTone::Warn => (t.warn_soft, t.border1.mix(t.warn, 0.35), t.warn),
        HostBannerTone::Danger => (t.danger_soft, t.border1.mix(t.danger, 0.35), t.danger),
    };
    let mut bar = row()
        .key("startup-banner")
        .w_full()
        .min_h(34.0)
        .fill(bg)
        .border_sides([0.0, 0.0, 0.5, 0.0], border)
        .pl(9.0)
        .pr(8.0)
        .py(5.0)
        .gap(7.0)
        .items_center()
        .child(icons::dot(6.0, ink))
        .child(
            text(state.text)
                .key("startup-banner-text")
                .font(tokens::UI_12_MED)
                .color(ink)
                .max_lines(1)
                .truncate()
                .grow(1.0),
        );
    if state.retry {
        bar = bar.child(startup_banner_button(
            "startup-retry",
            "重试",
            t,
            ink,
            |s| crate::host_adapter::retry_host(s),
        ));
    }
    if state.diagnostics {
        let label = if s.startup_diag_open { "收起诊断" } else { "诊断" };
        bar = bar.child(startup_banner_button(
            "startup-diagnostics-toggle",
            label,
            t,
            ink,
            |s| crate::startup::toggle_diagnostics(s),
        ));
    }
    let mut out = col().key("startup-banner-wrap").w_full().child(bar);
    if s.startup_diag_open {
        let mut panel = col()
            .key("startup-diagnostics")
            .w_full()
            .fill(t.bg1)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
            .px(10.0)
            .py(6.0)
            .gap(2.0);
        for (index, line) in crate::startup::diagnostics_lines(s).into_iter().enumerate() {
            panel = panel.child(
                text(line)
                    .key(format!("startup-diagnostics-{index}"))
                    .font(tokens::MONO_11)
                    .color(t.text2)
                    .max_lines(2)
                    .wrap_anywhere()
                    .selectable(true),
            );
        }
        out = out.child(panel);
    }
    Some(out)
}

/// 首帧完整框架的内容骨架（未确认且无恢复选中时）：标签条 + 日志区骨架，不写任何占位文案。
fn content_skeleton(t: &tokens::Tokens) -> El {
    let mut tabs = row()
        .key("tabs-skeleton")
        .w_full()
        .min_h(40.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(8.0)
        .pr(8.0)
        .pt(5.0)
        .pb(5.0)
        .gap(6.0)
        .items_center();
    for (index, width) in [96.0f32, 72.0, 84.0].iter().enumerate() {
        tabs = tabs.child(
            el().key(format!("tabs-skeleton-{index}"))
                .h(24.0)
                .w(*width)
                .radius(8.0)
                .fill(t.bg3),
        );
    }
    let mut log = col()
        .key("log-skeleton")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .fill(t.bg1)
        .px(16.0)
        .py(14.0)
        .gap(11.0);
    for (index, width) in [420.0f32, 560.0, 330.0, 640.0, 480.0, 380.0, 600.0, 360.0]
        .iter()
        .enumerate()
    {
        log = log.child(
            el().key(format!("log-skeleton-row-{index}"))
                .h(10.0)
                .w(*width)
                .max_w_full()
                .radius(5.0)
                .fill(t.bg3),
        );
    }
    col()
        .key("content-skeleton")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .child(tabs)
        .child(log)
}

/// R2 33：旧版 `.dsl-debug-chip > summary` —— 日志工具栏内 22px 高、999 圆角胶囊。
fn observe_chip(s: &State, session_id: &str, t: &tokens::Tokens) -> Option<El> {
    let session = host_session(s, session_id)?;
    let reading = s.observe_reading.get(session_id).map(String::as_str);
    let view = crate::observe::session_view(&s.observe, session, reading)?;
    let open = s.observe_open.get(session_id).copied().unwrap_or(false);
    let device_label = if view.device.alias.is_empty() {
        view.device.device_id.clone()
    } else {
        format!("{} · {}", view.device.alias, view.device.device_id)
    };
    let toggle_id = session_id.to_string();
    // 旧 .dsl-debug-chip > summary：22px 胶囊、px6、border .5 line（展开 success）、bg surface(bg1)；
    // 内容 = 标签（warn 600）+ 操作 mono + 过期（danger）。
    let latest = view.records.first();
    let op = latest
        .map(|record| {
            if !record.action.is_empty() {
                record.action.clone()
            } else if !record.phase.is_empty() {
                record.phase.clone()
            } else {
                device_label.clone()
            }
        })
        .unwrap_or_else(|| device_label.clone());
    let expired = view
        .records
        .iter()
        .any(|record| matches!(record.snapshot_state.as_str(), "expired" | "evicted"));
    let mut chip = row()
        .key(format!("b6-chip-{session_id}"))
        .h(22.0)
        .px(6.0)
        .radius(999.0)
        .border(0.5, if open { t.success } else { t.border1 })
        .fill(t.bg1)
        .gap(4.0)
        .items_center()
        .focusable(true)
        .role("button")
        .label("只读观测")
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            let value = s.observe_open.entry(toggle_id.clone()).or_insert(false);
            *value = !*value;
        })
        .child(text("调试").font(tokens::UI_12_STRONG).color(t.warn))
        .child(text(op).font(tokens::MONO_12).color(t.text2).max_lines(1).truncate());
    if expired {
        chip = chip.child(text("已过期").font(tokens::UI_12).color(t.danger));
    }
    Some(chip)
}

// ────────────────────────────── B6：只读观测（窗口零 debug 请求） ──────────────────────────────

/// 状态条 + 可展开记录 + 只读现场。全部内容来自 `devices.list`/`devices.state` 的本地投影；
/// 展开/收起只改窗口状态，不向 Host 发任何请求。
fn observation_block(s: &State, session_id: &str, t: &tokens::Tokens, compact: bool) -> Option<El> {
    let session = host_session(s, session_id)?;
    let reading = s.observe_reading.get(session_id).map(String::as_str);
    let view = crate::observe::session_view(&s.observe, session, reading)?;
    let open = s.observe_open.get(session_id).copied().unwrap_or(false);
    // R2 33：旧版只读观测是工具栏内 22px 胶囊 + 可展开记录区（max-height 240 / bg2 / 4-8）。
    if !open {
        return None;
    }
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
    let toggle_key = format!("b6-strip-{session_id}");
    let toggle_id = session_id.to_string();
    let mut block = col()
        .key(format!("b6-observe-{session_id}"))
        .w_full()
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .px(10.0)
        .py(5.0)
        .gap(3.0)
        .max_h(240.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .child(
            row()
                .key(format!("b6-records-head-{session_id}"))
                .w_full()
                .items_center()
                .gap(6.0)
                .child(text("只读观测").font(tokens::UI_12_STRONG).color(t.text1))
                .child(text(counts).font(tokens::MONO_11).color(t.text3))
                .child(el().grow(1.0))
                .child(
                    el()
                        .key(toggle_key)
                        .h(22.0)
                        .px(8.0)
                        .radius(6.0)
                        .border(0.5, t.border4)
                        .center()
                        .hover_fill(dsl_hover(t))
                        .focusable(true)
                        .role("button")
                        .label("收起观测记录")
                        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                            let value = s.observe_open.entry(toggle_id.clone()).or_insert(false);
                            *value = !*value;
                        })
                        .child(text("收起记录").font(tokens::UI_11).color(t.text1)),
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
            text(format!("设备状态读取失败：{error}"))
                .key(format!("b6-state-error-{session_id}"))
                .font(tokens::UI_11)
                .color(t.danger)
                .max_lines(2)
                .pl(10.0)
                .pr(10.0)
                .py(3.0),
        );
    }
    let (visible, pinned) = crate::observe::visible_records(&view.records, reading);
    let limit = if compact { 3 } else { 5 };
    if visible.is_empty() {
        block = block.child(
            text("暂无调试操作记录")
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
                .hover_fill(dsl_hover(t))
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
                    text("只读现场")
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
                        .hover_fill(dsl_hover(t))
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
            text("已滑出 Host 最近 16 条窗口 · 正文到期自动撤回")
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
    scene.child(body)
}

/// 动作/命令失败提示（未确认态、命令队列满、改名校验/失败等）：沿用现有 danger 呈现，
/// 直接展示 `host_action_error` 原文，不新增解释性副标题。
fn host_action_error_bar(s: &State, t: &tokens::Tokens) -> Option<El> {
    let error = s.host_action_error.as_deref()?;
    Some(
        row()
            .key("host-action-error")
            .w_full()
            .min_h(28.0)
            .px(10.0)
            .py(4.0)
            .fill(t.danger_soft)
            .border_sides([0.0, 0.0, 0.5, 0.0], t.border1.mix(t.danger, 0.35))
            .items_center()
            .gap(7.0)
            .role("alert")
            .child(icons::dot(6.0, t.danger))
            .child(
                text(error.to_string())
                    .key("host-action-error-text")
                    .font(tokens::UI_12)
                    .color(t.danger)
                    .max_lines(2)
                    .grow(1.0),
            ),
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
    // PR-B：选中的调试会话（或清理未确认现场）占用主区，不建 tab / 日志 buffer。
    if let Some(pane) = debug_pane(s, t) {
        return body.child(pane);
    }
    // item 346：统一活动视图。显式进入 Bench 路由、或默认无 Host 会话占位时呈现目标板卡闭环；
    // Host 选中项（含 route 暂存）优先于闭环展示，返回 Host 后不再被旧 bench 目录抢回。
    let bench_route_active = s.active_view == crate::ActiveView::Bench || !s.bench_explicit_host;
    if bench_route_active
        && s.host_selected.is_none()
        && (s.bench.has_directory() || s.bench.has_live_inventory())
    {
        return body.child(crate::bench::closure_view(s, t));
    }
    // item 346 P7：独立实时逻辑分析仪视图（即使无 Host tab 选中也完整可达）。
    if s.active_view == crate::ActiveView::Logic {
        let mut page = body;
        if let Some(banner) = startup_banner(s, t) {
            page = page.child(banner);
        }
        return render_live_logic_body(s, t, page, false);
    }
    // PR-3：选中的持久会话使用固定标题 + 按轮时间线（无审批 UI；不显示 tab/发送栏）。
    if s.host_mode {
        if let Some(session) = s
            .host_selected
            .as_deref()
            .and_then(|id| host_session(s, id))
        {
            if crate::persistent::is_persistent_session(session) {
                let mut page = body;
                if let Some(banner) = startup_banner(s, t) {
                    page = page.child(banner);
                }
                page = page.child(crate::persistent::pane(s, session, t));
                return page;
            }
        }
    }
    // R2 36：SSH 草稿卡回侧栏（ssh_form_card）。
    if s.selected || s.tab_open {
        let mut page = body.child(tabs(s, t));
        // 启动提示条在标签条下方（恢复布局时也先展示标签/内容骨架，不整页替换）。
        if let Some(banner) = startup_banner(s, t) {
            page = page.child(banner);
        }
        if let Some(banner) = host_action_error_bar(s, t) {
            page = page.child(banner);
        }
        if s.host_mode && crate::startup::confirmed(s) {
            if let Some(banner) = host_stream_banner(s, t) {
                page = page.child(banner);
            }
            for banner in host_presence_banners(s, t) {
                page = page.child(banner);
            }
        }
        if crate::power::is_power_active(s) {
            let active = crate::power::view(s, t);
            if s.host_mode {
                if let Some(split_id) = s.host_split.clone() {
                    return page.child(split_panes_container(
                        s.host_split_vertical,
                        active,
                        split_pane(s, &split_id, t),
                        t,
                    ));
                }
            }
            return page.child(active);
        }
        // item 346 P7：移除硬编码 la-1 门控；仅当选中真实 Host 逻辑会话（或测试场景）时呈现逻辑面板。
        let live_logic_selected = s.logic_live.is_active_for(s.host_selected.as_deref());
        let logic_scene_selected = cfg!(test)
            && s.scene == Scene::LogicAnalyzer
            && s.logic_analyzer.is_some()
            && host_selected_session(s).is_some_and(|sess| sess.session_type == "logic");
        if live_logic_selected {
            return render_live_logic_body(s, t, page, true);
        }
        if logic_scene_selected && s.logic_analyzer.is_some() {
            let (win_w, win_h) = s.layout_window.get();
            let narrow = crate::persistent::is_narrow(win_w);
            let side_w = if !narrow && s.sidebar_open { s.sidebar_width } else { 0.0 };
            let content_w = (win_w - side_w).max(320.0);
            let content_h = (win_h - 40.0 - 40.0 - if live_logic_selected { 30.0 } else { 0.0 }).max(200.0);
            let has_split = s.host_split.is_some();
            // Account for split-panes padding (6px*2 = 12px) and gap (1px).
            let pane_w = if has_split {
                if s.host_split_vertical {
                    (content_w - 12.0).max(180.0)
                } else {
                    ((content_w - 13.0) * 0.5).max(180.0)
                }
            } else {
                content_w
            };
            let pane_h = if has_split {
                if s.host_split_vertical {
                    ((content_h - 13.0) * 0.5).max(180.0)
                } else {
                    (content_h - 12.0).max(180.0)
                }
            } else {
                content_h
            };
            let active = crate::logic_analyzer::logic_pane(s, t, pane_w, pane_h);
            if let Some(split_id) = s.host_split.clone() {
                page = if s.host_split_vertical {
                    page.child(
                        col()
                            .key("split-panes")
                            .w_full()
                            .grow(1.0)
                            .min_h(0.0)
                            .padding(6.0)
                            .gap(1.0)
                            .fill(t.bg0)
                            .child(active)
                            .child(split_pane(s, &split_id, t)),
                    )
                } else {
                    page.child(
                        row()
                            .key("split-panes")
                            .w_full()
                            .grow(1.0)
                            .min_h(0.0)
                            .padding(6.0)
                            .gap(1.0)
                            .fill(t.bg0)
                            .child(active)
                            .child(split_pane(s, &split_id, t)),
                    )
                };
                return page;
            }
            return page.child(active);
        }
        if crate::startup::confirmed(s) && s.ssh.id.is_some() && s.ssh.id == s.host_selected {
            let terminal = ssh_terminal(s, t);
            if let Some(id) = &s.host_split {
                return if s.host_split_vertical {
                    page.child(col().grow(1.).min_h(0.).padding(6.).gap(1.).fill(t.bg0).child(terminal).child(split_pane(s, id, t)))
                } else {
                    page.child(row().grow(1.).min_h(0.).padding(6.).gap(1.).fill(t.bg0).child(terminal).child(split_pane(s, id, t)))
                };
            }
            return page.child(terminal);
        }
        if !s.host_mode || crate::startup::confirmed(s) {
            if let Some(banner) = flash_banner(s, t) {
                page = page.child(banner);
            }
        }
        if s.host_mode {
            if let Some(split_id) = s.host_split.clone() {
                let mut active_pane = col()
                    .key("pane-active")
                    .grow(1.0)
                    .min_w(0.0)
                    .min_h(0.0)
                    .fill(t.bg0);
                let mut active = active_pane.child(pane_actions(s, t));
                if let Some(id) = s.host_selected.as_deref() {
                    if let Some(block) = observation_block(s, id, t, false) {
                        active = active.child(block);
                    }
                }
                let active = active.child(log_area(s, t)).child(send_bar(s, t));
                // R2 34：旧 panel-css.js:880-919 + window.html:837（壳里 gap 1px）——外 padding 6。
                return page.child(split_panes_container(
                    s.host_split_vertical,
                    active,
                    split_pane(s, &split_id, t),
                    t,
                ));
            }
        }
        page = page.child(pane_actions(s, t));
        if s.host_mode {
            if let Some(id) = s.host_selected.as_deref() {
                if let Some(block) = observation_block(s, id, t, false) {
                    page = page.child(block);
                }
            }
        }
        page.child(log_area(s, t))
            .child(send_bar(s, t))
    } else {
        let mut page = body;
        if let Some(banner) = startup_banner(s, t) {
            page = page.child(banner);
        }
        if let Some(banner) = host_action_error_bar(s, t) {
            page = page.child(banner);
        }
        if s.host_mode && !crate::startup::confirmed(s) {
            // 首帧完整框架：标签条骨架 + 日志区骨架；Host 确认无会话后才显示空态。
            page.child(content_skeleton(t))
        } else if s.scene == Scene::TerminalReplay {
            page.child(terminal_replay_view(s, t))
        } else {
            page.child(empty_state(t))
        }
    }
}


/// P2：统一行构建规格（主日志/副栏共用同一行缓存与模型）。
struct RowSpec {
    scope: RowScope,
    line_key: RowLineKey,
    content_key: ContentKey,
    font: RowFont,
    wrap_cols: usize,
    show_time: bool,
    show_level: bool,
    selected: bool,
    dark: bool,
}

/// 虚构行 key 的栈上格式化缓冲（≤22 字节时 Rune 直接内联存储，零堆分配）。
struct StackKey {
    buf: [u8; 128],
    len: usize,
}

impl StackKey {
    fn new() -> Self {
        Self { buf: [0; 128], len: 0 }
    }

    fn push_str(&mut self, value: &str) -> bool {
        let bytes = value.as_bytes();
        if self.len + bytes.len() > self.buf.len() {
            return false;
        }
        self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        true
    }

    fn push_u64(&mut self, mut value: u64) -> bool {
        let mut digits = [0u8; 20];
        let mut index = digits.len();
        loop {
            index -= 1;
            digits[index] = b'0' + (value % 10) as u8;
            value /= 10;
            if value == 0 {
                break;
            }
        }
        let bytes = &digits[index..];
        if self.len + bytes.len() > self.buf.len() {
            return false;
        }
        self.buf[self.len..self.len + bytes.len()].copy_from_slice(bytes);
        self.len += bytes.len();
        true
    }

    fn as_str(&self) -> &str {
        std::str::from_utf8(&self.buf[..self.len]).expect("ASCII row key")
    }
}

fn emit_log_key(seq: u64, emit: &mut dyn FnMut(&str)) {
    let mut key = StackKey::new();
    if key.push_str("log-") && key.push_u64(seq) {
        emit(key.as_str());
    } else {
        let key = format!("log-{seq}");
        emit(&key);
    }
}

fn emit_split_key(id: &str, index: usize, emit: &mut dyn FnMut(&str)) {
    let mut key = StackKey::new();
    if key.push_str("split-line-")
        && key.push_str(id)
        && key.push_str("-")
        && key.push_u64(index as u64)
    {
        emit(key.as_str());
    } else {
        let key = format!("split-line-{id}-{index}");
        emit(&key);
    }
}

fn row_font_style(font: RowFont) -> rune::TextStyle {
    match font {
        RowFont::Mono12Log => tokens::MONO_12_LOG,
        RowFont::Mono12 => tokens::MONO_12,
    }
}

/// 取/建不可变行内容投影（主副栏共享，主题无关）。
fn cached_content(s: &State, line: &LogLine, key: ContentKey) -> Rc<RowContent> {
    let mut cache = s.row_cache.borrow_mut();
    if let Some(content) = cache.get_content(&key) {
        return content;
    }
    let content = Rc::new(build_content(line, key));
    cache.insert_content(key, Rc::clone(&content));
    content
}

/// 主日志与副栏唯一的行元素入口：命中缓存直接复用已构建 El，未命中才构建并入缓存。
fn log_row_el(
    s: &State,
    t: &tokens::Tokens,
    line: &LogLine,
    spec: RowSpec,
    term: Option<&Rc<str>>,
) -> El {
    let content = cached_content(s, line, spec.content_key);
    let ranges = match term {
        Some(term) if spec.scope == RowScope::Main => highlight_ranges(&content, term),
        _ => Vec::new(),
    };
    let highlight = if ranges.is_empty() { None } else { term.cloned() };
    let row_key = RowKey {
        content: spec.content_key,
        line: spec.line_key.clone(),
        font: spec.font,
        show_time: spec.show_time,
        show_level: spec.show_level,
        dark: spec.dark,
        selected: spec.selected,
        highlight,
    };
    if let Some(entry) = s.row_cache.borrow_mut().get_row(&row_key) {
        return entry.el.clone();
    }
    let el = match spec.scope {
        RowScope::Split => build_split_row_el(t, &content, &spec),
        RowScope::Main => build_main_row_el(t, line, &content, &spec, &ranges),
    };
    let entry = Rc::new(RowEntry { el: el.clone() });
    s.row_cache.borrow_mut().insert_row(row_key, entry);
    el
}

fn build_split_row_el(t: &tokens::Tokens, content: &RowContent, spec: &RowSpec) -> El {
    // 行根 key 由虚拟行 key 回调（`split-line-{会话}-{缓冲枚举下标}`）统一写入；
    // 缓存条目只依赖会话 + 行身份，溢出导致下标前移时仍可复用。
    text(Rc::clone(&content.display))
        .font(row_font_style(spec.font))
        .color(t.success_ink)
        .max_lines(1)
        .selectable(true)
}

fn build_main_row_el(
    t: &tokens::Tokens,
    line: &LogLine,
    content: &RowContent,
    spec: &RowSpec,
    ranges: &[Range<usize>],
) -> El {
    let hex_view = content.hex;
    let source = content.source;
    let seq = line.seq;
    let text_color = t.success_ink;
    let hit_bg = t.warn.alpha(0.24);
    let row_border = t.border1;
    // R2 F16：旧 panel-css.js:1154 .dsl-tag-flash = accent-soft/accent-ink（蓝），不是 success 绿。
    let flash_tag_bg = t.accent_soft;
    let flash_tag_ink = t.accent_ink;
    let agent_color = t.agent;
    let agent_bg = t.agent.alpha(0.09);
    // 旧 .dsl-log-row.dsl-source-human：bg warn 10%，msg warn-ink。
    let human_bg = t.warn.alpha(0.10);
    let warn_ink = t.warn_ink;
    // 旧 --dsl-hover=bg2（面板侧）。
    let hover = dsl_hover(t);
    let ui_text2 = t.text2;
    let selected_bg = t.bg1.mix(t.accent, 0.08);
    let ansi_text1 = t.text1;
    // 旧 .dsl-log-level 18×18 + .dsl-lv-i/w/e/d/v 分色。
    let level_plain_bg = t.bg2;
    let level_i = (t.accent, t.accent.alpha(0.10));
    let level_w = (t.warn, t.warn_soft);
    let level_e = (t.danger, t.danger_soft);
    let level_d = (t.text2, t.bg2);
    let level_v = (t.agent, t.agent_soft);
    let color = if hex_view {
        // R2 27：旧 panel-css.js:1019 .dsl-log-hex = --dsl-accent-ink（绿）。
        text_color
    } else if source == LogSource::Agent {
        agent_color
    } else if source == LogSource::Human {
        warn_ink
    } else if source == LogSource::Flash {
        // 旧 flash 行动向 sys，消息保持 text。
        ansi_text1
    } else {
        text_color
    };
    let mut label = text(Rc::clone(&content.display))
        .font(row_font_style(spec.font))
        .color(color)
        .selectable(true);
    if !hex_view && spec.wrap_cols == 0 {
        label = label.max_lines(1);
    } else if !hex_view {
        label = label.wrap_anywhere();
    }
    if !ranges.is_empty() {
        // 旧 .dsl-hit：bg warn 24%，文字回到 text。
        label = label.text_highlights(build_highlights(ranges, hit_bg, ansi_text1));
    }
    if !hex_view {
        let spans = build_spans(content, t);
        if !spans.is_empty() {
            label = label.spans_shared(spans);
        }
    }
    let row_fill = if source == LogSource::Human {
        human_bg
    } else if source == LogSource::Agent {
        agent_bg
    } else if spec.selected {
        selected_bg
    } else {
        Color::TRANSPARENT
    };
    let mut r = row()
        .w_full()
        .h(content.row_height)
        .pl(10.0)
        .pr(10.0)
        .py(3.0)
        .border_sides([0.0, 0.0, 0.5, 0.0], row_border)
        .items_start()
        // 旧 grid 96/42/42/1fr 无 column-gap。
        .gap(0.0)
        .hover_fill(hover)
        .hover_motion(
            Curve::tween(0.08, Easing::EASE_OUT),
            Curve::tween(0.08, Easing::EASE_OUT),
        )
        .fill(row_fill)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.log_selected = if s.log_selected == Some(seq) { None } else { Some(seq) };
        });
    if spec.show_time {
        // 旧 formatHostTime(line.hostTime)：Host 时间戳，缺省 --:--:--.---。
        r = r.child(
            text(format_host_time(line.host_time))
                .font(tokens::UI_12)
                .color(ui_text2)
                .w(96.0)
                .pt(1.0),
        );
    }
    if spec.show_level {
        let (level_fg, level_bg) = match content.level {
            Some('I') => level_i,
            Some('W') => level_w,
            Some('E') => level_e,
            Some('D') => level_d,
            Some('V') => level_v,
            _ => (ui_text2, level_plain_bg),
        };
        r = r.child(
            row()
                .w(42.0)
                .items_start()
                .child(
                    row()
                        .size(18.0, 18.0)
                        .mt(1.0)
                        .radius(3.0)
                        .fill(level_bg)
                        .center()
                        .child(
                            text(
                                content
                                    .level
                                    .map(|c| c.to_string())
                                    .unwrap_or_else(|| "·".to_string()),
                            )
                            .font(tokens::MONO_12_STRONG18)
                            .color(level_fg),
                        ),
                ),
        );
    }
    let mut message = row().grow(1.0).min_w(0.0).items_start().gap(0.0);
    if source == LogSource::Flash {
        // 旧 .dsl-log-msg .dsl-tag-flash：accent-soft/accent-ink，18px 标签。
        message = message.child(
            row()
                .h(18.0)
                .px(4.0)
                .mr(5.0)
                .radius(4.0)
                .fill(flash_tag_bg)
                .center()
                .child(
                    text("烧录")
                        .font(tokens::MONO_12_STRONG18)
                        .color(flash_tag_ink),
                ),
        );
    }
    if let Some(parsed) = content.parsed.as_ref() {
        // 旧 .dsl-log-msg .dsl-tag：(deviceTime) 灰底标签，随后 `tag: `。
        message = message.child(
            row()
                .h(18.0)
                .px(4.0)
                .mr(5.0)
                .radius(4.0)
                .fill(level_plain_bg)
                .center()
                .child(
                    text(format!("({})", parsed.device_time))
                        .font(tokens::MONO_12_STRONG18)
                        .color(ansi_text1),
                ),
        );
        message = message.child(
            text(format!("{}: ", parsed.tag))
                .font(row_font_style(spec.font))
                .color(color)
                .selectable(true),
        );
    }
    if hex_view {
        message = message.scroll_x();
    }
    r.child(message.child(label))
}

/// 副栏窗口：最多最新 120 行（返回（起始枚举下标, 行数））。
fn split_window(line_count: usize) -> (usize, usize) {
    let count = line_count.min(120);
    (line_count - count, count)
}

fn split_empty_label(is_ssh: bool) -> &'static str {
    if is_ssh { "SSH 终端" } else { "等待该会话日志…" }
}

fn split_panes_container(vertical: bool, active: El, secondary: El, t: &tokens::Tokens) -> El {
    let base = if vertical { col() } else { row() };
    base.key("split-panes")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .padding(6.0)
        .gap(1.0)
        .fill(t.bg0)
        .child(active)
        .child(secondary)
}

fn split_pane(s: &State, id: &str, t: &tokens::Tokens) -> El {
    // 视图级 memo 只负责在副栏数据/主题未变时复用整个已构建视图（不承担行构建）；
    // 行元素仍全部由统一 RowCache 构建/复用。
    let buffer = s.host_buffers.get(id);
    let line_count = buffer.map_or(0, |b| b.lines.len());
    let lines_revision = buffer.map_or(0, |b| b.lines_revision);
    let is_ssh = host_session(s, id).is_some_and(|session| session.session_type == "ssh");
    let dark = crate::theme::is_dark(s);
    let power_linked = crate::power::is_power_active(s);
    memo(
        format!("split-pane-{id}"),
        (lines_revision, line_count, is_ssh, dark, power_linked),
        || split_pane_inner(s, id, t),
    )
}

/// P2 返工 A1：`virtual_rows` 需要 `.scroll()` 视口，但副栏在 Rune 基线中响应滚轮为 no-op。
/// 在视口根部消耗滚轮，并禁止 overscroll 链式传给外层；保留虚拟行布局但保持基线交互。
fn split_wheel_noop(_: &mut State, _: WheelEvent, _: &mut rune::Tx) -> bool {
    true
}

fn split_pane_inner(s: &State, id: &str, t: &tokens::Tokens) -> El {
    // R2 34：旧版 .dsl-pane.dsl-pane-secondary-split（accent 45% 混色边框）；
    // 旧版没有分栏头/脚信息条（Rune 新增的 34px 头 + 24px 脚已删）。
    // P2：副栏改为虚拟行 + 统一行缓存；窗口仍最多最新 120 行，行 key 语义不变
    // （`split-line-{会话}-{缓冲枚举下标}`），行文本零拷贝共享 `LogLine.text`。
    let buffer: Option<&SessionBuffer> = s.host_buffers.get(id);
    let line_count = buffer.map_or(0, |b| b.lines.len());
    let dark = crate::theme::is_dark(s);
    let theme = *t;
    let mut log = col()
        .key(format!("split-log-{id}"))
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .px(10.0)
        .pt(6.0)
        .gap(2.0)
        .scroll(ScrollSpec { stick_bottom: false })
        .on_wheel(split_wheel_noop)
        .overscroll_behavior(OverscrollBehavior::None)
        .scroll_drag_pointer_kinds(std::iter::empty::<rune::PointerKind>());
    let power_linked = crate::power::is_power_active(s);
    if line_count == 0 {
        let label = if s.host_mode && !crate::startup::confirmed(s) {
            "正在恢复会话…"
        } else {
            split_empty_label(
                host_session(s, id).is_some_and(|session| session.session_type == "ssh"),
            )
        };
        log = log.child(
            text(label)
            .font(tokens::UI_12)
            .color(t.text3),
        );
    } else {
        let (window_start, window_count) = split_window(line_count);
        let version = buffer.map_or(0, |b| b.lines_revision);
        let id_rc: Rc<str> = Rc::from(id);
        let key_id = Rc::clone(&id_rc);
        let build_id = Rc::clone(&id_rc);
        log = log.child(
            col()
                .key(format!("split-rows-{id}"))
                .w_full()
                .growth(GrowthSpec::default())
                .gap(2.0)
                .virtual_rows_key_with(
                    window_count,
                    18.0,
                    move |_: &State, i, emit| {
                        emit_split_key(key_id.as_ref(), window_start + i, emit);
                    },
                    move |s: &State, i| {
                        let index = window_start + i;
                        let Some(buffer) = s.host_buffers.get(build_id.as_ref()) else {
                            return row().h(0.0);
                        };
                        let Some(line) = buffer.lines.get(index) else {
                            return row().h(0.0);
                        };
                        let el_row = log_row_el(
                            s,
                            &theme,
                            line,
                            RowSpec {
                                scope: RowScope::Split,
                                line_key: RowLineKey::Split { id: Rc::clone(&build_id) },
                                content_key: split_content_key(line),
                                font: RowFont::Mono12,
                                wrap_cols: 0,
                                show_time: false,
                                show_level: false,
                                selected: false,
                                dark,
                            },
                            None,
                        );
                        if power_linked {
                            let sid = build_id.to_string();
                            let txt = line.text.to_string();
                            let seq = line.seq;
                            el_row.focusable(true).on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                                s.power.sync_from_serial_row(&sid, &txt, seq);
                            })
                        } else {
                            el_row
                        }
                    },
                )
                .virtual_rows_version(version)
                .virtual_overscan(0.5, 0.25),
        );
    }
    col()
        .key(format!("split-pane-{id}"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .fill(t.bg0)
        .border(0.5, t.border1.mix(t.success, 0.45))
        .radius(12.0)
        .child(log)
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
            .color(t.text1)
            .align_y(Align::Center)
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
        // R3 60：旧 #7D581B 是深色下的固定色；改主题混色（浅色下随 warn/bg2 自动对比）。
        crate::flash::BannerTone::Warn => (t.warn, t.warn.alpha(0.12), t.warn.mix(t.bg2, 0.4)),
        crate::flash::BannerTone::Danger => (t.danger, t.danger.alpha(0.12), t.danger.alpha(0.4)),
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
        // 旧 .dsl-terminal-empty：padding 24、gap 10、art 42 faint opacity .45。
        .padding(24.0)
        .gap(10.0)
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

fn tab_name(session: &host_source::SessionInfo) -> String {
    if session.session_type == "ssh" {
        if !session.user.is_empty() || !session.host.is_empty() {
            return format!("{}@{}", session.user, session.host);
        }
        if !session.path.is_empty() {
            return session.path.clone();
        }
    }
    if !session.path.is_empty() {
        session.path.clone()
    } else if !session.name.is_empty() {
        session.name.clone()
    } else if session.session_type == "ssh" {
        "SSH 会话".to_string()
    } else {
        "未知串口".to_string()
    }
}

/// 旧 shell-wiring.js:116 `readOnly: crashed || stopped`：Host 未确认/失败/停止时整屏只读。
fn host_read_only(s: &State) -> bool {
    s.host_mode && !crate::startup::can_operate(s)
}

fn tabs(s: &State, t: &tokens::Tokens) -> El {
    // R2 24：旧 panel-css.js:680-699 —— min-height 40、padding 5/8、gap 6、底边 0.5；
    // 标签区 .dsl-tab-scroll 横向滚动（gap 4）+ scrollbar-width:thin。
    let bar = row()
        .key("tabs")
        .w_full()
        .min_h(40.0)
        .fill(t.sidebar)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(8.0)
        .pr(8.0)
        .pt(5.0)
        .pb(5.0)
        .gap(6.0)
        .items_center();
    if !s.host_mode {
        let scroll = row()
            .key("tab-scroll")
            .grow(1.0)
            .min_w(0.0)
            .gap(4.0)
            .items_center()
            .scroll_x()
            .child(fixture_tab(s, t));
        return bar.child(scroll);
    }
    // R2 F10：旧 panel.js:211-217 无 tab 时整条不占位。
    if s.host_tabs.is_empty() {
        return col().key("tabs-empty").w_full();
    }
    let mut scroll = row()
        .key("tab-scroll")
        .grow(1.0)
        .min_w(0.0)
        .gap(4.0)
        .items_center()
        .scroll_x();
    for id in &s.host_tabs {
        let session = host_session(s, id);
        let title = match session {
            Some(session) => tab_name(session),
            None => id.clone(),
        };
        let known = crate::startup::confirmed(s);
        // 旧 log-view.js dotClassForState：open/connected 绿；closing/closed/disconnected 灰（border2）；
        // connecting/reconnecting/flashing/resuming/disconnecting 蓝（accent）；ambiguous/error 红；其余琥珀。
        // Host 确认前状态未知：一律 warn，不误报在线/离线。
        let dot = if !known {
            t.warn
        } else {
            match session {
                Some(session) => match session.state.as_str() {
                    "connected" | "open" => t.success,
                    "closing" | "closed" | "disconnected" => t.border2,
                    "connecting" | "reconnecting" | "flashing" | "resuming" | "disconnecting" => t.accent,
                    "ambiguous" | "error" => t.danger,
                    _ => t.warn,
                },
                None => t.warn,
            }
        };
        let active = s.host_selected.as_deref() == Some(id.as_str());
        let split = s.host_split.as_deref() == Some(id.as_str());
        let id_click = id.clone();
        let id_close = id.clone();
        let id_drag = id.clone();
        // 旧 panel-css.js:702-749：active = bg3 + border3 + inset 0 -2px primary + 600；
        // split = accent 边框/底色/下划线；其余透明底、400 字重、文本 muted。
        let (tab_fill, tab_border, tab_shadow, name_color, close_color, name_font) = if split {
            (
                t.bg1.mix(t.success, 0.10),
                t.border1.mix(t.success, 0.38),
                Some(t.success),
                t.success_ink,
                t.text2,
                tokens::UI_12_STRONG,
            )
        } else if active {
            (t.bg3, t.border3, Some(t.accent), t.accent, t.accent, tokens::UI_12_STRONG)
        } else {
            (Color::TRANSPARENT, Color::TRANSPARENT, None, t.text2, t.text2, tokens::UI_12)
        };
        // 旧 panel.js:293：`disabled: session.state === 'disconnecting' || readOnly`（主机崩溃/停止）。
        let close_disabled = session.is_some_and(|session| session.state == "disconnecting")
            || host_read_only(s);
        let mut tab = row()
            .key(format!("tab-{id}"))
            .h(30.0)
            .pl(10.0)
            .pr(6.0)
            .gap(6.0)
            .items_center()
            .radius(8.0)
            .fill(tab_fill)
            .border(0.5, tab_border)
            .clip_corners([8.0, 8.0, 8.0, 8.0])
            .focusable(true)
            .role("tab")
            .label(format!("会话 {title}"))
            .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                let _ = activate_host_session(s, &id_click);
            })
            .on_drag(move |s: &mut State, d: &mut rune::Drag, _tx: &mut rune::Tx| {
                // R2 F12：旧 panel.js:249-274 标签可拖动重排（位移阈值在 Rune 的 drag 里）。
                match d.phase {
                    rune::Phase::Down => {
                        s.host_tab_drag = Some(id_drag.clone());
                        s.host_tab_drop = None;
                    }
                    rune::Phase::Move => {
                        if let Some(from) = s.host_tab_drag.clone() {
                            let from_index =
                                s.host_tabs.iter().position(|x| x == &from).unwrap_or(0);
                            let delta = (d.dx / 120.0).round() as i32;
                            let target = (from_index as i32 + delta)
                                .clamp(0, s.host_tabs.len().saturating_sub(1) as i32)
                                as usize;
                            s.host_tab_drop = s
                                .host_tabs
                                .get(target)
                                .cloned()
                                .filter(|tid| tid != &from);
                        }
                    }
                    rune::Phase::Up => {
                        if let (Some(from), Some(to)) = (
                            s.host_tab_drag.clone(),
                            s.host_tab_drop.take(),
                        ) {
                            if let (Some(a), Some(b)) = (
                                s.host_tabs.iter().position(|x| x == &from),
                                s.host_tabs.iter().position(|x| x == &to),
                            ) {
                                let item = s.host_tabs.remove(a);
                                let b = if a < b { b.saturating_sub(1) } else { b };
                                s.host_tabs.insert(b, item);
                            }
                        }
                        s.host_tab_drag = None;
                    }
                }
            });
        // 旧 `.dsl-term-tab:hover { background: var(--dsl-hover)=bg2; color: var(--dsl-text) }`；
        // active/split 规则在悬停规则之后且特异性更高，悬停不改底色/文字。
        if !active && !split {
            tab = tab
                .hover_fill(dsl_hover(t))
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT));
        }
        let mut name = text(truncate_tab_name(&title))
            .font(name_font)
            .color(name_color)
            .max_w(96.0)
            .max_lines(1);
        if !active && !split {
            name = name.group_color(t.text1);
        }
        tab = tab
            .child(icons::dot(6.0, dot))
            .child(name)
            .child(
                el().key(format!("tab-close-{id}"))
                    .size(24.0, 24.0)
                    .radius(4.0)
                    .center()
                    // 旧 `.dsl-tab-close:hover { background: var(--dsl-line)=border1; color: var(--dsl-text) }`。
                    .hover_fill(t.border1)
                    .hover_group()
                    .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                    .focusable(!close_disabled)
                    .disabled(close_disabled)
                    .opacity(if close_disabled { 0.6 } else { 1.0 })
                    .role("button")
                    .label(format!("关闭会话 {title}"))
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                        host_close_session(s, &id_close);
                    })
                    .child(icons::icon(icons::CLOSE, 11.0, close_color).group_color(t.text1)),
            );
        if let Some(shadow) = tab_shadow {
            tab = tab.box_shadow(Shadow {
                x: 0.0,
                y: -2.0,
                blur: 0.0,
                spread: 0.0,
                color: shadow,
                inset: true,
            });
        }
        scroll = scroll.child(tab);
    }
    // R1 22：旧版无标签条“改名”按钮（改名走右键菜单 / F2 行内）。
    bar.child(scroll)
}

fn fixture_tab(s: &State, t: &tokens::Tokens) -> El {
    let (tab_label, tab_dot) = (
        "BENCH-SIMULATED".to_string(),
        if crate::flash::flashing_now(s) { t.accent } else { t.success },
    );
    let close_disabled = true;
    row()
        .key("tab-active")
        .h(30.0)
        .pl(10.0)
        .pr(6.0)
        .gap(6.0)
        .items_center()
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border3)
        .clip_corners([8.0, 8.0, 8.0, 8.0])
        .box_shadow(Shadow {
            x: 0.0,
            y: -2.0,
            blur: 0.0,
            spread: 0.0,
            color: t.accent,
            inset: true,
        })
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
                .hover_fill(t.border1)
                .hover_group()
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(false)
                .disabled(close_disabled)
                .opacity(0.6)
                .role("button")
                .label("关闭会话")
                .help("不可用")
                .child(icons::icon(icons::CLOSE, 11.0, t.text2).group_color(t.text1)),
        )
}

fn pane_actions(s: &State, t: &tokens::Tokens) -> El {
    // 旧 panel-css.js:920-935 + :2098-2111：min-height 34，装不下时 flex-wrap 换行；
    // 三个图标按钮成组，避免单独掉行。
    let mut actions = row()
        .key("pane-actions")
        .w_full()
        .min_h(34.0)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .pl(6.0)
        .pr(6.0)
        .gap(3.0)
        .flex_wrap()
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
    if let Some(id) = s.host_selected.as_deref() {
        if let Some(chip) = observe_chip(s, id, t) {
            actions = actions.child(chip);
        }
    }
    // R2 26：旧 panel-css.js:989-1013 —— 11px、padding 2/8；按下态 success-ink 边框 35% 混色，否则 opacity .55；
    // 旧样式无 :hover 规则，不挂悬停底色。
    let auto_border = if s.auto_scroll { t.border1.mix(t.success, 0.35) } else { t.border4 };
    actions = actions.child(
        row()
            .key("autoscroll-toggle")
            .px(8.0)
            .py(2.0)
            .radius(8.0)
            .border(0.5, auto_border)
            .center()
            .focusable(true)
            .role("button")
            .label("自动滚动")
            .opacity(if s.auto_scroll { 1.0 } else { 0.55 })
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
                    .font(tokens::UI_11)
                    .color(if s.auto_scroll { t.success_ink } else { t.text2 }),
            ),
    );
    let hex_color = if s.hex_view { t.success_ink } else { t.text2 };
    let hex_border = if s.hex_view { t.border1.mix(t.success, 0.35) } else { t.border4 };
    let mut hex_button = row()
        .key("hex-toggle")
        .px(8.0)
        .py(2.0)
        .radius(8.0)
        .border(0.5, hex_border)
        .center()
        .focusable(true)
        .role("button")
        .label("HEX")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.hex_view = !s.hex_view;
        })
        .child(text("HEX").font(tokens::UI_11).color(hex_color));
    if !s.hex_view {
        hex_button = hex_button.opacity(0.55);
    }
    actions = actions.child(hex_button);
    // 旧 terminal-view.js:892-898：发送失败 → `.dsl-copy-status.dsl-send-error`（danger，title=sendError）；
    // 否则显示复制成功提示（2500ms 自动消失）。
    if let Some(error) = s.send_error.as_deref() {
        actions = actions.child(
            text(send_error_label(error))
                .key("send-error")
                .font(tokens::UI_12)
                .color(t.danger)
                .max_lines(1)
                .help(error),
        );
    } else if let Some(status) = s.copy_status {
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
                .grow(1.0)
                .min_w(110.0)
                .max_w(240.0)
                .h(26.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(0.5, t.border4)
                .items_center()
                // 旧 .dsl-pane-actions .dsl-pane-search input: padding-left 26；svg left 7 13×13。
                .pl(8.0)
                .pr(8.0)
                .gap(5.0)
                .child(icons::icon(icons::SEARCH, 13.0, t.text2))
                .child(
                    text_input(&s.search, tokens::UI_12)
                        .key("log-search-input")
                        .label("搜索")
                        .grow(1.0)
                        .h(26.0)
                        .pl(0.0)
                        .color(t.text1)
                        .align_y(Align::Center)
                        .placeholder("在可见日志中搜索", t.text3)
                        .placeholder_font(tokens::UI_12)
                        .on_edit(|s: &mut State| &mut s.search),
                ),
        )
        .child(
            row()
                .key("filter-summary")
                .h(25.0)
                .px(6.0)
                .radius(8.0)
                .fill(t.bg1)
                .border(0.5, t.border4)
                .center()
                .gap(5.0)
                .focusable(true)
                .role("button")
                .label("过滤")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                    s.filter_open = !s.filter_open;
                })
                .child(icons::icon(icons::FILTER, 12.0, t.text2))
                .child(text("过滤").font(tokens::UI_12).color(t.text2))
                .child(
                    text(format!("{}", filter_active_count(s)))
                        .font(tokens::UI_12_STRONG)
                        .color(t.text1),
                ),
        );
    actions = actions.child(
        row()
            .gap(3.0)
            .items_center()
            .child(pane_icon_button(
                "pane-copy",
                icons::COPY,
                t,
                "复制日志",
                Some(|s: &mut State, tx: &mut rune::Tx| {
                    let payload = s.copy_payload();
                    tx.copy(payload);
                    s.copy_status = Some("已复制。");
                    s.send_error = None;
                    s.copy_deadline = s.now + 2.5;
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
                    s.copy_deadline = 0.0;
                    s.send_error = None;
                    s.first_visible = 0;
                    s.last_visible = 0;
                    s.thumb_top = 13.0;
                    s.log_revision = s.log_revision.wrapping_add(1);
                    s.log_key_revision = s.log_key_revision.wrapping_add(1);
                    s.clear_log_row_cache();
                }),
            )),
    );
    actions
}

/// 旧 terminal-view.js sendErrorLabel：发送失败 code → 文案。
fn send_error_label(code: &str) -> &'static str {
    match code {
        "device/offline" => "设备离线，等待唤醒后才能发送或烧录。",
        "device/ambiguous" => "设备匹配歧义，请刷新端口人工选择后再操作。",
        "serialLog/invalid-hex" => "HEX 数据无效。",
        "serialLog/non-ascii" => "ASCII 模式只能发送 7 位 ASCII 字符。",
        "serialLog/empty-payload" => "没有可发送的内容。",
        "serialLog/write-unavailable" => "当前版本不支持发送。",
        "device/busy" => "更新进行中，硬件操作已延后。",
        _ => "发送失败",
    }
}

/// R2 39：日志工具栏「过滤 N」的 N —— 已启用的过滤条件数（级别非全选算 1 条）。
pub(crate) fn filter_active_count(s: &State) -> u32 {
    let mut n = 0;
    if s.filter_levels.iter().any(|on| !*on) {
        n += 1;
    }
    if !s.filter_tag.text.trim().is_empty() {
        n += 1;
    }
    if !s.filter_include.text.trim().is_empty() {
        n += 1;
    }
    if !s.filter_exclude.text.trim().is_empty() {
        n += 1;
    }
    if !s.filter_search.text.trim().is_empty() {
        n += 1;
    }
    n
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
        .radius(8.0)
        .center()
        .hover_fill(t.bg2)
        .hover_group()
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(handler.is_some())
        .role("button")
        .label(label)
        .child(icons::icon(path, 14.0, t.text2).group_color(t.text1));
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
    let mut area = col().key("log-area").w_full().grow(1.0).min_h(0.0);
    // R2 28：旧 terminal-view.js:405-418 + panel-css.js:1030-1035 —— 居中 padding 28/16、12/1.6 muted。
    if visible == 0 {
        return area.child(
            col()
                .key("log-empty")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .center()
                .pt(28.0)
                .pb(28.0)
                .pl(16.0)
                .pr(16.0)
                .child(text(log_empty_text(s)).font(tokens::UI_12).color(t.text2)),
        );
    }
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
                        .font(tokens::MONO_12_LH19)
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
                .hover_group()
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
                        .font(tokens::MONO_12_LH19)
                        .color(t.text2)
                        .group_color(t.accent),
                ),
        );
    }
    area
}

fn log_empty_text(s: &State) -> String {
    if s.host_mode && !crate::startup::confirmed(s) {
        return "正在恢复会话…".to_string();
    }
    if s.paused && s.pending_count > 0 {
        return format!("已暂停 · {} 条新日志", s.pending_count);
    }
    if s.line_total_rows() > 0 {
        return "没有符合当前过滤条件的日志。".to_string();
    }
    let state = s
        .host_selected
        .as_deref()
        .and_then(|id| host_session(s, id))
        .map(|session| session.state.as_str())
        .unwrap_or("");
    match state {
        "waiting-device" => "等待设备唤醒".to_string(),
        "ambiguous" => "多设备匹配歧义".to_string(),
        "open" | "connected" => "正在等待日志数据…".to_string(),
        _ => "连接后开始查看日志。".to_string(),
    }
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
                .w(6.0)
                .h_full()
                .fill(Color::TRANSPARENT)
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
                        .absolute(0.0, thumb)
                        .size(6.0, 11.0)
                        .radius(3.0)
                        .fill(if crate::theme::is_dark(s) { Color::srgb(0x6B6B6F) } else { Color::srgb(0xBFC2C8) }),
                ),
        )
}

fn log_time_text(seq: u64) -> String {
    let ms = seq % 1000;
    let secs = (seq / 1000) % 60;
    let mins = (seq / 60000) % 60;
    format!("{mins:02}:{secs:02}:00.{ms:03}")
}

fn log_viewport(s: &State, t: &tokens::Tokens) -> El {
    // P2：主日志视口使用统一行缓存 + 虚拟行（append-only / 版本化 key）。
    // 视图级 memo 只做“这些输入未变则复用整棵视口”的门卫；行元素由 RowCache 增量构建。
    let dark = crate::theme::is_dark(s);
    let term: Option<Rc<str>> = {
        let term = s.search_term();
        if term.is_empty() { None } else { Some(Rc::<str>::from(term)) }
    };
    let version = (
        (
            s.log_revision,
            s.visible_count(),
            s.log_key_revision,
            s.log_wrap_cols,
            s.hex_view,
            s.parse_on,
            s.timestamps_on,
            s.levels_on,
            s.pin_bottom,
            s.log_selected,
            dark,
        ),
        term.clone(),
    );
    memo("log", version, || log_viewport_inner(s, t, term, dark))
}

fn log_viewport_inner(
    s: &State,
    t: &tokens::Tokens,
    term: Option<Rc<str>>,
    dark: bool,
) -> El {
    let theme = *t;
    let total_rows = s.total_rows();
    let hex_view = s.hex_view;
    let parse_on = s.parse_on;
    let show_time = s.timestamps_on;
    let show_level = s.levels_on;
    let wrap_cols = s.log_wrap_cols;
    let revision = s.log_revision;
    let key_revision = s.log_key_revision;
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
                .virtual_rows_key_with(
                    total_rows,
                    27.0,
                    |s: &State, i, emit| {
                        let seq = s.lines.get(i).map_or(i as u64, |line| line.seq);
                        emit_log_key(seq, emit);
                    },
                    move |s: &State, i| {
                        let Some(line) = s.lines.get(i) else {
                            return row().h(0.0);
                        };
                        let spec = RowSpec {
                            scope: RowScope::Main,
                            line_key: RowLineKey::Main { seq: line.seq },
                            content_key: main_content_key(line, hex_view, parse_on, wrap_cols),
                            font: RowFont::Mono12Log,
                            wrap_cols,
                            show_time,
                            show_level,
                            selected: s.log_selected == Some(line.seq),
                            dark,
                        };
                        log_row_el(s, &theme, line, spec, term.as_ref())
                    },
                )
                .virtual_row_heights(move |s: &State, i| -> f32 {
                    if i >= s.visible_count() {
                        return 0.0;
                    }
                    if s.hex_view {
                        return 27.0;
                    }
                    let Some(line) = s.lines.get(i) else {
                        return 0.0;
                    };
                    let key = main_content_key(line, false, s.parse_on, s.log_wrap_cols);
                    cached_content(s, line, key).row_height
                })
                .virtual_row_heights_version((parse_on, hex_view, wrap_cols, key_revision))
                .virtual_rows_append_only()
                .virtual_rows_version(key_revision)
                .virtual_overscan(0.5, 0.25)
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
    // R2 31：旧 panel-css.js:1220-1227 .dsl-tc-send:disabled = 18% primary + muted。
    let send_bg = if readonly { t.bg1.mix(t.accent, 0.18) } else { t.accent };
    let send_fg = if readonly { t.text2 } else { Color::WHITE };
    row()
        .key("send-bar")
        .w_full()
        .min_h(36.0)
        .fill(t.bg1)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .pl(6.0)
        .pr(6.0)
        .pt(4.0)
        .pb(4.0)
        .gap(5.0)
        .items_center()
        .child(
            text_input(&s.send, tokens::MONO_12)
                .key("send-input")
                .label("发送内容")
                .grow(1.0)
                .min_w(60.0)
                .h(28.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(0.5, t.border4)
                // 旧 .dsl-tc-input:focus { outline: 1px solid primary; outline-offset: -1px }。
                .focus_within_ring(1.0, -1.0, t.accent)
                .px(7.0)
                .color(t.text1)
                .align_y(Align::Center)
                .placeholder(s.send_placeholder(), t.text3)
                .placeholder_font(tokens::UI_12)
                .read_only(readonly)
                // R3 64：旧 .dsl-input:disabled 的 .75（readonly 同一态）。
                .opacity(if flashing { 0.7 } else if readonly { 0.75 } else { 1.0 })
                .on_edit(|s: &mut State| &mut s.send).on_submit(|s: &mut State,_|serial::send(s)),
        )
        .child(
            row()
                .key("send-mode")
                .radius(8.0)
                .border(0.5, t.border4)
                .fill(t.bg2)
                .items_center()
                .padding(1.0)
                .gap(1.0)
                .child(send_mode_button(0, "文本", s, t))
                .child(send_mode_button(1, "HEX", s, t)),
        )
        .child(send_select_trigger(
            crate::DropdownId::SendEnding,
            "send-ending",
            ["CRLF", "LF", "CR", "无"][s.serial.ending].to_string(),
            t,
            readonly || s.send_mode == 1,
        ))
        .child(send_select_trigger(
            crate::DropdownId::SendEncoding,
            "send-encoding",
            if s.serial.ascii { "ASCII".to_string() } else { "UTF-8".to_string() },
            t,
            readonly || s.send_mode == 1,
        ))
        .child({
            let mut button = row()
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
                .child(text("发送").font(tokens::UI_12).color(send_fg));
            if !readonly && s.host_mode {
                button = button
                    .hover_fill(t.accent_hover)
                    .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT));
            }
            button
        })
}

/// 旧 .dsl-tc-select：62×28、padding 0 4、border .5 border4、r8、bg control、flex none。
fn send_select_trigger(
    id: crate::DropdownId,
    key: &'static str,
    value: String,
    t: &tokens::Tokens,
    dimmed: bool,
) -> El {
    let mut trigger = row()
        .key(key)
        .w(62.0)
        .h(28.0)
        .px(4.0)
        .radius(8.0)
        .fill(t.bg3)
        .border(0.5, t.border4)
        .items_center()
        .justify_between()
        .focusable(!dimmed)
        .role("button")
        .label(value.clone())
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            if !dimmed {
                s.dropdown_open = if s.dropdown_open == Some(id) { None } else { Some(id) };
            }
        })
        .child(
            text(value)
                .font(tokens::UI_12_TNUM)
                .color(t.text1)
                .grow(1.0)
                .max_lines(1)
                .truncate()
                .align_y(Align::Center),
        )
        .child(icons::select_chevron(t.text2));
    if dimmed {
        trigger = trigger.disabled(true).opacity(0.6);
    }
    trigger
}

fn send_mode_button(mode: usize, label: &'static str, s: &State, t: &tokens::Tokens) -> El {
    let on = s.send_mode == mode;
    let mut button = row()
        .key(if mode == 0 { "send-mode-text" } else { "send-mode-hex" })
        .h(24.0)
        .px(5.0)
        .radius(3.0)
        .fill(if on { t.bg1 } else { Color::TRANSPARENT });
    if on {
        // 旧 .dsl-tc-seg button.dsl-on box-shadow: var(--dsl-shadow)=elevation-soft 三层。
        button = button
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
                y: 4.0,
                blur: 16.0,
                spread: 0.0,
                color: Color::srgba(0x00000008),
                inset: false,
            })
            .box_shadow(Shadow {
                x: 0.0,
                y: 0.0,
                blur: 24.0,
                spread: 0.0,
                color: Color::srgba(0x00000008),
                inset: false,
            });
    }
    button
        .center()
        .hover_fill(dsl_hover(t))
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

// ────────────────────────── R2 39：过滤弹层（旧 sheets.js:337-455） ──────────────────────────

fn filter_check_label(label: &'static str, on: bool, t: &tokens::Tokens) -> El {
    row()
        .gap(5.0)
        .items_center()
        .child(checkbox(on, 14.0, t))
        .child(text(label).font(tokens::UI_12).color(t.text2))
}

fn filter_sheet(s: &State, t: &tokens::Tokens) -> El {
    let close = |s: &mut State, _tx: &mut rune::Tx| s.filter_open = false;
    let mut sheet = col()
        .key("filter-sheet")
        .w_frac(1.0)
        .max_w(640.0)
        .radius(28.0)
        .fill(t.bg2)
        .px(14.0)
        .py(14.0)
        .gap(6.0)
        .child(
            row()
                .key("filter-head")
                .w_full()
                .items_center()
                .gap(8.0)
                .mb(10.0)
                .child(icons::icon(icons::FILTER, 16.0, t.text2))
                .child(text("过滤与搜索").font(tokens::UI_16_MED).color(t.text1))
                .child(
                    text(
                        s.host_selected
                            .as_deref()
                            .and_then(|id| host_session(s, id))
                            .map(|session| session.path.clone())
                            .unwrap_or_default(),
                    )
                    .font(tokens::UI_12)
                    .color(t.text2)
                    .max_lines(1)
                    .truncate(),
                )
                .child(el().grow(1.0))
                .child(
                    el().key("filter-close-x")
                        .size(30.0, 30.0)
                        .radius(8.0)
                        .center()
                        .hover_fill(dsl_hover(t))
                        .hover_group()
                        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                        .focusable(true)
                        .role("button")
                        .label("关闭过滤")
                        .on_press(close)
                        .child(icons::icon(icons::CLOSE, 17.0, t.text2).group_color(t.text1)),
                ),
        )
        .child(
            row()
                .key("filter-level-field")
                .w_full()
                .gap(8.0)
                .mb(4.0)
                .items_center()
                .child(text("级别").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(
                    row()
                        .gap(12.0)
                        .flex_wrap()
                        .items_center()
                        .child(filter_check_label("Info", s.filter_levels[0], t).on_press(|s: &mut State, _: &mut rune::Tx| s.filter_levels[0] = !s.filter_levels[0]))
                        .child(filter_check_label("Warn", s.filter_levels[1], t).on_press(|s: &mut State, _: &mut rune::Tx| s.filter_levels[1] = !s.filter_levels[1]))
                        .child(filter_check_label("Error", s.filter_levels[2], t).on_press(|s: &mut State, _: &mut rune::Tx| s.filter_levels[2] = !s.filter_levels[2]))
                        .child(filter_check_label("Debug", s.filter_levels[3], t).on_press(|s: &mut State, _: &mut rune::Tx| s.filter_levels[3] = !s.filter_levels[3]))
                        .child(filter_check_label("Verbose", s.filter_levels[4], t).on_press(|s: &mut State, _: &mut rune::Tx| s.filter_levels[4] = !s.filter_levels[4])),
                ),
        )
        .child(
            row().w_full().gap(8.0).mb(4.0).items_center()
                .child(text("TAG 过滤").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(
                    text_input(&s.filter_tag, tokens::UI_12).key("filter-tag-input").grow(1.0).h(29.0).radius(8.0)
                        .fill(t.bg3).border(0.5, t.border4).px(8.0).color(t.text1).align_y(Align::Center)
                        .placeholder("例如 wifi 或 HTTP", t.text3).on_edit(|s: &mut State| &mut s.filter_tag),
                ),
        )
        .child(
            row().w_full().gap(8.0).mb(4.0).items_center()
                .child(text("匹配方式").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(
                    dropdown_trigger(
                        crate::DropdownId::FilterTagMode,
                        "filter-tag-mode",
                        if s.filter_tag_mode == 0 { "前缀匹配".to_string() } else { "精确匹配".to_string() },
                        t,
                    ),
                ),
        )
        .child(
            row().w_full().gap(8.0).mb(4.0).items_center()
                .child(text("包含关键字").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(text_input(&s.filter_include, tokens::UI_12).key("filter-include-input").grow(1.0).h(29.0).radius(8.0)
                    .fill(t.bg3).border(0.5, t.border4).px(8.0).color(t.text1).align_y(Align::Center)
                    .placeholder("多个关键字用逗号分隔", t.text3).on_edit(|s: &mut State| &mut s.filter_include)),
        )
        .child(
            row().w_full().gap(8.0).mb(4.0).items_center()
                .child(text("排除关键字").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(text_input(&s.filter_exclude, tokens::UI_12).key("filter-exclude-input").grow(1.0).h(29.0).radius(8.0)
                    .fill(t.bg3).border(0.5, t.border4).px(8.0).color(t.text1).align_y(Align::Center)
                    .placeholder("多个关键字用逗号分隔", t.text3).on_edit(|s: &mut State| &mut s.filter_exclude)),
        )
        .child(
            row().w_full().gap(8.0).mb(4.0).items_center()
                .child(text("搜索").font(tokens::UI_12).color(t.text2).w(156.0))
                .child(text_input(&s.filter_search, tokens::UI_12).key("filter-search-input").grow(1.0).h(29.0).radius(8.0)
                    .fill(t.bg3).border(0.5, t.border4).px(8.0).color(t.text1).align_y(Align::Center)
                    .placeholder("在可见日志中搜索", t.text3).on_edit(|s: &mut State| &mut s.filter_search)),
        )
        .child(
            row().w_full().gap(8.0).items_center().pt(10.0)
                .child(
                    el().key("filter-reset").h(30.0).px(10.0).radius(8.0).border(0.5, t.border4).fill(t.bg1)
                        .center().hover_fill(dsl_hover(t)).focusable(true).role("button").label("重置")
                        .on_press(|s: &mut State, _: &mut rune::Tx| {
                            s.filter_levels = [true; 5];
                            s.filter_tag = TextEdit::new("");
                            s.filter_tag_mode = 0;
                            s.filter_include = TextEdit::new("");
                            s.filter_exclude = TextEdit::new("");
                            s.filter_search = TextEdit::new("");
                        })
                        .child(text("重置").font(tokens::UI_12).color(t.text1)),
                )
                .child(el().grow(1.0))
                .child(
                    el().key("filter-close").h(30.0).px(10.0).radius(8.0).border(0.5, t.border4).fill(t.bg1)
                        .center().hover_fill(dsl_hover(t)).focusable(true).role("button").label("关闭过滤")
                        .on_press(close)
                        .child(text("关闭").font(tokens::UI_12).color(t.text1)),
                ),
        );
    panel_scrim("filter-scrim", t)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.filter_open = false)
        .child(apply_elevation_prominent(sheet, t))
}

// ────────────────────────── 设置弹层 ──────────────────────────

// ────────────────────────── 历史 / 归档弹层（B6） ──────────────────────────

fn history_overlay(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    // 旧 .dsl-scrim：bg0 72% + blur2 + padding 28 16 + 顶部对齐 + overflow auto。
    panel_scrim("history-scrim", t)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| crate::history::close(s))
        .child(history_dialog(s, t, win_h))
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
        .hover_fill(dsl_hover(t))
        .focusable(enabled)
        .disabled(!enabled)
        .opacity(if enabled { 1.0 } else { 0.6 })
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

fn history_dialog(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    // 旧 sheets.js:renderHistoryBrowser：左列 = 已归档会话（未分类/COM/SSH 三组），无标题行/刷新键。
    let sessions = s.history.sessions.clone();
    let selected_session = s.history.selected_session.clone();
    let mut uncategorized: Vec<&crate::history::HistorySession> = Vec::new();
    let mut com: Vec<&crate::history::HistorySession> = Vec::new();
    let mut ssh: Vec<&crate::history::HistorySession> = Vec::new();
    for session in &sessions {
        match host_session(s, &session.session_id).map(|h| h.session_type.as_str()) {
            Some("ssh") => ssh.push(session),
            Some("serial") => com.push(session),
            _ => uncategorized.push(session),
        }
    }
    let mut left = col()
        .key("history-left")
        .w(240.0)
        .h_full()
        .min_h(0.0)
        // 旧 .dsl-history-list：bg layer、border .5 border2、r12、无内边距。
        .fill(t.bg1)
        .border(0.5, t.border2)
        .radius(12.0)
        .scroll(ScrollSpec { stick_bottom: false });
    if let Some(error) = s.history.error.as_ref() {
        left = left.child(
            history_note(
                "history-sessions-error".to_string(),
                format!("落盘状态读取失败：{error}"),
                t.danger,
                t,
            )
            .px(8.0)
            .py(4.0),
        );
    }
    if sessions.is_empty() {
        left = left.child(
            text(if s.history.sessions_loaded { "暂无已归档会话" } else { "读取归档会话…" })
                .key("history-sessions-empty")
                .font(tokens::UI_11)
                .color(t.text2)
                .px(6.0)
                .py(8.0),
        );
    }
    for (group_key, label, group) in [
        ("uncategorized", crate::projects::UNGROUPED_LABEL, &uncategorized),
        ("com", "COM", &com),
        ("ssh", "SSH", &ssh),
    ] {
        if group.is_empty() {
            continue;
        }
        // 旧 .dsl-history-group-head：sticky top、padding 4 8、bg layer、border-bottom .5 line、11/14 text2。
        left = left.child(
            row()
                .key(format!("history-group-head-{group_key}"))
                .w_full()
                .px(8.0)
                .py(4.0)
                .fill(t.bg1)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .sticky_top(0.0)
                .child(text(label).font(tokens::UI_11).color(t.text2)),
        );
        for session in group.iter() {
            let selected = selected_session.as_deref() == Some(session.session_id.as_str());
            let sid = session.session_id.clone();
            let dir = session.directory_name.clone();
            let name = session.session_id.clone();
            let del_id = session.session_id.clone();
            let row_key = format!("history-session-{}", session.directory_name);
            let title = if !session.directory_name.is_empty() {
                session.directory_name.clone()
            } else if !session.path.is_empty() {
                session.path.clone()
            } else {
                session.session_id.clone()
            };
            let meta = session.path.clone();
            let stamp = history_badge_text(session.closed_at.or(session.created_at));
            // 旧落盘状态：archived / none（目录在、无文件）/ unrecorded（无记录）各有各的说法。
            let (status_text, status_color, status_bg, status_dashed) = if session.bytes > 0 {
                (
                    format!("有文件 · {}", crate::history::format_bytes(session.bytes)),
                    t.success_ink,
                    t.bg2,
                    false,
                )
            } else if !session.file_kind.is_empty() {
                ("无文件".to_string(), t.text2, t.bg2, false)
            } else {
                ("无记录".to_string(), t.text3, Color::TRANSPARENT, true)
            };
            let mut entry = row()
                .key(row_key)
                .w_full()
                .py(6.0)
                .px(8.0)
                .gap(6.0)
                .items_center()
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .fill(if selected { t.bg1.mix(t.accent, 0.10) } else { Color::TRANSPARENT })
                .hover_fill(dsl_hover(t))
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(true)
                .role("button")
                .label(format!("读取归档会话 {title}"))
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    crate::history::read_session(s, &sid, &dir, &name);
                });
            if selected {
                // 旧 .dsl-history-entry.dsl-active：inset 2px 0 0 primary。
                entry = entry.box_shadow(Shadow {
                    x: 2.0,
                    y: 0.0,
                    blur: 0.0,
                    spread: 0.0,
                    color: t.accent,
                    inset: true,
                });
            }
            let mut main = col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                // 旧 b：500 12/18 mono、heading；选中行副文/徽标升为 text1。
                .child(
                    text(title)
                        .font(tokens::MONO_12_MED)
                        .color(if selected { t.text1 } else { t.text1 })
                        .max_lines(1)
                        .truncate(),
                );
            if !meta.is_empty() {
                main = main.child(
                    text(meta)
                        .font(rune::TextStyle::new(10.0, 400.0).lh(14.0))
                        .color(if selected { t.text1 } else { t.text2 })
                        .max_lines(1)
                        .truncate(),
                );
            }
            // 旧 renderLogStatusRows：目录行状态徽标（archived/none/deleted/unrecorded）。
            main = main.child(
                row()
                    .gap(6.0)
                    .items_center()
                    .mt(2.0)
                    .child({
                        let mut badge = text(status_text)
                            .font(tokens::MONO_11)
                            .color(if selected { t.text1 } else { status_color })
                            .px(4.0)
                            .radius(3.0)
                            .fill(status_bg);
                        if status_dashed {
                            badge = badge.border(0.5, t.border2).border_dash(3.0, 3.0);
                        }
                        badge
                    })
                    .child(
                        text(session.directory_name.clone())
                            .font(tokens::MONO_11)
                            .color(t.text2)
                            .max_lines(1)
                            .truncate(),
                    ),
            );
            entry = entry.child(main);
            if !stamp.is_empty() {
                entry = entry.child(
                    text(stamp)
                        .font(rune::TextStyle::new(10.0, 400.0).lh(14.0).mono())
                        .color(if selected { t.text1 } else { t.text2 })
                        .border(0.5, t.border1)
                        .radius(4.0)
                        .px(5.0)
                        .py(1.0),
                );
            }
            entry = entry.child(
                el()
                    .key(format!("history-del-{}", session.directory_name))
                    .size(30.0, 30.0)
                    .radius(8.0)
                    .center()
                    .hover_fill(dsl_hover(t))
                    .hover_group()
                    .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                    .focusable(true)
                    .role("button")
                    .label("删除")
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                        s.history.sessions.retain(|x| x.session_id != del_id);
                    })
                    .child(icons::icon(icons::CLOSE, 12.0, t.text2).group_color(t.text1)),
            );
            left = left.child(entry);
        }
    }
    let right = history_viewer(s, t);
    let content_h = (win_h * 0.60).min(600.0).max(320.0);
    let mut dialog = col()
        .key("history-dialog")
        .w_frac(1.0)
        .max_w(860.0)
        .max_h((win_h - 80.0).min(760.0))
        .radius(28.0)
        .fill(t.bg2)
        .px(14.0)
        .py(14.0)
        .gap(6.0)
        .child(
            row()
                .key("history-head")
                .w_full()
                .h(30.0)
                .items_center()
                .gap(8.0)
                .child(icons::icon(icons::HISTORY, 16.0, t.text2))
                .child(text("历史会话").font(tokens::UI_16_MED).color(t.text1))
                .child(el().grow(1.0))
                .child(
                    el()
                        .key("history-close")
                        .size(30.0, 30.0)
                        .radius(8.0)
                        .center()
                        .hover_fill(dsl_hover(t))
                        .hover_group()
                        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                        .focusable(true)
                        .role("button")
                        .label("关闭历史")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| crate::history::close(s))
                        .child(icons::icon(icons::CLOSE, 17.0, t.text2).group_color(t.text1)),
                ),
        );
    // 旧 renderPruneNotice + logArchiveError：清理汇总/失败与落盘索引错误各一行。
    if let Some(notice) = s.history.prune_notice.as_ref() {
        dialog = dialog.child(
            text(notice.clone())
                .key("history-prune-notice")
                .font(tokens::UI_11)
                .color(t.text2)
                .mt(4.0),
        );
    }
    if let Some(error) = s.history.error.as_ref() {
        dialog = dialog.child(
            text(format!("落盘状态读取失败：{error}"))
                .key("history-index-error")
                .font(tokens::UI_11)
                .color(t.danger)
                .mt(4.0),
        );
    }
    apply_elevation_prominent(
    dialog.child(
        row()
            .key("history-body")
            .w_full()
            .h(content_h)
            .min_h(0.0)
            .gap(10.0)
            .child(left)
            .child(right),
    ), t)
}

/// 旧 formatHistoryBadge：`MM-DD HH:MM`（本地时间不可得时按 UTC，与 format_time 同基准）。
fn history_badge_text(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|value| value.is_finite()) else {
        return String::new();
    };
    let ts = crate::history::format_time(Some(ms));
    if ts.len() >= 16 {
        format!("{} {}", &ts[5..10], &ts[11..16])
    } else {
        String::new()
    }
}

fn history_clock_text(ms: Option<f64>) -> String {
    let text = crate::history::format_time(ms);
    if text.len() >= 19 { text[11..19].to_string() } else { text }
}

fn history_hex_switch(on: bool, t: &tokens::Tokens) -> El {
    // R2 42：旧 panel-css.js:1715-1753 的 26×16 轨道 / 10px 旋钮。
    el()
        .key("history-hex-switch")
        .size(26.0, 24.0)
        .focusable(true)
        .role("switch")
        .label("HEX")
        .child(
            el().absolute(0.0, 4.0).size(26.0, 16.0).radius(999.0)
                .fill(if on { t.bg1.mix(t.accent, 0.20) } else { t.bg1 })
                .border(0.5, if on { t.accent } else { t.border3 }),
        )
        .child(
            el().absolute(if on { 14.0 } else { 3.0 }, 7.0).size(10.0, 10.0).radius(5.0)
                .fill(if on { t.accent } else { t.text2 }),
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
    if s.history.archive.is_some() {
        return right;
    }
    let selected = s.history.selected_session.clone();
    let Some(session_id) = selected else {
        return right.child(
            text("这次会话没有留下可显示的内容。")
                .key("history-viewer-empty")
                .font(tokens::UI_11)
                .color(t.text3)
                .px(6.0)
                .py(8.0),
        );
    };
    let name = s
        .history
        .selected_name
        .clone()
        .unwrap_or_else(|| session_id.clone());
    let has_file = s
        .history
        .sessions
        .iter()
        .find(|session| session.session_id == session_id)
        .is_some_and(|session| session.bytes > 0);
    let stamp = s
        .history
        .sessions
        .iter()
        .find(|session| session.session_id == session_id)
        .and_then(|session| session.closed_at.or(session.created_at));
    let hex_on = s.history.hex_keys.contains(&session_id);
    let hex_id = session_id.clone();
    let mut head = row()
        .key("history-log-head")
        .w_full()
        .min_h(24.0)
        .items_center()
        .gap(8.0)
        .flex_wrap()
        // 旧 .dsl-history-detail-title：text2、400 11/14、省略。
        .child(
            text(name.clone())
                .font(tokens::UI_11)
                .color(t.text2)
                .grow(1.0)
                .max_lines(1)
                .truncate(),
        );
    let badge = history_badge_text(stamp);
    if !badge.is_empty() {
        head = head.child(
            text(badge)
                .font(tokens::MONO_11)
                .color(t.text2)
                .border(0.5, t.border1)
                .radius(4.0)
                .px(5.0)
                .py(1.0),
        );
    }
    // 旧 .dsl-switch-field：HEX 标签 11px muted + 26×24 开关。
    head = head
        .child(text("HEX").font(tokens::UI_11).color(t.text2))
        .child(history_hex_switch(hex_on, t).on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            if !s.history.hex_keys.remove(&hex_id) {
                s.history.hex_keys.insert(hex_id.clone());
            }
        }))
        .child(el().grow(1.0));
    if has_file {
        // 旧 .dsl-btn.dsl-small：h28 px10 border .5 border4 r8 bg surface(bg1)，hover bg2。
        head = head.child(
            el()
                .key("history-log-open")
                .h(28.0)
                .px(10.0)
                .radius(8.0)
                .fill(t.bg1)
                .border(0.5, t.border4)
                .center()
                .hover_fill(dsl_hover(t))
                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                .focusable(true)
                .role("button")
                .label("查看完整日志")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.history.viewer_open = true)
                .child(text("查看完整日志").font(tokens::UI_12).color(t.text1)),
        );
    }
    right = right.child(head);
    if let Some(error) = s.history.read_error.as_ref() {
        right = right.child(
            text(format!("读取失败：{error}"))
                .key("history-log-error")
                .font(tokens::UI_11)
                .color(t.danger),
        );
    }
    // 旧 .dsl-history-viewport：border .5 border2、r12、bg surface(bg1)。
    let mut box_ = col()
        .key("history-log-box")
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .border(0.5, t.border2)
        .radius(12.0)
        .fill(t.bg1)
        .scroll(ScrollSpec { stick_bottom: false });
    if s.history.lines.is_empty() {
        box_ = box_.child(
            text(if s.history.read_pending { "读取日志页…" } else { "这次会话没有留下可显示的内容。" })
                .font(tokens::UI_11)
                .color(t.text3)
                .px(6.0)
                .py(8.0),
        );
    }
    for (index, line) in s.history.lines.iter().take(1600).enumerate() {
        let (source_label, source_color, row_fill) = history_source_view(line, t);
        // 旧 renderHistorySerialLog：剥离 ANSI/控制符，换行压成空格。
        let body = history_plain_text(&line.x);
        let shown = if hex_on { format_hex_bytes(&body) } else { body };
        let msg_color = if hex_on { t.accent_ink } else { source_color };
        box_ = box_.child(
            row()
                .key(format!("history-line-{index}"))
                .w_full()
                .gap(8.0)
                .px(8.0)
                .py(1.0)
                .items_start()
                .fill(row_fill)
                .child(
                    text(format_host_time(line.t))
                        .font(tokens::MONO_11)
                        .color(t.text2),
                )
                .child(
                    text(source_label)
                        .font(tokens::MONO_11)
                        .color(source_color)
                        .w(92.0),
                )
                .child(
                    text(shown)
                        .font(tokens::MONO_12)
                        .color(msg_color)
                        .grow(1.0)
                        .min_w(0.0)
                        .selectable(true)
                        .wrap_anywhere(),
                ),
        );
    }
    right.child(box_)
}

/// 历史日志行的可见来源标签与配色（主日志与完整日志查看器共用同一判据）。
pub(crate) fn history_source_view(
    line: &crate::history::HistoryLine,
    t: &tokens::Tokens,
) -> (String, Color, Color) {
    let label = line.display_source();
    let is_tx = line.s == "tx" || line.direction == "tx";
    let (color, fill) = if is_tx {
        match line.actor.as_str() {
            "human" => (t.warn_ink, t.warn.alpha(0.10)),
            "agent" => (t.agent, t.agent.alpha(0.09)),
            // 旧记录缺 actor：明确显示 unknown，无来源底色且不要冒充 human/agent。
            _ => (t.text1, Color::TRANSPARENT),
        }
    } else if line.s == "rx" || line.direction == "rx" {
        (t.success_ink, Color::TRANSPARENT)
    } else if line.s == "flash" {
        (t.text2, Color::TRANSPARENT)
    } else {
        (t.text1, Color::TRANSPARENT)
    };
    (label, color, fill)
}

/// 旧 renderHistorySerialLog 的文本清理：ANSI、残余 `[..m` 与控制符，换行压成空格。
fn history_plain_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        if ch == '\r' || ch == '\n' {
            out.push(' ');
            continue;
        }
        if ch.is_control() {
            continue;
        }
        out.push(ch);
    }
    out
}

fn log_viewer_sheet(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    // R2 43：旧 sheets.js:921-1062 独立日志查看器（980 / 780 / 70）。
    let width = 980.0f32.min(win_w - 40.0).max(0.0);
    let max_h = 780.0f32.min(win_h - 70.0).max(0.0);
    let source_names = ["全部", "RX", "TX", "SYS"];
    let lines: Vec<&crate::history::HistoryLine> = s.history.lines.iter().collect();
    let mut body = col()
        .key("log-viewer-body")
        .w_full()
        .min_h(200.0)
        .max_h((win_h - 280.0).min(520.0).max(200.0))
        .border(0.5, t.border2)
        .radius(12.0)
        .fill(t.bg1)
        .scroll(ScrollSpec { stick_bottom: false });
    // 旧 status=error 时错误态优先；空列表按 loading「…」/recordEmpty。
    let mut has_rows = false;
    if let Some(error) = s.history.read_error.as_ref() {
        body = body.child(
            text(error.clone())
                .key("log-viewer-error")
                .font(tokens::UI_12)
                .color(t.danger)
                .px(14.0)
                .py(24.0),
        );
    } else if lines.is_empty() {
        body = body.child(
            text(if s.history.read_pending { "…" } else { "这次会话没有留下可显示的内容。" })
                .font(tokens::UI_12)
                .color(t.text2)
                .px(14.0)
                .py(24.0),
        );
    }
    for (i, line) in lines.iter().enumerate() {
        has_rows = true;
        let (source_label, source_color, row_fill) = history_source_view(line, t);
        body = body.child(
            row()
                .key(format!("log-viewer-row-{i}"))
                .w_full()
                .gap(8.0)
                .px(8.0)
                .py(1.0)
                .items_start()
                .fill(row_fill)
                // 旧 .dsl-log-index：faint 11、右对齐、tabular-nums。
                .child(
                    row()
                        .w(56.0)
                        .justify_end()
                        .child(
                            text(format!("{}", i + 1))
                                .font(tokens::MONO_11)
                                .color(t.text3),
                        ),
                )
                .child(
                    text(format_host_time(line.t))
                        .font(tokens::MONO_12)
                        .color(t.text2)
                        .w(88.0),
                )
                .child(
                    text(source_label)
                        .font(tokens::MONO_12)
                        .color(source_color)
                        .w(92.0),
                )
                // 旧 dsl-log-msg.dsl-log-clip：nowrap + 省略号，DOM 里是全文。
                .child(
                    text(line.x.trim_end_matches('\n').to_string())
                        .font(tokens::MONO_12)
                        .color(source_color)
                        .grow(1.0)
                        .min_w(0.0)
                        .max_lines(1)
                        .truncate(),
                ),
        );
    }
    let _ = has_rows;
    // 旧 view.filterActive：来源非「全部」或行号区间非默认。
    let filter_active = s.history.viewer_source != 0
        || s.history.viewer_from.text.trim() != "1"
        || !s.history.viewer_to.text.trim().is_empty();
    let mut sheet = col()
        .key("log-viewer-sheet")
        .w(width)
        .max_h(max_h)
        .radius(28.0)
        .fill(t.bg2)
        .px(14.0)
        .py(14.0)
        .gap(6.0)
        .child(
            row().w_full().items_center().gap(8.0)
                .child(icons::icon(icons::HISTORY, 16.0, t.text2))
                .child(text(format!("完整日志 · {}", s.history.selected_name.clone().unwrap_or_default())).font(tokens::UI_16_MED).color(t.text1))
                .child(el().grow(1.0))
                // 旧 .dsl-history-badge：10px mono、border .5 line、r4、padding 1 5。
                .child(
                    text(format!("{} 页 · {} 行", s.history.viewer_page, lines.len()))
                        .font(rune::TextStyle::new(10.0, 400.0).lh(14.0).mono())
                        .color(t.text2)
                        .border(0.5, t.border1)
                        .radius(4.0)
                        .px(5.0)
                        .py(1.0),
                )
                .child(el().key("log-viewer-close-x").size(30.0,30.0).radius(8.0).center().hover_fill(dsl_hover(t)).hover_group().hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT)).focusable(true).role("button").label("关闭").on_press(|s: &mut State, _: &mut rune::Tx| s.history.viewer_open = false).child(icons::icon(icons::CLOSE, 17.0, t.text2).group_color(t.text1))),
        )
        .child(
            // 旧 .dsl-log-viewer-filters：flex-wrap、gap10、align-end、字段 1 1 200。
            row().w_full().gap(10.0).items_end().flex_wrap()
                .child(col().gap(2.0).grow(1.0).min_w(200.0).child(text("行号区间").font(tokens::UI_11).color(t.text2)).child(row().gap(6.0)
                    .child(input_control(&s.history.viewer_from, tokens::UI_12_TNUM, t).key("log-viewer-from").w(90.0).on_edit(|s:&mut State|&mut s.history.viewer_from))
                    .child(text("–").font(tokens::UI_12).color(t.text2))
                    .child(input_control(&s.history.viewer_to, tokens::UI_12_TNUM, t).key("log-viewer-to").w(90.0).on_edit(|s:&mut State|&mut s.history.viewer_to))))
                .child(col().gap(2.0).grow(1.0).min_w(200.0).child(text("来源").font(tokens::UI_11).color(t.text2)).child(
                    dropdown_trigger(
                        crate::DropdownId::HistoryViewerSource,
                        "log-viewer-source",
                        source_names[s.history.viewer_source as usize].to_string(),
                        t,
                    )))
        )
        .child({
            let retention = s.history.settings.as_ref().and_then(|x| x.retention_days);
            let mut meta = match retention {
                Some(days) => format!("保留 {days:.0} 天"),
                None => "保留天数未知".to_string(),
            };
            if s.history.bad_lines > 0 {
                meta.push_str(&format!(" · 跳过坏行 {} 条", s.history.bad_lines));
            }
            // 旧 .dsl-log-viewer-meta：muted 11、margin 4 0。
            text(meta).font(tokens::UI_11).color(t.text2).mt(4.0)
        })
        // 旧 .dsl-log-viewer-warning：margin 2 0 4、padding 3 8、左边 3px warn、warn-soft 底。
        .child(if filter_active {
            text(format!("过滤只作用于已加载的 {} 行，更早的内容还没读进来；继续往下翻会自动按同一条件筛。", lines.len()))
                .font(tokens::UI_11)
                .color(t.warn_ink)
                .px(8.0)
                .py(3.0)
                .my(2.0)
                .fill(t.warn_soft)
                .border_sides([3.0,0.0,0.0,0.0], t.warn)
        } else {
            text("").font(tokens::UI_11)
        })
        .child(if s.history.viewer_dropped > 0 {
            text(format!(
                "仅显示最近 {} 行（已丢弃更早的 {} 行）；更早的内容请在文件里查看。",
                lines.len(),
                s.history.viewer_dropped
            ))
            .font(tokens::UI_11)
            .color(t.warn_ink)
            .px(8.0)
            .py(3.0)
            .my(2.0)
            .fill(t.warn_soft)
            .border_sides([3.0, 0.0, 0.0, 0.0], t.warn)
        } else {
            text("").font(tokens::UI_11)
        })
        .child(body)
        .child(
            row().w_full().gap(8.0).items_center().pt(4.0)
                .child({
                    let label = if s.history.eof { "已到末尾" } else { "加载下一页" };
                    // 旧 .dsl-btn：h30 px10 bg surface(bg1) border .5 border4 r8；hover bg2。
                    let mut more = el().key("log-viewer-more").h(30.0).px(10.0).radius(8.0).border(0.5,t.border4).fill(t.bg1).center().focusable(true).role("button").label(label);
                    if s.history.eof {
                        more = more.disabled(true).opacity(0.6);
                    } else {
                        more = more.hover_fill(dsl_hover(t)).hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT)).on_press(|s: &mut State, _: &mut rune::Tx| crate::history::read_more(s));
                    }
                    more.child(text(label).font(tokens::UI_12).color(t.text1))
                })
                .child(el().grow(1.0))
                .child(el().key("log-viewer-close").h(30.0).px(10.0).radius(8.0).border(0.5,t.border4).fill(t.bg1).center().hover_fill(dsl_hover(t)).hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT)).focusable(true).role("button").label("关闭记录").on_press(|s:&mut State,_:&mut rune::Tx| s.history.viewer_open=false).child(text("关闭记录").font(tokens::UI_12).color(t.text1)))
        );
    if s.history.viewer_open { sheet = sheet; }
    panel_scrim("log-viewer-scrim", t)
        .on_press(|s: &mut State, _: &mut rune::Tx| s.history.viewer_open = false)
        .child(apply_elevation_prominent(sheet, t))
}

fn archive_sheet(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    // R2 44 / AUD-0391：旧 sheets.js:541-592 独立 920px sheet；loading「…」/error/recordEmpty 三态。
    let archive = s.history.archive.as_ref();
    let width = 920.0f32.min(win_w - 40.0).max(0.0);
    let h = (win_h - 230.0).min(560.0).max(180.0);
    let title = archive
        .map(|archive| {
            format!(
                "会话记录 · {}",
                if archive.name.is_empty() { archive.session_id.clone() } else { archive.name.clone() }
            )
        })
        .unwrap_or_else(|| "会话记录".to_string());
    let meta = archive
        .map(|archive| {
            format!(
                "{}@{}:{} · {}",
                archive.user,
                archive.host,
                archive.port,
                crate::history::format_time(archive.closed_at)
            )
        })
        .unwrap_or_default();
    // 旧 .dsl-archive-body：border .5 border2、r12、bg surface-muted（bg2）。
    let mut lines = col()
        .key("archive-lines")
        .w_full()
        .h(h)
        .min_h(0.0)
        // 旧 .dsl-archive-lines：padding 8px 10px、12/1.5 mono、white-space pre（横向滚动）。
        .px(10.0)
        .py(8.0)
        .fill(t.bg2)
        .scroll_xy();
    match archive {
        None => {
            let (message, color) = if let Some(error) = s.history.archive_error.as_ref() {
                (error.clone(), t.danger)
            } else if s.history.archive_req.is_some() {
                ("…".to_string(), t.text2)
            } else {
                ("这次会话没有留下可显示的内容。".to_string(), t.text2)
            };
            lines = lines.child(
                text(message)
                    .key("archive-state")
                    .font(tokens::UI_12)
                    .color(color)
                    .px(6.0)
                    .py(16.0),
            );
        }
        Some(archive) => {
            if archive.lines.is_empty() {
                lines = lines.child(
                    text(if s.history.archive_req.is_some() { "…" } else { "这次会话没有留下可显示的内容。" })
                        .font(tokens::UI_12)
                        .color(t.text2)
                        .px(6.0)
                        .py(16.0),
                );
            }
            for (i, line) in archive.lines.iter().enumerate() {
                // 归档行来源不可知时按设备输出（text）；agent/human 前缀由 Host 行格式决定。
                let (line_fill, line_color) = if line.starts_with("[agent]") {
                    (t.agent_soft, t.agent)
                } else if line.starts_with("[human]") {
                    (t.warn_soft, t.warn)
                } else {
                    (Color::TRANSPARENT, t.text1)
                };
                lines = lines.child(
                    text(line.clone())
                        .key(format!("archive-line-{i}"))
                        .font(tokens::MONO_12)
                        .color(line_color)
                        .px(5.0)
                        .radius(3.0)
                        .fill(line_fill),
                );
            }
        }
    }
    let mut sheet = col()
        .key("archive-sheet")
        .w(width)
        .max_h((win_h - 80.0).min(760.0))
        .radius(28.0)
        .fill(t.bg2)
        .px(14.0)
        .py(14.0)
        .gap(6.0)
        .child(
            row().w_full().items_center().gap(8.0)
                .child(icons::icon(icons::HISTORY, 16.0, t.text2))
                .child(text(title).font(tokens::UI_16_MED).color(t.text1))
                .child(el().grow(1.0))
                .child(el().key("archive-close").size(30.0,30.0).radius(8.0).center().hover_fill(dsl_hover(t)).hover_group().hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT)).focusable(true).role("button").label("关闭").on_press(|s:&mut State,_:&mut rune::Tx| s.history.archive=None).child(icons::icon(icons::CLOSE,17.0,t.text2).group_color(t.text1))),
        );
    if !meta.is_empty() {
        // 旧 .dsl-archive-meta：muted 11、margin 2 0 8。
        sheet = sheet.child(text(meta).font(tokens::UI_11).color(t.text2).mt(2.0).mb(8.0));
    }
    sheet = sheet
        .child(
            col()
                .key("archive-body")
                .w_full()
                .min_h(180.0)
                .max_h(h)
                .border(0.5, t.border2)
                .radius(12.0)
                .fill(t.bg2)
                .scroll(ScrollSpec { stick_bottom: false })
                .child(lines),
        )
        .child(row().w_full().items_center().pt(4.0).child(el().grow(1.0)).child(el().key("archive-close-bottom").h(30.0).px(10.0).radius(8.0).border(0.5,t.border4).fill(t.bg1).center().hover_fill(dsl_hover(t)).hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT)).focusable(true).role("button").label("关闭").on_press(|s:&mut State,_:&mut rune::Tx| { s.history.archive=None; s.history.archive_req=None; s.history.archive_error=None; }).child(text("关闭").font(tokens::UI_12).color(t.text1))));
    panel_scrim("archive-scrim", t)
        .on_press(|s: &mut State, _: &mut rune::Tx| { s.history.archive = None; s.history.archive_req = None; s.history.archive_error = None; })
        .child(apply_elevation_prominent(sheet, t))
}

/// R3 46：旧 `panel-css.js:1593-1616` 的 `.dsl-scrim`——fixed 全窗、padding 28、flex 垂直居中、
/// `backdrop-filter: blur(2px)` + `--sh-scrim`。设置卡不再用绝对坐标 (360,92)。
fn settings_overlay(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    panel_scrim("settings-scrim", t)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.settings_open = false;
            s.guard_class = None;
        })
        .child(settings_dialog(s, t, win_w, win_h))
}

fn settings_dialog(s: &State, t: &tokens::Tokens, win_w: f32, win_h: f32) -> El {
    let selected_border = if crate::theme::is_dark(s) {
        Color::srgb(0x979DA6)
    } else {
        Color::srgb(0x61666B)
    };
    let scope = ["全部项目", "当前项目", "当前会话"][s.scope_choice.min(2)];
    let send_mode = ["发送栏", "命令行"][s.send_mode_choice.min(1)];
    let narrow = win_w - 32.0 <= 359.0;
    apply_elevation_prominent(
    col()
        .key("settings")
        // 旧 .dsl-sheet：width min(560px, 100%)，无 max-height（scrim overflow auto）。
        .w_frac(1.0)
        .max_w(560.0)
        .radius(28.0)
        .fill(t.bg2)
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
                        .hover_fill(dsl_hover(t))
                        .hover_group()
                        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                        .focusable(true)
                        .role("button")
                        .label("关闭设置")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.settings_open = false)
                        .child(icons::icon(icons::CLOSE, 17.0, t.text2).group_color(t.text1)),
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
                        .pb(16.0)
                        .gap(8.0)
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.border2)
                        .child(text("外观").font(tokens::UI_14_LH22).color(t.text1))
                        .child(if narrow {
                            // 旧 @container dsl-sheet (max-width:359px) → 单列堆叠。
                            col()
                                .w_full()
                                .gap(8.0)
                                .child(appearance_card(0, "浅色", s, t, selected_border))
                                .child(appearance_card(1, "深色", s, t, selected_border))
                                .child(appearance_card(2, "跟随系统", s, t, selected_border))
                        } else {
                            row()
                                .w_full()
                                .gap(8.0)
                                .child(appearance_card(0, "浅色", s, t, selected_border))
                                .child(appearance_card(1, "深色", s, t, selected_border))
                                .child(appearance_card(2, "跟随系统", s, t, selected_border))
                        }),
                )
                .child(field_row(
                    "可见范围",
                    dropdown_trigger(
                        crate::DropdownId::SettingsScope,
                        "settings-scope",
                        scope.to_string(),
                        t,
                    ),
                    t,
                ))
                .child(field_row(
                    "发送方式",
                    dropdown_trigger(
                        crate::DropdownId::SettingsSendMode,
                        "settings-send-mode",
                        send_mode.to_string(),
                        t,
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
                .child(guard_section(s, t))
                .child(settings_status_line(s, t)),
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
                        .px(10.0)
                        .radius(8.0)
                        .border(0.5, t.accent)
                        .fill(t.accent)
                        .hover_fill(t.accent_hover)
                        .hover_border(t.accent_hover)
                        .center()
                        .focusable(true)
                        .role("button")
                        .label("保存设置")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| settings_save(s))
                        .child(
                            text("保存设置")
                                .font(tokens::UI_12)
                                .color(Color::WHITE),
                        ),
                ),
        ),
        t,
    )
}

/// R3 48：旧 `sheets.js:188-194` 的 `dsl-sheet-status` 三行：loadErrors 红字、保存失败、已保存。
fn settings_status_line(s: &State, t: &tokens::Tokens) -> El {
    let mut line = col().key("settings-status").w_full().my(12.0);
    if s.settings_load_errors > 0 {
        line = line.child(
            text(format!("{} 项本地设置无效，已恢复默认值。", s.settings_load_errors))
                .key("settings-load-errors")
                .font(tokens::UI_12)
                .color(t.danger),
        );
    }
    if s.settings_status == 2 {
        line = line.child(
            text(format!("设置保存失败。 {}", s.settings_status_message))
                .key("settings-save-failed")
                .font(tokens::UI_12)
                .color(t.danger),
        );
    } else if s.settings_status == 1 {
        line = line.child(
            text("设置已保存。")
                .key("settings-saved")
                .font(tokens::UI_12)
                .color(t.success),
        );
    }
    line
}

/// R3 48：保存设置（旧 `serial-log-model.js:4658` 的 saveSettings）：本地草稿校验后保存并回文字。
/// Host 没有设置写入契约（`logs.settings` 只读，host/actions.js:2028-2035）；旧版保存本来也是
/// localStorage 的本地设置存储（serial-log-settings-store.js），不经 Host。
pub(crate) fn settings_save(s: &mut State) {
    let parse_num = |text: &str| -> Option<f64> {
        let value = text.trim();
        if value.is_empty() { return None; }
        value.parse::<f64>().ok()
    };
    if let Some(value) = parse_num(&s.max_lines.text) {
        if !(1000.0..=1_000_000.0).contains(&value) {
            s.settings_status = 2;
            s.settings_status_message = "最大日志行数必须是 1000–1000000 的数字".to_string();
            return;
        }
    } else {
        s.settings_status = 2;
        s.settings_status_message = "最大日志行数必须是 1000–1000000 的数字".to_string();
        return;
    }
    if let Some(value) = parse_num(&s.max_bytes.text) {
        if !(1_048_576.0..=268_435_456.0).contains(&value) {
            s.settings_status = 2;
            s.settings_status_message = "最大日志字节数必须是 1048576–268435456 的数字".to_string();
            return;
        }
    } else {
        s.settings_status = 2;
        s.settings_status_message = "最大日志字节数必须是 1048576–268435456 的数字".to_string();
        return;
    }
    if !s.retention.text.trim().is_empty() && parse_num(&s.retention.text).is_none() {
        s.settings_status = 2;
        s.settings_status_message = "日志保留天数必须是数字".to_string();
        return;
    }
    s.settings_status = 1;
    s.settings_status_message.clear();
}

fn appearance_card(
    choice: usize,
    label: &'static str,
    s: &State,
    t: &tokens::Tokens,
    selected_border: Color,
) -> El {
    let selected = s.appearance_choice == choice;
    let cube = if crate::theme::is_dark(s) {
        Color::srgb(0x353638)
    } else {
        Color::srgb(0xF5F6F7)
    };
    let selected_fill = if crate::theme::is_dark(s) {
        Color::srgb(0x43454A)
    } else {
        Color::srgb(0xEBEEF2)
    };
    let hover = if crate::theme::is_dark(s) {
        Color::srgba(0xFFFFFF14)
    } else {
        Color::srgba(0x2631480F)
    };
    let mut card = col()
        .key(format!("appearance-{choice}"))
        .grow(1.0)
        // R3 47（旧 panel-css.js:501-550）：padding 20px 12px、内容垂直居中、
        // gap 4、14/22 字号、圆角 20——不再固定 81 高/顶对齐。
        .px(12.0)
        .pt(20.0)
        .pb(20.0)
        .radius(20.0)
        .fill(if selected { selected_fill } else { cube })
        .border(0.5, if selected { selected_border } else { Color::TRANSPARENT })
        .items_center()
        .justify_center()
        .gap(4.0)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, tx: &mut rune::Tx| crate::theme::choose(s, tx, choice))
        .child(icons::theme(choice, 16.0, t.text1))
        .child(text(label).font(tokens::UI_14_LH22).color(t.text1));
    // 旧 :hover:not([aria-pressed="true"])：已选项悬停保持 selected 底色。
    if !selected {
        card = card.hover_fill(hover);
    }
    card
}

fn field_row(label: &'static str, control: El, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .min_h(29.0)
        .mb(4.0)
        .items_center()
        .gap(8.0)
        .child(text(label).font(tokens::UI_12).color(t.text2).w(156.0).max_lines(1).truncate())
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
        .min_h(29.0)
        .mb(4.0)
        .items_center()
        .gap(8.0)
        .child(text(label).font(tokens::UI_12).color(t.text2).w(156.0).max_lines(1).truncate())
        .child(
            row()
                .grow(1.0)
                .items_center()
                .focusable(true)
                .role("checkbox")
                .label(label)
                .on_press(handler)
                .child(checkbox(on, 13.0, t)),
        )
}

fn guard_section(s: &State, t: &tokens::Tokens) -> El {
    // R3 49：旧 sheets.js:220-335 的四个文字链接 + 复选框；F18 flex-wrap。
    // 旧 .dsl-command-guard-options：row-gap 8 / column-gap 14。
    let mut options = row().w_full().mt(8.0).gaps(8.0, 14.0).items_center().flex_wrap();
    for (index, label) in ["A类", "B类", "C类", "自定义"].iter().enumerate() {
        let on = s.blacklist[index];
        options = options.child(
            row()
                .key(format!("blacklist-{index}"))
                .h(18.0)
                .gap(6.0)
                .items_center()
                .hover_group()
                .child(
                    text(*label)
                        .key(format!("blacklist-link-{index}"))
                        .font(tokens::UI_12)
                        .color(t.text1)
                        .group_color(t.accent)
                        .focusable(true)
                        .role("button")
                        .label(*label)
                        .on_press(move |s: &mut State, _tx: &mut rune::Tx| s.guard_class = Some(index)),
                )
                .child(
                    el().key(format!("blacklist-check-{index}"))
                        .focusable(true)
                        .role("checkbox")
                        .label(*label)
                        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                            s.blacklist[index] = !s.blacklist[index];
                        })
                        .child(checkbox(on, 14.0, t)),
                ),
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

fn guard_class_title(index: usize) -> &'static str {
    ["A类 · 硬拦截", "B类 · 拦截，需人工执行", "C类 · 只记录", "自定义 · 全量匹配"][index]
}

/// R3 49 / 75：守卫规则二级弹层（旧 sheets.js:244-335）。z-index 60 的 `.dsl-guard-scrim`。
fn guard_sheet(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    let Some(index) = s.guard_class else { return el(); };
    let class = ["A", "B", "C", "custom"][index.min(3)];
    // 滚动容器要有确定高度（Rune 的 scroll 需边界），取旧 max-height 的可视区再减头行。
    let body_h = ((win_h - 80.0).min(640.0) - 70.0).max(80.0);
    let mut body = col().key("guard-body").w_full().max_h(body_h).min_h(0.0).pr(2.0).scroll(ScrollSpec { stick_bottom: false });
    if class == "custom" {
        if s.guard.custom.is_empty() {
            body = body.child(text("还没有自定义命令").font(tokens::UI_12).color(t.text2).pt(8.0).pb(8.0));
        } else {
            let mut list = col().w_full().gap(4.0).mb(8.0);
            for command in &s.guard.custom {
                list = list.child(
                    row()
                        .key(format!("guard-custom-{command}"))
                        .w_full()
                        .items_center()
                        .gap(8.0)
                        .child(text(command.clone()).font(tokens::MONO_11).color(t.text1).grow(1.0))
                        .child(text(crate::guard::custom_count(s, command).to_string()).font(tokens::UI_12).color(t.text2))
                        .child(
                            el().key(format!("guard-custom-remove-{command}"))
                                .h(28.0)
                                .px(10.0)
                                .radius(8.0)
                                .border(0.5, t.border4)
                                .fill(t.bg1)
                                .center()
                                .hover_fill(dsl_hover(t))
                                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                                .focusable(true)
                                .role("button")
                                .label("删除")
                                .on_press({
                                    let command = command.clone();
                                    move |s: &mut State, _tx: &mut rune::Tx| {
                                        s.guard.custom.retain(|item| item != &command);
                                    }
                                })
                                .child(text("删除").font(tokens::UI_12).color(t.text1)),
                        ),
                );
            }
            body = body.child(list);
        }
        body = body.child(
            row()
                .key("guard-custom-row")
                .w_full()
                .gap(6.0)
                .mt(8.0)
                .child(
                    text_input(&s.guard_custom_input, tokens::UI_12)
                        .key("guard-custom-input")
                        .h(29.0)
                        .grow(1.0)
                        .radius(8.0)
                        .fill(t.bg3)
                        .border(0.5, t.border4)
                        .px(8.0)
                        .color(t.text1)
                        .align_y(Align::Center)
                        .placeholder("输入一条完整命令", t.text3)
                        .on_edit(|s: &mut State| &mut s.guard_custom_input),
                )
                .child(
                    el().key("guard-custom-add")
                        .h(28.0)
                        .px(10.0)
                        .radius(8.0)
                        .border(0.5, t.border4)
                        .fill(t.bg1)
                        .center()
                        .hover_fill(dsl_hover(t))
                        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                        .focusable(true)
                        .role("button")
                        .label("添加")
                        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                            let text = s.guard_custom_input.text.trim().to_string();
                            if !text.is_empty() && !s.guard.custom.contains(&text) {
                                s.guard.custom.push(text);
                                s.guard_custom_input = TextEdit::new("");
                            }
                        })
                        .child(text("添加").font(tokens::UI_12).color(t.text1)),
                ),
        );
    } else {
        let rules = crate::guard::rules_of(s, class);
        // sticky 表头：表头在滚动容器之外固定在上方（旧 thead th position:sticky）。
        body = body.child(
            row()
                .key("guard-table-head")
                .w_full()
                .gap(8.0)
                .px(8.0)
                .py(6.0)
                .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                .child(text("拦截项").font(tokens::UI_12_MED).color(t.text2).grow(1.0))
                .child(text("用途").font(tokens::UI_12_MED).color(t.text2).w(200.0))
                .child(text("历史拦截次数").font(tokens::UI_12_MED).color(t.text2).w(84.0)),
        );
        for rule in rules {
            body = body.child(
                row()
                    .key(format!("guard-rule-{}", rule.id))
                    .w_full()
                    .gap(8.0)
                    .px(8.0)
                    .py(7.0)
                    .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                    .items_start()
                    .child(text(rule.title.clone()).font(tokens::MONO_11).color(t.text1).grow(1.0).wrap_anywhere())
                    .child(text(rule.usage.clone()).font(tokens::UI_12).color(t.text2).w(200.0).wrap_anywhere())
                    .child(
                        row().w(84.0).justify_end().child(
                            text(crate::guard::count(s, &rule.id).to_string())
                                .font(tokens::MONO_12)
                                .color(t.text2)
                                .max_lines(1),
                        ),
                    ),
            );
        }
    }
    panel_scrim("guard-scrim", t)
        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.guard_class = None)
        .child(
            apply_elevation_prominent(
            col()
                .key("guard-sheet")
                .w_frac(1.0)
                .max_w(560.0)
                .max_h((win_h - 80.0).min(640.0).max(0.0))
                .radius(28.0)
                .fill(t.bg2)
                .padding(14.0)
                .child(
                    row()
                        .key("guard-head")
                        .w_full()
                        .h(30.0)
                        .items_center()
                        .gap(8.0)
                        .mb(10.0)
                        .child(text(guard_class_title(index.min(3)).to_string()).font(tokens::UI_16_MED).color(t.text1))
                        .child(el().grow(1.0))
                        .child(
                            el().key("guard-close")
                                .size(30.0, 30.0)
                                .radius(8.0)
                                .center()
                                .hover_fill(dsl_hover(t))
                                .hover_group()
                                .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
                                .focusable(true)
                                .role("button")
                                .label("关闭")
                                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.guard_class = None)
                                .child(icons::icon(icons::CLOSE, 17.0, t.text2).group_color(t.text1)),
                        ),
                )
                .child(body),
                t,
            ),
        )
}

fn checkbox(on: bool, size: f32, t: &tokens::Tokens) -> El {
    // R3 48/60：旧 sheets.js:121-147 的 <input type=checkbox> 未设 accent-color → 系统原生外观。
    // Rune 无原生 checkbox 控件：按 Windows 11 系统控件形态重画（13×13、1px 边、选中主色底+勾），
    // 全部走主题 token（浅色自动反白），不再用 2.5px 自绘方块/固定 #99C8FF #0075FF。
    let (fill, border, ink) = if on {
        (t.accent, t.accent, t.bg0)
    } else {
        (t.bg1, t.text3, t.bg0)
    };
    el()
        .size(size, size)
        .radius(3.0)
        .fill(fill)
        .border(1.0, border)
        .center()
        .child(if on { icons::check_mark(size, ink) } else { el() })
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
        .color(t.text1)
        .align_y(Align::Center)
        .placeholder_font(tokens::UI_13)
}

// ────────────────────────── R3 50/51/65：关主机确认 + 改名 toast ──────────────────────────

fn shutdown_card_shadow(t: &tokens::Tokens) -> [Shadow; 3] {
    // 旧 --sh-elevation-prominent（window.html）三层：0 0 0 .5px border-l4 + 0 3 8 4% + 0 0 20 5%
    [
        Shadow { x: 0.0, y: 0.0, blur: 0.0, spread: 0.5, color: t.border4, inset: false },
        Shadow { x: 0.0, y: 3.0, blur: 8.0, spread: 0.0, color: Color::srgba(0x0000000A), inset: false },
        Shadow { x: 0.0, y: 0.0, blur: 20.0, spread: 0.0, color: Color::srgba(0x0000000D), inset: false },
    ]
}

/// R3 65 / AUD-0406：通用底部居中 toast 列表（旧 rename.js:461-487、585-640）。
/// 旧 snapshot.toasts 可同时悬挂多条：底部 16、列排 gap8、居中、每条 420/max win-32、
/// px12 py8 r16 bg2 shadow-3 12px；text + ` · reason` + 重试（有 sessionId）+ 知道了。
fn rename_toasts(s: &State, t: &tokens::Tokens, win_w: f32) -> Option<El> {
    if s.rename_toasts.is_empty() {
        return None;
    }
    let shadow = if t.dark {
        Color::srgba(0x00000073)
    } else {
        Color::srgba(0x0F172A1F)
    };
    let mut list = col().key("rename-toasts").items_center().gap(8.0);
    for toast in &s.rename_toasts {
        let toast_id = toast.id;
        let mut line = row().items_center().flex_wrap();
        line = line.child(text(toast.text.clone()).font(tokens::UI_12).color(t.text1));
        if !toast.reason.is_empty() {
            line = line.child(
                text(format!(" · {}", toast.reason))
                    .font(tokens::UI_12)
                    .color(t.text1),
            );
        }
        // 旧版：只有带回滚目标（sessionId）的 toast 才给「重试」，点了重新打开同一行编辑器。
        if !toast.session_id.is_empty() {
            let session_id = toast.session_id.clone();
            line = line.child(
                text("重试")
                    .key(format!("rename-toast-retry-{toast_id}"))
                    .ml(8.0)
                    .font(tokens::UI_12)
                    .color(t.accent)
                    .focusable(true)
                    .role("button")
                    .label("重试")
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                        if let Some(session) =
                            s.host_sessions.iter().find(|x| x.id == session_id).cloned()
                        {
                            s.host_rename_inline =
                                Some((session.id.clone(), TextEdit::new(session.name.clone())));
                            s.rename_toasts.retain(|toast| toast.id != toast_id);
                        }
                    }),
            );
        }
        line = line.child(
            text("知道了")
                .key(format!("rename-toast-dismiss-{toast_id}"))
                .ml(8.0)
                .font(tokens::UI_12)
                .color(t.accent)
                .focusable(true)
                .role("button")
                .label("知道了")
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    s.rename_toasts.retain(|toast| toast.id != toast_id);
                }),
        );
        // 旧 className 的 failed/normal 分支在 Rune 里落到 key 上（无独立配色，旧 CSS 亦无差异规则）。
        let key = format!(
            "rename-toast-{toast_id}-{}",
            if toast.failed { "failed" } else { "normal" }
        );
        list = list.child(
            row()
                .key(key)
                .w(420.0)
                .max_w((win_w - 32.0).max(0.0))
                .px(12.0)
                .py(8.0)
                .radius(16.0)
                .fill(t.bg2)
                .box_shadow(Shadow { x: 0.0, y: 12.0, blur: 32.0, spread: 0.0, color: shadow, inset: false })
                .role("status")
                // 旧 RENAME_STYLE.toast `pointer-events:auto`：toast 本体挡住点击；
                // 容器不注册 hit，等价旧容器 `pointer-events:none`（空隙可点穿）。
                .hit()
                .child(line),
        );
    }
    Some(
        col()
            .key("toast-overlay")
            .absolute(0.0, 0.0)
            .w_full()
            .h_full()
            .justify_end()
            .items_center()
            .pb(16.0)
            .child(list),
    )
}

// ────────────────────────── 新建会话 / 设备抽屉 ──────────────────────────

fn new_session_card(s: &State, t: &tokens::Tokens) -> El {
    // R5 §4：旧 cards.js:354-503 侧栏新建会话卡 —— 侧栏内宽、summary 44/px10/gap8/6px 蓝点、
    // body px10 pt7 pb10 gap6 + 顶部 0.5px 分隔线；字段 58px 标签列 + 29px 控件；无「高级项」。
    let mut card = col()
        .key("new-session-card")
        .w((s.sidebar_width - 16.0).max(0.0))
        .ml(8.0)
        .mb(8.0)
        .radius(12.0)
        .fill(t.bg1)
        .border(0.5, t.border3)
        .clip_corners([12.0, 12.0, 12.0, 12.0])
        .child(
            row()
                .key("new-session-summary")
                .w_full()
                .h(44.0)
                .pl(10.0)
                .pr(10.0)
                .gap(8.0)
                .items_center()
                .hover_fill(t.bg2)
                .cursor(Cursor::Default)
                .child(icons::dot(6.0, t.accent))
                .child(text("新建会话").font(tokens::UI_12_MED).color(t.text1)),
        );
    let mut body = col()
        .key("new-session-body")
        .w_full()
        .px(10.0)
        .pt(7.0)
        .pb(10.0)
        .gap(6.0)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1);
    if s.new_session_stage == 0 {
        body = body
            .child(
                row()
                    .w_full()
                    .gap(6.0)
                    .child(new_session_choice(0, "COM 口连接", t))
                    .child(new_session_choice(1, "SSH 远程登录", t)),
            );
        if let Some(error) = &s.new_session_error {
            body = body.child(new_session_error_box(error, t));
        }
        body = body.child(
            row()
                .key("new-session-actions")
                .w_full()
                .items_center()
                .justify_end()
                .gap(6.0)
                .mt(2.0)
                .child(new_session_action("new-session-cancel", "取消", false, t, |s| {
                    s.new_session_open = false;
                }).w_full()),
        );
    } else {
        body = body
            .child(dsl_field(
                "项目",
                dropdown_trigger(crate::DropdownId::NewSessionProject, "new-session-project", project_label(s), t),
                t,
            ))
            .child(dsl_field(
                "会话名称",
                input_control(&s.new_session_name, tokens::UI_12_TNUM, t)
                    .key("new-session-name")
                    .grow(1.0)
                    .max_len(40)
                    .placeholder("例如：Mac 生产机 · 重启排查", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_name),
                t,
            ))
            .child(dsl_field(
                "端口",
                dropdown_trigger(crate::DropdownId::NewSessionPort, "new-session-port", selected_port_label(s, false), t),
                t,
            ))
            .child(dsl_field(
                "波特率",
                dropdown_trigger(
                    crate::DropdownId::NewSessionBaud,
                    "new-session-baud",
                    s.new_session_baud.to_string(),
                    t,
                ),
                t,
            ));
        if let Some(error) = &s.new_session_error {
            body = body.child(new_session_error_box(error, t));
        }
        body = body.child(
            row()
                .key("new-session-actions")
                .w_full()
                .items_center()
                .justify_end()
                .gap(6.0)
                .mt(2.0)
                .child(new_session_action("new-session-back", "返回", false, t, |s| {
                    s.new_session_stage = 0;
                }).grow(1.0))
                .child(new_session_action_state(
                    "new-session-create",
                    if s.new_session_connecting { "正在连接…" } else { "创建会话" },
                    true,
                    !s.new_session_connecting,
                    t,
                    |s| submit_new_session(s),
                ).grow(1.0)),
        );
    }
    card = card.child(body);
    card
}

/// 旧 `.dsl-error`：margin 2 0 6; padding 7 8; hairline danger 35% + line; r8;
/// bg danger-soft(10%)；`<b>title</b>`（block，12/500 danger）+ `<span>body</span>` 与
/// `<code> code · message</code>` 是行内兄弟（同一行流式排布、可换行）；
/// code 为 mono 11、`--dsl-muted`=text2、`overflow-wrap:anywhere`。
fn new_session_error_box(error: &crate::SessionError, t: &tokens::Tokens) -> El {
    let mut line = error.body.clone();
    let mut spans = Vec::new();
    if !error.code.is_empty() {
        if !line.is_empty() {
            line.push(' ');
        }
        let code_start = line.len();
        line.push_str(&error.code);
        spans.push(Span::new(code_start, line.len()).mono().size(11.0).color(t.text2));
    }
    col()
        .key("new-session-error")
        .w_full()
        .mt(2.0)
        .mb(6.0)
        .px(8.0)
        .py(7.0)
        .radius(8.0)
        .border(0.5, t.border1.mix(t.danger, 0.35))
        .fill(t.danger_soft)
        .child(text(error.title.clone()).font(tokens::UI_12_MED).color(t.danger))
        .child(
            rich(line, spans)
                .font(tokens::UI_12_TNUM)
                .color(t.danger)
                .w_full()
                .wrap_anywhere(),
        )
}

/// D9：从新会话卡打开 SSH 草稿前必须确定真实项目键；空/uncategorized 不请求档案并提示。
fn open_ssh_from_new_session(s: &mut State) {
    let Some(project) = crate::projects::selectable_project_key(&s.new_session_project) else {
        let message = crate::projects::project_key_problem(&s.new_session_project)
            .unwrap_or("projectKey must be explicitly provided");
        s.new_session_error = Some(crate::SessionError::validation(message));
        return;
    };
    s.ssh.project = project.clone();
    s.ssh.form = true;
    s.new_session_open = false;
    s.ssh.error = None;
    s.new_session_error = None;
    ssh::request(s, ssh::Op::Profiles(project));
}

fn new_session_choice(kind: u8, label: &'static str, t: &tokens::Tokens) -> El {
    // 旧 `.dsl-new-session-choice`：flex-direction: column; align-items: flex-start; gap: 4px;
    // hover { border-color: primary; background: color-mix(primary 8%, bg1) }。
    col()
        .key(format!("new-session-choice-{kind}"))
        .grow(1.0)
        .items_start()
        .gap(4.0)
        .px(9.0)
        .py(9.0)
        .radius(12.0)
        .fill(t.bg2)
        .border(0.5, t.border2)
        .hover_fill(t.bg1.mix(t.accent, 0.08))
        .hover_border(t.accent)
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            if kind == 0 {
                s.new_session_stage = 1;
                s.new_session_error = None;
            } else {
                open_ssh_from_new_session(s);
            }
        })
        .child(if kind == 0 { icons::icon(icons::TERMINAL, 18.0, t.accent) } else { icons::serial_log(18.0, t.accent) })
        .child(text(label.to_string()).font(tokens::UI_12_MED).color(t.text1))
}

fn new_session_action(
    key: &'static str,
    label: &'static str,
    primary: bool,
    t: &tokens::Tokens,
    f: fn(&mut State),
) -> El {
    new_session_action_state(key, label, primary, true, t, f)
}

fn new_session_action_state(
    key: &'static str,
    label: &'static str,
    primary: bool,
    enabled: bool,
    t: &tokens::Tokens,
    f: fn(&mut State),
) -> El {
    let mut button = el()
        .key(key)
        .h(30.0)
        .px(10.0)
        .radius(8.0)
        .border(0.5, if primary { t.accent } else { t.border4 })
        .fill(if primary { t.accent } else { t.bg1 })
        .center()
        .focusable(enabled)
        .role("button")
        .label(label);
    if enabled {
        button = if primary {
            // 旧 `.dsl-btn.dsl-primary:hover` → accent_hover #5686FE（背景与边框都变）。
            button.hover_fill(t.accent_hover).hover_border(t.accent_hover)
        } else {
            button.hover_fill(t.bg2)
        };
    } else {
        button = button.disabled(true).opacity(0.6);
    }
    button
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| f(s))
        .child(text(label).font(tokens::UI_12).color(if primary { Color::WHITE } else { t.text1 }))
}

/// 独立「创建项目」对话框：项目名称 + 源文件夹（本机原生文件夹选择器）+ 本地校验。
fn project_create_dialog(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    let dialog = &s.project_dialog;
    let mut body = col()
        .key("project-create-body")
        .w_full()
        .px(18.0)
        .py(14.0)
        .gap(10.0)
        .child(
            row()
                .key("project-create-name")
                .w_full()
                .h(34.0)
                .radius(8.0)
                .fill(t.bg3)
                .border(1.0, t.accent)
                .items_center()
                .px(10.0)
                .gap(8.0)
                .child(icons::icon16(icons::FOLDER_CLOSED, 16.0, t.text2, 1.0))
                .child(
                    text_input(&dialog.name, tokens::UI_12)
                        .key("project-create-name-input")
                        .grow(1.0)
                        .h(30.0)
                        .fill(Color::TRANSPARENT)
                        .color(t.text1)
                        .align_y(Align::Center)
                        .placeholder("项目名称", t.text3)
                        .max_len(40)
                        .on_edit(|s: &mut State| &mut s.project_dialog.name),
                ),
        )
        .child(text("源文件夹").font(tokens::UI_12_MED).color(t.text2))
        .child(
            col()
                .key("project-create-folders-box")
                .w_full()
                .min_h(116.0)
                .radius(10.0)
                .fill(t.bg2)
                .border(1.0, t.border3)
                .border_dash(5.0, 4.0)
                .items_center()
                .justify_center()
                .px(12.0)
                .py(12.0)
                .gap(10.0)
                .child(
                    text("在此电脑上添加文件夹 ▾")
                        .key("project-create-add-hint")
                        .font(tokens::UI_12)
                        .color(t.text2),
                )
                .child(
                    row()
                        .key("project-create-add-folders")
                        .h(28.0)
                        .px(10.0)
                        .radius(8.0)
                        .fill(t.bg3)
                        .border(0.5, t.border4)
                        .hover_fill(t.hover)
                        .items_center()
                        .gap(6.0)
                        .focusable(!dialog.submitting)
                        .role("button")
                        .label("添加")
                        .disabled(dialog.submitting)
                        .on_press(|_s: &mut State, tx: &mut rune::Tx| {
                            tx.open_folders(
                                rune::FileDialogOptions { title: "添加源文件夹".into(), ..Default::default() },
                                |s: &mut crate::State,
                                 result: rune::FileDialogFilesResult,
                                 _tx: &mut rune::Tx| {
                                    match result {
                                        Ok(Some(paths)) => {
                                            let picked: Vec<String> = paths
                                                .iter()
                                                .map(|path| path.to_string_lossy().into_owned())
                                                .collect();
                                            s.project_dialog.add_folders(&picked);
                                        }
                                        Ok(None) => {}
                                        Err(error) => {
                                            s.project_dialog.error = Some(format!("选择文件夹失败：{error}"));
                                        }
                                    }
                                },
                            );
                        })
                        .child(icons::icon16(icons::FOLDER_PLUS, 15.0, t.text1, 1.0))
                        .child(text("添加").font(tokens::UI_12).color(t.text1)),
                ),
        );
    if !dialog.folders.is_empty() {
        for (index, folder) in dialog.folders.iter().enumerate() {
            let display = folder.clone();
            body = body.child(
                row()
                    .key(format!("project-create-folder-{index}"))
                    .w_full()
                    .min_h(30.0)
                    .px(8.0)
                    .radius(8.0)
                    .fill(t.bg3)
                    .items_center()
                    .gap(6.0)
                    .child(icons::icon16(icons::FOLDER_CLOSED, 14.0, t.text2, 1.0))
                    .child(text(display).font(tokens::UI_12).color(t.text1).truncate().grow(1.0))
                    .child(
                        el()
                            .key(format!("project-create-folder-remove-{index}"))
                            .size(20.0, 20.0)
                            .center()
                            .hover_fill(t.hover)
                            .focusable(!dialog.submitting)
                            .role("button")
                            .label("移除文件夹")
                            .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                                s.project_dialog.remove_folder(index);
                            })
                            .child(icons::icon(icons::CLOSE, 12.0, t.text2)),
                    ),
            );
        }
    }
    if let Some(error) = &dialog.error {
        body = body.child(
            new_session_error_box(
                &crate::SessionError::message(error),
                t,
            ),
        );
    }
    let can_submit = !dialog.submitting;
    col()
        .key("project-create-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(t.bg0.alpha(0.72))
        .backdrop_blur(2.0)
        .items_center()
        .pt((win_h * 0.12).max(12.0))
        .child(
            col()
                .key("project-create-modal")
                .w(520.0)
                .max_h((win_h * 0.78).max(220.0))
                .radius(24.0)
                .fill(t.bg2)
                .box_shadow(shutdown_card_shadow(t)[0])
                .box_shadow(shutdown_card_shadow(t)[1])
                .box_shadow(shutdown_card_shadow(t)[2])
                .child(
                    row()
                        .key("project-create-head")
                        .w_full()
                        .h(52.0)
                        .pl(20.0)
                        .pr(16.0)
                        .items_center()
                        .justify_between()
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                        .child(text("创建项目").font(tokens::UI_16_MED).color(t.text1))
                        .child(
                            el()
                                .key("project-create-close")
                                .size(28.0, 28.0)
                                .radius(8.0)
                                .center()
                                .hover_fill(t.hover)
                                .focusable(true)
                                .role("button")
                                .label("关闭")
                                .on_press(|s: &mut State, _tx: &mut rune::Tx| {
                                    s.project_dialog.close();
                                })
                                .child(icons::icon(icons::CLOSE, 16.0, t.text2)),
                        ),
                )
                .child(body)
                .child(
                    row()
                        .key("project-create-foot")
                        .w_full()
                        .h(56.0)
                        .pl(16.0)
                        .pr(16.0)
                        .gap(8.0)
                        .justify_end()
                        .items_center()
                        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                        .child(new_session_action("project-create-cancel", "取消", false, t, |s| {
                            s.project_dialog.close();
                        }))
                        .child(new_session_action_state(
                            "project-create-submit",
                            if dialog.submitting { "创建中…" } else { "创建项目" },
                            true,
                            can_submit,
                            t,
                            |s| submit_project_create(s),
                        )),
                ),
        )
}

/// 本地校验通过后发 `projects.create`（壳专用动作）；错误留在对话框内。
pub(crate) fn submit_project_create(s: &mut State) {
    if s.project_dialog.submitting {
        return;
    }
    if !crate::startup::can_operate(s) {
        s.project_dialog.error = Some(crate::startup::RESTORING_TEXT.to_string());
        return;
    }
    match s.project_dialog.validate(&s.host_projects) {
        Ok((name, folders)) => {
            s.project_dialog.error = None;
            let Some(tx) = &s.host_cmd else {
                s.project_dialog.error = Some("Host 未连接".to_string());
                return;
            };
            s.projects_seq += 1;
            s.project_dialog.last_request = s.projects_seq;
            s.project_dialog.submitting = true;
            if tx.try_send(host_source::HostCommand::ProjectCreate {
                request_id: s.projects_seq,
                name,
                folders,
            }).is_err() {
                s.project_dialog.submitting = false;
                s.project_dialog.error = Some("Host 命令队列已满".to_string());
            }
        }
        Err(error) => s.project_dialog.error = Some(error),
    }
}

/// 会话编辑模态（右键会话「编辑」）：会话名 + 串口参数（SSH 仅会话名）。
/// 保存时只提交真正变化的字段；失败错误显示在模态内并保持打开。
fn session_edit_modal(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    let Some(edit) = s.session_edit.as_ref() else {
        return el().key("session-edit-none");
    };
    let submit_keys = |s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx| -> bool {
        match ev.key {
            rune::Key::Enter => {
                crate::host_adapter::host_submit_session_edit(s);
                true
            }
            rune::Key::Escape => {
                crate::host_adapter::host_cancel_session_edit(s);
                true
            }
            _ => false,
        }
    };
    let mut body = col()
        .key("session-edit-body")
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(10.0)
        .child(modal_field(
            "会话名",
            input_control(&edit.name, tokens::UI_12, t)
                .key("session-edit-name")
                .grow(1.0)
                .max_len(40)
                .autofocus()
                .placeholder("会话名称", t.text3)
                .on_edit(|s: &mut State| &mut s.session_edit.as_mut().expect("session edit").name)
                .on_input_key(submit_keys),
            t,
        ));
    if edit.is_serial {
        body = body
            .child(modal_field(
                "波特率",
                input_control(&edit.baud, tokens::UI_12_TNUM, t)
                    .key("session-edit-baud")
                    .grow(1.0)
                    .max_len(10)
                    .placeholder("例如 115200", t.text3)
                    .on_edit(|s: &mut State| &mut s.session_edit.as_mut().expect("session edit").baud)
                    .on_input_key(submit_keys),
                t,
            ))
            .child(modal_field(
                "数据位",
                dropdown_trigger(
                    crate::DropdownId::SessionEditDataBits,
                    "session-edit-data-bits",
                    edit.data_bits.to_string(),
                    t,
                ),
                t,
            ))
            .child(modal_field(
                "校验",
                dropdown_trigger(
                    crate::DropdownId::SessionEditParity,
                    "session-edit-parity",
                    edit.parity.clone(),
                    t,
                ),
                t,
            ))
            .child(modal_field(
                "停止位",
                dropdown_trigger(
                    crate::DropdownId::SessionEditStopBits,
                    "session-edit-stop-bits",
                    edit.stop_bits.to_string(),
                    t,
                ),
                t,
            ))
            .child(modal_field(
                "流控",
                dropdown_trigger(
                    crate::DropdownId::SessionEditFlow,
                    "session-edit-flow",
                    edit.flow.clone(),
                    t,
                ),
                t,
            ));
    }
    if let Some(error) = &edit.error {
        body = body.child(new_session_error_box(&crate::SessionError::message(error), t));
    }
    let submitting = edit.submitting;
    col()
        .key("session-edit-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(t.bg0.alpha(0.72))
        .backdrop_blur(2.0)
        .items_center()
        .pt((win_h * 0.12).max(12.0))
        // 不用 `.modal`（它会让根层级的 select 浮层变成 inert）：沿用项目/新建弹层的
        // scrim 点击关闭 + Esc 关闭，点击面板内部由子节点消费、不会冒泡到 scrim。
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            crate::host_adapter::host_cancel_session_edit(s)
        })
        .on_escape(|s: &mut State, _tx: &mut rune::Tx| {
            crate::host_adapter::host_cancel_session_edit(s)
        })
        .child(
            col()
                .key("session-edit-modal")
                .w(480.0)
                .max_h((win_h * 0.72).max(200.0))
                .radius(28.0)
                .fill(t.bg2)
                .box_shadow(shutdown_card_shadow(t)[0])
                .box_shadow(shutdown_card_shadow(t)[1])
                .box_shadow(shutdown_card_shadow(t)[2])
                .child(
                    row()
                        .key("session-edit-head")
                        .w_full()
                        .h(48.0)
                        .pl(16.0)
                        .pr(16.0)
                        .gap(8.0)
                        .items_center()
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                        .child(text("编辑会话").font(tokens::UI_16_MED).color(t.text1)),
                )
                .child(body)
                .child(
                    row()
                        .key("session-edit-foot")
                        .w_full()
                        .h(52.0)
                        .pl(16.0)
                        .pr(16.0)
                        .gap(8.0)
                        .justify_end()
                        .items_center()
                        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                        .child(new_session_action("session-edit-cancel", "取消", false, t, |s| {
                            crate::host_adapter::host_cancel_session_edit(s);
                        }))
                        .child(new_session_action_state(
                            "session-edit-submit",
                            if submitting { "保存中…" } else { "保存" },
                            true,
                            !submitting,
                            t,
                            |s| crate::host_adapter::host_submit_session_edit(s),
                        )),
                ),
        )
}

/// 480px 模态的字段行：旧 SHEET_STYLE.row = 96px 标签列 + gap 8 + 29px 控件、mb 2。
fn modal_field(label: &'static str, control: El, t: &tokens::Tokens) -> El {
    row()
        .w_full()
        .min_h(DSL_CONTROL_H)
        .mb(2.0)
        .items_center()
        .gap(8.0)
        .child(
            text(label)
                .font(tokens::UI_12)
                .color(t.text2)
                .w(96.0)
                .max_lines(1)
                .truncate(),
        )
        .child(control.grow(1.0))
}

fn new_session_ports_refresh(t: &tokens::Tokens) -> El {
    el()
        .key("new-session-refresh-ports")
        .size(DSL_CONTROL_H, DSL_CONTROL_H)
        .radius(8.0)
        .border(0.5, t.border4)
        .fill(t.bg1)
        .center()
        .hover_fill(t.bg2)
        .focusable(true)
        .role("button")
        .label("刷新端口")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| {
            s.ports_poll_at = 0.0;
        })
        .child(text("⟳").font(tokens::UI_13).color(t.text1))
}

fn new_session_advanced_rows(s: &State, t: &tokens::Tokens) -> Vec<El> {
    let mut rows = vec![
        modal_field(
            "数据位",
            dropdown_trigger(
                crate::DropdownId::NewSessionDataBits,
                "new-session-data-bits",
                s.new_session_data_bits.to_string(),
                t,
            ),
            t,
        ),
        modal_field(
            "校验",
            dropdown_trigger(
                crate::DropdownId::NewSessionParity,
                "new-session-parity",
                parity_label(s.new_session_parity).to_string(),
                t,
            ),
            t,
        ),
        modal_field(
            "停止位",
            dropdown_trigger(
                crate::DropdownId::NewSessionStopBits,
                "new-session-stop-bits",
                s.new_session_stop_bits.to_string(),
                t,
            ),
            t,
        ),
        modal_field(
            "流控",
            dropdown_trigger(
                crate::DropdownId::NewSessionFlow,
                "new-session-flow",
                flow_label(s.new_session_flow).to_string(),
                t,
            ),
            t,
        ),
    ];
    for (key, label, value, set) in [
        ("new-session-rts", "RTS", s.new_session_rts, 0u8),
        ("new-session-dtr", "DTR", s.new_session_dtr, 1u8),
    ] {
        rows.push(modal_field(
            label,
            row()
                .key(key)
                .h(DSL_CONTROL_H)
                .items_center()
                .focusable(true)
                .role("checkbox")
                .label(label)
                .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                    if set == 0 {
                        s.new_session_rts = !s.new_session_rts;
                    } else {
                        s.new_session_dtr = !s.new_session_dtr;
                    }
                })
                .child(checkbox(value, 14.0, t)),
            t,
        ));
    }
    rows
}

pub(crate) fn submit_new_session(s: &mut State) {
    if s.host_mode && !crate::startup::can_operate(s) {
        s.new_session_error = Some(crate::SessionError::message(
            crate::startup::RESTORING_TEXT,
        ));
        return;
    }
    if s.host_mode && crate::update::hardware_update_block_reason(s).is_some() {
        s.new_session_error = Some(crate::SessionError::message(
            crate::update::UPDATE_IN_PROGRESS_MESSAGE,
        ));
        return;
    }
    let ssh = s.new_session_modal && s.new_session_modal_type == 1;
    if ssh {
        let host = s.new_session_host.text.trim().to_string();
        let user = s.new_session_user.text.trim().to_string();
        let Ok(port) = s.new_session_ssh_port.text.trim().parse::<u16>() else {
            s.new_session_error = Some(crate::SessionError::message("请选择端口"));
            return;
        };
        if host.is_empty() || user.is_empty() || port == 0 {
            s.new_session_error = Some(crate::SessionError::message(
                if host.is_empty() { "主机不能为空" } else { "用户不能为空" },
            ));
            return;
        }
        let Some(project) = crate::projects::selectable_project_key(&s.new_session_project) else {
            let message = crate::projects::project_key_problem(&s.new_session_project)
                .unwrap_or("projectKey must be explicitly provided");
            s.new_session_error = Some(crate::SessionError::validation(message));
            return;
        };
        let name = s.new_session_name.text.trim().to_string();
        let mut fields: Vec<String> = vec![
            format!(r#""host":"{}""#, host_source::json_escape(&host)),
            format!(r#""user":"{}""#, host_source::json_escape(&user)),
            format!(r#""port":{port}"#),
            format!(r#""projectKey":"{}""#, host_source::json_escape(&project)),
        ];
        if !name.is_empty() {
            fields.push(format!(r#""name":"{}""#, host_source::json_escape(&name)));
        }
        match s.new_session_auth_mode {
            2 => {
                if !s.new_session_profile.is_empty() {
                    fields.push(format!(r#""profileId":"{}""#, host_source::json_escape(&s.new_session_profile)));
                    if !s.new_session_password.text.is_empty() {
                        fields.push(format!(r#""password":"{}""#, host_source::json_escape(&s.new_session_password.text)));
                    }
                } else {
                    if s.new_session_password.text.is_empty() {
                        s.new_session_error = Some(crate::SessionError::message("托管密钥需要一次性口令"));
                        return;
                    }
                    fields.push(r#""managedKey":true"#.to_string());
                    fields.push(format!(r#""password":"{}""#, host_source::json_escape(&s.new_session_password.text)));
                }
            }
            1 => {
                if s.new_session_identity.text.trim().is_empty() {
                    s.new_session_error = Some(crate::SessionError::message("请填写身份文件"));
                    return;
                }
                fields.push(format!(r#""identityFile":"{}""#, host_source::json_escape(s.new_session_identity.text.trim())));
            }
            _ => {}
        }
        let json = format!("{{{}}}", fields.join(","));
        if s.host_mode {
            let Some(tx) = &s.host_cmd else {
                s.new_session_error = Some(crate::SessionError::message("Host 未连接"));
                return;
            };
            if tx.try_send(host_source::HostCommand::Ssh(String::new(), ssh::Op::Open(ssh::Options(json)))).is_ok() {
                s.ns_seq += 1;
                s.host_optimistic.push(OptimisticOpen {
                    id: format!("ns-{}", s.ns_seq),
                    name: if name.is_empty() { format!("{user}@{host}") } else { name },
                    project: crate::projects::project_choice_label(&s.new_session_project, &s.host_projects),
                    session_type: "ssh".into(),
                    state: 0,
                    reason: String::new(),
                });
                s.new_session_error = None;
                s.new_session_connecting = true;
                s.new_session_connect_at = s.now + 15.0;
            } else {
                s.new_session_error = Some(crate::SessionError::message("Host 命令队列已满"));
            }
        } else {
            s.new_session_open = false;
            s.new_session_modal = false;
            s.new_session_error = None;
        }
        return;
    }
    let path = s.new_session_port.trim().to_string();
    let name = s.new_session_name.text.trim().to_string();
    // 统一持久会话：path 必填，strong stableId 可选（用于跨 COM 重连）；
    // 输入校验只按当前契约；旧开关不再产生分支。
    if path.is_empty() {
        s.new_session_error = Some(crate::SessionError::validation("COM port path is required"));
        return;
    }
    let stable = if !s.new_session_stable.text.trim().is_empty() {
        s.new_session_stable.text.trim().to_string()
    } else if !s.new_session_port_stable.is_empty() {
        s.new_session_port_stable.clone()
    } else {
        path.clone()
    };
    if stable.chars().count() > 128 {
        s.new_session_error = Some(crate::SessionError::validation("stableId must be at most 128 characters"));
        return;
    }
    let Some(project) = crate::projects::selectable_project_key(&s.new_session_project) else {
        let message = crate::projects::project_key_problem(&s.new_session_project)
            .unwrap_or("projectKey must be explicitly provided");
        s.new_session_error = Some(crate::SessionError::validation(message));
        return;
    };
    let kind = if s.new_session_port_kind.is_empty() { "unknown" } else { s.new_session_port_kind.as_str() };
    let mut fields: Vec<String> = vec![
        format!(r#""path":"{}""#, host_source::json_escape(&path)),
        format!(r#""kind":"{}""#, host_source::json_escape(kind)),
        format!(r#""baudRate":{}"#, s.new_session_baud),
        format!(r#""dataBits":{}"#, s.new_session_data_bits),
        format!(r#""parity":"{}""#, parity_label(s.new_session_parity)),
        format!(r#""stopBits":{}"#, s.new_session_stop_bits),
        format!(r#""flow":"{}""#, flow_label(s.new_session_flow)),
    ];
    if !stable.is_empty() {
        fields.push(format!(r#""stableId":"{}""#, host_source::json_escape(&stable)));
    }
    if s.new_session_rts {
        fields.push(r#""rts":true"#.to_string());
    }
    if s.new_session_dtr {
        fields.push(r#""dtr":true"#.to_string());
    }
    fields.push(format!(r#""projectKey":"{}""#, host_source::json_escape(&project)));
    if !name.is_empty() {
        fields.push(format!(r#""name":"{}""#, host_source::json_escape(&name)));
    }
    let json = format!("{{{}}}", fields.join(","));
    if s.host_mode {
        let Some(tx) = &s.host_cmd else {
            s.new_session_error = Some(crate::SessionError::message("Host 未连接"));
            return;
        };
        if tx.try_send(host_source::HostCommand::Serial(String::new(), serial::Op::OpenJson(json))).is_ok() {
            s.ns_seq += 1;
            s.host_optimistic.push(OptimisticOpen {
                id: format!("ns-{}", s.ns_seq),
                name: if name.is_empty() { path.clone() } else { name },
                project: crate::projects::project_choice_label(&s.new_session_project, &s.host_projects),
                session_type: "serial".into(),
                state: 0,
                reason: String::new(),
            });
            s.new_session_error = None;
            s.new_session_connecting = true;
            s.new_session_connect_at = s.now + 15.0;
        } else {
            s.new_session_error = Some(crate::SessionError::message("Host 命令队列已满"));
        }
    } else {
        s.new_session_open = false;
        s.new_session_modal = false;
        s.new_session_error = None;
    }
}

/// R1 item 15：旧 client-src/ui/new-session.js:811-823,1085-1117 的 480px 居中模态。
fn new_session_modal(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    let mut body = col()
        .key("new-session-modal-body")
        .w_full()
        .px(16.0)
        .py(12.0)
        .gap(10.0)
        .child(
            row()
                .key("new-session-modal-branch")
                .w_full()
                .min_h(DSL_CONTROL_H)
                .items_center()
                .gap(8.0)
                .child(text("新建于").font(tokens::UI_12).color(t.text2).w(96.0))
                .child(dropdown_trigger(
                    crate::DropdownId::NewSessionModalBranch,
                    "new-session-modal-branch-select",
                    branch_label(s),
                    t,
                )),
        )
        .child(
            row()
                .key("new-session-modal-types")
                .w_full()
                .gap(8.0)
                .child(new_session_modal_type(s, 0, "▣ COM 口", t))
                .child(new_session_modal_type(s, 1, "▣ SSH 远程登录", t)),
        );
    if s.new_session_modal_type == 0 {
        body = body
            .child(modal_field(
                "端口",
                row()
                    .w_full()
                    .gap(6.0)
                    .child(dropdown_trigger(
                        crate::DropdownId::NewSessionModalPort,
                        "new-session-modal-port",
                        selected_port_label(s, true),
                        t,
                    ))
                    .child(new_session_ports_refresh(t)),
                t,
            ))
            .child(modal_field(
                "波特率",
                dropdown_trigger(
                    crate::DropdownId::NewSessionModalBaud,
                    "new-session-modal-baud",
                    s.new_session_baud.to_string(),
                    t,
                ),
                t,
            ))
            .child(modal_field(
                "稳定 ID",
                input_control(&s.new_session_stable, tokens::UI_12_TNUM, t)
                    .key("new-session-stable-id")
                    .grow(1.0)
                    .placeholder("序列号或 PnP ID", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_stable),
                t,
            ));
        body = body.child(
            el()
                .key("new-session-modal-advanced")
                .focusable(true)
                .role("button")
                .label("高级")
                .on_press(|s: &mut State, _tx: &mut rune::Tx| s.new_session_advanced = !s.new_session_advanced)
                .child(text(if s.new_session_advanced { "▾ 高级" } else { "▸ 高级" }).font(tokens::UI_12).color(t.text3)),
        );
        if s.new_session_advanced {
            for row in new_session_advanced_rows(s, t) {
                body = body.child(row);
            }
        }
    } else {
        body = body
            .child(modal_field(
                "SSH 档案",
                dropdown_trigger(
                    crate::DropdownId::NewSessionModalProfile,
                    "new-session-modal-profile",
                    new_session_profile_label(s),
                    t,
                ),
                t,
            ))
            .child(modal_field(
                "主机",
                input_control(&s.new_session_host, tokens::UI_12_TNUM, t)
                    .key("new-session-modal-host")
                    .grow(1.0)
                    .placeholder("主机名或 IP", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_host),
                t,
            ))
            .child(modal_field(
                "端口",
                input_control(&s.new_session_ssh_port, tokens::UI_12_TNUM, t)
                    .key("new-session-modal-ssh-port")
                    .grow(1.0)
                    .placeholder("22", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_ssh_port),
                t,
            ))
            .child(modal_field(
                "用户",
                input_control(&s.new_session_user, tokens::UI_12_TNUM, t)
                    .key("new-session-modal-user")
                    .grow(1.0)
                    .placeholder("用户名", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_user),
                t,
            ))
            .child(modal_field(
                "认证方式",
                dropdown_trigger(
                    crate::DropdownId::NewSessionModalAuthMode,
                    "new-session-modal-auth-mode",
                    ssh_mode_label(s.new_session_auth_mode).to_string(),
                    t,
                ),
                t,
            ));
        if s.new_session_auth_mode == 2 {
            body = body.child(modal_field(
                "一次性口令",
                input_control(&s.new_session_password, tokens::UI_12_TNUM, t)
                    .key("new-session-modal-password")
                    .grow(1.0)
                    .secure()
                    .on_edit(|s: &mut State| &mut s.new_session_password),
                t,
            ));
        } else {
            body = body.child(modal_field(
                "身份文件",
                input_control(&s.new_session_identity, tokens::UI_12_TNUM, t)
                    .key("new-session-modal-identity")
                    .grow(1.0)
                    .placeholder("例如 ~/.ssh/id_ed25519", t.text3)
                    .on_edit(|s: &mut State| &mut s.new_session_identity),
                t,
            ));
        }
    }
    body = body.child(modal_field(
        "名称（可选）",
        input_control(&s.new_session_name, tokens::UI_12_TNUM, t)
            .key("new-session-modal-name")
            .grow(1.0)
            .max_len(40)
            .placeholder("例如：Mac 生产机 · 重启排查", t.text3)
            .on_edit(|s: &mut State| &mut s.new_session_name),
        t,
    ));
    if let Some(error) = &s.new_session_error {
        body = body.child(new_session_error_box(error, t));
    }
    col()
        .key("new-session-modal-overlay")
        .absolute(0.0, 0.0)
        .w_full()
        .h_full()
        .fill(t.bg0.alpha(0.72))
        .backdrop_blur(2.0)
        .items_center()
        .pt((win_h * 0.12).max(12.0))
        .child(
            col()
                .key("new-session-modal")
                .w(480.0)
                .max_h((win_h * 0.72).max(200.0))
                .radius(28.0)
                .fill(t.bg2)
                .box_shadow(shutdown_card_shadow(t)[0])
                .box_shadow(shutdown_card_shadow(t)[1])
                .box_shadow(shutdown_card_shadow(t)[2])
                .child(
                    row()
                        .key("new-session-modal-head")
                        .w_full()
                        .h(48.0)
                        .pl(16.0)
                        .pr(16.0)
                        .gap(8.0)
                        .items_center()
                        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
                        .child(text("新建会话").font(tokens::UI_16_MED).color(t.text1)),
                )
                .child(body)
                .child(
                    row()
                        .key("new-session-modal-foot")
                        .w_full()
                        .h(52.0)
                        .pl(16.0)
                        .pr(16.0)
                        .gap(8.0)
                        .justify_end()
                        .items_center()
                        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
                        .child(new_session_action("new-session-modal-cancel", "取消", false, t, |s| {
                            s.new_session_modal = false;
                        }))
                        .child(new_session_action_state(
                            "new-session-modal-create",
                            if s.new_session_connecting { "连接中…" } else { "创建会话" },
                            true,
                            !s.new_session_connecting,
                            t,
                            |s| submit_new_session(s),
                        )),
                ),
        )
}

fn new_session_modal_type(s: &State, kind: u8, label: &'static str, t: &tokens::Tokens) -> El {
    let active = s.new_session_modal_type == kind;
    el()
        .key(format!("new-session-modal-type-{kind}"))
        .grow(1.0)
        .h(48.0)
        .radius(8.0)
        .border(0.5, if active { t.accent } else { t.border2 })
        .fill(t.bg1)
        .center()
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.new_session_modal_type = kind;
            s.new_session_stage = if kind == 0 { 1 } else { 2 };
        })
        .child(text(label).font(tokens::UI_12).color(t.text1))
}

/// 真实 Host 逻辑分析仪生产控制栏 + 独立 STOP + 波形/空态视图。
fn logic_ctrl_btn(
    key: impl Into<String>,
    label: &'static str,
    t: &tokens::Tokens,
    on_press: impl Fn(&mut State, &mut rune::Tx) + 'static,
) -> El {
    row()
        .key(key.into())
        .h(22.0)
        .px(7.0)
        .radius(5.0)
        .fill(t.bg1)
        .border(0.5, t.border2)
        .hover_fill(t.hover)
        .center()
        .focusable(true)
        .role("button")
        .label(label)
        .on_press(on_press)
        .child(text(label).font(tokens::UI_10_5).color(t.text1))
}

fn submit_logic_live(s: &mut State, op: crate::logic_live::LogicLiveOp, is_open: bool) {
    let project_key = match &op {
        crate::logic_live::LogicLiveOp::SessionList { project_key }
        | crate::logic_live::LogicLiveOp::SessionOpen { project_key, .. }
        | crate::logic_live::LogicLiveOp::SessionClose { project_key, .. }
        | crate::logic_live::LogicLiveOp::SessionStatus { project_key, .. }
        | crate::logic_live::LogicLiveOp::CaptureConfig { project_key, .. }
        | crate::logic_live::LogicLiveOp::CaptureStartBurst { project_key, .. }
        | crate::logic_live::LogicLiveOp::CaptureStartStream { project_key, .. }
        | crate::logic_live::LogicLiveOp::ReadSamples { project_key, .. } => project_key.clone(),
    };
    if let Err(err) = crate::logic_live::validate_project_key(&project_key) {
        s.logic_live.last_status_note = Some(format!("{}（{}）", err.message, err.code));
        s.logic_live.last_error = Some(err);
        return;
    }
    s.set_logic_project(&project_key);
    let Some(cmd_tx) = s.host_cmd.as_ref() else {
        s.logic_live.last_status_note = Some("Host 尚未就绪，Logic 请求未发送".to_string());
        return;
    };
    let request_id = if is_open {
        s.logic_live.next_open_request(&project_key)
    } else {
        s.logic_live.next_cmd_request_id()
    };
    if cmd_tx
        .try_send(crate::host_source::HostCommand::LogicLive { request_id, op, generation: crate::private_shell::generation() })
        .is_err()
    {
        s.logic_live.last_status_note = Some("Host 命令队列已满，Logic 请求未提交".to_string());
    }
}

/// 独立 STOP 提交通道：直接向 `s.logic_stop_tx` 发送，完全绕过 `s.host_cmd` 与 `run_commands`。
pub(crate) fn submit_logic_stop(s: &mut State, project_key: String, session_id: String) {
    if !crate::private_shell::connected() && let Err(mut err) = crate::logic_live::validate_project_key(&project_key) {
        err.outcome = Some("unknown".to_string());
        let req = s.logic_live.next_stop_request(&project_key, &session_id);
        s.logic_live.apply_event(crate::logic_live::LogicLiveEvent {
            request_id: req.stop_seq,
            is_stop: true,
            project_key: Some(project_key),
            session_id: Some(req.session_id),
            result: crate::logic_live::LogicLiveResult::Stopped(Err(err)),
        });
        return;
    }
    let req = s.logic_live.next_stop_request(&project_key, &session_id);
    if let Some(stop_tx) = s.logic_stop_tx.as_ref() {
        if stop_tx.try_send(req.clone()).is_err() {
            let mut err = crate::logic_live::LogicLiveError::new(
                crate::logic_live::CODE_QUEUE_FULL,
                "stop-submit-failed",
                "STOP 独立通道已满或已断开，当前状态未知",
            );
            err.outcome = Some("unknown".to_string());
            s.logic_live.apply_event(crate::logic_live::LogicLiveEvent {
                request_id: req.stop_seq,
                is_stop: true,
                project_key: Some(req.project_key),
                session_id: Some(req.session_id),
                result: crate::logic_live::LogicLiveResult::Stopped(Err(err)),
            });
        }
    } else {
        let mut err = crate::logic_live::LogicLiveError::new(
            crate::logic_live::CODE_TRANSPORT,
            "stop-channel-unavailable",
            "STOP 独立通道未就绪，STOP 未发送，当前状态未知",
        );
        err.outcome = Some("unknown".to_string());
        s.logic_live.apply_event(crate::logic_live::LogicLiveEvent {
            request_id: req.stop_seq,
            is_stop: true,
            project_key: Some(req.project_key),
            session_id: Some(req.session_id),
            result: crate::logic_live::LogicLiveResult::Stopped(Err(err)),
        });
    }
}

/// 构造生产 `logic-live-read-btn` 使用的读取请求（严格遵守 Host `maxPageBytes = 16384`）。
pub(crate) fn build_live_read_samples_op(
    s: &State,
    project_key: String,
    session_id: String,
) -> crate::logic_live::LogicLiveOp {
    let (cursor, offset_bytes) = if !s.logic_live.eof {
        (s.logic_live.next_cursor.clone(), s.logic_live.next_offset)
    } else {
        (None, None)
    };
    crate::logic_live::LogicLiveOp::ReadSamples {
        project_key,
        session_id,
        capture_id: s.logic_live.active_capture_id.clone(),
        generation: Some(s.logic_live.generation),
        cursor,
        offset_bytes,
        limit: Some(crate::logic_live::LOGIC_MAX_PAGE_BYTES),
    }
}

fn render_live_logic_body(s: &State, t: &tokens::Tokens, mut page: El, has_tabs: bool) -> El {
    let status_text = s.logic_live.status_badge_text();
    let stop_unknown = s.logic_live.capture_state == crate::logic_live::CaptureLifecycle::Unknown
        || s.logic_live.dirty;
    let bar_bg = if s.logic_live.unavailable.is_some() || stop_unknown {
        t.warn_soft
    } else {
        t.bg2
    };
    let bar_fg = if s.logic_live.unavailable.is_some() || stop_unknown {
        t.warn_ink
    } else {
        t.text1
    };
    let mut live_bar = row()
        .key("logic-live-status-bar")
        .w_full()
        .h(34.0)
        .px(10.0)
        .gap(5.0)
        .items_center()
        .fill(bar_bg)
        .border_sides([0.0, 0.0, 0.5, 0.0], t.border1)
        .child(
            text(format!("逻辑：{status_text}"))
                .key("logic-live-status-text")
                .font(tokens::UI_11)
                .color(bar_fg)
                .grow(1.0)
                .min_w(0.0)
                .max_lines(1)
                .truncate(),
        )
        .child(logic_ctrl_btn("logic-live-list-btn", "刷新设备", t, |s, _| {
            let Some(project_key) = s.active_project_key() else {
                s.logic_live.last_status_note = Some("未选择唯一项目（projectKey）".to_string());
                return;
            };
            submit_logic_live(s, crate::logic_live::LogicLiveOp::SessionList { project_key }, false);
        }))
        .child(logic_ctrl_btn("logic-live-open-btn", "打开", t, |s, _| {
            let Some(project_key) = s.active_project_key() else {
                s.logic_live.last_status_note = Some("未选择唯一项目（projectKey）".to_string());
                return;
            };
            let device_ref = s.logic_live.devices.first().map(|d| d.device_ref.clone());
            submit_logic_live(
                s,
                crate::logic_live::LogicLiveOp::SessionOpen {
                    project_key,
                    device_ref,
                    stable_id: None,
                    serial_number: None,
                },
                true,
            );
        }));

    if let (Some(project_key), Some(session_id)) = (
        s.logic_live.project_key.clone(),
        s.logic_live.active_session_id.clone(),
    ) {
        let pk_status = project_key.clone();
        let sid_status = session_id.clone();
        let pk_cfg = project_key.clone();
        let sid_cfg = session_id.clone();
        let pk_burst = project_key.clone();
        let sid_burst = session_id.clone();
        let pk_stream = project_key.clone();
        let sid_stream = session_id.clone();
        let pk_read = project_key.clone();
        let sid_read = session_id.clone();
        let pk_close = project_key.clone();
        let sid_close = session_id.clone();
        let pk_stop = project_key;
        let sid_stop = session_id;
        let read_label = if !s.logic_live.eof && s.logic_live.next_offset.is_some() {
            "下一页"
        } else {
            "读取"
        };
        live_bar = live_bar
            .child(logic_ctrl_btn("logic-live-status-btn", "对账", t, move |s, _| {
                submit_logic_live(
                    s,
                    crate::logic_live::LogicLiveOp::SessionStatus {
                        project_key: pk_status.clone(),
                        session_id: sid_status.clone(),
                        refresh: true,
                    },
                    false,
                );
            }))
            .child(logic_ctrl_btn("logic-live-cfg-btn", "配置", t, move |s, _| {
                submit_logic_live(
                    s,
                    crate::logic_live::LogicLiveOp::CaptureConfig {
                        project_key: pk_cfg.clone(),
                        session_id: sid_cfg.clone(),
                        width: s.logic_live.ui_width,
                        clk_src: s.logic_live.ui_clk_src,
                        sample_count: s.logic_live.ui_sample_count,
                        flags: 0,
                        clk_param: 0,
                        pattern_mask: 0,
                        expected_device_ref: s.logic_live.device_ref.clone(),
                        lease_id: s.logic_live.lease_id.clone(),
                        revision: Some(s.logic_live.revision),
                    },
                    false,
                );
            }))
            .child(logic_ctrl_btn("logic-live-burst-btn", "Burst", t, move |s, _| {
                submit_logic_live(
                    s,
                    crate::logic_live::LogicLiveOp::CaptureStartBurst {
                        project_key: pk_burst.clone(),
                        session_id: sid_burst.clone(),
                        expected_device_ref: s.logic_live.device_ref.clone(),
                        lease_id: s.logic_live.lease_id.clone(),
                        revision: Some(s.logic_live.revision),
                    },
                    false,
                );
            }))
            .child(logic_ctrl_btn("logic-live-stream-btn", "Stream", t, move |s, _| {
                submit_logic_live(
                    s,
                    crate::logic_live::LogicLiveOp::CaptureStartStream {
                        project_key: pk_stream.clone(),
                        session_id: sid_stream.clone(),
                        expected_device_ref: s.logic_live.device_ref.clone(),
                        lease_id: s.logic_live.lease_id.clone(),
                        revision: Some(s.logic_live.revision),
                    },
                    false,
                );
            }))
            .child(logic_ctrl_btn("logic-live-read-btn", read_label, t, move |s, _| {
                let op = build_live_read_samples_op(s, pk_read.clone(), sid_read.clone());
                submit_logic_live(s, op, false);
            }))
            .child(logic_ctrl_btn("logic-live-close-btn", "关闭", t, move |s, _| {
                submit_logic_live(
                    s,
                    crate::logic_live::LogicLiveOp::SessionClose {
                        project_key: pk_close.clone(),
                        session_id: sid_close.clone(),
                    },
                    false,
                );
            }))
            .child(
                row()
                    .key("logic-live-stop-btn")
                    .h(22.0)
                    .px(8.0)
                    .radius(5.0)
                    .fill(t.danger_soft)
                    .border(0.5, t.danger)
                    .hover_fill(t.hover)
                    .center()
                    .focusable(true)
                    .role("button")
                    .label("停止逻辑采样")
                    .on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                        submit_logic_stop(s, pk_stop.clone(), sid_stop.clone());
                    })
                    .child(text("STOP").font(tokens::UI_10_5).color(t.danger_ink)),
            );
    }
    if !has_tabs {
        live_bar = live_bar.child(logic_ctrl_btn("logic-live-back-btn", "返回 Host", t, |s, _| {
            s.return_to_host();
        }));
    }
    page = page.child(live_bar);
    if s.logic_analyzer.is_none() {
        let note = s
            .logic_live
            .last_status_note
            .clone()
            .or_else(|| s.logic_live.unavailable.as_ref().map(|e| e.message.clone()))
            .unwrap_or_else(|| "尚无真实捕获数据（生产模式禁止 Mock）".to_string());
        return page.child(
            col()
                .key("logic-live-empty")
                .w_full()
                .grow(1.0)
                .center()
                .gap(6.0)
                .padding(16.0)
                .child(text(status_text).font(tokens::UI_13_MED).color(bar_fg))
                .child(text(note).font(tokens::UI_11).color(t.text2).max_lines(4)),
        );
    }
    let (win_w, win_h) = s.layout_window.get();
    let narrow = crate::persistent::is_narrow(win_w);
    let side_w = if !narrow && s.sidebar_open { s.sidebar_width } else { 0.0 };
    let content_w = (win_w - side_w).max(320.0);
    let tab_h = if has_tabs { 40.0 } else { 0.0 };
    let content_h = (win_h - 40.0 - tab_h - 34.0).max(200.0);
    page.child(crate::logic_analyzer::logic_pane(s, t, content_w, content_h))
}

/// R3 53：旧 window.html:743-809 的 .sh-device-panel——320 高、max-height 52vh、
/// 距侧栏边 6、r16、0.5px 边框、shadow-1、padding 4；贴设备入口上方弹出（不是固定 y=452）。
/// 打开时 translateY(8px) scale(.98) + 淡入 180ms（Rune Transition 的进入动画等价）。
fn device_drawer(s: &State, t: &tokens::Tokens, win_h: f32) -> El {
    // item 346：目标板卡四槽位面板更高（原型 495 上限）；不可用态留出说明卡高度。
    let base_h: f32 = if s.bench.has_directory() || s.bench.has_live_inventory() {
        495.0
    } else if s.bench.is_unavailable() {
        360.0
    } else {
        320.0
    };
    let h = base_h.min(win_h * 0.72);
    // 侧栏底部一行：36 高 + margin 4/6 → 抽屉底 = 窗口底 - 6 - 36 - 6（旧 bottom:100%+6）。
    let y = (win_h - 6.0 - 36.0 - 6.0 - h).max(0.0);
    let w = (s.sidebar_width - 12.0).max(0.0);
    let shadow = Shadow {
        x: 0.0,
        y: 8.0,
        blur: 24.0,
        spread: 0.0,
        color: if t.dark { Color::srgba(0x00000059) } else { Color::srgba(0x0F172A1A) },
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
    let mut list = col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .pt(2.0)
        .pb(4.0)
        .gap(8.0)
        .scroll(ScrollSpec { stick_bottom: false });
    // item 346：目标板卡四槽位绑定 / 复合探针一键挂载 / 未注入 provider 的显式不可用态。
    if s.bench.has_directory() || s.bench.has_live_inventory() || s.bench.is_unavailable() {
        list = list.child(crate::bench::drawer_panel(s, t));
    }
    // R3 54：空列表不画任何内容；数据来自 Host devices.list（observe::Store.devices）。
    for device in &s.observe.devices {
        // 旧 busy：该设备被在线会话占用（stableId / 端点匹配）。
        let busy = s.host_sessions.iter().any(|h| {
            h.online()
                && (device
                    .identity_values
                    .iter()
                    .any(|v| !v.is_empty() && v == &h.stable_id)
                    || device.endpoints.iter().any(|e| e.locator == h.path))
        });
        list = list.child(device_row(device, busy, t));
    }
    col()
        .key("device-drawer")
        .absolute(6.0, y)
        .w(w)
        .h(h)
        .radius(16.0)
        .fill(t.bg2)
        .border(0.5, t.border3)
        .box_shadow(shadow)
        .box_shadow(inset)
        .padding(4.0)
        .origin(0.5, 1.0)
        .transition(
            rune::Transition::offset(0.0, 8.0)
                .combined(rune::Transition::scale(0.98))
                .combined(rune::Transition::opacity()),
        )
        .transition_motion(
            Curve::tween(0.18, Easing::EASE_OUT),
            Curve::tween(0.18, Easing::EASE_OUT),
        )
        .child(list)
}

fn device_row(device: &crate::observe::DeviceView, busy: bool, t: &tokens::Tokens) -> El {
    // R3 52：旧 panel.js:54-96 + panel-css.js:295-335 的 .dsl-reusable-item。
    let title = if device.alias.is_empty() { device.device_id.clone() } else { device.alias.clone() };
    let endpoint = device
        .endpoints
        .first()
        .map(|e| e.locator.clone())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| device.binding.clone());
    let connected = device.endpoints.iter().any(|e| e.present);
    let mut row_el = row()
        .key(format!("device-{}", device.device_id))
        .w_full()
        .min_h(44.0)
        .pl(10.0)
        .pr(10.0)
        .gap(8.0)
        .items_center()
        .radius(12.0)
        .fill(if connected { t.bg2 } else { t.bg1 })
        .border(
            0.5,
            if connected { t.border3.mix(t.accent, 0.32) } else { t.border3 },
        )
        // 旧 busy → .dsl-dot(success)；否则 .dsl-dot-gray（--dsl-line-strong=border2）。
        .child(icons::dot(6.0, if busy { t.success } else { t.border2 }))
        .child(
            col()
                .grow(1.0)
                .gap(1.0)
                .child(text(title).font(tokens::MONO_12_MED).color(t.text1).truncate())
                .child(text(endpoint).font(tokens::UI_12).color(t.text2).truncate()),
        );
    let device_id = device.device_id.clone();
    let locator = device.endpoints.first().map(|e| e.locator.clone()).unwrap_or_default();
    // 旧 busy → 「已连接」且 disabled；否则「连接」。
    if busy {
        row_el = row_el.child(device_action("已连接", false, t).disabled(true).opacity(1.0));
    } else {
        row_el = row_el.child(
            device_action("连接", false, t).on_press(move |s: &mut State, _tx: &mut rune::Tx| {
                open_new_session_card(s);
                s.new_session_stage = 1;
                let port = s.ports.iter().find(|port| port.path == locator).cloned();
                select_new_session_port(s, port.as_ref(), &locator);
                s.ports_poll_at = 0.0;
            }),
        );
    }
    row_el = row_el.child(
        device_action("删除", true, t).on_press(move |s: &mut State, _tx: &mut rune::Tx| {
            s.observe.devices.retain(|d| d.device_id != device_id);
        }),
    );
    row_el
}

fn device_action(label: &'static str, danger: bool, t: &tokens::Tokens) -> El {
    // 旧 .dsl-btn.dsl-small：24 高、px7、11px；普通 hover bg2 + text1，删除 hover danger-soft + danger。
    row()
        .h(24.0)
        .px(7.0)
        .radius(8.0)
        .center()
        .hover_fill(if danger { t.danger_soft } else { dsl_hover(t) })
        .hover_group()
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(true)
        .role("button")
        .label(label)
        .child(
            text(label)
                .font(tokens::UI_11)
                .color(t.text2)
                .group_color(if danger { t.danger } else { t.text1 }),
        )
}

fn vt_color(c: VtColor, default: Color) -> Color {
    let rgb = match c {
        VtColor::Default => return default,
        VtColor::Rgb(r, g, b) => u32::from_be_bytes([0, r, g, b]),
        VtColor::Indexed(n @ 0..=15) => [
            0x151820, 0xcc4747, 0x249457, 0xb18c27, 0x5077d0, 0xa653b0, 0x308d9f, 0xbfc3cc,
            0x747c88, 0xff6666, 0x4ed780, 0xffdf61, 0x669eff, 0xee88ff, 0x56d9e7, 0xffffff,
        ][n as usize],
        VtColor::Indexed(n @ 16..=231) => {
            let v = n - 16;
            let component = |i: u8| [0, 95, 135, 175, 215, 255][i as usize];
            u32::from_be_bytes([0, component(v / 36), component(v / 6 % 6), component(v % 6)])
        }
        VtColor::Indexed(n) => u32::from(8 + (n - 232) * 10) * 0x010101,
    };
    Color::srgb(rgb)
}

// P1：后台快照已按“相邻同风格”合并成 run，并把光标反色/反显解析完；UI 只拼行。
// P2：终端行按（面板、代次、行号、列数、后台行签名、主题）缓存；未变化的行复用 El。
fn vt_row(s: &State, snapshot: &VtSnapshot, r: u16, t: &tokens::Tokens) -> El {
    let dark = crate::theme::is_dark(s);
    let key = VtRowKey {
        generation: snapshot.generation,
        row: r,
        cols: snapshot.cols,
        signature: snapshot.row_signature(r),
        dark,
    };
    let mut cache = s.vt_row_cache.borrow_mut();
    cache.note_generation(snapshot.generation);
    if let Some(el) = cache.get(&key) {
        return el;
    }
    let el = build_vt_row(snapshot, r, t);
    cache.insert(key, el.clone());
    el
}

fn build_vt_row(snapshot: &VtSnapshot, r: u16, t: &tokens::Tokens) -> El {
    // R2 35：旧 xterm 13px（ui-monospace / SFMono / Consolas / Liberation Mono）字号与行高。
    let mut line = row().h(18.);
    for run in snapshot.row_runs(r) {
        let fg = vt_color(run.style.fg, t.text1);
        let bg = vt_color(run.style.bg, t.bg0);
        line = line.child(
            row()
                .w(f32::from(run.cols) * 7.8)
                .h(18.)
                .fill(bg)
                .child(
                    text(Rc::<str>::from(run.text.as_ref()))
                        .font(if run.style.bold {
                            tokens::MONO_13_MED
                        } else {
                            tokens::MONO_13
                        })
                        .color(fg),
                ),
        );
    }
    line
}

fn ssh_button(t: &tokens::Tokens, key: &'static str, title: &'static str, f: fn(&mut State)) -> El {
    // 旧 .dsl-btn：h30 px10 border .5 border4 r8 bg surface(bg1)，hover bg2。
    row()
        .key(key)
        .h(30.0)
        .px(10.0)
        .radius(8.0)
        .center()
        .fill(t.bg1)
        .border(0.5, t.border4)
        .hover_fill(dsl_hover(t))
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .role("button")
        .label(title)
        .on_press(move |s: &mut State, _: &mut rune::Tx| f(s))
        .child(text(title).font(tokens::UI_12).color(t.text1))
}
fn ssh_form_card(s: &State, t: &tokens::Tokens) -> El {
    let p = &s.ssh;
    let field = |label: &'static str, control: El, t: &tokens::Tokens| {
        row()
            .w_full()
            .min_h(DSL_CONTROL_H)
            .mb(2.0)
            .items_center()
            .gap(8.0)
            .child(text(label).font(tokens::UI_12).color(t.text2).w(96.0).max_lines(1).truncate())
            .child(control.grow(1.0))
    };
    // 旧 SSH 草稿卡 summary：44px、拖柄、状态点、user@host、SSH 远程登录、密钥状态/来源/状态/chevron。
    let fallback = if !p.user.text.trim().is_empty() || !p.host.text.trim().is_empty() {
        format!("{}@{}", p.user.text.trim(), p.host.text.trim())
    } else {
        "SSH 会话".to_string()
    };
    let badge = if !p.name.text.trim().is_empty() { p.name.text.trim().to_string() } else { fallback };
    let dot = if p.connecting {
        t.accent
    } else if p.connected {
        t.success
    } else {
        t.border2
    };
    let profile = s.ssh.profiles.iter().find(|profile| profile.id == p.profile.text);
    let (key_label, key_fg, key_bg) = match profile.map(|x| x.key_status.as_str()) {
        Some("managed") => ("托管密钥", t.success_ink, t.success_soft),
        Some("external") => ("已有密钥", t.agent, t.agent_soft),
        Some("needs-reauthorization") => ("需重新授权", t.warn, t.warn_soft),
        _ => match p.auth_mode {
            2 => ("托管密钥", t.success_ink, t.success_soft),
            1 => ("已有密钥", t.agent, t.agent_soft),
            _ => ("密码登录", t.warn, t.warn_soft),
        },
    };
    let (origin_label, origin_fg, origin_bg) = if matches!(p.origin.as_str(), "agent" | "ai") {
        ("Agent", t.agent, t.agent_soft)
    } else {
        ("Human", t.warn, t.warn_soft)
    };
    let collapsed = p.collapsed;
    let mut summary = row()
        .key("ssh-draft-summary")
        .w_full()
        .h(44.0)
        .pl(10.0)
        .pr(10.0)
        .gap(8.0)
        .items_center()
        .hover_fill(t.bg2)
        .hover_group()
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(true)
        .role("button")
        .label("SSH 远程登录")
        .on_press(|s: &mut State, _tx: &mut rune::Tx| s.ssh.collapsed = !s.ssh.collapsed)
        // 旧 .dsl-drag-handle：12px、opacity 0→.75（summary 悬停）。
        .child(text("⠿").font(tokens::UI_12).color(t.text3).group_opacity(0.0, 0.75))
        .child(icons::dot(6.0, dot))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(text(badge).font(tokens::UI_12_MED).color(t.text1).max_lines(1).truncate())
                .child(text("SSH 远程登录").font(tokens::UI_11).color(t.text2).max_lines(1)),
        );
    let mut aside = row().gap(6.0).items_center();
    if p.connecting {
        aside = aside.child(
            text("正在登录…")
                .font(tokens::UI_11)
                .color(t.accent)
                .px(6.0)
                .radius(4.0)
                .fill(t.accent_soft),
        );
    }
    aside = aside
        // 旧 .dsl-key-status：18px、px6、r4、10.5px；managed/external/warn 三色。
        .child(
            text(key_label)
                .font(tokens::UI_10_5)
                .color(key_fg)
                .px(6.0)
                .h(18.0)
                .radius(4.0)
                .fill(key_bg),
        )
        // 旧 .dsl-origin-badge：20px、px6、r4、12/600；Human 琥珀 / Agent 紫。
        .child(
            text(origin_label)
                .font(tokens::UI_12_STRONG)
                .color(origin_fg)
                .px(6.0)
                .h(20.0)
                .radius(4.0)
                .fill(origin_bg),
        )
        .child(icons::icon(icons::CHEVRON, 14.0, t.text2));
    summary = summary.child(aside);
    let mut card = col()
        .key("ssh-form-card")
        .w((s.sidebar_width - 16.0).max(0.0))
        .ml(8.0)
        .mb(8.0)
        .radius(12.0)
        .fill(t.bg1)
        .border(0.5, t.border3)
        .clip_corners([12.0, 12.0, 12.0, 12.0])
        .child(summary);
    if collapsed {
        return card;
    }
    // 旧 .dsl-ssh-draft-body：padding 9 10 10、gap 6；字段标签 96px。
    let mut body = col()
        .key("ssh-draft-body")
        .w_full()
        .px(10.0)
        .pt(9.0)
        .pb(10.0)
        .gap(6.0)
        .border_sides([0.5, 0.0, 0.0, 0.0], t.border1)
        .child(field(
            "项目",
            dropdown_trigger(crate::DropdownId::SshProject, "ssh-project", ssh_project_label(s), t),
            t,
        ))
        .child(field(
            "认证方式",
            dropdown_trigger(
                crate::DropdownId::SshAuthMode,
                "ssh-mode",
                ssh_mode_label(p.auth_mode).to_string(),
                t,
            ),
            t,
        ))
        .child(field(
            "配置档案",
            dropdown_trigger(
                crate::DropdownId::SshProfile,
                "ssh-profile",
                if p.profile.text.is_empty() { "新建托管密钥".to_string() } else { p.profile.text.clone() },
                t,
            ),
            t,
        ))
        .child(field(
            "会话名称",
            input_control(&p.name, tokens::UI_12_TNUM, t)
                .key("ssh-name")
                .grow(1.0)
                .max_len(40)
                .placeholder("例如：Mac 生产机 · 重启排查", t.text3)
                .on_edit(|s: &mut State| &mut s.ssh.name),
            t,
        ))
        .child(field(
            "主机",
            input_control(&p.host, tokens::UI_12_TNUM, t)
                .key("ssh-host")
                .grow(1.0)
                .placeholder("主机", t.text3)
                .on_edit(|s: &mut State| &mut s.ssh.host),
            t,
        ))
        .child(field(
            "用户",
            input_control(&p.user, tokens::UI_12_TNUM, t)
                .key("ssh-user")
                .grow(1.0)
                .placeholder("用户", t.text3)
                .on_edit(|s: &mut State| &mut s.ssh.user),
            t,
        ))
        .child(field(
            "端口",
            input_control(&p.port, tokens::UI_12_TNUM, t)
                .key("ssh-port")
                .grow(1.0)
                .placeholder("22", t.text3)
                .on_edit(|s: &mut State| &mut s.ssh.port),
            t,
        ));
    if p.auth_mode != 2 {
        body = body.child(field(
            "身份文件（可选）",
            input_control(&p.identity, tokens::UI_12_TNUM, t)
                .key("ssh-identity")
                .grow(1.0)
                .placeholder("例如 ~/.ssh/id_ed25519", t.text3)
                .on_edit(|s: &mut State| &mut s.ssh.identity),
            t,
        ));
    }
    body = body.child(field(
        if p.auth_mode == 2 { "一次性密码（仅用于安装密钥）" } else { "密码（可选）" },
        input_control(&p.password, tokens::UI_12_TNUM, t)
            .key("ssh-password")
            .grow(1.0)
            .secure()
            .placeholder(if p.auth_mode == 2 { "首次连接密码" } else { "服务器密码" }, t.text3)
            .on_edit(|s: &mut State| &mut s.ssh.password),
        t,
    ));
    // 旧 .dsl-ssh-error：danger 11/1.45；b 标题、span 正文、code 代码行（muted 10.5）。
    if let Some(error) = p.error.as_ref() {
        let (code, message) = error
            .split_once(" · ")
            .map(|(code, message)| (code, message))
            .unwrap_or(("ssh/connect-failed", error.as_str()));
        let (title, body_text) = connection_error_copy(code);
        body = body.child(
            col()
                .key("ssh-error")
                .w_full()
                .gap(1.0)
                .child(text(title).font(tokens::UI_11).color(t.danger))
                .child(text(body_text.to_string()).font(tokens::UI_11).color(t.danger))
                .child(
                    text(format!("{code} · {message}"))
                        .font(tokens::UI_10_5)
                        .color(t.text2)
                        .wrap_anywhere(),
                ),
        );
    }
    // 旧 dsl-ssh-hostkey-notice：7/8 padding、border warn 38%、warn-soft 底、11/1.5。
    if p.note.contains("主机密钥") {
        body = body.child(
            col()
                .key("ssh-hostkey-notice")
                .w_full()
                .px(8.0)
                .py(7.0)
                .gap(2.0)
                .radius(8.0)
                .fill(t.warn_soft)
                .border(0.5, t.warn.alpha(0.38))
                .child(text("主机密钥已变更").font(tokens::UI_11).color(t.warn))
                .child(text(p.note.clone()).font(tokens::UI_10_5).color(t.text2).wrap_anywhere()),
        );
    }
    // 旧 .dsl-ssh-form-actions：右对齐 gap6；.dsl-btn h30 px10 border .5 border4 r8 bg1 hover bg2。
    let cancel = row()
        .key("ssh-cancel")
        .h(30.0)
        .px(10.0)
        .radius(8.0)
        .fill(t.bg1)
        .border(0.5, t.border4)
        .center()
        .hover_fill(dsl_hover(t))
        .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
        .focusable(true)
        .role("button")
        .label("取消")
        .on_press(|s: &mut State, _: &mut rune::Tx| {
            s.ssh.form = false;
            s.ssh.connecting = false;
            s.ssh.error = None;
            s.ssh.password = TextEdit::new("").secure();
        })
        .child(text("取消").font(tokens::UI_12).color(t.text1));
    let connect_label = if p.connecting { "正在登录…" } else { "连接" };
    let mut connect = row()
        .key("ssh-open")
        .h(30.0)
        .px(10.0)
        .radius(8.0)
        .fill(t.accent)
        .border(0.5, t.accent)
        .center()
        .focusable(!p.connecting)
        .disabled(p.connecting)
        .opacity(if p.connecting { 0.6 } else { 1.0 })
        .role("button")
        .label(connect_label)
        .child(text(connect_label).font(tokens::UI_12).color(Color::WHITE));
    if !p.connecting {
        connect = connect
            .hover_fill(t.accent_hover)
            .hover_border(t.accent_hover)
            .hover_motion(Curve::tween(0.08, Easing::EASE_OUT), Curve::tween(0.08, Easing::EASE_OUT))
            .on_press(|s: &mut State, _: &mut rune::Tx| ssh::open(s));
    }
    body = body.child(
        row()
            .w_full()
            .items_center()
            .gap(6.0)
            .justify_end()
            .mt(2.0)
            .child(cancel)
            .child(connect),
    );
    card.child(body)
}

fn ssh_terminal(s: &State, t: &tokens::Tokens) -> El {
    use ssh::Op;
    let p = &s.ssh;
    let screen = &s.ssh.screen;
    let (rows, cols) = (screen.rows, screen.cols);
    let tools = row()
        .gap(3.)
        .items_center()
        .h(30.)
        .px(6.)
        .fill(t.bg2)
        .border_sides([0.0, 0.0, 1.0, 0.0], t.border1)
        .child(
            text(format!(
                "SSH · {cols}×{rows} {} · {} · 排队 {}",
                if screen.alternate_screen { "ALT" } else { "" },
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
            let op = if s.ssh.screen.cols == 80 {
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
    let human_takeover = p.owner == "human" || p.owner.contains("人工");
    let mut pane = col()
        .key("ssh-vt")
        .focusable(true)
        .on_key(ssh::key)
        .grow(1.)
        .min_h(0.)
        .fill(t.bg0);
    if human_takeover {
        // R2 35：旧 .dsl-ssh-terminal[data-dsl-terminal-input-owner="human"]::before 左侧 3px 琥珀竖条。
        pane = pane.border_sides([0.0, 0.0, 0.0, 3.0], Color::srgb(0xF59E0B));
    }
    // 视图级 memo 复用整块网格；行元素由终端行缓存按快照行签名复用。
    let dark = crate::theme::is_dark(s);
    let generation = p.generation;
    pane = pane.child(memo(
        "ssh-vt-grid",
        (generation, screen.revision, screen.generation, screen.rows, screen.cols, dark),
        || {
            let mut grid = col().w_full();
            for r in 0..s.ssh.screen.rows.min(60) {
                grid = grid.child(vt_row(s, &s.ssh.screen, r, t));
            }
            grid
        },
    ));
    let input = row()
        .items_center()
        .gap(6.)
        .h(40.)
        .child(
            text_input(&p.input, tokens::MONO_12)
                .key("ssh-input")
                .grow(1.)
                .h(DSL_CONTROL_H)
                .fill(t.bg3)
                .radius(8.0)
                .border(0.5, t.border4)
                .px(8.0)
                .color(t.text1)
                .align_y(Align::Center)
                .placeholder("手动输入 · Enter 发送", t.text3)
                .read_only(!p.connected)
                .opacity(if p.connected { 1.0 } else { 0.75 })
                .on_edit(|s: &mut State| &mut s.ssh.input)
                .on_submit(|s: &mut State, _| ssh::submit(s, false)),
        )
        .child(
            ssh_button(t, "ssh-send", "手动发送", |s| ssh::submit(s, false)).disabled(!p.connected).opacity(if p.connected { 1.0 } else { 0.6 }),
        )
        .child(
            ssh_button(t, "ssh-exec", "受守卫执行", |s| ssh::submit(s, true))
                .disabled(!p.connected)
                .opacity(if p.connected { 1.0 } else { 0.6 }),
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

#[cfg(test)]
mod r5_tests {
    use super::*;

    /// R5 §5：Host `shell.ports` 的 COM19 进入新建卡/模态的下拉选项，标签分别是
    /// `path · name`（卡）和 `path · manufacturer || name`（480 模态）。
    #[test]
    fn port_catalog_projects_com19_into_picker() {
        let mut s = crate::State::default();
        s.ports = vec![host_source::PortInfo {
            path: "COM19".into(),
            name: "USB 串行设备 (COM19)".into(),
            manufacturer: "Espressif".into(),
            stable_id: "USB\\VID_303A&PID_1001&MI_00\\R5FIXTURE".into(),
            kind: "native".into(),
            in_use: false,
        }];
        let items = port_items(&s, false, false);
        assert!(
            items.iter().any(|item| item.value == "COM19"
                && item.label == "COM19 · USB 串行设备"),
            "端口下拉应出现 COM19（去掉重复的 (COM19) 尾缀）：{:?}",
            items.iter().map(|item| (&item.value, &item.label)).collect::<Vec<_>>()
        );
        assert_eq!(items[0].label, "选择检测到的 COM 口");
        let modal_items = port_items(&s, true, true);
        assert_eq!(modal_items[0].label, "请选择端口");
        assert!(modal_items.iter().any(|item| item.value == "COM19" && item.label == "COM19 · Espressif"));
        s.new_session_port = "COM19".into();
        s.new_session_port_stable = "USB\\VID_303A&PID_1001&MI_00\\R5FIXTURE".into();
        assert_eq!(selected_port_label(&s, false), "COM19 · USB 串行设备");
        assert_eq!(selected_port_label(&s, true), "COM19 · Espressif");
        apply_dropdown_pick(&mut s, crate::DropdownId::NewSessionPort, "COM19");
        assert_eq!(s.new_session_port_stable, "USB\\VID_303A&PID_1001&MI_00\\R5FIXTURE");
        assert_eq!(s.new_session_port_name, "USB 串行设备 (COM19)");
        assert_eq!(s.new_session_port_kind, "native");
        assert_eq!(s.new_session_baud, 115200);
        s.ports.clear();
        s.new_session_port.clear();
        assert_eq!(selected_port_label(&s, false), "选择检测到的 COM 口");
        assert_eq!(selected_port_label(&s, true), "（没有检测到串口）");
        let modal_empty = port_items(&s, true, true);
        assert_eq!(modal_empty[0].label, "（没有检测到串口）");
        let card_empty = port_items(&s, false, false);
        assert_eq!(card_empty[0].label, "选择检测到的 COM 口");
    }

    /// 端口显示标签去重：name/manufacturer 回落名带 ` (COM19)` / `(COM19)` / `（COM19）`
    /// 尾缀时只保留路径一次；不匹配尾缀与纯 path 保持原样；仅影响显示不改存储名。
    #[test]
    fn port_labels_strip_duplicate_path_suffix() {
        let port = |name: &str, manufacturer: &str| host_source::PortInfo {
            path: "COM19".into(),
            name: name.into(),
            manufacturer: manufacturer.into(),
            stable_id: String::new(),
            kind: "native".into(),
            in_use: false,
        };
        assert_eq!(port_display_label(&port("USB 串行设备 (COM19)", "")), "COM19 · USB 串行设备");
        assert_eq!(port_display_label(&port("USB 串行设备(COM19)", "")), "COM19 · USB 串行设备");
        assert_eq!(port_display_label(&port("USB 串行设备（COM19）", "")), "COM19 · USB 串行设备");
        assert_eq!(port_display_label(&port("usb 串行设备 (com19)", "")), "COM19 · usb 串行设备");
        assert_eq!(port_display_label(&port("USB 串行设备", "")), "COM19 · USB 串行设备");
        assert_eq!(port_display_label(&port("COM19", "")), "COM19");
        assert_eq!(port_display_label(&port(" (COM19)", "")), "COM19");
        assert_eq!(port_display_label(&port("COM19 (COM19)", "")), "COM19");
        assert_eq!(port_display_label(&port("", "")), "COM19");
        // 模态：manufacturer 优先；为空回落 name 时同样去重；manufacturer 本身含尾缀也去重。
        assert_eq!(port_modal_display_label(&port("USB 串行设备 (COM19)", "Espressif")), "COM19 · Espressif");
        assert_eq!(port_modal_display_label(&port("USB 串行设备 (COM19)", "")), "COM19 · USB 串行设备");
        assert_eq!(port_modal_display_label(&port("USB 串行设备（COM19）", "")), "COM19 · USB 串行设备");
        assert_eq!(port_modal_display_label(&port("COM19", "")), "COM19");
        assert_eq!(port_modal_display_label(&port("USB 串行设备 (COM20)", "")), "COM19 · USB 串行设备 (COM20)");
    }

    /// 审计 A9：当前波特率不在 8 个常用档位时前置当前值。
    #[test]
    fn baud_items_prepends_current_value() {
        let items = baud_items(250000);
        assert_eq!(items.len(), 9);
        assert_eq!(items[0].value, "250000");
        assert_eq!(items[1].value, "9600");
        let items = baud_items(115200);
        assert_eq!(items.len(), 8);
        assert_eq!(items[0].value, "9600");
    }

    /// 审计 A13：项目候选按名称排序，并保留当前选择；注册项目 0 会话也出现，
    /// 显示注册名而非键，空/uncategorized 永不直接暴露。
    #[test]
    fn project_items_sorted_and_keeps_current() {
        let mut s = crate::State::default();
        let session = |id: &str, project: &str| host_source::SessionInfo {
            id: id.into(),
            name: String::new(),
            path: String::new(),
            baud: 0,
            project: project.into(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: String::new(),
            state: String::new(),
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
            parity: "none".to_string(),
            stop_bits: 1,
            flow: "none".to_string(),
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
        };
        s.host_sessions = vec![
            session("1", "zeta"),
            session("2", "Alpha"),
            session("3", "beta"),
        ];
        s.new_session_project = "gamma".into();
        s.host_projects.push(host_source::ProjectInfo {
            key: "embedded-a".into(),
            name: "嵌入式 A".into(),
            folders: vec!["C:\\Work\\EmbA".into()],
            legacy: false,
        });
        let items = project_items(&s);
        let values: Vec<String> = items.iter().map(|item| item.value.clone()).collect();
        assert_eq!(values, vec!["", "Alpha", "beta", "gamma", "zeta", "embedded-a"]);
        assert_eq!(items[0].label, "不分组（默认）");
        assert_eq!(items.last().unwrap().label, "嵌入式 A");
        assert_eq!(branch_items(&s)[0].label, "未分组（不借枝）");
        assert_eq!(branch_label(&s), "gamma");
        s.new_session_project.clear();
        assert_eq!(branch_label(&s), "未分组（不借枝）");
        s.new_session_project = "uncategorized".into();
        assert_eq!(project_label(&s), "未分组");
        assert_eq!(branch_label(&s), "未分组（不借枝）");
    }

    fn new_session_host_state() -> (
        crate::State,
        std::sync::mpsc::Receiver<host_source::HostCommand>,
    ) {
        let mut s = crate::State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_error = None;
        s.host_stopped = false;
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        (s, rx)
    }

    fn registered_project(key: &str, name: &str) -> host_source::ProjectInfo {
        host_source::ProjectInfo {
            key: key.into(),
            name: name.into(),
            folders: Vec::new(),
            legacy: false,
        }
    }

    #[test]
    fn new_session_ssh_defaults_to_real_project_and_never_requests_empty_project() {
        let (mut s, rx) = new_session_host_state();
        s.host_projects = vec![
            registered_project("uncategorized", "未分组"),
            registered_project("embedded-a", "嵌入式 A"),
            registered_project("alpha", "Alpha"),
        ];
        open_new_session_card(&mut s);
        assert_eq!(s.new_session_project, "alpha", "默认选中真实项目键（按下拉显示名排序）");

        open_ssh_from_new_session(&mut s);
        assert!(s.ssh.form);
        assert_eq!(s.ssh.project, "alpha", "SSH 草稿与请求使用同一个真实项目键");
        match rx.try_recv() {
            Ok(host_source::HostCommand::Ssh(id, ssh::Op::Profiles(project))) => {
                assert!(id.is_empty());
                assert_eq!(project, "alpha");
            }
            _ => panic!("应发送真实项目的档案请求"),
        }
        assert!(rx.try_recv().is_err());

        for bad in ["", "   ", "uncategorized", " UNCATEGORIZED "] {
            let (mut s, rx) = new_session_host_state();
            s.new_session_project = bad.into();
            open_ssh_from_new_session(&mut s);
            assert!(!s.ssh.form, "bad={bad:?} 不得打开 SSH 草稿");
            assert!(rx.try_recv().is_err(), "bad={bad:?} 不得发送档案请求");
            let error = s.new_session_error.as_ref().expect("必须给出提示");
            let expected = if bad.trim().is_empty() {
                "projectKey must be explicitly provided"
            } else {
                "projectKey uncategorized is only a one-time migration source"
            };
            assert_eq!(error.code, format!("session/validation-failed · {expected}"));
        }
    }

    #[test]
    fn late_project_registry_fills_new_session_default_only_before_choice() {
        let (mut s, _rx) = new_session_host_state();
        open_new_session_card(&mut s);
        assert!(s.new_session_project.is_empty());
        s.host_projects.push(registered_project("alpha", "Alpha"));
        assert!(fill_new_session_project_default(&mut s));
        assert_eq!(s.new_session_project, "alpha");

        s.new_session_stage = 1;
        s.new_session_project.clear();
        s.host_projects.push(registered_project("beta", "Beta"));
        assert!(!fill_new_session_project_default(&mut s));
        assert!(s.new_session_project.is_empty(), "用户已进入表单后不覆盖选择");
    }

    #[test]
    fn new_session_submit_requires_real_project_for_serial_and_ssh() {
        let (mut s, rx) = new_session_host_state();
        s.new_session_port = "COM3".into();
        s.new_session_project.clear();
        submit_new_session(&mut s);
        assert!(s
            .new_session_error
            .as_ref()
            .is_some_and(|error| error.code.contains("projectKey must be explicitly provided")));
        assert!(rx.try_recv().is_err());

        s.new_session_error = None;
        s.new_session_project = "uncategorized".into();
        submit_new_session(&mut s);
        assert!(s
            .new_session_error
            .as_ref()
            .is_some_and(|error| error.code.contains("uncategorized is only a one-time migration source")));
        assert!(rx.try_recv().is_err());

        s.new_session_error = None;
        s.new_session_project = " embedded-a ".into();
        submit_new_session(&mut s);
        assert!(s.new_session_error.is_none());
        match rx.try_recv() {
            Ok(host_source::HostCommand::Serial(id, serial::Op::OpenJson(json))) => {
                assert!(id.is_empty());
                assert!(json.contains(r#""projectKey":"embedded-a""#), "json={json}");
            }
            _ => panic!("应发送串口创建请求"),
        }

        let (mut s, rx) = new_session_host_state();
        s.new_session_modal = true;
        s.new_session_modal_type = 1;
        s.new_session_stage = 2;
        s.new_session_host = TextEdit::new("10.0.0.5");
        s.new_session_user = TextEdit::new("root");
        s.new_session_ssh_port = TextEdit::new("22");
        s.new_session_auth_mode = 0;
        s.new_session_password = TextEdit::new("secret").secure();
        s.new_session_project.clear();
        submit_new_session(&mut s);
        assert!(s
            .new_session_error
            .as_ref()
            .is_some_and(|error| error.code.contains("projectKey must be explicitly provided")));
        assert!(rx.try_recv().is_err());

        s.new_session_error = None;
        s.new_session_project = "uncategorized".into();
        submit_new_session(&mut s);
        assert!(s
            .new_session_error
            .as_ref()
            .is_some_and(|error| error.code.contains("uncategorized is only a one-time migration source")));
        assert!(rx.try_recv().is_err());

        s.new_session_error = None;
        s.new_session_project = " embedded-a ".into();
        submit_new_session(&mut s);
        assert!(s.new_session_error.is_none());
        match rx.try_recv() {
            Ok(host_source::HostCommand::Ssh(id, ssh::Op::Open(ssh::Options(json)))) => {
                assert!(id.is_empty());
                assert!(json.contains(r#""projectKey":"embedded-a""#), "json={json}");
            }
            _ => panic!("应发送 SSH 创建请求"),
        }
    }

    /// 审计 A7：旧 submitNewSession 的校验顺序与错误文案。
    #[test]
    fn new_session_validation_errors_match_old_copy() {
        let mut s = crate::State::default();
        // 本地校验路径：先视为 Host 已确认，避免被未知态「本地服务恢复中」拦截。
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.new_session_error = None;
        submit_new_session(&mut s);
        let error = s.new_session_error.clone().expect("空 path 应报错");
        assert_eq!(error.title, "连接错误");
        assert_eq!(error.body, "无法打开会话。");
        assert_eq!(error.code, "session/validation-failed · COM port path is required");

        s.new_session_error = None;
        s.new_session_port = "COM3".into();
        s.new_session_stable = TextEdit::new("X".repeat(129));
        submit_new_session(&mut s);
        let error = s.new_session_error.clone().expect("过长 stableId 应报错");
        assert_eq!(error.title, "连接错误");
        assert_eq!(error.code, "session/validation-failed · stableId must be at most 128 characters");
    }
}

#[cfg(test)]
mod p2_tests {
    use super::*;
    use crate::vt::snapshot_for_test;
    use std::collections::VecDeque;

    fn main_spec(
        line: &LogLine,
        selected: bool,
        show_time: bool,
        show_level: bool,
        wrap_cols: usize,
        dark: bool,
    ) -> RowSpec {
        RowSpec {
            scope: RowScope::Main,
            line_key: RowLineKey::Main { seq: line.seq },
            content_key: main_content_key(line, false, true, wrap_cols),
            font: RowFont::Mono12Log,
            wrap_cols,
            show_time,
            show_level,
            selected,
            dark,
        }
    }

    fn split_spec(line: &LogLine, id: &str, _index: usize, dark: bool) -> RowSpec {
        RowSpec {
            scope: RowScope::Split,
            line_key: RowLineKey::Split { id: Rc::from(id) },
            content_key: split_content_key(line),
            font: RowFont::Mono12,
            wrap_cols: 0,
            show_time: false,
            show_level: false,
            selected: false,
            dark,
        }
    }

    #[test]
    fn split_window_placeholder_and_key_emission_match_p1_semantics() {
        assert_eq!(split_window(0), (0, 0));
        assert_eq!(split_window(80), (0, 80));
        assert_eq!(split_window(120), (0, 120));
        assert_eq!(split_window(121), (1, 120));
        assert_eq!(split_window(500), (380, 120), "副栏只保留最新 120 行");
        assert_eq!(split_empty_label(true), "SSH 终端");
        assert_eq!(split_empty_label(false), "等待该会话日志…");

        let mut emitted = String::new();
        emit_log_key(0, &mut |key| emitted = key.to_string());
        assert_eq!(emitted, "log-0");
        emit_log_key(u64::MAX, &mut |key| emitted = key.to_string());
        assert_eq!(emitted, format!("log-{}", u64::MAX));
        emit_split_key("s2", 80, &mut |key| emitted = key.to_string());
        assert_eq!(emitted, "split-line-s2-80");
        // 超长会话 id 走 fallback 仍生成相同语义 key。
        let long_id = "x".repeat(200);
        emit_split_key(&long_id, 7, &mut |key| emitted = key.to_string());
        assert_eq!(emitted, format!("split-line-{long_id}-7"));
    }

    #[test]
    fn split_rows_use_shared_row_cache_and_zero_copy_raw_text() {
        let s = crate::State::default();
        let t = tokens::dark();
        s.begin_render_frame(true);
        let line = LogLine::new(1, "a\u{1b}[31mred\u{1b}[0mz".to_string());
        let spec = split_spec(&line, "s2", 5, true);

        let _first = log_row_el(&s, &t, &line, spec, None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.split_row_misses, 1);
        assert_eq!(stats.split_row_hits, 0);
        assert_eq!(stats.content_misses, 1);
        let content = cached_content(&s, &line, split_content_key(&line));
        assert!(Rc::ptr_eq(&content.display, &line.text), "副栏行文本零拷贝共享 LogLine.text");
        assert_eq!(content.display.as_ref(), "a\u{1b}[31mred\u{1b}[0mz", "副栏不剥 ANSI（旧行为）");

        let spec_again = split_spec(&line, "s2", 5, true);
        let _second = log_row_el(&s, &t, &line, spec_again, None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.split_row_misses, 1, "相同副栏行命中缓存");
        assert_eq!(stats.split_row_hits, 1);
        assert_eq!(stats.content_misses, 1);
        assert!(stats.content_hits >= 2);

        // 副栏窗口平移/缓冲下标变化（换到另一个虚拟槽位）时，同一行身份仍命中行缓存；
        // 根 key 由虚拟行 key 回调按当前下标写入。
        let _moved = log_row_el(&s, &t, &line, split_spec(&line, "s2", 77, true), None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.split_row_misses, 1);
        assert_eq!(stats.split_row_hits, 2);

        // 同一行在主日志作用域走独立内容投影（剥 ANSI），不与副栏缓存混用。
        let _main = log_row_el(&s, &t, &line, main_spec(&line, false, false, false, 0, true), None);
        let main_content = cached_content(
            &s,
            &line,
            main_content_key(&line, false, true, 0),
        );
        assert_eq!(main_content.display.as_ref(), "aredz");
        assert!(!Rc::ptr_eq(&main_content.display, &content.display));
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.main_row_misses, 1);
        assert_eq!(stats.split_row_misses, 1);

        // 副栏窗口/版本来自缓冲行版本；SessionBuffer.lines_revision 在行变更时推进。
        let buffer = crate::SessionBuffer::default();
        assert_eq!(buffer.lines_revision, 0);
    }

    #[test]
    fn main_row_cache_is_incremental_across_selection_search_and_theme() {
        let s = crate::State::default();
        let t = tokens::dark();
        s.begin_render_frame(true);
        let line = LogLine::new(1, crate::log_model::fixture_line(0));
        let base_spec = |selected: bool, show_time: bool, show_level: bool, wrap_cols: usize, dark: bool| {
            main_spec(&line, selected, show_time, show_level, wrap_cols, dark)
        };

        let _base = log_row_el(&s, &t, &line, base_spec(false, false, false, 0, true), None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.main_row_misses, 1);
        assert_eq!(stats.content_misses, 1);
        let content = cached_content(&s, &line, main_content_key(&line, false, true, 0));
        assert!(Rc::ptr_eq(&content.display, &line.text), "主日志普通行零拷贝共享 Rc");

        // 无搜索词/未命中搜索词：同一行元素直接命中缓存；命中词才使行元素失效。
        let _hit = log_row_el(&s, &t, &line, base_spec(false, false, false, 0, true), None);
        assert_eq!(s.row_cache.borrow().stats().main_row_hits, 1);
        let no_match = Rc::<str>::from("zz-not-found");
        let _non_hit = log_row_el(
            &s,
            &t,
            &line,
            base_spec(false, false, false, 0, true),
            Some(&no_match),
        );
        assert_eq!(s.row_cache.borrow().stats().main_row_hits, 2);
        assert_eq!(s.row_cache.borrow().stats().main_row_misses, 1);
        let match_term = Rc::<str>::from("xxxx");
        assert!(!highlight_ranges(&content, &match_term).is_empty());
        let _matched = log_row_el(
            &s,
            &t,
            &line,
            base_spec(false, false, false, 0, true),
            Some(&match_term),
        );
        assert_eq!(s.row_cache.borrow().stats().main_row_misses, 2, "命中搜索行重建元素");
        let _matched_again = log_row_el(
            &s,
            &t,
            &line,
            base_spec(false, false, false, 0, true),
            Some(&match_term),
        );
        assert_eq!(s.row_cache.borrow().stats().main_row_hits, 3);
        assert_eq!(s.row_cache.borrow().stats().content_misses, 1, "搜索不重建内容投影");
        let other_term = Rc::<str>::from("yyyy-not-found");
        let _other_non_hit = log_row_el(
            &s,
            &t,
            &line,
            base_spec(false, false, false, 0, true),
            Some(&other_term),
        );
        assert_eq!(
            s.row_cache.borrow().stats().main_row_hits,
            4,
            "切换搜索词时未命中行仍复用无高亮条目"
        );
        assert_eq!(s.row_cache.borrow().stats().main_row_misses, 2);

        // 选中/时间列/级别列只改行元素，不改内容投影。
        for _ in 0..3 {
            let _ = log_row_el(&s, &t, &line, base_spec(true, true, true, 0, true), None);
        }
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.main_row_misses, 3);
        assert_eq!(stats.content_misses, 1, "选中/列开关仍复用内容投影");

        // 折行列数变化进入内容键：内容与行元素都重建一次。
        let _ = log_row_el(&s, &t, &line, base_spec(false, false, false, 40, true), None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.content_misses, 2);
        assert_eq!(stats.main_row_misses, 4);

        // 主题切换：行元素清空但内容保留；重建时内容命中。
        let contents_before = s.row_cache.borrow().content_len();
        s.begin_render_frame(false);
        assert_eq!(s.row_cache.borrow().row_len(), 0);
        assert_eq!(s.row_cache.borrow().content_len(), contents_before);
        let t_light = tokens::light();
        let _ = log_row_el(&s, &t_light, &line, base_spec(false, false, false, 0, false), None);
        let stats = s.row_cache.borrow().stats();
        assert_eq!(stats.theme_clears, 1);
        assert_eq!(stats.main_row_misses, 5);
        assert_eq!(stats.content_misses, 2, "主题切换不重建行内容");
    }

    fn split_wheel_view(s: &State, _: &mut rune::Cx<State>) -> El {
        col()
            .key("split-wheel-root")
            .w_full()
            .h_full()
            .child(split_pane(s, "B", &tokens::dark()))
    }

    fn visible_split_keys(rt: &rune::Runtime<State>) -> Vec<String> {
        rt.elements()
            .into_iter()
            .filter(|e| !e.exiting && e.visible[3] > 0.0)
            .filter_map(|e| e.key)
            .filter(|key| key.starts_with("split-line-B-"))
            .collect()
    }

    #[test]
    fn split_wheel_is_consumed_and_keeps_visible_rows_unchanged() {
        let mut s = crate::State::default();
        s.appearance_choice = crate::theme::MODE_DARK;
        s.dark = true;
        let lines: VecDeque<LogLine> = (0..200u64)
            .map(|i| LogLine::new(i + 1, format!("split row {i}")))
            .collect();
        s.host_buffers.insert(
            "B".to_string(),
            SessionBuffer {
                lines,
                next_seq: 201,
                lines_revision: 2,
                ..Default::default()
            },
        );
        // 处理器直接消耗滚轮。
        assert!(split_wheel_noop(
            &mut s,
            WheelEvent::new(0.0, -360.0),
            &mut rune::Tx::default()
        ));
        let mut rt = rune::Runtime::new(
            s,
            split_wheel_view,
            (500.0, 600.0),
            rune::Env::new(true, 1.0),
        );
        rt.frame(0.0);
        let before = visible_split_keys(&rt);
        assert!(!before.is_empty(), "副栏虚拟行应在视口内可见");
        assert_eq!(before.first().map(String::as_str), Some("split-line-B-80"));
        assert!(
            before.iter().all(|key| {
                key.strip_prefix("split-line-B-")
                    .and_then(|idx| idx.parse::<usize>().ok())
                    .is_some_and(|idx| idx >= 80)
            }),
            "只显示最新 120 行窗口"
        );
        let before_rects: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| e.key.as_deref() == Some("split-line-B-80"))
            .map(|e| e.rect)
            .collect();
        assert!(!before_rects.is_empty());

        // 两次 -360 滚轮并推进 60 帧：Rune 基线副栏不滚动，可见范围与位置不变。
        rt.wheel_event(WheelEvent::new(0.0, -360.0).at(250.0, 200.0));
        rt.frame(1.0 / 60.0);
        rt.wheel_event(WheelEvent::new(0.0, -360.0).at(250.0, 200.0));
        for _ in 0..60 {
            rt.frame(1.0 / 60.0);
        }
        let after = visible_split_keys(&rt);
        assert_eq!(after, before, "副栏可见行保持 80.. 窗口起点不变");
        let after_rects: Vec<_> = rt
            .elements()
            .into_iter()
            .filter(|e| e.key.as_deref() == Some("split-line-B-80"))
            .map(|e| e.rect)
            .collect();
        assert_eq!(after_rects, before_rects, "副栏行位置不随滚轮移动");
        // 无可见/可拖拽新滚动条元素。
        let scrollbars: Vec<String> = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting && e.visible[3] > 0.0 && e.role.contains("scrollbar"))
            .filter_map(|e| e.key)
            .collect();
        assert!(scrollbars.is_empty(), "副栏不出现可见滚动条: {scrollbars:?}");
    }

    fn log_heights_view(s: &State, _: &mut rune::Cx<State>) -> El {
        col()
            .key("log-heights-root")
            .w_full()
            .h_full()
            .child(log_viewport(s, &tokens::dark()))
    }

    fn element_rect(rt: &rune::Runtime<State>, key: &str) -> [f32; 4] {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("missing element {key}"))
            .rect
    }

    #[test]
    fn row_heights_version_includes_log_key_revision_for_same_length_reset() {
        let mut s = crate::State::default();
        s.appearance_choice = crate::theme::MODE_DARK;
        s.dark = true;
        s.parse_on = true;
        s.hex_view = false;
        s.log_wrap_cols = 10;
        s.pin_bottom = false;
        s.log_revision = 1;
        s.log_key_revision = 0;
        let long = "0123456789".repeat(10);
        let long_height = crate::log_model::log_row_height(&long, 10);
        let short_height = crate::log_model::log_row_height("short", 10);
        assert!(long_height > short_height);
        let count = 50u64;
        s.lines = (1..=count)
            .map(|seq| LogLine::new(seq, "short".to_string()))
            .collect();
        let mut rt = rune::Runtime::new(
            s,
            log_heights_view,
            (500.0, 300.0),
            rune::Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.frame(0.0);
        let rows_before = element_rect(&rt, "log-rows");
        assert!(
            (rows_before[3] - count as f32 * short_height).abs() < 0.5,
            "初始总高度 {} vs {}",
            rows_before[3],
            count as f32 * short_height
        );

        // 同长度重置：50 条行身份/文本替换但 seq 不变（key 仍为 log-1..log-50），
        // 仅末尾离屏行变长且 wrap_cols>0；log_key_revision 推进必须触发高度全量重算。
        rt.update(|s, _| {
            s.lines = (1..=count)
                .map(|seq| {
                    let text = if seq == count {
                        "0123456789".repeat(10)
                    } else {
                        "short".to_string()
                    };
                    LogLine::new(seq, text)
                })
                .collect();
            s.log_revision = s.log_revision.wrapping_add(1);
            s.log_key_revision = s.log_key_revision.wrapping_add(1);
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let rows_after = element_rect(&rt, "log-rows");
        let expected = (count - 1) as f32 * short_height + long_height;
        assert!(
            (rows_after[3] - expected).abs() < 0.5,
            "离屏行改高后总高度应重算为 {expected}，实际 {}",
            rows_after[3]
        );
    }

    #[test]
    fn vt_row_cache_rebuilds_only_changed_rows_and_reuses_large_grid() {
        let s = crate::State::default();
        let t = tokens::dark();
        s.begin_render_frame(true);

        // 24x80：光标从着色单元格移走，只有该行签名变化，其余 23 行复用。
        let base = b"\x1b[31mhello\x1b[0m\x1b[1;3H";
        let snap1 = snapshot_for_test(1, 24, 80, base);
        let mut moved = base.to_vec();
        moved.extend_from_slice(b"\x1b[2;5H");
        let snap2 = snapshot_for_test(1, 24, 80, &moved);
        let changed_rows: Vec<u16> = (0..24)
            .filter(|&r| snap1.row_signature(r) != snap2.row_signature(r))
            .collect();
        assert_eq!(changed_rows, vec![0], "只有原光标着色行签名变化");
        for r in 0..24 {
            let _ = vt_row(&s, &snap1, r, &t);
        }
        let stats = s.vt_row_cache.borrow().stats();
        assert_eq!(stats.ssh_misses, 24);
        for r in 0..24 {
            let _ = vt_row(&s, &snap1, r, &t);
        }
        assert_eq!(s.vt_row_cache.borrow().stats().ssh_hits, 24);
        for r in 0..24 {
            let _ = vt_row(&s, &snap2, r, &t);
        }
        let stats = s.vt_row_cache.borrow().stats();
        assert_eq!(stats.ssh_misses, 25, "光标移动只重建 1 行");
        assert_eq!(stats.ssh_hits, 47);

        // 400x1000 大网格：初始 400 行构建一次；光标移走/单行变化只重建 1 行。
        let large_base = b"\x1b[1;1H\x1b[31mA\x1b[200;10H\x1b[32mB\x1b[200;10H";
        let large1 = snapshot_for_test(1, 400, 1000, large_base);
        let mut large_moved = large_base.to_vec();
        large_moved.extend_from_slice(b"\x1b[300;700H");
        let large2 = snapshot_for_test(1, 400, 1000, &large_moved);
        let changed: Vec<u16> = (0..400)
            .filter(|&r| large1.row_signature(r) != large2.row_signature(r))
            .collect();
        assert_eq!(changed, vec![199], "大网格单行签名变化");
        for r in 0..400 {
            let _ = vt_row(&s, &large1, r, &t);
        }
        let stats = s.vt_row_cache.borrow().stats();
        assert_eq!(stats.ssh_misses, 25 + 400);
        assert_eq!(stats.ssh_hits, 47);
        for r in 0..400 {
            let _ = vt_row(&s, &large1, r, &t);
        }
        assert_eq!(s.vt_row_cache.borrow().stats().ssh_hits, 47 + 400);
        for r in 0..400 {
            let _ = vt_row(&s, &large2, r, &t);
        }
        let stats = s.vt_row_cache.borrow().stats();
        assert_eq!(stats.ssh_misses, 25 + 401, "400x1000 仅重建变化行");
        assert_eq!(stats.ssh_hits, 47 + 400 + 399);
        assert!(s.vt_row_cache.borrow().len() <= crate::rows::VT_ROW_CACHE_CAPACITY);
    }
    #[test]
    fn history_source_view_distinguishes_same_text_human_agent_and_legacy_unknown() {
        use base64::Engine as _;
        let human = r#"{"t":1000,"s":"tx","x":"same\n","direction":"tx","actor":"human"}"#;
        let agent = r#"{"t":1001,"s":"tx","x":"same\n","direction":"tx","actor":"agent"}"#;
        let legacy = r#"{"t":1002,"s":"tx","x":"same\n"}"#;
        let raw = format!("{human}\n{agent}\n{legacy}\n");
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
        let payload = format!(
            r#"{{"bytes":"{encoded}","eof":true,"nextOffsetBytes":{},"badLines":0}}"#,
            raw.len()
        );
        let mut s = crate::State::default();
        s.history.read_req = Some(9);
        crate::history::apply_result(
            &mut s,
            9,
            crate::host_source::B6Outcome::Value(
                crate::host_source::parse_json(&payload).expect("logs.read payload"),
            ),
        );
        let t = tokens::dark();
        let views: Vec<_> = s
            .history
            .lines
            .iter()
            .map(|line| history_source_view(line, &t))
            .collect();
        assert_eq!(views[0].0, "TX · human");
        assert_eq!(views[1].0, "TX · agent");
        assert_eq!(views[2].0, "TX · unknown");
        assert_ne!(views[0].1, views[1].1, "human/agent TX must have distinct colors");
        assert_ne!(views[0].1, views[2].1);
        assert_ne!(views[0].2, views[1].2, "human/agent TX must have distinct row fills");
        assert_eq!(views[2].2, Color::TRANSPARENT, "legacy TX has no actor fill");

        s.history.selected_session = Some("serial-log-1".to_string());
        s.history.selected_name = Some("COM7".to_string());
        let _ = history_viewer(&s, &t);
        let _ = log_viewer_sheet(&s, &t, 1200.0, 800.0);
    }
    fn debug_session_info(id: &str) -> host_source::SessionInfo {
        let mut session = host_source::SessionInfo {
            id: id.into(),
            name: id.into(),
            path: "esp32s3:AA".into(),
            baud: 0,
            project: "demo".into(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: "debug".into(),
            state: "open".into(),
            presence: "online".into(),
            active: false,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: "agent".into(),
            agent: "agent-alpha".into(),
            opened_at: 0.0,
            data_bits: 8,
            parity: "none".to_string(),
            stop_bits: 1,
            flow: "none".to_string(),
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
        };
        session.debug = Some(host_source::DebugSessionInfo {
            session_id: id.into(),
            project_key: "demo".into(),
            device_ref: "esp32s3:AA".into(),
            probe_ref: "usb-jtag:AA".into(),
            state: "open".into(),
            generation: 2,
            cpu_state: "halted".into(),
            cpu_halted: true,
            cpu_source: "openocd".into(),
            cpu_stale: false,
            link_state: "online".into(),
            occupancy: "busy".into(),
            agent: "agent-alpha".into(),
            stale: false,
            takeover: None,
        });
        session
    }

    fn debug_row_view(s: &State, _: &mut rune::Cx<State>) -> El {
        let session = s.host_sessions.iter().find(|item| item.id == "dbg-1").expect("debug session");
        host_debug_session_row(s, session, &tokens::dark())
    }

    fn debug_host_state(session: host_source::SessionInfo) -> State {
        let mut s = crate::State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.host_sessions = vec![session];
        s.host_selected = Some("dbg-1".into());
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s
    }

    fn debug_takeover_info(generation: u64) -> host_source::DebugTakeoverInfo {
        host_source::DebugTakeoverInfo {
            active: true,
            actor: "human".into(),
            kind: "shell".into(),
            session_id: "dbg-1".into(),
            generation,
            handoff_id: None,
            measurement_point: None,
            measurement_intent: None,
            acquired_at: 10.0,
            accepted_operations: host_source::AcceptedOperationsInfo::default(),
        }
    }

    fn accepted_operations_info(
        state: &str,
        pending: Option<u64>,
        settled: Option<bool>,
        observed_at: Option<f64>,
        source: &str,
    ) -> host_source::AcceptedOperationsInfo {
        host_source::AcceptedOperationsInfo {
            state: state.to_string(),
            pending,
            settled,
            observed_at,
            source: source.to_string(),
            reason: None,
            evidence: None,
        }
    }

    fn render_debug_takeover_texts(session: host_source::SessionInfo) -> (rune::Runtime<State>, String) {
        let mut state = debug_host_state(session);
        state.now = 0.0;
        let mut rt = rune::Runtime::new(state, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let texts = element_texts(&rt).join(" | ");
        (rt, texts)
    }

    fn takeover_event_json(generation: u64, cpu_state: &str, halted: bool, active: bool) -> host_source::Json {
        let takeover = if active {
            format!("{{\"active\":true,\"actor\":\"human\",\"kind\":\"shell\",\"sessionId\":\"dbg-1\",\"generation\":{generation},\"acquiredAt\":10}}")
        } else {
            "null".to_string()
        };
        host_source::parse_json(&format!(
            "{{\"observation\":{{\"sessionId\":\"dbg-1\",\"projectKey\":\"demo\",\"deviceRef\":\"esp32s3:AA\",\"probeRef\":\"usb-jtag:AA\",\"state\":\"open\",\"generation\":{generation},\"cpu\":{{\"state\":\"{cpu_state}\",\"halted\":{halted},\"source\":\"openocd\",\"stale\":false}},\"cpuHalted\":{halted},\"link\":{{\"state\":\"online\"}},\"stale\":false,\"occupancy\":\"busy\",\"agent\":\"agent-alpha\",\"takeover\":{takeover}}}}}"
        )).expect("takeover observation")
    }

    fn element_texts(rt: &rune::Runtime<State>) -> Vec<String> {
        rt.elements()
            .into_iter()
            .filter(|e| !e.exiting)
            .filter_map(|e| e.text)
            .collect()
    }

    fn element_disabled(rt: &rune::Runtime<State>, key: &str) -> bool {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some(key))
            .unwrap_or_else(|| panic!("missing element {key}"))
            .disabled
    }

    fn debug_row_dot_fill(rt: &rune::Runtime<State>) -> Color {
        rt.elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-row-dot"))
            .expect("debug row dot")
            .fill
    }

    fn settle_animations(rt: &mut rune::Runtime<State>) {
        for _ in 0..40 {
            rt.frame(0.02);
        }
    }

    fn recv_debug_takeover(
        rx: &std::sync::mpsc::Receiver<crate::host_source::HostCommand>,
        op: &str,
        session_id: &str,
        generation: u64,
    ) -> u64 {
        recv_debug_takeover_with_options(rx, op, session_id, generation).0
    }

    fn recv_debug_takeover_with_options(
        rx: &std::sync::mpsc::Receiver<crate::host_source::HostCommand>,
        op: &str,
        session_id: &str,
        generation: u64,
    ) -> (u64, crate::debug_takeover::DebugTakeoverOptions) {
        match rx.try_recv().expect("debug takeover command") {
            crate::host_source::HostCommand::DebugTakeover {
                request_id,
                op: got_op,
                project_key,
                session_id: got_session,
                generation: got_generation,
                options,
            } => {
                assert_eq!(got_op, op);
                assert_eq!(project_key, "demo");
                assert_eq!(got_session, session_id);
                assert_eq!(got_generation, generation);
                (request_id, options)
            }
            other => panic!("expected DebugTakeover, got {other:?}"),
        }
    }

    #[test]
    fn debug_pane_default_readonly_has_no_inline_actions_and_minimal_takeover_confirm() {
        let mut session = debug_session_info("dbg-1");
        session.debug.as_mut().unwrap().generation = 2;
        let mut s = debug_host_state(session);
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let elements = rt.elements();
        let row = elements
            .iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .expect("debug sidebar row");
        assert_eq!(row.role, "treeitem");
        assert!(row.focusable, "调试行可选中");
        // 默认只读主区：头部 `只读` + 顶部 `主动接管…`，没有接管动作条。
        let joined = element_texts(&rt).join(" | ");
        assert!(joined.contains("调试会话 dbg-1"), "joined={joined}");
        assert!(joined.contains("只读"), "joined={joined}");
        assert!(joined.contains("主动接管…"), "joined={joined}");
        for absent in ["暂停 CPU", "恢复运行", "交还 Agent", "已接管", "控制方 Human"] {
            assert!(!joined.contains(absent), "只读态不得出现 {absent}: {joined}");
        }
        // 侧栏调试行内不得出现内联动作按钮（祖先链无 button）。
        let row_index = elements
            .iter()
            .position(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .unwrap();
        for element in elements.iter().filter(|e| !e.exiting && e.role == "button") {
            let mut parent = element.parent;
            while let Some(index) = parent {
                assert_ne!(index, row_index, "调试行内出现内联按钮 {:?}", element.key);
                parent = elements.get(index).and_then(|e| e.parent);
            }
        }
        assert!(rx.try_recv().is_err(), "只读观测不发任何请求");

        // 主动接管… → 二次确认（只有字段 + 一句后果，无解释段落）。
        rt.click("debug-takeover-open");
        assert!(rx.try_recv().is_err(), "打开确认框不发请求");
        let modal_texts = element_texts(&rt).join(" | ");
        for expected in [
            "接管调试会话",
            "会话",
            "设备",
            "探针",
            "代次",
            "dbg-1",
            "esp32s3:AA",
            "usb-jtag:AA",
            "2",
            "接管后 Agent 控制将被拒绝",
            "取消",
            "确认接管",
        ] {
            assert!(modal_texts.contains(expected), "确认框缺少 {expected}: {modal_texts}");
        }
        for removed in ["不会开放", "不影响", "只读观测会话", "本机", "等待确认", "修复"] {
            assert!(!modal_texts.contains(removed), "确认框不应含 {removed}: {modal_texts}");
        }
        rt.click("debug-confirm-cancel");
        assert!(rx.try_recv().is_err(), "取消不发请求");
        let texts = element_texts(&rt).join(" | ");
        assert!(!texts.contains("确认接管"), "取消后关闭确认框");

        // 再次打开并确认：发送 acquire；请求中保留原按钮标签并禁用，不乐观显示已接管。
        rt.click("debug-takeover-open");
        rt.click("debug-confirm-submit");
        let acquire_request = recv_debug_takeover(&rx, "acquire", "dbg-1", 2);
        let pending_texts = element_texts(&rt).join(" | ");
        assert!(pending_texts.contains("请求中"), "pending badge: {pending_texts}");
        assert!(!pending_texts.contains("已接管"), "未读回不得乐观显示已接管: {pending_texts}");
        let open_button = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-takeover-open"))
            .expect("takeover button");
        assert_eq!(open_button.label.as_deref(), Some("主动接管…"), "按钮保留原标签");
        assert!(open_button.disabled, "请求中按钮禁用");
        assert!(!pending_texts.contains("等待确认…"), "不用等待确认…按钮文案");
        assert!(rt.state.debug_pending.is_some());
        assert!(!rt.state.host_sessions[0].debug.as_ref().unwrap().takeover_active());

        // Host 读回后才进入接管态：常驻徽标 + 控制方 Human + 四个允许动作。
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::DebugTakeover {
                request_id: acquire_request,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "acquire".into(),
                outcome: Ok(takeover_event_json(2, "halted", true, true)),
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let active_texts = element_texts(&rt).join(" | ");
        for expected in ["已接管", "控制方 Human", "暂停 CPU", "恢复运行", "断开", "交还 Agent", "CPU 已暂停", "在线", "占用中", "代次 2", "设备 esp32s3:AA", "探针 usb-jtag:AA", "Agent agent-alpha"] {
            assert!(active_texts.contains(expected), "接管态缺少 {expected}: {active_texts}");
        }
        assert!(!active_texts.contains("（本机）"), "不得出现（本机）: {active_texts}");
        assert_eq!(rt.find_all_by_role("button", "暂停 CPU").len(), 1);
        let halt = rt.find_by_role("button", "暂停 CPU").unwrap();
        let resume = rt.find_by_role("button", "恢复运行").unwrap();
        assert!(halt.disabled, "已暂停时暂停禁用");
        assert!(!resume.disabled, "已暂停时可恢复");

        // 恢复运行 → 请求中保留原按钮标签并禁用；读回运行后暂停可用/恢复禁用。
        rt.click("debug-resume");
        let resume_request = recv_debug_takeover(&rx, "resume", "dbg-1", 2);
        assert_ne!(resume_request, acquire_request);
        let resume_pending = element_texts(&rt).join(" | ");
        assert!(resume_pending.contains("请求中"));
        assert!(!resume_pending.contains("等待确认…"));
        let resume_button = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-resume"))
            .expect("resume button");
        assert_eq!(resume_button.label.as_deref(), Some("恢复运行"));
        assert!(resume_button.disabled);
        assert!(element_disabled(&rt, "debug-disconnect"));
        assert!(element_disabled(&rt, "debug-release"));
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::DebugTakeover {
                request_id: resume_request,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "resume".into(),
                outcome: Ok(takeover_event_json(2, "running", false, true)),
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let running_texts = element_texts(&rt).join(" | ");
        assert!(running_texts.contains("CPU 运行中"), "running={running_texts}");
        assert!(rt.find_by_role("button", "暂停 CPU").unwrap().disabled == false);
        assert!(rt.find_by_role("button", "恢复运行").unwrap().disabled);

        // 断开二次确认：只有字段 + 一句后果；确认后请求中保留 `断开` 标签与 `断开中`/`请求中` 徽标。
        rt.click("debug-disconnect");
        let disconnect_modal = element_texts(&rt).join(" | ");
        for expected in ["断开调试会话", "会话", "设备", "探针", "代次", "断开后保持当前 CPU 状态", "取消", "确认断开"] {
            assert!(disconnect_modal.contains(expected), "断开确认缺少 {expected}: {disconnect_modal}");
        }
        assert!(!disconnect_modal.contains("不自动恢复 CPU"), "用定稿后果句: {disconnect_modal}");
        rt.click("debug-confirm-cancel");
        rt.click("debug-disconnect");
        rt.click("debug-confirm-submit");
        let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);
        assert_ne!(close_request, resume_request);
        let closing_texts = element_texts(&rt).join(" | ");
        assert!(closing_texts.contains("断开中"), "closing={closing_texts}");
        assert!(closing_texts.contains("请求中"));
        let disconnect_button = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-disconnect"))
            .expect("disconnect button");
        assert_eq!(disconnect_button.label.as_deref(), Some("断开"));
        assert!(disconnect_button.disabled);
        assert!(!closing_texts.contains("等待清理确认…"));

        // 清理失败：会话行保留为本地清理未确认现场（侧栏仍可见），主区保持现场，
        // 仅展示 code · reason 与未知徽标，无修复指引/按钮。
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::DebugTakeover {
                request_id: close_request,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "close".into(),
                outcome: Err(crate::host_source::RpcFailure {
                    code: "state_unknown".into(),
                    message: "debug register cleanup".into(),
                    reason: "debug-register-cleanup-failed".into(),
                    status: Some(200),
                    transport: false,
                }),
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let cleanup_texts = element_texts(&rt).join(" | ");
        for expected in [
            "清理未确认",
            "CPU 未知",
            "占用未知",
            "调试会话 dbg-1",
            "state_unknown · debug-register-cleanup-failed",
        ] {
            assert!(cleanup_texts.contains(expected), "清理未确认缺少 {expected}: {cleanup_texts}");
        }
        for removed in ["修复", "重试", "检查目标", "不自动", "已断开"] {
            assert!(!cleanup_texts.contains(removed), "清理未确认不得含 {removed}: {cleanup_texts}");
        }
        for key in ["debug-halt", "debug-resume", "debug-disconnect", "debug-release", "debug-takeover-open"] {
            assert!(
                rt.elements().iter().all(|e| e.exiting || e.key.as_deref() != Some(key)),
                "清理未确认不得显示动作 {key}"
            );
        }
        let cleanup_row = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .expect("清理未确认现场行保留在侧栏");
        assert_eq!(cleanup_row.role, "treeitem");
        let row_label = cleanup_row.label.as_deref().unwrap_or("");
        assert!(row_label.contains("清理未确认"), "row label={row_label}");
        assert!(row_label.contains("debug-register-cleanup-failed"), "row label={row_label}");
        assert!(cleanup_texts.contains("清理未确认"));
        assert!(rx.try_recv().is_err(), "清理失败不自动重试/恢复/重连");
    }

    #[test]
    fn debug_takeover_offline_stale_disables_cpu_controls_and_keeps_disconnect_release() {
        let mut session = debug_session_info("dbg-1");
        let debug = session.debug.as_mut().unwrap();
        debug.generation = 2;
        debug.link_state = "offline".into();
        debug.cpu_state = "unknown".into();
        debug.cpu_halted = false;
        debug.cpu_stale = true;
        debug.stale = true;
        debug.takeover = Some(debug_takeover_info(2));
        let mut s = debug_host_state(session);
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let texts = element_texts(&rt).join(" | ");
        for expected in ["已接管", "离线", "陈旧", "CPU 未知", "占用中", "暂停 CPU", "恢复运行", "断开", "交还 Agent"] {
            assert!(texts.contains(expected), "离线/陈旧缺少 {expected}: {texts}");
        }
        assert!(element_disabled(&rt, "debug-halt"), "离线/陈旧暂停不可用");
        assert!(element_disabled(&rt, "debug-resume"), "离线/陈旧恢复不可用");
        assert!(!element_disabled(&rt, "debug-disconnect"), "离线/陈旧仍可断开");
        assert!(!element_disabled(&rt, "debug-release"), "离线/陈旧仍可交还 Agent");
        // 点击禁用按钮不得发请求。
        let _ = rt.try_click("debug-halt");
        let _ = rt.try_click("debug-resume");
        assert!(rx.try_recv().is_err(), "离线/陈旧不得发暂停/恢复");
    }

    #[test]
    fn debug_row_open_offline_uses_link_warn_dot_and_independent_stale_marker() {
        // open+offline：session 仍 open，但状态点按 link.state 取警示色（不是 open 绿点），
        // stale CPU 独立标 `陈旧`+`CPU 未知`，不把 lastKnownState 当当前事实。
        let mut session = debug_session_info("dbg-1");
        session.state = "open".into();
        session.presence = "offline".into();
        let debug = session.debug.as_mut().unwrap();
        debug.state = "open".into();
        debug.link_state = "offline".into();
        debug.cpu_state = "unknown".into();
        debug.cpu_halted = false;
        debug.cpu_stale = true;
        debug.stale = true;
        let s = debug_host_state(session);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let t = tokens::dark();
        let dot = debug_row_dot_fill(&rt);
        assert_eq!(dot, t.warn, "open+offline 状态点不得取 open 绿点");
        assert_ne!(dot, t.success, "离线行不得出现绿点");
        let joined = element_texts(&rt).join(" | ");
        for expected in ["CPU 未知", "离线", "陈旧", "主动接管…"] {
            assert!(joined.contains(expected), "open+offline 缺少 {expected}: {joined}");
        }
        assert!(!joined.contains("CPU 已暂停"), "stale 不得显示为当前暂停: {joined}");
        let row = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .expect("debug row");
        let label = row.label.as_deref().unwrap_or("");
        assert!(label.contains("CPU 未知"), "row label={label}");
        assert!(label.contains("链路 离线"), "row label={label}");
        assert!(label.contains("陈旧"), "row label={label}");
        assert_eq!(rt.state.host_sessions[0].state, "open", "session 生命周期仍为 open");
    }

    #[test]
    fn debug_row_first_replug_flips_dot_warn_to_success_and_clears_stale_marker() {
        // 首次重插（离线转在线）：状态点从警示色变绿，陈旧标记清除，session 生命周期保持 open。
        let mut session = debug_session_info("dbg-1");
        session.state = "open".into();
        session.presence = "offline".into();
        let debug = session.debug.as_mut().unwrap();
        debug.state = "open".into();
        debug.link_state = "offline".into();
        debug.cpu_state = "unknown".into();
        debug.cpu_halted = false;
        debug.cpu_stale = true;
        debug.stale = true;
        let s = debug_host_state(session);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let t = tokens::dark();
        assert_eq!(debug_row_dot_fill(&rt), t.warn);
        assert!(element_texts(&rt).join(" | ").contains("陈旧"));

        rt.update(|s, _| {
            let session = &mut s.host_sessions[0];
            session.presence = "online".into();
            let debug = session.debug.as_mut().unwrap();
            debug.link_state = "online".into();
            debug.cpu_state = "running".into();
            debug.cpu_halted = false;
            debug.cpu_stale = false;
            debug.stale = false;
        });
        rt.frame(0.0);
        settle_animations(&mut rt);
        let dot = debug_row_dot_fill(&rt);
        assert_eq!(dot, t.success, "首次重插在线后状态点恢复在线色");
        let joined = element_texts(&rt).join(" | ");
        for expected in ["CPU 运行中", "在线"] {
            assert!(joined.contains(expected), "重插后缺少 {expected}: {joined}");
        }
        assert!(!joined.contains("陈旧"), "重插后陈旧标记清除: {joined}");
        assert!(!joined.contains("离线"), "重插后离线清除: {joined}");
        assert_eq!(rt.state.host_sessions[0].state, "open", "session 生命周期仍为 open");
    }

    #[test]
    fn debug_row_click_opens_readonly_pane_with_selected_state_and_no_host_activate() {
        // item 241：点击侧栏 debug 观测行 → 主区显示该会话详情、行进入选中态；
        // 同时保留离线/stale 的真实呈现，且点击只做本地选择，不向 Host 发 activate。
        let mut normal = debug_session_info("s1");
        normal.session_type = "serial".into();
        normal.name = "COM7".into();
        normal.path = "COM7".into();
        normal.debug = None;
        let mut debug = debug_session_info("dbg-1");
        debug.state = "open".into();
        debug.presence = "offline".into();
        let info = debug.debug.as_mut().unwrap();
        info.state = "open".into();
        info.link_state = "offline".into();
        info.cpu_state = "unknown".into();
        info.cpu_halted = false;
        info.cpu_stale = true;
        info.stale = true;
        let mut s = crate::State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.host_sessions = vec![normal, debug];
        s.host_selected = Some("s1".into());
        s.selected = true;
        s.tab_open = true;
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let before = element_texts(&rt).join(" | ");
        assert!(!before.contains("调试会话 dbg-1"), "点击前主区不显示 debug 详情: {before}");
        rt.click("host-debug-session-dbg-1");
        rt.frame(0.0);
        settle_animations(&mut rt);
        let joined = element_texts(&rt).join(" | ");
        for expected in ["调试会话 dbg-1", "只读", "离线", "陈旧", "CPU 未知", "主动接管…"] {
            assert!(joined.contains(expected), "点击后主区缺少 {expected}: {joined}");
        }
        for forbidden in ["暂停 CPU", "恢复运行", "交还 Agent", "控制方 Human"] {
            assert!(!joined.contains(forbidden), "只读详情不得出现 {forbidden}: {joined}");
        }
        assert_eq!(rt.state.host_selected.as_deref(), Some("dbg-1"));
        assert!(rt.state.selected && rt.state.tab_open);
        assert!(
            rt.state.host_tabs.iter().all(|tab| tab != "dbg-1"),
            "debug 选中不得进入顶部 tab: {:?}",
            rt.state.host_tabs
        );
        let t = tokens::dark();
        let row = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .expect("debug row");
        assert_eq!(row.fill, t.hover, "选中态行高亮");
        assert_eq!(debug_row_dot_fill(&rt), t.warn, "选中后仍按 link.state 取警示色");
        assert!(rx.try_recv().is_err(), "点击 debug 行只做本地选择，不得发 Host activate");
    }

    #[test]
    fn debug_session_row_is_selectable_readonly_observation_without_inline_actions() {
        let mut s = crate::State::default();
        s.host_sessions = vec![debug_session_info("dbg-1")];
        let mut rt = rune::Runtime::new(
            s,
            debug_row_view,
            (360.0, 60.0),
            rune::Env::new(true, 1.0),
        );
        rt.frame(0.0);
        rt.frame(0.0);
        let elements = rt.elements();
        let row = elements
            .iter()
            .find(|e| e.key.as_deref() == Some("host-debug-session-dbg-1") && !e.exiting)
            .expect("debug 观测行");
        assert_eq!(row.role, "treeitem");
        assert!(row.focusable, "debug 行可聚焦选中");
        let label = row.label.as_deref().unwrap_or("");
        assert!(label.starts_with("调试会话 dbg-1"), "label={label}");
        assert!(label.contains("esp32s3:AA"), "label={label}");
        assert!(label.contains("CPU 已暂停"), "label={label}");
        let texts: Vec<String> = elements.iter().filter_map(|e| e.text.clone()).collect();
        let joined = texts.join(" | ");
        assert!(joined.contains("只读"), "joined={joined}");
        assert!(joined.contains("CPU 已暂停"), "joined={joined}");
        assert!(joined.contains("Agent agent-alpha"), "joined={joined}");
        assert!(
            elements.iter().all(|e| e.role != "button"),
            "debug 行内不得出现内联动作按钮"
        );
        assert!(
            elements.iter().all(|e| e.key.as_deref() != Some("host-session-dbg-1")),
            "debug 行不得走普通可操作会话行"
        );
    }


    #[test]
    fn debug_cleanup_failure_remains_visible_in_sidebar_after_switch_and_refresh() {
        let mut normal = debug_session_info("s1");
        normal.session_type = "serial".into();
        normal.name = "COM7".into();
        normal.path = "COM7".into();
        normal.debug = None;
        let normal_for_refresh = normal.clone();
        let mut debug = debug_session_info("dbg-1");
        debug.state = "open".into();
        let info = debug.debug.as_mut().unwrap();
        info.generation = 2;
        info.takeover = Some(debug_takeover_info(2));
        let mut s = debug_host_state(debug);
        s.host_sessions.insert(0, normal);
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("debug-disconnect");
        rt.click("debug-confirm-submit");
        let close_request = recv_debug_takeover(&rx, "close", "dbg-1", 2);

        // 断开 A 在途切到 B。
        rt.update(|s, _| {
            assert!(crate::host_adapter::select_host_session(s, "s1"));
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected.as_deref(), Some("s1"));

        // A 清理未确认：B 保持主区，A 的现场行与原因在侧栏仍可见。
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::DebugTakeover {
                request_id: close_request,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "close".into(),
                outcome: Err(crate::host_source::RpcFailure {
                    code: "state_unknown".into(),
                    message: "debug register cleanup".into(),
                    reason: "debug-register-cleanup-failed".into(),
                    status: Some(200),
                    transport: false,
                }),
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        settle_animations(&mut rt);
        assert_eq!(rt.state.host_selected.as_deref(), Some("s1"), "已选的 B 不被抢切");
        assert!(
            rt.elements().iter().all(|e| e.exiting || e.key.as_deref() != Some("debug-pane")),
            "主区仍是 B，不抢显示 A 的清理现场"
        );
        let texts = element_texts(&rt).join(" | ");
        for expected in ["清理未确认", "debug-register-cleanup-failed", "dbg-1"] {
            assert!(texts.contains(expected), "切到 B 后侧栏缺少 {expected}: {texts}");
        }
        let t = tokens::dark();
        let row = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
            .expect("A cleanup row visible");
        let label = row.label.as_deref().unwrap_or("");
        assert!(label.contains("清理未确认"), "label={label}");
        assert!(label.contains("debug-register-cleanup-failed"), "label={label}");
        assert_eq!(debug_row_dot_fill(&rt), t.warn, "清理未确认行状态点警示色");

        // 后续 Host 列表刷新不吞掉 A 的清理未确认。
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::Sessions(vec![normal_for_refresh.clone()]));
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let refreshed = element_texts(&rt).join(" | ");
        for expected in ["清理未确认", "debug-register-cleanup-failed", "dbg-1"] {
            assert!(refreshed.contains(expected), "刷新后缺少 {expected}: {refreshed}");
        }
        assert!(
            rt.elements().iter().any(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1")),
            "刷新后清理未确认行仍在"
        );

        // 点击 A 的清理未确认行可重新查看现场与原因，无动作按钮。
        rt.click("host-debug-session-dbg-1");
        rt.frame(0.0);
        rt.frame(0.0);
        assert_eq!(rt.state.host_selected.as_deref(), Some("dbg-1"));
        let cleanup = element_texts(&rt).join(" | ");
        for expected in [
            "调试会话 dbg-1",
            "清理未确认",
            "CPU 未知",
            "占用未知",
            "state_unknown · debug-register-cleanup-failed",
        ] {
            assert!(cleanup.contains(expected), "清理现场缺少 {expected}: {cleanup}");
        }
        for key in ["debug-halt", "debug-resume", "debug-disconnect", "debug-release", "debug-takeover-open"] {
            assert!(
                rt.elements().iter().all(|e| e.exiting || e.key.as_deref() != Some(key)),
                "清理未确认不得显示动作 {key}"
            );
        }
    }

    #[test]
    fn persistent_pure_debug_dual_list_refresh_keeps_takeover_and_release_returns_readonly_without_duplicates() {
        let persistent = r#"{
            "devSessionId":"ps_debug","projectKey":"demo","project":"demo","objectKey":"serial:target:esp32s3:AA","topicId":"default","topicName":null,"isDefault":true,"sessionType":"debug","role":"debug","channelRoles":["debug"],"targetDeviceId":"esp32s3:AA","sessionId":"dbg-1","deviceId":"esp32s3:AA","probeRef":"usb-jtag:AA","deviceRef":"esp32s3:AA","name":"dbg-1","objectName":"esp32s3:AA","state":"open","presence":"online","live":true,"connected":true,"channelId":"dbg-1:debug","liveSessionId":"dbg-1","activeRoundId":"run_debug","latestRoundId":"run_debug","roundCount":1,"generation":2,"cpu":{"state":"running","halted":false,"source":"openocd","observedAt":1},"cpuHalted":false,"link":{"state":"online"},"occupancy":"idle","agent":"agent-stale","owner":{"actor":"agent","agent":"agent-stale"},"createdAt":10,"updatedAt":10,"lastOpenedAt":10
        }"#;
        let active_json = format!(r#"{{
            "sessions":[],
            "persistentSessions":[{persistent}],
            "debugSessions":[{{
                "sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"demo",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":2,
                "cpu":{{"state":"halted","halted":true,"source":"openocd","observedAt":10}},"cpuHalted":true,
                "link":{{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"}},
                "occupancy":"busy","agent":"agent-alpha","owner":{{"actor":"agent","kind":"mcp","agent":"agent-alpha","clientId":7}},
                "takeover":{{"active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,"acquiredAt":10}},
                "openedAt":10
            }}]
        }}"#);
        let released_json = format!(r#"{{
            "sessions":[],
            "persistentSessions":[{persistent}],
            "debugSessions":[{{
                "sessionId":"dbg-1","devSessionId":"ps_debug","channelId":"dbg-1:debug","projectKey":"demo",
                "deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA","state":"open","generation":2,
                "cpu":{{"state":"running","halted":false,"source":"openocd","observedAt":20}},"cpuHalted":false,
                "link":{{"state":"online","source":"openocd","probeRef":"usb-jtag:AA"}},
                "occupancy":"busy","agent":"agent-alpha","takeover":null,"openedAt":10
            }}]
        }}"#);
        let parse_list = |text: &str| {
            let value = crate::host_source::parse_json(text).expect("sessions.list json");
            crate::host_source::parse_sessions_value(&value).expect("sessions.list parse")
        };

        let mut s = debug_host_state(debug_session_info("dbg-1"));
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        crate::host_adapter::apply_host_event(
            &mut s,
            crate::host_source::HostEvent::Sessions(parse_list(&active_json)),
        );
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        let row_count = |rt: &rune::Runtime<State>| {
            rt.elements()
                .iter()
                .filter(|e| !e.exiting && e.key.as_deref() == Some("host-debug-session-dbg-1"))
                .count()
        };
        assert_eq!(rt.state.host_sessions.len(), 1, "双列表同 ID 解析后无重复行");
        assert_eq!(row_count(&rt), 1, "侧栏同 ID 只渲染一条 Debug 行");
        let active_texts = element_texts(&rt).join(" | ");
        for expected in ["调试会话 dbg-1", "已接管", "控制方 Human", "交还 Agent", "代次 2"] {
            assert!(active_texts.contains(expected), "接管态缺少 {expected}: {active_texts}");
        }
        assert!(!element_disabled(&rt, "debug-release"), "交还入口可用");

        // Host 刷新（同一双列表）不丢已接管标识、不产生重复行。
        crate::host_adapter::apply_host_event(
            &mut rt.state,
            crate::host_source::HostEvent::Sessions(parse_list(&active_json)),
        );
        rt.frame(0.0);
        rt.frame(0.0);
        assert_eq!(rt.state.host_sessions.len(), 1);
        assert_eq!(row_count(&rt), 1);
        let refreshed_texts = element_texts(&rt).join(" | ");
        for expected in ["已接管", "控制方 Human", "交还 Agent"] {
            assert!(refreshed_texts.contains(expected), "刷新后缺少 {expected}: {refreshed_texts}");
        }

        // 显式交还并收到 Host 读回：回只读、交还入口消失，行仍唯一。
        rt.click("debug-release");
        let release_request = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::DebugTakeover {
                request_id: release_request,
                session_id: "dbg-1".into(),
                generation: 2,
                op: "release".into(),
                outcome: Ok(takeover_event_json(2, "running", false, false)),
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let readonly_texts = element_texts(&rt).join(" | ");
        for expected in ["调试会话 dbg-1", "只读", "主动接管…"] {
            assert!(readonly_texts.contains(expected), "交还后只读态缺少 {expected}: {readonly_texts}");
        }
        for absent in ["已接管", "控制方 Human", "交还 Agent", "暂停 CPU", "恢复运行"] {
            assert!(!readonly_texts.contains(absent), "交还后不得残留 {absent}: {readonly_texts}");
        }
        assert_eq!(row_count(&rt), 1, "交还后仍只有一条 Debug 行");

        // 交还后的权威双列表刷新同样保持只读、无重复行。
        crate::host_adapter::apply_host_event(
            &mut rt.state,
            crate::host_source::HostEvent::Sessions(parse_list(&released_json)),
        );
        rt.frame(0.0);
        rt.frame(0.0);
        assert_eq!(rt.state.host_sessions.len(), 1);
        assert_eq!(row_count(&rt), 1);
        let after_refresh = element_texts(&rt).join(" | ");
        for expected in ["只读", "主动接管…"] {
            assert!(after_refresh.contains(expected), "交还刷新后缺少 {expected}: {after_refresh}");
        }
        for absent in ["已接管", "交还 Agent"] {
            assert!(!after_refresh.contains(absent), "交还刷新后不得残留 {absent}: {after_refresh}");
        }
        assert!(rx.try_recv().is_err(), "只读刷新不自动发请求");
    }

    #[test]
    fn debug_takeover_pr2_full_flow_acquire_controls_and_handoff_copy_offscreen() {
        let mut session = debug_session_info("dbg-1");
        session.debug.as_mut().unwrap().generation = 2;
        let mut s = debug_host_state(session);
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        let clipboard = rune::clipboard::memory();
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.use_clipboard(&clipboard);
        rt.frame(0.0);
        rt.frame(0.0);

        // 1. 发起接管（填写测点与测量意图）。
        rt.click("debug-takeover-open");
        rt.frame(0.0);
        let point_input = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-confirm-measurement-point"))
            .expect("measurement point input");
        assert_eq!(point_input.label.as_deref(), Some("测点"), "测点输入框需有屏幕阅读器可读名称");
        let intent_input = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-confirm-measurement-intent"))
            .expect("measurement intent input");
        assert_eq!(intent_input.label.as_deref(), Some("测量意图"), "测量意图输入框需有屏幕阅读器可读名称");
        rt.update(|s, _| {
            s.debug_takeover.measurement_point = TextEdit::new("TP12 / UART_TX");
            s.debug_takeover.measurement_intent = TextEdit::new("核对初始化波特率寄存器");
        });
        rt.frame(0.0);
        rt.click("debug-confirm-submit");
        let (acquire_req, acquire_opts) = recv_debug_takeover_with_options(&rx, "acquire", "dbg-1", 2);
        assert_eq!(acquire_opts.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(acquire_opts.measurement_intent.as_deref(), Some("核对初始化波特率寄存器"));

        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: acquire_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "acquire".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"acquire",
                        "takeoverActive":true,
                        "handoffId":"handoff-dbg-1-g2-1",
                        "measurement":{"point":"TP12 / UART_TX","intent":"核对初始化波特率寄存器"},
                        "observation":{
                            "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                            "state":"open","generation":2,
                            "cpu":{"state":"halted","halted":true,"source":"openocd","stale":false},
                            "cpuHalted":true,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                            "takeover":{
                                "active":true,"actor":"human","kind":"shell","sessionId":"dbg-1","generation":2,
                                "handoffId":"handoff-dbg-1-g2-1",
                                "measurement":{"point":"TP12 / UART_TX","intent":"核对初始化波特率寄存器"},
                                "acquiredAt":10
                            }
                        }
                    }"#).expect("acquire json")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let active_texts = element_texts(&rt).join(" | ");
        for expected in [
            "已接管",
            "handoff-dbg-1-g2-1",
            "测点：TP12 / UART_TX",
            "测量意图：核对初始化波特率寄存器",
            "单步",
            "设临时断点",
            "运行至断点",
            "4B",
        ] {
            assert!(active_texts.contains(expected), "接管态缺少 {expected}: {active_texts}");
        }
        assert!(!element_disabled(&rt, "debug-step"));
        assert!(!element_disabled(&rt, "debug-bp-temp-set"));
        assert!(!element_disabled(&rt, "debug-run-to-bp"));
        let bp_addr_input = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-bp-address-input"))
            .expect("bp address input");
        assert_eq!(
            bp_addr_input.label.as_deref(),
            Some("临时断点地址"),
            "临时断点地址输入框必须提供屏幕阅读器可读名称"
        );
        let bp_timeout_input = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-bp-timeout-input"))
            .expect("bp timeout input");
        assert_eq!(
            bp_timeout_input.label.as_deref(),
            Some("临时断点等待超时（毫秒）"),
            "超时输入框必须提供屏幕阅读器可读名称"
        );

        // 2. 设置临时断点（切换 4B -> 2B，填写十六进制地址）。
        rt.click("debug-bp-length-toggle");
        rt.update(|s, _| {
            let key = crate::debug_takeover::DebugTakeoverKey::new(
                "dbg-1",
                2,
                Some("handoff-dbg-1-g2-1".into()),
            );
            s.debug_takeover.bp_draft_mut(&key).address = TextEdit::new("0x403C8AB8");
        });
        rt.frame(0.0);
        assert!(element_texts(&rt).join(" | ").contains("2B"));
        rt.click("debug-bp-temp-set");
        let (bp_req, bp_opts) =
            recv_debug_takeover_with_options(&rx, "breakpoint_temp_set", "dbg-1", 2);
        assert_eq!(bp_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(bp_opts.address.as_deref(), Some("0x403c8ab8"));
        assert_eq!(bp_opts.length, Some(2));
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: bp_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "breakpoint_temp_set".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"breakpoint_temp_set","handle":"tbp-1","address":"0x403c8ab8","length":2,
                        "temporary":true,"alreadySet":false,"temporaryBreakpoints":1,"originalBreakpoints":1
                    }"#).expect("bp json")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let bp_texts = element_texts(&rt).join(" | ");
        for expected in ["临时断点台账：1 个：tbp-1@0x403c8ab8(2B) · 原断点 1 保留", "已设临时断点 · tbp-1@0x403c8ab8(2B)"] {
            assert!(bp_texts.contains(expected), "临时断点结果缺少 {expected}: {bp_texts}");
        }

        // 3. 单步（step）。
        rt.click("debug-step");
        let (step_req, step_opts) = recv_debug_takeover_with_options(&rx, "step", "dbg-1", 2);
        assert_eq!(step_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: step_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "step".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"step","beforePc":"0x403c8ab8","afterPc":"0x403c8abb","pc":"0x403c8abb",
                        "stopId":"stop-3","stopReason":"step","temporaryBreakpoints":1
                    }"#).expect("step json")),
                },
            );
        });
        rt.frame(0.0);
        let step_texts = element_texts(&rt).join(" | ");
        for expected in ["单步完成 · PC 0x403c8ab8 -> 0x403c8abb · stop-3"] {
            assert!(step_texts.contains(expected), "单步结果缺少 {expected}: {step_texts}");
        }

        // 4. 运行至断点（run_to_breakpoint，带 waitTimeoutMs）。
        rt.update(|s, _| {
            let key = crate::debug_takeover::DebugTakeoverKey::new(
                "dbg-1",
                2,
                Some("handoff-dbg-1-g2-1".into()),
            );
            s.debug_takeover.bp_draft_mut(&key).wait_timeout_ms = TextEdit::new("1500");
        });
        rt.frame(0.0);
        rt.click("debug-run-to-bp");
        let (run_req, run_opts) =
            recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-1", 2);
        assert_eq!(run_opts.address.as_deref(), Some("0x403c8ab8"));
        assert_eq!(run_opts.length, Some(2));
        assert_eq!(run_opts.wait_timeout_ms, Some(1500));
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: run_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "run_to_breakpoint".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"run_to_breakpoint","pc":"0x403c8ab8","stopId":"stop-4","stopReason":"breakpoint_hit",
                        "reachedTarget":true,
                        "hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
                        "target":{"handle":"tbp-1","address":"0x403c8ab8","length":2},
                        "temporaryBreakpoints":1
                    }"#).expect("run json")),
                },
            );
        });
        rt.frame(0.0);
        let run_texts = element_texts(&rt).join(" | ");
        assert!(run_texts.contains("已命中目标断点 · PC 0x403c8ab8 · stop-4 · tbp-1@0x403c8ab8（临时）"), "run_texts={run_texts}");

        // 5. 显式交还（release）：渲染结构化交接摘要 + 原任务未通知/图片未上传提示 + 一键复制 + 保持 halted 不自动恢复。
        rt.click("debug-release");
        let (release_req, release_opts) = recv_debug_takeover_with_options(&rx, "release", "dbg-1", 2);
        assert_eq!(release_opts.handoff_id.as_deref(), Some("handoff-dbg-1-g2-1"));
        assert_eq!(release_opts.measurement_point.as_deref(), Some("TP12 / UART_TX"));
        assert_eq!(release_opts.measurement_intent.as_deref(), Some("核对初始化波特率寄存器"));
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: release_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-1",
                        "handoff":{
                            "handoffId":"handoff-dbg-1-g2-1","sessionId":"dbg-1","generation":2,"stopId":"stop-4",
                            "cpu":{"state":"halted","halted":true,"source":"openocd"},
                            "cpuState":"halted","pc":"0x403c8ab8",
                            "historicalPc":{"pc":"0x403c8000","stale":true,"source":"recorded","superseded":true,"reason":"previous-last-known-pc"},
                            "stopReason":"breakpoint_hit",
                            "hit":{"reason":"breakpoint_hit","handle":"tbp-1","address":"0x403c8ab8","temporary":true},
                            "breakpointDiff":{
                                "temporaryAdded":[{"handle":"tbp-1","address":"0x403c8ab8","length":2,"temporary":true}],
                                "temporaryRemoved":[{"handle":"tbp-1","address":"0x403c8ab8","length":2,"temporary":true}],
                                "originalPreserved":[{"handle":"bp-1","address":"0x403c8000","length":4}],
                                "remainingTemporary":[],
                                "changed":true,"preservedOriginal":true,
                                "counts":{"added":1,"removed":1,"preserved":1,"remainingTemporary":0}
                            },
                            "measurement":{"point":"TP12 / UART_TX","intent":"核对初始化波特率寄存器"},
                            "agentTaskNotified":false,"imageUploaded":false,
                            "delivery":{
                                "agentTaskNotified":false,"imageUploaded":false,
                                "manualPasteBackRequired":true,"manualContinuationRequired":true,
                                "message":"Host 无原 Agent 任务通知与图片上传能力：原 Agent 任务未通知、图片未上传；请人工将本交接摘要与图片贴回原聊天并手动续接原任务。"
                            },
                            "readback":{"ok":true,"source":"openocd","state":"halted","pc":"0x403c8ab8"}
                        },
                        "observation":{
                            "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                            "state":"open","generation":2,
                            "cpu":{"state":"halted","halted":true,"source":"openocd","stale":false},
                            "cpuHalted":true,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                            "takeover":null
                        }
                    }"#).expect("release json")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(rx.try_recv().is_err(), "交还后不得自动发起 resume 或其他请求");
        let handoff_texts = element_texts(&rt).join(" | ");
        for expected in [
            "只读",
            "CPU 已暂停",
            "交接摘要",
            "handoff-dbg-1-g2-1",
            "CPU 保持 halted · 未自动恢复",
            "原任务未通知 / 图片未上传，请手动贴回原聊天续接",
            "dbg-1 · 代次 2 · stopId stop-4",
            "当前 PC 0x403c8ab8",
            "历史 PC（旧）",
            "0x403c8000（旧 · 已被本次读回替代）",
            "breakpoint_hit · 命中 tbp-1@0x403c8ab8（临时断点）",
            "新增 1 · 已清 1 · 残留临时 0 · 原断点保留 1",
            "bp-1@0x403c8000(4B)",
            "测点：TP12 / UART_TX · 测量意图：核对初始化波特率寄存器",
            "复制交接摘要",
        ] {
            assert!(handoff_texts.contains(expected), "交接摘要缺少 {expected}: {handoff_texts}");
        }
        for absent in ["已接管", "控制方 Human", "交还 Agent", "暂停 CPU", "恢复运行"] {
            assert!(!handoff_texts.contains(absent), "交还后只读态不得出现 {absent}: {handoff_texts}");
        }

        // 一键复制结构化交接摘要并核验剪贴板内容。
        rt.click("debug-handoff-copy");
        rt.frame(0.0);
        assert!(element_texts(&rt).join(" | ").contains("已复制交接摘要"));
        let copied: String = clipboard
            .text()
            .map(|value| (*value).clone())
            .unwrap_or_default();
        for expected in [
            "handoffId: handoff-dbg-1-g2-1",
            "sessionId: dbg-1 | generation: 2 | stopId: stop-4",
            "CPU: halted（已暂停，未自动恢复）",
            "当前 PC: 0x403c8ab8",
            "历史 PC（旧）: 0x403c8000（旧 · 已被本次读回替代）",
            "停止原因: breakpoint_hit · 命中 tbp-1@0x403c8ab8（临时断点）",
            "新增 1 · 已清 1 · 残留临时 0 · 原断点保留 1",
            "测点: TP12 / UART_TX",
            "测量意图: 核对初始化波特率寄存器",
            "原任务未通知 / 图片未上传，请手动贴回原聊天续接",
        ] {
            assert!(copied.contains(expected), "复制文本缺少 {expected}:\n{copied}");
        }

        // 收起交接摘要为纯本地动作，零请求。
        rt.click("debug-handoff-dismiss");
        rt.frame(0.0);
        assert!(!element_texts(&rt).join(" | ").contains("handoff-dbg-1-g2-1"));
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn debug_takeover_pr2_handoff_stale_historical_pc_without_fresh_pc_never_masquerades() {
        let mut session = debug_session_info("dbg-1");
        let debug = session.debug.as_mut().unwrap();
        debug.generation = 2;
        debug.takeover = Some(debug_takeover_info(2));
        let mut s = debug_host_state(session);
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let clipboard = rune::clipboard::memory();
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.use_clipboard(&clipboard);
        rt.frame(0.0);
        rt.frame(0.0);

        rt.click("debug-release");
        let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: release_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-9",
                        "handoff":{
                            "handoffId":"handoff-dbg-1-g2-9","sessionId":"dbg-1","generation":2,"stopId":null,
                            "cpu":{"state":"halted","halted":true,"source":"recorded","stale":true,"reason":"link-offline"},
                            "cpuState":"halted","pc":null,
                            "historicalPc":{"pc":"0x403c8000","stale":true,"source":"recorded","superseded":false,"reason":"no-fresh-pc-readback"},
                            "stopReason":"halted",
                            "breakpointDiff":{"temporaryAdded":[],"temporaryRemoved":[],"originalPreserved":[],"remainingTemporary":[],"counts":{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}},
                            "measurement":{"point":null,"intent":null},
                            "agentTaskNotified":false,"imageUploaded":false,
                            "delivery":{"agentTaskNotified":false,"imageUploaded":false,"manualPasteBackRequired":true,"manualContinuationRequired":true},
                            "readback":{"ok":false,"source":"recorded","state":"halted","pc":null,"reason":"link-offline"}
                        },
                        "observation":{
                            "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                            "state":"open","generation":2,
                            "cpu":{"state":"halted","halted":true,"source":"recorded","stale":true},
                            "cpuHalted":false,"link":{"state":"offline"},"stale":true,"occupancy":"busy","agent":"agent-alpha",
                            "takeover":null
                        }
                    }"#).expect("offline release json")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let texts = element_texts(&rt).join(" | ");
        for expected in [
            "已交还 · CPU 状态未确认 · 未自动恢复",
            "CPU 未知 · 陈旧（link-offline）",
            "当前 PC 无（本次未读回：link-offline）",
            "历史 PC（旧）",
            "0x403c8000（旧 · 仅历史记录，非本次读回）",
            "原任务未通知 / 图片未上传，请手动贴回原聊天续接",
        ] {
            assert!(texts.contains(expected), "历史 PC 标旧渲染缺少 {expected}: {texts}");
        }
        assert!(
            !texts.contains("CPU 保持 halted"),
            "离线/陈旧交还时顶部绝不得宣称 CPU 保持 halted: {texts}"
        );
        let t = tokens::dark();
        let status_chip = rt
            .elements()
            .into_iter()
            .find(|e| !e.exiting && e.key.as_deref() == Some("debug-handoff-status"))
            .expect("handoff status badge");
        assert_eq!(status_chip.fill, t.bg3, "未确认 CPU 状态顶部标签应使用中性配色");
        assert!(
            !texts.contains("当前 PC 0x403c8000"),
            "绝不能把历史 PC 冒充为当前 PC: {texts}"
        );
        rt.click("debug-handoff-copy");
        let copied: String = clipboard
            .text()
            .map(|value| (*value).clone())
            .unwrap_or_default();
        assert!(copied.contains("当前 PC: 无（本次未读回：link-offline）"), "copied={copied}");
        assert!(copied.contains("历史 PC（旧）: 0x403c8000（旧 · 仅历史记录，非本次读回）"), "copied={copied}");
        assert!(!copied.contains("当前 PC: 0x403c8000"), "copied={copied}");
    }

    #[test]
    fn debug_takeover_pr2_handoff_unknown_or_readback_failed_never_claims_halted() {
        let cases = [
            (
                "unknown-cpu",
                r#"{
                    "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-u1",
                    "handoff":{
                        "handoffId":"handoff-dbg-1-g2-u1","sessionId":"dbg-1","generation":2,"stopId":null,
                        "cpu":{"state":"unknown","halted":false,"source":"openocd","stale":false},
                        "cpuState":"unknown","pc":null,
                        "breakpointDiff":{"counts":{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}},
                        "measurement":{"point":null,"intent":null},
                        "agentTaskNotified":false,"imageUploaded":false,
                        "delivery":{"agentTaskNotified":false,"imageUploaded":false,"manualPasteBackRequired":true,"manualContinuationRequired":true},
                        "readback":{"ok":true,"source":"openocd","state":"unknown","pc":null}
                    },
                    "observation":{
                        "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                        "state":"open","generation":2,
                        "cpu":{"state":"unknown","halted":false,"source":"openocd","stale":false},
                        "cpuHalted":false,"link":{"state":"online"},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                        "takeover":null
                    }
                }"#,
            ),
            (
                "readback-failed",
                r#"{
                    "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-r1",
                    "handoff":{
                        "handoffId":"handoff-dbg-1-g2-r1","sessionId":"dbg-1","generation":2,"stopId":null,
                        "cpu":{"state":"halted","halted":true,"source":"recorded","stale":false},
                        "cpuState":"halted","pc":null,
                        "breakpointDiff":{"counts":{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}},
                        "measurement":{"point":null,"intent":null},
                        "agentTaskNotified":false,"imageUploaded":false,
                        "delivery":{"agentTaskNotified":false,"imageUploaded":false,"manualPasteBackRequired":true,"manualContinuationRequired":true},
                        "readback":{"ok":false,"source":"recorded","state":"halted","pc":null,"reason":"state-read-failed"}
                    },
                    "observation":{
                        "sessionId":"dbg-1","projectKey":"demo","deviceRef":"esp32s3:AA","probeRef":"usb-jtag:AA",
                        "state":"open","generation":2,
                        "cpu":{"state":"unknown","halted":false,"source":"recorded","stale":true},
                        "cpuHalted":false,"link":{"state":"online"},"stale":true,"occupancy":"busy","agent":"agent-alpha",
                        "takeover":null
                    }
                }"#,
            ),
        ];

        let t = tokens::dark();
        for (name, payload) in cases {
            let mut session = debug_session_info("dbg-1");
            let debug = session.debug.as_mut().unwrap();
            debug.generation = 2;
            debug.takeover = Some(debug_takeover_info(2));
            let mut s = debug_host_state(session);
            let (tx, rx) = std::sync::mpsc::sync_channel(8);
            s.host_cmd = Some(tx);
            let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
            rt.frame(0.0);
            rt.frame(0.0);

            rt.click("debug-release");
            let release_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
            let reply = host_source::parse_json(payload).expect("release json");
            rt.update(move |s, _| {
                crate::host_adapter::apply_host_event(
                    s,
                    crate::host_source::HostEvent::DebugTakeover {
                        request_id: release_req,
                        session_id: "dbg-1".into(),
                        generation: 2,
                        op: "release".into(),
                        outcome: Ok(reply),
                    },
                );
            });
            rt.frame(0.0);
            rt.frame(0.0);
            let texts = element_texts(&rt).join(" | ");
            assert!(
                texts.contains("已交还 · CPU 状态未确认 · 未自动恢复"),
                "{name}: 顶部必须标未确认且保留未自动恢复: {texts}"
            );
            assert!(
                !texts.contains("CPU 保持 halted"),
                "{name}: 未确认状态不得宣称 CPU 保持 halted: {texts}"
            );
            let status_chip = rt
                .elements()
                .into_iter()
                .find(|e| !e.exiting && e.key.as_deref() == Some("debug-handoff-status"))
                .expect("handoff status badge");
            assert_eq!(status_chip.fill, t.bg3, "{name}: 顶部标签应使用中性配色");
            assert!(rx.try_recv().is_err(), "{name}: 交还后不得自动发请求");
        }
    }

    #[test]
    fn debug_takeover_pr2_offline_stale_and_cross_generation_and_failure_errors() {
        // 1. 离线/陈旧时单步、临时断点、运行至断点全部禁用且点击不发请求。
        let mut session = debug_session_info("dbg-1");
        let debug = session.debug.as_mut().unwrap();
        debug.generation = 2;
        debug.link_state = "offline".into();
        debug.cpu_state = "unknown".into();
        debug.cpu_halted = false;
        debug.cpu_stale = true;
        debug.stale = true;
        debug.takeover = Some(debug_takeover_info(2));
        let mut s = debug_host_state(session);
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(element_disabled(&rt, "debug-step"));
        assert!(element_disabled(&rt, "debug-bp-temp-set"));
        assert!(element_disabled(&rt, "debug-run-to-bp"));
        let _ = rt.try_click("debug-step");
        let _ = rt.try_click("debug-bp-temp-set");
        let _ = rt.try_click("debug-run-to-bp");
        assert!(rx.try_recv().is_err(), "离线/陈旧点击控制按钮不得发请求");

        // 2. 在线运行态：单步禁用，但运行至断点可用；Host 返回 timeout 与 stale_session 错误如实展示。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.link_state = "online".into();
            debug.cpu_state = "running".into();
            debug.cpu_halted = false;
            debug.cpu_stale = false;
            debug.stale = false;
            let key = crate::debug_takeover::DebugTakeoverKey::new("dbg-1", 2, None);
            s.debug_takeover.bp_draft_mut(&key).address = TextEdit::new("0x403c8ab8");
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(element_disabled(&rt, "debug-step"), "CPU 运行中单步不可用");
        assert!(!element_disabled(&rt, "debug-bp-temp-set"));
        assert!(!element_disabled(&rt, "debug-run-to-bp"));

        rt.click("debug-run-to-bp");
        let run_req = recv_debug_takeover(&rx, "run_to_breakpoint", "dbg-1", 2);
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: run_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "run_to_breakpoint".into(),
                    outcome: Err(crate::host_source::RpcFailure {
                        code: "timeout".into(),
                        message: "运行至断点超时".into(),
                        reason: "run-to-breakpoint-timeout".into(),
                        status: Some(200),
                        transport: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        assert!(
            element_texts(&rt)
                .join(" | ")
                .contains("timeout · run-to-breakpoint-timeout"),
            "超时错误必须可见"
        );

        // 3. release 失败（跨代/清理失败）展示错误且不伪造交接摘要；列表推进到 gen3 后旧回执不得污染新代次。
        rt.click("debug-release");
        let rel_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        rt.update(|s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: rel_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Err(crate::host_source::RpcFailure {
                        code: "stale_session".into(),
                        message: "代次已变化".into(),
                        reason: "takeover-stale".into(),
                        status: Some(200),
                        transport: false,
                    }),
                },
            );
        });
        rt.frame(0.0);
        let err_texts = element_texts(&rt).join(" | ");
        assert!(err_texts.contains("stale_session · takeover-stale"), "跨代错误必须展示: {err_texts}");
        assert!(!err_texts.contains("交接摘要"), "失败交还不得伪造交接摘要: {err_texts}");

        // 在途 gen2 release 被 gen3 刷新打断后，迟到的 gen2 成功回执不得把交接摘要挂到 gen3。
        rt.click("debug-release");
        let late_rel_req = recv_debug_takeover(&rx, "release", "dbg-1", 2);
        let mut gen3 = debug_session_info("dbg-1");
        gen3.debug.as_mut().unwrap().generation = 3;
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(s, crate::host_source::HostEvent::Sessions(vec![gen3.clone()]));
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: late_rel_req,
                    session_id: "dbg-1".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"release","takeoverActive":false,"handoffId":"handoff-dbg-1-g2-late",
                        "handoff":{"handoffId":"handoff-dbg-1-g2-late","sessionId":"dbg-1","generation":2,"cpu":{"state":"halted","halted":true},"breakpointDiff":{"counts":{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}
                    }"#).expect("late json")),
                },
            );
        });
        rt.frame(0.0);
        let gen3_texts = element_texts(&rt).join(" | ");
        assert!(gen3_texts.contains("代次 3"), "应显示 gen3: {gen3_texts}");
        assert!(!gen3_texts.contains("handoff-dbg-1-g2-late"), "旧代次交接摘要不得污染 gen3: {gen3_texts}");
    }


    #[test]
    fn debug_takeover_operations_chip_pending_settled_and_never_false_settled() {
        let fresh_settled = accepted_operations_info(
            "settled",
            Some(0),
            Some(true),
            Some(100.0),
            "host-accepted-operation-ledger",
        );

        // 接管时已有首笔操作在途：明确显示尚有已接受操作未结束，绝不显示已静稳。
        let mut pending_session = debug_session_info("dbg-1");
        let pending_debug = pending_session.debug.as_mut().unwrap();
        pending_debug.generation = 2;
        pending_debug.takeover = Some(host_source::DebugTakeoverInfo {
            accepted_operations: accepted_operations_info(
                "pending",
                Some(1),
                Some(false),
                Some(100.0),
                "host-accepted-operation-ledger",
            ),
            ..debug_takeover_info(2)
        });
        let (_rt, pending_texts) = render_debug_takeover_texts(pending_session);
        assert!(
            pending_texts.contains("尚有已接受操作未结束"),
            "pending chip missing: {pending_texts}"
        );
        assert!(!pending_texts.contains("已静稳"), "pending must not show settled: {pending_texts}");

        // 全部结算且有可核验证据 + 在线新鲜：显示已静稳。
        let mut settled_session = debug_session_info("dbg-1");
        let settled_debug = settled_session.debug.as_mut().unwrap();
        settled_debug.generation = 2;
        settled_debug.takeover = Some(host_source::DebugTakeoverInfo {
            accepted_operations: fresh_settled.clone(),
            ..debug_takeover_info(2)
        });
        let (mut rt, settled_texts) = render_debug_takeover_texts(settled_session);
        assert!(settled_texts.contains("已静稳"), "settled chip missing: {settled_texts}");
        assert!(!settled_texts.contains("尚有已接受操作未结束"), "settled must clear pending: {settled_texts}");

        // 离线：不得显示已静稳。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.link_state = "offline".into();
            debug.stale = true;
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let offline_texts = element_texts(&rt).join(" | ");
        assert!(!offline_texts.contains("已静稳"), "offline must not show settled: {offline_texts}");
        assert!(offline_texts.contains("操作状态未知"), "offline unknown chip: {offline_texts}");

        // 陈旧：不得显示已静稳。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.link_state = "online".into();
            debug.stale = true;
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let stale_texts = element_texts(&rt).join(" | ");
        assert!(!stale_texts.contains("已静稳"), "stale must not show settled: {stale_texts}");

        // CPU 陈旧：不得显示已静稳。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.stale = false;
            debug.cpu_stale = true;
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let cpu_stale_texts = element_texts(&rt).join(" | ");
        assert!(!cpu_stale_texts.contains("已静稳"), "cpu stale must not show settled: {cpu_stale_texts}");

        // 未知/证据缺失：字段为空、缺来源、缺观察时间或 pending 未知均不得显示已静稳。
        for missing in [
            accepted_operations_info("unknown", None, None, None, ""),
            accepted_operations_info("settled", Some(0), Some(true), Some(100.0), ""),
            accepted_operations_info("settled", Some(0), Some(true), None, "host-accepted-operation-ledger"),
            accepted_operations_info("settled", None, Some(true), Some(100.0), "host-accepted-operation-ledger"),
            accepted_operations_info("settled", Some(0), None, Some(100.0), "host-accepted-operation-ledger"),
            accepted_operations_info("unknown", Some(1), None, Some(100.0), "host-accepted-operation-ledger"),
        ] {
            rt.update(|s, _| {
                let debug = s.host_sessions[0].debug.as_mut().unwrap();
                debug.cpu_stale = false;
                debug.stale = false;
                debug.link_state = "online".into();
                debug.takeover = Some(host_source::DebugTakeoverInfo {
                    accepted_operations: missing.clone(),
                    ..debug_takeover_info(2)
                });
            });
            rt.frame(0.0);
            rt.frame(0.0);
            let unknown_texts = element_texts(&rt).join(" | ");
            assert!(!unknown_texts.contains("已静稳"), "missing evidence must not show settled: {unknown_texts}");
            assert!(unknown_texts.contains("操作状态未知"), "unknown chip missing: {unknown_texts}");
        }

        // 仅本地驱动传输确认：显示“传输已确认”，不得显示“已静稳”。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.cpu_stale = false;
            debug.stale = false;
            debug.link_state = "online".into();
            let mut transport_confirmed = fresh_settled.clone();
            transport_confirmed.evidence = Some("transport-confirmed".into());
            debug.takeover = Some(host_source::DebugTakeoverInfo {
                accepted_operations: transport_confirmed,
                ..debug_takeover_info(2)
            });
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let transport_texts = element_texts(&rt).join(" | ");
        assert!(
            transport_texts.contains("传输已确认"),
            "transport-confirmed chip missing: {transport_texts}"
        );
        assert!(
            !transport_texts.contains("已静稳"),
            "transport-confirmed must not claim device settled: {transport_texts}"
        );

        // 读取失败/Host 未确认：即使旧观测仍是 settled，也不得显示已静稳。
        rt.update(|s, _| {
            let debug = s.host_sessions[0].debug.as_mut().unwrap();
            debug.takeover = Some(host_source::DebugTakeoverInfo {
                accepted_operations: fresh_settled.clone(),
                ..debug_takeover_info(2)
            });
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::Error("读取失败".into()),
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let failed_texts = element_texts(&rt).join(" | ");
        assert!(!failed_texts.contains("已静稳"), "read failure must not show settled: {failed_texts}");
        assert!(failed_texts.contains("操作状态未知"), "read failure unknown chip: {failed_texts}");
    }

    fn debug_takeover_board(id: &str, generation: u64, handoff_id: &str) -> host_source::SessionInfo {
        let mut session = debug_session_info(id);
        session.path = format!("esp32s3:{id}");
        let debug = session.debug.as_mut().unwrap();
        debug.device_ref = format!("esp32s3:{id}");
        debug.generation = generation;
        debug.takeover = Some(host_source::DebugTakeoverInfo {
            active: true,
            actor: "human".into(),
            kind: "shell".into(),
            session_id: id.into(),
            generation,
            handoff_id: Some(handoff_id.into()),
            measurement_point: None,
            measurement_intent: None,
            acquired_at: 10.0,
            accepted_operations: host_source::AcceptedOperationsInfo::default(),
        });
        session
    }

    fn debug_multi_host_state(sessions: Vec<host_source::SessionInfo>, selected: &str) -> State {
        let mut s = crate::State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s.host_sessions = sessions;
        s.host_selected = Some(selected.into());
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s
    }

    fn paste_into(rt: &mut rune::Runtime<State>, key: &str, value: &str) {
        rt.click(key);
        rt.frame(0.0);
        rt.paste(value);
        rt.frame(0.0);
        rt.frame(0.0);
    }

    fn debug_acquire_json(session_id: &str, generation: u64, handoff_id: &str) -> host_source::Json {
        host_source::parse_json(&format!(r#"{{
            "action":"acquire","takeoverActive":true,"handoffId":"{handoff_id}",
            "measurement":{{"point":null,"intent":null}},
            "observation":{{
                "sessionId":"{session_id}","projectKey":"demo","deviceRef":"esp32s3:{session_id}","probeRef":"usb-jtag:AA",
                "state":"open","generation":{generation},
                "cpu":{{"state":"halted","halted":true,"source":"openocd","stale":false}},
                "cpuHalted":true,"link":{{"state":"online"}},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                "takeover":{{"active":true,"actor":"human","kind":"shell","sessionId":"{session_id}","generation":{generation},"handoffId":"{handoff_id}","measurement":{{"point":null,"intent":null}},"acquiredAt":10}}
            }}
        }}"#)).expect("acquire json")
    }

    fn debug_release_json(session_id: &str, generation: u64, handoff_id: &str) -> host_source::Json {
        host_source::parse_json(&format!(r#"{{
            "action":"release","takeoverActive":false,"handoffId":"{handoff_id}",
            "handoff":{{
                "handoffId":"{handoff_id}","sessionId":"{session_id}","generation":{generation},"stopId":"stop-{handoff_id}",
                "cpu":{{"state":"halted","halted":true,"source":"openocd"}},
                "cpuState":"halted","pc":"0x403c8ab8",
                "historicalPc":{{"pc":"0x403c8000","stale":true,"source":"recorded","superseded":true,"reason":"previous-last-known-pc"}},
                "stopReason":"breakpoint_hit",
                "hit":{{"reason":"breakpoint_hit","handle":"tbp-{session_id}","address":"0x403c8ab8","temporary":true}},
                "breakpointDiff":{{"temporaryAdded":[],"temporaryRemoved":[],"originalPreserved":[],"remainingTemporary":[],"changed":false,"preservedOriginal":true,"counts":{{"added":0,"removed":0,"preserved":0,"remainingTemporary":0}}}},
                "measurement":{{"point":"TP-{session_id}","intent":"INTENT-{session_id}"}},
                "agentTaskNotified":false,"imageUploaded":false,
                "delivery":{{"agentTaskNotified":false,"imageUploaded":false,"manualPasteBackRequired":true,"manualContinuationRequired":true,"message":"Host 无原 Agent 任务通知与图片上传能力"}},
                "readback":{{"ok":true,"source":"openocd","state":"halted","pc":"0x403c8ab8"}}
            }},
            "observation":{{
                "sessionId":"{session_id}","projectKey":"demo","deviceRef":"esp32s3:{session_id}","probeRef":"usb-jtag:AA",
                "state":"open","generation":{generation},
                "cpu":{{"state":"halted","halted":true,"source":"openocd","stale":false}},
                "cpuHalted":true,"link":{{"state":"online"}},"stale":false,"occupancy":"busy","agent":"agent-alpha",
                "takeover":null
            }}
        }}"#)).expect("release json")
    }

    fn debug_bp_result_json(handle: &str, address: &str, length: u64) -> host_source::Json {
        host_source::parse_json(&format!(r#"{{
            "action":"breakpoint_temp_set","handle":"{handle}","address":"{address}","length":{length},
            "temporary":true,"alreadySet":false,"temporaryBreakpoints":1,"originalBreakpoints":1
        }}"#)).expect("bp result json")
    }

    #[test]
    fn debug_takeover_dual_board_draft_isolation_offscreen() {
        let a = debug_takeover_board("dbg-a", 2, "handoff-dbg-a-g2-1");
        let b = debug_takeover_board("dbg-b", 2, "handoff-dbg-b-g2-1");
        let mut s = debug_multi_host_state(vec![a, b], "dbg-a");
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);

        paste_into(&mut rt, "debug-bp-address-input", "0x403C8AB8");
        paste_into(&mut rt, "debug-bp-timeout-input", "1500");
        rt.click("debug-bp-length-toggle");
        rt.frame(0.0);
        let a_texts = element_texts(&rt).join(" | ");
        assert!(a_texts.contains("2B"), "A 断点长度应切换为 2B: {a_texts}");

        // 切换目标到 B：A 的地址/长度/超时草稿不得沿用到 B。
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        let b_texts = element_texts(&rt).join(" | ");
        assert!(b_texts.contains("dbg-b"), "应切换到 B: {b_texts}");
        assert!(b_texts.contains("4B") && !b_texts.contains("2B"), "B 不得沿用 A 的断点长度草稿: {b_texts}");
        assert!(!b_texts.to_lowercase().contains("0x403c8ab8"), "B 不得显示 A 的地址草稿: {b_texts}");

        rt.click("debug-bp-temp-set");
        assert!(rx.try_recv().is_err(), "B 未填地址时不得沿用 A 的地址发请求");
        let b_err = element_texts(&rt).join(" | ");
        assert!(b_err.contains("breakpoint-address-invalid"), "B 空地址应本地拒绝: {b_err}");

        rt.click("debug-run-to-bp");
        let (b_run, b_run_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-b", 2);
        assert_eq!(b_run_opts.handoff_id.as_deref(), Some("handoff-dbg-b-g2-1"));
        assert_eq!(b_run_opts.address, None, "B 不得沿用 A 的地址");
        assert_eq!(b_run_opts.length, None, "B 不得沿用 A 的长度");
        assert_eq!(b_run_opts.wait_timeout_ms, None, "B 不得沿用 A 的超时");
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: b_run,
                    session_id: "dbg-b".into(),
                    generation: 2,
                    op: "run_to_breakpoint".into(),
                    outcome: Ok(debug_bp_result_json("tbp-b", "0x40001000", 4)),
                },
            );
        });

        // 切回 A：A 自己的草稿仍在（按会话/代次/接管 ID 隔离，而非全局共享）。
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("debug-run-to-bp");
        let (_a_run, a_run_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-a", 2);
        assert_eq!(a_run_opts.handoff_id.as_deref(), Some("handoff-dbg-a-g2-1"));
        assert_eq!(a_run_opts.address.as_deref(), Some("0x403c8ab8"), "A 地址草稿应保留");
        assert_eq!(a_run_opts.length, Some(2), "A 长度草稿应保留");
        assert_eq!(a_run_opts.wait_timeout_ms, Some(1500), "A 超时草稿应保留");
    }

    #[test]
    fn debug_takeover_dual_board_ledger_and_handoff_isolation_offscreen() {
        let a = debug_takeover_board("dbg-a", 2, "handoff-dbg-a-g2-1");
        let b = debug_takeover_board("dbg-b", 2, "handoff-dbg-b-g2-1");
        let mut s = debug_multi_host_state(vec![a, b], "dbg-a");
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        let clipboard = rune::clipboard::memory();
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.use_clipboard(&clipboard);
        rt.frame(0.0);
        rt.frame(0.0);

        // A 台账。
        paste_into(&mut rt, "debug-bp-address-input", "0x403C8AB8");
        rt.click("debug-bp-temp-set");
        let a_bp = recv_debug_takeover(&rx, "breakpoint_temp_set", "dbg-a", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_bp,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "breakpoint_temp_set".into(),
                    outcome: Ok(debug_bp_result_json("tbp-a", "0x403c8ab8", 4)),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(element_texts(&rt).join(" | ").contains("tbp-a@0x403c8ab8(4B)"));

        // B 台账与 A 独立。
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        paste_into(&mut rt, "debug-bp-address-input", "0x40001000");
        rt.click("debug-bp-temp-set");
        let b_bp = recv_debug_takeover(&rx, "breakpoint_temp_set", "dbg-b", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: b_bp,
                    session_id: "dbg-b".into(),
                    generation: 2,
                    op: "breakpoint_temp_set".into(),
                    outcome: Ok(debug_bp_result_json("tbp-b", "0x40001000", 4)),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let b_ledger_texts = element_texts(&rt).join(" | ");
        assert!(b_ledger_texts.contains("tbp-b@0x40001000(4B)"), "B 台账缺失: {b_ledger_texts}");
        assert!(!b_ledger_texts.contains("tbp-a@0x403c8ab8(4B)"), "B 不得显示 A 台账: {b_ledger_texts}");

        // 交替切回 A：A 台账仍在。
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        let a_ledger_texts = element_texts(&rt).join(" | ");
        assert!(a_ledger_texts.contains("tbp-a@0x403c8ab8(4B)"), "切回 A 后 A 台账丢失: {a_ledger_texts}");
        assert!(!a_ledger_texts.contains("tbp-b@0x40001000(4B)"), "A 不得显示 B 台账: {a_ledger_texts}");

        // 切到 B 打开台账后切回 A，再交还 B：A 台账与 B 未复制摘要分开保存、互不覆盖。
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("debug-release");
        let b_release = recv_debug_takeover(&rx, "release", "dbg-b", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: b_release,
                    session_id: "dbg-b".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(debug_release_json("dbg-b", 2, "handoff-dbg-b-g2-1")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let b_handoff_texts = element_texts(&rt).join(" | ");
        assert!(b_handoff_texts.contains("handoff-dbg-b-g2-1"), "B 交接摘要缺失: {b_handoff_texts}");

        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        let a_with_b_handoff = element_texts(&rt).join(" | ");
        assert!(
            a_with_b_handoff.contains("tbp-a@0x403c8ab8(4B)"),
            "B 交还后 A 台账不得被覆盖: {a_with_b_handoff}"
        );
        assert!(!a_with_b_handoff.contains("handoff-dbg-b-g2-1"), "A 视图不得显示 B 摘要: {a_with_b_handoff}");
        rt.click("debug-release");
        let a_release = recv_debug_takeover(&rx, "release", "dbg-a", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_release,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(debug_release_json("dbg-a", 2, "handoff-dbg-a-g2-1")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);

        // 两板摘要各自可复制、不串；复制状态与收起只作用于选中摘要。
        assert!(element_texts(&rt).join(" | ").contains("handoff-dbg-a-g2-1"));
        rt.click("debug-handoff-copy");
        rt.frame(0.0);
        let copied_a: String = clipboard.text().map(|value| (*value).clone()).unwrap_or_default();
        assert!(copied_a.contains("handoff-dbg-a-g2-1"), "A 复制内容缺失: {copied_a}");
        assert!(!copied_a.contains("handoff-dbg-b-g2-1"), "A 复制内容混入 B: {copied_a}");
        assert!(element_texts(&rt).join(" | ").contains("已复制交接摘要"));

        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        let b_after_a_copy = element_texts(&rt).join(" | ");
        assert!(b_after_a_copy.contains("handoff-dbg-b-g2-1"), "B 摘要应保留: {b_after_a_copy}");
        assert!(!b_after_a_copy.contains("已复制交接摘要"), "A 的复制状态不得串到 B: {b_after_a_copy}");
        rt.click("debug-handoff-copy");
        rt.frame(0.0);
        let copied_b: String = clipboard.text().map(|value| (*value).clone()).unwrap_or_default();
        assert!(copied_b.contains("handoff-dbg-b-g2-1"), "B 复制内容缺失: {copied_b}");
        assert!(!copied_b.contains("handoff-dbg-a-g2-1"), "B 复制内容混入 A: {copied_b}");

        // 收起 B 只移除 B，A 摘要仍在。
        rt.click("debug-handoff-dismiss");
        rt.frame(0.0);
        assert!(!element_texts(&rt).join(" | ").contains("handoff-dbg-b-g2-1"));
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(element_texts(&rt).join(" | ").contains("handoff-dbg-a-g2-1"), "收起 B 不得移除 A 摘要");
        assert!(rx.try_recv().is_err(), "复制与收起不得发 Host 请求");
    }

    #[test]
    fn debug_takeover_dual_board_new_round_and_stale_receipt_isolation_offscreen() {
        let a = debug_takeover_board("dbg-a", 2, "handoff-dbg-a-g2-1");
        let b = debug_takeover_board("dbg-b", 2, "handoff-dbg-b-g2-1");
        let b_refresh = b.clone();
        let mut s = debug_multi_host_state(vec![a, b], "dbg-a");
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        let mut rt = rune::Runtime::new(s, view, (1280.0, 820.0), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.frame(0.0);

        // B 预置台账与草稿，验证 A 新一轮/代次变化不影响 B。
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        paste_into(&mut rt, "debug-bp-address-input", "0x40002000");
        rt.click("debug-bp-temp-set");
        let b_bp = recv_debug_takeover(&rx, "breakpoint_temp_set", "dbg-b", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: b_bp,
                    session_id: "dbg-b".into(),
                    generation: 2,
                    op: "breakpoint_temp_set".into(),
                    outcome: Ok(debug_bp_result_json("tbp-b", "0x40002000", 4)),
                },
            );
        });
        rt.frame(0.0);

        // A 第一轮：填写草稿后交还。
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        paste_into(&mut rt, "debug-bp-address-input", "0x403C8AB8");
        paste_into(&mut rt, "debug-bp-timeout-input", "1550");
        rt.click("debug-bp-length-toggle");
        rt.frame(0.0);
        rt.click("debug-release");
        let _a_release = recv_debug_takeover(&rx, "release", "dbg-a", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: _a_release,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "release".into(),
                    outcome: Ok(debug_release_json("dbg-a", 2, "handoff-dbg-a-g2-1")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(element_texts(&rt).join(" | ").contains("handoff-dbg-a-g2-1"));

        // 同板同代次新一轮接管（新接管 ID）：不得沿用上一轮断点草稿。
        rt.click("debug-takeover-open");
        rt.frame(0.0);
        rt.click("debug-confirm-submit");
        let a_acquire = recv_debug_takeover(&rx, "acquire", "dbg-a", 2);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_acquire,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "acquire".into(),
                    outcome: Ok(debug_acquire_json("dbg-a", 2, "handoff-dbg-a-g2-2")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let round2_texts = element_texts(&rt).join(" | ");
        assert!(round2_texts.contains("handoff-dbg-a-g2-2"), "应显示新一轮接管 ID: {round2_texts}");
        assert!(round2_texts.contains("4B") && !round2_texts.contains("2B"), "新一轮不沿用旧长度稿: {round2_texts}");
        rt.click("debug-bp-temp-set");
        assert!(rx.try_recv().is_err(), "新一轮空地址不得沿用上一轮地址发请求");
        assert!(
            element_texts(&rt).join(" | ").contains("breakpoint-address-invalid"),
            "新一轮空地址应本地拒绝"
        );
        rt.click("debug-run-to-bp");
        let (a_run, a_run_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-a", 2);
        assert_eq!(a_run_opts.handoff_id.as_deref(), Some("handoff-dbg-a-g2-2"));
        assert_eq!(a_run_opts.address, None, "新一轮不得沿用旧地址");
        assert_eq!(a_run_opts.length, None, "新一轮不得沿用旧长度");
        assert_eq!(a_run_opts.wait_timeout_ms, None, "新一轮不得沿用旧超时");
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_run,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "run_to_breakpoint".into(),
                    outcome: Ok(debug_bp_result_json("tbp-a-r2", "0x403c8ab8", 4)),
                },
            );
        });
        rt.frame(0.0);

        // 切到 B：B 草稿和台账仍在。
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        let b_texts = element_texts(&rt).join(" | ");
        assert!(b_texts.contains("tbp-b@0x40002000(4B)"), "B 台账应保留: {b_texts}");
        rt.click("debug-run-to-bp");
        let (_b_run2, b_run2_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-b", 2);
        assert_eq!(b_run2_opts.handoff_id.as_deref(), Some("handoff-dbg-b-g2-1"));
        assert_eq!(b_run2_opts.address.as_deref(), Some("0x40002000"), "B 地址草稿应保留");
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: _b_run2,
                    session_id: "dbg-b".into(),
                    generation: 2,
                    op: "run_to_breakpoint".into(),
                    outcome: Ok(debug_bp_result_json("tbp-b", "0x40002000", 4)),
                },
            );
        });
        rt.frame(0.0);

        // A 发起单步请求后切到 B，迟到回执只能落到 A 自己的台账，不得污染 B。
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        rt.click("debug-step");
        let a_step = recv_debug_takeover(&rx, "step", "dbg-a", 2);
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_step,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "step".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"step","beforePc":"0x403c8ab8","afterPc":"0x403c8abb","pc":"0x403c8abb",
                        "stopId":"stop-a-9","stopReason":"step","temporaryBreakpoints":1
                    }"#).expect("step result")),
                },
            );
        });
        rt.frame(0.0);
        let b_after_a_step = element_texts(&rt).join(" | ");
        assert!(!b_after_a_step.contains("stop-a-9"), "A 迟到回执不得污染 B: {b_after_a_step}");
        assert!(b_after_a_step.contains("tbp-b@0x40002000(4B)"), "B 台账不得被 A 回执覆盖: {b_after_a_step}");
        rt.click("host-debug-session-dbg-a");
        rt.frame(0.0);
        rt.frame(0.0);
        assert!(
            element_texts(&rt).join(" | ").contains("stop-a-9"),
            "A 自己的回执应落入 A 视图"
        );

        // A 再发一个在途单步，随后代次推进到 3；旧代次迟到回执不得污染 A 新代次或 B。
        rt.click("debug-step");
        let a_late = recv_debug_takeover(&rx, "step", "dbg-a", 2);
        let a3 = debug_takeover_board("dbg-a", 3, "handoff-dbg-a-g3-1");
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::Sessions(vec![a3.clone(), b_refresh.clone()]),
            );
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_late,
                    session_id: "dbg-a".into(),
                    generation: 2,
                    op: "step".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"step","beforePc":"0x403c8abc","afterPc":"0x403c8abd","pc":"0x403c8abd",
                        "stopId":"stop-a-late","stopReason":"step","temporaryBreakpoints":1
                    }"#).expect("late step result")),
                },
            );
        });
        rt.frame(0.0);
        rt.frame(0.0);
        let gen3_texts = element_texts(&rt).join(" | ");
        assert!(gen3_texts.contains("代次 3"), "A 应显示新代次: {gen3_texts}");
        assert!(gen3_texts.contains("handoff-dbg-a-g3-1"), "A 应显示新代次接管 ID: {gen3_texts}");
        assert!(!gen3_texts.contains("stop-a-late"), "旧代次迟到回执不得污染新代次: {gen3_texts}");
        assert!(gen3_texts.contains("4B") && !gen3_texts.contains("2B"), "新代次不得沿用旧长度草稿: {gen3_texts}");
        rt.click("debug-run-to-bp");
        let (a_gen3_run, a_gen3_run_opts) =
            recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-a", 3);
        assert_eq!(a_gen3_run_opts.handoff_id.as_deref(), Some("handoff-dbg-a-g3-1"));
        assert_eq!(a_gen3_run_opts.address, None, "新代次不得沿用旧地址草稿");
        assert_eq!(a_gen3_run_opts.length, None, "新代次不得沿用旧长度草稿");
        assert_eq!(a_gen3_run_opts.wait_timeout_ms, None, "新代次不得沿用旧超时草稿");
        rt.update(move |s, _| {
            crate::host_adapter::apply_host_event(
                s,
                crate::host_source::HostEvent::DebugTakeover {
                    request_id: a_gen3_run,
                    session_id: "dbg-a".into(),
                    generation: 3,
                    op: "run_to_breakpoint".into(),
                    outcome: Ok(host_source::parse_json(r#"{
                        "action":"run_to_breakpoint","pc":"0x403c8ab8","stopId":"stop-a-g3",
                        "stopReason":"breakpoint_hit","temporaryBreakpoints":1
                    }"#).expect("gen3 run result")),
                },
            );
        });
        rt.frame(0.0);
        rt.click("host-debug-session-dbg-b");
        rt.frame(0.0);
        rt.frame(0.0);
        let b_after_gen_change = element_texts(&rt).join(" | ");
        assert!(b_after_gen_change.contains("tbp-b@0x40002000(4B)"), "A 代次变化不得清除 B 台账: {b_after_gen_change}");
        rt.click("debug-run-to-bp");
        let (_b_run3, b_run3_opts) = recv_debug_takeover_with_options(&rx, "run_to_breakpoint", "dbg-b", 2);
        assert_eq!(b_run3_opts.address.as_deref(), Some("0x40002000"), "A 代次变化不得清除 B 草稿");
    }

}
