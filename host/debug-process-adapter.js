/**
 * D2 调试工具进程适配器：与 D1 的模拟适配器共用同一条 `request/close/stats` 接口，
 * 但把请求交给一个**受控子进程**（生产接真实 OpenOCD 一类工具，测试接假进程夹具）。
 *
 * 这一层只负责 I/O 边界，不解释调试语义：
 * - 一请求一响应，响应按 `id` 配对；**超时/取消后到达的旧响应直接丢弃并计数**，
 *   绝不落到下一条请求上；
 * - stdout 按行分帧：拆帧（半帧留在缓冲）、并帧（一次读多帧）、超长帧（超过上限即
 *   失败并丢弃到下一个换行，避免脏数据继续污染后面的请求）；
 * - 子进程崩溃/缺失/端口占用都映射到**既有**错误族（`device/busy`、
 *   `device/unsupported`、`device/outcome-unknown`、`session/aborted`），不新造前缀；
 * - 只回收自己 `spawn` 出来的子进程：`close()` 只 kill `this.#child`，不按 pid 扫进程表。
 *
 * 工具输出尾部复用 F3 的 `createBoundedText`（64 KiB / 256 KiB 口径），完整原文不在这里
 * 另存一份日志。L3：import L0–L3；不 import 服务、不碰 UI。
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createBoundedText } from './flash-tool.js';
import {
  SERVICE_ERROR_PREFIXES,
  cancelledResult,
  deadlineExceededResult,
  failure,
} from './operation-result.js';

export const DEBUG_FRAME_LIMIT_BYTES = 64 * 1024;
export const DEBUG_REQUEST_TIMEOUT_MS = 2000;
export const DEBUG_OUTPUT_TAIL_CHARS = 256 * 1024;
export const DEBUG_CLOSE_GRACE_MS = 500;
/** 已结算请求 id 的墓碑上限：晚到帧/同 id 复用都不能再落进新请求。 */
export const DEBUG_SETTLED_ID_MAX = 256;

/** 工具报告的错误码 → 既有 Host 域码。表外的一律 `device/outcome-unknown`。 */
const TOOL_ERROR_MAP = Object.freeze({
  busy: 'device/busy',
  'port-busy': 'device/busy',
  BIND_FAILED: 'device/busy',
  'tool-missing': 'device/unsupported',
  not_found: 'device/unsupported',
  ENOENT: 'device/unsupported',
  'frame-too-large': 'device/unsupported',
});

function domainCodeOf(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  if (SERVICE_ERROR_PREFIXES.some((prefix) => raw.startsWith(prefix))) return raw;
  return TOOL_ERROR_MAP[raw] ?? null;
}

function failureOfFrame(frame) {
  const raw = frame?.error !== null && typeof frame?.error === 'object' ? frame.error : {};
  const rawCode = typeof raw.code === 'string' ? raw.code : '';
  const code = domainCodeOf(rawCode) ?? 'device/outcome-unknown';
  const details = raw.details !== null && typeof raw.details === 'object' ? { ...raw.details } : {};
  details.reason = typeof details.reason === 'string' && details.reason !== ''
    ? details.reason
    : code === 'device/busy' ? 'tool-busy' : 'tool-error';
  if (rawCode !== '') details.toolCode = rawCode;
  return failure(code, typeof raw.message === 'string' && raw.message !== '' ? raw.message : 'debug tool reported an error', { details });
}

/**
 * @param {{
 *   command: string,
 *   args?: string[],
 *   env?: object,
 *   spawn?: Function,
 *   now?: () => number,
 *   frameLimitBytes?: number,
 *   requestTimeoutMs?: number,
 *   tailChars?: number,
 *   closeGraceMs?: number,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 * }} options
 */
export function createDebugProcessAdapter({
  command,
  args = [],
  env = process.env,
  spawn = nodeSpawn,
  now = Date.now,
  frameLimitBytes = DEBUG_FRAME_LIMIT_BYTES,
  requestTimeoutMs = DEBUG_REQUEST_TIMEOUT_MS,
  tailChars = DEBUG_OUTPUT_TAIL_CHARS,
  closeGraceMs = DEBUG_CLOSE_GRACE_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  if (typeof command !== 'string' || command.trim() === '') throw new TypeError('debug process adapter 需要 command');
  if (typeof spawn !== 'function') throw new TypeError('debug process adapter spawn 必须是函数');

  let child = null;
  let startPromise = null;
  let failed = null;
  let closing = false;
  let closePromise = null;
  let exitInfo = null;
  let sequence = 0;
  let buffer = '';
  let discardUntilNewline = false;
  const decoder = new StringDecoder('utf8');
  const pending = new Map();
  const settledIds = new Set();
  const outTail = createBoundedText(tailChars);
  const errTail = createBoundedText(tailChars);
  let timers = 0;
  let listeners = 0;
  const counters = {
    frames: 0,
    requests: 0,
    lateResponses: 0,
    invalidFrames: 0,
    oversizedFrames: 0,
    timeouts: 0,
    crashes: 0,
  };

  function stats() {
    return {
      processes: child !== null && child.exitCode === null && exitInfo === null ? 1 : 0,
      timers,
      listeners,
      pending: pending.size,
      pid: child?.pid ?? null,
      closed: closing,
      failed: failed !== null,
      ...counters,
    };
  }

  function output() {
    return {
      stdout: outTail.text(),
      stderr: errTail.text(),
      stdoutChars: outTail.total(),
      stdoutOmittedChars: outTail.omitted(),
      stderrChars: errTail.total(),
      stderrOmittedChars: errTail.omitted(),
    };
  }

  function settle(id, result) {
    const entry = pending.get(id);
    if (entry === undefined) return false;
    pending.delete(id);
    settledIds.add(id);
    while (settledIds.size > DEBUG_SETTLED_ID_MAX) {
      const oldest = settledIds.values().next().value;
      if (oldest === undefined) break;
      settledIds.delete(oldest);
    }
    if (entry.timer !== null) {
      clearTimer(entry.timer);
      entry.timer = null;
      timers -= 1;
    }
    if (entry.listener !== null) {
      entry.signal?.removeEventListener?.('abort', entry.listener);
      entry.listener = null;
      listeners -= 1;
    }
    entry.resolve(result);
    return true;
  }

  function failAll(result) {
    for (const id of [...pending.keys()]) settle(id, result);
  }

  function onExit(code, signal) {
    exitInfo = { code: Number.isInteger(code) ? code : null, signal: signal ?? null };
    if (closing) return;
    counters.crashes += 1;
    const crash = failure('device/outcome-unknown', '调试工具进程已退出', {
      details: { reason: 'tool-crashed', exitCode: exitInfo.code, signal: exitInfo.signal },
    });
    failed = crash;
    failAll(crash);
  }

  function handleFrame(line) {
    const text = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (text.trim() === '') return;
    let frame;
    try {
      frame = JSON.parse(text);
    } catch {
      counters.invalidFrames += 1;
      return;
    }
    if (frame === null || typeof frame !== 'object' || Array.isArray(frame)) {
      counters.invalidFrames += 1;
      return;
    }
    if (!Object.hasOwn(frame, 'id')) {
      counters.invalidFrames += 1;
      return;
    }
    const id = String(frame.id);
    if (settledIds.has(id) || !pending.has(id)) {
      // 晚到/未知/同 id 复用后的旧响应：丢弃，绝不匹配给下一条请求。
      counters.lateResponses += 1;
      return;
    }
    counters.frames += 1;
    if (frame.ok === true) {
      settle(id, { ok: true, simulated: frame.simulated === true, value: frame.value ?? null });
      return;
    }
    if (frame.ok === false) {
      settle(id, failureOfFrame(frame));
      return;
    }
    counters.invalidFrames += 1;
    settle(id, failure('device/outcome-unknown', '调试工具响应缺少 ok 布尔值', { details: { reason: 'invalid-frame' } }));
  }

  function drain() {
    if (discardUntilNewline) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) {
        buffer = '';
        return;
      }
      buffer = buffer.slice(newline + 1);
      discardUntilNewline = false;
    }
    let newline = buffer.indexOf('\n');
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line, 'utf8') > frameLimitBytes) {
        counters.oversizedFrames += 1;
        failAll(failure('device/unsupported', '调试工具单帧超过上限', {
          details: { reason: 'frame-too-large', limitBytes: frameLimitBytes },
        }));
        // 整行已经拿到：丢掉这一帧后继续解析后面的完整帧，不把下一帧一起丢掉。
        newline = buffer.indexOf('\n');
        continue;
      }
      handleFrame(line);
      newline = buffer.indexOf('\n');
    }
    if (Buffer.byteLength(buffer, 'utf8') > frameLimitBytes) {
      counters.oversizedFrames += 1;
      failAll(failure('device/unsupported', '调试工具单帧超过上限', {
        details: { reason: 'frame-too-large', limitBytes: frameLimitBytes },
      }));
      discardUntilNewline = true;
      buffer = '';
    }
  }

  function start() {
    if (closing) return Promise.resolve(failure('session/closed', '调试工具适配器已关闭'));
    if (startPromise !== null) return startPromise;
    startPromise = new Promise((resolve) => {
      let resolved = false;
      const resolveOnce = (result) => {
        if (resolved) return;
        resolved = true;
        resolve(result);
      };
      try {
        child = spawn(command, args, {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
        });
      } catch (error) {
        failed = failure('device/unsupported', `调试工具无法启动：${error?.code ?? error?.message ?? error}`, {
          details: { reason: error?.code === 'ENOENT' ? 'tool-missing' : 'tool-start-failed' },
        });
        resolveOnce(failed);
        return;
      }
      child.stdout?.on('data', (chunk) => {
        const text = decoder.write(chunk);
        outTail.push(text);
        buffer += text;
        drain();
      });
      child.stderr?.on('data', (chunk) => {
        errTail.push(decoder.write(chunk));
      });
      child.once('spawn', () => {
        resolveOnce({ ok: true, value: { pid: child.pid ?? null } });
      });
      child.once('error', (error) => {
        const missing = error?.code === 'ENOENT';
        failed = failure(missing ? 'device/unsupported' : 'device/outcome-unknown', `调试工具启动失败：${error?.message ?? error}`, {
          details: { reason: missing ? 'tool-missing' : 'tool-start-failed', cause: error?.code ?? null },
        });
        resolveOnce(failed);
        failAll(failed);
        exitInfo = exitInfo ?? { code: null, signal: null };
      });
      child.once('exit', onExit);
    });
    return startPromise;
  }

  async function request({ id = null, operationId = null, method = 'step', params = {}, signal = null, timeoutMs = requestTimeoutMs, latencyMs = null } = {}) {
    const started = await start();
    if (started.ok !== true) return started;
    if (failed !== null) return failed;
    if (closing) return cancelledResult({ operationId: typeof operationId === 'string' ? operationId : typeof id === 'string' ? id : undefined, reason: 'close' });
    const requestId = typeof id === 'string' && id !== '' ? id : `debug-req-${++sequence}`;
    const terminalId = typeof operationId === 'string' && operationId !== '' ? operationId : requestId;
    if (pending.has(requestId)) {
      return failure('session/validation-failed', `调试请求号 ${requestId} 已在途`, { details: { reason: 'request-in-flight', requestId } });
    }
    if (settledIds.has(requestId)) {
      // N4：同 id 复用会让旧晚到帧和新响应无法区分；已结算的 id 必须换新。
      return failure('session/validation-failed', `调试请求号 ${requestId} 已结算，不能复用`, { details: { reason: 'request-id-reused', requestId } });
    }
    counters.requests += 1;
    return new Promise((resolve) => {
      const entry = {
        id: requestId,
        terminalId,
        resolve,
        timer: null,
        listener: null,
        signal,
      };
      pending.set(requestId, entry);
      const settleOnce = (result) => settle(requestId, result);
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
        entry.listener = () => settleOnce(cancelledResult({ operationId: terminalId, reason: 'caller' }));
        if (signal.aborted === true) {
          entry.listener = null;
          settleOnce(cancelledResult({ operationId: terminalId, reason: 'caller' }));
          return;
        }
        signal.addEventListener('abort', entry.listener, { once: true });
        listeners += 1;
      }
      const limit = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : requestTimeoutMs;
      entry.timer = setTimer(() => {
        entry.timer = null;
        timers -= 1;
        counters.timeouts += 1;
        settleOnce(deadlineExceededResult({ operationId: terminalId }));
      }, limit);
      timers += 1;
      try {
        child.stdin.write(`${JSON.stringify({
          id: requestId,
          method,
          params,
          ...Number.isInteger(latencyMs) ? { latencyMs } : {},
        })}\n`);
      } catch (error) {
        settleOnce(failure('device/outcome-unknown', `调试请求写入失败：${error?.message ?? error}`, {
          details: { reason: 'write-failed' },
        }));
      }
    });
  }

  function close() {
    if (closePromise !== null) return closePromise;
    closePromise = (async () => {
      closing = true;
      for (const [id, entry] of [...pending.entries()]) {
        settle(id, cancelledResult({ operationId: entry.terminalId ?? id, reason: 'close' }));
      }
      const target = child;
      if (target === null || target.exitCode !== null || exitInfo !== null) {
        return { ok: true, value: { closed: true, alreadyClosed: false, exitCode: exitInfo?.code ?? target?.exitCode ?? null } };
      }
      await new Promise((resolve) => {
        let finished = false;
        let killTimer = null;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (killTimer !== null) {
            clearTimer(killTimer);
            killTimer = null;
          }
          resolve();
        };
        target.once('exit', finish);
        try {
          target.kill('SIGTERM');
        } catch {
          // 可能已经退出。
        }
        killTimer = setTimer(() => {
          killTimer = null;
          try {
            target.kill('SIGKILL');
          } catch {
            // 可能已经退出。
          }
          finish();
        }, closeGraceMs);
      });
      decoder.end();
      return { ok: true, value: { closed: true, alreadyClosed: false, exitCode: exitInfo?.code ?? target.exitCode ?? null } };
    })();
    return closePromise;
  }

  function ownsPid(pid) {
    return child !== null && child.pid === pid;
  }

  return Object.freeze({ start, request, close, stats, output, ownsPid });
}
