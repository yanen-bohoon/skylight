import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { actionHarness } from './action-harness.mjs';
import { createDeviceService } from '../host/device-service.js';
import { SerialLogService } from '../host/serial-service.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { HOST_AUDIT_FILENAME, HostAuditLog } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { ACTION_LIST } from '../host/protocol.js';

const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;

function makeDevices() {
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-1',
    alias: 'NUCLEO',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  devices.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-A',
    kind: 'serial',
    locator: 'COM3',
    generation: 1,
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-A' }, { kind: 'session-port', value: 'COM3' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });
  devices.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'probe:STLINK-1',
    kind: 'probe',
    locator: 'ST-Link #1',
    generation: 1,
    binding: 'candidate',
    deviceId: 'board-1',
    bindingEvidence: [{ kind: 'usb-composite', value: 'USB-COMPOSITE-1' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });
  return devices;
}

async function withAuditDirectory(name, run) {
  const directory = await mkdtemp(path.join(tmpdir(), `device-audit-${name}-`));
  try {
    const file = path.join(directory, HOST_AUDIT_FILENAME);
    return await run({ directory, file, store: new JsonFileDocumentStore({ path: file }) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/* ─────────────────────────── 公开/内部/壳动作面 ─────────────────────────── */

test('device reads: 不进公开 30、不走 dispatchInternal，只经壳专用分派口可达', async () => {
  const devices = makeDevices();
  const { dispatcher, call, callInternal, callShell } = actionHarness({ services: { devices } });

  assert.equal(ACTION_LIST.length, 30, '公开动作仍是 30 个');
  assert.equal(dispatcher.actions().length, 30);
  assert.deepEqual(dispatcher.internalActions(), ['runs.create', 'runs.evidence']);
  assert.deepEqual(dispatcher.shellActions(), ['ports.list', 'devices.list', 'devices.state', 'projects.list', 'projects.create', 'projects.delete', 'projects.rename', 'serial.configure', 'ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update', 'ssh.profiles.delete', 'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit', 'ssh.guard.get', 'ssh.guard.set', 'ssh.hostkey.changes'], '壳能力包含设备投影、项目注册表与 U7 迁出的 RETIRED 管理入口；旧 D1/D4 调试入口已删除');

  const viaPublic = await call('devices.list', {});
  assert.equal(viaPublic.ok, false);
  assert.equal(viaPublic.error.code, 'host/internal', '内部动作不在 /rpc 的 30 个动作里');

  // 阶段 4：devices.* 也从 dispatchInternal 撤出——唯一入口是壳专用分派口。
  const viaInternal = await callInternal('devices.list', {});
  assert.equal(viaInternal.ok, false);
  assert.equal(viaInternal.error.code, 'host/internal');

  const viaShell = await callShell('devices.list', {});
  assert.equal(viaShell.ok, true);
  assert.equal(viaShell.value.devices.length, 1);
  assert.equal(viaShell.value.devices[0].deviceId, 'board-1');

  const stateViaShell = await callShell('devices.state', { deviceId: 'board-1' });
  assert.equal(stateViaShell.ok, true);
  assert.equal(stateViaShell.value.axes.cpu.value, 'unknown');
  assert.equal(typeof stateViaShell.value.recent, 'object', '壳投影追加 recent（可为 null）');

  // 未知壳动作同样是主机侧问题，不是参数错。
  const unknown = await callShell('devices.teleport', {});
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'host/internal');
});

test('device reads: 只有已验证的壳身份可读；项目/CLI 令牌统一 host/unauthorized', async () => {
  const devices = makeDevices();
  const { callShell, tokenForProject, clients } = actionHarness({ services: { devices } });
  const tokenA = tokenForProject(PROJECT);

  // 项目 cli 令牌（即使带本项目提示）没有人类能力：拒绝，且不是参数错。
  const projectList = await callShell('devices.list', {}, { token: tokenA });
  assert.equal(projectList.ok, false);
  assert.equal(projectList.error.code, 'host/unauthorized');

  // root token + cli 身份同样不是壳入口。
  const rootCli = await callShell('devices.list', {}, { client: { kind: 'cli' } });
  assert.equal(rootCli.ok, false);
  assert.equal(rootCli.error.code, 'host/unauthorized');

  // 参数错仍然只有一个码；缺令牌先于参数错。
  const malformed = await callShell('devices.state', {}, {});
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'session/validation-failed');
  const noToken = await callShell('devices.list', {}, { token: '' });
  assert.equal(noToken.ok, false);
  assert.equal(noToken.error.code, 'host/unauthorized');

  // 壳身份读全局作用域：项目级令牌不是唯一能看到设备的身份。
  const global = await callShell('devices.list', {}, { token: clients.rootToken });
  assert.equal(global.value.projectKey, null);
  assert.equal(global.value.devices.length, 1);

  // 服务未装配：契约内的 device/ 码，不假装成功。
  const empty = actionHarness({ services: {} });
  const missing = await empty.callShell('devices.list', {});
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'device/service-unavailable');
});

test('device reads: devices.state 返回六轴、候选与历史，控制判据如实', async () => {
  const devices = makeDevices();
  const { callShell } = actionHarness({ services: { devices } });

  const state = await callShell('devices.state', { deviceId: 'board-1' });
  assert.equal(state.ok, true);
  assert.equal(state.value.binding, 'candidate');
  assert.equal(state.value.control.allowed, false);
  assert.equal(state.value.control.code, 'device/ambiguous');
  assert.deepEqual(Object.keys(state.value.axes).sort(), [
    'cpu',
    'firmware',
    'interface',
    'occupancy',
    'probe',
    'target',
  ]);
  for (const axis of Object.values(state.value.axes)) {
    assert.equal(typeof axis.source, 'string');
    assert.equal(Number.isInteger(axis.observedAt), true);
    assert.equal('validUntil' in axis, true);
    assert.equal('unavailableReason' in axis, true);
  }
  assert.equal(state.value.candidates.length, 2, '候选端点可浏览');
  assert.equal(state.value.history.length, 0);
});

/* ─────────────────────────── 运行与审计 ─────────────────────────── */

test('runs.create：落 runId/证据引用，并写一条 host-audit.json', async () => {
  const devices = makeDevices();
  await withAuditDirectory('runs', async ({ file, store }) => {
    const audit = new HostAuditLog({ documentStore: store, now: () => T0 });
    const { callInternal, tokenForProject } = actionHarness({ services: { devices, audit } });
    const token = tokenForProject(PROJECT);

    const created = await callInternal('runs.create', {
      deviceRefs: ['board-1'],
      sessionId: 'serial-log-1',
      bootEpoch: 2,
      evidenceRefs: [
        { kind: 'log', sessionId: 'serial-log-1', offsetBytes: 128 },
        { kind: 'raw', sessionId: 'serial-log-1', byteOffset: 4096 },
      ],
    }, { token, client: { kind: 'cli', pid: 4321, name: 'agent-cli' } });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    assert.equal(created.value.run.runId, 'run-1');
    assert.equal(created.value.run.outcome, 'running');
    assert.equal(created.value.run.evidenceRefs.length, 2);

    const document = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(document.entries.length, 1, 'runs.create 必须真的落盘');
    const [entry] = document.entries;
    assert.equal(entry.action, 'runs.create');
    assert.equal(entry.sessionType, 'device');
    assert.equal(entry.sessionId, 'run-1');
    assert.equal(entry.outcome, 'succeeded');
    assert.equal(entry.actor, 'agent', 'cli 属于 agent 侧');
    assert.deepEqual(entry.details, { runId: 'run-1', deviceId: 'board-1' });
    assert.equal(JSON.stringify(entry).includes('serial-log-1'), false, '审计不抄会话 id 之外的证据内容');
    assert.equal(JSON.stringify(entry).includes('C:'), false, '审计不写宿主路径');

    const evidence = await callInternal('runs.evidence', { runId: 'run-1' }, { token });
    assert.equal(evidence.ok, true);
    assert.deepEqual(evidence.value.evidenceRefs.map((ref) => ref.kind), ['log', 'raw']);
    assert.equal(JSON.stringify(evidence.value).includes('C:'), false);

    // 内部动作的 details 白名单：设备/运行字段留下，路径字段整键丢弃。
    const direct = await audit.record({
      client: { kind: 'cli', pid: 4321 },
      sessionId: 'run-2',
      sessionType: 'device',
      project: PROJECT,
      action: 'runs.create',
      outcome: 'succeeded',
      details: {
        runId: 'run-2',
        deviceId: 'board-1',
        endpointId: 'serial:PNP-A',
        binding: 'confirmed',
        path: 'C:/secret/raw.bin',
        token: 'secret',
      },
    });
    assert.deepEqual(direct.details, {
      runId: 'run-2',
      deviceId: 'board-1',
      endpointId: 'serial:PNP-A',
      binding: 'confirmed',
    });
  });
});

test('runs.create：参数/证据形状错走 session/validation-failed 或 device/evidence-invalid', async () => {
  const devices = makeDevices();
  const { callInternal, tokenForProject } = actionHarness({ services: { devices } });
  const token = tokenForProject(PROJECT);

  const malformed = await callInternal('runs.create', { evidenceRefs: 'nope' }, { token });
  assert.equal(malformed.ok, false);
  assert.equal(malformed.error.code, 'session/validation-failed');

  const noDevice = await callInternal('runs.create', {}, { token });
  assert.equal(noDevice.ok, false);
  assert.equal(noDevice.error.code, 'device/invalid');

  const badEvidence = await callInternal('runs.create', {
    deviceRefs: ['board-1'],
    evidenceRefs: [{ kind: 'log', sessionId: '../escape', offsetBytes: 0 }],
  }, { token });
  assert.equal(badEvidence.ok, false);
  assert.equal(badEvidence.error.code, 'device/evidence-invalid');

  const unknownRun = await callInternal('runs.evidence', { runId: 'run-404' }, { token });
  assert.equal(unknownRun.ok, false);
  assert.equal(unknownRun.error.code, 'device/run-not-found');
});

/* ─────────────────────────── 串口采集不被观察动作打断 ─────────────────────────── */

class CollectingSession {
  constructor(options) {
    this.options = options;
    this.state = 'disconnected';
    this.listener = null;
    this.closed = false;
    this.suspended = false;
    this.writes = [];
  }

  async open() {
    this.state = 'connected';
    return this;
  }

  async close() {
    this.closed = true;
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

  async write(data) {
    this.writes.push(data);
    return { bytesWritten: data.length };
  }

  subscribe(listener) {
    this.listener = listener;
    listener({ type: 'snapshot', session: this.getInfo(), lines: [] });
    return () => {
      this.listener = null;
    };
  }

  emitLine(text) {
    this.listener?.({ type: 'data', lines: [{ text, hostTime: T0 }] });
  }

  async suspendForFlash() {
    this.suspended = true;
  }

  async resumeAfterFlash() {
    this.suspended = false;
  }
}

test('串口采集：devices.list/state 只读观察，不打断订阅与采集', async () => {
  const sessions = [];
  const serial = new SerialLogService({
    createSession: (options) => {
      const session = new CollectingSession(options);
      sessions.push(session);
      return session;
    },
    now: () => T0,
  });
  const opened = await serial.open({ path: 'COM7', baudRate: 115200, stableId: 'PNP-COM7', projectKey: PROJECT });
  const sessionId = opened.getInfo().id;
  const frames = [];
  const unsubscribe = serial.subscribe(sessionId, (frame) => frames.push(frame), { scope: GLOBAL_SCOPE });
  assert.equal(frames[0].type, 'snapshot');

  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-1',
    alias: 'NUCLEO',
    identityEvidence: [{ kind: 'device-identity', value: 'BOARD-ID-1', observedAt: T0 }],
  });
  const { callShell } = actionHarness({ services: { devices, sessions: serial } });

  // 观察动作穿插在采集之间：它们只读会话投影/内存模型。
  const listed = await callShell('devices.list', {});
  assert.equal(listed.ok, true);
  assert.ok(
    listed.value.unboundEndpoints.some((endpoint) => endpoint.kind === 'serial' && endpoint.locator === 'COM7'),
    '会话端口进入候选端点，但不等于是板卡身份',
  );
  const state = await callShell('devices.state', { deviceId: 'board-1' });
  assert.equal(state.ok, true);
  assert.equal(state.value.control.allowed, false, '只有会话端口线索时不能是 confirmed');

  sessions[0].emitLine('still collecting\n');
  const dataFrame = frames.find((frame) => frame.type === 'data');
  assert.ok(dataFrame, '订阅必须仍然收到采集数据');
  assert.equal(dataFrame.lines[0].text.trim(), 'still collecting');

  assert.equal(sessions[0].state, 'connected', '采集会话不能被观察动作改变状态');
  assert.equal(sessions[0].closed, false, '观察动作不能关闭串口');
  assert.equal(sessions[0].suspended, false, '观察动作不能挂起采集');
  assert.equal(serial.listSessions({ scope: GLOBAL_SCOPE }).length, 1);

  unsubscribe();
  await serial.dispose();
});
