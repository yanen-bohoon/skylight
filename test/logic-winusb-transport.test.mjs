import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createWinUsbApi,
  createWinUsbLogicTransport,
  enumerateLogicDevices,
} from '../host/logic-winusb-transport.js';
import { createHostServices } from '../app/services.mjs';
import { normalizeLogicDevice } from '../host/logic-sky-adapter.js';
import { createFakeProbeTransport, sampleDevice, fixtureBytes, SERIAL_A } from './logic-test-helpers.mjs';
import { createFakeWinUsbHarness } from './fixtures/logic-winusb-fake-harness.mjs';

const SOURCE = readFileSync(new URL('../host/logic-winusb-transport.js', import.meta.url), 'utf8');

test('WinUSB transport module is import-safe, uses in-process FFI only and is inert off-Windows', async () => {
  assert.equal(SOURCE.includes('child_process'), false);
  assert.equal(/powershell|cmd\.exe|execFile|\bspawn\(/i.test(SOURCE), false);
  assert.ok(SOURCE.includes("import('koffi')"), 'koffi is loaded lazily');
  assert.equal((await enumerateLogicDevices({ platform: 'linux' })).length, 0);
  assert.ok(SOURCE.includes('VID_1209&PID_0001') || SOURCE.includes('vid_1209'));
  assert.throws(() => createWinUsbApi({}), /koffi/);
  assert.throws(() => createWinUsbLogicTransport({}), /requires a normalized logic device/);
});

test('createWinUsbLogicTransport performs in-process bulk write/read, timeout and close lifecycle with injected native API', async () => {
  const normalized = normalizeLogicDevice(sampleDevice());
  assert.equal(normalized.ok, true);
  const harness = createFakeWinUsbHarness({
    pathExpected: normalized.device.path,
    readResults: [
      { ok: true, bytes: [1, 2, 3] },
      { ok: false, errno: 121 },
      { ok: true, bytes: [4, 5] },
    ],
  });
  const closedEvents = [];
  const errorEvents = [];
  const transport = createWinUsbLogicTransport({
    device: normalized.device,
    platform: 'win32',
    readBufferBytes: 512,
    workerFactory: harness.workerFactory,
  });
  transport.onClose((reason) => closedEvents.push(reason));
  transport.onError((error) => errorEvents.push(error));
  await transport.open();
  assert.equal(harness.slot('createFileCalls'), 1);
  assert.equal(harness.slot('createPathMatch'), 1);
  assert.equal(harness.slot('lastCreateFlags') & 0x40000000, 0);
  assert.equal(harness.slot('initCalls'), 1);
  assert.equal(harness.slot('policyInCalls'), 1);
  assert.equal(harness.slot('policyOutCalls'), 1);
  assert.equal(harness.slot('policyInType'), 3);
  assert.equal(harness.slot('policyOutType'), 3);
  assert.equal(harness.slot('policyValueLength'), 4);
  assert.ok(harness.slot('policyInTimeout') >= 1 && harness.slot('policyInTimeout') <= 0xfffffffe);
  assert.ok(harness.slot('policyOutTimeout') >= 1 && harness.slot('policyOutTimeout') <= 0xfffffffe);
  const frame = Uint8Array.from([0x53, 0x4b, 0x59, 0x31]);
  assert.equal(await transport.write(frame), 4);
  assert.deepEqual(harness.writeBytes(4), [...frame]);
  assert.equal(harness.slot('lastWriteLen'), 4);
  assert.equal(harness.slot('lastWritePipe'), 0x06);
  assert.equal(harness.slot('lastWriteOverlappedNull'), 1);
  assert.deepEqual([...(await transport.read({ timeoutMs: 25 }))], [1, 2, 3]);
  assert.equal(harness.slot('lastReadPipe'), 0x86);
  assert.equal(harness.slot('lastReadOverlappedNull'), 1);
  const timedOut = await transport.read({ timeoutMs: 40 });
  assert.equal(timedOut.length, 0);
  assert.equal(harness.slot('policyInTimeout'), 40);
  assert.equal(harness.slot('policyInCalls'), 2);
  assert.equal(errorEvents.length, 0, 'read timeout is not an error event');
  assert.deepEqual([...(await transport.read({ timeoutMs: 10 }))], [4, 5]);
  assert.equal(harness.slot('policyInTimeout'), 10);
  assert.equal(harness.slot('policyInCalls'), 3);
  await transport.close();
  await transport.close();
  assert.deepEqual(closedEvents, ['closed']);
  assert.equal(harness.slot('freeCalls'), 1);
  assert.equal(harness.slot('closeHandleCalls'), 1);
  await assert.rejects(() => transport.write(frame), /not open/);
  await assert.rejects(() => transport.read(), /not open/);
});

test('createHostServices keeps logic off by default and wires enabled service only with injected fakes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'skylight-logic-services-'));
  try {
    const disabled = createHostServices({
      env: {},
      dataDir: join(root, 'data-off'),
      logsDir: join(root, 'logs-off'),
      warn: () => {},
    });
    try {
      assert.equal(disabled.logic, null);
      assert.equal(disabled.logicMcpEnabled, false);
    } finally {
      await disabled.dispose();
    }
    const fake = createFakeProbeTransport();
    let enumerated = 0;
    const enabled = createHostServices({
      env: { SKYLIGHT_LOGIC_MCP: '1' },
      dataDir: join(root, 'data-on'),
      logsDir: join(root, 'logs-on'),
      warn: () => {},
      logicEnumerateDevices: async () => { enumerated += 1; return [sampleDevice()]; },
      logicTransportFactory: async () => fake.transport,
      logicSessionOptions: { readPollMs: 2 },
    });
    try {
      assert.equal(enabled.logicMcpEnabled, true);
      assert.equal(typeof enabled.logic?.command, 'function');
      assert.equal(enumerated, 0, 'service construction does not touch devices');
      assert.equal(enabled.unavailable.length, 0);
    } finally {
      await enabled.dispose();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
