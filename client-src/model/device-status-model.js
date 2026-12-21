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

/**
 * 按会话把端点匹配到设备（调试提示的绑定入口）。
 *
 * 只认 Host 端点上的 `locator` / `bindingEvidence[].value` 与这个会话自己的
 * `path`/`stableId` 字面相等，不看当前焦点、不按名字猜。多个不同设备同时命中
 * 且没有唯一 `confirmed` 时返回 null——宁可这条 pane 不显示，也不把 A 的调试
 * 状态挂到 B 上。
 */
export function deviceForSessionOf(devices, session) {
  const list = Array.isArray(devices) ? devices.filter((device) => device !== null && typeof device === 'object') : [];
  const keys = new Set([
    typeof session?.path === 'string' ? session.path : '',
    typeof session?.stableId === 'string' ? session.stableId : '',
  ].filter((value) => value !== ''));
  if (keys.size === 0) return null;
  const matches = list.filter((device) => (Array.isArray(device.endpoints) ? device.endpoints : [])
    .some((endpoint) => endpoint !== null && typeof endpoint === 'object' && endpoint.kind === 'serial' && (
      keys.has(endpoint.locator)
      || (Array.isArray(endpoint.bindingEvidence) ? endpoint.bindingEvidence : [])
        .some((clue) => clue !== null && typeof clue === 'object' && keys.has(clue.value))
    )));
  if (matches.length === 0) return null;
  const confirmed = matches.filter((device) => device.binding === 'confirmed');
  const unique = new Set(matches.map((device) => (typeof device.deviceId === 'string' ? device.deviceId : '')));
  if (unique.size === 1 && !unique.has('')) return matches[0];
  if (confirmed.length === 1) return confirmed[0];
  return null;
}

/**
 * 调试反馈是否仍属于一个「在调试」的会话。
 *
 * `debug.session.close` 是 Host 侧唯一明确的正常解除信号（close 失败也按已解除处理，
 * 避免提示永远挂着）；普通设备 RX 反馈（`source !== 'debug'`）不合成调试状态。
 */
export function paneDebugActiveOf(feedback) {
  if (feedback === null || typeof feedback !== 'object') return false;
  if (feedback.source !== 'debug') return false;
  const action = typeof feedback.action === 'string' ? feedback.action : '';
  if (action === 'debug.session.close') return false;
  if (feedback.sessionState === 'closed' || feedback.sessionState === 'isolated') return false;
  return true;
}

/**
 * 该 pane 需要出现的局部提示类别。
 *
 * 普通调试（例如一次成功的 capture）只保留标题行的「调试中」；只有
 * 等待、命中断点/观察点、恢复失败或明确 unknown 才多一条提示行。
 */
export function paneDebugHintOf(feedback) {
  if (!paneDebugActiveOf(feedback)) return null;
  const action = typeof feedback.action === 'string' ? feedback.action : '';
  const phase = typeof feedback.phase === 'string' ? feedback.phase : '';
  const result = feedback.result !== null && typeof feedback.result === 'object' ? feedback.result : {};
  const core = typeof feedback.coreState === 'string'
    ? feedback.coreState
    : (typeof result.coreState === 'string' ? result.coreState : null);
  const restoreRaw = feedback.restore ?? result.restore ?? null;
  const restore = typeof restoreRaw === 'object' && restoreRaw !== null
    ? restoreRaw.status ?? null
    : restoreRaw;
  const failed = phase === 'failed' || (typeof feedback.error === 'string' && feedback.error !== '');
  // capture 也含「暂停后恢复」：restore 未确认/失败同样是恢复失败，不只看 resume。
  // 其它失败不借「恢复失败」文案，交给 unknown 或仅保留「调试中」。
  const restoreFailed = feedback.restoreFailed === true || result.restoreFailed === true;
  if (restoreFailed || restore === 'unverified' || restore === 'failed') return 'resume-failed';
  if (failed && /resume/.test(action)) return 'resume-failed';
  if (phase === 'unknown' || phase === 'state_unknown') return 'unknown';
  // 只把 Host 明确报的 unknown 当作未知；字段缺失保持「未提供」，不升级成结论。
  if (core === 'unknown') return 'unknown';
  if (phase === 'waiting' || phase === 'armed' || phase === 'queued' || phase === 'pending') return 'waiting';
  if (core === 'halted' && /resume|step/.test(action)) return 'breakpoint';
  return null;
}

function recordTextOf(value) {
  return typeof value === 'string' && value !== '' ? value : null;
}

function recordExcerptOf(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function recordResultOf(feedback) {
  return feedback !== null && typeof feedback === 'object'
    && feedback.result !== null && typeof feedback.result === 'object'
    ? feedback.result
    : {};
}

function recordObservedAtOf(feedback) {
  if (Number.isFinite(feedback?.observedAt)) return feedback.observedAt;
  if (Number.isFinite(feedback?.hostTime)) return feedback.hostTime;
  return null;
}

function recordRestoreOf(feedback) {
  const result = recordResultOf(feedback);
  const raw = feedback?.restore ?? result.restore ?? null;
  if (raw !== null && typeof raw === 'object') return recordTextOf(raw.status) ?? 'unknown';
  return recordTextOf(raw);
}

function shortTextHash(text) {
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash * 33) + text.charCodeAt(index)) >>> 0;
  }
  return hash.toString(36);
}

/**
 * 一条过程记录的稳定键：同一 operationId 的重复采样/阶段推进合并为一条；
 * 没有 operationId 的旧/替代后端按动作/阶段/时间/快照/文本哈希区分。
 */
export function paneDebugRecordKeyOf(feedback, evidenceRef = null) {
  if (feedback === null || typeof feedback !== 'object') return null;
  const result = recordResultOf(feedback);
  const operationId = recordTextOf(feedback.operationId) ?? recordTextOf(result.operationId);
  if (operationId !== null) return `op:${operationId}`;
  // 没有 operationId 的旧/替代调用：Host 只读投影给稳定键时用它合并阶段推进。
  const operationKey = recordTextOf(feedback.operationKey);
  if (operationKey !== null) return `host:${operationKey}`;
  const ref = evidenceRef !== null && typeof evidenceRef === 'object'
    ? evidenceRef
    : (feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object' ? feedback.evidenceRef : null);
  const action = recordTextOf(feedback.action) ?? recordTextOf(result.action) ?? '';
  const phase = recordTextOf(feedback.phase) ?? recordTextOf(result.phase) ?? '';
  const observedAt = recordObservedAtOf(feedback);
  const snapshotId = recordTextOf(feedback.snapshotId) ?? recordTextOf(ref?.snapshotId) ?? '';
  const sessionId = recordTextOf(feedback.sessionId) ?? recordTextOf(result.sessionId) ?? '';
  const text = typeof feedback.text === 'string' ? feedback.text : '';
  return `fb:${action}|${phase}|${observedAt ?? ''}|${snapshotId}|${sessionId}|${shortTextHash(text)}`;
}

/**
 * 停止/清理状态（仅 `debug.session.close` 记录）。
 *
 * 窗口只按 Host 实际反馈判定：未收到终态（stopping/pending/…）显示「停止中」，
 * 终态 failed 显示「清理未确认」，终态 succeeded 但恢复未确认/最终核未知时显示
 * 「恢复未确认」——都不冒充「已停止」，也不提供任何恢复动作。
 */
export function paneDebugStopStateOf(feedback) {
  if (feedback === null || typeof feedback !== 'object' || feedback.source !== 'debug') return null;
  const result = recordResultOf(feedback);
  const action = recordTextOf(feedback.action) ?? recordTextOf(result.action);
  if (action !== 'debug.session.close') return null;
  const phase = recordTextOf(feedback.phase) ?? recordTextOf(result.phase);
  const coreState = recordTextOf(feedback.coreState) ?? recordTextOf(result.coreState);
  const restore = recordRestoreOf(feedback);
  const error = recordTextOf(feedback.error) ?? recordTextOf(result.error);
  const restoreFailed = feedback.restoreFailed === true || result.restoreFailed === true
    || restore === 'unverified' || restore === 'failed' || error === 'restore_failed';
  if (phase === 'succeeded' || phase === 'completed') {
    if (restoreFailed || coreState === 'unknown') {
      return Object.freeze({
        state: 'restore-unverified',
        confirmed: true,
        cleanup: 'complete',
        restore: restore ?? null,
        coreState: coreState ?? null,
      });
    }
    return Object.freeze({
      state: 'cleanup-complete',
      confirmed: true,
      cleanup: 'complete',
      restore: restore ?? null,
      coreState: coreState ?? null,
    });
  }
  if (phase === 'failed' || phase === 'error') {
    return Object.freeze({
      state: 'cleanup-failed',
      confirmed: false,
      cleanup: 'failed',
      restore: restore ?? null,
      coreState: coreState ?? null,
    });
  }
  if (phase === 'pending' || phase === 'waiting' || phase === 'armed'
    || phase === 'queued' || phase === 'closing' || phase === 'stopping' || phase === 'running') {
    return Object.freeze({
      state: 'stopping',
      confirmed: false,
      cleanup: 'in-progress',
      restore: restore ?? null,
      coreState: coreState ?? null,
    });
  }
  return Object.freeze({
    state: 'unknown',
    confirmed: false,
    cleanup: null,
    restore: restore ?? null,
    coreState: coreState ?? null,
  });
}

/**
 * 把一条 Host 调试反馈转成只读过程记录（不新增任何调试字段，只保留 Host 给的事实）。
 * `firstSeenAt/lastSeenAt` 是窗口侧观测时间，用于稳定排序与合并。
 */
export function paneDebugRecordOf(feedback, evidenceRef = null, {
  deviceId = null,
  at = null,
  firstSeenAt = null,
  snapshotExcerpt = null,
  experimentExcerpt = null,
} = {}) {
  if (feedback === null || typeof feedback !== 'object') return null;
  const key = paneDebugRecordKeyOf(feedback, evidenceRef);
  if (key === null) return null;
  const result = recordResultOf(feedback);
  const ref = evidenceRef !== null && typeof evidenceRef === 'object'
    ? evidenceRef
    : (feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object' ? feedback.evidenceRef : null);
  return Object.freeze({
    key,
    deviceId: recordTextOf(deviceId),
    debugSessionId: recordTextOf(feedback.sessionId) ?? recordTextOf(result.sessionId),
    // 代次/运行号只透传 Host 已有事实，用于按目标/会话/代次关联；缺就留 null，不推断。
    generation: Number.isInteger(feedback.generation)
      ? feedback.generation
      : (Number.isInteger(result.generation) ? result.generation : null),
    runId: recordTextOf(feedback.runId) ?? recordTextOf(result.runId),
    operationId: recordTextOf(feedback.operationId) ?? recordTextOf(result.operationId),
    action: recordTextOf(feedback.action) ?? recordTextOf(result.action),
    phase: recordTextOf(feedback.phase) ?? recordTextOf(result.phase),
    observedAt: recordObservedAtOf(feedback),
    active: paneDebugActiveOf(feedback),
    stop: paneDebugStopStateOf(feedback),
    // v1.3 B1：Host 只读投影附带的现场正文摘要；缺省保持 null，渲染层据此如实标缺口。
    snapshotExcerpt: recordExcerptOf(snapshotExcerpt) ?? recordExcerptOf(feedback.snapshotExcerpt),
    experimentExcerpt: recordExcerptOf(experimentExcerpt) ?? recordExcerptOf(feedback.experimentExcerpt),
    // P2：Host 因 16 KiB 预算只返回元数据、没有摘要时，窗口要显示「超预算」而不是
    // 笼统的「旧 Host/非 capture 操作」；不伪造正文。
    excerptOmitted: feedback.excerptOmitted === true,
    feedback,
    evidenceRef: ref,
    firstSeenAt: Number.isFinite(firstSeenAt) ? firstSeenAt : (Number.isFinite(at) ? at : null),
    lastSeenAt: Number.isFinite(at) ? at : null,
  });
}

/** 每条设备最多保留的过程记录数（窗口侧只读缓存，超出丢最旧）。 */
export const PANE_DEBUG_RECORD_LIMIT = 64;

/**
 * 按会话调试提示的轮询间隔：有串口会话且文档可见时做只读发现。
 *
 * 每一拍都会为「与串口会话匹配的设备」各读一次 `devices.state`（每设备每拍最多一次）；
 * 这是 v1.3 专家复审返工的有界更新保证——不能靠设备目录签名跳过状态读取，否则两次
 * 轮询之间完成的整轮调试（open→capture→复验→close）会整轮漏报，快照 TTL 过期也不会撤回。
 */
export const PANE_DEBUG_POLL_MS = DEVICE_STATUS_POLL_MS;

export const EMPTY_PANE_DEBUG_STATUS = Object.freeze({
  status: 'idle',
  sessions: Object.freeze([]),
  bySession: Object.freeze({}),
  devices: Object.freeze([]),
  error: null,
  observedAt: null,
  pollMs: PANE_DEBUG_POLL_MS,
});

/**
 * 按会话的调试提示模型（只读 `devices.list` / `devices.state`）。
 *
 * 与 `DeviceStatusModel` 的关键区别：设备按**每条会话自己的**端点匹配，不看
 * `activeSessionId`。窗口不能发起调试，但 Agent 发起后必须自动展示，所以保留
 * 一条只读的低频发现轮询——只对有串口会话且文档可见的窗口生效。**每一拍都读一次
 * `devices.state`**（每设备每拍至多一次，有界）：Host 的操作列表和快照 TTL 状态
 * 只有读状态才能看到；不能因为设备目录签名没变就跳过，否则短调试会整轮漏报。
 * 它不调用任何调试动作，也不新增调试会话。
 */
export class PaneDebugStatusModel {
  #rpc;
  #getSessions;
  #setInterval;
  #clearInterval;
  #now;
  #pollMs;
  #snapshot = EMPTY_PANE_DEBUG_STATUS;
  #listeners = new Set();
  #timer = null;
  #started = false;
  #inFlight = null;
  #lastFeedback = new Map();
  #lastState = new Map();
  #records = new Map();
  #reading = new Map();
  #lastViews = [];

  constructor({
    rpc,
    getSessions = () => [],
    setInterval: setIntervalImpl = (callback, ms) => setInterval(callback, ms),
    clearInterval: clearIntervalImpl = (timer) => clearInterval(timer),
    now = Date.now,
    pollMs = PANE_DEBUG_POLL_MS,
  } = {}) {
    if (typeof rpc !== 'function') throw new TypeError('PaneDebugStatusModel needs rpc(action, params)');
    this.#rpc = rpc;
    this.#getSessions = typeof getSessions === 'function' ? getSessions : () => [];
    this.#setInterval = setIntervalImpl;
    this.#clearInterval = clearIntervalImpl;
    this.#now = now;
    this.#pollMs = Number.isInteger(pollMs) && pollMs > 0 ? pollMs : PANE_DEBUG_POLL_MS;
  }

  subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {};
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  getSnapshot = () => this.#snapshot;

  /**
   * 记录展开/收起只是本地阅读动作：不读写 Host、不刷新、不改变调试状态。
   * 每个 pane 会话只保留一个「正在阅读」的记录键；新事件到达不会改写它。
   */
  toggleReadingRecord = (sessionId, key, open = true) => {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const next = new Map(this.#reading);
    if (open === false) {
      if (key === undefined || key === null || next.get(sessionId) === key) next.delete(sessionId);
      else return;
    } else if (typeof key === 'string' && key !== '') {
      next.set(sessionId, key);
    } else {
      return;
    }
    this.#reading = next;
    this.#republishViews();
  };

  setReadingRecord = (sessionId, key) => {
    this.toggleReadingRecord(sessionId, key, true);
  };

  clearReadingRecord = (sessionId) => {
    this.toggleReadingRecord(sessionId, null, false);
  };

  #republishViews() {
    if (this.#lastViews.length === 0) return;
    const views = this.#lastViews.map((view) => Object.freeze({
      ...view,
      readingKey: this.#reading.get(view.sessionId) ?? null,
    }));
    const bySession = {};
    for (const view of views) bySession[view.sessionId] = view;
    this.#publish({
      sessions: Object.freeze(views),
      bySession: Object.freeze(bySession),
    });
  }

  #rememberRecord(deviceId, feedback, evidenceRef, at, excerpts = {}) {
    if (typeof deviceId !== 'string' || deviceId === '') return;
    if (feedback === null || typeof feedback !== 'object' || feedback.source !== 'debug') return;
    const key = paneDebugRecordKeyOf(feedback, evidenceRef);
    if (key === null) return;
    const list = this.#records.get(deviceId) ?? [];
    const index = list.findIndex((record) => record.key === key);
    const existing = index >= 0 ? list[index] : null;
    // 新投影带摘要就用新的（含 expired/evicted 状态）；本次没带（旧 Host/非 capture 操作）
    // 则保留窗口已缓存的同一操作摘要，避免轮询抖动把已看到的现场擦掉。
    const incomingSnapshotExcerpt = recordExcerptOf(excerpts.snapshotExcerpt)
      ?? recordExcerptOf(feedback.snapshotExcerpt);
    const snapshotExcerpt = incomingSnapshotExcerpt
      ?? recordExcerptOf(existing?.snapshotExcerpt)
      ?? null;
    const incomingExperimentExcerpt = recordExcerptOf(excerpts.experimentExcerpt)
      ?? recordExcerptOf(feedback.experimentExcerpt);
    const experimentExcerpt = incomingExperimentExcerpt
      ?? recordExcerptOf(existing?.experimentExcerpt)
      ?? null;
    const next = paneDebugRecordOf(feedback, evidenceRef, {
      deviceId,
      at,
      firstSeenAt: existing?.firstSeenAt ?? at,
      snapshotExcerpt,
      experimentExcerpt,
    });
    if (next === null) return;
    let updated;
    if (index >= 0) {
      updated = list.slice();
      updated[index] = next;
    } else {
      updated = [...list, next];
    }
    while (updated.length > PANE_DEBUG_RECORD_LIMIT) updated.shift();
    this.#records.set(deviceId, Object.freeze(updated));
    return incomingSnapshotExcerpt === null ? null : key;
  }

  // 本拍未重新裁决的快照（含滑出最近 16 条的记录）只在有效期内保留正文。
  #validateCachedSnapshots(deviceId, fresh) {
    const list = this.#records.get(deviceId);
    if (!list) return;
    const now = this.#now();
    const checked = list.map((record) => {
      const { snapshotExcerpt: excerpt, evidenceRef: ref, feedback } = record;
      if (excerpt?.available !== true) return record;
      const state = feedback.snapshotState ?? feedback.result?.snapshotState;
      const invalid = state === 'evicted' || state === 'expired' || feedback.expired === true || ref?.expired === true;
      const deadline = excerpt.expiresAt ?? ref?.expiresAt;
      const trusted = Number.isFinite(deadline) && Number.isFinite(now) && now >= record.lastSeenAt;
      if (!invalid && (fresh.has(record.key) || (trusted && now <= deadline))) return record;
      const snapshotState = state === 'evicted' ? 'evicted' : (invalid || trusted ? 'expired' : 'unknown');
      const expired = snapshotState !== 'unknown';
      const reason = snapshotState === 'evicted' ? 'snapshot-not-found'
        : (expired ? 'snapshot-expired' : 'snapshot-validity-unknown');
      const snapshotExcerpt = Object.freeze({ available: false, snapshotId: excerpt.snapshotId, state: snapshotState, reason });
      const evidenceRef = ref && Object.freeze({ ...ref, expired, reason });
      const patch = { snapshotState, expired, expiredReason: expired ? reason : null, snapshotExcerpt, evidenceRef };
      const result = feedback.result && Object.freeze({ ...feedback.result, ...patch });
      return Object.freeze({ ...record, snapshotExcerpt, evidenceRef, feedback: Object.freeze({ ...feedback, ...patch, result }) });
    });
    this.#records.set(deviceId, Object.freeze(checked));
  }

  #recordsFor(deviceId) {
    if (typeof deviceId !== 'string' || deviceId === '') return Object.freeze([]);
    const list = this.#records.get(deviceId);
    if (!Array.isArray(list) || list.length === 0) return Object.freeze([]);
    // 按 Host 观测时间升序（同时间保持先来后到）；只读副本，不改内部顺序。
    const sorted = list.slice().sort((left, right) => {
      const leftAt = Number.isFinite(left.observedAt) ? left.observedAt : (left.firstSeenAt ?? 0);
      const rightAt = Number.isFinite(right.observedAt) ? right.observedAt : (right.firstSeenAt ?? 0);
      if (leftAt !== rightAt) return leftAt - rightAt;
      return (left.firstSeenAt ?? 0) - (right.firstSeenAt ?? 0);
    });
    return Object.freeze(sorted);
  }

  /** 打开时一次读取；有串口会话时才保留低频发现轮询（空窗口零请求）。 */
  start = () => {
    if (this.#started) return;
    this.#started = true;
    if (this.#serialSessions().length > 0) this.#startTimer();
    void this.refresh();
  };

  stop = () => {
    this.#started = false;
    this.#stopTimer();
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

  #serialSessions() {
    const list = this.#getSessions();
    if (!Array.isArray(list)) return [];
    return list.filter((session) => session !== null && typeof session === 'object'
      && typeof session.id === 'string' && session.id !== ''
      && session.transport === 'serial' && session.terminal !== true);
  }

  #startTimer() {
    if (this.#timer !== null) return;
    const timer = this.#setInterval(() => {
      if (!this.#started) return;
      // 窗口不可见时不做发现轮询：没有观察者，读到的投影也没人看。
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (this.#serialSessions().length === 0) return;
      void this.refresh();
    }, this.#pollMs);
    timer?.unref?.();
    this.#timer = timer;
  }

  #stopTimer() {
    if (this.#timer === null) return;
    this.#clearInterval(this.#timer);
    this.#timer = null;
  }

  /**
   * 一次发现刷新：`devices.list` 一次 + 每台与串口会话匹配的设备各一次 `devices.state`。
   *
   * 不按设备目录签名跳读状态（P1）：签名恒定不代表没有新的调试操作或快照 TTL 变化；
   * 跳读会让轮询之间完成的整轮调试漏报、过期现场不撤回。更新仍有界——每设备每拍至多
   * 一次 state，且只读 `devices.*`。
   */
  refresh = async () => {
    if (this.#inFlight !== null) return this.#inFlight;
    this.#inFlight = (async () => {
      const sessions = this.#serialSessions();
      if (sessions.length === 0) {
        this.#stopTimer();
        this.#lastFeedback.clear();
        this.#lastState.clear();
        this.#records.clear();
        this.#reading.clear();
        this.#lastViews = [];
        this.#publish({ ...EMPTY_PANE_DEBUG_STATUS, status: 'ready', observedAt: this.#now(), pollMs: this.#pollMs });
        return this.#snapshot;
      }
      this.#startTimer();
      let listed;
      try {
        listed = await this.#rpc(DEVICE_READ_ACTION_NAMES.LIST, {});
      } catch (error) {
        listed = { ok: false, error: { code: 'transport/rpc-failed', message: error instanceof Error ? error.message : String(error) } };
      }
      const observedAt = this.#now();
      if (listed === null || typeof listed !== 'object' || listed.ok !== true) {
        // 列表读取失败只清展示数据、不停止发现轮询：有会话时下一拍继续重试，恢复后自动出现。
        this.#lastFeedback.clear();
        this.#lastState.clear();
        this.#lastViews = [];
        this.#publish({
          ...EMPTY_PANE_DEBUG_STATUS,
          status: 'unavailable',
          error: failureOf(listed, 'device/query-failed'),
          observedAt,
          pollMs: this.#pollMs,
        });
        return this.#snapshot;
      }
      const devices = Array.isArray(listed.value?.devices) ? listed.value.devices : [];
      const matches = sessions.map((session) => ({ session, device: deviceForSessionOf(devices, session) }));
      const wanted = new Map();
      for (const match of matches) {
        const device = match.device;
        if (device === null || typeof device.deviceId !== 'string' || device.deviceId === '') continue;
        if (!wanted.has(device.deviceId)) wanted.set(device.deviceId, device);
      }
      const byDevice = new Map();
      let readError = null;
      for (const [deviceId] of wanted) {
        const fresh = new Set();
        let stateResult;
        try {
          stateResult = await this.#rpc(DEVICE_READ_ACTION_NAMES.STATE, { deviceId });
        } catch (error) {
          stateResult = { ok: false, error: { code: 'transport/rpc-failed', message: error instanceof Error ? error.message : String(error) } };
        }
        if (stateResult !== null && typeof stateResult === 'object' && stateResult.ok === true
          && stateResult.value !== null && typeof stateResult.value === 'object'
          && stateResult.value.deviceId === deviceId) {
          const recent = stateResult.value.recent !== null && typeof stateResult.value.recent === 'object'
            ? stateResult.value.recent
            : null;
          const raw = recent?.feedback ?? null;
          const feedback = paneDebugActiveOf(raw) ? raw : null;
          const evidenceRef = feedback !== null && feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object'
            ? feedback.evidenceRef
            : (recent?.evidenceRef !== null && typeof recent?.evidenceRef === 'object' ? recent.evidenceRef : null);
          // v1.3 N1：Host 的有界操作列表按时间顺序合并；即使 2s 轮询漏掉某次操作，
          // 只要它还在 Host 的最近列表里就能补进过程记录（含旧 capture 的现场摘要）。
          const operations = Array.isArray(recent?.debugOperations?.operations)
            ? recent.debugOperations.operations.slice(0, PANE_DEBUG_RECORD_LIMIT)
            : [];
          // Host 单拍统计与窗口累计覆盖分开保留。
          const operationsTotal = Number.isInteger(recent?.debugOperations?.total)
            ? recent.debugOperations.total
            : null;
          const operationsLimit = Number.isInteger(recent?.debugOperations?.limit)
            ? recent.debugOperations.limit
            : null;
          const operationsTruncated = recent?.debugOperations?.truncated === true;
          for (const operation of operations.slice().reverse()) {
            if (operation === null || typeof operation !== 'object') continue;
            const operationRef = operation.evidenceRef !== null && typeof operation.evidenceRef === 'object'
              ? operation.evidenceRef
              : null;
            fresh.add(this.#rememberRecord(deviceId, operation, operationRef, this.#now()));
          }
          // 过程记录保留全部调试反馈（含关闭/结束后的旧现场）；active 只决定标题行提示。
          fresh.add(this.#rememberRecord(deviceId, raw, evidenceRef, this.#now()));
          if (feedback === null) this.#lastFeedback.delete(deviceId);
          else this.#lastFeedback.set(deviceId, { feedback, evidenceRef });
          const record = {
            feedback,
            evidenceRef,
            error: null,
            operationsTotal,
            operationsReturned: recent?.debugOperations?.returned ?? operations.length,
            operationsLimit,
            operationsTruncated,
          };
          this.#lastState.set(deviceId, record);
          byDevice.set(deviceId, record);
        } else {
          readError = failureOf(stateResult, 'device/query-failed');
          // 一次读失败不清掉上一条真实反馈：保留并让渲染层如实标失效，不伪造新状态。
          const kept = this.#lastState.get(deviceId) ?? {
            feedback: null,
            evidenceRef: null,
            error: null,
            operationsTotal: null,
            operationsLimit: null,
            operationsTruncated: false,
          };
          byDevice.set(deviceId, { ...kept, error: readError });
        }
        this.#validateCachedSnapshots(deviceId, fresh);
      }
      for (const deviceId of [...this.#lastFeedback.keys()]) {
        if (!wanted.has(deviceId)) this.#lastFeedback.delete(deviceId);
      }
      for (const deviceId of [...this.#lastState.keys()]) {
        if (!wanted.has(deviceId)) this.#lastState.delete(deviceId);
      }
      for (const deviceId of [...this.#records.keys()]) {
        if (!wanted.has(deviceId)) this.#records.delete(deviceId);
      }
      const sessionIds = new Set(sessions.map((session) => session.id));
      for (const sessionId of [...this.#reading.keys()]) {
        if (!sessionIds.has(sessionId)) this.#reading.delete(sessionId);
      }
      const views = [];
      for (const { session, device } of matches) {
        const deviceId = device !== null && typeof device.deviceId === 'string' ? device.deviceId : null;
        const record = deviceId !== null ? byDevice.get(deviceId) ?? null : null;
        const feedback = record?.feedback ?? null;
        const records = this.#recordsFor(deviceId);
        // P2：Host 报的原总数可能大于窗口拿到的条数（环形/每拍上限/窗口 64 条上限）；
        // 视图如实带上总数与截断标记，UI 才能显示集合级省略提示。
        const recordsTotal = Number.isInteger(record?.operationsTotal)
          ? Math.max(record.operationsTotal, records.length)
          : records.length;
        const view = Object.freeze({
          sessionId: session.id,
          deviceId,
          feedback,
          evidenceRef: record?.evidenceRef ?? null,
          active: feedback !== null,
          kind: paneDebugHintOf(feedback),
          stale: feedback?.stale === true,
          expired: feedback?.expired === true,
          readError: record?.error ?? null,
          records,
          recordsTotal,
          recordsLimit: Number.isInteger(record?.operationsLimit) ? record.operationsLimit : null,
          operationsTotal: record?.operationsTotal ?? null,
          operationsReturned: record?.operationsReturned ?? 0,
          operationsTruncated: record?.operationsTruncated === true,
          recordsTruncated: recordsTotal > records.length,
          readingKey: this.#reading.get(session.id) ?? null,
        });
        views.push(view);
      }
      this.#lastViews = views;
      const bySession = {};
      for (const view of views) bySession[view.sessionId] = view;
      this.#publish({
        status: 'ready',
        sessions: Object.freeze(views),
        bySession: Object.freeze(bySession),
        devices: Object.freeze(devices),
        error: readError,
        observedAt,
        pollMs: this.#pollMs,
      });
      return this.#snapshot;
    })();
    try {
      return await this.#inFlight;
    } finally {
      this.#inFlight = null;
    }
  };
}

/** 组合根/面板用的工厂（与其它模型一致的 `new` 面）。 */
export function createPaneDebugStatusModel(options) {
  return new PaneDebugStatusModel(options);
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
