import { SHELL_REJECTION_AUDIT } from './host-audit.js';
import { BENCH_ERROR_CODES } from './bench-contract.js';
import { addAbortListener } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import {
  BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION,
} from './bench-audit-actions.js';
import {
  LOGIC_ERROR_CODES, LOGIC_TOOL_ACTIONS, LOGIC_SESSION_ACTIONS, LOGIC_CAPTURE_ACTIONS,
  LOGIC_READ_ACTIONS, LOGIC_EDGES_ACTIONS,
} from './logic-contract.js';
import { failure } from './operation-result.js';
import { mcpProjectKeyProblem } from './project-scope.js';

const standardCodes = new Set([
  ...Object.values(LOGIC_ERROR_CODES), 'host/internal', 'host/unauthorized', 'device/busy',
  ...Object.values(BENCH_ERROR_CODES), 'bench/not-found', 'bench/offline', 'bench/discovery-unavailable',
  'tool/invalid-arguments', 'mcp/module-disabled', 'session/scope-required',
]);

const benchActions = new Set([BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION]);
const operations = new Map([
  [LOGIC_TOOL_ACTIONS.logic_session, LOGIC_SESSION_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_capture, LOGIC_CAPTURE_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_read, LOGIC_READ_ACTIONS],
  [LOGIC_TOOL_ACTIONS.logic_edges, LOGIC_EDGES_ACTIONS],
]);

function denied(reason) {
  return failure('session/scope-required', 'Shell project binding required', { details: { reason } });
}

async function directory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return null;
  const canonical = await realpath(path);
  return (await stat(canonical)).isDirectory() ? canonical : null;
}

// Unlike the display resolver, never match a parent of a registered directory
// or choose a winner among nested projects. Check ambiguity before access.
async function resolveFolder(projects, folder, signal) {
  const workspace = await directory(folder);
  signal.throwIfAborted();
  if (!workspace) return null;
  const matches = new Set();
  for (const project of await projects.list()) {
    if (project.legacy === true) continue;
    for (const path of project.folders) {
      signal.throwIfAborted();
      const root = await directory(path);
      if (!root) return null;
      const rest = relative(root, workspace);
      if (!isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep)) matches.add(project.key);
    }
  }
  return matches.size === 1 ? { workspace, key: [...matches][0] } : null;
}

export function auditRejectedSelector(audit, session) {
  try {
    Promise.resolve(audit?.recordBestEffort({
      client: { kind: 'shell', pid: session.pid }, project: session.projectKey,
      sessionId: 'shell-' + session.generation, sessionType: 'device',
      action: SHELL_REJECTION_AUDIT, outcome: 'blocked', code: 'session/scope-required',
      details: { reason: 'invalid-action' },
    })).catch(() => {});
  } catch { /* Never echo untrusted input or affect denial. */ }
}

/**
 * Host-only dependency. authenticatedShell must look up the actual connection
 * by object identity, independently of root, /events hints and RPC fields.
 * Return the same immutable session for one generation. Abort its signal on
 * switch, grant loss, disconnect or emergency stop, even if switching back.
 * hasAccess and authorizeDevice are synchronous live Host decisions.
 *
 * Capture at ingress, before queueing. prepare is read-only and cancellable.
 * commit must start the guarded operation synchronously. Downstream async
 * stages must observe signal and recheck before their own side effects.
 */
export function createShellProjectBinding({ authenticatedShell, projects, hasAccess, audit, bindWrites = false } = {}) {
  const tickets = new WeakMap();

  function capture(connection, selector) {
    try {
      if (!connection || typeof connection !== 'object') return null;
      const session = authenticatedShell?.(connection);
      if (session?.kind !== 'shell' || session.actor !== 'human' || !Object.isFrozen(session)
        || !Number.isSafeInteger(session.generation) || session.generation < 0
        || !Number.isSafeInteger(session.pid) || session.pid <= 0
        || !(session.signal instanceof AbortSignal) || session.signal.aborted
        || mcpProjectKeyProblem(session.projectKey) !== null
        || session.projectKey.trim() !== session.projectKey) return null;
      const { action, operation } = selector ?? {};
      const bench = benchActions.has(action)
        || (bindWrites && (action === 'bench.bind' || action === 'bench.unbind'));
      if (!(bench ? operation === undefined : operations.get(action)?.includes(operation))) {
        auditRejectedSelector(audit, session);
        return null;
      }
      const ticket = Object.freeze({});
      const { projectKey, generation, signal } = session;
      const context = Object.freeze({ projectKey, action, operation, generation, signal });
      const unexpected = Reflect.ownKeys(selector).some(key => key !== 'action' && key !== 'operation');
      const allowed = !unexpected && hasAccess?.(session, context) === true;
      tickets.set(ticket, { connection, session, context, bench, unexpected, allowed });
      return ticket;
    } catch {
      return null;
    }
  }

  async function run(connection, ticket, { prepare, authorizeDevice, commit } = {}) {
    const binding = tickets.get(ticket);
    if (!binding || binding.connection !== connection) return denied('trusted-shell-required');
    tickets.delete(ticket);
    const { session, context, bench } = binding;
    const { projectKey, signal, generation, action, operation } = context;
    const list = action === BENCH_LIST_AUDIT_ACTION || (action === LOGIC_TOOL_ACTIONS.logic_session && operation === 'list');
    function current() {
      return !signal.aborted && authenticatedShell(connection) === session
        && hasAccess?.(session, context) === true && !signal.aborted;
    }
    function finish(result, authorized = false) {
      try {
        const code = result?.error?.code;
        const pending = audit?.recordBestEffort({
          client: { kind: 'shell', pid: session.pid }, project: projectKey,
          sessionId: 'shell-' + generation, sessionType: bench ? 'bench' : 'logic',
          action, outcome: authorized ? (result?.ok === true ? 'succeeded' : 'failed') : 'blocked',
          code: !authorized ? 'session/scope-required' : result?.ok === true ? null
            : standardCodes.has(code) ? code : 'host/internal',
          details: { reason: authorized ? 'authorized' : result.error.details.reason, action: operation },
        });
        Promise.resolve(pending).catch(() => {});
      } catch { /* audit failure cannot alter a decision */ }
      return result;
    }

    let listener;
    try {
      // Only a Host selector crosses this boundary. Never spread RPC params
      // into a scope, grant, principal or action.
      if (binding.unexpected) return finish(denied('unexpected-selector'));
      if (!binding.allowed || !current()) return finish(denied('access-denied'));
      const cancelled = new Promise((_, reject) => {
        listener = addAbortListener(signal, () => reject(new Error('cancelled')));
      });
      const wait = work => Promise.race([work, cancelled]);
      const resolve = () => wait(resolveFolder(projects, session.folder, signal));
      const match = await resolve();
      if (match?.key !== projectKey || !current()) return finish(denied('project-mismatch'));
      const prepared = await wait(prepare(context));
      if (!current()) return finish(denied('access-denied'));
      const confirmed = await resolve();
      if (confirmed?.key !== projectKey || confirmed.workspace !== match.workspace || !current()) {
        return finish(denied('project-mismatch'));
      }
      if (!list && authorizeDevice?.(context, prepared) !== true) return finish(denied('device-denied'));
      if (!current()) return finish(denied('access-denied'));
      const result = await wait(commit(context, prepared));
      if (!current()) return finish(denied('access-denied'));
      const final = await resolve();
      if (final?.key !== projectKey || final.workspace !== match.workspace || !current()) {
        return finish(denied('project-mismatch'));
      }
      if (result === false || ['host/unauthorized', 'logic/authorization-denied', 'session/scope-required']
        .includes(result?.error?.code)) return finish(denied('device-denied'));
      return finish(result, true);
    } catch {
      return finish(denied(signal.aborted ? 'cancelled' : 'binding-unavailable'));
    } finally {
      listener?.[Symbol.dispose]();
    }
  }
  return Object.freeze({ capture, run });
}
