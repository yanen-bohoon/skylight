import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entryVisible, normalizeScopeLevel } from '../host/project-scope.js';
import { ClientRegistry } from '../host/client-registry.js';
import { SETTINGS_DEFAULTS } from '../client-src/lib/settings-constants.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';

/**
 * U45 作用域语义（壳 vs 挂件）。
 *
 * 实测缺陷：壳拿 root 令牌，`sessions.list` 回的 `projectKey` 恒为 `null`；而挂件默认
 * `scopeLevel:'project'`，`#visibleInScope` 在 project 级且项目未知时把所有会话藏起来——于是
 * **动作名修好、会话也真的在列表里，面板仍然全空**。
 *
 * 设计选择：壳的**缺省**作用域是 `global`（这一整台主机 = 壳的全部视野），但 `project` 的
 * 隔离规则一个字不改：项目级 + 未知项目 = 什么都不可见，项目级 + 已知项目 = 只见本项目。
 * 这两条都在这里锁住，防止有人为了"让面板有东西"去放宽 `#visibleInScope`。
 */

/** 一个只够 `SerialLogModel` 构造与 `refreshSessions` 的最小门面。 */
function harness({ scopeLevel, sessions, projectKey = null }) {
  const portModel = {
    getSnapshot: () => ({ status: 'ready', ports: [] }),
    subscribe: () => () => {},
    refresh: async () => {},
  };
  const storage = {
    value: scopeLevel === undefined ? null : JSON.stringify({ scopeLevel }),
    getItem() { return this.value; },
    setItem(_key, next) { this.value = next; },
  };
  const listRequests = [];
  const model = new SerialLogModel({
    portModel,
    settingsStore: new SerialLogSettingsStore(storage, { defaults: { scopeLevel } }),
    // 假主机：root 令牌下 `projectKey` 恒为 null（与真主机同形）。
    listSessions: async (request) => {
      listRequests.push({ ...request });
      return { ok: true, value: { projectKey, sessions } };
    },
    openSession: async () => ({ ok: false, error: { code: 'x', message: 'x' } }),
    closeSession: async () => ({ ok: true, value: { closed: true } }),
    transport: {
      rpc: async () => ({ ok: true, value: {} }),
      events: () => ({ socket: null, reset: Promise.resolve(null) }),
      stream: () => ({ socket: null }),
    },
  });
  return { model, listRequests, storage };
}

const AGENT_SESSION = Object.freeze({
  id: 'ssh-u45',
  sessionType: 'ssh',
  transport: 'ssh',
  terminal: true,
  name: 'u45-mac',
  project: 'uncategorized',
  agent: 'u45-agent',
  openedBy: 'agent',
  openedAt: 1,
  state: 'connected',
  cols: 80,
  rows: 24,
  host: '127.0.0.1',
  user: 'a001',
  port: 12222,
});

const idsOf = (snapshot) => snapshot.sessions.map((session) => session.id);

test('U45 scope: the panel default stays project; the shell default is global', () => {
  assert.equal(SETTINGS_DEFAULTS.scopeLevel, 'project', '挂件默认必须还是 project');
  const plugin = new SerialLogSettingsStore(null);
  assert.equal(plugin.load().scopeLevel, 'project');
  const shellStore = new SerialLogSettingsStore(null, { defaults: { scopeLevel: 'global' } });
  const shell = shellStore.load();
  assert.equal(shell.scopeLevel, 'global');
  // 只是缺省值：同一份 store 的其它键不变。
  assert.equal(shell.defaultBaudRate, SETTINGS_DEFAULTS.defaultBaudRate);
});

test('U45 scope: the shell store starts from its own defaults without a storage', () => {
  const shellStore = new SerialLogSettingsStore(undefined, { defaults: { scopeLevel: 'global' } });
  const shell = shellStore.load();
  assert.equal(shell.scopeLevel, 'global');
  assert.equal(shell.defaultBaudRate, SETTINGS_DEFAULTS.defaultBaudRate);
});

test('U45 scope: an unknown scopeLevel stored by an older build still falls back to the documented default', () => {
  const storage = {
    value: JSON.stringify({ scopeLevel: 'nonsense' }),
    getItem() { return this.value; },
    setItem() {},
  };
  const store = new SerialLogSettingsStore(storage, { defaults: { scopeLevel: 'global' } });
  assert.equal(store.load().scopeLevel, 'global', '非法值被拒，落到缺省值（壳是 global）');
  // 真正管可见性的归一化只有一处：未知级别绝不是最宽的那个。
  assert.equal(normalizeScopeLevel('nonsense'), 'project');
});

test('U45 scope: a user-saved scopeLevel still wins over the shell default', () => {
  const storage = {
    value: JSON.stringify({ scopeLevel: 'project' }),
    getItem() { return this.value; },
    setItem() {},
  };
  const store = new SerialLogSettingsStore(storage, { defaults: { scopeLevel: 'global' } });
  store.load();
  assert.equal(store.get().scopeLevel, 'project');
  assert.equal(store.getSources().scopeLevel, 'user');
});

test('U45 scope: shell (global) shows the agent session that project level with no key must hide', async () => {
  const shell = harness({ scopeLevel: 'global', sessions: [AGENT_SESSION] });
  await shell.model.refreshSessions();
  assert.deepEqual(idsOf(shell.model.getSnapshot()), ['ssh-u45'], '壳（global）必须看得到 agent 开的会话');
  // 全局不回落到"猜一个项目"：提示里明确说 global。
  assert.deepEqual(shell.listRequests[0], { scopeLevel: 'global' });

  // 同一条会话在 project 级、项目未知时仍然不可见——隔离规则没有被放宽。
  const plugin = harness({ scopeLevel: 'project', sessions: [AGENT_SESSION] });
  await plugin.model.refreshSessions();
  assert.deepEqual(idsOf(plugin.model.getSnapshot()), [], 'project 级 + 项目未知：什么都不许可见');
});

test('U45 scope: project level stays isolated once a project key is known', async () => {
  // 真主机在项目级令牌下只回本项目那一条，并把这个键报回来；模型再按它逐条判定。
  const mine = { ...AGENT_SESSION, id: 'ssh-mine', project: 'project-a' };
  const plugin = harness({ scopeLevel: 'project', sessions: [mine], projectKey: 'project-a' });
  await plugin.model.refreshSessions();
  assert.deepEqual(idsOf(plugin.model.getSnapshot()), ['ssh-mine'], '项目级只见本项目');
  assert.equal(plugin.listRequests[0].scopeLevel, 'project', '挂件照旧按 project 级发请求');

  // 别的项目的那一条即使出现在回答里也进不来：模型和接缝共用同一个判据。
  // （面板吃的是 `session/list` 的旧形状，项目键是每条上的 `projectKey`。）
  const theirs = { ...AGENT_SESSION, id: 'ssh-theirs', projectKey: 'project-b' };
  const mixed = harness({ scopeLevel: 'project', sessions: [mine, theirs], projectKey: 'project-a' });
  await mixed.model.refreshSessions();
  assert.deepEqual(idsOf(mixed.model.getSnapshot()), ['ssh-mine'], '别的项目的会话不许漏进来');
});

test('U45 scope: the isolation predicate itself is unchanged', () => {
  // 主机侧判据（`entryVisible`）：未知项目绝不等于"所有项目"，缺省键落在未分类，不是通配。
  const unknown = { level: 'project', projectKey: null };
  assert.equal(entryVisible({ projectKey: 'project-b' }, unknown), false, '项目级 + 未知项目必须拒绝');
  assert.equal(entryVisible({ projectKey: 'project-b' }, { level: 'project', projectKey: 'project-a' }), false);
  assert.equal(entryVisible({ projectKey: 'project-a' }, { level: 'project', projectKey: 'project-a' }), true);
  assert.equal(entryVisible({ projectKey: 'project-b' }, { level: 'global' }), true);
  // 既有设计：没声明项目的记录落在"未分类"，它不等于未分类时不可见。
  assert.equal(entryVisible({ projectKey: 'project-a' }, { level: 'project', projectKey: 'uncategorized' }), false);
  assert.equal(entryVisible({}, { level: 'project', projectKey: 'uncategorized' }), true);
  assert.equal(normalizeScopeLevel('nonsense'), 'project', '未知级别绝不是最宽的那个');
  // 根令牌在主机侧解出来就是 global：壳看到整台主机是授权结论，不是面板特批。
  assert.deepEqual(new ClientRegistry({ rootToken: 'a'.repeat(43) }).scopeOf('a'.repeat(43)), { level: 'global' });
});
