/**
 * OpenOCD/SWD Flash 后端（L4 外部工具适配器）。
 *
 * 复用既有 `debug-openocd-adapter.js` 的进程/本机 Tcl 控制口/关闭回收边界，
 * 只新增两条明确的 Flash Tcl 命令边界（`program_esp` / `flash erase_address`）。
 * 本层不碰串口、不实现 MCP/UI、不接真实硬件；测试用既有假 OpenOCD fixture。
 *
 * 边界语义与既有 `flash-tool.js` 对齐：
 * - plan 纯离线：读固件、校验 SHA-256/格式/偏移/芯片范围，零进程/零设备调用；
 * - 所有触达设备的动作（probe/flash/erase/reset）必须经 Host 活体授权回调，
 *   且回调必须在最终核验内同步调用 `finalSubmit`，否则 fail-closed；
 * - 固件字节先核验再物化为独占临时快照（0600），驱动只消费快照；结束后清理；
 * - 结果为后端无关归一化形状；输出经 8 KiB 尾巴边界，host 路径不进入结果。
 */

import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEBUG_OPENOCD_BOARD_CONFIG,
  DEBUG_OPENOCD_CLOSE_GRACE_MS,
  DEBUG_OPENOCD_COMMAND_TIMEOUT_MS,
  DEBUG_OPENOCD_CONNECT_TIMEOUT_MS,
  DEBUG_OPENOCD_CONNECTION_LOG_SETTLE_MS,
  DEBUG_OPENOCD_KILL_WAIT_MS,
  DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
  DEBUG_OPENOCD_STARTUP_TIMEOUT_MS,
  createOpenOcdAdapter,
  openOcdScriptsDirFor,
} from './debug-openocd-adapter.js';
import {
  ESP32_FLASH_LIMITS,
  classifyFirmwareFormat,
  isSupportedEsp32Chip,
  normalizeChipName,
  parseOffsetValue,
} from './firmware-image.js';
import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
  boundFlashBackendOutput,
  flashBackendNotExecuted,
  flashBackendOutcomeOf,
  normalizeFlashBackendRequest,
  normalizeFlashBackendResult,
} from './flash-backend-contract.js';

export const FLASH_OPENOCD_BACKEND_ID = 'openocd';
export const FLASH_OPENOCD_TRANSPORT = 'swd';

const DEFAULT_FILE_SYSTEM = Object.freeze({ stat, readFile });
const STAGE_BY_ACTION = Object.freeze({
  probe: 'probe',
  flash: 'write',
  erase: 'erase',
  reset: 'reset',
  plan: 'preflight',
});

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function redactText(value, paths) {
  let text = value;
  for (const raw of paths) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const rawPath = raw.trim();
    const tclEscaped = rawPath.replace(/[\\"$[\]]/g, (char) => `\\${char}`);
    const variants = new Set([
      rawPath,
      tclEscaped,
      rawPath.replace(/\\/g, '/'),
      rawPath.replace(/\//g, '\\'),
    ]);
    for (const variant of variants) {
      if (variant === '') continue;
      text = text.replace(new RegExp(escapeRegExp(variant), 'gi'), '<firmware>');
    }
  }
  return text;
}

function redactPathsDeep(value, paths, seen = new WeakSet()) {
  if (typeof value === 'string') return redactText(value, paths);
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Date) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactPathsDeep(entry, paths, seen));
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    out[key] = redactPathsDeep(entry, paths, seen);
  }
  return out;
}

function adapterOutputFields(adapterOutput, { replyText = '' } = {}) {
  if (adapterOutput === null || typeof adapterOutput !== 'object') {
    return replyText === '' ? {} : { stdout: replyText, stderr: '' };
  }
  const adapterStdout = typeof adapterOutput.stdout === 'string' ? adapterOutput.stdout : '';
  const stdout = [replyText, adapterStdout].filter((part) => part !== '').join('\n');
  const stderr = typeof adapterOutput.stderr === 'string' ? adapterOutput.stderr : '';
  const priorOmitted = (Number.isInteger(adapterOutput.stdoutOmittedChars) && adapterOutput.stdoutOmittedChars > 0
    ? adapterOutput.stdoutOmittedChars : 0)
    + (Number.isInteger(adapterOutput.stderrOmittedChars) && adapterOutput.stderrOmittedChars > 0
      ? adapterOutput.stderrOmittedChars : 0);
  return {
    stdout,
    stderr,
    ...(priorOmitted > 0 ? { outputOmittedChars: priorOmitted, outputTruncated: true } : {}),
  };
}

async function readFirmwareBytes(fileSystem, firmwarePath) {
  let info;
  try {
    info = await fileSystem.stat(firmwarePath);
  } catch {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware file is missing or unreadable' };
  }
  if (typeof info?.isFile === 'function' && !info.isFile()) {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware path is not a file' };
  }
  if (typeof info?.size === 'number' && info.size <= 0) {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware file is empty' };
  }
  let content;
  try {
    content = await fileSystem.readFile(firmwarePath);
  } catch {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware file cannot be read' };
  }
  let buffer;
  try {
    buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
  } catch {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware file content is invalid' };
  }
  if (buffer.byteLength === 0) {
    return { ok: false, code: 'flash/firmware-missing', message: 'firmware file is empty' };
  }
  return {
    ok: true,
    value: {
      buffer,
      size: buffer.byteLength,
      sha256: createHash('sha256').update(buffer).digest('hex'),
    },
  };
}

function buildFingerprint({ meta, offset, expectedChip }) {
  return {
    format: 'bin',
    sourceElfSha256: null,
    sourceElfSize: null,
    imageSha256: meta.sha256,
    imageSize: meta.size,
    offset,
    partition: null,
    chip: expectedChip === null ? null : normalizeChipName(expectedChip),
    flashParams: null,
    mapping: null,
    chipObserved: null,
  };
}

function validateOpenOcdFirmware({ request, meta }) {
  const expectedSha = request.sha256 ?? request.expectedSha256;
  if (expectedSha !== null && expectedSha.toLowerCase() !== meta.sha256.toLowerCase()) {
    return {
      ok: false,
      code: 'flash/firmware-mismatch',
      message: `Firmware SHA-256 mismatch: expected ${expectedSha}, actual ${meta.sha256}`,
      details: { expectedSha256: expectedSha, actualSha256: meta.sha256 },
    };
  }
  const classified = classifyFirmwareFormat(meta.buffer, request.format);
  if (!classified.ok) {
    return {
      ok: false,
      code: classified.result?.error?.code ?? 'flash/format-invalid',
      message: classified.result?.error?.message ?? 'firmware format is invalid',
      details: classified.result?.error?.details,
    };
  }
  if (classified.format !== 'bin') {
    return {
      ok: false,
      code: 'flash/unsupported',
      message: 'OpenOCD/SWD 后端仅支持 BIN 固件；ELF 需要先转换或使用 esptool 后端',
      details: { reason: 'format-unsupported', format: classified.format },
    };
  }
  if (request.offset === null) {
    return { ok: false, code: 'flash/invalid-plan', message: 'plan and flash require an explicit offset' };
  }
  const offsetValue = parseOffsetValue(request.offset);
  if (offsetValue === null) {
    return { ok: false, code: 'flash/invalid-plan', message: 'offset must be a hex offset such as 0x10000' };
  }
  if (request.expectedChip !== null && !isSupportedEsp32Chip(request.expectedChip)) {
    return {
      ok: false,
      code: 'flash/unsupported',
      message: `Unsupported chip ${request.expectedChip}; only ESP32 series are supported`,
    };
  }
  if (offsetValue + meta.size > 0x100000000) {
    return {
      ok: false,
      code: 'flash/invalid-plan',
      message: `BIN write range ${request.offset} + ${meta.size} bytes exceeds the 32-bit address space`,
      details: { offset: request.offset, size: meta.size },
    };
  }
  if (request.expectedChip !== null) {
    const chipLimit = ESP32_FLASH_LIMITS[normalizeChipName(request.expectedChip)];
    if (chipLimit !== undefined && offsetValue + meta.size > chipLimit) {
      return {
        ok: false,
        code: 'flash/invalid-plan',
        message: `BIN write range ${request.offset} + ${meta.size} bytes exceeds the flash size limit of ${request.expectedChip}`,
        details: { offset: request.offset, size: meta.size, flashSizeBytes: chipLimit },
      };
    }
  }
  return {
    ok: true,
    value: {
      meta,
      format: 'bin',
      offset: request.offset,
      offsetValue,
      fingerprint: buildFingerprint({ meta, offset: request.offset, expectedChip: request.expectedChip }),
    },
  };
}

async function loadAndValidateFirmware({ request, fileSystem }) {
  const loaded = await readFirmwareBytes(fileSystem, request.firmwarePath);
  if (!loaded.ok) return loaded;
  const checked = validateOpenOcdFirmware({ request, meta: loaded.value });
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value };
}

function buildPlanDescriptor({ request, validated }) {
  const meta = validated.meta;
  return {
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    firmware: { format: 'bin', size: meta.size, sha256: meta.sha256 },
    size: meta.size,
    sha256: meta.sha256,
    offset: validated.offset,
    verify: request.verify,
    chip: request.expectedChip === null ? null : normalizeChipName(request.expectedChip),
    expectedChip: request.expectedChip,
    commandPreview: `program_esp "<firmware>" ${validated.offset} ${request.verify ? 1 : 0}`,
    dryRun: request.dryRun === true,
  };
}

function planFailure(result, action, extra = {}) {
  return flashBackendNotExecuted(result.code, result.message, result.details, {
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    action,
    ...extra,
  });
}

function launchFailureBody(raw, { action, plan = null, fingerprint = null }) {
  const stage = STAGE_BY_ACTION[action] ?? 'preflight';
  const openError = raw.openReply !== null && typeof raw.openReply === 'object' && raw.openReply.ok === false
    ? raw.openReply.error ?? null
    : null;
  const launchError = typeof raw.launchError === 'string' ? raw.launchError : null;
  const code = launchError !== null ? 'flash/unsupported' : (openError?.code ?? 'device/outcome-unknown');
  const message = launchError !== null
    ? `OpenOCD 适配器创建失败：${launchError}`
    : (openError?.message ?? 'OpenOCD 会话打开失败');
  const details = {
    ...(openError?.details ?? {}),
    ...(launchError !== null
      ? { reason: launchError === 'adapter-invalid' ? 'adapter-invalid' : 'adapter-create-failed' }
      : {}),
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    action,
    stage,
  };
  const output = adapterOutputFields(raw.adapterOutput ?? null);
  const processesStarted = launchError !== null ? 0 : 1;
  return {
    ok: false,
    error: { code, message, details },
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    action,
    ...(plan === null ? {} : { ...plan, plan }),
    ...(fingerprint === null ? {} : { fingerprint }),
    executed: false,
    processesStarted,
    exitCode: null,
    verification: 'skipped',
    device: 'unverified',
    outcome: flashBackendOutcomeOf({
      executed: false,
      exitCode: null,
      verification: 'skipped',
      device: 'unverified',
    }),
    ...output,
    stage,
    retry: { auto: false },
  };
}

function commandFailureBody({ reply, action, plan = null, fingerprint = null, verification = 'skipped', output = {}, deviceId = null, probeSerial = null }) {
  const stage = STAGE_BY_ACTION[action] ?? 'write';
  const code = typeof reply?.error?.code === 'string' ? reply.error.code : 'device/outcome-unknown';
  const message = typeof reply?.error?.message === 'string' && reply.error.message !== ''
    ? reply.error.message
    : `OpenOCD ${action} 失败`;
  const details = {
    ...(reply?.error?.details ?? {}),
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    action,
    stage,
  };
  const body = {
    ok: false,
    error: { code, message, details },
    backend: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    action,
    ...(plan === null ? {} : { ...plan, plan }),
    ...(fingerprint === null ? {} : { fingerprint }),
    ...(deviceId === null ? {} : { deviceId }),
    ...(probeSerial === null ? {} : { probeSerial }),
    executed: true,
    processesStarted: 1,
    exitCode: null,
    verification,
    device: 'online',
    outcome: flashBackendOutcomeOf({
      executed: true,
      exitCode: null,
      verification,
      device: 'online',
    }),
    ...output,
    stage,
    retry: { auto: false },
  };
  if (reply?.cancelled === true) body.cancelled = true;
  if (reply?.timeout === true) body.timeout = true;
  return body;
}

function stageForAction(action) {
  return STAGE_BY_ACTION[action] ?? 'write';
}

/**
 * @param {{
 *   command?: string|null,
 *   prefixArgs?: string[],
 *   scriptsDir?: string|null,
 *   boardConfig?: string,
 *   env?: object,
 *   adapterFactory?: Function|null,
 *   expectedSerial?: string|null,
 *   now?: () => number,
 *   fileSystem?: { stat: Function, readFile: Function }|null,
 *   outputLimitChars?: number,
 *   startupTimeoutMs?: number,
 *   requestTimeoutMs?: number,
 *   connectTimeoutMs?: number,
 *   connectionLogSettleMs?: number,
 *   responseLimitBytes?: number,
 *   closeGraceMs?: number,
 *   killWaitMs?: number,
 * }} [options]
 */
export function createOpenOcdFlashBackend({
  command = null,
  prefixArgs = [],
  scriptsDir = null,
  boardConfig = DEBUG_OPENOCD_BOARD_CONFIG,
  env = process.env,
  adapterFactory = null,
  expectedSerial = null,
  now = Date.now,
  fileSystem = null,
  outputLimitChars = FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
  startupTimeoutMs = DEBUG_OPENOCD_STARTUP_TIMEOUT_MS,
  requestTimeoutMs = DEBUG_OPENOCD_COMMAND_TIMEOUT_MS,
  connectTimeoutMs = DEBUG_OPENOCD_CONNECT_TIMEOUT_MS,
  connectionLogSettleMs = DEBUG_OPENOCD_CONNECTION_LOG_SETTLE_MS,
  responseLimitBytes = DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
  closeGraceMs = DEBUG_OPENOCD_CLOSE_GRACE_MS,
  killWaitMs = DEBUG_OPENOCD_KILL_WAIT_MS,
} = {}) {
  if (prefixArgs !== null && (!Array.isArray(prefixArgs) || prefixArgs.some((arg) => typeof arg !== 'string'))) {
    throw new TypeError('OpenOCD Flash prefixArgs must be an array of strings');
  }
  if (adapterFactory !== null && typeof adapterFactory !== 'function') {
    throw new TypeError('OpenOCD Flash adapterFactory must be a function or null');
  }
  if (expectedSerial !== null && (typeof expectedSerial !== 'string' || expectedSerial.trim() === '')) {
    throw new TypeError('OpenOCD Flash expectedSerial must be a non-empty string or null');
  }
  if (fileSystem !== null && (typeof fileSystem !== 'object'
    || typeof fileSystem.stat !== 'function' || typeof fileSystem.readFile !== 'function')) {
    throw new TypeError('OpenOCD Flash fileSystem must provide stat and readFile');
  }
  if (!Number.isInteger(outputLimitChars) || outputLimitChars <= 0) {
    throw new TypeError('OpenOCD Flash outputLimitChars must be a positive integer');
  }

  const configuredCommand = typeof command === 'string' && command.trim() !== ''
    ? command.trim()
    : (typeof env?.SKYLIGHT_OPENOCD_PATH === 'string' ? env.SKYLIGHT_OPENOCD_PATH.trim() : '');
  const envScriptsDir = typeof env?.SKYLIGHT_OPENOCD_SCRIPTS === 'string' ? env.SKYLIGHT_OPENOCD_SCRIPTS.trim() : '';
  const configuredScriptsDir = typeof scriptsDir === 'string' && scriptsDir.trim() !== ''
    ? scriptsDir.trim()
    : (envScriptsDir !== '' ? envScriptsDir : (configuredCommand === '' ? '' : openOcdScriptsDirFor(configuredCommand)));
  if (adapterFactory === null) {
    if (configuredCommand === '') throw new TypeError('OpenOCD Flash 后端需要 command 或 adapterFactory');
    if (configuredScriptsDir === '') throw new TypeError('OpenOCD Flash 后端需要 scriptsDir');
  }
  const normalizedExpectedSerial = expectedSerial === null ? null : expectedSerial.trim();
  const resolvedFileSystem = fileSystem ?? DEFAULT_FILE_SYSTEM;
  const capabilities = FLASH_BACKEND_CAPABILITIES[FLASH_OPENOCD_BACKEND_ID];

  function createAdapterForRequest(request) {
    const serial = request.probeSerial ?? normalizedExpectedSerial;
    const adapterOptions = {
      command: configuredCommand,
      prefixArgs: [...(prefixArgs ?? [])],
      scriptsDir: configuredScriptsDir,
      boardConfig,
      env,
      now,
      expectedSerial: serial,
      adapterSerial: serial,
      startupTimeoutMs,
      requestTimeoutMs,
      connectTimeoutMs,
      connectionLogSettleMs,
      responseLimitBytes,
      closeGraceMs,
      killWaitMs,
    };
    if (adapterFactory !== null) return adapterFactory(adapterOptions);
    return createOpenOcdAdapter(adapterOptions);
  }

  async function runAdapterSession({ request, context, run }) {
    let adapter = null;
    let result;
    try {
      adapter = createAdapterForRequest(request);
      if (adapter === null || typeof adapter !== 'object'
        || typeof adapter.request !== 'function' || typeof adapter.close !== 'function') {
        result = { ok: false, launchError: 'adapter-invalid' };
        return result;
      }
      const operationId = typeof context.operationId === 'string' && context.operationId !== ''
        ? context.operationId
        : null;
      const open = await adapter.request({
        operationId,
        method: 'open',
        signal: context.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
      if (open?.ok !== true) {
        result = { ok: false, openReply: open };
        return result;
      }
      result = await run({ adapter, openValue: open.value, operationId });
      return result;
    } catch (error) {
      result = {
        ok: false,
        launchError: error instanceof Error ? error.message : String(error),
      };
      return result;
    } finally {
      if (adapter !== null) {
        if (result === undefined) result = { ok: false, launchError: 'session-aborted' };
        result.adapterOutput = typeof adapter.output === 'function' ? adapter.output() : null;
        if (typeof adapter.close === 'function') {
          try { await adapter.close(); } catch { /* best effort close */ }
        }
      }
    }
  }

  async function runAuthorized({ request, context, action, requestPayload = {}, launch }) {
    const beforeHardware = context?.beforeHardware;
    const stage = stageForAction(action);
    if (typeof beforeHardware !== 'function') {
      return {
        denied: flashBackendNotExecuted(
          'session/scope-required',
          '烧录/探测/擦除/复位缺少 Host 活体授权回调，已拒绝',
          { reason: 'grant-source-unavailable', action, backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, stage },
          { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action, stage },
        ),
      };
    }
    let launchPromise = null;
    let live;
    try {
      live = await beforeHardware({
        action,
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        ...(request.probeSerial === null ? {} : { probeSerial: request.probeSerial }),
        ...requestPayload,
      }, {
        skipLock: true,
        finalSubmit: () => {
          launchPromise = launch();
          return launchPromise;
        },
      });
    } catch (error) {
      const code = error?.code === 'device/busy' ? 'device/busy' : 'session/scope-required';
      const details = {
        reason: error?.details?.reason ?? 'authorization-revoked',
        action,
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        stage,
      };
      return {
        denied: flashBackendNotExecuted(
          code,
          error instanceof Error ? error.message : String(error),
          details,
          { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action, stage },
        ),
      };
    }
    if (launchPromise === null) {
      if (live?.ok !== true && live?.reason === 'firmware-mismatch') {
        return {
          denied: flashBackendNotExecuted(
            'flash/firmware-mismatch',
            'Authorized image changed before execution',
            {
              reason: 'firmware-mismatch',
              action,
              backend: FLASH_OPENOCD_BACKEND_ID,
              transport: FLASH_OPENOCD_TRANSPORT,
              stage,
            },
            { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action, stage },
          ),
        };
      }
      const busy = live?.ok !== true && live?.code === 'device/busy' && live?.reason === 'session-taken-over';
      const code = busy ? 'device/busy' : 'session/scope-required';
      const reason = live?.ok === true
        ? 'final-submit-not-invoked'
        : (busy ? 'session-taken-over' : (live?.reason ?? 'authorization-revoked'));
      const details = {
        ...(busy && live?.conflictDetails !== null && typeof live?.conflictDetails === 'object'
          ? live.conflictDetails
          : {}),
        reason,
        action,
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        stage,
      };
      return {
        denied: flashBackendNotExecuted(
          code,
          live?.ok === true ? '驱动提交入口未在最终核验内同步调用' : 'OpenOCD Flash 授权被拒绝',
          details,
          { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action, stage },
        ),
      };
    }
    const launchResult = await launchPromise;
    return { result: launchResult };
  }

  async function planAction({ request, action, activeFileSystem }) {
    const loaded = await loadAndValidateFirmware({ request, fileSystem: activeFileSystem });
    if (!loaded.ok) return planFailure(loaded, action);
    const validated = loaded.value;
    const plan = buildPlanDescriptor({ request, validated });
    return {
      ok: true,
      action: 'plan',
      ...plan,
      fingerprint: validated.fingerprint,
      executed: false,
      processesStarted: 0,
      exitCode: null,
      verification: 'skipped',
      device: 'unverified',
      outcome: 'not-executed',
      retry: { auto: false },
    };
  }

  async function probeAction({ request, context, startedAt }) {
    const auth = await runAuthorized({
      request,
      context,
      action: 'probe',
      launch: () => runAdapterSession({
        request,
        context,
        run: async ({ adapter, openValue, operationId }) => {
          const stateReply = await adapter.request({
            operationId,
            method: 'state',
            params: {},
            signal: context.signal ?? null,
            timeoutMs: request.timeoutMs,
          });
          return { ok: true, openValue, stateReply };
        },
      }),
    });
    if (auth.denied !== undefined) return auth.denied;
    const raw = auth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true) return launchFailureBody(raw, { action: 'probe' });
    const open = raw.openValue ?? {};
    const stateValue = raw.stateReply?.ok === true ? raw.stateReply.value : null;
    const targetState = Array.isArray(stateValue?.cores) && typeof stateValue.cores[0]?.state === 'string'
      ? stateValue.cores[0].state
      : 'unknown';
    const deviceId = typeof open.deviceId === 'string' && open.deviceId !== '' ? open.deviceId : null;
    const probeSerial = typeof open.mac === 'string' && open.mac !== '' ? open.mac : null;
    const chip = deviceId === null ? null : deviceId.split(':')[0];
    const output = adapterOutputFields(raw.adapterOutput ?? null);
    if (request.expectedChip !== null
      && (chip === null || normalizeChipName(chip) !== normalizeChipName(request.expectedChip))) {
      return {
        ok: false,
        error: {
          code: 'flash/chip-mismatch',
          message: `Expected chip ${request.expectedChip} but probe reported ${chip ?? 'unknown'}`,
          details: {
            reason: 'chip-mismatch',
            expectedChip: normalizeChipName(request.expectedChip),
            observedChip: chip,
            backend: FLASH_OPENOCD_BACKEND_ID,
            transport: FLASH_OPENOCD_TRANSPORT,
            action: 'probe',
          },
        },
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        action: 'probe',
        deviceId,
        probeSerial,
        chip,
        toolVersion: open.toolVersion ?? null,
        executed: true,
        processesStarted: 1,
        exitCode: 0,
        verification: 'skipped',
        device: 'online',
        outcome: 'failed',
        durationMs: now() - startedAt,
        ...output,
        retry: { auto: false },
      };
    }
    const verification = 'skipped';
    return {
      ok: true,
      action: 'probe',
      backend: FLASH_OPENOCD_BACKEND_ID,
      transport: FLASH_OPENOCD_TRANSPORT,
      deviceId,
      probeSerial,
      mac: probeSerial,
      chip,
      toolVersion: open.toolVersion ?? null,
      endpointLocator: open.endpointLocator ?? null,
      target: open.target ?? null,
      targetState,
      cpu0Examined: open.cpu0Examined === true,
      dualCoreClaim: open.dualCoreClaim === true,
      executed: true,
      processesStarted: 1,
      exitCode: 0,
      verification,
      device: 'online',
      outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification, device: 'online' }),
      durationMs: now() - startedAt,
      ...output,
      retry: { auto: false },
    };
  }

  async function flashAction({ request, context, startedAt, redactionPaths, activeFileSystem }) {
    const loaded = await loadAndValidateFirmware({ request, fileSystem: activeFileSystem });
    if (!loaded.ok) {
      return planFailure(loaded, 'flash');
    }
    const validated = loaded.value;
    const plan = buildPlanDescriptor({ request, validated });
    const fingerprint = validated.fingerprint;
    const sourceCheck = async () => {
      const fresh = await readFirmwareBytes(activeFileSystem, request.firmwarePath);
      if (!fresh.ok) return { ok: false, reason: 'firmware-missing' };
      if (fresh.value.sha256 !== validated.meta.sha256 || fresh.value.size !== validated.meta.size) {
        return { ok: false, reason: 'firmware-mismatch' };
      }
      return { ok: true };
    };
    const unchanged = await sourceCheck();
    if (!unchanged.ok) {
      return flashBackendNotExecuted(
        'flash/firmware-mismatch',
        'Authorized image changed before execution',
        { reason: unchanged.reason, backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'flash' },
        { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'flash', ...plan, plan, fingerprint },
      );
    }

    let snapshotPath = null;
    try {
      snapshotPath = path.join(os.tmpdir(), `skylight-flash-${process.pid}-${Date.now()}-${randomUUID()}.bin`);
      await writeFile(snapshotPath, validated.meta.buffer, { flag: 'wx', mode: 0o600 });
    } catch {
      if (snapshotPath !== null) {
        try { await unlink(snapshotPath); } catch { /* best effort cleanup */ }
      }
      return flashBackendNotExecuted(
        'flash/firmware-mismatch',
        'Cannot materialize immutable firmware snapshot',
        { reason: 'snapshot-failed', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'flash' },
        { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'flash', ...plan, plan, fingerprint },
      );
    }
    if (Array.isArray(redactionPaths)) redactionPaths.push(snapshotPath);

    try {
      const auth = await runAuthorized({
        request,
        context,
        action: 'flash',
        requestPayload: { checkImage: sourceCheck, plan },
        launch: () => runAdapterSession({
          request,
          context,
          run: async ({ adapter, openValue, operationId }) => {
            const reply = await adapter.request({
              operationId,
              method: 'flash-program',
              params: {
                imagePath: snapshotPath,
                offset: validated.offset,
                verify: request.verify,
                timeoutMs: request.timeoutMs,
              },
              signal: context.signal ?? null,
              timeoutMs: request.timeoutMs,
            });
            return { ok: true, openValue, reply };
          },
        }),
      });
      if (auth.denied !== undefined) {
        return { ...auth.denied, ...plan, plan, fingerprint };
      }
      const raw = auth.result ?? { ok: false, launchError: 'launch-unavailable' };
      if (raw.ok !== true || raw.reply === undefined || raw.reply === null) {
        if (raw.openReply !== undefined || raw.launchError !== undefined) {
          return launchFailureBody(raw, { action: 'flash', plan, fingerprint });
        }
        return commandFailureBody({
          reply: {
            ok: false,
            error: { code: 'device/outcome-unknown', message: 'OpenOCD flash 返回为空' },
          },
          action: 'flash',
          plan,
          fingerprint,
          verification: request.verify === false ? 'skipped' : 'unknown',
          output: adapterOutputFields(raw.adapterOutput ?? null),
          deviceId: raw.openValue?.deviceId ?? null,
          probeSerial: raw.openValue?.mac ?? null,
        });
      }
      const reply = raw.reply;
      const deviceId = raw.openValue?.deviceId ?? null;
      const probeSerial = raw.openValue?.mac ?? null;
      if (reply.ok !== true) {
        const errorText = `${reply?.error?.message ?? ''} ${reply?.error?.details?.tclError ?? ''}`;
        const verification = request.verify === false
          ? 'skipped'
          : (/verif/i.test(errorText) ? 'failed' : 'unknown');
        return commandFailureBody({
          reply,
          action: 'flash',
          plan,
          fingerprint,
          verification,
          output: adapterOutputFields(raw.adapterOutput ?? null),
          deviceId,
          probeSerial,
        });
      }
      const replyText = typeof reply.value?.output === 'string' ? reply.value.output : '';
      const verified = /verified OK/i.test(replyText) || /verification .*successful/i.test(replyText);
      const verification = request.verify === false ? 'skipped' : (verified ? 'passed' : 'unknown');
      const output = adapterOutputFields(raw.adapterOutput ?? null, { replyText });
      return {
        ok: true,
        action: 'flash',
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        deviceId,
        probeSerial,
        ...plan,
        plan,
        fingerprint,
        format: 'bin',
        executed: true,
        exitCode: 0,
        verification,
        device: 'online',
        processesStarted: 1,
        outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification, device: 'online' }),
        durationMs: now() - startedAt,
        ...output,
        retry: { auto: false },
      };
    } finally {
      try { await unlink(snapshotPath); } catch { /* best effort cleanup */ }
    }
  }

  async function eraseAction({ request, context, startedAt }) {
    if (request.offset === null || request.size === null) {
      return flashBackendNotExecuted(
        'flash/invalid-plan',
        'erase requires explicit offset and size',
        { reason: 'erase-range-required', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
        { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
      );
    }
    const offsetValue = parseOffsetValue(request.offset);
    if (offsetValue === null || offsetValue + request.size > 0x100000000) {
      return flashBackendNotExecuted(
        'flash/invalid-plan',
        `Erase range ${request.offset} + ${request.size} bytes is outside the 32-bit address space`,
        { reason: 'erase-range-invalid', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
        { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
      );
    }
    if (request.expectedChip !== null) {
      if (!isSupportedEsp32Chip(request.expectedChip)) {
        return flashBackendNotExecuted(
          'flash/unsupported',
          `Unsupported chip ${request.expectedChip}; only ESP32 series are supported`,
          { reason: 'chip-unsupported', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
          { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
        );
      }
      const chipLimit = ESP32_FLASH_LIMITS[normalizeChipName(request.expectedChip)];
      if (chipLimit !== undefined && offsetValue + request.size > chipLimit) {
        return flashBackendNotExecuted(
          'flash/invalid-plan',
          `Erase range ${request.offset} + ${request.size} bytes exceeds the flash size limit of ${request.expectedChip}`,
          {
            reason: 'erase-range-invalid',
            offset: request.offset,
            size: request.size,
            flashSizeBytes: chipLimit,
            backend: FLASH_OPENOCD_BACKEND_ID,
            transport: FLASH_OPENOCD_TRANSPORT,
            action: 'erase',
          },
          { backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action: 'erase' },
        );
      }
    }
    const plan = {
      backend: FLASH_OPENOCD_BACKEND_ID,
      transport: FLASH_OPENOCD_TRANSPORT,
      offset: request.offset,
      size: request.size,
      chip: request.expectedChip === null ? null : normalizeChipName(request.expectedChip),
      expectedChip: request.expectedChip,
    };
    const auth = await runAuthorized({
      request,
      context,
      action: 'erase',
      requestPayload: { plan },
      launch: () => runAdapterSession({
        request,
        context,
        run: async ({ adapter, openValue, operationId }) => {
          const reply = await adapter.request({
            operationId,
            method: 'flash-erase',
            params: {
              offset: request.offset,
              size: request.size,
              timeoutMs: request.timeoutMs,
            },
            signal: context.signal ?? null,
            timeoutMs: request.timeoutMs,
          });
          return { ok: true, openValue, reply };
        },
      }),
    });
    if (auth.denied !== undefined) return { ...auth.denied, plan };
    const raw = auth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true || raw.reply === undefined || raw.reply === null) {
      if (raw.openReply !== undefined || raw.launchError !== undefined) {
        return launchFailureBody(raw, { action: 'erase', plan });
      }
      return commandFailureBody({
        reply: { ok: false, error: { code: 'device/outcome-unknown', message: 'OpenOCD erase 返回为空' } },
        action: 'erase',
        plan,
        verification: 'skipped',
        output: adapterOutputFields(raw.adapterOutput ?? null),
        deviceId: raw.openValue?.deviceId ?? null,
        probeSerial: raw.openValue?.mac ?? null,
      });
    }
    const reply = raw.reply;
    const deviceId = raw.openValue?.deviceId ?? null;
    const probeSerial = raw.openValue?.mac ?? null;
    if (reply.ok !== true) {
      return commandFailureBody({
        reply,
        action: 'erase',
        plan,
        verification: 'skipped',
        output: adapterOutputFields(raw.adapterOutput ?? null),
        deviceId,
        probeSerial,
      });
    }
    const replyText = typeof reply.value?.output === 'string' ? reply.value.output : '';
    const output = adapterOutputFields(raw.adapterOutput ?? null, { replyText });
    return {
      ok: true,
      action: 'erase',
      backend: FLASH_OPENOCD_BACKEND_ID,
      transport: FLASH_OPENOCD_TRANSPORT,
      deviceId,
      probeSerial,
      ...plan,
      plan,
      executed: true,
      exitCode: 0,
      verification: 'skipped',
      device: 'online',
      processesStarted: 1,
      outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'skipped', device: 'online' }),
      durationMs: now() - startedAt,
      ...output,
      retry: { auto: false },
    };
  }

  async function resetAction({ request, context, startedAt }) {
    const plan = {
      backend: FLASH_OPENOCD_BACKEND_ID,
      transport: FLASH_OPENOCD_TRANSPORT,
      resetType: request.resetType,
    };
    const auth = await runAuthorized({
      request,
      context,
      action: 'reset',
      requestPayload: { plan },
      launch: () => runAdapterSession({
        request,
        context,
        run: async ({ adapter, openValue, operationId }) => {
          const reply = await adapter.request({
            operationId,
            method: 'reset',
            params: { resetType: request.resetType },
            signal: context.signal ?? null,
            timeoutMs: request.timeoutMs,
          });
          return { ok: true, openValue, reply };
        },
      }),
    });
    if (auth.denied !== undefined) return { ...auth.denied, plan };
    const raw = auth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true || raw.reply === undefined || raw.reply === null) {
      if (raw.openReply !== undefined || raw.launchError !== undefined) {
        return launchFailureBody(raw, { action: 'reset', plan });
      }
      return commandFailureBody({
        reply: { ok: false, error: { code: 'device/outcome-unknown', message: 'OpenOCD reset 返回为空' } },
        action: 'reset',
        plan,
        verification: 'skipped',
        output: adapterOutputFields(raw.adapterOutput ?? null),
        deviceId: raw.openValue?.deviceId ?? null,
        probeSerial: raw.openValue?.mac ?? null,
      });
    }
    const reply = raw.reply;
    const deviceId = raw.openValue?.deviceId ?? null;
    const probeSerial = raw.openValue?.mac ?? null;
    if (reply.ok !== true) {
      return commandFailureBody({
        reply,
        action: 'reset',
        plan,
        verification: 'skipped',
        output: adapterOutputFields(raw.adapterOutput ?? null),
        deviceId,
        probeSerial,
      });
    }
    return {
      ok: true,
      action: 'reset',
      backend: FLASH_OPENOCD_BACKEND_ID,
      transport: FLASH_OPENOCD_TRANSPORT,
      deviceId,
      probeSerial,
      ...plan,
      plan,
      state: reply.value?.state ?? 'unknown',
      reset: reply.value ?? null,
      executed: true,
      exitCode: 0,
      verification: 'skipped',
      device: 'online',
      processesStarted: 1,
      outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'skipped', device: 'online' }),
      durationMs: now() - startedAt,
      ...adapterOutputFields(raw.adapterOutput ?? null),
      retry: { auto: false },
    };
  }

  async function execute(rawRequest = {}, context = {}) {
    const rawAction = typeof rawRequest?.action === 'string' ? rawRequest.action : null;
    const finish = (result, action) => {
      const normalized = normalizeFlashBackendResult(result, {
        backend: FLASH_OPENOCD_BACKEND_ID,
        transport: FLASH_OPENOCD_TRANSPORT,
        action,
      });
      const bounded = boundFlashBackendOutput(normalized, outputLimitChars);
      return redactPathsDeep(bounded, redactionPaths);
    };
    const redactionPaths = [];
    const normalized = normalizeFlashBackendRequest(rawRequest);
    if (!normalized.ok) {
      return finish(flashBackendNotExecuted('flash/invalid-plan', normalized.message), rawAction);
    }
    const request = normalized.value;
    if (request.firmwarePath !== null) redactionPaths.push(request.firmwarePath);
    if (request.backend !== null && request.backend !== FLASH_OPENOCD_BACKEND_ID) {
      return finish(flashBackendNotExecuted(
        'flash/invalid-plan',
        `OpenOCD backend cannot execute request for backend ${request.backend}`,
        { reason: 'backend-mismatch', backend: request.backend, expectedBackend: FLASH_OPENOCD_BACKEND_ID },
      ), request.action);
    }
    if (request.transport !== null && request.transport !== FLASH_OPENOCD_TRANSPORT) {
      return finish(flashBackendNotExecuted(
        'flash/invalid-plan',
        `OpenOCD backend uses transport ${FLASH_OPENOCD_TRANSPORT}, not ${request.transport}`,
        { reason: 'transport-mismatch', transport: request.transport, expectedTransport: FLASH_OPENOCD_TRANSPORT },
      ), request.action);
    }
    if (request.action === 'history') {
      return finish(flashBackendNotExecuted(
        'flash/unsupported',
        'OpenOCD backend does not handle history; use the flash capability record store',
        { reason: 'action-unsupported', action: 'history', backend: FLASH_OPENOCD_BACKEND_ID },
      ), request.action);
    }
    const action = request.dryRun === true ? 'plan' : request.action;
    if (action !== 'plan' && request.format === 'elf') {
      return finish(flashBackendNotExecuted(
        'flash/unsupported',
        'OpenOCD/SWD 后端仅支持 BIN 固件；ELF 需要先转换或使用 esptool 后端',
        { reason: 'format-unsupported', format: 'elf', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action },
      ), action);
    }
    const startedAt = now();
    const activeFileSystem = context.fileSystem ?? resolvedFileSystem;
    let result;
    try {
      if (action === 'plan') {
        result = await planAction({ request, action, activeFileSystem });
      } else if (action === 'probe') {
        result = await probeAction({ request, context, startedAt });
      } else if (action === 'flash') {
        result = await flashAction({ request, context, startedAt, redactionPaths, activeFileSystem });
      } else if (action === 'erase') {
        result = await eraseAction({ request, context, startedAt });
      } else if (action === 'reset') {
        result = await resetAction({ request, context, startedAt });
      } else {
        result = flashBackendNotExecuted(
          'flash/unsupported',
          `OpenOCD backend does not support action ${String(action)}`,
          { reason: 'action-unsupported', action, backend: FLASH_OPENOCD_BACKEND_ID },
        );
      }
    } catch (error) {
      result = flashBackendNotExecuted(
        'flash/write-failed',
        error instanceof Error ? error.message : String(error),
        { reason: 'backend-threw', backend: FLASH_OPENOCD_BACKEND_ID, transport: FLASH_OPENOCD_TRANSPORT, action },
      );
    }
    return finish(result, action);
  }

  return Object.freeze({
    id: FLASH_OPENOCD_BACKEND_ID,
    transport: FLASH_OPENOCD_TRANSPORT,
    capabilities,
    execute,
  });
}
