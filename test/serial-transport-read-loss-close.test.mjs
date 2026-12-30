import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialSession } from '../host/serial-session.js';
import { SerialLogService } from '../host/serial-service.js';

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
  absenceTimeoutMs = 0,
  resolveTarget = null,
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
    absenceTimeoutMs,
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
    resolvePort: resolveTarget ?? (async () => ({ path })),
  });

  return {
    session,
    metrics,
    transports,
    transportRefs,
    portRefs,
    portFactory,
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
    holdNextClose() {
      closeGateOpen = false;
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
  absenceTimeoutMs = 0,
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
    absenceTimeoutMs,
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
    portFactory,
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


function createServiceHarness({
  path = 'COM7',
  pnpId = 'USB\\VID_303A&PID_1001\\ITEM281-SERVICE',
  closeTimeoutMs = 25,
  absenceTimeoutMs = 80,
  reconnectDelaysMs = [10],
  closePlan = 'gate',
} = {}) {
  const metrics = {
    openAttempts: 0,
    openSuccesses: 0,
    busyFailures: 0,
    closeCalls: 0,
    closeResolved: 0,
    closeRejected: 0,
  };
  const transports = [];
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
          if (closePlan === 'reject') {
            const deferred = Promise.withResolvers();
            closeGates.push({ kind: 'reject', deferred });
            try {
              await deferred.promise;
            } catch (error) {
              metrics.closeRejected += 1;
              throw error;
            }
            isOpen = false;
            lockHeld = false;
            metrics.closeResolved += 1;
            return;
          }
          if (!closeGateOpen) {
            const deferred = Promise.withResolvers();
            closeGates.push({ kind: 'gate', deferred });
            await deferred.promise;
          }
          isOpen = false;
          lockHeld = false;
          metrics.closeResolved += 1;
        },
        write() {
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

  const service = new SerialLogService({
    catalog: { list: async () => [{ path, pnpId, stableId: pnpId }] },
    discoveryScanIntervalMs: 0,
    transportFactory: (options) => {
      const transport = new SerialPortTransport({
        ...options,
        closeTimeoutMs,
        nativePurge: () => false,
        portFactory: (openOptions) => new SerialPort({ ...openOptions, binding }),
      });
      transports.push(transport);
      return transport;
    },
  });

  return {
    service,
    metrics,
    transports,
    path,
    pnpId,
    get currentRead() {
      return currentRead;
    },
    get lockHeld() {
      return lockHeld;
    },
    get connSeq() {
      return connSeq;
    },
    async openProject(projectKey, { path: openPath = path, stableId = pnpId, ...rest } = {}) {
      const scope = { level: 'project', projectKey };
      const session = await service.open({
        projectKey,
        scope,
        path: openPath,
        stableId,
        baudRate: 115200,
        absenceTimeoutMs,
        reconnectDelaysMs,
        ...rest,
      });
      return { session, scope };
    },
    async waitForRead(expectedConn = connSeq) {
      await waitFor(
        () => currentRead !== null && currentRead.connId === expectedConn,
        { label: `binding read #${expectedConn}` },
      );
    },
    rejectRead(message = 'unplug') {
      const read = currentRead;
      assert.ok(read !== null, 'expected a pending binding.read');
      read.reject(Object.assign(new Error(message), { code: 'EIO' }));
    },
    releaseClose() {
      closeGateOpen = true;
      for (const entry of closeGates.splice(0)) {
        if (entry.kind === 'reject') entry.deferred.resolve();
        else entry.deferred.resolve();
      }
    },
    rejectClose(message = 'close rejected') {
      const entry = closeGates.find((item) => item.kind === 'reject');
      assert.ok(entry !== undefined, 'expected a pending rejecting close gate');
      closeGates.splice(closeGates.indexOf(entry), 1);
      entry.deferred.reject(Object.assign(new Error(message), { code: 'EIO', syscall: 'close' }));
    },
    async dispose() {
      closeGateOpen = true;
      for (const entry of closeGates.splice(0)) entry.deferred.resolve();
      await service.dispose();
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
  assert.equal(h.session.getState(), 'waiting-device', 'a hung native close must degrade out of connected without an active close');
  assert.equal(h.session.degraded, true);
  assert.equal(h.session.closePending, true);
  const degradedCloseState = oldTransport.getCloseState();
  assert.equal(degradedCloseState.status, 'degraded');
  assert.equal(degradedCloseState.pending, true);
  assert.equal(degradedCloseState.degraded, true);
  assert.equal(degradedCloseState.released, false);
  const degradedRelease = h.session.getTransportReleaseState();
  assert.equal(degradedRelease.released, false);
  assert.equal(degradedRelease.pending, true);
  assert.equal(degradedRelease.degraded, true);
  assert.equal(degradedRelease.closePending, true);
  assert.equal(degradedRelease.failed, false);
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

test('item 281: spontaneous read failure degrades out of connected within a bound, keeps the gate, and recovers once on late release', async () => {
  const h = createGatedHarness({ path: 'MOCK-281-DEGRADED', closeTimeoutMs: 40, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  const readFailedAt = Date.now();
  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'stream-initiated driver close' });
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'bounded degraded state', timeoutMs: 400 });
  assert.ok(Date.now() - readFailedAt >= 25, 'degradation must wait for the bounded close timeout, not fail immediately');
  assert.ok(Date.now() - readFailedAt < 350, 'degradation must be bounded');

  assert.equal(h.metrics.closeResolved, 0);
  assert.equal(h.metrics.openAttempts, 1, 'degraded state must not race the held handle');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(h.lockHeld, true);
  assert.equal(oldTransport.isOpen, true, 'handle ownership stays with the transport while close is unconfirmed');
  assert.equal(h.closeNotifications.length, 0, 'degraded state is not a driver-confirmed close');
  assert.equal(oldTransport.closePending, true);
  assert.equal(oldTransport.degraded, true);
  const closeState = oldTransport.getCloseState();
  assert.equal(closeState.status, 'degraded');
  assert.equal(closeState.pending, true);
  assert.equal(closeState.degraded, true);
  assert.equal(closeState.timedOut, true);
  assert.equal(closeState.released, false);
  assert.equal(closeState.timeoutMs, 40);
  assert.equal(Number.isFinite(closeState.startedAt), true);

  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.pending, true);
  assert.equal(release.failed, false);
  assert.equal(release.degraded, true);
  assert.equal(release.closePending, true);
  assert.equal(release.closePendingTimeoutMs, 40);
  assert.equal(Number.isFinite(release.closePendingSince), true);
  const degradedInfo = h.session.getInfo();
  assert.equal(degradedInfo.state, 'waiting-device');
  assert.equal(degradedInfo.degraded, true);
  assert.equal(degradedInfo.closePending, true);
  const degradedPending = h.session.getClosePendingState();
  assert.equal(degradedPending.pending, true);
  assert.equal(degradedPending.degraded, true);
  assert.equal(degradedPending.timeoutMs, 40);
  assert.equal(stateFrames.at(-1).state, 'waiting-device');
  assert.equal(stateFrames.at(-1).code, 'session/close-timeout');
  assert.equal(stateFrames.at(-1).degraded, true);
  assert.equal(stateFrames.at(-1).closePending, true);
  assert.equal(stateFrames.at(-1).lossCause, 'close-pending');

  // Same-port path gate stays in force: another transport cannot touch the binding.
  const rival = new SerialPortTransport({
    path: 'MOCK-281-DEGRADED',
    closeTimeoutMs: 40,
    nativePurge: () => false,
    portFactory: h.portFactory,
  });
  await assert.rejects(
    () => rival.open(),
    (error) => error.code === 'session/close-timeout' && error.name === 'SerialPortClosePendingError',
    'same-port open must be rejected by the unconfirmed-close gate',
  );
  assert.equal(h.metrics.openAttempts, 1, 'the gate must reject before any binding open');

  h.releaseClose();
  await waitFor(
    () => h.session.getState() === 'connected' && h.metrics.openSuccesses >= 2,
    { label: 'late release recovery' },
  );
  await delay(15);
  unsubscribe();

  assert.equal(h.closeNotifications.length, 1, 'late driver close must notify exactly once');
  assert.equal(h.closeNotifications[0], oldTransport);
  assert.equal(h.closeNotificationOpenStates[0], false, 'late close must observe the released handle');
  assert.equal(oldTransport.isOpen, false);
  assert.equal(oldTransport.closePending, false);
  assert.equal(oldTransport.degraded, false);
  assert.equal(oldTransport.getCloseState().status, 'released');
  assert.equal(oldTransport.getCloseState().released, true);
  assert.equal(h.session.degraded, false);
  assert.equal(h.session.closePending, false);
  assert.equal(h.session.getClosePendingState(), null);
  const recoveredRelease = h.session.getTransportReleaseState();
  assert.equal(recoveredRelease.released, true);
  assert.equal(recoveredRelease.pending, false);
  assert.equal(recoveredRelease.degraded, false);
  assert.equal(recoveredRelease.closePending, false);
  assert.equal(h.metrics.openAttempts, 2);
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(h.lockHeld, true, 'the new connection owns the same-port lock');
  const degradedTransitions = stateFrames.filter((frame) => frame.state === 'waiting-device');
  assert.equal(degradedTransitions.length, 1, 'late recovery must not re-enter degraded state');
  assert.equal(stateFrames.at(-1).state, 'connected');

  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 281: transport close-pending observer fires once and late driver close notifies once without active close', async () => {
  let currentRead = null;
  let closeGate = Promise.withResolvers();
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
          await closeGate.promise;
          isOpen = false;
          closeResolved += 1;
        },
        write() { return Promise.resolve(); },
        read(buffer, offset) {
          const deferred = Promise.withResolvers();
          currentRead = { reject(error) { deferred.reject(error); } };
          return deferred.promise;
        },
      };
    },
  };
  const transport = new SerialPortTransport({
    path: 'MOCK-281-TRANSPORT',
    closeTimeoutMs: 35,
    nativePurge: () => false,
    portFactory: (options) => new SerialPort({ ...options, binding }),
  });
  const pendingNotifications = [];
  const observedBySecondObserver = [];
  const closeNotifications = [];
  transport.onClosePending((state) => pendingNotifications.push(state));
  transport.onClosePending((state) => {
    state.status = 'POLLUTED';
    state.path = 'POLLUTED';
    state.error = { name: 'Polluted', message: 'polluted', code: 'POLLUTED' };
  });
  transport.onClosePending((state) => observedBySecondObserver.push(state));
  transport.onClose(() => closeNotifications.push({ isOpen: transport.isOpen, state: transport.getCloseState() }));
  await transport.open();
  await waitFor(() => currentRead !== null, { label: 'binding read' });

  currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
  await waitFor(() => closeCalls === 1, { label: 'stream-initiated close' });
  assert.equal(transport.getCloseState().status, 'close-pending');
  assert.equal(transport.getCloseState().degraded, false);
  assert.equal(transport.isOpen, true);

  await waitFor(() => transport.getCloseState().degraded === true, { label: 'degraded close state', timeoutMs: 300 });
  assert.equal(pendingNotifications.length, 1, 'close-pending degradation must notify exactly once');
  assert.equal(pendingNotifications[0].status, 'degraded');
  assert.equal(pendingNotifications[0].pending, true);
  assert.equal(pendingNotifications[0].released, false);
  assert.equal(observedBySecondObserver.length, 1);
  assert.equal(observedBySecondObserver[0].status, 'degraded', 'observer payloads must not share mutable state');
  assert.equal(observedBySecondObserver[0].path, 'MOCK-281-TRANSPORT');
  assert.equal(observedBySecondObserver[0].error, null);
  const mutableSnapshot = transport.getCloseState();
  mutableSnapshot.status = 'MUTATED';
  mutableSnapshot.path = 'MUTATED';
  assert.equal(transport.getCloseState().status, 'degraded', 'getCloseState must return an isolated snapshot');
  assert.equal(transport.getCloseState().path, 'MOCK-281-TRANSPORT');
  assert.equal(closeNotifications.length, 0, 'degradation must not masquerade as a driver-confirmed close');
  assert.equal(transport.isOpen, true, 'the OS handle is still owned while release is unconfirmed');
  assert.equal(transport.closePending, true);
  assert.equal(transport.degraded, true);

  closeGate.resolve();
  await waitFor(() => closeResolved === 1 && transport.isOpen === false, { label: 'late driver release' });
  await waitFor(() => closeNotifications.length === 1, { label: 'single late close notification' });
  await delay(15);
  assert.equal(pendingNotifications.length, 1, 'late release must not repeat degradation notification');
  assert.equal(closeNotifications.length, 1, 'late driver completion must notify close exactly once');
  assert.equal(closeNotifications[0].isOpen, false);
  assert.equal(closeNotifications[0].state.status, 'released');
  assert.equal(closeNotifications[0].state.released, true);
  assert.equal(transport.getCloseState().status, 'released');
  assert.equal(transport.getCloseState().pending, false);
  assert.equal(transport.getCloseState().degraded, false);
  assert.equal(transport.getCloseState().released, true);
});

test('item 281 review P1: public open during degraded close rejects and preserves old handle ownership', async () => {
  const h = createGatedHarness({ path: 'MOCK-281-OPEN-DEGRADED', closeTimeoutMs: 40, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'degraded state', timeoutMs: 400 });
  assert.equal(stateFrames.at(-1).reconnectAttempt, 0, 'degradation frame must not expose a stale reconnect attempt');
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.session.getTransportReleaseState().released, false);

  await assert.rejects(
    () => h.session.open(),
    (error) => error.code === 'session/close-timeout' && error.details?.cause === 'SessionClosePending',
    'public open must not abandon the degraded transport',
  );
  assert.equal(h.session.getState(), 'waiting-device');
  assert.equal(h.metrics.openAttempts, 1, 'the open guard must reject before touching any binding');
  assert.equal(h.metrics.busyFailures, 0);
  assert.equal(oldTransport.isOpen, true, 'old transport still owns the driver handle');
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.pending, true);
  assert.equal(release.degraded, true);
  assert.equal(release.retired, 0);
  assert.equal(h.session.degraded, true);
  assert.equal(h.session.getInfo().degraded, true);
  assert.equal(h.session.getClosePendingState().pending, true);

  const closeStarted = Date.now();
  await assert.rejects(
    () => h.session.close(),
    (error) => error.code === 'session/close-timeout',
    'closing must report the held handle instead of releasing the lock',
  );
  assert.ok(Date.now() - closeStarted >= 25, 'active close keeps its bounded wait');
  assert.equal(h.session.getState(), 'error');
  const afterCloseRelease = h.session.getTransportReleaseState();
  assert.equal(afterCloseRelease.released, false);
  assert.equal(afterCloseRelease.failed, true);
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.lockHeld, true);

  h.releaseClose();
  await waitFor(() => oldTransport.isOpen === false, { label: 'late handle release' });
  await waitFor(() => h.session.getTransportReleaseState().released === true, { label: 'late release state' });
  unsubscribe();
  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 281 review P1: service physical lock stays held while degraded session refuses public open', async () => {
  const projectKey = 'C:/fake/project-281';
  const scope = { level: 'project', projectKey };
  const PNP = 'USB\\VID_303A&PID_1001\\ITEM281-LOCK';
  let currentRead = null;
  const closeGate = Promise.withResolvers();
  let openAttempts = 0;
  let closeCalls = 0;
  let lockHeld = false;
  const binding = {
    async open() {
      if (lockHeld) throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      lockHeld = true;
      openAttempts += 1;
      let isOpen = true;
      return {
        get isOpen() { return isOpen; },
        async set() {},
        async flush() {},
        async close() {
          closeCalls += 1;
          await closeGate.promise;
          isOpen = false;
          lockHeld = false;
        },
        write() { return Promise.resolve(); },
        read(buffer, offset) {
          const deferred = Promise.withResolvers();
          currentRead = { reject(error) { deferred.reject(error); } };
          return deferred.promise;
        },
      };
    },
  };
  const transports = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM7', pnpId: PNP, stableId: PNP }] },
    discoveryScanIntervalMs: 0,
    transportFactory: (options) => {
      const transport = new SerialPortTransport({
        ...options,
        closeTimeoutMs: 40,
        nativePurge: () => false,
        portFactory: (openOptions) => new SerialPort({ ...openOptions, binding }),
      });
      transports.push(transport);
      return transport;
    },
  });
  try {
    const session = await service.open({
      projectKey,
      scope,
      path: 'COM7',
      stableId: PNP,
      baudRate: 115200,
    });
    assert.equal(session.getState(), 'connected');
    await waitFor(() => currentRead !== null, { label: 'service binding read' });
    currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
    await waitFor(() => session.getState() === 'waiting-device', { label: 'service degraded state', timeoutMs: 500 });
    const oldTransport = transports[0];
    assert.equal(oldTransport.isOpen, true);

    await assert.rejects(
      () => session.open(),
      (error) => error.code === 'session/close-timeout',
    );
    assert.equal(openAttempts, 1, 'public open must not reach the driver');
    assert.equal(session.getTransportReleaseState().released, false);
    assert.equal(oldTransport.isOpen, true);

    const otherProject = 'C:/fake/project-281-b';
    const otherScope = { level: 'project', projectKey: otherProject };
    await assert.rejects(
      () => service.open({ projectKey: otherProject, scope: otherScope, path: 'COM7', baudRate: 115200 }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
      'another project must not acquire the still-held physical lock',
    );
    assert.equal(openAttempts, 1, 'lock-held open must make zero driver calls');

    await assert.rejects(
      () => service.close(session.getInfo().id, { scope }),
      (error) => error.code === 'session/close-timeout',
      'service close must not resolve while the driver handle is still held',
    );
    assert.equal(oldTransport.isOpen, true);
    assert.equal(openAttempts, 1);
    await assert.rejects(
      () => service.open({ projectKey: otherProject, scope: otherScope, path: 'COM7', baudRate: 115200 }),
      (error) => error.code === 'port/busy',
      'failed close must not release the physical lock early',
    );

    closeGate.resolve();
    await waitFor(() => oldTransport.isOpen === false, { label: 'service late release' });
    await delay(5);
  } finally {
    closeGate.resolve();
    await service.dispose();
  }
});

test('item 281 review P2-1: late close rejection is reflected consistently as failed by transport and session', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-281-LATE-REJECT',
    closeTimeoutMs: 40,
    closePlans: [{ kind: 'gate', mode: 'reject' }],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'degraded state', timeoutMs: 400 });
  assert.equal(oldTransport.getCloseState().status, 'degraded');
  h.rejectClose(1);
  await waitFor(() => oldTransport.getCloseState().status === 'failed', { label: 'transport failed close state' });
  await waitFor(() => h.session.closeFailed === true, { label: 'session failed close state' });
  await delay(10);

  const closeState = oldTransport.getCloseState();
  assert.equal(closeState.status, 'failed');
  assert.equal(closeState.pending, false);
  assert.equal(closeState.degraded, false);
  assert.equal(closeState.released, false);
  assert.equal(closeState.error.code, 'EIO');
  assert.equal(oldTransport.isOpen, true, 'failed close still owns the driver handle');

  const info = h.session.getInfo();
  assert.equal(info.degraded, false);
  assert.equal(info.closePending, false);
  assert.equal(info.failed, true);
  assert.equal(info.closeFailed, true);
  assert.equal(info.closeErrorCode, 'EIO');
  const pendingState = h.session.getClosePendingState();
  assert.equal(pendingState.status, 'failed');
  assert.equal(pendingState.pending, false);
  assert.equal(pendingState.degraded, false);
  assert.equal(pendingState.failed, true);
  assert.equal(pendingState.error.code, 'EIO');
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.pending, false);
  assert.equal(release.failed, true);
  assert.equal(release.degraded, false);
  assert.equal(release.closePending, false);
  assert.equal(release.closeFailed, true);
  assert.equal(release.closeError.code, 'EIO');

  // Snapshots are isolated; mutating one must not poison later reads.
  closeState.error.code = 'MUTATED';
  pendingState.error.code = 'MUTATED';
  pendingState.failed = false;
  release.closeError.code = 'MUTATED';
  assert.equal(oldTransport.getCloseState().error.code, 'EIO', 'transport error snapshot must be cloned');
  assert.equal(h.session.getClosePendingState().failed, true, 'session close issue snapshot must be cloned');
  assert.equal(h.session.getClosePendingState().error.code, 'EIO');
  assert.equal(h.session.getTransportReleaseState().closeError.code, 'EIO');
  assert.equal(h.session.getTransportReleaseState().failed, true);
  assert.equal(stateFrames.at(-1).state, 'waiting-device');
  assert.equal(stateFrames.at(-1).code, 'session/close-failed');
  assert.equal(stateFrames.at(-1).degraded, false);
  assert.equal(stateFrames.at(-1).closePending, false);
  assert.equal(stateFrames.at(-1).closeFailed, true);

  await assert.rejects(
    () => h.session.open(),
    (error) => error.code === 'session/close-timeout',
    'failed unconfirmed close must still block public open',
  );
  const rival = new SerialPortTransport({
    path: 'MOCK-281-LATE-REJECT',
    closeTimeoutMs: 40,
    nativePurge: () => false,
    portFactory: h.portFactory,
  });
  await assert.rejects(
    () => rival.open(),
    (error) => error.code === 'session/close-timeout' && error.name === 'SerialPortClosePendingError',
    'same-port gate stays in force after late rejection',
  );
  assert.equal(h.metrics.openAttempts, 1, 'gate must reject before touching the binding');
  assert.equal(h.session.degraded, false);
  assert.equal(h.session.closePending, false);
  assert.equal(h.session.closeFailed, true);
});


test('item 281 review P2: late close success after device/timeout keeps terminal error and allows manual retry', async () => {
  const h = createGatedHarness({
    path: 'MOCK-281-TERMINAL-SUCCESS',
    closeTimeoutMs: 25,
    reconnectDelaysMs: [10],
    absenceTimeoutMs: 80,
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'error', { label: 'terminal device timeout', timeoutMs: 600 });
  assert.equal(stateFrames.at(-1).state, 'error');
  assert.equal(stateFrames.at(-1).code, 'device/timeout');
  await assert.rejects(
    () => h.session.waitForOnline({ timeoutMs: 20 }),
    (error) => error.code === 'device/timeout',
  );
  assert.equal(oldTransport.isOpen, true);
  assert.equal(h.session.getTransportReleaseState().released, false);
  assert.equal(h.metrics.openAttempts, 1);

  h.releaseClose();
  await waitFor(() => oldTransport.isOpen === false, { label: 'late close release' });
  await waitFor(
    () => stateFrames.some((frame) => frame.code === 'device/timeout'
      && frame.closePending === false
      && frame.degraded === false
      && frame.closeFailed === false),
    { label: 'terminal settlement frame' },
  );
  await waitFor(() => h.session.getTransportReleaseState().released === true, { label: 'release view after late close' });
  await delay(30);

  assert.equal(h.session.getState(), 'error', 'late close success must preserve the terminal timeout state');
  const info = h.session.getInfo();
  assert.equal(info.state, 'error');
  assert.equal(info.degraded, false);
  assert.equal(info.closePending, false);
  assert.equal(info.failed, false);
  assert.equal(info.closeFailed, false);
  assert.equal(info.closeErrorCode, undefined);
  const lastFrame = stateFrames.at(-1);
  assert.equal(lastFrame.state, 'error');
  assert.equal(lastFrame.code, 'device/timeout');
  assert.equal(lastFrame.degraded, false);
  assert.equal(lastFrame.closePending, false);
  assert.equal(lastFrame.closeFailed, false);
  assert.equal(lastFrame.closeErrorCode, undefined);
  assert.match(lastFrame.message, /设备离线超时/);
  assert.equal(h.session.getClosePendingState(), null);
  await assert.rejects(
    () => h.session.waitForOnline({ timeoutMs: 20 }),
    (error) => error.code === 'device/timeout',
    'late success must not rewrite waitForOnline to device/offline',
  );
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, true);
  assert.equal(release.pending, false);
  assert.equal(release.failed, false);
  assert.equal(release.degraded, false);
  assert.equal(release.closeFailed, false);
  assert.equal(release.retired, 0);
  assert.equal(h.metrics.openAttempts, 1, 'terminal timeout must not auto-reconnect');
  assert.equal(h.metrics.busyFailures, 0);

  await h.session.open();
  assert.equal(h.session.getState(), 'connected');
  assert.equal(h.metrics.openAttempts, 2);
  assert.equal(h.metrics.openSuccesses, 2);
  assert.equal(h.session.getTransportReleaseState().released, true);
  unsubscribe();
  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 281 review P2: late close rejection after device/timeout keeps terminal error and failure metadata', async () => {
  const h = createAdversarialHarness({
    path: 'MOCK-281-TERMINAL-REJECT',
    closeTimeoutMs: 25,
    absenceTimeoutMs: 80,
    closePlans: [{ kind: 'gate', mode: 'reject' }],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'error', { label: 'terminal device timeout', timeoutMs: 600 });
  assert.equal(stateFrames.at(-1).code, 'device/timeout');
  assert.equal(oldTransport.isOpen, true);

  h.rejectClose(1);
  await waitFor(() => oldTransport.getCloseState().status === 'failed', { label: 'transport failed close' });
  await waitFor(
    () => stateFrames.some((frame) => frame.code === 'device/timeout' && frame.closeFailed === true),
    { label: 'terminal failed settlement frame' },
  );
  await delay(10);

  assert.equal(h.session.getState(), 'error', 'late close rejection must keep the terminal timeout state');
  assert.equal(stateFrames.at(-1).state, 'error');
  assert.equal(stateFrames.at(-1).code, 'device/timeout');
  assert.equal(stateFrames.at(-1).degraded, false);
  assert.equal(stateFrames.at(-1).closePending, false);
  assert.equal(stateFrames.at(-1).closeFailed, true);
  assert.equal(stateFrames.at(-1).closeErrorCode, 'EIO');
  const info = h.session.getInfo();
  assert.equal(info.state, 'error');
  assert.equal(info.degraded, false);
  assert.equal(info.closePending, false);
  assert.equal(info.failed, true);
  assert.equal(info.closeFailed, true);
  assert.equal(info.closeErrorCode, 'EIO');
  await assert.rejects(
    () => h.session.waitForOnline({ timeoutMs: 20 }),
    (error) => error.code === 'device/timeout',
  );
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.pending, false);
  assert.equal(release.failed, true);
  assert.equal(release.degraded, false);
  assert.equal(release.closeFailed, true);
  assert.equal(release.closeError.code, 'EIO');
  assert.equal(oldTransport.isOpen, true, 'failed close still owns the driver handle');
  assert.equal(h.lockHeld, true);
  await assert.rejects(
    () => h.session.open(),
    (error) => error.code === 'session/close-timeout' && error.details?.cause === 'SessionClosePending',
    'manual retry must stay blocked while the failed handle is held',
  );
  assert.equal(h.metrics.openAttempts, 1);
  assert.equal(h.session.getState(), 'error');
});

test('item 281 review P1: service close-retry-close chain keeps the old handle and cross-project physical lock until late release', async () => {
  const h = createServiceHarness({
    path: 'COM7',
    pnpId: 'USB\\VID_303A&PID_1001\\ITEM281-CHAIN',
    closeTimeoutMs: 25,
    absenceTimeoutMs: 80,
    closePlan: 'gate',
  });
  const projectKey = 'C:/fake/project-281-chain';
  const otherProject = 'C:/fake/project-281-chain-other';
  try {
    const opened = await h.openProject(projectKey);
    const { session, scope } = opened;
    const sessionId = session.getInfo().id;
    assert.equal(session.getState(), 'connected');
    await h.waitForRead(1);
    const oldTransport = h.transports[0];

    h.rejectRead();
    await waitFor(() => session.getState() === 'waiting-device', { label: 'service degraded state' });
    await waitFor(() => session.getState() === 'error', { label: 'service terminal timeout', timeoutMs: 600 });
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.metrics.openAttempts, 1);

    await assert.rejects(
      () => h.service.close(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout',
      'first explicit close must fail while the old driver close is hung',
    );
    assert.equal(h.service.getSession(sessionId, { scope }), session);
    assert.equal(session.getState(), 'error');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(session.getTransportReleaseState().released, false);
    assert.equal(session.getTransportReleaseState().failed, true);

    await assert.rejects(
      () => h.service.retry(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout',
      'retry must be rejected while the explicitly closed handle is still held',
    );
    assert.equal(h.transports.length, 1, 'failed retry must keep the original transport');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.metrics.openAttempts, 1, 'failed retry must not call binding.open');
    assert.equal(h.metrics.busyFailures, 0);
    assert.equal(session.getState(), 'error');
    const afterRetry = session.getTransportReleaseState();
    assert.equal(afterRetry.released, false);
    assert.equal(afterRetry.failed, true);
    assert.equal(afterRetry.retired, 0);

    await assert.rejects(
      () => h.service.close(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout',
      'second close must still fail while the same handle is held',
    );
    assert.equal(h.service.getSession(sessionId, { scope }), session);
    assert.equal(session.getState(), 'error');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    const afterSecondClose = session.getTransportReleaseState();
    assert.equal(afterSecondClose.released, false);
    assert.equal(afterSecondClose.failed, true);
    assert.equal(afterSecondClose.retired, 0);

    await assert.rejects(
      () => h.service.open({
        projectKey: otherProject,
        scope: { level: 'project', projectKey: otherProject },
        path: 'COM7',
        baudRate: 115200,
      }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
      'another project must not acquire the physical lock while the old handle is held',
    );
    assert.equal(h.metrics.openAttempts, 1, 'blocked cross-project open must not touch the binding');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);

    h.releaseClose();
    await waitFor(() => oldTransport.isOpen === false, { label: 'late driver close release' });
    await waitFor(() => session.getTransportReleaseState().released === true, { label: 'session release after late close' });
    assert.equal(session.getState(), 'error', 'late release must not auto-reconnect a closed session');

    const retried = await h.service.retry(sessionId, { scope });
    assert.equal(retried, session, 'retry after confirmed release must reuse the same session');
    assert.equal(session.getState(), 'connected');
    assert.equal(h.transports.length, 2);
    assert.equal(h.metrics.openAttempts, 2);
    assert.equal(h.metrics.openSuccesses, 2);
    await h.waitForRead(2);

    assert.equal(await h.service.close(sessionId, { scope }), true);
    assert.equal(session.getState(), 'disconnected');
    await waitFor(() => h.lockHeld === false, { label: 'final close releases the binding lock' });

    const other = await h.openProject(otherProject);
    assert.equal(other.session.getState(), 'connected');
    assert.equal(h.metrics.openAttempts, 3, 'confirmed release lets another project acquire the port');
    assert.equal(h.metrics.busyFailures, 0);
    await h.waitForRead(3);
    await h.service.close(other.session.getInfo().id, { scope: other.scope });
    assert.equal(other.session.getState(), 'disconnected');
  } finally {
    await h.dispose();
  }
});


test('item 281 review P2: service terminal timeout stays error after late close success and manual retry reconnects', async () => {
  const h = createServiceHarness({
    path: 'COM9',
    pnpId: 'USB\\VID_303A&PID_1001\\ITEM281-TERMINAL-OK',
    closeTimeoutMs: 25,
    absenceTimeoutMs: 80,
    closePlan: 'gate',
  });
  const projectKey = 'C:/fake/project-281-terminal-ok';
  try {
    const { session, scope } = await h.openProject(projectKey);
    const sessionId = session.getInfo().id;
    await h.waitForRead(1);
    const oldTransport = h.transports[0];
    const stateFrames = [];
    session.subscribe((frame) => {
      if (frame.type === 'state') stateFrames.push(frame);
    });

    h.rejectRead();
    await waitFor(() => session.getState() === 'waiting-device', { label: 'terminal-ok degraded state' });
    await waitFor(() => session.getState() === 'error', { label: 'terminal-ok timeout', timeoutMs: 600 });
    assert.equal(stateFrames.at(-1).code, 'device/timeout');
    assert.equal(oldTransport.isOpen, true);

    h.releaseClose();
    await waitFor(() => oldTransport.isOpen === false, { label: 'terminal-ok late release' });
    await waitFor(
      () => stateFrames.some((frame) => frame.code === 'device/timeout'
        && frame.closePending === false
        && frame.degraded === false
        && frame.closeFailed === false),
      { label: 'terminal-ok settlement frame' },
    );
    await waitFor(() => session.getTransportReleaseState().released === true, { label: 'terminal-ok release view' });
    await delay(20);

    assert.equal(session.getState(), 'error');
    assert.equal(session.getInfo().state, 'error');
    assert.equal(session.getInfo().closePending, false);
    assert.equal(session.getInfo().degraded, false);
    assert.equal(stateFrames.at(-1).state, 'error');
    assert.equal(stateFrames.at(-1).code, 'device/timeout');
    assert.equal(stateFrames.at(-1).closePending, false);
    assert.equal(stateFrames.at(-1).degraded, false);
    await assert.rejects(
      () => session.waitForOnline({ timeoutMs: 20 }),
      (error) => error.code === 'device/timeout',
    );
    assert.equal(h.metrics.openAttempts, 1, 'terminal timeout must not auto-reconnect before retry');

    const retried = await h.service.retry(sessionId, { scope });
    assert.equal(retried, session);
    assert.equal(session.getState(), 'connected');
    assert.equal(h.metrics.openAttempts, 2);
    assert.equal(h.metrics.openSuccesses, 2);
    await h.waitForRead(2);
    assert.equal(await h.service.close(sessionId, { scope }), true);
    assert.equal(session.getState(), 'disconnected');
  } finally {
    await h.dispose();
  }
});

test('item 281 review P2: service retry after terminal timeout and late close rejection stays error and does not return null', async () => {
  const h = createServiceHarness({
    path: 'COM8',
    pnpId: 'USB\\VID_303A&PID_1001\\ITEM281-REJECT',
    closeTimeoutMs: 25,
    absenceTimeoutMs: 80,
    closePlan: 'reject',
  });
  const projectKey = 'C:/fake/project-281-reject';
  try {
    const { session, scope } = await h.openProject(projectKey);
    const sessionId = session.getInfo().id;
    await h.waitForRead(1);
    const oldTransport = h.transports[0];
    const stateFrames = [];
    session.subscribe((frame) => {
      if (frame.type === 'state') stateFrames.push(frame);
    });

    h.rejectRead();
    await waitFor(() => session.getState() === 'waiting-device', { label: 'reject degraded state' });
    await waitFor(() => session.getState() === 'error', { label: 'reject terminal timeout', timeoutMs: 600 });
    assert.equal(stateFrames.at(-1).code, 'device/timeout');

    await assert.rejects(
      () => h.service.retry(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout',
      'manual retry while degraded/hung must reject rather than silently return',
    );
    assert.equal(session.getState(), 'error');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.metrics.openAttempts, 1);

    h.rejectClose();
    await waitFor(() => oldTransport.getCloseState().status === 'failed', { label: 'service transport failed close' });
    await waitFor(
      () => stateFrames.some((frame) => frame.code === 'device/timeout' && frame.closeFailed === true),
      { label: 'service terminal failed frame' },
    );
    await delay(10);

    assert.equal(session.getState(), 'error', 'late rejection must keep the service session in error');
    assert.equal(session.getInfo().state, 'error');
    assert.equal(session.getInfo().closeFailed, true);
    assert.equal(stateFrames.at(-1).state, 'error');
    assert.equal(stateFrames.at(-1).code, 'device/timeout');
    assert.equal(stateFrames.at(-1).closeFailed, true);
    await assert.rejects(
      () => session.waitForOnline({ timeoutMs: 20 }),
      (error) => error.code === 'device/timeout',
    );
    assert.equal(h.service.listSessions({ scope }).find((entry) => entry.id === sessionId)?.state, 'error');

    await assert.rejects(
      () => h.service.retry(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout',
      'service.retry must attempt from error and fail on the held handle instead of returning null',
    );
    assert.equal(session.getState(), 'error');
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(session.getTransportReleaseState().released, false);
    assert.equal(session.getTransportReleaseState().failed, true);
  } finally {
    await h.dispose();
  }
});


test('item 281 review P1: configure reconnecting window keeps the old transport in unified ownership and blocks open/retry', async () => {
  const h = createServiceHarness({
    path: 'COM10',
    pnpId: 'USB\\VID_303A&PID_1001\\ITEM281-CONFIGURE',
    closeTimeoutMs: 140,
    absenceTimeoutMs: 0,
    closePlan: 'gate',
  });
  const projectKey = 'C:/fake/project-281-configure';
  const otherProject = 'C:/fake/project-281-configure-other';
  try {
    const { session, scope } = await h.openProject(projectKey);
    const sessionId = session.getInfo().id;
    await h.waitForRead(1);
    const oldTransport = h.transports[0];

    h.rejectRead();
    await waitFor(() => h.metrics.closeCalls === 1, { label: 'read-loss close start before configure' });
    const configureOutcome = h.service.configureSerialSession(sessionId, { parity: 'even' }, { scope })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    await waitFor(() => session.getState() === 'reconnecting', { label: 'configure reconnecting window' });

    assert.equal(oldTransport.isOpen, true, 'the old handle is still open while configure waits for close');
    assert.equal(h.lockHeld, true);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    const windowRelease = session.getTransportReleaseState();
    assert.equal(windowRelease.released, false, 'reconnecting must not exempt the configure transport');
    assert.equal(windowRelease.pending, true);
    assert.equal(windowRelease.failed, false);
    assert.equal(windowRelease.degraded, false);
    assert.equal(windowRelease.closePending, true);
    assert.equal(windowRelease.retired, 1, 'configure old transport belongs to unified unreleased ownership');
    assert.equal(session.getClosePendingState()?.pending, true);

    await assert.rejects(
      () => session.open(),
      (error) => error.code === 'session/close-timeout' && error.details?.cause === 'SessionClosePending',
      'public open must be rejected during the configure reconnecting window',
    );
    assert.equal(session.getState(), 'reconnecting');
    assert.equal(session.getAttempt(), 1);
    assert.equal(session.getTransportReleaseState().released, false);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);

    const retriedDuring = await h.service.retry(sessionId, { scope });
    assert.equal(retriedDuring, null, 'service.retry must not reopen while configure owns the reconnecting window');
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(session.getState(), 'reconnecting');
    assert.equal(session.getTransportReleaseState().released, false);

    const configureResult = await configureOutcome;
    assert.equal(configureResult.ok, false);
    assert.equal(configureResult.error?.code, 'session/close-timeout');
    assert.equal(session.getState(), 'error');
    assert.equal(h.service.getSession(sessionId, { scope }), session);
    assert.equal(h.transports.length, 1, 'failed configure must not open a replacement transport');
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);
    const failedRelease = session.getTransportReleaseState();
    assert.equal(failedRelease.released, false);
    assert.equal(failedRelease.failed, true);
    assert.equal(failedRelease.retired, 1);

    await assert.rejects(
      () => h.service.retry(sessionId, { scope }),
      (error) => error.code === 'session/close-timeout' && error.details?.cause === 'SessionClosePending',
      'retry after configure failure must stay blocked by the held old transport',
    );
    assert.equal(session.getState(), 'error');
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);

    await assert.rejects(
      () => h.service.open({
        projectKey: otherProject,
        scope: { level: 'project', projectKey: otherProject },
        path: h.path,
        baudRate: 115200,
      }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
      'another project must not acquire the physical lock while configure old handle is held',
    );
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);

    h.releaseClose();
    await waitFor(() => oldTransport.isOpen === false, { label: 'configure old handle late release' });
    await waitFor(
      () => session.getTransportReleaseState().released === true,
      { label: 'configure release view after driver confirmation' },
    );
    assert.equal(session.getState(), 'error');

    const retried = await h.service.retry(sessionId, { scope });
    assert.equal(retried, session);
    assert.equal(session.getState(), 'connected');
    assert.equal(h.transports.length, 2);
    assert.equal(h.metrics.openAttempts, 2);
    assert.equal(h.metrics.openSuccesses, 2);
    await h.waitForRead(2);

    assert.equal(await h.service.close(sessionId, { scope }), true);
    await waitFor(() => h.lockHeld === false, { label: 'configure retry close releases binding lock' });
    const other = await h.openProject(otherProject);
    assert.equal(other.session.getState(), 'connected');
    assert.equal(h.metrics.openAttempts, 3);
    await h.service.close(other.session.getInfo().id, { scope: other.scope });
  } finally {
    await h.dispose();
  }
});

test('item 286: configure late close observed by direct open does not retain the released transport', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const transportUrl = pathToFileURL(path.join(repoRoot, 'host/serial-transport.js')).href;
  const sessionUrl = pathToFileURL(path.join(repoRoot, 'host/serial-session.js')).href;
  const serialPortUrl = pathToFileURL(path.join(repoRoot, 'node_modules/serialport/dist/index.js')).href;
  const script = `
import { SerialPort } from ${JSON.stringify(serialPortUrl)};
import { SerialPortTransport } from ${JSON.stringify(transportUrl)};
import { SerialSession } from ${JSON.stringify(sessionUrl)};
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (predicate, label, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(2);
  }
  throw new Error('waitFor timeout: ' + label);
};
let lockHeld = false;
let closeGateOpen = false;
const closeGates = [];
let connSeq = 0;
let currentRead = null;
const metrics = { openAttempts: 0, openSuccesses: 0, closeCalls: 0, closeResolved: 0 };
const portRefs = [];
const transportRefs = [];
const binding = {
  async open() {
    metrics.openAttempts += 1;
    if (lockHeld) throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
    lockHeld = true;
    metrics.openSuccesses += 1;
    connSeq += 1;
    const connId = connSeq;
    let isOpen = true;
    return {
      get isOpen() { return isOpen; },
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
      write() { return Promise.resolve(); },
      read(buffer, offset) {
        const deferred = Promise.withResolvers();
        currentRead = {
          connId,
          send(text) { deferred.resolve({ bytesRead: buffer.write(text, offset) }); },
          reject(error) { deferred.reject(error); },
        };
        return deferred.promise;
      },
    };
  },
};
const session = new SerialSession({
  id: 'item286-repro',
  path: 'COM12',
  reconnectDelaysMs: [10],
  absenceTimeoutMs: 0,
  transportFactory() {
    const transport = new SerialPortTransport({
      path: 'COM12',
      closeTimeoutMs: 60,
      nativePurge: () => false,
      portFactory: (openOptions) => {
        const port = new SerialPort({ ...openOptions, binding });
        portRefs.push(new WeakRef(port));
        return port;
      },
    });
    transportRefs.push(new WeakRef(transport));
    return transport;
  },
  resolvePort: async () => ({ path: 'COM12' }),
});
const releaseClose = () => {
  closeGateOpen = true;
  for (const deferred of closeGates.splice(0)) deferred.resolve();
};
await session.open();
await waitFor(() => currentRead !== null && currentRead.connId === connSeq, 'read1');
const oldTransportRef = transportRefs[0];
const oldPortRef = portRefs[0];
const oldOpen = () => oldTransportRef.deref()?.isOpen;
const oldPortOpen = () => oldPortRef.deref()?.isOpen;
const configureOutcome = session.configure({ parity: 'even' }).then(
  (value) => ({ ok: true, value }),
  (error) => ({ ok: false, code: error?.code, cause: error?.details?.cause }),
);
await waitFor(() => session.getState() === 'reconnecting', 'reconnecting');
const configured = await configureOutcome;
const oldOpenAtTimeout = oldOpen();
const lockHeldAtTimeout = lockHeld;
releaseClose();
await waitFor(() => oldOpen() === false, 'late close');
const oldOpenAfterLateClose = oldOpen();
const oldPortOpenAfterLateClose = oldPortOpen();
const lockHeldAfterLateClose = lockHeld;
await session.open();
await waitFor(() => session.getState() === 'connected' && currentRead !== null && currentRead.connId === connSeq, 'read2');
const stateAfterDirectOpen = session.getState();
for (let i = 0; i < 30; i += 1) {
  await nextTurn();
  global.gc();
}
const oldTransportKeptAfterDirectOpen = oldTransportRef.deref() !== undefined;
const oldPortKeptAfterDirectOpen = oldPortRef.deref() !== undefined;
const release = session.getTransportReleaseState();
console.log(JSON.stringify({
  configured,
  oldOpenAtTimeout,
  lockHeldAtTimeout,
  oldOpenAfterLateClose,
  oldPortOpenAfterLateClose,
  lockHeldAfterLateClose,
  stateAfterDirectOpen,
  oldTransportKeptAfterDirectOpen,
  oldPortKeptAfterDirectOpen,
  release: {
    released: release.released,
    pending: release.pending,
    failed: release.failed,
    retired: release.retired,
  },
}));
await session.close();
`;
  const child = spawnSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const parsed = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.configured.ok, false, 'configure must fail when the old handle does not release in time');
  assert.equal(parsed.configured.code, 'session/close-timeout');
  assert.equal(parsed.oldOpenAtTimeout, true, 'the old handle is still held when configure times out');
  assert.equal(parsed.lockHeldAtTimeout, true);
  assert.equal(parsed.oldOpenAfterLateClose, false, 'late driver close confirms the old handle released');
  assert.equal(parsed.oldPortOpenAfterLateClose, false, 'the old port is released after the late close');
  assert.equal(parsed.lockHeldAfterLateClose, false);
  assert.equal(parsed.stateAfterDirectOpen, 'connected');
  assert.equal(parsed.oldTransportKeptAfterDirectOpen, false, 'direct open must prune the released old Transport wrapper');
  assert.equal(parsed.oldPortKeptAfterDirectOpen, false, 'the old port must stay collectable');
  assert.deepEqual(parsed.release, { released: true, pending: false, failed: false, retired: 0 });
});

test('item 281 review P1: service.close during configure reconnecting cannot release the physical lock', async () => {
  const h = createServiceHarness({
    path: 'COM11',
    pnpId: 'USB\\VID_303A&PID_1001\\ITEM281-CONFIGURE-CLOSE',
    closeTimeoutMs: 140,
    absenceTimeoutMs: 0,
    closePlan: 'gate',
  });
  const projectKey = 'C:/fake/project-281-configure-close';
  const otherProject = 'C:/fake/project-281-configure-close-other';
  try {
    const { session, scope } = await h.openProject(projectKey);
    const sessionId = session.getInfo().id;
    await h.waitForRead(1);
    const oldTransport = h.transports[0];

    h.rejectRead();
    await waitFor(() => h.metrics.closeCalls === 1, { label: 'read-loss close start before configure close' });
    const configureOutcome = h.service.configureSerialSession(sessionId, { parity: 'even' }, { scope })
      .then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));
    await waitFor(() => session.getState() === 'reconnecting', { label: 'configure reconnecting window for close' });
    assert.equal(oldTransport.isOpen, true);
    assert.equal(session.getTransportReleaseState().released, false);

    const closeOutcome = h.service.close(sessionId, { scope })
      .then(() => ({ ok: true }), (error) => ({ ok: false, error }));
    const [configureResult, closeResult] = await Promise.all([configureOutcome, closeOutcome]);
    assert.equal(configureResult.ok, false);
    assert.equal(configureResult.error?.code, 'session/close-timeout');
    assert.equal(closeResult.ok, false, 'service.close must not resolve while the configure handle is held');
    assert.equal(closeResult.error?.code, 'session/close-timeout');
    assert.equal(session.getState(), 'error');
    assert.equal(h.service.getSession(sessionId, { scope }), session);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    const release = session.getTransportReleaseState();
    assert.equal(release.released, false);
    assert.equal(release.failed, true);
    assert.equal(release.retired, 1);

    const info = session.getInfo();
    assert.equal(info.state, 'error');
    assert.equal(info.failed, true, 'explicit close failure must expose failed metadata');
    assert.equal(info.closeFailed, true);
    assert.equal(info.closePending, false);
    assert.equal(info.degraded, false);
    assert.ok(typeof info.closeErrorCode === 'string' && info.closeErrorCode.length > 0);
    const failedPending = session.getClosePendingState();
    assert.equal(failedPending?.status, 'failed');
    assert.equal(failedPending?.failed, true);
    assert.equal(session.closeFailed, true);

    let retryResult = null;
    let retryError = null;
    try {
      retryResult = await h.service.retry(sessionId, { scope });
    } catch (error) {
      retryError = error;
    }
    assert.equal(retryError === null && retryResult !== null, false, 'retry must not resume while the old handle is held');
    assert.equal(h.transports.length, 1);
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);
    assert.equal(h.lockHeld, true);

    await assert.rejects(
      () => h.service.open({
        projectKey: otherProject,
        scope: { level: 'project', projectKey: otherProject },
        path: h.path,
        baudRate: 115200,
      }),
      (error) => error.code === 'port/busy' && error.details?.reason === 'port-busy',
      'cross-project open must remain blocked during configure/close failure',
    );
    assert.equal(h.metrics.openAttempts, 1);
    assert.equal(oldTransport.isOpen, true);

    h.releaseClose();
    await waitFor(() => oldTransport.isOpen === false, { label: 'configure close-failure late release' });
    await waitFor(
      () => session.getTransportReleaseState().released === true,
      { label: 'configure close-failure release view' },
    );
    assert.equal(await h.service.close(sessionId, { scope }), true);
    assert.equal(session.getState(), 'disconnected');
    await waitFor(() => h.lockHeld === false, { label: 'configure close-failure final lock release' });
    const other = await h.openProject(otherProject);
    assert.equal(other.session.getState(), 'connected');
    assert.equal(h.metrics.openAttempts, 2);
    await h.service.close(other.session.getInfo().id, { scope: other.scope });
  } finally {
    await h.dispose();
  }
});

test('item 281 review P3: explicit close failure exposes failed metadata in getInfo', async () => {
  const h = createGatedHarness({
    path: 'MOCK-281-CLOSE-FAILED-META',
    closeTimeoutMs: 25,
    absenceTimeoutMs: 0,
    reconnectDelaysMs: [10],
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'degraded before explicit close' });
  await assert.rejects(
    () => h.session.close(),
    (error) => error.code === 'session/close-timeout',
  );

  assert.equal(h.session.getState(), 'error');
  const info = h.session.getInfo();
  assert.equal(info.state, 'error');
  assert.equal(info.degraded, false);
  assert.equal(info.closePending, false);
  assert.equal(info.failed, true, 'explicit close failure must expose failed in getInfo');
  assert.equal(info.closeFailed, true);
  assert.ok(typeof info.closeErrorCode === 'string' && info.closeErrorCode.length > 0);
  assert.ok(typeof info.closeErrorMessage === 'string' && info.closeErrorMessage.length > 0);
  assert.equal(h.session.degraded, false);
  assert.equal(h.session.closePending, false);
  assert.equal(h.session.closeFailed, true);
  const pending = h.session.getClosePendingState();
  assert.equal(pending?.status, 'failed');
  assert.equal(pending?.failed, true);
  const release = h.session.getTransportReleaseState();
  assert.equal(release.released, false);
  assert.equal(release.failed, true);
  assert.equal(release.closeFailed, true);
  assert.equal(stateFrames.at(-1).state, 'error');
  assert.equal(stateFrames.at(-1).closeFailed, true);
  assert.equal(oldTransport.isOpen, true);

  h.releaseClose();
  await waitFor(() => oldTransport.isOpen === false, { label: 'late release after explicit close failure' });
  await waitFor(() => h.session.getTransportReleaseState().released === true, { label: 'release after late close' });
  assert.notEqual(h.session.getInfo().failed, true);
  assert.notEqual(h.session.closeFailed, true);
  assert.equal(h.session.getClosePendingState(), null);
  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 281 review P2-2: absence timeout restarts after degraded recovery and stops unbounded polling', async () => {
  let resolveAvailable = true;
  let resolverCalls = 0;
  const h = createGatedHarness({
    path: 'MOCK-281-ABSENCE',
    closeTimeoutMs: 30,
    reconnectDelaysMs: [5],
    absenceTimeoutMs: 90,
    resolveTarget: async () => {
      resolverCalls += 1;
      return resolveAvailable ? { path: 'MOCK-281-ABSENCE' } : null;
    },
  });
  await h.openAndWaitForRead();
  const oldTransport = h.transports[0];
  const stateFrames = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'degraded state', timeoutMs: 400 });
  resolveAvailable = false;
  const callsBeforeRelease = resolverCalls;
  h.releaseClose();
  await waitFor(() => oldTransport.isOpen === false, { label: 'late release' });
  await waitFor(() => h.session.getState() === 'error', { label: 'absence timeout after recovery', timeoutMs: 500 });

  assert.equal(stateFrames.at(-1).state, 'error');
  assert.equal(stateFrames.at(-1).code, 'device/timeout');
  assert.ok(resolverCalls > callsBeforeRelease, 'recovery must retry presence resolver while waiting');
  const callsAtError = resolverCalls;
  await delay(80);
  assert.equal(resolverCalls, callsAtError, 'absence timeout must stop unbounded presence polling');
  assert.equal(h.session.getState(), 'error');
  assert.equal(h.session.degraded, false);
  assert.equal(h.session.closePending, false);
  assert.equal(h.session.closeFailed, false);
  unsubscribe();
});

test('item 281 review P3: degradation resets a prior reconnectAttempt in the first state frame', async () => {
  const h = createGatedHarness({ path: 'MOCK-281-ATTEMPT', closeTimeoutMs: 40, reconnectDelaysMs: [10] });
  await h.openAndWaitForRead();
  const stateFrames = [];
  const unsubscribe = h.session.subscribe((frame) => {
    if (frame.type === 'state') stateFrames.push(frame);
  });

  h.rejectRead();
  await waitFor(() => h.metrics.closeCalls === 1, { label: 'first close' });
  h.releaseClose();
  await waitFor(
    () => h.session.getState() === 'connected' && h.metrics.openSuccesses >= 2,
    { label: 'first ordinary reconnect' },
  );
  await waitFor(() => h.currentRead !== null && h.currentRead.connId === 2, { label: 'second read' });
  assert.ok(h.session.getInfo().reconnectAttempt >= 1, 'precondition: a prior reconnect was counted');

  h.holdNextClose();
  h.rejectRead();
  await waitFor(() => h.session.getState() === 'waiting-device', { label: 'second degradation', timeoutMs: 400 });
  const degradedFrame = stateFrames.at(-1);
  assert.equal(degradedFrame.state, 'waiting-device');
  assert.equal(degradedFrame.degraded, true);
  assert.equal(degradedFrame.reconnectAttempt, 0, 'degradation must reset stale reconnectAttempt');
  assert.equal(h.session.getInfo().reconnectAttempt, 0);

  h.releaseClose();
  await waitFor(
    () => h.session.getState() === 'connected' && h.metrics.openSuccesses >= 3,
    { label: 'recovery after second release' },
  );
  unsubscribe();
  await h.session.close();
  assert.equal(h.session.getState(), 'disconnected');
});

test('item 281 review P3: oversized finite closeTimeoutMs is clamped to Node timer range', () => {
  const maxTimerMs = 2 ** 31 - 1;
  const oversized = new SerialPortTransport({
    path: 'MOCK-281-TIMER-MAX',
    closeTimeoutMs: Number.MAX_VALUE,
    nativePurge: () => false,
  });
  assert.equal(oversized.closeTimeoutMs, maxTimerMs);
  assert.equal(oversized.getCloseState().timeoutMs, maxTimerMs);
  const normal = new SerialPortTransport({
    path: 'MOCK-281-TIMER-NORMAL',
    closeTimeoutMs: 1800,
    nativePurge: () => false,
  });
  assert.equal(normal.closeTimeoutMs, 1800);
  assert.equal(normal.getCloseState().timeoutMs, 1800);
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
