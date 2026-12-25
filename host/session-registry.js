import { entryVisible, requireScope } from './project-scope.js';
import {
  CHANNEL_ROLE,
  CHANNEL_ROLES,
  channelIdProblem,
  devSessionIdProblem,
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

    const resolvedProjectKey = typeof projectKey === 'string' && projectKey.trim() !== ''
      ? projectKey.trim()
      : (typeof meta?.projectKey === 'string' && meta.projectKey.trim() !== '' ? meta.projectKey.trim() : undefined);
    if (resolvedProjectKey !== undefined) {
      const ownerOfSession = this.#seenDevSessionIds.get(devSessionId);
      if (ownerOfSession !== undefined && ownerOfSession !== resolvedProjectKey) {
        throw new Error(`session ${devSessionId} belongs to another project`);
      }
      const ownerOfChannel = this.#seenChannelIds.get(resolvedChannelId);
      if (ownerOfChannel !== undefined && ownerOfChannel !== resolvedProjectKey) {
        throw new Error(`channel ${resolvedChannelId} belongs to another project`);
      }
      this.#seenDevSessionIds.set(devSessionId, resolvedProjectKey);
      this.#seenChannelIds.set(resolvedChannelId, resolvedProjectKey);
      if (meta.projectKey === undefined) meta = { ...meta, projectKey: resolvedProjectKey };
    }

    const entry = Object.freeze({
      id: devSessionId,
      devSessionId,
      channelId: resolvedChannelId,
      role,
      projectKey: resolvedProjectKey ?? null,
      targetDeviceId,
      executionHostId,
      generation,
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

  remove(devSessionId) {
    // 名字随会话消失；#endpointSeq 不动，序号不回收
    this.#names.delete(devSessionId);
    return this.#entries.delete(devSessionId);
  }

  clear() {
    this.#entries.clear();
    this.#names.clear();
    this.#endpointSeq.clear();
    this.#seenDevSessionIds.clear();
    this.#seenChannelIds.clear();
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
