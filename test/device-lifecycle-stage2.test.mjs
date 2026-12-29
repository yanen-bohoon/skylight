/**
 * 明窗设备生命周期 第二阶段（自动烧录）验收测试 S2-01..S2-07。
 *
 * 全部使用隔离替身：fake transport、in-memory catalog、fake fs、fake processRunner、
 * 可控虚拟计时器（node:test mock.timers）与仓库既有 MCP/stdio/RPC 测试夹具；
 * 不接真机、不打开真实串口、不执行真实 esptool。
 */
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import cp from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';

import { SerialLogService } from '../host/serial-service.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { createFlashRecordStore } from '../host/flash-records.js';
import { parseElf } from '../host/firmware-image.js';
import { resolveScope } from '../host/project-scope.js';
import { createHostServices } from '../app/services.mjs';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher, FLASH_LIVE_AUTH } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import * as protocol from '../host/protocol.js';
import * as face from '../host/mcp-face.js';
import { discoveryFileName } from '../app/announce.mjs';
import { createHostLink, createStdioServer } from '../mcp/proxy.mjs';
import { writeFileSync } from 'node:fs';
import { PROTOCOL_VERSION, DEV_SESSION_MODEL_VERSION } from '../host/protocol.js';

const PROJECT = 'proj-stage2';
const SCOPE = resolveScope({ level: 'project', projectKey: PROJECT });
const ROOT_TOKEN = Buffer.alloc(32, 11).toString('base64url');
const BIN = Buffer.from([0xe9, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70]);
const IMAGE = Buffer.from([0xe9, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22]);
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const pnp = (id, port) => ({ path: port, pnpId: id });

class FakeTransport {
  constructor({ onSetSignals = null } = {}) {
    this.opened = false;
    this.closed = false;
    this.sent = [];
    this.signals = [];
    this.dataListener = null;
    this.closeListener = null;
    this.onSetSignals = onSetSignals;
  }
  async open() { this.opened = true; }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.closeListener?.();
  }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  onError() { return () => {}; }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  async write(data) { this.sent.push(String(data)); }
  async setSignals(signal) {
    this.signals.push(signal);
    await this.onSetSignals?.(this, signal);
  }
  emitData(text) { this.dataListener?.(text); }
  emitClose() { const listener = this.closeListener; this.closeListener = null; listener?.(); }
}

function createCatalog(initial = []) {
  return {
    ports: initial,
    scans: 0,
    error: null,
    async list() {
      this.scans += 1;
      if (this.error !== null) throw this.error;
      return this.ports;
    },
  };
}

async function createFastService(t, { initialPorts = [], onSetSignals = null, scanIntervalMs = 20, onTransport = null } = {}) {
  const catalog = createCatalog(initialPorts);
  const transports = [];
  const keep = setInterval(() => {}, 1000);
  t.after(() => clearInterval(keep));
  const service = new SerialLogService({
    catalog,
    discoveryScanIntervalMs: scanIntervalMs,
    transportFactory: () => {
      const transport = new FakeTransport({
        onSetSignals: (current, signal) => onSetSignals?.(current, signal, catalog, transports),
      });
      const index = transports.length;
      transports.push(transport);
      onTransport?.(transport, index, catalog, transports);
      return transport;
    },
  });
  t.after(() => service.dispose());
  return { service, catalog, transports };
}

async function openSession(service, { path: port = 'COM7', stableId = 'A', waitConnected = true, ...extra } = {}) {
  const session = await service.open({ path: port, stableId, baudRate: 115200, projectKey: PROJECT, scope: SCOPE, ...extra });
  if (waitConnected) await waitFor(() => session.getState() === 'connected', 3000);
  return session;
}

async function waitFor(predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
    await wait(5);
  }
}

function createFakeFs(initialFiles = {}, initialDirs = {}) {
  const files = new Map(Object.entries(initialFiles).map(([key, value]) => [key, Buffer.isBuffer(value) ? value : Buffer.from(value)]));
  const dirs = new Map(Object.entries(initialDirs).map(([key, value]) => [key, [...value]]));
  const enoent = () => Object.assign(new Error('not found'), { code: 'ENOENT' });
  return {
    files,
    dirs,
    async stat(target) {
      if (!files.has(target)) throw enoent();
      return { isFile: () => true, size: files.get(target).length };
    },
    async readFile(target) {
      if (!files.has(target)) throw enoent();
      return files.get(target);
    },
    async readdir(target) { return dirs.get(target) ?? []; },
    async mkdir(target) { if (!dirs.has(target)) dirs.set(target, []); },
  };
}

function buildElf({ machine = 94, segments = [
  { vaddr: 0x3c000000, paddr: 0x3c000000, offset: 0x100, filesz: 0x200 },
  { vaddr: 0x42000000, paddr: 0x42000000, offset: 0x1000, filesz: 0x400 },
] } = {}) {
  const buffer = Buffer.alloc(0x2000, 0x22);
  buffer[0] = 0x7f; buffer[1] = 0x45; buffer[2] = 0x4c; buffer[3] = 0x46;
  buffer[4] = 1; buffer[5] = 1; buffer[6] = 1;
  buffer.writeUInt16LE(2, 16);
  buffer.writeUInt16LE(machine, 18);
  buffer.writeUInt32LE(1, 20);
  buffer.writeUInt32LE(0x40380000, 24);
  buffer.writeUInt32LE(52, 28);
  buffer.writeUInt16LE(52, 40);
  buffer.writeUInt16LE(32, 42);
  buffer.writeUInt16LE(segments.length, 44);
  segments.forEach((segment, index) => {
    const start = 52 + index * 32;
    buffer.writeUInt32LE(1, start);
    buffer.writeUInt32LE(segment.offset, start + 4);
    buffer.writeUInt32LE(segment.vaddr, start + 8);
    buffer.writeUInt32LE(segment.paddr, start + 12);
    buffer.writeUInt32LE(segment.filesz, start + 16);
    buffer.writeUInt32LE(segment.filesz, start + 20);
    buffer.writeUInt32LE(5, start + 24);
    buffer.writeUInt32LE(0x100, start + 28);
  });
  return buffer;
}

const DEFAULT_TABLE = 'Name,Type,SubType,Offset,Size,Flags\n'
  + 'nvs,data,nvs,0x9000,0x4000,\n'
  + 'factory,app,factory,0x10000,0x100000,\n'
  + 'storage,data,spiffs,0x110000,0x100000,\n';

function elfFixture({
  prefix = 'C:/proj/build',
  elfName = 'app.elf',
  table = DEFAULT_TABLE,
  includeTable = true,
  includeConfig = true,
  configName = 'flasher_args.json',
  config = null,
  extraFiles = {},
  dirEntries = null,
} = {}) {
  const elfPath = `${prefix}/${elfName}`;
  const tableName = 'partition-table.csv';
  const files = { [elfPath]: buildElf() };
  if (includeTable) files[`${prefix}/${tableName}`] = Buffer.from(table);
  if (includeConfig) {
    files[`${prefix}/${configName}`] = Buffer.from(JSON.stringify(config ?? {
      flash_files: { '0x8000': tableName, '0x9000': 'nvs.bin', '0x10000': 'app.bin' },
      flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
      extra_esptool_args: { chip: 'esp32s3' },
      partition_table: tableName,
    }));
  }
  Object.assign(files, extraFiles);
  const entries = dirEntries ?? [
    elfName,
    ...(includeConfig ? [configName] : []),
    ...(includeTable ? [tableName] : []),
    ...Object.keys(extraFiles).map((key) => key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : key),
  ];
  const fs = createFakeFs(files, { [prefix]: entries });
  return { fs, prefix, elfPath, tableName, image: IMAGE };
}

function makeElfRunner({ fs, calls = [], image = IMAGE, convert = null, write = null, chip = 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n' } = {}) {
  return async (command, args, options) => {
    const entry = { command, args: [...args], options, at: Date.now() };
    const wIdx = args.indexOf('write_flash');
    if (wIdx !== -1) {
      try { entry.snapshotSha256 = sha256(fs ? (await fs.readFile(args[wIdx + 2]) ?? Buffer.alloc(0)) : readFileSync(args[wIdx + 2])); } catch { try { entry.snapshotSha256 = sha256(readFileSync(args[wIdx + 2])); } catch { /* snapshot unreadable */ } }
    }
    calls.push(entry);
    if (args.includes('elf2image')) {
      if (typeof convert === 'function') return await convert({ args, fs, calls });
      if (convert !== null) return convert;
      const output = args[args.indexOf('--output') + 1];
      fs.files.set(output, Buffer.isBuffer(image) ? image : Buffer.from(image));
      return { exitCode: 0, stdout: 'elf2image ok\n', stderr: '' };
    }
    if (args.includes('chip_id')) return { exitCode: 0, stdout: chip, stderr: '' };
    if (args.includes('write_flash')) {
      if (typeof write === 'function') return await write({ args, fs, calls });
      if (write !== null) return write;
      return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

function createToolFor(service, { processRunner, fileSystem, resolveEsptool, records = null, now = () => Date.now() } = {}) {
  const store = records ?? createFlashRecordStore();
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem,
    resolveEsptool: resolveEsptool ?? (async () => ({ command: 'python', args: ['-m', 'esptool'] })),
    records: store,
    now,
  });
  return { tool, records: store };
}

function spyService(counter) {
  const targetId = 's1';
  const identity = {
    id: targetId, path: 'COM7', stableId: 'A', generation: 1, state: 'connected',
  };
  const session = {
    getInfo: () => ({ ...identity }),
    getIdentity: () => ({ ...identity }),
    getState: () => 'connected',
  };
  return {
    async open() { counter.deviceCalls += 1; throw new Error('device call not expected'); },
    findSerialSession({ sessionId } = {}) { return sessionId === targetId ? session : null; },
    async withFlashSuspended() { counter.deviceCalls += 1; throw new Error('device call not expected'); },
    appendWorkflowEvent() {},
  };
}

/* S2-01：显式离线会话 + 单次调用等上线（300s 深睡、约 3s 在线窗口）→ 烧录、校验、恢复监听、启动日志。 */

test('S2-01 显式离线会话等待：模拟 300s 深睡约 3s 在线窗口 → 烧录/校验/恢复监听/启动日志', async (t) => {
  const BASE = 2_000_000;
  const dir = await mkdtemp(path.join(tmpdir(), 's2-01-'));
  const firmwarePath = path.join(dir, 'app.bin');
  await writeFile(firmwarePath, BIN);
  const catalog = createCatalog([pnp('A', 'COM7')]);
  const transports = [];
  const service = new SerialLogService({
    catalog,
    discoveryScanIntervalMs: 0,
    transportFactory: () => {
      const transport = new FakeTransport({
        onSetSignals: (current, signal) => {
          if (signal.rts === true) current.emitData('\r\nESP-ROM:esp32s3\r\nI (10) boot: RX ready\r\n');
        },
      });
      transports.push(transport);
      return transport;
    },
  });
  let keep = null;
  t.after(async () => {
    if (keep !== null) clearInterval(keep);
    mock.timers.reset();
    await service.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const scope = resolveScope({ level: 'project', projectKey: 'proj-s201' });
  const realSetTimeout = globalThis.setTimeout;
  // 先用真实时钟打开在线会话，再切虚拟时钟模拟深睡离线与 300s 后重连，避免扫描器在虚拟时钟下打开竞态。
  const session = await service.open({
    path: 'COM7', stableId: 'A', baudRate: 115200, projectKey: 'proj-s201', scope,
    waitForDeviceMs: 0, reconnectDelaysMs: [10],
  });
  assert.equal(session.getState(), 'connected');
  const devSessionId = session.getInfo().id;
  catalog.ports = [];
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: BASE });
  keep = setInterval(() => {}, 1000);
  await session.noteDeviceLost('deep-sleep');
  const calls = [];
  const writeShas = [];
  const runner = async (_command, args) => {
    calls.push({ args: [...args], at: Date.now() });
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    if (args.includes('write_flash')) {
      writeShas.push(sha256(readFileSync(args[args.indexOf('write_flash') + 2])));
      return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const { tool } = createToolFor(service, { processRunner: runner, now: () => Date.now() });

  let result = null;
  let failure = null;
  const pending = tool.execute({
    action: 'flash',
    devSessionId,
    firmwarePath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    waitForDeviceMs: 330000,
    timeoutMs: 5000,
    resetAfter: 'hard',
    bootLogMs: 500,
    resetTimeoutMs: 2000,
  }, { scope }).then((value) => { result = value; }, (error) => { failure = error; });

  const startedAt = Date.now();
  let shown = false;
  let cleared = false;
  for (let index = 0; index < 4000 && result === null && failure === null; index += 1) {
    const elapsed = Date.now() - startedAt;
    if (!shown && elapsed >= 300000) {
      catalog.ports = [pnp('A', 'COM9')];
      shown = true;
    }
    if (!cleared && elapsed >= 303000) {
      catalog.ports = [];
      cleared = true;
    }
    mock.timers.tick(100);
    await new Promise((resolve) => setImmediate(resolve));
    // 在线窗口内让真实事件循环排空异步发现/打开，避免虚拟时钟先越过 3s 窗口。
    if (elapsed >= 300000 && elapsed < 303000) {
      await new Promise((resolve) => realSetTimeout(resolve, 2));
    }
  }
  await pending;
  assert.equal(failure, null, failure?.stack);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.device, 'online');
  assert.equal(result.outcome, 'succeeded');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(result.port, 'COM9', '设备在深睡后以新端口上线，烧录用新端口');
  assert.equal(typeof result.sessionId, 'string');
  assert.equal(service.listSessions({ scope }).length, 1, '显式会话只有一个，烧录不创建额外会话');

  const writes = calls.filter((entry) => entry.args.includes('write_flash'));
  assert.equal(writes.length, 1);
  const writeOffset = writes[0].args.indexOf('write_flash');
  assert.deepEqual(writes[0].args.slice(writeOffset, writeOffset + 2), ['write_flash', '0x10000']);
  assert.deepEqual(writeShas, [sha256(BIN)]);
  assert.equal(writes[0].args[writes[0].args.indexOf('--port') + 1], 'COM9');
  const writeElapsed = writes[0].at - BASE;
  assert.ok(writeElapsed >= 300000 && writeElapsed < 303000, `烧录必须发生在深睡 300s 后的 3s 在线窗口内，实际虚拟时刻 ${writeElapsed}ms`);
  assert.equal(result.reset?.applied, true);
  assert.equal(result.bootLog?.armOrder, 'before-reset');
  assert.ok(result.bootLog?.lines?.some((line) => /RX ready/.test(line.text)), '启动日志捕获到启动行');
  assert.equal(result.bootLog?.truncated, false);
  assert.equal(result.bootLog?.lost, false);

  const history = await tool.execute({ action: 'history' }, { scope });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].flashId, result.flashId);
  assert.equal(history.records[0].sessionId, result.sessionId);
  assert.equal(history.records[0].firmware.imageSha256, sha256(BIN));
  assert.equal(history.records[0].outcome, 'succeeded');
  assert.equal(JSON.stringify(history).includes(dir), false, 'MCP 历史载荷不含宿主路径');
});

/* S2-02：ELF 直烧兼容 BIN。 */

test('S2-02 ELF 直烧：多加载段 → 仅一项完整应用镜像写入已确认应用分区，不按段地址写', async (t) => {
  const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const { fs, elfPath, image } = elfFixture();
  const calls = [];
  const runner = makeElfRunner({ fs, calls, image });
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });

  const parsed = parseElf(fs.files.get(elfPath));
  assert.equal(parsed.ok, true);
  assert.equal(parsed.segments.length, 2, 'fixture 必须含多个加载段');

  const result = await tool.execute({
    action: 'flash',
    devSessionId: session.getInfo().id,
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.verification, 'passed');
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.format, 'elf');
  assert.equal(result.plan.format, 'elf');
  assert.equal(result.plan.elfLoadSegmentCount, 2);
  assert.equal(result.plan.writes.length, 1, '多加载段 ELF 也只生成一项完整应用镜像写入计划');
  assert.deepEqual(result.plan.writes[0], {
    offset: '0x10000',
    size: image.length,
    sha256: sha256(image),
    format: 'bin',
  });
  assert.equal(result.plan.offset, '0x10000');
  assert.equal(result.plan.partition.label, 'factory');
  assert.equal(result.plan.partition.offset, '0x10000');
  assert.equal(result.plan.partition.size, 0x100000);
  assert.equal(result.fingerprint.sourceElfSha256, sha256(fs.files.get(elfPath)));
  assert.equal(result.fingerprint.imageSha256, sha256(image));
  assert.notEqual(result.fingerprint.sourceElfSha256, result.fingerprint.imageSha256, '源 ELF 与生成 BIN 各自计算摘要，不比较两者相等');
  assert.equal(result.fingerprint.imageSize, image.length);
  assert.equal(result.fingerprint.offset, '0x10000');
  assert.equal(result.fingerprint.chip, 'esp32s3');
  assert.deepEqual(result.fingerprint.flashParams, { flashMode: 'dio', flashSize: '4MB', flashFreq: '80m' });
  assert.equal(result.fingerprint.mapping.configName, 'flasher_args.json');
  assert.equal(result.fingerprint.mapping.partitionTableName, 'partition-table.csv');
  assert.match(result.fingerprint.mapping.configSha256, /^[0-9a-f]{64}$/);
  assert.match(result.fingerprint.mapping.partitionTableSha256, /^[0-9a-f]{64}$/);
  assert.equal(result.conversion.processStarted, true);
  assert.equal(result.conversion.processesStarted, 1);
  assert.equal(result.conversion.exitCode, 0);
  assert.equal(result.conversion.outputWritten, true);

  const converts = calls.filter((entry) => entry.args.includes('elf2image'));
  const writes = calls.filter((entry) => entry.args.includes('write_flash'));
  assert.equal(converts.length, 1, '离线只调用一次 elf2image');
  assert.equal(writes.length, 1, '只允许一次 write_flash，绝不逐段写');
  assert.ok(converts[0].args.includes('--flash_mode') && converts[0].args.includes('dio'));
  assert.ok(converts[0].args.includes('--flash_size') && converts[0].args.includes('4MB'));
  const writeIndex = writes[0].args.indexOf('write_flash');
  assert.equal(writes[0].args[writeIndex + 1], '0x10000', '写入偏移是已确认应用分区 offset，不是 ELF 段地址');
  assert.equal(writes[0].snapshotSha256, result.fingerprint.imageSha256);
  const serialized = JSON.stringify(result);
  for (const forbidden of ['0x3c000000', '0x42000000', '3c000000', '42000000']) {
    assert.equal(serialized.includes(forbidden), false, `段地址 ${forbidden} 不得作为 flash 偏移出现`);
  }
  for (const forbidden of ['C:/proj', 'C:\\\\proj', 'app.elf']) {
    assert.equal(serialized.includes(forbidden), false, `ELF MCP 载荷不得出现宿主路径或 ELF 文件名：${forbidden}`);
  }
  assert.equal(writes[0].args.some((arg) => /0x9000|0x110000/.test(arg)), false, '未授权的其他分区保持不动');

  const history = await tool.execute({ action: 'history', devSessionId: session.getInfo().id }, { scope: SCOPE });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].firmware.sourceElfSha256, result.fingerprint.sourceElfSha256);
  assert.equal(history.records[0].firmware.imageSha256, result.fingerprint.imageSha256);
  assert.equal(history.records[0].offset, '0x10000');
  assert.equal(JSON.stringify(history).includes('C:/proj'), false, '历史记录不出现宿主路径');
});

test('S2-02 ELF dryRun：只校验/建计划，不碰设备且只生成一项完整镜像计划', async () => {
  const { fs, elfPath, image } = elfFixture();
  const calls = [];
  const runner = makeElfRunner({ fs, calls, image });
  const { tool } = createToolFor(null, { processRunner: runner, fileSystem: fs });
  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.dryRun, true);
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(result.plan?.writes?.length ?? result.writes?.length, 1);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('elf2image'));
  assert.equal(calls.some((entry) => entry.args.includes('write_flash') || entry.args.includes('chip_id')), false);
});

test('S2-02 ELF 传 offset（含等于应用分区 offset）一律参数校验拒绝：零外部进程零设备调用', async () => {
  const { fs, elfPath } = elfFixture();
  const calls = [];
  const runner = makeElfRunner({ fs, calls });
  const device = { deviceCalls: 0 };
  const { tool } = createToolFor(spyService(device), { processRunner: runner, fileSystem: fs });

  const auto = await tool.execute({
    action: 'flash', devSessionId: 's1', firmwarePath: elfPath, offset: '0x10000',
  }, { scope: SCOPE });
  assert.equal(auto.ok, false);
  assert.equal(auto.error.code, 'flash/invalid-plan');
  assert.equal(auto.executed, false);
  assert.equal(auto.processesStarted, 0);
  assert.equal(auto.outcome, 'not-executed');
  assert.deepEqual(auto.retry, { auto: false });
  assert.equal(calls.length, 0, '自动识别为 ELF 后传 offset 必须在任何外部进程前拒绝');
  assert.equal(device.deviceCalls, 0);

  const explicit = await tool.execute({
    action: 'plan', format: 'elf', devSessionId: 's1', firmwarePath: elfPath, offset: '0x10000',
  }, { scope: SCOPE });
  assert.equal(explicit.ok, false);
  assert.equal(explicit.error.code, 'flash/invalid-plan');
  assert.equal(explicit.executed, false);
  assert.equal(calls.length, 0);
  assert.equal(device.deviceCalls, 0);
});

test('S2-02 目标配置/分区无法确认：参数校验拒绝，零外部进程、零设备调用', async (t) => {
  const variants = [];
  variants.push({ name: 'missing-config', fixture: elfFixture({ includeConfig: false }), code: 'flash/config-missing' });
  variants.push({
    name: 'missing-table',
    fixture: elfFixture({
      config: {
        flash_files: { '0x8000': 'partition-table.csv', '0x10000': 'app.bin' },
        flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
        extra_esptool_args: { chip: 'esp32s3' }, partition_table: 'partition-table.csv',
      },
      includeTable: false,
    }),
    code: 'flash/partition-invalid',
  });
  variants.push({ name: 'corrupt-table', fixture: elfFixture({ table: 'this is not a partition table' }), code: 'flash/partition-invalid' });
  variants.push({
    name: 'ambiguous-app-partition',
    fixture: elfFixture({
      config: {
        flash_files: { '0x10000': 'ota1.bin', '0x200000': 'ota2.bin' },
        flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
        extra_esptool_args: { chip: 'esp32s3' }, partition_table: { file: 'partition-table.csv', offset: '0x8000' },
      },
      table: 'Name,Type,SubType,Offset,Size,Flags\n'
        + 'nvs,data,nvs,0x9000,0x4000,\n'
        + 'factory,app,factory,0x10000,0x100000,\n'
        + 'ota_0,app,ota_0,0x200000,0x100000,\n',
    }),
    code: 'flash/partition-ambiguous',
  });
  variants.push({
    name: 'missing-app-partition',
    fixture: elfFixture({
      config: {
        flash_files: { '0x8000': 'partition-table.csv', '0x9000': 'nvs.bin' },
        flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
        extra_esptool_args: { chip: 'esp32s3' }, partition_table: 'partition-table.csv',
      },
      table: 'Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x4000,\nstorage,data,spiffs,0x110000,0x100000,\n',
    }),
    code: 'flash/partition-invalid',
  });
  variants.push({
    name: 'conflicting-configs',
    fixture: elfFixture({
      extraFiles: {
        'C:/proj/build/flash_project_args': Buffer.from('--chip esp32s3 --flash_mode qio --flash_size 4MB --flash_freq 80m write_flash 0x10000 app.bin\n'),
      },
      dirEntries: ['app.elf', 'flasher_args.json', 'partition-table.csv', 'flash_project_args'],
    }),
    code: 'flash/config-ambiguous',
  });
  variants.push({
    name: 'conflicting-tables',
    fixture: (() => {
      const built = elfFixture({
        config: {
          flash_files: { '0x9000': 'nvs.bin', '0x10000': 'app.bin' },
          flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
          extra_esptool_args: { chip: 'esp32s3' },
        },
        extraFiles: {
          'C:/proj/build/partition-table-2.csv': Buffer.from('Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x8000,\nfactory,app,factory,0x20000,0x100000,\n'),
        },
        dirEntries: ['app.elf', 'flasher_args.json', 'partition-table.csv', 'partition-table-2.csv'],
      });
      return built;
    })(),
    code: 'flash/partition-ambiguous',
  });
  variants.push({
    name: 'signed-unsupported',
    fixture: elfFixture({
      config: {
        flash_files: { '0x8000': 'partition-table.csv', '0x10000': 'app.bin' },
        flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
        extra_esptool_args: { chip: 'esp32s3' }, partition_table: 'partition-table.csv', signed: true,
      },
    }),
    code: 'flash/unsupported',
  });
  variants.push({
    name: 'other-chip-unsupported',
    fixture: elfFixture({
      config: {
        flash_files: { '0x8000': 'partition-table.csv', '0x10000': 'app.bin' },
        flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
        extra_esptool_args: { chip: 'esp8266' }, partition_table: 'partition-table.csv',
      },
    }),
    code: 'flash/unsupported',
  });

  for (const variant of variants) {
    const calls = [];
    const runner = makeElfRunner({ fs: variant.fixture.fs, calls });
    const device = { deviceCalls: 0 };
    const { tool } = createToolFor(spyService(device), { processRunner: runner, fileSystem: variant.fixture.fs });
    const result = await tool.execute({
      action: 'flash', devSessionId: 's1', firmwarePath: variant.fixture.elfPath,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, `${variant.name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, variant.code, `${variant.name}: ${result.error.code} ${result.error.message}`);
    assert.equal(result.executed, false, `${variant.name} executed`);
    assert.equal(result.processesStarted, 0, `${variant.name} processesStarted`);
    assert.equal(result.outcome, 'not-executed', `${variant.name} outcome`);
    assert.deepEqual(result.retry, { auto: false }, `${variant.name} retry`);
    assert.equal(calls.length, 0, `${variant.name} 必须零外部进程`);
    assert.equal(device.deviceCalls, 0, `${variant.name} 必须零设备调用`);
  }
});

test('S2-02 elf2image 后失败：未启动烧录进程、零设备调用，保留转换结果与产物', async (t) => {
  const cases = [
    {
      name: 'convert-failed',
      code: 'flash/elf2image-failed',
      build: () => elfFixture(),
      convert: () => ({ exitCode: 1, stdout: 'elf2image out\n', stderr: 'elf2image boom\n' }),
      check: (result, context) => {
        assert.equal(result.conversion.exitCode, 1);
        assert.equal(result.conversion.processStarted, true);
        assert.equal(result.conversion.processesStarted, 1);
        assert.match(result.conversion.stdout, /elf2image out/);
        assert.match(result.conversion.stderr, /elf2image boom/);
        assert.equal(result.conversion.outputWritten, false);
        assert.equal(context.generated.length, 0, '失败转换不产生新产物');
      },
    },
    {
      name: 'manifest-mismatch',
      code: 'flash/firmware-mismatch',
      build: () => elfFixture({
        extraFiles: {
          'C:/proj/build/flash-manifest.json': Buffer.from(JSON.stringify({
            chip: 'esp32s3', flashMode: 'dio', flashSize: '4MB', flashFreq: '80m',
            imageSha256: '0'.repeat(64), imageSize: IMAGE.length,
          })),
        },
        dirEntries: ['app.elf', 'flasher_args.json', 'partition-table.csv', 'flash-manifest.json'],
      }),
      check: (result, context) => {
        assert.equal(result.conversion.image.sha256, sha256(IMAGE));
        assert.equal(result.conversion.outputWritten, true);
        assert.equal(context.generated.length, 1);
        assert.equal(context.fs.files.has(context.generated[0]), true, '转换产物必须保留，不删除不覆盖');
        assert.deepEqual(context.fs.files.get(context.generated[0]), IMAGE);
      },
    },
    {
      name: 'existing-bin-mismatch',
      code: 'flash/firmware-mismatch',
      build: () => elfFixture({ extraFiles: { 'C:/proj/build/app.bin': Buffer.from([0xe9, 9, 9, 9]) } }),
      check: (result, context) => {
        assert.equal(result.conversion.processStarted, true);
        assert.equal(result.conversion.outputWritten, true);
        assert.equal(context.generated.length, 1);
        assert.equal(context.fs.files.has(context.generated[0]), true, '转换产物保留');
        assert.deepEqual(context.fs.files.get('C:/proj/build/app.bin'), Buffer.from([0xe9, 9, 9, 9]), '已有 app.bin 不被覆盖');
      },
    },
    {
      name: 'chip-mismatch',
      code: 'flash/chip-mismatch',
      build: () => elfFixture(),
      expectedChip: 'esp32c3',
      check: (result, context) => {
        assert.equal(result.processesStarted, 0, '芯片冲突必须在转换进程之前拒绝');
        assert.equal(context.generated.length, 0);
      },
    },
    {
      name: 'image-too-large',
      code: 'flash/image-too-large',
      build: () => elfFixture({
        table: 'Name,Type,SubType,Offset,Size,Flags\nnvs,data,nvs,0x9000,0x4000,\nfactory,app,factory,0x10000,0x100,\nstorage,data,spiffs,0x110000,0x100000,\n',
      }),
      image: Buffer.concat([IMAGE, Buffer.alloc(0x200, 0x33)]),
      check: (result, context) => {
        assert.equal(result.conversion.image.size, 0x209);
        assert.equal(result.conversion.outputWritten, true);
        assert.equal(context.generated.length, 1);
        assert.equal(context.fs.files.has(context.generated[0]), true);
      },
    },
    {
      name: 'missing-output',
      code: 'flash/elf2image-failed',
      build: () => elfFixture(),
      convert: () => ({ exitCode: 0, stdout: 'ok\n', stderr: '' }),
      check: (result) => {
        assert.equal(result.conversion.exitCode, 0);
        assert.equal(result.conversion.outputWritten, false);
        assert.equal(result.conversion.image, null);
      },
    },
    {
      name: 'bad-image-magic',
      code: 'flash/image-invalid',
      build: () => elfFixture(),
      image: Buffer.from([0x00, 1, 2, 3]),
      check: (result, context) => {
        assert.equal(result.conversion.outputWritten, true);
        assert.equal(context.generated.length, 1);
        assert.equal(context.fs.files.has(context.generated[0]), true, '无效镜像产物也保留供诊断');
      },
    },
  ];
  for (const item of cases) {
    const fixture = item.build();
    const calls = [];
    const generated = [];
    const image = item.image ?? IMAGE;
    const runner = makeElfRunner({
      fs: fixture.fs,
      calls,
      image,
      convert: async (context) => {
        const output = context.args[context.args.indexOf('--output') + 1];
        if (item.name === 'convert-failed' || item.name === 'missing-output') return await item.convert(context);
        generated.push(output);
        fixture.fs.files.set(output, image);
        return { exitCode: 0, stdout: 'elf2image ok\n', stderr: '' };
      },
    });
    const device = { deviceCalls: 0 };
    const { tool } = createToolFor(spyService(device), { processRunner: runner, fileSystem: fixture.fs });
    const result = await tool.execute({
      action: 'flash', devSessionId: 's1', firmwarePath: fixture.elfPath,
      ...item.expectedChip === undefined ? {} : { expectedChip: item.expectedChip },
    }, { scope: SCOPE });
    assert.equal(result.ok, false, `${item.name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, item.code, `${item.name}: ${result.error.code} ${result.error.message}`);
    assert.equal(result.executed, false, `${item.name} executed`);
    assert.equal(result.outcome, 'not-executed', `${item.name} outcome`);
    assert.equal(result.processesStarted, item.name === 'chip-mismatch' ? 0 : 1, `${item.name} 进程数`);
    if (item.name !== 'chip-mismatch') {
      assert.equal(result.conversion?.tool, 'elf2image', `${item.name} conversion`);
      assert.equal(result.conversion?.processStarted, true, `${item.name} conversion.processStarted`);
    }
    if (item.name !== 'chip-mismatch') {
      assert.equal(result.sourceElfSha256, sha256(fixture.fs.files.get(fixture.elfPath)), `${item.name} 源 ELF 摘要`);
      assert.equal(typeof result.fingerprint?.sourceElfSha256, 'string');
    }
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(calls.some((entry) => entry.args.includes('write_flash') || entry.args.includes('chip_id')), false, `${item.name} 不得启动烧录/探测进程`);
    assert.equal(device.deviceCalls, 0, `${item.name} 零设备调用`);
    item.check(result, { fs: fixture.fs, generated, calls });
  }
});

test('S2-02 ELF 复用已有构建产物：只与同参数生成镜像或可信清单核对，不比较 ELF 与 BIN 哈希', async (t) => {
  const existingImage = Buffer.from([0xe9, 1, 2, 3, 4, 5, 6, 7]);
  const base = elfFixture();
  const manifest = {
    chip: 'esp32s3', flashMode: 'dio', flashSize: '4MB', flashFreq: '80m',
    sourceElfSha256: sha256(base.fs.files.get(base.elfPath)),
    imageSha256: sha256(existingImage), imageSize: existingImage.length,
  };

  // ① esptool 缺席 + 可信构建清单核对已有 app.bin：零 elf2image 进程，写已有 BIN。
  {
    const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const base = elfFixture();
    const boundManifest = {
      ...manifest,
      sourceElfSha256: sha256(base.fs.files.get(base.elfPath)),
    };
    const { fs, elfPath } = elfFixture({
      extraFiles: {
        'C:/proj/build/app.bin': existingImage,
        'C:/proj/build/flash-manifest.json': Buffer.from(JSON.stringify(boundManifest)),
      },
      dirEntries: ['app.elf', 'flasher_args.json', 'partition-table.csv', 'app.bin', 'flash-manifest.json'],
    });
    const calls = [];
    const runner = makeElfRunner({ fs, calls, image: existingImage });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const result = await tool.execute({ action: 'flash', devSessionId: session.getInfo().id, firmwarePath: elfPath, timeoutMs: 5000 }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.conversion.processStarted, false);
    assert.equal(result.conversion.processesStarted, 0);
    assert.equal(result.conversion.reusedExisting, true);
    assert.equal(result.conversion.verifiedByManifests.includes('flash-manifest.json'), true);
    assert.equal(result.fingerprint.imageSha256, sha256(existingImage));
    assert.notEqual(result.fingerprint.imageSha256, result.fingerprint.sourceElfSha256);
    assert.equal(calls.some((entry) => entry.args.includes('elf2image')), false, '可信清单核对通过时复用已有 BIN，不再跑 elf2image');
    const writes = calls.filter((entry) => entry.args.includes('write_flash'));
    assert.equal(writes.length, 1);
    assert.equal(writes[0].snapshotSha256, sha256(existingImage));
  }

  // ② esptool 缺席且无清单/清单不符：无法核实即拒绝，零进程、零设备、已有文件保留。
  {
    const { fs, elfPath } = elfFixture({
      extraFiles: { 'C:/proj/build/app.bin': existingImage },
    });
    const calls = [];
    const device = { deviceCalls: 0 };
    const runner = makeElfRunner({ fs, calls });
    const { tool } = createToolFor(spyService(device), { processRunner: runner, fileSystem: fs, resolveEsptool: async () => null });
    const result = await tool.execute({ action: 'flash', devSessionId: 's1', firmwarePath: elfPath }, { scope: SCOPE });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'flash/esptool-missing');
    assert.equal(result.executed, false);
    assert.equal(result.outcome, 'not-executed');
    assert.equal(result.conversion?.processStarted, false);
    assert.equal(calls.length, 0, '没有 elf2image 也没有可核实依据：零外部进程');
    assert.equal(device.deviceCalls, 0);
    assert.deepEqual(fs.files.get('C:/proj/build/app.bin'), existingImage);
  }

  // ③ esptool 可用 + 已有 BIN：与同参数重新生成的镜像比对；一致则复用已有产物。
  {
    const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const { fs, elfPath } = elfFixture({
      extraFiles: { 'C:/proj/build/app.bin': existingImage },
    });
    const calls = [];
    const runner = makeElfRunner({ fs, calls, image: existingImage });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const result = await tool.execute({ action: 'flash', devSessionId: session.getInfo().id, firmwarePath: elfPath, timeoutMs: 5000 }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.conversion.processStarted, true);
    assert.equal(result.conversion.reusedExisting, true);
    assert.equal(result.fingerprint.imageSha256, sha256(existingImage));
    assert.equal(calls.filter((entry) => entry.args.includes('elf2image')).length, 1);
    const write = calls.find((entry) => entry.args.includes('write_flash'));
    assert.equal(write.snapshotSha256, sha256(existingImage));
  }
});

test('S2-02 独立 BIN 兼容：显式 offset + SHA-256 + 格式/范围校验，无需 ELF 或构建清单', async (t) => {
  const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const calls = [];
  const runner = async (_command, args) => {
    const entry = { args: [...args] };
    if (args.includes('write_flash')) entry.snapshotSha256 = sha256(readFileSync(args[args.indexOf('write_flash') + 2]));
    calls.push(entry);
    if (args.includes('chip_id')) return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Hash of data verified.\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const { tool } = createToolFor(service, { processRunner: runner });

  const dir = await mkdtemp(path.join(tmpdir(), 's2-bin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binPath = path.join(dir, 'standalone.bin');
  await writeFile(binPath, BIN);

  const result = await tool.execute({
    action: 'flash', devSessionId: session.getInfo().id, firmwarePath: binPath, offset: '0x10000',
    expectedChip: 'esp32s3', sha256: sha256(BIN), timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.verification, 'passed');
  assert.equal(result.fingerprint.format, 'bin');
  assert.equal(result.fingerprint.imageSha256, sha256(BIN));
  assert.equal(result.fingerprint.offset, '0x10000');
  const write = calls.find((entry) => entry.args.includes('write_flash'));
  assert.equal(write.args[write.args.indexOf('write_flash') + 1], '0x10000');
  assert.equal(write.snapshotSha256, sha256(BIN));
  assert.equal(calls.some((entry) => entry.args.includes('elf2image')), false, '独立 BIN 不调用 ELF 流程');
  const history = await tool.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].firmware.format, 'bin');
  assert.equal(history.records[0].firmware.imageSha256, sha256(BIN));
  assert.equal(JSON.stringify(history).includes(dir), false, '历史载荷无宿主路径');

  // SHA-256 不一致：执行前拒绝，零进程、零设备调用。
  {
    const zeroCalls = [];
    const device = { deviceCalls: 0 };
    const zeroRunner = async (_command, args) => { zeroCalls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; };
    const { tool: isolated } = createToolFor(spyService(device), { processRunner: zeroRunner });
    const mismatch = await isolated.execute({
      action: 'flash', devSessionId: 's1', firmwarePath: binPath, offset: '0x10000', sha256: 'f'.repeat(64),
    }, { scope: SCOPE });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.error.code, 'flash/firmware-mismatch');
    assert.equal(mismatch.executed, false);
    assert.equal(mismatch.outcome, 'not-executed');
    assert.equal(zeroCalls.length, 0);
    assert.equal(device.deviceCalls, 0);
  }

  // 格式/芯片校验：错误 ELF、Intel HEX、非 ESP32 芯片都在执行前拒绝。
  {
    const files = {
      'C:/f/bad.elf': Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(8)]),
      'C:/f/fw.hex': Buffer.from(':10000000000102030405060708090A0B0C0D0E0F78\n'),
      'C:/f/raw.bin': BIN,
    };
    const fs = createFakeFs(files);
    const zeroCalls = [];
    const device = { deviceCalls: 0 };
    const zeroRunner = async (_command, args) => { zeroCalls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; };
    const { tool: isolated } = createToolFor(spyService(device), { processRunner: zeroRunner, fileSystem: fs });
    const badElf = await isolated.execute({ action: 'flash', devSessionId: 's1', firmwarePath: 'C:/f/bad.elf' }, { scope: SCOPE });
    assert.equal(badElf.ok, false);
    assert.equal(badElf.error.code, 'flash/format-invalid');
    assert.equal(badElf.executed, false);
    const hex = await isolated.execute({ action: 'flash', devSessionId: 's1', firmwarePath: 'C:/f/fw.hex', offset: '0x10000' }, { scope: SCOPE });
    assert.equal(hex.ok, false);
    assert.equal(hex.error.code, 'flash/unsupported');
    const chip = await isolated.execute({ action: 'flash', devSessionId: 's1', firmwarePath: 'C:/f/raw.bin', offset: '0x10000', expectedChip: 'stm32f4' }, { scope: SCOPE });
    assert.equal(chip.ok, false);
    assert.equal(chip.error.code, 'flash/unsupported');
    assert.equal(zeroCalls.length, 0);
    assert.equal(device.deviceCalls, 0);
  }
});

/* S2-03：身份冲突/换设备/目录不确定/跨项目/缺 sessionId/伪造 scope 执行前拒绝；离线迁移可烧。 */

test('S2-03 身份冲突/换设备/目录不确定/跨项目/缺 sessionId/伪造 scope：执行前拒绝、零擦写', async (t) => {
  const binFs = createFakeFs({ 'C:/fw/app.bin': BIN });
  const flashArgs = (sessionId) => ({
    action: 'flash', devSessionId: sessionId, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', expectedChip: 'esp32s3',
  });
  const destructive = (calls) => calls.filter((entry) => entry.args.includes('write_flash') || entry.args.includes('erase_flash'));

  // ① 同身份多路径冲突（目录双向唯一失败）：零进程、零擦写，设备轴 ambiguous。
  {
    const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    catalog.ports = [pnp('A', 'COM7'), pnp('A', 'COM8')];
    await waitFor(() => session.getState() === 'ambiguous', 3000);
    const calls = [];
    const runner = makeElfRunner({ fs: binFs, calls });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: binFs });
    const result = await tool.execute(flashArgs(id), { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'device/ambiguous');
    assert.equal(result.executed, false);
    assert.equal(result.outcome, 'not-executed');
    assert.equal(result.device, 'ambiguous');
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(calls.length, 0, '冲突状态必须零外部进程');
    assert.equal(destructive(calls).length, 0);
    assert.notEqual(session.getState(), 'flashing');
  }

  // ② 同端口换成另一台设备（换设备不接管）：执行前拒绝，零擦写。
  {
    const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    catalog.ports = [pnp('B', 'COM7')];
    await waitFor(() => session.getState() === 'ambiguous', 3000);
    const calls = [];
    const runner = makeElfRunner({ fs: binFs, calls });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: binFs });
    const result = await tool.execute(flashArgs(id), { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'device/ambiguous');
    assert.equal(result.executed, false);
    assert.equal(result.outcome, 'not-executed');
    assert.equal(result.device, 'ambiguous');
    assert.equal(calls.length, 0, '换设备后不得启动任何外部进程');
    assert.equal(destructive(calls).length, 0);
  }

  // ③ 目录暂时枚举失败（不确定）：只在探测后拒绝，零擦写；报 device/unverified。
  {
    const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    let tripped = false;
    const runner = async (_command, args) => {
      calls.push({ args: [...args] });
      if (args.includes('chip_id') && !tripped) {
        tripped = true;
        catalog.error = new Error('scan failed');
      }
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\nHash of data verified.\n', stderr: '' };
    };
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: binFs });
    const result = await tool.execute(flashArgs(id), { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'device/unverified');
    assert.equal(result.executed, false, '未执行擦写');
    assert.equal(result.outcome, 'not-executed');
    assert.equal(destructive(calls).length, 0, '目录不确定后绝不允许 write_flash');
    assert.ok(calls.length <= 1 && calls[0].args.includes('chip_id'), '最多只跑了探测');
    assert.equal(session.getState(), 'waiting-device');
  }

  // ④ 缺 sessionId、伪造 scope 字段、坏/全局/跨项目作用域：零进程零擦写。
  {
    const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    const runner = makeElfRunner({ fs: binFs, calls });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: binFs });

    const missing = await tool.execute({ action: 'flash', firmwarePath: 'C:/fw/app.bin', offset: '0x10000' }, { scope: SCOPE });
    assert.equal(missing.ok, false);
    assert.equal(missing.error.code, 'flash/session-required');
    assert.equal(missing.executed, false);
    assert.equal(missing.outcome, 'not-executed');
    assert.equal(calls.length, 0);

    for (const forged of [
      { scope: SCOPE },
      { projectKey: PROJECT },
      { project: PROJECT },
      { agent: 'fake' },
    ]) {
      const result = await tool.execute({ ...flashArgs(id), ...forged }, { scope: SCOPE });
      assert.equal(result.ok, false, JSON.stringify(forged));
      assert.equal(result.error.code, 'flash/invalid-plan', JSON.stringify(forged));
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
      assert.equal(calls.length, 0);
    }

    for (const badScope of [
      {},
      { scope: { level: 'bad' } },
      { scope: resolveScope({ level: 'global' }) },
      { scope: { level: 'project', projectKey: '' } },
    ]) {
      const result = await tool.execute(flashArgs(id), badScope);
      assert.equal(result.ok, false, JSON.stringify(badScope));
      assert.equal(result.error.code, 'session/scope-required', JSON.stringify(badScope));
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
      assert.equal(calls.length, 0);
    }

    const crossScope = resolveScope({ level: 'project', projectKey: 'proj-other' });
    const cross = await tool.execute(flashArgs(id), { scope: crossScope });
    assert.equal(cross.ok, false);
    assert.equal(cross.error.code, 'session/not-found');
    assert.equal(cross.executed, false);
    assert.equal(cross.outcome, 'not-executed');
    assert.equal(calls.length, 0);
    assert.equal(destructive(calls).length, 0);
  }
});

test('S2-03 已知强身份离线迁移：等待上线后按新端口正常烧录并保留会话 id', async (t) => {
  const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const id = session.getInfo().id;
  catalog.ports = [];
  await waitFor(() => session.getState() === 'waiting-device', 3000);

  const calls = [];
  const runner = async (_command, args) => {
    calls.push({ args: [...args] });
    if (args.includes('chip_id')) return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
  const pending = tool.execute({
    action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000',
    expectedChip: 'esp32s3', waitForDeviceMs: 2000, timeoutMs: 5000,
  }, { scope: SCOPE });
  await wait(40);
  catalog.ports = [pnp('A', 'COM9')];
  const result = await pending;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.device, 'online');
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.sessionId, id);
  assert.equal(result.port, 'COM9');
  assert.equal(session.getInfo().id, id, '离线迁移后保留同一会话 id');
  assert.equal(session.getInfo().path, 'COM9');
  const write = calls.find((entry) => entry.args.includes('write_flash'));
  assert.ok(write);
  assert.equal(write.args[write.args.indexOf('--port') + 1], 'COM9');
  assert.equal(write.args[write.args.indexOf('write_flash') + 1], '0x10000');
});

/* S2-04：等上线超时、执行超时、执行中取消、执行中掉线/换设备 → 四轴与 unknown 不自动重试。 */

test('S2-04 等上线超时：未执行、设备轴 offline、保留会话与历史，不自动重试', async (t) => {
  const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const id = session.getInfo().id;
  catalog.ports = [];
  await waitFor(() => session.getState() === 'waiting-device', 3000);

  const calls = [];
  const runner = makeElfRunner({ fs: createFakeFs({ 'C:/fw/app.bin': BIN }), calls });
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: createFakeFs({ 'C:/fw/app.bin': BIN }) });
  const started = Date.now();
  const result = await tool.execute({
    action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', waitForDeviceMs: 60,
  }, { scope: SCOPE });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'device/timeout');
  assert.equal(result.executed, false);
  assert.equal(result.exitCode, null);
  assert.equal(result.verification, 'skipped');
  assert.equal(result.device, 'offline');
  assert.equal(result.outcome, 'not-executed');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(result.sessionId, id);
  assert.ok(elapsed >= 45 && elapsed < 2000, `等待必须受 waitForDeviceMs 约束：${elapsed}ms`);
  assert.equal(calls.length, 0, '等待超时不得启动任何外部进程');
  assert.equal(session.getState(), 'waiting-device', '超时保留会话');
  const history = await tool.execute({ action: 'history', devSessionId: id }, { scope: SCOPE });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].outcome, 'not-executed');
  assert.equal(history.records[0].executed, false);
  await wait(60);
  assert.equal(calls.length, 0, '超时后不得自动重试');
});

test('S2-04 执行超时：executed:true/exitCode:null/verification:unknown/outcome:unknown，不自动重试', async (t) => {
  const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const id = session.getInfo().id;
  const calls = [];
  const runner = async (_command, args, options) => {
    calls.push({ args: [...args], timeoutMs: options?.timeoutMs });
    if (args.includes('write_flash')) {
      await wait(10);
      return { exitCode: null, timedOut: true, stdout: 'partial write\n', stderr: '' };
    }
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
  const result = await tool.execute({
    action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', timeoutMs: 25,
  }, { scope: SCOPE });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/timeout');
  assert.equal(result.executed, true, 'esptool 已启动，不得改写成未执行');
  assert.equal(result.exitCode, null);
  assert.equal(result.verification, 'unknown');
  assert.equal(result.device, 'online');
  assert.equal(result.outcome, 'unknown', '超时无法确认烧录结果');
  assert.deepEqual(result.retry, { auto: false });
  const writes = calls.filter((entry) => entry.args.includes('write_flash'));
  assert.equal(writes.length, 1);
  assert.equal(writes[0].timeoutMs, 25, '独立执行超时传给 processRunner');
  await wait(60);
  assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1, '结果不确定时不得自动重试');
  const history = await tool.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].outcome, 'unknown');
  assert.equal(history.records[0].executed, true);
  assert.equal(history.records[0].exitCode, null);
});

test('S2-04 执行前取消/执行中取消：执行前 not-executed 清理；执行中 executed:true outcome unknown 且不自动重试', async (t) => {
  const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const id = session.getInfo().id;
  const fs = createFakeFs({ 'C:/fw/app.bin': BIN });

  // 执行前取消：不启动任何进程，会话保持 connected。
  {
    const calls = [];
    const runner = makeElfRunner({ fs, calls });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const controller = new AbortController();
    controller.abort();
    const result = await tool.execute({
      action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000',
    }, { scope: SCOPE, signal: controller.signal, operationId: 'op-pre-cancel' });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'session/aborted');
    assert.equal(result.executed, false);
    assert.equal(result.processesStarted, 0);
    assert.equal(result.outcome, 'not-executed');
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(calls.length, 0, '执行前取消必须零外部进程');
    assert.equal(session.getState(), 'connected');
  }

  // 执行中取消：信号到达正在运行的 esptool，回收后保留 executed:true / outcome unknown。
  {
    const calls = [];
    const ready = Promise.withResolvers();
    let runnerSignal = null;
    const runner = async (_command, args, options) => {
      calls.push({ args: [...args] });
      if (args.includes('write_flash')) {
        runnerSignal = options?.signal ?? null;
        ready.resolve();
        return await new Promise((resolve) => {
          const onAbort = () => resolve({ exitCode: null, aborted: true, stdout: 'wrote partial\n', stderr: '' });
          if (options?.signal?.aborted === true) onAbort();
          else options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      }
      if (args.includes('chip_id') || args.includes('flash_id')) {
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const controller = new AbortController();
    const pending = tool.execute({
      action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', timeoutMs: 5000,
    }, { scope: SCOPE, signal: controller.signal, operationId: 'op-mid-cancel' });
    await ready.promise;
    controller.abort();
    const result = await pending;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/aborted');
    assert.equal(result.executed, true, 'esptool 已启动，取消不得改写为未执行');
    assert.equal(result.exitCode, null);
    assert.equal(result.verification, 'unknown');
    assert.equal(result.device, 'online');
    assert.equal(result.outcome, 'unknown');
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(runnerSignal?.aborted, true, '取消信号必须到达执行器');
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1);
    await wait(60);
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1, '执行中取消不得自动重试');
    const history = await tool.execute({ action: 'history' }, { scope: SCOPE });
    assert.equal(history.records.length, 1);
    assert.equal(history.records[0].outcome, 'unknown');
    assert.equal(history.records[0].executed, true);
  }
});

test('S2-04 执行中掉线/换设备：按工具退出码报告，设备轴单列 offline/ambiguous，outcome:unknown', async (t) => {
  // ① 执行中掉线：exitCode 1 + 设备断开输出 → executed:true/exitCode:1/device offline/outcome unknown。
  {
    const { service, catalog, transports } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    const runner = async (_command, args) => {
      calls.push({ args: [...args] });
      if (args.includes('write_flash')) {
        catalog.ports = [];
        transports[0].emitClose();
        return {
          exitCode: 1,
          stdout: '',
          stderr: 'A fatal error occurred: Failed to connect to ESP32: Device disconnected',
        };
      }
      if (args.includes('chip_id') || args.includes('flash_id')) {
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const result = await tool.execute({
      action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/device-lost');
    assert.equal(result.executed, true);
    assert.equal(result.exitCode, 1);
    assert.equal(result.verification, 'failed');
    assert.equal(result.device, 'offline');
    assert.equal(result.outcome, 'unknown', '掉线时不能猜成功也不能猜失败');
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1);
    await wait(60);
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1, '掉线后不得自动重试');
    assert.equal(session.getState(), 'waiting-device');
    const history = await tool.execute({ action: 'history' }, { scope: SCOPE });
    assert.equal(history.records.length, 1);
    assert.equal(history.records[0].outcome, 'unknown');
    assert.equal(history.records[0].deviceAfter, 'offline');
  }

  // ② 执行中换设备/目录冲突：exitCode 0 但设备轴 ambiguous → outcome unknown（不冒充成功）。
  {
    const { service, catalog } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    const runner = async (_command, args) => {
      calls.push({ args: [...args] });
      if (args.includes('write_flash')) {
        catalog.ports = [pnp('A', 'COM7'), pnp('B', 'COM7')];
        return { exitCode: 0, stdout: 'Hash of data verified.\n', stderr: '' };
      }
      if (args.includes('chip_id') || args.includes('flash_id')) {
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const result = await tool.execute({
      action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000', timeoutMs: 5000,
    }, { scope: SCOPE });
    // esptool 自身退出 0 且报告校验通过：按工具结果保留 exitCode/verification，
    // 不制造额外错误码；设备轴单列 ambiguous，综合结论 unknown（不猜成功）。
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.error, undefined);
    assert.equal(result.executed, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.verification, 'passed');
    assert.equal(result.device, 'ambiguous');
    assert.equal(result.outcome, 'unknown', '换设备/歧义时不得把退出码 0 当成功');
    assert.deepEqual(result.retry, { auto: false });
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1);
    await wait(60);
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1);
    assert.equal(session.getState(), 'ambiguous');
  }
});

/* S2-05：复位重枚举换端口保留 session id；先监听再复位；独立 reset 与独立超时；启动日志有界/丢行/截断。 */

test('S2-05 resetAfter:"hard" 重枚举换端口：session id 保留、device migrated、先监听再复位捕获最早启动行', async (t) => {
  const resetSignals = [];
  let restoreTimer = null;
  const { service, catalog, transports } = await createFastService(t, {
    initialPorts: [pnp('A', 'COM7')],
    onSetSignals: (transport, signal) => {
      if (signal.rts !== true) return;
      resetSignals.push({ ...signal });
      // 复位信号发出瞬间就出现的最早启动行：只有先挂好监听才可能捕获。
      transport.emitData('ESP-ROM:esp32s3\r\nI (1) boot: early boot\r\n');
      catalog.ports = [];
      transport.emitClose();
      restoreTimer = setTimeout(() => { catalog.ports = [pnp('A', 'COM9')]; }, 25);
    },
    onTransport: (transport, index) => {
      if (index === 0) return;
      setTimeout(() => { transport.emitData('I (10) boot: RX ready\r\n'); }, 55);
    },
  });
  t.after(() => { if (restoreTimer !== null) clearTimeout(restoreTimer); });
  const session = await openSession(service, { reconnectDelaysMs: [10] });
  const id = session.getInfo().id;
  const calls = [];
  const runner = async (_command, args) => {
    calls.push({ args: [...args] });
    if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
  const result = await tool.execute({
    action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000',
    timeoutMs: 5000, resetAfter: 'hard', resetTimeoutMs: 1500, bootLogMs: 500, waitForDeviceMs: 1000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.device, 'migrated', '复位后同身份在 COM9 上线，设备轴记 migrated');
  assert.equal(result.outcome, 'succeeded');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(result.sessionId, id, '重枚举换端口后保留 session id');
  assert.equal(result.port, 'COM9');
  assert.equal(session.getInfo().id, id);
  assert.equal(session.getInfo().path, 'COM9');
  assert.equal(session.getState(), 'connected');

  assert.equal(result.reset?.applied, true);
  assert.equal(result.reset?.type, 'hard');
  assert.equal(result.reset?.reason, 'resetAfter');
  assert.equal(result.reset?.transportLost, true);
  assert.equal(result.reset?.recovered, true);
  assert.equal(result.reset?.timeoutMs, 1500);
  assert.deepEqual(resetSignals[0], { dtr: false, rts: true }, '硬复位拉低 DTR/拉高 RTS');
  assert.equal(result.deviceRecovery?.recovered, true);
  assert.equal(result.deviceRecovery?.sessionId, id);

  assert.equal(result.bootLog?.armOrder, 'before-reset');
  assert.equal(result.bootLog?.truncated, false);
  const texts = (result.bootLog?.lines ?? []).map((line) => line.text);
  assert.ok(texts.some((text) => /early boot/.test(text)), '复位信号发出时最早启动行必须已被捕获');
  assert.ok(texts.some((text) => /RX ready/.test(text)), '重连后的启动日志也必须捕获');
  assert.equal(result.bootLog?.gap, true, '复位期间离线过渡必须如实记 gap');
  assert.ok(result.bootLog?.gapReasons?.includes('offline-during-capture'));
  assert.equal(result.bootLog?.complete, false, '有缺口不能当完整启动日志验证');
  assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1, '只执行一次烧录，不重试');
  assert.equal(calls.filter((entry) => entry.args.includes('chip_id')).length, 1, '复位本身不依赖额外探测；仅烧录前有一次芯片/容量探测');
  assert.equal(calls.filter((entry) => entry.args.includes('erase_flash')).length, 0, '硬复位不调用 erase_flash');
  assert.ok(transports.length >= 2, '复位重枚举建立新传输');
  assert.equal(transports[0].closed, true, '旧传输已释放');
});

test('S2-05 独立 reset：单独调用、独立 resetTimeoutMs、不启动 esptool；复位重连超时保留执行结果', async (t) => {
  // ① 独立 reset 成功：有独立超时字段，先监听再复位，零 esptool 进程。
  {
    const { service, transports } = await createFastService(t, {
      initialPorts: [pnp('A', 'COM7')],
      onSetSignals: (transport, signal) => {
        if (signal.rts === true) transport.emitData('I (10) boot: reset ok\r\n');
      },
    });
    const session = await openSession(service);
    const id = session.getInfo().id;
    transports[0].emitData('I (9) old: pre-reset half');
    const calls = [];
    const runner = async (...args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; };
    const { tool } = createToolFor(service, { processRunner: runner });
    const result = await tool.execute({
      action: 'reset', devSessionId: id, resetTimeoutMs: 1000, bootLogMs: 60,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.action, 'reset');
    assert.equal(result.executed, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.verification, 'skipped');
    assert.equal(result.device, 'online');
    assert.equal(result.outcome, 'succeeded');
    assert.equal(result.deviceRecovered, true);
    assert.equal(result.retry?.auto, false);
    assert.equal(result.reset?.applied, true);
    assert.equal(result.reset?.recovered, true);
    assert.equal(result.reset?.timeoutMs, 1000);
    assert.equal(result.reset?.reason, 'reset');
    assert.equal(result.bootLog?.armOrder, 'before-reset');
    assert.ok(result.bootLog?.lines?.some((line) => /reset ok/.test(line.text)));
    assert.equal(result.bootLog?.truncated, false);
    assert.equal(result.bootLog?.lost, false);
    assert.equal(result.bootLog?.complete, true);
    const bootLines = result.bootLog?.lines ?? [];
    assert.ok(bootLines.length > 0);
    assert.equal(bootLines.some((line) => /pre-reset half/.test(line.text)), false, '旧半行不得混入本次启动日志');
    assert.deepEqual(
      session.getSnapshot().lines.map((line) => line.text),
      ['I (9) old: pre-reset half', 'I (10) boot: reset ok'],
      '旧半行独立成行，不与复位后的启动行粘连',
    );
    assert.equal(bootLines.every((line) => Number.isInteger(line.cursor)), true, '每行必须有整数 cursor');
    assert.equal(bootLines.every((line, index) => index === 0 || line.cursor > bootLines[index - 1].cursor), true, 'cursor 稳定递增');
    assert.equal(Number.isInteger(result.bootLog?.lastEventCursor), true);
    assert.ok(result.bootLog.lastEventCursor >= bootLines[bootLines.length - 1].cursor);
    assert.equal(result.sessionId, id);
    assert.equal(calls.length, 0, '独立复位不调用 esptool');
    assert.equal(session.getInfo().id, id);
    assert.equal(session.getState(), 'connected');
  }

  // ② 独立 reset 超时：受 resetTimeoutMs 约束（不是 15s 默认），applied 后等不到上线 → deviceRecovered:false。
  {
    const { service, catalog, transports } = await createFastService(t, {
      initialPorts: [pnp('A', 'COM7')],
      onSetSignals: (transport, signal) => {
        if (signal.rts !== true) return;
        transport.emitData('I (1) boot: before drop\r\n');
        catalog.ports = [];
        transport.emitClose();
      },
    });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    const runner = async (...args) => { calls.push(args); return { exitCode: 0, stdout: '', stderr: '' }; };
    const { tool } = createToolFor(service, { processRunner: runner });
    const started = Date.now();
    const result = await tool.execute({
      action: 'reset', devSessionId: id, resetTimeoutMs: 160, bootLogMs: 40,
    }, { scope: SCOPE });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.action, 'reset');
    assert.equal(result.executed, true);
    assert.equal(result.reset?.applied, true);
    assert.equal(result.reset?.recovered, false);
    assert.equal(result.reset?.timeoutMs, 160);
    assert.equal(result.deviceRecovered, false);
    assert.equal(result.device, 'offline');
    assert.equal(result.outcome, 'unknown', '复位后未确认设备上线');
    assert.equal(result.sessionRecovery?.pending, true);
    assert.equal(result.bootLog?.armOrder, 'before-reset');
    assert.ok(result.bootLog?.gap, '复位期间掉线必须记缺口');
    assert.equal(calls.length, 0);
    assert.ok(elapsed >= 140 && elapsed < 1500, `复位等待必须受 resetTimeoutMs 约束：${elapsed}ms`);
    assert.equal(session.getInfo().id, id, '超时也保留 session id');
    assert.equal(session.getState(), 'waiting-device');
    assert.equal(transports.length, 1);
  }

  // ③ resetAfter:"hard" 复位重连超时：device.recovered:false，但已执行烧录结果（executed/exitCode/verification）原样保留。
  {
    const { service, catalog, transports } = await createFastService(t, {
      initialPorts: [pnp('A', 'COM7')],
      onSetSignals: (transport, signal) => {
        if (signal.rts !== true) return;
        catalog.ports = [];
        transport.emitClose();
      },
    });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const calls = [];
    const runner = async (_command, args) => {
      calls.push({ args: [...args] });
      if (args.includes('write_flash')) return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
      if (args.includes('chip_id') || args.includes('flash_id')) {
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
    const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
    const started = Date.now();
    const result = await tool.execute({
      action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000',
      timeoutMs: 5000, resetAfter: 'hard', resetTimeoutMs: 160, bootLogMs: 40,
    }, { scope: SCOPE });
    const elapsed = Date.now() - started;
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true, '已执行烧录结果不得被复位超时覆盖');
    assert.equal(result.exitCode, 0);
    assert.equal(result.verification, 'passed');
    assert.equal(result.reset?.applied, true);
    assert.equal(result.reset?.recovered, false);
    assert.equal(result.deviceRecovery?.recovered, false, '复位超时后设备恢复轴为 false');
    assert.equal(result.device, 'offline');
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.retry?.auto, false);
    assert.equal(result.sessionId, id);
    assert.equal(calls.filter((entry) => entry.args.includes('write_flash')).length, 1);
    assert.ok(elapsed < 1500, `resetAfter 超时必须受 resetTimeoutMs 约束：${elapsed}ms`);
    assert.equal(session.getState(), 'waiting-device');
    assert.ok(transports.length >= 1);
  }
});

test('S2-05 启动日志捕获有界：超过 200 行截断并如实记 truncated/lost/gap，不冒充完整验证', async (t) => {
  const lineCount = 260;
  const manyLines = Array.from({ length: lineCount }, (_, index) => `I (${index}) boot: line-${index} payload`).join('\r\n') + '\r\n';
  const { service } = await createFastService(t, {
    initialPorts: [pnp('A', 'COM7')],
    onSetSignals: (transport, signal) => {
      if (signal.rts === true) transport.emitData(manyLines);
    },
  });
  // 小环形缓冲：大量启动行同时触发丢弃账本（dropped 帧），验证 lost 如实记录。
  const session = await openSession(service, { maxLines: 5 });
  const id = session.getInfo().id;
  const { tool } = createToolFor(service, {
    processRunner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
  });
  const result = await tool.execute({
    action: 'reset', devSessionId: id, resetTimeoutMs: 1000, bootLogMs: 150,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.executed, true);
  assert.equal(result.bootLog?.armOrder, 'before-reset');
  assert.ok(result.bootLog?.lines?.length <= 200, `启动日志行数必须 <= 200，实际 ${result.bootLog?.lines?.length}`);
  assert.equal(result.bootLog?.lineCount, result.bootLog?.lines?.length);
  assert.ok(result.bootLog?.totalLines >= lineCount, `总行数应记录完整计数：${result.bootLog?.totalLines}`);
  assert.ok(result.bootLog?.omittedLines >= lineCount - 200, `应记录省略行数：${result.bootLog?.omittedLines}`);
  assert.equal(result.bootLog?.truncated, true, '超出行数/字符上限必须标 truncated');
  assert.equal(result.bootLog?.lost, true, '环形缓冲丢弃必须标 lost');
  assert.ok(result.bootLog?.lostLines > 0);
  assert.equal(result.bootLog?.gap, true);
  assert.equal(result.bootLog?.complete, false, '截断/丢行不得当成完整启动日志验证');
  const chars = (result.bootLog?.lines ?? []).reduce((sum, line) => sum + line.text.length, 0);
  assert.ok(chars <= 16 * 1024, `字符数必须有界：${chars}`);
  const cursors = (result.bootLog?.lines ?? []).map((line) => line.cursor);
  assert.equal(cursors.every((cursor) => Number.isInteger(cursor)), true, '截断视图每行仍有整数 cursor');
  assert.equal(cursors.every((cursor, index) => index === 0 || cursor > cursors[index - 1]), true);
  assert.equal(Number.isInteger(result.bootLog?.lastEventCursor), true);
  assert.ok(result.bootLog.lastEventCursor >= cursors[cursors.length - 1], 'lastEventCursor 覆盖被省略的后续行');
  assert.ok(result.bootLog.lastEventCursor >= lineCount);

  // 摘要模式：只回有界关键启动行，但保留 cursor 与可回读引用；原始会话日志仍在。
  const summarized = await tool.execute({
    action: 'reset', devSessionId: id, resetTimeoutMs: 1000, bootLogMs: 150, summary: true,
  }, { scope: SCOPE });
  assert.equal(summarized.ok, true, JSON.stringify(summarized));
  assert.equal(summarized.summary, true);
  assert.ok(summarized.bootLog?.lines?.length <= 24);
  assert.equal(summarized.bootLog?.summaryLinesTruncated, true);
  assert.ok(summarized.bootLog?.lineCount > 24);
  assert.equal(
    summarized.bootLog?.summaryLinesOmitted,
    summarized.bootLog.lineCount - summarized.bootLog.lines.length,
  );
  assert.equal(summarized.bootLog?.lines?.every((line) => Number.isInteger(line.cursor)), true);
  assert.equal(Number.isInteger(summarized.bootLog?.lastEventCursor), true);
  assert.equal(summarized.readback?.sessionId, id);
  assert.equal(summarized.readback?.bootLog?.lastEventCursor, summarized.bootLog?.lastEventCursor);
  assert.equal(summarized.readback?.history?.action, 'history');
});

/* S2-06：独占端口与离线写入语义。 */

test('S2-06 并发两笔 flash：一笔成功一笔 flash/port-busy；烧录期间普通写入被拒；离线写入立即报错不缓存', async (t) => {
  const { service } = await createFastService(t, { initialPorts: [pnp('A', 'COM7')] });
  const session = await openSession(service);
  const id = session.getInfo().id;
  const fs = createFakeFs({ 'C:/fw/app.bin': BIN });
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let writeStarts = 0;
  const runner = async (_command, args) => {
    if (args.includes('write_flash')) {
      writeStarts += 1;
      ready.resolve();
      await gate.promise;
      return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    }
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const { tool } = createToolFor(service, { processRunner: runner, fileSystem: fs });
  const args = { action: 'flash', devSessionId: id, firmwarePath: 'C:/fw/app.bin', offset: '0x10000' };
  const first = tool.execute(args, { scope: SCOPE });
  await ready.promise;
  const second = await tool.execute(args, { scope: SCOPE });
  assert.equal(second.ok, false, JSON.stringify(second));
  assert.equal(second.error.code, 'flash/port-busy');
  assert.equal(second.executed, false);
  assert.equal(second.processesStarted ?? 0, 0);
  assert.equal(second.outcome, 'not-executed');
  assert.deepEqual(second.retry, { auto: false });
  assert.equal(writeStarts, 1, '同一工具仅有第一笔进入 write_flash');

  // 烧录窗口内普通写入立即被拒（session 处于 flashing 挂起态，不缓存）。
  await assert.rejects(service.write(id, 'X', { scope: SCOPE }), (error) => error.code === 'session/not-connected');
  assert.equal(session.getInfo().id, id);
  assert.equal(session.getState(), 'flashing');

  gate.resolve();
  const firstResult = await first;
  assert.equal(firstResult.ok, true, JSON.stringify(firstResult));
  assert.equal(firstResult.executed, true);
  assert.equal(firstResult.verification, 'passed');
  assert.equal(firstResult.outcome, 'succeeded');
  assert.equal(writeStarts, 1);
  assert.equal(session.getState(), 'connected');

  // 离线时普通写入与烧录都立即报错，不缓存等待。
  const { catalog, transports } = { catalog: null, transports: null };
  assert.equal(catalog, null);
  assert.equal(transports, null);
  const offlineService = new SerialLogService({
    catalog: createCatalog([]),
    discoveryScanIntervalMs: 20,
    transportFactory: () => new FakeTransport(),
  });
  t.after(() => offlineService.dispose());
  const offline = await offlineService.open({
    path: 'COM7', stableId: 'A', baudRate: 115200, projectKey: PROJECT, scope: SCOPE,
  });
  await waitFor(() => offline.getState() === 'waiting-device', 3000);
  await assert.rejects(offlineService.write(offline.getInfo().id, 'X', { scope: SCOPE }), (error) => error.code === 'device/offline');
  const { tool: offlineTool } = createToolFor(offlineService, { processRunner: runner, fileSystem: fs });
  const offlineResult = await offlineTool.execute(args, { scope: SCOPE });
  assert.equal(offlineResult.ok, false);
  assert.equal(offlineResult.error.code, 'device/offline');
  assert.equal(offlineResult.executed, false);
  assert.equal(offlineResult.outcome, 'not-executed');
  assert.equal(offlineResult.device, 'offline');
  assert.equal(writeStarts, 1, '离线写入不启动进程、不缓存');
});

/* S2-07：真实入口（MCP HTTP、stdio 代理、shell RPC）与 18 KB 预算实测。 */

async function createProductionHarness(t, { initialPorts = [pnp('A', 'COM7')], spawnHook = null, onSetSignals = null } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 's2-prod-'));
  const catalog = createCatalog(initialPorts);
  const transports = [];
  const firmwarePath = path.join(dir, 'fw.bin');
  await writeFile(firmwarePath, BIN);
  const env = {};
  const root = createHostServices({
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    env,
    warn: () => {},
    catalog,
    transportFactory: () => {
      const transport = new FakeTransport({
        onSetSignals: (current, signal) => {
          if (typeof onSetSignals === 'function') {
            onSetSignals(current, signal);
            return;
          }
          if (signal.rts === true) current.emitData('I (10) boot: RX ready\r\n');
        },
      });
      transports.push(transport);
      return transport;
    },
  });
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: root });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  const baseUrl = `http://127.0.0.1:${port}`;
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const mcpUrl = `${baseUrl}${protocol.ENDPOINTS.MCP}?${protocol.TOKEN_QUERY}=${encodeURIComponent(granted.token)}`;
  const rpcUrl = `${baseUrl}${protocol.ENDPOINTS.RPC}`;
  const spawnCalls = [];
  const originalSpawn = cp.spawn;
  cp.spawn = (_command, args = []) => {
    const list = [...args];
    spawnCalls.push(list);
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill() {},
    });
    queueMicrotask(() => {
      if (typeof spawnHook === 'function') {
        spawnHook(list, child);
        return;
      }
      if (list.includes('chip_id')) child.stdout.emit('data', 'Chip is ESP32-S3\nFlash size: 4MB\n');
      if (list.includes('write_flash')) child.stdout.emit('data', 'Wrote\nHash of data verified.\n');
      child.emit('close', 0);
    });
    return child;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    cp.spawn = originalSpawn;
    syncBuiltinESMExports();
    await host.close();
    await root.dispose();
    await rm(dir, { recursive: true, force: true });
  });

  const callMcp = async (name, params = {}) => {
    const response = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name, arguments: { project: PROJECT, ...params } },
      }),
    });
    const body = await response.json();
    return { isError: body.result?.isError === true, payload: JSON.parse(body.result.content[0].text) };
  };
  const callRpc = async (action, params = {}, token = ROOT_TOKEN) => {
    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [protocol.TOKEN_HEADER]: token },
      body: JSON.stringify({ action, params, client: { kind: 'shell', pid: 42 } }),
    });
    return response.json();
  };
  return { dir, env, root, catalog, transports, firmwarePath, baseUrl, spawnCalls, callMcp, callRpc, granted, clients };
}

function lineReader(stream) {
  const inbox = [];
  const waiters = [];
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      inbox.push(JSON.parse(line));
      for (const resolve of waiters.splice(0)) resolve();
    }
  });
  return {
    async next() {
      while (inbox.length === 0) await new Promise((resolve) => waiters.push(resolve));
      return inbox.shift();
    },
  };
}

test('S2-07 真实入口：MCP HTTP、stdio 代理、shell RPC 同一动作，旧开关被拒，18 KB 预算实测', async (t) => {
  const h = await createProductionHarness(t);
  const opened = await h.callMcp('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.payload.ok, true, JSON.stringify(opened));
  const id = opened.payload.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitFor(() => session.getState() === 'connected', 3000);
  // G4：危险烧录动作显式授权；grant 绑定项目 + 真实会话 targetDeviceId + 动作/影响/有效期。
  const binding = h.root.sessions.operationBindingOf(id, { scope: SCOPE });
  assert.equal(typeof binding?.targetDeviceId, 'string', '目标设备绑定必须是逻辑 targetDeviceId');

  // ① MCP HTTP：独立 reset + 带 resetAfter/history 的 flash 都走同一动作分派。
  const reset = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1000, bootLogMs: 50,
  });
  assert.equal(reset.payload.ok, true, JSON.stringify(reset));
  assert.equal(reset.payload.action, 'reset');
  assert.equal(reset.payload.executed, true);
  assert.equal(reset.payload.reset?.applied, true);
  await waitFor(() => session.getState() === 'connected', 3000);

  const flashed = await h.callMcp('serial_flash', {
    action: 'flash', devSessionId: id, firmwarePath: h.firmwarePath, offset: '0x10000',
    expectedChip: 'esp32s3', sha256: sha256(BIN), resetAfter: 'hard',
    resetTimeoutMs: 1000, bootLogMs: 50,
  });
  assert.equal(flashed.payload.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.payload.executed, true);
  assert.equal(flashed.payload.exitCode, 0);
  assert.equal(flashed.payload.verification, 'passed');
  assert.equal(flashed.payload.outcome, 'succeeded');
  assert.equal(flashed.payload.device, 'online');
  assert.deepEqual(flashed.payload.retry, { auto: false });
  assert.equal(h.spawnCalls.some((args) => args.includes('write_flash')), true);
  assert.equal(flashed.payload.reset?.applied, true);
  assert.equal(flashed.payload.bootLog?.armOrder, 'before-reset');
  assert.ok(flashed.payload.bootLog?.lines?.some((line) => /RX ready/.test(line.text)));
  assert.equal(flashed.payload.bootLog?.lines?.every((line) => Number.isInteger(line.cursor)), true);
  assert.equal(Number.isInteger(flashed.payload.bootLog?.lastEventCursor), true);
  assert.ok(flashed.payload.bootLog.lastEventCursor >= flashed.payload.bootLog.lines.at(-1).cursor);
  assert.equal(JSON.stringify(flashed.payload).includes(h.firmwarePath), false, 'MCP 载荷不含固件宿主路径');

  const history = await h.callMcp('serial_flash', { action: 'history', devSessionId: id });
  assert.equal(history.payload.ok, true, JSON.stringify(history));
  assert.equal(history.payload.records.length, 1);
  assert.equal(history.payload.records[0].flashId, flashed.payload.flashId);
  assert.equal(history.payload.records[0].outcome, 'succeeded');
  assert.equal(JSON.stringify(history.payload).includes(h.firmwarePath), false, 'history 载荷不含固件宿主路径');

  // ② stdio 代理：经真实 /client/register + /rpc 走同一 serial_flash 动作。
  const hostPid = process.pid;
  const discoveryFile = path.join(h.dir, discoveryFileName(hostPid, ROOT_TOKEN));
  writeFileSync(discoveryFile, JSON.stringify({
    v: 1, pid: hostPid, url: h.baseUrl, token: ROOT_TOKEN, startedAt: 1, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION,
  }));
  const link = createHostLink({
    directory: h.dir,
    pipe: '\\\\.\\pipe\\s2-proxy-test',
    lockFile: path.join(h.dir, 'host.lock.json'),
    hello: async () => ({ v: 1, op: 'hello', ok: true, pid: hostPid, state: 'running', protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, startedAt: 1, discoveryFile }),
    readLock: async () => ({ value: undefined }),
    probeHealth: async (url) => {
      const response = await fetch(`${url}${protocol.ENDPOINTS.HEALTH}`);
      const body = await response.json();
      return { state: 'alive', pid: body.pid };
    },
    probeLive: async () => ({ alive: true, pid: hostPid, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION, state: 'running' }),
    spawn: () => { throw new Error('host already running'); },
    argv: [],
    env: {},
    warn: () => {},
  });
  const stdioResult = await link.callTool('serial_flash', {
    project: PROJECT, action: 'history', devSessionId: id,
  });
  assert.equal(stdioResult.ok, true, JSON.stringify(stdioResult));
  assert.equal(stdioResult.records.length, 1);
  assert.equal(stdioResult.records[0].flashId, flashed.payload.flashId);

  const input = new PassThrough();
  const output = new PassThrough();
  createStdioServer({ host: link, input, output, stderr: new PassThrough() });
  const reader = lineReader(output);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })}\n`);
  await reader.next();
  input.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'serial_flash', arguments: { project: PROJECT, action: 'history', devSessionId: id } },
  })}\n`);
  const stdioLine = await reader.next();
  const stdioPayload = JSON.parse(stdioLine.result.content[0].text);
  assert.equal(stdioPayload.ok, true, JSON.stringify(stdioPayload));
  assert.equal(stdioPayload.records.length, 1);
  assert.equal(stdioPayload.records[0].flashId, flashed.payload.flashId);

  // ③ shell RPC：root 令牌直连 /rpc 调同一 serial.flash 动作。
  const projectToken = h.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const rpcHistory = await h.callRpc('serial.flash', { action: 'history', devSessionId: id, projectKey: PROJECT }, projectToken);
  assert.equal(rpcHistory.ok, true, JSON.stringify(rpcHistory));
  assert.equal(rpcHistory.records.length, 1);
  assert.equal(rpcHistory.records[0].flashId, flashed.payload.flashId);
  const rpcProbe = await h.callRpc('serial.flash', { action: 'probe', devSessionId: id, projectKey: PROJECT }, projectToken);
  assert.equal(rpcProbe.ok, true, JSON.stringify(rpcProbe));
  assert.equal(rpcProbe.action, 'probe');
  assert.equal(h.spawnCalls.some((args) => args.includes('chip_id')), true);

  // ④ 旧开关在 MCP 与 RPC 两个入口都继续被拒。
  for (const legacy of ['presencePolicy', 'autoReconnect']) {
    const viaMcp = await h.callMcp('serial_open', { port: 'COM7', baudRate: 115200, [legacy]: true });
    assert.equal(viaMcp.isError, true, `${legacy} MCP 必须被拒`);
    assert.equal(viaMcp.payload.error.code, 'tool/invalid-arguments');
    assert.match(viaMcp.payload.error.message, new RegExp(`${legacy} is no longer supported`));
    const viaRpc = await h.callRpc('serial.open', {
      path: 'COM7', baudRate: 115200, [legacy]: true,
    });
    assert.equal(viaRpc.ok, false, `${legacy} RPC 必须被拒`);
    assert.match(viaRpc.error.message, new RegExp(`${legacy} is no longer supported`));
  }

  // ⑤ MCP TOOLS 描述 18 KB 预算实测（不超 18,432 字节）。
  const toolsBytes = Buffer.byteLength(JSON.stringify(face.TOOLS), 'utf8');
  assert.ok(toolsBytes <= 18432, `TOOLS 字节数 ${toolsBytes} 超过 18432`);
  assert.equal(face.TOOLS.length, 17, '不新增 MCP 工具名');
});

test('S2-07 18KB 预算实测：JSON.stringify(TOOLS) 字节数不超过 18,432', () => {
  const bytes = Buffer.byteLength(JSON.stringify(face.TOOLS), 'utf8');
  assert.ok(bytes <= 18432, `实测 ${bytes} 字节，预算 18,432 字节`);
  const flash = face.TOOLS.find((tool) => tool.name === 'serial_flash');
  assert.deepEqual(flash.inputSchema.properties.action.enum, ['probe', 'plan', 'flash', 'erase', 'reset', 'history']);
  assert.deepEqual(flash.inputSchema.properties.format.enum, ['auto', 'bin', 'elf']);
  assert.deepEqual(flash.inputSchema.properties.resetAfter.enum, [false, 'hard']);
  assert.equal(flash.inputSchema.required.includes('action'), true);
  assert.equal(face.TOOLS.some((tool) => tool.name === 'serial_flash' && tool.description.includes('no auto-retry')), true);
});

test('S2-05 返修回归：最终授权拒绝不修改日志；通过后同步开启捕获并隔离旧行', async (t) => {
  for (const allow of [false, true]) {
    const { service, transports } = await createFastService(t, {
      initialPorts: [pnp('A', 'COM7')],
      onSetSignals: (transport, signal) => {
        if (signal.rts === true) transport.emitData('boot\n');
      },
    });
    const session = await openSession(service);
    const id = session.getInfo().id;
    const { tool } = createToolFor(service, {
      processRunner: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
    });
    transports[0].emitData('first-');
    const result = await tool.execute(
      { action: 'reset', devSessionId: id, resetTimeoutMs: 1000, bootLogMs: 80 },
      {
        scope: SCOPE,
        [FLASH_LIVE_AUTH]: async (_request, options = null) => {
          transports[0].emitData('second\nlate-');
          if (!allow) return { ok: false, reason: 'binding-mismatch' };
          return { ok: true, finalResult: options.finalSubmit({ ok: true }) };
        },
      },
    );
    if (!allow) {
      assert.equal(result.ok, false, '最终授权拒绝必须失败');
      assert.deepEqual(result.bootLog?.lines ?? [], [], '拒绝路径不得生成启动日志条目');
      assert.equal(result.bootLog?.complete, false);
      assert.deepEqual(
        session.getSnapshot().lines.map((line) => line.text),
        ['first-second'],
        '拒绝路径不得提前 flush 切断原有半行',
      );
    } else {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(
        result.bootLog?.lines?.map((line) => line.text),
        ['boot'],
        '通过后捕获只记录脉冲后的启动行',
      );
      assert.equal(result.bootLog?.complete, true);
      const texts = session.getSnapshot().lines.map((line) => line.text);
      assert.deepEqual(texts.slice(0, 2), ['first-second', 'late-'], '旧行保持原有边界且不进入新 bootLog');
      assert.equal(texts.includes('boot'), true);
    }
    transports[0].emitData('tail\n');
    await service.dispose();
  }
});

test('S2-07 生产入口返修回归：捕获时序、UTF-8 原始偏移、摘要回读引用与尾帧游标', async (t) => {
  let signalHandler = () => {};
  const h = await createProductionHarness(t, {
    onSetSignals: (current, signal) => signalHandler(current, signal),
    spawnHook: (list, child) => {
      if (list.includes('chip_id')) {
        child.stdout.emit('data', `PROBE-HEAD\n${'p'.repeat(1000)}\nChip is ESP32-S3\nFlash size: 4MB\n`);
      }
      child.emit('close', 0);
    },
  });
  const opened = await h.callMcp('serial_open', { port: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.payload.ok, true, JSON.stringify(opened));
  const id = opened.payload.session.id;
  const session = h.root.sessions.getSession(id, { scope: SCOPE });
  await waitFor(() => session.getState() === 'connected', 3000);
  const emitData = (data) => h.transports.at(-1).emitData(data);

  // ① P1：复核期间到达的旧数据与旧半行不进入新 bootLog，也不被提前切断。
  signalHandler = (current, signal) => {
    if (signal.rts === true) current.emitData('BOOT\n');
  };
  emitData('OLD1-');
  const originalResolve = h.root.sessions.resolvePhysicalSerialTarget.bind(h.root.sessions);
  let injected = false;
  h.root.sessions.resolvePhysicalSerialTarget = async function resolveAndInject(query) {
    if (!injected) {
      injected = true;
      emitData('OLD2\nOLD3-');
    }
    return originalResolve(query);
  };
  const resetOld = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 165,
  });
  assert.equal(injected, true, '生产入口应经过最终身份复核');
  assert.equal(resetOld.payload.ok, true, JSON.stringify(resetOld));
  assert.deepEqual(resetOld.payload.bootLog?.lines?.map((line) => line.text), ['BOOT'], '旧日志不得进入本次 bootLog');
  assert.equal(resetOld.payload.bootLog?.complete, true);
  assert.equal(Object.hasOwn(resetOld.payload.bootLog ?? {}, 'firstEventCursor'), false, '内部捕获元数据不外泄');
  const oldTexts = session.getSnapshot().lines.map((line) => line.text);
  assert.equal(oldTexts.includes('OLD1-OLD2'), true, '复核前旧半行不得被提前切行');
  assert.equal(oldTexts.includes('OLD3-'), true);
  assert.equal(oldTexts.includes('OLD1-'), false);

  // ② P2 UTF-8 原始偏移：拆分的 2 字节 + 复位后新行偏移与 raw 证据跨度按真实 RX 字节计。
  signalHandler = (current, signal) => {
    if (signal.rts === true) current.emitData(Buffer.from('NEXT\nlater\n', 'utf8'));
  };
  const prefix = Buffer.concat([Buffer.from('old'), Buffer.from('你', 'utf8').subarray(0, 2)]);
  const streamBeforeOld = session.getRawStatus().streamBytes;
  const cursorBeforeOld = session.getStats().totalLines;
  emitData(prefix);
  const byteStart = session.getRawStatus().streamBytes;
  assert.equal(byteStart, streamBeforeOld + prefix.length);
  const resetRaw = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 120,
  });
  assert.equal(resetRaw.payload.ok, true, JSON.stringify(resetRaw));
  assert.deepEqual(resetRaw.payload.bootLog?.lines?.map((line) => line.text), ['NEXT', 'later']);
  const oldCursor = cursorBeforeOld + 1;
  assert.equal(session.getLineRawOffset(oldCursor), streamBeforeOld, '替换字符行起点按真实 RX 字节计');
  assert.equal(session.getLineRawLength(oldCursor), prefix.length, '替换字符行证据跨度按已消费真实 RX 字节计');
  const rawEvidence = session.getRawEvidence(streamBeforeOld, prefix.length);
  assert.equal(rawEvidence?.length, prefix.length);
  assert.equal(rawEvidence?.sha256, sha256(prefix));
  const snapshotAfterRaw = session.getSnapshot().lines;
  const nextCursor = snapshotAfterRaw.findIndex((line) => line.text === 'NEXT') + 1;
  const laterCursor = snapshotAfterRaw.findIndex((line) => line.text === 'later') + 1;
  assert.equal(session.getLineRawOffset(nextCursor), byteStart);
  assert.equal(session.getLineRawOffset(laterCursor), byteStart + 5);
  const rawRead = await h.callMcp('serial_raw_read', { devSessionId: id, byteOffset: byteStart, maxBytes: 11 });
  assert.equal(rawRead.payload.ok, true, JSON.stringify(rawRead));
  assert.equal(Buffer.from(rawRead.payload.bytes, 'base64').toString('utf8'), 'NEXT\nlater\n');
  assert.equal(rawRead.payload.lostBytes, 0);

  // ③ P2 独立 probe 摘要：从已验证会话补回读引用，默认 probe 形状不变。
  const defaultProbe = await h.callMcp('serial_flash', { action: 'probe', devSessionId: id });
  assert.equal(defaultProbe.payload.ok, true, JSON.stringify(defaultProbe));
  assert.equal(Object.hasOwn(defaultProbe.payload, 'readback'), false, '默认 probe 形状不变');
  assert.equal(Object.hasOwn(defaultProbe.payload, 'sessionId'), false, '默认 probe 不长出 sessionId');
  const probeSummary = await h.callMcp('serial_flash', { action: 'probe', devSessionId: id, summary: true });
  assert.equal(probeSummary.payload.ok, true, JSON.stringify(probeSummary));
  assert.equal(probeSummary.payload.summary, true);
  assert.ok(probeSummary.payload.stdout.length <= 512);
  assert.equal(probeSummary.payload.readback?.sessionId, id);
  assert.deepEqual(probeSummary.payload.readback?.flashOutput, {
    tool: 'serial_read', devSessionId: id, source: 'flash',
  });
  assert.deepEqual(probeSummary.payload.readback?.deviceLog, {
    tool: 'serial_read', devSessionId: id, source: 'device',
  });
  const probeReplay = await h.callMcp('serial_read', { devSessionId: id, source: 'flash', maxBytes: 1048576 });
  assert.equal(probeReplay.payload.ok, true, JSON.stringify(probeReplay));
  assert.ok(probeReplay.payload.text.includes('PROBE-HEAD'), '摘要截断的探测输出可从会话 flash 源读回');

  // ④ P2 回读起点：空窗口无无效引用；超长首行被裁剪时仍从首条设备行游标开始。
  signalHandler = () => {};
  const emptyReset = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 80, summary: true,
  });
  assert.equal(emptyReset.payload.ok, true, JSON.stringify(emptyReset));
  assert.deepEqual(emptyReset.payload.bootLog?.lines ?? [], []);
  assert.equal(emptyReset.payload.readback?.bootLog, null, '真正空窗口返回空引用');

  signalHandler = (current, signal) => {
    if (signal.rts === true) current.emitData(`${'X'.repeat(17000)}\ngood\n`);
  };
  const oversizeReset = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 120, summary: true,
  });
  assert.equal(oversizeReset.payload.ok, true, JSON.stringify(oversizeReset));
  assert.deepEqual(oversizeReset.payload.bootLog?.lines?.map((line) => line.text), ['good']);
  assert.equal(Number.isInteger(oversizeReset.payload.readback?.bootLog?.cursor), true, '超长首行仍保留首条设备行游标');
  const { tool: bootTool, ...bootRef } = oversizeReset.payload.readback.bootLog;
  assert.equal(bootTool, 'serial_read');
  assert.equal(Object.hasOwn(oversizeReset.payload.bootLog, 'firstEventCursor'), false);
  const oversizeRead = await h.callMcp(bootTool, { devSessionId: id, ...bootRef, maxBytes: 1048576 });
  assert.equal(oversizeRead.payload.ok, true, JSON.stringify(oversizeRead));
  assert.equal(oversizeRead.payload.lineCount, 2, '从首条设备行游标可回读超长首行和后续行');
  assert.ok(oversizeRead.payload.text.endsWith('good'));

  signalHandler = (current, signal) => {
    if (signal.rts === true) current.emitData(`${'x'.repeat(17000)}\n`);
  };
  const allOversize = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 120, summary: true,
  });
  assert.equal(allOversize.payload.ok, true, JSON.stringify(allOversize));
  assert.equal(allOversize.payload.bootLog?.lineCount, 0);
  assert.equal(Number.isInteger(allOversize.payload.readback?.bootLog?.cursor), true, '全超长窗口引用不得为 null');
  const allOversizeRead = await h.callMcp('serial_read', allOversize.payload.readback.bootLog);
  assert.notEqual(allOversizeRead.payload?.error?.code, 'tool/invalid-arguments');
  assert.ok(!String(allOversizeRead.payload?.error?.message ?? '').includes('cursor must be integer'));

  // ⑤ P2 尾帧与末游标：默认合并帧尾部完整行在 settle 前交付，末游标与会话一致；续读不重复。
  signalHandler = (current, signal) => {
    if (signal.rts === true) current.emitData('A\n');
    else current.emitData('B\n');
  };
  const tailReset = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 105,
  });
  assert.equal(tailReset.payload.ok, true, JSON.stringify(tailReset));
  assert.deepEqual(tailReset.payload.bootLog?.lines?.map((line) => line.text), ['A', 'B']);
  assert.equal(tailReset.payload.bootLog?.complete, true);
  const tailCursor = tailReset.payload.bootLog?.lastEventCursor;
  assert.equal(Number.isInteger(tailCursor), true);
  assert.equal(tailCursor, session.getStats().totalLines, '末游标覆盖已入账尾帧');
  const inclusiveRead = await h.callMcp('serial_read', {
    devSessionId: id, source: 'device', cursor: tailCursor, maxLines: 1,
  });
  assert.equal(inclusiveRead.payload.ok, true, JSON.stringify(inclusiveRead));
  assert.equal(inclusiveRead.payload.events?.[0]?.cursor, tailCursor, 'serial_read cursor 为包含起点');
  assert.equal(inclusiveRead.payload.events?.[0]?.text, 'B');
  const continueRead = await h.callMcp('serial_read', {
    devSessionId: id, source: 'device', cursor: tailCursor + 1, maxLines: 5,
  });
  assert.equal(continueRead.payload.ok, true, JSON.stringify(continueRead));
  assert.equal((continueRead.payload.events ?? []).some((event) => event.cursor === tailCursor), false, '续读不得重复尾行');

  signalHandler = (current, signal) => {
    if (signal.rts !== true) current.emitData('on-release\n');
  };
  const releaseReset = await h.callMcp('serial_flash', {
    action: 'reset', devSessionId: id, resetTimeoutMs: 1100, bootLogMs: 90, summary: true,
  });
  assert.equal(releaseReset.payload.ok, true, JSON.stringify(releaseReset));
  assert.deepEqual(releaseReset.payload.bootLog?.lines?.map((line) => line.text), ['on-release']);
  assert.equal(releaseReset.payload.bootLog?.lastEventCursor, session.getStats().totalLines);
  assert.equal(releaseReset.payload.readback?.bootLog?.lastEventCursor, releaseReset.payload.bootLog?.lastEventCursor);
});
