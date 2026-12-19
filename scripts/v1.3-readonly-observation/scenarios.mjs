/**
 * v1.3 item 130 只读观测界面：四场景真实窗口剧本。
 *
 * 只用 `scripts/u36/capture/main.mjs` 的剧本主机（隔离假数据，无生产 Host、无真机、
 * 无串口/OpenOCD）。窗口只消费 `devices.state.recent.feedback`；所有 `devices.state`
 * 回答按 Host `feedbackFor`/`recentProjectionOf` 的真实形状合成。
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
  line('agent', '[AI] 已按授权调用 debug_control.capture'),
  line('rx', 'RX ready'),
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

/**
 * 合成 Host `devices.state.recent.feedback`（与 host/device-actions.js recentProjectionOf
 * 透传的字段同形）。缺省字段保持 null，不补假值。
 */
const dbgFeedback = (overrides = {}) => {
  const observedAt = overrides.observedAt ?? NOW - 200;
  const operationId = overrides.operationId ?? 'op-1';
  const action = overrides.action ?? 'debug.control.capture';
  const phase = overrides.phase ?? 'succeeded';
  const coreState = overrides.coreState ?? 'running';
  const restore = overrides.restore ?? 'none';
  const sessionId = overrides.sessionId ?? 'dbg-lora-tx';
  const snapshotId = overrides.snapshotId ?? null;
  const snapshotState = overrides.snapshotState ?? (snapshotId === null ? 'none' : 'available');
  const expired = overrides.expired === true;
  const expiredReason = overrides.expiredReason ?? null;
  const stale = overrides.stale === true;
  const staleReason = overrides.staleReason ?? null;
  const captureStatus = overrides.captureStatus ?? null;
  const before = overrides.before ?? null;
  const after = overrides.after ?? null;
  const stopId = overrides.stopId ?? null;
  const error = overrides.error ?? null;
  const warning = overrides.warning ?? null;
  const evidenceRef = overrides.evidenceRef ?? (snapshotId === null
    ? { kind: 'operation', operationId, sessionId, observedAt }
    : {
      kind: 'snapshot', snapshotId, sessionId, operationId,
      capturedAt: observedAt, observedAt, expiresAt: observedAt + 600_000, expired,
      ...(expiredReason === null ? {} : { reason: expiredReason }),
    });
  const result = {
    operationId, action, phase, coreState, restore,
    snapshotId, snapshotState, expired, expiredReason,
    snapshotExpiresAt: snapshotId === null ? null : observedAt + 600_000,
    observedAt, hostTime: observedAt, stale, staleReason,
    sessionId, generation: 1, runId: 'run-lora-01',
    source: 'real', simulated: false,
    captureStatus, before, after, stopId, error, warning,
    evidenceRef,
    ...(overrides.result ?? {}),
  };
  return {
    text: overrides.text
      ?? `[dbg] op=${operationId} · action=${action} · phase=${phase} · core=${coreState} · restore=${restore} · session=${sessionId} · source=real${expired ? ' · expired' : ''}`,
    hostTime: observedAt,
    observedAt,
    source: 'debug',
    sessionId,
    operationId,
    action,
    phase,
    coreState,
    restore,
    snapshotId,
    snapshotState,
    snapshotExpiresAt: snapshotId === null ? null : observedAt + 600_000,
    expired,
    expiredReason,
    stale,
    staleReason,
    captureStatus,
    before,
    after,
    stopId,
    error,
    warning,
    evidenceRef,
    result,
    simulated: false,
    step: 1,
    steps: 1,
  };
};

const captureFeedbackOf = (operationId, observedAt, snapshotId) => dbgFeedback({
  operationId,
  observedAt,
  action: 'debug.control.capture',
  phase: 'succeeded',
  coreState: 'running',
  restore: 'resumed',
  snapshotId,
  snapshotState: 'available',
  captureStatus: 'complete',
  before: 'running',
  after: 'running',
  stopId: `stop-${operationId}`,
});

const closeFeedbackOf = (operationId, observedAt, overrides = {}) => dbgFeedback({
  operationId,
  observedAt,
  action: 'debug.session.close',
  phase: 'succeeded',
  coreState: 'running',
  restore: 'resumed',
  ...overrides,
});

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

const stateOf = (device, feedback) => ({
  ...device,
  recent: feedback === null
    ? null
    : { feedback, evidenceRef: feedback.evidenceRef ?? null, capturedAt: NOW },
});

/**
 * `stateHandlers` 可以是对象 `{ deviceId: state | (params, host) => state }`，
 * 或单设备默认值；handler 每次 `devices.state` 调用按剧本推进。
 */
const deviceScript = (devices, stateHandlers, sessions = SESSIONS, overrides = {}) => baseScript({
  'devices.list': () => ok({ projectKey: 'dsh-io-workbench', devices, unboundEndpoints: [], capturedAt: NOW }),
  'devices.state': (params, host) => {
    const entry = stateHandlers[params.deviceId];
    const state = typeof entry === 'function' ? entry(params, host) : entry;
    if (state === undefined || state === null) {
      return { ok: false, error: { code: 'device/not-found', message: `unknown device ${params.deviceId}` } };
    }
    return ok({ projectKey: 'dsh-io-workbench', capturedAt: NOW, ...state });
  },
  ...overrides,
}, sessions);

const click = (selector) => ({ kind: 'click', selector });
const until = (selector, timeoutMs) => ({ kind: 'until', selector, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
const wait = (ms) => ({ kind: 'wait', ms });
const evaluate = (code) => ({ kind: 'eval', code });
const hostCalls = () => ({ kind: 'hostCalls' });

/** 窗口内探针：过程记录/只读现场/标题行/树行/日志行 + 所有按钮清单。 */
const PROBE = `(() => {
  const clip = (value, max) => (typeof value === 'string' ? value.slice(0, max) : null);
  const records = Array.from(document.querySelectorAll('[data-dsh-debug-record]')).map((record) => {
    const scene = record.querySelector('[data-dsh-debug-scene]');
    const fields = {};
    const gaps = {};
    if (scene) {
      for (const row of scene.querySelectorAll('[data-dsh-scene-field]')) {
        const dd = row.querySelector('dd');
        fields[row.getAttribute('data-dsh-scene-field')] = dd ? clip(dd.innerText, 240) : null;
      }
      for (const gap of scene.querySelectorAll('[data-dsh-scene-gap]')) {
        gaps[gap.getAttribute('data-dsh-scene-gap')] = {
          state: gap.getAttribute('data-dsh-scene-gap-state'),
          text: clip(gap.innerText, 360),
        };
      }
    }
    return {
      key: record.getAttribute('data-dsh-debug-record-key'),
      session: record.getAttribute('data-dsh-debug-record-session'),
      generation: record.getAttribute('data-dsh-debug-record-generation'),
      operationId: record.getAttribute('data-dsh-debug-record-operation-id'),
      action: record.getAttribute('data-dsh-debug-record-action'),
      phase: record.getAttribute('data-dsh-debug-record-phase'),
      open: record.open === true,
      summaryText: clip(record.querySelector('summary')?.innerText, 300),
      stopState: record.querySelector('[data-dsh-debug-record-stop-state]')?.getAttribute('data-dsh-debug-record-stop-state') ?? null,
      scene: scene === null ? null : {
        operationId: scene.getAttribute('data-dsh-debug-scene-operation-id'),
        session: scene.getAttribute('data-dsh-debug-scene-session'),
        generation: scene.getAttribute('data-dsh-debug-scene-generation'),
        snapshotId: scene.getAttribute('data-dsh-debug-scene-snapshot-id'),
        expired: scene.getAttribute('data-dsh-debug-scene-expired'),
        text: clip(scene.innerText, 1800),
        fields,
        gaps,
        buttons: Array.from(scene.querySelectorAll('button')).map((b) => ({
          text: clip(b.innerText, 80),
          action: b.getAttribute('data-dsl-action'),
          evidenceOpen: b.getAttribute('data-dsh-debug-record-evidence-open'),
        })),
      },
    };
  });
  const panes = Array.from(document.querySelectorAll('[data-dsl-pane]')).map((node) => {
    const id = node.getAttribute('data-dsl-pane');
    const chip = node.querySelector('[data-sh-device-summary]');
    const hint = node.querySelector('[data-dsh-debug-hint]');
    const log = node.querySelector('[data-dsl-log-session]');
    const paneRecords = Array.from(node.querySelectorAll('[data-dsh-debug-record]'));
    return {
      id,
      chipCount: node.querySelectorAll('[data-sh-device-summary]').length,
      chipSession: chip ? chip.getAttribute('data-dsh-debug-session') : null,
      chipGeneration: chip ? chip.getAttribute('data-dsh-debug-generation') : null,
      chipText: chip ? clip(chip.innerText, 300) : null,
      hintKind: hint ? hint.getAttribute('data-dsh-debug-hint') : null,
      hintSession: hint ? hint.getAttribute('data-dsh-debug-session') : null,
      hintGeneration: hint ? hint.getAttribute('data-dsh-debug-generation') : null,
      hintText: hint ? clip(hint.innerText, 300) : null,
      recordsCount: paneRecords.length,
      recordsOpen: paneRecords.filter((r) => r.open === true).length,
      recordKeys: paneRecords.map((r) => r.getAttribute('data-dsh-debug-record-key')),
      logHeight: log ? Math.round(log.getBoundingClientRect().height) : null,
      logLines: node.querySelectorAll('[data-dsl-line]').length,
      presence: (() => {
        const n = node.querySelector('[data-dsl-presence]');
        return n ? n.getAttribute('data-dsl-presence') : null;
      })(),
      buttons: Array.from(node.querySelectorAll('button')).map((b) => ({
        text: clip(b.innerText, 60),
        action: b.getAttribute('data-dsl-action'),
        aria: b.getAttribute('aria-label'),
      })),
    };
  });
  const treeRows = Array.from(document.querySelectorAll('[data-sh-tree-row]')).map((row) => ({
    key: row.getAttribute('data-sh-tree-row'),
    text: clip(row.innerText, 120),
    dot: row.querySelector('[class*="dot"]') ? row.querySelector('[class*="dot"]').className : null,
  }));
  return {
    ok: true,
    summaryCount: document.querySelectorAll('[data-sh-device-summary]').length,
    debugChipCount: document.querySelectorAll('[data-dsh-debug-session]').length,
    debugHintCount: document.querySelectorAll('[data-dsh-debug-hint]').length,
    debugRecordCount: records.length,
    records,
    panes,
    treeRows,
    viewport: { width: window.innerWidth, height: window.innerHeight },
  };
})()`;

const probeStep = evaluate(PROBE);

const openSingle = [
  until('[data-sh-tree-row="s:s1"]', 20_000),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
];

const splitSteps = [
  until('[data-sh-tree-row="s:s1"]', 20_000),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
  click('[data-sh-tree-row="s:s2"]'),
  until('[data-dsl-log-session="s2"]', 20_000),
  click('[data-sh-sidebar-pane-cycle]'),
  click('[data-sh-tree-row="s:s1"]'),
  until('[data-dsl-log-session="s1"]', 20_000),
];

/** 第一次 devices.list 之后挂起，用来证明展开/收起记录期间零新增 Host 调用。 */
const frozenListScript = (devices, stateHandlers, sessions = SESSIONS) => {
  let listCalls = 0;
  return deviceScript(devices, stateHandlers, sessions, {
    'devices.list': () => {
      listCalls += 1;
      if (listCalls > 1) {
        return { delayMs: 30_000, envelope: ok({ projectKey: 'dsh-io-workbench', devices, unboundEndpoints: [], capturedAt: NOW }) };
      }
      return ok({ projectKey: 'dsh-io-workbench', devices, unboundEndpoints: [], capturedAt: NOW });
    },
  });
};

export const SCENARIOS = [
  {
    id: 'V13-S1-IDLE',
    page: 'v1.3-readonly',
    state: 'S1-未发起-切换会话',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: SESSIONS,
    script: deviceScript([TX_DEVICE, RX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, deviceFeedback),
      'dev-lora-rx': stateOf(RX_DEVICE, deviceFeedback),
    }),
    streams: (id) => [streamSnapshot(SESSIONS.find((row) => row.id === id) ?? SESSIONS[0])],
    steps: [
      until('[data-sh-tree-row="s:s1"]', 20_000),
      click('[data-sh-tree-row="s:s1"]'),
      until('[data-dsl-log-session="s1"]', 20_000),
      click('[data-sh-tree-row="s:s2"]'),
      until('[data-dsl-log-session="s2"]', 20_000),
      click('[data-sh-tree-row="s:s1"]'),
      until('[data-dsl-log-session="s1"]', 20_000),
      wait(2_600),
      hostCalls(),
      probeStep,
    ],
    expect: ['无调试启动/附加入口；打开界面/切换会话新增调试会话/进程/目标调试请求为零', '无调试提示/过程记录；两树行在线'],
    measure: ['[data-dsl-log-session="s1"]', '.dsl-split-area'],
  },
  {
    id: 'V13-S1-OLD-SCENE',
    page: 'v1.3-readonly',
    state: 'S1-未发起-回看旧现场',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: frozenListScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, closeFeedbackOf('op-old-close-01', NOW - 5000)),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-record]', 20_000),
      wait(2_500),
      hostCalls(),
      probeStep,
      click('[data-dsh-debug-record] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: ['旧记录可展开，缺口如实显示，展开产生零新增 Host 调用', '无调试发起入口/无停止按钮'],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'V13-S2-NO-CLICKS',
    page: 'v1.3-readonly',
    state: 'S2-全程无人点击-LoRa双栏',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: SESSIONS,
    script: (() => {
      const sequence = [
        dbgFeedback({ operationId: 'op-lora-open-01', observedAt: NOW - 900, action: 'debug.session.open', phase: 'waiting', coreState: 'running', restore: 'none' }),
        dbgFeedback({ operationId: 'op-lora-bp-01', observedAt: NOW - 700, action: 'debug.control.resume', phase: 'succeeded', coreState: 'halted', restore: 'none' }),
        captureFeedbackOf('op-lora-cap-01', NOW - 400, 'snap-lora-01'),
        dbgFeedback({ operationId: 'op-lora-exp-01', observedAt: NOW - 100, action: 'debug.experiment', phase: 'completed', coreState: 'running', restore: 'none' }),
      ];
      let txCalls = 0;
      return deviceScript([TX_DEVICE, RX_DEVICE], {
        'dev-lora-tx': () => {
          const item = sequence[Math.min(txCalls, sequence.length - 1)];
          txCalls += 1;
          return stateOf(TX_DEVICE, item);
        },
        'dev-lora-rx': stateOf(RX_DEVICE, deviceFeedback),
      });
    })(),
    streams: (id) => [streamSnapshot(SESSIONS.find((row) => row.id === id) ?? SESSIONS[0])],
    steps: [
      ...splitSteps,
      wait(9_800),
      hostCalls(),
      probeStep,
    ],
    expect: ['LoRa 双栏仅发送端命中断点/取证/复验，接收端不串台', '两张会话卡仍在线；无等待人工处理的步骤'],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]', '[data-dsl-log-session="s2"]'],
  },
  {
    id: 'V13-S3-AFTER-END',
    page: 'v1.3-readonly',
    state: 'S3-结束后查看-展开旧现场',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: (() => {
      let listCalls = 0;
      let stateCalls = 0;
      return deviceScript([TX_DEVICE], {
        'dev-lora-tx': () => {
          stateCalls += 1;
          // 第一次留一次 capture 的旧现场，随后是对话停止后的 close；两次都只是 Host 已有证据。
          return stateOf(TX_DEVICE, stateCalls <= 1
            ? captureFeedbackOf('op-after-cap-01', NOW - 5000, 'snap-after-01')
            : closeFeedbackOf('op-after-close-01', NOW - 1200));
        },
      }, [SESSIONS[0]], {
        // close 落地、目录轮询已有时，冻结后续 list：展开/收起前后的 Host 调用快照才有对照意义。
        'devices.list': () => {
          listCalls += 1;
          const envelope = ok({ projectKey: 'dsh-io-workbench', devices: [TX_DEVICE], unboundEndpoints: [], capturedAt: NOW });
          if (listCalls > 2) return { delayMs: 30_000, envelope };
          return envelope;
        },
      });
    })(),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-record-key="op:op-after-cap-01"]', 20_000),
      until('[data-dsh-debug-record-key="op:op-after-close-01"]', 20_000),
      wait(2_500),
      probeStep,
      hostCalls(),
      click('[data-dsh-debug-record-key="op:op-after-cap-01"] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
      click('[data-dsh-debug-record-key="op:op-after-cap-01"] > summary'),
      wait(300),
      hostCalls(),
      probeStep,
      click('[data-dsh-debug-record-key="op:op-after-cap-01"] > summary'),
      wait(400),
      probeStep,
    ],
    expect: ['结束后标题行不显示「调试中」；旧 capture 现场可展开：同一 operationId/snapshotId/会话/代次/恢复/完整性', '缺数据项如实标注；展开/收起零新增设备/调试 Host 调用'],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'V13-S3-NEW-EVENT',
    page: 'v1.3-readonly',
    state: 'S3-新事件不抢占旧现场',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: (() => {
      let stateCalls = 0;
      return deviceScript([TX_DEVICE], {
        'dev-lora-tx': () => {
          stateCalls += 1;
          const item = stateCalls <= 1
            ? captureFeedbackOf('op-new-cap-01', NOW - 200, 'snap-new-01')
            : dbgFeedback({
              operationId: 'op-new-halt-02', observedAt: NOW - 50,
              action: 'debug.control.halt', phase: 'succeeded', coreState: 'halted', restore: 'none',
            });
          return stateOf(TX_DEVICE, item);
        },
      }, [SESSIONS[0]]);
    })(),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-record-key="op:op-new-cap-01"]', 20_000),
      click('[data-dsh-debug-record-key="op:op-new-cap-01"] > summary'),
      wait(400),
      probeStep,
      wait(2_800),
      hostCalls(),
      probeStep,
    ],
    expect: ['旧记录保持展开且内容仍为旧 operationId/snapshotId', '新事件记录追加但默认收起，不抢占阅读'],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'V13-S4-STOPPING',
    page: 'v1.3-readonly',
    state: 'S4-对话停止-停止中',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, closeFeedbackOf('op-stop-wait-01', NOW - 100, {
        phase: 'closing', coreState: 'unknown', restore: 'unknown',
      })),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-hint="stopping"]', 20_000),
      click('[data-dsh-debug-record] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: ['停止中：局部提示 + 记录标签，不显示「调试中」/停止按钮', '停止中不冒充已停止'],
    measure: ['[data-dsh-debug-records]', '[data-dsh-debug-hint]'],
  },
  {
    id: 'V13-S4-CLEANUP-COMPLETE',
    page: 'v1.3-readonly',
    state: 'S4-对话停止-清理完成',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, closeFeedbackOf('op-stop-done-01', NOW - 100, {
        phase: 'succeeded', coreState: 'running', restore: 'resumed',
      })),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-record]', 20_000),
      click('[data-dsh-debug-record] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: ['清理完成：正常收起标题行提示，记录与现场标明清理完成/明细缺口', '无停止按钮'],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
  {
    id: 'V13-S4-RESTORE-UNVERIFIED',
    page: 'v1.3-readonly',
    state: 'S4-对话停止-恢复未确认',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: [SESSIONS[0]],
    script: deviceScript([TX_DEVICE], {
      'dev-lora-tx': stateOf(TX_DEVICE, closeFeedbackOf('op-stop-unver-01', NOW - 100, {
        phase: 'succeeded', coreState: 'unknown', restore: 'unverified',
      })),
    }, [SESSIONS[0]]),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      until('[data-dsh-debug-hint="restore-unverified"]', 20_000),
      click('[data-dsh-debug-record] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: ['恢复未确认：局部提示「恢复未确认」+ 记录现场 restore=unverified/core=unknown', '不显示已停止/无恢复按钮'],
    measure: ['[data-dsh-debug-records]', '[data-dsh-debug-hint]'],
  },
];
