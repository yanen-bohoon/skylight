import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createSerialCliBridge, execOutputText } from '../host/serial-cli-bridge.js';
import { requireScope } from '../host/project-scope.js';

/**
 * 本卡（item 47）的三处 CLI / bridge 缺口：ssh-exec、open 的三个打开参数、read 游标。
 *
 * 全部经**真实命令行子进程**打到一个**假 bridge**（桥在本测试进程里，会话是替身），
 * 所以既证明 argv 拼装与 JSON 透传，又证明参数真的到达桥与 service——不依赖真桌面端。
 *
 * 跑法：单跑本文件必须加 `--test-isolation=none`（与 npm script 一致）：
 *   node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs
 * 不加时测试运行器自己要开管道起子进程，在受限环境里会以 EPERM spawn 失败——那是运行器
 * 的限制，不是用例的问题。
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
    discovery: path.join(dir, 'discovery.json'),
    prefs: path.join(dir, 'launcher.json'),
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

/** 把命令行可能扫到的位置全部指进测试目录，别碰本机真实的宿主与偏好。 */
function cliEnv(space) {
  return {
    ...process.env,
    DSH_SERIAL_CLI_DISCOVERY_FILE: space.discovery,
    DSH_SERIAL_LAUNCHER_PREFS: space.prefs,
    DSH_SERIAL_CLI_URL: '',
    DSH_SERIAL_CLI_TOKEN: '',
    DSH_SERIAL_APP_PATH: '',
    DSH_SERIAL_CLI_LAUNCHER: '',
    TEMP: path.join(space.dir, 'tmp'),
    TMP: path.join(space.dir, 'tmp'),
    LOCALAPPDATA: path.join(space.dir, 'localappdata'),
    USERPROFILE: path.join(space.dir, 'userprofile'),
    APPDATA: path.join(space.dir, 'empty-appdata'),
    XDG_RUNTIME_DIR: path.join(space.dir, 'xdg-runtime'),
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

// ---------------------------------------------------------------------------
// 替身：串口会话（可变的读窗口）+ SSH 终端（两种完成模式）
// ---------------------------------------------------------------------------

/**
 * exec 用的 SSH 终端替身：**按字节流建模**（真实 PTY 打进来的是字节，不是行数组），
 * `getScreenSnapshot` 才把缓冲切成行、只留最后一屏。这样「输出不以换行结尾」这类形态才
 * 表达得出来——按行建模时它根本写不出来（复评 C-1 就是这样漏掉的）。
 *
 * `shellIntegration` 决定 exec 通道走哪条完成路径：
 *  - false：POSIX sentinel（execCommand 自己在命令尾部追加 `printf … "$?"`）；
 *  - true：OSC 133 完成标记（`command-finished` 帧），**不打印 sentinel 行**——这正是
 *    评审 P0-2 里把旧锚点打穿的那种模式。
 *
 * `behaviour(wire, token)` 由各用例决定：
 *  - `{ output, exitCode }`：正常完成（BEGIN → 输出字节 → 前导换行 + END）；
 *  - `silent: true`：打完开始标记就停（超时用）；
 *  - `disconnect: true`：发一个断线帧；
 *  - `noMarkers: true`：一个标记都不打（证明桥不会把屏幕残渣当输出）。
 */
function createExecTerminal({ id, shellIntegration = false, rows = 24 }) {
  const listeners = new Set();
  const emit = (frame) => {
    for (const listener of [...listeners]) listener(frame);
  };
  const double = {
    id,
    shellIntegration,
    writes: [],
    /** 屏幕字节缓冲：远端 shell 打进来的原始字节。 */
    buffer: '',
    /** 屏幕上已有的「上一条命令的残留」，第一次写入前铺进去。 */
    prelude: [],
    behaviour: () => ({ output: '', exitCode: 0 }),
    getInfo: () => ({ id: double.id, state: 'connected', transport: 'ssh', terminal: true }),
    getState: () => 'connected',
    getShellIntegrationState: () => (shellIntegration
      ? { supported: true, phase: 'prompt', commandFinished: 0, lastEvent: null }
      : null),
    /** 当前可见的一屏：按 \n 切行、丢掉游标所在的那个末尾空行、只留最后 rows 行。 */
    screen() {
      const lines = double.buffer.split('\n');
      if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
      return lines.slice(-rows);
    },
    getScreenSnapshot: async () => {
      const lines = double.screen();
      return { lines, totalLines: lines.length };
    },
    subscribeOutput(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async write(data) {
      const wire = String(data).replace(/\r$/, '');
      double.writes.push(wire);
      if (double.buffer === '' && double.prelude.length > 0) double.buffer += `${double.prelude.join('\n')}\n`;
      // 回显：真实 PTY 把提示符和输入一起打在屏上。
      double.buffer += `dev@buildbox:~$ ${wire}\n`;
      // 标记字面量在线上是拆开引号写的，回显里拼不出连续标记。
      const token = /"__DSH""_SSH_BEGIN_([0-9a-z]+)__"/.exec(wire)?.[1] ?? 'x';
      const begin = `__DSH_SSH_BEGIN_${token}__`;
      const end = `__DSH_SSH_END_${token}__`;
      const outcome = double.behaviour(wire, token) ?? {};
      if (outcome.disconnect === true) {
        emit({ type: 'state', state: 'disconnected', message: 'link down' });
        return { bytesWritten: wire.length };
      }
      if (outcome.noMarkers !== true) double.buffer += `${begin}\n`;
      // 原样字节：可以不以换行结尾。
      double.buffer += outcome.output ?? '';
      if (outcome.silent === true) return { bytesWritten: wire.length };
      // 结束标记的前导换行必须跟着**线上真实的 printf** 走：替身如果自己硬编一份，
      // C-1 的修复和变异就都测不到了。`printf '\n%s\n'` → 先换行；`printf '%s\n'` → 不换行。
      if (outcome.noMarkers !== true) {
        const endHasLeadingNewline = /printf '(\\n)?%s\\n' "__DSH""_SSH_END_/.exec(wire)?.[1] === '\\n';
        double.buffer += `${endHasLeadingNewline ? '\n' : ''}${end}\n`;
      }
      if (shellIntegration) {
        emit({ type: 'shell-integration', marker: 'command-start' });
        emit({ type: 'shell-integration', marker: 'command-finished', exitCode: outcome.exitCode ?? 0 });
        return { bytesWritten: wire.length };
      }
      // POSIX 完成标记：execCommand 追加的 `printf … "$?"` 在真 shell 上会打出这一行。
      const sentinel = /"__DSH""_EXEC_([0-9a-z]+)_"/.exec(wire)?.[1] ?? 'x';
      double.buffer += `\n__DSH_EXEC_${sentinel}_${outcome.exitCode ?? 0}__\n`;
      emit({ type: 'output', data: '' });
      return { bytesWritten: wire.length };
    },
  };
  return double;
}

function createFakeService() {
  const serialLog = [];
  const openCalls = [];
  const terminals = {
    'ssh-exec-1': createExecTerminal({ id: 'ssh-exec-1' }),
    'ssh-exec-si': createExecTerminal({ id: 'ssh-exec-si', shellIntegration: true }),
  };
  return {
    listSessions: () => [],
    // main 的 SerialLogService/SessionRegistry 对 undefined scope 直接抛 TypeError；替身照做，
    // 让「取会话漏传作用域」在测试里就是红的（评审 P0-1 的合并前置）。
    getSession: (id, { scope } = {}) => {
      requireScope(scope);
      return id === 'serial-log-1' ? { getSnapshot: () => ({ lines: serialLog.slice() }) } : null;
    },
    async open(options) {
      openCalls.push(options);
      return {
        getInfo: () => ({ id: 'serial-log-9', path: options.path, baudRate: options.baudRate, state: 'connected' }),
        getSnapshot: () => ({ lines: [] }),
      };
    },
    getSshTerminalSession: (id, { scope } = {}) => {
      requireScope(scope);
      return terminals[id] ?? null;
    },
    onLine: () => () => {},
    openCalls,
    serialLog,
    terminals,
  };
}

/** 桥在本进程，命令行在子进程：接头文件指向本进程，/health 自然判活。 */
async function boot(space) {
  const service = createFakeService();
  const bridge = createSerialCliBridge({
    service,
    discoveryFile: path.join(space.dir, 'bridge-discovery.json'),
  });
  const endpoint = await bridge.ready;
  fs.writeFileSync(space.discovery, JSON.stringify({ url: endpoint.url, token: endpoint.token, pid: process.pid }));
  return { service, bridge, endpoint };
}

function seed(service, texts) {
  service.serialLog.length = 0;
  for (const text of texts) service.serialLog.push({ text });
}

function append(service, ...texts) {
  for (const text of texts) service.serialLog.push({ text });
}

/** 一个用例 = 一个临时目录 + 一个假 bridge，末尾两样都收掉。 */
async function withBridge(run) {
  const space = workspace();
  const { service, bridge } = await boot(space);
  try {
    await run({ space, service });
  } finally {
    await bridge.dispose();
    space.dispose();
  }
}

// ---------------------------------------------------------------------------
// 1. ssh-exec：argv、JSON 字段、四种结果形态、两种完成模式
// ---------------------------------------------------------------------------

test('ssh-exec: 成功时 CLI 退出码 0，JSON 是 MCP 适配层要的 stdout/stderr/exitCode', async () => {
  await withBridge(async ({ space, service }) => {
    const terminal = service.terminals['ssh-exec-1'];
    terminal.behaviour = () => ({ output: 'Linux probe 6.1\n', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.action, 'ssh-exec');
    // 字段名与形状是契约：MCP 适配层的 execSsh 直接读这三个。
    assert.equal(body.stdout, 'Linux probe 6.1');
    assert.equal(body.stderr, '');
    assert.equal(body.exitCode, 0);
    assert.equal(body.stdoutComplete, true);
    assert.equal(body.sessionId, 'ssh-exec-1');
    // argv 就是适配层 execSsh 拼的那一条，并且被包进了本次执行的标记区间。
    assert.equal(terminal.writes.length, 1);
    const wire = terminal.writes[0];
    assert.ok(wire.startsWith("printf '%s\\n' \"__DSH\"\"_SSH_BEGIN_"), wire);
    assert.ok(wire.includes('; uname -a; '), wire);
    // execCommand 会在这条 wrapper 后面再追加它自己的 sentinel，所以判「包含」不判「结尾」。
    assert.ok(wire.includes('; (exit $__dsh_rc)'), wire);
  });
});

test('ssh-exec: shell-integration 完成模式只交本次输出，不带残留/回显/旧提示符（P0-2）', async () => {
  await withBridge(async ({ space, service }) => {
    const terminal = service.terminals['ssh-exec-si'];
    // 屏幕上已经有一条上一条命令的残留和旧提示符；旧锚点会把它们当成本次 stdout。
    terminal.prelude = ['old output from the previous command', 'dev@buildbox:~$ ls -la'];
    terminal.behaviour = () => ({ output: 'Linux buildbox 6.1.0\nuid=0(root) gid=0(root)\n', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-si', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.completion, 'shell-integration');
    assert.equal(body.stdout, 'Linux buildbox 6.1.0\nuid=0(root) gid=0(root)');
    assert.equal(body.stdoutComplete, true);
    assert.equal(body.exitCode, 0);
    // 回显行确实进过屏幕（夹具不是空想），只是没被当输出。
    assert.ok(terminal.screen().some((line) => line.includes('dev@buildbox:~$ printf')));

    // 同一条路上非零退出也要原样带回。
    terminal.behaviour = () => ({ output: 'bash: nope: command not found\n', exitCode: 127 });
    const failed = JSON.parse((await runCli(space, [
      'ssh-exec', '--session', 'ssh-exec-si', '--command', 'nope',
    ])).stdout);
    assert.equal(failed.ok, true);
    assert.equal(failed.exitCode, 127);
    assert.equal(failed.stdout, 'bash: nope: command not found');
  });
});

test('ssh-exec: 标记没打出来时 stdout 留空并标 stdoutComplete:false，绝不交屏幕残渣', async () => {
  await withBridge(async ({ space, service }) => {
    const terminal = service.terminals['ssh-exec-1'];
    terminal.prelude = ['stale prompt line', 'stale output from the previous command'];
    terminal.behaviour = () => ({ noMarkers: true, output: 'this output cannot be located\n', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uname -a']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.stdout, '');
    assert.equal(body.stdoutComplete, false);
  });
});

test('ssh-exec: 输出不以换行结尾（printf no-newline）时两种完成模式都拿到输出（C-1）', async () => {
  await withBridge(async ({ space, service }) => {
    for (const [sessionId, terminal] of Object.entries(service.terminals)) {
      // 关键点：output 是原始字节，**没有尾换行**——按行建模的替身根本表达不出这种形态。
      terminal.behaviour = () => ({ output: 'no-newline', exitCode: 0 });

      const result = await runCli(space, [
        'ssh-exec', '--session', sessionId, '--command', "printf 'no-newline'",
      ]);

      assert.equal(result.code, 0, sessionId);
      const body = JSON.parse(result.stdout);
      assert.equal(body.stdout, 'no-newline', `${sessionId} 的 stdout 不许整段丢`);
      assert.equal(body.stdoutComplete, true, sessionId);
      assert.equal(body.exitCode, 0, sessionId);
    }
  });
});

test('ssh-exec: 读一个没有尾换行的文件同样完整交付，且不带屏幕残留（C-1）', async () => {
  await withBridge(async ({ space, service }) => {
    for (const [sessionId, terminal] of Object.entries(service.terminals)) {
      terminal.prelude = ['stale output from the previous command'];
      terminal.behaviour = () => ({ output: 'file-content', exitCode: 0 });

      const result = await runCli(space, [
        'ssh-exec', '--session', sessionId, '--command', 'cat no-newline.txt',
      ]);

      assert.equal(result.code, 0, sessionId);
      const body = JSON.parse(result.stdout);
      assert.equal(body.stdout, 'file-content', `${sessionId} 的 stdout 不许整段丢`);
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

test('ssh-exec: 非零退出不是错误——ok:true + exitCode 原样带回（与 ssh_tool exec 同一口径）', async () => {
  await withBridge(async ({ space, service }) => {
    service.terminals['ssh-exec-1'].behaviour = (wire) => (wire.includes('; false;')
      ? { output: 'bash: false: not found\n', exitCode: 127 }
      : { output: '', exitCode: 0 });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'false']);

    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.exitCode, 127);
    assert.equal(body.stdout, 'bash: false: not found');
  });
});

test('ssh-exec: 超时是 ssh/exec-timeout，命令行退出码 1，不是挂住', async () => {
  await withBridge(async ({ space, service }) => {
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
  await withBridge(async ({ space, service }) => {
    service.terminals['ssh-exec-1'].behaviour = () => ({ disconnect: true });

    const result = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uptime']);

    assert.equal(result.code, 1);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'ssh/disconnected');
  });
});

test('ssh-exec: 会话不存在、空命令、多行命令、非法 timeout 都是稳定的领域错误', async () => {
  await withBridge(async ({ space }) => {
    const missing = await runCli(space, ['ssh-exec', '--session', 'ssh-404', '--command', 'uptime']);
    assert.equal(missing.code, 1);
    assert.equal(JSON.parse(missing.stdout).error.code, 'session/not-found');

    const empty = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1']);
    assert.equal(empty.code, 1);
    assert.equal(JSON.parse(empty.stdout).error.code, 'cli/validation-failed');

    // 与 ssh_tool 的 exec 同口径：单行命令。
    const multiline = await runCli(space, ['ssh-exec', '--session', 'ssh-exec-1', '--command', 'uname -a\nuptime']);
    assert.equal(multiline.code, 1);
    assert.equal(JSON.parse(multiline.stdout).error.code, 'cli/validation-failed');

    for (const timeout of ['0', '-5', 'abc', '700000']) {
      const invalid = await runCli(space, [
        'ssh-exec', '--session', 'ssh-exec-1', '--command', 'uptime', '--timeout', timeout,
      ]);
      assert.equal(invalid.code, 1, `--timeout ${timeout} 应当被拒`);
      assert.equal(JSON.parse(invalid.stdout).error.code, 'cli/validation-failed', `--timeout ${timeout}`);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. open：dataBits / stopBits / parity 真的到 service，默认 8-N-1 不变
// ---------------------------------------------------------------------------

test('open: --data-bits/--stop-bits/--parity 逐字段到达 bridge 与 service.open', async () => {
  await withBridge(async ({ space, service }) => {
    const result = await runCli(space, [
      'open', '--port', 'COM7', '--baud', '9600',
      '--data-bits', '7', '--stop-bits', '2', '--parity', 'even',
    ]);

    assert.equal(result.code, 0);
    assert.equal(JSON.parse(result.stdout).ok, true);
    const call = service.openCalls[0];
    assert.equal(call.path, 'COM7');
    assert.equal(call.baudRate, 9600);
    // 数字就是数字：适配层按字符串传 argv，转换发生在 CLI。
    assert.equal(call.dataBits, 7);
    assert.equal(call.stopBits, 2);
    assert.equal(call.parity, 'even');
    assert.equal(call.channel, 'cli');
  });
});

test('open: 不给三个参数时仍是「没指定」，8-N-1 的既有默认行为不变', async () => {
  await withBridge(async ({ space, service }) => {
    const result = await runCli(space, ['open', '--port', 'COM7', '--baud', '115200']);

    assert.equal(result.code, 0);
    const call = service.openCalls[0];
    assert.equal(call.dataBits, undefined);
    assert.equal(call.stopBits, undefined);
    assert.equal(call.parity, undefined);
  });
});

test('open: 非数字/越界的打开参数由 Host 侧拒收，不静默回落到 8-N-1（P1-4）', async () => {
  await withBridge(async ({ space, service }) => {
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
  await withBridge(async ({ space, service }) => {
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
  await withBridge(async ({ space, service }) => {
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
  await withBridge(async ({ space, service }) => {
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
