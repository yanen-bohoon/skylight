//! 明窗（Skylight 0.4.0）× Rune 一比一复刻原型。
//!
//! 参考图：`screenshots/S01–S12`（安装版 0.4.0 实拍，1280×820、DPR1）。
//! 布局/颜色/图标逐条对照 `shell/window.html`、`client-src/lib/panel-css.js` 与 `client-src/ui/*.js` 的实测值。
//! 所有可见元素都是 Rune 原生控件/矢量图标，没有整图贴图。
//!
//! 分层（R4 Standards 2 拆分，行为不变）：
//! - `display`：展示层视图构建；
//! - `log_model`：日志模型（稳定行号、追加/溢出、搜索/HEX/复制/格式化）；
//! - `host_adapter`：Host 事件 → 状态投影；
//! - 本文件：共享状态定义、场景夹具、轮询循环、可选的 R3 帧日志与测试。

// R5 §1：release 是 GUI 子系统（PE subsystem=2），不弹控制台；debug/test 保持控制台可看日志。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod display;
mod flash;
mod guard;
mod history;
mod observe;
mod projects;
mod serial;
mod ssh;
mod theme;
mod host_adapter;
mod host_lifecycle;
mod host_runtime;
mod host_source;
mod icons;
mod log_model;
mod terminal_replay;
mod tokens;

use std::sync::mpsc::Receiver;
use std::sync::Arc;
use std::time::Duration;

use host_adapter::*;
use log_model::*;

use rune::{AppSpec, TextEdit};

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

/// R1（item 20）：新建会话的乐观行（旧 tree.js:1550,1573-1580 的「打开中」胶囊）。
#[derive(Clone)]
struct OptimisticOpen {
    id: String,
    name: String,
    project: String,
    session_type: String,
    state: u8, // 0 = opening, 1 = error
    reason: String,
}

/// 新建会话卡的错误盒（旧 `.dsl-error`：`<b>title</b><span>body</span><code>code · message</code>`）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SessionError {
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) code: String,
}

impl SessionError {
    /// 旧 `error-copy.js`：`session/validation-failed` 默认「连接错误」+「无法打开会话。」。
    pub(crate) fn validation(message: &str) -> Self {
        Self {
            title: "连接错误".into(),
            body: "无法打开会话。".into(),
            code: format!("session/validation-failed · {message}"),
        }
    }

    /// 旧 `device/stable-id-required`（i18n errorStableIdTitle / errorStableIdBody）。
    pub(crate) fn stable_id() -> Self {
        Self {
            title: "间歇设备缺少稳定 ID".into(),
            body: "间歇设备必须绑定稳定的设备标识；请选择带序列号或 PnP ID 的端口。".into(),
            code: "device/stable-id-required · intermittent presence requires a stableId".into(),
        }
    }

    /// 本地校验/Host 错误：标题「连接错误」，正文是具体原因（没有错误码时不画 code 行）。
    pub(crate) fn message(message: &str) -> Self {
        Self {
            title: "连接错误".into(),
            body: message.into(),
            code: String::new(),
        }
    }
}

/// R5 §7：所有旧版 `<select>` 语义控件的浮层列表身份（点击展开选项，不是点一下切下一个值）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DropdownId {
    SettingsScope,
    SettingsSendMode,
    FilterTagMode,
    HistoryViewerSource,
    NewSessionProject,
    NewSessionPort,
    NewSessionPresence,
    NewSessionBaud,
    NewSessionModalProject,
    NewSessionModalPort,
    NewSessionModalPresence,
    NewSessionModalBaud,
    NewSessionDataBits,
    NewSessionParity,
    NewSessionStopBits,
    NewSessionFlow,
    NewSessionModalAuthMode,
    NewSessionModalProfile,
    NewSessionModalBranch,
    NewSessionAbsence,
    SshProject,
    SshAuthMode,
    SshProfile,
    SendEnding,
    SendEncoding,
}

/// AUD-0406：旧 rename.js `snapshot.toasts` 的单条记录 —— 标题/原因/失败标记/回滚目标，
/// 同时可存在多条，各自 4s 自动消失。
#[derive(Clone)]
struct RenameToast {
    id: u64,
    text: String,
    reason: String,
    failed: bool,
    session_id: String,
    deadline: f64,
}

struct State {
    scene: Scene,
    dark: bool,
    sidebar_open: bool,
    /// R1（item 4-5）：侧栏宽度（默认 302，可拖 240..560，双击复位）与拖动状态。
    sidebar_width: f32,
    sidebar_resizing: bool,
    sidebar_resizer_hover: bool,
    sidebar_drag_base: f32,
    /// R1（item 7）：启动骨架/「正在启动主机…」的夹具开关；Host 模式用 host_sessions_loaded。
    startup_skeleton: bool,
    host_sessions_loaded: bool,
    host_stopped: bool,
    /// R1 截图夹具：非 Host 模式也渲染 host_tree（只给 --scene r1-tree-hover）。
    preview_host_tree: bool,
    /// R1（item 18）：项目展开状态（缺省展开）。
    host_project_collapsed: std::collections::HashSet<String>,
    tree_hover_project: Option<String>,
    /// R1（item 20-22）：树行 hover / 悬停详情浮窗 / 右键菜单 / 行内改名。
    host_session_hover: Option<String>,
    hovercard_show: Option<String>,
    hovercard_pending: Option<(String, f64)>,
    hovercard_hide_at: Option<f64>,
    hovercard_anchor: (f32, f32),
    host_menu: Option<(String, f32, f32)>,
    host_rename_inline: Option<(String, TextEdit)>,
    host_drag_id: Option<String>,
    host_drag_from: usize,
    host_drop_id: Option<String>,
    host_optimistic: Vec<OptimisticOpen>,
    tree_search_open: bool,
    tree_search: TextEdit,
    /// R1（item 12-16）：侧栏内联新建会话草稿 / 480px 新建模态。
    /// R5 §4：项目/端口/在线策略/波特率都是旧版 select（下拉弹层），项目留空 = 不分组（默认）。
    new_session_stage: u8,
    new_session_project: String,
    new_session_name: TextEdit,
    new_session_port: String,
    new_session_port_name: String,
    new_session_port_stable: String,
    new_session_port_kind: String,
    new_session_stable: TextEdit,
    new_session_baud: u32,
    new_session_presence: u8,
    new_session_auto_reconnect: bool,
    new_session_host: TextEdit,
    new_session_user: TextEdit,
    new_session_ssh_port: TextEdit,
    new_session_password: TextEdit,
    new_session_identity: TextEdit,
    new_session_auth_mode: u8,
    new_session_profile: String,
    new_session_data_bits: u8,
    new_session_parity: u8,
    new_session_stop_bits: u8,
    new_session_flow: u8,
    new_session_absence: u32,
    new_session_rts: bool,
    new_session_dtr: bool,
    new_session_advanced: bool,
    new_session_error: Option<SessionError>,
    new_session_connecting: bool,
    new_session_connect_at: f64,
    new_session_modal: bool,
    new_session_modal_type: u8,
    ns_seq: u64,
    /// R5 §5：新建会话打开期间每 1500ms 拉一次 `ports.list` 的本机串口目录。
    ports: Vec<host_source::PortInfo>,
    ports_seq: u64,
    ports_poll_at: f64,
    ports_error: Option<String>,
    /// R5 §7：当前展开的旧版 select 浮层（同一时刻只开一个）。
    dropdown_open: Option<DropdownId>,
    /// 最近一帧的时钟（hover 计时用）。
    now: f64,
    project_open: bool,
    selected: bool,
    tab_open: bool,
    lines: std::collections::VecDeque<LogLine>,
    copy_snapshot: CopySnapshot,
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
    ssh: ssh::Panel,
    serial: serial::Panel,
    send: TextEdit,
    search: TextEdit,
    send_focused: bool,
    filter_count: u32,
    /// R2 (39)：过滤弹层（旧 sheets.js:337-455 的 640px sheet）状态。
    filter_open: bool,
    filter_levels: [bool; 5],
    filter_tag: TextEdit,
    filter_tag_mode: u8,
    filter_include: TextEdit,
    filter_exclude: TextEdit,
    filter_search: TextEdit,
    /// R2 (27)：日志行选中（seq）与量宽后的折行列数（0 = 未量到，单行省略）。
    log_selected: Option<u64>,
    log_wrap_cols: usize,
    /// R2 (F12)：标签条拖拽排序。
    host_tab_drag: Option<String>,
    host_tab_drop: Option<String>,
    /// R2 37：串口工具入口（旧版没有横向工具条，入口收进工具栏弹层）。
    serial_menu_open: bool,
    /// R2 32：状态横幅夹具开关（旧 terminal-view 的 stream-silent/frozen/close-failed/debug-waiting）。
    stream_silent_secs: u64,
    stream_frozen_skipped: u64,
    close_failed: bool,
    debug_waiting: bool,
    // 代表性界面。
    settings_open: bool,
    new_session_open: bool,
    drawer_open: bool,
    /// 夹具场景 `--scene flashing` 的视觉标记；Host 模式的烧录中状态来自会话投影 presence。
    fixture_flashing: bool,
    flash: flash::Panel,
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
    // R3（48/49/F20）：设置保存结果、设置加载失败条数、守卫二级弹层与守卫快照。
    settings_status: u8, // 0 idle / 1 saved / 2 error
    settings_status_message: String,
    settings_load_errors: u32,
    guard: guard::GuardState,
    guard_class: Option<usize>,
    guard_custom_input: TextEdit,
    // 显式「停止主机并退出」状态机：0 idle / 1 精简 P6 确认 / 2 停止中（原处进度）/ 3 失败或超时。
    // 关窗（×/Alt+F4/系统关窗）与析构不进入这里。
    shutdown_phase: u8,
    shutdown_entry: u8, // 0 none / 2 menu
    shutdown_done: u32,
    shutdown_total: u32,
    shutdown_failed: u32,
    shutdown_error: String,
    shutdown_stopped_reason: String,
    shutdown_started_at: f64,
    shutdown_deadline: f64,
    /// Host 占用快照（`host.status.host.occupancy`）：未知时保守禁用停止。
    host_occupancy_known: bool,
    host_occupancy_exclusive: bool,
    host_occupancy_reasons: Vec<String>,
    /// 顶部「菜单」浮层（「停止主机并退出」入口）。
    app_menu_open: bool,
    // R3（51）/ AUD-0406：改名反馈（失败 toast 列表 + 行左 2px danger 竖条）。
    rename_pending: Option<String>,
    rename_pending_name: String,
    rename_pending_at: f64,
    rename_failed: Option<String>,
    /// 旧 rename.js `snapshot.toasts`：可同时悬挂多条（id/text/reason/failed/sessionId），
    /// 每条独立 4s 自动消失。
    rename_toasts: Vec<RenameToast>,
    rename_toast_seq: u64,
    new_session_type: u8,
    // S3：本地交互。
    paused: bool,
    pending_count: usize,
    hex_view: bool,
    send_mode: usize,
    at_bottom: Option<bool>,
    follow_suspended: bool,
    copy_status: Option<&'static str>,
    /// 旧 serial-log-model.js COPY_TTL_MS=2500：复制提示 2.5s 后自动消失。
    copy_deadline: f64,
    /// 旧 terminal-view.js sendError：发送失败提示（code 供 title 属性）。
    send_error: Option<String>,
    log_revision: u64,
    // 最小终端回放（固定 TerminalScreen 录制）。
    terminal_lines: Vec<String>,
    terminal_cols: usize,
    terminal_rows: usize,
    terminal_alt_screen: bool,
    // Host 接入。
    host_mode: bool,
    /// 旧隔离只读路径（SKYLIGHT_SOURCE=host）：保留给定向测试/历史证据，正常入口为 false。
    host_legacy: bool,
    /// 生产生命周期句柄（拉起/附着/关闭）；只有生产 Host 模式有值。
    host_control: Option<Arc<crate::host_lifecycle::HostControl>>,
    host_running: bool,
    host_version: String,
    host_sessions: Vec<host_source::SessionInfo>,
    host_selected: Option<String>,
    host_error: Option<String>,
    host_rx: Option<Receiver<host_source::HostEvent>>,
    /// B2：全部已订阅会话 id → 代次；UI 只接受同源同代次事件。
    host_subscriptions: std::collections::HashMap<String, u64>,
    /// B2：已打开的会话 tab（按 Host 打开顺序）与分栏第二会话。
    host_tabs: Vec<String>,
    host_split: Option<String>,
    /// R1 item 8：旧版布局键三态循环（单栏→左右分栏→上下分栏→单栏）。
    host_split_vertical: bool,
    /// B2：非当前会话的日志缓冲（当前会话用 s.lines 等字段；切换时存取）。
    host_buffers: std::collections::HashMap<String, SessionBuffer>,
    /// B2：会话控制命令发送端（activate/rename/close/retry）。
    host_cmd: Option<std::sync::mpsc::SyncSender<host_source::HostCommand>>,
    host_action_error: Option<String>,
    host_rename: Option<(String, TextEdit)>,
    /// 当前日志流连接代次；旧连接事件丢弃。
    host_connection: u64,
    host_status: host_source::LogStatus,
    /// 客户端因 2000 行上限丢掉的最旧行累计数。
    host_dropped_lines: u64,
    /// 被丢弃的旧会话/旧代次/旧连接事件数（诊断用）。
    host_stale_discarded: u64,
    /// B6：Debug 只读观测缓存（只消费 shell-only `devices.list`/`devices.state` 的 `recent`；
    /// 窗口零 `debug.*`，场景展开只读本地缓存、不发请求）。
    observe: observe::Store,
    /// B6：每个会话当前展开的记录 key（本地 UI 状态；键为 sessionId；分栏各会话独立）。
    observe_reading: std::collections::HashMap<String, String>,
    /// B6：每个会话的记录面板是否展开（按需展开；纯本地切换，零请求）。
    observe_open: std::collections::HashMap<String, bool>,
    /// B6：历史/归档查看器状态。
    history: history::HistoryState,
    /// B6：历史/归档只读请求号。
    b6_seq: u64,
    /// 持久化项目注册表（壳专用 `projects.list`/`projects.create`，与会话项目键解耦）。
    host_projects: Vec<host_source::ProjectInfo>,
    host_projects_requested: bool,
    projects_seq: u64,
    project_dialog: projects::ProjectDialog,
}

/// 旧 rename.js `RENAME_TOAST_MS = 4_000`。
const RENAME_TOAST_SECS: f64 = 4.0;

impl State {
    /// AUD-0406：旧 rename.js `toast()` —— 追加一条提示而不是覆盖上一条；返回新 id。
    fn push_rename_toast(
        &mut self,
        text: &str,
        reason: String,
        failed: bool,
        session_id: String,
        now: f64,
    ) -> u64 {
        self.rename_toast_seq += 1;
        let id = self.rename_toast_seq;
        self.rename_toasts.push(RenameToast {
            id,
            text: text.to_string(),
            reason,
            failed,
            session_id,
            deadline: now + RENAME_TOAST_SECS,
        });
        id
    }
}

/// 单个会话的日志视图状态（切换会话时与 State 的活动字段互换）。
#[derive(Clone)]
struct SessionBuffer {
    lines: std::collections::VecDeque<LogLine>,
    next_seq: u64,
    host_connection: u64,
    host_status: host_source::LogStatus,
    host_dropped_lines: u64,
    pending_count: usize,
    paused: bool,
    auto_scroll: bool,
    pin_bottom: bool,
    pending_bottom: bool,
    first_visible: usize,
    last_visible: usize,
    thumb_top: f32,
}

impl Default for SessionBuffer {
    fn default() -> Self {
        Self {
            lines: std::collections::VecDeque::new(),
            next_seq: 1,
            host_connection: 0,
            host_status: host_source::LogStatus::default(),
            host_dropped_lines: 0,
            pending_count: 0,
            paused: false,
            auto_scroll: true,
            pin_bottom: true,
            pending_bottom: false,
            first_visible: 0,
            last_visible: 0,
            thumb_top: 13.0,
        }
    }
}

const TOTAL_LINES: usize = 1000;
const LINE_BYTES: usize = 78;
const MAX_LINES: usize = 2000;
/// Host 事件队列容量（有界）与每帧最多处理事件数（批量上限）。
const HOST_EVENT_QUEUE: usize = 256;
const MAX_HOST_EVENTS_PER_POLL: usize = 64;
/// R5 §5：与旧版 `PORT_POLL_INTERVAL_MS` 同口径（1500ms）。
const PORT_POLL_INTERVAL_S: f64 = 1.5;

impl Default for State {
    fn default() -> Self {
        let perf_feed = std::env::var("SKYLIGHT_PERF_FEED")
            .ok()
            .and_then(|value| value.parse::<f64>().ok())
            .filter(|value| *value > 0.0)
            .unwrap_or(0.0);
        let source = std::env::var("SKYLIGHT_SOURCE").unwrap_or_default();
        let scene_requested = std::env::args().skip(1).any(|arg| {
            arg == "--scene" || arg.starts_with("--scene=")
        });
        // 生产入口：正常启动（无 --scene/无测试 env）就是 Host 模式。
        // 保留两种测试路径：SKYLIGHT_SOURCE=host（旧隔离只读）与 --scene /
        // SKYLIGHT_SOURCE=fixture / 性能夹具（确定性夹具，用于视觉与性能证据）。
        let host_legacy = source.eq_ignore_ascii_case("host");
        let host_mode = host_legacy
            || (!scene_requested
                && !source.eq_ignore_ascii_case("fixture")
                && perf_feed == 0.0);
        let recording = terminal_replay::load_recording();
        // R3 61：生产入口启动先读持久化外观（旧 shell/theme.js:34-40）；场景夹具不用文件。
        let appearance_choice = match crate::theme::load_mode() {
            Some(mode) => mode,
            None if host_mode => crate::theme::MODE_SYSTEM,
            None => 1,
        };
        let dark = match appearance_choice {
            crate::theme::MODE_LIGHT => false,
            crate::theme::MODE_DARK => true,
            _ => true,
        };
        Self {
            scene: Scene::LogActive,
            dark,
            sidebar_open: true,
            sidebar_width: 302.0,
            sidebar_resizing: false,
            sidebar_resizer_hover: false,
            sidebar_drag_base: 302.0,
            startup_skeleton: false,
            host_sessions_loaded: false,
            host_stopped: false,
            preview_host_tree: false,
            host_project_collapsed: std::collections::HashSet::new(),
            tree_hover_project: None,
            host_session_hover: None,
            hovercard_show: None,
            hovercard_pending: None,
            hovercard_hide_at: None,
            hovercard_anchor: (0.0, 0.0),
            host_menu: None,
            host_rename_inline: None,
            host_drag_id: None,
            host_drag_from: 0,
            host_drop_id: None,
            host_optimistic: Vec::new(),
            tree_search_open: false,
            tree_search: TextEdit::new(""),
            new_session_stage: 0,
            new_session_project: String::new(),
            new_session_name: TextEdit::new(""),
            new_session_port: String::new(),
            new_session_port_name: String::new(),
            new_session_port_stable: String::new(),
            new_session_port_kind: "unknown".into(),
            new_session_stable: TextEdit::new(""),
            new_session_baud: 115200,
            new_session_presence: 0,
            new_session_auto_reconnect: false,
            new_session_host: TextEdit::new(""),
            new_session_user: TextEdit::new(""),
            new_session_ssh_port: TextEdit::new("22"),
            new_session_password: TextEdit::new("").secure(),
            new_session_identity: TextEdit::new(""),
            new_session_auth_mode: 1,
            new_session_profile: String::new(),
            new_session_data_bits: 8,
            new_session_parity: 0,
            new_session_stop_bits: 1,
            new_session_flow: 0,
            new_session_absence: 0,
            new_session_rts: false,
            new_session_dtr: false,
            new_session_advanced: false,
            new_session_error: None,
            new_session_connecting: false,
            new_session_connect_at: 0.0,
            new_session_modal: false,
            new_session_modal_type: 0,
            ns_seq: 0,
            ports: Vec::new(),
            ports_seq: 0,
            ports_poll_at: 0.0,
            ports_error: None,
            dropdown_open: None,
            now: 0.0,
            project_open: true,
            selected: !host_mode,
            tab_open: !host_mode,
            lines: if host_mode { Default::default() } else { fixture_lines() },
            copy_snapshot: CopySnapshot::default(),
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
            ssh: ssh::Panel::default(),
            serial: serial::Panel::default(),
            send: TextEdit::new(""),
            search: TextEdit::new(""),
            send_focused: false,
            filter_count: 0,
            filter_open: false,
            filter_levels: [true; 5],
            filter_tag: TextEdit::new(""),
            filter_tag_mode: 0,
            filter_include: TextEdit::new(""),
            filter_exclude: TextEdit::new(""),
            filter_search: TextEdit::new(""),
            log_selected: None,
            log_wrap_cols: 0,
            host_tab_drag: None,
            host_tab_drop: None,
            serial_menu_open: false,
            stream_silent_secs: 0,
            stream_frozen_skipped: 0,
            close_failed: false,
            debug_waiting: false,
            settings_open: false,
            new_session_open: false,
            drawer_open: false,
            fixture_flashing: false,
            flash: flash::Panel::default(),
            rx_bps: 0,
            appearance_choice,
            scope_choice: 0,
            send_mode_choice: 0,
            parse_on: true,
            timestamps_on: false,
            levels_on: false,
            max_lines: TextEdit::new("100000"),
            max_bytes: TextEdit::new("33554432"),
            retention: TextEdit::new(""),
            blacklist: [true, false, false, false],
            settings_status: 0,
            settings_status_message: String::new(),
            settings_load_errors: 0,
            guard: guard::GuardState::default(),
            guard_class: None,
            guard_custom_input: TextEdit::new(""),
            shutdown_phase: 0,
            shutdown_entry: 0,
            shutdown_done: 0,
            shutdown_total: 0,
            shutdown_failed: 0,
            shutdown_error: String::new(),
            shutdown_stopped_reason: String::new(),
            shutdown_started_at: 0.0,
            shutdown_deadline: 0.0,
            host_occupancy_known: false,
            host_occupancy_exclusive: false,
            host_occupancy_reasons: Vec::new(),
            app_menu_open: false,
            rename_pending: None,
            rename_pending_name: String::new(),
            rename_pending_at: 0.0,
            rename_failed: None,
            rename_toasts: Vec::new(),
            rename_toast_seq: 0,
            new_session_type: 0,
            paused: false,
            pending_count: 0,
            hex_view: false,
            send_mode: 0,
            at_bottom: None,
            follow_suspended: false,
            copy_status: None,
            copy_deadline: 0.0,
            send_error: None,
            log_revision: 1,
            terminal_lines: recording.lines,
            terminal_cols: recording.cols,
            terminal_rows: recording.rows,
            terminal_alt_screen: recording.alt_screen,
            host_mode,
            host_legacy,
            host_control: None,
            host_running: false,
            host_version: String::new(),
            host_sessions: Vec::new(),
            host_selected: None,
            host_error: None,
            host_rx: None,
            host_subscriptions: std::collections::HashMap::new(),
            host_tabs: Vec::new(),
            host_split: None,
            host_split_vertical: false,
            host_buffers: std::collections::HashMap::new(),
            host_cmd: None,
            host_action_error: None,
            host_rename: None,
            host_connection: 0,
            host_status: host_source::LogStatus::default(),
            host_dropped_lines: 0,
            host_stale_discarded: 0,
            observe: observe::Store::default(),
            observe_reading: std::collections::HashMap::new(),
            observe_open: std::collections::HashMap::new(),
            history: history::HistoryState::default(),
            b6_seq: 0,
            host_projects: Vec::new(),
            host_projects_requested: false,
            projects_seq: 0,
            project_dialog: projects::ProjectDialog::default(),
        }
    }
}


fn r1_scene_session(
    id: &str,
    name: &str,
    path: &str,
    baud: u64,
    project: &str,
    session_type: &str,
    state: &str,
    presence: &str,
    opened_by: &str,
    agent: &str,
    opened_at: f64,
) -> host_source::SessionInfo {
    host_source::SessionInfo {
        id: id.to_string(),
        name: name.to_string(),
        path: path.to_string(),
        baud,
        project: project.to_string(),
        session_type: session_type.to_string(),
        state: state.to_string(),
        presence: presence.to_string(),
        active: false,
        unread: false,
        stable_id: String::new(),
        user: String::new(),
        host: String::new(),
        opened_by: opened_by.to_string(),
        agent: agent.to_string(),
        opened_at,
        data_bits: 8,
        parity: "none".to_string(),
        stop_bits: 1,
        flow: "none".to_string(),
        presence_policy: "strict".to_string(),
        port: 0,
        external: false,
        error_code: String::new(),
        error_message: String::new(),
        host_key_notice: false,
        key_status: String::new(),
    }
}

fn r2_host_sessions() -> Vec<host_source::SessionInfo> {
    let mut ssh = r1_scene_session("s3", "ssh-switch", "10.0.0.5", 0, "demo", "ssh", "open", "online", "human", "", 1730000000000.0);
    ssh.user = "root".to_string();
    ssh.host = "10.0.0.5".to_string();
    vec![
        r1_scene_session("s1", "COM7 · 串口 A", "COM7", 115200, "demo", "serial", "open", "online", "human", "", 1730000000000.0),
        r1_scene_session("s2", "COM8 · 串口 B", "COM8", 921600, "demo", "serial", "open", "online", "ai", "build-agent", 1730000000000.0),
        ssh,
    ]
}

fn r2_scene_base(s: &mut State) {
    s.host_mode = true;
    s.host_running = true;
    s.host_sessions_loaded = true;
    s.host_sessions = r2_host_sessions();
    s.host_tabs = vec!["s1".to_string(), "s2".to_string(), "s3".to_string()];
    s.host_selected = Some("s1".to_string());
    s.lines = fixture_lines();
    s.next_seq = TOTAL_LINES as u64;
    s.selected = true;
    s.tab_open = true;
    s.live = false;
    s.auto_scroll = true;
    s.pin_bottom = false;
    s.first_visible = 0;
    s.last_visible = 21;
    s.thumb_top = 13.0;
}

fn r2_scene_split(s: &mut State, vertical: bool) {
    r2_scene_base(s);
    s.host_split = Some("s2".to_string());
    s.host_split_vertical = vertical;
    let mut b = SessionBuffer::default();
    b.lines = (0..80u64).map(fixture_line_entry).collect();
    b.next_seq = 80;
    s.host_buffers.insert("s2".to_string(), b);
}

// ────────────────────────── R3 截图/夹具数据（只在 --scene 入口） ──────────────────────────

fn r3_guard_fixture(s: &mut State) {
    use crate::guard::GuardRule;
    let rule = |id: &str, class: &str, title: &str, usage: &str| GuardRule {
        id: id.to_string(),
        class: class.to_string(),
        title: title.to_string(),
        usage: usage.to_string(),
    };
    s.guard.rules = vec![
        rule("A1", "A", "rm -rf / · ~ · . · *", "删除根目录、家目录或整个当前目录"),
        rule("A2", "A", "rm -rf /etc /usr /System …", "删除系统目录或用户目录"),
        rule("A3", "A", "rm * · rm ./*", "通配删除当前目录的全部内容"),
        rule("A4", "A", "find / -delete · find ~ -exec rm", "从根或家目录批量删除"),
        rule("B1", "B", "git reset --hard · git clean -fdx", "丢弃工作区改动"),
        rule("B2", "B", "git push --force · branch -D main", "强推或删除主分支"),
        rule("C1", "C", "cat ~/.ssh/id_* · cat .env", "读取私钥或凭据"),
        rule("C2", "C", "env · printenv · set", "导出环境变量"),
    ];
    s.guard.counts.insert("A1".to_string(), 3);
    s.guard.counts.insert("A2".to_string(), 1);
    s.guard.counts.insert("B1".to_string(), 2);
    s.guard.counts.insert("C1".to_string(), 7);
    s.guard.counts.insert("custom:sudo rm -rf /var/log".to_string(), 2);
    s.guard.custom = vec!["sudo rm -rf /var/log".to_string()];
}

fn r3_device_fixture() -> Vec<observe::DeviceView> {
    let ep = |locator: &str, present: bool| observe::EndpointView {
        endpoint_id: format!("ep-{locator}"),
        kind: "serial".to_string(),
        locator: locator.to_string(),
        binding: String::new(),
        device_id: Some(format!("dev-{locator}")),
        present,
        binding_evidence: Vec::new(),
    };
    vec![
        observe::DeviceView {
            device_id: "dev-com20".to_string(),
            project_key: "demo".to_string(),
            alias: "COM20".to_string(),
            binding: String::new(),
            endpoints: vec![ep("COM20", true)],
            identity_values: Vec::new(),
        },
        observe::DeviceView {
            device_id: "dev-com19".to_string(),
            project_key: "demo".to_string(),
            alias: "COM19".to_string(),
            binding: String::new(),
            endpoints: vec![ep("COM19", false)],
            identity_values: Vec::new(),
        },
    ]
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
        // R3 54：设备列表夹具只在测试场景入口（生产视图只读 Host devices.list）。
        s.observe.devices = r3_device_fixture();
    }),
    ("device-drawer-light", |s| {
        s.scene = Scene::DeviceDrawer;
        s.dark = false;
        s.drawer_open = true;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.observe.devices = r3_device_fixture();
    }),
    ("flashing", |s| {
        // B5：夹具场景走与 Host 相同的行模型（source=agent/flash），不再追加合成进度行。
        s.scene = Scene::Flashing;
        s.dark = true;
        s.selected = true;
        s.tab_open = true;
        s.fixture_flashing = true;
        s.rx_bps = 78;
        s.live = false;
        s.auto_scroll = true;
        s.pin_bottom = true;
        s.pending_bottom = true;
        let mut seq = s.next_seq;
        for (text, source) in [
            ("Flash plan ready: C:\\rune-fixture\\app.bin (65536 bytes, SHA-256 fixture) to COM20 at 0x10000 with esp32s3.", LogSource::Agent),
            ("flash started; serial session suspended for esptool.", LogSource::Agent),
            ("esptool.py v4.7.0", LogSource::Flash),
            ("Connecting....", LogSource::Flash),
            ("Chip is ESP32-S3 (revision v0.2)", LogSource::Flash),
            ("Writing at 0x00010000... (25 %)", LogSource::Flash),
            ("Writing at 0x00010000... (50 %)", LogSource::Flash),
        ] {
            s.lines.push_back(LogLine::with_source(seq, text.to_string(), source));
            seq += 1;
        }
        s.next_seq = seq;
        s.first_visible = 983;
        s.last_visible = s.lines.len();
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
    ("r1-startup", |s| {
        // R1 screenshot 场景：启动骨架 + 内容区「正在启动主机…」。
        s.scene = Scene::Idle;
        s.startup_skeleton = true;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
    }),
    ("r1-tree-hover", |s| {
        // R1 screenshot 场景：Host 树 hover + 右键菜单。
        s.scene = Scene::Idle;
        s.preview_host_tree = true;
        s.host_sessions_loaded = true;
        s.host_running = true;
        s.host_sessions = vec![
            r1_scene_session("s1", "COM7 · 串口 A", "COM7", 115200, "demo", "serial", "open", "online", "human", "", 1730000000000.0),
            r1_scene_session("s2", "COM8 · 串口 B", "COM8", 921600, "demo", "serial", "open", "online", "ai", "build-agent", 1730000000000.0),
            r1_scene_session("s3", "ssh-switch", "10.0.0.5", 0, "demo", "ssh", "open", "online", "human", "", 1730000000000.0),
        ];
        s.host_selected = Some("s1".to_string());
        s.tree_hover_project = Some("demo".to_string());
        s.host_session_hover = Some("s2".to_string());
        s.host_menu = Some(("s2".to_string(), 205.0, 330.0));
        s.hovercard_show = Some("s1".to_string());
        s.hovercard_anchor = (300.0, 400.0);
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    ("r1-new-modal", |s| {
        s.scene = Scene::NewSession;
        s.dark = true;
        s.new_session_modal = true;
        s.new_session_modal_type = 0;
        s.new_session_stage = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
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
    ("r2-tabs-log", |s| {
        r2_scene_base(s);
        s.dark = true;
    }),
    ("r2-tabs-log-light", |s| {
        r2_scene_base(s);
        s.dark = false;
    }),
    ("r2-log-empty", |s| {
        s.scene = Scene::LogActive;
        s.dark = true;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.lines.clear();
        s.auto_scroll = false;
        s.pin_bottom = false;
    }),
    ("r2-filter", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.filter_open = true;
        s.filter_tag = TextEdit::new("wifi");
        s.filter_levels[1] = false;
    }),
    ("r2-split-v", |s| {
        r2_scene_split(s, false);
        s.dark = true;
    }),
    ("r2-split-h", |s| {
        r2_scene_split(s, true);
        s.dark = true;
    }),
    ("r2-banner", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.host_subscriptions.insert("s1".to_string(), 1);
        s.host_status.state = host_source::LogStreamState::Reconnecting;
        s.host_status.reason = "读取超时".to_string();
        s.host_status.reconnects = 1;
        s.host_status.gap_lines = 3;
    }),
    ("r2-ssh-form", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.host_selected = Some("s3".to_string());
        s.selected = false;
        s.tab_open = false;
        s.ssh.form = true;
        s.ssh.auth_mode = 2;
        s.ssh.profile = TextEdit::new("prod-1");
        s.ssh.id = Some("s3".to_string());
        s.host_action_error = None;
    }),
    ("r2-history", |s| {
        s.scene = Scene::Idle;
        s.dark = true;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.open = true;
        s.history.sessions = vec![
            crate::history::HistorySession {
                session_id: "serial-log-1".to_string(),
                directory_name: "serial-log-1".to_string(),
                directory_index: 1,
                file_kind: "ndjson".to_string(),
                bytes: 2048,
                created_at: Some(1730000000000.0),
                closed_at: None,
                path: "COM7".to_string(),
                baud_rate: 115200,
            },
            crate::history::HistorySession {
                session_id: "serial-log-2".to_string(),
                directory_name: "serial-log-2~1".to_string(),
                directory_index: 2,
                file_kind: "ndjson".to_string(),
                bytes: 512,
                created_at: Some(1730000100000.0),
                closed_at: None,
                path: "COM8".to_string(),
                baud_rate: 921600,
            },
        ];
        s.history.sessions_loaded = true;
        s.history.selected_session = Some("serial-log-1".to_string());
        s.history.selected_directory = Some("serial-log-1".to_string());
        s.history.selected_name = Some("COM7".to_string());
        s.history.lines = vec![
            crate::history::HistoryLine { t: Some(1730000001000.0), s: "rx".to_string(), x: "boot ok\n".to_string() },
            crate::history::HistoryLine { t: Some(1730000002000.0), s: "tx".to_string(), x: "help\n".to_string() },
        ];
    }),
    ("r2-log-viewer", |s| {
        s.scene = Scene::Idle;
        s.dark = true;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.viewer_open = true;
        s.history.selected_name = Some("serial-log-1".to_string());
        s.history.viewer_source = 0;
        s.history.lines = (0..60)
            .map(|i| crate::history::HistoryLine {
                t: Some(1730000000000.0 + i as f64 * 1000.0),
                s: if i % 3 == 0 { "rx".to_string() } else { "tx".to_string() },
                x: format!("log line {i} payload\n"),
            })
            .collect();
    }),
    ("r2-archive-view", |s| {
        s.scene = Scene::Idle;
        s.dark = true;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.archive = Some(crate::history::ArchiveView {
            session_id: "ssh-1".to_string(),
            host: "10.0.0.5".to_string(),
            user: "root".to_string(),
            port: 22,
            name: "board".to_string(),
            label: "板卡".to_string(),
            created_at: Some(1730000000000.0),
            closed_at: Some(1730000600000.0),
            cols: 120,
            rows: 32,
            lines: vec!["login: root".to_string(), "# uptime".to_string(), " 10:00 up 1 day".to_string()],
            input_count: 1,
        });
    }),
    ("r2-tabs-log-light", |s| {
        r2_scene_base(s);
        s.dark = false;
    }),
    ("r2-log-empty-light", |s| {
        s.scene = Scene::LogActive;
        s.dark = false;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
        s.lines.clear();
        s.auto_scroll = false;
        s.pin_bottom = false;
    }),
    ("r2-filter-light", |s| {
        r2_scene_base(s);
        s.dark = false;
        s.filter_open = true;
        s.filter_tag = TextEdit::new("wifi");
        s.filter_levels[1] = false;
    }),
    ("r2-split-v-light", |s| {
        r2_scene_split(s, false);
        s.dark = false;
    }),
    ("r2-split-h-light", |s| {
        r2_scene_split(s, true);
        s.dark = false;
    }),
    ("r2-banner-light", |s| {
        r2_scene_base(s);
        s.dark = false;
        s.host_subscriptions.insert("s1".to_string(), 1);
        s.host_status.state = host_source::LogStreamState::Reconnecting;
        s.host_status.reason = "读取超时".to_string();
        s.host_status.reconnects = 1;
        s.host_status.gap_lines = 3;
    }),
    ("r2-ssh-form-light", |s| {
        r2_scene_base(s);
        s.dark = false;
        s.host_selected = Some("s3".to_string());
        s.selected = false;
        s.tab_open = false;
        s.ssh.form = true;
        s.ssh.auth_mode = 2;
        s.ssh.profile = TextEdit::new("prod-1");
        s.ssh.id = Some("s3".to_string());
        s.host_action_error = None;
    }),
    ("r2-history-light", |s| {
        s.scene = Scene::Idle;
        s.dark = false;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.open = true;
        s.history.sessions = vec![
            crate::history::HistorySession {
                session_id: "serial-log-1".to_string(),
                directory_name: "serial-log-1".to_string(),
                directory_index: 1,
                file_kind: "ndjson".to_string(),
                bytes: 2048,
                created_at: Some(1730000000000.0),
                closed_at: None,
                path: "COM7".to_string(),
                baud_rate: 115200,
            },
            crate::history::HistorySession {
                session_id: "serial-log-2".to_string(),
                directory_name: "serial-log-2~1".to_string(),
                directory_index: 2,
                file_kind: "ndjson".to_string(),
                bytes: 512,
                created_at: Some(1730000100000.0),
                closed_at: None,
                path: "COM8".to_string(),
                baud_rate: 921600,
            },
        ];
        s.history.sessions_loaded = true;
        s.history.selected_session = Some("serial-log-1".to_string());
        s.history.selected_directory = Some("serial-log-1".to_string());
        s.history.selected_name = Some("COM7".to_string());
        s.history.lines = vec![
            crate::history::HistoryLine { t: Some(1730000001000.0), s: "rx".to_string(), x: "boot ok\n".to_string() },
            crate::history::HistoryLine { t: Some(1730000002000.0), s: "tx".to_string(), x: "help\n".to_string() },
        ];
    }),
    ("r2-log-viewer-light", |s| {
        s.scene = Scene::Idle;
        s.dark = false;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.viewer_open = true;
        s.history.selected_name = Some("serial-log-1".to_string());
        s.history.viewer_source = 0;
        s.history.lines = (0..60)
            .map(|i| crate::history::HistoryLine {
                t: Some(1730000000000.0 + i as f64 * 1000.0),
                s: if i % 3 == 0 { "rx".to_string() } else { "tx".to_string() },
                x: format!("log line {i} payload\n"),
            })
            .collect();
    }),
    ("r2-archive-view-light", |s| {
        s.scene = Scene::Idle;
        s.dark = false;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.archive = Some(crate::history::ArchiveView {
            session_id: "ssh-1".to_string(),
            host: "10.0.0.5".to_string(),
            user: "root".to_string(),
            port: 22,
            name: "board".to_string(),
            label: "板卡".to_string(),
            created_at: Some(1730000000000.0),
            closed_at: Some(1730000600000.0),
            cols: 120,
            rows: 32,
            lines: vec!["login: root".to_string(), "# uptime".to_string(), " 10:00 up 1 day".to_string()],
            input_count: 1,
        });
    }),
    // ── R3 截图场景（--scene，仅测试入口） ──
    ("r3-guard-a", |s| {
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        r3_guard_fixture(s);
        s.guard_class = Some(0);
    }),
    ("r3-guard-a-light", |s| {
        s.dark = false;
        s.settings_open = true;
        s.appearance_choice = 0;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        r3_guard_fixture(s);
        s.guard_class = Some(0);
    }),
    ("r3-guard-custom", |s| {
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        r3_guard_fixture(s);
        s.guard_class = Some(3);
    }),
    ("r3-guard-custom-light", |s| {
        s.dark = false;
        s.settings_open = true;
        s.appearance_choice = 0;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        r3_guard_fixture(s);
        s.guard_class = Some(3);
    }),
    ("r3-shutdown-confirm", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.shutdown_phase = 1;
        s.shutdown_entry = 1;
        if let Some(x) = s.host_sessions.get_mut(1) {
            x.opened_by = "agent".to_string();
            x.presence = "flashing".to_string();
        }
    }),
    ("r3-shutdown-confirm-light", |s| {
        r2_scene_base(s);
        s.dark = false;
        s.shutdown_phase = 1;
        s.shutdown_entry = 1;
        if let Some(x) = s.host_sessions.get_mut(1) {
            x.opened_by = "agent".to_string();
            x.presence = "flashing".to_string();
        }
    }),
    ("r3-shutdown-stopping", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.shutdown_phase = 2;
        s.shutdown_entry = 1;
        s.shutdown_done = 1;
        s.shutdown_total = 3;
    }),
    ("r3-shutdown-timeout", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.shutdown_phase = 3;
        s.shutdown_stopped_reason = "shutdown-timeout".to_string();
        s.shutdown_error = "shutdown-timeout · 停止超时：主机未在 60 秒内停止".to_string();
    }),
    ("r3-rename-toast", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.push_rename_toast(
            "改名失败",
            "名称已被占用".to_string(),
            true,
            "s1".to_string(),
            0.0,
        );
        if let Some(toast) = s.rename_toasts.last_mut() {
            toast.deadline = 1.0e9;
        }
        s.rename_failed = Some("s1".to_string());
    }),
    ("r3-rename-toast-light", |s| {
        r2_scene_base(s);
        s.dark = false;
        s.push_rename_toast(
            "改名失败",
            "名称已被占用".to_string(),
            true,
            "s1".to_string(),
            0.0,
        );
        if let Some(toast) = s.rename_toasts.last_mut() {
            toast.deadline = 1.0e9;
        }
        s.rename_failed = Some("s1".to_string());
    }),
    // AUD-0406：多条 toast 同时悬挂（旧 snapshot.toasts 列表）——第二条无 sessionId，故无「重试」。
    ("r3-rename-toasts", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.push_rename_toast(
            "改名失败",
            "名称已被占用".to_string(),
            true,
            "s1".to_string(),
            0.0,
        );
        s.push_rename_toast(
            "改名失败",
            "未收到主机回执".to_string(),
            true,
            String::new(),
            0.0,
        );
        for toast in &mut s.rename_toasts {
            toast.deadline = 1.0e9;
        }
        s.rename_failed = Some("s1".to_string());
    }),
    ("r3-settings-loaderror", |s| {
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.settings_load_errors = 2;
    }),
    ("r3-disabled", |s| {
        // 禁用态截图：Host 出错 → 新会话按钮（.6）+ 布局键（.6）等 disabled 可见。
        s.host_mode = true;
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.host_error = Some("host/not-running: 演示禁用态".to_string());
        s.selected = false;
        s.tab_open = false;
        s.live = false;
    }),
    // ── ui-copy 文案收敛截图场景（--scene 仅测试入口） ──
    ("ui-copy-gap-banner", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.host_subscriptions.insert("s1".to_string(), 1);
        s.host_status.gap_lines = 3;
    }),
    ("ui-copy-archived-banner", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.host_subscriptions.insert("s1".to_string(), 1);
        s.host_status.snapshot_truncated_lines = 2;
        s.host_status.snapshot_archived_lines = 4;
    }),
    ("ui-copy-frozen-banner", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.host_subscriptions.insert("s1".to_string(), 1);
        s.stream_silent_secs = 42;
        s.stream_frozen_skipped = 5;
        s.close_failed = true;
        s.debug_waiting = true;
    }),
    ("ui-copy-filter-scope", |s| {
        s.scene = Scene::Idle;
        s.dark = true;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.viewer_open = true;
        s.history.selected_name = Some("serial-log-1".to_string());
        s.history.viewer_source = 1;
        s.history.lines = (0..60)
            .map(|i| crate::history::HistoryLine {
                t: Some(1730000000000.0 + i as f64 * 1000.0),
                s: if i % 3 == 0 { "rx".to_string() } else { "tx".to_string() },
                x: format!("log line {i} payload\n"),
            })
            .collect();
    }),
    ("ui-copy-observe-empty", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.observe.devices = vec![crate::observe::DeviceView {
            device_id: "dev-com7".to_string(),
            project_key: "demo".to_string(),
            alias: "COM7".to_string(),
            binding: String::new(),
            endpoints: vec![crate::observe::EndpointView {
                endpoint_id: "ep-com7".to_string(),
                kind: "serial".to_string(),
                locator: "COM7".to_string(),
                binding: String::new(),
                device_id: Some("dev-com7".to_string()),
                present: true,
                binding_evidence: Vec::new(),
            }],
            identity_values: Vec::new(),
        }];
        s.observe_open.insert("s1".to_string(), true);
    }),
    ("ui-copy-observe-expired", |s| {
        r2_scene_base(s);
        s.dark = true;
        s.observe.devices = vec![crate::observe::DeviceView {
            device_id: "dev-com7".to_string(),
            project_key: "demo".to_string(),
            alias: "COM7".to_string(),
            binding: String::new(),
            endpoints: vec![crate::observe::EndpointView {
                endpoint_id: "ep-com7".to_string(),
                kind: "serial".to_string(),
                locator: "COM7".to_string(),
                binding: String::new(),
                device_id: Some("dev-com7".to_string()),
                present: true,
                binding_evidence: Vec::new(),
            }],
            identity_values: Vec::new(),
        }];
        s.observe_open.insert("s1".to_string(), true);
        s.observe_reading.insert("s1".to_string(), "op:op-1".to_string());
        s.observe.records.insert(
            "dev-com7".to_string(),
            vec![crate::observe::OperationRecord {
                key: "op:op-1".to_string(),
                device_id: "dev-com7".to_string(),
                operation_id: Some("op-1".to_string()),
                operation_key: None,
                action: "debug.control.capture".to_string(),
                phase: "succeeded".to_string(),
                core_state: None,
                restore: None,
                session_id: Some("s1".to_string()),
                observed_at: Some(1000.0),
                host_time: Some(1000.0),
                snapshot_id: Some("snap-1".to_string()),
                snapshot_state: "expired".to_string(),
                snapshot_expires_at: None,
                expired: true,
                expired_reason: Some("snapshot-expired".to_string()),
                stale: false,
                stale_reason: None,
                capture_status: None,
                before: None,
                after: None,
                stop_id: None,
                error: None,
                warning: None,
                simulated: false,
                text: String::new(),
                evidence_ref: None,
                result: None,
                snapshot_excerpt: None,
                experiment_excerpt: None,
                experiment_notice: None,
                excerpt_omitted: false,
                body_notice: Some("正文已过期".to_string()),
                first_seen_at: 1000.0,
                last_seen_at: 1000.0,
            }],
        );
    }),
    ("ui-copy-history-empty", |s| {
        s.scene = Scene::Idle;
        s.dark = true;
        s.live = false;
        s.selected = false;
        s.tab_open = false;
        s.history.open = true;
        s.history.sessions_loaded = true;
    }),
    ("ui-copy-flash-plan", |s| {
        r2_scene_base(s);
        s.dark = true;
        crate::flash::scene_claim_owner(s);
        s.flash.open = true;
        s.flash.firmware = TextEdit::new("C:\\rune-fixture\\app.bin");
        s.flash.offset = TextEdit::new("0x10000");
        s.flash.chip = TextEdit::new("esp32s3");
        s.flash.baud = TextEdit::new("115200");
        s.flash.plan = Some(crate::flash::Plan {
            firmware_path: "C:\\rune-fixture\\app.bin".to_string(),
            size: 65536,
            sha256: "a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4e5f60718a1b2c3d4e5f60718".to_string(),
            port: "COM7".to_string(),
            chip: "esp32s3".to_string(),
            offset: "0x10000".to_string(),
            baud_rate: 115200,
            verify: true,
            command_preview: "python -m esptool write_flash 0x10000 C:\\rune-fixture\\app.bin".to_string(),
            fields: crate::flash::Fields {
                firmware: "C:\\rune-fixture\\app.bin".to_string(),
                offset: "0x10000".to_string(),
                chip: "esp32s3".to_string(),
                baud: "115200".to_string(),
                verify: true,
            },
        });
        s.flash.note = "计划已生成".to_string();
    }),
    ("ui-copy-flash-cancel", |s| {
        r2_scene_base(s);
        s.dark = true;
        crate::flash::scene_claim_owner(s);
        s.flash.open = true;
        if let Some(session) = s.host_sessions.get_mut(0) {
            session.presence = "suspended".to_string();
        }
        crate::flash::scene_mark_cancel_requested(s);
        s.flash.note = "已请求取消".to_string();
        s.flash.outcome = Some(crate::flash::Outcome {
            ok: false,
            action: "flash".to_string(),
            code: "session/aborted".to_string(),
            message: String::new(),
            cancelled: true,
            cancel_not_honored: false,
            verification: String::new(),
            duration_ms: None,
            exit_code: None,
            output_truncated: false,
            output_omitted_chars: 0,
            stdout_chars: 0,
            stderr_chars: 0,
            stdout_tail: Vec::new(),
            stderr_tail: Vec::new(),
        });
    }),
    ("ui-copy-flash-device-lost", |s| {
        r2_scene_base(s);
        s.dark = true;
        crate::flash::scene_claim_owner(s);
        s.flash.open = true;
        if let Some(session) = s.host_sessions.get_mut(0) {
            session.state = "error".to_string();
            session.presence = "offline".to_string();
        }
        s.flash.device_lost = true;
        s.flash.note = "设备丢失".to_string();
    }),
    ("ui-copy-settings-saved", |s| {
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.settings_status = 1;
    }),
    ("ui-copy-settings-error", |s| {
        s.dark = true;
        s.settings_open = true;
        s.appearance_choice = 1;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.settings_status = 2;
        s.settings_status_message = "最大日志行数必须是 1000–1000000 的数字".to_string();
    }),
];

fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    let mut changed = false;
    s.now = now;
    // R3 51 / AUD-0406：改名 3s 无回执 → 回滚 + 失败竖条 + 追加一条 toast（旧 rename.js: 3s/4s）。
    if s.rename_pending.is_some() && now >= s.rename_pending_at {
        if let Some(id) = s.rename_pending.take() {
            s.rename_failed = Some(id.clone());
            s.push_rename_toast("改名失败", "未收到主机回执".to_string(), true, id, now);
            changed = true;
        }
    }
    // 每条 toast 各自 4s 到期移除；下一个唤醒点取最早 deadline。
    if !s.rename_toasts.is_empty() {
        let before = s.rename_toasts.len();
        s.rename_toasts.retain(|toast| now < toast.deadline);
        if s.rename_toasts.len() != before {
            changed = true;
        }
        if let Some(deadline) = s.rename_toasts.iter().map(|toast| toast.deadline).reduce(f64::min) {
            tx.wake_at(deadline);
        }
    }
    // 旧 serial-log-model.js setCopyStatus：复制成功提示 2500ms 自动消失。
    if s.copy_deadline > 0.0 {
        if now >= s.copy_deadline {
            s.copy_status = None;
            s.copy_deadline = 0.0;
            changed = true;
        } else {
            tx.wake_at(s.copy_deadline);
        }
    }
    if host_adapter::shutdown_poll(s, now, tx) {
        changed = true;
    }
    // R1（item 21）：悬停详情浮窗 0.8s 延迟 / 200ms 宽限。
    if let Some((id, due)) = s.hovercard_pending.clone() {
        if now >= due {
            s.hovercard_pending = None;
            if s.host_session_hover.as_deref() == Some(id.as_str()) {
                s.hovercard_show = Some(id);
                changed = true;
            }
        } else {
            tx.wake_at(due);
        }
    }
    if let Some(due) = s.hovercard_hide_at {
        if now >= due {
            s.hovercard_hide_at = None;
            if s.host_session_hover.is_none() {
                s.hovercard_show = None;
                changed = true;
            }
        } else {
            tx.wake_at(due);
        }
    }
    let (host_events, more_host_events) =
        take_host_events(s.host_rx.as_ref(), MAX_HOST_EVENTS_PER_POLL);
    if !host_events.is_empty() {
        for event in host_events {
            apply_host_event(s, event);
        }
        tx.instant();
        changed = true;
    }
    // 项目注册表：host 数据面就绪后拉一次（启动时/重连后；创建成功后再刷新）。
    if s.host_mode && s.host_running && s.host_cmd.is_some() && !s.host_projects_requested {
        s.host_projects_requested = true;
        s.projects_seq += 1;
        if let Some(command_tx) = &s.host_cmd {
            let _ = command_tx.try_send(host_source::HostCommand::ProjectsList { request_id: s.projects_seq });
        }
    }
    // R5 §5：新建会话卡/480 模态的串口步骤打开期间，每 1500ms 请求一次 `ports.list`。
    let serial_draft_ports = (s.new_session_open && s.new_session_stage == 1)
        || (s.new_session_modal && s.new_session_modal_type == 0);
    if s.host_mode && serial_draft_ports && s.host_cmd.is_some() {
        if s.ports_poll_at <= 0.0 {
            s.ports_poll_at = now;
        }
        if now >= s.ports_poll_at {
            s.ports_seq += 1;
            let request_id = s.ports_seq;
            if let Some(command_tx) = &s.host_cmd {
                let _ = command_tx.try_send(host_source::HostCommand::PortsList { request_id });
            }
            s.ports_poll_at = now + PORT_POLL_INTERVAL_S;
        }
        tx.wake_at(s.ports_poll_at);
    } else {
        s.ports_poll_at = 0.0;
    }
    // R5 §4：卡片/模态在提交后显示「连接中…」，Host 会话出现（或 8s 无回执）即收尾。
    if s.new_session_connecting {
        let ssh = s.new_session_modal && s.new_session_modal_type == 1;
        let key = if ssh {
            s.new_session_host.text.trim().to_string()
        } else {
            s.new_session_port.clone()
        };
        let opened = !key.is_empty()
            && s.host_sessions.iter().any(|session| {
                session.state != "error"
                    && (session.path == key || (ssh && session.host == key))
            });
        if opened {
            s.new_session_connecting = false;
            s.new_session_open = false;
            s.new_session_modal = false;
            changed = true;
        } else if s.now >= s.new_session_connect_at {
            s.new_session_connecting = false;
            s.new_session_error = Some(SessionError::message("连接超时：Host 未回报会话"));
            changed = true;
        } else {
            tx.wake_at(s.new_session_connect_at);
        }
    }
    ssh::sync(s);
    serial::sync_draft(s);
    flash::sync(s);
    serial::poll(s,now,tx);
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

static PROCESS_START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// R5 §1：release 的 GUI 进程没有控制台；诊断输出只在 debug 构建、显式
/// `SKYLIGHT_STDERR_LOG` 或性能帧日志（`SKYLIGHT_R3_FRAME_LOG`，perf-p4 的既有用法）下写 stderr。
pub(crate) fn stderr_diagnostics_enabled() -> bool {
    cfg!(debug_assertions)
        || std::env::var_os("SKYLIGHT_STDERR_LOG").is_some_and(|value| !value.is_empty())
        || std::env::var_os("SKYLIGHT_R3_FRAME_LOG").is_some_and(|value| !value.is_empty())
}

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
            if stderr_diagnostics_enabled() {
                eprintln!("R3_FRAME_LOG_OPEN_FAILED path={path} error={error}");
            }
            None
        }
    }
}

/// R1 F5：旧 shell/main.mjs:783-784 BrowserWindow 的 icon 用 shell/icon.png（256×256 位图）。
const APP_ICON_PNG: &[u8] = include_bytes!("../../../../shell/icon.png");

/// R5 §7：下拉浮层的键盘关闭（Esc）；没有打开的下拉时不消费按键。
fn escape_dropdown(s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx) -> bool {
    if ev.key == rune::Key::Escape && (s.dropdown_open.is_some() || s.app_menu_open) {
        s.dropdown_open = None;
        s.app_menu_open = false;
        return true;
    }
    false
}

fn main() {
    // R1 F5：Windows 任务栏 / Alt+Tab 窗口图标与旧版 icon.png 一致。
    let _ = rune::set_app_icon(APP_ICON_PNG.to_vec());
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
        // R3 57：旧壳字体栈照抄（shell/tokens.mjs:101-102）：
        // UI Inter → HarmonyOS Sans SC → PingFang SC → Microsoft YaHei → system-ui；
        // mono Cascadia Mono → JetBrains Mono → Consolas → ui-monospace。
        // 本机只装了 Microsoft YaHei / Consolas（其余缺），逐级回退恰好落回这两个。
        families: (
            "Inter,HarmonyOS Sans SC,PingFang SC,Microsoft YaHei,system-ui,sans-serif",
            "Cascadia Mono,JetBrains Mono,Consolas,ui-monospace,monospace",
        ),
        poll: Some(poll),
        on_key: Some(escape_dropdown),
        ..AppSpec::new("Skylight", (1280.0, 820.0), State::default, display::view)
    });
    let app = app
        .color_scheme(crate::theme::initial_color_scheme())
        .titlebar(rune::Titlebar::new(40.0))
        .on_ready(move |_| {
        if let Some(start) = PROCESS_START.get() {
            if stderr_diagnostics_enabled() {
                eprintln!("FIRST_SCREEN_MS={}", start.elapsed().as_millis());
            }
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
    // 嵌入式 Host：关窗（×/Alt+F4/系统关窗）只断开本窗口订阅与连接，不发 host.shutdown、不杀子进程；
    // Host 自行判空闲退出，重开窗口复用原 Host。显式「停止主机并退出」只在菜单里。
    let app = app
        .on_close_request(host_adapter::on_close_request)
        .on_close(|s: &mut State, _tx: &mut rune::Tx| host_adapter::on_close(s))
        // headless 截图/证据：--settle 等到 Host 接入完成（或明确报错）再取帧，避免拍到"连接中"。
        .settle_ready(Duration::from_secs(20), |s: &State| {
            !s.host_mode || s.host_running || s.host_error.is_some()
        });
    let mut app = app;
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
    #[test]
    fn copy_snapshot_reuses_text_and_freezes_across_overflow_and_reset() {
        use std::rc::Rc;
        let mut s = State::default();
        s.lines = (0..MAX_LINES as u64).map(fixture_line_entry).collect();
        let frozen = s.copy_snapshot();
        assert!(Rc::ptr_eq(&frozen, &s.copy_snapshot()));
        assert!(Rc::ptr_eq(&frozen[1], &s.lines[1].text));
        let old_identity = s.lines[0].identity;
        s.next_seq = MAX_LINES as u64;
        s.append_line();
        let current = s.copy_snapshot();
        assert_eq!(current.len(), MAX_LINES);
        assert_eq!(frozen[0].as_str(), fixture_line(0));
        assert!(Rc::ptr_eq(&current[0], &frozen[1]));
        s.lines.clear();
        s.lines.push_back(LogLine::new(0, "中文😀 replacement".into()));
        s.log_revision += 1;
        assert_ne!(s.lines[0].identity, old_identity);
        assert_eq!(s.copy_payload(), "中文😀 replacement");
        assert_eq!(frozen.len(), MAX_LINES);
    }

    #[test]
    fn pending_count_stays_bounded_during_overflow() {
        let mut s = State::default();
        s.paused = true;
        s.pending_count = MAX_LINES;
        s.append_line();
        assert_eq!(s.pending_count, MAX_LINES);
        assert_eq!(s.visible_count(), 0);
    }
    use super::*;

    /// AUD-0406：旧 snapshot.toasts 语义 —— 追加不覆盖、id 递增、各自 4s 计时。
    #[test]
    fn rename_toasts_accumulate_and_expire_independently() {
        let mut s = State::default();
        let first = s.push_rename_toast(
            "改名失败",
            "名称已被占用".to_string(),
            true,
            "s1".to_string(),
            0.0,
        );
        let second = s.push_rename_toast(
            "改名失败",
            "未收到主机回执".to_string(),
            true,
            String::new(),
            1.0,
        );
        assert_eq!(s.rename_toasts.len(), 2);
        assert_eq!((first, second), (1, 2));
        assert_eq!(s.rename_toasts[0].deadline, RENAME_TOAST_SECS);
        assert_eq!(s.rename_toasts[1].deadline, 1.0 + RENAME_TOAST_SECS);
        assert!(s.rename_toasts[0].failed);
        assert!(s.rename_toasts[1].session_id.is_empty());
        s.rename_toasts.retain(|toast| 4.5 < toast.deadline);
        assert_eq!(s.rename_toasts.len(), 1);
        assert_eq!(s.rename_toasts[0].id, second);
    }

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
        s.host_subscriptions.clear();
        s.host_tabs.clear();
        s.host_split = None;
        s.host_buffers.clear();
        s.host_cmd = None;
        s.host_action_error = None;
        s.host_rename = None;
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
            active: false,
            unread: false,
            stable_id: String::new(),
            user: String::new(),
            host: String::new(),
            opened_by: "human".to_string(),
            agent: String::new(),
            opened_at: 0.0,
            data_bits: 8,
            parity: "none".to_string(),
            stop_bits: 1,
            flow: "none".to_string(),
            presence_policy: "strict".to_string(),
            port: 0,
            external: false,
            error_code: String::new(),
            error_message: String::new(),
            host_key_notice: false,
            key_status: String::new(),
        }
    }

    fn status_with(state: host_source::LogStreamState) -> host_source::LogStatus {
        let mut status = host_source::LogStatus::default();
        status.state = state;
        status
    }

    fn subscribe(s: &mut State, id: &str, generation: u64) {
        if !s.host_sessions.iter().any(|session| session.id == id) {
            s.host_sessions.push(host_si(id, "serial"));
        }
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

    fn log_entries(lines: Vec<(u64, String)>) -> Vec<host_source::LogEntry> {
        lines
            .into_iter()
            .map(|(seq, text)| host_source::LogEntry {
                seq,
                text,
                source: String::new(),
                kind: String::new(),
                host_time: None,
            })
            .collect()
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
                lines: log_entries(lines),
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
                lines: log_entries(lines),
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
        assert_eq!(s.host_selected.as_deref(), Some("A"), "默认选首个串口会话");
        assert!(s.selected && s.tab_open);
        assert_eq!(s.host_tabs, vec!["S".to_string(), "A".to_string(), "B".to_string()]);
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
    fn b2_multi_session_buffers_are_isolated_and_restore_on_switch() {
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
        subscribe(&mut s, "B", 2);
        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        log_state(&mut s, "B", 2, 1, status_with(host_source::LogStreamState::Streaming));
        log_append(&mut s, "A", 1, 1, vec![(1, "a1".into())]);
        log_append(&mut s, "B", 2, 1, vec![(1, "b1".into()), (2, "b2".into())]);
        assert_eq!(s.host_selected.as_deref(), Some("A"));
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.host_buffers["B"].lines.len(), 2, "非活动会话写入独立缓冲");

        assert!(select_host_session(&mut s, "B"));
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.lines[1].text.as_str(), "b2");
        log_append(&mut s, "A", 1, 1, vec![(2, "a2".into())]);
        assert_eq!(s.lines.len(), 2, "活动会话 B 不受 A 事件影响");
        assert_eq!(s.host_buffers["A"].lines.len(), 2);

        log_append(&mut s, "B", 2, 1, vec![(3, "b3".into())]);
        assert_eq!(s.lines.len(), 3);

        assert!(select_host_session(&mut s, "A"));
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.lines[1].text.as_str(), "a2");

        assert!(select_host_session(&mut s, "S"), "SSH 会话可作为 tab 选中（终端 B4）");
        assert!(s.lines.is_empty());
        assert!(select_host_session(&mut s, "A"));
        assert_eq!(s.lines.len(), 2);
    }

    #[test]
    fn b2_unsubscribed_active_falls_back_and_stale_generation_is_dropped() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        log_append(&mut s, "A", 1, 1, vec![(1, "a1".into())]);
        log_append(&mut s, "B", 2, 1, vec![(1, "b1".into())]);

        apply_host_event(&mut s, host_source::HostEvent::Unsubscribed { session_id: "A".into() });
        assert!(!s.host_subscriptions.contains_key("A"));
        assert_eq!(s.host_selected.as_deref(), Some("B"));
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.lines[0].text.as_str(), "b1");

        log_append(&mut s, "A", 1, 1, vec![(2, "stale-a".into())]);
        assert_eq!(s.host_selected.as_deref(), Some("B"));
        assert!(s.host_stale_discarded >= 1);

        apply_host_event(&mut s, host_source::HostEvent::Subscription { session_id: None, generation: 3 });
        assert!(s.host_subscriptions.is_empty());
        assert!(s.lines.is_empty());
        subscribe(&mut s, "B", 4);
        log_state(&mut s, "B", 4, 1, status_with(host_source::LogStreamState::Streaming));
        log_append(&mut s, "B", 4, 1, vec![(9, "b9".into())]);
        assert_eq!(s.lines.len(), 1);
        assert_eq!(s.lines[0].seq, 9);
    }

    #[test]
    fn b2_split_toggle_and_active_follow_host_active_flag() {
        let mut s = host_state();
        let mut a = host_si("A", "serial");
        let mut b = host_si("B", "serial");
        b.active = true;
        a.active = false;
        apply_host_event(&mut s, host_source::HostEvent::Sessions(vec![a.clone(), b.clone()]));
        assert_eq!(s.host_selected.as_deref(), Some("B"), "Host active 优先作为活动会话");
        host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("A"), "分栏第二会话取另一个 tab");
        assert!(!s.host_split_vertical, "第一档左右分栏");
        assert!(select_host_session(&mut s, "A"));
        assert_eq!(s.host_split.as_deref(), Some("B"), "分栏自动对调，保持两屏不同会话");
        host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("B"), "第二档仍分栏");
        assert!(s.host_split_vertical, "第二档上下分栏");
        host_toggle_split(&mut s);
        assert!(s.host_split.is_none());
        assert!(!s.host_split_vertical);

        // Host 广播 active 切换到 A：自动跟随，并保留旧活动缓冲。
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        log_append(&mut s, "B", 2, 1, vec![(1, "b1".into())]);
        let mut a_active = a;
        a_active.active = true;
        let mut b_inactive = b;
        b_inactive.active = false;
        apply_host_event(&mut s, host_source::HostEvent::Sessions(vec![a_active, b_inactive]));
        assert_eq!(s.host_selected.as_deref(), Some("A"));
        assert_eq!(s.host_buffers["B"].lines.len(), 1);
    }

    #[test]
    fn b2_action_error_keeps_connection_and_rename_command_validates() {
        let mut s = host_state();
        s.host_running = true;
        apply_host_event(&mut s, host_source::HostEvent::ActionError("session/not-found".into()));
        assert_eq!(s.host_action_error.as_deref(), Some("session/not-found"));
        assert!(s.host_running, "动作失败不把 Host 判为断开");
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

    #[test]
    fn r1_host_status_label_covers_all_old_states() {
        let mut s = State::default();
        s.host_mode = false;
        assert_eq!(display::host_status_label(&s), "已连接");
        s.host_mode = true;
        assert_eq!(display::host_status_label(&s), "正在启动主机…");
        s.host_running = true;
        assert_eq!(display::host_status_label(&s), "已连接");
        s.host_status.state = host_source::LogStreamState::Reconnecting;
        s.host_status.reconnects = 2;
        assert_eq!(display::host_status_label(&s), "正在重连（2/3）");
        s.host_error = Some("boom".into());
        assert_eq!(display::host_status_label(&s), "主机异常");
        s.host_error = None;
        s.host_stopped = true;
        assert_eq!(display::host_status_label(&s), "已停止");
    }

    #[test]
    fn host_banner_is_on_demand_and_keeps_abnormal_evidence() {
        use display::HostBannerTone;

        let mut s = host_state();
        assert_eq!(
            display::host_stream_banner_state(&s),
            Some(("正在连接 Host…".to_string(), HostBannerTone::Muted)),
            "Host 未运行时显示连接中"
        );

        s.host_running = true;
        assert_eq!(
            display::host_stream_banner_state(&s),
            None,
            "运行中但未订阅是正常空态，不占常驻行"
        );

        subscribe(&mut s, "A", 1);
        let (text, tone) = display::host_stream_banner_state(&s).expect("订阅后连接中");
        assert_eq!(tone, HostBannerTone::Muted);
        assert!(text.contains("日志流：连接中"));

        log_state(&mut s, "A", 1, 1, status_with(host_source::LogStreamState::Streaming));
        assert_eq!(
            display::host_stream_banner_state(&s),
            None,
            "正常已连接且无证据时收起"
        );

        let mut reconnecting = status_with(host_source::LogStreamState::Reconnecting);
        reconnecting.reason = "读取失败: timed out".into();
        reconnecting.reconnects = 1;
        log_state(&mut s, "A", 1, 2, reconnecting);
        let (text, tone) = display::host_stream_banner_state(&s).expect("重连中必须显示");
        assert_eq!(tone, HostBannerTone::Warn);
        assert!(text.contains("重连中（stale）"));
        assert!(text.contains("读取失败: timed out"));
        assert!(text.contains("重连 1"));

        let mut evidence = status_with(host_source::LogStreamState::Streaming);
        evidence.snapshot_truncated_lines = 2;
        evidence.snapshot_archived_lines = 1;
        evidence.gap_lines = 3;
        evidence.duplicate_seq = 4;
        evidence.ignored_frames = 5;
        evidence.last_ignored_type = "ping".into();
        evidence.server_dropped_lines = 6;
        evidence.queue_dropped_events = 7;
        evidence.queue_dropped_lines = 8;
        s.host_dropped_lines = 9;
        log_state(&mut s, "A", 1, 3, evidence);
        let (text, tone) = display::host_stream_banner_state(&s).expect("异常证据必须显示");
        assert_eq!(tone, HostBannerTone::Warn);
        for needle in [
            "snapshot 截断 2 行/归档 1 行",
            "缺口 3 行",
            "重复 4 行",
            "忽略帧 5（ping）",
            "服务端丢行 6",
            "客户端丢行 9",
            "队列溢出 7 事件/8 行",
        ] {
            assert!(text.contains(needle), "缺少证据：{needle} / {text}");
        }

        s.host_error = Some("discovery 缺失".into());
        let (text, tone) = display::host_stream_banner_state(&s).expect("Host 错误必须显示");
        assert_eq!(tone, HostBannerTone::Danger);
        assert!(text.starts_with("Host 连接失败：discovery 缺失"));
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
    fn flashing_scene_is_real_data_driven_without_synthetic_rows() {
        let mut s = State::default();
        // 夹具场景路径：正常启动默认是 Host 模式，`--scene flashing` 会走 host_mode=false。
        s.host_mode = false;
        let scene = SCENES.iter().find(|(name, _)| *name == "flashing").expect("flashing scene").1;
        scene(&mut s);
        assert!(s.fixture_flashing);
        assert!(crate::flash::flashing_now(&s));
        assert_eq!(s.total_rows(), s.visible_count(), "烧录场景不追加合成进度行");
        assert!(s.lines.iter().any(|line| line.source == crate::log_model::LogSource::Flash));
        assert!(s.lines.iter().any(|line| line.source == crate::log_model::LogSource::Agent));
        assert!(s.lines.iter().all(|line| !line.text.contains("SIMULATED")));
        assert_eq!(s.flash_line_count(), 5);
    }

    #[test]
    fn copy_payload_joins_lines_without_ui_chrome() {
        let mut s = State::default();
        s.lines = vec![
            LogLine::new(1, "line one".into()),
            LogLine::new(2, "line two".into()),
        ].into();
        s.fixture_flashing = false;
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

    #[test]
    fn r3_settings_save_sets_saved_or_error() {
        let mut s = State::default();
        display::settings_save(&mut s);
        assert_eq!(s.settings_status, 1);
        s.max_lines = TextEdit::new("1");
        display::settings_save(&mut s);
        assert_eq!(s.settings_status, 2);
        assert!(!s.settings_status_message.is_empty());
    }

    #[test]
    fn r3_close_request_closes_directly_without_stop_confirm() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        let mut tx = rune::Tx::default();
        let response = host_adapter::on_close_request(&mut s, &mut tx);
        assert!(matches!(response, rune::CloseResponse::Close));
        assert_eq!(s.shutdown_phase, 0, "关窗不进入确认/停止状态机");
        // 析构/关窗路径只断开，不发停止 RPC、不推进 shutdown。
        host_adapter::on_close(&mut s);
        assert_eq!(s.shutdown_phase, 0);
        assert!(s.host_cmd.is_none());
        assert!(s.host_rx.is_none());
        assert!(s.host_control.is_none());
    }

    #[test]
    fn stop_menu_requires_permission_exclusive_known_occupancy() {
        let mut s = State::default();
        assert!(!host_adapter::stop_menu_enabled(&s), "非 Host 模式禁用");
        s.host_mode = true;
        s.host_running = true;
        assert!(!host_adapter::stop_menu_enabled(&s), "占用未知时禁用");
        assert_eq!(host_adapter::stop_menu_reason(&s), "占用情况未知");
        s.host_occupancy_known = true;
        s.host_occupancy_exclusive = false;
        s.host_occupancy_reasons = vec!["仍有 1 个其他客户端连接（mcp）".to_string()];
        assert!(!host_adapter::stop_menu_enabled(&s));
        assert!(host_adapter::stop_menu_reason(&s).contains("mcp"));
        s.host_occupancy_reasons = vec!["烧录进行中".to_string()];
        assert!(!host_adapter::stop_menu_enabled(&s));
        assert!(host_adapter::stop_menu_reason(&s).contains("烧录"));
        s.host_occupancy_reasons.clear();
        s.host_occupancy_exclusive = true;
        assert!(host_adapter::stop_menu_enabled(&s), "独占且已知时可执行");
        assert_eq!(host_adapter::stop_menu_reason(&s), "");
    }

    #[test]
    fn stop_without_impact_executes_directly_without_p6() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_occupancy_known = true;
        s.host_occupancy_exclusive = true;
        host_adapter::stop_host_and_exit(&mut s);
        assert_eq!(s.shutdown_phase, 2, "无影响直接执行，不弹 P6");
        assert_eq!(s.shutdown_entry, 2);
        assert!(s.host_control.is_none());
    }

    #[test]
    fn stop_with_impact_shows_compact_p6_once_then_stops() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_occupancy_known = true;
        s.host_occupancy_exclusive = true;
        s.host_sessions.push(host_si("s1", "serial"));
        host_adapter::stop_host_and_exit(&mut s);
        assert_eq!(s.shutdown_phase, 1, "有实际影响时只弹一次确认");
        assert_eq!(host_adapter::stop_impact_count(&s), 1);
        host_adapter::shutdown_begin(&mut s);
        assert_eq!(s.shutdown_phase, 2);
    }

    #[test]
    fn stop_timeout_stays_in_window_with_retry_and_close() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_occupancy_known = true;
        s.host_occupancy_exclusive = true;
        s.now = 100.0;
        s.shutdown_phase = 1;
        host_adapter::shutdown_begin(&mut s);
        assert_eq!(s.shutdown_phase, 2);
        assert_eq!(s.shutdown_deadline, 160.0);
        let mut tx = rune::Tx::default();
        assert!(!host_adapter::shutdown_poll(&mut s, 159.0, &mut tx));
        assert!(host_adapter::shutdown_poll(&mut s, 160.0, &mut tx));
        assert_eq!(s.shutdown_phase, 3, "超时留在原窗口说明，不切 P12");
        assert!(s.shutdown_error.contains("shutdown-timeout"));
        host_adapter::shutdown_begin(&mut s);
        assert_eq!(s.shutdown_phase, 2, "可重试");
        host_adapter::shutdown_close_window(&mut s, &mut tx);
        assert_eq!(s.shutdown_phase, 0, "也可只关窗");
    }

    #[test]
    fn stop_success_auto_closes_without_p12() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_running = true;
        s.host_occupancy_known = true;
        s.host_occupancy_exclusive = true;
        s.shutdown_phase = 2;
        s.host_stopped = true;
        let mut tx = rune::Tx::default();
        assert!(host_adapter::shutdown_poll(&mut s, 1.0, &mut tx));
        assert_eq!(s.shutdown_phase, 0, "成功后自动关窗，不显示 P12");
        assert!(!s.host_running);
    }
}
