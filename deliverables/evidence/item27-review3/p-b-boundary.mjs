// 终审确认第三轮 · B 段（Host 侧）边界专用：同一批里既有「超期」也有「超容量」目录
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const REPO = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { SerialLogArchive } = await import(pathToFileURL(`${REPO}/host/log-archive.js`).href);

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-r3b2';

const out = [];
const say = (...a) => { const s = a.join(' '); out.push(s); console.log(s); };
let pass = 0; let fail = 0;
const check = (ok, label, detail = '') => {
  if (ok) { pass += 1; say(`  [PASS] ${label}${detail ? ` · ${detail}` : ''}`); }
  else { fail += 1; say(`  [FAIL] ${label}${detail ? ` · ${detail}` : ''}`); }
};

function seed(archive, { sessionId, closedAt, pad = 0 }) {
  const dir = path.join(archive.projectDirectory(PROJECT), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW - 1000, s: 'rx', x: `${sessionId}${'.'.repeat(pad)}\n` })}\n`, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: NOW - 10 * DAY, closedAt,
  })}\n`, 'utf8');
  return dir;
}
const bytesOf = dir => fs.readdirSync(dir).reduce((sum, name) => {
  const stat = fs.lstatSync(path.join(dir, name));
  return stat.isFile() ? sum + stat.size : sum;
}, 0);
const asMap = removed => Object.fromEntries(removed.map(item => [item.directoryName, item.reason]));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-b2-'));
const archive = new SerialLogArchive({ directory: dir, now: () => NOW, retentionDays: 3, maxProjectBytes: 0, compressOnClose: false });
const oldA = seed(archive, { sessionId: 'old-a', closedAt: NOW - 10 * DAY, pad: 40 });
const oldB = seed(archive, { sessionId: 'old-b', closedAt: NOW - 9 * DAY, pad: 40 });
const mid = seed(archive, { sessionId: 'fresh-mid', closedAt: NOW - 2 * DAY, pad: 40 });
const keep = seed(archive, { sessionId: 'keep-new', closedAt: NOW - 1000, pad: 40 });
const sizes = { oldA: bytesOf(oldA), oldB: bytesOf(oldB), mid: bytesOf(mid), keep: bytesOf(keep) };
// 容量上限 = 只够留 keep-new：survivor 里最旧的 fresh-mid 必被淘汰。
// old-a / old-b 比 fresh-mid 更旧，如果容量阶段先跑，它们必然先被淘汰——它们却被标 retention。
const maxBytes = sizes.keep;

say('');
say('=== B2 · 单批 4 目录：old-a(10d)/old-b(9d) 既超 3 天、又比 survivor 更旧；maxBytes 只够留 keep-new ===');
say(`  字节 = ${JSON.stringify(sizes)}；survivors 合计 = ${sizes.mid + sizes.keep}；maxBytes = ${maxBytes}`);
say(`  若按「保留期 vs 容量谁先」不明：old-a/old-b 完全符合容量淘汰顺序（最旧），也完全符合超期。`);

const dry = await archive.prune({ projectKey: PROJECT, days: 3, dryRun: true, maxBytes });
say(`  dryRun removed = ${JSON.stringify(dry.removed)}`);
say(`  dryRun 计数 = deleted=${dry.deleted} evicted=${dry.evicted} crashed=${dry.crashed} keptRetained=${dry.keptRetained} keptActive=${dry.keptActive}`);
const dryMap = asMap(dry.removed);
check(dryMap['old-a'] === 'retention', 'old-a（超期）→ retention', dryMap['old-a']);
check(dryMap['old-b'] === 'retention', 'old-b（超期）→ retention', dryMap['old-b']);
check(dryMap['fresh-mid'] === 'capacity', 'fresh-mid（未超期、只超容量）→ capacity', dryMap['fresh-mid']);
check(!('keep-new' in dryMap), 'keep-new 保留，不在 removed 里');
check(dry.evicted === 1, 'evicted=1（容量只碰了 fresh-mid，没碰更旧的 old-a/old-b）', String(dry.evicted));
check(dry.deleted === dry.removed.length && dry.deleted === 3, 'deleted=3 === removed.length', `${dry.deleted}/${dry.removed.length}`);

const real = await archive.prune({ projectKey: PROJECT, days: 3, dryRun: false, maxBytes });
say(`  real  removed = ${JSON.stringify(real.removed)}；deleted=${real.deleted} evicted=${real.evicted}`);
check(JSON.stringify(real.removed) === JSON.stringify(dry.removed), '真删与 dryRun 的 removed 一致');
check(fs.existsSync(oldA) === false && fs.existsSync(oldB) === false && fs.existsSync(mid) === false && fs.existsSync(keep) === true, '磁盘结果与 removed 一致');
check(asMap(real.removed)['old-a'] === 'retention' && asMap(real.removed)['fresh-mid'] === 'capacity', '优先级在真删里同样成立');

// 再补一条：只超期、容量上限为 0（关掉容量层）时也只是 retention
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-b2b-'));
const archive2 = new SerialLogArchive({ directory: dir2, now: () => NOW, retentionDays: 3, maxProjectBytes: 0, compressOnClose: false });
const onlyOld = seed(archive2, { sessionId: 'old-only', closedAt: NOW - 10 * DAY });
const summary2 = await archive2.prune({ projectKey: PROJECT, days: 3, dryRun: false, maxBytes: 0 });
say(`  容量层关闭（maxBytes=0）：removed = ${JSON.stringify(summary2.removed)}`);
check(asMap(summary2.removed)['old-only'] === 'retention', '容量层关闭时超期目录仍记 retention');
check(fs.existsSync(onlyOld) === false, '目录被删');

fn: {
  // 干净的收尾
}
fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(dir2, { recursive: true, force: true });
say('');
say(`SUMMARY pass=${pass} fail=${fail}`);
fs.appendFileSync(path.join(os.tmpdir(), 'rev3', 'p-b-host-output.txt'), `${out.join('\n')}\n`, 'utf8');
if (fail > 0) process.exitCode = 1;
