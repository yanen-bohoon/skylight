// 终审确认第三轮 · A 段界面：四种来源各渲染一次（真实 client.js 渲染树）
// 走真实产品入口：client.js → 面板 → SerialLogModel → logs/prune/settings → 真实 RPC handler → 真实 SerialLogArchive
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
const PROJECT = 'proj-r3ui';
const DS = 'ds-r3ui';
const SETTINGS_KEY = 'dsh.serial-log.settings.v1';

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0; let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` · ${detail}` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` · ${detail}` : ''}`); }
};

function memoryStorage(initial = null, { throwGet = false } = {}) {
  const state = new Map(Object.entries(initial ?? {}));
  return {
    getItem(key) {
      if (throwGet) throw new Error('SecurityError: localStorage is blocked');
      return state.has(key) ? state.get(key) : null;
    },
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
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - 3600000, closedAt,
  })}\n`, 'utf8');
  return dir;
}

function textOfNode(node) { return node === null || node === undefined ? '' : flattenText(node); }

function makeRouterWithScope() {
  return makeRouter({ 'serialLog/session/list': { ok: true, value: { projectKey: PROJECT, sessions: [] } } });
}

async function renderState(label, safe, storage) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), `rev3-a-ui-${safe}-`));
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 30, maxProjectBytes: 0, compressOnClose: false });
  seed(archive, 'five-days', NOW - 5 * DAY);
  seed(archive, 'today', NOW - 1000);
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });
  const base = makeRouterWithScope();
  const request = ({ endpoint, payload }) => {
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (['logs/sessions', 'logs/prune', 'logs/read', 'logs/settings'].includes(short)) {
      return handler(short, payload, undefined, undefined);
    }
    return base.request({ endpoint, payload });
  };
  const booted = boot({ storage, request });
  const wire = [];
  const originalCall = booted.ctx.connection.rpc.call;
  booted.ctx.connection.rpc.call = (channel, endpoint, payload, signal) => {
    if (String(endpoint).endsWith('logs/prune')) wire.push({ ...payload });
    return originalCall(channel, endpoint, payload, signal);
  };
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle();
    booted.logModel.setSettingsOpen(true);
    await settle();
    const { tree } = renderPanel(booted);
    const input = findAll(tree, n => n.props?.['data-dsl-log-retention'] === 'true')[0] ?? null;
    const follows = findAll(tree, n => n.props?.['data-dsl-log-retention-follows-host'] === 'true');
    const effective = findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] === 'true');
    const prune = findAll(tree, n => n.props?.['data-dsl-prune'] === 'done');
    const failed = findAll(tree, n => n.props?.['data-dsl-prune'] === 'failed');
    const allText = flattenText(tree);
    const snapshot = booted.logModel.getSnapshot();
    const result = {
      wire: wire[0] ?? null,
      inputValue: input?.props?.value ?? null,
      placeholder: input?.props?.placeholder ?? null,
      followsCount: follows.length,
      followsText: follows.map(textOfNode),
      effectiveText: effective.map(textOfNode),
      pruneText: prune.map(textOfNode),
      pruneFailedText: failed.map(textOfNode),
      pruneSnapshot: snapshot.historyBrowser?.prune ?? null,
      source: snapshot.logRetentionDaysSource,
      snapshotDays: snapshot.logRetentionDays,
      allText,
      fiveDaysExists: fs.existsSync(path.join(archive.projectDirectory(PROJECT), 'five-days')),
    };
    say('');
    say(`=== 界面 ${label} ===`);
    say(`  storage = ${JSON.stringify(storage.dump())}`);
    say(`  RPC payload = ${JSON.stringify(result.wire)}`);
    say(`  输入框 value=${JSON.stringify(result.inputValue)} placeholder=${JSON.stringify(result.placeholder)}`);
    say(`  来源 = ${result.source} / 快照天数 = ${JSON.stringify(result.snapshotDays)}`);
    say(`  跟随 Host 提示（${result.followsCount} 条）= ${JSON.stringify(result.followsText)}`);
    say(`  Host 生效值提示 = ${JSON.stringify(result.effectiveText)}`);
    say(`  prune 提示 = ${JSON.stringify(result.pruneText)}`);
    say(`  prune 失败提示 = ${JSON.stringify(result.pruneFailedText)}`);
    say(`  Host 汇总 = ${JSON.stringify(result.pruneSnapshot)}`);
    return result;
  } finally {
    booted.logModel.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

// ① missing：storage 全空
{
  const r = await renderState('① missing（storage 清空）', 'missing', memoryStorage());
  check(!('days' in (r.wire ?? {})), '请求里没有 days');
  check(r.inputValue === '', '输入框为空', JSON.stringify(r.inputValue));
  check(r.placeholder === '未设置', 'placeholder=未设置', String(r.placeholder));
  check(r.followsCount === 1 && r.followsText[0].includes('未设置') && r.followsText[0].includes('30 天'), '显示「未设置（跟随 Host 当前生效值：30 天）」', r.followsText[0]);
  check(r.pruneSnapshot?.ok === true, 'prune 成功', JSON.stringify(r.pruneSnapshot));
  check(r.pruneText[0]?.includes('未设置保留天数（按 Host 当前生效值 30 天）'), 'prune 提示写「按 Host 当前生效值 30 天」', r.pruneText[0]);
  check(!r.allText.includes('按 3 天保留'), '整块面板文本里不出现「按 3 天保留」');
  check(r.pruneSnapshot?.deleted === 0, 'deleted=0', String(r.pruneSnapshot?.deleted));
  check(r.fiveDaysExists === true, '5 天前目录保留');
  check(r.effectiveText.join('').includes('30 天'), 'Host 生效值写 30 天', r.effectiveText[0]);
}
// ② user=3
{
  const r = await renderState('② user（键存在且值=3）', 'user', memoryStorage({ [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 3 }) }));
  check(r.wire?.days === 3, '请求里 days:3', JSON.stringify(r.wire));
  check(String(r.inputValue) === '3', '输入框显示 3', JSON.stringify(r.inputValue));
  check(r.followsCount === 0, '用户设过 → 不显示「跟随 Host」', String(r.followsCount));
  check(r.pruneText[0]?.includes('按 3 天保留'), 'prune 提示写按 3 天保留', r.pruneText[0]);
  check(r.pruneSnapshot?.deleted === 1, 'deleted=1', String(r.pruneSnapshot?.deleted));
  check(r.fiveDaysExists === false, '5 天前被删（days:3 真生效）');
}
// ③ invalid
{
  const r = await renderState('③ invalid（值 "abc"）', 'invalid', memoryStorage({ [SETTINGS_KEY]: JSON.stringify({ logRetentionDays: 'abc' }) }));
  check(!('days' in (r.wire ?? {})), '请求里没有 days');
  check(r.inputValue === '', '输入框为空', JSON.stringify(r.inputValue));
  check(r.followsText[0]?.includes('设置值无效') && r.followsText[0].includes('30 天'), '显示「设置值无效（跟随 Host 当前生效值：30 天）」', r.followsText[0]);
  check(!r.allText.includes('按 3 天保留'), '不出现「按 3 天保留」');
  check(r.pruneSnapshot?.deleted === 0, 'deleted=0', String(r.pruneSnapshot?.deleted));
  check(r.fiveDaysExists === true, '5 天前目录保留');
}
// ④ unavailable（getItem 抛异常）
{
  const r = await renderState('④ unavailable（getItem 抛异常）', 'unavailable', memoryStorage(null, { throwGet: true }));
  check(!('days' in (r.wire ?? {})), '请求里没有 days');
  check(r.inputValue === '', '输入框为空', JSON.stringify(r.inputValue));
  check(r.followsText[0]?.includes('设置读不到') && r.followsText[0].includes('30 天'), '显示「设置读不到（跟随 Host 当前生效值：30 天）」', r.followsText[0]);
  check(!r.allText.includes('按 3 天保留'), '不出现「按 3 天保留」');
  check(r.pruneSnapshot?.deleted === 0, 'deleted=0', String(r.pruneSnapshot?.deleted));
  check(r.fiveDaysExists === true, '5 天前目录保留');
}
// ⑤ Host 读不到（logs/settings 失败）：不许写死 3
{
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-a-ui-nohost-'));
  const archive = new SerialLogArchive({ directory, now: () => NOW, retentionDays: 30, maxProjectBytes: 0, compressOnClose: false });
  seed(archive, 'five-days', NOW - 5 * DAY);
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: null,
    resolveCallerScope: id => (id === DS ? PROJECT : null),
  });
  const base = makeRouterWithScope();
  const request = ({ endpoint, payload }) => {
    const short = String(endpoint).replace(/^serialLog\//, '');
    if (['logs/sessions', 'logs/prune', 'logs/read', 'logs/settings'].includes(short)) return handler(short, payload, undefined, undefined);
    return base.request({ endpoint, payload });
  };
  const booted = boot({ storage: memoryStorage(), request });
  try {
    booted.logModel.setDshSessionId(DS);
    await settle();
    booted.logModel.openHistoryBrowser();
    await settle();
    booted.logModel.setSettingsOpen(true);
    await settle();
    const { tree } = renderPanel(booted);
    const follows = findAll(tree, n => n.props?.['data-dsl-log-retention-follows-host'] === 'true').map(textOfNode);
    const effective = findAll(tree, n => n.props?.['data-dsl-log-retention-effective'] === 'true').map(textOfNode);
    const prune = findAll(tree, n => n.props?.['data-dsl-prune'] === 'done').map(textOfNode);
    const allText = flattenText(tree);
    say('');
    say('=== 界面 ⑤ Host 的 logs/settings 读不到（归档不可用） ===');
    say(`  跟随 Host 提示 = ${JSON.stringify(follows)}`);
    say(`  Host 生效值提示 = ${JSON.stringify(effective)}`);
    say(`  prune 提示 = ${JSON.stringify(prune)}`);
    check(follows[0]?.includes('当前读不到'), '跟随提示明说「当前读不到」', follows[0]);
    check(effective[0]?.includes('读不到'), '生效值提示写「读不到」，不显示 3', effective[0]);
    check(!follows.join('').includes('3 天') && !effective.join('').includes('3 天'), '两种提示都不出现 3 天');
    check(!allText.includes('按 3 天保留'), '整块文本不出现「按 3 天保留」');
  } finally {
    booted.logModel.dispose();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-a-ui-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
