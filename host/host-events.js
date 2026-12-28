// 事件总线：15 个事件的全过程（§4.5），`seq` 全局单调 + 4096 条/15 分钟重放环 +
// 首帧 `sessions.reset` + 256 KiB 单帧上限。
//
// 「事件与动作同源」（§4.5 末段）：事件由服务层在真实迁移点经 publish 发出，动作处理
// 函数不许自己补发；否则一次内部重连（connected→reconnecting→connected）就不会有
// `session.presence`，壳会停在旧状态。所以本模块只负责"发"和"补"，不关心是谁触发的。
//
// L4：只 import L0 的 protocol.js。会话投影与列表由装配方注入（`snapshot`），
// 这里不拼投影、不碰服务层——投影只许在 U12 的出口翻译一次。
import {
  EVENT_FRAME_MAX_BYTES,
  EVENT_FRAME_VERSION,
  EVENT_NAMES,
  EVENT_REPLAY_RING_SIZE,
  EVENT_REPLAY_WINDOW_MS,
  RESET_EVENT_NAME,
} from './protocol.js';

// 事件名只在 protocol.js 里有一份，这里用 §4.5 表的行号（E1–E15）取名字。
// 行号就是契约编号：E7 永远是第 7 个，加事件只能往表尾加，不会错位。
const nameOf = (index) => {
  if (!Number.isInteger(index) || index < 1 || index > EVENT_NAMES.length) {
    throw new Error(`host-events: unknown event row E${index}`);
  }
  return EVENT_NAMES[index - 1];
};

const E1_HOST_STATE = 1;
const E2_HOST_STOPPING = 2;
const E3_HOST_STOPPED = 3;
const E4_SESSION_OPENING = 4;
const E5_SESSION_OPENED = 5;
const E6_SESSION_CLOSING = 6;
const E7_SESSION_CLOSED = 7;
const E8_SESSION_ERROR = 8;
const E9_SESSION_STATE = 9;
const E10_SESSION_PRESENCE = 10;
const E11_SESSION_RENAMED = 11;
const E12_SESSION_ACTIVE = 12;
const E13_SESSION_UNREAD = 13;
const E15_LOGS_PRUNED = 15;

const RESET_ROW = EVENT_NAMES.indexOf(RESET_EVENT_NAME) + 1;

const HOST_STOPPED_REASONS = Object.freeze(['shutdown', 'shutdown-timeout', 'fatal']);
const PRESENCES = Object.freeze(['online', 'offline', 'ambiguous', 'suspended']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

// 可选字段只为"真有值"时才出现：undefined 键会让壳把"没给"读成"没有"。
const putIf = (target, key, value) => {
  if (value !== undefined) target[key] = value;
  return target;
};

function requireProjection(row, type) {
  if (!isPlainObject(row) || typeof row.id !== 'string' || row.id === '') {
    throw new TypeError(`host-events: ${type} must carry a session projection with a string id`);
  }
  return row;
}

function requireNumber(data, key, type) {
  if (!isFiniteNumber(data[key])) {
    throw new TypeError(`host-events: ${type} requires a finite number data.${key}`);
  }
}
/**
 * 每个事件的 data 形状（§4.5 E1–E15）。
 * 校验放在这里而不是调用点：形状错是编程错误，越早炸越便宜；壳那边只会读到 undefined。
 */
const DATA_SHAPE = Object.freeze({
  [E1_HOST_STATE]: {
    keys: ['host'],
    build(data) {
      if (!isPlainObject(data.host)) throw new TypeError('host-events: host.state requires data.host');
      // §4.5 E1：`sessions` 不附——树只从 sessions.reset 来，避免两条整体替换路径。
      const { sessions: _omitted, ...host } = data.host;
      return { host };
    },
  },
  [E2_HOST_STOPPING]: {
    keys: ['done', 'total', 'failed'],
    build(data) {
      for (const key of ['done', 'total', 'failed']) requireNumber(data, key, nameOf(E2_HOST_STOPPING));
      return { done: data.done, total: data.total, failed: data.failed };
    },
  },
  [E3_HOST_STOPPED]: {
    keys: ['reason'],
    build(data) {
      if (!HOST_STOPPED_REASONS.includes(data.reason)) {
        throw new TypeError(`host-events: host.stopped reason must be one of ${HOST_STOPPED_REASONS.join('/')}`);
      }
      return { reason: data.reason };
    },
  },
  [E4_SESSION_OPENING]: { session: true },
  [E5_SESSION_OPENED]: { session: true },
  [E6_SESSION_CLOSING]: { session: true },
  [E7_SESSION_CLOSED]: {
    keys: ['id', 'state', 'closedAt'],
    build(data) {
      // 这几个事件表达的是"移除 / 指针 / 标志"，可以只带 id（§4.5 规则 5）。
      if (typeof data.id !== 'string' || data.id === '') throw new TypeError('host-events: session.closed requires data.id');
      const closed = { id: data.id, state: 'closed', closedAt: data.closedAt };
      // G3：移除后注册表已查不到这条会话，发布前捕获的 Channel 身份随帧带给
      // `/events` 订阅过滤（只带 channelId 的订阅也能拒绝异 Channel 的 closed 帧）。
      if (typeof data.devSessionId === 'string' && data.devSessionId !== '') closed.devSessionId = data.devSessionId;
      if (typeof data.channelId === 'string' && data.channelId !== '') closed.channelId = data.channelId;
      // debug 等不在串口注册表里的会话关闭后无法再查项目归属；发布前捕获的项目键
      // 供项目级 /events 订阅过滤（global 订阅不受影响）。
      if (typeof data.projectKey === 'string' && data.projectKey !== '') closed.projectKey = data.projectKey;
      return closed;
    },
  },
  [E8_SESSION_ERROR]: {
    session: true,
    build(data) {
      if (!isPlainObject(data.error) || typeof data.error.code !== 'string') {
        throw new TypeError('host-events: session.error requires data.error{code, message}');
      }
      return { session: data.session, error: { code: data.error.code, message: data.error.message } };
    },
  },
  [E9_SESSION_STATE]: {
    session: true,
    build(data) {
      return putIf({ session: data.session }, 'cause', data.cause);
    },
  },
  [E10_SESSION_PRESENCE]: {
    keys: ['id', 'presence'],
    build(data) {
      if (typeof data.id !== 'string' || data.id === '') throw new TypeError('host-events: session.presence requires data.id');
      if (!PRESENCES.includes(data.presence)) {
        throw new TypeError(`host-events: session.presence must be one of ${PRESENCES.join('/')}`);
      }
      // T6/T7 是 open→open 自环，只动 presence；不断言 state，也就没有第二条状态路径。
      return putIf(
        putIf(
          putIf(
            putIf({ id: data.id, presence: data.presence }, 'lastSeen', data.lastSeen),
            'offlineSince',
            data.offlineSince,
          ),
          'reconnectAttempt',
          data.reconnectAttempt,
        ),
        'reason',
        data.reason,
      );
    },
  },
  [E11_SESSION_RENAMED]: {
    session: true,
    build(data) {
      if (typeof data.id !== 'string' || typeof data.name !== 'string') {
        throw new TypeError('host-events: session.renamed requires data.id and data.name');
      }
      return { id: data.id, name: data.name, session: data.session };
    },
  },
  [E12_SESSION_ACTIVE]: {
    keys: ['activeSessionId', 'unreadCleared'],
    build(data) {
      // 与 sessions.activate 的动作返回同名同义（M6）。
      if (!Array.isArray(data.unreadCleared)) throw new TypeError('host-events: session.active requires unreadCleared[]');
      const activeSessionId = data.activeSessionId ?? null;
      if (activeSessionId !== null && typeof activeSessionId !== 'string') {
        throw new TypeError('host-events: session.active activeSessionId must be string or null');
      }
      return { activeSessionId, unreadCleared: [...data.unreadCleared] };
    },
  },
  [E13_SESSION_UNREAD]: {
    keys: ['id', 'unread'],
    build(data) {
      if (typeof data.id !== 'string' || typeof data.unread !== 'boolean') {
        throw new TypeError('host-events: session.unread requires data.id and boolean data.unread');
      }
      return { id: data.id, unread: data.unread };
    },
  },
  [E15_LOGS_PRUNED]: {
    keys: ['projectKey', 'deleted', 'evicted', 'freedBytes', 'errors', 'failed'],
    build(data) {
      for (const key of ['deleted', 'evicted', 'freedBytes']) requireNumber(data, key, nameOf(E15_LOGS_PRUNED));
      if (!Array.isArray(data.errors)) throw new TypeError('host-events: logs.pruned requires data.errors[]');
      // summary 里只有 errors 数组（N12），failed 由长度推出；传进来的 failed 若矛盾以 errors 为准。
      return {
        projectKey: data.projectKey ?? null,
        deleted: data.deleted,
        evicted: data.evicted,
        freedBytes: data.freedBytes,
        errors: [...data.errors],
        failed: data.errors.length,
      };
    },
  },
});

// 事件名 → 行号，供 publish 时校验（未知名字不许凭空发，否则壳会永远等不到它）。
const ROW_OF_NAME = new Map(EVENT_NAMES.map((name, index) => [name, index + 1]));

/**
 * 帧超 256 KiB 时按 §4.5 规则 6 丢掉重的会话投影字段（stats 历史最大宗），绝不拆帧。
 * 先丢最重的、再退到整个 stats，都不够就把 data.session 缩成定位用的骨架——
 * 客户端下一次 sessions.reset 会把整条投影补回来，丢字段比丢帧安全。
 */
function fitFrame(frame) {
  // 按 UTF-8 字节量候选帧本身（不是原始帧）：中文等多字节字符不能按字符数糊弄。
  const fits = (candidate) => Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= EVENT_FRAME_MAX_BYTES;
  if (fits(frame)) return frame;

  const session = frame.data?.session;
  if (isPlainObject(session)) {
    const { stats: _stats, ...rest } = session;
    const withoutStats = { ...frame, data: { ...frame.data, session: rest } };
    if (fits(withoutStats)) return withoutStats;
    const skeleton = {
      ...frame,
      data: { ...frame.data, session: { id: session.id, name: session.name, state: session.state, presence: session.presence } },
    };
    if (fits(skeleton)) return skeleton;
  }
  throw new RangeError(`host-events: ${frame.type} cannot fit ${EVENT_FRAME_MAX_BYTES} bytes`);
}

/**
 * 主机运行期的唯一事件源。
 *
 * `publish` 发一帧，`subscribe` 给出一个订阅者的完整帧序列（首帧 reset + 可选回放）。
 * 重放环保留整帧（含 seq），所以回放出来的与实时发的逐字相同——壳可以无脑覆盖。
 */
export class HostEvents {
  #now;
  #snapshot;
  #seq = 0;
  #ring = []; // 按 seq 升序；只保留"最近 4096 条 且 在 15 分钟窗口内"的帧
  #frames = [];
  /** 实时订阅者（`/events` 每条连接一个）；首帧 reset 走 `subscribe()`，不在这里。 */
  #listeners = new Set();

  /**
   * @param {object} options
   * @param {() => number} [options.now] 主机时钟（测试用假钟走到 15 分钟边界）
   * @param {() => {sessions: object[], projectKey: string|null}} [options.snapshot]
   *        按订阅方 scope 取会话投影列表的读取器；缺省即空机
   */
  constructor({ now = Date.now, snapshot = () => ({ sessions: [], projectKey: null }) } = {}) {
    if (typeof now !== 'function') throw new TypeError('HostEvents now must be a function');
    if (typeof snapshot !== 'function') throw new TypeError('HostEvents snapshot must be a function');
    this.#now = now;
    this.#snapshot = snapshot;
  }

  /** 当前最大 `seq`；空机为 0（§4.5 规则 1）。 */
  get head() {
    return this.#seq;
  }

  /** 环里最小可回放的 `seq`；空环等于 `head`（无一条可补）。 */
  get floor() {
    this.#expire();
    return this.#ring.length === 0 ? this.#seq : this.#ring[0].seq;
  }

  /** 本运行期发过的全部帧（含过期帧），供壳之外的诊断与测试读。 */
  get frames() {
    return this.#frames;
  }

  /**
   * 发一个事件。`data` 形状按 §4.5 E1–E15，`frame` 是已过 256 KiB 上限的那一帧。
   * 形状错直接抛：那是主机自己的编程错误，不是客户端能触发的。
   */
  publish(type, data = {}) {
    const row = ROW_OF_NAME.get(type);
    if (row === undefined) throw new TypeError(`host-events: unknown event ${type}`);
    if (row === RESET_ROW) throw new TypeError('host-events: sessions.reset is produced by subscribe, not publish');
    if (!isPlainObject(data)) throw new TypeError(`host-events: ${type} data must be an object`);

    const shape = DATA_SHAPE[row];
    const payload = shape.session ? requireProjection(data.session, type) : null;
    const shaped = shape.build ? shape.build({ ...data, session: payload }) : { session: payload };

    this.#seq += 1;
    const frame = {
      v: EVENT_FRAME_VERSION,
      seq: this.#seq,
      at: this.#now(),
      type,
      data: shaped,
    };
    const fitted = fitFrame(frame);
    this.#frames.push(fitted);
    // 先入环再剪时间窗口：新帧的 at 就是"现在"，不会被自己的窗口剪掉；
    // 剪完再看条数，两种上限都在同一处生效（§4.5 规则 4，先到者为准）。
    this.#ring.push(fitted);
    this.#expire();
    while (this.#ring.length > EVENT_REPLAY_RING_SIZE) this.#ring.shift();
    // 实时订阅者（`/events` 的每条连接）：首帧 reset 与回放由 `subscribe()` 一次给出，
    // 之后每一帧都从这里推出去。一个订阅者抛错不拖住别的，也不把 publish 变成失败。
    for (const listener of [...this.#listeners]) {
      try {
        listener(fitted);
      } catch {
        // 传输层已经断开之类的错误，由那条连接自己收尾。
      }
    }
    return fitted;
  }

  /**
   * 订阅实时帧（不含首帧 `sessions.reset` 与回放——那两半由 `subscribe()` 一次给出）。
   * 返回取消函数；`/events` 的每条连接在关闭时调用它。
   */
  onFrame(listener) {
    if (typeof listener !== 'function') throw new TypeError('HostEvents onFrame needs a function');
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * 一个订阅者的帧序列（§4.5 规则 2/3）：
   * 首帧恒为 `sessions.reset`；`since ∈ [floor, head]` 再补 `since+1 … head`，
   * 其余（缺省 / 早于环底 / 大于 head）只发 reset，不回放也不猜。
   *
   * `scope` 原样交给 snapshot：reset 是**这个订阅者**的投影，项目级订阅者不许在首帧里
   * 看到别的项目的会话（令牌给的 scope 是唯一授权点，这里不改写）。
   */
  subscribe({ since, scope } = {}) {
    this.#expire();
    const head = this.#seq;
    const snapshot = this.#snapshot(scope) ?? {};
    const { sessions, projectKey, debugSessions } = snapshot;
    const reset = {
      v: EVENT_FRAME_VERSION,
      seq: head,
      at: this.#now(),
      type: RESET_EVENT_NAME,
      data: {
        sessions,
        projectKey: projectKey ?? null,
        // debug 观测列表只在装配方提供（含空数组）时出现；旧快照/桩保持既有三键形状。
        ...Array.isArray(debugSessions) ? { debugSessions } : {},
        head,
      },
    };

    const wanted = typeof since === 'string' && since.trim() !== '' ? Number(since) : since;
    const floor = this.#ring.length === 0 ? head : this.#ring[0].seq;
    const replayed =
      Number.isInteger(wanted) && wanted >= floor && wanted <= head
        ? this.#ring.filter((frame) => frame.seq > wanted)
        : [];

    return [reset, ...replayed];
  }

  // 时间窗口按"环里最老那一条"的 at 算：它不是后台定时器，每次读写前顺手剪一次，
  // 免得 15 分钟这个规则只在有人读的时候才生效。
  #expire() {
    const cutoff = this.#now() - EVENT_REPLAY_WINDOW_MS;
    let dropped = 0;
    while (dropped < this.#ring.length && this.#ring[dropped].at <= cutoff) dropped += 1;
    if (dropped > 0) this.#ring.splice(0, dropped);
  }
}

export default HostEvents;
