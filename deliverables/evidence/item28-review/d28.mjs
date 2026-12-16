/**
 * item 28 评审：D「行号重号」既有缺陷是否真修（前后对照）。
 *
 * 「修前」用**TEMP 里的副本**改回 `this.#lines.length` 当行号基数，不动工作区源码，
 * 所以不需要还原，只需要核对工作区文件 SHA256 全程没变。
 * 运行：node d28.mjs
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const TMP = process.env.TEMP.replace(/\\/g, '/');
const SOURCE = `${WS}/client-src/model/archive-viewer-model.js`;

const say = (...args) => console.log(...args);
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex').toUpperCase();

const beforeHash = sha256(SOURCE);
say(`工作区 model SHA256（开工）= ${beforeHash}`);

// --- 造一个「修前」副本：把行号基数改回驻留行数 --------------------------------
const original = fs.readFileSync(SOURCE, 'utf8');
const buggySource = original.replace(
  'const baseIndex = this.#linesSeen;',
  'const baseIndex = this.#lines.length;',
);
if (buggySource === original) throw new Error('注入点没找到：baseIndex 表达式变了');
const buggyPath = `${TMP}/rev28/model-buggy.mjs`;
fs.writeFileSync(buggyPath, buggySource, 'utf8');
say(`修前副本 = ${buggyPath}（唯一改动：baseIndex 从 #linesSeen 改回 #lines.length）`);

const fixed = await import(`file:///${SOURCE}`);
const buggy = await import(`file:///${buggyPath}`);

function pageBody(start, count, makeText) {
  let body = '';
  for (let i = 0; i < count; i += 1) {
    body += `${JSON.stringify({ t: 1700000000000 + start + i, s: 'rx', x: `${makeText(start + i)}\n` })}\n`;
  }
  return body;
}
function makeHost({ totalLines, linesPerPage, makeText }) {
  const counts = [];
  for (let start = 0; start < totalLines; start += linesPerPage) {
    counts.push({ start, count: Math.min(linesPerPage, totalLines - start) });
  }
  const offsets = [];
  const sizes = [];
  let cursor = 0;
  for (const page of counts) {
    const size = Buffer.byteLength(pageBody(page.start, page.count, makeText), 'utf8');
    offsets.push(cursor); sizes.push(size); cursor += size;
  }
  const byOffset = new Map(offsets.map((offset, index) => [offset, index]));
  return {
    fetchPage(request) {
      const index = byOffset.get(request.offsetBytes);
      if (index === undefined) return Promise.resolve({ ok: false, error: { code: 'x', message: `bad offset ${request.offsetBytes}` } });
      const page = counts[index];
      return Promise.resolve({
        ok: true,
        value: {
          bytes: Buffer.from(pageBody(page.start, page.count, makeText), 'utf8').toString('base64'),
          eof: index === counts.length - 1, badLines: 0,
          nextOffsetBytes: offsets[index] + sizes[index],
        },
      });
    },
  };
}
async function run(mod, options, sessionId) {
  const host = makeHost(options);
  const viewer = new mod.ArchiveViewerModel({ fetchPage: host.fetchPage });
  await viewer.open({ sessionId, directoryName: sessionId });
  let guard = 0;
  while (!viewer.getSnapshot().eof && guard++ < 500) await viewer.loadMore();
  return viewer.getSnapshot();
}
function report(label, snap, uniqueOfText) {
  const indexes = snap.lines.map(line => line.index);
  const unique = new Set(indexes).size === indexes.length;
  const increasing = indexes.every((value, i, array) => i === 0 || value > array[i - 1]);
  const matched = uniqueOfText
    ? snap.lines.every(line => line.index === Number(line.text.replace(/^L0*/, '')))
    : null;
  say(`${label}`);
  say(`  驻留 ${snap.loadedLines} 行 dropped=${snap.droppedOldest}  行号首=${indexes[0]} 尾=${indexes.at(-1)}`);
  say(`  唯一=${unique}（去重 ${new Set(indexes).size}/${indexes.length}）  严格递增=${increasing}`);
  if (uniqueOfText) say(`  行号 == 文本里的真实文件行号：${matched}`);
  if (!unique) {
    const seen = new Set(); const dup = new Set();
    for (const value of indexes) { if (seen.has(value)) dup.add(value); seen.add(value); }
    say(`  重号值 = ${[...dup].join(',')}（共 ${dup.size} 个值重复）`);
    const tail = indexes.slice(-8);
    say(`  尾部行号序列 = ${JSON.stringify(tail)}  ← 重号的直观形状`);
  }
  return { indexes, unique, increasing, matched };
}

say('');
say('===== D1 行闸门 42000 行（每行唯一文本 L000011 形式，可反查文件行号） =====');
{
  const options = { totalLines: 42000, linesPerPage: 1000, makeText: index => `L${String(index + 1).padStart(6, '0')}` };
  const fixedSnap = await run(fixed, options, 'd-row-fixed');
  const fixedReport = report('修后（工作区源码，#linesSeen 基数）', fixedSnap, true);
  const buggySnap = await run(buggy, options, 'd-row-buggy');
  const buggyReport = report('修前（TEMP 副本，#lines.length 基数）', buggySnap, true);
  say(`对照：修前 ${buggyReport.unique ? '不重号' : '重号'} → 修后 ${fixedReport.unique ? '不重号' : '重号'}`);
}

say('');
say('===== D2 字节闸门 90 行 × 100 KB（100 KB 长行把丢旧行提前到 81 行） =====');
{
  const CHARS = 100 * 1024;
  const options = { totalLines: 90, linesPerPage: 1, makeText: () => 'Z'.repeat(CHARS) };
  const fixedSnap = await run(fixed, options, 'd-byte-fixed');
  const fixedReport = report('修后（工作区源码）', fixedSnap, false);
  const buggySnap = await run(buggy, options, 'd-byte-buggy');
  const buggyReport = report('修前（TEMP 副本）', buggySnap, false);
  say(`对照：修前 ${buggyReport.unique ? '不重号' : '重号'} → 修后 ${fixedReport.unique ? '不重号' : '重号'}`);
  say(`修后行号是否等于文件里的真实行号 10..90：${fixedSnap.lines.map(l => l.index).join(',') === Array.from({ length: 81 }, (_, i) => i + 10).join(',')}`);
  say(`修前是否是「重新从 1 编号」：${buggySnap.lines[0].index === 1 ? '是' : '否（从中间某处接着编）'}`);
}

const afterHash = sha256(SOURCE);
say('');
say(`工作区 model SHA256（收工）= ${afterHash}`);
say(`全程未改工作区源码：${beforeHash === afterHash}`);
fs.rmSync(buggyPath, { force: true });
say(`修前副本已删除：${!fs.existsSync(buggyPath)}`);
