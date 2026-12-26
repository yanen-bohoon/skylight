import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SessionRegistry } from '../host/session-registry.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { DeviceEvidenceService, deriveTimelineCycles } from '../host/device-evidence.js';
import { createDeviceService } from '../host/device-service.js';
import { SerialSession } from '../host/serial-session.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';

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

test('G2 real path: close end generation follows registry authority even when session generation drifted', async () => {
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

  // 会话内部代次漂移到未来代次 99，但注册表权威仍为 gen2：close 的 end 代次必须取权威值，
  // 不能拿会话内部漂移值或 close 内部 +1 作为观测事件代次（否则证据层 future 门会丢 session-closed）。
  session().generation = 99;
  await service.close(id, { scope: GLOBAL_SCOPE });
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0].generation, 2, '关闭事件代次取注册表权威 entry.generation');
  assert.equal(session().getGeneration(), 100, '会话自身 close 仍会 +1 取消在飞恢复任务');
  assert.deepEqual(
    events.map((event) => event.kind),
    ['online', 'session-closed'],
    '按权威代次关闭必须正常落 session-closed，不得被 future 门丢弃',
  );
  await evidence.dispose();
  await service.dispose();
});

class G2Transport {
  constructor({ failOpen = false } = {}) {
    this.failOpen = failOpen;
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.closeListener = null;
  }

  async open() {
    if (this.failOpen) throw Object.assign(new Error('reconnect open failed'), { code: 'device/offline' });
    this.opened = true;
  }

  async close() {
    this.closed = true;
  }

  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }

  onError() { return () => {}; }

  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }

  async write() {}

  async setSignals() {}

  emitClose() {
    const listener = this.closeListener;
    this.closeListener = null;
    listener?.();
  }
}

test('G2 real path: open COM7 -> transport close -> failed reconnect presence attempts -> service.close keeps session-closed', async () => {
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
  const transports = [];
  const sessions = [];
  const service = new SerialLogService({
    registry,
    createSession: (options) => {
      const session = new SerialSession({
        ...options,
        resolvePort: async () => ({ path: 'COM7' }),
        transportFactory: () => {
          const transport = new G2Transport({ failOpen: transports.length > 0 });
          transports.push(transport);
          return transport;
        },
      });
      sessions.push(session);
      return session;
    },
    now: () => T0,
    discoveryScanIntervalMs: 0,
  });
  const evidence = new DeviceEvidenceService({ timeline, sessions: service, now: () => T0 });
  const endEvents = [];
  service.onSessionEnd((event) => endEvents.push(event));

  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
    reconnectDelaysMs: [5],
  });
  const id = opened.getInfo().id;
  assert.equal(opened.getGeneration(), 1);
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 1);
  assert.deepEqual(events.map((event) => event.kind), ['online']);

  // 真实 transport close：会话进入 waiting-device，代次推进一次并由状态帧同步到注册表。
  transports[0].emitClose();
  assert.equal(opened.getState(), 'waiting-device');
  assert.equal(opened.getGeneration(), 2);
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 2);

  // 等两次真实 presence 重连失败（旧实现在这里每次静默 +1，把会话内部代次推到 4，
  // 注册表权威仍停在 2，close 的 end 代次随后被证据层 future 门拒绝）。
  const deadline = Date.now() + 3000;
  while (transports.length < 3) {
    if (Date.now() > deadline) throw new Error('timed out waiting for failed presence attempts');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(transports.length >= 3, true);
  assert.equal(opened.getState(), 'waiting-device');
  assert.equal(opened.getGeneration(), 2, '失败的重连探测不得静默推进会话内部代次');
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 2, '注册表权威代次保持在离线帧代次');

  await service.close(id, { scope: GLOBAL_SCOPE });
  assert.equal(endEvents.length, 1);
  assert.equal(endEvents[0].generation, 2, 'close end 代次取注册表权威 entry.generation');
  assert.deepEqual(events.map((event) => event.kind), ['online', 'offline', 'session-closed']);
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

test('G2 real path: line events use registry authority generation while real offline at current generation is kept', async () => {
  const { events, service, evidence, session } = makeHarness({ initialGeneration: 1 });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 2);
  assert.deepEqual(events.map((event) => event.kind), ['online']);
  const lineEvents = [];
  service.onLine((event) => lineEvents.push({
    text: event.line?.text,
    generation: event.generation,
    authorityNow: service.channelGenerationOf(id),
  }));

  // 会话对外报告伪代次 99，但行事件一律按注册表权威代次 2 落盘（不能把会话
  // 实时 generation 当成观测事件代次，否则会被证据层 future 门丢弃或伪造新代次）。
  session().generation = 99;
  session().emitLines(['ESP-ROM:esp32s3-20210327']);
  assert.equal(lineEvents.length, 1);
  assert.equal(lineEvents[0].generation, 2, '行事件代次取注册表权威 entry.generation');
  assert.equal(lineEvents[0].authorityNow, 2);
  assert.deepEqual(events.map((event) => event.kind), ['online', 'boot']);

  // 回到当前代次 2 的真实离线帧：必须被接受，不能被伪代次污染后当陈旧事件丢掉。
  session().generation = 2;
  session().emitState({ state: 'waiting-device', generation: 2 });
  assert.deepEqual(events.map((event) => event.kind), ['online', 'boot', 'offline']);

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


test('G2 observation: per-Channel generation lets a new session gen1 offline clear axes after old gen5', () => {
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT, deviceId: 'board-g2', alias: 'G2',
    identityEvidence: [{ kind: 'device-identity', value: STABLE, source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  const base = {
    path: 'COM7', stableId: STABLE, sessionType: 'serial',
    state: 'open', presence: 'online', reachability: 'online', interfacePresence: 'online',
  };
  const oldOnline = { ...base, id: 'serial-old', generation: 5 };
  const endpoint = devices.observeSession({ projectKey: PROJECT, session: oldOnline, at: T0 });
  devices.bindDevice({
    scope: SCOPE, deviceId: 'board-g2', endpointIds: [endpoint.endpointId], userConfirmed: true, at: T0,
  });
  // 旧会话 gen5 离线：按旧 Channel 自己的代次记录并失效六轴。
  devices.observeSession({
    projectKey: PROJECT,
    session: { ...oldOnline, state: 'waiting-device', presence: 'offline', reachability: 'offline', interfacePresence: 'offline' },
    at: T0 + 1,
  });
  // 旧会话离线后仍有已知 target/probe 轴观测（例如上一次探测结果仍在 TTL 内）。
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-g2', axis: 'probe', value: 'available', source: 'test', observedAt: T0 + 2 });
  devices.observeAxis({ scope: SCOPE, deviceId: 'board-g2', axis: 'target', value: 'reachable', source: 'test', observedAt: T0 + 2 });

  // 新会话是新的 Channel，generation 从 1 开始；它的 offline 断连不得被旧会话 gen5
  // 当成 stale 丢弃（否则轴会留着旧的 target=reachable）。
  const newOnline = { ...base, id: 'serial-new', generation: 1 };
  devices.observeSession({ projectKey: PROJECT, session: newOnline, at: T0 + 3 });
  devices.observeSession({
    projectKey: PROJECT,
    session: { ...newOnline, state: 'waiting-device', presence: 'offline', reachability: 'offline', interfacePresence: 'offline' },
    at: T0 + 4,
  });
  const state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 + 4 });
  assert.equal(state.axes.target.value, 'unknown', '新 Channel 的 gen1 offline 断连必须被接受，不能按旧会话 gen5 判 stale');
  assert.equal(state.axes.probe.value, 'unknown');
  assert.equal(state.binding, 'offline');
});

function realFlashHarness({ onSuspend = null, onProcess = null } = {}) {
  const registry = new SessionRegistry();
  const transports = [];
  const calls = [];
  const service = new SerialLogService({
    registry,
    catalog: { list: async () => [{ path: 'COM7', stableId: STABLE, pnpId: STABLE }] },
    discoveryScanIntervalMs: 0,
    createSession: (options) => {
      const session = new SerialSession({
        ...options,
        resolvePort: async () => ({ path: 'COM7' }),
        transportFactory: () => {
          const transport = new G2Transport();
          transports.push(transport);
          return transport;
        },
      });
      if (onSuspend !== null) {
        const original = session.suspendForFlash.bind(session);
        session.suspendForFlash = async () => {
          const suspended = await original();
          await onSuspend(session, suspended, registry);
          return suspended;
        };
      }
      return session;
    },
    now: () => T0,
  });
  const tool = createSerialFlashTool({
    service,
    processRunner: async (command, args) => {
      calls.push({ command, args: [...args] });
      if (onProcess !== null) return await onProcess(command, args, { calls, registry, service });
      return { exitCode: 0, stdout: 'Chip is ESP32-S3 (revision v0.2)\n', stderr: '' };
    },
    fileSystem: {
      async stat() { return { isFile: () => true, size: 8 }; },
      async readFile() { return Buffer.from('firmware'); },
    },
    resolveEsptool: async () => ({ command: 'stub-esptool', args: ['-m', 'esptool'] }),
    now: () => T0,
  });
  return { registry, transports, calls, service, tool };
}

test('G2 real path: external generation+5 during suspendForFlash returns stale_session, not flash/write-failed', async () => {
  const { registry, calls, service, tool } = realFlashHarness({
    onSuspend: async (session, _suspended, registry) => {
      const before = registry.get(session.getInfo().id, { scope: GLOBAL_SCOPE })?.generation ?? 0;
      // 挂起期间外部把 Channel generation 推进 +5（相对挂起前绑定代次）。
      registry.advanceChannelGeneration(session.getInfo().id, before + 5, { scope: GLOBAL_SCOPE });
    },
  });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 1);

  const result = await tool.execute({
    action: 'erase', devSessionId: id, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'stale_session', 'postLock 抛出的 stale_session 必须原样保留');
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(result.retry.auto, false);
  assert.equal(result.error.details?.reason, 'generation-mismatch');
  assert.equal(calls.length, 0, '锁内失配必须零进程调用');
  await service.dispose();
});

test('G2 real path: probe executed then generation change reports executed:true and outcome unknown', async () => {
  let sessionId = null;
  const { registry, calls, service, tool } = realFlashHarness({
    onProcess: async (_command, args) => {
      if (args.includes('chip_id')) {
        // probe（esptool chip_id）已调用后外部推进 Channel generation。
        registry.advanceChannelGeneration(sessionId, 3, { scope: GLOBAL_SCOPE });
        return { exitCode: 0, stdout: 'Chip is ESP32-S3 (revision v0.2)\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'unexpected write', stderr: '' };
    },
  });
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  sessionId = opened.getInfo().id;
  assert.equal(service.operationBindingOf(sessionId, { scope: GLOBAL_SCOPE }).generation, 1);

  const result = await tool.execute({
    action: 'erase', devSessionId: sessionId, expectedChip: 'esp32-s3',
  }, { scope: SCOPE });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'outcome_unknown');
  assert.equal(result.executed, true, 'esptool 已调用，失配不得报 executed:false');
  assert.equal(result.outcome, 'unknown', '已执行后失配必须是 outcome:unknown，不得报 not-executed');
  assert.equal(result.retry.auto, false);
  assert.equal(result.error.details?.reason, 'post-start-generation-mismatch');
  assert.ok(calls.some((call) => call.args.includes('chip_id')), 'probe 必须实际调用 esptool');
  assert.equal(calls.some((call) => call.args.includes('erase_flash')), false, '失配后不得继续擦写');
  await service.dispose();
});


async function waitUntil(predicate, timeoutMs = 3000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test('G2 real path: same-session gen2 offline -> gen3 reconnect -> gen4 offline updates axes and listDevices stays healthy', async () => {
  const transports = [];
  let failOpen = false;
  const service = new SerialLogService({
    createSession: (options) => new SerialSession({
      ...options,
      resolvePort: async () => ({ path: 'COM7' }),
      transportFactory: () => {
        const transport = new G2Transport({ failOpen });
        transports.push(transport);
        return transport;
      },
    }),
    now: () => T0,
    discoveryScanIntervalMs: 0,
  });
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT, deviceId: 'board-g2', alias: 'G2',
    identityEvidence: [{ kind: 'device-identity', value: STABLE, source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  const dispose = devices.attachSessionService(service);
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT, reconnectDelaysMs: [10],
  });
  const id = opened.getInfo().id;
  const bindAndObserve = () => {
    const listed = service.listSessions({ scope: GLOBAL_SCOPE });
    const current = listed.find((item) => item.id === id) ?? listed[0];
    const endpoint = devices.observeSession({ projectKey: PROJECT, session: current, at: T0 });
    devices.bindDevice({
      scope: SCOPE, deviceId: 'board-g2', endpointIds: [endpoint.endpointId], userConfirmed: true, at: T0,
    });
    devices.observeAxis({
      scope: SCOPE, deviceId: 'board-g2', axis: 'target', value: 'reachable',
      source: 'probe', observedAt: T0, ttlMs: 600000,
    });
  };
  bindAndObserve();
  let state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 });
  assert.equal(state.binding, 'confirmed');
  assert.equal(state.axes.target.value, 'reachable');

  // 首次掉线 gen2：同 Channel 投影按权威代次失效六轴。
  failOpen = true;
  transports[0].emitClose();
  await waitUntil(() => opened.getState() === 'waiting-device', 2000, 'first offline');
  assert.equal(opened.getGeneration(), 2);
  state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 });
  assert.equal(state.binding, 'offline');
  assert.equal(state.axes.target.value, 'unknown', '首次掉线 gen2 后 target 轴必须失效');
  assert.equal(state.endpoints.every((endpoint) => endpoint.binding === 'offline'), true);

  // 重连 gen3：重新观察在线会话与 target=reachable。
  failOpen = false;
  await waitUntil(() => opened.getState() === 'connected' && opened.getGeneration() === 3, 3000, 'reconnect gen3');
  bindAndObserve();
  state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 });
  assert.equal(state.binding, 'confirmed');
  assert.equal(state.axes.target.value, 'reachable', '重连 gen3 后 target 轴恢复 reachable');

  // 二次掉线 gen4：同一 Channel 代次继续前进，必须推进投影并失效六轴，不能抛 future。
  failOpen = true;
  transports.at(-1).emitClose();
  await waitUntil(() => opened.getState() === 'waiting-device' && opened.getGeneration() === 4, 2000, 'second offline gen4');
  state = devices.deviceState({ scope: SCOPE, deviceId: 'board-g2', now: T0 });
  assert.equal(state.binding, 'offline');
  assert.equal(state.endpoints.every((endpoint) => endpoint.binding === 'offline'
    && endpoint.reachability === 'offline' && endpoint.present === false), true);
  assert.equal(state.axes.target.value, 'unknown', '二次掉线 gen4 后 target 轴必须更新为 unknown');

  let listed;
  assert.doesNotThrow(() => {
    listed = devices.listDevices({ scope: SCOPE, sessions: service.listSessions({ scope: GLOBAL_SCOPE }), now: T0 });
  });
  assert.equal(listed.devices.length, 1);
  assert.equal(listed.devices[0].binding, 'offline');
  assert.equal(listed.devices[0].axes.target.value, 'unknown');

  dispose();
  await service.dispose();
});

test('G2 real path: close flushes pre-close tail boot line with authority generation before increment', async () => {
  const transports = [];
  const service = new SerialLogService({
    createSession: (options) => new SerialSession({
      ...options,
      resolvePort: async () => ({ path: 'COM7' }),
      transportFactory: () => {
        const transport = new G2Transport();
        transports.push(transport);
        return transport;
      },
    }),
    now: () => T0,
    discoveryScanIntervalMs: 0,
  });
  const events = [];
  const timeline = {
    appendBestEffort(projectKey, deviceId, input) {
      events.push({ ...input, kind: input.kind });
      return { ok: true, event: input };
    },
    async flush() {},
  };
  const evidence = new DeviceEvidenceService({ timeline, sessions: service, now: () => T0 });
  const lineEvents = [];
  let sessionRef = null;
  service.onLine((event) => lineEvents.push({
    text: event.line?.text,
    generation: event.generation,
    liveGeneration: sessionRef?.getGeneration?.() ?? null,
    authorityNow: service.channelGenerationOf(event.sessionId),
  }));
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT,
  });
  sessionRef = opened;
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 1);
  assert.deepEqual(events.map((event) => event.kind), ['online']);
  transports[0].dataListener?.(Buffer.from('ESP-ROM:esp32s3-20210327'));
  await new Promise((resolve) => setTimeout(resolve, 20));

  await service.close(id, { scope: GLOBAL_SCOPE });
  const bootLine = lineEvents.find((event) => event.text === 'ESP-ROM:esp32s3-20210327');
  assert.ok(bootLine, 'close 前未换行的尾巴行必须被冲刷出来');
  assert.equal(bootLine.generation, 1, '尾巴行代次取注册表权威，不能是 close 内部 +1 后的 2');
  assert.equal(bootLine.liveGeneration, 1, '尾巴行必须在 close 递增 generation 之前冲刷');
  assert.equal(bootLine.authorityNow, 1);
  assert.deepEqual(events.map((event) => event.kind), ['online', 'boot', 'session-closed']);
  await evidence.dispose();
  await service.dispose();
});

test('G2 real path: transport loss flushes pre-loss boot line with authority generation before offline', async () => {
  const transports = [];
  const service = new SerialLogService({
    createSession: (options) => new SerialSession({
      ...options,
      resolvePort: async () => ({ path: 'COM7' }),
      transportFactory: () => {
        const transport = new G2Transport();
        transports.push(transport);
        return transport;
      },
    }),
    now: () => T0,
    discoveryScanIntervalMs: 0,
  });
  const events = [];
  const timeline = {
    appendBestEffort(projectKey, deviceId, input) {
      events.push({ ...input, kind: input.kind });
      return { ok: true, event: input };
    },
    async flush() {},
  };
  const evidence = new DeviceEvidenceService({ timeline, sessions: service, now: () => T0 });
  const lineEvents = [];
  let sessionRef = null;
  service.onLine((event) => lineEvents.push({
    text: event.line?.text,
    generation: event.generation,
    liveGeneration: sessionRef?.getGeneration?.() ?? null,
    authorityNow: service.channelGenerationOf(event.sessionId),
  }));
  const opened = await service.open({
    path: 'COM7', baudRate: 115200, stableId: STABLE, projectKey: PROJECT, reconnectDelaysMs: [500],
  });
  sessionRef = opened;
  const id = opened.getInfo().id;
  assert.equal(service.operationBindingOf(id, { scope: GLOBAL_SCOPE }).generation, 1);
  transports[0].dataListener?.(Buffer.from('ESP-ROM:esp32s3-20210327\n'));
  transports[0].emitClose();
  await waitUntil(() => opened.getState() === 'waiting-device', 2000, 'loss offline');
  const bootLine = lineEvents.find((event) => event.text === 'ESP-ROM:esp32s3-20210327');
  assert.ok(bootLine, '掉线前行必须保留');
  assert.equal(bootLine.generation, 1, '掉线前缓冲行代次取注册表权威，不能是掉线 +1 后的 2');
  assert.equal(bootLine.liveGeneration, 1, '掉线前缓冲行必须在掉线递增 generation 之前冲刷');
  assert.equal(bootLine.authorityNow, 1);
  assert.equal(lineEvents.every((event) => event.generation === 1), true, '掉线前触发的缓冲行都必须带权威代次');
  assert.deepEqual(events.map((event) => event.kind), ['online', 'boot', 'offline']);
  await evidence.dispose();
  await service.dispose();
});
