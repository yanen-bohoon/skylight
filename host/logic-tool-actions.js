/**
 * Action rows for the optional logic analyzer module (four tools).
 *
 * These rows are not part of the public protocol action list; they travel the
 * same dispatcher pipeline (token -> params -> scope -> handler) through
 * dispatchLogic. Full argument validation is performed by the shared MCP face
 * inside the service, so `/rpc` and `/mcp/logic` reject the same inputs.
 */

import {
  LOGIC_CAPTURE_ACTIONS,
  LOGIC_EDGES_ACTIONS,
  LOGIC_READ_ACTIONS,
  LOGIC_SESSION_ACTIONS,
  LOGIC_TOOL_ACTIONS,
  LOGIC_ERROR_CODES,
  logicError,
} from './logic-contract.js';

const toolOfAction = (action) => Object.entries(LOGIC_TOOL_ACTIONS)
  .find(([, value]) => value === action)?.[0] ?? null;

function verbsFor(tool) {
  if (tool === 'logic_session') return LOGIC_SESSION_ACTIONS;
  if (tool === 'logic_capture') return LOGIC_CAPTURE_ACTIONS;
  if (tool === 'logic_read') return LOGIC_READ_ACTIONS;
  if (tool === 'logic_edges') return LOGIC_EDGES_ACTIONS;
  return null;
}

function requestClient(ctx) {
  const record = ctx?.clientRecord !== null && typeof ctx?.clientRecord === 'object' ? ctx.clientRecord : null;
  const identityKind = typeof ctx?.identity?.kind === 'string' && ['mcp', 'cli', 'shell'].includes(ctx.identity.kind)
    ? ctx.identity.kind
    : null;
  const claimedKind = typeof ctx?.client?.kind === 'string' && ['mcp', 'cli', 'shell'].includes(ctx.client.kind)
    ? ctx.client.kind
    : null;
  const kind = identityKind ?? claimedKind ?? 'mcp';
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

async function runLogicTool(ctx) {
  const service = ctx?.services?.logic ?? null;
  if (service === null || typeof service?.command !== 'function') {
    return logicError(LOGIC_ERROR_CODES.UNSUPPORTED, 'logic analyzer service is not configured', {
      reason: 'logic-service-unavailable',
    }, { executed: false, outcome: 'not-executed' });
  }
  return service.command({
    ctx,
    action: ctx.action,
    params: ctx.params,
    client: requestClient(ctx),
  });
}

function rowFor(action) {
  const tool = toolOfAction(action);
  if (tool === null) throw new TypeError(`logic-tool-actions: ${action} is not a logic tool action`);
  const verbs = verbsFor(tool);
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
    run: runLogicTool,
  });
}

export const LOGIC_ROWS = Object.freeze(Object.values(LOGIC_TOOL_ACTIONS).map(rowFor));
