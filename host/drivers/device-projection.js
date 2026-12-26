/**
 * 设备投影驱动（阶段 4，item 104）：`devices.list` / `devices.state` 的**壳只读入口**。
 *
 * 这两个能力用 F7 的纯数据声明登记，但**没有公开动作**（`action: null`）：名字不在
 * `host/protocol.js` 的 41 个冻结动作里，也不经 MCP、CLI 或 `dispatchInternal()`。
 * 唯一可达路径是 `/rpc` 的壳专用分派口（`host/actions.js` 的 `dispatchShell`），由
 * 分派器照常做令牌校验、参数校验、作用域解析与失败信封。
 *
 * 授权：
 * - `entries: ['shell']` 声明这两个能力只有一个正式入口；
 * - `requires: { humanTerminalInput: true }` 是运行期判据：只有 root token + 已验证的
 *   `shell` 身份拿得到这项人类能力。项目级令牌、MCP 令牌，以及 root+`cli` 身份都会被
 *   统一拒成既有的 `host/unauthorized`（不新增错误码）。
 *
 * 本文件只登记声明与处理函数引用，不复制设备模型/服务逻辑；参数检查表与
 * `host/device-actions.js` 的 1A 内部参数表同引用，保证同一动作只有一份校验。
 *
 * L3：import L0–L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import {
  DEVICE_SHELL_HANDLERS,
  INTERNAL_ACTION_PARAMS,
  INTERNAL_ACTION_NAMES,
} from '../device-actions.js';
import { DEVICE_READ_ACTION_NAMES } from '../device-read-actions.js';

const listChecks = INTERNAL_ACTION_PARAMS[INTERNAL_ACTION_NAMES.DEVICES[0]];
const stateChecks = INTERNAL_ACTION_PARAMS[INTERNAL_ACTION_NAMES.DEVICES[1]];

/** 成功信封的外层形状：能力声明只做结构校验，不改写运行期结果。 */
const DEVICE_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    value: { type: 'object' },
  },
  required: ['ok'],
  additionalProperties: true,
});

const devicesList = defineCapability({
  name: DEVICE_READ_ACTION_NAMES.LIST,
  title: '设备目录（壳只读投影）',
  action: null,
  params: {
    schema: { type: 'object', properties: {}, additionalProperties: false },
    checks: listChecks,
  },
  result: DEVICE_RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'serial', logs: 'none' },
  resources: { transports: ['serial'], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: DEVICE_SHELL_HANDLERS.list,
});

const devicesState = defineCapability({
  name: DEVICE_READ_ACTION_NAMES.STATE,
  title: '单设备状态（壳只读投影）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: { deviceId: { type: 'string' } },
      required: ['deviceId'],
      additionalProperties: false,
    },
    checks: stateChecks,
  },
  result: DEVICE_RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'serial', logs: 'none' },
  resources: { transports: ['serial'], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: DEVICE_SHELL_HANDLERS.state,
});

export const deviceProjectionDriver = defineDriver({
  id: 'device-projection',
  title: '设备投影（壳只读）',
  description: '批次 1A 的 devices.list / devices.state，只对已验证的壳身份开放读取。',
  capabilities: [devicesList, devicesState],
});
