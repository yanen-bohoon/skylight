import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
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
    if (this.state.closeGate !== null) await this.state.closeGate;
    this.closed = true;
    this.current = 'disconnected';
  }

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
