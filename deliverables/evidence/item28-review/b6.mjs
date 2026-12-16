/** B 的「最坏组合」上界：行闸门 40000 行 × 200 中文字（估算 16,000,000 B，刚好在 16 MiB 以内）。 */
const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { ArchiveViewerModel, MAX_VIEWER_BYTES } = await import(`file:///${WS}/client-src/model/archive-viewer-model.js`);

const CHARS = 200;
const LINES = 40000;
const PER = CHARS * 2;

function pageBody(start, count) {
  let body = '';
  for (let i = 0; i < count; i += 1) body += `${JSON.stringify({ t: 1700000000000 + start + i, s: 'rx', x: `${'中'.repeat(CHARS)}\n` })}\n`;
  return body;
}
const counts = [];
for (let start = 0; start < LINES; start += 500) counts.push({ start, count: Math.min(500, LINES - start) });
const offsets = []; const sizes = []; let cursor = 0;
for (const page of counts) {
  const size = Buffer.byteLength(pageBody(page.start, page.count), 'utf8');
  offsets.push(cursor); sizes.push(size); cursor += size;
}
const byOffset = new Map(offsets.map((o, i) => [o, i]));
const host = {
  fetchPage(req) {
    const i = byOffset.get(req.offsetBytes);
    if (i === undefined) return Promise.resolve({ ok: false, error: { code: 'x', message: 'bad offset' } });
    return Promise.resolve({
      ok: true,
      value: { bytes: Buffer.from(pageBody(counts[i].start, counts[i].count), 'utf8').toString('base64'), eof: i === counts.length - 1, badLines: 0, nextOffsetBytes: offsets[i] + sizes[i] },
    });
  },
};

global.gc(); global.gc();
const before = process.memoryUsage().heapUsed;
const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, maxResidentLines: 40000, maxResidentBytes: MAX_VIEWER_BYTES });
await viewer.open({ sessionId: 'worst', directoryName: 'worst' });
let guard = 0;
while (!viewer.getSnapshot().eof && guard++ < 1000) await viewer.loadMore();
const snap = viewer.getSnapshot();
global.gc(); global.gc();
const after = process.memoryUsage().heapUsed;
console.log(`40000 行 × 200 中文字：loadedLines=${snap.loadedLines} dropped=${snap.droppedOldest}`);
console.log(`记账=${snap.residentBytes} B (${(snap.residentBytes / 1048576).toFixed(2)} MiB)，上限=${MAX_VIEWER_BYTES}, 是否撞行闸门=${snap.loadedLines === 40000}`);
console.log(`V8 heapUsed 增量=${after - before} B (${((after - before) / 1048576).toFixed(2)} MiB)`);
console.log(`低估倍数=${((after - before) / snap.residentBytes).toFixed(2)}×；相对 16 MiB 名义上限超出 ${(((after - before) - MAX_VIEWER_BYTES) / 1048576).toFixed(2)} MiB`);
