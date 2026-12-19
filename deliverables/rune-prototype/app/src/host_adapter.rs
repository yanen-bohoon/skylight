//! Host 适配层（R4 Standards 2 拆分）：Host 事件 → UI 状态投影、
//! 固定订阅选择、日志清空、有界队列批取。行为与拆分前 `main.rs` 完全一致。
use rune::Waker;
use std::sync::mpsc::Receiver;

use crate::host_source;
use crate::log_model::LogLine;
use crate::{HOST_EVENT_QUEUE, HostSubscription, MAX_LINES, State};

pub(crate) fn setup_host(s: &mut State, waker: Waker) {
    if !s.host_mode {
        return;
    }
    let (tx, rx) = std::sync::mpsc::sync_channel(HOST_EVENT_QUEUE);
    s.host_rx = Some(rx);
    let discovery = std::env::var("SKYLIGHT_DISCOVERY").ok();
    host_source::spawn(discovery, tx, waker);
}

pub(crate) fn host_event_is_current(s: &State, session_id: &str, generation: u64, connection: u64) -> bool {
    let Some(sub) = &s.host_subscription else { return false };
    if connection == 0 || sub.session_id != session_id || sub.generation != generation {
        return false;
    }
    connection >= s.host_connection
}

pub(crate) fn host_subscribed_to(s: &State, id: &str) -> bool {
    s.host_subscription
        .as_ref()
        .is_some_and(|sub| sub.session_id == id)
}

pub(crate) fn select_host_session(s: &mut State, id: &str) -> bool {
    if s.host_mode && !host_subscribed_to(s, id) {
        return false;
    }
    s.host_selected = Some(id.to_string());
    s.selected = true;
    s.tab_open = true;
    true
}

pub(crate) fn clear_host_log(s: &mut State) {
    s.lines.clear();
    s.next_seq = 1;
    s.host_connection = 0;
    s.host_status = host_source::LogStatus::default();
    s.host_dropped_lines = 0;
    s.pending_count = 0;
    s.log_revision = s.log_revision.wrapping_add(1);
}

pub(crate) fn apply_host_event(s: &mut State, event: host_source::HostEvent) {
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
                .map(|(seq, text)| LogLine::new(seq, text))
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
                s.lines.push_back(LogLine::new(seq, text));
            }
            if s.lines.len() > MAX_LINES {
                let excess = s.lines.len() - MAX_LINES;
                s.lines.drain(0..excess);
                s.host_dropped_lines += excess as u64;
            }
            if s.paused {
                s.pending_count = s.pending_count.saturating_add(added).min(MAX_LINES);
            }
            s.log_revision = s.log_revision.wrapping_add(1);
        }
        host_source::HostEvent::Error(message) => {
            s.host_error = Some(message);
            s.host_running = false;
        }
    }
}

pub(crate) fn take_host_events(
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
