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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::SessionInfo;

    fn serial_session(id: &str, state: &str, presence: &str) -> SessionInfo {
        SessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            path: "COM7".to_string(),
            baud: 115200,
            project: "demo".to_string(),
            project_key: String::new(),
            object_key: String::new(),
            session_type: "serial".to_string(),
            state: state.to_string(),
            presence: presence.to_string(),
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

    #[test]
    fn fixture_flash_banner_is_warn_without_host() {
        let mut s = State::default();
        s.host_mode = false;
        s.fixture_flashing = true;
        assert!(flashing_now(&s));
        assert_eq!(banner_state(&s), Some(("烧录中".to_string(), BannerTone::Warn)));
        s.fixture_flashing = false;
        assert!(!flashing_now(&s));
        assert_eq!(banner_state(&s), None);
    }

    #[test]
    fn host_presence_drives_flashing_and_device_lost_recovery() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_selected = Some("s1".to_string());
        s.host_sessions = vec![serial_session("s1", "open", "online")];
        sync(&mut s);
        assert!(!flashing_now(&s));
        assert!(!s.flash.device_lost);
        assert_eq!(banner_state(&s), None);

        s.host_sessions[0].presence = "suspended".to_string();
        sync(&mut s);
        assert!(flashing_now(&s));
        assert_eq!(
            banner_state(&s),
            Some(("烧录中 · 串口已挂起".to_string(), BannerTone::Warn))
        );

        s.host_sessions[0].presence = "offline".to_string();
        s.host_sessions[0].state = "waiting-device".to_string();
        sync(&mut s);
        assert!(s.flash.device_lost);
        assert!(!flashing_now(&s));
        assert_eq!(
            banner_state(&s),
            Some((
                "设备丢失 · 等待设备（waiting-device / offline）".to_string(),
                BannerTone::Warn
            ))
        );

        s.host_sessions[0].state = "error".to_string();
        assert_eq!(
            banner_state(&s),
            Some(("设备丢失 · 严格会话已置错误".to_string(), BannerTone::Danger))
        );

        s.host_sessions[0].presence = "online".to_string();
        s.host_sessions[0].state = "open".to_string();
        sync(&mut s);
        assert!(!s.flash.device_lost);
        assert_eq!(banner_state(&s), None);

        // 恢复在线后再次挂起再恢复，仍能进入并清掉设备丢失态。
        s.host_sessions[0].presence = "suspended".to_string();
        sync(&mut s);
        s.host_sessions[0].presence = "online".to_string();
        sync(&mut s);
        assert!(!s.flash.device_lost);
        assert_eq!(banner_state(&s), None);
    }

    #[test]
    fn switching_selected_session_clears_previous_device_lost() {
        let mut s = State::default();
        s.host_mode = true;
        s.host_selected = Some("s1".to_string());
        s.host_sessions = vec![
            serial_session("s1", "open", "suspended"),
            serial_session("s2", "open", "online"),
        ];
        sync(&mut s);
        s.host_sessions[0].presence = "offline".to_string();
        sync(&mut s);
        assert!(s.flash.device_lost);
        s.host_selected = Some("s2".to_string());
        sync(&mut s);
        assert!(!s.flash.device_lost);
        assert_eq!(banner_state(&s), None);
    }
}
