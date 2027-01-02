import {
  BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION,
} from './bench-audit-actions.js';
import {
  LOGIC_TOOL_ACTIONS, LOGIC_SESSION_ACTIONS, LOGIC_CAPTURE_ACTIONS,
  LOGIC_READ_ACTIONS, LOGIC_EDGES_ACTIONS,
} from './logic-contract.js';
import { mcpProjectKeyProblem } from './project-scope.js';
import { BENCH_TOOL_NAMES } from './bench-mcp-face.js';

const writeActions = new Set(BENCH_TOOL_NAMES
  .filter(name => name === 'bench_bind' || name === 'bench_unbind')
  .map(name => name.replace('_', '.')));

const operations = new Map([
  [BENCH_LIST_AUDIT_ACTION, [undefined]],
  [BENCH_RESOLVE_AUDIT_ACTION, [undefined]],
  [BENCH_IDENTIFY_AUDIT_ACTION, [undefined]],
  [LOGIC_TOOL_ACTIONS.logic_session, LOGIC_SESSION_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_capture, LOGIC_CAPTURE_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_read, LOGIC_READ_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_edges, LOGIC_EDGES_ACTIONS],
]);

// Both dependencies are synchronous Host lookups. currentHuman must key by
// authenticated session identity and return only the live generation. The Host
// must invalidate its ProjectRegistry.list() view on change, returning null
// until refreshed, and abort the session on grant loss. No production fallback
// to root, client tokens, self-reported identity or automatic device grants.
export function createShellProjectGrants({ currentHuman, registeredProjects, now = Date.now } = {}) {
  function allowed(session, context, write) {
    try {
      if (session?.kind !== 'shell' || session.actor !== 'human' || session.agent != null
        || !Object.isFrozen(session) || !(session.signal instanceof AbortSignal)
        || session.signal.aborted || !Number.isSafeInteger(session.generation) || session.generation < 0) return false;

      const { projectKey, action, operation, generation, signal } = context;
      if (session.signal !== signal || session.generation !== generation || session.projectKey !== projectKey
        || mcpProjectKeyProblem(projectKey) !== null || projectKey.trim() !== projectKey) return false;
      if (write) {
        if (operation !== undefined || !writeActions.has(action)) return false;
      } else if (!operations.get(action)?.includes(operation)) return false;

      const human = currentHuman?.(session);
      if (human?.session !== session || human.actor !== 'human' || human.agent != null
        || typeof human.principalId !== 'string' || !human.principalId.trim() || human.principalId === '*'
        || (session.principalId !== undefined && session.principalId !== human.principalId)
        || !Array.isArray(human.grants)) return false;

      const projects = registeredProjects?.();
      if (!Array.isArray(projects) || !projects.some(project => project.key === projectKey
        && (project.legacy === undefined || project.legacy === false))) return false;

      const time = now();
      return Number.isSafeInteger(time) && time >= 0 && human.grants.some(grant =>
        grant.actor === 'human' && grant.agent == null && grant.principalId === human.principalId
        && grant.generation === generation && grant.projectKey === projectKey
        && grant.action === action && grant.operation === operation && (!write || grant.impact === 'write')
        && grant.revoked === false && Number.isSafeInteger(grant.expiresAt) && time < grant.expiresAt
      ) && !signal.aborted;
    } catch {
      return false;
    }
  }

  return Object.freeze({
    hasAccess: (session, context) => allowed(session, context, false),
    // Additional precondition at admission and commit. Device authorization,
    // evidence and revision checks stay with Bench, including the first bind.
    hasWriteAccess: (session, context) => allowed(session, context, true),
  });
}
