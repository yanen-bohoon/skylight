/**
 * Flash 后端适配器契约的薄门面：严格沿用 `flash-backend-contract.js` 已有的
 * descriptor / capabilities / registry（item 251 PR #56），不另建平行注册表，
 * 不改写 `createFlashBackendRegistry` 的选择与错误语义。
 *
 * 这里只补充：
 * - 与 DebugBackendAdapter 对齐的命名别名（assertFlashBackendAdapter 等）；
 * - 能力查询辅助 `flashBackendCapabilityProblem`，对“后端不支持能力”给出结构化
 *   reason（保留既有 action-unsupported 语义供能力层映射）；
 * - 冻结的适配器构造校验 `createFlashBackendAdapter`。
 *
 * esptool 的真实行为仍在既有 `flash-tool.js`（serial_flash）；OpenOCD 在
 * `flash-openocd-backend.js`。本模块不实现新硬件、不启动进程。
 */

import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_IDS,
  assertFlashBackend,
  createFlashBackendRegistry,
  flashBackendProblem,
} from './flash-backend-contract.js';

export {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_IDS,
  createFlashBackendRegistry,
};

export const FLASH_BACKEND_ADAPTER_FIELDS = Object.freeze(['id', 'transport', 'capabilities', 'execute']);
export const FLASH_BACKEND_ADAPTER_IDS = FLASH_BACKEND_IDS;

/** 与 flashBackendProblem 同一判据的命名门面（不引入第二套校验规则）。 */
export const flashBackendAdapterProblem = flashBackendProblem;

export function assertFlashBackendAdapter(adapter) {
  return assertFlashBackend(adapter);
}

export function createFlashBackendAdapter(adapter) {
  const valid = assertFlashBackend(adapter);
  return Object.freeze({
    ...valid,
    capabilities: Object.freeze({
      ...valid.capabilities,
      actions: Object.freeze([...valid.capabilities.actions]),
      formats: Object.freeze([...valid.capabilities.formats]),
    }),
  });
}

/**
 * 检查某后端能力集合是否覆盖请求动作/格式；不支持时返回结构化失败。
 * 仅描述能力边界，不执行后端、不改既有注册表选择结果。
 */
export function flashBackendCapabilityProblem(backendId, { action = null, format = null } = {}) {
  if (typeof backendId !== 'string' || !FLASH_BACKEND_IDS.includes(backendId)) {
    return {
      ok: false,
      code: 'flash/unsupported',
      reason: 'backend-unavailable',
      message: `Flash backend ${String(backendId)} is not registered`,
      details: { reason: 'backend-unavailable', backend: backendId ?? null, supported: [...FLASH_BACKEND_IDS] },
    };
  }
  const capabilities = FLASH_BACKEND_CAPABILITIES[backendId];
  if (action !== null && action !== undefined) {
    if (!Array.isArray(capabilities.actions) || !capabilities.actions.includes(action)) {
      return {
        ok: false,
        code: 'flash/unsupported',
        reason: 'backend-unsupported-capability',
        message: `Flash backend ${backendId} does not support action ${String(action)}`,
        details: {
          reason: 'backend-unsupported-capability',
          legacyReason: 'action-unsupported',
          backend: backendId,
          capability: 'action',
          action,
          supported: [...capabilities.actions],
        },
      };
    }
  }
  if (format !== null && format !== undefined && format !== 'auto') {
    if (!Array.isArray(capabilities.formats) || !capabilities.formats.includes(format)) {
      return {
        ok: false,
        code: 'flash/unsupported',
        reason: 'backend-unsupported-capability',
        message: `Flash backend ${backendId} does not support format ${String(format)}`,
        details: {
          reason: 'backend-unsupported-capability',
          legacyReason: 'format-unsupported',
          backend: backendId,
          capability: 'format',
          format,
          supported: [...capabilities.formats],
        },
      };
    }
  }
  return null;
}


/** 契约命名别名：统一 Flash 后端适配器工厂（沿用既有注册表契约）。 */
export const FlashBackendAdapter = createFlashBackendAdapter;
