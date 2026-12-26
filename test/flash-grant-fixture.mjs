/**
 * 测试夹具：为走生产入口的既有生命周期用例自动签发短时 grant 并附加 grantRef。
 *
 * 只用于既有回归用例保留原断言；G4 的拒绝/过期/错绑/不扩权边界在专门用例里显式构造，
 * 不依赖这份夹具。
 */
import { resolveScope } from '../host/project-scope.js';

export function installFlashGrantFixture(root, { projectKey: defaultProjectKey } = {}) {
  const grants = new Map();
  let sequence = 0;
  const scopeOf = (projectKey) => resolveScope({ level: 'project', projectKey });
  const bindingOf = (id, projectKey) => {
    try {
      return root.sessions?.operationBindingOf?.(id, { scope: scopeOf(projectKey) }) ?? null;
    } catch {
      return null;
    }
  };
  const ensureGrantFor = (devSessionId, projectKey = defaultProjectKey) => {
    if (typeof devSessionId !== 'string' || devSessionId === '' || typeof projectKey !== 'string') return null;
    const binding = bindingOf(devSessionId, projectKey);
    if (binding === null || typeof binding.targetDeviceId !== 'string' || binding.targetDeviceId === '') return null;
    for (const grant of grants.values()) {
      if (grant.projectKey === projectKey && grant.deviceId === binding.targetDeviceId) return grant.id;
    }
    const id = `auto-grant-${++sequence}`;
    grants.set(id, {
      id,
      projectKey,
      deviceId: binding.targetDeviceId,
      actions: ['flash', 'erase', 'reset'],
      impact: ['all'],
      scope: 'device',
      // 既有回归用例可能注入推进到未来（如 2027）的假时钟；夹具 grant 仅用于保留原断言，
      // 过期/拒绝边界由专门 G4 用例显式构造并控制 expiresAt。
      expiresAt: 4_102_444_800_000,
    });
    return id;
  };
  root.flashGrants = () => [...grants.values()];
  const recordSession = (result, projectKey = defaultProjectKey) => {
    for (const session of [result?.session, result?.value?.session, result?.payload?.session]) {
      if (session !== null && typeof session === 'object' && typeof session.id === 'string') {
        ensureGrantFor(session.id, projectKey);
      }
    }
    return result;
  };
  const prepareFlashParams = (params, projectKey = defaultProjectKey) => {
    if (params === null || typeof params !== 'object' || Array.isArray(params)) return params;
    const destructive = params.action === 'flash' || params.action === 'erase' || params.action === 'reset';
    if (!destructive && params.resetAfter !== 'hard') return params;
    if (typeof params.grantRef === 'string' && params.grantRef !== '') return params;
    if (typeof params.devSessionId !== 'string' || params.devSessionId === '') return params;
    const grantId = ensureGrantFor(params.devSessionId, projectKey);
    return grantId === null ? params : { ...params, grantRef: grantId };
  };
  return { recordSession, prepareFlashParams, ensureGrantFor, grants };
}
