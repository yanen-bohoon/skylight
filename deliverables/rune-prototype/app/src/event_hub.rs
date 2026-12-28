//! P1：Host 事件的总线。
//!
//! 取代旧的共享单队列（有界同步通道 + 每轮固定 64 事件）：现在
//! - 每个订阅会话各有独立的有界队列（事件数 + 行数双上限），互不挤占；
//! - 非会话事件（主机状态/会话列表/端口/项目/设备观测/串口 RPC 结果等）走控制队列；
//! - 每轮按轮转 + 每会话配额公平取出，单轮总工作量（事件数/行数）有界；
//! - 队列溢出按会话显式累计 `dropped_events/dropped_lines`，控制队列溢出同样显式记账；
//! - 订阅代次切换 / Unsubscribed / Host 端点切换会清空旧队列与旧 drop 记账；
//! - 空且无 drop 账本的会话队列在 drain 后回收，并同步修正轮转游标；
//! - 发布侧合并同会话连续 `LogAppend`（行合并、内存有界），并按队列深度/到达率/帧耗时
//!   给出自适应合帧参数（低负载即时、积压时降频并合并更大批次）；
//! - 唤醒合并（wake_pending），避免洪泛时每个事件都唤醒 UI。

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rune::Waker;

use crate::host_source::{HostEvent, MAX_SNAPSHOT_LINES};

/// 单会话队列的事件数上限。
pub(crate) const SESSION_QUEUE_MAX_EVENTS: usize = 256;
/// 单会话队列的日志行上限（双上限，防单会话大帧把内存顶爆）。
pub(crate) const SESSION_QUEUE_MAX_LINES: usize = 4096;
/// 发布侧对同会话连续 `LogAppend` 的尾部合并分块上限；取出侧再按负载自适应合并。
pub(crate) const SESSION_APPEND_COALESCE_LINES: usize = 256;
/// 控制队列事件上限。
pub(crate) const CONTROL_QUEUE_MAX_EVENTS: usize = 256;

/// 队列溢出/截断的显式记账（按会话独立；控制队列单独一份）。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct QueueDrops {
    pub(crate) dropped_events: u64,
    pub(crate) dropped_lines: u64,
}

/// Hub 当前积压量的低成本快照。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct QueueDepth {
    pub(crate) session_events: usize,
    pub(crate) session_lines: usize,
    pub(crate) control_events: usize,
}

impl QueueDepth {
    pub(crate) fn total_events(&self) -> usize {
        self.session_events + self.control_events
    }
}

/// 负载档位（由队列深度 / 到达率 / 上一帧应用耗时决定）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Pressure {
    Low,
    Medium,
    High,
}

/// 单轮取事件预算 + 合帧参数。`refresh_interval` 是积压未清时下一次泵送的间隔（秒），
/// 0 表示低负载不额外节流（有事件即下一帧处理）。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct DrainLimits {
    pub(crate) max_total_events: usize,
    pub(crate) max_total_lines: usize,
    pub(crate) per_session_events: usize,
    pub(crate) per_session_lines: usize,
    pub(crate) control_events: usize,
    pub(crate) coalesce_lines: usize,
    pub(crate) refresh_interval: f64,
}

/// 按负载自适应选择预算与刷新节奏：
/// - 低负载：积压小、到达率低、上一帧很快 → 每会话 16 事件/512 行，不降频（低延迟）；
/// - 中负载：积压或到达率升高 → 合并上限提升、刷新间隔约 30Hz；
/// - 高负载：持续积压 → 刷新间隔 50ms（20Hz），单轮/单会话预算有界，靠合并行保持吞吐。
pub(crate) fn adaptive_limits(
    depth: QueueDepth,
    arrival_rate_per_s: f64,
    last_apply_ms: f64,
) -> (Pressure, DrainLimits) {
    let backlog = depth.total_events();
    let pressure = if backlog >= 128
        || depth.session_lines >= 2048
        || arrival_rate_per_s >= 1500.0
        || last_apply_ms >= 12.0
    {
        Pressure::High
    } else if backlog >= 16
        || depth.session_lines >= 256
        || arrival_rate_per_s >= 400.0
        || last_apply_ms >= 5.0
    {
        Pressure::Medium
    } else {
        Pressure::Low
    };
    let limits = match pressure {
        Pressure::Low => DrainLimits {
            max_total_events: 96,
            max_total_lines: 1536,
            per_session_events: 16,
            per_session_lines: 512,
            control_events: 32,
            coalesce_lines: 256,
            refresh_interval: 0.0,
        },
        Pressure::Medium => DrainLimits {
            max_total_events: 96,
            max_total_lines: 1536,
            per_session_events: 16,
            per_session_lines: 512,
            control_events: 32,
            coalesce_lines: 512,
            refresh_interval: 1.0 / 30.0,
        },
        Pressure::High => DrainLimits {
            max_total_events: 72,
            max_total_lines: 1536,
            per_session_events: 12,
            per_session_lines: 384,
            control_events: 24,
            coalesce_lines: 1024,
            refresh_interval: 0.05,
        },
    };
    (pressure, limits)
}

/// 某会话（或控制队列）在一轮里被取出的公平批次。
pub(crate) struct SessionBatch {
    pub(crate) events: Vec<HostEvent>,
    /// 按源事件数计（合并行后仍用于预算/诊断）。
    pub(crate) source_events: usize,
    pub(crate) lines: usize,
}

/// 一轮泵送的结果。`drops` / `control_drops` 是累计值（非增量），调用方按 max 合并进状态。
pub(crate) struct DrainResult {
    pub(crate) control: Vec<HostEvent>,
    pub(crate) sessions: Vec<SessionBatch>,
    pub(crate) drops: Vec<(String, QueueDrops)>,
    pub(crate) control_drops: QueueDrops,
    pub(crate) depth_before: QueueDepth,
    pub(crate) depth_after: QueueDepth,
    pub(crate) published_events: u64,
    pub(crate) published_lines: u64,
}

impl DrainResult {
    pub(crate) fn has_remaining(&self) -> bool {
        self.depth_after.total_events() > 0
    }
}

struct SessionQueue {
    id: String,
    events: VecDeque<HostEvent>,
    queued_lines: usize,
    drops: QueueDrops,
}

impl SessionQueue {
    fn new(id: String) -> Self {
        Self {
            id,
            events: VecDeque::new(),
            queued_lines: 0,
            drops: QueueDrops::default(),
        }
    }
}

struct HubInner {
    sessions: Vec<SessionQueue>,
    control: VecDeque<HostEvent>,
    control_drops: QueueDrops,
    rr_cursor: usize,
}

impl HubInner {
    fn depth(&self) -> QueueDepth {
        let mut session_events = 0;
        let mut session_lines = 0;
        for queue in &self.sessions {
            session_events += queue.events.len();
            session_lines += queue.queued_lines;
        }
        QueueDepth {
            session_events,
            session_lines,
            control_events: self.control.len(),
        }
    }

    /// 代次切换/退订时清空该会话的旧事件与旧溢出账本，防止污染新代次。
    fn clear_session(&mut self, id: &str) {
        if let Some(index) = self.sessions.iter().position(|queue| queue.id == id) {
            self.sessions.remove(index);
            if index < self.rr_cursor {
                self.rr_cursor = self.rr_cursor.saturating_sub(1);
            }
            if self.rr_cursor >= self.sessions.len() {
                self.rr_cursor = 0;
            }
        }
    }
}

pub(crate) struct EventHub {
    inner: Mutex<HubInner>,
    waker: Option<Waker>,
    wake_pending: AtomicBool,
    published_events: AtomicU64,
    published_lines: AtomicU64,
}

/// 事件归属的会话 id（控制事件返回 `None`）。
///
/// 日志/订阅/SSH 终端帧按会话入独立队列，保证单会话刷屏不挤占其他会话；
/// 串口 RPC 回执与会话开关/状态等瞬时控制事件走控制队列。
pub(crate) fn session_key(event: &HostEvent) -> Option<&str> {
    match event {
        HostEvent::Subscription {
            session_id: Some(id), ..
        } => Some(id.as_str()),
        HostEvent::Unsubscribed { session_id } => Some(session_id.as_str()),
        HostEvent::LogState { session_id, .. }
        | HostEvent::LogReset { session_id, .. }
        | HostEvent::LogAppend { session_id, .. } => Some(session_id.as_str()),
        HostEvent::Pty(session_id, _, _) if !session_id.is_empty() => Some(session_id.as_str()),
        HostEvent::Ssh(id, _, _) if !id.is_empty() => Some(id.as_str()),
        _ => None,
    }
}

fn event_lines(event: &HostEvent) -> usize {
    match event {
        HostEvent::LogReset { lines, .. } | HostEvent::LogAppend { lines, .. } => lines.len(),
        _ => 0,
    }
}

/// 截断单帧日志行到客户端上限，返回被截掉的行数（保留尾部最新行）。
fn trim_event_lines(event: &mut HostEvent) -> u64 {
    let lines = match event {
        HostEvent::LogReset { lines, .. } | HostEvent::LogAppend { lines, .. } => lines,
        _ => return 0,
    };
    let excess = lines.len().saturating_sub(MAX_SNAPSHOT_LINES);
    if excess > 0 {
        lines.drain(..excess);
    }
    excess as u64
}

/// 生产线程持有的发布句柄（克隆廉价；`publish` 永不阻塞并自动合并唤醒）。
#[derive(Clone)]
pub(crate) struct EventSink {
    hub: Arc<EventHub>,
}

impl EventSink {
    pub(crate) fn new(hub: Arc<EventHub>) -> Self {
        Self { hub }
    }

    pub(crate) fn publish(&self, event: HostEvent) -> bool {
        self.hub.publish(event)
    }

}

impl EventHub {
    pub(crate) fn new(waker: Option<Waker>) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(HubInner {
                sessions: Vec::new(),
                control: VecDeque::new(),
                control_drops: QueueDrops::default(),
                rr_cursor: 0,
            }),
            waker,
            wake_pending: AtomicBool::new(false),
            published_events: AtomicU64::new(0),
            published_lines: AtomicU64::new(0),
        })
    }

    /// 发布一条事件；永不阻塞。返回是否入队（队列满时返回 false，但同时已在对应队列记账）。
    pub(crate) fn publish(&self, mut event: HostEvent) -> bool {
        let trimmed = trim_event_lines(&mut event);
        let lines = event_lines(&event);
        self.published_events.fetch_add(1, Ordering::Relaxed);
        self.published_lines.fetch_add(lines as u64, Ordering::Relaxed);
        let key = session_key(&event).map(str::to_owned);
        let reset_session = match &event {
            HostEvent::Subscription {
                session_id: Some(id), ..
            } => Some(id.clone()),
            HostEvent::Unsubscribed { session_id } => Some(session_id.clone()),
            _ => None,
        };
        let reset_all = matches!(
            &event,
            HostEvent::Subscription {
                session_id: None,
                ..
            }
        );
        let mut accepted = true;
        {
            let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
            if reset_all {
                // N1：端点切换清空所有旧会话队列/账本与控制队列/控制 drop 账本；
                // 本次 Subscription{None} 事件随后入队，新端点事件重新开始记账。
                inner.sessions.clear();
                inner.rr_cursor = 0;
                inner.control.clear();
                inner.control_drops = QueueDrops::default();
            }
            if let Some(id) = reset_session.as_deref() {
                inner.clear_session(id);
            }
            match key {
                Some(id) => {
                    let index = match inner.sessions.iter().position(|queue| queue.id == id) {
                        Some(index) => index,
                        None => {
                            inner.sessions.push(SessionQueue::new(id));
                            inner.sessions.len() - 1
                        }
                    };
                    let queue = &mut inner.sessions[index];
                    if trimmed > 0 {
                        // 单帧超限截断：计入该会话的队列显式缺口（保留既有计数口径）。
                        queue.drops.dropped_lines = queue.drops.dropped_lines.saturating_add(trimmed);
                    }
                    // 同会话连续 LogAppend 尾部合并：减少事件数、行合并、内存有界。
                    let mut merged = false;
                    if let HostEvent::LogAppend {
                        generation,
                        connection,
                        lines: new_lines,
                        ..
                    } = &mut event
                    {
                        if let Some(HostEvent::LogAppend {
                            generation: tail_gen,
                            connection: tail_conn,
                            lines: tail_lines,
                            ..
                        }) = queue.events.back_mut()
                        {
                            if *tail_gen == *generation
                                && *tail_conn == *connection
                                && tail_lines.len() + new_lines.len()
                                    <= SESSION_APPEND_COALESCE_LINES
                            {
                                let added = new_lines.len();
                                tail_lines.append(new_lines);
                                queue.queued_lines += added;
                                merged = true;
                            }
                        }
                    }
                    if !merged {
                        queue.queued_lines += lines;
                        queue.events.push_back(event);
                    }
                    while queue.events.len() > SESSION_QUEUE_MAX_EVENTS
                        || queue.queued_lines > SESSION_QUEUE_MAX_LINES
                    {
                        let Some(dropped) = queue.events.pop_front() else {
                            break;
                        };
                        let dropped_lines = event_lines(&dropped);
                        queue.queued_lines = queue.queued_lines.saturating_sub(dropped_lines);
                        queue.drops.dropped_events = queue.drops.dropped_events.saturating_add(1);
                        queue.drops.dropped_lines =
                            queue.drops.dropped_lines.saturating_add(dropped_lines as u64);
                        accepted = !queue.events.is_empty();
                    }
                }
                None => {
                    inner.control.push_back(event);
                    while inner.control.len() > CONTROL_QUEUE_MAX_EVENTS {
                        let Some(dropped) = inner.control.pop_front() else {
                            break;
                        };
                        inner.control_drops.dropped_events =
                            inner.control_drops.dropped_events.saturating_add(1);
                        inner.control_drops.dropped_lines = inner
                            .control_drops
                            .dropped_lines
                            .saturating_add(event_lines(&dropped) as u64);
                        accepted = !inner.control.is_empty();
                    }
                }
            }
        }
        self.wake();
        accepted
    }

    /// 唤醒合并：洪泛时多个发布只触发一次 UI 唤醒；轮询开始时调用 `clear_wake` 复位。
    pub(crate) fn wake(&self) {
        if let Some(waker) = &self.waker {
            if !self.wake_pending.swap(true, Ordering::SeqCst) {
                (waker)();
            }
        }
    }

    pub(crate) fn clear_wake(&self) {
        self.wake_pending.store(false, Ordering::SeqCst);
    }

    /// 非订阅会话（SSH 终端）代次/会话切换时清空该会话旧事件与旧 drop 账本。
    pub(crate) fn reset_session(&self, id: &str) {
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clear_session(id);
    }

    pub(crate) fn depth(&self) -> QueueDepth {
        self.inner
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .depth()
    }

    /// 公平泵送一轮：控制队列最多 `control_events`；各会话按轮转游标各取
    /// `per_session_events` / `per_session_lines`，同时受 `max_total_events/lines` 总预算约束。
    /// 超出预算的积压留到下一轮，由游标保证任何会话都不会被饿死。
    pub(crate) fn drain(&self, limits: &DrainLimits) -> DrainResult {
        let mut inner = self.inner.lock().unwrap_or_else(|error| error.into_inner());
        let depth_before = inner.depth();
        let published_events = self.published_events.load(Ordering::Relaxed);
        let published_lines = self.published_lines.load(Ordering::Relaxed);

        let mut control = Vec::new();
        for _ in 0..limits.control_events {
            let Some(event) = inner.control.pop_front() else {
                break;
            };
            control.push(event);
        }

        let mut sessions = Vec::new();
        let mut total_events = 0usize;
        let mut total_lines = 0usize;
        let session_count = inner.sessions.len();
        if session_count > 0 {
            let start = inner.rr_cursor % session_count;
            let mut next_cursor = start;
            for step in 0..session_count {
                if total_events >= limits.max_total_events || total_lines >= limits.max_total_lines {
                    break;
                }
                let index = (start + step) % session_count;
                let queue = &mut inner.sessions[index];
                if queue.events.is_empty() {
                    next_cursor = (index + 1) % session_count;
                    continue;
                }
                let mut events: Vec<HostEvent> = Vec::new();
                let mut source_events = 0usize;
                let mut session_events = 0usize;
                let mut session_lines = 0usize;
                while source_events < limits.per_session_events
                    && session_events < limits.per_session_events
                    && session_lines < limits.per_session_lines
                    && total_events < limits.max_total_events
                    && total_lines < limits.max_total_lines
                {
                    let Some(mut event) = queue.events.pop_front() else {
                        break;
                    };
                    let lines = event_lines(&event);
                    // 保证总行预算不被单个事件硬突破：超预算时留回队首，下一轮再取。
                    if total_lines + lines > limits.max_total_lines && !events.is_empty() {
                        queue.events.push_front(event);
                        break;
                    }
                    queue.queued_lines = queue.queued_lines.saturating_sub(lines);
                    total_events += 1;
                    total_lines += lines;
                    source_events += 1;
                    // 输出侧再合帧：相邻同会话/同代次/同连接的 LogAppend 合并到 coalesce_lines。
                    let mut merged = false;
                    if let (
                        Some(HostEvent::LogAppend {
                            generation: prev_gen,
                            connection: prev_conn,
                            lines: prev_lines,
                            ..
                        }),
                        HostEvent::LogAppend {
                            generation,
                            connection,
                            lines: new_lines,
                            ..
                        },
                    ) = (events.last_mut(), &mut event)
                    {
                        if prev_gen == generation
                            && prev_conn == connection
                            && prev_lines.len() + new_lines.len() <= limits.coalesce_lines
                        {
                            prev_lines.append(new_lines);
                            merged = true;
                        }
                    }
                    if !merged {
                        session_events += 1;
                        events.push(event);
                    }
                    session_lines += lines;
                }
                if !events.is_empty() {
                    sessions.push(SessionBatch {
                        events,
                        source_events,
                        lines: session_lines,
                    });
                }
                next_cursor = (index + 1) % session_count;
            }
            inner.rr_cursor = next_cursor;
        }

        let drops = inner
            .sessions
            .iter()
            .filter(|queue| {
                queue.drops.dropped_events > 0 || queue.drops.dropped_lines > 0
            })
            .map(|queue| (queue.id.clone(), queue.drops))
            .collect();
        // N2：回收空且无 drop 账本的会话队列；保留仍有未展示 overflow 账本的会话。
        // 轮转游标按旧索引换算到保留后的队列，避免回收破坏公平性。
        let old_cursor = inner.rr_cursor;
        let mut removed_before = 0usize;
        let mut kept = Vec::with_capacity(inner.sessions.len());
        for (index, queue) in inner.sessions.drain(..).enumerate() {
            let empty_without_drops = queue.events.is_empty()
                && queue.drops.dropped_events == 0
                && queue.drops.dropped_lines == 0;
            if empty_without_drops {
                if index < old_cursor {
                    removed_before += 1;
                }
            } else {
                kept.push(queue);
            }
        }
        inner.sessions = kept;
        inner.rr_cursor = if inner.sessions.is_empty() {
            0
        } else {
            old_cursor.saturating_sub(removed_before) % inner.sessions.len()
        };
        let control_drops = inner.control_drops;
        let depth_after = inner.depth();
        DrainResult {
            control,
            sessions,
            drops,
            control_drops,
            depth_before,
            depth_after,
            published_events,
            published_lines,
        }
    }

}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_source::LogEntry;

    fn entry(seq: u64) -> LogEntry {
        LogEntry {
            seq,
            text: format!("L{seq}"),
            source: String::new(),
            kind: String::new(),
            direction: String::new(),
            host_time: None,
        }
    }

    fn append(session: &str, generation: u64, seqs: impl IntoIterator<Item = u64>) -> HostEvent {
        HostEvent::LogAppend {
            session_id: session.to_string(),
            generation,
            connection: 1,
            lines: seqs.into_iter().map(entry).collect(),
        }
    }

    fn batch_id(batch: &SessionBatch) -> &str {
        batch
            .events
            .iter()
            .find_map(session_key)
            .unwrap_or("")
    }

    fn drained_events(result: &DrainResult) -> usize {
        result.sessions.iter().map(|batch| batch.source_events).sum()
    }

    fn test_limits() -> DrainLimits {
        DrainLimits {
            max_total_events: 64,
            max_total_lines: 4096,
            per_session_events: 4,
            per_session_lines: 64,
            control_events: 16,
            coalesce_lines: 8,
            refresh_interval: 0.0,
        }
    }

    #[test]
    fn session_queues_are_isolated_and_fair_round_robin() {
        let hub = EventHub::new(None);
        // B 只发 1 条；A 洪泛 20 条独立事件（不同代次避免发布侧合并）。
        hub.publish(append("B", 1, [1]));
        for seq in 1..=20u64 {
            hub.publish(append("A", seq, [seq]));
        }
        let limits = DrainLimits {
            max_total_events: 8,
            max_total_lines: 4096,
            per_session_events: 4,
            per_session_lines: 64,
            control_events: 16,
            coalesce_lines: 8,
            refresh_interval: 0.0,
        };
        let first = hub.drain(&limits);
        // 同一轮里 B 的事件必须与 A 同批被取出，不被 A 的积压挤掉。
        let ids: Vec<&str> = first.sessions.iter().map(|batch| batch_id(batch)).collect();
        assert!(ids.contains(&"B"), "B 在同轮推进: {ids:?}");
        assert!(ids.contains(&"A"));
        let drained_b = first
            .sessions
            .iter()
            .filter(|batch| batch_id(batch) == "B")
            .map(|batch| batch.source_events)
            .sum::<usize>();
        assert_eq!(drained_b, 1);
        // A 单会话单轮不超过配额。
        let drained_a = first
            .sessions
            .iter()
            .filter(|batch| batch_id(batch) == "A")
            .map(|batch| batch.source_events)
            .sum::<usize>();
        assert!(drained_a <= 4, "A 受单会话配额约束: {drained_a}");
        assert_eq!(drained_events(&first), 5, "单轮总预算有界（B 1 + A 配额 4）");
        assert!(first.depth_after.total_events() > 0);

        // 下一轮从轮转游标继续，A 不断推进。
        let second = hub.drain(&limits);
        assert!(drained_events(&second) > 0);
    }

    #[test]
    fn flood_session_never_starves_other_and_drains_progressively() {
        let hub = EventHub::new(None);
        hub.publish(append("quiet", 1, [1]));
        hub.publish(append("quiet", 2, [2]));
        for seq in 1..=200u64 {
            hub.publish(append("flood", seq, [seq]));
        }
        let mut quiet_seen = 0usize;
        let mut flood_seen = 0usize;
        for _ in 0..80 {
            let result = hub.drain(&test_limits());
            for batch in result.sessions {
                match batch_id(&batch) {
                    "quiet" => quiet_seen += batch.source_events,
                    "flood" => flood_seen += batch.source_events,
                    other => panic!("unexpected session {other}"),
                }
            }
            if result.depth_after.total_events() == 0 {
                break;
            }
        }
        assert_eq!(quiet_seen, 2, "安静会话事件全部送达且未丢");
        assert_eq!(flood_seen, 200, "洪泛会话最终全部推进（合并后的源事件数一致）");
    }

    #[test]
    fn publish_coalesces_tail_appends_and_bounds_memory() {
        let hub = EventHub::new(None);
        for seq in 1..=2000 {
            hub.publish(append("A", 1, [seq]));
        }
        let depth = hub.depth();
        // 尾部合并为少量事件，且行数受单会话上限约束。
        assert!(depth.session_events <= SESSION_QUEUE_MAX_EVENTS);
        assert!(depth.session_lines <= SESSION_QUEUE_MAX_LINES);
        let result = hub.drain(&DrainLimits {
            max_total_events: 256,
            max_total_lines: 100_000,
            per_session_events: 256,
            per_session_lines: 100_000,
            control_events: 16,
            coalesce_lines: SESSION_APPEND_COALESCE_LINES,
            refresh_interval: 0.0,
        });
        let lines: usize = result
            .sessions
            .iter()
            .flat_map(|batch| batch.events.iter())
            .map(event_lines)
            .sum();
        assert!(lines <= SESSION_QUEUE_MAX_LINES);
    }

    #[test]
    fn per_session_overflow_is_accounted_explicitly() {
        let hub = EventHub::new(None);
        // 超过事件数上限且每条各自独立（不同 generation 阻止合并）。
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 5) {
            hub.publish(HostEvent::LogAppend {
                session_id: "A".to_string(),
                generation: seq + 1,
                connection: 1,
                lines: vec![entry(seq)],
            });
        }
        // 另一个会话不受 A 溢出影响。
        hub.publish(append("B", 1, [1]));
        let result = hub.drain(&DrainLimits {
            max_total_events: 10_000,
            max_total_lines: 10_000,
            per_session_events: 10_000,
            per_session_lines: 10_000,
            control_events: 16,
            coalesce_lines: 1,
            refresh_interval: 0.0,
        });
        let drops = result
            .drops
            .iter()
            .find(|(id, _)| id == "A")
            .map(|(_, stats)| *stats)
            .expect("A 的溢出必须按会话记账");
        assert_eq!(drops.dropped_events, 5);
        assert_eq!(drops.dropped_lines, 5);
        assert!(result.drops.iter().all(|(id, _)| id != "B"), "B 不因 A 溢出被记账");
        let b_batch = result
            .sessions
            .iter()
            .find(|batch| batch_id(batch) == "B")
            .expect("B 的事件仍在");
        assert_eq!(b_batch.source_events, 1);
    }

    #[test]
    fn single_event_over_total_line_budget_stays_queued_not_dropped() {
        let hub = EventHub::new(None);
        hub.publish(append("A", 1, (0..100).collect::<Vec<_>>()));
        let limits = DrainLimits {
            max_total_events: 10,
            max_total_lines: 32,
            per_session_events: 10,
            per_session_lines: 1000,
            control_events: 16,
            coalesce_lines: 1000,
            refresh_interval: 0.0,
        };
        let first = hub.drain(&limits);
        assert_eq!(drained_events(&first), 1, "单个大事件允许在空批时越过总行预算一次");
        // 再加两条：第二条超出总行预算时应留在队列。
        hub.publish(append("A", 2, 0..20));
        hub.publish(append("A", 3, 0..20));
        let second = hub.drain(&DrainLimits {
            max_total_lines: 10,
            ..limits
        });
        assert!(second.depth_after.total_events() > 0, "超预算事件留待下一轮");
    }

    #[test]
    fn control_events_are_bounded_and_accounted() {
        let hub = EventHub::new(None);
        for index in 0..(CONTROL_QUEUE_MAX_EVENTS + 3) {
            hub.publish(HostEvent::Error(format!("e{index}")));
        }
        let depth = hub.depth();
        assert_eq!(depth.control_events, CONTROL_QUEUE_MAX_EVENTS);
        let result = hub.drain(&DrainLimits {
            max_total_events: 10_000,
            max_total_lines: 10_000,
            per_session_events: 10,
            per_session_lines: 1024,
            control_events: 10_000,
            coalesce_lines: 1024,
            refresh_interval: 0.0,
        });
        assert_eq!(result.control_drops.dropped_events, 3);
        assert_eq!(result.control.len(), CONTROL_QUEUE_MAX_EVENTS);
        // 保留的是最新事件（丢最旧）。
        let last = result.control.last().expect("control");
        match last {
            HostEvent::Error(text) => assert_eq!(text, &format!("e{}", CONTROL_QUEUE_MAX_EVENTS + 2)),
            other => panic!("unexpected {other:?}"),
        }
    }

    #[test]
    fn log_frame_truncation_is_accounted_against_snapshot_limit() {
        let hub = EventHub::new(None);
        hub.publish(append(
            "A",
            1,
            (0..(MAX_SNAPSHOT_LINES as u64 + 7)).collect::<Vec<_>>(),
        ));
        let result = hub.drain(&test_limits());
        let stats = result
            .drops
            .iter()
            .find(|(id, _)| id == "A")
            .map(|(_, stats)| *stats)
            .expect("truncate stats");
        assert_eq!(stats.dropped_lines, 7);
        assert_eq!(stats.dropped_events, 0);
        let batch = &result.sessions[0];
        let total: usize = batch.events.iter().map(event_lines).sum();
        assert_eq!(total, MAX_SNAPSHOT_LINES);
    }

    #[test]
    fn adaptive_policy_scales_with_pressure() {
        let low_depth = QueueDepth {
            session_events: 2,
            session_lines: 10,
            control_events: 0,
        };
        let (pressure, low) = adaptive_limits(low_depth, 20.0, 0.5);
        assert_eq!(pressure, Pressure::Low);
        assert_eq!(low.refresh_interval, 0.0);

        let medium_depth = QueueDepth {
            session_events: 40,
            session_lines: 400,
            control_events: 0,
        };
        let (pressure, medium) = adaptive_limits(medium_depth, 300.0, 2.0);
        assert_eq!(pressure, Pressure::Medium);
        assert!(medium.refresh_interval > 0.0);

        let high_depth = QueueDepth {
            session_events: 200,
            session_lines: 3000,
            control_events: 0,
        };
        let (pressure, high) = adaptive_limits(high_depth, 2000.0, 20.0);
        assert_eq!(pressure, Pressure::High);
        assert!(high.refresh_interval >= medium.refresh_interval);
        // 高负载下预算仍严格有界，且会合并更多行。
        assert!(high.max_total_events <= low.max_total_events);
        assert!(high.coalesce_lines >= low.coalesce_lines);
        assert!(high.per_session_lines > 0 && high.max_total_lines > 0);
    }

    #[test]
    fn drain_merges_publish_chunks_up_to_adaptive_coalesce_limit() {
        // 发布侧按 256 行分块；600 行同代次日志形成 256/256/88 三块。
        let hub = EventHub::new(None);
        for seq in 0..600u64 {
            hub.publish(append("A", 1, [seq]));
        }
        assert_eq!(hub.depth().session_events, 3, "发布侧分块上限 256 行");
        let mut limits = test_limits();
        limits.max_total_events = 64;
        limits.max_total_lines = 4096;
        limits.per_session_events = 20;
        limits.per_session_lines = 2000;
        limits.coalesce_lines = 300;
        let result = hub.drain(&limits);
        let batch = &result.sessions[0];
        assert!(batch.events.len() >= 2, "超过合并上限后保留多事件");
        let total: usize = batch.events.iter().map(event_lines).sum();
        assert_eq!(total, 600);
        assert!(batch.events.iter().all(|event| event_lines(event) <= 300));

        // 高负载合并上限放宽到 1024：同样三块合并成一个事件。
        for seq in 600..1200u64 {
            hub.publish(append("A", 1, [seq]));
        }
        limits.coalesce_lines = 1024;
        let high = hub.drain(&limits);
        let batch = &high.sessions[0];
        assert_eq!(batch.events.len(), 1, "高负载下合并为单事件");
        assert_eq!(event_lines(&batch.events[0]), 600);
    }

    #[test]
    fn subscription_generation_reset_and_unsubscribe_clear_old_queue_and_drops() {
        let hub = EventHub::new(None);
        // 旧代次溢出，产生旧 drop 账本。
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 3) {
            hub.publish(append("A", seq + 1, [seq]));
        }
        // 新代次订阅：旧队列/旧 drop 记账全部清空，不能污染新代次。
        hub.publish(HostEvent::Subscription {
            session_id: Some("A".to_string()),
            generation: 100,
        });
        let reset = hub.drain(&DrainLimits {
            max_total_events: 10_000,
            max_total_lines: 10_000,
            per_session_events: 10_000,
            per_session_lines: 10_000,
            control_events: 10,
            coalesce_lines: 1024,
            refresh_interval: 0.0,
        });
        assert!(reset.drops.is_empty(), "旧溢出账本不得带到新代次: {:?}", reset.drops);
        assert_eq!(reset.sessions.len(), 1);
        assert_eq!(reset.sessions[0].events.len(), 1);
        assert!(matches!(
            reset.sessions[0].events[0],
            HostEvent::Subscription { .. }
        ));

        // 新代次事件正常记账；Unsubscribed 再次清空旧队列与 drop。
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 2) {
            hub.publish(append("A", 100 + seq, [seq]));
        }
        hub.publish(HostEvent::Unsubscribed {
            session_id: "A".to_string(),
        });
        let unsub = hub.drain(&DrainLimits {
            max_total_events: 10_000,
            max_total_lines: 10_000,
            per_session_events: 10_000,
            per_session_lines: 10_000,
            control_events: 10,
            coalesce_lines: 1,
            refresh_interval: 0.0,
        });
        assert!(unsub.drops.is_empty());
        assert_eq!(unsub.sessions.len(), 1);
        assert!(matches!(
            unsub.sessions[0].events[0],
            HostEvent::Unsubscribed { .. }
        ));
    }

    #[test]
    fn subscription_none_clears_all_session_queues_and_drops() {
        let hub = EventHub::new(None);
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 2) {
            hub.publish(append("A", seq + 1, [seq]));
        }
        hub.publish(append("B", 1, [1]));
        // 端点切换前控制队列也溢出了旧 drop 账本。
        for index in 0..(CONTROL_QUEUE_MAX_EVENTS + 3) {
            hub.publish(HostEvent::Error(format!("old-{index}")));
        }
        hub.publish(HostEvent::Subscription {
            session_id: None,
            generation: 9,
        });
        assert_eq!(hub.depth().session_events, 0);
        assert_eq!(hub.depth().control_events, 1, "旧控制事件清空，仅剩本次切换事件");
        let result = hub.drain(&test_limits());
        assert!(result.sessions.is_empty());
        assert!(result.drops.is_empty());
        assert_eq!(result.control_drops, QueueDrops::default());
        assert_eq!(result.control.len(), 1);
        assert!(matches!(result.control[0], HostEvent::Subscription { .. }));
    }

    #[test]
    fn reset_session_clears_non_subscribed_ssh_queue_and_drops() {
        let hub = EventHub::new(None);
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 4) {
            hub.publish(HostEvent::Pty(
                "S".to_string(),
                1,
                crate::ssh::Frame::Bytes(vec![seq as u8]),
            ));
        }
        hub.publish(HostEvent::Pty(
            "S".to_string(),
            1,
            crate::ssh::Frame::Bytes(vec![7]),
        ));
        assert_eq!(hub.depth().session_events, SESSION_QUEUE_MAX_EVENTS);
        hub.reset_session("S");
        assert_eq!(hub.depth().session_events, 0);
        let result = hub.drain(&test_limits());
        assert!(result.sessions.is_empty());
        assert!(result.drops.is_empty(), "旧 drop 账本必须随会话重置清空");
    }

    #[test]
    fn empty_session_queues_are_reclaimed_and_rr_cursor_stays_fair() {
        let hub = EventHub::new(None);
        hub.publish(append("A", 1, [1]));
        hub.publish(append("B", 2, [2]));
        hub.publish(append("C", 3, [3]));
        let one = DrainLimits {
            max_total_events: 1,
            max_total_lines: 4096,
            per_session_events: 1,
            per_session_lines: 64,
            control_events: 16,
            coalesce_lines: 8,
            refresh_interval: 0.0,
        };
        let order: Vec<String> = (0..3)
            .map(|_| {
                let result = hub.drain(&one);
                let batch = &result.sessions[0];
                batch_id(batch).to_string()
            })
            .collect();
        assert_eq!(order, ["A", "B", "C"], "回收空队列后轮转仍按公平顺序推进");
        let inner = hub.inner.lock().unwrap();
        assert!(inner.sessions.is_empty(), "空且无 drop 的会话队列应被回收");
        drop(inner);

        // A 有未展示 drop 账本时保留；订阅代次切换后清除并最终回收。
        for seq in 0..(SESSION_QUEUE_MAX_EVENTS as u64 + 1) {
            hub.publish(append("A", seq + 1, [seq]));
        }
        let with_drops = hub.drain(&DrainLimits {
            max_total_events: 10_000,
            max_total_lines: 10_000,
            per_session_events: 10_000,
            per_session_lines: 10_000,
            control_events: 16,
            coalesce_lines: 1,
            refresh_interval: 0.0,
        });
        assert!(!with_drops.drops.is_empty());
        assert_eq!(hub.inner.lock().unwrap().sessions.len(), 1);
        hub.publish(HostEvent::Subscription {
            session_id: Some("A".to_string()),
            generation: 999,
        });
        let after = hub.drain(&test_limits());
        assert!(after.drops.is_empty());
        assert_eq!(hub.inner.lock().unwrap().sessions.len(), 0);
        let after_event = hub.drain(&test_limits());
        assert!(after_event.sessions.is_empty());
    }
}
