/**
 * 评审 B：三处接口改动的安全实测（自己写，不复用开发脚本）。
 * 只写 %TEMP%。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { SerialLogArchive, projectScopeHash } from './host/log-archive.js';
import { createSerialLogRpcHandler } from './host/rpc.js';

const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const out = [];
const say = (text = '') => { out.push(text); console.log(text); };

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'item27-b-probe-'));
const logsDir = path.join(root, 'logs');
const outside = path.join(root, 'outside');
const otherProjectDir = path.join(root, 'other-project-source');
fs.mkdirSync(logsDir, { recursive: true });
fs.mkdirSync(outside, { recursive: true });
fs.mkdirSync(otherProjectDir, { recursive: true });

const PROJECT = 'proj-alpha';
const OTHER_PROJECT = 'proj-beta';

function writeSession(dir, { sessionId, text, createdAt = NOW, closedAt = NOW, extra = {} }) {
  fs.mkdirSync(dir, { recursive: true });
  const body = `${JSON.stringify({ t: createdAt, s: 'rx', x: `${text}\n` })}\n`;
  fs.writeFileSync(path.join(dir, 'lines.ndjson'), body, 'utf8');
  fs.writeFileSync(path.join(dir, 'meta.json'), `${JSON.stringify({
    sessionId, kind: 'serial', path: 'COM7', baudRate: 115200, createdAt, closedAt, ...extra,
  })}\n`, 'utf8');
  return body.length;
}

// 本项目的两个会话
writeSession(path.join(logsDir, projectScopeHash(PROJECT), 'sess-a'), { sessionId: 'sess-a', text: 'ALPHA-SECRET-1' });
writeSession(path.join(logsDir, projectScopeHash(PROJECT), 'sess-a~2'), { sessionId: 'sess-a', text: 'ALPHA-SECRET-2' });
// 别人项目
writeSession(path.join(logsDir, projectScopeHash(OTHER_PROJECT), 'sess-b'), { sessionId: 'sess-b', text: 'BETA-SECRET' });
// 项目外文件（不是任何会话目录）
fs.writeFileSync(path.join(outside, 'lines.ndjson'), `${JSON.stringify({ t: NOW, s: 'rx', x: 'OUTSIDE-SECRET\n' })}\n`, 'utf8');
fs.writeFileSync(path.join(outside, 'meta.json'), JSON.stringify({ sessionId: 'sess-a', kind: 'serial', createdAt: NOW, closedAt: NOW }), 'utf8');
// 一个「别项目名字」的目录，放在本项目根下（模拟他人项目目录名被当成本项目目录）
writeSession(path.join(logsDir, projectScopeHash(PROJECT), 'sess-b'), { sessionId: 'sess-b', text: 'BETA-COPIED' });

const archive = new SerialLogArchive({ directory: logsDir, now: () => NOW, compressOnClose: false });
const rpc = createSerialLogRpcHandler({
  service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
  logArchive: archive,
  resolveCallerScope: (dshSessionId) => (dshSessionId === 'ds-ok' ? PROJECT : null),
});

const decode = (b64) => Buffer.from(b64 ?? '', 'base64').toString('utf8');
const leakCheck = (value) => {
  const text = JSON.stringify(value ?? {});
  const decoded = decode(value?.bytes);
  const hits = [];
  for (const token of ['ALPHA-SECRET', 'BETA-SECRET', 'OUTSIDE-SECRET', 'BETA-COPIED']) {
    if (text.includes(token) || decoded.includes(token)) hits.push(token);
  }
  return hits;
};

say('=== B1. logs/read directoryName 恶意输入（10 种）===');
const junctionSource = path.join(logsDir, projectScopeHash(PROJECT), 'sess-junction');
fs.symlinkSync(outside, junctionSource, 'junction');
// junction 场景需要一个「看起来合法」的名字；用 sess-a~3 指到项目外
try {
  fs.symlinkSync(outside, path.join(logsDir, projectScopeHash(PROJECT), 'sess-a~3'), 'junction');
} catch (error) {
  say(`  [注意] 创建 sess-a~3 junction 失败：${error.code ?? error.message}`);
}

const longName = `${'a'.repeat(300)}`;
const cases = [
  ['parent-dot-dot-forward', { sessionId: 'sess-a', directoryName: '../sess-b' }],
  ['parent-dot-dot-backslash', { sessionId: 'sess-a', directoryName: '..\\sess-b' }],
  ['absolute-win', { sessionId: 'sess-a', directoryName: outside }],
  ['drive-prefix', { sessionId: 'sess-a', directoryName: `C:${path.sep}${outside}` }],
  ['unc', { sessionId: 'sess-a', directoryName: '\\\\localhost\\C$\\Windows' }],
  ['junction-inside', { sessionId: 'sess-a', directoryName: 'sess-a~3' }],
  ['other-project-name', { sessionId: 'sess-b', directoryName: 'sess-b' }],
  ['empty-string', { sessionId: 'sess-a', directoryName: '' }],
  ['overlong-300', { sessionId: 'sess-a', directoryName: longName }],
  ['nul-and-unicode', { sessionId: 'sess-a', directoryName: 'sess-a\u0000~2' }],
];
for (const [label, payload] of cases) {
  const result = await rpc('logs/read', { dshSessionId: 'ds-ok', offsetBytes: 0, maxBytes: 4096, ...payload });
  const hits = leakCheck(result);
  const ok = result?.ok === true;
  const code = ok ? 'ok' : (result?.error?.code ?? '?');
  const decoded = decode(result?.value?.bytes).trim();
  say(`  ${label.padEnd(24)} → ok=${String(ok).padEnd(5)} code=${code.padEnd(28)} bytes=${(result?.value?.bytes ?? '').length} 内容=${JSON.stringify(decoded.slice(0, 40))} 泄漏=${hits.length === 0 ? '无' : hits.join(',')}`);
}

say('');
say('=== B1b. 合法调用对照（应能读到本项目文件）===');
for (const [label, payload] of [
  ['sess-a 无 directoryName', { sessionId: 'sess-a' }],
  ['sess-a~2', { sessionId: 'sess-a', directoryName: 'sess-a~2' }],
  ['directoryName 与 sessionId 不匹配', { sessionId: 'sess-a', directoryName: 'sess-b' }],
]) {
  const result = await rpc('logs/read', { dshSessionId: 'ds-ok', offsetBytes: 0, maxBytes: 4096, ...payload });
  say(`  ${label.padEnd(34)} → ok=${result?.ok} code=${result?.ok ? '-' : result?.error?.code} 内容=${JSON.stringify(decode(result?.value?.bytes).trim().slice(0, 40))}`);
}

say('');
say('=== B2. logs/settings 只读 ===');
const before = archive.settings;
const forged = await rpc('logs/settings', {
  dshSessionId: 'ds-ok',
  logRetentionDays: 0,
  retentionDays: 0,
  days: 0,
  settings: { retentionDays: 0, maxProjectBytes: 0, drainTimeoutMs: 1 },
  patch: { retentionDays: 0 },
  __proto__: { retentionDays: 0 },
});
const after = archive.settings;
say(`  返回值：${JSON.stringify(forged?.value?.settings ?? forged?.error)}`);
say(`  六项生效值：${JSON.stringify(after)}`);
say(`  伪造后是否变化：${JSON.stringify(before) === JSON.stringify(after) ? '否（只读）' : '是（可写！）'}`);
const expected = {
  retentionDays: 3,
  logMaxProjectBytes: 2147483648,
  logFsyncIntervalMs: 1000,
  compressOnClose: true,
  pruneIntervalMs: 3600000,
  drainTimeoutMs: 5000,
};
say(`  与期望值逐项：retentionDays=${after.retentionDays === expected.retentionDays} maxProjectBytes=${after.maxProjectBytes === expected.logMaxProjectBytes} fsyncIntervalMs=${after.fsyncIntervalMs === expected.logFsyncIntervalMs} compressOnClose=${after.compressOnClose === expected.compressOnClose} pruneIntervalMs=${after.pruneIntervalMs === expected.pruneIntervalMs} drainTimeoutMs=${after.drainTimeoutMs === expected.drainTimeoutMs}`);
// 与 Host 实际在用值（构造入参）比对：用非默认入参再建一个实例，确认 settings 反映的是生效值
const custom = new SerialLogArchive({ directory: logsDir, retentionDays: 7, drainTimeoutMs: 500, fsyncIntervalMs: 250, maxProjectBytes: 12345, pruneIntervalMs: 60000, compressOnClose: false, now: () => NOW });
say(`  非默认入参实例（drainTimeoutMs=500 应被退回 5000）：${JSON.stringify(custom.settings)}`);

say('');
say('=== B3. logs/sessions 只列本项目 ===');
const sessions = await rpc('logs/sessions', { dshSessionId: 'ds-ok' });
const names = (sessions?.value?.sessions ?? []).map(item => `${item.directoryName}(${item.fileKind ?? 'none'},${item.bytes}B)`);
say(`  ok=${sessions?.ok} 条数=${names.length}：${names.join(' ')}`);
say(`  是否含他项目 sess-b：${names.some(name => name.startsWith('sess-b')) ? '是（泄漏！）' : '否'}`);
say(`  是否含 junction sess-a~3：${names.some(name => name.startsWith('sess-a~3')) ? '是' : '否（跳过）'}`);
const noScope = await rpc('logs/sessions', {});
say(`  无 dshSessionId：ok=${noScope?.ok} code=${noScope?.error?.code}`);

say('');
say('=== B3b. 200 个目录的响应规模与耗时 ===');
const bigProject = 'proj-200';
for (let index = 0; index < 200; index += 1) {
  writeSession(path.join(logsDir, projectScopeHash(bigProject), `bulk-${String(index).padStart(3, '0')}`), {
    sessionId: `bulk-${String(index).padStart(3, '0')}`,
    text: `row-${index}`,
  });
}
const bigRpc = createSerialLogRpcHandler({
  service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
  logArchive: archive,
  resolveCallerScope: () => bigProject,
});
const t0 = process.hrtime.bigint();
const bigResult = await bigRpc('logs/sessions', { dshSessionId: 'ds-ok' });
const t1 = process.hrtime.bigint();
const json = JSON.stringify(bigResult);
say(`  条数=${bigResult?.value?.sessions?.length} JSON 字节=${Buffer.byteLength(json)} 耗时=${(Number(t1 - t0) / 1e6).toFixed(1)} ms`);
// 冷/热两轮
const t2 = process.hrtime.bigint();
await bigRpc('logs/sessions', { dshSessionId: 'ds-ok' });
const t3 = process.hrtime.bigint();
say(`  第二轮耗时=${(Number(t3 - t2) / 1e6).toFixed(1)} ms`);

say('');
say('=== B4. 作用域伪造 ===');
const forgedScope = await rpc('logs/read', { dshSessionId: 'ds-ok', projectKey: OTHER_PROJECT, sessionId: 'sess-b' });
say(`  声称别的 projectKey：ok=${forgedScope?.ok} code=${forgedScope?.error?.code} 泄漏=${leakCheck(forgedScope).join(',') || '无'}`);
const noDsh = await rpc('logs/read', { projectKey: PROJECT, sessionId: 'sess-a' });
say(`  无 dshSessionId 但自带 projectKey：ok=${noDsh?.ok} code=${noDsh?.error?.code}`);
const badDsh = await rpc('logs/read', { dshSessionId: 'ds-unknown', sessionId: 'sess-a' });
say(`  未知 dshSessionId：ok=${badDsh?.ok} code=${badDsh?.error?.code}`);

say('');
say(`临时根：${root}`);
