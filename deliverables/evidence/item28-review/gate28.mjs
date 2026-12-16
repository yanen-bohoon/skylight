/**
 * item 28 评审：查看器双闸门（行数 + 估算字节）的独立实跑。
 *
 * 只 import 工作区的源码，不改它；所有上限都用构造参数逼，不靠 4 万行堆出来。
 * 运行：node --expose-gc gate28.mjs
 */
const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const M = await import(`file:///${WS}/client-src/model/archive-viewer-model.js`);
const { ArchiveViewerModel, MAX_VIEWER_BYTES, MAX_VIEWER_LINES, estimateViewerLineBytes } = M;

const out = [];
function say(line = '') { out.push(String(line)); console.log(line); }
function section(title) { say(''); say(`===== ${title} =====`); }

const T0 = 1700000000000;
const ascii = n => 'X'.repeat(n);
const cjk = n => '\u4e2d'.repeat(n);

/** 一页正文（多行 ndjson）。 */
function pageBody(start, count, makeText) {
  let body = '';
  for (let i = 0; i < count; i += 1) {
    const index = start + i;
    body += `${JSON.stringify({ t: T0 + index, s: 'rx', x: `${makeText(index)}\n` })}\n`;
  }
  return body;
}

/**
 * 假 Host：按 pages 计划分页，offset 用**真实字节**累加（不是字符数），
 * 正文按需生成（不长期持有大字符串，heap 计量才干净）。
 */
function makeHost({ totalLines, linesPerPage = 1, makeText }) {
  const counts = [];
  for (let start = 0; start < totalLines; start += linesPerPage) {
    counts.push({ start, count: Math.min(linesPerPage, totalLines - start) });
  }
  const offsets = [];
  let cursor = 0;
  const pageBytes = [];
  for (const page of counts) {
    const size = Buffer.byteLength(pageBody(page.start, page.count, makeText), 'utf8');
    offsets.push(cursor);
    pageBytes.push(size);
    cursor += size;
  }
  const byOffset = new Map(offsets.map((offset, index) => [offset, index]));
  const host = {
    calls: 0,
    fetchPage(request) {
      host.calls += 1;
      const index = byOffset.get(request.offsetBytes);
      if (index === undefined) {
        return Promise.resolve({ ok: false, error: { code: 'serialLog/log-read-failed', message: `unexpected offset ${request.offsetBytes}` } });
      }
      const page = counts[index];
      const body = pageBody(page.start, page.count, makeText);
      return Promise.resolve({
        ok: true,
        value: {
          bytes: Buffer.from(body, 'utf8').toString('base64'),
          eof: index === counts.length - 1,
          badLines: 0,
          nextOffsetBytes: offsets[index] + pageBytes[index],
        },
      });
    },
  };
  return host;
}

async function loadAll(viewer, { maxPages = 100000 } = {}) {
  let guard = 0;
  while (!viewer.getSnapshot().eof && viewer.getSnapshot().pagesLoaded < maxPages) {
    await viewer.loadMore();
    guard += 1;
    if (guard > maxPages + 10) throw new Error('loadAll did not converge');
  }
  return viewer.getSnapshot();
}

function indicesOf(snapshot) { return snapshot.lines.map(line => line.index); }

// ---------------------------------------------------------------- A1 行闸门
section('A1 行数闸门单独生效（默认 40000 行；字节闸门放到无穷）');
{
  const host = makeHost({ totalLines: 40010, linesPerPage: 1000, makeText: () => ascii(12) });
  const viewer = new ArchiveViewerModel({
    fetchPage: host.fetchPage,
    maxResidentLines: 40000,
    maxResidentBytes: Number.MAX_SAFE_INTEGER,
  });
  await viewer.open({ sessionId: 'row-gate', directoryName: 'row-gate' });
  while (viewer.getSnapshot().loadedLines < 40000 && !viewer.getSnapshot().eof) await viewer.loadMore();
  const at40000 = viewer.getSnapshot();
  say(`第 40000 行时：loadedLines=${at40000.loadedLines} droppedOldest=${at40000.droppedOldest} `
    + `residentBytes=${at40000.residentBytes}（每行 12 码元 ×2 = 24 B）`);
  say(`  行号首尾 = ${at40000.lines[0].index} .. ${at40000.lines.at(-1).index}，去重后 ${new Set(indicesOf(at40000)).size} 个`);
  say(`  coverageLimited=${at40000.coverageLimited}`);
  await loadAll(viewer);
  const after = viewer.getSnapshot();
  say(`第 40010 行时：loadedLines=${after.loadedLines} droppedOldest=${after.droppedOldest} `
    + `residentBytes=${after.residentBytes}  pagesLoaded=${after.pagesLoaded}`);
  say(`  行号 = ${after.lines[0].index} .. ${after.lines.at(-1).index}；唯一=${new Set(indicesOf(after)).size === after.lines.length}`);
  say(`  第 40000/40001 行结论：驻留行数在 40000 处停住（多出来的 10 行把最旧 10 行挤掉了）`);
  say(`  字节闸门是否可能触发：residentBytes=${after.residentBytes} vs 上限 ${MAX_VIEWER_BYTES} → 离上限 ${(MAX_VIEWER_BYTES / after.residentBytes).toFixed(1)} 倍`);
}

// ---------------------------------------------------------------- A2 字节闸门
section('A2 字节闸门单独生效（100 KB 长行 ×90 页，默认 16 MiB / 40000 行）');
{
  const CHARS = 100 * 1024;
  const host = makeHost({ totalLines: 90, linesPerPage: 1, makeText: () => ascii(CHARS) });
  const perLine = estimateViewerLineBytes({ text: ascii(CHARS) });
  const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage });
  await viewer.open({ sessionId: 'byte-gate', directoryName: 'byte-gate' });
  const snap = await loadAll(viewer);
  const independent = snap.lines.reduce((sum, line) => sum + line.text.length * 2, 0);
  const independentChars = snap.lines.reduce((sum, line) => sum + line.text.length, 0);
  say(`每行文本 ${CHARS} 码元 → 记账 ${perLine} B（${(perLine / 1024).toFixed(2)} KiB）`);
  say(`页数=${snap.pagesLoaded}（Host 收到 ${host.calls} 次请求）  loadedLines=${snap.loadedLines}  droppedOldest=${snap.droppedOldest}`);
  say(`记账 residentBytes=${snap.residentBytes} B (${(snap.residentBytes / 1048576).toFixed(4)} MiB)`);
  say(`独立复算 Σ2×length=${independent} B，字符总数=${independentChars}（记账是否等于复算：${independent === snap.residentBytes}）`);
  say(`上限 residentLimitBytes=${snap.residentLimitBytes} B；residentLimit(行)=${snap.residentLimit}`);
  say(`边界：再多留一行 = ${snap.residentBytes + perLine} B > 上限？ ${snap.residentBytes + perLine > MAX_VIEWER_BYTES}`);
  say(`  上限 - 驻留 = ${MAX_VIEWER_BYTES - snap.residentBytes} B，每行 ${perLine} B → 余量不足一行，只能再放 0 行`);
  say(`行号 = ${snap.lines[0].index} .. ${snap.lines.at(-1).index}；唯一=${new Set(indicesOf(snap)).size === snap.loadedLines}；升序=${indicesOf(snap).every((v, i, a) => i === 0 || v > a[i - 1])}`);
  say(`这一场行闸门远未到：loadedLines=${snap.loadedLines} << ${MAX_VIEWER_LINES}`);
  let kept = 90; let bytes = 90 * perLine; let dropped = 0;
  while (kept > 0 && bytes > MAX_VIEWER_BYTES) { bytes -= perLine; kept -= 1; dropped += 1; }
  say(`独立模拟预期：kept=${kept} dropped=${dropped} bytes=${bytes}（与实测一致：${kept === snap.loadedLines && bytes === snap.residentBytes}）`);
}

// ---------------------------------------------------------------- A3 释放顺序
section('A3 释放顺序（两个闸门各验一次，逐页行号序列）');
{
  const lineHost = makeHost({ totalLines: 6, linesPerPage: 1, makeText: () => ascii(10) });
  const byLine = new ArchiveViewerModel({
    fetchPage: lineHost.fetchPage, maxResidentLines: 4, maxResidentBytes: Number.MAX_SAFE_INTEGER,
  });
  await byLine.open({ sessionId: 'order-line', directoryName: 'order-line' });
  const lineSeq = [indicesOf(byLine.getSnapshot())];
  while (byLine.getSnapshot().pagesLoaded < 6) { await byLine.loadMore(); lineSeq.push(indicesOf(byLine.getSnapshot())); }
  say(`行闸门（上限 4 行）：${JSON.stringify(lineSeq)}  dropped=${byLine.getSnapshot().droppedOldest}`);

  const byteHost = makeHost({ totalLines: 5, linesPerPage: 1, makeText: () => ascii(10) });
  const byByte = new ArchiveViewerModel({
    fetchPage: byteHost.fetchPage, maxResidentLines: 1000, maxResidentBytes: 60,
  });
  await byByte.open({ sessionId: 'order-byte', directoryName: 'order-byte' });
  const byteSeq = [indicesOf(byByte.getSnapshot())];
  while (byByte.getSnapshot().pagesLoaded < 5) { await byByte.loadMore(); byteSeq.push(indicesOf(byByte.getSnapshot())); }
  say(`字节闸门（20 B/行，上限 60 B）：${JSON.stringify(byteSeq)}  dropped=${byByte.getSnapshot().droppedOldest} residentBytes=${byByte.getSnapshot().residentBytes}`);
  say(`判据：每次只丢 1 条、丢的是序列头（最旧），保留最新连续尾段；`);
  say(`  行闸门是否为「从最新丢」：${JSON.stringify(lineSeq.at(-1)) === JSON.stringify([4, 5, 6]) ? '是（缺陷）' : '否'}`);
  say(`  是否「一次清空」：${byteSeq.some(seq => seq.length === 0) ? '有清空' : '无清空'}`);
}

// ---------------------------------------------------------------- A4 互不掩盖
section('A4 两道闸门互不掩盖（人造两个场景）');
{
  const aHost = makeHost({ totalLines: 8, linesPerPage: 1, makeText: () => ascii(10) });
  const a = new ArchiveViewerModel({ fetchPage: aHost.fetchPage, maxResidentLines: 10000, maxResidentBytes: 100 });
  await a.open({ sessionId: 'a4-a', directoryName: 'a4-a' });
  const aSnap = await loadAll(a);
  say(`a) 行上限 10000 / 字节上限 100：loadedLines=${aSnap.loadedLines} residentBytes=${aSnap.residentBytes} `
    + `dropped=${aSnap.droppedOldest} → 行数远未到上限，字节闸门单独把它压住`);

  const bHost = makeHost({ totalLines: 8, linesPerPage: 1, makeText: () => ascii(10) });
  const b = new ArchiveViewerModel({ fetchPage: bHost.fetchPage, maxResidentLines: 5, maxResidentBytes: MAX_VIEWER_BYTES });
  await b.open({ sessionId: 'a4-b', directoryName: 'a4-b' });
  const bSnap = await loadAll(b);
  say(`b) 行上限 5 / 字节上限 16 MiB：loadedLines=${bSnap.loadedLines} residentBytes=${bSnap.residentBytes} `
    + `dropped=${bSnap.droppedOldest} → 字节只用掉 ${(bSnap.residentBytes / MAX_VIEWER_BYTES * 100).toFixed(4)}%，行闸门单独生效`);

  const cHost = makeHost({ totalLines: 10, linesPerPage: 1, makeText: () => ascii(10) });
  const c = new ArchiveViewerModel({ fetchPage: cHost.fetchPage, maxResidentLines: 5, maxResidentBytes: 100 });
  await c.open({ sessionId: 'a4-c', directoryName: 'a4-c' });
  const cSnap = await loadAll(c);
  say(`c) 行上限 5 / 字节上限 100（正好 5 行 × 20 B）：loadedLines=${cSnap.loadedLines} residentBytes=${cSnap.residentBytes} `
    + `dropped=${cSnap.droppedOldest} 行号=${JSON.stringify(indicesOf(cSnap))}`);
}

// ---------------------------------------------------------------- B 口径与误差
section('B 字节口径 / 误差方向（真 V8 heap 实测，--expose-gc）');
function gc2() { if (typeof global.gc === 'function') { global.gc(); global.gc(); } }
async function heapScenario(label, { totalLines, linesPerPage, makeText, maxLines, maxBytes }) {
  const host = makeHost({ totalLines, linesPerPage, makeText });
  gc2();
  const before = process.memoryUsage().heapUsed;
  const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, maxResidentLines: maxLines, maxResidentBytes: maxBytes });
  await viewer.open({ sessionId: label, directoryName: label });
  const snap = await loadAll(viewer);
  gc2();
  const after = process.memoryUsage().heapUsed;
  const delta = after - before;
  const est = snap.residentBytes;
  say(`${label}`);
  say(`  驻留 ${snap.loadedLines} 行 / 记账 ${est} B (${(est / 1048576).toFixed(2)} MiB) / dropped=${snap.droppedOldest}`);
  say(`  V8 heapUsed 增量 ${delta} B (${(delta / 1048576).toFixed(2)} MiB)  估算/实际 = ${(est / delta).toFixed(2)}×`);
  say(`  方向：${delta > est ? '估算 < 实际（低估）' : '估算 >= 实际（保守）'}`);
  return { label, loadedLines: snap.loadedLines, estimate: est, heapDelta: delta };
}
{
  const rows = [];
  rows.push(await heapScenario('B1 纯 ASCII 100 KB 长行（字节闸门）', {
    totalLines: 90, linesPerPage: 1, makeText: () => ascii(100 * 1024), maxLines: 40000, maxBytes: MAX_VIEWER_BYTES,
  }));
  rows.push(await heapScenario('B2 纯中文 51200 码元长行（字节闸门）', {
    totalLines: 175, linesPerPage: 1, makeText: () => cjk(51200), maxLines: 40000, maxBytes: MAX_VIEWER_BYTES,
  }));
  rows.push(await heapScenario('B3 行闸门 40000 行 x 12 码元 ASCII', {
    totalLines: 40000, linesPerPage: 1000, makeText: () => ascii(12), maxLines: 40000, maxBytes: MAX_VIEWER_BYTES,
  }));
  rows.push(await heapScenario('B4 行闸门 40000 行 x 6 码元中文', {
    totalLines: 40000, linesPerPage: 1000, makeText: () => cjk(6), maxLines: 40000, maxBytes: MAX_VIEWER_BYTES,
  }));
  rows.push(await heapScenario('B5 中英混合 40000 行 x 15 码元（5 中文 + 10 英文）', {
    totalLines: 40000, linesPerPage: 1000, makeText: () => `${cjk(5)}${ascii(10)}`, maxLines: 40000, maxBytes: MAX_VIEWER_BYTES,
  }));
  say('');
  say('B 汇总：');
  for (const row of rows) say(`  ${row.label} -> 估算 ${row.estimate} / 实际 ${row.heapDelta} -> ${row.estimate >= row.heapDelta ? '保守' : '低估'}`);
}
section('B-more 单行超上限、surrogate pair、混合口径');
{
  const emoji = '\u{1F600}';
  say(`surrogate pair：'😀'.length=${emoji.length} → 估算 ${estimateViewerLineBytes({ text: emoji })} B（每个代理码元 2 B = 4 B）；V8 里就是 2 个码元的双字节串 → 不低估`);
  const mixed = '\u4e2d\u6587ab';
  say(`混合 '${mixed}'：length=${mixed.length} → 估算 ${estimateViewerLineBytes({ text: mixed })} B；UTF-16 真值 ${mixed.length * 2} B；文件里 UTF-8 ${Buffer.byteLength(mixed, 'utf8')} B`);
  const host = makeHost({ totalLines: 1, linesPerPage: 1, makeText: () => ascii(9 * 1024 * 1024) });
  const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, maxResidentLines: 40000, maxResidentBytes: MAX_VIEWER_BYTES });
  await viewer.open({ sessionId: 'single-huge', directoryName: 'single-huge' });
  const snap = await loadAll(viewer);
  say(`单行 9 MiB 码元（估算 ${9 * 1024 * 1024 * 2} B > 16 MiB）：loadedLines=${snap.loadedLines} residentBytes=${snap.residentBytes} `
    + `dropped=${snap.droppedOldest} coverageLimited=${snap.coverageLimited}`);
}

console.log('\n<<<DONE>>>');
