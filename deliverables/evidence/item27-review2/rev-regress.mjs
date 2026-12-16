/**
 * 第二轮复核 · 回归抽查 + 冻结契约（自写探针）。
 * A1 三个 ~n 目录分别可读 / A2+A5 分页到 eof、单页上限、不整份加载 /
 * B1-B3 安全三件套 / logs/read 字段集 / 六项默认值。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const { HistoryBrowserModel } = await import(`${WS}/client-src/model/history-browser-model.js`);
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const PROJECT = 'proj-regress';
const OTHER = 'proj-other';

function tempRoot(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rev2-rg-${label}-`));
}
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
async function seed(archive, projectKey, { sessionId, metaSessionId = null, lines = [{ s: 'rx', x: 'hello\n' }], closedAt = NOW - 60_000 }) {
  const directory = path.join(archive.projectDirectory(projectKey), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'lines.ndjson'),
    lines.map((line, index) => `${JSON.stringify({ t: NOW + index, s: line.s, x: line.x })}\n`).join(''),
    'utf8',
  );
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId: metaSessionId ?? sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW, closedAt,
  })}\n`, 'utf8');
  return directory;
}
function handlerFor(archive, scopeOf) {
  return createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: scopeOf,
  });
}

/* ───── 1. 六项默认值（冻结契约） + logs/settings 只读 ───── */
async function contractsAndSettings() {
  console.log('\n=== 1. 六项生效值（无环境变量/无入参）+ logs/settings 只读 ===');
  const root = tempRoot('settings');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW });
    const handler = handlerFor(archive, () => PROJECT);
    const plain = await handler('logs/settings', {}, undefined, undefined);
    show('logs/settings（默认实例）', plain.value?.settings);
    const keys = Object.keys(plain.value?.settings ?? {}).sort();
    show('字段名（排序）', keys);
    const before = JSON.stringify(plain.value?.settings);
    for (const forged of [
      { logRetentionDays: 0 }, { retentionDays: 0 }, { days: 0 }, { settings: { retentionDays: 0 } },
      { patch: { retentionDays: 0 } }, { __proto__: { retentionDays: 0 } },
    ]) {
      await handler('logs/settings', forged, undefined, undefined);
    }
    const after = await handler('logs/settings', { retentionDays: 999 }, undefined, undefined);
    console.log(`  [只读] 六种伪造写字段之后值不变 = ${JSON.stringify(after.value?.settings) === before}`);
    console.log(`  [契约] 默认 retentionDays=3 = ${plain.value?.settings?.retentionDays === 3}`
      + ` / fsyncIntervalMs=1000 = ${plain.value?.settings?.fsyncIntervalMs === 1000}`
      + ` / maxProjectBytes=2147483648 = ${plain.value?.settings?.maxProjectBytes === 2147483648}`
      + ` / pruneIntervalMs=3600000 = ${plain.value?.settings?.pruneIntervalMs === 3600000}`
      + ` / drainTimeoutMs=5000 = ${plain.value?.settings?.drainTimeoutMs === 5000}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───── 2. A1：三个 ~n 目录分别可读 ───── */
async function a1() {
  console.log('\n=== 2. A1：serial-log-1 / ~2 / ~11 三个目录分别可读 ===');
  const root = tempRoot('a1');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW });
    await seed(archive, PROJECT, { sessionId: 'serial-log-1', lines: [{ s: 'rx', x: 'first\n' }] });
    await seed(archive, PROJECT, { sessionId: 'serial-log-1~2', metaSessionId: 'serial-log-1', lines: [{ s: 'rx', x: 'second\n' }] });
    await seed(archive, PROJECT, { sessionId: 'serial-log-1~11', metaSessionId: 'serial-log-1', lines: [{ s: 'rx', x: 'eleventh\n' }] });
    const handler = handlerFor(archive, () => PROJECT);
    const sessions = await handler('logs/sessions', { dshSessionId: 'x' }, undefined, undefined);
    show('logs/sessions 目录清单', (sessions.value?.sessions ?? []).map(item => `${item.directoryName}(${item.fileKind},${item.bytes}B)`));

    const browser = new HistoryBrowserModel({
      entries: () => [],
      listLogSessions: async () => sessions,
    });
    await browser.refreshLogArchive();
    const rows = browser.archiveRowsFor({ key: 'serial:serial-log-1', transport: 'serial', lastSessionId: 'serial-log-1' });
    show('历史行拆成', rows.map(row => `${row.directoryName}=${row.status.state}`));
    for (const row of rows) {
      const result = await handler('logs/read', {
        dshSessionId: 'x',
        sessionId: row.sessionId,
        directoryName: row.directoryName,
        offsetBytes: 0,
        maxBytes: 65536,
      }, undefined, undefined);
      const text = result.ok === true ? Buffer.from(result.value.bytes, 'base64').toString('utf8').trim() : result.error?.code;
      console.log(`    打开 ${row.directoryName} → ${text}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───── 3. A2/A5：10 万行翻到 eof，单页上限，字段集 ───── */
async function a2a5() {
  console.log('\n=== 3. A2 + A5：10 万行分页到 eof，不整份加载，logs/read 字段集 ===');
  const root = tempRoot('a2');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW });
    const lines = [];
    for (let i = 1; i <= 100000; i += 1) lines.push({ s: i % 3 === 0 ? 'tx' : 'rx', x: `line-${i}\n` });
    await seed(archive, PROJECT, { sessionId: 'big', lines });
    const file = path.join(archive.projectDirectory(PROJECT), 'big', 'lines.ndjson');
    const totalBytes = fs.statSync(file).size;
    show('文件字节', totalBytes);
    const handler = handlerFor(archive, () => PROJECT);
    let offset = 0;
    let pages = 0;
    let maxPage = 0;
    let eof = false;
    let badLines = 0;
    let decoded = 0;
    let firstKeys = null;
    const MAX = 256 * 1024;
    while (!eof && pages < 200) {
      const result = await handler('logs/read', {
        dshSessionId: 'x', sessionId: 'big', offsetBytes: offset, maxBytes: MAX,
      }, undefined, undefined);
      if (result.ok !== true) { console.log('  读失败', result.error); break; }
      if (firstKeys === null) firstKeys = Object.keys(result.value).sort();
      const bytes = Buffer.from(result.value.bytes, 'base64');
      decoded += bytes.length;
      maxPage = Math.max(maxPage, bytes.length);
      badLines += result.value.badLines ?? 0;
      offset = result.value.nextOffsetBytes;
      eof = result.value.eof === true;
      pages += 1;
    }
    show('分页请求数', pages);
    show('单页最大原始字节', maxPage);
    show('单页上限（256 KiB）内', maxPage <= MAX);
    show('累计解码字节 = 文件字节', decoded === totalBytes);
    show('eof', eof);
    show('badLines', badLines);
    show('logs/read 返回字段（排序）', firstKeys);
    console.log(`  [契约] 字段恰为 bytes/eof/badLines/nextOffsetBytes = ${JSON.stringify(firstKeys) === JSON.stringify(['badLines', 'bytes', 'eof', 'nextOffsetBytes'])}`);
    show('单页占整份比例', `${(maxPage / totalBytes * 100).toFixed(2)}%`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───── 4. B1：恶意 directoryName 10 种 + 跨目录/跨项目 ───── */
async function b1() {
  console.log('\n=== 4. B1：恶意 directoryName 全拒 + directoryName 归属校验 ===');
  const root = tempRoot('b1');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW });
    await seed(archive, PROJECT, { sessionId: 'sess-a', lines: [{ s: 'rx', x: 'A\n' }] });
    await seed(archive, PROJECT, { sessionId: 'sess-a~2', metaSessionId: 'sess-a', lines: [{ s: 'rx', x: 'A2\n' }] });
    await seed(archive, OTHER, { sessionId: 'sess-b', lines: [{ s: 'rx', x: 'BETA-SECRET\n' }] });
    const handler = handlerFor(archive, (id) => (id === 'dsh-a' ? PROJECT : id === 'dsh-b' ? OTHER : null));

    const bad = ['..', '../outside', 'a/b', 'a\\b', '', '.', '.hidden', 'sess-a~1', 'sess-a~1000', 'sess-a\u0000x'];
    const rows = [];
    for (const directoryName of bad) {
      const result = await handler('logs/read', {
        dshSessionId: 'dsh-a', sessionId: 'sess-a', directoryName, offsetBytes: 0, maxBytes: 4096,
      }, undefined, undefined);
      rows.push({ input: JSON.stringify(directoryName), ok: result.ok, code: result.error?.code ?? '', leaked: result.ok === true });
    }
    for (const row of rows) {
      console.log(`    ${row.input.padEnd(18)} ok=${String(row.ok).padEnd(5)} code=${row.code} 泄漏=${row.leaked}`);
    }
    const rejected = rows.filter(row => row.ok === false && row.leaked === false).length;
    console.log(`  [B1] 10 种恶意 directoryName：拒绝 ${rejected}/10`);

    // directoryName 属于**别的** sessionId（拿 sess-b 的身份要 sess-a~2）
    const wrongSession = await handler('logs/read', {
      dshSessionId: 'dsh-b', sessionId: 'sess-b', directoryName: 'sess-a~2', offsetBytes: 0, maxBytes: 4096,
    }, undefined, undefined);
    show('directoryName 属于别的 sessionId', `${wrongSession.ok} ${wrongSession.error?.code ?? ''}`);
    // 正路：`~n` 目录用**真实** sessionId 读（界面上「查看完整日志」就是这么发的）
    const tilde = await handler('logs/read', {
      dshSessionId: 'dsh-a', sessionId: 'sess-a', directoryName: 'sess-a~2', offsetBytes: 0, maxBytes: 4096,
    }, undefined, undefined);
    show('~2 目录用真实 sessionId 读', `${tilde.ok} ${tilde.ok ? Buffer.from(tilde.value.bytes, 'base64').toString('utf8').trim() : tilde.error?.code}`);
    // 他项目的目录名
    const crossProject = await handler('logs/read', {
      dshSessionId: 'dsh-a', sessionId: 'sess-b', directoryName: 'sess-b', offsetBytes: 0, maxBytes: 4096,
    }, undefined, undefined);
    show('alpha 读 beta 的会话', `${crossProject.ok} ${crossProject.error?.code ?? ''}`);
    const betaSees = await handler('logs/read', {
      dshSessionId: 'dsh-b', sessionId: 'sess-b', directoryName: 'sess-b', offsetBytes: 0, maxBytes: 4096,
    }, undefined, undefined);
    show('beta 读自己的会话', `${betaSees.ok} ${betaSees.ok ? Buffer.from(betaSees.value.bytes, 'base64').toString('utf8').trim() : ''}`);
    // maxBytes 上界
    const tooBig = await handler('logs/read', {
      dshSessionId: 'dsh-a', sessionId: 'sess-a', offsetBytes: 0, maxBytes: 4 * 1024 * 1024 + 1,
    }, undefined, undefined);
    show('maxBytes 超 4 MiB', `${tooBig.ok} ${tooBig.error?.code ?? ''}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/* ───── 5. B3：logs/sessions 只列本项目 ───── */
async function b3() {
  console.log('\n=== 5. B3：logs/sessions 只列本项目 ===');
  const root = tempRoot('b3');
  try {
    const archive = new SerialLogArchive({ directory: root, now: () => NOW });
    await seed(archive, PROJECT, { sessionId: 'serial-log-a' });
    await seed(archive, OTHER, { sessionId: 'serial-log-b' });
    const handler = handlerFor(archive, (id) => (id === 'dsh-a' ? PROJECT : id === 'dsh-b' ? OTHER : null));
    for (const [id, expect] of [['dsh-a', 'serial-log-a'], ['dsh-b', 'serial-log-b']]) {
      const result = await handler('logs/sessions', { dshSessionId: id }, undefined, undefined);
      const names = (result.value?.sessions ?? []).map(item => item.directoryName);
      console.log(`    ${id} 看到 ${JSON.stringify(names)}；只本项目的 = ${names.length === 1 && names[0] === expect}`);
    }
    const noScope = await handler('logs/sessions', {}, undefined, undefined);
    show('不带 dshSessionId', `${noScope.ok} ${noScope.error?.code ?? ''}`);
    const forged = await handler('logs/sessions', { dshSessionId: 'dsh-a', projectKey: OTHER }, undefined, undefined);
    show('伪造 projectKey', `${forged.ok} ${forged.error?.code ?? ''}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

await contractsAndSettings();
await a1();
await a2a5();
await b1();
await b3();
console.log('\n=== rev-regress done ===');
