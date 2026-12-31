import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMK850_PROFILE,
  EMK850_SAFETY,
  createEmk850Adapter,
  normalizePowerDevice,
  parseEmk850Firmware,
  resolveEmk850Device,
} from '../host/power-emk850-adapter.js';
import { EMK_VERSION, fakeDevice } from './power-test-helpers.mjs';

test('adapter profile declares exact VID/PID + description matching, DTR=1, safety ranges and separate ratios', () => {
  assert.equal(EMK850_PROFILE.deviceMatch.vendorId, '0483');
  assert.equal(EMK850_PROFILE.deviceMatch.productId, '5740');
  assert.deepEqual([...EMK850_PROFILE.deviceMatch.exactDescriptions], ['EMKCom+', 'EMKCom']);
  assert.equal(EMK850_PROFILE.transport.dtr, true);
  assert.equal(EMK850_PROFILE.transport.baudRate, 115200);
  assert.equal(EMK850_PROFILE.transport.dataBits, 8);
  assert.equal(EMK850_PROFILE.transport.stopBits, 1);
  assert.equal(EMK850_PROFILE.transport.parity, 'none');
  assert.equal(EMK850_SAFETY.voltageSet.scale, 10);
  assert.equal(EMK850_SAFETY.voltageSet.minV, 0);
  assert.equal(EMK850_SAFETY.voltageSet.maxV, 20);
  assert.equal(EMK850_PROFILE.channels.find((channel) => channel.id === 'voltage').scale, 100);
  assert.equal(EMK850_PROFILE.channels.find((channel) => channel.id === 'current').scale, 100000);
  assert.equal(EMK850_PROFILE.controlLevels.start, 'output-control');
  assert.equal(EMK850_PROFILE.controlLevels.stop_output, 'fail-safe-stop');
});

test('identity: generic STM32 VCP VID/PID alone is not enough; exact description or stable instance id is required', () => {
  const adapter = createEmk850Adapter();
  const generic = fakeDevice({ description: 'USB Serial Device' });
  const genericResolved = adapter.resolveDevice([generic], {});
  assert.equal(genericResolved.ok, false);
  assert.equal(genericResolved.error.code, 'power/device-unknown');
  assert.equal(genericResolved.error.details.reason, 'profile-mismatch');

  const exact = fakeDevice({ description: 'EMKCom+' });
  const exactResolved = adapter.resolveDevice([exact], {});
  assert.equal(exactResolved.ok, true);
  assert.equal(exactResolved.device.deviceRef, 'USB\\VID_0483&PID_5740\\TESTA');

  // Configured exact stable instance identity also matches, but only exact VID/PID.
  const byStable = createEmk850Adapter({ stableInstanceIds: ['USB\\VID_0483&PID_5740\\TESTA'] });
  const stableDevice = fakeDevice({ description: 'Something Else' });
  assert.equal(byStable.resolveDevice([stableDevice], {}).ok, true);
  const wrongVid = fakeDevice({ vendorId: '1234', description: 'EMKCom+' });
  assert.equal(adapter.resolveDevice([wrongVid], {}).ok, false);
});

test('identity: multiple same VID/PID or same-description candidates are ambiguous, never first-picked', () => {
  const adapter = createEmk850Adapter();
  const devices = [
    fakeDevice({ path: 'COM_TEST_A', stableId: 'A', pnpId: 'USB\\VID_0483&PID_5740\\A', description: 'EMKCom+' }),
    fakeDevice({ path: 'COM_TEST_B', stableId: 'B', pnpId: 'USB\\VID_0483&PID_5740\\B', description: 'EMKCom+' }),
  ];
  const ambiguous = adapter.resolveDevice(devices, {});
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.error.code, 'power/device-ambiguous');
  assert.equal(ambiguous.error.details.reason, 'device-ambiguous');
  assert.equal(ambiguous.error.details.candidateCount, 2);
  assert.equal(ambiguous.error.details.candidates.length, 2);

  const byPath = adapter.resolveDevice(devices, { path: 'COM_TEST_B' });
  assert.equal(byPath.ok, true);
  assert.equal(byPath.device.path, 'COM_TEST_B');
  const byStable = adapter.resolveDevice(devices, { stableId: 'A' });
  assert.equal(byStable.ok, true);
  assert.equal(byStable.device.path, 'COM_TEST_A');
  const unknown = adapter.resolveDevice(devices, { path: 'COM_TEST_C' });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'power/device-unknown');
});

test('firmware: measured 240903 parses known and never exposes 0xFB/0xFC; unknown/malformed downgrade to minimal read-only', () => {
  const adapter = createEmk850Adapter();
  const parsed = parseEmk850Firmware(EMK_VERSION);
  assert.equal(parsed.known, true);
  assert.equal(parsed.model, 'PA-EMK850+');
  assert.equal(parsed.firmwareCode, '240903');
  assert.equal(parsed.build, '24090301');
  const caps = adapter.capabilitiesFor(EMK_VERSION);
  assert.equal(caps.minimalReadOnly, false);
  assert.equal(caps.supportsExtendedStart, false);
  assert.equal(caps.supportsFaultInfo, false);
  assert.deepEqual([...caps.blockedFirmwareCommands], ['extended_start_0xFB', 'fault_info_0xFC']);
  assert.ok(caps.commands.includes('start'));
  assert.ok(caps.commands.includes('stop_output'));

  for (const unknown of ['UNKNOWN-FW', 'PA-EMK850+-BAD', null, '']) {
    const info = adapter.parseFirmware(unknown);
    assert.equal(info.known, false);
    const minimal = adapter.capabilitiesFor(unknown);
    assert.equal(minimal.minimalReadOnly, true);
    assert.deepEqual([...minimal.commands], ['version']);
    assert.deepEqual([...minimal.control], []);
    const start = adapter.buildCommand('start', { raw: 96, precision: 0 }, minimal);
    assert.equal(start.ok, false);
    assert.equal(start.error.code, 'power/unsupported');
    const status = adapter.buildCommand('version', {}, minimal);
    assert.equal(status.ok, true);
  }
});

test('voltage target encoding: exact 0.1V representability, range bounds and no silent rounding', () => {
  const adapter = createEmk850Adapter();
  for (const [value, raw] of [['9.6', 96], [9.6, 96], ['0', 0], ['0.0', 0], ['20', 200], [20, 200], ['0.1', 1], ['19.9', 199]]) {
    const encoded = adapter.encodeVoltageTarget(value);
    assert.equal(encoded.ok, true, `value ${value} should encode`);
    assert.equal(encoded.raw, raw);
    assert.equal(encoded.precision, 0);
    assert.equal(encoded.scale, 10);
  }
  for (const value of ['9.65', 9.65, '9.61', '0.05', '1.234', '1e-1x', 'abc', null, NaN, Infinity]) {
    const encoded = adapter.encodeVoltageTarget(value);
    assert.equal(encoded.ok, false, `value ${String(value)} must be rejected`);
    assert.equal(encoded.error.code, 'power/invalid-argument');
  }
  for (const value of ['-0.1', -0.1, '20.1', 20.1, '100', 1e3]) {
    const encoded = adapter.encodeVoltageTarget(value);
    assert.equal(encoded.ok, false);
    assert.equal(encoded.error.details.reason, 'voltage-out-of-range');
  }
  const precise = adapter.encodeVoltageTarget('9.65');
  assert.equal(precise.error.details.reason, 'unrepresentable-voltage');
});

test('sample classification rejects negative, out-of-range, overflow and NaN values', () => {
  const adapter = createEmk850Adapter();
  assert.equal(adapter.classifySample({ channel: 'current', raw: 100000 }), null);
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: 0 }), null);
  assert.equal(adapter.classifySample({ channel: 'current', raw: -1 }), 'negative-value');
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: -5 }), 'negative-value');
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: 2001 }), 'out-of-range');
  assert.equal(adapter.classifySample({ channel: 'current', raw: 1_000_000_001 }), 'out-of-range');
  assert.equal(adapter.classifySample({ channel: 'current', raw: 1.5 }), 'overflow');
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: Number.NaN }), 'nan');
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: Infinity }), 'nan');
  assert.equal(adapter.classifySample({ channel: 'voltage', raw: '5' }), 'nan');
});

test('adapter command builder rejects unknown/forbidden commands and enforces rate range 1..10000', () => {
  const adapter = createEmk850Adapter();
  const caps = adapter.capabilitiesFor(EMK_VERSION);
  for (const name of ['send_raw', 'raw', '0x64', '0x6a', 'extended_start', 'fault_info', 'set_output_voltage']) {
    const built = adapter.buildCommand(name, {}, caps);
    assert.equal(built.ok, false);
    assert.equal(built.error.code, 'power/unsupported');
  }
  for (const badRate of [0, -1, 10001, 1.5, '100']) {
    const built = adapter.buildCommand('set_rate', { rateHz: badRate }, caps);
    assert.equal(built.ok, false);
    assert.equal(built.error.code, 'power/invalid-argument');
  }
  const okRate = adapter.buildCommand('set_rate', { rateHz: 10000 }, caps);
  assert.equal(okRate.ok, true);
  assert.equal(okRate.bytes.join(','), '237,253,4,245,16,39,0');
  assert.ok(adapter.forbiddenCommandIds.includes(0xFB));
  assert.ok(adapter.forbiddenCommandIds.includes(0xFC));
  assert.ok(adapter.forbiddenCommandIds.includes(0x6A));
  assert.equal(adapter.profile.id, 'pa-emk850-plus');
  assert.equal(normalizePowerDevice(null), null);
});


test('adapter: blank selectors rejected; generic VCP does not make a unique EMK match ambiguous', () => {
  const adapter = createEmk850Adapter();
  for (const selector of [{ path: '   ' }, { stableId: '' }, { deviceRef: '  ' }]) {
    const result = adapter.resolveDevice([fakeDevice()], selector);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'power/invalid-argument');
    assert.equal(result.error.details.reason, 'invalid-selector');
  }
  const devices = [
    fakeDevice({ path: 'COM_TEST_A', pnpId: 'USB\\VID_0483&PID_5740\\A', description: 'Generic USB Serial' }),
    fakeDevice({ path: 'COM_TEST_B', pnpId: 'USB\\VID_0483&PID_5740\\B', description: 'EMKCom+' }),
  ];
  const resolved = adapter.resolveDevice(devices, {});
  assert.equal(resolved.ok, true);
  assert.equal(resolved.device.path, 'COM_TEST_B');
});

test('adapter: buildCommand raw path validates safety range and precision; firmware prefix is tight', () => {
  const adapter = createEmk850Adapter();
  const caps = adapter.capabilitiesFor(EMK_VERSION);
  for (const params of [
    { raw: 65535, precision: 0 },
    { raw: -1, precision: 0 },
    { raw: 201, precision: 0 },
    { raw: 96, precision: 1 },
    { raw: 96.5, precision: 0 },
  ]) {
    const built = adapter.buildCommand('start', params, caps);
    assert.equal(built.ok, false, JSON.stringify(params));
    assert.equal(built.error.code, 'power/invalid-argument');
  }
  const valid = adapter.buildCommand('start', { raw: 96, precision: 0 }, caps);
  assert.equal(valid.ok, true);
  assert.equal(valid.bytes.join(','), '237,253,4,115,96,0,0');

  for (const bogus of [
    'PA-EMK850+-XX-24090301-1',
    'PA-EMK850+-KL-24090301-1-extra',
    'PA-EMK850+-KL-240903-01-1',
    'PA-EMK850+-KL-24090301-',
  ]) {
    const parsed = parseEmk850Firmware(bogus);
    assert.equal(parsed.known, false, bogus);
    assert.equal(parsed.malformed, true, bogus);
  }
});
