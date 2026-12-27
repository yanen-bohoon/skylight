/**
 * 外部授权可验证边界（阶段 A 只读核查的可执行契约）+ 零人工审批/Codex Full Access 直连验收。
 *
 * 事实基线（0d151b73）：
 * 1) ClientRegistry.register 只记 {kind, projectKey, agent, pid, createdAt}；
 *    scopeOf 只解出 {level,projectKey}，agent 名由 mcp/proxy.mjs 自报。
 * 2) 外部软件点选「允许」没有签名/凭据/回调票据到达 Host；debug-approvals.json 是本地明文无签名。
 * 3) 因此在当前协议下，Host 不能证明「外部软件已授权」；请求体自称 full/approved 一律不采信。
 *
 * 本测试同时锁定：明窗零人工审批下，已有可信项目令牌在「无 UI、无 grantRef」时
 * 串口/SSH/Debug/烧录连续直达，且无权/目标错误/设备冲突直接结构化拒绝，不转待审、不盲重试。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ClientRegistry, clientTokenOf } from '../host/client-registry.js';
import { resolveClientIdentity } from '../host/client-identity.js';
import { createHostServices } from '../app/services.mjs';
import { createActionDispatcher, FLASH_LIVE_AUTH } from '../host/actions.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createHostServer } from '../host/host-server.js';
import { actionHarness } from './action-harness.mjs';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { TOOLS } from '../host/mcp-face.js';
import { createHash } from 'node:crypto';

const ROOT_TOKEN = Buffer.alloc(32, 7).toString('base64url');
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT_A = 'boundary-project-a';
const PROJECT_B = 'boundary-project-b';
const capture = (response) => response.json().then((body) => ({
  body,
  payload: body.result === undefined ? null : JSON.parse(body.result.content[0].text),
}));

test('external authority boundary: token only proves token→{level,projectKey}; self-reported agent/project/full never authorizes', () => {
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN, now: () => T0 });
  const registered = registry.register({
    kind: 'mcp', projectKey: PROJECT_A, agent: 'codex-full-access', pid: 4242,
    // 自报字段不得进入记录或扩大作用域
    level: 'global', scope: { level: 'global' }, approved: true, fullAccess: true,
  });
  assert.deepEqual(Object.keys(registered.record).sort(), ['agent', 'createdAt', 'kind', 'pid', 'projectKey']);
  assert.equal(registered.record.agent, 'codex-full-access');
  assert.deepEqual(registry.scopeOf(registered.token), { level: 'project', projectKey: PROJECT_A });
  assert.deepEqual(registry.scopeOf(ROOT_TOKEN), { level: 'global' });
  assert.equal(clientTokenOf({ headers: { 'x-skylight-token': registered.token } }), registered.token);
  assert.equal(clientTokenOf({ url: `/mcp?token=${registered.token}` }), registered.token);

  // 请求体自报作用域/agent/full 与绑定冲突 → session/scope-required。
  assert.throws(() => registry.authorize(registered.token, { scope: { level: 'global' } }), (error) => error.code === 'session/scope-required');
  assert.throws(() => registry.authorize(registered.token, { projectKey: PROJECT_B }), (error) => error.code === 'session/scope-required');
  const authorized = registry.authorize(registered.token, { projectKey: PROJECT_A, agent: 'someone-else', full: true });
  assert.equal(authorized.scope.projectKey, PROJECT_A);
  assert.equal(authorized.record.agent, 'codex-full-access', 'agent 只是登记展示字段，不是授权判据');

  // 身份不可伪造：项目级令牌不能变 shell / human。
  const identity = resolveClientIdentity({ scope: authorized.scope, record: registered.record, claimedKind: 'shell' });
  assert.equal(identity.kind, 'mcp');
  assert.equal(identity.actor, 'agent');
  assert.equal(identity.capabilities.humanTerminalInput, false);
  assert.equal(resolveClientIdentity({ scope: { level: 'project', projectKey: PROJECT_A }, record: { kind: 'shell' } }), null);

  // 令牌撤销立即失效。
  assert.equal(registry.revoke(registered.token), true);
  assert.throws(() => registry.scopeOf(registered.token), (error) => error.code === 'host/unauthorized');

  // 外部「允许」点击没有签名票据：协议里不存在 ticket/signature/nonce/callback 字段或校验器。
  assert.equal('externalTicket' in registered, false);
  assert.equal('signature' in registered, false);
  assert.equal(typeof registry.verifyExternalApproval, 'undefined');
  assert.equal(typeof createActionDispatcher({ clientRegistry: registry }).verifyExternalApproval, 'undefined');
});

test('external authority boundary: no signed ticket exists in the proxy, approval ledger or MCP tool schema', () => {
  const proxy = readFileSync(fileURLToPath(new URL('../mcp/proxy.mjs', import.meta.url)), 'utf8');
  assert.equal(/external[-_]?ticket|approval[-_]?signature|callback[-_]?ticket/i.test(proxy), false, 'proxy 无外部票据通道');
  const ledger = readFileSync(fileURLToPath(new URL('../host/debug-approvals.js', import.meta.url)), 'utf8');
  assert.equal(/verify|signature|hmac/i.test(ledger), false, '历史台账无签名校验');
  assert.equal(TOOLS.some((tool) => /grantRef|approvalTicket|requires_approval/i.test(JSON.stringify(tool))), false,
    'MCP schema 无人工 grantRef/审批票据依赖');
  assert.ok(Buffer.byteLength(JSON.stringify(TOOLS)) <= 18 * 1024, 'tools/list 仍守住 18KB 预算');
});

test('zero-approval direct path: serial + SSH + debug + flash with no UI and no grantRef, plus structured refusals', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'item188-boundary-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  // 历史审批文件存在也必须既不参与判定、也不被清理。
  const legacyLedger = join(home, 'debug-approvals.json');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(legacyLedger, JSON.stringify([{ id: 'legacy', projectKey: PROJECT_A, deviceId: DEVICE, actions: ['flash'], impact: ['all'], expiresAt: T0 + 60_000 }]), 'utf8');

  const fakeSerialTransport = () => ({
    async open() {}, async close() {}, async write() { return { bytesWritten: 1 }; },
    async setSignals() {}, onData() { return () => {}; }, onError() { return () => {}; }, onClose() { return () => {}; },
  });
  const sshFake = createFakeTerminalTransportFactory();
  const root = createHostServices({
    env: { SKYLIGHT_HOME: home, SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_OPENOCD_PATH: process.execPath },
    dataDir: join(workDir, 'data'), logsDir: join(workDir, 'logs'), warn: () => {},
    now: () => clock.value,
    catalog: {
      rows: [{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\BOUNDARY1', serialNumber: 'BOUNDARY1', stableId: 'USB\\VID_303A&PID_1001\\BOUNDARY1' }],
      async list() { return this.rows; }, async discover() { return this.rows; }, dispose() {},
    },
    transportFactory: fakeSerialTransport,
    sshTransportFactory: sshFake.factory,
    debugAdapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
        expectedSerial: MAC, adapterSerial: MAC, requestTimeoutMs: 2000, startupTimeoutMs: 5000,
        connectTimeoutMs: 1500, connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      return { request: (r) => raw.request(r), close: () => raw.close(), stats: () => raw.stats(), output: () => raw.output(), diagnostics: () => raw.diagnostics() };
    },
    debugEnumerateProbes: async () => [{ probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`, serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true }],
    flashToolOptions: {
      processRunner: async () => ({ exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\nWrote 16 bytes\nHash of data verified.\n', stderr: '' }),
      fileSystem: {
        async readFile() { return Buffer.alloc(16, 1); },
        async stat() { return { size: 16 }; },
        async mkdir() {}, async unlink() {},
      },
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'codex-full-access', pid: 71 }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B, agent: 'codex-full-access', pid: 72 }).token;
  const harness = actionHarness({ services: root, clients, now: () => clock.value, controlAuthorizer: root.controlAuthorizer });
  const host = createHostServer({ dispatcher: harness.dispatcher, clientRegistry: clients });
  const port = await host.listen();
  host.setState?.('running');
  t.after(() => host.close().catch(() => {}));
  const url = `http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(tokenA)}`;
  const callTool = async (name, args, token = tokenA) => capture(await fetch(`http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(token)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }));

  // ① 串口：无 UI/无 grantRef 直接打开并写入。
  const serialOpen = await callTool('serial_open', { project: PROJECT_A, port: 'COM7', baudRate: 115200 });
  assert.equal(serialOpen.payload.ok, true, JSON.stringify(serialOpen));
  const serialId = serialOpen.payload.session.id;
  assert.equal(serialOpen.payload.ok && 'requires_approval' in serialOpen.payload, false);
  const serialWrite = await callTool('serial_write', { project: PROJECT_A, devSessionId: serialId, text: 'hello' });
  assert.equal(serialWrite.payload.ok, true, JSON.stringify(serialWrite));

  // ② SSH：无 UI/无 grantRef 直接打开并执行命令（命令守卫仍生效）。
  const sshOpen = await callTool('ssh_open', { project: PROJECT_A, host: 'build', username: 'dev' });
  assert.equal(sshOpen.payload.ok, true, JSON.stringify(sshOpen));
  const sshId = sshOpen.payload.session.id;
  const sshTransport = sshFake.transports.at(-1);
  sshTransport.afterWrite = (buffer, current) => {
    const match = buffer.toString('utf8').match(/_EXEC_([A-Za-z0-9]+)_/);
    if (match !== null) current.emitData(Buffer.from(`hi\r\n__DSH_EXEC_${match[1]}_0__\r\n`, 'utf8'));
  };
  const sshExec = await callTool('ssh_exec', { project: PROJECT_A, devSessionId: sshId, command: 'echo hi', timeoutMs: 3000 });
  assert.equal(sshExec.payload.ok, true, JSON.stringify(sshExec));

  // ③ Debug：无 UI/无 grantRef 直接 open → control → trace → close。
  const debugOpen = await callTool('debug_session', {
    project: PROJECT_A, action: 'open', requestId: 'b-open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3',
  });
  assert.equal(debugOpen.payload.ok, true, JSON.stringify(debugOpen));
  const debugId = debugOpen.payload.session.sessionId;
  const debugGeneration = debugOpen.payload.session.generation;
  const debugHalt = await callTool('debug_control', {
    project: PROJECT_A, action: 'halt', devSessionId: debugId, generation: debugGeneration, core: 0, requestId: 'b-halt',
  });
  assert.equal(debugHalt.payload.ok, true, JSON.stringify(debugHalt));
  assert.equal('requires_approval' in debugHalt.payload, false);

  // ④ 烧录：无 UI/无 grantRef 直接执行，同时覆盖 resetAfter:hard 的双影响。
  const flash = await callTool('serial_flash', {
    project: PROJECT_A, action: 'flash', devSessionId: serialId, firmwarePath: 'C:\\fw\\boundary.bin', offset: '0x10000',
    expectedChip: 'esp32s3', sha256: createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex'), resetAfter: 'hard', timeoutMs: 8000,
  });
  assert.equal(flash.payload.ok, true, JSON.stringify(flash));
  assert.equal('requires_approval' in flash.payload, false);

  // ⑤ 无权/跨项目/越界目标/自报 full 全部结构化拒绝，零副作用、不转待审、不盲重试。
  const crossProject = await callTool('serial_flash', { project: PROJECT_A, action: 'erase', devSessionId: serialId }, tokenB);
  assert.equal(crossProject.payload.ok, false);
  assert.equal(crossProject.payload.error.code, 'session/scope-required');
  assert.equal('requires_approval' in crossProject.payload, false);

  const forged = await harness.dispatcher.dispatchDebug({
    action: 'debug.control',
    params: {
      projectKey: PROJECT_A, action: 'halt', devSessionId: debugId, generation: debugGeneration, core: 0,
      requestId: 'b-forged', full: true, approved: true, grantRef: 'legacy', agent: 'human',
    },
    client: { kind: 'mcp', pid: 71 },
  }, { token: tokenA });
  assert.equal(forged.ok, false, '自报 full/approved/grantRef/agent 字段不得被当作放行依据');
  assert.equal(forged.error.code, 'invalid_argument');

  const wrongTarget = await harness.dispatcher.dispatchDebug({
    action: 'debug.control',
    params: { projectKey: PROJECT_A, action: 'halt', devSessionId: debugId, generation: debugGeneration - 1, core: 0, requestId: 'b-stale' },
    client: { kind: 'mcp', pid: 71 },
  }, { token: tokenA });
  assert.equal(wrongTarget.ok, false);
  assert.equal(wrongTarget.error.code, 'stale_session');
  assert.equal('requires_approval' in wrongTarget, false);

  // 主动急停：撤权后下一次干预即时拒绝，不自动重跑、不转人工。
  root.controlAuthorizer.revoke({ level: 'project', projectKey: PROJECT_A });
  const afterRevoke = await callTool('serial_flash', { project: PROJECT_A, action: 'erase', devSessionId: serialId });
  assert.equal(afterRevoke.payload.ok, false);
  assert.equal(afterRevoke.payload.error.details.reason, 'authorization-revoked');
  assert.equal('requires_approval' in afterRevoke.payload, false);

  // shell 专用项目管理/配置/凭据入口仍仅 shell 人类；历史审批台账未被清理。
  const shellOnly = await harness.callShell('projects.list', {}, { token: tokenA });
  assert.equal(shellOnly.ok, false);
  assert.equal(existsSync(legacyLedger), true, '历史审批文件不被清理');
  assert.equal(root.debugApproval, undefined, '零人工审批无 debug.approval 入口');
});

test('DOT-001: default probe enumeration passes authenticated ctx; injected listSerialPorts drives open/authorize boundaries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dot001-probes-'));
  t.after(() => rm(home, { recursive: true, force: true }).catch(() => {}));
  const interfaceA = 'USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000';
  const interfaceB = 'USB\\VID_303A&PID_1001&MI_00\\7&2B84EADD&0&0000';
  const ports = process.platform === 'win32'
    ? [
      { path: 'COM11', vendorId: '303A', productId: '1001', serialNumber: '7&1B84EADD&0&0000', pnpId: interfaceA },
      { path: 'COM12', vendorId: '303A', productId: '1001', serialNumber: '7&2B84EADD&0&0000', pnpId: interfaceB },
    ]
    : [
      {
        path: 'COM11', vendorId: '303A', productId: '1001', serialNumber: 'CC:68:C7:8D:B4:0C',
      },
      {
        path: 'COM12', vendorId: '303A', productId: '1001', serialNumber: 'AA:BB:CC:DD:EE:02',
      },
    ];
  const windowsRecord = (interfaceId, mac, jtagInterfaceId) => {
    const parentId = `USB\\VID_303A&PID_1001\\${mac}`;
    const containerId = '{11111111-2222-4333-8444-555555555555}';
    return {
      instanceId: interfaceId,
      exists: true,
      reportedInstanceId: interfaceId,
      parent: parentId,
      containerId,
      busReportedDeviceDesc: 'USB JTAG/serial debug unit',
      hardwareIds: ['USB\\VID_303A&PID_1001&REV_0101&MI_00', 'USB\\VID_303A&PID_1001&MI_00'],
      parentInfo: {
        instanceId: parentId,
        parent: 'USB\\ROOT_HUB30\\5&00000001&0&0',
        containerId,
        busRelations: [interfaceId, jtagInterfaceId],
        hardwareIds: ['USB\\VID_303A&PID_1001&REV_0101', 'USB\\VID_303A&PID_1001'],
        busReportedDeviceDesc: 'USB JTAG/serial debug unit',
      },
    };
  };
  const root = createHostServices({
    env: { SKYLIGHT_HOME: home, SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_OPENOCD_PATH: process.execPath },
    dataDir: join(home, 'data'),
    logsDir: join(home, 'logs'),
    warn: () => {},
    now: () => T0,
    debugListSerialPorts: async () => ports,
    debugPnpQuery: async () => [
      windowsRecord(interfaceA, 'CC:68:C7:8D:B4:0C', 'USB\\VID_303A&PID_1001&MI_02\\7&1B84EADD&0&0002'),
      windowsRecord(interfaceB, 'AA:BB:CC:DD:EE:02', 'USB\\VID_303A&PID_1001&MI_02\\7&2B84EADD&0&0002'),
    ],
    debugAdapterFactory: () => {
      const raw = createOpenOcdAdapter({
        command: process.execPath, prefixArgs: [FIXTURE], scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: 'CC:68:C7:8D:B4:0C' },
        expectedSerial: 'CC:68:C7:8D:B4:0C', adapterSerial: 'CC:68:C7:8D:B4:0C',
        requestTimeoutMs: 2000, startupTimeoutMs: 5000, connectTimeoutMs: 1500,
        connectionLogSettleMs: 100, closeGraceMs: 300, killWaitMs: 2000,
      });
      return { request: (r) => raw.request(r), close: () => raw.close(), stats: () => raw.stats(), output: () => raw.output(), diagnostics: () => raw.diagnostics() };
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const tokenA = clients.register({ kind: 'mcp', projectKey: PROJECT_A }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, controlAuthorizer: root.controlAuthorizer });
  const debugCall = (action, params, token) => dispatcher.dispatchDebug({
    action, params: { projectKey: PROJECT_A, ...params }, client: { kind: 'mcp', pid: 1 },
  }, { token });

  // 默认枚举入口（不替换 enumerator，仅注入 listSerialPorts）返回已授权探针。
  const probes = await debugCall('debug.session', { action: 'probes' }, tokenA);
  assert.equal(probes.ok, true, JSON.stringify(probes));
  assert.equal(probes.value.enumeration.failed, undefined, '默认枚举不得吞 ReferenceError');
  assert.equal(probes.value.enumeration.state, 'connectable', JSON.stringify(probes.value.enumeration));
  assert.equal(probes.value.enumeration.matched, 2);
  assert.equal(probes.value.enumeration.authorized, 2);

  // 真实默认枚举路径下，已认证探针可打开（且不再出现 probe-ref-not-found）。
  const probeRef = 'usb-serial:COM11';
  const opened = await debugCall('debug.session', {
    action: 'open', requestId: 'dot001-open', deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
    probeRef, profileRef: 'esp32s3',
  }, tokenA);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  t.after(() => debugCall('debug.session', {
    action: 'close', devSessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation, reason: 'dot001-close',
  }, tokenA));

  // 无项目授权 / 跨项目令牌不能打开该探针。
  const noAuth = await debugCall('debug.session', {
    action: 'open', requestId: 'dot001-noauth', deviceRef: 'esp32s3:AA:BB:CC:DD:EE:02',
    probeRef: 'usb-serial:COM12', profileRef: 'esp32s3',
  }, clients.rootToken);
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.error.code, 'session/scope-required');
  const cross = await debugCall('debug.session', {
    action: 'open', requestId: 'dot001-cross', deviceRef: 'esp32s3:AA:BB:CC:DD:EE:02',
    probeRef: 'usb-serial:COM12', profileRef: 'esp32s3',
  }, tokenB);
  assert.equal(cross.ok, false);
  assert.equal(cross.error.code, 'session/scope-required', JSON.stringify(cross));
});

test('DOT-002: standalone reset and resetAfter hard honor operation-scoped revocation after offline wait', async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), 'dot002-reset-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const dangerousCalls = [];
  let releaseWait;
  const gate = new Promise((resolve) => { releaseWait = resolve; });
  const root = createHostServices({
    env: { SKYLIGHT_HOME: home },
    dataDir: join(workDir, 'data'),
    logsDir: join(workDir, 'logs'),
    warn: () => {},
    catalog: {
      rows: [{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\RESET1', serialNumber: 'RESET1', stableId: 'USB\\VID_303A&PID_1001\\RESET1' }],
      async list() { return this.rows; }, async discover() { return this.rows; }, dispose() {},
    },
    transportFactory: () => ({
      async open() {}, async close() {},
      onClose() { return () => {}; }, onError() { return () => {}; }, onData() { return () => {}; },
      async write() {}, async setSignals() {},
      async hardReset() { dangerousCalls.push('hardReset'); return { applied: true }; },
    }),
    flashToolOptions: {
      processRunner: async (_cmd, args) => {
        dangerousCalls.push(Array.isArray(args) ? args : args?.args);
        return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\nWrote 16 bytes\nHash of data verified.\n', stderr: '' };
      },
      fileSystem: {
        async readFile() { return Buffer.alloc(16, 1); },
        async stat() { return { size: 16 }; },
        async mkdir() {}, async unlink() {},
      },
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT_A }).token;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, controlAuthorizer: root.controlAuthorizer });
  const call = (params) => dispatcher.dispatch({
    action: 'serial.flash', params: { projectKey: PROJECT_A, ...params }, client: { kind: 'mcp', pid: 1 },
  }, { token });
  const opened = await dispatcher.dispatch({
    action: 'serial.open',
    params: { projectKey: PROJECT_A, path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\RESET1', baudRate: 115200 },
    client: { kind: 'mcp', pid: 1 },
  }, { token });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const devSessionId = opened.value.session.id;
  const session = root.sessions.findSerialSession({ sessionId: devSessionId, scope: { level: 'project', projectKey: PROJECT_A } });
  session.getState = () => 'waiting-device';
  session.waitForOnline = async () => {
    await gate;
    return { online: true, state: 'connected', lastSeen: Date.now() };
  };

  // 等待期间撤销项目授权 → 独立 reset 与 resetAfter hard 均零危险进程。
  const sha256 = createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex');
  const resetPromise = call({ action: 'reset', devSessionId, waitForDeviceMs: 5000 });
  const flashPromise = call({
    action: 'flash', devSessionId, firmwarePath: 'C:\\fw\\reset.bin', offset: '0x10000',
    expectedChip: 'esp32s3', sha256, resetAfter: 'hard', waitForDeviceMs: 5000,
  });
  await new Promise((done) => setTimeout(done, 50));
  root.controlAuthorizer.revoke({ level: 'project', projectKey: PROJECT_A });
  releaseWait();
  const [reset, flash] = await Promise.all([resetPromise, flashPromise]);
  assert.equal(reset.ok, false, JSON.stringify(reset));
  assert.equal(flash.ok, false, JSON.stringify(flash));
  assert.equal(dangerousCalls.length, 0, `撤权后零复位/零烧录 ${JSON.stringify(dangerousCalls)}`);
});


/**
 * DOT-002 生产入口夹具：真实 createHostServices + 真实 flash.execute + 真实分派器，
 * 只模拟硬件边界（fake transport / processRunner / catalog）。auditHook 在每次
 * ensureWritable 调用上注入确定性屏障或 false/throw。
 */
async function createRealFlashHost(t, { auditHook = null, secondProject = false, afterProcess = null, onFileRead = null, setSignalsHook = null } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'dot002-real-flash-'));
  t.after(() => rm(workDir, { recursive: true, force: true }).catch(() => {}));
  const home = join(workDir, 'home');
  mkdirSync(home, { recursive: true });
  const clock = { value: T0 };
  const processCalls = [];
  const hardResetCalls = [];
  const rows = [
    { path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\REAL1', serialNumber: 'REAL1', stableId: 'USB\\VID_303A&PID_1001\\REAL1' },
    ...(secondProject ? [{ path: 'COM8', pnpId: 'USB\\VID_303A&PID_1001\\REAL2', serialNumber: 'REAL2', stableId: 'USB\\VID_303A&PID_1001\\REAL2' }] : []),
  ];
  const catalog = { rows, async list() { return this.rows; }, async discover() { return this.rows; }, dispose() {} };
  let fileBytes = Buffer.alloc(16, 1);
  const root = createHostServices({
    env: { SKYLIGHT_HOME: home },
    dataDir: join(workDir, 'data'), logsDir: join(workDir, 'logs'), warn: () => {},
    now: () => clock.value,
    catalog,
    transportFactory: () => ({
      async open() {}, async close() {},
      onClose() { return () => {}; }, onError() { return () => {}; }, onData() { return () => {}; },
      async write() {},
      async setSignals(signals) {
        if (typeof setSignalsHook === 'function') await setSignalsHook(signals);
        if (signals?.dtr === false && signals?.rts === true) hardResetCalls.push(clock.value);
      },
    }),
    flashToolOptions: {
      processRunner: async (_cmd, args) => {
        const argv = Array.isArray(args) ? args : (args?.args ?? []);
        processCalls.push(argv);
        if (typeof afterProcess === 'function') await afterProcess({ argv });
        return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\nWrote 16 bytes\nHash of data verified.\n', stderr: '' };
      },
      fileSystem: {
        async readFile(filePath) {
          if (typeof onFileRead === 'function') await onFileRead({ path: filePath });
          return Buffer.from(fileBytes);
        },
        async stat() { return { size: fileBytes.byteLength, isFile: () => true }; },
        async mkdir() {}, async unlink() {},
      },
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const token = clients.register({ kind: 'mcp', projectKey: PROJECT_A }).token;
  const tokenB = secondProject ? clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token : null;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root, controlAuthorizer: root.controlAuthorizer });
  const call = (action, params, options = {}) => dispatcher.dispatch({
    action,
    params: { projectKey: options.projectKey ?? PROJECT_A, ...params },
    client: { kind: 'mcp', pid: 1 },
  }, { token: options.token ?? token });
  const opened = await call('serial.open', { path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\REAL1', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const devSessionId = opened.value.session.id;
  const scope = { level: 'project', projectKey: PROJECT_A };
  const session = root.sessions.findSerialSession({ sessionId: devSessionId, scope });
  let devSessionB = null;
  if (secondProject) {
    const openedB = await call('serial.open', { path: 'COM8', stableId: 'USB\\VID_303A&PID_1001\\REAL2', baudRate: 115200 }, { token: tokenB, projectKey: PROJECT_B });
    assert.equal(openedB.ok, true, JSON.stringify(openedB));
    devSessionB = openedB.value.session.id;
  }
  const originalEnsure = root.audit.ensureWritable.bind(root.audit);
  let ensureCalls = 0;
  root.audit.ensureWritable = async () => {
    ensureCalls += 1;
    if (typeof auditHook === 'function') {
      const verdict = await auditHook({ index: ensureCalls });
      if (verdict === false || verdict === 'false') return false;
      if (verdict === 'throw') throw new Error('audit storage failure injected');
    }
    return originalEnsure();
  };
  const originalOpBinding = root.sessions.operationBindingOf.bind(root.sessions);
  let overrideBinding = null;
  root.sessions.operationBindingOf = (id, options) => (overrideBinding !== null ? overrideBinding : originalOpBinding(id, options));
  const baselineBinding = originalOpBinding(devSessionId, { scope });
  const originalIdentity = typeof session?.getIdentity === 'function' ? session.getIdentity.bind(session) : null;
  const baselineIdentity = originalIdentity === null ? session?.getInfo?.() ?? null : originalIdentity();
  let overrideIdentity = null;
  if (originalIdentity !== null) {
    session.getIdentity = () => (overrideIdentity !== null ? overrideIdentity : originalIdentity());
  }
  const sha256 = createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex');
  const flash = (params, options = {}) => call('serial.flash', params, options);
  return {
    root, clients, token, tokenB, dispatcher, call, flash, devSessionId, devSessionB, session,
    baselineBinding, baselineIdentity, processCalls, hardResetCalls, sha256, clock,
    setOverrideBinding(value) { overrideBinding = value; },
    setOverrideIdentity(value) { overrideIdentity = value; },
    setCatalogRows(next) { catalog.rows = next; },
    getCatalogRows() { return catalog.rows; },
    setFileBytes(next) { fileBytes = Buffer.from(next); },
    originalIdentity,
  };
}

test('DOT-002-A: board swapped on COM7 during final audit without registry propagation never writes or resets', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // index 1 = dispatcher entry audit; index 2 = write beforeHardware audit (no expectedChip probe).
      if (index === 2) { reached(); await gate; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\swap.bin', offset: '0x10000',
    sha256: h.sha256, resetAfter: 'hard', resetTimeoutMs: 200, bootLogMs: 0,
  });
  await seen;
  // 物理目录中 COM7 已被另一块板占用；会话缓存与注册表尚未收到事件（换板未传播）。
  h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\NEW9', serialNumber: 'NEW9', stableId: 'USB\\VID_303A&PID_1001\\NEW9' }]);
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string', '必须向 Agent 返回失败阶段');
  assert.equal(result.retry?.auto, false, '结果未知/拒绝不得自动重试');
  assert.equal(result.error?.details?.reason, 'identity-changed', JSON.stringify(result.error));
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, '换板后零写入');
  assert.equal(h.hardResetCalls.length, 0, '换板后零复位');
});

test('DOT-002-A: same board reconnect advancing generation during final audit stops write without replay', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      if (index === 2) { reached(); await gate; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\reconnect.bin', offset: '0x10000',
    sha256: h.sha256,
  });
  await seen;
  // 同一块板断开重连：stableId/端点未变，但连接代次已推进（会话缓存尚未更新）。
  const nextGen = (h.baselineIdentity.generation ?? 1) + 2;
  h.setOverrideBinding({ ...h.baselineBinding, generation: nextGen });
  if (h.baselineIdentity !== null) h.setOverrideIdentity({ ...h.baselineIdentity, generation: nextGen });
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string');
  assert.equal(result.retry?.auto, false);
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, '代次变化后禁止自动换板或重放写入');
});

test('DOT-002-A: image content mutated during final audit rejects before write_flash and writes nothing', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      if (index === 2) { reached(); await gate; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\mutable.bin', offset: '0x10000',
    sha256: h.sha256,
  });
  await seen;
  h.setFileBytes(Buffer.alloc(16, 0xee));
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string');
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, '源内容变更后必须零写入');
});

test('DOT-002-A: normal flash writes immutable verified bytes and reset uses same target verification', async (t) => {
  const h = await createRealFlashHost(t, {});
  const result = await h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\ok.bin', offset: '0x10000',
    sha256: h.sha256, resetAfter: 'hard', resetTimeoutMs: 300, bootLogMs: 0,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true, JSON.stringify(result));
  assert.equal(result.reset?.applied, true, JSON.stringify(result.reset));
  const writes = h.processCalls.filter((args) => args.includes('write_flash'));
  assert.equal(writes.length, 1);
  // flash write + probe? expectedChip omitted so only resetAfter pulses RTS once; baseline expects at least one reset.
  assert.ok(h.hardResetCalls.length >= 1);
});

test('DOT-002-A: standalone reset rejects physical board swap during audit before hardReset', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // reset: index 1 entry audit, index 2 beforeHardware audit.
      if (index === 2) { reached(); await gate; }
    },
  });
  const pending = h.flash({ action: 'reset', devSessionId: h.devSessionId, resetTimeoutMs: 200, bootLogMs: 0 });
  await seen;
  h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\SWAP9', serialNumber: 'SWAP9', stableId: 'USB\\VID_303A&PID_1001\\SWAP9' }]);
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string', JSON.stringify(result));
  assert.equal(h.hardResetCalls.length, 0, '物理目标变化后 standalone reset 必须零复位');
});

test('DOT-002-B: standalone probe board swap during final audit rejects with structured reason and zero driver calls', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // probe 不是高影响写动作，无分派入口审计；index 1 = probe beforeHardware audit。
      if (index === 1) { reached(); await gate; }
    },
  });
  const pending = h.flash({ action: 'probe', devSessionId: h.devSessionId, requestId: 'dot002-b-probe-audit' });
  await seen;
  h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\SWAP9', serialNumber: 'SWAP9', stableId: 'USB\\VID_303A&PID_1001\\SWAP9' }]);
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string', JSON.stringify(result));
  assert.equal(result.retry?.auto, false, JSON.stringify(result));
  assert.equal(result.error?.details?.reason, 'identity-changed', JSON.stringify(result.error));
  assert.equal(h.processCalls.filter((args) => args.includes('chip_id')).length, 0, '换板后零 probe 驱动调用');
});

test('DOT-002-B: in-flash chip probe board swap during probe audit rejects with zero chip_id and zero write_flash', async (t) => {
  let released;
  const gate = new Promise((resolve) => { released = resolve; });
  let reached;
  const seen = new Promise((resolve) => { reached = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // index 1 = dispatcher entry audit; index 2 = probe beforeHardware audit.
      if (index === 2) { reached(); await gate; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\probe-audit.bin', offset: '0x10000',
    sha256: h.sha256, expectedChip: 'esp32s3', requestId: 'dot002-b-flash-probe-audit',
  });
  await seen;
  h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\SWAP9', serialNumber: 'SWAP9', stableId: 'USB\\VID_303A&PID_1001\\SWAP9' }]);
  released();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string', JSON.stringify(result));
  assert.equal(result.retry?.auto, false, JSON.stringify(result));
  assert.equal(result.error?.details?.reason, 'identity-changed', JSON.stringify(result.error));
  assert.equal(h.processCalls.filter((args) => args.includes('chip_id')).length, 0, '换板后零 chip_id');
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, '换板后零 write_flash');
});

test('DOT-002-B: board swap during image content recheck rejects before write_flash with zero driver calls', async (t) => {
  let armSwap = false;
  let swapped = false;
  let h = null;
  h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // index 1 = dispatcher entry audit; index 2 = write beforeHardware audit (no expectedChip probe).
      if (index === 2) armSwap = true;
    },
    onFileRead: async ({ path }) => {
      if (armSwap && !swapped && path === 'C:\\fw\\image-recheck.bin') {
        swapped = true;
        h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\SWAP9', serialNumber: 'SWAP9', stableId: 'USB\\VID_303A&PID_1001\\SWAP9' }]);
      }
    },
  });
  const result = await h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\image-recheck.bin', offset: '0x10000',
    sha256: h.sha256, requestId: 'dot002-b-image-recheck',
  });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.executed, false, JSON.stringify(result));
  assert.equal(typeof result.stage, 'string', JSON.stringify(result));
  assert.equal(result.retry?.auto, false, JSON.stringify(result));
  assert.equal(result.error?.details?.reason, 'identity-changed', JSON.stringify(result.error));
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 0, '镜像复核期间换板后零写入');
});

test('DOT-002-B: reset driver pulse starts synchronously inside final check without a queued microtask gap', async (t) => {
  let armed = false;
  const pulseCatalogStableIds = [];
  let h = null;
  h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // index 1 = dispatcher entry audit; index 2 = reset beforeHardware audit.
      if (index === 2) armed = true;
    },
    setSignalsHook: (signals) => {
      if (signals?.dtr === false && signals?.rts === true) {
        pulseCatalogStableIds.push(h.getCatalogRows()[0]?.stableId ?? null);
      }
    },
  });
  const authorizer = h.root.controlAuthorizer;
  const originalAuthorize = authorizer.authorize.bind(authorizer);
  let swapMicrotaskRan = false;
  authorizer.authorize = (input) => {
    const result = originalAuthorize(input);
    if (armed && input?.action === 'reset' && result?.ok === true) {
      armed = false;
      queueMicrotask(() => {
        swapMicrotaskRan = true;
        h.setCatalogRows([{ path: 'COM7', pnpId: 'USB\\VID_303A&PID_1001\\SWAP9', serialNumber: 'SWAP9', stableId: 'USB\\VID_303A&PID_1001\\SWAP9' }]);
      });
    }
    return result;
  };
  const result = await h.flash({ action: 'reset', devSessionId: h.devSessionId, resetTimeoutMs: 500, bootLogMs: 0, requestId: 'dot002-b-delayed-reset' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.reset?.applied, true, JSON.stringify(result.reset));
  assert.equal(swapMicrotaskRan, true, '换板微任务必须有机会运行');
  assert.equal(pulseCatalogStableIds.length >= 1, true, '必须发出复位脉冲');
  assert.equal(pulseCatalogStableIds[0], 'USB\\VID_303A&PID_1001\\REAL1', '复位脉冲必须始于已核验目标，不得在检查后排队等微任务换板');
});

test('DOT-002-B: normal flash with chip probe and resetAfter runs each verified driver path once', async (t) => {
  const h = await createRealFlashHost(t, {});
  const result = await h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\normal.bin', offset: '0x10000',
    sha256: h.sha256, expectedChip: 'esp32s3', resetAfter: 'hard', resetTimeoutMs: 300, bootLogMs: 0,
    requestId: 'dot002-b-normal-control',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true, JSON.stringify(result));
  assert.equal(result.reset?.applied, true, JSON.stringify(result.reset));
  assert.equal(h.processCalls.filter((args) => args.includes('chip_id')).length, 1, 'probe 驱动恰一次');
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 1, '写入驱动恰一次');
  assert.equal(h.hardResetCalls.length, 1, 'resetAfter 硬复位恰一次');
});

test('DOT-002: binding change during audit wait is rejected before any driver submission', async (t) => {
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  let reachedBarrier;
  const reached = new Promise((resolve) => { reachedBarrier = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      if (index === 2) { reachedBarrier(); await barrier; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\dot002-audit.bin', offset: '0x10000', sha256: h.sha256,
  });
  await reached;
  h.setOverrideBinding({ ...h.baselineBinding, targetDeviceId: 'esp32s3:other-target', generation: h.baselineBinding.generation + 1 });
  releaseBarrier();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'session/scope-required', JSON.stringify(result));
  assert.equal(result.error.details.reason, 'binding-mismatch', JSON.stringify(result.error.details));
  assert.equal(h.processCalls.length, 0, '审计等待期间换绑后不得提交驱动');
});

test('DOT-002: TTL expiry during audit wait is rejected before any driver submission', async (t) => {
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  let reachedBarrier;
  const reached = new Promise((resolve) => { reachedBarrier = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      if (index === 2) { reachedBarrier(); await barrier; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\dot002-ttl.bin', offset: '0x10000', sha256: h.sha256,
  });
  await reached;
  h.clock.value = T0 + 4_000_000;
  releaseBarrier();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'session/scope-required', JSON.stringify(result));
  assert.equal(result.error.details.reason, 'grant-expired', JSON.stringify(result.error.details));
  assert.equal(h.processCalls.length, 0, 'TTL 到期后不得提交驱动');
});

test('DOT-002: binding/identity change after write before resetAfter is rejected separately without reflash', async (t) => {
  let mutated = false;
  const h = await createRealFlashHost(t, {
    afterProcess: async ({ argv }) => {
      if (!mutated && argv.includes('write_flash')) {
        mutated = true;
        h.setOverrideBinding({ ...h.baselineBinding, targetDeviceId: 'esp32s3:other-target', channelId: 'other-channel', generation: h.baselineBinding.generation + 5 });
        if (h.baselineIdentity !== null) {
          h.setOverrideIdentity({ ...h.baselineIdentity, stableId: 'USB\\VID_303A&PID_1001\\OTHER', path: 'COM8' });
        }
      }
    },
  });
  const result = await h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\dot002-reset.bin', offset: '0x10000',
    sha256: h.sha256, resetAfter: 'hard', resetTimeoutMs: 200, bootLogMs: 0,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true, JSON.stringify(result));
  assert.equal(result.reset?.applied, false, JSON.stringify(result.reset));
  assert.equal(result.reset?.denied, true, JSON.stringify(result.reset));
  assert.equal(result.reset?.denialReason, 'binding-mismatch', JSON.stringify(result.reset));
  assert.equal(h.hardResetCalls.length, 0, '换绑后不得复位新目标');
  const writes = h.processCalls.filter((args) => args.includes('write_flash'));
  assert.equal(writes.length, 1, `已写成功不得重烧 ${JSON.stringify(h.processCalls)}`);
  assert.equal(h.processCalls.filter((args) => args.includes('chip_id')).length, 1, '容量探测仅一次，写后不得重探或重烧');
});

test('DOT-002: audit-wait rebind of identity/endpoint also rejects resetAfter without reflash', async (t) => {
  let releaseBarrier;
  const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
  let reachedBarrier;
  const reached = new Promise((resolve) => { reachedBarrier = resolve; });
  const h = await createRealFlashHost(t, {
    auditHook: async ({ index }) => {
      // 1 = entry audit; 2 = probe beforeHardware; 3 = write beforeHardware; 4 = reset beforeHardware.
      if (index === 4) { reachedBarrier(); await barrier; }
    },
  });
  const pending = h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\dot002-late-reset.bin', offset: '0x10000',
    sha256: h.sha256, resetAfter: 'hard', resetTimeoutMs: 200, bootLogMs: 0,
  });
  await reached;
  h.setOverrideBinding({ ...h.baselineBinding, targetDeviceId: 'esp32s3:other-target', generation: h.baselineBinding.generation + 7 });
  if (h.baselineIdentity !== null) h.setOverrideIdentity({ ...h.baselineIdentity, stableId: 'USB\\VID_303A&PID_1001\\OTHER', path: 'COM8' });
  releaseBarrier();
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true, JSON.stringify(result));
  assert.equal(result.reset?.applied, false, JSON.stringify(result.reset));
  assert.equal(result.reset?.denied, true, JSON.stringify(result.reset));
  assert.equal(result.reset?.denialReason, 'binding-mismatch', JSON.stringify(result.reset));
  assert.equal(h.hardResetCalls.length, 0, '审计等待期间换绑后不得复位');
  assert.equal(h.processCalls.filter((args) => args.includes('write_flash')).length, 1, '已写成功不得重烧');
});

test('DOT-002: A/B operations isolate revocation; revoked project A stops before driver while B succeeds', async (t) => {
  const h = await createRealFlashHost(t, { secondProject: true });
  h.root.controlAuthorizer.revoke({ level: 'project', projectKey: PROJECT_A });
  const resultA = await h.flash({
    action: 'flash', devSessionId: h.devSessionId, firmwarePath: 'C:\\fw\\a.bin', offset: '0x10000', sha256: h.sha256,
  }, { token: h.token, projectKey: PROJECT_A });
  assert.equal(resultA.ok, false, JSON.stringify(resultA));
  assert.equal(resultA.error.details?.reason, 'authorization-revoked', JSON.stringify(resultA.error));
  assert.equal(h.processCalls.length, 0, '被撤销的 A 不得启动驱动');
  const resultB = await h.flash({
    action: 'flash', devSessionId: h.devSessionB, firmwarePath: 'C:\\fw\\b.bin', offset: '0x10000', sha256: h.sha256,
  }, { token: h.tokenB, projectKey: PROJECT_B });
  assert.equal(resultB.ok, true, JSON.stringify(resultB));
  const writes = h.processCalls.filter((args) => args.includes('write_flash'));
  assert.equal(writes.length, 1, `仅 B 写入 ${JSON.stringify(h.processCalls)}`);
  assert.ok(writes[0].includes('COM8'), '实际驱动只发给 B 的端点 COM8');
});

test('DOT-002: Host beforeHardware and reset driver fail closed when finalSubmit is absent', async (t) => {
  const h = await createRealFlashHost(t);
  const originalExecute = h.root.flash.execute;
  let hostResult = null;
  h.root.flash.execute = async (_args, exec) => {
    const expected = {
      projectKey: PROJECT_A,
      sessionId: h.devSessionId,
      targetDeviceId: h.baselineBinding.targetDeviceId,
      channelId: h.baselineBinding.channelId,
      generation: h.baselineBinding.generation,
      stableId: h.baselineIdentity.stableId,
      endpoint: h.baselineIdentity.path,
      state: h.baselineIdentity.state,
      session: h.session,
    };
    hostResult = await exec[FLASH_LIVE_AUTH]({
      action: 'probe', impacts: ['read'], deviceId: h.baselineBinding.targetDeviceId,
      sessionId: h.devSessionId, expected,
    }, null);
    return hostResult;
  };
  const hostDenied = await h.flash({ action: 'probe', devSessionId: h.devSessionId });
  h.root.flash.execute = originalExecute;
  assert.equal(hostResult?.ok, false, JSON.stringify(hostResult));
  assert.equal(hostResult?.reason, 'final-submit-required', JSON.stringify(hostResult));
  assert.equal(typeof hostResult?.stage, 'string', JSON.stringify(hostResult));
  assert.equal(hostDenied.ok, false, JSON.stringify(hostDenied));
  assert.equal(h.processCalls.length, 0, '生产 beforeHardware 缺 finalSubmit 时零驱动');

  const resetResult = await h.root.flash.execute({
    action: 'reset', devSessionId: h.devSessionId, resetTimeoutMs: 200, bootLogMs: 0,
  }, { scope: { level: 'project', projectKey: PROJECT_A }, [FLASH_LIVE_AUTH]: async () => ({ ok: true }) });
  assert.equal(resetResult.ok, false, JSON.stringify(resetResult));
  assert.equal(resetResult.executed, false, JSON.stringify(resetResult));
  assert.equal(resetResult.reset?.denied, true, JSON.stringify(resetResult.reset));
  assert.equal(resetResult.reset?.denialReason, 'final-submit-not-invoked', JSON.stringify(resetResult.reset));
  assert.equal(h.hardResetCalls.length, 0, '复位调用方未调用 finalSubmit 时零脉冲');
});
