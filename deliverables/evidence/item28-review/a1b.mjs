/** A1 精确点：喂到第 40001 行那一刻的驻留数（两页：1..40000，然后 40001）。 */
const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { ArchiveViewerModel, MAX_VIEWER_LINES, MAX_VIEWER_BYTES } = await import(`file:///${WS}/client-src/model/archive-viewer-model.js`);

function body(start, count) {
  let text = '';
  for (let i = 0; i < count; i += 1) text += `${JSON.stringify({ t: 1700000000000 + start + i, s: 'rx', x: `L${String(start + i + 1).padStart(6, '0')}\n` })}\n`;
  return text;
}
const p1 = body(0, 40000);
const p2 = body(40000, 1);
const pages = { 0: p1, [Buffer.byteLength(p1)]: p2 };
const offsets = [0, Buffer.byteLength(p1)];
const host = {
  fetchPage(req) {
    const i = offsets.indexOf(req.offsetBytes);
    if (i < 0) return Promise.resolve({ ok: false, error: { code: 'x', message: 'bad offset' } });
    const page = i === 0 ? p1 : p2;
    return Promise.resolve({ ok: true, value: { bytes: Buffer.from(page, 'utf8').toString('base64'), eof: i === 1, badLines: 0, nextOffsetBytes: offsets[i] + Buffer.byteLength(page) } });
  },
};
const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, maxResidentLines: 40000, maxResidentBytes: Number.MAX_SAFE_INTEGER });
await viewer.open({ sessionId: 'a1', directoryName: 'a1' });
const at40000 = viewer.getSnapshot();
console.log(`第 40000 行后：loadedLines=${at40000.loadedLines} dropped=${at40000.droppedOldest} 行号=${at40000.lines[0].index}..${at40000.lines.at(-1).index} coverage=${at40000.coverageLimited}`);
await viewer.loadMore();
const at40001 = viewer.getSnapshot();
console.log(`第 40001 行后：loadedLines=${at40001.loadedLines} dropped=${at40001.droppedOldest} 行号=${at40001.lines[0].index}..${at40001.lines.at(-1).index} coverage=${at40001.coverageLimited}`);
console.log(`驻留行数变化：40000 → ${at40001.loadedLines}（= 行闸门上限 ${MAX_VIEWER_LINES}），丢的是最旧的 1 行；字节闸门上限 ${MAX_VIEWER_BYTES} 远未到（residentBytes=${at40001.residentBytes}）`);
