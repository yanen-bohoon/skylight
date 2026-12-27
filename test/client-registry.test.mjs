import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import {
  ClientRegistry,
  clientTokenOf,
  createClientRegistry,
  ROOT_TOKEN_BYTES,
  scopeOf,
  TOKEN_LENGTH,
} from '../host/client-registry.js';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION, TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';
import { discoveryFileName, resolveHostDirectory } from '../app/announce.mjs';
import { createMainHost } from '../app/main.mjs';
import { createHostServices as createRealHostServices } from '../app/services.mjs';

/**
 * U7 契约 §4.1（两种令牌 / K3 五条信任边界 / `clientTokenOf`）、§6（令牌与发现文件）、
 * §2.2（`client-registry` 只 `register`/`scopeOf`/`revoke`）、§9.1 第 12 条。
 *
 * 三条不变量在这里各有一条用例兜底：
 *   1. root token 只出现在发现文件里（43 字符 base64url，其它落点一处都不许有）；
 *   2. 项目级令牌在注册时定死项目，之后不可变；
 *   3. `scopeOf` 是唯一授权点，`clientTokenOf` 只提取不校验。
 */

const UNAUTHORIZED = 'host/unauthorized';

/** 假的 43 字符 root token（与主机同形状，不真的用随机源，用例才可复现）。 */
const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 7 + seed) & 0xff)).toString('base64url');

const rejects = (code) => (error) => error?.code === code;

/** 一个干净的临时夹具根（绝不往真实用户目录写）。 */
async function tempLayout(t) {
  const root = await mkdtemp(join(tmpdir(), 'u7-registry-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return {
    root,
    directory: join(root, 'skylight'),
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
  };
}

/** 递归审计完整夹具根里的所有文件，用来断言"which file holds the token"。 */
async function filesIn(directory) {
  const files = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push({
        name: relative(directory, full).split(sep).join('/'),
        text: await readFile(full, 'utf8'),
      });
    }
  }
  await walk(directory);
  return files.sort((left, right) => left.name.localeCompare(right.name));
}

test('token: root token is 43 base64url chars and never persisted outside the discovery file', async (t) => {
  const { root, directory, dataDir, logsDir } = await tempLayout(t);
  const registry = createClientRegistry();
  const rootToken = registry.rootToken;

  // ① 形状：32 字节随机 → base64url 43 字符（§4.1 / §6）。
  assert.equal(ROOT_TOKEN_BYTES, 32);
  assert.equal(TOKEN_LENGTH, 43);
  assert.equal(rootToken.length, 43);
  assert.match(rootToken, /^[A-Za-z0-9_-]{43}$/);
  // 每次运行一把新的：同一进程里两把令牌不相等（否则就是常量了）。
  assert.notEqual(createClientRegistry().rootToken, rootToken);

  // ② 发现文件确实把它写进去（U5 的 `createAnnouncement` 是 root token 的唯一出口），
  //    目录 0700 / 文件 0600 / 原子写。这里走真实组合根，不另造一份写文件逻辑。
  const pid = process.pid;
  const host = await createMainHost({
    directory,
    dataDir,
    logsDir,
    token: rootToken,
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    launcherMigration: null,
    warn: () => {},
  });
  t.after(() => host.dispose());
  assert.equal(host.state, 'running');
  const discoveryFile = join(directory, discoveryFileName(pid, rootToken));
  const discovery = JSON.parse(await readFile(discoveryFile, 'utf8'));
  assert.equal(discovery.token, rootToken);
  assert.equal(discovery.pid, pid);
  assert.equal(discovery.protocol, PROTOCOL_VERSION);
  assert.equal(discovery.devSessionModelVersion, DEV_SESSION_MODEL_VERSION);
  assert.ok(Object.hasOwn(discovery, 'url'), '契约内容 = url + root token + pid + 协议版本');
  // 发现文件里没有会话内容（只有 url/pid/令牌/协议/时间戳/锁线索）。
  assert.deepEqual(
    Object.keys(discovery).sort(),
    ['devSessionModelVersion', 'lock', 'pid', 'protocol', 'startedAt', 'token', 'url', 'v'],
  );
  // 0600 / 0700：POSIX 上可测，Windows 上 chmod 是空操作（`writeFileAtomically` 的既有口径）。
  if (process.platform !== 'win32') {
    assert.equal(statSync(discoveryFile).mode & 0o777, 0o600);
    assert.equal(statSync(directory).mode & 0o777, 0o700);
  }

  // ③ 递归审计完整夹具根（发现/数据/日志）：除发现文件外没有第二个文件持有它。
  const files = await filesIn(root);
  const holding = files.filter((file) => file.text.includes(rootToken)).map((file) => file.name);
  assert.deepEqual(holding, [['skylight', discoveryFileName(pid, rootToken)].join('/')]);

  // ④ 换项目注册也不会把 root token 落进任何记录里（注册表只在内存里，不落盘）。
  const { token: projectToken } = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u7', pid: 4242 });
  assert.notEqual(projectToken, rootToken);
  assert.equal(projectToken.length, 43);
  const after = await filesIn(root);
  assert.deepEqual(after.map((file) => file.name), files.map((file) => file.name));
  assert.deepEqual(after.filter((file) => file.text.includes(rootToken)).map((file) => file.name), holding);
  assert.deepEqual(after.filter((file) => file.text.includes(projectToken)), [], 'a project token is never persisted');
  // hello（管道）里也没有令牌：只有"有个主机、pid 是多少、通告文件在哪"（§6 R2）。
  assert.equal(JSON.stringify(host.hello()).includes(rootToken), false);

  // ④-b 负例：合成令牌落进数据/日志子目录时必须被同一递归扫描捕获，证明扫描范围未缩小。
  const syntheticToken = token43(99);
  assert.notEqual(syntheticToken, rootToken);
  assert.notEqual(syntheticToken, projectToken);
  const dataLeak = join(dataDir, 'nested', 'synthetic-token.json');
  const logsLeak = join(logsDir, 'nested', 'synthetic-token.log');
  await mkdir(join(dataDir, 'nested'), { recursive: true });
  await mkdir(join(logsDir, 'nested'), { recursive: true });
  await writeFile(dataLeak, JSON.stringify({ token: syntheticToken }), 'utf8');
  await writeFile(logsLeak, `synthetic ${syntheticToken}\n`, 'utf8');
  const leakScan = await filesIn(root);
  assert.deepEqual(
    leakScan.filter((file) => file.text.includes(syntheticToken)).map((file) => file.name).sort(),
    ['data/nested/synthetic-token.json', 'logs/nested/synthetic-token.log'],
    '递归扫描必须覆盖数据与日志根并能检出合成令牌落盘',
  );

  // ⑤ 目录口径：`%LOCALAPPDATA%\skylight\`（SKYLIGHT_HOME 可覆盖，测试永远给目录）。
  assert.equal(
    resolveHostDirectory({ env: { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, platform: 'win32', home: 'C:\\Users\\u' }),
    join('C:\\Users\\u\\AppData\\Local', 'skylight'),
  );
});

test('token: project token is bound to the project at register time and immutable', () => {
  const registry = createClientRegistry();
  const registered = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'codex', pid: 4242 });

  // 契约 §4.1 K3 第 5 条：记录是 {kind, projectKey, agent, pid, createdAt}，注册时定死。
  assert.deepEqual(
    { kind: registered.record.kind, projectKey: registered.record.projectKey, agent: registered.record.agent, pid: registered.record.pid },
    { kind: 'mcp', projectKey: 'C:/work/a', agent: 'codex', pid: 4242 },
  );
  assert.equal(registered.scope.level, 'project');
  assert.equal(registered.scope.projectKey, 'C:/work/a');
  // 注册的回报形状就是 /client/register 的响应（§4.1）。
  assert.deepEqual(Object.keys(registered).sort(), ['clientId', 'record', 'scope', 'token']);

  // 不可变：记录与作用域都是冻结的，赋值静默无效（严格模式下抛 TypeError），值本身也不变。
  assert.equal(Object.isFrozen(registered.record), true);
  assert.equal(Object.isFrozen(registered.scope), true);
  assert.throws(() => { registered.record.projectKey = 'C:/work/b'; }, TypeError);
  assert.equal(registered.record.projectKey, 'C:/work/a');
  assert.equal(registry.scopeOf(registered.token).projectKey, 'C:/work/a');

  // 要换项目只能重新注册（需要 root token = 壳/人的能力），旧令牌仍指向旧项目。
  const second = registry.register({ kind: 'cli', projectKey: 'C:/work/b', agent: 'codex', pid: 4243 });
  assert.notEqual(second.token, registered.token);
  assert.equal(registry.scopeOf(second.token).projectKey, 'C:/work/b');
  assert.equal(registry.scopeOf(registered.token).projectKey, 'C:/work/a');

  // 新注册的令牌各有一条记录，clientId 唯一。
  assert.equal(new Set([registered.clientId, second.clientId]).size, 2);

  // 每条记录都带着注册时刻（不是每次查询现取）。
  assert.equal(typeof registered.record.createdAt, 'number');
});

test('scope: unknown token → host/unauthorized (timingSafeEqual path)', async () => {
  const registry = createClientRegistry();
  const rootToken = registry.rootToken;
  const { token: projectToken } = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u7', pid: 4242 });

  // 形状正确的未知令牌、空串、非字符串、超长/过短，都是同一个码（不区分"格式错"与"没这条"）。
  for (const token of [token43(99), '', '   ', null, undefined, 42, 'x'.repeat(10_000), { level: 'global' }]) {
    assert.throws(() => registry.scopeOf(token), rejects(UNAUTHORIZED), `${String(token).slice(0, 20)} must be unauthorized`);
  }

  // 与真令牌只差一个字符：长度相等，仍必须判失败（比较走 timingSafeEqual 而不是 ===）。
  const nearMiss = `${projectToken.slice(0, -1)}${projectToken.endsWith('A') ? 'B' : 'A'}`;
  assert.equal(nearMiss.length, projectToken.length);
  assert.notEqual(nearMiss, projectToken);
  assert.throws(() => registry.scopeOf(nearMiss), rejects(UNAUTHORIZED));
  // 前缀（长度不同）同样拒绝，且不抛 RangeError（timingSafeEqual 对长度不等会抛）。
  assert.throws(() => registry.scopeOf(projectToken.slice(0, 20)), rejects(UNAUTHORIZED));
  assert.throws(() => registry.scopeOf(rootToken.slice(0, 20)), rejects(UNAUTHORIZED));

  // 比较本身是 timingSafeEqual：注入一个记录调用的替身，确认它真的被走了，而不是被短路。
  const calls = [];
  const timingSafeEqual = (left, right) => {
    calls.push([left.length, right.length]);
    return createHash('sha256').update(left).digest().equals(createHash('sha256').update(right).digest());
  };
  const watched = new ClientRegistry({ rootToken, timingSafeEqual });
  assert.deepEqual(watched.scopeOf(rootToken), { level: 'global' });
  assert.throws(() => watched.scopeOf(token43(7)), rejects(UNAUTHORIZED));
  assert.ok(calls.length >= 2, 'both the hit and the miss path compare through timingSafeEqual');
  assert.ok(calls.every(([left, right]) => left === right), 'never hand different-length buffers to timingSafeEqual');
});

test('scope: revoked token → host/unauthorized', () => {
  const registry = createClientRegistry();

  // 令牌存在且相等后才 revoke：真令牌 → true，再查就是 unauthorized。
  const registered = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u7', pid: 4242 });
  assert.deepEqual(registry.scopeOf(registered.token), { level: 'project', projectKey: 'C:/work/a' });
  assert.equal(registry.revoke(registered.token), true);
  assert.throws(() => registry.scopeOf(registered.token), rejects(UNAUTHORIZED));
  // 重复撤销是幂等的（已撤销的令牌不再持有任何作用域，但 revoke 不再报错）。
  assert.equal(registry.revoke(registered.token), false);

  // 撤销只影响被撤那把：另一把项目级令牌与 root token 照常。
  const other = registry.register({ kind: 'cli', projectKey: 'C:/work/a', agent: 'u7', pid: 4243 });
  assert.deepEqual(registry.scopeOf(other.token), { level: 'project', projectKey: 'C:/work/a' });
  assert.deepEqual(registry.scopeOf(registry.rootToken), { level: 'global' });

  // rotate：主机重启 = 两把全部失效（§4.1），旧客户端拿 host/unauthorized。
  const staleRoot = registry.rootToken;
  registry.rotateRootToken();
  assert.notEqual(registry.rootToken, staleRoot);
  assert.throws(() => registry.scopeOf(staleRoot), rejects(UNAUTHORIZED));
  assert.throws(() => registry.scopeOf(other.token), rejects(UNAUTHORIZED));
  assert.deepEqual(registry.scopeOf(registry.rootToken), { level: 'global' });
});

test('scope: scopeOf never returns level session', () => {
  const registry = createClientRegistry();
  // 所有可能的作用域来源都试一遍：root、绑定任意项目（含默认项目）、撤销前后、rotate 前后。
  const tokens = [
    registry.rootToken,
    registry.register({ kind: 'shell', projectKey: 'uncategorized', agent: null, pid: 1 }).token,
    registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u7', pid: 2 }).token,
    registry.register({ kind: 'cli', projectKey: '__proto__-ish', agent: 'u7', pid: 3 }).token,
  ];
  for (const token of tokens) {
    const scope = registry.scopeOf(token);
    assert.ok(['global', 'project'].includes(scope.level), `level ${scope.level} is not in the frozen enum`);
    assert.notEqual(scope.level, 'session');
  }

  // 注册时就算硬塞一个 self-reported 的 level，也不会进记录（记录只有 {kind, projectKey, agent, pid, createdAt}）。
  const sneaky = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', level: 'global', scope: { level: 'session' }, agent: 'u7', pid: 4 });
  assert.deepEqual(registry.scopeOf(sneaky.token), { level: 'project', projectKey: 'C:/work/a' });
  assert.deepEqual(Object.keys(sneaky.record).sort(), ['agent', 'createdAt', 'kind', 'pid', 'projectKey']);

  // 模块级帮助函数与实例方法同一判据：拿同一份注册表就得到同一份作用域。
  assert.deepEqual(scopeOf(registry.rootToken, { registry }), { level: 'global' });
  assert.deepEqual(Object.keys(scopeOf(registry.rootToken, { registry })), ['level']);
});

test('scope: clientTokenOf extracts and never validates', () => {
  const registry = createClientRegistry();
  const { token } = registry.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u7', pid: 4242 });

  // ① 提取：/rpc 走请求头，/events、/mcp 走 ?token=。
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER]: token }, url: '/rpc' }), token);
  assert.equal(clientTokenOf({ headers: {}, url: `/events?since=3&${TOKEN_QUERY}=${token}` }), token);
  assert.equal(clientTokenOf({ headers: {}, url: `/mcp?${TOKEN_QUERY}=${token}` }), token);
  // 头部优先于查询串（同一请求两者都有时，动作面认头）。
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER]: 'from-header' }, url: `/rpc?token=from-query` }), 'from-header');
  // 请求头大小写不敏感（Node 的 headers 对象本来就是小写，但假请求未必）。
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER.toUpperCase()]: token }, url: '/rpc' }), token);
  // URL 对象与绝对 URL 都认。
  assert.equal(clientTokenOf({ headers: {}, url: new URL(`http://127.0.0.1:1/events?${TOKEN_QUERY}=${token}`) }), token);

  // ② 缺失：返回 undefined，且绝不抛。
  for (const request of [
    {},
    { headers: {} },
    { headers: {}, url: '/rpc' },
    { headers: {}, url: '/events' },
    { headers: {}, url: '/events?token=' },
    { headers: {}, url: '/events?since=1&token' },
    { headers: { [TOKEN_HEADER]: '' } },
    { headers: { [TOKEN_HEADER]: ['a', 'b'] } },
    null,
    undefined,
    42,
    'not-a-request',
    { headers: new Map(), url: '/rpc' },
    { headers: {}, url: '::::not a url' },
  ]) {
    assert.equal(clientTokenOf(request), undefined, `${JSON.stringify(request)} must extract nothing`);
  }

  // ③ 只提取不校验：未知令牌、已撤销令牌、形状不对的令牌都原样被取出来；
  //    校验只发生在 scopeOf（缺失/不符 → host/unauthorized）。
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER]: 'not-a-token' } }), 'not-a-token');
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER]: 'x'.repeat(500) } }), 'x'.repeat(500));
  registry.revoke(token);
  assert.equal(clientTokenOf({ headers: { [TOKEN_HEADER]: token } }), token, 'a revoked token is still extracted');
  assert.throws(() => registry.scopeOf(clientTokenOf({ headers: { [TOKEN_HEADER]: token } })), rejects(UNAUTHORIZED));
  assert.throws(() => registry.scopeOf(clientTokenOf({ headers: {} })), rejects(UNAUTHORIZED));
});

test('registry: clientTokenOf is a free helper, not a method on the one authorization point', () => {
  // §2.2 / §4.1 v5-3：注册表的方法只有 register/scopeOf/revoke（外加提示判定 authorize）；
  // clientTokenOf 一旦成为实例方法，"提取"与"校验"就会在下一个调用点合成一处。
  const registry = createClientRegistry();
  assert.equal(typeof registry.register, 'function');
  assert.equal(typeof registry.scopeOf, 'function');
  assert.equal(typeof registry.revoke, 'function');
  assert.equal(typeof registry.clientTokenOf, 'undefined');
  assert.equal(typeof clientTokenOf, 'function');

  // 构造：不传 root token 时自己生成一把；形状不对的 root token 是装配错误，早抛。
  assert.equal(new ClientRegistry().rootToken.length, 43);
  assert.equal(new ClientRegistry({ rootToken: randomBytes(32).toString('base64url') }).rootToken.length, 43);
  assert.throws(() => new ClientRegistry({ rootToken: 'short' }), TypeError);
  assert.throws(() => registry.register({ kind: 'shell', projectKey: '   ' }), TypeError);
  assert.throws(() => registry.register({ kind: 'robot', projectKey: 'C:/a' }), TypeError);
});

test('DOT-002: production composition root wires one authorizer and revocation cancels pending flash before hardware', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dot002-composition-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  const directory = join(root, 'host');
  const dataDir = join(root, 'data');
  const logsDir = join(root, 'logs');
  const token = token43(1);
  const processesStarted = [];
  let releaseWait;
  const waitGate = new Promise((resolve) => { releaseWait = resolve; });
  const host = await createMainHost({
    directory,
    dataDir,
    logsDir,
    token,
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    launcherMigration: null,
    storageMigration: null,
    warn: () => {},
    services: ({ env, dataDir: d, logsDir: l, now, warn }) => {
      const services = createRealHostServices({
        env,
        dataDir: d,
        logsDir: l,
        now,
        warn,
        catalog: { list: async () => [{ path: 'COM7', stableId: 'A', pnpId: 'A' }], discover: async () => [{ path: 'COM7', stableId: 'A', pnpId: 'A' }], dispose() {} },
        transportFactory: () => ({
          async open() {}, async close() {},
          onClose() { return () => {}; }, onError() { return () => {}; }, onData() { return () => {}; },
          async write() {}, async setSignals() {},
        }),
        flashToolOptions: {
          processRunner: async (command, args) => {
            processesStarted.push({ command, args, argsList: Array.isArray(args) ? args : args?.args });
            return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\nWrote 16 bytes\nHash of data verified.\n', stderr: '' };
          },
          fileSystem: {
            async readFile() { return Buffer.alloc(16, 1); },
            async stat() { return { size: 16 }; },
            async mkdir() {}, async unlink() {},
          },
        },
      });
      return services;
    },
  });
  t.after(() => host.dispose());
  const services = host.services;
  const dispatcher = host.dispatcher;
  assert.equal(typeof services.controlAuthorizer.authorize, 'function');
  assert.equal(typeof dispatcher.controlAuthorizer?.authorize, 'function');
  assert.equal(services.controlAuthorizer, dispatcher.controlAuthorizer, '生产只实例化一个 authorizer');

  const clients = host.clients ?? dispatcher.clientRegistry ?? null;
  assert.ok(clients, '生产组合根必须暴露可信令牌注册表');
  const projectToken = clients.register({ kind: 'mcp', projectKey: 'dot002-project', agent: 'codex-full-access' }).token;
  const opened = await dispatcher.dispatch({
    action: 'serial.open',
    params: { projectKey: 'dot002-project', path: 'COM7', stableId: 'A', baudRate: 115200 },
    client: { kind: 'mcp', pid: 1 },
  }, { token: projectToken });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const devSessionId = opened.value.session.id;
  const sha256 = createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex');
  const session = services.sessions.findSerialSession({ sessionId: devSessionId, scope: { level: 'project', projectKey: 'dot002-project' } });
  // 模拟设备离线等待：waitForOnline 挂起直到令牌撤销后才放行上线。
  session.getState = () => 'waiting-device';
  session.waitForOnline = async () => {
    await waitGate;
    return { online: true, state: 'connected', lastSeen: Date.now() };
  };
  const flashPromise = dispatcher.dispatch({
    action: 'serial.flash',
    params: {
      projectKey: 'dot002-project', action: 'flash', devSessionId, firmwarePath: 'C:\\fw\\dot002.bin',
      offset: '0x10000', expectedChip: 'esp32s3', sha256, waitForDeviceMs: 5000, timeoutMs: 8000,
    },
    client: { kind: 'mcp', pid: 1 },
  }, { token: projectToken });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(clients.revoke(projectToken), true, '撤销可信项目令牌');
  assert.equal(processesStarted.length, 0, '撤销时尚无危险进程');
  releaseWait();
  const result = await flashPromise;
  assert.equal(result.ok, false, '等待期间撤销后必须拒绝烧录');
  assert.equal(result.error?.code, 'session/scope-required', JSON.stringify(result.error));
  assert.equal(result.error?.details?.reason, 'authorization-revoked', JSON.stringify(result.error.details));
  assert.equal(processesStarted.length, 0, `等待期间撤销后零危险进程 ${JSON.stringify(processesStarted.map((p) => p.argsList?.slice(-3)))}`);
  assert.equal(result.error?.code, 'session/scope-required', JSON.stringify(result.error).slice(0, 600));
  assert.equal(result.error?.details?.reason, 'authorization-revoked', JSON.stringify(result.error.details));
});

test('DOT-002: operation-scoped live auth rejects authorizer revoke, TTL expiry, audit false and audit throw across A/B operations', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dot002-opscope-'));
  t.after(() => rm(root, { recursive: true, force: true }).catch(() => {}));
  let clock = 1_760_000_000_000;
  const token = token43(2);
  const host = await createMainHost({
    directory: join(root, 'host'),
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    token,
    now: () => clock,
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    launcherMigration: null,
    storageMigration: null,
    warn: () => {},
    services: ({ env, dataDir, logsDir, now, warn }) => createRealHostServices({
      env,
      dataDir,
      logsDir,
      now,
      warn,
      catalog: {
        list: async () => [{ path: 'COM7', stableId: 'A', pnpId: 'A' }, { path: 'COM8', stableId: 'B', pnpId: 'B' }],
        discover() { return this.list(); },
        dispose() {},
      },
      transportFactory: () => ({
        async open() {}, async close() {},
        onClose() { return () => {}; }, onError() { return () => {}; }, onData() { return () => {}; },
        async write() {}, async setSignals() {},
      }),
      flashToolOptions: {
        processRunner: async (_cmd, args) => {
          dangerousCalls.push(Array.isArray(args) ? args : args?.args);
          return { exitCode: 0, stdout: 'Chip is ESP32-S3 (QFN56)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\nWrote 16 bytes\nHash of data verified.\n', stderr: '' };
        },
        fileSystem: {
          async readFile() { return Buffer.alloc(16, 1); },
          async stat() { return { size: 16 }; },
          async mkdir() {}, async unlink() {},
        },
      },
    }),
  });
  t.after(() => host.dispose());
  const dangerousCalls = [];
  const dispatcher = host.dispatcher;
  const services = host.services;
  const clients = host.clients;
  const sha256 = createHash('sha256').update(Buffer.alloc(16, 1)).digest('hex');
  const tokenA = clients.register({ kind: 'mcp', projectKey: 'dot002-a', agent: 'agent-a' }).token;
  const tokenB = clients.register({ kind: 'mcp', projectKey: 'dot002-b', agent: 'agent-b' }).token;
  assert.equal(services.controlAuthorizer, dispatcher.controlAuthorizer, '单一 authorizer');

  const open = async (token, projectKey, path, stableId) => {
    const r = await dispatcher.dispatch({
      action: 'serial.open',
      params: { projectKey, path, stableId, baudRate: 115200 },
      client: { kind: 'mcp', pid: 1 },
    }, { token });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.value.session.id;
  };
  const sessionA = await open(tokenA, 'dot002-a', 'COM7', 'A');
  const sessionB = await open(tokenB, 'dot002-b', 'COM8', 'B');
  const flash = (token, projectKey, devSessionId, action = 'flash') => dispatcher.dispatch({
    action: 'serial.flash',
    params: {
      projectKey, action, devSessionId, firmwarePath: 'C:\\fw\\test.bin', offset: '0x10000',
      expectedChip: 'esp32s3', sha256, waitForDeviceMs: 1,
    },
    client: { kind: 'mcp', pid: 1 },
  }, { token });

  // ① 主动撤销 authorizer 项目授权：下一次危险操作立即拒绝，且不影响 B 项目。
  services.controlAuthorizer.revoke({ level: 'project', projectKey: 'dot002-a' });
  const deniedA = await flash(tokenA, 'dot002-a', sessionA);
  assert.equal(deniedA.ok, false, JSON.stringify(deniedA));
  assert.equal(deniedA.error.details?.reason, 'authorization-revoked', JSON.stringify(deniedA.error));
  const okB = await flash(tokenB, 'dot002-b', sessionB);
  assert.equal(okB.ok, true, JSON.stringify(okB));
  const callsAfterA = dangerousCalls.length;

  // ② TTL 过期：推进时钟后拒绝，零新增危险进程。
  clock += 4_000_000;
  const expired = await flash(tokenA, 'dot002-a', sessionA);
  assert.equal(expired.ok, false, JSON.stringify(expired));
  assert.equal(expired.error.details?.reason, 'authorization-revoked', JSON.stringify(expired.error));
  assert.equal(dangerousCalls.length, callsAfterA, '撤权/过期后零新增危险进程');

  // ③ 审计探针返回 false 或抛错：严格拒绝，零新增危险进程。
  clock = 1_760_000_000_000;
  services.controlAuthorizer.revoke({ level: 'project', projectKey: 'dot002-b' });
  const originalAudit = services.audit;
  services.audit = { async ensureWritable() { return false; } };
  const falseAudit = await flash(tokenB, 'dot002-b', sessionB);
  assert.equal(falseAudit.ok, false, JSON.stringify(falseAudit));
  assert.equal(falseAudit.error.details?.reason, 'audit-unavailable', JSON.stringify(falseAudit.error));
  services.audit = { async ensureWritable() { throw new Error('audit lock lost'); } };
  const thrownAudit = await flash(tokenB, 'dot002-b', sessionB);
  assert.equal(thrownAudit.ok, false, JSON.stringify(thrownAudit));
  assert.equal(thrownAudit.error.details?.reason, 'audit-unavailable', JSON.stringify(thrownAudit.error));
  assert.equal(dangerousCalls.length, callsAfterA, '审计 false/抛错后零新增危险进程');
  services.audit = originalAudit;
});
