/**
 * 第三阶段：跨周期证据装配与只读报告。
 *
 * 把生产路径上的真实信号（串口会话打开/在线/离线/迁移/冲突、日志行、丢行缺口、
 * 目录枚举失败、阶段二 FlashRecord/reset/boot log）写入 DeviceTimeline，并按
 * project + 强稳定身份生成跨周期报告。报告只读：不扫描端口、不创建会话、不发传输请求。
 */

import { parseEspLogLine } from './esp-log.js';
import { isStrongPortIdentity, normalizeRequestedIdentity } from './port-catalog.js';
import { TIMELINE_MAX_EVENTS_PER_DEVICE } from './device-timeline.js';

const MAX_REPORT_DEVICES = 8;
const MAX_REPORT_REFS = 512;
const MAX_REPORT_EVENTS = TIMELINE_MAX_EVENTS_PER_DEVICE;
// 启动证据判据（收紧版）：只认行首 ROM/引导器标记、ESP-IDF 启动阶段标记、boot/bootloader 标签行，
// 或行首 `boot:` 后紧跟启动阶段字样的行；普通 ESP 应用日志即使在正文提到 `boot:` / `ESP-IDF` 也不算。
const BOOT_LINE_PATTERN = /^(?:\u001b\[[0-9;]*m)*\s*(?:ESP-ROM:|ESP-IDF v\d|configsip:|rst:0x[0-9a-f]+|RX\s+ready\b|[IWEDV]\s*\(\s*\d+\s*\)\s*(?:boot|bootloader)\s*:|boot:\s*(?:ESP-ROM|entry\s|starting\s+app|image\s|cpu\s))/i;
const BOOT_LOG_GAP_REASON = 'boot-log-gap';
// 非物理离线区间来源：烧录挂起恢复、烧录窗口中断恢复（显式会话关闭由 session-closed 单独表达）。
const NON_WAKE_LOSS_CAUSES = new Set(['flash-suspension-abort', 'flash-recovery-unverified']);

function isoOf(value, fallback = Date.now()) {
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
  if (Number.isFinite(value)) return new Date(Math.trunc(value)).toISOString();
  return new Date(Math.trunc(fallback)).toISOString();
}

function normalizedPathOf(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim().toUpperCase() : null;
}

function normalizedDeviceId(value) {
  const normalized = normalizeRequestedIdentity(value);
  return normalized !== null && isStrongPortIdentity(normalized) ? normalized : null;
}

function deviceKeyOf(projectKey, deviceId) {
  return `${projectKey}\u0000${deviceId}`;
}

function evidenceRefOf(detail, { at, source, lineCursor = undefined, offsetBytes = undefined, rawByteOffset = undefined } = {}) {
  const sessionId = typeof detail?.sessionId === 'string' && detail.sessionId !== '' ? detail.sessionId : null;
  if (sessionId === null) return null;
  const ref = {
    sessionId,
    at: isoOf(at, Date.now()),
    ...(typeof source === 'string' && source !== '' ? { source } : {}),
  };
  if (Number.isInteger(lineCursor) && lineCursor >= 0) ref.lineCursor = lineCursor;
  if (Number.isInteger(offsetBytes) && offsetBytes >= 0) ref.offsetBytes = offsetBytes;
  if (Number.isInteger(rawByteOffset) && rawByteOffset >= 0) ref.rawByteOffset = rawByteOffset;
  return ref;
}

function normalizeRefs(refs) {
  if (!Array.isArray(refs)) return [];
  const out = [];
  for (const ref of refs) {
    if (ref === null || typeof ref !== 'object') continue;
    if (typeof ref.sessionId !== 'string' || ref.sessionId === '') continue;
    const normalized = {
      sessionId: ref.sessionId,
      at: isoOf(ref.at, Date.now()),
      ...(typeof ref.source === 'string' && ref.source !== '' ? { source: ref.source } : {}),
    };
    if (Number.isInteger(ref.lineCursor) && ref.lineCursor >= 0) normalized.lineCursor = ref.lineCursor;
    if (Number.isInteger(ref.offsetBytes) && ref.offsetBytes >= 0) normalized.offsetBytes = ref.offsetBytes;
    if (Number.isInteger(ref.rawByteOffset) && ref.rawByteOffset >= 0) normalized.rawByteOffset = ref.rawByteOffset;
    out.push(normalized);
  }
  return out;
}

function refKey(ref) {
  return JSON.stringify([ref.sessionId, ref.at, ref.source ?? '', ref.lineCursor ?? null, ref.offsetBytes ?? null, ref.rawByteOffset ?? null]);
}

function dedupeRefs(refs, cap = MAX_REPORT_REFS) {
  const seen = new Set();
  const out = [];
  for (const ref of refs) {
    if (ref === null || typeof ref !== 'object') continue;
    const key = refKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref);
    if (out.length >= cap) break;
  }
  return out;
}

export function isBootEvidenceLine(line) {
  if (line === null || typeof line !== 'object' || typeof line.text !== 'string') return false;
  if (line.kind === 'tx' || line.direction === 'tx' || line.source === 'agent' || line.source === 'flash') return false;
  const text = line.text.trim();
  if (text === '') return false;
  if (BOOT_LINE_PATTERN.test(text)) return true;
  try {
    const parsed = parseEspLogLine(text);
    // 被解析为普通 ESP 应用日志（tag 非 boot/bootloader）→ 正文出现 boot:/ESP-IDF/ESP-ROM 也不算启动证据。
    if (parsed?.parsed === true) return false;
  } catch {
    // 解析失败继续走行首前缀判据。
  }
  return BOOT_LINE_PATTERN.test(text);
}

function detailOf(event) {
  if (event === null || typeof event !== 'object') return null;
  const projectKey = typeof event.projectKey === 'string' && event.projectKey !== '' ? event.projectKey : null;
  const stableId = normalizedDeviceId(event.stableId);
  if (projectKey === null || stableId === null) return null;
  return {
    sessionId: typeof event.sessionId === 'string' ? event.sessionId : null,
    projectKey,
    stableId,
    path: typeof event.path === 'string' && event.path !== '' ? event.path : null,
    state: typeof event.state === 'string' ? event.state : null,
    presence: typeof event.presence === 'string' ? event.presence : null,
    lossCause: typeof event.lossCause === 'string' ? event.lossCause : null,
    reason: typeof event.reason === 'string' ? event.reason : null,
    lineCursor: Number.isInteger(event.lineCursor) ? event.lineCursor : null,
    offsetBytes: Number.isInteger(event.offsetBytes) ? event.offsetBytes : null,
    rawByteOffset: Number.isInteger(event.rawByteOffset) ? event.rawByteOffset : null,
    at: Number.isFinite(event.at) ? event.at : (Number.isFinite(event.raw?.at) ? event.raw.at : null),
  };
}

/**
 * 时间线事件 → 周期视图（wakeups / complete / gaps / items）。纯函数，可重算。
 *
 * 周期语义（B1 返工口径）：
 * - `online`（物理上线：深睡唤醒/掉电重上电，以及会话首次上线，`details.wakeup !== false`）开启一个周期并
 *   `wakeups + 1`；`details.wakeup === false` 的 `online` / `migrated` 只是在线延续段（`startKind` 为
 *   `migration` 或 `reset-restart`），不增加 wakeups。
 * - `offline`（物理掉线/深睡离开）闭合当前周期：周期 `offlineAt/offlineSeq` 取真实 offline，且只有
 *   `boot:true`、`gap:false`、`ambiguous:false` 且非观测关闭边界时 `complete:true`；
 *   `details.physicalSleep === false` 的非物理离线以 `non-physical-offline` 收束（`offlineAt:null`）。
 * - `session-closed` 是人为关闭会话/宿主观测结束（非物理掉电）：闭合当前周期但显式标
 *   `observationBoundary:true`、`incomplete`（reason `session-closed`），绝不算作一次完整睡眠周期。
 * - `reset`（显式硬件复位重启）：切分启动段但不计为深睡唤醒 wakeup。前段若没有真实离线区间，
 *   以 `reset-boundary` 收束为观测不完整段（`complete:false, reason:'reset-boundary'`，不计 wakeups 假周期）；
 *   reset 之后的新启动段属于本次 reset 启动（`bootEpoch` 与 reset 一致），`wakeups` 不增加。
 * - `gap` / `ambiguous` 使当前周期不完整；截断启动日志同时带 `validity:'unverified'` 与后续 `gap` 事件。
 */
export function deriveTimelineCycles(events, extraGaps = []) {
  const sorted = Array.isArray(events)
    ? [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))
    : [];
  const items = [];
  let current = null;
  let wakeups = 0;

  const pushClosed = (item, reason, { offlineAt = null, offlineSeq = null, observationBoundary = false } = {}) => {
    item.offlineAt = offlineAt;
    item.offlineSeq = offlineSeq;
    if (observationBoundary) item.observationBoundary = true;
    item.complete = item.boot === true && item.gap === false && item.ambiguous === false
      && offlineAt !== null && !observationBoundary && reason === null;
    if (offlineAt === null && !observationBoundary && reason === null) item.open = true;
    if (item.complete) item.reason = null;
    else if (reason !== null) item.reason = reason;
    else if (observationBoundary) item.reason = 'session-closed';
    else if (offlineAt === null) item.reason = item.closeReason ?? null;
    else if (item.ambiguous) item.reason = 'ambiguous';
    else if (item.gap) item.reason = item.gapReasons[0] ?? 'gap';
    else if (!item.boot) item.reason = 'boot-log-missing';
    else item.reason = 'incomplete';
    item.evidenceRefs = dedupeRefs(item.evidenceRefs);
    items.push(item);
  };

  const closeCycle = (reason = null, opts = {}) => {
    if (current === null) return;
    pushClosed(current, reason, opts);
    current = null;
  };

  const openCycle = (event, { wake = true, startKind = undefined } = {}) => {
    current = {
      index: items.length + 1,
      bootEpoch: event.bootEpoch ?? null,
      onlineAt: event.at,
      onlineSeq: event.seq ?? null,
      startKind: startKind ?? (wake ? 'physical-online' : 'reset-restart'),
      offlineAt: null,
      offlineSeq: null,
      boot: false,
      gap: false,
      ambiguous: false,
      gapReasons: [],
      bootEvidenceRefs: [],
      evidenceRefs: [...(event.evidenceRefs ?? [])],
      complete: false,
      reason: null,
    };
  };

  for (const event of sorted) {
    if (event.kind === 'online' && event.details?.wakeup !== false) {
      if (current !== null) closeCycle('still-online');
      wakeups += 1;
      openCycle(event, { wake: true });
      continue;
    }
    if (event.kind === 'online' || event.kind === 'migrated') {
      // 非唤醒的在线延续（如复位后重连、USB 端口迁移延续）：不增加 wakeups；若前段因真实 offline
      // 已闭合，则开启一个迁移/复位延续段承接后续启动日志（不算深睡唤醒）。
      if (current !== null) {
        current.evidenceRefs.push(...(event.evidenceRefs ?? []));
        continue;
      }
      openCycle(event, { wake: false, startKind: event.kind === 'migrated' ? 'migration' : 'reset-restart' });
      continue;
    }
    if (event.kind === 'reset') {
      // 显式硬件复位：若前段还没有真实离线闭合，先把前段按复位边界收束（不产生伪 wakeups）；
      // 复位后开启同一次启动的新段，不增加深睡 wakeup 数。
      if (current !== null) closeCycle('reset-boundary');
      openCycle(event, { wake: false, startKind: 'reset-restart' });
      if (event.flashId !== undefined && event.flashId !== null) current.flashId = event.flashId;
      continue;
    }
    if (current === null) continue;
    if (event.kind === 'boot') {
      if (event.validity === 'unverified') {
        current.gap = true;
        current.gapReasons.push(event.reason ?? 'boot-log-unverified');
      } else {
        current.boot = true;
      }
      current.bootEvidenceRefs.push(...(event.evidenceRefs ?? []));
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
    } else if (event.kind === 'gap') {
      current.gap = true;
      if (typeof event.reason === 'string') current.gapReasons.push(event.reason);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
    } else if (event.kind === 'ambiguous') {
      current.ambiguous = true;
      if (typeof event.reason === 'string') current.gapReasons.push(event.reason);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
    } else if (event.kind === 'offline') {
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      if (event.details?.physicalSleep === false) {
        closeCycle('non-physical-offline', { offlineAt: null, offlineSeq: event.seq ?? null });
      } else {
        // 物理掉线闭合当前周期：无缺口且无歧义且有完整启动证据则 complete:true。
        closeCycle(null, { offlineAt: event.at, offlineSeq: event.seq ?? null });
      }
    } else if (event.kind === 'session-closed') {
      // 人为关闭会话是观测结束而非物理掉电：关闭观测段，但不算完整睡眠周期。
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      closeCycle('session-closed', { observationBoundary: true });
    } else {
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
    }
  }
  const openGapActive = extraGaps.some((gap) => gap.open === true);
  if (current !== null) {
    if (openGapActive) {
      current.gap = true;
      for (const gap of extraGaps) if (typeof gap.reason === 'string') current.gapReasons.push(gap.reason);
    }
    // 观测末仍在进行的未闭合段：如实标 open:true、complete:false，不伪造 missing-offline。
    closeCycle(null);
  }
  const persistedGapEvents = sorted.filter((event) => event.kind === 'gap');
  const gapSummaries = [
    ...persistedGapEvents.map((event) => ({
      seq: event.seq,
      at: event.at,
      until: event.until ?? event.at,
      reason: event.reason ?? 'gap',
      sessionId: event.sessionId ?? null,
      port: event.port ?? null,
      evidenceRefs: event.evidenceRefs ?? [],
      open: false,
    })),
    ...extraGaps.map((gap) => ({
      seq: null,
      at: gap.at,
      until: gap.until ?? null,
      reason: gap.reason ?? 'gap',
      sessionId: gap.sessionId ?? null,
      port: gap.port ?? null,
      evidenceRefs: gap.evidenceRefs ?? [],
      open: true,
    })),
  ];
  const complete = items.filter((item) => item.complete).length;
  return {
    complete,
    wakeups,
    gaps: gapSummaries.length,
    incomplete: items.length - complete,
    items,
    gapSummaries,
  };
}

function buildUnverified({ flashes, cycleItems, events, extraGaps }) {
  const out = [];
  for (const record of flashes) {
    const reasons = [];
    if (record?.outcome === 'unknown') reasons.push('flash-outcome-unknown');
    if (record?.executed === true && record?.verification !== 'passed') reasons.push('verification-not-passed');
    const firmware = record?.firmware;
    const imageSha = typeof firmware?.imageSha256 === 'string' && /^[0-9a-f]{64}$/i.test(firmware.imageSha256);
    const hasSource = firmware?.format === 'elf'
      ? (typeof firmware?.sourceElfSha256 === 'string' && /^[0-9a-f]{64}$/i.test(firmware.sourceElfSha256))
      : imageSha;
    if (firmware === null || typeof firmware !== 'object' || !hasSource) reasons.push('firmware-fingerprint-unproven');
    if (reasons.length === 0) continue;
    out.push({
      kind: 'flash',
      flashId: record?.flashId ?? null,
      sessionId: record?.sessionId ?? null,
      outcome: record?.outcome ?? 'unknown',
      reasons,
      verified: false,
      at: record?.finishedAt ?? record?.startedAt ?? null,
      evidenceRefs: normalizeRefs(record?.evidenceRefs),
    });
  }
  for (const event of events) {
    if (event.kind === 'gap') {
      out.push({
        kind: 'gap',
        seq: event.seq,
        reason: event.reason ?? 'gap',
        at: event.at,
        until: event.until ?? null,
        verified: false,
        evidenceRefs: event.evidenceRefs ?? [],
      });
    } else if (event.kind === 'ambiguous') {
      out.push({
        kind: 'ambiguous',
        seq: event.seq,
        reason: event.reason ?? 'ambiguous',
        at: event.at,
        verified: false,
        evidenceRefs: event.evidenceRefs ?? [],
      });
    } else if (event.validity === 'unverified' && event.kind !== 'flash') {
      out.push({
        kind: event.kind,
        seq: event.seq,
        reason: event.reason ?? 'unverified',
        at: event.at,
        verified: false,
        evidenceRefs: event.evidenceRefs ?? [],
      });
    }
  }
  for (const gap of extraGaps) {
    out.push({
      kind: 'gap',
      seq: null,
      reason: gap.reason ?? 'gap',
      at: gap.at,
      until: gap.until ?? null,
      open: true,
      verified: false,
      evidenceRefs: gap.evidenceRefs ?? [],
    });
  }
  for (const item of cycleItems) {
    if (item.boot === true) continue;
    out.push({
      kind: 'boot-cycle',
      reason: 'boot-log-missing',
      verified: false,
      bootEpoch: item.bootEpoch,
      onlineAt: item.onlineAt,
      offlineAt: item.offlineAt,
      evidenceRefs: item.evidenceRefs ?? [],
    });
  }
  return out;
}

function buildFirmware(flashes) {
  const out = [];
  for (const record of flashes) {
    if (record?.firmware === null || typeof record?.firmware !== 'object') continue;
    out.push({
      ...record.firmware,
      flashId: record.flashId,
      outcome: record.outcome,
      verified: record.outcome === 'succeeded' && record.verification === 'passed',
      recordedAt: record.finishedAt ?? record.firmware.recordedAt ?? null,
    });
  }
  return out;
}

/**
 * 设备证据服务：生产组合根创建并接入真实路径；也允许测试直接构造。
 */
export class DeviceEvidenceService {
  #timeline;
  #sessions;
  #flashRecords;
  #now;
  #deviceStates = new Map();
  #openGaps = new Map();
  #unsubscribe = [];

  constructor({ timeline, sessions = null, flashRecords = null, now = Date.now } = {}) {
    if (timeline === null || typeof timeline !== 'object' || typeof timeline.appendBestEffort !== 'function') {
      throw new TypeError('DeviceEvidenceService requires a timeline store');
    }
    this.#timeline = timeline;
    this.#sessions = sessions;
    this.#flashRecords = flashRecords;
    this.#now = typeof now === 'function' ? now : Date.now;
    if (sessions !== null && typeof sessions === 'object') {
      const bind = (name, handler) => {
        if (typeof sessions[name] !== 'function') return;
        const off = sessions[name](handler);
        if (typeof off === 'function') this.#unsubscribe.push(off);
      };
      bind('onSessionOpened', (event) => this.#onOpened(event));
      bind('onSessionPresence', (event) => this.#onPresence(event));
      bind('onSessionEnd', (event) => this.#onEnd(event));
      bind('onLine', (event) => this.#onLine(event));
      bind('onSessionGap', (event) => this.#onGap(event));
    }
  }

  #stateFor(projectKey, deviceId, path = null) {
    const key = deviceKeyOf(projectKey, deviceId);
    let state = this.#deviceStates.get(key);
    if (state === undefined) {
      state = {
        projectKey,
        deviceId,
        path: path ?? null,
        presence: null,
        bootEpoch: 0,
        bootRecordedForEpoch: null,
        nonPhysicalOffline: false,
        pendingReset: null,
        preOnlineBoot: null,
      };
      this.#deviceStates.set(key, state);
    } else if (path !== null && state.path === null) {
      state.path = path;
    }
    return state;
  }

  #append(projectKey, deviceId, event) {
    return this.#timeline.appendBestEffort(projectKey, deviceId, event);
  }

  #appendGapForOpen(open, untilIso, detail = null) {
    if (open === undefined || open === null) return;
    const ref = detail === null ? open.evidenceRefs : [evidenceRefOf(detail, { at: untilIso, source: 'serial' })].filter(Boolean);
    this.#append(open.projectKey, open.deviceId, {
      kind: 'gap',
      at: open.at,
      until: untilIso,
      reason: open.reason,
      sessionId: open.sessionId ?? detail?.sessionId ?? null,
      port: open.port ?? detail?.path ?? null,
      validity: 'unverified',
      evidenceRefs: [...(open.evidenceRefs ?? []), ...ref],
      details: open.details ?? undefined,
    });
  }

  #onOpened(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    if (detail.presence !== 'online') return;
    this.#handleOnline(detail, isoOf(detail.at ?? this.#now()));
  }

  #handleOnline(detail, atIso) {
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    const priorPath = normalizedPathOf(state.path);
    const nextPath = normalizedPathOf(detail.path);
    const priorPresence = state.presence;
    // 同在线会话延续：已在线（或从烧录挂起恢复 online）且端口未变 → 不产生新 online/wakeup/epoch。
    if ((priorPresence === 'online' || priorPresence === 'suspended') && priorPath === nextPath) {
      state.presence = 'online';
      return;
    }
    // 只有真实物理离线后的同端口/原路径恢复才算深睡/上电唤醒；USB 端口迁移（priorPath !== nextPath）
    // 和非物理离线（如烧录窗口中止恢复）只作为在线延续，不计 wakeup、不推进 bootEpoch。
    const physicalWake = priorPresence === 'offline' && !state.nonPhysicalOffline && priorPath === nextPath;
    const firstOnline = priorPresence !== 'online' && priorPresence !== 'suspended' && priorPresence !== 'offline';
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    const fromSuspendOrOffline = priorPresence === 'suspended' || priorPresence === 'offline';
    if (priorPath !== null && nextPath !== null && priorPath !== nextPath) {
      // 烧录挂起期间端口迁移但无真实离线：只记迁移延续；若期间确有物理离线也归入迁移而非深睡唤醒。
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'migrated',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path,
        fromPort: state.path,
        toPort: detail.path,
        bootEpoch: state.bootEpoch,
        validity: 'observed',
        details: { wakeup: false },
        evidenceRefs: ref === null ? [] : [ref],
      });
      state.path = detail.path ?? state.path;
      state.presence = 'online';
      state.nonPhysicalOffline = false;
      // 迁移延续：前段若是真实 offline 闭合的，则新的迁移延续段允许记录本次启动行（同 epoch 内若已记过则不重复）。
      if (priorPresence === 'offline') state.bootRecordedForEpoch = null;
      return;
    }
    state.path = detail.path ?? state.path;
    state.presence = 'online';
    state.nonPhysicalOffline = false;
    if (!fromSuspendOrOffline || physicalWake || firstOnline) state.bootRecordedForEpoch = null;
    const wakeup = firstOnline || physicalWake;
    const nextEpoch = wakeup ? state.bootEpoch + 1 : state.bootEpoch;
    state.bootEpoch = nextEpoch;
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'online',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      bootEpoch: nextEpoch,
      validity: 'observed',
      details: { wakeup },
      evidenceRefs: ref === null ? [] : [ref],
    });
    if (state.preOnlineBoot !== null && state.preOnlineBoot !== undefined) {
      const pre = state.preOnlineBoot;
      state.preOnlineBoot = null;
      // 只认同一会话在 open 期间捕获的启动行；上个失败打开遗留的缓存不得冒充本次 boot。
      if (pre.sessionId === detail.sessionId && state.bootRecordedForEpoch !== state.bootEpoch) {
        state.bootRecordedForEpoch = state.bootEpoch;
        this.#append(detail.projectKey, detail.stableId, {
          kind: 'boot',
          at: pre.at,
          sessionId: pre.sessionId,
          port: pre.port,
          bootEpoch: state.bootEpoch,
          validity: 'observed',
          evidenceRefs: pre.ref === null ? [] : [pre.ref],
        });
      }
    }
  }

  #handleOffline(detail, atIso) {
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    if (state.presence === 'offline' || state.presence === 'session-closed') return;
    if (detail.path !== null) state.path = detail.path;
    const nonPhysical = NON_WAKE_LOSS_CAUSES.has(detail.lossCause ?? '');
    // 物理离线期间不闭合目录 gap（目录 gap 只由下一次成功扫描闭合）。
    state.presence = 'offline';
    state.nonPhysicalOffline = nonPhysical;
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'offline',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      reason: nonPhysical ? detail.lossCause : (typeof detail.reason === 'string' && detail.reason !== '' ? detail.reason : undefined),
      bootEpoch: state.bootEpoch,
      details: { physicalSleep: !nonPhysical },
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
    });
  }

  #onPresence(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const atIso = isoOf(detail.at ?? this.#now());
    if (detail.presence === 'online') {
      this.#handleOnline(detail, atIso);
      return;
    }
    if (detail.presence === 'offline') {
      this.#handleOffline(detail, atIso);
      return;
    }
    if (detail.presence === 'ambiguous') {
      const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
      state.presence = 'ambiguous';
      const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'ambiguous',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path ?? state.path,
        reason: detail.reason ?? 'identity-ambiguous',
        bootEpoch: state.bootEpoch,
        validity: 'ambiguous',
        evidenceRefs: ref === null ? [] : [ref],
      });
      return;
    }
    if (detail.presence === 'suspended') {
      // 烧录挂起只改变内部状态，不记 offline 事件、不闭合周期（同一次在线会话延续）。
      const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
      state.presence = 'suspended';
    }
  }

  #lineRef(detail, event, atIso) {
    return evidenceRefOf(
      { ...detail, lineCursor: detail.lineCursor ?? event?.lineCursor ?? null },
      {
        at: atIso,
        source: 'serial',
        lineCursor: event?.lineCursor ?? undefined,
        offsetBytes: event?.offsetBytes ?? undefined,
        rawByteOffset: event?.rawByteOffset ?? undefined,
      },
    );
  }

  #onLine(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const line = event?.line;
    // 注意：普通日志行绝不闭合 catalog 枚举缺口（目录 gap 只由下一次成功扫描闭合）。
    if (!isBootEvidenceLine(line)) return;
    const atIso = isoOf(this.#now());
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    const ref = this.#lineRef(detail, event, atIso);
    // 复位窗口（hardReset 开始至 bootLog 结论返回）内的启动行先缓存首条证据行，
    // 由 recordBootLogGap/recordBootCaptureResult 按 bootLog 完整性一次性落 boot（validity 准确），
    // 同时保证顺序 reset → boot 且两者共享同一 bootEpoch。
    if (state.pendingReset !== null) {
      if (state.pendingReset.lineInfo === null && ref !== null) {
        state.pendingReset.lineInfo = {
          ref,
          sessionId: detail.sessionId ?? state.pendingReset.sessionId ?? null,
          port: detail.path ?? state.path,
        };
      }
      return;
    }
    if (state.presence === 'suspended') return; // 烧录挂起期间合成/迟到行不当成新启动证据。
    if (state.presence === null) {
      // open 期间行先于 online 事件到达：缓存首条启动证据行，待 online 落盘后按 seq 顺序补写 boot。
      // 失败打开的陈旧缓存会被新会话的首条启动行替换，绝不冒充后来会话的 boot。
      if (state.preOnlineBoot === undefined || state.preOnlineBoot === null
        || state.preOnlineBoot.sessionId !== detail.sessionId) {
        state.preOnlineBoot = { ref, at: atIso, sessionId: detail.sessionId, port: detail.path ?? state.path };
      }
      return;
    }
    if (state.bootRecordedForEpoch === state.bootEpoch) return; // 同一 bootEpoch 只记一条完整 boot。
    state.bootRecordedForEpoch = state.bootEpoch;
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'boot',
      at: atIso,
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
      bootEpoch: state.bootEpoch,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
    });
  }

  #onEnd(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const atIso = isoOf(detail.at ?? this.#now());
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    state.presence = 'session-closed';
    state.pendingReset = null;
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial' });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'session-closed',
      at: atIso,
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
      bootEpoch: state.bootEpoch,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
    });
  }

  #onGap(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const kind = typeof event?.kind === 'string' ? event.kind : '';
    const atIso = isoOf(event?.at ?? this.#now());
    const key = deviceKeyOf(detail.projectKey, detail.stableId);
    if (kind === 'catalog-gap-start') {
      if (this.#openGaps.has(key)) return;
      const ref = evidenceRefOf(detail, { at: atIso, source: 'serial' });
      this.#openGaps.set(key, {
        projectKey: detail.projectKey,
        deviceId: detail.stableId,
        at: atIso,
        reason: event?.reason ?? 'catalog-scan-failed',
        sessionId: detail.sessionId,
        port: detail.path,
        evidenceRefs: ref === null ? [] : [ref],
      });
      return;
    }
    if (kind === 'catalog-gap-end') {
      const open = this.#openGaps.get(key);
      if (open === undefined) return;
      this.#openGaps.delete(key);
      this.#appendGapForOpen(open, atIso, detail);
      return;
    }
    if (kind === 'dropped-lines') {
      const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
      const details = {
        count: Number.isInteger(event?.count) ? event.count : 0,
        total: Number.isInteger(event?.total) ? event.total : 0,
        archivedLines: Number.isInteger(event?.archivedLines) ? event.archivedLines : 0,
        lostLines: Number.isInteger(event?.lostLines) ? event.lostLines : 0,
        cumulativeArchivedLines: Number.isInteger(event?.cumulativeArchivedLines) ? event.cumulativeArchivedLines : 0,
        cumulativeLostLines: Number.isInteger(event?.cumulativeLostLines) ? event.cumulativeLostLines : 0,
        ...(typeof event?.code === 'string' ? { code: event.code } : {}),
      };
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'gap',
        at: atIso,
        until: atIso,
        reason: event?.reason ?? 'dropped-lines',
        sessionId: detail.sessionId,
        port: detail.path,
        validity: 'unverified',
        evidenceRefs: ref === null ? [] : [ref],
        details,
      });
    }
  }

  /** 阶段二烧录结果 → flash 事件（outcome:"unknown" → unverified，保留原记录）。 */
  async recordFlashResult({ scope = null, record = null } = {}) {
    if (record === null || typeof record !== 'object') return null;
    const projectKey = scope?.projectKey ?? record.deviceKey?.projectKey ?? null;
    const deviceId = normalizedDeviceId(record.deviceKey?.deviceId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const at = record.finishedAt ?? record.startedAt ?? isoOf(this.#now());
    const refs = normalizeRefs(record.evidenceRefs);
    const fallbackRef = evidenceRefOf({ sessionId: record.sessionId }, { at, source: 'flash' });
    const outcome = record.outcome ?? 'unknown';
    return this.#append(projectKey, deviceId, {
      kind: 'flash',
      at,
      sessionId: record.sessionId ?? null,
      port: record.portAtStart ?? null,
      flashId: record.flashId ?? null,
      firmwareSha256: record.firmware?.imageSha256 ?? null,
      outcome,
      validity: outcome === 'unknown' ? 'unverified' : 'observed',
      evidenceRefs: refs.length > 0 ? refs : (fallbackRef === null ? [] : [fallbackRef]),
      details: {
        format: record.firmware?.format ?? null,
        verification: record.verification ?? 'unknown',
        deviceAfter: record.deviceAfter ?? 'unverified',
        executed: record.executed === true,
      },
    });
  }

  /**
   * 复位开始前的同步标记（在 session.hardReset 发信号之前调用）：
   * 用于挂起行级 boot 即时写入，避免 hardReset 内同步吐出的启动行早于 reset 事件落盘。
   */
  beginResetCapture({ scope = null, sessionId = null, port = null, stableId = null, flashId = null, at = null } = {}) {
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const state = this.#stateFor(projectKey, deviceId, port);
    state.pendingReset = {
      sessionId,
      port,
      flashId,
      at: isoOf(at ?? this.#now()),
      lineInfo: null,
    };
    return { bootEpoch: state.bootEpoch };
  }

  /** 复位未生效（applied:false）时结束行缓冲，已到达的启动行按原 epoch 补记，避免丢失观测。 */
  abortResetCapture({ scope = null, stableId = null, port = null } = {}) {
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return;
    const state = this.#deviceStates.get(deviceKeyOf(projectKey, deviceId));
    if (state === undefined || state.pendingReset === null) return;
    const pending = state.pendingReset;
    state.pendingReset = null;
    if (pending.lineInfo !== null && state.bootRecordedForEpoch !== state.bootEpoch) {
      state.bootRecordedForEpoch = state.bootEpoch;
      this.#append(projectKey, deviceId, {
        kind: 'boot',
        at: pending.lineInfo.ref.at,
        sessionId: pending.lineInfo.sessionId,
        port: pending.lineInfo.port ?? port ?? state.path,
        bootEpoch: state.bootEpoch,
        validity: 'observed',
        evidenceRefs: [pending.lineInfo.ref],
      });
    }
  }

  /**
   * 阶段二复位（applied:true）→ reset 事件。
   * reset 本身即该次真实启动的 epoch 边界：`bootEpoch` 在此处由时间线存储 +1 分配一次，
   * 随后的 boot 事件沿用同一 bootEpoch（不重复推进），且不增加深睡 wakeup。
   */
  async recordResetResult({ scope = null, sessionId = null, port = null, stableId = null, reset = null, flashId = null, at = null } = {}) {
    if (reset === null || reset?.applied !== true) return null;
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const atIso = isoOf(at ?? this.#now());
    const state = this.#stateFor(projectKey, deviceId, port);
    state.path = port ?? state.path;
    state.bootEpoch += 1; // 同步预分配新启动 bootEpoch（append 串行队列中 reset 先入队，随后 boot 沿用同一值）。
    state.bootRecordedForEpoch = null; // 该 epoch 的 boot 由 reset 捕获结论写入
    if (state.pendingReset !== null) {
      state.pendingReset.flashId = flashId ?? state.pendingReset.flashId;
      state.pendingReset.sessionId = sessionId ?? state.pendingReset.sessionId;
    }
    const ref = evidenceRefOf({ sessionId }, { at: atIso, source: 'reset' });
    const appended = await this.#append(projectKey, deviceId, {
      kind: 'reset',
      at: atIso,
      sessionId,
      port: state.path,
      flashId,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
      details: { type: reset.type ?? 'hard' },
    });
    if (appended !== null && Number.isInteger(appended.bootEpoch)) {
      state.bootEpoch = appended.bootEpoch;
      // 该 bootEpoch 尚未记 boot（bootRecordedForEpoch 保持 null），由 recordBootLogGap 按完整性补记。
    }
    return appended;
  }

  /**
   * 启动日志捕获结论落时间线（方法名保留兼容）：
   * - 完整（`gap !== true && truncated !== true && omittedLines <= 0 && complete !== false`）：
   *   若当前 bootEpoch 尚未记录 boot 且复位窗口已捕获启动证据行（`pending.lineInfo`），写入
   *   `validity:'observed'` 的 boot 事件，不落 gap；没有行证据不伪造 boot。
   * - 不完整（截断/省略行/捕获不完整/丢行/离线缺口）：必须落 `gap`（`reason:'boot-log-gap'`）；
   *   若该 epoch 尚未记录 boot，同时写入 `validity:'unverified'` 的 boot 事件（绝不冒充 observed）；
   *   `gap` 事件使受影响周期 `gap:true`、`complete:false`，并进入 `unverified`。
   */
  async recordBootLogGap({ scope = null, sessionId = null, port = null, stableId = null, bootLog = null, flashId = null, at = null } = {}) {
    if (bootLog === null || typeof bootLog !== 'object') return null;
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const atIso = isoOf(at ?? this.#now());
    const state = this.#stateFor(projectKey, deviceId, port);
    const pending = state.pendingReset;
    state.pendingReset = null;
    const effectiveFlashId = flashId ?? pending?.flashId ?? null;
    const sessionIdValue = sessionId ?? pending?.sessionId ?? null;
    const portValue = port ?? pending?.port ?? state.path;
    const incomplete = bootLog.gap === true
      || bootLog.truncated === true
      || (Number.isInteger(bootLog.omittedLines) && bootLog.omittedLines > 0)
      || bootLog.complete === false;

    let bootEvent = null;
    const ref = pending?.lineInfo?.ref ?? evidenceRefOf({ sessionId: sessionIdValue }, { at: atIso, source: 'reset' });
    const refs = ref === null ? [] : [ref];
    const lineSessionId = pending?.lineInfo?.sessionId ?? sessionIdValue;
    const linePort = pending?.lineInfo?.port ?? portValue;

    if (!incomplete) {
      // 完整结论只在复位窗口确实捕获到启动证据行（pending.lineInfo）时才落 observed boot；
      // 没有行证据就不能凭 reset 结论伪造 boot，后续真实启动行仍由 #onLine 按当前 epoch 记录。
      if (state.bootRecordedForEpoch !== state.bootEpoch && pending?.lineInfo != null) {
        state.bootRecordedForEpoch = state.bootEpoch;
        bootEvent = await this.#append(projectKey, deviceId, {
          kind: 'boot',
          at: pending.lineInfo.ref.at,
          sessionId: lineSessionId,
          port: linePort,
          bootEpoch: state.bootEpoch,
          flashId: effectiveFlashId,
          validity: 'observed',
          evidenceRefs: refs,
        });
      }
      return bootEvent;
    }

    const reasons = [];
    if (Array.isArray(bootLog.gapReasons)) reasons.push(...bootLog.gapReasons.filter((r) => typeof r === 'string'));
    if (bootLog.truncated === true || (Number.isInteger(bootLog.omittedLines) && bootLog.omittedLines > 0)) reasons.push('boot-log-truncated');
    if (bootLog.complete === false && reasons.length === 0) reasons.push('boot-log-incomplete');
    const uniqueReasons = [...new Set(reasons)];

    // 若该 bootEpoch 还没有 boot 事件，落一条 validity:'unverified' 的 boot（不能冒充 observed）；
    // 若已有 observed boot（理论上只可能来自复位前的旧 epoch），不覆盖它，由随后的 gap 事件保证周期不完整。
    if (state.bootRecordedForEpoch !== state.bootEpoch) {
      bootEvent = await this.#append(projectKey, deviceId, {
        kind: 'boot',
        at: pending?.lineInfo?.ref?.at ?? atIso,
        sessionId: lineSessionId,
        port: linePort,
        bootEpoch: state.bootEpoch,
        flashId: effectiveFlashId,
        reason: uniqueReasons[0] ?? 'boot-log-incomplete',
        validity: 'unverified',
        evidenceRefs: refs,
        details: { truncated: bootLog.truncated === true, omittedLines: Number.isInteger(bootLog.omittedLines) ? bootLog.omittedLines : 0 },
      });
      if (bootEvent !== null) state.bootRecordedForEpoch = state.bootEpoch;
    }

    const gapRef = evidenceRefOf({ sessionId: sessionIdValue }, { at: atIso, source: 'reset' });
    const gapEvent = await this.#append(projectKey, deviceId, {
      kind: 'gap',
      at: atIso,
      until: atIso,
      reason: BOOT_LOG_GAP_REASON,
      sessionId: sessionIdValue,
      port: portValue,
      flashId: effectiveFlashId,
      bootEpoch: state.bootEpoch,
      validity: 'unverified',
      evidenceRefs: gapRef === null ? [] : [gapRef],
      details: {
        gapReasons: uniqueReasons.join(','),
        lostLines: Number.isInteger(bootLog?.lostLines) ? bootLog.lostLines : 0,
        omittedLines: Number.isInteger(bootLog?.omittedLines) ? bootLog.omittedLines : 0,
        truncated: bootLog?.truncated === true,
        complete: false,
      },
    });
    return gapEvent ?? bootEvent;
  }

  #openGapsFor(projectKey, deviceId) {
    const open = this.#openGaps.get(deviceKeyOf(projectKey, deviceId));
    if (open === undefined) return [];
    const nowIso = isoOf(this.#now());
    return [{
      at: open.at,
      until: nowIso,
      reason: open.reason,
      sessionId: open.sessionId,
      port: open.port,
      evidenceRefs: open.evidenceRefs ?? [],
      open: true,
    }];
  }

  #buildDeviceReport({ projectKey, deviceId, query, flashRecords, openGaps, nowMs, hasFilter }) {
    const events = query.events.slice(0, MAX_REPORT_EVENTS);
    const timelineFlashIds = new Set(events.filter((event) => event.kind === 'flash' && typeof event.flashId === 'string').map((event) => event.flashId));
    let flashes = flashRecords;
    if (hasFilter) {
      flashes = flashRecords.filter((record) => timelineFlashIds.has(record.flashId));
    }
    const flashesTruncated = flashes.length > 200;
    if (flashesTruncated) flashes = flashes.slice(0, 200);
    const cycles = deriveTimelineCycles(events, openGaps);
    const unverified = buildUnverified({
      flashes,
      cycleItems: cycles.items,
      events,
      extraGaps: openGaps,
    });
    const firmware = buildFirmware(flashes);
    const allRefs = [
      ...events.flatMap((event) => event.evidenceRefs ?? []),
      ...flashes.flatMap((record) => normalizeRefs(record.evidenceRefs)),
      ...cycles.items.flatMap((item) => item.evidenceRefs ?? []),
    ];
    const uniqueRefs = dedupeRefs(allRefs, Number.MAX_SAFE_INTEGER);
    const refsTruncated = uniqueRefs.length > MAX_REPORT_REFS;
    const refs = uniqueRefs.slice(0, MAX_REPORT_REFS);
    return {
      asOf: isoOf(nowMs),
      newestSeq: query.newestSeq,
      device: { projectKey, deviceId, stableId: deviceId },
      cycles: {
        complete: cycles.complete,
        wakeups: cycles.wakeups,
        gaps: cycles.gaps,
        incomplete: cycles.incomplete,
        items: cycles.items,
      },
      flashes,
      firmware,
      unverified,
      truncated: query.truncated === true,
      expired: query.expired === true,
      earliestSeq: query.earliestSeq ?? null,
      expiredThroughSeq: query.expiredThroughSeq ?? null,
      evidenceRefs: refs,
      events,
      gaps: cycles.gapSummaries,
      evidenceRefsTruncated: refsTruncated,
      flashesTruncated,
    };
  }

  /**
   * 只读跨周期报告。不调用 sessions/catalog/transport；只读时间线存储与 FlashRecordStore。
   * `deviceIds` 为空时取该项目所有已知设备；超过 8 台由动作层拒绝。
   */
  async report({ projectKey, deviceIds = null, from = null, to = null, sinceSeq = null, now = null } = {}) {
    if (typeof projectKey !== 'string' || projectKey === '') {
      throw new TypeError('report requires projectKey');
    }
    await this.flush();
    const nowMs = Number.isFinite(now) ? Math.trunc(now) : Math.trunc(this.#now());
    const hasFilter = from !== null || to !== null || sinceSeq !== null;
    let ids = Array.isArray(deviceIds) ? [...new Set(deviceIds)] : [];
    if (ids.length === 0) {
      const listed = await this.#timeline.listDevices(projectKey);
      ids = listed.map((entry) => entry.deviceId);
    }
    if (ids.length > MAX_REPORT_DEVICES) {
      throw new RangeError(`report supports at most ${MAX_REPORT_DEVICES} devices per call`);
    }
    if (ids.length === 0) {
      return {
        asOf: isoOf(nowMs),
        newestSeq: typeof this.#timeline.newestSeq === 'function' ? await this.#timeline.newestSeq() : 0,
        devices: [],
        truncated: false,
        expired: false,
      };
    }
    const reports = [];
    for (const deviceId of ids) {
      const query = await this.#timeline.query({
        projectKey,
        deviceId,
        from,
        to,
        sinceSeq,
        now: nowMs,
      });
      let listed = { records: [] };
      if (this.#flashRecords !== null && typeof this.#flashRecords.list === 'function') {
        try {
          listed = await this.#flashRecords.list({ projectKey, stableId: deviceId, limit: 200 });
        } catch {
          listed = { records: [] };
        }
      }
      const flashRecords = Array.isArray(listed?.records) ? listed.records : [];
      const openGaps = this.#openGapsFor(projectKey, deviceId);
      reports.push(this.#buildDeviceReport({
        projectKey,
        deviceId,
        query,
        flashRecords,
        openGaps,
        nowMs,
        hasFilter,
      }));
    }
    if (reports.length === 1) return reports[0];
    const newestSeq = Math.max(...reports.map((entry) => entry.newestSeq ?? 0));
    return {
      asOf: isoOf(nowMs),
      newestSeq,
      devices: reports,
      truncated: reports.some((entry) => entry.truncated),
      expired: reports.some((entry) => entry.expired),
    };
  }

  async flush() {
    await this.#timeline.flush();
  }

  async dispose() {
    for (const off of this.#unsubscribe.splice(0)) {
      try {
        off();
      } catch {
        // Unsubscribing is best effort.
      }
    }
    const nowIso = isoOf(this.#now());
    for (const [key, open] of this.#openGaps) {
      this.#openGaps.delete(key);
      this.#appendGapForOpen(open, nowIso);
    }
    await this.#timeline.flush();
  }
}

export function createDeviceEvidenceService(options = {}) {
  return new DeviceEvidenceService(options);
}
