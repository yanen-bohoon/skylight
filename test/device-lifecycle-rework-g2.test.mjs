import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { DeviceEvidenceService, deriveTimelineCycles } from '../host/device-evidence.js';
import { createDeviceService } from '../host/device-service.js';

const PROJECT = 'project-g2';
const SCOPE = Object.freeze({ level: 'project', projectKey: PROJECT });
const STABLE = 'USB\\VID_303A&PID_1001\\G2-DEVICE';
const T0 = 1_760_000_100_000;

/**
 * 硬件边界的脚本会话：真实 SerialLogService 在上面走 open/close/状态帧/日志行，
 * 事件全部由生产服务经真实订阅链路送达 DeviceEvidenceService / DeviceService。
 */
class ScriptedSerialSession {
  constructor(options, { initialGeneration = 0 } = {}) {
    this.options = options;
    this.generation = initialGeneration;
    this.state = 'disconnected';
    this.listeners = new Set();
  }

  getGeneration() { return this.generation; }

  getState() { return this.state; }

  getInfo() {
    return {
      id: this.options.id,
      path: this.options.path,
      baudRate: this.options.baudRate,
      stableId: this.options.stableId,
      state: this.state,
      generation: this.generation,
    };
  }

  getIdentity() {
    return {
      id: this.options.id,
      path: this.options.path,
      stableId: this.options.stableId,
      state: this.state,
      generation: this.generation,
    };
  }

  subscribe(listener) {
    this.listeners.add(listener);
    listener({ type: 'snapshot', session: this.getInfo(), lines: [] });
    return () => this.listeners.delete(listener);
  }

  async open() {
    this.generation += 1;
    this.state = 'connected';
    return this;
  }

  async close() {
    this.generation += 1;
    this.state = 'disconnected';
  }

  emitRawState(frame) {
    for (const listener of [...this.listeners]) {
      listener({ type: 'state', ...frame });
    }
  }

  emitState({ state, generation = this.generation, ...rest }) {
    this.state = state;
    this.emitRawState({ state, generation, ...rest });
  }

  emitLines(lines, generation = this.generation) {
    for (const listener of [...this.listeners]) {
      listener({
        type: 'data',
        lines: lines.map((text) => ({ text, hostTime: T0 })),
      });
    }
  }
}

function makeHarness({ initialGeneration = 0 } = {}) {
  const events = [];
  const timeline = {
    appendBestEffort(projectKey, deviceId, input) {
      const event = {
        seq: events.length + 1,
        at: input.at ?? new Date(T0 + events.length).toISOString(),
        projectKey,
        deviceId,
        ...input,
      };
      events.push(event);
      return { ok: true, event };
    },
    async flush() {},
  };
  const registry = new SessionRegistry();
  const sessions = [];
  const service = new SerialLogService({
    registry,
    createSession: (options) => {
      const session = new ScriptedSerialSession(options, { initialGeneration });
      sessions.push(session);
      return session;
    },
    now: () => T0,
    discoveryScanIntervalMs: 0,
  });
  const evidence = new DeviceEvidenceService({ timeline, sessions: service, now: () => T0 });
  return { events, timeline, registry, service, evidence, sessions, session: () => sessions.at(-1) };
}

test('G2 real path: future generation end is protocol-rejected; close carries pre-close generation', async () => {
  const { events, registry, service, evidence, session } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  const binding = service.operationBindingOf(id, { scope: GLOBAL_SCOPE });
  assert.equal(binding.generation, 2, 'open 观测到的真实代次进入注册表/DevSession');
  assert.equal(registry.devSessionIndex.devSession(id).state, 'active');
  assert.deepEqual(events.map((event) => event.kind), ['online']);

  const endEvents = [];
  service.onSessionEnd((event) => endEvents.push(event));

  // 模拟未来代次：会话对外报告 gen99，但注册表权威仍为 gen2；服务 close 不推进权威。
  session().generation = 99;
  await service.close(id, { scope: GLOBAL_SCOPE });
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0].generation, 99, '关闭事件保留关闭前观测代次（不是 close 内部 +1）');
  assert.equal(session().getGeneration(), 100, '会话自身 close 仍会 +1 取消在飞恢复任务');
  assert.deepEqual(
    events.map((event) => event.kind),
    ['online'],
    'future generation 的 close 是协议错误，必须拒绝且不伪造 session-closed',
  );
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: close generation is captured before close increments; old close cannot mark new generation', async () => {
  const { events, service, evidence } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  const endEvents = [];
  service.onSessionEnd((event) => endEvents.push(event));
  await service.close(id, { scope: GLOBAL_SCOPE });
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0].generation, 2, 'endDetail 取关闭前真实代次，不得靠 close 的 gen+1 落盘');
  assert.equal(opened.getGeneration(), 3);
  assert.deepEqual(events.map((event) => event.kind), ['online', 'session-closed']);
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: future generation line/presence is rejected while real offline at current generation is kept', async () => {
  const { events, service, evidence, session } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 2);
  assert.deepEqual(events.map((event) => event.kind), ['online']);

  // 会话对外报告未来代次 99，但权威代次仍为 2：日志行协议错误必须丢弃。
  session().generation = 99;
  session().emitLines(['ESP-ROM:esp32s3-20210327']);
  assert.deepEqual(events.map((event) => event.kind), ['online'], '未来代次日志行不得写入时间线');

  // 回到当前代次 2 的真实离线帧：必须被接受，不能被未来代次污染后当陈旧事件丢掉。
  session().generation = 2;
  session().emitState({ state: 'waiting-device', generation: 2 });
  assert.deepEqual(events.map((event) => event.kind), ['online', 'offline']);

  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: stale state frame is dropped by registry generation guard', async () => {
  const { events, service, evidence, session } = makeHarness({ initialGeneration: 0 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 1);
  const presence = [];
  service.onSessionPresence((event) => presence.push(event));

  // 真实推进到代次 2。
  session().generation = 2;
  session().emitState({ state: 'connected', generation: 2 });
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 2);

  // 迟到旧代次帧：不得发布 presence，也不得改写投影/证据时间线。
  session().emitRawState({ state: 'waiting-device', generation: 1 });
  assert.equal(presence.length, 0, '旧代次状态帧必须被注册表代次守卫丢弃');
  assert.deepEqual(events.map((event) => event.kind), ['online']);
  assert.equal(service.getSession(id, { scope: GLOBAL_SCOPE }).getState(), 'connected');
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: open and state frames advance Channel generation and DevSession lifecycle', async () => {
  const { registry, service, evidence, session } = makeHarness({ initialGeneration: 0 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  const binding = service.operationBindingOf(id, { scope: GLOBAL_SCOPE });
  assert.equal(binding.generation, 1, 'announceOpened 把真实代次同步进 Channel/DevSession');
  assert.equal(typeof binding.targetDeviceId, 'string');
  assert.ok(binding.targetDeviceId.length > 0, '强身份会话的 targetDeviceId 不得恒为 null');
  assert.equal(registry.devSessionIndex.devSession(id).state, 'active');
  assert.equal(registry.devSessionIndex.channel(binding.channelId).generation, 1);

  // 状态帧推进代次：注册表/Channel/DevSession 必须同步，而不是停留在旧代次。
  session().generation = 3;
  session().emitState({ state: 'connected', generation: 3 });
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 3);
  assert.equal(registry.devSessionIndex.devSession(id).generation, 3);
  assert.equal(registry.devSessionIndex.channel(binding.channelId).generation, 3);
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: session-closed observation boundary keeps DeviceService confirmed and axes intact', async () => {
  const { service, evidence } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  const devices = createDeviceService({ now: () => T0 });
  const dispose = devices.attachSessionService(service);
  devices.addDevice({
    projectKey: PROJECT, deviceId: 'board-g2', alias: 'G2',
    identityEvidence: [{ kind: 'device-identity', value: STABLE, source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  const endpoint = devices.observeSession({
    projectKey: PROJECT, session: service.listSessions({ scope: GLOBAL_SCOPE })[0], at: T0,
  });
  devices.bindDevice({
    scope: SCOPE, deviceId: 'board-g2', endpointIds: [endpoint.endpointId], userConfirmed: true, at: T0,
  });
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-g2', axis: 'probe', value: 'available', source: 'test', observedAt: T0 });
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-g2', axis: 'target', value: 'reachable', source: 'test', observedAt: T0 });
  assert.equal(devices.requireControl({ scope: SCOPE, deviceId: 'board-g2', now: T0 }).binding, 'confirmed');

  await service.close(id, { scope: GLOBAL_SCOPE });
  const state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 });
  assert.equal(state.binding, 'confirmed', 'session-closed 只是观测边界，不置 offline');
  assert.equal(state.control.allowed, true);
  assert.equal(state.axes.target.value, 'reachable', 'session-closed 不清六轴');
  dispose();
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: session-closed observation boundary yields no complete deep-sleep cycle', async () => {
  const { events, service, evidence, session } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  session().emitLines(['I (2900) app: entering deep sleep for 300 seconds']);
  assert.deepEqual(events.map((event) => event.kind), ['online', 'sleep-enter']);
  await service.close(id, { scope: GLOBAL_SCOPE });
  assert.deepEqual(events.map((event) => event.kind), ['online', 'sleep-enter', 'session-closed']);
  const derived = deriveTimelineCycles(events);
  assert.equal(derived.complete, 0);
  assert.equal(derived.wakeups, 0);
  const closed = derived.items.find((item) => item.observationBoundary === true);
  assert.ok(closed, 'session-closed is represented as an observation boundary');
  assert.equal(closed.reason, 'session-closed');
  await evidence.dispose();
  await service.dispose();
});
