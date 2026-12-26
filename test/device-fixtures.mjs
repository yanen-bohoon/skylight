/**
 * 批次 1A 的无设备夹具：五类单板观察状态。
 *
 * 这些夹具**不打开任何探针、不读写任何串口、不接触真实数据目录**：它们在内存里
 * 造 Device / Endpoint / StateProjection，覆盖上位 §8 批次 1 的五类显示状态：
 *
 * | 夹具 | 接口在线 | 探针可用 | 目标可达 | CPU | 说明 |
 * |---|---|---|---|---|---|
 * | `no-probe` | online | absent | unknown | unknown | 只有串口，没有探针 |
 * | `probe-only` | offline | available | absent | unknown | 独立 ST-Link，无目标 |
 * | `running` | online | available | reachable | running | 真实运行 |
 * | `paused` | online | available | reachable | halted | 已暂停 |
 * | `disconnected` | unknown | unknown | unknown | unknown | 断线，保留最后观测 |
 *
 * `probe-only` 的夹具会**故意**尝试记 `cpu:halted`：投影必须把它压回 `unknown`
 * （原因 `target-absent`），证明「目标未接不得报 halted」是结构性保证，不是文案约定。
 */

import { createDeviceService } from '../host/device-service.js';

export const FIXTURE_PROJECT = 'fixture-project';
export const FIXTURE_DEVICE_ID = 'fixture-board';
export const FIXTURE_T0 = 1_760_000_000_000;
export const FIXTURE_SCOPE = Object.freeze({ level: 'project', projectKey: FIXTURE_PROJECT });

export const FIXTURE_NAMES = Object.freeze(['no-probe', 'probe-only', 'running', 'paused', 'disconnected']);

function makeService() {
  const service = createDeviceService({ now: () => FIXTURE_T0 });
  service.addDevice({
    projectKey: FIXTURE_PROJECT,
    deviceId: FIXTURE_DEVICE_ID,
    alias: 'NUCLEO（夹具）',
    identityEvidence: [
      { kind: 'device-identity', value: 'BOARD-FIXTURE-1', source: 'fixture', observedAt: FIXTURE_T0 },
    ],
    createdAt: FIXTURE_T0,
  });
  return service;
}

function serialEndpoint(service, { present = true, binding = 'candidate', observedAt = FIXTURE_T0 } = {}) {
  return service.addEndpoint({
    projectKey: FIXTURE_PROJECT,
    endpointId: 'serial:PNP-FIXTURE',
    kind: 'serial',
    locator: 'COM11',
    generation: 1,
    binding,
    deviceId: FIXTURE_DEVICE_ID,
    bindingEvidence: [
      { kind: 'pnp', value: 'PNP-FIXTURE', source: 'fixture', observedAt },
      { kind: 'session-port', value: 'COM11', source: 'fixture', observedAt },
    ],
    present,
    observedAt,
    source: 'fixture',
  });
}

function probeEndpoint(service, { present = true, binding = 'candidate', observedAt = FIXTURE_T0 } = {}) {
  return service.addEndpoint({
    projectKey: FIXTURE_PROJECT,
    endpointId: 'probe:STLINK-FIXTURE',
    kind: 'probe',
    locator: 'ST-Link #1',
    generation: 1,
    binding,
    deviceId: FIXTURE_DEVICE_ID,
    bindingEvidence: [
      { kind: 'pnp', value: 'STLINK-FIXTURE', source: 'fixture', observedAt },
      { kind: 'usb-composite', value: 'USB-COMPOSITE-1', source: 'fixture', observedAt },
    ],
    present,
    observedAt,
    source: 'fixture',
  });
}

function observeCommon(service, { interfaceValue, probeValue, targetValue, firmwareReason = 'no-firmware-evidence', occupancy = 'idle', at = FIXTURE_T0 }) {
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'interface',
    value: interfaceValue,
    source: 'fixture:session',
    observedAt: at,
  });
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'probe',
    value: probeValue,
    source: 'fixture:probe',
    observedAt: at,
  });
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'target',
    value: targetValue,
    source: 'fixture:probe',
    observedAt: at,
    unavailableReason: targetValue === 'unknown' ? 'no-target-observation' : null,
  });
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'firmware',
    value: 'unknown',
    source: 'fixture:host',
    observedAt: at,
    unavailableReason: firmwareReason,
  });
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'occupancy',
    value: occupancy,
    source: 'fixture:host',
    observedAt: at,
  });
}

function buildNoProbe() {
  const service = makeService();
  serialEndpoint(service);
  service.bindDevice({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    endpointIds: ['serial:PNP-FIXTURE'],
    userConfirmed: true,
    at: FIXTURE_T0,
  });
  observeCommon(service, { interfaceValue: 'online', probeValue: 'absent', targetValue: 'unknown' });
  // 没有探针时维持 unknown（不是 halted）。
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'cpu',
    value: 'unknown',
    source: 'fixture:probe',
    observedAt: FIXTURE_T0,
    unavailableReason: 'no-probe',
  });
  return service;
}

function buildProbeOnly() {
  const service = makeService();
  probeEndpoint(service);
  observeCommon(service, { interfaceValue: 'offline', probeValue: 'available', targetValue: 'absent' });
  // 故意尝试报 halted：目标 absent，投影必须压回 unknown。
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'cpu',
    value: 'halted',
    source: 'fixture:probe',
    observedAt: FIXTURE_T0,
  });
  return service;
}

function buildRunning({ paused = false } = {}) {
  const service = makeService();
  serialEndpoint(service);
  probeEndpoint(service);
  service.bindDevice({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    endpointIds: ['serial:PNP-FIXTURE', 'probe:STLINK-FIXTURE'],
    userConfirmed: true,
    at: FIXTURE_T0,
  });
  observeCommon(service, { interfaceValue: 'online', probeValue: 'available', targetValue: 'reachable', occupancy: paused ? 'busy' : 'idle' });
  service.observeAxis({
    scope: FIXTURE_SCOPE,
    deviceId: FIXTURE_DEVICE_ID,
    axis: 'cpu',
    value: paused ? 'halted' : 'running',
    source: 'fixture:probe',
    observedAt: FIXTURE_T0,
  });
  return service;
}

function buildDisconnected() {
  const service = buildRunning();
  service.disconnectDevice({ scope: FIXTURE_SCOPE, deviceId: FIXTURE_DEVICE_ID, at: FIXTURE_T0 + 2000 });
  return service;
}

const BUILDERS = Object.freeze({
  'no-probe': buildNoProbe,
  'probe-only': buildProbeOnly,
  running: () => buildRunning(),
  paused: () => buildRunning({ paused: true }),
  disconnected: buildDisconnected,
});

/**
 * 造一个夹具。
 *
 * @param {string} name 五类之一
 * @param {{ now?: number }} [options] 快照时刻（断线夹具用 T0+3000 看最后观测）
 * @returns {{ name: string, service: object, scope: object, deviceId: string, snapshot: () => object }}
 */
export function createStateFixture(name, { now = FIXTURE_T0 + 500 } = {}) {
  const builder = BUILDERS[name];
  if (typeof builder !== 'function') throw new TypeError(`unknown fixture ${String(name)}`);
  const service = builder();
  const snapshot = () => service.deviceState({ scope: FIXTURE_SCOPE, deviceId: FIXTURE_DEVICE_ID, now });
  return { name, service, scope: FIXTURE_SCOPE, deviceId: FIXTURE_DEVICE_ID, snapshot };
}

/** 五类全造一遍。 */
export function createAllStateFixtures(options) {
  return Object.fromEntries(FIXTURE_NAMES.map((name) => [name, createStateFixture(name, options)]));
}
