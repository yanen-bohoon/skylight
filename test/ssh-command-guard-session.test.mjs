import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { SshCommandGuard } from '../host/ssh-command-guard.js';
import { SerialLogService } from '../host/serial-service.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

function makeSession({ enabled = { A: true, B: false, C: false, custom: false } } = {}) {
  const guard = new SshCommandGuard({ state: { enabled, custom: [], counts: {} } });
  const fake = createFakeTerminalTransportFactory();
  const session = new SshTerminalSession({
    id: 'ssh-guard-1',
    host: 'buildbox.example',
    user: 'dev',
    port: 2222,
    cols: 120,
    rows: 30,
    transportFactory: fake.factory,
    commandGuard: guard,
    humanIdleMs: 10,
  });
  return { session, fake, guard };
}

test('SshTerminalSession guard: an agent line is blocked before it reaches the PTY', async () => {
  const { session, fake, guard } = makeSession();
  await session.open();
  const transport = fake.transports[0];

  await assert.rejects(
    session.write('rm -rf /\n', { source: 'agent' }),
    (error) => error.code === 'terminal/command-blocked'
      && error.details.rule.id === 'A1'
      && typeof error.details.hint === 'string',
  );

  // Only the Ctrl+C used to clear a half-typed line is written.
  assert.deepEqual(transport.writes.map((buffer) => buffer.toString('utf8')), ['\u0003']);
  assert.equal(guard.snapshot().counts.A1, 1);
  const transcript = session.getTranscriptLines({ limit: 20 });
  assert.equal(transcript.some((text) => text.includes('[blocked]') && text.includes('rm -rf /')), true);
  await session.close();
});

test('SshTerminalSession guard: human input is never blocked', async () => {
  const { session, fake } = makeSession();
  await session.open();
  const transport = fake.transports[0];

  await session.write('rm -rf /\n', { source: 'human' });
  assert.equal(transport.writes.at(-1).toString('utf8'), 'rm -rf /\n');
  await session.close();
});

test('SshTerminalSession guard: typing a command character by character is caught on Enter', async () => {
  const { session, fake } = makeSession();
  await session.open();
  const transport = fake.transports[0];

  await session.write('rm -rf ', { source: 'agent' });
  await session.write('/', { source: 'agent' });
  await assert.rejects(
    session.write('\r', { source: 'agent' }),
    (error) => error.code === 'terminal/command-blocked',
  );
  assert.equal(transport.writes.some((buffer) => buffer.toString('utf8') === 'rm -rf /\r'), false);
  await session.close();
});

test('SshTerminalSession guard: C-class matches are logged and still written', async () => {
  const { session, fake, guard } = makeSession({ enabled: { A: true, B: false, C: true, custom: false } });
  await session.open();
  const transport = fake.transports[0];

  await session.write('cat ~/.ssh/id_ed25519\n', { source: 'agent' });
  assert.equal(transport.writes.at(-1).toString('utf8'), 'cat ~/.ssh/id_ed25519\n');
  assert.equal(guard.snapshot().counts.C1, 1);
  await session.close();
});

/**
 * U16：`ssh.write` 的动作层验收——agent 写命中规则时，`terminal/command-blocked`
 * 原样回到调用方（§4.6 M2），命令一个字节都不进 PTY。守卫是真的，路由走真分派器。
 */
test('guard: an agent ssh.write that matches a rule returns terminal/command-blocked and never reaches the pty', async () => {
  const GUARD_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 17 + 11) & 0xff)).toString('base64url');
  const guard = new SshCommandGuard({ state: { enabled: { A: true, B: false, C: false, custom: false }, custom: [], counts: {} } });
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({ ...options, transportFactory: fake.factory }),
  });
  service.setCommandGuard(guard);
  const sshConnect = new SshConnectService({
    keyStore: { async withPrivateKey() { throw new Error('direct opens never read a managed key'); } },
    hostKeyVerifier: { async verify() { return { changed: false }; } },
    sessionCreator: service,
  });
  const clients = new ClientRegistry({ rootToken: GUARD_ROOT_TOKEN });
  // §5.4.3：mcp 调用必须项目级令牌 + 同名 projectKey 提示；D9 会话显式落在真实项目。
  const GUARD_PROJECT = 'guard-project';
  const mcpToken = clients.register({ kind: 'mcp', projectKey: GUARD_PROJECT }).token;
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: service, ssh: sshConnect },
  });
  const request = (action, params, kind = 'mcp') => ({
    action,
    params: kind === 'mcp' ? { ...params, projectKey: GUARD_PROJECT } : params,
    client: { kind, pid: 1 },
  });
  const opened = await dispatcher.dispatch(
    request('ssh.open', { host: 'buildbox.example', user: 'dev' }),
    { token: mcpToken },
  );
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const sessionId = opened.value.session.id;
  const transport = fake.transports[0];

  const blocked = await dispatcher.dispatch(
    request('ssh.write', { devSessionId: sessionId, data: 'rm -rf /\n' }),
    { token: mcpToken },
  );
  assert.equal(blocked.ok, false, '命中规则的 agent 写必须失败');
  assert.equal(blocked.error.code, 'terminal/command-blocked', '守卫码原样透传（§4.6 M2），不改写');
  assert.equal(blocked.error.details.rule.id, 'A1', '命中的规则随 details 带出');
  assert.deepEqual(
    transport.writes.map((buffer) => buffer.toString('utf8')),
    ['\u0003'],
    '命令一个字节都不进 PTY（只剩清行的那一次 Ctrl+C）',
  );
  assert.equal(guard.snapshot().counts.A1, 1, '命中计数落在守卫自己身上');
});
