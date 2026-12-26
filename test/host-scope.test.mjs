import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientRegistry, clientTokenOf } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS, SCOPE_REQUIRED_CODE, TOKEN_HEADER } from '../host/protocol.js';
import { createActionDispatcher } from '../host/actions.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';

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

test('scope 5: level session is rejected with session/validation-failed (Δ1)', async () => {
  // §5-4 Δ1：`level:'session'` 不在提示白名单里。参数校验先于授权点，所以码是
  // `session/validation-failed`（"显式拒绝"），不是 scope-required（"越权"）。
  const { registry, token } = registered('C:/work/a');
  let calls = 0;
  const dispatcher = createActionDispatcher({
    clientRegistry: registry,
    services: { sessions: { listSessions() { calls += 1; return []; } } },
  });
  const result = await dispatcher.dispatch(
    actionRequest('sessions.list', { scope: { level: 'session' } }, token),
    { token },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/validation-failed', 'Δ1：级别白名单在参数层');
  assert.match(result.error.message, /scope\.level/);
  assert.equal(calls, 0, '参数形状错不许走到服务层');
});

test('token: unknown or revoked token is host/unauthorized, never a silent fallback', async () => {
  // §4.1：未知/已撤销/缺失一律 host/unauthorized；没有"回落成 global"或"当成匿名"的第二条路。
  const { registry, registeredClient } = registered('C:/work/a');
  let calls = 0;
  const dispatcher = createActionDispatcher({
    clientRegistry: registry,
    services: { sessions: { listSessions() { calls += 1; return []; } } },
  });
  const unknown = 'x'.repeat(43); // 形状合法但从未注册
  for (const [label, token] of [['unknown', unknown], ['missing', undefined]]) {
    const result = await dispatcher.dispatch(actionRequest('sessions.list', {}, token), { token });
    assert.equal(result.ok, false, label);
    assert.equal(result.error.code, 'host/unauthorized', label);
  }
  assert.equal(registry.revoke(registeredClient.token), true, '撤销成功');
  const revoked = await dispatcher.dispatch(
    actionRequest('sessions.list', {}, registeredClient.token),
    { token: registeredClient.token },
  );
  assert.equal(revoked.ok, false, '撤销后的令牌不再是令牌');
  assert.equal(revoked.error.code, 'host/unauthorized');
  assert.equal(calls, 0, '三种无效令牌一次都不碰服务');
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 动作面的一条请求（`/rpc` 信封）：令牌与请求体分开给，和线上一致。 */
const actionRequest = (action, params, token) => ({
  action,
  params,
  client: { kind: 'shell', pid: 9 },
  token,
});

/**
 * K6 装配断言（§3.1 v4-B / 陷阱二）：`host.status`、`sessions.list`、`serial_status`
 * 三个读口都走 `listSessions({scope})`，作用域是**本次令牌现取**的那一个，
 * 动作层不缓存、不自拼、不事后过滤。
 */
test('assembly: host.status, sessions.list and serial_status all call listSessions({scope}) and never post-filter', async () => {
  // `serial_status`（MCP 工具 1）映射到 `host.status`（§4.7 D1）：两者是同一个读口。
  for (const action of ['host.status', 'sessions.list']) {
    const clients = new ClientRegistry({ rootToken: rootToken() });
    const projectToken = clients.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u10', pid: 7 }).token;
    const seen = [];
    const listed = [
      { id: 'serial-log-1', project: 'C:/work/a', sessionType: 'serial', state: 'open' },
      { id: 'serial-log-2', project: 'C:/work/b', sessionType: 'serial', state: 'open' },
    ];
    const service = {
      // 服务侧按 scope 筛：动作层拿到的永远已经是本项目那一份。
      listSessions: ({ scope } = {}) => {
        seen.push(scope);
        return scope.level === 'global' ? listed : listed.filter((entry) => entry.project === scope.projectKey);
      },
      findSerialSession: () => null,
    };
    const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service, host: {} } });

    // ① 项目级令牌：只看到自己那个项目，两个项目各一条、返回 1 条。
    // F1：登记 kind 是 mcp → 验证后仍按 mcp 收紧，需要匹配的 projectKey 提示。
    const projectResult = await dispatcher.dispatch(
      actionRequest(action, { projectKey: 'C:/work/a' }, projectToken),
      { token: projectToken },
    );
    assert.equal(projectResult.ok, true, JSON.stringify(projectResult.error));
    assert.equal(seen.length, 1, `${action}：listSessions 只被调用一次`);
    assert.deepEqual({ ...seen[0] }, { level: 'project', projectKey: 'C:/work/a' }, `${action}：传下去的是令牌绑定的作用域`);
    const sessions = action === 'host.status' ? projectResult.value.sessions : projectResult.value.sessions;
    assert.equal(sessions.length, 1, `${action}：返回的就是服务给的那一份（没有第二遍过滤，也没有漏筛）`);
    assert.equal(sessions[0].project, 'C:/work/a');

    // ② root token（壳）：global 是令牌给的，不是动作层自拼的；两条都回来。
    seen.length = 0;
    const rootResult = await dispatcher.dispatch(actionRequest(action, {}, clients.rootToken), { token: clients.rootToken });
    assert.equal(rootResult.ok, true, JSON.stringify(rootResult.error));
    assert.deepEqual({ ...seen[0] }, { level: 'global' }, `${action}：壳的作用域同样来自令牌`);
    assert.equal((action === 'host.status' ? rootResult.value.sessions : rootResult.value.sessions).length, 2);

    // ③ 提示冲突是越权（session/scope-required），而且一次都不碰服务。
    seen.length = 0;
    const denied = await dispatcher.dispatch(
      actionRequest(action, { projectKey: 'C:/work/b' }, projectToken),
      { token: projectToken },
    );
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, SCOPE_REQUIRED_CODE);
    assert.equal(seen.length, 0, `${action}：越权请求不许走到服务层`);
  }
});

test('scope: assembly: the action layer never filters arrays and never caches a scope', () => {
  // 结构断言（陷阱二的三条禁止）：去注释后，动作层里不许出现"拿全量再筛"或全局作用域常量。
  const source = readFileSync(path.join(ROOT, 'host/actions.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  for (const banned of ['scopeLevel', 'dshSessionId']) {
    assert.equal(source.includes(banned), false, `host/actions.js 不许出现 ${banned}：作用域只由令牌现取`);
  }
  // `GLOBAL_SCOPE` 只许出现在**端口占用判定**那一处：那是主机事实（谁占着 COM 口），
  // 不是"调用方看得见什么"；读会话的动作一律用令牌现取的那个 scope。
  // F7 后端口列表的处理器搬进了 `host/drivers/serial-port-catalog.js` 的能力声明，
  // 所以动作面必须一处都没有，唯一那处在驱动文件里。
  const globalUses = source.split('\n').filter((line) => line.includes('GLOBAL_SCOPE') && !line.startsWith('import '));
  assert.equal(globalUses.length, 0, 'GLOBAL_SCOPE 不许再留在动作面：端口占用判定已迁入驱动声明');
  const driverSource = readFileSync(path.join(ROOT, 'host/drivers/serial-port-catalog.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const driverGlobalUses = driverSource.split('\n').filter((line) => line.includes('GLOBAL_SCOPE') && !line.startsWith('import '));
  assert.equal(driverGlobalUses.length, 1, 'GLOBAL_SCOPE 只许用在端口感驱动的占用判定');
  assert.ok(driverGlobalUses[0].includes('listSessions({ scope: GLOBAL_SCOPE })'), '唯一那处是端口占用判定（读全机的"谁占着口"）');
  // 唯一允许的 `.filter(` 是 `serial.read` 按行号游标挑行（那是分页，不是项目过滤）。
  for (const line of source.split('\n').filter((text) => text.includes('.filter('))) {
    assert.ok(line.includes('line.seq >= from'), `动作层不许对服务返回的数组做二次过滤：${line.trim()}`);
  }
  assert.equal(/resolveScope\(/.test(source), false, '动作层不自己拼 {level, projectKey}');
  // 作用域只在一处现取：请求入口调过 `authorize`（`scopeOf` 只在注册表内部被问，动作层不自己解）。
  assert.ok(source.includes('clientRegistry.authorize('), '请求入口必须经唯一授权点 take 作用域');
  assert.equal(source.includes('.scopeOf('), false, '动作层不另调 scopeOf：那是第二条判据');
});

/* ────────────── U22：stdio 代理换出的项目级令牌（§9.3 ①②） ────────────── */

/**
 * 真 HTTP 的主机：`/client/register` 与 `/rpc` 走生产装配（注册表 + 分派器），只有会话服务
 * 是桩——这两条用例问的是"令牌能不能加宽作用域"，不是设备。
 */
async function startScopedHost(t) {
  const clients = new ClientRegistry({ rootToken: rootToken() });
  const listed = [
    { id: 'serial-a-1', project: 'C:/work/a', sessionType: 'serial', state: 'open' },
    { id: 'serial-b-1', project: 'C:/work/b', sessionType: 'serial', state: 'open' },
  ];
  const service = {
    // 服务侧按 scope 筛：动作层拿到的永远已经是本项目那一份。
    listSessions: ({ scope } = {}) => (scope?.level === 'global'
      ? listed
      : listed.filter((entry) => entry.project === scope?.projectKey)),
  };
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service, host: {} } });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  t.after(() => host.close());
  return { clients, base: `http://127.0.0.1:${port}` };
}

/** 代理启动时做的那一件事：root token → `kind:'mcp'` 的项目级令牌。 */
async function mcpProjectToken(base, rootTokenValue, project) {
  const response = await fetch(`${base}${ENDPOINTS.CLIENT_REGISTER}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: rootTokenValue },
    body: JSON.stringify({ kind: 'mcp', project, agent: 'u22', pid: 4242 }),
  });
  const payload = await response.json();
  assert.equal(response.status, 200, JSON.stringify(payload));
  assert.deepEqual(payload.scope, { level: 'project', projectKey: project });
  return payload.token;
}

/** 带令牌的一次 `/rpc`；`kind` 默认 `mcp`（权限仍由令牌定，kind 决定是否走 mcp 的令牌/提示校验）。 */
async function postRpc(base, token, action, params = {}, { kind = 'mcp' } = {}) {
  const response = await fetch(`${base}${ENDPOINTS.RPC}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify({ action, params, client: { kind, pid: 4242 } }),
  });
  return { status: response.status, body: await response.json() };
}

test('scope 1: an MCP token asking level global gets session/scope-required', async (t) => {
  const { clients, base } = await startScopedHost(t);
  const token = await mcpProjectToken(base, clients.rootToken, 'C:/work/a');

  // ① 提示自报 global：越权，不是参数错（§4.1 K3 第 3 条 / §9.3 ①）。
  const denied = await postRpc(base, token, 'host.status', { scope: { level: 'global' } });
  assert.equal(denied.status, 400, '越权是领域失败，不是 401（令牌本身有效）');
  assert.equal(denied.body.error.code, SCOPE_REQUIRED_CODE);
  assert.equal(denied.body.error.code, 'session/scope-required');

  // ② 同一把令牌不提 level、带匹配的 projectKey 提示：作用域仍是注册时定死的 project，只看到那个项目。
  const allowed = await postRpc(base, token, 'host.status', { projectKey: 'C:/work/a' });
  assert.equal(allowed.body.ok, true, JSON.stringify(allowed.body.error));
  assert.deepEqual(allowed.body.value.sessions.map((entry) => entry.id), ['serial-a-1']);

  // ③ v3 §5.4：mcp 请求缺 params.projectKey 提示一律越权；root token 也不能用于 client.kind:'mcp'。
  const noHint = await postRpc(base, token, 'host.status', {});
  assert.equal(noHint.status, 400);
  assert.equal(noHint.body.error.code, SCOPE_REQUIRED_CODE, 'mcp 缺 projectKey 提示是越权');
  const rootAsMcp = await postRpc(base, clients.rootToken, 'host.status', { projectKey: 'C:/work/a' });
  assert.equal(rootAsMcp.status, 400);
  assert.equal(rootAsMcp.body.error.code, SCOPE_REQUIRED_CODE, 'mcp 必须项目级令牌，root token 被拒');
});

test('scope 2: token bound to A with params.projectKey=B sees only A, B is session/scope-required', async (t) => {
  const { clients, base } = await startScopedHost(t);
  const token = await mcpProjectToken(base, clients.rootToken, 'C:/work/a');

  // ① 提示写 B：三条写法都越权，`params` 里的提示一条都加不宽作用域（§9.3 ②）。
  for (const hint of [
    { projectKey: 'C:/work/b' },
    { scope: { projectKey: 'C:/work/b' } },
    { scope: { level: 'project', projectKey: 'C:/work/b' } },
    { projectKey: 'C:/work/a', scope: { level: 'project', projectKey: 'C:/work/b' } },
  ]) {
    const denied = await postRpc(base, token, 'sessions.list', hint);
    assert.equal(denied.status, 400, `hint ${JSON.stringify(hint)}`);
    assert.equal(denied.body.error.code, SCOPE_REQUIRED_CODE, `hint ${JSON.stringify(hint)}`);
  }

  // ② 提示写自己那个项目：放行，而拿到的仍是绑定值那一份。
  const seenA = await postRpc(base, token, 'sessions.list', { projectKey: 'C:/work/a' });
  assert.equal(seenA.body.ok, true, JSON.stringify(seenA.body.error));
  assert.equal(seenA.body.value.projectKey, 'C:/work/a');
  assert.deepEqual(seenA.body.value.sessions.map((entry) => entry.project), ['C:/work/a']);

  // ③ v3 §5.4：mcp 请求必须有 params.projectKey 提示（只有 scope 提示不够），
  // 缺提示/只有 scope 提示一律越权且不泄露任何会话；带匹配提示只看到 A。
  for (const hint of [{}, { scope: { level: 'project', projectKey: 'C:/work/a' } }]) {
    const bare = await postRpc(base, token, 'host.status', hint);
    assert.equal(bare.status, 400, JSON.stringify(hint));
    assert.equal(bare.body.error.code, SCOPE_REQUIRED_CODE, JSON.stringify(hint));
    assert.equal(JSON.stringify(bare.body).includes('serial-a-1'), false, '被拒请求不返回会话');
  }
  const hintedA = await postRpc(base, token, 'host.status', { projectKey: 'C:/work/a' });
  assert.deepEqual(hintedA.body.value.sessions.map((entry) => entry.id), ['serial-a-1']);

  // ④ 对照：root token（壳，client.kind:'shell'）看得到两条——上面对 A 的"只看得到一条"不是服务空的假象。
  const shell = await postRpc(base, clients.rootToken, 'host.status', {}, { kind: 'shell' });
  assert.equal(shell.body.ok, true, JSON.stringify(shell.body.error));
  assert.equal(shell.body.value.sessions.length, 2);
});

/* ────────── U18：`logs.prune` 的作用域（§9.3 ③④，v4-D 写死「永不为 global」） ────────── */

const PRUNE_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PRUNE_DAY_MS = 24 * 60 * 60 * 1000;

/** 在真归档里落一条已收尾且超期的会话目录（保留期判据读 `meta.json` 的 `closedAt`）。 */
async function seedPrunableDir(archive, { projectKey, sessionId, closedDaysAgo = 10 }) {
  const createdAt = PRUNE_NOW - (closedDaysAgo + 1) * PRUNE_DAY_MS;
  const writer = await archive.openSession({ sessionId, projectKey, kind: 'serial', createdAt });
  writer.appendLines([{ text: 'boot', hostTime: createdAt }]);
  await writer.close();
  const metaPath = path.join(writer.directory, 'meta.json');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  writeFileSync(metaPath, `${JSON.stringify({ ...meta, closedAt: PRUNE_NOW - closedDaysAgo * PRUNE_DAY_MS })}\n`);
  return writer.directory;
}

/** 只装 logs 的动作面：活动会话名单由会话服务注入（动作层不猜"哪些还开着"）。 */
function pruneDispatcher(archive, registry) {
  return createActionDispatcher({
    clientRegistry: registry,
    services: {
      sessions: { listSessions: () => [], listOpenSessionIds: () => [] },
      logs: { archive },
    },
  });
}

const callPrune = (dispatcher, token, params) => dispatcher.dispatch(
  actionRequest('logs.prune', params, token),
  { token },
);

test('scope 3: logs.prune cannot cross projects', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-u18-scope-prune-'));
  try {
    const archive = new ChannelArchiveWriter({ directory, now: () => PRUNE_NOW, compressOnClose: false });
    const ownDir = await seedPrunableDir(archive, { projectKey: 'C:/work/a', sessionId: 'serial-log-a' });
    const otherDir = await seedPrunableDir(archive, { projectKey: 'C:/work/b', sessionId: 'serial-log-b' });
    const { registry, token } = registered('C:/work/a', 'cli');
    const dispatcher = pruneDispatcher(archive, registry);

    // ① 提示写别的项目：越权（不是参数错），一个目录都不许动、也不许走到服务层。
    for (const params of [
      { days: 3, projectKey: 'C:/work/b' },
      { days: 3, scope: { level: 'project', projectKey: 'C:/work/b' } },
    ]) {
      const denied = await callPrune(dispatcher, token, params);
      assert.equal(denied.ok, false, JSON.stringify(params));
      assert.equal(denied.error.code, SCOPE_REQUIRED_CODE, JSON.stringify(params));
      assert.equal(existsSync(ownDir), true, '越权请求不许先删自己的再报错');
      assert.equal(existsSync(otherDir), true, '越权请求一个目录都不许动');
    }

    // ② 不给提示：只清令牌绑定的项目，别人的目录一个不动（作用域永不为 global）。
    const allowed = await callPrune(dispatcher, token, { days: 3 });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.error));
    assert.equal(allowed.value.deleted, 1);
    assert.equal(existsSync(ownDir), false, '绑定项目的超期目录要删');
    assert.equal(existsSync(otherDir), true, '别的项目一个目录都不许动');

    // ③ 提示写自己那个项目：放行（与缺省同义，不构成加宽）。
    const same = await callPrune(dispatcher, token, { days: 3, projectKey: 'C:/work/a' });
    assert.equal(same.ok, true, JSON.stringify(same.error));
    assert.equal(same.value.deleted, 0, '已经清干净，再清就是 0 而不是报错');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('scope 4: root token must pass an explicit projectKey; missing/blank/uncategorized are rejected', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'dsh-u18-scope-root-'));
  try {
    const archive = new ChannelArchiveWriter({ directory, now: () => PRUNE_NOW, compressOnClose: false });
    const uncategorizedDir = await seedPrunableDir(archive, { projectKey: 'uncategorized', sessionId: 'serial-log-u' });
    const otherDir = await seedPrunableDir(archive, { projectKey: 'C:/work/b', sessionId: 'serial-log-b' });
    const { registry } = registered('C:/work/a');
    const rootTokenValue = registry.rootToken;
    const dispatcher = pruneDispatcher(archive, registry);

    // D9：root（非 MCP）也须显式给真实项目键；缺省/null/空串/纯空白/uncategorized 全是参数错，且一个目录都不动。
    for (const params of [
      { days: 3 },
      { days: 3, projectKey: null },
      { days: 3, projectKey: '' },
      { days: 3, projectKey: '   ' },
      { days: 3, projectKey: 'uncategorized' },
    ]) {
      const result = await callPrune(dispatcher, rootTokenValue, params);
      assert.equal(result.ok, false, `${JSON.stringify(params)} 必须被拒`);
      assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(result.error));
    }
    assert.equal(existsSync(uncategorizedDir), true, 'uncategorized 不再作为桶被清理');
    assert.equal(existsSync(otherDir), true, '缺省 projectKey 绝不升成 global：别的项目一个目录都不动');

    // 壳要清别的项目必须**显式**传 projectKey，一次只清一个项目——没有"清全部"的路径。
    const explicit = await callPrune(dispatcher, rootTokenValue, { days: 3, projectKey: 'C:/work/b' });
    assert.equal(explicit.ok, true, JSON.stringify(explicit.error));
    assert.equal(explicit.value.deleted, 1);
    assert.equal(existsSync(otherDir), false, '显式指定才清那一个项目');
    assert.equal(existsSync(uncategorizedDir), true, '未指定的 uncategorized 目录仍不动');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

