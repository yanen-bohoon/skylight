import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { SerialLogService } from '../host/serial-service.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialPortTransport } from '../host/serial-transport.js';
import {
  PhysicalPortLock,
  canonicalPortPath,
  physicalPortResourceKeys,
} from '../host/physical-port-lock.js';
import { actionHarness } from './action-harness.mjs';

const PROJECT_A = 'C:/fake/project-a';
const PROJECT_B = 'C:/fake/project-b';
const PROJECT_C = 'C:/fake/project-c';
const scopeOf = (projectKey) => ({ level: 'project', projectKey });
const PNP = 'USB\\VID_303A&PID_1001\\LOCK-DEVICE';

class OpeningSession {
  constructor(options, state) {
    this.options = options;
    this.state = state;
    this.current = 'disconnected';
    this.closed = false;
    this.closeCalls = 0;
    this.linePersister = null;
  }

  async open() {
    this.state.openCalls += 1;
    if (this.state.openGate !== null) await this.state.openGate;
    if (this.state.failures > 0) {
      this.state.failures -= 1;
      throw Object.assign(new Error('driver open failed'), { code: 'session/open-failed' });
    }
    this.current = 'connected';
    return this;
  }

  async close() {
    this.closeCalls += 1;
    this.state.closeCalls += 1;
    this.state.closeStarted?.resolve();
    if (this.state.closeGate !== null) await this.state.closeGate;
    if (this.state.closeError !== null) throw this.state.closeError;
    this.closed = true;
    this.current = 'disconnected';
  }

  setLinePersister(persister) { this.linePersister = persister; }
  noteDeviceLost() { return this.current; }

  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      ...(this.options.stableId === undefined ? {} : { stableId: this.options.stableId }),
    };
  }

  getState() { return this.current; }
  getGeneration() { return 1; }
  subscribe() { return () => {}; }
}

function makeService({ ports = [{ path: 'COM7', pnpId: PNP, stableId: PNP }] } = {}) {
  const state = {
    openCalls: 0,
    created: [],
    failures: 0,
    openGate: null,
    closeGate: null,
    closeError: null,
    closeCalls: 0,
    closeStarted: null,
  };
  const service = new SerialLogService({
    catalog: { list: async () => ports },
    discoveryScanIntervalMs: 0,
    createSession: (options) => {
      const session = new OpeningSession(options, state);
      state.created.push(session);
      return session;
    },
  });
  return { service, state, ports };
}

test('item 195: reusable physical port key normalizes aliases and lock releases only by owner token', () => {
  assert.equal(canonicalPortPath(' \\\\.\\com7 '), 'COM7');
  assert.equal(canonicalPortPath('\\\\?\\COM7'), 'COM7');
  assert.equal(canonicalPortPath('  '), null);
  assert.deepEqual(physicalPortResourceKeys({ path: 'com7' }), ['path:COM7']);
  assert.deepEqual(
    physicalPortResourceKeys({ path: '\\\\.\\COM7', catalogIdentity: { pnpId: PNP } }).sort(),
    ['id:USB\\VID_303A&PID_1001\\LOCK-DEVICE', 'path:COM7'],
  );
  // Serial numbers are case-sensitive identities, not folded into one key.
  assert.notDeepEqual(
    physicalPortResourceKeys({ catalogIdentity: { serialNumber: 'AbC' } }),
    physicalPortResourceKeys({ catalogIdentity: { serialNumber: 'abc' } }),
  );

  const lock = new PhysicalPortLock();
  const tokenA = lock.acquire(physicalPortResourceKeys({
    path: 'COM7',
    catalogIdentity: { path: 'COM7', pnpId: PNP },
  }), {
    ownerId: 'session-a', projectKey: PROJECT_A,
  });
  assert.notEqual(tokenA, null);
  assert.equal(lock.acquire(physicalPortResourceKeys({ path: '\\\\.\\COM7' }), {
    ownerId: 'session-b', projectKey: PROJECT_B,
  }), null);
  assert.equal(lock.release('session-a', Symbol('stale-token')), false);
  assert.equal(lock.release('session-stale', tokenA), false);
  assert.equal(lock.acquire(physicalPortResourceKeys({ stableId: PNP }), {
    ownerId: 'session-c', projectKey: PROJECT_C,
  }), null);
  assert.equal(lock.release('session-a', tokenA), true);
  assert.notEqual(lock.acquire(physicalPortResourceKeys({ stableId: PNP }), {
    ownerId: 'session-b', projectKey: PROJECT_B,
  }), null);
  lock.clear();
});

test('item 195: cross-project physical port alias resolves to the same lock and rejects with structured busy without leaking holder details', async () => {
  const { service, state } = makeService();
  const { call, tokenForProject } = actionHarness({ services: { sessions: service } });
  const tokenA = tokenForProject(PROJECT_A, 'cli');
  const tokenB = tokenForProject(PROJECT_B, 'cli');
  const tokenC = tokenForProject(PROJECT_C, 'cli');

  const opened = await call('serial.open', {
    path: 'COM7', baudRate: 115200, projectKey: PROJECT_A,
  }, { token: tokenA });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  const sessionA = opened.value.session.id;
  assert.equal(state.openCalls, 1);

  // Alias by stableId/PnP id, lowercase path, and Windows device-path prefix all map to the
  // same physical port held by project A.
  for (const payload of [
    { stableId: PNP, baudRate: 115200, projectKey: PROJECT_B },
    { path: 'com7', baudRate: 115200, projectKey: PROJECT_B },
    { path: '\\\\.\\COM7', baudRate: 115200, projectKey: PROJECT_B },
  ]) {
    const denied = await call('serial.open', payload, { token: tokenB });
    assert.equal(denied.ok, false, JSON.stringify(payload));
    assert.equal(denied.error.code, 'port/busy', JSON.stringify(denied.error));
    assert.equal(denied.error.details?.reason, 'port-busy');
    const serialized = JSON.stringify(denied.error);
    for (const secret of [PROJECT_A, sessionA, 'COM7']) {
      assert.equal(serialized.includes(secret), false, `busy envelope must not leak ${secret}: ${serialized}`);
    }
    assert.equal(state.openCalls, 1, 'rejected caller makes zero driver open calls');
    assert.equal(state.created.length, 1, 'rejected caller does not even construct a session');
  }

  // Close in the owning project releases the physical lock for other projects.
  const closed = await call('sessions.close', { devSessionId: sessionA }, { token: tokenA });
  assert.equal(closed.ok, true, JSON.stringify(closed.error));
  const openedB = await call('serial.open', {
    stableId: PNP, baudRate: 921600, projectKey: PROJECT_C,
  }, { token: tokenC });
  assert.equal(openedB.ok, true, JSON.stringify(openedB.error));
  assert.notEqual(openedB.value.session.id, sessionA);
  assert.equal(state.openCalls, 2);
  await service.dispose();
});

test('item 195: concurrent cross-project open of one physical port lets exactly one through and the loser never reaches driver open', async () => {
  const { service, state } = makeService();
  const gate = Promise.withResolvers();
  const openStarted = Promise.withResolvers();
  state.openGate = new Promise((resolve) => {
    // Wrap the open gate so the test knows when the winner is inside driver open.
    const original = gate.promise;
    state.openGate = original;
    state.openGate.then(resolve, resolve);
  });
  const originalCreate = service.createSession;
  service.createSession = (options) => {
    const session = originalCreate(options);
    const originalOpen = session.open.bind(session);
    session.open = async () => {
      openStarted.resolve();
      return originalOpen();
    };
    return session;
  };

  const first = service.open({
    projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200,
  });
  await openStarted.promise;
  const second = service.open({
    projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), stableId: PNP, baudRate: 115200,
  });
  try {
    await assert.rejects(
      Promise.race([
        second,
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('second open did not reject while port was held')), 500);
          timer.unref?.();
        }),
      ]),
      (error) => {
        assert.equal(error.code, 'port/busy');
        assert.equal(error.details?.reason, 'port-busy');
        return true;
      },
    );
    assert.equal(state.openCalls, 1, 'loser called driver open zero times');
    assert.equal(state.created.length, 1, 'loser constructed zero sessions');
  } finally {
    gate.resolve();
  }

  const winner = await first;
  assert.equal(winner.getState(), 'connected');
  assert.equal(state.openCalls, 1);
  await service.dispose();
});

test('item 195: failed driver open releases the physical port placeholder for the next project', async () => {
  const { service, state } = makeService();
  state.failures = 1;

  await assert.rejects(
    service.open({ projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200 }),
    (error) => error.code === 'session/open-failed',
  );
  assert.equal(state.openCalls, 1);
  // Failed open cleaned its registry entry and released its lock; another project can open now.
  assert.deepEqual(service.listSessions({ scope: scopeOf(PROJECT_A) }), []);
  const second = await service.open({
    projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'com7', baudRate: 115200,
  });
  assert.equal(second.getState(), 'connected');
  assert.equal(state.openCalls, 2);
  await service.dispose();
});

test('item 195: late close of an old session never releases the new owner lock or pollutes state', async () => {
  const { service, state } = makeService();
  const scopeA = scopeOf(PROJECT_A);
  const scopeB = scopeOf(PROJECT_B);
  const scopeC = scopeOf(PROJECT_C);

  const first = await service.open({
    projectKey: PROJECT_A, scope: scopeA, path: 'COM7', baudRate: 115200,
  });
  const firstId = first.getInfo().id;
  assert.equal(await service.close(firstId, { scope: scopeA }), true);

  const second = await service.open({
    projectKey: PROJECT_B, scope: scopeB, stableId: PNP, baudRate: 115200,
  });
  const secondId = second.getInfo().id;
  assert.notEqual(secondId, firstId);
  assert.equal(state.openCalls, 2);

  // Late/duplicate close of the old id is a no-op and must not touch project B's lock/state.
  assert.equal(await service.close(firstId, { scope: scopeA }), false);
  assert.equal(await service.close(firstId, { scope: scopeB }), false);
  assert.equal(second.getState(), 'connected');
  assert.equal(service.getSession(secondId, { scope: scopeB }), second);
  assert.equal(service.getSession(firstId, { scope: scopeA }), null);

  await assert.rejects(
    service.open({ projectKey: PROJECT_C, scope: scopeC, path: 'COM7', baudRate: 115200 }),
    (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
  );
  assert.equal(state.openCalls, 2, 'late close did not release project B lock; rejected party zero driver calls');

  assert.equal(await service.close(secondId, { scope: scopeB }), true);
  const third = await service.open({
    projectKey: PROJECT_C, scope: scopeC, path: 'COM7', baudRate: 115200,
  });
  assert.equal(third.getState(), 'connected');
  assert.equal(state.openCalls, 3);
  await service.dispose();
});


function failingArchive({ metaError = null, closeError = null } = {}) {
  const state = { closed: [] };
  return {
    state,
    async openSession() {
      return {
        archiveId: 'archive-fake',
        appendLines() { return { accepted: 0, rejected: 0 }; },
        stats() { return {}; },
        async updateMeta() {
          if (metaError !== null) throw metaError;
        },
        async close() {},
      };
    },
    writerOf() { return null; },
    async closeSession(sessionId) {
      state.closed.push(sessionId);
      if (closeError !== null) throw closeError;
    },
    async close(sessionId) { return this.closeSession(sessionId); },
    dispose() {},
    activeSessionIds() { return []; },
  };
}

test('DOT-001: post-open meta failure closes the transport before releasing the physical port', async () => {
  const { service, state } = makeService();
  const metaError = Object.assign(new Error('meta write failed'), { code: 'logs/meta-failed' });
  service.setLogArchive(failingArchive({ metaError }));

  await assert.rejects(
    service.open({ projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200 }),
    (error) => error === metaError,
  );
  assert.equal(state.openCalls, 1);
  assert.equal(state.closeCalls, 1, 'post-open failure must call session.close()');
  assert.equal(state.created[0].closed, true, 'transport must be confirmed closed before releasing the lock');
  assert.deepEqual(service.listSessions({ scope: scopeOf(PROJECT_A) }), []);
  service.setLogArchive(null);

  const second = await service.open({
    projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'com7', baudRate: 115200,
  });
  assert.equal(second.getState(), 'connected');
  assert.equal(state.openCalls, 2);
  await service.dispose();
});

test('DOT-001: hung close after post-open meta failure keeps the port quarantined and blocks a concurrent project with zero extra driver calls', async () => {
  const { service, state } = makeService();
  const metaError = Object.assign(new Error('meta write failed'), { code: 'logs/meta-failed' });
  service.setLogArchive(failingArchive({ metaError }));
  const closeGate = Promise.withResolvers();
  const closeStarted = Promise.withResolvers();
  state.closeGate = closeGate.promise;
  state.closeStarted = closeStarted;

  const first = service.open({
    projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200,
  });
  // Prevent unhandled rejection until we attach the final assertion after releasing close.
  first.catch(() => {});
  try {
    await Promise.race([
      closeStarted.promise,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('post-open failure did not call session.close()')), 500);
        timer.unref?.();
      }),
    ]);
    await assert.rejects(
      Promise.race([
        service.open({ projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', baudRate: 115200 }),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error('second project was not blocked while close hung')), 500);
          timer.unref?.();
        }),
      ]),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(state.openCalls, 1, 'blocked project must make zero driver open calls');
    assert.equal(state.created.length, 1, 'blocked project must not construct a session');
  } finally {
    closeGate.resolve();
  }

  await assert.rejects(first, (error) => error === metaError);
  assert.equal(state.created[0].closed, true);
  service.setLogArchive(null);

  // Once close is confirmed the lock is released and the next project may open.
  const next = await service.open({
    projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', baudRate: 115200,
  });
  assert.equal(next.getState(), 'connected');
  assert.equal(state.openCalls, 2);
  await service.dispose();
});

test('DOT-001: rejected close after post-open meta failure quarantines the port occupancy', async () => {
  const { service, state } = makeService();
  const metaError = Object.assign(new Error('meta write failed'), { code: 'logs/meta-failed' });
  service.setLogArchive(failingArchive({ metaError }));
  state.closeError = Object.assign(new Error('close failed'), { code: 'session/close-failed' });

  await assert.rejects(
    service.open({ projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200 }),
    (error) => error === metaError,
  );
  assert.equal(state.openCalls, 1);
  assert.equal(state.closeCalls, 1);
  assert.deepEqual(service.listSessions({ scope: scopeOf(PROJECT_A) }), []);

  // Transport state is unknown: do not let another project (or a retry) reach the driver.
  for (const projectKey of [PROJECT_B, PROJECT_A]) {
    await assert.rejects(
      service.open({
        projectKey,
        scope: scopeOf(projectKey),
        ...(projectKey === PROJECT_B ? { path: 'com7' } : { path: 'COM7' }),
        baudRate: 115200,
      }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
  }
  assert.equal(state.openCalls, 1, 'quarantined port must produce zero extra driver calls');
  assert.equal(state.created.length, 1);
  await service.dispose();
});

class LockTransport {
  constructor(path) {
    this.path = path;
    this.opened = false;
    this.closed = false;
    this.listeners = new Map();
  }

  async open() { this.opened = true; }
  async close() {
    this.closed = true;
    for (const listener of this.listeners.get('close') ?? []) listener();
  }
  onData(listener) { return this.#on('data', listener); }
  onError(listener) { return this.#on('error', listener); }
  onClose(listener) { return this.#on('close', listener); }
  #on(event, listener) {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return () => this.listeners.set(event, (this.listeners.get(event) ?? []).filter((fn) => fn !== listener));
  }
  async setSignals() {}
  async write() { return { bytesWritten: 0 }; }
}

const PNP_A = 'USB\\VID_303A&PID_1001\\RECONNECT-A';
const PNP_B = 'USB\\VID_303A&PID_1001\\RECONNECT-B';
const pnpRow = (id, path) => ({ path, pnpId: id, stableId: id });

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('DOT-001: reconnect that migrates to another path atomically updates the physical lock keys', async () => {
  let ports = [pnpRow(PNP_A, 'COM7'), pnpRow(PNP_B, 'COM9')];
  const transports = [];
  const service = new SerialLogService({
    catalog: { list: async () => ports },
    discoveryScanIntervalMs: 0,
    createSession: (options) => new SerialSession({
      ...options,
      transportFactory: (transportOptions) => {
        const transport = new LockTransport(transportOptions.path);
        transports.push(transport);
        return transport;
      },
    }),
  });
  try {
    const sessionA = await service.open({
      projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), stableId: PNP_A, baudRate: 115200,
      reconnectDelaysMs: [10], waitForDeviceMs: 0,
    });
    const sessionB = await service.open({
      projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), stableId: PNP_B, baudRate: 115200,
      reconnectDelaysMs: [10], waitForDeviceMs: 0,
    });
    assert.equal(transports.length, 2);

    // A migrates COM7 -> COM9, which is currently held by B's session: A must not open the
    // occupied target (zero extra driver open) and stays waiting.
    ports = [pnpRow(PNP_A, 'COM9')];
    await service.noteDeviceLost('设备已移动到新端口', {
      sessionId: sessionA.getInfo().id,
      scope: scopeOf(PROJECT_A),
    });
    await waitFor(() => sessionA.getState() === 'waiting-device');
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(transports.length, 2, 'conflicting target path must not reach driver open');
    assert.equal(sessionA.getInfo().path, 'COM7', 'A stays on old path while target is occupied');

    // Release B; A's next attempt atomically takes COM9 and drops COM7.
    assert.equal(await service.close(sessionB.getInfo().id, { scope: scopeOf(PROJECT_B) }), true);
    await waitFor(() => sessionA.getState() === 'connected' && sessionA.getInfo().path === 'COM9');
    assert.equal(transports.length, 3);
    assert.equal(transports.at(-1).path, 'COM9');
    assert.equal(transports.at(-1).opened, true);

    // The migrated-to path is now protected for other projects.
    await assert.rejects(
      service.open({ projectKey: PROJECT_C, scope: scopeOf(PROJECT_C), path: 'COM9', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(transports.length, 3, 'busy migrated target must not trigger driver open');

    // The old path key was dropped by the successful rekey: another project can now use COM7.
    ports = [pnpRow(PNP_A, 'COM9'), pnpRow(PNP_B, 'COM7')];
    const sessionC = await service.open({
      projectKey: PROJECT_C, scope: scopeOf(PROJECT_C), stableId: PNP_B, baudRate: 115200,
    });
    assert.equal(sessionC.getState(), 'connected');
    assert.equal(sessionC.getInfo().path, 'COM7');
    assert.equal(transports.length, 4);
  } finally {
    await service.dispose();
  }
});

test('DOT-001 shared PhysicalPortLock: atomic rekey rejects occupied target and quarantine retains all physical keys', () => {
  const lock = new PhysicalPortLock();
  const tokenA = lock.acquire(['path:COM7', 'id:A'], { ownerId: 'owner-a', projectKey: PROJECT_A });
  const tokenB = lock.acquire(['path:COM9'], { ownerId: 'owner-b', projectKey: PROJECT_B });
  assert.notEqual(tokenA, null);
  assert.notEqual(tokenB, null);

  // Occupied target path: rekey fails atomically and keeps the old key set untouched.
  assert.equal(lock.rekey('owner-a', tokenA, ['path:COM9', 'id:A']), false);
  assert.deepEqual(lock.keysOf('owner-a').sort(), ['id:A', 'path:COM7']);
  assert.equal(lock.acquire(['path:COM7'], { ownerId: 'owner-c' }), null, 'old keys remain held after failed rekey');

  // Free target path: rekey swaps atomically, dropping the old path and protecting the new one.
  assert.equal(lock.rekey('owner-a', tokenA, ['path:COM8', 'id:A']), true);
  assert.deepEqual(lock.keysOf('owner-a').sort(), ['id:A', 'path:COM8']);
  assert.equal(lock.acquire(['path:COM8'], { ownerId: 'owner-c' }), null, 'new path is held after rekey');
  const tokenC = lock.acquire(['path:COM7'], { ownerId: 'owner-c' });
  assert.notEqual(tokenC, null, 'old path was released by rekey');

  // Quarantine keeps keys held and refuses release/rekey until clear().
  const tokenQ = lock.acquire(['path:COM10'], { ownerId: 'owner-q' });
  assert.notEqual(tokenQ, null);
  assert.equal(lock.quarantine('owner-q', tokenQ), true);
  assert.equal(lock.isQuarantined('owner-q'), true);
  assert.equal(lock.release('owner-q', tokenQ), false);
  assert.equal(lock.rekey('owner-q', tokenQ, ['path:COM11']), false);
  assert.equal(lock.acquire(['path:COM10'], { ownerId: 'owner-x' }), null);
  lock.clear();
  assert.notEqual(lock.acquire(['path:COM10'], { ownerId: 'owner-x' }), null);
});


class DriverPort extends EventEmitter {
  constructor(options, driver) {
    super();
    // Late driver errors after transport detach must be harmless, like a native
    // driver swallowing events from a handle that was already released.
    this.on('error', () => {});
    this.options = options;
    this.driver = driver;
    this.path = options.path;
    this.isOpen = false;
    this.handleHeld = false;
    this.openCalls = 0;
    this.closeCalls = 0;
    this.flushCalls = 0;
    this.pendingCloseCallback = null;
    this.pendingOpenCallback = null;
  }
  get config() { return this.driver.configFor(this.path); }
  open(callback) {
    this.openCalls += 1;
    this.driver.record(this.path, 'open');
    const finish = () => {
      if (this.config.openError !== null && this.config.openError !== undefined) {
        callback(this.config.openError);
        return;
      }
      this.isOpen = true;
      this.handleHeld = true;
      callback(null);
    };
    if (this.config.openGate !== null && this.config.openGate !== undefined) {
      this.pendingOpenCallback = finish;
      this.driver.openStarted.resolve(this);
      return;
    }
    finish();
  }
  releaseOpen() {
    const finish = this.pendingOpenCallback;
    this.pendingOpenCallback = null;
    finish?.();
  }
  set(_options, callback) {
    this.driver.record(this.path, 'set');
    const error = this.config.setError ?? null;
    if (error !== null) callback(error);
    else callback(null);
  }
  flush(callback) {
    this.flushCalls += 1;
    callback(null);
  }
  close(callback) {
    this.closeCalls += 1;
    this.driver.record(this.path, 'close');
    this.lastCloseCallback = callback;
    const mode = this.config.closeMode ?? 'ok';
    if (mode === 'hang') {
      this.pendingCloseCallback = callback;
      return;
    }
    if (mode === 'reject') {
      const error = this.config.closeError
        ?? Object.assign(new Error('CloseHandle failed'), { code: 'session/close-failed' });
      callback(error);
      return;
    }
    this.releaseHandle();
  }
  releaseHandle() {
    this.pendingCloseCallback = null;
    if (!this.handleHeld && !this.isOpen) return;
    this.handleHeld = false;
    this.isOpen = false;
    const callback = this.lastCloseCallback;
    this.lastCloseCallback = null;
    if (typeof callback === 'function') callback(null);
    this.emit('close');
  }
  destroy() {}
}

class FakeNativeDriver {
  constructor(initial = {}) {
    this.configs = new Map();
    for (const [path, config] of Object.entries(initial)) this.configs.set(path.toUpperCase(), { ...config });
    this.ports = new Map();
    this.calls = new Map();
    this.openStarted = Promise.withResolvers();
  }
  configFor(path) {
    return this.configs.get(String(path).toUpperCase()) ?? { setError: null, closeMode: 'ok' };
  }
  setConfig(path, config) {
    this.configs.set(String(path).toUpperCase(), { ...config });
  }
  createPort(options) {
    const port = new DriverPort(options, this);
    const key = String(options.path).toUpperCase();
    const list = this.ports.get(key) ?? [];
    list.push(port);
    this.ports.set(key, list);
    return port;
  }
  record(path, method) {
    const key = String(path).toUpperCase();
    const calls = this.calls.get(key) ?? { open: 0, set: 0, close: 0 };
    calls[method] = (calls[method] ?? 0) + 1;
    this.calls.set(key, calls);
  }
  callsFor(path) {
    return this.calls.get(String(path).toUpperCase()) ?? { open: 0, set: 0, close: 0 };
  }
  latestPort(path) {
    const list = this.ports.get(String(path).toUpperCase()) ?? [];
    return list.at(-1) ?? null;
  }
}

function makeRealService(driver, getPorts) {
  return new SerialLogService({
    catalog: { list: async () => getPorts() },
    discoveryScanIntervalMs: 0,
    transportFactory: (options) => new SerialPortTransport({
      ...options,
      closeTimeoutMs: 35,
      nativePurge: () => false,
      portFactory: (openOptions) => driver.createPort(openOptions),
    }),
  });
}

test('DOT-005 real service: set failure + rejected close quarantines keys until the driver releases the handle', async () => {
  const driver = new FakeNativeDriver({
    COM7: {
      setError: Object.assign(new Error('SetCommState failed'), { code: 'port/configure-failed' }),
      closeMode: 'reject',
    },
  });
  const ports = [{ path: 'COM7', pnpId: PNP, stableId: PNP }];
  const service = makeRealService(driver, () => ports);
  try {
    await assert.rejects(
      service.open({ projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', stableId: PNP, baudRate: 115200 }),
      (error) => error.code === 'session/close-failed',
    );
    assert.equal(driver.callsFor('COM7').open, 1);
    assert.equal(driver.callsFor('COM7').close, 1);
    const firstPort = driver.latestPort('COM7');
    assert.equal(firstPort.handleHeld, true, 'driver handle is still held after rejected close');

    await assert.rejects(
      service.open({ projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(driver.callsFor('COM7').open, 1, 'other project must make zero driver calls while handle is held');

    // Driver eventually hands the handle back through the late close completion.
    driver.setConfig('COM7', { setError: null, closeMode: 'ok' });
    firstPort.releaseHandle();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const retried = await service.open({
      projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', stableId: PNP, baudRate: 115200,
    });
    assert.equal(retried.getState(), 'connected');
    assert.equal(driver.callsFor('COM7').open, 2, 'retry is allowed only after confirmed release');
  } finally {
    await service.dispose();
  }
});

test('DOT-005 real service: cancel during open with a hanging close shares the failure and never releases the lock early', async () => {
  const driver = new FakeNativeDriver({
    COM7: { setError: null, closeMode: 'hang', openGate: Promise.resolve() },
  });
  const openGate = Promise.withResolvers();
  driver.setConfig('COM7', { setError: null, closeMode: 'hang', openGate: openGate.promise });
  const ports = [{ path: 'COM7', pnpId: PNP, stableId: PNP }];
  const service = makeRealService(driver, () => ports);
  try {
    const opening = service.open({
      projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200,
    });
    opening.catch(() => {});
    await Promise.race([
      driver.openStarted.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('driver open did not start')), 500)),
    ]);
    const openingRows = service.listSessions({ scope: scopeOf(PROJECT_A) });
    assert.equal(openingRows.length, 1);
    const id = openingRows[0].id;
    const closing = service.close(id, { scope: scopeOf(PROJECT_A) });
    closing.catch(() => {});

    // Let open finish while close is already requested; the close itself hangs in the driver.
    driver.latestPort('COM7').releaseOpen();
    await assert.rejects(opening, (error) => error.code === 'session/close-timeout');
    await assert.rejects(closing, (error) => error.code === 'session/close-timeout');

    const port = driver.latestPort('COM7');
    assert.equal(port.handleHeld, true);
    assert.equal(port.closeCalls, 1, 'shared close must issue one driver close');
    await assert.rejects(
      service.open({ projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(driver.callsFor('COM7').open, 1, 'blocked project makes zero driver calls');

    // Drive subsequent retries only after the old handle is actually released.
    driver.setConfig('COM7', { setError: null, closeMode: 'ok' });
    port.releaseHandle();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const retried = await service.open({
      projectKey: PROJECT_A, scope: scopeOf(PROJECT_A), path: 'COM7', baudRate: 115200,
    });
    assert.equal(retried.getState(), 'connected');
  } finally {
    await service.dispose();
  }
});

test('DOT-005 real service: COM7→COM9 migration retires the old COM7 key only after the old handle is released; late events stay dead', async () => {
  const stable = 'USB\\VID_303A&PID_1001\\MIGRATE-A';
  const driver = new FakeNativeDriver({
    COM7: { setError: null, closeMode: 'hang' },
    COM9: { setError: null, closeMode: 'ok' },
  });
  let ports = [{ path: 'COM7', pnpId: stable, stableId: stable }];
  const service = makeRealService(driver, () => ports);
  try {
    const session = await service.open({
      projectKey: PROJECT_A,
      scope: scopeOf(PROJECT_A),
      path: 'COM7',
      stableId: stable,
      baudRate: 115200,
      reconnectDelaysMs: [5],
      waitForDeviceMs: 0,
    });
    const oldPort = driver.latestPort('COM7');
    assert.equal(session.getState(), 'connected');

    // Device moves to COM9 while the old COM7 handle refuses to close.
    ports = [{ path: 'COM9', pnpId: stable, stableId: stable }];
    oldPort.emit('error', new Error('device lost during migration'));
    await waitFor(() => session.getState() === 'connected' && session.getInfo().path === 'COM9', 3000);
    assert.equal(oldPort.handleHeld, true, 'old COM7 driver handle is still held');
    assert.equal(driver.callsFor('COM9').open, 1);

    // Other projects are blocked from COM7 while the old handle is unresolved (zero driver calls).
    await assert.rejects(
      service.open({ projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(driver.callsFor('COM7').open, 1, 'unreleased old port must take zero new driver opens');

    // COM9 is owned by the migrated session too.
    await assert.rejects(
      service.open({ projectKey: PROJECT_C, scope: scopeOf(PROJECT_C), path: 'COM9', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
    );
    assert.equal(driver.callsFor('COM9').open, 1);

    // Late data from the old port must not enter the migrated session or resurrect old evidence.
    oldPort.emit('data', Buffer.from('late COM7 bytes\n'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(session.getState(), 'connected');
    assert.equal(session.getInfo().path, 'COM9');
    assert.equal(session.getSnapshot().lines.some((line) => line.text.includes('late COM7')), false);

    // Release the old COM7 handle; the old key is now retired and project B can retry COM7.
    driver.setConfig('COM7', { setError: null, closeMode: 'ok' });
    oldPort.releaseHandle();
    ports = [
      { path: 'COM9', pnpId: stable, stableId: stable },
      { path: 'COM7', pnpId: PNP_B, stableId: PNP_B },
    ];
    await new Promise((resolve) => setTimeout(resolve, 5));
    const sessionB = await service.open({
      projectKey: PROJECT_B, scope: scopeOf(PROJECT_B), path: 'COM7', stableId: PNP_B, baudRate: 115200,
    });
    assert.equal(sessionB.getState(), 'connected');
    assert.equal(driver.callsFor('COM7').open, 2);

    // Late close/error events from the old port cannot touch the new owner or A's state.
    oldPort.emit('close');
    oldPort.emit('error', new Error('late old error'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(session.getState(), 'connected');
    assert.equal(session.getInfo().path, 'COM9');
    assert.equal(sessionB.getState(), 'connected');
    assert.equal(sessionB.getInfo().path, 'COM7');
  } finally {
    await service.dispose();
  }
});
