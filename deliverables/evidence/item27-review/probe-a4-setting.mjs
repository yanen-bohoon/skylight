import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-e2e-'));
const archive = new SerialLogArchive({ directory: path.join(root, 'logs'), now: () => NOW, compressOnClose: false });
const rpc = createSerialLogRpcHandler({ service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] }, logArchive: archive, resolveCallerScope: () => 'proj-e2e' });
let days = null; let payloadSent = null;
const prune = async (request) => {
  const full = { dshSessionId: 'ds-e2e', ...(days === null ? { dryRun: false } : { dryRun: false, days }) };
  payloadSent = full;
  return rpc('logs/prune', full);
};
// 造一个 5 天前关闭的会话
const dir = path.join(archive.projectDirectory('proj-e2e'), 'old-session');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'lines.ndjson'), '{"t":1,"s":"rx","x":"a\\n"}\n');
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: 'old-session', kind: 'serial', createdAt: NOW - 9 * 86400000, closedAt: NOW - 5 * 86400000 }));
console.log('场景：Host 构造 retentionDays=3，界面设置保存为 0，历史目录 5 天前关闭');
console.log('① 界面设置=0、不读 logs/settings（即 dev 证据脚本 §5 的跑法）：');
const r1 = await prune();
console.log('   下发 payload =', JSON.stringify(payloadSent));
console.log('   Host 汇总 deleted =', r1.value.deleted, '；目录还在？', fs.existsSync(dir));
// 复原
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'lines.ndjson'), '{"t":1,"s":"rx","x":"a\\n"}\n');
fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId: 'old-session', kind: 'serial', createdAt: NOW - 9 * 86400000, closedAt: NOW - 5 * 86400000 }));
console.log('② 若 days 取「界面设置值 0」：');
days = 0;
const r2 = await prune();
console.log('   下发 payload =', JSON.stringify(payloadSent));
console.log('   Host 汇总 deleted =', r2.value.deleted, '；目录还在？', fs.existsSync(dir));
