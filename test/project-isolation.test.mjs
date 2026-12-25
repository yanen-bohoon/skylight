import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { createSshTerminalTool } from '../host/ssh-tool.js';
import { createSerialLogTool } from '../host/agent-tool.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { actionHarness } from './action-harness.mjs';
import {
  GLOBAL_SCOPE, SCOPE_LEVELS, UNCATEGORIZED_PROJECT_KEY, resolveProjectKey, resolveScope, scopeAllows,
} from '../host/project-scope.js';

/**
 * Project isolation for both halves.
 *
 * The requirement: an agent working in project A must not see — or act on — the
 * devices of project B, neither in `list` nor by guessing an id. The SSH half
 * came first; the serial half shares the same funnel now, so the same rules are
 * asserted here for reads, writes, closes, streams and flashing.
 */

const PROJECT_A = 'project-a';
const PROJECT_B = 'project-b';

function fakeTerminalSession(options) {
  const info = {
    id: options.id,
    transport: 'ssh',
    terminal: true,
    host: options.host,
    user: options.user,
    port: options.port ?? 22,
    label: `${options.user}@${options.host}`,
    state: 'connected',
    cols: options.cols ?? 80,
    rows: options.rows ?? 24,
    altScreen: false,
    title: '',
  };
  return {
    id: options.id,
    transport: 'ssh',
    terminal: true,
    async open() {},
    async close() {},
    subscribe: () => () => {},
    getInfo: () => info,
    getState: () => 'connected',
    getStats: () => ({ totalBytes: 0, totalLines: 0, droppedLines: 0 }),
    getScreenSnapshot: async () => ({ lines: ['prompt$'], cursor: { x: 0, y: 0 }, cols: info.cols, rows: info.rows, altScreen: false, title: '' }),
    getTranscriptLines: () => [{ text: 'prompt$', hostTime: 1 }],
    getInputEvents: () => [],
    subscribeOutput: () => () => {},
    async write() { return { bytesWritten: 0 }; },
    resize: (cols, rows) => ({ cols, rows, changed: true }),
  };
}

function createService() {
  let nextId = 0;
  return new SerialLogService({
    createSshTerminalSession: (options) => fakeTerminalSession(options),
    sshIdFactory: () => `ssh-${++nextId}`,
  });
}

async function openIn(service, projectKey, host) {
  return service.openSshTerminal({ host, user: 'dev', projectKey });
}

/** A serial session double: enough for open/list/close/write/subscribe/flash. */
function fakeSerialSession(options, events) {
  const session = {
    async open() {},
    async close() { events.push(`close:${options.id}`); },
    getInfo: () => ({
      id: options.id,
      path: options.path,
      baudRate: options.baudRate ?? 115200,
      kind: 'native',
      ...options.stableId === undefined ? {} : { stableId: options.stableId },
    }),
    getState: () => 'connected',
    subscribe: () => () => {},
    getSnapshot: () => ({ lines: [{ text: `boot ${options.id}` }] }),
    // wait-online 用它判断「设备已经在线」；假会话始终在线，用例只关心落点。
    async waitForOnline() { return { online: true, state: 'connected' }; },
    async write(data) {
      events.push(`write:${options.id}`);
      return { bytesWritten: Buffer.byteLength(String(data)) };
    },
    async suspendForFlash() {
      events.push(`suspend:${options.id}`);
      return session;
    },
    appendFlashOutput: () => {},
    appendWorkflowEvent: () => {},
    async resumeAfterFlash() {
      events.push(`resume:${options.id}`);
      return session;
    },
  };
  return session;
}

function createSerialService() {
  const events = [];
  let nextSerial = 0;
  let nextSsh = 0;
  const ports = [
    { path: 'COM1', stableId: 'USB\\TEST\\COM1' },
    { path: 'COM2', stableId: 'USB\\TEST\\COM2' },
  ];
  const service = new SerialLogService({
    catalog: { list: async () => ports },
    createSession: (options) => fakeSerialSession(options, events),
    createSshTerminalSession: (options) => fakeTerminalSession(options),
    idFactory: () => `serial-${++nextSerial}`,
    sshIdFactory: () => `ssh-${++nextSsh}`,
  });
  return { service, events };
}

const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });

async function openSerialIn(service, projectKey, path) {
  return service.open({ path, baudRate: 115200, projectKey });
}

test('project scope: an absent key means the default project, never "all projects"', () => {
  assert.equal(resolveProjectKey(undefined), UNCATEGORIZED_PROJECT_KEY);
  assert.equal(resolveProjectKey('   '), UNCATEGORIZED_PROJECT_KEY);
  assert.equal(resolveProjectKey(' project-a '), 'project-a');

  assert.equal(scopeAllows(undefined, UNCATEGORIZED_PROJECT_KEY), true, 'a record without a key is in the default project');
  assert.equal(scopeAllows(PROJECT_A, PROJECT_A), true);
  assert.equal(scopeAllows(PROJECT_A, PROJECT_B), false);
  assert.equal(scopeAllows(PROJECT_A, undefined), false, 'omitting the key must not widen the view');
});

test('project scope: reserved keys and oversized keys are refused', () => {
  for (const bad of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => resolveProjectKey(bad), /not allowed/);
  }
  assert.throws(() => resolveProjectKey('x'.repeat(513)), /too long/);
  assert.throws(() => resolveProjectKey(42), /non-empty string/);
});

test('project scope: listSessions only reports the caller project', async () => {
  const service = createService();
  const a = await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');

  const fromA = service.listSessions({ scope: scopeOf(PROJECT_A) });
  assert.deepEqual(fromA.map((entry) => entry.id), [a.getInfo().id]);

  const fromB = service.listSessions({ scope: scopeOf(PROJECT_B) });
  assert.deepEqual(fromB.map((entry) => entry.id), [b.getInfo().id]);

  assert.equal(service.listSessions({ scope: scopeOf('project-c') }).length, 0);
  assert.equal(service.listSessions({ scope: GLOBAL_SCOPE }).length, 2, 'Host-internal "all" is spelled out');

  await service.dispose();
});

test('project scope: a session id from another project reads as absent', async () => {
  const service = createService();
  const a = await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');

  const idA = a.getInfo().id;
  const idB = b.getInfo().id;

  assert.equal(service.getSshTerminalSession(idA, { scope: scopeOf(PROJECT_A) }), a);
  assert.equal(service.getSshTerminalSession(idB, { scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.getSession(idB, { scope: scopeOf(PROJECT_A) }), null);
  // RFC §1.3：禁止默认最新会话；只返回显式选中的那一条。
  assert.equal(service.getActiveSshTerminalSession({ scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.setActiveSshTerminal(idB, { scope: scopeOf(PROJECT_A) }), false);
  assert.equal(service.setActiveSshTerminal(idA, { scope: scopeOf(PROJECT_A) }), true);
  assert.equal(service.getActiveSshTerminalSession({ scope: scopeOf(PROJECT_A) }), a);
  assert.equal(service.getActiveSshTerminalSession({ scope: scopeOf(PROJECT_B) }), null);
  assert.equal(service.getActiveSshTerminalSession({ scope: scopeOf('project-c') }), null);

  await service.dispose();
});

test('project scope: ssh_terminal list shows only the agent project', async () => {
  const service = createService();
  const a = await openIn(service, PROJECT_A, 'a.example');
  await openIn(service, PROJECT_B, 'b.example');

  const tool = createSshTerminalTool({ service });
  const listedA = await tool.execute({ action: 'list' }, { projectKey: PROJECT_A });
  assert.equal(listedA.ok, true);
  assert.deepEqual(listedA.sessions.map((entry) => entry.id), [a.getInfo().id]);
  assert.equal(listedA.activeSessionId, a.getInfo().id);

  const listedB = await tool.execute({ action: 'list' }, { projectKey: PROJECT_B });
  assert.equal(listedB.sessions.length, 1);
  assert.notEqual(listedB.sessions[0].id, a.getInfo().id);

  const listedDefault = await tool.execute({ action: 'list' }, {});
  assert.deepEqual(listedDefault.sessions, [], 'an agent without a project sees no other project');

  await service.dispose();
});

test('project scope: ssh_terminal cannot read or close another project session by id', async () => {
  const service = createService();
  await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');
  const idB = b.getInfo().id;

  const tool = createSshTerminalTool({ service });

  const snapshot = await tool.execute({ action: 'snapshot', sessionId: idB }, { projectKey: PROJECT_A });
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.error.code, 'ssh/not-found');

  const read = await tool.execute({ action: 'read', sessionId: idB }, { projectKey: PROJECT_A });
  assert.equal(read.ok, false);
  assert.equal(read.error.code, 'ssh/not-found');

  const write = await tool.execute({ action: 'write', sessionId: idB, text: 'ls' }, { projectKey: PROJECT_A });
  assert.equal(write.ok, false);
  assert.equal(write.error.code, 'ssh/not-found');

  const close = await tool.execute({ action: 'close', sessionId: idB }, { projectKey: PROJECT_A });
  assert.equal(close.ok, false);
  assert.equal(close.error.code, 'ssh/not-found');

  assert.equal(service.getSshTerminalSession(idB, { scope: scopeOf(PROJECT_B) }), b, 'the other project session is untouched');

  await service.dispose();
});

test('project scope: an agent cannot attach to another project by omitting the id', async () => {
  const service = createService();
  await openIn(service, PROJECT_B, 'b.example');

  const tool = createSshTerminalTool({ service });
  const snapshot = await tool.execute({ action: 'snapshot' }, { projectKey: PROJECT_A });
  assert.equal(snapshot.ok, false);
  assert.equal(snapshot.error.code, 'ssh/not-found', 'the latest-session fallback must not cross projects');

  await service.dispose();
});

test('project scope: an opened session carries the agent project into its meta', async () => {
  const service = createService();
  // 工具只把作用域交给装配模块；这里把装配入口直接接到假会话服务上。
  const tool = createSshTerminalTool({ service, sshConnect: { open: (options) => service.openSshTerminal(options) } });

  const opened = await tool.execute({ action: 'open', host: 'a.example', user: 'dev' }, { projectKey: PROJECT_A });
  assert.equal(opened.ok, true);

  const listed = service.listSessions({ scope: scopeOf(PROJECT_A) });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].project, PROJECT_A, '投影只出 project，落盘键仍叫 projectKey');

  assert.deepEqual(service.listSessions({ scope: scopeOf(PROJECT_B) }), []);

  await service.dispose();
});

test('project scope: the action terminal surface refuses another project session', async () => {
  const service = createService();
  await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');
  const idB = b.getInfo().id;
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const tokenA = tokenForProject(PROJECT_A);
  const tokenB = tokenForProject(PROJECT_B);

  const input = await call('ssh.write', { sessionId: idB, data: 'x' }, { token: tokenA });
  assert.equal(input.ok, false);
  assert.equal(input.error.code, 'session/not-found');

  const resize = await call('ssh.resize', { sessionId: idB, cols: 100, rows: 40 }, { token: tokenA });
  assert.equal(resize.ok, false);
  assert.equal(resize.error.code, 'session/not-found');

  const own = await call('ssh.resize', { sessionId: idB, cols: 100, rows: 40 }, { token: tokenB });
  assert.equal(own.ok, true, 'the owning project can still act on it');

  await service.dispose();
});

test('project scope: sessions.list never widens when the caller names no project', async () => {
  const service = createService();
  const a = await openIn(service, PROJECT_A, 'a.example');
  await openIn(service, PROJECT_B, 'b.example');
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const tokenA = tokenForProject(PROJECT_A);

  const scoped = await call('sessions.list', {}, { token: tokenA });
  assert.deepEqual(scoped.value.sessions.map((entry) => entry.id), [a.getInfo().id]);
  assert.equal(scoped.value.projectKey, PROJECT_A);

  // 项目令牌永远只能看见绑定项目；没有「未声明就放宽」这条路。
  const projectC = tokenForProject('project-c');
  const empty = await call('sessions.list', {}, { token: projectC });
  assert.deepEqual(empty.value.sessions, []);

  // 项目令牌自称别的项目：授权点当场拒（K3），连列表都不给。
  const wrongClaim = await call('sessions.list', { projectKey: PROJECT_B }, { token: tokenA });
  assert.equal(wrongClaim.ok, false);
  assert.equal(wrongClaim.error.code, 'session/scope-required');

  // 形状错仍是参数错（Δ1：level 只接受 global/project）。
  const wrongType = await call('sessions.list', { scope: { level: 'session' } }, { token: tokenA });
  assert.equal(wrongType.ok, false);
  assert.equal(wrongType.error.code, 'session/validation-failed');

  await service.dispose();
});

test('project scope: a stream subscription is scoped like any other read', async () => {
  const service = createService();
  await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');
  const idB = b.getInfo().id;

  const isNotFound = (error) => error?.code === 'session/not-found';

  assert.throws(
    () => service.subscribe(idB, () => {}, { scope: scopeOf(PROJECT_A) }),
    isNotFound,
    'a guessed session id must not open a stream across projects',
  );
  assert.throws(
    () => service.subscribe(idB, () => {}),
    TypeError,
    'omitting the scope is a bug now, never "every project"',
  );

  const unsubscribe = service.subscribe(idB, () => {}, { scope: scopeOf(PROJECT_B) });
  assert.equal(typeof unsubscribe, 'function', 'the owning project can still stream it');
  unsubscribe();

  await service.dispose();
});

test('migration: default key renamed, SCOPE_LEVELS still has session', () => {
  assert.equal(UNCATEGORIZED_PROJECT_KEY, 'uncategorized');

  // 契约 §8.1 v4-G：`session` 明令不许删——主机侧没有生产者不代表要改常量。
  assert.deepEqual([...SCOPE_LEVELS], ['global', 'project', 'session']);
});

test('project scope: a serial list only reports the caller project', async () => {
  const { service } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  await openSerialIn(service, PROJECT_B, 'COM2');

  assert.deepEqual(
    service.listSessions({ scope: scopeOf(PROJECT_A) }).map((entry) => entry.id),
    [a.getInfo().id],
  );
  assert.deepEqual(service.listSessions({ scope: scopeOf('project-c') }), []);
  assert.equal(service.listSessions({ scope: GLOBAL_SCOPE }).length, 2, 'Host-internal "all" is spelled out');

  await service.dispose();
});

test('project scope: a serial session id from another project reads as absent', async () => {
  const { service } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  const b = await openSerialIn(service, PROJECT_B, 'COM2');
  const idA = a.getInfo().id;
  const idB = b.getInfo().id;

  assert.equal(service.getSession(idB, { scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.findSerialSession({ sessionId: idB, scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.findSerialSession({ sessionId: idA, scope: scopeOf(PROJECT_A) }), a);
  // RFC §1.3：没有显式 sessionId / stableId 就没有目标，绝不按「最新会话」兜底。
  assert.equal(service.findSerialSession({ scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.findSerialSession({ scope: scopeOf(PROJECT_B) }), null);
  assert.equal(service.findSerialSession({ stableId: 'nope', scope: scopeOf('project-c') }), null);

  await service.dispose();
});

test('project scope: a serial lookup without a scope is a TypeError, not a default project', async () => {
  const { service } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  const id = a.getInfo().id;

  assert.throws(() => service.listSessions(), TypeError);
  assert.throws(() => service.getSession(id), TypeError);
  assert.throws(() => service.getSshTerminalSession(id), TypeError);
  assert.throws(() => service.findSerialSession({ sessionId: id }), TypeError);
  assert.throws(() => service.findSerialSession({}), TypeError);
  assert.throws(() => service.subscribe(id, () => {}), TypeError);
  assert.equal(typeof service.setConsumerBackpressure, 'undefined', '迫使串口暂停的入口已删除');
  await assert.rejects(service.close(id), TypeError);
  await assert.rejects(service.write(id, 'x'), TypeError);
  await assert.rejects(service.withFlashSuspended('flash', async () => ({ ok: true })), TypeError);
  assert.notEqual(service.getSession(id, { scope: GLOBAL_SCOPE }), null, 'nothing was closed by the failures');

  await service.dispose();
});

test('project scope: findSerialSession never returns an SSH terminal', async () => {
  const { service } = createSerialService();
  const terminal = await openIn(service, PROJECT_A, 'a.example');
  const sshId = terminal.getInfo().id;

  assert.equal(service.findSerialSession({ sessionId: sshId, scope: scopeOf(PROJECT_A) }), null);
  assert.equal(service.findSerialSession({ scope: scopeOf(PROJECT_A) }), null, 'no serial session in this project');

  await service.dispose();
});

test('project scope: serial close and write stay inside the caller project', async () => {
  const { service, events } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  const b = await openSerialIn(service, PROJECT_B, 'COM2');
  const idA = a.getInfo().id;
  const idB = b.getInfo().id;

  assert.equal(await service.close(idB, { scope: scopeOf(PROJECT_A) }), false, 'out of scope reads as unknown');
  await assert.rejects(service.write(idB, 'x', { scope: scopeOf(PROJECT_A) }), (error) => error.code === 'session/not-found');
  assert.notEqual(service.getSession(idB, { scope: scopeOf(PROJECT_B) }), null, 'the other project session is untouched');

  await service.write(idA, 'x', { scope: scopeOf(PROJECT_A) });
  assert.equal(await service.close(idA, { scope: scopeOf(PROJECT_A) }), true);
  assert.deepEqual(events.filter((event) => event.startsWith('write:')), [`write:${idA}`]);

  await service.dispose();
});

test('project scope: the action serial surface refuses another project session', async () => {
  const { service } = createSerialService();
  await openSerialIn(service, PROJECT_A, 'COM1');
  const b = await openSerialIn(service, PROJECT_B, 'COM2');
  const idB = b.getInfo().id;
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const tokenA = tokenForProject(PROJECT_A);
  const tokenB = tokenForProject(PROJECT_B);

  const close = await call('sessions.close', { sessionId: idB }, { token: tokenA });
  assert.equal(close.ok, false);
  assert.equal(close.error.code, 'session/not-found');

  const write = await call('serial.write', { sessionId: idB, data: 'x' }, { token: tokenA });
  assert.equal(write.ok, false);
  assert.equal(write.error.code, 'session/not-found');

  const own = await call('serial.write', { sessionId: idB, data: 'x' }, { token: tokenB });
  assert.equal(own.ok, true, 'the owning project can still write');

  const ownClose = await call('sessions.close', { sessionId: idB }, { token: tokenB });
  assert.equal(ownClose.ok, true);

  await service.dispose();
});

test('project scope: close cannot close an SSH terminal of another project', async () => {
  const { service } = createSerialService();
  await openIn(service, PROJECT_A, 'a.example');
  const b = await openIn(service, PROJECT_B, 'b.example');
  const idB = b.getInfo().id;
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const tokenA = tokenForProject(PROJECT_A);
  const tokenB = tokenForProject(PROJECT_B);

  const denied = await call('sessions.close', { sessionId: idB }, { token: tokenA });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'session/not-found');
  assert.equal(
    service.getSshTerminalSession(idB, { scope: scopeOf(PROJECT_B) }),
    b,
    'close is a shared entry, so the SSH half must be isolated too',
  );

  const allowed = await call('sessions.close', { sessionId: idB }, { token: tokenB });
  assert.equal(allowed.ok, true);

  await service.dispose();
});

test('project scope: a serial stream subscription is scoped like any other read', async () => {
  const { service } = createSerialService();
  await openSerialIn(service, PROJECT_A, 'COM1');
  const b = await openSerialIn(service, PROJECT_B, 'COM2');
  const idB = b.getInfo().id;
  const isNotFound = (error) => error?.code === 'session/not-found';

  assert.throws(
    () => service.subscribe(idB, () => {}, { scope: scopeOf(PROJECT_A) }),
    isNotFound,
    'a guessed serial id must not open a stream across projects',
  );

  const unsubscribe = service.subscribe(idB, () => {}, { scope: scopeOf(PROJECT_B) });
  assert.equal(typeof unsubscribe, 'function', 'the owning project can still stream its serial lines');
  unsubscribe();

  await service.dispose();
});

test('project scope: wait-online lands the new session in the caller project', async () => {
  const { service } = createSerialService();
  const resolveCallerScope = (dshSessionId) => (dshSessionId === 'dsh-a' ? PROJECT_A : null);
  const tool = createSerialSessionTool({ service, resolveCallerScope });
  const exec = { session: { id: 'dsh-a' } };

  const first = await tool.execute(
    { action: 'wait-online', stableId: 'stable-a' },
    exec,
  );
  assert.equal(first.ok, true);
  assert.equal(first.created, true);
  const id = first.session.id;
  assert.deepEqual(
    service.listSessions({ scope: scopeOf(PROJECT_A) }).map((entry) => entry.id),
    [id],
    'the session the agent opened is visible in the agent project',
  );
  assert.equal(service.listSessions({ scope: scopeOf('project-c') }).length, 0);

  const statusWithoutId = await tool.execute({ action: 'status' }, exec);
  assert.equal(statusWithoutId.session, null, '未显式给 sessionId 不默认最新会话');
  const status = await tool.execute({ action: 'status', sessionId: id }, exec);
  assert.equal(status.session?.id, id, 'status sees the session wait-online just opened');
  const written = await tool.execute({ action: 'write', sessionId: id, data: 'x' }, exec);
  assert.equal(written.ok, true, 'write can reach the session wait-online just opened');

  const second = await tool.execute(
    { action: 'wait-online', stableId: 'stable-a' },
    exec,
  );
  assert.equal(second.created, false, 'a second wait-online reuses the session instead of opening another');
  assert.equal(second.session.id, id);
  assert.equal(service.listSessions({ scope: scopeOf(PROJECT_A) }).length, 1);

  await service.dispose();
});

test('project scope: flashing picks the session of the caller project', async () => {
  const { service, events } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  await openSerialIn(service, PROJECT_B, 'COM2');
  const idA = a.getInfo().id;
  const calls = [];
  const tool = createSerialFlashTool({
    service,
    processRunner: async (command, args) => {
      calls.push({ command, args });
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff', stderr: '' };
    },
    fileSystem: { stat: async () => ({ isFile: () => true, size: 1 }), readFile: async () => Buffer.from('x') },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
  });

  const result = await tool.execute({ action: 'probe', sessionId: idA, portPath: 'COM1' }, { scope: scopeOf(PROJECT_A) });
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.equal(result.port, 'COM1');
  assert.deepEqual(calls.map((call) => call.args[call.args.indexOf('--port') + 1]), ['COM1']);
  assert.ok(events.includes(`suspend:${idA}`), 'the window opened on the caller project session');
  assert.ok(!events.includes('suspend:serial-2'), 'the other project session was never touched');

  const blocked = await tool.execute({ action: 'probe', sessionId: idA }, { scope: scopeOf('project-c') });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'session/not-found', 'no silent stand-in from another project');

  const noId = await tool.execute({ action: 'probe' }, { scope: scopeOf(PROJECT_A) });
  assert.equal(noId.ok, false);
  assert.equal(noId.error.code, 'flash/session-required', 'no implicit latest-session selection');

  await service.dispose();
});

test('project scope: the serial tools resolve the caller project from the execution context', async () => {
  const { service } = createSerialService();
  const a = await openSerialIn(service, PROJECT_A, 'COM1');
  await openSerialIn(service, PROJECT_B, 'COM2');
  const idA = a.getInfo().id;
  const resolveCallerScope = (dshSessionId) => (dshSessionId === 'dsh-a' ? PROJECT_A : null);

  const sessionTool = createSerialSessionTool({ service, resolveCallerScope });
  const status = await sessionTool.execute({ action: 'status', sessionId: idA }, { session: { id: 'dsh-a' } });
  assert.equal(status.session.id, idA);
  const listed = await sessionTool.execute({ action: 'list' }, { session: { id: 'dsh-a' } });
  assert.deepEqual(listed.sessions.map((entry) => entry.id), [idA]);

  const logTool = createSerialLogTool({ service, resolveCallerScope });
  const read = await logTool.execute({ action: 'tail', sessionId: idA }, { session: { id: 'dsh-a' } });
  assert.equal(read.ok, true);
  assert.equal(read.session.id, idA);

  const crossProject = await sessionTool.execute({ action: 'status', sessionId: idA }, { session: { id: 'dsh-unknown' } });
  assert.equal(crossProject.session, null, 'an unknown caller does not borrow another project session');

  await service.dispose();
});

