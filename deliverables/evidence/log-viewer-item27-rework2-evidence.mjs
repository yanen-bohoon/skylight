#!/usr/bin/env node
/**
 * item 27 返工二（必改 A / B）的实跑证据脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework2-evidence.mjs
 *
 * 全部在 `%TEMP%` 的临时目录里跑，不碰真实 `~/.dsh`。
 *
 * A) 清空 storage / 无效值 / 读异常时**不下发 days**，Host 用自己生效值；显式设 3 才下发。
 * B) logs/prune 逐目录 removed；前端照抄；旧 Host 没有该字段时逐目录 unknown。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialLogArchive } from '../../host/log-archive.js';
import { createSerialLogRpcHandler } from '../../host/rpc.js';
import { SerialLogModel } from '../../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../../client-src/model/serial-log-settings-store.js';
import { SerialLogDeletedLedger } from '../../client-src/model/serial-log-deleted-ledger.js';
import { HistoryBrowserModel } from '../../client-src/model/history-browser-model.js';
import { SETTINGS_STORAGE_KEY } from '../../client-src/lib/settings-constants.js';
import { boot, prepare, renderPanel, findAll, flattenText } from '../../test/client-harness.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const say = text => console.log(text);
const pass = (ok, label) => {
  say(`  [${ok ? 'PASS' : 'FAIL'}] ${label}`);
  if (!ok) process.exitCode = 1;
};

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-log27-r2-${label}-`));
}

function memoryStorage(initial = null) {
  const state = new Map();
  if (initial !== null) state.set(SETTINGS_STORAGE_KEY, JSON.stringify(initial));
  return {
    getItem: key => (state.has(String(key)) ? state.get(String(key)) : null),
    setItem: (key, value) => state.set(String(key), String(value)),
    removeItem: key => state.delete(String(key)),
    clear: () => state.clear(),
  };
}

async function settle(times = 24) {
  for (let index = 0; index < times; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function seed(archive, { projectKey, sessionId, records, closedAt = FIXED_NOW }) {
  const directory = path.join(archive.projectDirectory(projectKey), sessionId);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'lines.ndjson'), records.map(item => `${JSON.stringify(item)}\n`).join(''), 'utf8');
  fs.writeFileSync(path.join(directory, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: FIXED_NOW, closedAt,
  })}\n`, 'utf8');
  return directory;
}

/** 崩溃形态：目录 mtime 拨到 N 天前，closedAt 改成 null。 */
function makeCrash(directory, days) {
  const when = new Date(FIXED_NOW - days * DAY_MS);
  fs.utimesSync(directory, when, when);
  const metaPath = path.join(directory, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  meta.closedAt = null;
  fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`, 'utf8');
}

const rec = (index, text = `line-${index}`) => ({ t: FIXED_NOW + index, s: 'rx', x: `${text}\n` });

function rpcFor(archive, projectKey) {
  return createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: () => projectKey,
  });
}

function bootModel({ storage, handler, wire }) {
  return new SerialLogModel({
    portModel: {
      getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
      subscribe: () => () => {},
      refresh: async () => {},
    },
    dshSessionId: 'ds-r2',
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => FIXED_NOW,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: payload => handler('logs/sessions', payload, undefined, undefined),
    pruneLogs: (payload) => {
      wire.push(JSON.parse(JSON.stringify(payload)));
      return handler('logs/prune', payload, undefined, undefined);
    },
    readLogPage: payload => handler('logs/read', payload, undefined, undefined),
    logSettings: payload => handler('logs/settings', payload, undefined, undefined),
  });
}

// ── A. 清空 storage + Host 构造 30 天 ───────────────────────────────────────
async function aClearedStorage() {
  say('=== A1. 清空 storage + Host 构造 30 天 ===');
  const directory = tempDir('a-cleared');
  try {
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 30, compressOnClose: false });
    const fiveDays = seed(archive, { projectKey: 'proj-a', sessionId: 'five-days', records: [rec(1)], closedAt: FIXED_NOW - 5 * DAY_MS });
    const today = seed(archive, { projectKey: 'proj-a', sessionId: 'today', records: [rec(2)], closedAt: FIXED_NOW - 1000 });
    const handler = rpcFor(archive, 'proj-a');
    const wire = [];
    const model = bootModel({ storage: memoryStorage(), handler, wire });
    try {
      model.openHistoryBrowser();
      await settle();
      const snapshot = model.getSnapshot();
      const prune = snapshot.historyBrowser.prune;
      say(`  storage：只有空对象（没有 logRetentionDays 键）`);
      say(`  Host 构造值：retentionDays=30`);
      say(`  下发请求：${JSON.stringify(wire[0])}`);
      say(`  快照：logRetentionDays=${JSON.stringify(snapshot.logRetentionDays)} source=${snapshot.logRetentionDaysSource}`);
      say(`  Host 汇总：${JSON.stringify({ deleted: prune.deleted, days: prune.days })}`);
      say(`  5 天前目录还在=${fs.existsSync(fiveDays)}；当天=${fs.existsSync(today)}`);
      pass(!('days' in wire[0]), '请求里没有 days');
      pass(prune.deleted === 0, '一个都没删');
      pass(prune.days === 30, 'Host 按自己的 30 天生效');
      pass(fs.existsSync(fiveDays) && fs.existsSync(today), '5 天前与当天目录都在');
      pass(snapshot.logRetentionDays === null && snapshot.logRetentionDaysSource === 'unset', '快照不说成前端默认 3');
    } finally {
      model.dispose();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── A2. 四种存储状态分开 ───────────────────────────────────────────────────
async function aFourCases() {
  say('');
  say('=== A2. 键不存在 / 键存在且值=3 / 值非法 / getItem 抛异常 ===');
  const cases = [
    ['键不存在', memoryStorage(), 'unset', undefined],
    ['键存在且值=3', memoryStorage({ logRetentionDays: 3 }), 'user', 3],
    ['值非法', memoryStorage({ logRetentionDays: 'abc' }), 'invalid', undefined],
    ['getItem 抛异常', { getItem() { throw new Error('storage is gone'); }, setItem() {}, removeItem() {}, clear() {} }, 'unreadable', undefined],
  ];
  for (const [label, storage, expectedSource, expectedDays] of cases) {
    const directory = tempDir('a-case');
    try {
      const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 30, compressOnClose: false });
      const wire = [];
      const model = bootModel({ storage, handler: rpcFor(archive, 'proj-case'), wire });
      try {
        model.openHistoryBrowser();
        await settle();
        const snapshot = model.getSnapshot();
        say(`  ${label}：请求 days=${'days' in wire[0] ? wire[0].days : '（无）'}，source=${snapshot.logRetentionDaysSource}`);
        pass(wire[0]?.days === expectedDays && snapshot.logRetentionDaysSource === expectedSource, `${label} 的行为正确`);
      } finally {
        model.dispose();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
}

// ── A3. 界面文本 ───────────────────────────────────────────────────────────
async function aUiText() {
  say('');
  say('=== A3. 界面：未设置跟随 Host，不出现「按 3 天保留」 ===');
  const storage = memoryStorage();
  storage.setItem('dsh.serial-log.session-history.v1', JSON.stringify([{
    key: 'serial:serial-log-1', transport: 'serial', origin: 'human', label: 'COM18', path: 'COM18',
    stableId: 'COM18', dshSessionId: '', projectKey: 'io-workbench-default', lastSessionId: 'serial-log-1',
    createdAt: FIXED_NOW, lastUsedAt: FIXED_NOW, archivedAt: FIXED_NOW,
    lines: [{ text: 'boot ok', hostTime: FIXED_NOW, source: null, kind: 'rx' }],
  }]));
  const pruneCalls = [];
  const booted = await prepare(boot({
    storage,
    router: {
      request: async ({ endpoint, payload }) => {
        if (endpoint === 'serialLog/session/list') return { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } };
        if (endpoint === 'serialLog/session/current') return { ok: true, value: { session: null } };
        if (endpoint === 'serialLog/logs/sessions') return { ok: true, value: { sessions: [] } };
        if (endpoint === 'serialLog/logs/prune') {
          pruneCalls.push({ ...payload });
          return { ok: true, value: { deleted: 0, evicted: 0, crashed: 0, freedBytes: 0, days: 30, errors: [] } };
        }
        if (endpoint === 'serialLog/logs/settings') return { ok: true, value: { settings: { retentionDays: 30 } } };
        return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: endpoint } };
      },
    },
  }));
  booted.logModel.openHistoryBrowser();
  await settle(12);
  say(`  prune 请求：${JSON.stringify(pruneCalls[0])}`);
  pass(!('days' in pruneCalls[0]), '请求里没有 days');
  const tree = renderPanel(booted).tree;
  const notice = findAll(tree, node => node.props?.['data-dsl-prune'] === 'done')[0];
  const noticeText = notice === undefined ? '' : flattenText(notice);
  say(`  清理提示：${noticeText}`);
  pass(noticeText.includes('按 Host 当前生效值 30 天'), '提示写出 Host 的 30 天');
  pass(!noticeText.includes('按 3 天保留'), '不出现「按 3 天保留」');

  booted.logModel.setSettingsOpen(true);
  await settle(4);
  const settingsTree = renderPanel(booted).tree;
  const input = findAll(settingsTree, node => node.props?.['data-dsl-log-retention'] === 'true')[0];
  const follows = findAll(settingsTree, node => node.props?.['data-dsl-log-retention-follows-host'] === 'true')[0];
  const followsText = follows === undefined ? '' : flattenText(follows);
  say(`  设置框值：${JSON.stringify(input?.props?.value)}；提示：${followsText}`);
  pass(input?.props?.value === '', '未设置时输入框为空，不是 3');
  pass(followsText.includes('未设置') && followsText.includes('30 天'), '设置里写「未设置，跟随 Host 30 天」');
  booted.logModel.dispose();
}

// ── B1. Host 逐目录 removed ────────────────────────────────────────────────
async function bHostRemoved() {
  say('');
  say('=== B1. Host：4 目录混合原因（保留 / 容量 / 崩溃残留 / 保留不动） ===');
  const directory = tempDir('b-host');
  try {
    // 这个归档只用显式 maxBytes 调 prune（面板链路不带 maxBytes，Host 用构造值）。
    const logs = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 30, compressOnClose: false });
    const crash = seed(logs, { projectKey: 'proj-b', sessionId: 'crash-old', records: [rec(1)], closedAt: FIXED_NOW - 4 * DAY_MS });
    makeCrash(crash, 4);
    const retention = seed(logs, { projectKey: 'proj-b', sessionId: 'ret-5d', records: [rec(2)], closedAt: FIXED_NOW - 5 * DAY_MS });
    const capacity = seed(logs, { projectKey: 'proj-b', sessionId: 'cap-1d', records: [rec(3)], closedAt: FIXED_NOW - 1 * DAY_MS });
    const kept = seed(logs, { projectKey: 'proj-b', sessionId: 'keep-today', records: [rec(4)], closedAt: FIXED_NOW - 1000 });
    const bytesOf = dir => fs.readdirSync(dir)
      .filter(name => fs.statSync(path.join(dir, name)).isFile())
      .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
    const maxBytes = bytesOf(kept);
    const reasonsOf = summary => Object.fromEntries(summary.removed.map(item => [item.directoryName, item.reason]));
    const dry = await logs.prune({ projectKey: 'proj-b', days: 3, maxBytes, dryRun: true });
    say(`  dryRun removed：${JSON.stringify(dry.removed)}`);
    pass(dry.deleted === dry.removed.length, 'dryRun 的 deleted 与 removed.length 自洽');
    pass(JSON.stringify(reasonsOf(dry)) === JSON.stringify({ 'crash-old': 'crash-residue', 'ret-5d': 'retention', 'cap-1d': 'capacity' }), 'dryRun 三类原因正确');
    const real = await logs.prune({ projectKey: 'proj-b', days: 3, maxBytes });
    say(`  real  removed：${JSON.stringify(real.removed)}`);
    say(`  deleted=${real.deleted} removed.length=${real.removed.length} crashed=${real.crashed} evicted=${real.evicted}`);
    pass(real.deleted === 3 && real.deleted === real.removed.length, 'deleted 与 removed.length 自洽（3）');
    pass(JSON.stringify(reasonsOf(real)) === JSON.stringify({ 'crash-old': 'crash-residue', 'ret-5d': 'retention', 'cap-1d': 'capacity' }), '三类原因逐目录正确');
    pass(!fs.existsSync(crash) && !fs.existsSync(retention) && !fs.existsSync(capacity), '三种原因对应的目录都被删');
    pass(fs.existsSync(kept), '保留不动的目录还在，也不在 removed 里');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── B2. 客户端照抄 / 旧 Host unknown ───────────────────────────────────────
async function bClientCopy() {
  say('');
  say('=== B2. 客户端逐目录照抄 Host，不按顺序猜 ===');
  const directory = tempDir('b-client');
  try {
    const logs = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 30, compressOnClose: false });
    const crash = seed(logs, { projectKey: 'proj-c', sessionId: 'crash-old', records: [rec(1)], closedAt: FIXED_NOW - 4 * DAY_MS });
    makeCrash(crash, 4);
    seed(logs, { projectKey: 'proj-c', sessionId: 'ret-5d', records: [rec(2)], closedAt: FIXED_NOW - 5 * DAY_MS });
    seed(logs, { projectKey: 'proj-c', sessionId: 'cap-1d', records: [rec(3)], closedAt: FIXED_NOW - 1 * DAY_MS });
    seed(logs, { projectKey: 'proj-c', sessionId: 'keep-today', records: [rec(4)], closedAt: FIXED_NOW - 1000 });
    const bytesOf = dir => fs.readdirSync(dir)
      .filter(name => fs.statSync(path.join(dir, name)).isFile())
      .reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
    const maxBytes = bytesOf(path.join(logs.projectDirectory('proj-c'), 'keep-today'));
    // 让 Host 用容量上限：直接调 prune（面板 RPC 不带 maxBytes，Host 用构造值）。
    const capacityLogs = new SerialLogArchive({ directory: logs.directory, now: () => FIXED_NOW, retentionDays: 30, maxProjectBytes: maxBytes, compressOnClose: false });
    const handler = rpcFor(capacityLogs, 'proj-c');
    const storage = memoryStorage({ logRetentionDays: 3 });
    const browser = new HistoryBrowserModel({
      entries: () => [],
      // 真实 RPC 要调用方作用域：界面由 SerialLogModel 的 withScope 补 dshSessionId。
      listLogSessions: payload => handler('logs/sessions', { dshSessionId: 'ds-r2', ...payload }, undefined, undefined),
      pruneLogs: payload => handler('logs/prune', { dshSessionId: 'ds-r2', ...payload }, undefined, undefined),
      readRetentionDays: () => 3,
      deletedLedger: new SerialLogDeletedLedger(storage),
      now: () => FIXED_NOW,
    });
    await browser.refreshLogArchive();
    const summary = await browser.runPrune();
    await settle();
    say(`  Host removed：${JSON.stringify(summary.removed)}`);
    const statuses = {};
    for (const name of ['crash-old', 'ret-5d', 'cap-1d']) statuses[name] = browser.archiveStatusOf(name, name).reason;
    say(`  前端逐目录：${JSON.stringify(statuses)}`);
    pass(summary.deleted === summary.removed.length, 'deleted 与 removed.length 自洽');
    pass(JSON.stringify(statuses) === JSON.stringify({ 'crash-old': 'crash-residue', 'ret-5d': 'retention', 'cap-1d': 'capacity' }), '逐目录原因 = Host（不是按顺序猜）');
    pass(browser.archiveStatusOf('keep-today', 'keep-today').state === 'archived', '保留的目录不在台账里');

    // 旧 Host：没有 removed 字段。
    let oldSessions = [
      { sessionId: 'a', directoryName: 'a', directoryIndex: 0, fileKind: 'ndjson', bytes: 10, createdAt: FIXED_NOW, closedAt: FIXED_NOW },
      { sessionId: 'b', directoryName: 'b', directoryIndex: 0, fileKind: 'ndjson', bytes: 20, createdAt: FIXED_NOW, closedAt: null },
    ];
    const oldBrowser = new HistoryBrowserModel({
      entries: () => [],
      listLogSessions: async () => ({ ok: true, value: { sessions: oldSessions } }),
      pruneLogs: async () => {
        oldSessions = [];
        return { ok: true, value: { deleted: 2, evicted: 1, crashed: 1, freedBytes: 30, days: 3, errors: [] } };
      },
      deletedLedger: new SerialLogDeletedLedger(memoryStorage()),
      now: () => FIXED_NOW,
    });
    await oldBrowser.refreshLogArchive();
    await oldBrowser.runPrune();
    await settle();
    const oldReasons = ['a', 'b'].map(name => oldBrowser.archiveStatusOf(name, name).reason);
    say(`  旧 Host（无 removed）逐目录：${JSON.stringify(oldReasons)}`);
    pass(oldReasons.every(reason => reason === 'unknown'), '旧 Host 逐目录一律 unknown，不猜');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── C. B 段安全复跑 ────────────────────────────────────────────────────────
async function security() {
  say('');
  say('=== C. B 段安全复跑 ===');
  const directory = tempDir('security');
  try {
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
    seed(archive, { projectKey: 'proj-a', sessionId: 'serial-log-a', records: [rec(1)] });
    seed(archive, { projectKey: 'proj-b', sessionId: 'serial-log-b', records: [rec(2)] });
    const handler = createSerialLogRpcHandler({
      service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
      logArchive: archive,
      resolveCallerScope: id => ({ 'dsh-a': 'proj-a', 'dsh-b': 'proj-b' })[id] ?? null,
    });
    const evil = ['..', '../outside', 'a/b', 'a\\b', '', '.', '.hidden', 'serial-log-1~1', 'serial-log-1~1000', 'serial-log-1\u0000x'];
    let allRejected = true;
    for (const directoryName of evil) {
      const result = await handler('logs/read', {
        dshSessionId: 'dsh-a', sessionId: 'serial-log-a', directoryName, offsetBytes: 0, maxBytes: 1024,
      }, undefined, undefined);
      if (result.ok !== false) allRejected = false;
    }
    pass(allRejected, '10 种恶意 directoryName 全拒');
    const before = await handler('logs/settings', {}, undefined, undefined);
    await handler('logs/settings', { retentionDays: 999, settings: { retentionDays: 999 }, dshSessionId: 'dsh-a' }, undefined, undefined);
    const after = await handler('logs/settings', {}, undefined, undefined);
    pass(before.value.settings.retentionDays === after.value.settings.retentionDays, 'logs/settings 只读');
    const a = await handler('logs/sessions', { dshSessionId: 'dsh-a' }, undefined, undefined);
    const b = await handler('logs/sessions', { dshSessionId: 'dsh-b' }, undefined, undefined);
    const aNames = a.value.sessions.map(item => item.directoryName);
    const bNames = b.value.sessions.map(item => item.directoryName);
    pass(aNames.includes('serial-log-a') && !aNames.includes('serial-log-b'), 'logs/sessions 只列本项目（A）');
    pass(bNames.includes('serial-log-b') && !bNames.includes('serial-log-a'), 'logs/sessions 只列本项目（B）');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

await aClearedStorage();
await aFourCases();
await aUiText();
await bHostRemoved();
await bClientCopy();
await security();
say('');
say(`结论：${process.exitCode === 1 ? '有 FAIL（见上）' : '全部 PASS'}`);
