import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialSession } from '../host/serial-session.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });
const WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');

async function waitFor(predicate, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(2);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function createGatedHarness({
  path = 'MOCK-278-DELAY',
  closeTimeoutMs = 250,
  reconnectDelaysMs = [10],
  trackStrong = true,
} = {}) {
  const metrics = {
    openAttempts: 0,
    openSuccesses: 0,
    busyFailures: 0,
    closeCalls: 0,
    closeResolved: 0,
    tx: [],
  };
  const transports = [];
  const transportRefs = [];
  const portRefs = [];
  const closeNotifications = [];
  const closeNotificationOpenStates = [];
  const closeGates = [];
  let lockHeld = false;
  let closeGateOpen = false;
  let connSeq = 0;
  let currentRead = null;

  const binding = {
    async open() {
      metrics.openAttempts += 1;
      if (lockHeld) {
        metrics.busyFailures += 1;
        throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      }
      lockHeld = true;
      metrics.openSuccesses += 1;
      connSeq += 1;
      const connId = connSeq;
      let isOpen = true;
      return {
        get isOpen() {
          return isOpen;
        },
        async set() {},
        async flush() {},
        async close() {
          metrics.closeCalls += 1;
          if (!closeGateOpen) {
            const deferred = Promise.withResolvers();
            closeGates.push(deferred);
            await deferred.promise;
          }
          isOpen = false;
          lockHeld = false;
          metrics.closeResolved += 1;
        },
        write(buffer) {
          metrics.tx.push({ connId, text: buffer.toString('utf8') });
          return Promise.resolve();
        },
        read(buffer, offset) {
          const deferred = Promise.withResolvers();
          currentRead = {
            connId,
            send(text) {
              deferred.resolve({ bytesRead: buffer.write(text, offset) });
            },
            reject(error) {
              deferred.reject(error);
            },
          };
          return deferred.promise;
        },
      };
    },
  };

  const portFactory = (options) => {
    const port = new SerialPort({ ...options, binding });
    if (trackStrong) portRefs.push(port);
    else portRefs.push(new WeakRef(port));
    return port;
  };

  const session = new SerialSession({
    id: 'item278-' + path,
    path,
    reconnectDelaysMs,
    absenceTimeoutMs: 0,
    transportFactory() {
      const transport = new SerialPortTransport({
        path,
        closeTimeoutMs,
        nativePurge: () => false,
        portFactory,
      });
      transport.onClose(() => {
        closeNotifications.push(transport);
        closeNotificationOpenStates.push(transport.isOpen);
      });
      if (trackStrong) transports.push(transport);
      else transportRefs.push(new WeakRef(transport));
      return transport;
    },
    resolvePort: async () => ({ path }),
  });

  return {
    session,
    metrics,
    transports,
    transportRefs,
    portRefs,
    closeNotifications,
    closeNotificationOpenStates,
    get currentRead() {
      return currentRead;
    },
    get lockHeld() {
      return lockHeld;
    },
    releaseClose() {
      closeGateOpen = true;
      for (const deferred of closeGates.splice(0)) deferred.resolve();
    },
    async openAndWaitForRead() {
      await session.open();
      await waitFor(() => currentRead !== null && currentRead.connId === connSeq, { label: 'first binding.read' });
    },
    rejectRead(message = 'unplug') {
      const read = currentRead;
      assert.ok(read !== null, 'expected a pending binding.read');
      read.reject(Object.assign(new Error(message), { code: 'EIO' }));
    },
  };
}

function createAdversarialHarness({
  path = 'MOCK-278-ADVERSARIAL',
  closeTimeoutMs = 250,
  reconnectDelaysMs = [10],
  closePlans = [{ kind: 'resolve' }],
  flushGate = false,
  hangWrites = false,
  bindingDropsIsOpenAtCloseStart = false,
} = {}) {
  const metrics = {
    openAttempts: 0,
    openSuccesses: 0,
    busyFailures: 0,
    closeCalls: 0,
    closeResolved: 0,
    closeRejected: 0,
    tx: [],
    writeStarts: [],
    flushCalls: 0,
  };
  const transports = [];
  const closeNotifications = [];
  const errorNotifications = [];
  const closeGates = new Map();
  let lockHeld = false;
  let connSeq = 0;
  let currentRead = null;
  let flushStarted = false;
  const flushDeferred = flushGate ? Promise.withResolvers() : null;

  const closeError = (callNo, plan = null) => {
    if (plan?.message !== undefined) return new Error(plan.message);
    return Object.assign(
      new Error('close rejected #' + callNo),
      { code: 'EIO', syscall: 'close' },
    );
  };

  const binding = {
    async open() {
      metrics.openAttempts += 1;
      if (lockHeld) {
        metrics.busyFailures += 1;
        throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      }
      lockHeld = true;
      metrics.openSuccesses += 1;
      connSeq += 1;
      const connId = connSeq;
      let isOpen = true;
      return {
        get isOpen() {
          return isOpen;
        },
        async set() {},
        async flush() {
          metrics.flushCalls += 1;
          flushStarted = true;
          if (flushDeferred !== null) await flushDeferred.promise;
        },
        async close() {
          metrics.closeCalls += 1;
          const callNo = metrics.closeCalls;
          if (bindingDropsIsOpenAtCloseStart) isOpen = false;
          const plan = closePlans[callNo - 1] ?? { kind: 'resolve' };
          if (plan.kind === 'gate') {
            const deferred = Promise.withResolvers();
            closeGates.set(callNo, deferred);
            await deferred.promise;
            if (plan.mode === 'reject') {
              metrics.closeRejected += 1;
              throw closeError(callNo, plan);
            }
          } else if (plan.kind === 'reject') {
            metrics.closeRejected += 1;
            throw closeError(callNo, plan);
          }
          isOpen = false;
          lockHeld = false;
          metrics.closeResolved += 1;
        },
        write(buffer) {
          metrics.writeStarts.push({ connId, text: buffer.toString('utf8') });
          if (hangWrites) return new Promise(() => {});
          metrics.tx.push({ connId, text: buffer.toString('utf8') });
          return Promise.resolve();
        },
        read(buffer, offset) {
          const deferred = Promise.withResolvers();
          currentRead = {
            connId,
            send(text) {
              deferred.resolve({ bytesRead: buffer.write(text, offset) });
            },
            reject(error) {
              deferred.reject(error);
            },
          };
          return deferred.promise;
        },
      };
    },
  };

  const portFactory = (options) => new SerialPort({ ...options, binding });

  const session = new SerialSession({
    id: 'item79-' + path,
    path,
    reconnectDelaysMs,
    absenceTimeoutMs: 0,
    transportFactory() {
      const transport = new SerialPortTransport({
        path,
        closeTimeoutMs,
        nativePurge: () => false,
        portFactory,
      });
      transport.onClose(() => {
        closeNotifications.push({ transport, isOpen: transport.isOpen });
      });
      transport.onError((error) => {
        errorNotifications.push(error);
      });
      transports.push(transport);
      return transport;
    },
    resolvePort: async () => ({ path }),
  });

  return {
    session,
    metrics,
    transports,
    closeNotifications,
    errorNotifications,
    get currentRead() {
      return currentRead;
    },
    get lockHeld() {
      return lockHeld;
    },
    get flushStarted() {
      return flushStarted;
    },
    releaseClose(callNo = 1) {
      const deferred = closeGates.get(callNo);
      assert.ok(deferred !== undefined, `expected a pending close gate #${callNo}`);
      deferred.resolve();
    },
    rejectClose(callNo = 1, message = null) {
      const deferred = closeGates.get(callNo);
      assert.ok(deferred !== undefined, `expected a pending close gate #${callNo}`);
      deferred.reject(message === null
        ? Object.assign(new Error('close gate rejected #' + callNo), { code: 'EIO', syscall: 'close' })
        : new Error(message));
    },
    releaseFlush() {
      assert.ok(flushDeferred !== null, 'expected a pending flush gate');
      flushDeferred.resolve();
    },
    async openAndWaitForRead() {
      await session.open();
      await waitFor(
        () => currentRead !== null && currentRead.connId === connSeq,
        { label: 'first binding.read' },
      );
    },
    rejectRead(message = 'unplug') {
      const read = currentRead;
      assert.ok(read !== null, 'expected a pending binding.read');
      read.reject(Object.assign(new Error(message), { code: 'EIO' }));
    },
  };
}

test('item 278: delayed driver close is not reported before native close; same-port reconnect waits for release', async () => {
  const h = createGatedHarness({ path: 'MOCK-278-DELAY', closeTimeoutMs: 300, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const lostGeneration = h.session.getGeneration();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'stream-initiated driver close' });
  await delay(35);

  assert.equal(h.metrics.closeResolved, 0, 'driver close is still pending');
  assert.equal(h.lockHeld, true, 'the OS handle is still held by the old connection');
  assert.equal(h.closeNotifications.length, 0, 'synthetic read loss must not masquerade as a driver-confirmed close');
  assert.equal(h.session.getState(), 'connected', 'session must not announce loss before the driver confirms close');
  assert.equal(h.metrics.openAttempts, 1, 'no same-port reconnect may race the pending old close');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(oldTransport.isOpen, true);

  const releaseStateAtNativeClose = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state' && frame.state === 'waiting-device') {
      releaseStateAtNativeClose.push({
        released: h.session.getTransportReleaseState().released,
        oldIsOpen: oldTransport.isOpen,
        closeResolved: h.metrics.closeResolved,
      });
    }
  });

  h.releaseClose();
  await waitFor(
    () => h.session.getState() === 'connected' && h.metrics.openSuccesses >= 2,
    { label: 'same-port reconnect after driver close' },
  );
  unsubscribe();
  await delay(10);

  assert.equal(h.closeNotifications.length, 1, 'driver-confirmed close must notify exactly once');
  assert.equal(h.closeNotifications[0], oldTransport);
  assert.equal(h.closeNotificationOpenStates[0], false, 'onClose callback must observe the released handle as closed');
  assert.ok(releaseStateAtNativeClose.length >= 1, 'session must observe waiting-device from the driver close');
  for (const sample of releaseStateAtNativeClose) {
    assert.equal(sample.closeResolved, 1, 'driver close must have completed before loss is reported');
    assert.equal(sample.oldIsOpen, false, 'old handle must be released before the session is told');
    assert.equal(sample.released, true, 'released:true is truthful only after the driver confirmed close');
  }

  assert.equal(h.metrics.openAttempts, 2);
  assert.equal(h.metrics.openSuccesses, 2);
  assert.equal(h.metrics.busyFailures, 0, 'same-port reconnect must not hit busy from the old handle');
  assert.equal(h.metrics.closeResolved, 1);
  assert.equal(oldTransport.isOpen, false, 'driver-confirmed close must drop the old handle');
  assert.ok(h.session.getGeneration() > lostGeneration);
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, true);
  assert.equal(release.pending, false);
  assert.equal(release.failed, false);
  assert.equal(release.retired, 0);

  await h.session.write('after-reconnect');
  assert.deepEqual(h.metrics.tx, [{ connId: 2, text: 'after-reconnect' }]);
  await h.session.close();
});

test('item 278: hanging driver close stays honest — no busy reconnect storm, no false released:true, late release heals', async () => {
  const h = createGatedHarness({ path: 'MOCK-278-HANG', closeTimeoutMs: 40, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'stream-initiated driver close' });
  await delay(90);

  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.lockHeld, true);
  assert.equal(h.closeNotifications.length, 0);
  assert.equal(h.session.getState(), 'connected');
  assert.equal(h.metrics.openAttempts, 1, 'a hung close must not trigger same-port reconnect busy loops');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(oldTransport.isOpen, true);

  const closeStarted = Date.now();
  await assert.rejects(
    () => h.session.close(),
    (error) => error.code === 'session/close-timeout',
    'active close must report the held handle instead of claiming success',
  );
  assert.ok(Date.now() - closeStarted >= 30, 'active close must wait for the bounded driver-close timeout');
  assert.equal(h.session.getState(), 'error');
  assert.equal(h.closeNotifications.length, 0);
  const pendingRelease = h.session.getTransportReleaseState();
  assert.equal(pendingRelease.released, false, 'handle is still held; released:true would be a lie');
  assert.equal(pendingRelease.failed, true);
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.lockHeld, true);

  h.releaseClose();
  await waitFor(() => h.metrics.closeResolved === 1, { label: 'late driver close completion' });
  await waitFor(() => h.session.getTransportReleaseState().released === true, { label: 'late release state' });
  await waitFor(() => h.closeNotifications.length === 1, { label: 'late driver close notification' });
  assert.equal(oldTransport.isOpen, false, 'late driver close must clear the held handle');
  assert.equal(h.session.getTransportReleaseState().released, true);
  assert.equal(h.closeNotifications[0], oldTransport, 'late driver completion must emit the missing close notification once');
  assert.equal(h.closeNotificationOpenStates[0], false, 'late close callback must observe the handle as released');

  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 278: explicit close during a delayed read-triggered driver close waits for the handle and notifies once', async () => {
  const h = createGatedHarness({ path: 'MOCK-278-ACTIVE-CLOSE', closeTimeoutMs: 300, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'stream-initiated driver close' });
  await delay(10);

  let closeSettled = false;
  const closing = h.session.close().then(() => { closeSettled = true; });
  await delay(25);
  assert.equal(closeSettled, false, 'explicit close must wait for the driver-confirmed close');
  assert.equal(h.session.getState(), 'connected');
  h.releaseClose();
  await closing;

  assert.equal(h.session.getState(), 'disconnected');
  assert.equal(h.metrics.closeCalls, 1, 'explicit close must not send a second driver close');
  assert.equal(h.metrics.closeResolved, 1);
  assert.equal(h.metrics.openAttempts, 1);
  assert.equal(h.closeNotifications.length, 1, 'active close keeps single close notification semantics');
  assert.equal(h.closeNotifications[0], oldTransport);
  assert.equal(h.closeNotificationOpenStates[0], false, 'onClose callback must observe the released handle as closed');
  assert.equal(oldTransport.isOpen, false);
  assert.equal(h.session.getTransportReleaseState().released, true);
});

test('item 278: old port is collectable once the driver-confirmed close completes', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const serialPortUrl = pathToFileURL(path.join(repoRoot, 'node_modules/serialport/dist/index.js')).href;
  const script = `
import { SerialPort } from ${JSON.stringify(serialPortUrl)};
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const waitFor = async (predicate) => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('waitFor timeout');
};
const ports = [];
const gate = Promise.withResolvers();
let currentRead = null;
let closeCalls = 0;
let closeResolved = 0;
const binding = {
  async open() {
    let isOpen = true;
    return {
      get isOpen() { return isOpen; },
      async set() {},
      async flush() {},
      async close() {
        closeCalls += 1;
        await gate.promise;
        isOpen = false;
        closeResolved += 1;
      },
      write() { return Promise.resolve(); },
      read(buffer, offset) {
        const deferred = Promise.withResolvers();
        currentRead = { reject(err) { deferred.reject(err); } };
        return deferred.promise;
      },
    };
  },
};
const transport = new SerialPortTransport({
  path: 'MOCK-278-GC',
  closeTimeoutMs: 500,
  nativePurge: () => false,
  portFactory(options) {
    const port = new SerialPort({ ...options, binding });
    ports.push(new WeakRef(port));
    return port;
  },
});
let closes = 0;
transport.onClose(() => { closes += 1; });
await transport.open();
await waitFor(() => currentRead !== null);
currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
await waitFor(() => closeCalls === 1);
await nextTurn();
const oldPortRef = ports[0];
gate.resolve();
await waitFor(() => closeResolved === 1 && !transport.isOpen && closes === 1);
async function collect() {
  for (let i = 0; i < 20; i += 1) {
    await nextTurn();
    global.gc();
  }
}
await collect();
const portKept = oldPortRef.deref() !== undefined;
const transportStillHeld = transport.isOpen;
console.log(JSON.stringify({ portKept, transportStillHeld, closes, closeResolved }));
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.portKept, false, 'old port must be collectable after driver-confirmed close');
  assert.equal(parsed.transportStillHeld, false);
  assert.equal(parsed.closes, 1);
  assert.equal(parsed.closeResolved, 1);
});

test('item 79: rejected driver close that drops isOpen stays unreleased and does not busy-loop', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-REJECT-REAL',
    closeTimeoutMs: 40,
    closePlans: [{ kind: 'reject' }],
    bindingDropsIsOpenAtCloseStart: true,
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.errorNotifications.length >= 1, { label: 'close rejection error' });
  await delay(90);

  assert.equal(h.metrics.closeCalls, 1, 'a rejected close must not be retried through a fake Port is not open success');
  assert.equal(h.metrics.openAttempts, 1, 'same-port reconnect must wait for a confirmed close');
  assert.equal(h.metrics.busyFailures, 0, 'a rejected close must not trigger a busy reconnect loop');
  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.lockHeld, true, 'the binding still holds the OS handle');
  assert.equal(h.closeNotifications.length, 0, 'a rejected close is not a driver-confirmed close');
  assert.equal(h.session.getState(), 'waiting-device');
  assert.equal(oldTransport.isOpen, true, 'the handle is not confirmed released');

  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.failed, true);
  assert.equal(release.retired, 1);

  await assert.rejects(
    () => h.session.close(),
    (error) => error.code === 'session/close-failed',
    'session close must surface the prior driver close failure instead of reporting released',
  );
  assert.equal(h.session.getState(), 'error');
  assert.equal(h.metrics.closeCalls, 1, 'close must not fall through to a second binding close after isOpen was dropped');
  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.closeNotifications.length, 0);
  const afterClose = h.session.getTransportReleaseState();
  assert.equal(afterClose.released, false);
  assert.equal(afterClose.failed, true);
  assert.equal(oldTransport.isOpen, true);
});

test('item 79: same-port reconnect recovers after a rejected close is retried and confirmed', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-REJECT-RETRY',
    closeTimeoutMs: 120,
    closePlans: [{ kind: 'reject' }, { kind: 'gate', mode: 'resolve' }],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 2, { label: 'retry close started' });
  await delay(50);

  const duringRetry = h.session.getTransportReleaseState();
  assert.equal(h.session.getState(), 'waiting-device');
  assert.equal(duringRetry.pending, true);
  assert.equal(duringRetry.released, false);
  assert.equal(h.metrics.closeCalls, 2);
  assert.equal(h.metrics.closeRejected, 1);
  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.metrics.openAttempts, 1, 'no new transport may open while the retried close is pending');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(h.closeNotifications.length, 0);
  assert.equal(oldTransport.isOpen, true);

  h.releaseClose(2);
  await waitFor(
    () => h.metrics.openSuccesses >= 2 && h.session.getState() === 'connected',
    { label: 'reconnect after delayed close confirmation' },
  );
  await delay(15);

  assert.equal(h.metrics.openAttempts, 2);
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(h.metrics.closeCalls, 2, 'recovery must not issue an extra close on the old handle');
  assert.equal(h.metrics.closeResolved, 1);
  assert.equal(h.closeNotifications.length, 1);
  assert.equal(h.closeNotifications[0].transport, oldTransport);
  assert.equal(h.closeNotifications[0].isOpen, false);
  assert.equal(oldTransport.isOpen, false);
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, true);
  assert.equal(release.pending, false);
  assert.equal(release.failed, false);
  assert.equal(release.retired, 0);

  await h.session.write('after-retry');
  assert.deepEqual(h.metrics.tx, [{ connId: 2, text: 'after-retry' }]);
  await h.session.close();
});

test('item 79: explicit close racing a read failure during flush stays unreleased until the driver confirms close', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-FLUSH-RACE',
    closeTimeoutMs: 100,
    flushGate: true,
    closePlans: [{ kind: 'gate', mode: 'resolve' }],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  let closeOutcome = 'resolved';
  const closing = h.session.close().then(
    () => { closeOutcome = 'resolved'; },
    (error) => { closeOutcome = error.code || error.message; },
  );
  await waitFor(() => h.flushStarted, { label: 'flush started' });
  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'internal close started during flush' });
  assert.equal(h.session.getState(), 'connected');
  assert.equal(oldTransport.isOpen, true);

  h.releaseFlush();
  await closing;

  assert.equal(closeOutcome, 'session/close-timeout', 'flush racing a read failure must not claim release');
  assert.equal(h.metrics.closeCalls, 1, 'the explicit close must reuse the in-flight driver close');
  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.lockHeld, true);
  assert.equal(h.closeNotifications.length, 0);
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.session.getState(), 'error');
  const pendingRelease = h.session.getTransportReleaseState();
  assert.equal(pendingRelease.released, false);
  assert.equal(pendingRelease.failed, true);
  assert.equal(pendingRelease.pending, false);

  h.releaseClose(1);
  await waitFor(() => h.metrics.closeResolved === 1, { label: 'late native close' });
  await waitFor(() => h.closeNotifications.length === 1, { label: 'late close notification' });
  assert.equal(oldTransport.isOpen, false);
  assert.equal(h.closeNotifications[0].transport, oldTransport);
  assert.equal(h.closeNotifications[0].isOpen, false);
  assert.equal(h.session.getTransportReleaseState().released, true);

  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
  assert.equal(h.metrics.closeCalls, 1, 'retry close after release must not call the old binding again');
});

test('item 79: internal close settles a hung write as unconfirmed and a later close drains the residual ledger', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-PENDING-WRITE',
    closeTimeoutMs: 80,
    hangWrites: true,
    closePlans: [{ kind: 'gate', mode: 'resolve' }],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  const result = await oldTransport.write('pending');
  const completion = result[WRITE_COMPLETION];
  let settled = false;
  let outcome = null;
  completion.then(
    (value) => { settled = true; outcome = value; },
    (error) => { settled = true; outcome = { error }; },
  );
  await waitFor(() => h.metrics.writeStarts.length === 1, { label: 'binding write start' });

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'internal close start' });
  h.releaseClose(1);
  await waitFor(() => h.metrics.closeResolved === 1, { label: 'internal close complete' });
  await waitFor(() => settled, { label: 'pending write completion' });
  await waitFor(() => oldTransport.isOpen === false, { label: 'old transport handle cleared' });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'session/write-unconfirmed');

  let closeOutcome = 'resolved';
  try {
    await oldTransport.close();
  } catch (error) {
    closeOutcome = error.code || error.message;
  }
  assert.equal(closeOutcome, 'resolved', 'close() must resolve and drain when the old port is already detached');
  assert.equal(settled, true);
  assert.equal(outcome.error.code, 'session/write-unconfirmed');
  await h.session.close();
});

test('item 79: session pending write settles after internal close and reconnect, and stays settled after session close', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-PENDING-SESSION',
    closeTimeoutMs: 80,
    hangWrites: true,
    closePlans: [{ kind: 'gate', mode: 'resolve' }],
  });
  await h.openAndWaitForRead();

  const result = await h.session.write('session-pending');
  const completion = result[WRITE_COMPLETION];
  let settled = false;
  let outcome = null;
  completion.then(
    (value) => { settled = true; outcome = value; },
    (error) => { settled = true; outcome = { error }; },
  );
  await waitFor(() => h.metrics.writeStarts.length === 1, { label: 'binding write start' });

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'internal close start' });
  h.releaseClose(1);
  await waitFor(
    () => h.metrics.closeResolved === 1 && h.metrics.openSuccesses >= 2 && h.session.getState() === 'connected',
    { label: 'internal close and reconnect' },
  );
  await waitFor(() => settled, { label: 'session write completion while reconnected' });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.code, 'session/write-unconfirmed');
  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
  await delay(10);
  assert.equal(settled, true);
  assert.equal(outcome.error.code, 'session/write-unconfirmed');
});

test('item 79: hung driver write is collectable after internal close settles it unconfirmed', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const serialPortUrl = pathToFileURL(path.join(repoRoot, 'node_modules/serialport/dist/index.js')).href;
  const script = `
import { SerialPort } from ${JSON.stringify(serialPortUrl)};
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
const WRITE_COMPLETION = Symbol.for('skylight.serial.writeCompletion');
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const waitFor = async (predicate, label = 'condition') => {
  for (let i = 0; i < 300; i += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('waitFor timeout: ' + label);
};
const ports = [];
let currentRead = null;
let closeCalls = 0;
let closeResolved = 0;
let releaseWrite = null;
const binding = {
  async open() {
    let isOpen = true;
    return {
      get isOpen() { return isOpen; },
      async set() {},
      async flush() {},
      async close() {
        closeCalls += 1;
        isOpen = false;
        closeResolved += 1;
      },
      write() {
        return new Promise((resolve) => { releaseWrite = resolve; });
      },
      read(buffer, offset) {
        const deferred = Promise.withResolvers();
        currentRead = { reject(err) { deferred.reject(err); } };
        return deferred.promise;
      },
    };
  },
};
const transport = new SerialPortTransport({
  path: 'MOCK-79-PENDING-GC',
  closeTimeoutMs: 500,
  nativePurge: () => false,
  portFactory(options) {
    const port = new SerialPort({ ...options, binding });
    ports.push(new WeakRef(port));
    return port;
  },
});
await transport.open();
await waitFor(() => currentRead !== null, 'read');
const result = await transport.write('pending');
let settled = false;
let outcomeCode = null;
result[WRITE_COMPLETION].then(
  (value) => { settled = true; outcomeCode = value?.error?.code ?? null; },
  (error) => { settled = true; outcomeCode = error?.code ?? null; },
);
await waitFor(() => releaseWrite !== null, 'binding write start');
currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
await waitFor(() => closeCalls === 1 && closeResolved === 1 && !transport.isOpen, 'internal close');
await waitFor(() => settled, 'completion settled');
await nextTurn();
for (let i = 0; i < 20; i += 1) {
  await nextTurn();
  global.gc();
}
const portKept = ports[0].deref() !== undefined;
let closeOutcome = 'resolved';
try {
  await transport.close();
} catch (error) {
  closeOutcome = error?.code || error?.message;
}
console.log(JSON.stringify({ portKept, settled, outcomeCode, closeOutcome, releaseWriteHeld: typeof releaseWrite === 'function' }));
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.settled, true);
  assert.equal(parsed.outcomeCode, 'session/write-unconfirmed');
  assert.equal(parsed.portKept, false, 'a hung binding write must not retain the detached old port');
  assert.equal(parsed.closeOutcome, 'resolved');
});

test('item 79: a retry answering Port is not open cannot turn a prior close rejection into release', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-79-RETRY-NOT-OPEN',
    closeTimeoutMs: 120,
    closePlans: [
      { kind: 'reject' },
      { kind: 'gate', mode: 'reject', message: 'Port is not open' },
    ],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 2, { label: 'retry close started' });
  h.releaseClose(2);
  await delay(50);

  assert.equal(h.metrics.closeCalls, 2);
  assert.equal(h.metrics.closeRejected, 2, 'both close rejections are binding failures');
  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.metrics.openAttempts, 1, 'the old handle is still unconfirmed');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(h.closeNotifications.length, 0);
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.session.getState(), 'waiting-device');
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false, 'Port is not open must not override the prior close rejection');
  assert.equal(release.failed, true);
  assert.equal(release.pending, false);
  assert.equal(release.retired, 1);

  await assert.rejects(
    () => h.session.close(),
    (error) => error.code === 'session/close-failed',
  );
  const afterClose = h.session.getTransportReleaseState();
  assert.equal(afterClose.released, false);
  assert.equal(afterClose.failed, true);
  assert.equal(oldTransport.isOpen, true);
});
