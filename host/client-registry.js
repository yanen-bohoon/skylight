// 令牌 → 作用域的绑定表（§2.2 L4，只 import L0）。K3 的唯一授权点。
//
// 权限只由令牌定：root token（发现文件里那把，只有壳/启动器读得到）→ `{level:'global'}`；
// 项目级令牌（`/client/register` 用 root token 换出）→ `{level:'project', projectKey}`
// （注册时定死）。payload 里的 `scope`/`projectKey` 只是提示，加宽的提示在 `authorize()`
// 里被拒成 `session/scope-required`（§4.1 K3 第 1、3 条）。
//
// 公开面只三件：`register` / `scopeOf` / `revoke`。`clientTokenOf` 是"只提取、不校验"的
// 纯读取辅助函数（§4.1 v5-3），刻意**不**挂在实例上——它一旦成为注册表的方法，
// "提取"与"校验"就会在下一个调用点合成一处，第二个授权判据就是这么长出来的。
import { randomBytes, timingSafeEqual as nodeTimingSafeEqual } from 'node:crypto';
// 令牌形状（字节数 / 43 字符 / base64url 判据）只在 `app/announce.mjs` 写一次——那是 root
// token 的产地（§6）。这里 import 它，不复制第二份：两处各写一个 43，迟早差一。
import { assertRootToken, ROOT_TOKEN_BYTES, ROOT_TOKEN_LENGTH } from '../app/announce.mjs';
import { CLIENT_KINDS, SCOPE_REQUIRED_CODE, TOKEN_HEADER, TOKEN_QUERY } from './protocol.js';

/** root token 的随机源字节数与最终长度（§6：32 字节随机 → base64url 43 字符）。 */
export { ROOT_TOKEN_BYTES };
export const TOKEN_LENGTH = ROOT_TOKEN_LENGTH;

/**
 * 令牌等级。`session` 在主机关侧**没有生产者**（§8.1 v4-G）：它仍留在 `project-scope.js`
 * 的 `SCOPE_LEVELS` 里供 `resolveScope` 用，但令牌永远解析不出它。
 */
export const TOKEN_SCOPE_LEVELS = Object.freeze(['global', 'project']);

const BASE64URL_43 = /^[A-Za-z0-9_-]{43}$/;

/**
 * 客户端注销观察者（供发现选择等按可信 clientId 归属的缓存随注销回收）。
 * 不改写注册表公开面（实例方法仍只有 register/scopeOf/revoke）；观察者失败不影响撤销结果。
 */
const revocationObservers = new WeakMap();

function notifyClientRevoked(registry, clientIds) {
  const observers = revocationObservers.get(registry);
  if (observers === undefined || observers.size === 0) return;
  const uniqueIds = Object.freeze([...new Set(clientIds.filter((id) => Number.isInteger(id)))]);
  if (uniqueIds.length === 0) return;
  for (const observer of [...observers]) {
    try {
      observer(uniqueIds);
    } catch {
      // 观察者回收失败不得改变令牌撤销结果。
    }
  }
}

/**
 * 订阅“可信客户端注销”（revoke 或 root 轮换清空项目令牌）事件。
 * @returns {() => void} 取消订阅函数（幂等）
 */
export function observeClientRevocations(registry, observer) {
  if (!(registry instanceof ClientRegistry)) throw new TypeError('observeClientRevocations needs a ClientRegistry');
  if (typeof observer !== 'function') throw new TypeError('observer must be a function');
  let observers = revocationObservers.get(registry);
  if (observers === undefined) {
    observers = new Set();
    revocationObservers.set(registry, observers);
  }
  observers.add(observer);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    observers.delete(observer);
    if (observers.size === 0) revocationObservers.delete(registry);
  };
}

/** 带 `code` 的错误，与 `host/operation-result.js` 的 `failure()` 信封同形（动作层 catch 后原样包）。 */
const codedError = (code, message, details = null) => Object.assign(
  new Error(message),
  { code, ...(details !== null && typeof details === 'object' && Object.keys(details).length > 0 ? { details } : {}) },
);

/**
 * 等长比较：长度不同直接判否——`timingSafeEqual` 对不等长缓冲会抛，而令牌格式固定 43 字符，
 * 长度本来就是公开信息，不必为了它去对齐长度（对齐反而会造出"等长的另一把令牌"）。
 */
function equalToken(left, right, compare) {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && compare(a, b);
}

/**
 * 一次请求自带的原始令牌，**只提取、不校验、不查表、不抛**（§4.1 v5-3）。
 *
 * `/rpc` 取请求头；`/events`、`/mcp` 的浏览器客户端用不了自定义头，取 `?token=`。
 * 缺失、类型不对、URL 解析失败一律 `undefined`——校验交给 `scopeOf`，它才是判据。
 *
 * @param {{ headers?: object, url?: unknown } | null | undefined} request
 * @returns {string | undefined}
 */
export function clientTokenOf(request) {
  const headers = request?.headers;
  const header = typeof headers?.get === 'function'
    ? headers.get(TOKEN_HEADER)
    : headers !== null && typeof headers === 'object'
      ? Object.entries(headers).find(([name]) => name.toLowerCase() === TOKEN_HEADER)?.[1]
      : undefined;
  // 数组（Node 对重复头给数组）或非字符串不是一块令牌：不猜、不拼。
  if (typeof header === 'string' && header !== '') return header;

  const url = request?.url;
  if (typeof url === 'string' || url instanceof URL) {
    try {
      const query = new URL(String(url), 'http://127.0.0.1').searchParams.get(TOKEN_QUERY);
      if (typeof query === 'string' && query !== '') return query;
    } catch {
      // 非法 URL 就是"没带令牌"，不是错误。
    }
  }
  return undefined;
}

/**
 * 令牌 → 作用域的绑定表。表只活在内存里：主机重启即两把令牌全部失效（§4.1）。
 */
export class ClientRegistry {
  #rootToken;
  #byToken = new Map();
  #nextClientId = 1;
  #nextDiscoveryEpoch = 1;
  #rootDiscoveryEpoch = 'root-1';
  #rootRotation = 1;
  #timingSafeEqual;
  #now;

  /**
   * @param {{ rootToken?: string, timingSafeEqual?: Function, now?: () => number }} [options]
   *   `rootToken` 缺省时现生成一把（主机侧写法）；测试传入固定值，或注入比较器观察调用。
   */
  constructor({ rootToken, timingSafeEqual = nodeTimingSafeEqual, now = Date.now } = {}) {
    this.#timingSafeEqual = timingSafeEqual;
    this.#now = now;
    this.#rootToken = assertRootToken(rootToken ?? generateToken(), 'rootToken');
  }

  /** 本次运行那把 root token（只给组合根写进发现文件；判它是否有效仍走 `scopeOf`）。 */
  get rootToken() {
    return this.#rootToken;
  }

  /**
   * 发一把项目级令牌（`/client/register` 的两次调用：先用 `scopeOf` 的 `global` 验 root，
   * 再调这里发令牌）。记录按 §4.1 K3 第 5 条定死 `{kind, projectKey, agent, pid, createdAt}`，
   * 冻结后不可变；`kind` 只作分类（`openedBy`/审计/`host/human-only`），不隐含任何权限。
   *
   * 显式只取这五个字段：调用方传进来的 `level`/`scope` 之类自报字段一个都不进记录。
   *
   * @param {{ kind: string, projectKey: string, agent?: string | null, pid?: number | null }} input
   * @returns {{ clientId: number, token: string, scope: object, record: object }} `/client/register` 的响应
   */
  register({ kind, projectKey, agent = null, pid = null } = {}) {
    if (!CLIENT_KINDS.includes(kind)) throw new TypeError(`client kind must be one of ${CLIENT_KINDS.join('/')}`);
    if (typeof projectKey !== 'string' || projectKey.trim() === '') throw new TypeError('projectKey must be a non-empty string');
    const record = Object.freeze({
      kind,
      projectKey: projectKey.trim(),
      agent: typeof agent === 'string' && agent.trim() !== '' ? agent.trim() : null,
      pid: Number.isInteger(pid) ? pid : null,
      createdAt: this.#now(),
    });
    const token = generateToken();
    const clientId = this.#nextClientId++;
    // 每次注册唯一的活体纪元：root 轮换后 clientId 会复用，不能只凭 clientId 认定旧请求仍属同一调用方。
    const discoveryEpoch = `reg-${this.#nextDiscoveryEpoch++}`;
    this.#byToken.set(token, Object.freeze({ clientId, discoveryEpoch, record }));
    return { clientId, token, scope: Object.freeze(projectScopeOf(record)), record };
  }

  /**
   * 唯一授权点：令牌 → `{level, projectKey}`（root → `global`；项目级 → `project`）。
   *
   * 参数**只是令牌**，不接受 `{level, projectKey}` 这种自报作用域——那等于让 payload 授权。
   * 未知/已撤销/缺失/形状不对一律 `host/unauthorized`，永不返回 `level:'session'`。
   *
   * @param {unknown} token
   * @returns {{ level: 'global' | 'project', projectKey?: string }} 冻结对象
   */
  scopeOf(token) {
    // 形状不对等于"没带令牌"：不查表、不走比较，直接拒。
    const candidate = typeof token === 'string' && BASE64URL_43.test(token) ? token : null;
    // root 先比：壳每次请求都带它，命中即返回。
    if (candidate !== null && equalToken(candidate, this.#rootToken, this.#timingSafeEqual)) {
      return Object.freeze({ level: 'global' });
    }
    // 表里每条都等长比一遍（不提前 return）：命中与否不能从耗时上看出来。
    let match = null;
    for (const [known, entry] of this.#byToken) {
      if (candidate !== null && equalToken(candidate, known, this.#timingSafeEqual)) match = entry;
    }
    if (match === null) throw codedError('host/unauthorized', 'token is missing, unknown, or revoked');
    return Object.freeze(projectScopeOf(match.record));
  }

  /** 撤销一把令牌。幂等：已撤销/未知/非字符串都返回 false，不抛。 */
  revoke(token) {
    if (typeof token !== 'string' || token === '') return false;
    // 用等长比较定位而不是 `Map.has`：后者是 `===`，"前缀对不上"的耗时能读出来。
    let dropped = 0;
    const removedClientIds = [];
    for (const [known, entry] of [...this.#byToken.entries()]) {
      if (!equalToken(token, known, this.#timingSafeEqual)) continue;
      this.#byToken.delete(known);
      removedClientIds.push(entry.clientId);
      dropped++;
    }
    if (removedClientIds.length > 0) notifyClientRevoked(this, removedClientIds);
    return dropped > 0;
  }

  /**
   * 主机重启语义：轮换 root token 并清空全部项目级令牌（§4.1"主机重启即两把全部失效"）。
   * 测试与"重新拉起主机"共用这一条路径，不让"失效"这件事散成两处。
   *
   * @returns {string} 新的 root token
   */
  rotateRootToken() {
    const removedClientIds = [...this.#byToken.values()].map((entry) => entry.clientId);
    this.#rootToken = generateToken();
    this.#byToken.clear();
    this.#nextClientId = 1;
    this.#rootRotation += 1;
    this.#rootDiscoveryEpoch = `root-${this.#rootRotation}`;
    if (removedClientIds.length > 0) notifyClientRevoked(this, removedClientIds);
    return this.#rootToken;
  }

  /**
   * 动作层入口那一步（§4.1 K3 第 3、4 条）：先 `scopeOf` 现取权威作用域，再拿 payload
   * 里的提示去对。提示只是提示——与绑定值冲突就是越权，`session/scope-required`。
   *
   * @param {unknown} token 本次请求自带的原始令牌（`clientTokenOf` 的返回值）
   * @param {{ scope?: { level?: unknown, projectKey?: unknown }, projectKey?: unknown }} [hint] `params` 里的提示字段
   * @returns {{ scope: object, record: object | null }} `record` 为 null 表示 root（壳）
   */
  authorize(token, hint = {}) {
    const scope = this.scopeOf(token);
    const source = hint !== null && typeof hint === 'object' ? hint : {};
    const declared = source.scope !== null && typeof source.scope === 'object' ? source.scope : {};
    const refuse = (field, asked) => codedError(
      SCOPE_REQUIRED_CODE,
      `token is bound to ${field} ${JSON.stringify(scope[field] ?? null)}, the request asked for ${JSON.stringify(asked)}`,
    );

    const { level } = declared;
    if (level !== undefined && level !== null) {
      // 不在两个等级里（含 'session'）、或非字符串：越权，不是参数写错。
      if (typeof level !== 'string' || !TOKEN_SCOPE_LEVELS.includes(level)) throw refuse('level', level);
      // 非壳求 global、或壳求 project：都是"要拿令牌没给的东西"。
      if (level !== scope.level) throw refuse('level', level);
    }
    const asked = declared.projectKey ?? source.projectKey;
    if (asked !== undefined && asked !== null) {
      if (typeof asked !== 'string' || asked.trim() === '') throw refuse('projectKey', asked);
      // 与绑定值必须逐字一致（大小写不同就是另一个项目键）；root 没有绑定项目，无需比。
      if (scope.level === 'project' && asked.trim() !== scope.projectKey) throw refuse('projectKey', asked);
    }
    const entry = this.#byToken.get(token) ?? null;
    return {
      scope,
      record: entry?.record ?? null,
      // 可信主体标识：同一项目下两把不同令牌必须能区分（幂等缓存按主体隔离）；
      // root token 没有登记记录，clientId 为 null，由身份种类/actor 区分。
      clientId: entry?.clientId ?? null,
      // 仅用于活体复核本次注册/root 代次的身份（不进入对外契约、不参与授权判定）。
      discoveryEpoch: entry?.discoveryEpoch ?? this.#rootDiscoveryEpoch,
    };
  }
}

/**
 * 模块级同一判据（动作层不必为了一次解析去拿实例，也少一个"第二份 scopeOf"的借口）。
 *
 * @param {unknown} token
 * @param {{ registry: ClientRegistry }} options
 */
export function scopeOf(token, { registry } = {}) {
  if (!(registry instanceof ClientRegistry)) throw new TypeError('scopeOf needs the host client registry');
  return registry.scopeOf(token);
}

/** 装配入口（组合根用）：root token 缺省现生成——每次主机运行一把新的。 */
export function createClientRegistry(options = {}) {
  return new ClientRegistry(options);
}

/** 记录 → 作用域。项目级记录永远只解出 `project`；`global` 只有 root 一条路。 */
function projectScopeOf(record) {
  return { level: 'project', projectKey: record.projectKey };
}

/** 32 字节随机 → 43 字符 base64url（§6）。 */
function generateToken() {
  return randomBytes(ROOT_TOKEN_BYTES).toString('base64url');
}
