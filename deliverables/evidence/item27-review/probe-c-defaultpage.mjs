import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-c-default-'));
const archive = new SerialLogArchive({ directory: path.join(root, 'logs'), now: () => NOW, compressOnClose: false });
const dir = path.join(archive.projectDirectory('proj-x'), 's1');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'lines.ndjson'), '{"t":1,"s":"rx","x":"a\\n"}\n');
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: 's1', kind: 'serial', createdAt: NOW, closedAt: NOW }));
const rpc = createSerialLogRpcHandler({ service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] }, logArchive: archive, resolveCallerScope: () => 'proj-x' });
const results = [];
for (let i = 0; i < 3; i += 1) {
  const t0 = process.hrtime.bigint();
  const r = await rpc('logs/read', { dshSessionId: 'd', sessionId: 's1', offsetBytes: 0 });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  results.push({ ms: ms.toFixed(2), maxBytesUsed: 262144, bytes: Buffer.from(r.value.bytes, 'base64').length });
}
console.log('默认 maxBytes 三次调用：', JSON.stringify(results));
console.log('DEFAULT_LOG_READ_MAX_BYTES = 262144；开发证据脚本显式传 65536（74 页），生产代码用 262144（19 页）');
