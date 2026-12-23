import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive, projectScopeHash } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-b5-'));
const logsDir = path.join(root, 'logs');
function seed(projectKey, sessionId, text) {
  const dir = path.join(logsDir, projectScopeHash(projectKey), sessionId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: text + '\n' })}\n`);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ sessionId, kind: 'serial', createdAt: NOW, closedAt: NOW }));
}
seed('proj-alpha', 'sess-a', 'ALPHA');
seed('proj-alpha', 'sess-a~2', 'ALPHA2');
seed('proj-beta', 'sess-b', 'BETA');
const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false });
// 关键：projectKey 完全由 Host 侧 resolveCallerScope 从 dshSessionId 推出，payload 里没有任何 projectKey
const rpc = createSerialLogRpcHandler({ service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] }, logArchive: archive, resolveCallerScope: (id) => (id === 'ds-alpha' ? 'proj-alpha' : (id === 'ds-beta' ? 'proj-beta' : null)) });
const dec = b => Buffer.from(b ?? '', 'base64').toString('utf8').trim();
const sessions = await rpc('logs/sessions', { dshSessionId: 'ds-alpha' });
console.log('alpha 看到的目录：', sessions.value.sessions.map(s => s.directoryName).join(','));
// 交叉读：alpha 会话尝试读 beta 的会话 id
const cross = await rpc('logs/read', { dshSessionId: 'ds-alpha', sessionId: 'sess-b', offsetBytes: 0, maxBytes: 4096 });
console.log('alpha 尝试读 sess-b（beta 的会话）：ok=', cross.ok, ' code=', cross.error?.code, ' 内容=', JSON.stringify(dec(cross.value?.bytes)));
// 交叉读：alpha 会话指定 directoryName 为 sess-b
const cross2 = await rpc('logs/read', { dshSessionId: 'ds-alpha', sessionId: 'sess-a', directoryName: 'sess-b', offsetBytes: 0, maxBytes: 4096 });
console.log('alpha 以 directoryName=sess-b 读 sess-a：ok=', cross2.ok, ' code=', cross2.error?.code);
// beta 自己读自己
const own = await rpc('logs/read', { dshSessionId: 'ds-beta', sessionId: 'sess-b', offsetBytes: 0, maxBytes: 4096 });
console.log('beta 读自己的 sess-b：ok=', own.ok, ' 内容=', JSON.stringify(dec(own.value?.bytes)));
// 目录遍历：sessions 里出现不属于本项目的绝对路径？
const anyEscape = sessions.value.sessions.some(s => path.isAbsolute(s.directoryName) || s.directoryName.includes('..'));
console.log('sessions 里是否有绝对路径/.. 目录名：', anyEscape);
