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
 * 合成 Host `snapshotExcerpt`（与 host/debug-tool-service.js 的只读投影同形）。
 * 这些值来自剧本替身的"Host 已有快照"，窗口不得自行补值。
 */
const snapshotExcerptOf = (snapshotId, overrides = {}) => ({
  available: true,
  snapshotId,
  capturedAt: NOW - 5000,
  expiresAt: NOW + 595_000,
  captureStatus: 'complete',
  completeness: 'complete',
  consistency: { capturedWhileHalted: true, dmaOrOtherCoreMayWrite: true },
  runId: 'run-lora-01',
  staleRun: false,
  stopId: `stop-${snapshotId}`,
  source: {
    captured: true,
    pc: '0x42015a2b',
    pcRegister: 'pc',
    symbol: { name: 'app_main', address: '0x42015a00', offset: 0x2b, size: 0x100, type: 'FUNC', containsPc: true },
    symbolStatus: 'ok',
    elf: { ref: 'lora-tx', sha256: 'ab'.repeat(32), match: { verified: false } },
    line: { available: false, reason: 'no-line-table', note: 'fixture' },
    context: null,
  },
  variables: {
    captured: true,
    total: 2,
    truncated: false,
    reason: null,
    items: [
      { status: 'ok', name: 'rx_count', frame: 0, address: '0x3fcdb1a0', size: 4, value: '0x2a', symbolMatch: null },
      { status: 'ok', name: 'tx_dropped', frame: 0, address: '0x3fcdb1a4', size: 4, value: '0x00000000', symbolMatch: null },
    ],
  },
  tasks: { captured: false, total: 0, reason: 'not-requested', items: [] },
  registers: {
    captured: true,
    total: 3,
    truncated: false,
    reason: null,
    items: [
      { name: 'pc', value: '0x42015a2b' },
      { name: 'ps', value: '0x00060920' },
      { name: 'a1', value: '0x3fcdb1a0' },
    ],
  },
  memory: [{ address: '0x3fcdb1a0', length: 8, capturedBytes: 8, bytes: ['0x2a', '0x00', '0x00', '0x00', '0x00', '0x00', '0x00', '0x00'], truncated: false }],
  stack: null,
  stop: { stopId: `stop-${snapshotId}`, matched: true, reason: 'capture', at: NOW - 5000, source: 'capture-precheck' },
  missing: [],
  missingTotal: 0,
  budgetExhausted: false,
  elapsedMs: 12,
  limits: {},
  ...overrides,
});

/** 合成 Host `experimentExcerpt`（v1.3 B1：复验条件/判定/计数/异常样本引用）。 */
const experimentExcerptOf = (experimentId, overrides = {}) => ({
  available: true,
  experimentId,
  planId: 'plan-lora-01',
  state: 'completed',
  reason: 'trigger-complete',
  startedAt: NOW - 1000,
  endedAt: NOW - 100,
  conditions: {
    trigger: { source: 'serial_event', streamRef: 's1', contains: '+EVT:SENDED', gapThresholdMs: null },
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 1000 },
    repeat: 4,
    requiredEvents: 5,
    timeoutMs: 30_000,
    onGap: 'invalidate',
  },
  verdict: 'pass',
  pass: true,
  counts: { triggered: 5, events: 5, valid: 4, invalid: 0, abnormal: 0, passed: 4, duplicates: 0, filtered: 0, missedTriggers: 0 },
  stats: { minMs: 990, maxMs: 1050, meanMs: 1012.5 },
  abnormal: { count: 0, samples: [] },
  invalid: { count: 0, samples: [] },
  lateAudit: { received: 0, duplicates: 0 },
  ...overrides,
});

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
    operationKey: null,
    snapshotExcerpt: overrides.snapshotExcerpt ?? null,
    experimentExcerpt: overrides.experimentExcerpt ?? null,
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
  stopId: `stop-${snapshotId}`,
  snapshotExcerpt: snapshotExcerptOf(snapshotId),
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

/** 快照 TTL 过期的只读摘要形状（与 Host `excerptOfSnapshot` 的 expired 返回同形）。 */
const expiredExcerptOf = (snapshotId) => ({
  available: false,
  snapshotId,
  state: 'expired',
  reason: 'snapshot-expired',
});

/**
 * 自然发现（P1）的一整轮 TX 调试：open → capture → 复验 → close。
 * 全部是 Host 已有证据；窗口只通过 `devices.state` 读，不点击、不 force。
 */
const discoveryRoundOf = (round, { expired = false } = {}) => {
  const base = NOW - 6000 + round * 2000;
  const snapshotId = `snap-nat-${round}`;
  const open = dbgFeedback({
    operationId: `op-nat-${round}-open`,
    observedAt: base,
    action: 'debug.session.open',
    phase: 'waiting',
    coreState: 'running',
    restore: 'none',
  });
  const capture = captureFeedbackOf(`op-nat-${round}-cap`, base + 300, snapshotId);
  const captureOp = expired
    ? {
      ...capture,
      snapshotState: 'expired',
      expired: true,
      expiredReason: 'snapshot-expired',
      snapshotExcerpt: expiredExcerptOf(snapshotId),
      result: {
        ...capture.result,
        snapshotState: 'expired',
        expired: true,
        expiredReason: 'snapshot-expired',
      },
    }
    : capture;
  const experiment = dbgFeedback({
    operationId: `op-nat-${round}-exp`,
    observedAt: base + 600,
    action: 'debug.experiment',
    phase: 'completed',
    coreState: 'running',
    restore: 'none',
    experimentExcerpt: experimentExcerptOf(`experiment-nat-${round}`),
  });
  const close = closeFeedbackOf(`op-nat-${round}-close`, base + 900);
  return { open, capture: captureOp, experiment, close, operations: [open, captureOp, experiment, close] };
};

const discoveryRounds = (options = {}) => {
  const first = discoveryRoundOf(1, options);
  const second = discoveryRoundOf(2, options);
  return { first, second, operations: [...first.operations, ...second.operations] };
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

/**
 * `stateOf` 额外接受 Host 的有界操作列表（`debugOperations`，新的在前或旧的在前都按
 * 窗口模型的实际读取顺序处理；这里按时间顺序给）。`meta` 可带 Host 原总数/截断标记
 * （P2）；缺省时保持旧 Host 形状（不补 total）。
 */
const stateOf = (device, feedback, operations = null, meta = null) => ({
  ...device,
  recent: feedback === null && operations === null
    ? null
    : {
      feedback,
      evidenceRef: feedback?.evidenceRef ?? null,
      capturedAt: NOW,
      ...operations === null ? {} : {
        debugOperations: {
          operations,
          truncated: meta?.truncated === true || (Number.isInteger(meta?.total) && meta.total > operations.length),
          limit: Number.isInteger(meta?.limit) ? meta.limit : 16,
          ...Number.isInteger(meta?.total) ? { total: meta.total } : {},
          ...Number.isInteger(meta?.omitted) ? { omitted: meta.omitted } : {},
        },
      },
    },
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
        // B1：快照正文探针（源码 PC/符号、变量、寄存器、内存、停止原因、复验摘要）。
        snapshot: {
          state: scene.getAttribute('data-dsh-debug-scene-snapshot-excerpt'),
          container: scene.querySelector('[data-dsh-scene-snapshot]')?.getAttribute('data-dsh-scene-snapshot') ?? null,
          sourcePc: scene.querySelector('[data-dsh-scene-source-pc]')?.getAttribute('data-dsh-scene-source-pc') ?? null,
          sourceSymbol: scene.querySelector('[data-dsh-scene-source-pc]')?.getAttribute('data-dsh-scene-source-symbol') ?? null,
          sourceLine: scene.querySelector('[data-dsh-scene-source-line]')?.getAttribute('data-dsh-scene-source-line') ?? null,
          stopReason: scene.querySelector('[data-dsh-scene-field="stop-reason"] dd')?.getAttribute('data-dsh-scene-stop-reason') ?? null,
          registers: Array.from(scene.querySelectorAll('[data-dsh-scene-register]')).map((node) => ({
            name: node.getAttribute('data-dsh-scene-register'),
            value: node.getAttribute('data-dsh-scene-register-value'),
          })),
          variables: Array.from(scene.querySelectorAll('[data-dsh-scene-variable]')).map((node) => ({
            name: node.getAttribute('data-dsh-scene-variable'),
            value: node.getAttribute('data-dsh-scene-variable-value'),
            state: node.getAttribute('data-dsh-scene-variable-state'),
          })),
          memory: Array.from(scene.querySelectorAll('[data-dsh-scene-memory]')).map((node) => ({
            address: node.getAttribute('data-dsh-scene-memory-address'),
            bytes: clip(node.getAttribute('data-dsh-scene-memory-bytes'), 160),
          })),
          experiment: {
            condition: clip(scene.querySelector('[data-dsh-scene-experiment-condition]')?.getAttribute('data-dsh-scene-experiment-condition'), 240),
            result: scene.querySelector('[data-dsh-scene-experiment-result]')?.getAttribute('data-dsh-scene-experiment-result') ?? null,
            counts: clip(scene.querySelector('[data-dsh-scene-experiment-counts]')?.getAttribute('data-dsh-scene-experiment-counts'), 200),
            abnormal: scene.querySelector('[data-dsh-scene-experiment-abnormal]')?.getAttribute('data-dsh-scene-experiment-abnormal') ?? null,
            sampleRef: scene.querySelector('[data-dsh-scene-experiment-sample-ref]')?.getAttribute('data-dsh-scene-experiment-sample-ref') ?? null,
          },
          // P2：集合级截断与预算省略的 DOM 证据（有就取原文）。
          truncated: {
            variables: scene.querySelector('[data-dsh-scene-variables-truncated]') !== null,
            registers: scene.querySelector('[data-dsh-scene-registers-truncated]') !== null,
            tasks: scene.querySelector('[data-dsh-scene-tasks-truncated]') !== null,
            missing: scene.querySelector('[data-dsh-scene-missing-truncated]') !== null,
          },
          excerptOmitted: Object.values(gaps).some((gap) => gap?.state === 'omitted'),
        },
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
      recordsTruncated: (() => {
        const note = node.querySelector('[data-dsh-debug-records-truncated]');
        return note ? clip(note.innerText, 240) : null;
      })(),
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
    script: (() => {
      // 旧现场来自 Host 已有证据：一条旧 capture + 随后的 close；窗口只读这两条。
      const oldCapture = captureFeedbackOf('op-old-cap-01', NOW - 8000, 'snap-old-01');
      const oldClose = closeFeedbackOf('op-old-close-01', NOW - 5000);
      return frozenListScript([TX_DEVICE], {
        'dev-lora-tx': stateOf(TX_DEVICE, oldClose, [oldCapture, oldClose]),
      }, [SESSIONS[0]]);
    })(),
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
    expect: ['旧记录可展开：源码 PC/符号、变量与寄存器原值来自 Host 已有快照，展开产生零新增 Host 调用', '无调试发起入口/无停止按钮；行号单独标未采集'],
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
        dbgFeedback({
          operationId: 'op-lora-exp-01',
          observedAt: NOW - 100,
          action: 'debug.experiment',
          phase: 'completed',
          coreState: 'running',
          restore: 'none',
          experimentExcerpt: experimentExcerptOf('experiment-lora-01'),
        }),
      ];
      let txCalls = 0;
      return deviceScript([TX_DEVICE, RX_DEVICE], {
        'dev-lora-tx': () => {
          const item = sequence[Math.min(txCalls, sequence.length - 1)];
          txCalls += 1;
          // N1：每次投影都带截至当前的 Host 操作小列表；窗口即使错过一次轮询也能补回。
          return stateOf(TX_DEVICE, item, sequence.slice(0, Math.min(txCalls, sequence.length)));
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
      const capture = captureFeedbackOf('op-after-cap-01', NOW - 5000, 'snap-after-01');
      const close = closeFeedbackOf('op-after-close-01', NOW - 1200);
      return deviceScript([TX_DEVICE], {
        'dev-lora-tx': () => {
          stateCalls += 1;
          // 第一次留一次 capture 的旧现场，随后是对话停止后的 close；两次都只是 Host 已有证据。
          // 操作列表让「结束后才打开窗口」也能补回旧 capture（N1 + S3）。
          return stateCalls <= 1
            ? stateOf(TX_DEVICE, capture, [capture])
            : stateOf(TX_DEVICE, close, [capture, close]);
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
    expect: ['结束后标题行不显示「调试中」；旧 capture 现场可展开：同一 operationId/snapshotId/会话/代次/恢复/完整性，且显示寄存器/变量原值', '展开/收起零新增设备/调试 Host 调用'],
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
      const capture = captureFeedbackOf('op-new-cap-01', NOW - 200, 'snap-new-01');
      const halt = dbgFeedback({
        operationId: 'op-new-halt-02', observedAt: NOW - 50,
        action: 'debug.control.halt', phase: 'succeeded', coreState: 'halted', restore: 'none',
      });
      return deviceScript([TX_DEVICE], {
        'dev-lora-tx': () => {
          stateCalls += 1;
          return stateCalls <= 1
            ? stateOf(TX_DEVICE, capture, [capture])
            : stateOf(TX_DEVICE, halt, [capture, halt]);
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
  {
    // P1 专家复审返工：首读为空 + 设备目录签名恒定；两轮完整 TX 在两次刷新之间独立完成。
    // 窗口不点击、不 force、不重挂载，只靠既有 2s 只读发现轮询自动补齐。
    id: 'V13-S5-NATURAL-DISCOVERY',
    page: 'v1.3-readonly',
    state: 'S5-自然发现-两轮TX自动补齐',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: SESSIONS,
    script: (() => {
      const { first, second, operations } = discoveryRounds();
      let startedAt = null;
      let txStateCalls = 0;
      return deviceScript([TX_DEVICE, RX_DEVICE], {
        'dev-lora-tx': () => {
          txStateCalls += 1;
          if (startedAt === null) startedAt = Date.now();
          // 首读为空：窗口打开时 Host 还没有任何调试操作。
          if (txStateCalls === 1) return stateOf(TX_DEVICE, null, null);
          const elapsed = Date.now() - startedAt;
          // 设备目录（devices.list）每拍都相同，签名恒定；轮次按时间在两次刷新之间完成。
          if (elapsed < 2_200) return stateOf(TX_DEVICE, first.close, first.operations, { total: 4 });
          return stateOf(TX_DEVICE, second.close, operations, { total: 8 });
        },
        'dev-lora-rx': stateOf(RX_DEVICE, deviceFeedback),
      });
    })(),
    streams: (id) => [streamSnapshot(SESSIONS.find((row) => row.id === id) ?? SESSIONS[0])],
    steps: [
      ...splitSteps,
      wait(9_600),
      hostCalls(),
      probeStep,
      // 展开只读现场：只改本地阅读键，不产生任何 Host 调用。
      click('[data-dsh-debug-record-key="op:op-nat-1-cap"] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: [
      '首读为空、设备签名恒定；不点击/不 force/不重挂载，两轮 TX（open→capture→复验→close）自动补齐且去重',
      '发送端两轮记录齐全、接收端 0 条不串台；展开旧现场零新增 Host 调用；窗口 debug.* 调用为 0',
    ],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
  {
    // P1 专家复审返工：快照 TTL 到期后，既有轮询自动把旧现场撤回（不继续显示旧值）。
    id: 'V13-S5-NATURAL-TTL-WITHDRAW',
    page: 'v1.3-readonly',
    state: 'S5-自然发现-TTL过期撤回',
    viewport: '1440x900',
    needs: 'scripted',
    sessions: SESSIONS,
    script: (() => {
      const live = discoveryRounds();
      const expired = discoveryRounds({ expired: true });
      let startedAt = null;
      let txStateCalls = 0;
      return deviceScript([TX_DEVICE], {
        'dev-lora-tx': () => {
          txStateCalls += 1;
          if (startedAt === null) startedAt = Date.now();
          if (txStateCalls === 1) return stateOf(TX_DEVICE, null, null);
          const elapsed = Date.now() - startedAt;
          if (elapsed < 2_200) return stateOf(TX_DEVICE, live.first.close, live.first.operations, { total: 4 });
          if (elapsed < 4_400) return stateOf(TX_DEVICE, live.second.close, live.operations, { total: 8 });
          // TTL 到期（模拟 Host 的快照过期裁决）：同一批 operationId 仍列出，摘要如实变 expired。
          return stateOf(TX_DEVICE, expired.second.close, expired.operations, { total: 8 });
        },
      }, [SESSIONS[0]]);
    })(),
    streams: (id) => (id === 's1' ? [streamSnapshot(SESSIONS[0])] : []),
    steps: [
      ...openSingle,
      wait(9_600),
      hostCalls(),
      probeStep,
      click('[data-dsh-debug-record-key="op:op-nat-1-cap"] > summary'),
      wait(400),
      hostCalls(),
      probeStep,
    ],
    expect: [
      'TTL 到期后过期现场自动撤回：寄存器/变量不再显示旧值，缺口如实标「已过期」',
      '记录仍保留（同一 operationId 未去重丢失），展开零新增 Host 调用，窗口 debug.* 调用为 0',
    ],
    measure: ['[data-dsh-debug-records]', '[data-dsl-log-session="s1"]'],
  },
];
