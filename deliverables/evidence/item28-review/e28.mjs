/**
 * item 28 评审：E 段守门（item 27 已闭环的东西不许改坏）——自写探针。
 * 全部走真实 SerialLogArchive + createSerialLogRpcHandler，写盘只在 %TEMP%。
 * 运行：node e28.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const WS = 'C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const A = await import(`file:///${WS}/host/log-archive.js`);
const R = await import(`file:///${WS}/host/rpc.js`);
const { SerialLogArchive, MAX_LOG_READ_BYTES } = A;
const { createSerialLogRpcHandler } = R;

const say = (...a) => console.log(...a);
const pass = [], fail = [];
function check(label, ok, detail) {
  (ok ? pass : fail).push(label);
  say(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === undefined ? '' : `  :: ${detail}`}`);
}
const T0 = Date.parse('2025-03-10T08:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev28-e-'));
const archive = new SerialLogArchive({ directory: root, now: () => T0, compressOnClose: false });

async function open(sessionId, projectKey) {
  return archive.openSession({ sessionId, projectKey, kind: 'serial', path: 'COM18', baudRate: 115200, createdAt: T0 - DAY });
}
async function seed(sessionId, projectKey) {
  const writer = await open(sessionId, projectKey);
  writer.appendLines([
    { text: 'rx line 1', hostTime: T0 },
    { text: 'tx line 2', hostTime: T0 + 1, kind: 'tx' },
    { text: 'flash line 3', hostTime: T0 + 2, source: 'flash' },
    { text: 'agent line 4', hostTime: T0 + 3, source: 'agent' },
  ]);
  await writer.close();
  return writer.directory;
}

const dirA1 = await seed('s1', 'proj-a');
const dirA2 = await seed('s1', 'proj-a');   // 同名重启 → ~2 目录
const dirB = await seed('b1', 'proj-b');
say(`目录：a=${path.basename(dirA1)}  a2=${path.basename(dirA2)}  b=${path.basename(dirB)}`);
say(`a2 是不是 ~2 形态：${/\~2$/.test(path.basename(dirA2))}`);
say('');

const handler = createSerialLogRpcHandler({
  catalog: { list: async () => [] },
  logArchive: archive,
  resolveCallerScope: id => ({ 'dsh-a': 'proj-a', 'dsh-b': 'proj-b' })[id] ?? null,
});

// ------------------------------------------------ 1. 10 种恶意 directoryName
say('===== 1. 10 种恶意 directoryName（logs/read） =====');
const evil = ['..', '../outside', 'a/b', 'a\\b', '', '.', '.hidden', 's1~1', 's1~1000', 's1\u0000x'];
let rejected = 0;
for (const name of evil) {
  const result = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 's1', directoryName: name, offsetBytes: 0, maxBytes: 1024 });
  const code = result?.ok === false ? result.error?.code : `OK?!${JSON.stringify(result).slice(0, 60)}`;
  const leaked = result?.ok === true && typeof result.value?.bytes === 'string' && result.value.bytes.length > 0;
  if (result?.ok === false && result.error.code === 'session/validation-failed' && !leaked) rejected += 1;
  say(`  ${JSON.stringify(name)} → ok=${result?.ok} code=${code}`);
}
check('10 种恶意 directoryName 全部 session/validation-failed 且零泄漏', rejected === 10, `${rejected}/10`);

// ------------------------------------------------ 2. 归属闸
say('');
say('===== 2. 归属闸（用别的 sessionId 去要 ~2 目录） =====');
const steal = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'other-1', directoryName: path.basename(dirA2), offsetBytes: 0, maxBytes: 1024 });
check('other-1 要 s1~2 → session/validation-failed', steal?.ok === false && steal.error.code === 'session/validation-failed', steal?.error?.code);
const legit = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 's1', directoryName: path.basename(dirA2), offsetBytes: 0, maxBytes: 1024 });
check('真实 sessionId + ~2 目录 → ok（界面「查看完整日志」就是这么发的）', legit?.ok === true, legit?.ok);

// ------------------------------------------------ 3. 跨项目
say('');
say('===== 3. 跨项目 / 伪造 projectKey / 无作用域 =====');
const crossProject = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 'b1', directoryName: path.basename(dirB), offsetBytes: 0, maxBytes: 1024 });
check('dsh-a 读 proj-b 的会话 → 读不到', crossProject?.ok === false, crossProject?.error?.code);
const forged = await handler('logs/read', { dshSessionId: 'dsh-a', projectKey: 'proj-b', sessionId: 'b1', directoryName: path.basename(dirB), offsetBytes: 0, maxBytes: 1024 });
check('伪造 projectKey=proj-b → session/validation-failed', forged?.ok === false && forged.error.code === 'session/validation-failed', forged?.error?.code);
const noScope = await handler('logs/prune', {});
check('logs/prune 无 dshSessionId → session/scope-required', noScope?.ok === false && noScope.error.code === 'session/scope-required', noScope?.error?.code);
const tooBig = await handler('logs/read', { dshSessionId: 'dsh-a', sessionId: 's1', offsetBytes: 0, maxBytes: MAX_LOG_READ_BYTES + 1 });
check(`maxBytes = 上限+1 (${MAX_LOG_READ_BYTES + 1}) → session/validation-failed`, tooBig?.ok === false && tooBig.error.code === 'session/validation-failed', tooBig?.error?.code);

// ------------------------------------------------ 4. logs/settings 只读
say('');
say('===== 4. logs/settings 只读（塞伪造字段不生效） =====');
// 被测 archive 是压缩关掉的（compressOnClose:false），所以它的真实生效值里 compressOnClose=false；
// 「六项出厂默认值」用另一个不传任何配置的实例核。
const defaultArchive = new SerialLogArchive({ directory: root, now: () => T0 });
const settingsPlain = await handler('logs/settings', { dshSessionId: 'dsh-a' });
const settingsDirty = await handler('logs/settings', {
  dshSessionId: 'dsh-a', retentionDays: 999, fsyncIntervalMs: 1, maxProjectBytes: 1, compressOnClose: false,
  pruneIntervalMs: 1, drainTimeoutMs: 1, settings: { retentionDays: 999 },
});
check('塞 7 个伪造字段 + settings 对象后六项完全相同',
  JSON.stringify(settingsPlain?.value?.settings) === JSON.stringify(settingsDirty?.value?.settings),
  JSON.stringify(settingsPlain?.value?.settings));
check('六项就是出厂默认值（3 / 1000 / 2 GiB / true / 3600000 / 5000）',
  JSON.stringify(defaultArchive.settings) === JSON.stringify({
    retentionDays: 3, fsyncIntervalMs: 1000, maxProjectBytes: 2147483648,
    compressOnClose: true, pruneIntervalMs: 3600000, drainTimeoutMs: 5000,
  }), JSON.stringify(defaultArchive.settings));

// ------------------------------------------------ 5. logs/sessions 作用域
say('');
say('===== 5. logs/sessions 只列本项目 =====');
const sessionsA = await handler('logs/sessions', { dshSessionId: 'dsh-a' });
const sessionsB = await handler('logs/sessions', { dshSessionId: 'dsh-b' });
const namesA = (sessionsA.value.sessions ?? []).map(s => s.directoryName).sort();
const namesB = (sessionsB.value.sessions ?? []).map(s => s.directoryName).sort();
say(`  dsh-a 看到：${JSON.stringify(namesA)}`);
say(`  dsh-b 看到：${JSON.stringify(namesB)}`);
check('dsh-a 只看到 proj-a 的两个目录', namesA.length === 2 && !namesA.includes(path.basename(dirB)), JSON.stringify(namesA));
check('dsh-b 只看到自己的 1 个', namesB.length === 1 && namesB[0] === path.basename(dirB), JSON.stringify(namesB));

// ------------------------------------------------ 6. 冻结契约
say('');
say('===== 6. 冻结契约逐项 =====');
// 6.1 lines.ndjson 格式
const ndjson = fs.readFileSync(path.join(dirB, 'lines.ndjson'), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
check('lines.ndjson 每行键恰为 t/s/x', ndjson.every(r => JSON.stringify(Object.keys(r).sort()) === JSON.stringify(['s', 't', 'x'])), JSON.stringify(ndjson[0]));
check('lines.ndjson 的 s 是 rx/tx/flash/sys 四值', JSON.stringify(ndjson.map(r => r.s)) === JSON.stringify(['rx', 'tx', 'flash', 'sys']), JSON.stringify(ndjson.map(r => r.s)));
check('lines.ndjson 的 x 以 \\n 结尾', ndjson.every(r => r.x.endsWith('\n')));
// 6.2 meta.json
const meta = JSON.parse(fs.readFileSync(path.join(dirB, 'meta.json'), 'utf8'));
check('meta.json 键恰为六项', JSON.stringify(Object.keys(meta).sort()) === JSON.stringify(['baudRate', 'closedAt', 'createdAt', 'kind', 'path', 'sessionId']), JSON.stringify(Object.keys(meta).sort()));
check('meta.json 的 closedAt 已写入（收尾过）', meta.closedAt !== null, String(meta.closedAt));
// 6.3 logs/read 字段 + 逐字节拼回
const raw = fs.readFileSync(path.join(dirB, 'lines.ndjson'));
let offset = 0, joined = Buffer.alloc(0), pages = 0, maxPage = 0;
for (let guard = 0; guard < 100; guard += 1) {
  const page = await handler('logs/read', { dshSessionId: 'dsh-b', sessionId: 'b1', offsetBytes: offset, maxBytes: 97 });
  if (page?.ok !== true) { check('logs/read 分页可读', false, page?.error?.code); break; }
  const keys = Object.keys(page.value).sort();
  if (pages === 0) check('logs/read 响应字段恰为 {bytes,eof,badLines,nextOffsetBytes}', JSON.stringify(keys) === JSON.stringify(['badLines', 'bytes', 'eof', 'nextOffsetBytes']), JSON.stringify(keys));
  const bytes = Buffer.from(page.value.bytes, 'base64');
  joined = Buffer.concat([joined, bytes]);
  pages += 1;
  maxPage = Math.max(maxPage, bytes.length);
  offset = page.value.nextOffsetBytes;
  if (page.value.eof === true) break;
}
check('logs/read 分页拼回 = 文件逐字节（97 B 小页，多字节字符会被切）', joined.equals(raw), `${joined.length} vs ${raw.length}, pages=${pages}, maxPage=${maxPage}`);
check('单页不超过 maxBytes 或只含一整行', maxPage <= Math.max(97, raw.length), `${maxPage}`);
// 6.4 logs/prune 既有字段
const prune = await handler('logs/prune', { dshSessionId: 'dsh-a', days: 3, dryRun: true });
const pruneKeys = Object.keys(prune.value).sort();
const expectedPrune = ['capacityBytes', 'crashed', 'days', 'deleted', 'dryRun', 'errors', 'evicted', 'freedBytes', 'keptActive', 'keptRetained', 'keptUnfinished', 'overCapacityBytes', 'projectBytes', 'removed', 'scanned'];
check('logs/prune 顶层字段 = 既有 14 项 + removed', JSON.stringify(pruneKeys) === JSON.stringify(expectedPrune), JSON.stringify(pruneKeys));
check('logs/prune 的 deleted === removed.length（dryRun 也只报不删）', prune.value.deleted === prune.value.removed.length, `${prune.value.deleted} vs ${prune.value.removed.length}`);
check('logs/prune dryRun 真的没删（目录还在）', fs.existsSync(dirA1) && fs.existsSync(dirA2));
// 6.5 六个默认值（新实例不传任何配置）
const plainArchive = new SerialLogArchive({ directory: root, now: () => T0 });
check('六个默认值', JSON.stringify(plainArchive.settings) === JSON.stringify({
  retentionDays: 3, fsyncIntervalMs: 1000, maxProjectBytes: 2147483648,
  compressOnClose: true, pruneIntervalMs: 3600000, drainTimeoutMs: 5000,
}), JSON.stringify(plainArchive.settings));
// 6.6 MAX_LOG_LINES 不动
const C = await import(`file:///${WS}/client-src/lib/model-constants.js`);
check('MAX_LOG_LINES 仍是 2000', C.MAX_LOG_LINES === 2000, String(C.MAX_LOG_LINES));

say('');
say(`SUMMARY pass=${pass.length} fail=${fail.length}`);
if (fail.length > 0) { say('FAILED:'); fail.forEach(item => say(`  - ${item}`)); }
await fsp.rm(root, { recursive: true, force: true });
say(`临时目录已删：${!fs.existsSync(root)}`);
