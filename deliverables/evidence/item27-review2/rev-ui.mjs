/**
 * 第二轮复核 · 必改 2（两条范围提示可见）+ 必改 3（四态/三类原因）自写探针。
 *
 * 界面证据一律取「真实 client.js 渲染树」（test/client-harness.mjs 的 boot/renderPanel），
 * 数据侧一律接真实 createSerialLogRpcHandler + 真实 SerialLogArchive（临时目录）。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const { PANEL_CSS } = await import(`${WS}/client-src/lib/panel-css.js`);
const H = await import(`${WS}/test/client-harness.mjs`);
const { boot, prepare, renderPanel, findAll, flattenText, makeRouter } = H;
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-rev-ui';
const HISTORY_KEY = 'dsh.serial-log.session-history.v1';
const SETTINGS_KEY = 'dsh.serial-log.settings.v1';

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rev2-ui-${label}-`));
}
function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(String(key), String(value)); },
    removeItem(key) { map.delete(key); },
    clear() { map.clear(); },
    dump: () => Object.fromEntries(map),
  };
}
function historyEntry(sessionId, overrides = {}) {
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
    ...overrides,
  };
}
async function seed(archive, { sessionId, closedAt, bytes = 0, lines = null, createdAt = NOW }) {
  const directory = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  let body;
  if (Array.isArray(lines)) {
    body = lines.map((line, index) => `${JSON.stringify({ t: NOW + index, s: line.s, x: line.x })}\n`).join('');
  } else {
    body = `${JSON.stringify({ t: NOW, s: 'rx', x: 'padding\n' })}\n`;
    while (Buffer.byteLength(body, 'utf8') < bytes) body += ' ';
  }
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt, closedAt,
  })}\n`, 'utf8');
  return directory;
}
function realRouter(archive) {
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
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
async function settle(times = 30) {
  for (let i = 0; i < times; i += 1) await new Promise(r => setTimeout(r, 5));
}
function nodePath(node) {
  return node?.type ? `${node.type}${node.props?.className ? `.${String(node.props.className).split(' ').join('.')}` : ''}` : String(node?.type);
}

/* ───────── A：两条范围提示在渲染树里可见，N 与已加载行数一致 ───────── */
async function sectionA() {
  console.log('\n=== A. 两条范围提示：过滤只作用于已加载 N 行 / 仅显示最近 N 行 ===');
  const root = tempRoot('warn');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
    // 40050 行（超 40000 上限 50 行），来源交替，让过滤真的有用。
    const lines = [];
    for (let i = 1; i <= 40050; i += 1) {
      lines.push({ s: i % 2 === 0 ? 'rx' : 'tx', x: `line-${i}\n` });
    }
    await seed(archive, { sessionId: 'big', closedAt: NOW - 60_000, lines });
    const fileBytes = fs.statSync(path.join(archive.projectDirectory(PROJECT), 'big', 'lines.ndjson')).size;
    show('big 文件字节', fileBytes);
    show('lines 行数', lines.length);

    const storage = memoryStorage({
      [HISTORY_KEY]: JSON.stringify([historyEntry('big')]),
      [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 3 }),
    });
    const b = boot({ router: realRouter(archive), storage });
    await prepare(b);
    b.logModel.setDshSessionId('ds-rev');
    b.logModel.openHistoryBrowser();
    await settle();
    await b.logModel.openLogViewer({ sessionId: 'big', directoryName: 'big', title: 'big' });
    let guard = 0;
    while (!b.logModel.getSnapshot().logViewer.eof && guard < 60) {
      await b.logModel.loadMoreLogLines();
      guard += 1;
    }
    const viewer = b.logModel.getSnapshot().logViewer;
    show('分页请求数 pagesLoaded', viewer.pagesLoaded);
    show('已加载行数 loadedLines', viewer.loadedLines);
    show('丢弃最旧 droppedOldest', viewer.droppedOldest);
    show('单页最大原始字节 maxPageBytes', viewer.maxPageBytes);
    show('eof', viewer.eof);

    // 无过滤：两条提示都不该出现（证明是条件渲染，不是常驻噪声）
    const noFilter = renderPanel(b).tree;
    show('无过滤时 过滤提示数量', findAll(noFilter, n => n.props?.['data-dsl-log-viewer-filter-scope'] !== undefined).length);
    show('无过滤时 覆盖提示数量', findAll(noFilter, n => n.props?.['data-dsl-log-viewer-coverage'] !== undefined).length);

    b.logModel.setLogSourceFilter('rx');
    await settle(4);
    const withFilter = renderPanel(b).tree;
    const filterNodes = findAll(withFilter, n => n.props?.['data-dsl-log-viewer-filter-scope'] !== undefined);
    const coverageNodes = findAll(withFilter, n => n.props?.['data-dsl-log-viewer-coverage'] !== undefined);
    const visible = b.logModel.getSnapshot().logViewerLines.length;
    show('过滤后可见行数', visible);
    show('过滤提示节点数', filterNodes.length);
    filterNodes.forEach(node => {
      console.log(`  节点 ${nodePath(node)} 文本 = 「${flattenText(node)}」`);
    });
    show('覆盖提示节点数', coverageNodes.length);
    coverageNodes.forEach(node => {
      console.log(`  节点 ${nodePath(node)} 文本 = 「${flattenText(node)}」`);
    });
    const pageText = flattenText(withFilter);
    console.log(`  [校验] 过滤提示出现在整块面板文本里 = ${pageText.includes('过滤只作用于已加载的 40000 行')}`);
    console.log(`  [校验] 覆盖提示出现在整块面板文本里 = ${pageText.includes('仅显示最近 40000 行（已丢弃更早的 50 行）')}`);
    console.log(`  [校验] N 与 loadedLines 一致 = ${filterNodes.length === 1
      && flattenText(filterNodes[0]).includes(`已加载的 ${viewer.loadedLines} 行`)}`);
    const cssRule = PANEL_CSS.includes('.dsl-log-viewer-warning');
    console.log(`  [校验] 提示类 .dsl-log-viewer-warning 在面板 CSS 里 = ${cssRule}`);
    const rule = PANEL_CSS.slice(PANEL_CSS.indexOf('.dsl-log-viewer-warning'), PANEL_CSS.indexOf('.dsl-log-viewer-warning') + 260);
    console.log('  CSS 片段 =', JSON.stringify(rule.split('}')[0] + '}'));
    const hiddenByCss = /\.dsl-log-viewer-warning[^{]*\{[^}]*display\s*:\s*none/.test(PANEL_CSS);
    console.log(`  [校验] 该提示类没有被 display:none 藏起来 = ${!hiddenByCss}`);
    b.logModel.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────── B：三类删除原因各自复现（真实 prune），并打印逐目录显示的原因 ───────── */
async function sectionB() {
  console.log('\n=== B. 三类删除原因：保留期到期 / 容量淘汰 / 崩溃残留（真实 prune → 界面逐目录）===');
  const root = tempRoot('reasons');
  try {
    const archive = new SerialLogArchive({
      directory: root,
      now: () => NOW,
      retentionDays: 3,
      compressOnClose: false,
      maxProjectBytes: 300, // 逼出容量淘汰
    });
    // ret-old：已收尾且 5 天前 → 保留期到期
    await seed(archive, { sessionId: 'ret-old', closedAt: NOW - 5 * DAY, bytes: 100, createdAt: NOW });
    // crash-old：未收尾、目录 mtime 5 天前 → 崩溃残留
    const crashDir = await seed(archive, { sessionId: 'crash-old', closedAt: null, bytes: 100, createdAt: NOW - 3600_000 });
    const old = new Date(NOW - 5 * DAY);
    fs.utimesSync(crashDir, old, old);
    // keep-a / keep-b：都收尾在 1/2 小时内，合计 400 B > 300 B → 淘汰最旧的一个
    await seed(archive, { sessionId: 'keep-a', closedAt: NOW - 3600_000, bytes: 200, createdAt: NOW - 7200_000 });
    await seed(archive, { sessionId: 'keep-b', closedAt: NOW - 7200_000, bytes: 200, createdAt: NOW - 10800_000 });
    show('清理前目录', fs.readdirSync(archive.projectDirectory(PROJECT)).sort());

    const storage = memoryStorage({
      [HISTORY_KEY]: JSON.stringify([
        historyEntry('ret-old'), historyEntry('crash-old'), historyEntry('keep-a'), historyEntry('keep-b'),
      ]),
      [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 3 }),
    });
    const b = boot({ router: realRouter(archive), storage });
    await prepare(b);
    b.logModel.setDshSessionId('ds-rev');
    b.logModel.openHistoryBrowser();
    await settle(40);
    const snapshot = b.logModel.getSnapshot();
    show('Host 汇总（界面拿到的 prune 快照）', snapshot.historyBrowser.prune);
    show('清理后目录', fs.readdirSync(archive.projectDirectory(PROJECT)).sort());
    show('台账（localStorage 里）', JSON.parse(storage.getItem('dsh.serial-log.deleted-log-ledger.v1') ?? 'null'));

    const tree = renderPanel(b).tree;
    const notice = findAll(tree, n => n.props?.['data-dsl-prune'] !== undefined);
    notice.forEach(node => console.log(`  prune 提示（${node.props['data-dsl-prune']}）= 「${flattenText(node)}」`));
    const rows = findAll(tree, n => n.props?.['data-dsl-log-row'] !== undefined);
    console.log('  逐目录渲染出来的状态：');
    for (const row of rows) {
      console.log(`    ${row.props['data-dsl-log-row']}  state=${row.props['data-dsl-log-state']}  「${flattenText(row)}」`);
    }
    show('prune 提示里是否还出现「过期日志目录 4」这类合并口径',
      flattenText(notice[0] ?? null).includes('过期日志目录'));
    b.logModel.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────── C：逐目录原因归属 vs 真实原因（配额顺序分配是否会标错） ───────── */
async function sectionC() {
  console.log('\n=== C. 逐目录原因归属：台账按配额顺序分配，与真实原因对比 ===');
  const root = tempRoot('mislabel');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
    // 真实原因：a-ret = 保留期到期；z-crash = 崩溃残留。列表顺序由 createdAt 决定（新→旧）。
    await seed(archive, { sessionId: 'a-ret', closedAt: NOW - 5 * DAY, bytes: 120, createdAt: NOW });
    const crashDir = await seed(archive, { sessionId: 'z-crash', closedAt: null, bytes: 120, createdAt: NOW - 3600_000 });
    const old = new Date(NOW - 5 * DAY);
    fs.utimesSync(crashDir, old, old);
    const storage = memoryStorage({
      [HISTORY_KEY]: JSON.stringify([historyEntry('a-ret'), historyEntry('z-crash')]),
      [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 3 }),
    });
    const b = boot({ router: realRouter(archive), storage });
    await prepare(b);
    b.logModel.setDshSessionId('ds-rev');
    b.logModel.openHistoryBrowser();
    await settle(40);
    const snapshot = b.logModel.getSnapshot();
    show('Host 汇总', snapshot.historyBrowser.prune);
    show('台账', JSON.parse(storage.getItem('dsh.serial-log.deleted-log-ledger.v1') ?? 'null'));
    const tree = renderPanel(b).tree;
    for (const row of findAll(tree, n => n.props?.['data-dsl-log-row'] !== undefined)) {
      console.log(`    ${row.props['data-dsl-log-row']}  「${flattenText(row)}」`);
    }
    console.log('  真实原因：a-ret=保留期到期（closedAt 5 天前）；z-crash=崩溃残留（未收尾 + 陈旧）');
    b.logModel.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───────── D：设置项界面交代（Host 生效值 / 读不到） ───────── */
async function sectionD() {
  console.log('\n=== D. 设置项在界面上的交代 ===');
  const root = tempRoot('settings');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW, retentionDays: 3, compressOnClose: false });
    await seed(archive, { sessionId: 'keep', closedAt: NOW - 60000, bytes: 40 });

    // D1：日志设置通道正常
    const storage1 = memoryStorage({
      [HISTORY_KEY]: JSON.stringify([historyEntry('keep')]),
      [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 0 }),
    });
    const b1 = boot({ router: realRouter(archive), storage: storage1 });
    await prepare(b1);
    b1.logModel.setDshSessionId('ds-rev');
    b1.logModel.openHistoryBrowser();
    await settle(30);
    b1.logModel.setSettingsOpen(true);
    await settle(3);
    let tree = renderPanel(b1).tree;
    const input = findAll(tree, n => n.props?.['data-dsl-log-retention'] !== undefined);
    show('D1 设置输入框 value', input[0]?.props?.value);
    const hint = findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] !== undefined);
    hint.forEach(node => console.log(`  D1 生效值提示 = 「${flattenText(node)}」`));
    const notice = findAll(tree, n => n.props?.['data-dsl-prune'] !== undefined);
    notice.forEach(node => console.log(`  D1 prune 提示 = 「${flattenText(node)}」`));
    show('D1 面板上是否出现「你设置的是…Host 实际按…」', flattenText(tree).includes('Host 实际按'));
    show('D1 面板上是否出现「读不到」交代', flattenText(tree).includes('读不到'));
    b1.logModel.dispose();

    // D2：日志设置通道坏掉（Host 不可用）
    const router2 = makeRouter({
      'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } },
      'serialLog/logs/sessions': () => ({ ok: false, error: { code: 'session/log-archive-unavailable', message: 'down' } }),
      'serialLog/logs/prune': () => ({ ok: false, error: { code: 'session/log-archive-unavailable', message: 'down' } }),
      'serialLog/logs/settings': () => ({ ok: false, error: { code: 'session/log-archive-unavailable', message: 'down' } }),
      'serialLog/logs/read': () => ({ ok: false, error: { code: 'session/log-archive-unavailable', message: 'down' } }),
    });
    const b2 = boot({ router: router2, storage: memoryStorage({ [HISTORY_KEY]: JSON.stringify([historyEntry('keep')]) }) });
    await prepare(b2);
    b2.logModel.setDshSessionId('ds-rev');
    b2.logModel.openHistoryBrowser();
    await settle(20);
    b2.logModel.setSettingsOpen(true);
    await settle(3);
    tree = renderPanel(b2).tree;
    const hint2 = findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] !== undefined);
    hint2.forEach(node => console.log(`  D2 生效值提示（Host 坏掉时）= 「${flattenText(node)}」`));
    b2.logModel.dispose();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await sectionA();
await sectionB();
await sectionC();
await sectionD();
console.log('\n=== rev-ui done ===');
