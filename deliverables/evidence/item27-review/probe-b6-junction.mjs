/**
 * B1 补测：junction 指向项目外时，logs/read 与 logs/sessions 是否被拦。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const work = process.argv[2];
const { SerialLogArchive, projectScopeHash } = await import(`file:///${work.replace(/\\/gu, '/')}/host/log-archive.js`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-outside-'));
const outside = path.join(root, 'outside');
fs.mkdirSync(outside, { recursive: true });
fs.writeFileSync(path.join(outside, 'lines.ndjson'), '{"t":1,"s":"rx","x":"OUTSIDE\\n"}\n');
fs.writeFileSync(path.join(outside, 'meta.json'), JSON.stringify({ sessionId: 'sess-a', kind: 'serial', createdAt: 1, closedAt: 1 }));

const logsDir = path.join(root, 'logs');
const projDir = path.join(logsDir, projectScopeHash('proj-alpha'));
fs.mkdirSync(path.join(projDir, 'sess-a'), { recursive: true });
fs.writeFileSync(path.join(projDir, 'sess-a', 'lines.ndjson'), '{"t":1,"s":"rx","x":"IN\\n"}\n');
fs.writeFileSync(path.join(projDir, 'sess-a', 'meta.json'), JSON.stringify({ sessionId: 'sess-a', kind: 'serial', createdAt: 1, closedAt: 1 }));
// 让 junction 抢在「最新优先」的排序前面：~999 是最大下标
fs.symlinkSync(outside, path.join(projDir, 'sess-a~999'), 'junction');

const archive = new SerialLogArchive({ directory: logsDir, now: () => 1, compressOnClose: false });
for (const dirName of ['sess-a~999', 'sess-a', undefined]) {
  try {
    const r = await archive.read({ projectKey: 'proj-alpha', sessionId: 'sess-a', directoryName: dirName, offsetBytes: 0, maxBytes: 4096 });
    console.log(`${String(dirName)} → ok 内容=`, JSON.stringify(Buffer.from(r.bytes, 'base64').toString('utf8').trim()));
  } catch (error) {
    console.log(`${String(dirName)} → 拒绝 code=`, error.code, 'msg=', error.message);
  }
}
const list = await archive.listSessions({ projectKey: 'proj-alpha' });
console.log('listSessions =', list.map(item => item.directoryName).join(','));
