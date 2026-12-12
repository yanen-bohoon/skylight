import { entryVisible, requireScope } from './project-scope.js';

/**
 * The one place that knows which sessions are open.
 *
 * A session is registered with its `kind`; the registry never asks a session
 * what it is. That is the whole point: before this existed, `SerialLogService`
 * answered "is this an SSH session?" by inspecting the session object at
 * seventeen call sites, so a third session kind meant editing every one.
 *
 * Adding a kind now means adding it to `SESSION_KINDS` and giving the service a
 * projection for it. Nothing else has to learn the new shape.
 */

/** The session kinds the Host can own. */
export const SESSION_KINDS = Object.freeze({
  SERIAL: 'serial',
  SSH_TERMINAL: 'ssh-terminal',
});

/**
 * An insertion-ordered set of open sessions, keyed by id.
 *
 * Entries are frozen: a session's kind never changes, and its metadata is
 * written once at open. Everything mutable lives on the session itself.
 */
export class SessionRegistry {
  #entries = new Map();
  #fallbackId = 0;
  // 名字与兜底序号都是运行期内存：entry 与 meta 仍冻结，计数器不挂 meta
  #names = new Map();
  #endpointSeq = new Map();

  get size() {
    return this.#entries.size;
  }

  /**
   * @param {{ id: string, kind: string, session: object, meta?: object }} entry
   * @returns {Readonly<{ id: string, kind: string, session: object, meta: object }>}
   */
  add({ id, kind, session, meta = {} }) {
    if (typeof id !== 'string' || id.length === 0) throw new TypeError('SessionRegistry.add needs a non-empty id');
    if (typeof kind !== 'string' || kind.length === 0) throw new TypeError('SessionRegistry.add needs a non-empty kind');
    if (session === null || typeof session !== 'object') throw new TypeError('SessionRegistry.add needs a session object');
    if (this.#entries.has(id)) throw new Error(`session ${id} is already registered`);
    const entry = Object.freeze({ id, kind, session, meta });
    this.#entries.set(id, entry);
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
  get(id, { scope } = {}) {
    const resolved = requireScope(scope);
    const entry = this.#entries.get(id) ?? null;
    return entry !== null && this.#matches(entry, resolved) ? entry : null;
  }

  /** The entry when it exists *and* is of `kind`, otherwise null. */
  ofKind(id, kind, { scope } = {}) {
    const entry = this.get(id, { scope });
    return entry !== null && entry.kind === kind ? entry : null;
  }

  /** @returns {object | null} the session itself, or null when the id is unknown */
  session(id, { scope } = {}) {
    return this.get(id, { scope })?.session ?? null;
  }

  /** @returns {object | null} the session when it is of `kind`, otherwise null */
  sessionOfKind(id, kind, { scope } = {}) {
    return this.ofKind(id, kind, { scope })?.session ?? null;
  }

  /** Every entry in open order. */
  entries({ scope } = {}) {
    const resolved = requireScope(scope);
    return [...this.#entries.values()].filter((entry) => this.#matches(entry, resolved));
  }

  /** Every entry of one kind, in open order. */
  byKind(kind, { scope } = {}) {
    return this.entries({ scope }).filter((entry) => entry.kind === kind);
  }

  /**
   * The most recently opened entry of one kind, or null.
   *
   * This replaces the "iterate everything and remember the last non-SSH one"
   * loops: the question was always "the active session *of this kind*".
   */
  active(kind, { scope } = {}) {
    const list = this.byKind(kind, { scope });
    return list.length === 0 ? null : list[list.length - 1];
  }

  has(id) {
    return this.#entries.has(id);
  }

  /** @returns {string | undefined} 未设名或已随会话删除时为 undefined */
  nameOf(id) {
    return this.#names.get(id);
  }

  /**
   * 幂等：同名重复调用不产生任何变化；只改名字，entry 与 meta 保持冻结。
   * @returns {boolean} 名字是否真的变了
   */
  setName(id, name) {
    if (typeof name !== 'string' || name.length === 0) throw new TypeError('SessionRegistry.setName needs a non-empty name');
    if (this.#names.get(id) === name) return false;
    this.#names.set(id, name);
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

  remove(id) {
    // 名字随会话消失；#endpointSeq 不动，序号不回收
    this.#names.delete(id);
    return this.#entries.delete(id);
  }

  clear() {
    this.#entries.clear();
    this.#names.clear();
    this.#endpointSeq.clear();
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
