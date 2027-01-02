import {
  isStrongPortIdentity,
  normalizeRequestedIdentity,
} from './port-catalog.js';

/**
 * 物理端口资源键与互斥的唯一实现（串口打开与跨项目设备授权共用，不要另造第二套表）。
 *
 * 键规范（同一物理端口的所有别名归到同一个键，跨项目共享，projectKey 不参与键）：
 * - 路径键：`path:<CANONICAL>`。trim 后剥掉 Windows 设备命名空间前缀
 *   （`\\.\COM7` / `\\?\COM7`），再按不区分大小写统一大写；`com7`、`COM7`、
 *   `\\.\COM7`、`\\?\COM7` 都得到 `path:COM7`。
 * - 强身份键：`id:<NORMALIZED>`。只收强身份（PnP 实例 id 大写归一、序列号保持
 *   原大小写）；COM 路径形态一律落到路径键，不产生 id 键。
 *
 * 一次打开可能同时带有路径、请求 stableId、目录解析出的 pnpId/serialNumber/stableId
 * 等多个别名。调用方把 `physicalPortResourceKeys(...)` 返回的整组键一次性交给
 * `PhysicalPortLock.acquire`，保证：
 * - 组内全部键要么同时占住、要么一个都不占（原子）；
 * - 与任何已持有会话的键集合有交集就是同一物理端口 → 拒绝（返回 null）；
 * - 打开失败时必须显式 `release(ownerId, token)`；迟到/旧 id 的 close 因 token 或
 *   owner 不再匹配而不会释放新持有者的锁；
 * - 服务销毁时 `clear()` 兜底释放全部占位。
 */
export const PHYSICAL_PORT_BUSY_REASON = 'port-busy';

/**
 * 物理端口路径的规范键；不是非空字符串时返回 null。
 * 只用于比较/互斥，不改写调用方传给驱动的原始 path。
 */
export function canonicalPortPath(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim();
  if (text === '') return null;
  if (text.startsWith('\\\\?\\') || text.startsWith('\\\\.\\')) text = text.slice(4);
  return text.length > 0 ? text.toUpperCase() : null;
}

/**
 * 一个打开请求可能指向的物理端口资源键（去重后的数组）。
 *
 * @param {object} [request]
 * @param {string | null} [request.path] 请求/目录里的端口路径（任意别名形态即可）
 * @param {string | null} [request.stableId] 请求方给的 stableId
 * @param {string | null} [request.strongStableId] 解析后的强身份
 * @param {string | null} [request.effectiveStableId] 最终生效的强身份
 * @param {object | null} [request.catalogIdentity] 目录匹配行（可含 path/stableId/pnpId/serialNumber）
 * @returns {string[]}
 */
export function physicalPortResourceKeys({
  path = null,
  stableId = null,
  strongStableId = null,
  effectiveStableId = null,
  catalogIdentity = null,
} = {}) {
  const keys = new Set();
  const addPath = (value) => {
    const canonical = canonicalPortPath(value);
    if (canonical !== null) keys.add(`path:${canonical}`);
  };
  const addIdentity = (value) => {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.startsWith('\\\\?\\') || trimmed.startsWith('\\\\.\\')) {
        addPath(trimmed);
        return;
      }
    }
    const id = normalizeRequestedIdentity(value);
    if (id === null) return;
    if (/^COM\d+$/i.test(id)) {
      addPath(id);
      return;
    }
    if (isStrongPortIdentity(id)) keys.add(`id:${id}`);
  };
  addPath(path);
  addIdentity(stableId);
  addIdentity(strongStableId);
  addIdentity(effectiveStableId);
  if (catalogIdentity !== null && typeof catalogIdentity === 'object') {
    addPath(catalogIdentity.path);
    addIdentity(catalogIdentity.stableId);
    addIdentity(catalogIdentity.pnpId);
    addIdentity(catalogIdentity.serialNumber);
  }
  return [...keys];
}

/**
 * 进程内物理端口互斥表。跨项目共享：键里没有 projectKey，projectKey 只作为
 * 持有元数据保留在内部，不会出现在冲突结果里。
 */
export class PhysicalPortLock {
  #locks = new Map();
  #owners = new Map();
  #quarantined = new Set();

  /**
   * 原子占位。成功返回不可伪造的 Symbol token；任一键已被占用返回 null（不泄露持有者）。
   * 空键集合没有可互斥的物理端口，返回 null。
   *
   * @param {Iterable<string>} keys
   * @param {{ ownerId: string, projectKey?: string | null }} owner
   * @returns {symbol | null}
   */
  acquire(keys, { ownerId, projectKey = null } = {}) {
    if (typeof ownerId !== 'string' || ownerId === '') {
      throw new TypeError('ownerId must be a non-empty string');
    }
    if (this.#owners.has(ownerId) || this.#quarantined.has(ownerId)) return null;
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    if (uniqueKeys.length === 0) return null;
    for (const key of uniqueKeys) {
      if (this.#locks.has(key)) return null;
    }
    const token = Symbol(`physical-port-lock:${ownerId}`);
    for (const key of uniqueKeys) {
      this.#locks.set(key, { token, ownerId, projectKey });
    }
    this.#owners.set(ownerId, { token, keys: uniqueKeys, projectKey });
    return token;
  }

  /**
   * 精确释放。传入 token 时必须与当前所有者 token 一致；不匹配（迟到的旧 close、
   * 已被替换的会话）什么都不做并返回 false。省略 token 才按 ownerId 释放。
   *
   * @param {string} ownerId
   * @param {symbol | undefined} [token]
   * @returns {boolean}
   */
  release(ownerId, token = undefined) {
    if (this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined) return false;
    if (token !== undefined && owned.token !== token) return false;
    for (const key of owned.keys) {
      if (this.#locks.get(key)?.token === owned.token) this.#locks.delete(key);
    }
    this.#owners.delete(ownerId);
    return true;
  }

  /**
   * 原子换键：只有当前 token 持有者可以把自己的整组物理键从旧集合换成新集合。
   * 新集合中任何键若被其他持有者占用，则整个换键失败、原键保持不变（绝不部分接管）。
   * 用于同一会话重连/迁移到新路径时更新保护范围。
   *
   * @param {string} ownerId
   * @param {symbol} token
   * @param {Iterable<string>} keys
   * @returns {boolean}
   */
  rekey(ownerId, token, keys) {
    if (this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined || token === undefined || owned.token !== token) return false;
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    if (uniqueKeys.length === 0) return false;
    for (const key of uniqueKeys) {
      const holder = this.#locks.get(key);
      if (holder !== undefined && holder.token !== owned.token) return false;
    }
    for (const key of owned.keys) {
      if (this.#locks.get(key)?.token === owned.token && !uniqueKeys.includes(key)) {
        this.#locks.delete(key);
      }
    }
    for (const key of uniqueKeys) {
      this.#locks.set(key, { token: owned.token, ownerId, projectKey: owned.projectKey ?? null });
    }
    owned.keys = uniqueKeys;
    return true;
  }

  /**
   * 增量加键：保留已有全部物理键，再原子加入新目标键。用于重连/迁移在驱动 open 前先保护新目标，
   * 但尚不能确认旧句柄释放时绝不提前删除旧键。新键任一被其他持有者占用则整次失败、原键不变。
   *
   * @param {string} ownerId
   * @param {symbol} token
   * @param {Iterable<string>} keys
   * @returns {boolean}
   */
  extend(ownerId, token, keys) {
    if (this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined || token === undefined || owned.token !== token) return false;
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    for (const key of uniqueKeys) {
      const holder = this.#locks.get(key);
      if (holder !== undefined && holder.token !== owned.token) return false;
    }
    for (const key of uniqueKeys) {
      if (!owned.keys.includes(key)) owned.keys.push(key);
      this.#locks.set(key, { token: owned.token, ownerId, projectKey: owned.projectKey ?? null });
    }
    return true;
  }

  /**
   * 原子退掉同一持有者的指定旧键：只有集合内的键被释放，当前目标键继续保留。
   * 用于旧句柄已确认释放且代次有效后的延迟退键；隔离中的持有者拒绝退键。
   *
   * @param {string} ownerId
   * @param {symbol} token
   * @param {Iterable<string>} keys
   * @returns {boolean}
   */
  retire(ownerId, token, keys) {
    if (this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined || token === undefined || owned.token !== token) return false;
    const uniqueKeys = [...new Set(Array.from(keys ?? []).filter((key) => typeof key === 'string' && key !== ''))];
    if (uniqueKeys.length === 0) return true;
    for (const key of uniqueKeys) {
      if (!owned.keys.includes(key)) return false;
    }
    const remove = new Set(uniqueKeys);
    owned.keys = owned.keys.filter((key) => !remove.has(key));
    for (const key of uniqueKeys) {
      if (this.#locks.get(key)?.token === owned.token) this.#locks.delete(key);
    }
    if (owned.keys.length === 0) this.#owners.delete(ownerId);
    return true;
  }

  /**
   * 仅在服务已独立确认旧句柄真正释放后，解除隔离但仍保留该持有者的键占位，
   * 让同一会话能在不放给其他项目的前提下安全重试。
   */
  unquarantine(ownerId, token = undefined) {
    if (!this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined) return false;
    if (token !== undefined && owned.token !== token) return false;
    this.#quarantined.delete(ownerId);
    return true;
  }

  /**
   * 仅在服务已独立确认旧句柄真正释放后，解除隔离并释放该持有者的全部键。
   * 普通失败保持隔离；clear() 仍是服务销毁的兜底。
   */
  releaseQuarantined(ownerId, token = undefined) {
    if (!this.#quarantined.has(ownerId)) return false;
    const owned = this.#owners.get(ownerId);
    if (owned === undefined) return false;
    if (token !== undefined && owned.token !== token) return false;
    for (const key of owned.keys) {
      if (this.#locks.get(key)?.token === owned.token) this.#locks.delete(key);
    }
    this.#owners.delete(ownerId);
    this.#quarantined.delete(ownerId);
    return true;
  }

  /**
   * 隔离一个持有者：保留它当前占用的全部物理键，并拒绝之后的 release/rekey。
   * 用于 transport 状态无法确认已关闭的失败收尾；只有 clear()（服务销毁）能清除。
   */
  quarantine(ownerId, token = undefined) {
    const owned = this.#owners.get(ownerId);
    if (owned === undefined) return false;
    if (token !== undefined && owned.token !== token) return false;
    this.#quarantined.add(ownerId);
    return true;
  }

  get hasQuarantinedOwners() {
    return this.#quarantined.size > 0;
  }

  isQuarantined(ownerId) {
    return this.#quarantined.has(ownerId);
  }

  hasOwner(ownerId) {
    return this.#owners.has(ownerId);
  }

  /** 当前持有者的键集合只读副本（用于按路径差异判断是否需要迁移换键）。 */
  keysOf(ownerId) {
    const owned = this.#owners.get(ownerId);
    return owned === undefined ? [] : [...owned.keys];
  }

  clear() {
    this.#locks.clear();
    this.#owners.clear();
    this.#quarantined.clear();
  }
}
