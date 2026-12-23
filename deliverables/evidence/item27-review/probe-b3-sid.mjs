import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive, projectScopeHash } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-sessionid-'));
const logsDir = path.join(root, 'logs');
function writeSession(dir, sessionId, text) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: text + '\n' })}\n`);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId, kind: 'serial', createdAt: NOW, closedAt: NOW }));
}
const PROJECT = 'proj-alpha';
const projDir = path.join(logsDir, projectScopeHash(PROJECT));
writeSession(path.join(projDir, 'sess-a'), 'sess-a', 'ALPHA');
writeSession(path.join(projDir, 'sess-a~2'), 'sess-a', 'ALPHA2');
writeSession(path.join(projDir, 'other-b'), 'other-b', 'OTHER-SECRET');
const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false });
const rpc = createSerialLogRpcHandler({
  service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
  logArchive: archive, resolveCallerScope: () => PROJECT,
});
const dec = b => Buffer.from(b ?? '', 'base64').toString('utf8').trim();
// 合法组合：sessionId=sess-a, directoryName=other-b → 必须拒绝
let r = await rpc('logs/read', { dshSessionId: 'ds', sessionId: 'sess-a', directoryName: 'other-b', offsetBytes: 0, maxBytes: 4096 });
console.log('mismatch(other-b):', r.ok, r.error?.code, JSON.stringify(dec(r.value?.bytes)));
// 伪装组合：sessionId=other-b（本项目的另一个会话），directoryName 省略
r = await rpc('logs/read', { dshSessionId: 'ds', sessionId: 'other-b', offsetBytes: 0, maxBytes: 4096 });
console.log('other session by its own id:', r.ok, JSON.stringify(dec(r.value?.bytes)));
// 目录名含 .. 但形如 sess-a~2.. 之类
for (const bad of ['sess-a~2..', '..sess-a', 'sess-a..', 'sess-a~', 'sess-a~1', 'sess-a~0', 'sess-a~1000', 'sess-a~002']) {
  r = await rpc('logs/read', { dshSessionId: 'ds', sessionId: 'sess-a', directoryName: bad, offsetBytes: 0, maxBytes: 4096 });
  console.log(String(bad).padEnd(14), 'ok=', r.ok, 'code=', r.error?.code ?? '-', 'bytes=', dec(r.value?.bytes).length);
}
