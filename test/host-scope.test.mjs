import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ClientRegistry, clientTokenOf } from '../host/client-registry.js';
import { SCOPE_REQUIRED_CODE, TOKEN_HEADER } from '../host/protocol.js';

/**
 * U7 契约 §4.1 K3 + §9.1 第 12 条：payload 里的 `scope`/`projectKey` **只是提示**。
 *
 * 权威作用域只有一个来源——令牌绑定（`client-registry.scopeOf(token)` 现取一次）。
 * 本文件只断言这一条信任边界：请求自报的作用域与绑定值冲突即 `session/scope-required`，
 * 不冲突时也只是"恰好同向"，不会让作用域变宽。
 */

/** 43 字符 base64url 的假 root token。 */
const rootToken = () => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + 3) & 0xff)).toString('base64url');

/** 一个用 root token 注册过、绑定在 `projectKey` 上的项目级客户端。 */
function registered(projectKey = 'C:/work/a', kind = 'mcp') {
  const registry = new ClientRegistry({ rootToken: rootToken() });
  const registeredClient = registry.register({ kind, projectKey, agent: 'u7', pid: 4242 });
  return { registry, token: registeredClient.token, registeredClient };
}

const requestWith = (token, { header = true } = {}) => (header
  ? { headers: { [TOKEN_HEADER]: token }, url: '/rpc' }
  : { headers: {}, url: `/events?token=${token}` });

test('scope: projectKey from payload is a hint only', () => {
  const { registry, token } = registered('C:/work/a');

  // ① 绑定项目自身：提示与绑定值同向，所以放行，且拿到的是**绑定**作用域。
  const sameProject = registry.authorize(token, { projectKey: 'C:/work/a' });
  assert.deepEqual(sameProject.scope, { level: 'project', projectKey: 'C:/work/a' });

  // ② 提示写了别的项目：越权，不是参数写错，所以是 session/scope-required。
  assert.throws(
    () => registry.authorize(token, { projectKey: 'C:/work/b' }),
    (error) => error.code === SCOPE_REQUIRED_CODE && error.code === 'session/scope-required',
  );

  // ③ 提示自报 global：项目级令牌在任何 kind 下都拿不到 global（只有 root token = 壳）。
  assert.throws(
    () => registry.authorize(token, { scope: { level: 'global' } }),
    (error) => error.code === SCOPE_REQUIRED_CODE,
  );

  // ④ 提示里塞满字段也不会加宽：缺省提示 = 绑定值，权威作用域始终来自令牌。
  assert.deepEqual(registry.authorize(token, undefined).scope, { level: 'project', projectKey: 'C:/work/a' });
  assert.deepEqual(registry.authorize(token, { scope: {} }).scope, { level: 'project', projectKey: 'C:/work/a' });
});

test('scope: a hint that agrees with the binding still cannot widen it', () => {
  const { registry, token } = registered('C:/work/a');

  // 冲突的每一处提示都要被拒：projectKey、scope.projectKey、level:'global' 各试一遍。
  for (const hint of [
    { projectKey: 'C:/work/b' },
    { scope: { level: 'project', projectKey: 'C:/work/b' } },
    { scope: { level: 'global', projectKey: 'C:/work/a' } },
    { scope: { level: 'session' } },
  ]) {
    assert.throws(
      () => registry.authorize(token, hint),
      (error) => error.code === SCOPE_REQUIRED_CODE,
      `hint ${JSON.stringify(hint)} must be refused`,
    );
  }

  // root token（壳）自报别的项目也只是提示：解析结果永远是 {level:'global'}，与提示无关。
  const root = registry.rootToken;
  assert.deepEqual(registry.authorize(root, { projectKey: 'C:/elsewhere' }).scope, { level: 'global' });
});

test('scope: scopeOf takes a token, never a caller-declared scope descriptor', () => {
  const { registry } = registered('C:/work/a');

  // 传对象而不传令牌 = 试图让调用方自报作用域：这不是令牌，按未知令牌判（host/unauthorized）。
  for (const selfReported of [{ level: 'global' }, { level: 'project', projectKey: 'C:/work/a' }, null, undefined]) {
    assert.throws(
      () => registry.scopeOf(selfReported),
      (error) => error.code === 'host/unauthorized',
      `${JSON.stringify(selfReported)} is not a token`,
    );
  }
});

test('scope: the action entry point reads the token off the request and resolves once', () => {
  const { registry, token } = registered('C:/work/a');

  // clientTokenOf 只提取；scopeOf 才是校验点。两者分开，动作层没有第二条判据。
  const request = requestWith(token);
  assert.equal(clientTokenOf(request), token);
  assert.deepEqual(registry.authorize(clientTokenOf(request), {}).scope, { level: 'project', projectKey: 'C:/work/a' });

  // WS 的 ?token= 同样只提取不校验（坏令牌由 scopeOf 判，不在 clientTokenOf 里判）。
  assert.equal(clientTokenOf(requestWith('not-a-real-token', { header: false })), 'not-a-real-token');
  assert.throws(() => registry.scopeOf('not-a-real-token'), (error) => error.code === 'host/unauthorized');
});
