/**
 * 壳侧设备状态模型（阶段 4，item 104）。
 *
 * 只读**小型设备投影**：`devices.list`（打开时一次 + 与 `sessions.list` 同频的 2s 轮询）
 * 和 `devices.state`（选中设备变化 / 显式刷新时一次）。不调用 `logs.read`、`serial.read`
 * 或 `serial.raw.read`，不拉完整日志/raw/归档；Host 未提供壳侧读取入口时如实进入
 * `unavailable`（「设备页未接入」），不拼假投影。
 *
 * 同一真相：绑定、六轴、反馈与证据引用全部来自 Host 的 `devices.*` 返回；本模块只做
 * 三件被设计允许的加工——枚举标签映射（§3.9 单张五类表）、格式化与选择（当前会话优先）。
 * 六轴值、`unavailableReason`、`lastObservation` 原样保留，不补默认值、不自己判 TTL。
 *
 * 模型不依赖 React，也不懂 DOM：面板用 `subscribe`/`getSnapshot` 订阅它，测试可直接
 * 注入 `rpc` 与定时器。
 */

import { DEVICE_READ_ACTION_NAMES } from '../../host/device-read-actions.js';

/** 与 `sessions.list` 同频的低频轮询（设计 §2.3：允许约 2s 的小投影轮询）。 */
export const DEVICE_STATUS_POLL_MS = 2000;

/** 六轴名字（1A `devices.state.axes` 的实际键；UI 只读，不合成第七轴）。 */
export const DEVICE_AXIS_NAMES = Object.freeze([
  'interface',
  'probe',
  'target',
  'cpu',
  'firmware',
  'occupancy',
]);

/** 端点/设备绑定四态（1A `binding` 的实际取值）。 */
export const DEVICE_BINDING_STATES = Object.freeze(['confirmed', 'candidate', 'ambiguous', 'offline']);

/** 五类状态 + 第六态「未知」。 */
export const DEVICE_DISPLAY_STATES = Object.freeze([
  'no-probe',
  'probe-only',
  'running',
  'paused',
  'disconnected',
  'unknown',
]);

const MISSING = Object.freeze({
  value: 'unknown',
  source: null,
  observedAt: null,
  ttlMs: null,
  validUntil: null,
  unavailableReason: null,
  lastObservation: null,
});

/** 一条轴的只读视图；缺失就是 unknown，不补「正常」。 */
export function deviceAxisOf(axes, name) {
  const axis = axes !== null && typeof axes === 'object' ? axes[name] : null;
  if (axis === null || typeof axis !== 'object') return MISSING;
  return Object.freeze({
    value: typeof axis.value === 'string' && axis.value !== '' ? axis.value : 'unknown',
    source: typeof axis.source === 'string' && axis.source !== '' ? axis.source : null,
    observedAt: Number.isFinite(axis.observedAt) ? axis.observedAt : null,
    ttlMs: Number.isFinite(axis.ttlMs) ? axis.ttlMs : null,
    validUntil: Number.isFinite(axis.validUntil) ? axis.validUntil : null,
    unavailableReason: typeof axis.unavailableReason === 'string' && axis.unavailableReason !== ''
      ? axis.unavailableReason
      : null,
    lastObservation: axis.lastObservation !== null && typeof axis.lastObservation === 'object'
      ? Object.freeze({
        value: typeof axis.lastObservation.value === 'string' ? axis.lastObservation.value : 'unknown',
        source: typeof axis.lastObservation.source === 'string' ? axis.lastObservation.source : null,
        observedAt: Number.isFinite(axis.lastObservation.observedAt) ? axis.lastObservation.observedAt : null,
      })
      : null,
  });
}

function valueOf(axes, name) {
  return deviceAxisOf(axes, name).value;
}

function reasonOf(axes, name) {
  return deviceAxisOf(axes, name).unavailableReason;
}

/**
 * 轴冲突（设计 §3.9）：互相矛盾的轴组合不强行归入五类，显示「状态轴不一致」。
 *
 * 只列结构性矛盾（CPU/目标/探针/接口），不把 `unknown` 当矛盾。
 */
export function deviceAxisConflictOf(axes) {
  const probe = valueOf(axes, 'probe');
  const target = valueOf(axes, 'target');
  const cpu = valueOf(axes, 'cpu');
  const iface = valueOf(axes, 'interface');
  if ((cpu === 'running' || cpu === 'halted') && target !== 'reachable') return true;
  if (target === 'reachable' && probe !== 'available') return true;
  if (cpu !== 'unknown' && probe !== 'available') return true;
  // 设计点名的例子：接口离线但目标可达，是两条轴各自的事实，不能静默选一个。
  if (iface === 'offline' && target === 'reachable') return true;
  return false;
}

/**
 * 六轴 → 五类状态（设计 §3.9 的**唯一**一张展示映射）。
 *
 * 优先级：断线 → 冲突/未知 → 已暂停 → 真实运行 → 仅探针 → 无探针 → 未知。
 * 返回 `{ state, conflict }`；`state` 是 `DEVICE_DISPLAY_STATES` 之一。
 * 这里不读日志、静默时长、最后写入或连接成功——只读六轴原值与端点的离线事实。
 */
export function deviceDisplayStateOf(axes, { binding = null, endpoints = null } = {}) {
  const allDisconnected = DEVICE_AXIS_NAMES.every((name) => (
    valueOf(axes, name) === 'unknown' && reasonOf(axes, name) === 'disconnected'
  ));
  const allUnknown = DEVICE_AXIS_NAMES.every((name) => valueOf(axes, name) === 'unknown');
  const endpointOffline = binding === 'offline'
    || (Array.isArray(endpoints) && endpoints.some((endpoint) => (
      endpoint !== null && typeof endpoint === 'object'
      && endpoint.binding === 'offline' && endpoint.present === false
    )));
  // 断线只认 1A 的 disconnect 语义（六轴 unknown+disconnected）或端点 offline+present=false；
  // 单纯 unknown/not-observed 与 interface='offline' 都**不是**断线。
  if (allDisconnected || (endpointOffline && allUnknown)) {
    return Object.freeze({ state: 'disconnected', conflict: false });
  }
  if (deviceAxisConflictOf(axes)) return Object.freeze({ state: 'unknown', conflict: true });

  const probe = valueOf(axes, 'probe');
  const target = valueOf(axes, 'target');
  const cpu = valueOf(axes, 'cpu');
  const iface = valueOf(axes, 'interface');
  if (probe === 'available' && target === 'reachable' && cpu === 'halted') {
    return Object.freeze({ state: 'paused', conflict: false });
  }
  if (probe === 'available' && target === 'reachable' && cpu === 'running') {
    return Object.freeze({ state: 'running', conflict: false });
  }
  if (probe === 'available' && (target === 'absent' || target === 'unknown') && cpu === 'unknown') {
    return Object.freeze({ state: 'probe-only', conflict: false });
  }
  if (iface === 'online' && probe === 'absent' && target === 'unknown' && cpu === 'unknown') {
    return Object.freeze({ state: 'no-probe', conflict: false });
  }
  return Object.freeze({ state: 'unknown', conflict: false });
}

/** 实时结论是否失效：Host 的 `unavailableReason` 或端点离线；UI 不自己判 TTL。 */
export function deviceStaleOf(axes, { binding = null } = {}) {
  if (binding === 'offline') return true;
  return DEVICE_AXIS_NAMES.some((name) => {
    const reason = reasonOf(axes, name);
    return reason === 'disconnected' || reason === 'stale';
  });
}

/** 最后一条可显示的历史观测时间（断线/过期时仍保留，不冒充实时值）。 */
export function deviceLastObservedAt(axes) {
  let latest = null;
  for (const name of DEVICE_AXIS_NAMES) {
    const observedAt = deviceAxisOf(axes, name).lastObservation?.observedAt;
    if (Number.isFinite(observedAt) && (latest === null || observedAt > latest)) latest = observedAt;
  }
  return latest;
}

/** 单条轴的展示行（值、来源、观测时间、有效期、原因、最后观测）。 */
export function deviceAxisRows(axes) {
  return Object.freeze(DEVICE_AXIS_NAMES.map((name) => Object.freeze({
    name,
    ...deviceAxisOf(axes, name),
  })));
}

/** 兜底反馈的显示文本：去 ANSI/控制字符、压成单行、截断；完整原文仍在日志里。 */
function feedbackTextOf(text) {
  const raw = typeof text === 'string' ? text : String(text ?? '');
  const oneLine = raw
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine.length <= 512 ? oneLine : `${oneLine.slice(0, 512)}…`;
}

/**
 * 从会话日志里选最近一条设备输出（UI 侧兜底；Host 的 `recent.feedback` 优先）。
 *
 * 与会话模型的来源标记同一口径：TX/flash/agent/human 与事件行排除；没有来源标记的
 * RX 行标 `source:'unknown'`（来源未验证），不冒充已验证的设备事实。
 */
export function lastDeviceFeedbackOf(lines) {
  if (!Array.isArray(lines)) return null;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (line === null || typeof line !== 'object') continue;
    const source = typeof line.source === 'string' ? line.source : '';
    if (source === 'flash' || source === 'agent' || source === 'human') continue;
    if (line.direction === 'tx') continue;
    if (line.kind === 'event' || line.event !== undefined) continue;
    const text = feedbackTextOf(line.text);
    if (text === '') continue;
    return Object.freeze({
      text,
      hostTime: Number.isFinite(line.hostTime) ? line.hostTime : null,
      source: source === 'device' || line.kind === 'rx' || line.direction === 'rx' ? 'device' : 'unknown',
      sessionId: null,
    });
  }
  return null;
}

/**
 * 当前焦点设备的选择（导航，不是绑定结论）。
 *
 * 优先当前会话的端点（locator/关联线索与 path/stableId 逐字相等），否则第一台设备；
 * 显示的绑定始终取 Host 的 `binding`，本函数不改写它。
 */
export function focusDeviceOf(devices, activeSession) {
  const list = Array.isArray(devices) ? devices.filter((device) => device !== null && typeof device === 'object') : [];
  if (list.length === 0) return null;
  if (activeSession !== null && typeof activeSession === 'object') {
    const keys = new Set([
      typeof activeSession.path === 'string' ? activeSession.path : '',
      typeof activeSession.stableId === 'string' ? activeSession.stableId : '',
    ].filter((value) => value !== ''));
    if (keys.size > 0) {
      const match = list.find((device) => (Array.isArray(device.endpoints) ? device.endpoints : [])
        .some((endpoint) => endpoint !== null && typeof endpoint === 'object' && endpoint.kind === 'serial' && (
          keys.has(endpoint.locator)
          || (Array.isArray(endpoint.bindingEvidence) ? endpoint.bindingEvidence : [])
            .some((clue) => clue !== null && typeof clue === 'object' && keys.has(clue.value))
        )));
      if (match !== undefined) return match;
    }
  }
  return list[0];
}

function failureOf(result, fallbackCode) {
  const error = result !== null && typeof result === 'object' && result.error !== null && typeof result.error === 'object'
    ? result.error
    : {};
  return Object.freeze({
    code: typeof error.code === 'string' && error.code !== '' ? error.code : fallbackCode,
    message: typeof error.message === 'string' ? error.message : '',
  });
}

/** 空/初始快照：字段齐全，UI 不用自己补默认值。 */
export const EMPTY_DEVICE_STATUS = Object.freeze({
  status: 'idle',
  devices: Object.freeze([]),
  selected: null,
  selectedDeviceId: null,
  state: null,
  binding: null,
  axes: null,
  axisRows: Object.freeze([]),
  displayState: 'unknown',
  conflict: false,
  recent: null,
  stale: false,
  capturedAt: null,
  observedAt: null,
  lastObservedAt: null,
  error: null,
  pollMs: DEVICE_STATUS_POLL_MS,
});

/**
 * @param {{
 *   rpc: (action: string, params: object) => Promise of a result envelope,
 *   getActiveSession?: () => object | null,
 *   setInterval?: Function,
 *   clearInterval?: Function,
 *   now?: () => number,
 *   pollMs?: number,
 * }} options
 */
export class DeviceStatusModel {
  #rpc;
  #getActiveSession;
  #setInterval;
  #clearInterval;
  #now;
  #pollMs;
  #snapshot = EMPTY_DEVICE_STATUS;
  #listeners = new Set();
  #timer = null;
  #started = false;
  #inFlight = null;
  #selectedDeviceId = null;
  #state = null;
  #lastGood = null;

  constructor({
    rpc,
    getActiveSession = () => null,
    setInterval: setIntervalImpl = (callback, ms) => setInterval(callback, ms),
    clearInterval: clearIntervalImpl = (timer) => clearInterval(timer),
    now = Date.now,
    pollMs = DEVICE_STATUS_POLL_MS,
  } = {}) {
    if (typeof rpc !== 'function') throw new TypeError('DeviceStatusModel needs rpc(action, params)');
    this.#rpc = rpc;
    this.#getActiveSession = typeof getActiveSession === 'function' ? getActiveSession : () => null;
    this.#setInterval = setIntervalImpl;
    this.#clearInterval = clearIntervalImpl;
    this.#now = now;
    this.#pollMs = Number.isInteger(pollMs) && pollMs > 0 ? pollMs : DEVICE_STATUS_POLL_MS;
  }

  subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  getSnapshot = () => this.#snapshot;

  /** 打开时一次 + 低频轮询；`stop()` 之后不再发请求。 */
  start = () => {
    if (this.#started) return;
    this.#started = true;
    void this.refresh();
    const timer = this.#setInterval(() => { void this.refresh(); }, this.#pollMs);
    timer?.unref?.();
    this.#timer = timer;
  };

  stop = () => {
    if (!this.#started) return;
    this.#started = false;
    if (this.#timer !== null) {
      this.#clearInterval(this.#timer);
      this.#timer = null;
    }
  };

  dispose = () => {
    this.stop();
    this.#listeners.clear();
  };

  #publish(patch) {
    this.#snapshot = Object.freeze({ ...this.#snapshot, ...patch });
    for (const listener of [...this.#listeners]) {
      try {
        listener(this.#snapshot);
      } catch {
        // 一个渲染订阅抛错不能把轮询弄停。
      }
    }
  }

  #applyList(listHelp) {
    const value = listHelp !== null && typeof listHelp === 'object' ? listHelp : {};
    const devices = Array.isArray(value.devices) ? value.devices : [];
    const selected = focusDeviceOf(devices, this.#getActiveSession());
    const binding = selected !== null && typeof selected.binding === 'string' ? selected.binding : null;
    const axes = selected?.axes ?? null;
    const display = deviceDisplayStateOf(axes, { binding, endpoints: selected?.endpoints });
    return { devices, selected, binding, axes, display };
  }

  /** 一次小型读取：`devices.list` 必读；选中设备变化/显式刷新时再读一次 `devices.state`。 */
  refresh = async ({ forceState = false } = {}) => {
    if (this.#inFlight !== null) return this.#inFlight;
    this.#inFlight = (async () => {
      let listed;
      try {
        listed = await this.#rpc(DEVICE_READ_ACTION_NAMES.LIST, {});
      } catch (error) {
        listed = { ok: false, error: { code: 'transport/rpc-failed', message: error instanceof Error ? error.message : String(error) } };
      }
      const observedAt = this.#now();
      if (listed === null || typeof listed !== 'object' || listed.ok !== true) {
        const error = failureOf(listed, 'device/query-failed');
        // 读入口未接（旧 Host / 非壳入口）：明确进入 unavailable，保留最后一份好数据并标失效。
        if (this.#lastGood === null) {
          this.#publish({
            ...EMPTY_DEVICE_STATUS,
            status: 'unavailable',
            error,
            stale: true,
            observedAt,
            pollMs: this.#pollMs,
          });
        } else {
          this.#publish({ ...this.#lastGood, status: 'ready', stale: true, error, observedAt, pollMs: this.#pollMs });
        }
        return this.#snapshot;
      }
      const { devices, selected, binding, axes, display } = this.#applyList(listed.value);
      let state = null;
      let stateError = null;
      if (selected !== null) {
        const selectedChanged = selected.deviceId !== this.#selectedDeviceId;
        if (selectedChanged || forceState || this.#state === null) {
          let stateResult;
          try {
            stateResult = await this.#rpc(DEVICE_READ_ACTION_NAMES.STATE, { deviceId: selected.deviceId });
          } catch (error) {
            stateResult = { ok: false, error: { code: 'transport/rpc-failed', message: error instanceof Error ? error.message : String(error) } };
          }
          if (stateResult !== null && typeof stateResult === 'object' && stateResult.ok === true
            && stateResult.value !== null && typeof stateResult.value === 'object'
            && stateResult.value.deviceId === selected.deviceId) {
            state = stateResult.value;
            stateError = null;
          } else if (stateResult !== null && typeof stateResult === 'object' && stateResult.ok !== true) {
            stateError = failureOf(stateResult, 'device/query-failed');
            state = selected.deviceId === this.#selectedDeviceId ? this.#state : null;
          }
        } else {
          state = this.#state;
        }
      }
      this.#selectedDeviceId = selected !== null && typeof selected.deviceId === 'string' ? selected.deviceId : null;
      this.#state = state;
      const stateAxes = state !== null && typeof state.axes === 'object' ? state.axes : axes;
      const stateBinding = state !== null && typeof state.binding === 'string' ? state.binding : binding;
      const stateDisplay = deviceDisplayStateOf(stateAxes, { binding: stateBinding, endpoints: selected?.endpoints });
      const stale = deviceStaleOf(stateAxes, { binding: stateBinding });
      const recent = state !== null && state.recent !== null && typeof state.recent === 'object' ? state.recent : null;
      const lastObservedAt = deviceLastObservedAt(stateAxes);
      const value = listed.value !== null && typeof listed.value === 'object' ? listed.value : {};
      const next = Object.freeze({
        ...EMPTY_DEVICE_STATUS,
        status: 'ready',
        devices,
        selected,
        selectedDeviceId: this.#selectedDeviceId,
        state,
        binding: stateBinding,
        axes: stateAxes,
        axisRows: deviceAxisRows(stateAxes),
        displayState: stateDisplay.state,
        conflict: stateDisplay.conflict,
        recent,
        stale,
        capturedAt: Number.isFinite(value.capturedAt) ? value.capturedAt : null,
        observedAt,
        lastObservedAt,
        error: stateError,
        pollMs: this.#pollMs,
      });
      this.#lastGood = next;
      this.#publish(next);
      return this.#snapshot;
    })();
    try {
      return await this.#inFlight;
    } finally {
      this.#inFlight = null;
    }
  };
}

/** 组合根/面板用的工厂（保持与其它模型一致的 `new` 面）。 */
export function createDeviceStatusModel(options) {
  return new DeviceStatusModel(options);
}
