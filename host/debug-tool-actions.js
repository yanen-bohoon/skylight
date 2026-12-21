/**
 * 五工具的动作行（L3）。
 *
 * 五个 debug 动作不属于既有 41 个公开动作，也不挤占内部 `devices.*`；它们通过
 * `host/actions.js` 的 `dispatchDebug()` 走**同一套**令牌 → 参数 → 作用域 → 身份
 * → 处理器 → 信封管线。动作行只做最外层形状检查（projectKey/action 必须在词表里），
 * 业务校验与错误码在 `debug-tool-service.js`。
 *
 * L3：只 import L0 与契约常量。
 */

import { DEBUG_ACTIONS, DEBUG_TOOL_ACTIONS, debugError } from './debug-tools-contract.js';

const toolOfAction = (action) => Object.entries(DEBUG_TOOL_ACTIONS)
  .find(([, value]) => value === action)?.[0] ?? null;

async function runDebugTool(ctx) {
  const service = ctx?.services?.debugTools ?? null;
  if (service === null || typeof service?.command !== 'function') {
    return debugError('unsupported', '五工具调试服务未装配', {
      stage: 'dispatch',
      executed: false,
      details: { reason: 'debug-tools-unavailable' },
    });
  }
  return service.command({ ctx, action: ctx.action, params: ctx.params });
}

function rowFor(action) {
  const tool = toolOfAction(action);
  if (tool === null) throw new TypeError(`debug-tool-actions: ${action} 不属于五工具`);
  const verbs = DEBUG_ACTIONS[tool];
  return Object.freeze({
    action,
    needsObject: true,
    P: Object.freeze({
      projectKey: (params) => (typeof params?.projectKey === 'string' && params.projectKey.trim() !== ''
        ? null
        : 'projectKey 必须是非空字符串'),
      action: (params) => (typeof params?.action === 'string' && verbs.includes(params.action)
        ? null
        : `action 必须是 ${verbs.join(' / ')} 之一`),
    }),
    run: runDebugTool,
  });
}

export const DEBUG_ROWS = Object.freeze(Object.values(DEBUG_TOOL_ACTIONS).map(rowFor));
