import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BINDING_STATES,
  ENDPOINT_KINDS,
  OBSERVATION_AXES,
  RUN_OUTCOMES,
  SEMANTIC_CODES,
  aggregateBinding,
  controlVerdict,
  createDevice,
  createEndpoint,
  createEvidenceRef,
  createRun,
  isComLocator,
  semanticCodeOf,
} from '../host/device-model.js';
import { StateProjection } from '../host/device-observation.js';
import { createDeviceService } from '../host/device-service.js';
import { SERVICE_ERROR_PREFIXES } from '../host/operation-result.js';
import {
  FIXTURE_PROJECT,
  FIXTURE_SCOPE,
  FIXTURE_T0,
  createAllStateFixtures,
  createStateFixture,
} from './device-fixtures.mjs';

const PROJECT = 'project-a';
const OTHER_PROJECT = 'project-b';
const SCOPE = Object.freeze({ level: 'project', projectKey: PROJECT });
const OTHER_SCOPE = Object.freeze({ level: 'project', projectKey: OTHER_PROJECT });
const GLOBAL_SCOPE = Object.freeze({ level: 'global', projectKey: 'uncategorized' });
const T0 = 1_760_000_000_000;

function sampleDevice(overrides = {}) {
  return {
    projectKey: PROJECT,
    deviceId: 'board-1',
    alias: 'NUCLEO',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', source: 'test', observedAt: T0 }],
    createdAt: T0,
    ...overrides,
  };
}

function serviceWithDevice(overrides = {}) {
  const service = createDeviceService({ now: () => T0 });
  service.addDevice(sampleDevice(overrides));
  return service;
}

/* ─────────────────────────── 对象形状 ─────────────────────────── */

test('device: identity evidence cannot be a COM port (COM 号不是板卡身份)', () => {
  assert.equal(isComLocator('COM12'), true);
  assert.equal(isComLocator('com3'), true);
  assert.equal(isComLocator('NUCLEO-U5A5'), false);

  assert.throws(
    () => createDevice(sampleDevice({ deviceId: 'COM12' })),
    (error) => error.code === 'device/invalid',
  );
  assert.throws(
    () => createDevice(sampleDevice({
      identityEvidence: [{ kind: 'device-identity', value: 'COM12' }],
    })),
    (error) => error.code === 'device/invalid',
  );
  assert.throws(
    () => createDevice(sampleDevice({ identityEvidence: [{ kind: 'session-port', value: 'COM12' }] })),
    (error) => error.code === 'device/invalid',
  );

  const device = createDevice(sampleDevice());
  assert.equal(device.deviceId, 'board-1');
  assert.equal(Object.isFrozen(device), true, 'Device 是只读对象');
  assert.equal(Object.isFrozen(device.identityEvidence), true);
});

test('endpoint: generation / binding 四态与 binding/reachability/present 三轴分离', () => {
  const base = {
    projectKey: PROJECT,
    endpointId: 'serial:PNP-1',
    kind: 'serial',
    locator: 'COM11',
    generation: 1,
    binding: 'candidate',
    deviceId: 'board-1',
    present: true,
  };
  const endpoint = createEndpoint(base);
  assert.equal(endpoint.binding, 'candidate');
  assert.equal(endpoint.reachability, 'online');
  assert.equal(endpoint.present, true);
  assert.equal(Object.isFrozen(endpoint), true);

  for (const binding of BINDING_STATES) {
    if (binding === 'confirmed') {
      assert.throws(() => createEndpoint({ ...base, binding, deviceId: null }), /confirmed 绑定必须给出 deviceId/);
      assert.equal(createEndpoint({ ...base, binding }).binding, 'confirmed');
    } else if (binding === 'offline') {
      // G2：binding offline 不再强行把接口 presence 一起置 false；三轴可各自独立。
      const offlineBound = createEndpoint({ ...base, binding, reachability: 'online', present: true });
      assert.equal(offlineBound.binding, 'offline');
      assert.equal(offlineBound.reachability, 'online');
      assert.equal(offlineBound.present, true);
      assert.equal(createEndpoint({ ...base, binding, present: false }).binding, 'offline');
      assert.equal(createEndpoint({ ...base, binding, present: false }).reachability, 'offline');
    } else {
      assert.equal(createEndpoint({ ...base, binding }).binding, binding);
    }
  }
  assert.throws(() => createEndpoint({ ...base, kind: 'usb' }), (error) => error.code === 'device/invalid');
  assert.throws(() => createEndpoint({ ...base, binding: 'trusted' }), (error) => error.code === 'device/invalid');
  assert.throws(() => createEndpoint({ ...base, reachability: 'half' }), (error) => error.code === 'device/invalid');
  // G2：端点种类与冻结契约同一份，包含 ssh / probe / flash。
  assert.deepEqual([...ENDPOINT_KINDS].sort(), ['flash', 'probe', 'serial', 'ssh']);
  for (const kind of ['ssh', 'probe', 'flash']) {
    const created = createEndpoint({ ...base, endpointId: `ep:${kind}`, kind, locator: `${kind}-locator` });
    assert.equal(created.kind, kind);
  }
  // 显式 reachability 可与 present 独立取值（烧录挂起/SSH 不可达不会混写）。
  const suspended = createEndpoint({ ...base, present: true, reachability: 'unknown' });
  assert.equal(suspended.present, true);
  assert.equal(suspended.reachability, 'unknown');
});

test('evidence: 只接受既有日志/raw 游标，不携带宿主路径', () => {
  const log = createEvidenceRef({ kind: 'log', sessionId: 'serial-log-1', offsetBytes: 42, at: T0 });
  assert.equal(log.kind, 'log');
  assert.equal(log.sessionId, 'serial-log-1');
  assert.equal(log.offsetBytes, 42);
  assert.equal(log.at, T0);
  assert.equal(typeof log.archiveId, 'string');
  assert.equal(log.channelId, 'serial-log-1:serial');
  assert.equal(log.source, 'serial');
  assert.equal(Number.isInteger(log.lineCursor), true);
  assert.equal(Number.isInteger(log.length), true);
  assert.equal(typeof log.sha256, 'string');
  assert.equal('byteOffset' in log, false, 'log 引用不得携带 raw 字段');
  assert.equal('rawByteOffset' in log, false, '旧双形状已删除');

  const raw = createEvidenceRef({ kind: 'raw', sessionId: 'serial-log-1', byteOffset: 1024 });
  assert.equal(raw.kind, 'raw');
  assert.equal(raw.byteOffset, 1024);
  assert.equal(raw.channelId, 'serial-log-1:serial');
  assert.equal('offsetBytes' in raw, false, 'raw 引用不得携带 log 字段');
  assert.equal('lineCursor' in raw, false, 'raw 引用不得携带 lineCursor');
  assert.equal(raw.archiveId, log.archiveId, '同一 project/session/channel/generation 派生同一 archiveId');

  assert.throws(
    () => createEvidenceRef({ kind: 'log', sessionId: 'C:/logs/serial-log-1' }),
    (error) => error.code === 'device/evidence-invalid',
  );
  assert.throws(
    () => createEvidenceRef({ kind: 'log', sessionId: '..\\serial-log-1' }),
    (error) => error.code === 'device/evidence-invalid',
  );
  assert.throws(
    () => createEvidenceRef({ kind: 'log', sessionId: 'serial-log-1', byteOffset: 1 }),
    (error) => error.code === 'device/evidence-invalid',
  );
  assert.throws(
    () => createEvidenceRef({ kind: 'raw', sessionId: 'serial-log-1', offsetBytes: 1 }),
    (error) => error.code === 'device/evidence-invalid',
  );
  assert.throws(
    () => createEvidenceRef({ kind: 'file', sessionId: 'serial-log-1' }),
    (error) => error.code === 'device/evidence-invalid',
  );
});

test('run: 形状与生命周期（running → 终态）', () => {
  const run = createRun({
    runId: 'run-1',
    projectKey: PROJECT,
    deviceRefs: ['board-1'],
    startedAt: T0,
  });
  assert.equal(run.outcome, 'running');
  assert.equal(run.bootEpoch, 0);
  assert.deepEqual([...run.deviceRefs], ['board-1']);
  assert.equal(Object.isFrozen(run), true);
  assert.ok(RUN_OUTCOMES.includes(run.outcome));

  assert.throws(() => createRun({ runId: 'run-2', projectKey: PROJECT, deviceRefs: [], startedAt: T0 }), /deviceRef/);
  assert.throws(
    () => createRun({ runId: 'run-2', projectKey: PROJECT, deviceRefs: ['a', 'a'], startedAt: T0 }),
    (error) => error.code === 'device/invalid',
  );
  assert.throws(
    () => createRun({ runId: 'run-2', projectKey: PROJECT, deviceRefs: ['a'], startedAt: T0, outcome: 'done' }),
    (error) => error.code === 'device/invalid',
  );
});

test('semantic codes: 上位语义映射到既有错误码族（C8 的批次 1 落点）', () => {
  const names = Object.keys(SEMANTIC_CODES);
  assert.deepEqual(names.sort(), [
    'ambiguous',
    'busy',
    'denied',
    'evidence_gap',
    'outcome_unknown',
    'stale',
    'target_absent',
    'unsafe_read',
    'unsupported',
  ]);
  for (const code of Object.values(SEMANTIC_CODES)) {
    assert.ok(
      SERVICE_ERROR_PREFIXES.some((prefix) => code.startsWith(prefix)),
      `${code} 必须落在既有错误码前缀里`,
    );
  }
  assert.equal(semanticCodeOf('ambiguous'), 'device/ambiguous');
  assert.throws(() => semanticCodeOf('nope'), TypeError);
});

/* ─────────────────────────── 状态轴 ─────────────────────────── */

test('state projection: TTL 过期回落 unknown + stale，并保留最后观测', () => {
  const projection = new StateProjection({ now: () => T0 });
  projection.observe('interface', {
    value: 'online',
    source: 'session:serial-log-1',
    observedAt: T0,
    ttlMs: 1000,
  });

  const fresh = projection.snapshot({ now: T0 + 500 });
  assert.equal(fresh.axes.interface.value, 'online');
  assert.equal(fresh.axes.interface.source, 'session:serial-log-1');
  assert.equal(fresh.axes.interface.observedAt, T0);
  assert.equal(fresh.axes.interface.validUntil, T0 + 1000);
  assert.equal(fresh.axes.interface.unavailableReason, null);

  const stale = projection.snapshot({ now: T0 + 1001 });
  assert.equal(stale.axes.interface.value, 'unknown');
  assert.equal(stale.axes.interface.unavailableReason, 'stale');
  assert.equal(stale.axes.interface.lastObservation.value, 'online');
  assert.equal(stale.axes.interface.lastObservation.observedAt, T0);

  // 未观测过的轴：unknown + not-observed，而不是编一个值。
  assert.equal(stale.axes.probe.value, 'unknown');
  assert.equal(stale.axes.probe.unavailableReason, 'not-observed');
});

test('state projection: 断连立即让六轴失效，保留带时间的最后观测', () => {
  const projection = new StateProjection({ now: () => T0 });
  projection.observe('interface', { value: 'online', source: 'session:serial-log-1', observedAt: T0, ttlMs: 30_000 });
  projection.observe('probe', { value: 'available', source: 'probe:stlink', observedAt: T0, ttlMs: 10_000 });
  projection.observe('target', { value: 'reachable', source: 'probe:stlink', observedAt: T0, ttlMs: 5_000 });
  projection.observe('cpu', { value: 'running', source: 'probe:stlink', observedAt: T0, ttlMs: 5_000 });
  projection.observe('firmware', { value: 'unknown', source: 'host', observedAt: T0, ttlMs: 60_000, unavailableReason: 'no-evidence' });
  projection.observe('occupancy', { value: 'idle', source: 'host', observedAt: T0, ttlMs: 5_000 });

  const before = projection.snapshot({ now: T0 + 1000 });
  assert.equal(before.axes.cpu.value, 'running');
  assert.equal(before.axes.target.value, 'reachable');

  const after = projection.disconnect({ at: T0 + 2000 });
  for (const axis of OBSERVATION_AXES) {
    assert.equal(after.axes[axis].value, 'unknown', `${axis} 断连后必须立即失效`);
    assert.equal(after.axes[axis].unavailableReason, 'disconnected');
    assert.equal(after.axes[axis].observedAt, T0 + 2000);
  }
  assert.equal(after.axes.cpu.lastObservation.value, 'running');
  assert.equal(after.axes.cpu.lastObservation.observedAt, T0);
  assert.equal(after.axes.interface.lastObservation.value, 'online');
  assert.equal(after.axes.firmware.lastObservation.value, 'unknown');

  // 再观察一次已知值会清掉失效标记（目标/探针必须先恢复，CPU 才能报 running）。
  projection.observe('probe', { value: 'available', source: 'probe:stlink', observedAt: T0 + 2500, ttlMs: 10_000 });
  projection.observe('target', { value: 'reachable', source: 'probe:stlink', observedAt: T0 + 2500, ttlMs: 5000 });
  const recovered = projection.observe('cpu', { value: 'running', source: 'probe:stlink', observedAt: T0 + 2500, ttlMs: 5000 });
  assert.equal(recovered.value, 'running');
  assert.equal(projection.axis('cpu', { now: T0 + 3000 }).unavailableReason, null);
});

test('state projection: 目标不可达时 CPU 只能是 unknown，禁止报 halted', () => {
  const projection = new StateProjection({ now: () => T0 });
  projection.observe('probe', { value: 'available', source: 'probe:stlink', observedAt: T0, ttlMs: 10_000 });
  projection.observe('target', { value: 'absent', source: 'probe:stlink', observedAt: T0, ttlMs: 5_000 });

  const haltedAttempt = projection.observe('cpu', {
    value: 'halted',
    source: 'probe:stlink',
    observedAt: T0,
    ttlMs: 5_000,
  });
  assert.equal(haltedAttempt.value, 'unknown');
  assert.equal(haltedAttempt.unavailableReason, 'target-absent');
  assert.notEqual(projection.axis('cpu', { now: T0 }).value, 'halted');

  // 目标可达之后才允许 halted。
  projection.observe('target', { value: 'reachable', source: 'probe:stlink', observedAt: T0 + 10, ttlMs: 5_000 });
  const halted = projection.observe('cpu', { value: 'halted', source: 'probe:stlink', observedAt: T0 + 10, ttlMs: 5_000 });
  assert.equal(halted.value, 'halted');
  assert.equal(halted.unavailableReason, null);
});

/* ─────────────────────────── 五类夹具 ─────────────────────────── */

test('fixtures: 五类状态如实显示（无板可跑）', () => {
  const fixtures = createAllStateFixtures({ now: FIXTURE_T0 + 500 });

  const noProbe = fixtures['no-probe'].snapshot().axes;
  assert.equal(noProbe.interface.value, 'online');
  assert.equal(noProbe.probe.value, 'absent');
  assert.equal(noProbe.target.value, 'unknown');
  assert.equal(noProbe.cpu.value, 'unknown');
  assert.equal(noProbe.cpu.value === 'halted', false, '无探针不得报 halted');

  const probeOnly = fixtures['probe-only'].snapshot().axes;
  assert.equal(probeOnly.interface.value, 'offline');
  assert.equal(probeOnly.probe.value, 'available');
  assert.equal(probeOnly.target.value, 'absent');
  assert.equal(probeOnly.cpu.value, 'unknown');
  assert.equal(probeOnly.cpu.unavailableReason, 'target-absent');
  assert.notEqual(probeOnly.cpu.value, 'halted', '独立 ST-Link 无目标时 CPU 必须 unknown');

  const running = fixtures.running.snapshot().axes;
  assert.equal(running.interface.value, 'online');
  assert.equal(running.probe.value, 'available');
  assert.equal(running.target.value, 'reachable');
  assert.equal(running.cpu.value, 'running');
  assert.equal(running.occupancy.value, 'idle');

  const paused = fixtures.paused.snapshot().axes;
  assert.equal(paused.target.value, 'reachable');
  assert.equal(paused.cpu.value, 'halted');
  assert.equal(paused.occupancy.value, 'busy');

  const disconnected = fixtures.disconnected.snapshot().axes;
  for (const axis of OBSERVATION_AXES) {
    assert.equal(disconnected[axis].value, 'unknown', `${axis} 断线后必须未知`);
    assert.equal(disconnected[axis].unavailableReason, 'disconnected');
  }
  assert.equal(disconnected.cpu.lastObservation.value, 'running');
  assert.equal(disconnected.cpu.lastObservation.observedAt, FIXTURE_T0);
  assert.equal(disconnected.interface.lastObservation.value, 'online');
});

test('fixtures: 五类夹具的绑定与端点（候选/历史也可浏览）', () => {
  const running = createStateFixture('running', { now: FIXTURE_T0 + 500 }).snapshot();
  assert.equal(running.binding, 'confirmed');
  assert.equal(running.control.allowed, true);
  assert.equal(running.endpoints.length, 2);
  assert.deepEqual(running.endpoints.map((endpoint) => endpoint.kind).sort(), ['probe', 'serial']);

  const probeOnly = createStateFixture('probe-only', { now: FIXTURE_T0 + 500 }).snapshot();
  assert.equal(probeOnly.binding, 'candidate');
  assert.equal(probeOnly.control.allowed, false);
  assert.equal(probeOnly.control.code, 'device/ambiguous');
  assert.equal(probeOnly.candidates.length, 1, '候选端点必须可浏览');

  const disconnected = createStateFixture('disconnected', { now: FIXTURE_T0 + 3000 }).snapshot();
  assert.equal(disconnected.binding, 'offline');
  assert.equal(disconnected.control.allowed, false);
  assert.equal(disconnected.control.code, 'device/target-absent');
  assert.equal(disconnected.history.length, 2, '离线端点作为历史保留');
  assert.ok(disconnected.history.every((endpoint) => endpoint.generation === 1));
});

/* ─────────────────────────── 绑定规则 ─────────────────────────── */

test('binding: 关联线索最多 candidate，用户明确绑定才 confirmed', () => {
  const service = serviceWithDevice();
  service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-A',
    kind: 'serial',
    locator: 'COM3',
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'session-port', value: 'COM3' }, { kind: 'pnp', value: 'PNP-A' }],
    present: true,
    observedAt: T0,
  });
  service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'probe:STLINK-1',
    kind: 'probe',
    locator: 'ST-Link #1',
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'usb-composite', value: 'USB-COMPOSITE-1' }],
    present: true,
    observedAt: T0,
  });

  let state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.binding, 'candidate');
  assert.equal(state.control.allowed, false);
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/ambiguous',
  );

  // 只出示关联线索（不点名用户确认）仍然只是 candidate。
  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A', 'probe:STLINK-1'],
    evidence: [{ kind: 'usb-composite', value: 'USB-COMPOSITE-1' }],
    at: T0,
  });
  state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.binding, 'candidate', 'USB 复合设备只是线索');

  // 用户明确绑定 → confirmed。
  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A', 'probe:STLINK-1'],
    userConfirmed: true,
    at: T0,
  });
  state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.binding, 'confirmed');
  assert.equal(state.control.allowed, true);
  // 控制前还复核目标可达性：探针可用且目标可达才放行。
  service.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'probe', value: 'available', source: 'test', observedAt: T0 });
  service.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'target', value: 'reachable', source: 'test', observedAt: T0 });
  assert.equal(service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');
});

test('binding: 重新枚举 generation+1，旧确认失效，控制被拒', () => {
  const service = serviceWithDevice();
  const first = service.observeSession({
    projectKey: PROJECT,
    session: { id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A', state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online', generation: 1 },
    at: T0,
  });
  assert.equal(first.endpointId, 'serial:PNP-A');
  assert.equal(first.generation, 1);
  assert.equal(first.binding, 'ambiguous', '只有会话端口/PnP 线索时不能自动确认');

  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  assert.equal(service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

  const moved = service.observeSession({
    projectKey: PROJECT,
    session: { id: 'serial-log-2', path: 'COM4', stableId: 'PNP-A', state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online', generation: 2 },
    at: T0 + 1000,
  });
  assert.equal(moved.generation, 2, '同一接口重新枚举必须递增 generation');
  assert.equal(moved.binding, 'candidate', '旧确认必须复核，不能跟着 COM 号走');
  assert.equal(moved.locator, 'COM4');
  assert.equal(moved.deviceId, 'board-1', '关联保留用于候选/历史浏览');

  const state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 + 1000 });
  assert.equal(state.control.allowed, false);
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 + 1000 }),
    (error) => error.code === 'device/ambiguous',
  );

  // 重新确认到新 generation 之后才恢复。
  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0 + 2000,
  });
  assert.equal(service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 + 2000 }).binding, 'confirmed');
});

test('binding: 同一个 COM 号不代表同一块板（换 stableId 就是另一个端点）', () => {
  const service = createDeviceService({ now: () => T0 });
  service.addDevice(sampleDevice());
  service.addDevice(sampleDevice({ deviceId: 'board-2', alias: '第二块同型板' }));

  const endpointA = service.observeSession({
    projectKey: PROJECT,
    session: { id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A', state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online', generation: 1 },
    at: T0,
  });
  const endpointB = service.observeSession({
    projectKey: PROJECT,
    session: { id: 'serial-log-2', path: 'COM3', stableId: 'PNP-B', state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online', generation: 1 },
    at: T0,
  });
  assert.notEqual(endpointA.endpointId, endpointB.endpointId);
  assert.equal(endpointA.binding, 'ambiguous');
  assert.equal(endpointB.binding, 'ambiguous');
  assert.equal(endpointA.deviceId, null);
  assert.equal(endpointB.deviceId, null);

  // 明确绑定其中一块；另一块仍是候选/未绑定，不会因为共享 COM3 被连带确认。
  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: [endpointA.endpointId],
    userConfirmed: true,
    at: T0,
  });
  assert.equal(service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');
  assert.equal(service.deviceState({ scope: SCOPE, deviceId: 'board-2', now: T0 }).binding, 'ambiguous');
  const listed = service.listDevices({ scope: SCOPE, now: T0 });
  assert.ok(listed.unboundEndpoints.some((endpoint) => endpoint.endpointId === endpointB.endpointId));
});

test('binding: 断连后端点离线、控制拒绝，状态轴保留最后观测', () => {
  const service = createStateFixture('running', { now: FIXTURE_T0 + 500 }).service;
  const state = service.disconnectDevice({
    scope: FIXTURE_SCOPE,
    deviceId: 'fixture-board',
    at: FIXTURE_T0 + 2000,
  });
  assert.equal(state.binding, 'offline');
  assert.equal(state.control.allowed, false);
  assert.equal(state.control.code, 'device/target-absent');
  assert.ok(state.endpoints.every((endpoint) => endpoint.present === false));
  assert.ok(state.endpoints.every((endpoint) => endpoint.binding === 'offline'));
  assert.equal(state.axes.cpu.value, 'unknown');
  assert.equal(state.axes.cpu.lastObservation.value, 'running');
});

test('binding: aggregateBinding 取最弱的一环', () => {
  assert.equal(aggregateBinding([]), 'ambiguous');
  assert.equal(aggregateBinding([{ binding: 'confirmed' }]), 'confirmed');
  assert.equal(aggregateBinding([{ binding: 'confirmed' }, { binding: 'candidate' }]), 'candidate');
  assert.equal(aggregateBinding([{ binding: 'confirmed' }, { binding: 'ambiguous' }]), 'ambiguous');
  assert.equal(aggregateBinding([{ binding: 'confirmed' }, { binding: 'offline' }]), 'offline');
  assert.deepEqual({ ...controlVerdict('confirmed') }, { allowed: true, code: null, reason: null });
  assert.equal(controlVerdict('candidate').allowed, false);
  assert.equal(controlVerdict('candidate').code, 'device/ambiguous');
  assert.equal(controlVerdict('offline').code, 'device/target-absent');
});

/* ─────────────────────────── 作用域 ─────────────────────────── */

test('scope: 项目级令牌只看本项目，global 才看全部', () => {
  const service = createDeviceService({ now: () => T0 });
  service.addDevice(sampleDevice({ projectKey: PROJECT }));
  service.addDevice(sampleDevice({ projectKey: OTHER_PROJECT, deviceId: 'board-b' }));

  const own = service.listDevices({ scope: SCOPE, now: T0 });
  assert.deepEqual(own.devices.map((device) => device.deviceId), ['board-1']);
  assert.equal(own.projectKey, PROJECT);

  const other = service.listDevices({ scope: OTHER_SCOPE, now: T0 });
  assert.deepEqual(other.devices.map((device) => device.deviceId), ['board-b']);

  const global = service.listDevices({ scope: GLOBAL_SCOPE, now: T0 });
  assert.deepEqual(global.devices.map((device) => device.deviceId).sort(), ['board-1', 'board-b']);
  assert.equal(global.projectKey, null);

  assert.throws(
    () => service.deviceState({ scope: SCOPE, deviceId: 'board-b', now: T0 }),
    (error) => error.code === 'device/not-found',
  );
});

/* ─────────────────────────── 运行/证据 ─────────────────────────── */

test('runs: create/evidence/complete 与证据游标', () => {
  const service = serviceWithDevice();
  const run = service.createRun({
    scope: SCOPE,
    deviceRefs: ['board-1'],
    sessionId: 'serial-log-1',
    bootEpoch: 3,
    startedAt: T0,
    evidenceRefs: [
      { kind: 'log', sessionId: 'serial-log-1', offsetBytes: 128 },
      { kind: 'raw', sessionId: 'serial-log-1', byteOffset: 4096 },
    ],
    now: T0,
  });
  assert.equal(run.runId, 'run-1');
  assert.equal(run.outcome, 'running');
  assert.equal(run.bootEpoch, 3);
  assert.equal(run.evidenceRefs.length, 2);

  const evidence = service.runsEvidence({ scope: SCOPE, runId: run.runId });
  assert.equal(evidence.run.runId, 'run-1');
  assert.deepEqual(evidence.evidenceRefs.map((ref) => ref.kind), ['log', 'raw']);
  assert.equal('path' in evidence.evidenceRefs[0], false, '证据引用不携带宿主路径');

  const attached = service.attachEvidence({
    scope: SCOPE,
    runId: run.runId,
    evidenceRefs: [{ kind: 'log', sessionId: 'serial-log-1', offsetBytes: 512 }],
  });
  assert.equal(attached.evidenceRefs.length, 3);

  const completed = service.completeRun({ scope: SCOPE, runId: run.runId, outcome: 'succeeded', endedAt: T0 + 1000 });
  assert.equal(completed.outcome, 'succeeded');
  assert.equal(completed.endedAt, T0 + 1000);
  assert.equal(service.listRuns({ scope: SCOPE }).length, 1);

  assert.throws(
    () => service.completeRun({ scope: SCOPE, runId: run.runId, outcome: 'running' }),
    (error) => error.code === 'device/invalid',
  );
  assert.throws(
    () => service.runsEvidence({ scope: SCOPE, runId: 'run-404' }),
    (error) => error.code === 'device/run-not-found',
  );
});

test('runs: 证据 sessionId 复用归档层安全字符集；跨项目设备拒绝', () => {
  const service = serviceWithDevice();
  assert.throws(
    () => service.createRun({
      scope: SCOPE,
      deviceRefs: ['board-1'],
      evidenceRefs: [{ kind: 'log', sessionId: '../escape', offsetBytes: 0 }],
    }),
    (error) => error.code === 'device/evidence-invalid',
  );

  service.addDevice(sampleDevice({ projectKey: OTHER_PROJECT, deviceId: 'board-b' }));
  assert.throws(
    () => service.createRun({ scope: GLOBAL_SCOPE, deviceRefs: ['board-1', 'board-b'] }),
    (error) => error.code === 'device/ambiguous',
  );
});


/* ─────────────────── G2：独立轴与 generation 过滤（状态域分离） ─────────────────── */

test('G2 observation: StateProjection drops stale-generation observations, rejects future generation', () => {
  let now = T0;
  const projection = new StateProjection({ now: () => now });
  const live = projection.observe('target', {
    value: 'reachable', source: 'probe:serial', observedAt: now, ttlMs: 10_000, generation: 3,
  });
  assert.equal(live.value, 'reachable');
  assert.equal(projection.currentGeneration(), 3);

  // 旧代次事件：不得覆盖当前投影（也不得重置 TTL/lastObservation）。
  now += 1000;
  const stale = projection.observe('target', {
    value: 'absent', source: 'probe:stale', observedAt: now, ttlMs: 10_000, generation: 2,
  });
  assert.equal(stale.value, 'reachable', 'stale generation must not write current projection');
  assert.equal(projection.currentGeneration(), 3);

  // 新代次必须先显式推进（否则大于当前代次是协议错误）；推进后旧代次再次被拒。
  assert.deepEqual(projection.advanceGeneration(4), { ok: true, stale: false, reason: null, generation: 4 });
  assert.equal(projection.advanceGeneration(3).stale, true);
  const newer = projection.observe('firmware', {
    value: 'verified', source: 'probe:new', observedAt: now, ttlMs: 60_000, generation: 4,
  });
  assert.equal(newer.value, 'verified');
  assert.equal(projection.currentGeneration(), 4);
  const oldAfterNew = projection.observe('target', {
    value: 'absent', source: 'probe:old', observedAt: now, ttlMs: 10_000, generation: 3,
  });
  assert.equal(oldAfterNew.value, 'reachable');

  // 未来代次是协议错误，不写当前投影。
  assert.throws(
    () => projection.observe('target', {
      value: 'absent', source: 'probe:future', observedAt: now, ttlMs: 10_000, generation: 5,
    }),
    (error) => error.code === 'device/invalid' && /future generation/.test(error.message),
  );
  assert.equal(projection.axis('target', { now }).value, 'reachable');
});

test('G2 observation: per-Channel projection advances on higher authoritative generation and only rejects stale', () => {
  let now = T0;
  const projection = new StateProjection({ now: () => now });
  projection.observe('target', {
    value: 'reachable', source: 'probe:serial', observedAt: now, ttlMs: 10_000, generation: 2, channelKey: 'ch1',
  });
  // 同一 Channel 重连/二次离线：权威代次 2→4 必须推进投影而不是抛 future。
  const advanced = projection.observe('target', {
    value: 'reachable', source: 'probe:serial', observedAt: now, ttlMs: 10_000, generation: 4, channelKey: 'ch1',
  });
  assert.equal(advanced.value, 'reachable');
  assert.equal(projection.currentGeneration('ch1'), 4);
  // 只拒低于当前代次的迟到事件。
  now += 1000;
  const stale = projection.disconnect({ at: now, reason: 'stale-close', generation: 3, channelKey: 'ch1' });
  assert.equal(stale.axes.target.value, 'reachable', '低于当前 Channel 代次的断连必须丢弃');
  const current = projection.disconnect({ at: now, reason: 'offline', generation: 4, channelKey: 'ch1' });
  assert.equal(current.axes.target.value, 'unknown');
  // 另一 Channel 独立比较：不会把 ch1 的代次当成 ch2 的当前代次。
  projection.observe('target', {
    value: 'reachable', source: 'probe:serial', observedAt: now, ttlMs: 10_000, generation: 1, channelKey: 'ch2',
  });
  assert.equal(projection.currentGeneration('ch2'), 1);
});

test('G2 observation: stale-generation invalidate/disconnect cannot clear the current axes', () => {
  let now = T0;
  const projection = new StateProjection({ now: () => now });
  projection.observe('interface', { value: 'online', source: 'session', observedAt: now, ttlMs: 30_000, generation: 7 });
  const staleDisconnect = projection.disconnect({ at: now, reason: 'stale-close', generation: 6 });
  assert.equal(staleDisconnect.axes.interface.value, 'online', 'stale close cannot disconnect current axes');
  const staleInvalidate = projection.invalidate('interface', { at: now, reason: 'stale', generation: 6 });
  assert.equal(staleInvalidate.value, 'online');
  assert.equal(projection.currentGeneration(), 7);
  // 当前代次断连仍然立即让六轴失效。
  const currentDisconnect = projection.disconnect({ at: now, reason: 'transport-closed', generation: 7 });
  assert.equal(currentDisconnect.axes.interface.value, 'unknown');
  assert.equal(currentDisconnect.axes.interface.unavailableReason, 'transport-closed');
});

test('G2 axes: device-service keeps binding, reachability and interface presence separate on session observe', () => {
  const service = serviceWithDevice();
  const online = {
    id: 'serial-g2', path: 'COM3', stableId: 'PNP-G2', sessionType: 'serial',
    state: 'open', presence: 'online', reachability: 'online', interfacePresence: 'online',
  };
  const first = service.observeSession({ projectKey: PROJECT, session: online, at: T0 });
  assert.equal(first.binding, 'ambiguous');
  assert.equal(first.present, true);
  assert.equal(first.reachability, 'online');
  assert.equal(first.generation, 1);
  service.bindDevice({ scope: SCOPE, deviceId: 'board-1', endpointIds: ['serial:PNP-G2'], userConfirmed: true, at: T0 });

  // 烧录挂起：interface presence=suspended、reachable 未知，但端点仍 present；不是断连，也不改绑定。
  const suspended = service.observeSession({
    projectKey: PROJECT,
    session: { ...online, presence: 'suspended', reachability: 'unknown', interfacePresence: 'suspended' },
    at: T0 + 10,
  });
  assert.equal(suspended.present, true);
  assert.equal(suspended.reachability, 'unknown');
  assert.equal(suspended.binding, 'confirmed');
  assert.equal(suspended.generation, 1);

  // 明确离线：reachability/interface/binding 各自落 offline；generation 递增等待复核。
  const offline = service.observeSession({
    projectKey: PROJECT,
    session: { ...online, presence: 'offline', reachability: 'offline', interfacePresence: 'offline' },
    at: T0 + 20,
  });
  assert.equal(offline.present, false);
  assert.equal(offline.reachability, 'offline');
  assert.equal(offline.binding, 'offline');
});
