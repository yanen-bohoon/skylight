/**
 * 场景 1 的第三种对照：RPC 边界上「完全不下发 days」时 Host 的行为。
 *
 * 真实链路里拿不到这个形态（设置存储读空会回落到前端默认 3，见 rev-empty），
 * 所以这里只把 HistoryBrowserModel 的 readRetentionDays 置成「读不到」，
 * pruneLogs 仍是真实 RPC + 真实 SerialLogArchive。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const { HistoryBrowserModel } = await import(`${WS}/client-src/model/history-browser-model.js`);
const { ArchiveViewerModel } = await import(`${WS}/client-src/model/archive-viewer-model.js`);
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-ctrl';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev2-ctrl-'));
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
try {
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const dir = path.join(archive.projectDirectory(PROJECT), 'five-days');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: 'old\n' })}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId: 'five-days', kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW, closedAt: NOW - 5 * DAY,
  })}\n`, 'utf8');
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: () => PROJECT,
  });
  const sent = [];
  const hostSeen = [];
  const originalPrune = archive.prune.bind(archive);
  archive.prune = async (options) => { hostSeen.push(options.days); return originalPrune(options); };

  const browser = new HistoryBrowserModel({
    entries: () => [],
    viewer: new ArchiveViewerModel({ fetchSettings: async () => ({ ok: true, value: { settings: { retentionDays: 3 } } }) }),
    // 「读不到用户设置」= 没有天数可下发
    readRetentionDays: () => null,
    listLogSessions: payload => handler('logs/sessions', { ...payload, dshSessionId: 'ds-rev' }),
    pruneLogs: (payload) => { sent.push({ ...payload }); return handler('logs/prune', { ...payload, dshSessionId: 'ds-rev' }); },
  });
  await browser.refreshLogArchive();
  const prune = await browser.runPrune();
  console.log('\n=== 对照：不下发 days（Host 构造值 3） ===');
  show('RPC payload', sent[0]);
  console.log(`  payload 里有 days 键 = ${Object.prototype.hasOwnProperty.call(sent[0], 'days')}`);
  show('Host 收到的 days（undefined = 用构造值）', hostSeen[0]);
  show('Host 汇总', prune);
  console.log(`  5 天前目录还在 = ${fs.existsSync(dir)}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
