import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ERROR_CODE_FAMILIES,
  SERVICE_ERROR_PREFIXES,
  SSH_TERMINAL_CODE_FAMILIES,
  errorMessage,
  executionSessionMeta,
  operationErrorMessage,
  failure,
  serviceErrorCode,
  sessionInfo,
  sessionState,
  sessionStats,
  snapshotOf,
} from '../host/operation-result.js';
import { createSshTerminalTool } from '../host/ssh-tool.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { SerialLogService } from '../host/serial-service.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';

test('operationErrorMessage: the close timeout carries user-facing copy, other codes stay raw', () => {
  const timeout = Object.assign(new Error('Serial port close timed out; the operating system still holds the handle'), {
    code: 'session/close-timeout',
  });
  assert.match(operationErrorMessage(timeout), /驱动仍握有串口句柄/);
  assert.match(operationErrorMessage(timeout), /重新插拔设备/);

  // Everything else keeps the Host's own wording: only codes the panel cannot
  // explain get curated copy, and this is not a place to hide real messages.
  const offline = Object.assign(new Error('设备的 USB 连接断开'), { code: 'device/offline' });
  assert.equal(operationErrorMessage(offline), '设备的 USB 连接断开');
  assert.equal(operationErrorMessage(new Error('Opening COM3: Access denied')), 'Opening COM3: Access denied');
  assert.equal(operationErrorMessage('boom'), 'boom');
});

test('serviceErrorCode: every Host-owned prefix survives', () => {
  for (const prefix of SERVICE_ERROR_PREFIXES) {
    const error = Object.assign(new Error('boom'), { code: `${prefix}example` });
    assert.equal(serviceErrorCode(error, 'fallback'), `${prefix}example`, prefix);
  }
});

test('serviceErrorCode: device/ and terminal/ reach every surface', () => {
  // The regression this module exists for: ssh-tool's allowlist dropped
  // `device/`, and session-tool's dropped `terminal/`. The same service error
  // therefore kept its code on one surface and lost it on another.
  assert.equal(serviceErrorCode({ code: 'device/offline' }, 'fallback'), 'device/offline');
  assert.equal(serviceErrorCode({ code: 'terminal/busy' }, 'fallback'), 'terminal/busy');
  assert.equal(serviceErrorCode({ code: 'flash/resume-failed' }, 'fallback'), 'flash/resume-failed');
});

test('serviceErrorCode: foreign codes become the fallback', () => {
  assert.equal(serviceErrorCode(Object.assign(new Error('x'), { code: 'ENOENT' }), 'fallback'), 'fallback');
  assert.equal(serviceErrorCode({ code: 42 }, 'fallback'), 'fallback');
  assert.equal(serviceErrorCode({ code: '' }, 'fallback'), 'fallback');
  assert.equal(serviceErrorCode(null, 'fallback'), 'fallback');
  assert.equal(serviceErrorCode(undefined, 'fallback'), 'fallback');
  assert.equal(serviceErrorCode(new Error('no code'), 'fallback'), 'fallback');
});

test('serviceErrorCode: prefixes can be narrowed for a smaller vocabulary', () => {
  const sshOnly = Object.freeze(['ssh/']);
  assert.equal(serviceErrorCode({ code: 'ssh/key-missing' }, 'fallback', sshOnly), 'ssh/key-missing');
  assert.equal(serviceErrorCode({ code: 'session/not-found' }, 'fallback', sshOnly), 'fallback');
});

test('ERROR_CODE_FAMILIES: 族是前缀集合，SSH 终端认 ssh 与 session 两族', () => {
  // main 的四键不动；U2 只追加 host、logs 两键（terminal/flash/tool 整族透传，不建键）。
  for (const family of ['device', 'port', 'session', 'ssh']) {
    assert.ok(Array.isArray(ERROR_CODE_FAMILIES[family]) && ERROR_CODE_FAMILIES[family].length > 0, family);
    for (const prefix of ERROR_CODE_FAMILIES[family]) assert.match(prefix, /^\w+\/$/, `${family}: ${prefix}`);
  }
  // 一次 SSH 终端操作可能来自会话层，也可能来自传输层：两族都要，别的不要。
  assert.deepEqual([...SSH_TERMINAL_CODE_FAMILIES].sort(), ['session/', 'ssh/']);
});

test('SSH_TERMINAL_CODE_FAMILIES: 保留/丢弃的判断与 RPC 里那四段内联判断逐条一致', () => {
  const codes = ['ssh/auth-failed', 'ssh/host-key-verification-failed', 'session/closed', 'session/not-found',
    'device/offline', 'port/not-found', 'flash/device-lost', 'ENOENT', '', 'ssh/', 42, undefined, null];
  for (const code of codes) {
    // 改前：`typeof code === 'string' && (code.startsWith('ssh/') || code.startsWith('session/'))`
    const before = typeof code === 'string' && (code.startsWith('ssh/') || code.startsWith('session/'));
    const after = serviceErrorCode({ code }, 'fallback', SSH_TERMINAL_CODE_FAMILIES);
    assert.equal(after !== 'fallback', before, String(code));
  }
});

test('SSH_TERMINAL_CODE_FAMILIES: ssh 终端动作把会话层与传输层的码都原样交给调用方', async () => {
  for (const code of ['session/closed', 'ssh/auth-failed']) {
    const { call } = actionHarness({
      services: {
        sessions: {
          getSshTerminalSession: id => ({ getInfo: () => ({ id, transport: 'ssh' }) }),
          async writeTerminalInput() {
            throw Object.assign(new Error(`boom ${code}`), { code });
          },
        },
      },
    });
    const result = await call('ssh.write', { sessionId: 'ssh-terminal-1', data: 'x' });
    assert.equal(result.ok, false, code);
    assert.equal(result.error.code, code);
  }
});

test('SERVICE_ERROR_PREFIXES: the original seven keep their order, host/ and logs/ are appended', () => {
  assert.deepEqual(SERVICE_ERROR_PREFIXES, [
    'session/',
    'port/',
    'device/',
    'ssh/',
    'terminal/',
    'flash/',
    'tool/',
    'host/',
    'logs/',
  ]);
  assert.equal(SERVICE_ERROR_PREFIXES.length, 9);
});

test('ERROR_CODE_FAMILIES: the original four are untouched, host and logs are added', () => {
  assert.deepEqual(ERROR_CODE_FAMILIES.session, ['session/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.ssh, ['ssh/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.device, ['device/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.port, ['port/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.host, ['host/']);
  assert.deepEqual(ERROR_CODE_FAMILIES.logs, ['logs/']);
  assert.deepEqual(Object.keys(ERROR_CODE_FAMILIES).sort(), ['device', 'host', 'logs', 'port', 'session', 'ssh']);
  // 整族透传的三个族不建键：它们靠 SERVICE_ERROR_PREFIXES 直接放行。
  for (const family of ['terminal', 'flash', 'tool']) {
    assert.equal(family in ERROR_CODE_FAMILIES, false, family);
  }
});

test('serviceErrorCode: host/ and logs/ are host-owned codes, not fallbacks', () => {
  // host/ 全是新码；logs/* 过去被降级成 session/prune-failed 之类的兜底。
  assert.equal(serviceErrorCode({ code: 'host/shutting-down' }, 'fallback'), 'host/shutting-down');
  assert.equal(serviceErrorCode({ code: 'host/unauthorized' }, 'fallback'), 'host/unauthorized');
  for (const code of [
    'logs/drain-timeout',
    'logs/delete-failed',
    'logs/read',
    'logs/sessions',
    'logs/target-missing',
    'logs/unsafe-path',
  ]) {
    assert.equal(serviceErrorCode({ code }, 'fallback'), code, code);
  }
  // 收窄到族键后，跨族仍降级。
  assert.equal(serviceErrorCode({ code: 'logs/read' }, 'fallback', ERROR_CODE_FAMILIES.host), 'fallback');
  assert.equal(serviceErrorCode({ code: 'host/unauthorized' }, 'fallback', ERROR_CODE_FAMILIES.logs), 'fallback');
});

test('session projections answer null instead of throwing on a foreign object', () => {
  const session = {
    getInfo: () => ({ id: 'session-1' }),
    getState: () => 'connected',
    getStats: () => ({ lines: 3 }),
    getSnapshot: () => ({ lines: [] }),
  };

  assert.deepEqual(sessionInfo(session), { id: 'session-1' });
  assert.equal(sessionState(session), 'connected');
  assert.deepEqual(sessionStats(session), { lines: 3 });
  assert.deepEqual(snapshotOf(session), { lines: [] });

  for (const empty of [null, undefined, {}, 'not a session']) {
    assert.equal(sessionInfo(empty), null);
    assert.equal(sessionState(empty), null);
    assert.equal(sessionStats(empty), null);
    assert.equal(snapshotOf(empty), null);
  }
});

test('executionSessionMeta: takes the first non-empty alias and trims it', () => {
  assert.deepEqual(
    executionSessionMeta({ sessionId: '  dsh-1  ', projectKey: ' /repo ' }),
    { channel: 'tool', dshSessionId: 'dsh-1', projectKey: '/repo' },
  );

  // The nested DSH shape, and the workspace/cwd aliases.
  assert.deepEqual(
    executionSessionMeta({ session: { id: 'nested-1', workspace: '/w' } }),
    { channel: 'tool', dshSessionId: 'nested-1', projectKey: '/w' },
  );

  // Blank strings are skipped rather than trimmed to ''.
  assert.deepEqual(
    executionSessionMeta({ sessionId: '   ', agentSessionId: 'agent-2', workspace: '  ', cwd: '/c' }),
    { channel: 'tool', dshSessionId: 'agent-2', projectKey: '/c' },
  );

  // A real DSH tool execution carries the Agent and its Session here.
  assert.deepEqual(
    executionSessionMeta({ agent: { session: { id: 'agent-session-1', header: { cwd: 'C:/work/a' } } } }),
    { channel: 'tool', dshSessionId: 'agent-session-1', projectKey: 'C:/work/a' },
  );

  // Nothing to report still carries the origin.
  assert.deepEqual(executionSessionMeta(), { channel: 'tool' });
  assert.deepEqual(executionSessionMeta(null), { channel: 'tool' });
});

test('errorMessage: reads a thrown value without assuming it is an Error', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom');
  assert.equal(errorMessage('plain'), 'plain');
  assert.equal(errorMessage(undefined), 'undefined');
});

test('failure: the bare envelope has no details key', () => {
  const result = failure('session/not-found', 'nothing is open');

  assert.deepEqual(result, { ok: false, error: { code: 'session/not-found', message: 'nothing is open' } });
  assert.equal('details' in result.error, false);
});

test('failure: details stay inside the error, everything else lands on the result', () => {
  const withDetails = failure('terminal/busy', 'busy', { details: { queueLength: 2 } });
  assert.deepEqual(withDetails.error, { code: 'terminal/busy', message: 'busy', details: { queueLength: 2 } });
  assert.equal('queueLength' in withDetails, false);

  const withExtra = failure('device/offline', 'offline', { state: 'waiting-device', session: { id: 's1' } });
  assert.deepEqual(withExtra, {
    ok: false,
    error: { code: 'device/offline', message: 'offline' },
    state: 'waiting-device',
    session: { id: 's1' },
  });
  assert.equal('details' in withExtra.error, false);

  const both = failure('device/timeout', 'timed out', { details: { elapsedMs: 10 }, state: 'error' });
  assert.deepEqual(both, {
    ok: false,
    error: { code: 'device/timeout', message: 'timed out', details: { elapsedMs: 10 } },
    state: 'error',
  });
});

test('failure: a non-object details value is dropped instead of serialised', () => {
  for (const details of [undefined, null, 'text', 42, true]) {
    const result = failure('ssh/wait-failed', 'failed', { details });
    assert.equal('details' in result.error, false, String(details));
  }
});

test('ssh_terminal: a device/ code from the service reaches the caller', async () => {
  const tool = createSshTerminalTool({
    service: {},
    sshConnect: {
      async open() {
        throw Object.assign(new Error('the device went away'), { code: 'device/offline' });
      },
    },
  });

  const result = await tool.execute({ action: 'open', host: 'h', user: 'u' }, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/offline');
});

test('serial_session: a terminal/ code from the service reaches the caller', async () => {
  const session = { getInfo: () => ({ id: 'serial-log-1', state: 'connected' }) };
  const tool = createSerialSessionTool({
    service: {
      findSerialSession: () => session,
      getSession: () => session,
      async close() {
        throw Object.assign(new Error('the agent still holds this terminal'), { code: 'terminal/busy' });
      },
    },
  });

  const result = await tool.execute({ action: 'close', sessionId: 'serial-log-1' }, {});

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'terminal/busy');
});

/**
 * U14：`serial.snapshot` 的行对象**原样透传**（§4.4 C）——动作层不重拼 `source`/`kind`，
 * 只按 `maxLines` 截尾。真 `SerialLogService` + 真 `SerialSession` + 假串口。
 */
const SNAPSHOT_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 5 + 9) & 0xff)).toString('base64url');

class SnapshotTransport {
  constructor() {
    this.dataListener = null;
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

  async write() {
    return { bytesWritten: 0 };
  }

  emitData(chunk) {
    this.dataListener?.(chunk);
  }
}

test('serial.snapshot: line objects pass through untouched', async () => {
  const transports = [];
  const service = new SerialLogService({
    transportFactory: () => {
      const transport = new SnapshotTransport();
      transports.push(transport);
      return transport;
    },
  });
  const clients = new ClientRegistry({ rootToken: SNAPSHOT_ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service } });
  const request = (action, params) => ({ action, params, client: { kind: 'shell', pid: 1 } });

  const opened = await dispatcher.dispatch(request('serial.open', { path: 'COM3', baudRate: 115200 }), { token: SNAPSHOT_ROOT_TOKEN });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.id;
  transports[0].emitData('alpha\nbeta\ngamma\n');

  // 收行经合并定时器落账：轮询到 3 行为止。
  let snapshot = null;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    snapshot = await dispatcher.dispatch(request('serial.snapshot', { sessionId }), { token: SNAPSHOT_ROOT_TOKEN });
    assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
    if (snapshot.value.lines.length === 3) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  const session = service.getSession(sessionId, { scope: GLOBAL_SCOPE });
  assert.notEqual(session, null);
  // 行对象逐字段与账本一致：动作层没有改名、没有增删字段、没有另立 source/kind 口径。
  assert.deepEqual(snapshot.value.lines, session.getSnapshot().lines);
  assert.equal(snapshot.value.lines.length, 3);
  assert.deepEqual(snapshot.value.stats, session.getStats(), 'stats 也原样带出');

  // `maxLines` 只截尾：取最后 2 行，行对象本身仍原样。
  const tailed = await dispatcher.dispatch(request('serial.snapshot', { sessionId, maxLines: 2 }), { token: SNAPSHOT_ROOT_TOKEN });
  assert.equal(tailed.ok, true, JSON.stringify(tailed));
  assert.deepEqual(tailed.value.lines, snapshot.value.lines.slice(-2), 'maxLines 截尾，不改变行对象');
});
