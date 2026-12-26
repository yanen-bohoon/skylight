/**
 * 串口参数在线修改的壳专用能力（`serial.configure`，action:null，entries:['shell']）。
 *
 * 不是公开 41 动作、不新增 MCP 工具；授权与参数校验走动作层同一条 `runRequest` 管线，
 * 只有 root token + 已验证的 shell 身份能经 `/rpc` 的壳专用分派口调用。
 * 参数词汇复用 `host/serial-open-options.js`（与 `serial.open` 同一份校验）。
 *
 * L3：只 import L0-L3。
 */

import { defineCapability, defineDriver } from '../driver-contract.js';
import { SHELL_CAPABILITY_NAMES } from '../protocol.js';
import {
  DATA_BITS_VALUES,
  FLOW_VALUES,
  PARITY_VALUES,
  STOP_BITS_VALUES,
  parseSerialConfigureOptions,
} from '../serial-open-options.js';
import { errorDetails, failure, operationErrorMessage, serviceErrorCode } from '../operation-result.js';

const configureProblem = (params) => {
  const parsed = parseSerialConfigureOptions(params);
  return parsed.ok ? null : parsed.message;
};

const P_SERIAL_CONFIGURE = Object.freeze({
  devSessionId: (p) => (typeof p?.devSessionId === 'string' && p.devSessionId.trim() !== ''
    ? null
    : 'devSessionId 必须是非空字符串'),
  baudRate: configureProblem,
  dataBits: configureProblem,
  parity: configureProblem,
  stopBits: configureProblem,
  flow: configureProblem,
});

const SERIAL_CONFIGURE_RESULT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    value: { type: 'object' },
  },
  required: ['ok'],
  additionalProperties: true,
});

async function runSerialConfigure(ctx) {
  const service = ctx.services?.sessions;
  if (service === null || typeof service !== 'object'
    || typeof service.configureSerialSession !== 'function') {
    return failure('session/configure-failed', '会话服务不可用');
  }
  const { devSessionId: sessionId, baudRate, dataBits, parity, stopBits, flow } = ctx.params;
  const patch = {
    ...baudRate === undefined ? {} : { baudRate },
    ...dataBits === undefined ? {} : { dataBits },
    ...parity === undefined ? {} : { parity },
    ...stopBits === undefined ? {} : { stopBits },
    ...flow === undefined ? {} : { flow },
  };
  try {
    const session = await service.configureSerialSession(sessionId, patch, { scope: ctx.scope });
    return { ok: true, value: { session } };
  } catch (error) {
    return failure(
      serviceErrorCode(error, 'session/configure-failed'),
      operationErrorMessage(error),
      { details: errorDetails(error) },
    );
  }
}

const serialConfigure = defineCapability({
  name: SHELL_CAPABILITY_NAMES.SERIAL_CONFIGURE,
  title: '修改串口参数（壳）',
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        devSessionId: { type: 'string' },
        baudRate: { type: 'integer' },
        dataBits: { type: 'integer', enum: [...DATA_BITS_VALUES] },
        parity: { type: 'string', enum: [...PARITY_VALUES] },
        stopBits: { type: 'integer', enum: [...STOP_BITS_VALUES] },
        flow: { type: 'string', enum: [...FLOW_VALUES] },
      },
      required: ['devSessionId'],
      additionalProperties: false,
    },
    checks: P_SERIAL_CONFIGURE,
  },
  result: SERIAL_CONFIGURE_RESULT_SCHEMA,
  impact: { scope: 'project', sessions: 'serial', logs: 'none' },
  resources: { transports: ['serial'], exclusive: false },
  entries: ['shell'],
  requires: { humanTerminalInput: true },
  mcp: null,
  front: null,
  handler: runSerialConfigure,
});

export const serialConfigureDriver = defineDriver({
  id: 'serial-configure',
  title: '串口参数修改（壳）',
  description: 'serial.configure：在线修改串口会话的波特率/数据位/校验/停止位/流控（已打开会话改帧参数时按新参数受控重开端口），只对已验证的壳身份开放。',
  capabilities: [serialConfigure],
});
