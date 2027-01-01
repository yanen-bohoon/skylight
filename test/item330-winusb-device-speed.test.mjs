import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CMSIS_DAP_V2_PROBE_PROFILE } from '../host/probe-registry.js';
import {
  bindCmsisDapV2Candidates,
  createCmsisDapV2Provider,
} from '../host/probe-cmsis-dap-v2.js';
import {
  CMSIS_DAP_V2_READER_ERRORS,
  CMSIS_DAP_V2_READER_SPEED_ERRORS,
  WINUSB_DEVICE_SPEED_INFORMATION_TYPE,
  WINUSB_DEVICE_SPEED_MAX,
  WINUSB_DEVICE_SPEED_MIN,
  WINDOWS_CMSIS_ENUMERATION_SCRIPT,
  decodeWinUsbDeviceSpeed,
  normalizeCmsisDapV2ReaderDiagnostics,
  readWindowsCmsisDapV2Devices,
} from '../host/cmsis-dap-winusb-reader.js';

const GUID = 'a5dcbf10-6530-11d2-901f-00c04fb951ed';
const INSTANCE = '7&1b84eadd&0&0000';
const SERIAL = 'SN-CMSIS-0001';
const WINUSB_PATH = `\\\\?\\usb#vid_1209&pid_0001&mi_00#${INSTANCE}#{${GUID}}`;

function powerShellObservation(overrides = {}) {
  return {
    path: WINUSB_PATH,
    vid: '1209',
    pid: '0001',
    mi: '00',
    serial: SERIAL,
    serialSource: 'usb-device-descriptor',
    serialStable: true,
    speed: 3,
    maxPacketSize: 512,
    ...overrides,
  };
}

function fakeRunnerFor(observations) {
  let calls = 0;
  return {
    run: async (command, args, options) => {
      calls += 1;
      assert.match(String(command), /powershell/i);
      assert.equal(args.includes('-EncodedCommand'), true);
      assert.equal(typeof options.env.SKYLIGHT_CMSIS_FILTER, 'string');
      return { stdout: JSON.stringify(observations), stderr: '' };
    },
    get calls() { return calls; },
  };
}

async function readViaProduction(observations) {
  const runner = fakeRunnerFor(observations);
  const devices = await readWindowsCmsisDapV2Devices({ run: runner.run, timeoutMs: 1000 });
  assert.equal(runner.calls, 1);
  return devices;
}

async function bindViaProduction(observations) {
  const runner = fakeRunnerFor(observations);
  const provider = createCmsisDapV2Provider({
    readDevices: () => readWindowsCmsisDapV2Devices({ run: runner.run, timeoutMs: 1000 }),
  });
  const sealed = await provider.listDevices();
  const bound = bindCmsisDapV2Candidates(sealed);
  assert.equal(runner.calls, 1);
  return bound;
}

function countMatches(text, pattern) {
  assert.equal(pattern.global, true, 'countMatches requires a global regexp');
  return [...text.matchAll(pattern)].length;
}

function extractSpeedBlock(script) {
  const start = script.indexOf('byte speed = 0;');
  const endMarker = 'speed = (byte)speedValue;';
  const end = script.indexOf(endMarker, start);
  assert.notEqual(start, -1, '脚本缺少 speed 声明');
  assert.notEqual(end, -1, '脚本缺少 speed 赋值');
  return script.slice(start, end + endMarker.length);
}

test('item 330 WinUSB DEVICE_SPEED 原生契约：1 字节 UCHAR 缓冲、校验、finally 释放与结构化诊断', () => {
  const script = WINDOWS_CMSIS_ENUMERATION_SCRIPT;
  const block = extractSpeedBlock(script);
  assert.equal(WINUSB_DEVICE_SPEED_INFORMATION_TYPE, 1);
  assert.equal(WINUSB_DEVICE_SPEED_MIN, 1);
  assert.equal(WINUSB_DEVICE_SPEED_MAX, 3);

  // 官方 DEVICE_SPEED 返回 1 字节 UCHAR；不得再用 4 字节缓冲 + ReadInt32 读取未初始化高字节。
  assert.equal(script.includes('Marshal.ReadInt32'), false);
  assert.equal(script.includes('AllocHGlobal(4)'), false);
  assert.equal(countMatches(block, /Marshal\.AllocHGlobal\(\s*1\s*\)/g), 1);
  assert.equal(countMatches(block, /Marshal\.WriteByte\(\s*speedBuf\s*,\s*0\s*,\s*0\s*\)/g), 1);
  assert.equal(countMatches(block, /Marshal\.ReadByte\(\s*speedBuf(?:\s*,\s*0)?\s*\)/g), 1);
  assert.equal(/Marshal\.ReadByte\(\s*speedBuf\s*,\s*(?!0\s*\))/.test(block), false, '只能读取偏移 0 的首字节');

  // 缓冲释放护栏：全脚本仅一次释放，且必须位于 finally 内、finally 后不得再次释放。
  assert.equal(countMatches(script, /Marshal\.FreeHGlobal\(\s*speedBuf\s*\)/g), 1,
    'speedBuf 必须且只能释放一次');
  assert.equal(countMatches(block, /Marshal\.FreeHGlobal\(\s*speedBuf\s*\)/g), 1);
  const finallyMatch = /finally\s*\{\s*Marshal\.FreeHGlobal\(\s*speedBuf\s*\)\s*;\s*\}/.exec(block);
  assert.notEqual(finallyMatch, null, 'speedBuf 释放必须位于 finally 块内');
  const afterFinally = block.slice(finallyMatch.index + finallyMatch[0].length);
  assert.equal(afterFinally.includes('FreeHGlobal'), false, 'finally 之后不得再次释放 speedBuf');

  // 结构与顺序（空白容忍，避免绑定精确排版）：先查询/校验/读首字节，再释放，再判失败，最后写 speed。
  assert.match(block, /\bbyte\s+speed\s*=\s*0\s*;/);
  assert.match(block, /\buint\s+speedLen\s*=\s*1\s*;/);
  assert.match(block, /\bbool\s+speedOk\s*=\s*false\s*;/);
  assert.match(block, /\bint\s+speedValue\s*=\s*-1\s*;/);
  assert.match(block, /\bspeedOk\s*=\s*WinUsb_QueryDeviceInformation\(\s*winUsbHandle\s*,\s*1\s*,\s*ref\s+speedLen\s*,\s*speedBuf\s*\)\s*;/);
  assert.match(block, /try\s*\{\s*Marshal\.WriteByte\(\s*speedBuf\s*,\s*0\s*,\s*0\s*\)\s*;\s*speedOk\s*=\s*WinUsb_QueryDeviceInformation\(\s*winUsbHandle\s*,\s*1\s*,\s*ref\s+speedLen\s*,\s*speedBuf\s*\)\s*;\s*if\s*\(\s*speedOk\s*&&\s*speedLen\s*==\s*1\s*\)\s*\{\s*speedValue\s*=\s*Marshal\.ReadByte\(\s*speedBuf(?:\s*,\s*0)?\s*\)\s*;\s*\}\s*\}\s*finally\s*\{\s*Marshal\.FreeHGlobal\(\s*speedBuf\s*\)\s*;\s*\}/);
  assert.match(block, /if\s*\(\s*!\s*speedOk\s*\|\|\s*speedLen\s*!=\s*1\s*\|\|\s*speedValue\s*<\s*1\s*\|\|\s*speedValue\s*>\s*3\s*\)\s*\{/);
  // 错误原因必须与条件一一对应，交换映射即失败。
  assert.match(block, /!\s*speedOk\s*\?\s*"device-speed-query-failed"\s*:\s*\(\s*speedLen\s*!=\s*1\s*\?\s*"device-speed-length-invalid"\s*:\s*"device-speed-value-invalid"\s*\)/);
  assert.equal(block.includes('device-speed-buffer-invalid'), false, 'C# 固定分配 1 字节，不得出现 JS 专用 buffer-invalid 分支');
  assert.ok(block.indexOf('device-speed-query-failed') < block.indexOf('speed = (byte)speedValue;'));
  assert.ok(block.indexOf('Marshal.FreeHGlobal') < block.indexOf('device-speed-query-failed'));

  assert.match(block, /speed\s*=\s*\(byte\)\s*speedValue\s*;/);
  assert.equal(countMatches(block, /\bspeed\s*=\s*\(byte\)\s*speedValue\s*;/g), 1);
  assert.equal(block.includes('\\"diagnostics\\":{\\"speedOk\\":'), true);
  assert.equal(block.includes('\\"speedLen\\":'), true);
  assert.equal(block.includes('\\"speedValue\\":'), true);

  // PowerShell 条目必须保留结构化 error/diagnostics，且失败条目不再伪装 USB 序列号来源。
  assert.match(script, /\$entry\['error'\]\s*=\s*\[string\]\$q\.error/);
  assert.match(script, /\$entry\['diagnostics'\]\s*=\s*\$q\.diagnostics/);
  assert.match(script, /serialSource\s*=\s*if\s*\(\s*\$q\.ok\s*-eq\s*\$true\s*\)\s*\{\s*"usb-device-descriptor"\s*\}\s*else\s*\{\s*\$null\s*\}/);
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

test('item 330 decodeWinUsbDeviceSpeed 缺失/空/非法缓冲 fail-closed', () => {
  const invalidBuffers = [
    null,
    undefined,
    [],
    new Uint8Array(0),
    { length: 0 },
    '3',
    3,
    {},
    new DataView(new ArrayBuffer(1)),
    [999],
    [-1],
    [3.5],
  ];
  for (const speedBuffer of invalidBuffers) {
    const result = decodeWinUsbDeviceSpeed({ speedOk: true, speedLen: 1, speedBuffer });
    assert.equal(result.ok, false, JSON.stringify(speedBuffer));
    assert.equal(result.speed, null, JSON.stringify(speedBuffer));
    assert.equal(result.error, 'device-speed-buffer-invalid', JSON.stringify(speedBuffer));
    assert.deepEqual(result.diagnostics, { speedOk: true, speedLen: 1, speedValue: null }, JSON.stringify(speedBuffer));
  }
  assert.equal(decodeWinUsbDeviceSpeed({ speedOk: true, speedLen: 1, speedBuffer: [3] }).speed, 3);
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

test('item 330 生产读取器 normalizeObservation：保留 speed 1/2/3 原值，不强制改写，非法值 fail-closed', async () => {
  for (const speed of [1, 2, 3]) {
    const observations = await readViaProduction([powerShellObservation({ speed })]);
    assert.equal(observations.length, 1);
    assert.equal(observations[0].speed, speed, `speed=${speed}`);
    assert.equal(observations[0].serial, SERIAL);
    assert.equal(observations[0].serialStable, true);
    assert.equal(observations[0].error, undefined);
    assert.equal(observations[0].diagnostics, undefined);
  }
  const invalids = await readViaProduction([
    powerShellObservation({ speed: 4 }),
    powerShellObservation({ speed: 0 }),
    powerShellObservation({ speed: '3' }),
    powerShellObservation({ speed: undefined }),
  ]);
  for (const observation of invalids) {
    assert.equal(observation.speed, null);
  }
});

test('item 330 生产读取器仅保留白名单 error/diagnostics，并丢弃额外/非法字段', async () => {
  const failure = powerShellObservation({
    serial: '',
    serialSource: null,
    serialStable: false,
    speed: 0,
    maxPacketSize: 0,
    error: 'device-speed-length-invalid',
    diagnostics: {
      speedOk: true,
      speedLen: 4,
      speedValue: null,
      injected: 'drop-me',
      extra: 1,
    },
  });
  const [observation] = await readViaProduction([failure]);
  assert.equal(observation.error, 'device-speed-length-invalid');
  assert.deepEqual(observation.diagnostics, { speedOk: true, speedLen: 4, speedValue: null });
  assert.equal(observation.speed, 0, '失败条目保留原 speed 形状，由 error 驱动 fail-closed');

  const [unknown] = await readViaProduction([powerShellObservation({
    error: 'unexpected-error',
    diagnostics: { speedOk: 'not-bool', speedLen: -1, speedValue: 999 },
  })]);
  assert.equal(unknown.error, 'query-failed', '未知 reader error 必须走白名单 fail-closed');
  assert.equal(unknown.diagnostics, undefined);

  assert.deepEqual(
    normalizeCmsisDapV2ReaderDiagnostics({ speedOk: false, speedLen: 1, speedValue: null, extra: 'drop' }),
    { speedOk: false, speedLen: 1, speedValue: null },
  );
  for (const bad of [null, [], { speedOk: 'true' }, { speedLen: -1 }, { speedValue: 256 }, { speedValue: 1.5 }]) {
    assert.equal(normalizeCmsisDapV2ReaderDiagnostics(bad), null, JSON.stringify(bad));
  }
  assert.equal(CMSIS_DAP_V2_READER_ERRORS.includes('device-speed-query-failed'), true);
  assert.equal(CMSIS_DAP_V2_READER_SPEED_ERRORS.includes('device-speed-query-failed'), true);
});

test('item 330 speed=3 高速通过生产 provider 校验且不改动生产 profile 值', async () => {
  assert.deepEqual(CMSIS_DAP_V2_PROBE_PROFILE.requiredUsbFacts, { speed: 3, maxPacketSize: 512 });
  const accepted = await bindViaProduction([powerShellObservation({ speed: 3 })]);
  assert.equal(accepted.ok, true);
  assert.deepEqual(accepted.errors, []);
  assert.equal(accepted.probes.length, 1);
  assert.equal(accepted.probes[0].probeRef, `winusb:1209:0001:${SERIAL}`);
  assert.equal(accepted.probes[0].transport, 'winusb');

  const mismatch = await bindViaProduction([powerShellObservation({ speed: 2 })]);
  assert.deepEqual(mismatch.probes, []);
  assert.equal(mismatch.errors.length, 1);
  assert.equal(mismatch.errors[0].code, 'probe/hardware-facts-mismatch');
  assert.equal(mismatch.errors[0].reason, 'usb-speed-mismatch');
  assert.equal(mismatch.errors[0].details.provided, 2);
});

test('item 330 生产读取器→provider 反例：DEVICE_SPEED 失败按真实原因分类，不误报 serial-unstable', async () => {
  const failureCases = [
    {
      label: 'speedOk=false',
      error: 'device-speed-query-failed',
      diagnostics: { speedOk: false, speedLen: 1, speedValue: null },
    },
    {
      label: 'speedLen=0',
      error: 'device-speed-length-invalid',
      diagnostics: { speedOk: true, speedLen: 0, speedValue: null },
    },
    {
      label: 'speedLen=2',
      error: 'device-speed-length-invalid',
      diagnostics: { speedOk: true, speedLen: 2, speedValue: null },
    },
    {
      label: 'speedLen=4',
      error: 'device-speed-length-invalid',
      diagnostics: { speedOk: true, speedLen: 4, speedValue: null },
    },
    {
      label: 'value-invalid',
      error: 'device-speed-value-invalid',
      diagnostics: { speedOk: true, speedLen: 1, speedValue: 4 },
    },
  ];
  for (const item of failureCases) {
    // 使用与当前 PowerShell 相同形状的旧失败条目：serialSource 仍伪报 usb-device-descriptor、
    // serialStable=false；provider 必须先识别 reader error/diagnostics，而不是落入 serial-unstable。
    const bound = await bindViaProduction([powerShellObservation({
      serial: '',
      serialSource: 'usb-device-descriptor',
      serialStable: false,
      speed: 0,
      maxPacketSize: 0,
      error: item.error,
      diagnostics: item.diagnostics,
    })]);
    assert.deepEqual(bound.probes, [], item.label);
    assert.equal(bound.errors.length, 1, item.label);
    const error = bound.errors[0];
    assert.notEqual(error.reason, 'serial-unstable', item.label);
    assert.equal(error.code, 'probe/hardware-facts-mismatch', item.label);
    assert.equal(error.reason, item.error, item.label);
    assert.equal(error.details.reason, item.error, item.label);
    assert.equal(error.details.readerError, item.error, item.label);
    assert.equal(error.details.error, item.error, item.label);
    assert.equal(error.details.speedOk, item.diagnostics.speedOk, item.label);
    assert.equal(error.details.speedLen, item.diagnostics.speedLen, item.label);
    assert.equal(error.details.speedValue, item.diagnostics.speedValue, item.label);
    assert.deepEqual(error.details.diagnostics, item.diagnostics, item.label);
  }

  const initFailure = await bindViaProduction([powerShellObservation({
    serial: '',
    serialSource: null,
    serialStable: false,
    speed: 0,
    maxPacketSize: 0,
    error: 'winusb-init-failed',
  })]);
  assert.deepEqual(initFailure.probes, []);
  assert.equal(initFailure.errors[0].code, 'probe/reader-failed');
  assert.equal(initFailure.errors[0].reason, 'winusb-init-failed');
  assert.equal(initFailure.errors[0].details.readerError, 'winusb-init-failed');
});

test('item 330 provider 拒绝非法 reader error/diagnostics 字段', () => {
  const bindSealed = (raw) => {
    const provider = createCmsisDapV2Provider({ readDevices: () => [raw] });
    return bindCmsisDapV2Candidates(provider.listDevices());
  };
  const badError = bindSealed(powerShellObservation({ error: 'arbitrary-error' }));
  assert.deepEqual(badError.probes, []);
  assert.equal(badError.errors[0].code, 'probe/invalid');
  assert.equal(badError.errors[0].reason, 'invalid-reader-error');

  const badDiagnostics = bindSealed(powerShellObservation({
    error: 'device-speed-length-invalid',
    diagnostics: { speedOk: 'yes', speedLen: 1, speedValue: null },
  }));
  assert.deepEqual(badDiagnostics.probes, []);
  assert.equal(badDiagnostics.errors[0].code, 'probe/invalid');
  assert.equal(badDiagnostics.errors[0].reason, 'invalid-reader-diagnostics');
});
