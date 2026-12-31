/**
 * Action rows for the optional independent power module (four tools).
 *
 * These rows are not part of the public protocol action list; they share the
 * same dispatcher pipeline (token -> params -> scope -> handler) through
 * dispatchPower. The only shape checks live here: projectKey and the tool verb.
 */

import {
  POWER_CONTROL_ACTIONS,
  POWER_READ_ACTIONS,
  POWER_SESSION_ACTIONS,
  POWER_TOOL_ACTIONS,
  powerError,
  POWER_ERROR_CODES,
} from './power-contract.js';

const toolOfAction = (action) => Object.entries(POWER_TOOL_ACTIONS)
  .find(([, value]) => value === action)?.[0] ?? null;

function verbsFor(tool) {
  if (tool === 'power_session') return POWER_SESSION_ACTIONS;
  if (tool === 'power_control') return POWER_CONTROL_ACTIONS;
  if (tool === 'power_read') return POWER_READ_ACTIONS;
  return null;
}

function progressProblem(params) {
  if (typeof params?.projectKey !== 'string' || params.projectKey.trim() === '') {
    return 'projectKey 必须是非空字符串';
  }
  return null;
}

function requestClient(ctx) {
  const record = ctx?.clientRecord !== null && typeof ctx?.clientRecord === 'object' ? ctx.clientRecord : null;
  const kind = typeof ctx?.client?.kind === 'string' ? ctx.client.kind : 'mcp';
  const pid = Number.isInteger(ctx?.client?.pid) && ctx.client.pid > 0
    ? ctx.client.pid
    : (Number.isInteger(record?.pid) && record.pid > 0 ? record.pid : process.pid);
  const requestName = typeof ctx?.client?.name === 'string' && ctx.client.name.trim() !== ''
    ? ctx.client.name.trim()
    : null;
  const recordName = typeof record?.agent === 'string' && record.agent.trim() !== ''
    ? record.agent.trim()
    : null;
  const name = requestName ?? recordName;
  return { kind, pid, ...(name === null ? {} : { name }) };
}

async function runPowerTool(ctx) {
  const service = ctx?.services?.power ?? null;
  if (service === null || typeof service !== 'object') {
    return powerError(POWER_ERROR_CODES.UNSUPPORTED, '低功耗分析仪服务未装配', { reason: 'power-service-unavailable' });
  }
  const client = requestClient(ctx);
  const options = { client, ctx };
  if (ctx.action === POWER_TOOL_ACTIONS.power_session) {
    return service.sessionAction(ctx.scope, ctx.params, options);
  }
  if (ctx.action === POWER_TOOL_ACTIONS.power_control) {
    return service.control(ctx.scope, ctx.params, options);
  }
  if (ctx.action === POWER_TOOL_ACTIONS.power_read) {
    return service.read(ctx.scope, ctx.params, options);
  }
  if (ctx.action === POWER_TOOL_ACTIONS.power_events) {
    return service.events(ctx.scope, ctx.params, options);
  }
  return powerError(POWER_ERROR_CODES.UNSUPPORTED, `unknown power action ${String(ctx.action)}`);
}

function rowFor(action) {
  const tool = toolOfAction(action);
  if (tool === null) throw new TypeError(`power-tool-actions: ${action} is not a power tool action`);
  const verbs = verbsFor(tool);
  const P = {
    projectKey: (params) => progressProblem(params),
  };
  if (verbs !== null) {
    P.action = (params) => (typeof params?.action === 'string' && verbs.includes(params.action)
      ? null
      : `action 必须是 ${verbs.join(' / ')} 之一`);
  } else if (tool === 'power_events') {
    P.action = (params) => (params?.action === undefined || params.action === 'read'
      ? null
      : "action 必须是 'read' 或省略");
  }
  return Object.freeze({
    action,
    needsObject: true,
    P: Object.freeze(P),
    run: runPowerTool,
  });
}

export const POWER_ROWS = Object.freeze(Object.values(POWER_TOOL_ACTIONS).map(rowFor));
