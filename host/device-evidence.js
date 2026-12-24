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
const BOOT_LINE_PATTERN = /(?:^|[\s:])(?:RX ready|ESP-ROM:|ESP-IDF|rst:0x[0-9a-f]+|configsip:|boot:)/i;
const BOOT_LOG_GAP_REASON = 'boot-log-gap';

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
    if (parsed?.parsed === true) {
      if (/^boot$/i.test(parsed.tag ?? '')) return true;
      if (/RX ready|ESP-ROM|ESP-IDF|rst:0x/i.test(parsed.message ?? '')) return true;
    }
  } catch {
    // 解析失败不作为 boot 证据。
  }
  return false;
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
    reason: typeof event.reason === 'string' ? event.reason : null,
    lineCursor: Number.isInteger(event.lineCursor) ? event.lineCursor : null,
    offsetBytes: Number.isInteger(event.offsetBytes) ? event.offsetBytes : null,
    rawByteOffset: Number.isInteger(event.rawByteOffset) ? event.rawByteOffset : null,
    at: Number.isFinite(event.at) ? event.at : (Number.isFinite(event.raw?.at) ? event.raw.at : null),
  };
}

/** 时间线事件 → 周期视图（wakeups / complete / gaps / items）。纯函数，可重算。 */
export function deriveTimelineCycles(events, extraGaps = []) {
  const sorted = Array.isArray(events)
    ? [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))
    : [];
  const items = [];
  let current = null;
  let wakeups = 0;
  const closeCycle = (reason = null) => {
    if (current === null) return;
    current.complete = current.boot === true && current.gap === false && current.ambiguous === false
      && current.offlineAt !== null && reason === null;
    if (current.complete) current.reason = null;
    else if (reason !== null) current.reason = reason;
    else if (current.offlineAt === null) current.reason = 'missing-offline';
    else if (current.ambiguous) current.reason = 'ambiguous';
    else if (current.gap) current.reason = 'gap';
    else if (!current.boot) current.reason = 'boot-log-missing';
    else current.reason = 'incomplete';
    current.evidenceRefs = dedupeRefs(current.evidenceRefs);
    items.push(current);
    current = null;
  };
  for (const event of sorted) {
    if (event.kind === 'online') {
      if (current !== null) closeCycle('missing-offline');
      wakeups += 1;
      current = {
        index: items.length + 1,
        bootEpoch: event.bootEpoch ?? null,
        onlineAt: event.at,
        onlineSeq: event.seq ?? null,
        offlineAt: null,
        boot: false,
        gap: false,
        ambiguous: false,
        gapReasons: [],
        bootEvidenceRefs: [],
        evidenceRefs: [...(event.evidenceRefs ?? [])],
        complete: false,
        reason: null,
      };
      continue;
    }
    if (current === null) continue;
    if (event.kind === 'boot') {
      current.boot = true;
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
    } else if (event.kind === 'offline' || event.kind === 'session-closed') {
      current.offlineAt = event.at;
      current.offlineSeq = event.seq ?? null;
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      closeCycle(null);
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
      state = { projectKey, deviceId, path: path ?? null, presence: null, bootRecorded: false };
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

  #closeOpenGapForDevice(projectKey, deviceId, at, detail = null) {
    const key = deviceKeyOf(projectKey, deviceId);
    const open = this.#openGaps.get(key);
    if (open === undefined) return;
    this.#openGaps.delete(key);
    this.#appendGapForOpen(open, at, detail);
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
    if (priorPresence === 'online' && priorPath === nextPath) return;
    this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    if (priorPath !== null && nextPath !== null && priorPath !== nextPath) {
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'migrated',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path,
        fromPort: state.path,
        toPort: detail.path,
        validity: 'observed',
        evidenceRefs: ref === null ? [] : [ref],
      });
    }
    state.path = detail.path ?? state.path;
    state.presence = 'online';
    state.bootRecorded = false;
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'online',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
    });
  }

  #handleOffline(detail, atIso) {
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
    if (detail.path !== null) state.path = detail.path;
    state.presence = 'offline';
    state.bootRecorded = false;
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'offline',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      ...(typeof detail.reason === 'string' && detail.reason !== '' ? { reason: detail.reason } : {}),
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
      this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
      state.presence = 'ambiguous';
      state.bootRecorded = false;
      const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'ambiguous',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path ?? state.path,
        reason: detail.reason ?? 'identity-ambiguous',
        validity: 'ambiguous',
        evidenceRefs: ref === null ? [] : [ref],
      });
      return;
    }
    if (detail.presence === 'suspended') {
      const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
      state.presence = 'suspended';
    }
  }

  #onLine(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const line = event?.line;
    // 事件时间统一用 Host 注入时钟（生产=Date.now）；行自带 hostTime 只作行内时间，不与 Host 时钟混用。
    const at = this.#now();
    const atIso = isoOf(at);
    this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
    if (!isBootEvidenceLine(line)) return;
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    if (state.bootRecorded) return;
    state.bootRecorded = true;
    const ref = evidenceRefOf(
      { ...detail, lineCursor: detail.lineCursor ?? event?.lineCursor ?? null },
      {
        at: atIso,
        source: 'serial',
        lineCursor: event?.lineCursor ?? undefined,
        offsetBytes: event?.offsetBytes ?? undefined,
        rawByteOffset: event?.rawByteOffset ?? undefined,
      },
    );
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'boot',
      at: atIso,
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
    });
  }

  #onEnd(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const atIso = isoOf(detail.at ?? this.#now());
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
    state.presence = 'session-closed';
    state.bootRecorded = false;
    const ref = evidenceRefOf(detail, { at: atIso, source: 'serial' });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'session-closed',
      at: atIso,
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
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
      this.#closeOpenGapForDevice(detail.projectKey, detail.stableId, atIso, detail);
      const ref = evidenceRefOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
      const details = {
        count: Number.isInteger(event?.count) ? event.count : 0,
        total: Number.isInteger(event?.total) ? event.total : 0,
        archivedLines: Number.isInteger(event?.archivedLines) ? event.archivedLines : 0,
        lostLines: Number.isInteger(event?.lostLines) ? event.lostLines : 0,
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

  /** 阶段二复位（applied:true）→ reset 事件；重置 boot 记录标记，让新启动日志获得新 bootEpoch。 */
  async recordResetResult({ scope = null, sessionId = null, port = null, stableId = null, reset = null, flashId = null, at = null } = {}) {
    if (reset === null || reset?.applied !== true) return null;
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const atIso = isoOf(at ?? this.#now());
    const state = this.#stateFor(projectKey, deviceId, port);
    state.bootRecorded = false;
    state.path = port ?? state.path;
    const ref = evidenceRefOf({ sessionId }, { at: atIso, source: 'reset' });
    return this.#append(projectKey, deviceId, {
      kind: 'reset',
      at: atIso,
      sessionId,
      port: state.path,
      flashId,
      validity: 'observed',
      evidenceRefs: ref === null ? [] : [ref],
      details: { type: reset.type ?? 'hard' },
    });
  }

  /** 启动日志捕获有缺口时显式落 gap 事件（不计为已验证）。 */
  async recordBootLogGap({ scope = null, sessionId = null, port = null, stableId = null, bootLog = null, flashId = null, at = null } = {}) {
    if (bootLog === null || bootLog?.gap !== true) return null;
    const projectKey = scope?.projectKey ?? null;
    const deviceId = normalizedDeviceId(stableId);
    if (typeof projectKey !== 'string' || projectKey === '' || deviceId === null) return null;
    const atIso = isoOf(at ?? this.#now());
    const ref = evidenceRefOf({ sessionId }, { at: atIso, source: 'reset' });
    return this.#append(projectKey, deviceId, {
      kind: 'gap',
      at: atIso,
      until: atIso,
      reason: BOOT_LOG_GAP_REASON,
      sessionId,
      port,
      flashId,
      validity: 'unverified',
      evidenceRefs: ref === null ? [] : [ref],
      details: {
        gapReasons: Array.isArray(bootLog?.gapReasons) ? bootLog.gapReasons.join(',') : '',
        lostLines: Number.isInteger(bootLog?.lostLines) ? bootLog.lostLines : 0,
        omittedLines: Number.isInteger(bootLog?.omittedLines) ? bootLog.omittedLines : 0,
        truncated: bootLog?.truncated === true,
      },
    });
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
    if (flashes.length > 200) flashes = flashes.slice(0, 200);
    const cycles = deriveTimelineCycles(events, openGaps);
    const unverified = buildUnverified({
      flashes,
      cycleItems: cycles.items,
      events,
      extraGaps: openGaps,
    });
    const firmware = buildFirmware(flashes);
    const refs = dedupeRefs([
      ...events.flatMap((event) => event.evidenceRefs ?? []),
      ...flashes.flatMap((record) => normalizeRefs(record.evidenceRefs)),
      ...cycles.items.flatMap((item) => item.evidenceRefs ?? []),
    ]);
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
