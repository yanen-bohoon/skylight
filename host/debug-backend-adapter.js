/**
 * 调试后端适配器契约（L1，围绕既有 DebugSession 适配器接口）。
 *
 * 只包装当前真实 OpenOCD 适配器；方法集合从 `debug-openocd-adapter.js` 单一导出，
 * 能力的 profile/transport/targetChip 按实际构造参数（esp32-jtag 或 swd/stm32f4x）
 * 参数化，不把 ESP32 固定写进通用能力表。不预造其它调试后端，也不允许任意命令串。
 */

import { failure } from './operation-result.js';
import {
  DEBUG_OPENOCD_CAPABILITY_MATRIX,
  DEBUG_OPENOCD_METHODS,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  DEBUG_OPENOCD_STM32U5_TARGET_CONFIG,
  composeOpenOcdBinding,
  createOpenOcdAdapter,
} from './debug-openocd-adapter.js';

export const DEBUG_BACKEND_IDS = Object.freeze(['openocd']);
const DEBUG_BACKEND_OPENOCD = 'openocd';

/**
 * 调试后端声明能力矩阵（L1）：传输/目标 profile/OpenOCD 版本约束都在这里声明，
 * 不把 ESP32-S3 或某一固定版本硬编码进通用适配器分层。
 */
export const DEBUG_BACKEND_CAPABILITIES = Object.freeze({
  openocd: Object.freeze({
    id: DEBUG_BACKEND_OPENOCD,
    transports: Object.freeze(['jtag', 'swd']),
    profiles: Object.freeze([DEBUG_OPENOCD_PROFILE_ESP32_JTAG, DEBUG_OPENOCD_PROFILE_SWD]),
    targetProfiles: Object.freeze(['esp32s3', 'stm32u5a5']),
    targetConfigs: Object.freeze({
      esp32s3: DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_ESP32_JTAG].targets.esp32s3.targetConfig,
      stm32u5a5: DEBUG_OPENOCD_CAPABILITY_MATRIX[DEBUG_OPENOCD_PROFILE_SWD].targets.stm32u5a5.targetConfig,
    }),
    versionMatrix: DEBUG_OPENOCD_CAPABILITY_MATRIX,
  }),
});
export const DEBUG_BACKEND_CONTRACT = DEBUG_BACKEND_CAPABILITIES;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** 校验当前真实适配器契约（request/close 必需，stats 可选），返回错误文本或 null。 */
function debugBackendAdapterProblem(adapter) {
  if (!isPlainObject(adapter)) return 'debug backend adapter must be an object';
  if (typeof adapter.request !== 'function') return 'debug backend adapter.request must be a function';
  if (typeof adapter.close !== 'function') return 'debug backend adapter.close must be a function';
  if (adapter.stats !== undefined && typeof adapter.stats !== 'function') {
    return 'debug backend adapter.stats must be a function when present';
  }
  return null;
}

function adapterInvalidError(message) {
  const error = new TypeError(message);
  error.code = 'device/unsupported';
  error.reason = 'adapter-invalid';
  error.details = { reason: 'adapter-invalid' };
  return error;
}

function delegateOptional(target, adapter, name) {
  if (typeof adapter[name] === 'function') target[name] = (...args) => adapter[name](...args);
}

/**
 * 给真实适配器附上稳定 id 与参数化能力元数据。默认保持底层适配器的既有错误语义；
 * `enforceCapabilities: true` 时在到达底层前按能力方法集合拒绝能力外方法。
 */
export function createDebugBackendAdapter({
  id = DEBUG_BACKEND_OPENOCD,
  adapter,
  capabilities = null,
  enforceCapabilities = false,
  targetProfile = undefined,
  targetProfileRef = undefined,
  probe = undefined,
  probeProfile = undefined,
} = {}) {
  const backendProblem = DEBUG_BACKEND_IDS.includes(id)
    ? null
    : {
      code: 'device/unsupported',
      reason: 'backend-unavailable',
      message: `unsupported debug backend ${String(id)}`,
    };
  if (backendProblem !== null) {
    const error = adapterInvalidError(backendProblem.message);
    error.code = backendProblem.code;
    error.reason = backendProblem.reason;
    error.details = { reason: backendProblem.reason, backend: id ?? null, supported: [...DEBUG_BACKEND_IDS] };
    throw error;
  }
  const problem = debugBackendAdapterProblem(adapter);
  if (problem !== null) throw adapterInvalidError(problem);
  let boundCapabilities = {};
  if (targetProfile !== undefined || targetProfileRef !== undefined || probe !== undefined || probeProfile !== undefined) {
    const binding = id === DEBUG_BACKEND_OPENOCD
      ? composeOpenOcdBinding({ targetProfile, targetProfileRef, probe, probeProfile })
      : null;
    if (binding !== null) {
      boundCapabilities = {
        profile: binding.profile,
        transport: binding.transport,
        targetChip: binding.targetChip,
        targetName: binding.targetName,
        ...(binding.targetConfig === null ? {} : { targetConfig: binding.targetConfig }),
        ...(binding.boardConfig === null ? {} : { boardConfig: binding.boardConfig }),
        ...(binding.targetProfileRef === null ? {} : { targetProfileRef: binding.targetProfileRef }),
        ...(binding.probeProfileRef === null ? {} : { probeProfileRef: binding.probeProfileRef }),
        supportedToolVersions: [...binding.versionPolicy.allowedVersions],
        toolVersionPolicy: Object.freeze({
          ...binding.versionPolicy,
          allowedVersions: Object.freeze([...binding.versionPolicy.allowedVersions]),
        }),
      };
    }
  }
  const resolvedCapabilities = {
    ...boundCapabilities,
    ...(isPlainObject(capabilities) ? capabilities : {}),
  };
  const methods = Array.isArray(resolvedCapabilities.methods)
    ? Object.freeze([...resolvedCapabilities.methods])
    : DEBUG_OPENOCD_METHODS;
  const facade = {
    id,
    capabilities: Object.freeze({
      id,
      ...resolvedCapabilities,
      methods,
      closeOnce: resolvedCapabilities.closeOnce ?? true,
      singleInFlight: resolvedCapabilities.singleInFlight ?? true,
    }),
    request(input = {}) {
      if (enforceCapabilities === true) {
        const method = isPlainObject(input) ? textOf(input.method) : null;
        if (method === null || !methods.includes(method)) {
          return Promise.resolve(failure(
            'device/unsupported',
            `debug backend ${id} does not support method ${String(isPlainObject(input) ? input.method : null)}`,
            {
              details: {
                reason: 'backend-unsupported-capability',
                backend: id,
                method: isPlainObject(input) ? (input.method ?? null) : null,
                supported: [...methods],
              },
            },
          ));
        }
      }
      return adapter.request(input);
    },
    close: () => adapter.close(),
  };
  for (const name of ['stats', 'submit', 'output', 'diagnostics', 'ownsPid']) {
    delegateOptional(facade, adapter, name);
  }
  return Object.freeze(facade);
}

/**
 * 现有 OpenOCD 适配器迁入契约的构造入口。
 *
 * 优先按 Probe + TargetProfile 动态组装（binding 决定 profile/transport/targetChip/
 * targetConfig/版本能力矩阵）；未给出时保持旧版显式 profile 参数行为。能力元数据
 * 与真实适配器使用同一份 binding，不在表现层再写一套全局默认。
 */
export function createOpenOcdDebugBackendAdapter(options = {}) {
  const binding = composeOpenOcdBinding(options);
  const adapter = createOpenOcdAdapter(options);
  const capabilities = {
    profile: binding.profile,
    transport: binding.transport,
    targetChip: binding.targetChip,
    targetName: binding.targetName,
    ...(binding.targetConfig === null ? {} : { targetConfig: binding.targetConfig }),
    ...(binding.boardConfig === null ? {} : { boardConfig: binding.boardConfig }),
    ...(binding.interfaceConfig === null ? {} : { interfaceConfig: binding.interfaceConfig }),
    ...(binding.targetProfileRef === null ? {} : { targetProfileRef: binding.targetProfileRef }),
    ...(binding.probeProfileRef === null ? {} : { probeProfileRef: binding.probeProfileRef }),
    supportedToolVersions: [...binding.versionPolicy.allowedVersions],
    versionMatrix: DEBUG_OPENOCD_CAPABILITY_MATRIX,
    toolVersionPolicy: Object.freeze({
      ...binding.versionPolicy,
      allowedVersions: Object.freeze([...binding.versionPolicy.allowedVersions]),
    }),
    methods: DEBUG_OPENOCD_METHODS,
  };
  return createDebugBackendAdapter({
    id: DEBUG_BACKEND_OPENOCD,
    adapter,
    capabilities,
    enforceCapabilities: true,
  });
}
