import { addAbortListener } from 'node:events';
import { createShellProjectBinding } from './shell-project-binding.js';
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

// Internal only. All registry writers must use the returned facade. No launcher,
// device handler or installation trust is supplied by default.
export function createShellProjectHost({
  createBenchShellPipe, createShellProjectGrants, projects, audit, currentProject,
  installRoot, sha256, trustedInstall, withExclusiveLaunch,
  prepare, authorizeDevice, commit, cleanup,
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
    if (args.length || halted || active || writing || cleaning) throw new Error('shell launch denied');
    const owner = {};
    active = owner;
    try {
      const project = currentProject();
      const rows = snapshot(await projects.list());
      const live = () => active === owner && !halted && !writing;
      if (currentProject() !== project || !live()) throw new Error('registration changed');
      const registeredProjects = () => live() ? rows : null;
      const pipe = createBenchShellPipe({
        installRoot, sha256, trustedInstall, withExclusiveLaunch,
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
            hasWriteAccess: blocked,
            commit: gate.commit,
          });
        },
        createBinding: ({ authenticatedShell, hasAccess }) => createShellProjectBinding({
          authenticatedShell, hasAccess, projects: { list: registeredProjects }, audit,
        }),
        prepare({ start, ...ctx }) { return prepare(Object.freeze(ctx)); },
        authorizeDevice,
        commit(ctx, prepared) {
          const list = ctx.action === BENCH_LIST_AUDIT_ACTION
            || (ctx.action === LOGIC_TOOL_ACTIONS.logic_session && ctx.operation === 'list');
          // Keep the pipe's one-use claim inside downstream ownership/CAS guards.
          const start = effect => (list || authorizeDevice(ctx, prepared) === true) && ctx.start(effect);
          return commit(Object.freeze({ ...ctx, start }), prepared);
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
    active?.pipe?.emergencyStop();
    invalidate();
  }
  return Object.freeze({ open, emergencyStop, registry, invalidate });
}
