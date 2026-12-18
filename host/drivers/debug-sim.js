/**
 * D1 模拟调试能力（F7 纯数据声明）。
 *
 * 入口刻意不是公开动作、也不是 MCP 工具：
 * - `action: null`：不在 `protocol.js` 的 41 个冻结动作里；
 * - `entries: ['shell']` + `requires: { humanTerminalInput: true }`：只有 root token +
 *   已验证的壳身份能经 `/rpc` 的壳专用分派口调用，普通 CLI/项目令牌/MCP 都到不了；
 * - `mcp: null`：不新增 MCP 工具；v2.0 五工具走独立 debug.* 表，12 KB 预算仍由 mcp-face 守卫。
 *
 * 默认关闭由 `host/debug-service.js` 的 `enabled` 决定（`SKYLIGHT_DEBUG_SIM=1` 且显式
 * `SKYLIGHT_HOME`）；关闭时处理器只回既有 `device/unsupported`，不建会话/进程/计时器。
 * 参数检查留在本文件（驱动自己的词表），业务生命周期在 `DebugService`。
 *
 * L3：只 import L0–L3。
 */

import { errorDetails, failure, operationErrorMessage, serviceErrorCode } from '../operation-result.js';
import { defineCapability, defineDriver } from '../driver-contract.js';

const COMMANDS = Object.freeze(['probe', 'open', 'state', 'read', 'cancel', 'close', 'run', 'stats']);

const optionalText = (value, label) => (
  value === undefined || value === null || (typeof value === 'string' && value.trim() !== '')
    ? null
    : `${label} 必须是非空字符串`
);

const optionalInteger = (value, label, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) => (
  value === undefined || value === null || (Number.isInteger(value) && value >= min && value <= max)
    ? null
    : `${label} 必须是 ${min}–${max} 的整数`
);

const CHECKS = Object.freeze({
  command: (params) => (COMMANDS.includes(params?.command) ? null : `command 必须是 ${COMMANDS.join(' / ')} 之一`),
  projectKey: (params) => optionalText(params?.projectKey, 'projectKey'),
  deviceId: (params) => {
    if (params?.command === 'probe' || params?.command === 'stats') return null;
    return typeof params?.deviceId === 'string' && params.deviceId.trim() !== ''
      ? null
      : 'deviceId 必须是非空字符串';
  },
  endpointId: (params) => optionalText(params?.endpointId, 'endpointId'),
  generation: (params) => optionalInteger(params?.generation, 'generation', { min: 0 }),
  bootEpoch: (params) => optionalInteger(params?.bootEpoch, 'bootEpoch', { min: 0 }),
  steps: (params) => optionalInteger(params?.steps, 'steps', { min: 1, max: 32 }),
  intervalMs: (params) => optionalInteger(params?.intervalMs, 'intervalMs', { min: 0, max: 1000 }),
  cursor: (params) => optionalInteger(params?.cursor, 'cursor', { min: 0 }),
  maxEntries: (params) => optionalInteger(params?.maxEntries, 'maxEntries', { min: 1, max: 16 }),
  reason: (params) => (params?.reason === undefined
    || (typeof params.reason === 'string' && params.reason.length <= 64)
    ? null
    : 'reason 必须是 0–64 个字符'),
});

/** 处理器只把上下文交给服务；缺服务（默认关闭/未装配）时用既有错误族如实拒绝。 */
async function runSimDebug(ctx) {
  const debug = ctx?.services?.debug;
  if (debug === null || typeof debug?.command !== 'function') {
    return failure('device/unsupported', '模拟调试服务未装配（默认关闭）', {
      details: { reason: 'debug-sim-unavailable' },
    });
  }
  try {
    return await debug.command({ ctx, params: ctx.params });
  } catch (error) {
    return failure(
      serviceErrorCode(error, 'device/unsupported'),
      operationErrorMessage(error),
      { details: errorDetails(error) },
    );
  }
}

export const simDebugCapability = defineCapability({
  name: 'sim.debug',
  title: 'Simulated debug session (isolated development entry)',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: [...COMMANDS], description: 'probe/open/state/read/cancel/close/run/stats' },
        projectKey: { type: 'string', description: 'Required from a global shell token.' },
        deviceId: { type: 'string', description: 'Target device; required except probe.' },
        endpointId: { type: 'string', description: 'Optional simulated probe endpoint.' },
        generation: { type: 'integer', description: 'Expected endpoint generation.' },
        bootEpoch: { type: 'integer', description: 'Run boot epoch.' },
        steps: { type: 'integer', description: '1..32; default 4.' },
        intervalMs: { type: 'integer', description: '0..1000; default 40.' },
        cursor: { type: 'integer', description: 'Progress cursor.' },
        maxEntries: { type: 'integer', description: '1..16.' },
        reason: { type: 'string', description: 'Cancel/close reason, at most 64 chars.' },
      },
      required: ['command'],
      additionalProperties: false,
    },
    checks: CHECKS,
  },
  result: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      value: { type: 'object' },
      error: { type: 'object' },
      cancelled: { type: 'boolean' },
      timeout: { type: 'boolean' },
      simulated: { type: 'boolean' },
    },
    required: ['ok'],
    additionalProperties: true,
  },
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: true },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: runSimDebug,
});

export const debugSimDriver = defineDriver({
  id: 'debug-sim',
  title: 'Simulated debug session (D1, default off)',
  description: 'Shell-only simulated debug capability; unreachable from public actions and MCP, disabled unless explicitly enabled in an isolated home.',
  capabilities: [simDebugCapability],
});
