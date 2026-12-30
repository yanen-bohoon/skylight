import { FLASH_LIVE_AUTH } from './actions.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
const nodeFsAdapter = { readFile, stat, writeFile, mkdir, readdir, unlink };
import path from 'node:path';
import os from 'node:os';
import {
  ERROR_CODE_FAMILIES,
  cancelledResult,
  failure,
  serviceErrorCode,
  sessionState,
  trustedExecutionScope,
} from './operation-result.js';
import { DEVICE_WAIT_CODES, DEVICE_WAIT_STATUS, deviceWaitStatus } from './device-wait.js';
import { DEFAULT_BAUD_RATE } from './serial-open-options.js';
import { parseEspLogLine } from './esp-log.js';
import { createFlashRecordStore } from './flash-records.js';
import {
  ESP32_FLASH_LIMITS,
  checkEsptoolArgvOrder,
  classifyFirmwareFormat,
  convertElfImage,
  isSupportedEsp32Chip,
  normalizeChipName,
  normalizeExplicitLayout,
  normalizeSourceElf,
  parseFlashCapacityBytes,
  parseOffsetValue,
  resolveBinProvenance,
  resolveElfTarget,
} from './firmware-image.js';
import { normalizeRequestedIdentity } from './port-catalog.js';
import { createChannelEvidenceRef } from './devsession-contract.js';
import { cancelOperationVerdict, recheckOperationAtLock } from './session-state.js';
import {
  FLASH_ACTION_VALUES,
  FLASH_FORMAT_VALUES,
  FLASH_PARAMETERS,
  FLASH_TOOL_DESCRIPTION,
} from './flash-parameters.js';

const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_RESET_TIMEOUT_MS = 15000;
const DEFAULT_RESUME_TIMEOUT_MS = 15000;
const BOOT_LOG_MAX_LINES = 200;
const BOOT_LOG_MAX_CHARS = 16 * 1024;
const RESET_HOLD_MS = 100;
const MAX_OUTPUT_BYTES = 8 * 1024;
const SUMMARY_OUTPUT_TAIL_CHARS = 512;
const SUMMARY_BOOT_LOG_LINES = 24;
const SUMMARY_BOOT_LOG_HEAD_LINES = 16;
/**
 * F3：外围流式累计与内层 `defaultProcessRunner` 同口径的 64 KiB 尾巴。
 *
 * 内层上限只能管住"默认 runner 自己留的串"；调用方注入的 runner 通过 `onStdout`
 * 每块回调时，外围再 `+=` 一样会随输出量增长。这里把外围也裁成同一个尾巴，
 * 完整输出只保留在调用方的实时消费里（`onStdout` 每块照常转发）。
 */
const STREAM_TAIL_CHARS = 64 * 1024;
/** 外围尾巴上限的导出只给测试断言"保存上限"；生产代码只用常量名。 */
export { STREAM_TAIL_CHARS };
/** 增量提取芯片字段时，单行缓冲的上限（超长无换行也不无界累积）。 */
const PROBE_LINE_MAX_CHARS = 8 * 1024;
const ACTION_VALUES = FLASH_ACTION_VALUES;
/** dryRun 统一成 plan 动作，所有入口共用同一条零副作用分派路径（阻断 1）。 */
const DRY_RUN_ACTION = 'plan';

/** 错误码族只从 operation-result.js 的单一表判断，不在调用点内联前缀。 */
const codeInFamily = (code, prefixes) => typeof code === 'string'
  && prefixes.some((prefix) => code.startsWith(prefix));

const TOOL_DESCRIPTION = FLASH_TOOL_DESCRIPTION;

/**
 * 字段级契约（§4.4 C：`serial.flash` 的参数"完整字段以 `PARAMETERS` 为唯一契约"）。
 *
 * 定义在 L0 `host/flash-parameters.js`；这里原样转出同一个对象引用，
 * 调用方与守卫测试读到的仍是同一份定义，MCP 面也从同一份取 schema。
 */
export const PARAMETERS = FLASH_PARAMETERS;

const DEVICE_LOST_PATTERNS = [
  /device\s+(?:has\s+)?(?:been\s+)?(?:disconnected|removed|lost|unplugged)/i,
  /failed to connect/i,
  /no serial data received/i,
  /could not open (?:the )?(?:serial )?port/i,
  /device lost/i,
  /timed out waiting for packet header/i,
  /invalid head of packet/i,
  /chip stopped responding/i,
  /serial exception/i,
  /device is not responding/i,
];

function isDeviceLostOutput(text) {
  if (typeof text !== 'string' || text.length === 0) return false;
  return DEVICE_LOST_PATTERNS.some((pattern) => pattern.test(text));
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {},
};

function invalidArguments(message) {
  return failure('flash/invalid-plan', message);
}

function normalizePortPath(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function normalizeOffset(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || !/^(?:0x)?[0-9a-f]+$/i.test(text)) return null;
  return text;
}

function normalizeChip(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 调用方给的稳定身份（pnpId / serialNumber / COM 路径）归一到 port-catalog 的同一判据。 */
const normalizeCallerIdentity = normalizeRequestedIdentity;

function normalizeSha(value, label) {
  if (typeof value !== 'string') return { ok: false, message: `${label} must be a string` };
  const text = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) return { ok: false, message: `${label} must be a 64-character hex SHA-256` };
  return { ok: true, value: text };
}

function parseArgs(args = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, result: invalidArguments('arguments must be an object') };
  }
  const forbidden = Object.keys(args).filter((key) => key === 'scope' || key === 'projectKey' || key === 'project' || key === 'agent');
  if (forbidden.length > 0) {
    return { ok: false, result: invalidArguments(`arguments must not carry scope fields: ${forbidden.join(', ')}`) };
  }
  if (args.sessionId !== undefined || args.stableId !== undefined) {
    return { ok: false, result: invalidArguments('sessionId/stableId are not accepted; pass explicit devSessionId') };
  }
  if (!ACTION_VALUES.includes(args.action)) {
    return { ok: false, result: invalidArguments(`action must be one of ${ACTION_VALUES.join(', ')}`) };
  }
  if (args.portPath !== undefined && typeof args.portPath !== 'string') {
    return { ok: false, result: invalidArguments('portPath must be a string') };
  }
  if (args.devSessionId !== undefined && typeof args.devSessionId !== 'string') {
    return { ok: false, result: invalidArguments('devSessionId must be a string') };
  }
  if (args.firmwarePath !== undefined && typeof args.firmwarePath !== 'string') {
    return { ok: false, result: invalidArguments('firmwarePath must be a string') };
  }
  if (args.offset !== undefined && typeof args.offset !== 'string') {
    return { ok: false, result: invalidArguments('offset must be a string') };
  }
  if (args.expectedChip !== undefined && typeof args.expectedChip !== 'string') {
    return { ok: false, result: invalidArguments('expectedChip must be a string') };
  }
  if (args.baudRate !== undefined && (!Number.isInteger(args.baudRate) || args.baudRate <= 0)) {
    return { ok: false, result: invalidArguments('baudRate must be a positive integer') };
  }
  if (args.verify !== undefined && typeof args.verify !== 'boolean') {
    return { ok: false, result: invalidArguments('verify must be a boolean') };
  }
  if (args.timeoutMs !== undefined && (!Number.isInteger(args.timeoutMs) || args.timeoutMs <= 0)) {
    return { ok: false, result: invalidArguments('timeoutMs must be a positive integer') };
  }
  if (args.waitForDeviceMs !== undefined && (!Number.isInteger(args.waitForDeviceMs) || args.waitForDeviceMs < 0)) {
    return { ok: false, result: invalidArguments('waitForDeviceMs must be a non-negative integer') };
  }
  if (args.format !== undefined && !FLASH_FORMAT_VALUES.includes(args.format)) {
    return { ok: false, result: invalidArguments(`format must be one of ${FLASH_FORMAT_VALUES.join(', ')}`) };
  }
  if (args.dryRun !== undefined && typeof args.dryRun !== 'boolean') {
    return { ok: false, result: invalidArguments('dryRun must be a boolean') };
  }
  if (args.summary !== undefined && typeof args.summary !== 'boolean') {
    return { ok: false, result: invalidArguments('summary must be a boolean') };
  }
  if (args.resetAfter !== undefined && args.resetAfter !== false && args.resetAfter !== 'hard') {
    return { ok: false, result: invalidArguments('resetAfter must be false or "hard"') };
  }
  if (args.bootLogMs !== undefined && (!Number.isInteger(args.bootLogMs) || args.bootLogMs < 0)) {
    return { ok: false, result: invalidArguments('bootLogMs must be a non-negative integer') };
  }
  if (args.resetTimeoutMs !== undefined && (!Number.isInteger(args.resetTimeoutMs) || args.resetTimeoutMs <= 0)) {
    return { ok: false, result: invalidArguments('resetTimeoutMs must be a positive integer') };
  }
  if (args.resumeTimeoutMs !== undefined && (!Number.isInteger(args.resumeTimeoutMs) || args.resumeTimeoutMs <= 0)) {
    return { ok: false, result: invalidArguments('resumeTimeoutMs must be a positive integer') };
  }
  let sha256 = null;
  if (args.sha256 !== undefined) {
    const parsed = normalizeSha(args.sha256, 'sha256');
    if (!parsed.ok) return { ok: false, result: invalidArguments(parsed.message) };
    sha256 = parsed.value;
  }
  let expectedSha256 = null;
  if (args.expectedSha256 !== undefined) {
    const parsed = normalizeSha(args.expectedSha256, 'expectedSha256');
    if (!parsed.ok) return { ok: false, result: invalidArguments(parsed.message) };
    expectedSha256 = parsed.value;
  }
  if (sha256 !== null && expectedSha256 !== null && sha256 !== expectedSha256) {
    return { ok: false, result: invalidArguments('sha256 and expectedSha256 must match when both are provided') };
  }
  const format = args.format ?? 'auto';
  const offsetProvided = args.offset !== undefined && args.offset !== null;
  let layout = null;
  if (args.layout !== undefined && args.layout !== null) {
    const parsedLayout = normalizeExplicitLayout(args.layout);
    if (!parsedLayout.ok) return { ok: false, result: invalidArguments(parsedLayout.message) };
    layout = parsedLayout.value;
  }
  let sourceElf = null;
  if (args.sourceElf !== undefined && args.sourceElf !== null) {
    const parsedSourceElf = normalizeSourceElf(args.sourceElf);
    if (!parsedSourceElf.ok) return { ok: false, result: invalidArguments(parsedSourceElf.message) };
    sourceElf = parsedSourceElf.value;
  }
  // ELF 凡传 offset 一律在参数校验阶段拒绝（包括等于应用分区 offset）；格式显式 elf 时无需读文件即可拒。
  if (format === 'elf' && offsetProvided) {
    return {
      ok: false,
      result: failure('flash/invalid-plan', 'offset must not be provided for ELF firmware; ELF writes only to the confirmed app partition'),
    };
  }
  if (format === 'elf' && sourceElf !== null) {
    return {
      ok: false,
      result: failure('flash/invalid-plan', 'sourceElf is only valid for BIN firmware; ELF firmware already provides source ELF provenance'),
    };
  }

  return {
    ok: true,
    value: {
      action: args.action,
      portPath: normalizePortPath(args.portPath),
      sessionId: typeof args.devSessionId === 'string' && args.devSessionId.trim() !== '' ? args.devSessionId.trim() : null,
      stableId: null,
      firmwarePath: normalizePortPath(args.firmwarePath),
      offset: normalizeOffset(args.offset),
      offsetProvided,
      format,
      dryRun: args.dryRun === true,
      sha256,
      expectedSha256,
      expectedChip: normalizeChip(args.expectedChip),
      baudRate: args.baudRate ?? DEFAULT_BAUD_RATE,
      verify: args.verify !== false,
      timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      waitForDeviceMs: args.waitForDeviceMs ?? 0,
      resetAfter: args.resetAfter === 'hard' ? 'hard' : false,
      bootLogMs: args.bootLogMs ?? 0,
      resetTimeoutMs: args.resetTimeoutMs ?? DEFAULT_RESET_TIMEOUT_MS,
      resumeTimeoutMs: args.resumeTimeoutMs ?? DEFAULT_RESUME_TIMEOUT_MS,
      layout,
      sourceElf,
      summary: args.summary === true,
    },
  };
}

/**
 * Fail fast when a serial session is offline or ambiguous. An intermittent
 * session may be awaited for `waitForDeviceMs`; after a successful wait the
 * returned identity and port are re-resolved from the one authoritative session.
 *
 * 判定（什么状态算不在线/歧义）与码都在 `device-wait.js`；这里只决定等多久和
 * 烧录这一侧的文案。
 *
 * @returns {Promise<{ok: boolean, result?: object, session?: object, identity?: object, port?: string}>}
 */
async function ensureDeviceOnline({ session, info, identity, waitForDeviceMs, signal, service, scope, operationId = undefined }) {
  if (session === null || session === undefined) return { ok: true };
  const state = sessionState(session) ?? (typeof info?.state === 'string' ? info.state : null);
  const status = deviceWaitStatus(state);
  if (status === DEVICE_WAIT_STATUS.ambiguous) {
    return {
      ok: false,
      result: failure(DEVICE_WAIT_CODES.ambiguous, '多个串口匹配该设备，请人工选择端口后再烧录', { state }),
    };
  }
  // 只有「离线但等得回来」才需要等：烧录窗口自己挂起物理通道（suspended），
  // 未知状态也照旧直接继续，否则烧录会在自己的窗口里等自己。
  if (status !== DEVICE_WAIT_STATUS.offline) return { ok: true };

  if (signal?.aborted === true) {
    return { ok: false, result: notExecutedCancelled(operationId) };
  }
  if (!Number.isInteger(waitForDeviceMs) || waitForDeviceMs <= 0) {
    return { ok: false, result: failure(DEVICE_WAIT_CODES.offline, '设备离线，等待唤醒后才能烧录', { state }) };
  }
  if (typeof session.waitForOnline !== 'function') {
    return { ok: false, result: failure(DEVICE_WAIT_CODES.timeout, '当前会话不支持等待设备上线', { state }) };
  }

  let waited;
  try {
    waited = await session.waitForOnline({ timeoutMs: waitForDeviceMs, signal });
  } catch (error) {
    if (signal?.aborted === true || error?.code === 'session/aborted') {
      return { ok: false, result: notExecutedCancelled(operationId) };
    }
    const code = serviceErrorCode(error, DEVICE_WAIT_CODES.offline, ERROR_CODE_FAMILIES.device);
    return { ok: false, result: failure(code, error instanceof Error ? error.message : String(error), { state: sessionState(session) }) };
  }
  if (waited?.online !== true) {
    const timedOutState = waited?.state ?? sessionState(session);
    return {
      ok: false,
      result: failure(
        timedOutState === 'ambiguous' ? DEVICE_WAIT_CODES.ambiguous : DEVICE_WAIT_CODES.timeout,
        timedOutState === 'ambiguous'
          ? '等待期间设备身份出现冲突，已中止烧录'
          : `设备在 ${waitForDeviceMs}ms 内未上线`,
        { state: timedOutState },
      ),
    };
  }
  if (signal?.aborted === true) {
    return { ok: false, result: notExecutedCancelled(operationId) };
  }
  // 等待期间可能换设备/关闭/重排端口：重新解析同一唯一可信身份，绝不带旧端口继续。
  const recheck = resolveTarget({ args: { sessionId: identity.id }, service, scope });
  if (!recheck.ok) return recheck;
  const currentState = recheck.identity.state ?? sessionState(recheck.session);
  const strongIdentity = typeof identity.stableId === 'string' && identity.stableId.length > 0;
  const pathChanged = identity.path !== null && identity.path !== undefined
    && recheck.port?.toUpperCase() !== identity.path?.toUpperCase();
  if (recheck.identity.id !== identity.id
    || recheck.identity.stableId !== identity.stableId
    || (currentState !== null && currentState !== 'connected')
    || (pathChanged && !strongIdentity)) {
    return {
      ok: false,
      result: failure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止烧录', { state: currentState }),
    };
  }
  return { ok: true, session: recheck.session, identity: recheck.identity, port: recheck.port };
}

/**
 * 唯一可信目标解析（P0-1 / P0-2）：只从 `exec.scope` 取作用域，按显式 `devSessionId`
 * 或该作用域内唯一活动会话锁定目标；`portPath`、`stableId`、`generation` 必须与
 * 这一个会话同时吻合。任何歧义、跨项目、端口不符或身份变化都在启动任何进程前拒绝。
 *
 * @returns {{ ok: true, session: object, identity: object, port: string }
 *   | { ok: false, result: object }}
 */
function resolveTarget({ args = {}, service, scope }) {
  const requestedPort = normalizePortPath(args.portPath);
  const requestedId = typeof args.sessionId === 'string' && args.sessionId.trim() !== ''
    ? args.sessionId.trim()
    : null;
  if (typeof service?.findSerialSession !== 'function') {
    return { ok: false, result: failure('session/not-found', '请先在 Serial Log 面板连接设备') };
  }
  let session;
  try {
    // 只按显式 devSessionId 查找：scope 内"最新会话"会在换设备/并发打开时漂移，
    // 必须在调用方解析出唯一目标后显式传入（P0-1 / P0-2）。
    if (requestedId === null) {
      return {
        ok: false,
        result: failure('flash/session-required', '烧录必须先解析并显式传入 devSessionId，禁止使用默认最新会话'),
      };
    }
    session = service.findSerialSession({ sessionId: requestedId, scope });
  } catch (error) {
    return {
      ok: false,
      result: failure(error?.code === DEVICE_WAIT_CODES.ambiguous ? DEVICE_WAIT_CODES.ambiguous : 'session/not-found',
        error instanceof Error ? error.message : String(error)),
    };
  }
  if (session === null || session === undefined) {
    return { ok: false, result: failure('session/not-found', `当前项目内没有会话 ${requestedId}`) };
  }
  // 显式 devSessionId 与活动会话不一致时拒绝（跨项目/歧义目标）。
  const info = typeof session.getInfo === 'function' ? session.getInfo() : null;
  if (info?.id !== undefined && info?.id !== requestedId) {
    return { ok: false, result: failure('session/not-found', `当前项目内没有会话 ${requestedId}`) };
  }
  const identity = typeof session.getIdentity === 'function'
    ? session.getIdentity()
    : { id: info?.id ?? requestedId, path: normalizePortPath(info?.path), stableId: info?.stableId ?? null,
        generation: typeof session.getGeneration === 'function' ? session.getGeneration() : null,
        state: typeof session.getState === 'function' ? session.getState() : null };
  const port = normalizePortPath(identity.path ?? info?.path);
  if (requestedId !== identity.id) {
    return { ok: false, result: failure('session/not-found', `当前项目内没有会话 ${requestedId}`) };
  }
  // 目标身份只来自这个显式 devSessionId 解析出的唯一会话。
  if (requestedPort !== null && port !== null && requestedPort.toUpperCase() !== port.toUpperCase()) {
    return {
      ok: false,
      result: failure(
        'flash/port-mismatch',
        `Requested port ${requestedPort} does not match session ${identity.id} on ${port}`,
        { sessionId: identity.id, path: port, requestedPort },
      ),
    };
  }
  return { ok: true, session, identity, port };
}

/** 操作绑定：targetDeviceId/channelId/generation 必须来自真实注册表，拒绝缺省占位。 */
function operationBindingOf(service, sessionId, scope) {
  if (typeof service?.operationBindingOf !== 'function') return null;
  try {
    const binding = service.operationBindingOf(sessionId, { scope });
    if (binding === null || typeof binding !== 'object') return null;
    if (typeof binding.targetDeviceId !== 'string' || binding.targetDeviceId === '') return null;
    if (typeof binding.channelId !== 'string' || binding.channelId === '') return null;
    if (!Number.isInteger(binding.generation)) return null;
    return {
      targetDeviceId: binding.targetDeviceId,
      channelId: binding.channelId,
      generation: binding.generation,
    };
  } catch {
    return null;
  }
}

/**
 * DOT-002：从可信会话登记捕获本次操作的固定目标基线（项目、会话、通道/设备绑定、代次、
 * 稳定身份与端点），后续每次驱动前都据此与实时绑定做完整比对，绝不沿用旧绑定。
 */
function resolveHardwareTarget({ service, scope, session, identity, port, baseline = null, expectedGeneration = null, expectedState = null }) {
  const sessionId = typeof baseline?.sessionId === 'string'
    ? baseline.sessionId
    : (typeof identity?.id === 'string' ? identity.id : null);
  if (sessionId === null || sessionId === '') return { ok: false, reason: 'target-unknown' };
  const binding = operationBindingOf(service, sessionId, scope);
  if (binding === null) return { ok: false, reason: 'binding-mismatch' };
  const live = session !== null && typeof session?.getIdentity === 'function' ? session.getIdentity() : identity;
  if (live === null || typeof live !== 'object') return { ok: false, reason: 'identity-unknown' };
  const stableId = typeof live.stableId === 'string' && live.stableId !== '' ? live.stableId : null;
  const endpoint = normalizePortPath(live.path ?? port);
  // 优先使用 getIdentity() 的同一份实时状态，避免调用方覆盖 getState 造成状态视图不一致；
  // 两者在生产 SerialSession 上来自同一 #state。
  const state = typeof live.state === 'string' ? live.state : (typeof session?.getState === 'function' ? session.getState() : null);
  if (stableId === null || endpoint === null) return { ok: false, reason: 'identity-unknown' };
  if (state === 'closed' || state === 'disconnected' || state === 'waiting-device' || state === 'ambiguous' || state === 'error') {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (expectedState !== null && state !== expectedState) return { ok: false, reason: 'binding-mismatch' };
  if (expectedGeneration !== null && (binding.generation !== expectedGeneration
    || (Number.isInteger(live.generation) && live.generation !== expectedGeneration))) {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (Number.isInteger(live.generation) && live.generation !== binding.generation) {
    return { ok: false, reason: 'binding-mismatch' };
  }
  if (baseline !== null) {
    if (sessionId !== baseline.sessionId
      || binding.targetDeviceId !== baseline.targetDeviceId
      || binding.channelId !== baseline.channelId
      || stableId !== baseline.stableId
      || endpoint.toUpperCase() !== String(baseline.endpoint ?? '').toUpperCase()
      || (baseline.session !== undefined && session !== baseline.session)) {
      return { ok: false, reason: 'binding-mismatch' };
    }
  }
  return {
    ok: true,
    expected: {
      projectKey: scope.projectKey,
      sessionId,
      targetDeviceId: binding.targetDeviceId,
      channelId: binding.channelId,
      generation: binding.generation,
      stableId,
      endpoint,
      state,
      session,
    },
  };
}

/** 构造每次驱动前传给 Host beforeHardware 的请求级核验载荷；目标不明/缺回调时 fail-closed。 */
function hardwareCheckOf({ action, impacts, contextAction = null, resolve }) {
  return () => {
    const resolved = typeof resolve === 'function' ? resolve() : resolve;
    if (resolved?.ok !== true) return { deniedReason: resolved?.reason ?? 'target-unknown' };
    return {
      action,
      impacts,
      contextAction,
      deviceId: resolved.expected.targetDeviceId,
      sessionId: resolved.expected.sessionId,
      expected: resolved.expected,
      ...resolved.checkImage === undefined ? {} : { checkImage: resolved.checkImage },
    };
  };
}

function targetUnavailableFailure(reason = 'identity-unknown', message = '设备身份不确定，禁止烧录/擦除') {
  if (reason === 'binding-mismatch' || reason === 'identity-mismatch' || reason === 'endpoint-mismatch') {
    return lockVerdictFailure({ code: 'stale_session', reason });
  }
  return notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, message, { reason });
}

const LOCAL_PHYSICAL_LOCKS = new Map();

async function withTargetPhysicalLock(service, sessionId, fn) {
  if (typeof service?.withPhysicalTargetLock === 'function') {
    return service.withPhysicalTargetLock(`session:${sessionId}`, fn);
  }
  while (LOCAL_PHYSICAL_LOCKS.has(sessionId)) await LOCAL_PHYSICAL_LOCKS.get(sessionId);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  LOCAL_PHYSICAL_LOCKS.set(sessionId, gate);
  try {
    return await fn();
  } finally {
    LOCAL_PHYSICAL_LOCKS.delete(sessionId);
    release();
  }
}

function stageOfAction(action, fallback = 'write') {
  if (action === 'reset') return 'reset';
  if (action === 'probe') return 'probe';
  if (action === 'erase') return 'erase';
  return fallback;
}

/** 把已授权且核验过的固件字节写成独占临时文件；返回路径与清理函数。 */
async function materializeVerifiedImage({ fileSystem, buffer, sha256, size }) {
  const tempPath = path.join(os.tmpdir(), `skylight-flash-${process.pid}-${Date.now()}-${randomUUID()}.bin`);
  await writeFile(tempPath, buffer, { flag: 'wx', mode: 0o600 });
  return {
    path: tempPath,
    sha256,
    size,
    cleanup: async () => { try { await unlink(tempPath); } catch { /* best effort */ } },
  };
}

function makeImageSourceCheck({ fileSystem, sourcePath, expectedSha256, expectedSize, materialized }) {
  return async () => {
    const source = await readFirmware(fileSystem, sourcePath);
    if (!source.ok || source.value.sha256 !== expectedSha256 || source.value.size !== expectedSize) {
      return { ok: false, reason: 'firmware-mismatch' };
    }
    if (materialized !== null) {
      const snap = await readFirmware(nodeFsAdapter, materialized.path);
      if (!snap.ok || snap.value.sha256 !== expectedSha256 || snap.value.size !== expectedSize) {
        return { ok: false, reason: 'firmware-mismatch' };
      }
    }
    return { ok: true };
  };
}

/** 计划摘要：把动作、目标、固件与执行参数规范化后取 SHA-256；缺任一计划字段不可放行。 */
function planDigestOf({ action, plan = null, execPlan = null, args = null, port = null } = {}) {
  const source = plan !== null && typeof plan === 'object' ? plan : {};
  const exec = execPlan !== null && typeof execPlan === 'object' ? execPlan : {};
  const input = args !== null && typeof args === 'object' ? args : {};
  const payload = {
    action: typeof action === 'string' ? action : String(input.action ?? ''),
    port: String(port ?? source.port ?? input.portPath ?? '').toUpperCase(),
    chip: exec.chip ?? source.chip ?? input.expectedChip ?? null,
    baudRate: exec.baudRate ?? source.baudRate ?? input.baudRate ?? null,
    offset: exec.offset ?? source.offset ?? input.offset ?? null,
    verify: exec.verify ?? source.verify ?? input.verify ?? null,
    format: exec.format ?? source.format ?? source.firmware?.format ?? 'bin',
    firmwareSha256: source.sha256 ?? source.imageSha256 ?? source.firmware?.sha256 ?? source.fingerprint?.imageSha256 ?? null,
    firmwareSize: source.size ?? source.imageSize ?? source.firmware?.size ?? null,
    firmwarePath: source.firmwarePath ?? source.firmware?.path ?? null,
    sourceElfSha256: source.sourceElfSha256 ?? source.fingerprint?.sourceElfSha256 ?? null,
    sourceElfSize: source.sourceElfSize ?? source.fingerprint?.sourceElfSize ?? null,
    sourceElfProvenance: source.sourceElfProvenance ?? source.fingerprint?.sourceElfProvenance ?? null,
    declaredSourceElf: source.declaredSourceElf ?? source.fingerprint?.declaredSourceElf ?? null,
    partition: source.partition ?? source.fingerprint?.partition ?? null,
    mapping: source.mapping ?? source.fingerprint?.mapping ?? null,
    generator: source.generator ?? source.fingerprint?.generator ?? null,
    writeFile: exec.writeFile ?? null,
    imagePath: exec.imagePath ?? null,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function executedPhaseOf(phase) {
  return phase === 'executing' || phase === 'observing' || phase === 'releasing';
}

function lockVerdictFailure(verdict, { executed = false, exitCode = null, verification = 'unknown' } = {}) {
  // phase 处于执行/观察/释放（或调用方明确 executed:true）时，任何失配都只能报
  // outcome_unknown：硬件是否已经动作未知，绝不改写成未执行或成功，也不自动重放。
  const executedNow = executed === true || verdict?.code === 'outcome_unknown';
  const code = executedNow ? 'outcome_unknown' : (verdict?.code ?? 'stale_session');
  const details = {
    reason: verdict?.reason ?? 'lock-recheck-failed',
    retryable: false,
    autoRetry: false,
    ...(typeof verdict?.next === 'string' ? { next: verdict.next } : {}),
  };
  if (executedNow) {
    return {
      ...failure(code, '锁内重验失败：目标/通道/代次/计划摘要已变化，结果不可自动重放', {
        details,
        executed: true,
        exitCode,
        verification,
        outcome: 'unknown',
        retry: { auto: false },
      }),
    };
  }
  return notExecutedFailure(code, '锁内重验失败：目标/通道/代次/计划摘要已变化，已中止且不自动重试', details);
}

function lockCheckAgainst(service, {
  sessionId,
  scope,
  planned,
  currentPlanDigest = undefined,
  phase = 'preflight',
  executed = undefined,
}) {
  const executedNow = executed === true || executedPhaseOf(phase);
  const currentBinding = operationBindingOf(service, sessionId, scope);
  if (currentBinding === null) {
    return {
      ok: false,
      result: lockVerdictFailure({
        code: 'stale_session',
        reason: executedNow ? 'post-start-missing-binding' : 'missing-binding',
        next: executedNow
          ? 'read evidence/device state; do not auto-replay'
          : 're-plan with the current targetDeviceId, channelId and generation',
      }, { executed: executedNow }),
    };
  }
  // 当前计划摘要必须由锁前时刻的计划重新推导，不能拿 planned 自带摘要自比。
  let digest = undefined;
  try {
    if (typeof currentPlanDigest === 'function') digest = currentPlanDigest();
    else if (typeof currentPlanDigest === 'string') digest = currentPlanDigest;
    else digest = planned?.planDigest;
  } catch {
    digest = undefined;
  }
  const current = {
    ...currentBinding,
    planDigest: digest,
  };
  const verdict = recheckOperationAtLock({ planned, current, phase });
  if (!verdict.ok) {
    return { ok: false, verdict, result: lockVerdictFailure(verdict, { executed: executedNow }) };
  }
  return { ok: true, verdict };
}

/**
 * 解析目标：只接受显式 devSessionId 对应的同项目唯一会话。
 * 不提供 stableId+portPath 选会话或离线预备路径，也绝不隐式读取默认/最新会话。
 */
async function resolveOrPrepareTarget({ args, service, scope }) {
  const hasSessionId = typeof args.sessionId === 'string' && args.sessionId !== '';
  if (!hasSessionId) {
    return {
      ok: false,
      result: failure('flash/session-required', '烧录必须先解析并显式传入 devSessionId'),
    };
  }
  return resolveTarget({ args, service, scope });
}

/** 异步准备完成后重核同一目标：id/stableId/generation/端口/状态与操作绑定均不得变化。 */
function recheckSameTarget({
  target, service, scope, planned = null, currentPlanDigest = undefined, phase = 'preflight',
}) {
  const live = resolveTarget({
    args: { sessionId: target.identity.id, portPath: target.port },
    service,
    scope,
  });
  if (!live.ok) return live;
  const before = target.identity;
  const after = live.identity;
  const portChanged = target.port !== null && live.port !== null
    && live.port.toUpperCase() !== target.port.toUpperCase();
  if (after.id !== before.id
    || after.stableId !== before.stableId
    || after.generation !== before.generation
    || portChanged
    || after.state === 'closed'
    || after.state === 'disconnected') {
    return {
      ok: false,
      result: failure(DEVICE_WAIT_CODES.ambiguous, '准备期间设备身份或端口发生变化，已中止烧录'),
    };
  }
  if (planned !== null && typeof planned === 'object') {
    const lock = lockCheckAgainst(service, {
      sessionId: before.id, scope, planned, currentPlanDigest, phase,
    });
    if (!lock.ok) return lock;
  }
  return live;
}

/** 复位/等待类动作的严格目录复核（若服务提供该入口）。 */
async function strictTargetCheck({ service, sessionId, scope }) {
  if (typeof service?.verifySerialTarget !== 'function') return { ok: true, reason: null };
  try {
    const checked = await service.verifySerialTarget({ sessionId, scope, strict: true });
    if (checked?.ok === true) return { ok: true, reason: null };
    return { ok: false, reason: checked?.reason ?? 'unverified' };
  } catch (error) {
    return {
      ok: false,
      reason: error?.code === DEVICE_WAIT_CODES.ambiguous ? 'ambiguous' : 'scan-failed',
    };
  }
}

function targetCheckFailure(reason) {
  switch (reason) {
    case 'ambiguous':
    case 'identity-changed':
      return failure(DEVICE_WAIT_CODES.ambiguous, '设备身份或端口存在冲突，已中止');
    case 'scan-failed':
      return failure('device/unverified', '端口枚举暂时失败，设备身份暂不可验证，已中止');
    case 'offline':
      return failure(DEVICE_WAIT_CODES.offline, '设备离线，已中止');
    case 'weak':
    case 'unverified':
      return failure('device/unverified', '设备身份无法确认，已中止');
    case 'session-changed':
      return failure('session/not-found', '会话在等待期间已变更或关闭');
    default:
      return failure('device/unverified', '设备状态无法确认，已中止');
  }
}

/** 每次外部调用（esptool / 窗口恢复）前重新校验唯一可信身份与路径。 */
async function identityStillMatches(session, identity, flash) {
  const checked = await flash?.identity?.();
  if (checked === null && typeof flash?.identity === 'function') return false;
  const current = checked ?? null;
  const live = typeof session?.getIdentity === 'function' ? session.getIdentity() : null;
  const same = (candidate) => candidate !== null
    && candidate.id === identity.id
    && candidate.path?.toUpperCase() === identity.path?.toUpperCase()
    && candidate.stableId === identity.stableId
    && candidate.state !== 'closed'
    && candidate.state !== 'disconnected'
    // 挂起窗口自身会让 generation +1（取消在飞恢复任务），窗口内的基准是挂起后代次；
    // 只要窗口内代次未再变化，仍是同一物理连接。
    && (typeof flash?.generation === 'number'
      ? candidate.generation === flash.generation
      : candidate.generation === identity.generation);
  if (current !== null) {
    if (!same(current)) return false;
    return live === null || same(live);
  }
  if (live === null) return true; // 测试替身未提供身份实现，沿用窗口绑定结果
  return same(live);
}

function outputTail(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return {
    text: text.length > MAX_OUTPUT_BYTES ? text.slice(-MAX_OUTPUT_BYTES) : text,
    truncated: text.length > MAX_OUTPUT_BYTES,
  };
}

/**
 * 有界尾巴累加器（F3）：只留最后 `limit` 个字符，并记下被省略的总字符数。
 *
 * 单块就超过上限时直接切片，不做 `旧串 + 新块` 的一次大拼接；内存是
 * `O(limit + 单块大小)`，不随流式输出总量增长。
 */
function createBoundedText(limit) {
  let text = '';
  let total = 0;
  let omitted = 0;
  return {
    push(chunk) {
      const value = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (value === '') return;
      total += value.length;
      if (value.length >= limit) {
        omitted += text.length + value.length - limit;
        text = value.slice(-limit);
        return;
      }
      text += value;
      if (text.length > limit) {
        const drop = text.length - limit;
        omitted += drop;
        text = text.slice(-limit);
      }
    },
    text: () => text,
    total: () => total,
    omitted: () => omitted,
  };
}
/** F3 的尾巴累加器导出给测试直接断言上限/省略计数（生产只用 `runEsptool` 内部的实例）。 */
export { createBoundedText };

/**
 * 芯片字段的**增量**提取（F3）。
 *
 * 不能等输出完再从尾巴里正则：`Chip is ...` 出现在几 MB 噪声的开头时，64 KiB 尾巴
 * 里已经没有它了。扫描器按行推进（跨 chunk 的半行留在有界缓冲里），字段只记第一次命中，
 * 所以"保存上限"与"解析字段不丢"两件事互不牵制。
 */
const PROBE_SCAN_KEEP_CHARS = 512;
const PROBE_SCAN_TRIM_THRESHOLD = 1024;
const PROBE_VALUE_MAX_CHARS = 256;

const PROBE_LABEL_PATTERNS = [
  { kind: 'baseMac', pattern: /(?:^|[^A-Za-z0-9_])BASE\s+MAC\s*:\s*/gi },
  { kind: 'mac', pattern: /(?:^|[^A-Za-z0-9_])MAC\s*:\s*/gi },
  { kind: 'chip', pattern: /Chip\s+is\s+/gi },
  { kind: 'chip', pattern: /Chip\s+type:\s+/gi },
  { kind: 'chip', pattern: /Detected\s+chip:\s+/gi },
  { kind: 'chip', pattern: /Detecting\s+chip\s+type\.\.\.\s+/gi },
  { kind: 'flashSize', pattern: /(?:Detected\s+flash\s+size|Flash\s+memory\s+size|Flash\s+size):\s*/gi },
];

function normalizeProbeFlashSize(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^([0-9]+(?:\.[0-9]+)?\s*(?:KiB|KB|MiB|MB|GiB|GB|K|M|G)?)(?![A-Za-z])/i.exec(raw);
  if (match === null) return null;
  return match[1].replace(/\s+/g, '').trim() || null;
}

/**
 * 超长单行的增量字段解析器（跨分块保留状态）。
 *
 * 按空白切分 token，但跨 chunk 保留当前 token 前缀/溢出标记、待定字段类型、
 * 未定案的 BASE 标签与 chip/flash 短语状态；任何 MAC/BASE MAC 标签一旦识别，
 * 即使后续 token 跨块或超长，也必须在 token 边界按完整值判合法/畸形。
 */
function createProbeLineParser(fields) {
  let window = '';
  let windowPrevWord = false;
  let lastWasWhitespace = false;
  let mode = 'scan';
  let valueKind = null;
  let valueText = '';
  let valueOverflow = false;
  let valueStarted = false;
  let flashStage = 'first';
  let flashToken1 = '';
  let flashToken1Overflow = false;
  let flashToken2 = '';
  let flashToken2Overflow = false;

  const isWordChar = (ch) => /[A-Za-z0-9_]/.test(ch);

  const recordMacValue = (kind, raw, overflow) => {
    const normalized = overflow ? null : normalizeProbeMac(raw);
    const field = kind === 'baseMac' ? 'baseMac' : 'mac';
    if (normalized === null) {
      fields[`${field}Malformed`] = true;
      return;
    }
    if (fields[field] === null) {
      fields[field] = normalized;
    } else if (fields[field] !== normalized) {
      fields[`${field}Conflict`] = true;
    }
  };

  const recordChipValue = (raw, overflow) => {
    if (overflow || fields.chip !== null || raw === '') return;
    const paren = raw.indexOf('(');
    const chip = paren >= 0 ? raw.slice(0, paren) : raw;
    if (chip !== '') fields.chip = chip;
  };

  const recordFlashValue = (raw) => {
    if (fields.flashSize !== null) return;
    const value = normalizeProbeFlashSize(raw);
    if (value !== null) fields.flashSize = value;
  };

  const resetValueState = () => {
    mode = 'scan';
    valueKind = null;
    valueText = '';
    valueOverflow = false;
    valueStarted = false;
    flashStage = 'first';
    flashToken1 = '';
    flashToken1Overflow = false;
    flashToken2 = '';
    flashToken2Overflow = false;
  };

  const finishSimpleValue = () => {
    if (valueKind === 'mac' || valueKind === 'baseMac') {
      recordMacValue(valueKind, valueText, valueOverflow);
    } else if (valueKind === 'chip') {
      recordChipValue(valueText, valueOverflow);
    }
    resetValueState();
  };

  const finalizeFlashValue = () => {
    let finalValue = null;
    let reprocessToken2 = false;
    if (flashStage === 'first' || flashStage === 'afterNumberSpace') {
      if (!flashToken1Overflow) finalValue = normalizeProbeFlashSize(flashToken1);
    } else if (flashStage === 'secondToken') {
      const token1Value = flashToken1Overflow ? null : normalizeProbeFlashSize(flashToken1);
      const combinedValue = (flashToken1Overflow || flashToken2Overflow)
        ? null
        : normalizeProbeFlashSize(`${flashToken1} ${flashToken2}`);
      // 单位后可跟句末/分隔标点（如 `8 MB.`、`8 MiB,`、`8 MB;`），但不得吞掉
      // 未知单位或字母数字后缀（如 `8 MX`、`8 MBX`、`8 MiB2`）。
      const token2IsUnit = !flashToken2Overflow
        && /^(?:KiB|KB|MiB|MB|GiB|GB|K|M|G)[.,;:!?)\]}\x22\x27\x60]*$/i.test(flashToken2);
      if (combinedValue !== null && token2IsUnit) {
        finalValue = combinedValue;
      } else {
        finalValue = token1Value;
        reprocessToken2 = flashToken2 !== '' || flashToken2Overflow;
      }
    }
    if (finalValue !== null) recordFlashValue(finalValue);
    const token2ToReprocess = reprocessToken2 && !flashToken2Overflow ? flashToken2 : '';
    resetValueState();
    if (token2ToReprocess !== '') {
      window = `${token2ToReprocess} ${window}`;
      windowPrevWord = false;
    }
  };

  const drainFlashValue = () => {
    let consumed = 0;
    let finalizeAtSpace = false;
    while (consumed < window.length) {
      const ch = window[consumed];
      if (flashStage === 'first') {
        if (flashToken1 === '' && !flashToken1Overflow && ch === ' ') {
          consumed += 1;
          continue;
        }
        if (ch === ' ') {
          consumed += 1;
          if (!flashToken1Overflow && /^[0-9]+(?:\.[0-9]+)?$/.test(flashToken1)) {
            flashStage = 'afterNumberSpace';
            continue;
          }
          finalizeAtSpace = true;
          break;
        }
        if (!flashToken1Overflow) {
          if (flashToken1.length >= PROBE_VALUE_MAX_CHARS) flashToken1Overflow = true;
          else flashToken1 += ch;
        }
        consumed += 1;
        continue;
      }
      if (flashStage === 'afterNumberSpace') {
        if (ch === ' ') {
          consumed += 1;
          continue;
        }
        flashStage = 'secondToken';
        if (!flashToken2Overflow) {
          if (flashToken2.length >= PROBE_VALUE_MAX_CHARS) flashToken2Overflow = true;
          else flashToken2 += ch;
        }
        consumed += 1;
        continue;
      }
      if (ch === ' ') {
        consumed += 1;
        finalizeAtSpace = true;
        break;
      }
      if (!flashToken2Overflow) {
        if (flashToken2.length >= PROBE_VALUE_MAX_CHARS) flashToken2Overflow = true;
        else flashToken2 += ch;
      }
      consumed += 1;
    }
    if (consumed > 0) {
      const lastChar = window[consumed - 1];
      window = window.slice(consumed);
      windowPrevWord = isWordChar(lastChar);
    }
    if (finalizeAtSpace) {
      finalizeFlashValue();
      return true;
    }
    return consumed > 0;
  };

  const drainSimpleValue = () => {
    let consumed = 0;
    let finalizeAtSpace = false;
    let chipStop = false;
    while (consumed < window.length) {
      const ch = window[consumed];
      if (!valueStarted && ch === ' ') {
        consumed += 1;
        continue;
      }
      if (ch === ' ') {
        consumed += 1;
        finalizeAtSpace = true;
        break;
      }
      if (valueKind === 'chip' && ch === '(') {
        chipStop = true;
        break;
      }
      valueStarted = true;
      if (!valueOverflow) {
        if (valueText.length >= PROBE_VALUE_MAX_CHARS) valueOverflow = true;
        else valueText += ch;
      }
      consumed += 1;
    }
    if (consumed > 0) {
      const lastChar = window[consumed - 1];
      window = window.slice(consumed);
      windowPrevWord = isWordChar(lastChar);
    }
    if (finalizeAtSpace || chipStop) {
      finishSimpleValue();
      return true;
    }
    return consumed > 0;
  };

  const findEarliestLabel = () => {
    let best = null;
    for (const { kind, pattern } of PROBE_LABEL_PATTERNS) {
      pattern.lastIndex = 0;
      let match = pattern.exec(window);
      while (match !== null) {
        const virtualStart = match.index === 0 && windowPrevWord
          && /^[A-Za-z0-9_]/.test(match[0]);
        if (!virtualStart) {
          const end = match.index + match[0].length;
          if (best === null || match.index < best.index
            || (match.index === best.index && end > best.end)) {
            best = { kind, index: match.index, end };
          }
          break;
        }
        pattern.lastIndex = match.index + 1;
        match = pattern.exec(window);
      }
    }
    return best;
  };

  const drain = () => {
    for (;;) {
      if (mode === 'scan') {
        const found = findEarliestLabel();
        if (found !== null) {
          const consumedLast = window[found.end - 1];
          window = window.slice(found.end);
          windowPrevWord = isWordChar(consumedLast);
          mode = 'value';
          valueKind = found.kind;
          valueText = '';
          valueOverflow = false;
          valueStarted = false;
          flashStage = 'first';
          flashToken1 = '';
          flashToken1Overflow = false;
          flashToken2 = '';
          flashToken2Overflow = false;
          continue;
        }
        if (window.length > PROBE_SCAN_TRIM_THRESHOLD) {
          const cut = window.length - PROBE_SCAN_KEEP_CHARS;
          if (cut > 0) {
            windowPrevWord = isWordChar(window[cut - 1]);
            window = window.slice(cut);
            continue;
          }
        }
        break;
      }
      if (valueKind === 'flashSize') {
        const progressed = drainFlashValue();
        if (mode === 'scan') continue;
        if (!progressed) break;
        continue;
      }
      const progressed = drainSimpleValue();
      if (mode === 'scan') continue;
      if (!progressed) break;
    }
  };

  return {
    feed(text) {
      const raw = typeof text === 'string' ? text : String(text ?? '');
      for (let index = 0; index < raw.length; index += 1) {
        const ch = raw[index];
        if (/\s/.test(ch)) {
          if (!lastWasWhitespace) {
            window += ' ';
            lastWasWhitespace = true;
          }
        } else {
          window += ch;
          lastWasWhitespace = false;
        }
        if (window.length > PROBE_SCAN_TRIM_THRESHOLD + PROBE_VALUE_MAX_CHARS) drain();
      }
      drain();
    },
    finishLine() {
      drain();
      let guard = 0;
      while (mode === 'value' && guard < 32) {
        guard += 1;
        if (valueKind === 'flashSize') finalizeFlashValue();
        else finishSimpleValue();
        if (window !== '') drain();
      }
      if (mode === 'value') finishSimpleValue();
      window = '';
      windowPrevWord = false;
      lastWasWhitespace = false;
      resetValueState();
    },
  };
}

function createProbeFieldScanner() {
  const fields = {
    chip: null,
    mac: null,
    baseMac: null,
    flashSize: null,
    macMalformed: false,
    baseMacMalformed: false,
    macConflict: false,
    baseMacConflict: false,
  };
  const parser = createProbeLineParser(fields);
  return {
    push(chunk) {
      const rest = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (rest === '') return;
      let start = 0;
      let newline = rest.indexOf('\n', start);
      while (newline >= 0) {
        parser.feed(rest.slice(start, newline));
        parser.finishLine();
        start = newline + 1;
        newline = rest.indexOf('\n', start);
      }
      if (start < rest.length) parser.feed(rest.slice(start));
    },
    finish() {
      parser.finishLine();
      return {
        chip: fields.chip,
        mac: fields.mac,
        baseMac: fields.baseMac,
        flashSize: fields.flashSize,
        macMalformed: fields.macMalformed,
        baseMacMalformed: fields.baseMacMalformed,
        macConflict: fields.macConflict,
        baseMacConflict: fields.baseMacConflict,
      };
    },
  };
}

const ESPTOOL_COMMANDS_LEGACY = Object.freeze({
  chipId: 'chip_id',
  flashId: 'flash_id',
  writeFlash: 'write_flash',
  eraseFlash: 'erase_flash',
  singleConnectionFlashProbe: false,
});
const ESPTOOL_COMMANDS_V5 = Object.freeze({
  chipId: 'chip-id',
  flashId: 'flash-id',
  writeFlash: 'write-flash',
  eraseFlash: 'erase-flash',
  singleConnectionFlashProbe: true,
});
const ESPTOOL_VERSION_PROBE_TIMEOUT_MS = 5000;

function esptoolCommandsForStyle(commandStyle) {
  return commandStyle === 'v5' ? ESPTOOL_COMMANDS_V5 : ESPTOOL_COMMANDS_LEGACY;
}

function esptoolCommandsOf(esptool) {
  if (esptool !== null && esptool !== undefined && typeof esptool === 'object'
    && esptool.commands !== null && typeof esptool.commands === 'object') {
    return esptool.commands;
  }
  return ESPTOOL_COMMANDS_LEGACY;
}

function normalizeCommandStyle(value) {
  if (value === 'v5' || value === 'hyphen') return 'v5';
  if (value === 'legacy' || value === 'underscore') return 'legacy';
  return null;
}

const ESPTOOL_VERSION_TOKEN = 'v?(\\d+\\.\\d+(?:\\.\\d+)?(?:[.-]?(?:dev|a|b|rc|post)\\d+)*(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?)';
const ESPTOOL_BANNER_LINE = new RegExp(`^[ \\t]*esptool(?:\\.py)?\\s+${ESPTOOL_VERSION_TOKEN}[ \\t]*$`, 'i');
const ESPTOOL_PLAIN_VERSION = new RegExp(`^${ESPTOOL_VERSION_TOKEN}$`, 'i');

function versionFromEsptoolMatch(match) {
  const version = match[1];
  const majorMatch = /^(\d+)\./.exec(version);
  const major = Number.parseInt(majorMatch?.[1] ?? '', 10);
  return Number.isFinite(major) ? { version, major } : null;
}

function parseEsptoolVersionBanners(value) {
  if (typeof value !== 'string') return { banners: [], conflict: false };
  const banners = [];
  for (const line of value.split(/\r?\n/)) {
    const match = ESPTOOL_BANNER_LINE.exec(line);
    if (match === null) continue;
    const parsed = versionFromEsptoolMatch(match);
    if (parsed === null) continue;
    banners.push({ ...parsed, commandStyle: commandStyleFromVersion(parsed) });
  }
  if (banners.length === 0) return { banners, conflict: false };
  const first = banners[0];
  const conflict = banners.some((banner) => banner.version !== first.version
    || banner.commandStyle !== first.commandStyle);
  return { banners, conflict };
}

function parseEsptoolVersion(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '') return null;
  const banners = parseEsptoolVersionBanners(text);
  if (banners.conflict) return null;
  if (banners.banners.length > 0) {
    const { version, major } = banners.banners[0];
    return { version, major };
  }
  const plain = ESPTOOL_PLAIN_VERSION.exec(text);
  if (plain === null) return null;
  return versionFromEsptoolMatch(plain);
}

function commandStyleFromVersion(parsed) {
  if (parsed === null) return null;
  return parsed.major >= 5 ? 'v5' : 'legacy';
}

function commandPreview(chip, port, baudRate, verify, offset, firmwarePath, writeCommand = 'write_flash') {
  return [
    'python',
    '-m',
    'esptool',
    '--chip',
    chip,
    '--port',
    port,
    '--baud',
    String(baudRate),
    writeCommand,
    offset,
    firmwarePath,
  ].join(' ');
}

function esptoolArgs(esptool, extra) {
  return [...esptool.args, ...extra];
}

function normalizeEsptool(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && value.trim() !== '') {
    return {
      command: value.trim(),
      args: [],
      supportsVerify: true,
      version: null,
      commandStyle: 'legacy',
      autoDetect: false,
      detectFromOutput: false,
      capabilitySource: 'default-legacy',
      commands: ESPTOOL_COMMANDS_LEGACY,
    };
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return {
      command: value[0],
      args: value.slice(1).map(String),
      supportsVerify: true,
      version: null,
      commandStyle: 'legacy',
      autoDetect: false,
      detectFromOutput: false,
      capabilitySource: 'default-legacy',
      commands: ESPTOOL_COMMANDS_LEGACY,
    };
  }
  if (typeof value === 'object' && typeof value.command === 'string' && value.command !== '') {
    const parsedVersion = parseEsptoolVersion(value.version ?? null);
    const version = parsedVersion?.version ?? null;
    let commandStyle = normalizeCommandStyle(value.commandStyle)
      ?? commandStyleFromVersion(parsedVersion);
    const autoDetect = value.autoDetect === true;
    const detectFromOutput = value.detectFromOutput === true;
    if (commandStyle === null && autoDetect !== true) {
      return {
        command: value.command,
        args: Array.isArray(value.args) ? value.args.map(String) : [],
        supportsVerify: value.supportsVerify !== false,
        version,
        commandStyle: detectFromOutput ? null : 'legacy',
        autoDetect: false,
        detectFromOutput,
        capabilitySource: detectFromOutput ? null : 'default-legacy',
        commands: ESPTOOL_COMMANDS_LEGACY,
      };
    }
    return {
      command: value.command,
      args: Array.isArray(value.args) ? value.args.map(String) : [],
      supportsVerify: value.supportsVerify !== false,
      version,
      commandStyle,
      autoDetect: commandStyle === null && autoDetect === true,
      detectFromOutput: value.detectFromOutput === true,
      capabilitySource: commandStyle !== null
        ? (typeof value.capabilitySource === 'string' && value.capabilitySource !== ''
          ? value.capabilitySource
          : 'resolver')
        : null,
      commands: esptoolCommandsForStyle(commandStyle),
    };
  }
  return null;
}

async function resolveEsptoolSafe(resolveEsptool, options = undefined) {
  try {
    return normalizeEsptool(await resolveEsptool(options));
  } catch {
    return null;
  }
}

/**
 * 优先识别 esptool 版本/能力，再决定子命令拼写；无法证实是 v5 时一律沿用
 * 旧下划线命令，绝不把未验证的新命令当默认。版本探测是离线小命令，按
 * command+args 缓存一次，失败/未知只回退旧命令，不阻断实际烧录诊断。
 */
async function detectEsptoolCapabilities({ esptool, processRunner, cache, allowProbe = true }) {
  if (esptool === null) return null;
  if (esptool.commandStyle !== null) return esptool;
  const cacheable = esptool.autoDetect === true || esptool.detectFromOutput === true;
  const key = `${esptool.command}\0${esptool.args.join('\0')}`;
  // 缓存命中优先于 capabilityProbe:false：已确认过的能力（含 plan/dryRun/ELF 转换）
  // 必须继续沿用，不得因为关闭探测又退回旧命令。
  if (cacheable && cache instanceof Map && cache.has(key)) {
    const cached = cache.get(key);
    return { ...esptool, ...cached, commands: esptoolCommandsForStyle(cached.commandStyle) };
  }
  // detectFromOutput 只在真实工具输出里已验证过版本后才升级命令，不额外拉起探测进程；
  // capabilityProbe:false 只禁止发起新的探测，不跳过已有能力结论。
  if (allowProbe !== true || esptool.autoDetect !== true) return esptool;
  let capability = {
    commandStyle: 'legacy',
    version: null,
    capabilitySource: 'fallback-legacy',
  };
  try {
    const versionResult = await runEsptool({
      processRunner,
      esptool,
      extraArgs: ['version'],
      timeoutMs: ESPTOOL_VERSION_PROBE_TIMEOUT_MS,
      offline: true,
    });
    if (versionResult.exitCode === 0 && versionResult.timedOut !== true && versionResult.aborted !== true) {
      const parsed = parseEsptoolVersion(`${versionResult.stdout}\n${versionResult.stderr}`);
      if (parsed !== null) {
        capability = {
          commandStyle: commandStyleFromVersion(parsed),
          version: parsed.version,
          capabilitySource: 'version-probe',
        };
      }
    }
    if (capability.capabilitySource === 'fallback-legacy' && !isEsptoolMissing(versionResult)) {
      const helpResult = await runEsptool({
        processRunner,
        esptool,
        extraArgs: ['--help'],
        timeoutMs: ESPTOOL_VERSION_PROBE_TIMEOUT_MS,
        offline: true,
      });
      if (helpResult.exitCode === 0 && helpResult.timedOut !== true && helpResult.aborted !== true) {
        const helpText = `${helpResult.stdout}\n${helpResult.stderr}`;
        if (/\bwrite-flash\b/.test(helpText) && /\berase-flash\b/.test(helpText)
          && /\bflash-id\b/.test(helpText) && /\bchip-id\b/.test(helpText)) {
          capability = { commandStyle: 'v5', version: null, capabilitySource: 'help-capability' };
        } else if (/\bwrite_flash\b/.test(helpText) && /\berase_flash\b/.test(helpText)) {
          capability = { commandStyle: 'legacy', version: null, capabilitySource: 'help-capability' };
        }
      }
    }
  } catch {
    // 探测失败按能力未知处理：继续用已验证的旧命令，不改变烧录失败语义。
  }
  if (cacheable && cache instanceof Map) cache.set(key, capability);
  return { ...esptool, ...capability, commands: esptoolCommandsForStyle(capability.commandStyle) };
}

function escapeRegExpLiteral(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isUnsupportedEsptoolCommandDiagnostic(output, subcommand = null) {
  const text = String(output ?? '');
  if (text === '') return false;
  const invoked = typeof subcommand === 'string' && subcommand.trim() !== '' ? subcommand.trim() : null;
  const commandPattern = invoked !== null
    ? escapeRegExpLiteral(invoked)
    : '(?:flash-id|chip-id|write-flash|erase-flash|flash_id|chip_id|write_flash|erase_flash)';
  const command = `\\b${commandPattern}(?![\\w-])`;
  const selectionMarker = '(?:invalid choice|unknown (?:command|subcommand)|no such (?:command|subcommand)|unsupported (?:command|subcommand)|unrecognized subcommand|command not found|not a valid (?:command|subcommand))';
  if (new RegExp(`${selectionMarker}[^\\r\\n]{0,120}${command}`, 'i').test(text)) return true;
  if (new RegExp(`${command}[^\\r\\n]{0,80}(?:is\\s+)?not (?:a\\s+)?supported`, 'i').test(text)) return true;
  if (new RegExp(`${command}[^\\r\\n]{0,80}(?:command\\s+)?not found`, 'i').test(text)) return true;
  return false;
}

function isEsptoolOptionDiagnostic(output) {
  const text = String(output ?? '');
  if (text === '') return false;
  return /\b(?:no such option|unknown option|invalid option|unrecognized arguments?)\b/i.test(text)
    || /\boption\b[^\r\n]{0,80}(?:not recognized|not supported)/i.test(text);
}

function isNonCapabilityFailure(context) {
  return context !== null && typeof context === 'object'
    && (context.timedOut === true || context.aborted === true);
}

function observationFailed(context) {
  if (context === null || context === undefined || typeof context !== 'object') return false;
  // timeout/aborted 属于端子进程生命周期失败，不构成工具换版的证据。
  if (isNonCapabilityFailure(context)) return false;
  const exitCode = context.exitCode;
  if (exitCode === null || exitCode === undefined || exitCode === '') return false;
  const numeric = typeof exitCode === 'number' ? exitCode : Number(exitCode);
  return Number.isFinite(numeric) && numeric !== 0;
}

function createEsptoolCapabilityResolver({ resolveEsptool, processRunner }) {
  const cache = new Map();
  // 同一次操作内一旦从子命令输出观察到与本次调用风格不同的新版横幅，后续同对象的
  // 旧风格输出不得把已更新的缓存翻回去；同风格观察不屏蔽后续子命令的独立新版横幅。
  const observedNewStyle = new WeakSet();
  const resolver = async (options = undefined) => {
    const esptool = await resolveEsptoolSafe(resolveEsptool, options);
    if (esptool === null) return null;
    // plan/dryRun 与 ELF 离线转换不得为了预览/选项拼写额外拉起新的探测进程；
    // 但已缓存的能力结论仍需先取出复用。
    return await detectEsptoolCapabilities({
      esptool,
      processRunner,
      cache,
      allowProbe: options?.capabilityProbe !== false,
    });
  };
  // 默认解析器不额外拉起 version/--help；从真实工具输出里的 esptool 版本横幅
  // 观察到 v5 后缓存升级，后续操作自动改用连字符命令与单连接 flash-id。
  // 同一 command+args 背后的工具换版（v5↔v4/未知）或输出明确不支持所选子命令时，
  // 只失效/更新缓存供下一次独立操作重新识别；当前操作结果与是否重试保持不变。
  resolver.observeOutput = (esptool, output, context = undefined) => {
    if (esptool === null || typeof esptool !== 'object') return;
    const key = `${esptool.command}\0${Array.isArray(esptool.args) ? esptool.args.join('\0') : ''}`;
    const cached = cache instanceof Map ? cache.get(key) : undefined;
    const autoObservable = esptool.autoDetect === true || esptool.detectFromOutput === true;
    if (cached === undefined && !autoObservable) return;
    if (observedNewStyle.has(esptool)) return;
    const text = String(output ?? '');
    const subcommand = typeof context?.subcommand === 'string' ? context.subcommand : null;
    const usedStyle = esptool.commandStyle === 'v5' || esptool.commandStyle === 'legacy'
      ? esptool.commandStyle
      : null;
    const { banners, conflict } = parseEsptoolVersionBanners(text);
    if (conflict) {
      // 同一输出出现互相冲突的独立横幅，无法确认版本：失效缓存等下个独立操作重识。
      cache.delete(key);
      observedNewStyle.add(esptool);
      return;
    }
    const banner = banners.length > 0 ? banners[0] : null;
    if (banner !== null) {
      if (cached === undefined) {
        // detectFromOutput 尚无缓存：仍只在看到 v5 横幅后单向升级。
        if (banner.commandStyle === 'v5') {
          cache.set(key, {
            commandStyle: 'v5',
            version: banner.version,
            capabilitySource: 'output-probe',
          });
          if (usedStyle !== banner.commandStyle) observedNewStyle.add(esptool);
        }
        return;
      }
      if (usedStyle === null && cached.commandStyle !== banner.commandStyle) return;
      if (cached.commandStyle !== banner.commandStyle) {
        // 独立横幅与缓存能力冲突（v5↔v4）：先按横幅更新缓存；当前操作仍按原命令结果返回。
        cache.set(key, {
          commandStyle: banner.commandStyle,
          version: banner.version,
          capabilitySource: 'output-probe',
        });
        if (usedStyle !== null && banner.commandStyle !== usedStyle) observedNewStyle.add(esptool);
        return;
      }
      // 横幅与缓存同风格：只有明确不支持所选子命令的诊断才失效缓存。
      if (!isNonCapabilityFailure(context) && isUnsupportedEsptoolCommandDiagnostic(text, subcommand)) {
        cache.delete(key);
        observedNewStyle.add(esptool);
        return;
      }
      if (cached.version !== banner.version) {
        cache.set(key, { ...cached, version: banner.version });
      }
      return;
    }
    // 无独立版本横幅：先看子命令选择类诊断，再看非零失败；选项错误不作失效依据。
    if (cached === undefined || isNonCapabilityFailure(context)) return;
    if (isUnsupportedEsptoolCommandDiagnostic(text, subcommand)) {
      cache.delete(key);
      observedNewStyle.add(esptool);
      return;
    }
    if (isEsptoolOptionDiagnostic(text)) return;
    if (observationFailed(context)) {
      // 无正向版本横幅确认的非零失败（如工具换为未知后端）不得继续粘住旧能力。
      cache.delete(key);
      observedNewStyle.add(esptool);
    }
  };
  return resolver;
}

function observeEsptoolResult(resolveEsptool, esptool, result, subcommand = null) {
  if (typeof resolveEsptool?.observeOutput !== 'function') return;
  const stdout = typeof result?.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result?.stderr === 'string' ? result.stderr : '';
  try {
    resolveEsptool.observeOutput(esptool, `${stdout}\n${stderr}`, {
      subcommand: typeof subcommand === 'string' ? subcommand : null,
      exitCode: result?.exitCode ?? result?.code ?? null,
      timedOut: result?.timedOut === true,
      aborted: result?.aborted === true,
    });
  } catch {
    // 能力观察永远不能改变命令结果。
  }
}

function processResult(result) {
  if (typeof result === 'string') {
    return { exitCode: 0, stdout: result, stderr: '', timedOut: false, aborted: false };
  }
  return {
    exitCode: result?.exitCode ?? result?.code ?? null,
    stdout: typeof result?.stdout === 'string' ? result.stdout : String(result?.stdout ?? ''),
    stderr: typeof result?.stderr === 'string' ? result.stderr : String(result?.stderr ?? ''),
    timedOut: result?.timedOut === true,
    aborted: result?.aborted === true,
    notStarted: result?.notStarted === true,
  };
}

function isEsptoolMissing(result) {
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`.toLowerCase();
  return text.includes('no module named esptool')
    || text.includes('esptool: not found')
    || text.includes('is not recognized as an internal or external command')
    || result?.errorCode === 'ENOENT';
}

function esptoolFailureCode(result, fallback) {
  if (isEsptoolMissing(result)) return 'flash/esptool-missing';
  const text = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`;
  if (/unrecognized arguments?:[^\r\n]*--no-verify|unknown (?:option|argument)[^\r\n]*--no-verify|no such option[^\r\n]*--no-verify/i.test(text)) {
    return 'flash/invalid-plan';
  }
  if (/access (?:is )?denied|\bbusy\b|被占用/i.test(text)) return 'flash/port-busy';
  if (/driver|驱动/i.test(text)) return 'flash/driver-missing';
  if (isDeviceLostOutput(text)) return 'flash/device-lost';
  if (/not found|cannot find|\benoent\b/i.test(text)) return 'flash/port-not-found';
  return fallback;
}

function resultIsDeviceLost(result) {
  if (result === null || result === undefined) return false;
  if (result?.error?.code === 'flash/device-lost') return true;
  return isDeviceLostOutput(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
}

async function runEsptool({ processRunner, esptool, extraArgs, signal, timeoutMs, onStdout, onStderr, observe, beforeHardware = null, hardwareCheck = null, submitOptions = undefined, offline = false }) {
  let stdoutStreamed = false;
  let stderrStreamed = false;
  // 复审2：已取消请求在进入驱动前就拒绝，绝不创建子进程；这是提交守卫之外的最后防线。
  if (signal?.aborted === true) {
    return {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      notStarted: true,
      stdoutStreamed: false,
      stderrStreamed: false,
      streamedOmittedChars: 0,
      streamedRetainedChars: 0,
    };
  }
  // F3：外围只留与内层同口径的 64 KiB 尾巴；完整块只实时转发，不再无界拼接。
  const streamedStdout = createBoundedText(STREAM_TAIL_CHARS);
  const streamedStderr = createBoundedText(STREAM_TAIL_CHARS);
  const options = {
    signal,
    timeoutMs,
    shell: false,
    onStdout: (text) => {
      stdoutStreamed = true;
      streamedStdout.push(text);
      observe?.(text);
      onStdout?.(text);
    },
    onStderr: (text) => {
      stderrStreamed = true;
      streamedStderr.push(text);
      observe?.(text);
      onStderr?.(text);
    },
  };
  let result = null;
  let processThrew = null;
  if (offline === true) {
    // 纯离线 esptool（ELF 转换等）不触碰任何硬件目标，也不需要硬件提交入口。
    try {
      const raw = processRunner.length >= 2
        ? await processRunner(esptool.command, [...esptool.args, ...extraArgs], options)
        : await processRunner({ command: esptool.command, args: [...esptool.args, ...extraArgs], ...options });
      result = finishProcessResult(processResult(raw));
    } catch (error) {
      processThrew = error;
    }
  } else {
    if (typeof beforeHardware !== 'function') {
      const denied = new Error('authorization-revoked');
      denied.authorizationDenied = true;
      denied.details = { reason: 'grant-source-unavailable' };
      throw denied;
    }
    // DOT-002：生产硬件路径必须走 finalSubmit 必经入口，移除无 finalSubmit 的普通回退。
    if (!(submitOptions?.finalSubmit === true || typeof submitOptions?.finalSubmit === 'function')) {
      const denied = new Error('authorization-revoked');
      denied.authorizationDenied = true;
      denied.details = { reason: 'final-submit-required' };
      throw denied;
    }
    const check = typeof hardwareCheck === 'function' ? hardwareCheck() : hardwareCheck;
    if (check === null || check === undefined || typeof check !== 'object'
      || check.deniedReason !== undefined
      || check.expected === undefined || check.expected === null) {
      const denied = new Error('authorization-revoked');
      denied.authorizationDenied = true;
      denied.details = { reason: check?.deniedReason ?? 'target-unknown' };
      throw denied;
    }
    let launchPromise = null;
    const live = await beforeHardware({ ...check, checkImage: submitOptions.checkImage ?? check.checkImage ?? null }, {
      skipLock: true,
      finalSubmit: (verifiedLive) => {
        // 同步发出子进程 spawn（processRunner 调用点在首个 await 之前），此后无任何异步间隙。
        const launch = (() => {
          try {
            return Promise.resolve(processRunner.length >= 2
              ? processRunner(esptool.command, [...esptool.args, ...extraArgs], options)
              : processRunner({ command: esptool.command, args: [...esptool.args, ...extraArgs], ...options }))
              .then((raw) => ({ ok: true, raw }), (err) => ({ ok: false, err }));
          } catch (err) {
            return Promise.resolve({ ok: false, err });
          }
        })();
        launchPromise = launch;
        submitOptions.onSubmitted?.(verifiedLive);
        return launch;
      },
    });
    if (launchPromise === null) {
      const isTakeoverBusy = live?.ok !== true && live?.code === 'device/busy'
        && live?.reason === 'session-taken-over';
      const denied = new Error(
        live?.ok === true
          ? '驱动提交入口未在最终核验内同步调用'
          : (isTakeoverBusy ? '物理设备正处于人工调试接管状态，已拦截写入操作' : 'authorization-revoked'),
      );
      denied.authorizationDenied = true;
      if (isTakeoverBusy) denied.code = 'device/busy';
      denied.details = {
        ...(isTakeoverBusy && live?.conflictDetails !== null && typeof live?.conflictDetails === 'object'
          ? live.conflictDetails
          : {}),
        reason: live?.ok === true ? 'final-submit-not-invoked' : (live?.reason ?? 'authorization-revoked'),
        ...(live?.stage ? { stage: live.stage } : {}),
      };
      throw denied;
    }
    const settled = await launchPromise;
    if (settled?.ok) result = finishProcessResult(processResult(settled.raw));
    else processThrew = settled?.err ?? new Error('processRunner failed');
  }
  if (processThrew !== null) {
    const error = processThrew;
    if (error?.code === 'ENOENT' || error?.name === 'AbortError' || error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') {
      return {
        exitCode: null,
        stdout: '',
        stderr: error.message ?? String(error),
        timedOut: error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError',
        aborted: error?.name === 'AbortError',
        errorCode: error?.code,
        stdoutStreamed,
        stderrStreamed,
        streamedOmittedChars: streamedStdout.omitted() + streamedStderr.omitted(),
        streamedRetainedChars: streamedStdout.text().length + streamedStderr.text().length,
      };
    }
    throw error;
  }
  return result;
  function finishProcessResult(result) {
    // `:299–300` 的空输出回填语义不变：runner 自己没给 stdout/stderr 时，用流式尾巴补上。
    if (result.stdout === '' && streamedStdout.text() !== '') result.stdout = streamedStdout.text();
    if (result.stderr === '' && streamedStderr.text() !== '') result.stderr = streamedStderr.text();
    return {
      ...result,
      stdoutStreamed,
      stderrStreamed,
      // 外围省略的字符数（相对每个流 64 KiB 尾巴）；与最终 8 KiB 回包尾巴的省略在 boundedProcess 合并。
      streamedOmittedChars: streamedStdout.omitted() + streamedStderr.omitted(),
      // 外围实际保留的字符数（每个流总计）：诊断/测试用它证明"保存上限"真的生效。
      streamedRetainedChars: streamedStdout.text().length + streamedStderr.text().length,
    };
  }
}

async function readFirmware(fileSystem, firmwarePath) {
  let fileStat;
  try {
    fileStat = await fileSystem.stat(firmwarePath);
  } catch {
    return { ok: false, result: failure('flash/firmware-missing', `Firmware not found: ${firmwarePath}`) };
  }

  if (typeof fileStat?.isFile === 'function' && !fileStat.isFile()) {
    return { ok: false, result: failure('flash/firmware-missing', `Not a file: ${firmwarePath}`) };
  }
  if (typeof fileStat?.size === 'number' && fileStat.size <= 0) {
    return { ok: false, result: failure('flash/firmware-missing', `Firmware is empty: ${firmwarePath}`) };
  }

  let content;
  try {
    content = await fileSystem.readFile(firmwarePath);
  } catch {
    return { ok: false, result: failure('flash/firmware-missing', `Cannot read firmware: ${firmwarePath}`) };
  }
  let buffer;
  try {
    buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  } catch {
    return { ok: false, result: failure('flash/firmware-missing', `Cannot read firmware: ${firmwarePath}`) };
  }
  if (buffer.byteLength === 0) {
    return { ok: false, result: failure('flash/firmware-missing', `Firmware is empty: ${firmwarePath}`) };
  }

  return {
    ok: true,
    value: {
      path: firmwarePath,
      size: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
      buffer,
    },
  };
}

function notExecutedCancelled(operationId = undefined, phase = 'planned') {
  const verdict = cancelOperationVerdict({ phase, cancelPolicy: 'abortable', outcomeKnown: true });
  return {
    ...cancelledResult({ operationId, reason: 'caller' }),
    executed: false,
    processesStarted: 0,
    outcome: verdict.outcome === 'cancelled' ? 'not-executed' : verdict.outcome,
    retry: { auto: false },
    ...verdict.autoReplay === false ? { autoReplay: false } : {},
  };
}

function notExecutedFailure(code, message, details = undefined, extra = {}) {
  return {
    ...failure(code, message, {
      ...details === undefined ? {} : { details },
      executed: false,
      processesStarted: 0,
      outcome: 'not-executed',
      retry: { auto: false },
      ...extra,
    }),
  };
}

/** 阻断 4：等上线/接管完成后重新核实已授权镜像字节，并尽量快照到不可变临时路径；
 *  注入的 fake fs 无 writeFile 时退化为「执行前逐字节复核原路径 + 写前最后复核」，
 *  两种情况都保证工具读取的字节与授权 expectedSha256 严格一致。 */
function publicFirmwareRecord(meta) {
  return { path: meta.path, size: meta.size, sha256: meta.sha256 };
}

function buildBinFingerprint({ args, meta, offset, provenance = null }) {
  const chip = provenance?.chip ?? (args.expectedChip === null ? null : normalizeChipName(args.expectedChip));
  return {
    format: 'bin',
    sourceElfSha256: provenance?.sourceElfSha256 ?? null,
    sourceElfSize: provenance?.sourceElfSize ?? null,
    ...(provenance?.sourceElfProvenance === null || provenance?.sourceElfProvenance === undefined
      ? {}
      : { sourceElfProvenance: provenance.sourceElfProvenance }),
    ...(provenance?.declaredSourceElf === null || provenance?.declaredSourceElf === undefined
      ? {}
      : { declaredSourceElf: provenance.declaredSourceElf }),
    imageSha256: meta.sha256,
    imageSize: meta.size,
    offset,
    partition: provenance?.partition ?? null,
    chip,
    flashParams: provenance?.flashParams ?? null,
    mapping: provenance?.mapping ?? null,
    ...(provenance?.generator === null || provenance?.generator === undefined ? {} : { generator: provenance.generator }),
    chipObserved: null,
  };
}

function safeScope(scope) {
  return {
    level: scope?.level ?? null,
    projectKey: scope?.projectKey ?? null,
  };
}

/**
 * 第一步固件校验（不碰串口、不启动任何进程）：
 * 读文件 → 源文件 SHA-256 → 与 sha256/expectedSha256 比对 → 格式识别/校验 → 参数约束。
 * ELF 只做第一级（项目配置 + 分区表确认目标应用分区）；转换在调用方按流程继续。
 */
async function validateFirmwareFile({ args, fileSystem, scope }) {
  if (args.firmwarePath === null) {
    return {
      ok: false,
      result: notExecutedFailure('flash/invalid-plan', 'plan and flash require firmwarePath'),
    };
  }
  const firmware = await readFirmware(fileSystem, args.firmwarePath);
  if (!firmware.ok) return firmware;
  const meta = firmware.value;
  const expectedSha = args.sha256 ?? args.expectedSha256;
  if (expectedSha !== null && meta.sha256.toLowerCase() !== expectedSha.toLowerCase()) {
    return {
      ok: false,
      result: notExecutedFailure(
        'flash/firmware-mismatch',
        `Firmware SHA-256 mismatch: expected ${expectedSha}, actual ${meta.sha256}`,
        { expectedSha256: expectedSha, actualSha256: meta.sha256 },
      ),
    };
  }
  const classified = classifyFirmwareFormat(meta.buffer, args.format);
  if (!classified.ok) {
    return {
      ok: false,
      result: { ...classified.result, executed: false, outcome: 'not-executed', retry: { auto: false } },
    };
  }
  if (classified.format === 'elf') {
    if (args.offsetProvided) {
      return {
        ok: false,
        result: notExecutedFailure(
          'flash/invalid-plan',
          'offset must not be provided for ELF firmware; ELF writes only to the confirmed app partition',
        ),
      };
    }
    if (args.sourceElf !== null && args.sourceElf !== undefined) {
      return {
        ok: false,
        result: notExecutedFailure(
          'flash/invalid-plan',
          'sourceElf is only valid for BIN firmware; ELF firmware already provides source ELF provenance',
        ),
      };
    }
    const target = await resolveElfTarget({
      fileSystem,
      firmwarePath: meta.path,
      firmwareBuffer: meta.buffer,
      firmwareSha256: meta.sha256,
      scope,
      expectedChip: args.expectedChip,
      layout: args.layout ?? null,
    });
    if (!target.ok) {
      return {
        ok: false,
        result: {
          ...target.result,
          executed: false,
          processesStarted: 0,
          outcome: 'not-executed',
          retry: { auto: false },
        },
      };
    }
    return {
      ok: true,
      value: {
        format: 'elf',
        path: meta.path,
        size: meta.size,
        sha256: meta.sha256,
        buffer: meta.buffer,
        offset: null,
        layout: args.layout ?? null,
        elfTarget: target.value,
      },
    };
  }
  if (args.offsetProvided) {
    if (args.offset === null) {
      return {
        ok: false,
        result: notExecutedFailure('flash/invalid-plan', 'offset must be a hex offset such as 0x10000'),
      };
    }
  } else {
    return {
      ok: false,
      result: notExecutedFailure(
        'flash/invalid-plan',
        'plan and flash require firmwarePath, an explicit offset, and an active session with a path',
      ),
    };
  }
  if (args.expectedChip !== null && !isSupportedEsp32Chip(args.expectedChip)) {
    return {
      ok: false,
      result: notExecutedFailure('flash/unsupported', `Unsupported chip ${args.expectedChip}; only esptool-supported ESP32 series are supported`),
    };
  }
  const offset = args.offset;
  const parsedOffset = parseOffsetValue(offset);
  if (parsedOffset === null) {
    return {
      ok: false,
      result: notExecutedFailure('flash/invalid-plan', 'offset must be a hex offset such as 0x10000'),
    };
  }
  const size = meta.size;
  if (parsedOffset + size > 0x100000000) {
    return {
      ok: false,
      result: notExecutedFailure(
        'flash/invalid-plan',
        `BIN write range ${offset} + ${size} bytes exceeds the 32-bit address space`,
        { offset, size },
      ),
    };
  }
  if (args.expectedChip !== null && isSupportedEsp32Chip(args.expectedChip)) {
    const chipLimit = ESP32_FLASH_LIMITS[normalizeChipName(args.expectedChip)];
    if (chipLimit !== undefined && parsedOffset + size > chipLimit) {
      return {
        ok: false,
        result: notExecutedFailure(
          'flash/invalid-plan',
          `BIN write range ${offset} + ${size} bytes exceeds the flash size limit of ${args.expectedChip}`,
          { offset, size, flashSizeBytes: chipLimit },
        ),
      };
    }
  }
  let binProvenance = null;
  if ((args.layout !== null && args.layout !== undefined) || (args.sourceElf !== null && args.sourceElf !== undefined)) {
    const provenanceResult = await resolveBinProvenance({
      fileSystem,
      binPath: meta.path,
      binBuffer: meta.buffer,
      binOffset: parsedOffset,
      expectedChip: args.expectedChip,
      layout: args.layout ?? null,
      sourceElf: args.sourceElf ?? null,
      scope,
    });
    if (!provenanceResult.ok) {
      return {
        ok: false,
        result: {
          ...provenanceResult.result,
          executed: false,
          processesStarted: 0,
          outcome: 'not-executed',
          retry: { auto: false },
        },
      };
    }
    binProvenance = provenanceResult.value;
  }
  return {
    ok: true,
    value: {
      format: 'bin',
      path: meta.path,
      size: meta.size,
      sha256: meta.sha256,
      buffer: meta.buffer,
      offset,
      chip: binProvenance?.chip ?? (args.expectedChip === null ? null : normalizeChipName(args.expectedChip)),
      declaredFlashSizeBytes: binProvenance?.declaredFlashSizeBytes ?? null,
      partition: binProvenance?.partition ?? null,
      flashParams: binProvenance?.flashParams ?? null,
      mapping: binProvenance?.mapping ?? null,
      sourceElfSha256: binProvenance?.sourceElfSha256 ?? null,
      sourceElfSize: binProvenance?.sourceElfSize ?? null,
      declaredSourceElf: binProvenance?.declaredSourceElf ?? null,
      sourceElfProvenance: binProvenance?.sourceElfProvenance ?? null,
      generator: binProvenance?.generator ?? null,
      provenance: binProvenance?.provenance ?? null,
      layout: args.layout ?? null,
      sourceElf: args.sourceElf ?? null,
      fingerprint: buildBinFingerprint({ args, meta, offset, provenance: binProvenance }),
    },
  };
}

/**
 * ELF 第二级：确认目标后离线生成/核实完整应用镜像并做芯片/大小/范围检查。
 * 失败时保留 conversion 证据（退出码/日志/产物摘要），不删除不覆盖。
 */
async function convertPreparedElf({
  firmware, fileSystem, processRunner, esptool, now, nextArtifact, timeoutMs, signal,
}) {
  if (firmware.format !== 'elf') return { ok: true, value: firmware };
  const runTool = async (extraArgs, { timeoutMs: toolTimeoutMs, signal: toolSignal }) => await runEsptool({
    processRunner,
    esptool,
    extraArgs,
    signal: toolSignal,
    timeoutMs: toolTimeoutMs,
    offline: true,
  });
  const converted = await convertElfImage({
    target: firmware.elfTarget,
    fileSystem,
    esptool,
    runTool,
    now,
    nextArtifact,
    timeoutMs,
    signal,
  });
  if (!converted.ok) {
    return {
      ok: false,
      result: {
        ...converted.result,
        executed: false,
        outcome: 'not-executed',
        retry: { auto: false },
      },
    };
  }
  return { ok: true, value: converted.value };
}

/** 逐块扫描工具输出，确认 esptool 自己报告了校验通过（不依赖内存里留存完整输出）。 */
function createVerificationScanner() {
  let verified = false;
  let partial = '';
  const scanLine = (line) => {
    if (/hash of data verified/i.test(line) || /verification .*successful/i.test(line)) verified = true;
  };
  return {
    push(chunk) {
      if (verified) return;
      const value = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (value === '') return;
      partial += value;
      let newline = partial.indexOf('\n');
      while (newline >= 0) {
        scanLine(partial.slice(0, newline).replace(/\r$/, ''));
        partial = partial.slice(newline + 1);
        newline = partial.indexOf('\n');
      }
      if (partial.length > PROBE_LINE_MAX_CHARS) {
        scanLine(partial);
        partial = partial.slice(-PROBE_LINE_MAX_CHARS);
      }
    },
    finish() {
      if (partial !== '') {
        scanLine(partial);
        partial = '';
      }
      return verified;
    },
    seen: () => verified,
  };
}

/**
 * 唯一可信端口：始终取自锁定身份（plan/probe/erase/flash 都不接受未核对的端口覆盖）。
 */
function lockedPortOf(args, identity, port) {
  const locked = normalizePortPath(identity?.path ?? port);
  if (args.portPath !== null && args.portPath !== undefined && locked !== null
    && args.portPath.toUpperCase() !== locked.toUpperCase()) return null;
  return locked;
}

async function buildPlan({ args, fileSystem, identity, port, prepared = null, converted = null, allowNoPort = false, esptool = null }) {
  const writeCommand = esptoolCommandsOf(esptool).writeFlash;
  const targetPort = lockedPortOf(args, identity, port);
  if (targetPort === null && !allowNoPort) {
    return {
      ok: false,
      result: failure(
        'flash/invalid-plan',
        'plan and flash require firmwarePath, an explicit offset, and an active session with a path',
      ),
    };
  }
  if (targetPort !== null && identity !== undefined && identity !== null && identity.path !== null
    && targetPort.toUpperCase() !== normalizePortPath(identity.path)?.toUpperCase()) {
    return { ok: false, result: failure('flash/port-mismatch', `Plan port ${targetPort} does not match session ${identity.id}`) };
  }
  let firmware = prepared;
  if (firmware === null) {
    const validated = await validateFirmwareFile({ args, fileSystem, scope: null });
    if (!validated.ok) return validated;
    firmware = validated.value;
  }
  if (firmware.format === 'elf') {
    if (converted === null) {
      return { ok: false, result: notExecutedFailure('flash/invalid-plan', 'ELF application image has not been prepared') };
    }
    const plan = {
      ...converted.planFields,
      port: targetPort,
      baudRate: args.baudRate,
      verify: args.verify,
      conversion: converted.conversion,
    };
    return {
      ok: true,
      value: {
        plan,
        exec: {
          format: 'elf',
          offset: converted.offsetHex,
          writeFile: converted.writeFile,
          imagePath: converted.imagePath,
          imageSize: converted.imageSize,
          imageSha256: converted.imageSha256,
          chip: converted.fingerprint.chip,
          baudRate: args.baudRate,
          verify: args.verify,
          fingerprint: converted.fingerprint,
          conversion: converted.conversion,
        },
      },
    };
  }
  const firmwareMeta = publicFirmwareRecord(firmware);
  const offset = firmware.offset;
  if (offset === null) {
    return { ok: false, result: notExecutedFailure('flash/invalid-plan', 'plan and flash require an explicit offset for BIN firmware') };
  }
  const chip = firmware.chip ?? args.expectedChip ?? 'esp32';
  const plan = {
    firmwarePath: firmwareMeta.path,
    firmware: firmwareMeta,
    size: firmwareMeta.size,
    sha256: firmwareMeta.sha256,
    hash: firmwareMeta.sha256,
    firmwareSize: firmwareMeta.size,
    firmwareHash: firmwareMeta.sha256,
    port: targetPort,
    chip,
    baudRate: args.baudRate,
    offset,
    verify: args.verify,
    fingerprint: firmware.fingerprint,
    ...(firmware.partition ? { partition: firmware.partition } : {}),
    ...(firmware.flashParams ? { flashParams: firmware.flashParams } : {}),
    ...(firmware.mapping ? { mapping: firmware.mapping } : {}),
    ...(firmware.sourceElfSha256 ? { sourceElfSha256: firmware.sourceElfSha256, sourceElfSize: firmware.sourceElfSize } : {}),
    ...(firmware.declaredSourceElf ? { declaredSourceElf: firmware.declaredSourceElf } : {}),
    ...(firmware.sourceElfProvenance ? { sourceElfProvenance: firmware.sourceElfProvenance } : {}),
    ...(firmware.generator ? { generator: firmware.generator } : {}),
    ...(firmware.provenance ? { provenance: firmware.provenance } : {}),
    command: {
      command: 'python',
      args: [
        '-m',
        'esptool',
        '--chip',
        chip,
        '--port',
        targetPort,
        '--baud',
        String(args.baudRate),
        writeCommand,
        offset,
        firmwareMeta.path,
      ],
    },
    commandPreview: commandPreview(chip, targetPort, args.baudRate, args.verify, offset, firmwareMeta.path, writeCommand),
  };
  return {
    ok: true,
    value: {
      plan,
      exec: {
        format: 'bin',
        offset,
        writeFile: firmwareMeta.path,
        chip,
        baudRate: args.baudRate,
        verify: args.verify,
        fingerprint: firmware.fingerprint,
      },
    },
  };
}

function chipsMatch(actual, expected) {
  const normalize = (value) => String(value ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  return normalize(actual) === normalize(expected);
}

function mergeProbeResults(first, second) {
  const mergeText = (left, right) => {
    const a = typeof left === 'string' ? left : '';
    const b = typeof right === 'string' ? right : '';
    if (a === '') return b;
    if (b === '') return a;
    const separator = a.endsWith('\n') || b.startsWith('\n') ? '' : '\n';
    const combined = `${a}${separator}${b}`;
    return combined.length > 64 * 1024 ? combined.slice(-64 * 1024) : combined;
  };
  return {
    ...first,
    // 第二次结果退出码为 null 表示未知，不能回退成第一次的 0 冒充成功。
    exitCode: second.exitCode === undefined ? first.exitCode : second.exitCode,
    timedOut: first.timedOut === true || second.timedOut === true,
    aborted: first.aborted === true || second.aborted === true,
    stdout: mergeText(first.stdout, second.stdout),
    stderr: mergeText(first.stderr, second.stderr),
    outputTruncated: first.outputTruncated === true || second.outputTruncated === true,
  };
}

function normalizeProbeMac(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  // 只接受完整合法的 6 字节 MAC 或既有契约要求的 8 字节 EUI64；7 字节、
  // 截断、越界与非法尾部都拒绝，避免被截成前六字节后误当有效身份。
  const sixBytes = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(normalized);
  const eightBytes = /^[0-9a-f]{2}(?::[0-9a-f]{2}){7}$/.test(normalized);
  return sixBytes || eightBytes ? normalized : null;
}

/**
 * DOT-001：两次独立 esptool 进程（chip_id / flash_id）必须给出同一物理设备的
 * 芯片与 MAC 证据；任何矛盾、缺失或部分结果都不能作为可写容量。
 */
function crossCheckProbeIdentity(first, second) {
  const conflicts = [];
  const missing = [];
  if (first.chip === null) missing.push('first-chip');
  if (second.chip === null) missing.push('second-chip');
  if (first.chip !== null && second.chip !== null && !chipsMatch(first.chip, second.chip)) {
    conflicts.push('chip');
  }
  // 分别按同类字段核对：MAC 对 MAC、BASE MAC 对 BASE MAC；不得把 EUI64 截成
  // 前六字节，也不得拿 MAC 与 BASE MAC 混比。任一侧出现过的标识类型都必须两边
  // 同时存在且完整一致，否则身份不足或冲突，容量不得授权写入。
  const identityKinds = [
    { key: 'mac', label: 'mac' },
    { key: 'baseMac', label: 'base-mac' },
  ];
  let matchedKinds = 0;
  for (const { key, label } of identityKinds) {
    const firstRaw = first[key] ?? null;
    const secondRaw = second[key] ?? null;
    const firstMalformed = first[`${key}Malformed`] === true;
    const secondMalformed = second[`${key}Malformed`] === true;
    const firstConflict = first[`${key}Conflict`] === true;
    const secondConflict = second[`${key}Conflict`] === true;
    if (firstConflict || secondConflict) {
      conflicts.push(label);
      continue;
    }
    if (firstRaw === null && secondRaw === null) {
      if (firstMalformed) missing.push(`first-${label}`);
      if (secondMalformed) missing.push(`second-${label}`);
      continue;
    }
    if (firstRaw === null) { missing.push(`first-${label}`); continue; }
    if (secondRaw === null) { missing.push(`second-${label}`); continue; }
    if (firstMalformed) { missing.push(`first-${label}`); continue; }
    if (secondMalformed) { missing.push(`second-${label}`); continue; }
    const firstValue = normalizeProbeMac(firstRaw);
    const secondValue = normalizeProbeMac(secondRaw);
    if (firstValue === null) { missing.push(`first-${label}`); continue; }
    if (secondValue === null) { missing.push(`second-${label}`); continue; }
    if (firstValue !== secondValue) conflicts.push(label);
    else matchedKinds += 1;
  }
  if (conflicts.length > 0) {
    return { verified: false, conflicts, reason: 'flash-capacity-identity-unverified', identityConflict: true };
  }
  if (matchedKinds === 0) missing.push('mac');
  if (missing.length > 0) {
    return { verified: false, conflicts: [], reason: 'flash-capacity-identity-unverified', identityConflict: false, missing };
  }
  return { verified: true, conflicts: [], reason: null, identityConflict: false };
}

/**
 * v5 单条 flash-id 在同一物理连接内同时给出芯片与容量，但仍必须从真实响应里
 * 拿到芯片名和至少一个完整 MAC/BASE MAC（secure download 可能跳过 read_mac）。
 * 缺任一必需字段都只能标记为未验证证据，不能授权写入。
 */
function verifySingleProbeIdentity(parsed) {
  const missing = [];
  if (parsed.chip === null) missing.push('chip');
  const macMalformed = parsed.macMalformed === true;
  const baseMacMalformed = parsed.baseMacMalformed === true;
  const macConflict = parsed.macConflict === true;
  const baseMacConflict = parsed.baseMacConflict === true;
  const macValid = parsed.mac !== null && normalizeProbeMac(parsed.mac) !== null
    && !macMalformed && !macConflict;
  const baseMacValid = parsed.baseMac !== null && normalizeProbeMac(parsed.baseMac) !== null
    && !baseMacMalformed && !baseMacConflict;
  if (macMalformed || macConflict) missing.push('mac');
  if (baseMacMalformed || baseMacConflict) missing.push('base-mac');
  if (!macValid && !baseMacValid && !missing.includes('mac') && !missing.includes('base-mac')) {
    missing.push('mac');
  }
  if (missing.length > 0) {
    return { verified: false, reason: 'flash-capacity-identity-unverified', missing };
  }
  return { verified: true, reason: null, missing: [] };
}

function liveIdentitySnapshotMatches({ session, identity, generation = null }) {
  let live = null;
  try {
    live = typeof session?.getIdentity === 'function' ? session.getIdentity() : null;
  } catch {
    return false;
  }
  if (live === null) return true; // 测试替身未提供身份实现时沿用窗口绑定结果。
  const expectedGeneration = Number.isInteger(generation) ? generation : identity.generation;
  return live.id === identity.id
    && String(live.path ?? '').toUpperCase() === String(identity.path ?? '').toUpperCase()
    && live.stableId === identity.stableId
    && live.state !== 'closed'
    && live.state !== 'disconnected'
    && live.generation === expectedGeneration;
}

/**
 * 所有物理子命令的统一提交口：先执行异步前置核验（含每个命令各自的目标绑定/身份复核），
 * 再同步调用 finalSubmit 复核并立即启动子进程，中间无 await。与 PR #9 的最终硬件入口
 * 保持同一语义；合并时把 beforeHardware/finalSubmit 包在同一 per-command 提交点。
 */
async function submitPhysicalCommand({ beforeSubmit = null, launch }) {
  let prepared = true;
  if (typeof beforeSubmit === 'function') prepared = await beforeSubmit();
  const allowed = prepared === true
    || (prepared !== null && typeof prepared === 'object' && prepared.ok === true);
  if (!allowed) {
    if (prepared !== null && typeof prepared === 'object' && prepared.result !== undefined) {
      return { blocked: prepared.result };
    }
    return { blocked: failure(DEVICE_WAIT_CODES.ambiguous, '物理命令提交前设备身份或端口发生变化，已中止') };
  }
  let final = { ok: true };
  if (prepared !== null && typeof prepared === 'object' && typeof prepared.finalSubmit === 'function') {
    final = prepared.finalSubmit();
    if (final?.ok !== true) {
      return {
        blocked: final?.result ?? failure(DEVICE_WAIT_CODES.ambiguous, '最终提交前设备身份或端口发生变化，已中止'),
      };
    }
  }
  // 同步调用 launch，确保从最终复核到 processRunner 启动之间没有异步间隙。
  try {
    return { result: await launch() };
  } catch (error) {
    return { thrown: error };
  }
}

/**
 * 同一烧录窗口内的物理命令提交守卫：异步部分复核锁摘要与身份；返回的 finalSubmit
 * 再同步复核一次，供 submitPhysicalCommand 在启动子进程前无 await 调用。
 */
function createWindowSubmitGuard({
  service,
  scope,
  session,
  identity,
  flash,
  planned,
  currentPlanDigest,
  isCancelled = null,
  cancelResult = null,
}) {
  const cancelledResultForGuard = () => (typeof cancelResult === 'function' ? cancelResult() : notExecutedCancelled());
  return (phase = 'preflight', executed = false) => async () => {
    const lock = lockCheckAgainst(service, {
      sessionId: identity.id, scope, planned, currentPlanDigest, phase, executed,
    });
    if (!lock.ok) return { ok: false, result: lock.result };
    if (typeof isCancelled === 'function' && isCancelled() === true) {
      return { ok: false, result: cancelledResultForGuard() };
    }
    if (!await identityStillMatches(session, identity, flash)) {
      return {
        ok: false,
        result: failure(DEVICE_WAIT_CODES.ambiguous, '异步准备完成后设备身份或端口发生变化，已中止'),
      };
    }
    return {
      ok: true,
      finalSubmit: () => {
        // 最后一个 await 之后、驱动启动之前同步复核：锁归属、实时身份快照、取消意图。
        const finalLock = lockCheckAgainst(service, {
          sessionId: identity.id, scope, planned, currentPlanDigest, phase, executed,
        });
        if (!finalLock.ok) return { ok: false, result: finalLock.result };
        const generation = typeof flash?.generation === 'number' ? flash.generation : identity.generation;
        if (!liveIdentitySnapshotMatches({ session, identity, generation })) {
          return {
            ok: false,
            result: failure(DEVICE_WAIT_CODES.ambiguous, '最终提交前设备身份或端口发生变化，已中止'),
          };
        }
        if (typeof isCancelled === 'function' && isCancelled() === true) {
          return { ok: false, result: cancelledResultForGuard() };
        }
        return { ok: true };
      },
    };
  };
}

function probeSummary(probe) {
  return {
    chip: probe.chip ?? null,
    mac: probe.mac ?? null,
    baseMac: probe.baseMac ?? null,
    flashSize: probe.flashSize ?? null,
    ...(probe.flashSizeBytes === undefined ? {} : { flashSizeBytes: probe.flashSizeBytes ?? null }),
    ...(probe.capacitySource === undefined ? {} : { capacitySource: probe.capacitySource }),
    ...(typeof probe.capacityVerified === 'boolean' ? { capacityVerified: probe.capacityVerified } : {}),
    ...(typeof probe.identityVerified === 'boolean' ? { identityVerified: probe.identityVerified } : {}),
    ...(probe.partial === true ? { partial: true } : {}),
    ...(probe.timedOut === true ? { timedOut: true } : {}),
    ...(typeof probe.capacityUnverifiedReason === 'string' ? { capacityUnverifiedReason: probe.capacityUnverifiedReason } : {}),
    ...(Array.isArray(probe.probeCommands) ? { probeCommands: [...probe.probeCommands] } : {}),
    ...(Number.isInteger(probe.probeProcesses) ? { probeProcesses: probe.probeProcesses } : {}),
    ...(Number.isFinite(probe.probeDurationMs) ? { probeDurationMs: probe.probeDurationMs } : {}),
    ...(typeof probe.commandStyle === 'string' ? { commandStyle: probe.commandStyle } : {}),
    ...(typeof probe.esptoolVersion === 'string' ? { esptoolVersion: probe.esptoolVersion } : {}),
  };
}

/**
 * 物理容量与写入范围保护：区分「映像布局（ELF/分区/声明配置）」与「芯片实际容量」。
 * 容量未知、未完整核验（timeout/部分结果/身份不可核验）或与声明冲突时拒绝写入，
 * 绝不按芯片最大容量猜测继续；BIN 的实际写入范围必须落在探测到的物理容量内。
 */
function physicalCapacityFailure({ prepared, converted, probe }) {
  const isElf = prepared?.format === 'elf' || converted !== null;
  const detectedBytes = Number.isSafeInteger(probe.flashSizeBytes) && probe.flashSizeBytes > 0
    ? probe.flashSizeBytes
    : parseFlashCapacityBytes(probe.flashSize);
  const detectedFlashSize = probe.flashSize ?? null;
  const probeFields = probeSummary({ ...probe, flashSizeBytes: detectedBytes ?? null });
  const writeOffsetText = isElf
    ? (converted?.offsetHex ?? converted?.planFields?.offset ?? converted?.fingerprint?.offset ?? null)
    : (prepared?.offset ?? null);
  const writeOffset = parseOffsetValue(writeOffsetText);
  const writeSize = isElf ? converted?.imageSize : prepared?.size;
  const declaredFlashSize = isElf
    ? (converted?.fingerprint?.flashParams?.flashSize ?? prepared?.elfTarget?.config?.flashSize ?? null)
    : (prepared?.flashParams?.flashSize ?? prepared?.fingerprint?.flashParams?.flashSize ?? null);
  const declaredFlashSizeBytes = isElf
    ? (prepared?.elfTarget?.config?.flashSizeBytes ?? parseFlashCapacityBytes(declaredFlashSize))
    : (prepared?.declaredFlashSizeBytes ?? parseFlashCapacityBytes(declaredFlashSize));
  const write = {
    offset: writeOffsetText,
    offsetBytes: writeOffset,
    size: Number.isSafeInteger(writeSize) ? writeSize : null,
  };
  if (!Number.isSafeInteger(detectedBytes) || detectedBytes <= 0) {
    const details = {
      reason: 'flash-capacity-not-reported',
      firmwareFormat: isElf ? 'elf' : 'bin',
      declaredFlashSize,
      declaredFlashSizeBytes,
      detectedFlashSize: null,
      detectedFlashSizeBytes: null,
      probe: probeFields,
      write,
    };
    return {
      ...notExecutedFailure(
        'flash/capacity-unknown',
        'Device did not report a physical flash capacity; refusing to write firmware',
        details,
        { probe: probeFields },
      ),
    };
  }
  if (probe.timedOut === true || probe.partial === true || probe.capacityVerified !== true
    || probe.identityVerified !== true) {
    const reason = probe.timedOut === true || probe.partial === true
      ? 'flash-capacity-probe-incomplete'
      : (probe.capacityUnverifiedReason ?? 'flash-capacity-identity-unverified');
    const details = {
      reason,
      firmwareFormat: isElf ? 'elf' : 'bin',
      declaredFlashSize,
      declaredFlashSizeBytes,
      detectedFlashSize,
      detectedFlashSizeBytes: detectedBytes,
      probe: probeFields,
      write,
    };
    return {
      ...notExecutedFailure(
        'flash/capacity-unverified',
        'Physical flash capacity was not completely verified; refusing to write firmware',
        details,
        { probe: probeFields },
      ),
    };
  }
  if (declaredFlashSizeBytes !== null && declaredFlashSizeBytes !== detectedBytes) {
    const details = {
      reason: 'declared-flash-size-conflicts-with-detected',
      firmwareFormat: isElf ? 'elf' : 'bin',
      declaredFlashSize,
      declaredFlashSizeBytes,
      detectedFlashSize,
      detectedFlashSizeBytes: detectedBytes,
      probe: probeFields,
      write,
    };
    return {
      ...notExecutedFailure(
        'flash/capacity-conflict',
        `Declared flash size ${declaredFlashSize ?? `${declaredFlashSizeBytes} bytes`} conflicts with detected physical flash size ${detectedFlashSize ?? `${detectedBytes} bytes`}`,
        details,
        { probe: probeFields },
      ),
    };
  }
  if (writeOffset !== null && Number.isSafeInteger(writeSize) && writeOffset + writeSize > detectedBytes) {
    const details = {
      reason: 'write-range-exceeds-detected-capacity',
      firmwareFormat: isElf ? 'elf' : 'bin',
      offset: writeOffsetText,
      offsetBytes: writeOffset,
      size: writeSize,
      flashSizeBytes: detectedBytes,
      detectedFlashSize,
      probe: probeFields,
      write,
    };
    return {
      ...notExecutedFailure(
        'flash/image-too-large',
        `${isElf ? 'ELF application image' : 'BIN'} write range ${writeOffsetText} + ${writeSize} bytes exceeds detected flash capacity ${detectedBytes} bytes (${detectedFlashSize ?? 'unknown'})`,
        details,
        { probe: probeFields },
      ),
    };
  }
  return null;
}

async function runProbe({
  args,
  processRunner,
  resolveEsptool,
  signal,
  output = null,
  beforeRun = null,
  beforeHardware = null,
  hardwareCheck = null,
  submitOptions = undefined,
  probeCapacity = false,
  expectedChip = null,
  now = Date.now,
}) {
  const port = args.portPath ?? args.activePort;
  if (port === null) return failure('flash/invalid-plan', 'probe requires portPath or an active session');
  const esptool = await resolveEsptoolSafe(resolveEsptool);
  if (esptool === null) return failure('flash/esptool-missing', 'esptool is not available');
  const commands = esptoolCommandsOf(esptool);
  const clock = typeof now === 'function' ? now : Date.now;
  const probeStartedAt = clock();
  const probeMeta = { commands: [], processes: 0 };
  const probeResult = await runProbeWithTool({
    args, processRunner, esptool, commands, signal, output, beforeRun, beforeHardware,
    hardwareCheck, submitOptions, probeCapacity, expectedChip, port, probeMeta,
    onOutput: (result, subcommand) => observeEsptoolResult(resolveEsptool, esptool, result, subcommand),
  });
  const elapsed = clock() - probeStartedAt;
  return {
    ...probeResult,
    probeCommands: [...probeMeta.commands],
    probeProcesses: probeMeta.processes,
    probeDurationMs: Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0,
    commandStyle: esptool.commandStyle ?? 'legacy',
    ...(typeof esptool.version === 'string' && esptool.version !== '' ? { esptoolVersion: esptool.version } : {}),
  };
}

async function runProbeWithTool({
  args,
  processRunner,
  esptool,
  commands,
  signal,
  output,
  beforeRun,
  beforeHardware,
  hardwareCheck,
  submitOptions,
  probeCapacity,
  expectedChip,
  port,
  probeMeta,
  onOutput = null,
}) {
  const runOne = async (subcommand) => {
    const fields = createProbeFieldScanner();
    // DOT-001：每个物理子命令都必须重新通过当前绑定/身份核验，再同步 finalSubmit 后启动。
    const submitted = await submitPhysicalCommand({
      beforeSubmit: typeof beforeRun === 'function' ? () => beforeRun(subcommand) : null,
      launch: () => runEsptool({
        processRunner,
        esptool,
        beforeHardware,
        hardwareCheck,
        submitOptions,
        extraArgs: ['--port', port, subcommand],
        signal,
        timeoutMs: args.timeoutMs,
        onStdout: output === null ? undefined : (text) => output(text),
        onStderr: output === null ? undefined : (text) => output(text),
        // F3：字段边流边提取，不依赖运行结束后还留着完整输出。
        observe: (text) => fields.push(text),
      }),
    });
    if (submitted.blocked !== undefined) return { blocked: submitted.blocked };
    if (submitted.thrown !== undefined) return { thrown: submitted.thrown };
    const result = submitted.result;
    probeMeta.commands.push(subcommand);
    if (result?.notStarted !== true) probeMeta.processes += 1;
    if (typeof onOutput === 'function') onOutput(result, subcommand);
    if (output !== null && result.stdoutStreamed === false && result.stdout !== '') output(result.stdout);
    if (output !== null && result.stderrStreamed === false && result.stderr !== '') output(result.stderr);
    // runner 没走回调、只回静态 stdout/stderr 时，把（有界的）返回串补进扫描器；与回填同口径。
    if (result.stdoutStreamed === false && result.stdout !== '') fields.push(result.stdout);
    if (result.stderrStreamed === false && result.stderr !== '') fields.push(result.stderr);
    return { result, parsed: fields.finish() };
  };

  // esptool v5 的 flash-id 在连接横幅里先输出 Chip type/MAC，再输出命令自身的
  // Detected flash size，因此一次物理连接即可同时保留芯片识别与容量证据，省掉
  // 旧 v4 需要 chip_id -> flash_id 的第二次连接/复位。仅当版本/能力已证实为 v5
  // 时走这条路径；未验证的一律保持旧双命令与跨进程身份核对。
  const singleFlashIdProbe = probeCapacity === true && commands.singleConnectionFlashProbe === true;
  const firstSubcommand = singleFlashIdProbe ? commands.flashId : commands.chipId;
  const first = await runOne(firstSubcommand);
  if (first.blocked !== undefined) return first.blocked;
  if (first.thrown !== undefined) {
    if (first.thrown?.authorizationDenied === true) throw first.thrown;
    return failure('flash/esptool-missing', first.thrown.message ?? String(first.thrown));
  }
  let result = first.result;
  let parsed = { ...first.parsed };
  let capacitySource = parsed.flashSize === null ? null : firstSubcommand;
  const firstIdentity = { chip: first.parsed.chip ?? null, mac: first.parsed.mac ?? null, baseMac: first.parsed.baseMac ?? null };
  let secondIdentity = null;
  let usedFlashId = false;
  let identityVerified = false;
  let capacityUnverifiedReason = null;
  let identityEvidenceMissing = [];

  // 真实 esptool v4.14 的 chip_id 只报告芯片/MAC，不含 Flash size；需要容量时
  // 在同一设备身份/烧录窗口内追加 flash_id，并解析 Detected flash size。第二个物理
  // 子命令重新过 finalSubmit，且跨进程核验 chip/MAC；任何部分/冲突/超时都不能
  // 作为可写容量证据，仍无容量时按 capacity-unknown 拒绝写入，绝不猜最大值。
  const chipAlreadyMismatched = typeof expectedChip === 'string' && expectedChip.trim() !== ''
    && parsed.chip !== null && !chipsMatch(parsed.chip, expectedChip);
  if (!singleFlashIdProbe && probeCapacity && parsed.flashSize === null && result.exitCode === 0
    && !result.timedOut && !result.aborted && !chipAlreadyMismatched) {
    const second = await runOne(commands.flashId);
    if (second.blocked !== undefined) return second.blocked;
    if (second.thrown?.authorizationDenied === true) throw second.thrown;
    if (second.thrown === undefined) {
      if (second.result.aborted) {
        return { ...failure('flash/aborted', 'esptool probe was aborted'), ...boundedProcess(second.result) };
      }
      usedFlashId = true;
      secondIdentity = { chip: second.parsed.chip ?? null, mac: second.parsed.mac ?? null, baseMac: second.parsed.baseMac ?? null };
      const identityCheck = crossCheckProbeIdentity(first.parsed, second.parsed);
      if (identityCheck.identityConflict) {
        const probeFields = {
          chip: firstIdentity.chip,
          mac: firstIdentity.mac,
          baseMac: firstIdentity.baseMac,
          flashSize: null,
          flashSizeBytes: null,
          capacitySource: null,
          capacityVerified: false,
          identityVerified: false,
          usableForWrite: false,
          probeEvidence: { first: firstIdentity, second: secondIdentity },
        };
        const mergedConflict = mergeProbeResults(result, second.result);
        const conflictMeta = mergedConflict.timedOut === true
          ? { timedOut: true, partial: true, capacityUnverifiedReason: 'flash-capacity-probe-incomplete' }
          : (mergedConflict.exitCode !== 0
            ? { partial: true, capacityUnverifiedReason: 'flash-capacity-probe-incomplete' }
            : {});
        return {
          ...failure(
            'flash/probe-identity-conflict',
            `Probe subcommands observed conflicting device identity (${identityCheck.conflicts.join(', ')})`,
            {
              details: {
                reason: 'probe-target-identity-conflict',
                first: firstIdentity,
                second: secondIdentity,
                conflicts: identityCheck.conflicts,
                probe: probeFields,
              },
              probe: probeFields,
            },
          ),
          exitCode: mergedConflict.exitCode,
          ...conflictMeta,
          ...boundedProcess(mergedConflict),
        };
      }
      if (second.result.timedOut) {
        result = mergeProbeResults(result, second.result);
        if (second.parsed.flashSize !== null) {
          parsed = { ...parsed, flashSize: second.parsed.flashSize };
          capacitySource = commands.flashId;
        }
        capacityUnverifiedReason = 'flash-capacity-probe-incomplete';
      } else if (second.result.exitCode === 0) {
        parsed = {
          chip: parsed.chip ?? second.parsed.chip,
          mac: parsed.mac ?? second.parsed.mac,
          baseMac: parsed.baseMac ?? second.parsed.baseMac,
          flashSize: parsed.flashSize ?? second.parsed.flashSize,
        };
        if (second.parsed.flashSize !== null) capacitySource = commands.flashId;
        result = mergeProbeResults(result, second.result);
        identityVerified = identityCheck.verified;
        identityEvidenceMissing = identityCheck.missing ?? [];
        if (!identityVerified) {
          capacityUnverifiedReason = identityCheck.reason ?? 'flash-capacity-identity-unverified';
        }
      } else {
        // 第二次探测非零退出：即使命令失败，也合并它已经输出的芯片/MAC/容量证据，
        // 并保留非零退出与 partial 语义，绝不再用第一次的 exitCode 0 冒充完整成功。
        parsed = {
          chip: parsed.chip ?? second.parsed.chip,
          mac: parsed.mac ?? second.parsed.mac,
          baseMac: parsed.baseMac ?? second.parsed.baseMac,
          flashSize: parsed.flashSize ?? second.parsed.flashSize,
        };
        if (second.parsed.flashSize !== null) capacitySource = commands.flashId;
        result = mergeProbeResults(result, second.result);
        identityEvidenceMissing = identityCheck.missing ?? [];
        capacityUnverifiedReason = 'flash-capacity-probe-incomplete';
      }
    }
  }

  const flashSizeBytes = parseFlashCapacityBytes(parsed.flashSize);
  const timedOut = result.timedOut === true;
  if (!timedOut && result.exitCode === 0) {
    if (singleFlashIdProbe) {
      // 单条 v5 flash-id：同一物理连接内的芯片/容量证据，无跨进程换板间隙；
      // 仍要求芯片名与完整 MAC/BASE MAC 都来自真实响应，缺任一必需字段都不授权写入。
      const singleIdentityCheck = verifySingleProbeIdentity(parsed);
      identityVerified = singleIdentityCheck.verified;
      identityEvidenceMissing = singleIdentityCheck.missing ?? [];
      if (!identityVerified) capacityUnverifiedReason = singleIdentityCheck.reason ?? 'flash-capacity-identity-unverified';
    } else if (!usedFlashId) {
      // 单条 chip_id 同时报告 chip 与容量：同一进程内证据，仍要求芯片字段可解析。
      identityVerified = parsed.chip !== null;
      if (flashSizeBytes !== null && !identityVerified) {
        capacityUnverifiedReason = 'flash-capacity-identity-unverified';
      }
    } else if (!identityVerified && capacityUnverifiedReason === null) {
      capacityUnverifiedReason = 'flash-capacity-identity-unverified';
    }
  }
  const capacityVerified = !timedOut && result.exitCode === 0 && result.aborted !== true
    && flashSizeBytes !== null && identityVerified;
  const usableForWrite = capacityVerified;
  const probeEvidence = usedFlashId
    ? { first: firstIdentity, second: secondIdentity, missing: identityEvidenceMissing }
    : (singleFlashIdProbe
      ? {
        singleProcess: true,
        command: commands.flashId,
        identity: firstIdentity,
        ...(identityEvidenceMissing.length > 0 ? { missing: identityEvidenceMissing } : {}),
      }
      : null);
  if (timedOut) {
    if (parsed.chip !== null) {
      return {
        ok: true,
        action: 'probe',
        port,
        chip: parsed.chip,
        mac: parsed.mac,
        baseMac: parsed.baseMac,
        flashSize: parsed.flashSize,
        flashSizeBytes,
        capacitySource,
        capacityVerified: false,
        identityVerified: false,
        usableForWrite: false,
        capacityUnverifiedReason: 'flash-capacity-probe-incomplete',
        ...(probeEvidence === null ? {} : { probeEvidence }),
        exitCode: result.exitCode,
        partial: true,
        timedOut: true,
        ...boundedProcess(result),
      };
    }
    return { ...failure('flash/timeout', 'esptool probe timed out without chip information'), ...boundedProcess(result) };
  }
  if (result.aborted) return { ...failure('flash/aborted', 'esptool probe was aborted'), ...boundedProcess(result) };
  if (result.exitCode !== 0) {
    const code = esptoolFailureCode(result, 'flash/probe-failed');
    // 非零退出仍可能已经输出了芯片/MAC/容量等部分证据；不要丢掉已解析字段，
    // 同时明确标为部分失败并保持不可写入，避免诊断与超时分支不一致。
    const hasPartialEvidence = parsed.chip !== null || parsed.mac !== null
      || parsed.baseMac !== null || parsed.flashSize !== null;
    return {
      ...failure(code, `esptool probe failed with exit code ${String(result.exitCode)}`),
      chip: parsed.chip,
      mac: parsed.mac,
      baseMac: parsed.baseMac,
      flashSize: parsed.flashSize,
      flashSizeBytes,
      capacitySource,
      capacityVerified: false,
      identityVerified: false,
      usableForWrite: false,
      ...(hasPartialEvidence ? { partial: true, capacityUnverifiedReason: 'flash-capacity-probe-incomplete' } : {}),
      ...(probeEvidence === null ? {} : { probeEvidence }),
      exitCode: result.exitCode,
      ...boundedProcess(result),
    };
  }

  return {
    ok: true,
    action: 'probe',
    port,
    chip: parsed.chip,
    mac: parsed.mac,
    baseMac: parsed.baseMac,
    flashSize: parsed.flashSize,
    flashSizeBytes,
    capacitySource,
    capacityVerified,
    identityVerified,
    usableForWrite,
    ...(capacityUnverifiedReason === null ? {} : { capacityUnverifiedReason }),
    ...(probeEvidence === null ? {} : { probeEvidence }),
    exitCode: result.exitCode,
    ...boundedProcess(result),
  };
}

function boundedProcess(result) {
  const stdout = outputTail(result.stdout);
  const stderr = outputTail(result.stderr);
  // 省略计数 = 外围 64 KiB 尾巴之外被省掉的 + 最终 8 KiB 回包尾巴之外被省掉的。
  // 两段不重叠：`result.stdout` 已经是外围尾巴（流式时），否则是 runner 给的完整串。
  const streamedOmitted = Number.isInteger(result.streamedOmittedChars) && result.streamedOmittedChars > 0
    ? result.streamedOmittedChars
    : 0;
  const streamedRetained = Number.isInteger(result.streamedRetainedChars) && result.streamedRetainedChars >= 0
    ? result.streamedRetainedChars
    : 0;
  const stdoutChars = typeof result.stdout === 'string' ? result.stdout.length : 0;
  const stderrChars = typeof result.stderr === 'string' ? result.stderr.length : 0;
  const responseOmitted = Math.max(0, stdoutChars - MAX_OUTPUT_BYTES) + Math.max(0, stderrChars - MAX_OUTPUT_BYTES);
  const omittedChars = streamedOmitted + responseOmitted;
  return {
    stdout: stdout.text,
    stderr: stderr.text,
    outputTruncated: stdout.truncated || stderr.truncated || omittedChars > 0,
    ...omittedChars > 0 ? { outputOmittedChars: omittedChars } : {},
    // 只在流式输出真的被外围裁掉时给出：调用方可核对"每个流最多留 64 KiB"。
    ...streamedOmitted > 0 ? { outputStreamRetainedChars: streamedRetained } : {},
  };
}

function workflowEvent(service, text, kind, scope, sessionId = null) {
  try {
    if (typeof service?.appendWorkflowEvent === 'function') {
      service.appendWorkflowEvent(text, kind, { scope, sessionId });
    }
  } catch {
    // Workflow annotations must never break the operation.
  }
}

async function runStandaloneProbe({ args, service, processRunner, resolveEsptool, signal, scope, cancelRequested, operationId, beforeHardware = null, now = Date.now, summaryContext = null }) {
  const cancelled = () => typeof cancelRequested === 'function' && cancelRequested() === true;
  if (cancelled()) return cancelledResult({ operationId, reason: 'caller' });
  const target = resolveTarget({ args, service, scope });
  if (!target.ok) return target.result;
  let { session, identity, port } = target;

  const online = await ensureDeviceOnline({
    session, info: null, identity, waitForDeviceMs: args.waitForDeviceMs, signal, service, scope,
  });
  if (!online.ok) return online.result;
  if (online.identity !== undefined) {
    session = online.session;
    identity = online.identity;
    port = online.port;
  }
  // 等待期间可能已经取消：把设备交还（resume）之前停在安全点，不进入 probe。
  if (cancelled()) return cancelledResult({ operationId, reason: 'caller' });

  // 等待后重新解析同一唯一可信身份与代次，绝不带旧端口继续。
  const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
  if (!live.ok) return live.result;
  if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
    || live.identity.generation !== identity.generation
    || (port !== null && live.port !== null && live.port.toUpperCase() !== port.toUpperCase())) {
    return failure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止探测');
  }
  if (summaryContext !== null && typeof summaryContext === 'object'
    && typeof identity.id === 'string' && identity.id !== '') {
    // 独立 probe 结果默认形状不带 sessionId；摘要从已验证目标会话生成回读引用。
    summaryContext.sessionId = identity.id;
  }
  const resolvedBaseline = resolveHardwareTarget({ service, scope, session, identity, port });
  if (!resolvedBaseline.ok) return targetUnavailableFailure(resolvedBaseline.reason);
  const targetBaseline = resolvedBaseline.expected;
  const probeBinding = operationBindingOf(service, identity.id, scope);
  if (probeBinding === null) {
    if (typeof identity.stableId !== 'string' || identity.stableId === '') {
      return failure(DEVICE_WAIT_CODES.ambiguous, '设备身份不确定，禁止烧录/擦除');
    }
    return lockVerdictFailure({ code: 'stale_session', reason: 'missing-binding' });
  }
  const probeDigest = () => planDigestOf({ action: 'probe', args: { portPath: port, expectedChip: args.expectedChip }, port });
  const probePlanned = { ...probeBinding, planDigest: probeDigest() };
  const probeLock = lockCheckAgainst(service, {
    sessionId: identity.id, scope, planned: probePlanned, currentPlanDigest: probeDigest, phase: 'preflight',
  });
  if (!probeLock.ok) return probeLock.result;

  try {
    return await withTargetPhysicalLock(service, identity.id, () => service.withFlashSuspended('probe', async (flash) => {
      if (cancelled()) return cancelledResult({ operationId, reason: 'caller' });
      const windowPlanned = {
        ...probePlanned,
        ...Number.isInteger(flash?.generation) ? { generation: flash.generation } : {},
      };
      if (!await identityStillMatches(session, identity, flash)) {
        return failure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止探测');
      }
      flash.event(`Probe plan ready: ${port}.`, 'plan');
      const probeSubmitGuard = createWindowSubmitGuard({
        service, scope, session, identity, flash, planned: windowPlanned, currentPlanDigest: probeDigest,
        isCancelled: () => cancelled() || signal?.aborted === true,
        cancelResult: () => cancelledResult({ operationId, reason: 'caller' }),
      });
      const result = await runProbe({
        args: { ...args, portPath: port, activePort: port },
        processRunner,
        resolveEsptool,
        signal,
        beforeHardware,
        submitOptions: { finalSubmit: true },
        hardwareCheck: hardwareCheckOf({
          action: 'probe',
          impacts: ['read'],
          resolve: () => resolveHardwareTarget({
            service, scope, session, identity, port,
            baseline: targetBaseline,
            expectedGeneration: Number.isInteger(flash?.generation) ? flash.generation : null,
          }),
        }),
        output: flash.output,
        probeCapacity: true,
        expectedChip: args.expectedChip,
        beforeRun: probeSubmitGuard('preflight', false),
        now,
      });
      if (!await identityStillMatches(session, identity, flash)) {
        const denied = failure(DEVICE_WAIT_CODES.ambiguous, '探测期间设备身份或端口发生变化，已中止', {
          details: { reason: 'identity-changed', action: 'probe', stage: 'probe' },
          executed: false, exitCode: null, verification: 'skipped',
        });
        return { ...denied, stage: 'probe', retry: { auto: false } };
      }
      if (resultIsDeviceLost(result)) {
        flash.markDeviceLost('烧录期间设备离线，等待重新出现');
      }
      flash.event(
        result.ok ? `Probe succeeded: ${result.chip ?? 'unknown chip'}.` : `Probe failed: ${result.error.code}.`,
        result.ok ? 'success' : 'failure',
      );
      return result;
    }, {
      scope,
      sessionId: identity.id,
      identity,
      planned: probePlanned,
      currentPlanDigest: probeDigest,
    }));
  } catch (error) {
    if (error?.authorizationDenied === true) {
      const reason = error?.details?.reason ?? 'authorization-revoked';
      const stage = error?.details?.stage ?? 'probe';
      const code = error?.code === 'device/busy' ? 'device/busy' : 'session/scope-required';
      const baseDetails = error?.code === 'device/busy' && error?.details !== null && typeof error?.details === 'object'
        ? { ...error.details, reason, action: 'probe', stage }
        : { reason, action: 'probe', stage };
      const denied = ensureNotExecutedShape(failure(code, error instanceof Error ? error.message : String(error), {
        details: baseDetails,
        executed: false, exitCode: null, verification: 'skipped',
      }));
      return { ...denied, stage, retry: { auto: false } };
    }
    const code = error?.code === 'session/not-found'
      ? 'session/not-found'
      : isLockFailureCode(error?.code) || codeInFamily(error?.code, ERROR_CODE_FAMILIES.device)
        ? error.code
        : 'flash/probe-failed';
    workflowEvent(service, `Probe failed: ${error instanceof Error ? error.message : String(error)}`, 'failure', scope, args.sessionId ?? null);
    const details = isLockFailureCode(code) && error?.details !== null && typeof error?.details === 'object'
      ? error.details
      : undefined;
    return failure(code, error instanceof Error ? error.message : String(error), details === undefined ? {} : { details });
  }
}

function isCancelled(exec) {
  return (typeof exec?.cancelRequested === 'function' && exec.cancelRequested() === true)
    || exec?.signal?.aborted === true;
}

function isLockFailureCode(code) {
  return code === 'stale_session' || code === 'outcome_unknown';
}

function mapThrownErrorCode(error) {
  if (error?.code === 'ENOENT') return 'flash/esptool-missing';
  if (error?.code === 'session/not-found') return 'session/not-found';
  // 锁内重验失配由 service/session 侧以 stale_session/outcome_unknown 抛出，必须原样保留，
  // 不能被兜底改成 flash/write-failed（调用方要靠它判断 stale 与是否可能已执行）。
  if (isLockFailureCode(error?.code)) return error.code;
  if (codeInFamily(error?.code, ERROR_CODE_FAMILIES.device)) return error.code;
  if (codeInFamily(error?.code, ERROR_CODE_FAMILIES.port)) return 'flash/port-busy';
  return 'flash/write-failed';
}

function ensureNotExecutedShape(result) {
  if (result === null || typeof result !== 'object') return result;
  if (typeof result.executed === 'boolean') {
    return {
      ...result,
      ...result.verification === undefined ? { verification: result.executed ? 'unknown' : 'skipped' } : {},
      ...result.exitCode === undefined ? { exitCode: null } : {},
    };
  }
  return {
    ...result,
    executed: false,
    processesStarted: result.processesStarted ?? 0,
    verification: result.verification ?? 'skipped',
    exitCode: result.exitCode ?? null,
    outcome: result.outcome ?? 'not-executed',
    retry: { auto: false },
  };
}

function verificationOf({ action, args, result, scanner }) {
  if (action !== 'flash') return 'skipped';
  if (args.verify === false) return 'skipped';
  if (result === undefined) return 'unknown';
  if (result.aborted === true || result.timedOut === true) {
    return scanner.seen() ? 'passed' : 'unknown';
  }
  if (result.exitCode !== 0) return 'failed';
  return scanner.finish() || scanner.seen() ? 'passed' : 'unknown';
}

async function performFlashAction({
  action,
  args,
  prepared,
  converted,
  baseline,
  service,
  processRunner,
  resolveEsptool,
  exec,
  startTime,
  now,
  scope,
  recordContext = null,
  fileSystem,
  timeline = null,
  records = null,
  preAllocatedFlashId = null,
  beforeHardware = null,
}) {
  // ② 解析目标：只接受显式 devSessionId。
  let target = baseline;
  if (target === null) {
    const resolved = await resolveOrPrepareTarget({ args, service, scope });
    if (!resolved.ok) return ensureNotExecutedShape(resolved.result);
    target = resolved;
  }
  if (recordContext !== null) {
    recordContext.sessionId = target.identity.id;
    recordContext.stableId = target.identity.stableId ?? null;
    recordContext.portAtStart = target.port ?? null;
    recordContext.operator = exec?.operator ?? recordContext.operator ?? null;
  }
  if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
  let { session, identity, port } = target;

  // 阻断 4：等上线后按已授权 SHA-256 复核原路径字节，并在独占窗口写前最后复核；
  // 任一阶段原路径被覆盖/替换/删除一律拒绝、零写、零设备调用。
  let authorizedImage = null;
  // ③ 等目标上线（事件驱动 + 节流扫描，最多 waitForDeviceMs）；等待期间换设备/冲突立即中止。
  const online = await ensureDeviceOnline({
    session,
    info: null,
    identity,
    waitForDeviceMs: args.waitForDeviceMs,
    signal: exec?.signal,
    service,
    scope,
    operationId: exec?.operationId,
  });
  if (!online.ok) {
    const blocked = attachDeviceAxis(ensureNotExecutedShape(online.result), {
      session,
      portAtStart: port,
      sessionId: identity.id,
    });
    workflowEvent(service, `${action} blocked: ${blocked.error?.message ?? 'device not online'}`, 'failure', scope, identity.id);
    return blocked;
  }
  if (online.identity !== undefined) {
    session = online.session;
    identity = online.identity;
    port = online.port;
  }
  if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);

  const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
  if (!live.ok) return ensureNotExecutedShape(live.result);
  if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
    || (port !== null && live.port !== null && live.port.toUpperCase() !== port.toUpperCase())
    || live.identity.state === 'closed' || live.identity.state === 'disconnected') {
    return notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止烧录');
  }
  // 等待上线期间目录枚举恢复可能递增代次；以复核后的当前代次作为独占窗口基准。
  session = live.session;
  identity = live.identity;
  port = live.port;
  const confirmedPort = port ?? live.port;
  if (confirmedPort === null) {
    return notExecutedFailure('flash/invalid-plan', `${action} requires an active serial session with a path`);
  }
  const operationArgs = { ...args, portPath: confirmedPort };
  const portAtStart = confirmedPort;
  if (recordContext !== null) {
    recordContext.sessionId = identity.id;
    recordContext.stableId = identity.stableId ?? null;
    recordContext.portAtStart = portAtStart;
  }
  // 操作计划绑定真实注册表：targetDeviceId + channelId + generation 与计划摘要一起进入锁内重验。
  const lockedBinding = operationBindingOf(service, identity.id, scope);
  if (recordContext !== null && lockedBinding !== null) {
    recordContext.channelId = lockedBinding.channelId ?? null;
    recordContext.targetDeviceId = lockedBinding.targetDeviceId ?? null;
  }
  if (lockedBinding === null) {
    if (typeof identity.stableId !== 'string' || identity.stableId === '') {
      return ensureNotExecutedShape(notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '设备身份不确定，禁止烧录/擦除'));
    }
    return lockVerdictFailure({ code: 'stale_session', reason: 'missing-binding' });
  }
  const resolvedTargetBaseline = resolveHardwareTarget({ service, scope, session, identity, port: confirmedPort });
  if (!resolvedTargetBaseline.ok) return ensureNotExecutedShape(targetUnavailableFailure(resolvedTargetBaseline.reason));
  const targetBaseline = resolvedTargetBaseline.expected;
  const preliminaryPlanDigest = () => planDigestOf({
    action, args: operationArgs, prepared, converted, port: confirmedPort,
  });
  const preliminaryDigest = preliminaryPlanDigest();
  const preliminaryPlanned = { ...lockedBinding, planDigest: preliminaryDigest };
  const initialLock = lockCheckAgainst(service, {
    sessionId: identity.id, scope, planned: preliminaryPlanned,
    currentPlanDigest: preliminaryPlanDigest, phase: 'preflight',
  });
  if (!initialLock.ok) return ensureNotExecutedShape(initialLock.result);

  const esptool = await resolveEsptoolSafe(resolveEsptool);
  if (esptool === null) {
    workflowEvent(service, `${action} failed: esptool is not available.`, 'failure', scope, identity.id);
    return notExecutedFailure('flash/esptool-missing', 'esptool is not available');
  }
  const esptoolCommands = esptoolCommandsOf(esptool);
  if (action === 'flash' && args.verify === false && esptool.supportsVerify === false) {
    workflowEvent(service, `${action} failed: esptool does not support --verify; verify:false cannot be honored`, 'failure', scope, identity.id);
    return notExecutedFailure('flash/invalid-plan', 'esptool does not support --verify; verify:false cannot be honored');
  }
  // 异步解析 esptool 之后、进入独占窗口之前按完整操作绑定重核（含 generation 与计划摘要）。
  const afterResolve = recheckSameTarget({
    target: { session, identity, port: port },
    service,
    scope,
    planned: preliminaryPlanned,
    currentPlanDigest: preliminaryPlanDigest,
    phase: 'preflight',
  });
  if (!afterResolve.ok) return ensureNotExecutedShape(afterResolve.result);

  let plan;
  let execPlan;
  if (action === 'flash') {
    const authorized = converted !== null
      ? { path: converted.imagePath, sha256: converted.imageSha256, size: converted.imageSize }
      : { path: prepared.path, sha256: prepared.sha256, size: prepared.size };
    const liveCheck = await readFirmware(fileSystem, authorized.path);
    if (!liveCheck.ok || liveCheck.value.sha256 !== authorized.sha256 || liveCheck.value.size !== authorized.size) {
      return ensureNotExecutedShape(notExecutedFailure('flash/firmware-mismatch', 'Authorized image changed before execution'));
    }
    // DOT-002：立即把已核验字节物化为独占不可变快照，驱动只消费该快照，
    // 同时在提交前复核源文件与快照哈希均未变化。
    let snapshotMaterialized = null;
    try {
      snapshotMaterialized = await materializeVerifiedImage({
        fileSystem: undefined, buffer: liveCheck.value.buffer, sha256: authorized.sha256, size: authorized.size,
      });
      const verifiedSnapshot = await readFirmware(nodeFsAdapter, snapshotMaterialized.path);
      if (!verifiedSnapshot.ok || verifiedSnapshot.value.sha256 !== authorized.sha256
        || verifiedSnapshot.value.size !== authorized.size) {
        await snapshotMaterialized.cleanup();
        return ensureNotExecutedShape(notExecutedFailure('flash/firmware-mismatch', 'Immutable firmware snapshot verification failed'));
      }
    } catch {
      if (snapshotMaterialized !== null) await snapshotMaterialized.cleanup();
      return ensureNotExecutedShape(notExecutedFailure('flash/firmware-mismatch', 'Cannot materialize immutable firmware snapshot'));
    }
    authorizedImage = { ...authorized, sourcePath: authorized.path, snapshotPath: snapshotMaterialized.path, snapshotCleanup: snapshotMaterialized.cleanup };
    const built = await buildPlan({
      args: operationArgs,
      fileSystem: undefined,
      identity,
      port: confirmedPort,
      prepared,
      converted,
      esptool,
    });
    if (!built.ok) return ensureNotExecutedShape(built.result);
    plan = built.value.plan;
    execPlan = { ...built.value.exec, writeFile: snapshotMaterialized.path };
    workflowEvent(
      service,
      execPlan.format === 'elf'
        ? `Flash plan ready: ELF ${plan.sourceElfSha256} -> image ${plan.imageSha256} (${plan.imageSize} bytes) to ${plan.port} at ${plan.offset} with ${plan.chip}.`
        : `Flash plan ready: ${plan.firmwarePath} (${plan.size} bytes, SHA-256 ${plan.sha256}) to ${plan.port} at ${plan.offset} with ${plan.chip}.`,
      'plan',
      scope,
      identity.id,
    );
  } else {
    plan = {
      port: confirmedPort,
      chip: args.expectedChip ?? 'esp32',
      baudRate: args.baudRate,
      offset: null,
      verify: args.verify,
    };
    execPlan = { format: 'erase', offset: null, chip: plan.chip, baudRate: plan.baudRate, verify: args.verify };
    workflowEvent(service, `Erase plan ready: ${confirmedPort} with ${plan.chip} at ${plan.baudRate} baud.`, 'plan', scope, identity.id);
  }
  const currentPlanDigest = () => planDigestOf({ action, plan, execPlan, port: confirmedPort });
  const planned = { ...lockedBinding, planDigest: currentPlanDigest() };
  const preWindowLock = lockCheckAgainst(service, {
    sessionId: identity.id, scope, planned, currentPlanDigest, phase: 'preflight',
  });
  if (!preWindowLock.ok) return ensureNotExecutedShape(preWindowLock.result);

  let commandExecuted = false;
  try {
    let flashResult = null;
    try {
    flashResult = await service.withFlashSuspended(action, async (flash) => {
      let operationResult = null;
      if (isCancelled(exec)) {
        return notExecutedCancelled(exec?.operationId);
      }
      // 烧录窗口自身 suspend 会推进会话 generation；窗口内以窗口基准代次核对绑定，
      // 计划到窗口前的代次变化已在 preWindowLock/服务锁内检查拦截。
      const windowPlanned = {
        ...planned,
        ...Number.isInteger(flash?.generation) ? { generation: flash.generation } : {},
      };
      const windowLock = lockCheckAgainst(service, {
        sessionId: identity.id, scope, planned: windowPlanned, currentPlanDigest, phase: 'preflight',
      });
      if (!windowLock.ok) return windowLock.result;
      if (!await identityStillMatches(session, identity, flash)) {
        return notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止');
      }

      if (args.expectedChip !== null) {
        flash.event(`${action} will verify expected chip ${args.expectedChip} while suspended.`, 'start');
      } else if (action === 'flash') {
        flash.event(`${action} will probe chip and physical flash capacity while suspended.`, 'start');
      }

      let canWrite = true;
      if (!await identityStillMatches(session, identity, flash)) {
        operationResult = failure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止');
        flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
        canWrite = false;
      }

      const windowSubmitGuard = createWindowSubmitGuard({
        service, scope, session, identity, flash, planned: windowPlanned, currentPlanDigest,
        isCancelled: () => isCancelled(exec),
        cancelResult: () => notExecutedCancelled(exec?.operationId),
      });
      let probeExecuted = false;
      let matchedProbe = null;
      // 写入（flash）必须探测芯片与实际物理容量；擦除保持原有 expectedChip 条件探测。
      const shouldProbe = action === 'flash' || args.expectedChip !== null;
      if (canWrite && shouldProbe) {
        const expectedChipForCheck = args.expectedChip !== null
          ? args.expectedChip
          : (action === 'flash'
            ? (converted?.fingerprint?.chip ?? prepared?.chip ?? null)
            : null);
        const probe = await withTargetPhysicalLock(service, identity.id, () => runProbe({
          args: { ...operationArgs, activePort: confirmedPort },
          processRunner,
          resolveEsptool,
          signal: exec?.signal,
          beforeHardware,
          submitOptions: { finalSubmit: true },
          hardwareCheck: hardwareCheckOf({
            action: 'probe',
            impacts: ['read'],
            resolve: () => {
              const targetResolved = resolveHardwareTarget({
                service, scope, session, identity, port: confirmedPort,
                baseline: targetBaseline,
                expectedGeneration: Number.isInteger(flash?.generation) ? flash.generation : null,
              });
              if (!targetResolved.ok) return { deniedReason: targetResolved.reason };
              const imageSourceCheck = authorizedImage === null ? null : makeImageSourceCheck({
                fileSystem, sourcePath: authorizedImage.sourcePath, expectedSha256: authorizedImage.sha256,
                expectedSize: authorizedImage.size, materialized: { path: authorizedImage.snapshotPath },
              });
              return { ...targetResolved, ...(imageSourceCheck !== null ? { checkImage: imageSourceCheck } : {}) };
            },
          }),

          output: flash.output,
          probeCapacity: action === 'flash',
          expectedChip: expectedChipForCheck,
          // 每个物理子命令（chip-id/chip_id 与后续 flash-id/flash_id）都会各自调用一次并经过同步 finalSubmit。
          beforeRun: windowSubmitGuard('preflight', false),
          now,
        }));
        if (!probe.ok) {
          operationResult = probe;
          if (resultIsDeviceLost(probe)) flash.markDeviceLost('烧录期间设备离线，等待重新出现');
          flash.event(`${action} failed: ${probe.error.message}`, 'failure');
          canWrite = false;
        } else if (expectedChipForCheck !== null && !chipsMatch(probe.chip, expectedChipForCheck)) {
          const probeFields = probeSummary(probe);
          const details = {
            reason: 'detected-chip-mismatch',
            expectedChip: normalizeChipName(expectedChipForCheck),
            detectedChip: probe.chip ?? null,
            probe: probeFields,
          };
          operationResult = notExecutedFailure(
            'flash/chip-mismatch',
            `Expected chip ${expectedChipForCheck}, detected ${probe.chip ?? 'unknown'}`,
            details,
            { probe: probeFields },
          );
          flash.event(
            `${action} blocked: expected chip ${expectedChipForCheck}, detected ${probe.chip ?? 'unknown'}.`,
            'failure',
          );
          canWrite = false;
        } else if (action === 'flash') {
          const capacityFailure = physicalCapacityFailure({ prepared, converted, probe });
          if (capacityFailure !== null) {
            operationResult = capacityFailure;
            flash.event(`${action} blocked: ${capacityFailure.error.message}`, 'failure');
            canWrite = false;
          } else {
            // esptool 已实际执行过 chip-id/chip_id / flash-id/flash_id 探测：此后锁内失配属于执行后失配。
            probeExecuted = true;
            matchedProbe = probe;
            flash.event(`Chip probe matched ${probe.chip ?? 'unknown'}, flash capacity ${probe.flashSize ?? 'unknown'}.`, 'probe');
          }
        } else {
          // esptool 已实际执行过 chip-id/chip_id 探测：此后锁内失配属于执行后失配。
          probeExecuted = true;
          matchedProbe = probe;
          flash.event(`Chip probe matched ${probe.chip}.`, 'probe');
        }
      }

      if (canWrite) {
        const afterProbeLock = lockCheckAgainst(service, {
          sessionId: identity.id, scope, planned: windowPlanned, currentPlanDigest,
          phase: probeExecuted ? 'observing' : 'preflight',
          executed: probeExecuted,
        });
        if (!afterProbeLock.ok) {
          operationResult = afterProbeLock.result;
          flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
          canWrite = false;
        } else if (!await identityStillMatches(session, identity, flash)) {
          operationResult = failure(DEVICE_WAIT_CODES.ambiguous, '芯片探测后设备身份或端口发生变化，已中止写入');
          flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
          canWrite = false;
        }
      }

      if (canWrite && isCancelled(exec)) {
        operationResult = notExecutedCancelled(exec?.operationId);
        flash.event(`${action} cancelled before writing (safe point).`, 'failure');
        canWrite = false;
      }

      if (canWrite && action === 'flash' && authorizedImage !== null) {
        const last = await readFirmware(fileSystem, authorizedImage.path);
        if (!last.ok || last.value.sha256 !== authorizedImage.sha256 || last.value.size !== authorizedImage.size) {
          operationResult = notExecutedFailure('flash/firmware-mismatch', 'Authorized image changed before execution');
          flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
          canWrite = false;
        }
      }

      if (canWrite) {
        const commandArgs = action === 'flash'
          ? [...esptool.args, '--chip', execPlan.chip, '--port', confirmedPort, '--baud', String(execPlan.baudRate), esptoolCommands.writeFlash,
              execPlan.offset, execPlan.writeFile]
          : [...esptool.args, '--chip', execPlan.chip, '--port', confirmedPort, '--baud', String(execPlan.baudRate), esptoolCommands.eraseFlash];
        const grammar = checkEsptoolArgvOrder(commandArgs);
        if (!grammar.ok) {
          operationResult = notExecutedFailure('flash/invalid-plan', `invalid esptool argv: ${grammar.message}`);
          flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
          canWrite = false;
        }

        const scanner = createVerificationScanner();
        let result;
        let commandStarted = false;
        const checkImageSource = authorizedImage === null ? null : makeImageSourceCheck({
          fileSystem, sourcePath: authorizedImage.sourcePath, expectedSha256: authorizedImage.sha256,
          expectedSize: authorizedImage.size, materialized: { path: authorizedImage.snapshotPath },
        });
        try {
          commandStarted = true;
          const submitted = await withTargetPhysicalLock(service, identity.id, () => submitPhysicalCommand({
            beforeSubmit: windowSubmitGuard(probeExecuted ? 'observing' : 'preflight', probeExecuted),
            launch: () => runEsptool({
              processRunner,
              esptool,
              beforeHardware,
              submitOptions: { finalSubmit: true, ...(checkImageSource !== null ? { checkImage: checkImageSource } : {}) },
              hardwareCheck: hardwareCheckOf({
                action,
                impacts: action === 'flash' && args.resetAfter === 'hard' ? ['write', 'reset'] : ['write'],
                contextAction: action === 'flash' && args.resetAfter === 'hard' ? 'flash:hard-reset' : null,
                resolve: () => {
                  const targetResolved = resolveHardwareTarget({
                    service, scope, session, identity, port: confirmedPort,
                    baseline: targetBaseline,
                    expectedGeneration: Number.isInteger(flash?.generation) ? flash.generation : null,
                  });
                  if (!targetResolved.ok) return { deniedReason: targetResolved.reason };
                  return { ...targetResolved, ...(checkImageSource !== null ? { checkImage: checkImageSource } : {}) };
                },
              }),
              extraArgs: commandArgs.slice(esptool.args.length),
              signal: exec?.signal,
              timeoutMs: args.timeoutMs,
              onStdout: (text) => {
                scanner.push(text);
                flash.output(text);
              },
              onStderr: (text) => {
                scanner.push(text);
                flash.output(text);
              },
            }),
          }));
          if (submitted.blocked !== undefined) {
            commandStarted = false;
            operationResult = ensureNotExecutedShape(submitted.blocked);
            flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
          } else if (submitted.thrown !== undefined) {
            throw submitted.thrown;
          } else {
            result = submitted.result;
            observeEsptoolResult(
              resolveEsptool,
              esptool,
              result,
              action === 'flash' ? esptoolCommands.writeFlash : esptoolCommands.eraseFlash,
            );
          }
        } catch (error) {
          if (error?.authorizationDenied === true) throw error;
          const notFound = error?.code === 'ENOENT';
          commandExecuted = commandStarted && !notFound;
          const reason = notFound ? 'esptool-missing' : (error?.details?.reason ?? 'write-failed');
          operationResult = ensureNotExecutedShape(failure(
            notFound ? 'flash/esptool-missing' : 'flash/write-failed',
            error instanceof Error ? error.message : String(error),
            { executed: commandExecuted, exitCode: null, details: { reason, stage: 'write' } },
          ));
          operationResult = { ...operationResult, stage: 'write' };
          flash.event(`${action} failed: ${operationResult.error.message}`, 'failure');
        }

        if (result !== undefined) {
          const notSpawned = result.errorCode === 'ENOENT'
            || result.notStarted === true
            || (result.exitCode === null && !result.timedOut && !result.aborted && isEsptoolMissing(result));
          const executed = commandStarted && !notSpawned;
          commandExecuted = executed;
          if (result.stdoutStreamed === false && result.stdout !== '') {
            scanner.push(result.stdout);
            flash.output(result.stdout);
          }
          if (result.stderrStreamed === false && result.stderr !== '') {
            scanner.push(result.stderr);
            flash.output(result.stderr);
          }

          const bounded = boundedProcess(result);
          const exitCode = result.exitCode ?? null;
          const verification = executed ? verificationOf({ action, args, result, scanner }) : 'skipped';
          const baseExec = { executed, exitCode, verification, ...bounded, durationMs: now() - startTime };
          if (result.timedOut) {
            operationResult = failure('flash/timeout', 'esptool operation timed out', baseExec);
          } else if (result.aborted) {
            operationResult = failure('flash/aborted', 'esptool operation was aborted', baseExec);
          } else if (result.exitCode !== 0) {
            const code = esptoolFailureCode(result, 'flash/write-failed');
            operationResult = failure(code, `esptool exited with code ${String(result.exitCode)}`, baseExec);
          } else {
            operationResult = {
              ok: true,
              action,
              sessionId: identity.id,
              plan,
              port: confirmedPort,
              ...baseExec,
              ...execPlan.fingerprint === undefined ? {} : { fingerprint: execPlan.fingerprint },
              ...execPlan.format === 'elf' ? {
                format: 'elf',
                firmware: execPlan.fingerprint,
                sourceElfSha256: plan.sourceElfSha256,
                sourceElfSize: plan.sourceElfSize,
                ...(plan.sourceElfProvenance ? { sourceElfProvenance: plan.sourceElfProvenance } : {}),
                imageSha256: plan.imageSha256,
                imageSize: plan.imageSize,
                offset: execPlan.offset,
                size: execPlan.imageSize,
                sha256: execPlan.imageSha256,
                writes: plan.writes,
                partition: plan.partition,
                flashParams: plan.flashParams,
                mapping: plan.mapping,
                conversion: execPlan.conversion,
              } : {
                ...(plan.partition ? { partition: plan.partition } : {}),
                ...(plan.flashParams ? { flashParams: plan.flashParams } : {}),
                ...(plan.mapping ? { mapping: plan.mapping } : {}),
                ...(plan.sourceElfSha256 ? { sourceElfSha256: plan.sourceElfSha256, sourceElfSize: plan.sourceElfSize } : {}),
                ...(plan.declaredSourceElf ? { declaredSourceElf: plan.declaredSourceElf } : {}),
                ...(plan.sourceElfProvenance ? { sourceElfProvenance: plan.sourceElfProvenance } : {}),
                ...(plan.generator ? { generator: plan.generator } : {}),
                ...(plan.provenance ? { provenance: plan.provenance } : {}),
              },
            };
          }
          if (matchedProbe !== null) {
            operationResult = { ...operationResult, probe: probeSummary(matchedProbe) };
          }

          if (resultIsDeviceLost(operationResult) || isDeviceLostOutput(`${result.stdout}\n${result.stderr}`)) {
            if (!operationResult.ok && operationResult.error.code !== 'flash/device-lost') {
              operationResult = { ...operationResult, error: { ...operationResult.error, code: 'flash/device-lost' } };
            }
            flash.markDeviceLost('烧录期间设备离线，等待重新出现');
          }
          flash.event(
            operationResult.ok
              ? `${action} succeeded (exit code ${String(result.exitCode)}).`
              : `${action} failed: ${operationResult.error.code}.`,
            operationResult.ok ? 'success' : 'failure',
          );
        }
      }

      return operationResult ?? notExecutedFailure('flash/write-failed', 'Flash operation did not complete');
    }, {
      scope,
      sessionId: identity.id,
      identity,
      resumeTimeoutMs: args.resumeTimeoutMs,
      planned,
      currentPlanDigest,
    });
    } finally {
      if (authorizedImage !== null && typeof authorizedImage.snapshotCleanup === 'function') {
        await authorizedImage.snapshotCleanup();
      }
    }

    let result = ensureNotExecutedShape(flashResult);
    if (result?.executed !== true && result?.ok === false && typeof result.stage !== 'string') {
      result = { ...result, stage: result.error?.details?.stage ?? (action === 'erase' ? 'erase' : 'write') };
    }
    if (result.executed === true) {
      result = await finalizeFlashResult({
        result,
        session,
        waitForDeviceMs: args.waitForDeviceMs,
        signal: exec?.signal,
      });
    }
    result = attachDeviceAxis(result, { session, portAtStart, sessionId: identity.id });

    // 烧录动作本身结束即先落 flash 结果与时间线 flash 事件（早于 resetAfter 产生的 reset/boot），
    // 保证事件顺序 flash → reset → boot，且 flash 事件沿用烧录期 bootEpoch（reset 之后才推进）。
    // 先结算执行轴 outcome/retry，保证落盘的 FlashRecord 与时间线 flash 事件 outcome 准确。
    const earlyOutcome = typeof result.outcome === 'string'
      ? result.outcome
      : overallOutcomeOf({
        executed: result.executed === true,
        exitCode: result.exitCode ?? null,
        verification: result.verification,
        device: result.device,
      });
    result = { ...result, outcome: earlyOutcome, retry: { auto: false } };
    const effectiveFlashId = preAllocatedFlashId ?? `flash-${randomUUID()}`;
    if (records !== null && recordContext.recorded !== true) {
      result = await recordFlashOutcome({
        records,
        service,
        values: args,
        scope,
        result,
        startTime,
        now,
        prepared,
        converted,
        recordContext: { ...recordContext, preAllocatedFlashId: effectiveFlashId },
        timeline,
        flashId: effectiveFlashId,
      });
      recordContext.recorded = true;
      recordContext.recordedFlashId = result.flashId ?? effectiveFlashId;
    }
    const flashLinkId = recordContext.recordedFlashId ?? result.flashId ?? effectiveFlashId;

    // ⑦ 独立复位（可选）+ 先挂监听再复位再收启动日志。
    if (args.resetAfter === 'hard' && result.executed === true) {
      // DOT-002：写成功后烧录窗口锁已释放；禁止沿用旧 lockedBinding/session，必须重新从
      // 可信会话登记解析同一稳定目标并完整比对，再由 Host 活体回调在审计等待后复核。
      const resetTarget = resolveTarget({ args: { sessionId: identity.id, portPath: portAtStart }, service, scope });
      let resetTargetResolved;
      if (!resetTarget.ok) {
        resetTargetResolved = { ok: false, reason: 'binding-mismatch' };
      } else {
        const freshIdentity = resetTarget.identity;
        const freshPort = normalizePortPath(freshIdentity?.path ?? resetTarget.port);
        if (freshIdentity?.id !== identity.id
          || freshIdentity?.stableId !== identity.stableId
          || freshPort === null
          || portAtStart === null
          || freshPort.toUpperCase() !== portAtStart.toUpperCase()) {
          resetTargetResolved = { ok: false, reason: 'binding-mismatch' };
        } else {
          resetTargetResolved = resolveHardwareTarget({
            service, scope, session: resetTarget.session, identity: freshIdentity, port: freshPort,
            baseline: targetBaseline, expectedState: 'connected',
          });
        }
      }
      const resetSession = resetTarget.ok ? resetTarget.session : session;
      const resetIdentity = resetTarget.ok ? resetTarget.identity : identity;
      const onResetApplied = (partialReset) => {
        if (timeline === null || typeof timeline.recordResetResult !== 'function') return;
        try {
          void Promise.resolve(timeline.recordResetResult({
            scope,
            sessionId: identity.id,
            port: portAtStart,
            stableId: identity.stableId ?? null,
            reset: partialReset,
            flashId: flashLinkId,
            at: now(),
          })).catch(() => {});
        } catch {
          // Timeline recording must never change the flash outcome.
        }
      };
      const { reset, bootLog } = await resetAndCaptureBootLog({
        session: resetSession,
        service,
        scope,
        sessionId: identity.id,
        portAtStart,
        resetTimeoutMs: args.resetTimeoutMs,
        bootLogMs: args.bootLogMs,
        signal: exec?.signal,
        reason: 'resetAfter',
        onResetApplied,
        flashId: flashLinkId,
        timeline,
        beforeHardware,
        hardwareCheck: resetTargetResolved.ok
          ? hardwareCheckOf({
            action: 'reset',
            impacts: ['reset'],
            resolve: () => resolveHardwareTarget({
              service, scope, session: resetSession, identity: resetIdentity, port: portAtStart,
              baseline: targetBaseline, expectedState: 'connected',
            }),
          })
          : () => ({ deniedReason: resetTargetResolved.reason }),
      });
      if (reset.applied === true && timeline !== null && typeof timeline.recordBootLogGap === 'function') {
        try {
          await timeline.recordBootLogGap({
            scope,
            sessionId: identity.id,
            port: portAtStart,
            stableId: identity.stableId ?? null,
            bootLog,
            flashId: flashLinkId,
            at: now(),
          });
        } catch {
          // Timeline gap recording is best effort.
        }
      }
      result = { ...result, reset, bootLog };
      if (reset.recovered === false && reset.targetReason !== undefined) {
        const reason = reset.targetReason === 'ambiguous' || reset.targetReason === 'identity-changed'
          ? 'identity-ambiguous'
          : reset.targetReason === 'scan-failed' || reset.targetReason === 'unverified' || reset.targetReason === 'weak'
            ? 'catalog-scan-failed'
            : reset.targetReason === 'offline'
              ? 'device-offline'
              : (result.sessionRecovery?.reason ?? 'recovery-unverified');
        result = { ...result, sessionRecovery: { ...(result.sessionRecovery ?? describeSessionRecovery(session, reason)), reason } };
      }
      result = attachDeviceAxis(result, { session, portAtStart, sessionId: identity.id });
      result = { ...result, deviceRecovery: { ...result.deviceRecovery, recovered: result.deviceRecovery.recovered === true && reset.recovered === true } };
    }
    const outcome = overallOutcomeOf({
      executed: result.executed === true,
      exitCode: result.exitCode ?? null,
      verification: result.verification,
      device: result.device,
    });
    result = { ...result, outcome, retry: { auto: false } };
    return result;
  } catch (error) {
    if (error?.authorizationDenied === true) {
      const stage = typeof error?.details?.stage === 'string' && error.details.stage !== ''
        ? error.details.stage
        : stageOfAction(action);
      const code = error?.code === 'device/busy' ? 'device/busy' : 'session/scope-required';
      const baseDetails = error?.code === 'device/busy' && error?.details !== null && typeof error?.details === 'object'
        ? { ...error.details, reason: error.details?.reason ?? 'authorization-revoked', action, stage }
        : { reason: error.details?.reason ?? 'authorization-revoked', action, stage };
      const denied = ensureNotExecutedShape(failure(code, error.message, {
        details: baseDetails,
        executed: false, exitCode: null, verification: 'skipped',
      }));
      return { ...denied, stage, retry: { auto: false } };
    }
    const code = mapThrownErrorCode(error);
    const executed = commandExecuted === true || code === 'outcome_unknown';
    const details = isLockFailureCode(code) && error?.details !== null && typeof error?.details === 'object'
      ? error.details
      : undefined;
    workflowEvent(service, `${action} failed: ${error instanceof Error ? error.message : String(error)}`, 'failure', scope, identity.id);
    const result = ensureNotExecutedShape(failure(
      code,
      error instanceof Error ? error.message : String(error),
      {
        executed,
        ...(details === undefined ? {} : { details }),
        ...(executed ? { outcome: 'unknown', verification: 'unknown', exitCode: null } : {}),
      },
    ));
    const attached = attachDeviceAxis(result, { session, portAtStart, sessionId: identity.id });
    const outcome = typeof attached.outcome === 'string'
      ? attached.outcome
      : overallOutcomeOf({
        executed: attached.executed === true,
        exitCode: attached.exitCode ?? null,
        verification: attached.verification,
        device: attached.device,
      });
    return {
      ...attached,
      outcome,
      retry: { auto: false },
    };
  }
}

/** 单飞拒绝的码：§4.4 C 烧录的"单飞：同时只允许一个烧录（现有约束）"。 */
const FLASH_BUSY_CODE = 'flash/port-busy';

function elfPathsOf(firmware, converted) {
  const paths = new Set();
  const add = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return;
    const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normalized !== '/' && normalized !== '' && !/^[A-Za-z]:$/.test(normalized)) paths.add(normalized);
  };
  add(firmware?.path);
  add(firmware?.layout?.partitionTablePath);
  add(firmware?.sourceElf?.path);
  add(converted?.imagePath);
  const target = firmware?.elfTarget;
  if (target !== null && typeof target === 'object') {
    add(target.elfPath);
    add(target.config?.configPath);
    add(target.config?.configDir);
    add(target.config?.configDir?.replace(/\/?build\/?$/i, ''));
    add(target.appMappingPath);
    add(target.partitionTable?.tablePath);
  }
  return [...paths].sort((left, right) => right.length - left.length);
}

function redactPathString(value, paths) {
  let text = value;
  for (const raw of paths) {
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'gi'), '<path>');
    const backslash = raw.replace(/\//g, '\\\\');
    if (backslash !== raw) {
      const escapedBack = backslash.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(escapedBack, 'gi'), '<path>');
    }
  }
  // 兜底：转换日志里可能带出固件目录之外的项目路径；统一替换成占位符，不让宿主路径进 MCP 载荷。
  text = text.replace(/[A-Za-z]:[\\/][^\s"'<>|,;]*/g, '<path>');
  text = text.replace(/(^|[\s"'(=\[{,:])\/(?:[^\s"'<>|,;]*)/g, '$1<path>');
  return text;
}

function sanitizeElfPayload(value, paths, seen = new WeakSet()) {
  if (typeof value === 'string') return redactPathString(value, paths);
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Date) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => sanitizeElfPayload(entry, paths, seen));
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = sanitizeElfPayload(entry, paths, seen);
  }
  return out;
}

function sanitizeFirmwareResult(result, firmware, converted) {
  if (firmware?.format !== 'elf' && result?.format !== 'elf' && result?.plan?.format !== 'elf'
    && result?.conversion === undefined) return result;
  return sanitizeElfPayload(result, elfPathsOf(firmware, converted));
}

function buildRecordFirmware(fingerprint, flashId, iso) {
  if (fingerprint === null || typeof fingerprint !== 'object') return null;
  return { ...fingerprint, flashId, recordedAt: iso };
}

async function flashEvidenceRefOf({ service, scope, sessionId, projectKey, at }) {
  const descriptor = typeof service?.channelDescriptor === 'function'
    ? service.channelDescriptor({ devSessionId: sessionId, scope })
    : null;
  const base = {
    kind: 'log',
    sessionId,
    source: 'serial',
    projectKey,
    ...(descriptor !== null ? {
      channelId: descriptor.channelId,
      archiveId: descriptor.archiveId,
      generation: descriptor.generation,
      ...(typeof descriptor.devSessionId === 'string' && descriptor.devSessionId !== ''
        ? { devSessionId: descriptor.devSessionId }
        : {}),
      ...(typeof descriptor.targetDeviceId === 'string' && descriptor.targetDeviceId !== ''
        ? { targetDeviceId: descriptor.targetDeviceId }
        : {}),
    } : {}),
    at,
  };
  const archive = service?.logArchive ?? null;
  if (archive !== null && typeof archive.rebuildIndex === 'function') {
    try {
      const index = await archive.rebuildIndex({ projectKey, sessionId });
      const entries = Array.isArray(index?.lines?.entries) ? index.lines.entries : [];
      const last = entries[entries.length - 1] ?? null;
      // 禁止零长/空摘要占位：没有真实归档行证据时宁可 evidenceRefs 为空，也不伪造合法引用。
      if (last !== null
        && Number.isInteger(last.lineCursor) && last.lineCursor >= 0
        && Number.isInteger(last.offsetBytes) && last.offsetBytes >= 0
        && Number.isInteger(last.length) && last.length > 0
        && typeof last.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(last.sha256)
        && last.sha256.toLowerCase() !== 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855') {
        return [createChannelEvidenceRef({
          ...base,
          lineCursor: last.lineCursor,
          offsetBytes: last.offsetBytes,
          length: last.length,
          sha256: last.sha256,
        })];
      }
    } catch {
      // 归档尚未落盘或不可读时不阻塞 FlashRecord 落盘。
    }
  }
  return [];
}

async function recordFlashOutcome({
  records, service = null, values, scope, result, startTime, now, prepared, converted, recordContext, timeline = null, flashId = null,
}) {
  if (recordContext?.recorded === true) return result;
  const finalFingerprint = converted?.fingerprint ?? prepared?.fingerprint ?? result?.fingerprint ?? null;
  if (finalFingerprint === null) return result;
  if (records === null || typeof records?.appendBestEffort !== 'function') return result;
  const sessionId = result.sessionId ?? recordContext.sessionId ?? null;
  if (sessionId === null) return result;
  const resolvedFlashId = typeof flashId === 'string' && flashId !== ''
    ? flashId
    : (typeof result.flashId === 'string' && result.flashId !== '' ? result.flashId : `flash-${randomUUID()}`);
  const finishedAt = now();
  const finishedIso = new Date(finishedAt).toISOString();
  const deviceId = recordContext.stableId ?? null;
  const offset = converted?.offsetHex ?? finalFingerprint.offset ?? prepared?.offset ?? null;
  const record = {
    flashId: resolvedFlashId,
    sessionId,
    deviceKey: { projectKey: scope?.projectKey ?? null, deviceId },
    portAtStart: recordContext.portAtStart ?? result.port ?? values.portPath ?? null,
    firmware: buildRecordFirmware(finalFingerprint, resolvedFlashId, finishedIso),
    offset,
    executed: result.executed === true,
    exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
    verification: typeof result.verification === 'string' ? result.verification : 'unknown',
    deviceAfter: typeof result.device === 'string' ? result.device : 'unverified',
    outcome: typeof result.outcome === 'string' ? result.outcome : 'not-executed',
    startedAt: new Date(startTime).toISOString(),
    finishedAt: finishedIso,
    evidenceRefs: await flashEvidenceRefOf({
      service,
      scope,
      sessionId,
      projectKey: scope?.projectKey ?? '',
      at: finishedAt,
    }),
  };
  await records.appendBestEffort(record);
  if (service !== null && typeof service.recordPersistentOperation === 'function') {
    try {
      await service.recordPersistentOperation({
        runtimeSessionId: sessionId,
        kind: 'flash',
        role: 'flash',
        operationId: record.flashId,
        state: record.outcome,
        at: finishedAt,
        operator: recordContext.operator ?? null,
        channelId: recordContext.channelId ?? null,
        detail: {
          action: values.action,
          flashId: record.flashId,
          targetDeviceId: recordContext.targetDeviceId ?? null,
          deviceId: record.deviceKey?.deviceId ?? null,
          portAtStart: record.portAtStart,
          firmwareSha256: record.firmware?.sha256 ?? null,
          offset: record.offset,
          executed: record.executed,
          exitCode: record.exitCode,
          verification: record.verification,
          deviceAfter: record.deviceAfter,
          outcome: record.outcome,
          evidenceRefs: record.evidenceRefs,
        },
        evidenceRefs: record.evidenceRefs,
      });
    } catch {
      // 持久会话存储降级由 getStatus 暴露；独立操作记账失败不改写已发生的烧录结果。
    }
  }
  if (timeline !== null && typeof timeline.recordFlashResult === 'function') {
    try {
      await timeline.recordFlashResult({ scope, record });
    } catch {
      // 第三阶段证据写入失败不得改写已发生的烧录结果。
    }
  }
  return {
    ...result,
    flashId: resolvedFlashId,
    evidenceRefs: record.evidenceRefs,
    fingerprint: result.fingerprint ?? finalFingerprint,
  };
}

async function prepareFirmwareForAction({
  values, fileSystem, scope, processRunner, resolveEsptool, now, nextArtifact, signal,
}) {
  const validated = await validateFirmwareFile({ args: values, fileSystem, scope });
  if (!validated.ok) {
    return { ok: false, result: ensureNotExecutedShape(validated.result), firmware: null, converted: null };
  }
  const firmware = validated.value;
  if (firmware.format !== 'elf') {
    return { ok: true, value: { firmware, converted: null } };
  }
  const esptool = await resolveEsptoolSafe(resolveEsptool, { capabilityProbe: false });
  const converted = await convertPreparedElf({
    firmware,
    fileSystem,
    processRunner,
    esptool,
    now,
    nextArtifact,
    timeoutMs: values.timeoutMs,
    signal,
  });
  if (!converted.ok) {
    const withSource = {
      ...ensureNotExecutedShape(converted.result),
      sourceElfSha256: firmware.sha256,
      fingerprint: firmware.elfTarget.fingerprint,
    };
    return { ok: false, result: withSource, firmware, converted: null };
  }
  return { ok: true, value: { firmware, converted: converted.value } };
}

async function runHistoryAction({ values, scope, records }) {
  // 与 serial_status 报告同一身份归一口径：PnP 实例 id 大小写不敏感归一（小写查询也能命中规范大写记录）。
  const normalizedStableId = values.stableId === null || values.stableId === undefined
    ? values.stableId
    : (normalizeRequestedIdentity(values.stableId) ?? values.stableId);
  const listed = await records.list({
    projectKey: scope.projectKey,
    sessionId: values.sessionId,
    stableId: normalizedStableId,
    limit: 50,
  });
  return {
    ok: true,
    action: 'history',
    records: listed.records,
    total: listed.total,
    truncated: listed.truncated,
    sessionId: values.sessionId ?? null,
    stableId: normalizedStableId ?? null,
    retry: { auto: false },
  };
}

async function runResetAction({ values, service, exec, scope, startTime, now, timeline = null, beforeHardware = null }) {
  if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
  const resolved = await resolveOrPrepareTarget({ args: values, service, scope });
  if (!resolved.ok) return ensureNotExecutedShape(resolved.result);
  let { session, identity, port } = resolved;
  const online = await ensureDeviceOnline({
    session,
    info: null,
    identity,
    waitForDeviceMs: values.waitForDeviceMs,
    signal: exec?.signal,
    service,
    scope,
    operationId: exec?.operationId,
  });
  if (!online.ok) {
    return attachDeviceAxis(ensureNotExecutedShape(online.result), {
      session,
      portAtStart: port,
      sessionId: identity.id,
    });
  }
  if (online.identity !== undefined) {
    session = online.session;
    identity = online.identity;
    port = online.port;
  }
  if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
  const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
  if (!live.ok) return ensureNotExecutedShape(live.result);
  if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
    || live.identity.generation !== identity.generation
    || (port !== null && live.port !== null && live.port.toUpperCase() !== port.toUpperCase())
    || live.identity.state === 'closed' || live.identity.state === 'disconnected') {
    return attachDeviceAxis(
      notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止复位'),
      { session, portAtStart: port, sessionId: identity.id },
    );
  }
  session = live.session;
  identity = live.identity;
  port = live.port;
  if (port === null) return notExecutedFailure('flash/invalid-plan', 'reset requires an active serial session with a path');
  const check = await strictTargetCheck({ service, sessionId: identity.id, scope });
  if (!check.ok) return ensureNotExecutedShape(targetCheckFailure(check.reason));
  if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
  const resetBaselineResolved = resolveHardwareTarget({ service, scope, session, identity, port });
  if (!resetBaselineResolved.ok) return ensureNotExecutedShape(targetUnavailableFailure(resetBaselineResolved.reason));
  const resetBaseline = resetBaselineResolved.expected;

  const resetCorrelationId = `reset-${randomUUID()}`;
  const onResetApplied = (partialReset) => {
    if (timeline === null || typeof timeline.recordResetResult !== 'function') return;
    try {
      void Promise.resolve(timeline.recordResetResult({
        scope,
        sessionId: identity.id,
        port,
        stableId: identity.stableId ?? null,
        reset: partialReset,
        flashId: resetCorrelationId,
        at: now(),
      })).catch(() => {});
    } catch {
      // Timeline recording must never change the reset outcome.
    }
  };
  const { reset, bootLog } = await resetAndCaptureBootLog({
    session,
    service,
    scope,
    sessionId: identity.id,
    portAtStart: port,
    resetTimeoutMs: values.resetTimeoutMs,
    bootLogMs: values.bootLogMs,
    signal: exec?.signal,
    reason: 'reset',
    onResetApplied,
    flashId: resetCorrelationId,
    timeline,
    beforeHardware,
    hardwareCheck: hardwareCheckOf({
      action: 'reset',
      impacts: ['reset'],
      resolve: () => resolveHardwareTarget({
        service, scope, session, identity, port,
        baseline: resetBaseline,
      }),
    }),
  });
  if (reset.applied === true && timeline !== null && typeof timeline.recordBootLogGap === 'function') {
    try {
      await timeline.recordBootLogGap({
        scope,
        sessionId: identity.id,
        port,
        stableId: identity.stableId ?? null,
        bootLog,
        flashId: resetCorrelationId,
        at: now(),
      });
    } catch {
      // Timeline gap recording is best effort.
    }
  }
  let base;
  if (reset.denied === true) {
    const deniedCode = reset.denialCode === 'device/busy' ? 'device/busy' : 'session/scope-required';
    const deniedDetails = reset.denialCode === 'device/busy' && reset.denialDetails !== null && typeof reset.denialDetails === 'object'
      ? { ...reset.denialDetails, reason: reset.denialReason ?? 'session-taken-over', action: 'reset' }
      : { reason: reset.denialReason ?? 'authorization-revoked', action: 'reset' };
    base = ensureNotExecutedShape(failure(deniedCode, deniedCode === 'device/busy'
      ? '物理设备正处于人工调试接管状态，已拦截复位操作'
      : `复位未通过活体授权/目标核验（${reset.denialReason ?? 'authorization-revoked'}）`, {
      details: deniedDetails,
      executed: false,
      exitCode: null,
      verification: 'skipped',
      reset,
      bootLog,
    }));
  } else if (reset.applied === true) {
    base = {
      ok: true,
      action: 'reset',
      sessionId: identity.id,
      port,
      plan: { port, chip: values.expectedChip ?? null, resetTimeoutMs: values.resetTimeoutMs },
      reset,
      bootLog,
      executed: true,
      exitCode: null,
      verification: 'skipped',
      sessionRecovery: describeSessionRecovery(session, reset.recovered === true ? 'resumed' : 'reset-incomplete'),
    };
    if (reset.recovered === false && reset.targetReason !== undefined) {
      const reason = reset.targetReason === 'ambiguous' || reset.targetReason === 'identity-changed'
        ? 'identity-ambiguous'
        : reset.targetReason === 'scan-failed' || reset.targetReason === 'unverified' || reset.targetReason === 'weak'
          ? 'catalog-scan-failed'
          : reset.targetReason === 'offline'
            ? 'device-offline'
            : 'recovery-unverified';
      base.sessionRecovery = { ...base.sessionRecovery, reason };
    }
  } else {
    const code = reset.timedOut === true
      ? 'flash/timeout'
      : reset.aborted === true
        ? 'flash/aborted'
        : (reset.errorCode !== null && reset.errorCode !== undefined ? reset.errorCode : 'session/reset-failed');
    base = ensureNotExecutedShape(failure(code, reset.error ?? 'Hard reset could not be applied', {
      executed: false,
      exitCode: null,
      verification: 'skipped',
      reset,
      bootLog,
    }));
  }
  let attached = attachDeviceAxis(base, { session, portAtStart: port, sessionId: identity.id });
  const deviceOk = attached.device === 'online' || attached.device === 'migrated';
  if (reset.applied === true) {
    attached = {
      ...attached,
      deviceRecovered: reset.recovered === true && deviceOk,
      deviceRecovery: { ...attached.deviceRecovery, recovered: reset.recovered === true && deviceOk },
      outcome: reset.recovered === true && deviceOk ? 'succeeded' : 'unknown',
    };
  } else {
    attached = {
      ...attached,
      deviceRecovered: false,
      outcome: 'not-executed',
    };
  }
  return { ...attached, reset, bootLog, retry: { auto: false } };
}

function summaryTail(text) {
  const value = typeof text === 'string' ? text : '';
  if (value.length <= SUMMARY_OUTPUT_TAIL_CHARS) return { text: value, omitted: 0 };
  return { text: value.slice(-SUMMARY_OUTPUT_TAIL_CHARS), omitted: value.length - SUMMARY_OUTPUT_TAIL_CHARS };
}

function summarizeBootLogForResult(bootLog) {
  if (bootLog === null || typeof bootLog !== 'object' || Array.isArray(bootLog)) return bootLog;
  const lines = Array.isArray(bootLog.lines) ? bootLog.lines : [];
  let selected = lines;
  if (lines.length > SUMMARY_BOOT_LOG_LINES) {
    const tailCount = SUMMARY_BOOT_LOG_LINES - SUMMARY_BOOT_LOG_HEAD_LINES;
    selected = [
      ...lines.slice(0, SUMMARY_BOOT_LOG_HEAD_LINES),
      ...lines.slice(lines.length - tailCount),
    ];
  }
  const { firstEventCursor: _ignoredFirstCursor, ...publicBootLog } = bootLog;
  return {
    ...publicBootLog,
    lines: selected,
    summaryLinesReturned: selected.length,
    summaryLinesOmitted: lines.length - selected.length,
    ...(lines.length > selected.length ? { summaryLinesTruncated: true } : {}),
  };
}

function summarizeFlashResult(result, context = null) {
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return result;
  const resultSessionId = typeof result.sessionId === 'string' && result.sessionId !== ''
    ? result.sessionId
    : null;
  const contextSessionId = typeof context?.sessionId === 'string' && context.sessionId !== ''
    ? context.sessionId
    : null;
  const sessionId = resultSessionId ?? contextSessionId;
  const summary = { ...result, summary: true };
  if (typeof result.stdout === 'string' || typeof result.stderr === 'string') {
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    const stdoutTail = summaryTail(stdout);
    const stderrTail = summaryTail(stderr);
    const extraOmitted = stdoutTail.omitted + stderrTail.omitted;
    summary.stdout = stdoutTail.text;
    summary.stderr = stderrTail.text;
    summary.summaryOutput = {
      stdoutChars: stdout.length,
      stderrChars: stderr.length,
      stdoutOmittedChars: stdoutTail.omitted,
      stderrOmittedChars: stderrTail.omitted,
    };
    if (extraOmitted > 0) {
      summary.outputTruncated = true;
      summary.outputOmittedChars = (Number.isInteger(result.outputOmittedChars) ? result.outputOmittedChars : 0) + extraOmitted;
    }
  }
  if (result.bootLog !== undefined) {
    summary.bootLog = summarizeBootLogForResult(result.bootLog);
  }
  const bootLog = summary.bootLog;
  // 起点取裁剪前记录的首条设备行游标：空窗口没有设备行 -> 不生成无效引用；
  // 超长首行被 16 Ki 字符上限省略时仍能从这里回读到它。firstEventCursor 是内部
  // 捕获元数据，不暴露到默认/摘要结果形状。
  const firstBootCursor = Number.isInteger(result.bootLog?.firstEventCursor)
    ? result.bootLog.firstEventCursor
    : (Array.isArray(bootLog?.lines) && Number.isInteger(bootLog.lines[0]?.cursor)
      ? bootLog.lines[0].cursor
      : null);
  summary.readback = {
    sessionId,
    flashId: result.flashId ?? null,
    evidenceRefs: Array.isArray(result.evidenceRefs) ? result.evidenceRefs : [],
    flashOutput: sessionId === null ? null : { tool: 'serial_read', devSessionId: sessionId, source: 'flash' },
    deviceLog: sessionId === null ? null : { tool: 'serial_read', devSessionId: sessionId, source: 'device' },
    bootLog: sessionId === null || bootLog === null || typeof bootLog !== 'object' || firstBootCursor === null
      ? null
      : {
        tool: 'serial_read',
        devSessionId: sessionId,
        source: 'device',
        cursor: firstBootCursor,
        lastEventCursor: Number.isInteger(bootLog.lastEventCursor) ? bootLog.lastEventCursor : null,
      },
    history: sessionId === null ? null : { tool: 'serial_flash', action: 'history', devSessionId: sessionId },
  };
  return summary;
}

function buildTool({ service, processRunner, fileSystem, resolveEsptool: rawResolveEsptool, now, resolveCallerScope, records, timeline = null }) {
  const resolveEsptool = createEsptoolCapabilityResolver({ resolveEsptool: rawResolveEsptool, processRunner });
  // 单飞位：一个工具实例就是一台主机上的烧录面，同时只许一次烧录在飞。
  // 它在 `finally` 里放行——烧录失败、抛异常、被取消都算"这次结束了"，
  // 否则一次崩溃会把剩下的烧录全部永久拒成 busy。
  let inFlight = null;
  let artifactSeq = 0;
  const nextArtifact = () => {
    artifactSeq += 1;
    return artifactSeq;
  };
  return {
    name: 'serial_flash',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec = {}) {
      // MCP 载荷不出现宿主路径：ELF 流程已在结果层脱敏，BIN 流程同样不把固件
      // 绝对路径、命令预览里的路径回给 MCP/Agent（只保留摘要、偏移与端口）。
      // MCP 返回面始终不带宿主路径；ELF 流程连命令预览也脱敏，BIN 流程仍让
      // plan.command / commandPreview 保留真实路径供既有契约使用。
      const sanitizeResult = (result) => {
        if (result === null || typeof result !== 'object') return result;
        const firmwarePath = typeof args?.firmwarePath === 'string' ? args.firmwarePath : null;
        const paths = elfPathsOf({
          path: firmwarePath,
          layout: args?.layout,
          sourceElf: args?.sourceElf,
        }, null);
        if (paths.length === 0) return result;
        const explicitFirmwarePath = firmwarePath === null ? null : firmwarePath.replace(/\\/g, '/').replace(/\/+$/, '');
        const isElfFormat = args?.format === 'elf'
          || /\.(?:elf|o|axf)$/i.test(firmwarePath ?? '')
          || (result?.format === 'elf' || result?.plan?.format === 'elf' || result?.conversion !== undefined);
        if (isElfFormat) return sanitizeElfPayload(result, paths);
        const otherPaths = paths.filter((entry) => entry !== explicitFirmwarePath);
        // BIN 流程：只脱敏固件路径之外的宿主目录，保留既有 plan.commandPreview / command / firmwarePath。
        if (otherPaths.length === 0) return result;
        const redacted = sanitizeElfPayload(result, otherPaths);
        if (result.firmwarePath !== undefined) redacted.firmwarePath = result.firmwarePath;
        if (result.firmware !== null && typeof result.firmware === 'object' && result.firmware.path !== undefined) {
          redacted.firmware = { ...redacted.firmware, path: result.firmware.path };
        }
        if (result.command !== undefined) redacted.command = result.command;
        if (result.commandPreview !== undefined) redacted.commandPreview = result.commandPreview;
        if (redacted?.plan !== undefined && result.plan !== undefined) {
          redacted.plan = {
            ...redacted.plan,
            ...(result.plan.firmwarePath === undefined ? {} : { firmwarePath: result.plan.firmwarePath }),
            ...(result.plan.firmware !== null && typeof result.plan.firmware === 'object' && result.plan.firmware.path !== undefined
              ? { firmware: { ...redacted.plan.firmware, path: result.plan.firmware.path } }
              : {}),
            command: result.plan.command,
            commandPreview: result.plan.commandPreview,
          };
        }
        return redacted;
      };
      const parsed = parseArgs(args);
      if (!parsed.ok) {
        return {
          ...parsed.result,
          executed: false,
          processesStarted: 0,
          outcome: parsed.result?.outcome ?? 'not-executed',
          retry: { auto: false },
        };
      }
      const summaryContext = { sessionId: null };
      const finishResult = (result) => {
        const sanitized = sanitizeResult(result);
        if (parsed.value.summary === true) return summarizeFlashResult(sanitized, summaryContext);
        if (sanitized !== null && typeof sanitized === 'object' && !Array.isArray(sanitized)
          && sanitized.bootLog !== null && typeof sanitized.bootLog === 'object'
          && !Array.isArray(sanitized.bootLog) && 'firstEventCursor' in sanitized.bootLog) {
          const { firstEventCursor: _ignoredFirstCursor, ...bootLog } = sanitized.bootLog;
          return { ...sanitized, bootLog };
        }
        return sanitized;
      };
      if (inFlight !== null) {
        return finishResult({
          ...failure(
            FLASH_BUSY_CODE,
            `another flash is already in flight (${inFlight}); wait for it to finish before flashing again`,
          ),
          executed: false,
          outcome: 'not-executed',
          retry: { auto: false },
        });
      }
      const values = parsed.value;
      // 阻断 1：所有有副作用动作在分派前统一转计划路径；dryRun 永远不进
      // performFlashAction / runResetAction / runStandaloneProbe / 任何传输或擦写调用。
      // ELF 离线转换按 plan 同口径保留，返回 executed:false / outcome:'not-executed'。
      if (values.dryRun === true && values.action !== 'history') {
        values.action = DRY_RUN_ACTION;
      }
      const label = `${values.action}${values.portPath === null || values.portPath === undefined ? '' : ` ${values.portPath}`}`;
      inFlight = label;
      try {
        return finishResult(await runParsed({ values, exec, summaryContext }));
      } finally {
        inFlight = null;
      }
    },
  };

  async function runPlanAction({ values, exec, scope, baseline, firmware, converted }) {
    const maybeSanitize = (result) => sanitizeFirmwareResult(result, firmware, converted);
    if (values.dryRun) {
      const targetPort = baseline?.port ?? values.portPath ?? null;
      const identity = baseline?.identity ?? null;
      const esptool = await resolveEsptoolSafe(resolveEsptool, { capabilityProbe: false });
      const built = await buildPlan({
        args: { ...values, portPath: targetPort },
        fileSystem: undefined,
        identity,
        port: targetPort,
        prepared: firmware,
        converted,
        allowNoPort: true,
        esptool,
      });
      if (!built.ok) return maybeSanitize(ensureNotExecutedShape(built.result));
      return maybeSanitize({
        ok: true,
        action: 'plan',
        dryRun: true,
        sessionId: baseline?.identity?.id ?? null,
        ...built.value.plan,
        executed: false,
        processesStarted: converted?.conversion?.processesStarted ?? 0,
        outcome: 'not-executed',
        retry: { auto: false },
      });
    }

    let target = baseline;
    if (target === null) {
      const resolved = await resolveOrPrepareTarget({ args: values, service, scope });
      if (!resolved.ok) return maybeSanitize(ensureNotExecutedShape(resolved.result));
      target = resolved;
    }
    let { session, identity, port } = target;
    const online = await ensureDeviceOnline({
      session,
      info: null,
      identity,
      waitForDeviceMs: values.waitForDeviceMs,
      signal: exec?.signal,
      service,
      scope,
      operationId: exec?.operationId,
    });
    if (!online.ok) return maybeSanitize(ensureNotExecutedShape(online.result));
    if (online.identity !== undefined) {
      session = online.session;
      identity = online.identity;
      port = online.port;
    }
    if (isCancelled(exec)) return maybeSanitize(notExecutedCancelled(exec?.operationId));
    const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
    if (!live.ok) return maybeSanitize(ensureNotExecutedShape(live.result));
    if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
      || live.identity.generation !== identity.generation
      || (port !== null && live.port !== null && live.port.toUpperCase() !== port.toUpperCase())
      || live.identity.state === 'closed' || live.identity.state === 'disconnected') {
      return maybeSanitize(notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止计划'));
    }
    session = live.session;
    identity = live.identity;
    port = live.port;
    const esptool = await resolveEsptoolSafe(resolveEsptool, { capabilityProbe: false });
    if (values.verify === false && esptool !== null && esptool.supportsVerify === false) {
      return maybeSanitize(notExecutedFailure('flash/invalid-plan', 'esptool does not support --verify; verify:false cannot be honored'));
    }
    const built = await buildPlan({
      args: { ...values, portPath: port },
      fileSystem: undefined,
      identity,
      port,
      prepared: firmware,
      converted,
      esptool,
    });
    if (!built.ok) return maybeSanitize(ensureNotExecutedShape(built.result));
    const after = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
    if (!after.ok) return maybeSanitize(ensureNotExecutedShape(after.result));
    if (after.identity.id !== identity.id
      || after.identity.stableId !== identity.stableId
      || after.identity.generation !== identity.generation
      || (port !== null && after.port !== null && after.port.toUpperCase() !== port.toUpperCase())
      || after.identity.state === 'closed'
      || after.identity.state === 'disconnected') {
      return maybeSanitize(notExecutedFailure(DEVICE_WAIT_CODES.ambiguous, '计划准备期间设备身份或端口发生变化，已中止计划'));
    }
    return maybeSanitize({
      ok: true,
      action: 'plan',
      sessionId: identity.id,
      ...built.value.plan,
      executed: false,
      processesStarted: converted?.conversion?.processesStarted ?? 0,
      outcome: 'not-executed',
      retry: { auto: false },
    });
  }

  async function runParsed({ values, exec, summaryContext = null }) {
    if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
    // 唯一可信作用域：exec.scope 由动作面从验证后的令牌填入；绝不从 exec 的其它
    // 项目提示回退，否则默认桶会借执行上下文跨项目接管会话（P0-1）。
    const scope = trustedExecutionScope(exec);
    if (scope === null || scope.level !== 'project') {
      return notExecutedFailure('session/scope-required', '烧录需要项目级可信作用域，禁止 global/session/缺失作用域直接烧录');
    }
    const startTime = now();
    const beforeHardware = exec?.[FLASH_LIVE_AUTH] ?? null;

    if (values.action === 'history') {
      return runHistoryAction({ values, scope, records });
    }
    // 缺 Host 活体授权回调一律 fail-closed，绝不回落到默认放行或旧全局引用。
    if (typeof beforeHardware !== 'function') {
      return ensureNotExecutedShape(notExecutedFailure('session/scope-required', '烧录/复位/探测缺少 Host 活体授权回调，已拒绝', {
        reason: 'grant-source-unavailable', action: values.action,
      }));
    }
    if (values.action === 'reset') {
      return runResetAction({ values, service, exec, scope, startTime, now, timeline, beforeHardware });
    }
    if (values.action === 'probe') {
      if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);
      return runStandaloneProbe({
        args: values,
        service,
        processRunner,
        resolveEsptool,
        signal: exec?.signal,
        scope,
        cancelRequested: exec?.cancelRequested,
        operationId: exec?.operationId,
        beforeHardware,
        now,
        summaryContext,
      });
    }

    // ① 参数/固件校验（不碰串口）。显式 devSessionId 先捕获目标基准代次，供异步读文件/
    // ELF 转换完成后重核（读取期间换设备/关闭不能把旧计划落到新连接上）。
    let baseline = null;
    if (values.sessionId !== null) {
      baseline = resolveTarget({ args: values, service, scope });
      if (!baseline.ok) {
        let fail = ensureNotExecutedShape(baseline.result);
        fail = attachDeviceAxis(fail, { session: null, portAtStart: values.portPath, sessionId: null });
        return fail;
      }
    }
    if (isCancelled(exec)) return notExecutedCancelled(exec?.operationId);

    if (values.action === 'erase') {
      const recordContext = {};
      return performFlashAction({
        action: 'erase',
        args: values,
        prepared: null,
        converted: null,
        baseline,
        service,
        processRunner,
        resolveEsptool,
        exec,
        startTime,
        now,
        scope,
        recordContext,
        fileSystem,
        nextArtifact,
        timeline,
        records,
        preAllocatedFlashId: `flash-${randomUUID()}`,
        beforeHardware,
      });
    }

    const preparedResult = await prepareFirmwareForAction({
      values,
      fileSystem,
      scope,
      processRunner,
      resolveEsptool,
      now,
      nextArtifact,
      signal: exec?.signal,
    });
    if (!preparedResult.ok) {
      let fail = ensureNotExecutedShape(preparedResult.result);
      if (preparedResult.firmware?.format === 'elf') {
        fail = sanitizeFirmwareResult(fail, preparedResult.firmware, null);
      }
      return fail;
    }
    const firmware = preparedResult.value.firmware;
    const converted = preparedResult.value.converted;

    if (baseline !== null) {
      const rechecked = recheckSameTarget({ target: baseline, service, scope });
      if (!rechecked.ok) {
        let fail = ensureNotExecutedShape(rechecked.result);
        fail = attachDeviceAxis(fail, { session: baseline.session, portAtStart: baseline.port, sessionId: baseline.identity.id });
        if (firmware.format === 'elf') fail = sanitizeFirmwareResult(fail, firmware, converted);
        return fail;
      }
      baseline = rechecked;
    }
    if (isCancelled(exec)) {
      const cancelled = notExecutedCancelled(exec?.operationId);
      return firmware.format === 'elf' ? sanitizeFirmwareResult(cancelled, firmware, converted) : cancelled;
    }

    if (values.action === 'plan') {
      return await runPlanAction({ values, exec, scope, baseline, firmware, converted });
    }

    const recordContext = {};
    let result;
    try {
      result = await performFlashAction({
        action: values.action,
        args: values,
        prepared: firmware,
        converted,
        baseline,
        service,
        processRunner,
        resolveEsptool,
        exec,
        startTime,
        now,
        scope,
        recordContext,
        fileSystem,
        nextArtifact,
        timeline,
        records,
        preAllocatedFlashId: `flash-${randomUUID()}`,
        beforeHardware,
      });
    } catch (error) {
      if (error?.authorizationDenied === true) {
        const code = error?.code === 'device/busy' ? 'device/busy' : 'session/scope-required';
        const baseDetails = error?.code === 'device/busy' && error?.details !== null && typeof error?.details === 'object'
          ? { ...error.details, reason: error.details?.reason ?? 'authorization-revoked', action: values.action, stage: stageOfAction(values.action) }
          : { reason: error.details?.reason ?? 'authorization-revoked', action: values.action, stage: stageOfAction(values.action) };
        const denied = ensureNotExecutedShape(failure(code, error.message, {
          details: baseDetails,
        }));
        return { ...denied, stage: stageOfAction(values.action), retry: { auto: false } };
      }
      const code = mapThrownErrorCode(error);
      const executed = code === 'outcome_unknown' || error?.details?.executed === true;
      const details = isLockFailureCode(code) && error?.details !== null && typeof error?.details === 'object'
        ? error.details
        : undefined;
      workflowEvent(service, `${values.action} failed: ${error instanceof Error ? error.message : String(error)}`, 'failure', scope, values.sessionId ?? null);
      result = ensureNotExecutedShape(failure(code, error instanceof Error ? error.message : String(error), {
        ...(executed ? { executed: true, outcome: 'unknown', verification: 'unknown', exitCode: null } : {}),
        ...(details === undefined ? {} : { details }),
      }));
    }
    if (firmware.format === 'elf') result = sanitizeFirmwareResult(result, firmware, converted);
    result = await recordFlashOutcome({
      records,
      service,
      values,
      scope,
      result,
      startTime,
      now,
      prepared: firmware,
      converted,
      recordContext,
      timeline,
    });
    // 防御性收尾：执行前拒绝统一执行轴与重试约束；已执行结果不被改写。
    if (result !== null && typeof result === 'object') {
      const outcome = typeof result.outcome === 'string'
        ? result.outcome
        : overallOutcomeOf({
          executed: result.executed === true,
          exitCode: result.exitCode ?? null,
          verification: result.verification,
          device: result.device,
        });
      result = { ...result, outcome, retry: { auto: false } };
    }
    return result;
  }
}

export async function defaultProcessRunner(command, args, { signal, timeoutMs, onStdout, onStderr } = {}) {
  // 复审2：驱动入口同样拒绝已取消请求；必须在 spawn 之前检查，不能先创建进程再 abort。
  if (signal?.aborted === true) {
    return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true, notStarted: true };
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let timer = null;
    let killTimer = null;

    const append = (current, chunk) => {
      const text = `${current}${String(chunk)}`;
      return text.length > 64 * 1024 ? text.slice(-64 * 1024) : text;
    };
    const cleanup = () => {
      if (timer !== null) clearTimeout(timer);
      if (killTimer !== null) clearTimeout(killTimer);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const killTree = (signalName) => {
      if (child === null || typeof child !== 'object') return;
      if (process.platform === 'win32') {
        // Windows 下 taskkill /T 回收整棵进程树（python 启动的 esptool 子进程也要停）。
        try {
          const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
            shell: false, windowsHide: true, stdio: 'ignore',
          });
          killer.on('error', () => {});
        } catch {
          // 退回到 child.kill 尽力而为。
        }
        try {
          child.kill(signalName);
        } catch {
          // The child may already have exited.
        }
        return;
      }
      try {
        if (typeof child.pid === 'number') {
          process.kill(-child.pid, signalName);
          return;
        }
      } catch {
        // fall through
      }
      try {
        child.kill(signalName);
      } catch {
        // The child may already have exited.
      }
    };
    const kill = () => {
      killTree('SIGTERM');
      killTimer = setTimeout(() => {
        killTree('SIGKILL');
      }, 1000);
      killTimer.unref?.();
    };
    const onAbort = () => {
      aborted = true;
      kill();
    };

    child.stdout?.on('data', (chunk) => {
      const text = String(chunk);
      stdout = append(stdout, text);
      try {
        onStdout?.(text);
      } catch {
        // A consumer failure must not kill the process.
      }
    });
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      stderr = append(stderr, text);
      try {
        onStderr?.(text);
      } catch {
        // A consumer failure must not kill the process.
      }
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on('close', (exitCode) => {
      finish({ exitCode, stdout, stderr, timedOut, aborted });
    });

    if (signal?.aborted === true) {
      aborted = true;
      kill();
    } else {
      signal?.addEventListener?.('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

function describeSessionRecovery(session, reason) {
  const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
  const state = typeof session?.getState === 'function' ? session.getState() : (info?.state ?? null);
  const path = typeof info?.path === 'string' && info.path !== '' ? info.path : null;
  const pending = state === 'waiting-device';
  return {
    state,
    path,
    recovered: state === 'connected',
    pending,
    autoRecover: pending,
    reason,
  };
}

/** 设备轴：online|migrated|offline|reconnecting|ambiguous|unverified（独立于命令执行结果）。 */
function deviceAxisOf({ session, recovery, portAtStart }) {
  const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
  const state = typeof session?.getState === 'function' ? session.getState() : (info?.state ?? recovery?.state ?? null);
  const stableId = info?.stableId ?? null;
  const path = typeof info?.path === 'string' && info.path !== '' ? info.path : (recovery?.path ?? null);
  const reason = recovery?.reason ?? null;
  if (reason === 'catalog-scan-failed' || reason === 'recovery-unverified' || reason === 'resume-failed') return 'unverified';
  if (reason === 'identity-ambiguous' || reason === 'identity-changed' || reason === 'session-changed') return 'ambiguous';
  if (reason === 'identity-weak') return 'unverified';
  if (state === 'ambiguous') return 'ambiguous';
  if (state === 'connected') {
    if (typeof stableId !== 'string' || stableId === '') return 'unverified';
    const samePort = portAtStart === null || portAtStart === undefined
      || path === null || path.toUpperCase() === portAtStart.toUpperCase();
    return samePort ? 'online' : 'migrated';
  }
  if (state === 'connecting' || state === 'reconnecting' || state === 'resuming' || state === 'flashing') {
    return 'reconnecting';
  }
  if (state === 'waiting-device' || state === 'error' || state === 'disconnected' || state === 'closed') {
    return 'offline';
  }
  return 'unverified';
}

/**
 * 四轴综合结论：`succeeded` 需 executed && exitCode==0 && verification!=failed && 设备已确认
 * （设备轴 online/migrated）；否则 unknown/failed/not-executed。`retry.auto` 永远 false。
 */
function overallOutcomeOf({ executed, exitCode, verification, device }) {
  if (executed !== true) return 'not-executed';
  // 设备轴未确认（离线/歧义/枚举失败/重连中）时，无论退出码如何都不能断言成功或失败：
  // 烧录期间掉线/换设备的退出码可能只是连接断开，结果不确定，统一 unknown，禁止自动重试。
  if (device !== 'online' && device !== 'migrated') return 'unknown';
  if (typeof exitCode !== 'number') return 'unknown';
  if (exitCode !== 0) return 'failed';
  if (verification === 'failed') return 'failed';
  return 'succeeded';
}

function attachDeviceAxis(result, { session, portAtStart, sessionId }) {
  if (result === null || typeof result !== 'object') return result;
  const recovery = result.sessionRecovery !== null && typeof result.sessionRecovery === 'object'
    ? result.sessionRecovery
    : describeSessionRecovery(session, 'resumed');
  const device = deviceAxisOf({ session, recovery, portAtStart });
  const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
  const port = typeof info?.path === 'string' && info.path !== '' ? info.path : (recovery.path ?? null);
  const deviceRecovery = {
    state: recovery.state ?? null,
    path: port ?? recovery.path ?? null,
    recovered: device === 'online' || device === 'migrated',
    pending: recovery.pending === true,
    autoRecover: recovery.pending === true,
    reason: recovery.reason ?? null,
    device,
    sessionId: sessionId ?? info?.id ?? result.sessionId ?? null,
    port,
  };
  return {
    ...result,
    device,
    deviceRecovery,
    sessionId: result.sessionId ?? sessionId ?? info?.id ?? null,
    port: port ?? result.port,
  };
}

function sleepMs(ms, signal) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', done, { once: true });
  });
}

function tryParseBootLine(line, cursor) {
  const parsed = parseEspLogLine(line.text);
  return {
    text: line.text,
    hostTime: line.hostTime ?? null,
    cursor,
    ...line.truncated === true ? { truncated: true } : {},
    ...typeof line.source === 'string' ? { source: line.source } : {},
    ...parsed,
  };
}

/**
 * 复位并捕获启动日志。顺序必须是「先挂监听 → 再发复位 → 再收日志」，
 * 避免漏掉最早的启动行；收集有界（行数/字符上限），丢行/截断/缺口如实记录。
 */
async function resetAndCaptureBootLog({
  session, service, scope, sessionId, portAtStart, resetTimeoutMs, bootLogMs, signal, reason = 'reset', onResetApplied = null, flashId = null, timeline = null, beforeHardware = null, hardwareCheck = null,
}) {
  const boot = {
    requestedMs: Number.isInteger(bootLogMs) && bootLogMs >= 0 ? bootLogMs : 0,
    capturedMs: 0,
    armOrder: 'before-reset',
    lines: [],
    lineCount: 0,
    totalLines: 0,
    omittedLines: 0,
    truncated: false,
    lost: false,
    lostLines: 0,
    gap: false,
    gapReasons: [],
    aborted: false,
    complete: false,
    firstEventCursor: null,
    lastEventCursor: 0,
  };
  const preStats = typeof session?.getStats === 'function' ? session.getStats() : null;
  if (Number.isInteger(preStats?.totalLines) && preStats.totalLines >= 0) {
    boot.lastEventCursor = preStats.totalLines;
  }
  let resetSentAt = null;
  let off = null;
  let chars = 0;
  let sawOfflineTransition = false;
  let captureAborted = false;
  let captureStarted = false;
  let timelineStarted = false;
  let nextLineCursor = boot.lastEventCursor + 1;
  let captureSettled = false;
  let resetAppliedOk = false;
  const recordGap = (reasonKey) => {
    if (!boot.gapReasons.includes(reasonKey)) boot.gapReasons.push(reasonKey);
  };
  const handleFrame = (frame) => {
    if (frame === null || typeof frame !== 'object') return;
    if (frame.type === 'dropped') {
      const count = Number.isInteger(frame.count) ? frame.count : 0;
      if (count > 0) {
        boot.lost = true;
        boot.lostLines += count;
        boot.gap = true;
        recordGap('dropped-lines');
      }
      return;
    }
    if (frame.type === 'state') {
      if (frame.state === 'ambiguous') {
        boot.gap = true;
        recordGap('ambiguous');
      } else if (frame.state === 'waiting-device' || frame.state === 'disconnected'
        || frame.state === 'reconnecting' || frame.state === 'connecting') {
        sawOfflineTransition = true;
      }
      return;
    }
    if (frame.type !== 'data' || !Array.isArray(frame.lines)) return;
    for (const line of frame.lines) {
      const cursor = nextLineCursor;
      nextLineCursor += 1;
      boot.lastEventCursor = cursor;
      if (line === null || typeof line !== 'object' || typeof line.text !== 'string') continue;
      if (line.kind === 'tx' || line.source === 'flash' || line.source === 'agent') continue;
      if (boot.firstEventCursor === null) boot.firstEventCursor = cursor;
      boot.totalLines += 1;
      if (line.truncated === true) boot.truncated = true;
      if (boot.lines.length >= BOOT_LOG_MAX_LINES || chars + line.text.length > BOOT_LOG_MAX_CHARS) {
        boot.omittedLines += 1;
        boot.truncated = true;
        continue;
      }
      chars += line.text.length;
      boot.lines.push(tryParseBootLine(line, cursor));
    }
  };
  // 复位窗口只在 finalSubmit 最终复核通过后同步开启：先清旧半行/旧帧并定游标基点，
  // 再标记时间线、订阅，紧邻 hardReset 脉冲。等待锁/审计/拒绝路径不再修改日志。
  const startCapture = () => {
    if (captureStarted) return;
    if (typeof session?.flushPendingLine === 'function') {
      try {
        session.flushPendingLine();
      } catch {
        // 半行隔离失败不阻断复位；hardReset 自身也会再冲一次。
      }
    }
    const stats = typeof session?.getStats === 'function' ? session.getStats() : null;
    nextLineCursor = Number.isInteger(stats?.totalLines) && stats.totalLines >= 0
      ? stats.totalLines + 1
      : 1;
    boot.lastEventCursor = nextLineCursor - 1;
    captureStarted = true;
    if (timeline !== null && typeof timeline.beginResetCapture === 'function') {
      try {
        timelineStarted = true;
        const stableId = typeof session?.getInfo === 'function' ? session.getInfo()?.stableId ?? null : null;
        timeline.beginResetCapture({ scope, sessionId, port: portAtStart, stableId, flashId });
      } catch {
        // 证据标记失败不影响复位主流程。
      }
    }
    if (typeof session?.subscribe === 'function') {
      // 初始 snapshot 是历史行，不能当成复位后的启动日志。
      off = session.subscribe(handleFrame);
    }
  };
  const settleCapture = (bootState, sentAt) => {
    // 退订前交付队列里已经入账的完整帧（不强制拆分装配器中的半行），
    // 避免窗口末尾完整行留在会话里而 bootLog/lastEventCursor 落后。
    if (captureStarted && typeof session?.flushPendingData === 'function') {
      try {
        session.flushPendingData();
      } catch {
        // flush 失败不影响已有捕获结果。
      }
    }
    captureSettled = true;
    return finishBoot(bootState, sentAt, { sawOfflineTransition, captureAborted, recordGap });
  };
  const reset = {
    requested: true,
    type: 'hard',
    applied: false,
    transportLost: false,
    timedOut: false,
    aborted: false,
    skipped: false,
    timeoutMs: resetTimeoutMs,
    reason,
  };
  const deadline = Date.now() + resetTimeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());
  try {
    if (signal?.aborted === true) {
      reset.aborted = true;
      reset.skipped = true;
      boot.aborted = true;
      captureAborted = true;
      return { reset, bootLog: settleCapture(boot, resetSentAt) };
    }
    if (typeof session?.hardReset !== 'function') {
      reset.error = 'hardReset is not supported by this session';
      return { reset, bootLog: settleCapture(boot, resetSentAt) };
    }
    if (typeof beforeHardware !== 'function') {
      reset.aborted = true;
      reset.skipped = true;
      reset.denied = true;
      reset.denialReason = 'grant-source-unavailable';
      reset.error = 'hard reset denied: grant-source-unavailable';
      boot.aborted = true;
      captureAborted = true;
      return { reset, bootLog: settleCapture(boot, resetSentAt) };
    }
    const check = typeof hardwareCheck === 'function' ? hardwareCheck() : hardwareCheck;
    if (check === null || check === undefined || typeof check !== 'object'
      || check.deniedReason !== undefined
      || check.expected === undefined || check.expected === null) {
      const reason = check?.deniedReason ?? 'target-unknown';
      reset.aborted = true;
      reset.skipped = true;
      reset.denied = true;
      reset.denialReason = reason;
      reset.error = `hard reset denied: ${reason}`;
      boot.aborted = true;
      captureAborted = true;
      return { reset, bootLog: settleCapture(boot, resetSentAt) };
    }
    const localAbort = new AbortController();
    const onOuterAbort = () => localAbort.abort();
    signal?.addEventListener?.('abort', onOuterAbort, { once: true });
    let resetOutcome;
    try {
      const startHardReset = () => {
        resetSentAt = Date.now();
        // 最终复核通过后同步清旧行、定游标基点、标记时间线并订阅，再立即发脉冲。
        startCapture();
        // 同步调用 session.hardReset：其前缀同步进入 transport.setSignals，禁止在核验后再排队等微任务。
        let pending;
        try {
          pending = session.hardReset({ holdMs: RESET_HOLD_MS, signal: localAbort.signal });
        } catch (error) {
          return Promise.resolve({ error });
        }
        return Promise.resolve(pending).then((value) => ({ value }), (error) => ({ error }));
      };
      const locked = await withTargetPhysicalLock(service, sessionId, async () => {
        let launchPromise = null;
        const out = await beforeHardware(check, {
          skipLock: true,
          finalSubmit: () => {
            launchPromise = startHardReset();
            return launchPromise;
          },
        });
        if (out?.ok !== true) return { live: out };
        if (launchPromise === null) {
          return { live: { ...out, ok: false, reason: 'final-submit-not-invoked', stage: 'reset' } };
        }
        // 最终核验后驱动已在同一同步段启动；资源锁持有到复位脉冲完成或超时，避免检查后再被排入其他操作。
        let timer = null;
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining());
          timer.unref?.();
        });
        const raced = await Promise.race([launchPromise, timeout]);
        if (timer !== null) clearTimeout(timer);
        return { live: out, raced };
      });
      const live = locked?.live;
      if (live?.ok !== true) {
        const reason = live?.reason ?? 'authorization-revoked';
        reset.aborted = true;
        reset.skipped = true;
        reset.denied = true;
        reset.denialReason = reason;
        if (live?.code === 'device/busy' && reason === 'session-taken-over') {
          reset.denialCode = 'device/busy';
          reset.denialDetails = live.conflictDetails ?? null;
        }
        reset.error = `hard reset denied: ${reason}`;
        reset.stage = 'reset';
        boot.aborted = true;
        captureAborted = true;
        return { reset, bootLog: settleCapture(boot, resetSentAt) };
      }
      resetOutcome = locked.raced;
      if (resetOutcome.timedOut === true) {
        localAbort.abort();
        reset.timedOut = true;
      } else if (resetOutcome.error !== undefined) {
        const error = resetOutcome.error;
        if (error?.code === 'session/aborted' || signal?.aborted === true) {
          reset.aborted = true;
        } else {
          reset.error = error instanceof Error ? error.message : String(error);
          reset.errorCode = typeof error?.code === 'string' ? error.code : null;
        }
      } else {
        const value = resetOutcome.value ?? {};
        reset.applied = value.applied === true;
        resetAppliedOk = reset.applied;
        reset.transportLost = value.transportLost === true;
        if (typeof value.error === 'string' && value.error !== '') reset.error = value.error;
      }
    } finally {
      signal?.removeEventListener?.('abort', onOuterAbort);
    }
    if (!reset.applied) {
      if (reset.aborted || signal?.aborted === true) captureAborted = true;
      return { reset, bootLog: settleCapture(boot, resetSentAt) };
    }
    // 第三阶段：复位已生效立刻落 reset 事件，后续启动日志行属于新的 bootEpoch。
    try {
      onResetApplied?.(reset);
    } catch {
      // Timeline observer failure must not affect reset capture.
    }
    // 复位信号已发出：等待同身份重新上线（迁移保留 session id），受同一个 resetTimeoutMs 约束。
    if (signal?.aborted === true) {
      reset.aborted = true;
      boot.aborted = true;
      captureAborted = true;
    } else if (reset.transportLost === true || (typeof session.getState === 'function' && session.getState() !== 'connected')) {
      if (typeof session.waitForOnline === 'function') {
        try {
          const waited = await Promise.race([
            session.waitForOnline({ timeoutMs: remaining(), signal }).then((value) => ({ value }), (error) => ({ error })),
            sleepMs(remaining(), signal).then(() => ({ timedOut: true })),
          ]);
          if (signal?.aborted === true || waited?.error?.code === 'session/aborted') {
            reset.aborted = true;
            boot.aborted = true;
            captureAborted = true;
          } else if (waited?.timedOut === true || waited?.value?.online !== true) {
            reset.recovered = false;
            reset.recoveryTimedOut = waited?.timedOut === true;
          } else {
            reset.recovered = true;
          }
        } catch (error) {
          if (signal?.aborted === true || error?.code === 'session/aborted') {
            reset.aborted = true;
            boot.aborted = true;
            captureAborted = true;
          } else {
            reset.recovered = false;
            reset.recoveryError = error instanceof Error ? error.message : String(error);
          }
        }
      }
    } else {
      reset.recovered = true;
    }
    if (reset.recovered === undefined) {
      const state = typeof session.getState === 'function' ? session.getState() : null;
      reset.recovered = state === 'connected';
      if (!reset.recovered && signal?.aborted !== true) reset.recoveryTimedOut = remaining() <= 0;
    }
    const targetCheck = reset.recovered === true
      ? await strictTargetCheck({ service, sessionId, scope })
      : { ok: false, reason: 'offline' };
    if (reset.recovered === true && !targetCheck.ok) {
      reset.recovered = false;
      reset.targetReason = targetCheck.reason;
    }
    if (reset.recovered !== true) {
      reset.recovered = false;
      const info = typeof session?.getInfo === 'function' ? session.getInfo() : {};
      reset.deviceAfter = deviceAxisOf({
        session,
        recovery: { state: info.state, reason: reset.targetReason ?? null },
        portAtStart,
      });
    }
    // 启动日志捕获时长：从复位发出时刻起算 bootLogMs，取消只停止等待、不改执行结果。
    if (boot.requestedMs > 0 && resetSentAt !== null) {
      const elapsed = Date.now() - resetSentAt;
      const waitLeft = Math.max(0, boot.requestedMs - elapsed);
      if (waitLeft > 0) await sleepMs(waitLeft, signal);
      if (signal?.aborted === true) captureAborted = true;
    }
    return { reset, bootLog: settleCapture(boot, resetSentAt) };
  } finally {
    if (typeof off === 'function') off();
    if (timelineStarted && (!captureSettled || !resetAppliedOk) && timeline !== null && typeof timeline.abortResetCapture === 'function') {
      try {
        const stableId = typeof session?.getInfo === 'function' ? session.getInfo()?.stableId ?? null : null;
        timeline.abortResetCapture({ scope, stableId, port: portAtStart });
      } catch {
        // best effort cleanup of pending reset window
      }
    }
  }
}

function finishBoot(boot, resetSentAt, { sawOfflineTransition, captureAborted, recordGap }) {
  if (resetSentAt !== null) boot.capturedMs = Math.max(0, Date.now() - resetSentAt);
  boot.lineCount = boot.lines.length;
  if (captureAborted) {
    boot.aborted = true;
    boot.gap = true;
    recordGap('capture-aborted');
  }
  if (sawOfflineTransition) {
    boot.gap = true;
    recordGap('offline-during-capture');
  }
  if (boot.lost) boot.gap = true;
  if (boot.truncated || boot.omittedLines > 0) {
    boot.gap = true;
    recordGap('boot-log-truncated');
  }
  boot.complete = !boot.truncated && boot.omittedLines === 0 && !boot.lost && !boot.gap && boot.aborted !== true;
  return boot;
}

/**
 * 执行后结果收尾：只补充「会话恢复情况」，不改写「是否执行 / 退出码 / 输出」。
 * 若命令已执行且会话处于等待重连（例如设备复位后重新枚举），按 waitForDeviceMs
 * 有界等待并刷新恢复状态；不会因为等待结果替换工具结果，也绝不自动重试命令。
 */
async function finalizeFlashResult({ result, session, waitForDeviceMs, signal }) {
  if (result === null || typeof result !== 'object' || result.executed !== true) return result;
  let recovery = result.sessionRecovery !== null && typeof result.sessionRecovery === 'object'
    ? { ...result.sessionRecovery }
    : describeSessionRecovery(session, 'resumed');
  if (recovery.pending === true && Number.isInteger(waitForDeviceMs) && waitForDeviceMs > 0
    && typeof session?.waitForOnline === 'function') {
    try {
      const waited = await session.waitForOnline({ timeoutMs: waitForDeviceMs, signal });
      recovery = waited?.online === true
        ? { ...describeSessionRecovery(session, 'auto-recovered'), recovered: true, pending: false, autoRecover: false }
        : describeSessionRecovery(session, recovery.reason);
    } catch (error) {
      recovery = describeSessionRecovery(
        session,
        error?.code === DEVICE_WAIT_CODES.ambiguous ? 'identity-ambiguous' : recovery.reason,
      );
    }
  }
  return { ...result, sessionRecovery: recovery };
}

function createDefaults(deps = {}) {
  return {
    processRunner: deps.processRunner ?? defaultProcessRunner,
    fileSystem: deps.fileSystem ?? { stat, readFile, readdir, mkdir, unlink },
    // 默认解析器保持已验证的旧下划线命令；调用方显式提供 version/commandStyle
    // 或 autoDetect:true 时才先做离线版本/能力探测再选 v5 连字符命令。
    resolveEsptool: deps.resolveEsptool ?? (async () => ({
      command: 'python',
      args: ['-m', 'esptool'],
      detectFromOutput: true,
    })),
    now: deps.now ?? Date.now,
  };
}

/**
 * Build the controlled `serial_flash` tool definition.
 *
 * @param {{
 *   service?: object,
 *   processRunner?: Function,
 *   fileSystem?: { stat: Function, readFile: Function },
 *   resolveEsptool?: Function,
 *   now?: Function,
 *   resolveCallerScope?: ((dshSessionId: unknown) => string | null) | null,
 * }} deps
 * @returns {object}
 */
export function createSerialFlashTool({
  service,
  processRunner,
  fileSystem,
  resolveEsptool,
  now,
  records,
  timeline = null,
  resolveCallerScope = null,
} = {}) {
  const defaults = createDefaults({ processRunner, fileSystem, resolveEsptool, now });
  return buildTool({
    service: service ?? null,
    resolveCallerScope,
    records: records ?? createFlashRecordStore(),
    timeline,
    ...defaults,
  });
}
