import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { execOutputText, stripAnsi } from '../host/text.js';
import { createMainHost } from '../app/main.mjs';

/**
 * 本卡（item 47 / 换宿主）的 CLI 缺口：ssh-exec、open 的三个打开参数、read 游标。
 *
 * 全部经**真实命令行子进程**打到**真实独立主机**（`createMainHost`：真 HTTP/动作面/鉴权/
 * 发现文件，服务层是假会话与假终端），所以既证明 argv 拼装与 JSON 透传，又证明参数真的
 * 到达动作面与 service，不依赖真串口、真 SSH 或 DSH。
 *
 * 跑法：单跑本文件必须加 `--test-isolation=none`（与 npm script 一致）：
 *   node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs
 */

const CLI = path.join(import.meta.dirname, '..', 'scripts', 'serial-cli.mjs');
/** 单个 CLI 子进程的兜底超时：一个挂住的命令行不能把整套测试挂住。 */
const CLI_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// 环境与子进程
// ---------------------------------------------------------------------------

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-cli-mcp-gaps-'));
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  return {
    dir,
    home: path.join(dir, 'home'),
    prefs: path.join(dir, 'launcher.json'),
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** 把命令行可能扫到的位置全部指进测试目录，别碰本机真实的宿主与偏好。 */
function cliEnv(space) {
  return {
    ...process.env,
    SKYLIGHT_HOME: space.home,
    DSH_SERIAL_CLI_DISCOVERY_FILE: '',
    DSH_SERIAL_LAUNCHER_PREFS: space.prefs,
    DSH_SERIAL_CLI_URL: '',
    DSH_SERIAL_CLI_TOKEN: '',
    DSH_SERIAL_APP_PATH: '',
    DSH_SERIAL_CLI_LAUNCHER: '',
    TEMP: path.join(space.dir, 'tmp'),
    TMP: path.join(space.dir, 'tmp'),
    TMPDIR: path.join(space.dir, 'tmp'),
    LOCALAPPDATA: path.join(space.dir, 'localappdata'),
    XDG_STATE_HOME: path.join(space.dir, 'state'),
    XDG_RUNTIME_DIR: path.join(space.dir, 'xdg-runtime'),
    USERPROFILE: path.join(space.dir, 'userprofile'),
    APPDATA: path.join(space.dir, 'empty-appdata'),
  };
}

/** 输出必须走文件：受限环境里子进程的管道 stdio 会 EPERM。 */
function runCli(space, args) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const stdoutFile = path.join(space.dir, `${id}.stdout`);
    const stderrFile = path.join(space.dir, `${id}.stderr`);
    const stdout = fs.openSync(stdoutFile, 'w');
    const stderr = fs.openSync(stderrFile, 'w');
    const child = spawn(process.execPath, [CLI, ...args], {
      env: cliEnv(space),
      stdio: ['ignore', stdout, stderr],
      windowsHide: true,
    });
    const timer = setTimeout(() => child.kill(), CLI_TIMEOUT_MS);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      fs.closeSync(stdout);
      fs.closeSync(stderr);
      resolve({
        code,
        stdout: fs.readFileSync(stdoutFile, 'utf8').trim(),
        stderr: fs.readFileSync(stderrFile, 'utf8').trim(),
      });
    });
  });
}

/** 起一台真独立主机（真 HTTP/动作面/发现文件），服务用测试替身。 */
async function startHost(space, service) {
  const host = await createMainHost({
    directory: path.join(space.home, 'skylight'),
    dataDir: path.join(space.home, 'data'),
    logsDir: path.join(space.home, 'logs'),
    shellMode: 'never',
    services: () => ({ sessions: service, unavailable: [], dispose: async () => {} }),
    migrate: null,
    storageMigration: null,
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    listen: async ({ url }) => ({ url, close: async () => {} }),
    warn: () => {},
  });
  return host;
}

// ---------------------------------------------------------------------------
// 替身：串口会话（可变的读窗口）+ SSH 终端（两种完成模式）
// ---------------------------------------------------------------------------

function makeSerialSession(id, options, lines) {
  return {
    id,
    getInfo: () => ({ id, path: options.path, baudRate: options.baudRate, state: 'open' }),
    getState: () => 'open',
    getSnapshot: () => ({ lines: lines.map((line) => ({ ...line })) }),
    getStats: () => ({
      totalBytes: 0,
      totalLines: lines.length,
      currentBufferLines: lines.length,
      currentBufferBytes: 0,
      droppedLines: 0,
      archivedLines: 0,
    }),
    async write() { return { bytesWritten: 0 }; },
    async close() {},
  };
}

/**
 * exec 用的 SSH 终端替身：**按字节流建模**（真实 PTY 打进来的是字节，不是行数组）。
 * 主机 `ssh.exec` 的两种完成模式：
 *  - shellIntegration=false：POSIX sentinel（execCommand 在命令尾部追加 printf … "$?"）；
 *  - shellIntegration=true：OSC 133 完成帧（command-finished），不打印 sentinel 行。
 *
 * `behaviour(wire)` 返回 `{ output, exitCode, silent, disconnect, promptOnly, prelude }`。
 */
function createExecTerminal({ id, shellIntegration = false, rows = 24 }) {
  const listeners = new Set();
  const emit = (frame) => {
    for (const listener of [...listeners]) listener(frame);
  };
  let lines = [];
  const double = {
    id,
    shellIntegration,
    writes: [],
    behaviour: () => ({ output: '', exitCode: 0 }),
    getInfo: () => ({ id: double.id, state: 'connected', transport: 'ssh', terminal: true }),
    getState: () => 'connected',
    getShellIntegrationState: () => (shellIntegration
      ? { supported: true, phase: 'prompt', commandFinished: 0, lastEvent: null }
      : null),
    getScreenSnapshot: async () => {
      const visible = lines.slice(-rows);
      return { lines: visible, totalLines: lines.length };
    },
    subscribeOutput(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async write(data) {
      const wire = String(data).replace(/\r$/, '');
      double.writes.push(wire);
      const outcome = double.behaviour(wire) ?? {};
      if (outcome.disconnect === true) {
        emit({ type: 'state', state: 'disconnected', message: 'link down' });
        return { bytesWritten: wire.length };
      }
      if (outcome.silent === true) return { bytesWritten: wire.length };
      const prelude = Array.isArray(outcome.prelude) ? outcome.prelude : [];
      const outputLines = String(outcome.output ?? '').replace(/\n$/, '').split('\n');
      if (shellIntegration) {
        lines = [...prelude, ...outputLines];
        emit({ type: 'shell-integration', marker: 'command-start' });
        if (outcome.promptOnly === true) {
          // 只看到新提示符、没看到 D 标记：退出码未知，但仍是 shell-integration 完成。
          emit({ type: 'shell-integration', marker: 'prompt-start' });
        } else {
          emit({ type: 'shell-integration', marker: 'command-finished', exitCode: outcome.exitCode ?? 0 });
        }
        return { bytesWritten: wire.length };
      }
      const token = /"__DSH""_EXEC_([0-9a-z]+)_"/.exec(wire)?.[1] ?? 'x';
      lines = [...prelude, ...outputLines, `__DSH_EXEC_${token}_${outcome.exitCode ?? 0}__`];
      emit({ type: 'output', data: '' });
      return { bytesWritten: wire.length };
    },
  };
  return double;
}

function createFakeService() {
  const serialSessions = new Map();
  const openCalls = [];
  let nextOpen = 0;
  const seededLines = [];
  const terminals = {
    'ssh-exec-1': createExecTerminal({ id: 'ssh-exec-1' }),
    'ssh-exec-si': createExecTerminal({ id: 'ssh-exec-si', shellIntegration: true }),
  };
  const defaultSession = makeSerialSession('serial-log-1', { path: 'COM18', baudRate: 115200 }, seededLines);
  serialSessions.set('serial-log-1', { id: 'serial-log-1', session: defaultSession, state: 'open' });
  const service = {
    listSessions: () => [...serialSessions.values()].map((record) => ({
      id: record.id,
      sessionType: 'serial',
      name: record.id,
      project: 'uncategorized',
      agent: null,
      openedBy: 'agent',
      openedAt: 1,
      state: record.state,
      presence: 'online',
      active: false,
      unread: false,
      path: record.session.getInfo().path,
      baudRate: record.session.getInfo().baudRate,
    })),
    getSession: (id) => serialSessions.get(id)?.session ?? null,
    async open(options) {
      openCalls.push(options);
      const id = `serial-log-${++nextOpen}`;
      const session = makeSerialSession(id, options, []);
      serialSessions.set(id, { id, session, state: 'open' });
      return session;
    },
    async close(id) {
      const record = serialSessions.get(id);
      if (record === undefined) return false;
      await record.session.close();
      serialSessions.delete(id);
      return true;
    },
    async write() {
      return { bytesWritten: 0 };
    },
    async writeTerminalInput() {
      return { bytesWritten: 0 };
    },
    getSshTerminalSession: (id) => terminals[id] ?? null,
    dispose: async () => {},
    openCalls,
    seededLines,
    terminals,
  };
  return service;
}

function seed(service, texts) {
  service.seededLines.length = 0;
  for (const text of texts) service.seededLines.push({ text });
}

function append(service, ...texts) {
  for (const text of texts) service.seededLines.push({ text });
}

/** 一个用例 = 一个临时目录 + 一台真主机（假服务），末尾两样都收掉。 */
async function withHost(service, run) {
  const space = workspace();
  const host = await startHost(space, service);
  try {
    await run({ space, service, host });
  } finally {
    await host.dispose();
    space.dispose();
  }
}

// ---------------------------------------------------------------------------
// 1. ssh-exec：argv、JSON 字段、完成模式与错误
// ---------------------------------------------------------------------------

test('ssh-exec: 成功时 CLI 退出码 0，JSON 是主机 ssh.exec 的 stdout/stderr/exitCode', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const terminal = service.terminals['ssh-exec-1'];
    terminal.behaviour = () => ({ output: 'Linux probe 6.1\n', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.action, 'ssh-exec');
    assert.equal(body.sessionId, 'ssh-exec-1');
    assert.equal(body.stderr, '');
    assert.equal(body.exitCode, 0);
    assert.equal(body.exitCodeKnown, true);
    assert.equal(body.completion, 'sentinel');
    assert.ok(body.stdout.includes('Linux probe 6.1'), JSON.stringify(body.stdout));
    assert.equal(body.stdoutComplete, true);
    // argv 就是适配层 execSsh 拼的那一条，并且被包进了本次执行的 sentinel 区间。
    assert.equal(terminal.writes.length, 1);
    const wire = terminal.writes[0];
    assert.ok(wire.startsWith('uname -a; printf '), wire);
    assert.ok(wire.includes('"__DSH""_EXEC_'), wire);
  });
});

test('ssh-exec: shell-integration 完成模式按完成帧收尾，退出码原样带回', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const terminal = service.terminals['ssh-exec-si'];
    terminal.behaviour = () => ({ output: 'Linux buildbox 6.1.0\nuid=0(root) gid=0(root)\n', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-si', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.completion, 'shell-integration');
    assert.equal(body.exitCode, 0);
    assert.equal(body.exitCodeKnown, true);
    assert.equal(body.stdoutComplete, true);
    assert.ok(body.stdout.includes('Linux buildbox 6.1.0'));
    assert.ok(body.stdout.includes('uid=0(root) gid=0(root)'));

    // 同一条路上非零退出也要原样带回。
    terminal.behaviour = () => ({ output: 'bash: nope: command not found\n', exitCode: 127 });
    const failed = JSON.parse((await runCli(space, [
      'ssh-exec', '--session', 'ssh-exec-si', '--command', 'nope',
    ])).stdout);
    assert.equal(failed.ok, true);
    assert.equal(failed.exitCode, 127);
    assert.ok(failed.stdout.includes('bash: nope: command not found'));
  });
});

test('ssh-exec: 只拿到提示符没有完成标记时 exitCodeKnown:false 且 stdoutComplete:false', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const terminal = service.terminals['ssh-exec-si'];
    terminal.behaviour = () => ({ promptOnly: true, output: 'partial output\n' });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-si', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.exitCode, null);
    assert.equal(body.exitCodeKnown, false);
    assert.equal(body.stdoutComplete, false);
  });
});

test('ssh-exec: 输出不以换行结尾时两种完成模式都拿到输出', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    for (const [sessionId, terminal] of Object.entries(service.terminals)) {
      terminal.behaviour = () => ({ output: 'no-newline', exitCode: 0 });

      const result = await runCli(space, [
        'ssh-exec', '--session', sessionId, '--command', "printf 'no-newline'",
      ]);

      assert.equal(result.code, 0, sessionId);
      const body = JSON.parse(result.stdout);
      assert.ok(body.stdout.includes('no-newline'), `${sessionId} 的 stdout 不许整段丢`);
      assert.equal(body.stdoutComplete, true, sessionId);
      assert.equal(body.exitCode, 0, sessionId);
    }
  });
});

test('ssh-exec: 读一个没有尾换行的文件同样完整交付', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    for (const [sessionId, terminal] of Object.entries(service.terminals)) {
      terminal.behaviour = () => ({ output: 'file-content', exitCode: 0 });

      const result = await runCli(space, [
        'ssh-exec', '--session', sessionId, '--command', 'cat no-newline.txt',
      ]);

      assert.equal(result.code, 0, sessionId);
      const body = JSON.parse(result.stdout);
      assert.ok(body.stdout.includes('file-content'), `${sessionId} 的 stdout 不许整段丢`);
      assert.equal(body.stdoutComplete, true, sessionId);
    }
  });
});

test('execOutputText: 只取两端标记之间的行；标记不全一律留空（C-3）', () => {
  const markers = { begin: '__DSH_SSH_BEGIN_t1__', end: '__DSH_SSH_END_t1__' };
  const screen = {
    lines: [
      'old output from the previous command',
      'dev@buildbox:~$ printf ... "__DSH""_SSH_BEGIN_t1__"; uname -a; ...',
      '__DSH_SSH_BEGIN_t1__',
      'Linux buildbox 6.1.0',
      'uid=0(root) gid=0(root)',
      '__DSH_SSH_END_t1__',
      'dev@buildbox:~$ ',
    ],
  };
  assert.deepEqual(execOutputText(screen, markers), {
    text: 'Linux buildbox 6.1.0\nuid=0(root) gid=0(root)',
    complete: true,
  });

  // 输出不以换行结尾（C-1）：结束标记带前导换行，所以它落在自己那一行，输出完整交付。
  assert.deepEqual(
    execOutputText({ lines: ['__DSH_SSH_BEGIN_t1__', 'no-newline', '__DSH_SSH_END_t1__'] }, markers),
    { text: 'no-newline', complete: true },
  );
  // 输出以换行结尾：前导换行会多出一个空行，被去掉，两种形态交付的文本一致。
  assert.deepEqual(
    execOutputText({ lines: ['__DSH_SSH_BEGIN_t1__', 'no-newline', '', '__DSH_SSH_END_t1__'] }, markers),
    { text: 'no-newline', complete: true },
  );

  // 只有结束标记（开始标记从未打印 / 被滚出屏）：不交 END 之前的任何一行（C-3 裁定）。
  assert.deepEqual(
    execOutputText({ lines: ['stale prompt', 'stale output', '__DSH_SSH_END_t1__', 'dev@buildbox:~$ '] }, markers),
    { text: '', complete: false },
  );

  // 一个标记都没有：宁可空，也不把残渣当输出。
  assert.deepEqual(execOutputText({ lines: ['stale prompt', 'stale output'] }, markers), {
    text: '',
    complete: false,
  });
  assert.deepEqual(execOutputText(null, markers), { text: '', complete: false });

  // 输出自己含 `_EXEC_` / `__DSH` / `%s%d__` 也照原样交付（P1-1：按标记裁，不按碎片猜）。
  assert.deepEqual(
    execOutputText({
      lines: [
        'dev@buildbox:~$ grep -n _EXEC_ host/terminal-wait.js',
        '__DSH_SSH_BEGIN_t1__',
        'grep -n _EXEC_ host/terminal-wait.js',
        '213:  const marker = "__DSH""_EXEC_"; printf %s%d__',
        '__DSH_SSH_END_t1__',
        'dev@buildbox:~$ ',
      ],
    }, markers),
    {
      text: 'grep -n _EXEC_ host/terminal-wait.js\n213:  const marker = "__DSH""_EXEC_"; printf %s%d__',
      complete: true,
    },
  );
});

test('ssh-exec: 非零退出不是错误——ok:true + exitCode 原样带回', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    service.terminals['ssh-exec-1'].behaviour = (wire) => (wire.startsWith('false;')
      ? { output: 'bash: false: not found\n', exitCode: 127 }
      : { output: '', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'false']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.exitCode, 127);
    assert.ok(body.stdout.includes('bash: false: not found'));
  });
});

test('ssh-exec: 超时是 ssh/exec-timeout，命令行退出码 1，不是挂住', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    service.terminals['ssh-exec-1'].behaviour = () => ({ silent: true });

    const started = Date.now();
    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'sleep 100', '--timeout', '80']);

    assert.equal(result.code, 1);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'ssh/exec-timeout');
    assert.ok(Date.now() - started < 5000);
  });
});

test('ssh-exec: 连接已断是 ssh/disconnected', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    service.terminals['ssh-exec-1'].behaviour = () => ({ disconnect: true });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uptime']);

    assert.equal(result.code, 1);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'ssh/disconnected');
  });
});

test('ssh-exec: 会话不存在、空命令、多行命令、非法 timeout 都是稳定的领域错误', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const missing = await runCli(space, ['ssh-exec', '--session', 'ssh-404', '--command', 'uptime']);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.stdout).error.code, 'session/not-found');

    const empty = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1']);
    assert.equal(empty.code, 1);
    assert.equal(JSON.parse(empty.stdout).error.code, 'session/validation-failed');

    // 与 ssh_tool 的 exec 同口径：单行命令。
    const multiline = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uname -a\nuptime']);
    assert.equal(multiline.code, 1);
    assert.equal(JSON.parse(multiline.stdout).error.code, 'session/validation-failed');

    for (const timeout of ['0', '-5', 'abc', '700000']) {
      const invalid = await runCli(space, [
        'ssh-exec', '--session', 'ssh-exec-1', '--command', 'uptime', '--timeout', timeout,
      ]);
      assert.equal(invalid.code, 1, `--timeout ${timeout} 应当被拒`);
      assert.equal(JSON.parse(invalid.stdout).error.code, 'session/validation-failed', `--timeout ${timeout}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. open：dataBits / stopBits / parity 真的到 service，默认 8-N-1 不变
// ---------------------------------------------------------------------------

test('open: --data-bits/--stop-bits/--parity 逐字段到达主机动作面与 service.open', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const result = await runCli(space, [
      'open', '--port', 'COM7', '--baud', '9600', '--project-key', 'project-a',
      '--data-bits', '7', '--stop-bits', '2', '--parity', 'even',
    ]);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.action, 'open');
    assert.equal(body.session.path, 'COM7');
    const call = service.openCalls[0];
    assert.equal(call.path, 'COM7');
    assert.equal(call.baudRate, 9600);
    // 数字就是数字：适配层按字符串传 argv，转换发生在 CLI。
    assert.equal(call.dataBits, 7);
    assert.equal(call.stopBits, 2);
    assert.equal(call.parity, 'even');
    assert.equal(call.channel, 'cli');
    assert.equal(call.projectKey, 'project-a');
  });
});

test('open: 不给三个参数时仍是「没指定」，8-N-1 的既有默认行为不变', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const result = await runCli(space, ['open', '--port', 'COM7', '--baud', '115200', '--project-key', 'project-a']);

    assert.equal(result.code, 0);
    const call = service.openCalls[0];
    assert.equal(call.dataBits, undefined);
    assert.equal(call.stopBits, undefined);
    assert.equal(call.parity, undefined);
  });
});

test('open: 非数字/越界的打开参数由 Host 侧拒收，不静默回落到 8-N-1（P1-4）', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    const bad = await runCli(space, ['open', '--port', 'COM7', '--data-bits', 'abc']);
    assert.equal(bad.code, 1);
    assert.equal(JSON.parse(bad.stdout).error.code, 'session/validation-failed');
    assert.equal(service.openCalls.length, 0);

    const outOfRange = await runCli(space, ['open', '--port', 'COM7', '--data-bits', '9']);
    assert.equal(outOfRange.code, 1);
    assert.equal(JSON.parse(outOfRange.stdout).error.code, 'session/validation-failed');
  });
});

// ---------------------------------------------------------------------------
// 3. read：稳定游标
// ---------------------------------------------------------------------------

test('read: 不带游标与现状一致（尾部窗口），并多给 cursor/nextCursor', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    seed(service, ['L0', 'L1', 'L2', 'L3', 'L4']);

    const result = await runCli(space, ['read', '--session', 'serial-log-1', '--limit', '2']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.deepEqual(body.lines.map((line) => line.text), ['L3', 'L4']);
    assert.equal(body.totalLines, 5);
    assert.equal(body.cursor, 3);
    assert.equal(body.nextCursor, 5);
    assert.equal('dropped' in body, false);
  });
});

test('read: 带游标从上次位置续读，游标被窗口挤掉时给出 dropped', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    seed(service, ['L0', 'L1', 'L2', 'L3', 'L4']);
    const first = JSON.parse((await runCli(space, ['read', '--session', 'serial-log-1', '--limit', '2'])).stdout);
    assert.equal(first.nextCursor, 5);

    // 续读：游标之后没有新行 → 空窗口，游标不倒退。
    const idle = JSON.parse((await runCli(space, [
      'read', '--session', 'serial-log-1', '--limit', '2', '--cursor', String(first.nextCursor),
    ])).stdout);
    assert.deepEqual(idle.lines, []);
    assert.equal(idle.cursor, 5);
    assert.equal(idle.nextCursor, 5);

    // 新来两行：从 nextCursor 继续，正好拿到这两行。
    append(service, 'L5', 'L6');
    const next = JSON.parse((await runCli(space, [
      'read', '--session', 'serial-log-1', '--limit', '2', '--cursor', String(first.nextCursor),
    ])).stdout);
    assert.deepEqual(next.lines.map((line) => line.text), ['L5', 'L6']);
    assert.equal(next.cursor, 5);
    assert.equal(next.nextCursor, 7);
    assert.equal(next.totalLines, 7);

    // 再涨到 8 行：窗口起点 6，光标 5 已经出窗 → 丢掉 1 行，从窗口起点继续。
    append(service, 'L7');
    const evicted = JSON.parse((await runCli(space, [
      'read', '--session', 'serial-log-1', '--limit', '2', '--cursor', '5',
    ])).stdout);
    assert.deepEqual(evicted.lines.map((line) => line.text), ['L6', 'L7']);
    assert.equal(evicted.cursor, 6);
    assert.equal(evicted.dropped, 1);
  });
});

test('read: 游标越界（会话重开/清空）按最新窗口重新定基，与适配层同义', async () => {
  const service = createFakeService();
  await withHost(service, async ({ space }) => {
    seed(service, ['L0', 'L1', 'L2', 'L3', 'L4']);
    const rebased = JSON.parse((await runCli(space, [
      'read', '--session', 'serial-log-1', '--limit', '2', '--cursor', '99',
    ])).stdout);
    assert.deepEqual(rebased.lines.map((line) => line.text), ['L3', 'L4']);
    assert.equal(rebased.cursor, 3);
    assert.equal(rebased.nextCursor, 5);
    assert.equal('dropped' in rebased, false);

    // 缓冲真的空了也一样：从头给，不报错。
    seed(service, []);
    const empty = JSON.parse((await runCli(space, [
      'read', '--session', 'serial-log-1', '--limit', '2', '--cursor', '99',
    ])).stdout);
    assert.deepEqual(empty.lines, []);
    assert.equal(empty.cursor, 0);
    assert.equal(empty.nextCursor, 0);
    assert.equal(empty.totalLines, 0);
  });
});

test('stripAnsi removes terminal colour codes from CLI output', () => {
  assert.equal(stripAnsi('\u001b[0;32mI (1029) RX_ALIVE n=1029\u001b[0m'), 'I (1029) RX_ALIVE n=1029');
  assert.equal(stripAnsi('plain text'), 'plain text');
});
