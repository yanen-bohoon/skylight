// 终审确认第三轮 · 回归与守门：冻结契约 / A1A2A5 / B 段安全 / 无新读写面
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const imp = p => import(pathToFileURL(REPO + p).href);
const { SerialLogArchive } = await imp('/host/log-archive.js');
const { createSerialLogRpcHandler, SERIAL_LOG_ROUTES } = await imp('/host/rpc.js');
const { boot, renderPanel, findAll, flattenText, makeRouter } = await import(pathToFileURL(`${REPO}/test/client-harness.mjs`).href);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0; let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` · ${detail}` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` · ${detail}` : ''}`); }
};
const tempDir = label => fs.mkdtempSync(path.join(os.tmpdir(), `rev3-rg-${label}-`));

function handlerFor(archive, scope = { 'dsh-a': 'proj-a', 'dsh-b': 'proj-b' }) {
  return createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => scope[id] ?? null,
  });
}

function seedDir(archive, { projectKey, sessionId, directoryName = sessionId, closedAt = NOW - 1000, body, mtime = null }) {
  const dir = path.join(archive.projectDirectory(projectKey), directoryName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - DAY, closedAt,
  })}\n`, 'utf8');
  if (mtime !== null) fs.utimesSync(dir, mtime / 1000, mtime / 1000);
  return dir;
}
const line = (text, i = 0) => `${JSON.stringify({ t: NOW + i, s: 'rx', x: `${text}\n` })}\n`;

// ═══ 1. 冻结契约：lines.ndjson / meta.json 格式（真开一次写入器） ══════════════════
{
  const dir = tempDir('fmt');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const writer = await archive.openSession({ sessionId: 'fmt-1', projectKey: 'proj-fmt', kind: 'serial', path: 'COM18', baudRate: 115200 });
  writer.appendLines([
    { text: 'one', hostTime: NOW },
    { text: 'two', hostTime: NOW + 1, kind: 'tx' },
    { text: 'three', hostTime: NOW + 2, source: 'flash' },
    { text: 'four', hostTime: NOW + 3, source: 'agent' },
  ]);
  await writer.flush();
  await writer.close();
  const sessionDir = path.join(archive.projectDirectory('proj-fmt'), 'fmt-1');
  const ndjson = fs.readFileSync(path.join(sessionDir, 'lines.ndjson'), 'utf8');
  const records = ndjson.split('\n').filter(Boolean).map(row => JSON.parse(row));
  const meta = JSON.parse(fs.readFileSync(path.join(sessionDir, 'meta.json'), 'utf8'));
  say('');
  say('=== 1 · 冻结契约：lines.ndjson / meta.json ===');
  say(`  lines.ndjson 行数 = ${records.length}；首行 = ${JSON.stringify(records[0])}`);
  say(`  meta.json 键 = ${JSON.stringify(Object.keys(meta).sort())}`);
  check(records.length === 4, '4 行都落盘', String(records.length));
  check(records.every(r => JSON.stringify(Object.keys(r).sort()) === JSON.stringify(['s', 't', 'x'])), '每行键恰为 t/s/x', JSON.stringify(Object.keys(records[0]).sort()));
  check(records.every(r => typeof r.t === 'number' && typeof r.s === 'string' && typeof r.x === 'string' && r.x.endsWith('\n')), 't 数字 / s 字符串 / x 以换行结尾');
  check(JSON.stringify(records.map(r => r.s)) === JSON.stringify(['rx', 'tx', 'flash', 'sys']), 's 取值原样（rx/tx/flash/sys）');
  check(JSON.stringify(Object.keys(meta).sort()) === JSON.stringify(['baudRate', 'closedAt', 'createdAt', 'kind', 'path', 'sessionId']), 'meta.json 键恰为六项', JSON.stringify(Object.keys(meta).sort()));
  check(meta.sessionId === 'fmt-1' && meta.kind === 'serial' && meta.path === 'COM18' && meta.baudRate === 115200, 'meta 值正确');
  check(Number.isFinite(meta.closedAt), 'closedAt 已写入');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══ 2. 冻结契约：logs/read 字段 + 6 项默认值 + prune 既有字段 ═══════════════════
{
  const dir = tempDir('fields');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'read-1', body: line('hello', 1) });
  const handler = handlerFor(archive);
  const readResult = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'read-1', maxBytes: 1024 }, undefined, undefined);
  say('');
  say('=== 2 · 冻结契约：logs/read 返回字段 ===');
  say(`  keys = ${JSON.stringify(Object.keys(readResult.value).sort())}`);
  check(JSON.stringify(Object.keys(readResult.value).sort()) === JSON.stringify(['badLines', 'bytes', 'eof', 'nextOffsetBytes']), '恰为 {bytes,eof,badLines,nextOffsetBytes}');
  check(typeof readResult.value.bytes === 'string' && readResult.value.eof === true && readResult.value.badLines === 0 && Number.isInteger(readResult.value.nextOffsetBytes), '四个字段类型/含义正确');
  check(Buffer.from(readResult.value.bytes, 'base64').toString('utf8') === line('hello', 1), 'bytes 是 base64 原始字节');

  // 六个默认值：不传任何配置
  const defaultArchive = new SerialLogArchive({ directory: dir });
  const defaultHandler = handlerFor(defaultArchive);
  const settingsResult = await defaultHandler('logs/settings', {}, undefined, undefined);
  const six = settingsResult.value.settings;
  say(`  六个默认值 = ${JSON.stringify(six)}`);
  check(JSON.stringify(six) === JSON.stringify({
    retentionDays: 3, fsyncIntervalMs: 1000, maxProjectBytes: 2147483648,
    compressOnClose: true, pruneIntervalMs: 3600000, drainTimeoutMs: 5000,
  }), '六项默认值逐项未变（3 / 1000 / 2147483648 / true / 3600000 / 5000）');

  // prune 既有字段：语义抽查
  const bad = path.join(defaultArchive.projectDirectory('proj-a'), 'not-a-session-dir');
  fs.mkdirSync(bad, { recursive: true });
  const pruneResult = await defaultHandler('logs/prune', { dshSessionId: 'dsh-a', dryRun: true }, undefined, undefined);
  const summary = pruneResult.value;
  const expectedKeys = ['scanned', 'deleted', 'keptActive', 'keptUnfinished', 'keptRetained', 'crashed', 'evicted',
    'freedBytes', 'projectBytes', 'capacityBytes', 'overCapacityBytes', 'errors', 'days', 'dryRun', 'removed'];
  say(`  prune 键 = ${JSON.stringify(Object.keys(summary).sort())}`);
  check(expectedKeys.every(k => Object.prototype.hasOwnProperty.call(summary, k)), '既有 14 项 + 新增 removed 一个不少');
  check(Object.keys(summary).length === expectedKeys.length, '没有别的顶层字段', String(Object.keys(summary).length));
  check(summary.deleted === summary.removed.length, 'deleted === removed.length（dryRun 口径）', `${summary.deleted}/${summary.removed.length}`);
  check(Array.isArray(summary.errors) && summary.errors.length === 1, 'errors 是数组且记下非法目录', JSON.stringify(summary.errors.map(e => e.code)));
  check(summary.scanned === 2, 'scanned 把非法目录也算进扫描数', String(summary.scanned));
  const realPrune = await defaultHandler('logs/prune', { dshSessionId: 'dsh-a', dryRun: false }, undefined, undefined);
  check(realPrune.value.deleted === realPrune.value.removed.length && realPrune.value.freedBytes > 0, '真删：deleted=removed.length 且 freedBytes>0',
    `deleted=${realPrune.value.deleted} len=${realPrune.value.removed.length} freed=${realPrune.value.freedBytes}`);
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══ 3. A1：三个 ~n 目录分别可读、都到 eof ═══════════════════════════════════════
{
  const dir = tempDir('a1');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', body: line('first') });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', directoryName: 'serial-log-1~2', body: line('second') });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', directoryName: 'serial-log-1~11', body: line('eleventh') });
  const handler = handlerFor(archive);
  const listed = await handler('logs/sessions', { dshSessionId: 'dsh-a' }, undefined, undefined);
  const names = listed.value.sessions.map(s => s.directoryName).sort();
  say('');
  say('=== 3 · A1：~n 目录分别可读 ===');
  say(`  logs/sessions directoryName = ${JSON.stringify(names)}`);
  check(JSON.stringify(names) === JSON.stringify(['serial-log-1', 'serial-log-1~11', 'serial-log-1~2']), '三个目录各一条', JSON.stringify(names));
  check(listed.value.sessions.every(s => s.sessionId === 'serial-log-1'), 'meta.sessionId 仍是真实 id');
  const contents = {};
  for (const item of listed.value.sessions) {
    const page = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'serial-log-1', directoryName: item.directoryName, maxBytes: 4096 }, undefined, undefined);
    contents[item.directoryName] = { text: Buffer.from(page.value.bytes, 'base64').toString('utf8'), eof: page.value.eof };
  }
  say(`  逐目录内容 = ${JSON.stringify(contents)}`);
  check(contents['serial-log-1'].text.includes('first') && contents['serial-log-1~2'].text.includes('second') && contents['serial-log-1~11'].text.includes('eleventh'), '三份内容各不相同');
  check(Object.values(contents).every(c => c.eof === true), '三个都在第一页就 eof');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══ 4. A2/A5：大文件分页翻到 eof，不整份加载；坏行计入 badLines ════════════════
{
  const dir = tempDir('a2');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  const chunks = [];
  let i = 0;
  // 约 5 MB、每行 ~100 字节，中间插一条坏行
  while (chunks.reduce((s, c) => s + c.length, 0) < 5_000_000) {
    chunks.push(line(`payload-${i}-${'x'.repeat(60)}`, i));
    i += 1;
    if (i === 25000) chunks.push('this-is-not-json\n');
  }
  const body = chunks.join('');
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'big-1', body });
  const handler = handlerFor(archive);
  const maxBytes = 65536;
  let offsetBytes = 0;
  let pages = 0;
  let maxPage = 0;
  let total = 0;
  let badLines = 0;
  let eof = false;
  while (!eof && pages < 500) {
    const page = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'big-1', offsetBytes, maxBytes }, undefined, undefined);
    if (page.ok !== true) { say(`  read 失败：${JSON.stringify(page.error)}`); break; }
    const raw = Buffer.from(page.value.bytes, 'base64');
    pages += 1;
    maxPage = Math.max(maxPage, raw.length);
    total += raw.length;
    badLines += page.value.badLines;
    eof = page.value.eof === true;
    offsetBytes = page.value.nextOffsetBytes;
  }
  say('');
  say('=== 4 · A2/A5：5 MB 文件分页翻到 eof ===');
  say(`  文件字节 = ${Buffer.byteLength(body)}；页数 = ${pages}；单页最大 = ${maxPage}；累计解码 = ${total}；badLines = ${badLines}；eof=${eof}`);
  check(fs.statSync(path.join(archive.projectDirectory('proj-a'), 'big-1', 'lines.ndjson')).size === Buffer.byteLength(body), '文件确实是 5 MB 级');
  check(pages > 50, '确实分了很多页（不是整份一次返回）', String(pages));
  check(maxPage <= maxBytes, `单页最大不超过 maxBytes=${maxBytes}`, String(maxPage));
  check(total + 17 === Buffer.byteLength(body), '累计解码 + 坏行 17 B === 文件字节（没有漏、没有重复；坏行按契约跳过）', `total=${total} file=${Buffer.byteLength(body)}`);
  check(eof === true, '翻到 eof');
  check(badLines === 1, '坏行被跳过并计入 badLines=1', String(badLines));
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══ 5. B 段安全：恶意目录名 / 归属闸 / 跨项目 / maxBytes / settings 只读 / sessions 作用域 ══
{
  const dir = tempDir('sec');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', body: line('a1') });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', directoryName: 'serial-log-1~2', body: line('a2') });
  seedDir(archive, { projectKey: 'proj-b', sessionId: 'serial-log-b', body: line('b1') });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'other-1', body: line('other') });
  const handler = handlerFor(archive);
  const malicious = ['..', '../outside', 'a/b', 'a\\b', '', '.', '.hidden', 'serial-log-1~1', 'serial-log-1~1000', 'serial-log-1\u0000x'];
  say('');
  say('=== 5 · B 段安全复跑 ===');
  const rejected = [];
  let leakedBytes = 0;
  for (const name of malicious) {
    const result = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'serial-log-1', directoryName: name, maxBytes: 1024 }, undefined, undefined);
    const code = result.ok === true ? 'OK' : `${result.error?.code}`;
    rejected.push(`${JSON.stringify(name)}=${code}`);
    if (result.ok === true) leakedBytes += 1;
  }
  say(`  10 种恶意 directoryName = ${rejected.join(' | ')}`);
  check(rejected.every(item => item.endsWith('session/validation-failed')), '10/10 全部 session/validation-failed');
  check(leakedBytes === 0, '零泄漏');

  // 归属闸：同一项目里用「别的 sessionId」去要 serial-log-1~2 目录 → 基础名对不上，必须拒
  const crossSession = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'other-1', directoryName: 'serial-log-1~2', maxBytes: 1024 }, undefined, undefined);
  check(crossSession.ok !== true && crossSession.error.code === 'session/validation-failed', '归属闸：other-1 要 serial-log-1~2 → validation-failed', crossSession.error?.code);
  const crossProjectDir = await handler('logs/read', { dshSessionId: 'dsh-b', sessionId: 'serial-log-1', directoryName: 'serial-log-1~2', maxBytes: 1024 }, undefined, undefined);
  check(crossProjectDir.ok !== true, '跨项目 + 指定目录名也读不到', crossProjectDir.error?.code);
  const realPath = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'serial-log-1', directoryName: 'serial-log-1~2', maxBytes: 1024 }, undefined, undefined);
  check(realPath.ok === true && Buffer.from(realPath.value.bytes, 'base64').toString('utf8').includes('a2'), '本主拿 ~2 目录 → ok（界面就这么发）');

  const crossProject = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'serial-log-b', maxBytes: 1024 }, undefined, undefined);
  check(crossProject.ok !== true && crossProject.error.code === 'session/log-not-found', '跨项目读 → session/log-not-found', crossProject.error?.code);
  const forgedKey = await handler('logs/read', { dshSessionId: 'dsh-a', projectKey: 'proj-b', sessionId: 'serial-log-b', maxBytes: 1024 }, undefined, undefined);
  check(forgedKey.ok !== true && forgedKey.error.code === 'session/validation-failed', '伪造 projectKey → validation-failed', forgedKey.error?.code);
  const noScope = await handler('logs/prune', { dryRun: true }, undefined, undefined);
  check(noScope.ok !== true && noScope.error.code === 'session/scope-required', '无 dshSessionId 的 prune → scope-required', noScope.error?.code);

  const tooBig = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'serial-log-1', maxBytes: 4 * 1024 * 1024 + 1 }, undefined, undefined);
  check(tooBig.ok !== true && tooBig.error.code === 'session/validation-failed', 'maxBytes = 4 MiB + 1 → validation-failed', tooBig.error?.code);

  const before = (await handler('logs/settings', {}, undefined, undefined)).value.settings;
  await handler('logs/settings', {
    dshSessionId: 'dsh-a', retentionDays: 999, fsyncIntervalMs: 1, maxProjectBytes: 1,
    compressOnClose: false, pruneIntervalMs: 1, drainTimeoutMs: 1, settings: { retentionDays: 999 },
  }, undefined, undefined);
  const after = (await handler('logs/settings', {}, undefined, undefined)).value.settings;
  check(JSON.stringify(before) === JSON.stringify(after), 'logs/settings 只读（伪造字段不生效）', JSON.stringify(after));

  const listA = await handler('logs/sessions', { dshSessionId: 'dsh-a' }, undefined, undefined);
  const listB = await handler('logs/sessions', { dshSessionId: 'dsh-b' }, undefined, undefined);
  const namesA = listA.value.sessions.map(s => s.directoryName).sort();
  const namesB = listB.value.sessions.map(s => s.directoryName).sort();
  say(`  dsh-a 看到 = ${JSON.stringify(namesA)}；dsh-b 看到 = ${JSON.stringify(namesB)}`);
  check(JSON.stringify(namesA) === JSON.stringify(['other-1', 'serial-log-1', 'serial-log-1~2']), 'dsh-a 只看本项目');
  check(JSON.stringify(namesB) === JSON.stringify(['serial-log-b']), 'dsh-b 只看本项目');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ═══ 6. 没有引入新的读取面 / 写入口 ══════════════════════════════════════════════
{
  const logRoutes = SERIAL_LOG_ROUTES.filter(route => route.endpoint.startsWith('logs/')).map(route => route.endpoint);
  say('');
  say('=== 6 · 本轮新增字段/四态有没有引入新端点 ===');
  say(`  日志端点 = ${JSON.stringify(logRoutes)}`);
  check(JSON.stringify(logRoutes.sort()) === JSON.stringify(['logs/prune', 'logs/read', 'logs/sessions', 'logs/settings']), '日志端点仍是四个（没有新增）');

  const dir = tempDir('surface');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, compressOnClose: false });
  seedDir(archive, { projectKey: 'proj-a', sessionId: 'serial-log-1', closedAt: NOW - 5 * DAY, body: line('old') });
  const handler = handlerFor(archive);
  // removed 只是响应字段：客户端就算塞进 payload 也不会被写回去
  const echoed = await handler('logs/prune', {
    dshSessionId: 'dsh-a', dryRun: false,
    removed: [{ directoryName: 'serial-log-1', reason: 'crash-residue' }],
    reason: 'capacity', keptActive: 99,
  }, undefined, undefined);
  say(`  塞 removed/reason 进 prune payload → removed=${JSON.stringify(echoed.value.removed)} keptActive=${echoed.value.keptActive}`);
  check(echoed.value.removed.every(item => item.directoryName === 'serial-log-1' && item.reason === 'retention'), 'removed 是 Host 判定结果，不照抄客户端塞的值');
  check(echoed.value.keptActive === 0, 'keptActive 是 Host 算的，不照抄客户端塞的 99');

  // 客户端真实发的日志端点：只可能是四个
  const endpoints = new Set();
  const base = makeRouter({ 'serialLog/session/list': { ok: true, value: { projectKey: 'proj-a', sessions: [] } } });
  const request = ({ endpoint, payload }) => {
    endpoints.add(endpoint);
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (['logs/sessions', 'logs/prune', 'logs/read', 'logs/settings'].includes(short)) return handler(short, payload, undefined, undefined);
    return base.request({ endpoint, payload });
  };
  const storage = {
    getItem: () => null, setItem() {}, removeItem() {}, clear() {},
  };
  const booted = boot({ storage, request });
  try {
    booted.logModel.setDshSessionId('dsh-a');
    for (let k = 0; k < 40; k += 1) await new Promise(r => setTimeout(r, 0));
    booted.logModel.openHistoryBrowser();
    for (let k = 0; k < 60; k += 1) await new Promise(r => setTimeout(r, 0));
    booted.logModel.setSettingsOpen(true);
    for (let k = 0; k < 40; k += 1) await new Promise(r => setTimeout(r, 0));
    renderPanel(booted);
    const logEndpoints = [...endpoints].filter(e => e.includes('logs/')).sort();
    say(`  面板实际调用的端点 = ${JSON.stringify([...endpoints].sort())}`);
    check(JSON.stringify(logEndpoints) === JSON.stringify(['serialLog/logs/prune', 'serialLog/logs/sessions', 'serialLog/logs/settings']), '客户端只调用既有日志端点', JSON.stringify(logEndpoints));
  } finally {
    booted.logModel.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-regress-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
