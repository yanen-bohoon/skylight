import { isUpdateBlockedAction } from './actions.js';
import { beginHostHardwareOperation, endHostHardwareOperation } from './update-activity-lease.js';
import { benchToolArgumentFailure } from './bench-mcp-face.js';
import { failure } from './operation-result.js';

const methods = new Map([
  ['bench.list', ['list', 'benchList']], ['bench.resolve', ['resolve', 'benchResolve']],
  ['bench.identify', ['identify', 'benchResolve']], ['bench.bind', ['write', 'benchBind']],
  ['bench.unbind', ['write', 'benchBind']],
]);

export function shellHandlers({ controlAuthorizer, bench, logic, policy, shellCommits, updateActivity }) {
  const record = Object.freeze({ kind: 'shell' });
  const scopeOf = projectKey => Object.freeze({ level: 'project', projectKey });
  return {
    async cleanup(session) {
      return !logic || await logic.releaseShell(session.signal);
    },
    async commit(ctx, args) {
      const { projectKey, signal, action, operation } = ctx;
      const scope = scopeOf(projectKey);
      const client = { kind: 'shell', pid: ctx.pid };
      const live = () => ctx.isCurrent() && !controlAuthorizer.isRevoked(scope, record);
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
            ctx: { scope, liveAuthorize, controlAuthorizer, signal, uiOwner: signal, isCurrent: live },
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
      shellCommits.set(request, ctx.grant);
      const result = await bench.write(request);
      if (!result.ok || !policy.benchList || !live()) return result;
      const inventory = await bench.list({ projectKey, scope, client, signal,
        args: { project: projectKey, includeBindings: true } });
      return { ...result, inventory };
    },
  };
}
