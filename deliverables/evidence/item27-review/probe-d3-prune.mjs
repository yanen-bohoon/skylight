import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { SerialLogArchive, projectScopeHash } from './host/log-archive.js';
import { ArchiveViewerModel } from './client-src/model/archive-viewer-model.js';
import { HistoryBrowserModel } from './client-src/model/history-browser-model.js';
const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const DAY = 86400000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-d3-'));
const logsDir = path.join(root, 'logs');
const PROJECT = 'proj-d';
function seed(sessionId, { dir = sessionId, closedAt, text }) {
  const d = path.join(logsDir, projectScopeHash(PROJECT), dir);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: text + '\n' })}\n`);
  fs.writeFileSync(path.join(d, 'meta.json'), JSON.stringify({ sessionId, kind: 'serial', createdAt: NOW - 5 * DAY, closedAt }));
}
seed('old-one', { closedAt: NOW - 5 * DAY, text: 'old' });
seed('keep-one', { closedAt: NOW - 1 * DAY, text: 'keep' });
seed('old-one', { dir: 'old-one~2', closedAt: NOW - 9 * DAY, text: 'older' });
const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false, retentionDays: 3 });
const calls = { sessions: 0, prune: 0, settings: 0 };
const viewer = new ArchiveViewerModel({});
const browser = new HistoryBrowserModel({
  entries: () => [{ key: 'serial:old-one', transport: 'serial', lastSessionId: 'old-one', lines: [], ts: NOW }],
  viewer,
  listLogSessions: async () => { calls.sessions += 1; return { ok: true, value: { sessions: await archive.listSessions({ projectKey: PROJECT }) } }; },
  pruneLogs: async (req) => { calls.prune += 1; return { ok: true, value: await archive.prune({ projectKey: PROJECT, days: req.days ?? 3, dryRun: req.dryRun, activeSessionIds: [] }) }; },
});
const dirOf = () => fs.readdirSync(path.join(logsDir, projectScopeHash(PROJECT))).sort().join(',');
console.log('打开前目录 =', dirOf());
browser.open();
await new Promise(r => setTimeout(r, 500));
const snap = browser.getSnapshot();
console.log('第 1 次打开：prune 请求 =', calls.prune, ' settings 请求 =', calls.settings, ' sessions 请求 =', calls.sessions);
console.log('  下发的 prune 参数里 days 来自 =', viewer.getSettings() === null ? '生效设置不可得 → 未传 days（Host 回落构造值 3）' : 'logs/settings');
console.log('  prune 汇总 =', JSON.stringify(snap.historyBrowser.prune));
console.log('  剩余目录 =', dirOf());
browser.close();
browser.open();
await new Promise(r => setTimeout(r, 500));
console.log('第 2 次打开：prune 请求 =', calls.prune, ' 剩余目录 =', dirOf());
console.log('  rows =', JSON.stringify(browser.archiveRowsFor({ key: 'serial:old-one', transport: 'serial', lastSessionId: 'old-one' })));
