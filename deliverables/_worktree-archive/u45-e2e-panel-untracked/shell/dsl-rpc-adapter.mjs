import { ACTION_NAMES } from '../host/protocol.js';
import { failure } from '../host/operation-result.js';
import { SERIAL_LOG_ROUTES, SERIAL_LOG_ALIAS_ROUTES } from '../host/rpc.js';

/**
 * 渲染层旧方法名 → 冻结动作（§4.4）的**唯一**转接处（U45）。
 *
 * 为什么在这里：面板（`client-src/`）只认识 DSH 时代的 21 条 `serialLog/*` 方法名，而独立主机
 * `app/main.mjs` 只挂冻结 `/rpc`（39 个动作，未知动作回 `未知动作 X`）。两者之间必须有一层翻译，
 * 而这层**只能**住在壳主进程序里：
 *
 * - 渲染层（`client.js` 壳模式组合根）没有旧形状 → 新形状的语义知识，也不该有：它正是要供 DSH
 *   与壳两条宿主共用的一份成品；
 * - `shell/bridge.mjs` 是接缝在宿主侧的**字节层**，让它认识动作名就把一份契约副本塞进了传输；
 * - 独立主机上**不许**挂 DSH 的 26 条旧路由（契约冻结），DSH 插件路径也必须原样走它自己的路由。
 *   壳主进程序是两条路唯一分岔的地方：`--shell` 那条进这里，DSH 那条根本不经过这里。
 *
 * G4：本文件里**不出现**任何冻结动作名字面量——旧名从 `SERIAL_LOG_ROUTES` 派生，目标一律写成
 * `ACTION_NAMES.<族>[下标]`（与 `host/actions.js` 一样按族按下标取）。
 */

/**
 * 21 条旧名 → 冻结动作 + 参数/回包形状。旧名不写字面量：从 26 条冻结路由表里按路径取
 * （`OLD[path]`），路径本身就是那份表里的键，不会和动作表混为一谈。
 *
 * 语义逐个按老处理器 `createSerialLogRpcHandler` 的 case 读出来的，不是按名字猜：
 *
 * | 旧名 | 冻结动作 | 语义依据 |
 * | --- | --- | --- |
 * | `serialLog/ports/list` | `ports.list` | 同名同义（`inUse` 在全机口径上一致） |
 * | `serialLog/session/open` | `serial[0]` | 都是 `service.open({...options, channel:'panel'})` |
 * | `serialLog/session/close` | `sessions[4]` | 旧回 `{closed:true}`，新回 `{sessionId, closed}`（多一个键） |
 * | `serialLog/session/current` | `sessions.list` | **不是** `sessions.get`：老 case 回的是 `findSerialSession` 的一条投影 + `projectKey`，即"当前串口会话"，面板拿它补列表 |
 * | `serialLog/session/list` | `sessions[0]` | 都是 `listSessions({scope})` |
 * | `serialLog/session/write` | `serial[1]` | 都是 `write(sessionId, bytes, {scope})` |
 * | `serialLog/ssh/terminal/open` | `ssh[0]` | 都是 `sshConnect.open({...})`，回 `{session, profile?}` |
 * | `serialLog/ssh/terminal/input` | `ssh[1]` | 壳 kind 在动作层本来就路由到 `writeTerminalInput`（人工面板那条） |
 * | `serialLog/ssh/terminal/resize` | `ssh[7]` | 都是 `resizeTerminal(id, cols, rows)`，回 `{cols, rows}` |
 * | `serialLog/ssh/terminal/active` | `sessions[2]` | 老 case 调 `setActiveSshTerminal`：设"人正在看的终端"，新的对应件是 `sessions.activate`（同一条活动会话选择），**不是** `ssh.interrupt` |
 * | `serialLog/ssh/terminal/archive` | `logs[4]` | `ssh.archive.get`：读归档记录（旧名为 `.../archive`） |
 * | `serialLog/ssh/terminal/archive-now` | `logs[5]` | `ssh.archive.now`：当场写一份归档 |
 * | `serialLog/ssh/guard/get` | `RETIRED[8]` | `ssh.guard.get`，回 `{guard}` |
 * | `serialLog/ssh/guard/set` | `RETIRED[9]` | `ssh.guard.set`，回 `{guard}` |
 * | `serialLog/ssh/profiles/list` | `RETIRED[1]` | 同名同义 |
 * | `serialLog/ssh/profiles/update` | `RETIRED[3]` | 同名同义，回 `{profile}` |
 * | `serialLog/ssh/profiles/repair` | `RETIRED[5]` | 同名同义，回 `{profile}` |
 * | `serialLog/ssh/profiles/rotate` | `RETIRED[6]` | 同名同义，回 `{profile}` |
 * | `serialLog/ssh/profiles/delete` | `RETIRED[4]` | 同名同义，旧 case 原样返回服务结果 |
 * | `serialLog/logs/sessions` | `logs[0]` | 同名同义 |
 * | `serialLog/logs/read` | `logs[1]` | 同名同义（旧 `sessionId` 而非 `directoryName`） |
 * | `serialLog/logs/settings` | `logs[3]` | 回 `{settings}` |
 * | `serialLog/logs/prune` | `logs[2]` | 回 prune 摘要 |
 *
 * 面板实际只用 21 条；另外 5 条（`ssh/profiles/create`、`ssh/host-key/changes`、
 * `ssh/profiles/audit`、`ssh/terminal/archive-now`、`serialLog/ports/list` 本身）面板目前没调，
 * 但路由表里有就一并接上：少了它们等于让旧名一半通一半不通，而映射本身不增加任何形状。
 */
const S = ACTION_NAMES.SSH;
const SER = ACTION_NAMES.SERIAL;
const SESS = ACTION_NAMES.SESSIONS;
const LOGS = ACTION_NAMES.LOGS;
const RETIRED = ACTION_NAMES.RETIRED;

/** 旧名（不含 `serialLog/` 前缀）→ `{ action, params, value }`。 */
const BINDINGS = Object.freeze({
  'ports/list': {
    action: RETIRED[0],
    params: () => ({}),
    value: (value) => value,
  },
  'session/open': {
    action: SER[0],
    // 旧词汇表与冻结动作同一张（`parseSerialOpenOptions`），所以只挑冻结动作认识的字段。
    params: (p) => pick(p, ['path', 'baudRate', 'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr', 'stableId',
      'presencePolicy', 'absenceTimeoutMs', 'waitForDeviceMs', 'reconnectDelaysMs', 'autoReconnect', 'maxLines',
      'maxBytes', 'name']),
    value: (value) => value,
  },
  'session/close': {
    action: SESS[4],
    params: (p) => ({ sessionId: p.sessionId }),
    // 旧面板只读 `value.closed`；新形状多一个 `sessionId`，不删不改。
    value: (value) => value,
  },
  'session/current': {
    action: SESS[0],
    // 老 case 按调用方作用域过滤，空结果回 `session: null`；列表再挑串口那条投影，语义一致。
    params: (p) => ({ scope: scopeOf(p) }),
    value: (value) => ({
      projectKey: value?.projectKey ?? null,
      session: (Array.isArray(value?.sessions) ? value.sessions : [])
        .find((entry) => entry?.sessionType !== 'ssh') ?? null,
    }),
  },
  'session/list': {
    action: SESS[0],
    params: (p) => ({ scope: scopeOf(p) }),
    // `sessions.list` 回的 `{projectKey, sessions}` 与旧 `session/list` 逐字同形。
    value: (value) => value,
  },
  'session/write': {
    action: SER[1],
    params: (p) => ({ sessionId: p.sessionId, data: p.data, ...(p.encoding === undefined ? {} : { encoding: p.encoding }) }),
    value: (value) => value,
  },
  'ssh/terminal/open': {
    action: S[0],
    params: (p) => pick(p, ['host', 'port', 'user', 'identityFile', 'password', 'profileId', 'managedKey', 'name']),
    value: (value) => value,
  },
  'ssh/terminal/input': {
    action: S[1],
    params: (p) => ({ sessionId: p.sessionId, data: p.data, ...(p.encoding === undefined ? {} : { encoding: p.encoding }) }),
    value: (value) => value,
  },
  'ssh/terminal/resize': {
    action: S[7],
    params: (p) => ({ sessionId: p.sessionId, cols: p.cols, rows: p.rows }),
    value: (value) => value,
  },
  'ssh/terminal/active': {
    action: SESS[2],
    params: (p) => ({ sessionId: p.sessionId ?? null }),
    // 旧回 `{sessionId, active:true}`；`sessions.activate` 回 `{activeSessionId, unreadCleared}`。
    // 适配回旧形状，面板只需要"这条被选中了吗"。
    value: (value) => ({ sessionId: value?.activeSessionId ?? null, active: true }),
  },
  'ssh/terminal/archive': {
    action: LOGS[4],
    params: (p) => ({ sessionId: p.sessionId }),
    value: (value) => value,
  },
  'ssh/terminal/archive-now': {
    action: LOGS[5],
    params: (p) => ({ sessionId: p.sessionId }),
    value: (value) => value,
  },
  'ssh/guard/get': {
    action: RETIRED[8],
    params: () => ({}),
    value: (value) => value,
  },
  'ssh/guard/set': {
    action: RETIRED[9],
    // 旧 payload 是 `{enabled?, custom?}`；冻结动作接收同一对键。
    params: (p) => pick(p, ['enabled', 'custom']),
    value: (value) => value,
  },
  'ssh/profiles/list': {
    action: RETIRED[1],
    params: (p) => pick(p, ['projectKey']),
    value: (value) => value,
  },
  'ssh/profiles/create': {
    action: RETIRED[2],
    params: (p) => pick(p, ['projectKey', 'profile', 'fields']),
    value: (value) => value,
  },
  'ssh/profiles/update': {
    action: RETIRED[3],
    params: (p) => pick(p, ['projectKey', 'profileId', 'patch']),
    value: (value) => value,
  },
  'ssh/profiles/repair': {
    action: RETIRED[5],
    params: (p) => pick(p, ['projectKey', 'profileId', 'password']),
    value: (value) => value,
  },
  'ssh/profiles/rotate': {
    action: RETIRED[6],
    params: (p) => pick(p, ['projectKey', 'profileId', 'password']),
    value: (value) => value,
  },
  'ssh/profiles/delete': {
    action: RETIRED[4],
    params: (p) => pick(p, ['projectKey', 'profileId']),
    // 旧 case 直接把服务的返回值交出去（不是 `{profile}`），冻结动作也这样回。
    value: (value) => value,
  },
  'ssh/host-key/changes': {
    action: RETIRED[10],
    params: (p) => pick(p, ['projectKey', 'profileId', 'limit']),
    value: (value) => value,
  },
  'ssh/profiles/audit': {
    action: RETIRED[7],
    params: (p) => pick(p, ['projectKey', 'profileId', 'limit']),
    value: (value) => value,
  },
  'logs/sessions': {
    action: LOGS[0],
    params: (p) => pick(p, ['projectKey']),
    value: (value) => value,
  },
  'logs/read': {
    action: LOGS[1],
    params: (p) => pick(p, ['sessionId', 'directoryName', 'offsetBytes', 'maxBytes', 'projectKey']),
    value: (value) => value,
  },
  'logs/settings': {
    action: LOGS[3],
    params: () => ({}),
    value: (value) => value,
  },
  'logs/prune': {
    action: LOGS[2],
    params: (p) => pick(p, ['days', 'maxBytes', 'dryRun', 'projectKey']),
    value: (value) => value,
  },
});

/** 只取冻结动作认识的键：`...payload` 会把面板的 `dshSessionId` 之类带成别的东西。 */
function pick(source, keys) {
  const target = {};
  if (source === null || typeof source !== 'object') return target;
  for (const key of keys) {
    if (source[key] !== undefined) target[key] = source[key];
  }
  return target;
}

/**
 * 面板的旧作用域字段 → 冻结动作的 `params.scope` 提示。
 *
 * 旧名带的是 `scopeLevel` + `projectKey`（+ `dshSessionId`）；冻结动作只认 `{level, projectKey}`
 * 这一对，而且它**只是提示**：root 令牌（壳）解出来恒为 `global`，与提示冲突会被授权点拒成
 * `session/scope-required`。所以这里只在面板说了 `global` 时才转成提示——壳是全局视角，
 * `project` 的提示在 root 令牌下必然越权，转过去只会把一次可用的列表变成错误。
 */
function scopeOf(payload) {
  return payload?.scopeLevel === 'global' ? { level: 'global' } : undefined;
}

const PREFIX = 'serialLog/';

/**
 * 旧名 → 冻结动作的映射：键是 `SERIAL_LOG_ROUTES` 里的 method（旧名**唯一**来源），
 * 值是 `BINDINGS` 里的那一条。别名路由（`ports.list` 本身）不参与：它已经是冻结名。
 *
 * 缺一条就抛：路由表加了旧名而这里没跟，应该在装配期炸掉，而不是让一次面板调用静默 404。
 */
export const DSL_RPC_METHODS = (() => {
  const methods = {};
  for (const route of [...SERIAL_LOG_ROUTES, ...SERIAL_LOG_ALIAS_ROUTES]) {
    const key = route.endpoint;
    const binding = BINDINGS[key];
    if (binding === undefined) {
      throw new TypeError(`shell/dsl-rpc-adapter.mjs: 旧名 ${route.method} 没有冻结动作映射`);
    }
    methods[route.method] = binding;
  }
  return Object.freeze(methods);
})();

/** 旧名前缀本身也是旧名的一部分；单独导出，测试按它核对覆盖。 */
export const DSL_RPC_PREFIX = PREFIX;

/**
 * 把一次旧名 RPC 翻译成一次冻结动作 RPC，再把回包翻回旧形状。
 *
 * `send(action, params)` 由壳主进程序给（`shell/main.mjs` 里就是 `bridge.connect().rpc`）。
 * 不认识的旧名**不放行**：交回 `host/internal` 的同形失败信封，与主机对未知动作的回答一致，
 * 面板拿到的错误文案不变。
 *
 * @param {{ send: (action: string, params: object) => Promise<object> }} options
 * @returns {(method: string, payload: unknown) => Promise<object>}
 */
export function createDslRpcAdapter({ send } = {}) {
  if (typeof send !== 'function') throw new TypeError('createDslRpcAdapter needs a send(action, params) function');
  return async (method, payload) => {
    const binding = typeof method === 'string' ? DSL_RPC_METHODS[method] : undefined;
    if (binding === undefined) {
      return failure('host/internal', `未知动作 ${String(method)}`);
    }
    const answer = await send(binding.action, binding.params(payload));
    if (answer === null || typeof answer !== 'object' || answer.ok !== true) return answer;
    return { ok: true, value: binding.value(answer.value) };
  };
}
