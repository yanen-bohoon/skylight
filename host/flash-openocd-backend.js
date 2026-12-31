/**
 * OpenOCD Flash 后端（L4 外部工具适配器）。
 *
 * 两个显式 profile 共享同一条进程/本机 Tcl 控制口/关闭回收边界，但传输与目标语义不同：
 * - `openocd`（默认）：真实 SWD，使用可配置的 CMSIS-DAP 接口与 SWD 目标配置，
 *   精确选择配置的目标名，用 `flash write_image` / `flash verify_image` 写校验；
 * - `openocd-jtag`：ESP32-S3 内置 USB-JTAG，保留 `board/esp32s3-builtin.cfg` 与
 *   `program_esp`（真实语法：`program_esp <file> <offset> [verify]`，绝不附加 1/0）。
 *
 * 安全边界：
 * - plan 纯离线，零进程/零设备调用；设备动作先拒绝缺失或冲突的探针绑定；
 * - 启动前经 Host 活体授权；open 后统一复核真实探针序列号、唯一目标与芯片预期；
 * - 真正提交写/擦/复位前再次经 Host 活体授权与互斥复核，并检查取消信号；
 *   提交后的异常保留“可能已执行、结果未知、禁止自动重试”，与启动失败分开归类；
 * - close/快照清理结果单独暴露；清理失败时不得把已执行操作当成成功；
 * - 校验结果只认可本次调用的日志证据（ESP 的 `** Verify OK **`；SWD 的
 *   `verified N bytes from file` 且 N 与固件长度一致），缺证据为 unknown；
 * - 输出经 8 KiB 尾巴边界，host/临时快照路径不进入结果。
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
  DEBUG_OPENOCD_CPU0,
  DEBUG_OPENOCD_KILL_WAIT_MS,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_RESPONSE_LIMIT_BYTES,
  DEBUG_OPENOCD_STARTUP_TIMEOUT_MS,
  DEBUG_OPENOCD_SWD_INTERFACE_CONFIG,
  DEBUG_OPENOCD_SWD_TARGET_CHIP,
  DEBUG_OPENOCD_SWD_TARGET_CONFIG,
  DEBUG_OPENOCD_SWD_TARGET_NAME,
  createOpenOcdAdapter,
  openOcdScriptsDirFor,
  resolveOpenOcdChipIdentity,
} from './debug-openocd-adapter.js';
import {
  ESP32_FLASH_LIMITS,
  classifyFirmwareFormat,
  isSupportedEsp32Chip,
  normalizeChipName,
  parseOffsetValue,
} from './firmware-image.js';
import {
  TARGET_PROFILE_STM32U5A5,
  resolveStm32U5AccessPolicyAliases,
  validateStm32U5A5AccessPolicy,
  validateStm32U5A5FlashRange,
} from './target-profile-registry.js';
import { deriveStm32U5SecurityFromEvidence } from './stm32u5-security-evidence.js';
import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
  boundFlashBackendOutput,
  flashBackendNotExecuted,
  flashBackendOutcomeOf,
  normalizeFlashBackendRequest,
  normalizeFlashBackendResult,
} from './flash-backend-contract.js';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
import { resolveTrustedImageBinding } from './firmware-image.js';

export const FLASH_OPENOCD_BACKEND_ID = 'openocd';
export const FLASH_OPENOCD_TRANSPORT = 'swd';
export const FLASH_OPENOCD_JTAG_BACKEND_ID = 'openocd-jtag';
export const FLASH_OPENOCD_JTAG_TRANSPORT = 'jtag';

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

function replyTextOf(reply) {
  return [
    typeof reply?.value?.writeOutput === 'string' ? reply.value.writeOutput : '',
    typeof reply?.value?.output === 'string' ? reply.value.output : '',
  ].filter((part) => part !== '').join('\n');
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

function countOccurrences(text, marker) {
  if (typeof text !== 'string' || text === '') return 0;
  let count = 0;
  let index = 0;
  while ((index = text.indexOf(marker, index)) !== -1) {
    count += 1;
    index += marker.length;
  }
  return count;
}

function streamHasNewMarker(before, after, marker) {
  for (const stream of ['stdout', 'stderr']) {
    const beforeText = typeof before?.[stream] === 'string' ? before[stream] : '';
    const afterText = typeof after?.[stream] === 'string' ? after[stream] : '';
    if (countOccurrences(afterText, marker) > countOccurrences(beforeText, marker)) return true;
  }
  return false;
}

function verifiedBytesInText(text) {
  if (typeof text !== 'string' || text === '') return null;
  const matches = [...text.matchAll(/\bverified\s+(\d+)\s+bytes\s+from\s+file\b/gi)];
  if (matches.length === 0) return null;
  return Number(matches[matches.length - 1][1]);
}

function newVerifiedBytes(before, after) {
  for (const stream of ['stdout', 'stderr']) {
    const beforeText = typeof before?.[stream] === 'string' ? before[stream] : '';
    const afterText = typeof after?.[stream] === 'string' ? after[stream] : '';
    const beforeCount = [...beforeText.matchAll(/\bverified\s+(\d+)\s+bytes\s+from\s+file\b/gi)].length;
    const afterMatches = [...afterText.matchAll(/\bverified\s+(\d+)\s+bytes\s+from\s+file\b/gi)];
    if (afterMatches.length > beforeCount) {
      return Number(afterMatches[afterMatches.length - 1][1]);
    }
  }
  return null;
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

function validateProfileChip({ request, profileContext }) {
  if (request.expectedChip === null) return { ok: true };
  const expected = normalizeChipName(request.expectedChip);
  if (profileContext.isSwd) {
    const configured = normalizeChipName(profileContext.targetChip);
    if (expected !== configured) {
      return {
        ok: false,
        code: 'flash/chip-mismatch',
        message: `Expected chip ${request.expectedChip} does not match configured SWD target ${profileContext.targetChip}`,
        details: { reason: 'chip-mismatch', expectedChip: expected, configuredChip: configured },
      };
    }
    return { ok: true };
  }
  if (!isSupportedEsp32Chip(request.expectedChip)) {
    return {
      ok: false,
      code: 'flash/unsupported',
      message: `Unsupported chip ${request.expectedChip}; only ESP32 series are supported`,
      details: { reason: 'chip-unsupported' },
    };
  }
  return { ok: true };
}

function validateOpenOcdFirmware({ request, meta, profileContext }) {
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
      message: 'OpenOCD 后端仅支持 BIN 固件；ELF 需要先转换或使用 esptool 后端',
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
  const chipCheck = validateProfileChip({ request, profileContext });
  if (!chipCheck.ok) return chipCheck;
  if (profileContext.isStm32U5) {
    const rangeCheck = validateStm32U5A5FlashRange({
      offset: offsetValue,
      size: meta.size,
      mode: 'flash',
      requirePageAlignment: false,
    });
    if (rangeCheck.ok !== true) {
      return {
        ok: false,
        code: rangeCheck.error.code === 'target/access-denied' ? rangeCheck.error.code : 'flash/invalid-plan',
        message: rangeCheck.error.message,
        details: { ...(rangeCheck.error.details ?? {}), reason: rangeCheck.error.reason ?? 'stm32u5a5-flash-range-invalid' },
      };
    }
  }
  if (offsetValue + meta.size > 0x100000000) {
    return {
      ok: false,
      code: 'flash/invalid-plan',
      message: `BIN write range ${request.offset} + ${meta.size} bytes exceeds the 32-bit address space`,
      details: { offset: request.offset, size: meta.size },
    };
  }
  if (!profileContext.isSwd && request.expectedChip !== null) {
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

async function loadAndValidateFirmware({ request, fileSystem, profileContext }) {
  const loaded = await readFirmwareBytes(fileSystem, request.firmwarePath);
  if (!loaded.ok) return loaded;
  const checked = validateOpenOcdFirmware({ request, meta: loaded.value, profileContext });
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value };
}

function buildPlanDescriptor({ request, validated, profileContext }) {
  const meta = validated.meta;
  const writeCommand = profileContext.isSwd
    ? `flash write_image erase "<firmware>" ${validated.offset} bin`
    : `program_esp "<firmware>" ${validated.offset}${request.verify ? ' verify' : ''}`;
  const verifyCommand = request.verify && profileContext.isSwd
    ? `flash verify_image "<firmware>" ${validated.offset} bin`
    : null;
  return {
    backend: profileContext.backendId,
    transport: profileContext.transport,
    profile: profileContext.profile,
    firmware: { format: 'bin', size: meta.size, sha256: meta.sha256 },
    size: meta.size,
    sha256: meta.sha256,
    offset: validated.offset,
    verify: request.verify,
    chip: request.expectedChip === null ? null : normalizeChipName(request.expectedChip),
    expectedChip: request.expectedChip,
    commandPreview: writeCommand,
    ...(verifyCommand === null ? {} : { verifyCommandPreview: verifyCommand }),
    dryRun: request.dryRun === true,
  };
}

function normalizedSerial(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function serialKey(value) {
  const serial = normalizedSerial(value);
  return serial === null ? null : serial.toLowerCase();
}

function serialFromOpen(openValue) {
  if (openValue === null || typeof openValue !== 'object') return null;
  return normalizedSerial(openValue.probeSerial) ?? normalizedSerial(openValue.mac);
}

function targetFromOpen(openValue) {
  if (openValue === null || typeof openValue !== 'object') return null;
  return normalizedSerial(openValue.target);
}

function chipFromOpen(openValue) {
  if (openValue === null || typeof openValue !== 'object') return null;
  const identityChip = normalizedSerial(openValue.identity?.chip);
  if (identityChip !== null) return identityChip;
  const direct = normalizedSerial(openValue.chip);
  if (direct !== null) return direct;
  if (typeof openValue.deviceId === 'string' && openValue.deviceId.includes(':')) {
    const prefix = openValue.deviceId.split(':')[0].trim();
    return prefix === '' ? null : prefix;
  }
  return null;
}

/**
 * SWD 后端独立复核 open 回执中的硬件识别证据：只认读取到的 register/rawValue，
 * 由硬件 DEV_ID 映射出观测芯片；openValue.chip 只是标签，不能作为识别依据。
 */
function verifySwdHardwareIdentity({ openValue, spec, configuredChip }) {
  if (spec === null || spec === undefined) {
    return {
      ok: false,
      code: 'device/unverified',
      message: 'SWD 目标未配置可核验的硬件芯片标识描述，无法确认器件',
      details: {
        reason: 'chip-identity-unconfigured',
        configuredChip: normalizeChipName(configuredChip),
      },
    };
  }
  const identity = openValue?.identity;
  if (identity === null || typeof identity !== 'object' || Array.isArray(identity)) {
    return {
      ok: false,
      code: 'device/unverified',
      message: 'OpenOCD open 回执缺少独立的硬件芯片识别证据，拒绝继续',
      details: {
        reason: 'chip-identity-missing',
        configuredChip: normalizeChipName(configuredChip),
        expectedRegister: spec.register,
        expectedChip: normalizeChipName(configuredChip),
      },
    };
  }
  if (identity.source !== spec.source) {
    return {
      ok: false,
      code: 'device/unverified',
      message: 'OpenOCD open 回执的硬件芯片识别来源无效，拒绝继续',
      details: {
        reason: 'chip-identity-source-invalid',
        expectedSource: spec.source,
        observedSource: typeof identity.source === 'string' ? identity.source : null,
      },
    };
  }
  const register = typeof identity.register === 'string' ? identity.register.trim().toLowerCase() : '';
  if (register !== spec.register) {
    return {
      ok: false,
      code: 'device/unverified',
      message: `OpenOCD 硬件芯片识别寄存器 ${register || '<missing>'} 与绑定描述 ${spec.register} 不一致`,
      details: {
        reason: 'chip-identity-register-mismatch',
        expectedRegister: spec.register,
        observedRegister: register || null,
      },
    };
  }
  const rawText = typeof identity.rawValue === 'string' ? identity.rawValue.trim() : '';
  if (!/^0x[0-9a-fA-F]{1,8}$/.test(rawText)) {
    return {
      ok: false,
      code: 'device/unverified',
      message: 'OpenOCD 回执缺少可解析的硬件芯片标识原始读数，拒绝继续',
      details: {
        reason: 'chip-identity-malformed',
        register,
        raw: typeof identity.rawValue === 'string' ? identity.rawValue.slice(0, 128) : null,
      },
    };
  }
  const rawValue = Number.parseInt(rawText.slice(2), 16) >>> 0;
  const deviceIdValue = (rawValue & spec.maskValue) >>> 0;
  const deviceId = `0x${deviceIdValue.toString(16)}`;
  const rawIdcode = `0x${rawValue.toString(16).padStart(8, '0')}`;
  const mappedChip = spec.ids[deviceId] ?? null;
  if (mappedChip === null) {
    return {
      ok: false,
      code: 'device/target-absent',
      message: `SWD 硬件芯片标识 ${deviceId} 与绑定目标 ${configuredChip} 不符`,
      details: {
        reason: 'chip-identity-mismatch',
        source: spec.source,
        register: spec.register,
        mask: spec.mask,
        expectedChip: normalizeChipName(configuredChip),
        expectedDeviceIds: Object.keys(spec.ids),
        observedDeviceId: deviceId,
        rawIdcode,
      },
    };
  }
  const mappedChipNormalized = normalizeChipName(mappedChip);
  let expectedTargetDeviceId = deviceId;
  if (mappedChipNormalized === TARGET_PROFILE_STM32U5A5) {
    const uid = typeof identity.uid === 'string' ? identity.uid.trim().toUpperCase() : '';
    if (!/^[0-9A-F]{24}$/.test(uid) || /^0+$/.test(uid)) {
      return {
        ok: false,
        code: 'device/unverified',
        message: 'OpenOCD 回执缺少有效的 STM32U5A5 目标 UID，拒绝继续',
        details: {
          reason: 'target-uid-invalid',
          rawIdcode,
          observedDeviceId: deviceId,
        },
      };
    }
    expectedTargetDeviceId = `${TARGET_PROFILE_STM32U5A5}:${uid}`;
  }
  if (typeof identity.deviceId === 'string') {
    const suppliedDeviceId = identity.deviceId.trim().toLowerCase();
    if (suppliedDeviceId !== expectedTargetDeviceId.toLowerCase()) {
      return {
        ok: false,
        code: 'device/unverified',
        message: 'OpenOCD 回执的硬件芯片标识与原始读数不一致，拒绝继续',
        details: {
          reason: 'chip-identity-inconsistent',
          rawIdcode,
          derivedDeviceId: deviceId,
          expectedTargetDeviceId,
          suppliedDeviceId: suppliedDeviceId === '' ? null : suppliedDeviceId,
        },
      };
    }
  }
  for (const [label, candidate] of [['identity-chip', identity.chip], ['open-chip', openValue.chip]]) {
    if (candidate === undefined || candidate === null) continue;
    if (typeof candidate !== 'string' || candidate.trim() === ''
      || normalizeChipName(candidate) !== mappedChipNormalized) {
      return {
        ok: false,
        code: 'device/unverified',
        message: 'OpenOCD 回执中的芯片标签与硬件标识原始读数不一致，拒绝继续',
        details: {
          reason: 'chip-identity-label-mismatch',
          label,
          rawIdcode,
          observedDeviceId: deviceId,
          mappedChip: mappedChipNormalized,
          reportedChip: typeof candidate === 'string' ? candidate : null,
        },
      };
    }
  }
  return {
    ok: true,
    observedChip: mappedChip,
    observedDeviceId: deviceId,
    rawIdcode,
    identitySource: spec.source,
    register: spec.register,
  };
}

function cancellationRequested(context) {
  if (context === null || context === undefined) return false;
  if (context.signal?.aborted === true) return true;
  if (context.cancelled === true) return true;
  if (typeof context.cancelRequested === 'function') {
    try { return context.cancelRequested() === true; } catch { return false; }
  }
  return false;
}

function cleanupSummaryOf(closeReply, { noAdapter = false } = {}) {
  if (noAdapter) {
    return {
      ok: true,
      adapterClosed: true,
      targetStateUnknown: false,
      noAdapter: true,
    };
  }
  const closeOk = closeReply !== null && typeof closeReply === 'object' && closeReply.ok === true;
  const adapterClosed = closeOk && closeReply?.value?.closed !== false;
  const ok = closeOk && adapterClosed;
  return {
    ok,
    ...(ok ? {} : {
      reason: typeof closeReply?.reason === 'string' && closeReply.reason !== ''
        ? closeReply.reason
        : 'close-failed',
    }),
    adapterClosed,
    targetStateUnknown: ok ? closeReply?.value?.targetStateUnknown === true : (closeReply?.value?.targetStateUnknown !== false),
  };
}

function applyCleanup(result, cleanup) {
  let next = { ...result, cleanup };
  if (cleanup.ok === false) {
    if (next.executed === true) {
      next = {
        ...next,
        ok: false,
        error: {
          code: 'device/outcome-unknown',
          message: 'OpenOCD 会话清理失败，已提交操作不得按已确认成功继续',
          details: {
            ...(next.error?.details ?? {}),
            reason: 'cleanup-failed',
            cleanupReason: cleanup.reason ?? 'cleanup-failed',
            previousErrorCode: next.error?.code ?? null,
            backend: next.backend ?? null,
            transport: next.transport ?? null,
            action: next.action ?? null,
            stage: next.stage ?? null,
          },
        },
        outcome: 'unknown',
        device: 'unverified',
        retry: { auto: false },
      };
    } else if (next.outcome === 'succeeded') {
      next = { ...next, ok: false, outcome: 'unknown' };
    }
  }
  return next;
}

/**
 * @param {{
 *   profile?: 'swd'|'esp32-jtag',
 *   command?: string|null,
 *   prefixArgs?: string[],
 *   scriptsDir?: string|null,
 *   boardConfig?: string,
 *   interfaceConfig?: string,
 *   targetConfig?: string,
 *   targetName?: string,
 *   targetChip?: string,
 *   chipIdentity?: {register: string|number, mask?: string|number, ids: Record<string, string>}|null,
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
  profile = DEBUG_OPENOCD_PROFILE_SWD,
  command = null,
  prefixArgs = [],
  scriptsDir = null,
  boardConfig = DEBUG_OPENOCD_BOARD_CONFIG,
  interfaceConfig = DEBUG_OPENOCD_SWD_INTERFACE_CONFIG,
  targetConfig = DEBUG_OPENOCD_SWD_TARGET_CONFIG,
  targetName = DEBUG_OPENOCD_SWD_TARGET_NAME,
  targetChip = undefined,
  chipIdentity = null,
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
  const requestedProfile = profile === FLASH_OPENOCD_JTAG_BACKEND_ID ? DEBUG_OPENOCD_PROFILE_ESP32_JTAG : profile;
  if (requestedProfile !== DEBUG_OPENOCD_PROFILE_SWD && requestedProfile !== DEBUG_OPENOCD_PROFILE_ESP32_JTAG) {
    throw new TypeError(`OpenOCD Flash profile must be ${DEBUG_OPENOCD_PROFILE_SWD} or ${DEBUG_OPENOCD_PROFILE_ESP32_JTAG}`);
  }
  const isSwd = requestedProfile === DEBUG_OPENOCD_PROFILE_SWD;
  const backendId = isSwd ? FLASH_OPENOCD_BACKEND_ID : FLASH_OPENOCD_JTAG_BACKEND_ID;
  const transport = isSwd ? FLASH_OPENOCD_TRANSPORT : FLASH_OPENOCD_JTAG_TRANSPORT;
  if (typeof interfaceConfig !== 'string' || interfaceConfig.trim() === '') {
    throw new TypeError('OpenOCD Flash SWD interfaceConfig must be a non-empty string');
  }
  if (typeof targetConfig !== 'string' || targetConfig.trim() === '') {
    throw new TypeError('OpenOCD Flash SWD targetConfig must be a non-empty string');
  }
  if (typeof targetName !== 'string' || targetName.trim() === '') {
    throw new TypeError('OpenOCD Flash targetName must be a non-empty string');
  }
  if (targetChip !== undefined && (typeof targetChip !== 'string' || targetChip.trim() === '')) {
    throw new TypeError('OpenOCD Flash targetChip must be a non-empty string');
  }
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
  const normalizedExpectedSerial = normalizedSerial(expectedSerial);
  const resolvedFileSystem = fileSystem ?? DEFAULT_FILE_SYSTEM;
  const capabilities = FLASH_BACKEND_CAPABILITIES[backendId];
  const resolvedTargetName = targetName.trim();
  const targetNameChip = resolvedTargetName.split('.')[0]?.trim() ?? '';
  const resolvedTargetChip = typeof targetChip === 'string'
    ? targetChip.trim()
    : (isSwd ? (targetNameChip !== '' ? targetNameChip : DEBUG_OPENOCD_SWD_TARGET_CHIP) : 'esp32s3');
  const activeTarget = isSwd ? resolvedTargetName : DEBUG_OPENOCD_CPU0;
  const isStm32U5 = isSwd && normalizeChipName(resolvedTargetChip) === TARGET_PROFILE_STM32U5A5;
  const resolvedChipIdentity = isSwd
    ? resolveOpenOcdChipIdentity({ chipIdentity, profile: requestedProfile, targetChip: resolvedTargetChip })
    : null;
  const profileContext = Object.freeze({
    isSwd,
    isStm32U5,
    profile: requestedProfile,
    backendId,
    transport,
    targetName: activeTarget,
    targetChip: resolvedTargetChip,
    chipIdentity: resolvedChipIdentity,
  });

  function resolveBinding(request) {
    const requestSerial = normalizedSerial(request.probeSerial);
    if (normalizedExpectedSerial !== null && requestSerial !== null
      && serialKey(normalizedExpectedSerial) !== serialKey(requestSerial)) {
      return {
        ok: false,
        code: 'flash/invalid-plan',
        message: 'Requested probe serial conflicts with the configured backend binding',
        details: {
          reason: 'probe-binding-conflict',
          expectedSerial: normalizedExpectedSerial,
          requestedSerial: requestSerial,
          backend: backendId,
          transport,
        },
      };
    }
    const serial = normalizedExpectedSerial ?? requestSerial;
    if (serial === null) {
      return {
        ok: false,
        code: 'flash/invalid-plan',
        message: 'OpenOCD device action requires an explicit probe serial binding',
        details: { reason: 'probe-binding-required', backend: backendId, transport },
      };
    }
    return { ok: true, serial };
  }

  async function requestImageBinding({ request, validated, activeFileSystem, context }) {
    return await resolveTrustedImageBinding({
      fileSystem: activeFileSystem,
      firmwarePath: request.firmwarePath,
      imageBuffer: validated.meta.buffer,
      imageSha256: validated.meta.sha256,
      imageSize: validated.meta.size,
      expectedSourceElfSha256: request.sourceElfSha256,
      expectedChip: request.expectedChip,
      expectedOffset: request.offset,
      scope: context?.scope ?? null,
    });
  }

  function boundFingerprint(base, binding) {
    if (binding?.ok !== true) return base;
    const sourceElfSize = Number.isInteger(binding.value?.sourceElfSize)
      ? binding.value.sourceElfSize
      : base.sourceElfSize;
    return {
      ...base,
      sourceElfSha256: binding.value.sourceElfSha256,
      sourceElfSize,
      sourceElfProvenance: {
        relation: 'verified',
        verified: true,
        evidence: 'trusted-manifest',
        ...(typeof binding.value?.manifestName === 'string' && binding.value.manifestName !== ''
          ? { manifestName: binding.value.manifestName }
          : {}),
      },
    };
  }

  function bindingRequiredFailure({ binding, action, plan, fingerprint, request }) {
    const isCorrupt = binding?.reason === 'binding-image-corrupt';
    return flashBackendNotExecuted(
      isCorrupt ? 'flash/image-invalid' : 'flash/firmware-mismatch',
      isCorrupt
        ? '固件镜像带 esp_app_desc_t 但完整性校验失败，拒绝写入'
        : '受控 ELF 与固件镜像缺少可信绑定或绑定存在冲突，拒绝写入',
      {
        reason: 'elf-binding-unproven',
        bindingReason: binding?.reason ?? 'binding-unavailable',
        sourceElfSha256: request?.sourceElfSha256 ?? null,
        backend: backendId,
        transport,
        action,
      },
      {
        backend: backendId,
        transport,
        profile: requestedProfile,
        action,
        ...(plan === null ? {} : { ...plan, plan }),
        ...(fingerprint === null ? {} : { fingerprint }),
      },
    );
  }

  function createAdapterForBinding(bindingSerial, accessPolicy = null) {
    const adapterOptions = {
      command: configuredCommand,
      prefixArgs: [...(prefixArgs ?? [])],
      scriptsDir: configuredScriptsDir,
      boardConfig,
      env,
      now,
      ...(accessPolicy === null || accessPolicy === undefined ? {} : { accessPolicy }),
      expectedSerial: bindingSerial,
      adapterSerial: bindingSerial,
      startupTimeoutMs,
      requestTimeoutMs,
      connectTimeoutMs,
      connectionLogSettleMs,
      responseLimitBytes,
      closeGraceMs,
      killWaitMs,
      profile: requestedProfile,
      ...(isSwd ? {
        transport: DEBUG_OPENOCD_PROFILE_SWD,
        interfaceConfig: interfaceConfig.trim(),
        targetConfig: targetConfig.trim(),
        targetName: resolvedTargetName,
        targetChip: resolvedTargetChip,
        chipIdentity: resolvedChipIdentity,
      } : {}),
    };
    if (adapterFactory !== null) return adapterFactory(adapterOptions);
    return createOpenOcdAdapter(adapterOptions);
  }

  function verifyOpenBinding({ openValue, bindingSerial, expectedChip }) {
    if (openValue === null || typeof openValue !== 'object') {
      return {
        ok: false,
        code: 'device/outcome-unknown',
        message: 'OpenOCD open 回执缺少目标与探针身份信息',
        details: { reason: 'open-evidence-missing' },
      };
    }
    const observedSerial = serialFromOpen(openValue);
    if (observedSerial === null) {
      return {
        ok: false,
        code: 'device/probe-identity-missing',
        message: 'OpenOCD open 回执缺少探针序列号，无法确认绑定',
        details: { reason: 'probe-serial-missing', expectedSerial: bindingSerial },
      };
    }
    if (serialKey(observedSerial) !== serialKey(bindingSerial)) {
      return {
        ok: false,
        code: 'device/probe-identity-mismatch',
        message: 'OpenOCD 打开到的探针身份与预绑定不一致',
        details: { reason: 'probe-serial-mismatch', expectedSerial: bindingSerial, observedSerial },
      };
    }
    const observedTarget = targetFromOpen(openValue);
    if (observedTarget === null) {
      return {
        ok: false,
        code: 'device/target-not-found',
        message: 'OpenOCD open 回执缺少已选目标，拒绝继续',
        details: { reason: 'target-missing', expectedTarget: activeTarget },
      };
    }
    if (observedTarget !== activeTarget) {
      return {
        ok: false,
        code: 'device/target-binding-mismatch',
        message: `OpenOCD 选中目标 ${observedTarget} 与绑定目标 ${activeTarget} 不一致`,
        details: { reason: 'target-binding-mismatch', expectedTarget: activeTarget, observedTarget },
      };
    }
    const targetNames = Array.isArray(openValue.targets)
      ? openValue.targets.map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter((name) => typeof name === 'string')
      : null;
    if (targetNames !== null) {
      const matchingCount = targetNames.filter((name) => name === activeTarget).length;
      if (matchingCount === 0) {
        return {
          ok: false,
          code: 'device/target-not-found',
          message: `OpenOCD 目标列表缺少绑定目标 ${activeTarget}`,
          details: { reason: 'target-not-found', expectedTarget: activeTarget, targets: targetNames },
        };
      }
      if (matchingCount > 1) {
        return {
          ok: false,
          code: 'device/target-ambiguous',
          message: `OpenOCD 目标 ${activeTarget} 不唯一，拒绝猜选`,
          details: { reason: 'target-ambiguous', expectedTarget: activeTarget, matchingCount, targets: targetNames },
        };
      }
    }
    let observedChip;
    let identityEvidence = null;
    if (isSwd) {
      const identityCheck = verifySwdHardwareIdentity({
        openValue,
        spec: resolvedChipIdentity,
        configuredChip: resolvedTargetChip,
      });
      if (!identityCheck.ok) {
        return {
          ok: false,
          code: identityCheck.code,
          message: identityCheck.message,
          details: identityCheck.details,
        };
      }
      observedChip = identityCheck.observedChip;
      identityEvidence = identityCheck;
    } else {
      observedChip = chipFromOpen(openValue);
      if (observedChip === null) {
        return {
          ok: false,
          code: 'device/target-not-found',
          message: 'OpenOCD open 回执缺少芯片识别信息',
          details: {
            reason: 'chip-missing',
            ...(expectedChip === null ? {} : { expectedChip: normalizeChipName(expectedChip) }),
          },
        };
      }
    }
    const expectedChipNormalized = normalizeChipName(expectedChip ?? resolvedTargetChip);
    if (normalizeChipName(observedChip) !== expectedChipNormalized) {
      return {
        ok: false,
        code: 'flash/chip-mismatch',
        message: `Expected chip ${expectedChip ?? resolvedTargetChip} but OpenOCD reported ${observedChip}`,
        details: {
          reason: 'chip-mismatch',
          expectedChip: expectedChipNormalized,
          observedChip,
          ...(expectedChip === null ? { configuredChip: normalizeChipName(resolvedTargetChip) } : {}),
          ...(identityEvidence === null ? {} : {
            observedDeviceId: identityEvidence.observedDeviceId,
            rawIdcode: identityEvidence.rawIdcode,
            identitySource: identityEvidence.identitySource,
            register: identityEvidence.register,
          }),
        },
      };
    }
    return {
      ok: true,
      observedSerial,
      observedTarget,
      observedChip,
      ...(identityEvidence === null ? {} : {
        observedDeviceId: identityEvidence.observedDeviceId,
        rawIdcode: identityEvidence.rawIdcode,
      }),
    };
  }

  function newOpenedSession() {
    return { adapter: null, output: null, closeReply: null, closed: false };
  }

  async function closeOpened(opened) {
    if (opened.closed) return { closeReply: opened.closeReply, output: opened.output };
    opened.closed = true;
    let closeReply;
    if (opened.adapter === null || opened.adapter === undefined) {
      closeReply = { ok: true, value: { closed: true, targetStateUnknown: false } };
    } else {
      try {
        closeReply = await opened.adapter.close();
      } catch (error) {
        closeReply = {
          ok: false,
          reason: 'close-threw',
          value: {
            closed: false,
            targetStateUnknown: true,
            cause: error instanceof Error ? error.message : String(error),
          },
        };
      }
      if (closeReply === null || typeof closeReply !== 'object') {
        closeReply = {
          ok: false,
          reason: 'close-invalid',
          value: { closed: false, targetStateUnknown: true },
        };
      }
      if (typeof opened.adapter.diagnostics === 'function') {
        await new Promise((resolve) => { setTimeout(resolve, 10); });
      }
    }
    opened.closeReply = closeReply;
    try {
      opened.output = typeof opened.adapter?.output === 'function' ? opened.adapter.output() : null;
    } catch {
      opened.output = null;
    }
    return { closeReply, output: opened.output };
  }

  async function openAndPrepare({ request, context, bindingSerial }) {
    const requestedPolicyAliases = resolveStm32U5AccessPolicyAliases({
      accessPolicy: request?.accessPolicy,
      securityPolicy: request?.securityPolicy,
    });
    if (!requestedPolicyAliases.ok) {
      return {
        ok: false,
        adapter: null,
        adapterCreated: false,
        preCommandFailure: {
          ok: false,
          code: requestedPolicyAliases.error.code,
          message: requestedPolicyAliases.error.message,
          details: requestedPolicyAliases.error.details ?? { reason: 'access-policy-conflict' },
        },
      };
    }
    const requestedPolicy = requestedPolicyAliases.policy;
    let adapter;
    try {
      adapter = createAdapterForBinding(bindingSerial, requestedPolicy);
    } catch (error) {
      return {
        ok: false,
        adapter: null,
        adapterCreated: false,
        launchError: error instanceof Error ? error.message : String(error),
        launchErrorCode: typeof error?.code === 'string' ? error.code : null,
        launchErrorReason: typeof error?.reason === 'string' ? error.reason : null,
        launchErrorDetails: error?.details !== null && typeof error?.details === 'object' && !Array.isArray(error.details)
          ? { ...error.details }
          : null,
      };
    }
    if (adapter === null || typeof adapter !== 'object'
      || typeof adapter.request !== 'function' || typeof adapter.close !== 'function') {
      return { ok: false, adapter: null, adapterCreated: false, launchError: 'adapter-invalid' };
    }
    const operationId = typeof context?.operationId === 'string' && context.operationId !== ''
      ? context.operationId
      : null;
    let openReply;
    try {
      openReply = await adapter.request({
        operationId,
        method: 'open',
        params: { targetName: activeTarget, selectTarget: true },
        signal: context?.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
    } catch (error) {
      return {
        ok: false,
        adapter,
        adapterCreated: true,
        openError: {
          code: 'device/outcome-unknown',
          message: 'OpenOCD open 调用异常，无法确认已连接设备状态',
          details: {
            reason: 'open-exception',
            cause: error instanceof Error ? error.message : String(error),
          },
        },
      };
    }
    if (openReply === null || typeof openReply !== 'object' || openReply.ok !== true) {
      return {
        ok: false,
        adapter,
        adapterCreated: true,
        openReply: openReply ?? {
          ok: false,
          error: { code: 'device/outcome-unknown', message: 'OpenOCD open 返回为空' },
        },
      };
    }
    const bindingCheck = verifyOpenBinding({
      openValue: openReply.value,
      bindingSerial,
      expectedChip: request.expectedChip,
    });
    if (!bindingCheck.ok) {
      return {
        ok: false,
        adapter,
        adapterCreated: true,
        openValue: openReply.value,
        preCommandFailure: bindingCheck,
      };
    }
    if (isStm32U5) {
      const securityState = openReply.value?.securityState;
      if (securityState === null || typeof securityState !== 'object'
        || !isPlainObject(securityState)) {
        return {
          ok: false,
          adapter,
          adapterCreated: true,
          openValue: openReply.value,
          preCommandFailure: {
            ok: false,
            code: 'device/unverified',
            message: 'STM32U5A5 烧录前缺少硬件 FLASH_OPTR/RDP/TZ 安全状态证据，拒绝继续',
            details: { reason: 'security-state-missing' },
          },
        };
      }
      // 不信任适配器自报的 securityState：重新核对 rawEvidence 摘要，从原始 OPTR 读数
      // 重新推导 RDP/TZ，并交叉核对 identity.probeSerial/uid/rawValue。
      const derived = deriveStm32U5SecurityFromEvidence(securityState.rawEvidence);
      const identity = openReply.value?.identity;
      const identityRawIdcode = typeof identity?.rawValue === 'string' ? identity.rawValue.trim().toLowerCase() : null;
      const identityRegister = typeof identity?.register === 'string' ? identity.register.trim().toLowerCase() : null;
      const identityUid = typeof identity?.uid === 'string' ? identity.uid.trim().toUpperCase() : null;
      const observedSerial = serialFromOpen(openReply.value);
      const evidenceProblem = (() => {
        if (derived === null) return { reason: 'security-state-evidence-invalid', detail: 'raw-evidence-missing-or-malformed' };
        if (typeof securityState.evidenceDigest !== 'string'
          || securityState.evidenceDigest.toLowerCase() !== derived.evidenceDigest) {
          return { reason: 'security-state-evidence-invalid', detail: 'digest-mismatch' };
        }
        if (identityRawIdcode === null || derived.rawEvidence.devIdRaw !== identityRawIdcode
          || identityRegister === null || derived.rawEvidence.devIdRegister !== identityRegister) {
          return { reason: 'security-state-evidence-invalid', detail: 'dev-id-evidence-mismatch' };
        }
        if (identityUid === null || derived.rawEvidence.uid !== identityUid) {
          return { reason: 'security-state-evidence-invalid', detail: 'uid-evidence-mismatch' };
        }
        if (observedSerial === null || derived.rawEvidence.probeSerial.toLowerCase() !== observedSerial.toLowerCase()) {
          return { reason: 'security-state-evidence-invalid', detail: 'probe-serial-evidence-mismatch' };
        }
        if (securityState.register !== derived.rawEvidence.optrRegister
          || securityState.optr !== derived.optr
          || securityState.rdpByte !== derived.rdpByte
          || securityState.rdpLevel !== derived.rdpLevel
          || securityState.trustZone !== derived.trustZone) {
          return { reason: 'security-state-evidence-invalid', detail: 'derived-field-mismatch' };
        }
        const expectedAccessPort = securityState.accessDomain === 'non-secure' ? 1 : 0;
        if (!Number.isInteger(securityState.accessPort) || securityState.accessPort !== expectedAccessPort) {
          return { reason: 'security-state-evidence-invalid', detail: 'access-port-mismatch' };
        }
        if (derived.trustZone === false && securityState.accessDomain !== 'secure') {
          return { reason: 'security-state-evidence-invalid', detail: 'domain-without-trustzone' };
        }
        if (derived.trustZone === true) {
          const expectedCommand = `dap apsel ${expectedAccessPort}`;
          if (securityState.apSelectionCommand !== expectedCommand) {
            return { reason: 'security-state-evidence-invalid', detail: 'ap-selection-command-mismatch' };
          }
        } else if (securityState.apSelectionCommand !== null && securityState.apSelectionCommand !== undefined) {
          return { reason: 'security-state-evidence-invalid', detail: 'unexpected-ap-selection-command' };
        }
        return null;
      })();
      if (evidenceProblem !== null) {
        return {
          ok: false,
          adapter,
          adapterCreated: true,
          openValue: openReply.value,
          preCommandFailure: {
            ok: false,
            code: 'device/unverified',
            message: 'STM32U5A5 烧录前安全状态与原始 OPTR/硬件读取证据不一致，拒绝继续',
            details: evidenceProblem,
          },
        };
      }
      const policyOperation = request.action === 'erase' ? 'erase' : (request.action === 'flash' ? 'flash' : 'debug');
      let policyInputForCheck = {
        operation: policyOperation,
        rdpLevel: derived.rdpLevel,
        trustZone: derived.trustZone,
        accessDomain: securityState.accessDomain,
      };
      if (requestedPolicy !== null) {
        const normalizedRequested = validateStm32U5A5AccessPolicy(requestedPolicy);
        if (normalizedRequested.ok !== true) {
          return {
            ok: false,
            adapter,
            adapterCreated: true,
            openValue: openReply.value,
            preCommandFailure: {
              ok: false,
              code: normalizedRequested.error.code,
              message: normalizedRequested.error.message,
              details: { ...(normalizedRequested.error.details ?? {}) },
            },
          };
        }
        const requestedValue = normalizedRequested.value;
        const requestedDomain = requestedValue.trustZoneEnabled ? requestedValue.accessDomain : 'secure';
        if (requestedValue.rdpLevel !== derived.rdpLevel || requestedValue.trustZoneEnabled !== derived.trustZone) {
          return {
            ok: false,
            adapter,
            adapterCreated: true,
            openValue: openReply.value,
            preCommandFailure: {
              ok: false,
              code: 'target/access-denied',
              message: 'STM32U5A5 烧录策略与硬件 OPTR 状态不一致，拒绝继续',
              details: {
                reason: 'security-policy-hardware-mismatch',
                policyRdpLevel: requestedValue.rdpLevel,
                hardwareRdpLevel: derived.rdpLevel,
                policyTrustZone: requestedValue.trustZoneEnabled,
                hardwareTrustZone: derived.trustZone,
              },
            },
          };
        }
        if (requestedDomain !== securityState.accessDomain) {
          return {
            ok: false,
            adapter,
            adapterCreated: true,
            openValue: openReply.value,
            preCommandFailure: {
              ok: false,
              code: 'target/access-denied',
              message: 'STM32U5A5 烧录策略的访问域与适配器实际选择不一致，拒绝继续',
              details: {
                reason: 'security-policy-access-domain-mismatch',
                policyAccessDomain: requestedDomain,
                selectedAccessDomain: securityState.accessDomain,
              },
            },
          };
        }
        policyInputForCheck = {
          operation: policyOperation,
          rdpLevel: requestedValue.rdpLevel,
          trustZone: requestedValue.trustZoneEnabled,
          accessDomain: securityState.accessDomain,
          ...(requestedValue.allowRdp1Regression ? { allowRdp1Regression: true } : {}),
        };
      }
      const policyCheck = validateStm32U5A5AccessPolicy(policyInputForCheck);
      if (policyCheck.ok !== true) {
        return {
          ok: false,
          adapter,
          adapterCreated: true,
          openValue: openReply.value,
          preCommandFailure: {
            ok: false,
            code: policyCheck.error.code,
            message: policyCheck.error.message,
            details: { ...(policyCheck.error.details ?? {}), securityState: { ...securityState } },
          },
        };
      }
    }
    return {
      ok: true,
      adapter,
      adapterCreated: true,
      openValue: openReply.value,
      operationId,
    };
  }

  function authorizationFailureDenied(error, action) {
    const stage = STAGE_BY_ACTION[action] ?? 'preflight';
    const code = error?.code === 'device/busy' ? 'device/busy' : 'session/scope-required';
    const errorDetails = error?.details !== null && typeof error?.details === 'object' ? error.details : {};
    return flashBackendNotExecuted(
      code,
      error instanceof Error ? error.message : String(error),
      {
        ...errorDetails,
        reason: error?.details?.reason ?? 'authorization-revoked',
        action,
        backend: backendId,
        transport,
        stage,
      },
      {
        backend: backendId,
        transport,
        profile: requestedProfile,
        action,
        stage,
      },
    );
  }

  async function runAuthorized({ request, context, action, requestPayload = {}, launch }) {
    const beforeHardware = context?.beforeHardware;
    const stage = STAGE_BY_ACTION[action] ?? 'preflight';
    const makeDenied = (code, message, details = {}) => flashBackendNotExecuted(
      code,
      message,
      {
        ...details,
        action,
        backend: backendId,
        transport,
        stage,
      },
      { backend: backendId, transport, action, stage },
    );
    if (typeof beforeHardware !== 'function') {
      return {
        denied: makeDenied(
          'session/scope-required',
          '烧录/探测/擦除/复位缺少 Host 活体授权回调，已拒绝',
          { reason: 'grant-source-unavailable' },
        ),
      };
    }
    let launchPromise = null;
    let launched = false;
    let live;
    let authorizationError = null;
    try {
      live = await beforeHardware({
        action,
        backend: backendId,
        transport,
        ...(request.probeSerial === null ? {} : { probeSerial: request.probeSerial }),
        ...requestPayload,
      }, {
        finalSubmit: () => {
          launched = true;
          try {
            launchPromise = Promise.resolve(launch());
          } catch (error) {
            launchPromise = Promise.resolve({
              launchThrew: error instanceof Error ? error.message : String(error),
            });
          }
          return launchPromise;
        },
      });
    } catch (error) {
      authorizationError = error;
    }
    if (!launched || launchPromise === null) {
      if (authorizationError !== null) {
        return {
          denied: makeDenied(
            authorizationError?.code === 'device/busy' ? 'device/busy' : 'session/scope-required',
            authorizationError instanceof Error ? authorizationError.message : String(authorizationError),
            { reason: authorizationError?.details?.reason ?? 'authorization-revoked' },
          ),
        };
      }
      if (live?.ok !== true && live?.reason === 'firmware-mismatch') {
        return {
          denied: makeDenied(
            'flash/firmware-mismatch',
            'Authorized image changed before execution',
            { reason: 'firmware-mismatch' },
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
      };
      return {
        denied: makeDenied(
          code,
          live?.ok === true ? '驱动提交入口未在最终核验内同步调用' : 'OpenOCD Flash 授权被拒绝',
          details,
        ),
      };
    }
    let launchResult;
    try {
      launchResult = await launchPromise;
    } catch (error) {
      launchResult = { launchThrew: error instanceof Error ? error.message : String(error) };
    }
    // finalSubmit 已调用即已进入提交点；授权回调随后抛错不能抹掉已发生的执行事实。
    if (authorizationError !== null) {
      return { result: launchResult, authorizationError };
    }
    return { result: launchResult };
  }

  async function submitAdapterCommand({ adapter, operationId, method, params, signal, timeoutMs }) {
    const input = { operationId, method, params, signal: signal ?? null, timeoutMs };
    try {
      const call = typeof adapter.submit === 'function' ? adapter.submit(input) : adapter.request(input);
      const reply = await call;
      return { kind: 'reply', reply };
    } catch (error) {
      return { kind: 'post-submit-exception', error };
    }
  }

  function launchFailureBody(raw, { action, plan = null, fingerprint = null, adapterOutput = null }) {
    const stage = STAGE_BY_ACTION[action] ?? 'preflight';
    const openError = raw.openReply !== null && typeof raw.openReply === 'object' && raw.openReply.ok === false
      ? raw.openReply.error ?? null
      : raw.openError ?? null;
    const launchError = typeof raw.launchError === 'string' ? raw.launchError : null;
    const code = launchError !== null
      ? (typeof raw.launchErrorCode === 'string' && raw.launchErrorCode !== '' ? raw.launchErrorCode : 'flash/unsupported')
      : (openError?.code ?? 'device/outcome-unknown');
    const message = launchError !== null
      ? `OpenOCD 适配器创建失败：${launchError}`
      : (openError?.message ?? 'OpenOCD 会话打开失败');
    const details = {
      ...(openError?.details ?? {}),
      ...(raw.launchErrorDetails !== null && typeof raw.launchErrorDetails === 'object' ? raw.launchErrorDetails : {}),
      ...(launchError !== null
        ? {
          reason: typeof raw.launchErrorReason === 'string' && raw.launchErrorReason !== ''
            ? raw.launchErrorReason
            : launchError === 'adapter-invalid' ? 'adapter-invalid' : 'adapter-create-failed',
        }
        : {}),
      backend: backendId,
      transport,
      action,
      stage,
    };
    const processesStarted = launchError !== null ? 0 : 1;
    const openAttempted = raw.adapterCreated === true || raw.openReply !== undefined || raw.openError !== undefined;
    return {
      ok: false,
      error: { code, message, details },
      backend: backendId,
      transport,
      profile: requestedProfile,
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
      executionPhase: openAttempted ? 'open-only' : 'pre-submit',
      ...adapterOutputFields(adapterOutput),
      stage,
      retry: { auto: false },
    };
  }

  function preCommandFailureBody({ failure, action, plan = null, fingerprint = null, openValue = null, adapterOutput = null }) {
    const stage = STAGE_BY_ACTION[action] ?? 'write';
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    return {
      ok: false,
      error: {
        code: failure.code,
        message: failure.message,
        details: {
          ...(failure.details ?? {}),
          backend: backendId,
          transport,
          action,
          stage,
        },
      },
      backend: backendId,
      transport,
      profile: requestedProfile,
      action,
      ...(plan === null ? {} : { ...plan, plan }),
      ...(fingerprint === null ? {} : { fingerprint }),
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
      executed: false,
      processesStarted: 1,
      exitCode: null,
      verification: 'skipped',
      device: isSwd ? 'unverified' : 'online',
      outcome: flashBackendOutcomeOf({
        executed: false,
        exitCode: null,
        verification: 'skipped',
        device: isSwd ? 'unverified' : 'online',
      }),
      executionPhase: 'open-only',
      ...adapterOutputFields(adapterOutput),
      stage,
      retry: { auto: false },
    };
  }

  function cancelledPreSubmitBody({ action, plan = null, fingerprint = null, openValue = null, adapterOutput = null, reason = 'cancelled-before-submit' }) {
    const stage = STAGE_BY_ACTION[action] ?? 'write';
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    return {
      ok: false,
      error: {
        code: 'session/aborted',
        message: '操作在设备提交前被取消，未发送写/擦/复位命令',
        details: { reason, backend: backendId, transport, action, stage },
      },
      backend: backendId,
      transport,
      profile: requestedProfile,
      action,
      ...(plan === null ? {} : { ...plan, plan }),
      ...(fingerprint === null ? {} : { fingerprint }),
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
      executed: false,
      processesStarted: openValue === null ? 0 : 1,
      exitCode: null,
      verification: 'skipped',
      device: openValue === null ? 'unverified' : 'online',
      outcome: flashBackendOutcomeOf({
        executed: false,
        exitCode: null,
        verification: 'skipped',
        device: openValue === null ? 'unverified' : 'online',
      }),
      executionPhase: openValue === null ? 'pre-submit' : 'open-only',
      ...adapterOutputFields(adapterOutput),
      cancelled: true,
      stage,
      retry: { auto: false },
    };
  }

  function postSubmitExceptionBody({
    action,
    plan = null,
    fingerprint = null,
    openValue = null,
    adapterOutput = null,
    error = null,
    verifyRequested = true,
    verification: verificationOverride = undefined,
    replyText = '',
    executionPhase = 'committed',
    authorizationError = false,
  }) {
    const stage = STAGE_BY_ACTION[action] ?? 'write';
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    const verification = typeof verificationOverride === 'string'
      ? verificationOverride
      : (verifyRequested ? 'unknown' : 'skipped');
    return {
      ok: false,
      error: {
        code: 'device/outcome-unknown',
        message: `OpenOCD ${action} 已提交后发生异常，设备可能已执行，结果未知，禁止自动重试`,
        details: {
          reason: 'post-submit-exception',
          submitted: true,
          ...(authorizationError ? { authorizationError: true } : {}),
          cause: error instanceof Error ? error.message : String(error),
          backend: backendId,
          transport,
          action,
          stage,
          executionPhase,
        },
      },
      backend: backendId,
      transport,
      profile: requestedProfile,
      action,
      ...(plan === null ? {} : { ...plan, plan }),
      ...(fingerprint === null ? {} : { fingerprint }),
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
      executed: true,
      submitted: true,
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
      executionPhase,
      ...adapterOutputFields(adapterOutput, { replyText }),
      stage,
      retry: { auto: false },
    };
  }

  function phaseUnknownBody({
    action,
    plan = null,
    fingerprint = null,
    openValue = null,
    adapterOutput = null,
    error = null,
    verifyRequested = true,
  }) {
    const stage = STAGE_BY_ACTION[action] ?? 'write';
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    const verification = verifyRequested ? 'unknown' : 'skipped';
    return {
      ok: false,
      error: {
        code: 'device/outcome-unknown',
        message: `OpenOCD ${action} 提交阶段无法确认，设备可能已执行，结果未知，禁止自动重试`,
        details: {
          reason: 'execution-phase-unknown',
          phaseUnknown: true,
          submitted: null,
          cause: error instanceof Error ? error.message : String(error),
          backend: backendId,
          transport,
          action,
          stage,
          executionPhase: 'phase-unknown',
        },
      },
      backend: backendId,
      transport,
      profile: requestedProfile,
      action,
      ...(plan === null ? {} : { ...plan, plan }),
      ...(fingerprint === null ? {} : { fingerprint }),
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
      executed: true,
      submitted: null,
      processesStarted: 1,
      exitCode: null,
      verification,
      device: 'online',
      outcome: 'unknown',
      executionPhase: 'phase-unknown',
      ...adapterOutputFields(adapterOutput),
      stage,
      retry: { auto: false },
    };
  }

  function commandFailureBody({ reply, action, plan = null, fingerprint = null, verification = 'skipped', adapterOutput = null, replyText = '', deviceId = null, probeSerial = null, executionPhase = 'committed' }) {
    const stage = STAGE_BY_ACTION[action] ?? 'write';
    const code = typeof reply?.error?.code === 'string' ? reply.error.code : 'device/outcome-unknown';
    const message = typeof reply?.error?.message === 'string' && reply.error.message !== ''
      ? reply.error.message
      : `OpenOCD ${action} 失败`;
    const details = {
      ...(reply?.error?.details ?? {}),
      backend: backendId,
      transport,
      action,
      stage,
    };
    const body = {
      ok: false,
      error: { code, message, details },
      backend: backendId,
      transport,
      profile: requestedProfile,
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
      executionPhase,
      ...adapterOutputFields(adapterOutput, { replyText }),
      stage,
      retry: { auto: false },
    };
    if (reply?.cancelled === true) body.cancelled = true;
    if (reply?.timeout === true) body.timeout = true;
    return body;
  }

  function verificationFromLogs({ request, validated, adapterOutput, replyValue }) {
    if (request.verify === false) return 'skipped';
    const outputBefore = replyValue?.outputBefore ?? null;
    if (isSwd) {
      // 通用 OpenOCD `flash verify_image` 的 command_print 输出走本次 Tcl 回执；
      // 若适配器回执为空，再以本次调用新增日志行作补充证据，仍只看本次调用。
      let verifiedBytes = verifiedBytesInText(replyValue?.output);
      if (verifiedBytes === null) {
        const verifyBefore = replyValue?.verifyOutputBefore ?? outputBefore;
        verifiedBytes = newVerifiedBytes(verifyBefore, adapterOutput);
      }
      if (verifiedBytes === null || !Number.isSafeInteger(verifiedBytes) || verifiedBytes <= 0) return 'unknown';
      return verifiedBytes === validated.meta.size ? 'passed' : 'failed';
    }
    if (streamHasNewMarker(outputBefore, adapterOutput, '** Verify Failed **')) return 'failed';
    if (streamHasNewMarker(outputBefore, adapterOutput, '** Verify OK **')) return 'passed';
    return 'unknown';
  }

  function finishResult(result, action, redactionPaths) {
    const normalized = normalizeFlashBackendResult(result, {
      backend: backendId,
      transport,
      action,
    });
    const bounded = boundFlashBackendOutput(normalized, outputLimitChars);
    return redactPathsDeep(bounded, redactionPaths);
  }

  async function planAction({ request, action, activeFileSystem, context }) {
    const loaded = await loadAndValidateFirmware({ request, fileSystem: activeFileSystem, profileContext });
    if (!loaded.ok) {
      const failure = flashBackendNotExecuted(loaded.code, loaded.message, loaded.details, {
        backend: backendId,
        transport,
        profile: requestedProfile,
        action,
      });
      return failure;
    }
    const validated = loaded.value;
    const binding = await requestImageBinding({ request, validated, activeFileSystem, context });
    const fingerprint = boundFingerprint(validated.fingerprint, binding);
    const plan = {
      ...buildPlanDescriptor({ request, validated, profileContext }),
      ...(binding.ok === true ? {
        sourceElfSha256: binding.value.sourceElfSha256,
        sourceElfSize: binding.value.sourceElfSize,
      } : {}),
    };
    if ((request.sourceElfSha256 !== null && binding.ok !== true) || binding.conflict === true) {
      return bindingRequiredFailure({ binding, action, plan, fingerprint, request });
    }
    return {
      ok: true,
      action: 'plan',
      ...plan,
      fingerprint,
      executed: false,
      processesStarted: 0,
      exitCode: null,
      verification: 'skipped',
      device: 'unverified',
      outcome: 'not-executed',
      retry: { auto: false },
    };
  }

  async function probeAction({ request, context, startedAt, binding, trace }) {
    const opened = newOpenedSession();
    trace.session = opened;
    trace.verifyRequested = false;
    const launch = async () => {
      trace.openAttempted = true;
      const raw = await openAndPrepare({ request, context, bindingSerial: binding.serial });
      if (raw?.adapterCreated === true) trace.adapterCreated = true;
      opened.adapter = raw.adapter ?? null;
      if (opened.adapter !== null) trace.adapterCreated = true;
      return raw;
    };
    const auth = await runAuthorized({ request, context, action: 'probe', launch });
    if (auth.denied !== undefined) {
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...auth.denied, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return auth.denied;
    }
    if (auth.authorizationError !== undefined) {
      const denied = authorizationFailureDenied(auth.authorizationError, 'probe');
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...denied, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return denied;
    }
    const raw = auth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true) {
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      const body = raw.preCommandFailure !== undefined
        ? preCommandFailureBody({
          failure: raw.preCommandFailure,
          action: 'probe',
          openValue: raw.openValue ?? null,
          adapterOutput: closed.output,
        })
        : launchFailureBody(raw, { action: 'probe', adapterOutput: closed.output });
      return applyCleanup(body, cleanup);
    }
    if (cancellationRequested(context)) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        cancelledPreSubmitBody({
          action: 'probe',
          openValue: raw.openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-during-open',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    const open = raw.openValue;
    let stateReply;
    try {
      stateReply = await opened.adapter.request({
        operationId: raw.operationId,
        method: 'state',
        params: { targetSelected: true },
        signal: context.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
    } catch (error) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        postSubmitExceptionBody({
          action: 'probe',
          openValue: open,
          adapterOutput: closed.output,
          error,
          verifyRequested: false,
          executionPhase: 'open-only',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    const closed = await closeOpened(opened);
    const cleanup = cleanupSummaryOf(closed.closeReply);
    const replyText = typeof stateReply?.value?.output === 'string' ? stateReply.value.output : '';
    if (stateReply === null || typeof stateReply !== 'object' || stateReply.ok !== true) {
      const body = commandFailureBody({
        reply: stateReply ?? {
          ok: false,
          error: { code: 'device/outcome-unknown', message: 'OpenOCD state 返回为空' },
        },
        action: 'probe',
        verification: 'skipped',
        adapterOutput: closed.output,
        replyText,
        deviceId: open?.deviceId ?? null,
        probeSerial: serialFromOpen(open),
        executionPhase: 'open-only',
      });
      return applyCleanup(body, cleanup);
    }
    const stateValue = stateReply.value;
    const targetState = Array.isArray(stateValue?.cores) && typeof stateValue.cores[0]?.state === 'string'
      ? stateValue.cores[0].state
      : (typeof stateValue?.targetState === 'string' ? stateValue.targetState : 'unknown');
    const deviceId = typeof open.deviceId === 'string' && open.deviceId !== '' ? open.deviceId : null;
    const probeSerial = serialFromOpen(open);
    const chip = chipFromOpen(open);
    const body = {
      ok: true,
      action: 'probe',
      backend: backendId,
      transport,
      profile: requestedProfile,
      deviceId,
      probeSerial,
      mac: probeSerial,
      chip,
      toolVersion: open.toolVersion ?? null,
      endpointLocator: open.endpointLocator ?? null,
      target: open.target ?? activeTarget,
      targetType: open.targetType ?? null,
      targetState,
      cpu0Examined: open.cpu0Examined === true,
      dualCoreClaim: open.dualCoreClaim === true,
      ...(open.dpidr ? { dpidr: open.dpidr } : {}),
      ...(open.swdTransport ? { swdTransport: open.swdTransport } : {}),
      ...(open.identity && typeof open.identity === 'object' ? { chipIdentity: { ...open.identity } } : {}),
      executed: true,
      processesStarted: 1,
      exitCode: 0,
      verification: 'skipped',
      device: 'online',
      outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'skipped', device: 'online' }),
      executionPhase: 'open-only',
      durationMs: now() - startedAt,
      ...adapterOutputFields(closed.output, { replyText }),
      retry: { auto: false },
    };
    return applyCleanup(body, cleanup);
  }

  async function flashAction({ request, context, startedAt, redactionPaths, activeFileSystem, binding, trace }) {
    trace.verifyRequested = request.verify !== false;
    const loaded = await loadAndValidateFirmware({ request, fileSystem: activeFileSystem, profileContext });
    if (!loaded.ok) {
      return flashBackendNotExecuted(loaded.code, loaded.message, loaded.details, {
        backend: backendId,
        transport,
        profile: requestedProfile,
        action: 'flash',
      });
    }
    const validated = loaded.value;
    const imageBinding = await requestImageBinding({ request, validated, activeFileSystem, context });
    const fingerprint = boundFingerprint(validated.fingerprint, imageBinding);
    const plan = {
      ...buildPlanDescriptor({ request, validated, profileContext }),
      ...(imageBinding.ok === true ? {
        sourceElfSha256: imageBinding.value.sourceElfSha256,
        sourceElfSize: imageBinding.value.sourceElfSize,
      } : {}),
    };
    if ((request.sourceElfSha256 !== null && imageBinding.ok !== true) || imageBinding.conflict === true) {
      return bindingRequiredFailure({ binding: imageBinding, action: 'flash', plan, fingerprint, request });
    }
    trace.plan = plan;
    trace.fingerprint = fingerprint;
    const sourceCheck = async () => {
      const fresh = await readFirmwareBytes(activeFileSystem, request.firmwarePath);
      if (!fresh.ok) return { ok: false, reason: 'firmware-missing' };
      if (fresh.value.sha256 !== validated.meta.sha256 || fresh.value.size !== validated.meta.size) {
        return { ok: false, reason: 'firmware-mismatch' };
      }
      if (request.sourceElfSha256 !== null || imageBinding.ok === true) {
        const freshBinding = await requestImageBinding({ request, validated, activeFileSystem, context });
        if (freshBinding.ok !== true) return { ok: false, reason: 'firmware-mismatch' };
      }
      return { ok: true };
    };
    const unchanged = await sourceCheck();
    if (!unchanged.ok) {
      return flashBackendNotExecuted(
        'flash/firmware-mismatch',
        'Authorized image changed before execution',
        { reason: unchanged.reason, backend: backendId, transport, action: 'flash' },
        { backend: backendId, transport, action: 'flash', ...plan, plan, fingerprint },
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
        { reason: 'snapshot-failed', backend: backendId, transport, action: 'flash' },
        { backend: backendId, transport, action: 'flash', ...plan, plan, fingerprint },
      );
    }
    if (Array.isArray(redactionPaths)) redactionPaths.push(snapshotPath);
    trace.snapshotPath = snapshotPath;

    async function finishFlash(body, cleanup) {
      let snapshotRemoved = false;
      try {
        await unlink(snapshotPath);
        snapshotRemoved = true;
      } catch {
        snapshotRemoved = false;
      }
      const merged = cleanup === null || cleanup === undefined
        ? cleanupSummaryOf(null, { noAdapter: true })
        : { ...cleanup };
      if (snapshotRemoved) {
        merged.snapshotRemoved = true;
      } else {
        merged.ok = false;
        merged.snapshotRemoved = false;
        if (typeof merged.reason !== 'string' || merged.reason === '') merged.reason = 'snapshot-cleanup-failed';
      }
      return applyCleanup(body, merged);
    }

    const opened = newOpenedSession();
    trace.session = opened;
    const openLaunch = async () => {
      trace.openAttempted = true;
      const raw = await openAndPrepare({ request, context, bindingSerial: binding.serial });
      if (raw?.adapterCreated === true) trace.adapterCreated = true;
      opened.adapter = raw.adapter ?? null;
      if (opened.adapter !== null) trace.adapterCreated = true;
      return raw;
    };
    const openAuth = await runAuthorized({
      request,
      context,
      action: 'flash',
      requestPayload: { plan, checkImage: sourceCheck },
      launch: openLaunch,
    });
    if (openAuth.denied !== undefined) {
      const body = { ...openAuth.denied, ...plan, plan, fingerprint };
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return finishFlash(
          { ...body, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return finishFlash(body, null);
    }
    if (openAuth.authorizationError !== undefined) {
      const denied = { ...authorizationFailureDenied(openAuth.authorizationError, 'flash'), ...plan, plan, fingerprint };
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return finishFlash(
          { ...denied, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return finishFlash(denied, null);
    }
    const raw = openAuth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true) {
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      const body = raw.preCommandFailure !== undefined
        ? preCommandFailureBody({
          failure: raw.preCommandFailure,
          action: 'flash',
          plan,
          fingerprint,
          openValue: raw.openValue ?? null,
          adapterOutput: closed.output,
        })
        : launchFailureBody(raw, { action: 'flash', plan, fingerprint, adapterOutput: closed.output });
      return finishFlash(body, cleanup);
    }
    const openValue = raw.openValue;
    trace.openValue = openValue ?? null;
    const operationId = raw.operationId;
    if (cancellationRequested(context)) {
      const closed = await closeOpened(opened);
      return finishFlash(
        cancelledPreSubmitBody({
          action: 'flash',
          plan,
          fingerprint,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-during-open',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    let committed = false;
    const launchCommand = () => {
      if (cancellationRequested(context)) {
        return Promise.resolve({ kind: 'cancelled-pre-submit' });
      }
      committed = true;
      trace.committed = true;
      return submitAdapterCommand({
        adapter: opened.adapter,
        operationId,
        method: 'flash-program',
        params: {
          imagePath: snapshotPath,
          offset: validated.offset,
          verify: request.verify,
          timeoutMs: request.timeoutMs,
          targetSelected: true,
        },
        signal: context.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
    };
    const commitAuth = await runAuthorized({
      request,
      context,
      action: 'flash',
      requestPayload: { plan, checkImage: sourceCheck },
      launch: launchCommand,
    });
    if (commitAuth.denied !== undefined) {
      const closed = await closeOpened(opened);
      return finishFlash(
        {
          ...commitAuth.denied,
          processesStarted: 1,
          executionPhase: 'open-only',
          ...plan,
          plan,
          fingerprint,
          ...adapterOutputFields(closed.output),
        },
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (commitAuth.authorizationError !== undefined) {
      const authError = commitAuth.authorizationError;
      const envelope = commitAuth.result ?? null;
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      if (committed !== true) {
        if (envelope?.kind === 'cancelled-pre-submit' || cancellationRequested(context)) {
          return finishFlash(
            cancelledPreSubmitBody({
              action: 'flash',
              plan,
              fingerprint,
              openValue,
              adapterOutput: closed.output,
              reason: 'cancelled-before-submit',
            }),
            cleanup,
          );
        }
        return finishFlash(
          phaseUnknownBody({
            action: 'flash',
            plan,
            fingerprint,
            openValue,
            adapterOutput: closed.output,
            error: authError,
            verifyRequested: request.verify !== false,
          }),
          cleanup,
        );
      }
      const reply = envelope !== null && envelope.kind === 'reply' ? envelope.reply : null;
      const verification = reply !== null && reply.ok === true
        ? verificationFromLogs({ request, validated, adapterOutput: closed.output, replyValue: reply.value })
        : (request.verify === false ? 'skipped' : 'unknown');
      return finishFlash(
        postSubmitExceptionBody({
          action: 'flash',
          plan,
          fingerprint,
          openValue,
          adapterOutput: closed.output,
          error: authError,
          verifyRequested: request.verify !== false,
          verification,
          replyText: replyTextOf(reply),
          executionPhase: 'committed',
          authorizationError: true,
        }),
        cleanup,
      );
    }
    const envelope = commitAuth.result ?? { kind: 'post-submit-exception', error: new Error('command launch missing') };
    if (envelope.kind === 'cancelled-pre-submit' || (committed !== true && cancellationRequested(context))) {
      const closed = await closeOpened(opened);
      return finishFlash(
        cancelledPreSubmitBody({
          action: 'flash',
          plan,
          fingerprint,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-before-submit',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (envelope.kind !== 'reply') {
      const closed = await closeOpened(opened);
      return finishFlash(
        postSubmitExceptionBody({
          action: 'flash',
          plan,
          fingerprint,
          openValue,
          adapterOutput: closed.output,
          error: envelope.error,
          verifyRequested: request.verify !== false,
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    const reply = envelope.reply;
    const closed = await closeOpened(opened);
    const cleanup = cleanupSummaryOf(closed.closeReply);
    const replyText = [
      typeof reply?.value?.writeOutput === 'string' ? reply.value.writeOutput : '',
      typeof reply?.value?.output === 'string' ? reply.value.output : '',
    ].filter((part) => part !== '').join('\n');
    if (reply === null || typeof reply !== 'object' || reply.ok !== true) {
      const errorText = `${reply?.error?.message ?? ''} ${reply?.error?.details?.tclError ?? ''}`;
      const phaseVerify = reply?.error?.details?.flashPhase === 'verify';
      const explicitVerifyFailure = phaseVerify
        || /\*\* Verify Failed \*\*|\bverify_image failed\b|\bverify failed\b|\bverification failed\b|mismatch in flash/i.test(errorText);
      const verification = request.verify === false
        ? 'skipped'
        : (explicitVerifyFailure ? 'failed' : 'unknown');
      const body = commandFailureBody({
        reply: reply ?? {
          ok: false,
          error: { code: 'device/outcome-unknown', message: 'OpenOCD flash 返回为空' },
        },
        action: 'flash',
        plan,
        fingerprint,
        verification,
        adapterOutput: closed.output,
        replyText,
        deviceId: openValue?.deviceId ?? null,
        probeSerial: serialFromOpen(openValue),
      });
      return finishFlash(body, cleanup);
    }
    const verification = verificationFromLogs({
      request,
      validated,
      adapterOutput: closed.output,
      replyValue: reply.value,
    });
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    const body = {
      ok: true,
      action: 'flash',
      backend: backendId,
      transport,
      profile: requestedProfile,
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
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
      executionPhase: 'committed',
      durationMs: now() - startedAt,
      ...adapterOutputFields(closed.output, { replyText }),
      retry: { auto: false },
    };
    return finishFlash(body, cleanup);
  }

  async function eraseAction({ request, context, startedAt, binding, trace }) {
    trace.verifyRequested = false;
    if (request.offset === null || request.size === null) {
      return flashBackendNotExecuted(
        'flash/invalid-plan',
        'erase requires explicit offset and size',
        { reason: 'erase-range-required', backend: backendId, transport, action: 'erase' },
        { backend: backendId, transport, profile: requestedProfile, action: 'erase' },
      );
    }
    const offsetValue = parseOffsetValue(request.offset);
    if (offsetValue === null || offsetValue + request.size > 0x100000000) {
      return flashBackendNotExecuted(
        'flash/invalid-plan',
        `Erase range ${request.offset} + ${request.size} bytes is outside the 32-bit address space`,
        { reason: 'erase-range-invalid', backend: backendId, transport, action: 'erase' },
        { backend: backendId, transport, profile: requestedProfile, action: 'erase' },
      );
    }
    const chipCheck = validateProfileChip({ request, profileContext });
    if (!chipCheck.ok) {
      return flashBackendNotExecuted(
        chipCheck.code,
        chipCheck.message,
        { ...(chipCheck.details ?? {}), backend: backendId, transport, profile: requestedProfile, action: 'erase' },
        { backend: backendId, transport, profile: requestedProfile, action: 'erase' },
      );
    }
    if (isStm32U5) {
      const rangeCheck = validateStm32U5A5FlashRange({
        offset: offsetValue,
        size: request.size,
        mode: 'erase',
      });
      if (rangeCheck.ok !== true) {
        return flashBackendNotExecuted(
          'flash/invalid-plan',
          rangeCheck.error.message,
          {
            ...(rangeCheck.error.details ?? {}),
            reason: rangeCheck.error.reason ?? 'stm32u5a5-erase-range-invalid',
            backend: backendId,
            transport,
            action: 'erase',
          },
          { backend: backendId, transport, profile: requestedProfile, action: 'erase' },
        );
      }
    }
    if (!isSwd && request.expectedChip !== null) {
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
            backend: backendId,
            transport,
            action: 'erase',
          },
          { backend: backendId, transport, profile: requestedProfile, action: 'erase' },
        );
      }
    }
    const plan = {
      backend: backendId,
      transport,
      profile: requestedProfile,
      offset: request.offset,
      size: request.size,
      chip: request.expectedChip === null ? null : normalizeChipName(request.expectedChip),
      expectedChip: request.expectedChip,
    };
    trace.plan = plan;
    const opened = newOpenedSession();
    trace.session = opened;
    const openLaunch = async () => {
      trace.openAttempted = true;
      const raw = await openAndPrepare({ request, context, bindingSerial: binding.serial });
      if (raw?.adapterCreated === true) trace.adapterCreated = true;
      opened.adapter = raw.adapter ?? null;
      if (opened.adapter !== null) trace.adapterCreated = true;
      return raw;
    };
    const openAuth = await runAuthorized({
      request,
      context,
      action: 'erase',
      requestPayload: { plan },
      launch: openLaunch,
    });
    if (openAuth.denied !== undefined) {
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...openAuth.denied, processesStarted: 1, executionPhase: 'open-only', plan, ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return { ...openAuth.denied, plan };
    }
    if (openAuth.authorizationError !== undefined) {
      const denied = { ...authorizationFailureDenied(openAuth.authorizationError, 'erase'), plan };
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...denied, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return denied;
    }
    const raw = openAuth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true) {
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      const body = raw.preCommandFailure !== undefined
        ? preCommandFailureBody({
          failure: raw.preCommandFailure,
          action: 'erase',
          plan,
          openValue: raw.openValue ?? null,
          adapterOutput: closed.output,
        })
        : launchFailureBody(raw, { action: 'erase', plan, adapterOutput: closed.output });
      return applyCleanup(body, cleanup);
    }
    const openValue = raw.openValue;
    trace.openValue = openValue ?? null;
    const operationId = raw.operationId;
    if (cancellationRequested(context)) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        cancelledPreSubmitBody({
          action: 'erase',
          plan,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-during-open',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    let committed = false;
    const launchErase = () => {
      if (cancellationRequested(context)) {
        return Promise.resolve({ kind: 'cancelled-pre-submit' });
      }
      committed = true;
      trace.committed = true;
      return submitAdapterCommand({
        adapter: opened.adapter,
        operationId,
        method: 'flash-erase',
        params: {
          offset: request.offset,
          size: request.size,
          timeoutMs: request.timeoutMs,
          targetSelected: true,
        },
        signal: context.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
    };
    const commitAuth = await runAuthorized({
      request,
      context,
      action: 'erase',
      requestPayload: { plan },
      launch: launchErase,
    });
    if (commitAuth.denied !== undefined) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        { ...commitAuth.denied, processesStarted: 1, executionPhase: 'open-only', plan, ...adapterOutputFields(closed.output) },
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (commitAuth.authorizationError !== undefined) {
      const authError = commitAuth.authorizationError;
      const launchedEnvelope = commitAuth.result ?? null;
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      if (committed !== true) {
        if (launchedEnvelope?.kind === 'cancelled-pre-submit' || cancellationRequested(context)) {
          return applyCleanup(
            cancelledPreSubmitBody({
              action: 'erase',
              plan,
              openValue,
              adapterOutput: closed.output,
              reason: 'cancelled-before-submit',
            }),
            cleanup,
          );
        }
        return applyCleanup(
          phaseUnknownBody({
            action: 'erase',
            plan,
            openValue,
            adapterOutput: closed.output,
            error: authError,
            verifyRequested: false,
          }),
          cleanup,
        );
      }
      return applyCleanup(
        postSubmitExceptionBody({
          action: 'erase',
          plan,
          openValue,
          adapterOutput: closed.output,
          error: authError,
          verifyRequested: false,
          replyText: replyTextOf(launchedEnvelope?.kind === 'reply' ? launchedEnvelope.reply : null),
          executionPhase: 'committed',
          authorizationError: true,
        }),
        cleanup,
      );
    }
    const envelope = commitAuth.result ?? { kind: 'post-submit-exception', error: new Error('command launch missing') };
    if (envelope.kind === 'cancelled-pre-submit') {
      const closed = await closeOpened(opened);
      return applyCleanup(
        cancelledPreSubmitBody({
          action: 'erase',
          plan,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-before-submit',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (envelope.kind !== 'reply') {
      const closed = await closeOpened(opened);
      return applyCleanup(
        postSubmitExceptionBody({
          action: 'erase',
          plan,
          openValue,
          adapterOutput: closed.output,
          error: envelope.error,
          verifyRequested: false,
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    const reply = envelope.reply;
    const closed = await closeOpened(opened);
    const cleanup = cleanupSummaryOf(closed.closeReply);
    const replyText = replyTextOf(reply);
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    if (reply === null || typeof reply !== 'object' || reply.ok !== true) {
      const body = commandFailureBody({
        reply: reply ?? {
          ok: false,
          error: { code: 'device/outcome-unknown', message: 'OpenOCD erase 返回为空' },
        },
        action: 'erase',
        plan,
        verification: 'skipped',
        adapterOutput: closed.output,
        replyText,
        deviceId,
        probeSerial,
      });
      return applyCleanup(body, cleanup);
    }
    const body = {
      ok: true,
      action: 'erase',
      backend: backendId,
      transport,
      profile: requestedProfile,
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
      ...plan,
      plan,
      executed: true,
      exitCode: 0,
      verification: 'skipped',
      device: 'online',
      processesStarted: 1,
      outcome: flashBackendOutcomeOf({ executed: true, exitCode: 0, verification: 'skipped', device: 'online' }),
      executionPhase: 'committed',
      durationMs: now() - startedAt,
      ...adapterOutputFields(closed.output, { replyText }),
      retry: { auto: false },
    };
    return applyCleanup(body, cleanup);
  }

  async function resetAction({ request, context, startedAt, binding, trace }) {
    trace.verifyRequested = false;
    const plan = {
      backend: backendId,
      transport,
      profile: requestedProfile,
      resetType: request.resetType,
    };
    trace.plan = plan;
    const opened = newOpenedSession();
    trace.session = opened;
    const openLaunch = async () => {
      trace.openAttempted = true;
      const raw = await openAndPrepare({ request, context, bindingSerial: binding.serial });
      if (raw?.adapterCreated === true) trace.adapterCreated = true;
      opened.adapter = raw.adapter ?? null;
      if (opened.adapter !== null) trace.adapterCreated = true;
      return raw;
    };
    const openAuth = await runAuthorized({
      request,
      context,
      action: 'reset',
      requestPayload: { plan },
      launch: openLaunch,
    });
    if (openAuth.denied !== undefined) {
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...openAuth.denied, processesStarted: 1, executionPhase: 'open-only', plan, ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return { ...openAuth.denied, plan };
    }
    if (openAuth.authorizationError !== undefined) {
      const denied = { ...authorizationFailureDenied(openAuth.authorizationError, 'reset'), plan };
      if (opened.adapter !== null) {
        const closed = await closeOpened(opened);
        return applyCleanup(
          { ...denied, processesStarted: 1, executionPhase: 'open-only', ...adapterOutputFields(closed.output) },
          cleanupSummaryOf(closed.closeReply),
        );
      }
      return denied;
    }
    const raw = openAuth.result ?? { ok: false, launchError: 'launch-unavailable' };
    if (raw.ok !== true) {
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      const body = raw.preCommandFailure !== undefined
        ? preCommandFailureBody({
          failure: raw.preCommandFailure,
          action: 'reset',
          plan,
          openValue: raw.openValue ?? null,
          adapterOutput: closed.output,
        })
        : launchFailureBody(raw, { action: 'reset', plan, adapterOutput: closed.output });
      return applyCleanup(body, cleanup);
    }
    const openValue = raw.openValue;
    trace.openValue = openValue ?? null;
    const operationId = raw.operationId;
    if (cancellationRequested(context)) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        cancelledPreSubmitBody({
          action: 'reset',
          plan,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-during-open',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    let committed = false;
    const launchReset = () => {
      if (cancellationRequested(context)) {
        return Promise.resolve({ kind: 'cancelled-pre-submit' });
      }
      committed = true;
      trace.committed = true;
      return submitAdapterCommand({
        adapter: opened.adapter,
        operationId,
        method: 'reset',
        params: { resetType: request.resetType, targetSelected: true },
        signal: context.signal ?? null,
        timeoutMs: request.timeoutMs,
      });
    };
    const commitAuth = await runAuthorized({
      request,
      context,
      action: 'reset',
      requestPayload: { plan },
      launch: launchReset,
    });
    if (commitAuth.denied !== undefined) {
      const closed = await closeOpened(opened);
      return applyCleanup(
        { ...commitAuth.denied, processesStarted: 1, executionPhase: 'open-only', plan, ...adapterOutputFields(closed.output) },
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (commitAuth.authorizationError !== undefined) {
      const authError = commitAuth.authorizationError;
      const launchedEnvelope = commitAuth.result ?? null;
      const closed = await closeOpened(opened);
      const cleanup = cleanupSummaryOf(closed.closeReply);
      if (committed !== true) {
        if (launchedEnvelope?.kind === 'cancelled-pre-submit' || cancellationRequested(context)) {
          return applyCleanup(
            cancelledPreSubmitBody({
              action: 'reset',
              plan,
              openValue,
              adapterOutput: closed.output,
              reason: 'cancelled-before-submit',
            }),
            cleanup,
          );
        }
        return applyCleanup(
          phaseUnknownBody({
            action: 'reset',
            plan,
            openValue,
            adapterOutput: closed.output,
            error: authError,
            verifyRequested: false,
          }),
          cleanup,
        );
      }
      return applyCleanup(
        postSubmitExceptionBody({
          action: 'reset',
          plan,
          openValue,
          adapterOutput: closed.output,
          error: authError,
          verifyRequested: false,
          replyText: replyTextOf(launchedEnvelope?.kind === 'reply' ? launchedEnvelope.reply : null),
          executionPhase: 'committed',
          authorizationError: true,
        }),
        cleanup,
      );
    }
    const envelope = commitAuth.result ?? { kind: 'post-submit-exception', error: new Error('command launch missing') };
    if (envelope.kind === 'cancelled-pre-submit') {
      const closed = await closeOpened(opened);
      return applyCleanup(
        cancelledPreSubmitBody({
          action: 'reset',
          plan,
          openValue,
          adapterOutput: closed.output,
          reason: 'cancelled-before-submit',
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    if (envelope.kind !== 'reply') {
      const closed = await closeOpened(opened);
      return applyCleanup(
        postSubmitExceptionBody({
          action: 'reset',
          plan,
          openValue,
          adapterOutput: closed.output,
          error: envelope.error,
          verifyRequested: false,
        }),
        cleanupSummaryOf(closed.closeReply),
      );
    }
    const reply = envelope.reply;
    const closed = await closeOpened(opened);
    const cleanup = cleanupSummaryOf(closed.closeReply);
    const replyText = replyTextOf(reply);
    const deviceId = typeof openValue?.deviceId === 'string' && openValue.deviceId !== '' ? openValue.deviceId : null;
    const probeSerial = serialFromOpen(openValue);
    if (reply === null || typeof reply !== 'object' || reply.ok !== true) {
      const body = commandFailureBody({
        reply: reply ?? {
          ok: false,
          error: { code: 'device/outcome-unknown', message: 'OpenOCD reset 返回为空' },
        },
        action: 'reset',
        plan,
        verification: 'skipped',
        adapterOutput: closed.output,
        replyText,
        deviceId,
        probeSerial,
      });
      return applyCleanup(body, cleanup);
    }
    const body = {
      ok: true,
      action: 'reset',
      backend: backendId,
      transport,
      profile: requestedProfile,
      ...(deviceId === null ? {} : { deviceId }),
      ...(probeSerial === null ? {} : { probeSerial }),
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
      executionPhase: 'committed',
      durationMs: now() - startedAt,
      ...adapterOutputFields(closed.output, { replyText }),
      retry: { auto: false },
    };
    return applyCleanup(body, cleanup);
  }

  async function unexpectedFailureBody({ error, action, trace }) {
    const closed = trace.session === null ? null : await closeOpened(trace.session);
    let snapshotRemoved = null;
    if (typeof trace.snapshotPath === 'string' && trace.snapshotPath !== '') {
      try {
        await unlink(trace.snapshotPath);
        snapshotRemoved = true;
      } catch {
        snapshotRemoved = false;
      }
    }
    let cleanup = closed !== null ? cleanupSummaryOf(closed.closeReply) : null;
    if (cleanup !== null && snapshotRemoved !== null) {
      cleanup = { ...cleanup, snapshotRemoved };
      if (!snapshotRemoved) {
        cleanup.ok = false;
        if (typeof cleanup.reason !== 'string' || cleanup.reason === '') cleanup.reason = 'snapshot-cleanup-failed';
      }
    }
    const adapterOutput = closed?.output ?? null;
    const basePlan = trace.plan;
    if (trace.committed) {
      return applyCleanup(
        postSubmitExceptionBody({
          action,
          plan: basePlan,
          fingerprint: trace.fingerprint,
          openValue: trace.openValue,
          adapterOutput,
          error,
          verifyRequested: trace.verifyRequested,
        }),
        cleanup ?? cleanupSummaryOf(null, { noAdapter: true }),
      );
    }
    if (trace.adapterCreated) {
      const stage = STAGE_BY_ACTION[action] ?? 'preflight';
      return applyCleanup(
        {
          ok: false,
          error: {
            code: 'flash/write-failed',
            message: error instanceof Error ? error.message : String(error),
            details: { reason: 'backend-threw', backend: backendId, transport, action, stage },
          },
          backend: backendId,
          transport,
          profile: requestedProfile,
          action,
          ...(basePlan === null ? {} : { ...basePlan, plan: basePlan }),
          ...(trace.fingerprint === null ? {} : { fingerprint: trace.fingerprint }),
          executed: false,
          processesStarted: 1,
          exitCode: null,
          verification: 'skipped',
          device: 'unverified',
          outcome: 'not-executed',
          executionPhase: 'open-only',
          ...adapterOutputFields(adapterOutput),
          stage,
          retry: { auto: false },
        },
        cleanup ?? cleanupSummaryOf(null, { noAdapter: true }),
      );
    }
    return flashBackendNotExecuted(
      'flash/write-failed',
      error instanceof Error ? error.message : String(error),
      { reason: 'backend-threw', backend: backendId, transport, action, executionPhase: 'pre-submit' },
      {
        backend: backendId,
        transport,
        profile: requestedProfile,
        action,
        ...(basePlan === null ? {} : { ...basePlan, plan: basePlan }),
        ...(trace.fingerprint === null ? {} : { fingerprint: trace.fingerprint }),
      },
    );
  }

  async function execute(rawRequest = {}, context = {}) {
    const rawAction = typeof rawRequest?.action === 'string' ? rawRequest.action : null;
    const redactionPaths = [];
    const normalized = normalizeFlashBackendRequest(rawRequest);
    if (!normalized.ok) {
      return finishResult(flashBackendNotExecuted('flash/invalid-plan', normalized.message), rawAction, redactionPaths);
    }
    const request = normalized.value;
    if (request.firmwarePath !== null) redactionPaths.push(request.firmwarePath);
    if (request.backend !== null && request.backend !== backendId) {
      return finishResult(flashBackendNotExecuted(
        'flash/invalid-plan',
        `OpenOCD backend ${backendId} cannot execute request for backend ${request.backend}`,
        { reason: 'backend-mismatch', backend: request.backend, expectedBackend: backendId },
      ), request.action, redactionPaths);
    }
    if (request.transport !== null && request.transport !== transport) {
      return finishResult(flashBackendNotExecuted(
        'flash/invalid-plan',
        `OpenOCD backend ${backendId} uses transport ${transport}, not ${request.transport}`,
        { reason: 'transport-mismatch', transport: request.transport, expectedTransport: transport },
      ), request.action, redactionPaths);
    }
    if (request.action === 'history') {
      return finishResult(flashBackendNotExecuted(
        'flash/unsupported',
        'OpenOCD backend does not handle history; use the flash capability record store',
        { reason: 'action-unsupported', action: 'history', backend: backendId },
      ), request.action, redactionPaths);
    }
    const action = request.dryRun === true ? 'plan' : request.action;
    const policyAliases = resolveStm32U5AccessPolicyAliases({
      accessPolicy: request.accessPolicy,
      securityPolicy: request.securityPolicy,
    });
    if (!policyAliases.ok) {
      return finishResult(flashBackendNotExecuted(
        'flash/invalid-plan',
        policyAliases.error.message,
        { ...(policyAliases.error.details ?? {}), reason: 'access-policy-conflict', backend: backendId, action },
      ), action, redactionPaths);
    }
    if (action !== 'plan' && request.format === 'elf') {
      return finishResult(flashBackendNotExecuted(
        'flash/unsupported',
        'OpenOCD 后端仅支持 BIN 固件；ELF 需要先转换或使用 esptool 后端',
        { reason: 'format-unsupported', format: 'elf', backend: backendId, transport, action },
      ), action, redactionPaths);
    }
    let binding = null;
    if (action !== 'plan') {
      binding = resolveBinding(request);
      if (!binding.ok) {
        return finishResult(flashBackendNotExecuted(
          binding.code,
          binding.message,
          binding.details,
          { backend: backendId, transport, profile: requestedProfile, action },
        ), action, redactionPaths);
      }
    }
    const startedAt = now();
    const activeFileSystem = context.fileSystem ?? resolvedFileSystem;
    const trace = {
      openAttempted: false,
      adapterCreated: false,
      committed: false,
      session: null,
      openValue: null,
      plan: null,
      fingerprint: null,
      snapshotPath: null,
      verifyRequested: request.verify !== false,
    };
    let result;
    try {
      if (action === 'plan') {
        result = await planAction({ request, action, activeFileSystem, context });
      } else if (action === 'probe') {
        result = await probeAction({ request, context, startedAt, binding, trace });
      } else if (action === 'flash') {
        result = await flashAction({ request, context, startedAt, redactionPaths, activeFileSystem, binding, trace });
      } else if (action === 'erase') {
        result = await eraseAction({ request, context, startedAt, binding, trace });
      } else if (action === 'reset') {
        result = await resetAction({ request, context, startedAt, binding, trace });
      } else {
        result = flashBackendNotExecuted(
          'flash/unsupported',
          `OpenOCD backend does not support action ${String(action)}`,
          { reason: 'action-unsupported', action, backend: backendId },
        );
      }
    } catch (error) {
      result = await unexpectedFailureBody({ error, action, trace });
    }
    return finishResult(result, action, redactionPaths);
  }

  return Object.freeze({
    id: backendId,
    transport,
    profile: requestedProfile,
    capabilities,
    execute,
  });
}
