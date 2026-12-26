import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UNCATEGORIZED_PROJECT_KEY } from '../host/project-scope.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { SerialLogService } from '../host/serial-service.js';
import { CHANNEL_ROLE, SessionRegistry } from '../host/session-registry.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { actionHarness } from './action-harness.mjs';

const PORTS = [
  {
    path: 'COM3',
    name: 'CP2102 USB to UART Bridge (COM3)',
    manufacturer: 'Silicon Labs',
    serialNumber: '0001',
    pnpId: 'USB\\VID_10C4&PID_EA60\\0001',
    vendorId: '10C4',
    productId: 'EA60',
    kind: 'bridge',
    chip: 'CP210x',
    stableId: 'USB\\VID_10C4&PID_EA60\\0001',
  },
];

test('ports.list returns the catalog ports in the action success envelope', async () => {
  let observedOptions;
  const { callShell: call } = actionHarness({
    services: {
      catalog: {
        list: async (options) => {
          observedOptions = options;
          return PORTS;
        },
      },
    },
  });

  const result = await call('shell.ports', {});

  // 动作面的端口投影固定补齐 `inUse`（没有会话服务时全为 false）。
  assert.deepEqual(result, { ok: true, value: { ports: PORTS.map((port) => ({ ...port, inUse: false })) } });
  // F2（阶段 1B）：dispatcher 的 `ctx.signal` 不再是占位 undefined——端口枚举和其他动作
  // 拿到同一个可中止信号；`peer` 仍固定 null。取消链由 `test/operation-lifecycle.test.mjs` 覆盖。
  assert.equal(observedOptions.peer, null);
  assert.equal(observedOptions.signal instanceof AbortSignal, true, 'ctx.signal 必须是真实的 AbortSignal');
  assert.equal(observedOptions.signal.aborted, false);
});

test('ports.list converts catalog failures into port/list-failed', async () => {
  const { callShell: call } = actionHarness({
    services: {
      catalog: {
        list: async () => {
          throw new Error('access denied');
        },
      },
    },
  });

  const result = await call('shell.ports', {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'port/list-failed');
  assert.equal(result.error.message, 'access denied');
  assert.equal('details' in result.error, false);
});

test('serial.open validates its payload and returns the opened session', async () => {
  let openedOptions;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open(options) {
          openedOptions = options;
          return {
            getInfo: () => ({
              id: 'session-1',
              path: options.path,
              baudRate: options.baudRate,
              kind: options.kind,
            }),
          };
        },
        async close() {
          return true;
        },
      },
    },
  });

  const result = await call('serial.open', {
    path: ' COM3 ',
    baudRate: 115200,
    kind: 'bridge',
    maxLines: 500,
    maxBytes: 65536,
    projectKey: 'test-project',
  });

  assert.deepEqual(result, {
    ok: true,
    value: {
      session: { id: 'session-1', path: 'COM3', baudRate: 115200, kind: 'bridge' },
    },
  });
  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 115200,
    kind: 'bridge',
    channel: 'panel',
    maxLines: 500,
    maxBytes: 65536,
    projectKey: 'test-project',
    scope: { level: 'global' },
  });
});

test('serial.open forwards stableId and keeps the stable id in session info', async () => {
  let openedOptions;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open(options) {
          openedOptions = options;
          return {
            getInfo: () => ({
              id: 'session-stable',
              path: options.path,
              baudRate: options.baudRate,
              stableId: options.stableId,
            }),
          };
        },
        async close() {
          return true;
        },
      },
    },
  });

  const result = await call('serial.open', {
    path: 'COM3',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable-1',
    projectKey: 'test-project',
  });

  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 115200,
    kind: 'native',
    stableId: 'usb-stable-1',
    channel: 'panel',
    projectKey: 'test-project',
    scope: { level: 'global' },
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'session-stable',
        path: 'COM3',
        baudRate: 115200,
        stableId: 'usb-stable-1',
      },
    },
  });
});

test('serial.open forwards serial framing, flow, and signal options', async () => {
  let openedOptions;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open(options) {
          openedOptions = options;
          return {
            getInfo: () => ({
              id: 'session-framing',
              path: options.path,
              baudRate: options.baudRate,
              kind: options.kind,
              dataBits: options.dataBits,
              parity: options.parity,
              stopBits: options.stopBits,
              flow: options.flow,
              rts: options.rts,
              dtr: options.dtr,
            }),
          };
        },
        async close() {
          return true;
        },
      },
    },
  });

  const result = await call('serial.open', {
    path: 'COM3',
    baudRate: 921600,
    kind: 'native',
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
    projectKey: 'test-project',
  });

  assert.deepEqual(openedOptions, {
    path: 'COM3',
    baudRate: 921600,
    kind: 'native',
    dataBits: 7,
    parity: 'even',
    stopBits: 2,
    flow: 'rtscts',
    rts: true,
    dtr: true,
    channel: 'panel',
    projectKey: 'test-project',
    scope: { level: 'global' },
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'session-framing',
        path: 'COM3',
        baudRate: 921600,
        kind: 'native',
        dataBits: 7,
        parity: 'even',
        stopBits: 2,
        flow: 'rtscts',
        rts: true,
        dtr: true,
      },
    },
  });
});

test('serial.open rejects invalid payloads with session/validation-failed', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        async open() {
          throw new Error('must not be called');
        },
        async close() {
          return true;
        },
      },
    },
  });

  const invalidPayloads = [
    null,
    {},
    { path: '   ', baudRate: 115200 },
    { path: 'COM3', baudRate: '115200' },
    { path: 'COM3', baudRate: 0 },
    { path: 'COM3', baudRate: 115200, kind: 'usb' },
    { path: 'COM3', baudRate: 115200, stableId: 42 },
    { path: 'COM3', baudRate: 115200, autoReconnect: 'yes' },
    { path: 'COM3', baudRate: 115200, maxLines: 0 },
    { path: 'COM3', baudRate: 115200, maxBytes: '1024' },
    { path: 'COM3', baudRate: 115200, dataBits: 4 },
    { path: 'COM3', baudRate: 115200, dataBits: 9 },
    { path: 'COM3', baudRate: 115200, dataBits: '8' },
    { path: 'COM3', baudRate: 115200, parity: 'mark' },
    { path: 'COM3', baudRate: 115200, parity: 0 },
    { path: 'COM3', baudRate: 115200, stopBits: 1.5 },
    { path: 'COM3', baudRate: 115200, stopBits: 3 },
    { path: 'COM3', baudRate: 115200, stopBits: '1' },
    { path: 'COM3', baudRate: 115200, flow: 'hardware' },
    { path: 'COM3', baudRate: 115200, rts: 'yes' },
    { path: 'COM3', baudRate: 115200, dtr: 1 },
  ];

  for (const payload of invalidPayloads) {
    const result = await call('serial.open', payload);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload));
  }
});

test('serial.open converts service failures into session/open-failed', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        async open() {
          throw new Error('port is busy');
        },
        async close() {
          return true;
        },
      },
    },
  });

  const result = await call('serial.open', { path: 'COM3', baudRate: 115200, projectKey: 'test-project' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/open-failed');
  assert.match(result.error.message, /port is busy/);
});

test('serial.open passes through mapped port error codes', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        async open() {
          throw Object.assign(new Error('Opening COM3: Access denied'), { code: 'port/busy' });
        },
        async close() {
          return true;
        },
      },
    },
  });

  const result = await call('serial.open', { path: 'COM3', baudRate: 115200, projectKey: 'test-project' });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'port/busy');
  assert.match(result.error.message, /Access denied/);
});

test('sessions.close closes the matching session and reports missing sessions', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [{ id: 'session-1', sessionType: 'serial', state: 'open' }],
        async open() {
          throw new Error('not used');
        },
        async close(sessionId) {
          return sessionId === 'session-1';
        },
      },
    },
  });

  assert.deepEqual(await call('sessions.close', { devSessionId: 'session-1' }), {
    ok: true,
    value: { sessionId: 'session-1', closed: true },
  });

  const missing = await call('sessions.close', { devSessionId: 'missing' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');

  const invalid = await call('sessions.close', {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'session/validation-failed');
});

test('sessions.close keeps session/close-timeout and gives the panel actionable copy', async () => {
  // The panel has no copy for this code, so it falls back to its generic
  // connection-error title and appends `code · message`; the message is the
  // only place a user can read what actually happened and what to do next.
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [{ id: 'session-1', sessionType: 'serial', state: 'open' }],
        async open() {
          throw new Error('not used');
        },
        async close() {
          throw Object.assign(
            new Error('Serial port close timed out; the operating system still holds the handle'),
            { code: 'session/close-timeout' },
          );
        },
      },
    },
  });

  const result = await call('sessions.close', { devSessionId: 'session-1' });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/close-timeout');
  assert.match(result.error.message, /驱动仍握有串口句柄/);
  assert.match(result.error.message, /重新插拔设备/);
  assert.doesNotMatch(result.error.message, /Serial port close timed out/);
});

test('sessions.list returns every open session and fails without a service', async () => {
  const sessions = [
    { id: 's1', path: 'COM3', baudRate: 115200, kind: 'bridge', state: 'connected' },
    { id: 's2', path: 'COM7', baudRate: 921600, kind: 'native', state: 'connected', stableId: 'usb-1' },
  ];
  let calls = 0;
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions() {
          calls += 1;
          return sessions;
        },
      },
    },
  });

  // root（壳）是全局作用域：动作面报 `projectKey: null`，不是猜一个默认项目。
  assert.deepEqual(await call('sessions.list', {}), {
    ok: true,
    value: { projectKey: null, sessions },
  });
  assert.equal(calls, 1);

  const noService = actionHarness({ services: {} });
  assert.deepEqual(await noService.call('sessions.list', {}), {
    ok: false,
    error: { code: 'session/list-failed', message: '会话服务不可用' },
  });
});

test('sessions.list reports the project key it filtered by', async () => {
  const calls = [];
  const { call, tokenForProject } = actionHarness({
    services: {
      sessions: {
        listSessions(options) {
          calls.push(options);
          return [];
        },
      },
    },
  });

  const result = await call('sessions.list', {}, { token: tokenForProject('C:/work/a') });

  assert.deepEqual(result, {
    ok: true,
    value: { projectKey: 'C:/work/a', sessions: [] },
  });
  // The panel receives the key the Host actually used — it can never derive one
  // from the browser, so this response is the only place it learns its scope.
  assert.deepEqual(calls[0], {
    scope: { level: 'project', projectKey: 'C:/work/a' },
  });
});

test('sessions.list surfaces a thrown service error as host/internal', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions() {
          throw new Error('session map unavailable');
        },
      },
    },
  });

  const result = await call('sessions.list', {});
  assert.equal(result.ok, false);
  // §4.1：处理器抛出的异常是主机内部问题（500），不冒充领域失败；旧扁平 RPC 的
  // `session/list-failed` 兜底已随它删除。
  assert.equal(result.error.code, 'host/internal');
});

test('serial.write decodes utf8, hex, base64, and byte arrays before delegating', async () => {
  const writes = [];
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [{ id: 's1', sessionType: 'serial', state: 'open' }],
        async write(sessionId, data) {
          writes.push({ sessionId, data });
          return { bytesWritten: data.length };
        },
      },
    },
  });

  assert.deepEqual(
    await call('serial.write', { devSessionId: 's1', data: 'AT\r\n' }),
    { ok: true, value: { sessionId: 's1', bytesWritten: 4 } },
  );
  await call('serial.write', { devSessionId: 's1', data: '410a', encoding: 'hex' });
  // 空白容忍来自工具侧那份更宽的实现：解码统一后动作面也认。
  await call('serial.write', { devSessionId: 's1', data: '41 0A', encoding: 'hex' });
  await call('serial.write', { devSessionId: 's1', data: 'QVQ=', encoding: 'base64' });
  await call('serial.write', { devSessionId: 's1', data: [0x41, 0x42, 0x43] });
  await call('serial.write', { devSessionId: 's1', data: '欢迎' });

  assert.deepEqual(writes.map((entry) => entry.sessionId), ['s1', 's1', 's1', 's1', 's1', 's1']);
  assert.deepEqual(writes.map((entry) => entry.data.toString('hex')), [
    Buffer.from('AT\r\n').toString('hex'),
    '410a',
    '410a',
    Buffer.from('QVQ=', 'base64').toString('hex'),
    '414243',
    Buffer.from('欢迎').toString('hex'),
  ]);
  for (const entry of writes) assert.ok(Buffer.isBuffer(entry.data));
});

test('serial.write rejects malformed payloads, invalid bytes, and oversized data', async () => {
  let called = false;
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [{ id: 's1', sessionType: 'serial', state: 'open' }],
        async write() {
          called = true;
          return { bytesWritten: 0 };
        },
      },
    },
  });

  const invalidPayloads = [
    null,
    {},
    { devSessionId: '   ', data: 'AT' },
    { devSessionId: 42, data: 'AT' },
    { data: 'AT' },
    { devSessionId: 's1' },
    { devSessionId: 's1', data: '' },
    { devSessionId: 's1', data: [] },
    { devSessionId: 's1', data: 'abc', encoding: 'hex' },
    { devSessionId: 's1', data: 'zz', encoding: 'hex' },
    { devSessionId: 's1', data: 'abc', encoding: 'base64' },
    { devSessionId: 's1', data: 'AT', encoding: 'utf16' },
    { devSessionId: 's1', data: [0x41, 256] },
    { devSessionId: 's1', data: [-1] },
    { devSessionId: 's1', data: [1.5] },
    { devSessionId: 's1', data: 42 },
    { devSessionId: 's1', data: 'a'.repeat(1024 * 1024 + 1) },
  ];

  for (const payload of invalidPayloads) {
    const result = await call('serial.write', payload);
    assert.equal(result.ok, false, JSON.stringify(payload)?.slice(0, 120));
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload)?.slice(0, 120));
  }
  assert.equal(called, false);
});

test('serial.write reports unknown sessions and service write failures', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        listSessions: () => [{ id: 's1', sessionType: 'serial', state: 'open' }],
        async write(sessionId) {
          throw Object.assign(new Error(`No active session ${sessionId}`), { code: 'session/not-found' });
        },
      },
    },
  });

  const missing = await call('serial.write', { devSessionId: 'missing', data: 'AT' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');

  const unavailable = actionHarness({ services: { sessions: {} } });
  const noService = await unavailable.call('serial.write', { devSessionId: 's1', data: 'AT' });
  assert.equal(noService.ok, false);
  assert.equal(noService.error.code, 'session/write-failed');
});

test('ports.list marks a port in use only while a serial session holds it', async () => {
  const makeCall = (state) => actionHarness({
    services: {
      catalog: { list: async () => PORTS },
      sessions: {
        listSessions: () => [
          { id: 's1', transport: 'serial', path: PORTS[0].path, state },
          { id: 's2', transport: 'ssh', path: PORTS[0].path, state: 'connected' },
        ],
      },
    },
  }).callShell;

  const busy = await makeCall('connected')('shell.ports', {});
  assert.equal(busy.value.ports[0].inUse, true);

  const idle = await makeCall('waiting-device')('shell.ports', {});
  assert.equal(idle.value.ports[0].inUse, false, 'waiting-device and ssh sessions hold no port');
});

test('ssh.open validates and forwards the frozen SSH options and returns the session', async () => {
  let openedOptions;
  // 真装配模块：动作面只转发 8 个冻结键，归一与默认值（超时/尺寸）由 ssh-connect 补，
  // 所以这里断言的是「用户给的值 + 默认值」一起落到会话创建器。
  const connect = new SshConnectService({
    keyStore: { async withPrivateKey() { throw new Error('direct opens never read a managed key'); } },
    hostKeyVerifier: { async verify() { return { changed: false }; } },
    sessionCreator: {
      async openSshTerminal(options) {
        openedOptions = options;
        return {
          getInfo: () => ({
            id: 'ssh-1',
            transport: 'ssh',
            host: options.host,
            user: options.user,
            port: options.port,
            label: `${options.user}@${options.host}`,
            state: 'connected',
          }),
        };
      },
    },
  });
  const { call } = actionHarness({ services: { ssh: connect } });

  const result = await call('ssh.open', {
    host: ' example.com ',
    user: ' alice ',
    port: 2222,
    identityFile: 'C:\\keys\\id_ed25519',
    password: 'secret',
    // D9：root 壳打开也必须显式给项目键；不进入 ssh-connect 的冻结选项键。
    projectKey: 'test-project',
    // 不在 §4.4 D 的 8 个键里：动作层不许转发（下面 deepEqual 会拦“多键”）。
    maxLines: 500,
  });

  assert.deepEqual(openedOptions, {
    host: 'example.com',
    user: 'alice',
    port: 2222,
    connectTimeoutMs: 10000,
    cols: 120,
    rows: 30,
    identityFile: 'C:\\keys\\id_ed25519',
    password: 'secret',
    // D9：壳显式项目键带进请求作用域，ssh-connect 不再落 default 桶。
    scope: { level: 'global', projectKey: 'test-project' },
    origin: 'human',
  });
  assert.equal('maxLines' in openedOptions, false, 'maxLines 不是 ssh.open 的 8 键之一');
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'ssh-1',
        transport: 'ssh',
        host: 'example.com',
        user: 'alice',
        port: 2222,
        label: 'alice@example.com',
        state: 'connected',
      },
    },
  });
});

test('ssh.open rejects malformed payloads before touching the transport', async () => {
  let opened = 0;
  // 真装配模块：动作层拒参数名之外的形状，更细的 SSH 词汇表（host/user/identityFile/
  // password/尺寸）仍由 `normalizeSshOptions` 拒，两层都是"先拒、不碰传输"。
  const connect = new SshConnectService({
    keyStore: { async withPrivateKey() { throw new Error('direct opens never read a managed key'); } },
    hostKeyVerifier: { async verify() { return { changed: false }; } },
    sessionCreator: {
      async openSshTerminal() {
        opened += 1;
        throw new Error('must not be called');
      },
    },
  });
  const { call } = actionHarness({
    services: {
      ssh: {
        async open(request) {
          return connect.open(request);
        },
      },
    },
  });

  // 码按契约钉死：动作参数表拒的是 session/validation-failed；装配模块的 SSH 词汇表拒的
  // 是 ssh/validation-failed。不许二选一——那会放过“哪一层拒的”这件事。
  const invalidPayloads = [
    [null, 'session/validation-failed'],
    [{}, 'session/validation-failed'],
    [{ host: 'h', user: '' }, 'session/validation-failed'],
    [{ host: '', user: 'u' }, 'session/validation-failed'],
    [{ host: '-oProxyCommand=calc', user: 'u' }, 'ssh/validation-failed'],
    [{ host: 'h', user: 'a@b' }, 'ssh/validation-failed'],
    [{ host: 'h', user: 'u', port: 0 }, 'session/validation-failed'],
    [{ host: 'h', user: 'u', port: 65536 }, 'session/validation-failed'],
    [{ host: 'h', user: 'u', port: '22' }, 'session/validation-failed'],
    [{ host: 'h', user: 'u', identityFile: 42 }, 'session/validation-failed'],
    [{ host: 'h', user: 'u', identityFile: 'id\nfile' }, 'ssh/validation-failed'],
    [{ host: 'h', user: 'u', password: 42 }, 'session/validation-failed'],
    [{ host: 'h', user: 'u', password: 'x'.repeat(1025) }, 'ssh/validation-failed'],
  ];

  for (const [payload, expectedCode] of invalidPayloads) {
    const withProject = payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...payload, projectKey: 'test-project' }
      : payload;
    const result = await call('ssh.open', withProject);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, expectedCode, JSON.stringify(payload));
  }
  assert.equal(opened, 0, 'any invalid open must be rejected before the transport');
});

test('ssh.open passes through SSH error codes and reports unavailable or unknown failures', async () => {
  const authFailure = actionHarness({
    services: {
      ssh: {
        async open() {
          throw Object.assign(new Error('Permission denied (publickey)'), { code: 'ssh/auth-failed' });
        },
      },
    },
  });
  const auth = await authFailure.call('ssh.open', { host: 'h', user: 'u', projectKey: 'test-project' });
  assert.equal(auth.ok, false);
  assert.equal(auth.error.code, 'ssh/auth-failed');
  assert.match(auth.error.message, /Permission denied/);

  const genericFailure = actionHarness({
    services: {
      ssh: {
        async open() {
          throw new Error('spawn failed');
        },
      },
    },
  });
  const generic = await genericFailure.call('ssh.open', { host: 'h', user: 'u', projectKey: 'test-project' });
  assert.equal(generic.error.code, 'ssh/terminal-open-failed');

  const noService = actionHarness({ services: {} });
  const unavailable = await noService.call('ssh.open', { host: 'h', user: 'u', projectKey: 'test-project' });
  assert.equal(unavailable.error.code, 'ssh/terminal-open-failed');
});

/* ───────────── 动作面：sessions.close / retry / activate（U13，§4.4 B + §4.1 通则 2） ───────────── */

const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)).toString('base64url');
const GLOBAL = Object.freeze({ level: 'global' });

/**
 * 一个可控的串口会话：`open()`/`close()` 都能按需挂住或失败。
 *
 * 用**真 `SerialLogService`** 跑这三条用例（不是替身）：单飞、`closingFor`、T9 就地重开
 * 现在都在服务里，替身服务测不到它们——那正是上一轮 wiring 用例名不副实的根源。
 */
function controllableSession(options) {
  const state = { current: options.initialState ?? 'disconnected', opens: 0, closes: 0 };
  const session = {
    state,
    async open() {
      state.opens += 1;
      if (options.openGate !== undefined) await options.openGate;
      if (options.openError !== undefined) {
        state.current = 'error';
        throw options.openError;
      }
      state.current = 'connected';
      return session;
    },
    async close() {
      state.closes += 1;
      if (options.closeGate !== undefined) await options.closeGate;
      if (options.closeError !== undefined) {
        state.current = 'error';
        throw options.closeError;
      }
      state.current = 'disconnected';
    },
    getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate }),
    getState: () => state.current,
    clearUnread: () => (options.onClearUnread === undefined ? [] : options.onClearUnread()),
  };
  return session;
}

/** 真服务 + 真 dispatcher（无事件总线：本文件的用例只关心动作结果与副作用）。 */
function surfaceHarness(options = {}) {
  const registry = new SessionRegistry();
  const created = [];
  const service = new SerialLogService({
    createSession: (sessionOptions) => {
      const session = controllableSession({
        ...options,
        id: sessionOptions.id,
        path: sessionOptions.path,
        baudRate: sessionOptions.baudRate,
      });
      created.push(session);
      return session;
    },
    registry,
  });
  if (options.activeSessions !== undefined) service.activeSessions = options.activeSessions;
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service } });
  return {
    service,
    registry,
    created,
    call: (action, params = {}) => dispatcher.dispatch(
      { action, params, client: { kind: 'shell', pid: 1 } },
      { token: ROOT_TOKEN },
    ),
  };
}

/**
 * 会话当前对外状态。`closingFor` 在服务里生效，所以这里读到的就是壳看到的那一个值
 * （`listSessions` 的投影，不是会话内部状态）。
 */
const publicStateOf = (service, sessionId) => service.listSessions({ scope: GLOBAL })
  .find((entry) => entry.id === sessionId)?.state ?? null;

test('sessions.close: second concurrent call joins the in-flight one', async () => {
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const { service, call } = surfaceHarness({ closeGate: gate });

  const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;
  const session = service.getSession(sessionId, { scope: GLOBAL });

  // 两次调用在同一拍发出：第二次到达时服务里第一次的 close() 还挂在那道闸上。
  const first = call('sessions.close', { devSessionId: sessionId });
  await Promise.resolve();
  const second = call('sessions.close', { devSessionId: sessionId });

  openGate();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true, JSON.stringify(a.error));
  assert.equal(b.ok, true, JSON.stringify(b.error));
  assert.deepEqual(a, b, '加入的那次与在飞的那次共用同一个结果');
  assert.deepEqual(a.value, { sessionId, closed: true });
  assert.equal(session.state.closes, 1, '单飞：并发的第二次不许再叠一次关闭');

  // 关完之后再调：已不在注册表，`session/not-found`（§4.4 B 的"成功后再调"）。
  const again = await call('sessions.close', { devSessionId: sessionId });
  assert.equal(again.ok, false);
  assert.equal(again.error.code, 'session/not-found');
  assert.equal(session.state.closes, 1, 'not-found 不触发第二次关闭');
});

test('sessions.retry: only valid from error', async () => {
  // ① 非 error 态一律 sesson/validation-failed 且**零副作用**：I2（open→opening）、
  //    I6（closing→opening）、`opening→opening` 自环（§4.4 B 原话"只对 error 态有效"）。
  for (const state of ['open', 'opening']) {
    const { service, call, created } = surfaceHarness();
    const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    const sessionId = opened.value.session.id;
    const session = created[0];
    // 摆到被测状态：只改会话内部状态，不经过任何动作。
    session.state.current = state === 'open' ? 'connected' : 'connecting';
    assert.equal(publicStateOf(service, sessionId), state);

    const before = { opens: session.state.opens, closes: session.state.closes };
    const result = await call('sessions.retry', { devSessionId: sessionId });
    assert.equal(result.ok, false, `${state} 态不许 retry`);
    assert.equal(result.error.code, 'session/validation-failed', `${state} → opening 是非法迁移`);
    assert.equal(session.state.opens, before.opens, `${state} 态不许真的重开`);
    assert.equal(session.state.closes, before.closes, `${state} 态不许关一次再开`);
  }

  // `closing` 只能由受理关闭产生：挂起一次 close，会话就停在 closing（S9 的读口事实）。
  {
    let releaseClose;
    const gate = new Promise((resolve) => { releaseClose = resolve; });
    const { service, call, created } = surfaceHarness({ closeGate: gate });
    const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
    const sessionId = opened.value.session.id;
    const session = created[0];
    const held = call('sessions.close', { devSessionId: sessionId });
    await Promise.resolve();
    assert.equal(publicStateOf(service, sessionId), 'closing', '受理后读口必须是 closing（S9）');

    const before = { opens: session.state.opens, closes: session.state.closes };
    const rejected = await call('sessions.retry', { devSessionId: sessionId });
    assert.equal(rejected.ok, false, 'closing 态不许 retry');
    assert.equal(rejected.error.code, 'session/validation-failed', 'I6：closing→opening 是非法迁移');
    assert.equal(session.state.opens, before.opens, 'closing 态不许重开');
    assert.equal(session.state.closes, before.closes, 'closing 态不许再关一次');

    releaseClose();
    assert.equal((await held).ok, true, '在飞的那次关闭照常完成');
  }

  // ② 不存在的 id 是 not-found（与"别人的"同形），不是 validation。
  {
    const { call } = surfaceHarness();
    const missing = await call('sessions.retry', { devSessionId: 'nope' });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'session/not-found');
  }

  // ③ error 态可以 retry，且是 **T9 就地重开**：同一 id、同一名字、同一缓冲。
  //    会话第一次 open 失败 → 服务把它摆成 error 但注册表里那条还在（用初始状态直接摆）。
  {
    const { service, registry, call, created } = surfaceHarness({ initialState: 'error' });
    const opened = registry.uniqueId(() => 'serial-log-err');
    const session = controllableSession({ id: opened, path: 'COM3', baudRate: 115200, initialState: 'error' });
    created.push(session);
    registry.add({ devSessionId: opened, role: CHANNEL_ROLE.SERIAL, projectKey: 'project-a', session, meta: {} });
    registry.setName(opened, 'COM3 #1');
    assert.equal(publicStateOf(service, opened), 'error');

    const result = await call('sessions.retry', { devSessionId: opened });
    assert.equal(result.ok, true, JSON.stringify(result.error));
    assert.equal(result.value.session.id, opened, 'T9：同一 id，不是新开一条');
    assert.equal(result.value.session.name, 'COM3 #1', 'T9：同一名字，不消耗新的兜底序号');
    assert.equal(session.state.opens, 1, '就地 session.open() 一次');
    assert.equal(session.state.closes, 0, 'T9 不关旧会话');
    assert.deepEqual(service.listSessions({ scope: GLOBAL }).map((entry) => entry.id), [opened], '注册表里仍只有这一条');
  }
});
/**
 * S9（拆分卡 §3.4）：`closing` 中禁止改名。判据必须落在服务里——上一轮动作层比较的是
 * `projection.state === 'closing'`，而服务根本没有 `closingFor`，那个 `closing` 从来不存在，
 * 于是这条判据是死的（评审探针：close 在飞时改名返回 ok 并发出 E11）。
 */
test('sessions.rename: refused while the session is closing (S9)', async () => {
  let releaseClose;
  const gate = new Promise((resolve) => { releaseClose = resolve; });
  const { service, call } = surfaceHarness({ closeGate: gate });
  const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  const sessionId = opened.value.session.id;

  // 挂起一次 close：会话停在 closing（读口事实，不是动作层猜的）。
  const held = call('sessions.close', { devSessionId: sessionId });
  await Promise.resolve();
  assert.equal(publicStateOf(service, sessionId), 'closing', '受理后读口必须是 closing');

  // S9：closing 中改名被拒，且名字没变。
  const renamed = await call('sessions.rename', { devSessionId: sessionId, name: 'too late' });
  assert.equal(renamed.ok, false, '关闭中不许改名');
  assert.equal(renamed.error.code, 'session/validation-failed', 'M3：关闭中改名沿用既有 validation 码');
  assert.equal(service.listSessions({ scope: GLOBAL })[0].name, 'COM3 #1', '被拒的改名不留痕');

  releaseClose();
  const closed = await held;
  assert.equal(closed.ok, true, '在飞的那次关闭照常完成');
  assert.equal(service.listSessions({ scope: GLOBAL }).length, 0, '已从注册表移除');
});

test('sessions.activate: returns {activeSessionId, unreadCleared} and is idempotent', async () => {
  const clearedCalls = [];
  const byProject = new Map();
  const activeSessions = {
    current: (scope) => byProject.get(scope.projectKey ?? '<global>') ?? null,
    select: (scope, id) => {
      if (id === null || id === undefined) byProject.delete(scope.projectKey ?? '<global>');
      else byProject.set(scope.projectKey ?? '<global>', id);
      return id ?? null;
    },
  };
  const { call } = surfaceHarness({
    activeSessions,
    onClearUnread: () => { clearedCalls.push(1); return []; },
  });

  const opened = await call('serial.open', { path: 'COM3', projectKey: 'test-project' });
  const sessionId = opened.value.session.id;

  const first = await call('sessions.activate', { devSessionId: sessionId });
  assert.equal(first.ok, true, JSON.stringify(first.error));
  assert.deepEqual(Object.keys(first.value).sort(), ['activeSessionId', 'unreadCleared']);
  assert.equal(first.value.activeSessionId, sessionId);
  assert.deepEqual(first.value.unreadCleared, []);

  // 幂等：同值重复调用结果相同且无副作用（不清未读）。
  const clearsBefore = clearedCalls.length;
  const second = await call('sessions.activate', { devSessionId: sessionId });
  assert.deepEqual(second, first, '同值重复调用逐字相同');
  assert.equal(clearedCalls.length, clearsBefore, '同值重复调用不再清未读');

  // B2：禁止用 `devSessionId:null` 清指针或回退到默认/活动指针；必须是显式字符串 id。
  const cleared = await call('sessions.activate', { devSessionId: null });
  assert.equal(cleared.ok, false);
  assert.equal(cleared.error.code, 'session/validation-failed');
  assert.ok([...byProject.values()].includes(sessionId), '被拒的 null 不得改动活动指针');
  const omitted = await call('sessions.activate', {});
  assert.equal(omitted.ok, false);
  assert.equal(omitted.error.code, 'session/validation-failed');
  assert.ok([...byProject.values()].includes(sessionId));

  // 不存在的 id 是 not-found，且不改活动表。
  const missing = await call('sessions.activate', { devSessionId: 'nope' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/not-found');
  assert.equal(activeSessions.current({ projectKey: 'uncategorized' }), null);
});
