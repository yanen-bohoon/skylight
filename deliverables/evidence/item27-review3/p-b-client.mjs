// 终审确认第三轮 · B 段（界面侧）：逐目录原因照抄 Host + 旧 Host 不许猜
// 真实 client.js 面板渲染 + 真实 SerialLogModel + 真实 RPC handler + 真实 SerialLogArchive
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const imp = p => import(pathToFileURL(REPO + p).href);
const { SerialLogArchive } = await imp('/host/log-archive.js');
const { createSerialLogRpcHandler } = await imp('/host/rpc.js');
const { boot, renderPanel, findAll, flattenText, makeRouter } = await import(pathToFileURL(`${REPO}/test/client-harness.mjs`).href);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-r3bc';
const DS = 'ds-r3bc';
const HISTORY_KEY = 'dsh.serial-log.session-history.v1';
const LEDGER_KEY = 'dsh.serial-log.deleted-log-ledger.v1';

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0; let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` · ${detail}` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` · ${detail}` : ''}`); }
};

function memoryStorage(initial = null) {
  const state = new Map(Object.entries(initial ?? {}));
  return {
    getItem(key) { return state.has(key) ? state.get(key) : null; },
    setItem(key, value) { state.set(String(key), String(value)); },
    removeItem(key) { state.delete(String(key)); },
    clear() { state.clear(); },
    dump() { return Object.fromEntries(state); },
  };
}
async function settle(ticks = 40) { for (let i = 0; i < ticks; i += 1) await new Promise(r => setTimeout(r, 0)); }

function seed(archive, { sessionId, closedAt, pad = 0, mtime = null }) {
  const dir = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW - 1000, s: 'rx', x: `${sessionId}${'.'.repeat(pad)}\n` })}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - 10 * DAY, closedAt,
  })}\n`, 'utf8');
  if (mtime !== null) fs.utimesSync(dir, mtime / 1000, mtime / 1000);
  return dir;
}
const bytesOf = dir => fs.readdirSync(dir).reduce((sum, name) => {
  const stat = fs.lstatSync(path.join(dir, name));
  return stat.isFile() ? sum + stat.size : sum;
}, 0);

function historyEntry(sessionId) {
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
    createdAt: NOW - 10 * DAY,
    lastUsedAt: NOW - 9 * DAY,
    archivedAt: NOW - 9 * DAY,
    lines: [{ text: 'boot ok', hostTime: NOW - 9 * DAY, source: null, kind: 'rx' }],
  };
}

function storageWith(historyIds, settings = null) {
  const initial = {};
  if (historyIds.length > 0) initial[HISTORY_KEY] = JSON.stringify(historyIds.map(historyEntry));
  if (settings !== null) initial['dsh.serial-log.settings.v1'] = JSON.stringify(settings);
  return memoryStorage(initial);
}

function rowsText(tree) {
  return findAll(tree, n => n.props?.['data-dsl-log-row'] !== undefined)
    .map(row => flattenText(row))
    .filter(text => text !== '');
}

// ── B4 · 真实链路：Host 判定 → RPC → 前端逐目录照抄 ────────────────────────────
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-bc-'));
  const probe = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 3, maxProjectBytes: 0, compressOnClose: false });
  const crash = seed(probe, { sessionId: 'crash-old', closedAt: null, mtime: NOW - 4 * DAY });
  const ret = seed(probe, { sessionId: 'ret-5d', closedAt: NOW - 5 * DAY });
  const cap = seed(probe, { sessionId: 'cap-1d', closedAt: NOW - 1 * DAY });
  const keep = seed(probe, { sessionId: 'keep-today', closedAt: NOW - 1000 });
  const survivors = bytesOf(cap) + bytesOf(keep);
  const maxBytes = survivors - bytesOf(cap);
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 3, maxProjectBytes: maxBytes, compressOnClose: false });

  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });
  const base = makeRouter({ 'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } } });
  const request = ({ endpoint, payload }) => {
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (['logs/sessions', 'logs/prune', 'logs/read', 'logs/settings'].includes(short)) return handler(short, payload, undefined, undefined);
    return base.request({ endpoint, payload });
  };
  const storage = storageWith(['crash-old', 'ret-5d', 'cap-1d', 'keep-today']);
  const booted = boot({ storage, request });
  const prunePayloads = [];
  const originalCall = booted.ctx.connection.rpc.call;
  booted.ctx.connection.rpc.call = (channel, endpoint, payload, signal) => {
    if (String(endpoint).endsWith('logs/prune')) prunePayloads.push({ ...payload });
    return originalCall(channel, endpoint, payload, signal);
  };
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle(60);
    const { tree } = renderPanel(booted);
    const snapshot = booted.logModel.getSnapshot();
    const prune = snapshot.historyBrowser?.prune ?? null;
    const rows = rowsText(tree);
    say('');
    say('=== B4 · 真实 Host + 真实 RPC + 真实面板：5 目录（崩溃/保留期/容量/保留） ===');
    say(`  prune 请求 = ${JSON.stringify(prunePayloads[0])}`);
    say(`  Host removed（到达前端） = ${JSON.stringify(prune?.removed)}`);
    say(`  removedSupported = ${prune?.removedSupported}；deleted=${prune?.deleted}；days=${prune?.days}`);
    say(`  台账（localStorage）= ${JSON.stringify(snapshot.historyBrowser?.deletedReasons)}`);
    say(`  渲染行 = ${JSON.stringify(rows)}`);
    const map = Object.fromEntries((prune?.removed ?? []).map(i => [i.directoryName, i.reason]));
    check(map['crash-old'] === 'crash-residue', '前端收到的 crash-old=crash-residue', map['crash-old']);
    check(map['ret-5d'] === 'retention', '前端收到的 ret-5d=retention', map['ret-5d']);
    check(map['cap-1d'] === 'capacity', '前端收到的 cap-1d=capacity', map['cap-1d']);
    check(prune?.deleted === prune?.removed?.length, 'deleted === removed.length', `${prune?.deleted}/${prune?.removed?.length}`);
    const ledger = snapshot.historyBrowser?.deletedReasons ?? {};
    check(ledger['crash-old']?.reason === 'crash-residue', '台账 crash-old=crash-residue', ledger['crash-old']?.reason);
    check(ledger['ret-5d']?.reason === 'retention', '台账 ret-5d=retention', ledger['ret-5d']?.reason);
    check(ledger['cap-1d']?.reason === 'capacity', '台账 cap-1d=capacity', ledger['cap-1d']?.reason);
    const crashRow = rows.find(t => t.includes('crash-old')) ?? '';
    const retRow = rows.find(t => t.includes('ret-5d')) ?? '';
    const capRow = rows.find(t => t.includes('cap-1d')) ?? '';
    const keepRow = rows.find(t => t.includes('keep-today')) ?? '';
    check(crashRow.includes('崩溃残留已清理'), 'crash-old 行文案「崩溃残留已清理」', crashRow);
    check(retRow.includes('保留期到期已删除'), 'ret-5d 行文案「保留期到期已删除」', retRow);
    check(capRow.includes('容量超限被淘汰'), 'cap-1d 行文案「容量超限被淘汰」', capRow);
    check(keepRow.includes('有文件'), 'keep-today 仍是「有文件」', keepRow);
    check(fs.existsSync(keep) === true && !fs.existsSync(crash), '磁盘与界面一致');
  } finally {
    booted.logModel.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── B5 · 旧 Host：响应没有 removed 字段 → 逐目录「原因未知」，不许按计数猜 ─────────
{
  let sessions = [
    { sessionId: 'gone-a', directoryName: 'gone-a', directoryIndex: 0, fileKind: 'ndjson', bytes: 120, createdAt: NOW - 9 * DAY, closedAt: NOW - 8 * DAY },
    { sessionId: 'gone-b', directoryName: 'gone-b', directoryIndex: 0, fileKind: 'ndjson', bytes: 140, createdAt: NOW - 8 * DAY, closedAt: NOW - 7 * DAY },
  ];
  const handlerOld = async (short, payload) => {
    if (short === 'logs/sessions') return { ok: true, value: { sessions } };
    if (short === 'logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
    if (short === 'logs/prune') {
      // 旧 Host：只有计数，没有 removed；3 个里 1 个保留期、1 个容量、1 个崩溃（全在下文的诱导里）
      sessions = [];
      return { ok: true, value: { deleted: 3, evicted: 1, crashed: 1, freedBytes: 400, days: 3, errors: [] } };
    }
    return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: short } };
  };
  const base = makeRouter({ 'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } } });
  const request = ({ endpoint, payload }) => {
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (short.startsWith('logs/')) return handlerOld(short, payload);
    return base.request({ endpoint, payload });
  };
  const storage = storageWith(['gone-a', 'gone-b']);
  const booted = boot({ storage, request });
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle(60);
    const { tree } = renderPanel(booted);
    const snapshot = booted.logModel.getSnapshot();
    const prune = snapshot.historyBrowser?.prune ?? null;
    const ledger = snapshot.historyBrowser?.deletedReasons ?? {};
    const rows = rowsText(tree);
    say('');
    say('=== B5 · 旧 Host（响应没有 removed）：逐目录必须「原因未知」 ===');
    say(`  prune = ${JSON.stringify(prune)}`);
    say(`  台账 = ${JSON.stringify(ledger)}`);
    say(`  渲染行 = ${JSON.stringify(rows)}`);
    check(prune?.removedSupported === false, 'removedSupported=false（认得出是旧 Host）');
    check(prune?.removed?.length === 0, 'removed 为空数组', String(prune?.removed?.length));
    check(ledger['gone-a']?.reason === 'unknown', 'gone-a 台账 reason=unknown（不按 evicted/crashed 计数猜）', ledger['gone-a']?.reason);
    check(ledger['gone-b']?.reason === 'unknown', 'gone-b 台账 reason=unknown', ledger['gone-b']?.reason);
    const aRow = rows.find(t => t.includes('gone-a')) ?? '';
    const bRow = rows.find(t => t.includes('gone-b')) ?? '';
    check(aRow.includes('已删除（原因未知）'), 'gone-a 行文案「已删除（原因未知）」', aRow);
    check(bRow.includes('已删除（原因未知）'), 'gone-b 行文案「已删除（原因未知）」', bRow);
    check(!aRow.includes('保留期') && !aRow.includes('容量') && !aRow.includes('崩溃'), '没有任何一个被编成具体原因');
  } finally {
    booted.logModel.dispose();
  }
}

// ── B6 · 刷新之后原因仍在（台账落盘），且旧台账的 `crash` 归一成 crash-residue ─────
{
  const ledgerStorage = memoryStorage({ [LEDGER_KEY]: JSON.stringify({
    'old-crash': { reason: 'crash', bytes: 100, sessionId: 'old-crash', at: NOW - DAY },
  }) });
  const base = makeRouter({ 'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } } });
  const request = ({ endpoint, payload }) => {
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (short === 'logs/sessions') return { ok: true, value: { sessions: [] } };
    if (short === 'logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
    if (short === 'logs/prune') return { ok: true, value: { deleted: 0, evicted: 0, crashed: 0, freedBytes: 0, days: 3, errors: [] } };
    return base.request({ endpoint, payload });
  };
  const storage = memoryStorage({ [HISTORY_KEY]: JSON.stringify([historyEntry('old-crash')]), [LEDGER_KEY]: ledgerStorage.getItem(LEDGER_KEY) });
  const booted = boot({ storage, request });
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle(60);
    const { tree } = renderPanel(booted);
    const rows = rowsText(tree);
    const row = rows.find(t => t.includes('old-crash')) ?? '';
    say('');
    say('=== B6 · 旧台账 `crash` 归一：刷新后仍显示「崩溃残留已清理」 ===');
    say(`  渲染行 = ${JSON.stringify(rows)}`);
    check(row.includes('崩溃残留已清理'), '旧台账 crash → 崩溃残留已清理（不是「原因未知」）', row);
  } finally {
    booted.logModel.dispose();
  }
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-b-client-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
