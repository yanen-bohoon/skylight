import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

async function waitFor(predicate, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(2);
  }
  assert.fail(`timed out waiting for ${label}`);
}

test('item 283: two rejected closes keep the path quarantined until a real close event releases and notifies once', async () => {
  const metrics = {
    openAttempts: 0,
    openSuccesses: 0,
    busyFailures: 0,
    closeCalls: 0,
  };
  let lockHeld = false;
  let currentRead = null;
  const ports = [];

  const binding = {
    async open() {
      metrics.openAttempts += 1;
      if (lockHeld) {
        metrics.busyFailures += 1;
        throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      }
      lockHeld = true;
      metrics.openSuccesses += 1;
      let isOpen = true;
      return {
        get isOpen() {
          return isOpen;
        },
        async set() {},
        async flush() {},
        async close() {
          metrics.closeCalls += 1;
          const callNo = metrics.closeCalls;
          if (callNo <= 2) {
            throw Object.assign(new Error(`close rejected #${callNo}`), { code: 'EIO', syscall: 'close' });
          }
          isOpen = false;
          lockHeld = false;
        },
        write() {
          return Promise.resolve();
        },
        read() {
          const deferred = Promise.withResolvers();
          currentRead = deferred;
          return deferred.promise;
        },
      };
    },
  };

  const portFactory = (options) => {
    const port = new SerialPort({ ...options, binding });
    ports.push(port);
    return port;
  };

  const transport = new SerialPortTransport({
    path: 'MOCK-283-REJECT-LATE-CLOSE',
    closeTimeoutMs: 150,
    nativePurge: () => false,
    portFactory,
  });
  const closeNotifications = [];
  const errorNotifications = [];
  transport.onClose(() => {
    closeNotifications.push({ isOpen: transport.isOpen, closeState: transport.getCloseState() });
  });
  transport.onError((error) => errorNotifications.push(error));

  await transport.open();
  await waitFor(() => currentRead !== null, { label: 'first binding.read' });
  const stream = ports[0];

  // First close: the stream starts a close on read loss, and the controlled
  // binding rejects it.
  currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
  await waitFor(
    () => metrics.closeCalls === 1 && transport.getCloseState().status === 'failed',
    { label: 'first rejected close' },
  );
  assert.equal(errorNotifications.length, 1, 'first rejected close must surface its error');
  assert.equal(errorNotifications[0].message, 'close rejected #1');

  // Second close: explicit close retries the binding, which rejects again.
  await assert.rejects(
    () => transport.close(),
    (error) => {
      assert.equal(error.message, 'close rejected #2');
      return true;
    },
  );
  assert.equal(metrics.closeCalls, 2, 'both close attempts must reach the binding');

  // Unconfirmed: no close notification, handle still owned, same path blocked.
  assert.equal(closeNotifications.length, 0, 'rejected close must not notify onClose');
  assert.equal(transport.isOpen, true, 'rejected close must keep the handle held');
  const failedCloseState = transport.getCloseState();
  assert.equal(failedCloseState.status, 'failed');
  assert.equal(failedCloseState.released, false);
  assert.equal(failedCloseState.pending, false);

  let retryError = null;
  await assert.rejects(
    () => transport.close(),
    (error) => {
      retryError = error;
      return true;
    },
  );
  assert.equal(retryError.message, 'close rejected #2', 'retry must share the prior rejection');
  assert.equal(metrics.closeCalls, 2, 'retry must not issue a third binding close');

  const rival = new SerialPortTransport({
    path: 'MOCK-283-REJECT-LATE-CLOSE',
    closeTimeoutMs: 150,
    nativePurge: () => false,
    portFactory,
  });
  await assert.rejects(
    () => rival.open(),
    (error) => {
      assert.equal(error.code, 'session/close-timeout');
      assert.equal(error.name, 'SerialPortClosePendingError');
      return true;
    },
    'same path must stay mutually exclusive until the driver confirms close',
  );
  assert.equal(metrics.openAttempts, 1, 'blocked same-path open must not touch the binding');
  assert.equal(lockHeld, true, 'the old driver handle is still held');

  // A real SerialPort close event finally confirms the driver released the
  // handle (the next binding close succeeds and the stream emits "close").
  await new Promise((resolve) => {
    stream.close((error) => {
      assert.ok(error === null || error === undefined);
      resolve();
    });
  });
  await waitFor(() => closeNotifications.length === 1, { label: 'late close notification' });
  await delay(15);

  assert.equal(metrics.closeCalls, 3);
  assert.equal(closeNotifications.length, 1, 'late driver-confirmed close must notify onClose exactly once');
  assert.equal(closeNotifications[0].isOpen, false, 'onClose must observe the released handle');
  assert.equal(closeNotifications[0].closeState.status, 'released');
  assert.equal(closeNotifications[0].closeState.released, true);
  assert.equal(transport.isOpen, false, 'driver-confirmed close must release the held handle');
  const releasedCloseState = transport.getCloseState();
  assert.equal(releasedCloseState.status, 'released');
  assert.equal(releasedCloseState.released, true);
  assert.equal(releasedCloseState.pending, false);
  assert.equal(lockHeld, false, 'the driver handle is released');

  // A subsequent close is a no-op, not another binding close.
  await transport.close();
  assert.equal(metrics.closeCalls, 3, 'released transport must not call the old binding again');
  assert.equal(closeNotifications.length, 1);

  // The same path can be reopened by a new transport.
  const reopened = new SerialPortTransport({
    path: 'MOCK-283-REJECT-LATE-CLOSE',
    closeTimeoutMs: 150,
    nativePurge: () => false,
    portFactory,
  });
  await reopened.open();
  assert.equal(reopened.isOpen, true, 'same path must reopen after the real close confirmation');
  assert.equal(metrics.openAttempts, 2);
  assert.equal(metrics.busyFailures, 0);
  assert.equal(lockHeld, true);
  await reopened.close();
  assert.equal(reopened.isOpen, false);
  assert.equal(lockHeld, false);
});
