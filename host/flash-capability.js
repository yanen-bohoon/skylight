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
  FLASH_EXECUTION_PHASES,
  boundFlashBackendOutput,
  createFlashBackendRegistry,
  flashBackendNotExecuted,
  flashExecutionPhaseOf,
  normalizeFlashBackendRequest,
  normalizeFlashBackendResult,
} from './flash-backend-contract.js';
import { createFlashRecordStore } from './flash-records.js';

const errorMessageOf = (error) => (error instanceof Error ? error.message : String(error));

function wrapLiveAuthorization(beforeHardware, observation) {
  return async (request, options) => {
    if (typeof options?.finalSubmit !== 'function') return beforeHardware(request, options);
    const originalSubmit = options.finalSubmit;
    const wrappedOptions = {
      ...options,
      finalSubmit: (...args) => {
        observation.finalSubmitCalls += 1;
        let returned;
        try {
          returned = originalSubmit(...args);
          observation.finalSubmitReturned = true;
        } catch (error) {
          observation.finalSubmitThrew = errorMessageOf(error);
          throw error;
        }
        if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') {
          observation.finalSubmitSettled = 'pending';
          returned.then(
            () => { observation.finalSubmitSettled = 'fulfilled'; },
            (error) => {
              observation.finalSubmitSettled = 'rejected';
              observation.finalSubmitError = errorMessageOf(error);
            },
          );
        } else {
          observation.finalSubmitSettled = 'fulfilled';
        }
        return returned;
      },
    };
    return beforeHardware(request, wrappedOptions);
  };
}

function backendThrownResult({ error, action, request, backend, observation }) {
  const message = errorMessageOf(error);
  if (observation.finalSubmitCalls <= 0) {
    return flashBackendNotExecuted(
      'flash/write-failed',
      message,
      { reason: 'backend-threw', action, backend: backend.id, transport: backend.transport },
    );
  }
  const phaseUnknown = observation.finalSubmitThrew !== null || observation.finalSubmitSettled === 'rejected';
  const executionPhase = phaseUnknown ? 'phase-unknown' : 'committed';
  const cause = phaseUnknown
    ? (observation.finalSubmitThrew ?? observation.finalSubmitError ?? message)
    : message;
  const verification = request.verify === false ? 'skipped' : 'unknown';
  return {
    ok: false,
    error: {
      code: 'device/outcome-unknown',
      message: phaseUnknown
        ? `Flash 后端提交阶段无法确认，设备可能已执行，结果未知，禁止自动重试：${message}`
        : `Flash 后端在设备提交后抛错，设备可能已执行，结果未知，禁止自动重试：${message}`,
      details: {
        reason: phaseUnknown ? 'post-submit-phase-unknown' : 'post-submit-exception',
        submitted: phaseUnknown ? null : true,
        cause,
        backend: backend.id,
        transport: backend.transport,
        action,
        executionPhase,
      },
    },
    backend: backend.id,
    transport: backend.transport,
    action,
    executed: true,
    submitted: phaseUnknown ? null : true,
    processesStarted: 1,
    exitCode: null,
    verification,
    device: 'online',
    outcome: 'unknown',
    executionPhase,
    retry: { auto: false },
  };
}

function cleanupEvidenceOf(cleanup) {
  if (cleanup === null || typeof cleanup !== 'object') return null;
  const evidence = { ok: cleanup.ok === true };
  for (const key of ['adapterClosed', 'targetStateUnknown', 'snapshotRemoved', 'noAdapter']) {
    if (typeof cleanup[key] === 'boolean') evidence[key] = cleanup[key];
  }
  if (typeof cleanup.reason === 'string' && cleanup.reason !== '') evidence.reason = cleanup.reason;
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
    const fingerprint = result?.fingerprint;
    if (fingerprint === null || typeof fingerprint !== 'object'
      || typeof fingerprint.imageSha256 !== 'string') {
      return result;
    }
    const finishedAt = now();
    const finishedIso = new Date(finishedAt).toISOString();
    const flashId = `flash-${randomUUID()}`;
    const firmware = { ...fingerprint, flashId, recordedAt: finishedIso };
    const executionPhase = FLASH_EXECUTION_PHASES.includes(result.executionPhase)
      ? result.executionPhase
      : flashExecutionPhaseOf(result);
    const submitted = result.submitted === true || executionPhase === 'committed'
      ? true
      : (executionPhase === 'phase-unknown' ? null : false);
    const record = {
      flashId,
      sessionId: typeof result.sessionId === 'string' && result.sessionId !== '' ? result.sessionId : null,
      deviceKey: {
        projectKey: scope.projectKey,
        deviceId: typeof result.deviceId === 'string' && result.deviceId !== '' ? result.deviceId : null,
      },
      backend: backend.id,
      transport: backend.transport,
      portAtStart: null,
      firmware,
      offset: typeof result.offset === 'string'
        ? result.offset
        : (typeof result.plan?.offset === 'string' ? result.plan.offset : null),
      executed: result.executed === true,
      exitCode: typeof result.exitCode === 'number' ? result.exitCode : null,
      verification: typeof result.verification === 'string' ? result.verification : 'unknown',
      deviceAfter: typeof result.device === 'string' ? result.device : 'unverified',
      outcome: typeof result.outcome === 'string' ? result.outcome : 'not-executed',
      executionPhase,
      submitted,
      errorCode: typeof result.error?.code === 'string' && result.error.code !== '' ? result.error.code : null,
      errorReason: typeof result.error?.details?.reason === 'string' && result.error.details.reason !== ''
        ? result.error.details.reason
        : null,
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
      const authObservation = {
        finalSubmitCalls: 0,
        finalSubmitReturned: false,
        finalSubmitThrew: null,
        finalSubmitSettled: null,
        finalSubmitError: null,
      };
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
