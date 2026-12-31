/**
 * 调试后端适配器契约（L1，围绕既有 DebugSession 适配器接口）。
 *
 * 既有 `DebugSession` 的适配器契约只有三个入口：
 *   request({ method, params, id, signal, timeoutMs }) -> Promise<{ ok, value?, error? }>
 *   close() -> Promise<void | { ok, ... }>
 *   stats() -> { timers, listeners, processes, ... }（可选）
 *
 * 本模块不重写 DebugSession、锁、取消/超时或错误码，只把当前真实 OpenOCD 适配器
 * 暴露为带稳定 id/能力集合的契约，并对未知方法/未知后端给出结构化拒绝；不预造
 * 其它调试后端，也不允许任意后端命令字符串透传（方法必须是能力集合里的稳定操作）。
 */

import { failure } from './operation-result.js';
import { createOpenOcdAdapter } from './debug-openocd-adapter.js';

export const DEBUG_BACKEND_IDS = Object.freeze(['openocd']);
export const DEBUG_BACKEND_OPENOCD = 'openocd';

/** 现有 OpenOCD 适配器已实现的稳定请求方法（与 debug-openocd-adapter METHODS 同源）。 */
export const DEBUG_BACKEND_METHODS = Object.freeze([
  'open',
  'state',
  'capture',
  'live-read',
  'halt',
  'resume',
  'step',
  'reset',
  'breakpoint-set',
  'breakpoint-remove',
  'watchpoint-set',
  'watchpoint-remove',
  'flash-program',
  'flash-erase',
]);

export const DEBUG_BACKEND_CAPABILITIES = Object.freeze({
  openocd: Object.freeze({
    id: DEBUG_BACKEND_OPENOCD,
    protocol: 'esp-usb-jtag',
    transport: 'usb-serial',
    profileRef: 'esp32s3',
    methods: DEBUG_BACKEND_METHODS,
    stableMethods: DEBUG_BACKEND_METHODS,
    closeOnce: true,
    singleInFlight: true,
  }),
});

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const textOf = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

export function debugBackendCapabilityProblem(backendId, { method = null } = {}) {
  const id = textOf(backendId);
  if (id === null || !DEBUG_BACKEND_IDS.includes(id)) {
    return {
      ok: false,
      code: 'device/unsupported',
      reason: 'backend-unavailable',
      message: `unsupported debug backend ${String(backendId)}`,
      details: { reason: 'backend-unavailable', backend: backendId ?? null, supported: [...DEBUG_BACKEND_IDS] },
    };
  }
  if (method !== null && method !== undefined) {
    const name = textOf(method);
    const supported = DEBUG_BACKEND_CAPABILITIES[id].methods;
    if (name === null || !supported.includes(name)) {
      return {
        ok: false,
        code: 'device/unsupported',
        reason: 'backend-unsupported-capability',
        message: `debug backend ${id} does not support method ${String(method)}`,
        details: {
          reason: 'backend-unsupported-capability',
          backend: id,
          method: method ?? null,
          supported: [...supported],
        },
      };
    }
  }
  return null;
}

/**
 * 校验适配器是否符合 DebugSession 契约。默认接受既有裸适配器（request/close），
 * `requireDescriptor` 时还要求 id/能力声明完整。
 */
export function debugBackendAdapterProblem(adapter, { requireDescriptor = false } = {}) {
  if (!isPlainObject(adapter)) return 'debug backend adapter must be an object';
  if (typeof adapter.request !== 'function') return 'debug backend adapter.request must be a function';
  if (typeof adapter.close !== 'function') return 'debug backend adapter.close must be a function';
  if (adapter.stats !== undefined && typeof adapter.stats !== 'function') {
    return 'debug backend adapter.stats must be a function when present';
  }
  const id = adapter.id ?? adapter.backend ?? null;
  if (id !== null && id !== undefined) {
    const problem = debugBackendCapabilityProblem(id);
    if (problem !== null) return problem.message;
  }
  if (requireDescriptor) {
    if (textOf(id) === null) return 'debug backend adapter requires id';
    const caps = adapter.capabilities;
    if (!isPlainObject(caps)) return 'debug backend adapter.capabilities must be an object';
    if (!Array.isArray(caps.methods) || caps.methods.length === 0
      || caps.methods.some((method) => typeof method !== 'string' || method.trim() === '')) {
      return 'debug backend adapter.capabilities.methods must be a non-empty string array';
    }
  }
  return null;
}

export function assertDebugBackendAdapter(adapter, options = {}) {
  const problem = debugBackendAdapterProblem(adapter, options);
  if (problem !== null) {
    const error = new TypeError(problem);
    error.code = 'device/unsupported';
    error.reason = 'adapter-invalid';
    error.details = { reason: 'adapter-invalid' };
    throw error;
  }
  return adapter;
}

function delegateOptional(target, adapter, name) {
  if (typeof adapter[name] === 'function') {
    target[name] = (...args) => adapter[name](...args);
  }
}

/**
 * 给现有适配器套上稳定描述与能力集合。默认保留底层适配器的错误语义（不改变
 * OpenOCD 的 unknown-method 等既有行为）；显式传入 `capabilities` 或
 * `enforceCapabilities: true` 时，能力外的方法在到达底层前即结构化拒绝。
 */
export function createDebugBackendAdapter({
  id = DEBUG_BACKEND_OPENOCD,
  adapter,
  capabilities = null,
  enforceCapabilities = false,
} = {}) {
  const backendProblem = debugBackendCapabilityProblem(id);
  if (backendProblem !== null) {
    const error = new TypeError(backendProblem.message);
    error.code = backendProblem.code;
    error.reason = backendProblem.reason;
    error.details = backendProblem.details;
    throw error;
  }
  const adapterProblem = debugBackendAdapterProblem(adapter);
  if (adapterProblem !== null) {
    const error = new TypeError(adapterProblem);
    error.code = 'device/unsupported';
    error.reason = 'adapter-invalid';
    error.details = { reason: 'adapter-invalid' };
    throw error;
  }
  const base = DEBUG_BACKEND_CAPABILITIES[id];
  const resolvedCapabilities = Object.freeze({
    ...base,
    ...(isPlainObject(capabilities) ? capabilities : {}),
  });
  const methods = Array.isArray(resolvedCapabilities.methods)
    ? Object.freeze([...resolvedCapabilities.methods])
    : base.methods;
  const strict = enforceCapabilities || capabilities !== null;
  const facade = {
    id,
    protocol: resolvedCapabilities.protocol ?? base.protocol,
    transport: resolvedCapabilities.transport ?? base.transport,
    profileRef: resolvedCapabilities.profileRef ?? base.profileRef,
    capabilities: Object.freeze({
      ...resolvedCapabilities,
      methods,
      stableMethods: Object.freeze([...methods]),
    }),
    request(input = {}) {
      const method = isPlainObject(input) ? input.method : null;
      if (strict) {
        const name = textOf(method);
        if (name === null || !methods.includes(name)) {
          return Promise.resolve(failure(
            'device/unsupported',
            `debug backend ${id} does not support method ${String(method)}`,
            {
              details: {
                reason: 'backend-unsupported-capability',
                backend: id,
                method: method ?? null,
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
  delegateOptional(facade, adapter, 'stats');
  delegateOptional(facade, adapter, 'submit');
  delegateOptional(facade, adapter, 'output');
  delegateOptional(facade, adapter, 'diagnostics');
  delegateOptional(facade, adapter, 'ownsPid');
  return Object.freeze(facade);
}

/** 现有 OpenOCD 适配器迁入统一契约的构造入口（行为与 createOpenOcdAdapter 一致）。 */
export function createOpenOcdDebugBackendAdapter(options = {}) {
  return createDebugBackendAdapter({
    id: DEBUG_BACKEND_OPENOCD,
    adapter: createOpenOcdAdapter(options),
  });
}


/** 契约命名别名：统一调试后端适配器工厂。 */
export const DebugBackendAdapter = createDebugBackendAdapter;
