// 终审确认第三轮 · A 段补充：0/负数的界面口径 + 「保存无关设置不许把默认 3 写成用户设置」+ 清空能回到未设置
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
const { boot, renderPanel, findAll, flattenText, makeRouter } = await import(pathToFileURL(`${REPO}/test/client-harness.mjs`).href);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-r3e';
const DS = 'ds-r3e';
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
async function settle(ticks = 30) { for (let i = 0; i < ticks; i += 1) await new Promise(r => setTimeout(r, 0)); }
function seed(archive, sessionId, closedAt) {
  const dir = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW - 1000, s: 'rx', x: `${sessionId}\n` })}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - DAY, closedAt,
  })}\n`, 'utf8');
  return dir;
}

// ── E1：模型层「保存无关设置 / 清空」循环 ──────────────────────────────────────
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-e1-'));
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 30, maxProjectBytes: 0, compressOnClose: false });
  seed(archive, 'five-days', NOW - 5 * DAY);
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });
  const storage = memoryStorage();
  const wire = [];
  const portModel = {
    getSnapshot: () => ({ status: 'idle', ports: [], error: null, selectedStableId: null, lastUpdated: null }),
    subscribe: () => () => {}, refresh: async () => {},
  };
  const model = new SerialLogModel({
    portModel, dshSessionId: DS,
    settingsStore: new SerialLogSettingsStore(storage),
    deletedLedger: new SerialLogDeletedLedger(storage),
    now: () => NOW,
    openSession: async () => ({ ok: true }), closeSession: async () => ({ ok: true }),
    openWebSocket: () => ({ addEventListener() {}, removeEventListener() {}, send() {}, close() {} }),
    listLogSessions: p => handler('logs/sessions', p, undefined, undefined),
    pruneLogs: (p) => { wire.push({ ...p }); return handler('logs/prune', p, undefined, undefined); },
    readLogPage: p => handler('logs/read', p, undefined, undefined),
    logSettings: p => handler('logs/settings', p, undefined, undefined),
  });
  say('');
  say('=== E1 · 保存无关设置 / 设 3 / 再清空 三步循环 ===');
  try {
    // ① 未设置时保存一个无关设置
    model.updateSettingsDraft({ maxLines: 120000 });
    const saved1 = model.saveSettings();
    await settle();
    say(`  ① 只改 maxLines 后 storage = ${JSON.stringify(storage.dump())}`);
    check(saved1.ok === true, '保存成功');
    const stored1 = JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY));
    check(!('logRetentionDays' in stored1), '落盘对象里没有 logRetentionDays（默认 3 没被写成用户设置）', JSON.stringify(stored1));
    check(model.getSnapshot().logRetentionDaysSource === 'unset', 'source 仍是 unset', model.getSnapshot().logRetentionDaysSource);
    model.openHistoryBrowser();
    await settle();
    check(!('days' in (wire[0] ?? {})), '这次 prune 仍然不带 days', JSON.stringify(wire[0]));

    // ② 用户显式设 3
    model.updateSettingsDraft({ logRetentionDays: 3 });
    model.saveSettings();
    await settle();
    const stored2 = JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY));
    say(`  ② 设 3 后 storage = ${JSON.stringify(storage.dump())}`);
    check(stored2.logRetentionDays === 3, '落盘 logRetentionDays=3', JSON.stringify(stored2));
    check(model.getSnapshot().logRetentionDaysSource === 'user', 'source=user');
    model.closeHistoryBrowser();
    model.openHistoryBrowser();
    await settle();
    check(wire[1]?.days === 3, '再次打开面板 → days:3', JSON.stringify(wire[1]));

    // ③ 清空 → 回到「未设置」
    model.updateSettingsDraft({ logRetentionDays: '' });
    model.saveSettings();
    await settle();
    const stored3 = JSON.parse(storage.getItem(SETTINGS_STORAGE_KEY));
    say(`  ③ 清空后 storage = ${JSON.stringify(storage.dump())}`);
    check(!('logRetentionDays' in stored3), '清空后落盘对象里键被删掉', JSON.stringify(stored3));
    check(model.getSnapshot().logRetentionDaysSource === 'unset', 'source 回到 unset');
    check(model.getSnapshot().logRetentionDaysDraft === null, '草稿回到 null（空框）');
    model.closeHistoryBrowser();
    model.openHistoryBrowser();
    await settle();
    check(!('days' in (wire[2] ?? {})), '清空后再 prune 不带 days', JSON.stringify(wire[2]));
  } finally {
    model.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ── E2：0 / 负数在界面上怎么说 ─────────────────────────────────────────────────
for (const value of [0, -1]) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `rev3-e2-${value}-`));
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 30, maxProjectBytes: 0, compressOnClose: false });
  seed(archive, 'five-days', NOW - 5 * DAY);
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
  const storage = memoryStorage({ [SETTINGS_STORAGE_KEY]: JSON.stringify({ logRetentionDays: value }) });
  const booted = boot({ storage, request });
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle();
    const { tree } = renderPanel(booted);
    const prune = findAll(tree, n => n.props?.['data-dsl-prune'] === 'done').map(n => flattenText(n));
    const hint = findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] === 'true').map(n => flattenText(n));
    say('');
    say(`=== E2 · 用户设 ${value}（README：0 或负数 = 不按天删） ===`);
    say(`  prune 提示 = ${JSON.stringify(prune)}`);
    say(`  生效值提示 = ${JSON.stringify(hint)}`);
    check(prune[0]?.includes(`按 ${value} 天保留`), `prune 提示原样写「按 ${value} 天保留」`, prune[0]);
    check(fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'five-days')) === true, '5 天前目录保留（确实没按天删）');
    if (value === 0) {
      check(prune[0]?.includes('0 天') === true, '0 天口径可读（但未说明「0 = 不按天删」）', prune[0]);
    }
  } finally {
    booted.logModel.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-a-extra-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
