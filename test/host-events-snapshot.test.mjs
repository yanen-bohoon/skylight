import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMainHost } from '../app/main.mjs';
import { GLOBAL_SCOPE } from '../host/project-scope.js';

/**
 * `/events` 首帧 `sessions.reset` 的投影来源（2026-12-14 端到端验收抓到的事故）。
 *
 * 事故：组合根用 `new HostEvents({ now })` 的**默认** snapshot——永远是空机。壳的会话树只读
 * reset，于是 MCP 开出的会话在面板上一律不见；同一时刻 `sessions.list` 却能列出它。
 *
 * 这一组只钉两件事：
 *   ① 组合根真的把「按 scope 取会话投影」接上了（不是默认空机）；
 *   ② `scope` 从订阅方一路传到服务，项目级订阅者拿到的是自己的项目，root（global）拿到全部。
 */

/** 一条会话投影（字段够用即可：snapshot 只补 `active`，不改别的）。 */
const row = (id, overrides = {}) => ({
  id,
  sessionType: 'serial',
  name: id,
  project: 'C:\\projects\\demo',
  state: 'open',
  active: false,
  ...overrides,
});

async function bootHost(t, sessions, debugTools = null) {
  const root = await mkdtemp(join(tmpdir(), 'events-snapshot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const host = await createMainHost({
    directory: root,
    dataDir: join(root, 'data'),
    logsDir: join(root, 'logs'),
    shellMode: 'never',
    // 只换服务：事件的 snapshot 读的就是 `wired.sessions`（生产的 SerialLogService 同一接口）。
    services: () => ({ sessions, ...(debugTools === null ? {} : { debugTools }), unavailable: [] }),
    migrate: async () => ({ skipped: true, warnings: [] }),
    launcherMigration: null,
    acquire: async () => ({ ok: true, mode: 'spawn', pid: 1 }),
    listen: async () => ({ url: 'http://127.0.0.1:9', close: async () => {} }),
    spawnShell: () => assert.fail('--shell=never 不许起壳'),
    warn: () => {},
  });
  t.after(() => host.dispose());
  return host;
}

test('reset: the composition root lists sessions scoped to the subscriber, with active merged', async (t) => {
  const seenScopes = [];
  const sessions = {
    listSessions({ scope }) {
      seenScopes.push(scope);
      return [row('serial-log-2', { name: '间歇COM20' }), row('serial-log-3')];
    },
    activeSessions: { current: () => 'serial-log-2' },
  };
  const host = await bootHost(t, sessions);

  const [reset, ...rest] = host.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.equal(rest.length, 0);
  assert.equal(reset.type, 'sessions.reset');
  assert.equal(reset.data.projectKey, null, 'global 的 reset 不报项目键');
  assert.deepEqual(reset.data.sessions.map((entry) => entry.id), ['serial-log-2', 'serial-log-3']);
  assert.equal(reset.data.sessions[0].active, true, '活动会话由组合根的活动表补上');
  assert.equal(reset.data.sessions[1].active, false);
  assert.equal(reset.data.sessions[0].name, '间歇COM20', '名字随投影原样进首帧');
  assert.deepEqual(seenScopes, [GLOBAL_SCOPE], 'snapshot 收到订阅方的 scope，不是自己在猜');
});

test('reset: a project subscriber gets its own scope and key, never the global projection', async (t) => {
  const seenScopes = [];
  const sessions = {
    listSessions({ scope }) {
      seenScopes.push(scope);
      return [row('serial-log-9')];
    },
    activeSessions: { current: () => null },
  };
  const host = await bootHost(t, sessions);

  const projectScope = { level: 'project', projectKey: 'C:\\projects\\other' };
  const [reset] = host.events.subscribe({ scope: projectScope });
  assert.equal(reset.data.projectKey, 'C:\\projects\\other');
  assert.deepEqual(seenScopes, [projectScope]);
});

test('reset: with no services wired the first frame is an honest empty machine', async (t) => {
  const host = await bootHost(t, null);
  const [reset] = host.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.deepEqual(reset.data.sessions, []);
  assert.equal(reset.data.projectKey, null);
});

test('reset: composition root carries debug observation projection for the subscriber scope', async (t) => {
  const seenDebugScopes = [];
  const sessions = {
    listSessions: () => [],
    activeSessions: { current: () => null },
  };
  const observation = (sessionId, projectKey) => ({
    sessionId,
    devSessionId: sessionId,
    channelId: `${sessionId}:debug`,
    projectKey,
    deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
    probeRef: 'usb-jtag:CC:68:C7:8D:B4:0C',
    state: 'open',
    generation: 1,
    cpu: { state: 'halted', halted: true },
    cpuHalted: true,
    link: { state: 'online' },
    occupancy: 'busy',
    agent: 'agent-alpha',
    owner: { actor: 'agent', agent: 'agent-alpha' },
    openedAt: 1000,
  });
  const debugTools = {
    listSessionObservations({ scope }) {
      seenDebugScopes.push(scope);
      const rows = [observation('dbg-a', 'p1'), observation('dbg-b', 'p2')];
      return scope.level === 'global' ? rows : rows.filter((row) => row.projectKey === scope.projectKey);
    },
  };
  const host = await bootHost(t, sessions, debugTools);

  const [globalReset] = host.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.equal(globalReset.type, 'sessions.reset');
  assert.deepEqual(globalReset.data.debugSessions.map((row) => row.sessionId), ['dbg-a', 'dbg-b']);
  assert.deepEqual(globalReset.data.sessions.map((row) => row.id), ['dbg-a', 'dbg-b']);
  assert.equal(globalReset.data.sessions.every((row) => row.sessionType === 'debug'), true);

  const projectScope = { level: 'project', projectKey: 'p1' };
  const [projectReset] = host.events.subscribe({ scope: projectScope });
  assert.deepEqual(projectReset.data.debugSessions.map((row) => row.sessionId), ['dbg-a']);
  assert.deepEqual(projectReset.data.sessions.map((row) => row.id), ['dbg-a']);
  assert.deepEqual(seenDebugScopes, [GLOBAL_SCOPE, projectScope], 'debug 观测与 sessions 使用同一个订阅 scope');
});

test('reset: legacy services without debug observation keep the three-key reset shape', async (t) => {
  const sessions = { listSessions: () => [], activeSessions: { current: () => null } };
  const host = await bootHost(t, sessions);
  const [reset] = host.events.subscribe({ scope: GLOBAL_SCOPE });
  assert.deepEqual(Object.keys(reset.data).sort(), ['head', 'projectKey', 'sessions']);
  assert.equal('debugSessions' in reset.data, false);
});
