/**
 * 第二轮复核 · 必改 3 的「跨进程」独立复现。
 *
 * 三个子命令各自是**一个独立 node 进程**，共享同一份 storage 文件（模拟浏览器
 * localStorage 落盘）：
 *   write            进程 1：真实 prune 删掉一个目录，台账写进 storage 文件
 *   read             进程 2：全新 boot（真实 client.js 面板渲染）→ 仍是「已删除 + 原因」
 *   read-no-ledger   进程 3：storage 里没有台账 → 必须退化成「无记录」，不是「无文件」
 *
 * 另外带一个 states 子命令：四态（有文件 / 无文件 / 已删除 / 无记录）一次跑全。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const { SerialLogModel } = await import(`${WS}/client-src/model/serial-log-model.js`);
const { SerialLogSettingsStore } = await import(`${WS}/client-src/model/serial-log-settings-store.js`);
const { SerialLogDeletedLedger } = await import(`${WS}/client-src/model/serial-log-deleted-ledger.js`);
const H = await import(`${WS}/test/client-harness.mjs`);
const { boot, prepare, renderPanel, findAll, flattenText, makeRouter } = H;
const fs = await import('node:fs');
const path = await import('node:path');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-rev-ledger';
const HISTORY_KEY = 'dsh.serial-log.session-history.v1';
const SETTINGS_KEY = 'dsh.serial-log.settings.v1';
const LEDGER_KEY = 'dsh.serial-log.deleted-log-ledger.v1';

/** 文件版 localStorage：每个进程启动时读盘，每次写入立刻落盘。 */
function fileStorage(file) {
  return {
    getItem(key) {
      if (!fs.existsSync(file)) return null;
      const all = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
    },
    setItem(key, value) {
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      all[key] = String(value);
      fs.writeFileSync(file, JSON.stringify(all, null, 2), 'utf8');
    },
    removeItem(key) {
      const all = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
      delete all[key];
      fs.writeFileSync(file, JSON.stringify(all, null, 2), 'utf8');
    },
    clear() { fs.writeFileSync(file, '{}', 'utf8'); },
  };
}

function historyEntry(sessionId, size = 2048) {
  return {
    key: `serial:${sessionId}`,
    transport: 'serial',
    origin: 'human',
    label: 'COM18',
    path: 'COM18',
    stableId: 'COM18',
    dshSessionId: '',
    projectKey: PROJECT,
    lastSessionId: sessionId,
    createdAt: NOW - DAY,
    lastUsedAt: NOW - DAY + 60000,
    archivedAt: NOW - DAY + 120000,
    lines: [{ text: 'boot ok', hostTime: NOW - DAY, source: null, kind: 'rx' }],
    knownBytes: size,
  };
}
async function seed(archive, { sessionId, closedAt, targetBytes = 2048 }) {
  const directory = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  let body = '';
  let index = 0;
  while (Buffer.byteLength(body, 'utf8') < targetBytes) {
    body += `${JSON.stringify({ t: NOW + index, s: 'rx', x: `line-${index}\n` })}\n`;
    index += 1;
  }
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW, closedAt,
  })}\n`, 'utf8');
  return directory;
}
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
async function settle(times = 40) {
  for (let i = 0; i < times; i += 1) await new Promise(r => setTimeout(r, 5));
}

function bootedRouter(archive) {
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: (sessionId) => (sessionId === 'ds-rev' ? PROJECT : null),
  });
  return makeRouter({
    'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } },
    'serialLog/logs/sessions': payload => handler('logs/sessions', payload),
    'serialLog/logs/prune': payload => handler('logs/prune', payload),
    'serialLog/logs/settings': payload => handler('logs/settings', payload),
    'serialLog/logs/read': payload => handler('logs/read', payload),
  });
}

const [mode, storageFile, root] = process.argv.slice(2);
console.log(`  [进程] pid=${process.pid} mode=${mode}`);
console.log(`  [进程] storage=${storageFile}`);
console.log(`  [进程] logs root=${root}`);

if (mode === 'write') {
  // 进程 1：不经过 client.js，用真实模型 + 真实 RPC/归档，把台账写进 storage 文件。
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const storage = fileStorage(storageFile);
  storage.setItem(HISTORY_KEY, JSON.stringify([historyEntry('serial-log-1')]));
  storage.setItem(SETTINGS_KEY, JSON.stringify({ logRetentionDays: 3 }));
  await seed(archive, { sessionId: 'serial-log-1', closedAt: NOW - 5 * DAY, targetBytes: 2048 });
  const fileBytes = fs.statSync(path.join(archive.projectDirectory(PROJECT), 'serial-log-1', 'lines.ndjson')).size;
  show('seed 后 lines.ndjson 字节', fileBytes);

  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: (sessionId) => (sessionId === 'ds-rev' ? PROJECT : null),
  });
  const model = new SerialLogModel({
    portModel: { getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }), subscribe: () => () => {}, refresh: async () => {} },
    dshSessionId: 'ds-rev',
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: p => handler('logs/sessions', p),
    pruneLogs: p => handler('logs/prune', p),
    readLogPage: p => handler('logs/read', p),
    logSettings: p => handler('logs/settings', p),
  });
  model.openHistoryBrowser();
  await settle(60);
  const prune = model.getSnapshot().historyBrowser.prune;
  show('Host 汇总', prune);
  show('目录还在？', fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'serial-log-1')));
  const all = JSON.parse(fs.readFileSync(storageFile, 'utf8'));
  show('storage 文件里的台账', all[LEDGER_KEY] ? JSON.parse(all[LEDGER_KEY]) : null);
  model.dispose();
  console.log(`  [进程1] 台账已落盘 = ${Boolean(all[LEDGER_KEY])}`);
} else {
  // 进程 2/3：全新 boot，只有 storage 文件（磁盘上的目录已被删掉）。
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const storage = fileStorage(storageFile);
  const b = boot({ router: bootedRouter(archive), storage });
  await prepare(b);
  b.logModel.setDshSessionId('ds-rev');
  b.logModel.openHistoryBrowser();
  await settle(40);
  const snapshot = b.logModel.getSnapshot();
  show('logs/sessions 返回的目录', snapshot.historyBrowser.logArchiveIndex);
  show('台账（本进程从 storage 读回）', snapshot.historyBrowser.deletedReasons);
  const tree = renderPanel(b).tree;
  const rows = findAll(tree, n => n.props?.['data-dsl-log-row'] !== undefined);
  for (const row of rows) {
    console.log(`  [进程${mode === 'read' ? 2 : 3}] 渲染行 state=${row.props['data-dsl-log-state']} 文本=「${flattenText(row)}」`);
  }
  const notice = findAll(tree, n => n.props?.['data-dsl-prune'] !== undefined);
  notice.forEach(node => console.log(`  [进程${mode === 'read' ? 2 : 3}] prune 提示 = 「${flattenText(node)}」`));
  b.logModel.dispose();
}

/* states 子命令在下面单独起：四态一次跑全 */
if (mode === 'states') {
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const storage = fileStorage(storageFile);
  await seed(archive, { sessionId: 'with-file', closedAt: NOW - 3600_000, targetBytes: 220 });
  const emptyDir = path.join(archive.projectDirectory(PROJECT), 'empty');
  fs.mkdirSync(emptyDir, { recursive: true });
  fs.writeFileSync(path.join(emptyDir, 'meta.json'), `${JSON.stringify({
    sessionId: 'empty', kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW, closedAt: NOW,
  })}\n`, 'utf8');
  storage.setItem(HISTORY_KEY, JSON.stringify([
    historyEntry('with-file'), historyEntry('empty'), historyEntry('gone-1'), historyEntry('never-seen'),
  ]));
  storage.setItem(SETTINGS_KEY, JSON.stringify({ logRetentionDays: 0 }));
  storage.setItem(LEDGER_KEY, JSON.stringify({
    'gone-1': { reason: 'retention', bytes: 4096, sessionId: 'gone-1', at: NOW - 3600_000 },
  }));
  const b = boot({ router: bootedRouter(archive), storage });
  await prepare(b);
  b.logModel.setDshSessionId('ds-rev');
  b.logModel.openHistoryBrowser();
  await settle(40);
  const tree = renderPanel(b).tree;
  const rows = findAll(tree, n => n.props?.['data-dsl-log-row'] !== undefined);
  console.log('  四态渲染：');
  for (const row of rows) {
    console.log(`    ${row.props['data-dsl-log-row']}  state=${row.props['data-dsl-log-state']}  「${flattenText(row)}」`);
  }
  const states = rows.map(row => row.props['data-dsl-log-state']).sort();
  show('出现的状态集合', states);
  b.logModel.dispose();
}
console.log(`  [进程] done pid=${process.pid}`);
