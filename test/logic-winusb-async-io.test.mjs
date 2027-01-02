import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { createWinUsbLogicTransport } from '../host/logic-winusb-transport.js';
import { MAX_PIPE_TIMEOUT_MS, normalizePipeTimeoutMs } from '../host/logic-winusb-io.js';
import { LogicSession } from '../host/logic-session.js';
import { normalizeLogicDevice } from '../host/logic-sky-adapter.js';
import { LOGIC_ERROR_CODES } from '../host/logic-contract.js';
import { createFakeProbeTransport, sampleDevice } from './logic-test-helpers.mjs';
import { createFakeWinUsbHarness } from './fixtures/logic-winusb-fake-harness.mjs';

const TRANSPORT_SOURCE = readFileSync(new URL('../host/logic-winusb-transport.js', import.meta.url), 'utf8');
const IO_SOURCE = readFileSync(new URL('../host/logic-winusb-io.js', import.meta.url), 'utf8');
const WORKER_SOURCE = readFileSync(new URL('../host/logic-winusb-worker.js', import.meta.url), 'utf8');

function normalizedDevice() {
  const normalized = normalizeLogicDevice(sampleDevice());
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  return normalized.device;
}

function makeTransport(harness, overrides = {}) {
  return createWinUsbLogicTransport({
    device: normalizedDevice(),
    platform: 'win32',
    readBufferBytes: 512,
    workerFactory: harness.workerFactory,
    ...overrides,
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForSlot(harness, name, budgetMs = 1000) {
  const started = Date.now();
  while (harness.slot(name) < 1) {
    if (Date.now() - started > budgetMs) throw new Error(`timed out waiting for fake slot ${name}`);
    await wait(5);
  }
}

test('WinUSB transport isolates sync pipe calls in a worker thread and never binds infinite timeout', () => {
  assert.equal(/\.\s*WinUsb_ReadPipe\s*\(/.test(TRANSPORT_SOURCE), false, 'host transport must not call WinUsb_ReadPipe synchronously');
  assert.equal(/\.\s*WinUsb_WritePipe\s*\(/.test(TRANSPORT_SOURCE), false, 'host transport must not call WinUsb_WritePipe synchronously');
  assert.ok(TRANSPORT_SOURCE.includes('new Worker('), 'transport spawns a dedicated worker thread');
  assert.ok(TRANSPORT_SOURCE.includes('./logic-winusb-worker.js'));
  assert.equal(TRANSPORT_SOURCE.includes('child_process'), false);
  assert.ok(WORKER_SOURCE.includes("node:worker_threads"));
  assert.ok(WORKER_SOURCE.includes('createWinUsbApi'));
  assert.ok(IO_SOURCE.includes('PIPE_TRANSFER_TIMEOUT'));
  assert.ok(IO_SOURCE.includes('MAX_PIPE_TIMEOUT_MS = 0xfffffffe'));
  assert.ok(IO_SOURCE.includes('WINUSB_TIMEOUT_ERROR_CODES'));
  assert.equal(/\bwriteUInt32LE\(\s*0\s*,/.test(IO_SOURCE), false, 'pipe timeout policy is never written as zero/infinite');
  assert.throws(
    () => createWinUsbLogicTransport({ device: normalizedDevice(), api: {} }),
    /workerFactory/,
  );
});

test('SetPipePolicy failure for IN or OUT fails closed before any Pipe call', async () => {
  for (const [pipe, errno, label] of [[0x86, 31, 'IN'], [0x06, 87, 'OUT']]) {
    const harness = createFakeWinUsbHarness({ policyFailPipes: [pipe], policyErrno: errno });
    const transport = makeTransport(harness);
    try {
      await assert.rejects(() => transport.open(), (error) => {
        assert.equal(error.code, 'LOGIC_PIPE_POLICY_FAILED');
        assert.equal(error.pipe, pipe);
        assert.equal(error.win32Error, errno);
        assert.match(error.message, new RegExp(label));
        return true;
      });
      assert.equal(harness.slot('policyInCalls'), 1);
      assert.equal(harness.slot('policyOutCalls'), label === 'IN' ? 0 : 1);
      assert.equal(harness.slot('readCalls'), 0);
      assert.equal(harness.slot('writeCalls'), 0);
      assert.ok(harness.slot('getLastErrorCalls') >= 1, 'GetLastError is read on policy failure');
      assert.equal(harness.slot('freeCalls'), 1);
      assert.equal(harness.slot('closeHandleCalls'), 1);
    } finally {
      await transport.close();
    }
  }
});

test('read-time timeout policy update failure fails closed and never calls ReadPipe', async () => {
  const harness = createFakeWinUsbHarness({
    policyFailOnCall: 3,
    policyErrno: 31,
    readResults: [{ ok: true, bytes: [9] }],
  });
  const transport = makeTransport(harness, { readTimeoutMs: 25 });
  try {
    await transport.open();
    assert.equal(harness.slot('totalPolicyCalls'), 2);
    await assert.rejects(() => transport.read({ timeoutMs: 77 }), (error) => {
      assert.equal(error.code, 'LOGIC_PIPE_POLICY_FAILED');
      assert.equal(error.pipe, 0x86);
      assert.equal(error.win32Error, 31);
      return true;
    });
    assert.equal(harness.slot('readCalls'), 0);
    assert.ok(harness.slot('getLastErrorCalls') >= 1);
  } finally {
    await transport.close();
  }
});

test('open configures finite PIPE_TRANSFER_TIMEOUT on both IN 0x86 and OUT 0x06', async () => {
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [1] }] });
  const transport = makeTransport(harness, { readTimeoutMs: 30, writeTimeoutMs: 1250 });
  try {
    await transport.open();
    assert.equal(harness.slot('policyInCalls'), 1);
    assert.equal(harness.slot('policyOutCalls'), 1);
    assert.equal(harness.slot('policyInType'), 3);
    assert.equal(harness.slot('policyOutType'), 3);
    assert.equal(harness.slot('policyValueLength'), 4);
    assert.equal(harness.slot('policyInTimeout'), 30);
    assert.equal(harness.slot('policyOutTimeout'), 1250);
    assert.equal(harness.slot('totalPolicyCalls'), 2);
    assert.equal(harness.slot('readCalls'), 0);
    assert.equal(harness.slot('writeCalls'), 0);
    assert.equal(await transport.write(Uint8Array.from([1, 2])), 2);
    assert.equal(harness.slot('totalPolicyCalls'), 2, 'OUT timeout policy is installed before writes');
    assert.equal(harness.slot('writeCalls'), 1);
    assert.equal(harness.slot('lastWritePipe'), 0x06);
  } finally {
    await transport.close();
  }
});

test('read timeout codes 121/995/1460 map to empty poll and disconnect/other errors are classified', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [
      { ok: false, errno: 121 },
      { ok: false, errno: 995 },
      { ok: false, errno: 1460 },
      { ok: false, errno: 1167 },
      { ok: false, errno: 5 },
    ],
  });
  const transport = makeTransport(harness);
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    for (const errno of [121, 995, 1460]) {
      const chunk = await transport.read({ timeoutMs: 50 });
      assert.equal(chunk.length, 0);
      assert.ok(errno > 0);
    }
    assert.equal(errors.length, 0, 'timeout codes are not error events');
    await assert.rejects(() => transport.read({ timeoutMs: 50 }), (error) => {
      assert.equal(error.code, 'LOGIC_DISCONNECTED');
      assert.equal(error.win32Error, 1167);
      return true;
    });
    await assert.rejects(() => transport.read({ timeoutMs: 50 }), (error) => {
      assert.equal(error.code, 'LOGIC_READ_FAILED');
      assert.equal(error.win32Error, 5);
      return true;
    });
    assert.equal(errors.length, 2);
    assert.equal(harness.slot('readCalls'), 5);
    assert.ok(harness.slot('getLastErrorCalls') >= 5);
  } finally {
    await transport.close();
  }
});

test('write timeout codes and strict return codes reject as errors', async () => {
  const harness = createFakeWinUsbHarness({
    writeResults: [
      { ok: false, errno: 121 },
      { ok: false, errno: 995 },
      { ok: false, errno: 1460 },
      { ok: false, errno: 22, transferred: 4 },
    ],
  });
  const transport = makeTransport(harness);
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    for (const errno of [121, 995, 1460]) {
      await assert.rejects(() => transport.write(Uint8Array.from([1, 2, 3, 4])), (error) => {
        assert.equal(error.code, 'LOGIC_WRITE_TIMEOUT');
        assert.equal(error.timeout, true);
        assert.equal(error.win32Error, errno);
        return true;
      });
    }
    await assert.rejects(() => transport.write(Uint8Array.from([1, 2, 3, 4])), (error) => {
      assert.equal(error.code, 'LOGIC_WRITE_FAILED');
      assert.equal(error.win32Error, 22);
      return true;
    });
    assert.equal(errors.length, 4);
    assert.equal(harness.slot('writeCalls'), 4);
  } finally {
    await transport.close();
  }
});

test('transferred values beyond requested length and partial writes fail closed without clamping', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [
      { ok: true, bytes: [1, 2, 3], transferred: 513 },
      { ok: true, bytes: [], transferred: -1 },
    ],
    writeResults: [
      { ok: true, transferred: 5 },
      { ok: true, transferred: 2 },
    ],
  });
  const transport = makeTransport(harness, { readBufferBytes: 512 });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    await assert.rejects(() => transport.read({ timeoutMs: 25 }), (error) => {
      assert.equal(error.code, 'LOGIC_READ_FAILED');
      assert.equal(error.reason, 'transferred-overflow');
      assert.equal(error.transferred, 513);
      assert.equal(error.requested, 512);
      return true;
    });
    await assert.rejects(() => transport.read({ timeoutMs: 25 }), (error) => {
      assert.equal(error.code, 'LOGIC_READ_FAILED');
      assert.equal(error.reason, 'transferred-invalid');
      return true;
    });
    await assert.rejects(() => transport.write(Uint8Array.from([1, 2, 3, 4])), (error) => {
      assert.equal(error.code, 'LOGIC_WRITE_FAILED');
      assert.equal(error.reason, 'transferred-overflow');
      assert.equal(error.transferred, 5);
      assert.equal(error.requested, 4);
      return true;
    });
    await assert.rejects(() => transport.write(Uint8Array.from([1, 2, 3, 4])), (error) => {
      assert.equal(error.code, 'LOGIC_WRITE_FAILED');
      assert.equal(error.reason, 'partial-write');
      assert.equal(error.transferred, 2);
      assert.equal(error.requested, 4);
      return true;
    });
    assert.equal(errors.length, 4);
    assert.equal(harness.slot('getLastErrorCalls'), 0, 'invalid transferred counts are protocol errors, not stale GetLastError reads');
  } finally {
    await transport.close();
  }
});

test('stalled native worker read is bounded by the host deadline and bounded close', async () => {
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [1] }] });
  const transport = makeTransport(harness, {
    readTimeoutMs: 40,
    readDeadlineSlackMs: 40,
    closeTimeoutMs: 150,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    harness.blockRead();
    const started = Date.now();
    await assert.rejects(() => transport.read({ timeoutMs: 40 }), (error) => {
      assert.equal(error.code, 'LOGIC_DISCONNECTED');
      assert.equal(error.reason, 'read-active-timeout');
      assert.equal(error.timeout, true);
      assert.equal(error.activeTimeout, true);
      assert.equal(error.transportBroken, true);
      assert.equal(error.transportFault, true);
      assert.equal(error.policyTimeoutMs, 40);
      assert.equal(error.slackMs, 40);
      assert.equal(error.budgetMs, 80);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 60 && elapsed < 500, `read deadline ${elapsed}ms while native pipe blocked`);
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    assert.equal(errors.length, 1, 'active native timeout emits one structured transport fault');
    assert.equal(errors[0].code, 'LOGIC_DISCONNECTED');
    assert.equal(errors[0].reason, 'read-active-timeout');
    const closeStarted = Date.now();
    await transport.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.ok(closeElapsed < 450, `close took ${closeElapsed}ms with closeTimeoutMs 150`);
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
  }
});

test('blocked native pipe does not block main-thread timers or loopback HTTP and close stays bounded', async () => {
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [1] }] });
  const transport = makeTransport(harness, {
    readTimeoutMs: 40,
    readDeadlineSlackMs: 5000,
    closeTimeoutMs: 200,
  });
  const closedEvents = [];
  transport.onClose((reason) => closedEvents.push(reason));
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.end('ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await transport.open();
    const worker = harness.workers[0];
    assert.ok(worker !== undefined);
    const exitPromise = new Promise((resolve) => worker.once('exit', (code) => resolve(code)));
    harness.blockRead();
    const pendingRead = transport.read({ timeoutMs: 40 }).then(
      () => ({ ok: true }),
      (error) => ({ ok: false, error }),
    );
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    const timerStarted = Date.now();
    const timerElapsed = await new Promise((resolve) => {
      setTimeout(() => resolve(Date.now() - timerStarted), 25);
    });
    assert.ok(timerElapsed < 300, `timer delayed ${timerElapsed}ms while native pipe blocked`);
    const httpStarted = Date.now();
    const response = await fetch(`http://127.0.0.1:${port}/logic`);
    const body = await response.text();
    const httpElapsed = Date.now() - httpStarted;
    assert.equal(response.status, 200);
    assert.equal(body, 'ok');
    assert.ok(httpElapsed < 500, `loopback HTTP delayed ${httpElapsed}ms while native pipe blocked`);
    const closeStarted = Date.now();
    await transport.close();
    const closeElapsed = Date.now() - closeStarted;
    const closedRead = await pendingRead;
    assert.equal(closedRead.ok, false);
    assert.equal(closedRead.error.code, 'LOGIC_NOT_OPEN');
    assert.ok(closeElapsed < 500, `close took ${closeElapsed}ms with closeTimeoutMs 200`);
    assert.deepEqual(closedEvents, ['closed']);
    const exitCode = await Promise.race([exitPromise, wait(500).then(() => 'timeout')]);
    assert.notEqual(exitCode, 'timeout', 'blocked worker is terminated within the close budget');
    assert.ok(harness.slot('abortPipeCalls') >= 1, 'blocked native read was cancelled through the worker control path');
    assert.equal(harness.slot('freeCalls'), 1, 'close frees the blocked worker WinUSB handle without host unblock');
    assert.equal(harness.slot('closeHandleCalls'), 1, 'close closes the blocked worker device handle without host unblock');
    const resource = transport.resourceStatus();
    assert.equal(resource.resourceReclaim, 'reclaimed');
    assert.equal(resource.nativeHandlesReclaimed, true);
    assert.equal(resource.nativeHandlesReclaimPending, false);
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
});

test('STOP and close stay bounded when the native WinUsb_WritePipe blocks in the worker', async () => {
  const device = normalizedDevice();
  const fake = createFakeProbeTransport();
  const harness = createFakeWinUsbHarness({});
  const nativeTransport = makeTransport(harness, { writeTimeoutMs: 1000 });
  const transport = {
    open: () => fake.transport.open(),
    read: (options) => fake.transport.read(options),
    write: (frame) => fake.transport.write(frame),
    onClose: (handler) => fake.transport.onClose(handler),
    onError: (handler) => fake.transport.onError(handler),
    close: async (options) => {
      try { await fake.transport.close(); } catch { /* best effort */ }
      await nativeTransport.close(options);
    },
  };
  const session = new LogicSession({
    sessionId: 'async-stop',
    device,
    transport,
    readPollMs: 2,
    stopTimeoutMs: 80,
    closeTimeoutMs: 150,
    commandTimeoutMs: 500,
    startBurstTimeoutMs: 500,
    handshakeTimeoutMs: 500,
  });
  try {
    await nativeTransport.open();
    const opened = await session.initialize();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    harness.blockWrite();
    transport.write = (frame) => nativeTransport.write(frame);
    const timerStarted = Date.now();
    let timerElapsed = null;
    const timerPromise = new Promise((resolve) => {
      setTimeout(() => { timerElapsed = Date.now() - timerStarted; resolve(); }, 20);
    });
    const stopStarted = Date.now();
    const stopped = await session.stop();
    const stopElapsed = Date.now() - stopStarted;
    await timerPromise;
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.TIMEOUT);
    assert.equal(stopped.executed, true);
    assert.equal(stopped.outcome, 'unknown');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.ok(stopElapsed >= 60 && stopElapsed < 400, `STOP took ${stopElapsed}ms with stopTimeoutMs 80`);
    assert.ok(timerElapsed !== null && timerElapsed < 300, `timer fired after ${timerElapsed}ms while STOP write blocked`);
    await waitForSlot(harness, 'blockedWriteStarted', 1000);
    const closeStarted = Date.now();
    const closed = await session.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.equal(closed.ok, false);
    assert.equal(closed.value.closed, false);
    assert.equal(closed.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.ok(closeElapsed < 500, `close took ${closeElapsed}ms with closeTimeoutMs 150`);
    assert.equal(session.captureState, 'unknown');
  } finally {
    harness.unblockWrite();
    await session.close().catch(() => {});
    await nativeTransport.close({ timeoutMs: 100 }).catch(() => {});
  }
});

function createManualWorker({ respondOpen = true, terminateHangs = false, capabilities = null } = {}) {
  const worker = new EventEmitter();
  const sent = [];
  worker.sent = sent;
  worker.terminated = 0;
  worker.unrefCalls = 0;
  worker.postMessage = (message) => {
    sent.push(message);
    if (message.op === 'open' && respondOpen === true) {
      queueMicrotask(() => worker.emit('message', {
        id: message.id,
        ok: true,
        ...(capabilities === null ? {} : { capabilities }),
      }));
    }
  };
  worker.terminate = () => {
    worker.terminated += 1;
    return terminateHangs ? new Promise(() => {}) : Promise.resolve(1);
  };
  worker.unref = () => {
    worker.unrefCalls += 1;
  };
  return worker;
}

function makeManualTransport(worker, overrides = {}) {
  return createWinUsbLogicTransport({
    device: normalizedDevice(),
    platform: 'win32',
    readBufferBytes: 512,
    readTimeoutMs: 25,
    readDeadlineSlackMs: 5,
    writeTimeoutMs: 100,
    writeDeadlineSlackMs: 5,
    closeTimeoutMs: 150,
    workerFactory: () => worker,
    ...overrides,
  });
}

test('production WinUSB worker entry links as ESM and completes open/read/write/close through the real worker path with fake native API', async () => {
  const workerModule = await import('../host/logic-winusb-worker.js');
  assert.equal(typeof workerModule.startWinUsbWorker, 'function');
  assert.equal(typeof workerModule.loadWinUsbNativeApi, 'function');
  const nativeApiModule = new URL('./fixtures/logic-winusb-native-api-module.mjs', import.meta.url).href;
  const errors = [];
  const transport = createWinUsbLogicTransport({
    device: normalizedDevice(),
    platform: 'win32',
    readBufferBytes: 512,
    readTimeoutMs: 25,
    writeTimeoutMs: 100,
    closeTimeoutMs: 200,
    nativeApiModule,
  });
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    assert.equal(await transport.write(Uint8Array.from([0x53, 0x4b])), 2);
    const first = await transport.read({ timeoutMs: 25 });
    assert.deepEqual([...first], [0x11, 0x22, 0x33]);
    const timedOut = await transport.read({ timeoutMs: 25 });
    assert.equal(timedOut.length, 0);
    assert.equal(timedOut.timeout, true, 'worker timeout flag is propagated to the host read result');
    const third = await transport.read({ timeoutMs: 25 });
    assert.deepEqual([...third], [0x44, 0x55]);
    await assert.rejects(() => transport.read({ timeoutMs: 25 }), (error) => {
      assert.equal(error.code, 'LOGIC_DISCONNECTED');
      assert.equal(error.reason, 'device-not-connected');
      assert.equal(error.win32Error, 1167);
      return true;
    });
    await assert.rejects(() => transport.write(Uint8Array.from([0x53, 0x4b])), (error) => {
      assert.equal(error.code, 'LOGIC_DISCONNECTED');
      assert.equal(error.reason, 'device-not-connected');
      assert.equal(error.win32Error, 1167);
      return true;
    });
    assert.equal(errors.length, 2);
  } finally {
    await transport.close();
  }
});

test('zero/negative/Infinity timeout inputs normalize to finite bounded PIPE_TRANSFER_TIMEOUT values', async () => {
  assert.equal(normalizePipeTimeoutMs(0, 25), 1);
  assert.equal(normalizePipeTimeoutMs(-10, 25), 1);
  assert.equal(normalizePipeTimeoutMs(Infinity, 25), 25);
  assert.equal(normalizePipeTimeoutMs(NaN, 25), 25);
  assert.equal(normalizePipeTimeoutMs(0xffffffff, 25), MAX_PIPE_TIMEOUT_MS);
  const harness = createFakeWinUsbHarness({
    readResults: [{ ok: false, errno: 121 }, { ok: false, errno: 121 }],
  });
  const transport = makeTransport(harness, {
    readTimeoutMs: 0,
    writeTimeoutMs: Infinity,
    readDeadlineSlackMs: 50,
    writeDeadlineSlackMs: 50,
  });
  try {
    await transport.open();
    assert.equal(harness.slot('policyInTimeout'), 1, '0 read timeout becomes the 1ms finite floor');
    assert.equal(harness.slot('policyOutTimeout'), 1000, 'Infinity write timeout falls back to the finite default');
    const chunk = await transport.read({ timeoutMs: 0 });
    assert.equal(chunk.length, 0);
    assert.equal(chunk.timeout, true);
    assert.equal(harness.slot('policyInTimeout'), 1);
    const negative = await transport.read({ timeoutMs: -5 });
    assert.equal(negative.length, 0);
    assert.equal(negative.timeout, true);
    assert.equal(harness.slot('policyInTimeout'), 1);
  } finally {
    await transport.close();
  }
});

test('write direction maps WinUSB error 1167 to LOGIC_DISCONNECTED like the read direction', async () => {
  const harness = createFakeWinUsbHarness({ writeResults: [{ ok: false, errno: 1167 }] });
  const transport = makeTransport(harness);
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    await assert.rejects(() => transport.write(Uint8Array.from([1, 2])), (error) => {
      assert.equal(error.code, 'LOGIC_DISCONNECTED');
      assert.equal(error.reason, 'device-not-connected');
      assert.equal(error.win32Error, 1167);
      return true;
    });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, 'LOGIC_DISCONNECTED');
  } finally {
    await transport.close();
  }
});

test('timed-out queued reads are cancelled without reaching ReadPipe or consuming device data', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [
      { ok: true, bytes: [0xaa, 0xaa] },
      { ok: true, bytes: [0xbb] },
      { ok: true, bytes: [0xcc] },
    ],
  });
  const transport = makeTransport(harness, { readTimeoutMs: 200, readDeadlineSlackMs: 200, closeTimeoutMs: 150 });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    harness.blockRead();
    const active = transport.read({ timeoutMs: 200 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    );
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    const pending = Array.from({ length: 5 }, () => transport.read({ timeoutMs: 30 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    ));
    await wait(90);
    const results = await Promise.all(pending);
    for (const result of results) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'LOGIC_READ_TIMEOUT');
      assert.equal(result.error.timeout, true);
      assert.equal(result.error.activeTimeout, undefined, 'queued expiry is not an active native timeout');
      assert.equal(result.error.transportBroken, undefined);
    }
    assert.equal(harness.slot('readCalls'), 1, 'only the already in-flight read reached WinUsb_ReadPipe');
    harness.unblockRead();
    const activeResult = await active;
    assert.equal(activeResult.ok, true);
    assert.deepEqual([...activeResult.data], [0xaa, 0xaa], 'the active read still receives its own data');
    const next = await transport.read({ timeoutMs: 30 });
    assert.deepEqual([...next], [0xbb], 'timed-out queued reads did not consume later device data');
    assert.equal(harness.slot('readCalls'), 2);
    assert.equal(errors.length, 0, 'queued read expiry does not mark the transport broken');
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
  }
});

test('a queued write whose deadline expires behind a stalled read is cancelled and never sent', async () => {
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [1] }] });
  const transport = makeTransport(harness, { readTimeoutMs: 500, readDeadlineSlackMs: 500, closeTimeoutMs: 150 });
  try {
    await transport.open();
    harness.blockRead();
    const pendingRead = transport.read({ timeoutMs: 500 }).catch((error) => error);
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    const started = Date.now();
    const writeError = await transport.write(Uint8Array.from([1, 2, 3]), { timeoutMs: 30 }).then(() => null, (error) => error);
    const elapsed = Date.now() - started;
    assert.ok(writeError !== null);
    assert.equal(writeError.code, 'LOGIC_WRITE_TIMEOUT');
    assert.equal(writeError.timeout, true);
    assert.ok(elapsed >= 15 && elapsed < 200, `queued write timed out in ${elapsed}ms`);
    harness.unblockRead();
    assert.equal((await pendingRead).length, 1);
    await wait(30);
    assert.equal(harness.slot('writeCalls'), 0, 'expired queued write must never reach WinUsb_WritePipe');
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
  }
});

test('aborting a queued write signal cancels it before it reaches WinUsb_WritePipe', async () => {
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [1] }] });
  const transport = makeTransport(harness, { readTimeoutMs: 500, readDeadlineSlackMs: 500, closeTimeoutMs: 150 });
  try {
    await transport.open();
    harness.blockRead();
    const pendingRead = transport.read({ timeoutMs: 500 }).catch((error) => error);
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    const controller = new AbortController();
    const pendingWrite = transport.write(Uint8Array.from([9, 8]), {
      timeoutMs: 1000,
      signal: controller.signal,
    }).then(() => null, (error) => error);
    await wait(10);
    controller.abort();
    const writeError = await pendingWrite;
    assert.ok(writeError !== null);
    assert.equal(writeError.code, 'LOGIC_WRITE_TIMEOUT');
    assert.equal(writeError.timeout, true);
    harness.unblockRead();
    assert.equal((await pendingRead).length, 1);
    await wait(30);
    assert.equal(harness.slot('writeCalls'), 0);
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
  }
});

test('late and unknown worker responses never mis-bind to another pending request', async () => {
  const worker = createManualWorker();
  const transport = makeManualTransport(worker, { readDeadlineSlackMs: 500 });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    const readMessages = () => worker.sent.filter((message) => message.op === 'read');
    const first = transport.read({ timeoutMs: 25 }).then((data) => ({ ok: true, data }), (error) => ({ ok: false, error }));
    await wait(5);
    assert.equal(readMessages().length, 1);
    worker.emit('message', { id: 987654, ok: true, data: new Uint8Array([0x66]) });
    await wait(5);
    worker.emit('message', { id: readMessages()[0].id, ok: true, data: new Uint8Array([0xaa]) });
    const firstResult = await first;
    assert.equal(firstResult.ok, true);
    assert.deepEqual([...firstResult.data], [0xaa], 'unknown id responses never resolve a live pending request');
    const second = transport.read({ timeoutMs: 25 }).then((data) => ({ ok: true, data }), (error) => ({ ok: false, error }));
    await wait(5);
    assert.equal(readMessages().length, 2, 'the response frees the slot for the next request');
    worker.emit('message', { id: readMessages()[0].id, ok: true, data: new Uint8Array([0xee]) });
    worker.emit('message', { id: 999999, ok: true, data: new Uint8Array([0x77]) });
    await wait(5);
    worker.emit('message', { id: readMessages()[1].id, ok: true, data: new Uint8Array([0xbb]) });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.deepEqual([...secondResult.data], [0xbb], 'unknown/late responses never leak into the next request');
    const third = transport.read({ timeoutMs: 500 }).then((data) => ({ ok: true, data }), (error) => ({ ok: false, error }));
    await wait(5);
    assert.equal(readMessages().length, 3);
    worker.emit('message', { id: 123, ok: true, data: new Uint8Array([0x66]) });
    await wait(5);
    worker.emit('message', { id: readMessages()[2].id, ok: true, data: new Uint8Array([0xcc]) });
    const thirdResult = await third;
    assert.equal(thirdResult.ok, true);
    assert.deepEqual([...thirdResult.data], [0xcc], 'unknown id responses must not resolve a live pending request');
    assert.equal(errors.length, 0, 'responses within the active deadline are not transport faults');
    assert.equal(worker.terminated, 0);
  } finally {
    await transport.close();
  }
});

test('worker error and unexpected exit reject pending work as LOGIC_DISCONNECTED and emit error', async () => {
  for (const mode of ['error', 'exit']) {
    const worker = createManualWorker();
    const transport = makeManualTransport(worker);
    const errors = [];
    transport.onError((error) => errors.push(error));
    try {
      await transport.open();
      const pending = transport.read({ timeoutMs: 500 }).then(() => null, (error) => error);
      await wait(5);
      assert.equal(worker.sent.filter((message) => message.op === 'read').length, 1);
      if (mode === 'error') worker.emit('error', new Error('native worker crashed'));
      else worker.emit('exit', 23);
      const error = await pending;
      assert.ok(error instanceof Error, mode);
      assert.equal(error.code, 'LOGIC_DISCONNECTED', mode);
      assert.equal(error.reason, mode === 'error' ? 'worker-failure' : 'worker-exit', mode);
      assert.equal(error.workerFailure, true, mode);
      assert.equal(errors.length, 1, mode);
      assert.equal(errors[0].code, 'LOGIC_DISCONNECTED', mode);
      assert.equal(worker.terminated, 1, mode);
      await assert.rejects(() => transport.read({ timeoutMs: 10 }), (nextError) => {
        assert.equal(nextError.code, 'LOGIC_DISCONNECTED', mode);
        return true;
      });
    } finally {
      await transport.close();
    }
  }
});

test('transport close keeps total duration within the requested budget even when close and terminate stall', async () => {
  const worker = createManualWorker({ terminateHangs: true });
  const transport = makeManualTransport(worker, { closeTimeoutMs: 400 });
  try {
    await transport.open();
    const started = Date.now();
    await transport.close({ timeoutMs: 200 });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 150 && elapsed < 280, `close used ${elapsed}ms for a 200ms budget`);
    assert.equal(worker.terminated, 1);
  } finally {
    await transport.close().catch(() => {});
  }
});

test('active native read timeout beyond policy plus slack marks transport broken and rejects queued mixed I/O without dispatch', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [{ ok: true, bytes: [0xaa] }],
    writeResults: [{ ok: true }],
  });
  const transport = makeTransport(harness, {
    readTimeoutMs: 30,
    readDeadlineSlackMs: 20,
    writeTimeoutMs: 500,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 150,
  });
  const errors = [];
  const closedEvents = [];
  transport.onError((error) => errors.push(error));
  transport.onClose((reason) => closedEvents.push(reason));
  try {
    await transport.open();
    harness.blockRead();
    const started = Date.now();
    const activeRead = transport.read({ timeoutMs: 30 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    );
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    const queuedWrite = transport.write(Uint8Array.from([1, 2, 3]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    const queuedRead = transport.read({ timeoutMs: 500 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    );
    const [activeResult, writeResult, readResult] = await Promise.all([activeRead, queuedWrite, queuedRead]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 30 && elapsed < 800, `active read fault settled in ${elapsed}ms`);
    for (const result of [activeResult, writeResult, readResult]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'LOGIC_DISCONNECTED');
      assert.equal(result.error.reason, 'read-active-timeout');
      assert.equal(result.error.activeTimeout, true);
      assert.equal(result.error.transportBroken, true);
      assert.equal(result.error.transportFault, true);
      assert.equal(result.error.timeout, true);
    }
    assert.equal(errors.length, 1, 'the active timeout fault is emitted exactly once');
    assert.equal(errors[0].reason, 'read-active-timeout');
    assert.equal(harness.slot('readCalls'), 1, 'only the active read reached ReadPipe');
    assert.equal(harness.slot('writeCalls'), 0, 'queued mixed write never reached WritePipe');
    harness.unblockRead();
    await wait(60);
    assert.equal(harness.slot('readCalls'), 1, 'late native completion never dispatches queued reads');
    assert.equal(harness.slot('writeCalls'), 0, 'late native completion never dispatches queued writes');
    assert.equal(errors.length, 1, 'late worker activity never duplicates the fault');
    const nextRead = await transport.read({ timeoutMs: 10 }).then(() => null, (error) => error);
    assert.ok(nextRead !== null);
    assert.equal(nextRead.code, 'LOGIC_DISCONNECTED');
    assert.equal(nextRead.reason, 'read-active-timeout');
    assert.equal(nextRead.activeTimeout, true);
    assert.equal(nextRead.transportBroken, true);
    const nextWrite = await transport.write(Uint8Array.from([4]), { timeoutMs: 10 }).then(() => null, (error) => error);
    assert.ok(nextWrite !== null);
    assert.equal(nextWrite.code, 'LOGIC_DISCONNECTED');
    assert.equal(nextWrite.reason, 'read-active-timeout');
    const reopen = await transport.open().then(() => null, (error) => error);
    assert.ok(reopen !== null);
    assert.equal(reopen.code, 'LOGIC_DISCONNECTED');
    assert.equal(reopen.reason, 'transport-broken');
    assert.equal(reopen.transportBroken, true);
    assert.equal(harness.slot('readCalls'), 1);
    assert.equal(harness.slot('writeCalls'), 0);
    const closeStarted = Date.now();
    await transport.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.ok(closeElapsed < 800, `close took ${closeElapsed}ms after an active read fault`);
    assert.deepEqual(closedEvents, ['closed']);
    await transport.close();
    assert.deepEqual(closedEvents, ['closed'], 'close stays idempotent after a fault');
    const afterClose = await transport.read({ timeoutMs: 10 }).then(() => null, (error) => error);
    assert.ok(afterClose !== null);
    assert.equal(afterClose.code, 'LOGIC_NOT_OPEN');
    assert.equal(afterClose.reason, 'closed');
  } finally {
    harness.unblockRead();
    await transport.close().catch(() => {});
  }
});

test('active native write timeout beyond policy plus slack marks transport broken and rejects queued mixed I/O without dispatch', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [{ ok: true, bytes: [0x55] }],
    writeResults: [{ ok: true }],
  });
  const transport = makeTransport(harness, {
    readTimeoutMs: 500,
    readDeadlineSlackMs: 20,
    writeTimeoutMs: 30,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 150,
  });
  const errors = [];
  const closedEvents = [];
  transport.onError((error) => errors.push(error));
  transport.onClose((reason) => closedEvents.push(reason));
  try {
    await transport.open();
    harness.blockWrite();
    const started = Date.now();
    const activeWrite = transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await waitForSlot(harness, 'blockedWriteStarted', 1000);
    const queuedRead = transport.read({ timeoutMs: 500 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    );
    const queuedWrite = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    const [activeResult, readResult, writeResult] = await Promise.all([activeWrite, queuedRead, queuedWrite]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 30 && elapsed < 800, `active write fault settled in ${elapsed}ms`);
    for (const result of [activeResult, readResult, writeResult]) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'LOGIC_DISCONNECTED');
      assert.equal(result.error.reason, 'write-active-timeout');
      assert.equal(result.error.op, 'write');
      assert.equal(result.error.activeTimeout, true);
      assert.equal(result.error.transportBroken, true);
      assert.equal(result.error.transportFault, true);
      assert.equal(result.error.timeout, true);
    }
    assert.equal(errors.length, 1, 'the active write fault is emitted exactly once');
    assert.equal(errors[0].reason, 'write-active-timeout');
    assert.equal(harness.slot('writeCalls'), 1, 'only the active write reached WritePipe');
    assert.equal(harness.slot('readCalls'), 0, 'queued mixed read never reached ReadPipe');
    harness.unblockWrite();
    await wait(60);
    assert.equal(harness.slot('writeCalls'), 1, 'late native completion never dispatches queued writes');
    assert.equal(harness.slot('readCalls'), 0, 'late native completion never dispatches queued reads');
    assert.equal(errors.length, 1, 'late worker activity never duplicates the fault');
    const nextWrite = await transport.write(Uint8Array.from([5]), { timeoutMs: 10 }).then(() => null, (error) => error);
    assert.ok(nextWrite !== null);
    assert.equal(nextWrite.code, 'LOGIC_DISCONNECTED');
    assert.equal(nextWrite.reason, 'write-active-timeout');
    assert.equal(harness.slot('writeCalls'), 1);
    assert.equal(harness.slot('readCalls'), 0);
    const closeStarted = Date.now();
    await transport.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.ok(closeElapsed < 800, `close took ${closeElapsed}ms after an active write fault`);
    assert.deepEqual(closedEvents, ['closed']);
  } finally {
    harness.unblockWrite();
    await transport.close().catch(() => {});
  }
});

test('ordinary empty read poll timeouts never mark the transport broken', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [
      { ok: false, errno: 121 },
      { ok: false, errno: 995 },
      { ok: false, errno: 1460 },
      { ok: true, bytes: [0x42, 0x43] },
    ],
    writeResults: [{ ok: true }],
  });
  const transport = makeTransport(harness, {
    readTimeoutMs: 30,
    readDeadlineSlackMs: 20,
    closeTimeoutMs: 150,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    for (const errno of [121, 995, 1460]) {
      const chunk = await transport.read({ timeoutMs: 30 });
      assert.equal(chunk.length, 0);
      assert.equal(chunk.timeout, true);
      assert.ok(errno > 0);
    }
    const data = await transport.read({ timeoutMs: 30 });
    assert.deepEqual([...data], [0x42, 0x43]);
    assert.equal(await transport.write(Uint8Array.from([1, 2])), 2);
    assert.equal(errors.length, 0, 'ordinary poll timeouts are not transport faults');
    assert.equal(harness.slot('readCalls'), 4);
    assert.equal(harness.slot('writeCalls'), 1);
    await transport.close();
    assert.equal(harness.slot('freeCalls'), 1);
    assert.equal(harness.slot('closeHandleCalls'), 1);
  } finally {
    await transport.close().catch(() => {});
  }
});

test('active timeout close terminates the stuck worker and a rebuilt transport reconnects cleanly', async () => {
  const harness = createFakeWinUsbHarness({
    readResults: [{ ok: true, bytes: [0x11, 0x22] }],
    writeResults: [{ ok: true }, { ok: true }],
  });
  const first = makeTransport(harness, { readTimeoutMs: 30, readDeadlineSlackMs: 20, closeTimeoutMs: 150 });
  const firstErrors = [];
  first.onError((error) => firstErrors.push(error));
  try {
    await first.open();
    const firstWorker = harness.workers[0];
    assert.ok(firstWorker !== undefined);
    const exitPromise = new Promise((resolve) => firstWorker.once('exit', (code) => resolve(code)));
    harness.blockRead();
    const started = Date.now();
    const fault = await first.read({ timeoutMs: 30 }).then(() => null, (error) => error);
    const elapsed = Date.now() - started;
    assert.ok(fault !== null);
    assert.equal(fault.code, 'LOGIC_DISCONNECTED');
    assert.equal(fault.reason, 'read-active-timeout');
    assert.ok(elapsed >= 30 && elapsed < 800, `active read fault settled in ${elapsed}ms`);
    assert.equal(firstErrors.length, 1);
    const closeStarted = Date.now();
    await first.close();
    await first.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.ok(closeElapsed < 800, `close took ${closeElapsed}ms with a stuck native read`);
    const exitCode = await Promise.race([exitPromise, wait(500).then(() => 'timeout')]);
    assert.notEqual(exitCode, 'timeout', 'the stuck worker thread exits within the bounded close');
    assert.equal(firstErrors.length, 1, 'close does not emit another fault');
    assert.equal(harness.workers.length, 1);
    // The first (faulted) instance must release its own handles before the
    // second instance is even created, via the cancelling control path.
    assert.ok(harness.slot('abortPipeCalls') >= 1, 'stuck native read was cancelled via WinUsb_AbortPipe/CancelIoEx');
    assert.equal(harness.slot('freeCalls'), 1, 'first instance released exactly its own WinUSB interface handle');
    assert.equal(harness.slot('closeHandleCalls'), 1, 'first instance closed exactly its own device handle');
    const firstResource = first.resourceStatus();
    assert.equal(firstResource.resourceReclaim, 'reclaimed');
    assert.equal(firstResource.nativeHandlesReclaimed, true);
    assert.equal(firstResource.nativeHandlesReclaimPending, false);
    assert.equal(fault.nativeHandlesReclaimed, true);
    assert.equal(fault.nativeHandlesReclaimPending, false);
    harness.unblockRead();
    const readCallsBefore = harness.slot('readCalls');
    const createCallsBefore = harness.slot('createFileCalls');
    const second = makeTransport(harness, { readTimeoutMs: 30, readDeadlineSlackMs: 20, closeTimeoutMs: 150 });
    const secondErrors = [];
    second.onError((error) => secondErrors.push(error));
    try {
      await second.open();
      assert.equal(harness.slot('createFileCalls'), createCallsBefore + 1);
      assert.equal(harness.workers.length, 2);
      assert.equal(await second.write(Uint8Array.from([0x53, 0x4b])), 2);
      const chunk = await second.read({ timeoutMs: 30 });
      assert.deepEqual([...chunk], [0x11, 0x22]);
      assert.equal(harness.slot('readCalls'), readCallsBefore + 1);
      assert.equal(secondErrors.length, 0);
    } finally {
      await second.close();
    }
    assert.equal(harness.slot('freeCalls'), 2, 'second instance adds its own confirmed handle release');
    assert.equal(harness.slot('closeHandleCalls'), 2);
    const secondResource = second.resourceStatus();
    assert.equal(secondResource.resourceReclaim, 'reclaimed');
    assert.equal(secondResource.nativeHandlesReclaimed, true);
    assert.equal(firstErrors.length, 1);
  } finally {
    harness.unblockRead();
    await first.close().catch(() => {});
  }
});

test('active native read timeout disconnects a logic session once and keeps status, STOP and close bounded', async () => {
  const device = normalizedDevice();
  const fake = createFakeProbeTransport();
  const harness = createFakeWinUsbHarness({ readResults: [{ ok: true, bytes: [0x11] }] });
  const nativeTransport = makeTransport(harness, { readTimeoutMs: 20, readDeadlineSlackMs: 20, closeTimeoutMs: 150 });
  let readImpl = (options) => fake.transport.read(options);
  const transport = {
    open: () => fake.transport.open(),
    read: (options) => readImpl(options),
    write: (frame, options) => fake.transport.write(frame, options),
    onClose: (handler) => {
      const offFake = fake.transport.onClose(handler);
      const offNative = nativeTransport.onClose(handler);
      return () => { offFake?.(); offNative?.(); };
    },
    onError: (handler) => {
      const offFake = fake.transport.onError(handler);
      const offNative = nativeTransport.onError(handler);
      return () => { offFake?.(); offNative?.(); };
    },
    close: async (options) => {
      try { await fake.transport.close(); } catch { /* best effort */ }
      await nativeTransport.close(options);
    },
  };
  const session = new LogicSession({
    sessionId: 'active-read-fault',
    device,
    transport,
    readPollMs: 2,
    stopTimeoutMs: 100,
    closeTimeoutMs: 150,
  });
  try {
    await nativeTransport.open();
    const opened = await session.initialize();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    harness.blockRead();
    readImpl = (options) => nativeTransport.read(options);
    await waitForSlot(harness, 'blockedReadStarted', 1500);
    const deadline = Date.now() + 1500;
    while (session.linkState !== 'disconnected' && Date.now() < deadline) await wait(5);
    assert.equal(session.linkState, 'disconnected');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.equal(session.writeBlocked, true);
    assert.equal(harness.slot('readCalls'), 1);
    assert.equal(harness.slot('writeCalls'), 0);
    const events = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(events.ok, true);
    const unknownEvents = events.value.events.filter((event) => event.type === 'capture_unknown');
    assert.equal(unknownEvents.length, 1, 'the capture is invalidated exactly once');
    assert.equal(unknownEvents[0].data.reason, 'read-active-timeout');
    assert.equal(unknownEvents[0].data.activeTimeout, true);
    assert.equal(unknownEvents[0].data.transportBroken, true);
    assert.equal(unknownEvents[0].data.transportFault, true);
    assert.equal(unknownEvents[0].data.op, 'read');
    const snapshotStart = Date.now();
    const snapshot = session.snapshot();
    const samples = session.readSamples({ limit: 64 });
    const eventsRead = session.readEvents({ afterCursor: 0, limit: 100 });
    const status = await session.queryStatus({ refresh: false });
    const refreshed = await session.queryStatus({ refresh: true });
    const readsElapsed = Date.now() - snapshotStart;
    assert.ok(readsElapsed < 150, `snapshot/status reads took ${readsElapsed}ms after fault`);
    assert.equal(snapshot.sessionId, 'active-read-fault');
    assert.equal(snapshot.linkState, 'disconnected');
    assert.equal(samples.ok, true);
    assert.equal(eventsRead.ok, true);
    assert.equal(status.ok, false);
    assert.equal(status.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(status.executed, false);
    assert.equal(status.outcome, 'not-executed');
    assert.equal(refreshed.ok, false);
    assert.equal(refreshed.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(refreshed.executed, false);
    assert.equal(refreshed.outcome, 'not-executed');
    const stopStarted = Date.now();
    const stopped = await session.stop();
    const stopElapsed = Date.now() - stopStarted;
    assert.ok(stopElapsed < 100, `STOP took ${stopElapsed}ms on a faulted session`);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(stopped.executed, false);
    assert.equal(stopped.outcome, 'unknown');
    const writeStart = Date.now();
    const startAgain = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    const writeElapsed = Date.now() - writeStart;
    assert.ok(writeElapsed < 100, `rejected write took ${writeElapsed}ms on a faulted session`);
    assert.equal(startAgain.ok, false);
    assert.equal(startAgain.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    fake.transport.fail(Object.assign(new Error('duplicate disconnect'), {
      code: 'LOGIC_DISCONNECTED',
      reason: 'read-active-timeout',
      activeTimeout: true,
      transportBroken: true,
      transportFault: true,
    }));
    const eventsAfterDuplicate = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(eventsAfterDuplicate.ok, true);
    assert.equal(eventsAfterDuplicate.value.events.filter((event) => event.type === 'capture_unknown').length, 1);
    assert.equal(eventsAfterDuplicate.value.events.filter((event) => event.type === 'session_disconnected').length, 0);
    const closeStarted = Date.now();
    const closed = await session.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.value.closed, false);
    assert.equal(closed.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(closed.value.stopAttempted, false);
    assert.equal(closed.value.captureState, 'unknown');
    assert.ok(closeElapsed < 800, `session close took ${closeElapsed}ms after a fault`);
    const closedAgain = await session.close();
    assert.equal(closedAgain.ok, false);
    assert.equal(closedAgain.value.closed, false);
    const eventsAfterClose = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(eventsAfterClose.ok, true);
    assert.equal(eventsAfterClose.value.events.filter((event) => event.type === 'capture_unknown').length, 1);
    await wait(30);
    assert.equal(harness.slot('readCalls'), 1, 'no further native read is dispatched after the fault');
    assert.equal(harness.slot('writeCalls'), 0);
  } finally {
    harness.unblockRead();
    await session.close().catch(() => {});
  }
});

test('active native write timeout during STOP disconnects a logic session once, cancels queued writes and stays bounded', async () => {
  const device = normalizedDevice();
  const fake = createFakeProbeTransport();
  const harness = createFakeWinUsbHarness({ writeResults: [{ ok: true }] });
  const nativeTransport = makeTransport(harness, {
    readTimeoutMs: 200,
    readDeadlineSlackMs: 20,
    writeTimeoutMs: 20,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 150,
  });
  let writeImpl = (frame, options) => fake.transport.write(frame, options);
  const transport = {
    open: () => fake.transport.open(),
    read: (options) => fake.transport.read(options),
    write: (frame, options) => writeImpl(frame, options),
    onClose: (handler) => {
      const offFake = fake.transport.onClose(handler);
      const offNative = nativeTransport.onClose(handler);
      return () => { offFake?.(); offNative?.(); };
    },
    onError: (handler) => {
      const offFake = fake.transport.onError(handler);
      const offNative = nativeTransport.onError(handler);
      return () => { offFake?.(); offNative?.(); };
    },
    close: async (options) => {
      try { await fake.transport.close(); } catch { /* best effort */ }
      await nativeTransport.close(options);
    },
  };
  const session = new LogicSession({
    sessionId: 'active-write-fault',
    device,
    transport,
    readPollMs: 2,
    stopTimeoutMs: 500,
    closeTimeoutMs: 150,
  });
  try {
    await nativeTransport.open();
    const opened = await session.initialize();
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const started = await session.startStream({ config: { width: 8, clkSrc: 1, sampleCount: 8 } });
    assert.equal(started.ok, true, JSON.stringify(started));
    harness.blockWrite();
    writeImpl = (frame, options) => nativeTransport.write(frame, options);
    const stopStarted = Date.now();
    const stopPromise = session.stop();
    await waitForSlot(harness, 'blockedWriteStarted', 1500);
    const queuedStopPromise = session.stop();
    const stopped = await stopPromise;
    const stopElapsed = Date.now() - stopStarted;
    const queuedStop = await queuedStopPromise;
    assert.ok(stopElapsed >= 20 && stopElapsed < 800, `STOP bounded in ${stopElapsed}ms after active write fault`);
    assert.equal(stopped.ok, false);
    assert.equal(stopped.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(stopped.error.details.reason, 'write-active-timeout');
    assert.equal(stopped.error.details.activeTimeout, true);
    assert.equal(stopped.error.details.transportBroken, true);
    assert.equal(stopped.error.details.transportFault, true);
    assert.equal(stopped.error.details.op, 'write');
    assert.equal(stopped.executed, true);
    assert.equal(stopped.outcome, 'unknown');
    assert.equal(queuedStop.ok, false);
    assert.equal(queuedStop.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    assert.equal(queuedStop.executed, true);
    assert.equal(queuedStop.outcome, 'unknown');
    assert.equal(session.linkState, 'disconnected');
    assert.equal(session.captureState, 'unknown');
    assert.equal(session.dirty, true);
    assert.equal(session.writeBlocked, true);
    assert.equal(harness.slot('writeCalls'), 1, 'only the active STOP write reached WritePipe');
    const events = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(events.ok, true);
    const unknownEvents = events.value.events.filter((event) => event.type === 'capture_unknown');
    assert.equal(unknownEvents.length, 1, 'the capture is invalidated exactly once');
    assert.equal(unknownEvents[0].data.reason, 'write-active-timeout');
    assert.equal(unknownEvents[0].data.activeTimeout, true);
    assert.equal(unknownEvents[0].data.transportBroken, true);
    assert.equal(unknownEvents[0].data.transportFault, true);
    assert.equal(unknownEvents[0].data.op, 'write');
    const statusStart = Date.now();
    const status = await session.queryStatus({ refresh: true });
    const statusElapsed = Date.now() - statusStart;
    assert.ok(statusElapsed < 100, `status took ${statusElapsed}ms after write fault`);
    assert.equal(status.ok, false);
    assert.equal(status.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    const secondStopStart = Date.now();
    const secondStop = await session.stop();
    assert.ok(Date.now() - secondStopStart < 100);
    assert.equal(secondStop.ok, false);
    assert.equal(secondStop.error.code, LOGIC_ERROR_CODES.DISCONNECTED);
    const eventsAfterSecondStop = session.readEvents({ afterCursor: 0, limit: 100 });
    assert.equal(eventsAfterSecondStop.value.events.filter((event) => event.type === 'capture_unknown').length, 1);
    const closeStarted = Date.now();
    const closed = await session.close();
    const closeElapsed = Date.now() - closeStarted;
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.value.closed, false);
    assert.equal(closed.error.code, LOGIC_ERROR_CODES.STATE_UNKNOWN);
    assert.equal(closed.value.stopAttempted, false);
    assert.ok(closeElapsed < 800, `session close took ${closeElapsed}ms after write fault`);
    await wait(30);
    assert.equal(harness.slot('writeCalls'), 1, 'queued writes are never dispatched after the fault');
  } finally {
    harness.unblockWrite();
    await session.close().catch(() => {});
  }
});

test('short caller timeout keeps the slot busy and a late partial write fails the transport closed', async () => {
  const harness = createFakeWinUsbHarness({ writeResults: [{ ok: true, transferred: 1 }, { ok: true }] });
  // Reviewer counterexample: 100ms policy, 20ms slack, 30ms caller timeout.
  const transport = makeTransport(harness, {
    writeTimeoutMs: 100,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 150,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    harness.blockWrite();
    const first = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 30 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'LOGIC_WRITE_TIMEOUT');
    assert.equal(first.error.reason, 'write-timeout');
    assert.equal(first.error.timeout, true);
    assert.equal(first.error.requestTimeout, true);
    assert.equal(harness.slot('writeCalls'), 1);
    const second = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 120 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await wait(5);
    assert.equal(harness.slot('writeCalls'), 1, 'queued write is not dispatched while the native transfer is still in flight');
    harness.unblockWrite();
    const secondResult = await second;
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.error.code, 'LOGIC_DISCONNECTED');
    assert.equal(secondResult.error.reason, 'partial-write');
    assert.equal(secondResult.error.op, 'write');
    assert.equal(secondResult.error.transportBroken, true);
    assert.equal(secondResult.error.transportFault, true);
    assert.equal(secondResult.error.lateNativeFailure, true);
    assert.equal(secondResult.error.transferred, 1);
    assert.equal(secondResult.error.requested, 2);
    await wait(10);
    assert.equal(harness.slot('writeCalls'), 1, 'late partial write never dispatches the queued write');
    assert.equal(errors.length, 1, 'late partial write emits exactly one structured fault');
    assert.equal(errors[0].code, 'LOGIC_DISCONNECTED');
    assert.equal(errors[0].reason, 'partial-write');
    assert.equal(errors[0].op, 'write');
    assert.equal(errors[0].transportBroken, true);
    assert.equal(errors[0].transportFault, true);
    assert.equal(errors[0].lateNativeFailure, true);
    const next = await transport.write(Uint8Array.from([5, 6]), { timeoutMs: 120 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(next.ok, false);
    assert.equal(next.error.code, 'LOGIC_DISCONNECTED');
    assert.equal(next.error.reason, 'partial-write');
    assert.equal(next.error.op, 'write');
    assert.equal(next.error.transportBroken, true);
    assert.equal(harness.slot('writeCalls'), 1, 'subsequent write never reaches WritePipe after the late partial write');
    const reopen = await transport.open().then(() => null, (error) => error);
    assert.ok(reopen !== null);
    assert.equal(reopen.code, 'LOGIC_DISCONNECTED');
    assert.equal(reopen.reason, 'transport-broken');
  } finally {
    harness.unblockWrite();
    await transport.close().catch(() => {});
  }
});

test('late native reject, disconnect and partial-write after a short caller timeout fail closed without freeing the slot', async () => {
  const cases = [
    {
      name: 'late reject',
      message: { ok: false, error: { code: 'LOGIC_WRITE_FAILED', reason: 'write-failed', win32Error: 5 } },
      expectedReason: 'write-failed',
    },
    {
      name: 'late disconnect',
      message: { ok: false, error: { code: 'LOGIC_DISCONNECTED', reason: 'device-not-connected', win32Error: 1167 } },
      expectedReason: 'device-not-connected',
    },
    {
      name: 'late partial-write',
      message: { ok: true, transferred: 1 },
      expectedReason: 'partial-write',
    },
  ];
  for (const entry of cases) {
    const worker = createManualWorker();
    const transport = makeManualTransport(worker, {
      writeTimeoutMs: 500,
      writeDeadlineSlackMs: 300,
      closeTimeoutMs: 150,
    });
    const errors = [];
    transport.onError((error) => errors.push(error));
    const writes = () => worker.sent.filter((message) => message.op === 'write');
    try {
      await transport.open();
      const first = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 30 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      assert.equal(first.ok, false, entry.name);
      assert.equal(first.error.code, 'LOGIC_WRITE_TIMEOUT', entry.name);
      assert.equal(first.error.requestTimeout, true, entry.name);
      assert.equal(writes().length, 1, entry.name);
      const firstId = writes()[0].id;
      const second = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 500 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      await wait(10);
      assert.equal(writes().length, 1, `${entry.name}: slot stays occupied until the native result returns`);
      worker.emit('message', { id: firstId, ...entry.message });
      const secondResult = await second;
      assert.equal(secondResult.ok, false, entry.name);
      assert.equal(secondResult.error.code, 'LOGIC_DISCONNECTED', entry.name);
      assert.equal(secondResult.error.reason, entry.expectedReason, entry.name);
      assert.equal(secondResult.error.op, 'write', entry.name);
      assert.equal(secondResult.error.transportBroken, true, entry.name);
      assert.equal(secondResult.error.transportFault, true, entry.name);
      assert.equal(secondResult.error.lateNativeFailure, true, entry.name);
      assert.equal(errors.length, 1, entry.name);
      assert.equal(errors[0].code, 'LOGIC_DISCONNECTED', entry.name);
      assert.equal(errors[0].reason, entry.expectedReason, entry.name);
      assert.equal(errors[0].op, 'write', entry.name);
      assert.equal(errors[0].transportBroken, true, entry.name);
      assert.equal(errors[0].transportFault, true, entry.name);
      assert.equal(writes().length, 1, `${entry.name}: queued write never dispatched after late fault`);
      const next = await transport.write(Uint8Array.from([5]), { timeoutMs: 50 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      assert.equal(next.ok, false, entry.name);
      assert.equal(next.error.code, 'LOGIC_DISCONNECTED', entry.name);
      assert.equal(next.error.reason, entry.expectedReason, entry.name);
      assert.equal(writes().length, 1, entry.name);
      const reopen = await transport.open().then(() => null, (error) => error);
      assert.ok(reopen !== null, entry.name);
      assert.equal(reopen.code, 'LOGIC_DISCONNECTED', entry.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('a late native success after a short caller timeout releases the slot and dispatches the queue without faulting', async () => {
  const worker = createManualWorker();
  const transport = makeManualTransport(worker, {
    writeTimeoutMs: 500,
    writeDeadlineSlackMs: 300,
    closeTimeoutMs: 150,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  const writes = () => worker.sent.filter((message) => message.op === 'write');
  try {
    await transport.open();
    const first = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 30 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(first.ok, false);
    assert.equal(first.error.code, 'LOGIC_WRITE_TIMEOUT');
    const firstId = writes()[0].id;
    const second = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await wait(10);
    assert.equal(writes().length, 1);
    worker.emit('message', { id: firstId, ok: true, transferred: 2 });
    await wait(10);
    assert.equal(writes().length, 2, 'late success releases the slot for the next queued request');
    const secondId = writes()[1].id;
    worker.emit('message', { id: secondId, ok: true, transferred: 2 });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.bytes, 2);
    assert.equal(errors.length, 0, 'a normal late success is not a transport fault');
  } finally {
    await transport.close().catch(() => {});
  }
});

test('uncancellable or unresponsive workers report pending native handle reclaim instead of faking release', async () => {
  const variants = [
    {
      name: 'unresponsive reclaim control',
      capabilities: { reclaim: true, asyncNative: true, nativeCancel: true, reclaimStuck: true },
      expectReclaim: true,
    },
    {
      name: 'sync-only native binding',
      capabilities: { reclaim: true, asyncNative: false, nativeCancel: false, reclaimStuck: false },
      expectReclaim: false,
    },
  ];
  for (const variant of variants) {
    const worker = createManualWorker({ capabilities: variant.capabilities });
    const transport = makeManualTransport(worker, {
      writeTimeoutMs: 20,
      writeDeadlineSlackMs: 10,
      closeTimeoutMs: 400,
    });
    try {
      await transport.open();
      const fault = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      assert.equal(fault.ok, false, variant.name);
      assert.equal(fault.error.code, 'LOGIC_DISCONNECTED', variant.name);
      assert.equal(fault.error.reason, 'write-active-timeout', variant.name);
      assert.equal(worker.sent.some((message) => message.op === 'reclaim'), variant.expectReclaim, variant.name);
      const started = Date.now();
      await transport.close();
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 450, `${variant.name}: close bounded in ${elapsed}ms with closeTimeoutMs 400`);
      assert.ok(worker.terminated >= 1, variant.name);
      assert.ok(worker.unrefCalls >= 1, `${variant.name}: terminated worker is unref'ed`);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(status.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(status.nativeHandlesReclaimed, false, variant.name);
      assert.equal(fault.error.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(fault.error.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(fault.error.nativeHandlesReclaimed, undefined, variant.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('terminateHangs on fatal, error and unexpected exit is tracked, bounded in close and unrefs the worker', async () => {
  const modes = ['error', 'exit', 'fatal'];
  for (const mode of modes) {
    const worker = createManualWorker({ terminateHangs: true });
    const transport = makeManualTransport(worker, {
      writeTimeoutMs: 500,
      writeDeadlineSlackMs: 300,
      closeTimeoutMs: 150,
    });
    const errors = [];
    transport.onError((error) => errors.push(error));
    try {
      await transport.open();
      const pending = transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      await wait(5);
      if (mode === 'error') worker.emit('error', new Error('native worker crashed'));
      else if (mode === 'exit') worker.emit('exit', 17);
      else worker.emit('message', { type: 'fatal', error: { name: 'Error', message: 'worker fatal' } });
      const failure = await pending;
      assert.equal(failure.ok, false, mode);
      assert.equal(failure.error.code, 'LOGIC_DISCONNECTED', mode);
      assert.equal(failure.error.reason, mode === 'exit' ? 'worker-exit' : 'worker-failure', mode);
      assert.equal(failure.error.workerFailure, true, mode);
      assert.equal(failure.error.resourceReclaim, 'requires-process-restart', mode);
      assert.equal(failure.error.nativeHandlesReclaimPending, true, mode);
      assert.ok(worker.terminated >= 1, `${mode}: terminate called on failure`);
      const brokenNext = await transport.write(Uint8Array.from([3]), { timeoutMs: 50 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      assert.equal(brokenNext.ok, false, mode);
      assert.equal(brokenNext.error.code, 'LOGIC_DISCONNECTED', mode);
      assert.equal(brokenNext.error.reason, mode === 'exit' ? 'worker-exit' : 'worker-failure', mode);
      assert.equal(brokenNext.error.nativeHandlesReclaimPending, true, mode);
      const started = Date.now();
      await transport.close({ timeoutMs: 100 });
      const elapsed = Date.now() - started;
      assert.ok(elapsed < 260, `${mode}: close completed in ${elapsed}ms for a 100ms budget`);
      assert.ok(worker.unrefCalls >= 1, `${mode}: last-resort unref called when terminate never resolves`);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', mode);
      assert.equal(status.nativeHandlesReclaimPending, true, mode);
      assert.equal(status.nativeHandlesReclaimed, false, mode);
      const afterClose = await transport.write(Uint8Array.from([4]), { timeoutMs: 50 }).then(
        (bytes) => ({ ok: true, bytes }),
        (error) => ({ ok: false, error }),
      );
      assert.equal(afterClose.ok, false, mode);
      assert.equal(afterClose.error.code, 'LOGIC_NOT_OPEN', mode);
      assert.equal(afterClose.error.reason, 'closed', mode);
      const secondCloseStart = Date.now();
      await transport.close();
      assert.ok(Date.now() - secondCloseStart < 100, `${mode}: close stays idempotent and bounded`);
      assert.equal(errors.length, 1, mode);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('handle reclaim only reports success when WinUsb_Free and CloseHandle both succeed', async () => {
  const scenarios = [
    {
      name: 'WinUsb_Free returns FALSE',
      fake: { winUsbFreeOk: false },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle returns FALSE',
      fake: { closeHandleOk: false },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'WinUsb_Free throws',
      fake: { winUsbFreeThrows: true },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle throws',
      fake: { closeHandleThrows: true },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'both releases return FALSE',
      fake: { winUsbFreeOk: false, closeHandleOk: false },
      expectedFailures: ['WinUsb_Free', 'CloseHandle'],
    },
  ];
  for (const scenario of scenarios) {
    const harness = createFakeWinUsbHarness(scenario.fake);
    const transport = makeTransport(harness, { closeTimeoutMs: 150 });
    try {
      await transport.open();
      await transport.close();
      assert.equal(harness.slot('freeCalls'), 1, `${scenario.name}: WinUsb_Free attempted`);
      assert.equal(harness.slot('closeHandleCalls'), 1, `${scenario.name}: CloseHandle attempted even when the other release failed`);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', scenario.name);
      assert.equal(status.nativeHandlesReclaimPending, true, scenario.name);
      assert.equal(status.nativeHandlesReclaimed, false, scenario.name);
      assert.deepEqual(status.releaseFailures, scenario.expectedFailures, scenario.name);
      assert.equal(transport.resourceReclaim, 'requires-process-restart', scenario.name);
      assert.equal(transport.nativeHandlesReclaimPending, true, scenario.name);
      assert.equal(transport.nativeHandlesReclaimed, false, scenario.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
  const successHarness = createFakeWinUsbHarness();
  const successTransport = makeTransport(successHarness, { closeTimeoutMs: 150 });
  try {
    await successTransport.open();
    await successTransport.close();
    assert.equal(successHarness.slot('freeCalls'), 1);
    assert.equal(successHarness.slot('closeHandleCalls'), 1);
    const status = successTransport.resourceStatus();
    assert.equal(status.resourceReclaim, 'reclaimed');
    assert.equal(status.nativeHandlesReclaimPending, false);
    assert.equal(status.nativeHandlesReclaimed, true);
    assert.deepEqual(status.releaseFailures, []);
  } finally {
    await successTransport.close().catch(() => {});
  }
});

test('open failure partial handle release only reports reclaimed when both releases succeed', async () => {
  const failureScenarios = [
    {
      name: 'WinUsb_Free returns FALSE during open cleanup',
      fake: { policyFailPipes: [0x86], winUsbFreeOk: false },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle throws during open cleanup',
      fake: { policyFailPipes: [0x86], closeHandleThrows: true },
      expectedFailures: ['CloseHandle'],
    },
  ];
  for (const scenario of failureScenarios) {
    const harness = createFakeWinUsbHarness(scenario.fake);
    const transport = makeTransport(harness, { closeTimeoutMs: 150 });
    try {
      const error = await transport.open().then(() => null, (caught) => caught);
      assert.ok(error !== null, scenario.name);
      assert.equal(error.code, 'LOGIC_PIPE_POLICY_FAILED', scenario.name);
      assert.equal(harness.slot('freeCalls'), 1, scenario.name);
      assert.equal(harness.slot('closeHandleCalls'), 1, scenario.name);
      assert.equal(error.resourceReclaim, 'requires-process-restart', scenario.name);
      assert.equal(error.nativeHandlesReclaimPending, true, scenario.name);
      assert.equal(error.nativeHandlesReclaimed, undefined, scenario.name);
      assert.deepEqual(error.releaseFailures, scenario.expectedFailures, scenario.name);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', scenario.name);
      assert.equal(status.nativeHandlesReclaimPending, true, scenario.name);
      assert.equal(status.nativeHandlesReclaimed, false, scenario.name);
      assert.deepEqual(status.releaseFailures, scenario.expectedFailures, scenario.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
  const okHarness = createFakeWinUsbHarness({ policyFailPipes: [0x86] });
  const okTransport = makeTransport(okHarness, { closeTimeoutMs: 150 });
  try {
    const error = await okTransport.open().then(() => null, (caught) => caught);
    assert.ok(error !== null);
    assert.equal(error.code, 'LOGIC_PIPE_POLICY_FAILED');
    assert.equal(okHarness.slot('freeCalls'), 1);
    assert.equal(okHarness.slot('closeHandleCalls'), 1);
    assert.equal(error.resourceReclaim, 'reclaimed');
    assert.equal(error.nativeHandlesReclaimPending, false);
    assert.equal(error.nativeHandlesReclaimed, true);
    assert.equal(error.releaseFailures, undefined);
    const status = okTransport.resourceStatus();
    assert.equal(status.resourceReclaim, 'reclaimed');
    assert.equal(status.nativeHandlesReclaimed, true);
    assert.equal(status.nativeHandlesReclaimPending, false);
  } finally {
    await okTransport.close().catch(() => {});
  }
});

test('active timeout fault reclaim keeps requires-process-restart when a native release fails', async () => {
  const harness = createFakeWinUsbHarness({ closeHandleOk: false, writeResults: [{ ok: true }] });
  const transport = makeTransport(harness, {
    writeTimeoutMs: 20,
    writeDeadlineSlackMs: 10,
    closeTimeoutMs: 300,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  try {
    await transport.open();
    harness.blockWrite();
    const fault = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(fault.ok, false);
    assert.equal(fault.error.code, 'LOGIC_DISCONNECTED');
    assert.equal(fault.error.reason, 'write-active-timeout');
    assert.equal(fault.error.activeTimeout, true);
    assert.equal(errors.length, 1);
    await transport.close();
    const status = transport.resourceStatus();
    assert.equal(status.resourceReclaim, 'requires-process-restart');
    assert.equal(status.nativeHandlesReclaimPending, true);
    assert.equal(status.nativeHandlesReclaimed, false);
    assert.deepEqual(status.releaseFailures, ['CloseHandle']);
    assert.equal(fault.error.resourceReclaim, 'requires-process-restart');
    assert.equal(fault.error.nativeHandlesReclaimPending, true);
    assert.equal(fault.error.nativeHandlesReclaimed, undefined);
    assert.deepEqual(fault.error.releaseFailures, ['CloseHandle']);
    assert.equal(harness.slot('freeCalls'), 1);
    assert.equal(harness.slot('closeHandleCalls'), 1);
  } finally {
    harness.unblockWrite();
    await transport.close().catch(() => {});
  }
});

test('wall clock forward jump never triggers active timeout or expires queued requests while monotonic budget remains', async () => {
  const worker = createManualWorker();
  let mono = 1000;
  const realDateNow = Date.now;
  let wallSkew = 0;
  Date.now = () => realDateNow() + wallSkew;
  const transport = makeManualTransport(worker, {
    writeTimeoutMs: 500,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 40,
    monotonicNow: () => mono,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  const writes = () => worker.sent.filter((message) => message.op === 'write');
  try {
    await transport.open();
    const first = transport.write(Uint8Array.from([1, 2]), { timeoutMs: 30 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await wait(5);
    assert.equal(writes().length, 1);
    const firstId = writes()[0].id;
    const second = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 500 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await wait(5);
    assert.equal(writes().length, 1);
    // Wall clock jumps forward 1000ms while only ~46ms of monotonic time
    // elapsed against a 520ms active budget (500ms policy + 20ms slack).
    wallSkew = 1000;
    mono = 1046;
    const firstResult = await first;
    assert.equal(firstResult.ok, false);
    assert.equal(firstResult.error.code, 'LOGIC_WRITE_TIMEOUT');
    assert.equal(firstResult.error.reason, 'write-timeout');
    assert.equal(firstResult.error.requestTimeout, true);
    assert.equal(firstResult.error.activeTimeout, undefined, 'wall jump must not classify the short caller timeout as active timeout');
    assert.equal(firstResult.error.transportBroken, undefined);
    assert.equal(errors.length, 0, 'wall jump must not emit a transport fault');
    assert.equal(writes().length, 1, 'slot stays occupied and the queued write is not expired early');
    mono = 1100;
    worker.emit('message', { id: firstId, ok: true, transferred: 2 });
    await wait(10);
    assert.equal(writes().length, 2, 'late native success releases the slot despite the wall clock skew');
    const secondId = writes()[1].id;
    mono = 1120;
    worker.emit('message', { id: secondId, ok: true, transferred: 2 });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.bytes, 2);
    assert.equal(errors.length, 0);
  } finally {
    Date.now = realDateNow;
    await transport.close().catch(() => {});
  }
});

test('monotonic budget exceeding policy plus slack still triggers active timeout', async () => {
  const worker = createManualWorker();
  let mono = 5000;
  const transport = makeManualTransport(worker, {
    writeTimeoutMs: 80,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 40,
    monotonicNow: () => mono,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  const writes = () => worker.sent.filter((message) => message.op === 'write');
  try {
    await transport.open();
    const pending = transport.write(Uint8Array.from([1, 2]), { timeoutMs: 30 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    await wait(5);
    assert.equal(writes().length, 1);
    // 80ms policy + 20ms slack = 100ms monotonic active budget exhausted.
    mono = 5100;
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'LOGIC_DISCONNECTED');
    assert.equal(result.error.reason, 'write-active-timeout');
    assert.equal(result.error.activeTimeout, true);
    assert.equal(result.error.timeout, true);
    assert.equal(result.error.transportBroken, true);
    assert.equal(result.error.transportFault, true);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].reason, 'write-active-timeout');
    const next = await transport.write(Uint8Array.from([3]), { timeoutMs: 30 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(next.ok, false);
    assert.equal(next.error.code, 'LOGIC_DISCONNECTED');
    assert.equal(next.error.reason, 'write-active-timeout');
    assert.equal(next.error.transportBroken, true);
    assert.equal(writes().length, 1, 'broken transport never dispatches later writes');
  } finally {
    await transport.close().catch(() => {});
  }
});

function createReplyWorker(handler) {
  const worker = new EventEmitter();
  worker.sent = [];
  worker.terminated = 0;
  worker.unrefCalls = 0;
  worker.postMessage = (message) => {
    worker.sent.push(message);
    const reply = handler(message);
    if (reply !== null && reply !== undefined) {
      queueMicrotask(() => worker.emit('message', { id: message.id, ...reply }));
    }
  };
  worker.terminate = () => {
    worker.terminated += 1;
    return Promise.resolve(1);
  };
  worker.unref = () => {
    worker.unrefCalls += 1;
  };
  return worker;
}

async function waitForResourceSettled(transport, budgetMs = 1000) {
  const started = Date.now();
  while (transport.resourceStatus().resourceReclaim === 'in-process') {
    if (Date.now() - started > budgetMs) throw new Error('timed out waiting for fault reclaim to settle');
    await wait(5);
  }
}

test('close only reports reclaimed when both per-handle release statuses are explicitly confirmed', async () => {
  const variants = [
    {
      name: 'WinUsb_Free failed with empty failedReleases',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'failed', closeHandle: 'released', failedReleases: [] },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle failed',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'failed', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'CloseHandle threw',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'threw', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'CloseHandle unknown status',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'not-attempted', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'CloseHandle null',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: null, failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'CloseHandle missing',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'WinUsb_Free missing',
      reply: { ok: true, reclaimed: true, closed: true, closeHandle: 'released', failedReleases: [] },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'both statuses missing',
      reply: { ok: true, reclaimed: true, closed: true, failedReleases: [] },
      expectedFailures: ['WinUsb_Free', 'CloseHandle'],
    },
    {
      name: 'failedReleases missing',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'released' },
      expectedFailures: [],
    },
    {
      name: 'failedReleases non-empty despite released statuses',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'released', failedReleases: ['WinUsb_Free'] },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'reclaimed false despite released statuses',
      reply: { ok: true, reclaimed: false, closed: true, winUsbFree: 'released', closeHandle: 'released', failedReleases: [] },
      expectedFailures: [],
    },
  ];
  for (const variant of variants) {
    const worker = createReplyWorker((message) => {
      if (message.op === 'open') return { ok: true };
      if (message.op === 'close') return variant.reply;
      return null;
    });
    const transport = makeManualTransport(worker, { closeTimeoutMs: 150 });
    try {
      await transport.open();
      await transport.close();
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(status.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(status.nativeHandlesReclaimed, false, variant.name);
      assert.deepEqual(status.releaseFailures, variant.expectedFailures, variant.name);
      assert.equal(transport.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(transport.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(transport.nativeHandlesReclaimed, false, variant.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
  for (const [name, reply] of [
    ['both released', { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'released', failedReleases: [] }],
    ['one not-required', { ok: true, reclaimed: true, closed: true, winUsbFree: 'not-required', closeHandle: 'released', failedReleases: [] }],
    ['both not-required', { ok: true, reclaimed: true, closed: true, winUsbFree: 'not-required', closeHandle: 'not-required', failedReleases: [] }],
  ]) {
    const worker = createReplyWorker((message) => {
      if (message.op === 'open') return { ok: true };
      if (message.op === 'close') return reply;
      return null;
    });
    const transport = makeManualTransport(worker, { closeTimeoutMs: 150 });
    try {
      await transport.open();
      await transport.close();
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'reclaimed', name);
      assert.equal(status.nativeHandlesReclaimPending, false, name);
      assert.equal(status.nativeHandlesReclaimed, true, name);
      assert.deepEqual(status.releaseFailures, [], name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('fault reclaim only reports reclaimed when both per-handle release statuses are explicitly confirmed', async () => {
  const capabilities = { reclaim: true, asyncNative: true, nativeCancel: true, reclaimStuck: true };
  const variants = [
    {
      name: 'WinUsb_Free failed with empty failedReleases',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'failed', closeHandle: 'released', failedReleases: [] },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle threw',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'threw', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'statuses missing from reclaimed response',
      reply: { ok: true, reclaimed: true, closed: true, failedReleases: [] },
      expectedFailures: ['WinUsb_Free', 'CloseHandle'],
    },
    {
      name: 'WinUsb_Free missing',
      reply: { ok: true, reclaimed: true, closed: true, closeHandle: 'released', failedReleases: [] },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle unknown status',
      reply: { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'weird', failedReleases: [] },
      expectedFailures: ['CloseHandle'],
    },
  ];
  for (const variant of variants) {
    const worker = createReplyWorker((message) => {
      if (message.op === 'open') return { ok: true, capabilities };
      if (message.op === 'reclaim') return variant.reply;
      return null;
    });
    const transport = makeManualTransport(worker, {
      writeTimeoutMs: 10,
      writeDeadlineSlackMs: 5,
      closeTimeoutMs: 300,
    });
    const errors = [];
    transport.onError((error) => errors.push(error));
    try {
      await transport.open();
      const fault = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
        () => null,
        (error) => error,
      );
      assert.ok(fault !== null, variant.name);
      assert.equal(fault.code, 'LOGIC_DISCONNECTED', variant.name);
      assert.equal(fault.reason, 'write-active-timeout', variant.name);
      assert.equal(errors.length, 1, variant.name);
      await waitForResourceSettled(transport);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(status.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(status.nativeHandlesReclaimed, false, variant.name);
      assert.deepEqual(status.releaseFailures, variant.expectedFailures, variant.name);
      assert.equal(fault.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(fault.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(fault.nativeHandlesReclaimed, undefined, variant.name);
      assert.deepEqual(fault.releaseFailures, variant.expectedFailures, variant.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
  for (const [name, reply] of [
    ['both released', { ok: true, reclaimed: true, closed: true, winUsbFree: 'released', closeHandle: 'released', failedReleases: [] }],
    ['one not-required', { ok: true, reclaimed: true, closed: true, winUsbFree: 'not-required', closeHandle: 'released', failedReleases: [] }],
  ]) {
    const worker = createReplyWorker((message) => {
      if (message.op === 'open') return { ok: true, capabilities };
      if (message.op === 'reclaim') return reply;
      return null;
    });
    const transport = makeManualTransport(worker, {
      writeTimeoutMs: 10,
      writeDeadlineSlackMs: 5,
      closeTimeoutMs: 300,
    });
    try {
      await transport.open();
      const fault = await transport.write(Uint8Array.from([1, 2]), { timeoutMs: 500 }).then(
        () => null,
        (error) => error,
      );
      assert.ok(fault !== null, name);
      await waitForResourceSettled(transport);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'reclaimed', name);
      assert.equal(status.nativeHandlesReclaimPending, false, name);
      assert.equal(status.nativeHandlesReclaimed, true, name);
      assert.deepEqual(status.releaseFailures, [], name);
      assert.equal(fault.resourceReclaim, 'reclaimed', name);
      assert.equal(fault.nativeHandlesReclaimed, true, name);
      assert.equal(fault.releaseFailures, undefined, name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('open failure only reports reclaimed when both per-handle release statuses are explicitly confirmed', async () => {
  const openError = { name: 'Error', message: 'partial open failed', code: 'LOGIC_OPEN_FAILED', reason: 'winusb-init-failed' };
  const variants = [
    {
      name: 'reclaimed true without per-handle statuses',
      reply: { ok: false, reclaimed: true, failedReleases: [], error: openError },
      expectedFailures: ['WinUsb_Free', 'CloseHandle'],
    },
    {
      name: 'WinUsb_Free failed with empty failedReleases',
      reply: { ok: false, reclaimed: true, winUsbFree: 'failed', closeHandle: 'released', failedReleases: [], error: openError },
      expectedFailures: ['WinUsb_Free'],
    },
    {
      name: 'CloseHandle threw',
      reply: { ok: false, reclaimed: true, winUsbFree: 'released', closeHandle: 'threw', failedReleases: [], error: openError },
      expectedFailures: ['CloseHandle'],
    },
    {
      name: 'not-attempted statuses',
      reply: { ok: false, reclaimed: true, winUsbFree: 'not-attempted', closeHandle: 'not-attempted', failedReleases: [], error: openError },
      expectedFailures: ['WinUsb_Free', 'CloseHandle'],
    },
    {
      name: 'failedReleases missing',
      reply: { ok: false, reclaimed: true, winUsbFree: 'released', closeHandle: 'released', error: openError },
      expectedFailures: [],
    },
    {
      name: 'reclaimed false despite released statuses',
      reply: { ok: false, reclaimed: false, winUsbFree: 'released', closeHandle: 'released', failedReleases: [], error: openError },
      expectedFailures: [],
    },
  ];
  for (const variant of variants) {
    const worker = createReplyWorker((message) => (message.op === 'open' ? variant.reply : null));
    const transport = makeManualTransport(worker, { closeTimeoutMs: 150 });
    try {
      const error = await transport.open().then(() => null, (caught) => caught);
      assert.ok(error !== null, variant.name);
      assert.equal(error.code, 'LOGIC_OPEN_FAILED', variant.name);
      assert.equal(error.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(error.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(error.nativeHandlesReclaimed, undefined, variant.name);
      if (variant.expectedFailures.length > 0) {
        assert.deepEqual(error.releaseFailures, variant.expectedFailures, variant.name);
      } else {
        assert.equal(error.releaseFailures, undefined, variant.name);
      }
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'requires-process-restart', variant.name);
      assert.equal(status.nativeHandlesReclaimPending, true, variant.name);
      assert.equal(status.nativeHandlesReclaimed, false, variant.name);
      assert.deepEqual(status.releaseFailures, variant.expectedFailures, variant.name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
  for (const [name, reply] of [
    ['both released', { ok: false, reclaimed: true, winUsbFree: 'released', closeHandle: 'released', failedReleases: [], error: openError }],
    ['one not-required', { ok: false, reclaimed: true, winUsbFree: 'not-required', closeHandle: 'released', failedReleases: [], error: openError }],
    ['both not-required', { ok: false, reclaimed: true, winUsbFree: 'not-required', closeHandle: 'not-required', failedReleases: [], error: openError }],
  ]) {
    const worker = createReplyWorker((message) => (message.op === 'open' ? reply : null));
    const transport = makeManualTransport(worker, { closeTimeoutMs: 150 });
    try {
      const error = await transport.open().then(() => null, (caught) => caught);
      assert.ok(error !== null, name);
      assert.equal(error.code, 'LOGIC_OPEN_FAILED', name);
      assert.equal(error.resourceReclaim, 'reclaimed', name);
      assert.equal(error.nativeHandlesReclaimPending, false, name);
      assert.equal(error.nativeHandlesReclaimed, true, name);
      assert.equal(error.releaseFailures, undefined, name);
      const status = transport.resourceStatus();
      assert.equal(status.resourceReclaim, 'reclaimed', name);
      assert.equal(status.nativeHandlesReclaimPending, false, name);
      assert.equal(status.nativeHandlesReclaimed, true, name);
      assert.deepEqual(status.releaseFailures, [], name);
    } finally {
      await transport.close().catch(() => {});
    }
  }
});

test('pumpQueue rejects a queued request that passed its monotonic deadline without dispatching it', async () => {
  const worker = createManualWorker();
  let mono = 1000;
  const transport = makeManualTransport(worker, {
    writeTimeoutMs: 5000,
    writeDeadlineSlackMs: 20,
    closeTimeoutMs: 40,
    monotonicNow: () => mono,
  });
  const errors = [];
  transport.onError((error) => errors.push(error));
  const writes = () => worker.sent.filter((message) => message.op === 'write');
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let nextTimerId = 1;
  const scheduled = new Map();
  const withRealTimeout = (promise, label) => new Promise((resolve, reject) => {
    const timer = realSetTimeout(() => reject(new Error(`${label} did not settle within 500ms`)), 500);
    Promise.resolve(promise).then((value) => {
      realClearTimeout(timer);
      resolve(value);
    }, (error) => {
      realClearTimeout(timer);
      reject(error);
    });
  });
  try {
    await transport.open();
    // Intercept entry timers so the queued request stays in the queue even
    // after its nominal delay has passed; only pumpQueue's monotonic deadline
    // check can expire it.
    globalThis.setTimeout = (fn, ms, ...args) => {
      const id = nextTimerId++;
      scheduled.set(id, { fn, ms, args });
      return id;
    };
    globalThis.clearTimeout = (id) => {
      scheduled.delete(id);
    };
    mono = 1000;
    const first = transport.write(Uint8Array.from([1, 2]), { timeoutMs: 5000 });
    assert.equal(writes().length, 1, 'first write occupies the active slot');
    const firstId = writes()[0].id;
    mono = 1010;
    const second = transport.write(Uint8Array.from([3, 4]), { timeoutMs: 50 }).then(
      (bytes) => ({ ok: true, bytes }),
      (error) => ({ ok: false, error }),
    );
    assert.equal(writes().length, 1, 'second write is queued behind the active slot');
    // second.deadlineAt = 1010 + 50 = 1060; advance monotonic time past it but
    // never fire its own queued entry timer.
    mono = 1070;
    worker.emit('message', { id: firstId, ok: true, transferred: 2 });
    assert.equal(writes().length, 1, 'expired queued request is never dispatched to the native worker');
    assert.equal(await withRealTimeout(first, 'first write'), 2);
    const secondResult = await withRealTimeout(second, 'expired queued write');
    assert.equal(secondResult.ok, false);
    assert.equal(secondResult.error.code, 'LOGIC_WRITE_TIMEOUT');
    assert.equal(secondResult.error.reason, 'write-timeout');
    assert.equal(secondResult.error.timeout, true);
    assert.equal(secondResult.error.requestTimeout, true);
    assert.equal(secondResult.error.activeTimeout, undefined);
    assert.equal(secondResult.error.transportBroken, undefined);
    assert.equal(errors.length, 0, 'queued expiry is not a native active timeout fault');
    // Transport remains healthy after the queued expiry.
    mono = 1080;
    const third = transport.write(Uint8Array.from([5]), { timeoutMs: 50 });
    assert.equal(writes().length, 2, 'next healthy request is dispatched');
    const thirdId = writes()[1].id;
    worker.emit('message', { id: thirdId, ok: true, transferred: 1 });
    assert.equal(await withRealTimeout(third, 'third write'), 1);
    assert.equal(errors.length, 0);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
    await transport.close().catch(() => {});
  }
});
