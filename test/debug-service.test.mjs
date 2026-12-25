import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionHarness } from './action-harness.mjs';
import { createDeviceService } from '../host/device-service.js';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';
import { ACTION_LIST } from '../host/protocol.js';
import { TOOL_NAMES } from '../host/mcp-face.js';
import { recentProjectionOf } from '../host/device-actions.js';
import {
  debugGateProblem,
  debugOpenOcdEnabled,
  isolatedDebugHomeProblem,
} from '../host/debug-gate.js';
import { createHostServices } from '../app/services.mjs';

/**
 * v1.3 item 131：旧 D1 sim.debug 壳入口清理后的防回归。
 *
 * 这些用例替换原先只验证“旧入口能工作”的 D1 测试：现在只允许 v2.0 五工具经 MCP
 * 发起真实调试；窗口/壳只能读设备投影与已有证据。仍走真分派器、真 DeviceService、
 * 真组合根；不启动 Host/窗口/真实工具。
 */

const T0 = 1_760_000_000_000;
const PROJECT = 'project-a';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function withHost(env, run) {
  const root = await mkdtemp(join(tmpdir(), 'skylight-v13-debug-sim-'));
  let services = null;
  try {
    services = createHostServices({
      env,
      dataDir: join(root, 'data'),
      logsDir: join(root, 'logs'),
      warn: () => {},
    });
    return await run(services);
  } finally {
    await services?.dispose?.();
    await rm(root, { recursive: true, force: true });
  }
}

function sourceFilesOf(dir) {
  const out = [];
  const walk = (relative) => {
    for (const entry of readdirSync(join(ROOT, relative), { withFileTypes: true })) {
      if (entry.name === 'vendor') continue;
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(?:js|mjs|html)$/.test(entry.name)) out.push(child);
    }
  };
  walk(dir);
  return out;
}

test('v1.3 清理：旧 D1 sim.debug 壳能力与 debug-sim 驱动已删除，公开面不变', () => {
  assert.equal(DRIVER_REGISTRY.getCapability('sim.debug'), null, '旧 D1 壳能力已删除');
  assert.equal(DRIVERS.some((driver) => driver.id === 'debug-sim'), false, '驱动清单不再含 debug-sim');
  const { dispatcher } = actionHarness();
  assert.deepEqual(dispatcher.shellActions(), ['ports.list', 'devices.list', 'devices.state', 'projects.list', 'projects.create', 'projects.delete', 'projects.rename', 'serial.configure', 'ssh.profiles.list', 'ssh.profiles.create', 'ssh.profiles.update', 'ssh.profiles.delete', 'ssh.profiles.repair', 'ssh.profiles.rotate', 'ssh.profiles.audit', 'ssh.guard.get', 'ssh.guard.set', 'ssh.hostkey.changes'], '壳能力为只读设备投影与项目注册表');
  assert.equal(DRIVER_REGISTRY.actionRowFor('sim.debug'), null, '动作面没有旧入口');
  assert.equal(DRIVER_REGISTRY.mcpMapping().some((entry) => entry.capability === 'sim.debug'), false);
  assert.equal(ACTION_LIST.length, 30);
  assert.equal(TOOL_NAMES.length, 17);
  assert.deepEqual(TOOL_NAMES.filter((name) => name.startsWith('debug_')), [
    'debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment',
  ]);
});

test('v1.3 清理：旧 D1 模块文件已删除，组合根不再创建 debug/debugOpenocd', async () => {
  for (const relative of ['host/drivers/debug-sim.js', 'host/debug-service.js', 'host/debug-sim-adapter.js']) {
    assert.equal(existsSync(join(ROOT, relative)), false, `${relative} 必须已删除`);
  }
  const isolated = join(tmpdir(), 'skylight-debug-gate');
  await withHost({ SKYLIGHT_DEBUG_SIM: '1', SKYLIGHT_HOME: isolated }, async (services) => {
    assert.equal(services.debug, undefined, '组合根不再暴露旧 debug 服务');
    assert.equal(services.debugOpenocd, undefined, '组合根不再暴露旧 debugOpenocd 服务');
    assert.equal(typeof services.debugTools, 'object', '五工具服务仍装配');
    assert.equal(services.debugTools.stats().enabled, false, '旧 sim 开关不能启用真实调试');
    assert.equal(services.debugTools.stats().sessions, 0);
    assert.equal(services.debugTools.stats().activeTimers, 0);
    assert.equal(services.debugTools.stats().subscriptions, 0);
  });
});

test('v1.3 清理：sim.debug 壳入口不可达，root shell 调用只回 host/internal 且零副作用', async () => {
  const devices = createDeviceService({ now: () => T0 });
  const rows = [];
  const audit = { async recordBestEffort(row) { rows.push(row); return row; } };
  const { callShell, call } = actionHarness({ services: { devices, audit }, now: () => T0 });

  for (const command of ['probe', 'open', 'stats']) {
    const result = await callShell('sim.debug', {
      command, projectKey: PROJECT, ...command === 'open' ? { deviceId: 'board-sim' } : {},
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'host/internal', `${command} 不能经壳入口到达`);
  }
  const viaPublic = await call('sim.debug', { command: 'probe', projectKey: PROJECT });
  assert.equal(viaPublic.ok, false);
  assert.equal(viaPublic.error.code, 'host/internal');
  assert.deepEqual(devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices, [], '不创建模拟设备');
  assert.deepEqual(rows, [], '不落任何审计行');
});

test('v1.3 清理：sim.debug 的项目令牌/MCP/契约 invoke 路径都不存在', async () => {
  const devices = createDeviceService({ now: () => T0 });
  const { callShell, call, clients } = actionHarness({ services: { devices }, now: () => T0 });
  const projectToken = clients.register({ kind: 'cli', projectKey: PROJECT }).token;
  const denied = await callShell('sim.debug', { command: 'probe', projectKey: PROJECT }, { token: projectToken });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/internal');
  const publicCall = await call('sim.debug', { command: 'probe', projectKey: PROJECT });
  assert.equal(publicCall.ok, false);
  assert.equal(publicCall.error.code, 'host/internal');
  assert.throws(() => DRIVER_REGISTRY.invoke('sim.debug', { params: { command: 'stats' } }), /unknown capability/);
  assert.equal(TOOL_NAMES.includes('sim_debug'), false);
  assert.equal(TOOL_NAMES.includes('debug'), false);
});

test('v1.3 清理：SKYLIGHT_DEBUG_SIM 不能重新启用旧入口，也不绕过五工具门禁', async () => {
  const isolated = join(tmpdir(), 'skylight-debug-gate');
  const base = {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: isolated,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  assert.equal(debugOpenOcdEnabled(base), true);
  assert.equal(debugOpenOcdEnabled({ ...base, SKYLIGHT_DEBUG_SIM: '1' }), false, '保留与旧 sim 开关的互斥拒绝规则');
  await withHost({ ...base, SKYLIGHT_DEBUG_SIM: '1' }, async (services) => {
    assert.equal(services.debugTools.stats().enabled, false, '互斥门禁下五工具也保持关闭');
    assert.equal(services.debugTools.stats().sessions, 0);
    assert.equal(services.debugTools.stats().activeTimers, 0);
    assert.equal(services.debugTools.stats().subscriptions, 0);
    assert.equal(services.debug, undefined);
    assert.equal(services.debugOpenocd, undefined);
  });
});

test('v1.3 清理：五工具关闭态组合根零资源，旧服务键不存在', async () => {
  await withHost({}, async (services) => {
    assert.equal('debug' in services, false);
    assert.equal('debugOpenocd' in services, false);
    assert.equal(services.debugTools.stats().enabled, false);
    const stats = services.debugTools.stats();
    for (const key of ['sessions', 'closedSessions', 'snapshots', 'traces', 'plans', 'experiments', 'activeTimers', 'subscriptions', 'requests']) {
      assert.equal(stats[key], 0, key);
    }
  });
});

test('v1.3 清理：五工具开启态组合根只装配 debugTools，旧 D4 服务不创建且无进程', async () => {
  const isolated = await mkdtemp(join(tmpdir(), 'skylight-v13-debug-gate-'));
  try {
    await withHost({
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_HOME: isolated,
      SKYLIGHT_OPENOCD_PATH: process.execPath,
    }, async (services) => {
      assert.equal(services.debugTools.stats().enabled, true);
      const stats = services.debugTools.stats();
      for (const key of ['sessions', 'closedSessions', 'snapshots', 'traces', 'plans', 'experiments', 'activeTimers', 'subscriptions', 'requests']) {
        assert.equal(stats[key], 0, key);
      }
      assert.equal(services.debug, undefined);
      assert.equal(services.debugOpenocd, undefined);
    });
  } finally {
    await rm(isolated, { recursive: true, force: true });
  }
});

test('v1.3 清理：设备反馈投影只消费 debugTools，不读取旧 debug/debugOpenocd', () => {
  const calls = [];
  const legacy = {
    feedbackFor() {
      calls.push('legacy');
      throw new Error('旧入口反馈不得再被调用');
    },
  };
  const debugTools = {
    feedbackFor({ projectKey, deviceId }) {
      calls.push('tools');
      assert.equal(projectKey, PROJECT);
      assert.equal(deviceId, 'esp32s3:AA');
      return {
        text: '[dbg] op=op-1 · action=debug.control.capture · phase=succeeded',
        hostTime: T0,
        observedAt: T0,
        sessionId: 'dbg-1',
        operationId: 'op-1',
        action: 'debug.control.capture',
        phase: 'succeeded',
        coreState: 'running',
        restore: 'resumed',
      };
    },
  };
  const projected = recentProjectionOf(
    { services: { debug: legacy, debugOpenocd: legacy, debugTools }, now: () => T0 },
    { projectKey: PROJECT, deviceId: 'esp32s3:AA', endpoints: [] },
  );
  assert.equal(projected.feedback.source, 'debug');
  assert.equal(projected.feedback.operationId, 'op-1');
  assert.equal(projected.feedback.action, 'debug.control.capture');
  assert.match(projected.feedback.text, /debug\.control\.capture/);
  assert.deepEqual(calls, ['tools']);

  const onlyLegacy = recentProjectionOf(
    { services: { debug: legacy, debugOpenocd: legacy }, now: () => T0 },
    { projectKey: PROJECT, deviceId: 'esp32s3:AA', endpoints: [] },
  );
  assert.equal(onlyLegacy, null, '没有 debugTools 时旧服务反馈也不能顶替');
  assert.deepEqual(calls, ['tools'], '旧服务 feedbackFor 一次都不调用');
});

test('v1.3 清理：窗口只读设备投影仍可用，且不触发调试服务', async () => {
  const devices = createDeviceService({ now: () => T0 });
  devices.addDevice({
    projectKey: PROJECT,
    deviceId: 'board-1',
    identityEvidence: [{ kind: 'device-identity', value: 'B1', source: 'test', observedAt: T0 }],
    createdAt: T0,
  });
  let commandCalls = 0;
  let feedbackCalls = 0;
  const debugTools = {
    command() {
      commandCalls += 1;
      throw new Error('窗口不得调用调试动作');
    },
    feedbackFor() {
      feedbackCalls += 1;
      return null;
    },
  };
  const { callShell } = actionHarness({ services: { devices, debugTools }, now: () => T0 });
  const list = await callShell('devices.list', {});
  assert.equal(list.ok, true);
  assert.equal(list.value.devices.length, 1);
  const state = await callShell('devices.state', { deviceId: 'board-1' });
  assert.equal(state.ok, true);
  assert.equal(state.value.recent, null);
  assert.equal(commandCalls, 0, '只读投影不调用 debugTools.command');
  assert.equal(feedbackCalls, 1, '只读投影只读取已有 feedback');
});

test('v1.3 清理：共用调试门禁拒绝规则保留（真实用户根/相对路径/缺条件）', () => {
  const isolated = join(tmpdir(), 'skylight-debug-gate');
  assert.match(debugGateProblem({ env: {}, flag: 'SKYLIGHT_DEBUG_SIM' }), /SKYLIGHT_DEBUG_SIM/);
  assert.equal(isolatedDebugHomeProblem(isolated, {}), null);
  assert.match(isolatedDebugHomeProblem(homedir(), {}), /真实用户数据根/);
  assert.match(isolatedDebugHomeProblem('relative/home', {}), /绝对路径/);
  assert.match(debugGateProblem({ env: { SKYLIGHT_DEBUG_OPENOCD: '1' }, flag: 'SKYLIGHT_DEBUG_OPENOCD' }), /SKYLIGHT_HOME/);
  assert.equal(debugOpenOcdEnabled({}), false);
  assert.equal(debugOpenOcdEnabled({ SKYLIGHT_DEBUG_OPENOCD: '1' }), false);
});

test('item 117 N1：隔离根拒绝真实根本身、任意子目录、.. 回绕、符号链接/junction 指向真实根内部', () => {
  const realHome = userInfo().homedir;
  const home = realpathSync.native(realHome);
  const tempBase = mkdtempSync(join(tmpdir(), 'skylight-n1-gate-'));
  try {
    // 反例：真实根本身（含尾随分隔符/大小写变形/子目录/.dsh 子目录）。
    assert.match(isolatedDebugHomeProblem(realHome, {}), /真实用户数据根/);
    assert.match(isolatedDebugHomeProblem(`${home}${sep()}`, {}), /真实用户数据根/);
    assert.match(isolatedDebugHomeProblem(join(home, 'any-subdir-not-created'), {}), /真实用户数据根/);
    assert.match(isolatedDebugHomeProblem(join(home, '.dsh', 'deep', 'dir'), {}), /真实用户数据根/);
    assert.match(isolatedDebugHomeProblem(join(home, 'subdir', '..', 'inner'), {}), /真实用户数据根/, '`subdir/..` 词法回绕仍在真实根内');
    if (process.platform === 'win32') {
      assert.match(isolatedDebugHomeProblem(home.toUpperCase(), {}), /真实用户数据根/, 'Windows 路径大小写不敏感');
    }
    // `<真实 home>/../outside`：规范化后落在真实根之外（C:\Users\outside 或 /home/outside）→ 不因真实根规则拒绝。
    const outside = join(home, '..', 'outside-isolated-xyz');
    assert.equal(isolatedDebugHomeProblem(outside, {}), null, '<真实 home>/../outside 不在真实根内部，不应被真实根规则拒绝');

    // 符号链接 / junction 指向真实根内部（链接本身建在临时目录里，只在临时目录建/删，不碰真实 home）。
    const linkToHome = join(tempBase, 'link-to-home');
    const linkToDotDsh = join(tempBase, 'link-to-dsh');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    symlinkSync(home, linkToHome, linkType);
    symlinkSync(join(home, '.dsh'), linkToDotDsh, linkType);
    assert.match(isolatedDebugHomeProblem(linkToHome, {}), /真实用户数据根/, '符号链接指向真实根本身必须拒绝');
    assert.match(isolatedDebugHomeProblem(join(linkToHome, 'nonexistent-subdir-n1'), {}), /真实用户数据根/, '链接指向真实根、子目录尚不存在也必须拒绝');
    assert.match(isolatedDebugHomeProblem(linkToDotDsh, {}), /真实用户数据根/, '符号链接指向真实 .dsh 必须拒绝');
    assert.match(isolatedDebugHomeProblem(join(linkToHome, 'deep-sub'), {}), /真实用户数据根/, '链接下再进子目录也必须拒绝');
    // 悬空符号链接（指向真实根内不存在的子目录）：POSIX symlink 支持悬空目标；Windows 目录符号链接/普通链接
    // 需要特权，建不了时跳过悬空这一支，用上面的「真实根链接 + 不存在尾段」覆盖同一条代码路径。
    if (process.platform !== 'win32') {
      const dangling = join(tempBase, 'dangling-to-home-sub');
      symlinkSync(join(home, 'dangling-nonexistent-subdir'), dangling);
      assert.match(isolatedDebugHomeProblem(dangling, {}), /真实用户数据根/, '悬空链接指向真实根内目录必须拒绝');
    }

    // 正例：临时根下的独立子目录、以及指向临时隔离目录的符号链接（不指向真实数据目录）允许。
    const goodDir = join(tempBase, 'iso-home');
    mkdirSync(goodDir, { recursive: true });
    const goodLink = join(tempBase, 'link-to-good');
    symlinkSync(goodDir, goodLink, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(isolatedDebugHomeProblem(goodDir, {}), null);
    assert.equal(isolatedDebugHomeProblem(goodLink, {}), null);

    // 组合门与五工具 gate 同步收紧（不只 isolatedDebugHomeProblem 单函数拒绝）。
    const gateBase = { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_OPENOCD_PATH: process.execPath };
    assert.equal(debugOpenOcdEnabled({ ...gateBase, SKYLIGHT_HOME: linkToHome }), false);
    assert.equal(debugOpenOcdEnabled({ ...gateBase, SKYLIGHT_HOME: join(home, 'sub') }), false);
    assert.match(debugGateProblem({ env: gateBase, flag: 'SKYLIGHT_DEBUG_OPENOCD', home: join(linkToHome, 'sub') }), /真实用户数据根/);
  } finally {
    rmSync(tempBase, { recursive: true, force: true });
  }
});

function sep() { return process.platform === 'win32' ? '\\' : '/'; }

test('v1.3 清理：共享 DebugSession 保留，旧 D1 模拟适配器已删除', () => {
  assert.equal(existsSync(join(ROOT, 'host/debug-session.js')), true, '五工具共享 DebugSession 保留');
  assert.equal(existsSync(join(ROOT, 'host/debug-sim-adapter.js')), false, '旧 D1 模拟适配器已删除');
  assert.equal(existsSync(join(ROOT, 'host/debug-process-adapter.js')), true, '通用假进程适配器仅隔离测试，不是窗口入口');
});

test('v1.3 清理：窗口/壳/代理源码不含旧调试入口名（防回归）', () => {
  const legacyNames = ['sim.debug', 'debug.openocd', 'SKYLIGHT_DEBUG_SIM', 'SKYLIGHT_DEBUG_OPENOCD'];
  const files = [...sourceFilesOf('mcp')];
  assert.ok(files.length > 0);
  const offenders = [];
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const name of legacyNames) {
      if (text.includes(name)) offenders.push(`${file}: ${name}`);
    }
  }
  assert.deepEqual(offenders, [], `窗口/壳/代理不得重新出现旧调试入口名：${offenders.join(', ')}`);
});
