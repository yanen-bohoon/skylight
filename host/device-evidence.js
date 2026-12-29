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
import {
  EMPTY_SHA256,
  createChannelEvidenceRef,
  defaultChannelIdOf,
  deriveArchiveId,
  normalizeEvidenceRef,
  normalizeEvidenceAt,
} from './devsession-contract.js';

const MAX_REPORT_DEVICES = 8;
const MAX_REPORT_REFS = 512;
const MAX_REPORT_EVENTS = TIMELINE_MAX_EVENTS_PER_DEVICE;
// 启动证据判据（收紧版）：只认行首 ROM/引导器标记、ESP-IDF 启动阶段标记、boot/bootloader 标签行，
// 或行首 `boot:` 后紧跟启动阶段字样的行；普通 ESP 应用日志即使在正文提到 `boot:` / `ESP-IDF` 也不算。
const BOOT_LINE_PATTERN = /^(?:\u001b\[[0-9;]*m)*\s*(?:ESP-ROM:|ESP-IDF v\d|configsip:|rst:0x[0-9a-f]+|RX\s+ready\b|[IWEDV]\s*\(\s*\d+\s*\)\s*(?:boot|bootloader)\s*:|boot:\s*(?:ESP-ROM|entry\s|starting\s+app|image\s|cpu\s))/i;
const BOOT_LOG_GAP_REASON = 'boot-log-gap';
// 非物理离线区间来源：烧录挂起恢复、烧录窗口中断恢复（显式会话关闭由 session-closed 单独表达）。
const NON_WAKE_LOSS_CAUSES = new Set(['flash-suspension-abort', 'flash-recovery-unverified']);
// 设备侧深睡证据（保守、有界、可文档化）：
// - 进入睡眠：只认明确的“进入深睡”语句（如 ESP-IDF `I (2900) deep_sleep: Entering deep sleep for 300 seconds`），
//   或行首锚定的结构化深睡遥测行（如 `INFO - sleep: awake=60945 ms, until alarm=239054 ms, next tick=2, skipped=0`）；
//   不把普通 boot:/应用日志、含 sleep 的任意文本或“wakeup from deep sleep”误当进入睡眠。
const SLEEP_ENTER_LINE_PATTERN = /\b(?:entering|enter|enters|entered|going\s+to|go(?:es)?\s+to)\s+(?:into\s+)?deep[\s_-]*sleep\b/i;
// 否定/失败语境（`not entering deep sleep`、`entering deep sleep failed`）只是普通文本，
// 不是设备实际进入深睡的声明。
const SLEEP_ENTER_NEGATION_PATTERN = /\b(?:not|never|no|without|avoid|prevent|skip|cancel(?:l?ed)?|abort(?:ed)?|fail(?:ed|ing)?|cannot|can't|won't|disabled?)\b/i;
// 结构化深睡遥测行（受设备 RX 与行首级别约束）：
// 仅接受可选 INFO/I 级别前缀 + `sleep:` + 全字段合法 `key=value` 列表，
// 且必须同时包含带时间单位的 `awake`（>=0）与 `until alarm`（>0），拒绝 ERROR/WARN 与否定/失败字段。
const STRUCTURED_SLEEP_PREFIX_PATTERN = /^(?:(?:\[\s*)?(?:INFO|I)(?:\s*\(\s*\d+\s*\))?(?:\s*\])?\s*[-:]\s*|(?:I\s*\(\s*\d+\s*\)\s+))?sleep\s*:\s*(.+)$/i;
const STRUCTURED_SLEEP_FIELD_PATTERN = /^([a-z][a-z0-9 _-]*?)\s*=\s*(-?\d+(?:\.\d+)?)(?:\s*(ms|us|s))?$/i;
const STRUCTURED_SLEEP_FAIL_KEY_PATTERN = /\b(?:err(?:or)?|fail(?:ed|ure)?|abort(?:ed)?|cancel(?:l?ed)?|skip|denied|disabled?)\b/i;
// - 唤醒启动原因：只认 ROM 深睡复位原因 `rst:0x5 (...DEEPSLEEP_RESET...)` 或明确的
//   `wakeup from deep sleep` / `wake up from deep sleep` / `woke up from deep sleep`；
//   `rst:0x1 (POWERON_RESET)`、普通上电/烧录复位/独立 reset、light sleep 唤醒不是深睡唤醒。
const WAKE_BOOT_LINE_PATTERN = /\brst\s*:\s*0x5\b[^\r\n]*\bDEEPSLEEP_RESET\b|\bwake\s*up\s+from\s+deep[\s_-]*sleep\b|\bwoke\s+up\s+from\s+deep[\s_-]*sleep\b|\bdeep[\s_-]*sleep\s+wake\s*up\b|\bdeep[\s_-]*sleep\s+wakeup\b/i;
// Host TX 到设备回显的短匹配窗口：只用于排除刚发出文本的立即回显，过期后不得再过滤真实 RX。
const TX_ECHO_WINDOW_MS = 1000;
const MAX_RECENT_TX = 16;

function hasNegationContext(text, match) {
  const before = text.slice(Math.max(0, match.index - 32), match.index);
  const afterRaw = text.slice(match.index + match[0].length, match.index + match[0].length + 24);
  const after = afterRaw.split(/[,;.]/, 1)[0];
  return SLEEP_ENTER_NEGATION_PATTERN.test(`${before}${after}`);
}

function matchesStructuredSleepTelemetry(text) {
  const normalized = normalizedLineText(text);
  if (normalized === '') return false;
  const match = STRUCTURED_SLEEP_PREFIX_PATTERN.exec(normalized);
  if (match === null) return false;
  const body = match[1].trim();
  const bodyNormalized = body.replace(/[_-]+/g, ' ');
  if (body === '' || SLEEP_ENTER_NEGATION_PATTERN.test(bodyNormalized)) return false;

  const fields = new Map();
  for (const rawPart of body.split(',')) {
    const part = rawPart.trim();
    if (part === '') return false;
    const kv = STRUCTURED_SLEEP_FIELD_PATTERN.exec(part);
    if (kv === null) return false;
    const key = kv[1].trim().toLowerCase().replace(/[\s_-]+/g, ' ');
    if (SLEEP_ENTER_NEGATION_PATTERN.test(key)
      || STRUCTURED_SLEEP_FAIL_KEY_PATTERN.test(key)
      || fields.has(key)) return false;
    const value = Number(kv[2]);
    if (!Number.isFinite(value) || value < 0) return false;
    const unit = kv[3] ? kv[3].toLowerCase() : null;
    fields.set(key, { value, unit });
  }

  const awake = fields.get('awake');
  const untilAlarm = fields.get('until alarm');
  if (awake === undefined || untilAlarm === undefined) return false;
  if (awake.unit === null || untilAlarm.unit === null) return false;
  return untilAlarm.value > 0;
}

function matchesSleepDeclaration(text) {
  const match = SLEEP_ENTER_LINE_PATTERN.exec(text);
  if (match !== null) return !hasNegationContext(text, match);
  return matchesStructuredSleepTelemetry(text);
}

function matchesWakeDeclaration(text) {
  const match = WAKE_BOOT_LINE_PATTERN.exec(text);
  if (match === null) return false;
  // A negated/failed wake sentence ("not a wake up from deep sleep",
  // "wakeup from deep sleep disabled") is never positive wake evidence.
  return !hasNegationContext(text, match);
}

function isTxLine(line) {
  return line?.kind === 'tx' || line?.direction === 'tx' || line?.source === 'human';
}

function normalizedLineText(text) {
  return typeof text === 'string'
    ? text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trim()
    : '';
}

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

function atMsOf(value, fallback = Date.now()) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
  }
  const fallbackMs = Number.isFinite(fallback) ? fallback : 0;
  return Math.trunc(Math.max(0, fallbackMs));
}

/** Channel 身份五元组：串口/SSH/debug 各自 source 与身份不被混成一条流。 */
function refIdentityOf(detail, source) {
  const sessionId = typeof detail?.sessionId === 'string' && detail.sessionId !== '' ? detail.sessionId : null;
  if (sessionId === null) return null;
  const resolvedSource = typeof source === 'string' && source !== ''
    ? source
    : (typeof detail?.source === 'string' && detail.source !== '' ? detail.source : 'serial');
  const projectKey = typeof detail?.projectKey === 'string' ? detail.projectKey : '';
  const channelId = typeof detail?.channelId === 'string' && detail.channelId !== ''
    ? detail.channelId
    : defaultChannelIdOf(sessionId, resolvedSource === 'ssh' ? 'ssh' : 'serial');
  const generation = Number.isInteger(detail?.generation) && detail.generation >= 0 ? detail.generation : 0;
  const archiveId = typeof detail?.archiveId === 'string' && detail.archiveId !== ''
    ? detail.archiveId
    : deriveArchiveId({ projectKey, devSessionId: sessionId, channelId, generation });
  const devSessionId = typeof detail?.devSessionId === 'string' && detail.devSessionId !== ''
    ? detail.devSessionId
    : sessionId;
  return {
    sessionId,
    devSessionId,
    source: resolvedSource,
    projectKey,
    channelId,
    generation,
    archiveId,
    ...typeof detail?.targetDeviceId === 'string' && detail.targetDeviceId !== '' ? { targetDeviceId: detail.targetDeviceId } : {},
    ...typeof detail?.executionHostId === 'string' && detail.executionHostId !== '' ? { executionHostId: detail.executionHostId } : {},
  };
}

/**
 * 统一 evidenceRef 集合（RFC §3.5）：一行证据行可同时给出 `log`（lines.ndjson 游标）
 * 与 `raw`（raw.bin 字节偏移）两条单形状引用，不再把两者拼在同一个对象上（旧双形状已删除）。
 */
function evidenceRefsOf(detail, {
  at,
  source = 'serial',
  lineCursor = undefined,
  offsetBytes = undefined,
  length = undefined,
  sha256 = undefined,
  rawOffset = undefined,
  rawLength = undefined,
  rawSha256 = undefined,
} = {}) {
  const identity = refIdentityOf(detail, source);
  if (identity === null) return [];
  const atMs = atMsOf(at, Date.now());
  const refs = [];
  const cursor = Number.isInteger(lineCursor)
    ? lineCursor
    : (Number.isInteger(detail?.lineCursor) ? detail.lineCursor : null);
  if (cursor !== null || Number.isInteger(offsetBytes)) {
    const offset = Number.isInteger(offsetBytes)
      ? offsetBytes
      : (Number.isInteger(detail?.endOffsetBytes) && detail.endOffsetBytes >= 0 ? detail.endOffsetBytes : 0);
    refs.push(createChannelEvidenceRef({
      kind: 'log',
      ...identity,
      lineCursor: cursor ?? 0,
      offsetBytes: offset,
      length: Number.isInteger(length) && length >= 0 ? length : 0,
      sha256: typeof sha256 === 'string' && sha256 !== '' ? sha256 : EMPTY_SHA256,
      at: atMs,
    }));
  }
  if (Number.isInteger(rawOffset) && rawOffset >= 0) {
    refs.push(createChannelEvidenceRef({
      kind: 'raw',
      ...identity,
      byteOffset: rawOffset,
      length: Number.isInteger(rawLength) && rawLength >= 0 ? rawLength : 0,
      sha256: typeof rawSha256 === 'string' && rawSha256 !== '' ? rawSha256 : EMPTY_SHA256,
      at: atMs,
    }));
  }
  return refs;
}

/** 持久化/输入 ref -> 统一 log/raw 形状；旧双形状或非法字段一律丢弃（null，不静默改写）。 */
function normalizeRefs(refs) {
  if (!Array.isArray(refs)) return [];
  const out = [];
  for (const ref of refs) {
    const normalized = normalizeEvidenceRef(ref);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

function refKey(ref) {
  return JSON.stringify([
    ref.kind,
    ref.archiveId,
    ref.channelId,
    ref.sessionId,
    ref.source ?? '',
    ref.lineCursor ?? null,
    ref.offsetBytes ?? null,
    ref.byteOffset ?? null,
    ref.length ?? null,
    ref.sha256 ?? null,
    ref.at ?? null,
  ]);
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

function isDeviceRxLine(line) {
  if (line === null || typeof line !== 'object' || typeof line.text !== 'string') return false;
  if (line.kind === 'tx' || line.direction === 'tx' || line.kind === 'echo' || line.echo === true) return false;
  if (line.direction !== undefined && line.direction !== null && line.direction !== 'rx') return false;
  if (line.source === 'human' || line.source === 'agent' || line.source === 'flash') return false;
  return line.text.trim() !== '';
}

export function isBootEvidenceLine(line) {
  if (!isDeviceRxLine(line)) return false;
  const text = line.text.trim();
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

/** 设备侧深睡进入证据：仅明确的进入深睡语句（RX 行，非 TX/agent/flash）。 */
export function isSleepEnterEvidenceLine(line) {
  if (!isDeviceRxLine(line)) return false;
  return matchesSleepDeclaration(line.text.trim());
}

/** 设备侧深睡唤醒启动证据：ROM `rst:0x5 (...DEEPSLEEP_RESET...)` 或明确 `wakeup from deep sleep`。 */
export function isWakeBootEvidenceLine(line) {
  if (!isDeviceRxLine(line)) return false;
  return matchesWakeDeclaration(line.text.trim());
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
    generation: Number.isInteger(event.generation) ? event.generation : null,
    attempt: Number.isInteger(event.attempt) ? event.attempt : null,
    presence: typeof event.presence === 'string' ? event.presence : null,
    lossCause: typeof event.lossCause === 'string' ? event.lossCause : null,
    reason: typeof event.reason === 'string' ? event.reason : null,
    channelId: typeof event.channelId === 'string' && event.channelId !== '' ? event.channelId : null,
    source: typeof event.source === 'string' && event.source !== '' ? event.source : null,
    archiveId: typeof event.archiveId === 'string' && event.archiveId !== '' ? event.archiveId : null,
    endpointId: typeof event.endpointId === 'string' && event.endpointId !== '' ? event.endpointId : null,
    targetDeviceId: typeof event.targetDeviceId === 'string' && event.targetDeviceId !== '' ? event.targetDeviceId : null,
    executionHostId: typeof event.executionHostId === 'string' && event.executionHostId !== '' ? event.executionHostId : null,
    lineCursor: Number.isInteger(event.lineCursor) ? event.lineCursor : null,
    offsetBytes: Number.isInteger(event.offsetBytes) ? event.offsetBytes : null,
    endOffsetBytes: Number.isInteger(event.endOffsetBytes) ? event.endOffsetBytes : null,
    lineLength: Number.isInteger(event.lineLength) ? event.lineLength : null,
    lineSha256: typeof event.lineSha256 === 'string' && event.lineSha256 !== '' ? event.lineSha256 : null,
    rawOffset: Number.isInteger(event.rawOffset) ? event.rawOffset : null,
    rawLength: Number.isInteger(event.rawLength) ? event.rawLength : null,
    rawSha256: typeof event.rawSha256 === 'string' && event.rawSha256 !== '' ? event.rawSha256 : null,
    at: Number.isFinite(event.at) ? event.at : (Number.isFinite(event.raw?.at) ? event.raw.at : null),
  };
}

/**
 * 时间线事件 → 周期视图（wakeups / complete / gaps / items）。纯函数，可重算。
 *
 * 设备侧深睡证据口径（第 2 轮返工）：
 * - `online` / 真实离线后的 `migrated` 只开启新的在线段（`startKind` 为 `online` / `migration`），
 *   本身**不**增加 `wakeups`、也不直接产生 complete 周期：首次连接、普通拔插、物理断线、USB 重枚举、
 *   烧录挂起恢复、烧录复位/独立 reset 均只靠离线/时长无法算作深睡唤醒。
 * - `sleep-enter`（设备侧进入深睡日志）之后发生物理 `offline`，随后同设备重新上线（同端口或端口迁移）
 *   并在新在线段观测到 `wake-boot`（`rst:0x5 (...DEEPSLEEP_RESET...)` / `wakeup from deep sleep`）时：
 *   被闭合的睡眠周期计 1 次真实唤醒（`wakeups + 1`、`wakeupConfirmed:true`）；端口迁移只改变在线段位置，
 *   不吞掉该唤醒。
 * - 只有 sleep-enter 无 wake-boot、或只有 wake-boot 无 sleep-enter、或无任何设备侧证据：不增加 wakeups、
 *   周期不 complete，并在 `deepSleepReason` / `unverified[]` 列明原因。
 * - 周期 `complete:true` 需同时满足：有确认的真实深睡唤醒 + 完整启动日志（`boot:true`）+ 真实物理 offline
 *   + 无覆盖该周期的 `gap` / `ambiguous` + 非观测边界/复位边界。`physicalSleep` 仅是离线事件上的设备侧
 *   证据标注，不单独推导 complete。
 * - catalog 扫描失败 gap（`catalog-scan-failed`）按区间（`startSeq`/`seq` 或 open）覆盖其间闭合或进行的周期，
 *   即使 gap 在离线之后才闭合，被覆盖周期仍保持 incomplete/unverified。
 * - `session-closed` 是观测边界（`observationBoundary:true`、`reason:'session-closed'`），不算完整周期；
 *   `reset` 以 `reset-boundary` 收束前段并开启 `reset-restart` 段，不增加 wakeups。
 */
export function deriveTimelineCycles(events, extraGaps = []) {
  const sorted = Array.isArray(events)
    ? [...events].sort((left, right) => (left.seq ?? 0) - (right.seq ?? 0))
    : [];
  const items = [];
  let current = null;
  let awaitingWake = null; // { cycle }：已带 sleep-enter 证据闭合、等待下一在线段 wake-boot 的真实睡眠周期
  // 重连前窗口暂存的 wake-boot：持久化序列 [offline(epN), wake-boot(ep旧), online/migrated(epN+1), boot] 中，
  // 因行先于 online 落盘而排在紧邻重连前；仅紧邻该次重连（中间无其他 online/migrated/reset/offline/session-closed/
  // sleep-enter/gap/ambiguous 等边界）时补确认一次。offlineWakeWindow 记录「wake-boot 与前置 offline 之间尚无边界」。
  let pendingOfflineWake = null;
  let offlineWakeWindow = false;
  // 同在线段真实深睡唤醒：首次有效 wake 结束上一轮并立即开启新轮；同一次唤醒的
  // 后续 ROM/应用文本通过 WeakMap 归入上一轮作去重佐证，不重复计次。若新轮在时间线
  // 结束前没有任何新证据（仍是空壳），不作为额外周期输出。
  const wakeDuplicateTarget = new WeakMap();
  const wakeOpenedEmpty = new WeakSet();
  let wakeups = 0;

  const confirmWakeup = (target, event) => {
    if (target === null || target === undefined || target.wakeupConfirmed === true) return;
    target.wakeBootEvidenceRefs.push(...(event.evidenceRefs ?? []));
    target.evidenceRefs.push(...(event.evidenceRefs ?? []));
    target.wakeupConfirmed = true;
    target.pendingWake = false;
    target.wakeupAt = event.at;
    wakeups += 1;
    if (target.deepSleepReason === 'missing-wake-boot-evidence') target.deepSleepReason = null;
  };

  const touch = (cycle, seq) => {
    if (cycle === null || !Number.isInteger(seq)) return;
    cycle.seqEnd = cycle.seqEnd === null ? seq : Math.max(cycle.seqEnd, seq);
  };

  const markCycleEvidence = (cycle) => {
    if (cycle !== null && cycle !== undefined) wakeOpenedEmpty.delete(cycle);
  };

  const newCycle = (event, startKind) => ({
    index: items.length + 1,
    bootEpoch: event.bootEpoch ?? null,
    onlineAt: event.at,
    onlineSeq: event.seq ?? null,
    startKind,
    offlineAt: null,
    offlineSeq: null,
    boot: false,
    gap: false,
    ambiguous: false,
    gapReasons: [],
    bootEvidenceRefs: [],
    sleepEnterEvidenceRefs: [],
    wakeBootEvidenceRefs: [],
    evidenceRefs: [...(event.evidenceRefs ?? [])],
    sleepEnterObserved: false,
    wakeupConfirmed: false,
    wakeBootUnpaired: false,
    wakeupAt: null,
    closedBy: null,
    observationBoundary: false,
    resetBoundary: false,
    open: false,
    pendingWake: false,
    deepSleepReason: null,
    awaitingCycle: null,
    wakeConfirmedPrevious: false,
    seqStart: event.seq ?? null,
    seqEnd: event.seq ?? null,
    complete: false,
    reason: null,
  });

  const markAwaitingMissing = (cycle) => {
    if (cycle === null || cycle === undefined) return;
    if (cycle.pendingWake === true && cycle.wakeupConfirmed !== true) {
      cycle.pendingWake = false;
      cycle.deepSleepReason = 'missing-wake-boot-evidence';
    }
  };

  const pushCycle = (cycle) => {
    if (cycle === null) return;
    cycle.open = cycle.closedBy === 'open';
    cycle.evidenceRefs = dedupeRefs(cycle.evidenceRefs);
    cycle.bootEvidenceRefs = dedupeRefs(cycle.bootEvidenceRefs);
    cycle.sleepEnterEvidenceRefs = dedupeRefs(cycle.sleepEnterEvidenceRefs);
    cycle.wakeBootEvidenceRefs = dedupeRefs(cycle.wakeBootEvidenceRefs);
    items.push(cycle);
  };

  for (const event of sorted) {
    if (event.kind === 'online') {
      if (current !== null) {
        pendingOfflineWake = null;
        offlineWakeWindow = false;
        if (awaitingWake !== null) markAwaitingMissing(awaitingWake.cycle);
        if (!wakeOpenedEmpty.has(current)) {
          current.closedBy = 'still-online';
          pushCycle(current);
        }
        current = null;
      }
      const cycle = newCycle(event, 'online');
      const early = pendingOfflineWake;
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (awaitingWake !== null) cycle.awaitingCycle = awaitingWake.cycle;
      current = cycle;
      if (early !== null && current.awaitingCycle !== null) {
        confirmWakeup(current.awaitingCycle, early);
        current.wakeConfirmedPrevious = true;
        current.wakeBootEvidenceRefs.push(...(early.evidenceRefs ?? []));
        current.evidenceRefs.push(...(early.evidenceRefs ?? []));
        current.awaitingCycle = null;
        awaitingWake = null;
      }
      continue;
    }
    if (event.kind === 'migrated') {
      if (current !== null) {
        // 同段迁移延续（无真实离线）：只补证据，不切段不计唤醒；早到的 wake-boot 若发生在此刻也已归入本段。
        pendingOfflineWake = null;
        offlineWakeWindow = false;
        markCycleEvidence(current);
        current.evidenceRefs.push(...(event.evidenceRefs ?? []));
        touch(current, event.seq);
        continue;
      }
      const cycle = newCycle(event, 'migration');
      const early = pendingOfflineWake;
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (awaitingWake !== null) cycle.awaitingCycle = awaitingWake.cycle;
      current = cycle;
      if (early !== null && current.awaitingCycle !== null) {
        confirmWakeup(current.awaitingCycle, early);
        current.wakeConfirmedPrevious = true;
        current.wakeBootEvidenceRefs.push(...(early.evidenceRefs ?? []));
        current.evidenceRefs.push(...(early.evidenceRefs ?? []));
        current.awaitingCycle = null;
        awaitingWake = null;
      }
      continue;
    }
    if (event.kind === 'reset') {
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (current !== null) {
        if (awaitingWake !== null) markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
        if (!wakeOpenedEmpty.has(current)) {
          current.closedBy = 'reset-boundary';
          current.resetBoundary = true;
          current.evidenceRefs.push(...(event.evidenceRefs ?? []));
          touch(current, event.seq);
          pushCycle(current);
        }
        current = null;
      } else if (awaitingWake !== null) {
        markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
      }
      const cycle = newCycle(event, 'reset-restart');
      if (event.flashId !== undefined && event.flashId !== null) cycle.flashId = event.flashId;
      current = cycle;
      continue;
    }
    if (event.kind === 'sleep-enter') {
      // 新的设备侧入睡证据是显式边界：前一个等待唤醒的周期不能跨过它再被后续 wake-boot 确认，
      // 紧邻 offline 的 wake-boot 暂存窗口也在此关闭（离线后可持久化的旧序列同样不偷接）。
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (awaitingWake !== null) {
        markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
        if (current !== null) current.awaitingCycle = null;
      }
      if (current !== null) {
        markCycleEvidence(current);
        current.sleepEnterObserved = true;
        const refs = event.evidenceRefs ?? [];
        current.sleepEnterEvidenceRefs.push(...refs);
        current.evidenceRefs.push(...refs);
        touch(current, event.seq);
      }
      continue;
    }
    if (event.kind === 'wake-boot') {
      const refs = event.evidenceRefs ?? [];
      if (current === null) {
        // 仅当当前紧邻一次真实离线（离线后尚未插入任何重连/边界事件）时暂存，等紧随的 online/migrated 补确认；
        // 若与前置 offline 之间出现过 session-closed/sleep-enter/reset/offline/gap/ambiguous 等边界则丢弃不暂存。
        if (awaitingWake !== null && offlineWakeWindow === true) {
          if (pendingOfflineWake === null) pendingOfflineWake = event;
        } else {
          pendingOfflineWake = null;
        }
        continue;
      }
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (current.awaitingCycle !== null) {
        markCycleEvidence(current);
        current.evidenceRefs.push(...refs);
        touch(current, event.seq);
        confirmWakeup(current.awaitingCycle, event);
        current.wakeConfirmedPrevious = true;
        current.awaitingCycle = null;
        awaitingWake = null;
      } else if (current.sleepEnterObserved === true && current.wakeupConfirmed !== true) {
        // 真实设备（如经 UART 桥接）进入深睡后不一定产生 Host 可观测的 offline：
        // 同一在线段里睡眠声明之后的 DEEPSLEEP_RESET/wake 日志本身就是实际深睡 + 唤醒证据。
        // 仍要求声明在前、唤醒在后；单纯掉线或单纯声明不会走到这里。
        markCycleEvidence(current);
        current.evidenceRefs.push(...refs);
        touch(current, event.seq);
        confirmWakeup(current, event);
        current.wakeConfirmedPrevious = true;
        current.closedBy = 'wake-boot';
        current.pendingWake = false;
        const closed = current;
        pushCycle(closed);
        // 首次有效 wake 结束上一轮并立即开启新轮；同一次唤醒的后续文本由 WeakMap
        // 归入 closed 作为去重佐证，不会重复计次或污染新轮。
        const next = newCycle(event, 'wake-boot');
        next.wakeConfirmedPrevious = true;
        wakeDuplicateTarget.set(next, closed);
        wakeOpenedEmpty.add(next);
        current = next;
      } else if (current.wakeConfirmedPrevious !== true) {
        markCycleEvidence(current);
        current.evidenceRefs.push(...refs);
        touch(current, event.seq);
        current.wakeBootUnpaired = true;
        current.wakeBootEvidenceRefs.push(...refs);
      } else {
        // 同一唤醒段内的后续同因日志（如 rst:0x5 + boot: wakeup from deep sleep）是佐证，不重复计次。
        const target = wakeDuplicateTarget.get(current) ?? null;
        if (target !== null) {
          target.wakeBootEvidenceRefs = dedupeRefs([...target.wakeBootEvidenceRefs, ...refs]);
          target.evidenceRefs = dedupeRefs([...target.evidenceRefs, ...refs]);
          touch(target, event.seq);
        } else {
          markCycleEvidence(current);
          current.evidenceRefs.push(...refs);
          touch(current, event.seq);
          current.wakeBootEvidenceRefs.push(...refs);
        }
      }
      continue;
    }
    if (current === null) {
      // 离线后的普通证据行不算重连边界；但任何非 wake-boot 事件都关闭暂存窗口，不允许把前序 wake-boot 偷接到下一段。
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      if (event.kind === 'session-closed' && awaitingWake !== null) {
        // 观测边界同样收口等待唤醒的周期：session-closed 之后不得再为前周期确认唤醒或置 complete。
        markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
      }
      continue;
    }
    if (event.kind === 'boot') {
      markCycleEvidence(current);
      touch(current, event.seq);
      if (event.validity === 'unverified') {
        current.gap = true;
        current.gapReasons.push(event.reason ?? 'boot-log-unverified');
      } else {
        current.boot = true;
      }
      current.bootEvidenceRefs.push(...(event.evidenceRefs ?? []));
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
    } else if (event.kind === 'gap') {
      markCycleEvidence(current);
      current.gap = true;
      if (typeof event.reason === 'string') current.gapReasons.push(event.reason);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      touch(current, event.seq);
    } else if (event.kind === 'ambiguous') {
      markCycleEvidence(current);
      current.ambiguous = true;
      if (typeof event.reason === 'string') current.gapReasons.push(event.reason);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      touch(current, event.seq);
    } else if (event.kind === 'offline') {
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      markCycleEvidence(current);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      touch(current, event.seq);
      const nonPhysical = event.details?.nonPhysicalOffline === true
        || NON_WAKE_LOSS_CAUSES.has(typeof event.reason === 'string' ? event.reason : '');
      if (awaitingWake !== null) {
        markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
        current.awaitingCycle = null;
      }
      if (nonPhysical) {
        current.closedBy = 'non-physical-offline';
        current.offlineAt = null;
        current.offlineSeq = event.seq ?? null;
        pushCycle(current);
        current = null;
        continue;
      }
      current.closedBy = 'offline';
      current.offlineAt = event.at;
      current.offlineSeq = event.seq ?? null;
      if (current.sleepEnterObserved && current.wakeupConfirmed !== true) {
        current.pendingWake = true;
        awaitingWake = { cycle: current };
        offlineWakeWindow = true;
      } else if (current.wakeupConfirmed !== true) {
        current.deepSleepReason = current.wakeBootUnpaired ? 'missing-sleep-enter-evidence' : 'no-deep-sleep-evidence';
      }
      pushCycle(current);
      current = null;
    } else if (event.kind === 'session-closed') {
      pendingOfflineWake = null;
      offlineWakeWindow = false;
      markCycleEvidence(current);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      touch(current, event.seq);
      if (awaitingWake !== null) {
        markAwaitingMissing(awaitingWake.cycle);
        awaitingWake = null;
        current.awaitingCycle = null;
      }
      current.closedBy = 'session-closed';
      current.observationBoundary = true;
      pushCycle(current);
      current = null;
    } else {
      markCycleEvidence(current);
      current.evidenceRefs.push(...(event.evidenceRefs ?? []));
      touch(current, event.seq);
    }
  }
  if (current !== null) {
    if (current.awaitingCycle !== null) {
      markAwaitingMissing(current.awaitingCycle);
      current.awaitingCycle = null;
    }
    if (!wakeOpenedEmpty.has(current)) {
      if (current.closedBy === null) current.closedBy = 'open';
      pushCycle(current);
    }
    current = null;
  }
  if (awaitingWake !== null) {
    markAwaitingMissing(awaitingWake.cycle);
    awaitingWake = null;
  }

  // catalog 扫描失败 gap 的区间覆盖：gap 只由下一次成功扫描闭合（其事件即使在离线之后才写入），
  // 因此按区间（开始 seq / 闭合 seq 或 open）回放到在此期间闭合或进行的周期，覆盖周期保持 incomplete。
  const intervals = [];
  for (const event of sorted) {
    if (event.kind !== 'gap') continue;
    const reason = typeof event.reason === 'string' ? event.reason : 'gap';
    if (reason !== 'catalog-scan-failed') continue;
    const startSeq = Number.isInteger(event.details?.startSeq) ? event.details.startSeq : null;
    intervals.push({ startSeq, endSeq: event.seq ?? null, reason, open: false });
  }
  for (const gap of extraGaps) {
    const reason = typeof gap.reason === 'string' ? gap.reason : 'gap';
    const startSeq = Number.isInteger(gap.startSeq) ? gap.startSeq : null;
    intervals.push({ startSeq, endSeq: null, reason, open: true });
  }
  for (const item of items) {
    for (const interval of intervals) {
      let covered = false;
      if (interval.startSeq !== null) {
        const afterStart = item.seqEnd !== null && item.seqEnd > interval.startSeq;
        covered = interval.endSeq !== null
          ? afterStart && item.seqStart !== null && item.seqStart < interval.endSeq
          : afterStart;
      } else if (interval.endSeq !== null) {
        covered = item.seqStart !== null && item.seqStart < interval.endSeq;
      } else {
        covered = item.open === true || item === items[items.length - 1];
      }
      if (covered) {
        item.gap = true;
        if (!item.gapReasons.includes(interval.reason)) item.gapReasons.push(interval.reason);
      }
    }
  }

  for (const item of items) {
    if (item.wakeupConfirmed === true) {
      if (item.deepSleepReason === 'missing-wake-boot-evidence') item.deepSleepReason = null;
    } else if (item.sleepEnterObserved && item.closedBy !== 'open') {
      // 只有声明 + 实际闭合/离线/边界才算缺唤醒证据；仍在线的单纯声明还没有实际深睡可判缺证。
      item.deepSleepReason = 'missing-wake-boot-evidence';
    } else if (item.wakeBootUnpaired) {
      item.deepSleepReason = 'missing-sleep-enter-evidence';
    } else if (item.closedBy === 'offline' || item.closedBy === 'non-physical-offline'
      || item.closedBy === 'session-closed' || item.closedBy === 'reset-boundary') {
      item.deepSleepReason = 'no-deep-sleep-evidence';
    } else {
      item.deepSleepReason = null;
    }

    const offlineClosed = item.closedBy === 'offline' && item.offlineAt !== null;
    const sameSegmentWakeClosed = item.closedBy === 'wake-boot' && item.wakeupConfirmed === true;
    const deepSleepComplete = item.wakeupConfirmed === true
      && item.sleepEnterObserved === true
      && (offlineClosed || sameSegmentWakeClosed);
    item.complete = deepSleepComplete
      && item.boot === true
      && item.gap === false
      && item.ambiguous === false
      && item.observationBoundary !== true;

    if (item.complete) {
      item.reason = null;
      continue;
    }
    if (item.observationBoundary) {
      item.reason = 'session-closed';
    } else if (item.closedBy === 'reset-boundary') {
      item.reason = 'reset-boundary';
    } else if (item.closedBy === 'non-physical-offline') {
      item.reason = 'non-physical-offline';
    } else if (item.closedBy === 'open') {
      item.reason = null;
    } else if (item.closedBy === 'still-online') {
      item.reason = 'still-online';
    } else if (item.ambiguous) {
      item.reason = 'ambiguous';
    } else if (item.gap) {
      item.reason = item.gapReasons[0] ?? 'gap';
    } else if (item.boot !== true) {
      item.reason = 'boot-log-missing';
    } else if (item.deepSleepReason !== null) {
      item.reason = item.deepSleepReason;
    } else if (item.sleepEnterObserved && item.wakeupConfirmed !== true) {
      item.reason = 'missing-wake-boot-evidence';
    } else if (!item.sleepEnterObserved) {
      item.reason = item.wakeBootUnpaired ? 'missing-sleep-enter-evidence' : 'no-deep-sleep-evidence';
    } else {
      item.reason = 'incomplete';
    }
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
      ...(Number.isInteger(event.details?.startSeq) ? { startSeq: event.details.startSeq } : {}),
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
      ...(Number.isInteger(gap.startSeq) ? { startSeq: gap.startSeq } : {}),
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

function buildUnverified({ flashes, cycleItems, events, extraGaps, expectedFirmwareSha256 = null }) {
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
    const wrongElf = expectedFirmwareSha256 !== null
      && typeof firmware?.imageSha256 === 'string'
      && firmware.imageSha256.toLowerCase() !== expectedFirmwareSha256.toLowerCase();
    if (wrongElf) reasons.push('wrong-elf');
    if (reasons.length === 0) continue;
    out.push({
      kind: 'flash',
      flashId: record?.flashId ?? null,
      sessionId: record?.sessionId ?? null,
      outcome: record?.outcome ?? 'unknown',
      reasons,
      ...wrongElf ? { wrongElf: true, expectedSha256: expectedFirmwareSha256, actualSha256: firmware.imageSha256 } : {},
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
    if (item.boot !== true) {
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
    if (typeof item.deepSleepReason === 'string' && item.deepSleepReason !== '') {
      out.push({
        kind: 'deep-sleep',
        reason: item.deepSleepReason,
        verified: false,
        bootEpoch: item.bootEpoch,
        onlineAt: item.onlineAt,
        offlineAt: item.offlineAt,
        wakeupConfirmed: item.wakeupConfirmed === true,
        evidenceRefs: dedupeRefs([
          ...(item.sleepEnterEvidenceRefs ?? []),
          ...(item.wakeBootEvidenceRefs ?? []),
        ]),
      });
    }
  }
  return out;
}

function refsOfReport({ events = [], flashes = [], projectKey }) {
  const out = [];
  const seen = new Set();
  for (const ref of [
    ...events.flatMap((event) => event.evidenceRefs ?? []),
    ...flashes.flatMap((record) => normalizeRefs(record.evidenceRefs)),
  ]) {
    const normalized = normalizeEvidenceRef(ref);
    if (normalized === null) continue;
    const key = JSON.stringify([normalized.kind, normalized.archiveId, normalized.channelId,
      normalized.kind === 'log' ? normalized.offsetBytes : normalized.byteOffset, normalized.length]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return { refs: out, projectKey };
}

function buildEvidenceAnomalies({ flashes, events, nowMs, clockDriftThresholdMs }) {
  const anomalies = [];
  const anomaliesSeen = new Set();
  const push = (entry) => {
    const key = JSON.stringify([entry.kind, entry.at ?? null, entry.evidenceRefs ?? []]);
    if (anomaliesSeen.has(key)) return;
    anomaliesSeen.add(key);
    anomalies.push(entry);
  };
  // 时钟漂移：同一条证据链里后发生的事实事件 `at` 早于其引用的归档证据 `at`（超阈值）。
  for (const event of events) {
    const eventMs = atMsOf(event.at, null);
    if (eventMs === null) continue;
    for (const ref of event.evidenceRefs ?? []) {
      const refMs = normalizeEvidenceAt(ref.at);
      if (refMs === null) continue;
      const driftMs = refMs - eventMs;
      if (driftMs > clockDriftThresholdMs) {
        push({
          kind: 'clock-drift',
          reason: 'evidence-after-event',
          at: event.at,
          evidenceAt: ref.at,
          driftMs,
          seq: event.seq ?? null,
          verified: false,
          evidenceRefs: [ref],
        });
      }
    }
  }
  // 数据丢失：时间线 gap 事件、未闭合缺口或 raw lostBytes/lostChunks 非零。
  for (const event of events) {
    if (event.kind !== 'gap') continue;
    const lost = Number.isFinite(event.details?.lostLines)
      ? event.details.lostLines
      : (Number.isFinite(event.details?.count) ? event.details.count : null);
    push({
      kind: 'data-loss',
      reason: event.reason ?? 'gap',
      at: event.at,
      lostBytes: null,
      lostLines: lost,
      verified: false,
      evidenceRefs: event.evidenceRefs ?? [],
    });
  }
  for (const record of flashes) {
    if (record?.verification === 'failed' || (record?.executed === true && record?.outcome === 'failed')) {
      push({
        kind: 'flash-failure',
        reason: record?.outcome ?? 'flash-failed',
        flashId: record.flashId ?? null,
        at: record.finishedAt ?? record.startedAt ?? null,
        verified: false,
        evidenceRefs: normalizeRefs(record.evidenceRefs),
      });
    }
  }
  return anomalies;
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
  #archive;
  #clockDriftThresholdMs;
  #now;
  #deviceStates = new Map();
  #openGaps = new Map();
  #recentTx = new Map();
  #unsubscribe = [];

  constructor({ timeline, sessions = null, flashRecords = null, archive = null, clockDriftThresholdMs = 60_000, now = Date.now } = {}) {
    if (timeline === null || typeof timeline !== 'object' || typeof timeline.appendBestEffort !== 'function') {
      throw new TypeError('DeviceEvidenceService requires a timeline store');
    }
    this.#timeline = timeline;
    this.#sessions = sessions;
    this.#flashRecords = flashRecords;
    this.#archive = archive ?? (sessions !== null && typeof sessions === 'object' ? (sessions.logArchive ?? null) : null);
    this.#clockDriftThresholdMs = Number.isFinite(clockDriftThresholdMs) && clockDriftThresholdMs >= 0
      ? Math.trunc(clockDriftThresholdMs)
      : 60_000;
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
        sessionId: null,
        generation: null,
        bootEpoch: 0,
        bootRecordedForEpoch: null,
        nonPhysicalOffline: false,
        sleepEnterInSegment: false,
        pendingReset: null,
        preOnlineBoot: null,
      };
      this.#deviceStates.set(key, state);
    } else if (path !== null && state.path === null) {
      state.path = path;
    }
    return state;
  }

  /**
   * 入站事件的 generation 门（RFC §2.3.2）：以 Channel/会话的权威代次为准（可由
   * `sessions.channelGenerationOf` 查询；关闭事件在注册表移除后回退到已记录代次）。
   * - incoming < 当前：旧代次迟到事件，一律丢弃（不写投影/时间线/状态）；
   * - incoming > 当前：未来代次是协议错误，同样拒绝且不得推进当前代次；
   * - incoming == 当前：接受；`advance` 表示相对上次已记录代次前进（新窗口）。
   * - 新会话（sessionId 变化）只在 `resetSession` 允许重新建立代次基线。
   *
   * 返回 `{ accept, stale, future, protocolError, advance, resetSession? }`；
   * 缺 generation 的旧事件按当前代次放行。
   */
  #generationGate(detail, state, { resetSession = false } = {}) {
    if (!Number.isInteger(detail?.generation)) {
      return { accept: true, stale: false, future: false, protocolError: false, advance: false };
    }
    const authority = this.#authorityGenerationOf(detail.sessionId);
    const sessionChanged = state.sessionId !== null && detail.sessionId !== null
      && detail.sessionId !== state.sessionId;
    if (sessionChanged) {
      if (authority !== null && detail.generation !== authority) {
        return detail.generation < authority
          ? { accept: false, stale: true, future: false, protocolError: false, advance: false }
          : { accept: false, stale: false, future: true, protocolError: true, advance: false };
      }
      if (!resetSession) {
        // 新会话事件先于 opened 到达（open 窗口日志行）：由其自身 Channel 权威代次判定是否
        // 过期/未来；代次匹配时仅允许调用方按 preOnline 暂存，不得改写当前会话状态。
        return {
          accept: false, stale: false, future: false, protocolError: false, advance: false,
          sessionMismatch: true, authorityMatched: authority !== null,
        };
      }
      return { accept: true, stale: false, future: false, protocolError: false, advance: true, resetSession: true };
    }
    const current = authority !== null ? authority : state.generation;
    if (current === null) {
      return { accept: true, stale: false, future: false, protocolError: false, advance: true };
    }
    if (detail.generation < current) {
      return { accept: false, stale: true, future: false, protocolError: false, advance: false };
    }
    if (detail.generation > current) {
      return { accept: false, stale: false, future: true, protocolError: true, advance: false };
    }
    const advances = state.generation === null || detail.generation > state.generation;
    return { accept: true, stale: false, future: false, protocolError: false, advance: advances };
  }

  #authorityGenerationOf(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null;
    if (typeof this.#sessions?.channelGenerationOf !== 'function') return null;
    try {
      const generation = this.#sessions.channelGenerationOf(sessionId);
      return Number.isInteger(generation) && generation >= 0 ? generation : null;
    } catch {
      return null;
    }
  }

  #applyGenerationGate(state, detail, gate) {
    if (gate.advance && Number.isInteger(detail?.generation)) state.generation = detail.generation;
    if (gate.resetSession) {
      state.sessionId = detail.sessionId ?? state.sessionId;
      state.generation = Number.isInteger(detail?.generation) ? detail.generation : null;
    }
  }

  #append(projectKey, deviceId, event) {
    return this.#timeline.appendBestEffort(projectKey, deviceId, event);
  }

  #appendGapForOpen(open, untilIso, detail = null) {
    if (open === undefined || open === null) return;
    const refs = detail === null ? open.evidenceRefs : evidenceRefsOf(detail, { at: untilIso, source: 'serial' });
    const details = {
      ...(open.details !== null && typeof open.details === 'object' ? open.details : {}),
      ...(Number.isInteger(open.startSeq) ? { startSeq: open.startSeq } : {}),
    };
    this.#append(open.projectKey, open.deviceId, {
      kind: 'gap',
      at: open.at,
      until: untilIso,
      reason: open.reason,
      sessionId: open.sessionId ?? detail?.sessionId ?? null,
      port: open.port ?? detail?.path ?? null,
      validity: 'unverified',
      evidenceRefs: [...(open.evidenceRefs ?? []), ...refs],
      details: Object.keys(details).length > 0 ? details : undefined,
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
    const gate = this.#generationGate(detail, state, { resetSession: true });
    if (!gate.accept) return; // 旧代次迟到 online 不得改写当前投影
    const priorPath = normalizedPathOf(state.path);
    const nextPath = normalizedPathOf(detail.path);
    const priorPresence = state.presence;
    const previousGeneration = Number.isInteger(state.generation) ? state.generation : null;
    const generationAdvanced = Number.isInteger(previousGeneration)
      && Number.isInteger(detail.generation) && detail.generation > previousGeneration;
    // 烧录挂起后恢复会推进 generation，但仍是同一在线窗口（suspended → online），
    // 不得当成新会话/新 bootEpoch/新 online。只有真实重连或换会话才是新观测窗口。
    const generationIsReconnect = generationAdvanced && priorPresence !== 'suspended';
    // 新会话（sessionId 变化）或真实重连的新 generation 都是新的观测窗口：
    // 旧窗口的 boot 去重/复位状态不得延续。
    const sessionChanged = (state.sessionId !== null && detail.sessionId !== null
      && detail.sessionId !== state.sessionId) || generationIsReconnect;
    this.#applyGenerationGate(state, detail, gate);
    if (sessionChanged) {
      state.pendingReset = null;
      state.bootRecordedForEpoch = null;
      state.sleepEnterInSegment = false;
      state.nonPhysicalOffline = false;
    }
    // 同在线会话延续：已在线（或从烧录挂起恢复 online）且端口未变 → 不产生新 online/epoch。
    if (!sessionChanged && (priorPresence === 'online' || priorPresence === 'suspended') && priorPath === nextPath) {
      state.presence = 'online';
      return;
    }
    if (sessionChanged || (priorPresence !== 'online' && priorPresence !== 'suspended')
      || (priorPath !== null && nextPath !== null && priorPath !== nextPath)) {
      this.#clearRecentTx(detail.projectKey, detail.stableId);
    }
    const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    const inResetWindow = state.pendingReset !== null;
    if (priorPath !== null && nextPath !== null && priorPath !== nextPath) {
      // 端口迁移：作为同一设备时间线内的迁移/延续段；真实离线后的迁移开启新段（允许随后的 wake-boot
      // 在同一设备周期内闭合此前 sleep-enter + offline 的真实唤醒），不再吞掉跨端口唤醒。
      const reconnectAfterOffline = priorPresence === 'offline' || sessionChanged;
      if (reconnectAfterOffline && !inResetWindow) state.bootEpoch += 1;
      if (reconnectAfterOffline || inResetWindow) state.bootRecordedForEpoch = null;
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'migrated',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path,
        fromPort: state.path,
        toPort: detail.path,
        bootEpoch: state.bootEpoch,
        validity: 'observed',
        details: { wakeup: false, connection: reconnectAfterOffline ? 'reconnect' : 'continuation' },
        evidenceRefs: refs,
      });
      state.path = detail.path ?? state.path;
      state.sessionId = detail.sessionId ?? state.sessionId;
      state.presence = 'online';
      state.nonPhysicalOffline = false;
      state.sleepEnterInSegment = false;
      this.#flushPreOnline(detail, state);
      return;
    }
    const firstOnline = priorPresence !== 'online' && priorPresence !== 'suspended' && priorPresence !== 'offline';
    const reconnectAfterOffline = priorPresence === 'offline' || sessionChanged;
    const newConnection = firstOnline || reconnectAfterOffline
      || priorPresence === 'error' || priorPresence === 'ambiguous' || priorPresence === 'session-closed';
    if (newConnection && !inResetWindow) state.bootEpoch += 1;
    if (newConnection || inResetWindow) state.bootRecordedForEpoch = null;
    state.path = detail.path ?? state.path;
    state.sessionId = detail.sessionId ?? state.sessionId;
    state.presence = 'online';
    state.nonPhysicalOffline = false;
    state.sleepEnterInSegment = false;
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'online',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      bootEpoch: state.bootEpoch,
      validity: 'observed',
      // 在线事件只标记连接段；真实唤醒必须由设备侧 sleep-enter + offline + wake-boot 证据推导（derive）。
      details: { wakeup: false, connection: firstOnline ? 'initial' : 'reconnect' },
      evidenceRefs: refs,
    });
    this.#flushPreOnline(detail, state);
  }

  #flushPreOnline(detail, state) {
    const pre = state.preOnlineBoot;
    state.preOnlineBoot = null;
    // 只认同一会话、同一打开尝试在 open 期间捕获的证据行；上个失败打开/上一次重连或初开重试尝试
    // 遗留的缓存不得冒充本次 boot/证据。open 窗口行按 open 时的代次落盘，而会话在真正 connected
    // 时才推进到新代次，所以只需拒绝「比 online 更新」的未来缓存，允许 pre.generation <= online。
    if (pre === null || pre === undefined || pre.sessionId !== detail.sessionId) return;
    if (pre.generation !== null && detail.generation !== null && pre.generation > detail.generation) return;
    if (pre.attempt !== null && pre.attempt !== undefined
      && detail.attempt !== null && detail.attempt !== undefined && pre.attempt !== detail.attempt) return;
    const entries = Array.isArray(pre.entries) ? pre.entries : [];
    for (const entry of entries) {
      if (entry === null || entry === undefined || !Array.isArray(entry.refs) || entry.refs.length === 0) continue;
      if (entry.kind === 'wake-boot' && state.sleepEnterInSegment === true) {
        state.sleepEnterInSegment = false;
        state.bootEpoch += 1;
        state.bootRecordedForEpoch = null;
      }
      const epoch = state.bootEpoch;
      const base = {
        sessionId: pre.sessionId,
        port: entry.port ?? pre.port ?? state.path,
        bootEpoch: epoch,
        validity: 'observed',
      };
      if (entry.kind === 'boot') {
        if (state.bootRecordedForEpoch === epoch) continue;
        state.bootRecordedForEpoch = epoch;
        this.#append(detail.projectKey, detail.stableId, {
          ...base,
          kind: 'boot',
          at: entry.at,
          evidenceRefs: entry.refs,
        });
      } else if (entry.kind === 'sleep-enter') {
        state.sleepEnterInSegment = true;
        this.#append(detail.projectKey, detail.stableId, {
          ...base,
          kind: 'sleep-enter',
          at: entry.at,
          evidenceRefs: entry.refs,
        });
      } else if (entry.kind === 'wake-boot') {
        this.#append(detail.projectKey, detail.stableId, {
          ...base,
          kind: 'wake-boot',
          at: entry.at,
          evidenceRefs: entry.refs,
        });
      }
    }
  }

  #handleOffline(detail, atIso) {
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    // 新会话已上线后，旧会话迟到的 offline 不得把新会话的证据状态压回离线。
    if (state.sessionId !== null && detail.sessionId !== null && detail.sessionId !== state.sessionId) return;
    const gate = this.#generationGate(detail, state);
    if (!gate.accept) return; // 旧 generation 迟到的 offline 丢弃
    this.#applyGenerationGate(state, detail, gate);
    this.#clearRecentTx(detail.projectKey, detail.stableId);
    // 离开 offline 前的暂存只属于当前这一段；失败 open 或切到别的会话残留不得带入后续段。
    if (state.preOnlineBoot !== null && state.preOnlineBoot !== undefined
      && state.preOnlineBoot.sessionId !== detail.sessionId) {
      state.preOnlineBoot = null;
    }
    if (state.presence === 'offline' || state.presence === 'session-closed') return;
    if (detail.path !== null) state.path = detail.path;
    const nonPhysical = NON_WAKE_LOSS_CAUSES.has(detail.lossCause ?? '');
    // physicalSleep 只由设备侧深睡证据（本在线段观测到的 sleep-enter 日志）推导；普通拔插/断线/重枚举
    // 没有该证据时为 false，不能凭“离线/时长”冒充深睡。
    const sleepEvidence = state.sleepEnterInSegment === true && !nonPhysical;
    // 物理离线期间不闭合目录 gap（目录 gap 只由下一次成功扫描闭合）。
    state.presence = 'offline';
    state.nonPhysicalOffline = nonPhysical;
    state.sleepEnterInSegment = false;
    const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'offline',
      at: atIso,
      sessionId: detail.sessionId,
      port: state.path,
      reason: nonPhysical ? detail.lossCause : (typeof detail.reason === 'string' && detail.reason !== '' ? detail.reason : undefined),
      bootEpoch: state.bootEpoch,
      details: {
        physicalSleep: sleepEvidence,
        ...(nonPhysical ? { nonPhysicalOffline: true } : {}),
        ...(sleepEvidence ? { sleepEvidence: 'enter-deep-sleep-log' } : {}),
      },
      validity: 'observed',
      evidenceRefs: refs,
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
      const gate = this.#generationGate(detail, state);
      if (!gate.accept) return;
      this.#applyGenerationGate(state, detail, gate);
      this.#clearRecentTx(detail.projectKey, detail.stableId);
      state.presence = 'ambiguous';
      state.sleepEnterInSegment = false;
      state.preOnlineBoot = null;
      const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
      this.#append(detail.projectKey, detail.stableId, {
        kind: 'ambiguous',
        at: atIso,
        sessionId: detail.sessionId,
        port: detail.path ?? state.path,
        reason: detail.reason ?? 'identity-ambiguous',
        bootEpoch: state.bootEpoch,
        validity: 'ambiguous',
        evidenceRefs: refs,
      });
      return;
    }
    if (detail.presence === 'suspended') {
      // 烧录挂起只改变内部状态，不记 offline 事件、不闭合周期（同一次在线会话延续）。
      const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
      const gate = this.#generationGate(detail, state);
      if (!gate.accept) return;
      this.#applyGenerationGate(state, detail, gate);
      state.presence = 'suspended';
    }
  }

  #lineRef(detail, event, atIso) {
    return evidenceRefsOf(
      { ...detail, lineCursor: detail.lineCursor ?? event?.lineCursor ?? null },
      {
        at: atIso,
        source: typeof event?.source === 'string' && event.source !== '' ? event.source : 'serial',
        lineCursor: event?.lineCursor ?? undefined,
        offsetBytes: event?.offsetBytes ?? undefined,
        length: event?.lineLength ?? undefined,
        sha256: event?.lineSha256 ?? undefined,
        rawOffset: event?.rawOffset ?? undefined,
        rawLength: event?.rawLength ?? undefined,
        rawSha256: event?.rawSha256 ?? undefined,
      },
    );
  }

  #pruneRecentTx(list, now) {
    return list.filter((entry) => Number.isFinite(entry.at) && now - entry.at <= TX_ECHO_WINDOW_MS);
  }

  #noteTxLine(detail, line) {
    const text = normalizedLineText(line?.text);
    if (text === '') return;
    const key = deviceKeyOf(detail.projectKey, detail.stableId);
    const now = this.#now();
    const list = this.#pruneRecentTx(this.#recentTx.get(key) ?? [], now);
    list.push({
      text,
      sessionId: detail.sessionId ?? null,
      generation: Number.isInteger(detail.generation) ? detail.generation : null,
      at: now,
    });
    if (list.length > MAX_RECENT_TX) list.splice(0, list.length - MAX_RECENT_TX);
    this.#recentTx.set(key, list);
  }

  #clearRecentTx(projectKey, stableId) {
    this.#recentTx.delete(deviceKeyOf(projectKey, stableId));
  }

  /**
   * 匹配并**一次性消费**刚发出的 Host TX 回显：必须同一设备、同一会话、同一连接代次、
   * 短时间窗口内，并按队列顺序只消费最旧的一条匹配。会话/代次缺失或已过期都视为
   * 不可判定边界——保守地不消费也不过滤，避免误吞之后真正的设备 RX。
   */
  #consumeTxEcho(detail, line) {
    const text = normalizedLineText(line?.text);
    if (text === '') return false;
    const key = deviceKeyOf(detail.projectKey, detail.stableId);
    const list = this.#recentTx.get(key);
    if (!list || list.length === 0) return false;
    if (typeof detail.sessionId !== 'string' || detail.sessionId === '') return false;
    if (!Number.isInteger(detail.generation)) return false;
    const now = this.#now();
    const remaining = [];
    let consumed = false;
    for (const entry of list) {
      if (!Number.isFinite(entry.at) || now - entry.at > TX_ECHO_WINDOW_MS) continue;
      if (!consumed
        && entry.text === text
        && entry.sessionId === detail.sessionId
        && entry.generation === detail.generation) {
        consumed = true;
        continue;
      }
      remaining.push(entry);
    }
    if (remaining.length === 0) this.#recentTx.delete(key);
    else this.#recentTx.set(key, remaining);
    return consumed;
  }

  #onLine(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const line = event?.line;
    // TX 行只用于识别随后设备回显的同一文本，绝不自身作为 RX 证据。
    if (isTxLine(line)) {
      this.#noteTxLine(detail, line);
      return;
    }
    // Echo tagged by the session before the write callback settled is TX loopback,
    // never genuine device RX evidence; consume the matching TX entry once.
    if (line?.echo === true) {
      this.#consumeTxEcho(detail, line);
      return;
    }
    // 注意：普通日志行绝不闭合 catalog 枚举缺口（目录 gap 只由下一次成功扫描闭合）。
    const bootLine = isBootEvidenceLine(line);
    const sleepEnter = isSleepEnterEvidenceLine(line);
    const wakeBoot = isWakeBootEvidenceLine(line);
    if (!bootLine && !sleepEnter && !wakeBoot) return;
    if (this.#consumeTxEcho(detail, line)) return;
    const atIso = isoOf(this.#now());
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    const gate = this.#generationGate(detail, state);
    // 旧代次迟到日志行与未来代次协议错误都一律丢弃；不得进入当前 epoch 或暂存区。
    // 新会话 opened 之前的 open 窗口行可由其权威代次匹配后进入 preOnline 暂存。
    const stageNewSession = gate.sessionMismatch === true && gate.authorityMatched === true;
    if (!gate.accept && !stageNewSession) return;
    if (gate.accept) this.#applyGenerationGate(state, detail, gate);
    const refs = this.#lineRef(detail, event, atIso);
    // 复位窗口（hardReset 开始至 bootLog 结论返回）内的启动行先缓存首条启动证据行，
    // 由 recordBootLogGap/recordBootCaptureResult 按 bootLog 完整性一次性落 boot（validity 准确），
    // 同时保证顺序 reset → boot 且两者共享同一 bootEpoch。复位是主机发起的重启，不是深睡唤醒：
    // 窗口内的 sleep-enter/wake-boot 语句不单独记作深睡证据。
    if (state.pendingReset !== null) {
      if (bootLine && state.pendingReset.lineInfo === null && refs.length > 0) {
        const atMs = refs[0].at;
        state.pendingReset.lineInfo = {
          refs,
          at: atMs,
          sessionId: detail.sessionId ?? state.pendingReset.sessionId ?? null,
          port: detail.path ?? state.path,
        };
      }
      return;
    }
    if (state.presence === 'suspended') return; // 烧录挂起期间合成/迟到行不当成新证据。
    // offline / session-closed 也先暂存：重连或新会话打开窗口中 open()/setSignals() 到达的启动/深睡行若先于
    // online/migrated 帧到达，不直接落旧 epoch 的 wake-boot，而是等 online/migrated 落盘后在新 bootEpoch 下补记
    // （按 sessionId/generation/attempt 归属；新会话 open 窗口行归新会话，旧会话迟到行丢弃）。
    const sessionMismatch = state.sessionId !== null && detail.sessionId !== null
      && detail.sessionId !== state.sessionId;
    const preOnlineWindow = state.presence === null || state.presence === 'offline'
      || state.presence === 'session-closed';
    if (preOnlineWindow || sessionMismatch) {
      // 已关闭旧会话自身的迟到行不得进入任何暂存/新会话证据。
      if (state.presence === 'session-closed' && state.sessionId !== null
        && detail.sessionId === state.sessionId) return;
      // open 期间/离线/跨会话边界后行先于 online 事件到达：缓存本次会话首条启动/深睡证据行，
      // 待 online 落盘后按 seq 顺序在新 bootEpoch 下补写。
      // 失败打开的陈旧缓存会被新会话/新尝试的首条证据行替换，绝不冒充后来会话的 boot。
      const pre = state.preOnlineBoot;
      const sameSession = pre !== null && pre !== undefined && pre.sessionId === detail.sessionId;
      const preGeneration = sameSession ? pre.generation : null;
      const generationRegressed = sameSession
        && preGeneration !== null && detail.generation !== null && preGeneration > detail.generation;
      const attemptBoth = sameSession && pre.attempt !== null && pre.attempt !== undefined
        && detail.attempt !== null && detail.attempt !== undefined;
      if (attemptBoth && !generationRegressed && detail.attempt < pre.attempt) return; // 迟到的更早失败尝试行
      if (sameSession && generationRegressed) return; // 迟到旧代次行不得覆盖当前暂存
      const attemptDiffers = attemptBoth && detail.attempt !== pre.attempt;
      const makeEntry = (kind) => ({
        kind,
        refs,
        at: atIso,
        port: detail.path ?? state.path,
      });
      if (pre === undefined || pre === null || !sameSession || attemptDiffers) {
        const entries = [];
        if (bootLine) entries.push(makeEntry('boot'));
        if (sleepEnter) entries.push(makeEntry('sleep-enter'));
        if (wakeBoot) entries.push(makeEntry('wake-boot'));
        state.preOnlineBoot = {
          entries,
          sessionId: detail.sessionId,
          generation: detail.generation,
          attempt: detail.attempt,
          port: detail.path ?? state.path,
        };
      } else {
        if (pre.generation !== null && detail.generation !== null && detail.generation > pre.generation) {
          pre.generation = detail.generation;
        }
        if (bootLine) pre.entries.push(makeEntry('boot'));
        if (sleepEnter) pre.entries.push(makeEntry('sleep-enter'));
        if (wakeBoot) pre.entries.push(makeEntry('wake-boot'));
      }
      return;
    }
    // 同在线段真实深睡唤醒（声明与 DEEPSLEEP_RESET 在同一连接里到达）：唤醒日志是新的
    // 启动证据，开新 bootEpoch 并允许随后的启动行记录；不再把真实深睡结束后的离线当 physicalSleep。
    if (wakeBoot && state.presence === 'online' && state.sleepEnterInSegment === true) {
      state.sleepEnterInSegment = false;
      state.bootEpoch += 1;
      state.bootRecordedForEpoch = null;
    }
    const base = {
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
      bootEpoch: state.bootEpoch,
      validity: 'observed',
    };
    if (sleepEnter) {
      state.sleepEnterInSegment = true;
      this.#append(detail.projectKey, detail.stableId, {
        ...base,
        kind: 'sleep-enter',
        at: atIso,
        evidenceRefs: refs,
      });
    }
    if (bootLine && state.bootRecordedForEpoch !== state.bootEpoch) { // 同一 bootEpoch 只记一条完整 boot。
      state.bootRecordedForEpoch = state.bootEpoch;
      this.#append(detail.projectKey, detail.stableId, {
        ...base,
        kind: 'boot',
        at: atIso,
        evidenceRefs: refs,
      });
    }
    if (wakeBoot) {
      this.#append(detail.projectKey, detail.stableId, {
        ...base,
        kind: 'wake-boot',
        at: atIso,
        evidenceRefs: refs,
      });
    }
  }

  #onEnd(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const atIso = isoOf(detail.at ?? this.#now());
    const state = this.#stateFor(detail.projectKey, detail.stableId, detail.path);
    // 新会话已上线后，旧会话迟到的关闭不得把新会话标记为 session-closed。
    if (state.sessionId !== null && detail.sessionId !== null && detail.sessionId !== state.sessionId) return;
    // 同一会话（尤其 retry/重连）旧 generation 迟到的 close 不得标新代次为 session-closed。
    const gate = this.#generationGate(detail, state);
    if (!gate.accept) return;
    this.#applyGenerationGate(state, detail, gate);
    this.#clearRecentTx(detail.projectKey, detail.stableId);
    state.presence = 'session-closed';
    state.pendingReset = null;
    state.sleepEnterInSegment = false;
    state.preOnlineBoot = null;
    const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial' });
    this.#append(detail.projectKey, detail.stableId, {
      kind: 'session-closed',
      at: atIso,
      sessionId: detail.sessionId,
      port: detail.path ?? state.path,
      bootEpoch: state.bootEpoch,
      reason: 'session-closed',
      validity: 'observed',
      evidenceRefs: refs,
    });
  }

  #onGap(event) {
    const detail = detailOf(event);
    if (detail === null) return;
    const kind = typeof event?.kind === 'string' ? event.kind : '';
    const atIso = isoOf(event?.at ?? this.#now());
    const key = deviceKeyOf(detail.projectKey, detail.stableId);
    const state = this.#deviceStates.get(key);
    if (state !== undefined) {
      const gate = this.#generationGate(detail, state);
      if (!gate.accept) return; // 旧代次/未来代次 gap 不写当前历史
      this.#applyGenerationGate(state, detail, gate);
    }
    if (kind === 'catalog-gap-start') {
      if (this.#openGaps.has(key)) return;
      const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial' });
      const open = {
        projectKey: detail.projectKey,
        deviceId: detail.stableId,
        at: atIso,
        reason: event?.reason ?? 'catalog-scan-failed',
        sessionId: detail.sessionId,
        port: detail.path,
        evidenceRefs: refs,
        startSeq: null,
      };
      this.#openGaps.set(key, open);
      // 记录 gap 开始时的最新 seq：用于之后即使离线/迁移也不让覆盖周期被误判为 complete。
      if (typeof this.#timeline?.newestSeq === 'function') {
        try {
          Promise.resolve(this.#timeline.newestSeq()).then((seq) => {
            if (Number.isInteger(seq) && this.#openGaps.get(key) === open && open.startSeq === null) {
              open.startSeq = seq;
            }
          }, () => {});
        } catch {
          // 捕获 startSeq 失败时降级为保守区间覆盖，不影响 gap 记录。
        }
      }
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
      const refs = evidenceRefsOf(detail, { at: atIso, source: 'serial', lineCursor: detail.lineCursor ?? undefined });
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
        evidenceRefs: refs,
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
    const fallbackRefs = evidenceRefsOf(
      {
        sessionId: record.sessionId,
        projectKey,
        channelId: typeof record.sessionId === 'string' && record.sessionId !== ''
          ? defaultChannelIdOf(record.sessionId, 'serial')
          : null,
      },
      { at, source: 'flash' },
    );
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
      evidenceRefs: refs.length > 0 ? refs : fallbackRefs,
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
        at: pending.lineInfo.at,
        sessionId: pending.lineInfo.sessionId,
        port: pending.lineInfo.port ?? port ?? state.path,
        bootEpoch: state.bootEpoch,
        validity: 'observed',
        evidenceRefs: pending.lineInfo.refs,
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
    const refs = evidenceRefsOf({ sessionId, projectKey }, { at: atIso, source: 'reset' });
    const appended = await this.#append(projectKey, deviceId, {
      kind: 'reset',
      at: atIso,
      sessionId,
      port: state.path,
      flashId,
      validity: 'observed',
      evidenceRefs: refs,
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
    const refs = Array.isArray(pending?.lineInfo?.refs) && pending.lineInfo.refs.length > 0
      ? pending.lineInfo.refs
      : evidenceRefsOf({ sessionId: sessionIdValue, projectKey }, { at: atIso, source: 'reset' });
    const lineSessionId = pending?.lineInfo?.sessionId ?? sessionIdValue;
    const linePort = pending?.lineInfo?.port ?? portValue;

    if (!incomplete) {
      // 完整结论只在复位窗口确实捕获到启动证据行（pending.lineInfo）时才落 observed boot；
      // 没有行证据就不能凭 reset 结论伪造 boot，后续真实启动行仍由 #onLine 按当前 epoch 记录。
      if (state.bootRecordedForEpoch !== state.bootEpoch && pending?.lineInfo != null) {
        state.bootRecordedForEpoch = state.bootEpoch;
        bootEvent = await this.#append(projectKey, deviceId, {
          kind: 'boot',
          at: pending.lineInfo.at,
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
        at: pending?.lineInfo?.at ?? atIso,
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

    const gapRefs = evidenceRefsOf({ sessionId: sessionIdValue, projectKey }, { at: atIso, source: 'reset' });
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
      evidenceRefs: gapRefs,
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
      ...(Number.isInteger(open.startSeq) ? { startSeq: open.startSeq } : {}),
    }];
  }

  #buildDeviceReport({
    projectKey, deviceId, query, flashRecords, openGaps, nowMs, hasFilter,
    flashStoreTruncated = false, expectedFirmwareSha256 = null, evidenceCheck = null,
  }) {
    const events = query.events.slice(0, MAX_REPORT_EVENTS);
    const timelineFlashIds = new Set(events.filter((event) => event.kind === 'flash' && typeof event.flashId === 'string').map((event) => event.flashId));
    let flashes = flashRecords;
    if (hasFilter) {
      flashes = flashRecords.filter((record) => timelineFlashIds.has(record.flashId));
    }
    // flashesTruncated 按查询范围统计总数与返回数：存储层已按 200 截断（total/truncated）或去重后仍超上限都为 true。
    let flashesTruncated = flashStoreTruncated === true;
    if (Array.isArray(flashes) && flashes.length > 200) {
      flashesTruncated = true;
      flashes = flashes.slice(0, 200);
    }
    const cycles = deriveTimelineCycles(events, openGaps);
    const unverified = buildUnverified({
      flashes,
      cycleItems: cycles.items,
      events,
      extraGaps: openGaps,
      expectedFirmwareSha256,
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
      anomalies: [
        ...buildEvidenceAnomalies({
          flashes,
          events,
          nowMs,
          clockDriftThresholdMs: this.#clockDriftThresholdMs,
        }),
        ...(Array.isArray(evidenceCheck?.losses) ? evidenceCheck.losses : []),
      ],
      evidenceCheck: evidenceCheck?.status ?? 'not-requested',
      evidenceRefsTruncated: refsTruncated,
      flashesTruncated,
    };
  }

  /**
   * 只读跨周期报告。不调用 sessions/catalog/transport；只读时间线存储与 FlashRecordStore。
   * `deviceIds` 为空时取该项目所有已知设备；超过 8 台由动作层拒绝。
   */
  async report({
    projectKey, deviceIds = null, from = null, to = null, sinceSeq = null, now = null,
    verifyEvidence = false, expectedFirmwareSha256 = null,
  } = {}) {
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
      const flashTotal = Number.isInteger(listed?.total) && listed.total >= 0 ? listed.total : flashRecords.length;
      const flashStoreTruncated = listed?.truncated === true || flashTotal > flashRecords.length;
      const openGaps = this.#openGapsFor(projectKey, deviceId);
      const evidenceCheck = verifyEvidence === true
        ? await this.#verifyEvidenceReadOnly(refsOfReport({
          events: query.events,
          flashes: flashRecords,
          projectKey,
        }), projectKey)
        : null;
      reports.push(this.#buildDeviceReport({
        expectedFirmwareSha256,
        evidenceCheck,
        projectKey,
        deviceId,
        query,
        flashRecords,
        openGaps,
        nowMs,
        hasFilter,
        flashStoreTruncated,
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

  /**
   * 只读核验 evidenceRef：逐条调用归档 resolveEvidenceRef 核对 sha256/缺口，
   * 绝不写索引、不写时间线、不补游标。返回数据丢失与校验失败清单。
   */
  async #verifyEvidenceReadOnly({ refs, projectKey }, _projectKey) {
    if (this.#archive === null || typeof this.#archive.resolveEvidenceRef !== 'function') {
      return { status: 'unavailable', losses: [] };
    }
    const losses = [];
    for (const ref of refs.slice(0, 200)) {
      try {
        const resolved = await this.#archive.resolveEvidenceRef({ projectKey: ref.projectKey ?? projectKey, evidenceRef: ref });
        if (resolved?.digestVerified === false) {
          losses.push({ kind: 'checksum-mismatch', at: ref.at, verified: false, evidenceRefs: [ref] });
        }
        const lostBytes = Number.isFinite(resolved?.lostBytes) ? resolved.lostBytes : 0;
        const gaps = Array.isArray(resolved?.gaps) ? resolved.gaps : [];
        const lostLines = Number.isFinite(resolved?.lostLines) ? resolved.lostLines : 0;
        if (lostBytes > 0 || gaps.length > 0 || lostLines > 0) {
          losses.push({
            kind: 'data-loss',
            reason: 'archive-loss',
            lostBytes,
            lostLines,
            gaps,
            at: ref.at,
            verified: false,
            evidenceRefs: [ref],
          });
        }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'unknown';
        losses.push({
          kind: code === 'logs/evidence-gap' ? 'data-loss' : 'evidence-unresolvable',
          reason: code,
          ...error?.details?.gaps !== undefined ? { gaps: error.details.gaps } : {},
          at: ref.at,
          verified: false,
          evidenceRefs: [ref],
        });
      }
    }
    return { status: 'verified-read-only', losses };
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
    this.#recentTx.clear();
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
