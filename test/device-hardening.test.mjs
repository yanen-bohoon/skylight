import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeviceService } from '../host/device-service.js';
import { SerialLogService } from '../host/serial-service.js';
import { createHostServices } from '../app/services.mjs';
import { GLOBAL_SCOPE } from '../host/project-scope.js';

const PROJECT = 'project-a';
const SCOPE = Object.freeze({ level: 'project', projectKey: PROJECT });
const T0 = 1_760_000_000_000;

function makeService() {
  const service = createDeviceService({ now: () => T0 });
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-1',
    alias: 'NUCLEO',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  return service;
}

function observeHealthyAxes(service, deviceId = 'board-1', at = T0) {
  service.observeAxis({ scope: SCOPE, deviceId, axis: 'probe', value: 'available', source: 'test', observedAt: at });
  service.observeAxis({ scope: SCOPE, deviceId, axis: 'target', value: 'reachable', source: 'test', observedAt: at });
}

/* ─────────────────────────── N1：addEndpoint 不能无证据 confirmed ─────────────────────────── */

test('N1: addEndpoint confirmed requires evidence (user binding or matching device-identity), else downgraded', () => {
  const service = makeService();

  const bare = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-1',
    kind: 'serial',
    locator: 'COM3',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'session-port', value: 'COM3' }, { kind: 'pnp', value: 'PNP-1' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(bare.binding, 'candidate', '无证据的 confirmed 必须降级为 candidate');
  const denied = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(denied.binding, 'candidate');
  assert.equal(denied.control.allowed, false);
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/ambiguous',
  );

  const mismatch = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-2',
    kind: 'serial',
    locator: 'COM4',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'device-identity', value: 'OTHER-ID' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(mismatch.binding, 'candidate', '不匹配的 device-identity 不能 confirmed');

  const byIdentity = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-3',
    kind: 'serial',
    locator: 'COM5',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(byIdentity.binding, 'confirmed', '匹配设备身份证据可以 confirmed');

  const byUser = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-4',
    kind: 'serial',
    locator: 'COM6',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'user-binding', value: 'board-1', source: 'user' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(byUser.binding, 'confirmed', '用户明确绑定线索可以 confirmed');
});

/* ─────────────────────────── N2：device-identity 线索冲突 → ambiguous ─────────────────────────── */

test('N2: conflicting device-identity clues or multi-device identity match resolve to ambiguous', () => {
  const service = makeService();
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-2',
    alias: '第二块',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-2', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });

  const conflict = service.observeEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:CONFLICT',
    kind: 'serial',
    locator: 'COM7',
    bindingEvidence: [
      { kind: 'device-identity', value: 'BOARD-ID-1' },
      { kind: 'device-identity', value: 'BOARD-ID-2' },
    ],
    present: true,
    observedAt: T0,
  });
  assert.equal(conflict.binding, 'ambiguous', '多个不同 device-identity 值必须 ambiguous');
  assert.equal(conflict.deviceId, null);

  const single = service.observeEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:SINGLE',
    kind: 'serial',
    locator: 'COM8',
    bindingEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(single.binding, 'confirmed');
  assert.equal(single.deviceId, 'board-1');

  // 两台设备共享同一身份值：匹配到多台必须 ambiguous，不能取第一台。
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-dup-a',
    identityEvidence: [{ kind: 'device-identity', value: 'DUP-ID', observedAt: T0 }],
  });
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-dup-b',
    identityEvidence: [{ kind: 'device-identity', value: 'DUP-ID', observedAt: T0 }],
  });
  const duplicated = service.observeEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:DUP',
    kind: 'serial',
    locator: 'COM9',
    bindingEvidence: [{ kind: 'device-identity', value: 'DUP-ID' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(duplicated.binding, 'ambiguous', '多台设备共享身份值必须 ambiguous');
  assert.equal(duplicated.deviceId, null);

  // bindDevice 带冲突证据也不能 confirmed。
  service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:BIND-CONFLICT',
    kind: 'serial',
    locator: 'COM10',
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'session-port', value: 'COM10' }],
    present: true,
    observedAt: T0,
  });
  const bound = service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:BIND-CONFLICT'],
    evidence: [
      { kind: 'device-identity', value: 'BOARD-ID-1' },
      { kind: 'device-identity', value: 'BOARD-ID-2' },
    ],
    at: T0,
  });
  assert.equal(bound.endpoints[0].binding, 'ambiguous');
});

/* ─────────── 返工 B1：R1/R2/R3（device-identity 冲突/多匹配不得被用户绑定绕过） ─────────── */

function makeConflictService() {
  const service = makeService();
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-2',
    alias: '第二块',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-2', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-dup-a',
    identityEvidence: [{ kind: 'device-identity', value: 'DUP-ID', observedAt: T0 }],
  });
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-dup-b',
    identityEvidence: [{ kind: 'device-identity', value: 'DUP-ID', observedAt: T0 }],
  });
  return service;
}

test('R1: bindDevice(userConfirmed) cannot override an endpoint device-identity conflict', () => {
  const service = makeConflictService();
  const observed = service.observeEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:R1',
    kind: 'serial',
    locator: 'COM11',
    bindingEvidence: [
      { kind: 'device-identity', value: 'BOARD-ID-1' },
      { kind: 'device-identity', value: 'BOARD-ID-2' },
    ],
    present: true,
    observedAt: T0,
  });
  assert.equal(observed.binding, 'ambiguous');
  assert.equal(observed.deviceId, null);

  const bound = service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:R1'],
    userConfirmed: true,
    at: T0,
  });
  assert.equal(bound.endpoints[0].binding, 'ambiguous', '用户确认不能盖过端点既有冲突线索');
  assert.equal(bound.endpoints[0].deviceId, null);
  const state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.control.allowed, false);
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/ambiguous',
  );
});

test('R2: addEndpoint confirmed + user-binding cannot override conflicting device-identity clues', () => {
  const service = makeConflictService();
  const endpoint = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:R2',
    kind: 'serial',
    locator: 'COM12',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [
      { kind: 'user-binding', value: 'board-1', source: 'user' },
      { kind: 'device-identity', value: 'BOARD-ID-1' },
      { kind: 'device-identity', value: 'BOARD-ID-2' },
    ],
    present: true,
    observedAt: T0,
  });
  assert.equal(endpoint.binding, 'ambiguous', '先判冲突，再判用户绑定线索');
  assert.equal(endpoint.deviceId, null);
  const state = service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.control.allowed, false);
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/ambiguous',
  );
});

test('R3: bindDevice with a single identity value shared by two devices is ambiguous at bind time', () => {
  const service = makeConflictService();
  service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:R3',
    kind: 'serial',
    locator: 'COM13',
    binding: 'candidate',
    deviceId: null,
    bindingEvidence: [{ kind: 'session-port', value: 'COM13' }],
    present: true,
    observedAt: T0,
  });
  const bound = service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-dup-a',
    endpointIds: ['serial:R3'],
    evidence: [{ kind: 'device-identity', value: 'DUP-ID' }],
    at: T0,
  });
  assert.equal(bound.endpoints[0].binding, 'ambiguous', '多台设备共享同一身份值必须在绑定时就 ambiguous');
  assert.equal(bound.endpoints[0].deviceId, null);
  const beforeControl = service.deviceState({ scope: SCOPE, deviceId: 'board-dup-a', now: T0 });
  assert.equal(beforeControl.control.allowed, false, '不能先写 confirmed 再等 requireControl 降级');
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-dup-a', now: T0 }),
    (error) => error.code === 'device/ambiguous',
  );
});

/* ─────────────────────────── M6：requireControl 复核绑定证据 ─────────────────────────── */

test('M6: requireControl rejects and downgrades a confirmed endpoint once its identity evidence stops being unique', () => {
  const service = makeService();
  const endpoint = service.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:M6',
    kind: 'serial',
    locator: 'COM14',
    binding: 'confirmed',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1' }],
    present: true,
    observedAt: T0,
  });
  assert.equal(endpoint.binding, 'confirmed');
  observeHealthyAxes(service);
  assert.equal(service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

  // 第二台设备后来出现并共享同一身份值：confirmed 的证据不再唯一。
  service.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-shadow',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', observedAt: T0 }],
  });
  assert.throws(
    () => service.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/ambiguous' && error.details?.reason === 'identity-conflict',
  );
  const listed = service.listDevices({ scope: SCOPE, now: T0 });
  const downgraded = listed.unboundEndpoints.find((item) => item.endpointId === 'serial:M6');
  assert.ok(downgraded, '复核失败后端点应降级为未绑定');
  assert.equal(downgraded.binding, 'ambiguous');
  assert.equal(downgraded.deviceId, null);
  assert.equal(service.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 }).control.allowed, false);
});

/* ─────────────────────────── N3：隐式断连 + requireControl 复核 ─────────────────────────── */

class CollectingSession {
  constructor(options) {
    this.options = options;
    this.state = 'disconnected';
  }

  async open() {
    this.state = 'connected';
    return this;
  }

  async close() {
    this.state = 'disconnected';
  }

  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      stableId: this.options.stableId,
    };
  }

  getState() {
    return this.state;
  }

  subscribe() {
    return () => {};
  }
}

test('G2 N3: session close is only an observation boundary and does not fabricate physical offline', async () => {
  const serial = new SerialLogService({
    createSession: (options) => new CollectingSession(options),
    now: () => T0,
  });
  const devices = makeService();
  devices.attachSessionService(serial);

  const opened = await serial.open({
    path: 'COM7',
    baudRate: 115200,
    stableId: 'PNP-7',
    projectKey: PROJECT,
  });
  const sessionId = opened.getInfo().id;
  const listed = serial.listSessions({ scope: GLOBAL_SCOPE });
  const endpoint = devices.observeSession({ projectKey: PROJECT, session: listed[0], at: T0 });
  assert.equal(endpoint.endpointId, 'serial:PNP-7');
  devices.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-7'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(devices);
  assert.equal(devices.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

  await serial.close(sessionId, { scope: GLOBAL_SCOPE });

  const state = devices.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.binding, 'confirmed', 'session-closed 不得伪造设备离线');
  assert.equal(state.control.allowed, true);
  assert.ok(state.endpoints.every((item) => item.present === true && item.binding === 'confirmed'));
  assert.equal(state.axes.target.value, 'reachable', 'session-closed 不清六轴');
  assert.equal(state.axes.cpu.value, 'unknown');
  await serial.dispose();
});

test('G2 N3: list absence is observation boundary; presence offline disconnects; reconnect increments generation', () => {
  const devices = makeService();
  const online = {
    id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A',
    state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online',
    generation: 1,
  };
  devices.observeSession({ projectKey: PROJECT, session: online, at: T0 });
  devices.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(devices);
  assert.equal(devices.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

  // 名单里不再有这条会话只是 session-closed 观测边界，不得伪造物理离线或清六轴。
  const absent = devices.deviceState({ scope: SCOPE, deviceId: 'board-1', sessions: [], now: T0 + 100 });
  assert.equal(absent.binding, 'confirmed');
  assert.equal(absent.control.allowed, true);
  assert.equal(absent.axes.target.value, 'reachable');
  assert.ok(absent.endpoints.every((endpoint) => endpoint.present === true && endpoint.binding === 'confirmed'));

  // presence offline（会话还在表里但设备已断）：明确物理离线才失效。
  const devices2 = makeService();
  devices2.observeSession({ projectKey: PROJECT, session: online, at: T0 });
  devices2.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(devices2);
  const offline = devices2.deviceState({
    scope: SCOPE,
    deviceId: 'board-1',
    sessions: [{
      ...online,
      presence: 'offline', interfacePresence: 'offline', reachability: 'offline', generation: 2,
    }],
    now: T0 + 100,
  });
  assert.equal(offline.binding, 'offline');
  assert.equal(offline.axes.target.value, 'unknown');
  assert.equal(offline.axes.target.unavailableReason, 'session-offline');

  // 重新出现：generation+1，旧用户确认失效降级 candidate。
  const reconnected = devices2.deviceState({
    scope: SCOPE,
    deviceId: 'board-1',
    sessions: [{
      ...online,
      id: 'serial-log-2', path: 'COM4', presence: 'online', interfacePresence: 'online',
      reachability: 'online', generation: 3,
    }],
    now: T0 + 200,
  });
  assert.equal(reconnected.endpoints[0].generation, 2);
  assert.equal(reconnected.endpoints[0].binding, 'candidate', '断连后重现必须复核旧绑定');
  assert.equal(reconnected.control.allowed, false);
});

test('N3: requireControl re-checks generation and target reachability before allowing control', () => {
  const devices = makeService();
  devices.observeSession({
    projectKey: PROJECT,
    session: {
      id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A',
      state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online',
      generation: 1,
    },
    at: T0,
  });
  devices.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(devices);

  assert.equal(devices.requireControl({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointId: 'serial:PNP-A',
    generation: 1,
    now: T0,
  }).binding, 'confirmed');

  // 重新枚举到 generation 2 并重新确认。
  devices.observeSession({
    projectKey: PROJECT,
    session: {
      id: 'serial-log-2', path: 'COM4', stableId: 'PNP-A',
      state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online',
      generation: 2,
    },
    at: T0 + 1000,
  });
  devices.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0 + 1000,
  });
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'probe', value: 'available', source: 'test', observedAt: T0 + 1000 });
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'target', value: 'reachable', source: 'test', observedAt: T0 + 1000 });

  assert.throws(
    () => devices.requireControl({
      scope: SCOPE,
      deviceId: 'board-1',
      endpointId: 'serial:PNP-A',
      generation: 1,
      now: T0 + 1000,
    }),
    (error) => error.code === 'device/stale' && error.details?.reason === 'generation-mismatch',
  );
  assert.equal(devices.requireControl({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointId: 'serial:PNP-A',
    generation: 2,
    now: T0 + 1000,
  }).binding, 'confirmed');

  // target absent → 拒绝（device/target-absent）。
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'target', value: 'absent', source: 'test', observedAt: T0 + 1100 });
  assert.throws(
    () => devices.requireControl({ scope: SCOPE, deviceId: 'board-1', generation: 2, now: T0 + 1100 }),
    (error) => error.code === 'device/target-absent',
  );

  // target 可达但已过期（unknown/stale）→ 拒绝（device/stale）。
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-1', axis: 'target', value: 'reachable', source: 'test', observedAt: T0 + 2000 });
  assert.throws(
    () => devices.requireControl({ scope: SCOPE, deviceId: 'board-1', generation: 2, now: T0 + 8000 }),
    (error) => error.code === 'device/stale',
  );

  // target 从未观测 → unknown，同样不能放行。
  const fresh = makeService();
  fresh.observeSession({
    projectKey: PROJECT,
    session: {
      id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A',
      state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online',
      generation: 1,
    },
    at: T0,
  });
  fresh.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  assert.throws(
    () => fresh.requireControl({ scope: SCOPE, deviceId: 'board-1', now: T0 }),
    (error) => error.code === 'device/stale',
  );
});

test('N3: serial presence offline event (session still listed) implicitly disconnects the device', async () => {
  class StatefulSession extends CollectingSession {
    constructor(options) {
      super(options);
      this.listener = null;
    }

    subscribe(listener) {
      this.listener = listener;
      return () => { this.listener = null; };
    }

    emitState(state) {
      this.state = state;
      this.listener?.({ type: 'state', state });
    }
  }
  let created = null;
  const serial = new SerialLogService({
    createSession: (options) => {
      created = new StatefulSession(options);
      return created;
    },
    now: () => T0,
  });
  // 生产组合根会注入事件总线；#onSessionState 依赖已发布投影存在才转 presence。
  serial.setEvents({ publish() {} });
  const devices = makeService();
  devices.attachSessionService(serial);
  const opened = await serial.open({ path: 'COM7', baudRate: 115200, stableId: 'PNP-7', projectKey: PROJECT });
  const listed = serial.listSessions({ scope: GLOBAL_SCOPE });
  devices.observeSession({ projectKey: PROJECT, session: listed[0], at: T0 });
  devices.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-7'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(devices);
  assert.equal(devices.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

  // 会话仍在表里，但串口掉线（reconnecting → presence offline）。
  created.emitState('reconnecting');

  const state = devices.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
  assert.equal(state.binding, 'offline');
  assert.equal(state.control.allowed, false);
  assert.equal(state.axes.target.value, 'unknown');
  assert.equal(state.axes.target.lastObservation.value, 'reachable');
  await serial.close(opened.getInfo().id, { scope: GLOBAL_SCOPE });
  await serial.dispose();
});

/* ─────────── 返工非阻断：present 口径统一（ambiguous 断开、suspended 保持在线） ─────────── */

test('N3: presence ambiguity disconnects the device, suspended is still present (list-sync口径)', () => {
  const online = {
    id: 'serial-log-1', path: 'COM3', stableId: 'PNP-A',
    state: 'open', presence: 'online', channelState: 'open', reachability: 'online', interfacePresence: 'online',
    generation: 1,
  };
  const service = makeService();
  service.observeSession({ projectKey: PROJECT, session: online, at: T0 });
  service.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(service);

  const ambiguous = service.deviceState({
    scope: SCOPE,
    deviceId: 'board-1',
    sessions: [{ ...online, presence: 'ambiguous', interfacePresence: 'ambiguous', reachability: 'ambiguous' }],
    now: T0 + 100,
  });
  assert.equal(ambiguous.binding, 'offline');
  assert.equal(ambiguous.control.allowed, false);
  assert.equal(ambiguous.axes.target.value, 'unknown');
  assert.equal(ambiguous.axes.target.unavailableReason, 'session-ambiguous');
  assert.ok(ambiguous.endpoints.every((endpoint) => endpoint.present === false && endpoint.binding === 'offline'));

  const suspendedService = makeService();
  suspendedService.observeSession({ projectKey: PROJECT, session: online, at: T0 });
  suspendedService.bindDevice({
    scope: SCOPE,
    deviceId: 'board-1',
    endpointIds: ['serial:PNP-A'],
    userConfirmed: true,
    at: T0,
  });
  observeHealthyAxes(suspendedService);
  const suspended = suspendedService.deviceState({
    scope: SCOPE,
    deviceId: 'board-1',
    sessions: [{ ...online, presence: 'suspended', interfacePresence: 'suspended', reachability: 'unknown' }],
    now: T0 + 100,
  });
  assert.equal(suspended.binding, 'confirmed', 'flashing/resuming 的 suspended 不是断连');
  assert.equal(suspended.control.allowed, true);
  assert.equal(suspended.endpoints[0].present, true);
  assert.equal(suspended.axes.target.value, 'reachable');
});

/* ─────────── 返工 M7：生产组合根真的把会话关闭事件接到设备模型 ─────────── */

test('M7: createHostServices keeps session close as observation boundary, not device offline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'device-composition-'));
  let services = null;
  try {
    services = createHostServices({
      dataDir: path.join(root, 'data'),
      logsDir: path.join(root, 'logs'),
      now: () => T0,
      warn: () => {},
    });
    services.sessions.createSession = (options) => new CollectingSession(options);
    services.devices.addDevice({
      projectKey: PROJECT,
      deviceId: 'board-1',
      alias: 'NUCLEO',
      identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', source: 'test', observedAt: T0 }],
      createdAt: T0,
    });

    const opened = await services.sessions.open({
      path: 'COM-COMP',
      baudRate: 115200,
      stableId: 'PNP-COMP',
      projectKey: PROJECT,
    });
    const listed = services.sessions.listSessions({ scope: GLOBAL_SCOPE });
    services.devices.observeSession({ projectKey: PROJECT, session: listed[0], at: T0 });
    services.devices.bindDevice({
      scope: SCOPE,
      deviceId: 'board-1',
      endpointIds: ['serial:PNP-COMP'],
      userConfirmed: true,
      at: T0,
    });
    observeHealthyAxes(services.devices);
    assert.equal(services.devices.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 }).binding, 'confirmed');

    await services.sessions.close(opened.getInfo().id, { scope: GLOBAL_SCOPE });

    const state = services.devices.deviceState({ scope: SCOPE, deviceId: 'board-1', now: T0 });
    assert.equal(state.binding, 'confirmed', 'session-closed 是观测边界，不置 offline/不清六轴');
    assert.equal(state.control.allowed, true);
    assert.ok(state.endpoints.every((endpoint) => endpoint.present === true && endpoint.binding === 'confirmed'));
    assert.equal(state.axes.target.value, 'reachable');
  } finally {
    await services?.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
});
