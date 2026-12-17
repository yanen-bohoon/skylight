import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement as h, findAll, flattenText, boot } from './client-harness.mjs';
import {
  DEVICE_STATUS_POLL_MS,
  DeviceStatusModel,
  deviceAxisConflictOf,
  deviceDisplayStateOf,
  deviceLastObservedAt,
  deviceStaleOf,
  focusDeviceOf,
  lastDeviceFeedbackOf,
} from '../client-src/model/device-status-model.js';
import {
  renderDeviceStatusSummary,
} from '../client-src/ui/device-status.js';
import { translateZh } from '../client-src/lib/i18n.js';

/**
 * 阶段 4（item 104）4B：现有窗口里的紧凑设备状态摘要。
 *
 * 覆盖五类状态（含未知/轴冲突）、绑定四态、未提供/未接入/未验证标签、断线失效与最后观测、
 * 证据跳转、2s 轮询只读小型设备投影（不拉日志/raw），以及未接入时的降级文案。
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

/* ─────────────────────────── 五类状态映射 ─────────────────────────── */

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

/* ─────────────────────────── 焦点选择与反馈 ─────────────────────────── */

test('4B: 焦点设备按当前会话端点选择（导航），否则第一台；最近反馈排除 TX/事件', () => {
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

/* ─────────────────────────── 模型轮询 ─────────────────────────── */

function fakeRpc({ fail = false, stateValue = null } = {}) {
  const calls = [];
  const rpc = async (action, params) => {
    calls.push({ action, params });
    if (fail) return { ok: false, error: { code: 'host/internal', message: '未知动作 devices.list' } };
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
        value: stateValue ?? {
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

test('4B: 打开时一次 + 2s 轮询只读小型设备投影，不拉日志/raw/归档', async () => {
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
  assert.equal(timers[0].ms, 2000);
  assert.deepEqual(calls.map((call) => call.action), ['devices.list', 'devices.state'], '打开时一次目录 + 选中设备状态');

  // 轮询一拍：只再读 devices.list；选中设备没变时不重复 devices.state。
  timers[0].callback();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => call.action), ['devices.list', 'devices.state', 'devices.list']);

  const snapshot = model.getSnapshot();
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.selected.deviceId, 'board-1');
  assert.equal(snapshot.binding, 'confirmed');
  assert.equal(snapshot.displayState, 'running');
  assert.equal(snapshot.recent.feedback.text, 'sensor ok');
  assert.deepEqual(snapshot.recent.evidenceRef, { kind: 'raw', sessionId: 'serial-7', byteOffset: 64, at: T0 });
  assert.equal(snapshot.stale, false);

  const forbidden = calls.filter((call) => /logs|raw|snapshot|serial\.read/.test(call.action));
  assert.deepEqual(forbidden, [], '摘要轮询不拉完整日志/raw/归档');

  model.stop();
  model.dispose();
});

test('4B: 读入口未接 → 设备页未接入；成功后的轮询失败保留最后数据并标失效', async () => {
  const unavailable = new DeviceStatusModel({
    rpc: async () => ({ ok: false, error: { code: 'host/internal', message: '未知动作 devices.list' } }),
    now: () => T0,
  });
  await unavailable.refresh();
  assert.equal(unavailable.getSnapshot().status, 'unavailable');
  assert.equal(unavailable.getSnapshot().error.code, 'host/internal');
  assert.equal(unavailable.getSnapshot().stale, true);
  assert.equal(unavailable.getSnapshot().selected, null);
  unavailable.dispose();

  // 先成功再失败：保留最后一份设备/状态，但标 stale，不把旧值当实时值。
  let fail = false;
  const base = fakeRpc();
  const model = new DeviceStatusModel({
    rpc: async (action, params) => (fail
      ? { ok: false, error: { code: 'transport/rpc-failed', message: 'host gone' } }
      : base.rpc(action, params)),
    now: () => T0,
  });
  await model.refresh();
  assert.equal(model.getSnapshot().status, 'ready');
  fail = true;
  await model.refresh();
  const stale = model.getSnapshot();
  assert.equal(stale.status, 'ready');
  assert.equal(stale.stale, true);
  assert.equal(stale.selected.deviceId, 'board-1', '最后一份好数据仍可读');
  assert.equal(stale.error.code, 'transport/rpc-failed');
  model.dispose();
});

/* ─────────────────────────── 渲染 ─────────────────────────── */

function viewOf(overrides = {}) {
  const device = {
    deviceId: 'board-1',
    alias: 'NUCLEO',
    binding: 'confirmed',
    endpoints: [{ kind: 'serial', locator: 'COM3', binding: 'confirmed', present: true }],
    candidates: [{ endpointId: 'serial:PNP-A' }],
    history: [],
    axes: RUNNING_AXES,
  };
  const axes = overrides.axes ?? device.axes;
  const binding = overrides.binding ?? device.binding;
  const display = deviceDisplayStateOf(axes, { binding, endpoints: device.endpoints });
  return {
    status: 'ready',
    devices: [device],
    selected: { ...device, binding, axes },
    binding,
    axes,
    axisRows: Object.entries(axes).map(([name, value]) => ({ name, ...value })),
    displayState: display.state,
    conflict: display.conflict,
    recent: overrides.recent ?? null,
    stale: overrides.stale ?? deviceStaleOf(axes, { binding }),
    capturedAt: T0,
    observedAt: T0,
    lastObservedAt: overrides.lastObservedAt ?? deviceLastObservedAt(axes),
    error: overrides.error ?? null,
    pollMs: DEVICE_STATUS_POLL_MS,
    ...overrides,
  };
}

test('4B: 渲染八组摘要与「未提供/未接入/未验证」标签，未验证不画成功', () => {
  const tree = renderDeviceStatusSummary(h, viewOf(), { t: translateZh });
  const text = flattenText(tree);
  assert.ok(text.includes('设备状态'), text);
  assert.ok(text.includes('NUCLEO'));
  assert.ok(text.includes('已确认'), '绑定四态之一');
  assert.ok(text.includes('真实运行'), '五类徽标文字');
  assert.ok(text.includes('interface=online'));
  assert.ok(text.includes('probe=available'));
  assert.ok(text.includes('cpu=running'));
  assert.ok(text.includes('未提供（批次 2）'), '操作者/动作/阶段/进度/等待原因');
  assert.ok(text.includes('未验证（Host 无验证记录）'), '最近验证');
  assert.ok(text.includes('未接入'), '外部编译/IDE/仪器');
  assert.ok(text.includes('夹具模拟，不是实机结果'), '夹具来源必须在画面上标注模拟');
  assert.ok(text.includes('尚未观测到设备输出'), '没有反馈时如实说没有');
  assert.equal(text.includes('通过'), false, '未验证不得写成通过');
});

test('4B: 断线立即标失效并保留最后观测；CPU 无目标时显示未知/轴冲突，不是已暂停', () => {
  const axes = disconnectedAxes();
  const tree = renderDeviceStatusSummary(h, viewOf({
    axes,
    binding: 'offline',
    stale: true,
    lastObservedAt: deviceLastObservedAt(axes),
  }), { t: translateZh });
  const text = flattenText(tree);
  assert.ok(text.includes('断线'), '五类状态徽标');
  assert.ok(text.includes('（已失效）'));
  assert.ok(text.includes('最后观测'), '保留最后观测时间');
  assert.equal(text.includes('真实运行'), false);
  assert.equal(text.includes('在线证据：interface=online'), false, '断线后不能继续显示在线');

  const cpuUnknown = axesOf({
    interface: 'online', probe: 'available', target: 'unknown', cpu: 'halted', firmware: 'unknown', occupancy: 'busy',
  });
  const conflictTree = renderDeviceStatusSummary(h, viewOf({ axes: cpuUnknown, binding: 'confirmed' }), { t: translateZh });
  const conflictText = flattenText(conflictTree);
  assert.ok(conflictText.includes('状态轴不一致'));
  assert.ok(conflictText.includes('cpu=halted'), '轴原值仍展示');
  assert.equal(conflictText.includes('已暂停'), false, '无目标时不得报已暂停');

  // 证据缺口是 Host 的账，单独成句，不叫「设备故障」。
  const gapText = flattenText(renderDeviceStatusSummary(h, viewOf({ droppedLines: 2, streamGapLines: 3 }), { t: translateZh }));
  assert.ok(gapText.includes('证据缺口：2 行 / 3 连接丢帧'));
  assert.equal(gapText.includes('设备故障'), false);
});

test('4B: 证据引用可跳到现有日志/历史（Host 形状的 log/raw 游标）', () => {
  const ref = { kind: 'raw', sessionId: 'serial-7', byteOffset: 64, at: T0 };
  const opened = [];
  const tree = renderDeviceStatusSummary(h, viewOf({
    recent: {
      feedback: { text: 'sensor ok', hostTime: T0 + 1, source: 'device', sessionId: 'serial-7' },
      evidenceRef: ref,
    },
  }), { t: translateZh, onOpenEvidence: (value) => opened.push(value) });
  const text = flattenText(tree);
  assert.ok(text.includes('byteOffset=64'), '锚点条显示 Host 字节游标');
  assert.ok(text.includes('sensor ok'));
  const button = findAll(tree, (node) => node?.props?.['data-sh-device-evidence-open'] === 'raw')
    .find((node) => node.type === 'button');
  assert.ok(button, '有 Host 引用才出现跳转按钮');
  button.props.onClick();
  assert.deepEqual(opened, [ref]);

  // log 引用同样可用；没有引用时按钮不出现。
  const logRef = { kind: 'log', sessionId: 'serial-7', offsetBytes: 128, directoryName: 'serial-7~2', at: T0 };
  const logTree = renderDeviceStatusSummary(h, viewOf({
    recent: {
      feedback: { text: 'ok', hostTime: T0, source: 'device', sessionId: 'serial-7' },
      evidenceRef: logRef,
    },
  }), { t: translateZh, onOpenEvidence: () => {} });
  assert.ok(flattenText(logTree).includes('offsetBytes=128'));
  assert.ok(flattenText(logTree).includes('在日志中打开'));

  const noRefTree = renderDeviceStatusSummary(h, viewOf({
    recent: { feedback: { text: 'ok', hostTime: T0, source: 'device' }, evidenceRef: null },
  }), { t: translateZh, onOpenEvidence: () => {} });
  assert.equal(findAll(noRefTree, (node) => node?.props?.['data-sh-device-evidence-open'] !== undefined).length, 0);
  assert.ok(flattenText(noRefTree).includes('无法定位到原始片段（证据引用未提供）'), '没有 Host 引用就不猜位置');
});

test('4B: 五类徽标与绑定四态都以文字呈现（颜色只作辅助）', () => {
  const fixtures = [
    ['无探针', axesOf({ interface: 'online', probe: 'absent', target: 'unknown', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown' })],
    ['仅探针', axesOf({ interface: 'offline', probe: 'available', target: 'absent', cpu: 'unknown', firmware: 'unknown', occupancy: 'unknown' })],
    ['真实运行', RUNNING_AXES],
    ['已暂停', PAUSED_AXES],
    ['断线', disconnectedAxes()],
  ];
  for (const [label, axes] of fixtures) {
    const binding = label === '断线' ? 'offline' : 'confirmed';
    const text = flattenText(renderDeviceStatusSummary(h, viewOf({
      axes,
      binding,
      stale: label === '断线',
      lastObservedAt: label === '断线' ? deviceLastObservedAt(axes) : null,
    }), { t: translateZh }));
    assert.ok(text.includes(label), `五类徽标必须有文字：${label}`);
  }
  for (const [binding, label] of [
    ['confirmed', '已确认'],
    ['candidate', '候选'],
    ['ambiguous', '歧义'],
    ['offline', '离线'],
  ]) {
    const text = flattenText(renderDeviceStatusSummary(h, viewOf({
      axes: binding === 'offline' ? disconnectedAxes() : RUNNING_AXES,
      binding,
      stale: binding === 'offline',
    }), { t: translateZh }));
    assert.ok(text.includes(label), `绑定四态必须有文字：${label}`);
  }
});

test('4B: 设备页未接入时显示降级文案，不伪造设备/状态', () => {
  const tree = renderDeviceStatusSummary(h, {
    status: 'unavailable',
    stale: true,
    error: { code: 'host/internal', message: '未知动作 devices.list' },
    devices: [],
    selected: null,
  }, { t: translateZh });
  const text = flattenText(tree);
  assert.ok(text.includes('设备页未接入（Host 未提供设备投影）'));
  assert.ok(text.includes('host/internal'));
  assert.equal(text.includes('真实运行'), false);
  assert.equal(text.includes('已确认'), false);

  const empty = flattenText(renderDeviceStatusSummary(h, {
    status: 'ready',
    devices: [],
    selected: null,
    stale: false,
    error: null,
  }, { t: translateZh }));
  assert.ok(empty.includes('未发现设备'));
});

test('4B: 摘要挂在现有窗口的选中会话区域（main 槽），不是完整设备页', () => {
  const booted = boot();
  const injected = booted.main.options.inject();
  const tree = booted.main.component({ ...injected, t: translateZh });
  const slots = findAll(tree, (node) => node?.props?.['data-sh-device-summary'] === 'true');
  assert.equal(slots.length, 1, '壳模式的会话页只挂一份设备摘要');
  const text = flattenText(slots[0]);
  assert.ok(text.includes('设备状态'));
  assert.ok(text.includes('正在读取设备投影…'), '没有 useEffect 的测试宿主不启动轮询，初始态如实显示');
  // 摘要不是设备页/四视图：没有日志/历史/调试 tab。
  assert.equal(findAll(slots[0], (node) => node?.props?.['data-sh-device-tab'] !== undefined).length, 0);
  booted.logModel.dispose?.();
});

