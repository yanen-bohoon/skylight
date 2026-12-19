/**
 * 移除顶部常驻设备摘要 / 按会话调试提示的真实窗口截图剧本。
 *
 * 同一份剧本既跑基线 commit（`--root` 指向临时副本），也跑改动后的工作区：
 * 步骤只点真实控件（树行、分栏键、details summary），断言交给 eval 探针。
 * 只用 `scripts/u36/capture/main.mjs` 的剧本主机（无生产 Host、无真机、无串口）。
 */

const NOW = 1_760_000_000_000;

const PORTS = [
  { path: 'COM18', name: 'LoRa 发送口', manufacturer: 'Silicon Labs', stableId: 'USB\\VID_10C4&PID_EA60\\0018', kind: 'bridge', chip: 'CP210x', inUse: false },
  { path: 'COM15', name: 'LoRa 接收口', manufacturer: 'wch.cn', stableId: 'USB\\VID_1A86&PID_7523\\0015', kind: 'bridge', chip: 'CH340', inUse: false },
];

const SESSIONS = [
  {
    id: 's1', sessionType: 'serial', kind: 'bridge', name: 'LoRa 发送', project: 'dsh-io-workbench', projectKey: 'dsh-io-workbench',
    agent: 'Claude Code', openedBy: 'human', openedAt: NOW - 60_000, state: 'open', active: false, unread: false,
    path: 'COM18', stableId: 'PNP-LORA-TX', baudRate: 115200,
  },
  {
    id: 's2', sessionType: 'serial', kind: 'bridge', name: 'LoRa 接收', project: 'dsh-io-workbench', projectKey: 'dsh-io-workbench',
    agent: 'Claude Code', openedBy: 'human', openedAt: NOW - 50_000, state: 'open', active: false, unread: false,
    path: 'COM15', stableId: 'PNP-LORA-RX', baudRate: 115200,
  },
];

const line = (source, text, at = NOW) => ({ text, hostTime: at, source });

const LOG_LINES = [
  line('agent', '[AI] 已通过 MCP 启动本次收发检查'),
  line('rx', 'LoRa RX: AT+SEND=0,5,HELLO → OK'),
  line('human', '[人工] AT+MODE=0'),
  line('rx', 'LoRa RX: +EVT:SENDED,id=1,len=5'),
];

const streamSnapshot = (sessionRow, extra = {}) => ({
  type: 'snapshot',
  session: sessionRow,
  lines: LOG_LINES,
  streamSeq: 1,
  streamLines: LOG_LINES.length,
  droppedLines: 0,
  archivedLines: 0,
  ...extra,
});

const ok = (value = {}) => ({ ok: true, value });

const axis = (value, source = 'fixture:session') => ({
  value, source, observedAt: NOW - 1000, ttlMs: 30_000, validUntil: NOW + 29_000,
  unavailableReason: null, lastObservation: null,
});

const runningAxes = (occupancy = 'idle') => ({
  interface: axis('online', 'fixture:session'),
  probe: axis('available', 'fixture:probe'),
  target: axis('reachable', 'fixture:probe'),
  cpu: axis('running', 'fixture:session'),
  firmware: axis('unknown', 'fixture:host'),
  occupancy: axis(occupancy, 'fixture:session'),
});

const deviceOf = (deviceId, alias, locator, pnp, occupancy = 'idle') => ({
  deviceId,
  projectKey: 'dsh-io-workbench',
  alias,
  binding: 'confirmed',
  control: { allowed: true, code: null, reason: null },
  endpoints: [{
    endpointId: `serial:${pnp}`,
    projectKey: 'dsh-io-workbench',
    kind: 'serial',
    locator,
    generation: 1,
    binding: 'confirmed',
    deviceId,
    bindingEvidence: [
      { kind: 'pnp', value: pnp, source: 'fixture', observedAt: NOW },
      { kind: 'session-port', value: locator, source: 'fixture', observedAt: NOW },
    ],
    present: true,
    observedAt: NOW,
    source: 'fixture',
  }],
  candidates: [],
  history: [],
  axes: runningAxes(occupancy),
  capturedAt: NOW,
});

const TX_DEVICE = deviceOf('dev-lora-tx', 'LoRa 发送板', 'COM18', 'PNP-LORA-TX');
const RX_DEVICE = deviceOf('dev-lora-rx', 'LoRa 接收板', 'COM15', 'PNP-LORA-RX');

const deviceFeedback = {
  text: 'LoRa RX: AT+SEND=0,5,HELLO → OK',
  hostTime: NOW - 500,
  observedAt: NOW - 500,
  source: 'device',
  sessionId: 's1',
};

/** 发送端调试反馈：可切换状态；`a7` 是 A7 capture 同源字段。 */
const debugFeedback = (overrides = {}) => ({
  text: '[dbg] op=op-lora-tx-01 · action=debug.control.resume · phase=succeeded · core=halted · restore=none · session=dbg-tx · source=real',
  hostTime: NOW - 200,
  observedAt: NOW - 200,
  source: 'debug',
  sessionId: 'dbg-tx',
  operationId: 'op-lora-tx-01',
  action: 'debug.control.resume',
  phase: 'succeeded',
  coreState: 'halted',
  restore: 'none',
  stale: false,
  expired: false,
  captureStatus: null,
  evidenceRef: { kind: 'operation', operationId: 'op-lora-tx-01', sessionId: 'dbg-tx', observedAt: NOW - 200 },
  result: {
    operationId: 'op-lora-tx-01', action: 'debug.control.resume', phase: 'succeeded',
    coreState: 'halted', restore: 'none', observedAt: NOW - 200, source: 'real', simulated: false,
    stale: false, expired: false,
  },
  ...overrides,
});

const a7Feedback = () => {
  const observedAt = NOW - 120;
  const feedback = debugFeedback({
    text: '[dbg] op=op-a7-window-01 · action=debug.control.capture · phase=succeeded · core=running · restore=resumed · session=dbg-a7 · source=real',
    hostTime: observedAt,
    observedAt,
    sessionId: 'dbg-a7',
    operationId: 'op-a7-window-01',
    action: 'debug.control.capture',
    phase: 'succeeded',
    coreState: 'running',
    restore: 'resumed',
    snapshotId: 'snap-a7-01',
    snapshotState: 'available',
    expired: false,
    expiredReason: null,
    stale: false,
    staleReason: null,
    captureStatus: 'complete',
    before: 'halted',
    after: 'running',
    stopId: 'stop-a7-01',
    evidenceRef: {
      kind: 'snapshot', snapshotId: 'snap-a7-01', sessionId: 'dbg-a7', operationId: 'op-a7-window-01',
      capturedAt: observedAt, observedAt, expiresAt: observedAt + 600_000, expired: false,
    },
    result: {
      operationId: 'op-a7-window-01', action: 'debug.control.capture', phase: 'succeeded',
      coreState: 'running', restore: 'resumed', snapshotId: 'snap-a7-01', snapshotState: 'available',
      expired: false, observedAt, hostTime: observedAt, stale: false, captureStatus: 'complete',
      before: 'halted', after: 'running', stopId: 'stop-a7-01', source: 'real', simulated: false,
    },
  });
  feedback.evidenceRef = {
    kind: 'snapshot', snapshotId: 'snap-a7-01', sessionId: 'dbg-a7', operationId: 'op-a7-window-01',
    capturedAt: observedAt, observedAt, expiresAt: observedAt + 600_000, expired: false,
  };
  return feedback;
};

const baseScript = (overrides = {}, sessions = SESSIONS) => ({
  'ports.list': () => ok({ ports: PORTS }),
  'sessions.list': () => ok({ sessions, projectKey: 'dsh-io-workbench' }),
  'serialLog/session/list': () => ok({ sessions, projectKey: 'dsh-io-workbench' }),
  'serialLog/session/current': () => ok({ session: null, projectKey: 'dsh-io-workbench' }),
  'sessions.activate': () => ok({}),
  'host.status': () => ok({ host: { state: 'running', pid: 4242 }, sessions }),
  'ssh.profiles.list': () => ok({ profiles: [] }),
  'ssh.guard.get': () => ok({ guard: { enabled: { A: true, B: true, C: false, custom: false }, counts: { A: 0, B: 0, C: 0, custom: 0 }, rules: [], custom: [] } }),
  'logs.settings': () => ok({ retentionDays: 7, fsyncIntervalMs: 2000, maxProjectBytes: 134217728 }),
  'serialLog/logs/settings': () => ok({ retentionDays: 7, fsyncIntervalMs: 2000, maxProjectBytes: 134217728 }),
  'logs.sessions': () => ok({ sessions: [] }),
  'serialLog/logs/sessions': () => ok({ sessions: [] }),
  'logs.prune': () => ok({ deleted: 0, evicted: 0, freedBytes: 0, errors: [], failed: false }),
  'serialLog/logs/prune': () => ok({ deleted: 0, evicted: 0, freedBytes: 0, errors: [], failed: false }),
  ...overrides,
});

const deviceScript = (devices, states, sessions = SESSIONS, overrides = {}) => baseScript({
  ...overrides,
  'devices.list': () => ok({ projectKey: 'dsh-io-workbench', devices, unboundEndpoints: [], capturedAt: NOW }),
  'devices.state': (params) => {
    const state = states[params.deviceId];
    if (state === undefined) return { ok: false, error: { code: 'device/not-found', message: `unknown device ${params.deviceId}` } };
    return ok({ projectKey: 'dsh-io-workbench', capturedAt: NOW, ...state });
  },
}, sessions);

/** 间歇设备断线等待：状态保持 waiting-device（列表与事件一致，不被 polls 改回 connected）。 */
const WAITING_SESSION = {
  ...SESSIONS[0],
  state: 'waiting-device',
  presencePolicy: 'intermittent',
};

const stateOf = (device, feedback, evidenceRef = null) => ({
  ...device,
  recent: feedback === null
    ? null
    : { feedback, evidenceRef: evidenceRef ?? feedback.evidenceRef ?? null, capturedAt: NOW },
});

const click = (selector) => ({ kind: 'click', selector });
const until = (selector, timeoutMs) => ({ kind: 'until', selector, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
const wait = (ms) => ({ kind: 'wait', ms });
const evaluate = (code) => ({ kind: 'eval', code });

/** 窗口内探针：摘要/pane/日志高度 + 文案，前后跑同一份。 */
const PROBE = `(() => {
  const rectOf = (node) => {
    if (node === null || node === undefined) return null;
    const r = node.getBoundingClientRect();
    return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const summaries = Array.from(document.querySelectorAll('[data-sh-device-summary]'));
  const panes = Array.from(document.querySelectorAll('[data-dsl-pane]')).map((node) => {
    const id = node.getAttribute('data-dsl-pane');
    const chip = node.querySelector('[data-sh-device-summary]');
    const hint = node.querySelector('[data-dsh-debug-hint]');
    const log = node.querySelector('[data-dsl-log-session]');
    return {
      id,
      rect: rectOf(node),
      chipCount: node.querySelectorAll('[data-sh-device-summary]').length,
      chipSession: chip ? chip.getAttribute('data-dsh-debug-session') : null,
      chipText: chip ? chip.innerText.slice(0, 500) : null,
      chipHtml: chip ? chip.outerHTML.slice(0, 3000) : null,
      chipDetailsOpen: chip ? chip.open === true : null,
      hintKind: hint ? hint.getAttribute('data-dsh-debug-hint') : null,
      hintText: hint ? hint.innerText.slice(0, 300) : null,
      logRect: rectOf(log),
      logHeight: log ? Math.round(log.getBoundingClientRect().height) : null,
      presence: (() => {
        const n = node.querySelector('[data-dsl-presence]');
        return n ? n.getAttribute('data-dsl-presence') : null;
      })(),
      offlineText: (() => {
        const n = node.querySelector('.dsl-presence-offline');
        return n ? n.innerText.slice(0, 160) : null;
      })(),
      streamGap: node.querySelectorAll('[data-dsl-stream-gap]').length,
      streamLost: node.querySelectorAll('[data-dsl-stream-lost]').length,
      streamFrozen: node.querySelectorAll('[data-dsl-stream-frozen]').length,
    };
  });
  const topSlot = document.querySelector('.sh-device-status-slot');
  const treeRows = Array.from(document.querySelectorAll('[data-sh-tree-row]')).map((row) => ({
    key: row.getAttribute('data-sh-tree-row'),
    selected: row.getAttribute('aria-selected'),
    text: row.innerText.slice(0, 120),
    dot: row.querySelector('[class*="dot"]') ? row.querySelector('[class*="dot"]').className : null,
  }));
  const log = document.querySelector('[data-dsl-log-session="s1"]');
  const area = document.querySelector('.dsl-split-area');
  return {
    ok: true,
    summaryCount: summaries.length,
    summaryTexts: summaries.map((node) => node.innerText.slice(0, 500)),
    summaryHtml: summaries.map((node) => node.outerHTML.slice(0, 2500)),
    topSlotPresent: topSlot !== null,
    topSlotHeight: topSlot ? Math.round(topSlot.getBoundingClientRect().height) : 0,
    documentHasEmptyDeviceText: document.body.innerText.includes('未发现设备'),
    debugHintCount: document.querySelectorAll('[data-dsh-debug-hint]').length,
    debugChipCount: document.querySelectorAll('[data-dsh-debug-session]').length,
    panels: panes,
    logHeightS1: log ? Math.round(log.getBoundingClientRect().height) : null,
    logRectS1: rectOf(log),
    splitAreaRect: rectOf(area),
    treeRows,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
})()`;

const probeStep = evaluate(PROBE);

const singleSteps = [
  until('[data-sh-tree-row="s:s1"]', 20_000),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
  wait(2_800),
  probeStep,
];

const splitSteps = (cycleClicks) => [
  until('[data-sh-tree-row="s:s1"]', 20_000),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
  click('[data-sh-tree-row="s:s2"]'),
  until('[data-dsl-log-session="s2"]', 20_000),
  ...Array.from({ length: cycleClicks }, () => click('[data-sh-sidebar-pane-cycle]')),
  // 让发送端成为当前激活会话：基线「常驻摘要」按焦点选设备，只有此时才能看到发送端反馈。
  click('[data-sh-tree-row="s:s1"]'),
  wait(2_800),
  probeStep,
];

const a7Steps = (extra = []) => [
  until('[data-sh-tree-row="s:s1"]', 20_000),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
  wait(2_800),
  ...extra,
  probeStep,
];

/**
 * 流缺口 + 丢行 + 断线等待：快照之后来一帧带序号缺口的 data，再来一帧 waiting-device。
 * `streamSeq 5 / streamLines 10` 相对基线 `1 / 4` 少 5 行（客户端按 Host 计数算缺口）。
 */
const COEXIST_STREAM = (row) => [
  streamSnapshot(row, { droppedLines: 2, archivedLines: 1 }),
  {
    type: 'state',
    state: 'waiting-device',
    message: '设备离线，等待重新出现',
    presencePolicy: 'intermittent',
    lastSeen: NOW - 2000,
    offlineSince: NOW - 1000,
  },
  {
    type: 'data',
    lines: [line('rx', 'LoRa RX: +EVT:AFTER-GAP')],
    streamSeq: 5,
    streamLines: 10,
  },
];

const COEXIST_FROZEN_STREAM = (row) => [
  streamSnapshot(row, { droppedLines: 2, archivedLines: 1 }),
  {
    type: 'data',
    lines: [line('rx', 'LoRa RX: +EVT:AFTER-GAP')],
    streamSeq: 5,
    streamLines: 10,
  },
];

export const SCENARIOS = [
  {
    id: 'DS-SINGLE', page: 'device-summary', state: '单会话', viewport: '1440x900', needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, deviceFeedback),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: singleSteps,
    expect: ['单会话：顶部无常驻设备摘要（改动后）', '日志高度回收', '树行在线/圆点不变'],
    measure: ['[data-dsl-log-session="s1"]', '.dsl-split-area', '.dsl-pane'],
  },
  {
    id: 'DS-NODEV', page: 'device-summary', state: '无设备', viewport: '1440x900', needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([], {}, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: singleSteps,
    expect: ['无设备：不出现「未发现设备」常驻占位', '普通运行不新增提示行'],
    measure: ['[data-dsl-log-session="s1"]', '.dsl-pane'],
  },
  {
    id: 'DS-SPLIT-V', page: 'device-summary', state: '双栏左右', viewport: '1440x900', needs: 'scripted',
    sessions: SESSIONS,
    script: deviceScript([TX_DEVICE, RX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, debugFeedback()),
      'dev-lora-rx': stateOf(RX_DEVICE, deviceFeedback),
    }),
    streams: (id) => [streamSnapshot(SESSIONS.find((row) => row.id === id) ?? SESSIONS[0])],
    steps: splitSteps(1),
    expect: ['仅发送端 pane 出现 CPU0 暂停', '接收端不串台', '两栏日志高度均回收'],
    measure: ['[data-dsl-log-session="s1"]', '[data-dsl-log-session="s2"]', '.dsl-split-area'],
  },
  {
    id: 'DS-SPLIT-H', page: 'device-summary', state: '双栏上下', viewport: '1440x900', needs: 'scripted',
    sessions: SESSIONS,
    script: deviceScript([TX_DEVICE, RX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, debugFeedback()),
      'dev-lora-rx': stateOf(RX_DEVICE, deviceFeedback),
    }),
    streams: (id) => [streamSnapshot(SESSIONS.find((row) => row.id === id) ?? SESSIONS[0])],
    steps: splitSteps(2),
    expect: ['仅发送端 pane 出现 CPU0 暂停', '接收端不串台'],
    measure: ['[data-dsl-log-session="s1"]', '[data-dsl-log-session="s2"]', '.dsl-split-area'],
  },
  {
    id: 'DS-A7', page: 'device-summary', state: 'A7同源', viewport: '1440x900', needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, a7Feedback()),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: a7Steps(),
    expect: ['A7 字段同源：operationId/observedAt/snapshotId/evidenceRef/core/restore/source', '选择器 data-sh-device-summary 在所属 pane 标题行'],
    measure: ['[data-sh-device-summary]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'DS-A7-OPEN', page: 'device-summary', state: 'A7展开', viewport: '1440x900', needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, a7Feedback()),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: a7Steps([
      until('[data-sh-device-feedback-details] summary', 20_000),
      click('[data-sh-device-feedback-details] summary'),
      wait(600),
    ]),
    expect: ['原生 details 展开包含完整 A7 字段'],
    measure: ['[data-sh-device-summary]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'DS-COEXIST', page: 'device-summary', state: '提示并存', viewport: '1440x900', needs: 'scripted',
    sessions: [WAITING_SESSION],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, debugFeedback()),
    }, [WAITING_SESSION]),
    streams: (id) => (id === 's1' ? COEXIST_STREAM(WAITING_SESSION) : []),
    steps: singleSteps,
    expect: ['调试断点提示与断线等待/流缺口/丢行提示并存互不覆盖'],
    measure: ['[data-dsl-log-session="s1"]'],
  },
  {
    id: 'DS-COEXIST-FROZEN', page: 'device-summary', state: '冻结并存', viewport: '1440x900', needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, debugFeedback()),
    }, [SESSIONS[0]], {
      // 断开请求故意不回：会话进入冻结（正在断开）态，冻结提示与调试提示同时在场。
      'sessions.close': () => ({ delayMs: 30_000, envelope: ok({ sessionId: 's1', closed: true }) }),
    }),
    streams: (id) => (id === 's1' ? COEXIST_FROZEN_STREAM(SESSIONS[0]) : []),
    steps: [
      until('[data-sh-tree-row="s:s1"]', 20_000),
      click('[data-sh-tree-row="s:s1"]'),
      until('[data-dsl-log-session="s1"]', 20_000),
      wait(2_800),
      click('[data-dsl-action="close-tab"][data-dsl-session-id="s1"]'),
      wait(800),
      probeStep,
    ],
    expect: ['调试断点提示与冻结/流缺口/丢行提示并存互不覆盖'],
    measure: ['[data-dsl-log-session="s1"]'],
  },
];
