/**
 * 第三阶段：跨周期证据的时间线存储（DeviceTimeline）。
 *
 * 每台设备（projectKey + 强稳定身份 deviceId）一条只追加、有界、持久化的时间线。
 * 文档槽位由 `host/ssh-storage.js` 提供（`deviceTimeline` → `device-timeline.json`），
 * Host 重启后仍可读。`seq` 是跨设备全局单调游标，`sinceSeq` 只取新增事件。
 *
 * 时间线只收白名单字段：宿主路径、原始固件路径一律不进事件或持久化文档。
 */

import { normalizeEvidenceRef as normalizeContractEvidenceRef } from './devsession-contract.js';

export const TIMELINE_EVENT_KINDS = Object.freeze([
  'online', 'offline', 'migrated', 'boot', 'sleep-enter', 'wake-boot', 'flash', 'reset', 'ambiguous', 'gap', 'session-closed',
]);
export const TIMELINE_VALIDITY_STATES = Object.freeze(['observed', 'unverified', 'ambiguous', 'expired']);
export const TIMELINE_MAX_EVENTS_PER_DEVICE = 500;
export const TIMELINE_MAX_DEVICES = 64;
export const TIMELINE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const TIMELINE_DOCUMENT_VERSION = 1;

function emptyDocument() {
  return { version: TIMELINE_DOCUMENT_VERSION, nextSeq: 1, devices: [], evictedDevices: [] };
}

/** 旧文档载入即清洗：旧双形状 evidenceRef、整屏 ANSI、原始字节字段与宿主绝对路径一律不进入内存/回放视图。 */
function normalizeStoredEvent(event, fallbackMs) {
  if (event === null || typeof event !== 'object' || Array.isArray(event)) return null;
  if (!TIMELINE_EVENT_KINDS.includes(event.kind)) return null;
  let normalized;
  try {
    normalized = normalizeInputEvent(event, fallbackMs);
  } catch {
    return null;
  }
  if (Number.isInteger(event.seq)) normalized.seq = event.seq;
  if (Number.isInteger(event.bootEpoch)) normalized.bootEpoch = event.bootEpoch;
  return normalized;
}

function normalizeDocument(raw, maxDevices = TIMELINE_MAX_DEVICES) {
  if (raw === null || typeof raw !== 'object' || raw.version !== TIMELINE_DOCUMENT_VERSION) return emptyDocument();
  const nextSeq = Number.isInteger(raw.nextSeq) && raw.nextSeq >= 1 ? raw.nextSeq : 1;
  const devices = [];
  if (Array.isArray(raw.devices)) {
    for (const entry of raw.devices) {
      if (entry === null || typeof entry !== 'object') continue;
      if (typeof entry.projectKey !== 'string' || entry.projectKey === '') continue;
      if (typeof entry.deviceId !== 'string' || entry.deviceId === '') continue;
      const events = Array.isArray(entry.events)
        ? entry.events
          .map((event) => normalizeStoredEvent(event, Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0))
          .filter((event) => event !== null)
        : [];
      devices.push({
        projectKey: entry.projectKey,
        deviceId: entry.deviceId,
        bootEpoch: Number.isInteger(entry.bootEpoch) && entry.bootEpoch >= 0 ? entry.bootEpoch : 0,
        expiredThroughSeq: Number.isInteger(entry.expiredThroughSeq) ? entry.expiredThroughSeq : null,
        expiredCount: Number.isInteger(entry.expiredCount) && entry.expiredCount >= 0 ? entry.expiredCount : 0,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        events,
      });
    }
  }
  const evictedDevices = Array.isArray(raw.evictedDevices)
    ? raw.evictedDevices.filter((entry) => entry !== null && typeof entry === 'object'
      && typeof entry.projectKey === 'string' && typeof entry.deviceId === 'string')
      .slice(-maxDevices)
    : [];
  return { version: TIMELINE_DOCUMENT_VERSION, nextSeq, devices, evictedDevices };
}

function boundedString(value, max = 128) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (ANSI_ESCAPE.test(trimmed) || ABSOLUTE_PATH_ANYWHERE.test(trimmed)) return null;
  return trimmed.slice(0, max);
}

function boundedNumber(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

const ABSOLUTE_PATH_ANYWHERE = /(?:[A-Za-z]:[\\/]|\\\\|(?:^|[\s"'=(])\/(?:[^\s/]+\/)*)/;
const ANSI_ESCAPE = /\u001b\[/;

/** 时间线只存索引/引用/gap：统一 log/raw 形状由冻结契约归一化，旧双形状直接丢弃。 */
function normalizeEvidenceRef(ref) {
  return normalizeContractEvidenceRef(ref);
}

/** 时间线 details 只留短标量：整屏 ANSI、原始字节字段与宿主绝对路径一律不进持久化 */
const FORBIDDEN_DETAIL_KEYS = new Set(['ansi', 'screen', 'raw', 'bytes', 'data', 'chunk', 'path']);
function normalizeDetails(details) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null;
  const out = {};
  for (const [key, value] of Object.entries(details).slice(0, 16)) {
    if (typeof key !== 'string' || key === '' || key.length > 48) continue;
    if (FORBIDDEN_DETAIL_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === 'string') {
      if (ANSI_ESCAPE.test(value) || ABSOLUTE_PATH_ANYWHERE.test(value)) continue;
      out[key] = value.slice(0, 160);
    } else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length === 0 ? null : out;
}

function normalizeTimestamp(value, fallbackMs) {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  if (Number.isFinite(value)) return new Date(Math.trunc(value)).toISOString();
  return new Date(Math.trunc(fallbackMs)).toISOString();
}

function deviceEntryOf(document, projectKey, deviceId) {
  return document.devices.find((entry) => entry.projectKey === projectKey && entry.deviceId === deviceId) ?? null;
}

function pruneDevice(entry, nowMs, retentionMs, maxEvents) {
  let removed = 0;
  const cutoff = nowMs - retentionMs;
  if (retentionMs > 0) {
    const kept = [];
    for (const event of entry.events) {
      const atMs = Date.parse(event.at);
      if (Number.isFinite(atMs) && atMs < cutoff) {
        removed += 1;
        entry.expiredThroughSeq = Math.max(entry.expiredThroughSeq ?? 0, event.seq);
      } else {
        kept.push(event);
      }
    }
    entry.events = kept;
  }
  if (entry.events.length > maxEvents) {
    const excess = entry.events.length - maxEvents;
    const dropped = entry.events.splice(0, excess);
    for (const event of dropped) entry.expiredThroughSeq = Math.max(entry.expiredThroughSeq ?? 0, event.seq);
    removed += excess;
  }
  if (removed > 0) entry.expiredCount += removed;
  return removed;
}

function normalizeInputEvent(input, nowMs) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('timeline event must be an object');
  }
  if (!TIMELINE_EVENT_KINDS.includes(input.kind)) {
    throw new TypeError(`unsupported timeline event kind ${String(input.kind)}`);
  }
  const at = normalizeTimestamp(input.at, nowMs);
  const validity = TIMELINE_VALIDITY_STATES.includes(input.validity)
    ? input.validity
    : 'observed';
  const refs = Array.isArray(input.evidenceRefs)
    ? input.evidenceRefs.map(normalizeEvidenceRef).filter((ref) => ref !== null).slice(0, 8)
    : [];
  const event = {
    seq: 0,
    at,
    kind: input.kind,
    sessionId: boundedString(input.sessionId, 128),
    port: boundedString(input.port, 128),
    fromPort: boundedString(input.fromPort, 128),
    toPort: boundedString(input.toPort, 128),
    bootEpoch: Number.isInteger(input.bootEpoch) && input.bootEpoch >= 0 ? input.bootEpoch : null,
    flashId: boundedString(input.flashId, 128),
    firmwareSha256: boundedString(input.firmwareSha256, 128),
    evidenceRefs: refs,
    validity,
  };
  for (const key of ['reason', 'until', 'outcome']) {
    if (input[key] === undefined || input[key] === null) continue;
    if (key === 'until') {
      const until = normalizeTimestamp(input.until, nowMs);
      event.until = until;
    } else {
      const text = boundedString(input[key], 160);
      if (text !== null) event[key] = text;
    }
  }
  const details = normalizeDetails(input.details);
  if (details !== null) event.details = details;
  return event;
}

/**
 * DeviceTimelineStore：文档存储上的有界时间线。
 *
 * `documentStore` 缺席时退化为有界内存存储（单测直接构造仍可用）；生产始终注入
 * `host/ssh-storage.js` 的 `deviceTimeline` 槽位。
 */
export class DeviceTimelineStore {
  #documents;
  #document = null;
  #now;
  #queue = Promise.resolve();

  constructor({
    documentStore = null,
    now = Date.now,
    maxEventsPerDevice = TIMELINE_MAX_EVENTS_PER_DEVICE,
    maxDevices = TIMELINE_MAX_DEVICES,
    retentionMs = TIMELINE_RETENTION_MS,
  } = {}) {
    this.#documents = documentStore !== null && typeof documentStore === 'object'
      && typeof documentStore.read === 'function' && typeof documentStore.write === 'function'
      ? documentStore
      : null;
    this.#now = typeof now === 'function' ? now : Date.now;
    this.maxEventsPerDevice = Number.isInteger(maxEventsPerDevice) && maxEventsPerDevice > 0
      ? maxEventsPerDevice
      : TIMELINE_MAX_EVENTS_PER_DEVICE;
    this.maxDevices = Number.isInteger(maxDevices) && maxDevices > 0 ? maxDevices : TIMELINE_MAX_DEVICES;
    this.retentionMs = Number.isInteger(retentionMs) && retentionMs >= 0 ? retentionMs : TIMELINE_RETENTION_MS;
  }

  async #load() {
    if (this.#document !== null) return this.#document;
    if (this.#documents === null) {
      this.#document = emptyDocument();
      return this.#document;
    }
    let raw;
    try {
      raw = await this.#documents.read();
    } catch (error) {
      // 文件损坏/读取失败绝不静默当空文档继续 append（否则下一次写入直接覆盖掉损坏文件）。
      const failure = new Error(`device-timeline read failed: ${error instanceof Error ? error.message : String(error)}`);
      failure.code = error?.code === 'ssh/storage-corrupt' ? 'timeline/corrupt' : 'timeline/read-failed';
      failure.cause = error;
      throw failure;
    }
    if (raw === undefined || raw === null) {
      this.#document = emptyDocument();
      return this.#document;
    }
    if (typeof raw !== 'object' || raw.version !== TIMELINE_DOCUMENT_VERSION || !Array.isArray(raw.devices)) {
      const failure = new Error('device-timeline document version or shape is not supported');
      failure.code = 'timeline/version-mismatch';
      throw failure;
    }
    this.#document = normalizeDocument(raw, this.maxDevices);
    return this.#document;
  }

  async #save(document) {
    this.#document = document;
    if (this.#documents === null) return;
    await this.#documents.write(document);
  }

  #enqueue(operation) {
    const run = () => operation();
    const next = this.#queue.then(run, run);
    // 保持队列不会因单次失败变成 rejected 死链；调用方仍收到这一次的拒绝。
    this.#queue = next.then(() => undefined, () => undefined);
    return next;
  }

  /**
   * 追加一条事件（串行化）。`seq` 在这里分配为全局单调递增整数。
   * bootEpoch：物理唤醒 online / reset 自动 +1（除非显式给 bootEpoch 或 advanceBootEpoch:false）；其它事件沿用当前 bootEpoch。
   */
  append(projectKey, deviceId, input) {
    if (typeof projectKey !== 'string' || projectKey === '') {
      return Promise.reject(new TypeError('timeline projectKey must be a non-empty string'));
    }
    if (typeof deviceId !== 'string' || deviceId === '') {
      return Promise.reject(new TypeError('timeline deviceId must be a non-empty string'));
    }
    return this.#enqueue(async () => {
      const nowMs = Math.trunc(this.#now());
      const document = await this.#load();
      let entry = deviceEntryOf(document, projectKey, deviceId);
      if (entry === null) {
        if (document.devices.length >= this.maxDevices) {
          const oldest = [...document.devices].sort((left, right) => (left.updatedAt ?? 0) - (right.updatedAt ?? 0))[0];
          if (oldest !== undefined) {
            document.devices = document.devices.filter((candidate) => candidate !== oldest);
            document.evictedDevices.push({
              projectKey: oldest.projectKey,
              deviceId: oldest.deviceId,
              expiredThroughSeq: oldest.expiredThroughSeq,
              expiredCount: oldest.expiredCount + oldest.events.length,
              evictedAt: new Date(nowMs).toISOString(),
            });
            if (document.evictedDevices.length > this.maxDevices) {
              document.evictedDevices.splice(0, document.evictedDevices.length - this.maxDevices);
            }
          }
        }
        entry = {
          projectKey,
          deviceId,
          bootEpoch: 0,
          expiredThroughSeq: null,
          expiredCount: 0,
          updatedAt: nowMs,
          events: [],
        };
        document.devices.push(entry);
      }
      const event = normalizeInputEvent(input, nowMs);
      event.seq = document.nextSeq;
      document.nextSeq += 1;
      // bootEpoch 推进规则：只有真实新启动推进（物理深睡唤醒/掉电重上电的 online、或明确复位 reset），
      // 且同一启动不重复推进：reset 后的 boot/重启恢复 online 显式携带 reset 的 bootEpoch 或 advanceBootEpoch:false。
      const isEpochStart = event.kind === 'reset'
        || (event.kind === 'online' && input.advanceBootEpoch !== false);
      if (event.bootEpoch === null) {
        if (isEpochStart) {
          entry.bootEpoch += 1;
          event.bootEpoch = entry.bootEpoch;
        } else {
          event.bootEpoch = entry.bootEpoch;
        }
      } else {
        entry.bootEpoch = Math.max(entry.bootEpoch, event.bootEpoch);
      }
      entry.events.push(event);
      entry.updatedAt = nowMs;
      // 保留期/容量裁剪只在写路径执行并随本次写盘持久化；query 保持纯读不改盘。
      for (const candidate of document.devices) {
        pruneDevice(candidate, nowMs, this.retentionMs, this.maxEventsPerDevice);
      }
      await this.#save(document);
      return { ...event, evidenceRefs: event.evidenceRefs.map((ref) => ({ ...ref })) };
    });
  }

  /** 尽力而为的追加：写盘失败返回 null，永不打断串口/烧录主流程。 */
  async appendBestEffort(projectKey, deviceId, input) {
    try {
      return await this.append(projectKey, deviceId, input);
    } catch {
      return null;
    }
  }

  /** 等所有已排队追加落盘；报告只读前调用。 */
  flush() {
    return this.#queue;
  }

  /**
   * 查询一台设备的时间线（纯读：只在内存按保留窗口过滤视图，绝不写盘或改元数据）。
   * 返回的事件已按 from/to/sinceSeq 过滤；过期/截断显式给出最早游标。
   */
  query({ projectKey, deviceId, from = null, to = null, sinceSeq = null, now = null } = {}) {
    if (typeof projectKey !== 'string' || projectKey === '') {
      return Promise.reject(new TypeError('timeline query projectKey must be a non-empty string'));
    }
    if (typeof deviceId !== 'string' || deviceId === '') {
      return Promise.reject(new TypeError('timeline query deviceId must be a non-empty string'));
    }
    return this.#enqueue(async () => {
      const nowMs = Number.isFinite(now) ? Math.trunc(now) : Math.trunc(this.#now());
      const document = await this.#load();
      const newestSeq = document.nextSeq - 1;
      const entry = deviceEntryOf(document, projectKey, deviceId);
      if (entry === null) {
        const evicted = document.evictedDevices.find((candidate) => candidate.projectKey === projectKey && candidate.deviceId === deviceId) ?? null;
        return {
          events: [],
          newestSeq,
          earliestSeq: null,
          expiredThroughSeq: evicted?.expiredThroughSeq ?? null,
          expiredCount: evicted?.expiredCount ?? 0,
          expired: evicted !== null && (evicted.expiredThroughSeq !== null || evicted.expiredCount > 0),
          truncated: evicted !== null,
          known: false,
          bootEpoch: 0,
        };
      }
      const fromMs = Number.isFinite(from) ? from : (typeof from === 'string' && !Number.isNaN(Date.parse(from)) ? Date.parse(from) : null);
      const toMs = Number.isFinite(to) ? to : (typeof to === 'string' && !Number.isNaN(Date.parse(to)) ? Date.parse(to) : null);
      const cutoff = this.retentionMs > 0 ? nowMs - this.retentionMs : null;
      const events = entry.events
        .filter((event) => {
          if (cutoff !== null && Date.parse(event.at) < cutoff) return false;
          if (Number.isInteger(sinceSeq) && event.seq <= sinceSeq) return false;
          const atMs = Date.parse(event.at);
          if (fromMs !== null && Number.isFinite(atMs) && atMs < fromMs) return false;
          if (toMs !== null && Number.isFinite(atMs) && atMs > toMs) return false;
          return true;
        })
        .map((event) => ({ ...event, evidenceRefs: event.evidenceRefs.map((ref) => ({ ...ref })) }));
      const retained = cutoff !== null ? entry.events.filter((event) => Date.parse(event.at) >= cutoff) : entry.events;
      const earliestSeq = retained.length > 0 ? retained[0].seq : null;
      const expiredThroughSeq = entry.expiredThroughSeq;
      // 游标落在已过期区间（含过期边界）时如实标截断：被保留期删掉的数据不能假装还连续。
      const sinceBeforeExpired = Number.isInteger(sinceSeq) && expiredThroughSeq !== null && sinceSeq <= expiredThroughSeq;
      return {
        events,
        newestSeq,
        earliestSeq,
        expiredThroughSeq,
        expiredCount: entry.expiredCount,
        expired: entry.expiredCount > 0,
        truncated: sinceBeforeExpired,
        known: true,
        bootEpoch: entry.bootEpoch,
      };
    });
  }

  /** 全局最新 seq 游标（只读）。 */
  newestSeq() {
    return this.#enqueue(async () => {
      const document = await this.#load();
      return document.nextSeq - 1;
    });
  }

  /** 某项目下有时间线事件的设备（只读，不触发端口扫描）。 */
  listDevices(projectKey) {
    if (typeof projectKey !== 'string' || projectKey === '') return Promise.resolve([]);
    return this.#enqueue(async () => {
      const document = await this.#load();
      return document.devices
        .filter((entry) => entry.projectKey === projectKey)
        .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
        .map((entry) => ({ projectKey: entry.projectKey, deviceId: entry.deviceId, updatedAt: entry.updatedAt }));
    });
  }
}

export function createDeviceTimelineStore(options = {}) {
  return new DeviceTimelineStore(options);
}

export default DeviceTimelineStore;
