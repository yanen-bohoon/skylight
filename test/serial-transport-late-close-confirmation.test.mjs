import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialPort } from 'serialport';
import { SerialPortTransport } from '../host/serial-transport.js';
import { SerialSession } from '../host/serial-session.js';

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

test('item 283 review P2-1: native close before a rejected close promise stays released and never fails', async (t) => {
  for (const trigger of ['emit', 'destroy']) {
    await t.test(trigger, async () => {
      let lockHeld = false;
      let closeDeferred = null;
      let closeCalls = 0;
      let stream = null;
      let releaseHandle = null;

      const binding = {
        async open() {
          lockHeld = true;
          let isOpen = true;
          releaseHandle = () => {
            isOpen = false;
            lockHeld = false;
          };
          return {
            get isOpen() {
              return isOpen;
            },
            async set() {},
            async flush() {},
            close() {
              closeCalls += 1;
              closeDeferred = Promise.withResolvers();
              return closeDeferred.promise.then(
                () => {
                  isOpen = false;
                  lockHeld = false;
                },
                (error) => {
                  throw error;
                },
              );
            },
            write() {
              return Promise.resolve();
            },
            read() {
              return new Promise(() => {});
            },
          };
        },
      };

      const transport = new SerialPortTransport({
        path: `MOCK-283-P2-1-${trigger}`,
        closeTimeoutMs: 120,
        nativePurge: () => false,
        portFactory: (options) => {
          stream = new SerialPort({ ...options, binding });
          return stream;
        },
      });
      const closeNotifications = [];
      const closeFailedNotifications = [];
      transport.onClose(() => {
        closeNotifications.push(transport.getCloseState());
      });
      transport.onCloseFailed((state) => closeFailedNotifications.push(state));

      await transport.open();
      const closing = transport.close();
      await waitFor(() => closeCalls === 1 && closeDeferred !== null, { label: 'pending binding close' });

      releaseHandle();
      if (trigger === 'emit') stream.emit('close');
      else stream.destroy();
      await closing;
      await waitFor(() => closeNotifications.length === 1, { label: 'native close notification' });
      assert.equal(transport.isOpen, false);
      assert.equal(transport.getCloseState().status, 'released');

      // The original binding close promise rejects only after the native close
      // event already confirmed the release.
      closeDeferred.reject(Object.assign(new Error('late close rejection'), { code: 'EIO', syscall: 'close' }));
      await delay(20);

      assert.equal(closeNotifications.length, 1, 'late rejection must not repeat onClose');
      assert.equal(closeFailedNotifications.length, 0, 'late rejection after release must not emit onCloseFailed');
      assert.equal(transport.isOpen, false, 'released handle must not be reported open again');
      const closeState = transport.getCloseState();
      assert.equal(closeState.status, 'released');
      assert.equal(closeState.released, true);
      assert.equal(closeState.pending, false);
      assert.equal(closeState.error, null);
      await transport.close();
      assert.equal(closeCalls, 1, 'released transport must not call the old binding close again');
      assert.equal(lockHeld, false);
    });
  }
});

test('item 283 review P2-2: native close during retry flush releases without old rejection reviving isOpen', async () => {
  const metrics = {
    openAttempts: 0,
    openSuccesses: 0,
    busyFailures: 0,
    closeCalls: 0,
  };
  let lockHeld = false;
  let flushDeferred = null;
  let flushGateUsed = false;
  let currentRead = null;
  let releaseCurrentHandle = null;
  let stream = null;
  let connSeq = 0;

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
      const port = {
        get isOpen() {
          return isOpen;
        },
        async set() {},
        flush() {
          if (!flushGateUsed) {
            flushGateUsed = true;
            flushDeferred = Promise.withResolvers();
            return flushDeferred.promise;
          }
          return Promise.resolve();
        },
        close() {
          metrics.closeCalls += 1;
          if (connId === 1) {
            return Promise.reject(Object.assign(new Error('close rejected #1'), { code: 'EIO', syscall: 'close' }));
          }
          isOpen = false;
          if (connId === connSeq) lockHeld = false;
          return Promise.resolve();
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
      releaseCurrentHandle = () => {
        isOpen = false;
        if (connId === connSeq) lockHeld = false;
      };
      return port;
    },
  };

  const portFactory = (options) => {
    stream = new SerialPort({ ...options, binding });
    return stream;
  };
  const path = 'MOCK-283-P2-2-FLUSH-CLOSE';
  const transport = new SerialPortTransport({
    path,
    closeTimeoutMs: 200,
    nativePurge: () => false,
    portFactory,
  });
  const closeNotifications = [];
  const closeFailedNotifications = [];
  transport.onClose(() => closeNotifications.push(transport.getCloseState()));
  transport.onCloseFailed((state) => closeFailedNotifications.push(state));

  await transport.open();
  await waitFor(() => currentRead !== null, { label: 'first binding.read' });

  // First close (stream-initiated on read loss) is rejected.
  currentRead.reject(Object.assign(new Error('unplug'), { code: 'EIO' }));
  await waitFor(
    () => metrics.closeCalls === 1 && transport.getCloseState().status === 'failed',
    { label: 'first close rejection' },
  );
  const failuresAfterFirstReject = closeFailedNotifications.length;
  assert.equal(failuresAfterFirstReject, 1);
  assert.equal(closeNotifications.length, 0);

  // Explicit retry enters the gated receive flush.
  let retryOutcome = 'pending';
  let retryError = null;
  const retryClosing = transport.close().then(
    () => {
      retryOutcome = 'resolved';
    },
    (error) => {
      retryOutcome = 'rejected';
      retryError = error;
    },
  );
  await waitFor(() => flushDeferred !== null, { label: 'retry flush window' });
  assert.equal(transport.isOpen, true, 'handle must stay held before native close confirms');

  // While the flush is still pending, the driver emits the native close event
  // and releases the OS handle.
  releaseCurrentHandle();
  stream.emit('close');
  await waitFor(() => transport.getCloseState().status === 'released', { label: 'native close during flush' });
  assert.equal(closeNotifications.length, 1);
  assert.equal(transport.isOpen, false);

  // The same path is immediately usable by a rival because the quarantine is
  // cleared and the driver handle is released.
  const rival = new SerialPortTransport({
    path,
    closeTimeoutMs: 200,
    nativePurge: () => false,
    portFactory,
  });
  await rival.open();
  assert.equal(rival.isOpen, true);
  assert.equal(metrics.openAttempts, 2);
  assert.equal(metrics.busyFailures, 0);
  assert.equal(lockHeld, true);
  assert.ok(stream !== null, 'controlled SerialPort stream must be captured');

  // Let the old retry finish its flush. It must not rethrow the stale EIO or
  // resurrect the old handle.
  flushDeferred.resolve();
  await retryClosing;
  assert.equal(retryOutcome, 'resolved', `retry must resolve after native close, got ${retryError?.message ?? retryOutcome}`);
  assert.equal(transport.isOpen, false, 'old transport must not revive isOpen after the flush');
  const oldCloseState = transport.getCloseState();
  assert.equal(oldCloseState.status, 'released');
  assert.equal(oldCloseState.released, true);
  assert.equal(oldCloseState.error, null);
  assert.equal(closeNotifications.length, 1, 'native close must notify the old transport once');
  assert.equal(closeFailedNotifications.length, failuresAfterFirstReject, 'stale flush error must not emit onCloseFailed');

  await transport.close();
  assert.equal(metrics.closeCalls, 1, 'old transport close must not issue another binding close');
  assert.equal(rival.isOpen, true, 'rival connection must stay owned while open');

  await rival.close();
  assert.equal(metrics.closeCalls, 2);
  assert.equal(rival.isOpen, false);
  assert.equal(lockHeld, false);
});

test('item 283 review P3-1: open-failure internal close timeout then late resolve notifies onClose once', async () => {
  let closeDeferred = null;
  let lockHeld = false;

  const binding = {
    async open() {
      lockHeld = true;
      let isOpen = true;
      return {
        get isOpen() {
          return isOpen;
        },
        async set() {
          throw Object.assign(new Error('SetCommState failed'), { code: 'port/configure-failed' });
        },
        async flush() {},
        close() {
          closeDeferred = Promise.withResolvers();
          return closeDeferred.promise.then(() => {
            isOpen = false;
            lockHeld = false;
          });
        },
        write() {
          return Promise.resolve();
        },
        read() {
          return new Promise(() => {});
        },
      };
    },
  };

  const transport = new SerialPortTransport({
    path: 'MOCK-283-P3-1-OPEN-FAIL-TIMEOUT',
    closeTimeoutMs: 30,
    nativePurge: () => false,
    portFactory: (options) => new SerialPort({ ...options, binding }),
  });
  const closeNotifications = [];
  let throwingCalls = 0;
  let secondObserverCalls = 0;
  transport.onClose(() => closeNotifications.push(transport.isOpen));
  transport.onClose(() => {
    throwingCalls += 1;
    throw new Error('observer must not break late close handling');
  });
  transport.onClose(() => {
    secondObserverCalls += 1;
  });

  await assert.rejects(
    () => transport.open(),
    (error) => error.code === 'session/close-timeout',
    'open must surface the internal close timeout',
  );
  assert.ok(closeDeferred !== null, 'internal close must have reached the binding');
  assert.equal(closeNotifications.length, 0, 'timed out close must not notify yet');
  assert.equal(lockHeld, true);

  closeDeferred.resolve();
  await waitFor(() => closeNotifications.length >= 1, { label: 'late internal close resolve' });
  await delay(20);

  assert.equal(closeNotifications.length, 1, 'close event and callback must together notify onClose only once');
  assert.equal(transport.isOpen, false);
  assert.equal(transport.getCloseState().status, 'released');
  assert.equal(lockHeld, false);
  assert.equal(throwingCalls, 1, 'throwing observer must still run once');
  assert.equal(secondObserverCalls, 1, 'later observers must still receive the late close');
});

test('item 283 review P3-2: a throwing onClose observer is isolated from other observers and successful close', async () => {
  let lockHeld = false;
  const binding = {
    async open() {
      lockHeld = true;
      let isOpen = true;
      return {
        get isOpen() {
          return isOpen;
        },
        async set() {},
        async flush() {},
        async close() {
          isOpen = false;
          lockHeld = false;
        },
        write() {
          return Promise.resolve();
        },
        read() {
          return new Promise(() => {});
        },
      };
    },
  };

  const transport = new SerialPortTransport({
    path: 'MOCK-283-P3-2-OBSERVER-THROW',
    closeTimeoutMs: 200,
    nativePurge: () => false,
    portFactory: (options) => new SerialPort({ ...options, binding }),
  });
  let throwingCalls = 0;
  let secondObserverCalls = 0;
  transport.onClose(() => {
    throwingCalls += 1;
    throw new Error('close observer failed');
  });
  transport.onClose(() => {
    secondObserverCalls += 1;
  });

  await transport.open();
  await transport.close();

  assert.equal(throwingCalls, 1, 'the throwing observer must still be invoked once');
  assert.equal(secondObserverCalls, 1, 'subsequent observers must still receive the close event');
  assert.equal(transport.isOpen, false);
  const closeState = transport.getCloseState();
  assert.equal(closeState.status, 'released', 'observer failure must not turn a successful close into a timeout');
  assert.equal(closeState.released, true);
  assert.equal(lockHeld, false);
});

test('item 283 second review P2: an old connection settling late cannot overwrite a reopened connection', async (t) => {
  for (const bPhase of ['idle', 'close-pending']) {
    for (const lateSettlement of ['reject', 'resolve']) {
      await t.test(`${bPhase} / old A ${lateSettlement}`, async () => {
        const metrics = {
          openAttempts: 0,
          openSuccesses: 0,
          busyFailures: 0,
          closeCalls: 0,
        };
        let lockOwner = null;
        let connSeq = 0;
        let currentRead = null;
        const connections = [];
        const streams = [];

        const binding = {
          async open() {
            metrics.openAttempts += 1;
            if (lockOwner !== null) {
              metrics.busyFailures += 1;
              throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
            }
            metrics.openSuccesses += 1;
            connSeq += 1;
            const connId = connSeq;
            lockOwner = connId;
            let isOpen = true;
            let closeDeferred = null;
            let readDeferred = null;
            const conn = {
              id: connId,
              get isOpen() {
                return isOpen;
              },
              get closeDeferred() {
                return closeDeferred;
              },
              releaseNativeHandle() {
                isOpen = false;
                if (lockOwner === connId) lockOwner = null;
              },
              settleClose(kind) {
                if (kind === 'resolve') closeDeferred.resolve();
                else {
                  closeDeferred.reject(Object.assign(
                    new Error(`close rejected #${connId}`),
                    { code: 'EIO', syscall: 'close' },
                  ));
                }
              },
              rejectRead(error) {
                readDeferred.reject(error);
              },
            };
            connections.push(conn);
            return {
              get isOpen() {
                return isOpen;
              },
              async set() {},
              async flush() {},
              close() {
                metrics.closeCalls += 1;
                closeDeferred = Promise.withResolvers();
                return closeDeferred.promise.then(() => {
                  isOpen = false;
                  if (lockOwner === connId) lockOwner = null;
                });
              },
              write() {
                return Promise.resolve();
              },
              read() {
                readDeferred = Promise.withResolvers();
                currentRead = connId;
                return readDeferred.promise;
              },
            };
          },
        };

        const path = `MOCK-283-REOPEN-${bPhase}-${lateSettlement}`;
        const transport = new SerialPortTransport({
          path,
          closeTimeoutMs: 1000,
          nativePurge: () => false,
          portFactory: (options) => {
            const stream = new SerialPort({ ...options, binding });
            streams.push(stream);
            return stream;
          },
        });
        const closeNotifications = [];
        const closeFailedNotifications = [];
        const closePendingNotifications = [];
        transport.onClose(() => closeNotifications.push(transport.getCloseState()));
        transport.onCloseFailed((state) => closeFailedNotifications.push(state));
        transport.onClosePending((state) => closePendingNotifications.push(state));

        // Open A and release it with a native close event while A's binding
        // close promise remains pending.
        await transport.open();
        await waitFor(() => connections.length === 1 && currentRead === 1, { label: 'A binding read' });
        const closeA = transport.close();
        await waitFor(() => connections[0].closeDeferred !== null, { label: 'A pending binding close' });
        connections[0].releaseNativeHandle();
        streams[0].emit('close');
        await closeA;
        await waitFor(() => transport.getCloseState().status === 'released', { label: 'A released' });
        assert.equal(lockOwner, null);
        assert.equal(closeNotifications.length, 1);

        // Reopen the same transport instance as connection B.
        await transport.open();
        await waitFor(() => connections.length === 2 && currentRead === 2, { label: 'B binding read' });
        const connA = connections[0];
        const connB = connections[1];
        assert.equal(metrics.openAttempts, 2);
        assert.equal(metrics.busyFailures, 0);
        assert.equal(transport.isOpen, true);
        assert.equal(lockOwner, connB.id);
        assert.equal(closeFailedNotifications.length, 0);

        if (bPhase === 'close-pending') {
          connB.rejectRead(Object.assign(new Error('B unplug'), { code: 'EIO' }));
          await waitFor(
            () => transport.getCloseState().status === 'close-pending' && connB.closeDeferred !== null,
            { label: 'B close pending' },
          );
        } else {
          const openState = transport.getCloseState();
          assert.equal(openState.status, 'open');
          assert.equal(openState.released, false);
          assert.equal(openState.pending, false);
        }

        const beforeState = transport.getCloseState();
        const before = {
          isOpen: transport.isOpen,
          closeNotifications: closeNotifications.length,
          closeFailedNotifications: closeFailedNotifications.length,
          closePendingNotifications: closePendingNotifications.length,
          closeCalls: metrics.closeCalls,
          lockOwner,
          pending: transport.closePending,
          degraded: transport.degraded,
        };

        // Only now does the old A binding close promise settle, after B owns
        // the transport and (for close-pending) has its own watchdog armed.
        connA.settleClose(lateSettlement);
        await delay(25);

        assert.deepEqual(transport.getCloseState(), beforeState, 'old A settlement must not rewrite B close metadata');
        assert.equal(transport.isOpen, before.isOpen, 'old A settlement must not change B isOpen');
        assert.equal(lockOwner, before.lockOwner, 'old A settlement must not change the lock owner');
        assert.equal(closeNotifications.length, before.closeNotifications, 'old A settlement must not notify close');
        assert.equal(closeFailedNotifications.length, before.closeFailedNotifications, 'old A settlement must not notify close failure');
        assert.equal(closePendingNotifications.length, before.closePendingNotifications, 'old A settlement must not notify close pending');
        assert.equal(metrics.closeCalls, before.closeCalls, 'old A settlement must not issue a new binding close');
        assert.equal(transport.closePending, before.pending);
        assert.equal(transport.degraded, before.degraded);

        // Clean up B: close-pending already has a pending binding close; idle
        // starts an explicit close first.
        if (connB.closeDeferred === null) {
          const closeB = transport.close();
          await waitFor(() => connB.closeDeferred !== null, { label: 'B binding close call' });
          connB.closeDeferred.resolve();
          await closeB;
        } else {
          connB.closeDeferred.resolve();
          await waitFor(() => transport.isOpen === false, { label: 'B late resolved close' });
        }
        assert.equal(lockOwner, null);
      });
    }
  }
});

test('item 283 second review P2: re-entrant close in a one-shot onClose callback settles the outer wait without touching reopened B', async (t) => {
  for (const deliveryPath of ['explicit-close', 'takeover-read-close']) {
    await t.test(deliveryPath, async () => {
      const closeTimeoutMs = 200;
      let lockOwner = null;
      let connSeq = 0;
      const connections = [];
      const streams = [];
      const closeCalls = [];
      const aborts = [];
      const closeNotifications = [];
      const closeFailedNotifications = [];
      let reentrantClose = null;

      const binding = {
        async open() {
          if (lockOwner !== null) {
            throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
          }
          connSeq += 1;
          const connId = connSeq;
          lockOwner = connId;
          const fd = 100 + connId;
          let isOpen = true;
          let closeDeferred = null;
          let readDeferred = null;
          const conn = {
            id: connId,
            fd,
            get isOpen() {
              return isOpen;
            },
            get closeDeferred() {
              return closeDeferred;
            },
            get readDeferred() {
              return readDeferred;
            },
            releaseNativeHandle() {
              isOpen = false;
              if (lockOwner === connId) lockOwner = null;
            },
            rejectRead(error) {
              readDeferred.reject(error);
            },
          };
          connections.push(conn);
          return {
            fd,
            get isOpen() {
              return isOpen;
            },
            async set() {},
            async flush() {
              return true;
            },
            close() {
              closeCalls.push(connId);
              closeDeferred = Promise.withResolvers();
              return closeDeferred.promise.then(() => {
                isOpen = false;
                if (lockOwner === connId) lockOwner = null;
              });
            },
            write() {
              return Promise.resolve();
            },
            read() {
              readDeferred = Promise.withResolvers();
              return readDeferred.promise;
            },
          };
        },
      };

      const transport = new SerialPortTransport({
        path: `MOCK-283-REENTRANT-${deliveryPath}`,
        closeTimeoutMs,
        nativePurge: ({ fd, abort }) => {
          if (abort) aborts.push(fd);
          return false;
        },
        portFactory: (options) => {
          const stream = new SerialPort({ ...options, binding });
          streams.push(stream);
          return stream;
        },
      });
      transport.onClose(() => closeNotifications.push(transport.getCloseState()));
      transport.onCloseFailed((state) => closeFailedNotifications.push(state));

      await transport.open();
      await waitFor(
        () => connections.length === 1 && connections[0].readDeferred !== null,
        { label: 'A binding read' },
      );
      const connA = connections[0];
      const streamA = streams[0];

      const startOuterClose = () => {
        let unsubscribe = null;
        unsubscribe = transport.onClose(() => {
          unsubscribe();
          reentrantClose = transport.close();
        });
        let settledAt = null;
        let outcome = null;
        const startedAt = Date.now();
        const settled = transport.close().then(
          () => {
            settledAt = Date.now();
            outcome = { status: 'resolved' };
            return outcome;
          },
          (error) => {
            settledAt = Date.now();
            outcome = { status: 'rejected', error };
            return outcome;
          },
        );
        return {
          startedAt,
          settled,
          settledAt: () => settledAt,
          outcome: () => outcome,
        };
      };

      let outer;
      if (deliveryPath === 'explicit-close') {
        outer = startOuterClose();
        await waitFor(() => connA.closeDeferred !== null, { label: 'A pending binding close' });
      } else {
        connA.rejectRead(Object.assign(new Error('A unplug'), { code: 'EIO' }));
        await waitFor(
          () => transport.getCloseState().status === 'close-pending' && connA.closeDeferred !== null,
          { label: 'A close-pending' },
        );
        outer = startOuterClose();
      }

      // The driver confirms A's close. The persistent close handler notifies
      // the one-shot observer, which unsubscribes and synchronously re-enters
      // transport.close() while the outer close wait is still unwinding.
      connA.closeDeferred.resolve();
      await waitFor(() => reentrantClose !== null, { label: 'reentrant close call' });
      await reentrantClose;
      assert.equal(transport.isOpen, false, 'inner close must release A');
      assert.equal(lockOwner, null, 'A must release the driver lock');

      // Reopen the same transport as B immediately. The outer close's timing
      // and cleanup must not leak into B.
      await transport.open();
      await waitFor(
        () => connections.length === 2 && connections[1].readDeferred !== null,
        { label: 'B binding read' },
      );
      const connB = connections[1];
      const streamB = streams[1];
      assert.equal(lockOwner, connB.id, 'B must acquire the driver lock');

      // Put B into close-pending with enough headroom before B's own watchdog
      // that an uncancelled A timer would fire first and corrupt B.
      const bPendingDelay = Math.max(0, outer.startedAt + Math.floor(closeTimeoutMs * 0.65) - Date.now());
      if (bPendingDelay > 0) await delay(bPendingDelay);
      connB.rejectRead(Object.assign(new Error('B unplug'), { code: 'EIO' }));
      await waitFor(
        () => transport.getCloseState().status === 'close-pending' && connB.closeDeferred !== null,
        { label: 'B close-pending' },
      );

      // Wait past A's original timeout deadline but before B's watchdog.
      const checkAt = outer.startedAt + closeTimeoutMs + 25;
      const tail = checkAt - Date.now();
      if (tail > 0) await delay(tail);

      await waitFor(() => outer.settledAt() !== null, { label: 'outer close settled' });
      const outerOutcome = outer.outcome();
      assert.equal(outerOutcome.status, 'resolved', `outer close must resolve, got ${outerOutcome.error?.message ?? outerOutcome.status}`);
      const outerElapsed = outer.settledAt() - outer.startedAt;
      assert.ok(
        outerElapsed < closeTimeoutMs * 0.75,
        `outer close must settle on confirmed release, took ${outerElapsed}ms`,
      );
      assert.deepEqual(aborts, [], 'cancelled A timeout must not request an abort');
      assert.equal(transport.getCloseState().status, 'close-pending', 'B must remain close-pending');
      assert.equal(transport.getCloseState().pending, true, 'B pending metadata must survive A cleanup');
      assert.equal(transport.getCloseState().released, false, 'B must not be reported released');
      assert.equal(transport.isOpen, true, 'B must still be open');
      assert.equal(lockOwner, connB.id, 'B must still hold the lock');
      assert.deepEqual(closeCalls, [1, 2], 'A and B must each issue exactly one binding close');
      assert.equal(closeNotifications.length, 1, 'only A has notified close so far');
      assert.equal(closeFailedNotifications.length, 0, 'successful releases must not notify close failure');
      assert.ok(streamA !== null);

      // Let B's real driver close finish and verify B also cleans up its own
      // persistent data/close listeners.
      connB.closeDeferred.resolve();
      await waitFor(
        () => transport.isOpen === false && transport.getCloseState().status === 'released' && lockOwner === null,
        { label: 'B closed' },
      );
      await delay(10);
      assert.equal(streamB.listenerCount('data'), 0, 'B close must remove its data listener');
      assert.equal(streamB.listenerCount('close'), 0, 'B close must remove its close listener');
      assert.equal(closeNotifications.length, 2, 'A and B must each notify close once');
      assert.equal(closeFailedNotifications.length, 0);
    });
  }
});

test('item 283 second review P3: late driver rejection after explicit close timeout is reported once while the same held handle stays quarantined', async () => {
  let lockOwner = null;
  let connSeq = 0;
  let closeDeferred = null;
  let readDeferred = null;
  let closeCalls = 0;

  const binding = {
    async open() {
      if (lockOwner !== null) {
        throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      }
      connSeq += 1;
      const connId = connSeq;
      lockOwner = connId;
      const fd = 200 + connId;
      let isOpen = true;
      return {
        fd,
        get isOpen() {
          return isOpen;
        },
        async set() {},
        async flush() {},
        close() {
          closeCalls += 1;
          closeDeferred = Promise.withResolvers();
          return closeDeferred.promise.then(() => {
            isOpen = false;
            if (lockOwner === connId) lockOwner = null;
          });
        },
        write() {
          return Promise.resolve();
        },
        read() {
          readDeferred = Promise.withResolvers();
          return readDeferred.promise;
        },
      };
    },
  };

  const path = 'MOCK-283-P3-LATE-EIO-AFTER-TIMEOUT';
  const portFactory = (options) => new SerialPort({ ...options, binding });
  const transport = new SerialPortTransport({
    path,
    closeTimeoutMs: 80,
    nativePurge: () => false,
    portFactory,
  });
  const closeNotifications = [];
  const closeFailedNotifications = [];
  transport.onClose(() => closeNotifications.push(transport.getCloseState()));
  transport.onCloseFailed((state) => closeFailedNotifications.push(state));

  await transport.open();
  await waitFor(() => readDeferred !== null && lockOwner === 1, { label: 'binding open' });

  let timedOutError = null;
  await assert.rejects(
    () => transport.close(),
    (error) => {
      timedOutError = error;
      assert.equal(error.code, 'session/close-timeout');
      assert.equal(error.name, 'SerialPortCloseTimeoutError');
      return true;
    },
  );
  await waitFor(() => closeDeferred !== null, { label: 'binding close call' });
  assert.equal(transport.isOpen, true, 'timed-out close must keep the handle held');
  assert.equal(lockOwner, 1, 'timed-out close must keep the lock');
  assert.equal(closeNotifications.length, 0, 'timed-out close must not notify close');
  assert.equal(closeFailedNotifications.length, 0, 'timeout alone must not emit close failure');
  const timeoutState = transport.getCloseState();
  assert.equal(timeoutState.status, 'failed');
  assert.equal(timeoutState.released, false);
  assert.equal(timeoutState.error.code, 'session/close-timeout');

  const lateError = Object.assign(new Error('late close rejected EIO'), { code: 'EIO', syscall: 'close' });
  closeDeferred.reject(lateError);
  await waitFor(() => closeFailedNotifications.length === 1, { label: 'late rejection notification' });
  await delay(25);

  assert.equal(closeFailedNotifications.length, 1, 'late real rejection must report close failure once');
  const failedState = closeFailedNotifications[0];
  assert.equal(failedState.status, 'failed');
  assert.equal(failedState.released, false);
  assert.equal(failedState.pending, false);
  assert.equal(failedState.error.code, 'EIO');
  assert.equal(failedState.error.message, 'late close rejected EIO');
  assert.equal(closeNotifications.length, 0, 'failed close must not notify onClose');
  const lateState = transport.getCloseState();
  assert.equal(lateState.status, 'failed');
  assert.equal(lateState.released, false);
  assert.equal(lateState.pending, false);
  assert.equal(lateState.degraded, false);
  assert.equal(lateState.error.code, 'EIO', 'snapshot must surface the real driver rejection');
  assert.equal(transport.isOpen, true, 'late rejection must keep the handle held');
  assert.equal(lockOwner, 1, 'late rejection must keep the driver lock');

  let retryError = null;
  await assert.rejects(
    () => transport.close(),
    (error) => {
      retryError = error;
      assert.equal(error.code, 'session/close-timeout');
      return true;
    },
    'retry must preserve the original close timeout result',
  );
  assert.equal(retryError, timedOutError, 'late rejection must not replace the close timeout result');
  assert.equal(closeCalls, 1, 'retry must not issue another binding close');

  const rival = new SerialPortTransport({
    path,
    closeTimeoutMs: 80,
    nativePurge: () => false,
    portFactory,
  });
  await assert.rejects(
    () => rival.open(),
    (error) => error.code === 'session/close-timeout' && error.name === 'SerialPortClosePendingError',
    'same path must remain mutually exclusive after the late rejection',
  );
  await assert.rejects(
    () => transport.open(),
    (error) => error.code === 'session/close-timeout',
    'same transport must not reopen while the unconfirmed handle is held',
  );
  assert.equal(lockOwner, 1);
});

test('item 283 third review P2: microtask reopen retires A before B so A cannot be reused or leak a late read into C', async (t) => {
  for (const deliveryPath of ['explicit-close', 'takeover-read-close']) {
    await t.test(deliveryPath, async () => {
      let lockOwner = null;
      let connSeq = 0;
      const connections = [];
      const streams = [];
      let reuseStream = null;

      const binding = {
        async open() {
          if (lockOwner !== null) {
            throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
          }
          connSeq += 1;
          const connId = connSeq;
          lockOwner = connId;
          const fd = 300 + connId;
          let isOpen = true;
          let closeDeferred = null;
          let closeCalls = 0;
          const reads = [];
          const conn = {
            id: connId,
            fd,
            reads,
            get isOpen() {
              return isOpen;
            },
            get closeDeferred() {
              return closeDeferred;
            },
            get closeCalls() {
              return closeCalls;
            },
            releaseNativeHandle() {
              isOpen = false;
              if (lockOwner === connId) lockOwner = null;
            },
          };
          connections.push(conn);
          return {
            fd,
            get isOpen() {
              return isOpen;
            },
            async set() {},
            async flush() {
              return true;
            },
            close() {
              closeCalls += 1;
              closeDeferred = Promise.withResolvers();
              return closeDeferred.promise.then(() => {
                isOpen = false;
                if (lockOwner === connId) lockOwner = null;
              });
            },
            write() {
              return Promise.resolve();
            },
            read() {
              const deferred = Promise.withResolvers();
              reads.push(deferred);
              return deferred.promise;
            },
          };
        },
      };

      const portFactory = (options) => {
        if (reuseStream !== null) {
          const stream = reuseStream;
          reuseStream = null;
          return stream;
        }
        const stream = new SerialPort({ ...options, binding });
        streams.push(stream);
        return stream;
      };

      const pathName = `MOCK-283-MICROTASK-REOPEN-${deliveryPath}`;
      const transport = new SerialPortTransport({
        path: pathName,
        closeTimeoutMs: 300,
        nativePurge: () => false,
        portFactory,
      });
      const closeNotifications = [];
      const errorNotifications = [];
      transport.onClose(() => closeNotifications.push(transport.getCloseState()));
      transport.onError((error) => errorNotifications.push(error));

      await transport.open();
      await waitFor(
        () => connections.length === 1 && connections[0].reads.length >= 1,
        { label: 'A pending binding read' },
      );
      const connA = connections[0];
      const streamA = streams[0];
      const pendingARead = connA.reads[0];

      let reopenB = null;
      let unsubscribeReopen = null;
      unsubscribeReopen = transport.onClose(() => {
        unsubscribeReopen();
        queueMicrotask(() => {
          reopenB = transport.open();
        });
      });

      let closeA;
      if (deliveryPath === 'explicit-close') {
        closeA = transport.close();
        await waitFor(() => connA.closeDeferred !== null, { label: 'A pending binding close' });
      } else {
        pendingARead.reject(Object.assign(new Error('A unplug'), { code: 'EIO' }));
        await waitFor(
          () => transport.getCloseState().status === 'close-pending' && connA.closeDeferred !== null,
          { label: 'A close-pending' },
        );
        closeA = transport.close();
      }

      // The driver confirms A's close. The one-shot observer queues B's reopen
      // as a microtask, so B starts before A's outer close finally can run.
      connA.closeDeferred.resolve();
      await waitFor(() => reopenB !== null, { label: 'B reopen scheduled' });
      await reopenB;
      await closeA;
      assert.equal(lockOwner, connA.id + 1, 'B must own the driver lock');
      assert.equal(transport.isOpen, true, 'B must be open');
      assert.equal(transport.getCloseState().status, 'open', 'B must keep its open close state');
      assert.equal(transport.getCloseState().released, false, 'B must not be marked released by A cleanup');
      assert.equal(transport.closePending, false);
      assert.equal(connections.length, 2, 'B must be a fresh binding connection');
      assert.equal(connections[1].id, 2);

      // A's listeners and binding wrapper must already be retired even though
      // B was opened before A's outer close continuation ran.
      assert.equal(streamA.listenerCount('data'), 0, 'A must drop its data listener');
      assert.equal(streamA.listenerCount('close'), 0, 'A must drop its close listener');
      assert.equal(streamA.listenerCount('error'), 1, 'A must keep a single detached error sink');

      // Close B normally before trying to reuse A as C.
      const connB = connections[1];
      const streamB = streams[1];
      const closeB = transport.close();
      await waitFor(() => connB.closeDeferred !== null, { label: 'B pending binding close' });
      connB.closeDeferred.resolve();
      await closeB;
      assert.equal(lockOwner, null, 'B must release the driver lock');
      assert.equal(streamB.listenerCount('data'), 0, 'B close must remove its data listener');
      assert.equal(streamB.listenerCount('close'), 0, 'B close must remove its close listener');
      assert.equal(streamB.listenerCount('error'), 1, 'B close must keep a single detached error sink');

      // Same-instance reuse of A's detached SerialPort instance must fail.
      const openAttemptsBeforeReuse = connections.length;
      reuseStream = streamA;
      await assert.rejects(
        () => transport.open(),
        (error) => {
          assert.equal(error.code, 'session/port-reused');
          assert.equal(error.name, 'SerialPortReuseError');
          assert.equal(error.details?.cause, 'DetachedPortReused');
          return true;
        },
        'same transport must reject reuse of A stream',
      );
      assert.equal(transport.isOpen, false);
      assert.equal(connections.length, openAttemptsBeforeReuse, 'rejected reuse must not reach binding.open');
      assert.equal(streamA.listenerCount('data'), 0);
      assert.equal(streamA.listenerCount('close'), 0);
      assert.equal(streamA.listenerCount('error'), 1);

      // Cross-transport reuse of the same detached stream must also fail.
      const otherTransport = new SerialPortTransport({
        path: `${pathName}-OTHER`,
        closeTimeoutMs: 300,
        nativePurge: () => false,
        portFactory: () => reuseStream ?? streamA,
      });
      await assert.rejects(
        () => otherTransport.open(),
        (error) => error.code === 'session/port-reused' && error.details?.cause === 'DetachedPortReused',
        'another transport must reject reuse of A stream',
      );
      assert.equal(otherTransport.isOpen, false);
      assert.equal(streamA.listenerCount('data'), 0);
      assert.equal(streamA.listenerCount('close'), 0);
      assert.equal(streamA.listenerCount('error'), 1);

      // A fresh C still opens normally. On the explicit-close variant A still
      // has its original pending binding read; rejecting it late must not
      // close or pollute C.
      await transport.open();
      await waitFor(
        () => connections.length === 3 && connections[2].reads.length >= 1,
        { label: 'C pending binding read' },
      );
      const connC = connections[2];
      const streamC = streams[2];
      assert.equal(lockOwner, connC.id);
      assert.equal(transport.isOpen, true);
      assert.equal(transport.getCloseState().status, 'open');
      const notificationsBeforeLateRead = closeNotifications.length;
      if (deliveryPath === 'explicit-close') {
        pendingARead.reject(Object.assign(new Error('late A read EIO'), { code: 'EIO', syscall: 'read' }));
      }
      await delay(30);

      assert.equal(transport.getCloseState().status, 'open', 'late A read must not start closing C');
      assert.equal(transport.isOpen, true, 'C must remain open after the old A read rejects');
      assert.equal(connC.closeDeferred, null, 'C must not receive a close from A late read');
      assert.equal(connC.closeCalls, 0, 'C must not call binding.close from A late read');
      assert.equal(lockOwner, connC.id, 'C must keep the lock');
      assert.equal(closeNotifications.length, notificationsBeforeLateRead, 'old A read must not notify close for C');
      assert.equal(transport.getCloseState().released, false);

      const closeC = transport.close();
      await waitFor(() => connC.closeDeferred !== null, { label: 'C pending binding close' });
      connC.closeDeferred.resolve();
      await closeC;
      assert.equal(lockOwner, null);
      assert.equal(streamC.listenerCount('data'), 0);
      assert.equal(streamC.listenerCount('close'), 0);
      assert.equal(streamC.listenerCount('error'), 1);
      assert.equal(errorNotifications.length, 0, 'stale events must not surface as transport errors');
    });
  }
});

test('item 289: synchronous cross-transport reopen from onClose rejects the old stream before binding.open and isolates the next connection from a late old read', async (t) => {
  for (const deliveryPath of ['explicit-close', 'takeover-read-close']) {
    await t.test(deliveryPath, async () => {
      let lockOwner = null;
      let connSeq = 0;
      const connections = [];
      const streams = [];

      const binding = {
        async open() {
          if (lockOwner !== null) {
            throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
          }
          connSeq += 1;
          const connId = connSeq;
          lockOwner = connId;
          const fd = 400 + connId;
          let isOpen = true;
          let closeDeferred = null;
          let closeCalls = 0;
          const reads = [];
          const conn = {
            id: connId,
            fd,
            reads,
            get isOpen() {
              return isOpen;
            },
            get closeDeferred() {
              return closeDeferred;
            },
            get closeCalls() {
              return closeCalls;
            },
            releaseNativeHandle() {
              isOpen = false;
              if (lockOwner === connId) lockOwner = null;
            },
          };
          connections.push(conn);
          return {
            fd,
            get isOpen() {
              return isOpen;
            },
            async set() {},
            async flush() {
              return true;
            },
            close() {
              closeCalls += 1;
              closeDeferred = Promise.withResolvers();
              return closeDeferred.promise.then(() => {
                isOpen = false;
                if (lockOwner === connId) lockOwner = null;
              });
            },
            write() {
              return Promise.resolve();
            },
            read() {
              const deferred = Promise.withResolvers();
              reads.push(deferred);
              return deferred.promise;
            },
          };
        },
      };

      const portFactory = (options) => {
        const stream = new SerialPort({ ...options, binding });
        streams.push(stream);
        return stream;
      };

      const pathName = `MOCK-289-SYNC-REOPEN-${deliveryPath}`;
      const transport = new SerialPortTransport({
        path: pathName,
        closeTimeoutMs: 300,
        nativePurge: () => false,
        portFactory,
      });
      const closeNotifications = [];
      let reuseTransport = null;
      let reuseOpenPromise = null;
      let reuseOpenOutcome = null;
      let observedDuringNotify = null;
      transport.onClose(() => {
        const closeState = transport.getCloseState();
        closeNotifications.push(closeState);
        // Re-enter another transport's open synchronously from inside onClose;
        // its factory hands back the just-closed stream instance itself.
        reuseTransport = new SerialPortTransport({
          path: `${pathName}-OTHER`,
          closeTimeoutMs: 300,
          nativePurge: () => false,
          portFactory: () => streams[0],
        });
        reuseOpenPromise = reuseTransport.open().then(
          () => {
            reuseOpenOutcome = { opened: true };
          },
          (error) => {
            reuseOpenOutcome = { opened: false, error };
          },
        );
        observedDuringNotify = {
          isOpen: transport.isOpen,
          closeState,
          streamListeners: {
            data: streams[0].listenerCount('data'),
            error: streams[0].listenerCount('error'),
          },
          connectionCount: connections.length,
        };
      });

      await transport.open();
      await waitFor(
        () => connections.length === 1 && connections[0].reads.length >= 1,
        { label: 'A pending binding read' },
      );
      const connA = connections[0];
      const streamA = streams[0];
      const pendingARead = connA.reads[0];

      let closeA;
      if (deliveryPath === 'explicit-close') {
        closeA = transport.close();
        await waitFor(() => connA.closeDeferred !== null, { label: 'A pending binding close' });
      } else {
        pendingARead.reject(Object.assign(new Error('A unplug'), { code: 'EIO' }));
        await waitFor(
          () => transport.getCloseState().status === 'close-pending' && connA.closeDeferred !== null,
          { label: 'A close-pending' },
        );
        closeA = transport.close();
      }

      // Before the driver confirms release the old path stays mutually
      // exclusive and no reuse transport has been created yet.
      const rival = new SerialPortTransport({
        path: pathName,
        closeTimeoutMs: 300,
        nativePurge: () => false,
        portFactory,
      });
      await assert.rejects(
        () => rival.open(),
        (error) => error.code === 'session/close-timeout' && error.name === 'SerialPortClosePendingError',
        'unconfirmed close must keep the same-path gate closed',
      );
      assert.equal(connections.length, 1, 'unconfirmed gate must reject before binding.open');
      assert.equal(reuseTransport, null, 'rival open must not notify onClose');

      connA.closeDeferred.resolve();
      await waitFor(() => reuseOpenOutcome !== null, { label: 'sync onClose reopen settled' });
      await closeA;

      assert.equal(observedDuringNotify?.isOpen, false, 'onClose must observe the released handle');
      assert.equal(observedDuringNotify?.closeState?.status, 'released');
      assert.equal(observedDuringNotify?.closeState?.released, true);
      assert.equal(observedDuringNotify?.connectionCount, 1, 'retirement must happen before onClose notification');
      assert.deepEqual(
        observedDuringNotify?.streamListeners,
        { data: 0, error: 1 },
        'old stream data/error listeners must be retired before onClose notification',
      );
      assert.equal(reuseOpenOutcome.opened, false, 'sync onClose reuse of A stream must be rejected');
      assert.equal(reuseOpenOutcome.error.code, 'session/port-reused');
      assert.equal(reuseOpenOutcome.error.name, 'SerialPortReuseError');
      assert.equal(reuseOpenOutcome.error.details?.cause, 'DetachedPortReused');
      assert.equal(reuseTransport.isOpen, false);
      assert.equal(connections.length, 1, 'rejected reuse must not reach binding.open');
      assert.equal(lockOwner, null, 'A must release the driver lock');
      assert.equal(closeNotifications.length, 1, 'A close must notify exactly once');
      assert.equal(streamA.listenerCount('data'), 0);
      assert.equal(streamA.listenerCount('close'), 0);
      assert.equal(streamA.listenerCount('error'), 1);

      // A fresh stream still opens normally on another instance after the
      // rejected reuse.
      const nextTransport = new SerialPortTransport({
        path: `${pathName}-NEXT`,
        closeTimeoutMs: 300,
        nativePurge: () => false,
        portFactory,
      });
      const nextNotifications = [];
      nextTransport.onClose(() => nextNotifications.push(nextTransport.getCloseState()));
      await nextTransport.open();
      await waitFor(
        () => connections.length === 2 && connections[1].reads.length >= 1,
        { label: 'C pending binding read' },
      );
      const connC = connections[1];
      assert.equal(lockOwner, connC.id);
      assert.equal(nextTransport.isOpen, true);
      assert.equal(nextTransport.getCloseState().status, 'open');

      if (deliveryPath === 'explicit-close') {
        pendingARead.reject(Object.assign(new Error('late A read EIO'), { code: 'EIO', syscall: 'read' }));
      }
      await delay(40);

      assert.equal(nextTransport.isOpen, true, 'late old A read must not close the fresh connection');
      assert.equal(nextTransport.getCloseState().status, 'open');
      assert.equal(connC.closeDeferred, null, 'fresh connection must not receive a close');
      assert.equal(connC.closeCalls, 0, 'fresh connection must not call binding.close');
      assert.equal(lockOwner, connC.id);
      assert.equal(nextNotifications.length, 0, 'late old read must not notify close');
      assert.equal(closeNotifications.length, 1, 'A close still notifies only once');

      const closeNext = nextTransport.close();
      await waitFor(() => connC.closeDeferred !== null, { label: 'C pending binding close' });
      connC.closeDeferred.resolve();
      await closeNext;
      assert.equal(lockOwner, null);
      assert.deepEqual(
        [streams[1].listenerCount('data'), streams[1].listenerCount('close'), streams[1].listenerCount('error')],
        [0, 0, 1],
      );
    });
  }
});

function createOpenRaceHarness({ hangSetOnConnections = 1, hangSetConnections = null } = {}) {
  let lockOwner = null;
  let connSeq = 0;
  const connections = [];
  const streams = [];
  const binding = {
    async open() {
      if (lockOwner !== null) {
        throw Object.assign(new Error('Port is busy'), { code: 'EBUSY' });
      }
      connSeq += 1;
      const connId = connSeq;
      lockOwner = connId;
      const fd = 500 + connId;
      const hangSet = hangSetConnections !== null
        ? hangSetConnections.includes(connId)
        : connId <= hangSetOnConnections;
      const setDeferred = Promise.withResolvers();
      const writes = [];
      let isOpen = true;
      let readDeferred = null;
      let readBuffer = null;
      let readOffset = 0;
      let closeDeferred = null;
      const conn = {
        id: connId,
        fd,
        writes,
        get isOpen() {
          return isOpen;
        },
        get setDeferred() {
          return setDeferred;
        },
        get readDeferred() {
          return readDeferred;
        },
        get closeDeferred() {
          return closeDeferred;
        },
        rejectRead(error) {
          readDeferred.reject(error);
        },
        sendData(text) {
          const bytesRead = readBuffer.write(text, readOffset);
          readDeferred.resolve({ bytesRead });
        },
      };
      connections.push(conn);
      return {
        fd,
        get isOpen() {
          return isOpen;
        },
        set() {
          return hangSet ? setDeferred.promise : Promise.resolve();
        },
        async flush() {
          return true;
        },
        close() {
          closeDeferred = Promise.withResolvers();
          return closeDeferred.promise.then(() => {
            isOpen = false;
            if (lockOwner === connId) lockOwner = null;
          });
        },
        write(buffer) {
          writes.push(Buffer.from(buffer));
          return Promise.resolve();
        },
        read(buffer, offset) {
          readDeferred = Promise.withResolvers();
          readBuffer = buffer;
          readOffset = offset;
          return readDeferred.promise;
        },
      };
    },
  };
  const portFactory = (options) => {
    const stream = new SerialPort({ ...options, binding });
    streams.push(stream);
    return stream;
  };
  return {
    binding,
    portFactory,
    connections,
    streams,
    get lockOwner() {
      return lockOwner;
    },
  };
}

test('item 289 review P2: confirmed close while open waits for set() rejects open, releases cleanly, and allows reopen', async (t) => {
  for (const mode of ['subsequent-close', 'queued-close', 'reentrant-close']) {
    await t.test(mode, async () => {
      for (let round = 0; round < 3; round += 1) {
        const pathName = `MOCK-289-OPEN-RACE-${mode}-${round}`;
        const h = createOpenRaceHarness();
        const transport = new SerialPortTransport({
          path: pathName,
          closeTimeoutMs: 200,
          nativePurge: () => false,
          portFactory: h.portFactory,
        });
        const closeNotifications = [];
        let reentrantClose = null;
        transport.onClose(() => {
          closeNotifications.push(transport.getCloseState());
          if (mode === 'reentrant-close') {
            reentrantClose = transport.close();
          }
        });

        let openOutcome = null;
        const openPromise = transport.open().then(
          () => {
            openOutcome = { status: 'resolved' };
          },
          (error) => {
            openOutcome = { status: 'rejected', error };
          },
        );
        await waitFor(
          () => h.connections.length === 1 && h.connections[0].readDeferred !== null,
          { label: `${mode} #${round} binding read while set is pending` },
        );
        const connA = h.connections[0];
        const streamA = h.streams[0];
        let queuedClose = null;
        if (mode === 'queued-close') {
          queuedClose = transport.close();
        }

        connA.rejectRead(Object.assign(new Error('A unplug'), { code: 'EIO' }));
        await waitFor(() => connA.closeDeferred !== null, { label: `${mode} #${round} driver close call` });
        connA.closeDeferred.resolve();
        await waitFor(
          () => transport.getCloseState().status === 'released',
          { label: `${mode} #${round} driver-confirmed release` },
        );
        connA.setDeferred.resolve();
        await openPromise;

        assert.equal(openOutcome.status, 'rejected', `${mode} #${round}: open must not report success after close`);
        assert.equal(openOutcome.error.code, 'port/open-failed');
        assert.equal(openOutcome.error.name, 'SerialPortOpenClosedError');
        assert.equal(openOutcome.error.details?.cause, 'PortClosedDuringOpen');
        if (mode === 'queued-close') {
          await queuedClose;
        } else if (mode === 'reentrant-close') {
          assert.notEqual(reentrantClose, null, 'reentrant close must be called from onClose');
          await reentrantClose;
        } else {
          await transport.close();
        }

        assert.equal(h.lockOwner, null);
        assert.equal(transport.isOpen, false);
        assert.equal(transport.closeState.status, 'released');
        assert.equal(transport.closeState.released, true);
        assert.equal(transport.closeState.error, null);
        assert.equal(closeNotifications.length, 1, `${mode} #${round}: close must notify exactly once`);
        assert.equal(closeNotifications[0].status, 'released');
        assert.equal(streamA.listenerCount('data'), 0);
        assert.equal(streamA.listenerCount('close'), 0);
        assert.equal(streamA.listenerCount('error'), 1);

        // The same fixed transport must reopen cleanly after the confirmed close.
        const reopen = transport.open();
        await waitFor(
          () => h.connections.length === 2 && h.connections[1].readDeferred !== null,
          { label: `${mode} #${round} reopen read` },
        );
        await reopen;
        assert.equal(transport.isOpen, true);
        assert.equal(transport.closeState.status, 'open');
        assert.equal(h.lockOwner, h.connections[1].id);
        const closeB = transport.close();
        await waitFor(() => h.connections[1].closeDeferred !== null, { label: `${mode} #${round} reopen close` });
        h.connections[1].closeDeferred.resolve();
        await closeB;
        assert.equal(h.lockOwner, null);
        assert.equal(transport.isOpen, false);
      }
    });
  }
});

test('item 289 review P2: Session with a fixed Transport recovers automatically after confirmed close during open', async () => {
  for (let round = 0; round < 3; round += 1) {
    const pathName = `MOCK-289-FIXED-SESSION-${round}`;
    const h = createOpenRaceHarness();
    const transport = new SerialPortTransport({
      path: pathName,
      closeTimeoutMs: 200,
      nativePurge: () => false,
      portFactory: h.portFactory,
    });
    const session = new SerialSession({
      id: `item289-fixed-${round}`,
      path: pathName,
      transport,
      reconnectDelaysMs: [5, 5, 5],
      absenceTimeoutMs: 0,
      resolvePort: async () => ({ path: pathName }),
    });

    let openOutcome = null;
    const openPromise = session.open().then(
      () => {
        openOutcome = { status: 'resolved' };
      },
      (error) => {
        openOutcome = { status: 'rejected', error };
      },
    );
    await waitFor(
      () => h.connections.length === 1 && h.connections[0].readDeferred !== null,
      { label: `session #${round} binding read while set is pending` },
    );
    const connA = h.connections[0];
    connA.rejectRead(Object.assign(new Error('A unplug'), { code: 'EIO' }));
    await waitFor(() => connA.closeDeferred !== null, { label: `session #${round} driver close call` });
    connA.closeDeferred.resolve();
    await waitFor(
      () => transport.getCloseState().status === 'released',
      { label: `session #${round} driver-confirmed release` },
    );
    connA.setDeferred.resolve();
    await openPromise;

    assert.equal(openOutcome.status, 'rejected', `session #${round}: stale open must not report success`);
    await waitFor(
      () => session.getState() === 'connected' && h.connections.length === 2,
      { label: `session #${round} automatic recovery`, timeoutMs: 1500 },
    );
    assert.equal(session.getState(), 'connected');
    assert.equal(transport.isOpen, true);
    assert.equal(transport.getCloseState().status, 'open');
    assert.equal(h.lockOwner, h.connections[1].id);

    const closeSession = session.close();
    await waitFor(() => h.connections[1].closeDeferred !== null, { label: `session #${round} close` });
    h.connections[1].closeDeferred.resolve();
    await closeSession;
    assert.equal(session.getState(), 'disconnected');
    assert.equal(transport.isOpen, false);
    assert.equal(h.lockOwner, null);
  }
});

test('item 289 second review P2: fixed Transport Session keeps B open when late A configure finishes after reconnect', async () => {
  for (let round = 0; round < 3; round += 1) {
    const pathName = `MOCK-289-LATE-CONFIGURE-SESSION-${round}`;
    const h = createOpenRaceHarness();
    const transport = new SerialPortTransport({
      path: pathName,
      closeTimeoutMs: 200,
      nativePurge: () => false,
      portFactory: h.portFactory,
    });
    const closeNotifications = [];
    transport.onClose(() => closeNotifications.push(transport.getCloseState()));
    const session = new SerialSession({
      id: `item289-late-configure-${round}`,
      path: pathName,
      transport,
      reconnectDelaysMs: [8, 8, 8],
      absenceTimeoutMs: 0,
      resolvePort: async () => ({ path: pathName }),
    });

    let openOutcome = null;
    const openPromise = session.open().then(
      () => {
        openOutcome = { status: 'resolved' };
      },
      (error) => {
        openOutcome = { status: 'rejected', error };
      },
    );
    await waitFor(
      () => h.connections.length === 1 && h.connections[0].readDeferred !== null,
      { label: `late-configure #${round} A binding read` },
    );
    const connA = h.connections[0];
    connA.rejectRead(Object.assign(new Error('A unplug'), { code: 'EIO' }));
    await waitFor(() => connA.closeDeferred !== null, { label: `late-configure #${round} A close call` });
    connA.closeDeferred.resolve();
    await waitFor(
      () => session.getState() === 'connected' && h.connections.length === 2
        && h.connections[1].readDeferred !== null,
      { label: `late-configure #${round} B connected before A configure resolves`, timeoutMs: 1500 },
    );
    await delay(10);
    const connB = h.connections[1];
    const streamB = h.streams[1];
    assert.equal(connA.setDeferred !== null, true, 'A configure must still be pending while B is connected');
    assert.equal(closeNotifications.length, 1, 'only A confirmed close has notified so far');

    connA.setDeferred.resolve();
    await openPromise;
    await delay(15);

    assert.equal(openOutcome.status, 'rejected', `late-configure #${round}: stale A open must reject`);
    assert.equal(openOutcome.error.code, 'session/closed');
    assert.equal(session.getState(), 'connected', `late-configure #${round}: Session must stay connected to B`);
    assert.equal(transport.isOpen, true, `late-configure #${round}: Transport must still own B`);
    assert.equal(transport.getCloseState().status, 'open');
    assert.equal(transport.getCloseState().released, false);
    assert.equal(h.lockOwner, connB.id, `late-configure #${round}: B must keep the driver lock`);
    assert.equal(h.connections.length, 2, 'stale A cleanup must not open or close another connection');
    assert.equal(connB.closeDeferred, null, 'stale A cleanup must not close B');
    assert.equal(closeNotifications.length, 1, 'stale A settle must not notify close');
    assert.ok(streamB.listenerCount('data') >= 1, 'B must keep its data listener');
    assert.ok(streamB.listenerCount('close') >= 1, 'B must keep its close listener');
    assert.equal((await session.write('ping')).bytesWritten, 4, 'Session writes must reach B');

    const notificationsBeforeClose = closeNotifications.length;
    const closeSession = session.close();
    await waitFor(() => connB.closeDeferred !== null, { label: `late-configure #${round} B close call` });
    connB.closeDeferred.resolve();
    await closeSession;
    assert.equal(session.getState(), 'disconnected');
    assert.equal(transport.isOpen, false);
    assert.equal(transport.getCloseState().status, 'released');
    assert.equal(h.lockOwner, null);
    assert.equal(closeNotifications.length, notificationsBeforeClose + 1, 'closing B must notify exactly once');
    assert.equal(closeNotifications.at(-1).status, 'released');

    // The fixed Transport is fully released and can open a fresh connection again.
    const recovered = new SerialSession({
      id: `item289-late-configure-recovered-${round}`,
      path: pathName,
      transport,
      reconnectDelaysMs: [8, 8, 8],
      absenceTimeoutMs: 0,
      resolvePort: async () => ({ path: pathName }),
    });
    await recovered.open();
    const connC = h.connections[2];
    assert.equal(recovered.getState(), 'connected');
    assert.equal(transport.isOpen, true);
    assert.equal(transport.getCloseState().status, 'open');
    assert.equal(h.lockOwner, connC.id);
    const closeRecovered = recovered.close();
    await waitFor(() => connC.closeDeferred !== null, { label: `late-configure #${round} C close call` });
    connC.closeDeferred.resolve();
    await closeRecovered;
    assert.equal(recovered.getState(), 'disconnected');
    assert.equal(transport.isOpen, false);
    assert.equal(h.lockOwner, null);
  }
});

test('item 289 second review P3: a stale close waiting on old open never closes B opened from onClose', async (t) => {
  for (const variant of ['close-before-release', 'close-in-onClose']) {
    await t.test(variant, async () => {
      for (let round = 0; round < 3; round += 1) {
        const pathName = `MOCK-289-STALE-CLOSE-${variant}-${round}`;
        const h = createOpenRaceHarness();
        const transport = new SerialPortTransport({
          path: pathName,
          closeTimeoutMs: 200,
          nativePurge: () => false,
          portFactory: h.portFactory,
        });
        const closeNotifications = [];
        let openBPromise = null;
        let openBOutcome = null;
        let handledOpen = false;
        let oldClose = null;
        let unsubscribeOpener = null;
        transport.onClose(() => {
          closeNotifications.push(transport.getCloseState());
        });
        unsubscribeOpener = transport.onClose(() => {
          if (handledOpen) return;
          handledOpen = true;
          unsubscribeOpener?.();
          if (variant === 'close-in-onClose') {
            oldClose = transport.close();
          }
          openBPromise = transport.open().then(
            () => {
              openBOutcome = { status: 'resolved' };
            },
            (error) => {
              openBOutcome = { status: 'rejected', error };
            },
          );
        });

        let openAOutcome = null;
        const openA = transport.open().then(
          () => {
            openAOutcome = { status: 'resolved' };
          },
          (error) => {
            openAOutcome = { status: 'rejected', error };
          },
        );
        await waitFor(
          () => h.connections.length === 1 && h.connections[0].readDeferred !== null,
          { label: `${variant} #${round} A binding read` },
        );
        const connA = h.connections[0];
        if (variant === 'close-before-release') {
          oldClose = transport.close();
        }
        connA.rejectRead(Object.assign(new Error('A unplug'), { code: 'EIO' }));
        await waitFor(() => connA.closeDeferred !== null, { label: `${variant} #${round} A close call` });
        connA.closeDeferred.resolve();
        await waitFor(
          () => handledOpen && openBPromise !== null && h.connections.length === 2
            && h.connections[1].readDeferred !== null,
          { label: `${variant} #${round} B opened from onClose` },
        );
        const connB = h.connections[1];
        const streamB = h.streams[1];

        connA.setDeferred.resolve();
        await openA;
        await openBPromise;
        assert.notEqual(oldClose, null, `${variant} #${round}: stale close must have been issued`);
        await oldClose;
        await delay(10);

        assert.equal(openAOutcome.status, 'rejected', `${variant} #${round}: stale A open must reject`);
        assert.equal(openAOutcome.error.code, 'port/open-failed');
        assert.equal(openAOutcome.error.name, 'SerialPortOpenClosedError');
        assert.equal(openBOutcome.status, 'resolved', `${variant} #${round}: B must open`);
        assert.equal(transport.isOpen, true, `${variant} #${round}: B must remain open`);
        assert.equal(transport.getCloseState().status, 'open');
        assert.equal(h.lockOwner, connB.id, `${variant} #${round}: B must keep the driver lock`);
        assert.equal(connB.closeDeferred, null, `${variant} #${round}: stale close must not close B`);
        assert.equal(h.connections.length, 2);
        assert.equal(closeNotifications.length, 1, `${variant} #${round}: only A close notified`);
        assert.ok(streamB.listenerCount('data') >= 1);
        assert.ok(streamB.listenerCount('close') >= 1);

        const notificationsBeforeClose = closeNotifications.length;
        const closeB = transport.close();
        await waitFor(() => connB.closeDeferred !== null, { label: `${variant} #${round} B close call` });
        connB.closeDeferred.resolve();
        await closeB;
        assert.equal(transport.isOpen, false);
        assert.equal(transport.getCloseState().status, 'released');
        assert.equal(h.lockOwner, null);
        assert.equal(closeNotifications.length, notificationsBeforeClose + 1, 'B close must notify once');
        assert.equal(closeNotifications.at(-1).status, 'released');
        assert.deepEqual(
          [h.streams[0].listenerCount('data'), h.streams[0].listenerCount('close'), h.streams[0].listenerCount('error')],
          [0, 0, 1],
          `${variant} #${round}: A stream must be fully retired`,
        );
        assert.deepEqual(
          [streamB.listenerCount('data'), streamB.listenerCount('close'), streamB.listenerCount('error')],
          [0, 0, 1],
          `${variant} #${round}: B stream must be fully retired`,
        );

        // Same fixed transport opens a fresh C after the stale close and B close.
        const openC = transport.open();
        await waitFor(
          () => h.connections.length === 3 && h.connections[2].readDeferred !== null,
          { label: `${variant} #${round} C read` },
        );
        await openC;
        const connC = h.connections[2];
        assert.equal(transport.isOpen, true);
        assert.equal(transport.getCloseState().status, 'open');
        assert.equal(h.lockOwner, connC.id);
        const closeC = transport.close();
        await waitFor(() => connC.closeDeferred !== null, { label: `${variant} #${round} C close call` });
        connC.closeDeferred.resolve();
        await closeC;
        assert.equal(transport.isOpen, false);
        assert.equal(h.lockOwner, null);
      }
    });
  }
});

test('item 289 third review P2: stale resumeAfterFlash A1 settle never detaches or closes reconnected fixed Transport B', async (t) => {
  for (const trigger of ['abort', 'device-lost']) {
    for (const lateSettle of ['resolve', 'reject']) {
      await t.test(`${trigger}/${lateSettle}`, async () => {
        for (let round = 0; round < 3; round += 1) {
          const pathName = `MOCK-289-RESUME-CONFIGURE-${trigger}-${lateSettle}-${round}`;
          const h = createOpenRaceHarness({ hangSetConnections: [2] });
          const transport = new SerialPortTransport({
            path: pathName,
            closeTimeoutMs: 150,
            nativePurge: () => false,
            portFactory: h.portFactory,
          });
          const closeNotifications = [];
          transport.onClose(() => closeNotifications.push(transport.getCloseState()));
          const session = new SerialSession({
            id: `item289-resume-${trigger}-${lateSettle}-${round}`,
            path: pathName,
            transport,
            reconnectDelaysMs: [5, 5, 5],
            absenceTimeoutMs: 0,
            resolvePort: async () => ({ path: pathName }),
          });

          await session.open();
          const connInitial = h.connections[0];
          assert.equal(session.getState(), 'connected');
          assert.equal(transport.isOpen, true);
          const suspend = session.suspendForFlash();
          await waitFor(
            () => connInitial.closeDeferred !== null,
            { label: `${trigger}/${lateSettle} #${round} suspend close call` },
          );
          connInitial.closeDeferred.resolve();
          await suspend;
          assert.equal(session.getState(), 'flashing');

          let resumeOutcome = null;
          const resumePromise = session.resumeAfterFlash().then(
            () => {
              resumeOutcome = { status: 'resolved' };
            },
            (error) => {
              resumeOutcome = { status: 'rejected', error };
            },
          );
          await waitFor(
            () => h.connections.length === 2 && h.connections[1].readDeferred !== null,
            { label: `${trigger}/${lateSettle} #${round} resume configure pending` },
          );
          const connA1 = h.connections[1];
          const streamA1 = h.streams[1];
          connA1.rejectRead(Object.assign(new Error('A1 unplug'), { code: 'EIO' }));
          await waitFor(
            () => connA1.closeDeferred !== null,
            { label: `${trigger}/${lateSettle} #${round} A1 driver close call` },
          );
          connA1.closeDeferred.resolve();
          await waitFor(
            () => transport.getCloseState().status === 'released',
            { label: `${trigger}/${lateSettle} #${round} A1 release confirmed` },
          );

          if (trigger === 'abort') {
            await session.abortFlashSuspension();
          } else {
            await session.noteDeviceLost('烧录期间设备离线');
          }
          await waitFor(
            () => session.getState() === 'connected' && h.connections.length === 3
              && h.connections[2].readDeferred !== null,
            { label: `${trigger}/${lateSettle} #${round} B connected`, timeoutMs: 1500 },
          );
          const connB = h.connections[2];
          const streamB = h.streams[2];
          assert.equal(transport.isOpen, true, 'B must be open before A1 settles');
          assert.equal(transport.getCloseState().status, 'open');
          assert.equal(h.lockOwner, connB.id);
          assert.equal(connB.closeDeferred, null);

          assert.equal((await session.write('B-PING')).bytesWritten, 6);
          assert.deepEqual(connB.writes.map((chunk) => chunk.toString('utf8')), ['B-PING']);
          connB.sendData('B-ALIVE\n');
          await waitFor(
            () => session.getSnapshot().lines.some((line) => line.text === 'B-ALIVE'),
            { label: `${trigger}/${lateSettle} #${round} B data line`, timeoutMs: 500 },
          );
          const notificationsBeforeSettle = closeNotifications.length;

          if (lateSettle === 'resolve') {
            connA1.setDeferred.resolve();
          } else {
            connA1.setDeferred.reject(
              Object.assign(new Error('late A1 configure failed'), { code: 'port/configure-failed' }),
            );
          }
          await resumePromise;
          await delay(15);

          assert.equal(resumeOutcome.status, 'rejected', `${trigger}/${lateSettle} #${round}: resume must reject`);
          assert.equal(resumeOutcome.error.code, 'session/closed');
          assert.equal(session.getState(), 'connected', 'Session must stay connected to B');
          assert.equal(transport.isOpen, true, 'Transport must still own B');
          assert.equal(transport.getCloseState().status, 'open');
          assert.equal(transport.getCloseState().released, false);
          assert.equal(h.lockOwner, connB.id, 'B must keep the driver lock');
          assert.equal(connB.closeDeferred, null, 'stale A1 must not close B');
          assert.equal(closeNotifications.length, notificationsBeforeSettle, 'stale A1 must not notify close');
          assert.ok(streamB.listenerCount('data') >= 1, 'B must keep its data listener');
          assert.ok(streamB.listenerCount('close') >= 1, 'B must keep its close listener');
          assert.equal((await session.write('B-AFTER')).bytesWritten, 7);
          connB.sendData('B-STILL-ALIVE\n');
          await waitFor(
            () => session.getSnapshot().lines.some((line) => line.text === 'B-STILL-ALIVE'),
            { label: `${trigger}/${lateSettle} #${round} B data after A1 settle`, timeoutMs: 500 },
          );

          const notificationsBeforeClose = closeNotifications.length;
          const closeSession = session.close();
          await waitFor(() => connB.closeDeferred !== null, { label: `${trigger}/${lateSettle} #${round} B close call` });
          connB.closeDeferred.resolve();
          await closeSession;
          assert.equal(session.getState(), 'disconnected');
          assert.equal(transport.isOpen, false);
          assert.equal(transport.getCloseState().status, 'released');
          assert.equal(h.lockOwner, null);
          assert.equal(closeNotifications.length, notificationsBeforeClose + 1, 'B close must notify exactly once');
          assert.equal(closeNotifications.at(-1).status, 'released');
          assert.deepEqual(
            [streamA1.listenerCount('data'), streamA1.listenerCount('close'), streamA1.listenerCount('error')],
            [0, 0, 1],
            'A1 stream must be fully retired',
          );
          assert.deepEqual(
            [streamB.listenerCount('data'), streamB.listenerCount('close'), streamB.listenerCount('error')],
            [0, 0, 1],
            'B stream must be fully retired',
          );
        }
      });
    }
  }
});
