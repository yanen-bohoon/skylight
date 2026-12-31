/**
 * Debug 入口 launch / attach 契约（L1，只放常量、校验与纯比较函数）。
 *
 * - `launch`：先校验 ELF 与烧录计划；ELF 与板载固件不一致或无法证明一致时，
 *   通过 PR-1 多后端 flash 能力按需烧录对齐，确认成功后才进入既有 debug open；
 * - `attach`：绝不烧录；ELF 与板载固件不一致或无法证明一致时附带告警再进入 debug open；
 * - flash 请求校验完全复用 `flash-backend-contract.js`（`normalizeFlashBackendRequest`），
 *   不在这里另写一套字段/偏移/格式规则；
 * - 本模块不接触进程、文件、探针或真实固件，只提供可由单测直接驱动的纯契约。
 */

import {
  DEBUG_FIVE_TOOL_ACTIONS,
  DEBUG_GATE_REQUIREMENTS,
  debugFiveToolActionProblem,
  debugFiveToolValue,
} from './debug-tools-contract.js';
import { normalizeFlashBackendRequest } from './flash-backend-contract.js';
import { resolveStm32U5AccessPolicyAliases } from './target-profile-registry.js';
import { sanitizeDeclaredSourceElf, sanitizeSourceElfProvenance } from './firmware-image.js';

export const DEBUG_LAUNCH_ATTACH_MODES = Object.freeze(['launch', 'attach']);

/** 调试会话公共字段直接从五工具同源动作表派生，不在本模块另维护白名单。 */
export const DEBUG_LAUNCH_ATTACH_OPEN_FIELDS = Object.freeze(
  DEBUG_FIVE_TOOL_ACTIONS.debug_session.open.allowed.filter((key) => key !== 'flash'),
);

export const DEBUG_LAUNCH_ATTACH_MATCH_STATUSES = Object.freeze(['match', 'mismatch', 'unknown']);

/** attach 的板上固件不匹配/未知告警码；launch 的告警只在读取失败等旁证场景出现。 */
export const DEBUG_LAUNCH_ATTACH_WARNING_CODES = Object.freeze({
  ELF_FIRMWARE_MISMATCH: 'elf-firmware-mismatch',
  FIRMWARE_IDENTITY_UNKNOWN: 'firmware-identity-unknown',
  FIRMWARE_IDENTITY_READ_FAILED: 'firmware-identity-read-failed',
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const trimmed = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
const HEX64 = /^[0-9a-f]{64}$/i;
const BUILD_ID = /^[0-9a-f]+$/i;

function shaOf(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (HEX64.test(text)) return text.toLowerCase();
  }
  return null;
}

function buildIdOf(...values) {
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.trim();
    if (text.length > 0 && text.length <= 128 && BUILD_ID.test(text)) return text.toLowerCase();
  }
  return null;
}

function candidateSources(value) {
  if (!isPlainObject(value)) return [];
  const candidates = [value];
  if (isPlainObject(value.firmware)) candidates.unshift(value.firmware);
  if (isPlainObject(value.identity)) candidates.unshift(value.identity);
  if (isPlainObject(value.fingerprint)) candidates.unshift(value.fingerprint);
  if (isPlainObject(value.plan)) {
    if (isPlainObject(value.plan.fingerprint)) candidates.unshift(value.plan.fingerprint);
    if (isPlainObject(value.plan.firmware)) candidates.unshift(value.plan.firmware);
    candidates.push(value.plan);
  }
  return candidates;
}

function isExplicitVerifiedCandidate(source) {
  return (source.relation === 'verified' && source.verified === true)
    || (isPlainObject(source.sourceElfProvenance)
      && source.sourceElfProvenance.relation === 'verified'
      && source.sourceElfProvenance.verified === true)
    || (isPlainObject(source.provenance)
      && source.provenance.relation === 'verified'
      && source.provenance.verified === true);
}

function isExplicitDeclaredCandidate(source) {
  return source.relation === 'declared'
    || (source.verified === false && source.evidence === 'user-declared')
    || (isPlainObject(source.sourceElfProvenance)
      && (source.sourceElfProvenance.relation === 'declared' || source.sourceElfProvenance.verified === false))
    || (isPlainObject(source.provenance)
      && (source.provenance.relation === 'declared' || source.provenance.verified === false))
    || isPlainObject(source.declaredSourceElf);
}

function isLegacyDeclaredCandidate(source, effectiveFormat) {
  if (isExplicitVerifiedCandidate(source)) return false;
  if (isPlainObject(source.generator)) return true;
  if (isPlainObject(source.provenance)) return true;
  if (typeof source.sourceElfName === 'string' && source.sourceElfName.trim() !== '') return true;
  const candidateFormat = trimmed(source.format)?.toLowerCase() ?? effectiveFormat;
  if (candidateFormat === 'bin' && (source.mapping?.configName === 'explicit-layout' || isPlainObject(source.partition))) {
    return true;
  }
  return false;
}

function isStandaloneDeclarationCandidate(source) {
  if (source.relation === 'declared' || (source.verified === false && source.evidence === 'user-declared')) {
    return true;
  }
  if (isLegacyDeclaredCandidate(source, null)
    && shaOf(source.imageSha256, source.firmwareImageSha256, source.imageSha) === null
    && trimmed(source.format) === null) {
    return true;
  }
  return false;
}

/**
 * 归一化板上/固件侧的身份事实。只保留哈希、build-id 与格式标签；不保留路径或输出。
 * 支持 flash 指纹（`sourceElfSha256`/`imageSha256`）、板载读取结果与 build-id 证据。
 * 按候选逐项识别未验证声明（包括历史无验证证据的 BIN 声明记录与嵌套的 declaredSourceElf），
 * 绝不把用户声明当作可信源 ELF 一致性证据。
 */
export function normalizeFirmwareIdentity(value) {
  const candidates = candidateSources(value);
  let format = null;
  for (const source of candidates) {
    const text = trimmed(source.format);
    if (text !== null) { format = text.toLowerCase(); break; }
  }
  const hasExplicitVerified = candidates.some((source) => isExplicitVerifiedCandidate(source));
  const hasUnverifiedDeclaration = candidates.some((source) => isExplicitDeclaredCandidate(source))
    || (!hasExplicitVerified && candidates.some((source) => isLegacyDeclaredCandidate(source, format)));
  const sourceElfSha256 = hasUnverifiedDeclaration
    ? null
    : (() => {
      for (const source of candidates) {
        if (isExplicitDeclaredCandidate(source) || isLegacyDeclaredCandidate(source, format)) continue;
        const found = shaOf(source.sourceElfSha256, source.elfSha256, source.firmwareSourceElfSha256, source.sourceElf);
        if (found !== null) return found;
      }
      return null;
    })();
  const imageSha256 = (() => {
    for (const source of candidates) {
      if (isStandaloneDeclarationCandidate(source)) continue;
      const found = shaOf(source.imageSha256, source.firmwareImageSha256, source.imageSha);
      if (found !== null) return found;
    }
    return null;
  })();
  const genericSha256 = (() => {
    for (const source of candidates) {
      if (isStandaloneDeclarationCandidate(source)) continue;
      const found = shaOf(source.sha256, source.firmwareSha256, source.hash);
      if (found !== null) return found;
    }
    return null;
  })();
  const normalizedSourceElfSha256 = sourceElfSha256
    ?? (format === 'elf' ? genericSha256 : null);
  const normalizedImageSha256 = imageSha256
    ?? (format === 'bin' && normalizedSourceElfSha256 === null ? genericSha256 : null);
  const buildId = (() => {
    for (const source of candidates) {
      const found = buildIdOf(source.buildId, source.firmwareBuildId, source.elfBuildId);
      if (found !== null) return found;
    }
    return null;
  })();
  return {
    format,
    sourceElfSha256: normalizedSourceElfSha256,
    imageSha256: normalizedImageSha256,
    sha256: genericSha256,
    buildId,
  };
}

/** 归一化烧录计划/结果中的固件指纹；BIN 计划的 sha256 既可作为 imageSha256 比较。 */
export function normalizePlannedFirmware(value) {
  const normalized = normalizeFirmwareIdentity(value);
  if (normalized.sourceElfSha256 === null && normalized.imageSha256 === null && normalized.sha256 !== null) {
    normalized.imageSha256 = normalized.sha256;
  }
  return normalized;
}

/**
 * 纯比较 ELF 与板上固件（可带烧录计划指纹）。
 *
 * 只有存在可直接对齐的强证据时才判 `match`：sourceElfSha256、build-id、或
 * 板上镜像哈希与已绑定源 ELF 的计划镜像哈希一致。证据不足一律 `unknown`，
 * 不把“未读到板载固件”伪装成匹配，也不把不同格式/不同哈希字段直接误判不一致。
 */
export function compareDebugElfWithFirmware({ elf = null, firmware = null, plannedFirmware = null } = {}) {
  const elfSha256 = shaOf(elf?.sha256, elf?.sourceElfSha256);
  const elfBuildId = buildIdOf(elf?.buildId);
  const actual = normalizeFirmwareIdentity(firmware);
  const planned = normalizePlannedFirmware(plannedFirmware);
  const expected = {
    elfSha256,
    buildId: elfBuildId,
    firmwareImageSha256: planned.imageSha256,
    firmwareSourceElfSha256: planned.sourceElfSha256,
  };
  const view = {
    sourceElfSha256: actual.sourceElfSha256,
    imageSha256: actual.imageSha256,
    sha256: actual.sha256,
    buildId: actual.buildId,
    format: actual.format,
  };
  const result = (status, basis, reason = null) => ({
    status,
    basis,
    ...(reason === null ? {} : { reason }),
    expected,
    actual: view,
  });

  if (elfSha256 === null) return result('unknown', 'elf-identity-missing', 'elf-sha256-unavailable');
  if (actual.sourceElfSha256 !== null) {
    if (actual.sourceElfSha256 !== elfSha256) {
      return result('mismatch', 'source-elf-sha256', 'source-elf-sha256-mismatch');
    }
    if (elfBuildId !== null && actual.buildId !== null && actual.buildId !== elfBuildId) {
      return result('mismatch', 'source-elf-sha256+build-id', 'build-id-mismatch');
    }
    return result('match', 'source-elf-sha256');
  }
  if (elfBuildId !== null && actual.buildId !== null) {
    return actual.buildId === elfBuildId
      ? result('match', 'build-id')
      : result('mismatch', 'build-id', 'build-id-mismatch');
  }
  if (actual.sha256 !== null && actual.sha256 === elfSha256) {
    return result('match', 'sha256');
  }
  if (planned.imageSha256 !== null) {
    if (actual.imageSha256 !== null && actual.imageSha256 !== planned.imageSha256) {
      return result('mismatch', 'firmware-image-sha256', 'firmware-image-mismatch');
    }
    const boardImage = actual.imageSha256 ?? (actual.sha256 === planned.imageSha256 ? actual.sha256 : null);
    if (boardImage === planned.imageSha256) {
      if (planned.sourceElfSha256 !== null) {
        if (planned.sourceElfSha256 === elfSha256) {
          return result('match', 'firmware-image-sha256+source-elf-sha256');
        }
        return result('mismatch', 'planned-source-elf-sha256', 'planned-source-elf-mismatch');
      }
      return result('unknown', 'firmware-image-sha256', 'elf-firmware-binding-unproven');
    }
  }
  return result('unknown', 'no-common-identity', 'firmware-identity-insufficient');
}

function failure(code, reason, message, argument = undefined, extra = undefined) {
  return {
    ok: false,
    code,
    reason,
    message,
    ...(argument === undefined ? {} : { argument }),
    ...(extra?.details === undefined ? {} : { details: extra.details }),
    ...(extra?.next === undefined ? {} : { next: extra.next }),
  };
}

/**
 * 校验并归一化 launch/attach 参数。
 *
 * 入参是已经去掉 `projectKey`/`action` 的调试动作参数 + `mode`。`flash` 只属于 launch，
 * 且其字段先经过 PR-1 `normalizeFlashBackendRequest`；attach 携带 `flash` 直接拒绝。
 */
export function normalizeDebugLaunchAttachRequest(input) {
  if (!isPlainObject(input)) {
    return failure('invalid_argument', 'request-invalid', 'launch/attach 请求必须是对象');
  }
  const mode = input.mode;
  if (!DEBUG_LAUNCH_ATTACH_MODES.includes(mode)) {
    return failure('invalid_argument', 'mode-invalid', 'mode 必须是 launch 或 attach', 'mode');
  }
  if (mode === 'attach' && Object.hasOwn(input, 'flash') && input.flash !== undefined) {
    return failure('invalid_argument', 'attach-never-flashes', 'attach 绝不烧录，不接受 flash 参数', 'flash');
  }
  const actionDefinition = DEBUG_FIVE_TOOL_ACTIONS.debug_session[mode];
  const allowed = new Set(['mode', ...actionDefinition.allowed]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      if (key === 'grantRef') {
        return failure(
          'invalid_argument',
          'unknown-argument',
          `argument grantRef is not supported by debug_session action ${mode}; Host auto-authorizes from project token`,
          key,
          {
            details: {
              accepted: false,
              mode: DEBUG_GATE_REQUIREMENTS.refs.grantRef.mode,
              minimalCall: DEBUG_GATE_REQUIREMENTS.minimalCalls[mode],
            },
            next: 'omit grantRef; Host auto-authorizes from the project token',
          },
        );
      }
      return failure('invalid_argument', 'unknown-argument', `argument ${key} is not supported by debug_session action ${mode}`, key);
    }
  }
  const { mode: _mode, flash: rawFlash, ...openInput } = input;
  const tableProblem = debugFiveToolActionProblem('debug_session', { action: mode, ...openInput });
  if (tableProblem !== null) {
    return failure(tableProblem.code ?? 'invalid_argument', tableProblem.reason ?? `${mode}-invalid`,
      tableProblem.message, tableProblem.argument, {
        ...(tableProblem.details === undefined ? {} : { details: tableProblem.details }),
        ...(tableProblem.next === undefined ? {} : { next: tableProblem.next }),
      });
  }
  const open = {
    requestId: trimmed(openInput.requestId),
    deviceRef: trimmed(openInput.deviceRef),
    probeRef: trimmed(openInput.probeRef),
    profileRef: trimmed(openInput.profileRef),
    elfRef: trimmed(openInput.elfRef),
    onClose: trimmed(debugFiveToolValue('debug_session', mode, openInput, 'onClose')),
    ...(trimmed(openInput.workspaceDevSessionId) === null
      ? {}
      : { workspaceDevSessionId: trimmed(openInput.workspaceDevSessionId) }),
    ...(openInput.accessPolicy === undefined ? {} : { accessPolicy: openInput.accessPolicy }),
    ...(openInput.securityPolicy === undefined ? {} : { securityPolicy: openInput.securityPolicy }),
  };
  const openPolicyAliases = resolveStm32U5AccessPolicyAliases({
    accessPolicy: open.accessPolicy,
    securityPolicy: open.securityPolicy,
  });
  if (openPolicyAliases.ok !== true) {
    return failure(openPolicyAliases.error.code, openPolicyAliases.error.reason,
      openPolicyAliases.error.message, 'accessPolicy',
      { details: { ...(openPolicyAliases.error.details ?? {}) } });
  }
  let flash = null;
  if (mode === 'launch' && rawFlash !== undefined && rawFlash !== null) {
    if (!isPlainObject(rawFlash)) {
      return failure('invalid_argument', 'flash-request-invalid', 'flash 必须是对象', 'flash');
    }
    if (Object.hasOwn(rawFlash, 'action') && rawFlash.action !== 'flash') {
      return failure('invalid_argument', 'flash-request-invalid', 'launch flash 只接受 action:"flash"（或省略）', 'flash');
    }
    if (Object.hasOwn(rawFlash, 'dryRun') && rawFlash.dryRun !== false) {
      return failure('invalid_argument', 'flash-request-invalid', 'launch 不接受 dryRun:true', 'flash');
    }
    const flashInput = { ...rawFlash, action: 'flash' };
    if (Object.hasOwn(flashInput, 'dryRun')) flashInput.dryRun = false;
    const normalizedFlash = normalizeFlashBackendRequest(flashInput);
    if (!normalizedFlash.ok) {
      return failure('invalid_argument', 'flash-request-invalid', normalizedFlash.message, 'flash');
    }
    if (normalizedFlash.value.sourceElfSha256 !== null) {
      return failure('invalid_argument', 'flash-request-invalid', 'sourceElfSha256 只由受控 ELF 绑定提供，不接受 flash 请求自带', 'flash');
    }
    if (normalizedFlash.value.sourceElf !== undefined && normalizedFlash.value.sourceElf !== null) {
      return failure('invalid_argument', 'flash-request-invalid', 'sourceElf 只由受控 ELF 绑定提供，不接受 launch flash 请求自带', 'flash');
    }
    flash = {
      planRequest: Object.freeze({ ...normalizedFlash.value, action: 'plan', dryRun: false }),
      executeRequest: Object.freeze({ ...normalizedFlash.value, action: 'flash', dryRun: false }),
    };
  }
  return {
    ok: true,
    value: {
      mode,
      ...open,
      flash,
    },
  };
}

/**
 * 生成 launch/attach 的结构化告警。
 * - attach 且 mismatch：明确告警 ELF 与板载固件不一致；attach 绝不烧录；
 * - attach 且 unknown：明确告警无法证明匹配（含读取失败）；
 * - launch：默认不告警（mismatch 由 launch 的 comparison/flash 结果表达）；读取失败附一条旁证告警。
 */
export function debugLaunchAttachWarnings({ mode = 'attach', comparison = null, readFailed = false } = {}) {
  const status = comparison?.status ?? 'unknown';
  const details = {
    basis: comparison?.basis ?? null,
    ...(comparison?.reason === null || comparison?.reason === undefined ? {} : { reason: comparison.reason }),
  };
  if (mode === 'attach') {
    if (status === 'mismatch') {
      return [{
        code: DEBUG_LAUNCH_ATTACH_WARNING_CODES.ELF_FIRMWARE_MISMATCH,
        severity: 'warning',
        message: 'ELF 与板载固件不一致；attach 绝不会烧录，请确认符号与固件匹配',
        details: { ...details, expected: comparison?.expected ?? null, actual: comparison?.actual ?? null },
      }];
    }
    if (status !== 'match') {
      return [{
        code: readFailed
          ? DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_READ_FAILED
          : DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_UNKNOWN,
        severity: 'warning',
        message: readFailed
          ? '读取板载固件身份失败；attach 绝不会烧录，ELF 匹配未验证'
          : '无法读取或证明板载固件身份；attach 绝不会烧录，ELF 匹配未验证',
        details: { ...details, expected: comparison?.expected ?? null, actual: comparison?.actual ?? null },
      }];
    }
    return [];
  }
  if (readFailed && status !== 'match') {
    return [{
      code: DEBUG_LAUNCH_ATTACH_WARNING_CODES.FIRMWARE_IDENTITY_READ_FAILED,
      severity: 'warning',
      message: '读取板载固件身份失败；launch 将按不一致处理并按需烧录对齐',
      details,
    }];
  }
  return [];
}

const SUMMARY_FINGERPRINT_FIELDS = Object.freeze([
  'format', 'sourceElfSha256', 'sourceElfSize', 'sourceElfProvenance', 'declaredSourceElf',
  'imageSha256', 'imageSize', 'offset', 'partition', 'chip',
]);

/** 只投影可对外的 flash 结果字段（不含路径、输出或进程细节）。 */
export function debugFlashOutcomeSummary(result) {
  if (!isPlainObject(result)) {
    return {
      ok: false, errorCode: null, reason: null, executed: false, exitCode: null,
      verification: 'skipped', device: 'unverified', outcome: 'not-executed',
      executionPhase: null, submitted: null,
      backend: null, transport: null, action: null, processesStarted: 0,
      flashId: null, fingerprint: null, cleanup: null, retry: { auto: false },
    };
  }
  const fingerprint = isPlainObject(result.fingerprint)
    ? Object.fromEntries(SUMMARY_FINGERPRINT_FIELDS
      .filter((key) => result.fingerprint[key] !== undefined)
      .flatMap((key) => {
        const val = result.fingerprint[key];
        if (key === 'sourceElfProvenance') {
          const cleaned = sanitizeSourceElfProvenance(val);
          return cleaned.ok ? [[key, cleaned.value]] : [];
        }
        if (key === 'declaredSourceElf') {
          const cleaned = sanitizeDeclaredSourceElf(val);
          return cleaned.ok ? [[key, cleaned.value]] : [];
        }
        return [[key, val]];
      }))
    : null;
  const cleanup = isPlainObject(result.cleanup)
    ? {
      ok: result.cleanup.ok === true,
      ...(typeof result.cleanup.adapterClosed === 'boolean' ? { adapterClosed: result.cleanup.adapterClosed } : {}),
      ...(typeof result.cleanup.targetStateUnknown === 'boolean' ? { targetStateUnknown: result.cleanup.targetStateUnknown } : {}),
      ...(typeof result.cleanup.snapshotRemoved === 'boolean' ? { snapshotRemoved: result.cleanup.snapshotRemoved } : {}),
    }
    : null;
  return {
    ok: result.ok === true,
    errorCode: trimmed(result.error?.code),
    reason: trimmed(result.error?.details?.reason),
    executed: result.executed === true,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    verification: typeof result.verification === 'string' ? result.verification : 'unknown',
    device: typeof result.device === 'string' ? result.device : 'unverified',
    outcome: typeof result.outcome === 'string' ? result.outcome : 'unknown',
    executionPhase: trimmed(result.executionPhase),
    submitted: typeof result.submitted === 'boolean' ? result.submitted : null,
    backend: trimmed(result.backend),
    transport: trimmed(result.transport),
    action: trimmed(result.action),
    processesStarted: Number.isInteger(result.processesStarted) ? result.processesStarted : 0,
    flashId: trimmed(result.flashId),
    fingerprint,
    cleanup,
    retry: { auto: false },
  };
}
