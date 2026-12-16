import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive, projectScopeHash } from './host/log-archive.js';
import { HistoryBrowserModel } from './client-src/model/history-browser-model.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const DAY = 86400000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-d-probe-'));
const logsDir = path.join(root, 'logs');
const PROJECT = 'proj-d';
function seed(sessionId, { dir = sessionId, closedAt, text }) {
  const d = path.join(logsDir, projectScopeHash(PROJECT), dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: text + '\n' })}\n`);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ sessionId, kind: 'serial', createdAt: NOW - 5 * DAY, closedAt }));
}
// 5 天前关闭 → 保留 3 天应删
seed('old-one', { closedAt: NOW - 5 * DAY, text: 'old' });
const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false, retentionDays: 3 });
const calls = { sessions: 0, prune: 0, settings: 0 };
const rpcLike = (name, impl) => async (payload) => { calls[name] += 1; return impl(payload); };
const browser = new HistoryBrowserModel({
  entries: () => [{ key: 'serial:old-one', transport: 'serial', lastSessionId: 'old-one', lines: [], ts: NOW }],
  listLogSessions: rpcLike('sessions', () => ({ ok: true, value: { sessions: archive.listSessions({ projectKey: PROJECT }) } })),
  pruneLogs: rpcLike('prune', async (req) => ({ ok: true, value: await archive.prune({ projectKey: PROJECT, days: req.days ?? 3, dryRun: req.dryRun, activeSessionIds: [] }) })),
});
browser.open();
await new Promise(r => setTimeout(r, 300));
const snap = browser.getSnapshot();
console.log('prune 请求数 =', calls.prune, ' sessions =', calls.sessions, ' settings =', calls.settings);
console.log('prune 快照 =', JSON.stringify(snap.historyBrowser.prune));
console.log('historyBrowser.prune =', snap.historyBrowser.prune);
console.log('logViewer.settings =', JSON.stringify(snap.logViewer.settings), ' settingsError =', snap.logViewer.settingsError);
