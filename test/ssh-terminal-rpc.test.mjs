import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { SerialLogService } from '../host/serial-service.js';
import { SshConnectService } from '../host/ssh-connect.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';
import { waitFor } from './ssh-harness.mjs';
import { GLOBAL_SCOPE as GLOBAL } from '../host/project-scope.js';
import { actionHarness } from './action-harness.mjs';

/** `ssh.write` / `ssh.resize` 只认 SSH 会话：给个能过 `resolveSshSession` 的桩。 */
const sshSessionStub = id => ({ getInfo: () => ({ id, transport: 'ssh', terminal: true }) });

test('ssh.write: decodes utf8, base64 and hex exactly and rejects malformed payloads', async () => {
  const writes = [];
  const { call } = actionHarness({
    services: {
      sessions: {
        getSshTerminalSession: id => sshSessionStub(id),
        async writeTerminalInput(sessionId, data) {
          writes.push({ sessionId, data: Buffer.from(data) });
          return { bytesWritten: data.length };
        },
      },
    },
  });

  const utf8 = await call('ssh.write', { devSessionId: 'ssh-1', data: 'in\t', encoding: 'utf8' });
  assert.deepEqual(utf8, { ok: true, value: { bytesWritten: 3 } });
  assert.equal(writes[0].data.toString('utf8'), 'in\t');

  const base64 = await call('ssh.write', {
    devSessionId: 'ssh-1',
    data: Buffer.from([0x03, 0x04]).toString('base64'),
    encoding: 'base64',
  });
  assert.deepEqual(base64, { ok: true, value: { bytesWritten: 2 } });
  assert.deepEqual([...writes[1].data], [0x03, 0x04]);

  // 解码统一后 hex 也走同一个解码器（以前这个入口只有 utf8/base64）。
  const hex = await call('ssh.write', { devSessionId: 'ssh-1', data: '03 04', encoding: 'hex' });
  assert.deepEqual(hex, { ok: true, value: { bytesWritten: 2 } });
  assert.deepEqual([...writes[2].data], [0x03, 0x04]);

  const invalid = [
    null,
    {},
    { devSessionId: '', data: 'x' },
    { devSessionId: 's', data: '' },
    { devSessionId: 's', data: '0g', encoding: 'hex' },
    { devSessionId: 's', data: '@@@@', encoding: 'base64' },
    { devSessionId: 's', data: [256] },
    { devSessionId: 's', data: 42 },
    { devSessionId: 's', data: 'x'.repeat(1024 * 1024 + 1) },
  ];
  for (const payload of invalid) {
    const result = await call('ssh.write', payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    // 动作面参数错只有一个码（§4.4 通用说明 B1）。
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload));
  }
});

test('ssh.resize: validates cols/rows and returns the applied size', async () => {
  const calls = [];
  const { call } = actionHarness({
    services: {
      sessions: {
        getSshTerminalSession: id => sshSessionStub(id),
        resizeTerminal(sessionId, cols, rows) {
          calls.push({ sessionId, cols, rows });
          return { cols, rows, changed: true };
        },
      },
    },
  });
  const result = await call('ssh.resize', { devSessionId: 'ssh-1', cols: 132, rows: 43 });
  assert.deepEqual(result, { ok: true, value: { cols: 132, rows: 43 } });
  assert.deepEqual(calls, [{ sessionId: 'ssh-1', cols: 132, rows: 43 }]);

  for (const payload of [
    null,
    {},
    { devSessionId: 's', cols: 0, rows: 30 },
    { devSessionId: 's', cols: 120, rows: 0 },
    { devSessionId: 's', cols: 120.5, rows: 30 },
    { devSessionId: 's', cols: '120', rows: 30 },
  ]) {
    const invalid = await call('ssh.resize', payload);
    assert.equal(invalid.ok, false, JSON.stringify(payload));
    assert.equal(invalid.error.code, 'session/validation-failed');
  }
});

test('ssh.write / ssh.resize: unknown sessions are session/not-found', async () => {
  const { call } = actionHarness({
    services: {
      sessions: {
        getSshTerminalSession: () => null,
        async writeTerminalInput() {
          throw new Error('must not be reached');
        },
        resizeTerminal() {
          throw new Error('must not be reached');
        },
      },
    },
  });
  const input = await call('ssh.write', { devSessionId: 'missing', data: 'x' });
  assert.equal(input.error.code, 'session/not-found');
  const resize = await call('ssh.resize', { devSessionId: 'missing', cols: 80, rows: 24 });
  assert.equal(resize.error.code, 'session/not-found');
});

test('ssh terminal: fake PTY end to end — open, raw in<Tab>, output, snapshot, and close', async () => {
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
  });

  // 直连不需要档案服务，装配模块只用到会话创建器；这里按生产形状把入口接上。
  const sshConnect = new SshConnectService({
    keyStore: { async withPrivateKey() { throw new Error('direct opens never read a managed key'); } },
    hostKeyVerifier: { async verify() { return { changed: false }; } },
    sessionCreator: service,
  });
  const { call } = actionHarness({ services: { sessions: service, ssh: sshConnect } });
  const opened = await call('ssh.open', {
    projectKey: 'test-project',
    host: 'buildbox.example',
    user: 'dev',
    port: 2222,
  });
  assert.equal(opened.ok, true, JSON.stringify(opened.error));
  assert.equal(opened.value.session.terminal, true);
  // §4.4 D 只转发 8 个键；cols/rows 不是 ssh.open 参数，会话尺寸走 ssh-connect 的默认 120×30。
  assert.equal(opened.value.session.cols, 120);
  assert.equal(opened.value.session.rows, 30);

  const sessionId = opened.value.session.id;
  const transport = fake.transports[0];
  assert.equal(transport.opened, true);

  const output = [];
  const unsubscribe = service.subscribeTerminal(sessionId, (frame) => output.push(frame), { scope: GLOBAL });
  assert.equal(output[0].type, 'ready');
  assert.equal(output[0].rows, 30);

  transport.afterWrite = (buffer, fakeTransport) => {
    // Simulate the remote shell echoing the typed bytes and completing `init`.
    fakeTransport.emitData(Buffer.from('dev@buildbox:~$ ', 'utf8'));
    fakeTransport.emitData(buffer);
    if (buffer.toString('utf8').includes('\t')) {
      fakeTransport.emitData('init\r\ndev@buildbox:~$ ');
    } else {
      fakeTransport.emitData('\r\nhi\r\ndev@buildbox:~$ ');
    }
  };

  const input = await call('ssh.write', {
    devSessionId: sessionId,
    data: 'in\t',
    encoding: 'utf8',
  });
  assert.equal(input.ok, true);
  assert.equal(input.value.bytesWritten, 3);
  assert.equal(transport.writtenText(), 'in\t');
  await waitFor(() => output.filter((frame) => frame.type === 'output').length >= 2);

  const session = service.getSshTerminalSession(sessionId, { scope: GLOBAL });
  assert.ok(session);
  const transcript = session.getSnapshot().lines.map((line) => line.text);
  assert.ok(transcript.some((line) => line.includes('init')), `transcript: ${JSON.stringify(transcript)}`);
  const raw = Buffer.concat(output.filter((frame) => frame.type === 'output').map((frame) => frame.chunk)).toString('utf8');
  assert.match(raw, /dev@buildbox:~\$ in\tinit/);
  assert.equal(raw.includes('[input]'), false);

  const resize = await call('ssh.resize', { devSessionId: sessionId, cols: 100, rows: 40 });
  assert.equal(resize.ok, true);
  assert.deepEqual(transport.resizes, [[100, 40]]);

  const closed = await call('sessions.close', { devSessionId: sessionId });
  assert.deepEqual(closed, { ok: true, value: { sessionId, closed: true } });
  assert.equal(transport.closed, true);
  unsubscribe();
});

/* ─────────── U16：ssh.write / ssh.resize / ssh.interrupt 走动作层的验收 ───────────
 *
 * 真 `SerialLogService` + 真 `SshTerminalSession` + 假 PTY；身份路由只认 `client.kind`：
 * 壳（shell）是人工，mcp/cli 是 agent。仲裁、守卫全在会话对象里，动作层不重复判。
 */

const SSH_ACTION_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + 7) & 0xff)).toString('base64url');

/** 开一台假 PTY 终端并把动作层分派器接上，返回分派器与那台假 PTY。 */
async function sshActionFixture({ humanIdleMs } = {}) {
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
      ...humanIdleMs === undefined ? {} : { humanIdleMs },
    }),
  });
  const sshConnect = new SshConnectService({
    keyStore: { async withPrivateKey() { throw new Error('direct opens never read a managed key'); } },
    hostKeyVerifier: { async verify() { return { changed: false }; } },
    sessionCreator: service,
  });
  const clients = new ClientRegistry({ rootToken: SSH_ACTION_ROOT_TOKEN });
  // §5.4.3：mcp 调用必须项目级令牌 + 同名 projectKey 提示；D9 会话显式落在真实项目。
  const SSH_ACTION_PROJECT = 'ssh-action-project';
  const mcpToken = clients.register({ kind: 'mcp', projectKey: SSH_ACTION_PROJECT }).token;
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { sessions: service, ssh: sshConnect },
  });
  const request = (action, params, kind = 'mcp') => ({
    action,
    params: kind === 'mcp' ? { ...params, projectKey: SSH_ACTION_PROJECT } : params,
    client: { kind, pid: 1 },
  });
  // 壳（人工）仍用 root；agent 侧用项目级令牌。
  const tokenFor = (kind = 'mcp') => (kind === 'mcp' ? mcpToken : SSH_ACTION_ROOT_TOKEN);
  // 注意：这里传的 cols/rows 会被动作层丢弃（§4.4 D 只转发 8 键），会话尺寸走默认 120×30——
  // 数值相同纯属巧合，断言（同尺寸无副作用、换尺寸才下发）不依赖这两个参数生效。
  const opened = await dispatcher.dispatch(
    request('ssh.open', { host: 'buildbox.example', user: 'dev', cols: 120, rows: 30 }),
    { token: tokenFor() },
  );
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return {
    dispatcher,
    request,
    tokenFor,
    service,
    fake,
    transport: fake.transports[0],
    sessionId: opened.value.session.id,
  };
}

test('ssh.write: input arbitration between human and agent is unchanged', async () => {
  // 人类空闲窗拉到 60 秒：人类刚写过之后的整个窗口里，agent 必须让位——不需要等钟。
  const { dispatcher, request, tokenFor, transport, sessionId } = await sshActionFixture({ humanIdleMs: 60000 });

  // ① agent 先写：没人挡它，字节进 PTY。
  const agentFirst = await dispatcher.dispatch(
    request('ssh.write', { devSessionId: sessionId, data: 'agent one\n' }),
    { token: tokenFor() },
  );
  assert.equal(agentFirst.ok, true, JSON.stringify(agentFirst.error));
  assert.equal(agentFirst.value.bytesWritten, 10);
  assert.equal(transport.writtenText(), 'agent one\n');

  // ② 人类（壳）在 agent 租约期内写：恒赢，字节立刻进 PTY。
  const human = await dispatcher.dispatch(
    request('ssh.write', { devSessionId: sessionId, data: 'human\n' }, 'shell'),
    { token: tokenFor('shell') },
  );
  assert.equal(human.ok, true, JSON.stringify(human.error));
  assert.equal(human.value.bytesWritten, 6);
  assert.equal(transport.writtenText(), 'agent one\nhuman\n');

  // ③ 人类刚写过，agent 再写：`terminal/busy` 整族透传，一个字节都不进 PTY。
  const agentBusy = await dispatcher.dispatch(
    request('ssh.write', { devSessionId: sessionId, data: 'agent two\n' }),
    { token: tokenFor() },
  );
  assert.equal(agentBusy.ok, false, '人类活跃期内 agent 写必须失败');
  assert.equal(agentBusy.error.code, 'terminal/busy', '仲裁码原样透传（§4.6 M2）');
  assert.equal(transport.writtenText().includes('agent two'), false);
});

test('ssh.resize: same size is a no-op', async () => {
  const { dispatcher, request, tokenFor, transport, sessionId } = await sshActionFixture();
  assert.deepEqual(transport.resizes, [], 'open 给的 120x30 是初始尺寸，不产生 resize 调用');

  const same = await dispatcher.dispatch(
    request('ssh.resize', { devSessionId: sessionId, cols: 120, rows: 30 }),
    { token: tokenFor() },
  );
  assert.equal(same.ok, true, JSON.stringify(same.error));
  assert.deepEqual(same.value, { cols: 120, rows: 30 });
  assert.deepEqual(transport.resizes, [], '同尺寸不碰 transport（无副作用）');

  const changed = await dispatcher.dispatch(
    request('ssh.resize', { devSessionId: sessionId, cols: 100, rows: 40 }),
    { token: tokenFor() },
  );
  assert.equal(changed.ok, true, JSON.stringify(changed.error));
  assert.deepEqual(changed.value, { cols: 100, rows: 40 });
  assert.deepEqual(transport.resizes, [[100, 40]], '真换尺寸才进 transport');
});

test('ssh.interrupt: sends one 0x03', async () => {
  const { dispatcher, request, tokenFor, transport, sessionId } = await sshActionFixture();
  const interrupted = await dispatcher.dispatch(
    request('ssh.interrupt', { devSessionId: sessionId }),
    { token: tokenFor() },
  );
  assert.equal(interrupted.ok, true, JSON.stringify(interrupted.error));
  assert.deepEqual(interrupted.value, { ctrlC: true });
  assert.deepEqual(
    transport.writes,
    [Buffer.from([0x03])],
    '恰好一次写入、恰好一个字节 0x03',
  );
});
