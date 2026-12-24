import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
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
import {
  FLASH_ACTION_VALUES,
  FLASH_PARAMETERS,
  FLASH_TOOL_DESCRIPTION,
} from './flash-parameters.js';

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_OUTPUT_BYTES = 8 * 1024;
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

function parseArgs(args = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, result: invalidArguments('arguments must be an object') };
  }
  const forbidden = Object.keys(args).filter((key) => key === 'scope' || key === 'projectKey' || key === 'project' || key === 'agent');
  if (forbidden.length > 0) {
    return { ok: false, result: invalidArguments(`arguments must not carry scope fields: ${forbidden.join(', ')}`) };
  }
  if (!ACTION_VALUES.includes(args.action)) {
    return { ok: false, result: invalidArguments(`action must be one of ${ACTION_VALUES.join(', ')}`) };
  }
  if (args.portPath !== undefined && typeof args.portPath !== 'string') {
    return { ok: false, result: invalidArguments('portPath must be a string') };
  }
  if (args.sessionId !== undefined && typeof args.sessionId !== 'string') {
    return { ok: false, result: invalidArguments('sessionId must be a string') };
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

  return {
    ok: true,
    value: {
      action: args.action,
      portPath: normalizePortPath(args.portPath),
      sessionId: typeof args.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : null,
      firmwarePath: normalizePortPath(args.firmwarePath),
      offset: normalizeOffset(args.offset),
      expectedChip: normalizeChip(args.expectedChip),
      baudRate: args.baudRate ?? DEFAULT_BAUD_RATE,
      verify: args.verify !== false,
      timeoutMs: args.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      waitForDeviceMs: args.waitForDeviceMs ?? 0,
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
async function ensureDeviceOnline({ session, info, identity, waitForDeviceMs, signal, service, scope }) {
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
    const code = serviceErrorCode(error, DEVICE_WAIT_CODES.offline, ERROR_CODE_FAMILIES.device);
    return { ok: false, result: failure(code, error instanceof Error ? error.message : String(error), { state: sessionState(session) }) };
  }
  if (waited?.online !== true) {
    return {
      ok: false,
      result: failure(DEVICE_WAIT_CODES.timeout, `设备在 ${waitForDeviceMs}ms 内未上线`, {
        state: waited?.state ?? sessionState(session),
      }),
    };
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
 * 唯一可信目标解析（P0-1 / P0-2）：只从 `exec.scope` 取作用域，按显式 `sessionId`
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
    // 只按显式 sessionId 查找：scope 内"最新会话"会在换设备/并发打开时漂移，
    // 必须在调用方解析出唯一目标后显式传入（P0-1 / P0-2）。
    if (requestedId === null) {
      return {
        ok: false,
        result: failure('flash/session-required', '烧录必须先解析并显式传入 sessionId，禁止使用默认最新会话'),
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
  // 显式 sessionId 与活动会话不一致时拒绝（跨项目/歧义目标）。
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
function createProbeFieldScanner() {
  const fields = { chip: null, mac: null, flashSize: null };
  let partial = '';
  const scanLine = (line) => {
    if (fields.chip === null) {
      fields.chip = /Chip is\s+([^\s(]+)/i.exec(line)?.[1]
        ?? /Chip type:\s+([^\s(]+)/i.exec(line)?.[1]
        ?? null;
    }
    if (fields.mac === null) fields.mac = /MAC:\s*([0-9a-f:]{17})/i.exec(line)?.[1] ?? null;
    if (fields.flashSize === null) fields.flashSize = /Flash size:\s*([^\r\n]+)/i.exec(line)?.[1]?.trim() ?? null;
  };
  return {
    push(chunk) {
      const value = typeof chunk === 'string' ? chunk : String(chunk ?? '');
      if (value === '') return;
      partial += value;
      let newline = partial.indexOf('\n');
      while (newline >= 0) {
        scanLine(partial.slice(0, newline).replace(/\r$/, ''));
        partial = partial.slice(newline + 1);
        newline = partial.indexOf('\n');
      }
      // 一整行都没有换行（异常工具）：先扫一遍，再只留尾部等下一块。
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
      return { chip: fields.chip, mac: fields.mac, flashSize: fields.flashSize };
    },
  };
}

function commandPreview(chip, port, baudRate, verify, offset, firmwarePath) {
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
    'write_flash',
    ...verify === false ? ['--no-verify'] : [],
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
    return { command: value.trim(), args: [], supportsNoVerify: true };
  }
  if (Array.isArray(value) && value.length > 0 && typeof value[0] === 'string') {
    return { command: value[0], args: value.slice(1), supportsNoVerify: true };
  }
  if (typeof value === 'object' && typeof value.command === 'string' && value.command !== '') {
    return {
      command: value.command,
      args: Array.isArray(value.args) ? value.args.map(String) : [],
      supportsNoVerify: value.supportsNoVerify !== false && value.noVerify !== false,
    };
  }
  return null;
}

async function resolveEsptoolSafe(resolveEsptool) {
  try {
    return normalizeEsptool(await resolveEsptool());
  } catch {
    return null;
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

async function runEsptool({ processRunner, esptool, extraArgs, signal, timeoutMs, onStdout, onStderr, observe }) {
  let stdoutStreamed = false;
  let stderrStreamed = false;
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
  try {
    const raw = processRunner.length >= 2
      ? await processRunner(esptool.command, [...esptool.args, ...extraArgs], options)
      : await processRunner({ command: esptool.command, args: [...esptool.args, ...extraArgs], ...options });
    const result = processResult(raw);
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
  } catch (error) {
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
    },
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

async function buildPlan({ args, fileSystem, service, scope, identity, port }) {
  const firmwarePath = args.firmwarePath;
  const offset = args.offset;
  const targetPort = lockedPortOf(args, identity, port);
  if (firmwarePath === null || offset === null || targetPort === null) {
    return {
      ok: false,
      result: failure(
        'flash/invalid-plan',
        'plan and flash require firmwarePath, an explicit offset, and an active session with a path',
      ),
    };
  }
  if (identity !== undefined && identity !== null && identity.path !== null
    && targetPort.toUpperCase() !== normalizePortPath(identity.path)?.toUpperCase()) {
    return { ok: false, result: failure('flash/port-mismatch', `Plan port ${targetPort} does not match session ${identity.id}`) };
  }

  const firmware = await readFirmware(fileSystem, firmwarePath);
  if (!firmware.ok) return firmware;
  const chip = args.expectedChip ?? 'esp32';

  const plan = {
    firmwarePath: firmware.value.path,
    firmware: firmware.value,
    size: firmware.value.size,
    sha256: firmware.value.sha256,
    hash: firmware.value.sha256,
    firmwareSize: firmware.value.size,
    firmwareHash: firmware.value.sha256,
    port: targetPort,
    chip,
    baudRate: args.baudRate,
    offset,
    verify: args.verify,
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
        'write_flash',
        ...args.verify === false ? ['--no-verify'] : [],
        offset,
        firmwarePath,
      ],
    },
    commandPreview: commandPreview(chip, targetPort, args.baudRate, args.verify, offset, firmwarePath),
  };

  return { ok: true, value: plan };
}

function chipsMatch(actual, expected) {
  const normalize = (value) => String(value ?? '').toLowerCase().replace(/[\s_-]+/g, '');
  return normalize(actual) === normalize(expected);
}

async function runProbe({ args, processRunner, resolveEsptool, signal, output = null, beforeRun = null }) {
  const port = args.portPath ?? args.activePort;
  if (port === null) return failure('flash/invalid-plan', 'probe requires portPath or an active session');
  const esptool = await resolveEsptoolSafe(resolveEsptool);
  if (esptool === null) return failure('flash/esptool-missing', 'esptool is not available');
  // 异步解析工具完成后再核一次身份：解析器可能是异步的（默认也是 async 函数），
  // 期间换设备/关闭/代次变化都不能把 chip_id 发给新目标。
  if (typeof beforeRun === 'function') {
    const allowed = await beforeRun();
    if (allowed !== true) {
      return failure(DEVICE_WAIT_CODES.ambiguous, '异步准备完成后设备身份或端口发生变化，已中止');
    }
  }

  const fields = createProbeFieldScanner();
  let result;
  try {
    result = await runEsptool({
      processRunner,
      esptool,
      extraArgs: ['--port', port, 'chip_id'],
      signal,
      timeoutMs: args.timeoutMs,
      onStdout: output === null ? undefined : (text) => output(text),
      onStderr: output === null ? undefined : (text) => output(text),
      // F3：字段边流边提取，不依赖运行结束后还留着完整输出。
      observe: (text) => fields.push(text),
    });
  } catch (error) {
    return failure('flash/esptool-missing', error.message ?? String(error));
  }

  if (output !== null && result.stdoutStreamed === false && result.stdout !== '') output(result.stdout);
  if (output !== null && result.stderrStreamed === false && result.stderr !== '') output(result.stderr);
  // runner 没走回调、只回静态 stdout/stderr 时，把（有界的）返回串补进扫描器；与回填同口径。
  if (result.stdoutStreamed === false && result.stdout !== '') fields.push(result.stdout);
  if (result.stderrStreamed === false && result.stderr !== '') fields.push(result.stderr);

  const parsed = fields.finish();
  if (result.timedOut) {
    if (parsed.chip !== null) {
      return {
        ok: true,
        action: 'probe',
        port,
        chip: parsed.chip,
        mac: parsed.mac,
        flashSize: parsed.flashSize,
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
    return { ...failure(code, `esptool probe failed with exit code ${String(result.exitCode)}`), ...boundedProcess(result) };
  }

  return {
    ok: true,
    action: 'probe',
    port,
    chip: parsed.chip,
    mac: parsed.mac,
    flashSize: parsed.flashSize,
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

function workflowEvent(service, text, kind, scope) {
  try {
    if (typeof service?.appendWorkflowEvent === 'function') {
      service.appendWorkflowEvent(text, kind, { scope });
    }
  } catch {
    // Workflow annotations must never break the operation.
  }
}

async function runStandaloneProbe({ args, service, processRunner, resolveEsptool, signal, scope, cancelRequested, operationId }) {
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

  try {
    return await service.withFlashSuspended('probe', async (flash) => {
      if (cancelled()) return cancelledResult({ operationId, reason: 'caller' });
      if (!await identityStillMatches(session, identity, flash)) {
        return failure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止探测');
      }
      flash.event(`Probe plan ready: ${port}.`, 'plan');
      const result = await runProbe({
        args: { ...args, portPath: port, activePort: port },
        processRunner,
        resolveEsptool,
        signal,
        output: flash.output,
        beforeRun: async () => await identityStillMatches(session, identity, flash),
      });
      if (!await identityStillMatches(session, identity, flash)) {
        return failure(DEVICE_WAIT_CODES.ambiguous, '探测期间设备身份或端口发生变化，已中止');
      }
      if (resultIsDeviceLost(result)) {
        flash.markDeviceLost('烧录期间设备离线，等待重新出现');
      }
      flash.event(
        result.ok ? `Probe succeeded: ${result.chip ?? 'unknown chip'}.` : `Probe failed: ${result.error.code}.`,
        result.ok ? 'success' : 'failure',
      );
      return result;
    }, { scope, sessionId: identity.id, identity });
  } catch (error) {
    const code = error?.code === 'session/not-found'
      ? 'session/not-found'
      : codeInFamily(error?.code, ERROR_CODE_FAMILIES.device)
        ? error.code
        : 'flash/probe-failed';
    workflowEvent(service, `Probe failed: ${error instanceof Error ? error.message : String(error)}`, 'failure', scope);
    return failure(code, error instanceof Error ? error.message : String(error));
  }
}

async function runFlashOperation({ action, args, service, processRunner, fileSystem, resolveEsptool, exec, startTime, now, scope }) {
  const target = resolveTarget({ args, service, scope });
  if (!target.ok) return target.result;
  let { session, identity, port } = target;

  const online = await ensureDeviceOnline({
    session,
    info: null,
    identity,
    waitForDeviceMs: args.waitForDeviceMs,
    signal: exec?.signal,
    service,
    scope,
  });
  if (!online.ok) {
    workflowEvent(service, `${action} blocked: ${online.result.error.message}`, 'failure', scope);
    return online.result;
  }
  if (online.identity !== undefined) {
    session = online.session;
    identity = online.identity;
    port = online.port;
  }
  // 等待设备期间可能已经取消：确认端口/建计划之前先停在安全点。
  if (typeof exec?.cancelRequested === 'function' && exec.cancelRequested() === true) {
    return cancelledResult({ operationId: exec?.operationId, reason: 'caller' });
  }

  const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
  if (!live.ok) return live.result;
  if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
    || live.identity.generation !== identity.generation
    || (port !== null && live.port !== null && live.port.toUpperCase() !== port.toUpperCase())) {
    return failure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止烧录');
  }
  const confirmedPort = live.port ?? port;
  if (confirmedPort === null) {
    return failure('flash/invalid-plan', `${action} requires an active serial session with a path`);
  }
  const operationArgs = { ...args, portPath: confirmedPort };

  let plan = null;
  if (action === 'flash') {
    const built = await buildPlan({ args: operationArgs, fileSystem, identity, port: confirmedPort });
    if (!built.ok) {
      workflowEvent(service, `Flash plan failed: ${built.result.error.message}`, 'failure', scope);
      return built.result;
    }
    plan = built.value;
    workflowEvent(
      service,
      `Flash plan ready: ${plan.firmwarePath} (${plan.size} bytes, SHA-256 ${plan.sha256}) to ${plan.port} at ${plan.offset} with ${plan.chip}.`,
      'plan',
      scope,
    );
  } else {
    plan = {
      port: confirmedPort,
      chip: args.expectedChip ?? 'esp32',
      baudRate: args.baudRate,
      offset: null,
      verify: args.verify,
    };
    workflowEvent(service, `Erase plan ready: ${confirmedPort} with ${plan.chip} at ${plan.baudRate} baud.`, 'plan', scope);
  }

  const esptool = await resolveEsptoolSafe(resolveEsptool);
  if (esptool === null) {
    workflowEvent(service, `${action} failed: esptool is not available.`, 'failure', scope);
    return failure('flash/esptool-missing', 'esptool is not available');
  }
  if (action === 'flash' && args.verify === false && esptool.supportsNoVerify === false) {
    workflowEvent(service, `${action} failed: esptool does not support --no-verify.`, 'failure', scope);
    return failure('flash/invalid-plan', 'esptool does not support --no-verify; verify:false cannot be honored');
  }

  let commandExecuted = false;
  try {
    const flashResult = await service.withFlashSuspended(action, async (flash) => {
      let operationResult = null;
      if (typeof exec?.cancelRequested === 'function' && exec.cancelRequested() === true) {
        return cancelledResult({ operationId: exec?.operationId, reason: 'caller' });
      }
      // 每次外部调用前重新校验唯一可信身份与路径；换设备/关闭/不确定即中止。
      if (!await identityStillMatches(session, identity, flash)) {
        return failure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止');
      }

      if (args.expectedChip !== null) {
        // The probe runs inside the same suspended window as the write so esptool
        // never competes with the Host Session for the COM port.
        flash.event(`${action} will verify expected chip ${args.expectedChip} while suspended.`, 'start');
      }

      let canWrite = true;
      if (!await identityStillMatches(session, identity, flash)) {
        operationResult = failure(DEVICE_WAIT_CODES.ambiguous, '烧录窗口内设备身份或端口发生变化，已中止');
        flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
        canWrite = false;
      }

      if (canWrite && args.expectedChip !== null) {
        const probe = await runProbe({
          args: { ...operationArgs, activePort: port },
          processRunner,
          resolveEsptool,
          signal: exec?.signal,
          output: flash.output,
          beforeRun: async () => await identityStillMatches(session, identity, flash),
        });
        if (!probe.ok) {
          operationResult = probe;
          if (resultIsDeviceLost(probe)) flash.markDeviceLost('烧录期间设备离线，等待重新出现');
          flash.event(`${action} failed: ${probe.error.message}`, 'failure');
          canWrite = false;
        } else if (!chipsMatch(probe.chip, args.expectedChip)) {
          operationResult = failure(
            'flash/chip-mismatch',
            `Expected chip ${args.expectedChip}, detected ${probe.chip ?? 'unknown'}`,
            { probe },
          );
          flash.event(
            `${action} blocked: expected chip ${args.expectedChip}, detected ${probe.chip ?? 'unknown'}.`,
            'failure',
          );
          canWrite = false;
        } else {
          flash.event(`Chip probe matched ${probe.chip}.`, 'probe');
        }
      }

      if (canWrite && !await identityStillMatches(session, identity, flash)) {
        operationResult = failure(DEVICE_WAIT_CODES.ambiguous, '芯片探测后设备身份或端口发生变化，已中止写入');
        flash.event(`${action} blocked: ${operationResult.error.message}`, 'failure');
        canWrite = false;
      }

      // F2：写闪存之前的最后一个安全点。取消到了这里就停——一次都没有真正写；
      // 若取消在 `runEsptool` 开始之后才到，分派器的 finish 策略不会中止 signal，本次写完。
      if (canWrite && typeof exec?.cancelRequested === 'function' && exec.cancelRequested() === true) {
        operationResult = cancelledResult({ operationId: exec?.operationId, reason: 'caller' });
        flash.event(`${action} cancelled before writing (safe point).`, 'failure');
        canWrite = false;
      }

      if (canWrite) {
        const commandArgs = action === 'flash'
          ? [...esptool.args, '--chip', plan.chip, '--port', plan.port, '--baud', String(plan.baudRate), 'write_flash',
              ...plan.verify === false ? ['--no-verify'] : [], plan.offset, plan.firmwarePath]
          : [...esptool.args, '--chip', plan.chip, '--port', plan.port, '--baud', String(plan.baudRate), 'erase_flash'];

        let result;
        let commandStarted = false;
        try {
          commandStarted = true;
          result = await runEsptool({
            processRunner,
            esptool,
            extraArgs: commandArgs.slice(esptool.args.length),
            signal: exec?.signal,
            timeoutMs: args.timeoutMs,
            onStdout: flash.output,
            onStderr: flash.output,
          });
        } catch (error) {
          const notFound = error?.code === 'ENOENT';
          commandExecuted = commandStarted && !notFound;
          operationResult = failure(
            notFound ? 'flash/esptool-missing' : 'flash/write-failed',
            error instanceof Error ? error.message : String(error),
            { executed: commandExecuted, exitCode: null },
          );
          flash.event(`${action} failed: ${operationResult.error.message}`, 'failure');
        }

        if (result !== undefined) {
          // 执行已经发生：先按 esptool 的真实结果结算「是否执行 / 退出码 / 输出」，
          // 不在结果之后用事后身份扫描覆写它。设备复位/重枚举、目录暂时失败或身份
          // 变化属于「会话恢复情况」，由 withFlashSuspended 单独报告；已执行过的
          // 擦写不能再说成从未执行，也不能因退出码 0 就宣称设备已重新上线。
          const notSpawned = result.errorCode === 'ENOENT'
            || (result.exitCode === null && !result.timedOut && !result.aborted && isEsptoolMissing(result));
          const executed = commandStarted && !notSpawned;
          commandExecuted = executed;
          if (result.stdoutStreamed === false && result.stdout !== '') flash.output(result.stdout);
          if (result.stderrStreamed === false && result.stderr !== '') flash.output(result.stderr);

          const bounded = boundedProcess(result);
          const exitCode = result.exitCode ?? null;
          if (result.timedOut) {
            operationResult = {
              ...failure('flash/timeout', 'esptool operation timed out', { executed, exitCode, ...bounded, durationMs: now() - startTime }),
            };
          } else if (result.aborted) {
            operationResult = {
              ...failure('flash/aborted', 'esptool operation was aborted', { executed, exitCode, ...bounded, durationMs: now() - startTime }),
            };
          } else if (result.exitCode !== 0) {
            const code = esptoolFailureCode(result, 'flash/write-failed');
            operationResult = {
              ...failure(code, `esptool exited with code ${String(result.exitCode)}`, { executed, exitCode, ...bounded, durationMs: now() - startTime }),
            };
          } else {
            operationResult = {
              ok: true,
              action,
              sessionId: identity.id,
              plan,
              port: plan.port,
              executed,
              exitCode: result.exitCode,
              durationMs: now() - startTime,
              verification: action === 'flash' ? (plan.verify ? 'passed' : 'skipped') : null,
              ...bounded,
            };
          }

          if (
            resultIsDeviceLost(operationResult)
            || isDeviceLostOutput(`${result.stdout}\n${result.stderr}`)
          ) {
            if (!operationResult.ok && operationResult.error.code !== 'flash/device-lost') {
              operationResult = {
                ...operationResult,
                error: { ...operationResult.error, code: 'flash/device-lost' },
              };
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

      return operationResult ?? failure('flash/write-failed', 'Flash operation did not complete', { executed: false });
    }, { scope, sessionId: identity.id, identity });
    return await finalizeFlashResult({
      result: flashResult,
      session,
      waitForDeviceMs: args.waitForDeviceMs,
      signal: exec?.signal,
    });
  } catch (error) {
    const code = error?.code === 'ENOENT'
      ? 'flash/esptool-missing'
      : error?.code === 'session/not-found'
        ? 'session/not-found'
        : codeInFamily(error?.code, ERROR_CODE_FAMILIES.device)
          ? error.code
          : codeInFamily(error?.code, ERROR_CODE_FAMILIES.port)
            ? 'flash/port-busy'
            : 'flash/write-failed';
    workflowEvent(service, `${action} failed: ${error instanceof Error ? error.message : String(error)}`, 'failure', scope);
    return failure(code, error instanceof Error ? error.message : String(error), { executed: commandExecuted });
  }
}

/** 单飞拒绝的码：§4.4 C 烧录的"单飞：同时只允许一个烧录（现有约束）"。 */
const FLASH_BUSY_CODE = 'flash/port-busy';

function buildTool({ service, processRunner, fileSystem, resolveEsptool, now, resolveCallerScope }) {
  // 单飞位：一个工具实例就是一台主机上的烧录面，同时只许一次烧录在飞。
  // 它在 `finally` 里放行——烧录失败、抛异常、被取消都算"这次结束了"，
  // 否则一次崩溃会把剩下的烧录全部永久拒成 busy。
  let inFlight = null;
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
      const parsed = parseArgs(args);
      if (!parsed.ok) return parsed.result;
      if (inFlight !== null) {
        return failure(
          FLASH_BUSY_CODE,
          `another flash is already in flight (${inFlight}); wait for it to finish before flashing again`,
        );
      }
      const values = parsed.value;
      const label = `${values.action}${values.portPath === null || values.portPath === undefined ? '' : ` ${values.portPath}`}`;
      inFlight = label;
      try {
        return await runParsed({ values, exec });
      } finally {
        inFlight = null;
      }
    },
  };

  async function runParsed({ values, exec }) {
    // F2：烧录的取消只在安全点生效。真正开写之前都是安全点；写开始后由分派器的
    // `finish` 策略保证 signal 不会中止（不 kill esptool），本次烧录写完为止。
    if (typeof exec?.cancelRequested === 'function' && exec.cancelRequested() === true) {
      return cancelledResult({ operationId: exec?.operationId, reason: 'caller' });
    }
    // 唯一可信作用域：exec.scope 由动作面从验证后的令牌填入；绝不从 exec 的其它
    // 项目提示回退，否则默认桶会借执行上下文跨项目接管会话（P0-1）。
    const scope = trustedExecutionScope(exec);
    if (scope === null || scope.level !== 'project') {
      return failure('session/scope-required', '烧录需要项目级可信作用域，禁止 global/session/缺失作用域直接烧录');
    }
    const startTime = now();

    // 所有动作先按显式 sessionId 解析同一唯一可信目标；任何跨项目/歧义/端口冲突
    // 都在启动进程前拒绝（不自动挑"最新会话"）。
    const target = resolveTarget({ args: values, service, scope });
    if (!target.ok) return target.result;
    let { session, identity, port } = target;

    if (values.action === 'plan') {
      const online = await ensureDeviceOnline({
        session,
        info: null,
        identity,
        waitForDeviceMs: values.waitForDeviceMs,
        signal: exec?.signal,
        service,
        scope,
      });
      if (!online.ok) return online.result;
      if (online.identity !== undefined) {
        session = online.session;
        identity = online.identity;
        port = online.port;
      }
      const live = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
      if (!live.ok) return live.result;
      if (live.identity.id !== identity.id || live.identity.stableId !== identity.stableId
        || live.identity.generation !== identity.generation
        || (port !== null && live.port.toUpperCase() !== port.toUpperCase())) {
        return failure(DEVICE_WAIT_CODES.ambiguous, '等待期间设备身份或端口发生变化，已中止计划');
      }
      if (values.verify === false) {
        const esptool = await resolveEsptoolSafe(resolveEsptool);
        if (esptool !== null && esptool.supportsNoVerify === false) {
          return failure('flash/invalid-plan', 'esptool does not support --no-verify; verify:false cannot be honored');
        }
      }
      const built = await buildPlan({
        args: { ...values, portPath: port }, fileSystem, identity, port,
      });
      if (!built.ok) return built.result;
      // 读固件/解析工具都是异步准备：完成后重新解析同一目标，关闭/换设备/同身份
      // 重连（代次变化）都必须中止，不能把旧计划当成当前会话的答案。
      const after = resolveTarget({ args: { sessionId: identity.id, portPath: port }, service, scope });
      if (!after.ok) return after.result;
      if (after.identity.id !== identity.id
        || after.identity.stableId !== identity.stableId
        || after.identity.generation !== identity.generation
        || (port !== null && after.port !== null && after.port.toUpperCase() !== port.toUpperCase())
        || after.identity.state === 'closed'
        || after.identity.state === 'disconnected') {
        return failure(DEVICE_WAIT_CODES.ambiguous, '计划准备期间设备身份或端口发生变化，已中止计划');
      }
      return { ok: true, action: 'plan', sessionId: identity.id, ...built.value };
    }

    if (values.action === 'probe') {
      return runStandaloneProbe({
        args: values,
        service,
        processRunner,
        resolveEsptool,
        signal: exec?.signal,
        scope,
        cancelRequested: exec?.cancelRequested,
        operationId: exec?.operationId,
      });
    }

    const result = await runFlashOperation({
      action: values.action,
      args: values,
      service,
      processRunner,
      fileSystem,
      resolveEsptool,
      exec,
      startTime,
      now,
      scope,
    });
    // 执行前拒绝（身份/计划/端口/取消等）在开始 esptool 之前返回，统一明确标为
    // executed:false，与「已执行（无论退出码）」分开。
    if (result !== null && typeof result === 'object' && result.ok !== true && result.executed === undefined) {
      return { ...result, executed: false };
    }
    return result;
  }
}

async function defaultProcessRunner(command, args, { signal, timeoutMs, onStdout, onStderr } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        windowsHide: true,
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
    const kill = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // The child may already have exited.
      }
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // The child may already have exited.
        }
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
    fileSystem: deps.fileSystem ?? { stat, readFile },
    resolveEsptool: deps.resolveEsptool ?? (async () => ({ command: 'python', args: ['-m', 'esptool'] })),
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
  resolveCallerScope = null,
} = {}) {
  const defaults = createDefaults({ processRunner, fileSystem, resolveEsptool, now });
  return buildTool({
    service: service ?? null,
    resolveCallerScope,
    ...defaults,
  });
}
