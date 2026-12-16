// 终审确认第三轮 · A 段：设置四态真实链路（自写探针，不复用开发脚本）
// localStorage → SerialLogSettingsStore → SerialLogModel.readRetentionDays →
// runPrune → logs/prune payload → 真实 createSerialLogRpcHandler → 真实 SerialLogArchive
// 两处抄数：RPC 边界（wire）与 archive.prune 入口（hostSeen）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const imp = p => import(pathToFileURL(REPO + p).href);

const { SerialLogArchive } = await imp('/host/log-archive.js');
const { createSerialLogRpcHandler } = await imp('/host/rpc.js');
const { SerialLogModel } = await imp('/client-src/model/serial-log-model.js');
const { SerialLogSettingsStore } = await imp('/client-src/model/serial-log-settings-store.js');
const { SerialLogDeletedLedger } = await imp('/client-src/model/serial-log-deleted-ledger.js');
const { SETTINGS_STORAGE_KEY } = await imp('/client-src/lib/settings-constants.js');

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-r3a';
const DS = 'ds-r3a';

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0;
let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` (${detail})` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` (${detail})` : ''}`); }
};

function memoryStorage(initial = null, { throwGet = false } = {}) {
  const state = new Map(Object.entries(initial ?? {}));
  return {
    getItem(key) {
      if (throwGet) throw new Error('SecurityError: localStorage is blocked');
      return state.has(key) ? state.get(key) : null;
    },
    setItem(key, value) { state.set(String(key), String(value)); },
    removeItem(key) { state.delete(key); },
    clear() { state.clear(); },
    dump() { return Object.fromEntries(state); },
  };
}

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `rev3-a-${label}-`));
}

async function settle(ticks = 30) {
  for (let i = 0; i < ticks; i += 1) await new Promise(r => setTimeout(r, 0));
}

function seed(archive, { sessionId, closedAt, directoryName = sessionId, mtime = null }) {
  const dir = path.join(archive.projectDirectory(PROJECT), directoryName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW - 1000, s: 'rx', x: `${sessionId}\n` })}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - 10 * 3600 * 1000, closedAt,
  })}\n`, 'utf8');
  if (mtime !== null) fs.utimesSync(dir, mtime / 1000, mtime / 1000);
  return dir;
}

/**
 * 一条真实链路：真实 settings store（真实 storage）+ 真实 SerialLogModel + 真实 RPC handler
 * + 真实 SerialLogArchive。
 */
async function runCase({ label, storage, hostDays = 30, dirs, expect }) {
  const directory = tempDir(label.replace(/[^\w]+/g, '_'));
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: hostDays, maxProjectBytes: 0, compressOnClose: false });
  const seeded = {};
  for (const spec of dirs) seeded[spec.sessionId] = seed(archive, spec);

  const hostSeen = [];
  const origPrune = archive.prune.bind(archive);
  archive.prune = async (options) => {
    hostSeen.push({ ...options });
    return origPrune(options);
  };
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });

  const wire = [];
  const portModel = {
    getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {},
    refresh: async () => {},
  };
  const model = new SerialLogModel({
    portModel,
    dshSessionId: DS,
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: payload => handler('logs/sessions', payload, undefined, undefined),
    pruneLogs: (payload) => { wire.push({ ...payload }); return handler('logs/prune', payload, undefined, undefined); },
    readLogPage: payload => handler('logs/read', payload, undefined, undefined),
    logSettings: payload => handler('logs/settings', payload, undefined, undefined),
  });

  say('');
  say(`=== ${label} ===`);
  say(`  storage.dump = ${JSON.stringify(storage.dump())}`);
  try {
    model.openHistoryBrowser();
    await settle();
    const snapshot = model.getSnapshot();
    const prune = snapshot.historyBrowser?.prune ?? null;
    const exists = {};
    for (const [id, dir] of Object.entries(seeded)) exists[id] = fs.existsSync(dir);
    say(`  RPC 边界 payload = ${JSON.stringify(wire[0] ?? null)}`);
    say(`  archive.prune 入口收到 = ${JSON.stringify(hostSeen[0] ? {
      days: hostSeen[0].days,
      dryRun: hostSeen[0].dryRun,
      hasDaysKey: Object.prototype.hasOwnProperty.call(hostSeen[0], 'days'),
    } : null)}`);
    say(`  Host 汇总 = deleted=${prune?.deleted} days=${prune?.days} expired=${prune?.expired} evicted=${prune?.evicted} crashed=${prune?.crashed} freedBytes=${prune?.freedBytes}`);
    say(`  快照 = logRetentionDays=${JSON.stringify(snapshot.logRetentionDays)} source=${snapshot.logRetentionDaysSource} draft=${JSON.stringify(snapshot.logRetentionDaysDraft)}`);
    say(`  目录 = ${JSON.stringify(exists)}`);
    const result = { wire, hostSeen, prune, snapshot, exists, seeded };
    const verdict = expect({ wire: wire[0] ?? {}, hostSeen: hostSeen[0] ?? {}, prune, snapshot, exists });
    return { result, verdict };
  } finally {
    model.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 1.1 清空 storage + Host 构造 30 天 ────────────────────────────────────────────
{
  const storage = memoryStorage();
  const { result } = await runCase({
    label: 'A1 · 清空 storage（无 logRetentionDays 键）+ Host 构造 30 天',
    storage,
    hostDays: 30,
    dirs: [{ sessionId: 'five-days', closedAt: NOW - 5 * DAY }, { sessionId: 'today', closedAt: NOW - 1000 }],
    expect: () => null,
  });
  const { wire, hostSeen, prune, snapshot, exists } = result;
  check(!('days' in (wire[0] ?? {})), '请求里没有 days 键', JSON.stringify(wire[0]));
  check(!('days' in (hostSeen[0] ?? {})), 'archive.prune 入口没收到 days（Host 用自己的 30）');
  check(prune?.deleted === 0, 'deleted=0', String(prune?.deleted));
  check(prune?.days === 30, 'Host 回报 days=30', String(prune?.days));
  check(exists['five-days'] === true, '5 天前目录保留');
  check(snapshot.logRetentionDays === null, '快照 logRetentionDays=null', String(snapshot.logRetentionDays));
  check(snapshot.logRetentionDaysSource === 'unset', "source=unset", String(snapshot.logRetentionDaysSource));
  check(snapshot.logRetentionDaysDraft === null, '设置框草稿为 null（空）', String(snapshot.logRetentionDaysDraft));
}

// ── 1.1b 键不存在但 storage 里有别的键 ───────────────────────────────────────────
{
  const storage = memoryStorage({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ maxLines: 100000 }) });
  const { result } = await runCase({
    label: 'A1b · storage 存在但本键不存在（只有 maxLines）',
    storage,
    hostDays: 30,
    dirs: [{ sessionId: 'five-days', closedAt: NOW - 5 * DAY }],
    expect: () => null,
  });
  const { wire, prune, exists } = result;
  check(!('days' in (wire[0] ?? {})), '请求里没有 days 键');
  check(prune?.deleted === 0 && exists['five-days'] === true, '5 天前目录保留、deleted=0');
}

// ── 1.2 键存在且值 = 3 ───────────────────────────────────────────────────────────
{
  const storage = memoryStorage({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: 3 }) });
  const { result } = await runCase({
    label: 'A2 · 键存在且值=3（Host 构造 30 天：只有下发 3 才会删 5 天前）',
    storage,
    hostDays: 30,
    dirs: [
      { sessionId: 'five-days', closedAt: NOW - 5 * DAY },
      { sessionId: 'two-days', closedAt: NOW - 2 * DAY },
      { sessionId: 'today', closedAt: NOW - 1000 },
    ],
    expect: () => null,
  });
  const { wire, hostSeen, prune, snapshot, exists } = result;
  check(wire[0]?.days === 3, '请求里必须 days:3', JSON.stringify(wire[0]));
  check(hostSeen[0]?.days === 3, 'Host 收到 days=3', String(hostSeen[0]?.days));
  check(prune?.deleted === 1, 'deleted=1（只删 5 天前）', String(prune?.deleted));
  check(prune?.expired === 1 && prune?.crashed === 0, 'expired=1 crashed=0');
  check(exists['five-days'] === false, '5 天前被删');
  check(exists['two-days'] === true && exists['today'] === true, '2 天前与当天保留');
  check(snapshot.logRetentionDays === 3 && snapshot.logRetentionDaysSource === 'user', '快照=3 source=user');
}

// ── 1.3 值非法 / 边界值 ──────────────────────────────────────────────────────────
const invalidCases = [
  { name: '空串 ""', value: '', expectSource: 'unset', expectDaysInWire: false },
  { name: 'null', value: null, expectSource: 'unset', expectDaysInWire: false },
  { name: '负数 -1', value: -1, expectSource: 'user', expectDaysInWire: true, expectDays: -1 },
  { name: '非数字 "abc"', value: 'abc', expectSource: 'invalid', expectDaysInWire: false },
  { name: '超大数 99999999999', value: 99999999999, expectSource: 'invalid', expectDaysInWire: false },
  { name: '小数 3.5', value: 3.5, expectSource: 'invalid', expectDaysInWire: false },
  { name: '布尔 true', value: true, expectSource: 'invalid', expectDaysInWire: false },
];
for (const item of invalidCases) {
  const storage = memoryStorage({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: item.value }) });
  const { result } = await runCase({
    label: `A3 · 值边界：${item.name}`,
    storage,
    hostDays: 30,
    dirs: [{ sessionId: 'five-days', closedAt: NOW - 5 * DAY }],
    expect: () => null,
  });
  const { wire, prune, snapshot, exists } = result;
  check(snapshot.logRetentionDaysSource === item.expectSource, `source=${item.expectSource}`, snapshot.logRetentionDaysSource);
  check(('days' in (wire[0] ?? {})) === item.expectDaysInWire, `请求${item.expectDaysInWire ? '有' : '无'} days`, JSON.stringify(wire[0]));
  if (item.expectDays !== undefined) check(wire[0]?.days === item.expectDays, `days=${item.expectDays}`, String(wire[0]?.days));
  // 不下发时 Host 用 30 → 5 天前保留；下发 -1（不按天删）时也保留
  check(exists['five-days'] === true && prune?.deleted === 0, '5 天前目录保留、deleted=0');
  check(snapshot.logRetentionDays === (item.expectSource === 'user' ? item.value : null), '快照值符合来源规则', String(snapshot.logRetentionDays));
}

// ── 1.4 getItem 抛异常 ──────────────────────────────────────────────────────────
{
  const storage = memoryStorage(null, { throwGet: true });
  const { result } = await runCase({
    label: 'A4 · localStorage.getItem 抛异常',
    storage,
    hostDays: 30,
    dirs: [{ sessionId: 'five-days', closedAt: NOW - 5 * DAY }],
    expect: () => null,
  });
  const { wire, hostSeen, prune, snapshot, exists } = result;
  check(!('days' in (wire[0] ?? {})), '请求里没有 days 键', JSON.stringify(wire[0]));
  check(!('days' in (hostSeen[0] ?? {})), 'Host 没收到 days');
  check(snapshot.logRetentionDaysSource === 'unreadable', "source=unreadable", snapshot.logRetentionDaysSource);
  check(prune?.deleted === 0 && exists['five-days'] === true, '5 天前目录保留');
}

// ── 1.4b 没有 storage（隐私模式：storage 为 null） ───────────────────────────────
{
  const directory = tempDir('nostorage');
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 30, maxProjectBytes: 0, compressOnClose: false });
  const dir = seed(archive, { sessionId: 'five-days', closedAt: NOW - 5 * DAY });
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });
  const wire = [];
  const portModel = {
    getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {},
    refresh: async () => {},
  };
  const model = new SerialLogModel({
    portModel,
    dshSessionId: DS,
    settingsStore: new SerialLogSettingsStore(null),
    deletedLedger: new SerialLogDeletedLedger(null),
    now: () => NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: payload => handler('logs/sessions', payload, undefined, undefined),
    pruneLogs: (payload) => { wire.push({ ...payload }); return handler('logs/prune', payload, undefined, undefined); },
    readLogPage: payload => handler('logs/read', payload, undefined, undefined),
    logSettings: payload => handler('logs/settings', payload, undefined, undefined),
  });
  say('');
  say('=== A4b · 完全没有 storage（SerialLogSettingsStore(null)） ===');
  try {
    model.openHistoryBrowser();
    await settle();
    const snapshot = model.getSnapshot();
    say(`  RPC 边界 payload = ${JSON.stringify(wire[0] ?? null)}`);
    say(`  快照 = logRetentionDays=${JSON.stringify(snapshot.logRetentionDays)} source=${snapshot.logRetentionDaysSource}`);
    check(!('days' in (wire[0] ?? {})), '请求里没有 days 键');
    check(snapshot.logRetentionDaysSource === 'unreadable', 'source=unreadable');
    check(snapshot.historyBrowser.prune?.deleted === 0 && fs.existsSync(dir), '5 天前目录保留');
  } finally {
    model.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-a-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
