import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  normalizeLogicDevice,
  normalizeSerialNumber,
  resolveLogicDevice,
  sideEffectsForWidth,
  SKY_ADAPTER,
} from '../host/logic-sky-adapter.js';
import {
  LA_STATE,
  LOGIC_ERROR_CODES,
  SKYLIGHT_DEVICE,
} from '../host/logic-contract.js';
import {
  IF0_PATH_A,
  IF5_PATH_A,
  sampleDevice,
  sampleDeviceB,
  SERIAL_A,
  SERIAL_B,
} from './logic-test-helpers.mjs';

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, 'fixtures/logic/skylight-probe-sanitized.json'), 'utf8'));

test('strict device normalization accepts the sanitized SkylightProbe_U5 IF5 observation', () => {
  assert.equal(SKYLIGHT_DEVICE.interfaceGuid, '56ebf96a-6d25-4d98-9f08-b55f47d5ae1c');
  assert.equal(SKYLIGHT_DEVICE.vendorId, '1209');
  assert.equal(SKYLIGHT_DEVICE.productId, '0001');
  assert.equal(SKYLIGHT_DEVICE.interfaceNumber, 5);
  assert.equal(SKYLIGHT_DEVICE.interfaceClass, 0xff);
  assert.equal(SKYLIGHT_DEVICE.outEndpoint, 0x06);
  assert.equal(SKYLIGHT_DEVICE.inEndpoint, 0x86);
  assert.equal(SKYLIGHT_DEVICE.maxPacketSize, 512);
  assert.equal(normalizeSerialNumber(SERIAL_A), SERIAL_A);
  assert.equal(normalizeSerialNumber('0123456789abcdef01234567'), SERIAL_A);
  assert.equal(normalizeSerialNumber('0123456789abcdef0123456'), null);
  assert.equal(normalizeSerialNumber('0123456789ABCDEF0123456G'), null);
  assert.equal(normalizeSerialNumber(null), null);

  const normalized = normalizeLogicDevice(fixture.device);
  assert.equal(normalized.ok, true, JSON.stringify(normalized));
  const device = normalized.device;
  assert.equal(device.deviceRef, `skylight-probe:${SERIAL_A}`);
  assert.equal(device.stableId, device.deviceRef);
  assert.equal(device.profile, 'SkylightProbe_U5');
  assert.equal(device.serialNumber, SERIAL_A);
  assert.equal(device.vendorId, '1209');
  assert.equal(device.productId, '0001');
  assert.equal(device.interfaceNumber, 5);
  assert.equal(device.interfaceClass, 255);
  assert.equal(device.path, IF5_PATH_A);
  assert.equal(device.if5Path, IF5_PATH_A);
  assert.equal(device.if0Path, IF0_PATH_A);
  assert.equal(device.endpoints.length, 2);
  assert.deepEqual(device.endpoints.map((e) => [e.address, e.type, e.maxPacketSize]), [[0x06, 'bulk', 512], [0x86, 'bulk', 512]]);
});

test('device normalization is fail-closed on VID/PID, interface, class, endpoints, serial and path/GUID', () => {
  const badCases = [
    [{ vendorId: '1208' }, 'vid-pid-mismatch'],
    [{ productId: '0002' }, 'vid-pid-mismatch'],
    [{ interfaceNumber: 0 }, 'interface-number-mismatch'],
    [{ interfaceClass: 0xff === 255 ? 0x03 : 3 }, 'interface-class-mismatch'],
    [{ interfaceSubClass: 1 }, 'interface-subclass-mismatch'],
    [{ endpoints: [{ address: 0x06, type: 'bulk', maxPacketSize: 512 }] }, 'endpoint-mismatch'],
    [{ endpoints: [{ address: 0x06, type: 'bulk', maxPacketSize: 512 }, { address: 0x86, type: 'interrupt', maxPacketSize: 512 }] }, 'endpoint-mismatch'],
    [{ endpoints: [{ address: 0x06, type: 'bulk', maxPacketSize: 64 }, { address: 0x86, type: 'bulk', maxPacketSize: 512 }] }, 'endpoint-mismatch'],
    [{ endpoints: [{ address: 0x06, type: 'bulk', maxPacketSize: 512 }, { address: 0x85, type: 'bulk', maxPacketSize: 512 }] }, 'endpoint-mismatch'],
    [{ endpoints: [{ address: 0x06, type: 'bulk', maxPacketSize: 512 }, { address: 0x86, type: 'bulk', maxPacketSize: 512 }, { address: 0x87, type: 'bulk', maxPacketSize: 512 }] }, 'endpoint-mismatch'],
    [{ serialNumber: null }, 'serial-invalid'],
    [{ serialNumber: 'short' }, 'serial-invalid'],
    [{ serialNumber: '0123456789ABCDEF0123456Z' }, 'serial-invalid'],
    [{ interfacePath: null }, 'path-missing'],
    [{ interfacePath: '\\\\?\\usb#vid_1209&pid_0001#0123456789abcdef01234567#{56ebf96a-6d25-4d98-9f08-b55f47d5ae1c}' }, 'winusb-interface-required'],
    [{ interfacePath: IF5_PATH_A.replace('mi_05', 'mi_06') }, 'winusb-interface-not-allowed'],
    [{ interfaceGuid: '00000000-0000-0000-0000-000000000000' }, 'interface-guid-mismatch'],
  ];
  for (const [patch, reason] of badCases) {
    const result = normalizeLogicDevice({ ...sampleDevice(), ...patch });
    assert.equal(result.ok, false, `${reason}: ${JSON.stringify(patch)}`);
    assert.equal(result.reason, reason, `${JSON.stringify(patch)} -> ${result.reason}`);
  }
  assert.equal(normalizeLogicDevice(null).ok, false);
});

test('resolveLogicDevice never picks first: missing serial and multi-hit fail closed, selector must be exact', () => {
  const noSerial = { ...sampleDevice(), serialNumber: null };
  assert.equal(resolveLogicDevice([sampleDevice()]).ok, true);
  const empty = resolveLogicDevice([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
  const invalidOnly = resolveLogicDevice([noSerial]);
  assert.equal(invalidOnly.ok, false);
  assert.equal(invalidOnly.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
  assert.equal(invalidOnly.error.details.reason, 'serial-invalid');
  const mixedInvalid = resolveLogicDevice([sampleDevice(), noSerial]);
  assert.equal(mixedInvalid.ok, false, 'invalid observation without selector is fail-closed');
  const multi = resolveLogicDevice([sampleDevice(), sampleDeviceB()]);
  assert.equal(multi.ok, false);
  assert.equal(multi.error.code, LOGIC_ERROR_CODES.DEVICE_AMBIGUOUS);
  assert.equal(multi.error.details.count, 2);
  const bySerial = resolveLogicDevice([sampleDevice(), sampleDeviceB()], { serialNumber: SERIAL_B });
  assert.equal(bySerial.ok, true);
  assert.equal(bySerial.device.serialNumber, SERIAL_B);
  const byRef = resolveLogicDevice([sampleDevice(), sampleDeviceB()], { deviceRef: `skylight-probe:${SERIAL_B}` });
  assert.equal(byRef.ok, true);
  assert.equal(byRef.device.deviceRef, `skylight-probe:${SERIAL_B}`);
  const missing = resolveLogicDevice([sampleDevice(), sampleDeviceB()], { serialNumber: 'FFFFFFFFFFFFFFFFFFFFFFFF' });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, LOGIC_ERROR_CODES.DEVICE_UNKNOWN);
  assert.equal(resolveLogicDevice([sampleDevice(), sampleDeviceB()], { path: IF5_PATH_A }).ok, true);
  assert.equal(SKY_ADAPTER.matchesDevice(sampleDevice()), true);
  assert.equal(SKY_ADAPTER.matchesDevice(noSerial), false);
});

test('16-bit side effects record target reset and COM23 disable; 8-bit has none', () => {
  const effects16 = sideEffectsForWidth(16);
  assert.equal(effects16.targetReset, true);
  assert.equal(effects16.com23Disabled, true);
  assert.equal(effects16.usart2Disabled, true);
  assert.equal(effects16.pb2TargetResetPullLow, true);
  assert.equal(effects16.com23Path, 'COM23');
  assert.match(effects16.note, /COM23/);
  assert.match(effects16.note, /nRESET/);
  assert.equal(effects16.width, 16);
  const effects8 = sideEffectsForWidth(8);
  assert.equal(effects8.targetReset, false);
  assert.equal(effects8.com23Disabled, false);
  assert.equal(effects8.usart2Disabled, false);
  assert.equal(effects8.com23Path, null);
  assert.equal(SKY_ADAPTER.sideEffects(16).targetReset, true);
});

test('readBurstPlan enforces state gate, 16-bit alignment, firmware bounds and exposes truncation', () => {
  const adapter = SKY_ADAPTER;
  for (const state of [LA_STATE.IDLE, LA_STATE.BURST_RUNNING, LA_STATE.STREAMING, LA_STATE.ERROR]) {
    const denied = adapter.readBurstPlan({ offset: 0, len: 4, width: 8, state, capturedBytes: 16 });
    assert.equal(denied.ok, false);
    assert.equal(denied.error.details.reason, 'read-state-not-allowed');
  }
  for (const state of [LA_STATE.BURST_DONE, LA_STATE.STREAM_STOPPED]) {
    assert.equal(adapter.readBurstPlan({ offset: 0, len: 4, width: 8, state, capturedBytes: 16 }).ok, true);
  }
  const unaligned = adapter.readBurstPlan({ offset: 1, len: 4, width: 16, state: LA_STATE.BURST_DONE, capturedBytes: 16 });
  assert.equal(unaligned.ok, false);
  assert.equal(unaligned.error.details.reason, 'unaligned-16bit');
  const empty = adapter.readBurstPlan({ offset: 0, len: 0, width: 8, state: LA_STATE.BURST_DONE, capturedBytes: 16 });
  assert.equal(empty.ok, false);
  assert.equal(empty.error.details.reason, 'len-zero');
  const past = adapter.readBurstPlan({ offset: 16, len: 4, width: 8, state: LA_STATE.BURST_DONE, capturedBytes: 16 });
  assert.equal(past.ok, false);
  assert.equal(past.error.details.reason, 'offset-past-captured');
  const truncated = adapter.readBurstPlan({ offset: 8, len: 16, width: 8, state: LA_STATE.BURST_DONE, capturedBytes: 16 });
  assert.equal(truncated.ok, true);
  assert.equal(truncated.available, 8);
  assert.equal(truncated.expectedTotal, 8);
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.truncatedBytes, 8);
  const full = adapter.readBurstPlan({ offset: 0, len: 16, width: 16, state: LA_STATE.BURST_DONE, capturedBytes: 16 });
  assert.equal(full.truncated, false);
});
