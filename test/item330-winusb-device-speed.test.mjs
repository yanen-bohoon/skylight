import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CMSIS_DAP_V2_PROBE_PROFILE } from '../host/probe-registry.js';
import {
  bindCmsisDapV2Candidates,
  createCmsisDapV2Provider,
} from '../host/probe-cmsis-dap-v2.js';
import {
  WINUSB_DEVICE_SPEED_INFORMATION_TYPE,
  WINUSB_DEVICE_SPEED_MAX,
  WINUSB_DEVICE_SPEED_MIN,
  WINDOWS_CMSIS_ENUMERATION_SCRIPT,
  decodeWinUsbDeviceSpeed,
} from '../host/cmsis-dap-winusb-reader.js';

const GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const INSTANCE = '7&1b84eadd&0&0000';
const SERIAL = 'SN-CMSIS-0001';

test('item 330 WinUSB DEVICE_SPEED 原生契约：1 字节 UCHAR 缓冲、校验、finally 释放与结构化诊断', () => {
  const script = WINDOWS_CMSIS_ENUMERATION_SCRIPT;
  assert.equal(WINUSB_DEVICE_SPEED_INFORMATION_TYPE, 1);
  assert.equal(WINUSB_DEVICE_SPEED_MIN, 1);
  assert.equal(WINUSB_DEVICE_SPEED_MAX, 3);

  // 官方 DEVICE_SPEED 返回 1 字节 UCHAR；不得再用 4 字节缓冲 + ReadInt32 读取未初始化高字节。
  assert.equal(script.includes('Marshal.ReadInt32'), false);
  assert.equal(script.includes('AllocHGlobal(4)'), false);
  assert.equal(/Marshal\.ReadByte\(speedBuf,/.test(script), false);
  assert.match(script, /byte speed = 0;/);
  assert.match(script, /uint speedLen = 1;/);
  assert.match(script, /IntPtr speedBuf = Marshal\.AllocHGlobal\(1\);/);
  assert.match(script, /Marshal\.WriteByte\(speedBuf, 0, 0\);/);
  assert.match(script, /bool speedOk = false;/);
  assert.match(script, /speedOk = WinUsb_QueryDeviceInformation\(winUsbHandle, 1, ref speedLen, speedBuf\);/);
  assert.match(script, /if \(speedOk && speedLen == 1\) \{\n\s+speedValue = Marshal\.ReadByte\(speedBuf\);/);
  assert.match(script, /finally \{\n\s+Marshal\.FreeHGlobal\(speedBuf\);\n\s+\}/);
  assert.match(script, /if \(!speedOk \|\| speedLen != 1 \|\| speedValue < 1 \|\| speedValue > 3\)/);
  assert.match(script, /device-speed-query-failed/);
  assert.match(script, /device-speed-length-invalid/);
  assert.match(script, /device-speed-value-invalid/);
  assert.match(script, /\\"diagnostics\\":\{\\"speedOk\\":/);
  assert.match(script, /\\"speedLen\\":/);
  assert.match(script, /\\"speedValue\\":/);
  // PowerShell 条目必须把脚本返回的结构化错误/诊断继续输出，不能静默丢成默认 speed=0。
  assert.match(script, /\$entry\['error'\] = \[string\]\$q\.error/);
  assert.match(script, /\$entry\['diagnostics'\] = \$q\.diagnostics/);
});

test('item 330 speed 1/2/3 通过原生契约，且未初始化高字节不写入 speed', () => {
  for (const value of [1, 2, 3]) {
    const result = decodeWinUsbDeviceSpeed({
      speedOk: true,
      speedLen: 1,
      // 首字节为真实速度；高字节故意填垃圾，验证只读取 1 字节 UCHAR。
      speedBuffer: Uint8Array.from([value, 0xde, 0xad, 0xbe]),
    });
    assert.equal(result.ok, true, `speed=${value}`);
    assert.equal(result.error, null, `speed=${value}`);
    assert.equal(result.speed, value, `speed=${value}`);
    assert.notEqual(result.speed, (0xbeadde00 | value) >>> 0, `speed=${value}`);
    assert.deepEqual(result.diagnostics, { speedOk: true, speedLen: 1, speedValue: value });
  }
});

test('item 330 speedOk false fail-closed 并保留结构化诊断', () => {
  const result = decodeWinUsbDeviceSpeed({
    speedOk: false,
    speedLen: 1,
    speedBuffer: Uint8Array.from([3, 0, 0, 0]),
  });
  assert.equal(result.ok, false);
  assert.equal(result.speed, null);
  assert.equal(result.error, 'device-speed-query-failed');
  assert.deepEqual(result.diagnostics, { speedOk: false, speedLen: 1, speedValue: null });
});

test('item 330 speedLen 0/2/4 fail-closed，不读取缓冲内容', () => {
  for (const speedLen of [0, 2, 4]) {
    const result = decodeWinUsbDeviceSpeed({
      speedOk: true,
      speedLen,
      speedBuffer: Uint8Array.from([3, 0xde, 0xad, 0xbe]),
    });
    assert.equal(result.ok, false, `speedLen=${speedLen}`);
    assert.equal(result.speed, null, `speedLen=${speedLen}`);
    assert.equal(result.error, 'device-speed-length-invalid', `speedLen=${speedLen}`);
    assert.deepEqual(result.diagnostics, { speedOk: true, speedLen, speedValue: null });
  }
});

test('item 330 非法速度值（0/4/255）fail-closed 并保留原始值诊断', () => {
  for (const value of [0, 4, 255]) {
    const result = decodeWinUsbDeviceSpeed({
      speedOk: true,
      speedLen: 1,
      speedBuffer: Uint8Array.from([value]),
    });
    assert.equal(result.ok, false, `value=${value}`);
    assert.equal(result.speed, null, `value=${value}`);
    assert.equal(result.error, 'device-speed-value-invalid', `value=${value}`);
    assert.deepEqual(result.diagnostics, { speedOk: true, speedLen: 1, speedValue: value });
  }
});

test('item 330 speed=3 高速通过生产 provider 校验且不改动生产 profile 值', () => {
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.requiredUsbFacts, { speed: 3, maxPacketSize: 512 });
  const decoded = decodeWinUsbDeviceSpeed({
    speedOk: true,
    speedLen: 1,
    speedBuffer: Uint8Array.from([3, 0xde, 0xad, 0xbe]),
  });
  assert.equal(decoded.ok, true);
  assert.equal(decoded.speed, 3);

  const provider = createCmsisDapV2Provider({
    readDevices: () => [{
      path: `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`,
      serialNumber: SERIAL,
      serialSource: 'usb-device-descriptor',
      serialStable: true,
      speed: decoded.speed,
      maxPacketSize: 512,
    }],
  });
  const bound = bindCmsisDapV2Candidates(provider.listDevices());
  assert.equal(bound.ok, true);
  assert.deepEqual(bound.errors, []);
  assert.equal(bound.probes.length, 1);
  assert.equal(bound.probes[0].probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.equal(bound.probes[0].transport, 'winusb');
});
