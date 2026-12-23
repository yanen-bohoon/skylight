/**
 * 评审 C：自己复跑 10 万行分页到 eof（走 RPC，不走模型），量化内存。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SerialLogArchive, MAX_LOG_READ_BYTES, DEFAULT_LOG_READ_MAX_BYTES } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';
import { ArchiveViewerModel, MAX_VIEWER_LINES } from './client-src/model/archive-viewer-model.js';

const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const out = [];
const say = (t = '') => { out.push(t); console.log(t); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-c-probe-'));
const logsDir = path.join(root, 'logs');
const PROJECT = 'proj-c';

function seed(sessionId, recordCount, filler = '') {
  const dir = path.join(logsDir, projectDirHash(PROJECT), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const chunks = [];
  for (let index = 0; index < recordCount; index += 1) {
    const x = `line-${index}${filler}\n`;
    chunks.push(`${JSON.stringify({ t: NOW + index, s: index % 4 === 0 ? 'tx' : 'rx', x })}\n`);
  }
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), chunks.join(''), 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId, kind: 'serial', createdAt: NOW, closedAt: NOW }));
  return path.join(dir, 'lines.ndjson');
}
function projectDirHash(key) {
  return new SerialLogArchive({ directory: logsDir }).projectDirectory(key).split(path.sep).pop();
}

const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false });
const rpc = createSerialLogRpcHandler({
  service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
  logArchive: archive, resolveCallerScope: () => PROJECT,
});

const bigFile = seed('huge', 100000);
const totalBytes = fs.statSync(bigFile).size;
const rss = () => Math.round(process.memoryUsage().rss / 1024 / 1024 * 10) / 10;

say('=== C1. RPC 直读：10 万行翻到 eof（默认页 256 KiB）===');
say(`  文件 ${totalBytes} B (${(totalBytes / 1024 / 1024).toFixed(2)} MB)`);
const rssBefore = rss();
let offset = 0;
let requests = 0;
let maxPage = 0;
let totalDecoded = 0;
let eof = false;
let badLines = 0;
let maxJson = 0;
const startedAt = process.hrtime.bigint();
while (!eof) {
  const result = await rpc('logs/read', {
    dshSessionId: 'ds-c', sessionId: 'huge', offsetBytes: offset, maxBytes: DEFAULT_LOG_READ_MAX_BYTES,
  });
  if (result.ok !== true) { say(`  FAIL at ${offset}: ${result.error.code} ${result.error.message}`); break; }
  const value = result.value;
  const size = Buffer.from(value.bytes, 'base64').length;
  maxPage = Math.max(maxPage, size);
  maxJson = Math.max(maxJson, value.bytes.length);
  totalDecoded += size;
  badLines += value.badLines;
  requests += 1;
  offset = value.nextOffsetBytes;
  eof = value.eof === true;
  if (requests > 10000) { say('  分页超过 10000 次，中止'); break; }
}
const elapsed = Number(process.hrtime.bigint() - startedAt) / 1e6;
say(`  分页请求数=${requests} 单页最大原始字节=${maxPage} 单页最大 base64 字符=${maxJson}`);
say(`  累计解码字节=${totalDecoded}（等于文件？${totalDecoded === totalBytes}） eof=${eof} 末端 offset=${offset} badLines=${badLines}`);
say(`  耗时=${elapsed.toFixed(1)} ms RSS=${rssBefore} → ${rss()} MB`);
say(`  MAX_LOG_READ_BYTES=${MAX_LOG_READ_BYTES} DEFAULT=${DEFAULT_LOG_READ_MAX_BYTES}`);

say('');
say('=== C2. 单页上限：maxBytes 超上限被拒 ===');
{
  const r = await rpc('logs/read', { dshSessionId: 'ds-c', sessionId: 'huge', offsetBytes: 0, maxBytes: MAX_LOG_READ_BYTES + 1 });
  say(`  maxBytes=${MAX_LOG_READ_BYTES + 1} → ok=${r.ok} code=${r.error?.code}`);
  const r2 = await rpc('logs/read', { dshSessionId: 'ds-c', sessionId: 'huge', offsetBytes: 0, maxBytes: MAX_LOG_READ_BYTES });
  say(`  maxBytes=${MAX_LOG_READ_BYTES} → ok=${r2.ok} 单页=${Buffer.from(r2.value?.bytes ?? '', 'base64').length} B`);
}

say('');
say('=== C3. 模型侧（ArchiveViewerModel 默认 256 KiB 页）===');
{
  const rss0 = rss();
  let calls = 0;
  const model = new ArchiveViewerModel({
    fetchPage: async (request) => {
      calls += 1;
      return rpc('logs/read', { dshSessionId: 'ds-c', ...request });
    },
  });
  await model.open({ sessionId: 'huge', directoryName: 'huge' });
  let guard = 0;
  while (!model.getSnapshot().eof && guard < 10000) { await model.loadMore(); guard += 1; }
  const snap = model.getSnapshot();
  say(`  请求数=${calls} pagesLoaded=${snap.pagesLoaded} 驻留行数=${snap.lines.length} 丢弃最旧=${snap.droppedOldest} maxPageBytes=${snap.maxPageBytes} eof=${snap.eof}`);
  say(`  RSS ${rss0} → ${rss()} MB；MAX_VIEWER_LINES=${MAX_VIEWER_LINES}`);
  // 字节上限风险：按行数封顶、不按字节封顶
  const perLine = 100 * 1024;
  say(`  风险算式：100 KiB 长行 × ${MAX_VIEWER_LINES} 行 = ${(perLine * MAX_VIEWER_LINES / 1024 / 1024).toFixed(0)} MiB 原始文本`);
  say(`  换算：${(perLine * MAX_VIEWER_LINES / 1024 / 1024 / 1024).toFixed(2)} GiB（JS 字符串按 UTF-16 约再 ×2 → ${(perLine * MAX_VIEWER_LINES * 2 / 1024 / 1024 / 1024).toFixed(2)} GiB）`);
  model.dispose();
}

say('');
say('=== C4. 100 KB 长行的真实单页行为（maxBytes 默认）===');
{
  const longFile = seed('long', 200, 'x'.repeat(100 * 1024));
  say(`  文件 ${fs.statSync(longFile).size} B，200 行，每行约 100 KB`);
  const r = await rpc('logs/read', { dshSessionId: 'ds-c', sessionId: 'long', offsetBytes: 0, maxBytes: DEFAULT_LOG_READ_MAX_BYTES });
  const size = Buffer.from(r.value?.bytes ?? '', 'base64').length;
  const lineCount = Buffer.from(r.value?.bytes ?? '', 'base64').toString('utf8').split('\n').filter(Boolean).length;
  say(`  第一页原始字节=${size}（>maxBytes? ${size > DEFAULT_LOG_READ_MAX_BYTES}）行数=${lineCount} eof=${r.value?.eof} next=${r.value?.nextOffsetBytes}`);
  // 用模型跑几页，看峰值
  const rss0 = rss();
  const model = new ArchiveViewerModel({ fetchPage: async (request) => rpc('logs/read', { dshSessionId: 'ds-c', ...request }) });
  await model.open({ sessionId: 'long', directoryName: 'long' });
  for (let i = 0; i < 5; i += 1) await model.loadMore();
  const snap = model.getSnapshot();
  say(`  5 页后：行数=${snap.lines.length} maxPageBytes=${snap.maxPageBytes} RSS ${rss0} → ${rss()} MB`);
  say(`  若整份 200 行都驻留：${(snap.lines.length * 100).toFixed(0)} MB 文本（40000 行同口径 = ${(40000 * 100 / 1024).toFixed(0)} MiB）`);
  model.dispose();
}

say('');
say('=== C5. 坏行计数（撕裂写）===');
{
  const dir = path.join(logsDir, projectDirHash(PROJECT), 'badlines');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), [
    `${JSON.stringify({ t: NOW, s: 'rx', x: 'ok-1\n' })}`,
    '{"t":1,"s":"rx","x":"trunc',
    `${JSON.stringify({ t: NOW, s: 'rx', x: 'ok-2\n' })}`,
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: 'badlines', kind: 'serial', createdAt: NOW, closedAt: NOW }));
  const r = await rpc('logs/read', { dshSessionId: 'ds-c', sessionId: 'badlines', offsetBytes: 0, maxBytes: DEFAULT_LOG_READ_MAX_BYTES });
  const text = Buffer.from(r.value?.bytes ?? '', 'base64').toString('utf8');
  say(`  badLines=${r.value?.badLines} 返回行数=${text.split('\n').filter(Boolean).length} 内容=${JSON.stringify(text)}`);
}

fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.slice(1)), 'probe-c-output.txt'), out.join('\n'), 'utf8');
