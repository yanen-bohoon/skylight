import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { actionHarness } from './action-harness.mjs';
import { createDeviceService } from '../host/device-service.js';
import { createHostServer } from '../host/host-server.js';
import { ClientRegistry } from '../host/client-registry.js';
import { ENDPOINTS, TOKEN_HEADER, ACTION_LIST } from '../host/protocol.js';
import { TOOLS } from '../host/mcp-face.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import { INTERNAL_ACTION_LIST, INTERNAL_ACTION_NAMES } from '../host/device-actions.js';
import { DEVICE_READ_ACTION_LIST } from '../host/device-read-actions.js';
import { HOST_AUDIT_FILENAME, HostAuditLog } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';

/**
 * 阶段 4（item 104）4A：设备读取只向壳入口开放。
 *
 * 覆盖：能力声明的入口/授权词汇；`/rpc` 的壳专用分派口（root+shell 可读，项目 token /
 * root+cli / mcp 一律拒绝）；MCP 面没有新工具；读审计落盘（谁/项目/设备/时间）；
 * 公开 30 动作与内部 runs.* 入口不受影响。
 */

const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 23 + 7) & 0xff)).toString('base64url');

function makeDevices() {
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-1',
    alias: 'NUCLEO',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  devices.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-A',
    kind: 'serial',
    locator: 'COM3',
    generation: 1,
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-A' }, { kind: 'session-port', value: 'COM3' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });
  return devices;
}

function rpcOf(base, token) {
  return (body) => fetch(`${base}${ENDPOINTS.RPC}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
  });
}

/* ─────────────────────────── 能力声明 ─────────────────────────── */

test('4A: devices.list/state 以 shell-only 能力声明注册，不属于公开 30 动作', () => {
  assert.equal(ACTION_LIST.length, 30, '公开动作仍是 30 个');
  assert.deepEqual(INTERNAL_ACTION_LIST, [
    'devices.list',
    'devices.state',
    'runs.create',
    'runs.evidence',
  ], '内部动作名仍是同一份词汇表');

  const writable = DRIVER_REGISTRY.capabilities.filter((capability) => (
    capability.name === 'devices.list' || capability.name === 'devices.state'
  ));
  assert.equal(writable.length, 2, '两个能力都由驱动清单声明');
  for (const capability of writable) {
    assert.equal(capability.action, null, '没有公开动作（不占 §4.4 的 30 个）');
    assert.deepEqual([...capability.entries], ['shell'], '只有壳入口');
    assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true }, '用已验证的壳身份能力授权');
    assert.equal(capability.mcp, null, '不新增 MCP 工具');
    assert.equal(capability.front, null);
  }
  // 与 device-actions 的 1A 参数表同引用：同一动作只有一份校验。
  for (const name of DEVICE_READ_ACTION_LIST) {
    const capability = DRIVER_REGISTRY.getCapability(name);
    assert.equal(typeof capability.handler, 'function');
    assert.equal(typeof capability.params.checks, 'object');
  }
  assert.deepEqual(DRIVER_REGISTRY.mcpMapping(), [], '能力声明没有新增 MCP 映射');
  assert.deepEqual(TOOLS.map((tool) => tool.name).filter((name) => name.includes('device')), [], '17 个工具里没有设备工具');
  assert.equal(TOOLS.length, 17);
});

/* ─────────────────────────── 入口与权限 ─────────────────────────── */

test('4A: /rpc 壳入口可读；MCP/CLI/项目令牌与未知动作都被拒', async () => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const cliToken = clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const mcpToken = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const devices = makeDevices();
  const sessions = { listSessions: () => [] };
  const { dispatcher } = actionHarness({ clients, services: { devices, sessions } });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const base = `http://127.0.0.1:${port}`;
  try {
    // 壳（root + kind=shell）可读设备投影。
    const shellList = await rpcOf(base, ROOT_TOKEN)({
      action: 'devices.list', params: {}, client: { kind: 'shell' },
    });
    assert.equal(shellList.status, 200);
    const listed = await shellList.json();
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.value.devices.map((device) => device.deviceId), ['board-1']);

    const shellState = await rpcOf(base, ROOT_TOKEN)({
      action: 'devices.state', params: { deviceId: 'board-1' }, client: { kind: 'shell' },
    });
    assert.equal(shellState.status, 200);
    assert.equal((await shellState.json()).value.binding, 'candidate');

    // 项目令牌（cli/mcp）不是壳身份：cli 直接 401；mcp 先被既有的显式项目提示收紧
    // 拦成 400 session/scope-required（同样读不到设备投影，没有新增授权面）。
    const cliDenied = await rpcOf(base, cliToken)({
      action: 'devices.list', params: {}, client: { kind: 'cli' },
    });
    assert.equal(cliDenied.status, 401, '项目 cli 令牌不能读设备投影');
    assert.equal((await cliDenied.json()).error.code, 'host/unauthorized');

    const mcpDenied = await rpcOf(base, mcpToken)({
      action: 'devices.list', params: {}, client: { kind: 'mcp' },
    });
    assert.equal(mcpDenied.status, 400);
    assert.equal((await mcpDenied.json()).error.code, 'session/scope-required');

    // root token 也不能把 cli 声明变成壳入口；mcp 仍走同一条显式项目收紧。
    const rootCli = await rpcOf(base, ROOT_TOKEN)({
      action: 'devices.list', params: {}, client: { kind: 'cli' },
    });
    assert.equal(rootCli.status, 401);
    assert.equal((await rootCli.json()).error.code, 'host/unauthorized');
    const rootMcp = await rpcOf(base, ROOT_TOKEN)({
      action: 'devices.list', params: {}, client: { kind: 'mcp' },
    });
    assert.equal(rootMcp.status, 400);
    assert.equal((await rootMcp.json()).error.code, 'session/scope-required');

    // 公开动作面不变：sessions.list 仍按 30 动作分派。
    const sessions = await rpcOf(base, ROOT_TOKEN)({
      action: 'sessions.list', params: {}, client: { kind: 'shell' },
    });
    assert.equal(sessions.status, 200);
    assert.equal((await sessions.json()).ok, true);

    // 未知动作仍是主机侧问题，不是参数错。
    const unknown = await rpcOf(base, ROOT_TOKEN)({
      action: 'devices.teleport', params: {}, client: { kind: 'shell' },
    });
    assert.equal(unknown.status, 500);
    assert.equal((await unknown.json()).error.code, 'host/internal');
  } finally {
    await host.close();
  }
});

test('4A: MCP 面没有设备工具，tools/call 回未知工具（不新增设备工具）', async () => {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const mcpToken = clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const devices = makeDevices();
  const { dispatcher } = actionHarness({ clients, services: { devices } });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const base = `http://127.0.0.1:${port}`;
  const call = (message) => fetch(`${base}${ENDPOINTS.MCP}?token=${encodeURIComponent(mcpToken)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });
  try {
    const listed = await call({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const tools = (await listed.json()).result.tools;
    assert.equal(tools.length, 17);
    assert.equal(tools.some((tool) => tool.name.startsWith('devices')), false);

    const unknown = await call({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'devices.list', arguments: { project: PROJECT } },
    });
    const answer = await unknown.json();
    assert.equal(answer.error.code, -32602, '未知工具是 JSON-RPC 参数错，不是一次成功的设备读');
    assert.equal(JSON.stringify(answer).includes('board-1'), false);
  } finally {
    await host.close();
  }
});

/* ─────────────────────────── 读审计 ─────────────────────────── */

test('4A: 设备读落 host-audit（谁/项目/设备/时间），同一轮询窗口不淹没有限的审计环', async () => {
  const devices = makeDevices();
  await (async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'device-read-audit-'));
    try {
      const file = path.join(directory, HOST_AUDIT_FILENAME);
      const store = new JsonFileDocumentStore({ path: file });
      let clock = T0;
      const audit = new HostAuditLog({ documentStore: store, now: () => clock });
      const { dispatcher, callShell: shellCall } = actionHarness({
        services: { devices, audit },
        now: () => clock,
      });

      const state = await shellCall('devices.state', { deviceId: 'board-1' });
      assert.equal(state.ok, true);
      const list = await shellCall('devices.list', {});
      assert.equal(list.ok, true);

      let document = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(document.entries.length, 2, '一次 state + 一次 list 各一条');
      const stateEntry = document.entries.find((entry) => entry.action === 'devices.state');
      assert.equal(stateEntry.actor, 'human', '已验证的 shell 身份是 human');
      assert.equal(stateEntry.clientKind, 'shell');
      assert.equal(stateEntry.project, PROJECT);
      assert.equal(stateEntry.sessionId, 'board-1', '设备 id 落在批次 1A 的 sessionId 槽（同 runs 的 runId 约定）');
      assert.equal(stateEntry.sessionType, 'device');
      assert.equal(stateEntry.outcome, 'succeeded');
      assert.deepEqual(stateEntry.details, { deviceId: 'board-1', binding: 'candidate' });
      assert.equal(stateEntry.at, T0, '时间来自主机时钟');
      const listEntry = document.entries.find((entry) => entry.action === 'devices.list');
      assert.equal(listEntry.sessionId, 'devices');
      assert.equal(listEntry.project, PROJECT);

      // 窗口内重复读（2s 轮询）不再写第二行；越过窗口后重新落一条。
      await shellCall('devices.state', { deviceId: 'board-1' });
      document = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(document.entries.length, 2, '30s 窗口内同一设备读合并');
      clock = T0 + 30_001;
      await shellCall('devices.state', { deviceId: 'board-1' });
      document = JSON.parse(await readFile(file, 'utf8'));
      assert.equal(document.entries.length, 3);
      assert.equal(document.entries.at(-1).at, T0 + 30_001);
      // 公开 30 动作的审计词汇没有被设备读污染。
      assert.deepEqual(dispatcher.shellActions(), ['shell.ports', 'devices.list', 'devices.state', 'projects.list', 'projects.create', 'projects.delete', 'projects.rename', 'serial.configure', 'shell.ssh.profiles', 'shell.ssh.guard', 'sessions.persistent.rounds', 'sessions.persistent.timeline', 'sessions.persistent.topic.create', 'shell.debug.takeover'], '壳能力名单精确到名字（设备投影 + 项目注册表）');
      assert.deepEqual(INTERNAL_ACTION_NAMES.DEVICES, ['devices.list', 'devices.state']);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  })();
});

/* ─────────────────────────── 壳投影：最近反馈 + raw 游标 ─────────────────────────── */

test('4A: 壳 devices.state 追加 recent（Host 缓冲最近设备输出 + raw 末尾游标），内部动作保持基础形状', async () => {
  const devices = makeDevices();
  const session = {
    getSnapshot: () => ({
      lines: [
        { text: 'boot: hello', hostTime: T0 },
        { text: 'TX: status', hostTime: T0 + 1, source: 'human' },
        { text: 'sensor ok, seq=18342', hostTime: T0 + 2 },
      ],
    }),
    getRawStatus: () => ({ available: true, streamBytes: 80, persistedBytes: 64 }),
  };
  const otherSession = {
    getSnapshot: () => ({ lines: [{ text: 'other project output', hostTime: T0 + 3 }] }),
    getRawStatus: () => ({ available: true, streamBytes: 999, persistedBytes: 999 }),
  };
  const sessions = {
    listSessions: () => [{
      id: 'serial-7',
      sessionType: 'serial',
      project: PROJECT,
      path: 'COM3',
      stableId: 'PNP-A',
      state: 'connected',
      channelState: 'open',
      reachability: 'online',
      interfacePresence: 'online',
      generation: 1,
    }, {
      // 同名端点线索的另一个项目会话：壳是 global 令牌看得到，但关联必须逐项目。
      id: 'serial-other',
      sessionType: 'serial',
      project: 'project-b',
      path: 'COM3',
      stableId: 'PNP-A',
      state: 'connected',
      channelState: 'open',
      reachability: 'online',
      interfacePresence: 'online',
      generation: 1,
    }],
    getSession: (id, { scope } = {}) => {
      assert.equal(scope.level, 'global', '壳读用同一份令牌作用域');
      if (id === 'serial-7') return session;
      if (id === 'serial-other') return otherSession;
      return null;
    },
  };
  const { callShell, callInternal } = actionHarness({ services: { devices, sessions }, now: () => T0 });

  const shellState = await callShell('devices.state', { deviceId: 'board-1' });
  assert.equal(shellState.ok, true);
  assert.equal(shellState.value.recent.feedback.text, 'sensor ok, seq=18342');
  assert.equal(shellState.value.recent.feedback.source, 'unknown', 'RX 行没有来源标记，如实标未知');
  assert.equal(shellState.value.recent.feedback.hostTime, T0 + 2);
  // G3：统一 raw evidenceRef（单形状，无 log 字段），archiveId 由 projectKey+session+channel 派生。
  const recentRef = shellState.value.recent.evidenceRef;
  assert.equal(recentRef.kind, 'raw');
  assert.equal(recentRef.sessionId, 'serial-7');
  assert.equal(recentRef.channelId, 'serial-7:serial');
  assert.equal(recentRef.source, 'serial');
  assert.match(recentRef.archiveId, /^arc_[0-9a-f]{32}$/);
  assert.equal(recentRef.byteOffset, 80, 'evidenceRef raw.byteOffset 用逻辑流偏移 streamBytes，不用文件偏移 persistedBytes');
  assert.equal(recentRef.length, 0);
  assert.equal(typeof recentRef.sha256, 'string');
  assert.equal(recentRef.at, T0);
  assert.equal('offsetBytes' in recentRef, false);
  assert.equal('lineCursor' in recentRef, false);
  assert.equal('path' in recentRef, false);

  const internalState = await callInternal('runs.evidence', { runId: 'run-1' });
  assert.equal(internalState.ok, false, 'runs.evidence 没有运行记录时如实失败');
  assert.equal(internalState.error.code, 'device/run-not-found');
});
