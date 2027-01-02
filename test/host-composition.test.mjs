import { makeBench, PROJECT_A, PROJECT_B, MAC_B } from './bench-registry-harness.mjs';
import { acquireUpdateActivityLease, updateActivityPaths } from '../host/update-activity-lease.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { ACTION_LIST, DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import { createHostServices } from '../app/services.mjs';
import { createMainHost } from '../app/main.mjs';
import { DevSessionIndex } from '../host/devsession-contract.js';
import { CHANNEL_ROLE, SessionRegistry } from '../host/session-registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * U10 评审补漏：**生产组合根**必须真的装配服务。
 *
 * 上一轮单元测试全部注入了假服务，把"组合根把 sessions/logs/profiles 全注入 null"这件事
 * 完全遮住了（评审实测：真启动后 39 个动作只有两条可达）。这里不注入任何替身——
 * 用 `app/services.mjs` 造真实例、用 `host/host-server.js` 起真 HTTP，然后：
 *  ① `host.status` / `sessions.list` 走真服务返回 ok；
 *  ② 39 个动作逐个"依赖非空"探测，没有一个回 `*-unavailable`；
 *  ③ 需要设备的动作回契约内已有的码（不是 unavailable）。
 */

/** 每个动作**至少**依赖的服务键（`ctx.services.*`）。少一个就是组合根漏装配。 */
const REQUIRED_KEYS = Object.freeze({
  'host.status': ['sessions'],
  'host.shutdown': [],
  'host.window.show': [],
  'sessions.list': ['sessions'],
  'sessions.get': ['sessions'],
  'sessions.activate': ['sessions'],
  'sessions.rename': ['sessions'],
  'sessions.close': ['sessions'],
  'sessions.retry': ['sessions'],
  'serial.open': ['sessions', 'catalog'],
  'serial.write': ['sessions'],
  'serial.read': ['sessions'],
  'serial.snapshot': ['sessions'],
  'serial.flash': ['flash'],
  'ssh.open': ['ssh', 'sessions'],
  'ssh.write': ['sessions'],
  'ssh.exec': ['sessions'],
  'ssh.snapshot': ['sessions'],
  'ssh.read': ['sessions'],
  'ssh.wait': ['sessions'],
  'ssh.interrupt': ['sessions'],
  'ssh.resize': ['sessions'],
  'logs.sessions': ['logs'],
  'logs.read': ['logs'],
  'logs.prune': ['logs'],
  'logs.settings': ['logs'],
  'ssh.archive.get': ['sessions'],
  'ssh.archive.now': ['sessions'],
});

const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + 7) & 0xff)).toString('base64url');

/** 一个必然不存在的档案 id：真实服务对它的回答是 `ssh/profile-not-found`。 */
const MISSING_PROFILE = 'profile-u10-does-not-exist';

/** 真实组合根起一次主机（不依赖设备）：临时目录 + 真服务 + 真 HTTP。 */
async function startHost(t, { registry = undefined } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'u10-composition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const services = createHostServices({
    dataDir: path.join(root, 'data'),
    logsDir: path.join(root, 'logs'),
    warn: () => {},
    ...(registry === undefined ? {} : { registry }),
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services,
    bindings: { hostStatus: () => ({ state: 'running', pid: process.pid, startedAt: 1, version: '0.0.0-test' }) },
  });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    service: services.sessions,
    version: '0.0.0-test',
    log: () => {},
  });
  const port = await server.listen();
  t.after(async () => {
    await server.close();
    await services.dispose();
  });
  const rpc = async (action, params = {}, token = ROOT_TOKEN) => {
    const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
      body: JSON.stringify({ action, params, client: { kind: 'shell', pid: process.pid } }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { services, clients, dispatcher, server, port, rpc, root };
}

test('composition: the production root wires real services, not null placeholders', async (t) => {
  const { services } = await startHost(t);

  // ① 每个动作要求的服务键都必须是真的对象（不是 null / 不是缺方法）。
  const missing = [];
  for (const action of ACTION_LIST) {
    for (const key of REQUIRED_KEYS[action] ?? []) {
      const value = services[key];
      if (value === null || value === undefined || typeof value !== 'object') missing.push(`${action} -> services.${key}`);
    }
  }
  assert.deepEqual(missing, [], `这些动作依赖的服务没有装配：${missing.join(', ')}`);
  assert.deepEqual(services.unavailable, [], '组合根不得报告未装配的服务');

  // ② 关键服务的方法真的存在（审计过的三个依赖点）。
  for (const method of ['listSessions', 'open', 'close', 'write', 'getSession', 'getSshTerminalSession', 'renameSession', 'listOpenSessionIds', 'activeSessions']) {
    assert.ok(services.sessions[method] !== undefined, `sessions.${method} 必须存在`);
  }
  for (const method of ['list', 'create', 'update', 'delete', 'repair', 'rotate', 'listAudit', 'listHostKeyChanges']) {
    assert.equal(typeof services.profiles[method], 'function', `profiles.${method} 必须存在`);
  }
  for (const method of ['snapshot', 'update']) {
    assert.equal(typeof services.guard[method], 'function', `guard.${method} 必须存在`);
  }
  assert.equal(typeof services.catalog.list, 'function');
  assert.equal(typeof services.flash.execute, 'function');
  assert.equal(typeof services.ssh.open, 'function');
  assert.equal(typeof services.logs.archive.prune, 'function');
  assert.equal(typeof services.sessions.activeSessions.select, 'function', 'sessions.activate 的依赖必须真实存在');
});

test('composition: production passes one SessionRegistry with one DevSessionIndex into the real serial service', async (t) => {
  const registry = new SessionRegistry({ devSessionIndex: new DevSessionIndex() });
  registry.add({
    devSessionId: 'prod-index-probe',
    channelId: 'prod-index-probe:serial',
    role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-a',
    session: {},
    meta: { projectKey: 'project-a' },
  });
  const { services } = await startHost(t, { registry });
  assert.deepEqual(services.sessions.listOpenSessionIds(), ['prod-index-probe'], '服务实际使用的必须是组合根传入的那一份 SessionRegistry');
  assert.equal(registry.devSessionIndex.devSession('prod-index-probe')?.projectKey, 'project-a', '服务与索引共用唯一 DevSessionIndex');
  registry.remove('prod-index-probe');
});

test('composition: host.status and sessions.list answer ok through the real services', async (t) => {
  const { rpc } = await startHost(t);

  const status = await rpc('host.status');
  assert.equal(status.status, 200, JSON.stringify(status.body));
  assert.equal(status.body.ok, true);
  assert.equal(status.body.value.host.state, 'running');
  assert.deepEqual(status.body.value.sessions, [], '空机：没有会话，但是真服务的回答');

  const list = await rpc('sessions.list');
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.equal(list.body.ok, true);
  assert.equal(list.body.value.projectKey, null, '壳（root token）是 global，没有绑定项目键');
  assert.deepEqual(list.body.value.sessions, []);
});

test('composition: every registered action reaches a real dependency (no *-unavailable)', async (t) => {
  const { dispatcher, clients } = await startHost(t);
  const projectToken = clients.register({ kind: 'mcp', projectKey: 'C:/work/a', agent: 'u10', pid: 1 }).token;

  // 参数一律给"合法但空"的形状：目的不是业务成功，而是**必须走到服务**、拿到契约内的码。
  const params = {
    'sessions.get': { devSessionId: 'serial-log-404' },
    'sessions.activate': { devSessionId: null },
    'sessions.rename': { devSessionId: 'serial-log-404', name: 'x' },
    'sessions.close': { devSessionId: 'serial-log-404' },
    'sessions.retry': { devSessionId: 'serial-log-404' },
    'serial.open': { projectKey: 'C:/work/a' },
    'serial.write': { devSessionId: 'serial-log-404', data: 'x' },
    'serial.read': { devSessionId: 'serial-log-404' },
    'serial.snapshot': { devSessionId: 'serial-log-404' },
    'serial.flash': { action: 'probe', projectKey: 'C:/work/a' },
    'ssh.write': { devSessionId: 'ssh-404', data: 'x' },
    'ssh.exec': { devSessionId: 'ssh-404', command: 'ls' },
    'ssh.snapshot': { devSessionId: 'ssh-404' },
    'ssh.read': { devSessionId: 'ssh-404', mode: 'screen' },
    'ssh.wait': { devSessionId: 'ssh-404', timeoutMs: 1 },
    'ssh.interrupt': { devSessionId: 'ssh-404' },
    'ssh.resize': { devSessionId: 'ssh-404', cols: 80, rows: 24 },
    'logs.read': { devSessionId: 'serial-log-404', projectKey: 'C:/work/a' },
    'logs.prune': { days: 0, dryRun: true, projectKey: 'C:/work/a' },
    'ssh.archive.get': { devSessionId: 'ssh-404', projectKey: 'C:/work/a' },
    'ssh.archive.now': { devSessionId: 'ssh-404', projectKey: 'C:/work/a' },
    'host.shutdown': { reason: 'composition-test' },
  };

  const unavailable = [];
  for (const action of ACTION_LIST) {
    const body = { action, params: params[action] ?? {}, client: { kind: 'shell', pid: process.pid } };
    const result = await dispatcher.dispatch(body, { token: ROOT_TOKEN });
    const code = result.ok === true ? 'ok' : result.error?.code;
    // 这里**不设任何 `*-unavailable` 白名单**：组合根装配好了，这些动作就不该再说"服务不可用"。
    // 壳能力不在此循环（ACTION_LIST 只有 30 个公开动作）；由下面专门的用例覆盖。
    if (typeof code === 'string' && code.endsWith('-unavailable')) unavailable.push(`${action} -> ${code}`);
    // 处理器抛出来的异常会被兜成 host/internal（500）：那是"服务方法不存在/签名不对"的信号。
    // `host.window.show` 的依赖是组合根注入的起窗能力（本测试没注入，U24 接），它如实回 internal；
    // `host.shutdown` 同理依赖 U5 的 S2 受理，本测试同样没注入。
    if (action !== 'host.window.show' && action !== 'host.shutdown') {
      assert.notEqual(code, 'host/internal', `${action} 回了主机内部错（处理器触到了不存在的方法？）`);
    }
  }
  assert.deepEqual(unavailable, [], `这些动作在真实组合根下回了 unavailable：${unavailable.join(', ')}`);

  // `ssh.open` 单独测：它需要一个档案或 host/user，不存在就是 ssh/* 的领域码，不是 unavailable。
  const sshOpen = await dispatcher.dispatch({ action: 'ssh.open', params: { profileId: 'nope', projectKey: 'C:/work/a' }, client: { kind: 'shell' } }, { token: ROOT_TOKEN });
  assert.equal(sshOpen.ok, false);
  assert.ok(String(sshOpen.error.code).startsWith('ssh/'), `ssh.open 必须回 ssh/* 领域码，实际 ${sshOpen.error.code}`);

  // 项目级令牌同样能走到服务（作用域来自令牌，不是参数）。
  const projectList = await dispatcher.dispatch({ action: 'sessions.list', params: { projectKey: 'C:/work/a' }, client: { kind: 'mcp', pid: 1 } }, { token: projectToken });
  assert.equal(projectList.ok, true);
  assert.equal(projectList.value.projectKey, 'C:/work/a');
});

test('composition: shell.ssh.profiles / shell.ssh.guard reach the real profile/guard services (not *-unavailable)', async (t) => {
  const { rpc } = await startHost(t);
  const dispatch = async (action, params) => {
    const response = await rpc(action, params);
    return response.body.ok === true ? 'ok' : response.body.error.code;
  };

  // 只读档案列表：显式真实项目键 → 真档案服务回答（空机空列表，不是 unavailable）。
  const ok = await rpc('shell.ssh.profiles', { projectKey: 'C:/work/a' });
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body.error));
  assert.deepEqual(ok.body.value.profiles, []);
  assert.equal(ok.body.value.hostKeyPolicy, 'dev-auto');

  // D9：root/全局壳缺省、空白或 uncategorized 项目键一律拒绝。
  for (const params of [{}, { projectKey: '' }, { projectKey: '   ' }, { projectKey: 'uncategorized' }]) {
    const response = await rpc('shell.ssh.profiles', params);
    assert.equal(response.body.ok, false, `params=${JSON.stringify(params)} 必须被拒`);
    assert.equal(response.body.error.code, 'session/validation-failed', JSON.stringify(response.body.error));
  }

  // 守卫快照：真正的守卫对象。
  const guard = await rpc('shell.ssh.guard');
  assert.equal(guard.body.ok, true, JSON.stringify(guard.body.error));
  assert.ok(guard.body.value.guard !== null && typeof guard.body.value.guard === 'object');

  assert.notEqual(await dispatch('shell.ssh.profiles', { projectKey: 'C:/work/a' }), 'ssh/profile-service-unavailable');
  assert.notEqual(await dispatch('shell.ssh.guard', {}), 'ssh/guard-unavailable');

  // 旧 11 个 RETIRED 名字已删除：公开动作表、壳分派口都不可达。
  for (const retired of ['ports.list', 'ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update',
    'ssh.profiles.delete', 'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit',
    'ssh.guard.get', 'ssh.guard.set', 'ssh.hostkey.changes']) {
    const response = await rpc(retired, { projectKey: 'C:/work/a' });
    assert.equal(response.body.ok, false, `${retired} 不许复活`);
    assert.equal(response.body.error.code, 'host/internal', `${retired} 既不是公开动作也不是壳能力`);
  }
});

test('composition: a device-dependent action answers a contract code, never *-unavailable', async (t) => {
  const { rpc } = await startHost(t);

  // `serial.open` 不带端口：打开词汇表的规则先说话（契约内已有的码），绝不是"服务不可用"。
  const open = await rpc('serial.open', {});
  assert.equal(open.body.ok, false);
  assert.equal(open.body.error.code, 'session/validation-failed', JSON.stringify(open.body.error));

  // 给一个不存在的端口：统一持久会话必须保留离线 pending 会话（state=open,
  // presence=offline），不能退化成宽泛域错误——离线会话与日志是自动恢复的前提。
  const missingPort = await rpc('serial.open', { path: 'COM__u10_does_not_exist__', projectKey: 'C:/work/a' });
  assert.equal(missingPort.body.ok, true, JSON.stringify(missingPort.body.error));
  assert.equal(missingPort.body.value.session.state, 'open');
  assert.equal(missingPort.body.value.session.presence, 'offline');
  const openedId = missingPort.body.value.session.id;
  const listed = await rpc('sessions.list');
  assert.ok(listed.body.value.sessions.some((entry) => entry.id === openedId), '离线会话必须保留在列表中');
});

test('composition: profiles, guard and log settings are real files, not placeholders', async (t) => {
  const { rpc, root } = await startHost(t);

  const profiles = await rpc('shell.ssh.profiles', { projectKey: 'C:/work/a' });
  assert.equal(profiles.body.ok, true, JSON.stringify(profiles.body.error));
  assert.deepEqual(profiles.body.value.profiles, [], '空机：没有档案，但是真档案服务的回答');
  assert.equal(profiles.body.value.hostKeyPolicy, 'dev-auto', '真档案服务给的真实策略键');

  const guard = await rpc('shell.ssh.guard');
  assert.equal(guard.body.ok, true, JSON.stringify(guard.body.error));
  assert.ok(guard.body.value.guard !== null && typeof guard.body.value.guard === 'object', '守卫快照来自真文件');

  const settings = await rpc('logs.settings');
  assert.equal(settings.body.ok, true, JSON.stringify(settings.body.error));
  assert.ok(Number.isInteger(settings.body.value.settings.retentionDays), '日志设置有真实取值');

  const ports = await rpc('shell.ports');
  assert.equal(ports.body.ok, true, JSON.stringify(ports.body.error));
  assert.ok(Array.isArray(ports.body.value.ports), '端口目录可枚举（空机就是空数组）');

  // 数据目录真的被用起来了（真文件而不是 null 占位）。
  assert.ok(path.isAbsolute(root));
});

/**
 * U15：烧录那一行审计必须由**生产组合根**装出来。
 *
 * 上一个评审已经吃过"单测全绿、组合根注入 null"的亏，所以这里不注入任何替身：
 * 只断言 `services.audit` 是真的 `HostAuditLog`，且它写的就是 dataDir 下的 `host-audit.json`
 * ——与 `ssh-audit.json` 分开，两份审计不重叠（§6）。
 */
test('composition: the flash audit log is real and lives in host-audit.json, not ssh-audit.json', async (t) => {
  const { services, root } = await startHost(t);

  assert.equal(typeof services.audit?.recordBestEffort, 'function', '动作面靠 services.audit.recordBestEffort 写烧录那一行');
  assert.equal(typeof services.audit.record, 'function');
  assert.notEqual(services.audit, services.profiles, '主机审计与 SSH 档案服务是两份东西');

  // 真写一行，看它落在哪个文件上。
  await services.audit.record({
    client: { kind: 'cli', pid: process.pid },
    sessionId: 'serial.flash',
    sessionType: 'serial',
    project: 'project-a',
    action: 'serial.flash',
    outcome: 'failed',
    code: 'flash/chip-mismatch',
  });
  const auditFile = path.join(root, 'data', 'host-audit.json');
  const document = JSON.parse(await readFile(auditFile, 'utf8'));
  assert.deepEqual(document.entries.map((entry) => entry.action), ['serial.flash'], '烧录那一行写在 host-audit.json');
  assert.equal(document.entries[0].code, 'flash/chip-mismatch');
  await assert.rejects(readFile(path.join(root, 'data', 'ssh-audit.json'), 'utf8'), 'SSH 域审计没有吃到这一行');
});

test('composition: activity selection and async service results survive the real wiring', async (t) => {
  const { rpc, services } = await startHost(t);

  // `sessions.activate`：禁止 devSessionId:null 清指针/回退；必须显式指向真实会话。
  const cleared = await rpc('sessions.activate', { devSessionId: null });
  assert.equal(cleared.body.ok, false, 'devSessionId:null 必须被拒');
  assert.equal(cleared.body.error.code, 'session/validation-failed');
  const missing = await rpc('sessions.activate', { devSessionId: 'missing-session' });
  assert.equal(missing.body.ok, false);
  assert.equal(missing.body.error.code, 'session/not-found');

  // 活动表是**组合根装配出来的**对象：动作层不自己存状态。
  assert.equal(services.sessions.activeSessions.current({ projectKey: 'C:/work/a' }), null);
  services.sessions.activeSessions.select({ projectKey: 'C:/work/a' }, 'serial-log-1');
  assert.equal(services.sessions.activeSessions.current({ projectKey: 'C:/work/a' }), 'serial-log-1');
  services.sessions.activeSessions.select({ projectKey: 'C:/work/a' }, null);
  // 无作用域键不再借用 uncategorized：全局空作用域与字面项目键互不覆盖。
  services.sessions.activeSessions.select({ projectKey: 'uncategorized' }, 'legacy-bucket');
  services.sessions.activeSessions.select({}, 'global-opaque');
  assert.equal(services.sessions.activeSessions.current({}), 'global-opaque');
  assert.equal(services.sessions.activeSessions.current({ projectKey: 'uncategorized' }), 'legacy-bucket');
  services.sessions.activeSessions.select({}, null);
  services.sessions.activeSessions.select({ projectKey: 'uncategorized' }, null);

  // 真实服务是**异步**的：`shell.ssh.profiles` 曾因为漏 await 把 Promise 包成 `{}` 而全绿通过，
  // 这条断言盯的就是"真服务返回的对象形状"，替身挡不住它。
  const profiles = await rpc('shell.ssh.profiles', { projectKey: 'C:/work/a' });
  assert.equal(profiles.body.ok, true, JSON.stringify(profiles.body.error));
  assert.deepEqual(Object.keys(profiles.body.value).sort(), ['hostKeyChanges', 'hostKeyPolicy', 'profiles']);
});

test('composition: /health answers on the loopback temp port without any device', async (t) => {
  const { port } = await startHost(t);
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.protocol, PROTOCOL_VERSION);
  assert.equal(body.devSessionModelVersion, DEV_SESSION_MODEL_VERSION);
  assert.ok(Number.isInteger(body.pid));

  // 裸 http 探针也读得到（`app/announce.mjs` 的 `probeHostHealth` 就是这样探活的）。
  const raw = await new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, path: '/health', method: 'GET' }, (answer) => {
      let text = '';
      answer.setEncoding('utf8');
      answer.on('data', (chunk) => { text += chunk; });
      answer.on('end', () => resolve(text));
    });
    request.on('error', reject);
    request.end();
  });
  assert.match(raw, /"ok":true/u);
});

const mcpPost = async (baseUrl, token, message) => {
  const response = await fetch(`${baseUrl}/mcp?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(message),
  });
  return { status: response.status, body: await response.json() };
};

async function startBenchHost(t, flags, debugServiceOptions = null) {
  const root = await mkdtemp(path.join(tmpdir(), 'p3-bench-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await createMainHost({
    directory: path.join(root, 'run'),
    dataDir: path.join(root, 'data'),
    logsDir: path.join(root, 'logs'),
    token: ROOT_TOKEN,
    shellMode: 'never',
    debugServiceOptions,
    env: {
      ...flags,
      IO_WORKBENCH_SHELL_SPAWN: 'never',
      DSH_REAL_SERIAL_PORT: '__SKYLIGHT_CI_NO_DEVICE__',
    },
    acquire: async () => ({ ok: true, mode: 'spawn' }),
    listen: async ({ url }) => ({ url, close: async () => {} }),
    migrate: null,
    storageMigration: null,
    launcherMigration: null,
    warn: () => {},
  });
  t.after(async () => { await host.dispose(); });
  return { host, root };
}

test('composition: resolve-only exposes bench_resolve and queries the empty production registry', async (t) => {
  const { host } = await startBenchHost(t, { SKYLIGHT_BENCH_RESOLVE: '1' });
  assert.equal(host.services.benchListEnabled, false);
  assert.equal(typeof host.services.bench.reserveControl, 'function');
  assert.equal(typeof host.services.bench.reserve, 'function');
  assert.equal(host.services.bench.write, undefined);
  const alphaToken = host.clients.register({
    kind: 'mcp', projectKey: 'project-alpha', agent: 'comp-alpha', pid: process.pid,
  }).token;
  // Page 0 + page 1 advertises bench_resolve.
  const page0 = await mcpPost(host.url, alphaToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(typeof page0.body.result.nextCursor, 'string');
  const page1 = await mcpPost(host.url, alphaToken, {
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: page0.body.result.nextCursor },
  });
  assert.deepEqual(page1.body.result.tools.map((tool) => tool.name), ['bench_resolve', 'bench_identify']);

  const direct = await mcpPost(host.url, alphaToken, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bench_resolve', arguments: { project: 'project-alpha' } },
  });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.result.isError, true);
  assert.equal(JSON.parse(direct.body.result.content[0].text).error.code, 'bench/not-found');
});

test('P1-2 & P2-1 composition: production app wires bench service when SKYLIGHT_BENCH_LIST=1 and keeps bench disabled by default', async (t) => {
  // ① Default production createMainHost (SKYLIGHT_BENCH_LIST unset): bench_list absent & fails closed with mcp/module-disabled.
  const { host: defaultHost } = await startBenchHost(t, {});
  assert.equal(defaultHost.services.bench, null);
  const defaultToken = defaultHost.clients.register({
    kind: 'mcp', projectKey: 'project-alpha', agent: 'comp-agent', pid: process.pid,
  }).token;
  const defaultList = await mcpPost(defaultHost.url, defaultToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(defaultList.status, 200);
  assert.equal(Object.hasOwn(defaultList.body.result, 'nextCursor'), false);
  const defaultDirect = await mcpPost(defaultHost.url, defaultToken, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: 'project-alpha' } },
  });
  assert.equal(defaultDirect.body.result.isError, true);
  assert.equal(JSON.parse(defaultDirect.body.result.content[0].text).error.code, 'mcp/module-disabled');

  // ② Production createMainHost with SKYLIGHT_BENCH_LIST=1: injects real bench discovery/registry/audit service.
  const { host: enabledHost, root: enabledRoot } = await startBenchHost(t, { SKYLIGHT_BENCH_LIST: '1' });
  assert.ok(enabledHost.services.bench !== null, 'production services must wire bench when SKYLIGHT_BENCH_LIST=1');
  assert.equal(enabledHost.services.benchListEnabled, true);

  const alphaToken = enabledHost.clients.register({
    kind: 'mcp', projectKey: 'project-alpha', agent: 'comp-alpha', pid: process.pid,
  }).token;
  // Page 0 + page 1 advertises bench_list.
  const page0 = await mcpPost(enabledHost.url, alphaToken, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(typeof page0.body.result.nextCursor, 'string');
  const page1 = await mcpPost(enabledHost.url, alphaToken, {
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: page0.body.result.nextCursor },
  });
  assert.deepEqual(page1.body.result.tools.map((tool) => tool.name), ['bench_list']);

  // Direct call succeeds with read-only empty inventory (never bench/discovery-unavailable from missing wiring).
  const direct = await mcpPost(enabledHost.url, alphaToken, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: 'project-alpha' } },
  });
  assert.equal(direct.status, 200);
  assert.equal(direct.body.result.isError, undefined, JSON.stringify(direct.body));
  const payload = JSON.parse(direct.body.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.projectKey, 'project-alpha');
  assert.deepEqual(payload.benches, []);
  assert.deepEqual(payload.candidates, []);
  assert.deepEqual(payload.counts, { benches: 0, candidates: 0, availableCandidates: 0, unavailableCandidates: 0 });
  assert.equal(payload.observation.stale, false);

  // Scope mismatch on real production Host writes redacted failed audit to host-audit.json.
  const mismatch = await mcpPost(enabledHost.url, alphaToken, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: 'project-gamma' } },
  });
  assert.equal(mismatch.body.result.isError, true);
  const mismatchPayload = JSON.parse(mismatch.body.result.content[0].text);
  assert.equal(mismatchPayload.ok, false);
  assert.equal(mismatchPayload.error.code, 'session/scope-required');

  const auditRaw = await readFile(path.join(enabledRoot, 'data', 'host-audit.json'), 'utf8');
  const auditDoc = JSON.parse(auditRaw);
  const benchRows = auditDoc.entries.filter((entry) => entry.action === 'bench.list');
  assert.equal(benchRows.length, 2, JSON.stringify(benchRows));
  assert.equal(benchRows[0].outcome, 'succeeded');
  assert.equal(benchRows[1].outcome, 'failed');
  assert.equal(benchRows[1].code, 'session/scope-required');
  assert.equal(benchRows[1].project, 'project-alpha');
  assert.deepEqual(benchRows[1].details, { event: 'rejected', reason: 'scope-mismatch' });
  assert.equal(auditRaw.includes(alphaToken), false);
  assert.equal(auditRaw.includes('project-gamma'), false);
});

function bindArgs(options) {
  const { projectKey, targetId, profileRef, alias, bindings } = makeBench(options);
  return { project: projectKey, targetId, profileRef, alias, bindings, expectedRevision: 0 };
}

function observation(serial = 'ABC123') {
  return {
    role: 'serial', online: true,
    evidence: { kind: 'usb-serial', serial, identitySource: 'usb-descriptor-serial',
      containerId: '11111111-2222-3333-4444-555555555555' },
    debug: { targetRef: makeBench().targetId, targetVerified: true },
  };
}

async function benchWriter(t, read) {
  const { host, root } = await startBenchHost(t, { SKYLIGHT_BENCH_BIND: '1' }, { benchReadDeviceDirectory: read });
  const tokenFor = projectKey => host.clients.register({ kind: 'mcp', projectKey, agent: 'p6', pid: process.pid }).token;
  const token = tokenFor(PROJECT_A);
  async function call(args, name = 'bench_bind', caller = token) {
    const response = await mcpPost(host.url, caller, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    });
    return JSON.parse(response.body.result.content[0].text);
  }
  return { host, call, root, tokenFor, token, data: path.join(root, 'data') };
}

test('bind-only production MCP persists CAS, rejects other scopes and aliases, audits and unbinds', async t => {
  const second = observation('OTHER123');
  second.debug.targetRef = makeBench({ mac: MAC_B }).targetId;
  const { call, data, tokenFor } = await benchWriter(t, async () => [observation(), second]);
  const args = bindArgs();
  assert.equal((await call(args, 'bench_bind', ROOT_TOKEN)).error.code, 'bench/scope-required');
  const other = tokenFor(PROJECT_B);
  assert.equal((await call(args, 'bench_bind', other)).error.code, 'session/scope-required');
  const created = await call(args);
  assert.equal(created.ok, true, JSON.stringify(created));
  const { benchId } = created;
  const read = async () => JSON.parse(await readFile(path.join(data, 'benches.json'), 'utf8'));
  assert.deepEqual((await read()).projects[PROJECT_A][benchId], makeBench());
  const alias = bindArgs({ projectKey: PROJECT_B, serial: 'OTHER123', mac: MAC_B });
  assert.equal((await call(alias, 'bench_bind', other)).error.code, 'bench/device-already-bound');
  const update = { ...args, benchId, alias: 'renamed' };
  const race = await Promise.all([call(update), call(update)]);
  assert.equal(race.filter(row => row.ok).length, 1, JSON.stringify(race));
  assert.equal((await call(update)).error.code, 'bench/revision-conflict');
  const remove = { project: PROJECT_A, benchId, expectedRevision: 1 };
  assert.equal((await call(remove, 'bench_unbind')).removed, true);
  assert.deepEqual((await read()).projects, {});
  const rows = JSON.parse(await readFile(path.join(data, 'host-audit.json'), 'utf8')).entries;
  assert.deepEqual(rows.filter(row => row.outcome === 'succeeded').map(row => row.action),
    ['bench.bind', 'bench.bind', 'bench.unbind']);
  assert.ok(!JSON.stringify(rows).includes('ABC123'));
});

test('bench writes require fresh Host verification and a free update lease', async t => {
  const { call, data, host, token } = await benchWriter(t, async () => []);
  assert.equal((await call(bindArgs())).error.code, 'bench/target-unverified');
  assert.ok(acquireUpdateActivityLease(updateActivityPaths(data), { state: 'applying' }).ok);
  assert.equal((await call(bindArgs())).error.code, 'device/busy');
  const actions = [];
  host.services.power.control = async (_, params) => {
    actions.push(params.action);
    return { ok: true, value: {} };
  };
  const power = action => host.dispatcher.dispatchPower({
    action: 'power.control', client: { kind: 'mcp' }, params: { projectKey: PROJECT_A, action },
  }, { token });
  assert.equal((await power('start')).error.code, 'device/busy');
  assert.equal((await power('stop_output')).ok, true);
  assert.deepEqual(actions, ['stop_output']);
});

test('bench commit checks live revocation and excludes competing controls while staged', async t => {
  let staged;
  const { host, call, data, token } = await benchWriter(t, async () => {
    if (staged && ++staged.scans === 2) {
      staged.enter.resolve();
      await staged.resume.promise;
    }
    return [observation()];
  });
  const opened = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let opens = 0;
  host.services.sessions.open = async () => {
    opens++;
    opened.resolve();
    await finish.promise;
    return { getInfo: () => ({ id: 'fake-session' }) };
  };
  const direct = () => host.dispatcher.dispatch({
    action: 'serial.open', client: { kind: 'mcp' },
    params: { projectKey: PROJECT_A, path: 'COM7', baudRate: 115200 },
  }, { token });
  const opening = direct();
  await Promise.race([opened.promise, opening.then(result => assert.fail(JSON.stringify(result)))]);
  assert.equal((await call(bindArgs())).error.code, 'bench/device-in-use');
  finish.resolve();
  assert.equal((await opening).ok, true);
  staged = { scans: 0, enter: Promise.withResolvers(), resume: Promise.withResolvers() };
  const pending = call(bindArgs());
  await Promise.race([staged.enter.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
  assert.equal((await direct()).error.code, 'device/busy');
  assert.equal(opens, 1);
  const rows = JSON.parse(await readFile(path.join(data, 'host-audit.json'), 'utf8')).entries;
  assert.deepEqual(rows.filter(r => r.action === 'bench.legacy').map(r => r.outcome), ['succeeded', 'failed']);
  assert.equal(rows.at(-1).code, 'device/busy');
  assert.equal(acquireUpdateActivityLease(updateActivityPaths(data), { state: 'applying' }).ok, false);
  host.services.controlAuthorizer.revoke({ level: 'project', projectKey: PROJECT_A });
  staged.resume.resolve();
  assert.equal((await pending).error.code, 'host-unauthorized');
  await assert.rejects(readFile(path.join(data, 'benches.json')), { code: 'ENOENT' });
});

test('physical alias occupation and target changes veto commits, identify retains admission until release', async t => {
  let scans = null;
  const { host, call, data } = await benchWriter(t, async () => {
    if (scans === null) return [observation(), { ...observation('OTHER123'), occupied: true }];
    const record = observation();
    record.debug.targetVerified = ++scans === 1;
    return [record];
  });
  assert.equal((await call(bindArgs())).error.code, 'bench/device-in-use');
  const lock = host.services.sessions.physicalPortLock;
  const token = lock.acquire(['path:COM7'], { ownerId: 'failed-open' });
  assert.ok(lock.quarantine('failed-open', token));
  scans = 0;
  assert.equal((await call(bindArgs())).error.code, 'bench/device-in-use');
  lock.releaseQuarantined('failed-open', token);
  const probe = { physicalId: 'usb:1234:5678:ABC123', probeRef: 'winusb:1234:5678:ABC123' };
  scans = 0;
  await host.services.bench.refresh();
  const lease = host.services.bench.reserve(probe);
  assert.ok(lease);
  scans = 0;
  assert.equal((await call(bindArgs())).error.code, 'bench/device-in-use');
  lease.release();
  lease.release();
  scans = 0;
  assert.equal((await call(bindArgs())).error.code, 'bench/target-unverified');
  assert.equal(scans, 2);
  await assert.rejects(readFile(path.join(data, 'benches.json')), { code: 'ENOENT' });
});

test('unbind can clean up a conflicting alias without changing the foreign binding', async t => {
  const { call, data } = await benchWriter(t, async () => [observation(), observation('OTHER123')]);
  const a = makeBench();
  const b = makeBench({ projectKey: PROJECT_B, mac: MAC_B, serial: 'OTHER123' });
  const file = path.join(data, 'benches.json');
  await writeFile(file, JSON.stringify({ version: 1, revision: 2, projects: {
    [PROJECT_A]: { [a.benchId]: a }, [PROJECT_B]: { [b.benchId]: b },
  } }));
  const result = await call({ project: PROJECT_A, benchId: a.benchId, expectedRevision: 0 }, 'bench_unbind');
  assert.equal(result.removed, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).projects, { [PROJECT_B]: { [b.benchId]: b } });
});

test('revocation precedes registry existence and CAS checks', async t => {
  const { call, host } = await benchWriter(t, async () => [observation()]);
  host.services.controlAuthorizer.revoke({ level: 'project', projectKey: PROJECT_A });
  const missing = { project: PROJECT_A, benchId: makeBench().benchId, expectedRevision: 7 };
  assert.equal((await call(missing, 'bench_unbind')).error.code, 'host-unauthorized');
  assert.equal((await call({ ...bindArgs(), expectedRevision: 7 })).error.code, 'host-unauthorized');
});

test('resolve-only identify shares the transport lock, retains only the probe and respects quarantine', async t => {
  const { host } = await startBenchHost(t, { SKYLIGHT_BENCH_RESOLVE: '1' });
  const lock = host.services.sessions.physicalPortLock;
  const probe = { physicalId: 'usb:1234:5678:ABC123', probeRef: 'winusb:1234:5678:ABC123' };
  const bench = host.services.bench;
  const lease = bench.reserve(probe);
  assert.ok(lease);
  assert.equal(lock.acquire(['id:ABC123'], { ownerId: 'debug' }), null);
  assert.equal(lock.acquire(['probeRef:' + probe.probeRef], { ownerId: 'flash' }), null);
  const other = bench.reserveControl('serial.open', { path: 'COM8' });
  assert.ok(other);
  other();
  assert.ok(lock.acquire(['path:COM8'], { ownerId: 'other' }));
  lease.release();
  lease.release();
  assert.ok(lock.acquire(['id:ABC123'], { ownerId: 'debug' }));
  assert.equal(bench.reserve(probe), null);
  lock.release('debug');
  lock.quarantine('other');
  assert.equal(bench.reserve(probe), null);
});

test('legacy audit omits read polling and records thrown control failures', async t => {
  const { host, token, data } = await benchWriter(t, async () => []);
  host.services.power.read = async () => ({ ok: true, value: {} });
  host.services.power.control = async () => { throw new Error('synthetic error'); };
  const run = (action, verb) => host.dispatcher.dispatchPower({
    action, client: { kind: 'mcp' }, params: { projectKey: PROJECT_A, action: verb },
  }, { token });
  assert.ok((await run('power.read', 'raw')).ok);
  assert.equal((await run('power.control', 'start')).ok, false);
  const rows = JSON.parse(await readFile(path.join(data, 'host-audit.json'), 'utf8')).entries;
  assert.deepEqual(rows.filter(row => row.action === 'bench.legacy').map(row => row.code), ['host/internal']);
});
