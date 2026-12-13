// U33：壳的事件面总装——一条 /events 连接把「连接状态 → 树 → 每会话流」整段接起来。
//
// 之前每个界面自己开 /events（树一条、关主机界面一条），断了各自沉默；主机崩了以后
// 树停在最后一帧、没有横幅、没有 [重试]。这个模块把「壳对事件面」收敛成一份状态机：
// - 一条 /events 连接（`lib/transport.js` 那份接缝），`sessions.reset` 落基线，之后每帧
//   经 `applyTreeFrame` 落到会话投影上——树只挂监听，不再自己开连接；
// - 断线自动重连（`since` 由接缝的游标续接，§4.5 规则 3），超过上限进崩溃态：
//   横幅点名被断开的会话 + [重试]（UI §11.8）；§4.3 硬规则——崩溃后**不**自动恢复会话，
//   流全部关闭，重试只重连事件面；
// - `openStream(sessionId)` 按需开每会话流，行没了（E7 / reset 不含）就跟着关。
//
// 事件名与首帧规则只从 `host/protocol.js` 取（G4）；这里不新增任何动作、事件或错误码。
import { EVENT_NAMES, RESET_EVENT_NAME } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { applyTreeFrame } from './tree.js';

/** §4.5 E3：主机收尾事件。按名字从冻结表取，不抄字面量。 */
const HOST_STOPPED_EVENT = EVENT_NAMES.find((name) => name === 'host.stopped');

/** 连接状态机的六个状态（UI §8 状态矩阵的连接行 + §11.8 崩溃态）。 */
export const SHELL_WIRING_STATUS = Object.freeze({
  idle: 'idle',
  connecting: 'connecting',
  connected: 'connected',
  reconnecting: 'reconnecting',
  crashed: 'crashed',
  stopped: 'stopped',
});

/** UI §8 状态矩阵要的「画面相位」：订阅方拿它选 P0 骨架/空态/横幅，不重复判状态组合。 */
export const SHELL_WIRING_PHASE = Object.freeze({
  loading: 'loading',
  open: 'open',
  empty: 'empty',
  reconnecting: 'reconnecting',
  crashed: 'crashed',
  hostStopped: 'host-stopped',
});

/** 重连节奏（§4.3 连接策略）：线性退避 `delay × 第几次`，默认三次后停机报崩溃。 */
export const SHELL_WIRING_DEFAULTS = Object.freeze({
  reconnectDelayMs: 1000,
  maxReconnectAttempts: 3,
});

/** §11.8 横幅文案：会话数 > 1 才带计数，其余不凑「1 个」。 */
export const SHELL_WIRING_TEXT = Object.freeze({
  banner: (count) => (count > 1 ? `主机已停止：${count} 个会话已断开` : '主机已停止'),
  retry: '重试',
});

/**
 * 一份壳级事件面总装。
 *
 * `connectionSeam` 是 `lib/transport.js` 的接缝；`timers` 是 `{set, clear}`（测试注入
 * 假时钟）。快照经 `subscribe`/`getSnapshot` 暴露（useSyncExternalStore 直接可用）：
 * `{ status, phase, reconnectAttempt, hostStopped, banner, sessions, droppedSessions, streamIds }`。
 *
 * 树经 `onConnection((connection, baseline) => …)` 挂上同一条连接：打开时 `baseline`
 * 为 null（reset 还没到），reset 已过时是那一帧——晚订阅者也能拿到基线，不依赖
 * React 的 effect 先后顺序。
 */
export function createShellWiring({
  connectionSeam,
  timers = null,
  reconnectDelayMs = SHELL_WIRING_DEFAULTS.reconnectDelayMs,
  maxReconnectAttempts = SHELL_WIRING_DEFAULTS.maxReconnectAttempts,
} = {}) {
  const wiringTimers = timers !== null && typeof timers === 'object' && typeof timers.set === 'function'
    ? timers
    : { set: setTimeout, clear: clearTimeout };
  // 生成区共用一个 factory 作用域，这里的局部名全部带 `wiring` 前缀，
  // 免得与其它生成区里同名的局部量在借名守卫那里撞车。
  let wiringStarted = false;
  let wiringDisposed = false;
  let wiringStatus = SHELL_WIRING_STATUS.idle;
  let wiringReconnectAttempt = 0;
  let wiringBaseline = false;
  let wiringResetOnConnection = false;
  let wiringHostStopped = false;
  let wiringBanner = null;
  let wiringDropped = [];
  let wiringSessions = Object.freeze([]);
  let wiringResetFrame = null;
  let wiringConnection = null;
  let wiringSocket = null;
  let wiringConnectionAlive = false;
  let wiringTimer = null;
  const wiringListeners = new Set();
  const wiringConnectionSubscribers = new Set();
  const wiringFrameHooks = new Set();
  const wiringStreams = new Map();
  let wiringSnapshot = null;

  const wiringPhase = () => {
    if (wiringStatus === SHELL_WIRING_STATUS.crashed) return SHELL_WIRING_PHASE.crashed;
    if (wiringHostStopped || wiringStatus === SHELL_WIRING_STATUS.stopped) return SHELL_WIRING_PHASE.hostStopped;
    if (wiringStatus === SHELL_WIRING_STATUS.reconnecting) return SHELL_WIRING_PHASE.reconnecting;
    if (!wiringBaseline) return SHELL_WIRING_PHASE.loading;
    return wiringSessions.length === 0 ? SHELL_WIRING_PHASE.empty : SHELL_WIRING_PHASE.open;
  };

  const wiringPublish = () => {
    wiringSnapshot = Object.freeze({
      status: wiringStatus,
      phase: wiringPhase(),
      reconnectAttempt: wiringReconnectAttempt,
      hostStopped: wiringHostStopped,
      banner: wiringBanner,
      sessions: wiringSessions,
      droppedSessions: Object.freeze([...wiringDropped]),
      streamIds: Object.freeze([...wiringStreams.keys()]),
    });
    for (const listener of [...wiringListeners]) {
      try {
        listener(wiringSnapshot);
      } catch {
        // 一个订阅者炸了不能拖住事件面。
      }
    }
  };

  const wiringClearTimer = () => {
    if (wiringTimer === null) return;
    wiringTimers.clear(wiringTimer);
    wiringTimer = null;
  };

  const wiringArmTimer = (delay) => {
    wiringClearTimer();
    wiringTimer = wiringTimers.set(() => {
      wiringTimer = null;
      if (wiringDisposed || wiringStatus !== SHELL_WIRING_STATUS.reconnecting) return;
      wiringOpen();
    }, delay);
    if (wiringTimer !== null && typeof wiringTimer === 'object' && typeof wiringTimer.unref === 'function') {
      wiringTimer.unref();
    }
  };

  const wiringCloseStreamEntry = (sessionId, entry) => {
    wiringStreams.delete(sessionId);
    if (entry !== null && typeof entry === 'object') {
      if (entry.connection !== null && typeof entry.connection === 'object' && typeof entry.connection.close === 'function') {
        try { entry.connection.close(); } catch { /* already gone */ }
      }
      if (entry.socket !== null && typeof entry.socket === 'object' && typeof entry.socket.close === 'function') {
        try { entry.socket.close(); } catch { /* already gone */ }
      }
    }
  };

  const wiringCloseAllStreams = () => {
    for (const [id, entry] of [...wiringStreams]) wiringCloseStreamEntry(id, entry);
  };

  /** 行没了（E7 / reset 不含它）→ 它的流跟着关；别的会话的流不动。 */
  const wiringReconcileStreams = () => {
    const live = new Set(wiringSessions
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
      .map((entry) => entry.id));
    let changed = false;
    for (const [id, entry] of [...wiringStreams]) {
      if (live.has(id)) continue;
      wiringCloseStreamEntry(id, entry);
      changed = true;
    }
    return changed;
  };

  /** 崩溃态（UI §11.8）：横幅点名、流全关、停在 crashed 等 [重试]。 */
  const wiringCrash = () => {
    wiringClearTimer();
    wiringDropped = wiringSessions
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
      .map((entry) => {
        const name = textValue(entry.name);
        return Object.freeze({ id: textValue(entry.id), name: name === '' ? textValue(entry.id) : name });
      });
    wiringBanner = SHELL_WIRING_TEXT.banner(wiringDropped.length);
    wiringCloseAllStreams();
    wiringConnectionAlive = false;
    wiringStatus = SHELL_WIRING_STATUS.crashed;
    wiringPublish();
  };

  const wiringScheduleReconnect = () => {
    wiringReconnectAttempt += 1;
    if (wiringReconnectAttempt > maxReconnectAttempts) {
      wiringCrash();
      return;
    }
    wiringStatus = SHELL_WIRING_STATUS.reconnecting;
    wiringArmTimer((reconnectDelayMs > 0 ? reconnectDelayMs : 1) * wiringReconnectAttempt);
    wiringPublish();
  };

  const wiringOnFrame = (raw) => {
    let frame = raw !== null && typeof raw === 'object' ? raw.data ?? raw : null;
    if (typeof frame === 'string') {
      try {
        frame = JSON.parse(frame);
      } catch {
        return;
      }
    }
    if (frame === null || typeof frame !== 'object' || typeof frame.type !== 'string') return;
    // 每条连接的首帧必须是 reset（§4.5 规则 2）：不是它说明对面不是事件面，接缝已经把
    // 这条连接关掉，close 处理器会安排重连——这里不拿别的帧当基线。重连的新连接也要
    // 重新等它自己的 reset，才会从 reconnecting 落回 connected。
    if (!wiringResetOnConnection) {
      if (frame.type !== RESET_EVENT_NAME) return;
      wiringResetOnConnection = true;
      wiringBaseline = true;
      wiringReconnectAttempt = 0;
      wiringStatus = SHELL_WIRING_STATUS.connected;
      wiringBanner = null;
      wiringDropped = [];
      wiringResetFrame = frame;
      wiringConnectionAlive = true;
    }
    if (frame.type === HOST_STOPPED_EVENT) {
      // §4.5 E3：主机收尾。状态机进停止态，之后 socket 关掉也不再重连。
      wiringHostStopped = true;
      wiringStatus = SHELL_WIRING_STATUS.stopped;
    }
    for (const hook of [...wiringFrameHooks]) {
      try {
        hook(frame);
      } catch {
        // 钩子炸了不拖住事件落地。
      }
    }
    wiringSessions = Object.freeze(applyTreeFrame(wiringSessions, frame));
    wiringReconcileStreams();
    wiringPublish();
  };

  const wiringOnClose = () => {
    if (wiringDisposed) return;
    wiringConnectionAlive = false;
    if (wiringHostStopped || wiringStatus === SHELL_WIRING_STATUS.stopped) {
      wiringPublish();
      return;
    }
    if (wiringStatus === SHELL_WIRING_STATUS.crashed) return;
    wiringScheduleReconnect();
  };

  /** 开（或重开）事件面：通知订阅者挂监听，reset 由 `wiringOnFrame` 统一落。 */
  const wiringOpen = () => {
    wiringClearTimer();
    if (wiringStatus !== SHELL_WIRING_STATUS.reconnecting) {
      wiringStatus = SHELL_WIRING_STATUS.connecting;
    }
    wiringResetOnConnection = false;
    wiringConnectionAlive = false;
    try {
      wiringConnection = connectionSeam.events({ query: { client: 'shell' } });
    } catch {
      wiringScheduleReconnect();
      return;
    }
    wiringSocket = wiringConnection !== null && typeof wiringConnection === 'object'
      ? wiringConnection.socket
      : null;
    if (wiringSocket === null || typeof wiringSocket.addEventListener !== 'function') {
      wiringScheduleReconnect();
      return;
    }
    wiringSocket.addEventListener('message', wiringOnFrame);
    wiringSocket.addEventListener('close', wiringOnClose);
    for (const subscriber of [...wiringConnectionSubscribers]) {
      try {
        subscriber(wiringConnection, null);
      } catch {
        // 同上：一个订阅者炸了不拖住别的。
      }
    }
    wiringPublish();
  };

  wiringPublish();

  return Object.freeze({
    /** 壳启动后调一次（幂等）：真正开连接。崩溃后不重复开——[重试] 是唯一出口。 */
    connect() {
      if (wiringStarted || wiringDisposed) return;
      wiringStarted = true;
      wiringOpen();
    },

    /** §11.8 [重试]：只在崩溃态可点；重连事件面，不恢复会话（§4.3 硬规则）。 */
    retry() {
      if (wiringDisposed || wiringStatus !== SHELL_WIRING_STATUS.crashed) return;
      wiringReconnectAttempt = 0;
      wiringOpen();
    },

    /** 树（或别的共享方）挂同一条连接：打开时 `baseline` 为 null，reset 已过时是那一帧。 */
    onConnection(subscriber) {
      if (typeof subscriber !== 'function') return () => {};
      wiringConnectionSubscribers.add(subscriber);
      if (wiringConnectionAlive && wiringConnection !== null) {
        try {
          subscriber(wiringConnection, wiringResetFrame);
        } catch {
          // 晚订阅者炸了不影响别的订阅者。
        }
      }
      return () => wiringConnectionSubscribers.delete(subscriber);
    },

    /** 每帧先于落地的钩子（重命名/关闭/清理这些控制器的 `event(frame)` 入口）。 */
    onFrame(hook) {
      if (typeof hook !== 'function') return () => {};
      wiringFrameHooks.add(hook);
      return () => wiringFrameHooks.delete(hook);
    },

    /** 按需开每会话流（§4.8 一会话一条）：接缝按 id 去重，这里再记一份以便行没了跟着关。 */
    openStream(sessionId, options = {}) {
      const wiringId = textValue(sessionId);
      if (wiringId === '') return null;
      const held = wiringStreams.get(wiringId);
      if (held !== undefined) return held.connection;
      let wiringStreamConnection = null;
      try {
        wiringStreamConnection = connectionSeam.stream(wiringId, options);
      } catch {
        return null;
      }
      const wiringStreamSocket = wiringStreamConnection !== null && typeof wiringStreamConnection === 'object'
        ? wiringStreamConnection.socket
        : null;
      wiringStreams.set(wiringId, { connection: wiringStreamConnection, socket: wiringStreamSocket });
      if (wiringStreamSocket !== null && typeof wiringStreamSocket.addEventListener === 'function') {
        const wiringDrop = () => {
          const entry = wiringStreams.get(wiringId);
          if (entry !== undefined && entry.connection === wiringStreamConnection) {
            wiringStreams.delete(wiringId);
            wiringPublish();
          }
        };
        wiringStreamSocket.addEventListener('close', wiringDrop);
        wiringStreamSocket.addEventListener('error', wiringDrop);
      }
      wiringPublish();
      return wiringStreamConnection;
    },

    closeStream(sessionId) {
      const wiringId = textValue(sessionId);
      const entry = wiringStreams.get(wiringId);
      if (entry === undefined) return;
      wiringCloseStreamEntry(wiringId, entry);
      wiringPublish();
    },

    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      wiringListeners.add(listener);
      return () => wiringListeners.delete(listener);
    },

    getSnapshot: () => wiringSnapshot,

    dispose() {
      if (wiringDisposed) return;
      wiringDisposed = true;
      wiringClearTimer();
      if (wiringSocket !== null && typeof wiringSocket.removeEventListener === 'function') {
        wiringSocket.removeEventListener('message', wiringOnFrame);
        wiringSocket.removeEventListener('close', wiringOnClose);
      }
      if (wiringConnection !== null && typeof wiringConnection === 'object' && typeof wiringConnection.close === 'function') {
        try { wiringConnection.close(); } catch { /* already gone */ }
      }
      if (wiringSocket !== null && typeof wiringSocket.close === 'function') {
        try { wiringSocket.close(); } catch { /* already gone */ }
      }
      wiringCloseAllStreams();
      wiringConnectionAlive = false;
      wiringListeners.clear();
      wiringConnectionSubscribers.clear();
      wiringFrameHooks.clear();
      wiringPublish();
    },
  });
}
