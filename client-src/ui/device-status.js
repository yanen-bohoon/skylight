/**
 * 按会话的调试提示（pane 标题行 + 局部提示行）。
 *
 * 纯渲染：输入是 `model/device-status-model` 的 `PaneDebugStatusModel` 单会话视图，
 * 输出只属于该 pane 的节点。普通运行没有调试反馈就不渲染；有调试会话时标题行保留
 * 一枚「调试中」细节块，只有等待/命中断点/恢复失败/未知才多一条局部提示。
 *
 * A7 同源字段（operationId/observedAt/snapshotId/evidenceRef/core/restore/source，
 * stale 与 expired 分开）保留在 `[data-sh-device-summary]` 里，用原生 details 元素
 * 展开完整结果；没有引用就写「无法定位」，不猜。
 */

import { formatHostTime, hostTimeDate } from '../lib/model-helpers.js';
import { translateZh } from '../lib/i18n.js';
import { paneDebugActiveOf, paneDebugStopStateOf } from '../model/device-status-model.js';

/** 绝对时间（本地时区）：最后观测不能只给相对时间。 */
export function absoluteTimeText(value) {
  const date = hostTimeDate(value);
  if (date === null || Number.isNaN(date.getTime())) return null;
  const pad = (number, length = 2) => String(number).padStart(length, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function fieldOf(feedback, key) {
  if (feedback === null || typeof feedback !== 'object') return null;
  if (feedback[key] !== undefined && feedback[key] !== null) return feedback[key];
  const result = feedback.result !== null && typeof feedback.result === 'object' ? feedback.result : {};
  return result[key] !== undefined && result[key] !== null ? result[key] : null;
}

function restoreOf(feedback) {
  const value = fieldOf(feedback, 'restore');
  if (value !== null && typeof value === 'object') {
    return typeof value.status === 'string' ? value.status : 'unknown';
  }
  return typeof value === 'string' ? value : null;
}

/**
 * Host 的 `result.source`（real/simulated）优先；没有 result 的旧/替代后端按
 * 反馈自带的 simulated/openocd 事实标注，最后才退回 source=debug，不冒充 real。
 */
function sourceOf(feedback) {
  const result = feedback?.result !== null && typeof feedback?.result === 'object' ? feedback.result : {};
  if (typeof result.source === 'string' && result.source !== '') return result.source;
  if (feedback?.source === 'debug') {
    if (feedback.simulated === true) return 'simulated';
    if (feedback.openocd === true) return 'openocd';
  }
  return typeof feedback?.source === 'string' && feedback.source !== '' ? feedback.source : null;
}

function observedAtOf(feedback) {
  if (Number.isFinite(feedback?.observedAt)) return feedback.observedAt;
  if (Number.isFinite(feedback?.hostTime)) return feedback.hostTime;
  return null;
}

function snapshotIdOf(feedback, ref) {
  if (typeof feedback?.snapshotId === 'string' && feedback.snapshotId !== '') return feedback.snapshotId;
  if (ref !== null && typeof ref === 'object' && typeof ref.snapshotId === 'string' && ref.snapshotId !== '') {
    return ref.snapshotId;
  }
  return null;
}

/** 完整结果：所有 A7 字段原样列出，`stale` 与 `expired` 分开。 */
export function feedbackFullTextOf(feedback, ref, t = translateZh) {
  if (feedback === null || typeof feedback !== 'object') return '';
  const operationId = fieldOf(feedback, 'operationId');
  const observedAt = observedAtOf(feedback);
  const rows = [
    ['operationId', operationId],
    ['action', fieldOf(feedback, 'action')],
    ['phase', fieldOf(feedback, 'phase')],
    ['sessionId', fieldOf(feedback, 'sessionId')],
    ['generation', fieldOf(feedback, 'generation')],
    ['runId', fieldOf(feedback, 'runId')],
    ['core', fieldOf(feedback, 'coreState')],
    ['coreState', fieldOf(feedback, 'coreState')],
    ['restore', restoreOf(feedback)],
    ['source', sourceOf(feedback)],
    ['snapshotId', snapshotIdOf(feedback, ref)],
    ['snapshotState', fieldOf(feedback, 'snapshotState')],
    ['expired', fieldOf(feedback, 'expired')],
    ['expiredReason', fieldOf(feedback, 'expiredReason')],
    ['observedAt', observedAt],
    ['stale', fieldOf(feedback, 'stale')],
    ['staleReason', fieldOf(feedback, 'staleReason')],
    ['captureStatus', fieldOf(feedback, 'captureStatus')],
    ['before', fieldOf(feedback, 'before')],
    ['after', fieldOf(feedback, 'after')],
    ['stopId', fieldOf(feedback, 'stopId')],
    ['error', fieldOf(feedback, 'error')],
    ['warning', fieldOf(feedback, 'warning')],
    ['evidenceRef', ref],
  ];
  const lines = [];
  for (const [key, value] of rows) {
    if (value === null || value === undefined) continue;
    lines.push(`${key}=${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
  }
  const fullText = typeof feedback.fullText === 'string' ? feedback.fullText
    : (typeof feedback.text === 'string' ? feedback.text : '');
  if (fullText !== '') lines.push(`${t('deviceFeedbackFullResult') ?? 'text'}=${fullText}`);
  return lines.join('\n');
}

function evidenceTextOf(ref, snapshotId, operationId, t) {
  if (ref === null || typeof ref !== 'object') return t('deviceEvidenceMissing');
  if (ref.kind === 'snapshot') {
    return `${t('deviceEvidence')}：snapshot · snapshotId=${ref.snapshotId ?? snapshotId ?? ''}`;
  }
  if (ref.kind === 'operation') {
    return `${t('deviceEvidence')}：operation · operationId=${ref.operationId ?? operationId ?? ''}`;
  }
  return `${t('deviceEvidence')}：${ref.kind} · ${ref.kind === 'log' ? `offsetBytes=${ref.offsetBytes ?? 0}` : `byteOffset=${ref.byteOffset ?? 0}`}`;
}

const HINT_COPY = Object.freeze({
  waiting: Object.freeze({ title: 'debugHintWaitingTitle', body: 'debugHintWaitingBody' }),
  breakpoint: Object.freeze({ title: 'debugHintBreakpointTitle', body: 'debugHintBreakpointBody' }),
  'resume-failed': Object.freeze({ title: 'debugHintResumeFailedTitle', body: 'debugHintResumeFailedBody' }),
  unknown: Object.freeze({ title: 'debugHintUnknownTitle', body: 'debugHintUnknownBody' }),
});

const STOP_HINT_COPY = Object.freeze({
  stopping: Object.freeze({ title: 'debugHintStoppingTitle', body: 'debugHintStoppingBody' }),
  'cleanup-failed': Object.freeze({ title: 'debugHintCleanupFailedTitle', body: 'debugHintCleanupFailedBody' }),
  'restore-unverified': Object.freeze({ title: 'debugHintRestoreUnverifiedTitle', body: 'debugHintRestoreUnverifiedBody' }),
  unknown: Object.freeze({ title: 'debugHintUnknownTitle', body: 'debugHintUnknownBody' }),
});

function stopHintKindOf(stop) {
  if (stop === null || typeof stop !== 'object') return null;
  if (stop.state === 'stopping' || stop.state === 'cleanup-failed' || stop.state === 'restore-unverified') return stop.state;
  if (stop.state === 'unknown') return 'unknown';
  return null;
}

function stopStateTextOf(stop, t) {
  if (stop === null || typeof stop !== 'object') return null;
  if (stop.state === 'stopping') return `${t('debugRecordStopping')}（${t('debugCleanupStopping')}）`;
  if (stop.state === 'cleanup-complete') return t('debugRecordCleanupComplete');
  if (stop.state === 'cleanup-failed') return t('debugRecordCleanupFailed');
  if (stop.state === 'restore-unverified') return t('debugRecordRestoreUnverified');
  if (stop.state === 'unknown') return t('debugRecordStopUnknown');
  return null;
}

function stopTagOf(stop, t) {
  if (stop === null || typeof stop !== 'object') return null;
  if (stop.state === 'stopping') return t('debugRecordStopping');
  if (stop.state === 'cleanup-complete') return t('debugRecordCleanupComplete');
  if (stop.state === 'cleanup-failed') return t('debugRecordCleanupFailed');
  if (stop.state === 'restore-unverified') return t('debugRecordRestoreUnverified');
  if (stop.state === 'unknown') return t('debugRecordStopUnknown');
  return null;
}

function cleanupTextOf(stop, t) {
  if (stop === null || typeof stop !== 'object') return null;
  if (stop.state === 'stopping') return t('debugCleanupStopping');
  if (stop.state === 'cleanup-complete') return t('debugCleanupComplete');
  if (stop.state === 'cleanup-failed') return t('debugCleanupFailed');
  if (stop.state === 'restore-unverified') return t('debugCleanupRestoreUnverified');
  return t('debugCleanupUnknown');
}

function renderStopHint(h, view, record, t) {
  const stop = record !== null && record.stop !== null && record.stop !== undefined
    ? record.stop
    : (view.feedback !== null && typeof view.feedback === 'object' ? paneDebugStopStateOf(view.feedback) : null);
  const kind = stopHintKindOf(stop);
  if (kind === null) return null;
  const copy = STOP_HINT_COPY[kind];
  const dotClass = kind === 'stopping' ? 'dsl-dot-amber' : (kind === 'unknown' ? 'dsl-dot-gray' : 'dsl-dot-red');
  const operationId = record?.operationId ?? (view.feedback?.operationId ?? null);
  const phase = record?.phase ?? (view.feedback?.phase ?? null);
  const generation = Number.isInteger(record?.generation) ? record.generation : null;
  return h('div', {
    key: 'debug-hint',
    className: `dsl-presence dsl-presence-debug dsl-presence-debug-${kind}`,
    role: kind === 'stopping' || kind === 'unknown' ? 'status' : 'alert',
    'aria-live': 'polite',
    'data-dsh-debug-hint': kind,
    'data-dsh-debug-session': view.sessionId,
    'data-dsh-debug-generation': generation === null ? undefined : String(generation),
    'data-dsl-session-id': view.sessionId,
  },
    h('span', { key: 'dot', className: `dsl-dot ${dotClass}` }),
    h('div', { key: 'main', className: 'dsl-presence-main' },
      h('b', null, t(copy.title)),
      h('span', { className: 'dsl-presence-sub' }, t(copy.body)),
      phase === null ? null : h('span', { className: 'dsl-presence-sub' }, `phase=${phase}`),
      operationId === null
        ? null
        : h('span', { className: 'dsl-presence-sub' }, `${t('deviceFeedbackOperation')}：${operationId}`),
    ),
  );
}

function renderInactiveStopHint(h, view, t) {
  const records = Array.isArray(view.records) ? view.records : [];
  const latest = records.length > 0 ? records[records.length - 1] : null;
  return renderStopHint(h, view, latest, t);
}

/**
 * 单会话调试提示。
 *
 * 返回 `{ chip, hint }`：
 * - `chip`：标题行里的「调试中」details 块（无调试反馈时为 null）；
 * - `hint`：只有等待/命中断点/恢复失败/未知时才有的局部单条提示（其余为 null）。
 *
 * `view` 来自 `PaneDebugStatusModel` 快照；`sessionId` 由调用方按 pane 显式传入，
 * 渲染层不再猜「当前焦点是谁」。
 */
export function renderPaneDebugStatus(h, view, handlers = {}) {
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const none = Object.freeze({ chip: null, hint: null });
  if (view === null || typeof view !== 'object') return none;
  const active = view.active === true
    && view.feedback !== null && typeof view.feedback === 'object'
    && paneDebugActiveOf(view.feedback);
  if (!active) {
    // 调试结束/停止后标题行不保留「调试中」，但停止中/清理失败/恢复未确认仍需一条局部提示。
    const stopHint = renderInactiveStopHint(h, view, t);
    return stopHint === null ? none : Object.freeze({ chip: null, hint: stopHint });
  }
  const feedback = view.feedback;
  const ref = feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object'
    ? feedback.evidenceRef
    : (view.evidenceRef !== null && typeof view.evidenceRef === 'object' ? view.evidenceRef : null);
  const operationId = typeof feedback.operationId === 'string' && feedback.operationId !== ''
    ? feedback.operationId
    : null;
  const observedAt = observedAtOf(feedback);
  const observedText = observedAt === null ? null : (absoluteTimeText(observedAt) ?? formatHostTime(observedAt, '—'));
  const snapshotId = snapshotIdOf(feedback, ref);
  const core = typeof feedback.coreState === 'string' && feedback.coreState !== '' ? feedback.coreState : null;
  const generation = Number.isInteger(fieldOf(feedback, 'generation')) ? fieldOf(feedback, 'generation') : null;
  const restore = restoreOf(feedback);
  const source = sourceOf(feedback);
  const stale = feedback.stale === true;
  const expired = feedback.expired === true;
  const expiredReason = typeof feedback.expiredReason === 'string' && feedback.expiredReason !== ''
    ? feedback.expiredReason
    : null;
  const evidenceText = evidenceTextOf(ref, snapshotId, operationId, t);
  const openable = ref !== null && typeof ref === 'object' && (ref.kind === 'log' || ref.kind === 'raw');
  const fullText = feedbackFullTextOf(feedback, ref, t);
  const refresh = typeof handlers.onRefresh === 'function' ? handlers.onRefresh : null;
  const openEvidence = typeof handlers.onOpenEvidence === 'function' ? handlers.onOpenEvidence : null;

  const summaryChildren = [
    h('span', { key: 'tag', className: 'dsl-debug-chip-tag' }, t('debugActive')),
    operationId === null
      ? null
      : h('span', {
        key: 'operation',
        'data-sh-device-operation-id': operationId,
        className: 'dsl-debug-chip-op',
      }, operationId),
    core === null ? null : h('span', { key: 'core', 'data-sh-device-core': core }, `core=${core}`),
    restore === null ? null : h('span', { key: 'restore', 'data-sh-device-restore': restore }, `restore=${restore}`),
    source === null ? null : h('span', { key: 'source', 'data-sh-device-source': source }, `source=${source}`),
    snapshotId === null
      ? null
      : h('span', {
        key: 'snapshot',
        'data-sh-device-snapshot-id': snapshotId,
      }, `${t('deviceFeedbackSnapshot')} ${snapshotId}`),
    observedAt === null
      ? null
      : h('span', {
        key: 'observed',
        'data-sh-device-feedback-observed-at': String(observedAt),
        title: observedText ?? undefined,
      }, `${t('deviceFeedbackObservedAt')} ${observedText ?? formatHostTime(observedAt, '—')}`),
    h('span', { key: 'evidence', 'data-sh-device-evidence': ref === null ? 'missing' : ref.kind, title: fullText },
      evidenceText),
    expired
      ? h('span', {
        key: 'expired',
        'data-sh-device-feedback-expired': 'true',
        ...expiredReason === null ? {} : { 'data-sh-device-feedback-expired-reason': expiredReason },
        className: 'dsl-debug-chip-expired',
      }, `${t('deviceFeedbackExpired')}${expiredReason === null ? '' : `（${expiredReason}）`}`)
      : null,
    stale
      ? h('span', {
        key: 'stale',
        'data-sh-device-feedback-stale': 'true',
        className: 'dsl-debug-chip-stale',
      }, t('deviceStaleSuffix'))
      : null,
  ].filter((part) => part !== null);

  const chip = h('details', {
    key: 'debug-chip',
    className: 'dsl-debug-chip',
    // A7 的稳定选择器：现在挂在所属 pane 的标题行，按会话绑定（见 data-dsh-debug-session）。
    'data-sh-device-summary': 'true',
    'data-sh-device-feedback-details': 'true',
    'data-sh-device-session-id': view.sessionId,
    'data-dsh-debug-session': view.sessionId,
    'data-dsh-debug-generation': generation === null ? undefined : String(generation),
    'data-dsh-debug-kind': view.kind ?? 'debugging',
    'data-sh-device-feedback-source': typeof feedback.source === 'string' ? feedback.source : 'unknown',
    // 展开完整证据是按需刷新点：只重读设备投影，不发任何调试动作。
    onToggle: (event) => {
      const open = event !== null && typeof event === 'object'
        && event.currentTarget !== null && event.currentTarget !== undefined
        && event.currentTarget.open === true;
      if (open && refresh !== null) refresh();
    },
  },
    h('summary', { key: 'summary', className: 'dsl-debug-chip-summary', title: fullText }, summaryChildren),
    h('pre', {
      key: 'full',
      className: 'dsl-debug-chip-full',
      'data-sh-device-feedback-full': 'true',
    }, fullText),
    openable && openEvidence !== null
      ? h('button', {
        key: 'open-evidence',
        type: 'button',
        className: 'sh-btn',
        'data-sh-device-evidence-open': ref.kind,
        onClick: () => openEvidence(ref),
      }, ref.kind === 'log' ? t('deviceOpenInLog') : t('deviceOpenInHistory'))
      : null,
    refresh === null
      ? null
      : h('button', {
        key: 'refresh',
        type: 'button',
        className: 'sh-btn',
        'data-sh-device-refresh': 'true',
        onClick: () => refresh(),
      }, t('deviceRefresh')),
  );

  const copy = HINT_COPY[view.kind] ?? null;
  const hint = copy === null
    ? null
    : h('div', {
      key: 'debug-hint',
      className: `dsl-presence dsl-presence-debug dsl-presence-debug-${view.kind}`,
      role: view.kind === 'resume-failed' ? 'alert' : 'status',
      'aria-live': 'polite',
      'data-dsh-debug-hint': view.kind,
      'data-dsh-debug-session': view.sessionId,
      'data-dsh-debug-generation': generation === null ? undefined : String(generation),
      'data-dsl-session-id': view.sessionId,
    },
      h('span', { key: 'dot', className: `dsl-dot ${view.kind === 'resume-failed' ? 'dsl-dot-red' : 'dsl-dot-amber'}` }),
      h('div', { key: 'main', className: 'dsl-presence-main' },
        h('b', null, t(copy.title)),
        h('span', { className: 'dsl-presence-sub' }, t(copy.body)),
        operationId === null
          ? null
          : h('span', { className: 'dsl-presence-sub' }, `${t('deviceFeedbackOperation')}：${operationId}`),
      ),
    );

  return Object.freeze({ chip, hint });
}

/* ───────────────────────── 过程记录与只读现场 ───────────────────────── */

function sceneGapNode(h, key, label, state, text) {
  return h('div', {
    key: `gap-${key}`,
    className: 'dsl-debug-scene-gap',
    'data-dsh-scene-gap': key,
    'data-dsh-scene-gap-state': state,
  },
    h('b', null, label),
    h('span', null, text),
  );
}

function sceneFieldRow(h, key, label, value, attrs = {}) {
  return h('div', {
    key: `field-${key}`,
    className: 'dsl-debug-scene-row',
    'data-dsh-scene-field': key,
  },
    h('dt', null, label),
    h('dd', attrs, value),
  );
}

function snapshotStateTextOf(state, reason, t) {
  if (state === 'expired') return `${t('debugSceneExpired')}${reason === null ? '' : `（${reason}）`}`;
  if (state === 'evicted') return `${t('debugSceneEvicted')}${reason === null ? '' : `（${reason}）`}`;
  if (state === 'unknown') return t('debugSceneValidityUnknown');
  if (state === 'mismatch') return t('debugSceneSnapshotMismatch');
  return t('debugSceneSnapshotUnavailable');
}

function sceneSnapshotSection(h, key, label, children, attrs = {}) {
  return h('section', {
    key: `snapshot-${key}`,
    className: 'dsl-debug-scene-snapshot-section',
    'data-dsh-scene-snapshot-section': key,
    ...attrs,
  },
    h('b', { key: 'label', className: 'dsl-debug-scene-snapshot-label' }, label),
    ...(Array.isArray(children) ? children : [children]).filter((child) => child !== null && child !== undefined),
  );
}

function sceneValueLine(h, key, text, attrs = {}) {
  return h('div', { key, className: 'dsl-debug-scene-value', ...attrs }, text);
}

function symbolTextOf(source, t) {
  const symbol = source?.symbol ?? null;
  if (symbol === null) {
    return source?.captured === false ? t('debugSceneSourcePcGap') : t('debugSceneSourceSymbolGap');
  }
  const offset = Number.isInteger(symbol.offset) ? `+0x${symbol.offset.toString(16)}` : '';
  const nearest = symbol.containsPc === false ? t('debugSceneSymbolNearestOnly') : '';
  return `${symbol.name ?? '?'}${offset}${nearest}`;
}

/**
 * 快照正文（B1）：只渲染 Host 只读投影给的有界 `snapshotExcerpt`。
 * 有值就显示原值；行号/上下文单独标“未采集”，与变量/寄存器的“未提供”分开。
 */
function renderSnapshotExcerpt(h, excerpt, t) {
  const source = excerpt.source !== null && typeof excerpt.source === 'object' ? excerpt.source : {};
  const elf = source.elf !== null && typeof source.elf === 'object' ? source.elf : null;
  const registerItems = Array.isArray(excerpt.registers?.items) ? excerpt.registers.items : [];
  const variableItems = Array.isArray(excerpt.variables?.items) ? excerpt.variables.items : [];
  const taskItems = Array.isArray(excerpt.tasks?.items) ? excerpt.tasks.items : [];
  const memoryBlocks = Array.isArray(excerpt.memory) ? excerpt.memory : [];
  const missingRegisters = Array.isArray(excerpt.missing)
    ? excerpt.missing.filter((item) => item?.kind === 'register' && typeof item?.name === 'string')
    : [];
  const sections = [];

  sections.push(sceneSnapshotSection(h, 'source', t('debugSceneSourceContext'), [
    sceneValueLine(h, 'pc',
      source.captured === true
        ? `${t('debugSceneSourcePc')} ${source.pc} · ${t('debugSceneSourceSymbol')} ${symbolTextOf(source, t)}`
        : t('debugSceneSourcePcGap'),
      {
        'data-dsh-scene-source-pc': typeof source.pc === 'string' ? source.pc : 'not-captured',
        'data-dsh-scene-source-symbol': typeof source.symbol?.name === 'string' ? source.symbol.name : 'not-captured',
      }),
    elf === null
      ? null
      : sceneValueLine(h, 'elf',
        `ELF ${elf.ref ?? '—'} · sha256=${typeof elf.sha256 === 'string' ? elf.sha256.slice(0, 12) : '—'}… · `
        + `match=${elf.match?.verified === true ? 'verified' : 'unverified'}`,
        { 'data-dsh-scene-source-elf': typeof elf.ref === 'string' ? elf.ref : 'unknown' }),
    sceneValueLine(h, 'line',
      source.line?.available === true
        ? `${t('debugSceneSourceLine')} ${source.line.text ?? ''}`
        : t('debugSceneSourceLineGap'),
      { 'data-dsh-scene-source-line': source.line?.available === true ? 'available' : 'not-captured' }),
  ], {
    'data-dsh-scene-source': source.captured === true ? 'available' : 'not-captured',
  }));

  sections.push(sceneSnapshotSection(h, 'variables', t('debugSceneVariables'),
    variableItems.length === 0
      ? [sceneValueLine(h, 'empty', t('debugSceneVariablesEmpty'), { 'data-dsh-scene-variables-gap': 'not-captured' })]
      : [
        ...variableItems.map((item) => sceneValueLine(h, `var-${item.name ?? item.address ?? 'x'}`,
          `${item.name ?? '?'} = ${item.status === 'ok' ? (item.value ?? '—') : t('debugSceneNotCapturedShort')}`
          + `（${item.address ?? '—'} · size=${item.size ?? '—'}${item.truncatedValue === true ? ' · ' + t('debugSceneValueFirst8') : ''}`
          + `${item.symbolMatch === null || item.symbolMatch === undefined ? '' : ` · match=${item.symbolMatch}`}）`,
          {
            'data-dsh-scene-variable': item.name ?? 'unknown',
            'data-dsh-scene-variable-state': item.status ?? 'unknown',
            ...typeof item.value === 'string' ? { 'data-dsh-scene-variable-value': item.value } : {},
          })),
        // P2：集合级截断要写清「共 N 个、只显示前 M 个」，别让有界摘要看起来像全集。
        ...excerpt.variables?.truncated === true
          ? [sceneValueLine(h, 'variables-truncated',
            t('debugSceneVariablesTruncated', {
              total: Number.isInteger(excerpt.variables.total) ? excerpt.variables.total : variableItems.length,
              shown: variableItems.length,
            }),
            { 'data-dsh-scene-variables-truncated': 'true' })]
          : [],
      ],
    { 'data-dsh-scene-variables': variableItems.length > 0 ? 'available' : 'not-captured' }));

  sections.push(sceneSnapshotSection(h, 'registers', t('debugSceneRegisters'),
    registerItems.length === 0
      ? [sceneValueLine(h, 'empty', t('debugSceneRegistersEmpty'), { 'data-dsh-scene-registers-gap': 'not-captured' })]
      : [
        ...registerItems.map((item) => sceneValueLine(h, `reg-${item.name}`,
          `${item.name} = ${item.value}`,
          {
            'data-dsh-scene-register': item.name,
            'data-dsh-scene-register-value': item.value,
          })),
        ...excerpt.registers?.truncated === true
          ? [sceneValueLine(h, 'registers-truncated',
            t('debugSceneRegistersTruncated', {
              total: Number.isInteger(excerpt.registers.total) ? excerpt.registers.total : registerItems.length,
              shown: registerItems.length,
            }),
            { 'data-dsh-scene-registers-truncated': 'true' })]
          : [],
        ...missingRegisters.length === 0
          ? []
          : [sceneValueLine(h, 'missing',
            `${t('debugSceneNotCapturedShort')}：${missingRegisters.map((item) => `${item.name}（${item.reason ?? '—'}）`).join('、')}`,
            { 'data-dsh-scene-registers-missing': missingRegisters.map((item) => item.name).join(',') })],
        // P2：missing 自身也有条数上限；只在确有省略时补集合级提示。
        ...Number.isInteger(excerpt.missingTotal) && Array.isArray(excerpt.missing) && excerpt.missingTotal > excerpt.missing.length
          ? [sceneValueLine(h, 'missing-truncated',
            t('debugSceneMissingTruncated', {
              total: excerpt.missingTotal,
              shown: excerpt.missing.length,
            }),
            { 'data-dsh-scene-missing-truncated': 'true' })]
          : [],
      ],
    { 'data-dsh-scene-registers': registerItems.length > 0 ? 'available' : 'not-captured' }));

  if (taskItems.length > 0) {
    sections.push(sceneSnapshotSection(h, 'tasks', t('debugSceneTasks'), [
      ...taskItems.map((item, index) => sceneValueLine(h, `task-${index}`,
        item.status === 'ok'
          ? `TCB ${item.currentTcbPointer ?? '—'}（${item.note ?? 'CPU0 current-TCB pointer'}）`
          : `未采集：${item.status ?? 'unknown'}`,
        {
          'data-dsh-scene-task': String(index),
          'data-dsh-scene-task-value': item.currentTcbPointer ?? 'not-captured',
        })),
      ...excerpt.tasks?.truncated === true
        ? [sceneValueLine(h, 'tasks-truncated',
          t('debugSceneTasksTruncated', {
            total: Number.isInteger(excerpt.tasks.total) ? excerpt.tasks.total : taskItems.length,
            shown: taskItems.length,
          }),
          { 'data-dsh-scene-tasks-truncated': 'true' })]
        : [],
    ], { 'data-dsh-scene-tasks': 'available' }));
  }

  if (memoryBlocks.length > 0) {
    sections.push(sceneSnapshotSection(h, 'memory', t('debugSceneMemory'),
      memoryBlocks.map((block, index) => sceneValueLine(h, `mem-${index}`,
        `${block.address ?? '—'} · ${block.capturedBytes ?? 0}/${block.length ?? 0}B`
        + `${block.truncated === true ? t('debugSceneTruncated') : ''}：${Array.isArray(block.bytes) ? block.bytes.join(' ') : ''}`,
        {
          'data-dsh-scene-memory': String(index),
          'data-dsh-scene-memory-address': block.address ?? 'unknown',
          'data-dsh-scene-memory-bytes': Array.isArray(block.bytes) ? block.bytes.join(' ') : '',
        })),
      { 'data-dsh-scene-memory-state': 'available' }));
  } else {
    sections.push(sceneSnapshotSection(h, 'memory', t('debugSceneMemory'),
      [sceneValueLine(h, 'empty', t('debugSceneMemoryEmpty'), { 'data-dsh-scene-memory-gap': 'not-captured' })],
      { 'data-dsh-scene-memory-state': 'not-captured' }));
  }

  if (excerpt.stack !== null && excerpt.stack !== undefined) {
    const stack = excerpt.stack;
    sections.push(sceneSnapshotSection(h, 'stack', t('debugSceneStack'),
      [sceneValueLine(h, 'stack',
        `${stack.pointer ?? '—'} · depth=${stack.depth ?? 0}${stack.truncated === true ? t('debugSceneTruncated') : ''}：`
        + `${Array.isArray(stack.words) ? stack.words.join(' ') : ''}`,
        { 'data-dsh-scene-stack': 'available' })],
      { 'data-dsh-scene-stack-state': 'available' }));
  }

  return sections;
}

/** 复验正文（B1）：条件/判定/计数/异常样本引用，全部来自 Host 已有实验摘要。 */
function renderExperimentExcerpt(h, excerpt, t) {
  if (excerpt.available !== true) {
    const state = excerpt.state === 'expired' || excerpt.state === 'evicted'
      ? 'evicted'
      : (excerpt.state === 'mismatch' ? 'mismatch' : 'not-provided');
    const text = state === 'evicted' ? t('debugSceneExperimentEvicted')
      : state === 'mismatch' ? t('debugSceneExperimentMismatch')
        : t('debugSceneExperimentUnavailable');
    return [
      sceneGapNode(h, 'reverify-condition', `${t('debugSceneReverify')} · ${t('debugSceneReverifyCondition')}`, state, text),
      sceneGapNode(h, 'reverify-result', `${t('debugSceneReverify')} · ${t('debugSceneReverifyResult')}`, state, text),
      sceneGapNode(h, 'reverify-anomaly', `${t('debugSceneReverify')} · ${t('debugSceneReverifyAnomaly')}`, state, text),
    ];
  }
  const conditions = excerpt.conditions !== null && typeof excerpt.conditions === 'object' ? excerpt.conditions : {};
  const compare = conditions.compare !== null && typeof conditions.compare === 'object' ? conditions.compare : {};
  const trigger = conditions.trigger !== null && typeof conditions.trigger === 'object' ? conditions.trigger : {};
  const counts = excerpt.counts !== null && typeof excerpt.counts === 'object' ? excerpt.counts : {};
  const samples = Array.isArray(excerpt.abnormal?.samples) ? excerpt.abnormal.samples : [];
  const conditionText = `${compare.metric ?? '—'} ${compare.op ?? '—'} ${compare.threshold ?? '—'}`
    + ` · repeat=${conditions.repeat ?? '—'} · requiredEvents=${conditions.requiredEvents ?? '—'}`
    + ` · timeoutMs=${conditions.timeoutMs ?? '—'} · onGap=${conditions.onGap ?? '—'}`
    + ` · trigger.contains=${trigger.contains ?? '—'}`;
  const resultText = excerpt.verdict === null || excerpt.verdict === undefined
    ? `${t('debugSceneExperimentState')} ${excerpt.state ?? '—'} · ${t('debugSceneExperimentRunning')}`
    : `${t('debugSceneExperimentState')} ${excerpt.state ?? '—'} · ${t('debugSceneExperimentVerdict')} `
      + `${excerpt.verdict} · pass=${excerpt.pass === null || excerpt.pass === undefined ? '—' : String(excerpt.pass)}`;
  const countText = `${t('debugSceneExperimentCounts')} valid=${counts.valid ?? '—'}`
    + ` · abnormal=${counts.abnormal ?? '—'} · invalid=${counts.invalid ?? '—'}`
    + ` · passed=${counts.passed ?? '—'} · events=${counts.events ?? '—'}`;
  const abnormalText = `${t('debugSceneExperimentAbnormal')} count=${excerpt.abnormal?.count ?? 0}`
    + (samples.length === 0 ? `（${t('debugSceneExperimentNone')}）` : `：${samples.map((sample) => (
      `${sample.ref ?? '—'} Δ=${sample.deltaMs ?? '—'}ms`
    )).join('；')}`);
  return [
    sceneSnapshotSection(h, 'experiment-condition', `${t('debugSceneReverify')} · ${t('debugSceneReverifyCondition')}`,
      [sceneValueLine(h, 'condition', conditionText, { 'data-dsh-scene-experiment-condition': conditionText })],
      { 'data-dsh-scene-experiment': 'available' }),
    sceneSnapshotSection(h, 'experiment-result', `${t('debugSceneReverify')} · ${t('debugSceneReverifyResult')}`,
      [sceneValueLine(h, 'result', resultText, {
        'data-dsh-scene-experiment-result': `${excerpt.verdict ?? 'pending'}|${excerpt.pass === null || excerpt.pass === undefined ? 'null' : String(excerpt.pass)}`,
      })],
      { 'data-dsh-scene-experiment-result-state': excerpt.verdict === null || excerpt.verdict === undefined ? 'pending' : 'available' }),
    sceneSnapshotSection(h, 'experiment-counts', `${t('debugSceneReverify')} · ${t('debugSceneExperimentCounts')}`,
      [sceneValueLine(h, 'counts', countText, { 'data-dsh-scene-experiment-counts': countText })],
      {}),
    sceneSnapshotSection(h, 'experiment-anomaly', `${t('debugSceneReverify')} · ${t('debugSceneReverifyAnomaly')}`,
      [sceneValueLine(h, 'anomaly', abnormalText, {
        'data-dsh-scene-experiment-abnormal': String(excerpt.abnormal?.count ?? 0),
        'data-dsh-scene-experiment-sample-ref': samples[0]?.ref ?? '',
      })],
      {}),
  ];
}

function renderDebugRecordScene(h, record, { t, onOpenEvidence }) {
  const feedback = record.feedback !== null && typeof record.feedback === 'object' ? record.feedback : {};
  const ref = record.evidenceRef !== null && typeof record.evidenceRef === 'object'
    ? record.evidenceRef
    : (feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object' ? feedback.evidenceRef : null);
  const operationId = record.operationId ?? fieldOf(feedback, 'operationId');
  const debugSessionId = record.debugSessionId ?? fieldOf(feedback, 'sessionId');
  const generationRaw = Number.isInteger(record.generation) ? record.generation : fieldOf(feedback, 'generation');
  const generation = Number.isInteger(generationRaw) ? generationRaw : null;
  const action = record.action ?? fieldOf(feedback, 'action');
  const phase = record.phase ?? fieldOf(feedback, 'phase');
  const observedAt = record.observedAt ?? observedAtOf(feedback);
  const observedText = observedAt === null ? null : (absoluteTimeText(observedAt) ?? formatHostTime(observedAt, '—'));
  const core = fieldOf(feedback, 'coreState');
  const restore = restoreOf(feedback);
  const source = sourceOf(feedback);
  const snapshotId = snapshotIdOf(feedback, ref);
  const snapshotState = fieldOf(feedback, 'snapshotState');
  const expired = fieldOf(feedback, 'expired') === true || ref?.expired === true
    || snapshotState === 'expired' || snapshotState === 'evicted';
  const expiredReason = fieldOf(feedback, 'expiredReason') ?? ref?.reason ?? null;
  const stale = fieldOf(feedback, 'stale') === true;
  const captureStatus = fieldOf(feedback, 'captureStatus');
  const before = fieldOf(feedback, 'before');
  const after = fieldOf(feedback, 'after');
  const stopId = fieldOf(feedback, 'stopId');
  const error = fieldOf(feedback, 'error');
  const warning = fieldOf(feedback, 'warning');
  const stop = record.stop ?? paneDebugStopStateOf(feedback);
  // B1：优先渲染 Host 只读投影带回的快照/实验正文；只有投影明确 unavailable 或缺失时才保留缺口。
  const snapshotExcerpt = record.snapshotExcerpt !== null && typeof record.snapshotExcerpt === 'object'
    ? record.snapshotExcerpt
    : null;
  const experimentExcerpt = record.experimentExcerpt !== null && typeof record.experimentExcerpt === 'object'
    ? record.experimentExcerpt
    : null;
  // P2：Host 明确说「摘要因 16 KiB 预算未附带」时，缺口文案要说明预算原因，
  // 不能写成「旧 Host 或非 capture 操作」；仍不伪造任何正文。
  const excerptOmitted = record.excerptOmitted === true || feedback.excerptOmitted === true;
  const excerptAvailable = snapshotExcerpt?.available === true;
  const excerptState = snapshotExcerpt !== null && snapshotExcerpt.available === false
    ? (typeof snapshotExcerpt.state === 'string' ? snapshotExcerpt.state : 'unavailable')
    : null;
  const excerptReason = snapshotExcerpt !== null && typeof snapshotExcerpt.reason === 'string'
    ? snapshotExcerpt.reason
    : null;
  const stopReason = excerptAvailable && snapshotExcerpt.stop !== null && typeof snapshotExcerpt.stop === 'object'
    ? snapshotExcerpt.stop
    : null;
  const stopReasonText = stopReason === null
    ? t('debugGapStopReason')
    : (typeof stopReason.reason === 'string' && stopReason.reason !== ''
      ? `${stopReason.reason}${typeof stopReason.stopId === 'string' ? `（${stopReason.stopId}）` : ''}`
      : (stopReason.matched === false ? t('debugSceneStopReasonUnmatched') : t('debugSceneNotProvided')));
  const stopReasonState = stopReason === null
    ? 'not-provided'
    : (typeof stopReason.reason === 'string' && stopReason.reason !== ''
      ? 'captured'
      : (stopReason.matched === false ? 'unmatched' : 'not-captured'));
  const completenessParts = [];
  if (captureStatus !== null) completenessParts.push(`captureStatus=${captureStatus}`);
  if (snapshotState !== null && snapshotState !== 'none') completenessParts.push(`snapshotState=${snapshotState}`);
  if (excerptAvailable) {
    if (typeof snapshotExcerpt.completeness === 'string' && snapshotExcerpt.completeness !== '') {
      completenessParts.push(`completeness=${snapshotExcerpt.completeness}`);
    }
    const consistency = snapshotExcerpt.consistency;
    if (consistency !== null && typeof consistency === 'object') {
      if (consistency.capturedWhileHalted === true) completenessParts.push('capturedWhileHalted=true');
      if (consistency.dmaOrOtherCoreMayWrite === true) completenessParts.push('dmaOrOtherCoreMayWrite=true');
    }
  }
  const completeness = completenessParts.length > 0
    ? completenessParts.join(' · ')
    : t('debugSceneNotProvided');
  const evidenceText = evidenceTextOf(ref, snapshotId, operationId, t);
  const openable = ref !== null && ref.kind !== undefined && (ref.kind === 'log' || ref.kind === 'raw');
  const fullText = feedbackFullTextOf(feedback, ref, t);
  const snapshotKnown = snapshotId !== null || (ref !== null && ref.kind === 'snapshot');
  const snapshotExpiredState = snapshotState === 'evicted' || expiredReason === 'snapshot-not-found'
    ? 'evicted'
    : ((expired || snapshotState === 'expired') ? 'expired' : null);

  const rows = [
    sceneFieldRow(h, 'operation', t('debugSceneOperation'),
      operationId ?? t('debugSceneNotProvided'),
      operationId === null ? {} : { 'data-dsh-scene-operation-id': operationId }),
    sceneFieldRow(h, 'session', t('debugSceneSession'),
      debugSessionId ?? t('debugSceneNotProvided'),
      debugSessionId === null ? {} : { 'data-dsh-scene-session': debugSessionId }),
    sceneFieldRow(h, 'generation', t('debugSceneGeneration'),
      generation === null ? t('debugSceneNotProvided') : String(generation),
      generation === null ? {} : { 'data-dsh-scene-generation': String(generation) }),
    sceneFieldRow(h, 'action', t('debugSceneAction'),
      action ?? t('debugSceneNotProvided'),
      action === null ? {} : { 'data-dsh-scene-action': action }),
    sceneFieldRow(h, 'phase', t('debugScenePhase'),
      phase ?? t('debugSceneNotProvided'),
      phase === null ? {} : { 'data-dsh-scene-phase': phase }),
    sceneFieldRow(h, 'time', t('debugSceneTime'),
      observedText ?? t('debugSceneNotProvided'),
      observedAt === null ? {} : { 'data-dsh-scene-observed-at': String(observedAt) }),
    sceneFieldRow(h, 'core', t('debugSceneCore'),
      core ?? t('debugSceneNotProvided'),
      core === null ? {} : { 'data-dsh-scene-core': core }),
    sceneFieldRow(h, 'before-after', t('debugSceneBeforeAfter'),
      before !== null || after !== null
        ? `${before ?? t('debugSceneNotProvided')} → ${after ?? t('debugSceneNotProvided')}`
        : t('debugSceneNotProvided'),
      { 'data-dsh-scene-before-after': `${before ?? ''}|${after ?? ''}` }),
    sceneFieldRow(h, 'stop-id', t('debugSceneStopId'),
      stopId ?? t('debugSceneNotProvided'),
      stopId === null ? {} : { 'data-dsh-scene-stop-id': stopId }),
    // 有快照摘要就给 Host 实际记录的停止原因；没有摘要时如实写缺口，不把
    // before/after 或 action 猜成停止原因。
    sceneFieldRow(h, 'stop-reason', t('debugSceneStop'),
      stopReasonText,
      { 'data-dsh-scene-stop-reason': stopReasonState }),
    sceneFieldRow(h, 'completeness', t('debugSceneCompleteness'),
      completeness,
      { 'data-dsh-scene-completeness': captureStatus ?? (snapshotState ?? 'not-provided') }),
    sceneFieldRow(h, 'restore', t('debugSceneRestore'),
      restore ?? t('debugSceneNotProvided'),
      restore === null ? {} : { 'data-dsh-scene-restore': restore }),
    sceneFieldRow(h, 'source', t('debugSceneSource'),
      source ?? t('debugSceneNotProvided'),
      source === null ? {} : { 'data-dsh-scene-source': source }),
    sceneFieldRow(h, 'evidence', t('debugSceneEvidence'), evidenceText,
      { 'data-dsh-scene-evidence': ref === null ? 'missing' : ref.kind }),
  ];
  if (error !== null) {
    rows.push(sceneFieldRow(h, 'error', t('debugSceneError'), String(error), { 'data-dsh-scene-error': String(error) }));
  }
  if (warning !== null) {
    rows.push(sceneFieldRow(h, 'warning', t('debugSceneWarning'), String(warning), { 'data-dsh-scene-warning': String(warning) }));
  }
  if (stop !== null) {
    rows.push(sceneFieldRow(h, 'stop-state', t('debugSceneStopState'),
      stopStateTextOf(stop, t) ?? t('debugSceneNotProvided'),
      { 'data-dsh-scene-stop-state': stop.state }));
    rows.push(sceneFieldRow(h, 'cleanup', t('debugSceneCleanup'),
      cleanupTextOf(stop, t) ?? t('debugSceneNotProvided'),
      { 'data-dsh-scene-cleanup': stop.cleanup ?? 'unknown' }));
  }

  const gaps = [];
  const snapshotSections = [];
  if (excerptAvailable) {
    snapshotSections.push(...renderSnapshotExcerpt(h, snapshotExcerpt, t));
  } else {
    const unavailableState = excerptState === 'expired' || excerptState === 'evicted' || excerptState === 'mismatch' || excerptState === 'unknown'
      ? excerptState
      : null;
    const unavailableText = unavailableState === null
      ? null
      : snapshotStateTextOf(unavailableState, excerptReason, t);
    const omittedGap = excerptOmitted && unavailableState === null;
    if (snapshotKnown || ref !== null) {
      gaps.push(sceneGapNode(h, 'source-context', t('debugSceneSourceContext'),
        omittedGap ? 'omitted' : (unavailableState ?? 'not-captured'),
        omittedGap ? t('debugSceneExcerptOmitted') : (unavailableText ?? t('debugGapSource'))));
    } else {
      gaps.push(sceneGapNode(h, 'source-context', t('debugSceneSourceContext'), 'unmatched', t('debugGapSourceUnmatched')));
    }
    const contentGapState = omittedGap
      ? 'omitted'
      : (unavailableState !== null
        ? unavailableState
        : (snapshotExpiredState !== null ? snapshotExpiredState : (snapshotKnown ? 'not-provided' : 'not-captured')));
    const contentGapText = contentGapState === 'omitted'
      ? t('debugSceneExcerptOmitted')
      : (contentGapState === 'expired' || contentGapState === 'evicted' || contentGapState === 'unknown'
        ? snapshotStateTextOf(contentGapState, expiredReason, t)
        : (contentGapState === 'mismatch'
          ? t('debugSceneSnapshotMismatch')
          : (snapshotKnown ? t('debugGapVariables') : t('debugGapNoSnapshot'))));
    gaps.push(sceneGapNode(h, 'variables', t('debugSceneVariables'), contentGapState, contentGapText));
    const registerGapText = contentGapState === 'omitted'
      ? t('debugSceneExcerptOmitted')
      : (contentGapState === 'expired' || contentGapState === 'evicted' || contentGapState === 'unknown'
        ? snapshotStateTextOf(contentGapState, expiredReason, t)
        : (contentGapState === 'mismatch'
          ? t('debugSceneSnapshotMismatch')
          : (snapshotKnown ? t('debugGapRegisters') : t('debugGapNoSnapshot'))));
    gaps.push(sceneGapNode(h, 'registers', t('debugSceneRegisters'), contentGapState, registerGapText));
  }
  // 位域定义不在 Host 快照里：无论寄存器是否可见都不推断位域，单独如实标注。
  gaps.push(sceneGapNode(h, 'bitfields', t('debugSceneBitfields'), 'not-provided', t('debugGapBitfields')));

  const reverify = typeof action === 'string' && /(^|[._-])experiment/i.test(action);
  if (reverify) {
    if (experimentExcerpt !== null) {
      const experimentNodes = renderExperimentExcerpt(h, experimentExcerpt, t);
      if (experimentExcerpt.available === true) snapshotSections.push(...experimentNodes);
      else gaps.push(...experimentNodes);
    } else {
      gaps.push(sceneGapNode(h, 'reverify-condition', `${t('debugSceneReverify')} · ${t('debugSceneReverifyCondition')}`,
        'not-provided', t('debugGapReverifyCondition')));
      gaps.push(sceneGapNode(h, 'reverify-result', `${t('debugSceneReverify')} · ${t('debugSceneReverifyResult')}`,
        'not-provided', `${t('debugGapReverifyResult')}（phase=${phase ?? t('debugSceneNotProvided')}）`));
      gaps.push(sceneGapNode(h, 'reverify-anomaly', `${t('debugSceneReverify')} · ${t('debugSceneReverifyAnomaly')}`,
        'not-provided', t('debugGapReverifyAnomaly')));
    }
    gaps.push(sceneGapNode(h, 'reverify-evidence', `${t('debugSceneReverify')} · ${t('debugSceneReverifyEvidence')}`,
      ref === null ? 'not-provided' : 'provided',
      ref === null ? t('debugGapReverifyEvidence') : evidenceText));
  }

  return h('div', {
    key: 'scene',
    className: 'dsl-debug-scene',
    'data-dsh-debug-scene': 'true',
    'data-dsh-debug-scene-key': record.key,
    'data-dsh-debug-scene-operation-id': operationId ?? undefined,
    'data-dsh-debug-scene-session': debugSessionId ?? undefined,
    'data-dsh-debug-scene-generation': generation === null ? undefined : String(generation),
    'data-dsh-debug-scene-snapshot-id': snapshotId ?? undefined,
    'data-dsh-debug-scene-snapshot-excerpt': excerptAvailable
      ? 'available'
      : (excerptState ?? 'missing'),
    'data-dsh-debug-scene-expired': expired ? 'true' : undefined,
    'data-dsh-debug-scene-stale': stale ? 'true' : undefined,
  },
    h('dl', { key: 'fields', className: 'dsl-debug-scene-fields' }, ...rows),
    snapshotSections.length === 0
      ? null
      : h('div', {
        key: 'snapshot',
        className: 'dsl-debug-scene-snapshot',
        'data-dsh-scene-snapshot': excerptAvailable ? 'available' : (excerptState ?? 'missing'),
      }, ...snapshotSections),
    h('div', { key: 'gaps', className: 'dsl-debug-scene-gaps' }, ...gaps),
    h('pre', {
      key: 'full',
      className: 'dsl-debug-scene-full',
      'data-dsh-debug-scene-full': 'true',
    }, fullText),
    openable && typeof onOpenEvidence === 'function'
      ? h('button', {
        key: 'open-evidence',
        type: 'button',
        className: 'sh-btn',
        'data-dsh-debug-record-evidence-open': ref.kind,
        onClick: () => onOpenEvidence(ref),
      }, ref.kind === 'log' ? t('deviceOpenInLog') : t('deviceOpenInHistory'))
      : null,
  );
}

function renderDebugRecord(h, record, { t, sessionId, open, onOpenEvidence, onToggleRecord }) {
  const feedback = record.feedback !== null && typeof record.feedback === 'object' ? record.feedback : {};
  const observedAt = record.observedAt ?? observedAtOf(feedback);
  const observedText = observedAt === null ? null : (absoluteTimeText(observedAt) ?? formatHostTime(observedAt, '—'));
  const core = fieldOf(feedback, 'coreState');
  const restore = restoreOf(feedback);
  const snapshotState = fieldOf(feedback, 'snapshotState');
  const expired = fieldOf(feedback, 'expired') === true || snapshotState === 'expired' || snapshotState === 'evicted';
  const stale = fieldOf(feedback, 'stale') === true;
  const stop = record.stop ?? paneDebugStopStateOf(feedback);
  const stopTag = stopTagOf(stop, t);
  const summaryChildren = [
    h('span', {
      key: 'time',
      className: 'dsl-debug-record-time',
      ...(observedAt === null ? {} : { 'data-dsh-debug-record-observed-at': String(observedAt) }),
    }, observedText ?? t('debugSceneNotProvided')),
    h('span', { key: 'action', className: 'dsl-debug-record-action' }, record.action ?? t('debugSceneNotProvided')),
    record.phase === null
      ? null
      : h('span', { key: 'phase', className: 'dsl-debug-record-phase' }, record.phase),
    record.operationId === null
      ? null
      : h('span', { key: 'operation', className: 'dsl-debug-chip-op' }, record.operationId),
    core === null ? null : h('span', { key: 'core' }, `core=${core}`),
    restore === null ? null : h('span', { key: 'restore' }, `restore=${restore}`),
    record.active === true
      ? h('span', { key: 'active', className: 'dsl-debug-chip-tag' }, t('debugRecordActive'))
      : null,
    stopTag === null
      ? null
      : h('span', {
        key: 'stop',
        className: `dsl-debug-record-tag dsl-debug-record-tag-${stop.state}`,
        'data-dsh-debug-record-stop-state': stop.state,
      }, stopTag),
    expired ? h('span', { key: 'expired', className: 'dsl-debug-chip-expired' }, t('debugRecordExpired')) : null,
    stale ? h('span', { key: 'stale', className: 'dsl-debug-chip-stale' }, t('debugRecordStale')) : null,
  ].filter((part) => part !== null);

  const detailsProps = {
    key: record.key,
    className: 'dsl-debug-record',
    'data-dsh-debug-record': 'true',
    'data-dsh-debug-record-key': record.key,
    'data-dsh-debug-record-session': sessionId,
    'data-dsh-debug-record-generation': Number.isInteger(record.generation) ? String(record.generation) : undefined,
    'data-dsh-debug-record-operation-id': record.operationId ?? undefined,
    'data-dsh-debug-record-action': record.action ?? undefined,
    'data-dsh-debug-record-phase': record.phase ?? undefined,
  };
  if (typeof onToggleRecord === 'function') {
    detailsProps.open = open === true;
    detailsProps.onToggle = (event) => {
      const nextOpen = event !== null && typeof event === 'object'
        && event.currentTarget !== null && event.currentTarget !== undefined
        && event.currentTarget.open === true;
      onToggleRecord(sessionId, record.key, nextOpen);
    };
  }
  return h('details', detailsProps,
    h('summary', { key: 'summary', className: 'dsl-debug-record-summary' }, ...summaryChildren),
    renderDebugRecordScene(h, record, { t, onOpenEvidence }),
  );
}

/**
 * 右栏过程记录（挂在所属会话 pane 内、终端时间线之上；普通运行没有记录时不渲染）。
 * 每条记录是一个原生 details：点击就地展开只读现场，展开/收起只走本地阅读状态。
 */
export function renderPaneDebugRecords(h, view, handlers = {}) {
  if (view === null || typeof view !== 'object') return null;
  const records = Array.isArray(view.records) ? view.records : [];
  if (records.length === 0) return null;
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const sessionId = view.sessionId;
  const readingKey = typeof view.readingKey === 'string' ? view.readingKey : null;
  const onOpenEvidence = typeof handlers.onOpenEvidence === 'function' ? handlers.onOpenEvidence : null;
  const onToggleRecord = typeof handlers.onToggleRecord === 'function' ? handlers.onToggleRecord : null;
  // P2：Host 原总数可能大于窗口拿到的条数（环形/每拍上限/窗口上限）；有省略就明说。
  const recordsTotal = Number.isInteger(view.recordsTotal)
    ? Math.max(view.recordsTotal, records.length)
    : records.length;
  const recordsTruncated = recordsTotal > records.length;
  return h('section', {
    key: 'debug-records',
    className: 'dsl-debug-records',
    'data-dsh-debug-records': 'true',
    'data-dsh-debug-record-session': sessionId,
    'aria-label': t('debugRecordsTitle'),
  },
    h('div', { key: 'head', className: 'dsl-debug-records-head' },
      h('b', { className: 'dsl-debug-records-title' }, t('debugRecordsTitle')),
      h('span', {
        className: 'dsl-debug-records-count',
        'data-dsh-debug-record-count': String(records.length),
      }, String(records.length)),
    ),
    recordsTruncated
      ? h('div', {
        key: 'truncated',
        className: 'dsl-debug-records-truncated',
        'data-dsh-debug-records-truncated': 'true',
        'data-dsh-debug-records-total': String(recordsTotal),
      }, t('debugSceneOpsTruncated', { returned: records.length, total: recordsTotal }))
      : null,
    h('div', { key: 'list', className: 'dsl-debug-records-list' },
      ...records.map((record) => renderDebugRecord(h, record, {
        t,
        sessionId,
        open: readingKey !== null && readingKey === record.key,
        onOpenEvidence,
        onToggleRecord,
      })),
    ),
  );
}
