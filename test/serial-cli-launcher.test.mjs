import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import {
  discoveryFileName,
  isProcessAlive,
  resolveHostDirectory,
} from '../app/announce.mjs';
import {
  resolveLauncherPrefsFile,
  resolveLegacyLauncherPrefsFile,
} from '../app/migrate.mjs';
import { createMainHost } from '../app/main.mjs';
import {
  HOST_ENTRY,
  LAUNCH_COMMAND,
  buildActionRequest,
  buildReadResult,
  buildRpcEnvelope,
  discoveryCandidates,
  hostDiscoveryFiles,
  hostLaunchSpec,
  hostNotRunning,
  isHostDiscoveryFileName,
  isNewDiscovery,
  launcherEnv,
  matchedLinesInFrame,
  readDiscoveryFile,
  readDiscoveries,
  resolveHost,
  resolveLauncher,
  rpcCall,
  tailMatcher,
  tailTimeout,
  waitForNewHost,
} from '../scripts/serial-cli.mjs';

const CLI = path.join(import.meta.dirname, '..', 'scripts', 'serial-cli.mjs');
const STUB_PID = 424242;

// ---------------------------------------------------------------------------
// 纯函数：直接测，不碰真注册表、不碰真宿主
// ---------------------------------------------------------------------------

test('serial-cli unit: isProcessAlive 把 EPERM 当活着，只有 ESRCH 才算死', () => {
  assert.equal(isProcessAlive(process.pid), true);
  // 工人沙箱里对被别的用户启动的宿主就是 EPERM：当成死会让宿主把自己的活文件当残留覆盖掉。
  assert.equal(isProcessAlive(14068, () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); }), true);
  assert.equal(isProcessAlive(999999, () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); }), false);
  // 认不出的错误码宁可当作活着：误判「在跑」最多多打一次 /health，误判「没开」会弹第二个宿主。
  assert.equal(isProcessAlive(1234, () => { throw Object.assign(new Error('what'), { code: 'EACCES' }); }), true);
  assert.equal(isProcessAlive(1234, () => undefined), true);
  assert.equal(isProcessAlive(0), false);
  assert.equal(isProcessAlive(-1), false);
  assert.equal(isProcessAlive('42'), false);
  assert.equal(isProcessAlive(1.5), false);
});

test('serial-cli unit: resolveHost 三态——alive 认 /health、dead 判死、unknown 才回退 pid', async () => {
  const file = { file: 'host-1-abcdefgh.json', url: 'http://127.0.0.1:1', token: 't', pid: process.pid, mtimeMs: 1 };

  assert.equal((await resolveHost(file, { health: async () => ({ state: 'alive', pid: 111 }) })).pid, 111);
  // pid 对不上：文件旧了，但那个 url 上确实有宿主在应答——判「没开」会引导去启动第二个实例。
  assert.equal((await resolveHost(file, { health: async () => ({ state: 'alive', pid: 222 }) })).pid, 222);
  // dead：那个端点确实没人。不再看 pid —— 残留文件 + pid 被无关进程复用不再误报（评审 S1）。
  assert.equal(await resolveHost(file, { health: async () => ({ state: 'dead' }) }), null);
  // unknown：只有「问了没回」这一类回退「pid 还活着」，否则宿主越忙越容易被再开一个窗口（评审 B3）。
  assert.equal((await resolveHost(file, { health: async () => ({ state: 'unknown' }) })).pid, process.pid);
  assert.equal(await resolveHost({ ...file, pid: 999999 }, { health: async () => ({ state: 'unknown' }) }), null);
});

test('serial-cli unit: 独立主机发现目录按平台/SKYLIGHT_HOME 解析', () => {
  assert.equal(
    resolveHostDirectory({ env: { LOCALAPPDATA: 'C:\\local' }, platform: 'win32', home: 'C:\\home' }),
    path.join('C:\\local', 'skylight'),
  );
  assert.equal(
    resolveHostDirectory({ env: {}, platform: 'win32', home: 'C:\\home' }),
    path.join('C:\\home', 'AppData', 'Local', 'skylight'),
  );
  assert.equal(
    resolveHostDirectory({ env: { XDG_STATE_HOME: '/run/state' }, platform: 'linux', home: '/home/dev' }),
    path.join('/run/state', 'skylight'),
  );
  assert.equal(
    resolveHostDirectory({ env: {}, platform: 'linux', home: '/home/dev' }),
    path.join('/home/dev', '.local', 'state', 'skylight'),
  );
  // SKYLIGHT_HOME 是显式配置的存储根：发现目录是它的 skylight 子目录。
  assert.equal(
    resolveHostDirectory({ env: { SKYLIGHT_HOME: '/tmp/sky' }, platform: 'linux', home: '/home/dev' }),
    path.join('/tmp/sky', 'skylight'),
  );
});

test('serial-cli unit: 发现文件名只认 host-<pid>-<token8>.json，旧 cli-*.json 不认', () => {
  assert.equal(isHostDiscoveryFileName(discoveryFileName(4242, 'AbCdEfGh-1111-2222')), true);
  assert.equal(isHostDiscoveryFileName('host-4242-abcdefgh.json'), true);
  assert.equal(isHostDiscoveryFileName('host-7-anon.json'), true);
  assert.equal(isHostDiscoveryFileName('cli-4242-abcdefgh.json'), false);
  assert.equal(isHostDiscoveryFileName('dsh-serial-log-cli.json'), false);
  assert.equal(isHostDiscoveryFileName('skylight-cli.json'), false);
  assert.equal(isHostDiscoveryFileName('host-4242-ABCDEFGH.json'), false);
  assert.equal(isHostDiscoveryFileName('host-x-abcdefgh.json'), false);
  assert.deepEqual(hostDiscoveryFiles('/definitely/not/here'), []);
});

test('serial-cli unit: 发现文件解析校验形状，坏文件一律不认', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-cli-discovery-'));
  try {
    const good = path.join(dir, 'host-1-abcdefgh.json');
    fs.writeFileSync(good, JSON.stringify({ v: 1, pid: 1, url: 'http://127.0.0.1:1', token: 'tok', protocol: 3, devSessionModelVersion: 1 }));
    const parsed = readDiscoveryFile(good);
    assert.equal(parsed.url, 'http://127.0.0.1:1');
    assert.equal(parsed.token, 'tok');
    assert.equal(parsed.pid, 1);

    // 显式覆盖的旧式最小文件（缺 v）也接受。
    const minimal = path.join(dir, 'minimal.json');
    fs.writeFileSync(minimal, JSON.stringify({ pid: 2, url: 'http://127.0.0.1:2', token: 'tok2' }));
    assert.equal(readDiscoveryFile(minimal).token, 'tok2');

    for (const [name, content] of [
      ['bad-json.json', '{"url":'],
      ['missing-token.json', JSON.stringify({ url: 'http://x', pid: 1 })],
      ['missing-url.json', JSON.stringify({ token: 't', pid: 1 })],
      ['empty-url.json', JSON.stringify({ url: '', token: 't', pid: 1 })],
      ['bad-version.json', JSON.stringify({ v: 2, url: 'http://x', token: 't', pid: 1 })],
      ['bad-pid.json', JSON.stringify({ url: 'http://x', token: 't', pid: '1' })],
      ['array.json', '[]'],
    ]) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, content);
      assert.equal(readDiscoveryFile(file), null, name);
    }
    assert.equal(readDiscoveryFile(path.join(dir, 'absent.json')), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('serial-cli unit: 候选发现文件——显式覆盖只认自己，否则扫独立主机目录', () => {
  const saved = { ...process.env };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-cli-candidates-'));
  try {
    process.env.DSH_SERIAL_CLI_DISCOVERY_FILE = 'C:\\only\\here.json';
    assert.deepEqual(discoveryCandidates(), ['C:\\only\\here.json']);

    delete process.env.DSH_SERIAL_CLI_DISCOVERY_FILE;
    process.env.SKYLIGHT_HOME = dir;
    const hostDir = resolveHostDirectory();
    fs.mkdirSync(hostDir, { recursive: true });
    const older = path.join(hostDir, 'host-1-aaaaaaaa.json');
    const newer = path.join(hostDir, 'host-2-bbbbbbbb.json');
    fs.writeFileSync(older, JSON.stringify({ v: 1, pid: 1, url: 'http://127.0.0.1:1', token: 'a' }));
    fs.writeFileSync(newer, JSON.stringify({ v: 1, pid: 2, url: 'http://127.0.0.1:2', token: 'b' }));
    // 旧命名与临时目录旧文件都不认。
    fs.writeFileSync(path.join(hostDir, 'cli-3-cccccccc.json'), JSON.stringify({ url: 'http://x', token: 'c', pid: 3 }));
    fs.writeFileSync(path.join(hostDir, 'skylight-cli.json'), JSON.stringify({ url: 'http://x', token: 'c', pid: 3 }));
    const now = new Date();
    fs.utimesSync(older, new Date(now.getTime() - 1000), new Date(now.getTime() - 1000));
    fs.utimesSync(newer, now, now);

    const candidates = discoveryCandidates();
    assert.deepEqual(candidates, [older, newer], '先发布的（mtime 升序）排前面');
    assert.equal(new Set(candidates).size, candidates.length);
    assert.deepEqual(readDiscoveries().map((entry) => entry.token), ['a', 'b']);
  } finally {
    for (const key of ['DSH_SERIAL_CLI_DISCOVERY_FILE', 'SKYLIGHT_HOME']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('serial-cli unit: 新鲜度按 文件/pid/url/mtime 一起判（对着启动前的每一份快照）', () => {
  const before = { file: 'a.json', url: 'http://x:1', pid: 1, mtimeMs: 10 };
  assert.equal(isNewDiscovery({ ...before }, []), true);
  assert.equal(isNewDiscovery({ ...before }, [before]), false);
  assert.equal(isNewDiscovery({ ...before, pid: 2 }, [before]), true);
  assert.equal(isNewDiscovery({ ...before, url: 'http://x:2' }, [before]), true);
  assert.equal(isNewDiscovery({ ...before, mtimeMs: 11 }, [before]), true);
  assert.equal(isNewDiscovery({ ...before, file: 'b.json' }, [before]), true);
  // 启动前有多份快照时，得和每一份都不同才算新。
  const other = { file: 'b.json', url: 'http://x:2', pid: 2, mtimeMs: 20 };
  assert.equal(isNewDiscovery({ ...before }, [before, other]), false);
  assert.equal(isNewDiscovery({ ...other }, [before, other]), false);
});

test('serial-cli unit: 旧接头文件即使还活着也不算「本次启动」', async () => {
  const old = { file: 'a.json', url: 'http://x:1', pid: 1, mtimeMs: 10 };
  const fresh = { ...old, pid: 2 };
  // 内容与启动前那份一模一样 → 只能等到超时，绝不能当成启动成功。
  assert.equal(await waitForNewHost([old], 0.2, { read: () => [old], resolve: async () => old }), null);
  // 换成了新文件就认，并用判活后的结果。
  assert.deepEqual(
    await waitForNewHost([old], 5, { read: () => [fresh], resolve: async () => ({ ...fresh, pid: 9 }) }),
    { ...fresh, pid: 9 },
  );
  // 启动前没有文件：任何能应答的接头文件都算新。
  assert.deepEqual(await waitForNewHost([], 5, { read: () => [old], resolve: async () => old }), old);
  // 新文件但进程没应答 → 继续等，不许提前返回。
  assert.equal(await waitForNewHost([old], 0.2, { read: () => [fresh], resolve: async () => null }), null);
  // 第一份是旧文件、第二份是这次写出的新文件 → 认第二份。
  assert.deepEqual(
    await waitForNewHost([old], 5, { read: () => [old, fresh], resolve: async () => fresh }),
    fresh,
  );
});

test('serial-cli unit: 启动宿主用的环境把 TEMP/TMP 还原成稳定目录（平台感知）', () => {
  const saved = { ...process.env };
  try {
    process.env.LOCALAPPDATA = 'C:\\local';
    process.env.TEMP = 'C:\\local\\Temp\\dsh-session-xyz';
    process.env.TMP = 'C:\\local\\Temp\\dsh-session-xyz';
    const env = launcherEnv();
    if (process.platform === 'win32') {
      // Windows：会话私有的 TEMP/TMP 必须换成用户真实的 %LOCALAPPDATA%\Temp。
      assert.equal(env.TEMP, path.join('C:\\local', 'Temp'));
      assert.equal(env.TMP, path.join('C:\\local', 'Temp'));
      assert.notEqual(env.TEMP, 'C:\\local\\Temp\\dsh-session-xyz');
    } else {
      // 非 Windows（含 WSL）：LOCALAPPDATA 是 Windows 路径，绝不能拿来拼 POSIX 临时目录；
      // 保持平台原生 os.tmpdir()（口径见评审 N2 / 本卡 B2-N2）。
      assert.equal(env.TEMP, os.tmpdir());
      assert.equal(env.TMP, os.tmpdir());
      assert.notEqual(env.TEMP, path.join('C:\\local', 'Temp'));
    }
    // 其它变量照旧继承（PATH 之类不能丢；Windows 上键名大小写是 Path）。
    assert.equal(env.PATH ?? env.Path, process.env.PATH ?? process.env.Path);
  } finally {
    for (const key of ['LOCALAPPDATA', 'TEMP', 'TMP']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('serial-cli unit: 退出码 3 的 JSON 结构与「先问 owner」规矩', () => {
  const body = hostNotRunning('status');
  assert.equal(body.ok, false);
  assert.equal(body.error, 'host-not-running');
  assert.equal(body.action, 'status');
  assert.deepEqual(body.canLaunch, ['host']);
  assert.equal(typeof body.prompt, 'string');
  assert.ok(body.prompt.includes('status'));
  // 规矩要跟着产物走：AGENTS.md 不入库，文案是 Agent 一定拿得到的载体。
  assert.match(body.prompt, /owner/);
  assert.match(body.prompt, /不要自己决定启动/);
  // launchCommand 必须是可直接执行的绝对路径（cwd 未必是仓库根）。
  assert.equal(typeof body.launchCommand, 'string');
  assert.ok(body.launchCommand.includes(CLI));
  assert.ok(body.launchCommand.includes('host open'));
  assert.ok(path.isAbsolute(CLI.replaceAll('\\', path.sep)));
  assert.equal(LAUNCH_COMMAND, body.launchCommand);
});

test('serial-cli unit: 默认拉起的是 Skylight 独立主机（app/main.mjs），不再探测 DSH 桌面', () => {
  const resolved = resolveLauncher({ env: {}, prefs: null, exists: () => true });
  assert.equal(resolved.path, HOST_ENTRY);
  assert.equal(path.basename(HOST_ENTRY), 'main.mjs');
  assert.equal(path.basename(path.dirname(HOST_ENTRY)), 'app');
  assert.doesNotMatch(resolved.path, /DeepSeek Harness|dsh-pane/i);

  // 显式覆盖（替身/记住的路径/DSH_SERIAL_APP_PATH）仍可用；失效后回落到默认独立主机。
  assert.deepEqual(
    resolveLauncher({ env: { DSH_SERIAL_CLI_LAUNCHER: '/stub.mjs' }, prefs: null, exists: (p) => p === '/stub.mjs' }),
    { path: '/stub.mjs' },
  );
  assert.deepEqual(
    resolveLauncher({ env: { DSH_SERIAL_CLI_LAUNCHER: '/missing.mjs' }, prefs: null, exists: (p) => p !== '/missing.mjs' }),
    { tried: ['/missing.mjs'] },
  );
  assert.deepEqual(
    resolveLauncher({ env: {}, prefs: { appPath: '/remembered.mjs' }, exists: (p) => p === '/remembered.mjs' }),
    { path: '/remembered.mjs' },
  );
  assert.deepEqual(
    resolveLauncher({ env: {}, prefs: { appPath: '/gone.exe' }, exists: (p) => p !== '/gone.exe' }),
    { path: HOST_ENTRY },
  );
});

test('serial-cli unit: 记住的旧 DSH 桌面可执行被忽略，回落到独立主机入口', () => {
  // 迁移前记住的偏好可能还指着已退役的 DSH 桌面；它不是宿主入口，认出来就忽略。
  for (const stale of [
    'C:\\Users\\u\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
    '/opt/dsh-pane/DeepSeek Harness',
    'C:\\Program Files\\dsh-pane\\dsh-pane.exe',
  ]) {
    assert.deepEqual(
      resolveLauncher({ env: {}, prefs: { appPath: stale }, exists: () => true }),
      { path: HOST_ENTRY },
      `旧 DSH 偏好必须被忽略：${stale}`,
    );
  }
  // 显式 DSH_SERIAL_APP_PATH 是这一次运行的选择，不套用「旧偏好」规则（保留原语义）。
  assert.deepEqual(
    resolveLauncher({ env: { DSH_SERIAL_APP_PATH: '/x/DeepSeek Harness.exe' }, prefs: null, exists: () => true }),
    { path: '/x/DeepSeek Harness.exe' },
  );
  // 普通旧偏好仍是显式覆盖，不该被这条规则误伤。
  assert.deepEqual(
    resolveLauncher({ env: {}, prefs: { appPath: '/remembered.mjs' }, exists: () => true }),
    { path: '/remembered.mjs' },
  );
});

test('serial-cli unit: 拉起宿主的命令构造——当前 node + app/main.mjs --shell=auto', () => {
  const spec = hostLaunchSpec(HOST_ENTRY);
  assert.equal(spec.command, process.execPath);
  assert.deepEqual(spec.args, [HOST_ENTRY, '--shell=auto']);
  assert.equal(spec.cwd, path.dirname(HOST_ENTRY));
  assert.equal(spec.shell, false);
  assert.ok(spec.args[0].endsWith(path.join('app', 'main.mjs')));
  assert.equal(spec.args.some((arg) => /DeepSeek Harness|--app|desktop/i.test(arg)), false);
  // 自定义 .mjs 替身用当前 node 跑、不加 --shell；.cmd 走 shell。
  const stub = hostLaunchSpec('/tmp/stub.mjs', { node: '/usr/bin/node' });
  assert.equal(stub.command, '/usr/bin/node');
  assert.deepEqual(stub.args, ['/tmp/stub.mjs']);
  assert.equal(stub.cwd, undefined);
  assert.equal(hostLaunchSpec('/tmp/run.cmd').shell, true);
  assert.equal(hostLaunchSpec('/tmp/Skylight.exe').command, '/tmp/Skylight.exe');
});

test('serial-cli unit: RPC 信封与鉴权头（action/params/client + x-skylight-token）', () => {
  assert.deepEqual(buildRpcEnvelope('host.status', {}), {
    action: 'host.status',
    params: {},
    client: { kind: 'cli', pid: process.pid },
  });
  assert.deepEqual(buildActionRequest('open', { port: 'COM7', baud: '9600', 'data-bits': '7' }), {
    action: 'serial.open',
    params: {
      path: 'COM7',
      baudRate: 9600,
      dataBits: 7,
      stopBits: undefined,
      parity: undefined,
      stableId: undefined,
    },
  });
  assert.deepEqual(buildActionRequest('close', { session: 's1' }), {
    action: 'sessions.close',
    params: { devSessionId: 's1' },
  });
  assert.deepEqual(buildActionRequest('write', { session: 's1', data: 'AT' }), {
    action: 'serial.write',
    params: { devSessionId: 's1', data: 'AT' },
  });
  assert.deepEqual(buildActionRequest('read', { session: 's1', limit: '2' }), {
    action: 'serial.snapshot',
    params: { devSessionId: 's1', maxLines: 2 },
  });
});

test('serial-cli unit: rpcCall 用 x-skylight-token 头和 {action,params,client} 信封打 POST /rpc', async () => {
  let seen = null;
  const response = {
    status: 200,
    json: async () => ({ ok: true, value: { sessions: [] } }),
  };
  const { body } = await rpcCall({ url: 'http://127.0.0.1:4321', token: 'tok-abc' }, 'host.status', {}, {
    pid: 4242,
    fetchImpl: async (url, options) => {
      seen = { url, options };
      return response;
    },
  });
  assert.deepEqual(body, { ok: true, value: { sessions: [] } });
  assert.equal(seen.url, 'http://127.0.0.1:4321/rpc');
  assert.equal(seen.options.method, 'POST');
  assert.equal(seen.options.headers['content-type'], 'application/json');
  assert.equal(seen.options.headers['x-skylight-token'], 'tok-abc');
  assert.deepEqual(JSON.parse(seen.options.body), {
    action: 'host.status',
    params: {},
    client: { kind: 'cli', pid: 4242 },
  });
});

test('serial-cli unit: read 窗口与 tail 帧匹配的纯函数口径', () => {
  const lines = [{ text: 'L3' }, { text: 'L4' }];
  assert.deepEqual(buildReadResult({ sessionId: 's1', lines, bufferTotal: 5, limit: 2 }), {
    ok: true,
    action: 'read',
    sessionId: 's1',
    totalLines: 5,
    cursor: 3,
    nextCursor: 5,
    lines,
  });
  const evicted = buildReadResult({ sessionId: 's1', lines: [{ text: 'L6' }, { text: 'L7' }], bufferTotal: 8, limit: 2, cursor: 5 });
  assert.equal(evicted.cursor, 6);
  assert.equal(evicted.dropped, 1);
  assert.deepEqual(evicted.lines.map((line) => line.text), ['L6', 'L7']);

  const substring = tailMatcher({ pattern: 'RX_PKT', mode: 'substring' });
  const regex = tailMatcher({ pattern: '^RX_\\d+', mode: 'regex' });
  assert.equal(substring({ text: 'RX_PKT ok' }), true);
  assert.equal(substring({ text: 'noise' }), false);
  assert.equal(regex({ text: 'RX_12 ok' }), true);
  assert.equal(regex({ text: 'x RX_12' }), false);
  assert.throws(() => tailMatcher({ pattern: '(', mode: 'regex' }), SyntaxError);

  // 只有 data 帧参与 tail 匹配；snapshot 是订阅时的旧缓冲。
  assert.deepEqual(matchedLinesInFrame({ type: 'snapshot', lines: [{ text: 'RX_PKT old' }] }, substring), []);
  assert.deepEqual(
    matchedLinesInFrame({ type: 'data', lines: [{ text: 'RX_PKT new' }, { text: 'noise' }] }, substring),
    [{ text: 'RX_PKT new' }],
  );
  assert.deepEqual(matchedLinesInFrame({ type: 'stats' }, substring), []);
});

test('serial-cli unit: tail 超时上限没变（既有行为）', () => {
  assert.equal(tailTimeout(undefined), 6 * 60 * 60 * 1000);
  assert.throws(() => tailTimeout('0'), /positive integer/);
});

// ---------------------------------------------------------------------------
// 子进程：真实退出码与 stdout/stderr
// 每个用例一个独立临时目录：接头文件、偏好、替身计数器、子进程捕获都在这里，
// 绝不碰正在运行的宿主的真实接头文件。沙箱里不能开管道，捕获靠重定向到文件。
// ---------------------------------------------------------------------------

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'serial-cli-launcher-'));
  // 子进程的 TEMP 会指到这里（候选路径 + runCaptured 的探测文件），先建好。
  fs.mkdirSync(path.join(dir, 'tmp'), { recursive: true });
  return {
    dir,
    home: path.join(dir, 'home'),
    hostDirectory: path.join(dir, 'home', 'skylight'),
    discovery: path.join(dir, 'discovery.json'),
    prefs: path.join(dir, 'launcher.json'),
    counter: path.join(dir, 'launcher-runs.txt'),
    dispose: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function cliEnv(space, extra) {
  return {
    ...process.env,
    // 显式覆盖 = 只认它：用例既确定，也不会读到真实宿主的接头文件。
    DSH_SERIAL_CLI_DISCOVERY_FILE: space.discovery,
    DSH_SERIAL_LAUNCHER_PREFS: space.prefs,
    DSH_SERIAL_CLI_URL: '',
    DSH_SERIAL_CLI_TOKEN: '',
    DSH_SERIAL_APP_PATH: '',
    DSH_SERIAL_CLI_LAUNCHER: '',
    SKYLIGHT_HOME: space.home,
    STUB_COUNTER: space.counter,
    STUB_DISCOVERY: '',
    STUB_URL: '',
    STUB_TOKEN: '',
    STUB_PID: String(STUB_PID),
    STUB_DELAY_MS: '0',
    // 别让候选路径扫到本机真实位置：全部指到临时目录。
    HOME: space.home,
    USERPROFILE: space.home,
    TEMP: path.join(space.dir, 'tmp'),
    TMP: path.join(space.dir, 'tmp'),
    TMPDIR: path.join(space.dir, 'tmp'),
    LOCALAPPDATA: path.join(space.dir, 'localappdata'),
    APPDATA: path.join(space.dir, 'empty-appdata'),
    XDG_RUNTIME_DIR: path.join(space.dir, 'xdg-runtime'),
    XDG_STATE_HOME: path.join(space.dir, 'state'),
    ...extra,
  };
}

function runCli(space, args, extra) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const stdoutFile = path.join(space.dir, `${id}.stdout`);
    const stderrFile = path.join(space.dir, `${id}.stderr`);
    const stdout = fs.openSync(stdoutFile, 'w');
    const stderr = fs.openSync(stderrFile, 'w');
    const child = spawn(process.execPath, [CLI, ...args], {
      env: cliEnv(space, extra),
      stdio: ['ignore', stdout, stderr],
      windowsHide: true,
    });
    child.on('error', reject);
    child.on('exit', (code) => {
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

/** 替身启动器：被调用就记一行（含它拿到的 TEMP/TMP），再按环境决定要不要写接头文件。 */
function writeStubLauncher(space) {
  const file = path.join(space.dir, `stub-launcher-${randomUUID()}.mjs`);
  fs.writeFileSync(file, `import fs from 'node:fs';
fs.appendFileSync(process.env.STUB_COUNTER, \`run\\t\${process.env.TEMP}\\t\${process.env.TMP}\\n\`);
await new Promise((resolve) => setTimeout(resolve, Number(process.env.STUB_DELAY_MS)));
if (process.env.STUB_DISCOVERY !== '') {
  fs.writeFileSync(process.env.STUB_DISCOVERY, JSON.stringify({
    v: 1,
    url: process.env.STUB_URL,
    token: process.env.STUB_TOKEN,
    pid: Number(process.env.STUB_PID),
  }));
}
`, 'utf8');
  return file;
}

function launcherRuns(space) {
  try {
    return fs.readFileSync(space.counter, 'utf8').trim().split('\n').filter((line) => line !== '').length;
  } catch {
    return 0;
  }
}

/** 每次启动替身时它拿到的 [TEMP, TMP]。 */
function launcherTemps(space) {
  try {
    return fs.readFileSync(space.counter, 'utf8').trim().split('\n')
      .filter((line) => line !== '')
      .map((line) => line.split('\t').slice(1));
  } catch {
    return [];
  }
}

function createFakeService() {
  return {
    listSessions: () => [{
      id: 'serial-log-1', sessionType: 'serial', path: 'COM18', baudRate: 115200, state: 'connected',
    }],
    getSession: (id) => (id === 'serial-log-1' ? {
      getSnapshot: () => ({ lines: [{ text: 'RX_PKT ok' }] }),
      getStats: () => ({ totalLines: 1, currentBufferLines: 1 }),
    } : null),
    dispose: async () => {},
  };
}

/** 起一台真独立主机（真 HTTP/动作面/发现文件），服务是替身。 */
async function bootHost(space) {
  const host = await createMainHost({
    directory: space.hostDirectory,
    dataDir: path.join(space.home, 'data'),
    logsDir: path.join(space.home, 'logs'),
    shellMode: 'never',
    services: () => ({ sessions: createFakeService(), unavailable: [], dispose: async () => {} }),
    migrate: null,
    storageMigration: null,
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
    listen: async ({ url }) => ({ url, close: async () => {} }),
    warn: () => {},
  });
  return {
    host,
    endpoint: { url: host.url, token: host.token, pid: process.pid },
  };
}

/** 接头文件指向一个活着的 pid（本测试进程），宿主就算「在跑」。 */
function writeLiveDiscovery(space, endpoint, file = space.discovery) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    v: 1, pid: endpoint.pid ?? process.pid, url: endpoint.url, token: endpoint.token, protocol: 3, devSessionModelVersion: 1,
  }));
}

/** 读一份 JSON 接头文件（不存在或坏掉就返回 null）。 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

test('serial-cli host: 宿主不在时 status 退出码 3，JSON 符合契约', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['status']);
    assert.equal(result.code, 3);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'host-not-running');
    assert.equal(body.action, 'status');
    assert.deepEqual(body.canLaunch, ['host']);
    assert.equal(typeof body.prompt, 'string');
    assert.ok(body.prompt.includes('status'));
    assert.equal(typeof body.launchCommand, 'string');
    assert.ok(body.launchCommand.includes('host open'));
    // 契约要求 stdout 只有这一行。
    assert.equal(result.stdout.split('\n').length, 1);
    assert.equal(launcherRuns(space), 0);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 宿主不在时 read 也是退出码 3，不静默失败', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['read', '--session', 'serial-log-1']);
    assert.equal(result.code, 3);
    assert.equal(JSON.parse(result.stdout).action, 'read');
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 未知动作是 64，不被「宿主没开」掩盖成 3', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['bogus-action']);
    assert.equal(result.code, 64);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /usage/);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: status 两态都是退出码 0', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    const absent = await runCli(space, ['host', 'status']);
    assert.equal(absent.code, 0);
    assert.deepEqual(JSON.parse(absent.stdout), { ok: true, host: { running: false } });

    writeLiveDiscovery(space, endpoint);
    const present = await runCli(space, ['host', 'status']);
    assert.equal(present.code, 0);
    assert.deepEqual(JSON.parse(present.stdout), {
      ok: true,
      host: { running: true, url: endpoint.url, pid: process.pid },
    });
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 文件里的 pid 是死的、但 /health 应答的宿主仍算在跑（EPERM 那种情形）', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    writeLiveDiscovery(space, { ...endpoint, pid: 999999 });
    const status = await runCli(space, ['host', 'status']);
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      ok: true,
      host: { running: true, url: endpoint.url, pid: process.pid },
    });

    // 同一个状态下 open 绝不能重复启动。
    const opened = await runCli(space, ['host', 'open'], {
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_URL: endpoint.url,
      STUB_TOKEN: endpoint.token,
    });
    assert.equal(opened.code, 0);
    assert.equal(JSON.parse(opened.stdout).already, true);
    assert.equal(launcherRuns(space), 0);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 独立主机目录里的接头文件在默认扫描下能找到', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    // 不设 DSH_SERIAL_CLI_DISCOVERY_FILE：命令行按 SKYLIGHT_HOME 扫 host-*.json。
    const status = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(status.code, 0);
    const body = JSON.parse(status.stdout);
    assert.equal(body.host.running, true);
    assert.equal(body.host.url, endpoint.url);
    assert.equal(body.host.pid, process.pid);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 显式覆盖的接头文件只认它，不去别的候选位置捡', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    // 活宿主在默认目录里，但覆盖指向不存在的路径 → 必须报「不在」。
    const status = await runCli(space, ['host', 'status'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: path.join(space.dir, 'nowhere.json'),
    });
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), { ok: true, host: { running: false } });
    void endpoint;
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 死文件在前、活宿主在后时仍然算在跑，open 也不启动（评审 F1）', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    // 目录里先放一份死文件（mtime 更早），活宿主那份在后。
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    const dead = path.join(space.hostDirectory, 'host-999999-deadbeef.json');
    fs.writeFileSync(dead, JSON.stringify({ v: 1, url: 'http://127.0.0.1:1', token: 'stale', pid: 999999 }));
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(dead, old, old);

    const status = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      ok: true,
      host: { running: true, url: endpoint.url, pid: process.pid },
    });

    const opened = await runCli(space, ['host', 'open'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: '',
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_DISCOVERY: '',
      STUB_URL: endpoint.url,
      STUB_TOKEN: endpoint.token,
    });
    assert.equal(opened.code, 0);
    assert.equal(JSON.parse(opened.stdout).already, true);
    // 判错「没开」的代价是给 owner 弹第二个宿主，所以替身一次都不许被调用。
    assert.equal(launcherRuns(space), 0);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 启动宿主时传给它的 TEMP/TMP 是稳定目录，不是会话私有 temp（评审 F1 另一半）', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['host', 'open', '--wait', '1'], {
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
    });
    // 替身什么都不写 → 等满 --wait 按 timeout 收场；但环境已经传给它了。
    assert.equal(result.code, 4);
    assert.equal(launcherRuns(space), 1);
    const [temp, tmp] = launcherTemps(space)[0];
    if (process.platform === 'win32') {
      // Windows：宿主拿到用户真实的 %LOCALAPPDATA%\Temp，而不是会话私有的 TEMP/TMP。
      const stable = path.join(space.dir, 'localappdata', 'Temp');
      assert.equal(temp, stable);
      assert.equal(tmp, stable);
      assert.notEqual(temp, path.join(space.dir, 'tmp'));
    } else {
      // 非 Windows（含 WSL）：LOCALAPPDATA 是 POSIX 路径；生产不再拿它拼 Windows 风格
      // 临时目录，宿主保持平台原生临时目录（就是子进程的 TMPDIR，评审 N2）。
      const native = path.join(space.dir, 'tmp');
      assert.equal(temp, native);
      assert.equal(tmp, native);
      assert.notEqual(temp, path.join(space.dir, 'localappdata', 'Temp'));
    }
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 启动后宿主把接头文件写在默认目录也算成功', async () => {
  const space = workspace();
  const health = await startSlowHost(0);
  try {
    // 覆盖为空：替身（模拟被启动的宿主）把新文件写在独立主机目录里。
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    const written = path.join(space.hostDirectory, `host-${process.pid}-feedface.json`);
    const result = await runCli(space, ['host', 'open', '--wait', '20'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: '',
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_DISCOVERY: written,
      STUB_URL: health.url,
      STUB_TOKEN: 'stub-token',
      STUB_DELAY_MS: '150',
    });
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.launched, true);
    assert.equal(body.host.url, health.url);
    assert.equal(body.host.pid, process.pid);
    assert.equal(launcherRuns(space), 1);
  } finally {
    await health.close();
    space.dispose();
  }
});

test('serial-cli host: 宿主已在时 open 不再启动（替身计数器为 0）', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    writeLiveDiscovery(space, endpoint);
    const result = await runCli(space, ['host', 'open'], {
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_DISCOVERY: space.discovery,
      STUB_URL: 'http://127.0.0.1:9',
      STUB_TOKEN: 'stub',
    });
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.already, true);
    assert.equal(body.launched, undefined);
    assert.equal(body.host.url, endpoint.url);
    assert.equal(launcherRuns(space), 0);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: open 用替身启动器成功，且不把旧接头文件当成成功', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    // 旧文件：宿主早就不在了（pid 死、url 也连不上），文件还在；不能拿它当「已启动」。
    fs.writeFileSync(space.discovery, JSON.stringify({
      v: 1, url: 'http://127.0.0.1:1', token: 'stale', pid: 999999,
    }));
    const startedAt = Date.now();
    const result = await runCli(space, ['host', 'open', '--wait', '20'], {
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_DISCOVERY: space.discovery,
      STUB_URL: endpoint.url,
      STUB_TOKEN: endpoint.token,
      STUB_DELAY_MS: '300',
    });
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.launched, true);
    assert.equal(body.host.url, endpoint.url);
    // 判活以 /health 为准，所以报的是真实应答的 pid，而不是替身随手写的那个。
    assert.equal(body.host.pid, process.pid);
    // 必须等这一次启动写出新文件，不能立刻把旧文件读回来当成功。
    assert.ok(Date.now() - startedAt >= 250, `open returned too early: ${Date.now() - startedAt}ms`);
    assert.equal(launcherRuns(space), 1);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 找不到可执行文件时退出码 4、reason=not-found、tried 非空', async () => {
  const space = workspace();
  try {
    const missing = path.join(space.dir, 'nowhere', `stub-${randomUUID()}.mjs`);
    const result = await runCli(space, ['host', 'open', '--wait', '5'], { DSH_SERIAL_CLI_LAUNCHER: missing });
    assert.equal(result.code, 4);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, false);
    assert.equal(body.error, 'host-launch-failed');
    assert.equal(body.reason, 'not-found');
    assert.deepEqual(body.tried, [missing]);
    assert.equal(launcherRuns(space), 0);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 启动后等不到接头文件时退出码 4、reason=timeout', async () => {
  const space = workspace();
  try {
    const startedAt = Date.now();
    const result = await runCli(space, ['host', 'open', '--wait', '1'], {
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
    });
    assert.equal(result.code, 4);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error, 'host-launch-failed');
    assert.equal(body.reason, 'timeout');
    assert.equal(body.tried.length, 1);
    assert.ok(Date.now() - startedAt >= 900);
    assert.equal(launcherRuns(space), 1);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: remember 不带 --yes 只记路径，仍然会问', async () => {
  const space = workspace();
  try {
    const stub = writeStubLauncher(space);
    const result = await runCli(space, ['host', 'remember', '--path', stub]);
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.ok, true);
    assert.equal(body.remember.app, 'host');
    assert.equal(body.remember.appPath, stub);
    assert.equal(body.remember.askBeforeLaunch, true);
    assert.match(result.stderr, /先问/);

    const raw = fs.readFileSync(space.prefs, 'utf8');
    const saved = JSON.parse(raw);
    assert.equal(saved.app, 'host', '宿主不是桌面端：偏好里也不许再写 app:desktop');
    assert.equal(saved.askBeforeLaunch, true);
    assert.match(saved.rememberedAt, /^\d{4}-\d{2}-\d{2}T/);
    // 偏好文件只记选择，不许把接头文件里的 token/url 带进来。
    assert.doesNotMatch(raw, /token|url/i);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: remember --yes 才写静默自动启动，--ask always 能改回 true', async () => {
  const space = workspace();
  try {
    const stub = writeStubLauncher(space);
    const silent = await runCli(space, ['host', 'remember', '--path', stub, '--yes']);
    assert.equal(silent.code, 0);
    assert.equal(JSON.parse(silent.stdout).remember.askBeforeLaunch, false);
    assert.match(silent.stderr, /静默启动/);

    const back = await runCli(space, ['host', 'remember', '--ask', 'always']);
    assert.equal(back.code, 0);
    assert.equal(JSON.parse(back.stdout).remember.askBeforeLaunch, true);
    assert.equal(JSON.parse(fs.readFileSync(space.prefs, 'utf8')).askBeforeLaunch, true);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: remember --path 指向不存在的文件是 64，且不写偏好', async () => {
  const space = workspace();
  try {
    const missing = path.join(space.dir, `gone-${randomUUID()}.mjs`);
    const result = await runCli(space, ['host', 'remember', '--path', missing]);
    assert.equal(result.code, 64);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /does not exist/);
    assert.equal(fs.existsSync(space.prefs), false);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: remember 不给 --path 且显式启动器不存在时是 4 且 tried 非空', async () => {
  const space = workspace();
  try {
    const missing = path.join(space.dir, `gone-${randomUUID()}.mjs`);
    const result = await runCli(space, ['host', 'remember'], { DSH_SERIAL_CLI_LAUNCHER: missing });
    assert.equal(result.code, 4);
    const body = JSON.parse(result.stdout);
    assert.equal(body.reason, 'not-found');
    assert.ok(body.tried.length > 0);
    assert.equal(fs.existsSync(space.prefs), false);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: remember 不给 --path 时默认记住 Skylight 独立主机入口', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['host', 'remember']);
    assert.equal(result.code, 0);
    const body = JSON.parse(result.stdout);
    assert.equal(body.remember.appPath, HOST_ENTRY);
    assert.ok(body.remember.appPath.endsWith(path.join('app', 'main.mjs')));
    assert.doesNotMatch(body.remember.appPath, /DeepSeek Harness/i);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: --app 只支持 desktop', async () => {
  const space = workspace();
  try {
    const result = await runCli(space, ['host', 'status', '--app', 'web']);
    assert.equal(result.code, 64);
    assert.match(result.stderr, /only supports desktop/);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 偏好 askBeforeLaunch=false 时原动作自动启动并继续执行', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    const stub = writeStubLauncher(space);
    fs.writeFileSync(space.prefs, JSON.stringify({
      app: 'desktop', appPath: stub, askBeforeLaunch: false, rememberedAt: new Date().toISOString(),
    }, null, 2));
    const result = await runCli(space, ['status'], {
      DSH_SERIAL_CLI_LAUNCHER: stub,
      STUB_DISCOVERY: space.discovery,
      STUB_URL: endpoint.url,
      STUB_TOKEN: endpoint.token,
    });
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout), {
      ok: true,
      action: 'status',
      sessions: [{ id: 'serial-log-1', sessionType: 'serial', path: 'COM18', baudRate: 115200, state: 'connected' }],
    });
    // 直接启动是记过的选择，但仍要用一行话说清楚这次操作。
    assert.match(result.stderr, /已按记住的选择启动独立主机/);
    assert.match(result.stderr, /继续执行 status/);
    assert.equal(launcherRuns(space), 1);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 偏好仍在「问」时绝不自动启动（退出码 3、替身未被调用）', async () => {
  const space = workspace();
  try {
    const stub = writeStubLauncher(space);
    fs.writeFileSync(space.prefs, JSON.stringify({
      app: 'desktop', appPath: stub, askBeforeLaunch: true, rememberedAt: new Date().toISOString(),
    }, null, 2));
    const result = await runCli(space, ['status'], { DSH_SERIAL_CLI_LAUNCHER: stub });
    assert.equal(result.code, 3);
    assert.equal(JSON.parse(result.stdout).error, 'host-not-running');
    assert.equal(launcherRuns(space), 0);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 偏好只记自动启动、但启动失败时仍是退出码 4，绝不假装成功', async () => {
  const space = workspace();
  try {
    fs.writeFileSync(space.prefs, JSON.stringify({
      app: 'desktop', appPath: path.join(space.dir, 'gone.exe'), askBeforeLaunch: false,
    }, null, 2));
    const result = await runCli(space, ['status'], {
      DSH_SERIAL_CLI_LAUNCHER: path.join(space.dir, 'gone.exe'),
    });
    assert.equal(result.code, 4);
    const body = JSON.parse(result.stdout);
    assert.equal(body.error, 'host-launch-failed');
    assert.equal(body.reason, 'not-found');
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 宿主在时 status/read 走主机动作面并按旧 CLI 形状输出', async () => {
  const space = workspace();
  const { host, endpoint } = await bootHost(space);
  try {
    writeLiveDiscovery(space, endpoint);

    const status = await runCli(space, ['status']);
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      ok: true,
      action: 'status',
      sessions: [{ id: 'serial-log-1', sessionType: 'serial', path: 'COM18', baudRate: 115200, state: 'connected' }],
    });

    const read = await runCli(space, ['read', '--session', 'serial-log-1']);
    assert.equal(read.code, 0);
    const readBody = JSON.parse(read.stdout);
    assert.equal(readBody.ok, true);
    assert.equal(readBody.action, 'read');
    assert.equal(readBody.totalLines, 1);
    assert.deepEqual(readBody.lines.map((line) => line.text), ['RX_PKT ok']);
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 两个独立主机实例同时发布，命令行打到先发布者；先到者退出后仍能找到第二个', async () => {
  const space = workspace();
  const first = await bootHost(space);
  const second = await bootHost(space);
  try {
    assert.notEqual(first.endpoint.token, second.endpoint.token);
    const files = hostDiscoveryFiles(space.hostDirectory).map((file) => path.basename(file));
    assert.equal(files.length, 2);

    // 先发布的（first）排前：按 url 认出 first 的那份，给它更早的 mtime。
    const filesByUrl = new Map(hostDiscoveryFiles(space.hostDirectory).map((file) => [readJson(file)?.url, file]));
    const firstFile = filesByUrl.get(first.endpoint.url);
    const secondFile = filesByUrl.get(second.endpoint.url);
    const old = new Date(Date.now() - 5000);
    fs.utimesSync(firstFile, old, old);
    const newer = new Date();
    fs.utimesSync(secondFile, newer, newer);
    const firstUrl = first.endpoint.url;

    const both = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(both.code, 0);
    assert.equal(JSON.parse(both.stdout).host.url, firstUrl);

    await first.host.dispose();
    const after = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(after.code, 0);
    assert.equal(JSON.parse(after.stdout).host.running, true);
    assert.notEqual(JSON.parse(after.stdout).host.url, firstUrl);
    const action = await runCli(space, ['status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(action.code, 0);
    assert.equal(JSON.parse(action.stdout).ok, true);
  } finally {
    await first.host.dispose();
    await second.host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 设了 DSH_SERIAL_CLI_DISCOVERY_FILE 就只读它，默认目录有活宿主也不捡', async () => {
  const space = workspace();
  const { host } = await bootHost(space);
  try {
    const elsewhere = path.join(space.dir, 'nowhere.json');
    const status = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: elsewhere });
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), { ok: true, host: { running: false } });
  } finally {
    await host.dispose();
    space.dispose();
  }
});

test('serial-cli host: 启动器偏好迁移发生在 readPrefs 之前（旧位置 askBeforeLaunch=false 会直接启动）', async () => {
  const space = workspace();
  try {
    const home = path.join(space.dir, 'home');
    const gone = path.join(space.dir, 'gone.exe');
    const extra = { HOME: home, DSH_SERIAL_LAUNCHER_PREFS: '', DSH_SERIAL_CLI_LAUNCHER: gone };
    const env = cliEnv(space, extra);
    const legacy = resolveLegacyLauncherPrefsFile({ env, platform: process.platform });
    const newFile = resolveLauncherPrefsFile({ env, platform: process.platform });
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ app: 'desktop', appPath: gone, askBeforeLaunch: false }), 'utf8');

    // 若迁移晚于 readPrefs：读到空偏好 → 退出码 3（host-not-running）。
    // 迁移先跑：偏好搬进新位置并被读到 → 走启动分支；启动器不存在 → 退出码 4（not-found）。
    const result = await runCli(space, ['status'], extra);
    assert.equal(result.code, 4);
    assert.equal(JSON.parse(result.stdout).error, 'host-launch-failed');
    assert.equal(JSON.parse(result.stdout).reason, 'not-found');
    assert.equal(result.stderr, '');
    assert.equal(fs.existsSync(legacy), false);
    assert.equal(JSON.parse(fs.readFileSync(newFile, 'utf8')).askBeforeLaunch, false);
  } finally {
    space.dispose();
  }
});

test('serial-cli host: 设了 DSH_SERIAL_LAUNCHER_PREFS 覆盖时跳过启动器偏好迁移', async () => {
  const space = workspace();
  try {
    const home = path.join(space.dir, 'home');
    const gone = path.join(space.dir, 'gone.exe');
    const overridePrefs = path.join(space.dir, 'override-prefs.json');
    const extra = { HOME: home, DSH_SERIAL_LAUNCHER_PREFS: overridePrefs, DSH_SERIAL_CLI_LAUNCHER: gone };
    const env = cliEnv(space, extra);
    const legacy = resolveLegacyLauncherPrefsFile({ env, platform: process.platform });
    const defaultNew = resolveLauncherPrefsFile({ env, platform: process.platform });
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify({ app: 'desktop', appPath: gone, askBeforeLaunch: false }), 'utf8');

    const result = await runCli(space, ['status'], extra);
    assert.equal(result.code, 3);
    assert.equal(JSON.parse(result.stdout).error, 'host-not-running');
    assert.equal(result.stderr, '');
    assert.equal(fs.existsSync(legacy), true, '覆盖模式下不迁移旧文件');
    assert.equal(fs.existsSync(defaultNew), false, '覆盖模式下不写默认新位置');
    assert.equal(fs.existsSync(overridePrefs), false);
  } finally {
    space.dispose();
  }
});

/** 一个此刻确实没人监听的端口：先 bind 一次拿到，再关掉；之后的 fetch 得到 ECONNREFUSED。 */
async function closedPort() {
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * 「活但忙」的宿主端点：接受连接；`/health` 等 delayMs 才回（`Infinity` = 接受但不回包），
 * `/rpc` 立刻回。用来验证慢 /health 不会把活宿主判死、更不会因此再开一个宿主（评审 B3）。
 */
async function startSlowHost(delayMs) {
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/rpc')) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, value: { host: { state: 'running', pid: process.pid }, sessions: [] } }));
      return;
    }
    if (delayMs === Infinity) return;
    setTimeout(() => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, pid: process.pid }));
    }, delayMs);
  });
  server.unref?.();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      try {
        server.closeAllConnections?.();
      } catch {}
      server.unref?.();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** 一个「端口答了，但答的不是我们的 /health」的端点：回指定的状态码与 body。 */
async function startFakeEndpoint({ status = 200, contentType = 'text/plain', body = 'not json' } = {}) {
  const server = http.createServer((request, response) => {
    response.writeHead(status, { 'content-type': contentType });
    response.end(body);
  });
  server.unref?.();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => {
      try {
        server.closeAllConnections?.();
      } catch {}
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('serial-cli host: 残留文件里的 pid 被无关活进程复用、端口连接被拒时不误报在跑，host open 能正常启动', async () => {
  const space = workspace();
  const health = await startSlowHost(0);
  try {
    const port = await closedPort();
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    const residue = path.join(space.hostDirectory, `host-${process.pid}-residue0.json`);
    fs.writeFileSync(residue, JSON.stringify({ v: 1, url: `http://127.0.0.1:${port}`, token: 'stale', pid: process.pid }));

    const status = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), { ok: true, host: { running: false } });
    const action = await runCli(space, ['status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(action.code, 3);
    assert.equal(JSON.parse(action.stdout).error, 'host-not-running');

    // 关键：不能因为残留文件就 already:true —— 那会让 `host open` 永不启动。
    const written = path.join(space.hostDirectory, `host-${process.pid}-stub0000.json`);
    const opened = await runCli(space, ['host', 'open', '--wait', '20'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: '',
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
      STUB_DISCOVERY: written,
      STUB_URL: health.url,
      STUB_TOKEN: 'stub-token',
      STUB_DELAY_MS: '150',
    });
    assert.equal(opened.code, 0);
    assert.equal(JSON.parse(opened.stdout).launched, true);
    assert.equal(launcherRuns(space), 1);
  } finally {
    await health.close();
    space.dispose();
  }
});

test('serial-cli host: 端口答了 200 但不是我们的 JSON（html/text/空/302）→ 判死，动作能正常启动（评审 M1）', async () => {
  const space = workspace();
  const endpoints = [];
  try {
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    const bodies = [
      ['html', 'text/html', '<html>not our host</html>'],
      ['text', 'text/plain', 'pong'],
      ['empty', 'application/json', ''],
      ['redirect', 'text/plain', ''],
    ];
    for (const [label, contentType, body] of bodies) {
      const status = label === 'redirect' ? 302 : 200;
      const fake = await startFakeEndpoint({ status, contentType, body });
      endpoints.push(fake);
      const entry = path.join(space.hostDirectory, `host-${process.pid}-fake${label}.json`);
      fs.writeFileSync(entry, JSON.stringify({ v: 1, url: fake.url, token: 'stale', pid: process.pid }));
      const probe = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
      assert.equal(probe.code, 0);
      assert.deepEqual(JSON.parse(probe.stdout), { ok: true, host: { running: false } }, label);
      fs.rmSync(entry, { force: true });
    }

    // 评审构造的那个死角：残留文件里 pid 被无关活进程复用 + 那个端口回 200 非 JSON。
    const fake = await startFakeEndpoint({});
    endpoints.push(fake);
    const residue = path.join(space.hostDirectory, `host-${process.pid}-deadlock.json`);
    fs.writeFileSync(residue, JSON.stringify({ v: 1, url: fake.url, token: 'stale', pid: process.pid }));

    const action = await runCli(space, ['status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(action.code, 3);
    assert.equal(JSON.parse(action.stdout).error, 'host-not-running');

    const health = await startSlowHost(0);
    try {
      const written = path.join(space.hostDirectory, `host-${process.pid}-stub0001.json`);
      const opened = await runCli(space, ['host', 'open', '--wait', '20'], {
        DSH_SERIAL_CLI_DISCOVERY_FILE: '',
        DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
        STUB_DISCOVERY: written,
        STUB_URL: health.url,
        STUB_TOKEN: 'stub-token',
        STUB_DELAY_MS: '150',
      });
      assert.equal(opened.code, 0);
      assert.equal(JSON.parse(opened.stdout).launched, true);
      assert.equal(launcherRuns(space), 1);
    } finally {
      await health.close();
    }
  } finally {
    for (const fake of endpoints) await fake.close();
    space.dispose();
  }
});

test('serial-cli host: 慢 /health（3 秒后才回、判活超时）但宿主进程活着 → 报在跑，host open 与静默自动启动都不再开窗口（评审 B3）', async () => {
  const space = workspace();
  const slow = await startSlowHost(3000);
  try {
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    fs.writeFileSync(
      path.join(space.hostDirectory, `host-${process.pid}-slow0000.json`),
      JSON.stringify({ v: 1, url: slow.url, token: 'slow-token', pid: process.pid }),
    );

    const status = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(status.code, 0);
    assert.deepEqual(JSON.parse(status.stdout), {
      ok: true,
      host: { running: true, url: slow.url, pid: process.pid },
    });

    // 关键：不许因为「问了没回」就去启动。评审在这里实测过 1→2→3 的发射循环。
    const opened = await runCli(space, ['host', 'open', '--wait', '1'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: '',
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
    });
    assert.equal(opened.code, 0);
    assert.equal(JSON.parse(opened.stdout).already, true);
    assert.equal(launcherRuns(space), 0);

    // 静默自动启动那条路径（askBeforeLaunch:false）同样不许启动。
    fs.writeFileSync(space.prefs, JSON.stringify({
      app: 'desktop', appPath: writeStubLauncher(space), askBeforeLaunch: false,
    }, null, 2));
    const action = await runCli(space, ['status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(action.code, 0);
    assert.deepEqual(JSON.parse(action.stdout), { ok: true, action: 'status', sessions: [] });
    assert.equal(launcherRuns(space), 0);
  } finally {
    await slow.close();
    space.dispose();
  }
});

test('serial-cli host: /health 永不回包（unknown）→ 进程活着按在跑、进程不在按死文件', async () => {
  const space = workspace();
  const mute = await startSlowHost(Infinity);
  try {
    fs.mkdirSync(space.hostDirectory, { recursive: true });
    const entry = path.join(space.hostDirectory, `host-${process.pid}-mute0000.json`);
    fs.writeFileSync(entry, JSON.stringify({ v: 1, url: mute.url, token: 'mute-token', pid: process.pid }));

    const alive = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(alive.code, 0);
    assert.deepEqual(JSON.parse(alive.stdout), {
      ok: true,
      host: { running: true, url: mute.url, pid: process.pid },
    });

    // 同一份文件、pid 改成一个不存在的 → unknown + pid 不在 = 死文件。
    const deadPid = 999999;
    fs.writeFileSync(entry, JSON.stringify({ v: 1, url: mute.url, token: 'mute-token', pid: deadPid }));
    const dead = await runCli(space, ['host', 'status'], { DSH_SERIAL_CLI_DISCOVERY_FILE: '' });
    assert.equal(dead.code, 0);
    assert.deepEqual(JSON.parse(dead.stdout), { ok: true, host: { running: false } });

    const opened = await runCli(space, ['host', 'open', '--wait', '1'], {
      DSH_SERIAL_CLI_DISCOVERY_FILE: '',
      DSH_SERIAL_CLI_LAUNCHER: writeStubLauncher(space),
    });
    assert.equal(opened.code, 4);
    assert.equal(JSON.parse(opened.stdout).reason, 'timeout');
    assert.equal(launcherRuns(space), 1);
  } finally {
    await mute.close();
    space.dispose();
  }
});
