import { entryVisible, requireScope } from './project-scope.js';
import {
  CHANNEL_ROLE,
  CHANNEL_ROLES,
  DevSessionIndex,
  channelIdProblem,
  devSessionIdProblem,
  devSessionProjectKeyProblem,
  executionHostIdProblem,
  identitySeparationProblem,
  targetDeviceIdProblem,
} from './devsession-contract.js';

/**
 * The one place that knows which DevSessions and Channels are open.
 *
 * P1/G1（RFC §1.3、§2.1、D1）：传输种类不再是会话身份。
 * 一条登记项 = 一个 DevSession 的主 Channel：
 *   - `devSessionId` 是会话对外唯一身份（= 既有会话 id，跨 Channel/Operation/Event 引用）；
 *   - `channelId` 是该 DevSession 上这条能力通道的全局唯一 id；
 *   - `role` 是 Channel 角色（serial / ssh / debug / flash / observe），角色 ≠ 设备身份；
 *   - `projectKey` 是归属与授权边界；`targetDeviceId` 与 `executionHostId` 分列互不冒充。
 *
 * 已删除旧模型（不叠兼容层）：
 *   - `SESSION_KINDS`（以传输种类作为会话身份）；
 *   - `active(role)` 默认最新会话查找（禁止「默认最新会话」）；查找必须显式带
 *     `devSessionId`（或由调用方显式解析出 id）与 scope。
 * 每个 Channel 独立 generation；状态由会话对象自身承载，本注册表只登记不可变身份。
 */

export { CHANNEL_ROLE, CHANNEL_ROLES };

const DEFAULT_GENERATION = 0;

/**
 * An insertion-ordered set of open DevSession/Channel entries, keyed by devSessionId.
 *
 * Entries are frozen: a session's identity never changes, and its metadata is
 * written once at open. Everything mutable lives on the session itself.
 */
export class SessionRegistry {
  #entries = new Map();
  #fallbackId = 0;
  #names = new Map();
  #endpointSeq = new Map();
  #seenDevSessionIds = new Map(); // devSessionId -> projectKey（跨项目复用拒绝，终态后仍保留归属）
  #seenChannelIds = new Map(); // channelId -> projectKey
  #index;

  /**
   * @param {{ devSessionIndex?: DevSessionIndex }} [options] 组合根可注入唯一的索引；
   *   缺省为本注册表自建的一份（同一注册表内所有 add/remove/clear 与索引同步）。
   */
  constructor({ devSessionIndex = undefined } = {}) {
    if (devSessionIndex !== undefined && devSessionIndex !== null
      && typeof devSessionIndex?.registerDevSession !== 'function') {
      throw new TypeError('SessionRegistry devSessionIndex must provide registerDevSession()');
    }
    this.#index = devSessionIndex ?? new DevSessionIndex();
  }

  /** 与注册表同步登记的七对象索引（唯一 DevSessionIndex 实例）。 */
  get devSessionIndex() {
    return this.#index;
  }

  get size() {
    return this.#entries.size;
  }

  /**
   * 登记一条 DevSession 主 Channel。显式要求 devSessionId、channelId、role 与 scope 归属。
   *
   * @param {{
   *   devSessionId: string,
   *   channelId?: string,
   *   role: string,
   *   projectKey?: string,
   *   targetDeviceId?: string | null,
   *   executionHostId?: string | null,
   *   generation?: number,
   *   state?: 'opening' | 'active' | 'closing' | 'closed',
   *   session: object,
   *   meta?: object,
   * }} entry
   */
  add({
    devSessionId,
    channelId = undefined,
    role,
    projectKey = undefined,
    targetDeviceId = null,
    executionHostId = null,
    generation = DEFAULT_GENERATION,
    state = 'opening',
    session,
    meta = {},
  } = {}) {
    const idProblem = devSessionIdProblem(devSessionId);
    if (idProblem !== null) throw new TypeError(`SessionRegistry.add needs a devSessionId: ${idProblem}`);
    const resolvedChannelId = channelId ?? `${devSessionId}:${role}`;
    const channelProblem = channelIdProblem(resolvedChannelId);
    if (channelProblem !== null) throw new TypeError(`SessionRegistry.add needs a channelId: ${channelProblem}`);
    if (!CHANNEL_ROLES.includes(role)) {
      throw new TypeError(`SessionRegistry.add needs role one of ${CHANNEL_ROLES.join('/')}`);
    }
    if (session === null || typeof session !== 'object') throw new TypeError('SessionRegistry.add needs a session object');
    if (!Number.isInteger(generation) || generation < 0) {
      throw new TypeError('SessionRegistry.add needs a non-negative integer generation');
    }
    if (this.#entries.has(devSessionId)) throw new Error(`session ${devSessionId} is already registered`);

    const requestedProjectKey = projectKey !== undefined
      ? projectKey
      : meta?.projectKey;
    const projectKeyProblem = devSessionProjectKeyProblem(
      typeof requestedProjectKey === 'string' ? requestedProjectKey.trim() : requestedProjectKey,
    );
    if (projectKeyProblem !== null) {
      throw new TypeError(`SessionRegistry.add needs a real projectKey: ${projectKeyProblem}`);
    }
    const resolvedProjectKey = requestedProjectKey.trim();
    const targetProblem = targetDeviceIdProblem(targetDeviceId);
    if (targetProblem !== null) throw new TypeError(`SessionRegistry.add targetDeviceId: ${targetProblem}`);
    const hostProblem = executionHostId === null ? null : executionHostIdProblem(executionHostId);
    if (hostProblem !== null) throw new TypeError(`SessionRegistry.add executionHostId: ${hostProblem}`);
    const separationProblem = identitySeparationProblem({ targetDeviceId, executionHostId });
    if (separationProblem !== null) throw new TypeError(`SessionRegistry.add: ${separationProblem}`);

    const ownerOfSession = this.#seenDevSessionIds.get(devSessionId);
    if (ownerOfSession !== undefined && ownerOfSession !== resolvedProjectKey) {
      throw new Error(`session ${devSessionId} belongs to another project`);
    }
    const ownerOfChannel = this.#seenChannelIds.get(resolvedChannelId);
    if (ownerOfChannel !== undefined && ownerOfChannel !== resolvedProjectKey) {
      throw new Error(`channel ${resolvedChannelId} belongs to another project`);
    }

    // 七对象索引与注册表在 open/close 同步登记：目标/宿主项目归属、U8 一目标一会话、
    // devSessionId/channelId 全局唯一都在这里复用同一份 DevSessionIndex 判据。
    const registered = this.#index.registerDevSession({
      devSessionId,
      projectKey: resolvedProjectKey,
      targetDeviceId,
      state,
      generation,
      executionHostIds: executionHostId === null ? [] : [executionHostId],
    });
    if (!registered.ok) {
      throw new Error(`SessionRegistry.add rejected: ${registered.problem}`);
    }
    const channelRegistered = this.#index.registerChannel({
      channelId: resolvedChannelId,
      devSessionId,
      projectKey: resolvedProjectKey,
      role,
      generation,
    });
    if (!channelRegistered.ok) {
      this.#index.transitionDevSession(devSessionId, { state: 'closed', generation });
      throw new Error(`SessionRegistry.add rejected: ${channelRegistered.problem}`);
    }
    this.#seenDevSessionIds.set(devSessionId, resolvedProjectKey);
    this.#seenChannelIds.set(resolvedChannelId, resolvedProjectKey);
    if (meta.projectKey !== resolvedProjectKey) meta = { ...meta, projectKey: resolvedProjectKey };

    const entry = Object.freeze({
      id: devSessionId,
      devSessionId,
      channelId: resolvedChannelId,
      role,
      projectKey: resolvedProjectKey,
      targetDeviceId,
      executionHostId,
      generation,
      devSessionState: state,
      session,
      meta,
    });
    this.#entries.set(devSessionId, entry);
    return entry;
  }

  /**
   * Does this entry belong to the lookup's scope?
   *
   * `scope` is always a descriptor here: the lookup methods run it through
   * `requireScope` first, so a bare project key is refused rather than
   * silently accepted at the one place that would then hide the leak.
   *
   * @param {Readonly<object>} entry
   * @param {{ level: string, projectKey: string }} scope
   * @returns {boolean}
   */
  #matches(entry, scope) {
    return entryVisible(entry.meta, scope);
  }

  /** @returns {Readonly<object> | null} */
  get(devSessionId, { scope } = {}) {
    const resolved = requireScope(scope);
    const entry = this.#entries.get(devSessionId) ?? null;
    return entry !== null && this.#matches(entry, resolved) ? entry : null;
  }

  /**
   * 显式解析 DevSession（RFC §1.3：禁止默认最新会话）。`channelId` 给出时要求匹配。
   * @returns {Readonly<object> | null}
   */
  resolve(devSessionId, { scope, channelId = undefined } = {}) {
    const entry = this.get(devSessionId, { scope });
    if (entry === null) return null;
    if (channelId !== undefined && entry.channelId !== channelId) return null;
    return entry;
  }

  /** The entry when it exists *and* is of `role`, otherwise null. */
  ofRole(devSessionId, role, { scope } = {}) {
    const entry = this.get(devSessionId, { scope });
    return entry !== null && entry.role === role ? entry : null;
  }

  /** @returns {object | null} the session itself, or null when the id is unknown */
  session(devSessionId, { scope } = {}) {
    return this.get(devSessionId, { scope })?.session ?? null;
  }

  /** @returns {object | null} the session when it is of `role`, otherwise null */
  sessionOfRole(devSessionId, role, { scope } = {}) {
    return this.ofRole(devSessionId, role, { scope })?.session ?? null;
  }

  /** Every entry in open order. */
  entries({ scope } = {}) {
    const resolved = requireScope(scope);
    return [...this.#entries.values()].filter((entry) => this.#matches(entry, resolved));
  }

  /** Every entry of one Channel role, in open order. */
  byRole(role, { scope } = {}) {
    return this.entries({ scope }).filter((entry) => entry.role === role);
  }

  has(devSessionId) {
    return this.#entries.has(devSessionId);
  }

  /** @returns {string | undefined} 未设名或已随会话删除时为 undefined */
  nameOf(devSessionId) {
    return this.#names.get(devSessionId);
  }

  /**
   * 幂等：同名重复调用不产生任何变化；只改名字，entry 与 meta 保持冻结。
   * @returns {boolean} 名字是否真的变了
   */
  setName(devSessionId, name) {
    if (typeof name !== 'string' || name.length === 0) throw new TypeError('SessionRegistry.setName needs a non-empty name');
    if (this.#names.get(devSessionId) === name) return false;
    this.#names.set(devSessionId, name);
    return true;
  }

  /**
   * `${endpointBase} #${n}`，n 按 (sessionType, endpointBase) 各自从 1 单调递增，
   * 删除不回收（G4）；本方法只发号，存名仍走 setName。
   * @returns {string}
   */
  nextFallbackName(sessionType, endpointBase) {
    if (typeof sessionType !== 'string' || sessionType.length === 0) throw new TypeError('nextFallbackName needs a non-empty sessionType');
    if (typeof endpointBase !== 'string' || endpointBase.length === 0) throw new TypeError('nextFallbackName needs a non-empty endpointBase');
    const key = `${sessionType}\u0000${endpointBase}`;
    const n = (this.#endpointSeq.get(key) ?? 0) + 1;
    this.#endpointSeq.set(key, n);
    return `${endpointBase} #${n}`;
  }

  /**
   * 同步某个 Channel 的 generation 与 DevSession 生命周期（RFC §2.1/§2.3.1）：
   * 只有会话对象自己知道真实代次，注册表/DevSessionIndex 在状态迁移点调用这里推进；
   * 回退拒绝，不静默接受旧代次。传 `state` 时同步 DevSession.state（不写进 Channel/设备轴）。
   *
   * @returns {{ ok: boolean, changed?: boolean, generation?: number, code?: string, problem?: string }}
   */
  advanceChannelGeneration(devSessionId, generation, { scope, state = undefined } = {}) {
    const resolved = requireScope(scope);
    const entry = this.get(devSessionId, { scope: resolved });
    if (entry === null) return { ok: false, code: 'session/not-found', problem: `no session ${devSessionId}` };
    if (!Number.isInteger(generation) || generation < 0) {
      return { ok: false, code: 'session/validation-failed', problem: 'generation must be a non-negative integer' };
    }
    if (generation < entry.generation) {
      return {
        ok: false,
        code: 'session/validation-failed',
        problem: `generation ${generation} is older than ${entry.generation}`,
        stale: true,
      };
    }
    let changed = false;
    if (generation > entry.generation) {
      const verdict = this.#index.advanceChannel(entry.channelId, generation);
      if (!verdict.ok) return verdict;
      changed = true;
    }
    const nextState = state === undefined ? entry.devSessionState : state;
    const indexed = this.#index.devSession(devSessionId);
    const stateChanged = nextState !== entry.devSessionState;
    const generationChanged = indexed === null || indexed.generation !== generation;
    if (stateChanged || generationChanged) {
      const transitioned = this.#index.transitionDevSession(devSessionId, {
        ...(stateChanged ? { state: nextState } : {}),
        generation,
      });
      if (!transitioned.ok) return transitioned;
      changed = true;
    }
    if (changed) {
      this.#entries.set(devSessionId, Object.freeze({
        ...entry,
        generation,
        devSessionState: nextState,
      }));
    }
    return { ok: true, changed, generation };
  }

  remove(devSessionId) {
    // 名字随会话消失；#endpointSeq 不动，序号不回收
    this.#names.delete(devSessionId);
    const entry = this.#entries.get(devSessionId);
    if (entry === undefined) return false;
    this.#entries.delete(devSessionId);
    // close 与索引同步：closed 终态保留唯一性记录（同 id 不可复活），目标占用随之释放。
    this.#index.transitionDevSession(devSessionId, { state: 'closed', generation: entry.generation });
    return true;
  }

  clear() {
    for (const [devSessionId, entry] of this.#entries) {
      this.#index.transitionDevSession(devSessionId, { state: 'closed', generation: entry.generation });
    }
    this.#entries.clear();
    this.#names.clear();
    this.#endpointSeq.clear();
    this.#seenDevSessionIds.clear();
    this.#seenChannelIds.clear();
    this.#index.clear();
  }

  /**
   * A unique id from a caller-supplied factory. A collision gets a numeric
   * suffix rather than an error: an injected factory may legitimately return a
   * predictable id that is already taken by a closed-then-reopened session.
   */
  uniqueId(factory) {
    let id = String(factory());
    while (this.#entries.has(id)) id = `${id}-${++this.#fallbackId}`;
    return id;
  }
}
