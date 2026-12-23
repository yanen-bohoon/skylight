//! 烧录 presence 呈现（B5 前端面板已按 owner 指示移除）。
//!
//! 保留 Host 会话投影驱动的烧录中/设备丢失状态显示（`presence:suspended` → 发送栏只读、
//! 提示文案、状态条），日志视图里 `source:"flash"` / `source:"agent"` 的烧录输出仍按普通
//! 日志行展示。Host 侧 `serial.flash` 能力与 MCP/Agent 调用不受影响。

use crate::State;

pub(crate) struct Panel {
    owner: Option<String>,
    session_presence: String,
    pub(crate) device_lost: bool,
}

impl Default for Panel {
    fn default() -> Self {
        Self {
            owner: None,
            session_presence: String::new(),
            device_lost: false,
        }
    }
}

/// 选中串口会话的 presence / 设备丢失迁移（由 `apply_sessions` 与 `poll` 调用）。
pub(crate) fn sync(s: &mut State) {
    if !s.host_mode {
        return;
    }
    let selected = s.host_selected.clone();
    if s.flash.owner != selected {
        s.flash.owner = selected.clone();
        s.flash.device_lost = false;
        s.flash.session_presence.clear();
    }
    let Some(id) = selected else { return };
    let Some(session) = s.host_sessions.iter().find(|session| session.id == id) else {
        return;
    };
    if session.session_type != "serial" {
        return;
    }
    let presence = session.presence.clone();
    if presence != s.flash.session_presence {
        let old = std::mem::replace(&mut s.flash.session_presence, presence.clone());
        if presence == "online" {
            // 恢复/重试成功后不再保留设备丢失状态。
            s.flash.device_lost = false;
        } else if old == "suspended" && presence != "suspended" {
            s.flash.device_lost = true;
        }
    }
}

/// 烧录窗口是否挂起：Host 模式下由会话投影 `presence == "suspended"` 驱动（flashing/resuming），
/// 夹具场景（`--scene flashing`）仅用于视觉基线。
pub(crate) fn flashing_now(s: &State) -> bool {
    if !s.host_mode {
        return s.fixture_flashing;
    }
    let Some(id) = s.host_selected.as_deref() else {
        return false;
    };
    s.host_sessions
        .iter()
        .any(|session| session.id == id && session.session_type == "serial" && session.presence == "suspended")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum BannerTone {
    Warn,
    Danger,
}

/// 状态横幅：只展示会话 presence 驱动的烧录中/设备丢失状态（面板与请求状态已移除）。
pub(crate) fn banner_state(s: &State) -> Option<(String, BannerTone)> {
    if flashing_now(s) {
        if !s.host_mode {
            return Some(("烧录中".to_string(), BannerTone::Warn));
        }
        return Some((
            "烧录中 · 串口已挂起".to_string(),
            BannerTone::Warn,
        ));
    }
    if !s.host_mode {
        return None;
    }
    if s.flash.device_lost {
        let Some(id) = s.host_selected.as_deref() else {
            return None;
        };
        let Some(session) = s.host_sessions.iter().find(|session| session.id == id) else {
            return None;
        };
        if session.session_type == "serial" && !session.online() {
            if session.state == "error" {
                return Some((
                    "设备丢失 · 严格会话已置错误".to_string(),
                    BannerTone::Danger,
                ));
            }
            return Some((
                format!("设备丢失 · 等待设备（{} / {}）", session.state, session.presence),
                BannerTone::Warn,
            ));
        }
    }
    None
}
