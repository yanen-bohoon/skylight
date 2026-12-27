/**
 * 明窗设备生命周期 第二阶段返工第 1 轮：六项阻断项可重复回归测试。
 *
 * 全部通过生产 dispatcher / serial_flash 入口 + 隔离替身（fake transport、
 * in-memory catalog、fake fs、fake processRunner、虚拟时钟、HTTP/stdio/RPC 夹具）
 * 复现与回归；不接真机、不打开真实串口、不真实 spawn esptool/elf2image。
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createHostServices } from '../app/services.mjs';
import { installFlashGrantFixture } from './flash-grant-fixture.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher, FLASH_LIVE_AUTH } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { resolveScope } from '../host/project-scope.js';
import * as protocol from '../host/protocol.js';
import {
  APP_IMAGE_MAGIC,
  checkEsptoolArgvOrder,
  parseBinaryPartitionTable,
} from '../host/firmware-image.js';

const ORIGINAL_SPAWN = cp.spawn;
const PROJECT = 'C:/fake/project';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const ROOT_TOKEN = Buffer.alloc(32, 7).toString('base64url');
const hash = (buffer) => createHash('sha256').update(buffer).digest('hex');
const IMAGE = Buffer.alloc(256, 0x55);
IMAGE[0] = APP_IMAGE_MAGIC;
const ELF = (() => {
  const buffer = Buffer.alloc(1024);
  buffer.set([127, 69, 76, 70, 1, 1, 1]);
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(94, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt32LE(0x40000000, 24);
  buffer.writeUInt32LE(52, 28);
  buffer.writeUInt16LE(52, 40);
  buffer.writeUInt16LE(32, 42);
  buffer.writeUInt16LE(2, 44);
  for (let i = 0; i < 2; i += 1) {
    [1, 256 + i * 256, 0x40000000 + i * 4096, 0x40000000 + i * 4096, 128, 128, 5, 256]
      .forEach((value, column) => buffer.writeUInt32LE(value, 52 + 32 * i + column * 4));
  }
  return buffer;
})();

/**
 * 与专家复现脚本等价的隔离夹具：cp.spawn 替身记录 argv 并按需写出转换产物，
 * 不启动任何真实 esptool/elf2image 进程；HTTP /mcp  + /rpc 走生产 dispatcher。
 */
async function createFixture(t, { now = () => Date.now() } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 's2-rework-'));
  const calls = [];
  const writes = [];
  const ts = [];
  let ports = [row()];
  let mode = 'normal';
  let artifact = null;
  let actualSha = null;
  let exitCode = 0;

  cp.spawn = (command, args) => {
    calls.push(args.slice(2));
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() { child.emit('close', null); },
    });
    queueMicrotask(() => {
      let ret = exitCode;
      if (args.includes('elf2image')) {
        artifact = args[args.indexOf('--output') + 1];
        if (mode !== 'fail') writeFileSync(artifact, IMAGE);
      }
      if (args.includes('write_flash')) {
        writes.push([now() - globalThis.__reworkStart, args[args.indexOf('--port') + 1]]);
        actualSha = hash(readFileSync(args.at(-1)));
      }
      if (args.includes('chip_id') && mode === 'swap') ports = [row('B')];
      child.stdout.emit('data', args.includes('chip_id') || args.includes('flash_id')
        ? 'Chip is ESP32-S3\nFlash size: 4MB\n'
        : 'Hash of data verified.\n');
      child.emit('close', ret);
    });
    return child;
  };
  syncBuiltinESMExports();

  const transportFactory = () => {
    const transport = {
      async open() {},
      async close() { this.closed = true; },
      onClose(fn) { this.lost = fn; return () => {}; },
      onError() { return () => {}; },
      onData(fn) { this.data = fn; return () => {}; },
      async write(data) { this.sent = String(data); },
      async setSignals(signals) {
        if (signals.rts) this.data?.(Buffer.from('EARLY\n'));
      },
    };
    ts.push(transport);
    return transport;
  };
  const root = createHostServices({
    dataDir: path.join(dir, 'tmp'),
    logsDir: path.join(dir, 'logs'),
    transportFactory,
    catalog: { list: async () => (mode === 'scan-fail' ? (() => { throw new Error('scan failed'); })() : ports) },
    discoveryScanIntervalMs: 0,
    now: () => Date.now(),
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const serverPort = await host.listen();
  const url = `http://127.0.0.1:${serverPort}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(granted.token)}`;
  const rpcUrl = `http://127.0.0.1:${serverPort}${protocol.ENDPOINTS.RPC}`;

  const grantFixture = installFlashGrantFixture(root, { projectKey: PROJECT });
  const call = async (name, params = {}) => {
    const prepared = name === 'serial_flash' ? grantFixture.prepareFlashParams(params) : params;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: PROJECT, ...prepared } } }),
    });
    const body = await response.json();
    return grantFixture.recordSession(body.result ? JSON.parse(body.result.content[0].text) : body);
  };
  const dispatch = async (params, token = ROOT_TOKEN) => {
    const prepared = grantFixture.prepareFlashParams(params);
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({ action: 'serial.flash', params: { ...prepared, projectKey: PROJECT }, client: { kind: 'mcp', pid: 4 } }),
    });
    return grantFixture.recordSession(await response.json());
  };
  const save = (name, data) => {
    const full = path.join(dir, name);
    writeFileSync(full, data);
    return full;
  };
  const writeCsv = (table = '# Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,0x10000,1M,\n') =>
    save('partition-table.csv', table);
  const writeBinaryTable = ({ md5Corrupt = false } = {}) => {
    const buffer = Buffer.alloc(3072, 255);
    buffer.fill(0, 0, 32);
    buffer.set([170, 80]);
    buffer.writeUInt32LE(65536, 4);
    buffer.writeUInt32LE(1048576, 8);
    buffer.write('factory', 12);
    buffer.set([235, 235], 32);
    const md5 = createHash('md5').update(buffer.subarray(0, 32)).digest();
    buffer.set(md5, 48);
    if (md5Corrupt) buffer[48] ^= 1;
    return save('partition-table.bin', buffer);
  };
  const writeBaseConfig = (tableName = 'partition-table.csv') => save('flasher_args.json', JSON.stringify({
    flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
    extra_esptool_args: { chip: 'esp32s3' },
    flash_files: { '0x8000': tableName, '0x10000': 'fw.bin' },
    partition_table: tableName,
  }));
  const writeElf = () => save('fw.elf', ELF);
  const writeBin = (buffer = IMAGE) => save('fw.bin', buffer);
  const closeAll = async () => {
    for (const session of root.sessions.listSessions({ scope: SCOPE })) {
      await call('serial_close', { devSessionId: session.id });
    }
  };
  t.after(async () => {
    cp.spawn = ORIGINAL_SPAWN;
    syncBuiltinESMExports();
    await host.close();
    await root.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir, calls, writes, ts, root, call, dispatch, granted, save, writeCsv, writeBinaryTable,
    writeBaseConfig, writeElf, writeBin, closeAll,
    setPorts: (value) => { ports = value; },
    getPorts: () => ports,
    setMode: (value) => { mode = value; },
    getArtifact: () => artifact,
    getActualSha: () => actualSha,
    resetCalls: () => { calls.length = 0; writes.length = 0; artifact = null; actualSha = null; },
  };
}


const CONFIG = { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' };
const rootSessions = (fixture) => fixture.root.sessions.listSessions({ scope: SCOPE });
const row = (stableId = 'A', portPath = 'COM7') => ({ stableId, path: portPath, pnpId: stableId });

async function openSession(fixture, { port = 'COM7', stableId = 'A' } = {}) {
  const opened = await fixture.call('serial_open', { port, stableId, baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  assert.ok(opened.session?.id, JSON.stringify(opened));
  return opened.session.id;
}

test('阻断 1：dryRun 所有入口统一转 plan，零传输/擦写/RTS/设备，executed:false', async (t) => {
  const fixture = await createFixture(t);
  const sessionId = await openSession(fixture);
  for (const args of [
    { action: 'flash', firmwarePath: fixture.writeBin(), offset: '0x10000' },
    { action: 'erase', firmwarePath: fixture.writeBin(), offset: '0x10000' },
    { action: 'reset', firmwarePath: fixture.writeBin(), offset: '0x10000', bootLogMs: 100 },
    { action: 'probe', firmwarePath: fixture.writeBin(), offset: '0x10000' },
  ]) {
    const before = fixture.ts.length;
    fixture.resetCalls();
    const result = await fixture.call('serial_flash', { devSessionId: sessionId, dryRun: true, ...args });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, false);
    assert.equal(result.outcome, 'not-executed');
    assert.equal(fixture.ts.length, before, 'dryRun 不打开任何传输');
    assert.equal(fixture.calls.length, 0, 'dryRun 零进程');
    assert.equal(fixture.writes.length, 0, 'dryRun 零写');
  }
  // ELF dryRun 仅允许离线转换，不允许写/探测
  fixture.writeCsv();
  fixture.writeBaseConfig();
  const elf = fixture.writeElf();
  const before = fixture.ts.length;
  fixture.resetCalls();
  const elfDry = await fixture.call('serial_flash', { action: 'flash', devSessionId: sessionId, dryRun: true, firmwarePath: elf });
  assert.equal(elfDry.ok, true, JSON.stringify(elfDry));
  assert.equal(elfDry.executed, false);
  assert.equal(elfDry.outcome, 'not-executed');
  assert.equal(fixture.calls.filter((args) => args.includes('elf2image')).length, 1);
  assert.equal(fixture.calls.some((args) => args.includes('write_flash') || args.includes('chip_id')), false);
  assert.equal(fixture.ts.length, before);
});

test('阻断 2：总期限动态覆盖 waitForDeviceMs + 各阶段预算，默认路径 300s 深睡不提前取消', async (t) => {
  assert.equal(protocol.operationDeadlineMs(), 460000);
  assert.equal(protocol.operationDeadlineMs({ waitForDeviceMs: 330000 }), 490000);
  assert.equal(protocol.operationDeadlineMs({ waitForDeviceMs: 900000, timeoutMs: 120000 }), 900000);

  const fixture = await createFixture(t);
  const start = 2_000_000_000;
  globalThis.__reworkStart = start;
  fixture.setPorts([row('A', 'COM7')]);
  const sessionId = await openSession(fixture);
  const session = fixture.root.sessions.getSession(sessionId, { scope: SCOPE });
  fixture.setPorts([]);
  // 真实 setTimeout 留作让出 libuv 线程池 I/O 的把手（mock.timers 只接管后续全局调用）。
  const realSetTimeout = globalThis.setTimeout;
  mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  try {
    const file = fixture.writeBin();
    await session.noteDeviceLost('deep-sleep');
    const args = { action: 'flash', devSessionId: sessionId, firmwarePath: file, offset: '0x10000', waitForDeviceMs: 330000 };
    let result = null;
    const pending = fixture.root.flash.execute(args, { scope: SCOPE, [FLASH_LIVE_AUTH]: async (_request, options = null) => {
      if (typeof options?.finalSubmit === 'function') return { ok: true, finalResult: options.finalSubmit({ ok: true }) };
      return { ok: true };
    } }).then((value) => { result = value; }, (error) => { result = { error }; });
    for (let index = 0; index < 3450 && result === null; index += 1) {
      const elapsed = Date.now() - start;
      fixture.setPorts(elapsed >= 300000 && elapsed < 303000 ? [row('A', 'COM9')] : []);
      mock.timers.tick(100);
      await new Promise((resolve) => setImmediate(resolve));
      if (elapsed >= 300000 && elapsed < 303000) {
        await new Promise((resolve) => realSetTimeout(resolve, 2));
      }
    }
    await pending;
    assert.equal(result?.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'succeeded');
    assert.equal(fixture.writes.length, 1);
    assert.equal(fixture.writes[0][1], 'COM9');
    assert.ok(fixture.writes[0][0] >= 300000 && fixture.writes[0][0] < 303000, `write at ${fixture.writes[0][0]}`);
  } finally {
    mock.timers.reset();
    globalThis.__reworkStart = undefined;
  }
});

test('阻断 3：elf2image 主/子参数位置严格且保留构建参数，错误顺序拒绝', async (t) => {
  assert.equal(checkEsptoolArgvOrder(['--chip', 'esp32s3', 'elf2image', '--flash_mode', 'dio', '--output', 'a.bin']).ok, true);
  assert.equal(checkEsptoolArgvOrder(['--flash_mode', 'dio', 'elf2image', '--output', 'a.bin']).ok, false);
  assert.equal(checkEsptoolArgvOrder(['--unknown-global', 'elf2image']).ok, false);

  const fixture = await createFixture(t);
  const devSessionId = await openSession(fixture);
  fixture.writeCsv();
  fixture.writeBaseConfig();
  const elf = fixture.writeElf();
  // 主配置含正确顺序的 main 参数；子参数文件含 --elf-sha256-offset 与重复 flash_mode/flash_size/flash_freq
  fixture.save('flash_project_args', '--flash_mode dio --flash_freq 80m --flash_size 4MB --elf-sha256-offset 0xb0\n0x8000 partition-table.bin\n0x10000 fw.bin\n');
  const cfg = JSON.parse(readFileSync(path.join(fixture.dir, 'flasher_args.json'), 'utf8'));
  fixture.save('flasher_args.json', JSON.stringify(cfg));
  const result = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(result.ok, true, JSON.stringify(result));
  const elfCall = fixture.calls.find((args) => args.includes('elf2image'));
  assert.ok(elfCall);
  assert.equal(elfCall.indexOf('--chip') < elfCall.indexOf('elf2image'), true);
  assert.equal(elfCall.indexOf('--flash_mode') > elfCall.indexOf('elf2image'), true);
  assert.equal(elfCall.filter((arg) => arg === '--flash_mode').length, 1);
  assert.equal(elfCall.filter((arg) => arg === '--flash_size').length, 1);
  assert.equal(elfCall.filter((arg) => arg === '--flash_freq').length, 1);
  assert.equal(elfCall[elfCall.indexOf('--elf-sha256-offset') + 1], '0xb0');
  assert.equal(elfCall.indexOf('--output') > elfCall.indexOf('elf2image'), true);

  // 主参数文件把子命令选项放到 elf2image 前 → 参数校验阶段拒绝
  fixture.save('flash_project_args', '--flash_mode dio --flash_size 4MB --flash_freq 80m --chip esp32s3\n0x8000 partition-table.bin\n0x10000 fw.bin\n');
  fixture.writeBaseConfig();
  fixture.resetCalls();
  const bad = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(bad.error?.code, 'flash/config-invalid');
  assert.equal(bad.executed, false);
  assert.equal(fixture.calls.length, 0);
});

test('阻断 4：可信清单绑定当前源 ELF 与构建参数；等待期间镜像变更零写拒绝', async (t) => {
  const fixture = await createFixture(t);
  fixture.writeCsv();
  fixture.writeBaseConfig();
  const elf = fixture.writeElf();
  const stale = fixture.save('flash-manifest.json', JSON.stringify({
    ...CONFIG, chip: 'esp32s3', imageSha256: hash(IMAGE), imageSize: IMAGE.length,
    sourceElfSha256: '1'.repeat(64),
  }));
  const before = fixture.calls.length;
  const devSessionId = await openSession(fixture);
  const result = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/firmware-mismatch');
  assert.equal(result.executed, false);
  assert.equal(fixture.writes.length, 0);
  assert.equal(fixture.calls.length, before + 1, '仅允许离线转换，不允许 write_flash');
  assert.ok(readFileSync(stale, 'utf8').includes('1'.repeat(64)), '清单未被覆盖');
  await fixture.closeAll();

  // BIN 等待期间被替换：拒绝且实际写入字节未发生
  fixture.resetCalls();
  const bin = fixture.writeBin();
  fixture.setPorts([]);
  const binId = await openSession(fixture);
  const binSession = fixture.root.sessions.getSession(binId, { scope: SCOPE });
  const binWaiting = Promise.withResolvers();
  const originalBinWait = binSession.waitForOnline.bind(binSession);
  binSession.waitForOnline = async (...args) => {
    binWaiting.resolve();
    return originalBinWait(...args);
  };
  const pending = fixture.call('serial_flash', {
    action: 'flash', devSessionId: binId, firmwarePath: bin, offset: '0x10000', waitForDeviceMs: 4000,
  });
  await binWaiting.promise;
  fixture.writeBin(Buffer.alloc(256, 88));
  fixture.setPorts([row('A', 'COM7')]);
  const binwait = await pending;
  assert.equal(binwait.ok, false);
  assert.equal(binwait.error.code, 'flash/firmware-mismatch');
  assert.equal(binwait.executed, false);
  assert.equal(fixture.writes.length, 0);
  assert.equal(fixture.getActualSha(), null);
  await fixture.closeAll();

  // ELF 等待期间转换产物被替换：拒绝且零写
  const elfFixture = await createFixture(t);
  elfFixture.writeCsv();
  elfFixture.writeBaseConfig();
  const elfPath = elfFixture.writeElf();
  elfFixture.setPorts([]);
  const elfId = await openSession(elfFixture);
  const elfSession = elfFixture.root.sessions.getSession(elfId, { scope: SCOPE });
  const elfWaiting = Promise.withResolvers();
  const originalElfWait = elfSession.waitForOnline.bind(elfSession);
  elfSession.waitForOnline = async (...args) => {
    elfWaiting.resolve();
    return originalElfWait(...args);
  };
  const elfPending = elfFixture.call('serial_flash', {
    action: 'flash', devSessionId: elfId, firmwarePath: elfPath, waitForDeviceMs: 4000,
  });
  await elfWaiting.promise;
  const artifact = elfFixture.getArtifact();
  assert.notEqual(artifact, null);
  const replaced = Buffer.alloc(256, 88);
  replaced[0] = APP_IMAGE_MAGIC;
  writeFileSync(artifact, replaced);
  elfFixture.setPorts([row('A', 'COM7')]);
  const elfwait = await elfPending;
  assert.equal(elfwait.ok, false);
  assert.equal(elfwait.error.code, 'flash/firmware-mismatch');
  assert.equal(elfwait.executed, false);
  assert.equal(elfFixture.writes.length, 0);
  await elfFixture.closeAll();
});

test('阻断 5：显式 devSessionId 与 portPath/legacy stableId 冲突执行前拒绝，零探测/进程/设备', async (t) => {
  const fixture = await createFixture(t);
  fixture.setPorts([row('A', 'COM7')]);
  const devSessionId = await openSession(fixture);
  fixture.setPorts([row('A', 'COM9')]);
  fixture.resetCalls();
  const conflict = await fixture.call('serial_flash', {
    action: 'flash', devSessionId, portPath: 'COM9',
    firmwarePath: fixture.writeBin(), offset: '0x10000',
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'flash/port-mismatch');
  assert.equal(conflict.executed, false);

  const legacy = await fixture.call('serial_flash', {
    action: 'flash', devSessionId, stableId: 'B', portPath: 'COM7',
    firmwarePath: fixture.writeBin(), offset: '0x10000',
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.error.code, 'flash/invalid-plan');
  assert.match(legacy.error.message, /devSessionId/);
  assert.equal(legacy.executed, false);
  assert.equal(fixture.calls.length, 0);
  assert.equal(fixture.writes.length, 0);
});

test('阻断 6：芯片冲突早于转换进程；二进制分区表 MD5/字段、应用分区 64KiB 对齐与隐式偏移、BIN 范围校验', async (t) => {
  const fixture = await createFixture(t);
  const devSessionId = await openSession(fixture);
  const elf = fixture.writeElf();
  fixture.writeCsv();
  fixture.writeBaseConfig();

  // 芯片冲突 → 零 elf2image 进程
  const chip = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf, expectedChip: 'esp32c3' });
  assert.equal(chip.error?.code, 'flash/chip-mismatch');
  assert.equal(chip.executed, false);
  assert.equal(fixture.calls.length, 0);

  // 二进制分区表解析：合法 MD5 通过，损坏 MD5 拒绝
  const validTable = fixture.writeBinaryTable();
  assert.equal(parseBinaryPartitionTable(readFileSync(validTable)).ok, true);
  const badTable = fixture.writeBinaryTable({ md5Corrupt: true });
  assert.equal(parseBinaryPartitionTable(readFileSync(badTable)).ok, false);
  fixture.writeBaseConfig('partition-table.bin');
  const md5Result = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(md5Result.error?.code, 'flash/partition-invalid');
  assert.equal(fixture.calls.length, 0);

  // 显式 app 偏移未按 64 KiB 对齐 → 第一级拒绝
  fixture.writeCsv('# Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,0x11000,1M,\n');
  fixture.writeBaseConfig();
  const unaligned = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(unaligned.error?.code, 'flash/partition-invalid');
  assert.equal(fixture.calls.length, 0);

  // 隐式 app 偏移：按 64 KiB 对齐到 0x10000 并成功写入
  fixture.writeCsv('# Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,,1M,\n');
  const implicit = await fixture.call('serial_flash', { action: 'flash', devSessionId, firmwarePath: elf });
  assert.equal(implicit.ok, true, JSON.stringify(implicit));
  assert.equal(implicit.plan.offset, '0x10000');
  assert.equal(fixture.getActualSha(), hash(IMAGE));

  // 独立 BIN 32 位/芯片 Flash 范围校验先于写命令
  fixture.resetCalls();
  const range = await fixture.call('serial_flash', {
    action: 'flash', devSessionId, firmwarePath: fixture.writeBin(), offset: '0xfffffff0',
  });
  assert.equal(range.error?.code, 'flash/invalid-plan');
  assert.equal(range.executed, false);
  assert.equal(fixture.calls.length, 0);
  await fixture.closeAll();
});

test('非阻断项：verify:false 省略 --verify，不再传无效 --no-verify', async (t) => {
  const fixture = await createFixture(t);
  const devSessionId = await openSession(fixture);
  const result = await fixture.call('serial_flash', {
    action: 'flash', devSessionId, firmwarePath: fixture.writeBin(), offset: '0x10000', verify: false,
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verification, 'skipped');
  const write = fixture.calls.find((args) => args.includes('write_flash'));
  assert.ok(write);
  assert.equal(write.includes('--no-verify'), false);
  assert.equal(write.includes('--verify'), false);
  assert.equal(fixture.getActualSha(), hash(IMAGE));
  await fixture.closeAll();
});
