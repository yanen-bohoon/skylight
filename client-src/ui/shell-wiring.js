// U33：壳的事件面总装——一条 /events 连接把「连接状态 → 树 → 每会话流」整段接起来。
//
// 之前每个界面自己开 /events（树一条、关主机界面一条），断了各自沉默；主机崩了以后
// 树停在最后一帧、没有横幅、没有 [重试]。这个模块把「壳对事件面」收敛成一份状态机：
// - 一条 /events 连接（`lib/transport.js` 那份接缝），`sessions.reset` 落基线，之后每帧
//   经 `applyTreeFrame` 落到会话投影上——树只挂监听，不再自己开连接；
// - 断线自动重连（`since` 由接缝的游标续接，§4.5 规则 3），超过上限进崩溃态：
//   横幅点名被断开的会话 + [重试]（UI §11.8）；§4.3 硬规则——崩溃后**不**自动恢复会话，
//   重试只重连事件面；
// - 每会话流的唯一所有者是 `model/serial-log-model`（记录被采用时开、移除/dispose 时关，
//   既有背压路径）。总装**不**再维护第二份流账本（B4 单一所有者）。
//
// 事件名与首帧规则只从 `host/protocol.js` 取（G4）；这里不新增任何动作、事件或错误码。
import { EVENT_NAMES, RESET_EVENT_NAME } from '../../host/protocol.js';
import { textValue } from '../lib/values.js';
import { formatMessage, translateZh, zh } from '../lib/i18n.js';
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
  // 断线与重连的渲染相同（顶栏/横幅「正在重连（N/3）」）；保留这个名字给状态表用。
  disconnected: 'disconnected',
  crashed: 'crashed',
  hostStopped: 'host-stopped',
});

/** UI §8 顶栏 chip 的四种点色（data-host-state）。 */
export const SHELL_CHIP = Object.freeze({
  starting: 'starting',
  running: 'running',
  reconnecting: 'reconnecting',
  error: 'error',
  stopped: 'stopped',
});

/** §8 / §11.8 的固定文案：chip、重连进度、崩溃横幅（zh 兼容导出；渲染走注入的 `t`）。 */
export const SHELL_STATUS_TEXT = Object.freeze({
  starting: zh.shellStatusStarting,
  running: zh.shellStatusRunning,
  reconnecting: (attempt, max) => translateZh('shellStatusReconnecting', { attempt, max }),
  error: zh.shellStatusError,
  stopped: zh.shellStatusStopped,
});

/**
 * 一份总装快照 → 一副画面（UI §8 状态矩阵的唯一映射）。
 *
 * 消费方（树/面板/顶栏 chip）都只读这份结果，不各自判 `status` 组合：
 * - `loading` → 树 6 行骨架、chip「正在启动主机…」、`hostRunning:false`；
 * - `reconnecting` / `disconnected` → chip 与横幅「正在重连（N/3）」；
 * - `crashed` → chip「主机异常」、横幅 + [重试]、整树只读、全部写操作禁用；
 * - `host-stopped` → chip「已停止」、P0 只读（P12 由 U29 弹层画）。
 */
export function shellViewOf(snapshot, t = translateZh) {
  const translate = typeof t === 'function' ? t : translateZh;
  const snap = snapshot !== null && typeof snapshot === 'object' ? snapshot : {};
  const phase = textValue(snap.phase) || SHELL_WIRING_PHASE.loading;
  const attempt = Number.isInteger(snap.reconnectAttempt) ? snap.reconnectAttempt : 0;
  const max = Number.isInteger(snap.maxReconnectAttempts) ? snap.maxReconnectAttempts : SHELL_WIRING_DEFAULTS.maxReconnectAttempts;
  const reconnecting = phase === SHELL_WIRING_PHASE.reconnecting || phase === SHELL_WIRING_PHASE.disconnected;
  const crashed = phase === SHELL_WIRING_PHASE.crashed;
  const stopped = phase === SHELL_WIRING_PHASE.hostStopped;
  const droppedSessions = Array.isArray(snap.droppedSessions) ? snap.droppedSessions : Object.freeze([]);
  const reconnectLabel = translate('shellStatusReconnecting', { attempt, max });
  let chipState = SHELL_CHIP.running;
  let chipLabel = translate('shellStatusRunning');
  if (phase === SHELL_WIRING_PHASE.loading) {
    chipState = SHELL_CHIP.starting;
    chipLabel = translate('shellStatusStarting');
  } else if (reconnecting) {
    chipState = SHELL_CHIP.reconnecting;
    chipLabel = reconnectLabel;
  } else if (crashed) {
    chipState = SHELL_CHIP.error;
    chipLabel = translate('shellStatusError');
  } else if (stopped) {
    chipState = SHELL_CHIP.stopped;
    chipLabel = translate('shellStatusStopped');
  }
  const banner = reconnecting
    ? reconnectLabel
    : (crashed
      ? (droppedSessions.length > 1
        ? translate('shellStoppedBannerCount', { count: droppedSessions.length })
        : translate('shellStoppedBanner'))
      : null);
  return Object.freeze({
    phase,
    attempt,
    max,
    chipState,
    chipLabel,
    banner,
    // 崩溃横幅带 [重试]；重连横幅只是进度，不提供第二个出口。
    showRetry: crashed,
    bannerKind: reconnecting ? 'reconnect' : (crashed ? 'crash' : null),
    droppedSessions,
    // UI §11.8：崩溃与主机停止都让 P0 只读（树灰点、全部写操作禁用）。
    readOnly: crashed || stopped,
    skeleton: phase === SHELL_WIRING_PHASE.loading,
    hostRunning: !crashed && !stopped && phase !== SHELL_WIRING_PHASE.loading,
  });
}

/** 重连节奏（§4.3 连接策略）：线性退避 `delay × 第几次`，默认三次后停机报崩溃。 */
export const SHELL_WIRING_DEFAULTS = Object.freeze({
  reconnectDelayMs: 1000,
  maxReconnectAttempts: 3,
});

/** §11.8 横幅文案：会话数 > 1 才带计数，其余不凑「1 个」（zh 兼容导出）。 */
export const SHELL_WIRING_TEXT = Object.freeze({
  banner: (count) => formatMessage(count > 1 ? zh.shellStoppedBannerCount : zh.shellStoppedBanner, { count }),
  retry: zh.retry,
});

/**
 * 一份壳级事件面总装。
 *
 * `connectionSeam` 是 `lib/transport.js` 的接缝；`timers` 是 `{set, clear}`（测试注入
 * 假时钟）。快照经 `subscribe`/`getSnapshot` 暴露（useSyncExternalStore 直接可用）：
 * `{ status, phase, reconnectAttempt, maxReconnectAttempts, hostStopped, banner, sessions, droppedSessions }`。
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
    // U36 缺陷 B5：`setTimeout` 本体存进对象再 `timers.set(...)` 调用会抛
    // `Illegal invocation`（浏览器要求定时器的 this 是 window），退避定时器起不来
    // → 重连/崩溃判定永远停在第一跳。用闭包包一层。
    : { set: (callback, ms) => setTimeout(callback, ms), clear: (handle) => clearTimeout(handle) };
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
      maxReconnectAttempts,
      hostStopped: wiringHostStopped,
      banner: wiringBanner,
      sessions: wiringSessions,
      droppedSessions: Object.freeze([...wiringDropped]),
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

  /** 崩溃态（UI §11.8）：横幅点名、停在 crashed 等 [重试]。 */
  const wiringCrash = () => {
    wiringClearTimer();
    wiringDropped = wiringSessions
      .filter((entry) => entry !== null && typeof entry === 'object' && typeof entry.id === 'string')
      .map((entry) => {
        const name = textValue(entry.name);
        return Object.freeze({ id: textValue(entry.id), name: name === '' ? textValue(entry.id) : name });
      });
    wiringBanner = SHELL_WIRING_TEXT.banner(wiringDropped.length);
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
      // B1：连接已经打开（哪怕 reset 还没到）也要立刻把 socket 交出去——壳里树槽可能比
      // 面板的 effect 晚一步挂载，只等「下一次 open」会让它永远收不到首帧 reset。
      if (wiringConnection !== null && wiringStatus !== SHELL_WIRING_STATUS.crashed && !wiringHostStopped) {
        try {
          subscriber(wiringConnection, wiringConnectionAlive ? wiringResetFrame : null);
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
      wiringConnectionAlive = false;
      wiringListeners.clear();
      wiringConnectionSubscribers.clear();
      wiringFrameHooks.clear();
      wiringPublish();
    },
  });
}
