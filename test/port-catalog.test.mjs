import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPnpInstanceId,
  listPorts,
  normalizeRequestedIdentity,
  portIdentity,
  resolveUniquePort,
} from '../host/port-catalog.js';

function rawPort(overrides = {}) {
  return {
    path: 'COM1',
    manufacturer: 'Acme Devices',
    serialNumber: 'SN-1',
    pnpId: 'USB\\VID_1234&PID_5678\\SN-1',
    vendorId: '1234',
    productId: '5678',
    friendlyName: 'Acme Serial (COM1)',
    ...overrides,
  };
}

const CLASSIFICATION_CASES = [
  { label: 'ESP32 USB Serial/JTAG', vendorId: '303A', productId: '1001', kind: 'native', chip: 'ESP32 USB Serial/JTAG' },
  { label: 'ESP32 USB OTG CDC', vendorId: '303A', productId: '0002', kind: 'native', chip: 'ESP32 USB OTG CDC' },
  { label: 'CP210x', vendorId: '10C4', productId: 'EA60', kind: 'bridge', chip: 'CP210x' },
  { label: 'CH340', vendorId: '1A86', productId: '7523', kind: 'bridge', chip: 'CH340' },
  { label: 'FTDI 6001', vendorId: '0403', productId: '6001', kind: 'bridge', chip: 'FTDI' },
  { label: 'FTDI 6010', vendorId: '0403', productId: '6010', kind: 'bridge', chip: 'FTDI' },
  { label: 'unknown VID/PID', vendorId: '1234', productId: '5678', kind: 'unknown', chip: 'Unknown serial' },
  { label: 'missing VID/PID', vendorId: undefined, productId: undefined, kind: 'unknown', chip: 'Unknown serial' },
];

test('classifies known, unknown, and missing USB identities from a table', async () => {
  for (const testCase of CLASSIFICATION_CASES) {
    const [port] = await listPorts({
      list: async () => [rawPort({ path: 'COM9', vendorId: testCase.vendorId, productId: testCase.productId })],
    });

    assert.equal(port.kind, testCase.kind, `${testCase.label}: kind`);
    assert.equal(port.chip, testCase.chip, `${testCase.label}: chip`);
  }
});

test('normalizes VID/PID case and strips the 0x prefix', async () => {
  const [port] = await listPorts({
    list: async () => [rawPort({ path: 'COM6', vendorId: '0x303a', productId: '0X1001' })],
  });

  assert.equal(port.vendorId, '303A');
  assert.equal(port.productId, '1001');
  assert.equal(port.kind, 'native');
  assert.equal(port.chip, 'ESP32 USB Serial/JTAG');
});

test('maps serialport metadata into the full PortInfo shape and falls back to path for a missing name', async () => {
  const [port] = await listPorts({
    list: async () => [
      rawPort({
        path: 'COM3',
        friendlyName: 'CP2102 USB to UART Bridge (COM3)',
        manufacturer: 'Silicon Labs',
        serialNumber: '0001',
        pnpId: 'USB\\VID_10C4&PID_EA60\\0001',
        vendorId: '10c4',
        productId: 'ea60',
      }),
    ],
  });

  assert.deepEqual(port, {
    path: 'COM3',
    name: 'CP2102 USB to UART Bridge (COM3)',
    manufacturer: 'Silicon Labs',
    serialNumber: '0001',
    pnpId: 'USB\\VID_10C4&PID_EA60\\0001',
    vendorId: '10C4',
    productId: 'EA60',
    kind: 'bridge',
    chip: 'CP210x',
    stableId: 'USB\\VID_10C4&PID_EA60\\0001',
  });

  const [unnamed] = await listPorts({
    list: async () => [rawPort({ path: 'COM4', friendlyName: undefined })],
  });
  assert.equal(unnamed.name, 'COM4');
});

test('uses pnpId, then serialNumber, then path as the stable identity', async () => {
  const ports = await listPorts({
    list: async () => [
      rawPort({ path: 'COM1', pnpId: 'USB\\PNP-1', serialNumber: 'SERIAL-1' }),
      rawPort({ path: 'COM2', pnpId: '', serialNumber: 'SERIAL-2' }),
      rawPort({ path: 'COM3', pnpId: undefined, serialNumber: '' }),
    ],
  });

  assert.equal(ports[0].stableId, 'USB\\PNP-1');
  assert.equal(ports[1].stableId, 'SERIAL-2');
  assert.equal(ports[2].stableId, 'COM3');
});

test('keeps unknown-device metadata available with null fallbacks', async () => {
  const [port] = await listPorts({
    list: async () => [
      rawPort({
        path: 'COM7',
        friendlyName: '',
        manufacturer: undefined,
        serialNumber: undefined,
        pnpId: undefined,
        vendorId: undefined,
        productId: undefined,
      }),
    ],
  });

  assert.equal(port.name, 'COM7');
  assert.equal(port.manufacturer, null);
  assert.equal(port.serialNumber, null);
  assert.equal(port.pnpId, null);
  assert.equal(port.vendorId, null);
  assert.equal(port.productId, null);
  assert.equal(port.kind, 'unknown');
  assert.equal(port.chip, 'Unknown serial');
  assert.equal(port.stableId, 'COM7');
});

test('sorts COM ports naturally and preserves conflicting duplicate path/identity rows', async () => {
  const ports = await listPorts({
    list: async () => [
      rawPort({ path: 'COM10', pnpId: 'USB\\PNP-10' }),
      rawPort({ path: 'COM2', pnpId: 'USB\\PNP-2' }),
      rawPort({ path: 'COM1', pnpId: 'USB\\PNP-1' }),
      rawPort({ path: 'COM2', pnpId: 'USB\\PNP-DUPLICATE-PATH' }),
      rawPort({ path: 'COM3', pnpId: 'USB\\PNP-1' }),
      // 逐字段完全相同的重复枚举项仍折叠。
      rawPort({ path: 'COM10', pnpId: 'USB\\PNP-10' }),
    ],
  });

  assert.deepEqual(
    ports.map((port) => `${port.path}:${port.stableId}`),
    ['COM1:USB\\PNP-1', 'COM2:USB\\PNP-2', 'COM2:USB\\PNP-DUPLICATE-PATH', 'COM3:USB\\PNP-1', 'COM10:USB\\PNP-10'],
    '冲突的重复 path / 重复身份必须保留给上层做安全判定，不能提前丢弃',
  );
});

test('keeps only COM entries and collapses duplicate PNP entries from a composite ESP32 fixture', async () => {
  const compositePnpId = 'USB\\VID_303A&PID_1001&MI_00\\7&3225ABC3&0&0000';
  const ports = await listPorts({
    list: async () => [
      rawPort({
        path: '',
        pnpId: compositePnpId,
        vendorId: '303A',
        productId: '1001',
        friendlyName: 'USB JTAG/serial debug unit',
      }),
      rawPort({
        path: 'USB\\VID_303A&PID_1001&MI_00\\7&3225ABC3&0&0000',
        pnpId: compositePnpId,
        vendorId: '303A',
        productId: '1001',
        friendlyName: 'JTAG interface without a COM port',
      }),
      rawPort({
        path: 'COM18',
        pnpId: compositePnpId,
        vendorId: '303A',
        productId: '1001',
        friendlyName: 'USB 串行设备 (COM18)',
      }),
    ],
  });

  assert.deepEqual(ports.map((port) => port.path), ['COM18']);
  assert.equal(ports[0].kind, 'native');
  assert.equal(ports[0].chip, 'ESP32 USB Serial/JTAG');
});

test('rejects with AbortError before calling list when the signal is already aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  let called = false;

  await assert.rejects(
    listPorts({
      list: async () => {
        called = true;
        return [];
      },
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      return true;
    },
  );

  assert.equal(called, false);
});

test('rejects with AbortError when the signal is aborted during list', async () => {
  const controller = new AbortController();

  await assert.rejects(
    listPorts({
      list: async () => {
        controller.abort();
        return [rawPort()];
      },
      signal: controller.signal,
    }),
    (error) => {
      assert.equal(error.name, 'AbortError');
      return true;
    },
  );
});

test('identity rules per source: PnP case-insensitive, serial exact; dedupe keeps case variants', async () => {
  const ports = await listPorts({
    list: async () => [
      rawPort({ path: 'COM1', pnpId: 'usb\\pnp-a', serialNumber: 'SER-A' }),
      rawPort({ path: 'COM2', pnpId: 'USB\\PNP-A', serialNumber: 'SER-A' }),
      rawPort({ path: 'COM3', pnpId: undefined, serialNumber: 'A' }),
      rawPort({ path: 'COM4', pnpId: undefined, serialNumber: 'a' }),
      rawPort({ path: 'COM5', pnpId: undefined, serialNumber: 'A' }),
      // 逐字段完全相同的重复项仍折叠。
      rawPort({ path: 'COM5', pnpId: undefined, serialNumber: 'A' }),
      rawPort({ path: 'COM6', pnpId: 'USB\\PNP-A' }),
      rawPort({ path: 'COM6', pnpId: 'usb\\pnp-a' }),
    ],
  });
  assert.deepEqual(
    ports.map((port) => `${port.path}:${port.stableId}`),
    ['COM1:USB\\PNP-A', 'COM2:USB\\PNP-A', 'COM3:A', 'COM4:a', 'COM5:A', 'COM6:USB\\PNP-A', 'COM6:USB\\PNP-A'],
    'PnP 身份规范成大写；序列号保留大小写；仅逐字段完全相同的重复项折叠',
  );
  assert.equal(portIdentity({ path: 'COM1', pnpId: 'usb\\pnp-a' }), 'USB\\PNP-A');
  assert.equal(portIdentity({ path: 'COM3', serialNumber: 'A' }), 'A');
  assert.equal(portIdentity({ path: 'COM4', serialNumber: 'a' }), 'a');
  assert.equal(portIdentity({ path: 'com7' }), 'COM7');
});

test('resolveUniquePort requires identity and port to be unique in both directions', () => {
  const rows = [
    { path: 'COM7', pnpId: 'A' },
    { path: 'COM8', pnpId: 'a' },
    { path: 'COM9', pnpId: 'B' },
    { path: 'COM9', pnpId: 'C' },
    { path: 'COM10', serialNumber: 'S' },
    { path: 'COM10', serialNumber: 's' },
  ];
  // PnP A/a 大小写归一后同一身份出现在两个端口：歧义。
  assert.equal(resolveUniquePort(rows, { stableId: 'A' }).status, 'ambiguous');
  assert.equal(resolveUniquePort(rows, { stableId: 'a' }).status, 'ambiguous');
  // B 身份唯一但所在端口 COM9 另有 C：端口不独占，歧义。
  assert.equal(resolveUniquePort(rows, { stableId: 'B' }).status, 'ambiguous');
  // 序列号精确：S 唯一且所在 COM10 另有 s，端口不独占。
  assert.equal(resolveUniquePort(rows, { stableId: 'S' }).status, 'ambiguous');
  assert.equal(resolveUniquePort(rows, { stableId: 's' }).status, 'ambiguous');
  // 纯路径上出现强身份不得自动接管。
  assert.equal(resolveUniquePort(rows, { path: 'COM7' }).status, 'ambiguous');
  assert.equal(resolveUniquePort(rows, { path: 'COM11' }).status, 'missing');
  assert.equal(resolveUniquePort([{ path: 'COM11', stableId: 'COM11' }], { path: 'COM11' }).status, 'unique');
  // 唯一且独占的正例。
  assert.equal(resolveUniquePort([{ path: 'COM12', pnpId: 'D' }], { stableId: 'D' }).status, 'unique');
});

test('requested identity canonicalizes PnP instance ids only; serial numbers stay case-sensitive', () => {
  const pnp = 'USB\\VID_303A&PID_1001\\a1b2c3';
  assert.equal(isPnpInstanceId(pnp), true);
  assert.equal(isPnpInstanceId(pnp.toUpperCase()), true);
  assert.equal(isPnpInstanceId('SN-Abc123'), false);
  assert.equal(isPnpInstanceId('COM7'), false);
  assert.equal(normalizeRequestedIdentity(pnp), 'USB\\VID_303A&PID_1001\\A1B2C3');
  assert.equal(normalizeRequestedIdentity(` ${pnp} `), 'USB\\VID_303A&PID_1001\\A1B2C3');
  assert.equal(normalizeRequestedIdentity('SN-Abc123'), 'SN-Abc123');
  assert.equal(normalizeRequestedIdentity('sn-abc123'), 'sn-abc123');
  assert.equal(normalizeRequestedIdentity('com7'), 'COM7');
  assert.equal(normalizeRequestedIdentity(''), null);

  // 注入行只有 PnP 形态 stableId、没有 pnpId 字段时，也按 PnP 规则归一。
  assert.equal(
    portIdentity({ path: 'COM7', stableId: pnp }),
    'USB\\VID_303A&PID_1001\\A1B2C3',
  );
  assert.equal(portIdentity({ path: 'COM7', serialNumber: 'SN-Abc123' }), 'SN-Abc123');
  assert.equal(portIdentity({ path: 'COM7', stableId: 'SN-Abc123' }), 'SN-Abc123');

  // 同一 PnP 身份的大小写请求都指向唯一目标；序列号 A/a 仍是两枚不同身份。
  const pnpRows = [{ path: 'COM7', pnpId: pnp }];
  assert.equal(resolveUniquePort(pnpRows, { stableId: pnp }).status, 'unique');
  assert.equal(resolveUniquePort(pnpRows, { stableId: pnp.toUpperCase() }).status, 'unique');
  const serialRows = [
    { path: 'COM8', serialNumber: 'SN-Abc123' },
    { path: 'COM9', serialNumber: 'SN-abc123' },
  ];
  assert.equal(resolveUniquePort(serialRows, { stableId: 'SN-Abc123' }).status, 'unique');
  assert.equal(resolveUniquePort(serialRows, { stableId: 'SN-Abc123' }).port.path, 'COM8');
  assert.equal(resolveUniquePort(serialRows, { stableId: 'SN-abc123' }).port.path, 'COM9');
  assert.equal(resolveUniquePort(serialRows, { stableId: 'SN-ABC123' }).status, 'missing');
});
