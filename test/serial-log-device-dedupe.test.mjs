import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogDeviceStore } from '../client-src/model/serial-log-device-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { DEVICE_STORAGE_KEY } from '../client-src/lib/settings-constants.js';

// 截图里的那台设备：Host 实测 2026-12-14 只报了一个会话，`stableId` 是下面这个，
// 而老记录只剩端口，于是设备管理出现过 `COM20 / COM20` 两行。
const STABLE_ID = 'USB\\VID_303A&PID_1001&MI_00\\7&1B84EADD&0&0000';
const STABLE_KEY = `serial:${STABLE_ID}`;
const PROJECT = 'C:/work/a';
const LINE = Object.freeze({ text: 'boot', hostTime: null, source: null, kind: null });

function createStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    writes,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      writes.push(key);
      map.set(key, String(value));
    },
    removeItem: (key) => map.delete(key),
  };
}

function serialEntry(overrides = {}) {
  return {
    transport: 'serial',
    path: 'COM20',
    baudRate: 115200,
    kind: 'native',
    presencePolicy: 'strict',
    ...overrides,
  };
}

/** 老记录：只有端口，没有稳定 ID（老版本就是这么落盘的）。 */
function looseEntry(overrides = {}) {
  return {
    key: 'serial:COM20',
    ...serialEntry({ stableId: '', label: 'COM20', deviceLabel: '', projectKey: PROJECT, lastUsedAt: 100, createdAt: 40 }),
    ...overrides,
  };
}

function stableEntry(overrides = {}) {
  return {
    key: STABLE_KEY,
    ...serialEntry({
      stableId: STABLE_ID,
      label: 'COM20',
      name: 'CP2102',
      deviceLabel: 'CP2102',
      projectKey: PROJECT,
      dshSessionId: 'serial-log-1',
      presencePolicy: 'intermittent',
      lastUsedAt: 200,
      createdAt: 120,
    }),
    ...overrides,
  };
}

function deviceWrites(storage) {
  return storage.writes.filter((key) => key === DEVICE_STORAGE_KEY).length;
}

/**
 * 设备管理是快照上的 `reusableDevices` 投影；这里走真实的 SerialLogModel，
 * 断言的是界面拿到的那一份，而不是 store 的中间态。
 */
function createModel(overrides = {}) {
  const portModel = {
    getSnapshot: () => ({
      status: 'ready',
      ports: [],
      error: null,
      selectedStableId: null,
      lastUpdated: null,
    }),
    subscribe: () => () => {},
    refresh: () => {},
  };
  return new SerialLogModel({
    portModel,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    transport: {
      rpc: async () => ({ ok: false, error: { code: 'transport/not-connected', message: 'test seam' } }),
      events: () => ({ socket: { addEventListener() {}, close() {} }, close() {} }),
      stream: () => ({ socket: { addEventListener() {}, close() {} }, close() {} }),
    },
    settingsStore: new SerialLogSettingsStore(createStorage()),
    historyStore: new SerialLogHistoryStore(createStorage()),
    now: () => 1000,
    ...overrides,
  });
}

test('同一台设备的「端口身份」与「稳定 ID 身份」加载时并成一行，字段取较新', () => {
  const storage = createStorage({
    [DEVICE_STORAGE_KEY]: JSON.stringify([
      stableEntry(),
      looseEntry({ baudRate: 9600 }),
    ]),
  });
  const model = createModel({
    projectKey: PROJECT,
    deviceStore: new SerialLogDeviceStore(storage),
  });

  const devices = model.getSnapshot().reusableDevices;
  assert.equal(devices.length, 1, '设备管理里同一台物理设备只能有一行');
  assert.equal(devices[0].key, STABLE_KEY, '保留能重新连上的稳定 ID 身份');
  assert.equal(devices[0].stableId, STABLE_ID);
  assert.equal(devices[0].path, 'COM20');
  assert.equal(devices[0].currentPath, 'COM20');
  assert.equal(devices[0].lastUsedAt, 200, 'lastUsedAt 取较新的一次连接');
  assert.equal(devices[0].createdAt, 40, 'createdAt 取最早的一次出现');
  assert.equal(devices[0].baudRate, 115200, '串口参数跟稳定 ID 那条走');
  assert.equal(devices[0].presencePolicy, 'intermittent');
  assert.equal(devices[0].name, 'CP2102', '显示字段取较全的那条');
  assert.equal(devices[0].deviceLabel, 'CP2102');

  model.dispose();
});

test('迁移幂等：并完写回一次，之后的加载既不再写也不再出现两条', () => {
  const storage = createStorage({
    [DEVICE_STORAGE_KEY]: JSON.stringify([stableEntry(), looseEntry()]),
  });

  const first = new SerialLogDeviceStore(storage);
  assert.deepEqual(first.list().map((entry) => entry.key), [STABLE_KEY]);
  assert.equal(deviceWrites(storage), 1, '迁移只写回一次');
  assert.deepEqual(
    JSON.parse(storage.getItem(DEVICE_STORAGE_KEY)).map((entry) => entry.key),
    [STABLE_KEY],
    '写回之后存储里不能再留着旧 key',
  );

  const second = new SerialLogDeviceStore(storage);
  assert.deepEqual(second.list(), first.list(), '再加载结果一致');
  assert.equal(deviceWrites(storage), 1, '已无可并的记录时不再写');
  second.load();
  second.load();
  assert.equal(deviceWrites(storage), 1, '重复 load 也幂等');
  assert.deepEqual(second.list(), first.list());

  // 本来就没有重复的存储：迁移是纯读，不能改写用户数据。
  const clean = createStorage({ [DEVICE_STORAGE_KEY]: JSON.stringify([stableEntry()]) });
  const untouched = new SerialLogDeviceStore(clean);
  assert.deepEqual(untouched.list().map((entry) => entry.key), [STABLE_KEY]);
  assert.equal(deviceWrites(clean), 0, '没有重复就不写回');
});

test('运行期先报端口、后报稳定 ID，也只留一行（remember 当场归并）', () => {
  const store = new SerialLogDeviceStore(createStorage());
  store.remember(looseEntry({ lastUsedAt: 100 }));
  store.remember(stableEntry({ lastUsedAt: 200 }));

  assert.deepEqual(store.list().map((entry) => entry.key), [STABLE_KEY]);
  assert.equal(store.list()[0].lastUsedAt, 200);

  // 反过来（先稳定 ID、后只有端口）同样并进稳定 ID 那条，并把较新的显示字段带过去。
  const reverse = new SerialLogDeviceStore(createStorage());
  reverse.remember(stableEntry({ lastUsedAt: 100, name: 'CP2102' }));
  reverse.remember(looseEntry({ lastUsedAt: 200, stableId: '', name: '', deviceLabel: 'CP2102 USB' }));

  assert.deepEqual(reverse.list().map((entry) => entry.key), [STABLE_KEY]);
  assert.equal(reverse.list()[0].lastUsedAt, 200);
  assert.equal(reverse.list()[0].deviceLabel, 'CP2102 USB', '较新一次看到的显示字段要带过去');
});

test('历史里同一端口的新旧两条记录，设备管理也只出一行', () => {
  const historyStore = new SerialLogHistoryStore(createStorage());
  historyStore.remember({
    key: 'serial:COM20',
    ...serialEntry({ stableId: '', projectKey: PROJECT, lastSessionId: 's-old', lastUsedAt: 100 }),
    lines: [LINE],
  });
  historyStore.remember({
    key: STABLE_KEY,
    ...serialEntry({ stableId: STABLE_ID, projectKey: PROJECT, lastSessionId: 's-new', lastUsedAt: 200 }),
    lines: [LINE],
  });
  const model = createModel({
    projectKey: PROJECT,
    historyStore,
    deviceStore: new SerialLogDeviceStore(createStorage()),
  });

  const devices = model.getSnapshot().reusableDevices;
  assert.equal(devices.length, 1, '从历史补种时也不能补出两条');
  assert.equal(devices[0].key, STABLE_KEY);
  assert.equal(devices[0].lastUsedAt, 200);

  model.dispose();
});

test('不同端口、不同稳定 ID、不同项目归属都不并；SSH 条目原样保留', () => {
  const storage = createStorage({
    [DEVICE_STORAGE_KEY]: JSON.stringify([
      // 同端口的一对：唯一的合法归并。
      looseEntry(),
      stableEntry(),
      // 另一个端口：不许因为"都有端口"就被选错对象。
      { key: 'serial:COM21', ...serialEntry({ path: 'COM21', stableId: '', lastUsedAt: 5 }) },
      // 同端口、稳定 ID 不同：可能是换了芯片，按现有语义各留一条，不猜。
      { key: 'serial:USB\\VID_10C4&PID_EA60\\A', ...serialEntry({ path: 'COM30', stableId: 'USB\\VID_10C4&PID_EA60\\A', lastUsedAt: 30 }) },
      { key: 'serial:USB\\VID_10C4&PID_EA60\\B', ...serialEntry({ path: 'COM30', stableId: 'USB\\VID_10C4&PID_EA60\\B', lastUsedAt: 25 }) },
      // 同端口、一边带稳定 ID、但属于另一个项目：并了会让那个项目的列表凭空少一条。
      { key: 'serial:USB\\VID_1A86&PID_7523\\P', ...serialEntry({ path: 'COM40', stableId: 'USB\\VID_1A86&PID_7523\\P', projectKey: 'C:/work/b', lastUsedAt: 20 }) },
      { key: 'serial:COM40', ...serialEntry({ path: 'COM40', stableId: '', projectKey: PROJECT, lastUsedAt: 15 }) },
      // 同端口还挂着另一个稳定 ID（换过设备）时，无稳定 ID 那条到底属于谁不可知：整组不猜。
      { key: 'serial:COM50', ...serialEntry({ path: 'COM50', stableId: '', lastUsedAt: 5 }) },
      { key: 'serial:USB\\VID_1111&PID_0001\\P', ...serialEntry({ path: 'COM50', stableId: 'USB\\VID_1111&PID_0001\\P', lastUsedAt: 8 }) },
      { key: 'serial:USB\\VID_2222&PID_0002\\Q', ...serialEntry({ path: 'COM50', stableId: 'USB\\VID_2222&PID_0002\\Q', lastUsedAt: 9 }) },
      // SSH 走自己的 key 规则，与端口无关，一条都不能被归并。
      { key: 'ssh:profile-1:u@h:22', transport: 'ssh', host: 'h', user: 'u', port: 22, profileId: 'profile-1', labels: '', projectKey: PROJECT, lastUsedAt: 40 },
      { key: 'ssh:profile-2:u@h:22', transport: 'ssh', host: 'h', user: 'u', port: 22, profileId: 'profile-2', projectKey: PROJECT, lastUsedAt: 40 },
    ]),
  });

  const store = new SerialLogDeviceStore(storage);
  assert.deepEqual(
    store.list().map((entry) => entry.key).sort(),
    [
      STABLE_KEY,
      'serial:COM21',
      'serial:USB\\VID_10C4&PID_EA60\\A',
      'serial:USB\\VID_10C4&PID_EA60\\B',
      'serial:USB\\VID_1A86&PID_7523\\P',
      'serial:COM40',
      'serial:COM50',
      'serial:USB\\VID_1111&PID_0001\\P',
      'serial:USB\\VID_2222&PID_0002\\Q',
      'ssh:profile-1:u@h:22',
      'ssh:profile-2:u@h:22',
    ].sort(),
  );
});

test('删除归并后的设备：两种旧 key 都消失，重载也不会回来', async () => {
  const storage = createStorage({
    [DEVICE_STORAGE_KEY]: JSON.stringify([stableEntry(), looseEntry()]),
  });
  const historyStore = new SerialLogHistoryStore(createStorage());
  historyStore.remember({
    key: 'serial:COM20',
    ...serialEntry({ stableId: '', projectKey: PROJECT, lastSessionId: 's-old', lastUsedAt: 100 }),
    lines: [LINE],
  });

  const model = createModel({
    projectKey: PROJECT,
    historyStore,
    deviceStore: new SerialLogDeviceStore(storage),
  });
  assert.equal(model.getSnapshot().reusableDevices.length, 1);

  const result = await model.deleteDeviceRecord(model.getSnapshot().reusableDevices[0].key);
  assert.equal(result.ok, true);
  assert.deepEqual(model.getSnapshot().reusableDevices, []);
  assert.deepEqual(
    JSON.parse(storage.getItem(DEVICE_STORAGE_KEY)),
    [],
    '删的是整台设备：旧端口 key 不能留在存储里变成幽灵',
  );
  model.dispose();

  // 删完再开一次面板：迁移与历史补种都不能把设备补回来。
  const reloaded = createModel({
    projectKey: PROJECT,
    historyStore,
    deviceStore: new SerialLogDeviceStore(storage),
  });
  assert.deepEqual(reloaded.getSnapshot().reusableDevices, []);
  reloaded.dispose();
});
