import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';
import { SerialLogService } from '../host/serial-service.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import { createSerialLogRpcHandler } from '../host/rpc.js';
import { GLOBAL_SCOPE, resolveScope } from '../host/project-scope.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { waitFor } from './client-harness.mjs';

/**
 * 会话级 RPC 的调用方作用域回归。
 *
 * 真 `SerialLogService` + 真 `createSerialLogRpcHandler` + 真 `SerialLogModel`：
 * 客户端点「断开」必须真的把 Host 上的会话关掉，下一次 `session/list` 轮询不能再把它
 * 列回来；别的项目的会话仍然关不掉、写不进。
 */

const PROJECT_A = 'C:/workspace/proj-a';
const PROJECT_B = 'C:/workspace/proj-b';
const scopeA = resolveScope({ level: 'project', projectKey: PROJECT_A });
const scopeB = resolveScope({ level: 'project', projectKey: PROJECT_B });
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff)).toString('base64url');

function createStorage() {
  const map = new Map();
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: key => map.delete(key),
  };
}

function workingPort() {
  const port = new EventEmitter();
  port.isOpen = false;
  port.written = [];
  port.open = (callback) => {
    port.isOpen = true;
    callback(null);
  };
  port.set = (_options, callback) => { callback(null); };
  port.flush = (callback) => { callback(null); };
  port.close = (callback) => {
    if (!port.isOpen) {
      callback?.(null);
      return;
    }
    port.isOpen = false;
    callback?.(null);
    port.emit('close');
  };
  port.write = (buffer, callback) => {
    port.written.push(Buffer.from(buffer));
    callback?.(null);
    return true;
  };
  port.destroy = () => {};
  return port;
}

function createHost(resolveCallerScope, { sshArchiveStore } = {}) {
  const ports = [];
  const service = new SerialLogService({
    ...(sshArchiveStore === undefined ? {} : { sshArchiveStore }),
    transportFactory: options => new SerialPortTransport({
      ...options,
      portFactory: () => {
        const port = workingPort();
        ports.push(port);
        return port;
      },
      nativePurge: () => false,
      closeTimeoutMs: 50,
    }),
  });
  const handler = createSerialLogRpcHandler({
    service,
    catalog: { list: async () => [] },
    resolveCallerScope,
    logger: { warn() {} },
  });
  return { service, handler, ports };
}

function memoryArchiveStore(initial = []) {
  const archives = new Map(initial.map(archive => [archive.sessionId, archive]));
  return {
    archives,
    async record(value) {
      archives.set(value.sessionId, value);
    },
    async get(sessionId) {
      return archives.get(sessionId) ?? null;
    },
  };
}

function makeArchive(sessionId, projectKey, overrides = {}) {
  return {
    sessionId,
    host: 'h',
    user: 'u',
    port: 22,
    name: sessionId,
    label: `u@h:${sessionId}`,
    profileId: '',
    identityFile: '',
    origin: 'human',
    dshSessionId: null,
    projectKey,
    createdAt: 900,
    closedAt: 1000,
    cols: 80,
    rows: 24,
    title: '',
    ansi: '',
    lines: [{ text: 'hello', hostTime: 950, source: 'terminal', kind: 'output' }],
    inputEvents: [],
    ...overrides,
  };
}

function historyStoreWith(entry) {
  const store = new SerialLogHistoryStore(createStorage());
  store.remember(entry);
  return store;
}

function createModelWithHost(host, dshSessionId, options = {}) {
  const calls = [];
  const call = endpoint => (payload, signal) => {
    // Handler 会就地把派生出的 projectKey 写进 payload；先留一份客户端真正发出的副本。
    calls.push({ endpoint, payload: payload !== null && typeof payload === 'object' ? { ...payload } : payload });
    return host.handler(endpoint, payload, signal, {});
  };
  const socket = { addEventListener() {}, close() {} };
  const seam = {
    rpc: async () => ({ ok: false, error: { code: 'transport/not-connected', message: 'test seam' } }),
    events: () => ({ socket, close() {} }),
    stream: () => ({ socket, close() {} }),
  };
  const model = new SerialLogModel({
    portModel: {
      getSnapshot: () => ({
        status: 'ready', ports: [], error: null, selectedStableId: null, lastUpdated: null,
      }),
      subscribe: () => () => {},
      refresh: () => {},
    },
    openSession: call('session/open'),
    closeSession: call('session/close'),
    writeSession: call('session/write'),
    listSessions: call('session/list'),
    getCurrentSession: call('session/current'),
    terminalInput: call('ssh/terminal/input'),
    terminalResize: call('ssh/terminal/resize'),
    terminalActive: call('ssh/terminal/active'),
    terminalArchive: call('ssh/terminal/archive'),
    terminalArchiveNow: call('ssh/terminal/archive-now'),
    sshTerminalOpen: call('ssh/terminal/open'),
    dshSessionId,
    transport: seam,
    settingsStore: options.settingsStore ?? new SerialLogSettingsStore(createStorage()),
    historyStore: options.historyStore ?? new SerialLogHistoryStore(createStorage()),
    now: () => 1000,
  });
  return { model, calls };
}

test('E2E scope: close really closes on the Host and the next poll does not re-list it', async (t) => {
  const host = createHost(id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null));
  t.after(async () => { await host.service.dispose(); });

  const opened = await host.handler('session/open', {
    path: 'COM18',
    baudRate: 115200,
    dshSessionId: 'dsh-a',
  }, undefined, {});
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;
  assert.deepEqual(host.service.listSessions({ scope: scopeA }).map(entry => entry.id), [sessionId]);

  const { model, calls } = createModelWithHost(host, 'dsh-a');
  t.after(() => model.dispose());

  await model.refreshSessions();
  assert.deepEqual(model.getSnapshot().sessions.map(session => session.id), [sessionId]);
  const firstList = calls.find(call => call.endpoint === 'session/list');
  assert.deepEqual(
    firstList.payload,
    { scopeLevel: 'project', dshSessionId: 'dsh-a' },
    'the first list has no Host-reported key yet and must not invent one',
  );

  // Host 报回项目键后，后续请求同时带上 projectKey 与 dshSessionId。
  await model.refreshSessions();
  const listCalls = calls.filter(call => call.endpoint === 'session/list');
  assert.deepEqual(listCalls.at(-1).payload, {
    scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  });

  const written = await model.writeSession(sessionId, { text: 'ping' });
  assert.equal(written.ok, true, JSON.stringify(written));
  assert.equal(written.value.bytesWritten, 6);
  assert.equal(host.ports.at(-1).written.length, 1, 'write must really reach the transport');

  const closed = await model.closeSession(sessionId);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  const closeCall = calls.find(call => call.endpoint === 'session/close');
  assert.deepEqual(closeCall.payload, {
    sessionId, scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  });
  assert.equal(host.service.listSessions({ scope: GLOBAL_SCOPE }).length, 0, 'Host must really remove it');
  assert.equal(host.service.getSession(sessionId, { scope: GLOBAL_SCOPE }), null);

  // 回归点：轮询重新拉列表，已关闭的会话不能又被列回来（旧实现就是这样“自动再拉起”）。
  await model.refreshSessions();
  assert.deepEqual(model.getSnapshot().sessions, []);
  await waitFor(() => model.getSnapshot().sessions.length === 0, { timeout: 500 });
});

test('E2E scope: another project still cannot close or write the session', async (t) => {
  const host = createHost(id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null));
  t.after(async () => { await host.service.dispose(); });

  const opened = await host.handler('session/open', {
    path: 'COM15',
    baudRate: 115200,
    dshSessionId: 'dsh-b',
  }, undefined, {});
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const otherId = opened.value.session.id;

  const fromA = {
    sessionId: otherId, scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  };
  const deniedClose = await host.handler('session/close', fromA, undefined, {});
  assert.equal(deniedClose.ok, false);
  assert.equal(deniedClose.error.code, 'session/not-found');

  const deniedWrite = await host.handler('session/write', {
    ...fromA, data: 'x', encoding: 'utf8',
  }, undefined, {});
  assert.equal(deniedWrite.ok, false);
  assert.equal(deniedWrite.error.code, 'session/not-found');

  assert.deepEqual(
    host.service.listSessions({ scope: scopeB }).map(entry => entry.id),
    [otherId],
    'the other project session must remain untouched',
  );

  const ownClose = await host.handler('session/close', {
    sessionId: otherId, scopeLevel: 'project', projectKey: PROJECT_B, dshSessionId: 'dsh-b',
  }, undefined, {});
  assert.equal(ownClose.ok, true, JSON.stringify(ownClose));
});

test('shell actions: extra client scope fields are ignored, not rejected', async (t) => {
  const archiveStore = memoryArchiveStore([makeArchive('ssh-archive-1', 'uncategorized')]);
  const service = new SerialLogService({
    sshArchiveStore: archiveStore,
    createSession: (options) => {
      let state = 'disconnected';
      const session = {
        async open() { state = 'connected'; return session; },
        async close() { state = 'disconnected'; },
        getInfo: () => ({ id: options.id, path: options.path, baudRate: options.baudRate }),
        getState: () => state,
        async write(data) { return { bytesWritten: Buffer.byteLength(String(data)) }; },
        subscribe: () => () => {},
        getSnapshot: () => ({ lines: [] }),
        dispose: async () => {},
      };
      return session;
    },
  });
  t.after(async () => { await service.dispose(); });

  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({
    clientRegistry: registry,
    services: {
      sessions: service,
      logs: {
        archive: {
          settings: { retentionDays: 3 },
          listSessions: () => [],
        },
      },
    },
  });
  const call = (action, params) => dispatcher.dispatch(
    { action, params, client: { kind: 'shell', pid: 1 } },
    { token: ROOT_TOKEN },
  );
  const scopeFields = { scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a' };

  const opened = await call('serial.open', { path: 'COM3', baudRate: 115200, ...scopeFields });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionId = opened.value.session.id;

  const written = await call('serial.write', {
    sessionId, data: 'hi', encoding: 'utf8', ...scopeFields,
  });
  assert.equal(written.ok, true, JSON.stringify(written.error));
  assert.equal(written.value.bytesWritten, 2);

  const closed = await call('sessions.close', { sessionId, ...scopeFields });
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  assert.equal(closed.value.closed, true);
  assert.equal(service.listSessions({ scope: GLOBAL_SCOPE }).length, 0);

  const listed = await call('sessions.list', { ...scopeFields });
  assert.equal(listed.ok, true, JSON.stringify(listed.error));

  const archive = await call('ssh.archive.get', { sessionId: 'ssh-archive-1', ...scopeFields });
  assert.equal(archive.ok, true, JSON.stringify(archive.error));
  assert.equal(archive.value.archive.sessionId, 'ssh-archive-1');

  const logSessions = await call('logs.sessions', { ...scopeFields });
  assert.equal(logSessions.ok, true, JSON.stringify(logSessions.error));
  const logSettings = await call('logs.settings', { ...scopeFields });
  assert.equal(logSettings.ok, true, JSON.stringify(logSettings.error));
  assert.deepEqual(logSettings.value.settings, { retentionDays: 3 });
});

function uncategorizedSshHistory(historyKey = 'ssh:ssh-u', sessionId = 'ssh-u') {
  return historyStoreWith({
    key: historyKey,
    transport: 'ssh',
    terminal: true,
    host: 'h',
    user: 'u',
    port: 22,
    label: 'u@h',
    projectKey: 'uncategorized',
    lastSessionId: sessionId,
    archivedAt: 1000,
    lines: [],
  });
}

test('E2E scope: project caller opens an uncategorized SSH archive from the history browser', async (t) => {
  const archiveStore = memoryArchiveStore([makeArchive('ssh-u', 'uncategorized')]);
  const host = createHost(
    id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null),
    { sshArchiveStore: archiveStore },
  );
  t.after(async () => { await host.service.dispose(); });
  const historyStore = uncategorizedSshHistory();
  const { model, calls } = createModelWithHost(host, 'dsh-a', { historyStore });
  t.after(() => model.dispose());

  await model.refreshSessions();
  assert.ok(
    model.getSnapshot().historyBrowser.entries.some(entry => entry.key === 'ssh:ssh-u'),
    'uncategorized row must be projected into the history browser',
  );

  model.selectHistoryEntry('ssh:ssh-u');
  await waitFor(() => {
    const browser = model.getSnapshot().historyBrowser;
    return browser.archive !== null || browser.error !== null
      || !historyStore.list().some(entry => entry.key === 'ssh:ssh-u');
  }, { timeout: 1000 });

  const browser = model.getSnapshot().historyBrowser;
  const hasArchive = browser.archive !== null;
  assert.equal(hasArchive, true, `uncategorized archive must open: ${JSON.stringify({
    status: browser.status, error: browser.error, selectedKey: browser.selectedKey,
  })}`);
  assert.equal(browser.status, 'ready');
  assert.equal(browser.selectedKey, 'ssh:ssh-u');
  assert.ok(
    historyStore.list().some(entry => entry.key === 'ssh:ssh-u'),
    'the history row must survive a successful archive load',
  );
  const archiveCall = calls.find(call => call.endpoint === 'ssh/terminal/archive');
  assert.deepEqual(archiveCall.payload, {
    sessionId: 'ssh-u', scopeLevel: 'project', projectKey: 'uncategorized',
  });
});

test('E2E scope: openHistoryRecord opens an uncategorized SSH archive without deleting the row', async (t) => {
  const archiveStore = memoryArchiveStore([makeArchive('ssh-u', 'uncategorized')]);
  const host = createHost(
    id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null),
    { sshArchiveStore: archiveStore },
  );
  t.after(async () => { await host.service.dispose(); });
  const historyStore = uncategorizedSshHistory();
  const { model, calls } = createModelWithHost(host, 'dsh-a', { historyStore });
  t.after(() => model.dispose());

  await model.refreshSessions();
  const archive = await model.openHistoryRecord('ssh:ssh-u');
  assert.ok(archive !== null && typeof archive === 'object', `archive must open: ${JSON.stringify({
    status: model.getSnapshot().archiveView?.status,
    error: model.getSnapshot().archiveView?.error,
  })}`);
  const view = model.getSnapshot().archiveView;
  assert.equal(view.archive !== null, true);
  assert.equal(view.status, 'ready');
  assert.ok(
    historyStore.list().some(entry => entry.key === 'ssh:ssh-u'),
    'openHistoryRecord must not delete the history row',
  );
  const archiveCall = calls.find(call => call.endpoint === 'ssh/terminal/archive');
  assert.deepEqual(archiveCall.payload, {
    sessionId: 'ssh-u', scopeLevel: 'project', projectKey: 'uncategorized',
  });
});

test('E2E scope: project archives stay readable only within their own project', async (t) => {
  const archiveStore = memoryArchiveStore([
    makeArchive('ssh-a', PROJECT_A),
    makeArchive('ssh-b', PROJECT_B),
    makeArchive('ssh-u', 'uncategorized'),
  ]);
  const host = createHost(
    id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null),
    { sshArchiveStore: archiveStore },
  );
  t.after(async () => { await host.service.dispose(); });
  const read = (sessionId, payload) => host.handler(
    'ssh/terminal/archive',
    { sessionId, ...payload },
    undefined,
    {},
  );

  const aReadsA = await read('ssh-a', {
    scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  });
  assert.equal(aReadsA.ok, true, JSON.stringify(aReadsA.error));
  assert.equal(aReadsA.value.archive.projectKey, PROJECT_A);

  const bReadsA = await read('ssh-a', {
    scopeLevel: 'project', projectKey: PROJECT_B, dshSessionId: 'dsh-b',
  });
  assert.equal(bReadsA.ok, false);
  assert.equal(bReadsA.error.code, 'ssh/archive-not-found');

  const bReadsB = await read('ssh-b', {
    scopeLevel: 'project', projectKey: PROJECT_B, dshSessionId: 'dsh-b',
  });
  assert.equal(bReadsB.ok, true, JSON.stringify(bReadsB.error));
  assert.equal(bReadsB.value.archive.projectKey, PROJECT_B);

  const aReadsB = await read('ssh-b', {
    scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  });
  assert.equal(aReadsB.ok, false);
  assert.equal(aReadsB.error.code, 'ssh/archive-not-found');

  // 调用方 B 自称项目 A 也不行：Host 以 dshSessionId 派生出的项目为准。
  const bClaimsA = await read('ssh-a', {
    scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-b',
  });
  assert.equal(bClaimsA.ok, false);
  assert.equal(bClaimsA.error.code, 'ssh/archive-not-found');

  const globalReadsA = await read('ssh-a', { scopeLevel: 'global' });
  assert.equal(globalReadsA.ok, true, JSON.stringify(globalReadsA.error));
  const globalReadsU = await read('ssh-u', { scopeLevel: 'global' });
  assert.equal(globalReadsU.ok, true, JSON.stringify(globalReadsU.error));
});

test('E2E scope: project caller cannot open another project archive from a stale local row', async (t) => {
  const archiveStore = memoryArchiveStore([makeArchive('ssh-b', PROJECT_B)]);
  const host = createHost(
    id => (id === 'dsh-a' ? PROJECT_A : id === 'dsh-b' ? PROJECT_B : null),
    { sshArchiveStore: archiveStore },
  );
  t.after(async () => { await host.service.dispose(); });
  const historyStore = historyStoreWith({
    key: 'ssh:ssh-b',
    transport: 'ssh',
    terminal: true,
    host: 'h',
    user: 'u',
    port: 22,
    label: 'u@h',
    projectKey: PROJECT_B,
    lastSessionId: 'ssh-b',
    archivedAt: 1000,
    lines: [],
  });
  const { model, calls } = createModelWithHost(host, 'dsh-a', { historyStore });
  t.after(() => model.dispose());

  await model.refreshSessions();
  const archive = await model.openHistoryRecord('ssh:ssh-b');
  assert.equal(archive, null);
  assert.equal(model.getSnapshot().archiveView.status, 'error');
  const archiveCall = calls.find(call => call.endpoint === 'ssh/terminal/archive');
  assert.deepEqual(archiveCall.payload, {
    sessionId: 'ssh-b', scopeLevel: 'project', projectKey: PROJECT_A, dshSessionId: 'dsh-a',
  });
  assert.ok(historyStore.list().some(entry => entry.key === 'ssh:ssh-b'));
});
