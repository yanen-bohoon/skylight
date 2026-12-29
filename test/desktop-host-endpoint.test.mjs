import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  discoveryFileName,
  pipePathFor,
  probeHostHealth,
  resolveHostDirectory,
  resolveLockPaths,
} from '../app/announce.mjs';
import {
  acquireInstance,
  buildHostSpawn,
  helloOnPipe,
  helloPayload,
  probeInstance,
  writeLockFile,
} from '../app/lock.mjs';
import { createMainHost, spawnShellProcess } from '../app/main.mjs';
import { createHostLink } from '../mcp/proxy.mjs';
import { DEV_SESSION_MODEL_VERSION, PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import { requiresNamedPipe } from './host-lock-pipe-sandbox.mjs';

/**
 * item 263：生产入口回归与三顺序隔离复现测试。
 *
 * 覆盖：
 * 1. 生产入口冷启/附着（无 Host 冷启；MCP 先起 Host 后桌面附着——含大小写/斜杠差异、
 *    自定义 USERPROFILE 共享 LOCALAPPDATA、自定义 SKYLIGHT_HOME 共享用户主目录；
 *    以及 `--shell=auto` 携带一致环境拉起壳与遗留死锁/残留发现文件接管）；
 * 2. 协议/权限/损坏锁错配拒绝（返回确切可诊断原因，绝不杀存活 Host、绝不盲删锁、绝不重复拉起）。
 *
 * 全部在隔离临时目录运行；不装桌面、不做真实窗口交互、不碰真实硬件/COM。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAIN_ENTRY = path.join(ROOT, 'app', 'main.mjs');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const token43 = (seed = 1) => Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 11 + seed) & 0xff))
  .toString('base64url');

async function workspace(t, label) {
  const dir = await mkdtemp(path.join(tmpdir(), `item263-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeIsolatedEnv({ userProfile, localAppData, tempDir, skylightHome, ioWorkbenchHome, instance, extra = {} }) {
  const env = {
    ...process.env,
    USERPROFILE: userProfile,
    HOME: userProfile,
    LOCALAPPDATA: localAppData,
    XDG_STATE_HOME: localAppData,
    TMPDIR: tempDir,
    TEMP: tempDir,
    TMP: tempDir,
    IO_WORKBENCH_SHELL_SPAWN: 'never',
    ...extra,
  };
  delete env.SKYLIGHT_HOME;
  delete env.IO_WORKBENCH_HOME;
  delete env.SKYLIGHT_INSTANCE;
  if (skylightHome !== undefined) env.SKYLIGHT_HOME = skylightHome;
  if (ioWorkbenchHome !== undefined) env.IO_WORKBENCH_HOME = ioWorkbenchHome;
  if (instance !== undefined) env.SKYLIGHT_INSTANCE = instance;
  return env;
}

function startHostProcess(t, { env, args = ['--shell=never'] }) {
  const child = spawn(process.execPath, [MAIN_ENTRY, ...args], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-8192); });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  });
  return { child, stderr: () => stderr };
}

async function waitFor(check, { label, timeoutMs = 15_000, intervalMs = 50, stderr = () => '' }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = null;
    try {
      value = await check();
    } catch {
      value = null;
    }
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) {
      const tail = stderr();
      throw new Error(`${label} 超时（${timeoutMs}ms）${tail === '' ? '' : `\nstderr:\n${tail}`}`);
    }
    await sleep(intervalMs);
  }
}

async function findDiscovery(directory) {
  let names;
  try {
    names = await readdir(directory);
  } catch {
    return null;
  }
  const name = names.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const file = path.join(directory, name);
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    return parsed?.v === 1 && typeof parsed.url === 'string' ? { file, ...parsed } : null;
  } catch {
    return null;
  }
}

async function shutdownHost(discovery) {
  const response = await fetch(`${discovery.url}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: discovery.token },
    body: JSON.stringify({ action: 'host.shutdown', params: { reason: 'test' }, client: { kind: 'shell' } }),
    signal: AbortSignal.timeout(5000),
  });
  return response.json();
}

function listenPipe(pipePath, answer) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      let buffered = '';
      socket.on('data', (chunk) => {
        buffered += chunk.toString('utf8');
        const at = buffered.indexOf('\n');
        if (at < 0) return;
        const raw = buffered.slice(0, at);
        buffered = buffered.slice(at + 1);
        let reply = null;
        try { reply = answer(JSON.parse(raw)); } catch { reply = null; }
        if (reply !== null && reply !== undefined) socket.write(`${JSON.stringify(reply)}\n`);
      });
    });
    server.once('error', reject);
    server.listen(pipePath, () => resolve({
      close: () => new Promise((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
    }));
  });
}

test('production entry regression 1: cold start, cross-env MCP/desktop attach, shell auto-launch env, and stale-lock takeover', { timeout: 45_000 }, async (t) => {
  if (!(await requiresNamedPipe())) {
    t.skip('named pipes are unavailable in this sandbox');
    return;
  }

  // ① 无 Host 冷启 + MCP/桌面在大小写/尾部斜杠差异下仍落到同一命名管道
  const root = await workspace(t, 'attach');
  const userProfile = path.join(root, 'UserMixedCase');
  const localAppData = path.join(userProfile, 'AppData', 'Local');
  const tempDir = path.join(userProfile, 'Temp');
  await mkdir(localAppData, { recursive: true });
  await mkdir(tempDir, { recursive: true });

  if (process.platform === 'win32') {
    const canonicalPipe = pipePathFor({ platform: 'win32', home: userProfile });
    assert.equal(
      pipePathFor({ platform: 'win32', home: userProfile.toLowerCase() }),
      canonicalPipe,
      'Windows 大小写不同的 USERPROFILE 必须派生同一管道名',
    );
    assert.equal(
      pipePathFor({ platform: 'win32', home: `${userProfile}\\` }),
      canonicalPipe,
      'Windows 带尾部反斜杠的 USERPROFILE 必须派生同一管道名',
    );
    assert.equal(
      pipePathFor({ platform: 'win32', home: userProfile.replace(/\\/g, '/') }),
      canonicalPipe,
      'Windows 正斜杠 USERPROFILE 必须派生同一管道名',
    );
  }

  // ② MCP 带自定义 USERPROFILE（不同管道哈希）但共享 LOCALAPPDATA 先启动 Host，
  //    桌面按正常 USERPROFILE + LOCALAPPDATA 探活必须通过 host.lock.json 附着到同一存活 Host，
  //    不得报 host/already-running: owner-alive，也不得杀进程或重复拉起。
  const mcpSandboxHome = path.join(root, 'McpCustomUserHome');
  await mkdir(mcpSandboxHome, { recursive: true });
  const mcpEnv = makeIsolatedEnv({ userProfile: mcpSandboxHome, localAppData, tempDir });
  const desktopEnv = makeIsolatedEnv({ userProfile, localAppData, tempDir });

  const mcpHost = startHostProcess(t, { env: mcpEnv, args: ['--shell=never'] });
  const sharedDir = resolveHostDirectory({ env: desktopEnv, platform: process.platform, home: userProfile });
  const discovery = await waitFor(() => findDiscovery(sharedDir), {
    label: 'MCP Host 写出共享目录发现文件',
    stderr: mcpHost.stderr,
  });
  const health = await probeHostHealth(discovery.url);
  assert.deepEqual(health, { state: 'alive', pid: mcpHost.child.pid }, '/health pid 必须等于存活 Host pid');

  const desktopPaths = resolveLockPaths({ env: desktopEnv, platform: process.platform, home: userProfile });
  const mcpPaths = resolveLockPaths({ env: mcpEnv, platform: process.platform, home: mcpSandboxHome });
  assert.notEqual(desktopPaths.pipe, mcpPaths.pipe, '前置：两端 USERPROFILE 不同导致默认管道名不同');
  assert.equal(desktopPaths.lockFile, mcpPaths.lockFile, '前置：两端共享同一 host.lock.json');

  const attached = await acquireInstance({
    ...desktopPaths,
    hello: helloOnPipe,
    probeHealth: probeHostHealth,
    spawn: () => assert.fail('已有存活 Host 时绝不得重复 spawn'),
    shellMode: 'never',
  });
  assert.equal(attached.ok, true, `桌面应附着到 MCP 已启动的 Host，而非失败：${JSON.stringify(attached)}`);
  assert.equal(attached.mode, 'attach');
  assert.equal(attached.pid, mcpHost.child.pid, '附着 pid 必须与 MCP Host 一致');
  assert.equal(attached.hello.discoveryFile, discovery.file);

  // 同时验证 createHostLink({ env }) 遵循传入 env（不误用进程全局 process.env）并能附着该存活 Host。
  const mcpLink = createHostLink({
    env: desktopEnv,
    spawn: () => assert.fail('已有存活 Host 时 MCP 代理也不得重复 spawn'),
    warn: () => {},
  });
  t.after(() => mcpLink.dispose());
  const status = await mcpLink.callTool('serial_status', { project: 'item263/attach' });
  assert.equal(status.ok, true, `createHostLink({ env }) 应命中同一端点：${JSON.stringify(status)}`);
  assert.equal(status.value.host.running, true);

  // ②b 自动拉起壳（--shell=auto）：createMainHost 必须把宿主 env 与实例传递给 spawnShellProcess，
  //    且允许显式 SKYLIGHT_SHELL_EXECUTABLE 命中真实壳路径（不拉起真实窗口）。
  const autoRoot = await workspace(t, 'auto-shell');
  const fakeExe = path.join(autoRoot, 'fake-shell.exe');
  await writeFile(fakeExe, 'stub');
  const spawnedShells = [];
  const autoEnv = makeIsolatedEnv({
    userProfile: autoRoot,
    localAppData: path.join(autoRoot, 'local'),
    tempDir: path.join(autoRoot, 'tmp'),
    skylightHome: autoRoot,
    extra: { IO_WORKBENCH_SHELL_SPAWN: 'auto', SKYLIGHT_SHELL_EXECUTABLE: fakeExe },
  });
  const autoHost = await createMainHost({
    directory: path.join(autoRoot, 'skylight'),
    dataDir: path.join(autoRoot, 'ssh'),
    logsDir: path.join(autoRoot, 'logs'),
    env: autoEnv,
    home: autoRoot,
    platform: process.platform,
    instance: 'shellenv',
    shellMode: 'auto',
    services: null,
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    storageMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid }),
    listen: async () => ({ url: 'http://127.0.0.1:1', close: async () => {} }),
    spawnShell: (options) => spawnShellProcess({
      ...options,
      exists: (candidate) => candidate === fakeExe,
      spawn: (command, args, spawnOptions) => {
        spawnedShells.push({ command, args, options: spawnOptions });
        return {
          once(event, fn) { if (event === 'spawn') setImmediate(fn); },
          unref() {},
        };
      },
    }),
    warn: () => {},
  });
  t.after(() => autoHost.dispose());
  const shellLaunched = await autoHost.shellLaunch;
  assert.equal(shellLaunched?.ok, true, `自动拉起壳应成功：${JSON.stringify(shellLaunched)}`);
  assert.equal(spawnedShells.length, 1);
  assert.equal(spawnedShells[0].command, fakeExe);
  assert.equal(spawnedShells[0].options.env.SKYLIGHT_HOME, autoRoot, '自动拉起壳必须继承宿主 SKYLIGHT_HOME');
  assert.equal(spawnedShells[0].options.env.SKYLIGHT_INSTANCE, 'shellenv', '自动拉起壳必须继承宿主 instance');

  // 先释放 MCP 注册（恢复独占）再优雅关闭 mcpHost，随后验证 ③ 遗留死锁 + 残留发现文件场景。
  await mcpLink.dispose();
  const shut = await shutdownHost(discovery);
  assert.equal(shut.ok, true, `独占后优雅关闭应受理：${JSON.stringify(shut)}`);
  await waitFor(() => (mcpHost.child.exitCode !== null ? true : null), {
    label: 'MCP Host 优雅退出',
    stderr: mcpHost.stderr,
  });

  const staleDir = path.join(root, 'stale-takeover', 'skylight');
  await mkdir(staleDir, { recursive: true });
  const stalePaths = resolveLockPaths({ directory: staleDir, platform: process.platform, home: path.join(root, 'stale-home'), instance: `stale-${process.pid}` });
  const deadPid = 999999;
  const staleDiscovery = path.join(staleDir, discoveryFileName(deadPid, token43(4)));
  await writeFile(staleDiscovery, JSON.stringify({
    v: 1, pid: deadPid, url: 'http://127.0.0.1:1', token: token43(4), protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
  }));
  await writeLockFile(stalePaths.lockFile, {
    pid: deadPid,
    pipe: stalePaths.pipe,
    discoveryFile: staleDiscovery,
    startedAt: 1,
  });
  const staleProbe = await probeInstance({
    ...stalePaths,
    hello: helloOnPipe,
    probeHealth: probeHostHealth,
    isProcessAlive: () => false,
  });
  assert.equal(staleProbe.outcome, 'takeover', `死锁应允许安全接管：${JSON.stringify(staleProbe)}`);
  assert.equal(staleProbe.reason, 'pid-dead');
});

test('production entry regression 2: protocol mismatch, permission denied, and corrupt lock fail with exact diagnosable reasons', { timeout: 30_000 }, async (t) => {
  if (!(await requiresNamedPipe())) {
    t.skip('named pipes are unavailable in this sandbox');
    return;
  }

  const root = await workspace(t, 'reject');

  // A. 协议版本不符：真实命名管道返回旧 protocol，acquireInstance 与 mcp/proxy 都必须返回
  //    确切的 host/protocol-mismatch，绝不误报“发现文件缺失”，不杀存活 Host、不删锁、不重复 spawn。
  const protoDir = path.join(root, 'proto', 'skylight');
  await mkdir(protoDir, { recursive: true });
  const protoPaths = resolveLockPaths({
    directory: protoDir,
    platform: process.platform,
    home: path.join(root, 'proto-home'),
    instance: `proto-${process.pid}`,
  });
  const protoDiscovery = path.join(protoDir, discoveryFileName(7777, token43(8)));
  await writeFile(protoDiscovery, JSON.stringify({
    v: 1,
    pid: 7777,
    url: 'http://127.0.0.1:1',
    token: token43(8),
    protocol: PROTOCOL_VERSION - 1,
    devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
  }));
  await writeLockFile(protoPaths.lockFile, {
    pid: 7777,
    pipe: protoPaths.pipe,
    discoveryFile: protoDiscovery,
    startedAt: 1,
  });
  const pipeServer = await listenPipe(protoPaths.pipe, () => ({
    ...helloPayload({ pid: 7777, discoveryFile: protoDiscovery, state: 'running', startedAt: 1 }),
    protocol: PROTOCOL_VERSION - 1,
  }));
  t.after(() => pipeServer.close());

  let spawnedOnMismatch = 0;
  const acquiredMismatch = await acquireInstance({
    ...protoPaths,
    hello: helloOnPipe,
    probeHealth: async () => ({ state: 'alive', pid: 7777 }),
    spawn: () => { spawnedOnMismatch += 1; throw new Error('must not spawn on protocol mismatch'); },
    shellMode: 'never',
  });
  assert.equal(acquiredMismatch.ok, false);
  assert.equal(acquiredMismatch.error.code, 'host/protocol-mismatch', `应返回 host/protocol-mismatch：${JSON.stringify(acquiredMismatch)}`);
  assert.equal(spawnedOnMismatch, 0, '协议不符不得重复拉起 Host');
  assert.equal(existsSync(protoPaths.lockFile), true, '协议不符不得删除 host.lock.json');

  const proxyMismatch = createHostLink({
    directory: protoDir,
    pipe: protoPaths.pipe,
    lockFile: protoPaths.lockFile,
    hello: helloOnPipe,
    probeHealth: async () => ({ state: 'alive', pid: 7777 }),
    spawn: () => { spawnedOnMismatch += 1; throw new Error('proxy must not spawn on protocol mismatch'); },
    warn: () => {},
  });
  t.after(() => proxyMismatch.dispose());
  const mcpMismatch = await proxyMismatch.callTool('serial_status', { project: 'item263/mismatch' });
  assert.equal(mcpMismatch.ok, false);
  assert.equal(mcpMismatch.error.code, 'host-launch-failed', `MCP 代理应返回 host-launch-failed 且携带协议错配证据：${JSON.stringify(mcpMismatch)}`);
  assert.equal(mcpMismatch.error.details?.hostCode, 'host/protocol-mismatch');
  assert.equal(mcpMismatch.error.details?.reason, 'protocol-mismatch');
  assert.match(mcpMismatch.error.message, /protocol/, '错误文案必须明确指出 protocol 错配，而非误报缺发现文件');
  assert.equal(spawnedOnMismatch, 0, 'MCP 遇到协议不符不得再尝试 spawn');

  // B. 管道权限拒绝（EACCES/EPERM）：不得把存活进程当死锁删掉或重复起实例，必须报权限拒绝原因。
  const permDir = path.join(root, 'perm', 'skylight');
  await mkdir(permDir, { recursive: true });
  const permPaths = resolveLockPaths({
    directory: permDir,
    platform: process.platform,
    home: path.join(root, 'perm-home'),
    instance: `perm-${process.pid}`,
  });
  await writeLockFile(permPaths.lockFile, {
    pid: process.pid,
    pipe: permPaths.pipe,
    discoveryFile: path.join(permDir, 'host-1-aaaaaaaa.json'),
    startedAt: 1,
  });
  let spawnedOnPerm = 0;
  const permResult = await acquireInstance({
    ...permPaths,
    hello: async () => {
      const err = new Error('connect EACCES');
      err.code = 'EACCES';
      throw err;
    },
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'dead' }),
    spawn: () => { spawnedOnPerm += 1; throw new Error('must not spawn on permission denied'); },
    shellMode: 'never',
  });
  assert.equal(permResult.ok, false);
  assert.equal(permResult.error.code, 'host/already-running', `管道 EACCES 必须保持冻结码并带权限拒绝详情：${JSON.stringify(permResult)}`);
  assert.equal(permResult.error.details?.reason, 'permission-denied');
  assert.equal(permResult.error.details?.code, 'EACCES');
  assert.match(permResult.error.message, /无权访问 Host 管道/);
  assert.equal(spawnedOnPerm, 0, '权限拒绝不得重复 spawn');
  assert.equal(existsSync(permPaths.lockFile), true, '权限拒绝不得盲删 host.lock.json');

  // C. 损坏/不可读的 host.lock.json：不得盲删不明锁，不得重复 spawn。
  const corruptDir = path.join(root, 'corrupt', 'skylight');
  await mkdir(corruptDir, { recursive: true });
  const corruptPaths = resolveLockPaths({
    directory: corruptDir,
    platform: process.platform,
    home: path.join(root, 'corrupt-home'),
    instance: `corrupt-${process.pid}`,
  });
  await writeFile(corruptPaths.lockFile, '{not-valid-json');
  let spawnedOnCorrupt = 0;
  const corruptResult = await acquireInstance({
    ...corruptPaths,
    hello: async () => null,
    isProcessAlive: () => false,
    probeHealth: async () => ({ state: 'dead' }),
    spawn: () => { spawnedOnCorrupt += 1; throw new Error('must not spawn on corrupt lock'); },
    shellMode: 'never',
  });
  assert.equal(corruptResult.ok, false);
  assert.equal(corruptResult.error.code, 'host/already-running');
  assert.equal(corruptResult.error.details.reason, 'lock-file-unreadable');
  assert.equal(spawnedOnCorrupt, 0);
  assert.equal(existsSync(corruptPaths.lockFile), true, '损坏锁绝不可被盲删');

  // D. MCP 代理遇到显式非法 SKYLIGHT_INSTANCE（.. / bad/name）：在探测或启动前直接拒绝，
  //    不得触发 hello 或 spawn，绝不静默回退默认管道；未设置时走默认管道，合法值走命名实例管道。
  const instBase = path.join(root, 'inst-check');
  const instLocal = path.join(instBase, 'AppData', 'Local');
  const instTmp = path.join(instBase, 'Temp');
  await mkdir(instLocal, { recursive: true });
  await mkdir(instTmp, { recursive: true });

  for (const badInstance of ['..', 'bad/name']) {
    const probedPipes = [];
    let spawnCount = 0;
    const badEnv = makeIsolatedEnv({
      userProfile: instBase,
      localAppData: instLocal,
      tempDir: instTmp,
      skylightHome: instBase,
      instance: badInstance,
    });
    const badLink = createHostLink({
      env: badEnv,
      hello: async (pipe) => { probedPipes.push(pipe); return null; },
      spawn: () => { spawnCount += 1; throw new Error('must not spawn for invalid SKYLIGHT_INSTANCE'); },
      warn: () => {},
    });
    t.after(() => badLink.dispose());
    const rejected = await badLink.callTool('serial_status', { project: 'item263/bad-instance' });
    assert.equal(rejected.ok, false, `非法 SKYLIGHT_INSTANCE=${badInstance} 必须被拒绝`);
    assert.equal(rejected.error.code, 'host-launch-failed');
    assert.equal(rejected.error.details?.reason, 'invalid-instance');
    assert.equal(rejected.error.details?.instance, badInstance);
    assert.match(rejected.error.message, /SKYLIGHT_INSTANCE/);
    assert.deepEqual(probedPipes, [], `非法 SKYLIGHT_INSTANCE=${badInstance} 不得触发 hello 探测`);
    assert.equal(spawnCount, 0, `非法 SKYLIGHT_INSTANCE=${badInstance} 不得触发启动`);
  }

  // 未设置 SKYLIGHT_INSTANCE：保持默认生产管道路由；合法值：路由到对应命名实例管道。
  const defaultProbed = [];
  const defaultLink = createHostLink({
    env: makeIsolatedEnv({ userProfile: instBase, localAppData: instLocal, tempDir: instTmp }),
    hello: async (pipe) => { defaultProbed.push(pipe); return null; },
    readLock: async () => ({ value: undefined }),
    spawn: () => { throw new Error('stop-after-probe'); },
    sleep: async () => {},
    warn: () => {},
  });
  t.after(() => defaultLink.dispose());
  await defaultLink.callTool('serial_status', { project: 'item263/default-instance' });
  const expectedDefaultPipe = pipePathFor({ platform: process.platform, home: instBase, instance: '' });
  assert.ok(defaultProbed.length >= 1 && defaultProbed.every((p) => p === expectedDefaultPipe),
    `未设置 SKYLIGHT_INSTANCE 应探测默认管道 ${expectedDefaultPipe}，实际 ${JSON.stringify(defaultProbed)}`);

  const namedProbed = [];
  const namedLink = createHostLink({
    env: makeIsolatedEnv({
      userProfile: instBase,
      localAppData: instLocal,
      tempDir: instTmp,
      skylightHome: instBase,
      instance: 'iso-1',
    }),
    hello: async (pipe) => { namedProbed.push(pipe); return null; },
    readLock: async () => ({ value: undefined }),
    spawn: () => { throw new Error('stop-after-probe'); },
    sleep: async () => {},
    warn: () => {},
  });
  t.after(() => namedLink.dispose());
  await namedLink.callTool('serial_status', { project: 'item263/named-instance' });
  const expectedNamedPipe = pipePathFor({ platform: process.platform, home: instBase, instance: 'iso-1' });
  assert.ok(namedProbed.length >= 1 && namedProbed.every((p) => p === expectedNamedPipe),
    `合法 SKYLIGHT_INSTANCE=iso-1 应探测命名实例管道 ${expectedNamedPipe}，实际 ${JSON.stringify(namedProbed)}`);
});
