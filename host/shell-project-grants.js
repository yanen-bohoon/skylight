import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { mcpProjectKeyProblem } from './project-scope.js';
import { LOGIC_TOOL_ACTIONS } from './logic-contract.js';
import {
  BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION,
} from './bench-audit-actions.js';

// Keep individual operations explicit. Extending a tool must not grant its new operations.
const readsAndControls = new Map([
  [BENCH_LIST_AUDIT_ACTION, [undefined]],
  [BENCH_RESOLVE_AUDIT_ACTION, [undefined]],
  [BENCH_IDENTIFY_AUDIT_ACTION, [undefined]],
  [LOGIC_TOOL_ACTIONS.logic_session, ['list', 'open', 'close', 'status']],
  [LOGIC_TOOL_ACTIONS.logic_capture, ['config', 'start_burst', 'start_stream', 'stop']],
  [LOGIC_TOOL_ACTIONS.logic_read, ['samples', 'events']],
  [LOGIC_TOOL_ACTIONS.logic_edges, ['edges', 'measure']],
]);

function directory(path) {
  if (!isAbsolute(path)) throw new Error('absolute directory required');
  const canonical = realpathSync.native(path);
  const info = statSync(canonical, { bigint: true });
  if (!info.isDirectory() || !info.ino) throw new Error('directory identity unavailable');
  return { canonical, identity: [canonical, String(info.dev), String(info.ino), String(info.birthtimeNs)] };
}

// Pin both the workspace and its registered roots. Never choose between nested projects.
function resolveProject(projects, session) {
  const workspace = directory(session.folder);
  const roots = [];
  let matched = false;
  for (const project of projects) {
    if (project.legacy === true) continue;
    if (project.legacy !== undefined && project.legacy !== false) return null;
    if (!Array.isArray(project.folders) || mcpProjectKeyProblem(project.key) !== null) return null;
    let contains = false;
    for (const folder of project.folders) {
      const root = directory(folder);
      const rest = relative(root.canonical, workspace.canonical);
      if (isAbsolute(rest) || rest === '..' || rest.startsWith('..' + sep)) continue;
      if (project.key !== session.projectKey) return null;
      roots.push(root.identity);
      contains = true;
    }
    if (contains && matched) return null;
    matched ||= contains;
  }
  return matched ? JSON.stringify([workspace.identity, roots]) : null;
}

// The Host creates one frozen request { connection, session, selector } per
// accepted frame, before queueing. Reuse that identity across all gate instances
// and retries. Only authenticatedPipe may supply it, never the caller. Session
// identity pins the project, generation and abort signal. The selector is frozen.
const frames = new WeakMap();

// registeredProjects returns a stable immutable ProjectRegistry.list() snapshot
// per revision, invalidated synchronously before mutation. Abort the session on
// switch, disconnect, revocation or emergency stop. No RPC or token fallback.
export function createShellProjectGrants({ connection, selector, authenticatedPipe, registeredProjects } = {}) {
  let pipe, request, session, frame, action, operation, write;
  let bound;
  const owner = Symbol();

  function current() {
    if (!frame || frame.revoked || (frame.owner && frame.owner !== owner)) return false;
    try {
      if (authenticatedPipe(connection) !== pipe || pipe.session !== session || pipe.request !== request
        || registeredProjects() !== frame.projects || resolveProject(frame.projects, session) !== frame.identity
        || pipe.isCurrent() !== true || session.signal.aborted) frame.revoked = true;
    } catch {
      frame.revoked = true;
    }
    return !frame.revoked && (!frame.owner || frame.owner === owner);
  }

  function initialize() {
    if (!connection || typeof connection !== 'object' || !Object.hasOwn(selector, 'action')
      || Reflect.ownKeys(selector).some(key => key !== 'action' && key !== 'operation')) return;
    ({ action, operation } = selector);
    write = action === 'bench.bind' || action === 'bench.unbind';
    if (write ? operation !== undefined : !readsAndControls.get(action)?.includes(operation)) return;

    pipe = authenticatedPipe(connection);
    if (!Object.isFrozen(pipe) || pipe.hostCreated !== true || pipe.privatePipe !== true
      || pipe.sameUser !== true || pipe.sameLoginSession !== true) return;
    session = pipe.session;
    request = pipe.request;
    if (!request || typeof request !== 'object' || !Object.isFrozen(request)
      || request.connection !== connection || request.session !== session
      || request.selector !== selector || !Object.isFrozen(selector)) return;
    if (!Object.isFrozen(session) || session.kind !== 'shell' || session.actor !== 'human'
      || session.agent != null || session.root === true || session.token != null || session.rootToken != null
      || !Number.isSafeInteger(session.pid) || session.pid <= 0
      || !Number.isSafeInteger(session.generation) || session.generation < 0
      || !(session.signal instanceof AbortSignal) || session.signal.aborted
      || mcpProjectKeyProblem(session.projectKey) !== null || session.projectKey.trim() !== session.projectKey
      || pipe.isCurrent() !== true) return;
    const projects = registeredProjects();
    if (!Array.isArray(projects) || !Object.isFrozen(projects)) return;
    const identity = resolveProject(projects, session);
    if (identity === null) return;
    // A retry must not recapture a replacement project or clear revocation.
    if (!frames.has(request)) frames.set(request, { projects, identity, revoked: false, owner: null });
    frame = frames.get(request);
  }
  try { initialize(); } catch { frame = undefined; }

  function check(candidate, context, writing) {
    if (!frame || candidate !== session || writing !== write || !context || !Object.isFrozen(context)
      || (bound && bound !== context) || context.generation !== session.generation
      || context.signal !== session.signal || context.projectKey !== session.projectKey
      || context.action !== action || context.operation !== operation || !current()) return false;
    bound = context;
    return true;
  }

  return Object.freeze({
    authenticatedShell: peer => peer === connection && current() ? session : null,
    hasAccess: (candidate, context) => check(candidate, context, false),
    hasWriteAccess: (candidate, context) => check(candidate, context, true),
    // Invoke at the final synchronous side effect, inside the handler's device,
    // ownership, lease, takeover, audit and CAS guards. Keep live checks usable
    // for post-commit verification by the project binding.
    commit(peer, context, start) {
      if (peer !== connection || !bound || bound !== context || typeof start !== 'function') return false;
      // Live checks can re-enter. No callbacks or awaits between test and claim.
      if (!current() || frame.owner) return false;
      frame.owner = owner;
      return start();
    },
  });
}
