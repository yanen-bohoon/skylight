import { isUpdateBlockedAction } from './actions.js';
import { beginHostHardwareOperation, endHostHardwareOperation } from './update-activity-lease.js';
import { createShellProjectHost } from './shell-project-host.js';
import { benchToolArgumentFailure } from './bench-mcp-face.js';
import { failure } from './operation-result.js';

const methods = new Map([
  ['bench.list', ['list', 'benchList']], ['bench.resolve', ['resolve', 'benchResolve']],
  ['bench.identify', ['identify', 'benchResolve']], ['bench.bind', ['write', 'benchBind']],
  ['bench.unbind', ['write', 'benchBind']],
]);

// Only the embedding Host supplies installation trust, selection and local
// device policy. A pipe frame selects a verb, never a principal or a project.
export function createPrivateShell(options) {
  const { source, projects, audit, controlAuthorizer, policy } = options;
  const { commit, cleanup: release } = shellHandlers(options);
  const { installRoot, sha256, trustedInstall, withExclusiveLaunch, currentProject,
    selectedArguments, authorizeDevice, publish, cleanup } = source;
  if ([selectedArguments, authorizeDevice, publish, cleanup, currentProject, trustedInstall,
    withExclusiveLaunch].some(fn => typeof fn !== 'function')) throw new Error('incomplete private Shell');
  const record = Object.freeze({ kind: 'shell' });
  const scopeOf = projectKey => Object.freeze({ level: 'project', projectKey });
  const host = createShellProjectHost({
    projects, audit, installRoot, sha256, trustedInstall, withExclusiveLaunch,
    cleanup: release,
    allowWrites: policy.benchBind === true,
    currentProject() {
      const project = currentProject();
      return project && !controlAuthorizer.isRevoked(scopeOf(project.projectKey), record) ? project : null;
    },
    async prepare(ctx) {
      const args = structuredClone(await selectedArguments(ctx));
      if (!args || Array.isArray(args) || Object.getPrototypeOf(args) !== Object.prototype
        || ['project', 'projectKey', 'action', 'scope', 'client', 'agent', 'token', 'root']
          .some(key => Object.hasOwn(args, key))) throw new Error('invalid Shell selection');
      return Object.freeze(args);
    },
    authorizeDevice,
    publish(ctx, result) {
      publish(Object.freeze({ projectKey: ctx.projectKey, generation: ctx.generation,
        action: ctx.action, operation: ctx.operation, result }));
    },
    commit,
  });
  const unsubscribe = controlAuthorizer.onRevoke(scope => {
    if (controlAuthorizer.isRevoked(scope, record)) {
      try { if (currentProject()?.projectKey !== scope.projectKey) return; } catch { /* fail closed */ }
      host.invalidate();
    }
  });
  return Object.freeze({
    open: host.open, invalidate: host.invalidate,
    emergencyStop() {
      unsubscribe();
      host.emergencyStop();
    },
  });
}

export function shellHandlers({ source, controlAuthorizer, bench, logic, policy, shellCommits, updateActivity }) {
  const { authorizeDevice, cleanup } = source;
  const record = Object.freeze({ kind: 'shell' });
  const scopeOf = projectKey => Object.freeze({ level: 'project', projectKey });
  return {
    async cleanup(session) {
      const released = logic?.releaseShell(session.signal);
      const result = await Promise.allSettled([released, (async () => cleanup(session))()]);
      return result.every(item => item.status === 'fulfilled' && item.value !== false);
    },
    async commit(ctx, args) {
      const { projectKey, signal, action, operation } = ctx;
      const scope = scopeOf(projectKey);
      const client = { kind: 'shell', pid: ctx.pid };
      const live = () => ctx.isCurrent() && !controlAuthorizer.isRevoked(scope, record)
        && (action === 'bench.list' || (action === 'logic.session' && operation === 'list')
          || authorizeDevice(ctx, args) === true) && ctx.isCurrent();
      const liveAuthorize = () => live() ? { scope, record } : null;
      const disabled = () => failure('mcp/module-disabled', 'Shell operation unavailable');
      if (!methods.has(action)) {
        if (!policy.logic || !logic) return disabled();
        const params = { ...args, projectKey, action: operation };
        let lease, release;
        try {
          if (isUpdateBlockedAction(action, params)) {
            if (updateActivity) {
              lease = beginHostHardwareOperation(updateActivity, action);
              if (!lease.allowed) return failure('device/busy', 'Update in progress');
            }
            release = bench?.reserveControl?.(action, params);
            if (release === null) return failure('device/busy', 'Bench binding change in progress');
          }
          return await ctx.start(() => logic.command({
            ctx: { scope, liveAuthorize, controlAuthorizer, signal, isCurrent: live },
            action, params, client,
          }));
        } finally {
          release?.();
          if (lease?.allowed) endHostHardwareOperation(updateActivity, lease.token);
        }
      }
      const [method, flag] = methods.get(action);
      if (!policy[flag] || !bench?.[method]) return disabled();
      const tool = action.replace('.', '_');
      const input = { ...args, project: projectKey };
      if (method === 'list') input.includeBindings = true;
      const problem = benchToolArgumentFailure(tool, input);
      if (problem) return problem;
      const request = { projectKey, scope, liveAuthorize, client, signal, tool, args: input };
      if (method !== 'write') return ctx.start(() => bench[method](request));
      // The control consumes this capability inside the registry rename guard.
      shellCommits.set(request, ctx.start);
      const result = await bench.write(request);
      if (!result.ok || !policy.benchList || !live()) return result;
      const inventory = await bench.list({ projectKey, scope, client, signal,
        args: { project: projectKey, includeBindings: true } });
      return { ...result, inventory };
    },
  };
}
