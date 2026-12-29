import { SerialSession, SerialSessionError } from './serial-session.js';
import { GLOBAL_SCOPE, requireScope, resolveProjectKey, resolveScope } from './project-scope.js';
import { SerialPortTransport } from './serial-transport.js';
import {
  createPortCatalog,
  isStrongPortIdentity,
  normalizeRequestedIdentity,
  portIdentity,
  portMatchesIdentity,
  resolveUniquePort,
} from './port-catalog.js';
import { SessionRegistry, CHANNEL_ROLE, CHANNEL_ROLES } from './session-registry.js';
import {
  defaultChannelIdOf,
  deriveArchiveId,
  executionHostIdProblem,
  identitySeparationProblem,
  targetDeviceIdProblem,
} from './devsession-contract.js';
import { readSshArchiveView } from './ssh-terminal-archive.js';
import { createHash, randomBytes } from 'node:crypto';
import { normalizeSshOptions } from './ssh-options.js';
import { SshTerminalSession, SshTerminalError } from './ssh-terminal-session.js';
import { Ssh2PtyTransport } from './ssh-pty.js';
import { DATA_BITS_VALUES, SERIAL_KINDS, parseSerialConfigureOptions } from './serial-open-options.js';
import { ChannelArchiveCoordinator } from './channel-archive-coordinator.js';
import { withFlashSuspended } from './flash-window.js';
import {
  channelAxesOf,
  interfacePresenceOf,
} from './session-state.js';
import { DEVICE_WAIT_CODES } from './device-wait.js';
import {
  PhysicalPortLock,
  canonicalPortPath,
  physicalPortResourceKeys,
} from './physical-port-lock.js';

/**
 * Owns every open serial or SSH session for the Host plugin. Sessions are kept
 * in open order. `findSerialSession({ scope })` is the one way to ask "which
 * serial session?"; SSH/debug channels are addressed by id or channelId via
 * `channelDescriptor({ devSessionId, channelId, scope })` (D5 active pointer removed).
 */
import { originForChannel } from './session-origin.js';
import { basename } from 'node:path';
import {
  CARD_OPERATION_LIMIT,
  CARD_OPERATOR_LIMIT,
  PersistentSessionError,
  PersistentSessionStore,
  decodePersistentCursor,
  encodePersistentCursor,
  persistentRoundSummary,
  persistentSerialIdentity,
  persistentSshIdentity,
} from './persistent-session-store.js';

// 已冻结的会话投影（§3.1）。`sessionType` 说的是会话种类，`kind` 说的是芯片形态：
// 同一个扁平对象里两个键并存、互不顶替，所以这张表只按 sessionType 分支。
const SESSION_TYPE_OF_KIND = Object.freeze({
  [CHANNEL_ROLE.SERIAL]: 'serial',
  [CHANNEL_ROLE.SSH]: 'ssh',
  [CHANNEL_ROLE.DEBUG]: 'debug',
});
const MAX_SESSION_NAME_LENGTH = 40;
const MAX_DISCOVERY_IDENTITIES = 128;
const MAX_DISCOVERY_TRANSITIONS = 64;
/**
 * 执行宿主（本机串口 / SSH 主机）与 targetDeviceId（MCU/板卡）分列，绝不互相推导。
 * DevSessionIndex 规定 executionHostId 跨项目不得复用，因此同一物理宿主在不同项目下
 * 生成各自不透明的项目内身份（只取 projectKey 摘要，不把项目键拼进 id）。
 */
const executionHostDigest = (prefix, projectKey, detail = '') => `${prefix}:${
  createHash('sha256').update(`${projectKey}\u0000${detail}`, 'utf8').digest('hex').slice(0, 16)
}`;

/**
 * 串口的逻辑 targetDeviceId：优先采用调用方已确认的 MCU/板卡身份；未显式给出时，
 * 只有强稳定身份可收敛成本项目内不透明 id；纯 COM 路径会话仍未确认（null），
 * 绝不把 COM 号当设备身份。
 */
const serialTargetDeviceIdOf = ({ explicit = undefined, projectKey, stableId = null } = {}) => {
  if (explicit !== undefined) {
    const problem = targetDeviceIdProblem(explicit);
    if (problem !== null) throw new SerialSessionError('session/validation-failed', problem);
    return explicit;
  }
  if (typeof stableId !== 'string' || !isStrongIdentity(stableId)) return null;
  if (targetDeviceIdProblem(stableId) === null) return stableId;
  return `serial-device:${createHash('sha256').update(`${projectKey}\u0000${normalizeRequestedIdentity(stableId)}`, 'utf8').digest('hex').slice(0, 24)}`;
};
/** 暂时性目录枚举失败：与真实身份歧义（device/ambiguous）分开，不自动接管也不误判为多设备。 */
const CATALOG_UNVERIFIED_CODE = 'device/unverified';
// 名字来自调用方与兜底名，进投影前统一去掉 C0/C1 控制字符与 U+007F（§3.1）。
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/g;

/**
 * 落到注册表的存储名：去控制字符 → **trim** → 判空 → 截到 40 字符。
 *
 * 顺序不能换（§3.5「`trim` 后 1–40」）：先截断再 trim 时，首尾空白会先占掉
 * 40 个位置里的若干格，真正的名字被挤掉，而空白本身又留在存储值里。
 *
 * @returns {string | null} null 表示调用方没给名字，主机会补兜底名
 */
function cleanName(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.replace(CONTROL_CHARS, '').trim();
  if (trimmed === '') return null;
  return trimmed.slice(0, MAX_SESSION_NAME_LENGTH);
}

/** `openedBy` 只做一次出口翻译：落盘仍是 `meta.origin` 的 ai/human（§3.8）。 */
function openedByOf(origin) {
  return origin === 'ai' ? 'agent' : 'human';
}

/**
 * 公开投影仍保留 `state`/`presence` 字段给既有壳与 MCP，但值从角色的独立轴取得
 * （Channel.state / interfacePresence），不再经过旧的 5 态+4 presence 合并映射表。
 */
function stateProjectionOf(sessionType, internal) {
  let axes;
  try {
    axes = channelAxesOf(sessionType, internal);
  } catch {
    // 还没连上（内部状态尚未建立）时是 opening；这是投影边界，不是状态源兜底。
    return {
      state: 'opening',
      presence: 'online',
      reachability: 'unknown',
      interfacePresence: 'online',
    };
  }
  return {
    state: axes.state,
    presence: axes.interfacePresence,
    reachability: axes.reachability,
    interfacePresence: axes.interfacePresence,
  };
}

function normalizeSessionMeta({ channel, origin, dshSessionId, projectKey, createdAt, agent } = {}, now = Date.now()) {
  const meta = {};
  if (channel === 'panel' || channel === 'cli' || channel === 'tool') {
    meta.origin = originForChannel(channel);
  } else if (origin === 'ai' || origin === 'human') {
    meta.origin = origin;
  }
  // 来源身份：令牌记录 / 工具调用方提交的 agent 名原样存进注册表，由投影带回界面。
  // 以前这里丢弃了它，所有 agent 开的会话都只能显示成 ai（无法区分 codex / claude / dsh）。
  const agentName = cleanName(agent);
  if (agentName !== null) meta.agent = agentName;
  if (typeof dshSessionId === 'string' && dshSessionId.trim() !== '') meta.dshSessionId = dshSessionId.trim();
  if (typeof projectKey === 'string' && projectKey.trim() !== '') meta.projectKey = projectKey.trim();
  // `openedAt` 只能是登记那一刻的主机时钟（§3.1）：没有调用方给 createdAt 时就地补一次，
  // 不要留给投影用 `now()` 现算——那会让每次 `sessions.list` 报一个不同的"打开时间"。
  meta.createdAt = Number.isFinite(createdAt) ? createdAt : now();
  return meta;
}

/**
 * 共享发现扫描的最小间隔（毫秒）。生产默认 250ms：即使重连退避被配置成 0，
 * 目录枚举也不会被每个会话的每次尝试放大。构造参数 `discoveryScanIntervalMs`
 * 可显式配置（测试用 0 立即扫描）。
 */
export const DEFAULT_DISCOVERY_SCAN_INTERVAL_MS = 250;

function isStrongIdentity(stableId) {
  return isStrongPortIdentity(stableId);
}

function requestedStableIdOf(value) {
  return normalizeRequestedIdentity(value);
}

/** 两个身份值是否同一设备：PnP/COM 按归一后比，序列号保持大小写精确。 */
function sameIdentityValue(left, right) {
  const a = normalizeRequestedIdentity(left);
  const b = normalizeRequestedIdentity(right);
  return a !== null && b !== null && a === b;
}

function normalizedPathOf(value) {
  return canonicalPortPath(value);
}

function identityOf(session) {
  const info = typeof session?.getInfo === 'function' ? session.getInfo() : null;
  return {
    id: info?.id ?? null,
    path: normalizedPathOf(info?.path),
    stableId: isStrongIdentity(info?.stableId) ? info.stableId : null,
    generation: typeof session?.getGeneration === 'function' ? session.getGeneration() : null,
    state: info?.state ?? null,
  };
}

export class SerialLogService {
  #registry = new SessionRegistry();
  /**
   * Turns a caller session id into the project it belongs to. Injected so the
   * record carries a key whichever transport created it: the RPC funnel, the
   * CLI bridge and the agent tools all end up here.
   */
  #callerScope = null;
  #commandGuard = null;
  #nextId = 0;
  #nextSshId = 0;
  #writeQueues = new Map();
  #now;
  #lineListeners = new Set();
  #sessionEndListeners = new Set();
  #sessionPresenceListeners = new Set();
  #sessionOpenedListeners = new Set();
  #sessionGapListeners = new Set();
  #lineCursors = new Map();
  #dropLedgers = new Map();
  #catalogGapActive = false;
  #lineTaps = new Map();
  #presenceTimer = null;
  #presenceChecking = false;
  #presenceScheduler = null;
  // 落盘归档编排（唯一写入源；D2 拆出到 channel-archive-coordinator）。
  #archive = new ChannelArchiveCoordinator();
  // 事件总线（可选）：状态迁移只在真实迁移点发，动作层不补发（§4.5「事件与动作同源」）。
  #events = null;
  /**
   * `closingFor`（§3.4 表尾 / S9）：受理关闭之后、关闭完成之前置位，读口据此报 `closing`。
   * 值记的是"关闭前那一个公开状态"——T11 回滚要回到它，T11b 则固定落到 `error`。
   */
  #closingFor = new Map();
  /** 打开在飞的会话 id（T1 受理 → T2/T3 落地）：读口报 `opening`，不报 `closed`。 */
  #openingFor = new Set();
  /**
   * T11 回滚：关闭失败之后，会话自己会落成 `error`，但契约说的是"回到关闭前状态
   * （`open` 或 `error`）"——所以受理时记下关闭前状态，失败后由它接管读口。
   */
  #rollbackFor = new Map();
  /**
   * 最后已发布的公开投影（唯一维护点是 `#publish`）：presence 去重与「T5/T6/T7
   * 只从 open 出发」的判定都读这一份，不另立第二份状态真相。
   */
  #publishedStates = new Map();
  /**
   * 写动作单飞（§4.1 通则 2）：同一个 `sessionId` 上的 `close`/`retry`/`rename` 同时只跑一个，
   * 重复请求挂到在飞的那次上、共用其结果。键是裸 `sessionId`——跨动作也要互斥，
   * 所以不能按 (项目, 动作) 分开记。
   */
  #inflight = new Map();
  /** 正在改参数的会话 id：与 close/retry 的 #inflight 分开，避免把参数结果混进关闭结果。 */
  #configuring = new Set();
  #discoveryHistory = new Map();
  #scanIntervalMs = DEFAULT_DISCOVERY_SCAN_INTERVAL_MS;
  #scanner = null;
  #disposed = false;
  #openReservations = new Map();
  #openTargets = new Map();
  /** 持久会话存储（Host 唯一维护「项目 + 可信对象」默认会话与主题会话、轮次摘要）。 */
  #persistent;
  /** 运行期 sessionId → 当前连接所属持久会话与轮次（连接建立时固定归属）。 */
  #persistentRoundByRuntime = new Map();
  /** 硬件已关闭但持久封轮落盘失败的待恢复记录：保留映射，close 重试时只补封轮。 */
  #pendingPersistentSeals = new Map();
  /** Debug 运行期观测来源（组合根接线）；仅用于持久卡实时状态叠加，不改变 listSessions 形状。 */
  #debugObservationSource = null;
  /** 物理端口互斥（item195 单一实现见 host/physical-port-lock.js，跨项目/角色共享；组合根可注入同一实例）。 */
  #portLock = new PhysicalPortLock();
  /** 每个物理锁持有者当前的 token/键集合，用于重连迁移换键与确认关闭后精确释放。 */
  #portLockTokens = new Map();
  #ownsPortLock = true;

  constructor({
    physicalPortLock,
    createSession,
    sessionFactory,
    createSshTerminalSession,
    sshTerminalSessionFactory,
    idFactory,
    sshIdFactory,
    transportFactory,
    catalog,
    now,
    registry,
    discoveryScanIntervalMs,
    persistentSessions,
    presenceScheduler,
  } = {}) {
    if (createSession !== undefined && typeof createSession !== 'function') {
      throw new TypeError('createSession must be a function');
    }
    if (sessionFactory !== undefined && typeof sessionFactory !== 'function') {
      throw new TypeError('sessionFactory must be a function');
    }
    if (createSshTerminalSession !== undefined && typeof createSshTerminalSession !== 'function') {
      throw new TypeError('createSshTerminalSession must be a function');
    }
    if (sshTerminalSessionFactory !== undefined && typeof sshTerminalSessionFactory !== 'function') {
      throw new TypeError('sshTerminalSessionFactory must be a function');
    }
    if (idFactory !== undefined && typeof idFactory !== 'function') {
      throw new TypeError('idFactory must be a function');
    }
    if (sshIdFactory !== undefined && typeof sshIdFactory !== 'function') {
      throw new TypeError('sshIdFactory must be a function');
    }
    if (catalog !== undefined && (catalog === null || typeof catalog.list !== 'function')) {
      throw new TypeError('catalog must provide a list function');
    }
    if (registry !== undefined && registry !== null && typeof registry.nameOf !== 'function') {
      throw new TypeError('registry must provide nameOf()');
    }
    if (physicalPortLock !== undefined && (physicalPortLock === null
      || typeof physicalPortLock.acquire !== 'function'
      || typeof physicalPortLock.release !== 'function')) {
      throw new TypeError('physicalPortLock must provide acquire()/release()');
    }
    this.#ownsPortLock = physicalPortLock === undefined;
    this.#portLock = physicalPortLock ?? new PhysicalPortLock();

    this.catalog = catalog ?? null;
    this.createSession = createSession ?? sessionFactory ?? ((options) => new SerialSession({
      ...options,
      transportFactory: transportFactory ?? ((transportOptions) => new SerialPortTransport(transportOptions)),
    }));
    this.createSshTerminalSession = createSshTerminalSession
      ?? sshTerminalSessionFactory
      ?? ((options) => new SshTerminalSession({
        ...options,
        transportFactory: options.transportFactory
          ?? ((transportOptions) => new Ssh2PtyTransport(transportOptions)),
      }));
    this.idFactory = idFactory ?? (() => `serial-log-${++this.#nextId}`);
    this.sshIdFactory = sshIdFactory ?? (() => `ssh-${++this.#nextSshId}`);
    this.#now = typeof now === 'function' ? now : Date.now;
    if (persistentSessions !== undefined && persistentSessions !== null) {
      if (typeof persistentSessions.openRound !== 'function'
        || typeof persistentSessions.resolveOpenSession !== 'function'
        || typeof persistentSessions.list !== 'function') {
        throw new TypeError('persistentSessions must provide persistent session store methods');
      }
      this.#persistent = persistentSessions;
    } else {
      this.#persistent = new PersistentSessionStore({ filePath: null, now: this.#now });
    }
    if (discoveryScanIntervalMs !== undefined) {
      if (!Number.isInteger(discoveryScanIntervalMs) || discoveryScanIntervalMs < 0) {
        throw new TypeError('discoveryScanIntervalMs must be a non-negative integer');
      }
      this.#scanIntervalMs = discoveryScanIntervalMs;
    }
    if (presenceScheduler !== undefined && presenceScheduler !== null) {
      if (typeof presenceScheduler !== 'object'
        || typeof presenceScheduler.setInterval !== 'function'
        || typeof presenceScheduler.clearInterval !== 'function') {
        throw new TypeError('presenceScheduler must provide setInterval and clearInterval');
      }
      this.#presenceScheduler = presenceScheduler;
    }
    // 装配时注入同一个注册表：名字与兜底序号都要与 ID 分配看见同一份登记（§8.1 v4-B）。
    if (registry !== undefined && registry !== null) this.#registry = registry;
    // 扫描缓存/节流/严格新鲜度只有 `host/port-catalog.js` 一处实现：组合根注入的
    // 生产目录直接提供 list/discover/verify；测试/旧调用只给 list 时由这里包同一实现。
    this.#scanner = createPortCatalog({
      list: async () => (this.catalog !== null && typeof this.catalog?.list === 'function'
        ? this.catalog.list()
        : []),
      minIntervalMs: this.#scanIntervalMs,
    });
  }

  /**
   * 共享发现扫描的唯一入口：所有会话、按需查询与身份复核共用同一套扫描缓存。
   *
   * `fresh: true` 要求看到「这一轮之后」的目录（打开/重连身份解析）：若距上一轮
   * 不足最小间隔，调用方一起等下一轮（合并扫描），而不是各自触发一次枚举。
   * `strict: true` 用于烧录执行前检查：必须是在该检查点之后启动且成功的扫描；
   * 错误、取消（dispose）或过旧结果一律拒绝，绝不返回缓存或调用前已在进行的扫描。
   */
  async #discover({ fresh = false, strict = false } = {}) {
    if (this.#disposed || this.catalog === null) {
      if (strict || fresh) {
        const error = new Error('serial service has been disposed');
        error.name = 'AbortError';
        error.code = 'catalog/disposed';
        throw error;
      }
      return [];
    }
    let ports;
    if (strict) {
      if (typeof this.catalog.verify === 'function') ports = await this.catalog.verify();
      else if (typeof this.catalog.discover === 'function') ports = await this.catalog.discover();
      else ports = await this.#scanner.verify();
    } else if (fresh) {
      if (typeof this.catalog.discover === 'function') ports = await this.catalog.discover();
      else ports = await this.#scanner.discover();
    } else if (typeof this.catalog.discover === 'function' && typeof this.catalog.list === 'function') {
      ports = await this.catalog.list();
    } else {
      ports = await this.#scanner.list();
    }
    if (!Array.isArray(ports)) return [];
    // 目录枚举缺口的唯一闭合条件：下一次成功扫描（与任意行到达无关）。
    this.#clearCatalogGap();
    this.#notePortObservation(ports);
    return ports;
  }

  /**
   * 只给串口会话用：收到一条会话记录要记哪个项目。
   *
   * SSH 不再从这里推导作用域——连接装配模块把解析结果里的 scope 一起带下来。
   */
  setCallerScopeResolver(resolve) {
    this.#callerScope = typeof resolve === 'function' ? resolve : null;
  }

  /** Attach the agent-command guard used by every new SSH terminal session. */
  setCommandGuard(guard) {
    this.#commandGuard = guard !== null && typeof guard === 'object' && typeof guard.inspect === 'function'
      ? guard
      : null;
  }

  /**
   * 挂上日志归档。归档模块管文件格式与保留期，服务只管「会话开/关时叫它」。
   *
   * @param {object | null} archive
   */
  setLogArchive(archive) {
    this.#archive.setArchive(archive);
  }

  /** 落盘归档（未挂时是 null）；RPC 的 prune/read 直接用它。 */
  get logArchive() {
    return this.#archive.archive;
  }

  /**
   * 事件总线（`host/host-events.js` 的 `HostEvents`，由组合根注入）。
   *
   * **事件与动作同源**（§4.5 末段）：T1/T2/T3/T10 由**服务**在真实迁移点发出，动作层不许
   * 自己补发——一次内部重连（`connected→reconnecting→connected`）不经过任何动作，只有挂在
   * 服务上才发得出来。发事件是通知，不是结果：总线缺席就静默跳过。
   *
   * @param {{ publish: Function } | null} events
   */
  setEvents(events) {
    this.#events = events !== null && typeof events === 'object' && typeof events.publish === 'function' ? events : null;
  }

  /** 投影的单条出口（`listSessions` 的同一条路），事件只带这一份形状，不另拼。 */
  #projectionOf(sessionId) {
    return this.listSessions({ scope: GLOBAL_SCOPE }).find((entry) => entry.id === sessionId) ?? null;
  }

  /**
   * 发一条迁移事件。形状错（缺 session 等）是总线自己的编程错误，这里吞掉——
   * 一条事件画不出来，不该让已经打开的端口 / 已经关掉的会话跟着失败。
   */
  #publish(type, data) {
    if (this.#events !== null) {
      try {
        this.#events.publish(type, data);
      } catch {
        // 见上：通知失败不回滚已经发生的状态迁移。
        return;
      }
    }
    // 最后已发布投影（唯一闸口）：总线收下（或未装配总线）都更新，记录才与壳看到的一致。
    // `session.presence` 的 data 没有 session（E10），只动 presence；`session.closed`
    // 表达移除，删掉记录；其余带整条投影的事件（opening/opened/closing/error/state/
    // renamed）都从 `data.session` 取同一份状态。
    if (type === 'session.closed') {
      this.#publishedStates.delete(data?.id);
    } else if (type === 'session.presence') {
      const published = this.#publishedStates.get(data?.id);
      if (published !== undefined) published.presence = data.presence;
    } else if (typeof data?.session?.id === 'string') {
      this.#publishedStates.set(data.session.id, {
        state: data.session.state,
        presence: data.session.presence,
      });
    }
  }

  /**
   * 一个会话当前的公开状态与 presence。**`closingFor` 在这里生效**（§3.4 表尾）：
   * 置位期间状态一律是 `closing`，presence 保持原样（"关闭中"不改设备在线与否）。
   *
   * 状态是会话自己的（`getState()` 的内部状态过 §3.4 表），不是动作层拼出来的——
   * 所以 `sessions.get`、`sessions.list`、`rename` 的拒因读到的都是同一个值。
   */
  #stateFieldsOf(sessionId, sessionType, internal) {
    if (this.#closingFor.has(sessionId)) {
      return { ...stateProjectionOf(sessionType, internal), state: 'closing' };
    }
    // §4.2 T11：关闭失败后回到关闭前那一个公开状态（会话对象自己已经成了 `error`，
    // 但契约要的是回滚，不是"顺带把设备状态也算进去"）。
    const rolledBack = this.#rollbackFor.get(sessionId);
    if (rolledBack !== undefined) {
      return { ...stateProjectionOf(sessionType, internal), state: rolledBack };
    }
    // §4.2 T1：受理之后、`session.open()` 真的开始之前，会话的内部状态还是 `disconnected`，
    // 过 §3.4 表会得到 **`closed`（终态）**——读口就会说"这条已经关了"。所以打开在飞期间
    // 直接报 `opening`，不让"还没开始连"被读成"已经关掉"。
    if (this.#openingFor.has(sessionId)) {
      return {
        ...stateProjectionOf(sessionType, internal),
        state: 'opening',
        presence: 'online',
        reachability: 'unknown',
        interfacePresence: 'online',
      };
    }
    return stateProjectionOf(sessionType, internal);
  }

  /** 一个会话的内部状态（`getState()`）；拿不到就是 `null`。 */
  #internalStateOf(session) {
    return typeof session?.getState === 'function' ? session.getState() : null;
  }

  /**
   * 串口会话的内部状态帧 → T5/T6/T7 的事件（§4.5 末段「事件与动作同源」）。
   *
   * 只接**最后已发布公开状态是 `open`** 的迁移：`opening→*`、`closing→*` 由
   * `#announce*`/关闭路径显式发，这里再发一遍就是第二条事件路径。presence 相同即跳过——
   * 重连循环会重复报同一个 presence，壳只该收到一次变化。
   */
  /** 归档元数据的 generation 必须跟随通道权威代次；否则同一会话重连后的新 ref 会被旧代次误拒。 */
  #syncArchiveGeneration(sessionId, generation) {
    const writer = typeof this.#archive?.writerOf === 'function' ? this.#archive.writerOf(sessionId) : null;
    if (writer === null || writer === undefined || typeof writer.updateMeta !== 'function') return;
    try {
      const pending = writer.updateMeta({ generation });
      if (pending !== null && typeof pending?.catch === 'function') pending.catch(() => {});
    } catch {
      // 元数据补写失败不改写会话/generation 主流程。
    }
  }

  /** 操作者标注：来自已验证的 channel/origin/agent（人类窗口、Agent 工具都各留一笔）。 */
  #persistentOperator({ origin, channel, agent, clientId = null } = {}) {
    const actor = origin === 'ai' || origin === 'agent'
      ? 'agent'
      : (origin === 'human' ? 'human' : (originForChannel(channel) === 'ai' ? 'agent' : 'human'));
    return {
      actor,
      kind: typeof channel === 'string' && channel !== '' ? channel : (actor === 'agent' ? 'tool' : 'panel'),
      agent: cleanName(agent) ?? null,
      clientId,
    };
  }

  #persistentArchiveOf(writer, { sessionId, channelId }) {
    if (writer === null || writer === undefined) return null;
    const directoryName = typeof writer.directory === 'string' && writer.directory !== ''
      ? basename(writer.directory)
      : null;
    return {
      sessionId,
      channelId,
      archiveId: typeof writer.archiveId === 'string' && writer.archiveId !== '' ? writer.archiveId : null,
      directoryName,
    };
  }

  /** 新连接建立后固定归属：记录一轮新的活跃连接轮次并记住 runtime → 归属映射。 */
  #recordPersistentOpen({
    runtimeSessionId, projectKey, identity, topicSessionId = null, role,
    targetDeviceId = null, executionHostId = null, channelId = null, archive = null,
    display = {}, operator = null, dshSessionId = null, generation = 0,
  }) {
    let result;
    try {
      result = this.#persistent.openRound({
        projectKey,
        objectKey: identity?.objectKey ?? null,
        topicSessionId,
        identityKind: identity?.identityKind ?? 'serial-stable',
        identityTrusted: identity?.identityTrusted !== false,
        role,
        targetDeviceId,
        executionHostId,
        runtimeSessionId,
        channelId,
        archive,
        display,
        operator,
        dshSessionId,
        generation,
        // 每次真实连接建立都是一次独立调用；显式随机操作标识避免 Host 重启复用 runtime id 时误去重。
        operationKey: `serial-open-${randomBytes(16).toString('hex')}`,
        at: this.#now(),
      });
    } catch (error) {
      if (error instanceof PersistentSessionError) {
        const degraded = error.details?.degraded === true;
        throw new SerialSessionError('session/validation-failed', error.message, {
          reason: error.code,
          ...degraded ? { degraded: true, storageReason: error.details.reason ?? null } : {},
          details: error.details,
        });
      }
      throw error;
    }
    this.#persistentRoundByRuntime.set(runtimeSessionId, {
      roundId: result.roundId,
      devSessionId: result.devSessionId,
      projectKey: result.session?.projectKey ?? projectKey ?? null,
      generation: Number.isInteger(result.round?.generation)
        ? result.round.generation
        : (Number.isInteger(generation) ? generation : 0),
    });
    return result;
  }

  /** 公开 sessions.close / 上层诊断用：按可信作用域返回待补封轮描述（跨项目与不存在同形）。 */
  pendingPersistentCloseOf(devSessionId, { scope } = {}) {
    const resolved = requireScope(scope);
    if (typeof devSessionId !== 'string' || devSessionId === '') return null;
    const pending = this.#pendingPersistentSeals.get(devSessionId);
    if (pending === undefined || !this.#scopeAllowsPendingProject(resolved, pending)) return null;
    return Object.freeze({
      runtimeSessionId: pending.runtimeSessionId,
      projectKey: pending.projectKey,
      devSessionId: pending.devSessionId,
      roundId: pending.roundId,
      generation: pending.generation,
      requestedAt: pending.at,
    });
  }

  /** 持久存储降级状态（供上层感知）；不可用时返回明确的 unavailable 状态。 */
  persistentStorageStatus() {
    if (this.#persistent !== null && typeof this.#persistent?.getStatus === 'function') {
      return this.#persistent.getStatus();
    }
    return Object.freeze({
      status: 'unavailable',
      degraded: false,
      writable: false,
      reason: 'persistent-status-unavailable',
      message: null,
      sequence: null,
      journalTailUncommitted: false,
    });
  }

  #scopeAllowsPendingProject(scope, pending) {
    if (pending === null || typeof pending !== 'object') return false;
    if (typeof pending.projectKey !== 'string' || pending.projectKey.trim() === '') return false;
    if (scope !== null && typeof scope === 'object' && scope.level === 'global') return true;
    return scope !== null && typeof scope === 'object'
      && scope.level === 'project' && scope.projectKey === pending.projectKey;
  }

  /**
   * 复用已有运行期会话时校验跨主题物理资源互斥并标注操作者：
   *  - 已有连接归属固定，显式指定别的主题 → already-active；
   *  - 无主题新连接只能续默认会话，不能并到命名主题的连接上 → already-active；
   *  - 归属一致才 attach（复用事件，不新增轮次）。
   */
  #settleSerialPersistentReuse({ session, topicSessionId = null, operator = null, projectKey = null }) {
    const runtimeId = identityOf(session).id;
    const mapping = this.#persistentRoundByRuntime.get(runtimeId);
    if (mapping === undefined) return;
    const owner = this.#persistent.getSummary(mapping.devSessionId, { scope: GLOBAL_SCOPE });
    if (owner === null) return;
    if (projectKey !== null && owner.projectKey !== projectKey) return;
    if (topicSessionId !== null) {
      if (mapping.devSessionId !== topicSessionId) {
        throw new SerialSessionError(
          'session/already-active',
          `串口设备正被持久主题会话 ${mapping.devSessionId} 占用，不能跨主题并行打开`,
          { reason: 'persistent-topic-conflict', sessionId: runtimeId, topicSessionId, ownerDevSessionId: mapping.devSessionId },
        );
      }
    } else if (owner.isDefault !== true) {
      throw new SerialSessionError(
        'session/already-active',
        `串口设备正被命名主题会话 ${mapping.devSessionId} 占用；无主题新连接只续默认会话，不能跨主题并行打开`,
        { reason: 'persistent-topic-conflict', sessionId: runtimeId, ownerDevSessionId: mapping.devSessionId },
      );
    }
    this.#persistent.attachRound({
      devSessionId: mapping.devSessionId,
      runtimeSessionId: runtimeId,
      actor: operator?.actor,
      agent: operator?.agent,
      kind: operator?.kind,
      clientId: operator?.clientId,
      eventKind: 'reused',
      actionName: 'open-reused',
      at: this.#now(),
    });
  }

  #sealPersistentRound(runtimeSessionId, {
    actor,
    agent,
    kind,
    clientId,
    at,
    reason = 'closed',
    fallbackMeta = null,
    target = null,
    expectedGeneration = undefined,
  } = {}) {
    const mapping = this.#persistentRoundByRuntime.get(runtimeSessionId);
    const identity = target ?? (mapping === undefined
      ? null
      : {
        runtimeSessionId,
        projectKey: mapping.projectKey ?? fallbackMeta?.projectKey ?? null,
        devSessionId: mapping.devSessionId,
        roundId: mapping.roundId,
        generation: mapping.generation,
      });
    if (identity === null) return null;
    const fallbackActor = fallbackMeta?.origin === 'ai' ? 'agent' : 'human';
    const resolvedActor = actor === 'agent' || actor === 'human' ? actor : fallbackActor;
    let result;
    try {
      result = this.#persistent.endRound({
        devSessionId: identity.devSessionId,
        roundId: identity.roundId,
        runtimeSessionId,
        // 补封轮必须钉住原连接代次；迟到/重开后的新轮代次若已推进会被 store 拒绝。
        ...Number.isInteger(expectedGeneration)
          ? { expectedGeneration }
          : {},
        actor: resolvedActor,
        agent: agent ?? fallbackMeta?.agent ?? null,
        kind: kind ?? (resolvedActor === 'agent' ? 'tool' : 'panel'),
        clientId: clientId ?? null,
        reason,
        at,
      });
    } catch (error) {
      // 落盘失败：保留 runtime → 轮次映射与待办，等公开 close 重试补封轮，绝不丢归属。
      throw error;
    }
    const pending = this.#pendingPersistentSeals.get(runtimeSessionId);
    const mappingMatches = mapping !== undefined
      && mapping.roundId === identity.roundId
      && mapping.devSessionId === identity.devSessionId;
    if (result?.ok === true) {
      if (mappingMatches) this.#persistentRoundByRuntime.delete(runtimeSessionId);
      if (pending !== undefined
        && pending.roundId === identity.roundId
        && pending.devSessionId === identity.devSessionId) {
        this.#pendingPersistentSeals.delete(runtimeSessionId);
      }
    } else if (pending === undefined && (result?.reason === 'not-active' || result?.reason === 'not-found')) {
      if (mappingMatches) this.#persistentRoundByRuntime.delete(runtimeSessionId);
    }
    return result;
  }

  #wrapPersistentCloseError(error) {
    if (error instanceof SerialSessionError) return error;
    const reason = error instanceof PersistentSessionError ? error.code : 'session/persistent-save-failed';
    const degraded = error instanceof PersistentSessionError && error.details?.degraded === true;
    return new SerialSessionError(
      'session/close-failed',
      degraded
        ? '硬件已关闭并完成收尾，但持久会话存储已降级；原件已保留，修复存储后重启并重试 close'
        : '硬件已关闭并完成收尾，但持久轮次摘要写入失败；可调用 close 重试封轮',
      {
        reason,
        cause: error instanceof Error ? error.message : String(error),
        ...degraded ? { degraded: true, storageReason: error.details?.reason ?? null } : {},
      },
    );
  }

  #retryPendingPersistentSeal(sessionId, pending) {
    if (pending === undefined) return false;
    try {
      const result = this.#sealPersistentRound(sessionId, {
        ...pending.closeMeta,
        at: pending.at,
        reason: 'closed',
        fallbackMeta: pending.fallbackMeta ?? null,
        target: {
          runtimeSessionId: sessionId,
          projectKey: pending.projectKey,
          devSessionId: pending.devSessionId,
          roundId: pending.roundId,
          generation: pending.generation,
        },
        expectedGeneration: pending.generation,
      });
      if (result?.ok === true) {
        // 只有持久封轮成功才清待办；失败/not-active 均保留待办，绝不伪造完成。
        this.#pendingPersistentSeals.delete(sessionId);
        return true;
      }
      return false;
    } catch (error) {
      throw this.#wrapPersistentCloseError(error);
    }
  }

  #onPersistentRuntimeState(runtimeSessionId, frame) {
    const mapping = this.#persistentRoundByRuntime.get(runtimeSessionId);
    if (mapping === undefined) return;
    if (typeof frame?.state !== 'string' || frame.state === '') return;
    try {
      const result = this.#persistent.onRuntimeState({
        runtimeSessionId,
        roundId: mapping.roundId,
        state: frame.state,
        generation: frame.generation,
        at: this.#now(),
        detail: frame.code ?? null,
      });
      if (result?.accepted === true && Number.isInteger(result.generation)) {
        const current = this.#persistentRoundByRuntime.get(runtimeSessionId);
        if (current !== undefined && current.roundId === mapping.roundId) {
          current.generation = result.generation;
        }
      }
    } catch {
      // 持久摘要记账失败不阻断会话状态主流程。
    }
  }

  #onSessionState(sessionId, frame) {
    // 丢弃旧代次迟到帧：以注册表/Channel 已建立的代次为准，绝不拿会话对象的 live 代次
    // 自比（同步帧里两者恒等等于没有守卫）。
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    const currentGeneration = entry === null ? null : entry.generation;
    if (Number.isInteger(frame.generation) && Number.isInteger(currentGeneration)
      && frame.generation < currentGeneration) return;
    // Channel 独立 generation：状态迁移点把真实代次同步进注册表/DevSessionIndex。
    // 打开期间（connecting 帧先于 announceOpened）也要同步，否则 open 窗口内的日志行
    // 会被误判为未来代次；事件发布仍只从已发布 open/suspended 出发。
    if (Number.isInteger(frame.generation) && entry !== null && frame.generation >= entry.generation) {
      this.#registry.advanceChannelGeneration(sessionId, frame.generation, { scope: GLOBAL_SCOPE });
      // 只有在线/连接态帧推进的权威代次才写回归档 meta；关闭/离线迁移的代次不应把
      // 关闭前已落盘证据的 generation 判成过期。
      if (frame.state === 'connected') {
        this.#syncArchiveGeneration(sessionId, frame.generation);
      }
      // 持久轮次：掉线/重连留在同一轮并推进 generation；关闭路径中的帧不记（由 endRound 封轮）。
      if (!this.#closingFor.has(sessionId)) {
        this.#onPersistentRuntimeState(sessionId, frame);
      }
    }
    const published = this.#publishedStates.get(sessionId);
    if (published === undefined || (published.state !== 'open' && published.state !== 'suspended')) return;
    // 实际重连/迁移到新路径后按已连接帧的 path 再次核对锁键（作为未经过
    // resolvePort 换键路径的兜底）。换键冲突意味着物理占用状态无法确认，隔离保留。
    if (frame.state === 'connected' && typeof frame.path === 'string') {
      if (!this.#handleConnectedPortPath(sessionId, frame.path, entry?.session ?? null, frame.generation)) {
        this.#quarantinePortLock(sessionId);
      }
    }
    // 公开投影走与读口同一张表：`openingFor/closingFor/rollbackFor` 的覆盖自然生效。
    const next = this.#stateFieldsOf(sessionId, SESSION_TYPE_OF_KIND[CHANNEL_ROLE.SERIAL], frame.state);
    if (next.state === 'open' || next.state === 'suspended') {
      if (next.presence === published.presence) return;
      const data = { id: sessionId, presence: next.presence };
      if (frame.code !== undefined) data.reason = frame.code;
      for (const key of ['lastSeen', 'offlineSince', 'reconnectAttempt']) {
        if (frame[key] !== undefined) data[key] = frame[key];
      }
      this.#publish('session.presence', data);
      this.#emitSessionPresence(sessionId, next.presence, data.reason, { at: this.#now(), lossCause: frame.lossCause });
      return;
    }
    // T5（设备消失/写失败）：会话已落成 `error`，投影此刻就是 error。
    if (next.state === 'error' && frame.state === 'error') {
      const projection = this.#projectionOf(sessionId);
      if (projection === null) return;
      const code = frame.code ?? 'device/offline';
      this.#publish('session.error', {
        session: projection,
        error: { code, message: frame.message ?? code },
      });
      this.#emitSessionPresence(sessionId, 'offline', code, { at: this.#now(), lossCause: frame.lossCause });
    }
  }

  /** 一个会话当前对外的公开状态；不在注册表里就是 `null`（与"没有这条"同义）。 */
  #projectedStateOf(sessionId) {
    return this.#projectionOf(sessionId)?.state ?? null;
  }

  /**
   * 写动作单飞（§4.1 通则 2）：同一 `sessionId` 上并发到达的第二次**直接加入**在飞的那次，
   * 共用同一个 Promise、同一个结果——不叠副作用，也不叠加速度。
   *
   * 键是裸 `sessionId`：`close`/`retry`/`rename` 必须**跨动作**互斥（评审 B2 的实证：
   * 两套各自单飞时，close 在飞期间来的 retry 会把 `session.close()` 跑两次）。
   */
  #once(sessionId, run) {
    const joined = this.#inflight.get(sessionId);
    if (joined !== undefined) return joined;
    let flight;
    try {
      flight = Promise.resolve(run());
    } catch (error) {
      flight = Promise.reject(error);
    }
    const settled = flight.finally(() => {
      if (this.#inflight.get(sessionId) === settled) this.#inflight.delete(sessionId);
    });
    this.#inflight.set(sessionId, settled);
    return settled;
  }

  /** 这条会话上是否有在飞的写动作（close/retry/rename 之一）。 */
  isWriting(sessionId) {
    return this.#inflight.has(sessionId);
  }

  /** 当前处于 `closing`（已受理关闭、尚未完成）的会话 id；读口与测试共用同一份事实。 */
  get closingSessionIds() {
    return [...this.#closingFor.keys()];
  }

  /**
   * T1：打开**受理**即进 `opening`（§4.2：id 此时已分配、`openedAt` 已定）。
   *
   * 这条必须在 `session.open()` **之前**发：慢开 15s 期间壳要有"打开中"那一行；
   * 打开失败时 T1 → T3 → E7 收尾也成对。之前放在打开成功之后，等于"opening 只在已打开时才发"。
   */
  #announceOpening(sessionId) {
    // 重新进 `opening` = 又发生了一次真实迁移，T11 的回滚标记就此失效。
    this.#rollbackFor.delete(sessionId);
    this.#openingFor.add(sessionId);
    const projection = this.#projectionOf(sessionId);
    if (projection === null) return;
    // `presence` 用"还没连上"的那一档（§3.4 `connecting` → `opening`/`online` 之前）。
    // 会话此刻的内部状态可能是 `disconnected`（刚建出来），过表会得到 `closed`——
    // 那是**终态**，拿来当"打开中"就是给壳发了一条"它已经关掉了"。
    this.#publish('session.opening', { session: { ...projection, state: 'opening', presence: 'online' } });
  }

  /** T2：连上之后进 `open`（`presence: online`）。 */
  #announceOpened(sessionId) {
    // T2 落地：打开不再在飞，读口回到会话自己的内部状态（此时是 `connected` → `open`）。
    this.#openingFor.delete(sessionId);
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    const observedGeneration = entry === null ? null
      : (typeof entry.session?.getGeneration === 'function'
        ? entry.session.getGeneration()
        : (Number.isInteger(entry.session?.getInfo?.()?.generation) ? entry.session.getInfo().generation : null));
    if (entry !== null) {
      const targetGeneration = Number.isInteger(observedGeneration) && observedGeneration >= entry.generation
        ? observedGeneration
        : entry.generation;
      this.#registry.advanceChannelGeneration(sessionId, targetGeneration, { scope: GLOBAL_SCOPE, state: 'active' });
      if (targetGeneration !== entry.generation) this.#syncArchiveGeneration(sessionId, targetGeneration);
    }
    const projection = this.#projectionOf(sessionId);
    if (projection === null || projection.state !== 'open') return;
    this.#publish('session.opened', { session: projection });
    this.#emitSessionOpened(sessionId, projection);
  }

  /**
   * T3 / T11b：进 `error` 并发 `session.error{code,message}`。
   *
   * 两处共用一个函数是因为**事件形状相同**；区别只在调用点（打开失败 vs 关闭失败）
   * 和错误码（调用方给），不另抄一份 builder。
   */
  #announceError(sessionId, error, fallbackCode = 'session/open-failed') {
    // 打开不再在飞：读口要报会话自己的 `error`，不是 `opening`。
    this.#openingFor.delete(sessionId);
    const projection = this.#projectionOf(sessionId);
    if (projection === null) return;
    const code = typeof error?.code === 'string' && error.code !== '' ? error.code : fallbackCode;
    const message = typeof error?.message === 'string' && error.message !== '' ? error.message : code;
    this.#publish('session.error', { session: { ...projection, state: 'error' }, error: { code, message } });
  }

  /**
   * T4 / T8 / T8b：受理关闭，置 `closingFor` 并进 `closing`。
   *
   * 起点可以是 `opening`（T4）、`open`（T8）或 `error`（T8b）——三条边都在 §4.2 的合法边表里，
   * 判据交给 `checkTransition`，服务不自己列状态名。返回关闭前的公开状态（T11 回滚要用）。
   *
   * @returns {'opening'|'open'|'error'|null} 关闭前状态；`null` 表示这条不能关
   */
  #beginClosing(sessionId) {
    const projection = this.#projectionOf(sessionId);
    if (projection === null) return null;
    const from = projection.state === 'closing' ? (this.#closingFor.get(sessionId) ?? null) : projection.state;
    if (from === null) return null;
    // 已经在 `closing` 的再受理一次不是新迁移（自环），保持同一个"关闭前状态"。
    if (this.#closingFor.has(sessionId)) return from;
    this.#closingFor.set(sessionId, from);
    const lifecycleEntry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    if (lifecycleEntry !== null) {
      this.#registry.advanceChannelGeneration(sessionId, lifecycleEntry.generation, {
        scope: GLOBAL_SCOPE,
        state: 'closing',
      });
    }
    const closing = this.#projectionOf(sessionId);
    if (closing !== null) this.#publish('session.closing', { session: closing });
    return from;
  }

  /** 关闭结束后清掉 `closingFor`（成功移除与失败回滚都要走它）。 */
  #endClosing(sessionId) {
    this.#closingFor.delete(sessionId);
  }

  /** 当前打开着写入器的会话 id：清理时绝不删。 */
  listOpenSessionIds() {
    return this.#registry.entries({ scope: GLOBAL_SCOPE }).map((entry) => entry.id);
  }

  /** The project to record for a session, or undefined when it cannot be known. */
  #projectKeyOf(projectKey, dshSessionId) {
    if (typeof projectKey === 'string' && projectKey.trim() !== '') return projectKey.trim();
    if (this.#callerScope === null) return projectKey;
    const derived = this.#callerScope(dshSessionId);
    return typeof derived === 'string' && derived !== '' ? derived : projectKey;
  }

  /**
   * SSH 会话登记用的作用域：装配模块已经把解析结果里的 scope 带下来了，这里只补
   * 一个描述符，**不再**从 dshSessionId 重新推导——那正是档案与会话分落两个项目的
   * 原因。两样都没给就返回 null：记录里不写项目，读的时候按默认项目处理。
   */
  #sshScopeOf(options) {
    const scope = options.scope;
    if (scope !== null && typeof scope === 'object' && typeof scope.projectKey === 'string') return scope;
    if (typeof options.projectKey === 'string' && options.projectKey.trim() !== '') {
      return resolveScope({ projectKey: options.projectKey, dshSessionId: options.dshSessionId });
    }
    return null;
  }

  /**
   * 会话名字的唯一出口：注册表里有就用注册表的值，没有就补 §3.5 的
   * `${endpointBase} #${n}` 并经 `setName` 存下。投影只读这里，不现拼兜底名，
   * 所以同一会话每次列出的名字都一致，`main` 的 `${user}@${host} · ${id}` 不再出现。
   */
  #nameOf(id, sessionType, endpointBase) {
    const stored = this.#registry.nameOf(id);
    if (typeof stored === 'string' && stored.trim() !== '') return stored;
    return this.#assignFallbackName(id, sessionType, endpointBase);
  }

  /** 发兜底名并存下。打开时补一次（§3.5），投影时兜底一次（读旧档案/外部登记）。 */
  #assignFallbackName(id, sessionType, endpointBase) {
    const fallback = this.#registry.nextFallbackName(sessionType, endpointBase);
    this.#registry.setName(id, fallback);
    return fallback;
  }

  /**
   * Describe every open session in the caller's scope, in open order.
   *
   * 两类条目在这里走**同一条**投影出口（契约 §3.1）：11 个冻结字段先由
   * `#projectSession` 合成一次，再并上各自的端点字段。端点只写一次，不复制两份投影。
   *
   * @param {{ scope: { level: string, projectKey: string } }} options
   * @returns {Array<object>}
   */
  listSessions({ scope } = {}) {
    const sessions = [];
    for (const entry of this.#registry.entries({ scope: requireScope(scope) })) {
      const { role: sessionKind, session, meta } = entry;
      const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
      const state = typeof session?.getState === 'function' ? session.getState() : null;
      const sessionType = SESSION_TYPE_OF_KIND[sessionKind] ?? 'serial';
      const endpointFields = sessionType === 'ssh'
        ? this.#sshEndpointFields(info)
        : (sessionType === 'debug' ? this.#debugEndpointFields(info) : this.#serialEndpointFields(info));
      // transport 保留原字段：壳按它分流条目，端与 11 个冻结字段是两套词。
      if (sessionType === 'ssh') endpointFields.transport = 'ssh';
      const { endpointBase, ...endpoint } = endpointFields;
      sessions.push({
        ...this.#projectSession({ sessionType, info, meta, state, endpointBase, entry }),
        ...endpoint,
      });
    }
    return sessions;
  }

  /* ─────────────────────────── 持久会话卡与轮次（明窗） ─────────────────────────── */

  /** 持久卡投影：摘要来自持久存储，实时状态从运行期会话表叠加；离线/关闭卡不删除。 */
  #buildPersistentCard(session, liveById, objectTopicCount = undefined) {
    const latest = session.latest ?? null;
    const activeRounds = Array.isArray(session.activeRounds) ? session.activeRounds : [];
    const runIds = Array.isArray(session.runIds) ? session.runIds : [];
    const gaps = Array.isArray(session.gaps) ? session.gaps : [];
    const roundCount = Number.isInteger(session.roundCount) ? session.roundCount : runIds.length;
    const allLiveRounds = activeRounds
      .map((round) => ({ round, row: liveById.get(round.runtimeSessionId) ?? null }))
      .filter((entry) => entry.row !== null);
    const channelRoles = [];
    for (const role of [
      session.role,
      ...(latest === null ? [] : [latest.role]),
      ...activeRounds.map((round) => round.role),
    ]) {
      if (typeof role === 'string' && role !== '' && !channelRoles.includes(role)) channelRoles.push(role);
    }
    // 持久叠加不得让 Debug 观测改写串口/SSH 卡的运行时身份与通道类型（Rust #31 投影契约）：
    // 含非 Debug 通道的卡只投影该通道的实时轮，Debug 仍由独立 debugSessions 观测行提供；
    // 纯 Debug 持久卡才投影 Debug 轮并补齐其特征字段。
    const hasNonDebugChannel = session.role !== CHANNEL_ROLE.DEBUG
      || (latest !== null && latest.role !== CHANNEL_ROLE.DEBUG)
      || activeRounds.some((round) => round.role !== CHANNEL_ROLE.DEBUG);
    const liveRounds = hasNonDebugChannel
      ? allLiveRounds.filter(({ round }) => round.role !== CHANNEL_ROLE.DEBUG)
      : allLiveRounds;
    const latestLive = liveRounds.length > 0 ? liveRounds[liveRounds.length - 1] : null;
    const latestActive = activeRounds.length > 0 ? activeRounds[activeRounds.length - 1] : null;
    const nonDebugActive = [...activeRounds].reverse().find((round) => round.role !== CHANNEL_ROLE.DEBUG) ?? null;
    const nonDebugLatest = latest !== null && latest.role !== CHANNEL_ROLE.DEBUG ? latest : null;
    const primaryRound = latestLive?.round
      ?? (hasNonDebugChannel ? (nonDebugActive ?? nonDebugLatest ?? null) : (latestActive ?? latest));
    const primaryRole = primaryRound?.role
      ?? (hasNonDebugChannel && session.role === CHANNEL_ROLE.DEBUG
        ? (channelRoles.find((role) => role !== CHANNEL_ROLE.DEBUG) ?? session.role)
        : session.role);
    const live = latestLive !== null;
    const liveRow = latestLive?.row ?? null;
    const stateSource = primaryRound ?? latest;
    const state = live ? liveRow.state : (stateSource?.state === 'interrupted' ? 'interrupted' : 'closed');
    const presence = live ? liveRow.presence : 'offline';
    const display = { ...(session.display ?? {}), ...(primaryRound?.display ?? {}) };
    if (liveRow !== null) {
      if (primaryRole === CHANNEL_ROLE.SSH) {
        for (const key of ['host', 'user', 'port', 'label']) {
          if (liveRow[key] !== undefined) display[key] = liveRow[key];
        }
      } else if (primaryRole === CHANNEL_ROLE.DEBUG) {
        for (const key of ['deviceId', 'probeRef']) {
          if (liveRow[key] !== undefined) display[key] = liveRow[key];
        }
      } else {
        for (const key of ['path', 'baudRate', 'stableId', 'kind', 'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr']) {
          if (liveRow[key] !== undefined) display[key] = liveRow[key];
        }
      }
    }
    const isSsh = primaryRole === CHANNEL_ROLE.SSH;
    const isDebug = primaryRole === CHANNEL_ROLE.DEBUG;
    const name = session.isDefault === true
      ? (liveRow?.name ?? display.name ?? session.name ?? '默认会话')
      : (session.topicName ?? session.name ?? '未命名主题');
    const resolvedObjectTopicCount = Number.isInteger(objectTopicCount)
      ? objectTopicCount
      : session.objectTopicCount;
    const objectName = isSsh
      ? (display.label ?? (display.user && display.host ? `${display.user}@${display.host}` : (display.host ?? session.name ?? 'SSH 对象')))
      : (isDebug
        ? (display.deviceId ?? session.targetDeviceId ?? display.name ?? session.name ?? '调试对象')
        : (display.name ?? display.path ?? session.name ?? '串口对象'));
    const operations = Array.isArray(session.operations) ? session.operations : [];
    return {
      devSessionId: session.devSessionId,
      projectKey: session.projectKey,
      project: session.projectKey,
      objectKey: session.objectKey,
      objectName,
      objectTopicCount: Number.isInteger(resolvedObjectTopicCount) && resolvedObjectTopicCount > 0
        ? resolvedObjectTopicCount
        : 1,
      topicId: session.topicId,
      topicName: session.topicName ?? null,
      isDefault: session.isDefault === true,
      sessionType: primaryRole,
      role: primaryRole,
      channelRoles,
      roles: [...channelRoles],
      latestRole: primaryRound?.role ?? primaryRole,
      identityKind: session.identityKind,
      identityTrusted: session.identityTrusted === true,
      targetDeviceId: liveRow?.targetDeviceId ?? session.targetDeviceId ?? null,
      executionHostId: liveRow?.executionHostId ?? session.executionHostId ?? null,
      name,
      state,
      presence,
      reachability: live ? (liveRow.reachability ?? 'unknown') : 'offline',
      interfacePresence: live ? (liveRow.interfacePresence ?? presence) : 'offline',
      live,
      connected: live ? liveRow.state === 'open' && liveRow.presence === 'online' : false,
      channelId: primaryRound?.channelId ?? null,
      liveSessionId: latestLive?.round.runtimeSessionId ?? null,
      liveSessionIds: liveRounds.map(({ round }) => round.runtimeSessionId),
      liveRoundId: latestLive?.round.roundId ?? null,
      activeRoundId: latestActive?.roundId ?? null,
      activeRoundIds: activeRounds.map((round) => round.roundId),
      latestRoundId: latest?.roundId ?? null,
      latestRoundNumber: Number.isInteger(latest?.roundNumber) ? latest.roundNumber : roundCount,
      roundCount,
      runIds,
      runIdsTruncated: session.runIdsTruncated === true,
      generation: liveRow?.generation ?? latestActive?.generation ?? latest?.generation ?? 0,
      interrupted: stateSource?.state === 'interrupted',
      closeReason: latest?.closeReason ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      lastOpenedAt: latest?.openedAt ?? null,
      lastClosedAt: latest?.closedAt ?? null,
      operators: primaryRound === null ? [] : primaryRound.operators.slice(-CARD_OPERATOR_LIMIT).map((operator) => ({
        actor: operator.actor,
        kind: operator.kind ?? null,
        agent: operator.agent ?? null,
        clientId: operator.clientId ?? null,
        actions: Array.isArray(operator.actions) ? [...operator.actions] : [],
      })),
      operatorsTruncated: primaryRound === null
        ? false
        : (primaryRound.operatorsTruncated === true || primaryRound.operatorCount > CARD_OPERATOR_LIMIT),
      gapCount: Number.isInteger(session.gapCount) ? session.gapCount : gaps.length,
      gaps,
      gapsTruncated: session.gapsTruncated === true,
      operationCount: Number.isInteger(session.operationCount) ? session.operationCount : operations.length,
      operations,
      operationsTruncated: session.operationsTruncated === true,
      latestOperation: session.latestOperation ?? (operations.length > 0 ? operations[operations.length - 1] : null),
      path: isSsh || isDebug ? null : (display.path ?? null),
      baudRate: isSsh || isDebug ? null : (display.baudRate ?? null),
      stableId: isSsh || isDebug ? null : (display.stableId ?? null),
      host: isSsh ? (display.host ?? null) : null,
      user: isSsh ? (display.user ?? null) : null,
      port: isSsh ? (display.port ?? null) : null,
      label: isSsh ? (display.label ?? null) : null,
      ...isDebug ? {
        deviceId: display.deviceId ?? session.targetDeviceId ?? null,
        probeRef: display.probeRef ?? null,
        // Rust host_source.rs parse_persistent_session/debug_info 读取的 Debug 投影字段；
        // 保持与 debugSessions 行同形，避免纯 Debug 持久卡把 Some(DebugSessionInfo) 丢成 None。
        sessionId: primaryRound?.runtimeSessionId ?? latest?.runtimeSessionId ?? null,
        deviceRef: display.deviceId ?? liveRow?.deviceRef ?? session.targetDeviceId ?? null,
        ...(liveRow === null ? {} : {
          cpu: liveRow.cpu ?? null,
          cpuHalted: liveRow.cpuHalted === true,
          link: liveRow.link ?? null,
          occupancy: liveRow.occupancy ?? 'unknown',
          agent: liveRow.agent ?? null,
          owner: liveRow.owner ?? null,
          takeover: liveRow.takeover ?? null,
        }),
      } : {},
    };
  }

  setDebugObservationSource(source) {
    if (source === null || source === undefined) {
      this.#debugObservationSource = null;
      return;
    }
    if (typeof source !== 'function' && typeof source?.listSessionObservations !== 'function') {
      throw new TypeError('debugObservationSource must be a function or provide listSessionObservations()');
    }
    this.#debugObservationSource = source;
  }

  #liveRowsById(scope) {
    const rows = new Map();
    for (const row of this.listSessions({ scope })) {
      if (typeof row?.id === 'string') rows.set(row.id, row);
    }
    const source = this.#debugObservationSource;
    if (source !== null) {
      let observations = [];
      try {
        observations = typeof source === 'function'
          ? source({ scope })
          : source.listSessionObservations({ scope });
      } catch {
        observations = [];
      }
      for (const observation of Array.isArray(observations) ? observations : []) {
        if (observation === null || typeof observation !== 'object'
          || typeof observation.sessionId !== 'string' || observation.sessionId === '') continue;
        if (observation.projectKey !== undefined && observation.projectKey !== null && scope?.level === 'project'
          && observation.projectKey !== scope.projectKey) continue;
        const linkState = observation.link?.state ?? 'unknown';
        const presence = observation.state === 'open'
          ? (linkState === 'offline' ? 'offline' : 'online')
          : (observation.state === 'closed' ? 'offline' : 'unknown');
        rows.set(observation.sessionId, {
          id: observation.sessionId,
          sessionId: observation.sessionId,
          devSessionId: observation.devSessionId ?? observation.sessionId,
          channelId: observation.channelId ?? `${observation.sessionId}:debug`,
          source: 'debug',
          sessionType: 'debug',
          projectKey: observation.projectKey ?? null,
          name: observation.deviceRef ?? observation.sessionId,
          state: observation.state,
          presence,
          reachability: linkState,
          interfacePresence: linkState,
          generation: observation.generation,
          targetDeviceId: observation.deviceRef ?? null,
          executionHostId: null,
          deviceId: observation.deviceRef ?? null,
          deviceRef: observation.deviceRef ?? null,
          probeRef: observation.probeRef ?? null,
          cpu: observation.cpu ?? null,
          cpuHalted: observation.cpuHalted === true,
          link: observation.link ?? null,
          occupancy: observation.occupancy ?? 'unknown',
          agent: observation.agent ?? null,
          owner: observation.owner ?? null,
          takeover: observation.takeover ?? null,
          openedAt: observation.openedAt ?? null,
          observedAt: observation.observedAt ?? null,
        });
      }
    }
    return rows;
  }

  /** 持久会话卡列表（含离线/关闭/中断卡）；实时状态叠加自运行期会话表。 */
  listPersistentSessions({ scope } = {}) {
    const resolved = requireScope(scope);
    const liveById = this.#liveRowsById(resolved);
    const sessions = this.#persistent.listSummaries({ scope: resolved });
    return sessions.map((session) => this.#buildPersistentCard(session, liveById));
  }

  /** 持久会话/主题卡稳定游标分页（与 MCP/壳共用同一 Host 实现）。 */
  listPersistentSessionsPage({ scope, cursor = null, limit = 50 } = {}) {
    const resolved = requireScope(scope);
    const page = this.#persistent.listSummariesPage({ scope: resolved, cursor, limit });
    const liveById = this.#liveRowsById(resolved);
    return {
      total: page.total,
      limit: page.limit,
      items: page.items.map((session) => this.#buildPersistentCard(session, liveById)),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  persistentSession(devSessionId, { scope } = {}) {
    const resolved = requireScope(scope);
    const session = this.#persistent.getSummary(devSessionId, { scope: resolved });
    if (session === null) return null;
    return this.#buildPersistentCard(session, this.#liveRowsById(resolved));
  }

  /** 按运行期会话查其固定归属的持久会话（跨通道接线用；仅同项目可见调用方自行校验）。 */
  persistentSessionForRuntime(runtimeSessionId, { scope = GLOBAL_SCOPE } = {}) {
    const resolved = requireScope(scope);
    if (typeof runtimeSessionId !== 'string' || runtimeSessionId === '') return null;
    const mapping = this.#persistentRoundByRuntime.get(runtimeSessionId);
    if (mapping === undefined) return null;
    const summary = this.#persistent.getSummary(mapping.devSessionId, { scope: resolved });
    if (summary === null) return null;
    return {
      ...summary,
      runtimeSessionId,
      runtimeRoundId: mapping.roundId,
    };
  }

  /** 独立操作（烧录等）挂到该运行期连接所属持久会话：不新开轮次，不依赖事件内容去重。 */
  recordPersistentOperation({
    runtimeSessionId = null,
    devSessionId = null,
    roundId = null,
    kind,
    role = 'flash',
    operationId = null,
    state = 'succeeded',
    at = undefined,
    operator = null,
    detail = null,
    evidenceRefs = [],
    channelId = null,
  } = {}) {
    const mapping = typeof runtimeSessionId === 'string' && runtimeSessionId !== ''
      ? this.#persistentRoundByRuntime.get(runtimeSessionId)
      : undefined;
    const resolvedSessionId = typeof devSessionId === 'string' && devSessionId !== ''
      ? devSessionId
      : (mapping?.devSessionId ?? null);
    if (resolvedSessionId === null) return { ok: false, reason: 'not-found' };
    return this.#persistent.recordOperation({
      devSessionId: resolvedSessionId,
      roundId: typeof roundId === 'string' && roundId !== '' ? roundId : (mapping?.roundId ?? null),
      runtimeSessionId,
      kind,
      role,
      operationId,
      state,
      at: Number.isFinite(at) ? at : this.#now(),
      operator,
      detail,
      evidenceRefs,
      channelId,
    });
  }

  /** 独立操作分页读取（最新在前）。 */
  listPersistentSessionOperations(devSessionId, { scope, roundId = null, offset = 0, limit = 20 } = {}) {
    const resolved = requireScope(scope);
    return this.#persistent.listOperations(devSessionId, {
      scope: resolved,
      roundId,
      offset,
      limit,
    });
  }

  #objectTopicCounts(sessions) {
    const counts = new Map();
    for (const session of sessions) {
      const key = `${session.projectKey}\u0000${session.objectKey}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  }

  /** 轮次摘要分页（最新在前；懒加载，不内联完整事件流；支持稳定游标）。 */
  listPersistentSessionRounds(devSessionId, { scope, offset = 0, limit = 20, cursor = null } = {}) {
    const resolved = requireScope(scope);
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError('offset must be a non-negative integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError('limit must be an integer between 1 and 200');
    return this.#persistent.getRoundsPage(devSessionId, { scope: resolved, offset, limit, cursor });
  }

  /** 单轮时间线懒加载：事件分页 + 原始归档分页；归档被裁剪时只返回 gap，不删摘要。 */
  async readPersistentRoundTimeline(devSessionId, roundId, {
    scope,
    eventOffset = 0,
    eventLimit = 50,
    eventCursor = null,
    offsetBytes = 0,
    maxBytes = undefined,
  } = {}) {
    const resolved = requireScope(scope);
    if (!Number.isInteger(eventOffset) || eventOffset < 0) throw new TypeError('eventOffset must be a non-negative integer');
    if (!Number.isInteger(eventLimit) || eventLimit < 1 || eventLimit > 200) {
      throw new TypeError('eventLimit must be an integer between 1 and 200');
    }
    if (typeof devSessionId !== 'string' || typeof roundId !== 'string') return null;
    const encodeCursor = typeof this.#persistent.encodePaginationCursor === 'function'
      ? (payload) => this.#persistent.encodePaginationCursor(payload)
      : encodePersistentCursor;
    const decodeCursor = typeof this.#persistent.decodePaginationCursor === 'function'
      ? (cursor, kind) => this.#persistent.decodePaginationCursor(cursor, kind)
      : decodePersistentCursor;
    let resolvedEventOffset = eventOffset;
    let eventCursorPayload = null;
    if (eventCursor !== null && eventCursor !== undefined) {
      if (eventOffset !== 0) {
        throw new PersistentSessionError('session/validation-failed', '分页游标不能与 eventOffset 同时使用');
      }
      const decoded = decodeCursor(eventCursor, 'events');
      if (decoded.d !== devSessionId || decoded.r !== roundId
        || !Number.isInteger(decoded.o) || decoded.o < 0) {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
      resolvedEventOffset = decoded.o;
      eventCursorPayload = decoded;
    }
    const context = this.#persistent.getRoundContext(devSessionId, roundId, { scope: resolved });
    if (context === null) return null;
    const initialSession = context.session;
    const initialRound = context.round;

    let archive;
    if (initialRound.archive === null) {
      archive = {
        available: false,
        sessionId: null,
        channelId: null,
        archiveId: null,
        bytes: '',
        eof: true,
        badLines: 0,
        nextOffsetBytes: 0,
        reason: 'no-archive',
        gaps: initialRound.gaps.map((gap) => ({ ...gap })),
      };
    } else {
      const archiveInfo = initialRound.archive;
      const prunedGap = initialRound.gaps.find((gap) => gap.reason === 'archive-pruned'
        && (gap.directoryName === null || gap.directoryName === undefined
          || archiveInfo.directoryName === null || gap.directoryName === archiveInfo.directoryName));
      const liveArchive = this.#archive?.archive ?? null;
      if (liveArchive === null || typeof liveArchive.read !== 'function') {
        archive = {
          available: false,
          sessionId: archiveInfo.sessionId,
          channelId: archiveInfo.channelId,
          archiveId: archiveInfo.archiveId,
          bytes: '',
          eof: true,
          badLines: 0,
          nextOffsetBytes: 0,
          reason: prunedGap ? 'archive-pruned' : 'log-archive-unavailable',
          gaps: initialRound.gaps.map((gap) => ({ ...gap })),
        };
      } else {
        try {
          const page = await liveArchive.read({
            projectKey: initialSession.projectKey,
            sessionId: archiveInfo.sessionId,
            directoryName: archiveInfo.directoryName,
            offsetBytes,
            ...maxBytes === undefined ? {} : { maxBytes },
          });
          archive = {
            available: true,
            sessionId: archiveInfo.sessionId,
            channelId: archiveInfo.channelId,
            archiveId: archiveInfo.archiveId,
            bytes: page.bytes,
            eof: page.eof,
            badLines: page.badLines,
            nextOffsetBytes: page.nextOffsetBytes,
            gaps: [],
          };
        } catch (error) {
          if (!prunedGap) {
            try {
              this.#persistent.markArchiveMissing({
                devSessionId: initialSession.devSessionId,
                roundId: initialRound.roundId,
                reason: typeof error?.code === 'string' ? error.code : 'log-missing',
                at: this.#now(),
              });
            } catch {
              // 缺口记账失败不阻断时间线读取。
            }
          }
          archive = {
            available: false,
            sessionId: archiveInfo.sessionId,
            channelId: archiveInfo.channelId,
            archiveId: archiveInfo.archiveId,
            bytes: '',
            eof: true,
            badLines: 0,
            nextOffsetBytes: 0,
            reason: prunedGap ? 'archive-pruned' : 'log-missing',
            errorCode: typeof error?.code === 'string' ? error.code : null,
            gaps: [],
          };
        }
      }
    }
    // 归档读取可能被异步挂起；等待结束后重新取得同一时刻的最新的会话/轮次快照，
    // 事件页、计数、轮次摘要与续页游标必须全部来自这份快照，避免漏掉等待期间追加的事件或封轮。
    const latestContext = this.#persistent.getRoundContext(devSessionId, roundId, { scope: resolved });
    if (latestContext === null) return null;
    const { session, round } = latestContext;
    if (eventCursorPayload !== null) {
      if (eventCursorPayload.p !== session.projectKey || resolvedEventOffset > round.events.length) {
        throw new PersistentSessionError('session/validation-failed', '分页游标无效');
      }
    }
    const roundOperations = typeof this.#persistent.getOperationsForRound === 'function'
      ? this.#persistent.getOperationsForRound(devSessionId, roundId, { scope: resolved, limit: CARD_OPERATION_LIMIT })
      : null;
    const operationItems = roundOperations === null ? [] : roundOperations.operations;
    archive = { ...archive, gaps: round.gaps.map((gap) => ({ ...gap })) };
    const items = round.events
      .slice(resolvedEventOffset, resolvedEventOffset + eventLimit)
      .map((event) => ({ ...event }));
    const nextEventOffset = resolvedEventOffset + items.length;
    const eventsHasMore = nextEventOffset < round.events.length;
    const eventsNextCursor = eventsHasMore
      ? encodeCursor({
        v: 1,
        k: 'events',
        p: session.projectKey,
        d: session.devSessionId,
        r: round.roundId,
        o: nextEventOffset,
      })
      : null;
    return {
      devSessionId: session.devSessionId,
      projectKey: session.projectKey,
      topicId: session.topicId,
      round: persistentRoundSummary(round, roundOperations === null ? 0 : roundOperations.total),
      events: {
        total: round.events.length,
        offset: resolvedEventOffset,
        limit: eventLimit,
        items,
        nextCursor: eventsNextCursor,
        hasMore: eventsHasMore,
      },
      operations: operationItems,
      operationsTruncated: roundOperations === null ? false : roundOperations.truncated === true,
      operationCount: roundOperations === null ? 0 : roundOperations.total,
      archive,
    };
  }

  /** 人类窗口只挂接（零审批）：不新建轮次，只标注操作者与 attach 事件。 */
  attachPersistentSession(devSessionId, {
    scope,
    actor = 'human',
    agent = null,
    kind = 'shell',
    clientId = null,
    at = undefined,
    operationKey = null,
    operationId = null,
  } = {}) {
    const resolved = requireScope(scope);
    const session = this.#persistent.getSummary(devSessionId, { scope: resolved });
    if (session === null) return null;
    const result = this.#persistent.attachRound({
      devSessionId: session.devSessionId,
      actor,
      agent,
      kind,
      clientId,
      eventKind: 'attached',
      actionName: 'attach',
      at: Number.isFinite(at) ? at : this.#now(),
      operationKey,
      operationId,
    });
    if (result === null) return null;
    return { devSessionId: result.devSessionId, roundId: result.roundId, created: false };
  }

  /** 手动新建并命名独立主题会话（同一对象下，默认会话保持独立）。 */
  createPersistentTopicSession({
    scope,
    projectKey = undefined,
    baseDevSessionId = undefined,
    stableId = undefined,
    targetDeviceId = undefined,
    host = undefined,
    port = undefined,
    user = undefined,
    hostKeyFingerprint = undefined,
    name,
    topicId = undefined,
    at = undefined,
  } = {}) {
    const resolved = requireScope(scope);
    const cleanTopicName = cleanName(name);
    if (cleanTopicName === null) {
      throw new PersistentSessionError('session/validation-failed', '主题会话需要 1–40 字符的非空名称');
    }
    let base = null;
    let resolvedProjectKey;
    if (typeof baseDevSessionId === 'string' && baseDevSessionId !== '') {
      const lookupScope = resolved.level === 'project' ? resolved : GLOBAL_SCOPE;
      base = this.#persistent.getSummary(baseDevSessionId, { scope: lookupScope });
      if (base === null) {
        throw new PersistentSessionError('session/not-found', `没有持久会话 ${baseDevSessionId}`);
      }
      if (resolved.level === 'project' && base.projectKey !== resolved.projectKey) {
        throw new PersistentSessionError('session/not-found', `持久会话 ${baseDevSessionId} 不属于当前项目`);
      }
      resolvedProjectKey = base.projectKey;
    } else {
      try {
        const candidate = resolved.level === 'project' ? resolved.projectKey : (projectKey ?? this.#projectKeyOf(projectKey, undefined));
        resolvedProjectKey = resolveProjectKey(candidate);
      } catch (error) {
        throw new PersistentSessionError('session/validation-failed', error instanceof Error ? error.message : String(error));
      }
    }
    let role;
    let identity;
    let target = null;
    let executionHostId = null;
    let display = {};
    if (base !== null) {
      role = base.role;
      identity = { identityKind: base.identityKind, identityTrusted: base.identityTrusted, objectKey: base.objectKey };
      target = base.targetDeviceId ?? null;
      executionHostId = base.executionHostId ?? null;
      display = { ...(base.display ?? {}) };
    } else if (typeof host === 'string' || typeof user === 'string') {
      role = CHANNEL_ROLE.SSH;
      identity = persistentSshIdentity({
        host: host ?? '',
        port: port ?? 22,
        user: user ?? '',
        hostKeyFingerprint: hostKeyFingerprint ?? null,
      });
      const hostDetail = `${String(host ?? '')}\u0000${port ?? 22}`;
      executionHostId = executionHostDigest('ssh-host', resolvedProjectKey, hostDetail);
      display = {
        host: host ?? null,
        user: user ?? null,
        port: port ?? 22,
        label: `${user ?? ''}@${host ?? ''}`,
        name: cleanTopicName,
      };
      if (targetDeviceId !== undefined) {
        const problem = targetDeviceIdProblem(targetDeviceId);
        if (problem !== null) {
          throw new PersistentSessionError('session/validation-failed', `targetDeviceId: ${problem}`);
        }
        target = targetDeviceId;
      }
    } else {
      role = CHANNEL_ROLE.SERIAL;
      identity = persistentSerialIdentity({ stableId: stableId ?? null, targetDeviceId: targetDeviceId ?? null });
      executionHostId = executionHostDigest('local-host', resolvedProjectKey);
      if (targetDeviceId !== undefined) {
        const problem = targetDeviceIdProblem(targetDeviceId);
        if (problem !== null) {
          throw new PersistentSessionError('session/validation-failed', `targetDeviceId: ${problem}`);
        }
        target = targetDeviceId;
      }
      display = {
        name: cleanTopicName,
        stableId: identity.identityKind === 'serial-stable' && typeof stableId === 'string' ? stableId.trim() : null,
      };
    }
    const result = this.#persistent.createTopicSession({
      projectKey: resolvedProjectKey,
      objectKey: identity.objectKey,
      identityKind: identity.identityKind,
      identityTrusted: identity.identityTrusted,
      role,
      targetDeviceId: target,
      executionHostId,
      display,
      name: cleanTopicName,
      topicId: typeof topicId === 'string' && topicId.trim() !== '' ? topicId.trim() : null,
      at: Number.isFinite(at) ? at : this.#now(),
    });
    const summary = this.#persistent.getSummary(result.session.devSessionId, { scope: GLOBAL_SCOPE })
      ?? {
        ...result.session,
        objectTopicCount: 1,
        roundCount: 0,
        latest: null,
        activeRounds: [],
        runIds: [],
        gaps: [],
        gapCount: 0,
      };
    return this.#buildPersistentCard(summary, this.#liveRowsById(GLOBAL_SCOPE));
  }

  /** 归档裁剪只往对应轮次追加 gap，不删任何会话/轮次摘要。 */
  noteArchivePruned({ projectKey = null, removed = [], dryRun = false, at = undefined } = {}) {
    try {
      return this.#persistent.markArchivePruned({
        projectKey,
        removed,
        dryRun,
        at: Number.isFinite(at) ? at : this.#now(),
      });
    } catch {
      return 0;
    }
  }

  /**
   * 会话投影的唯一实现：11 个冻结字段在这里合成一次，两类条目共用。
   *
   * `name` 走 `#nameOf`（注册表优先、兜底名存进注册表），所以投影里永不为空。
   * `sessionType` 与端点里的 `kind` 是两套词，分别由本方法和端点方法给出，互不顶替。
   */
  #projectSession({ sessionType, info, meta, state, endpointBase, entry = null }) {
    const source = sessionType === 'ssh' ? 'ssh' : (sessionType === 'debug' ? 'debug' : 'serial');
    const projectKey = resolveProjectKey(meta?.projectKey);
    const channelId = typeof entry?.channelId === 'string' && entry.channelId !== ''
      ? entry.channelId
      : defaultChannelIdOf(info.id, source);
    const generation = Number.isInteger(entry?.generation)
      ? entry.generation
      : (Number.isInteger(info.generation) ? info.generation : null);
    return {
      id: info.id,
      devSessionId: entry?.workspaceDevSessionId ?? info.id,
      workspaceDevSessionId: entry?.workspaceDevSessionId ?? info.id,
      channelId,
      source,
      endpointId: this.#endpointIdOf(source, info, entry),
      targetDeviceId: entry?.targetDeviceId ?? null,
      executionHostId: entry?.executionHostId ?? null,
      projectKey,
      sessionType,
      name: this.#nameOf(info.id, sessionType, endpointBase),
      project: projectKey,
      agent: meta.agent ?? null,
      openedBy: openedByOf(meta.origin),
      // openedAt 是主机时钟（§3.1），登记时没记就当场补一个，投影里永不为空。
      openedAt: Number.isFinite(meta.createdAt) ? meta.createdAt : this.#now(),
      // §3.4 表尾：`closingFor` 置位期间状态就是 `closing`，presence 不变。
      // 这是投影的唯一位置——读口（sessions.get / list / rename 的拒因）全都看得到。
      ...this.#stateFieldsOf(info.id, sessionType, state ?? info.state),
      ...generation !== null ? { generation } : {},
      active: false,
      unread: false,
    };
  }

  /** 端点身份：串口按稳定身份/会话 id，SSH 按执行宿主；不暴露宿主绝对路径。 */
  #endpointIdOf(source, info, entry = null) {
    if (source === 'ssh') {
      const hostId = typeof entry?.executionHostId === 'string' && entry.executionHostId !== ''
        ? entry.executionHostId
        : `${String(info?.user ?? '')}@${String(info?.host ?? '')}:${String(info?.port ?? 22)}`;
      return `ssh:${hostId}`;
    }
    if (source === 'debug') {
      return `debug:${typeof entry?.executionHostId === 'string' && entry.executionHostId !== '' ? entry.executionHostId : (info?.id ?? 'local')}`;
    }
    const stableId = typeof info?.stableId === 'string' && info.stableId !== '' ? info.stableId : null;
    return stableId === null ? `serial:${info?.id ?? ''}` : `serial:${stableId}`;
  }

  /**
   * 调试端点：只读投影不暴露适配器句柄、OpenOCD 路径或任何宿主绝对路径；
   * 端点身份由 channelDescriptor 的 debug:<devSessionId> 给出。
   */
  #debugEndpointFields(info) {
    return {
      kind: 'unknown',
      endpointBase: typeof info?.id === 'string' && info.id !== '' ? info.id : 'debug',
    };
  }

  /** 串口端点：帧参数与前缀设备，`kind` 仍是芯片分类（`native`/`bridge`/`unknown`）。 */
  #serialEndpointFields(info) {
    const deviceKind = SERIAL_KINDS.includes(info.kind) ? info.kind : 'unknown';
    return {
      path: info.path,
      baudRate: info.baudRate,
      // §3.8：kind 保留原名，v0 已经把它送到过 MCP；会话种类因此改叫 sessionType。
      kind: deviceKind,
      dataBits: DATA_BITS_VALUES.includes(info.dataBits) ? info.dataBits : 8,
      parity: info.parity === 'even' || info.parity === 'odd' ? info.parity : 'none',
      stopBits: info.stopBits === 2 ? 2 : 1,
      flow: info.flow === 'rtscts' ? 'rtscts' : 'none',
      rts: info.rts === true,
      dtr: info.dtr === true,
      endpointBase: typeof info.path === 'string' && info.path !== '' ? info.path : 'serial',
      ...typeof info.stableId === 'string' && info.stableId.length > 0 ? { stableId: info.stableId } : {},
      lastSeen: Number.isFinite(info.lastSeen) ? info.lastSeen : null,
      offlineSince: Number.isFinite(info.offlineSince) ? info.offlineSince : null,
      reconnectAttempt: Number.isInteger(info.reconnectAttempt) ? info.reconnectAttempt : 0,
    };
  }

  /** SSH 端点：连接身份、终端尺寸与回放统计。SSH 没有芯片分类，`kind` 恒为 unknown。 */
  #sshEndpointFields(info) {
    const connection = info.port ?? 22;
    return {
      host: info.host,
      user: info.user,
      port: connection,
      label: info.label ?? `${info.user}@${info.host}`,
      kind: 'unknown',
      endpointBase: `${info.user ?? ''}@${info.host ?? ''}:${connection}`,
      ...info.terminal === true ? { terminal: true } : {},
      ...info.terminal === true && Number.isInteger(info.cols) ? { cols: info.cols } : {},
      ...info.terminal === true && Number.isInteger(info.rows) ? { rows: info.rows } : {},
      ...info.terminal === true && typeof info.altScreen === 'boolean' ? { altScreen: info.altScreen } : {},
      ...info.terminal === true && typeof info.title === 'string' ? { title: info.title } : {},
      ...info.terminal === true && info.cursor !== null && typeof info.cursor === 'object'
        && Number.isInteger(info.cursor.x) && Number.isInteger(info.cursor.y)
        ? { cursor: { x: info.cursor.x, y: info.cursor.y } }
        : {},
      ...info.terminal === true && info.input !== null && typeof info.input === 'object'
        ? { input: info.input }
        : {},
      ...info.terminal === true && (info.inputOwner === 'human' || info.inputOwner === 'agent')
        ? { inputOwner: info.inputOwner }
        : {},
      ...info.terminal === true && Number.isInteger(info.inputWaiting)
        ? { inputWaiting: info.inputWaiting }
        : {},
      // Bounded-buffer evidence is part of the public session description:
      // replay limits, cumulative replay drops and slow-client drops.
      ...info.terminal === true && info.stats !== null && typeof info.stats === 'object'
        ? { stats: { ...info.stats } }
        : {},
      ...info.error !== undefined ? { error: info.error } : {},
      ...typeof info.profileId === 'string' && info.profileId.length > 0
        ? { profileId: info.profileId }
        : {},
    };
  }

  /**
   * 人工改名（`sessions.rename` 只调它，§8.1）：**只**改名字，`agent`/`project`
   * 不动。`scope` 由调用方给，缺了就按 `main` 既有行为抛，不默认成全机。
   *
   * 作用域外的 id 与不存在的 id 同形返回 false；空名字不是改名，因为投影里
   * `name` 永不为空（§3.5）。
   *
   * @param {string} sessionId
   * @param {string} name
   * @param {{ scope: { level: string, projectKey: string } }} options
   * @returns {boolean} 名字是否真的变了
   */
  renameSession(sessionId, name, { scope } = {}) {
    const resolved = requireScope(scope);
    const stored = cleanName(name);
    if (stored === null) return false;
    if (this.#registry.get(sessionId, { scope: resolved }) === null) return false;
    // S9（拆分卡 §3.4）：`closing` 中禁止改名。判据与读口同一份事实（`#closingFor`），
    // 不是动作层猜的——之前动作层比较投影状态，而那个 `closing` 从来不存在。
    if (this.#closingFor.has(sessionId)) return false;
    const changed = this.#registry.setName(sessionId, stored);
    if (changed === false) return false;
    // E11（§4.5）：名字**真的变了**才发；同名重复是幂等成功，不发（§4.4 B）。
    // 真实迁移点在 `registry.setName` 这一处，所以事件也从这里发，动作层只转发结果。
    const projection = this.#projectionOf(sessionId);
    if (projection !== null) {
      this.#publish('session.renamed', { id: sessionId, name: projection.name, session: projection });
    }
    return true;
  }

  /**
   * 在线修改串口会话的线路参数（`serial.configure` 只调它）。
   *
   * 校验复用 `parseSerialConfigureOptions`；已连接会话只改波特率时走
   * `transport.update`，改数据位/校验/停止位/流控时由会话按新参数关闭端口并
   * 重开（同一 session id / 日志缓冲不变），离线/等待设备只存值待重开。
   * 成功后把新值补写进日志 writer 的 meta；重开失败但字段已经提交时也补写
   * meta（best effort），保证日志头与会话字段连续。
   *
   * @param {string} sessionId
   * @param {{ baudRate?: number, dataBits?: number, parity?: string, stopBits?: number, flow?: string }} patch
   * @param {{ scope: { level: string, projectKey: string } }} options
   * @returns {Promise<object>} 新的会话投影
   */
  async configureSerialSession(sessionId, patch, { scope } = {}) {
    const resolved = requireScope(scope);
    const parsed = parseSerialConfigureOptions(patch);
    if (!parsed.ok) throw new SerialSessionError('session/validation-failed', parsed.message);
    const entry = this.#registry.get(sessionId, { scope: resolved });
    if (entry === null) throw new SerialSessionError('session/not-found', `No active session ${sessionId}`);
    if (entry.role !== CHANNEL_ROLE.SERIAL) {
      throw new SerialSessionError('session/validation-failed', 'SSH 会话只支持修改会话名');
    }
    if (this.#closingFor.has(sessionId) || this.#inflight.has(sessionId)) {
      throw new SerialSessionError('session/already-active', `Session ${sessionId} has another write action in flight`);
    }
    if (this.#configuring.has(sessionId)) {
      throw new SerialSessionError('session/already-active', `Session ${sessionId} is already being configured`);
    }
    const { session } = entry;
    if (typeof session?.configure !== 'function') {
      throw new SerialSessionError('session/configure-failed', '会话不支持修改串口参数');
    }
    this.#configuring.add(sessionId);
    try {
      const before = typeof session.getInfo === 'function' ? session.getInfo() : null;
      let info = null;
      let failure = null;
      try {
        info = await session.configure(parsed.options);
      } catch (error) {
        failure = error;
        try {
          info = typeof session.getInfo === 'function' ? session.getInfo() : null;
        } catch {
          info = null;
        }
      }
      const fieldsChanged = before !== null && info !== null
        && ['baudRate', 'dataBits', 'parity', 'stopBits', 'flow']
          .some((field) => info[field] !== before[field]);
      const writer = this.#archive.writerOf(sessionId);
      if ((failure === null || fieldsChanged)
        && writer !== null && writer !== undefined && typeof writer.updateMeta === 'function') {
        try {
          await writer.updateMeta({
            baudRate: info?.baudRate,
            dataBits: info?.dataBits,
            parity: info?.parity,
            stopBits: info?.stopBits,
            flow: info?.flow,
          });
        } catch {
          // meta 补写失败只是日志头少个新参数，不回滚已经生效的串口设置。
        }
      }
      if (failure !== null) throw failure;
      return this.#projectionOf(sessionId) ?? info;
    } finally {
      this.#configuring.delete(sessionId);
    }
  }

  /**
   * @param {string} sessionId
   * @param {{ scope: { level: string, projectKey: string } }} options
   * @returns {SerialSession | SshTerminalSession | null}
   */
  getSession(sessionId, { scope } = {}) {
    return this.#registry.session(sessionId, { scope: requireScope(scope) });
  }

  /**
   * @param {string} sessionId
   * @param {{ scope: { level: string, projectKey: string } }} options
   * @returns {SshTerminalSession | null}
   */
  getSshTerminalSession(sessionId, { scope } = {}) {
    return this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: requireScope(scope) });
  }

  #uniqueSessionIdFor(factory) {
    return this.#registry.uniqueId(factory);
  }

  #uniqueSessionId() {
    return this.#uniqueSessionIdFor(this.idFactory);
  }

  /**
   * Open a new session while keeping every existing session open. Session ids
   * are unique; the new session becomes the active one.
   *
   * @param {{
   *   path: string,
   *   baudRate: number,
   *   kind?: string,
   *   stableId?: string,
   *   maxLines?: number,
   *   maxBytes?: number,
   *   dataBits?: 5 | 6 | 7 | 8,
   *   parity?: 'none' | 'even' | 'odd',
   *   stopBits?: 1 | 2,
   *   flow?: 'none' | 'rtscts',
   *   rts?: boolean,
   *   dtr?: boolean,
   *   targetDeviceId?: string | null,
   * }} options
   * @returns {Promise<SerialSession>}
   */
  async open({
    path,
    baudRate,
    kind,
    stableId,
    maxLines,
    maxBytes,
    dataBits,
    parity,
    stopBits,
    flow,
    rts,
    dtr,
    absenceTimeoutMs,
    reconnectDelaysMs,
    waitForDeviceMs,
    channel,
    origin,
    dshSessionId,
    projectKey,
    createdAt,
    name,
    agent,
    scope,
    targetDeviceId,
    workspaceDevSessionId = undefined,
    topicSessionId = undefined,
    beforeSubmit = null,
  } = {}) {
    let requestedTopicSessionId = null;
    if (topicSessionId !== undefined && topicSessionId !== null) {
      if (typeof topicSessionId !== 'string' || topicSessionId.trim() === '') {
        throw new SerialSessionError('session/validation-failed', 'session/open topicSessionId 必须是非空字符串');
      }
      requestedTopicSessionId = topicSessionId.trim();
    }
    const stableIdValue = typeof stableId === 'string' && stableId.trim().length > 0 ? stableId.trim() : null;
    const hasPath = typeof path === 'string' && path.length > 0;
    if (!hasPath && stableIdValue === null) {
      throw new SerialSessionError('session/validation-failed', 'session/open requires a non-empty path or stableId');
    }
    for (const [name, value] of [['absenceTimeoutMs', absenceTimeoutMs], ['waitForDeviceMs', waitForDeviceMs]]) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
        throw new SerialSessionError('session/validation-failed', `${name} must be a non-negative integer`);
      }
    }
    if (reconnectDelaysMs !== undefined) {
      // 与 host/serial-open-options.js 同一段规则、同一句话：四个入口都先过词汇表，
      // 这条副本只在直调 service.open() 时可见，文案不一致就等于规则有两个说法。
      if (!Array.isArray(reconnectDelaysMs) || reconnectDelaysMs.length === 0) {
        throw new SerialSessionError('session/validation-failed', 'session/open reconnectDelaysMs must be a non-empty array');
      }
      if (reconnectDelaysMs.some((delay) => !Number.isInteger(delay) || delay < 0)) {
        throw new SerialSessionError('session/validation-failed', 'session/open reconnectDelaysMs must contain non-negative integers');
      }
    }

    const guardScope = scope !== null && typeof scope === 'object' && typeof scope.level === 'string'
      ? scope
      : GLOBAL_SCOPE;
    let requestedProjectKey;
    try {
      requestedProjectKey = resolveProjectKey(this.#projectKeyOf(projectKey, dshSessionId));
    } catch (error) {
      throw new SerialSessionError('session/validation-failed', error instanceof Error ? error.message : String(error));
    }
    if (workspaceDevSessionId !== undefined
      && (typeof workspaceDevSessionId !== 'string' || workspaceDevSessionId.trim() === ''
        || this.#registry.resolveByWorkspace(workspaceDevSessionId.trim(), { scope: { level: 'project', projectKey: requestedProjectKey } }) === null)) {
      throw new SerialSessionError('session/validation-failed', 'workspaceDevSessionId 必须是同项目已存在的会话 id');
    }

    // P1-1：同项目并发创建只产出一个会话；在第一个 await 之前同步占位。
    // 主题归属进占位键：不同主题的并发请求必须走同一物理资源互斥判据，不能直接共享结果。
    const reservationKey = `${guardScope.level}\u0000${requestedProjectKey}\u0000${requestedStableIdOf(stableIdValue) ?? ''}\u0000${hasPath ? path.trim().toUpperCase() : ''}\u0000topic:${requestedTopicSessionId ?? ''}`;
    const pending = this.#openReservations.get(reservationKey);
    if (pending !== undefined) {
      const session = await pending;
      if (typeof beforeSubmit === 'function') {
        const info = identityOf(session);
        beforeSubmit({
          path: info.path ?? (hasPath ? canonicalPortPath(path) : null),
          stableId: info.stableId ?? requestedStableIdOf(stableIdValue),
          targetDeviceId,
          workspaceDevSessionId,
        });
      }
      this.#settleSerialPersistentReuse({
        session,
        topicSessionId: requestedTopicSessionId,
        projectKey: requestedProjectKey,
        operator: this.#persistentOperator({ origin, channel, agent }),
      });
      return session;
    }
    const reservation = (async () => await this.#openOnce({
      path, baudRate, kind, stableIdValue, maxLines, maxBytes,
      dataBits, parity, stopBits, flow, rts, dtr,
      absenceTimeoutMs, reconnectDelaysMs, waitForDeviceMs,
      channel, origin, dshSessionId, projectKey, createdAt, name, agent,
      scope: guardScope, projectKeyResolved: requestedProjectKey, hasPath,
      targetDeviceId, workspaceDevSessionId, topicSessionId: requestedTopicSessionId,
      beforeSubmit,
    }))();
    this.#openReservations.set(reservationKey, reservation);
    try {
      return await reservation;
    } finally {
      if (this.#openReservations.get(reservationKey) === reservation) {
        this.#openReservations.delete(reservationKey);
      }
    }
  }

  async #openOnce({
    path, baudRate, kind, stableIdValue, maxLines, maxBytes,
    dataBits, parity, stopBits, flow, rts, dtr,
    absenceTimeoutMs, reconnectDelaysMs, waitForDeviceMs,
    channel, origin, dshSessionId, projectKey, createdAt, name, agent,
    scope: guardScope, projectKeyResolved, hasPath, targetDeviceId, workspaceDevSessionId,
    topicSessionId,
    beforeSubmit = null,
  }) {
    // 没有目录时不制造异步边界：T1（session.opening）必须在受理时同步发出（§4.2）。
    let catalogPorts;
    try {
      catalogPorts = this.catalog === null ? [] : await this.#discover({ fresh: true });
    } catch (error) {
      if (this.#disposed || error?.code === 'catalog/disposed') {
        throw new SerialSessionError('session/closed', 'service was disposed while opening');
      }
      // 打开阶段枚举失败按空目录处理（离线保留会话，等后续恢复）；烧录执行前
      // 检查走 strict verify，任何枚举错误都会阻断，不会沿用这里的降级。
      catalogPorts = [];
    }
    if (this.#disposed) {
      throw new SerialSessionError('session/closed', 'service was disposed while opening');
    }
    const requestedPath = hasPath ? canonicalPortPath(path) : null;
    const requestedStableId = requestedStableIdOf(stableIdValue);
    const catalogMatches = requestedPath === null
      ? []
      : catalogPorts.filter((port) => port !== null && typeof port === 'object'
        && typeof port.path === 'string' && canonicalPortPath(port.path) === requestedPath);
    if (requestedPath !== null && catalogMatches.length > 1) {
      throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, `端口 ${path} 匹配到多个设备，无法自动选择`);
    }
    let catalogIdentity = catalogMatches[0] ?? null;
    // 实际识别到 PnP 后统一绑定身份：请求可能只给了 stableId（不含端口），或给的是
    // 非 PnP 形态但命中目录里的 PnP 行（如 pnpId `usbabc`）。命中后一律采用目录行的
    // 规范身份（PnP 大写；序列号原值），绑定、复用、等待与烧录都用这一份。
    const identityMatches = requestedStableId === null
      ? []
      : catalogPorts.filter((port) => port !== null && typeof port === 'object'
        && portMatchesIdentity(port, requestedStableId));
    if (requestedPath === null && identityMatches.length === 1) {
      catalogIdentity = identityMatches[0];
    }
    const catalogStableId = catalogIdentity !== null ? portIdentity(catalogIdentity) : null;
    const canonicalMatchedIdentity = identityMatches.length > 0 ? portIdentity(identityMatches[0]) : null;
    const catalogMatchesRequested = catalogIdentity !== null && requestedStableId !== null
      && portMatchesIdentity(catalogIdentity, requestedStableId);
    if (requestedStableId !== null && catalogIdentity !== null) {
      if (catalogStableId !== null && isStrongIdentity(catalogStableId) && !catalogMatchesRequested) {
        throw new SerialSessionError(
          DEVICE_WAIT_CODES.ambiguous,
          `端口 ${path} 当前设备身份为 ${catalogStableId}，与请求的 ${requestedStableId} 不符`,
          { path, stableId: requestedStableId, actualStableId: catalogStableId },
        );
      }
    }
    const requestedIsStrong = requestedStableId !== null && isStrongIdentity(requestedStableId);
    const strongStableId = requestedIsStrong
      ? (canonicalMatchedIdentity
        ?? (catalogMatchesRequested && catalogStableId !== null ? catalogStableId : null)
        ?? requestedStableId)
      : null;
    const effectiveStableId = strongStableId
      ?? (catalogStableId !== null && isStrongIdentity(catalogStableId) ? catalogStableId : null);
    // 显式强身份（含按路径/目录解析出的强身份）在打开前就要求整份目录里身份与端口
    // 双向唯一：同身份多路径或目标路径上另有记录都直接拒绝，不建会话也不进自动接管。
    if (effectiveStableId !== null && catalogPorts.length > 0) {
      const resolution = resolveUniquePort(catalogPorts, { stableId: effectiveStableId });
      if (resolution.status === 'ambiguous') {
        throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, `设备身份 ${effectiveStableId} 存在冲突，无法自动选择`);
      }
    }
    // PR-1b P1：目录枚举等异步等待结束后、占位/建会话/打开串口前同步复核设备接管状态。
    if (typeof beforeSubmit === 'function') {
      beforeSubmit({
        path: requestedPath ?? catalogIdentity?.path ?? (hasPath ? path : null),
        stableId: effectiveStableId ?? requestedStableId,
        targetDeviceId,
        workspaceDevSessionId,
        catalogIdentity,
      });
    }

    // 并发打开按解析后的规范目标占位：COM7、COM7+A、仅 A 指向同一台设备时只产出一个
    // 会话；原始参数不同（是否带 path/stableId）不再各开一条。目录未确认端口、只带
    // 显式强身份的请求把 path 纳入键，避免跨端口请求被静默并到另一个端口。
    const targetKey = `${guardScope.level}\u0000${projectKeyResolved}\u0000${effectiveStableId !== null
      ? `id:${effectiveStableId}${requestedPath !== null && catalogIdentity === null ? `\u0000path:${requestedPath}` : ''}`
      : `path:${requestedPath ?? ''}`}`;
    const existingTarget = this.#openTargets.get(targetKey);
    if (existingTarget !== undefined) {
      const session = await existingTarget;
      if (typeof beforeSubmit === 'function') {
        const info = identityOf(session);
        beforeSubmit({
          path: info.path ?? requestedPath ?? catalogIdentity?.path ?? null,
          stableId: info.stableId ?? effectiveStableId ?? requestedStableId,
          targetDeviceId,
          workspaceDevSessionId,
          catalogIdentity,
        });
      }
      this.#settleSerialPersistentReuse({
        session,
        topicSessionId: topicSessionId ?? null,
        projectKey: projectKeyResolved,
        operator: this.#persistentOperator({ origin, channel, agent }),
      });
      return session;
    }
    const targetPromise = this.#openTarget({
      path, baudRate, kind, stableIdValue, maxLines, maxBytes,
      dataBits, parity, stopBits, flow, rts, dtr,
      absenceTimeoutMs, reconnectDelaysMs, waitForDeviceMs,
      channel, origin, dshSessionId, projectKey, createdAt, name, agent,
      guardScope, projectKeyResolved, hasPath, requestedPath,
      catalogPorts, catalogIdentity, strongStableId, effectiveStableId,
      targetDeviceId, workspaceDevSessionId,
      topicSessionId: topicSessionId ?? null,
      beforeSubmit,
    });
    this.#openTargets.set(targetKey, targetPromise);
    try {
      return await targetPromise;
    } finally {
      if (this.#openTargets.get(targetKey) === targetPromise) this.#openTargets.delete(targetKey);
    }
  }

  async #openTarget({
    path, baudRate, kind, stableIdValue, maxLines, maxBytes,
    dataBits, parity, stopBits, flow, rts, dtr,
    absenceTimeoutMs, reconnectDelaysMs, waitForDeviceMs,
    channel, origin, dshSessionId, projectKey, createdAt, name, agent,
    guardScope, projectKeyResolved, hasPath, requestedPath,
    catalogPorts, catalogIdentity, strongStableId, effectiveStableId,
    targetDeviceId: requestedTargetDeviceId,
    workspaceDevSessionId,
    topicSessionId = null,
    beforeSubmit = null,
  }) {
    if (this.#disposed) {
      throw new SerialSessionError('session/closed', 'service was disposed while opening');
    }
    // 持久对象身份与显式主题归属在打开任何端口之前校验（无效主题不占设备、不建轮次）。
    const persistentIdentity = persistentSerialIdentity({
      stableId: effectiveStableId,
      targetDeviceId: requestedTargetDeviceId,
    });
    if (topicSessionId !== null) {
      try {
        this.#persistent.resolveOpenSession({
          projectKey: projectKeyResolved,
          objectKey: persistentIdentity.objectKey,
          topicSessionId,
          role: CHANNEL_ROLE.SERIAL,
        });
      } catch (error) {
        throw new SerialSessionError(
          'session/validation-failed',
          error instanceof Error ? error.message : String(error),
          { reason: 'persistent-topic-invalid' },
        );
      }
    }
    // 目录 await 之后重新读注册表：同一轮扫描里先完成的打开已经登记，不能拿旧快照
    // 再建第二条会话。
    const candidateEntries = this.#registry.byRole(CHANNEL_ROLE.SERIAL, { scope: guardScope });

    const reuse = this.#findReusableSession({
      entries: candidateEntries,
      stableId: strongStableId,
      path: requestedPath,
      catalogIdentity,
      scope: guardScope,
      projectKey: projectKeyResolved,
    });
    if (reuse.conflict !== null) {
      throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, reuse.conflict.message, reuse.conflict.details);
    }
    if (reuse.session !== null) {
      if (requestedPath !== null && catalogIdentity !== null && reuse.migrated !== true) {
        const info = identityOf(reuse.session);
        if (info.path !== null && info.path !== requestedPath) {
          throw new SerialSessionError(
            DEVICE_WAIT_CODES.ambiguous,
            `会话 ${info.id} 绑定 ${info.path}，不能自动接管 ${path}`,
            { sessionId: info.id, path: info.path },
          );
        }
      }
      if (typeof beforeSubmit === 'function') {
        const info = identityOf(reuse.session);
        beforeSubmit({
          path: info.path ?? requestedPath ?? catalogIdentity?.path ?? null,
          stableId: info.stableId ?? effectiveStableId ?? requestedStableIdOf(stableIdValue),
          targetDeviceId: requestedTargetDeviceId ?? null,
          workspaceDevSessionId,
          catalogIdentity,
        });
      }
      this.#settleSerialPersistentReuse({
        session: reuse.session,
        topicSessionId,
        projectKey: projectKeyResolved,
        operator: this.#persistentOperator({ origin, channel, agent }),
      });
      return reuse.session;
    }

    if (hasPath) {
      const stale = [];
      for (const entry of candidateEntries) {
        const { id: existingId, session: existing } = entry;
        const info = identityOf(existing);
        if (info.path === null || info.path !== requestedPath) continue;
        if (this.#projectedStateOf(existingId) === 'closed') {
          stale.push(existingId);
          continue;
        }
        if (resolveProjectKey(entry.projectKey) !== projectKeyResolved) {
          // 跨项目冲突只报结构化 busy，不泄露持有者项目/会话/名字等任何细节。
          throw new SerialSessionError('port/busy', 'Serial port is busy', { reason: 'port-busy' });
        }
        throw new SerialSessionError(
          'session/already-active',
          `Serial port ${path} is already open in session ${info.id}; close it before opening it again`,
          { sessionId: info.id, path: info.path },
        );
      }
      for (const staleId of stale) await this.close(staleId, { scope: guardScope });
      if (this.#disposed) {
        throw new SerialSessionError('session/closed', 'service was disposed while opening');
      }
    }

    const sessionId = this.#uniqueSessionId();
    let resolvedKind = kind;
    let resolvedChip;
    let resolvedVendorId;
    let resolvedProductId;
    if (catalogIdentity !== null) {
      if ((resolvedKind === undefined || resolvedKind === 'unknown')
        && typeof catalogIdentity.kind === 'string' && catalogIdentity.kind !== '') resolvedKind = catalogIdentity.kind;
      if (typeof catalogIdentity.chip === 'string' && catalogIdentity.chip !== '') resolvedChip = catalogIdentity.chip;
      if (typeof catalogIdentity.vendorId === 'string' && catalogIdentity.vendorId !== '') resolvedVendorId = catalogIdentity.vendorId;
      if (typeof catalogIdentity.productId === 'string' && catalogIdentity.productId !== '') resolvedProductId = catalogIdentity.productId;
    }
    const sessionOptions = {
      id: sessionId,
      path: hasPath ? path : '',
      baudRate,
      kind: resolvedKind,
      ...resolvedChip === undefined ? {} : { chip: resolvedChip },
      ...resolvedVendorId === undefined ? {} : { vendorId: resolvedVendorId },
      ...resolvedProductId === undefined ? {} : { productId: resolvedProductId },
    };

    if (effectiveStableId !== null) {
      sessionOptions.stableId = effectiveStableId;
    }
    // 任何带路径的会话（强身份或纯路径）都启用目录解析：即使首次枚举没列出该端口，
    // 后续重连也必须按当轮目录核对同路径，不能被后来出现在同路径上的另一台设备接管。
    const needsPathResolution = effectiveStableId !== null || (requestedPath !== null && this.catalog !== null);
    if (sessionOptions.resolvePort === undefined && needsPathResolution) {
      // 共享一次扫描；显式注入的 resolvePort（测试桩）原样保留。强身份与纯路径
      // 走同一份双向唯一判据（resolveUniquePort）：身份全目录唯一且所在端口唯一，
      // 打开、离线恢复、断线重连与烧录恢复期间一个答案。
      sessionOptions.resolvePort = async (generation, context = {}) => {
        if (typeof context?.isCurrent === 'function' && !context.isCurrent()) return null;
        const ports = await this.#discover({ fresh: true });
        if (typeof context?.isCurrent === 'function' && !context.isCurrent()) return null;
        const resolution = resolveUniquePort(
          ports,
          effectiveStableId !== null ? { stableId: effectiveStableId } : { path: requestedPath },
        );
        if (resolution.status === 'missing') return null;
        if (resolution.status === 'ambiguous') {
          return { ambiguous: true, matches: resolution.matches };
        }
        const port = resolution.port;
        // 目录解析出的目标可能因重连/迁移改到另一个物理端口：在驱动 open 之前把
        // 本会话持有的整组物理键扩展/占住新目标，但不删除旧键——旧句柄可能在驱动
        // 里仍未释放，要等 release 被确认且 connected 帧代次有效后再退旧键。
        // 目标已被其他持有者占用时返回 null，让会话继续等待而不是在锁外触碰驱动。
        const resolvedKeys = physicalPortResourceKeys({
          path: port.path,
          stableId: effectiveStableId,
          strongStableId,
          effectiveStableId,
          catalogIdentity: port,
        });
        if (!this.#extendPortLock(sessionId, resolvedKeys, { targetKeys: true })) return null;
        return { path: port.path, ...typeof port.baudRate === 'number' ? { baudRate: port.baudRate } : {} };
      };
    } else if (typeof sessionOptions.resolvePort === 'function') {
      // 调用方注入的 resolvePort 也必须经过同一物理锁：重连/迁移返回新目标时先扩展占位，
      // 目标被占用就返回 null 阻止驱动 open；旧键保留到 release 确认后再退。
      const injectedResolvePort = sessionOptions.resolvePort;
      sessionOptions.resolvePort = async (generation, context = {}) => {
        if (typeof context?.isCurrent === 'function' && !context.isCurrent()) return null;
        const resolved = await injectedResolvePort(generation, context);
        if (typeof context?.isCurrent === 'function' && !context.isCurrent()) return null;
        if (resolved !== null && typeof resolved === 'object' && resolved.ambiguous !== true
          && typeof resolved.path === 'string' && resolved.path.trim() !== '') {
          const keys = this.#keysForResolvedPath(sessionId, resolved.path, effectiveStableId);
          if (keys === null || !this.#extendPortLock(sessionId, keys, { targetKeys: true })) return null;
        }
        return resolved;
      };
    }
    if (maxLines !== undefined) sessionOptions.maxLines = maxLines;
    if (maxBytes !== undefined) sessionOptions.maxBytes = maxBytes;
    if (dataBits !== undefined) sessionOptions.dataBits = dataBits;
    if (parity !== undefined) sessionOptions.parity = parity;
    if (stopBits !== undefined) sessionOptions.stopBits = stopBits;
    if (flow !== undefined) sessionOptions.flow = flow;
    if (rts !== undefined) sessionOptions.rts = rts === true;
    if (dtr !== undefined) sessionOptions.dtr = dtr === true;
    if (absenceTimeoutMs !== undefined) sessionOptions.absenceTimeoutMs = absenceTimeoutMs;
    if (reconnectDelaysMs !== undefined) sessionOptions.reconnectDelaysMs = [...reconnectDelaysMs];
    if (waitForDeviceMs !== undefined) sessionOptions.waitForDeviceMs = waitForDeviceMs;

    // 在创建会话/调用驱动 open 之前，按物理端口（含别名与目录强身份）原子占位：
    // 跨项目/跨角色并发或顺序打开同一物理口只有一个能通过；失败方不建会话、不碰驱动。
    const portLockKeys = physicalPortResourceKeys({
      path: requestedPath,
      stableId: requestedStableIdOf(stableIdValue),
      strongStableId,
      catalogIdentity,
      effectiveStableId,
    });
    const portLockToken = this.#acquirePortLock(portLockKeys, {
      sessionId,
      projectKey: projectKeyResolved,
    });

    let session;
    let sessionMeta;
    let serialTargetDeviceId;
    let localHostId = '';
    let initialGeneration = 0;
    try {
      session = this.createSession(sessionOptions);
      const heldLock = this.#portLockTokens.get(sessionId);
      if (heldLock !== undefined && heldLock.token === portLockToken) heldLock.session = session;
      sessionMeta = normalizeSessionMeta({
        channel,
        origin,
        dshSessionId,
        projectKey: projectKeyResolved,
        createdAt,
        agent,
      }, this.#now);
      localHostId = executionHostDigest('local-host', sessionMeta.projectKey);
      serialTargetDeviceId = serialTargetDeviceIdOf({
        explicit: requestedTargetDeviceId,
        projectKey: sessionMeta.projectKey,
        stableId: effectiveStableId,
      });
      const separationProblem = identitySeparationProblem({
        targetDeviceId: serialTargetDeviceId,
        executionHostId: localHostId,
      });
      if (separationProblem !== null) {
        throw new SerialSessionError('session/validation-failed', separationProblem);
      }
      initialGeneration = typeof session.getGeneration === 'function' && Number.isInteger(session.getGeneration())
        ? session.getGeneration()
        : 0;
      this.#registry.add({
        devSessionId: sessionId,
        channelId: `${sessionId}:${CHANNEL_ROLE.SERIAL}`,
        role: CHANNEL_ROLE.SERIAL,
        projectKey: sessionMeta.projectKey,
        targetDeviceId: serialTargetDeviceId,
        executionHostId: localHostId,
        generation: initialGeneration,
        state: 'opening',
        session,
        meta: sessionMeta,
        ...workspaceDevSessionId === undefined ? {} : { workspaceDevSessionId },
      });
      // 串口也一样：给了名字就存进注册表，没给就按 §3.5 在打开时补 `${path} #${n}`。
      const requestedName = cleanName(name);
      if (requestedName !== null) this.#registry.setName(sessionId, requestedName);
      else this.#assignFallbackName(sessionId, 'serial', sessionOptions.path || 'serial');
    } catch (error) {
      this.#releasePortLock(sessionId, portLockToken);
      throw error;
    }

    // 每个等待点后都复核：占位仍在、注册仍是这条、没有被关闭/销毁。
    const openAborted = () => this.#disposed
      || this.#closingFor.has(sessionId)
      || this.#registry.session(sessionId, { scope: GLOBAL_SCOPE }) !== session;

    // T1（（无）→ opening）：**受理即发**——id 已分配、名字已定、投影已经能拼出来了。
    // 放在 `session.open()` 之前，慢开期间壳就有"打开中"那一行；失败时 T1 → T3 → E7 收尾。
    this.#announceOpening(sessionId);

    let transportOpenAttempted = false;
    const attemptsBeforeOpen = typeof session.getAttempt === 'function' ? session.getAttempt() : 0;
    try {
      // 先挂落盘，再开端口：打开瞬间的 boot log 也必须进文件。
      const writer = await this.#archive.attach({
        session,
        sessionId,
        projectKey: resolveProjectKey(sessionMeta.projectKey),
        path: sessionOptions.path,
        baudRate,
        createdAt: sessionMeta.createdAt,
        devSessionId: sessionId,
        targetDeviceId: serialTargetDeviceId,
        now: this.#now,
      });
      if (openAborted()) {
        throw new SerialSessionError('session/closed', `Session ${sessionId} was closed or disposed while opening`);
      }
      // 与落盘同理：先挂行观测钩子再 open()，打开瞬间到达的启动日志也进入证据时间线；
      // 此时行游标从当前 totalLines 起算、忽略 attach 时的历史 snapshot，不会重复也不会漏行。
      this.#attachLineTap(sessionId, session);
      // PR-1b P1-1：归档 attach 异步等待之后、并下传到 SerialSession.open() 内每次
      // #resolveTarget 枚举后、transport.open() 之前同步复核设备接管状态；
      // 若在 transport.open() 前被拦截，session.getAttempt() 不递增，catch 立即释放物理锁并清理注册表。
      const openBeforeSubmit = typeof beforeSubmit === 'function'
        ? (resolvedTarget = null) => beforeSubmit({
          path: resolvedTarget?.path ?? (sessionOptions.path || requestedPath || catalogIdentity?.path || null),
          stableId: resolvedTarget?.stableId ?? effectiveStableId ?? requestedStableIdOf(stableIdValue),
          targetDeviceId: serialTargetDeviceId ?? requestedTargetDeviceId ?? null,
          workspaceDevSessionId,
          catalogIdentity,
        })
        : null;
      if (openBeforeSubmit !== null) openBeforeSubmit();
      // 离线可建会话：open() 返回 preserved waiting-device 时仍算打开成功，
      // 保留 id、日志与订阅，由 Host 自动恢复。
      transportOpenAttempted = true;
      await (openBeforeSubmit === null ? session.open() : session.open({ beforeSubmit: openBeforeSubmit }));
      if (openAborted()) {
        throw new SerialSessionError('session/closed', `Session ${sessionId} was closed or disposed while opening`);
      }
      this.#startPresenceWatch();
      const info = typeof session.getInfo === 'function' ? session.getInfo() : {};
      // 会话在 open 里才解析出真实端口；补一次 meta，不拖慢落盘。
      if (writer !== null && typeof writer.updateMeta === 'function') {
        await writer.updateMeta({ path: info.path ?? sessionOptions.path, baudRate: info.baudRate ?? baudRate });
      }
      if (openAborted()) {
        throw new SerialSessionError('session/closed', `Session ${sessionId} was closed or disposed while opening`);
      }
      const observedSessionGeneration = typeof session.getGeneration === 'function'
        && Number.isInteger(session.getGeneration())
        ? session.getGeneration()
        : initialGeneration;
      const roundGeneration = Math.max(
        initialGeneration,
        Number.isInteger(info.generation) ? info.generation : 0,
        observedSessionGeneration,
      );
      const roundName = this.#nameOf(sessionId, 'serial', (info.path ?? sessionOptions.path) || 'serial');
      this.#recordPersistentOpen({
        runtimeSessionId: sessionId,
        projectKey: sessionMeta.projectKey,
        identity: persistentIdentity,
        topicSessionId,
        role: CHANNEL_ROLE.SERIAL,
        targetDeviceId: serialTargetDeviceId,
        executionHostId: localHostId,
        channelId: `${sessionId}:${CHANNEL_ROLE.SERIAL}`,
        archive: this.#persistentArchiveOf(writer, {
          sessionId,
          channelId: `${sessionId}:${CHANNEL_ROLE.SERIAL}`,
        }),
        display: {
          name: roundName,
          path: info.path ?? sessionOptions.path ?? '',
          baudRate: info.baudRate ?? baudRate,
          stableId: effectiveStableId ?? (typeof info.stableId === 'string' ? info.stableId : null),
          kind: resolvedKind ?? null,
        },
        operator: this.#persistentOperator({ origin: sessionMeta.origin ?? origin, channel, agent: sessionMeta.agent ?? agent }),
        dshSessionId: sessionMeta.dshSessionId ?? null,
        generation: roundGeneration,
      });
      // T2（opening → open）：会话已建立（在线或离线保留）。
      this.#announceOpened(sessionId);
      return session;
    } catch (error) {
      const stillRegistered = this.#registry.session(sessionId, { scope: GLOBAL_SCOPE }) === session;
      const closing = this.#closingFor.has(sessionId);
      // 统一失败收尾：只有确认 transport 从未打开或已关闭，才释放全部物理键。
      // 打开已尝试（session.open 被调用）时先等 session.close() 证实关闭；close 抛错
      // 或卡住期间锁必须继续持有，失败后隔离占用，绝不让其他项目在此期间触碰驱动。
      // 若是取消路径上已经有一个关闭在飞，直接共享它的结果，避免双重 close 误判状态。
      const actualTransportAttempted = transportOpenAttempted
        && (typeof session.getAttempt !== 'function' || session.getAttempt() > attemptsBeforeOpen);
      if (!actualTransportAttempted) {
        this.#releasePortLock(sessionId, portLockToken);
      } else {
        const inflightClose = closing ? this.#inflight.get(sessionId) : undefined;
        let closed = false;
        if (inflightClose !== undefined) {
          try {
            await inflightClose;
            closed = true;
          } catch {
            closed = false;
          }
        } else {
          closed = await this.#confirmTransportClosed(session);
        }
        if (closed) {
          this.#releasePortLock(sessionId, portLockToken);
        } else {
          this.#quarantinePortLock(sessionId, portLockToken);
          const quarantined = this.#portLockTokens.get(sessionId);
          if (quarantined !== undefined && quarantined.token === portLockToken) quarantined.abandoned = true;
        }
      }
      if (stillRegistered && !closing && !this.#disposed) {
        // T3：先把失败投影发出去、**再**移除——移除之后事件里就没有这条会话可带了。
        const failedEntry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
        this.#announceError(sessionId, error);
        this.#endClosing(sessionId);
        const closedData = this.#closedEventData(sessionId, this.#now(), { entry: failedEntry });
        this.#registry.remove(sessionId);
        this.#detachLineTap(sessionId);
        // 打开失败：写入器要收尾，否则它会留在活动表里、永远挡着清理。
        // 硬件释放已在上方 transportOpenAttempted 分支经 #confirmTransportClosed 统一确认
        // （成功释放物理锁 / 失败隔离占用），持久降级也不能绕过物理锁状态重复 close。
        await this.#archive.close(sessionId);
        // 失败打开也要给事件面一个终点：树只按 E7 删行，少了这一帧，失败会话的
        // opening/error 投影会在树上留一行红点残影，而注册表已删、sessions.close 也找不到它。
        this.#publish('session.closed', closedData);
      } else {
        // 关闭/销毁期间被取消的打开：不再发迟到事件，只收尾已创建的会话与写入器。
        // transport 的关闭确认已在上方统一处理；失败时锁保持隔离占用。
        this.#detachLineTap(sessionId);
        await this.#archive.close(sessionId);
        if (stillRegistered) {
          this.#endClosing(sessionId);
          this.#registry.remove(sessionId);
        }
      }
      throw error;
    } finally {
      // 无论成败，这条打开都不再在飞（`#announceError` 里已清一次，这里是兜底）。
      this.#openingFor.delete(sessionId);
    }
  }

  /**
   * 有限记录端口上下线规律（按稳定身份的有界环形记录，按需查询，不持续高频扫描）。
   * 每次目录查询顺带结算一次；只保留最近 64 次迁移与 128 个身份，内存有界。
   */
  #notePortObservation(ports) {
    if (!Array.isArray(ports)) return;
    const now = this.#now();
    const seen = new Map();
    for (const port of ports) {
      if (port === null || typeof port !== 'object') continue;
      const stableIdentity = portIdentity(port);
      const stableId = stableIdentity !== null && isStrongIdentity(stableIdentity) ? stableIdentity : null;
      const path = typeof port.path === 'string' && port.path.length > 0 ? port.path : null;
      if (stableId === null || path === null) continue;
      seen.set(stableId, path);
      let record = this.#discoveryHistory.get(stableId);
      if (record === undefined) {
        if (this.#discoveryHistory.size >= MAX_DISCOVERY_IDENTITIES) {
          const oldest = this.#discoveryHistory.keys().next().value;
          this.#discoveryHistory.delete(oldest);
        }
        record = { firstSeen: now, lastSeen: now, appearances: 0, disappearances: 0, lastPath: path, transitions: [] };
        this.#discoveryHistory.set(stableId, record);
      }
      const changed = record.lastPath.toUpperCase() !== path.toUpperCase();
      if (record.transitions.length === 0 || changed || record.transitions.at(-1).present !== true) {
        record.appearances += 1;
        record.transitions.push({ at: now, present: true, path });
        if (record.transitions.length > MAX_DISCOVERY_TRANSITIONS) record.transitions.shift();
      }
      record.lastSeen = now;
      record.lastPath = path;
    }
    for (const [stableId, record] of this.#discoveryHistory) {
      if (seen.has(stableId)) continue;
      if (record.transitions.length > 0 && record.transitions.at(-1).present === false) continue;
      record.disappearances += 1;
      record.transitions.push({ at: now, present: false, path: record.lastPath });
      if (record.transitions.length > MAX_DISCOVERY_TRANSITIONS) record.transitions.shift();
    }
  }

  /**
   * 当前 Channel 的权威 generation（内部查询）：证据/设备层按此过滤迟到事件与未来事件。
   * 会话关闭移除后返回 null，由调用方回退到其已记录代次。
   */
  channelGenerationOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    return entry === null ? null : entry.generation;
  }

  /** 操作计划/锁内重验用的绑定摘要（targetDeviceId/channelId/generation）。 */
  operationBindingOf(sessionId, { scope } = {}) {
    const resolved = requireScope(scope);
    const entry = this.#registry.get(sessionId, { scope: resolved });
    if (entry === null) return null;
    return Object.freeze({
      targetDeviceId: entry.targetDeviceId,
      channelId: entry.channelId,
      generation: entry.generation,
    });
  }

  /**
   * 只读设备/工作区归属摘要（供跨传输接管冲突面判定使用）。
   * 必须显式带 scope，越界或不存在返回 null，不泄露跨项目会话。
   */
  sessionDeviceIdentity(sessionId, { scope } = {}) {
    const resolved = requireScope(scope);
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const entry = this.#registry.get(sessionId, { scope: resolved });
    if (entry === null) return null;
    const session = entry.session;
    const info = typeof session?.getInfo === 'function' ? session.getInfo() : null;
    const identity = typeof session?.getIdentity === 'function' ? session.getIdentity() : null;
    const stableId = info?.stableId ?? identity?.stableId ?? null;
    const path = typeof info?.path === 'string' && info.path !== ''
      ? info.path
      : (typeof session?.path === 'string' && session.path !== '' ? session.path : null);
    const physicalKeys = this.#portLock.keysOf(sessionId);
    return Object.freeze({
      sessionId: entry.id,
      devSessionId: entry.devSessionId,
      workspaceDevSessionId: entry.workspaceDevSessionId ?? entry.devSessionId,
      projectKey: entry.projectKey,
      role: entry.role,
      targetDeviceId: entry.targetDeviceId ?? null,
      path,
      stableId: typeof stableId === 'string' && stableId.trim() !== '' ? stableId.trim() : null,
      physicalKeys: Object.freeze(physicalKeys),
    });
  }

  /** 按需读取某个稳定身份的上下线规律记录（有界），不触发端口扫描。 */
  getDiscoveryHistory(stableId) {
    if (typeof stableId !== 'string' || stableId === '') return null;
    const record = this.#discoveryHistory.get(stableId);
    if (record === undefined) return null;
    return {
      stableId,
      firstSeen: record.firstSeen,
      lastSeen: record.lastSeen,
      appearances: record.appearances,
      disappearances: record.disappearances,
      lastPath: record.lastPath,
      transitions: record.transitions.map((entry) => ({ ...entry })),
    };
  }

  /** 当前有限记录的全部稳定身份（按需查询用），只读副本。 */
  listDiscoveryHistory() {
    return [...this.#discoveryHistory.keys()].map((id) => this.getDiscoveryHistory(id));
  }

  /**
   * 优先按项目作用域 + 历史身份复用已有会话。身份不明或冲突时禁止自动接管，
   * 返回结构化错误让调用方显式选择，绝不静默挑一条。
   */
  #transportReleaseStateOf(session) {
    if (typeof session?.getTransportReleaseState !== 'function') return null;
    try {
      const state = session.getTransportReleaseState();
      if (state !== null && typeof state === 'object' && typeof state.released === 'boolean') return state;
    } catch {
      // Unknown release state must never be treated as released.
    }
    return null;
  }

  /**
   * Only handles whose close is confirmed can free or shrink a physical lock:
   * abandoned open-failure quarantines are removed once their session reports
   * the failed transport released; live sessions retire stale path keys once
   * their retired transports are confirmed released.
   */
  #reapReleasedPortLocks() {
    for (const [sessionId, held] of [...this.#portLockTokens]) {
      const session = held?.session ?? null;
      if (session === null || session === undefined) continue;
      const release = this.#transportReleaseStateOf(session);
      if (release === null || release.released !== true) continue;
      if (this.#portLock.isQuarantined(sessionId)) {
        if (held.abandoned === true) {
          const released = this.#portLock.releaseQuarantined(sessionId, held.token);
          if (released) this.#portLockTokens.delete(sessionId);
        }
        continue;
      }
      if (Array.isArray(held.targetKeys)) this.#retireStalePortLockKeys(sessionId, held);
    }
  }

  #retireStalePortLockKeys(sessionId, held = this.#portLockTokens.get(sessionId)) {
    if (held === undefined || !Array.isArray(held.targetKeys)) return true;
    const stale = held.keys.filter((key) => !held.targetKeys.includes(key));
    if (stale.length === 0) return true;
    const session = held.session ?? null;
    const release = this.#transportReleaseStateOf(session);
    if (release === null || release.released !== true) return false;
    const ok = this.#portLock.retire(sessionId, held.token, stale);
    if (!ok) return false;
    const staleSet = new Set(stale);
    held.keys = held.keys.filter((key) => !staleSet.has(key));
    return true;
  }

  #acquirePortLock(keys, { sessionId, projectKey }) {
    this.#reapReleasedPortLocks();
    const token = this.#portLock.acquire(keys, { ownerId: sessionId, projectKey });
    if (token === null) {
      if (!Array.isArray(keys) || keys.length === 0) return null;
      // 冲突只返回结构化 busy，不带任何持有者（项目/会话/路径）信息。
      throw new SerialSessionError('port/busy', 'Serial port is busy', { reason: 'port-busy' });
    }
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    this.#portLockTokens.set(sessionId, {
      token,
      projectKey,
      keys: uniqueKeys,
      targetKeys: uniqueKeys,
      session: null,
      abandoned: false,
    });
    return token;
  }

  #releasePortLock(sessionId, token = undefined) {
    const held = this.#portLockTokens.get(sessionId);
    const actual = token ?? held?.token;
    const released = this.#portLock.release(sessionId, actual);
    if (released && held !== undefined && (token === undefined || held.token === token)) {
      this.#portLockTokens.delete(sessionId);
    }
    return released;
  }

  #releaseConfirmedPortLock(sessionId, token = undefined) {
    const held = this.#portLockTokens.get(sessionId);
    const actual = token ?? held?.token;
    if (actual === undefined) return false;
    const released = this.#portLock.isQuarantined(sessionId)
      ? this.#portLock.releaseQuarantined(sessionId, actual)
      : this.#portLock.release(sessionId, actual);
    if (released && held !== undefined && (token === undefined || held.token === token)) {
      this.#portLockTokens.delete(sessionId);
    }
    return released;
  }

  #transportCloseConfirmed(session) {
    if (session === null || session === undefined) return true;
    if (typeof session.getTransportReleaseState !== 'function') return true;
    const release = this.#transportReleaseStateOf(session);
    return release !== null && release.released === true;
  }

  #quarantinePortLock(sessionId, token = undefined) {
    const held = this.#portLockTokens.get(sessionId);
    const actual = token ?? held?.token;
    if (actual === undefined) return false;
    return this.#portLock.quarantine(sessionId, actual);
  }

  #extendPortLock(sessionId, keys, { targetKeys = false } = {}) {
    const held = this.#portLockTokens.get(sessionId);
    if (held === undefined) return true;
    if (this.#portLock.isQuarantined(sessionId)) {
      // Only a driver-confirmed handle release lets the same owner resume
      // retrying; unquarantine keeps the existing physical keys reserved so
      // another project still cannot acquire them until close/release. An
      // active connected/flashing/resuming session still owns its live handle,
      // which getTransportReleaseState() intentionally excludes as "old".
      const sessionState = typeof held.session?.getState === 'function'
        ? held.session.getState()
        : null;
      if (sessionState === 'connected' || sessionState === 'flashing' || sessionState === 'resuming') {
        return false;
      }
      if (!this.#transportCloseConfirmed(held.session)) return false;
      if (typeof this.#portLock.unquarantine !== 'function'
        || !this.#portLock.unquarantine(sessionId, held.token)) return false;
    }
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    if (uniqueKeys.length === 0) return false;
    const ok = this.#portLock.extend(sessionId, held.token, uniqueKeys);
    if (ok) {
      held.keys = [...new Set([...held.keys, ...uniqueKeys])];
      if (targetKeys) held.targetKeys = uniqueKeys;
    }
    return ok;
  }

  #keysForResolvedPath(sessionId, path, stableId = null) {
    const held = this.#portLockTokens.get(sessionId);
    if (held === undefined) return null;
    const canonical = canonicalPortPath(path);
    if (canonical === null) return null;
    const effectiveStableId = typeof stableId === 'string' && stableId !== '' ? stableId : null;
    const preservedIdentity = held.keys.filter((key) => key.startsWith('id:'));
    return [...new Set([
      ...preservedIdentity,
      ...physicalPortResourceKeys({
        path,
        stableId: effectiveStableId,
        strongStableId: effectiveStableId,
        effectiveStableId,
      }),
    ])];
  }

  #handleConnectedPortPath(sessionId, path, session, generation = undefined) {
    const held = this.#portLockTokens.get(sessionId);
    if (held === undefined) return true;
    if (Number.isInteger(generation)) {
      const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
      if (entry === null || entry.generation !== generation) return false;
    }
    const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
    const stableId = typeof info?.stableId === 'string' && info.stableId !== '' ? info.stableId : null;
    const keys = this.#keysForResolvedPath(sessionId, path, stableId);
    if (keys === null || !this.#extendPortLock(sessionId, keys, { targetKeys: true })) return false;
    // Retire is attempted now when release is already confirmed; if the old
    // handle is still held the old keys stay locked and a later reap retires
    // them only after the session reports the real release.
    this.#retireStalePortLockKeys(sessionId, held);
    return true;
  }

  /** 等待 session.close() 证实 transport 已释放；任何异常/缺失都视为未知状态。 */
  async #confirmTransportClosed(session) {
    if (session === null || session === undefined) return false;
    if (typeof session.close === 'function') {
      try {
        await session.close();
      } catch {
        return false;
      }
      const release = this.#transportReleaseStateOf(session);
      return release === null || release.released === true;
    }
    try {
      return typeof session.getState === 'function' && session.getState() === 'disconnected';
    } catch {
      return false;
    }
  }

  #findReusableSession({ entries, stableId, path, catalogIdentity, scope, projectKey }) {
    const candidates = entries.filter(({ id, session, meta }) =>
      this.#projectedStateOf(id) !== 'closed'
      && this.#closingFor.has(id) === false
      && resolveProjectKey(meta?.projectKey) === projectKey
      && session !== null && session !== undefined);
    if (candidates.length === 0) return { session: null, conflict: null };
    const normalizedPath = canonicalPortPath(path);
    const catalogStableId = catalogIdentity !== null ? portIdentity(catalogIdentity) : null;
    const strongCatalogStableId = catalogStableId !== null && isStrongIdentity(catalogStableId)
      ? catalogStableId
      : null;
    const resolvedPortMatchesCatalog = catalogIdentity !== null
      && typeof catalogIdentity.path === 'string'
      && canonicalPortPath(catalogIdentity.path) === normalizedPath;

    if (stableId !== null) {
      const exact = candidates.filter(({ session }) => sameIdentityValue(identityOf(session).stableId, stableId));
      if (exact.length > 1) {
        return {
          session: null,
          conflict: {
            message: `多个会话共享设备身份 ${stableId}，请显式指定 sessionId`,
            details: { stableId, candidates: exact.map(({ id }) => id) },
          },
        };
      }
      const pathMatch = normalizedPath === null
        ? []
        : candidates.filter(({ session }) => identityOf(session).path === normalizedPath);
      if (pathMatch.length > 0 && pathMatch.some(({ session }) => !sameIdentityValue(identityOf(session).stableId, stableId))) {
        return {
          session: null,
          conflict: {
            message: `端口 ${path} 已被会话 ${pathMatch[0].id} 占用，且设备身份与 ${stableId} 不符，请显式选择`,
            details: { stableId, sessionId: pathMatch[0].id, path },
          },
        };
      }
      if (exact.length === 1) {
        const entry = exact[0];
        const info = identityOf(entry.session);
        if (strongCatalogStableId !== null && !sameIdentityValue(strongCatalogStableId, stableId)) {
          return {
            session: null,
            conflict: {
              message: `端口 ${path} 当前设备身份为 ${strongCatalogStableId}，与会话 ${entry.id} 的 ${stableId} 不符`,
              details: { stableId: strongCatalogStableId, sessionId: entry.id, path },
            },
          };
        }
        if (normalizedPath !== null && info.path !== normalizedPath) {
          // 强身份未变的端口迁移：当轮目录确认请求端口上就是同一强身份，
          // 会话自己会按 resolvePort 跟踪设备；复用同一 ID，不是静默跨身份接管。
          if (strongCatalogStableId !== null && sameIdentityValue(strongCatalogStableId, stableId) && resolvedPortMatchesCatalog) {
            return { session: entry.session, conflict: null, migrated: true };
          }
          return {
            session: null,
            conflict: {
              message: `设备身份 ${stableId} 已绑定到会话 ${entry.id}（${info.path ?? '未知端口'}），不能自动接管 ${path}`,
              details: { stableId, sessionId: entry.id, path: info.path ?? null },
            },
          };
        }
        return { session: entry.session, conflict: null };
      }
      return { session: null, conflict: null };
    }

    // 没有显式身份：只认这一轮目录刚确认的强身份与既有会话成对匹配，
    // 纯路径身份与发现账本 lastPath 一律不用于自动接管。
    if (normalizedPath === null || strongCatalogStableId === null) return { session: null, conflict: null };
    const exact = candidates.filter(({ session }) => sameIdentityValue(identityOf(session).stableId, strongCatalogStableId));
    if (exact.length > 1) {
      return {
        session: null,
        conflict: {
          message: `多个会话共享设备身份 ${strongCatalogStableId}，请显式指定 sessionId`,
          details: { stableId: strongCatalogStableId, candidates: exact.map(({ id }) => id) },
        },
      };
    }
    if (exact.length === 1) {
      const info = identityOf(exact[0].session);
      if (info.path !== null && info.path !== normalizedPath) {
        return {
          session: null,
          conflict: {
            message: `设备身份 ${strongCatalogStableId} 已绑定到会话 ${exact[0].id}（${info.path}），不能自动接管 ${path}`,
            details: { stableId: strongCatalogStableId, sessionId: exact[0].id, path: info.path },
          },
        };
      }
      return { session: exact[0].session, conflict: null };
    }
    return { session: null, conflict: null };
  }

  /**
   * Find a serial session by id, by stable id, or as "the latest one in this
   * scope". This is the only place that answers "which serial session?", so the
   * scope cannot be forgotten by one of the callers.
   *
   * It never returns an SSH session: a serial action addresses a serial port.
   *
   * @param {{ sessionId?: string, stableId?: string, scope: object }} options
   * @returns {SerialSession | null}
   */
  findSerialSession({ sessionId, stableId, scope } = {}) {
    const resolved = requireScope(scope);
    if (typeof sessionId === 'string' && sessionId.length > 0) {
      return this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SERIAL, { scope: resolved });
    }
    if (typeof stableId === 'string' && stableId.length > 0) {
      const requested = requestedStableIdOf(stableId);
      const matches = [];
      for (const { session } of this.#registry.byRole(CHANNEL_ROLE.SERIAL, { scope: resolved })) {
        const info = typeof session.getInfo === 'function' ? session.getInfo() : null;
        if (sameIdentityValue(info?.stableId, requested)) matches.push(session);
      }
      if (matches.length > 1) {
        throw new SerialSessionError(DEVICE_WAIT_CODES.ambiguous, `Multiple serial sessions share stableId ${stableId}`);
      }
      return matches[0] ?? null;
    }
    // RFC §1.3：禁止「默认最新会话」。没有显式 sessionId / stableId 就没有目标。
    return null;
  }

  /**
   * Report a device loss that happened during a flash operation so an
   * intermittent session can move to waiting-device instead of tearing down.
   * RFC §1.3：必须显式给出 sessionId，禁止默认最新会话。
   */
  async noteDeviceLost(reason, { sessionId, scope } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const session = this.findSerialSession({ sessionId, scope });
    if (session === null) return null;
    if (typeof session.noteDeviceLost === 'function') await session.noteDeviceLost(reason);
    return session;
  }

  /**
   * Open a real SSH terminal session (raw PTY + xterm.js) from **already-resolved**
   * parameters. Deciding whether a request is a profile, a first install, a
   * reinstall or a direct connection belongs to `host/ssh-connect.js`; this method
   * only builds the session and registers it in the scope it was handed.
   *
   * Sessions live in the same map as serial sessions so session/list, close, and
   * transcript readers keep one id space.
   *
   * @param {{
   *   host: string,
   *   user: string,
   *   port?: number,
   *   identityFile?: string,
   *   password?: string,
   *   privateKey?: Buffer | string,
   *   hostVerifier?: (fingerprint: string) => Promise<boolean>,
   *   connectTimeoutMs?: number,
   *   cols?: number,
   *   rows?: number,
   *   term?: string,
   *   name?: string,
   *   maxLines?: number,
   *   maxBytes?: number,
   *   maxRawBytes?: number,
   *   maxRawChunks?: number,
   *   origin?: 'human' | 'ai',
   *   channel?: 'panel' | 'cli' | 'tool',
   *   profileId?: string,
   *   scope?: { level: string, projectKey: string },
   *   dshSessionId?: string,
   *   projectKey?: string,
   * }} options
   * @returns {Promise<SshTerminalSession>}
   */
  async openSshTerminal(options = {}) {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new SshTerminalError('ssh/validation-failed', 'ssh terminal open options must be an object');
    }
    for (const name of ['maxLines', 'maxBytes', 'maxRawBytes', 'maxRawChunks']) {
      const value = options[name];
      if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
        throw new SshTerminalError('ssh/validation-failed', `${name} must be a positive integer`);
      }
    }
    const scope = this.#sshScopeOf(options);
    let resolvedProjectKey;
    try {
      const explicitProject = typeof options.projectKey === 'string' && options.projectKey.trim() !== ''
        ? options.projectKey
        : scope?.projectKey;
      resolvedProjectKey = resolveProjectKey(
        scope !== null && scope.level === 'project' ? scope.projectKey : explicitProject,
      );
    } catch (error) {
      throw new SshTerminalError('ssh/validation-failed', error instanceof Error ? error.message : String(error));
    }
    const normalized = normalizeSshOptions(options);
    let requestedSshTopicSessionId = null;
    if (options.topicSessionId !== undefined && options.topicSessionId !== null) {
      if (typeof options.topicSessionId !== 'string' || options.topicSessionId.trim() === '') {
        throw new SshTerminalError('ssh/validation-failed', 'topicSessionId 必须是非空字符串');
      }
      requestedSshTopicSessionId = options.topicSessionId.trim();
    }
    const sshIdentity = persistentSshIdentity({
      host: normalized.host,
      port: normalized.port ?? 22,
      user: normalized.user,
      hostKeyFingerprint: options.hostKeyFingerprint ?? null,
    });
    if (requestedSshTopicSessionId !== null) {
      try {
        this.#persistent.resolveOpenSession({
          projectKey: resolvedProjectKey,
          objectKey: sshIdentity.objectKey,
          topicSessionId: requestedSshTopicSessionId,
          role: CHANNEL_ROLE.SSH,
        });
      } catch (error) {
        throw new SshTerminalError('ssh/validation-failed', error instanceof Error ? error.message : String(error));
      }
    }
    if (options.workspaceDevSessionId !== undefined
      && (typeof options.workspaceDevSessionId !== 'string' || options.workspaceDevSessionId.trim() === ''
        || this.#registry.resolveByWorkspace(options.workspaceDevSessionId.trim(), { scope: { level: 'project', projectKey: resolvedProjectKey } }) === null)) {
      throw new SshTerminalError('ssh/validation-failed', 'workspaceDevSessionId 必须是同项目已存在的会话 id');
    }
    // 身份分离（RFC §1.3）：SSH 主机是 executionHostId；targetDeviceId 只能来自已确认的
    // MCU/板卡逻辑身份（未确认就是 null），绝不拿 host/port/profile/COM/stableId 冒充。
    const sshTargetDeviceId = options.targetDeviceId === undefined ? null : options.targetDeviceId;
    const targetProblem = targetDeviceIdProblem(sshTargetDeviceId);
    if (targetProblem !== null) {
      throw new SshTerminalError('ssh/validation-failed', targetProblem);
    }
    let sshExecutionHostId;
    if (options.executionHostId !== undefined && options.executionHostId !== null) {
      if (typeof options.executionHostId !== 'string' || options.executionHostId.trim() === '') {
        throw new SshTerminalError('ssh/validation-failed', 'executionHostId 必须是非空字符串');
      }
      sshExecutionHostId = options.executionHostId.trim();
    } else {
      const hostDetail = `${String(normalized.host ?? '')}\u0000${String(normalized.port ?? 22)}`;
      sshExecutionHostId = executionHostDigest('ssh-host', resolvedProjectKey, hostDetail);
    }
    const hostProblem = executionHostIdProblem(sshExecutionHostId);
    if (hostProblem !== null) {
      throw new SshTerminalError('ssh/validation-failed', `executionHostId: ${hostProblem}`);
    }
    const separationProblem = identitySeparationProblem({
      targetDeviceId: sshTargetDeviceId,
      executionHostId: sshExecutionHostId,
    });
    if (separationProblem !== null) {
      throw new SshTerminalError('ssh/validation-failed', separationProblem);
    }
    const sessionId = this.#uniqueSessionIdFor(this.sshIdFactory);
    // §3.5：打开方给的名字去掉控制字符后存进注册表；没给就不在这里现拼兜底名，
    // 投影时由 #nameOf 补 `${user}@${host}:${port} #${n}`——旧的 `${user}@${host} · ${id}` 退役。
    const requestedName = cleanName(options.name);
    const sessionOptions = { id: sessionId, ...normalized };
    if (requestedName !== null) sessionOptions.name = requestedName;
    for (const name of ['maxLines', 'maxBytes', 'maxRawBytes', 'maxRawChunks']) {
      if (options[name] !== undefined) sessionOptions[name] = options[name];
    }
    if (typeof options.term === 'string' && options.term !== '') sessionOptions.term = options.term;
    if (options.privateKey !== undefined) sessionOptions.privateKey = options.privateKey;
    if (options.hostVerifier !== undefined) sessionOptions.hostVerifier = options.hostVerifier;
    if (typeof options.profileId === 'string' && options.profileId.length > 0) {
      sessionOptions.profileId = options.profileId;
    }
    if (this.#commandGuard !== null) sessionOptions.commandGuard = this.#commandGuard;
    const session = this.createSshTerminalSession(sessionOptions);
    const sshMeta = normalizeSessionMeta({
      channel: options.channel,
      origin: options.origin,
      dshSessionId: scope?.dshSessionId ?? options.dshSessionId,
      projectKey: resolvedProjectKey,
      createdAt: options.createdAt,
      agent: options.agent,
    }, this.#now);
    const sshInitialGeneration = typeof session.getGeneration === 'function' && Number.isInteger(session.getGeneration())
      ? session.getGeneration()
      : 0;
    this.#registry.add({
      devSessionId: sessionId,
      channelId: `${sessionId}:${CHANNEL_ROLE.SSH}`,
      role: CHANNEL_ROLE.SSH,
      projectKey: sshMeta.projectKey,
      targetDeviceId: sshTargetDeviceId,
      executionHostId: sshExecutionHostId,
      generation: sshInitialGeneration,
      state: 'opening',
      session,
      meta: sshMeta,
      ...typeof options.workspaceDevSessionId === 'string' && options.workspaceDevSessionId.trim() !== ''
        ? { workspaceDevSessionId: options.workspaceDevSessionId.trim() }
        : {},
    });
    // 打开方给的名字存进注册表（§3.5 存储值是 1–40），投影与改名读同一份；
    // 没给就在打开时补 `${user}@${host}:${port} #${n}`，不等到第一次列表才发号。
    if (requestedName !== null) this.#registry.setName(sessionId, requestedName);
    else this.#assignFallbackName(sessionId, 'ssh', `${normalized.user}@${normalized.host}:${normalized.port ?? 22}`);

    // T1（（无）→ opening）：与串口同一条迁移，**受理即发**。不发的后果是壳树只在下一次
    // 重连/重置时才看见这条会话——MCP 或面板新开的 SSH 会话不会实时出现在列表里。
    this.#announceOpening(sessionId);

    try {
      // 先挂唯一归档写入器，再开 PTY：连接瞬间的转录行与原始字节都进有界归档；
      // 打不开/写满只记账（不暂停 SSH 读取）。
      const sshChannelId = `${sessionId}:${CHANNEL_ROLE.SSH}`;
      const sshInfo = typeof session.getInfo === 'function' ? (session.getInfo() ?? {}) : {};
      const sshWriter = await this.#archive.attach({
        session,
        sessionId,
        projectKey: resolveProjectKey(sshMeta.projectKey),
        path: `${String(sshInfo.user ?? normalized.user ?? '')}@${String(sshInfo.host ?? normalized.host ?? '')}:${sshInfo.port ?? normalized.port ?? 22}`,
        createdAt: sshMeta.createdAt,
        kind: 'ssh',
        source: 'ssh',
        channelId: sshChannelId,
        generation: sshInitialGeneration,
        devSessionId: sessionId,
        targetDeviceId: sshTargetDeviceId,
        now: this.#now,
      });
      if (sshWriter !== null) {
        if (typeof sshWriter.updateMeta === 'function') {
          await sshWriter.updateMeta({
            host: sshInfo.host ?? normalized.host,
            user: sshInfo.user ?? normalized.user,
            port: sshInfo.port ?? normalized.port ?? 22,
            name: requestedName ?? sshInfo.name,
            label: sshInfo.label ?? session.label,
            cols: sshInfo.cols ?? session.cols,
            rows: sshInfo.rows ?? session.rows,
            origin: sshMeta.origin ?? options.origin ?? 'human',
          });
        }
      }
      // PR-1b P1：归档 attach/updateMeta 异步等待结束后、提交 session.open() 前同步复核接管状态。
      if (typeof options.beforeSubmit === 'function') options.beforeSubmit();
      await session.open();
      const resolvedSshHost = sshInfo.host ?? normalized.host;
      const resolvedSshUser = sshInfo.user ?? normalized.user;
      const resolvedSshPort = sshInfo.port ?? normalized.port ?? 22;
      const sshRoundName = this.#nameOf(sessionId, 'ssh', `${resolvedSshUser}@${resolvedSshHost}:${resolvedSshPort}`);
      this.#recordPersistentOpen({
        runtimeSessionId: sessionId,
        projectKey: sshMeta.projectKey,
        identity: sshIdentity,
        topicSessionId: requestedSshTopicSessionId,
        role: CHANNEL_ROLE.SSH,
        targetDeviceId: sshTargetDeviceId,
        executionHostId: sshExecutionHostId,
        channelId: sshChannelId,
        archive: this.#persistentArchiveOf(sshWriter, { sessionId, channelId: sshChannelId }),
        display: {
          name: sshRoundName,
          host: resolvedSshHost,
          user: resolvedSshUser,
          port: resolvedSshPort,
          label: sshInfo.label ?? `${resolvedSshUser}@${resolvedSshHost}`,
        },
        operator: this.#persistentOperator({
          origin: sshMeta.origin ?? options.origin,
          channel: options.channel,
          agent: sshMeta.agent ?? options.agent,
        }),
        dshSessionId: sshMeta.dshSessionId ?? null,
        generation: sshInitialGeneration,
      });
      // T2（opening → open）：PTY 真的连上了。
      this.#announceOpened(sessionId);
      return session;
    } catch (error) {
      // T3：先把失败投影发出去、**再**移除——移除之后事件里就没有这条会话可带了。
      this.#announceError(sessionId, error);
      this.#endClosing(sessionId);
      this.#registry.remove(sessionId);
      const sshFailedState = typeof session.getState === 'function' ? session.getState() : null;
      if (sshFailedState !== null && sshFailedState !== 'disconnected' && typeof session.close === 'function') {
        try {
          await session.close();
        } catch {
          // 持久降级等打开失败时仍须释放 SSH 硬件，不覆盖原始错误。
        }
      }
      await this.#archive.close(sessionId);
      throw error;
    }
  }

  /**
   * Subscribe to the raw terminal output stream of one SSH terminal session.
   *
   * @param {string} sessionId
   * @param {(frame: object) => void} listener
   * @param {{scope: object, screen?: boolean}} [options] `screen: true` asks for
   *   the serialized screen frame before live output and skips raw replay.
   * @returns {() => void}
   */
  subscribeTerminal(sessionId, listener, options = {}) {
    // A stream is a read: the same scope that hides a session from the list must
    // keep its output from being streamed to a caller who guessed the id.
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: requireScope(options.scope) });
    if (session === null
      || typeof session.subscribeOutput !== 'function') {
      throw new SshTerminalError('session/not-found', `No active SSH terminal session ${sessionId}`);
    }
    return session.subscribeOutput(listener, options);
  }

  /**
   * Channel 关联描述（RFC §2.4/§3.6）：按 devSessionId 或 channelId 在一个作用域内解析
   * 唯一 Channel，带 project/target/endpoint/generation 身份。串口/SSH/debug 各自保留 source。
   */
  channelDescriptor({ devSessionId = null, channelId = null, scope } = {}) {
    const resolved = requireScope(scope);
    let id = typeof devSessionId === 'string' && devSessionId !== '' ? devSessionId : null;
    let entry = id === null ? null : this.#registry.get(id, { scope: resolved });
    if (entry === null && id !== null) {
      const byKey = this.#registry.get(id, { scope: resolved });
      entry = byKey;
    }
    if (entry === null && typeof channelId === 'string' && channelId !== '') {
      const match = this.#registry.entries({ scope: resolved }).find((item) => item.channelId === channelId);
      if (match === undefined) return null;
      id = match.id;
      entry = match;
    }
    if (entry === null) return null;
    if (typeof channelId === 'string' && channelId !== '' && entry.channelId !== channelId) return null;
    const info = typeof entry.session?.getInfo === 'function' ? (entry.session.getInfo() ?? {}) : {};
    const source = entry.role === CHANNEL_ROLE.SSH
      ? 'ssh'
      : (entry.role === CHANNEL_ROLE.DEBUG ? 'debug' : 'serial');
    const archiveId = this.#archive.archiveIdOf(entry.devSessionId, () => deriveArchiveId({
      projectKey: resolveProjectKey(entry.projectKey),
      devSessionId: entry.devSessionId,
      channelId: entry.channelId,
      generation: entry.generation,
    }));
    return {
      devSessionId: entry.devSessionId,
      channelId: entry.channelId,
      role: entry.role,
      source,
      projectKey: entry.projectKey,
      targetDeviceId: entry.targetDeviceId ?? null,
      executionHostId: entry.executionHostId ?? null,
      endpointId: this.#endpointIdOf(source, info, entry),
      generation: entry.generation,
      archiveId,
      terminal: source === 'ssh',
    };
  }

  /**
   * 解析串口 Channel 的流绑定摘要（供 trace/experiment 等跨通道消费者绑定串口权威
   * generation/channelId，而非调用方自身 debug Channel 的代次）。
   * 只接受 role:'serial'；未知/非串口返回 null。
   */
  serialStreamDescriptor({ streamRef, scope } = {}) {
    const resolved = requireScope(scope);
    if (typeof streamRef !== 'string' || streamRef.trim() === '') return null;
    const id = streamRef.trim();
    let entry = this.#registry.get(id, { scope: resolved });
    if (entry === null) {
      const match = this.#registry.byRole(CHANNEL_ROLE.SERIAL, { scope: resolved })
        .find((candidate) => candidate.channelId === id);
      entry = match ?? null;
    }
    if (entry === null || entry.role !== CHANNEL_ROLE.SERIAL) return null;
    return Object.freeze({
      devSessionId: entry.devSessionId,
      channelId: entry.channelId,
      generation: entry.generation,
      source: 'serial',
    });
  }

  /**
   * 统一 Channel 订阅接缝：
   * - 串口（structured:true）：返回结构化行/状态帧，每帧带注册表当前权威 generation、
   *   devSessionId/channelId/source，data 行附带帧级权威代次；不丢 waiting-device 等状态帧。
   * - SSH：走 subscribeTerminal 二进制/控制帧。
   * - debug 等无字节行订阅面的 Channel：明确抛 SerialSessionError（不裸抛 TypeError）。
   */
  subscribeChannel(devSessionId, listener, { scope, channelId = null, screen = false, structured = false } = {}) {
    if (typeof listener !== 'function') throw new TypeError('subscribeChannel requires a listener function');
    const descriptor = this.channelDescriptor({ devSessionId, channelId, scope });
    if (descriptor === null) {
      throw new SerialSessionError('session/not-found', `No active channel ${String(devSessionId)}`);
    }
    if (descriptor.source === 'debug' || (descriptor.role !== CHANNEL_ROLE.SERIAL && descriptor.role !== CHANNEL_ROLE.SSH)) {
      throw new SerialSessionError('session/validation-failed', `Channel role ${descriptor.role} does not expose a byte/line stream`, { reason: 'channel-has-no-stream' });
    }
    const annotated = (frame) => {
      if (frame === null || typeof frame !== 'object') return;
      const authority = this.#registry.get(descriptor.devSessionId, { scope: requireScope(scope) })
        ?? this.#registry.entries({ scope: requireScope(scope) }).find((item) => item.channelId === descriptor.channelId);
      const currentGeneration = Number.isInteger(authority?.generation) ? authority.generation : frame.generation;
      try {
        if (structured && descriptor.role === CHANNEL_ROLE.SERIAL) {
          const lines = frame.type === 'data' && Array.isArray(frame.lines)
            ? frame.lines.map((line) => ({
              ...(line !== null && typeof line === 'object' ? line : {}),
              generation: currentGeneration,
              channelId: descriptor.channelId,
              devSessionId: descriptor.devSessionId,
            }))
            : undefined;
          listener({
            ...frame,
            ...(lines !== undefined ? { lines } : {}),
            devSessionId: descriptor.devSessionId,
            channelId: descriptor.channelId,
            source: 'serial',
            generation: Number.isInteger(currentGeneration) ? currentGeneration : descriptor.generation,
          });
          return;
        }
        listener({ ...descriptor, ...frame });
      } catch {
        // 订阅者异常不得打断采集路径。
      }
    };
    if (descriptor.terminal === true) {
      return this.subscribeTerminal(descriptor.devSessionId, annotated, { scope, screen });
    }
    return this.subscribe(descriptor.devSessionId, annotated, { scope });
  }

  /**
   * Read bounded-memory/backpressure counters for one SSH terminal session.
   * The values are cumulative for the session lifetime and include replay
   * limits/drops and live output skipped for slow WebSocket consumers.
   *
   * Host-internal: the id came from a lookup the caller already scoped.
   *
   * @param {string} sessionId
   * @returns {object}
   */
  getTerminalStats(sessionId) {
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE });
    if (session === null) {
      throw new SshTerminalError('session/not-found', `No active SSH terminal session ${sessionId}`);
    }
    return typeof session.getStats === 'function' ? session.getStats() : null;
  }

  /**
   * Record live output skipped for one slow terminal WebSocket consumer on the
   * owning session. Other sessions keep independent counters and buffers.
   *
   * Host-internal, like `getTerminalStats`.
   *
   * @param {string} sessionId
   * @param {number} bytes
   * @returns {boolean}
   */
  noteTerminalOutputDropped(sessionId, bytes) {
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE });
    if (session === null
      || typeof session.noteOutputDropped !== 'function') {
      return false;
    }
    return session.noteOutputDropped(bytes);
  }

  /**
   * Read a bounded headless-screen snapshot from one SSH terminal session.
   *
   * Host-internal: the id came from a lookup the caller already scoped.
   *
   * @param {string} sessionId
   * @param {{maxRows?: number, maxChars?: number}} [options]
   * @returns {Promise<object>}
   */
  async getTerminalSnapshot(sessionId, options = {}) {
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE });
    if (session === null) {
      throw new SshTerminalError(
        'session/not-found',
        `No active SSH terminal session ${String(sessionId)}; a line-log session has no screen snapshot`,
      );
    }
    if (typeof session.getScreenSnapshot !== 'function') {
      // Unreachable for a real SshTerminalSession, which always has a screen.
      // Kept because test doubles use it to stand in for a session without one;
      // removing it would mean rewriting those tests to fake a whole PTY.
      throw new SshTerminalError('ssh/screen-unavailable', `Session ${String(sessionId)} does not expose a terminal screen`);
    }
    return session.getScreenSnapshot(options);
  }

  /**
   * Write raw input bytes to one SSH terminal session as verified human input.
   *
   * F1：人类语义不再由调用方自报的 `client.kind` 决定，而由 dispatcher 验证后传入的
   * `capabilities.humanTerminalInput === true` 决定（只有 root shell 有）。任何其他
   * 调用方——包括伪装成 shell 的项目令牌——都拿不到这条路径，必须走
   * `SshTerminalSession.write(..., {source:'agent'})` 的仲裁/守卫。
   *
   * Extra options (for example `keys` or `sensitive`) pass through to
   * `SshTerminalSession.write`; the service still pins `source/actor = human`
   * once the capability check succeeds.
   *
   * @param {string} sessionId
   * @param {string | Buffer | Uint8Array} data
   * @param {{capabilities?: object, kind?: string, transcriptText?: string, keys?: string[], sensitive?: boolean}} [options]
   * @returns {Promise<{bytesWritten: number}>}
   */
  async writeTerminalInput(sessionId, data, options = {}) {
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE });
    if (session === null) {
      throw new SshTerminalError('session/not-found', `No active SSH terminal session ${sessionId}`);
    }
    const extras = options !== null && typeof options === 'object' ? { ...options } : {};
    const { capabilities, ...writeOptions } = extras;
    if (capabilities?.humanTerminalInput !== true) {
      throw new SshTerminalError(
        'host/unauthorized',
        'human terminal input requires a verified human capability',
      );
    }
    return session.write(data, { ...writeOptions, source: 'human', actor: 'human' });
  }

  /**
   * Resize one SSH terminal session.
   *
   * @param {string} sessionId
   * @param {number} cols
   * @param {number} rows
   * @returns {{cols: number, rows: number, changed: boolean}}
   */
  resizeTerminal(sessionId, cols, rows) {
    const session = this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE });
    if (session === null) {
      throw new SshTerminalError('session/not-found', `No active SSH terminal session ${sessionId}`);
    }
    return session.resize(cols, rows);
  }

  /**
   * 归档当前 SSH 终端会话（不关闭连接）：唯一写入源是 ChannelArchiveWriter。
   * 先异步排空当前写队列（不影响 SSH 读取），再从归档只读组装视图（无 ANSI/无宿主路径）。
   */
  async archiveSshTerminal(sessionId) {
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    const session = entry?.role === CHANNEL_ROLE.SSH
      ? this.#registry.sessionOfRole(sessionId, CHANNEL_ROLE.SSH, { scope: GLOBAL_SCOPE })
      : null;
    if (session === null) {
      throw new SshTerminalError('session/not-found', `No active SSH terminal session ${sessionId}`);
    }
    if (!this.#archive.available) {
      throw new SshTerminalError('ssh/archive-unavailable', 'SSH terminal archive storage is unavailable');
    }
    const writer = this.#archive.writerOf(sessionId);
    if (writer !== null && typeof writer.flush === 'function') {
      try {
        await writer.flush();
      } catch {
        // 排空失败也尽量读取已持久化部分；写入器已按 persist-failed 记账。
      }
    }
    let inputEvents = [];
    try {
      if (typeof session.getInputEvents === 'function') inputEvents = session.getInputEvents({ limit: 2000 });
    } catch {
      inputEvents = [];
    }
    const view = await readSshArchiveView({
      archive: this.#archive.archive,
      projectKey: entry?.projectKey ?? null,
      sessionId,
      inputEvents,
      requireKind: 'ssh',
    });
    if (view === null) {
      throw new SshTerminalError('ssh/archive-unavailable', 'SSH terminal archive is unavailable');
    }
    return view;
  }

  /** item195 共享物理端口锁实例（组合根注入同一实例供调试跨角色共享）。 */
  get physicalPortLock() {
    return this.#portLock;
  }

  /** 读取一个 SSH 终端归档视图（活跃或已关闭），无归档返回 null。只读，不写索引/时间线。 */
  async getSshTerminalArchive(sessionId) {
    if (!this.#archive.available) return null;
    if (typeof sessionId !== 'string' || sessionId.trim() === '') return null;
    const id = sessionId.trim();
    return readSshArchiveView({
      archive: this.#archive.archive,
      sessionId: id,
      requireKind: 'ssh',
    });
  }

  /**
   * Close the session with `sessionId`. Other sessions stay open. Returns
   * false when the id is unknown *or* out of the caller's scope: an out-of-scope
   * id must look exactly like a guessed id, so the shape is unchanged and no new
   * error code is invented.
   *
   * @param {string} sessionId
   * @param {{ scope: object }} options
   * @returns {Promise<boolean>}
   */
  async close(sessionId, { scope, actor, agent, kind, clientId } = {}) {
    const resolved = requireScope(scope);
    if (this.#registry.get(sessionId, { scope: resolved })?.role === CHANNEL_ROLE.DEBUG) {
      throw new SerialSessionError(
        'session/validation-failed',
        'Debug channel cannot be closed by sessions.close; close it with debug_session action=close',
        { reason: 'debug-close-use-debug-session' },
      );
    }
    // 单飞（§4.1 通则 2）：并发的第二次加入在飞的那次，共用结果——不叠新增关闭。
    return this.#once(sessionId, () => this.#closeOnce(sessionId, resolved, { actor, agent, kind, clientId }));
  }

  /**
   * 真正执行一次关闭。**只在 `#once` 的闸内被调用**，所以这里看到的就是唯一那次迁移。
   *
   * 迁移分三段，每段都在服务自己的迁移点发事件：
   *  ① 受理 → T4/T8/T8b：置 `closingFor`，读口看到 `closing`，发 `session.closing`；
   *  ② 成功 → T10：移除注册表，发 `session.closed`；
   *  ③ 失败 → T11（关前是 open/error）回滚到关闭前状态并发 `session.state`；
   *           T11b（关前是 opening）没有可回的状态，固定落到 `error` 且码为
   *           `session/close-failed`，发 `session.error`（§4.2 表两行）。
   */
  async #closeOnce(sessionId, scope, closeMeta = {}) {
    const entry = this.#registry.get(sessionId, { scope });
    if (entry === null) {
      const pending = this.#pendingPersistentSeals.get(sessionId);
      if (pending === undefined) return false;
      // 按原可信项目复核调用作用域：跨项目与不存在同形，拒绝且零改动。
      if (!this.#scopeAllowsPendingProject(scope, pending)) return false;
      return this.#retryPendingPersistentSeal(sessionId, pending);
    }
    // G4：debug Channel 的业务清理（断点/trace 台账/session.close）在 debug-tool-service；
    // 公开 sessions.close / SerialLogService.close 不得直接关掉 DebugSession 绕过清理并留 busy 脏状态。
    if (entry.role === CHANNEL_ROLE.DEBUG) {
      throw new SerialSessionError(
        'session/validation-failed',
        'Debug channel cannot be closed by sessions.close; close it with debug_session action=close',
        { reason: 'debug-close-use-debug-session' },
      );
    }
    const { role, session } = entry;

    const from = this.#beginClosing(sessionId);
    if (from === null) return false;
    // T4：受理关闭就是"取消在飞的打开"——`closingFor` 已经接管读口，打开标记让位。
    // 同时清掉上一次 T11 的回滚标记：这一次的起点由 `#beginClosing` 重新记。
    this.#openingFor.delete(sessionId);
    this.#rollbackFor.delete(sessionId);

    // 结束事件的代次取注册表/Channel 权威 entry.generation：session.close() 自身会递增
    // generation 取消在飞重连任务，探测/重连尝试也可能让会话内部代次漂移；观测事件必须
    // 落在注册表已建立的权威代次上，否则证据层会把它当 future 协议错误丢弃。
    const endDetail = this.#endTimelineDetailOf(sessionId, session, entry);
    let releaseUnconfirmed = false;
    try {
      try {
        await session.close();
      } catch (error) {
        releaseUnconfirmed = true;
        throw error;
      }
      const release = this.#transportReleaseStateOf(session);
      if (release !== null && release.released !== true) {
        releaseUnconfirmed = true;
        throw new SerialSessionError('session/close-failed', '串口句柄尚未确认释放，物理锁保持占用');
      }
      // 关闭顺序是硬要求：先让会话把尾巴行刷进写队列（session.close 里的 #flush），
      // 再排空队列 + fsync + 关文件，最后才记 closedAt。
      await this.#archive.close(sessionId);
    } catch (error) {
      if (releaseUnconfirmed) this.#quarantinePortLock(sessionId);
      this.#endClosing(sessionId);
      if (from === 'opening') {
        // T11b：打开被取消且关闭失败——没有"关闭前状态"可回，固定落 error。
        const failed = new SerialSessionError('session/close-failed', '打开被取消，且关闭失败');
        this.#announceError(sessionId, failed, 'session/close-failed');
      } else {
        // T11：回到关闭前状态（open 或 error）。事件带 cause，壳据此回滚那一行。
        this.#rollbackFor.set(sessionId, from);
        const projection = this.#projectionOf(sessionId);
        if (projection !== null) {
          this.#publish('session.state', {
            session: projection,
            cause: typeof error?.code === 'string' && error.code !== '' ? error.code : 'session/close-failed',
          });
        }
      }
      throw error;
    }

    // T10（closing → closed）：移除之后投影就拼不出来了，所以发完这条再清 `closingFor`。
    const closedAt = this.#now();
    const closedData = this.#closedEventData(sessionId, closedAt, { entry, detail: endDetail });
    // 关闭只释放对应连接并封对应轮次：摘要卡保留；迟到旧 close 由映射/runtime/roundId 拒绝。
    // 硬件生命周期收尾（注销、释放物理锁、解绑、事件、closing）无条件执行：持久摘要落盘失败
    // 绝不跳过清理，映射保留并记入待恢复表，再次 close 只补封轮，不重复关硬件，也不重复发
    // closed 事件；只有真正成功关闭当前会话才释放它自己的 token 占位。
    const mappingForClose = this.#persistentRoundByRuntime.get(sessionId);
    let closeGeneration = Number.isInteger(mappingForClose?.generation)
      ? mappingForClose.generation
      : (Number.isInteger(entry.generation) ? entry.generation : 0);
    if (mappingForClose !== undefined
      && typeof this.#persistent?.getRoundContext === 'function') {
      try {
        const roundContext = this.#persistent.getRoundContext(
          mappingForClose.devSessionId,
          mappingForClose.roundId,
          { scope: GLOBAL_SCOPE },
        );
        if (roundContext?.round !== null && Number.isInteger(roundContext?.round?.generation)) {
          closeGeneration = roundContext.round.generation;
        }
      } catch {
        // 读取当前轮代次失败时沿用映射/注册表权威代次，不阻断硬件关闭。
      }
    }
    const trustedProjectKey = typeof mappingForClose?.projectKey === 'string' && mappingForClose.projectKey !== ''
      ? mappingForClose.projectKey
      : (typeof entry.meta?.projectKey === 'string' && entry.meta.projectKey !== '' ? entry.meta.projectKey : null);
    const closeTarget = mappingForClose === undefined
      ? null
      : {
        runtimeSessionId: sessionId,
        projectKey: trustedProjectKey,
        devSessionId: mappingForClose.devSessionId,
        roundId: mappingForClose.roundId,
        generation: closeGeneration,
      };
    let persistentError = null;
    try {
      this.#sealPersistentRound(sessionId, {
        ...closeMeta,
        at: closedAt,
        reason: 'closed',
        fallbackMeta: entry.meta ?? null,
        target: closeTarget,
      });
      const existingPending = this.#pendingPersistentSeals.get(sessionId);
      if (existingPending !== undefined && closeTarget !== null
        && existingPending.roundId === closeTarget.roundId
        && existingPending.devSessionId === closeTarget.devSessionId) {
        this.#pendingPersistentSeals.delete(sessionId);
      }
    } catch (error) {
      persistentError = error;
      if (closeTarget !== null) {
        this.#pendingPersistentSeals.set(sessionId, {
          ...closeTarget,
          closeMeta: { ...closeMeta },
          at: closedAt,
          fallbackMeta: entry.meta ?? null,
        });
      }
    } finally {
      this.#registry.remove(sessionId);
      this.#releaseConfirmedPortLock(sessionId);
      this.#detachLineTap(sessionId);
      this.#emitSessionEnd(sessionId, endDetail);
      this.#endClosing(sessionId);
      this.#openingFor.delete(sessionId);
      this.#rollbackFor.delete(sessionId);
      this.#publish('session.closed', closedData);
    }
    if (persistentError !== null) throw this.#wrapPersistentCloseError(persistentError);
    return true;
  }

  /**
   * `sessions.retry` 的服务侧实现（§4.2 T9）：**同一 id、同一缓冲、同一名字地就地重开**。
   *
   * 之前动作层做的是"关掉旧会话 + 按端点新开一条"：新 id、新兜底名、空缓冲，事件流里还会
   * 出现 `opening→closed` 这条非法边（I1）。T9 的语义是 `session.open()` 就地重来——
   * `SerialSession.open()` 从 `error` 态可以直接再走一遍，注册表里的条目原样不动。
   *
   * @returns {Promise<object|null>} 重开后的会话对象；不在作用域内或不是 `error` 态时 `null`
   */
  async retry(sessionId, { scope, beforeSubmit = null } = {}) {
    const resolved = requireScope(scope);
    return this.#once(sessionId, () => this.#retryOnce(sessionId, resolved, beforeSubmit));
  }

  async #retryOnce(sessionId, scope, beforeSubmit = null) {
    const entry = this.#registry.get(sessionId, { scope });
    if (entry === null) return null;
    const { session } = entry;
    // I4/I6（§4.2）：只接受 `error` 起点；`open`/`closing`/`opening` 一律拒（调用方回 validation）。
    const projection = this.#projectionOf(sessionId);
    if (projection === null || projection.state !== 'error') return null;

    if (typeof beforeSubmit === 'function') beforeSubmit();
    // T9（error → opening）：受理即发，与 T1 同一个"打开中"语义。
    this.#announceOpening(sessionId);
    try {
      await (typeof beforeSubmit === 'function' ? session.open({ beforeSubmit }) : session.open());
    } catch (error) {
      // 重开失败 = 另一条 T3：id/名字/缓冲都还在，只是又落回 error。
      this.#announceError(sessionId, error);
      throw error;
    }
    this.#announceOpened(sessionId);
    return session;
  }

  /**
   * Subscribe to one open session. The session emits its snapshot before any
   * subsequent data/state frames.
   *
   * @param {string} sessionId
   * @param {(frame: object) => void} listener
   * @param {{ scope: object }} options
   * @returns {() => void}
   */
  subscribe(sessionId, listener, { scope } = {}) {
    // A stream is a session's data, so it is scoped like every other read.
    const entry = this.#registry.get(sessionId, { scope: requireScope(scope) });
    const session = entry?.session ?? null;
    if (session === null) {
      throw new SerialSessionError('session/not-found', `No active session ${sessionId}`);
    }
    if (typeof session.subscribe !== 'function') {
      throw new SerialSessionError('session/validation-failed', `Channel role ${entry.role} does not expose a line stream`, { reason: 'channel-has-no-stream' });
    }
    return session.subscribe(listener);
  }

  /**
   * Write bytes to one open session. An out-of-scope id fails exactly like an
   * unknown one: `session/not-found`.
   *
   * @param {string} sessionId
   * @param {string | Buffer | Uint8Array} data
   * @param {{ scope: object, source?: string }} options
   * @returns {Promise<{bytesWritten: number}>}
   */
  async write(sessionId, data, { scope, source = 'human', beforeSubmit = null } = {}) {
    const resolved = requireScope(scope);
    const entry = this.#registry.get(sessionId, { scope: resolved });
    const session = entry?.session ?? null;
    if (session === null) {
      throw new SerialSessionError('session/not-found', `No active session ${sessionId}`);
    }
    if (entry.role !== CHANNEL_ROLE.SERIAL && entry.role !== CHANNEL_ROLE.SSH) {
      throw new SerialSessionError('session/validation-failed', `Channel role ${entry.role} does not accept byte write`, { reason: 'channel-has-no-stream' });
    }
    // P1-3：入队前先判离线，再锁定这一代连接；出队时 Session 再核一次 generation，
    // 旧连接上的积压写入绝不会跨连接重放到新 transport。
    const state = typeof session.getState === 'function' ? session.getState() : null;
    if (state === 'waiting-device' || state === 'closed' || state === 'disconnected' || state === 'ambiguous') {
      throw new SerialSessionError(
        state === 'ambiguous' ? DEVICE_WAIT_CODES.ambiguous : 'device/offline',
        `Session ${sessionId} is offline`,
      );
    }
    const generation = typeof session.getGeneration === 'function' ? session.getGeneration() : undefined;
    const previous = this.#writeQueues.get(sessionId) ?? Promise.resolve();
    const submit = () => {
      // PR-1b P1：排队出队后、同步提交给 session.write/transport.write 前复核设备接管状态。
      if (typeof beforeSubmit === 'function') beforeSubmit({ session });
      return session.write(data, { source, ...generation === undefined ? {} : { generation } });
    };
    const run = previous.then(submit, submit);
    this.#writeQueues.set(sessionId, run.then(() => undefined, () => undefined));
    return run;
  }

  #appendWorkflow(session, text, kind, eventKind) {
    try {
      session.appendWorkflowEvent?.(text, kind, eventKind === undefined ? {} : { eventKind });
    } catch {
      // Workflow visibility must never break the operation that reported it.
    }
  }

  /** Append an AI workflow event to an explicitly addressed serial session（RFC §1.3：禁止默认最新会话）。 */
  appendWorkflowEvent(text, kind, { sessionId, scope, eventKind } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    const session = this.findSerialSession({ sessionId, scope });
    if (session === null) return;
    session.appendWorkflowEvent(text, kind, eventKind === undefined ? {} : { eventKind });
  }

  /**
   * 在独占烧录窗口内执行 `work`。目标会话由调用方显式锁定 id 与代次：
   * 挂起前绑定唯一可信身份、路径与代次；窗口结束后重新核对注册表仍是同一会话、
   * 同一路径、同一稳定身份与代次；期间被关闭、替换或身份不明的会话一律不 resume、
   * 不重连、不发迟到事件。
   *
   * @param {string} label action name used in the timeline text
   * @param {(flash: {
   *   output: (text: string) => void,
   *   event: (text: string, kind?: string) => void,
   *   markDeviceLost: (reason?: string) => void,
   *   identity: () => object,
   * }) => Promise<any>} work
   * @param {{ scope: object, sessionId?: string, identity?: object }} options
   *   the caller's project plus the explicitly resolved session and its identity
   */
  /**
   * 双向唯一身份/端口检查的唯一实现：烧录窗口内（strict）与第二阶段复位前后的
   * 目标复核共用同一份判据，不另写一套。
   *
   * @returns {Promise<{ok: boolean, reason: string | null, path: string | null}>}
   */
  async #inspectCatalogTarget({ path: normalizedPath, stableId, strict = true }) {
    if (normalizedPath === null || stableId === null || this.catalog === null) {
      return { ok: false, reason: 'unverified', path: null };
    }
    let ports;
    try {
      ports = strict ? await this.#discover({ fresh: true, strict: true }) : await this.#discover({ fresh: true });
    } catch {
      return { ok: false, reason: 'scan-failed', path: null };
    }
    if (!Array.isArray(ports)) return { ok: false, reason: 'scan-failed', path: null };
    const rows = ports.filter((port) => port !== null && typeof port === 'object'
      && typeof port.path === 'string' && port.path.trim() !== '');
    const atPath = rows.filter((port) => port.path.trim().toUpperCase() === normalizedPath);
    if (atPath.length === 0) return { ok: false, reason: 'offline', path: null };
    if (atPath.length > 1) return { ok: false, reason: 'ambiguous', path: null };
    const row = atPath[0];
    const rowIdentity = portIdentity(row);
    if (!isStrongIdentity(rowIdentity)) return { ok: false, reason: 'weak', path: null };
    if (rowIdentity !== stableId) return { ok: false, reason: 'identity-changed', path: null };
    const resolution = resolveUniquePort(rows, { stableId });
    if (resolution.status === 'ambiguous') return { ok: false, reason: 'ambiguous', path: null };
    if (resolution.status !== 'unique') return { ok: false, reason: 'identity-changed', path: null };
    const resolvedPath = normalizedPathOf(resolution.port.path);
    if (resolvedPath !== normalizedPath) return { ok: false, reason: 'identity-changed', path: null };
    return { ok: true, reason: null, path: resolvedPath };
  }

  /**
   * 第二阶段复位/等待后的目标复核。`strict: true` 要求调用点之后启动且成功的新扫描
   * （与烧录执行前检查同一口径）；`strict: false` 走共享节流扫描，用于等待恢复期间。
   * 只按显式 `sessionId` 在调用方项目作用域内解析，不含任何隐式选路。
   */
  async verifySerialTarget({ sessionId, scope, strict = true } = {}) {
    const resolved = requireScope(scope);
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new SerialSessionError('session/not-found', '请先在 Serial Log 面板连接设备');
    }
    const session = this.findSerialSession({ sessionId, scope: resolved });
    if (session === null) return { ok: false, reason: 'session-changed', path: null };
    const identity = identityOf(session);
    if (identity.stableId === null) return { ok: false, reason: 'unverified', path: null };
    return this.#inspectCatalogTarget({ path: identity.path, stableId: identity.stableId, strict });
  }

  /** 在调用方作用域内按显式 sessionId 报告设备丢失（复位迁移等场景复用同一路径）。 */
  /**
   * DOT-002：在一次新鲜物理目录扫描中把实时会话与物理端口绑定核对。
   * COM 只用于定位，绝不充当设备身份；稳定身份（pnpId/serialNumber/强 stableId）双向唯一
   * 且所在路径等于当前会话实际路径才算同一目标。
   */
  async resolvePhysicalSerialTarget({ sessionId, scope, strict = true, portHint = null } = {}) {
    const resolvedScope = requireScope(scope);
    const fail = (reason, extra = {}) => ({
      ok: false, reason, path: null, stableId: null, targetDeviceId: null, channelId: null, generation: null, ...extra,
    });
    if (typeof sessionId !== 'string' || sessionId === '') return fail('session-changed');
    const session = this.findSerialSession({ sessionId, scope: resolvedScope });
    if (session === null || session === undefined) return fail('session-changed');
    const binding = this.operationBindingOf(sessionId, { scope: resolvedScope });
    const identity = identityOf(session);
    const liveState = typeof session.getState === 'function' ? session.getState() : identity.state;
    const livePath = normalizedPathOf(identity.path);
    const stableId = typeof identity.stableId === 'string' && identity.stableId !== '' ? identity.stableId : null;
    // 本服务主动挂起的烧录窗口会把会话状态切到 flashing 并关闭串口句柄（esptool 此时直接占用 COM），
    // 这属于预期执行态；只有非挂起导致的离线/关闭/歧义才拒绝。
    const suspendedByUs = liveState === 'flashing';
    if (liveState === 'closed' || liveState === 'disconnected' || liveState === 'waiting-device'
      || liveState === 'ambiguous' || liveState === 'error'
      || (liveState === 'flashing' && !suspendedByUs)) {
      return fail('offline', { path: livePath, stableId, binding, generation: binding?.generation ?? identity.generation });
    }
    if (stableId === null || !isStrongIdentity(stableId)) {
      return fail('weak', { path: livePath, stableId, binding, generation: binding?.generation ?? identity.generation });
    }
    let ports;
    try {
      ports = await this.#discover({ fresh: true, strict });
    } catch {
      return fail('scan-failed', { path: livePath, stableId, binding, generation: binding?.generation ?? identity.generation });
    }
    if (!Array.isArray(ports)) {
      return fail('scan-failed', { path: livePath, stableId, binding, generation: binding?.generation ?? identity.generation });
    }
    // 物理扫描期间会话本身代次/端口可能已推进：以扫描后的会话实时值为准，避免扫描中途变化漏检。
    const afterIdentity = identityOf(session);
    const afterState = typeof session.getState === 'function' ? session.getState() : afterIdentity.state;
    const afterPath = normalizedPathOf(afterIdentity.path);
    const bindingAfter = this.operationBindingOf(sessionId, { scope: resolvedScope });
    const afterSuspendedOk = afterState === 'flashing';
    if ((afterState !== 'connected' && !afterSuspendedOk) || afterIdentity.stableId !== stableId
      || afterPath !== livePath
      || bindingAfter?.generation !== binding?.generation) {
      return fail('session-changed', { path: afterPath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    if (livePath === null) {
      return fail('offline', { path: null, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    if (portHint !== null && normalizedPathOf(portHint) !== null && normalizedPathOf(portHint) !== livePath) {
      return fail('identity-changed', { path: livePath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    const resolution = resolveUniquePort(ports, { stableId });
    if (resolution.status === 'missing') {
      // 若原路径已被其它稳定身份占用，属于换板而非单纯离线。
      const occupied = livePath !== null && ports.some((port) => normalizedPathOf(port?.path) === livePath);
      return fail(occupied ? 'identity-changed' : 'offline', { path: livePath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    if (resolution.status === 'ambiguous') {
      return fail('ambiguous', { path: livePath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    const physicalPath = normalizedPathOf(resolution.port.path);
    if (physicalPath !== livePath) {
      return fail('identity-changed', { path: physicalPath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    // 双向唯一：该物理路径上也必须恰好是这一块稳定身份（端口被其他板占用即换板）。
    const atPath = ports.filter((port) => normalizedPathOf(port?.path) === livePath);
    if (atPath.length !== 1 || !portMatchesIdentity(atPath[0], stableId)) {
      return fail('identity-changed', { path: livePath, stableId, binding: bindingAfter, generation: bindingAfter?.generation ?? null });
    }
    return {
      ok: true,
      reason: null,
      path: physicalPath,
      port: physicalPath,
      stableId,
      generation: bindingAfter?.generation ?? identity.generation,
      targetDeviceId: bindingAfter?.targetDeviceId ?? null,
      channelId: bindingAfter?.channelId ?? null,
      session,
      binding: bindingAfter,
    };
  }

  /**
   * 物理目标互斥：同一物理端点（COM 路径）或同一稳定身份同时只允许一个持有者在临界区内执行；
   * 不同物理目标互不阻塞，可并发执行。纯 JS 内存锁队列，无跨进程锁文件。
   */
  #physicalTargetLocks = new Map();

  async withPhysicalTargetLock(key, fn) {
    const lockKey = typeof key === 'string' && key.trim() !== '' ? key.trim() : 'unknown-target';
    while (this.#physicalTargetLocks.has(lockKey)) {
      await this.#physicalTargetLocks.get(lockKey);
    }
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    this.#physicalTargetLocks.set(lockKey, gate);
    try {
      return await fn();
    } finally {
      this.#physicalTargetLocks.delete(lockKey);
      release();
    }
  }

  async markSessionDeviceLost(sessionId, reason, { scope } = {}) {
    const resolved = requireScope(scope);
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    const session = this.findSerialSession({ sessionId, scope: resolved });
    if (session === null) return null;
    if (typeof session.noteDeviceLost === 'function') await session.noteDeviceLost(reason);
    return session;
  }

  async withFlashSuspended(label, work, options = {}) {
    return withFlashSuspended({
      registry: {
        get: (id, { scope }) => this.#registry.get(id, { scope }),
      },
      catalogAvailable: () => this.catalog !== null,
      findSession: (sessionId, scope) => this.findSerialSession({ sessionId, scope }),
      identityOf,
      inspectCatalogTarget: (target) => this.#inspectCatalogTarget(target),
      appendWorkflow: (session, text, kind) => this.#appendWorkflow(session, text, kind),
      isClosing: (id) => this.#closingFor.has(id),
    }, label, work, options);
  }

  /**
   * Subscribe to every line emitted by any serial session.
   *
   * @param {(event: { sessionId: string, line: object }) => void} listener
   * @returns {() => void}
   */
  onLine(listener) {
    if (typeof listener !== 'function') throw new TypeError('onLine requires a function');
    this.#lineListeners.add(listener);
    return () => {
      this.#lineListeners.delete(listener);
    };
  }

  /**
   * Subscribe to session-end events (explicit close or plugin dispose).
   *
   * @param {(event: { sessionId: string, projectKey?: string|null, stableId?: string|null, path?: string }) => void} listener
   * @returns {() => void}
   */
  onSessionEnd(listener) {
    if (typeof listener !== 'function') throw new TypeError('onSessionEnd requires a function');
    this.#sessionEndListeners.add(listener);
    return () => {
      this.#sessionEndListeners.delete(listener);
    };
  }

  /**
   * Subscribe to serial presence changes / terminal loss (online/offline/ambiguous/suspended).
   * 供设备模型做隐式断连（会话仍在表里但设备离线时也能失效）。
   *
   * @param {(event: { sessionId: string, presence: string, reason?: string }) => void} listener
   * @returns {() => void}
   */
  onSessionPresence(listener) {
    if (typeof listener !== 'function') throw new TypeError('onSessionPresence requires a function');
    this.#sessionPresenceListeners.add(listener);
    return () => {
      this.#sessionPresenceListeners.delete(listener);
    };
  }

  /**
   * 第三阶段：串口会话首次打开（含离线保留后在线）或就地重试成功时通知证据层。
   * 只在真实打开路径发出，不轮询、不触发目录/设备操作。
   */
  onSessionOpened(listener) {
    if (typeof listener !== 'function') throw new TypeError('onSessionOpened requires a function');
    this.#sessionOpenedListeners.add(listener);
    return () => {
      this.#sessionOpenedListeners.delete(listener);
    };
  }

  /**
   * 第三阶段：串口证据缺口（丢行/落盘失败/目录枚举失败）。只带公开字段与会话身份，
   * 不带宿主路径；监听器失败不打断串口管线。
   */
  onSessionGap(listener) {
    if (typeof listener !== 'function') throw new TypeError('onSessionGap requires a function');
    this.#sessionGapListeners.add(listener);
    return () => {
      this.#sessionGapListeners.delete(listener);
    };
  }

  #endTimelineDetailOf(sessionId, session, entry) {
    const detail = this.#timelineDetailOf(sessionId, session, entry);
    if (entry !== null && entry !== undefined && Number.isInteger(entry.generation)) {
      detail.generation = entry.generation;
    }
    return detail;
  }

  /** 通过注册表角色 / 会话信息推导 Channel source（serial/ssh/debug），不把 SSH 标成 serial。 */
  #channelSourceOf(sessionId, session, entry = null) {
    const role = entry?.role;
    if (role === CHANNEL_ROLE.SSH) return 'ssh';
    if (role === CHANNEL_ROLE.DEBUG) return 'debug';
    if (role === CHANNEL_ROLE.SERIAL) return 'serial';
    const info = typeof session?.getInfo === 'function' ? session.getInfo() : null;
    const declared = info?.sessionType ?? info?.transport ?? info?.source;
    if (declared === 'ssh' || info?.terminal === true) return 'ssh';
    if (declared === 'debug') return 'debug';
    const channelId = typeof entry?.channelId === 'string' ? entry.channelId : '';
    if (channelId.endsWith(':ssh')) return 'ssh';
    if (channelId.endsWith(':debug')) return 'debug';
    return 'serial';
  }

  /** session.closed 发布前捕获稳定 Channel 身份；注册表移除后 /events 仍能按 Channel 精确过滤。 */
  #closedEventData(sessionId, closedAt, { entry = null, detail = null } = {}) {
    const source = detail?.source ?? this.#channelSourceOf(sessionId, entry?.session ?? null, entry);
    const devSessionId = typeof detail?.devSessionId === 'string' && detail.devSessionId !== ''
      ? detail.devSessionId
      : (typeof entry?.devSessionId === 'string' && entry.devSessionId !== '' ? entry.devSessionId : sessionId);
    const channelId = typeof detail?.channelId === 'string' && detail.channelId !== ''
      ? detail.channelId
      : (typeof entry?.channelId === 'string' && entry.channelId !== ''
        ? entry.channelId
        : defaultChannelIdOf(sessionId, source));
    // 注册表移除后 /events 无法再按 id 反查项目；发布前从可信注册条目/解析详情捕获
    // projectKey，随 closed 帧带给项目级订阅过滤（缺失或非法则不写，按不可见处理）。
    let projectKey = null;
    for (const candidate of [entry?.meta?.projectKey, detail?.projectKey]) {
      if (typeof candidate !== 'string' || candidate.trim() === '') continue;
      try {
        projectKey = resolveProjectKey(candidate);
        break;
      } catch {
        // 非法/缺失项目键不阻断关闭，也不伪造归属。
      }
    }
    return {
      id: sessionId,
      state: 'closed',
      closedAt,
      devSessionId,
      channelId,
      ...projectKey === null ? {} : { projectKey },
    };
  }

  #timelineDetailOf(sessionId, session, entry = undefined) {
    const resolvedEntry = entry ?? this.#registry.get(sessionId, { scope: GLOBAL_SCOPE }) ?? null;
    const info = typeof session?.getInfo === 'function' ? session.getInfo() : null;
    const source = this.#channelSourceOf(sessionId, session, resolvedEntry);
    const stats = typeof session?.getStats === 'function' ? session.getStats() : null;
    const raw = typeof session?.getRawStatus === 'function' ? session.getRawStatus() : null;
    const meta = resolvedEntry?.meta ?? null;
    const stable = info?.stableId ?? session?.getIdentity?.()?.stableId ?? null;
    const internalState = typeof info?.state === 'string' ? info.state : null;
    let presence = null;
    let axes = null;
    try {
      axes = internalState === null ? null : channelAxesOf(source, internalState);
      presence = axes === null ? null : axes.interfacePresence;
    } catch {
      presence = null;
      axes = null;
    }
    const projectKey = resolveProjectKey(meta?.projectKey);
    const generation = Number.isInteger(resolvedEntry?.generation)
      ? resolvedEntry.generation
      : (info?.generation ?? (typeof session?.getGeneration === 'function' ? session.getGeneration() : null));
    const channelId = typeof resolvedEntry?.channelId === 'string' && resolvedEntry.channelId !== ''
      ? resolvedEntry.channelId
      : defaultChannelIdOf(sessionId, source);
    const archiveId = this.#archive.archiveIdOf(sessionId, () => deriveArchiveId({
      projectKey,
      devSessionId: sessionId,
      channelId,
      generation: Number.isInteger(generation) ? generation : 0,
    }));
    return {
      sessionId,
      devSessionId: sessionId,
      channelId,
      source,
      archiveId,
      endpointId: this.#endpointIdOf(source, info ?? {}, resolvedEntry),
      targetDeviceId: resolvedEntry?.targetDeviceId ?? null,
      executionHostId: resolvedEntry?.executionHostId ?? null,
      projectKey,
      stableId: isStrongIdentity(stable) ? stable : null,
      path: typeof info?.path === 'string' ? info.path : (typeof session?.path === 'string' ? session.path : ''),
      state: internalState,
      presence,
      reachability: axes?.reachability ?? null,
      interfacePresence: presence,
      channelState: axes?.state ?? null,
      // 行事件/结束帧/状态事件的代次一律取注册表/Channel 权威 entry.generation：
      // 关闭或掉线时 session 自身可能已先递增 generation 取消在飞任务，不能拿实时
      // info.generation 落盘（否则尾行会以 authority+1 被证据层 future 门丢弃）。
      generation,
      attempt: typeof session?.getAttempt === 'function' ? session.getAttempt() : null,
      lineCursor: Number.isInteger(stats?.totalLines) ? stats.totalLines : null,
      raw,
    };
  }

  #emitLine(sessionId, line, lineCursor, context = null) {
    if (this.#lineListeners.size === 0) return;
    const detail = context === null
      ? { sessionId }
      : this.#timelineDetailOf(sessionId, context.session, context.entry);
    let offsetBytes = null;
    let lineLength = null;
    let lineSha256 = null;
    let endOffsetBytes = null;
    if (context !== null && Number.isInteger(lineCursor) && typeof context.session?.getLineArchiveRecord === 'function') {
      try {
        const record = context.session.getLineArchiveRecord(lineCursor);
        if (record !== null && typeof record === 'object') {
          offsetBytes = Number.isInteger(record.offsetBytes) ? record.offsetBytes : null;
          lineLength = Number.isInteger(record.length) ? record.length : null;
          lineSha256 = typeof record.sha256 === 'string' && record.sha256 !== '' ? record.sha256 : null;
        }
      } catch {
        offsetBytes = null;
      }
    }
    if (offsetBytes === null && context !== null && Number.isInteger(lineCursor)
      && typeof context.session?.getLineOffset === 'function') {
      try {
        offsetBytes = context.session.getLineOffset(lineCursor);
      } catch {
        offsetBytes = null;
      }
    }
    if (context !== null && typeof context.session?.getLineEndOffset === 'function') {
      try {
        const value = context.session.getLineEndOffset();
        if (Number.isSafeInteger(value) && value >= 0) endOffsetBytes = value;
      } catch {
        endOffsetBytes = null;
      }
    }
    let rawOffset = null;
    let rawLength = null;
    let rawSha256 = null;
    // 仅当 raw.bin 可用且未发生 raw 丢块时才给出 raw 证据区间：此时逻辑 RX 流偏移与 raw.bin
    // 文件偏移一一对应；raw 有缺口时映射不再成立，宁可不给引导偏移（不提供错误坐标）。
    if (detail?.raw?.available === true && (detail.raw.lostBytes ?? 0) === 0
      && Number.isInteger(lineCursor) && typeof context?.session?.getLineRawOffset === 'function') {
      try {
        const value = context.session.getLineRawOffset(lineCursor);
        if (Number.isSafeInteger(value) && value >= 0) rawOffset = value;
      } catch {
        rawOffset = null;
      }
    }
    if (rawOffset !== null && typeof context?.session?.getRawEvidence === 'function') {
      const text = typeof line?.text === 'string' ? line.text : '';
      const rawLengthValue = typeof context.session.getLineRawLength === 'function'
        ? context.session.getLineRawLength(lineCursor)
        : null;
      const byteLength = Number.isInteger(rawLengthValue) && rawLengthValue >= 0
        ? rawLengthValue
        : Buffer.byteLength(text, 'utf8');
      try {
        const evidence = context.session.getRawEvidence(rawOffset, byteLength);
        if (evidence !== null && typeof evidence === 'object'
          && Number.isInteger(evidence.length) && evidence.length >= 0
          && typeof evidence.sha256 === 'string' && evidence.sha256 !== '') {
          rawLength = evidence.length;
          rawSha256 = evidence.sha256;
        } else {
          rawOffset = null;
        }
      } catch {
        rawOffset = null;
      }
    }
    for (const listener of [...this.#lineListeners]) {
      try {
        listener({
          ...detail,
          sessionId,
          line,
          ...(Number.isInteger(lineCursor) ? { lineCursor } : {}),
          ...(Number.isInteger(offsetBytes) ? { offsetBytes } : {}),
          ...(lineLength !== null ? { lineLength } : {}),
          ...(lineSha256 !== null ? { lineSha256 } : {}),
          ...(endOffsetBytes !== null ? { endOffsetBytes } : {}),
          ...(rawOffset !== null ? { rawOffset } : {}),
          ...(rawLength !== null ? { rawLength } : {}),
          ...(rawSha256 !== null ? { rawSha256 } : {}),
        });
      } catch {
        // A watch listener must never break the serial pipeline.
      }
    }
  }

  #emitSessionEnd(sessionId, detail = null) {
    if (this.#sessionEndListeners.size === 0) return;
    for (const listener of [...this.#sessionEndListeners]) {
      try {
        listener({ ...(detail ?? {}), sessionId });
      } catch {
        // Session-end listeners are best effort.
      }
    }
  }

  #emitSessionPresence(sessionId, presence, reason, extra = null) {
    if (this.#sessionPresenceListeners.size === 0) return;
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    const detail = entry === null ? { sessionId } : this.#timelineDetailOf(sessionId, entry.session, entry);
    for (const listener of [...this.#sessionPresenceListeners]) {
      try {
        listener({
          ...detail,
          sessionId,
          presence,
          ...typeof reason === 'string' && reason !== '' ? { reason } : {},
          ...extra !== null && Number.isFinite(extra.at) ? { at: extra.at } : {},
          ...extra !== null && typeof extra.lossCause === 'string' ? { lossCause: extra.lossCause } : {},
        });
      } catch {
        // Presence listeners are best effort.
      }
    }
  }

  #emitSessionOpened(sessionId, projection = null) {
    if (this.#sessionOpenedListeners.size === 0) return;
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    if (entry === null || entry.role !== CHANNEL_ROLE.SERIAL) return;
    const detail = this.#timelineDetailOf(sessionId, entry.session, entry);
    const event = {
      ...detail,
      sessionId,
      state: projection?.state ?? detail.state,
      presence: projection?.presence ?? detail.presence,
    };
    for (const listener of [...this.#sessionOpenedListeners]) {
      try {
        listener(event);
      } catch {
        // Opened listeners are best effort.
      }
    }
  }

  #emitSessionGap(gap) {
    if (this.#sessionGapListeners.size === 0) return;
    for (const listener of [...this.#sessionGapListeners]) {
      try {
        listener(gap);
      } catch {
        // Gap listeners are best effort.
      }
    }
  }

  #emitCatalogGapToSessions(kind, reason) {
    const now = this.#now();
    for (const { id: sessionId, session } of this.#registry.byRole(CHANNEL_ROLE.SERIAL, { scope: GLOBAL_SCOPE })) {
      const detail = this.#timelineDetailOf(sessionId, session);
      if (detail.stableId === null) continue;
      this.#emitSessionGap({ ...detail, kind, reason, at: now });
    }
  }

  #noteCatalogGap() {
    if (this.#catalogGapActive) return;
    this.#catalogGapActive = true;
    this.#emitCatalogGapToSessions('catalog-gap-start', 'catalog-scan-failed');
  }

  #clearCatalogGap() {
    if (!this.#catalogGapActive) return;
    this.#catalogGapActive = false;
    this.#emitCatalogGapToSessions('catalog-gap-end', 'catalog-scan-failed');
  }

  #attachLineTap(sessionId, session) {
    if (typeof session.subscribe !== 'function') return;
    const entry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE });
    const initialStats = typeof session.getStats === 'function' ? session.getStats() : null;
    this.#lineCursors.set(sessionId, Number.isInteger(initialStats?.totalLines) ? initialStats.totalLines : 0);
    this.#dropLedgers.set(sessionId, {
      lost: Number.isInteger(initialStats?.droppedLines) ? initialStats.droppedLines : 0,
      archived: Number.isInteger(initialStats?.archivedLines) ? initialStats.archivedLines : 0,
    });
    // 状态帧与日志行共用这一个订阅（单接缝、单摘除路径）：再挂第二个订阅只会让
    // 每帧多走一遍回调，也让「关闭成功/dispose 摘除」出现第二份容易漏掉的状态。
    const off = session.subscribe((frame) => {
      if (frame === null || typeof frame !== 'object') return;
      if (frame.type === 'state') {
        this.#onSessionState(sessionId, frame);
        return;
      }
      if (frame.type === 'dropped') {
        if (this.#sessionGapListeners.size === 0) return;
        // 每次按当前注册表解析权威 entry（subscribe 时捕获的 entry 代次停留在打开前，
        // 不能拿来给行事件代次）。
        const typedEntry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE }) ?? entry ?? null;
        const detail = this.#timelineDetailOf(sessionId, session, typedEntry ?? undefined);
        if (detail.stableId === null) return;
        // 区间账本：frame.total / frame.archivedLines 是会话累计值，这里按每会话基线做差，
        // 得到本次缺口区间的新增真丢/已归档行数；累计值另存 cumulative* 字段供对账。
        const cumulativeLost = Number.isInteger(frame.total) && frame.total >= 0 ? frame.total : 0;
        const cumulativeArchived = Number.isInteger(frame.archivedLines) && frame.archivedLines >= 0 ? frame.archivedLines : 0;
        const prior = this.#dropLedgers.get(sessionId) ?? { lost: 0, archived: 0 };
        const nextLedger = {
          lost: Math.max(prior.lost, cumulativeLost),
          archived: Math.max(prior.archived, cumulativeArchived),
        };
        this.#dropLedgers.set(sessionId, nextLedger);
        this.#emitSessionGap({
          ...detail,
          kind: 'dropped-lines',
          // 丢行（环形挤出/落盘失败）统一为 dropped-lines 缺口；落盘失败来源保留在 details.code 中。
          reason: 'dropped-lines',
          at: this.#now(),
          count: Number.isInteger(frame.count) ? frame.count : 0,
          total: cumulativeLost,
          cumulativeArchivedLines: cumulativeArchived,
          cumulativeLostLines: cumulativeLost,
          archivedLines: Math.max(0, cumulativeArchived - prior.archived),
          lostLines: Math.max(0, cumulativeLost - prior.lost),
          ...(typeof frame.code === 'string' ? { code: frame.code } : {}),
        });
        return;
      }
      if (frame.type !== 'data') return;
      // 只消费增量 data 帧；订阅时的 snapshot 是 attach 之前的历史窗口（其游标 <= 初始游标），跳过以免重复。
      const lines = Array.isArray(frame.lines) ? frame.lines : [];
      let cursor = this.#lineCursors.get(sessionId) ?? 0;
      const typedEntry = this.#registry.get(sessionId, { scope: GLOBAL_SCOPE }) ?? entry ?? null;
      for (const line of lines) {
        cursor += 1;
        this.#emitLine(sessionId, line, cursor, { session, entry: typedEntry ?? undefined });
      }
      this.#lineCursors.set(sessionId, cursor);
    });
    if (typeof off === 'function') this.#lineTaps.set(sessionId, off);
  }

  #detachLineTap(sessionId) {
    this.#lineCursors.delete(sessionId);
    this.#dropLedgers.delete(sessionId);
    const off = this.#lineTaps.get(sessionId);
    if (off === undefined) return;
    this.#lineTaps.delete(sessionId);
    try {
      off();
    } catch {
      // Detaching a gone subscriber is harmless.
    }
  }

  /**
   * Some USB CDC devices (notably ESP32 USB Serial/JTAG) disappear without
   * emitting a port `close` event. Poll the catalog so an intermittent session
   * still enters waiting-device and can reconnect when the device returns.
   */
  #startPresenceWatch() {
    if (this.#presenceTimer !== null || this.catalog === null) return;
    const scheduler = this.#presenceScheduler ?? {
      setInterval: typeof setInterval === 'function'
        ? (callback, intervalMs) => setInterval(callback, intervalMs)
        : null,
      clearInterval: typeof clearInterval === 'function' ? (timer) => clearInterval(timer) : null,
    };
    if (typeof scheduler.setInterval !== 'function') return;
    const timer = scheduler.setInterval(() => this.#checkPresence(), 500);
    if (timer === null || timer === undefined) return;
    timer.unref?.();
    this.#presenceTimer = timer;
  }

  async #checkPresence() {
    if (this.catalog === null || this.#presenceChecking) return;
    this.#presenceChecking = true;
    try {
      let ports;
      try {
        // 与发现/重连共用同一轮合并扫描，受最小间隔约束；枚举失败不当作设备消失
        // （暂时性错误由发现/恢复路径处理），避免把 connected 会话误判掉线。
        ports = await this.#discover({ fresh: true });
      } catch {
        // 第三阶段：目录枚举失败是未确认区间，显式记 gap（起止由下一次成功扫描闭合）。
        this.#noteCatalogGap();
        return;
      }
      if (!Array.isArray(ports)) return;
      this.#clearCatalogGap();
      for (const { session } of this.#registry.byRole(CHANNEL_ROLE.SERIAL, { scope: GLOBAL_SCOPE })) {
        if (typeof session.noteDeviceLost !== 'function') continue;
        const info = typeof session.getInfo === 'function' ? session.getInfo() : null;
        // 只检查已建立的连接：`connecting` 是打开/重连进行中，端口解析尚未完成，
        // 目录里暂时没有目标端口不能当成掉线（否则会把正常离线打开/迁移打断）。
        if (info === null || info.state !== 'connected') continue;
        const currentPath = normalizedPathOf(info.path);
        if (currentPath === null) continue;
        const boundStableId = isStrongIdentity(info.stableId) ? info.stableId : null;
        // 沿用后台扫描结果，按与打开/重连/烧录同一份双向唯一判据核对已连接会话：
        // - 同一路径且唯一 → 连接仍可确认；
        // - 强身份唯一迁移到新端口 → 按既有规则断线重连到新端口（保留 id）；
        // - 同口多身份 / 同身份多路径 / 换机 / 弱身份 / 路径被占用 → 撤销可写状态进 ambiguous；
        // - 路径与身份都不在目录里 → 按既有断开路径进 waiting-device 自动恢复。
        const resolution = resolveUniquePort(
          ports,
          boundStableId !== null ? { stableId: boundStableId } : { path: currentPath },
        );
        if (resolution.status === 'unique') {
          const resolvedPath = normalizedPathOf(resolution.port.path);
          if (resolvedPath === currentPath) continue;
          try {
            await session.noteDeviceLost('设备已移动到新端口，重新连接');
          } catch {
            // Presence checking must never break the serial pipeline.
          }
          continue;
        }
        const rowsAtPath = ports.filter((port) => port !== null && typeof port === 'object'
          && normalizedPathOf(port.path) === currentPath);
        if (resolution.status === 'missing' && rowsAtPath.length === 0) {
          // The open handle belongs to one COM path; if that path is gone the
          // transport is dead even when the same device re-enumerated elsewhere.
          try {
            await session.noteDeviceLost('设备已断开');
          } catch {
            // Presence checking must never break the serial pipeline.
          }
          continue;
        }
        const reason = resolution.status === 'ambiguous'
          ? `串口 ${info.path ?? currentPath} 的设备身份或端口出现冲突，已撤销连接`
          : `串口 ${info.path ?? currentPath} 上的设备已更换或身份无法确认，已撤销连接`;
        const matches = resolution.status === 'ambiguous' ? resolution.matches : rowsAtPath.map((port) => ({
          path: port.path,
          ...(portIdentity(port) === null ? {} : { stableId: portIdentity(port) }),
        }));
        if (typeof session.noteIdentityConflict === 'function') {
          try {
            await session.noteIdentityConflict(reason, { matches });
          } catch {
            // Presence checking must never break the serial pipeline.
          }
        } else {
          try {
            await session.noteDeviceLost(reason);
          } catch {
            // Presence checking must never break the serial pipeline.
          }
        }
      }
    } finally {
      this.#presenceChecking = false;
    }
  }

  /** Close every open session during plugin unload. */
  async dispose() {
    // 最终关闭后停止发现扫描：先停定时器、再清会话，杜绝关闭后的目录查询。
    if (this.#presenceTimer !== null) {
      const clear = this.#presenceScheduler?.clearInterval
        ?? (typeof clearInterval === 'function' ? (timer) => clearInterval(timer) : null);
      clear?.(this.#presenceTimer);
      this.#presenceTimer = null;
    }
    this.#disposed = true;
    this.#scanner?.dispose();
    this.#openReservations.clear();
    this.#openTargets.clear();
    // 不在 dispose 里封轮：未完成轮次保持 active 落盘，下次 Host 启动按重启标 interrupted。
    this.#persistentRoundByRuntime.clear();
    this.#pendingPersistentSeals.clear();
    const entries = this.#registry.entries({ scope: GLOBAL_SCOPE });
    const endDetails = new Map();
    for (const entry of entries) {
      if (typeof entry.id === 'string') {
        endDetails.set(entry.id, this.#endTimelineDetailOf(entry.id, entry.session, entry));
      }
    }
    this.#registry.clear();
    // 物理锁必须晚于会话关闭：会话关闭被门控或失败时仍要占住端口；
    // 只有确认 transport 已释放才释放/解除隔离，否则继续隔离防止其它角色越界。
    for (const { id: sessionId, session } of entries) {
      if (typeof sessionId === 'string') {
        this.#detachLineTap(sessionId);
        this.#emitSessionEnd(sessionId, endDetails.get(sessionId) ?? null);
      }
      try {
        if (typeof session.dispose === 'function') await session.dispose();
        else await session.close();
      } catch {
        // Disposal should not reject plugin teardown.
      }
      if (typeof sessionId === 'string') {
        const held = this.#portLockTokens.get(sessionId);
        if (held !== undefined) {
          if (this.#transportCloseConfirmed(session)) {
            this.#releaseConfirmedPortLock(sessionId, held.token);
          } else {
            this.#quarantinePortLock(sessionId, held.token);
          }
        }
        await this.#archive.close(sessionId);
      }
    }
    // 自己持有的物理端口占位只释放自己的 owner/token；未确认释放的继续隔离。
    // 若共享锁由组合根注入，不能 clear() 掉其它角色（debug）仍持有的锁。
    for (const [ownerId, held] of [...this.#portLockTokens]) {
      if (this.#transportCloseConfirmed(held?.session)) {
        this.#releaseConfirmedPortLock(ownerId, held?.token);
      } else {
        this.#quarantinePortLock(ownerId, held?.token);
      }
    }
    this.#portLockTokens.clear();
    if (this.#ownsPortLock) this.#portLock.clear();
    // 兜底：还有没被会话关掉的写入器（例如打开失败中途）一起退役。
    this.#archive.dispose();
  }


}
