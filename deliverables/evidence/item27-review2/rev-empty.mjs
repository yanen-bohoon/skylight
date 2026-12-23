/**
 * 场景 3 反例的界面侧证据：存储被清空（从来没有这项设置）时，
 *   ① 请求里下发的是前端默认 3（不是「不带 days」）；
 *   ② 界面上把它当成「你设的 3 天」，没有任何「这是默认值/读不到」的交代。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const H = await import(`${WS}/test/client-harness.mjs`);
const { boot, prepare, renderPanel, findAll, flattenText, makeRouter } = H;
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-empty';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev2-empty-'));

function historyEntry() {
  return {
    key: 'serial:five-days', transport: 'serial', origin: 'human', label: 'COM18', path: 'COM18',
    stableId: 'COM18', dshSessionId: '', projectKey: PROJECT, lastSessionId: 'five-days',
    createdAt: NOW - 6 * DAY, lastUsedAt: NOW - 6 * DAY, archivedAt: NOW - 6 * DAY,
    lines: [{ text: 'boot ok', hostTime: NOW - 6 * DAY, source: null, kind: 'rx' }],
  };
}
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
async function settle(times = 40) {
  for (let i = 0; i < times; i += 1) await new Promise(r => setTimeout(r, 5));
}
try {
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 30, compressOnClose: false });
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
  const router = makeRouter({
    'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } },
    'serialLog/logs/sessions': payload => handler('logs/sessions', payload),
    'serialLog/logs/prune': payload => { sent.push({ ...payload }); return handler('logs/prune', payload); },
    'serialLog/logs/settings': payload => handler('logs/settings', payload),
    'serialLog/logs/read': payload => handler('logs/read', payload),
  });
  // storage 里只有历史记录，没有 dsh.serial-log.settings.v1（= 用户从没存过这项设置 / 存储被清空）
  const map = new Map([['dsh.serial-log.session-history.v1', JSON.stringify([historyEntry()])]]);
  const storage = {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
  };
  const b = boot({ router, storage });
  await prepare(b);
  b.logModel.setDshSessionId('ds-rev');
  b.logModel.openHistoryBrowser();
  await settle();
  b.logModel.setSettingsOpen(true);
  await settle(3);

  console.log('\n=== 场景 3 反例：存储清空 + Host 构造 30 天 ===');
  show('下发的 payload', sent[0]);
  show('snapshot.logRetentionDays（界面认为的「你设的」）', b.logModel.getSnapshot().logRetentionDays);
  show('Host 汇总', b.logModel.getSnapshot().historyBrowser.prune);
  console.log(`  5 天前的目录还在 = ${fs.existsSync(dir)}`);
  const tree = renderPanel(b).tree;
  const input = findAll(tree, n => n.props?.['data-dsl-log-retention'] !== undefined);
  show('设置框显示的值', input[0]?.props?.value);
  findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] !== undefined)
    .forEach(node => console.log(`  生效值提示 = 「${flattenText(node)}」`));
  findAll(tree, n => n.props?.['data-dsl-prune'] !== undefined)
    .forEach(node => console.log(`  prune 提示 = 「${flattenText(node)}」`));
  const text = flattenText(tree);
  show('界面上是否交代「这是默认值 / 读不到你的设置」', text.includes('默认') || text.includes('读不到你'));
  b.logModel.dispose();
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
