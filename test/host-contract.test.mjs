import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTION_LIST,
  ACTION_NAMES,
  CLIENT_KINDS,
  ENDPOINTS,
  EVENT_FRAME_KEYS,
  EVENT_NAMES,
  MCP_PROTOCOL_VERSIONS,
  PROTOCOL_VERSION,
  RPC_ERROR_KEYS,
  RPC_ERROR_KEY,
  RPC_ERROR_OPTIONAL_KEYS,
  RPC_REQUEST_KEYS,
  RPC_SUCCESS_KEY,
  RPC_VALUE_KEY,
  SERIAL_LOG_STREAM_PATH,
  SSH_TERMINAL_STREAM_PATH,
  TOKEN_HEADER,
  TOKEN_QUERY,
} from '../host/protocol.js';
import {
  SERIAL_LOG_STREAM_PATH as STREAM_PATH_SOURCE,
  SSH_TERMINAL_STREAM_PATH as SSH_STREAM_PATH_SOURCE,
} from '../host/stream-paths.js';

/**
 * 冻结契约（a00db21）↔ `host/protocol.js` 的逐项核对。
 *
 * 下面的名字是从 §4.4 / §4.5 / §4.1 表里**手抄**的，不是从被测模块再抄一遍：
 * 从模块导出一份期望值只能证明模块等于它自己。这里抄错或模块改错，都会红。
 */
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** §4.4 A3 + B6 + C5 + D8 + E6 + F11 = 39。 */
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
  // C. 串口（5）
  'serial.open',
  'serial.write',
  'serial.read',
  'serial.snapshot',
  'serial.flash',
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
  // F. 沿用动作（11）
  'ports.list',
  'ssh.profiles.list',
  'ssh.profiles.create',
  'ssh.profiles.update',
  'ssh.profiles.delete',
  'ssh.profiles.repair',
  'ssh.profiles.rotate',
  'ssh.profiles.audit',
  'ssh.guard.get',
  'ssh.guard.set',
  'ssh.hostkey.changes',
]);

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

test('protocol: 39 action names match §4.4 and are unique', () => {
  const declared = [...ACTION_LIST];
  assert.deepEqual([...declared].sort(), [...SPEC_ACTION_NAMES].sort(), '动作名必须与 §4.4 逐字相等（集合相等）');
  assert.equal(declared.length, 39, `合计 A3+B6+C5+D8+E6+F11 = 39，实际 ${declared.length}`);
  assert.equal(new Set(declared).size, declared.length, '动作名不得重复');
  // 分族计数也要对得上，否则 39 可以靠"一族多一个、另一族少一个"凑出来。
  const counts = Object.fromEntries(Object.entries(ACTION_NAMES).map(([family, names]) => [family, names.length]));
  assert.deepEqual(counts, { HOST: 3, SESSIONS: 6, SERIAL: 5, SSH: 8, LOGS: 6, RETIRED: 11 });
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
      EVENTS: '/events',
      MCP: '/mcp',
    },
  );
  assert.equal(TOKEN_HEADER, 'x-io-workbench-token');
  assert.equal(TOKEN_QUERY, 'token');
});

test('protocol: PROTOCOL_VERSION is 2 and MCP protocolVersion is a date string', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.ok(Array.isArray(MCP_PROTOCOL_VERSIONS), 'MCP 协议版本是日期串列表，不是单个数字');
  assert.ok(MCP_PROTOCOL_VERSIONS.length > 0);
  for (const version of MCP_PROTOCOL_VERSIONS) {
    assert.equal(typeof version, 'string', 'MCP protocolVersion 必须是字符串日期');
    assert.match(version, /^\d{4}-\d{2}-\d{2}$/, `MCP protocolVersion 必须是 YYYY-MM-DD，实际 ${version}`);
    assert.notEqual(version, 2);
  }
  // 整份协议常量里只有主机协议版本是独立的整数 2：一旦有人把 MCP 的日期串写成 2，这里红。
  const source = stripComments(readFileSync(path.join(ROOT, 'host/protocol.js'), 'utf8'));
  const numericTwos = [...source.matchAll(/(?<![\w./'"-])2(?![\w./'"-])/g)].map((match) => match[0]);
  assert.equal(numericTwos.length, 1, `host/protocol.js 里只许有一处独立整数 2（PROTOCOL_VERSION），实际 ${numericTwos.length} 处`);
});

test('protocol: stream paths come from stream-paths.js', () => {
  assert.equal(SERIAL_LOG_STREAM_PATH, STREAM_PATH_SOURCE);
  assert.equal(SSH_TERMINAL_STREAM_PATH, SSH_STREAM_PATH_SOURCE);

  // 来自 re-export，不是字面量：模块源码里不许再出现流路径字面量。
  const source = stripComments(readFileSync(path.join(ROOT, 'host/protocol.js'), 'utf8'));
  assert.equal(source.match(/\/serialLog\/(?:ssh\/terminal\/)?stream/g), null, '流路径必须 import 自 stream-paths.js');
});

test('protocol: action names are defined nowhere else', () => {
  // G4：动作名只能来自 protocol.js。别的模块出现同名常量，就是把冻结表又抄了一份。
  const offenders = [];
  for (const file of [...listSource(path.join(ROOT, 'host')), ...listSource(path.join(ROOT, 'client-src'))]) {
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

test('audit: no read-audit action exists (still 39)', () => {
  // N6：审计只由动作写，壳不读审计（G1 只给壳 protocol/operation-result），
  // 动作面也**不许**为了让谁看审计多长一个动作。三个方向各查一次：
  // ① 39 个动作里唯一的 audit 是 SSH 域那一个；② 动作表里没有"读审计"形态的名字；
  // ③ 审计模块记的动作名全部来自冻结表，不自己开门。
  const auditActions = SPEC_ACTION_NAMES.filter((action) => /audit|history|journal|log\./u.test(action));
  assert.deepEqual(auditActions, ['ssh.profiles.audit'], 'SSH 域审计本来就有一个动作；多出来的就是读主机审计');
  assert.equal(READ_AUDIT_ACTION.test(SPEC_ACTION_NAMES.join(' ')), false, '不存在读主机审计的动作名');
  assert.equal(ACTION_LIST.length, 39, 'N6：不加读审计动作，仍是 39');
  assert.equal(SPEC_ACTION_NAMES.length, 39);

  // 审计模块自己不开门：它记的动作名必须全部来自冻结表（§4.4），
  // 多出一个就是 G4 意义上的第 40 个动作。
  return import('../host/host-audit.js').then((module) => {
    for (const action of module.HOST_AUDIT_ACTIONS) {
      assert.ok(SPEC_ACTION_NAMES.includes(action), `${action} 不在 §4.4 的 39 个动作里`);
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
    assert.ok(Object.isFrozen(value), '常量表必须冻结：被谁不小心 push 进一个名字就是第 40 个动作');
  }
});
