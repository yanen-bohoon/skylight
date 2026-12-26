import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import {
  AGENT_CAPABILITIES,
  HUMAN_CAPABILITIES,
  MCP_CAPABILITIES,
  ROOT_SHELL_IDENTITY,
  resolveClientIdentity,
} from '../host/client-identity.js';
import { SerialLogService } from '../host/serial-service.js';
import { createHostShutdown } from '../app/main.mjs';
import { SessionRegistry } from '../host/session-registry.js';
import { HOST_AUDIT_FILENAME, HostAuditLog } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';

const PROJECT = 'project-a';
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 19 + 5) & 0xff)).toString('base64url');
const T0 = 1_760_000_000_000;

const rootShell = () => ({ client: { kind: 'shell', pid: 1, name: 'panel' }, token: ROOT_TOKEN });

function makeRegistry() {
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const cliToken = registry.register({ kind: 'cli', projectKey: PROJECT, agent: 'cli-agent', pid: 11 }).token;
  const mcpToken = registry.register({ kind: 'mcp', projectKey: PROJECT, agent: 'mcp-agent', pid: 12 }).token;
  return { registry, cliToken, mcpToken };
}

function shutdownHarness() {
  const events = { frames: [], publish(type, data) { this.frames.push({ type, data }); } };
  const shutdown = createHostShutdown({
    registry: new SessionRegistry(),
    scope: GLOBAL_SCOPE,
    events,
    now: () => T0,
    warn: () => {},
  });
  return { shutdown, events };
}

function sshServices({ audit } = {}) {
  const agentWrites = [];
  const humanWrites = [];
  const session = {
    getInfo: () => ({ id: 'ssh-1', transport: 'ssh', terminal: true }),
    write: async (data, options) => {
      const text = Buffer.from(data).toString('utf8');
      agentWrites.push({ text, options });
      return { bytesWritten: Buffer.byteLength(text) };
    },
  };
  const sessions = {
    listSessions: () => [],
    getSession: () => null,
    getSshTerminalSession: (id) => (id === 'ssh-1' ? session : null),
    writeTerminalInput: async (sessionId, data, options) => {
      const text = Buffer.from(data).toString('utf8');
      humanWrites.push({ sessionId, text, options });
      return { bytesWritten: Buffer.byteLength(text) };
    },
  };
  return { session, sessions, agentWrites, humanWrites, audit };
}

/* ─────────────────────────── 身份解析（纯函数） ─────────────────────────── */

test('identity: verified token record decides effectiveKind; only root can be shell', () => {
  const shell = resolveClientIdentity({
    scope: { level: 'global' },
    record: null,
    claimedKind: 'shell',
  });
  assert.equal(shell.kind, 'shell');
  assert.equal(shell.actor, 'human');
  assert.equal(shell.root, true);
  assert.deepEqual(shell.capabilities, HUMAN_CAPABILITIES);

  const rootCli = resolveClientIdentity({
    scope: { level: 'global' },
    record: null,
    claimedKind: 'cli',
  });
  assert.equal(rootCli.kind, 'cli');
  assert.equal(rootCli.actor, 'agent');
  assert.deepEqual(rootCli.capabilities, AGENT_CAPABILITIES);

  const projectMcpFakeShell = resolveClientIdentity({
    scope: { level: 'project', projectKey: PROJECT },
    record: Object.freeze({ kind: 'mcp', projectKey: PROJECT, agent: null, pid: null, createdAt: T0 }),
    claimedKind: 'shell',
  });
  assert.equal(projectMcpFakeShell.kind, 'mcp', '项目令牌的有效种类恒等于登记 kind');
  assert.equal(projectMcpFakeShell.actor, 'agent');
  assert.equal(projectMcpFakeShell.root, false);
  assert.equal(projectMcpFakeShell.displayKind, 'shell', 'body.client.kind 只作展示提示');
  assert.deepEqual(projectMcpFakeShell.capabilities, MCP_CAPABILITIES);
  assert.equal(projectMcpFakeShell.capabilities.shutdownHost, false);
  assert.equal(projectMcpFakeShell.capabilities.humanTerminalInput, false);

  // 项目级记录写 shell 也不是 root：不能获得 shell / 人类能力。
  assert.equal(resolveClientIdentity({
    scope: { level: 'project', projectKey: PROJECT },
    record: Object.freeze({ kind: 'shell', projectKey: PROJECT, agent: null, pid: null, createdAt: T0 }),
    claimedKind: 'shell',
  }), null);
});

/* ─────────────────────────── F1 dispatcher：伪报 shell ─────────────────────────── */

test('F1: project token faking shell cannot shutdown and does not reach human ssh input', async () => {
  const { registry, cliToken, mcpToken } = makeRegistry();
  const { shutdown } = shutdownHarness();
  const { sessions, agentWrites, humanWrites } = sshServices();
  const dispatcher = createActionDispatcher({
    clientRegistry: registry,
    services: { sessions },
    bindings: { shutdown: ({ identity, reason }) => shutdown.request(identity, { reason }) },
  });

  for (const [label, token, hint] of [
    ['cli token', cliToken, {}],
    ['mcp token', mcpToken, { projectKey: PROJECT }],
  ]) {
    const denied = await dispatcher.dispatch(
      {
        action: 'host.shutdown',
        params: { reason: 'fake-shell', ...hint },
        client: { kind: 'shell', pid: 99, name: `${label}-claims-shell` },
      },
      { token },
    );
    assert.equal(denied.ok, false, `${label} 伪报 shell 不许关主机`);
    assert.equal(denied.error.code, 'host/human-only');
    assert.equal(shutdown.stopping, false);

    const write = await dispatcher.dispatch(
      {
        action: 'ssh.write',
        params: { devSessionId: 'ssh-1', data: `${label}\n`, ...hint },
        client: { kind: 'shell', pid: 99, name: `${label}-claims-shell` },
      },
      { token },
    );
    assert.equal(write.ok, true, JSON.stringify(write.error));
    assert.equal(humanWrites.length, 0, `${label} 伪报 shell 绝不能进人工 writeTerminalInput 分支`);
  }

  assert.equal(agentWrites.length, 2);
  assert.equal(agentWrites.every((entry) => entry.options.source === 'agent'), true);
  assert.equal(agentWrites.every((entry) => entry.options.actor === 'agent'), true);

  // 对照：root shell 的正常路径不回归。
  const human = await dispatcher.dispatch(
    { action: 'ssh.write', params: { devSessionId: 'ssh-1', data: 'human\n' }, client: { kind: 'shell', pid: 1, name: 'panel' } },
    { token: ROOT_TOKEN },
  );
  assert.equal(human.ok, true, JSON.stringify(human.error));
  assert.equal(humanWrites.length, 1);
  assert.equal(humanWrites[0].text, 'human\n');
  assert.equal(humanWrites[0].options.capabilities.humanTerminalInput, true);

  const accepted = await dispatcher.dispatch(
    { action: 'host.shutdown', params: { reason: 'panel' }, client: { kind: 'shell', pid: 1 } },
    { token: ROOT_TOKEN },
  );
  assert.equal(accepted.ok, true, JSON.stringify(accepted.error));
  assert.equal(accepted.value.accepted, true);
  assert.equal(shutdown.stopping, true);
});

test('F1: host.shutdown human-only guard is capability-based in app/main (self-reported kind alone rejected)', async () => {
  const { shutdown } = shutdownHarness();
  const fake = await shutdown.request({ kind: 'shell', pid: 1 }, { reason: 'user' });
  assert.equal(fake.ok, false);
  assert.equal(fake.error.code, 'host/human-only');
  assert.equal(shutdown.stopping, false);

  const verified = await shutdown.request(ROOT_SHELL_IDENTITY, { reason: 'user' });
  assert.deepEqual(verified, { ok: true, value: { accepted: true, total: 0 } });
  assert.equal(shutdown.stopping, true);
});

/* ─────────────────────────── 人类 / Agent 权限矩阵 ─────────────────────────── */

test('F1 permission matrix: human vs agent across shutdown, ssh.write, interrupt, channel and audit', async () => {
  const { registry, cliToken, mcpToken } = makeRegistry();

  const matrix = [
    {
      name: 'root shell',
      token: ROOT_TOKEN,
      client: { kind: 'shell', pid: 101, name: 'panel' },
      projectKey: null,
      kind: 'shell',
      shutdown: true,
      humanInput: true,
      audit: false,
      channel: 'panel',
    },
    {
      name: 'root cli',
      token: ROOT_TOKEN,
      client: { kind: 'cli', pid: 102, name: 'serial-cli' },
      projectKey: null,
      kind: 'cli',
      shutdown: false,
      humanInput: false,
      audit: true,
      channel: 'cli',
    },
    {
      name: 'project cli faking shell',
      token: cliToken,
      client: { kind: 'shell', pid: 103, name: 'fake-shell' },
      projectKey: PROJECT,
      kind: 'cli',
      shutdown: false,
      humanInput: false,
      audit: true,
      channel: 'cli',
    },
    {
      name: 'project mcp faking shell',
      token: mcpToken,
      client: { kind: 'shell', pid: 104, name: 'fake-mcp-shell' },
      projectKey: PROJECT,
      kind: 'mcp',
      shutdown: false,
      humanInput: false,
      audit: true,
      channel: 'tool',
    },
    {
      name: 'project mcp (normal)',
      token: mcpToken,
      client: { kind: 'mcp', pid: 105, name: 'dsh-agent' },
      projectKey: PROJECT,
      kind: 'mcp',
      shutdown: false,
      humanInput: false,
      audit: true,
      channel: 'tool',
    },
  ];

  for (const row of matrix) {
    const hint = row.projectKey === null ? {} : { projectKey: row.projectKey };
    const { shutdown } = shutdownHarness();
    const { sessions, agentWrites, humanWrites } = sshServices();
    const auditRows = [];
    const audit = { recordBestEffort: async (entry) => { auditRows.push(entry); return entry; } };
    const sessionsWithAudit = { ...sessions, audit };
    const dispatcher = createActionDispatcher({
      clientRegistry: registry,
      services: { sessions: sessionsWithAudit, audit },
      bindings: { shutdown: ({ identity, reason }) => shutdown.request(identity, { reason }) },
    });

    const shutdownResult = await dispatcher.dispatch(
      { action: 'host.shutdown', params: { reason: 'matrix', ...hint }, client: row.client },
      { token: row.token },
    );
    assert.equal(shutdownResult.ok, row.shutdown, `${row.name} shutdown`);
    if (row.shutdown) assert.equal(shutdown.stopping, true);
    else assert.equal(shutdownResult.error.code, 'host/human-only', row.name);

    const write = await dispatcher.dispatch(
      { action: 'ssh.write', params: { devSessionId: 'ssh-1', data: 'x', ...hint }, client: row.client },
      { token: row.token },
    );
    assert.equal(write.ok, true, `${row.name} ssh.write: ${JSON.stringify(write.error)}`);
    assert.equal(humanWrites.length, row.humanInput ? 1 : 0, `${row.name} human path count`);
    assert.equal(agentWrites.length, row.humanInput ? 0 : 1, `${row.name} agent path count`);
    if (!row.humanInput) {
      assert.equal(agentWrites[0].options.source, 'agent');
      assert.equal(agentWrites[0].options.actor, 'agent');
    }

    const interrupt = await dispatcher.dispatch(
      { action: 'ssh.interrupt', params: { devSessionId: 'ssh-1', ...hint }, client: row.client },
      { token: row.token },
    );
    assert.equal(interrupt.ok, true, `${row.name} interrupt: ${JSON.stringify(interrupt.error)}`);
    // ssh.interrupt 直接走 session.write；source 仍由验证后的能力决定。
    const interruptWrite = agentWrites.at(-1);
    assert.equal(interruptWrite.text, '\u0003');
    assert.equal(interruptWrite.options.source, row.humanInput ? 'human' : 'agent');

    assert.equal(auditRows.length, row.audit ? 1 : 0, `${row.name} audit rows (only agent ssh.write)`);
    for (const entry of auditRows) {
      assert.equal(entry.client.kind, row.kind, `${row.name} audit uses verified kind`);
      assert.equal(entry.client.name, row.client.name, '可选展示标签保留');
    }

    // serial.open 的 channel 也只由验证后的身份决定。
    let captured = null;
    const openService = {
      listSessions: () => [],
      async open(options) {
        captured = options;
        return {
          getInfo: () => ({ id: 'serial-1', path: options.path, baudRate: options.baudRate }),
          getState: () => 'connected',
        };
      },
    };
    const openDispatcher = createActionDispatcher({
      clientRegistry: registry,
      services: { sessions: openService },
    });
    const opened = await openDispatcher.dispatch(
      {
        action: 'serial.open',
        params: { path: 'COM3', baudRate: 115200, projectKey: row.projectKey ?? 'project-a' },
        client: row.client,
      },
      { token: row.token },
    );
    assert.equal(opened.ok, true, `${row.name} serial.open: ${JSON.stringify(opened.error)}`);
    assert.equal(captured.channel, row.channel, `${row.name} channel`);
  }
});

test('F1: MCP policy uses verified kind; missing projectKey hint is rejected even when body claims shell', async () => {
  const { registry, mcpToken, cliToken } = makeRegistry();
  const { sessions } = sshServices();
  const dispatcher = createActionDispatcher({ clientRegistry: registry, services: { sessions } });

  const missing = await dispatcher.dispatch(
    { action: 'ssh.write', params: { devSessionId: 'ssh-1', data: 'x' }, client: { kind: 'shell', pid: 1 } },
    { token: mcpToken },
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'session/scope-required', '登记 kind=mcp 的令牌伪报 shell 仍受 mcp 收紧');

  const allowed = await dispatcher.dispatch(
    {
      action: 'ssh.write',
      params: { devSessionId: 'ssh-1', data: 'x', projectKey: PROJECT },
      client: { kind: 'shell', pid: 1 },
    },
    { token: mcpToken },
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed.error));

  // 对照：项目 cli 令牌不需要 projectKey 提示（不是 mcp 面），且伪报 shell 仍按 agent 路由。
  const cliWrite = await dispatcher.dispatch(
    { action: 'ssh.write', params: { devSessionId: 'ssh-1', data: 'x' }, client: { kind: 'shell', pid: 1 } },
    { token: cliToken },
  );
  assert.equal(cliWrite.ok, true, JSON.stringify(cliWrite.error));
});

test('F1: audit keeps verified actor/kind and optional display label for a project token faking shell', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'f1-identity-audit-'));
  try {
    const file = path.join(directory, HOST_AUDIT_FILENAME);
    const audit = new HostAuditLog({
      documentStore: new JsonFileDocumentStore({ path: file }),
      now: () => T0,
    });
    const { registry, cliToken } = makeRegistry();
    const { sessions } = sshServices();
    const dispatcher = createActionDispatcher({
      clientRegistry: registry,
      services: { sessions, audit },
    });
    const result = await dispatcher.dispatch(
      {
        action: 'ssh.write',
        params: { devSessionId: 'ssh-1', data: 'echo hi\n' },
        client: { kind: 'shell', pid: 777, name: 'claims-shell' },
      },
      { token: cliToken },
    );
    assert.equal(result.ok, true, JSON.stringify(result.error));

    const document = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(document.entries.length, 1, 'agent write must be audited even if body claims shell');
    const [row] = document.entries;
    assert.equal(row.actor, 'agent', 'verified actor wins over self-reported shell');
    assert.equal(row.clientKind, 'cli', 'verified registered kind');
    assert.equal(row.clientPid, 777);
    assert.equal(row.clientName, 'claims-shell', 'optional display label retained');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('F1: project token with registered shell kind cannot dispatch as shell', async () => {
  const registry = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const shellRecordToken = registry.register({ kind: 'shell', projectKey: PROJECT }).token;
  const dispatcher = createActionDispatcher({
    clientRegistry: registry,
    services: { sessions: { listSessions: () => [] } },
  });
  const result = await dispatcher.dispatch(
    { action: 'host.status', params: {}, client: { kind: 'shell', pid: 1 } },
    { token: shellRecordToken },
  );
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'host/unauthorized');
});

test('F1: SerialLogService.writeTerminalInput rejects callers without verified human capability', async () => {
  const writes = [];
  const fakeSession = {
    id: 'ssh-direct-1',
    getInfo: () => ({ id: 'ssh-direct-1', transport: 'ssh', terminal: true }),
    getState: () => 'connected',
    async open() {},
    async close() {},
    getStats: () => ({}),
    write: async (data, options) => {
      writes.push({ data: Buffer.from(data).toString('utf8'), options });
      return { bytesWritten: Buffer.byteLength(data) };
    },
    subscribe: () => () => {},
  };
  const service = new SerialLogService({
    createSshTerminalSession: () => fakeSession,
    sshIdFactory: () => 'ssh-direct-1',
  });
  const session = await service.openSshTerminal({ host: 'h', user: 'u', projectKey: PROJECT });
  await assert.rejects(
    service.writeTerminalInput(session.id, 'x'),
    (error) => error.code === 'host/unauthorized',
    '没有验证能力不能走人工输入',
  );
  await assert.rejects(
    service.writeTerminalInput(session.id, 'x', { capabilities: { humanTerminalInput: false } }),
    (error) => error.code === 'host/unauthorized',
  );
  const ok = await service.writeTerminalInput(session.id, 'ok', { capabilities: HUMAN_CAPABILITIES });
  assert.deepEqual(ok, { bytesWritten: 2 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].options.source, 'human');
  assert.equal(writes[0].options.actor, 'human');
  await service.close(session.id, { scope: GLOBAL_SCOPE });
});
