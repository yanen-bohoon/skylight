import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as face from '../host/mcp-face.js';
import * as protocol from '../host/protocol.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { failure } from '../host/operation-result.js';

/**
 * MCP 面（契约 §4.7、§9.1 第 8 条、§9.3「MCP 面不变」）的唯一一份定义。
 *
 * 这里只认 `host/mcp-face.js` 导出的表与两个纯函数：工具面不认识会话，也不需要
 * 任何服务；代理与主机都把同一份表交出去。
 */

const TOOL_NAMES = [
  'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
  'ssh_open', 'ssh_exec', 'ssh_close',
];

const TOOL_ACTIONS = {
  serial_status: protocol.ACTION_NAMES.HOST[0], // host.status
  serial_list: protocol.ACTION_NAMES.SESSIONS[0], // sessions.list
  serial_open: protocol.ACTION_NAMES.SERIAL[0], // serial.open
  serial_write: protocol.ACTION_NAMES.SERIAL[1], // serial.write
  serial_read: protocol.ACTION_NAMES.SERIAL[2], // serial.read
  serial_close: protocol.ACTION_NAMES.SESSIONS[4], // sessions.close
  ssh_open: protocol.ACTION_NAMES.SSH[0], // ssh.open
  ssh_exec: protocol.ACTION_NAMES.SSH[2], // ssh.exec
  ssh_close: protocol.ACTION_NAMES.SESSIONS[4], // sessions.close
};

/** §4.7 表 1–9 的参数名顺序，逐字冻结。 */
const TOOL_PARAMETERS = {
  serial_status: [],
  serial_list: [],
  serial_open: ['port', 'baudRate', 'dataBits', 'stopBits', 'parity', 'name'],
  serial_write: ['sessionId', 'text'],
  serial_read: ['sessionId', 'cursor', 'maxBytes', 'waitMs'],
  serial_close: ['sessionId'],
  ssh_open: ['host', 'port', 'username', 'keyPath', 'name'],
  ssh_exec: ['sessionId', 'command', 'timeoutMs'],
  ssh_close: ['sessionId'],
};

const REQUIRED = {
  serial_status: [],
  serial_list: [],
  serial_open: ['port', 'baudRate'],
  serial_write: ['sessionId', 'text'],
  serial_read: ['sessionId'],
  serial_close: ['sessionId'],
  ssh_open: ['host', 'username'],
  ssh_exec: ['sessionId', 'command'],
  ssh_close: ['sessionId'],
};

const byName = () => new Map(face.TOOLS.map((tool) => [tool.name, tool]));

test('tools: exactly 9 names in v0 order', () => {
  assert.equal(face.TOOLS.length, 9);
  assert.deepEqual(face.TOOLS.map((tool) => tool.name), TOOL_NAMES);
  assert.deepEqual([...face.TOOL_NAMES], TOOL_NAMES);
  assert.ok(Object.isFrozen(face.TOOLS));
  for (const tool of face.TOOLS) assert.equal(tool.inputSchema.type, 'object');
});

test('tools: required arrays and enums are byte-identical to §4.7', () => {
  const tools = byName();
  for (const name of TOOL_NAMES) {
    const tool = tools.get(name);
    assert.deepEqual(tool.inputSchema.required, REQUIRED[name], `${name} required`);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), TOOL_PARAMETERS[name], `${name} properties`);
    for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
      assert.equal(typeof property.type, 'string', `${name}.${key} must declare a type`);
    }
  }
  const serial = tools.get('serial_open').inputSchema.properties;
  assert.deepEqual(serial.dataBits.enum, [5, 6, 7, 8]);
  assert.deepEqual(serial.stopBits.enum, [1, 2]);
  assert.deepEqual(serial.parity.enum, ['none', 'even', 'odd', 'mark', 'space']);
  // 其余字段一个枚举都不许多：枚举只在这三处出现。
  const enums = [];
  for (const tool of face.TOOLS) {
    for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
      if (Object.hasOwn(property, 'enum')) enums.push(`${tool.name}.${key}`);
    }
  }
  assert.deepEqual(enums, ['serial_open.dataBits', 'serial_open.stopBits', 'serial_open.parity']);
});

test('tools: serial_open and ssh_open expose an optional name, nothing else added', () => {
  const tools = byName();
  for (const name of ['serial_open', 'ssh_open']) {
    const tool = tools.get(name);
    assert.ok(Object.hasOwn(tool.inputSchema.properties, 'name'), `${name} must declare name`);
    assert.equal(tool.inputSchema.properties.name.type, 'string');
    assert.ok(!tool.inputSchema.required.includes('name'), `${name}.name must stay optional`);
    // 契约 JSON 里不许出现「新增」之外的任何键（additionalProperties:false 之类都没有）。
    assert.equal(tool.inputSchema.additionalProperties, undefined);
  }
  // 其余 7 个工具一个字段都不许多。
  for (const name of TOOL_NAMES) {
    if (name === 'serial_open' || name === 'ssh_open') continue;
    assert.ok(!Object.hasOwn(tools.get(name).inputSchema.properties, 'name'), `${name} must not take name`);
  }
});

test('tools: v0 limitation text is gone from every description', () => {
  const banned = [
    /v0 limitation/i,
    /cli\/invalid-action/,
    /no ssh-exec action yet/i,
    /8-N-1/,
    /never starts the desktop/i,
    /not yet/i,
    /cannot (?:return|run)/i,
    /known limitation/i,
  ];
  for (const tool of face.TOOLS) {
    for (const pattern of banned) {
      assert.doesNotMatch(tool.description, pattern, `${tool.name} still carries v0 limitation text ${pattern}`);
    }
    const properties = Object.values(tool.inputSchema.properties);
    for (const property of properties) {
      for (const pattern of banned) assert.doesNotMatch(property.description ?? '', pattern, `${tool.name} property`);
    }
    assert.match(tool.description, /Example/, `${tool.name} must keep its usage example`);
  }
  // v2 的口径要写出来：serial_open 的 warnings 恒空、参数真正生效。
  const tools = byName();
  assert.match(tools.get('serial_open').description, /warnings/);
  assert.match(tools.get('serial_open').description, /name/);
  assert.match(tools.get('ssh_open').description, /name/);
  assert.match(tools.get('ssh_exec').description, /stdout/);
  assert.match(tools.get('ssh_exec').description, /stderr/);
});

test('map: each tool maps to the frozen host action', () => {
  const expected = {
    serial_status: 'host.status',
    serial_list: 'sessions.list',
    serial_open: 'serial.open',
    serial_write: 'serial.write',
    serial_read: 'serial.read',
    serial_close: 'sessions.close',
    ssh_open: 'ssh.open',
    ssh_exec: 'ssh.exec',
    ssh_close: 'sessions.close',
  };
  assert.deepEqual({ ...face.TOOL_ACTIONS }, expected);
  assert.deepEqual({ ...TOOL_ACTIONS }, expected);
  assert.deepEqual(Object.keys(face.TOOL_ACTIONS), TOOL_NAMES);
  // G4：每个动作名都来自 host/protocol.js 的常量表，这里不存在第二份字面量。
  for (const [name, action] of Object.entries(face.TOOL_ACTIONS)) {
    assert.ok(protocol.ACTION_LIST.includes(action), `${name} → ${action} is not a frozen action`);
  }
});

test('errors: host/start-failed and host/start-timeout become host-launch-failed, host/unauthorized becomes host-unauthorized, others pass through', () => {
  assert.equal(face.mcpErrorCode('host/start-failed'), 'host-launch-failed');
  assert.equal(face.mcpErrorCode('host/start-timeout'), 'host-launch-failed');
  assert.equal(face.mcpErrorCode('host/unauthorized'), 'host-unauthorized');
  for (const code of [
    'host/not-running',
    'host/shutting-down',
    'session/not-found',
    'session/validation-failed',
    'session/scope-required',
    'ssh/auth-failed',
    'serial/timeout',
    'device/busy',
    'logs/read-failed',
    'tool/invalid-arguments',
  ]) {
    assert.equal(face.mcpErrorCode(code), code, `${code} must pass through`);
  }
  assert.equal(face.mcpErrorCode(undefined), undefined);
  // details 原样带过去，只在码被换掉时一并换。
  const mapped = face.mcpError({ code: 'host/start-timeout', message: 'timed out', details: { reason: 'timeout' } });
  assert.deepEqual(mapped, { code: 'host-launch-failed', message: 'timed out', details: { reason: 'timeout' } });
  assert.deepEqual(face.mcpError({ code: 'session/not-found', message: 'gone' }), { code: 'session/not-found', message: 'gone' });
});

test('errors: host/start-failed never appears in an MCP result and host-launch-failed never appears in an /rpc body', () => {
  const hostCodes = ['host/start-failed', 'host/start-timeout', 'host/unauthorized', 'host/not-running', 'ssh/auth-failed'];
  for (const code of hostCodes) {
    const body = face.mcpResult({ ok: false, error: { code, message: 'x' } });
    assert.equal(body.isError, true, code);
    const payload = JSON.parse(body.content[0].text);
    assert.doesNotMatch(payload.error.code, /^host\/start-failed$|^host\/start-timeout$/);
  }
  // 两个方向各一段：MCP 结果里没有主机面的拉起着码，/rpc 请求与错误体里没有 MCP 面的码。
  const rpc = face.rpcRequest('serial_open', { port: 'COM3', baudRate: 115200 });
  assert.equal(rpc.action, 'serial.open');
  assert.doesNotMatch(JSON.stringify(rpc), /host-launch-failed/);
  const rpcError = face.rpcError({ ok: false, error: { code: 'host/start-failed', message: 'exit 3' } });
  assert.equal(rpcError.code, 'host/start-failed');
  assert.doesNotMatch(JSON.stringify(rpcError), /host-launch-failed/);
});

test('tools: exactly 9, serial.flash is not among them', () => {
  // U7 不批 + R8 + §5 不做清单：MCP 面**永不开第 10 个工具**。烧录的消费方是 CLI
  // （`serial-cli flash` → `serial.flash`）与壳（只读状态），不是任何 agent。
  assert.equal(face.TOOLS.length, 9, 'MCP 面冻结在 9 个工具，第 10 个就是违约');
  assert.equal(face.TOOL_NAMES.length, 9);
  assert.deepEqual([...face.TOOL_NAMES], TOOL_NAMES, '9 个名字仍是 v0 那一份，顺序不变');

  // ① 名字层面：没有任何烧录/刷写形态的工具名。
  const flashing = /flash|firmware|esptool|burn/i;
  assert.deepEqual(face.TOOL_NAMES.filter((name) => flashing.test(name)), [], 'MCP 面不许出现烧录工具名');
  assert.deepEqual(face.TOOLS.map((tool) => tool.name).filter((name) => flashing.test(name)), []);

  // ② 动作层面：9 个工具映射到的动作里没有 `serial.flash`（拿冻结表的真名字比，不写字面量）。
  const flashAction = protocol.ACTION_NAMES.SERIAL[4];
  assert.deepEqual(
    Object.values(face.TOOL_ACTIONS).filter((action) => action === flashAction),
    [],
    'serial.flash 只能由动作面/CLI 消费，MCP 面永远映射不到它',
  );
  assert.deepEqual({ ...face.TOOL_ACTIONS }, TOOL_ACTIONS);

  // ③ 参数层面：没有任何工具把烧录字段搬进自己的 inputSchema。
  const flashFieldNames = ['action', 'portPath', 'firmwarePath', 'offset', 'expectedChip'];
  for (const tool of face.TOOLS) {
    for (const field of flashFieldNames) {
      assert.ok(!Object.hasOwn(tool.inputSchema.properties, field), `${tool.name} 不许带烧录字段 ${field}`);
    }
  }
});

test('serial_open: warnings is present and always empty', () => {
  const opened = face.mcpResult({ ok: true, value: { sessionId: 'serial-1', sessionType: 'serial', path: 'COM7', warnings: ['x'] } });
  const payload = JSON.parse(opened.content[0].text);
  assert.equal(opened.isError, undefined);
  assert.deepEqual(payload, { ok: true, sessionId: 'serial-1', sessionType: 'serial', path: 'COM7', warnings: [] });

  const plain = JSON.parse(face.mcpResult({ ok: true, value: { sessionId: 'serial-2' } }, 'serial_open').content[0].text);
  assert.deepEqual(plain.warnings, []);
  // 只有 serial_open 有这个字段。
  const listed = JSON.parse(face.mcpResult({ ok: true, value: { sessions: [] } }, 'serial_list').content[0].text);
  assert.ok(!Object.hasOwn(listed, 'warnings'));
});

test('init: serverInfo.version is 0.2.0 and protocolVersion stays a date string', () => {
  assert.equal(face.SERVER_INFO.version, '0.2.0');
  assert.equal(face.SERVER_INFO.name, 'dsh-pane-serial');
  assert.deepEqual(face.initializeResult({ protocolVersion: '2024-11-05' }).protocolVersion, '2024-11-05');
  assert.deepEqual(face.initializeResult({ protocolVersion: '1999-01-01' }).protocolVersion, '2025-06-18');
  const init = face.initializeResult();
  assert.equal(init.serverInfo.version, '0.2.0');
  assert.match(init.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(typeof protocol.PROTOCOL_VERSION, 'number');
  assert.deepEqual([...face.PROTOCOL_VERSIONS], [...protocol.MCP_PROTOCOL_VERSIONS]);
  assert.deepEqual(init.capabilities, { tools: { listChanged: false } });
});

/* ─────────────────────────── 主机 `POST /mcp`（U21） ─────────────────────────── */

/** 43 字符 base64url 的假 root token（与 `app/announce.mjs` 生成的一致）。 */
const HTTP_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 23 + 7) & 0xff)).toString('base64url');

/** 空会话服务：`serial_status` / `sessions.list` 不需要真设备。 */
const emptySessions = () => ({ listSessions: () => [], getSession: () => null, getState: () => null, getStats: () => null });

/** 真 HTTP 的 `/mcp`：注册表与分派器按生产形状装配，只有服务是空桩。
 *  返回 `{ url, dispatcher }`——U21 N1 的对照用例需要拿同一个分派器直接出参照载荷。 */
async function startMcpHost(t) {
  const clients = new ClientRegistry({ rootToken: HTTP_ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: emptySessions() } });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  t.after(() => host.close());
  return { url: `http://127.0.0.1:${port}${protocol.ENDPOINTS.MCP}`, dispatcher };
}

/** 一次 `/mcp` 调用；`NO_TOKEN` 表示故意不带令牌（`undefined` 会触发默认参数）。 */
const NO_TOKEN = Symbol('no token');
function postMcp(url, message, token = HTTP_ROOT_TOKEN) {
  const suffix = token === NO_TOKEN ? '' : `?${protocol.TOKEN_QUERY}=${encodeURIComponent(token)}`;
  return fetch(`${url}${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof message === 'string' ? message : JSON.stringify(message),
  });
}

test('http: /mcp answers tools/list identically to the proxy', async (t) => {
  const { url } = await startMcpHost(t);
  const response = await postMcp(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 1);
  // stdio 代理把 `face.TOOLS` 原样交出去；HTTP 这一份必须与它逐字相等（名字、必填、枚举一个不差）。
  assert.deepEqual(body.result.tools, face.TOOLS);
  assert.deepEqual(body.result.tools.map((tool) => tool.name), [...face.TOOL_NAMES]);
  assert.ok(!body.result.tools.some((tool) => tool.name === 'serial.flash'), 'serial.flash 不是 MCP 工具');
});

test('http: /mcp without a token answers host/unauthorized with HTTP 401, and so does a wrong token', async (t) => {
  const { url } = await startMcpHost(t);
  for (const token of [NO_TOKEN, 'x'.repeat(43)]) {
    const response = await postMcp(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, token);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, 'host/unauthorized');
    assert.ok(!JSON.stringify(body).includes(HTTP_ROOT_TOKEN), '令牌绝不出现在错误里');
  }
});

test('http: tools/call returns the same JSON-RPC error codes as stdio', async (t) => {
  const { url } = await startMcpHost(t);

  // ① 协议错误：未知工具在 stdio 与 HTTP 都是 -32602（工具名不落适配层）。
  const unknownTool = await (await postMcp(url, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'serial_flash', arguments: {} },
  })).json();
  assert.equal(unknownTool.error.code, -32602);

  // ② 工具参数错：两条路径都由工具层（mcp-face.argumentProblem）出 `tool/invalid-arguments`，载荷逐字相等。
  const args = { sessionId: 'serial-1' };
  const tool = face.TOOLS.find((entry) => entry.name === 'serial_write');
  const problem = face.argumentProblem(tool.inputSchema, args);
  const stdio = face.mcpResult(failure('tool/invalid-arguments', `${tool.name}: ${problem}`), tool.name);
  const http = await (await postMcp(url, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'serial_write', arguments: args },
  })).json();
  assert.equal(http.result.isError, true);
  assert.deepEqual(JSON.parse(http.result.content[0].text), JSON.parse(stdio.content[0].text));
  assert.equal(JSON.parse(http.result.content[0].text).error.code, 'tool/invalid-arguments');

  // ③ 未知方法同 stdio：-32601（通知类方法不在此列，它们被静默吸收）。
  const unknownMethod = await (await postMcp(url, {
    jsonrpc: '2.0', id: 4, method: 'resources/list',
  })).json();
  assert.equal(unknownMethod.error.code, -32601);
});

test('http: tools/call runs through the host action dispatcher', async (t) => {
  const { url } = await startMcpHost(t);
  const response = await postMcp(url, {
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'serial_status', arguments: {} },
  });
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.ok, true, 'serial_status 走的是 host.status 动作，不是 /mcp 自己的实现');
  assert.deepEqual(payload.sessions, []);
  assert.equal(payload.host.protocol, protocol.PROTOCOL_VERSION);
  assert.equal(body.result.isError, undefined);
});

test('http: initialize answers with the mcp-face initializeResult', async (t) => {
  const { url } = await startMcpHost(t);
  const requested = '2024-11-05';
  const body = await (await postMcp(url, {
    jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: requested },
  })).json();
  assert.deepEqual(body.result, face.initializeResult({ protocolVersion: requested }));
  assert.equal(body.result.serverInfo.version, '0.2.0');
});

// U21 N1：主机域错误必须有常驻用例——`/mcp` 的载荷与 `face.mcpResult(dispatcher 结果)`
// 逐字相等，缺口才不会随重构漂移。`serial_write` 打不存在的会话是最低成本的主机域失败。
test('http: a host-domain error through /mcp is byte-identical to face.mcpResult of the dispatcher result', async (t) => {
  const { url, dispatcher } = await startMcpHost(t);
  const args = { sessionId: 'serial-404', text: 'ping' };
  // 同一个分派器先走一遍参照路径：这就是 stdio 面将会拿到的载荷。
  const dispatchResult = await dispatcher.dispatch(
    { ...face.rpcRequest('serial_write', args), client: { kind: 'mcp' } },
    { token: HTTP_ROOT_TOKEN },
  );
  assert.equal(dispatchResult.ok, false, '空会话服务下 serial_write 必然失败，先自证参照物是失败结果');
  const stdio = face.mcpResult(dispatchResult, 'serial_write');

  const body = await (await postMcp(url, {
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'serial_write', arguments: args },
  })).json();
  assert.equal(body.result.isError, true, '主机域错误也是 isError:true，不是 JSON-RPC error');
  assert.equal(body.result.content[0].text, stdio.content[0].text, '/mcp 与 stdio 参照载荷逐字相等');
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, dispatchResult.error.code, 'error.code 来自动作层，与分派器同源');
  assert.equal(typeof payload.error.code, 'string');
  assert.ok(payload.error.code.startsWith('session/'), `主机域错误码应在 session/ 域，实得 ${payload.error.code}`);
});
