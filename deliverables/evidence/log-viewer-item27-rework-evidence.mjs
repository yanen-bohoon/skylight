#!/usr/bin/env node
/**
 * item 27 返工（必改 1/2/3）的实跑证据脚本。
 *
 * 用法（工作区根目录）：
 *   node deliverables/evidence/log-viewer-item27-rework-evidence.mjs
 *   node deliverables/evidence/log-viewer-item27-rework-evidence.mjs ledger-write <storage.json>
 *   node deliverables/evidence/log-viewer-item27-rework-evidence.mjs ledger-read  <storage.json>
 *
 * 全部在 `%TEMP%` 的临时目录里跑，不碰真实 `~/.dsh`。
 *
 * 覆盖三件返工：
 *   1) A4 真实链路：localStorage 设置 → SerialLogModel → logs/prune 的 days → Host 生效；
 *      并给出反例（同条件不传 days = 评审复现的旧行为）。
 *   2) 过滤只作用已加载页 / 40000 行覆盖上限，两条提示都从真实面板渲染树里读出来。
 *   3) 删除原因三分（保留期 / 容量 / 崩溃残留）与「无记录」，台账跨进程仍在。
 *   4) 既有 B 段安全复跑：10 种恶意 directoryName 全拒、logs/settings 只读、logs/sessions 只列本项目。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialLogArchive } from '../../host/log-archive.js';
import { createSerialLogRpcHandler } from '../../host/rpc.js';
import { SerialLogModel } from '../../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../../client-src/model/serial-log-settings-store.js';
import { SerialLogDeletedLedger } from '../../client-src/model/serial-log-deleted-ledger.js';
import { SETTINGS_STORAGE_KEY } from '../../client-src/lib/settings-constants.js';
import { boot, prepare, renderPanel, findAll, flattenText } from '../../test/client-harness.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const lines = [];
const say = (text = '') => { lines.push(text); console.log(text); };
const pass = (ok, label) => { say(`  [${ok ? 'PASS' : 'FAIL'}] ${label}`); if (!ok) process.exitCode = 1; };

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-log27-rw-${label}-`));
}

function memoryStorage() {
  const state = new Map();
  return {
    getItem: key => (state.has(String(key)) ? state.get(String(key)) : null),
    setItem: (key, value) => state.set(String(key), String(value)),
    removeItem: key => state.delete(String(key)),
    clear: () => state.clear(),
  };
}

function fileStorage(file) {
  const readAll = () => {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed !== null && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  };
  const writeAll = (all) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(all), 'utf8');
  };
  return {
    getItem(key) {
      const all = readAll();
      return Object.prototype.hasOwnProperty.call(all, String(key)) ? all[String(key)] : null;
    },
    setItem(key, value) {
      const all = readAll();
      all[String(key)] = String(value);
      writeAll(all);
    },
    removeItem(key) {
      const all = readAll();
      delete all[String(key)];
      writeAll(all);
    },
    clear() {
      writeAll({});
    },
  };
}

async function settle(times = 24) {
  for (let index = 0; index < times; index += 1) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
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

const record = (index, source = 'rx', text = `line-${index}`) => ({ t: FIXED_NOW + index, s: source, x: `${text}\n` });

function rpcFor(archive, projectKey) {
  return createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: () => projectKey,
  });
}

/**
 * 起一个真实的 SerialLogModel：界面（localStorage）→ 模型 → logs/prune 请求 → 真实 Host。
 * `wire` 收的是模型发出去的请求参数，`hostArgs` 收的是 Host 的 archive.prune 入参。
 */
async function bootLogModel({ storage, handler, wire = [], hostArgs = [], archive = null }) {
  const portModel = {
    getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {},
    refresh: async () => {},
  };
  if (archive !== null) {
    const original = archive.prune.bind(archive);
    archive.prune = async (args) => {
      hostArgs.push({ ...args });
      return original(args);
    };
  }
  const model = new SerialLogModel({
    portModel,
    dshSessionId: 'ds-rework',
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
  return model;
}

// ── 1. A4 真实链路：界面 0 vs Host 构造 3 ───────────────────────────────────
async function a4Zero() {
  say('=== 1. A4 真实链路：界面设 0、Host 构造值 3，5 天前的目录必须保留 ===');
  const directory = tempDir('a4-zero');
  try {
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 3, compressOnClose: false });
    const fiveDay = seed(archive, { projectKey: 'proj-a4', sessionId: 'five-days', records: [record(1)], closedAt: FIXED_NOW - 5 * DAY_MS });
    seed(archive, { projectKey: 'proj-a4', sessionId: 'two-days', records: [record(2)], closedAt: FIXED_NOW - 2 * DAY_MS });
    const today = seed(archive, { projectKey: 'proj-a4', sessionId: 'today', records: [record(3)], closedAt: FIXED_NOW - 1000 });
    const wire = [];
    const hostArgs = [];
    const storage = memoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ logRetentionDays: 0 }));
    const model = await bootLogModel({
      storage,
      archive,
      wire,
      hostArgs,
      handler: createSerialLogRpcHandler({
        service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
        logArchive: archive,
        resolveCallerScope: () => 'proj-a4',
      }),
    });
    try {
      model.openHistoryBrowser();
      await settle();
      const snapshot = model.getSnapshot();
      const prune = snapshot.historyBrowser.prune;
      say(`  界面设置（localStorage）= ${snapshot.logRetentionDays}`);
      say(`  Host 构造值 = 3 天`);
      say(`  下发的请求 = ${JSON.stringify(wire[0])}`);
      say(`  Host 收到 = ${JSON.stringify({ projectKey: hostArgs[0]?.projectKey, days: hostArgs[0]?.days, dryRun: hostArgs[0]?.dryRun })}`);
      say(`  Host 汇总 = ${JSON.stringify({ deleted: prune.deleted, expired: prune.expired, evicted: prune.evicted, crashed: prune.crashed, days: prune.days })}`);
      say(`  5 天前目录还在 = ${fs.existsSync(fiveDay)}；2 天前 = ${fs.existsSync(path.join(archive.projectDirectory('proj-a4'), 'two-days'))}；当天 = ${fs.existsSync(today)}`);
      pass(snapshot.logRetentionDays === 0, '界面设置真的读出来了（0）');
      pass(wire[0].days === 0, '请求参数带 days=0（不是缺省）');
      pass(hostArgs[0]?.days === 0, 'Host 生效的 days 就是 0（构造值 3 没顶替）');
      pass(prune.deleted === 0, `deleted=${prune.deleted}（一个都没删）`);
      pass(fs.existsSync(fiveDay), '5 天前的目录保留');
      pass(fs.existsSync(today), '当天目录保留');
    } finally {
      model.dispose();
    }

    // 反例：同一场景，不传 days（评审复现的旧行为）。Host 回落到构造值 3 → 5 天前被删。
    const contrast = new SerialLogArchive({
      directory: tempDir('a4-contrast'), now: () => FIXED_NOW, retentionDays: 3, compressOnClose: false,
    });
    const contrastDirectory = seed(contrast, { projectKey: 'proj-a4', sessionId: 'five-days', records: [record(1)], closedAt: FIXED_NOW - 5 * DAY_MS });
    const contrastHandler = createSerialLogRpcHandler({
      service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
      logArchive: contrast,
      resolveCallerScope: () => 'proj-a4',
    });
    const oldBehavior = await contrastHandler('logs/prune', { dshSessionId: 'ds-rework' }, undefined, undefined);
    say(`  反例（不带 days，旧行为）：deleted=${oldBehavior.value.deleted}，5 天前目录还在 = ${fs.existsSync(contrastDirectory)}`);
    pass(oldBehavior.value.deleted === 1 && fs.existsSync(contrastDirectory) === false, '不带 days 时 Host 按构造值 3 删除（说明这条用例真的能区分新旧行为）');
    fs.rmSync(contrast.directory, { recursive: true, force: true });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function a4One() {
  say('');
  say('=== 2. A4 真实链路：界面设 1，只删超过 1 天的 ===');
  const directory = tempDir('a4-one');
  try {
    // Host 构造值是 30：只有界面下发的 1 才能删掉 2 天前那个。
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, retentionDays: 30, compressOnClose: false });
    seed(archive, { projectKey: 'proj-a4b', sessionId: 'two-days', records: [record(1)], closedAt: FIXED_NOW - 2 * DAY_MS });
    const today = seed(archive, { projectKey: 'proj-a4b', sessionId: 'today', records: [record(2)], closedAt: FIXED_NOW - 1000 });
    const wire = [];
    const hostArgs = [];
    const storage = memoryStorage();
    storage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify({ logRetentionDays: 1 }));
    const model = await bootLogModel({
      storage,
      archive,
      wire,
      hostArgs,
      handler: createSerialLogRpcHandler({
        service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
        logArchive: archive,
        resolveCallerScope: () => 'proj-a4b',
      }),
    });
    try {
      model.openHistoryBrowser();
      await settle();
      const snapshot = model.getSnapshot();
      const prune = snapshot.historyBrowser.prune;
      const twoDays = path.join(archive.projectDirectory('proj-a4b'), 'two-days');
      say(`  界面设置 = ${snapshot.logRetentionDays}；Host 构造值 = 30 天`);
      say(`  下发的请求 = ${JSON.stringify(wire[0])}`);
      say(`  Host 汇总 = ${JSON.stringify({ deleted: prune.deleted, expired: prune.expired, crashed: prune.crashed, days: prune.days })}`);
      say(`  2 天前目录还在 = ${fs.existsSync(twoDays)}；当天目录还在 = ${fs.existsSync(today)}`);
      pass(wire[0].days === 1 && hostArgs[0]?.days === 1, '请求与 Host 生效值都是 1');
      pass(prune.deleted === 1 && fs.existsSync(twoDays) === false, '2 天前被删（Host 构造值 30 不会删它）');
      pass(prune.expired === 1 && prune.crashed === 0, '记成「保留期到期」，不是崩溃残留');
      pass(fs.existsSync(today), '当天的保留');
    } finally {
      model.dispose();
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── 3. 两条覆盖提示（从真实渲染树里读） ────────────────────────────────────
async function hintEvidence() {
  say('');
  say('=== 3. 过滤范围 / 40000 行覆盖：界面上的提示 ===');
  const historyEntry = {
    key: 'serial:serial-log-1', transport: 'serial', origin: 'human', label: 'COM18', path: 'COM18',
    stableId: 'COM18', dshSessionId: '', projectKey: 'io-workbench-default', lastSessionId: 'serial-log-1',
    createdAt: FIXED_NOW, lastUsedAt: FIXED_NOW, archivedAt: FIXED_NOW,
    lines: [{ text: 'boot ok', hostTime: FIXED_NOW, source: null, kind: 'rx' }],
  };
  const storage = memoryStorage();
  storage.setItem('dsh.serial-log.session-history.v1', JSON.stringify([historyEntry]));
  const page = {
    ok: true,
    value: {
      bytes: Buffer.from([
        { t: 1, s: 'rx', x: 'a\n' },
        { t: 2, s: 'tx', x: 'b\n' },
      ].map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8').toString('base64'),
      eof: false,
      badLines: 0,
      nextOffsetBytes: 100,
    },
  };
  const router = (overrides) => ({
    request: async ({ endpoint }) => overrides[endpoint](),
  });
  const booted = await prepare(boot({
    storage,
    router: {
      request: async ({ endpoint }) => {
        if (endpoint === 'serialLog/session/list') return { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } };
        if (endpoint === 'serialLog/session/current') return { ok: true, value: { session: null } };
        if (endpoint === 'serialLog/logs/sessions') return { ok: true, value: { sessions: [] } };
        if (endpoint === 'serialLog/logs/prune') return { ok: true, value: { deleted: 0, freedBytes: 0, days: 3, errors: [] } };
        if (endpoint === 'serialLog/logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
        if (endpoint === 'serialLog/logs/read') return page;
        return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: endpoint } };
      },
    },
  }));
  booted.logModel.openHistoryBrowser();
  await settle(12);
  await booted.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
  await settle(2);
  let viewer = findAll(renderPanel(booted).tree, node => node.props?.['data-dsl-log-viewer'] === 'serial-log-1')[0];
  findAll(viewer, node => node.props?.['data-dsl-log-source'] === 'true')[0].props.onChange({ target: { value: 'tx' } });
  viewer = findAll(renderPanel(booted).tree, node => node.props?.['data-dsl-log-viewer'] === 'serial-log-1')[0];
  const filterHint = findAll(viewer, node => node.props?.['data-dsl-log-viewer-filter-scope'] === 'true')[0];
  say(`  过滤提示（渲染树里）=「${filterHint === undefined ? '（没有）' : flattenText(filterHint)}」`);
  pass(filterHint !== undefined && flattenText(filterHint).includes('只作用于已加载'), '过滤生效时界面上有「只过滤已加载的页」提示');
  booted.logModel.dispose();

  // 撞 40000 行上限：两页共 40050 行。
  const body = [];
  for (let index = 0; index < 40050; index += 1) body.push(JSON.stringify({ t: index, s: 'rx', x: `line-${index}\n` }));
  const all = Buffer.from(`${body.join('\n')}\n`, 'utf8');
  const firstBreak = all.indexOf(0x0a, Math.floor(all.length / 2)) + 1;
  const bigStorage = memoryStorage();
  bigStorage.setItem('dsh.serial-log.session-history.v1', JSON.stringify([historyEntry]));
  const big = await prepare(boot({
    storage: bigStorage,
    router: {
      request: async ({ endpoint, payload }) => {
        if (endpoint === 'serialLog/session/list') return { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } };
        if (endpoint === 'serialLog/session/current') return { ok: true, value: { session: null } };
        if (endpoint === 'serialLog/logs/sessions') return { ok: true, value: { sessions: [] } };
        if (endpoint === 'serialLog/logs/prune') return { ok: true, value: { deleted: 0, freedBytes: 0, days: 3, errors: [] } };
        if (endpoint === 'serialLog/logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
        if (endpoint === 'serialLog/logs/read') {
          const offset = payload?.offsetBytes ?? 0;
          if (offset === 0) return { ok: true, value: { bytes: all.subarray(0, firstBreak).toString('base64'), eof: false, badLines: 0, nextOffsetBytes: firstBreak } };
          if (offset === firstBreak) return { ok: true, value: { bytes: all.subarray(firstBreak).toString('base64'), eof: true, badLines: 0, nextOffsetBytes: all.length } };
          return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: offset } };
        }
        return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: endpoint } };
      },
    },
  }));
  big.logModel.openHistoryBrowser();
  await settle(12);
  await big.logModel.openLogViewer({ sessionId: 'serial-log-1', directoryName: 'serial-log-1' });
  await settle(2);
  await big.logModel.loadMoreLogLines();
  await settle(2);
  const bigViewer = findAll(renderPanel(big).tree, node => node.props?.['data-dsl-log-viewer'] === 'serial-log-1')[0];
  const coverageHint = findAll(bigViewer, node => node.props?.['data-dsl-log-viewer-coverage'] === 'true')[0];
  say(`  覆盖提示（渲染树里）=「${coverageHint === undefined ? '（没有）' : flattenText(coverageHint)}」`);
  pass(coverageHint !== undefined && flattenText(coverageHint).includes('仅显示最近'), '撞 40000 行上限时界面上有「仅显示最近 N 行」提示（不是控制台）');
  big.logModel.dispose();
}

// ── 4. 删除原因跨进程（台账落盘） ──────────────────────────────────────────
async function ledgerPhase(mode, storageFile) {
  const storage = fileStorage(storageFile);
  if (mode === 'ledger-write') {
    say('=== 4a. 窗口 1（进程 1）：清理删掉一个目录，台账写进 localStorage 文件 ===');
    const historyEntry = {
      key: 'serial:serial-log-1', transport: 'serial', origin: 'human', label: 'COM18', path: 'COM18',
      stableId: 'COM18', dshSessionId: '', projectKey: 'io-workbench-default', lastSessionId: 'serial-log-1',
      createdAt: FIXED_NOW, lastUsedAt: FIXED_NOW, archivedAt: FIXED_NOW,
      lines: [{ text: 'boot ok', hostTime: FIXED_NOW, source: null, kind: 'rx' }],
    };
    storage.setItem('dsh.serial-log.session-history.v1', JSON.stringify([historyEntry]));
    let sessions = [{
      sessionId: 'serial-log-1', directoryName: 'serial-log-1', directoryIndex: 0,
      fileKind: 'ndjson', bytes: 2048, createdAt: FIXED_NOW, closedAt: FIXED_NOW,
    }];
    const booted = await prepare(boot({
      storage,
      router: {
        request: async ({ endpoint }) => {
          if (endpoint === 'serialLog/session/list') return { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } };
          if (endpoint === 'serialLog/session/current') return { ok: true, value: { session: null } };
          if (endpoint === 'serialLog/logs/sessions') return { ok: true, value: { sessions } };
          if (endpoint === 'serialLog/logs/prune') {
            sessions = [];
            return { ok: true, value: { deleted: 1, evicted: 0, crashed: 0, freedBytes: 2048, days: 3, errors: [] } };
          }
          if (endpoint === 'serialLog/logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
          return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: endpoint } };
        },
      },
    }));
    booted.logModel.openHistoryBrowser();
    await settle(30);
    const ledger = storage.getItem('dsh.serial-log.deleted-log-ledger.v1');
    say(`  台账（文件里）= ${ledger}`);
    pass(typeof ledger === 'string' && ledger.includes('"reason":"retention"'), '窗口 1 已把「保留期到期」写进持久台账');
    booted.logModel.dispose();
    return;
  }
  if (mode === 'ledger-read') {
    say('=== 4b. 窗口 2（进程 2，同一份 localStorage 文件）：仍分得清「已删除」与「无记录」 ===');
    const booted = await prepare(boot({
      storage,
      router: {
        request: async ({ endpoint }) => {
          if (endpoint === 'serialLog/session/list') return { ok: true, value: { projectKey: 'io-workbench-default', sessions: [] } };
          if (endpoint === 'serialLog/session/current') return { ok: true, value: { session: null } };
          if (endpoint === 'serialLog/logs/sessions') return { ok: true, value: { sessions: [] } };
          if (endpoint === 'serialLog/logs/prune') return { ok: true, value: { deleted: 0, freedBytes: 0, days: 3, errors: [] } };
          if (endpoint === 'serialLog/logs/settings') return { ok: true, value: { settings: { retentionDays: 3 } } };
          return { ok: false, error: { code: 'serialLog/unknown-endpoint', message: endpoint } };
        },
      },
    }));
    booted.logModel.openHistoryBrowser();
    await settle(20);
    const tree = renderPanel(booted).tree;
    const rows = findAll(tree, node => node.props?.['data-dsl-log-row'] !== undefined);
    const row = rows.find(item => item.props['data-dsl-log-row'] === 'serial-log-1');
    const text = row === undefined ? '' : flattenText(row);
    say(`  新进程渲染出来的行：state=${row?.props['data-dsl-log-state']} 文本=「${text}」`);
    pass(row?.props['data-dsl-log-state'] === 'deleted', '刷新/新窗口之后仍是「已删除」，没有退回「无文件」');
    pass(text.includes('保留期到期'), '原因仍是「保留期到期」');
    // 没有台账记录的会话：如实「无记录」。
    const unknownRow = rows.find(item => item.props['data-dsl-log-row'] !== 'serial-log-1');
    if (unknownRow !== undefined) {
      say(`  另一行（无台账记录）：state=${unknownRow.props['data-dsl-log-state']} 文本=「${flattenText(unknownRow)}」`);
    }
    booted.logModel.dispose();
  }
}

// ── 5. 既有 B 段安全复跑 ───────────────────────────────────────────────────
async function securityEvidence() {
  say('');
  say('=== 5. 既有 B 段安全复跑 ===');
  const directory = tempDir('security');
  try {
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, compressOnClose: false });
    seed(archive, { projectKey: 'proj-a', sessionId: 'serial-log-a', records: [record(1)] });
    seed(archive, { projectKey: 'proj-b', sessionId: 'serial-log-b', records: [record(2)] });
    const handler = createSerialLogRpcHandler({
      service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
      logArchive: archive,
      resolveCallerScope: id => ({ 'dsh-a': 'proj-a', 'dsh-b': 'proj-b' })[id] ?? null,
    });

    const evil = ['..', '../outside', 'a/b', 'a\\b', '', '.', '.hidden', 'serial-log-1~1', 'serial-log-1~1000', 'serial-log-1\u0000x'];
    const outcomes = [];
    for (const directoryName of evil) {
      const result = await handler('logs/read', {
        dshSessionId: 'dsh-a', sessionId: 'serial-log-a', directoryName, offsetBytes: 0, maxBytes: 1024,
      }, undefined, undefined);
      outcomes.push(`${JSON.stringify(directoryName)}=${result.ok ? 'ACCEPTED' : result.error?.code}`);
      pass(result.ok === false, `恶意 directoryName 被拒：${JSON.stringify(directoryName)}`);
    }
    say(`  10 种恶意 directoryName：${outcomes.join('  ')}`);

    // logs/settings 只读：payload 里塞什么都不会改 Host 的设置。
    const before = await handler('logs/settings', {}, undefined, undefined);
    const attacked = await handler('logs/settings', {
      settings: { retentionDays: 999 }, retentionDays: 999, projectKey: 'proj-b', dshSessionId: 'dsh-a',
    }, undefined, undefined);
    const after = await handler('logs/settings', {}, undefined, undefined);
    say(`  logs/settings：攻击前后 retentionDays = ${before.value.settings.retentionDays} → ${after.value.settings.retentionDays}`);
    pass(JSON.stringify(before.value.settings) === JSON.stringify(after.value.settings), 'logs/settings 只读（payload 改不动设置）');
    pass(attacked.ok === true && attacked.value.settings.retentionDays === after.value.settings.retentionDays, '攻击 payload 只被忽略，不被执行');

    // logs/sessions 只列本项目。
    const a = await handler('logs/sessions', { dshSessionId: 'dsh-a' }, undefined, undefined);
    const b = await handler('logs/sessions', { dshSessionId: 'dsh-b' }, undefined, undefined);
    const aNames = a.value.sessions.map(item => item.directoryName);
    const bNames = b.value.sessions.map(item => item.directoryName);
    say(`  logs/sessions：proj-a 看到 ${JSON.stringify(aNames)}；proj-b 看到 ${JSON.stringify(bNames)}`);
    pass(aNames.includes('serial-log-a') && !aNames.includes('serial-log-b'), 'proj-a 只看本项目');
    pass(bNames.includes('serial-log-b') && !bNames.includes('serial-log-a'), 'proj-b 只看本项目');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

const [mode, storageFile] = process.argv.slice(2);
try {
  if (mode === 'ledger-write' || mode === 'ledger-read') {
    if (typeof storageFile !== 'string' || storageFile === '') throw new Error('ledger 阶段需要 storage 文件路径');
    await ledgerPhase(mode, storageFile);
  } else {
    await a4Zero();
    await a4One();
    await hintEvidence();
    await securityEvidence();
    say('');
    say(`结论：${process.exitCode === 1 ? '有 FAIL（见上）' : '全部 PASS'}`);
  }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
