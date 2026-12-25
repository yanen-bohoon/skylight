import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { ENDPOINTS, ACTION_LIST, TOKEN_HEADER } from '../host/protocol.js';
import { TOOLS } from '../host/mcp-face.js';
import { DRIVER_REGISTRY } from '../host/driver-catalog.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { ProjectRegistry, PROJECT_ACTION_LIST } from '../host/project-registry.js';

const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 29 + 5) & 0xff)).toString('base64url');
const EMB_A = 'C:\\Work\\EmbA';
const EMB_B = 'C:\\Work\\ProjB';

async function registryFor(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'sky-project-mcp-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new ProjectRegistry({ documentStore: new JsonFileDocumentStore({ path: path.join(dir, 'projects.json') }) });
}

function sessionsStub({ entities = [], opened = [] } = {}) {
  const rows = [
    { id: 'serial-a', project: 'embedded-a', sessionType: 'serial', state: 'open', path: 'COM3' },
    { id: 'serial-b', project: 'proj-b', sessionType: 'serial', state: 'open', path: 'COM4' },
    { id: 'serial-raw', project: 'C:\\Unregistered\\Folder', sessionType: 'serial', state: 'open', path: 'COM5' },
  ].concat(entities);
  return {
    listSessions({ scope } = {}) {
      if (scope?.level === 'global') return rows;
      return rows.filter((row) => row.project === scope?.projectKey);
    },
    async open(options) {
      opened.push(options);
      return {
        getInfo: () => ({
          id: 'serial-new', path: options.path, baudRate: options.baudRate, project: options.projectKey ?? 'uncategorized',
          sessionType: 'serial', state: 'open',
        }),
      };
    },
  };
}

async function startHost(t, { projects, sessions }) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { projects, sessions },
  });
  const host = createHostServer({ dispatcher, clientRegistry: clients, projects, service: sessions });
  const port = await host.listen();
  t.after(() => host.close());
  const base = `http://127.0.0.1:${port}`;
  const rpc = (token, body) => fetch(`${base}${ENDPOINTS.RPC}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const register = (token, body) => fetch(`${base}${ENDPOINTS.CLIENT_REGISTER}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token },
    body: JSON.stringify(body),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const mcp = (token, message) => fetch(`${base}${ENDPOINTS.MCP}?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  }).then(async (response) => ({ status: response.status, body: await response.json() }));
  const toolCall = async (token, name, args, id = 1) => {
    const response = await mcp(token, {
      jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
    });
    const result = response.body?.result;
    return {
      status: response.status,
      isError: result?.isError === true,
      payload: result?.content?.[0]?.text ? JSON.parse(result.content[0].text) : response.body,
    };
  };
  return { clients, dispatcher, base, rpc, register, mcp, toolCall };
}

test('projects: shell-only capability declarations, no public 30 or MCP tool changes', () => {
  assert.equal(ACTION_LIST.length, 30);
  assert.equal(TOOLS.length, 17);
  assert.equal(TOOLS.some((tool) => /project/i.test(tool.name)), false);
  assert.deepEqual([...PROJECT_ACTION_LIST], ['projects.list', 'projects.create', 'projects.delete', 'projects.rename']);
  for (const name of PROJECT_ACTION_LIST) {
    const capability = DRIVER_REGISTRY.getCapability(name);
    assert.ok(capability, `${name} 已声明`);
    assert.equal(capability.action, null);
    assert.deepEqual([...capability.entries], ['shell']);
    assert.deepEqual({ ...capability.requires }, { humanTerminalInput: true });
    assert.equal(capability.mcp, null);
    assert.equal(capability.front, null);
  }
  assert.equal(DRIVER_REGISTRY.mcpMapping().some((entry) => entry.capability.startsWith('projects.')), false);
});

test('projects shell actions: root+shell CRUD works; CLI/project/MCP/root+cli cannot call them', async (t) => {
  const projects = await registryFor(t);
  const sessions = sessionsStub();
  const { clients, rpc } = await startHost(t, { projects, sessions });
  const cliToken = clients.register({ kind: 'cli', projectKey: 'embedded-a' }).token;
  const mcpToken = clients.register({ kind: 'mcp', projectKey: 'embedded-a' }).token;

  const created = await rpc(ROOT_TOKEN, {
    action: 'projects.create',
    params: { name: 'Embedded A', folders: [EMB_A, 'C:\\Work\\EmbA\\lib'] },
    client: { kind: 'shell', pid: 1 },
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.ok, true);
  assert.equal(created.body.value.project.key, 'embedded-a');
  assert.deepEqual(created.body.value.project.folders, [EMB_A, 'C:\\Work\\EmbA\\lib']);

  const listed = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'shell', pid: 1 },
  });
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.value.projects.map((entry) => entry.key), ['embedded-a']);

  const badCreate = await rpc(ROOT_TOKEN, {
    action: 'projects.create', params: { name: 'Embedded A', folders: ['D:\\Other'] }, client: { kind: 'shell' },
  });
  assert.equal(badCreate.status, 400);
  assert.equal(badCreate.body.ok, false);
  assert.equal(badCreate.body.error.code, 'session/validation-failed');

  const projectCli = await rpc(cliToken, {
    action: 'projects.list', params: {}, client: { kind: 'cli' },
  });
  assert.equal(projectCli.status, 401);
  assert.equal(projectCli.body.error.code, 'host/unauthorized');

  const projectMcp = await rpc(mcpToken, {
    action: 'projects.list', params: { projectKey: 'embedded-a' }, client: { kind: 'mcp' },
  });
  assert.equal(projectMcp.status, 401);
  assert.equal(projectMcp.body.error.code, 'host/unauthorized');

  const rootAsCli = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'cli' },
  });
  assert.equal(rootAsCli.status, 401);
  assert.equal(rootAsCli.body.error.code, 'host/unauthorized');

  const rootAsMcp = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'mcp' },
  });
  assert.equal(rootAsMcp.status, 400);
  assert.equal(rootAsMcp.body.error.code, 'session/scope-required');

  const viaPublic = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'shell' },
  });
  assert.equal(viaPublic.status, 200);
  const unknown = await rpc(ROOT_TOKEN, {
    action: 'projects.teleport', params: {}, client: { kind: 'shell' },
  });
  assert.equal(unknown.status, 500);
  assert.equal(unknown.body.error.code, 'host/internal');

  const deleted = await rpc(ROOT_TOKEN, {
    action: 'projects.delete', params: { key: 'embedded-a' }, client: { kind: 'shell' },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.value.deleted, true);
  assert.deepEqual(await projects.list(), []);

  // projects.rename：壳可改；重名/缺键/SSH 之外的鉴权仍按同一套规则。
  const second = await rpc(ROOT_TOKEN, {
    action: 'projects.create',
    params: { name: 'Project B', folders: [EMB_B] },
    client: { kind: 'shell', pid: 1 },
  });
  assert.equal(second.status, 200);
  const secondKey = second.body.value.project.key;
  const renamed = await rpc(ROOT_TOKEN, {
    action: 'projects.rename',
    params: { key: secondKey, name: '  项目 B  ' },
    client: { kind: 'shell', pid: 1 },
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  assert.equal(renamed.body.value.project.name, '项目 B');
  assert.equal(renamed.body.value.project.key, secondKey, '改名不换键');
  const renamedList = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'shell', pid: 1 },
  });
  assert.equal(renamedList.body.value.projects.find((entry) => entry.key === secondKey).name, '项目 B');
  const missing = await rpc(ROOT_TOKEN, {
    action: 'projects.rename', params: { key: 'no-such', name: 'X' }, client: { kind: 'shell', pid: 1 },
  });
  assert.equal(missing.status, 400);
  assert.equal(missing.body.error.code, 'session/not-found');
  const empty = await rpc(ROOT_TOKEN, {
    action: 'projects.rename', params: { key: secondKey, name: '  ' }, client: { kind: 'shell', pid: 1 },
  });
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'session/validation-failed');
  const renameDenied = await rpc(cliToken, {
    action: 'projects.rename', params: { key: secondKey, name: 'X' }, client: { kind: 'cli' },
  });
  assert.equal(renameDenied.status, 401);
  assert.equal(renameDenied.body.error.code, 'host/unauthorized');

  const tool = await rpc(ROOT_TOKEN, {
    action: 'projects.list', params: {}, client: { kind: 'shell' },
  });
  assert.equal(tool.status, 200);
});

test('projects MCP: folder path, subfolder, trailing slash and case variants reuse registered key', async (t) => {
  const projects = await registryFor(t);
  await projects.create({ name: 'Embedded A', folders: [EMB_A] });
  await projects.create({ name: 'Project B', folders: [EMB_B] });
  const sessions = sessionsStub();
  const { clients, rpc, register, toolCall } = await startHost(t, { projects, sessions });

  // /client/register 解析源文件夹路径 → 项目键；root-only 仍不变。
  const registered = await register(ROOT_TOKEN, {
    kind: 'mcp', project: 'C:\\Work\\EmbA\\', agent: 'owner-test', pid: 42,
  });
  assert.equal(registered.status, 200, JSON.stringify(registered.body));
  assert.deepEqual(registered.body.scope, { level: 'project', projectKey: 'embedded-a' });
  const token = registered.body.token;

  for (const variant of [
    'C:\\Work\\EmbA',
    'C:\\Work\\EmbA\\',
    'c:/work/emba',
    'C:\\Work\\EmbA\\src\\..\\',
    'C:\\Work\\EmbA\\firmware\\build',
  ]) {
    const list = await rpc(token, {
      action: 'sessions.list', params: { projectKey: variant }, client: { kind: 'mcp' },
    });
    assert.equal(list.status, 200, `${variant}: ${JSON.stringify(list.body)}`);
    assert.equal(list.body.value.projectKey, 'embedded-a', variant);
    assert.deepEqual(list.body.value.sessions.map((session) => session.id), ['serial-a'], variant);

    const viaTool = await toolCall(token, 'serial_list', { project: variant });
    assert.equal(viaTool.status, 200, variant);
    assert.equal(viaTool.isError, false, `${variant}: ${JSON.stringify(viaTool.payload)}`);
    assert.equal(viaTool.payload.projectKey, 'embedded-a', variant);
    assert.deepEqual(viaTool.payload.sessions.map((session) => session.id), ['serial-a'], variant);
  }

  // MCP 创建会话（serial_open）走同一解析：服务拿到的 projectKey 是注册键。
  const opened = [];
  sessions.open = async (options) => {
    opened.push(options);
    return {
      getInfo: () => ({
        id: 'serial-new', path: options.path, baudRate: options.baudRate, project: options.projectKey,
        sessionType: 'serial', state: 'open',
      }),
    };
  };
  const openResult = await toolCall(token, 'serial_open', {
    project: 'c:\\work\\emba\\',
    port: 'COM9',
    baudRate: 115200,
  });
  assert.equal(openResult.isError, false, JSON.stringify(openResult.payload));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].projectKey, 'embedded-a');
  assert.equal(opened[0].scope.projectKey, 'embedded-a');

  // 壳 root token 不能经 /mcp 冒充项目工具调用（鉴权不放宽）。
  const rootTool = await toolCall(ROOT_TOKEN, 'serial_list', { project: EMB_A });
  assert.equal(rootTool.isError, true);
  assert.equal(rootTool.payload.error.code, 'session/scope-required');
});

test('projects MCP: auth is not widened; unrelated/registered-other/unregistered paths fail', async (t) => {
  const projects = await registryFor(t);
  await projects.create({ name: 'Embedded A', folders: [EMB_A] });
  await projects.create({ name: 'Project B', folders: [EMB_B] });
  const sessions = sessionsStub();
  const { clients, rpc, register, toolCall } = await startHost(t, { projects, sessions });

  const registered = await register(ROOT_TOKEN, { kind: 'mcp', project: EMB_A, agent: 'agent-a', pid: 7 });
  assert.equal(registered.status, 200);
  assert.deepEqual(registered.body.scope, { level: 'project', projectKey: 'embedded-a' });
  const tokenA = registered.body.token;

  // 另一个已注册项目路径解析成 B，与绑定 A 冲突 → 越权。
  const otherProject = await rpc(tokenA, {
    action: 'sessions.list', params: { projectKey: EMB_B }, client: { kind: 'mcp' },
  });
  assert.equal(otherProject.status, 400);
  assert.equal(otherProject.body.error.code, 'session/scope-required');
  const otherViaTool = await toolCall(tokenA, 'serial_list', { project: EMB_B });
  assert.equal(otherViaTool.isError, true);
  assert.equal(otherViaTool.payload.error.code, 'session/scope-required');

  // 未注册路径不解析：原值作为字面项目键，与绑定 A 不一致 → 越权。
  for (const raw of ['C:\\No\\Such\\Folder', 'C:\\Unregistered\\Folder']) {
    const denied = await rpc(tokenA, {
      action: 'sessions.list', params: { projectKey: raw }, client: { kind: 'mcp' },
    });
    assert.equal(denied.status, 400, raw);
    assert.equal(denied.body.error.code, 'session/scope-required', raw);
    const toolDenied = await toolCall(tokenA, 'serial_list', { project: raw });
    assert.equal(toolDenied.isError, true, raw);
    assert.equal(toolDenied.payload.error.code, 'session/scope-required', raw);
  }

  // /client/register 只认 root token：项目令牌不能换令牌/改绑定。
  const escalation = await register(tokenA, { kind: 'mcp', project: EMB_B });
  assert.equal(escalation.status, 401);
  assert.equal(escalation.body.error.code, 'host/unauthorized');

  // kind mcp 缺 project/uncategorized 仍被拒；未注册文件夹按原样字面键注册（旧行为不变）。
  const uncategorized = await register(ROOT_TOKEN, { kind: 'mcp', project: 'uncategorized' });
  assert.equal(uncategorized.status, 400);
  const rawFolder = await register(ROOT_TOKEN, { kind: 'mcp', project: 'C:\\Unregistered\\Folder' });
  assert.equal(rawFolder.status, 200);
  assert.deepEqual(rawFolder.body.scope, { level: 'project', projectKey: 'C:\\Unregistered\\Folder' });
  const rawToken = rawFolder.body.token;
  const rawList = await rpc(rawToken, {
    action: 'sessions.list', params: { projectKey: 'C:\\Unregistered\\Folder' }, client: { kind: 'mcp' },
  });
  assert.equal(rawList.status, 200, JSON.stringify(rawList.body));
  assert.equal(rawList.body.value.projectKey, 'C:\\Unregistered\\Folder');
  assert.deepEqual(rawList.body.value.sessions.map((session) => session.id), ['serial-raw']);
});

test('projects RPC: root shell serial.open with folder path persists resolved projectKey', async (t) => {
  const projects = await registryFor(t);
  await projects.create({ name: 'Embedded A', folders: [EMB_A] });
  const opened = [];
  const sessions = sessionsStub({ opened });
  const { dispatcher } = await startHost(t, { projects, sessions });
  const result = await dispatcher.dispatch({
    action: 'serial.open',
    params: { path: 'COM7', baudRate: 115200, projectKey: 'c:/work/emba/' },
    client: { kind: 'shell', pid: 1 },
  }, { token: ROOT_TOKEN });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(opened.length, 1);
  assert.equal(opened[0].projectKey, 'embedded-a');
  assert.equal(opened[0].scope.level, 'global');

  // 表单一深：未注册路径仍是显式项目键（旧行为不变）。
  const raw = await dispatcher.dispatch({
    action: 'serial.open',
    params: { path: 'COM8', baudRate: 115200, projectKey: 'C:\\Manual\\Key' },
    client: { kind: 'shell', pid: 1 },
  }, { token: ROOT_TOKEN });
  assert.equal(raw.ok, true);
  assert.equal(opened[1].projectKey, 'C:\\Manual\\Key');
});

