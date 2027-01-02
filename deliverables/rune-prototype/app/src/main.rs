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

mod bench;
mod bench_live;
mod debug_takeover;
mod display;
mod event_hub;
mod flash;
mod guard;
mod history;
mod layout;
mod logic_analyzer;
mod logic_live;
mod observe;
mod persistent;
mod power;
mod projects;
mod rows;
mod serial;
mod ssh;
mod startup;
mod theme;
mod vt;
mod host_adapter;
mod host_lifecycle;
mod host_runtime;
mod host_source;
mod ui_session;
mod icons;
mod log_model;
mod terminal_replay;
mod tokens;
mod update;

use std::sync::Arc;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};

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
    PowerAnalyzer,
    PowerAnalyzerLight,
    LogicAnalyzer,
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
    NewSessionBaud,
    NewSessionModalProject,
    NewSessionModalPort,
    NewSessionModalBaud,
    NewSessionDataBits,
    NewSessionParity,
    NewSessionStopBits,
    NewSessionFlow,
    NewSessionModalAuthMode,
    NewSessionModalProfile,
    NewSessionModalBranch,
    SshProject,
    SshAuthMode,
    SshProfile,
    SendEnding,
    SendEncoding,
    SessionEditDataBits,
    SessionEditParity,
    SessionEditStopBits,
    SessionEditFlow,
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

/// 会话编辑模态的状态（右键菜单「编辑」打开）：会话名必填；串口会话另有
/// 波特率/数据位/校验/停止位/流控，SSH 会话只显示会话名。
#[derive(Clone)]
pub(crate) struct SessionEdit {
    pub(crate) session_id: String,
    pub(crate) is_serial: bool,
    pub(crate) original_name: String,
    pub(crate) name: TextEdit,
    pub(crate) original_baud: u64,
    pub(crate) baud: TextEdit,
    pub(crate) original_data_bits: u8,
    pub(crate) data_bits: u8,
    pub(crate) original_parity: String,
    pub(crate) parity: String,
    pub(crate) original_stop_bits: u8,
    pub(crate) stop_bits: u8,
    pub(crate) original_flow: String,
    pub(crate) flow: String,
    pub(crate) error: Option<String>,
    pub(crate) submitting: bool,
    pub(crate) request_id: u64,
}

/// 会话编辑本地校验通过后的提交计划（只含真正发生变化的字段）。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct SessionEditPlan {
    pub(crate) name: Option<String>,
    pub(crate) serial: Option<host_source::SerialConfigPatch>,
}

fn edit_control_char(ch: char) -> bool {
    let code = ch as u32;
    code <= 0x1f || (0x7f..=0x9f).contains(&code)
}

impl SessionEdit {
    pub(crate) fn open(session: &host_source::SessionInfo) -> Self {
        let data_bits = if matches!(session.data_bits, 5 | 6 | 7 | 8) { session.data_bits } else { 8 };
        let parity = if matches!(session.parity.as_str(), "none" | "even" | "odd") {
            session.parity.clone()
        } else {
            "none".to_string()
        };
        let stop_bits = if session.stop_bits == 2 { 2 } else { 1 };
        let flow = if session.flow == "rtscts" { "rtscts".to_string() } else { "none".to_string() };
        Self {
            session_id: session.id.clone(),
            is_serial: session.session_type != "ssh",
            original_name: session.name.trim().to_string(),
            name: TextEdit::new(session.name.clone()),
            original_baud: session.baud,
            baud: TextEdit::new(session.baud.to_string()),
            original_data_bits: data_bits,
            data_bits,
            original_parity: parity.clone(),
            parity,
            original_stop_bits: stop_bits,
            stop_bits,
            original_flow: flow.clone(),
            flow,
            error: None,
            submitting: false,
            request_id: 0,
        }
    }

    pub(crate) fn validate(&self) -> Result<SessionEditPlan, String> {
        let stripped: String = self.name.text.chars().filter(|ch| !edit_control_char(*ch)).collect();
        let name = stripped.trim().to_string();
        if name.is_empty() {
            return Err("会话名不能为空".to_string());
        }
        if name.chars().count() > 40 {
            return Err("会话名最多 40 个字符".to_string());
        }
        let name_changed = name != self.original_name;
        let mut serial = host_source::SerialConfigPatch::default();
        if self.is_serial {
            let baud_text = self.baud.text.trim();
            let baud: u64 = baud_text.parse().map_err(|_| "波特率必须是正整数".to_string())?;
            if baud == 0 {
                return Err("波特率必须是正整数".to_string());
            }
            if !matches!(self.data_bits, 5 | 6 | 7 | 8) {
                return Err("数据位必须是 5/6/7/8".to_string());
            }
            if !matches!(self.parity.as_str(), "none" | "even" | "odd") {
                return Err("校验必须是 none/even/odd".to_string());
            }
            if !matches!(self.stop_bits, 1 | 2) {
                return Err("停止位必须是 1 或 2".to_string());
            }
            if !matches!(self.flow.as_str(), "none" | "rtscts") {
                return Err("流控必须是 none/rtscts".to_string());
            }
            if baud != self.original_baud {
                serial.baud_rate = Some(baud);
            }
            if self.data_bits != self.original_data_bits {
                serial.data_bits = Some(self.data_bits);
            }
            if self.parity != self.original_parity {
                serial.parity = Some(self.parity.clone());
            }
            if self.stop_bits != self.original_stop_bits {
                serial.stop_bits = Some(self.stop_bits);
            }
            if self.flow != self.original_flow {
                serial.flow = Some(self.flow.clone());
            }
        }
        Ok(SessionEditPlan {
            name: if name_changed { Some(name) } else { None },
            serial: if serial.is_empty() { None } else { Some(serial) },
        })
    }
}

/// PR-B：确认框种类（仅人工主动接管与断开需要二次确认）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DebugConfirmKind {
    Takeover,
    Disconnect,
}

#[derive(Clone, Debug, PartialEq)]
struct DebugConfirm {
    /// 打开确认框时的完整接管目标键（会话 + 代次 + 接管 ID）。
    key: debug_takeover::DebugTakeoverKey,
    kind: DebugConfirmKind,
}

/// 一次在途接管动作：所有按钮禁用 + 「请求中」徽标；不乐观更新任何会话字段。
/// 绑定的完整隔离键（含发起时的接管 ID），迟到回执只能结算该精确目标。
#[derive(Clone, Debug, PartialEq)]
struct DebugPending {
    request_id: u64,
    key: debug_takeover::DebugTakeoverKey,
    op: String,
}

/// 结构化失败的最小展示：`{code} · {reason}`（reason 为空只显示 code）。
#[derive(Clone, Debug, PartialEq)]
struct DebugError {
    session_id: String,
    code: String,
    reason: String,
}

/// 清理未确认快照：会话关闭失败/未核验后即使离开观测列表，主区仍如实显示
/// 「清理未确认 / CPU 未知 / 占用未知」与原会话标识，不显示已断开、不自动重试。
#[derive(Clone, Debug, PartialEq)]
struct DebugCleanupFailure {
    session_id: String,
    name: String,
    project: String,
    generation: u64,
    device_ref: String,
    probe_ref: String,
    agent: String,
    code: String,
    reason: String,
}

/// 主区统一活动视图：Host 会话、Bench 闭环或实时逻辑分析仪视图。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub(crate) enum ActiveView {
    #[default]
    Host,
    Bench,
    Logic,
}

struct State {
    scene: Scene,
    dark: bool,
    sidebar_open: bool,
    /// R1（item 4-5）PR-3：侧栏宽度（默认 320，可拖 248..440，双击复位）与拖动状态。
    sidebar_width: f32,
    /// PR-3：窄窗侧栏抽屉（<960 逻辑像素时覆盖显示，不挤压主区）。
    sidebar_drawer_open: bool,
    sidebar_resizing: bool,
    sidebar_resizer_hover: bool,
    sidebar_drag_base: f32,
    /// 启动体验：Host 确认前状态未知（host_sessions_loaded=false 时不显示空态/不报在线）。
    host_sessions_loaded: bool,
    /// 最近一次可信 Host 会话快照的到达时刻（`s.now` 时钟）；未知/陈旧不得视为空闲。
    host_sessions_updated_at: Option<f64>,
    /// 更新空闲门触发的会话快照刷新节流与序号。
    host_sessions_refresh_at: f64,
    host_sessions_refresh_seq: u64,
    host_stopped: bool,
    /// 启动体验：进程启动时刻（`s.now` 时钟；首拍 poll 对齐进程启动）与分级提示状态。
    /// UI 就绪：首个 poll 已完成——本地布局已在 `State::default` 恢复、视图状态已同步，
    /// 显示后即可渲染首帧。Rune 对 `visible(false)` 建的窗口不绘制/编码首帧（`on_frame_encoded`
    /// 在隐藏期不会触发），因此这里不以出帧为前提，也不声称隐藏期已编码首帧。
    ui_ready: bool,
    /// `ui_ready` 达成的进程耗时（ms，供 `window_shown` 指标引用）。
    ui_ready_ms: f64,
    /// 主窗口已调用一次 show/open 实际显示；显示后不再重入显示等待。
    window_shown: bool,
    /// 启动显示等待原因（sessions_confirmed / timeout / failure）。
    window_shown_reason: Option<&'static str>,
    /// 启动忙碌光标状态机（仅双击正常入口启用，显示前 Busy，显示后 Normal）。
    startup_busy_cursor: startup::BusyCursorState,
    /// 重试正在进行（明确失败立即显示的条件需排除重试中）。
    host_retrying: Arc<AtomicBool>,
    startup_epoch: f64,
    startup_hint_level: startup::HintLevel,
    startup_diag_open: bool,
    startup_diag: Vec<String>,
    startup_retry_count: u32,
    startup_metrics_host_ready: bool,
    startup_metrics_sessions: bool,
    startup_metrics_log_attached: bool,
    startup_metrics_log_line: bool,
    /// 启动体验：布局持久化（生产入口启用；测试/场景/隔离路径关闭）与防抖写入。
    layout_enabled: bool,
    layout_saved: layout::Layout,
    layout_write_at: f64,
    layout_window: std::cell::Cell<(f32, f32)>,
    /// 重试入口：唤醒后台生命周期线程重新执行 Host 发现/启动。
    host_retry: Option<std::sync::mpsc::SyncSender<()>>,
    /// R1 截图夹具：非 Host 模式也渲染 host_tree（只给 --scene r1-tree-hover）。
    preview_host_tree: bool,
    /// R1（item 18）：项目展开状态（缺省展开）。
    host_project_collapsed: std::collections::HashSet<String>,
    /// PR-3：对象行展开/折叠（键 project\0objectKey；与选中路由分离）。
    host_object_collapsed: std::collections::HashSet<String>,
    host_object_expanded: std::collections::HashSet<String>,
    tree_hover_project: Option<String>,
    /// R1（item 20-22）：树行 hover / 悬停详情浮窗 / 右键菜单 / 行内改名。
    host_session_hover: Option<String>,
    hovercard_show: Option<String>,
    hovercard_pending: Option<(String, f64)>,
    hovercard_hide_at: Option<f64>,
    hovercard_anchor: (f32, f32),
    host_menu: Option<(String, f32, f32)>,
    host_rename_inline: Option<(String, TextEdit)>,
    /// 会话编辑模态（右键会话「编辑」打开）。
    session_edit: Option<SessionEdit>,
    session_edit_seq: u64,
    /// 项目分组右键菜单与原地改名（注册项目才可编辑）。
    project_menu: Option<(String, f32, f32)>,
    project_rename_inline: Option<(String, TextEdit)>,
    project_rename_seq: u64,
    host_drag_id: Option<String>,
    host_drag_from: usize,
    host_drop_id: Option<String>,
    host_optimistic: Vec<OptimisticOpen>,
    tree_search_open: bool,
    tree_search: TextEdit,
    /// R1（item 12-16）：侧栏内联新建会话草稿 / 480px 新建模态。
    /// R5 §4：项目/端口/稳定 ID/波特率都是旧版 select（下拉弹层），项目留空 = 不分组（默认）。
    new_session_stage: u8,
    new_session_project: String,
    new_session_name: TextEdit,
    new_session_port: String,
    new_session_port_name: String,
    new_session_port_stable: String,
    new_session_port_kind: String,
    new_session_stable: TextEdit,
    new_session_baud: u32,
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
    new_session_rts: bool,
    new_session_dtr: bool,
    new_session_advanced: bool,
    new_session_error: Option<SessionError>,
    new_session_connecting: bool,
    new_session_connect_at: f64,
    new_session_modal: bool,
    new_session_modal_type: u8,
    ns_seq: u64,
    /// R5 §5：新建会话打开期间每 1500ms 拉一次 `shell.ports` 的本机串口目录。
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
    /// P2：主副栏统一行缓存（RefCell 以适配 &State 视图构建）与主日志 key 拓扑版本。
    row_cache: std::cell::RefCell<rows::RowCache>,
    /// P2：终端网格（串口 VT / SSH）行缓存。
    vt_row_cache: std::cell::RefCell<rows::VtRowCache>,
    log_key_revision: u64,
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
    /// 场景/夹具显式标记（如 `--scene r1-startup`）：保留未知态首帧证据语义，
    /// 不启动真实 Host 生命周期、不等待真实确认。
    host_preview: bool,
    /// 生产生命周期句柄（拉起/附着/关闭）；只有生产 Host 模式有值。
    host_control: Option<Arc<crate::host_lifecycle::HostControl>>,
    host_running: bool,
    host_version: String,
    host_sessions: Vec<host_source::SessionInfo>,
    host_selected: Option<String>,
    /// item 346：统一主区路由；进入 Bench 闭环时暂存原 Host 选中项并清除 host_selected 显示占位。
    active_view: ActiveView,
    bench_return_host: Option<String>,
    bench_explicit_host: bool,
    host_error: Option<String>,
    /// P1：Host 事件总线（分会话独立有界队列 + 控制队列 + 公平轮转）；断开后清空。
    host_hub: Option<Arc<event_hub::EventHub>>,
    /// 订阅会话的队列溢出累计（显式按会话记账，合并进 LogStatus.queue_dropped_*）。
    host_queue_drops: std::collections::HashMap<String, event_hub::QueueDrops>,
    host_control_drops: event_hub::QueueDrops,
    /// 自上次 poll 以来被标记脏的区域（仅作局部刷新标签/是否需要提交一帧；
    /// 当前仅 LOG/SPLIT/VT 等按数据版本 memo，侧栏/顶栏/状态栏尚未逐个 memo，见 README）。
    pending_dirty: u32,
    /// 隐藏期间累积的脏区域；恢复显示时一次性重绘并对齐。
    hidden_dirty: u32,
    /// P1：用户隐藏/最小化状态（Rune on_visibility + Tx::window_visible 同步）。
    /// 启动隐藏期由 `ui_ready`/`window_shown` 区分，绝不视为用户最小化。
    window_visible: bool,
    /// Rune 唤醒器（VT 后台线程完成解析后唤醒 UI poll）。
    waker: Option<rune::Waker>,
    /// P1：自适应合帧节流与运行指标。
    next_pump_at: f64,
    perf: PerfMetrics,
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
    /// PR-3：持久会话轮次/时间线懒加载与滚动跟随状态。
    persistent: persistent::PersistentState,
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
    /// PR-B / item 243：人工主动接管的本地交互状态（确认框/在途请求/失败/清理未确认快照/扩展控制与交接摘要）。
    debug_confirm: Option<DebugConfirm>,
    debug_pending: Option<DebugPending>,
    debug_error: Option<DebugError>,
    debug_cleanup_failed: Option<DebugCleanupFailure>,
    debug_request_seq: u64,
    debug_takeover: debug_takeover::DebugTakeoverPanel,
    /// B6：每个会话当前展开的记录 key（本地 UI 状态；键为 sessionId；分栏各会话独立）。
    observe_reading: std::collections::HashMap<String, String>,
    /// B6：每个会话的记录面板是否展开（按需展开；纯本地切换，零请求）。
    observe_open: std::collections::HashMap<String, bool>,
    /// B6：历史/归档查看器状态。
    history: history::HistoryState,
    /// B6：历史/归档只读请求号。
    b6_seq: u64,
    /// 低功耗分析仪原生视图状态（方案 2）。
    power: power::PowerPanel,
    /// 持久化项目注册表（壳专用 `projects.list`/`projects.create`，与会话项目键解耦）。
    host_projects: Vec<host_source::ProjectInfo>,
    host_projects_requested: bool,
    projects_seq: u64,
    project_dialog: projects::ProjectDialog,
    /// 客户端自动更新（正式生产入口启用；策略/空闲安全门/失败回滚状态见 `update`）。
    update: update::Update,
    /// item 327：8/16-bit 数字逻辑分析仪（纯 Rune UI + 真实 Host 捕获数据；生产默认 None，禁 Mock）。
    logic_analyzer: Option<logic_analyzer::LogicAnalyzerState>,
    /// item 346 P7：真实 Host 逻辑分析仪会话状态（生产默认不可用；STOP 独立通道）。
    logic_live: logic_live::LogicLiveState,
    /// item 346 P7：直连专用 STOP 线程的独立有界通道（绕过 `host_cmd` 与 `run_commands`）。
    logic_stop_tx: Option<std::sync::mpsc::SyncSender<logic_live::LogicStopRequest>>,
    /// item 346：目标板卡四通道前端状态；生产默认无 provider = 显式不可用，不静默回退模拟数据。
    bench: bench::BenchUi,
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

    /// item 346：从侧栏/通道行进入目标板卡闭环主视图；暂存并清除 Host 选中占位，
    /// 保证 Host 会话选中时点击 bench/channel 行也能真正切换主区渲染。
    pub(crate) fn enter_bench_closure(
        &mut self,
        bench_id: Option<&str>,
        channel: Option<bench::BindingRole>,
    ) {
        if let Some(id) = bench_id {
            self.bench.select_bench(id);
        }
        if let Some(role) = channel {
            self.bench.select_channel(role);
        }
        if self.active_view != ActiveView::Bench || self.host_selected.is_some() {
            self.bench_return_host = self.host_selected.take();
        }
        self.active_view = ActiveView::Bench;
        self.bench_explicit_host = false;
        self.host_selected = None;
        self.sidebar_drawer_open = false;
    }

    /// item 346：从 Bench 闭环返回 Host 视图（恢复进入前的 Host 选中项）。
    pub(crate) fn return_to_host(&mut self) {
        self.active_view = ActiveView::Host;
        self.bench_explicit_host = true;
        if self.host_selected.is_none() {
            self.host_selected = self.bench_return_host.take();
        }
    }

    pub(crate) fn open_logic_view(&mut self) {
        if self.active_view == ActiveView::Host {
            self.bench_return_host = self.host_selected.clone();
        }
        self.active_view = ActiveView::Logic;
        self.bench_explicit_host = true;
    }

    /// 解析当前唯一确定的已校验项目键（绝不静默猜测多项目，也不回落 `uncategorized`）。
    /// 若已选中的会话显式携带 `uncategorized` 或非法 `projectKey`，一律 fail-closed 返回 `None`。
    pub(crate) fn active_project_key(&self) -> Option<String> {
        if ui_session::connected() { return ui_session::selected(); }
        let valid = |k: &str| {
            !k.is_empty()
                && k != "uncategorized"
                && bench::validate_project_key_strict(k).is_ok()
        };
        if let Some(id) = self.host_selected.as_deref() {
            if let Some(sess) = self.host_sessions.iter().find(|h| h.id == id) {
                if valid(&sess.project_key) {
                    return Some(sess.project_key.clone());
                }
                if !sess.project_key.is_empty() {
                    return None;
                }
            }
        }
        if valid(self.bench.active_project_key()) {
            return Some(self.bench.active_project_key().to_string());
        }
        if let Some(pk) = self.logic_live.project_key.as_deref() {
            if valid(pk) {
                return Some(pk.to_string());
            }
        }
        if self.host_projects.len() == 1 && valid(&self.host_projects[0].key) {
            return Some(self.host_projects[0].key.clone());
        }
        None
    }

    /// 切换逻辑分析仪项目上下文：项目键变化时同步清空旧波形 `logic_analyzer`，防止跨项目泄漏。
    pub(crate) fn set_logic_project(&mut self, project_key: &str) {
        let changed = self.logic_live.project_key.as_deref() != Some(project_key);
        self.logic_live.set_project_key(project_key);
        if changed {
            self.logic_analyzer = None;
        }
    }

    /// 标记受影响区域为脏：记录本次待刷新区域标签（是否重绘由数据版/待刷新位决定）。
    pub(crate) fn mark_dirty(&mut self, regions: u32) {
        self.pending_dirty |= regions;
    }

    /// P2：每帧开始同步主题（主题切换清理依赖主题的已构建行元素）。
    pub(crate) fn begin_render_frame(&self, dark: bool) {
        self.row_cache.borrow_mut().begin_frame(dark);
        self.vt_row_cache.borrow_mut().begin_frame(dark);
    }

    /// P2：会话切换/清空时清空日志行缓存（主副栏共用）。
    pub(crate) fn clear_log_row_cache(&self) {
        self.row_cache.borrow_mut().clear();
    }

    /// P1：用户隐藏/最小化切换。隐藏时只暂停非必要绘制（poll 不返回 changed、不请求即时帧），
    /// 采集/解析/状态应用继续；恢复显示时标记全部区域并从当前缓冲/快照同步重绘。
    /// 启动隐藏期不经过这里（`!window_shown` 时忽略可见性变化）：显示前保持 `window_visible=true`，
    /// 隐藏时不绘制（Rune 隐藏窗口不出帧），显示后由 `tx.window_visible()` 正常驱动暂停/恢复。
    pub(crate) fn set_window_visible(&mut self, visible: bool, tx: &mut rune::Tx) {
        if self.window_visible == visible || !self.window_shown {
            return;
        }
        self.window_visible = visible;
        if visible {
            self.perf.show_count = self.perf.show_count.saturating_add(1);
            let dirty = self.hidden_dirty | region::ALL;
            self.hidden_dirty = 0;
            self.next_pump_at = 0.0;
            self.mark_dirty(dirty);
            self.perf.render_ticks = self.perf.render_ticks.saturating_add(1);
            // 恢复显示：立即对齐当前状态重绘（隐藏期间的缓冲/解析结果已持续应用）。
            tx.instant();
            tx.request_poll();
        } else {
            self.perf.hide_count = self.perf.hide_count.saturating_add(1);
            self.hidden_dirty = 0;
        }
    }

    /// 把 EventHub 的按会话/控制队列溢出累计值合并进可见状态（不静默丢）。
    pub(crate) fn apply_queue_drops(
        &mut self,
        drops: &[(String, event_hub::QueueDrops)],
        control: event_hub::QueueDrops,
    ) -> bool {
        let mut changed = false;
        for (id, stats) in drops {
            let previous = self
                .host_queue_drops
                .get(id)
                .copied()
                .unwrap_or_default();
            let merged = event_hub::QueueDrops {
                dropped_events: previous.dropped_events.max(stats.dropped_events),
                dropped_lines: previous.dropped_lines.max(stats.dropped_lines),
            };
            if merged != previous {
                self.host_queue_drops.insert(id.clone(), merged);
                self.perf.queue_dropped_events_total = self
                    .perf
                    .queue_dropped_events_total
                    .saturating_add(merged.dropped_events - previous.dropped_events);
                self.perf.queue_dropped_lines_total = self
                    .perf
                    .queue_dropped_lines_total
                    .saturating_add(merged.dropped_lines - previous.dropped_lines);
                self.merge_drops_into_status(id, merged);
                crate::ssh::note_queue_overflow(self, id, merged);
                changed = true;
            }
        }
        let previous = self.host_control_drops;
        let mut control_changed = false;
        if control.dropped_events > previous.dropped_events {
            self.host_control_drops.dropped_events = control.dropped_events;
            self.perf.queue_dropped_events_total = self
                .perf
                .queue_dropped_events_total
                .saturating_add(control.dropped_events - previous.dropped_events);
            control_changed = true;
        }
        if control.dropped_lines > previous.dropped_lines {
            self.host_control_drops.dropped_lines = control.dropped_lines;
            self.perf.queue_dropped_lines_total = self
                .perf.queue_dropped_lines_total
                .saturating_add(control.dropped_lines - previous.dropped_lines);
            control_changed = true;
        }
        if control_changed {
            // 控制队列溢出必须可见（横幅证据由 host_control_drops 汇总）。
            changed = true;
        }
        if changed {
            self.mark_dirty(region::STATUS | region::SIDEBAR | region::LOG | region::SPLIT | region::TOPBAR | region::TERMINAL);
        }
        changed
    }

    fn merge_drops_into_status(&mut self, session_id: &str, drops: event_hub::QueueDrops) {
        let apply = |status: &mut host_source::LogStatus| {
            status.queue_dropped_events = status.queue_dropped_events.max(drops.dropped_events);
            status.queue_dropped_lines = status.queue_dropped_lines.max(drops.dropped_lines);
        };
        if self.host_selected.as_deref() == Some(session_id) {
            apply(&mut self.host_status);
        } else if let Some(buffer) = self.host_buffers.get_mut(session_id) {
            apply(&mut buffer.host_status);
        }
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
    /// P2：分栏虚拟行 key 拓扑版本（仅在行集合/顺序变化时递增，状态变化不递增）。
    lines_revision: u64,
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
            lines_revision: 0,
        }
    }
}

const TOTAL_LINES: usize = 1000;
const LINE_BYTES: usize = 78;
const MAX_LINES: usize = 2000;
/// 脏区域位（P1 局部刷新）：事件只标记受影响区域，view 用对应区域版本/数据版本做 memo。
pub(crate) mod region {
    pub(crate) const TOPBAR: u32 = 1 << 0;
    pub(crate) const SIDEBAR: u32 = 1 << 1;
    pub(crate) const LOG: u32 = 1 << 2;
    pub(crate) const SPLIT: u32 = 1 << 3;
    pub(crate) const TERMINAL: u32 = 1 << 4;
    pub(crate) const STATUS: u32 = 1 << 5;
    pub(crate) const SEND: u32 = 1 << 6;
    pub(crate) const OVERLAY: u32 = 1 << 7;
    pub(crate) const OBSERVE: u32 = 1 << 8;
    pub(crate) const COUNT: usize = 9;
    pub(crate) const ALL: u32 = (1 << COUNT) - 1;
}

/// P1 运行期指标（供回归与隔离运行取证；不参与渲染）。
#[derive(Clone, Debug)]
pub(crate) struct PerfMetrics {
    pub(crate) drains: u64,
    pub(crate) events_applied: u64,
    pub(crate) lines_applied: u64,
    pub(crate) gated_polls: u64,
    pub(crate) hidden_polls: u64,
    pub(crate) hidden_events_applied: u64,
    pub(crate) hide_count: u64,
    pub(crate) show_count: u64,
    pub(crate) max_backlog_events: usize,
    pub(crate) max_backlog_lines: usize,
    pub(crate) last_backlog_events: usize,
    pub(crate) last_events_drained: usize,
    pub(crate) last_lines_drained: usize,
    pub(crate) last_apply_ms: f64,
    pub(crate) arrival_rate_per_s: f64,
    pub(crate) last_pressure: event_hub::Pressure,
    pub(crate) last_refresh_interval: f64,
    pub(crate) coalesced_batches: u64,
    pub(crate) max_batch_lines: usize,
    pub(crate) queue_dropped_events_total: u64,
    pub(crate) queue_dropped_lines_total: u64,
    pub(crate) last_drain_published_events: u64,
    pub(crate) last_drain_published_lines: u64,
    pub(crate) last_drain_at: f64,
    pub(crate) render_ticks: u64,
    /// 可选的 P1 指标日志上次输出时刻（仅设置 SKYLIGHT_P1_METRICS 时使用）。
    pub(crate) metrics_log_at: f64,
}

impl Default for PerfMetrics {
    fn default() -> Self {
        Self {
            drains: 0,
            events_applied: 0,
            lines_applied: 0,
            gated_polls: 0,
            hidden_polls: 0,
            hidden_events_applied: 0,
            hide_count: 0,
            show_count: 0,
            max_backlog_events: 0,
            max_backlog_lines: 0,
            last_backlog_events: 0,
            last_events_drained: 0,
            last_lines_drained: 0,
            last_apply_ms: 0.0,
            arrival_rate_per_s: 0.0,
            last_pressure: event_hub::Pressure::Low,
            last_refresh_interval: 0.0,
            coalesced_batches: 0,
            max_batch_lines: 0,
            queue_dropped_events_total: 0,
            queue_dropped_lines_total: 0,
            last_drain_published_events: 0,
            last_drain_published_lines: 0,
            last_drain_at: 0.0,
            render_ticks: 0,
            metrics_log_at: 0.0,
        }
    }
}
/// R5 §5：与旧版 `PORT_POLL_INTERVAL_MS` 同口径（1500ms）。
const PORT_POLL_INTERVAL_S: f64 = 1.5;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EntryMode {
    host_legacy: bool,
    host_mode: bool,
}

fn parse_perf_feed(raw: Option<&str>) -> f64 {
    raw.and_then(|value| value.parse::<f64>().ok())
        .filter(|value| *value > 0.0)
        .unwrap_or(0.0)
}

/// 入口模式（纯函数）：正常启动为生产 Host 入口；`--scene` / `SKYLIGHT_SOURCE=fixture` /
/// 性能夹具是确定性夹具（不接真实 Host、不读写用户布局）；`SKYLIGHT_SOURCE=host` 保留旧隔离只读路径。
fn entry_mode_from(source: &str, scene_requested: bool, perf_feed: f64) -> EntryMode {
    // 生产入口：正常启动（无 --scene/无测试 env）就是 Host 模式。
    // 保留两种测试路径：SKYLIGHT_SOURCE=host（旧隔离只读）与 --scene /
    // SKYLIGHT_SOURCE=fixture / 性能夹具（确定性夹具，用于视觉与性能证据）。
    let host_legacy = source.eq_ignore_ascii_case("host");
    let host_mode = host_legacy
        || (!scene_requested
            && !source.eq_ignore_ascii_case("fixture")
            && perf_feed == 0.0);
    EntryMode { host_legacy, host_mode }
}

fn entry_mode() -> EntryMode {
    let source = std::env::var("SKYLIGHT_SOURCE").unwrap_or_default();
    let scene_requested = std::env::args().skip(1).any(|arg| {
        arg == "--scene" || arg.starts_with("--scene=")
    });
    let raw_perf = std::env::var("SKYLIGHT_PERF_FEED").ok();
    entry_mode_from(&source, scene_requested, parse_perf_feed(raw_perf.as_deref()))
}

/// 窗口级请求序号种子：时间、进程与进程内计数混合，避免窗口/进程重启后序号归零
/// 与同一 Host 的幂等台账撞键；同一待决动作重试沿用已生成的 request_id。
fn debug_request_seed() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let pid = std::process::id() as u64;
    let count = NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut mixed = now ^ pid.rotate_left(32) ^ count.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    mixed ^= mixed >> 31;
    if mixed == 0 { 1 } else { mixed }
}

impl Default for State {
    fn default() -> Self {
        let perf_feed = parse_perf_feed(std::env::var("SKYLIGHT_PERF_FEED").ok().as_deref());
        let mode = entry_mode();
        // 生产入口：正常启动（无 --scene/无测试 env）就是 Host 模式。
        // 保留两种测试路径：SKYLIGHT_SOURCE=host（旧隔离只读）与 --scene /
        // SKYLIGHT_SOURCE=fixture / 性能夹具（确定性夹具，用于视觉与性能证据）。
        let host_legacy = mode.host_legacy;
        let host_mode = mode.host_mode;
        let recording = terminal_replay::load_recording();
        let layout_enabled = layout::enabled(host_mode, host_legacy, cfg!(test));
        // R3 61：生产入口启动先读持久化外观（旧 shell/theme.js:34-40）；场景夹具/测试不用文件。
        let persisted_appearance = if host_mode && !cfg!(test) {
            crate::theme::load_mode()
        } else {
            None
        };
        let appearance_choice = match persisted_appearance {
            Some(mode) => mode,
            None if host_mode => crate::theme::MODE_SYSTEM,
            None => 1,
        };
        let dark = match appearance_choice {
            crate::theme::MODE_LIGHT => false,
            crate::theme::MODE_DARK => true,
            _ => true,
        };
        let mut state = Self {
            scene: Scene::LogActive,
            dark,
            sidebar_open: true,
            sidebar_width: 320.0,
            sidebar_drawer_open: false,
            sidebar_resizing: false,
            sidebar_resizer_hover: false,
            sidebar_drag_base: 320.0,
            host_sessions_loaded: false,
            host_sessions_updated_at: None,
            host_sessions_refresh_at: 0.0,
            host_sessions_refresh_seq: 0,
            host_stopped: false,
            ui_ready: false,
            ui_ready_ms: 0.0,
            window_shown: false,
            window_shown_reason: None,
            startup_busy_cursor: startup::BusyCursorState::Normal,
            host_retrying: Arc::new(AtomicBool::new(false)),
            startup_epoch: f64::NAN,
            startup_hint_level: startup::HintLevel::None,
            startup_diag_open: false,
            startup_diag: Vec::new(),
            startup_retry_count: 0,
            startup_metrics_host_ready: false,
            startup_metrics_sessions: false,
            startup_metrics_log_attached: false,
            startup_metrics_log_line: false,
            layout_enabled,
            layout_saved: layout::Layout::default(),
            layout_write_at: 0.0,
            layout_window: std::cell::Cell::new((1280.0, 820.0)),
            host_retry: None,
            preview_host_tree: false,
            host_project_collapsed: std::collections::HashSet::new(),
            host_object_collapsed: std::collections::HashSet::new(),
            host_object_expanded: std::collections::HashSet::new(),
            tree_hover_project: None,
            host_session_hover: None,
            hovercard_show: None,
            hovercard_pending: None,
            hovercard_hide_at: None,
            hovercard_anchor: (0.0, 0.0),
            host_menu: None,
            host_rename_inline: None,
            session_edit: None,
            session_edit_seq: 0,
            project_menu: None,
            project_rename_inline: None,
            project_rename_seq: 0,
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
            row_cache: std::cell::RefCell::new(rows::RowCache::new(
                rows::ROW_CACHE_CAPACITY,
                rows::CONTENT_CACHE_CAPACITY,
            )),
            vt_row_cache: std::cell::RefCell::new(rows::VtRowCache::new(
                rows::VT_ROW_CACHE_CAPACITY,
            )),
            log_key_revision: 0,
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
            host_preview: false,
            host_control: None,
            host_running: false,
            host_version: String::new(),
            host_sessions: Vec::new(),
            host_selected: None,
            active_view: ActiveView::Host,
            bench_return_host: None,
            bench_explicit_host: false,
            host_error: None,
            host_hub: None,
            host_queue_drops: std::collections::HashMap::new(),
            host_control_drops: event_hub::QueueDrops::default(),
            pending_dirty: 0,
            hidden_dirty: 0,
            window_visible: true,
            waker: None,
            next_pump_at: 0.0,
            perf: PerfMetrics::default(),
            host_subscriptions: std::collections::HashMap::new(),
            host_tabs: Vec::new(),
            host_split: None,
            host_split_vertical: false,
            host_buffers: std::collections::HashMap::new(),
            host_cmd: None,
            host_action_error: None,
            host_rename: None,
            logic_analyzer: None,
            logic_live: logic_live::LogicLiveState::default(),
            logic_stop_tx: None,
            bench: bench::BenchUi::unavailable(),
            persistent: persistent::PersistentState::default(),
            host_connection: 0,
            host_status: host_source::LogStatus::default(),
            host_dropped_lines: 0,
            host_stale_discarded: 0,
            observe: observe::Store::default(),
            debug_confirm: None,
            debug_pending: None,
            debug_error: None,
            debug_cleanup_failed: None,
            debug_request_seq: debug_request_seed(),
            debug_takeover: debug_takeover::DebugTakeoverPanel::default(),
            observe_reading: std::collections::HashMap::new(),
            observe_open: std::collections::HashMap::new(),
            history: history::HistoryState::default(),
            b6_seq: 0,
            power: power::PowerPanel::default(),
            host_projects: Vec::new(),
            host_projects_requested: false,
            projects_seq: 0,
            project_dialog: projects::ProjectDialog::default(),
            update: update::Update::default(),
        };
        // 首帧布局恢复（≤500ms 目标：同步小文件读取）：只恢复布局 id，不等待 Host 确认。
        // 损坏/缺失回默认；恢复的会话在 Host 确认前按未知态展示，确认后按 sessions.list 对账。
        if state.layout_enabled {
            let loaded = layout::load();
            let restored = loaded.is_some();
            if let Some(loaded) = &loaded {
                layout::apply(&mut state, loaded);
            }
            state.layout_saved = layout::snapshot(&state, state.layout_window.get());
            startup::emit(
                "layout_restored",
                &[
                    ("restored", restored.to_string()),
                    ("tabs", state.host_tabs.len().to_string()),
                    ("selected", state.host_selected.clone().unwrap_or_default()),
                    ("sidebar_open", state.sidebar_open.to_string()),
                    ("width", format!("{:.0}", state.sidebar_width)),
                    ("split", state.host_split.clone().unwrap_or_default()),
                    ("vertical", state.host_split_vertical.to_string()),
                    (
                        "window",
                        format!(
                            "{:.0}x{:.0}",
                            state.layout_window.get().0, state.layout_window.get().1
                        ),
                    ),
                ],
            );
        }
        state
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
        project_key: String::new(),
        object_key: String::new(),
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

#[cfg(test)]
fn la_scene_base(
    s: &mut State,
    width: logic_analyzer::LogicWidth,
    split: Option<&str>,
    split_vertical: bool,
    dark: bool,
) {
    s.scene = Scene::LogicAnalyzer;
    s.dark = dark;
    s.host_mode = true;
    s.host_preview = true;
    s.host_running = true;
    s.host_sessions_loaded = true;
    s.host_sessions = vec![
        r1_scene_session(
            "logic-test-1",
            "Logic Test Session",
            "TEST",
            0,
            "TestProject",
            "logic",
            "open",
            "online",
            "human",
            "",
            1730000000000.0,
        ),
        r1_scene_session(
            "s2",
            "串口日志镜像 (模拟)",
            "SIM_UART",
            115200,
            "TestProject",
            "serial",
            "open",
            "online",
            "human",
            "",
            1730000000000.0,
        ),
    ];
    s.host_tabs = vec!["logic-test-1".to_string(), "s2".to_string()];
    s.host_selected = Some("logic-test-1".to_string());
    s.host_split = split.map(str::to_string);
    s.host_split_vertical = split_vertical;
    let mut b = SessionBuffer::default();
    b.lines = (0..24u64).map(fixture_line_entry).collect();
    b.next_seq = 24;
    s.host_buffers.insert("s2".to_string(), b);
    s.logic_analyzer = Some(logic_analyzer::LogicAnalyzerState::mock(width));
    s.selected = true;
    s.tab_open = true;
    s.live = false;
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
    ("la8", |s| {
        #[cfg(test)]
        la_scene_base(s, logic_analyzer::LogicWidth::Bits8, None, false, true);
        #[cfg(not(test))]
        { s.scene = Scene::LogicAnalyzer; s.host_mode = true; s.logic_analyzer = None; }
    }),
    ("la16", |s| {
        #[cfg(test)]
        la_scene_base(s, logic_analyzer::LogicWidth::Bits16, None, false, true);
        #[cfg(not(test))]
        { s.scene = Scene::LogicAnalyzer; s.host_mode = true; s.logic_analyzer = None; }
    }),
    ("la-light", |s| {
        #[cfg(test)]
        la_scene_base(s, logic_analyzer::LogicWidth::Bits8, None, false, false);
        #[cfg(not(test))]
        { s.scene = Scene::LogicAnalyzer; s.dark = false; s.host_mode = true; s.logic_analyzer = None; }
    }),
    ("la-split-h", |s| {
        #[cfg(test)]
        la_scene_base(s, logic_analyzer::LogicWidth::Bits8, Some("s2"), false, true);
        #[cfg(not(test))]
        { s.scene = Scene::LogicAnalyzer; s.host_mode = true; s.logic_analyzer = None; }
    }),
    ("la-split-v", |s| {
        #[cfg(test)]
        la_scene_base(s, logic_analyzer::LogicWidth::Bits8, Some("s2"), true, true);
        #[cfg(not(test))]
        { s.scene = Scene::LogicAnalyzer; s.host_mode = true; s.logic_analyzer = None; }
    }),
    ("r1-startup", |s| {
        // 启动体验场景：Host 尚未确认（未知态）首帧——顶栏/侧栏骨架/内容骨架完整框架，
        // 不再有「正在启动主机…」整页等待占位。
        s.scene = Scene::Idle;
        s.host_mode = true;
        s.host_legacy = false;
        s.host_preview = true;
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_error = None;
        s.host_stopped = false;
        s.host_sessions.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.host_split = None;
        s.host_split_vertical = false;
        s.selected = false;
        s.tab_open = false;
        s.live = false;
        s.auto_scroll = false;
        s.pin_bottom = false;
        s.pending_bottom = false;
        s.startup_epoch = 0.0;
        s.now = 0.0;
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
    ("power-analyzer", |s| {
        s.host_mode = false;
        s.scene = Scene::PowerAnalyzer;
        s.dark = true;
        s.appearance_choice = crate::theme::MODE_DARK;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
    }),
    ("power-analyzer-light", |s| {
        s.host_mode = false;
        s.scene = Scene::PowerAnalyzerLight;
        s.dark = false;
        s.appearance_choice = crate::theme::MODE_LIGHT;
        s.selected = true;
        s.tab_open = true;
        s.live = false;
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
            crate::history::HistoryLine::legacy(Some(1730000001000.0), "rx", "boot ok\n"),
            crate::history::HistoryLine::legacy(Some(1730000002000.0), "tx", "help\n"),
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
            .map(|i| {
                let source = if i % 3 == 0 { "rx" } else { "tx" };
                crate::history::HistoryLine::legacy(
                    Some(1730000000000.0 + i as f64 * 1000.0),
                    source,
                    format!("log line {i} payload\n"),
                )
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
            crate::history::HistoryLine::legacy(Some(1730000001000.0), "rx", "boot ok\n"),
            crate::history::HistoryLine::legacy(Some(1730000002000.0), "tx", "help\n"),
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
            .map(|i| {
                let source = if i % 3 == 0 { "rx" } else { "tx" };
                crate::history::HistoryLine::legacy(
                    Some(1730000000000.0 + i as f64 * 1000.0),
                    source,
                    format!("log line {i} payload\n"),
                )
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
            .map(|i| {
                let source = if i % 3 == 0 { "rx" } else { "tx" };
                crate::history::HistoryLine::legacy(
                    Some(1730000000000.0 + i as f64 * 1000.0),
                    source,
                    format!("log line {i} payload\n"),
                )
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

/// P1：隐藏/最小化切换钩子（Rune `on_visibility`：隐藏、最小化、被完全遮挡均触发）。
pub(crate) fn window_visibility(s: &mut State, visible: bool, tx: &mut rune::Tx) {
    s.set_window_visible(visible, tx);
}

fn poll(s: &mut State, now: f64, tx: &mut rune::Tx) -> bool {
    s.now = now;
    // 启动提示从进程启动起算：首拍把 `now` 时钟对齐到 PROCESS_START 的实际经过时间。
    if !s.startup_epoch.is_finite() {
        let process = PROCESS_START
            .get()
            .map(|start| start.elapsed().as_secs_f64())
            .unwrap_or(now);
        s.startup_epoch = now - process;
    }
    // 隐藏/最小化：on_visibility 钩子为主，这里用 Tx::window_visible 兜底同步。
    let tx_visible = tx.window_visible();
    if tx_visible != s.window_visible {
        s.set_window_visible(tx_visible, tx);
    }
    // 启动隐藏期不能当成「用户最小化」而暂停绘制状态同步：`set_window_visible` 在
    // `!window_shown` 时忽略 hide 请求，s.window_visible 保持 true；显示后则由 s.window_visible
    // 正常驱动用户隐藏/最小化暂停（隐藏窗口本身不出帧，首帧在显示后绘制）。
    let visible = s.window_visible;
    // 上一轮/恢复显示标记的脏区域先并入本次结果；隐藏期间累积到 hidden_dirty，恢复后一次重绘。
    let mut changed = if visible {
        std::mem::take(&mut s.pending_dirty) != 0
    } else {
        s.hidden_dirty |= std::mem::take(&mut s.pending_dirty);
        false
    };
    // R3 51 / AUD-0406：改名 3s 无回执 → 回滚 + 失败竖条 + 追加一条 toast（旧 rename.js: 3s/4s）。
    if s.rename_pending.is_some() && now >= s.rename_pending_at {
        if let Some(id) = s.rename_pending.take() {
            s.rename_failed = Some(id.clone());
            let toast = s.push_rename_toast("改名失败", "未收到主机回执".to_string(), true, id, now);
            let _ = toast;
            s.mark_dirty(region::OVERLAY | region::SIDEBAR);
            changed = true;
        }
    }
    // 每条 toast 各自 4s 到期移除；下一个唤醒点取最早 deadline。
    if !s.rename_toasts.is_empty() {
        let before = s.rename_toasts.len();
        s.rename_toasts.retain(|toast| now < toast.deadline);
        if s.rename_toasts.len() != before {
            s.mark_dirty(region::OVERLAY);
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
            s.mark_dirty(region::LOG | region::STATUS | region::SEND);
            changed = true;
        } else {
            tx.wake_at(s.copy_deadline);
        }
    }
    let (handoff_copy_changed, handoff_copy_next) =
        s.debug_takeover.expire_handoff_copy(now);
    if handoff_copy_changed {
        s.mark_dirty(region::LOG | region::OBSERVE);
        changed = true;
    }
    if let Some(deadline) = handoff_copy_next {
        tx.wake_at(deadline);
    }
    // R1（item 21）：悬停详情浮窗 0.8s 延迟 / 200ms 宽限。
    if let Some((id, due)) = s.hovercard_pending.clone() {
        if now >= due {
            s.hovercard_pending = None;
            if s.host_session_hover.as_deref() == Some(id.as_str()) {
                s.hovercard_show = Some(id);
                s.mark_dirty(region::OVERLAY | region::SIDEBAR);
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
                s.mark_dirty(region::OVERLAY | region::SIDEBAR);
                changed = true;
            }
        } else {
            tx.wake_at(due);
        }
    }
    // P1：从 EventHub 公平取事件（每会话独立队列、轮转配额、有界总预算、按负载自适应合帧）。
    if let Some(hub) = s.host_hub.clone() {
        let depth = hub.depth();
        let (pressure, limits) = event_hub::adaptive_limits(
            depth,
            s.perf.arrival_rate_per_s,
            s.perf.last_apply_ms,
        );
        // 积压压力下按 refresh_interval 降频：waker 风暴期间只做轻量轮询，等到下一泵送时刻。
        let gate = pressure != event_hub::Pressure::Low
            && s.next_pump_at > 0.0
            && now < s.next_pump_at;
        if gate {
            s.perf.gated_polls = s.perf.gated_polls.saturating_add(1);
            tx.wake_at(s.next_pump_at);
        } else {
            hub.clear_wake();
            let started = Instant::now();
            let result = hub.drain(&limits);
            s.perf.drains = s.perf.drains.saturating_add(1);
            s.perf.last_backlog_events = result.depth_before.total_events();
            s.perf.max_backlog_events = s.perf.max_backlog_events.max(result.depth_before.total_events());
            s.perf.max_backlog_lines = s.perf.max_backlog_lines.max(result.depth_before.session_lines);
            s.perf.last_pressure = pressure;
            s.perf.last_refresh_interval = limits.refresh_interval;
            if s.perf.last_drain_at > 0.0 {
                let elapsed = (now - s.perf.last_drain_at).max(1.0 / 60.0);
                let delta = result
                    .published_events
                    .saturating_sub(s.perf.last_drain_published_events) as f64;
                let instant_rate = delta / elapsed;
                s.perf.arrival_rate_per_s = if s.perf.arrival_rate_per_s <= 0.0 {
                    instant_rate
                } else {
                    s.perf.arrival_rate_per_s * 0.7 + instant_rate * 0.3
                };
            }
            s.perf.last_drain_published_events = result.published_events;
            s.perf.last_drain_published_lines = result.published_lines;
            s.perf.last_drain_at = now;

            let has_remaining = result.has_remaining();
            let mut drained_events = 0usize;
            let mut drained_lines = 0usize;
            let mut largest_batch = 0usize;
            let mut coalesced = 0usize;
            for event in result.control {
                apply_host_event(s, event);
                drained_events += 1;
            }
            for batch in result.sessions {
                coalesced += batch.source_events.saturating_sub(batch.events.len());
                largest_batch = largest_batch.max(batch.lines);
                drained_events += batch.source_events;
                drained_lines += batch.lines;
                for event in batch.events {
                    apply_host_event(s, event);
                }
            }
            s.perf.coalesced_batches = s
                .perf
                .coalesced_batches
                .saturating_add(coalesced as u64);
            s.perf.max_batch_lines = s.perf.max_batch_lines.max(largest_batch);
            s.perf.events_applied = s.perf.events_applied.saturating_add(drained_events as u64);
            s.perf.lines_applied = s.perf.lines_applied.saturating_add(drained_lines as u64);
            s.perf.last_events_drained = drained_events;
            s.perf.last_lines_drained = drained_lines;
            if !visible {
                s.perf.hidden_events_applied = s
                    .perf
                    .hidden_events_applied
                    .saturating_add(drained_events as u64);
            }
            s.apply_queue_drops(&result.drops, result.control_drops);
            let apply_ms = started.elapsed().as_secs_f64() * 1000.0;
            s.perf.last_apply_ms = apply_ms;
            let (next_pressure, next_limits) = event_hub::adaptive_limits(
                result.depth_after,
                s.perf.arrival_rate_per_s,
                apply_ms,
            );
            s.perf.last_pressure = next_pressure;
            s.perf.last_refresh_interval = next_limits.refresh_interval;
            if has_remaining {
                let interval = next_limits.refresh_interval.max(1.0 / 60.0);
                s.next_pump_at = now + interval;
                tx.wake_at(s.next_pump_at);
            } else {
                s.next_pump_at = 0.0;
            }
        }
    }
    // 启动提示：隐藏 ≤2s 期间不显示提示；超时 show 后按 3s/10s 自进程启动起算。
    let hint_level = startup::hint_level(s);
    if hint_level != s.startup_hint_level {
        s.startup_hint_level = hint_level;
        s.mark_dirty(region::ALL);
    }
    if s.host_mode && startup::phase(s) == startup::Phase::Starting {
        if let Some(due) = startup::next_wake(s) {
            tx.wake_at(due);
        }
    }
    // 布局防抖落盘：变更后 250ms 写入；关闭窗口时由 on_close/on_close_request 同步兜底。
    if s.layout_enabled {
        let current = layout::snapshot(s, s.layout_window.get());
        if current != s.layout_saved {
            if s.layout_write_at <= 0.0 {
                s.layout_write_at = now + 0.25;
                tx.wake_at(s.layout_write_at);
            } else if now >= s.layout_write_at {
                if layout::save(&current) {
                    s.layout_saved = current;
                }
                s.layout_write_at = 0.0;
            } else {
                tx.wake_at(s.layout_write_at);
            }
        } else if s.layout_write_at > 0.0 {
            s.layout_write_at = 0.0;
        }
    }
    // 项目注册表：Host 确认后拉一次（启动时/重连后；创建成功后再刷新）。
    if s.host_mode
        && startup::confirmed(s)
        && s.host_cmd.is_some()
        && !s.host_projects_requested
    {
        let request_id = s.projects_seq + 1;
        if let Some(command_tx) = &s.host_cmd {
            if command_tx
                .try_send(host_source::HostCommand::ProjectsList { request_id })
                .is_ok()
            {
                s.projects_seq = request_id;
                // N4：仅在启动/重连/创建后请求一次并保持 latch；响应到达后不再清 false，
                // 否则下一帧立刻重发 ProjectsList 形成永久控制事件/重绘回环。
                s.host_projects_requested = true;
            }
        }
    }
    // R5 §5：新建会话卡/480 模态的串口步骤打开期间，每 1500ms 请求一次 `shell.ports`。
    let serial_draft_ports = (s.new_session_open && s.new_session_stage == 1)
        || (s.new_session_modal && s.new_session_modal_type == 0);
    if s.host_mode && serial_draft_ports && s.host_cmd.is_some() && startup::can_operate(s) {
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
            s.mark_dirty(region::SIDEBAR | region::OVERLAY | region::STATUS);
            changed = true;
        } else if s.now >= s.new_session_connect_at {
            s.new_session_connecting = false;
            s.new_session_error = Some(SessionError::message("连接超时：Host 未回报会话"));
            s.mark_dirty(region::SIDEBAR | region::OVERLAY | region::STATUS);
            changed = true;
        } else {
            tx.wake_at(s.new_session_connect_at);
        }
    }
    ssh::sync(s);
    serial::sync_draft(s);
    flash::sync(s);
    let _ = ssh::poll_worker(s);
    // 客户端自动更新：仅正式生产入口启用；调试/烧录/采集中只延后，不弹审批确认。
    crate::update::poll(s, now, tx);
    if s.pending_bottom && visible {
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
                s.mark_dirty(region::LOG);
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
            s.mark_dirty(region::LOG);
            changed = true;
        }
    }
    if s.pending_dirty != 0 {
        changed = true;
    }
    // 一次性显示条件：ui_ready 且（Host 会话已确认 / 自进程启动 ≥2s / 明确失败）。
    // ui_ready 以首个 poll 完成为准（布局已恢复、视图状态就绪），不依赖 on_frame_encoded /
    // on_frame_presented：隐藏建窗的 Rune 窗口不绘制/编码首帧，出帧发生在 open() 显示之后。
    if !s.ui_ready {
        s.ui_ready = true;
        s.ui_ready_ms = process_elapsed_ms();
        startup::emit("ui_ready", &[("ms", format!("{:.3}", s.ui_ready_ms))]);
    }
    if !s.window_shown && s.ui_ready && startup::show_ready(s) {
        if let Some(handle) = STARTUP_HANDLE.get() {
            show_startup_window(handle, s);
        }
    }
    if p1_metrics_enabled()
        && (s.perf.metrics_log_at <= 0.0 || now - s.perf.metrics_log_at >= 1.0)
    {
        s.perf.metrics_log_at = now;
        log_p1_metrics(s);
    }
    if !visible {
        // 仅在窗口已显示后、用户主动隐藏/最小化时暂停绘制；启动隐藏期不会走到这里。
        s.hidden_dirty |= std::mem::take(&mut s.pending_dirty);
        s.perf.hidden_polls = s.perf.hidden_polls.saturating_add(1);
        return false;
    }
    // 本轮脏区域已并入 changed；清空待绘制标记，避免下一轮空散/误判重绘。
    s.pending_dirty = 0;
    if changed {
        s.perf.render_ticks = s.perf.render_ticks.saturating_add(1);
    }
    changed
}

fn p1_metrics_enabled() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| {
        std::env::var("SKYLIGHT_P1_METRICS").is_ok_and(|value| !value.is_empty())
    })
}

/// 仅 `SKYLIGHT_P1_METRICS=1` 时输出一行运行期指标（供隔离复跑取证；不参与渲染）。
fn log_p1_metrics(s: &State) {
    let p = &s.perf;
    eprintln!(
        "P1_METRICS now={:.3} drains={} events={} lines={} drained_last={} lines_last={} gated={} hidden_polls={} hidden_events={} hides={} shows={} backlog_max={}/{} backlog_last={} apply_ms={:.3} arrival_s={:.1} pressure={:?} refresh_s={:.3} coalesced={} max_batch={} renders={} queue_drops={}/{}",
        s.now,
        p.drains,
        p.events_applied,
        p.lines_applied,
        p.last_events_drained,
        p.last_lines_drained,
        p.gated_polls,
        p.hidden_polls,
        p.hidden_events_applied,
        p.hide_count,
        p.show_count,
        p.max_backlog_events,
        p.max_backlog_lines,
        p.last_backlog_events,
        p.last_apply_ms,
        p.arrival_rate_per_s,
        p.last_pressure,
        p.last_refresh_interval,
        p.coalesced_batches,
        p.max_batch_lines,
        p.render_ticks,
        p.queue_dropped_events_total,
        p.queue_dropped_lines_total,
    );
    // P2：主副栏统一行缓存 / 终端行缓存命中与有界统计（同一开关，不参与渲染）。
    let row_cache = s.row_cache.borrow();
    let rows = row_cache.stats();
    let row_len = row_cache.row_len();
    let content_len = row_cache.content_len();
    let vt_cache = s.vt_row_cache.borrow();
    let vt = vt_cache.stats();
    let vt_len = vt_cache.len();
    eprintln!(
        "P2_METRICS now={:.3} log_rows={}/{}/{} main_rows={}/{} split_rows={}/{} content={}/{} log_cache_len={}/{} log_evict={}/{} log_clears={} row_theme_clears={} vt_rows={}/{}/{} ssh_rows={}/{} vt_len={} vt_evict={} vt_gen_purges={} vt_theme_clears={}",
        s.now,
        rows.row_hits,
        rows.row_misses,
        rows.row_hits.saturating_add(rows.row_misses),
        rows.main_row_hits,
        rows.main_row_misses,
        rows.split_row_hits,
        rows.split_row_misses,
        rows.content_hits,
        rows.content_misses,
        row_len,
        content_len,
        rows.row_evictions,
        rows.content_evictions,
        rows.row_clears,
        rows.theme_clears,
        vt.hits,
        vt.misses,
        vt.hits.saturating_add(vt.misses),
        vt.ssh_hits,
        vt.ssh_misses,
        vt_len,
        vt.evictions,
        vt.generation_purges,
        vt.theme_clears,
    );
}

/// 双击启动的忙碌光标：在显示前给 Windows 原生启动忙碌光标反馈，不改全局光标、不加启动页。
///
/// 机制：`WIN32` 直接声明 `LoadCursorW(NULL, IDC_APPSTARTING)` + `SetCursor`（仅本进程线程，
/// 不调用 `SetSystemCursor`/`SystemParametersInfo`），同时以原生 `IDC_WAIT` 作为回退；
/// 显示后恢复 `IDC_ARROW`。由于隐藏窗口不接收 `WM_SETCURSOR`，光标若落在别的窗口上不会被覆盖。
#[cfg(windows)]
mod startup_cursor {
    use std::ffi::c_void;
    use std::ptr;

    const IDC_ARROW: u16 = 32512;
    const IDC_WAIT: u16 = 32514;
    const IDC_APPSTARTING: u16 = 32650;

    unsafe extern "system" {
        fn LoadCursorW(hinstance: *mut c_void, lpcursorname: *const u16) -> *mut c_void;
        fn SetCursor(hcursor: *mut c_void) -> *mut c_void;
    }

    fn load_cursor(name: u16) -> *mut c_void {
        unsafe { LoadCursorW(ptr::null_mut(), name as *const u16) }
    }

    /// 原线程任务：进入启动忙碌态 / 退出恢复默认箭头；返回是否成功设置。
    pub(crate) fn apply(busy: bool) -> bool {
        let hcursor = if busy {
            // IDC_APPSTARTING = 箭头 + 小沙漏（Windows 原生「启动忙碌」光标）；
            // 若系统主题缺失该资源则回退 IDC_WAIT（沙漏）。
            let appstarting = load_cursor(IDC_APPSTARTING);
            if !appstarting.is_null() {
                appstarting
            } else {
                load_cursor(IDC_WAIT)
            }
        } else {
            load_cursor(IDC_ARROW)
        };
        if hcursor.is_null() {
            return false;
        }
        !unsafe { SetCursor(hcursor) }.is_null() || busy
    }
}

#[cfg(not(windows))]
mod startup_cursor {
    pub(crate) fn apply(_busy: bool) -> bool {
        false
    }
}

/// 是否启用启动忙碌光标：仅正常入口（生产 Host 或旧隔离只读路径）启用；
/// headless、场景夹具、测试与 `--settle` 一律不启用。
pub(crate) fn startup_busy_cursor_enabled() -> bool {
    entry_mode().host_mode
        && !cfg!(test)
        && !std::env::args()
            .skip(1)
            .any(|arg| arg == "--settle" || arg.starts_with("--settle="))
}

/// 满足 `show_ready` 后一次性显示主窗口：`open()` 对隐藏建窗的窗口执行 reveal
/// （order-in + 聚焦 + 请求重绘），显示后首帧由该次重绘绘制并呈现（`first_frame_presented`）。
fn show_startup_window(handle: &rune::AppHandle<State>, s: &mut State) {
    if s.window_shown {
        return;
    }
    let reason = startup::show_reason(s);
    s.window_shown = true;
    s.window_shown_reason = Some(reason.as_str());
    s.window_visible = true;
    let elapsed_ms = crate::process_elapsed_ms();
    // 先激活忙碌光标退出（恢复默认箭头），再显示窗口，避免首帧期间残留沙漏。
    if startup::busy_cursor_transition(true, true, s.startup_busy_cursor)
        == startup::BusyCursorEffect::Leave
    {
        let _ = startup_cursor::apply(false);
        s.startup_busy_cursor = startup::BusyCursorState::Normal;
    }
    handle.open();
    startup::emit(
        "window_shown",
        &[
            ("reason", reason.as_str().to_string()),
            ("ui_ready_ms", format!("{:.3}", s.ui_ready_ms)),
            ("elapsed_ms", format!("{elapsed_ms:.3}")),
            ("cursor", if cfg!(windows) { "win32-idc-appstarting" } else { "none" }.to_string()),
        ],
    );
    startup::emit(
        "interactive_ready",
        &[
            ("reason", reason.as_str().to_string()),
            ("confirmed", startup::confirmed(s).to_string()),
            ("window_shown", "true".to_string()),
        ],
    );
    s.mark_dirty(region::ALL);
}

static STARTUP_HANDLE: std::sync::OnceLock<rune::AppHandle<State>> = std::sync::OnceLock::new();

static PROCESS_START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();

/// 进程启动至今的毫秒数（启动指标/首帧对齐用；PROCESS_START 未初始化时为 0）。
pub(crate) fn process_elapsed_ms() -> f64 {
    PROCESS_START
        .get()
        .map(|start| start.elapsed().as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// R5 §1：release 的 GUI 进程没有控制台；诊断输出只在 debug 构建、显式
/// `SKYLIGHT_STDERR_LOG` 或性能帧日志（`SKYLIGHT_R3_FRAME_LOG`，perf-p4 的既有用法）下写 stderr。
/// 启动指标开关 `SKYLIGHT_STARTUP_METRICS` 打开时也允许 stderr 诊断输出。
pub(crate) fn stderr_diagnostics_enabled() -> bool {
    cfg!(debug_assertions)
        || std::env::var_os("SKYLIGHT_STDERR_LOG").is_some_and(|value| !value.is_empty())
        || std::env::var_os("SKYLIGHT_R3_FRAME_LOG").is_some_and(|value| !value.is_empty())
        || startup::metrics_enabled()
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

/// R1 F5：窗口图标沿用旧版 icon.png（256×256 位图），已随 Rune 资产迁到 app/assets/icon.png。
const APP_ICON_PNG: &[u8] = include_bytes!("../assets/icon.png");

/// R5 §7：下拉浮层的键盘关闭（Esc）；没有打开的下拉时不消费按键。
fn escape_dropdown(s: &mut State, ev: &rune::KeyEvent, _tx: &mut rune::Tx) -> bool {
    if ev.key == rune::Key::Escape && ev.mods.ctrl && ev.mods.alt && ui_session::connected() {
        crate::display::submit_logic_stop(s, String::new(), String::new());
        return true;
    }
    if ev.key == rune::Key::Escape {
        if s.dropdown_open.is_some() {
            s.dropdown_open = None;
            return true;
        }
        if s.power.cancel_pending_confirm() {
            return true;
        }
    }
    false
}

/// `--settle` 的可收帧谓词：非 Host / 场景夹具立即 ready；生产 Host 入口等待
/// 真实确认或明确失败/停止（避免 `--scene r1-startup` 等真实 Host 确认最多 20s）。
fn settle_ready_host(s: &State) -> bool {
    !s.host_mode
        || s.host_preview
        || startup::confirmed(s)
        || s.host_error.is_some()
        || s.host_stopped
}

fn main() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--ui-session"))
        && ui_session::connect().is_none() { return; }
    #[cfg(all(windows, test))]
    if ui_session::connected() {
        return bench::exercise_launch();
    }
    // R1 F5：Windows 任务栏 / Alt+Tab 窗口图标与旧版 icon.png 一致。
    let _ = rune::set_app_icon(APP_ICON_PNG.to_vec());
    let _ = PROCESS_START.set(std::time::Instant::now());
    let start = PROCESS_START
        .get()
        .copied()
        .unwrap_or_else(std::time::Instant::now);
    let mode = entry_mode();
    // 双击启动（正常入口）：显示主窗口前给 Windows 原生启动忙碌光标反馈；
    // 不改全局光标、不加启动页/额外窗口。
    let busy_cursor = startup_busy_cursor_enabled();
    if busy_cursor {
        let _ = startup_cursor::apply(true);
        startup::emit(
            "startup_cursor_busy",
            &[("cursor", if cfg!(windows) { "win32-idc-appstarting" } else { "none" }.to_string())],
        );
    }
    let r3_log_path = std::env::var("SKYLIGHT_R3_FRAME_LOG")
        .ok()
        .filter(|path| !path.trim().is_empty());
    let r3_log = r3_log_path.as_deref().and_then(open_r3_frame_log);
    let r3_log_ready = r3_log.clone();
    let r3_log_encoded = r3_log.clone();
    let r3_log_presented = r3_log;
    let (initial_width, initial_height) =
        layout::initial_window_size(layout::enabled(mode.host_mode, mode.host_legacy, cfg!(test)));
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
        ..AppSpec::new(
            "Skylight",
            (initial_width, initial_height),
            State::default,
            display::view,
        )
    });
    let app = app
        .color_scheme(crate::theme::initial_color_scheme())
        .titlebar(rune::Titlebar::new(40.0))
        // 并行准备：隐藏建窗让本地布局恢复与 Host 发现/启动并行；隐藏窗口不绘制/编码首帧
        // （Rune 不为 visible=false 的窗口出帧），显示条件由 poll 的 show_ready 控制，
        // 显示后由 open() 触发重绘并呈现首帧，不依赖 on_frame_encoded/on_frame_presented。
        .window_options(rune::WindowOptions::default().visible(!busy_cursor))
        // P1：用户隐藏/最小化时暂停非必要绘制；启动隐藏期由 poll 隔离，不会触发。
        .on_visibility(window_visibility)
        .on_frame_encoded(move |f| {
            // 仅 R3 帧诊断记录；隐藏窗口不出帧，这里不再作为 ui_ready 信号。
            if let Some(log) = &r3_log_encoded {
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
            }
        });
    // 取 handle 供 poll 在条件满足时一次性 show/open；busy_cursor 初值在 State 创建后设置。
    let handle = app.handle();
    let _ = STARTUP_HANDLE.set(handle);
    let ready_log = r3_log_ready;
    let app = app
        .on_ready(move |_| {
            if let Some(start) = PROCESS_START.get() {
                if let Some(log) = &ready_log {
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
            // 隐藏建窗不绘制首帧（on_ready 由 1s 兜底触发），这里主动唤醒一次 poll，
            // 保证首个 poll 仍会执行并让 ui_ready / 2s 超时唤醒在无 Host 事件时也能推进。
            if let Some(handle) = STARTUP_HANDLE.get() {
                handle.wake();
            }
        })
        // 嵌入式 Host：关窗（×/Alt+F4/系统关窗）只断开本窗口订阅与连接，不发 host.shutdown、不杀子进程；
        // Host 自行判空闲退出，重开窗口复用原 Host。
        .on_close_request(host_adapter::on_close_request)
        .on_close(|s: &mut State, _tx: &mut rune::Tx| host_adapter::on_close(s))
        // headless 截图/证据：--settle 等到 Host 会话已确认（或明确失败）再取帧；
        // 场景夹具（host_preview）立即 ready，不等待真实 Host 确认。
        .settle_ready(Duration::from_secs(20), settle_ready_host);
    let mut app = app;
    if r3_log_presented.is_some() || startup::metrics_enabled() {
        app = app.on_frame_presented(move |p| {
            let presented = p.presented_at().map(|at| r3_ms_since(at, start));
            let presented_text = presented.map(|v| format!("{v:.3}")).unwrap_or_default();
            if let Some(log) = &r3_log_presented {
                let mut fields = vec![
                    "pres".to_string(),
                    p.seq().to_string(),
                    r3_epoch_ms().to_string(),
                    presented_text.clone(),
                    if presented.is_some() { "presented" } else { "none" }.to_string(),
                ];
                fields.resize(11, String::new());
                fields.push(presented_text.clone()); // presented_ms (column 12)
                fields.resize(16, String::new());
                log.borrow_mut().line(&r3_row(&fields));
            }
            if startup::metrics_enabled() {
                let ms = presented.unwrap_or_else(|| start.elapsed().as_secs_f64() * 1000.0);
                startup::emit_first_frame_presented(ms);
            }
        });
    }
    app.font_smoothing(rune::FontSmoothing::ClearType).run();
    // 兜底：任何异常退出路径都不遗留忙碌光标（仅恢复本进程线程光标）。
    if busy_cursor {
        let _ = startup_cursor::apply(false);
    }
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
        assert_eq!(frozen[0].as_ref(), fixture_line(0));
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
        s.host_running = true;
        s.host_sessions_loaded = true;
        s.startup_epoch = 0.0;
        s.now = 0.0;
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
            project_key: String::new(),
            object_key: String::new(),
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
                direction: String::new(),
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
        assert_eq!(s.lines[1].text.as_ref(), "b2");
        log_append(&mut s, "A", 1, 1, vec![(2, "a2".into())]);
        assert_eq!(s.lines.len(), 2, "活动会话 B 不受 A 事件影响");
        assert_eq!(s.host_buffers["A"].lines.len(), 2);

        log_append(&mut s, "B", 2, 1, vec![(3, "b3".into())]);
        assert_eq!(s.lines.len(), 3);

        assert!(select_host_session(&mut s, "A"));
        assert_eq!(s.lines.len(), 2);
        assert_eq!(s.lines[1].text.as_ref(), "a2");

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
        assert_eq!(s.lines[0].text.as_ref(), "b1");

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
    fn r1_host_status_label_covers_all_old_states() {
        let mut s = State::default();
        s.host_mode = false;
        assert_eq!(display::host_status_label(&s), "已连接");
        s.host_mode = true;
        s.host_running = false;
        s.host_sessions_loaded = false;
        assert_eq!(display::host_status_label(&s), "恢复中", "Host 确认前状态未知");
        s.host_running = true;
        assert_eq!(display::host_status_label(&s), "恢复中", "运行中但会话未确认仍为恢复中");
        s.host_sessions_loaded = true;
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
        s.host_running = false;
        s.host_sessions_loaded = false;
        assert_eq!(
            display::host_stream_banner_state(&s),
            None,
            "未确认状态由 startup_banner 呈现，不再显示旧「正在连接 Host…」"
        );

        s.host_running = true;
        s.host_sessions_loaded = true;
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
        assert_eq!(
            display::host_stream_banner_state(&s),
            None,
            "失败态由 startup_banner 统一呈现，旧流横幅不叠加"
        );
        let banner = display::startup_banner_state(&s).expect("Host 错误必须显示启动失败条");
        assert_eq!(banner.tone, HostBannerTone::Danger);
        assert_eq!(banner.text, "本地服务连接失败");
        assert!(banner.retry && banner.diagnostics, "失败态提供重试与诊断入口");
        assert!(!banner.text.contains("discovery"), "技术细节只在诊断入口");
        let details = crate::startup::diagnostics_lines(&s).join("\n");
        assert!(details.contains("discovery 缺失"));
    }

    #[test]
    fn startup_banner_thresholds_and_recovery_withdraw() {
        use display::HostBannerTone;
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.startup_epoch = 0.0;
        s.window_shown = true;
        s.now = 0.5;
        assert_eq!(display::startup_banner_state(&s), None, "<1s 无提示");
        s.now = 3.0;
        let banner = display::startup_banner_state(&s).expect("超时 show 后 >=3s 恢复中");
        assert_eq!(banner.text, "本地服务正在恢复");
        assert_eq!(banner.tone, HostBannerTone::Warn);
        assert!(!banner.retry && !banner.diagnostics);
        s.now = 10.0;
        let banner = display::startup_banner_state(&s).expect("10s 重试+诊断");
        assert_eq!(banner.text, "本地服务正在恢复");
        assert!(banner.retry && banner.diagnostics);
        // Host 确认后提示自动撤下。
        s.host_running = true;
        s.host_sessions_loaded = true;
        assert_eq!(display::startup_banner_state(&s), None);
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
        // 析构/关窗路径只断开，不发停止 RPC。
        host_adapter::on_close(&mut s);
        assert!(s.host_cmd.is_none());
        assert!(s.host_hub.is_none());
        assert!(s.host_control.is_none());
    }

    fn hub_append(session: &str, generation: u64, seqs: impl Iterator<Item = u64>) -> host_source::HostEvent {
        host_source::HostEvent::LogAppend {
            session_id: session.to_string(),
            generation,
            connection: 1,
            lines: seqs.map(|seq| host_source::LogEntry {
                seq,
                text: format!("{session}{seq}"),
                source: String::new(),
                kind: String::new(),
                direction: String::new(),
                host_time: None,
            }).collect(),
        }
    }

    fn hub_log_state(session: &str, generation: u64, connection: u64) -> host_source::HostEvent {
        let mut status = host_source::LogStatus::default();
        status.state = host_source::LogStreamState::Streaming;
        host_source::HostEvent::LogState {
            session_id: session.to_string(),
            generation,
            connection,
            status,
        }
    }

    fn attach_hub(s: &mut State) -> std::sync::Arc<event_hub::EventHub> {
        let hub = event_hub::EventHub::new(None);
        s.host_hub = Some(hub.clone());
        let mut tx = rune::Tx::default();
        // 先用一轮空 poll 收敛 serial::sync_draft 等初始化状态。
        poll(s, 1.0, &mut tx);
        hub
    }

    #[test]
    fn host_event_hub_fair_and_background_updates_do_not_redraw_active_log() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        hub.publish(hub_log_state("A", 1, 1));
        hub.publish(hub_log_state("B", 2, 1));
        hub.publish(hub_append("B", 2, 1..=3));
        // A 会话 4 批 80 行（批间 LogState 阻止尾部合并，保持同一订阅代次）；
        // 同轮里 B 的事件也必须推进。
        for batch in 0..4u64 {
            hub.publish(hub_log_state("A", 1, 1));
            hub.publish(hub_append(
                "A",
                1,
                (batch * 20 + 1)..=(batch * 20 + 20),
            ));
        }
        let changed = poll(&mut s, 2.0, &mut tx);
        assert!(changed, "活动会话变化需要提交一帧");
        assert_eq!(s.lines.len(), 80, "洪泛会话本轮行上限内完整推进");
        assert_eq!(s.host_buffers["B"].lines.len(), 3, "安静会话同轮推进且不丢");
        assert_eq!(
            s.host_buffers["B"].lines[2].text.as_ref(),
            "B3",
            "安静会话事件完整"
        );
        assert_eq!(s.perf.last_pressure, event_hub::Pressure::Low);

        // 仅背景会话(buffer B)变化：更新缓冲但不递增活动日志版本，不触发重绘。
        let active_revision = s.log_revision;
        let b_revision = s.host_buffers["B"].lines_revision;
        hub.publish(hub_append("B", 2, std::iter::once(4)));
        let changed_background = poll(&mut s, 1.2, &mut tx);
        assert_eq!(s.host_buffers["B"].lines.len(), 4);
        assert!(s.host_buffers["B"].lines_revision > b_revision, "背景缓冲行版本推进");
        assert_eq!(s.log_revision, active_revision, "背景会话不使活动日志失效");
        assert!(!changed_background, "背景缓冲变化不应全量重绘");
    }

    #[test]
    fn per_session_overflow_is_accounted_and_visible_in_banner() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        let overflow = event_hub::SESSION_QUEUE_MAX_EVENTS as u64 + 7;
        // 用不同代次避免发布侧尾部合并，触发 B 的队列事件上限；保留窗口从代次 8 开始。
        subscribe(&mut s, "B", 8);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        for generation in 0..overflow {
            hub.publish(hub_append("B", generation + 1, std::iter::once(generation + 1)));
        }
        hub.publish(hub_append("A", 1, std::iter::once(1)));
        poll(&mut s, 1.1, &mut tx);
        let drops = s
            .host_queue_drops
            .get("B")
            .copied()
            .expect("B 溢出必须按会话记账");
        assert_eq!(drops.dropped_events, 7);
        assert_eq!(drops.dropped_lines, 7);
        assert!(!s.host_queue_drops.contains_key("A"), "A 不受 B 溢出影响");
        assert_eq!(s.host_buffers["B"].host_status.queue_dropped_events, 7);
        assert!(s.host_buffers["B"].host_status.queue_dropped_lines >= 7);
        // 切到 B 后用户能看到缺口证据。
        s.host_running = true;
        assert!(host_adapter::select_host_session(&mut s, "B"));
        let (banner, tone) = display::host_stream_banner_state(&s).expect("溢出证据横幅");
        assert!(banner.contains("队列溢出 7 事件"), "banner={banner}");
        assert!(matches!(tone, display::HostBannerTone::Warn));
        assert_eq!(s.host_status.queue_dropped_events, 7);
    }

    #[test]
    fn hidden_window_pauses_redraw_keeps_applying_and_resyncs_on_show() {
        let mut s = host_state();
        apply_host_event(&mut s, host_source::HostEvent::Sessions(vec![host_si("A", "serial")]));
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        s.window_shown = true;
        s.pending_dirty = 0;
        tx.window_hidden = true;
        window_visibility(&mut s, false, &mut tx);
        assert!(!s.window_visible);
        hub.publish(hub_log_state("A", 1, 1));
        hub.publish(hub_append("A", 1, 1..=3));
        tx.window_hidden = true;
        let changed = poll(&mut s, 1.1, &mut tx);
        assert!(!changed, "隐藏/最小化时暂停绘制提交");
        assert_eq!(s.lines.len(), 3, "隐藏期间采集/事件接收/状态应用继续");
        assert!(s.perf.hidden_events_applied >= 2);
        assert!(s.hidden_dirty & region::LOG != 0, "脏区域累积，恢复后一次重绘");
        assert_eq!(s.host_dropped_lines, 0);

        window_visibility(&mut s, true, &mut tx);
        assert!(s.window_visible);
        assert_eq!(s.perf.show_count, 1);
        tx.window_hidden = false;
        let changed_after_show = poll(&mut s, 1.2, &mut tx);
        assert!(changed_after_show, "恢复显示立即对齐当前缓冲重绘");
        assert_eq!(s.lines.len(), 3);
        assert_eq!(s.hidden_dirty, 0);
    }

    #[test]
    fn hidden_overflow_is_accounted_and_reported_after_show() {
        let mut s = host_state();
        apply_host_event(&mut s, host_source::HostEvent::Sessions(vec![host_si("A", "serial")]));
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        s.window_shown = true;
        s.pending_dirty = 0;
        tx.window_hidden = true;
        window_visibility(&mut s, false, &mut tx);
        let overflow = event_hub::SESSION_QUEUE_MAX_EVENTS as u64 + 5;
        for generation in 0..overflow {
            hub.publish(hub_append("A", generation + 1, std::iter::once(generation + 1)));
        }
        assert!(!poll(&mut s, 1.1, &mut tx), "隐藏时仍不绘制");
        assert_eq!(s.host_queue_drops["A"].dropped_events, 5);
        assert!(s.hidden_dirty & region::STATUS != 0, "溢出脏区域累积到恢复显示");
        assert!(s.hidden_dirty & region::SIDEBAR != 0);
        assert_eq!(s.host_status.queue_dropped_events, 5);

        window_visibility(&mut s, true, &mut tx);
        tx.window_hidden = false;
        assert!(poll(&mut s, 1.2, &mut tx), "恢复显示时重绘缺口提示");
        assert_eq!(s.hidden_dirty, 0);
        s.host_running = true;
        let (banner, _) = display::host_stream_banner_state(&s).expect("恢复后显示横幅");
        assert!(banner.contains("队列溢出 5 事件"), "banner={banner}");
    }

    #[test]
    fn adaptive_pacing_gates_backlog_and_bounds_work_per_pump() {
        let mut s = host_state();
        apply_host_event(&mut s, host_source::HostEvent::Sessions(vec![host_si("A", "serial")]));
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        // 200 条独立事件（不同代次阻止尾部合并）→ 高负载档。
        for generation in 0..200u64 {
            hub.publish(hub_append("A", generation + 1, std::iter::once(generation + 1)));
        }
        poll(&mut s, 2.0, &mut tx);
        let drained_first = s.perf.last_events_drained;
        assert!(drained_first > 0 && drained_first <= 72, "单轮预算有界: {drained_first}");
        assert_eq!(s.perf.last_pressure, event_hub::Pressure::High);
        let next_pump = s.next_pump_at;
        assert!(next_pump > 2.0, "高负载下按 refresh_interval 降频");
        assert!(s.perf.last_refresh_interval >= 0.05 - 1e-9);

        let applied_before = s.perf.events_applied;
        let gated = poll(&mut s, 2.0 + 0.01, &mut tx);
        assert!(!gated, "闸门窗口内不重复泵送/绘制");
        assert_eq!(s.perf.events_applied, applied_before);
        assert!(s.perf.gated_polls >= 1);

        // 到下一次泵送时刻继续推进积压。
        poll(&mut s, next_pump + 0.001, &mut tx);
        assert!(s.perf.events_applied > applied_before);
    }

    #[test]
    fn split_session_changes_are_marked_only_for_split_region() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        assert!(host_adapter::select_host_session(&mut s, "A"));
        host_adapter::host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("B"));
        let _hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        s.pending_dirty = 0;
        host_adapter::apply_host_event(&mut s, hub_log_state("B", 2, 1));
        host_adapter::apply_host_event(&mut s, hub_append("B", 2, std::iter::once(1)));
        assert_eq!(s.host_split.as_deref(), Some("B"));
        assert_eq!(s.host_buffers["B"].lines.len(), 1);
        // 副栏变化只标记 SPLIT 区域；未受影响的 OBSERVE 等其它区域不被标记（不是全量 ALL）。
        assert_eq!(s.pending_dirty, region::SPLIT);
        assert_eq!(s.pending_dirty & region::OBSERVE, 0);
        let changed = poll(&mut s, 1.1, &mut tx);
        assert!(changed, "待刷新区域存在时 poll 需要提交一帧");
    }

    #[test]
    fn control_overflow_is_visible_in_banner() {
        let mut s = host_state();
        s.host_running = true;
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        for _ in 0..(event_hub::CONTROL_QUEUE_MAX_EVENTS + 2) {
            hub.publish(host_source::HostEvent::Occupancy {
                exclusive: true,
                reasons: Vec::new(),
            });
        }
        let changed = poll(&mut s, 2.0, &mut tx);
        assert!(changed, "控制队列溢出必须触发重绘");
        assert_eq!(s.host_control_drops.dropped_events, 2);
        let (banner, tone) = display::host_stream_banner_state(&s).expect("控制溢出横幅");
        assert!(banner.contains("控制队列溢出 2 事件/0 行"), "banner={banner}");
        assert!(matches!(tone, display::HostBannerTone::Warn));
    }

    #[test]
    fn ssh_overflow_is_visible_without_log_subscription() {
        let mut s = host_state();
        s.host_running = true;
        let (command_tx, _command_rx) = std::sync::mpsc::sync_channel(64);
        s.host_cmd = Some(command_tx);
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "ssh")]),
        );
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        // attach_hub 的空 poll 会调用 ssh::sync 绑定 active SSH 面板（Watch 命令）。
        assert_eq!(s.ssh.id.as_deref(), Some("A"));
        assert!(!s.host_subscriptions.contains_key("A"), "SSH 不依赖日志 stream 订阅");
        let overflow = event_hub::SESSION_QUEUE_MAX_EVENTS as u64 + 4;
        for generation in 0..overflow {
            hub.publish(hub_append(
                "A",
                generation + 1,
                std::iter::once(generation + 1),
            ));
        }
        let changed = poll(&mut s, 2.0, &mut tx);
        assert!(changed);
        let drops = s.host_queue_drops.get("A").copied().expect("SSH 队列溢出记账");
        assert_eq!(drops.dropped_events, 4);
        assert!(s.ssh.note.contains("终端队列溢出 4 事件"), "note={}", s.ssh.note);
        let (banner, tone) = display::host_stream_banner_state(&s).expect("SSH 溢出横幅");
        assert!(banner.contains("SSH 终端 A · 队列溢出 4 事件"), "banner={banner}");
        assert!(matches!(tone, display::HostBannerTone::Warn));
    }

    #[test]
    fn ui_drop_map_clears_on_subscription_generation_and_unsubscribe() {
        let mut s = host_state();
        s.host_running = true;
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        let overflow = event_hub::SESSION_QUEUE_MAX_EVENTS as u64 + 3;
        for generation in 0..overflow {
            hub.publish(hub_append("A", generation + 1, std::iter::once(generation + 1)));
        }
        poll(&mut s, 2.0, &mut tx);
        assert_eq!(s.host_queue_drops["A"].dropped_events, 3);

        // 新订阅代次清除旧溢出账本与状态条残留。
        hub.publish(host_source::HostEvent::Subscription {
            session_id: Some("A".into()),
            generation: 2,
        });
        poll(&mut s, 2.1, &mut tx);
        assert!(!s.host_queue_drops.contains_key("A"));
        assert_eq!(s.host_status.queue_dropped_events, 0);
        let banner = display::host_stream_banner_state(&s).map(|(text, _)| text).unwrap_or_default();
        assert!(!banner.contains("队列溢出 3"), "banner={banner}");

        // 新代次再次溢出后 Unsubscribed 清除 UI 映射。
        for generation in 0..overflow {
            hub.publish(hub_append("A", generation + 10, std::iter::once(generation + 1)));
        }
        poll(&mut s, 2.2, &mut tx);
        assert_eq!(s.host_queue_drops["A"].dropped_events, 3);
        hub.publish(host_source::HostEvent::Unsubscribed {
            session_id: "A".into(),
        });
        poll(&mut s, 2.3, &mut tx);
        assert!(!s.host_queue_drops.contains_key("A"));
        assert!(!s.host_subscriptions.contains_key("A"));
        assert_eq!(s.host_status.queue_dropped_events, 0);
    }

    #[test]
    fn projects_list_requests_once_and_same_response_does_not_mark_dirty() {
        let mut s = host_state();
        s.host_running = true;
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(64);
        s.host_cmd = Some(command_tx);
        let _hub = attach_hub(&mut s);
        let request_id = match command_rx.try_recv().expect("初始 ProjectsList 请求") {
            host_source::HostCommand::ProjectsList { request_id } => request_id,
            other => panic!("unexpected {other:?}"),
        };
        assert!(s.host_projects_requested);
        let mut tx = rune::Tx::default();
        s.pending_dirty = 0;
        let changed = poll(&mut s, 1.1, &mut tx);
        assert!(!changed, "请求已 latch，下一帧不得重发/重绘");
        assert!(command_rx.try_recv().is_err(), "不得形成 ProjectsList 回环");
        assert_eq!(s.pending_dirty, 0);

        // 响应列表未变化：不标记脏、保持 latch、不再请求。
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectsList {
                request_id,
                outcome: Ok(Vec::new()),
            },
        );
        assert_eq!(s.pending_dirty, 0);
        assert!(s.host_projects_requested);
        assert!(!poll(&mut s, 1.2, &mut tx));
        assert!(command_rx.try_recv().is_err());

        // 列表变化才标记脏；重复同列表不再标记。
        let project = host_source::ProjectInfo {
            key: "p1".into(),
            name: "P1".into(),
            folders: vec!["D:\\work".into()],
            legacy: false,
        };
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectsList {
                request_id,
                outcome: Ok(vec![project.clone()]),
            },
        );
        assert_ne!(s.pending_dirty, 0);
        assert_eq!(s.host_projects, vec![project.clone()]);
        poll(&mut s, 1.3, &mut tx);
        s.pending_dirty = 0;
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectsList {
                request_id,
                outcome: Ok(vec![project]),
            },
        );
        assert_eq!(s.pending_dirty, 0);
    }

    #[test]
    fn adjacent_one_event_polls_do_not_spike_arrival_pressure() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        let hub = attach_hub(&mut s);
        let mut tx = rune::Tx::default();
        s.pending_dirty = 0;
        hub.publish(hub_append("A", 1, std::iter::once(1)));
        // 相邻两帧仅 1ms：旧 elapsed.max(0.001) 会算出 1000/s 假尖峰；下限 1/60s 后 <=60/s。
        poll(&mut s, 1.001, &mut tx);
        assert!(
            s.perf.arrival_rate_per_s <= 65.0,
            "arrival={}",
            s.perf.arrival_rate_per_s
        );
        assert_eq!(s.perf.last_pressure, event_hub::Pressure::Low);
    }

    #[test]
    fn ssh_sync_switch_clears_old_drop_ledger_and_overflow_note() {
        let mut s = host_state();
        s.host_running = true;
        let (command_tx, _command_rx) = std::sync::mpsc::sync_channel(64);
        s.host_cmd = Some(command_tx);
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "ssh"), host_si("B", "serial")]),
        );
        s.host_selected = Some("A".into());
        let hub = attach_hub(&mut s);
        assert_eq!(s.ssh.id.as_deref(), Some("A"));
        let first_generation = s.ssh.generation;
        let overflow = event_hub::SESSION_QUEUE_MAX_EVENTS as u64 + 4;
        for generation in 0..overflow {
            hub.publish(hub_append(
                "A",
                generation + 1,
                std::iter::once(generation + 1),
            ));
        }
        let mut tx = rune::Tx::default();
        poll(&mut s, 2.0, &mut tx);
        assert_eq!(s.host_queue_drops["A"].dropped_events, 4);
        assert!(s.ssh.note.contains("终端队列溢出 4 事件"), "note={}", s.ssh.note);
        assert!(hub.depth().session_events > 0, "旧 SSH 会话仍有积压队列");

        // 切走：清掉旧 SSH 会话队列/账本/note。
        s.host_selected = Some("B".into());
        poll(&mut s, 2.1, &mut tx);
        assert!(s.ssh.id.is_none());
        assert!(!s.host_queue_drops.contains_key("A"));
        assert!(s.ssh.note.is_empty(), "切走后旧溢出 note 必须清掉: {}", s.ssh.note);
        assert_eq!(hub.depth().session_events, 0, "EventHub 旧 SSH 会话队列应清空");

        // 离开期间同 id 又积累了旧账本/队列；切回同一 id 的新代次也不得重现旧 note。
        hub.publish(hub_append("A", 99, std::iter::once(99)));
        s.host_queue_drops.insert(
            "A".into(),
            event_hub::QueueDrops {
                dropped_events: 4,
                dropped_lines: 4,
            },
        );
        s.host_selected = Some("A".into());
        poll(&mut s, 2.2, &mut tx);
        assert_eq!(s.ssh.id.as_deref(), Some("A"));
        assert!(s.ssh.generation > first_generation);
        assert!(!s.host_queue_drops.contains_key("A"));
        assert_eq!(hub.depth().session_events, 0);
        assert!(s.ssh.note.is_empty(), "切回新代次不得显示旧溢出 note: {}", s.ssh.note);
    }

    #[test]
    fn projects_created_refreshes_and_failure_keeps_dialog_error() {
        let mut s = host_state();
        s.host_running = true;
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(command_tx);
        let _hub = attach_hub(&mut s);
        while command_rx.try_recv().is_ok() {}

        let project = host_source::ProjectInfo {
            key: "p1".into(),
            name: "P1".into(),
            folders: vec!["D:\\work".into()],
            legacy: false,
        };
        s.project_dialog.open_new();
        s.project_dialog.submitting = true;
        s.project_dialog.last_request = 1;
        s.pending_dirty = 0;
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectCreated {
                request_id: 1,
                outcome: Ok(project.clone()),
            },
        );
        assert!(!s.project_dialog.open, "创建成功关闭对话框");
        assert!(!s.project_dialog.submitting);
        assert_eq!(s.host_projects, vec![project.clone()]);
        assert!(s.host_projects_requested, "创建成功后保持/置位刷新 latch");
        assert_ne!(s.pending_dirty, 0);
        let refresh_id = match command_rx.try_recv().expect("创建成功后请求 ProjectsList") {
            host_source::HostCommand::ProjectsList { request_id } => request_id,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(refresh_id, s.projects_seq);
        let mut tx = rune::Tx::default();
        poll(&mut s, 1.2, &mut tx);
        assert!(command_rx.try_recv().is_err(), "刷新 latch 保持，不得形成回环");

        // 失败路径：请求号匹配时显示对话框错误并结束 submitting。
        s.project_dialog.open_new();
        s.project_dialog.submitting = true;
        s.project_dialog.last_request = 7;
        s.pending_dirty = 0;
        let failure = host_source::RpcFailure {
            code: "project/duplicate".into(),
            message: "项目名称已存在".into(),
            reason: String::new(),
            status: Some(409),
            transport: false,
        };
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectCreated {
                request_id: 7,
                outcome: Err(failure.clone()),
            },
        );
        assert!(s.project_dialog.open);
        assert!(!s.project_dialog.submitting);
        assert_eq!(
            s.project_dialog.error.as_deref(),
            Some("项目名称已存在")
        );
        assert_ne!(s.pending_dirty, 0);

        // 旧请求号的迟到失败不得覆盖当前对话框错误/状态。
        s.project_dialog.submitting = true;
        s.project_dialog.error = Some("当前错误".into());
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectCreated {
                request_id: 6,
                outcome: Err(failure),
            },
        );
        assert!(s.project_dialog.submitting);
        assert_eq!(s.project_dialog.error.as_deref(), Some("当前错误"));
    }

    #[test]
    fn session_edit_validate_submits_only_changed_fields() {
        let serial = host_si("S1", "serial");
        let mut edit = SessionEdit::open(&serial);
        assert_eq!(edit.validate().unwrap(), SessionEditPlan { name: None, serial: None });
        edit.name = TextEdit::new("  新名字  ");
        edit.baud = TextEdit::new("230400");
        edit.parity = "even".into();
        let plan = edit.validate().expect("valid serial edit");
        assert_eq!(plan.name.as_deref(), Some("新名字"));
        let patch = plan.serial.expect("serial patch");
        assert_eq!(patch.baud_rate, Some(230400));
        assert_eq!(patch.parity.as_deref(), Some("even"));
        assert_eq!(patch.data_bits, None, "未变化的字段不得提交");
        assert_eq!(patch.stop_bits, None);
        assert_eq!(patch.flow, None);

        edit.name = TextEdit::new("   ");
        assert_eq!(edit.validate().unwrap_err(), "会话名不能为空");
        edit.name = TextEdit::new("ok");
        edit.baud = TextEdit::new("0");
        assert_eq!(edit.validate().unwrap_err(), "波特率必须是正整数");
        edit.baud = TextEdit::new("abc");
        assert_eq!(edit.validate().unwrap_err(), "波特率必须是正整数");

        // SSH 只改名称：即使结构里带了串口字段也不产生 serial patch。
        let ssh = host_si("H1", "ssh");
        let mut ssh_edit = SessionEdit::open(&ssh);
        assert!(!ssh_edit.is_serial);
        ssh_edit.name = TextEdit::new("ssh-new");
        ssh_edit.baud = TextEdit::new("9600");
        let plan = ssh_edit.validate().expect("valid ssh edit");
        assert_eq!(plan.name.as_deref(), Some("ssh-new"));
        assert!(plan.serial.is_none());
    }

    #[test]
    fn session_edit_submit_sends_only_changed_fields_and_guards_double_submit() {
        let mut s = host_state();
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(4);
        s.host_cmd = Some(command_tx);
        let serial = host_si("S1", "serial");
        s.session_edit = Some(SessionEdit::open(&serial));
        if let Some(edit) = s.session_edit.as_mut() {
            edit.name = TextEdit::new("新会话名");
            edit.baud = TextEdit::new("57600");
        }
        host_adapter::host_submit_session_edit(&mut s);
        let command = command_rx.try_recv().expect("提交命令");
        match command {
            host_source::HostCommand::SessionEdit { request_id, session_id, name, serial } => {
                assert_eq!(request_id, 1);
                assert_eq!(session_id, "S1");
                assert_eq!(name.as_deref(), Some("新会话名"));
                let patch = serial.expect("serial patch");
                assert_eq!(patch.baud_rate, Some(57600));
                assert!(patch.parity.is_none());
            }
            other => panic!("unexpected {other:?}"),
        }
        let edit = s.session_edit.as_ref().expect("提交中保持弹窗");
        assert!(edit.submitting);
        assert_eq!(edit.request_id, 1);
        // 提交中再次点击保存不得重复发命令。
        host_adapter::host_submit_session_edit(&mut s);
        assert!(command_rx.try_recv().is_err());

        // 无变化直接关闭，不发命令。
        let mut s2 = host_state();
        let (tx2, rx2) = std::sync::mpsc::sync_channel(4);
        s2.host_cmd = Some(tx2);
        s2.session_edit = Some(SessionEdit::open(&serial));
        host_adapter::host_submit_session_edit(&mut s2);
        assert!(s2.session_edit.is_none());
        assert!(rx2.try_recv().is_err());
    }

    #[test]
    fn session_edit_event_closes_on_success_and_keeps_error_on_failure() {
        let mut s = host_state();
        let serial = host_si("S1", "serial");
        s.session_edit = Some(SessionEdit::open(&serial));
        s.session_edit_seq = 3;
        if let Some(edit) = s.session_edit.as_mut() {
            edit.request_id = 3;
            edit.submitting = true;
        }
        // 旧请求号的迟到响应被忽略。
        apply_host_event(
            &mut s,
            host_source::HostEvent::SessionEdit { request_id: 2, outcome: Ok(host_source::Json::Null) },
        );
        assert!(s.session_edit.is_some());
        assert!(s.session_edit.as_ref().unwrap().submitting);

        let failure = host_source::RpcFailure {
            code: "port/update-unsupported".into(),
            message: "已打开的串口会话仅支持在线修改波特率".into(),
            reason: String::new(),
            status: Some(400),
            transport: false,
        };
        apply_host_event(
            &mut s,
            host_source::HostEvent::SessionEdit { request_id: 3, outcome: Err(failure) },
        );
        let edit = s.session_edit.as_ref().expect("失败保持弹窗打开");
        assert!(!edit.submitting);
        assert_eq!(
            edit.error.as_deref(),
            Some("已打开的串口会话仅支持在线修改波特率")
        );

        if let Some(edit) = s.session_edit.as_mut() {
            edit.submitting = true;
        }
        apply_host_event(
            &mut s,
            host_source::HostEvent::SessionEdit { request_id: 3, outcome: Ok(host_source::Json::Null) },
        );
        assert!(s.session_edit.is_none(), "成功关闭弹窗");
    }

    #[test]
    fn project_rename_event_updates_name_or_reports_failure() {
        let mut s = host_state();
        let (command_tx, command_rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(command_tx);
        let _hub = attach_hub(&mut s);
        while command_rx.try_recv().is_ok() {}
        let original = host_source::ProjectInfo {
            key: "p1".into(),
            name: "P1".into(),
            folders: vec!["D:\\work".into()],
            legacy: false,
        };
        s.host_projects = vec![original.clone()];
        s.project_rename_seq = 4;
        let renamed = host_source::ProjectInfo { name: "新项目名".into(), ..original.clone() };
        apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectRenamed { request_id: 4, outcome: Ok(renamed.clone()) },
        );
        assert_eq!(s.host_projects, vec![renamed]);
        assert!(s.host_projects_requested, "改名成功后刷新项目列表");
        let refresh_id = match command_rx.try_recv().expect("请求 ProjectsList") {
            host_source::HostCommand::ProjectsList { request_id } => request_id,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(refresh_id, s.projects_seq);

        // 失败：保留旧名称（列表未变），错误进 toast + 顶部错误。
        s.host_action_error = None;
        s.rename_toasts.clear();
        let failure = host_source::RpcFailure {
            code: "session/validation-failed".into(),
            message: "项目名称已存在：P2".into(),
            reason: String::new(),
            status: Some(400),
            transport: false,
        };
        apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectRenamed { request_id: 4, outcome: Err(failure.clone()) },
        );
        assert_eq!(s.host_projects.len(), 1);
        assert_eq!(s.host_projects[0].name, "新项目名", "失败保留上一份已生效名称");
        assert_eq!(s.host_action_error.as_deref(), Some("项目名称已存在：P2"));
        assert_eq!(s.rename_toasts.len(), 1);
        assert!(s.rename_toasts[0].failed);
        assert_eq!(s.rename_toasts[0].text, "项目改名失败");

        // 旧请求号忽略。
        s.rename_toasts.clear();
        apply_host_event(
            &mut s,
            host_source::HostEvent::ProjectRenamed { request_id: 3, outcome: Err(failure) },
        );
        assert!(s.rename_toasts.is_empty());
    }

    #[test]
    fn project_inline_rename_refuses_legacy_and_unregistered() {
        let mut s = host_state();
        s.host_projects = vec![
            host_source::ProjectInfo { key: "p1".into(), name: "P1".into(), folders: vec![], legacy: false },
            host_source::ProjectInfo { key: "old".into(), name: "old".into(), folders: vec![], legacy: true },
        ];
        host_adapter::host_open_project_rename(&mut s, "old");
        assert!(s.project_rename_inline.is_none());
        host_adapter::host_open_project_rename(&mut s, "missing");
        assert!(s.project_rename_inline.is_none());
        host_adapter::host_open_project_rename(&mut s, "p1");
        assert_eq!(
            s.project_rename_inline.as_ref().map(|(key, edit)| (key.as_str(), edit.text.as_str())),
            Some(("p1", "P1"))
        );
    }

    #[test]
    fn subscription_none_clears_control_drop_ui_state() {
        let mut s = host_state();
        s.host_running = true;
        assume_host_sessions(&mut s);
        s.host_control_drops = event_hub::QueueDrops {
            dropped_events: 2,
            dropped_lines: 3,
        };
        s.host_queue_drops.insert(
            "A".into(),
            event_hub::QueueDrops {
                dropped_events: 1,
                dropped_lines: 1,
            },
        );
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::Subscription {
                session_id: None,
                generation: 9,
            },
        );
        assert_eq!(s.host_control_drops, event_hub::QueueDrops::default());
        assert!(s.host_queue_drops.is_empty());
        let banner = display::host_stream_banner_state(&s)
            .map(|(text, _)| text)
            .unwrap_or_default();
        assert!(!banner.contains("控制队列溢出"), "banner={banner}");
    }

    fn assume_host_sessions(s: &mut State) {
        if s.host_sessions.is_empty() {
            apply_host_event(
                s,
                host_source::HostEvent::Sessions(vec![host_si("A", "serial")]),
            );
        }
    }

    #[test]
    fn p2_log_key_revision_and_row_cache_clear_on_overflow_reset_switch_clear() {
        use std::rc::Rc;
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        log_state(&mut s, "A", 1, 1, host_source::LogStatus::default());
        log_append(&mut s, "A", 1, 1, vec![(1, "a1".into())]);
        let base = s.log_key_revision;
        // 普通追加：key 前缀不变，append-only 版本不推进。
        log_append(&mut s, "A", 1, 1, vec![(2, "a2".into())]);
        assert_eq!(s.log_key_revision, base);

        // 溢出丢最旧行：key 下标整体前移，必须推进 key 拓扑版本触发全量重核。
        let big: Vec<(u64, String)> = (3..2003).map(|i| (i, format!("x{i}"))).collect();
        log_append(&mut s, "A", 1, 1, big);
        assert_eq!(s.lines.len(), MAX_LINES);
        assert!(s.log_key_revision > base, "溢出必须推进 log_key_revision");
        let after_overflow = s.log_key_revision;

        // 重置（新行集合）同样推进版本并清缓存。
        log_reset(&mut s, "A", 1, 2, vec![(1, "reset".into())]);
        assert!(s.log_key_revision > after_overflow);
        assert_eq!(s.lines.len(), 1);

        // 清空活动日志：推进版本 + 清空行/内容缓存。
        let line = LogLine::new(1, "cached".into());
        let ck = crate::rows::main_content_key(&line, false, true, 0);
        let content = Rc::new(crate::rows::build_content(&line, ck));
        s.row_cache.borrow_mut().insert_content(ck, content);
        assert_eq!(s.row_cache.borrow().content_len(), 1);
        let before_clear = s.log_key_revision;
        host_adapter::clear_host_log(&mut s);
        assert_ne!(s.log_key_revision, before_clear);
        assert_eq!(s.row_cache.borrow().content_len(), 0);
        assert_eq!(s.row_cache.borrow().row_len(), 0);

        // 会话切换：推进版本 + 清空缓存（不把旧会话行缓存带入新会话）。
        log_append(&mut s, "A", 1, 3, vec![(1, "a".into())]);
        let line2 = LogLine::new(2, "cached2".into());
        let ck2 = crate::rows::main_content_key(&line2, false, true, 0);
        s.row_cache
            .borrow_mut()
            .insert_content(ck2, Rc::new(crate::rows::build_content(&line2, ck2)));
        let before_switch = s.log_key_revision;
        assert!(host_adapter::select_host_session(&mut s, "B"));
        assert_ne!(s.log_key_revision, before_switch);
        assert_eq!(s.row_cache.borrow().content_len(), 0);
        assert_eq!(s.row_cache.borrow().row_len(), 0);
    }

    #[test]
    fn p2_split_lines_revision_tracks_only_line_changes() {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![host_si("A", "serial"), host_si("B", "serial")]),
        );
        subscribe(&mut s, "A", 1);
        subscribe(&mut s, "B", 2);
        assert!(host_adapter::select_host_session(&mut s, "A"));
        host_adapter::host_toggle_split(&mut s);
        assert_eq!(s.host_split.as_deref(), Some("B"));
        let _hub = attach_hub(&mut s);
        host_adapter::apply_host_event(&mut s, hub_log_state("B", 2, 1));
        let lines_rev = s.host_buffers["B"].lines_revision;

        // 仅状态变化：状态已应用，但分栏行版本不变（副栏无需重排/重核 key）。
        let mut changed_status = host_source::LogStatus::default();
        changed_status.state = host_source::LogStreamState::Streaming;
        changed_status.ignored_frames = 9;
        host_adapter::apply_host_event(
            &mut s,
            host_source::HostEvent::LogState {
                session_id: "B".to_string(),
                generation: 2,
                connection: 1,
                status: changed_status,
            },
        );
        assert_eq!(s.host_buffers["B"].host_status.ignored_frames, 9);
        assert_eq!(s.host_buffers["B"].lines_revision, lines_rev);

        // 追加：分栏行版本推进。
        host_adapter::apply_host_event(&mut s, hub_append("B", 2, std::iter::once(1)));
        assert_eq!(s.host_buffers["B"].lines.len(), 1);
        assert_eq!(s.host_buffers["B"].lines_revision, lines_rev.wrapping_add(1));

        // 重置：分栏行版本再推进。
        let before_reset = s.host_buffers["B"].lines_revision;
        log_reset(&mut s, "B", 2, 1, vec![(1, "b".into())]);
        assert_eq!(s.host_buffers["B"].lines.len(), 1);
        assert_eq!(
            s.host_buffers["B"].lines_revision,
            before_reset.wrapping_add(1)
        );
    }

    // ────────── 启动体验：首帧完整框架 / 布局恢复 / 未知态 / 分级提示 / 失败保留与恢复 ──────────

    fn render_view(s: State, w: f32, h: f32) -> Vec<rune::ElementInfo> {
        // view 会写进程级 SYSTEM_DARK；与依赖该全局的 theme 测试串行，避免并行偶发红。
        let _guard = crate::theme::SYSTEM_DARK_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let mut rt = rune::Runtime::new(s, display::view, (w, h), rune::Env::new(true, 1.0));
        rt.frame(0.0);
        rt.elements()
    }

    fn has_key(elements: &[rune::ElementInfo], key: &str) -> bool {
        elements
            .iter()
            .any(|element| !element.exiting && element.key.as_deref() == Some(key))
    }

    fn has_text(elements: &[rune::ElementInfo], needle: &str) -> bool {
        elements.iter().any(|element| {
            !element.exiting
                && (element
                    .text
                    .as_deref()
                    .is_some_and(|text| text.contains(needle))
                    || element
                        .label
                        .as_deref()
                        .is_some_and(|label| label.contains(needle)))
        })
    }

    fn element_disabled(elements: &[rune::ElementInfo], key: &str) -> Option<bool> {
        elements
            .iter()
            .find(|element| !element.exiting && element.key.as_deref() == Some(key))
            .map(|element| element.disabled)
    }

    fn restored_layout_state() -> State {
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.host_split = None;
        s.host_split_vertical = false;
        s.selected = false;
        s.tab_open = false;
        layout::apply(
            &mut s,
            &layout::Layout {
                sidebar_open: true,
                sidebar_width: 420.0,
                selected: Some("s2".into()),
                tabs: vec!["s1".into(), "s2".into(), "s3".into()],
                split: Some("s3".into()),
                split_vertical: true,
                window: Some((1360.0, 860.0)),
            },
        );
        s.startup_epoch = 0.0;
        s.now = 0.0;
        s
    }

    fn failed_host_state() -> State {
        let mut s = host_state();
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("s1", "serial"),
                host_si("s2", "serial"),
            ]),
        );
        subscribe(&mut s, "s1", 1);
        log_state(&mut s, "s1", 1, 1, status_with(host_source::LogStreamState::Streaming));
        log_reset(
            &mut s,
            "s1",
            1,
            1,
            vec![(1, "line-one".into()), (2, "line-two".into())],
        );
        s.host_split = Some("s2".into());
        s.host_split_vertical = true;
        s.startup_epoch = 0.0;
        s.now = 0.5;
        apply_host_event(
            &mut s,
            host_source::HostEvent::Error("discovery 缺失".into()),
        );
        s
    }

    #[test]
    fn startup_first_frame_has_full_framework_without_waiting_page() {
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.host_split = None;
        s.selected = false;
        s.tab_open = false;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        let elements = render_view(s, 1280.0, 820.0);
        for key in [
            "sh-topbar",
            "sh-sidebar",
            "tree-skeleton",
            "content-skeleton",
            "tabs-skeleton",
            "log-skeleton",
        ] {
            assert!(has_key(&elements, key), "首帧缺少完整框架元素 {key}");
        }
        assert!(!has_key(&elements, "startup-placeholder"), "旧整页等待占位必须删除");
        assert!(!has_key(&elements, "empty-state"), "未确认不得显示空态");
        assert!(!has_key(&elements, "tree-empty"), "未确认不得显示空树态");
        assert!(!has_text(&elements, "正在启动主机…"));
        assert!(!has_text(&elements, "正在连接 Host…"));
        assert!(!has_text(&elements, "暂无活动会话"));
        assert!(has_text(&elements, "恢复中"), "顶栏胶囊显示未知/恢复中");
        assert!(!has_text(&elements, "已连接"), "未确认不得误报已连接");
        assert_eq!(element_disabled(&elements, "new-session"), Some(true), "未知态禁用新建会话");
    }

    #[test]
    fn startup_restores_layout_unknown_then_reconciles_without_rpc() {
        let elements = render_view(restored_layout_state(), 1360.0, 860.0);
        for key in [
            "tab-s1",
            "tab-s2",
            "tab-s3",
            "host-session-s1",
            "host-session-s2",
            "host-session-s3",
            "split-pane-s3",
        ] {
            assert!(has_key(&elements, key), "恢复布局缺少 {key}");
        }
        assert!(!has_key(&elements, "content-skeleton"), "有恢复选中时直接展示标签与日志骨架");
        assert!(!has_key(&elements, "empty-state"));
        assert!(!has_key(&elements, "tree-empty"));
        assert!(has_text(&elements, "恢复中"));
        assert!(has_text(&elements, "状态未知"));
        assert!(has_text(&elements, "正在恢复会话…"));
        assert!(!has_text(&elements, "已连接"));
        assert!(!has_text(&elements, "在线"));
        assert!(!has_text(&elements, "离线"));
        assert_eq!(element_disabled(&elements, "tab-close-s1"), Some(true), "未知态禁用关闭会话");
        assert_eq!(element_disabled(&elements, "send-button"), Some(true), "未知态禁用发送");

        // 未知态下所有设备/写操作都不产生 RPC。
        let mut s = restored_layout_state();
        let (tx, rx) = std::sync::mpsc::sync_channel(32);
        s.host_cmd = Some(tx);
        s.send = TextEdit::new("hi");
        serial::send(&mut s);
        ssh::request(&mut s, ssh::Op::Guard);
        history::open(&mut s);
        display::host_submit_inline_rename(&mut s, "s2", "new".into());
        s.project_dialog.open_new();
        display::submit_project_create(&mut s);
        s.new_session_error = None;
        display::submit_new_session(&mut s);
        host_adapter::host_close_session(&mut s, "s2");
        host_adapter::host_retry_session(&mut s, "s2");
        host_adapter::host_open_rename(&mut s);
        host_adapter::host_open_session_edit(&mut s, "s2");
        host_adapter::host_open_project_rename(&mut s, "p1");
        s.host_rename = Some(("s2".into(), TextEdit::new("new")));
        host_adapter::host_submit_rename(&mut s);
        s.project_rename_inline = Some(("p1".into(), TextEdit::new("P1")));
        host_adapter::host_submit_project_rename(&mut s);
        s.session_edit = Some(SessionEdit::open(&host_si("s2", "serial")));
        host_adapter::host_submit_session_edit(&mut s);
        assert!(rx.try_recv().is_err(), "未知态不得产生任何 RPC");
        assert_eq!(
            s.session_edit.as_ref().and_then(|edit| edit.error.as_deref()),
            Some("本地服务恢复中")
        );
        assert_eq!(s.history.error.as_deref(), Some("本地服务恢复中"));
        assert_eq!(
            s.new_session_error.as_ref().map(|error| error.body.as_str()),
            Some("本地服务恢复中")
        );
        assert_eq!(s.project_dialog.error.as_deref(), Some("本地服务恢复中"));

        // 已有旧会话投影但未确认：点击激活也不得发 RPC。
        let mut stale = host_state();
        stale.host_sessions_loaded = false;
        stale.host_sessions = vec![host_si("s1", "serial")];
        stale.host_selected = Some("s1".into());
        let (tx2, rx2) = std::sync::mpsc::sync_channel(8);
        stale.host_cmd = Some(tx2);
        assert!(host_adapter::activate_host_session(&mut stale, "s1"));
        assert!(rx2.try_recv().is_err());
        assert_eq!(stale.host_action_error.as_deref(), Some("本地服务恢复中"));

        // Host 确认后按 sessions.list 对账：保留选中/tab/分栏方向，丢弃消失的 s3，追加 s4；不重连/不激活设备。
        let mut s = restored_layout_state();
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        apply_host_event(
            &mut s,
            host_source::HostEvent::Status {
                running: true,
                version: "0.4.0".into(),
            },
        );
        assert!(!startup::confirmed(&s), "仅 Status 运行中仍等 sessions.list");
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("s1", "serial"),
                host_si("s2", "serial"),
                host_si("s4", "serial"),
            ]),
        );
        assert!(startup::confirmed(&s));
        assert_eq!(s.host_selected.as_deref(), Some("s2"), "恢复的选中会话保留");
        assert_eq!(
            s.host_tabs,
            vec!["s1".to_string(), "s2".to_string(), "s4".to_string()],
            "保留存在 tab、丢弃消失 s3、追加新 s4"
        );
        assert_eq!(s.host_split.as_deref(), Some("s1"), "消失的分栏换成另一个 tab");
        assert!(s.host_split_vertical, "分栏方向保留");
        assert!(s.selected && s.tab_open);
        assert!(rx.try_recv().is_err(), "对账不重连设备、不激活会话");
        let elements = render_view(s, 1360.0, 860.0);
        for key in ["tab-s1", "tab-s2", "tab-s4"] {
            assert!(has_key(&elements, key), "对账后缺少 {key}");
        }
        assert!(!has_key(&elements, "tab-s3"));
        assert!(has_text(&elements, "已连接"));
        assert!(!has_text(&elements, "正在恢复会话…"));
        assert!(!has_key(&elements, "startup-banner"));
    }

    #[test]
    fn unknown_state_blocks_rpc_and_empty_state_only_after_confirmed_empty() {
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.selected = false;
        s.tab_open = false;
        s.startup_epoch = 0.0;
        s.now = 0.0;
        let (tx, rx) = std::sync::mpsc::sync_channel(16);
        s.host_cmd = Some(tx);
        s.send = TextEdit::new("hi");
        serial::send(&mut s);
        ssh::request(&mut s, ssh::Op::Guard);
        history::open(&mut s);
        display::host_submit_inline_rename(&mut s, "s1", "x".into());
        s.project_dialog.open_new();
        display::submit_project_create(&mut s);
        s.new_session_error = None;
        display::submit_new_session(&mut s);
        host_adapter::host_close_session(&mut s, "s1");
        host_adapter::host_retry_session(&mut s, "s1");
        host_adapter::host_open_rename(&mut s);
        host_adapter::host_open_session_edit(&mut s, "s1");
        host_adapter::host_open_project_rename(&mut s, "p1");
        assert!(rx.try_recv().is_err(), "未知态不得产生任何 RPC");
        assert_eq!(s.history.error.as_deref(), Some("本地服务恢复中"));
        assert_eq!(s.project_dialog.error.as_deref(), Some("本地服务恢复中"));
        assert_eq!(
            s.new_session_error.as_ref().map(|error| error.body.as_str()),
            Some("本地服务恢复中")
        );
        let elements = render_view(s, 1280.0, 820.0);
        assert!(has_key(&elements, "content-skeleton"));
        assert!(has_key(&elements, "tree-skeleton"));
        assert!(!has_key(&elements, "empty-state"));
        assert!(!has_key(&elements, "tree-empty"));
        assert!(!has_text(&elements, "暂无活动会话"));

        // 只有 Host 确认列表为空才显示空态。
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_sessions.clear();
        s.host_projects.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.selected = false;
        s.tab_open = false;
        apply_host_event(
            &mut s,
            host_source::HostEvent::Status {
                running: true,
                version: "0.4.0".into(),
            },
        );
        assert!(!startup::confirmed(&s));
        apply_host_event(&mut s, host_source::HostEvent::Sessions(Vec::new()));
        assert!(startup::confirmed(&s));
        let elements = render_view(s, 1280.0, 820.0);
        assert!(has_key(&elements, "empty-state"));
        assert!(has_key(&elements, "tree-empty"));
        assert!(!has_key(&elements, "content-skeleton"));
        assert!(!has_text(&elements, "正在恢复会话…"));
    }

    #[test]
    fn host_failure_preserves_content_and_recovery_withdraws_banner_and_diagnostics() {
        let mut s = failed_host_state();
        assert!(!startup::confirmed(&s));
        assert_eq!(s.host_selected.as_deref(), Some("s1"), "失败保留选中");
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string()]);
        assert_eq!(s.host_split.as_deref(), Some("s2"), "失败保留分栏");
        assert_eq!(s.lines.len(), 2, "失败保留日志内容");
        assert_eq!(s.host_sessions.len(), 2, "失败保留会话投影（未知态展示）");
        let banner = display::startup_banner_state(&s).expect("失败提示条");
        assert_eq!(banner.text, "本地服务连接失败");
        assert!(banner.retry && banner.diagnostics);
        let details = startup::diagnostics_lines(&s).join("\n");
        assert!(details.contains("discovery 缺失"));

        // 失败态渲染：内容保留 + 失败条（技术细节只在诊断面板）。
        let elements = render_view(failed_host_state(), 1280.0, 820.0);
        assert!(has_key(&elements, "startup-banner"));
        assert!(has_key(&elements, "startup-retry"));
        assert!(has_key(&elements, "startup-diagnostics-toggle"));
        assert!(has_text(&elements, "本地服务连接失败"));
        assert!(!has_text(&elements, "discovery 缺失"), "错误细节只在诊断入口");
        assert!(has_key(&elements, "tab-s1"));
        assert!(has_key(&elements, "tab-s2"));
        assert!(has_key(&elements, "split-pane-s2"));
        assert!(has_text(&elements, "line-one"), "失败不替换/清空现有日志内容");
        assert!(!has_key(&elements, "empty-state"));
        assert!(!has_key(&elements, "startup-placeholder"));

        // 展开诊断后可见错误、锁/发现目录等细节。
        let mut with_diag = failed_host_state();
        startup::toggle_diagnostics(&mut with_diag);
        let elements = render_view(with_diag, 1280.0, 820.0);
        assert!(has_key(&elements, "startup-diagnostics"));
        assert!(has_text(&elements, "discovery 缺失"));
        assert!(has_text(&elements, "锁文件:"));
        assert!(has_text(&elements, "发现目录:"));

        // 恢复：自动撤下提示/诊断，选中/tabs/分栏/日志原地保留。
        startup::toggle_diagnostics(&mut s);
        assert!(s.startup_diag_open);
        apply_host_event(
            &mut s,
            host_source::HostEvent::Status {
                running: true,
                version: "0.4.0".into(),
            },
        );
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("s1", "serial"),
                host_si("s2", "serial"),
            ]),
        );
        assert!(startup::confirmed(&s));
        assert!(!s.startup_diag_open, "恢复后自动收起诊断");
        assert_eq!(display::startup_banner_state(&s), None, "恢复后撤下提示");
        assert_eq!(s.host_selected.as_deref(), Some("s1"));
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string()]);
        assert_eq!(s.host_split.as_deref(), Some("s2"));
        assert_eq!(s.lines.len(), 2, "恢复对账不丢已有日志内容");
    }

    #[test]
    fn retry_restarts_host_and_clears_failure_without_clearing_content() {
        let mut s = failed_host_state();
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        s.host_retry = Some(tx);
        s.host_error = Some("host/spawn-failed".into());
        s.now = 12.0;
        s.window_shown = true;
        let lines_before = s.lines.len();
        let tabs_before = s.host_tabs.clone();
        host_adapter::retry_host(&mut s);
        assert!(rx.try_recv().is_ok(), "重试唤醒后台发现/启动线程");
        assert_eq!(s.startup_retry_count, 1);
        assert!(!s.host_running);
        assert!(!s.host_sessions_loaded);
        assert_eq!(s.lines.len(), lines_before, "重试不清空日志");
        assert_eq!(s.host_tabs, tabs_before, "重试不清空布局");
        assert_eq!(s.host_selected.as_deref(), Some("s1"));
        // 失败态（重试中）显示失败/恢复提示并提供重试/诊断入口（host_retrying 不随 retry 清除）。
        let banner = display::startup_banner_state(&s).expect("重试中提示");
        assert_eq!(banner.text, "本地服务连接失败");
        assert!(banner.retry && banner.diagnostics);

        apply_host_event(
            &mut s,
            host_source::HostEvent::Status {
                running: true,
                version: "0.4.0".into(),
            },
        );
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("s1", "serial"),
                host_si("s2", "serial"),
            ]),
        );
        assert!(startup::confirmed(&s));
        assert_eq!(display::startup_banner_state(&s), None);
        assert_eq!(s.host_selected.as_deref(), Some("s1"));
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string()]);

        // 隔离只读路径没有重试通道：重试只清状态、不 panic，数据面自行重读发现。
        let mut legacy = host_state();
        legacy.host_error = Some("old".into());
        legacy.host_retry = None;
        host_adapter::retry_host(&mut legacy);
        assert_eq!(legacy.startup_retry_count, 1);
        assert_eq!(legacy.host_error, None);
    }

    #[test]
    fn retry_channel_is_bounded_and_coalesces_requests() {
        let mut s = failed_host_state();
        let (tx, rx) = std::sync::mpsc::sync_channel::<()>(1);
        s.host_retry = Some(tx);
        host_adapter::retry_host(&mut s);
        host_adapter::retry_host(&mut s);
        host_adapter::retry_host(&mut s);
        assert_eq!(s.startup_retry_count, 3, "每次都记诊断/指标");
        assert!(rx.try_recv().is_ok(), "有界通道里只有一个待处理重试令牌");
        assert!(rx.try_recv().is_err(), "连点重试合并且不堆积/不阻塞");
    }

    #[test]
    fn poll_emits_hint_transitions_at_thresholds() {
        let mut s = host_state();
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_sessions.clear();
        s.host_tabs.clear();
        s.host_selected = None;
        s.selected = false;
        s.tab_open = false;
        s.startup_epoch = 0.0;
        s.window_shown = true;
        let mut tx = rune::Tx::default();
        assert!(!poll(&mut s, 0.5, &mut tx), "0.5s 无提示不要求重绘");
        assert_eq!(s.startup_hint_level, startup::HintLevel::None);
        assert!(!poll(&mut s, 1.0, &mut tx), "隐藏 ≤2s 期间不显示 1s 提示");
        assert_eq!(s.startup_hint_level, startup::HintLevel::None);
        assert!(!poll(&mut s, 2.0, &mut tx), "2s 边界仍无提示");
        assert_eq!(s.startup_hint_level, startup::HintLevel::None);
        assert!(poll(&mut s, 3.0, &mut tx), "3s 恢复中触发重绘");
        assert_eq!(s.startup_hint_level, startup::HintLevel::Recovering);
        assert!(poll(&mut s, 10.0, &mut tx));
        assert_eq!(s.startup_hint_level, startup::HintLevel::Retry);
        assert!(!poll(&mut s, 11.0, &mut tx), "阈值不再变化时不重复标脏");

        // 首拍把 now 对齐到进程启动时刻（测试无 PROCESS_START 时 offset=now → epoch=0）。
        let mut s = host_state();
        s.startup_epoch = f64::NAN;
        poll(&mut s, 5.0, &mut tx);
        assert!(s.startup_epoch.is_finite());
    }

    fn hidden_startup_state() -> State {
        let mut s = host_state();
        s.ui_ready = false;
        s.ui_ready_ms = 0.0;
        s.window_shown = false;
        s.window_shown_reason = None;
        s.window_visible = true;
        s.host_running = false;
        s.host_sessions_loaded = false;
        s.host_error = None;
        s.host_stopped = false;
        s.startup_epoch = 0.0;
        s.startup_hint_level = startup::HintLevel::None;
        s
    }

    /// 隐藏建窗路径（`visible(false)`）不会触发 `on_frame_encoded`/`on_frame_presented`：
    /// 首个 poll 完成即 ui_ready，Host 确认后即可 show，不需要任何隐藏期编码帧。
    #[test]
    fn hidden_window_is_ui_ready_on_first_poll_and_shows_when_confirmed_without_encoded_frame() {
        let mut s = hidden_startup_state();
        let mut tx = rune::Tx::default();
        poll(&mut s, 0.05, &mut tx);
        assert!(s.ui_ready, "首个 poll 完成即置 ui_ready（不依赖隐藏窗口出帧）");
        assert_finite_ui_ready(&s);
        assert!(!s.window_shown, "未确认且 <2s 保持隐藏");
        assert!(!startup::show_ready(&s), "未确认且 <2s 不显示");

        apply_host_event(
            &mut s,
            host_source::HostEvent::Status {
                running: true,
                version: "0.5.0".into(),
            },
        );
        apply_host_event(&mut s, host_source::HostEvent::Sessions(Vec::new()));
        assert!(startup::confirmed(&s));
        assert!(startup::show_ready(&s), "确认后无需隐藏期编码帧即可 show");
        assert_eq!(startup::show_reason(&s), startup::ShowReason::SessionsConfirmed);
    }

    /// 2s 超时路径：首个 poll 已置 ui_ready，自进程启动 2s 到点即可 show（无 Host 确认/出帧）。
    #[test]
    fn hidden_window_shows_on_two_second_timeout_without_confirmation_or_encoded_frame() {
        let mut s = hidden_startup_state();
        let mut tx = rune::Tx::default();
        poll(&mut s, 0.02, &mut tx);
        assert!(s.ui_ready);
        assert!(!startup::show_ready(&s), "隐藏且未确认且 <2s 不显示");

        let mut tx = rune::Tx::default();
        poll(&mut s, 1.999, &mut tx);
        assert!(!startup::show_ready(&s), "2s 前仍等待 Host 确认");
        assert!(!s.window_shown);

        let mut tx = rune::Tx::default();
        poll(&mut s, 2.0, &mut tx);
        assert!(startup::show_ready(&s), "2s 超时解除显示等待");
        assert_eq!(startup::show_reason(&s), startup::ShowReason::Timeout);
    }

    /// 即使首个 poll 迟到（≥2s 才发生），同一次 poll 也先置 ui_ready 再满足超时显示条件。
    #[test]
    fn late_first_poll_marks_ui_ready_and_shows_on_timeout_without_encoded_frame() {
        let mut s = hidden_startup_state();
        let mut tx = rune::Tx::default();
        assert!(!s.ui_ready);
        poll(&mut s, 2.5, &mut tx);
        assert!(s.ui_ready, "迟到首个 poll 仍置 ui_ready");
        assert!(startup::show_ready(&s));
        assert_eq!(startup::show_reason(&s), startup::ShowReason::Timeout);
    }

    fn assert_finite_ui_ready(s: &State) {
        assert!(s.ui_ready_ms.is_finite() && s.ui_ready_ms >= 0.0);
    }

    #[test]
    fn entry_mode_and_layout_enabled_isolate_scenes_fixtures_and_legacy() {
        let prod = entry_mode_from("", false, 0.0);
        assert_eq!(prod, EntryMode { host_legacy: false, host_mode: true });
        assert!(layout::enabled(prod.host_mode, prod.host_legacy, false));
        assert!(!layout::enabled(prod.host_mode, prod.host_legacy, true), "测试不读写用户布局");

        for (source, scene, perf) in [
            ("", true, 0.0),
            ("fixture", false, 0.0),
            ("", false, 1.0),
        ] {
            let mode = entry_mode_from(source, scene, perf);
            assert!(!mode.host_mode, "场景/夹具不进入 Host 模式：{source:?}/{scene}/{perf}");
            assert!(!layout::enabled(mode.host_mode, mode.host_legacy, false));
        }
        let legacy = entry_mode_from("host", false, 0.0);
        assert_eq!(legacy, EntryMode { host_legacy: true, host_mode: true });
        assert!(!layout::enabled(legacy.host_mode, legacy.host_legacy, false), "旧隔离路径不读写布局");
        assert_eq!(parse_perf_feed(Some("1.5")), 1.5);
        assert_eq!(parse_perf_feed(Some("0")), 0.0);
        assert_eq!(parse_perf_feed(Some("bad")), 0.0);
        assert_eq!(parse_perf_feed(None), 0.0);
    }

    #[test]
    fn r1_startup_preview_skips_host_lifecycle_and_renders_unknown_first_frame() {
        let scene = SCENES
            .iter()
            .find(|(name, _)| *name == "r1-startup")
            .expect("r1-startup scene")
            .1;
        let mut s = State::default();
        scene(&mut s);
        assert!(s.host_mode && !s.host_running && s.host_preview);
        assert!(!host_adapter::should_setup_host(&s), "场景夹具不得启动真实 Host 生命周期/spawn");
        assert!(settle_ready_host(&s), "场景夹具 --settle 立即 ready，不等真实确认");
        assert!(!startup::confirmed(&s), "保持未知态首帧证据语义");
        // 真实调用 setup_host 也必须直接返回：不建命令通道/事件总线/重试通道/生命周期线程（无 spawn 分支）。
        host_adapter::setup_host(&mut s, std::sync::Arc::new(|| {}));
        assert!(s.host_hub.is_none(), "夹具不得启动数据面线程");
        assert!(s.host_cmd.is_none());
        assert!(s.host_retry.is_none());
        assert!(s.host_control.is_none(), "夹具不得启动生命周期线程");
        host_adapter::retry_host(&mut s);
        assert_eq!(s.startup_retry_count, 0, "夹具场景重试入口不产生副作用");
        let elements = render_view(s, 1280.0, 820.0);
        for key in [
            "sh-topbar",
            "sh-sidebar",
            "tree-skeleton",
            "content-skeleton",
            "tabs-skeleton",
            "log-skeleton",
        ] {
            assert!(has_key(&elements, key), "r1-startup 首帧缺少完整框架 {key}");
        }
        assert!(!has_key(&elements, "startup-placeholder"));
        assert!(!has_key(&elements, "empty-state"));
        assert!(!has_text(&elements, "正在启动主机…"));
        assert!(!has_text(&elements, "暂无活动会话"));
        assert!(has_text(&elements, "恢复中"));
        assert!(!has_text(&elements, "已连接"));
        assert_eq!(element_disabled(&elements, "new-session"), Some(true));

        // 生产 Host 入口与旧隔离路径仍走 setup；启动中 --settle 仍等真实确认/失败。
        let mut prod = State::default();
        prod.host_mode = true;
        prod.host_running = false;
        prod.host_preview = false;
        assert!(host_adapter::should_setup_host(&prod));
        assert!(!settle_ready_host(&prod));
        prod.host_error = Some("boom".into());
        assert!(settle_ready_host(&prod), "失败后不再等待真实确认");
        let mut legacy = State::default();
        legacy.host_mode = true;
        legacy.host_legacy = true;
        legacy.host_preview = false;
        legacy.host_running = false;
        assert!(host_adapter::should_setup_host(&legacy), "保留 host_legacy 路径");
    }

    #[test]
    fn unconfirmed_subscription_none_keeps_restored_selection_until_reconcile() {
        let mut s = restored_layout_state();
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        s.host_cmd = Some(tx);
        s.host_running = true;
        assert!(!startup::confirmed(&s), "会话列表未到达仍属未确认窗口");
        apply_host_event(
            &mut s,
            host_source::HostEvent::Subscription {
                session_id: None,
                generation: 3,
            },
        );
        assert_eq!(s.host_selected.as_deref(), Some("s2"), "未确认时保留恢复选中");
        assert!(s.selected && s.tab_open, "保留恢复的选中/tab 展示");
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string(), "s3".to_string()]);
        assert_eq!(s.host_split.as_deref(), Some("s3"), "保留恢复分栏");
        assert!(rx.try_recv().is_err());

        // 随后首次 Sessions 到达：仍以恢复的 s2 为选中，对账剔除 s3、追加 s4。
        apply_host_event(
            &mut s,
            host_source::HostEvent::Sessions(vec![
                host_si("s1", "serial"),
                host_si("s2", "serial"),
                host_si("s4", "serial"),
            ]),
        );
        assert!(startup::confirmed(&s));
        assert_eq!(s.host_selected.as_deref(), Some("s2"));
        assert_eq!(s.host_tabs, vec!["s1".to_string(), "s2".to_string(), "s4".to_string()]);
        assert_eq!(s.host_split.as_deref(), Some("s1"));
        assert!(rx.try_recv().is_err(), "对账不产生 RPC");
    }

    #[test]
    fn action_error_is_visible_and_failed_rename_keeps_user_input() {
        let mut s = restored_layout_state();
        s.host_rename_inline = Some(("s2".into(), TextEdit::new("新名字")));
        assert!(!display::commit_inline_rename(&mut s));
        assert_eq!(
            s.host_rename_inline.as_ref().map(|(id, edit)| (id.as_str(), edit.text.as_str())),
            Some(("s2", "新名字")),
            "未确认时内联改名失败保留用户输入"
        );
        assert_eq!(s.host_action_error.as_deref(), Some(crate::startup::RESTORING_TEXT));

        s.host_projects = vec![host_source::ProjectInfo {
            key: "p1".into(),
            name: "P1".into(),
            folders: vec![],
            legacy: false,
        }];
        s.project_rename_inline = Some(("p1".into(), TextEdit::new("P1 新名")));
        assert!(!host_adapter::host_submit_project_rename(&mut s));
        assert_eq!(
            s.project_rename_inline
                .as_ref()
                .map(|(key, edit)| (key.as_str(), edit.text.as_str())),
            Some(("p1", "P1 新名")),
            "未确认时项目改名失败保留编辑内容"
        );
        assert_eq!(s.host_action_error.as_deref(), Some(crate::startup::RESTORING_TEXT));
        let elements = render_view(s, 1360.0, 860.0);
        assert!(has_key(&elements, "host-action-error"), "动作错误必须可见渲染");
        assert!(has_text(&elements, crate::startup::RESTORING_TEXT));

        // 已确认时提交成功才关闭编辑并发送命令。
        let mut ok = host_state();
        let (tx, rx) = std::sync::mpsc::sync_channel(8);
        ok.host_cmd = Some(tx);
        ok.host_rename_inline = Some(("s1".into(), TextEdit::new("改名后")));
        assert!(display::commit_inline_rename(&mut ok));
        assert!(ok.host_rename_inline.is_none());
        assert_eq!(ok.rename_pending.as_deref(), Some("s1"));
        assert!(matches!(
            rx.try_recv(),
            Ok(host_source::HostCommand::Rename { .. })
        ));
        ok.host_projects = vec![host_source::ProjectInfo {
            key: "p1".into(),
            name: "P1".into(),
            folders: vec![],
            legacy: false,
        }];
        ok.project_rename_inline = Some(("p1".into(), TextEdit::new("P1 新名")));
        assert!(host_adapter::host_submit_project_rename(&mut ok));
        assert!(ok.project_rename_inline.is_none());
        assert!(matches!(
            rx.try_recv(),
            Ok(host_source::HostCommand::ProjectRename { .. })
        ));
    }

    #[test]
    fn startup_banner_stays_hidden_before_one_second_even_with_diagnostics_open() {
        let mut s = restored_layout_state();
        s.startup_epoch = 0.0;
        s.window_shown = true;
        s.startup_diag_open = true;
        s.now = 0.5;
        assert_eq!(display::startup_banner_state(&s), None, "<1s 不显示任何提示");
        s.now = 3.0;
        let banner = display::startup_banner_state(&s).expect(">=3s 恢复提示");
        assert_eq!(banner.text, crate::startup::RECOVERING_TEXT);
        assert!(banner.diagnostics, "已打开诊断入口仍保留");
    }

}
