/**
 * 串口事件归一化（L0，纯函数，不依赖 node/服务）。
 *
 * `lineEventOf` 把缓冲里的行对象归一成 `serial_read.events` 的冻结形状；
 * `presenceEventOfState` / `presenceEventPayload` 是 `serial_wait` 的 presence 事件映射，
 * 两者共用同一套 presence 名称（online/offline/ambiguous/suspended）。
 */

export const PRESENCE_EVENT_TYPES = Object.freeze(['online', 'offline', 'ambiguous', 'suspended']);
/** `serial_wait` 可等待事件：presence 四态 + 第三阶段关键字行等待。 */
export const SERIAL_WAIT_EVENT_TYPES = Object.freeze([...PRESENCE_EVENT_TYPES, 'line']);
/** `serial_read` 可按事件 `source` 过滤的取值（与 `lineEventOf` 归一后的 source 同源）。 */
export const SERIAL_EVENT_SOURCE_VALUES = Object.freeze(['device', 'human', 'agent', 'flash']);

/** 会话内部状态 → 可等待的 presence 事件；`connecting`/`disconnected` 没有事件。 */
const PRESENCE_OF_STATE = Object.freeze({
  connected: 'online',
  'waiting-device': 'offline',
  reconnecting: 'offline',
  error: 'offline',
  ambiguous: 'ambiguous',
  flashing: 'suspended',
  resuming: 'suspended',
  connecting: null,
  disconnected: null,
});

export function presenceEventOfState(state) {
  return Object.hasOwn(PRESENCE_OF_STATE, state) ? PRESENCE_OF_STATE[state] : null;
}

export function isPresenceEventType(value) {
  return typeof value === 'string' && PRESENCE_EVENT_TYPES.includes(value);
}

function hostTimeOf(line, fallbackHostTime) {
  if (Number.isFinite(line?.hostTime)) return Math.trunc(line.hostTime);
  if (Number.isFinite(fallbackHostTime)) return Math.trunc(fallbackHostTime);
  return Date.now();
}

export function hostIsoTime(hostTime) {
  return new Date(hostTime).toISOString();
}

/**
 * 行对象 → 事件视图（§2.2/§2.3）。
 *
 * 只按行上的结构字段归一，绝不解析文本；`port` 由调用方给当前会话路径。
 *
 * @param {object} line 缓冲行（可带 seq/hostTime/source/kind/eventKind/direction/truncated）
 * @param {{ port?: string, fallbackHostTime?: number }} [options]
 */
export function lineEventOf(line, { port = '', fallbackHostTime } = {}) {
  const lineSource = typeof line?.source === 'string' ? line.source : '';
  const rawKind = typeof line?.kind === 'string' ? line.kind : '';
  const direction = typeof line?.direction === 'string' ? line.direction : '';
  const eventKind = typeof line?.eventKind === 'string' ? line.eventKind : '';

  let kind;
  let source;
  let detail;
  if (lineSource === 'flash') {
    kind = 'flash';
    source = 'flash';
  } else if (rawKind === 'tx' || direction === 'tx') {
    kind = 'tx';
    source = lineSource === 'agent' || lineSource === 'human' ? lineSource : 'human';
  } else if (lineSource === 'agent') {
    source = 'agent';
    if (isPresenceEventType(eventKind)) {
      kind = eventKind;
    } else if (rawKind === 'offline' || rawKind === 'online' || rawKind === 'ambiguous' || rawKind === 'suspended') {
      kind = rawKind;
    } else if (rawKind === 'start') {
      kind = 'suspended';
    } else if (rawKind === 'resume') {
      kind = 'online';
    } else {
      kind = 'event';
      if (rawKind !== '') detail = rawKind;
    }
  } else {
    kind = 'rx';
    source = 'device';
  }

  const hostTime = hostTimeOf(line, fallbackHostTime);
  const event = {
    cursor: Number.isInteger(line?.seq) ? line.seq : 0,
    timestamp: hostIsoTime(hostTime),
    hostTime,
    clock: 'host',
    kind,
    port: typeof port === 'string' ? port : '',
    source,
    text: typeof line?.text === 'string' ? line.text : String(line?.text ?? ''),
  };
  if (line?.truncated === true) event.truncated = true;
  if (detail !== undefined) event.detail = detail;
  return event;
}

/** presence 事件日志记录 → `serial_wait` 的 `event` 视图（§3.3）。 */
export function presenceEventPayload(record) {
  const hostTime = Number.isFinite(record?.hostTime) ? Math.trunc(record.hostTime) : Date.now();
  return {
    cursor: record?.cursor,
    type: record?.type,
    timestamp: hostIsoTime(hostTime),
    hostTime,
    clock: 'host',
    port: typeof record?.port === 'string' ? record.port : '',
    state: record?.state ?? null,
    presence: record?.presence ?? null,
    reason: record?.reason ?? null,
    lineCursor: record?.lineCursor ?? null,
  };
}
