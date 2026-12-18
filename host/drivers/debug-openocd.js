/**
 * D4 真实 OpenOCD 能力（F7 纯数据声明）。
 *
 * 与 `sim.debug` 并列但互斥选择：两者都是 `action:null`、`entries:['shell']`、
 * `requires:{humanTerminalInput:true}`、`mcp:null`，不占公开动作、不新增 MCP 工具、
 * 不改前端调用面。默认关闭由 `host/debug-openocd-service.js` 的三条门共同决定；
 * 关闭时处理器只回既有 `device/unsupported`，不建适配器/进程/监听/计时器。
 *
 * 参数检查留在本文件（驱动自己的词表），生命周期在 `DebugSession` 与 `OpenOcdDebugService`。
 *
 * L3：只 import L0–L3。
 */

import { errorDetails, failure, operationErrorMessage, serviceErrorCode } from '../operation-result.js';
import { defineCapability, defineDriver } from '../driver-contract.js';

const COMMANDS = Object.freeze(['open', 'state', 'read', 'cancel', 'close', 'run', 'stats']);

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
    if (params?.command === 'open' || params?.command === 'stats') return null;
    return typeof params?.deviceId === 'string' && params.deviceId.trim() !== ''
      ? null
      : 'deviceId 必须是非空字符串';
  },
  generation: (params) => optionalInteger(params?.generation, 'generation', { min: 0 }),
  cursor: (params) => optionalInteger(params?.cursor, 'cursor', { min: 0 }),
  maxEntries: (params) => optionalInteger(params?.maxEntries, 'maxEntries', { min: 1, max: 16 }),
  reason: (params) => (params?.reason === undefined
    || (typeof params.reason === 'string' && params.reason.length <= 64)
    ? null
    : 'reason 必须是 0–64 个字符'),
});

/** 处理器只把上下文交给服务；缺服务（默认关闭/未装配）时用既有错误族如实拒绝。 */
async function runOpenOcdDebug(ctx) {
  const debug = ctx?.services?.debugOpenocd;
  if (debug === null || typeof debug?.command !== 'function') {
    return failure('device/unsupported', '真实 OpenOCD 调试服务未装配（默认关闭）', {
      details: { reason: 'debug-openocd-unavailable' },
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

export const debugOpenOcdCapability = defineCapability({
  name: 'debug.openocd',
  title: 'Real OpenOCD debug session (isolated development entry)',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        command: { type: 'string', enum: [...COMMANDS], description: 'open/state/read/cancel/close/run/stats' },
        projectKey: { type: 'string', description: 'Required from a global shell token.' },
        deviceId: { type: 'string', description: 'Target device; required except open/stats.' },
        generation: { type: 'integer', description: 'Expected endpoint generation for run.' },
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
  handler: runOpenOcdDebug,
});

export const debugOpenOcdDriver = defineDriver({
  id: 'debug-openocd',
  title: 'Real OpenOCD debug session (D4, default off)',
  description: 'Shell-only real OpenOCD capability; unreachable from public actions and MCP, disabled unless explicitly enabled in an isolated home with an explicit tool path.',
  capabilities: [debugOpenOcdCapability],
});
