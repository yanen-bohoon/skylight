/**
 * PR-B：本机人工主动接管调试会话的壳专用能力（`shell.debug.takeover`）。
 *
 * - 不新增公开动作、不新增 MCP 工具、不进入 30/41 公开动作表与 `dispatchInternal()`；
 * - 唯一入口是 `/rpc` 的壳专用分派口（`host/actions.js` 的 `dispatchShell`）；
 * - `requires: { humanTerminalInput: true }`：只有 root token + 已验证 shell 身份
 *   （actor=human）可以调用；项目令牌、MCP 令牌、root+cli 统一 `host/unauthorized`；
 * - 处理逻辑全部在 `debug-tool-service.js` 的 `shellTakeover()`：复用同一会话锁、清理与
 *   审计路径；本文件只登记声明与参数检查，不复制执行逻辑；
 * - 只有 acquire / release / halt / resume / close / step / breakpoint_temp_set /
 *   run_to_breakpoint 八个 op；不开放新建/重连/普通断点/寄存器/内存/复位/烧录/实验等入口；
 * - PR-1（item 243）：接管期临时断点与原有断点分账，运行至断点/单步只作用于当前接管；
 *  显式 release 清理本次临时断点并返回结构化交接摘要（明确标注 Host 无通知/图片能力）。
 *
 * L3：import L0–L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';

/** 壳专用能力名。Rune 窗口只经此名字调用接管入口（不出现调试五工具动作名）。 */
export const DEBUG_TAKEOVER_ACTION = 'shell.debug.takeover';

/** 允许的接管操作：接管、交还、暂停 CPU、恢复运行、断开、单步、临时断点、运行至断点。 */
export const DEBUG_TAKEOVER_OPS = Object.freeze([
  'acquire', 'release', 'halt', 'resume', 'close',
  'step', 'breakpoint_temp_set', 'run_to_breakpoint',
]);

const REQUIRED_KEYS = Object.freeze(['projectKey', 'op', 'sessionId', 'generation', 'requestId']);
const ALLOWED_KEYS = Object.freeze([
  ...REQUIRED_KEYS,
  'handoffId', 'measurementPoint', 'measurementIntent', 'address', 'length', 'waitTimeoutMs',
]);

const isText = (value) => typeof value === 'string' && value.trim() !== '';
const optionalText = (value) => value === undefined || isText(value);

const checks = Object.freeze({
  projectKey: (params) => (isText(params?.projectKey) ? null : 'projectKey 必须是非空字符串'),
  op: (params) => {
    const unknown = Object.keys(params ?? {}).filter((key) => !ALLOWED_KEYS.includes(key));
    if (unknown.length > 0) return `不支持的参数 ${unknown.join(', ')}`;
    return DEBUG_TAKEOVER_OPS.includes(params?.op) ? null : `op 必须是 ${DEBUG_TAKEOVER_OPS.join(' / ')} 之一`;
  },
  sessionId: (params) => (isText(params?.sessionId) ? null : 'sessionId 必须是非空字符串'),
  generation: (params) => (Number.isInteger(params?.generation) && params.generation >= 1
    ? null
    : 'generation 必须是正整数'),
  requestId: (params) => (isText(params?.requestId) ? null : 'requestId 必须是非空字符串'),
  handoffId: (params) => (optionalText(params?.handoffId) ? null : 'handoffId 必须是非空字符串'),
  measurementPoint: (params) => (optionalText(params?.measurementPoint) ? null : 'measurementPoint 必须是非空字符串'),
  measurementIntent: (params) => (optionalText(params?.measurementIntent) ? null : 'measurementIntent 必须是非空字符串'),
  address: (params) => (optionalText(params?.address) ? null : 'address 必须是非空字符串'),
  length: (params) => (params?.length === undefined || [2, 4].includes(params.length)
    ? null
    : 'length 必须是 2 或 4'),
  waitTimeoutMs: (params) => (params?.waitTimeoutMs === undefined
    || (Number.isInteger(params.waitTimeoutMs) && params.waitTimeoutMs >= 50 && params.waitTimeoutMs <= 60_000)
    ? null
    : 'waitTimeoutMs 必须是 50–60000 的整数'),
});

const RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: { ok: { type: 'boolean' }, value: { type: 'object' } },
  required: ['ok'],
  additionalProperties: true,
});

const takeoverCapability = defineCapability({
  name: DEBUG_TAKEOVER_ACTION,
  title: '调试会话人工主动接管（壳专用）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        projectKey: { type: 'string' },
        op: { type: 'string', enum: [...DEBUG_TAKEOVER_OPS] },
        sessionId: { type: 'string' },
        generation: { type: 'integer' },
        requestId: { type: 'string' },
        handoffId: { type: 'string' },
        measurementPoint: { type: 'string' },
        measurementIntent: { type: 'string' },
        address: { type: 'string' },
        length: { type: 'integer' },
        waitTimeoutMs: { type: 'integer' },
      },
      required: [...REQUIRED_KEYS],
      additionalProperties: false,
    },
    checks,
  },
  result: RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'serial', logs: 'none' },
  resources: { transports: ['serial'], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: (ctx) => {
    const service = ctx?.services?.debugTools ?? null;
    if (service === null || typeof service?.shellTakeover !== 'function') {
      return {
        ok: false,
        error: { code: 'unsupported', message: '五工具调试服务未装配', executed: false },
        executed: false,
        outcome: 'not-executed',
      };
    }
    return service.shellTakeover({ ctx, params: ctx.params });
  },
});

export const debugTakeoverDriver = defineDriver({
  id: 'debug-takeover',
  title: '调试会话人工接管（壳专用）',
  description: '已由 Agent 打开的调试会话：本机人类经壳入口暂停/恢复/单步/临时断点/运行至断点/断开/交还与结构化交接；不新增公开动作或 MCP 工具。',
  capabilities: [takeoverCapability],
});
