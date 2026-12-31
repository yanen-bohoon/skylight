/**
 * 多后端 Flash 能力契约（L1，只放常量、校验与纯函数，不创建进程/适配器）。
 *
 * 与既有 `flash-parameters.js`（serial_flash 工具的字段契约）分开：
 * - 这里描述“独立 Flash 能力”的后端无关请求、能力描述、结果与注册表；
 * - 既有 `serial_flash` 继续使用 `flash-parameters.js`，本契约不改写它的行为；
 * - 后端只声明可做哪些动作/格式与传输（serial / swd），具体硬件边界由后端实现；
 * - 权限（Host 活体回调）、记录（FlashRecordStore 白名单）与有界输出语义在
 *   `flash-capability.js` / 各后端复用既有实现。
 *
 * @typedef {'esptool'|'openocd'|'openocd-jtag'|string} FlashBackendId
 * @typedef {'serial'|'swd'|'jtag'} FlashTransport
 * @typedef {'probe'|'plan'|'flash'|'erase'|'reset'} FlashBackendAction
 * @typedef {'probe'|'plan'|'flash'|'erase'|'reset'|'history'} FlashCapabilityAction
 * @typedef {'auto'|'bin'|'elf'} FlashFormat
 * @typedef {'run'|'halt'|'init'} FlashResetType
 * @typedef {'passed'|'failed'|'skipped'|'unknown'} FlashVerification
 * @typedef {'succeeded'|'failed'|'unknown'|'not-executed'} FlashOutcome
 * @typedef {'pre-submit'|'open-only'|'committed'|'phase-unknown'} FlashExecutionPhase
 *
 * @typedef {object} FlashBackendRequest
 * @property {FlashCapabilityAction} action
 * @property {string|null} backend
 * @property {FlashTransport|null} transport
 * @property {string|null} firmwarePath
 * @property {string|null} offset
 * @property {number|null} size
 * @property {FlashFormat} format
 * @property {boolean} dryRun
 * @property {string|null} sha256
 * @property {string|null} expectedSha256
 * @property {string|null} sourceElfSha256
 * @property {string|null} expectedChip
 * @property {boolean} verify
 * @property {number} timeoutMs
 * @property {string|null} devSessionId
 * @property {string|null} probeSerial
 * @property {string|null} expectedSerial
 * @property {FlashResetType} resetType
 *
 * @typedef {object} FlashBackendCapabilities
 * @property {FlashBackendId} id
 * @property {FlashTransport} transport
 * @property {readonly FlashBackendAction[]} actions
 * @property {readonly ('bin'|'elf')[]} formats
 * @property {string} targetBinding
 * @property {boolean} requiresOffsetForBin
 * @property {boolean} eraseNeedsRange
 *
 * @typedef {object} FlashBackendDescriptor
 * @property {FlashBackendId} id
 * @property {FlashTransport} transport
 * @property {FlashBackendCapabilities} capabilities
 * @property {(request: FlashBackendRequest, context: object) => Promise<object>} execute
 */

import { failure } from './operation-result.js';
import { FLASH_ACTION_VALUES, FLASH_FORMAT_VALUES } from './flash-parameters.js';
import {
  formatOffsetHex,
  isSupportedEsp32Chip,
  normalizeChipName,
  normalizeExplicitLayout,
  normalizeSourceElf,
  parseOffsetValue,
  parseSizeValue,
} from './firmware-image.js';
import { createBoundedText } from './flash-tool.js';

export const FLASH_BACKEND_IDS = Object.freeze(['esptool', 'openocd', 'openocd-jtag']);
export const FLASH_TRANSPORT_IDS = Object.freeze(['serial', 'swd', 'jtag']);
export const FLASH_BACKEND_ACTIONS = Object.freeze(['probe', 'plan', 'flash', 'erase', 'reset']);
export const FLASH_CAPABILITY_ACTIONS = Object.freeze([...FLASH_ACTION_VALUES]);
export const FLASH_MUTATING_ACTIONS = Object.freeze(['probe', 'flash', 'erase', 'reset']);
export const FLASH_BACKEND_FORMATS = Object.freeze(['bin', 'elf']);
export const FLASH_BACKEND_RESET_TYPES = Object.freeze(['run', 'halt', 'init']);
export const FLASH_VERIFICATION_VALUES = Object.freeze(['passed', 'failed', 'skipped', 'unknown']);
export const FLASH_DEVICE_AXIS_VALUES = Object.freeze(['online', 'migrated', 'reconnecting', 'offline', 'ambiguous', 'unverified']);
export const FLASH_OUTCOME_VALUES = Object.freeze(['succeeded', 'failed', 'unknown', 'not-executed']);
/** 执行阶段分类：提交前 / 仅打开（无变更提交）/ 变更已提交 / 阶段不明（无法确认是否提交）。 */
export const FLASH_EXECUTION_PHASES = Object.freeze(['pre-submit', 'open-only', 'committed', 'phase-unknown']);
/** 与既有 flash-tool 的 8 KiB 输出尾巴同口径；后端/能力层统一在此边界。 */
export const FLASH_BACKEND_OUTPUT_LIMIT_CHARS = 8 * 1024;
import { resolveStm32U5AccessPolicyAliases } from './target-profile-registry.js';

export const FLASH_BACKEND_DEFAULTS = Object.freeze({
  verify: true,
  timeoutMs: 60000,
  format: 'auto',
  resetType: 'run',
});

export const FLASH_BACKEND_REQUEST_FIELDS = Object.freeze([
  'action',
  'backend',
  'transport',
  'firmwarePath',
  'offset',
  'size',
  'format',
  'dryRun',
  'sha256',
  'expectedSha256',
  'sourceElfSha256',
  'expectedChip',
  'verify',
  'timeoutMs',
  'devSessionId',
  'probeSerial',
  'expectedSerial',
  'resetType',
  'layout',
  'sourceElf',
  'accessPolicy',
  'securityPolicy',
]);

const REQUEST_FIELD_SET = new Set(FLASH_BACKEND_REQUEST_FIELDS);
const FORBIDDEN_REQUEST_FIELDS = new Set([
  'scope', 'projectKey', 'project', 'agent', 'grantRef', 'cleanupGrantRef', 'sessionId', 'stableId',
]);
const BACKEND_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

const freezeCapabilities = (value) => Object.freeze({
  ...value,
  actions: Object.freeze([...value.actions]),
  formats: Object.freeze([...value.formats]),
});

/** 内置后端的能力声明：后端实现必须与这里的传输/格式边界一致。 */
export const FLASH_BACKEND_CAPABILITIES = Object.freeze({
  esptool: freezeCapabilities({
    id: 'esptool',
    transport: 'serial',
    actions: FLASH_BACKEND_ACTIONS,
    formats: ['bin', 'elf'],
    targetBinding: 'serial-session',
    requiresOffsetForBin: true,
    eraseNeedsRange: false,
  }),
  openocd: freezeCapabilities({
    id: 'openocd',
    transport: 'swd',
    actions: FLASH_BACKEND_ACTIONS,
    formats: ['bin'],
    targetBinding: 'probe-serial+target',
    requiresOffsetForBin: true,
    eraseNeedsRange: true,
  }),
  'openocd-jtag': freezeCapabilities({
    id: 'openocd-jtag',
    transport: 'jtag',
    actions: FLASH_BACKEND_ACTIONS,
    formats: ['bin'],
    targetBinding: 'probe-serial+target',
    requiresOffsetForBin: true,
    eraseNeedsRange: true,
  }),
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = (value) => value !== undefined && value !== null;
const trimmedString = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

function normalizeShaField(value, label) {
  if (typeof value !== 'string') return { ok: false, message: `${label} must be a string` };
  const text = value.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(text)) return { ok: false, message: `${label} must be a 64-character hex SHA-256` };
  return { ok: true, value: text };
}

/**
 * 校验并归一化后端无关的 Flash 请求（幂等：归一化结果可再次传入）。
 *
 * @param {unknown} input
 * @returns {{ok: true, value: FlashBackendRequest} | {ok: false, message: string}}
 */
export function normalizeFlashBackendRequest(input) {
  if (!isPlainObject(input)) return { ok: false, message: 'flash backend request must be an object' };
  const forbidden = Object.keys(input).filter((key) => FORBIDDEN_REQUEST_FIELDS.has(key));
  if (forbidden.length > 0) {
    return { ok: false, message: `request must not carry scope/session fields: ${forbidden.join(', ')}` };
  }
  const unknown = Object.keys(input).filter((key) => !REQUEST_FIELD_SET.has(key));
  if (unknown.length > 0) return { ok: false, message: `unknown request field(s): ${unknown.join(', ')}` };

  if (!FLASH_CAPABILITY_ACTIONS.includes(input.action)) {
    return { ok: false, message: `action must be one of ${FLASH_CAPABILITY_ACTIONS.join(', ')}` };
  }
  const action = input.action;

  let backend = null;
  if (present(input.backend)) {
    if (typeof input.backend !== 'string' || !BACKEND_ID_PATTERN.test(input.backend.trim())) {
      return { ok: false, message: 'backend must be a non-empty backend id' };
    }
    backend = input.backend.trim();
  }
  let transport = null;
  if (present(input.transport)) {
    if (!FLASH_TRANSPORT_IDS.includes(input.transport)) {
      return { ok: false, message: `transport must be one of ${FLASH_TRANSPORT_IDS.join(', ')}` };
    }
    transport = input.transport;
  }
  let firmwarePath = null;
  if (present(input.firmwarePath)) {
    if (typeof input.firmwarePath !== 'string' || input.firmwarePath.trim() === '') {
      return { ok: false, message: 'firmwarePath must be a non-empty string' };
    }
    firmwarePath = input.firmwarePath.trim();
  }
  let offset = null;
  if (present(input.offset)) {
    const parsedOffset = parseOffsetValue(input.offset);
    if (parsedOffset === null) return { ok: false, message: 'offset must be a hex offset such as 0x10000' };
    offset = formatOffsetHex(parsedOffset);
  }
  let size = null;
  if (present(input.size)) {
    const parsedSize = parseSizeValue(input.size);
    if (parsedSize === null || parsedSize <= 0) {
      return { ok: false, message: 'size must be a positive integer or size string' };
    }
    size = parsedSize;
  }

  let format = FLASH_BACKEND_DEFAULTS.format;
  if (present(input.format)) {
    if (!FLASH_FORMAT_VALUES.includes(input.format)) {
      return { ok: false, message: `format must be one of ${FLASH_FORMAT_VALUES.join(', ')}` };
    }
    format = input.format;
  }
  if (present(input.dryRun) && typeof input.dryRun !== 'boolean') {
    return { ok: false, message: 'dryRun must be a boolean' };
  }
  const dryRun = input.dryRun === true;

  let sha256 = null;
  if (present(input.sha256)) {
    const parsed = normalizeShaField(input.sha256, 'sha256');
    if (!parsed.ok) return parsed;
    sha256 = parsed.value;
  }
  let expectedSha256 = null;
  if (present(input.expectedSha256)) {
    const parsed = normalizeShaField(input.expectedSha256, 'expectedSha256');
    if (!parsed.ok) return parsed;
    expectedSha256 = parsed.value;
  }
  if (sha256 !== null && expectedSha256 !== null && sha256 !== expectedSha256) {
    return { ok: false, message: 'sha256 and expectedSha256 must match when both are provided' };
  }
  let sourceElfSha256 = null;
  if (present(input.sourceElfSha256)) {
    const parsed = normalizeShaField(input.sourceElfSha256, 'sourceElfSha256');
    if (!parsed.ok) return parsed;
    sourceElfSha256 = parsed.value;
  }

  let expectedChip = null;
  if (present(input.expectedChip)) {
    if (typeof input.expectedChip !== 'string' || input.expectedChip.trim() === '') {
      return { ok: false, message: 'expectedChip must be a non-empty string' };
    }
    expectedChip = input.expectedChip.trim();
  }
  if (present(input.verify) && typeof input.verify !== 'boolean') {
    return { ok: false, message: 'verify must be a boolean' };
  }
  const verify = input.verify === undefined || input.verify === null
    ? FLASH_BACKEND_DEFAULTS.verify
    : input.verify;
  if (present(input.timeoutMs) && (!Number.isInteger(input.timeoutMs) || input.timeoutMs <= 0)) {
    return { ok: false, message: 'timeoutMs must be a positive integer' };
  }
  const timeoutMs = present(input.timeoutMs) ? input.timeoutMs : FLASH_BACKEND_DEFAULTS.timeoutMs;

  let devSessionId = null;
  if (present(input.devSessionId)) {
    if (typeof input.devSessionId !== 'string' || input.devSessionId.trim() === '') {
      return { ok: false, message: 'devSessionId must be a non-empty string' };
    }
    devSessionId = input.devSessionId.trim();
  }
  const serialField = (value, label) => {
    if (!present(value)) return { ok: true, value: null };
    if (typeof value !== 'string' || value.trim() === '') {
      return { ok: false, message: `${label} must be a non-empty string` };
    }
    return { ok: true, value: value.trim() };
  };
  const accessPolicyField = (() => {
    if (!present(input.accessPolicy)) return { ok: true, value: null };
    if (!isPlainObject(input.accessPolicy)) return { ok: false, message: 'accessPolicy must be an object' };
    return { ok: true, value: input.accessPolicy };
  })();
  if (!accessPolicyField.ok) return accessPolicyField;
  const securityPolicyField = (() => {
    if (!present(input.securityPolicy)) return { ok: true, value: null };
    if (!isPlainObject(input.securityPolicy)) return { ok: false, message: 'securityPolicy must be an object' };
    return { ok: true, value: input.securityPolicy };
  })();
  if (!securityPolicyField.ok) return securityPolicyField;
  const policyAliases = resolveStm32U5AccessPolicyAliases({
    accessPolicy: accessPolicyField.value,
    securityPolicy: securityPolicyField.value,
  });
  if (!policyAliases.ok) {
    return { ok: false, message: policyAliases.error?.message ?? 'accessPolicy/securityPolicy conflict' };
  }
  const probeSerialField = serialField(input.probeSerial, 'probeSerial');
  if (!probeSerialField.ok) return probeSerialField;
  const expectedSerialField = serialField(input.expectedSerial, 'expectedSerial');
  if (!expectedSerialField.ok) return expectedSerialField;
  if (probeSerialField.value !== null && expectedSerialField.value !== null
    && probeSerialField.value.toLowerCase() !== expectedSerialField.value.toLowerCase()) {
    return { ok: false, message: 'probeSerial and expectedSerial must match when both are provided' };
  }
  const serial = probeSerialField.value ?? expectedSerialField.value;
  let resetType = FLASH_BACKEND_DEFAULTS.resetType;
  if (present(input.resetType)) {
    if (!FLASH_BACKEND_RESET_TYPES.includes(input.resetType)) {
      return { ok: false, message: `resetType must be one of ${FLASH_BACKEND_RESET_TYPES.join(', ')}` };
    }
    resetType = input.resetType;
  }
  let layout = null;
  if (present(input.layout)) {
    const parsedLayout = normalizeExplicitLayout(input.layout);
    if (!parsedLayout.ok) return parsedLayout;
    layout = parsedLayout.value;
  }
  let sourceElf = null;
  if (present(input.sourceElf)) {
    const parsedSourceElf = normalizeSourceElf(input.sourceElf);
    if (!parsedSourceElf.ok) return parsedSourceElf;
    sourceElf = parsedSourceElf.value;
  }
  if (format === 'elf' && sourceElf !== null) {
    return {
      ok: false,
      message: 'sourceElf is only valid for BIN firmware; ELF firmware already provides source ELF provenance',
    };
  }

  const effectiveAction = dryRun && action !== 'history' ? 'plan' : action;
  if (effectiveAction === 'plan' || effectiveAction === 'flash') {
    if (firmwarePath === null) return { ok: false, message: 'plan and flash require firmwarePath' };
    if (format === 'elf' && offset !== null) {
      return {
        ok: false,
        message: 'offset must not be provided for ELF firmware; ELF writes only to the confirmed app partition',
      };
    }
    if (format !== 'elf' && offset === null) {
      return { ok: false, message: 'plan and flash require an explicit offset' };
    }
  }

  return {
    ok: true,
    value: {
      action,
      backend,
      transport,
      firmwarePath,
      offset,
      size,
      format,
      dryRun,
      sha256,
      expectedSha256,
      sourceElfSha256,
      expectedChip,
      verify,
      timeoutMs,
      devSessionId,
      probeSerial: serial,
      expectedSerial: serial,
      resetType,
      ...(layout === null ? {} : { layout }),
      ...(sourceElf === null ? {} : { sourceElf }),
      ...(accessPolicyField.value === null ? {} : { accessPolicy: accessPolicyField.value }),
      ...(securityPolicyField.value === null ? {} : { securityPolicy: securityPolicyField.value }),
    },
  };
}

/** 后端描述校验：返回 null 表示合法，否则返回可读错误。 */
export function flashBackendProblem(backend) {
  if (!isPlainObject(backend)) return 'flash backend must be an object';
  if (typeof backend.id !== 'string' || !BACKEND_ID_PATTERN.test(backend.id)) {
    return 'flash backend.id must match /^[a-z][a-z0-9-]*$/';
  }
  if (!FLASH_TRANSPORT_IDS.includes(backend.transport)) {
    return `flash backend.transport must be one of ${FLASH_TRANSPORT_IDS.join(', ')}`;
  }
  if (typeof backend.execute !== 'function') return 'flash backend.execute must be a function';
  const caps = backend.capabilities;
  if (!isPlainObject(caps)) return 'flash backend.capabilities must be an object';
  if (!Array.isArray(caps.actions) || caps.actions.length === 0) {
    return 'flash backend.capabilities.actions must be a non-empty array';
  }
  if (new Set(caps.actions).size !== caps.actions.length) {
    return 'flash backend.capabilities.actions must not contain duplicates';
  }
  const badAction = caps.actions.find((action) => !FLASH_BACKEND_ACTIONS.includes(action));
  if (badAction !== undefined) {
    return `flash backend.capabilities.actions contains unsupported action ${String(badAction)}`;
  }
  if (!Array.isArray(caps.formats) || caps.formats.length === 0) {
    return 'flash backend.capabilities.formats must be a non-empty array';
  }
  if (new Set(caps.formats).size !== caps.formats.length) {
    return 'flash backend.capabilities.formats must not contain duplicates';
  }
  const badFormat = caps.formats.find((format) => !FLASH_BACKEND_FORMATS.includes(format));
  if (badFormat !== undefined) {
    return `flash backend.capabilities.formats contains unsupported format ${String(badFormat)}`;
  }
  if (caps.id !== undefined && caps.id !== backend.id) {
    return 'flash backend.capabilities.id must match backend.id';
  }
  if (caps.transport !== undefined && caps.transport !== backend.transport) {
    return 'flash backend.capabilities.transport must match backend.transport';
  }
  const expected = FLASH_BACKEND_CAPABILITIES[backend.id];
  if (expected !== undefined && expected.transport !== backend.transport) {
    return `flash backend ${backend.id} must use transport ${expected.transport}`;
  }
  return null;
}

export function assertFlashBackend(backend) {
  const problem = flashBackendProblem(backend);
  if (problem !== null) throw new TypeError(problem);
  return backend;
}

/**
 * 多后端注册表：按显式 backend 或 transport 选择唯一后端；不静默猜。
 *
 * @param {FlashBackendDescriptor[]} [initialBackends]
 */
export function createFlashBackendRegistry(initialBackends = []) {
  if (!Array.isArray(initialBackends)) throw new TypeError('initialBackends must be an array');
  const backends = new Map();

  function register(backend) {
    assertFlashBackend(backend);
    if (backends.has(backend.id)) throw new TypeError(`flash backend already registered: ${backend.id}`);
    backends.set(backend.id, backend);
    return backend;
  }

  for (const backend of initialBackends) register(backend);

  function list() {
    return [...backends.values()].map((backend) => {
      const staticCaps = FLASH_BACKEND_CAPABILITIES[backend.id] ?? {};
      return Object.freeze({
        id: backend.id,
        transport: backend.transport,
        capabilities: Object.freeze({
          ...staticCaps,
          id: backend.id,
          transport: backend.transport,
          actions: Object.freeze([...backend.capabilities.actions]),
          formats: Object.freeze([...backend.capabilities.formats]),
        }),
      });
    });
  }

  function resolve({ backend = null, transport = null } = {}) {
    if (present(backend)) {
      if (typeof backend !== 'string' || backend.trim() === '') {
        return failure('flash/invalid-plan', 'backend must be a non-empty string');
      }
      const id = backend.trim();
      const found = backends.get(id);
      if (found === undefined) {
        return failure('flash/unsupported', `Flash backend ${id} is not registered`, {
          details: { reason: 'backend-unavailable', backend: id },
        });
      }
      if (present(transport) && found.transport !== transport) {
        return failure('flash/invalid-plan', `Flash backend ${found.id} uses transport ${found.transport}, not ${transport}`, {
          details: { reason: 'backend-transport-mismatch', backend: found.id, transport },
        });
      }
      return { ok: true, backend: found };
    }
    if (present(transport)) {
      if (!FLASH_TRANSPORT_IDS.includes(transport)) {
        return failure('session/validation-failed', `transport must be one of ${FLASH_TRANSPORT_IDS.join(', ')}`);
      }
      const matches = [...backends.values()].filter((backendEntry) => backendEntry.transport === transport);
      if (matches.length === 0) {
        return failure('flash/unsupported', `No flash backend is registered for transport ${transport}`, {
          details: { reason: 'backend-unavailable', transport },
        });
      }
      if (matches.length > 1) {
        return failure('flash/unsupported', `Multiple flash backends are registered for transport ${transport}`, {
          details: { reason: 'backend-ambiguous', transport, backends: matches.map((entry) => entry.id) },
        });
      }
      return { ok: true, backend: matches[0] };
    }
    if (backends.size === 0) {
      return failure('flash/unsupported', 'No flash backend is registered', {
        details: { reason: 'backend-unavailable' },
      });
    }
    if (backends.size > 1) {
      return failure('flash/unsupported', 'Multiple flash backends are registered; specify backend or transport', {
        details: { reason: 'backend-ambiguous', backends: [...backends.keys()] },
      });
    }
    return { ok: true, backend: [...backends.values()][0] };
  }

  return Object.freeze({
    register,
    get: (id) => (typeof id === 'string' ? backends.get(id) ?? null : null),
    has: (id) => typeof id === 'string' && backends.has(id),
    list,
    resolve,
  });
}

/**
 * 四轴结论（与既有 flash-tool 的 overallOutcomeOf 同口径）：
 * 成功需 executed && exitCode === 0 && verification !== failed && 设备轴已确认。
 */
export function flashBackendOutcomeOf({ executed, exitCode, verification, device } = {}) {
  if (executed !== true) return 'not-executed';
  if (device !== 'online' && device !== 'migrated') return 'unknown';
  if (verification === 'failed') return 'failed';
  if (typeof exitCode !== 'number') return 'unknown';
  if (exitCode !== 0) return 'failed';
  // 请求校验时没有“本次调用可核验”的通过证据（unknown），不能判成已确认成功。
  if (verification === 'unknown') return 'unknown';
  return 'succeeded';
}

/** 由结果事实推导执行阶段；缺省或无效值才推导，显式分类以结果为准。 */
export function flashExecutionPhaseOf(result = {}) {
  if (isPlainObject(result) && FLASH_EXECUTION_PHASES.includes(result.executionPhase)) {
    return result.executionPhase;
  }
  const executed = isPlainObject(result) ? result.executed === true : false;
  const submitted = isPlainObject(result) ? result.submitted === true : false;
  if (executed || submitted) return 'committed';
  const processesStarted = isPlainObject(result) && Number.isInteger(result.processesStarted)
    ? result.processesStarted
    : 0;
  if (processesStarted > 0) return 'open-only';
  return 'pre-submit';
}

/** 统一的“未执行”失败信封：retry.auto 永远 false。 */
export function flashBackendNotExecuted(code, message, details = undefined, extra = {}) {
  return {
    ...failure(code, message, details === undefined ? {} : { details }),
    executed: false,
    submitted: false,
    exitCode: null,
    verification: 'skipped',
    processesStarted: 0,
    outcome: 'not-executed',
    executionPhase: 'pre-submit',
    retry: { auto: false },
    ...extra,
  };
}

/** 兜底归一化任意后端的返回：补 backend/transport/action、四轴字段、阶段分类与 retry.auto:false。 */
export function normalizeFlashBackendResult(result, { backend = null, transport = null, action = null } = {}) {
  if (!isPlainObject(result)) {
    return flashBackendNotExecuted('flash/outcome-unknown', 'flash backend returned an invalid result', {
      reason: 'invalid-backend-result',
    });
  }
  const explicitPhase = FLASH_EXECUTION_PHASES.includes(result.executionPhase)
    ? result.executionPhase
    : (FLASH_EXECUTION_PHASES.includes(result.error?.details?.executionPhase)
      ? result.error.details.executionPhase
      : null);
  const processesStarted = Number.isInteger(result.processesStarted) && result.processesStarted >= 0
    ? result.processesStarted
    : 0;
  let executed = result.executed === true;
  const executionPhase = explicitPhase ?? flashExecutionPhaseOf({
    executed,
    submitted: result.submitted,
    processesStarted,
  });
  // 已提交/阶段不明的操作可能已改变设备：保守保留 executed:true，绝不能归一化为未执行。
  if (executionPhase === 'committed' || executionPhase === 'phase-unknown') executed = true;
  const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
  const verification = FLASH_VERIFICATION_VALUES.includes(result.verification)
    ? result.verification
    : (executed ? 'unknown' : 'skipped');
  const device = FLASH_DEVICE_AXIS_VALUES.includes(result.device) ? result.device : 'unverified';
  const computedOutcome = flashBackendOutcomeOf({ executed, exitCode, verification, device });
  let outcome = FLASH_OUTCOME_VALUES.includes(result.outcome) ? result.outcome : computedOutcome;
  if (executionPhase === 'phase-unknown') {
    outcome = 'unknown';
  } else {
    if (outcome === 'not-executed' && executed) outcome = computedOutcome === 'not-executed' ? 'unknown' : computedOutcome;
    // 不允许后端口径把 unknown/cleanup 失败伪装成已确认成功。
    if (outcome === 'succeeded' && computedOutcome !== 'succeeded') outcome = computedOutcome;
    if (outcome === 'succeeded' && isPlainObject(result.cleanup) && result.cleanup.ok === false) outcome = 'unknown';
  }
  const normalized = {
    ...result,
    ...(backend === null ? {} : { backend }),
    ...(transport === null ? {} : { transport }),
    ...(action === null
      ? {}
      : { action: typeof result.action === 'string' && result.action !== '' ? result.action : action }),
    executed,
    submitted: executionPhase === 'committed' ? true : (executionPhase === 'phase-unknown' ? null : false),
    exitCode,
    verification,
    device,
    processesStarted,
    outcome,
    executionPhase,
    retry: { auto: false },
  };
  return normalized;
}

/**
 * 复用既有 createBoundedText 的尾巴语义：stdout/stderr 各保留最后 limit 个字符，
 * 省略总数累加（含上游已截断的省略计数）。没有任何输出字段时原样返回。
 */
export function boundFlashBackendOutput(result, limit = FLASH_BACKEND_OUTPUT_LIMIT_CHARS) {
  if (!isPlainObject(result)) return result;
  const cap = Number.isInteger(limit) && limit > 0 ? limit : FLASH_BACKEND_OUTPUT_LIMIT_CHARS;
  const priorOmitted = Number.isInteger(result.outputOmittedChars) && result.outputOmittedChars > 0
    ? result.outputOmittedChars
    : 0;
  const hasOutput = typeof result.stdout === 'string'
    || typeof result.stderr === 'string'
    || result.outputTruncated === true
    || priorOmitted > 0;
  if (!hasOutput) return result;
  const stdout = createBoundedText(cap);
  const stderr = createBoundedText(cap);
  if (typeof result.stdout === 'string') stdout.push(result.stdout);
  if (typeof result.stderr === 'string') stderr.push(result.stderr);
  const omitted = priorOmitted + stdout.omitted() + stderr.omitted();
  const next = {
    ...result,
    stdout: stdout.text(),
    stderr: stderr.text(),
    outputTruncated: result.outputTruncated === true || omitted > 0,
  };
  if (omitted > 0) next.outputOmittedChars = omitted;
  else delete next.outputOmittedChars;
  return next;
}

/** 校验芯片名是否属于当前支持的 ESP32 系列或已注册 SWD 目标 profile（后端与测试共用）。 */
export function isFlashChipSupported(chip) {
  if (chip === null || chip === undefined) return true;
  if (isSupportedEsp32Chip(chip)) return true;
  const normalized = typeof chip === 'string' ? chip.trim().toLowerCase().replace(/[\s_-]+/g, '') : '';
  return normalized === 'stm32u5a5';
}

/** 归一化芯片比较键（与固件校验/记录口径一致）。 */
export function flashChipKey(chip) {
  return chip === null || chip === undefined ? null : normalizeChipName(chip);
}
