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
  const writes = [];
  const reads = [Uint8Array.from([1, 2, 3]), null, Uint8Array.from([4, 5])];
  let policyValue = null;
  let errno = 0;
  const api = {
    CreateFileW(path, access, share, sec, disposal, flags, template) {
      assert.equal(path, normalized.device.path);
      assert.equal(flags & 0x40000000, 0);
      return { handle: 1 };
    },
    CloseHandle(handle) { assert.equal(handle.handle, 1); },
    GetLastError() { return errno; },
    WinUsb_Initialize(handle, out) { assert.equal(handle.handle, 1); out[0] = { winusb: 2 }; return true; },
    WinUsb_Free(handle) { assert.equal(handle.winusb, 2); return true; },
    WinUsb_SetPipePolicy(handle, pipe, type, length, policy) {
      assert.equal(handle.winusb, 2);
      assert.equal(pipe, 0x86);
      assert.equal(type, 3);
      assert.equal(length, 4);
      policyValue = policy.readUInt32LE(0);
      return true;
    },
    WinUsb_WritePipe(handle, pipe, buffer, length, transferred, overlapped) {
      assert.equal(pipe, 0x06);
      assert.equal(overlapped, null);
      writes.push(Buffer.from(buffer).subarray(0, length));
      transferred[0] = length;
      return true;
    },
    WinUsb_ReadPipe(handle, pipe, buffer, length, transferred, overlapped) {
      assert.equal(pipe, 0x86);
      assert.equal(overlapped, null);
      const next = reads.shift();
      if (next === null) {
        errno = 121; // ERROR_SEM_TIMEOUT
        return false;
      }
      buffer.set(next, 0);
      transferred[0] = next.length;
      errno = 0;
      return true;
    },
  };
  const closedEvents = [];
  const errorEvents = [];
  const transport = createWinUsbLogicTransport({ device: normalized.device, api, platform: 'win32', readBufferBytes: 512 });
  transport.onClose((reason) => closedEvents.push(reason));
  transport.onError((error) => errorEvents.push(error));
  await transport.open();
  const frame = Uint8Array.from([0x53, 0x4b, 0x59, 0x31]);
  assert.equal(await transport.write(frame), 4);
  assert.deepEqual([...writes[0]], [...frame]);
  assert.deepEqual([...(await transport.read({ timeoutMs: 25 }))], [1, 2, 3]);
  assert.equal(policyValue, 25);
  const timedOut = await transport.read({ timeoutMs: 40 });
  assert.equal(timedOut.length, 0);
  assert.equal(policyValue, 40);
  assert.equal(errorEvents.length, 0, 'read timeout is not an error event');
  assert.deepEqual([...(await transport.read({ timeoutMs: 10 }))], [4, 5]);
  reads.unshift(null);
  errno = 121;
  await transport.close();
  await transport.close();
  assert.deepEqual(closedEvents, ['closed']);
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
