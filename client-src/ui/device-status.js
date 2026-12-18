/**
 * 紧凑设备状态摘要（阶段 4，item 104）。
 *
 * 纯渲染：不订阅、不发请求、不计算设备真相。输入是 `model/device-status-model` 的快照
 * 加上面板已经拿到的会话日志行；输出是一段可折叠的摘要条。所有实时值都带来源/观测时间
 * 或明确的「未知 / 未提供 / 未接入 / 未验证」。
 *
 * 渲染规则（设计与任务卡）：
 * - 五类徽标只按模型里的单张映射表（`deviceDisplayStateOf`）显示，UI 不另算优先级；
 * - 断线/过期时实时字段标「（已失效）」并保留最后观测时间；
 * - 当前操作者/动作/阶段/进度/等待原因在批次 2 前一律「未提供」；
 * - 最近验证「未验证（Host 无验证记录）」；外部编译 / IDE / 仪器「未接入」；
 * - 证据只跳 Host 引用（`log`/`raw` 字节游标）；没有引用就显示「无法定位」，不猜位置。
 */

import { formatHostTime, hostTimeDate } from '../lib/model-helpers.js';
import { translateZh } from '../lib/i18n.js';

const BINDING_LABEL_KEYS = Object.freeze({
  confirmed: 'deviceBindingConfirmed',
  candidate: 'deviceBindingCandidate',
  ambiguous: 'deviceBindingAmbiguous',
  offline: 'deviceBindingOffline',
});

const DISPLAY_LABEL_KEYS = Object.freeze({
  'no-probe': 'deviceStateNoProbe',
  'probe-only': 'deviceStateProbeOnly',
  running: 'deviceStateRunning',
  paused: 'deviceStatePaused',
  disconnected: 'deviceStateDisconnected',
  unknown: 'deviceStateUnknown',
});

/** 徽标颜色只作辅助：文字必须独立可读（灰度下也能分辨）。 */
const DISPLAY_TONE = Object.freeze({
  'no-probe': 'neutral',
  'probe-only': 'info',
  running: 'ok',
  paused: 'warn',
  disconnected: 'danger',
  unknown: 'neutral',
});

const BINDING_TONE = Object.freeze({
  confirmed: 'ok',
  candidate: 'warn',
  ambiguous: 'danger',
  offline: 'danger',
});

export function bindingLabelOf(t, binding) {
  const key = BINDING_LABEL_KEYS[binding];
  return typeof key === 'string' ? t(key) : t('deviceBindingUnknown');
}

export function displayStateLabelOf(t, state) {
  const key = DISPLAY_LABEL_KEYS[state];
  return typeof key === 'string' ? t(key) : t('deviceStateUnknown');
}

/** 绝对时间（本地时区）：最后观测不能只给相对时间。 */
export function absoluteTimeText(value) {
  const date = hostTimeDate(value);
  if (date === null || Number.isNaN(date.getTime())) return null;
  const pad = (number, length = 2) => String(number).padStart(length, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/** 一条轴的原值文案：`cpu=unknown(target-absent)`；缺原因时只写 `cpu=unknown`。 */
export function axisTextOf(row) {
  const name = typeof row?.name === 'string' ? row.name : '';
  const value = typeof row?.value === 'string' ? row.value : 'unknown';
  const reason = typeof row?.unavailableReason === 'string' && row.unavailableReason !== ''
    ? `(${row.unavailableReason})`
    : '';
  return `${name}=${value}${reason}`;
}

/** 六轴原值的一行摘要（值为 Host 原样，不做归并）。 */
export function axisSummaryText(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return list.map(axisTextOf).join(' · ');
}

/** 一条轴的证据行：source / observedAt / validUntil / reason / 最后观测。 */
export function axisEvidenceText(row) {
  const parts = [];
  parts.push(axisTextOf(row));
  if (typeof row?.source === 'string' && row.source !== '') parts.push(`source=${row.source}`);
  if (Number.isFinite(row?.observedAt)) parts.push(`observedAt=${absoluteTimeText(row.observedAt) ?? formatHostTime(row.observedAt, '—')}`);
  if (Number.isFinite(row?.validUntil)) parts.push(`validUntil=${absoluteTimeText(row.validUntil) ?? formatHostTime(row.validUntil, '—')}`);
  if (row?.lastObservation !== null && typeof row?.lastObservation === 'object'
    && Number.isFinite(row.lastObservation.observedAt)) {
    parts.push(`lastObservation=${absoluteTimeText(row.lastObservation.observedAt) ?? formatHostTime(row.lastObservation.observedAt, '—')}`);
  }
  return parts.join(' · ');
}

function badge(h, { label, tone, dataName, value }) {
  return h('span', {
    className: 'sh-device-badge',
    'data-sh-device-badge': dataName,
    'data-sh-device-tone': tone,
    [dataName]: value,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      padding: '1px 7px',
      borderRadius: '999px',
      border: '.5px solid var(--sh-border-3, var(--dsl-line-strong))',
      font: 'var(--sh-font-12, 12px)',
      whiteSpace: 'nowrap',
    },
  }, label);
}

function deviceStatusLine(h, key, children, data = {}) {
  return h('div', {
    key,
    className: 'sh-device-status-line',
    style: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'baseline',
      gap: '6px 10px',
      font: 'var(--sh-font-12, 12px)',
      color: 'var(--sh-text-2, var(--dsl-text-2))',
      minWidth: '0',
    },
    ...data,
  }, ...children);
}

function feedbackFullTextOf(feedback, ref, t) {
  const result = feedback.result !== null && typeof feedback.result === 'object' ? feedback.result : {};
  const pick = (key) => (
    feedback[key] !== undefined && feedback[key] !== null
      ? feedback[key]
      : (result[key] !== undefined && result[key] !== null ? result[key] : null)
  );
  const observedAt = pick('observedAt') ?? (Number.isFinite(feedback.hostTime) ? feedback.hostTime : null);
  const rows = [
    ['operationId', pick('operationId')],
    ['action', pick('action')],
    ['phase', pick('phase')],
    ['core', pick('coreState')],
    ['restore', pick('restore')],
    ['snapshotId', pick('snapshotId')],
    ['snapshotState', pick('snapshotState')],
    ['expired', pick('expired')],
    ['expiredReason', pick('expiredReason')],
    ['observedAt', observedAt],
    ['stale', pick('stale')],
    ['staleReason', pick('staleReason')],
    ['captureStatus', pick('captureStatus')],
    ['before', pick('before')],
    ['after', pick('after')],
    ['stopId', pick('stopId')],
    ['error', pick('error')],
    ['warning', pick('warning')],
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

function feedbackNode(h, t, view) {
  const feedback = view.recent !== null && typeof view.recent === 'object' && view.recent.feedback !== null
    ? view.recent.feedback
    : view.feedback;
  const legacyRef = view.recent !== null && typeof view.recent === 'object' && view.recent.evidenceRef !== null
    ? view.recent.evidenceRef
    : (view.evidenceRef ?? null);
  if (feedback === null || typeof feedback !== 'object') {
    return deviceStatusLine(h, 'feedback', [t('deviceNoFeedback')], {
      'data-sh-device-feedback': 'none',
    });
  }
  const ref = feedback.evidenceRef !== null && typeof feedback.evidenceRef === 'object'
    ? feedback.evidenceRef
    : legacyRef;
  const debugFeedback = typeof feedback.operationId === 'string' || feedback.source === 'debug'
    || feedback.snapshotId !== undefined || feedback.result !== undefined;
  const observedAt = Number.isFinite(feedback.observedAt)
    ? feedback.observedAt
    : (Number.isFinite(feedback.hostTime) ? feedback.hostTime : null);
  const time = observedAt !== null ? formatHostTime(observedAt, t('timeUnavailable')) : t('timeUnavailable');
  const source = feedback.source === 'device'
    ? 'device'
    : feedback.source === 'debug' ? t('deviceFeedbackDebugSource') : t('deviceFeedbackUnknownSource');
  const text = typeof feedback.text === 'string' ? feedback.text : '';
  const staleFlag = debugFeedback ? feedback.stale === true : view.stale === true;
  const staleTag = staleFlag ? ` ${t('deviceStaleSuffix')}` : '';
  const expired = debugFeedback && feedback.expired === true;
  const expiredReason = typeof feedback.expiredReason === 'string' && feedback.expiredReason !== ''
    ? feedback.expiredReason
    : null;
  const operationId = typeof feedback.operationId === 'string' && feedback.operationId !== '' ? feedback.operationId : null;
  const snapshotId = typeof feedback.snapshotId === 'string' && feedback.snapshotId !== ''
    ? feedback.snapshotId
    : (ref !== null && typeof ref === 'object' && typeof ref.snapshotId === 'string' ? ref.snapshotId : null);
  const observedText = observedAt !== null ? (absoluteTimeText(observedAt) ?? formatHostTime(observedAt, '—')) : null;

  let evidenceText = t('deviceEvidenceMissing');
  if (ref !== null && typeof ref === 'object') {
    if (ref.kind === 'snapshot') {
      evidenceText = `${t('deviceEvidence')}：snapshot · snapshotId=${ref.snapshotId ?? snapshotId ?? ''}`;
    } else if (ref.kind === 'operation') {
      evidenceText = `${t('deviceEvidence')}：operation · operationId=${ref.operationId ?? operationId ?? ''}`;
    } else {
      evidenceText = `${t('deviceEvidence')}：${ref.kind} · ${ref.kind === 'log' ? `offsetBytes=${ref.offsetBytes ?? 0}` : `byteOffset=${ref.byteOffset ?? 0}`}`;
    }
  }
  const evidenceTitle = ref !== null && typeof ref === 'object'
    ? `${ref.kind} · ${ref.sessionId ?? ''} · ${ref.kind === 'log' ? `offsetBytes=${ref.offsetBytes ?? 0}` : `byteOffset=${ref.byteOffset ?? 0}`}`
    : undefined;
  const openable = ref !== null && typeof ref === 'object' && (ref.kind === 'log' || ref.kind === 'raw');
  const showDetails = debugFeedback || snapshotId !== null || ref !== null || typeof feedback.fullText === 'string';
  const details = showDetails
    ? h('details', {
      key: 'feedback-details',
      className: 'sh-device-feedback-details',
      'data-sh-device-feedback-details': 'true',
      style: { width: '100%', minWidth: '0' },
    },
      h('summary', {
        key: 'summary',
        style: { cursor: 'pointer', font: 'var(--sh-font-12, 12px)' },
      }, t('deviceExpandResult')),
      h('pre', {
        key: 'full',
        className: 'sh-device-feedback-full',
        'data-sh-device-feedback-full': 'true',
        style: {
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
          margin: '4px 0 0',
          font: 'var(--sh-font-12, 12px)',
          color: 'var(--sh-text-2, var(--dsl-text-2))',
        },
      }, feedbackFullTextOf(feedback, ref, t)))
    : null;

  return deviceStatusLine(h, 'feedback', [
    h('span', { key: 'label' }, t('deviceRecentFeedback')),
    h('span', { key: 'badge', className: 'sh-device-source', 'data-sh-device-feedback-source': feedback.source ?? 'unknown' },
      `[${source}] ${time}${staleTag}`),
    operationId !== null
      ? h('span', {
        key: 'operation',
        className: 'sh-device-operation',
        'data-sh-device-operation-id': operationId,
        style: { whiteSpace: 'nowrap', font: 'var(--sh-font-12, 12px)' },
      }, `${t('deviceFeedbackOperation')}：${operationId}`)
      : null,
    observedAt !== null
      ? h('span', {
        key: 'observed',
        className: 'sh-device-observed-at',
        'data-sh-device-feedback-observed-at': String(observedAt),
        title: observedText ?? time,
        style: { color: 'var(--sh-text-3, var(--dsl-text-3))' },
      }, `${t('deviceFeedbackObservedAt')}：${observedText ?? time}`)
      : null,
    snapshotId !== null
      ? h('span', {
        key: 'snapshot',
        className: 'sh-device-snapshot',
        'data-sh-device-snapshot-id': snapshotId,
        style: { font: 'var(--sh-font-12, 12px)' },
      }, `${t('deviceFeedbackSnapshot')}：${snapshotId}`)
      : null,
    expired
      ? h('span', {
        key: 'expired',
        className: 'sh-device-expired',
        'data-sh-device-feedback-expired': 'true',
        ...expiredReason === null ? {} : { 'data-sh-device-feedback-expired-reason': expiredReason },
        style: { color: 'var(--sh-danger, #e04a4a)' },
      }, `${t('deviceFeedbackExpired')}${expiredReason === null ? '' : `（${expiredReason}）`}`)
      : null,
    h('span', {
      key: 'text',
      className: 'sh-device-feedback-text',
      title: text,
      style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '52ch' },
    }, text),
    ref !== null && typeof ref === 'object'
      ? h('span', {
        key: 'evidence',
        'data-sh-device-evidence': ref.kind,
        title: evidenceTitle,
        style: { color: 'var(--sh-text-3, var(--dsl-text-3))' },
      }, evidenceText)
      : h('span', {
        key: 'no-evidence',
        'data-sh-device-evidence': 'missing',
        style: { color: 'var(--sh-text-3, var(--dsl-text-3))' },
      }, t('deviceEvidenceMissing')),
    openable && typeof view.onOpenEvidence === 'function'
      ? h('button', {
        key: 'open',
        type: 'button',
        className: 'sh-btn',
        'data-sh-device-evidence-open': ref.kind,
        onClick: () => view.onOpenEvidence(ref),
      }, ref.kind === 'log' ? t('deviceOpenInLog') : t('deviceOpenInHistory'))
      : null,
    details,
  ], { 'data-sh-device-feedback': 'present' });
}

/**
 * 紧凑摘要条。`view` 为模型快照加上：
 * - `feedback` / `evidenceRef`：面板从当前会话日志得来的兜底反馈（Host `recent` 优先）；
 * - `onOpenEvidence(ref)` / `onRefresh()`：两个显式动作（打开现有日志/历史、重读投影）。
 */
export function renderDeviceStatusSummary(h, view, handlers = {}) {
  const t = typeof handlers.t === 'function' ? handlers.t : translateZh;
  const source = view !== null && typeof view === 'object' ? view : {};
  const status = typeof source.status === 'string' ? source.status : 'idle';
  const refresh = typeof handlers.onRefresh === 'function' ? handlers.onRefresh : null;
  const frame = (children, data = {}) => h('section', {
    className: 'sh-device-status',
    'data-sh-device-status': status,
    'data-sh-device-stale': source.stale === true ? 'true' : 'false',
    ...data,
    style: {
      flex: 'none',
      display: 'grid',
      gap: '4px',
      padding: '8px 12px',
      border: '.5px solid var(--sh-border-4, var(--dsl-line))',
      borderRadius: 'var(--sh-radius-4, 10px)',
      background: 'var(--sh-bg-2, var(--dsl-bg-elev))',
      color: 'var(--sh-text-1, var(--dsl-text))',
      minWidth: '0',
    },
  }, ...children);

  if (status === 'idle' || status === 'loading') {
    return frame([
      h('span', { key: 'title', style: { font: 'var(--sh-font-13-strong, 600 13px)' } }, t('deviceStatusHeading')),
      h('span', { key: 'loading' }, t('deviceStatusLoading')),
    ], { 'data-sh-device-empty': 'loading' });
  }
  if (status === 'unavailable') {
    const error = source.error !== null && typeof source.error === 'object' ? source.error : {};
    return frame([
      h('span', { key: 'title', style: { font: 'var(--sh-font-13-strong, 600 13px)' } }, t('deviceStatusHeading')),
      h('span', { key: 'copy', 'data-sh-device-unavailable': error.code ?? 'unavailable' }, t('deviceStatusUnavailable')),
      typeof error.code === 'string' && error.code !== ''
        ? h('span', { key: 'code', style: { color: 'var(--sh-text-3, var(--dsl-text-3))' } }, `${error.code}${error.message ? `: ${error.message}` : ''}`)
        : null,
      refresh !== null
        ? h('button', { key: 'retry', type: 'button', className: 'sh-btn', 'data-sh-device-refresh': 'true', onClick: refresh }, t('retry'))
        : null,
    ], { 'data-sh-device-unavailable': 'true' });
  }

  const selected = source.selected !== null && typeof source.selected === 'object' ? source.selected : null;
  if (selected === null) {
    return frame([
      h('span', { key: 'title', style: { font: 'var(--sh-font-13-strong, 600 13px)' } }, t('deviceStatusHeading')),
      h('span', { key: 'empty', 'data-sh-device-empty': 'true' }, t('deviceStatusEmpty')),
      refresh !== null
        ? h('button', { key: 'refresh', type: 'button', className: 'sh-btn', 'data-sh-device-refresh': 'true', onClick: refresh }, t('retry'))
        : null,
    ]);
  }

  const binding = typeof source.binding === 'string' ? source.binding : null;
  const displayState = typeof source.displayState === 'string' ? source.displayState : 'unknown';
  const displayLabel = displayStateLabelOf(t, displayState);
  const conflict = source.conflict === true;
  const alias = typeof selected.alias === 'string' && selected.alias !== '' ? selected.alias : null;
  const deviceId = typeof selected.deviceId === 'string' ? selected.deviceId : '';
  const rows = Array.isArray(source.axisRows) ? source.axisRows : [];
  const staleReason = rows.find((row) => typeof row.unavailableReason === 'string' && row.unavailableReason !== '')?.unavailableReason ?? null;
  // 证据缺口是 Host 的账（droppedLines/连接丢帧），不是设备故障；单独成一句，不并入「异常」。
  const droppedLines = Number.isFinite(source.droppedLines) ? Math.max(0, Math.round(source.droppedLines)) : 0;
  const streamGapLines = Number.isFinite(source.streamGapLines) ? Math.max(0, Math.round(source.streamGapLines)) : 0;
  const hasGap = droppedLines > 0 || streamGapLines > 0;
  const interfaceRow = rows.find((row) => row.name === 'interface') ?? null;
  // 无板夹具：轴来源以 `fixture` 开头时必须在画面上标注「夹具模拟」，不能当成实机结果。
  const fixture = rows.some((row) => typeof row.source === 'string' && row.source.startsWith('fixture'));
  const capturedAt = absoluteTimeText(source.capturedAt);
  const lastObserved = absoluteTimeText(source.lastObservedAt);
  const staleTag = source.stale === true ? t('deviceStaleSuffix') : '';

  const onlineText = interfaceRow === null
    ? t('deviceOnlineEvidence') + '：' + t('deviceUnknown')
    : [
      `${t('deviceOnlineEvidence')}：interface=${interfaceRow.value}`,
      interfaceRow.unavailableReason !== null ? `(${interfaceRow.unavailableReason})` : null,
      interfaceRow.source !== null ? `source=${interfaceRow.source}` : null,
      Number.isFinite(interfaceRow.observedAt) ? `observedAt=${absoluteTimeText(interfaceRow.observedAt) ?? formatHostTime(interfaceRow.observedAt, '—')}` : null,
      Number.isFinite(interfaceRow.validUntil) ? `validUntil=${absoluteTimeText(interfaceRow.validUntil) ?? formatHostTime(interfaceRow.validUntil, '—')}` : null,
    ].filter((part) => part !== null).join(' · ');

  return frame([
    h('div', {
      key: 'head',
      className: 'sh-device-status-head',
      style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px', minWidth: '0' },
    },
      h('span', { key: 'title', className: 'sh-device-status-title', 'data-sh-device-id': deviceId, style: { font: 'var(--sh-font-13-strong, 600 13px)' } },
        `${t('deviceStatusHeading')} · ${alias ?? deviceId}`),
      badge(h, {
        label: binding === null ? t('deviceBindingUnknown') : bindingLabelOf(t, binding),
        tone: BINDING_TONE[binding] ?? 'neutral',
        dataName: 'data-sh-device-binding',
        value: binding ?? 'unknown',
      }),
      badge(h, {
        label: displayLabel,
        tone: DISPLAY_TONE[displayState] ?? 'neutral',
        dataName: 'data-sh-device-state',
        value: displayState,
      }),
      conflict ? h('span', { key: 'conflict', 'data-sh-device-conflict': 'true', style: { color: 'var(--sh-danger, #e04a4a)' } }, t('deviceStateConflict')) : null,
      fixture ? h('span', {
        key: 'fixture',
        className: 'sh-device-fixture',
        'data-sh-device-fixture': 'true',
        style: { color: 'var(--sh-warn, #e0a02a)' },
      }, t('deviceFixtureTag')) : null,
      source.stale === true
        ? h('span', { key: 'stale', 'data-sh-device-stale-tag': 'true' }, `${t('deviceStaleSuffix')}${lastObserved !== null ? ` · ${t('deviceLastObserved')} ${lastObserved}` : ''}`)
        : null,
      capturedAt !== null
        ? h('span', { key: 'captured', style: { color: 'var(--sh-text-3, var(--dsl-text-3))' } }, `${t('deviceCapturedAt')} ${capturedAt}`)
        : null,
      refresh !== null
        ? h('button', {
          key: 'refresh',
          type: 'button',
          className: 'sh-btn',
          'data-sh-device-refresh': 'true',
          onClick: refresh,
        }, t('deviceRefresh'))
        : null,
    ),
    deviceStatusLine(h, 'online', [onlineText], { 'data-sh-device-online': 'true' }),
    deviceStatusLine(h, 'axes', [axisSummaryText(rows)], { 'data-sh-device-axes': 'true' }),
    deviceStatusLine(h, 'operator', [
      `${t('deviceOperator')} / ${t('deviceCurrentAction')} / ${t('devicePhase')} / ${t('deviceProgress')} / ${t('deviceWaitingReason')}：${t('deviceNotProvidedBatch2')}`,
    ], { 'data-sh-device-operator': 'not-provided' }),
    feedbackNode(h, t, { ...source, onOpenEvidence: handlers.onOpenEvidence }),
    deviceStatusLine(h, 'verification', [
      h('span', { key: 'label' }, `${t('deviceVerification')}：`),
      h('span', { key: 'value', 'data-sh-device-verification': 'unverified' }, t('deviceUnverified')),
      h('span', { key: 'exception-label' }, ` · ${t('deviceRecentException')}：`),
      h('span', {
        key: 'exception',
        'data-sh-device-exception': source.error !== null && typeof source.error === 'object'
          ? 'error'
          : (source.stale === true ? 'stale' : (hasGap ? 'gap' : 'none')),
      }, source.error !== null && typeof source.error === 'object' && typeof source.error.code === 'string'
        ? source.error.code
        : (source.stale === true
          ? (binding === 'offline'
            ? `${t('deviceStateDisconnected')}（binding=offline）`
            : `${t('deviceStaleSuffix')}${staleReason !== null ? ` · ${staleReason}` : ''}`)
          : (hasGap
            ? `${t('deviceEvidenceGap')}：${droppedLines} 行 / ${streamGapLines} 连接丢帧`
            : t('deviceNoException')))),
    ]),
    deviceStatusLine(h, 'external', [
      `${t('deviceExternal')}：${t('deviceNotIntegrated')}`,
    ], { 'data-sh-device-external': 'not-integrated' }),
    h('details', { key: 'details', className: 'sh-device-status-details', 'data-sh-device-details': 'true' },
      h('summary', { key: 'summary', style: { cursor: 'pointer', font: 'var(--sh-font-12, 12px)' } }, t('deviceExpandAxes')),
      h('div', {
        key: 'rows',
        style: { display: 'grid', gap: '2px', paddingTop: '4px', font: 'var(--sh-font-12, 12px)', color: 'var(--sh-text-2, var(--dsl-text-2))' },
      },
        rows.map((row) => h('div', { key: row.name, 'data-sh-device-axis': row.name }, axisEvidenceText(row))),
        source.selected !== null && typeof source.selected === 'object' && Array.isArray(source.selected.candidates)
          ? h('div', { key: 'candidates', 'data-sh-device-candidates': String(source.selected.candidates.length) },
            `${t('deviceCandidates')}：${source.selected.candidates.length}`)
          : null,
      ),
    ),
  ], {
    'data-sh-device-id': deviceId,
    'data-sh-device-binding': binding ?? 'unknown',
    'data-sh-device-state': displayState,
  });
}
