import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';
import { PortListModel } from '../client-src/model/port-list-model.js';

const SETTINGS_KEY = 'dsh.serial-log.settings.v1';

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value));
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map),
  };
}

test('SerialLogSettingsStore: loads defaults without storage', () => {
  const store = new SerialLogSettingsStore(createStorage());

  store.load();

  assert.equal(store.get().maxLines, 100000);
  assert.equal(store.get().defaultBaudRate, 115200);
  assert.deepEqual(store.getErrors(), []);
});

test('SerialLogSettingsStore: invalid stored values fall back and report field errors', () => {
  const store = new SerialLogSettingsStore(
    createStorage({ [SETTINGS_KEY]: JSON.stringify({ maxLines: -5 }) }),
  );

  store.load();

  assert.equal(store.get().maxLines, 100000);
  assert.ok(
    store.getErrors().some((error) => error.field === 'maxLines'),
    `expected a maxLines field error, got ${JSON.stringify(store.getErrors())}`,
  );
});

test('SerialLogHistoryStore: newest first, deduped by key, capped at the history limit', () => {
  const storage = createStorage();
  const store = new SerialLogHistoryStore(storage);

  for (let index = 0; index < 60; index++) {
    store.remember({ key: `k${index}`, path: `COM${index}`, baudRate: 115200 });
  }
  store.remember({ key: 'k34', path: 'COM99', baudRate: 9600 });

  assert.equal(store.list().length, 50);
  assert.equal(store.list()[0].key, 'k34');
  assert.equal(store.list()[0].path, 'COM99');
});

test('SerialLogHistoryStore: clear drops entries and persists the empty list', () => {
  const storage = createStorage();
  const store = new SerialLogHistoryStore(storage);
  store.remember({ key: 'k1', path: 'COM7', baudRate: 115200 });

  store.clear();

  assert.deepEqual(store.list(), []);
  assert.equal(storage.getItem('dsh.serial-log.session-history.v1'), '[]');
});

test('PortListModel: refresh publishes ports and select keeps the chosen stable id', async () => {
  const model = new PortListModel(async () => ({
    ok: true,
    value: { ports: [{ path: 'COM7', kind: 'native', stableId: 's7' }] },
  }));

  await model.refresh();

  assert.equal(model.getSnapshot().status, 'ready');
  assert.equal(model.getSnapshot().ports.length, 1);
  assert.equal(model.getSnapshot().ports[0].path, 'COM7');

  model.select('s7');
  assert.equal(model.getSnapshot().selectedStableId, 's7');

  model.dispose();
});

test('SerialLogSettingsStore: a defaults patch (shell → scopeLevel global) only fills missing keys', () => {
  // 壳没有 DSH 项目绑定：默认作用域从 global 起步，否则项目级 + projectKey 未知会把整张列表藏掉。
  const shell = new SerialLogSettingsStore(createStorage(), { scopeLevel: 'global' });
  shell.load();
  assert.equal(shell.get().scopeLevel, 'global');
  assert.equal(shell.getSources().scopeLevel, 'missing', '用户没表态：来源仍是 missing，不是「用户设了 global」');
  assert.equal(shell.get().maxLines, 100000, '其它默认值不受补丁影响');

  // 存过别项设置（JSON 存在但没写 scopeLevel）：缺失的 scopeLevel 仍要拿到补丁的 global。
  // load 的 JSON 分支曾从 SETTINGS_DEFAULTS 起步，把补丁整个丢掉 → 壳落回 project：没有
  // projectKey 的壳会把所有会话 #visibleInScope 藏掉，树看得到但点行没反应。
  const partial = new SerialLogSettingsStore(
    createStorage({ [SETTINGS_KEY]: JSON.stringify({ showTimestamps: true }) }),
    { scopeLevel: 'global' },
  );
  partial.load();
  assert.equal(partial.get().scopeLevel, 'global');
  assert.equal(partial.getSources().scopeLevel, 'missing');
  assert.equal(partial.get().showTimestamps, true);

  // 用户显式存过 project：存储值仍然优先（补丁只是默认值）。
  const explicit = new SerialLogSettingsStore(
    createStorage({ [SETTINGS_KEY]: JSON.stringify({ scopeLevel: 'project' }) }),
    { scopeLevel: 'global' },
  );
  explicit.load();
  assert.equal(explicit.get().scopeLevel, 'project');
  assert.equal(explicit.getSources().scopeLevel, 'user');
});
