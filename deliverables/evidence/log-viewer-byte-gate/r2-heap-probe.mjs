#!/usr/bin/env node
/**
 * 本卡（B 文档订正）的复算探针：名义 16 MiB 闸门 vs 真实 V8 heap 占用。
 *
 * 复跑（仓库根目录）：node --expose-gc deliverables/evidence/log-viewer-byte-gate/r2-heap-probe.mjs
 * 只分配内存、不写盘；界面侧不参与。
 *
 * 三场：
 *   W 最坏组合：4 万行 × 200 中文字（估算 16,000,000 B ≤ 16 MiB，实际由行闸门兜住）
 *   S 4 万行短行：4 万行 × 12 码元 ASCII（行闸门场景，看的正是每行对象开销）
 *   L 中文长行：163 行 × 51200 码元（字节闸门场景）
 */
import { ArchiveViewerModel, MAX_VIEWER_BYTES, estimateViewerLineBytes } from '../../../client-src/model/archive-viewer-model.js';

const mib = value => `${(value / 1024 / 1024).toFixed(2)} MiB`;

function heapUsed() {
  if (typeof global.gc === 'function') global.gc();
  return process.memoryUsage().heapUsed;
}

/** 假 Host：一页 `linesPerPage` 条同样的长行，按 offset 现算。 */
function makeHost(textOfLine, linesPerPage, totalLines) {
  const body = `${Array.from({ length: linesPerPage }, () => JSON.stringify({ t: 1, s: 'rx', x: `${textOfLine}\n` })).join('\n')}\n`;
  const pageBytes = Buffer.byteLength(body, 'utf8');
  const pages = Math.ceil(totalLines / linesPerPage);
  return {
    pages,
    perLine: estimateViewerLineBytes({ text: textOfLine }),
    async fetchPage(request) {
      const index = Math.floor(request.offsetBytes / pageBytes);
      if (index >= pages) return { ok: true, value: { bytes: '', eof: true, badLines: 0, nextOffsetBytes: request.offsetBytes } };
      return {
        ok: true,
        value: {
          bytes: Buffer.from(body, 'utf8').toString('base64'),
          eof: index === pages - 1,
          badLines: 0,
          nextOffsetBytes: request.offsetBytes + pageBytes,
        },
      };
    },
  };
}

async function scenario(label, textOfLine, linesPerPage, totalLines) {
  const host = makeHost(textOfLine, linesPerPage, totalLines);
  const before = heapUsed();
  const viewer = new ArchiveViewerModel({ fetchPage: host.fetchPage, pageBytes: 4 * 1024 * 1024 });
  await viewer.open({ sessionId: label, directoryName: label });
  while (viewer.getSnapshot().pagesLoaded < host.pages) await viewer.loadMore();
  const heap = heapUsed() - before;
  const snapshot = viewer.getSnapshot();
  const accounted = snapshot.residentBytes;
  const lines = snapshot.loadedLines;
  const overheadPerLine = lines === 0 ? 0 : (heap - accounted) / lines;
  console.log(`== ${label} ==`);
  console.log(`  驻留 ${lines} 行 × ${textOfLine.length} 码元；估算(名义) ${accounted} B (${mib(accounted)})`);
  console.log(`  V8 heapUsed 增量(实测) ${heap} B (${mib(heap)})；估算/实测 = ${(accounted / heap).toFixed(2)}×`);
  console.log(`  差额 ${heap - accounted} B；折每行 ${overheadPerLine.toFixed(1)} B/行；闸门上限 ${MAX_VIEWER_BYTES} B (${mib(MAX_VIEWER_BYTES)})`);
  console.log(`  超名义上限 ${heap - MAX_VIEWER_BYTES} B (${mib(heap - MAX_VIEWER_BYTES)})；coverageLimited=${snapshot.coverageLimited}`);
  viewer.close();
  return { label, lines, accounted, heap, overheadPerLine };
}

const worst = await scenario('W 最坏组合 4 万行 × 200 中文字', '中'.repeat(200), 1000, 40000);
const shortLines = await scenario('S 4 万行 × 12 码元 ASCII', 'ABCDEFGHIJKL', 1000, 40000);
const cjkLong = await scenario('L 163 行 × 51200 码元中文', '中'.repeat(51200), 1, 163);

console.log('');
console.log(`名义 16 MiB / 实测上界：名义 ${mib(MAX_VIEWER_BYTES)}，最坏实测 ${mib(worst.heap)}（+${((worst.heap / MAX_VIEWER_BYTES - 1) * 100).toFixed(1)}%）`);
console.log(`4 万行固定开销：短行 ${mib(shortLines.heap)}（估算 ${mib(shortLines.accounted)}，低估 ${(shortLines.heap / shortLines.accounted).toFixed(2)}×）`);
console.log(`中文长行：估算 ${mib(cjkLong.accounted)} vs 实测 ${mib(cjkLong.heap)}（口径覆盖实测的 ${(cjkLong.accounted / cjkLong.heap * 100).toFixed(1)}%，即低估 ${((1 - cjkLong.accounted / cjkLong.heap) * 100).toFixed(1)}%）`);
