#!/usr/bin/env node
/**
 * item 27 的实跑证据脚本（可直接复跑）：
 *   node deliverables/evidence/log-viewer-evidence.mjs
 *
 * 只写 `%TEMP%` 下的临时目录，不碰真实 `~/.dsh`。
 * 覆盖验收里的五组数字：
 *   1) 10 万行从第一页翻到 eof：分页请求数 / 单页最大字节 / 峰值驻留行数
 *   2) 过滤：按行号区间、按来源各一次，并说明过滤在哪一侧做、代价多少
 *   3) ~n 多个目录：分别可见、都能打开
 *   4) 面板打开触发一次 prune：dryRun=false、提示数字与实际删除一致；失败场景如实显示
 *   5) 设置改动后下次打开生效：改 1 天、改 0 各一次
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialLogArchive } from '../../host/log-archive.js';
import { createSerialLogRpcHandler } from '../../host/rpc.js';
import { ArchiveViewerModel, MAX_VIEWER_LINES } from '../../client-src/model/archive-viewer-model.js';
import { HistoryBrowserModel } from '../../client-src/model/history-browser-model.js';
import { SerialLogModel } from '../../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../../client-src/model/serial-log-settings-store.js';
import { SerialLogDeletedLedger } from '../../client-src/model/serial-log-deleted-ledger.js';
import { SETTINGS_STORAGE_KEY } from '../../client-src/lib/settings-constants.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const lines = [];
const say = (text = '') => { lines.push(text); console.log(text); };
const pass = (ok, label) => { say(`  [${ok ? 'PASS' : 'FAIL'}] ${label}`); if (!ok) process.exitCode = 1; };

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-log27-ev-${label}-`));
}

/** 内存版 localStorage：界面设置真的从它读。 */
function memoryStorage() {
  const state = new Map();
  return {
    getItem: key => (state.has(String(key)) ? state.get(String(key)) : null),
    setItem: (key, value) => state.set(String(key), String(value)),
    removeItem: key => state.delete(String(key)),
    clear: () => state.clear(),
  };
}

/** 让面板打开那几条并发请求（sessions / prune / settings）都落地。 */
async function settle(times = 24) {
  for (let index = 0; index < times; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

/** 起一个真实 SerialLogModel：界面设置 → 模型 → 请求参数 → 真实 Host。 */
function makeModel({ storage, handler, wire = [], onHostPrune = null }) {
  const portModel = {
    getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {},
    refresh: async () => {},
  };
  return new SerialLogModel({
    portModel,
    dshSessionId: 'ds-evidence',
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => FIXED_NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: payload => handler('logs/sessions', payload, undefined, undefined),
    pruneLogs: (payload) => {
      wire.push(JSON.parse(JSON.stringify(payload)));
      if (onHostPrune !== null) onHostPrune(payload);
      return handler('logs/prune', payload, undefined, undefined);
    },
    readLogPage: payload => handler('logs/read', payload, undefined, undefined),
    logSettings: payload => handler('logs/settings', payload, undefined, undefined),
  });
}

function seed(archive, { projectKey, sessionId, directoryName = sessionId, records, closedAt = FIXED_NOW }) {
  const directory = path.join(archive.projectDirectory(projectKey), directoryName);
  fs.mkdirSync(directory, { recursive: true });
  const body = records.map(item => `${typeof item === 'string' ? item : JSON.stringify(item)}\n`).join('');
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: FIXED_NOW, closedAt,
  })}\n`, 'utf8');
  return directory;
}

const rec = (index, source = 'rx', text = `line-${index}`) => ({ t: FIXED_NOW + index, s: source, x: `${text}\n` });

function rpcFor(archive, projectKey) {
  return createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: () => projectKey,
  });
}

// ── 1. 10 万行分页 ───────────────────────────────────────────────────────────
say('=== 1. 10 万行：从第一页翻到 eof ===');
{
  const directory = tempDir('paged');
  const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
  const records = [];
  for (let index = 0; index < 100000; index += 1) records.push(rec(index));
  const sessionDirectory = seed(archive, { projectKey: 'proj-paged', sessionId: 'huge', records });
  const file = path.join(sessionDirectory, 'lines.ndjson');
  const totalBytes = fs.statSync(file).size;
  say(`  文件：${file}`);
  say(`  总字节：${totalBytes}（${(totalBytes / 1024 / 1024).toFixed(2)} MB），行数 100000`);

  const pageBytes = 64 * 1024;
  const requests = [];
  const peak = { residentLines: 0, maxPageBytes: 0, rssBefore: process.memoryUsage().rss };
  const viewer = new ArchiveViewerModel({
    pageBytes,
    fetchPage: async (request) => {
      requests.push(request);
      const value = await archive.read({
        projectKey: 'proj-paged',
        sessionId: request.sessionId,
        offsetBytes: request.offsetBytes,
        maxBytes: request.maxBytes,
      });
      return { ok: true, value };
    },
  });
  await viewer.open({ sessionId: 'huge', directoryName: 'huge' });
  for (let guard = 0; guard < 500 && !viewer.getSnapshot().eof; guard += 1) {
    await viewer.loadMore();
    peak.residentLines = Math.max(peak.residentLines, viewer.getSnapshot().lines.length);
    peak.maxPageBytes = Math.max(peak.maxPageBytes, viewer.getSnapshot().maxPageBytes);
  }
  peak.rssAfter = process.memoryUsage().rss;
  const snapshot = viewer.getSnapshot();
  say(`  分页请求数：${requests.length}`);
  say(`  每次 maxBytes：${[...new Set(requests.map(item => item.maxBytes))].join(',')}`);
  say(`  单页最大字节：${peak.maxPageBytes}（<= ${pageBytes} + 一行）`);
  say(`  峰值驻留行数：${peak.residentLines}（上限 ${MAX_VIEWER_LINES}）`);
  say(`  进程 RSS：${(peak.rssBefore / 1024 / 1024).toFixed(1)} MB → ${(peak.rssAfter / 1024 / 1024).toFixed(1)} MB`);
  say(`  eof=${snapshot.eof} nextOffsetBytes=${snapshot.nextOffsetBytes} badLines=${snapshot.badLines}`);
  pass(requests.length > 1, `分页发生（${requests.length} 次）`);
  pass(requests.every(item => item.maxBytes === pageBytes), '每次请求都按固定页大小');
  pass(peak.maxPageBytes <= pageBytes + 64, `单页 ${peak.maxPageBytes} B 未超过 maxBytes + 一行`);
  pass(peak.maxPageBytes < totalBytes / 4, `单页 ${peak.maxPageBytes} B 远小于整份 ${totalBytes} B`);
  pass(peak.residentLines <= MAX_VIEWER_LINES, `峰值驻留 ${peak.residentLines} 行不超过上限`);
  pass(snapshot.nextOffsetBytes === totalBytes, '翻到底等于文件末尾');
  fs.rmSync(directory, { recursive: true, force: true });
}

// ── 2. 过滤 ────────────────────────────────────────────────────────────────
say('');
say('=== 2. 过滤：行号区间 / 来源 ===');
{
  const records = [rec(1, 'rx', 'boot'), rec(2, 'tx', 'AT'), rec(3, 'flash', 'writing'), rec(4, 'sys', 'agent'), rec(5, 'rx', 'ok')];
  let calls = 0;
  const viewer = new ArchiveViewerModel({
    pageBytes: 4096,
    fetchPage: async () => {
      calls += 1;
      return {
        ok: true,
        value: {
          bytes: Buffer.from(records.map(item => `${JSON.stringify(item)}\n`).join(''), 'utf8').toString('base64'),
          eof: true,
          badLines: 0,
          nextOffsetBytes: 999,
        },
      };
    },
  });
  await viewer.open({ sessionId: 's', directoryName: 's' });
  const before = calls;
  viewer.setSourceFilter('rx');
  const byRx = viewer.selectVisibleLines().map(line => `${line.index}:${line.text}`);
  viewer.setSourceFilter(null);
  viewer.setLineRange(2, 3);
  const byRange = viewer.selectVisibleLines().map(line => `${line.index}:${line.text}`);
  say(`  全部行：${viewer.getSnapshot().lines.map(line => `${line.index}:${line.text}`).join(' ')}`);
  say(`  按来源 rx：${byRx.join(' ')}`);
  say(`  按行号 2-3：${byRange.join(' ')}`);
  say(`  过滤前后的 Host 请求数：${before} → ${calls}（客户端过滤，不额外请求）`);
  pass(JSON.stringify(byRx) === JSON.stringify(['1:boot', '5:ok']), '来源过滤正确');
  pass(JSON.stringify(byRange) === JSON.stringify(['2:AT', '3:writing']), '行号区间过滤正确');
  pass(calls === before, '过滤不额外打 Host');
  say('  代价：Host 的分页只按字节切；按行号/来源裁剪必须先知道每行是什么，');
  say('        那等于整份读一遍。所以过滤只作用于**已加载的页**，翻页继续按同一条件筛；');
  say('        代价是「还没翻到的行」不在过滤结果里（界面如实显示已加载多少页/多少行）。');
}

// ── 3. ~n 目录 ─────────────────────────────────────────────────────────────
say('');
say('=== 3. 同名会话重启产生 ~n 多个目录 ===');
{
  const directory = tempDir('tilde');
  const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
  seed(archive, { projectKey: 'proj-tilde', sessionId: 'serial-log-1', records: [rec(1, 'rx', 'first')] });
  seed(archive, { projectKey: 'proj-tilde', sessionId: 'serial-log-1', directoryName: 'serial-log-1~2', records: [rec(2, 'rx', 'second')] });
  seed(archive, { projectKey: 'proj-tilde', sessionId: 'serial-log-1', directoryName: 'serial-log-1~11', records: [rec(3, 'rx', 'eleventh')] });
  const sessions = await archive.listSessions({ projectKey: 'proj-tilde' });
  const browser = new HistoryBrowserModel({
    entries: () => [],
    listLogSessions: async () => ({ ok: true, value: { sessions } }),
  });
  await browser.refreshLogArchive();
  const rows = browser.archiveRowsFor({ key: 'serial:a', transport: 'serial', lastSessionId: 'serial-log-1' });
  say(`  logs/sessions 返回：${sessions.map(item => `${item.directoryName}(${item.fileKind},${item.bytes}B)`).join(' ')}`);
  say(`  历史行拆成：${rows.map(row => `${row.directoryName}=${row.status.state}`).join(' ')}`);
  pass(rows.length === 3, '三个目录分别显示（含 ~11）');
  for (const row of rows) {
    const viewer = new ArchiveViewerModel({
      fetchPage: request => archive.read({
        projectKey: 'proj-tilde', sessionId: request.sessionId, directoryName: request.directoryName,
        offsetBytes: request.offsetBytes, maxBytes: request.maxBytes,
      }).then(value => ({ ok: true, value })),
    });
    await viewer.open({ sessionId: row.sessionId, directoryName: row.directoryName });
    const text = viewer.getSnapshot().lines.map(line => line.text).join(',');
    say(`    打开 ${row.directoryName} → ${text}`);
    pass(text !== '', `${row.directoryName} 能打开`);
  }
  fs.rmSync(directory, { recursive: true, force: true });
}

// ── 4. prune（真实链路）─────────────────────────────────────────────────────
say('');
say('=== 4. 面板打开触发一次 prune：界面设置 → days → Host ===');
{
  const directory = tempDir('prune');
  try {
    // Host 构造值是 3 天；界面设置是 0。只有真的把 0 下发过去，5 天前才会留下。
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 3, compressOnClose: false });
    seed(archive, { projectKey: 'proj-prune', sessionId: 'five-days', records: [rec(1)], closedAt: FIXED_NOW - 5 * DAY_MS });
    seed(archive, { projectKey: 'proj-prune', sessionId: 'two-days', records: [rec(2)], closedAt: FIXED_NOW - 2 * DAY_MS });
    seed(archive, { projectKey: 'proj-prune', sessionId: 'fresh', records: [rec(3)], closedAt: FIXED_NOW - 1000 });
    const handler = rpcFor(archive, 'proj-prune');
    const storage = memoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ logRetentionDays: 0 }));
    const wire = [];
    const model = makeModel({ storage, handler, wire });
    try {
      model.openHistoryBrowser();
      await settle();
      const snapshot = model.getSnapshot();
      const summary = snapshot.historyBrowser.prune;
      const remaining = fs.readdirSync(archive.projectDirectory('proj-prune')).sort();
      say(`  Host 构造值：retentionDays=3；界面设置（localStorage）=${snapshot.logRetentionDays}`);
      say(`  下发的请求：${JSON.stringify(wire[0])}`);
      say(`  Host 汇总：${JSON.stringify({ deleted: summary.deleted, days: summary.days, crashed: summary.crashed, evicted: summary.evicted })}`);
      say(`  实际剩余目录：${remaining.join(',')}`);
      pass(wire.length === 1, '打开面板只清一次');
      pass(wire[0].dryRun === false && wire[0].days === 0, '请求带 dryRun=false、days=0');
      pass(summary.deleted === 0, `deleted=${summary.deleted}（界面设 0 时一个都不许删）`);
      pass(JSON.stringify(remaining) === JSON.stringify(['five-days', 'fresh', 'two-days']), '5 天前与 2 天前都在，只有界面说的才算');
    } finally {
      model.dispose();
    }

    // 失败场景：没有会话上下文。
    const noScope = rpcFor(archive, null);
    const failing = new HistoryBrowserModel({
      entries: () => [],
      viewer: new ArchiveViewerModel({ fetchSettings: async () => ({ ok: false, error: { code: 'x' } }) }),
      pruneLogs: request => noScope('logs/prune', { dshSessionId: 'ds-evidence', ...request }, undefined, undefined),
    });
    const failed = await failing.runPrune();
    say(`  失败场景：ok=${failed.ok} code=${failed.code}`);
    pass(failed.ok === false && failed.code === 'session/scope-required', '失败如实带出错误码（不静默）');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 5. 设置生效（真实链路：保存 → 下次打开）────────────────────────────────
say('');
say('=== 5. 设置改动后下次打开生效：保存 0 后同一 Host 构造值（3）不再删 ===');
{
  const directory = tempDir('settings');
  try {
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 3, compressOnClose: false });
    seed(archive, { projectKey: 'proj-set', sessionId: 'two-days', records: [rec(1)], closedAt: FIXED_NOW - 2 * DAY_MS });
    const handler = rpcFor(archive, 'proj-set');
    const storage = memoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ logRetentionDays: 1 }));
    const wire = [];
    const first = makeModel({ storage, handler, wire });
    first.openHistoryBrowser();
    await settle();
    const twoDays = path.join(archive.projectDirectory('proj-set'), 'two-days');
    say(`  第一次打开（设置 1，Host 构造 3）：请求 days=${wire[0]?.days}，deleted=${first.getSnapshot().historyBrowser.prune.deleted}，两天前还在？${fs.existsSync(twoDays)}`);
    pass(wire[0]?.days === 1 && first.getSnapshot().historyBrowser.prune.deleted === 1 && fs.existsSync(twoDays) === false, '改 1 天后下次打开真的删');

    // 用户在设置面板把值改成 0 并保存；再放一个 5 天前的目录，模拟下次打开时它还在。
    first.updateSettingsDraft({ logRetentionDays: '0' });
    first.saveSettings();
    first.dispose();
    const stored = JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY));
    seed(archive, { projectKey: 'proj-set', sessionId: 'five-days', records: [rec(2)], closedAt: FIXED_NOW - 5 * DAY_MS });
    const secondWire = [];
    const second = makeModel({ storage, handler, wire: secondWire });
    second.openHistoryBrowser();
    await settle();
    const fiveDays = path.join(archive.projectDirectory('proj-set'), 'five-days');
    say(`  保存后 localStorage：logRetentionDays=${stored.logRetentionDays}`);
    say(`  第二次打开（设置 0，Host 构造 3）：请求 days=${secondWire[0]?.days}，deleted=${second.getSnapshot().historyBrowser.prune.deleted}，五天前还在？${fs.existsSync(fiveDays)}`);
    pass(stored.logRetentionDays === 0, '保存进 localStorage 的就是 0');
    pass(secondWire[0]?.days === 0 && second.getSnapshot().historyBrowser.prune.deleted === 0 && fs.existsSync(fiveDays) === true, '下次打开按 0 生效（5 天前保留）');
    second.dispose();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

say('');
say(`结论：${process.exitCode === 1 ? '有 FAIL（见上）' : '全部 PASS'}`);
