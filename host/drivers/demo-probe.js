/**
 * 模拟驱动（F7 演示，item 103）。
 *
 * 通过 `defineDriver` / `defineCapability` 注册一个**测试/演示用**能力，用来验证：
 *
 *  - 契约能让新驱动只靠驱动目录里的文件 + 一条清单登记就接入 Host 装配；
 *  - `entries: []` 且没有 `action` / `mcp` / `front` 映射时，能力默认不暴露给
 *    MCP、Agent 或前端——`/rpc` 与 MCP 都看不见它，只有契约级 `invoke()` 可达；
 *  - 驱动的命令词表与安全检查留在驱动内部，公共契约层不解析它们。
 *
 * 它不是产品功能：没有动作名（不占 41 个公开动作）、没有 MCP 工具（不占 12 个），
 * 也不改任何 CLI / UI / 数据格式。
 */

import { failure } from '../operation-result.js';
import { defineCapability, defineDriver } from '../driver-contract.js';

const ok = (value) => ({ ok: true, value });
const COMMANDS = Object.freeze(['probe', 'echo']);

export const simProbeCapability = defineCapability({
  name: 'sim.probe',
  title: 'Simulated device probe',
  // 没有公开动作：默认不进入 /rpc 的动作面，也不进 MCP。
  action: null,
  params: {
    schema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          enum: [...COMMANDS],
          description: 'Default "probe".',
        },
        message: {
          type: 'string',
          description: 'Echo payload; at most 64 characters.',
        },
      },
      required: [],
    },
    checks: {
      command: (params) => (params?.command === undefined || COMMANDS.includes(params.command)
        ? null
        : `command 必须是 ${COMMANDS.join('/')} 之一`),
      message: (params) => (params?.message === undefined
        || (typeof params.message === 'string' && params.message.length <= 64)
        ? null
        : 'message 必须是 0–64 个字符'),
    },
  },
  result: {
    type: 'object',
    required: ['simulated', 'command', 'message'],
    additionalProperties: false,
    properties: {
      simulated: { type: 'boolean' },
      command: { type: 'string' },
      message: { type: 'string' },
      at: { type: 'number' },
    },
  },
  // 模拟数据不读真实会话、不碰日志；作用域写成 project 是提醒：它不返回全机事实。
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  // 默认不向任何外部入口暴露（MCP / Agent / 前端都不在列）。
  entries: [],

  handler: async (ctx) => {
    const command = ctx.params?.command ?? 'probe';
    // 驱动特有的安全检查留在驱动内：公共层不认识 probe/echo 词表。
    if (!COMMANDS.includes(command)) {
      return failure('session/validation-failed', `command 必须是 ${COMMANDS.join('/')} 之一`);
    }
    const message = ctx.params?.message ?? 'simulated-device';
    if (typeof message !== 'string' || message.length > 64) {
      return failure('session/validation-failed', 'message 必须是 0–64 个字符');
    }
    return ok({
      simulated: true,
      command,
      message,
      at: typeof ctx.now === 'function' ? ctx.now() : Date.now(),
    });
  },
});

export const demoProbeDriver = defineDriver({
  id: 'demo-probe',
  title: 'Simulated probe driver (demo)',
  description: 'A demo capability that is reachable only through the driver contract, never through /rpc or MCP.',
  capabilities: [simProbeCapability],
});
