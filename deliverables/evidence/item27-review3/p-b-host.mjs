// 终审确认第三轮 · B 段（Host 侧）：removed 逐目录原因 + 边界优先序 + 崩溃残留真实性
// 直接打真实 SerialLogArchive（不经 RPC）， disks 在 %TEMP%。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { SerialLogArchive } = await import(pathToFileURL(`${REPO}/host/log-archive.js`).href);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-r3b';

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0; let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` · ${detail}` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` · ${detail}` : ''}`); }
};

function tempDir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), `rev3-b-${label}-`)); }

function seed(archive, { sessionId, closedAt, pad = 0, mtime = null }) {
  const dir = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify({ t: NOW - 1000, s: 'rx', x: `${sessionId}${'.'.repeat(pad)}\n` })}\n`;
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - 10 * DAY, closedAt,
  })}\n`, 'utf8');
  if (mtime !== null) fs.utimesSync(dir, mtime / 1000, mtime / 1000);
  return dir;
}

function bytesOf(dir) {
  return fs.readdirSync(dir).reduce((sum, name) => {
    const stat = fs.lstatSync(path.join(dir, name));
    return stat.isFile() ? sum + stat.size : sum;
  }, 0);
}

/** 按 removed 建「目录名 → 原因」映射（Host 给的原始数组也留着）。 */
const asMap = removed => Object.fromEntries(removed.map(item => [item.directoryName, item.reason]));

const PROJECT_FIELDS = ['scanned', 'deleted', 'keptActive', 'keptUnfinished', 'keptRetained', 'crashed', 'evicted',
  'freedBytes', 'projectBytes', 'capacityBytes', 'overCapacityBytes', 'errors', 'days', 'dryRun', 'removed'];

// ── B1 · 4 类目录混合（保留期 / 容量 / 崩溃残留 / 保留不动 / 活动保留）────────
{
  const dir = tempDir('mix');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, maxProjectBytes: 0, compressOnClose: false });
  const crashDir = seed(archive, { sessionId: 'crash-old', closedAt: null, mtime: NOW - 4 * DAY });
  const retDir = seed(archive, { sessionId: 'ret-5d', closedAt: NOW - 5 * DAY });
  const capDir = seed(archive, { sessionId: 'cap-1d', closedAt: NOW - 1 * DAY });
  const keepDir = seed(archive, { sessionId: 'keep-today', closedAt: NOW - 1000 });
  const liveDir = seed(archive, { sessionId: 'live-1', closedAt: NOW - 2000 });
  const sizes = { crash: bytesOf(crashDir), ret: bytesOf(retDir), cap: bytesOf(capDir), keep: bytesOf(keepDir), live: bytesOf(liveDir) };
  const survivorsBytes = sizes.cap + sizes.keep + sizes.live;
  const maxBytes = survivorsBytes - sizes.cap; // 只够淘汰 cap-1d
  say('');
  say('=== B1 · 5 个目录混合：retention / capacity / crash-residue / 保留不动 / 活动保留 ===');
  say(`  目录字节 = ${JSON.stringify(sizes)}；survivors 合计 = ${survivorsBytes}；maxBytes = ${maxBytes}`);
  say(`  期望：crash-old=crash-residue，ret-5d=retention，cap-1d=capacity，keep-today/live-1 不动`);

  const dry = await archive.prune({ projectKey: PROJECT, days: 3, dryRun: true, activeSessionIds: ['live-1'], maxBytes });
  say(`  dryRun summary = ${JSON.stringify({ deleted: dry.deleted, crashed: dry.crashed, evicted: dry.evicted, keptActive: dry.keptActive, keptRetained: dry.keptRetained, keptUnfinished: dry.keptUnfinished, removed: dry.removed })}`);
  const dryMap = asMap(dry.removed);
  check(dryMap['crash-old'] === 'crash-residue', 'dryRun：crash-old = crash-residue', dryMap['crash-old']);
  check(dryMap['ret-5d'] === 'retention', 'dryRun：ret-5d = retention', dryMap['ret-5d']);
  check(dryMap['cap-1d'] === 'capacity', 'dryRun：cap-1d = capacity', dryMap['cap-1d']);
  check(dry.removed.length === 3, 'dryRun：removed 恰好 3 条', String(dry.removed.length));
  check(dry.deleted === dry.removed.length, 'dryRun：deleted === removed.length', `${dry.deleted}/${dry.removed.length}`);
  check(!dry.removed.some(item => item.directoryName === 'keep-today' || item.directoryName === 'live-1'), 'dryRun：保留目录不在 removed 里');
  check(dry.keptActive === 1, 'dryRun：keptActive=1（live-1）', String(dry.keptActive));
  check(dry.keptRetained === 2, 'dryRun：keptRetained=2（保留期阶段留下的 cap-1d + keep-today；cap-1d 后被容量淘汰，口径与基线一致）', String(dry.keptRetained));
  check(fs.existsSync(crashDir) && fs.existsSync(retDir) && fs.existsSync(capDir), 'dryRun 真的没删');

  const real = await archive.prune({ projectKey: PROJECT, days: 3, dryRun: false, activeSessionIds: ['live-1'], maxBytes });
  say(`  real  summary = ${JSON.stringify({ deleted: real.deleted, crashed: real.crashed, evicted: real.evicted, keptActive: real.keptActive, keptRetained: real.keptRetained, keptUnfinished: real.keptUnfinished, freedBytes: real.freedBytes, removed: real.removed })}`);
  const realMap = asMap(real.removed);
  check(JSON.stringify(real.removed) === JSON.stringify(dry.removed), 'dryRun 与真删的 removed 完全一致');
  check(realMap['crash-old'] === 'crash-residue' && realMap['ret-5d'] === 'retention' && realMap['cap-1d'] === 'capacity', '真删：三类原因逐目录正确');
  check(real.deleted === 3 && real.removed.length === 3, '真删：deleted=3 且 === removed.length');
  check(fs.existsSync(crashDir) === false && fs.existsSync(retDir) === false && fs.existsSync(capDir) === false, '三个目录真的被删');
  check(fs.existsSync(keepDir) === true && fs.existsSync(liveDir) === true, '保留目录与活动目录都还在');
  check(real.crashed === 1 && real.evicted === 1, 'crashed=1 evicted=1', `crashed=${real.crashed} evicted=${real.evicted}`);
  check(Math.abs(real.freedBytes - (sizes.crash + sizes.ret + sizes.cap)) <= 2, 'freedBytes 与三个目录字节一致', `${real.freedBytes} vs ${sizes.crash + sizes.ret + sizes.cap}`);
  check(PROJECT_FIELDS.every(k => Object.prototype.hasOwnProperty.call(real, k)), '既有字段一个不少 + 新增 removed', PROJECT_FIELDS.join(','));
  fs.rmSync(dir, { recursive: true, force: true });
}

// （边界优先序单独在 p-b-boundary.mjs 里钉，见报告 §2.2）

// ── B3 · 崩溃残留必须真的是崩溃残留 ──────────────────────────────────────────────
{
  const dir = tempDir('crash');
  const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, maxProjectBytes: 0, compressOnClose: false });
  const closedOld = seed(archive, { sessionId: 'closed-5d', closedAt: NOW - 5 * DAY });
  const unclosedOld = seed(archive, { sessionId: 'unclosed-4d', closedAt: null, mtime: NOW - 4 * DAY });
  const unclosedFresh = seed(archive, { sessionId: 'unclosed-fresh', closedAt: null, mtime: NOW - 10 * 60 * 1000 });
  const closedFresh = seed(archive, { sessionId: 'closed-today', closedAt: NOW - 1000 });
  say('');
  say('=== B3 · 崩溃残留真实性：正常收尾的会话绝不能被标 crash-residue ===');
  const summary = await archive.prune({ projectKey: PROJECT, days: 3, dryRun: false });
  say(`  removed = ${JSON.stringify(summary.removed)}；crashed=${summary.crashed} keptUnfinished=${summary.keptUnfinished} keptRetained=${summary.keptRetained}`);
  const map = asMap(summary.removed);
  check(map['closed-5d'] === 'retention', '正常收尾且超期 → retention（不是 crash-residue）', map['closed-5d']);
  check(map['unclosed-4d'] === 'crash-residue', '未 closedAt 且 mtime 陈旧 → crash-residue', map['unclosed-4d']);
  check(!('unclosed-fresh' in map) && fs.existsSync(unclosedFresh) === true, '未收尾但新鲜 → 不删、不标崩溃', String(map['unclosed-fresh']));
  check(!('closed-today' in map) && fs.existsSync(closedFresh) === true, '当天正常收尾 → 保留');
  check(summary.crashed === 1, 'crashed=1（只有真正的崩溃残留）', String(summary.crashed));
  check(fs.existsSync(closedOld) === false && fs.existsSync(unclosedOld) === false, '该删的两个都删了');
  fs.rmSync(dir, { recursive: true, force: true });
}

say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.writeFileSync(path.join(os.tmpdir(), 'rev3', 'p-b-host-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
