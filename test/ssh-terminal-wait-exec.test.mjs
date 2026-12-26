import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogService } from '../host/serial-service.js';
import { SshTerminalSession } from '../host/ssh-terminal-session.js';
import { createSshTerminalTool } from '../host/ssh-tool.js';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { SshCommandGuard } from '../host/ssh-command-guard.js';
import { createFakeTerminalTransportFactory } from './ssh-terminal-harness.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createHarness({ cols = 80, rows = 24 } = {}) {
  const fake = createFakeTerminalTransportFactory();
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
  });
  const session = await service.openSshTerminal({ host: 'buildbox.example', user: 'dev', cols, rows });
  const tool = createSshTerminalTool({ service });
  return { fake, service, session, tool, transport: fake.transports[0] };
}

async function waitUntil(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(5);
  }
  return false;
}

test('ssh_terminal wait screenRegex: matches visible screen text and returns the bounded screen snapshot', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'wait', screenRegex: 'READY\\s+\\d+', timeoutMs: 1000, sessionId: session.id });
  await delay(10);
  transport.emitData('booting kernel\r\nREADY 42\r\n');
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.action, 'wait');
  assert.equal(result.matched, true);
  assert.equal(result.reason, 'screen-regex');
  assert.ok(result.screen.lines.some((line) => line.includes('READY 42')), JSON.stringify(result.screen.lines));
  assert.equal(result.screen.lines.some((line) => line.includes('\u001b')), false);
  assert.equal(Number.isInteger(result.elapsedMs), true);
  assert.ok(result.elapsedMs >= 0);

  // A regex that already matches the visible screen resolves immediately.
  const immediate = await tool.execute({ action: 'wait', screenRegex: 'READY 42', timeoutMs: 1000, sessionId: session.id });
  assert.equal(immediate.ok, true);
  assert.equal(immediate.reason, 'screen-regex');
  assert.ok(immediate.screen.lines.includes('READY 42'));

  const direct = await session.waitForScreen({ screenRegex: 'READY 42', timeoutMs: 1000 });
  assert.equal(direct.reason, 'screen-regex');
  assert.ok(direct.screen.lines.includes('READY 42'));

  await session.dispose();
});

test('ssh_terminal wait prompt: waits for a default prompt and for shell-integration prompt markers', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'wait', prompt: true, timeoutMs: 1000, sessionId: session.id });
  await delay(10);
  assert.equal(await Promise.race([pending.then(() => 'settled'), delay(10).then(() => 'pending')]), 'pending');
  transport.emitData('running checks\r\nall good\r\ndev@buildbox:~$ ');
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'prompt');
  assert.ok(result.screen.lines.some((line) => line.includes('all good')), JSON.stringify(result.screen.lines));
  assert.ok(result.screen.lines.at(-1).trim().endsWith('$'), JSON.stringify(result.screen.lines));

  const regexOnly = await tool.execute({
    action: 'wait',
    promptRegex: '[$#]\\s*$',
    timeoutMs: 1000,
    sessionId: session.id,
  });
  assert.equal(regexOnly.ok, true);
  assert.equal(regexOnly.reason, 'prompt');

  // A remote shell with shell integration may use a prompt that does not end
  // with a common prompt glyph; the OSC 133 A marker still identifies it.
  transport.emitData('\r\n\x1b]133;A\x07my-custom-prompt ');
  const shellPrompt = await tool.execute({ action: 'wait', prompt: true, timeoutMs: 1000, sessionId: session.id });
  assert.equal(shellPrompt.ok, true);
  assert.equal(shellPrompt.reason, 'prompt');
  assert.ok(shellPrompt.screen.lines.some((line) => line.includes('my-custom-prompt')), JSON.stringify(shellPrompt.screen.lines));

  await session.dispose();
});

test('ssh_terminal wait idleMs: resolves only after output has been quiet for the requested time', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'wait', idleMs: 60, timeoutMs: 1000, sessionId: session.id });
  await delay(10);
  assert.equal(await Promise.race([pending.then(() => 'settled'), delay(10).then(() => 'pending')]), 'pending');
  transport.emitData('partial output');
  await delay(10);
  assert.equal(await Promise.race([pending.then(() => 'settled'), delay(10).then(() => 'pending')]), 'pending');
  transport.emitData(' + more');
  const result = await pending;

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'idle');
  assert.ok(result.screen.lines.some((line) => line.includes('partial output + more')));
  assert.ok(result.elapsedMs >= 50, `idle wait returned too early: ${result.elapsedMs}ms`);

  await session.dispose();
});

test('ssh_terminal wait: timeout is a hard ssh/wait-timeout error, not a hang or a soft result', async () => {
  const { session, tool } = await createHarness();

  const started = Date.now();
  const result = await tool.execute({ action: 'wait', screenRegex: 'NEVER-APPEARS', timeoutMs: 80, sessionId: session.id });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ssh/wait-timeout');
  assert.match(result.error.message, /timed out/i);
  assert.equal(Number.isInteger(result.elapsedMs), true);
  assert.ok(Date.now() - started < 1000);

  await session.dispose();
});

test('ssh_terminal wait: SSH disconnect ends the wait with ssh/disconnected', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'wait', screenRegex: 'never', timeoutMs: 2000, sessionId: session.id });
  await delay(10);
  transport.emitExit({ code: 255, signal: null });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ssh/disconnected');
  await session.dispose();
});

test('ssh_terminal exec: uses shell-integration D markers, sends exact command bytes, and returns exitCode/screen/elapsedMs', async () => {
  const { session, tool, transport } = await createHarness();
  // Enable shell integration on the fake remote shell.
  transport.emitData('\x1b]133;A\x07dev@buildbox:~$ ');
  assert.equal(session.getShellIntegrationState().supported, true);

  transport.afterWrite = (buffer, fakeTransport) => {
    const text = buffer.toString('utf8');
    if (text === 'echo hi\r') {
      fakeTransport.emitData('echo hi\r\nhi\r\n');
      fakeTransport.emitData('\x1b]133;D;');
      fakeTransport.emitData('0\x07\x1b]133;A\x07dev@buildbox:~$ ');
    } else if (text === 'false\r') {
      fakeTransport.emitData('false\r\n\x1b]133;D;3\x07\x1b]133;A\x07dev@buildbox:~$ ');
    }
  };

  const result = await tool.execute({ action: 'exec', command: 'echo hi', timeoutMs: 1000, sessionId: session.id });
  assert.equal(result.ok, true);
  assert.equal(result.action, 'exec');
  assert.equal(result.source, 'agent');
  assert.equal(result.completion, 'shell-integration');
  assert.equal(result.exitCode, 0);
  assert.equal(result.exitCodeKnown, true);
  assert.equal(Number.isInteger(result.elapsedMs), true);
  assert.ok(result.screen.lines.some((line) => line.includes('hi')), JSON.stringify(result.screen.lines));
  assert.equal(transport.writes[0].toString('utf8'), 'echo hi\r', 'exec must send exactly the command plus Enter');

  const failed = await tool.execute({ action: 'exec', command: 'false', timeoutMs: 1000, sessionId: session.id });
  assert.equal(failed.ok, true);
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.completion, 'shell-integration');

  const transcript = session.getSnapshot().lines.filter((line) => line.source === 'agent');
  assert.ok(transcript.some((line) => line.kind === 'input' && line.text.includes('exec') && line.text.includes('echo hi')));
  assert.ok(transcript.some((line) => line.kind === 'result' && line.text.includes('exit 0')), JSON.stringify(transcript));

  await session.dispose();
});

test('ssh_terminal exec: falls back to the POSIX sentinel protocol and parses the remote exit code', async () => {
  const { session, tool, transport } = await createHarness();
  assert.equal(session.getShellIntegrationState().supported, false);

  transport.afterWrite = (buffer, fakeTransport) => {
    const text = buffer.toString('utf8');
    if (!text.includes('printf')) return;
    fakeTransport.emitData(`${text.trim()}\r\n`);
    fakeTransport.emitData('__DSH_EXEC_ok_7__\r\ndev@buildbox:~$ ');
  };

  const result = await tool.execute({
    action: 'exec',
    command: 'false',
    sentinelText: 'ok',
    timeoutMs: 1000,
    sessionId: session.id,
  });

  assert.equal(result.ok, true);
  assert.equal(result.completion, 'sentinel');
  assert.equal(result.exitCode, 7);
  assert.equal(result.exitCodeKnown, true);
  assert.ok(result.screen.lines.some((line) => line.includes('__DSH_EXEC_ok_7__')), JSON.stringify(result.screen.lines));

  const written = transport.writes[0].toString('utf8');
  assert.match(written, /^false; printf/);
  assert.equal(written.includes('__DSH_EXEC_ok_'), false, 'the echoed command must not contain the contiguous sentinel plaintext');
  assert.ok(written.includes('"__DSH""_EXEC_ok_"'), written);

  await session.dispose();
});

test('ssh_terminal exec: explicit promptRegex fallback completes without a sentinel and reports an unknown exit code', async () => {
  const { session, tool, transport } = await createHarness();

  transport.afterWrite = (buffer, fakeTransport) => {
    const text = buffer.toString('utf8');
    if (text !== 'echo done\r') return;
    fakeTransport.emitData('echo done\r\ndone\r\nroot@buildbox:~# ');
  };

  const result = await tool.execute({
    action: 'exec',
    command: 'echo done',
    sentinel: false,
    promptRegex: '[$#]\\s*$',
    timeoutMs: 1000,
    sessionId: session.id,
  });

  assert.equal(result.ok, true);
  assert.equal(result.completion, 'prompt');
  assert.equal(result.exitCode, null);
  assert.equal(result.exitCodeKnown, false);
  assert.ok(result.screen.lines.some((line) => line.includes('done')), JSON.stringify(result.screen.lines));
  assert.equal(transport.writes[0].toString('utf8'), 'echo done\r');

  await session.dispose();
});

test('ssh_terminal exec: Ctrl+C cancels an in-flight command with ssh/exec-cancelled', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'exec', command: 'sleep 100', timeoutMs: 2000, sessionId: session.id });
  assert.equal(await waitUntil(() => transport.writes.length >= 1), true);
  assert.equal(transport.writes[0].toString('utf8').startsWith('sleep 100;'), true);

  const interrupted = await tool.execute({ action: 'interrupt', sessionId: session.id });
  assert.equal(interrupted.ok, true);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.action, 'exec');
  assert.equal(result.cancelled, true);
  assert.equal(result.error.code, 'ssh/exec-cancelled');
  assert.equal(Number.isInteger(result.elapsedMs), true);
  assert.deepEqual(transport.writes.at(-1), Buffer.from([0x03]));

  await session.dispose();
});

test('ssh_terminal exec: timeout ends the command with ssh/exec-timeout instead of hanging', async () => {
  const { session, tool } = await createHarness();

  const started = Date.now();
  const result = await tool.execute({ action: 'exec', command: 'sleep 100', timeoutMs: 80, sessionId: session.id });
  assert.equal(result.ok, false);
  assert.equal(result.action, 'exec');
  assert.equal(result.error.code, 'ssh/exec-timeout');
  assert.equal(result.timeout, true);
  assert.equal(Number.isInteger(result.elapsedMs), true);
  assert.ok(Date.now() - started < 1000);

  await session.dispose();
});

test('ssh_terminal exec: SSH disconnect ends the command with ssh/disconnected', async () => {
  const { session, tool, transport } = await createHarness();

  const pending = tool.execute({ action: 'exec', command: 'sleep 100', timeoutMs: 2000, sessionId: session.id });
  assert.equal(await waitUntil(() => transport.writes.length >= 1), true);
  transport.emitExit({ code: 255, signal: null });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.action, 'exec');
  assert.equal(result.error.code, 'ssh/disconnected');
  await session.dispose();
});

test('ssh_terminal wait/exec: results stay bounded by maxRows and maxChars', async () => {
  const { session, tool, transport } = await createHarness();

  transport.afterWrite = (buffer, fakeTransport) => {
    if (buffer.toString('utf8').includes('printf')) {
      fakeTransport.emitData('__DSH_EXEC_bounded_0__\r\n');
    }
  };
  const execResult = await tool.execute({
    action: 'exec',
    command: 'seq 1 200',
    sentinelText: 'bounded',
    maxRows: 4,
    maxChars: 200,
    timeoutMs: 1000,
    sessionId: session.id,
  });
  assert.equal(execResult.ok, true);
  assert.ok(execResult.screen.lineCount <= 4, JSON.stringify(execResult.screen));
  assert.ok(execResult.screen.lines.join('\n').length <= 200);
  assert.equal(execResult.screen.maxRows, 4);
  assert.equal(execResult.screen.maxChars, 200);

  transport.emitData('line-1\r\nline-2\r\nline-3\r\nline-4\r\nline-5\r\nline-6\r\nPROMPT$ ');
  const waitResult = await tool.execute({
    action: 'wait',
    prompt: true,
    maxRows: 3,
    maxChars: 100,
    timeoutMs: 1000,
    sessionId: session.id,
  });
  assert.equal(waitResult.ok, true);
  assert.ok(waitResult.screen.lineCount <= 3);
  assert.ok(waitResult.screen.lines.join('\n').length <= 100);
  assert.equal(waitResult.screen.truncated, true);

  await session.dispose();
});

test('ssh_terminal wait/exec: validate new conditions and reject legacy line-log sessions', async () => {
  const { session, tool } = await createHarness();

  for (const args of [
    { action: 'wait' },
    { action: 'wait', query: 'x', screenRegex: 'y' },
    { action: 'wait', screenRegex: '[' },
    { action: 'wait', promptRegex: '[' , prompt: true },
    { action: 'wait', idleMs: 0 },
    { action: 'wait', timeoutMs: 0 },
    { action: 'exec' },
    { action: 'exec', command: 'echo x\necho y' },
    { action: 'exec', command: 'x', sentinelText: 'bad token!' },
  ]) {
    const result = await tool.execute({ ...args, sessionId: session.id });
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'tool/invalid-arguments', JSON.stringify(args));
  }

  // Legacy line-log sessions cannot wait on a screen or exec.
  const legacyWrites = [];
  const legacy = {
    id: 'ssh-legacy',
    transport: 'ssh',
    getInfo() {
      return { id: this.id, transport: 'ssh', host: 'h', user: 'u', port: 22, state: 'connected' };
    },
    getState() { return 'connected'; },
    getStats() {
      return { totalBytes: 0, totalLines: 0, currentBufferLines: 0, currentBufferBytes: 0, droppedLines: 0 };
    },
    getSnapshot() {
      return { type: 'snapshot', session: this.getInfo(), lines: [], droppedLines: 0, stats: this.getStats() };
    },
    subscribe(listener) {
      listener(this.getSnapshot());
      return () => {};
    },
    async write(data) {
      legacyWrites.push(data);
      return { bytesWritten: Buffer.byteLength(String(data), 'utf8') };
    },
  };
  const legacyService = {
    listSessions: () => [legacy.getInfo()],
    getSession: () => legacy,
  };
  const legacyTool = createSshTerminalTool({ service: legacyService });
  for (const args of [
    { action: 'wait', prompt: true },
    { action: 'wait', screenRegex: 'x' },
    { action: 'exec', command: 'uname -a' },
  ]) {
    const result = await legacyTool.execute(args);
    assert.equal(result.ok, false, JSON.stringify(args));
    assert.equal(result.error.code, 'ssh/screen-unavailable', JSON.stringify(args));
  }
  assert.deepEqual(legacyWrites, []);

  await session.dispose();
});

/* ───────────────── 动作面（`ssh.exec`，§4.4 D 后四个动作） ───────────────── */

/**
 * 同一条真 `SshTerminalSession`（假传输），但请求从动作面（`host/actions.js`）发出。
 *
 * `ssh.exec` 的返回形状与守卫边界都在动作面：工具面只证明工具自己的行为，动作面
 * 必须自己验一遍 `stdout`/`stderr`/`exitCodeKnown` 与租约。
 */
async function createActionHarness({ cols = 80, rows = 24 } = {}) {
  const fake = createFakeTerminalTransportFactory();
  const guard = new SshCommandGuard({ state: { enabled: { A: true } } });
  const service = new SerialLogService({
    createSshTerminalSession: (options) => new SshTerminalSession({
      ...options,
      transportFactory: fake.factory,
    }),
  });
  service.setCommandGuard(guard);
  const session = await service.openSshTerminal({ host: 'buildbox.example', user: 'dev', cols, rows });
  const rootToken = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 13 + 7) & 0xff)).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  // §5.4.3：mcp 调用必须项目级令牌 + 同名 projectKey 提示；会话直接开在默认项目。
  const mcpToken = clients.register({ kind: 'mcp', projectKey: 'uncategorized' }).token;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: service, guard } });
  const call = (action, params) => dispatcher.dispatch(
    {
      action,
      params: { ...params, projectKey: 'uncategorized' },
      client: { kind: 'mcp', pid: 4242, name: 'u17-agent' },
    },
    { token: mcpToken },
  );
  return { fake, service, session, transport: fake.transports[0], call };
}

test('exec: stderr is always the empty string and stdout is the bounded screen delta', async () => {
  const { session, transport, call } = await createActionHarness();
  // 远端有 shell integration：动作面照 `ssh-tool` 的 exec 一样用 D 标记收尾，
  // stdout 因此只看屏幕，不需要（也不许）在动作层重拼标记区间。
  transport.emitData('\x1b]133;A\x07dev@buildbox:~$ ');
  assert.equal(session.getShellIntegrationState().supported, true);

  transport.afterWrite = (buffer, fakeTransport) => {
    if (buffer.toString('utf8') !== 'printf "alpha\\nbravo"\r') return;
    fakeTransport.emitData('printf "alpha\\nbravo"\r\n');
    fakeTransport.emitData('alpha\r\nbravo\r\n');
    fakeTransport.emitData(`${'LONG-OUTPUT-'.repeat(40)}\r\n`);
    fakeTransport.emitData('\x1b]133;D;0\x07\x1b]133;A\x07dev@buildbox:~$ ');
  };

  const result = await call('ssh.exec', {
    sessionId: session.id,
    command: 'printf "alpha\\nbravo"',
    timeoutMs: 1000,
    maxChars: 120,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const value = result.value;

  // PTY 是合并流：stderr 恒为空字符串，这一点靠 `stdout` 一份屏幕去兑现（MCP D6）。
  assert.equal(value.stderr, '');
  assert.equal(typeof value.stdout, 'string');
  assert.equal(value.exitCode, 0);
  assert.equal(value.exitCodeKnown, true);
  assert.equal(value.completion, 'shell-integration');

  // stdout 就是同一份有界屏幕的行：动作层自己再拼一份（标记区间、前缀、装饰）就会红。
  assert.equal(value.stdout, value.screen.lines.join('\n'));
  assert.ok(value.stdout.length <= 120, `stdout 必须有界（maxChars=120），实际 ${value.stdout.length}`);
  assert.equal(value.screen.maxChars, 120);
  assert.equal(value.screen.lineCount, value.screen.lines.length);
  assert.equal(value.screen.truncated, true);
  assert.equal(value.stdout.includes('\u001b'), false, '控制序列必须已被清掉');
  // 边界按“最新在下面”保留：提示符还在，超宽行只留尾部。
  assert.equal(value.stdout.trimEnd().endsWith('$'), true, JSON.stringify(value.screen.lines));

  await session.dispose();
});

test('exec: unknown exit code reports exitCodeKnown false and exitCode null', async () => {
  const { session, transport, call } = await createActionHarness();
  // 没有 shell integration 的远端、显式不要 sentinel：只能以提示符收尾，退出码就是未知。
  transport.afterWrite = (buffer, fakeTransport) => {
    if (buffer.toString('utf8') !== 'echo done\r') return;
    fakeTransport.emitData('echo done\r\ndone\r\nroot@buildbox:~# ');
  };

  const result = await call('ssh.exec', {
    sessionId: session.id,
    command: 'echo done',
    sentinel: false,
    timeoutMs: 1000,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const value = result.value;
  assert.equal(value.exitCode, null, '未知退出码必须是 null，不是 0');
  assert.equal(value.exitCodeKnown, false);
  assert.equal(value.completion, 'prompt');
  assert.equal(value.stderr, '');
  assert.ok(value.stdout.includes('done'), JSON.stringify(value.screen.lines));

  await session.dispose();
});

test('exec: a string sentinel is the custom POSIX token, not a boolean', async () => {
  const { session, transport, call } = await createActionHarness();
  // 参数表允许 `sentinel` 是布尔值或哨兵串（与 `ssh-tool` 的 exec 同一条词表）：
  // 串就是自定义 token，不是"又一个 true"。
  transport.afterWrite = (buffer, fakeTransport) => {
    const text = buffer.toString('utf8');
    if (!text.includes('printf')) return;
    fakeTransport.emitData(`${text}\r\n`);
    fakeTransport.emitData('sentinel-output\r\n');
    fakeTransport.emitData('__DSH_EXEC_u17tok_5__\r\ndev@buildbox:~$ ');
  };

  const result = await call('ssh.exec', {
    sessionId: session.id,
    command: 'false',
    sentinel: 'u17tok',
    timeoutMs: 1000,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.completion, 'sentinel');
  assert.equal(result.value.exitCode, 5, '自定义哨兵串后面的退出码必须读出来');
  assert.equal(result.value.exitCodeKnown, true);
  assert.ok(result.value.stdout.includes('sentinel-output'), JSON.stringify(result.value.screen.lines));
  // 包装行里必须真的回显这个 token（随机会被 sentinel 参数顶掉）。
  assert.ok(
    transport.writes[0].toString('utf8').includes('EXEC_u17tok_'),
    transport.writes[0].toString('utf8'),
  );

  await session.dispose();
});

test('exec: a second exec on the same session waits for the lease', async () => {  const { session, transport, call } = await createActionHarness();
  transport.emitData('\x1b]133;A\x07dev@buildbox:~$ ');
  transport.afterWrite = (buffer, fakeTransport) => {
    const text = buffer.toString('utf8');
    if (text === 'sleep 0.2\r') {
      setTimeout(() => {
        fakeTransport.emitData('sleep 0.2\r\n\x1b]133;D;0\x07\x1b]133;A\x07dev@buildbox:~$ ');
      }, 120);
      return;
    }
    if (text === 'echo two\r') {
      fakeTransport.emitData('echo two\r\necho-two\r\n\x1b]133;D;0\x07\x1b]133;A\x07dev@buildbox:~$ ');
    }
  };

  const first = call('ssh.exec', { sessionId: session.id, command: 'sleep 0.2', timeoutMs: 3000 });
  assert.equal(await waitUntil(() => transport.writes.length === 1), true);

  const second = call('ssh.exec', { sessionId: session.id, command: 'echo two', timeoutMs: 3000 });
  await delay(40);
  assert.equal(
    transport.writes.length,
    1,
    '第二次 exec 必须排在第一个的租约后面，不许插进正在跑的命令',
  );
  assert.equal(
    await Promise.race([second.then(() => 'settled'), delay(10).then(() => 'waiting')]),
    'waiting',
  );

  const [firstResult, secondResult] = await Promise.all([first, second]);
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  assert.equal(secondResult.ok, true, JSON.stringify(secondResult));
  assert.equal(firstResult.value.exitCode, 0);
  assert.equal(secondResult.value.exitCode, 0);
  assert.equal(transport.writes.length, 2);
  assert.match(transport.writes[1].toString('utf8'), /^echo two\r$/u);

  await session.dispose();
});
