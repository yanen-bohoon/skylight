import { createBenchShellPipe as privatePipe } from './bench-shell-pipe.js';
import { createShellProjectGrants as localGrants } from './shell-project-grants.js';
import { addAbortListener } from 'node:events';
import { auditRejectedSelector, createShellProjectBinding } from './shell-project-binding.js';
import { BENCH_LIST_AUDIT_ACTION } from './bench-audit-actions.js';
import { LOGIC_TOOL_ACTIONS } from './logic-contract.js';

function snapshot(rows) {
  return Object.freeze(rows.map(({ key, legacy, folders }) => {
    if (!Array.isArray(folders)) throw new Error('invalid registration');
    return Object.freeze({ key, legacy, folders: Object.freeze([...folders]) });
  }));
}

function bestEffort(run) {
  try { Promise.resolve(run()).catch(() => {}); } catch { /* Never change the grant decision. */ }
}

// ProjectRegistry signals changes at enqueue time. Other stores must route
// all mutations through the facade. Only Host code supplies installation trust.
export function createShellProjectHost({
  createBenchShellPipe = privatePipe, createShellProjectGrants = localGrants, projects, audit, currentProject,
  installRoot, sha256, trustedInstall, withExclusiveLaunch,
  prepare, authorizeDevice, commit, cleanup, publish, allowWrites = false,
} = {}) {
  if ([createBenchShellPipe, createShellProjectGrants, projects?.list, audit?.recordBestEffort,
    currentProject, prepare, authorizeDevice, commit, cleanup].some(fn => typeof fn !== 'function')) {
    throw new Error('incomplete Shell dependencies');
  }
  let active;
  let halted = false;
  let writing = 0;
  let cleaning = false;

  async function release(session) {
    cleaning = true;
    try {
      if (await cleanup(session) === false) halted = true;
    } catch {
      halted = true;
    } finally {
      cleaning = false;
    }
  }

  function invalidate() {
    const previous = active;
    active = undefined;
    previous?.handle?.close();
  }

  const unsubscribe = projects.onChanging?.(invalidate);
  const mutate = method => async input => {
    writing++;
    try {
      invalidate();
      return await projects[method](input);
    } finally {
      writing--;
    }
  };
  const registry = Object.freeze({
    list: () => projects.list(), create: mutate('create'), rename: mutate('rename'), delete: mutate('delete'),
  });

  async function open(...args) {
    if (args.length || halted || active || writing || projects.changing || cleaning) throw new Error('shell launch denied');
    const owner = {};
    active = owner;
    try {
      const project = currentProject();
      const rows = snapshot(await projects.list());
      const live = () => active === owner && !halted && !writing && !projects.changing;
      if (currentProject() !== project || !live()) throw new Error('registration changed');
      const registeredProjects = () => live() ? rows : null;
      const pipe = createBenchShellPipe({
        installRoot, sha256, trustedInstall, withExclusiveLaunch, bindWrites: true, publish,
        onInvalidAction: session => auditRejectedSelector(audit, session),
        currentProject: () => currentProject() === project && live() ? project : null,
        createGrants({ connection, selector, authenticatedPipe }) {
          const session = authenticatedPipe(connection)?.session;
          if (!session) throw new Error('private pipe required');
          if (!owner.session) {
            owner.session = session;
            addAbortListener(session.signal, () => release(session));
          }
          if (session !== owner.session) throw new Error('session changed');
          const gate = createShellProjectGrants({ connection, selector, authenticatedPipe, registeredProjects });
          // The pipe stops before binding.run on admission failure. Audit there
          // only, leaving all post-admission outcomes to the binding.
          let admitted = false;
          function blocked() {
            bestEffort(() => audit.recordBestEffort({
              client: { kind: 'shell', pid: session.pid }, project: session.projectKey,
              sessionId: 'shell-' + session.generation,
              sessionType: selector.action.startsWith('bench.') ? 'bench' : 'logic',
              action: selector.action, outcome: 'blocked', code: 'session/scope-required',
              details: { reason: 'access-denied', action: selector.operation },
            }));
            return false;
          }
          return Object.freeze({
            authenticatedShell(peer) {
              const candidate = gate.authenticatedShell(peer);
              if (!candidate && !admitted) blocked();
              return candidate;
            },
            hasAccess(candidate, context) {
              const allowed = gate.hasAccess(candidate, context) === true;
              if (!allowed && !admitted) return blocked();
              admitted ||= allowed;
              return allowed;
            },
            hasWriteAccess(candidate, context) {
              if (allowWrites !== true) return blocked();
              const allowed = gate.hasWriteAccess(candidate, context) === true;
              if (!allowed && !admitted) return blocked();
              admitted ||= allowed;
              return allowed;
            },
            commit: gate.commit,
          });
        },
        createBinding: ({ authenticatedShell, hasAccess }) => createShellProjectBinding({
          authenticatedShell, hasAccess, projects: { list: registeredProjects }, audit, bindWrites: true,
        }),
        prepare({ start, ...ctx }) { return prepare(Object.freeze(ctx)); },
        authorizeDevice,
        commit(ctx, prepared) {
          const list = ctx.action === BENCH_LIST_AUDIT_ACTION
            || (ctx.action === LOGIC_TOOL_ACTIONS.logic_session && ctx.operation === 'list');
          // Keep the pipe's one-use claim inside downstream ownership/CAS guards.
          let revoked = false;
          const start = effect => {
            if (!list && authorizeDevice(ctx, prepared) !== true) revoked = true;
            return !revoked && ctx.start(effect);
          };
          return Promise.resolve(commit(Object.freeze({ ...ctx, start }), prepared))
            .then(result => revoked ? false : result);
        },
      });
      owner.pipe = pipe;
      owner.handle = pipe.open();
      if (!live()) {
        owner.handle.close();
        throw new Error('registration changed');
      }
      owner.handle.closed.then(() => {
        if (active === owner) active = undefined;
      });
      return owner.handle;
    } catch (error) {
      if (active === owner) invalidate();
      throw error;
    }
  }

  function emergencyStop() {
    halted = true;
    try { active?.pipe?.emergencyStop(); }
    finally {
      unsubscribe?.();
      invalidate();
    }
  }
  return Object.freeze({ open, emergencyStop, registry, invalidate });
}
