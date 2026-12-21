import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, findAll, flattenText, boot } from './client-harness.mjs';
import {
  DEVICE_STATUS_POLL_MS,
  DeviceStatusModel,
  PaneDebugStatusModel,
  deviceAxisConflictOf,
  deviceDisplayStateOf,
  deviceForSessionOf,
  deviceLastObservedAt,
  deviceStaleOf,
  focusDeviceOf,
  lastDeviceFeedbackOf,
  paneDebugActiveOf,
  paneDebugHintOf,
} from '../client-src/model/device-status-model.js';
import {
  feedbackFullTextOf,
  renderPaneDebugStatus,
} from '../client-src/ui/device-status.js';
import { EMPTY_SESSION_VIEW } from '../client-src/model/session-view.js';
import { renderTerminalPane } from '../client-src/ui/terminal-view.js';
import { renderTerminal } from '../client-src/ui/panel.js';
import { translateZh } from '../client-src/lib/i18n.js';

/**
 * 设备投影（阶段 4）与按会话的调试提示。
 *
 * 顶部常驻摘要已移除：设备/调试信息只在所属 pane 的标题行呈现。这里覆盖
 * 六轴/绑定映射、按会话端点匹配、空闲不轮询、4 类局部提示、A7 结构化字段
 * 展开，以及「绑定不依赖当前焦点」的双栏用例。
 */

const T0 = 1_760_000_000_000;

/** 一条轴的投影形状（与 1A `devices.state.axes` 同形）。 */
function axis(value, { reason = null, observedAt = T0, lastObservation = null } = {}) {
  return {
    value,
    source: 'fixture',
    observedAt,
    ttlMs: 5000,
    validUntil: observedAt + 5000,
    unavailableReason: reason,
    lastObservation,
  };
}

function axesOf(values, options = {}) {
  return Object.fromEntries(Object.entries(values).map(([name, value]) => [
    name,
    axis(value, typeof options === 'function' ? options(name) : options),
  ]));
}

const RUNNING_AXES = axesOf({
  interface: 'online',
  probe: 'available',
  target: 'reachable',
  cpu: 'running',
  firmware: 'unknown',
  occupancy: 'idle',
});

const PAUSED_AXES = axesOf({
  interface: 'online',
  probe: 'available',
  target: 'reachable',
  cpu: 'halted',
  firmware: 'unknown',
  occupancy: 'busy',
});

function disconnectedAxes() {
  return axesOf({
    interface: 'unknown',
    probe: 'unknown',
    target: 'unknown',
    cpu: 'unknown',
    firmware: 'unknown',
    occupancy: 'unknown',
  }, (name) => ({
    reason: 'disconnected',
    lastObservation: {
      value: {
        interface: 'online',
        probe: 'available',
        target: 'reachable',
        cpu: 'running',
        firmware: 'unknown',
        occupancy: 'idle',
      }[name],
      source: 'fixture',
      observedAt: T0 + 100,
    },
  }));
}

/* ─────────────────────────── 设备模型（保留） ─────────────────────────── */

test('4B: 六轴按单张表映射五类状态（夹具五类 + 未知/冲突）', () => {
  const noProbe = axesOf({ interface: 'online', probe: 'absent', target: 'unknown', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown' });
  const probeOnly = axesOf({ interface: 'offline', probe: 'available', target: 'absent', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown' });
  assert.equal(deviceDisplayStateOf(noProbe).state, 'no-probe');
  assert.equal(deviceDisplayStateOf(probeOnly).state, 'probe-only');
  assert.equal(deviceDisplayStateOf(RUNNING_AXES).state, 'running');
  assert.equal(deviceDisplayStateOf(PAUSED_AXES).state, 'paused');
  const disconnected = deviceDisplayStateOf(disconnectedAxes(), { binding: 'offline' });
  assert.equal(disconnected.state, 'disconnected');
  assert.equal(disconnected.conflict, false);

  // 单纯 unknown（not-observed）不是断线；interface=offline 也不是断线。
  const unknown = deviceDisplayStateOf(axesOf({
    interface: 'unknown', probe: 'unknown', target: 'unknown', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown',
  }, { reason: 'not-observed' }));
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.conflict, false);
  const offlineInterface = deviceDisplayStateOf(axesOf({
    interface: 'offline', probe: 'absent', target: 'unknown', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown',
  }));
  assert.equal(offlineInterface.state, 'unknown', '只有 interface=offline 不能归成断线');

  // 无目标时 CPU 不能报 halted：cpu=halted + target=unknown 属于轴冲突 → 未知，不是已暂停。
  const cpuWithoutTarget = axesOf({
    interface: 'online', probe: 'available', target: 'unknown', cpu: 'halted', firmware: 'unknown', occupancy: 'busy',
  });
  assert.equal(deviceAxisConflictOf(cpuWithoutTarget), true);
  const conflicted = deviceDisplayStateOf(cpuWithoutTarget);
  assert.equal(conflicted.state, 'unknown');
  assert.equal(conflicted.conflict, true);
});

test('4B: 绑定四态与 CPU 未知/断线失效的判定', () => {
  for (const binding of ['confirmed', 'candidate', 'ambiguous', 'offline']) {
    assert.equal(typeof binding, 'string');
  }
  const disconnected = disconnectedAxes();
  assert.equal(deviceStaleOf(disconnected, { binding: 'offline' }), true);
  assert.equal(deviceLastObservedAt(disconnected), T0 + 100, '保留最后观测时间');
  const running = RUNNING_AXES;
  assert.equal(deviceStaleOf(running, { binding: 'confirmed' }), false);
});

test('4B: 焦点选择与反馈兜底仍保持原语义（不再用于 pane 绑定）', () => {
  const devices = [
    { deviceId: 'a', endpoints: [{ kind: 'serial', locator: 'COM7' }] },
    { deviceId: 'b', endpoints: [{ kind: 'serial', locator: 'COM3', bindingEvidence: [{ value: 'PNP-B' }] }] },
  ];
  assert.equal(focusDeviceOf(devices, { path: 'COM3' }).deviceId, 'b');
  assert.equal(focusDeviceOf(devices, { stableId: 'PNP-B' }).deviceId, 'b');
  assert.equal(focusDeviceOf(devices, { path: 'COM9' }).deviceId, 'a');
  assert.equal(focusDeviceOf([], null), null);

  const feedback = lastDeviceFeedbackOf([
    { text: 'device rx', hostTime: T0 },
    { text: 'tx', hostTime: T0 + 1, source: 'human' },
    { text: 'event', hostTime: T0 + 2, kind: 'event' },
    { text: 'flash', hostTime: T0 + 3, source: 'flash' },
  ]);
  assert.equal(feedback.text, 'device rx');
  assert.equal(feedback.source, 'unknown', '没有来源标记就如实标未验证');
  assert.equal(lastDeviceFeedbackOf([{ text: 'tx', direction: 'tx' }]), null);
});

/** 旧 DeviceStatusModel 的单测夹具（行为未变，只是面板不再挂载它）。 */
function fakeRpc() {
  const calls = [];
  const rpc = async (action, params) => {
    calls.push({ action, params });
    if (action === 'devices.list') {
      return {
        ok: true,
        value: {
          projectKey: null,
          capturedAt: T0,
          devices: [{
            deviceId: 'board-1',
            alias: 'NUCLEO',
            binding: 'confirmed',
            endpoints: [{ kind: 'serial', locator: 'COM3', binding: 'confirmed', present: true }],
            candidates: [],
            history: [],
            axes: RUNNING_AXES,
          }],
        },
      };
    }
    if (action === 'devices.state') {
      return {
        ok: true,
        value: {
          deviceId: 'board-1',
          alias: 'NUCLEO',
          binding: 'confirmed',
          endpoints: [{ kind: 'serial', locator: 'COM3', binding: 'confirmed', present: true }],
          candidates: [{ endpointId: 'serial:PNP-A' }],
          history: [],
          axes: RUNNING_AXES,
          recent: {
            feedback: { text: 'sensor ok', hostTime: T0 + 1, source: 'device', sessionId: 'serial-7' },
            evidenceRef: { kind: 'raw', sessionId: 'serial-7', byteOffset: 64, at: T0 },
          },
        },
      };
    }
    return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: action } };
  };
  return { rpc, calls };
}

test('4B: 旧 DeviceStatusModel 的只读投影行为不变（不再由面板挂载）', async () => {
  const { rpc, calls } = fakeRpc();
  const timers = [];
  const model = new DeviceStatusModel({
    rpc,
    now: () => T0,
    setInterval: (callback, ms) => { timers.push({ callback, ms }); return { unref() {} }; },
    clearInterval: () => {},
    getActiveSession: () => ({ id: 's1', path: 'COM3', stableId: 'PNP-A' }),
  });
  model.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, DEVICE_STATUS_POLL_MS);
  assert.deepEqual(calls.map((call) => call.action), ['devices.list', 'devices.state']);
  assert.equal(model.getSnapshot().selected.deviceId, 'board-1');
  model.stop();
  model.dispose();
});

/* ─────────────────────────── 按会话匹配与提示类别 ─────────────────────────── */

const TX_DEVICE = Object.freeze({
  deviceId: 'dev-tx',
  binding: 'confirmed',
  endpoints: [{
    kind: 'serial',
    locator: 'COM18',
    binding: 'confirmed',
    present: true,
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-TX' }, { kind: 'session-port', value: 'COM18' }],
  }],
});

const RX_DEVICE = Object.freeze({
  deviceId: 'dev-rx',
  binding: 'confirmed',
  endpoints: [{
    kind: 'serial',
    locator: 'COM15',
    binding: 'confirmed',
    present: true,
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-RX' }, { kind: 'session-port', value: 'COM15' }],
  }],
});

const S1 = Object.freeze({ id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX' });
const S2 = Object.freeze({ id: 's2', transport: 'serial', terminal: false, path: 'COM15', stableId: 'PNP-RX' });

function debugFeedback(overrides = {}) {
  const observedAt = overrides.observedAt ?? T0;
  return {
    text: '[dbg] op=op-tx · action=debug.control.resume · phase=succeeded · core=halted · restore=none · source=real',
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId: 'dbg-1',
    operationId: 'op-tx',
    action: 'debug.control.resume',
    phase: 'succeeded',
    coreState: 'halted',
    restore: 'none',
    stale: false,
    expired: false,
    evidenceRef: { kind: 'operation', operationId: 'op-tx', sessionId: 'dbg-1', observedAt },
    result: {
      operationId: 'op-tx',
      action: 'debug.control.resume',
      phase: 'succeeded',
      coreState: 'halted',
      restore: 'none',
      observedAt,
      source: 'real',
      simulated: false,
      evidenceRef: { kind: 'operation', operationId: 'op-tx', sessionId: 'dbg-1', observedAt },
    },
    ...overrides,
  };
}

function paneRpc(states) {
  const calls = [];
  const rpc = async (action, params) => {
    calls.push({ action, params });
    if (action === 'devices.list') return { ok: true, value: { devices: [TX_DEVICE, RX_DEVICE] } };
    if (action === 'devices.state') {
      const state = states[params.deviceId];
      if (state === undefined) return { ok: false, error: { code: 'device/not-found', message: params.deviceId } };
      return { ok: true, value: { deviceId: params.deviceId, ...state } };
    }
    return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: action } };
  };
  return { rpc, calls };
}

test('pane debug: 端点匹配每台设备；多设备命中歧义时不猜', () => {
  assert.equal(deviceForSessionOf([TX_DEVICE, RX_DEVICE], S1).deviceId, 'dev-tx');
  assert.equal(deviceForSessionOf([TX_DEVICE, RX_DEVICE], S2).deviceId, 'dev-rx');
  assert.equal(deviceForSessionOf([TX_DEVICE, RX_DEVICE], { id: 's3', path: 'COM9', stableId: '' }), null);
  const ambiguous = [
    { deviceId: 'a', binding: 'candidate', endpoints: [{ kind: 'serial', locator: 'COM18' }] },
    { deviceId: 'b', binding: 'candidate', endpoints: [{ kind: 'serial', locator: 'COM18' }] },
  ];
  assert.equal(deviceForSessionOf(ambiguous, S1), null, '两个不同设备同端点：不猜');
  assert.equal(deviceForSessionOf([
    { deviceId: 'a', binding: 'candidate', endpoints: [{ kind: 'serial', locator: 'COM18' }] },
    { deviceId: 'b', binding: 'confirmed', endpoints: [{ kind: 'serial', locator: 'COM18' }] },
  ], S1).deviceId, 'b', '唯一 confirmed 可以消歧');
});

test('pane debug: 只有真实调试反馈才算在调试；close 即解除，设备输出不算', () => {
  assert.equal(paneDebugActiveOf(debugFeedback()), true);
  assert.equal(paneDebugActiveOf(debugFeedback({ action: 'debug.session.close' })), false);
  assert.equal(paneDebugActiveOf(debugFeedback({ source: 'device' })), false);
  assert.equal(paneDebugActiveOf(null), false);

  assert.equal(paneDebugHintOf(debugFeedback({ coreState: 'running', action: 'debug.control.resume', restore: 'resumed' })), null,
    '成功 capture/resume 只留「调试中」');
  assert.equal(paneDebugHintOf(debugFeedback({ phase: 'armed', coreState: 'running' })), 'waiting');
  assert.equal(paneDebugHintOf(debugFeedback({ coreState: 'halted', action: 'debug.control.resume' })), 'breakpoint');
  assert.equal(paneDebugHintOf(debugFeedback({ coreState: 'halted', action: 'debug.control.halt' })), null,
    '手动 halt 不是命中断点');
  assert.equal(paneDebugHintOf(debugFeedback({
    action: 'debug.control.capture', phase: 'failed', coreState: 'halted', restore: 'unverified', error: 'restore_failed',
  })), 'resume-failed');
  assert.equal(paneDebugHintOf(debugFeedback({ coreState: 'unknown', action: 'debug.session.open' })), 'unknown');
  assert.equal(paneDebugHintOf(debugFeedback({ coreState: null, action: 'debug.session.open' })), null,
    '字段缺失保持未提供，不升级成 unknown');
});

test('pane debug: 反馈按会话端点绑定，接收端不串台、不按当前焦点选择', async () => {
  const { rpc, calls } = paneRpc({
    'dev-tx': { recent: { feedback: debugFeedback(), evidenceRef: debugFeedback().evidenceRef } },
    'dev-rx': { recent: { feedback: { text: 'RX ready', hostTime: T0, source: 'device', sessionId: 's2' }, evidenceRef: null } },
  });
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1, S2],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  assert.deepEqual(calls.map((call) => `${call.action}:${call.params.deviceId ?? ''}`), [
    'devices.list:',
    'devices.state:dev-tx',
    'devices.state:dev-rx',
  ]);
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.bySession.s1.deviceId, 'dev-tx');
  assert.equal(snapshot.bySession.s1.active, true);
  assert.equal(snapshot.bySession.s1.feedback.operationId, 'op-tx');
  assert.equal(snapshot.bySession.s2.deviceId, 'dev-rx');
  assert.equal(snapshot.bySession.s2.active, false, '普通设备输出不是调试提示');
  assert.equal(snapshot.bySession.s2.feedback, null);
  model.dispose();
});

test('pane debug: 空闲保留只读发现轮询，但每拍只读一次目录+一次状态（有界更新）', async () => {
  let active = false;
  let occupancy = 'idle';
  const timers = [];
  const cleared = [];
  const calls = [];
  const rpc = async (action, params) => {
    calls.push({ action, params });
    if (action === 'devices.list') {
      return {
        ok: true,
        value: {
          devices: [{
            ...TX_DEVICE,
            axes: { occupancy: { value: occupancy, source: 'fixture' } },
          }],
        },
      };
    }
    if (action === 'devices.state') {
      return {
        ok: true,
        value: {
          deviceId: params.deviceId,
          recent: active ? { feedback: debugFeedback(), evidenceRef: debugFeedback().evidenceRef } : { feedback: null, evidenceRef: null },
        },
      };
    }
    return { ok: false, error: { code: 'x', message: action } };
  };
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: (callback, ms) => { timers.push({ callback, ms }); return { unref() {} }; },
    clearInterval: (timer) => { cleared.push(timer); },
  });
  model.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(timers.length, 1, '有串口会话才挂低频发现轮询');
  assert.equal(timers[0].ms, DEVICE_STATUS_POLL_MS);
  assert.deepEqual(calls.map((call) => call.action), ['devices.list', 'devices.state']);

  // 一拍空闲轮询：目录仍读一次，状态也必须读一次——P1 不能再按设备目录签名跳读，
  // 否则两次刷新之间完成的整轮调试会漏报、快照 TTL 过期也不会撤回。
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => call.action), ['devices.list', 'devices.state', 'devices.list', 'devices.state']);
  assert.deepEqual(calls.filter((call) => /logs|raw|snapshot|serial\.read/.test(call.action)), []);
  assert.equal(calls.filter((call) => call.action === 'devices.state').length, 2, '每拍每设备至多一次 state');

  // 手动刷新（点刷新/展开证据）同样只读同一对入口。
  await model.refresh({ force: true });
  assert.equal(calls.at(-1).action, 'devices.state', '显式刷新读状态');
  assert.equal(calls.filter((call) => call.action === 'devices.state').length, 3, '显式刷新不放大 state 读取');

  // 调试进行中：每拍都读 state（跟随进度/失效时间）。
  active = true;
  occupancy = 'busy';
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.getSnapshot().bySession.s1.active, true);
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.at(-1).action, 'devices.state', '调试进行中持续读状态');
  assert.equal(calls.filter((call) => call.action === 'devices.state').length, 5, '每拍一次、无额外扫描');

  // 解除：Host 的反馈变回普通设备输出，下一拍清掉提示。
  active = false;
  occupancy = 'idle';
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.getSnapshot().bySession.s1.active, false, '正常解除即收起');
  model.stop();
  model.dispose();

  // 空窗口：一个串口会话都没有时不发请求、不挂定时器（旧实现挂载即 2s 轮询）。
  const idleCalls = [];
  const idle = new PaneDebugStatusModel({
    rpc: async (action, params) => {
      idleCalls.push({ action, params });
      return { ok: true, value: {} };
    },
    getSessions: () => [],
    now: () => T0,
    setInterval: () => { throw new Error('empty window must not start a timer'); },
    clearInterval: () => {},
  });
  idle.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(idleCalls, [], '没有串口会话就没有设备读取');
  idle.dispose();
});

test('pane debug: 轴时间戳变化不影响每拍有界 state 读取；列表失败保留只读重试', async () => {
  let tick = 0;
  let failing = false;
  let active = false;
  const calls = [];
  const timers = [];
  const rpc = async (action, params) => {
    calls.push(action);
    if (action === 'devices.list') {
      if (failing) return { ok: false, error: { code: 'device/query-failed', message: 'boom' } };
      tick += 1;
      return {
        ok: true,
        value: {
          devices: [{
            ...TX_DEVICE,
            axes: { occupancy: { value: 'idle', observedAt: T0 + tick, validUntil: T0 + tick + 1000, unavailableReason: null } },
          }],
        },
      };
    }
    if (action === 'devices.state') {
      return {
        ok: true,
        value: {
          deviceId: params.deviceId,
          recent: active ? { feedback: debugFeedback(), evidenceRef: null } : { feedback: null, evidenceRef: null },
        },
      };
    }
    return { ok: false, error: { code: 'x', message: action } };
  };
  const model = new PaneDebugStatusModel({
    rpc,
    getSessions: () => [S1],
    now: () => T0,
    setInterval: (callback, ms) => { const timer = { callback, ms, cleared: false }; timers.push(timer); return timer; },
    clearInterval: (timer) => { if (timer) timer.cleared = true; },
  });
  model.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['devices.list', 'devices.state']);

  // Host 在轴 TTL 过期后会按 now 重算 observedAt/validUntil；P1 的有界更新要求
  // 每拍仍读一次 state——设备目录时间戳变化与否都不能成为跳读依据。
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['devices.list', 'devices.state', 'devices.list', 'devices.state']);
  assert.equal(calls.filter((action) => action === 'devices.state').length, 2, '每拍一次 state，无额外扫描');

  // 列表读取失败：如实 unavailable（不伪造视图），但保留发现轮询以便恢复。
  failing = true;
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.getSnapshot().status, 'unavailable');
  assert.deepEqual(model.getSnapshot().bySession, {});
  assert.equal(timers[0].cleared, false, '有会话时列表失败不停止只读重试');
  failing = false;
  active = true;
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(model.getSnapshot().status, 'ready');
  assert.equal(model.getSnapshot().bySession.s1.active, true, '恢复后自动重新展示');
  model.dispose();
});

/* ─────────────────────────── 渲染 ─────────────────────────── */

function fullFeedback() {
  const observedAt = T0 + 1234;
  const fullText = '[dbg] op=op-long-0123456789 · action=debug.control.capture · phase=succeeded · core=running · restore=resumed · session=dbg-1 · source=real · extra-detail-for-expansion';
  return {
    text: fullText,
    fullText: `${fullText} FULL-EXPANDED-BODY`,
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId: 'dbg-1',
    operationId: 'op-long-0123456789',
    action: 'debug.control.capture',
    phase: 'succeeded',
    coreState: 'running',
    restore: 'resumed',
    snapshotId: 'snap-9',
    snapshotState: 'expired',
    expired: true,
    expiredReason: 'snapshot-expired',
    stale: true,
    staleReason: 'observed-older-than-5s',
    captureStatus: 'complete',
    evidenceRef: { kind: 'snapshot', snapshotId: 'snap-9', sessionId: 'dbg-1', expired: true, reason: 'snapshot-expired' },
    result: {
      operationId: 'op-long-0123456789', action: 'debug.control.capture', phase: 'succeeded',
      coreState: 'running', restore: 'resumed', snapshotId: 'snap-9', snapshotState: 'expired',
      expired: true, expiredReason: 'snapshot-expired', observedAt, hostTime: observedAt,
      stale: true, staleReason: 'observed-older-than-5s', captureStatus: 'complete',
      source: 'real', simulated: false,
    },
  };
}

function paneView(overrides = {}) {
  const feedback = overrides.feedback === undefined ? fullFeedback() : overrides.feedback;
  return {
    sessionId: overrides.sessionId ?? 's1',
    deviceId: 'dev-tx',
    feedback,
    evidenceRef: overrides.evidenceRef === undefined ? feedback?.evidenceRef ?? null : overrides.evidenceRef,
    active: feedback !== null,
    kind: overrides.kind ?? null,
    stale: feedback?.stale === true,
    expired: feedback?.expired === true,
    readError: null,
    ...overrides,
  };
}

test('pane debug: A7 同源字段独立渲染，stale/expired 分开，原生 details 可展开', () => {
  const tree = renderPaneDebugStatus(h, paneView(), { t: translateZh });
  const chip = tree.chip;
  assert.ok(chip, '有调试反馈就有标题行细节块');
  assert.equal(tree.hint, null, '成功 capture 不额外占一行');
  assert.equal(chip.type, 'details');
  assert.equal(chip.props['data-sh-device-summary'], 'true');
  assert.equal(chip.props['data-sh-device-feedback-details'], 'true');
  assert.equal(chip.props['data-dsh-debug-session'], 's1');
  assert.equal(findAll(chip, (node) => node?.props?.['data-sh-device-operation-id'] === 'op-long-0123456789').length, 1);
  assert.equal(findAll(chip, (node) => node?.props?.['data-sh-device-feedback-observed-at'] === String(T0 + 1234)).length, 1);
  assert.equal(findAll(chip, (node) => node?.props?.['data-sh-device-snapshot-id'] === 'snap-9').length, 1);
  assert.equal(findAll(chip, (node) => node?.props?.['data-sh-device-feedback-expired'] === 'true').length, 1);
  assert.equal(findAll(chip, (node) => node?.props?.['data-sh-device-feedback-stale'] === 'true').length, 1);
  const text = flattenText(chip);
  for (const needle of ['op-long-0123456789', 'core=running', 'restore=resumed', 'source=real', 'snapshot · snapshotId=snap-9', '已过期', '（已失效）']) {
    assert.ok(text.includes(needle), `标题行缺 ${needle}`);
  }
  const full = findAll(chip, (node) => node?.props?.['data-sh-device-feedback-full'] === 'true');
  assert.equal(full.length, 1);
  const fullText = flattenText(full[0]);
  for (const needle of [
    'operationId=op-long-0123456789', 'snapshotId=snap-9', `observedAt=${T0 + 1234}`,
    'evidenceRef=', 'expired=true', 'stale=true', 'core=running', 'restore=resumed', 'source=real',
  ]) {
    assert.ok(fullText.includes(needle), `完整结果缺 ${needle}`);
  }
  assert.ok(fullText.includes('FULL-EXPANDED-BODY'), '展开包含完整原文');
});

test('pane debug: 没有证据引用就写「无法定位」，不猜位置', () => {
  const feedback = fullFeedback();
  delete feedback.evidenceRef;
  feedback.snapshotId = null;
  const tree = renderPaneDebugStatus(h, paneView({ feedback, evidenceRef: null }), { t: translateZh });
  assert.ok(flattenText(tree.chip).includes('无法定位到原始片段（证据引用未提供）'));
  assert.equal(findAll(tree.chip, (node) => node?.props?.['data-sh-device-evidence-open'] !== undefined).length, 0);
});

test('pane debug: 替代后端没有 result.source 时按 simulated/openocd 如实标注', () => {
  const simulated = renderPaneDebugStatus(h, paneView({
    feedback: { ...fullFeedback(), result: undefined, simulated: true, source: 'debug' },
    evidenceRef: null,
  }), { t: translateZh });
  assert.ok(flattenText(simulated.chip).includes('source=simulated'));
  const openocd = renderPaneDebugStatus(h, paneView({
    feedback: { ...fullFeedback(), result: undefined, simulated: false, openocd: true, source: 'debug' },
    evidenceRef: null,
  }), { t: translateZh });
  assert.ok(flattenText(openocd.chip).includes('source=openocd'));
});

test('pane debug: 4 类状态才出现局部单条提示，文字不冒充结论', () => {
  for (const [kind, needle] of [
    ['waiting', '调试等待'],
    ['breakpoint', 'CPU0 暂停'],
    ['resume-failed', '恢复运行失败'],
    ['unknown', '调试状态未知'],
  ]) {
    const tree = renderPaneDebugStatus(h, paneView({ kind }), { t: translateZh });
    assert.ok(tree.chip, `${kind}: 标题行仍保留「调试中」`);
    assert.ok(tree.hint, `${kind}: 需要局部提示`);
    assert.equal(tree.hint.props['data-dsh-debug-hint'], kind);
    assert.equal(tree.hint.props['data-dsh-debug-session'], 's1');
    assert.ok(flattenText(tree.hint).includes(needle), `${kind} 文案：${flattenText(tree.hint)}`);
  }
});

test('pane debug: 无调试/非调试/已解除时不渲染任何节点', () => {
  assert.deepEqual(renderPaneDebugStatus(h, null), { chip: null, hint: null });
  assert.equal(renderPaneDebugStatus(h, paneView({ feedback: null })).chip, null);
  assert.equal(renderPaneDebugStatus(h, paneView({ feedback: { ...fullFeedback(), source: 'device' }, active: true })).chip, null,
    '普通设备输出不合成调试提示');
  assert.equal(renderPaneDebugStatus(h, paneView({ feedback: { ...fullFeedback(), action: 'debug.session.close' }, active: true })).chip, null,
    '正常解除即收起');
});

test('pane debug: 证据跳转与刷新只走显式回调', () => {
  const ref = { kind: 'raw', sessionId: 'serial-7', byteOffset: 64, at: T0 };
  const opened = [];
  let refreshed = 0;
  const feedback = { ...fullFeedback(), evidenceRef: ref };
  const tree = renderPaneDebugStatus(h, paneView({ feedback, evidenceRef: ref }), {
    t: translateZh,
    onOpenEvidence: (value) => opened.push(value),
    onRefresh: () => { refreshed += 1; },
  });
  const open = findAll(tree.chip, (node) => node.type === 'button'
    && node.props?.['data-sh-device-evidence-open'] === 'raw')[0];
  assert.ok(open);
  open.props.onClick();
  assert.deepEqual(opened, [ref]);
  const refresh = findAll(tree.chip, (node) => node.type === 'button'
    && node.props?.['data-sh-device-refresh'] === 'true')[0];
  assert.ok(refresh);
  refresh.props.onClick();
  assert.equal(refreshed, 1);
  tree.chip.props.onToggle({ currentTarget: { open: true } });
  assert.equal(refreshed, 2, '展开证据时按需刷新一次');
  tree.chip.props.onToggle({ currentTarget: { open: false } });
  assert.equal(refreshed, 2, '收起不触发刷新');
});

/* ─────────────────────────── pane 绑定（不按焦点） ─────────────────────────── */

function sessionOf(overrides = {}) {
  return {
    ...EMPTY_SESSION_VIEW,
    id: 's1',
    transport: 'serial',
    path: 'COM18',
    stableId: 'PNP-TX',
    state: 'connected',
    lineCount: 0,
    visibleLines: [],
    ...overrides,
  };
}

const silentLogModel = {
  getSettings: () => ({}),
  jumpLogToTail: () => {},
  setLogViewport: () => {},
  toggleLine: () => {},
  setCopyStatus: () => {},
  updateSendDraft: () => {},
};

/**
 * `ui/terminal-view` 在 bundle 里从加载器边界拿环境 `h`；单独 import 时没有这个绑定。
 * 这层 helper 只为直接调用它的用例补上环境名，调用完立刻还原（不影响其它测试文件）。
 */
function withAmbientH(callback) {
  const previous = globalThis.h;
  globalThis.h = h;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete globalThis.h;
    else globalThis.h = previous;
  }
}

function paneOf(session, extra = {}) {
  return withAmbientH(() => renderTerminalPane({
    t: translateZh,
    logModel: silentLogModel,
    session,
    active: false,
    secondary: false,
    sendMode: 'composer',
    focusSearch: () => {},
    logRefs: new Map(),
    cliRefs: new Map(),
    composerRefs: new Map(),
    ...extra,
  }));
}

test('pane debug: 双栏按 session.id 绑定，当前焦点/激活态不决定显示谁', () => {
  const txFeedback = { ...debugFeedback(), operationId: 'op-tx', action: 'debug.control.resume', coreState: 'halted' };
  const rxFeedback = { ...debugFeedback(), operationId: 'op-rx', action: 'debug.control.resume', coreState: 'halted' };
  const txPane = paneOf(sessionOf({ id: 's1' }), {
    active: false,
    debug: paneView({ sessionId: 's1', feedback: txFeedback, evidenceRef: txFeedback.evidenceRef, kind: 'breakpoint' }),
  });
  const rxPane = paneOf(sessionOf({ id: 's2', path: 'COM15', stableId: 'PNP-RX' }), {
    active: true,
    debug: paneView({ sessionId: 's2', feedback: rxFeedback, evidenceRef: rxFeedback.evidenceRef, kind: 'breakpoint' }),
  });
  const txChips = findAll(txPane, (node) => node?.props?.['data-sh-device-summary'] === 'true');
  const rxChips = findAll(rxPane, (node) => node?.props?.['data-sh-device-summary'] === 'true');
  assert.equal(txChips.length, 1);
  assert.equal(rxChips.length, 1);
  assert.equal(txChips[0].props['data-dsh-debug-session'], 's1');
  assert.equal(rxChips[0].props['data-dsh-debug-session'], 's2');
  const operationOf = (chip) => findAll(chip, (node) => node?.props?.['data-sh-device-operation-id'] !== undefined)[0]
    ?.props?.['data-sh-device-operation-id'];
  assert.equal(operationOf(txChips[0]), 'op-tx');
  assert.equal(operationOf(rxChips[0]), 'op-rx', '接收端只显示自己的 operation id');
  assert.equal(findAll(txPane, (node) => node?.props?.['data-dsh-debug-hint'] === 'breakpoint').length, 1);
  assert.equal(findAll(rxPane, (node) => node?.props?.['data-dsh-debug-hint'] === 'breakpoint').length, 1);

  // 只有发送端有调试反馈：即便接收端是 active，发送端仍显示、接收端不显示。
  const txOnly = paneOf(sessionOf({ id: 's1' }), {
    active: false,
    debug: paneView({ sessionId: 's1', feedback: txFeedback, evidenceRef: txFeedback.evidenceRef, kind: 'breakpoint' }),
  });
  const rxClean = paneOf(sessionOf({ id: 's2', path: 'COM15', stableId: 'PNP-RX' }), {
    active: true,
    debug: null,
  });
  assert.equal(findAll(txOnly, (node) => node?.props?.['data-sh-device-summary'] === 'true').length, 1);
  assert.equal(findAll(rxClean, (node) => node?.props?.['data-sh-device-summary'] === 'true').length, 0,
    '焦点在接收端不能把发送端的调试信息搬过来');
});

test('pane debug: 与流缺口/丢行/冻结提示并存，互不覆盖', () => {
  const session = sessionOf({
    streamGapLines: 3,
    streamFrozen: true,
    droppedLines: 2,
    archivedLines: 1,
  });
  const feedback = { ...debugFeedback(), coreState: 'halted', action: 'debug.control.resume' };
  const pane = paneOf(session, {
    debug: paneView({ sessionId: 's1', feedback, evidenceRef: feedback.evidenceRef, kind: 'breakpoint' }),
  });
  assert.equal(findAll(pane, (node) => node?.props?.['data-dsl-stream-gap'] === 's1').length, 1);
  assert.equal(findAll(pane, (node) => node?.props?.['data-dsl-stream-lost'] === 's1').length, 1);
  assert.equal(findAll(pane, (node) => node?.props?.['data-dsl-stream-frozen'] === 's1').length, 1);
  assert.equal(findAll(pane, (node) => node?.props?.['data-dsh-debug-hint'] === 'breakpoint').length, 1);
});

test('面板分栏绑定：每个 pane 只取自己 session.id 的调试视图，不按 activeSessionId 复制', () => {
  const tx = { ...debugFeedback(), operationId: 'op-tx-2', action: 'debug.control.resume', coreState: 'halted' };
  const rx = { ...debugFeedback(), operationId: 'op-rx-2', action: 'debug.control.resume', coreState: 'halted' };
  const refs = { logRefs: new Map(), cliRefs: new Map(), composerRefs: new Map() };
  const snapshot = {
    panes: ['s1', 's2'],
    tabs: ['s1', 's2'],
    sessions: [sessionOf({ id: 's1' }), sessionOf({ id: 's2', path: 'COM15', stableId: 'PNP-RX' })],
    activeSessionId: 's2',
    splitSessionId: 's1',
    layout: 'split-v',
    sendMode: 'composer',
  };
  const operationOf = (chip) => findAll(chip, (node) => node?.props?.['data-sh-device-operation-id'] !== undefined)[0]
    ?.props?.['data-sh-device-operation-id'];
  const panesOf = (tree) => Object.fromEntries(findAll(tree, (node) => node?.props?.['data-dsl-pane'] !== undefined)
    .map((node) => [node.props['data-dsl-pane'], node]));
  const chipOf = (pane) => findAll(pane, (node) => node?.props?.['data-sh-device-summary'] === 'true')[0] ?? null;
  const render = (bySession) => withAmbientH(() => renderTerminal(
    translateZh,
    snapshot,
    null,
    silentLogModel,
    () => {},
    refs,
    null,
    false,
    false,
    { bySession, onOpenEvidence: () => {}, onRefresh: () => {} },
  ));

  const both = panesOf(render({
    s1: paneView({ sessionId: 's1', feedback: tx, evidenceRef: tx.evidenceRef, kind: 'breakpoint' }),
    s2: paneView({ sessionId: 's2', feedback: rx, evidenceRef: rx.evidenceRef, kind: 'breakpoint' }),
  }));
  assert.ok(chipOf(both.s1), '发送端 pane 有自己的调试块（即使焦点在 s2）');
  assert.ok(chipOf(both.s2), '接收端 pane 有自己的调试块');
  assert.equal(chipOf(both.s1).props['data-dsh-debug-session'], 's1');
  assert.equal(chipOf(both.s2).props['data-dsh-debug-session'], 's2');
  assert.equal(operationOf(chipOf(both.s1)), 'op-tx-2');
  assert.equal(operationOf(chipOf(both.s2)), 'op-rx-2');

  const onlyTx = panesOf(render({
    s1: paneView({ sessionId: 's1', feedback: tx, evidenceRef: tx.evidenceRef, kind: 'breakpoint' }),
  }));
  assert.ok(chipOf(onlyTx.s1), '发送端保留自己的提示');
  assert.equal(chipOf(onlyTx.s2), null, 'activeSessionId=s2 时不能把 s1 的调试信息搬到接收端');
});

/* ─────────────────────────── 面板不再挂常驻摘要 ─────────────────────────── */

test('阶段 4 常驻摘要已移除：壳面板顶部不再有设备摘要节点', () => {
  const booted = boot();
  const injected = booted.main.options.inject();
  const tree = booted.main.component({ ...injected, t: translateZh });
  assert.equal(findAll(tree, (node) => node?.props?.['data-sh-device-summary'] === 'true').length, 0,
    '顶部常驻设备摘要必须整块消失（任何状态都不占行）');
  assert.equal(findAll(tree, (node) => node?.props?.className === 'sh-device-status-slot').length, 0);
  assert.equal(flattenText(tree).includes('设备状态'), false);
  booted.logModel.dispose?.();
});
