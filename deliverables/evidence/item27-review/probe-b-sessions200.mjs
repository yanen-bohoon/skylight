import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive } from './host/log-archive.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-200-'));
const archive = new SerialLogArchive({ directory: path.join(root, 'logs'), now: () => NOW, compressOnClose: false });
const projDir = archive.projectDirectory('proj-200');
for (let i = 0; i < 200; i += 1) {
  const id = `bulk-${String(i).padStart(3, '0')}`;
  const dir = path.join(projDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), '{"t":1,"s":"rx","x":"a\\n"}\n');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: id, kind: 'serial', path: 'COM7', baudRate: 115200, createdAt: NOW - i, closedAt: NOW }));
}
for (let round = 1; round <= 3; round += 1) {
  const t0 = process.hrtime.bigint();
  const list = await archive.listSessions({ projectKey: 'proj-200' });
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`第 ${round} 轮：条数=${list.length} 耗时=${ms.toFixed(1)} ms JSON 字节=${Buffer.byteLength(JSON.stringify({ sessions: list }))}`);
}
const one = await archive.listSessions({ projectKey: 'proj-200' });
console.log('单条 JSON 示例：', JSON.stringify(one[0]));
