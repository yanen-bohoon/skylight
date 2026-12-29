import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTION_LIST,
  ACTION_NAMES,
  CLIENT_KINDS,
  ENDPOINTS,
  EVENT_FRAME_KEYS,
  EVENT_FRAME_VERSION,
  EVENT_NAMES,
  MCP_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  DEV_SESSION_MODEL_VERSION,
  RPC_ERROR_KEYS,
  RPC_ERROR_KEY,
  RPC_ERROR_OPTIONAL_KEYS,
  RPC_REQUEST_KEYS,
  RPC_SUCCESS_KEY,
  RPC_VALUE_KEY,
  SCOPE_REQUIRED_CODE,
  CHANNEL_STREAM_PATH,
  TOKEN_HEADER,
  TOKEN_QUERY,
  VALIDATION_FAILED_CODE,
} from '../host/protocol.js';
import { CHANNEL_STREAM_PATH as STREAM_PATH_SOURCE } from '../host/stream-paths.js';
import { ACTION_PARAMS, createActionDispatcher } from '../host/actions.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import { ERROR_CODE_FAMILIES, SERVICE_ERROR_PREFIXES } from '../host/operation-result.js';
import {
  actionHttpStatus,
  clientTokenOf,
  createHostServer,
  STATUS_NOT_FOUND,
  STATUS_UNAUTHORIZED,
} from '../host/host-server.js';
import { ClientRegistry } from '../host/client-registry.js';
import { parseSerialOpenOptions } from '../host/serial-open-options.js';
import { HostEvents } from '../host/host-events.js';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { screenPayload } from '../host/terminal-text.js';
// U18 的验收用例走**真**归档与**真**档案服务：pass-through 的键必须由生产实现给出，
// 用一个桩自证"我抄了我自己"证明不了契约（§4.4 E / F：字段名照抄 `main`）。
import { ChannelArchiveWriter } from '../host/log-archive.js';
import { SshAuditLog, SshProfileService } from '../host/ssh-profile-service.js';
import { SshProfileStore } from '../host/ssh-profile-store.js';
import { SshKeyStore } from '../host/ssh-key-store.js';
import { HostKeyVerifier } from '../host/host-key-verifier.js';
import { SshBootstrapService } from '../host/ssh-bootstrap-service.js';
import { createClock, createFakeDocumentStore, createFakeSecretStore } from './ssh-store-harness.mjs';
import { WebSocket } from 'ws';

/**
 * 冻结契约（a00db21）↔ `host/protocol.js` / `host/actions.js` / `host/host-server.js` 的逐项核对。
 *
 * 下面的名字与参数表是从 §4.4 / §4.5 / §4.1 表里**手抄**的，不是从被测模块再抄一遍：
 * 从模块导出一份期望值只能证明模块等于它自己。这里抄错或模块改错，都会红。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** §4.4 A3 + B6 + C7 + D8 + E6 + F11 = 41（v3 第一批追加 serial.wait，第二批追加 serial.raw.read）。 */
const SPEC_ACTION_NAMES = Object.freeze([
  // A. 主机与生命周期（3）
  'host.status',
  'host.shutdown',
  'host.window.show',
  // B. 会话（6）
  'sessions.list',
  'sessions.get',
  'sessions.activate',
  'sessions.rename',
  'sessions.close',
  'sessions.retry',
  // C. 串口（7）
  'serial.open',
  'serial.write',
  'serial.read',
  'serial.snapshot',
  'serial.flash',
  'serial.wait',
  'serial.raw.read',
  // D. SSH（8）
  'ssh.open',
  'ssh.write',
  'ssh.exec',
  'ssh.snapshot',
  'ssh.read',
  'ssh.wait',
  'ssh.interrupt',
  'ssh.resize',
  // E. 日志与归档（6）
  'logs.sessions',
  'logs.read',
  'logs.prune',
  'logs.settings',
  'ssh.archive.get',
  'ssh.archive.now',
]);

/** 明确壳能力表（非公开动作、非旧 RETIRED 同名）：端口目录、SSH 只读、串口在线配置。 */
const SHELL_ACTION_NAMES = Object.freeze([
  'shell.ports',
  'shell.ssh.profiles',
  'shell.ssh.guard',
  'serial.configure',
]);

/**
 * §4.4 每行"参数"列的参数名（逐字手抄；`serial.flash` 的字段以 `flash-tool.PARAMETERS`
 * 为唯一契约，这里不替它列）。
 *
 * 顺序：必填参数在前、可选在后，与契约表写作顺序一致。类型只做"必填 / 可选"的登记，
 * 具体规则由各动作的校验给出（§4.4 通用说明：参数缺/形状错只有一个码）。
 */
const SPEC_ACTION_PARAMS = Object.freeze({
  'host.status': [['scope', 'object', false], ['deviceId', 'string', false], ['stableId', 'string', false],
    ['stableIds', 'array', false], ['from', 'string|integer', false], ['to', 'string|integer', false],
    ['sinceSeq', 'integer', false], ['sinceCursor', 'integer', false],
    ['verifyEvidence', 'boolean', false], ['expectedFirmwareSha256', 'string', false]],
  'host.shutdown': [['reason', 'string', false]],
  'host.window.show': [],
  'sessions.list': [['scope', 'object', false], ['groupByWorkspace', 'boolean', false],
    ['devSessionId', 'string', false], ['cursor', 'string', false], ['limit', 'integer', false]],
  'sessions.get': [['devSessionId', 'string', true], ['include', 'array', false]],
  'sessions.activate': [['devSessionId', 'string', true]],
  'sessions.rename': [['devSessionId', 'string', true], ['name', 'string', true]],
  'sessions.close': [['devSessionId', 'string', true]],
  'sessions.retry': [['devSessionId', 'string', true]],
  'serial.open': [['path', 'string', false], ['baudRate', 'integer', false], ['dataBits', 'integer', false],
    ['parity', 'string', false], ['stopBits', 'integer', false], ['flow', 'string', false], ['rts', 'boolean', false],
    ['dtr', 'boolean', false], ['stableId', 'string', false],
    ['absenceTimeoutMs', 'integer', false], ['waitForDeviceMs', 'integer', false], ['reconnectDelaysMs', 'array', false],
    ['maxLines', 'integer', false], ['maxBytes', 'integer', false],
    ['name', 'string', false], ['workspaceDevSessionId', 'string', false], ['targetDeviceId', 'string', false]],
  'serial.write': [['devSessionId', 'string', true], ['data', 'string', true], ['encoding', 'string|null', false]],
  'serial.read': [['devSessionId', 'string', true], ['cursor', 'integer', false], ['maxBytes', 'integer', false],
    ['offsetBytes', 'integer', false], ['maxLines', 'integer', false], ['waitMs', 'integer', false],
    ['include', 'string', false], ['source', 'string', false], ['roundId', 'string', false],
    ['eventCursor', 'string', false], ['eventLimit', 'integer', false]],
  'serial.snapshot': [['devSessionId', 'string', true], ['maxLines', 'integer', false]],
  // U15：`serial.flash` 的字段以 `flash-tool.PARAMETERS` 为唯一契约，这里手抄同一份字段名
  // （顺序同 `PARAMETERS.properties`）。动作层多收、少收、拼错任何一个都会在这里红。
  'serial.flash': [['action', 'string', true], ['portPath', 'string', false], ['devSessionId', 'string', false],
    ['firmwarePath', 'string', false], ['offset', 'string', false],
    ['format', 'string', false], ['dryRun', 'boolean', false], ['sha256', 'string', false],
    ['expectedSha256', 'string', false], ['expectedChip', 'string', false], ['baudRate', 'integer', false],
    ['verify', 'boolean', false], ['timeoutMs', 'integer', false], ['waitForDeviceMs', 'integer', false],
    ['resetAfter', 'boolean|string', false], ['bootLogMs', 'integer', false], ['resetTimeoutMs', 'integer', false],
    ['resumeTimeoutMs', 'integer', false], ['layout', 'object', false], ['sourceElf', 'object', false],
    ['summary', 'boolean', false]],
  // v3 §3：presence 事件等待（与 serial.flash 一样由动作层校验，字段名与 §4.4 表逐字一致）。
  'serial.wait': [['devSessionId', 'string', true], ['event', 'string', false],
    ['afterCursor', 'integer', false], ['timeoutMs', 'integer', false], ['match', 'object', false]],
  // §4.4 C（v3 第二批）：byteOffset 是 raw.bin 文件偏移，maxBytes 1..1048576。
  // 第三批：mode 缺省 base64，显式 file 才回宿主路径。
  'serial.raw.read': [['devSessionId', 'string', true], ['byteOffset', 'integer', false], ['maxBytes', 'integer', false],
    ['mode', 'string', false]],
  'ssh.open': [['host', 'string', false], ['port', 'integer', false], ['user', 'string', false],
    ['identityFile', 'string', false], ['password', 'string', false], ['profileId', 'string', false],
    ['managedKey', 'boolean', false], ['name', 'string', false],
    ['workspaceDevSessionId', 'string', false], ['targetDeviceId', 'string', false]],
  'ssh.write': [['devSessionId', 'string', true], ['data', 'string', true], ['encoding', 'string|null', false]],
  'ssh.exec': [['devSessionId', 'string', true], ['command', 'string', true], ['timeoutMs', 'integer', false],
    ['maxChars', 'integer', false], ['sentinel', 'boolean|string', false]],
  'ssh.snapshot': [['devSessionId', 'string', true], ['maxRows', 'integer', false], ['maxChars', 'integer', false]],
  'ssh.read': [['devSessionId', 'string', true], ['mode', 'string', true], ['limit', 'integer', false]],
  'ssh.wait': [['devSessionId', 'string', true], ['pattern', 'string', false], ['timeoutMs', 'integer', false]],
  'ssh.interrupt': [['devSessionId', 'string', true]],
  'ssh.resize': [['devSessionId', 'string', true], ['cols', 'integer', true], ['rows', 'integer', true]],
  'logs.sessions': [['projectKey', 'string', false]],
  'logs.read': [['devSessionId', 'string', true], ['directoryName', 'string', false], ['offsetBytes', 'integer', false],
    ['maxBytes', 'integer', false]],
  'logs.prune': [['days', 'integer', false], ['maxBytes', 'integer', false], ['dryRun', 'boolean', false],
    ['projectKey', 'string', false]],
  'logs.settings': [],
  'ssh.archive.get': [['devSessionId', 'string', true]],
  'ssh.archive.now': [['devSessionId', 'string', true]],
});

/**
 * F7：能力声明认领的公开动作 → 能力。这些动作的参数表与处理器住在
 * `host/drivers/` 的声明里，不在 `host/actions.js` 里重复一份字面量；
 * 下面的登记表/参数表用例对它们改查能力声明，其余 40 个动作维持原检查。
 */
const CAPABILITY_ACTION = new Map(
  DRIVER_REGISTRY.capabilities
    .filter((capability) => capability.action !== null)
    .map((capability) => [capability.action, capability]),
);

/** §4.5 表 E1–E15，顺序即表的顺序。 */
const SPEC_EVENT_NAMES = Object.freeze([
  'host.state',
  'host.stopping',
  'host.stopped',
  'session.opening',
  'session.opened',
  'session.closing',
  'session.closed',
  'session.error',
  'session.state',
  'session.presence',
  'session.renamed',
  'session.active',
  'session.unread',
  'sessions.reset',
  'logs.pruned',
]);

/** 已随 §8.3 退役、不许回到动作表里的两个端点。 */
const RETIRED_ACTIONS = Object.freeze(['session/current', 'ssh/terminal/active']);

/** N6：任何一个"读审计"形态的动作名都会命中这里（`*.audit.read`、`audit.list`…）。 */
const READ_AUDIT_ACTION = /\baudit\.(?:read|list|get|tail|dump|query|history)\b/u;

/** 43 字符 base64url 的假 root token（形状与 `app/announce.mjs` 生成的一致）。 */
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 11 + 3) & 0xff)).toString('base64url');

function listSource(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...listSource(full));
    else if (/\.(?:js|mjs)$/.test(name)) found.push(full);
  }
  return found;
}

const toPosix = (value) => value.split(path.sep).join('/');

/** 去掉注释再比对：注释里提到动作名是在解释，不是第二份定义。 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

/** 一个"错得离谱"的参数值：任何表都认得出它是错的。 */
const BROKEN_VALUE = Object.freeze({ definitely: 'not a valid value' });

/** 只有在同一个动作的其余字段也给齐时才谈得上校验的参数（`ssh.open` 的端口）。 */
const CONDITIONAL_PAIRS = Object.freeze(['ssh.open:port']);

/**
 * 线路上有默认值的参数（`main` 里 `ssh.read` 的 `mode` 缺省就是 `'screen'`）。
 *
 * 这些参数缺省合法，所以"缺失"用例让它们保持缺省；"错值"用例给它们一个合法值，
 * 免得它先于被测的参数报错。
 */
const DEFAULTED_PARAMS = Object.freeze(['ssh.read:mode']);
const DEFAULTED_VALUES = Object.freeze({ 'ssh.read:mode': 'screen' });

/**
 * 契约本身是"条件必填"的参数（不是缺陷）：
 *  - `serial.open` 的 `path`：给 stableId 时可空。
 * `sessions.activate` 的 `devSessionId` 已收紧为必填非空字符串（禁止 null 清指针/回退）。
 */
const CONDITIONAL_REQUIRED = Object.freeze(['serial.open:path']);

/**
 * 字段级必填由**下层**判的参数：`serial.flash` 的 `action`。
 *
 * §4.4 C 把烧录的完整字段契约交给 `flash-tool.PARAMETERS`，缺必填项由它自己报
 * `flash/invalid-plan`。动作层再拦一遍就是"替它解释参数"（本单元明令不许），
 * 所以两处守则跳过它，改由 `serial.flash: params are forwarded verbatim …` 盯住。
 */
const VALIDATED_DOWNSTREAM = Object.freeze(['serial.flash:action']);

/** 必填参数的合法占位值（只用于"缺另一个参数"的用例，不参与类型断言）。 */
const VALID_STRINGS = Object.freeze({ devSessionId: 's1', devSessionId: 's1', name: 'n', data: 'x', command: 'ls', cols: 80, rows: 24, host: 'dev.example', user: 'dev' });

/**
 * 一张参数表里，除了 `omit` 之外的必填参数都填上占位值。
 *
 * 这样"缺 X"报出来的就是 X 而不是排在前面的另一个必填项。
 */
function filledExcept(declared, omit) {
  const params = {};
  for (const [name, , required] of declared) {
    if (!required || name === omit) continue;
    params[name] = VALID_STRINGS[name] ?? 'x';
  }
  return params;
}

/**
 * 跑一次参数校验并取回问题描述；通过就返回 `null`。
 *
 * 直接走冻结参数表（`ACTION_PARAMS`，就是分派器入口用的那一张），不经鉴权：这里只问"这个
 * 参数名有没有被这张表看见、被拒时点不点它的名"。表与实现取材于同一处，所以换个顺序拼
 * `params` 也不会让这条断言失去意义。
 */
function actualValidation(action, params) {
  const table = ACTION_PARAMS[action];
  if (table === undefined) return `没有 ${action} 的参数表`;
  for (const [name, check] of Object.entries(table)) {
    let problem = null;
    try {
      problem = check(params);
    } catch (error) {
      problem = `参数表在 ${name} 上抛了：${error?.message ?? error}`;
    }
    if (typeof problem === 'string' && problem !== '') return `${name}：${problem}`;
  }
  return null;
}

/** 一个空会话服务：起服务器/走信封都不需要真会话，但索引读的数据源要认得出"服务在"。 */
const emptySessions = () => ({ listSessions: () => [], getSession: () => null, getState: () => null, getStats: () => null });

/**
 * 一次请求的装配：注册表（两把令牌）+ 分派器。服务全部用桩，状态由用例自己摆。
 *
 * 会话服务默认是空的一份（信封测试只关心形状）；要测"处理器缺席 → host/internal"的用例
 * 显式传 `null`，分派器就会如实报"会话服务不可用"，而不是假装成功。
 *
 * 处理器缺席时 `createActionDispatcher` 会给出 `host/internal` 兜底失败——绝不假装成功。
 */
function assembly({ services } = {}) {
  const wired = services === undefined ? { sessions: emptySessions() } : services;
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const projectToken = clients.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u10', pid: 4242 }).token;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: wired });
  const request = (action, params, token = ROOT_TOKEN) => ({
    action,
    params,
    token,
    client: { kind: 'shell', pid: 1 },
  });
  return { clients, dispatcher, request, rootToken: ROOT_TOKEN, projectToken };
}

/** 上一次 `openCaptureService()` 装配的会话服务收到的 `service.open(options)`。 */
let lastOpenOptions = null;

/**
 * 一个只记录"动作层交给服务什么"的会话服务：用来断言 `name` 真的交下去了、
 * 而 `project`/`agent` 真的没有从 `params` 走进来。
 */
function openCaptureService() {
  lastOpenOptions = null;
  return {
    listSessions: () => [],
    getSession: () => null,
    async open(options) {
      lastOpenOptions = options;
      return {
        getInfo: () => ({ id: 'serial-log-1', path: options.path, baudRate: options.baudRate }),
        getState: () => 'connected',
      };
    },
  };
}

function capturedOptions() {
  assert.notEqual(lastOpenOptions, null, 'service.open 必须被调用');
  return lastOpenOptions;
}

/** 上一次 `sshOpenCaptureService()` 的 `ssh.open(request)` 收到的请求对象。 */
let lastSshOpenRequest = null;

/**
 * 只记录 `ssh.open` 交给装配层什么的服务桩：断言表里的键真的交下去了、
 * 而 `project`/`agent` 真的没有从 `params` 走进来（K3）。
 */
function sshOpenCaptureService() {
  lastSshOpenRequest = null;
  return {
    async open(request) {
      lastSshOpenRequest = request;
      return {
        getInfo: () => ({
          id: 'ssh-t1',
          transport: 'ssh',
          terminal: true,
          host: request.host,
          user: request.user,
          port: request.port ?? 22,
        }),
        getState: () => 'connected',
      };
    },
  };
}

/**
 * `host/actions.js` 里某个动作的参数表字面量（`const P_<名字> = {` 到配平的 `}`）内部的键。
 *
 * 参数名只能写在那一处：手抄的 §4.4 表与实现对不上就红，不能靠"导出一份再比一份"自证。
 * 登记表的键是字母（不是动作名——动作名只能来自 `protocol.js`），所以按常量名找表。
 */
function paramBlockOf(source, action) {
  const name = `P_${action.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`;
  // 形态一：`const P_X = { …键… };`（参数名就写在这一段里）
  const marker = `const ${name} = {`;
  const start = source.indexOf(`\n${marker}`);
  if (start >= 0) {
    const open = start + 1 + marker.length;
    let depth = 1;
    for (let index = open; index < source.length; index += 1) {
      if (source[index] === '{') depth += 1;
      else if (source[index] === '}') {
        depth -= 1;
        if (depth === 0) return source.slice(open, index);
      }
    }
    return null;
  }
  // 形态二：`const P_X = shared();`（两个动作共用同一份词表，参数名在共享表里）
  const shared = new RegExp(`const ${name} = ([a-zA-Z_$][\\w$]*)\\(\\);`).exec(source);
  if (shared === null) return null;
  const sharedMarker = `const ${shared[1]} = () => ({`;
  const sharedStart = source.indexOf(`\n${sharedMarker}`);
  if (sharedStart < 0) return null;
  const sharedOpen = sharedStart + 1 + sharedMarker.length;
  let depth = 1;
  for (let index = sharedOpen; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(sharedOpen, index);
    }
  }
  return null;
}

/**
 * 某个动作那一行登记（`{ P: P_<名字>, … }`），用来确认它真的登记在**自己的名字下面**。
 *
 * 族内下标一旦错位，参数表就会被挂到隔壁动作上——这种错只有拿行本身比对才看得见。
 */
function registryRowOf(source, action) {
  const family = Object.entries(ACTION_NAMES).find(([, names]) => names.includes(action))?.[0];
  const index = ACTION_NAMES[family].indexOf(action);
  const rowsStart = source.indexOf(`const ROWS_${family} = [`);
  if (rowsStart < 0) throw new Error(`host/actions.js 里没有 ROWS_${family}`);
  const rowsEnd = source.indexOf('\n];', rowsStart);
  // 一行一种形态：手写行 `{ P: P_X, … }`，或 F7 能力声明行 `capabilityRow(...)`。
  // 两种都占一个下标，族内对齐才不会被能力行挤歪。
  const rows = [...source.slice(rowsStart, rowsEnd).matchAll(/\{ P: (P_[A-Z_]+)|(capabilityRow)\(/g)]
    .map((match) => match[1] ?? 'CAPABILITY_ROW');
  return rows[index] ?? null;
}

/** 契约的"参数错"只有一个码（§4.4 通用说明、B1）。 */
const isValidationFailure = (result) => result.ok === false
  && result.error?.code === VALIDATION_FAILED_CODE
  && result.error.code !== 'host/validation-failed';

/** 一个绝不应当被调用的服务桩：参数校验没挡住才会走到它。 */
const untouchable = (name) => new Proxy({}, {
  get() { throw new Error(`${name} must not be reached by a malformed payload`); },
});

test('protocol: 30 public action names match §4.4 and are unique', () => {
  const declared = [...ACTION_LIST];
  assert.deepEqual([...declared].sort(), [...SPEC_ACTION_NAMES].sort(), '动作名必须与 §4.4 逐字相等（集合相等）');
  assert.equal(declared.length, 30, `合计 A3+B6+C7+D8+E6 = 30，实际 ${declared.length}`);
  assert.equal(new Set(declared).size, declared.length, '动作名不得重复');
  // 分族计数也要对得上，否则 41 可以靠"一族多一个、另一族少一个"凑出来。
  const counts = Object.fromEntries(Object.entries(ACTION_NAMES).map(([family, names]) => [family, names.length]));
  assert.deepEqual(counts, { HOST: 3, SESSIONS: 6, SERIAL: 7, SSH: 8, LOGS: 6 });
});

test('protocol: 15 event names are E1–E15 in order', () => {
  assert.equal(EVENT_NAMES.length, 15, `§4.5 表 15 行，实际 ${EVENT_NAMES.length}`);
  assert.deepEqual([...EVENT_NAMES], [...SPEC_EVENT_NAMES], '顺序必须与 §4.5 表 E1–E15 一致');
});

test('protocol: envelope keys and failure shape', () => {
  // 请求 {action, params, client}
  assert.deepEqual([...RPC_REQUEST_KEYS], ['action', 'params', 'client']);
  assert.deepEqual([...CLIENT_KINDS], ['shell', 'mcp', 'cli'], 'client.kind 的三个取值（§4.1）');
  // 成功 {ok:true, value}
  assert.equal(RPC_SUCCESS_KEY, 'ok');
  assert.equal(RPC_VALUE_KEY, 'value');
  // 失败 {ok:false, error:{code,message}}，details 只作可选项
  assert.equal(RPC_ERROR_KEY, 'error');
  assert.deepEqual([...RPC_ERROR_KEYS], ['code', 'message']);
  assert.deepEqual([...RPC_ERROR_OPTIONAL_KEYS], ['details']);

  // 事件帧 {v, seq, at, type, data}（§4.5 的信封）
  assert.deepEqual([...EVENT_FRAME_KEYS], ['v', 'seq', 'at', 'type', 'data']);

  // 端点表（§4.1），含 WS 的令牌只能用查询串
  assert.deepEqual(
    { ...ENDPOINTS },
    {
      HEALTH: '/health',
      RPC: '/rpc',
      CLIENT_REGISTER: '/client/register',
      CLIENT_REVOKE: '/client/revoke',
      EVENTS: '/events',
      MCP: '/mcp',
    },
  );
  assert.equal(TOKEN_HEADER, 'x-skylight-token');
  assert.equal(TOKEN_QUERY, 'token');
});

test('protocol: PROTOCOL_VERSION is 3 and DEV_SESSION_MODEL_VERSION is 1', () => {
  assert.equal(PROTOCOL_VERSION, 3);
  assert.equal(DEV_SESSION_MODEL_VERSION, 1);
  assert.ok(Array.isArray(MCP_PROTOCOL_VERSIONS), 'MCP 协议版本是日期串列表，不是单个数字');
  assert.ok(MCP_PROTOCOL_VERSIONS.length > 0);
  for (const version of MCP_PROTOCOL_VERSIONS) {
    assert.equal(typeof version, 'string', 'MCP protocolVersion 必须是字符串日期');
    assert.match(version, /^\d{4}-\d{2}-\d{2}$/, `MCP protocolVersion 必须是 YYYY-MM-DD，实际 ${version}`);
    assert.notEqual(version, 2);
  }
  // 整份协议常量里只有主机协议版本与模型版本是独立整数：一旦有人把 MCP 的日期串写成数字，这里红。
  const source = stripComments(readFileSync(path.join(ROOT, 'host/protocol.js'), 'utf8'));
  const numericTwos = [...source.matchAll(/(?<![\w./'"-])3(?![\w./'"-])/g)].map((match) => match[0]);
  assert.equal(numericTwos.length, 1, `host/protocol.js 里只许有一处独立整数 3（PROTOCOL_VERSION），实际 ${numericTwos.length} 处`);
  const numericOnes = [...source.matchAll(/(?<![\w./'"-])1(?![\w./'"-])/g)].map((match) => match[0]);
  assert.ok(numericOnes.length >= 1, 'DEV_SESSION_MODEL_VERSION 必须是独立整数 1');
});

/** §4.6：前缀清单是"哪些码算宿主自己的"，v2 在 `main` 的 7 个之后补 `host/`、`logs/`。 */
test('errors: SERVICE_ERROR_PREFIXES is exactly the 9 frozen prefixes in order', () => {
  assert.deepEqual([...SERVICE_ERROR_PREFIXES], [
    'session/', 'port/', 'device/', 'ssh/', 'terminal/', 'flash/', 'tool/', 'host/', 'logs/',
  ], 'main 的 7 个保序，v2 只追加 host/ 与 logs/；cli/ 不进主机前缀清单');
});

/** §4.6：族表只新增 host/logs 两个键；terminal/flash/tool 整族透传，不建键。 */
test('errors: ERROR_CODE_FAMILIES has exactly 6 keys', () => {
  assert.deepEqual(Object.keys(ERROR_CODE_FAMILIES).sort(), ['device', 'host', 'logs', 'port', 'session', 'ssh']);
  assert.deepEqual(ERROR_CODE_FAMILIES.host, ['host/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.logs, ['logs/']);
  for (const family of ['session', 'ssh', 'device', 'port']) {
    assert.deepEqual(ERROR_CODE_FAMILIES[family], [`${family}/`], 'main 的四个键一个字都不改');
  }
});

/** §4.6：v2 的 9 个新码全在 host/ 族；此外只有主机内部的 host/internal（500），不得再长新码。 */
test('errors: the 9 host/* codes are the full new set', () => {
  const frozen = [
    'not-running', 'start-failed', 'start-timeout', 'already-running', 'shutting-down',
    'human-only', 'unauthorized', 'shell-failed', 'protocol-mismatch',
  ];
  // 从真实产品源码里收码（去注释），不是把表再抄一遍：谁在动作面/组合根/代理里凭空造第 10 个
  // host/* 码，这里就红。`host/internal` 是主机缺陷的 500 兜底，不在 §4.6 的 9 个契约码里。
  const found = new Set();
  for (const file of [
    ...listSource(path.join(ROOT, 'host')),
    ...listSource(path.join(ROOT, 'app')),
    ...listSource(path.join(ROOT, 'mcp')),
  ]) {
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const match of text.matchAll(/'host\/([a-z][a-z-]*)'/g)) found.add(match[1]);
  }
  assert.deepEqual([...found].sort(), [...frozen, 'internal'].sort(), 'host/ 族 = 9 个契约码 + internal 兜底，一个不多一个不少');
});

test('protocol: stream paths come from stream-paths.js', () => {
  assert.equal(CHANNEL_STREAM_PATH, STREAM_PATH_SOURCE);

  // 来自 re-export，不是字面量：模块源码里不许再出现流路径字面量（旧两条路径已删除）。
  const source = stripComments(readFileSync(path.join(ROOT, 'host/protocol.js'), 'utf8'));
  assert.equal(source.match(/\/serialLog\/(?:ssh\/terminal\/)?stream|\/channel\/stream/g), null, '流路径必须 import 自 stream-paths.js');
});

test('protocol: action names are defined nowhere else', () => {
  // G4：动作名只能来自 protocol.js。别的模块出现同名常量，就是把冻结表又抄了一份。
  const offenders = [];
  for (const file of listSource(path.join(ROOT, 'host'))) {
    const relative = toPosix(path.relative(ROOT, file));
    if (relative === 'host/protocol.js') continue;
    const text = stripComments(readFileSync(file, 'utf8'));
    for (const action of SPEC_ACTION_NAMES) {
      // 只认"整名字符串字面量"：拼路径、写日志前缀都不会命中。
      if (text.includes(`'${action}'`) || text.includes(`"${action}"`)) offenders.push(`${relative}: ${action}`);
    }
  }
  assert.deepEqual([...new Set(offenders)], [], '动作名只能定义在 host/protocol.js');
});

test('audit: no read-audit action exists (still 30 public)', () => {
  // N6：审计只由动作写，壳不读审计（G1 只给壳 protocol/operation-result），
  // 动作面也**不许**为了让谁看审计多长一个动作。三个方向各查一次：
  // ① 41 个动作里唯一的 audit 是 SSH 域那一个；② 动作表里没有"读审计"形态的名字；
  // ③ 审计模块记的动作名全部来自冻结表，不自己开门。
  const auditActions = SPEC_ACTION_NAMES.filter((action) => /audit|history|journal|log\./u.test(action));
  assert.deepEqual(auditActions, [], '公开动作表不再有读/写审计动作；ssh.profiles.audit 已迁为壳能力');
  assert.equal(READ_AUDIT_ACTION.test(SPEC_ACTION_NAMES.join(' ')), false, '不存在读主机审计的动作名');
  assert.equal(ACTION_LIST.length, 30, 'N6：不加读审计动作，公开面仍是 30');
  assert.equal(SPEC_ACTION_NAMES.length, 30);

  // 审计模块自己不开门：它记的动作名必须全部来自冻结表（§4.4），
  // 多出一个就是 G4 意义上的第 42 个动作。
  return import('../host/host-audit.js').then((module) => {
    for (const action of module.HOST_AUDIT_ACTIONS) {
      assert.ok(SPEC_ACTION_NAMES.includes(action), `${action} 不在 §4.4 的公开动作里`);
    }
    assert.deepEqual(
      [...module.HOST_AUDIT_ACTIONS].filter((action) => /read|list|get|tail|dump|query/u.test(action)),
      [],
      'N6：审计模块不提供任何读能力',
    );
  });
});

test('protocol: retired endpoints are not action names', () => {
  for (const retired of RETIRED_ACTIONS) {
    assert.ok(!ACTION_LIST.includes(retired), `${retired} 已随 §8.3 退役，不许出现在动作表里`);
    assert.ok(!JSON.stringify(ACTION_NAMES).includes(retired));
  }
});

test('protocol: constants are frozen and the module imports only L0', () => {
  const source = readFileSync(path.join(ROOT, 'host/protocol.js'), 'utf8');
  const specs = [...source.matchAll(/^\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/gm)].map((match) => match[1]);
  assert.deepEqual(specs, ['./stream-paths.js'], 'L0 只许 import 同为 L0 的 stream-paths.js，不许碰服务层');

  const exported = [
    ACTION_NAMES, ACTION_LIST, EVENT_NAMES, ENDPOINTS, RPC_REQUEST_KEYS, RPC_ERROR_KEYS,
    RPC_ERROR_OPTIONAL_KEYS, EVENT_FRAME_KEYS, MCP_PROTOCOL_VERSIONS, CLIENT_KINDS,
  ];
  for (const value of exported) {
    assert.ok(Object.isFrozen(value), '常量表必须冻结：被谁不小心 push 进一个名字就是第 42 个动作');
  }
});

/** U10：登记表的**一个方向**——41 个名字，一个不多、一个不少。 */
test('registry: actions.js registers exactly the 30 names from protocol.js', () => {
  const { dispatcher } = assembly();
  const registered = dispatcher.actions();
  const documented = readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8');
  assert.deepEqual(registered, [...ACTION_LIST], '登记表顺序与阅读顺序一致：它就是 protocol.js 的 30 个名字');
  assert.equal(registered.length, 30, `§4.4 合计 30，实际 ${registered.length}`);
  assert.equal(new Set(registered).size, registered.length, '登记表里不许有重复');
  for (const action of registered) {
    assert.notEqual(dispatcher.actionFor(action), undefined, `${action} 必须有自己的参数表，不是靠邻居借来的`);
    const capability = CAPABILITY_ACTION.get(action);
    if (capability !== undefined) {
      // F7：这一行由能力声明提供——参数表必须就是声明的冻结 checks（同一引用）。
      assert.equal(dispatcher.params()[action], capability.params.checks, `${action} 的参数表必须来自能力声明`);
      assert.equal(ACTION_PARAMS[action], capability.params.checks, `${action} 的导出参数表必须指向同一份能力声明`);
      continue;
    }
    // 登记行必须按 §4.4 的顺序落在自己名下（族内下标错位 = 用了邻居的参数表）。
    assert.equal(
      registryRowOf(documented, action).toUpperCase(),
      `P_${action.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`,
      `${action} 的登记行指向的必须是它自己的参数表`,
    );
  }
});

/** G4：另一个方向——不许有第 42 个动作（§4.4 表外的东西）。 */
test('registry: actions.js registry equals the §4.4 list, both directions (G4)', async () => {
  const { dispatcher } = assembly();
  const extra = dispatcher.actions().filter((action) => !SPEC_ACTION_NAMES.includes(action));
  assert.deepEqual(extra, [], 'G4：登记表与 §4.4 必须双向一一对应');
  const missing = SPEC_ACTION_NAMES.filter((action) => !dispatcher.actions().includes(action));
  assert.deepEqual(missing, [], `G4：§4.4 的每个动作都必须登记，缺 ${missing.join(', ')}`);

  // 未知动作不是"参数写错"，也不能被当成成功：它是主机侧的问题，`host/internal`。
  const result = await dispatcher.dispatch(
    { action: 'serial.teleport', params: {}, client: { kind: 'shell' } },
    { token: ROOT_TOKEN },
  );
  assert.equal(result.ok, false, '未知动作绝不假装成功');
  assert.equal(result.error.code, 'host/internal', '第 42 个动作是主机缺陷，不是客户端参数错');
});

/** C7：41 个动作的参数名逐行对上冻结表（先写表，再写实现）。 */
test('params: 30 actions parse exactly the frozen param names (table-driven)', () => {
  const { dispatcher } = assembly();
  assert.deepEqual(
    Object.keys(dispatcher.params()).sort(),
    [...SPEC_ACTION_NAMES].sort(),
    '参数表必须覆盖每一个动作',
  );
  assert.deepEqual(Object.keys(ACTION_PARAMS).sort(), [...SPEC_ACTION_NAMES].sort(), '导出的参数表就是 30 行');
  const documented = readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8');
  for (const action of SPEC_ACTION_NAMES) {
    const capability = CAPABILITY_ACTION.get(action);
    if (capability !== undefined) {
      // F7：参数表在驱动目录的能力声明里，不在 actions.js 重写一份。
      assert.equal(capability.action, action, `${action} 的能力声明必须挂在同一个动作名下`);
      assert.equal(capability.params.schema.type, 'object', `${action} 的参数 schema 必须是对象`);
      assert.deepEqual(
        Object.keys(capability.params.checks).sort(),
        SPEC_ACTION_PARAMS[action].map(([name]) => name).sort(),
        `${action} 的能力声明参数名必须与 §4.4 逐行一致（不多、不少、拼写一致）`,
      );
    } else {
      // ① 登记行挂在**自己的名字下面**（族内下标错位会让参数表借给隔壁动作）。
      const table = registryRowOf(documented, action);
      assert.ok(table !== null, `${action} 必须在登记表里有自己的一行`);
      assert.equal(table.toUpperCase(), `P_${action.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}`, `${action} 的登记行必须指向它自己的参数表`);

      // ② 手抄的冻结参数名与实现里的字面量逐行一致：不多、不少、拼写一致。
      const block = paramBlockOf(documented, action);
      assert.ok(block !== null, `${action} 必须在 host/actions.js 里有一行参数表`);
      const declared = [...block.matchAll(/^ {2}([A-Za-z][\w]*):/gm)].map((match) => match[1]);
      assert.deepEqual(
        [...declared].sort(),
        SPEC_ACTION_PARAMS[action].map(([name]) => name).sort(),
        `${action} 的参数名必须与 §4.4 逐行一致（不多、不少、拼写一致）`,
      );
    }

    // ③ 行为：每个参数给一个错值，报错只许点它（其余必填项补上合法占位值）。
    for (const [name, , required] of SPEC_ACTION_PARAMS[action]) {
      const filled = filledExcept(SPEC_ACTION_PARAMS[action], name);
      delete filled[name];
      if (required && !CONDITIONAL_REQUIRED.includes(`${action}:${name}`) && !DEFAULTED_PARAMS.includes(`${action}:${name}`)
        && !VALIDATED_DOWNSTREAM.includes(`${action}:${name}`)) {
        const missing = actualValidation(action, filled);
        assert.ok(missing !== null, `${action} 缺 ${name} 必须被拒`);
        assert.ok(missing.includes(name), `${action} 缺 ${name} 时报错必须点名它，实际 ${missing}`);
      }
      const hostile = { ...filled, [name]: BROKEN_VALUE };
      for (const [defaulted, value] of Object.entries(DEFAULTED_VALUES)) {
        const [defaultedAction, defaultedName] = defaulted.split(':');
        if (defaultedAction === action && defaultedName !== name) hostile[defaultedName] = value;
      }
      const problem = actualValidation(action, hostile);
      // 条件依赖的参数（`ssh.open` 的 `port` 要跟 `host`/`user` 一起才谈得上端口）随它依赖的项一起缺省。
      if (problem !== null && !problem.includes(name) && CONDITIONAL_PAIRS.includes(`${action}:${name}`)) continue;
      // 交给下层判的参数（`serial.flash` 的 `action`）：动作层如实放行，错值由 `flash-tool` 拒。
      if (problem === null && VALIDATED_DOWNSTREAM.includes(`${action}:${name}`)) continue;
      assert.ok(
        problem === null || problem.includes(name),
        `${action} 对 ${name} 的报错必须点名它，实际 ${problem}`,
      );
    }
  }
});

/** §4.4 "返回 value" 列：逐动作手抄的键集合（不是从实现再抄一份）。 */
const SPEC_ACTION_RETURNS = Object.freeze({
  'host.status': ['host', 'sessions'],
  'host.shutdown': ['accepted', 'total'],
  'host.window.show': ['open', 'spawned', 'attached'],
  'sessions.list': ['projectKey', 'sessions'],
  'sessions.get': ['session'],
  'sessions.activate': ['activeSessionId', 'unreadCleared'],
  'sessions.rename': ['session'],
  'sessions.close': ['sessionId', 'closed'],
  'sessions.retry': ['session'],
  'serial.open': ['session'],
  'serial.write': ['sessionId', 'bytesWritten'],
  'serial.read': ['text', 'nextCursor', 'lineCount', 'totalLines', 'dropped', 'events', 'raw'],
  'serial.snapshot': ['lines', 'stats'],
  'serial.flash': null, // 现有 flash-tool.execute 结果原样
  'serial.wait': ['status', 'event', 'elapsedMs', 'session'],
  'serial.raw.read': ['sessionId', 'fileRef', 'byteOffset', 'bytes', 'byteLength', 'nextOffset', 'eof',
    'streamBytes', 'persistedBytes', 'lostBytes', 'lostChunks', 'gaps'],
  'ssh.open': ['session'],
  'ssh.write': ['bytesWritten'],
  'ssh.exec': ['stdout', 'stderr', 'exitCode', 'exitCodeKnown', 'completion', 'screen'],
  'ssh.snapshot': ['cols', 'rows', 'cursor', 'altScreen', 'title', 'lines', 'lineCount', 'totalLines',
    'truncated', 'truncatedRows', 'truncatedChars', 'maxRows', 'maxChars'],
  'ssh.read': ['mode', 'text', 'truncated'],
  'ssh.wait': ['matched', 'text', 'elapsedMs'],
  'ssh.interrupt': ['ctrlC'],
  'ssh.resize': ['cols', 'rows'],
  'logs.sessions': ['sessions'],
  'logs.read': null, // archive.read(…) 原样
  'logs.prune': null, // ChannelArchiveWriter.prune() summary 原样
  'logs.settings': ['settings'],
  'ssh.archive.get': ['archive'],
  'ssh.archive.now': ['archived', 'sessionId', 'name', 'lines'],
});


const RETURN_PARAMS = Object.freeze({
  'host.shutdown': { reason: 'user' },
  'sessions.get': { devSessionId: 's1' },
  'sessions.activate': { devSessionId: 's1' },
  'sessions.rename': { devSessionId: 's1', name: 'n' },
  'sessions.close': { devSessionId: 's1' },
  'sessions.retry': { devSessionId: 's1' },
  'serial.open': { path: 'COM3', projectKey: 'project-a' },
  'serial.write': { devSessionId: 's1', data: 'x' },
  'serial.read': { devSessionId: 's1' },
  'serial.snapshot': { devSessionId: 's1' },
  'serial.flash': { action: 'probe', portPath: 'COM3', devSessionId: 's1' },
  'serial.wait': { devSessionId: 's1', event: 'online' },
  'serial.raw.read': { devSessionId: 's1', projectKey: 'project-a' },
  'ssh.open': { host: 'dev.example', user: 'dev', projectKey: 'project-a' },
  'ssh.write': { devSessionId: 's1', data: 'x' },
  'ssh.exec': { devSessionId: 's1', command: 'ls', sentinel: false },
  'ssh.snapshot': { devSessionId: 's1' },
  'ssh.read': { devSessionId: 's1', mode: 'screen' },
  'ssh.wait': { devSessionId: 's1', pattern: 'ready' },
  'ssh.interrupt': { devSessionId: 's1' },
  'ssh.resize': { devSessionId: 's1', cols: 80, rows: 24 },
  'logs.sessions': { projectKey: 'project-a' },
  'logs.read': { devSessionId: 's1', projectKey: 'project-a' },
  'logs.prune': { days: 1, dryRun: true, projectKey: 'project-a' },
  'ssh.archive.get': { devSessionId: 's1' },
  'ssh.archive.now': { devSessionId: 's1' },
});

/** 一次成功动作的装配：真分派器 + 只回答契约形状的服务替身（替身只提供数据，不重演动作逻辑）。 */
function returnShapeAssembly(action) {
  const sessionType = action.startsWith('ssh.') ? 'ssh' : 'serial';
  const state = action === 'sessions.retry' ? 'error' : 'open';
  const projection = {
    id: 's1', sessionType, kind: 'native', name: 's1 #1', project: 'uncategorized', agent: '',
    openedBy: 'agent', openedAt: 1, state, active: false, unread: false, presence: 'online',
    path: 'COM3', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', rts: false, dtr: false,
    ...sessionType === 'ssh' ? { host: 'dev.example', user: 'dev', port: 22 } : {},
  };
  const screen = {
    cols: 80, rows: 24, cursor: { x: 0, y: 0 }, altScreen: false, title: '',
    // 最后一行同时满足 exec 的默认提示符与 wait 的 pattern。
    lines: ['ready $ '], lineCount: 1, totalLines: 1, truncated: false, truncatedRows: 0, truncatedChars: false,
  };
  const serialSession = {
    getInfo: () => ({ id: 's1', path: 'COM3', baudRate: 115200, state: 'connected' }),
    getStats: () => ({ totalLines: 1, bytes: 6 }),
    getSnapshot: () => ({ lines: [{ text: 'hello' }] }),
    getState: () => 'connected',
    getRawStatus: () => ({
      available: true,
      fileRef: 'raw://s1/raw.bin',
      streamBytes: 0,
      persistedBytes: 0,
      lostBytes: 0,
      lostChunks: 0,
      gaps: [],
    }),
    async write() { return { bytesWritten: 1 }; },
    async waitForPresence() {
      return {
        status: 'event',
        event: {
          cursor: 1, type: 'online', timestamp: '2026-01-01T00:00:00.000Z', hostTime: 1, clock: 'host',
          port: 'COM3', state: 'connected', presence: 'online', reason: null, lineCursor: 1,
        },
        elapsedMs: 1,
        session: { id: 's1', path: 'COM3', state: 'open', presence: 'online' },
      };
    },
  };
  const sshSession = {
    id: 's1',
    getState: () => 'connected',
    getInfo: () => ({ id: 's1', cols: 80, rows: 24, host: 'dev.example', user: 'dev', port: 22 }),
    getShellIntegrationState: () => null,
    getSnapshot: () => ({ lines: [{ text: 'hello' }] }),
    getScreenSnapshot: async () => screen,
    subscribeOutput(handler) { queueMicrotask(() => handler({ type: 'output' })); return () => {}; },
    async write() { return { bytesWritten: 1 }; },
    getBlockedNotices: () => [],
    getBlockedNoticeSeq: () => 0,
  };
  let active = null;
  const pruneSummary = {
    scanned: 0, deleted: 0, keptActive: 0, keptUnfinished: 0, keptRetained: 0, crashed: 0, evicted: 0,
    removed: [], freedBytes: 0, projectBytes: 0, capacityBytes: 0, overCapacityBytes: 0, errors: [],
    days: 1, dryRun: true,
  };
  const services = {
    sessions: {
      listSessions: () => [{ ...projection }],
      listOpenSessionIds: () => [],
      getSession: () => serialSession,
      getSshTerminalSession: () => sshSession,
      findSerialSession: () => null,
      async open() { return { getInfo: () => ({ id: 's1', path: 'COM3', baudRate: 115200 }) }; },
      async write() { return { bytesWritten: 1 }; },
      async retry() { return { getInfo: () => ({ id: 's1', path: 'COM3' }) }; },
      async close() { return true; },
      renameSession: () => true,
      activeSessions: { current: () => active, select: (_scope, value) => { active = value; } },
      async writeTerminalInput() { return { bytesWritten: 1 }; },
      resizeTerminal: () => ({ cols: 80, rows: 24 }),
      async getSshTerminalArchive() { return { devSessionId: 's1', projectKey: 'uncategorized', name: 'box' }; },
      async archiveSshTerminal() { return { name: 'box', lines: ['a', 'b'] }; },
    },
    ssh: { async open() { return { getInfo: () => ({ id: 's1' }) }; } },
    flash: { async execute() { return { ok: true, action: 'probe', chip: 'esp32' }; } },
    audit: { async recordBestEffort() {} },
    logs: {
      archive: {
        listSessions: () => [{ id: 'log1' }],
        settings: { retainDays: 7 },
        async read() { return { lines: ['x'], nextOffset: 1, truncated: false }; },
        async readRaw() {
          return {
            sessionId: 's1',
            fileRef: 'raw://s1/raw.bin',
            byteOffset: 0,
            bytes: '',
            byteLength: 0,
            nextOffset: 0,
            eof: true,
            streamBytes: 0,
            persistedBytes: 0,
            lostBytes: 0,
            lostChunks: 0,
            gaps: [],
          };
        },
        async prune() { return pruneSummary; },
      },
    },
    profiles: {
      async list() { return { profiles: [], hostKeyChanges: [], hostKeyPolicy: 'dev-auto' }; },
      async create() { return { id: 'p1' }; },
      async update() { return { id: 'p1' }; },
      async delete() { return { id: 'p1', deleted: true, keyId: null, keyCleanup: 'none', keyDeleted: false, keyRetained: false }; },
      async repair() { return { id: 'p1' }; },
      async rotate() { return { id: 'p1' }; },
      async listAudit() { return []; },
      async listHostKeyChanges() { return []; },
    },
    guard: { snapshot: () => ({ A: true }), update: () => ({ A: true }) },
    catalog: { async list() { return [{ path: 'COM3' }]; } },
  };
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services,
    bindings: {
      hostStatus: () => ({ state: 'running', pid: 1, startedAt: 1, version: '0.4.0' }),
      shutdown: async () => ({ ok: true, value: { accepted: true, total: 0 } }),
      show: () => ({ open: true, spawned: false, attached: true }),
    },
  });
  return { dispatcher, expected: SPEC_ACTION_RETURNS[action], services };
}

/** C8：41 个动作的 `value` 键逐一对上 §4.4 的"返回"列（表驱动）。 */
test('returns: value keys match the frozen return shape per action (table-driven)', async () => {
  assert.deepEqual(Object.keys(SPEC_ACTION_RETURNS).sort(), [...SPEC_ACTION_NAMES].sort(), '每个动作都要有返回形状登记');
  for (const action of SPEC_ACTION_NAMES) {
    const { dispatcher, expected } = returnShapeAssembly(action);
    const result = await dispatcher.dispatch(
      { action, params: RETURN_PARAMS[action] ?? {}, client: { kind: 'shell', pid: 1 } },
      { token: ROOT_TOKEN },
    );
    assert.equal(result.ok, true, `${action} 必须成功：${JSON.stringify(result.error)}`);
    if (expected === null) {
      // 原样透传的动作：`serial.flash` 直接把 `flash-tool.execute` 的结果当信封交回（不另包 value），
      // `logs.read` / `logs.prune` 由处理器包成 `{ok, value}`。这里只断言动作成功，字段归服务契约。
      assert.equal(result.ok, true, `${action} 必须成功`);
      continue;
    }
    assert.deepEqual(Object.keys(result.value).sort(), [...expected].sort(), `${action} 的 value 键必须与 §4.4 一致`);
  }
});

/**
 * §4.4 C：`serial.open` 的词汇表是 `parseSerialOpenOptions` **一个字段都不改**，动作层只多
 * 一个可选 `name`（U1）。这张表是那一行的逐字复述，比对的另一头是动作面的参数表 + 词表本身。
 */
const SERIAL_OPEN_SPEC_PARAMS = Object.freeze([
  'path', 'baudRate', 'dataBits', 'parity', 'stopBits', 'flow', 'rts', 'dtr',
  'stableId', 'absenceTimeoutMs', 'waitForDeviceMs', 'reconnectDelaysMs',
  'maxLines', 'maxBytes',
]);
/** `parseSerialOpenOptions` 认得的键（词表自己那一份，不许被动作层加宽）。 */
const SLEEP_NO_SLEEP = Object.freeze([...SERIAL_OPEN_SPEC_PARAMS]);

test('open: name is the only added open param; project and agent are not params', async () => {
  const table = ACTION_PARAMS['serial.open'];
  const declared = Object.keys(table);
  // ① 动作面的参数表 = 词汇表的键 + `name`，顺序与 §4.4 C 表一致，一个不多一个不少。
  assert.deepEqual(
    declared,
    [...SERIAL_OPEN_SPEC_PARAMS, 'name', 'workspaceDevSessionId', 'targetDeviceId'],
    'serial.open 的参数只能是词汇表的键加上 name 与同卡显式关联键',
  );
  assert.equal(declared.length, SERIAL_OPEN_SPEC_PARAMS.length + 3, 'name + 两个同卡显式关联键');

  // ② `name` **不进** `parseSerialOpenOptions`：词表完全不认识它，也就不会把它当串口参数。
  const withName = parseSerialOpenOptions({ path: 'COM3', baudRate: 9600, name: 'board' });
  const withoutName = parseSerialOpenOptions({ path: 'COM3', baudRate: 9600 });
  assert.deepEqual(withName, withoutName, '§4.4 C：name 不进 parseSerialOpenOptions，结果逐字相同');
  assert.equal('name' in withName.options, false, '词表不许把 name 混进串口参数');

  // ③ 词表认得 §4.4 C 的每一个键：全给上时，输出的键集合与契约那一行相等（谁在词表里
  //    偷偷加键，或漏掉一个键，这里都会红）。
  const everyField = {
    path: 'COM3',
    baudRate: 9600,
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
    stableId: 'usb-1',
    absenceTimeoutMs: 500,
    waitForDeviceMs: 500,
    reconnectDelaysMs: [10],
    maxLines: 100,
    maxBytes: 1024,
  };
  const full = parseSerialOpenOptions(everyField);
  assert.equal(full.ok, true, full.message);
  assert.deepEqual(
    Object.keys(full.options).sort(),
    [...SLEEP_NO_SLEEP].sort(),
    '词表认得的键就是 §4.4 C 的那一批（不多、不少）',
  );

  // ④ 行为：动作面的 `name` 只影响名字，不影响其它任何一个串口参数。
  const { dispatcher } = assembly({ services: { sessions: openCaptureService() } });
  const result = await dispatcher.dispatch(
    { action: 'serial.open', params: { path: 'COM3', baudRate: 9600, name: '  board  ', projectKey: 'project-a' }, client: { kind: 'shell' } },
    { token: ROOT_TOKEN },
  );
  assert.equal(result.ok, true, JSON.stringify(result.error));
  const options = capturedOptions();
  assert.equal('name' in options, true, 'name 要交到服务手里（由服务存进注册表）');
  // 除 name / channel / projectKey / agent / scope 外，服务收到的串口参数与词表结论逐字相同。
  const { name: _name, channel: _channel, projectKey: _project, agent: _agent, scope: _scope, ...serialOptions } = options;
  assert.deepEqual(serialOptions, parseSerialOpenOptions({ path: 'COM3', baudRate: 9600 }).options, 'name 不污染串口参数');
});

test('serial.open: project and agent are rejected as params', async () => {
  // ① 参数表里没有这两个键：传了也不会被"看见"，更不会被当成授权。
  //    （`path`/`name` 之外的字面量一个都不许加，所以这里直接查表而非查源码。）
  const table = ACTION_PARAMS['serial.open'];
  assert.equal('project' in table, false, '§4.4 C：project 不是打开参数');
  assert.equal('agent' in table, false, '§4.4 C：agent 不是打开参数');

  // ② D9：root/非 MCP 打开必须显式给真实项目键；只给 project/agent 噪声仍报参数错且不触达服务。
  const { dispatcher } = assembly({ services: { sessions: openCaptureService() } });
  const missingProject = await dispatcher.dispatch(
    {
      action: 'serial.open',
      params: { path: 'COM3', project: 'C:/leak', agent: 'someone-else' },
      client: { kind: 'shell' },
    },
    { token: ROOT_TOKEN },
  );
  assert.equal(missingProject.ok, false, '缺少显式项目键必须被拒');
  assert.equal(missingProject.error.code, 'session/validation-failed');
  assert.equal(lastOpenOptions, null, '被拒的请求不触达服务');

  const result = await dispatcher.dispatch(
    {
      action: 'serial.open',
      params: { path: 'COM3', project: 'C:/leak', agent: 'someone-else', projectKey: 'C:/work/a' },
      client: { kind: 'shell' },
    },
    { token: ROOT_TOKEN },
  );
  assert.equal(result.ok, true, `显式 projectKey 应让打开成功：${JSON.stringify(result.error)}`);
  const options = capturedOptions();
  assert.equal('agent' in options, false, '壳（root token）没有 agent，params.agent 不许变成身份');
  assert.equal('project' in options, false, 'project 不是打开参数');
  assert.equal(options.projectKey, 'C:/work/a', '全局令牌显式 projectKey 提示落到服务入参');

  // ③ v3 §5.4：mcp 请求必须带与令牌绑定逐字一致的 params.projectKey 提示；`project` 仍不是提示。
  // 只传 project（不带 projectKey）→ session/scope-required；带上匹配提示后 project 只是噪声。
  const projectAssembly = assembly({ services: { sessions: openCaptureService() } });
  const escalated = await projectAssembly.dispatcher.dispatch(
    {
      action: 'serial.open',
      params: { path: 'COM3', project: 'C:/somewhere-else' },
      client: { kind: 'mcp' },
    },
    { token: projectAssembly.projectToken },
  );
  assert.equal(escalated.ok, false, 'mcp 缺 projectKey 提示必须被拒');
  assert.equal(escalated.error.code, 'session/scope-required', 'mcp 缺提示是越权码，不是参数错');
  assert.equal(lastOpenOptions, null, '被拒的请求不触达服务');

  const hinted = await projectAssembly.dispatcher.dispatch(
    {
      action: 'serial.open',
      params: { path: 'COM3', project: 'C:/somewhere-else', projectKey: 'C:/work/a' },
      client: { kind: 'mcp' },
    },
    { token: projectAssembly.projectToken },
  );
  // K3：`project` 不在 params 的提示集合里（只有 scope/projectKey 参与提示比对），
  // 所以它既不加宽也不报错——真正被忽略的证据是下面的服务入参。
  assert.equal(hinted.ok, true, `params.project 只是噪声，不参与授权：${JSON.stringify(hinted.error)}`);
  const projectOptions = capturedOptions();
  assert.equal('project' in projectOptions, false, '项目级令牌下 project 仍不来自 params');
  assert.equal(projectOptions.projectKey, 'C:/work/a', 'projectKey 来自令牌记录，不是 params.project');
});

/**
 * §4.4 D：`ssh.open` 的参数就是那一行（host/port/user/identityFile/password/
 * profileId/managedKey/name）；`name` 可选、可空（空 = 默认名）；`project`/`agent`
 * 不是参数，传了也不会混进装配请求（K3）。
 */
test('ssh.open: params match §4.4 D, name optional, no project/agent', async () => {
  // ① 参数表逐字等于 §4.4 D 的那一行，一个不多一个不少。
  assert.deepEqual(
    Object.keys(ACTION_PARAMS['ssh.open']),
    ['host', 'port', 'user', 'identityFile', 'password', 'profileId', 'managedKey', 'name', 'workspaceDevSessionId', 'targetDeviceId'],
    'ssh.open 的参数只能是 §4.4 D 的八个键加同卡显式关联键',
  );
  assert.equal('project' in ACTION_PARAMS['ssh.open'], false, 'project 不是打开参数');
  assert.equal('agent' in ACTION_PARAMS['ssh.open'], false, 'agent 不是打开参数');

  // ② 成功路径：表里认识的键交下去；params 里塞的 project/agent 进不了请求对象。
  const { dispatcher } = assembly({ services: { ssh: sshOpenCaptureService() } });
  const named = await dispatcher.dispatch(
    {
      action: 'ssh.open',
      params: {
        host: 'buildbox.example',
        user: 'dev',
        port: 2222,
        name: '  box  ',
        project: 'C:/leak',
        agent: 'someone-else',
        projectKey: 'project-a',
      },
      client: { kind: 'shell' },
    },
    { token: ROOT_TOKEN },
  );
  assert.equal(named.ok, true, JSON.stringify(named.error));
  const request = lastSshOpenRequest;
  assert.equal(request.host, 'buildbox.example');
  assert.equal(request.user, 'dev');
  assert.equal(request.port, 2222);
  assert.equal(request.name, '  box  ', 'name 原样交给装配层（清洗是它的事）');
  assert.equal(request.channel, 'panel', 'channel 由 client.kind 推出');
  assert.deepEqual(request.scope, { level: 'global', projectKey: 'project-a' }, 'root token 全局作用域 + 显式项目键（D9）');
  assert.equal('project' in request, false, 'params.project 不许进装配请求');
  assert.equal('agent' in request, false, 'root token（壳）没有 agent，params.agent 不许变成身份');

  // ③ name 缺省与空串都合法：缺省不硬塞键，空串原样交下去（空 = 默认名）。
  const unnamed = await dispatcher.dispatch(
    { action: 'ssh.open', params: { host: 'buildbox.example', user: 'dev', projectKey: 'project-a' }, client: { kind: 'shell' } },
    { token: ROOT_TOKEN },
  );
  assert.equal(unnamed.ok, true, JSON.stringify(unnamed.error));
  assert.equal('name' in lastSshOpenRequest, false, '缺省 name 不硬塞进请求');
  const emptyNamed = await dispatcher.dispatch(
    { action: 'ssh.open', params: { host: 'buildbox.example', user: 'dev', name: '', projectKey: 'project-a' }, client: { kind: 'shell' } },
    { token: ROOT_TOKEN },
  );
  assert.equal(emptyNamed.ok, true, JSON.stringify(emptyNamed.error));
  assert.equal(lastSshOpenRequest.name, '', '空 name 合法（空 = 默认名）');

  // ④ name 的非法形状（非字符串 / 超 40）只有"参数错"一个码；纯空白同空串一样合法。
  for (const badName of [42, 'x'.repeat(41)]) {
    const result = await dispatcher.dispatch(
      { action: 'ssh.open', params: { host: 'buildbox.example', user: 'dev', name: badName, projectKey: 'project-a' }, client: { kind: 'shell' } },
      { token: ROOT_TOKEN },
    );
    assert.equal(
      isValidationFailure(result),
      true,
      `name=${JSON.stringify(badName)} 必须报参数错，实际 ${JSON.stringify(result)}`,
    );
  }
});

/**
 * §4.5 E11：改名成功必须由**生产接线**发出 `session.renamed`，同名重复不发（§4.4 B 幂等）。
 *
 * 这里用的是**真 `HostEvents`**（不是自称会 emit 的桩）：订阅者拿到的帧必须是总线自己
 * 编号、自己过 256 KiB 上限、自己发出去的那一条——`seq`/`v`/`type`/`data` 全都由总线填。
 */
test('sessions.rename: emits E11 session.renamed from the real bus, and not on an idempotent repeat', async () => {
  const bus = new HostEvents({ now: () => 1765500000000 });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const registry = new SessionRegistry();
  const service = new SerialLogService({
    createSession: (options) => {
      let state = 'disconnected';
      return {
        async open() { state = 'connected'; return this; },
        async close() { state = 'disconnected'; },
        getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate }),
        getState: () => state,
      };
    },
    registry,
  });
  // E11 的发出点在服务里（`renameSession` 的 `registry.setName` 处），所以总线挂**服务**上；
  // dispatcher 不给 `bindings.events`——这正是"动作层不发迁移事件"的证据：rename 照样要发。
  service.setEvents(bus);
  // 会话由真服务自己开出来（投影、名字、注册表全是真的），这里不手搓条目。
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: service },
    bindings: { events: bus },
  });
  const call = (action, params) => dispatcher.dispatch(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: ROOT_TOKEN },
  );

  // `bus.frames` 是总线自己按 seq 记下的全部帧（`subscribe({since})` 受 15 分钟重放窗约束，
  // 这里要的是"rename 这一次到底发了什么"，所以按 seq 切片读全量记录）。
  const framesSince = (seq) => bus.frames.filter((frame) => frame.seq > seq);

  const opened = await call('serial.open', { path: 'COM3', projectKey: 'project-a' });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;
  const beforeRename = bus.head;

  const renamed = await call('sessions.rename', { devSessionId: sessionId, name: '  my board  ' });
  assert.equal(renamed.ok, true, JSON.stringify(renamed.error));
  assert.equal(renamed.value.session.name, 'my board', 'trim 后的名字进投影');

  // ① 订阅者真的收到了 E11，且形状逐字是 §4.5 的 {id, name, session}。
  const afterRename = framesSince(beforeRename).filter((frame) => frame.type === 'session.renamed');
  assert.equal(afterRename.length, 1, `rename 成功必须恰好发一条 session.renamed，实际 ${afterRename.length}`);
  const frame = afterRename[0];
  assert.deepEqual(Object.keys(frame.data).sort(), ['id', 'name', 'session'], 'E11 的 data 只有这三个键');
  assert.equal(frame.data.id, sessionId);
  assert.equal(frame.data.name, 'my board');
  assert.equal(frame.data.session.id, sessionId, 'session 是整条投影');
  assert.equal(frame.data.session.name, 'my board');
  // 帧是总线填的：这三样只可能来自总线自己。
  assert.equal(frame.type, 'session.renamed');
  assert.equal(frame.v, EVENT_FRAME_VERSION);
  assert.equal(frame.seq, bus.head, '它是最后一条，seq 等于总线头');
  assert.equal(frame.at, 1765500000000, 'at 取自注入的主机时钟');

  // ② 同名重复（changed=false）是幂等成功，**不发**事件。
  const headBeforeRepeat = bus.head;
  const repeated = await call('sessions.rename', { devSessionId: sessionId, name: 'my board' });
  assert.equal(repeated.ok, true, `同名重复必须成功：${JSON.stringify(repeated.error)}`);
  assert.deepEqual(repeated.value.session.name, 'my board');
  assert.equal(bus.head, headBeforeRepeat, '同名重复不许让总线前进');
  assert.deepEqual(
    framesSince(headBeforeRepeat).filter((f) => f.type === 'session.renamed'),
    [],
    '同名重复不许发 E11',
  );

  // ③ 再改一次不同的名字：又发一条（不是"只发一次"的缓存）。
  const headBeforeSecond = bus.head;
  const again = await call('sessions.rename', { devSessionId: sessionId, name: 'second' });
  assert.equal(again.ok, true, JSON.stringify(again.error));
  const secondFrames = framesSince(headBeforeSecond).filter((f) => f.type === 'session.renamed');
  assert.equal(secondFrames.length, 1);
  assert.equal(secondFrames[0].data.name, 'second');

  // ④ 被拒的改名不发事件（参数错先挡住，根本走不到服务）。
  const headBeforeBad = bus.head;
  const rejected = await call('sessions.rename', { devSessionId: sessionId, name: '   ' });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, VALIDATION_FAILED_CODE);
  assert.equal(bus.head, headBeforeBad, '被拒的改名不发事件');

  // ⑤ 不存在的会话不发事件。
  const headBeforeMissing = bus.head;
  const missing = await call('sessions.rename', { devSessionId: 'nope', name: 'x' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');
  assert.equal(bus.head, headBeforeMissing, 'not-found 不发事件');
});

/** B1：参数缺/形状错只有一个码，`host/validation-failed` 不得存在。 */
test('validation: any bad param is session/validation-failed, host/validation-failed never exists', async () => {
  assert.equal(VALIDATION_FAILED_CODE, 'session/validation-failed');
  // 没接线的地方不许假装成功：处理器缺席 → 明确的 host/internal 失败。
  // 这里用**参数合法但确实没有绑定**的动作（关闭流程 / 起窗都要组合根注入）；
  // 真实主机里它们要么接好、要么如实报 host/internal，绝不会静默成功。
  for (const action of ['host.shutdown', 'host.window.show']) {
    const unwired = assembly();
    const fallback = await unwired.dispatcher.dispatch(
      { action, params: {}, client: { kind: 'shell' } },
      { token: ROOT_TOKEN },
    );
    assert.equal(fallback.ok, false, `${action} 没接线时绝不假装成功`);
    assert.equal(fallback.error.code, 'host/internal', `${action} 缺席的处理器是主机内部问题`);
    assert.equal(actionHttpStatus(fallback), 500);
  }

  // 必填参数缺失：逐动作、逐参数都只报 session/validation-failed。
  //
  // 三个条件边界（契约本身如此，不是缺陷）：
  //  - `serial.open` 的 `path` 是**条件必填**（给 stableId 时可空）；
  //  - `sessions.activate` 的 `devSessionId` 必填且必须是字符串（禁止 null 清指针/回退）；
  //  - `serial.flash` 的 `action`：字段级契约是 `flash-tool.PARAMETERS`，缺必填项由它自己报
  //    `flash/invalid-plan`（§4.4 C："完整字段以 PARAMETERS 为唯一契约"）。动作层再拦一遍
  //    就是"替它解释参数"，恰好是本单元明令不许做的事；它的表只登记"收哪些字段"。
  // `ssh.read` 的 `mode` 在 `main` 里缺省即 `'screen'`，契约表标的是必填但实际是**有默认值**：
  // 它的必填只由在线路上的实现体现（U17），动作层的记录性校验不在此列。
  const CONDITIONAL_REQUIRED = Object.freeze(['serial.open:path']);
  for (const action of SPEC_ACTION_NAMES) {
    for (const [name, , required] of SPEC_ACTION_PARAMS[action]) {
      if (!required || CONDITIONAL_REQUIRED.includes(`${action}:${name}`)) continue;
      // 缺了由下层（`flash-tool`）判的必填项：它报的是自己那一族的码，不是参数错。
      if (VALIDATED_DOWNSTREAM.includes(`${action}:${name}`)) continue;
      // 在线路上有默认值的参数（`ssh.read.mode` 缺省 `'screen'`）：只在它真的错时才断言点名。
      if (DEFAULTED_PARAMS.includes(`${action}:${name}`)) continue;
      const { dispatcher } = assembly();
      // 其余必填项给一个"过得去"的值，好让缺的那一个成为第一个问题。
      const params = filledExcept(SPEC_ACTION_PARAMS[action], name);
      delete params[name];
      const result = await dispatcher.dispatch({ action, params, client: { kind: 'shell' } }, { token: ROOT_TOKEN });
      assert.ok(isValidationFailure(result), `${action} 缺 ${name} 必须是 session/validation-failed，实际 ${result.error?.code}`);
      assert.match(result.error.message, new RegExp(name, 'u'), `${action} 的错误必须点名缺的是哪个参数`);
    }
  }

  // 形状错：类型不对、null、数组、整体不是对象，一律同一个码。
  const malformed = [
    ['sessions.close', { devSessionId: 42 }],
    ['sessions.close', { devSessionId: '   ' }],
    ['sessions.get', { devSessionId: 's1', include: 'stats' }],
    ['sessions.activate', { devSessionId: 7 }],
    ['sessions.activate', { devSessionId: null }],
    ['sessions.activate', {}],
    ['sessions.rename', { devSessionId: 's1', name: 42 }],
    ['serial.write', { devSessionId: 's1', data: 12 }],
    ['serial.write', { devSessionId: 's1', data: 'x', encoding: 'base64' }],
    ['serial.read', { devSessionId: 's1', waitMs: 'soon' }],
    ['serial.read', { devSessionId: 's1', waitMs: 30_001 }],
    ['serial.read', { devSessionId: 's1', include: 'none' }],
    ['serial.read', { devSessionId: 's1', source: 'none' }],
    ['serial.read', { devSessionId: 's1', offsetBytes: -1 }],
    ['serial.raw.read', { devSessionId: 's1', mode: 'paths' }],
    ['serial.snapshot', { devSessionId: 's1', maxLines: 0 }],
    ['ssh.exec', { devSessionId: 's1', command: 3 }],
    ['ssh.read', { devSessionId: 's1', mode: 'poem' }],
    ['ssh.resize', { devSessionId: 's1', cols: 0, rows: 24 }],
    ['ssh.wait', { devSessionId: 's1', timeoutMs: 60_001 }],
    ['logs.read', { devSessionId: 's1', offsetBytes: -1 }],
    ['logs.prune', { days: 'many' }],
    ['logs.prune', { dryRun: 'yes' }],
    ['host.shutdown', { reason: 42 }],
  ];
  for (const [action, params] of malformed) {
    const { dispatcher } = assembly({ services: { sessions: untouchable('sessions'), serial: untouchable('serial'), ssh: untouchable('ssh'), logs: untouchable('logs'), profiles: untouchable('profiles'), guard: untouchable('guard') } });
    const result = await dispatcher.dispatch({ action, params, client: { kind: 'shell' } }, { token: ROOT_TOKEN });
    assert.ok(isValidationFailure(result), `${action} ${JSON.stringify(params)} 必须是 session/validation-failed，实际 ${JSON.stringify(result.error)}`);
  }
  for (const action of ['sessions.close', 'serial.read', 'logs.settings']) {
    for (const params of [null, undefined, [], 'oops', 3]) {
      const { dispatcher } = assembly();
      const result = await dispatcher.dispatch({ action, params, client: { kind: 'shell' } }, { token: ROOT_TOKEN });
      assert.ok(isValidationFailure(result), `${action} params=${JSON.stringify(params)} 必须是 session/validation-failed`);
    }
  }

  // `host/validation-failed` 这个码不许出现在**动作面**里（B1 已删）。
  // 作用域只到动作面这两个文件：审计模块（U11 的所有权）里那个同形码不由本卡改，
  // 它若要走动作面报出来，本测试会在那时红——这比在 U10 里顺手改动别人模块更早暴露问题。
  // 全树层面：这个码只许**过渡期**留在 `host/host-audit.js`（U11 收口会删掉它）；
  // 任何动作面/组合根/其它模块出现它都是回归。合并前后都成立，且不放宽动作面。
  const ACTION_SURFACE = ['host/actions.js', 'host/host-server.js', 'app/services.mjs', 'app/main.mjs'];
  const offenders = ACTION_SURFACE
    .filter((file) => readFileSync(path.join(ROOT, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .includes('host/validation-failed'));
  assert.deepEqual(offenders, [], '§4.4 B1：动作面与组合根里不存在 host/validation-failed');
  const elsewhere = [...listSource(path.join(ROOT, 'host')), ...listSource(path.join(ROOT, 'app'))]
    .filter((file) => readFileSync(file, 'utf8').includes('host/validation-failed'))
    .map((file) => toPosix(path.relative(ROOT, file)))
    .filter((file) => !ACTION_SURFACE.includes(file));
  assert.deepEqual(
    elsewhere.filter((file) => file !== 'host/host-audit.js'),
    [],
    '除审计模块（U11 过渡期）以外的模块也不许再用它',
  );
});

/**
 * K6 装配断言：一次请求只解析一次作用域，返回的数组原样透出、不事后过滤。
 *
 * 用**项目级令牌**跑：root 解析出的是 `global`，任何写法都会被放行，证明不了任何事。
 */
test('scope: registrations call authorize/scopeOf once per request and never filter arrays afterwards', async () => {
  for (const [action, params] of [
    ['sessions.list', {}],
    ['sessions.get', { devSessionId: 's1' }],
    ['logs.sessions', {}],
  ]) {
    const listed = [{ id: 's1', project: 'C:/work/a' }, { id: 's2', project: 'C:/other' }];
    let listCalls = 0;
    const seenScopes = [];
    // 服务自己按 scope 筛：动作层绝不拿到全量再 filter（陷阱二）。
    const byScope = (scope) => (scope.level === 'global' ? listed : listed.filter((entry) => entry.project === scope.projectKey));
    const sessionService = {
      listSessions: ({ scope } = {}) => {
        listCalls += 1;
        seenScopes.push({ level: scope.level, projectKey: scope.projectKey });
        return byScope(scope);
      },
      getSession: () => ({ getInfo: () => ({ id: 's1' }), getState: () => 'connected', getStats: () => ({ lines: 1 }) }),
      getSshTerminalSession: () => null,
      findSerialSession: () => null,
    };
    const archive = {
      listSessions: ({ projectKey } = {}) => {
        seenScopes.push({ level: 'archive.listSessions', projectKey });
        return byScope({ level: 'project', projectKey });
      },
      prune: async ({ projectKey } = {}) => {
        seenScopes.push({ level: 'archive.prune', projectKey });
        return { deleted: 0 };
      },
    };
    const profileService = {
      list: async ({ projectKey } = {}) => {
        seenScopes.push({ level: 'profile.list', projectKey });
        return { profiles: [], hostKeyChanges: [], hostKeyPolicy: 'dev-auto' };
      },
    };
    const { clients, dispatcher, projectToken } = assembly({
      services: { sessions: sessionService, logs: { archive }, profiles: profileService, host: {} },
    });

    // 每个请求只**解析**一次作用域：数一数唯一授权点 `scopeOf` 被问了几次。
    // 带提示的请求也必须只有一次——提示只在这一条解析里比对，不另起一次 `authorize`。
    // v3 §5.4：mcp 请求必须带匹配的 projectKey 提示；无提示被拒且只解析一次（不触达服务）。
    for (const [label, extra] of [
      ['带 scope+projectKey 提示', { scope: { level: 'project', projectKey: 'C:/work/a' }, projectKey: 'C:/work/a' }],
      ['带 projectKey 提示', { projectKey: 'C:/work/a' }],
      ['带两侧空白的 projectKey 提示', { projectKey: '  C:/work/a  ' }],
    ]) {
      let resolved = 0;
      const scopeOf = clients.scopeOf.bind(clients);
      clients.scopeOf = (token) => { resolved += 1; return scopeOf(token); };
      const body = { action, params: { ...params, ...extra }, client: { kind: 'mcp', pid: 4242 } };
      const result = await dispatcher.dispatch(body, { token: projectToken });
      clients.scopeOf = scopeOf;
      assert.equal(result.ok, true, `${action}（${label}）必须成功，实际 ${JSON.stringify(result.error)}`);
      assert.equal(resolved, 1, `${action}（${label}）每个请求只解析一次作用域（K6），实际 ${resolved}`);
    }
    for (const [label, extra] of [['无提示', {}], ['只有 scope 提示', { scope: { level: 'project', projectKey: 'C:/work/a' } }]]) {
      let resolved = 0;
      const scopeOf = clients.scopeOf.bind(clients);
      clients.scopeOf = (token) => { resolved += 1; return scopeOf(token); };
      const rejected = await dispatcher.dispatch(
        { action, params: { ...params, ...extra }, client: { kind: 'mcp', pid: 4242 } },
        { token: projectToken },
      );
      clients.scopeOf = scopeOf;
      assert.equal(rejected.ok, false, `${action}（${label}）必须被拒（v3 §5.4 要求 params.projectKey 提示）`);
      assert.equal(rejected.error.code, 'session/scope-required');
      assert.equal(resolved, 1, `${action}（${label}）同样只解析一次作用域，实际 ${resolved}`);
    }

    const body = { action, params: { ...params, projectKey: 'C:/work/a' }, client: { kind: 'mcp', pid: 4242 } };
    const result = await dispatcher.dispatch(body, { token: projectToken });
    assert.equal(result.ok, true, `${action} 必须成功，实际 ${JSON.stringify(result.error)}`);

    // 作用域是**令牌绑定值**，原样交给服务；没有第二条过滤路径。
    assert.ok(seenScopes.length > 0, `${action} 必须把解析出的作用域交给服务`);
    for (const scope of seenScopes) {
      assert.equal(scope.projectKey, 'C:/work/a', `${action} 交给服务的是令牌绑定的项目`);
      assert.notEqual(scope.level, 'global', `${action} 不许自己升成 global`);
    }
    if (action === 'sessions.list') {
      // 上面 3 次（无提示 + 两种提示）+ 这里 1 次，每次请求都只调一次 listSessions。
      assert.equal(listCalls, 4, 'listSessions 每次请求只调用一次：动作层没有第二遍');
      assert.equal(result.value.sessions.length, 1, '返回的就是服务按 scope 给的那一份，没有事后过滤');
      assert.equal(result.value.projectKey, 'C:/work/a');
    }
    if (action === 'sessions.get') {
      assert.equal(result.value.session.id, 's1');
    }
    if (action === 'logs.prune') {
      assert.equal(result.value.deleted, 0);
    }
  }
});
/** Δ1：`level:'session'` 及任何未知级别显式拒绝，不静默回落 project。 */
test('scope: level session is rejected with session/validation-failed (Δ1)', async () => {
  for (const action of ['host.status', 'sessions.list']) {
    for (const level of ['session', 'everything', 'GLOBAL', '']) {
      // 两种令牌都要报**参数错**：形状错优先于越权（否则壳会把客户端写错当权限问题排查）。
      // 令牌必须来自它要打的那个注册表——跨注册表的令牌只会得到 host/unauthorized。
      for (const asProject of [false, true]) {
        const { dispatcher, rootToken, projectToken } = assembly();
        const result = await dispatcher.dispatch(
          { action, params: { scope: { level } }, client: { kind: asProject ? 'mcp' : 'shell' } },
          { token: asProject ? projectToken : rootToken },
        );
        assert.ok(
          isValidationFailure(result),
          `${action} scope.level=${JSON.stringify(level)} 必须是 session/validation-failed（Δ1 显式拒绝），实际 ${JSON.stringify(result.error)}`,
        );
      }
    }
    // 契约接受的两个级别照常放行（值本身由令牌决定，这里只是提示）。
    // root（壳）解析出 global，自报 `global` 相符；自报 `project` 是"要拿令牌没给的东西"，
    // 按 K3 报越权——这两条各自断言，免得把"放行"写成"任何级别都放行"。
    const rootAssembly = assembly();
    const asGlobal = await rootAssembly.dispatcher.dispatch(
      { action, params: { scope: { level: 'global' } }, client: { kind: 'shell' } },
      { token: rootAssembly.rootToken },
    );
    assert.equal(asGlobal.ok, true, `${action} root + level:global 必须放行，实际 ${JSON.stringify(asGlobal.error)}`);
    const asProject = await rootAssembly.dispatcher.dispatch(
      { action, params: { scope: { level: 'project' } }, client: { kind: 'shell' } },
      { token: rootAssembly.rootToken },
    );
    assert.equal(asProject.error?.code, SCOPE_REQUIRED_CODE, `${action} root + level:project 是越权（K3 第 3 条）`);

    const projectAssembly = assembly();
    const sameLevel = await projectAssembly.dispatcher.dispatch(
      { action, params: { scope: { level: 'project' }, projectKey: 'C:/work/a' }, client: { kind: 'mcp', pid: 1 } },
      { token: projectAssembly.projectToken },
    );
    assert.equal(sameLevel.ok, true, `${action} 项目级令牌 + level:project + 匹配 projectKey 提示必须放行`);
    const noHint = await projectAssembly.dispatcher.dispatch(
      { action, params: { scope: { level: 'project' } }, client: { kind: 'mcp', pid: 1 } },
      { token: projectAssembly.projectToken },
    );
    assert.equal(noHint.error?.code, SCOPE_REQUIRED_CODE, `${action} mcp 缺 projectKey 提示是越权（v3 §5.4）`);
  }
});

/** §4.1 v5-3：`clientTokenOf` 只提取、不校验、不抛；`/rpc` 取头、WS 取查询串。 */
test('token: clientTokenOf extracts only, /rpc header and ?token= for events and mcp', () => {
  // 这个辅助函数在本仓库只该有一份：`host/client-registry.js` 没挂在注册表上，
  // `host/host-server.js` 里那份是纯读取，两者判据一致、都以"缺失 = undefined"作答。
  const headerRequest = { headers: { 'x-skylight-token': 'abc' }, url: '/rpc' };
  assert.equal(clientTokenOf(headerRequest), 'abc');
  assert.equal(clientTokenOf({ headers: {}, url: '/events?token=xyz&since=1' }), 'xyz');
  assert.equal(clientTokenOf({ headers: {}, url: '/events' }), undefined, '缺失就是 undefined，不抛');
  assert.equal(clientTokenOf(null), undefined);
  assert.equal(clientTokenOf(undefined), undefined);
  assert.equal(clientTokenOf({ headers: { 'x-skylight-token': '' }, url: '/rpc' }), undefined, '空串不是一块令牌');
  assert.equal(clientTokenOf({ headers: { 'x-skylight-token': ['a', 'b'] }, url: '/rpc' }), undefined, '重复头不拼');
  assert.equal(clientTokenOf({ headers: {}, url: 'http://[bad' }), undefined, '坏 URL 不抛');
  // 只提取：它不查表、不判越权，坏令牌原样交回去（由 scopeOf 判 host/unauthorized）。
  assert.equal(clientTokenOf({ headers: { 'x-skylight-token': 'not-a-real-token' }, url: '/rpc' }), 'not-a-real-token');

  // 没进 client-registry 的公开面：注册表实例上没有这个方法。
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  assert.equal(typeof registry.clientTokenOf, 'undefined', 'clientTokenOf 不是 client-registry 的方法');
});

/** 信封与 HTTP 状态（§4.1）：成功 200、领域失败 400、令牌不对 401、主机内部 500。 */
test('envelope: ok/error/http status 200/400/401/500', async () => {
  const { dispatcher, request } = assembly();

  const ok = await dispatcher.dispatch(request('sessions.list', {}), { token: ROOT_TOKEN });
  assert.deepEqual(Object.keys(ok), ['ok', 'value'], '成功信封只有 ok/value');
  assert.equal(ok.ok, true);
  assert.equal(actionHttpStatus(ok), 200);

  const validation = await dispatcher.dispatch(request('sessions.close', {}), { token: ROOT_TOKEN });
  assert.equal(validation.ok, false);
  assert.deepEqual(Object.keys(validation.error).slice(0, 2), ['code', 'message'], '失败信封是 {code, message}');
  assert.equal(actionHttpStatus(validation), 400, '领域失败 → 400');

  const unauthorized = await dispatcher.dispatch({ action: 'sessions.list', params: {}, client: { kind: 'shell' } }, { token: undefined });
  assert.equal(unauthorized.ok, false);
  assert.equal(unauthorized.error.code, 'host/unauthorized');
  assert.equal(actionHttpStatus(unauthorized), 401, '令牌不对 → 401');

  // 未知动作同样是领域失败：它是 41 个之外的请求，不是主机崩溃（500 只留给内部异常）。
  const unknownAction = await dispatcher.dispatch({ action: 'not.an.action', params: {}, client: {} }, { token: ROOT_TOKEN });
  assert.equal(actionHttpStatus(unknownAction), 400, '未知动作 → 400 领域失败');

  // 分派器自己抛出去的异常（服务炸了）才是 500。
  let attempts = 0;
  const broken = assembly({
    services: { sessions: {
      listSessions: () => { attempts += 1; throw Object.assign(new Error('boom'), { code: 'EIO' }); },
    } },
  });
  const sent = broken.request('sessions.list', {}, broken.rootToken);
  const crashed = await broken.dispatcher.dispatch(sent, { token: sent.token });
  assert.ok(attempts > 0, '服务必须真的被调到（否则这条断言什么也没证明）');
  assert.equal(crashed.ok, false);
  assert.equal(crashed.error.code, 'host/internal', '抛出来的异常是主机内部问题');
  assert.equal(actionHttpStatus(crashed), 500, '主机内部异常 → 500');

  // 令牌比参数更先被验：没有令牌的调用方不能拿错误文案试探参数规则。
  for (const [action, params] of [['sessions.list', {}], ['sessions.close', {}], ['serial.write', { devSessionId: 's1', data: 1 }]]) {
    const noToken = await dispatcher.dispatch({ action, params, client: { kind: 'shell' } }, { token: undefined });
    assert.equal(noToken.error.code, 'host/unauthorized', `${action} 无令牌时先报 401，不是参数错`);
  }

  // G2：「哪个动作连哪个处理器」只有一张表。这里点名几个已接线的，免得 handlers 被清空还"全绿"。
  for (const action of ['host.status', 'sessions.list', 'sessions.get', 'logs.sessions', 'logs.settings', 'serial.open']) {
    assert.equal(typeof dispatcher.handlerFor(action), 'function', `${action} 必须在 M1 就接上处理器`);
  }

  // 真实环回由下面两条用例覆盖；这里只断言服务器对象能起能关。
  const probe = createHostServer({ dispatcher, clientRegistry: new ClientRegistry({ rootToken: ROOT_TOKEN }) });
  assert.equal(STATUS_UNAUTHORIZED, 401);
  assert.equal(typeof probe.listen, 'function');
  assert.equal(typeof probe.close, 'function');
});

/** `/client/register`：只验 root token；`project` 在端点层别名成 `projectKey`（U7 裁定 A）。 */
test('clients: /client/register maps project to projectKey and only root token can call it', async () => {
  const { ClientRegistry: Registry } = await import('../host/client-registry.js');
  const clients = new Registry({ rootToken: ROOT_TOKEN });
  const host = createHostServer({ clientRegistry: clients });
  const port = await host.listen();
  try {
    const url = `http://127.0.0.1:${port}/client/register`;
    const post = (body, token) => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...token === undefined ? {} : { 'x-skylight-token': token } },
      body: JSON.stringify(body),
    });

    const denied = await post({ kind: 'mcp', project: 'C:/work/a', pid: 1 }, undefined);
    assert.equal(denied.status, 401, '注册只认 root token：没带令牌 401');
    const deniedBody = await denied.json();
    assert.equal(deniedBody.error.code, 'host/unauthorized');
    assert.ok(!JSON.stringify(deniedBody).includes(ROOT_TOKEN), '令牌绝不出现在错误里');

    const body = { kind: 'mcp', project: 'C:/work/a', agent: 'u10', pid: 4242 };
    const created = await post(body, ROOT_TOKEN);
    assert.equal(created.status, 200);
    const payload = await created.json();
    assert.deepEqual(Object.keys(payload).sort(), ['clientId', 'scope', 'token'], '响应只有 clientId/token/scope');
    assert.equal(payload.scope.level, 'project');
    assert.equal(payload.scope.projectKey, 'C:/work/a', '`project` 被别名成项目键（register 入参保持 projectKey）');
    assert.match(payload.token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(payload.token, ROOT_TOKEN);
    // 换出的令牌真的绑定在这个项目上，且只能拿到项目级作用域。
    assert.deepEqual({ ...clients.scopeOf(payload.token) }, { level: 'project', projectKey: 'C:/work/a' });

    // 项目级令牌不能自己再注册（它是"加宽"，需要 root token）。
    const withProjectToken = await post({ kind: 'cli', project: 'C:/work/b' }, payload.token);
    assert.equal(withProjectToken.status, 401);
    assert.ok(!JSON.stringify(await withProjectToken.json()).includes(payload.token), '令牌绝不出现在错误里');

    // v3 §5.4.3：kind:'mcp' 必须显式给合法项目键（缺省/空白/保留名/uncategorized 不再落 uncategorized）。
    for (const badProject of [undefined, '', '   ', '__proto__', 'uncategorized', '  uncategorized  ', 'x'.repeat(513), 42]) {
      const rejectedMcp = await post({ kind: 'mcp', ...badProject === undefined ? {} : { project: badProject }, pid: 3 }, ROOT_TOKEN);
      assert.equal(rejectedMcp.status, 400, `mcp project=${JSON.stringify(badProject)} 必须 400`);
      const rejectedBody = await rejectedMcp.json();
      assert.equal(rejectedBody.error.code, VALIDATION_FAILED_CODE);
      if (typeof badProject === 'string' && badProject.trim() === 'uncategorized') {
        assert.equal(rejectedBody.error.message, 'projectKey is not allowed', `mcp project=${JSON.stringify(badProject)} 不得落到保留桶`);
      }
    }
    // 保留名判据只按 trim 后逐字匹配，大小写不同的键是另一个项目。
    const caseVariant = await post({ kind: 'mcp', project: 'UNCategorized', pid: 5 }, ROOT_TOKEN);
    assert.equal(caseVariant.status, 200);
    const caseVariantBody = await caseVariant.json();
    assert.equal(caseVariantBody.scope.projectKey, 'UNCategorized');
    assert.deepEqual({ ...clients.scopeOf(caseVariantBody.token) }, { level: 'project', projectKey: 'UNCategorized' });
    // projectKey 别名与 project 等价（trim 后绑定）；agent 等字段照旧。
    const viaProjectKey = await post({ kind: 'mcp', projectKey: ' C:/work/alias ', pid: 4 }, ROOT_TOKEN);
    assert.equal(viaProjectKey.status, 200);
    const viaProjectKeyBody = await viaProjectKey.json();
    assert.equal(viaProjectKeyBody.scope.projectKey, 'C:/work/alias');
    assert.deepEqual({ ...clients.scopeOf(viaProjectKeyBody.token) }, { level: 'project', projectKey: 'C:/work/alias' });

    // D9：非 MCP（cli）也必须显式给真实项目键；缺省/uncategorized 一律 400，不再落兼容桶。
    for (const badCli of [undefined, '', '   ', 'uncategorized', '  uncategorized  ']) {
      const rejectedCli = await post({ kind: 'cli', ...badCli === undefined ? {} : { project: badCli }, pid: 2 }, ROOT_TOKEN);
      assert.equal(rejectedCli.status, 400, `cli project=${JSON.stringify(badCli)} 必须 400`);
      const rejectedBody = await rejectedCli.json();
      assert.equal(rejectedBody.error.code, VALIDATION_FAILED_CODE);
    }
    const cliBound = await (await post({ kind: 'cli', project: 'C:/work/cli', pid: 2 }, ROOT_TOKEN)).json();
    assert.equal(cliBound.scope.projectKey, 'C:/work/cli');

    // kind 只允许 mcp/cli（§4.1 端点表）。
    const badKind = await post({ kind: 'god', project: 'C:/work/a' }, ROOT_TOKEN);
    assert.equal(badKind.status, 400);
    const badKindBody = await badKind.json();
    assert.equal(badKindBody.error.code, VALIDATION_FAILED_CODE);

    // 非法 JSON 也是参数问题，不是 500。
    const broken = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': ROOT_TOKEN },
      body: '{not json',
    });
    assert.equal(broken.status, 400);
  } finally {
    await host.close();
  }
});

/**
 * U15：`serial.flash` 的字段级契约只有 `host/flash-tool.js` 的 `PARAMETERS` 一份。
 *
 * 动作层不许替它解释、更不许加字段——所以这里把**整张表**（键、必填表、每个字段的类型/枚举/
 * 默认值、`additionalProperties`）与动作面看到的参数表逐字比一遍，再走真分派器证明 `params`
 * 与分派器加的 `scope` 原样落到 `execute`，结果信封原样回来。写死的字段名从 `PARAMETERS`
 * 里现取：它是契约本身，手抄第二份只会让两处一起漏。
 */
test('serial.flash: params are forwarded verbatim from flash-tool PARAMETERS', async () => {
  const { PARAMETERS: FLASH_PARAMETERS } = await import('../host/flash-tool.js');
  const { ACTION_PARAMS } = await import('../host/actions.js');
  const paramsBlock = ACTION_PARAMS['serial.flash'];

  // ① 动作层的参数表就是 flash-tool 的字段集，多一个少一个都红（动作层不另解释、不加字段）。
  assert.deepEqual(
    Object.keys(FLASH_PARAMETERS.properties).sort(),
    ['action', 'baudRate', 'bootLogMs', 'devSessionId', 'dryRun', 'expectedChip', 'expectedSha256', 'firmwarePath', 'format',
      'layout', 'offset', 'portPath', 'resetAfter', 'resetTimeoutMs', 'resumeTimeoutMs',
      'sha256', 'sourceElf', 'summary', 'timeoutMs', 'verify', 'waitForDeviceMs'],
    '`PARAMETERS` 是唯一契约：字段集以它为准',
  );
  assert.deepEqual(
    Object.keys(paramsBlock).sort(),
    Object.keys(FLASH_PARAMETERS.properties).sort(),
    'serial.flash 的参数表必须与 PARAMETERS.properties 逐字一致',
  );
  // 动作层只拦住缺少显式目标的 probe/plan/flash/erase/reset；其余字段校验都交给 flash-tool。
  for (const [name, check] of Object.entries(paramsBlock)) {
    if (name === 'devSessionId') {
      assert.match(check({ action: 'probe', devSessionId: { definitely: 'not the contract type' } }) ?? '', /devSessionId/);
      assert.match(check({ action: 'flash' }) ?? '', /devSessionId/);
      assert.equal(check({ action: 'probe', devSessionId: 's1' }), null);
      assert.equal(check({ action: 'history' }), null, 'history 可省 devSessionId');
      continue;
    }
    assert.equal(check({ [name]: { definitely: 'not the contract type' } }), null, `${name} 的校验必须交给 flash-tool，动作层不解释`);
  }
  assert.deepEqual(FLASH_PARAMETERS.required, ['action'], 'PARAMETERS 顶层必填仍是 action；devSessionId 由逐 action oneOf 约束');
  assert.equal(FLASH_PARAMETERS.additionalProperties, false, '契约字段之外的键由 PARAMETERS 自己拒');
  assert.deepEqual(
    FLASH_PARAMETERS.oneOf.map((branch) => [branch.properties.action.const, branch.required ?? []]),
    [
      ['probe', ['devSessionId']], ['plan', ['devSessionId']],
      ['flash', ['devSessionId']], ['erase', ['devSessionId']],
      ['reset', ['devSessionId']], ['history', []],
    ],
    '逐 action oneOf：五个目标动作必填 devSessionId，无需人工 grantRef',
  );

  // ② 分派器不能"顺手"过滤掉契约里的字段：给全字段，一个都不能丢。
  const tool = {
    calls: [],
    async execute(args, exec) {
      tool.calls.push({ args, exec });
      return { ok: true, action: args.action, echo: args };
    },
  };
  const grants = [{
    id: 'grant-forward', projectKey: 'C:/work/a', deviceId: 'sess-dev', actions: ['flash'],
    impact: ['write', 'reset'], scope: 'device', expiresAt: Date.now() + 600_000,
  }];
  const sessionsWithBinding = {
    ...emptySessions(),
    operationBindingOf: (id) => ({ targetDeviceId: 'sess-dev', channelId: `${id}:serial`, generation: 0 }),
  };
  const wired = assembly({
    services: {
      sessions: sessionsWithBinding,
      flash: tool,
      flashGrants: () => grants,
      audit: { async recordBestEffort() {} },
    },
  });
  const { dispatcher, clients } = wired;
  const flashToken = clients.register({ kind: 'cli', projectKey: 'C:/work/a' }).token;
  const params = {
    action: 'flash',
    portPath: 'COM7',
    devSessionId: 's1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    format: 'bin',
    dryRun: false,
    sha256: 'a'.repeat(64),
    expectedSha256: 'a'.repeat(64),
    expectedChip: 'esp32s3',
    baudRate: 460800,
    verify: false,
    timeoutMs: 90_000,
    waitForDeviceMs: 5_000,
    resetAfter: 'hard',
    bootLogMs: 1_000,
    resetTimeoutMs: 15_000,
    resumeTimeoutMs: 15_000,
  };
  const result = await dispatcher.dispatch({ action: 'serial.flash', params, client: { kind: 'cli', pid: process.pid } }, { token: flashToken });

  assert.equal(tool.calls.length, 1, '一次 serial.flash = 恰好一次 execute');
  const toolParams = params;
  assert.deepEqual(tool.calls[0].args, toolParams, 'params 必须逐字交给 execute');
  // 分派器加的只有作用域与取消上下文：契约字段之外的东西走第二个参数，不混进 params。
  // F2 之后第二个参数 = `{scope, signal, operationId, cancelRequested}`；取消意图是函数，
  // 由 flash-tool 在安全点查询，而不是把请求体字段塞进 params。
  assert.deepEqual(Object.keys(tool.calls[0].exec).sort(), ['cancelRequested', 'operationId', 'scope', 'signal']);
  assert.equal(tool.calls[0].exec.scope.level, 'project', '项目级令牌是 project 作用域');
  assert.equal(typeof tool.calls[0].exec.cancelRequested, 'function');
  assert.equal(tool.calls[0].exec.cancelRequested(), false);
  // 烧录工具的信封原样回来：§4.4 的"返回"列就是「现有 flash-tool.execute 结果原样」，另带唯一 operationId。
  assert.equal(result.ok, true);
  assert.equal(result.action, 'flash');
  assert.deepEqual(result.echo, toolParams);
  assert.equal(typeof result.operationId, 'string');

  tool.execute = async () => ({ ok: false, error: { code: 'flash/chip-mismatch', message: 'chip mismatch' } });
  const failed = await dispatcher.dispatch(
    {
      action: 'serial.flash',
      params: { action: 'flash', devSessionId: 's1' },
      client: { kind: 'cli', pid: process.pid },
    },
    { token: flashToken },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/chip-mismatch');
  assert.equal(typeof failed.operationId, 'string');

  tool.execute = async () => ({ ok: false, error: { code: 'device/offline', message: 'offline' } });
  const device = await dispatcher.dispatch(
    { action: 'serial.flash', params: { action: 'probe', devSessionId: 's1' }, client: { kind: 'cli', pid: process.pid } },
    { token: ROOT_TOKEN },
  );
  assert.equal(device.error.code, 'device/offline', '`device/*` 与 `flash/*` 同属可透出的码族');

  // ③ 不存在的烧录面回 `flash/unavailable`（契约内的码），不是假装成功、也不是 host/internal。
  const unwiredFlash = assembly({ services: { sessions: emptySessions(), flash: null } });
  const unavailable = await unwiredFlash.dispatcher.dispatch(
    { action: 'serial.flash', params: { action: 'probe', devSessionId: 's1' }, client: { kind: 'cli', pid: process.pid } },
    { token: ROOT_TOKEN },
  );
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.error.code, 'flash/unavailable');
});

/** /health、/rpc 与 /events 的真实环回：监听 127.0.0.1 的临时端口（§4.1）。 */
test('envelope: /health is open, /rpc needs a token, /events upgrades with ?token=', async () => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: emptySessions() } });
  const hostStatus = { state: 'running', pid: process.pid, startedAt: 1, shell: { attached: false, pid: null, windowOpen: false } };
  const host = createHostServer({ dispatcher, clientRegistry: clients, host: () => hostStatus, version: '0.4.0' });
  const port = await host.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    const health = await fetch(`${base}${ENDPOINTS.HEALTH}`);
    assert.equal(health.status, 200, '/health 免 token');
    const healthBody = await health.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.pid, process.pid);
    assert.equal(healthBody.state, 'running');
    assert.equal(healthBody.protocol, PROTOCOL_VERSION);
    assert.equal(healthBody.devSessionModelVersion, DEV_SESSION_MODEL_VERSION);
    assert.equal(healthBody.version, '0.4.0');
    assert.equal(typeof healthBody.startedAt, 'number');
    assert.deepEqual(Object.keys(healthBody).sort(), ['devSessionModelVersion', 'ok', 'pid', 'protocol', 'startedAt', 'state', 'version']);

    const denied = await fetch(`${base}${ENDPOINTS.RPC}`, {
      method: 'POST',
      body: JSON.stringify({ action: 'sessions.list', params: {} }),
    });
    assert.equal(denied.status, 401, '没有令牌 → 401');
    assert.ok(!JSON.stringify(await denied.json()).includes(ROOT_TOKEN));

    const rpc = (body, token = ROOT_TOKEN) => fetch(`${base}${ENDPOINTS.RPC}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': token },
      body: JSON.stringify(body),
    });

    const good = await rpc({ action: 'sessions.list', params: {}, client: { kind: 'shell' } });
    assert.equal(good.status, 200);
    assert.deepEqual(await good.json(), { ok: true, value: { projectKey: null, sessions: [] } });

    const domain = await rpc({ action: 'sessions.close', params: {}, client: { kind: 'shell' } });
    assert.equal(domain.status, 400, '领域失败 → 400');
    assert.equal((await domain.json()).error.code, VALIDATION_FAILED_CODE);

    const internal = await rpc({ action: 'host.window.show', params: {}, client: { kind: 'shell' } });
    assert.equal(internal.status, 500, '没有绑定起窗能力 → host/internal → 500，绝不假装成功');

    const notFound = await fetch(`${base}/nope`);
    assert.equal(notFound.status, STATUS_NOT_FOUND);
  } finally {
    await host.close();
  }
});

/**
 * §4.3 L4 三证之一：hello 报的主机 protocol 与客户端不同就拒绝，并把两个版本都写进 message。
 *
 * 这是既有实现的护栏测试（U21 验收）：`waitForHost` 不为它改动，只用一条用例保证
 * "协议不同"不会被顺手放宽成"先探 /health 再说"。
 */
/**
 * §4.5：`/events` 不是"连上时拍一张照"——首帧 reset 之后，每一帧都要实时推给订阅者。
 *
 * 2026-12-14 端到端验收的事故：服务器只发 `subscribe()` 的 reset + 回放，之后一条实时帧
 * 都没有；壳的会话树只在重连拿新 reset 时才更新，于是 MCP 新开的会话在列表里永远不出现。
 */
test('/events: every frame published after the reset is pushed live', async (t) => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const bus = new HostEvents({ snapshot: () => ({ sessions: [], projectKey: null }) });
  const host = createHostServer({ clientRegistry: clients, events: bus });
  const port = await host.listen();
  t.after(() => host.close());

  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${ROOT_TOKEN}&client=shell`);
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (frames.length === 1) resolve();
    });
    ws.on('error', reject);
  });
  assert.equal(frames[0].type, 'sessions.reset');

  bus.publish('host.state', { host: { state: 'running', pid: process.pid } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(frames.length, 2, 'reset 之后的实时帧必须到达，树靠它更新');
  assert.equal(frames[1].type, 'host.state');
  assert.equal(frames[1].seq, 1);
});

test('/events: a project subscriber receives live frames only for its own project', async (t) => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const subscriber = clients.register({ kind: 'shell', projectKey: 'C:\\projects\\a' });
  const bus = new HostEvents({ snapshot: () => ({ sessions: [], projectKey: null }) });
  const host = createHostServer({ clientRegistry: clients, events: bus });
  const port = await host.listen();
  t.after(() => host.close());

  const frames = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}${ENDPOINTS.EVENTS}?${TOKEN_QUERY}=${subscriber.token}`);
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (frames.length === 1) resolve();
    });
    ws.on('error', reject);
  });
  assert.equal(frames[0].type, 'sessions.reset');

  bus.publish('session.opened', { session: { id: 'serial-log-b', project: 'C:\\projects\\b' } });
  bus.publish('session.opened', { session: { id: 'serial-log-a', project: 'C:\\projects\\a' } });
  await new Promise((resolve) => setTimeout(resolve, 150));
  const opened = frames.filter((frame) => frame.type === 'session.opened');
  assert.equal(opened.length, 1, '别的项目的会话帧不许透给项目级订阅者');
  assert.equal(opened[0].data.session.id, 'serial-log-a');
});

test('/channel/stream: the root token streams any project without a query projectKey', async (t) => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const seen = [];
  const service = {
    subscribe(sessionId, listener, options) {
      seen.push({ devSessionId: sessionId, scope: options?.scope ?? null });
      // 真服务只对「作用域里看得见」的会话发快照；这里用同一条规则：不是 global 就当作看不见。
      if (options?.scope?.level !== 'global') throw new Error(`session not found: ${sessionId}`);
      listener({ type: 'snapshot', session: { id: sessionId }, lines: [] });
      return () => {};
    },
  };
  const host = createHostServer({ clientRegistry: clients, service });
  const port = await host.listen();
  t.after(() => host.close());

  const frames = [];
  const ws = new WebSocket(
    `ws://127.0.0.1:${port}${CHANNEL_STREAM_PATH}?devSessionId=serial-log-9&${TOKEN_QUERY}=${ROOT_TOKEN}`,
  );
  t.after(() => ws.close());
  await new Promise((resolve, reject) => {
    ws.on('message', (raw) => {
      frames.push(JSON.parse(String(raw)));
      if (frames.length === 1) resolve();
    });
    ws.on('error', reject);
  });
  assert.equal(frames[0].type, 'snapshot', '不带 projectKey 也必须收到快照，而不是 1008');
  assert.equal(seen[0].scope.level, 'global', 'root 令牌 = global；查询串没给项目不能被当成默认项目');
});

test('protocol: version mismatch is host/protocol-mismatch with both versions in the message', async () => {
  const { waitForHost } = await import('../app/launch.mjs');
  const hostProtocol = PROTOCOL_VERSION + 1;
  const result = await waitForHost({
    hello: { state: 'running', pid: 4242, protocol: hostProtocol },
    // 协议不同时不该走到 /health：这个桩一旦被调用就让用例失败。
    probeHealth: async () => { throw new Error('protocol 不同时不应探测 /health'); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host/protocol-mismatch');
  assert.ok(result.error.message.includes(String(PROTOCOL_VERSION)), 'message 里必须有启动器要的版本');
  assert.ok(result.error.message.includes(String(hostProtocol)), 'message 里必须有主机报的版本');
  assert.deepEqual(result.error.details, { reason: 'protocol-mismatch', protocol: hostProtocol, expected: PROTOCOL_VERSION });
});

// ---------------------------------------------------------------------------
// U27：`sessions.rename`（§4.4 B）的两条行为用例。
//
// 这两条走的是**真分派器**（U10 的 `createActionDispatcher`）+ 一份会话桩：桩照
// `SerialLogService` 的**对外形状**写（`open` 按 §3.5 在没给名字时落兜底名、`renameSession`
// 只改 `name`），但它是桩，不是生产服务——所以它们证明的是**动作面与契约的行为**，
// 不证明服务层的实现。
//
// 生产侧的两件事不在本卡范围（见评审 N2）：
//   ① 真兜底名在 U9 的 `SerialLogService`（本卡只按 §3.5 的规则验动作面把它传下去、
//      并把 `{session}` 原样回给调用方）；
//   ② 生产 E11 `session.renamed` 的发射归主机事件接线（U13）：服务层目前不持有事件总线。
// ---------------------------------------------------------------------------

/**
 * 一份照 `SerialLogService` **对外形状**写的会话桩：名与投影由它自己存（服务层是唯一的合成处）。
 *
 * `events` 给了就按"服务层在真实迁移点发事件"的形状发——这正是生产要接线的地方，
 * 桩只是把那条形状演示出来，不宣称生产已经这么做。
 */
function renameFixture({ events = null } = {}) {
  const rows = new Map();
  let seq = 0;
  const projectionOf = (id) => {
    const row = rows.get(id);
    return row === undefined ? null : {
      id: row.id,
      sessionType: 'serial',
      kind: 'native',
      name: row.name,
      project: 'uncategorized',
      agent: '',
      openedBy: 'human',
      openedAt: row.openedAt,
      state: row.state,
      active: false,
      unread: false,
      presence: 'online',
      path: row.path,
      baudRate: row.baudRate,
    };
  };
  const service = {
    listSessions: () => [...rows.keys()].map(projectionOf),
    getSession: (id) => (rows.has(id) ? projectionOf(id) : null),
    getState: () => null,
    getStats: () => null,
    // §3.5：打开方没给名字（含空串/纯空白）→ 主机在 `registry.add` 之前填兜底名
    // `${endpointBase} #${n}`；给了名字就 trim + 去控制字符后原样存。
    async open(options = {}) {
      seq += 1;
      const id = `serial-log-${seq}`;
      const cleaned = typeof options.name === 'string' ? options.name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
      rows.set(id, {
        id,
        path: options.path ?? 'COM3',
        baudRate: options.baudRate ?? 115200,
        state: 'open',
        openedAt: 1765500000000 + seq,
        name: cleaned === '' ? `${options.path ?? 'COM3'} #${seq}` : cleaned,
      });
      events?.publish('session.opened', { session: projectionOf(id) });
      // 服务把会话对象交回来（`openedSession` 经 `getInfo()` 取 id，再去投影里补全整条）。
      return { getInfo: () => projectionOf(id), getState: () => 'open' };
    },
    // §4.4 B：只写 `name`——`agent`/`project` 不动；作用域外的 id 与不存在的 id 同形 false。
    // 名字真的变了才发 E11（「同名重复调用返回成功且不发事件」是服务层的事，§4.4 B「幂等」）。
    renameSession(id, name) {
      const row = rows.get(id);
      if (row === undefined) return false;
      const cleaned = typeof name === 'string' ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim() : '';
      if (cleaned === '') return false;
      if (cleaned === row.name) return true;
      row.name = cleaned;
      events?.publish('session.renamed', { id, name: cleaned, session: projectionOf(id) });
      return true;
    },
  };
  return { service, rows };
}

/** 分派器 + 真事件总线：`dispatch` 走 U10 那一份，事件面是 `HostEvents`。 */
function renameAssembly({ bus = null } = {}) {
  const { service, rows } = renameFixture({ events: bus });
  const assemblyResult = assembly({ services: { sessions: service } });
  return { ...assemblyResult, service, rows };
}

test('sessions.rename: empty name is rejected but empty at open means fallback', async () => {
  const { dispatcher, request } = renameAssembly();

  // ① 打开时空 `name` = 缺省：主机落兜底名，且非空（§3.5 / §4.4 C）。
  const opened = await dispatcher.dispatch(request('serial.open', { path: 'COM3', baudRate: 115200, name: '', projectKey: 'project-a' }), { token: ROOT_TOKEN });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const openedName = opened.value.session.name;
  assert.equal(typeof openedName, 'string');
  assert.notEqual(openedName, '', '打开时空串 → 落兜底名，不是空名');
  assert.equal(openedName, 'COM3 #1', '兜底名形如 `${endpointBase} #${n}`');
  const sessionId = opened.value.session.id;

  // 纯空白同样是"没给"：打开时不拒绝。
  const blankOpened = await dispatcher.dispatch(request('serial.open', { path: 'COM4', baudRate: 115200, name: '   ', projectKey: 'project-a' }), { token: ROOT_TOKEN });
  assert.equal(blankOpened.ok, true, '打开时纯空白 = 缺省，不是参数错');
  assert.equal(blankOpened.value.session.name, 'COM4 #2', '纯空白也落兜底名');

  // ② 改名时空串/纯空白 = **拒绝**（§4.4 B 明写两者不同）。
  for (const empty of ['', '   ', '\u0000\u0001', '\u0000 \u0001']) {
    const rejected = await dispatcher.dispatch(request('sessions.rename', { devSessionId: sessionId, name: empty }), { token: ROOT_TOKEN });
    assert.equal(rejected.ok, false, `空名 ${JSON.stringify(empty)} 必须被拒`);
    assert.equal(rejected.error.code, VALIDATION_FAILED_CODE, '码只有 session/validation-failed');
    assert.equal(rejected.error.code, 'session/validation-failed');
    assert.notEqual(rejected.error.code, 'host/validation-failed');
  }
  // 被拒之后名字原样没动。
  const listed = await dispatcher.dispatch(request('sessions.list', {}), { token: ROOT_TOKEN });
  assert.equal(listed.value.sessions.find((entry) => entry.id === sessionId).name, 'COM3 #1', '拒绝的改名不许改到名字');

  // ③ 正常改名：`{session}` 回来，名字是 trim 后那份；`agent`/`project` 不动。
  const renamed = await dispatcher.dispatch(request('sessions.rename', { devSessionId: sessionId, name: '  烧录-温控板  ' }), { token: ROOT_TOKEN });
  assert.equal(renamed.ok, true, JSON.stringify(renamed));
  assert.equal(renamed.value.session.name, '烧录-温控板');
  assert.equal(renamed.value.session.project, 'uncategorized', '改名不动 project');
  assert.equal(renamed.value.session.agent, '', '改名不动 agent');
});

/**
 * §4.4 B「幂等：同名重复调用返回成功且不发事件」。
 *
 * **这条只证明动作面的那一半**：`sessions.rename` 在同名时照样回 `ok({session})`，而动作层
 * （`host/actions.js`）**自己不 publish 任何事件**——§4.5 末段「事件与动作同源」规定事件只由
 * 服务层在真实迁移点发，动作层补发就是第二条事实源。所以这里断言的是：
 *   ① 同名两次都 `ok` 且投影的 `name` 没变；
 *   ② 动作面跑完之后，事件总线上**没有**多出 E11（动作层确实没补发）。
 *
 * 桩服务的 `renameSession` 与生产同形：名字没变就不发事件；名字真变了才发。因此下面的
 * 反向锚点（换名 → 恰好 1 条 E11）只说明"总线上确实能出现 E11"，**不说明生产已经接线**：
 * 生产里 `SerialLogService.renameSession` 目前不持有事件总线，真正的 E11 发射由主机事件
 * 接线（U13）负责，本卡不改 `host/` 生产代码。壳侧对 E11 帧的处理另由
 * `test/shell-rename.test.mjs › rename: E11 session.renamed arriving first clears pending`
 * 与 `applyTreeFrame` 的 E11 分支覆盖。
 */
test('sessions.rename: same name returns ok and emits no event', async () => {
  // 真事件总线只做记录：谁 publish 了、publish 了什么，都落在 `bus.frames` 上。
  const bus = new HostEvents({ snapshot: () => ({ sessions: [], projectKey: null }) });
  const { dispatcher, request } = renameAssembly({ bus });

  const opened = await dispatcher.dispatch(request('serial.open', { path: 'COM3', baudRate: 115200, name: '温控板', projectKey: 'project-a' }), { token: ROOT_TOKEN });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.id;
  assert.equal(opened.value.session.name, '温控板');
  // 打开会话会发 E1/E5 之类的帧；从"改名前"这一格开始看，只关心 rename 之后的增量。
  const before = bus.frames.length;

  // 同名：动作层回 ok（幂等），名字原样。
  const same = await dispatcher.dispatch(request('sessions.rename', { devSessionId: sessionId, name: '温控板' }), { token: ROOT_TOKEN });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(same.value.session.name, '温控板');
  // 带首尾空白也算同名（trim 之后一样），同样回 ok。
  const sameAgain = await dispatcher.dispatch(request('sessions.rename', { devSessionId: sessionId, name: '  温控板  ' }), { token: ROOT_TOKEN });
  assert.equal(sameAgain.ok, true);
  assert.equal(sameAgain.value.session.name, '温控板');

  // ② 动作层不补发：同名两次之后，总线上一帧 E11 都没有。
  const published = bus.frames.slice(before).filter((frame) => frame.type === 'session.renamed');
  assert.deepEqual(published, [], '同名重复调用返回成功，且动作层不发事件（§4.4 B「幂等」）');

  // 反向锚点：换一个名字时，服务层（桩，与生产同形）会发 E11 —— 说明这张总线确实能录到 E11，
  // 上面那条"没有事件"不是因为它一直录不到东西。
  const changed = await dispatcher.dispatch(request('sessions.rename', { devSessionId: sessionId, name: '温控板-2' }), { token: ROOT_TOKEN });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  const emitted = bus.frames.filter((frame) => frame.type === 'session.renamed');
  assert.equal(emitted.length, 1, '换名时服务层发一条 E11（形状按 §4.5 E11）');
  assert.deepEqual(Object.keys(emitted[0].data).sort(), ['id', 'name', 'session'], 'E11 数据键是 {id, name, session}');
  assert.equal(emitted[0].data.id, sessionId);
  assert.equal(emitted[0].data.name, '温控板-2');
  assert.equal(emitted[0].data.session.name, '温控板-2', 'E11 带的是改名后的整条投影');
});

/** U14：给真 `SerialLogService` 供一块假串口（只开/关/收/写，不碰系统端口）。 */
class ReadContractTransport {
  constructor() {
    this.dataListener = null;
    this.writes = [];
  }

  async open() {}

  async close() {}

  onData(listener) {
    this.dataListener = listener;
    return () => {
      this.dataListener = null;
    };
  }

  onError() {
    return () => {};
  }

  onClose() {
    return () => {};
  }

  async setSignals() {}

  async write(data) {
    this.writes.push(data);
    return { bytesWritten: data.length };
  }

  emitData(chunk) {
    this.dataListener?.(chunk);
  }
}

test('serial.read: returns text/nextCursor/lineCount/totalLines and dropped as an integer', async () => {
  const transports = [];
  const service = new SerialLogService({
    transportFactory: () => {
      const transport = new ReadContractTransport();
      transports.push(transport);
      return transport;
    },
  });
  const { dispatcher, request } = assembly({ services: { sessions: service } });

  const opened = await dispatcher.dispatch(request('serial.open', { path: 'COM3', baudRate: 115200, projectKey: 'project-a' }), { token: ROOT_TOKEN });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.id;
  transports[0].emitData('one\ntwo\nthree\n');

  // 收行经合并定时器落账：轮询到 3 行为止，避免对实现内部的时序做假设。
  let read = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    read = await dispatcher.dispatch(request('serial.read', { devSessionId: sessionId, cursor: 2 }), { token: ROOT_TOKEN });
    assert.equal(read.ok, true, JSON.stringify(read));
    if (read.value.totalLines === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(read.value.totalLines, 3, 'totalLines 是会话累计行数，不是窗口行数');

  const { text, nextCursor, lineCount, totalLines, dropped } = read.value;
  assert.equal(text, 'two\nthree', 'cursor=2 从第 2 行起交付');
  assert.equal(nextCursor, 4, 'nextCursor 是最后交付行的下一行（绝对行号）');
  assert.equal(lineCount, 2);
  assert.equal(totalLines, 3);
  // dropped 是整数（缺省 0），不是布尔——§4.4 C 写死的口径。
  assert.equal(Number.isInteger(dropped), true, `dropped 必须是整数，实际 ${typeof dropped}`);
  assert.equal(dropped, 0, '起点在窗口内时没有行被挤掉');
  assert.equal(typeof dropped, 'number');

  // 缺省 cursor 从第 1 行读：仍回到同一口径（幂等，同 cursor 同结果）。
  const fromStart = await dispatcher.dispatch(request('serial.read', { devSessionId: sessionId }), { token: ROOT_TOKEN });
  assert.equal(fromStart.ok, true, JSON.stringify(fromStart));
  assert.equal(fromStart.value.text, 'one\ntwo\nthree');
  assert.equal(fromStart.value.nextCursor, 4);
  assert.equal(fromStart.value.lineCount, 3);
  assert.equal(fromStart.value.dropped, 0);
});

test('serial.read: waitMs above 30000 is rejected', async () => {
  // 参数表先挡：30001 是形状错，只有 session/validation-failed 一个码。
  const { dispatcher, request } = assembly();
  const rejected = await dispatcher.dispatch(request('serial.read', { devSessionId: 's1', waitMs: 30_001 }), { token: ROOT_TOKEN });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, VALIDATION_FAILED_CODE, `超上限必须回参数错，实际 ${rejected.error?.code}`);

  // 边界另一侧：30000 本身合法——它因为会话不存在而 not-found，而不是参数错。
  const boundary = await dispatcher.dispatch(request('serial.read', { devSessionId: 's1', waitMs: 30_000 }), { token: ROOT_TOKEN });
  assert.equal(boundary.ok, false);
  assert.equal(boundary.error.code, 'session/not-found', '30000 在界内，走到会话解析才失败');
});

/**
 * §4.4 D / M11 / N14：`ssh.snapshot` 的值就是 `host/ssh-tool.js` 的 `screenPayload` 形状，
 * 可选 `maxRows?` / `maxChars?` 同名透传。这里把同一份屏幕喂给两个面：
 * 动作层自己再拼一个"差不多"的快照（少键、不设界）就会与工具面分叉，当场红。
 */
test('ssh.snapshot: shape equals screenPayload including maxRows/maxChars', async () => {
  const rawSnapshot = {
    cols: 120,
    rows: 30,
    cursor: { x: 9, y: 3 },
    altScreen: false,
    title: 'buildbox',
    lines: [
      'old session residue',
      'dev@buildbox:~$ uname -a',
      'Linux buildbox 6.1.0',
      'dev@buildbox:~$ ',
    ],
    totalLines: 4,
    truncated: false,
    truncatedRows: 0,
    truncatedChars: false,
  };
  const session = {
    getInfo: () => ({ id: 'ssh-snap', transport: 'ssh', terminal: true, cols: 120, rows: 30 }),
    // 会话故意不设界：有界化是 `screenPayload` 的责任，动作层不许假手于会话。
    async getScreenSnapshot() {
      return { ...rawSnapshot, lines: [...rawSnapshot.lines] };
    },
  };
  const { dispatcher, projectToken } = assembly({
    services: {
      sessions: {
        listSessions: () => [],
        getSshTerminalSession: (id) => (id === 'ssh-snap' ? session : null),
      },
    },
  });

  const result = await dispatcher.dispatch({
    action: 'ssh.snapshot',
    params: { devSessionId: 'ssh-snap', maxRows: 2, maxChars: 40, projectKey: 'C:/work/a' },
    client: { kind: 'mcp', pid: 4242 },
  }, { token: projectToken });
  assert.equal(result.ok, true, JSON.stringify(result));

  const value = result.value;
  // 手抄的 §4.4 D 形状 + M11/N14 的 maxRows/maxChars（13 个键，一个不多一个不少）。
  assert.deepEqual(Object.keys(value).sort(), [
    'altScreen', 'cols', 'cursor', 'lineCount', 'lines', 'maxChars', 'maxRows',
    'rows', 'title', 'totalLines', 'truncated', 'truncatedChars', 'truncatedRows',
  ].sort());
  // 同一份输入交给工具面的同一个函数：结果必须逐字相等（一份实现，两个面）。
  assert.deepEqual(value, screenPayload(session, rawSnapshot, { maxRows: 2, maxChars: 40 }));
  assert.equal(value.maxRows, 2, 'maxRows 同名透传');
  assert.equal(value.maxChars, 40, 'maxChars 同名透传');
  assert.ok(value.lines.length <= 2, JSON.stringify(value.lines));
  assert.ok(value.lines.join('\n').length <= 40, JSON.stringify(value.lines));
  assert.equal(value.lineCount, value.lines.length);
});

// ---------------------------------------------------------------------------
// U18：`logs.*` / `ssh.archive.*` / `ssh.profiles.*` / `ssh.guard.*` / `ssh.hostkey.changes`
// （§4.4 E 全节 + F 全节）。
//
// 这一组只补"动作面 ↔ 生产服务"之间的语义缺口：动作层是薄接线，键名与形状必须与
// `ChannelArchiveWriter.prune()` / `SshProfileService.*` 逐字一致，所以用**真**实现
// （临时 logs 根 + 假存储的档案服务）而不是"自己抄一份期望值"的桩。
// ---------------------------------------------------------------------------

const U18_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const U18_DAY_MS = 24 * 60 * 60 * 1000;

/** 临时 logs 根：用例自建自清，不碰用户的 `~/.dsh`。 */
function tempLogsDir(label) {
  return mkdtempSync(path.join(os.tmpdir(), `dsh-u18-${label}-`));
}

/**
 * 在真归档里落一条**已收尾且已超期**的会话目录，返回目录路径（清理的输入）。
 *
 * `closedAt` 写回过去：保留期判据读的是 `meta.json`，不是文件 mtime。
 */
async function seedClosedLogSession(archive, { projectKey, sessionId, closedDaysAgo = 10 }) {
  const createdAt = U18_NOW - (closedDaysAgo + 1) * U18_DAY_MS;
  const writer = await archive.openSession({ sessionId, projectKey, kind: 'serial', createdAt });
  writer.appendLines([{ text: 'boot', hostTime: createdAt }]);
  await writer.close();
  const metaPath = path.join(writer.directory, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  writeFileSync(metaPath, `${JSON.stringify({ ...meta, closedAt: U18_NOW - closedDaysAgo * U18_DAY_MS })}\n`);
  return writer.directory;
}

/** 只装 logs 的装配：会话服务给空的一份，活动会话名单也由它给（清理的活动名单由服务注入）。 */
function logsAssembly(archive) {
  return assembly({ services: { sessions: { ...emptySessions(), listOpenSessionIds: () => [] }, logs: { archive } } });
}

/** 一次动作请求（`/rpc` 信封）：`client.kind` 只作分类，权限由令牌定。 */
function callAction({ dispatcher }, action, params, token = ROOT_TOKEN) {
  return dispatcher.dispatch({ action, params, client: { kind: 'shell', pid: 1 } }, { token });
}

/** 已迁出公开动作表的 RETIRED 管理动作：只走壳专用分派口（同一令牌/身份/能力管线）。 */
function callShellAction({ dispatcher }, action, params, token = ROOT_TOKEN) {
  return dispatcher.dispatchShell({ action, params, client: { kind: 'shell', pid: 1 } }, { token });
}

/**
 * 真档案服务 + 假存储。
 *
 * `document` / `auditDocument` 给了就让存储层从一份**坏文档**起步——好让
 * `ssh/profile-store-*` / `ssh/audit-*` 真的从生产代码里抛出来，而不是用例编一个码。
 */
function profileFixture({ document = undefined, auditDocument = undefined } = {}) {
  const clock = createClock(1000);
  const keyStore = new SshKeyStore({ secretStore: createFakeSecretStore(), now: clock.now });
  const profileStore = new SshProfileStore({
    documentStore: createFakeDocumentStore(document),
    keyStore,
    now: clock.now,
  });
  const hostKeyVerifier = new HostKeyVerifier({ documentStore: createFakeDocumentStore(), now: clock.now });
  const audit = new SshAuditLog({ documentStore: createFakeDocumentStore(auditDocument), now: clock.now });
  const bootstrapService = new SshBootstrapService({
    keyStore,
    profileStore,
    hostKeyVerifier,
    commandRunner: { run: async () => ({ code: 0, stdout: '', stderr: '' }) },
    audit,
    now: clock.now,
  });
  const profiles = new SshProfileService({
    profileStore,
    keyStore,
    hostKeyVerifier,
    bootstrapService,
    audit,
    projectKey: null,
    now: clock.now,
  });
  return { clock, keyStore, profileStore, hostKeyVerifier, audit, bootstrapService, profiles };
}

test('logs.prune: summary keys equal ChannelArchiveWriter.prune() and contain no projects/failed', async () => {
  const directory = tempLogsDir('prune-keys');
  try {
    const archive = new ChannelArchiveWriter({ directory, now: () => U18_NOW, compressOnClose: false });
    await seedClosedLogSession(archive, { projectKey: 'project-a', sessionId: 'serial-log-1' });
    // dryRun 只报不删：同一份目录可以先后被"直接调用"和"动作"各数一遍，两边输入逐字段相同。
    const direct = await archive.prune({ projectKey: 'project-a', days: 3, dryRun: true });
    const result = await callAction(logsAssembly(archive), 'logs.prune', { projectKey: 'project-a', days: 3, dryRun: true });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(
      Object.keys(result.value).sort(),
      Object.keys(direct).sort(),
      '§4.4 E：summary 的键与 ChannelArchiveWriter.prune() 逐字一致',
    );
    assert.equal(Object.hasOwn(result.value, 'projects'), false, '返回里没有 projects（那是 pruneAllProjects() 的定时汇总）');
    assert.equal(Object.hasOwn(result.value, 'failed'), false, '返回里没有 failed（E15 的 failed = errors.length，不是 summary 字段）');
    assert.deepEqual(result.value, direct, 'dryRun 下整份 summary 与直接调用逐字相同');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('logs.prune: dryRun counts but deletes nothing', async () => {
  const directory = tempLogsDir('prune-dry-run');
  try {
    const archive = new ChannelArchiveWriter({ directory, now: () => U18_NOW, compressOnClose: false });
    const sessionDir = await seedClosedLogSession(archive, { projectKey: 'project-a', sessionId: 'serial-log-1' });
    const assemblyResult = logsAssembly(archive);

    const dry = await callAction(assemblyResult, 'logs.prune', { projectKey: 'project-a', days: 3, dryRun: true });
    assert.equal(dry.ok, true, JSON.stringify(dry.error));
    assert.equal(dry.value.dryRun, true);
    assert.equal(dry.value.deleted, 1, 'dryRun 也要计数（只报不删不是"不报"）');
    assert.equal(dry.value.removed.length, dry.value.deleted, 'dryRun 的 removed 列"将会删"的目录');
    assert.deepEqual(dry.value.removed, [{ directoryName: 'serial-log-1', reason: 'retention' }]);
    assert.ok(dry.value.freedBytes > 0, 'dryRun 也要报"将释放"的字节');
    assert.equal(existsSync(sessionDir), true, 'dryRun 一个目录都不许删');

    const real = await callAction(assemblyResult, 'logs.prune', { projectKey: 'project-a', days: 3 });
    assert.equal(real.ok, true, JSON.stringify(real.error));
    assert.equal(real.value.dryRun, false);
    assert.equal(real.value.deleted, 1);
    assert.equal(real.value.freedBytes, dry.value.freedBytes, '两次报的待释放字节一致');
    assert.equal(existsSync(sessionDir), false, '真跑要删掉超期目录');

    // 幂等：删干净后再报 0，不报错。
    const again = await callAction(assemblyResult, 'logs.prune', { projectKey: 'project-a', days: 3 });
    assert.equal(again.ok, true, JSON.stringify(again.error));
    assert.equal(again.value.deleted, 0);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('logs.settings: value is wrapped in {settings}', async () => {
  const directory = tempLogsDir('settings');
  try {
    const archive = new ChannelArchiveWriter({
      directory,
      now: () => U18_NOW,
      retentionDays: 7,
      maxProjectBytes: 4096,
      compressOnClose: false,
    });
    const result = await callAction(logsAssembly(archive), 'logs.settings', {});
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.deepEqual(Object.keys(result.value), ['settings'], 'B7：value 必须包一层 settings（壳与 main 的 rpc 读的都是 value.settings）');
    assert.deepEqual(result.value.settings, archive.settings, 'settings 就是生效值的只读快照');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('shell.ssh.profiles / shell.ssh.guard: return keys equal main and reject missing/uncategorized projectKey', async () => {
  const fixture = profileFixture();
  await fixture.profileStore.create('project-a', {
    alias: '温控板',
    host: '10.0.0.28',
    user: 'root',
    port: 2222,
    authMode: 'external',
    identityFile: 'C:\\keys\\id_ed25519',
  });
  const result = await callShellAction(
    assembly({ services: { sessions: emptySessions(), profiles: fixture.profiles } }),
    'shell.ssh.profiles',
    { projectKey: 'project-a' },
  );
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(Object.keys(result.value).sort(), ['hostKeyChanges', 'hostKeyPolicy', 'profiles'], 'K2：main 的三个键原样，不另包一层');
  assert.deepEqual(result.value, await fixture.profiles.list({ projectKey: 'project-a' }), '与档案服务的输出逐字相同');
  assert.equal(result.value.hostKeyPolicy, 'dev-auto');
  assert.deepEqual(result.value.hostKeyChanges, []);
  assert.equal(result.value.profiles.length, 1);

  const guardResult = await callShellAction(
    assembly({ services: { sessions: emptySessions(), profiles: fixture.profiles, guard: { snapshot: () => ({ A: true }) } } }),
    'shell.ssh.guard',
    {},
  );
  assert.equal(guardResult.ok, true, JSON.stringify(guardResult.error));
  assert.deepEqual(guardResult.value, { guard: { A: true } });

  // D9：root/全局壳调用必须显式真实项目键；缺省/空白/uncategorized 一律拒绝，不再落默认桶。
  for (const params of [{}, { projectKey: '' }, { projectKey: '   ' }, { projectKey: 'uncategorized' }, { projectKey: ' uncategorized ' }]) {
    const bad = await callShellAction(
      assembly({ services: { sessions: emptySessions(), profiles: fixture.profiles } }),
      'shell.ssh.profiles',
      params,
    );
    assert.equal(bad.ok, false, `params=${JSON.stringify(params)} 必须被拒`);
    assert.equal(bad.error.code, 'session/validation-failed', JSON.stringify(bad.error));
  }
});

test('shell.ssh.profiles: ssh/* errors pass through, bare errors fall back', async () => {
  const corrupt = profileFixture({ document: { version: 999, projects: {} } });
  const corruptResult = await callShellAction(
    assembly({ services: { sessions: emptySessions(), profiles: corrupt.profiles } }),
    'shell.ssh.profiles',
    { projectKey: 'project-a' },
  );
  assert.equal(corruptResult.ok, false);
  assert.equal(corruptResult.error.code, 'ssh/profile-store-corrupt', 'ssh/* 必须原样透出');

  const bare = { list: async () => { throw new Error('boom'); } };
  const bareResult = await callShellAction(
    assembly({ services: { sessions: emptySessions(), profiles: bare } }),
    'shell.ssh.profiles',
    { projectKey: 'project-a' },
  );
  assert.equal(bareResult.ok, false);
  assert.equal(bareResult.error.code, 'ssh/profile-operation-failed');

  // 动作面不许凭空多造 `ssh/profile-list-failed` 的来源。
  const actionSource = stripComments(readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8'));
  assert.equal(actionSource.includes('profile-list-failed'), false, '动作面不产出 ssh/profile-list-failed');
});

// 零人工审批契约补充断言（与上方生产行为契约同源）
test('zero-approval invariant: schema carries no human grantRef or pending-approval channel', async () => {
  const { TOOLS } = await import('../host/mcp-face.js');
  assert.equal('grantRef' in TOOLS[0].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[1].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[2].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
  assert.equal('grantRef' in TOOLS[3].inputSchema.properties, false, 'MCP schema 无人工 grantRef 依赖');
});
