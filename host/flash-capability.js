/**
 * 独立多后端 Flash 能力编排层（L3）。
 *
 * 负责把所有后端共用的边界放在同一处，避免每个后端各写一套：
 * - 请求校验（`flash-backend-contract.js`）与多后端选择（按显式 backend / transport）；
 * - 可信项目作用域（`trustedExecutionScope`）与 Host 活体授权回调 fail-closed 传递；
 * - 单飞（同时只允许一个烧录/探测动作在途，busy 回既有 `flash/port-busy`）；
 * - 有界输出（复用既有 8 KiB 尾巴语义）与四轴结果归一化（`retry.auto` 永远 false）；
 * - 版本化烧录记录（复用 `FlashRecordStore` 白名单字段，不写宿主路径）与 `history` 查询。
 *
 * 本层不改写既有 `serial_flash` 工具行为；`host/flash-tool.js` 保持原语义与入口。
 */

import { randomUUID } from 'node:crypto';
import { trustedExecutionScope } from './operation-result.js';
import { FLASH_LIVE_AUTH } from './actions.js';
import {
  FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
  FLASH_DEVICE_AXIS_VALUES,
  FLASH_EXECUTION_PHASES,
  FLASH_OUTCOME_VALUES,
  FLASH_VERIFICATION_VALUES,
  boundFlashBackendOutput,
  createFlashBackendRegistry,
  flashBackendNotExecuted,
  flashExecutionPhaseOf,
  normalizeFlashBackendRequest,
  normalizeFlashBackendResult,
} from './flash-backend-contract.js';
import { createFlashRecordStore } from './flash-records.js';
import {
  sanitizeDeclaredSourceElf,
  sanitizeGeneratorEvidence,
  sanitizeSourceElfProvenance,
} from './firmware-image.js';

const errorMessageOf = (error) => (error instanceof Error ? error.message : String(error));
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SAFE_TOKEN_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const SAFE_NAME_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,128}$/;
const SAFE_CHIP_PATTERN = /^[a-z0-9]{1,32}$/;
const SAFE_ERROR_CODE_PATTERN = /^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/;

function cleanSha256(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return SHA256_PATTERN.test(text) ? text : null;
}

function cleanOffset(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? `0x${value.toString(16)}` : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(text) ? text : null;
}

function cleanToken(value) {
  return typeof value === 'string' && SAFE_TOKEN_PATTERN.test(value) ? value : null;
}

function cleanName(value) {
  return typeof value === 'string' && SAFE_NAME_PATTERN.test(value) ? value : null;
}

function cleanChip(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/[\s_-]+/g, '');
  return SAFE_CHIP_PATTERN.test(normalized) ? normalized : null;
}

function cleanIdentifier(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 128) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || /[\\/]/.test(trimmed)) return null;
  return trimmed;
}

function cleanErrorCode(value) {
  return typeof value === 'string' && SAFE_ERROR_CODE_PATTERN.test(value) ? value : null;
}

function cleanReason(value) {
  return cleanToken(value);
}

function sanitizeFingerprint(value) {
  if (!isPlainObject(value)) return null;
  if (value.format !== 'bin' && value.format !== 'elf') return null;
  const imageSha256 = cleanSha256(value.imageSha256);
  if (imageSha256 === null) return null;
  if (!Number.isInteger(value.imageSize) || value.imageSize <= 0) return null;
  const offset = cleanOffset(value.offset);
  if (offset === null) return null;

  let sourceElfSha256 = null;
  if (value.sourceElfSha256 !== null && value.sourceElfSha256 !== undefined) {
    sourceElfSha256 = cleanSha256(value.sourceElfSha256);
    if (sourceElfSha256 === null) return null;
  }
  let sourceElfSize = null;
  if (value.sourceElfSize !== null && value.sourceElfSize !== undefined) {
    if (!Number.isInteger(value.sourceElfSize) || value.sourceElfSize <= 0) return null;
    sourceElfSize = value.sourceElfSize;
  }

  let partition = null;
  if (value.partition !== null && value.partition !== undefined) {
    if (!isPlainObject(value.partition)) return null;
    const label = cleanName(value.partition.label);
    const partitionOffset = cleanOffset(value.partition.offset);
    if (label === null || partitionOffset === null
      || !Number.isInteger(value.partition.size) || value.partition.size <= 0) return null;
    partition = { label, offset: partitionOffset, size: value.partition.size };
  }

  let chip = null;
  if (value.chip !== null && value.chip !== undefined) {
    chip = cleanChip(value.chip);
    if (chip === null) return null;
  }

  let flashParams = null;
  if (value.flashParams !== null && value.flashParams !== undefined) {
    if (!isPlainObject(value.flashParams)) return null;
    const flashMode = cleanToken(value.flashParams.flashMode);
    const flashSize = cleanToken(value.flashParams.flashSize);
    const flashFreq = cleanToken(value.flashParams.flashFreq);
    if (flashMode === null || flashSize === null || flashFreq === null) return null;
    flashParams = { flashMode, flashSize, flashFreq };
  }

  let mapping = null;
  if (value.mapping !== null && value.mapping !== undefined) {
    if (!isPlainObject(value.mapping)) return null;
    const configName = cleanName(value.mapping.configName);
    const configSha256 = cleanSha256(value.mapping.configSha256);
    const partitionTableName = cleanName(value.mapping.partitionTableName);
    const partitionTableSha256 = cleanSha256(value.mapping.partitionTableSha256);
    if (configName === null || configSha256 === null
      || partitionTableName === null || partitionTableSha256 === null) return null;
    const cargoTarget = value.mapping.cargoTarget === undefined || value.mapping.cargoTarget === null
      ? null
      : cleanToken(value.mapping.cargoTarget);
    if (value.mapping.cargoTarget !== undefined && value.mapping.cargoTarget !== null && cargoTarget === null) {
      return null;
    }
    mapping = {
      configName,
      configSha256,
      partitionTableName,
      partitionTableSha256,
      ...(cargoTarget === null ? {} : { cargoTarget }),
    };
  }

  let chipObserved = null;
  if (value.chipObserved !== null && value.chipObserved !== undefined) {
    chipObserved = cleanChip(value.chipObserved);
    if (chipObserved === null) return null;
  }

  let generator = null;
  if (value.generator !== null && value.generator !== undefined) {
    const cleaned = sanitizeGeneratorEvidence(value.generator);
    if (!cleaned.ok) return null;
    generator = cleaned.value;
  }

  let sourceElfProvenance = null;
  if (value.sourceElfProvenance !== null && value.sourceElfProvenance !== undefined) {
    const cleaned = sanitizeSourceElfProvenance(value.sourceElfProvenance);
    if (!cleaned.ok) return null;
    sourceElfProvenance = cleaned.value;
  }

  let declaredSourceElf = null;
  if (value.declaredSourceElf !== null && value.declaredSourceElf !== undefined) {
    const cleaned = sanitizeDeclaredSourceElf(value.declaredSourceElf);
    if (!cleaned.ok) return null;
    declaredSourceElf = cleaned.value;
  }

  if (((sourceElfProvenance !== null && sourceElfProvenance.verified === false)
    || (declaredSourceElf !== null && sourceElfProvenance === null))
    && (sourceElfSha256 !== null || sourceElfSize !== null)) {
    return null;
  }
  if (sourceElfProvenance !== null && sourceElfProvenance.verified === true && declaredSourceElf !== null) {
    return null;
  }

  return {
    format: value.format,
    sourceElfSha256,
    sourceElfSize,
    ...(sourceElfProvenance === null ? {} : { sourceElfProvenance }),
    ...(declaredSourceElf === null ? {} : { declaredSourceElf }),
    imageSha256,
    imageSize: value.imageSize,
    offset,
    partition,
    chip,
    flashParams,
    mapping,
    ...(generator === null ? {} : { generator }),
    chipObserved,
  };
}

function executionPhaseOfResult(result) {
  if (!isPlainObject(result)) return null;
  if (FLASH_EXECUTION_PHASES.includes(result.executionPhase)) return result.executionPhase;
  const details = isPlainObject(result.error) && isPlainObject(result.error.details)
    ? result.error.details
    : null;
  if (details !== null && FLASH_EXECUTION_PHASES.includes(details.executionPhase)) {
    return details.executionPhase;
  }
  return null;
}

function createAuthorizationObservation() {
  return {
    beforeHardwareCalls: 0,
    authorizationCalls: [],
    finalSubmitCalls: 0,
    finalSubmitReturned: false,
    finalSubmitThrew: null,
    finalSubmitSettled: null,
    finalSubmitError: null,
  };
}

function wrapLiveAuthorization(beforeHardware, observation) {
  return async (request, options) => {
    observation.beforeHardwareCalls += 1;
    const call = {
      finalSubmitCalls: 0,
      finalSubmitReturned: false,
      finalSubmitThrew: null,
      finalSubmitSettled: null,
      finalSubmitError: null,
      returned: false,
      threw: false,
    };
    observation.authorizationCalls.push(call);
    if (typeof options?.finalSubmit !== 'function') {
      try {
        const result = await beforeHardware(request, options);
        call.returned = true;
        return result;
      } catch (error) {
        call.threw = true;
        throw error;
      }
    }
    const originalSubmit = options.finalSubmit;
    const wrappedOptions = {
      ...options,
      finalSubmit: (...args) => {
        observation.finalSubmitCalls += 1;
        call.finalSubmitCalls += 1;
        let returned;
        try {
          returned = originalSubmit(...args);
          observation.finalSubmitReturned = true;
          call.finalSubmitReturned = true;
        } catch (error) {
          const message = errorMessageOf(error);
          observation.finalSubmitThrew = message;
          call.finalSubmitThrew = message;
          throw error;
        }
        const settle = (state, error = undefined) => {
          observation.finalSubmitSettled = state;
          call.finalSubmitSettled = state;
          if (error !== undefined) {
            observation.finalSubmitError = errorMessageOf(error);
            call.finalSubmitError = observation.finalSubmitError;
          }
        };
        if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') {
          settle('pending');
          returned.then(
            () => { settle('fulfilled'); },
            (error) => { settle('rejected', error); },
          );
        } else {
          settle('fulfilled');
        }
        return returned;
      },
    };
    try {
      const result = await beforeHardware(request, wrappedOptions);
      call.returned = true;
      return result;
    } catch (error) {
      call.threw = true;
      throw error;
    }
  };
}

function backendThrownResult({ error, action, request, backend, observation }) {
  let inner = null;
  try {
    inner = isPlainObject(error) && isPlainObject(error.result) ? error.result : null;
  } catch {
    inner = null;
  }
  const innerPhase = executionPhaseOfResult(inner);
  let executionPhase;
  if (innerPhase !== null) {
    executionPhase = innerPhase;
  } else if (inner !== null && (inner.executed === true || inner.submitted === true)) {
    executionPhase = 'committed';
  } else if (inner !== null && Number.isInteger(inner.processesStarted) && inner.processesStarted > 0) {
    executionPhase = 'open-only';
  } else if (observation.finalSubmitCalls > 0) {
    // 只有回调调用次数、没有后端阶段证据时不能断言已提交，也不能凭空补造设备/进程事实。
    executionPhase = 'phase-unknown';
  } else {
    executionPhase = 'pre-submit';
  }

  const innerError = inner !== null && isPlainObject(inner.error) ? inner.error : null;
  const innerErrorCode = cleanErrorCode(innerError?.code);
  const innerErrorReason = cleanReason(innerError?.details?.reason);
  const fingerprint = inner === null ? null : sanitizeFingerprint(inner.fingerprint);
  const cleanup = inner === null ? null : cleanupEvidenceOf(inner.cleanup);
  const deviceId = inner === null ? null : cleanIdentifier(inner.deviceId);
  const probeSerial = inner === null ? null : cleanIdentifier(inner.probeSerial);
  const sessionId = inner === null ? null : cleanIdentifier(inner.sessionId);
  const offset = cleanOffset(inner?.offset)
    ?? cleanOffset(inner?.plan?.offset)
    ?? cleanOffset(request.offset);
  const exitCode = inner !== null && Number.isInteger(inner.exitCode) ? inner.exitCode : null;
  const processesStarted = inner !== null && Number.isInteger(inner.processesStarted) && inner.processesStarted >= 0
    ? inner.processesStarted
    : 0;
  const device = inner !== null && FLASH_DEVICE_AXIS_VALUES.includes(inner.device)
    ? inner.device
    : 'unverified';
  const verification = inner !== null && FLASH_VERIFICATION_VALUES.includes(inner.verification)
    ? inner.verification
    : (request.verify === false ? 'skipped' : 'unknown');

  let code;
  let reason;
  let message;
  if (executionPhase === 'pre-submit') {
    code = innerErrorCode ?? 'flash/write-failed';
    reason = innerErrorReason ?? 'backend-threw';
    message = 'Flash 后端在提交前抛错，未执行设备操作';
  } else if (executionPhase === 'open-only') {
    code = innerErrorCode ?? 'flash/write-failed';
    reason = innerErrorReason ?? 'backend-threw';
    message = 'Flash 后端在打开后抛错，未提交变更，设备写入未执行';
  } else if (executionPhase === 'committed') {
    code = 'device/outcome-unknown';
    reason = innerErrorReason ?? 'post-submit-exception';
    message = 'Flash 后端在设备提交后抛错，设备可能已执行，结果未知，禁止自动重试';
  } else {
    code = 'device/outcome-unknown';
    reason = innerErrorReason ?? 'post-submit-phase-unknown';
    message = 'Flash 后端提交阶段无法确认，设备可能已执行，结果未知，禁止自动重试';
  }
  const submitted = executionPhase === 'committed' ? true : (executionPhase === 'phase-unknown' ? null : false);
  const executed = executionPhase === 'committed' || executionPhase === 'phase-unknown';
  const outcome = executionPhase === 'committed' || executionPhase === 'phase-unknown'
    ? 'unknown'
    : 'not-executed';
  return {
    ok: false,
    error: {
      code,
      message,
      details: {
        reason,
        submitted,
        backend: backend.id,
        transport: backend.transport,
        action,
        executionPhase,
      },
    },
    backend: backend.id,
    transport: backend.transport,
    action,
    executed,
    submitted,
    processesStarted,
    exitCode,
    verification,
    device,
    outcome,
    executionPhase,
    ...(fingerprint === null ? {} : { fingerprint }),
    ...(cleanup === null ? {} : { cleanup }),
    ...(deviceId === null ? {} : { deviceId }),
    ...(probeSerial === null ? {} : { probeSerial }),
    ...(sessionId === null ? {} : { sessionId }),
    ...(offset === null ? {} : { offset }),
    retry: { auto: false },
  };
}

function cleanupEvidenceOf(cleanup) {
  if (!isPlainObject(cleanup)) return null;
  const evidence = { ok: cleanup.ok === true };
  for (const key of ['adapterClosed', 'targetStateUnknown', 'snapshotRemoved', 'noAdapter']) {
    if (typeof cleanup[key] === 'boolean') evidence[key] = cleanup[key];
  }
  const reason = cleanReason(cleanup.reason);
  if (reason !== null) evidence.reason = reason;
  return evidence;
}

/**
 * @param {{
 *   backends?: object[],
 *   registry?: ReturnType<typeof createFlashBackendRegistry>|null,
 *   records?: ReturnType<typeof createFlashRecordStore>|null,
 *   now?: () => number,
 *   fileSystem?: { stat: Function, readFile: Function }|null,
 *   outputLimitChars?: number,
 * }} [options]
 */
export function createFlashCapability({
  backends = [],
  registry = null,
  records = null,
  now = Date.now,
  fileSystem = null,
  outputLimitChars = FLASH_BACKEND_OUTPUT_LIMIT_CHARS,
} = {}) {
  if (!Number.isInteger(outputLimitChars) || outputLimitChars <= 0) {
    throw new TypeError('createFlashCapability outputLimitChars must be a positive integer');
  }
  const backendRegistry = registry ?? createFlashBackendRegistry(backends);
  if (backendRegistry === null || typeof backendRegistry !== 'object'
    || typeof backendRegistry.resolve !== 'function' || typeof backendRegistry.list !== 'function') {
    throw new TypeError('createFlashCapability 需要有效的 backends 或 registry');
  }
  const recordStore = records ?? createFlashRecordStore();
  if (recordStore === null || typeof recordStore !== 'object'
    || typeof recordStore.list !== 'function' || typeof recordStore.appendBestEffort !== 'function') {
    throw new TypeError('createFlashCapability 需要有效的 records 存储');
  }
  let inFlight = null;

  async function historyAction({ request, scope }) {
    const listed = await recordStore.list({
      projectKey: scope.projectKey,
      sessionId: request.devSessionId,
      stableId: null,
      limit: 50,
    });
    return {
      ok: true,
      action: 'history',
      backend: null,
      transport: null,
      records: listed.records,
      total: listed.total,
      truncated: listed.truncated,
      sessionId: request.devSessionId,
      stableId: null,
      retry: { auto: false },
    };
  }

  async function recordFlashResult({ result, scope, backend, startedAt }) {
    const fingerprint = sanitizeFingerprint(result?.fingerprint);
    if (fingerprint === null) return result;
    const finishedAt = now();
    const finishedIso = new Date(finishedAt).toISOString();
    const flashId = `flash-${randomUUID()}`;
    const firmware = { ...fingerprint, flashId, recordedAt: finishedIso };
    const executionPhase = FLASH_EXECUTION_PHASES.includes(result.executionPhase)
      ? result.executionPhase
      : flashExecutionPhaseOf(result);
    const submitted = typeof result.submitted === 'boolean'
      ? result.submitted
      : (executionPhase === 'committed' ? true : (executionPhase === 'phase-unknown' ? null : false));
    const record = {
      flashId,
      sessionId: cleanIdentifier(result.sessionId),
      deviceKey: {
        projectKey: scope.projectKey,
        deviceId: cleanIdentifier(result.deviceId),
      },
      backend: backend.id,
      transport: backend.transport,
      portAtStart: null,
      firmware,
      offset: cleanOffset(result.offset) ?? cleanOffset(result.plan?.offset),
      executed: result.executed === true,
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      verification: FLASH_VERIFICATION_VALUES.includes(result.verification) ? result.verification : 'unknown',
      deviceAfter: FLASH_DEVICE_AXIS_VALUES.includes(result.device) ? result.device : 'unverified',
      outcome: FLASH_OUTCOME_VALUES.includes(result.outcome) ? result.outcome : 'not-executed',
      executionPhase,
      submitted,
      errorCode: cleanErrorCode(result.error?.code),
      errorReason: cleanReason(result.error?.details?.reason),
      cleanup: cleanupEvidenceOf(result.cleanup),
      retry: { auto: false },
      startedAt: new Date(startedAt).toISOString(),
      finishedAt: finishedIso,
      evidenceRefs: [],
    };
    await recordStore.appendBestEffort(record);
    return { ...result, flashId, fingerprint };
  }

  async function execute(args, exec = {}) {
    const parsed = normalizeFlashBackendRequest(args);
    if (!parsed.ok) {
      return flashBackendNotExecuted('flash/invalid-plan', parsed.message);
    }
    const request = parsed.value;
    const scope = trustedExecutionScope(exec);
    if (scope === null || scope.level !== 'project') {
      return flashBackendNotExecuted(
        'session/scope-required',
        '烧录能力需要项目级可信作用域',
        { reason: 'scope-required', action: request.action },
        { action: request.action },
      );
    }
    if (inFlight !== null) {
      return flashBackendNotExecuted(
        'flash/port-busy',
        `another flash is already in flight (${inFlight}); wait for it to finish before flashing again`,
        undefined,
        { action: request.action },
      );
    }
    const label = `${request.action}${request.backend === null ? '' : `:${request.backend}`}`;
    inFlight = label;
    try {
      if (request.action === 'history') {
        return await historyAction({ request, scope });
      }
      const beforeHardware = exec?.[FLASH_LIVE_AUTH] ?? exec?.beforeHardware ?? null;
      if (typeof beforeHardware !== 'function') {
        return flashBackendNotExecuted(
          'session/scope-required',
          '烧录/探测/擦除/复位缺少 Host 活体授权回调，已拒绝',
          { reason: 'grant-source-unavailable', action: request.action },
          { action: request.action },
        );
      }
      const action = request.dryRun === true && request.action !== 'history' ? 'plan' : request.action;
      const resolved = backendRegistry.resolve({ backend: request.backend, transport: request.transport });
      if (resolved.ok !== true) {
        return flashBackendNotExecuted(
          resolved.error.code,
          resolved.error.message,
          resolved.error.details,
          {
            action,
            ...(request.backend === null ? {} : { backend: request.backend }),
            ...(request.transport === null ? {} : { transport: request.transport }),
          },
        );
      }
      const backend = resolved.backend;
      const supportedActions = Array.isArray(backend.capabilities?.actions)
        ? backend.capabilities.actions
        : [];
      if (!supportedActions.includes(action)) {
        return flashBackendNotExecuted(
          'flash/unsupported',
          `Flash backend ${backend.id} does not support action ${action}`,
          {
            reason: 'action-unsupported',
            action,
            backend: backend.id,
            supportedActions: [...supportedActions],
          },
          { backend: backend.id, transport: backend.transport, action },
        );
      }
      if (request.format !== 'auto') {
        const supportedFormats = Array.isArray(backend.capabilities?.formats)
          ? backend.capabilities.formats
          : [];
        if (!supportedFormats.includes(request.format)) {
          return flashBackendNotExecuted(
            'flash/unsupported',
            `Flash backend ${backend.id} does not support format ${request.format}`,
            {
              reason: 'format-unsupported',
              action,
              backend: backend.id,
              format: request.format,
              supportedFormats: [...supportedFormats],
            },
            { backend: backend.id, transport: backend.transport, action },
          );
        }
      }
      const startedAt = now();
      const authObservation = createAuthorizationObservation();
      const observedBeforeHardware = action === 'plan'
        ? beforeHardware
        : wrapLiveAuthorization(beforeHardware, authObservation);
      const context = {
        scope,
        signal: exec?.signal ?? null,
        operationId: typeof exec?.operationId === 'string' && exec.operationId !== '' ? exec.operationId : null,
        cancelRequested: typeof exec?.cancelRequested === 'function' ? exec.cancelRequested : null,
        beforeHardware: observedBeforeHardware,
        fileSystem,
        output: typeof exec?.output === 'function' ? exec.output : null,
      };
      let rawResult;
      try {
        rawResult = await backend.execute(
          {
            ...request,
            action,
            backend: request.backend ?? backend.id,
            transport: request.transport ?? backend.transport,
          },
          context,
        );
      } catch (error) {
        rawResult = backendThrownResult({
          error,
          action,
          request,
          backend,
          observation: authObservation,
        });
      }
      let result = normalizeFlashBackendResult(rawResult, {
        backend: backend.id,
        transport: backend.transport,
        action,
      });
      result = boundFlashBackendOutput(result, outputLimitChars);
      if (action === 'flash') {
        result = await recordFlashResult({ result, scope, backend, startedAt });
      }
      return result;
    } finally {
      inFlight = null;
    }
  }

  return Object.freeze({
    execute,
    capabilities: () => backendRegistry.list(),
    resolve: (selector = {}) => backendRegistry.resolve(selector),
    backendIds: () => backendRegistry.list().map((backend) => backend.id),
    records: () => recordStore,
  });
}
