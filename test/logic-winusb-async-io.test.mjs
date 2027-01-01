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
      assert.equal(error.code, 'LOGIC_READ_TIMEOUT');
      assert.equal(error.timeout, true);
      return true;
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 30 && elapsed < 500, `read deadline ${elapsed}ms while native pipe blocked`);
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    assert.equal(errors.length, 0, 'read timeout is not an error event');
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
    assert.equal(closed.ok, true);
    assert.equal(closed.value.closed, true);
    assert.ok(closeElapsed < 500, `close took ${closeElapsed}ms with closeTimeoutMs 150`);
    assert.equal(session.captureState, 'unknown');
  } finally {
    harness.unblockWrite();
    await session.close().catch(() => {});
    await nativeTransport.close({ timeoutMs: 100 }).catch(() => {});
  }
});

function createManualWorker({ respondOpen = true, terminateHangs = false } = {}) {
  const worker = new EventEmitter();
  const sent = [];
  worker.sent = sent;
  worker.terminated = 0;
  worker.postMessage = (message) => {
    sent.push(message);
    if (message.op === 'open' && respondOpen === true) {
      queueMicrotask(() => worker.emit('message', { id: message.id, ok: true }));
    }
  };
  worker.terminate = () => {
    worker.terminated += 1;
    return terminateHangs ? new Promise(() => {}) : Promise.resolve(1);
  };
  worker.unref = () => {};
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
  const transport = makeTransport(harness, { readTimeoutMs: 30, readDeadlineSlackMs: 20, closeTimeoutMs: 150 });
  try {
    await transport.open();
    harness.blockRead();
    const pending = Array.from({ length: 5 }, () => transport.read({ timeoutMs: 30 }).then(
      (data) => ({ ok: true, data }),
      (error) => ({ ok: false, error }),
    ));
    await waitForSlot(harness, 'blockedReadStarted', 1000);
    await wait(90);
    const results = await Promise.all(pending);
    for (const result of results) {
      assert.equal(result.ok, false);
      assert.equal(result.error.code, 'LOGIC_READ_TIMEOUT');
      assert.equal(result.error.timeout, true);
    }
    harness.unblockRead();
    await wait(80);
    assert.equal(harness.slot('readCalls'), 1, 'only the already in-flight read reached WinUsb_ReadPipe');
    const next = await transport.read({ timeoutMs: 30 });
    assert.deepEqual([...next], [0xbb], 'timed-out queued reads did not consume later device data');
    assert.equal(harness.slot('readCalls'), 2);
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
  const transport = makeManualTransport(worker);
  try {
    await transport.open();
    const first = transport.read({ timeoutMs: 25 }).then(() => null, (error) => error);
    await wait(45);
    const firstError = await first;
    assert.equal(firstError.code, 'LOGIC_READ_TIMEOUT');
    const readMessages = () => worker.sent.filter((message) => message.op === 'read');
    assert.equal(readMessages().length, 1);
    const second = transport.read({ timeoutMs: 500 }).then((data) => ({ ok: true, data }), (error) => ({ ok: false, error }));
    await wait(10);
    assert.equal(readMessages().length, 1, 'the next request waits until the worker slot is free');
    worker.emit('message', { id: 987654, ok: true, data: new Uint8Array([0x66]) });
    worker.emit('message', { id: readMessages()[0].id, ok: true, data: new Uint8Array([0xaa]) });
    for (let index = 0; index < 100 && readMessages().length < 2; index += 1) await wait(2);
    assert.equal(readMessages().length, 2, 'late response frees the slot for the next request');
    worker.emit('message', { id: 999999, ok: true, data: new Uint8Array([0x77]) });
    worker.emit('message', { id: readMessages()[1].id, ok: true, data: new Uint8Array([0xbb]) });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.deepEqual([...secondResult.data], [0xbb], 'unknown/late responses never leak into the next request');
    const third = transport.read({ timeoutMs: 500 }).then((data) => ({ ok: true, data }), (error) => ({ ok: false, error }));
    for (let index = 0; index < 100 && readMessages().length < 3; index += 1) await wait(2);
    assert.equal(readMessages().length, 3);
    worker.emit('message', { id: 123, ok: true, data: new Uint8Array([0x66]) });
    worker.emit('message', { id: readMessages()[2].id, ok: true, data: new Uint8Array([0xcc]) });
    const thirdResult = await third;
    assert.equal(thirdResult.ok, true);
    assert.deepEqual([...thirdResult.data], [0xcc], 'unknown id responses must not resolve a live pending request');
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
