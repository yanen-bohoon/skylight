/**
 * 第二轮复核 · 冻结契约（落盘格式 / prune 返回字段）现场核对。
 */
const WS = 'file:///C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist';
const { createSerialLogRpcHandler } = await import(`${WS}/host/rpc.js`);
const { SerialLogArchive } = await import(`${WS}/host/log-archive.js`);
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');

const NOW = Date.parse('2025-03-10T08:00:00.000Z');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev2-fmt-'));
function show(label, value) {
  console.log(`  ${label} = ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}
try {
  const archive = new SerialLogArchive({ directory: root, now: () => NOW, compressOnClose: false });
  const writer = await archive.openSession({ sessionId: 'fmt-1', projectKey: 'proj-fmt', kind: 'serial', path: 'COM18', baudRate: 115200 });
  writer.appendLines([
    { text: 'rx-line\n', hostTime: NOW, kind: 'rx' },
    { text: 'tx-line\n', hostTime: NOW + 1, kind: 'tx' },
    { text: 'flash-line\n', hostTime: NOW + 2, kind: 'flash' },
    { text: 'sys-line\n', hostTime: NOW + 3, kind: 'sys' },
  ]);
  await writer.close();
  const dir = writer.directory;
  console.log('\n=== 落盘格式（writer.close 之后） ===');
  show('目录里的文件名', fs.readdirSync(dir).sort());
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  show('meta.json 键（排序）', Object.keys(meta).sort());
  show('meta.json', meta);
  const lines = fs.readFileSync(path.join(dir, 'lines.ndjson'), 'utf8').trim().split('\n');
  show('lines.ndjson 行数', lines.length);
  lines.forEach((line, index) => console.log(`    行${index + 1} 键=${JSON.stringify(Object.keys(JSON.parse(line)))} 内容=${line}`));
  const first = JSON.parse(lines[0]);
  console.log(`  [契约] 每行恰为 t/s/x 三个键 = ${JSON.stringify(Object.keys(first).sort()) === JSON.stringify(['s', 't', 'x'])}`);
  console.log(`  [契约] x 以 \\n 结尾 = ${first.x.endsWith('\n')}`);

  console.log('\n=== logs/prune 返回字段（真实调用） ===');
  const handler = createSerialLogRpcHandler({
    service: { open: async () => null, close: async () => true, listOpenSessionIds: () => [] },
    logArchive: archive,
    resolveCallerScope: () => 'proj-fmt',
  });
  const result = await handler('logs/prune', { dshSessionId: 'x', dryRun: true, days: 3 }, undefined, undefined);
  show('返回 value 键（排序）', Object.keys(result.value).sort());
  show('返回 value', result.value);
  const expected = ['capacityBytes', 'crashed', 'days', 'deleted', 'dryRun', 'errors', 'evicted', 'freedBytes',
    'keptActive', 'keptRetained', 'keptUnfinished', 'overCapacityBytes', 'projectBytes', 'scanned'];
  console.log(`  [契约] 字段集 = 既有 13 项 + 新增 crashed = ${JSON.stringify(Object.keys(result.value).sort()) === JSON.stringify(expected.sort())}`);
  show('dryRun=true 时不删（目录还在）', fs.existsSync(dir));
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
