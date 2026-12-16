/**
 * 第二轮复核 · 必改 1（A4 保留天数真实链路）自写探针。
 *
 * 只走真实链路：localStorage 设置 → SerialLogSettingsStore → SerialLogModel
 * → logs/prune 的 days → 真实 createSerialLogRpcHandler → 真实 SerialLogArchive。
 * 在 RPC 边界抄一份 payload（界面真正发出去的东西），在 archive.prune 入口抄一份
 * Host 真正收到的 days，再核对磁盘目录清单。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const { SerialLogModel } = await import(`${WS}/client-src/model/serial-log-model.js`);
const { SerialLogSettingsStore } = await import(`${WS}/client-src/model/serial-log-settings-store.js`);
const { SerialLogDeletedLedger } = await import(`${WS}/client-src/model/serial-log-deleted-ledger.js`);
const { SETTINGS_STORAGE_KEY } = await import(`${WS}/client-src/lib/settings-constants.js`);
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-rev-a4';

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rev2-a4-${label}-`));
}

function storageOf(initial = {}, { throwOnGet = false } = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) {
      if (throwOnGet) throw new Error('storage blocked (simulated)');
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(key); },
    clear() { map.clear(); },
    dump: () => Object.fromEntries(map),
  };
}

async function seed(archive, { sessionId, closedAt, records = 1 }) {
  const directory = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  let body = '';
  for (let i = 1; i <= records; i += 1) {
    body += `${JSON.stringify({ t: NOW + i, s: 'rx', x: `line-${i}\n` })}\n`;
  }
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW, closedAt,
  })}\n`, 'utf8');
  return directory;
}

function dirsOf(archive) {
  try {
    return fs.readdirSync(archive.projectDirectory(PROJECT)).sort();
  } catch {
    return [];
  }
}

/** 真实 RPC + 真实模型；sent/hostSeen 分别抄 RPC 出参与 archive.prune 入参。 */
function boot({ archive, storage }) {
  const sent = [];
  const hostSeen = [];
  const originalPrune = archive.prune.bind(archive);
  archive.prune = async (options) => {
    hostSeen.push({ ...options, activeSessionIds: [...(options?.activeSessionIds ?? [])] });
    return originalPrune(options);
  };
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: (sessionId) => (sessionId === 'ds-rev' ? PROJECT : null),
  });
  const model = new SerialLogModel({
    portModel: {
      getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
      subscribe: () => () => {},
      refresh: async () => {},
    },
    dshSessionId: 'ds-rev',
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: (payload) => handler('logs/sessions', payload, undefined, undefined),
    pruneLogs: (payload) => { sent.push({ ...payload }); return handler('logs/prune', payload, undefined, undefined); },
    readLogPage: (payload) => handler('logs/read', payload, undefined, undefined),
    logSettings: (payload) => handler('logs/settings', payload, undefined, undefined),
  });
  return { model, sent, hostSeen };
}

async function waitIdle(model, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const snap = model.getSnapshot().historyBrowser;
    if (snap.prune !== null && snap.pruneRunning === false) {
      // 台账链是异步的，再多给几拍
      for (let i = 0; i < 8; i += 1) await new Promise(r => setTimeout(r, 5));
      return snap;
    }
    if (Date.now() - start > timeoutMs) return snap;
    await new Promise(r => setTimeout(r, 5));
  }
}

function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

/* ───────── 场景 1：界面 0 / Host 构造 3，含「不带 days」对照 ───────── */
async function scenario1() {
  console.log('\n=== 场景 1：界面设 0、Host 构造默认 3（5 天前目录必须保留）===');
  const root = tempRoot('s1');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
    await seed(archive, { sessionId: 'five-days', closedAt: NOW - 5 * DAY });
    await seed(archive, { sessionId: 'two-days', closedAt: NOW - 2 * DAY });
    await seed(archive, { sessionId: 'today', closedAt: NOW - 1000 });
    show('清理前目录', dirsOf(archive));

    // 1A：界面设置 0
    const a = boot({ archive, storage: storageOf({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: 0 }) }) });
    a.model.openHistoryBrowser();
    const snapA = await waitIdle(a.model);
    show('1A 界面读出的设置（snapshot.logRetentionDays）', a.model.getSnapshot().logRetentionDays);
    show('1A 界面发出的 payload', a.sent[0]);
    show('1A Host 收到的 days', a.hostSeen[0]?.days);
    show('1A Host 汇总', snapA.prune);
    show('1A 清理后目录', dirsOf(archive));
    console.log(`  [1A] 5 天前目录还在 = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'five-days'))}`);
    console.log(`  [1A] 2 天前目录还在 = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'two-days'))}`);
    console.log(`  [1A] 当天目录还在   = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'today'))}`);
    a.model.dispose();

    // 1B：对照——同一份磁盘、同一个 Host 构造值，只是「不带 days」
    const b = boot({ archive, storage: storageOf() });
    b.model.openHistoryBrowser();
    const snapB = await waitIdle(b.model);
    show('1B 界面发出的 payload（对照：存储里没有这项设置）', b.sent[0]);
    show('1B Host 收到的 days', b.hostSeen[0]?.days);
    show('1B Host 汇总', snapB.prune);
    console.log(`  [1B] 5 天前目录还在 = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'five-days'))}`);
    console.log(`  [1B] 2 天前目录还在 = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'two-days'))}`);
    b.model.dispose();
    console.log(`  [判定] 1A/1B 唯一差异是 payload 里有没有 days：`
      + `有 days=0 → deleted=${snapA.prune?.deleted}；无 days → deleted=${snapB.prune?.deleted}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────── 场景 2：界面设 1（2 天前删、当天留，逐个对账） ───────── */
async function scenario2() {
  console.log('\n=== 场景 2：界面设 1、Host 构造 30（只删超过 1 天的）===');
  const root = tempRoot('s2');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 30, compressOnClose: false });
    await seed(archive, { sessionId: 'two-days', closedAt: NOW - 2 * DAY });
    await seed(archive, { sessionId: 'today', closedAt: NOW - 1000 });
    await seed(archive, { sessionId: 'three-days', closedAt: NOW - 3 * DAY });
    const before = dirsOf(archive);
    show('清理前目录', before);

    const run = boot({ archive, storage: storageOf({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: 1 }) }) });
    run.model.openHistoryBrowser();
    const snap = await waitIdle(run.model);
    const after = dirsOf(archive);
    show('界面发出的 payload', run.sent[0]);
    show('Host 收到的 days', run.hostSeen[0]?.days);
    show('Host 汇总', snap.prune);
    show('清理后目录', after);
    const gone = before.filter(name => !after.includes(name));
    show('实际消失的目录', gone);
    console.log(`  [对账] deleted=${snap.prune?.deleted}，实际消失 ${gone.length} 个，逐个一致 = ${snap.prune?.deleted === gone.length}`);
    console.log(`  [对账] expired=${snap.prune?.expired} crashed=${snap.prune?.crashed} evicted=${snap.prune?.evicted}`);
    console.log(`  [对账] 当天目录还在 = ${after.includes('today')}`);
    run.model.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────── 场景 3：设置项读不到 → 是否不下发 days ───────── */
async function scenario3() {
  console.log('\n=== 场景 3：用户设置读不到（存储被清空 / 存储不可读 / 值非法）===');
  const cases = [
    { label: '3a 存储清空（从来没有保存过这项设置）', storage: () => storageOf() },
    {
      label: '3b 存储被清空后只剩别的键',
      storage: () => storageOf({ 'unrelated.key': 'x' }),
    },
    { label: '3c localStorage.getItem 抛异常（隐私模式/被禁）', storage: () => storageOf({}, { throwOnGet: true }) },
    {
      label: '3d 存的值非法（logRetentionDays 存成 "abc"）',
      storage: () => storageOf({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: 'abc' }) }),
    },
  ];
  for (const item of cases) {
    const root = tempRoot('s3');
    try {
      const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 30, compressOnClose: false });
      await seed(archive, { sessionId: 'five-days', closedAt: NOW - 5 * DAY });
      const run = boot({ archive, storage: item.storage() });
      run.model.openHistoryBrowser();
      const snap = await waitIdle(run.model);
      console.log(`\n  --- ${item.label} ---`);
      show('界面读出的设置值', run.model.getSnapshot().logRetentionDays);
      show('界面发出的 payload', run.sent[0]);
      show('Host 收到的 days', run.hostSeen[0]?.days); // undefined = Host 用构造值 30
      show('Host 汇总', snap.prune);
      console.log(`  5 天前目录还在 = ${fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'five-days'))}`);
      run.model.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
}

await scenario1();
await scenario2();
await scenario3();
console.log('\n=== rev-a4 done ===');
