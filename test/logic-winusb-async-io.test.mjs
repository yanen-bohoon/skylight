import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createWinUsbLogicTransport } from '../host/logic-winusb-transport.js';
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
