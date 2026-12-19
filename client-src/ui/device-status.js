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
import { paneDebugActiveOf } from '../model/device-status-model.js';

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
  if (view === null || typeof view !== 'object' || view.active !== true
    || view.feedback === null || typeof view.feedback !== 'object'
    || !paneDebugActiveOf(view.feedback)) return none;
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
