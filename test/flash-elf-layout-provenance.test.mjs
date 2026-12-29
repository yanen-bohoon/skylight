/**
 * item 265：Rust/esp-hal ELF 显式布局输入与 BIN 源 ELF 溯源回归。
 *
 * - 全部使用隔离替身与程序化生成的最小合成 ELF（不提交大二进制/真实设备产物、不碰 COM/真机）；
 * - 覆盖真实 ESP32-S3 partitions.csv（app 0x10000, 0x3e0000 等）与 espflash 4.7.0 产物对照；
 * - 覆盖缺失/歧义应用段拒绝、越界/布局不匹配拒绝、芯片/架构校验不放松、不猜常见文件名；
 * - 覆盖 BIN 绑定源 ELF（哈希/大小/分区/生成工具证据写入 fingerprint/plan/result/history 且不泄宿主路径）；
 * - 覆盖与 #61/#62（launch/attach、expectedOffset、executionPhase、open-only/cleanup）兼容。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  extractEmbeddedAppElfSha256,
  inspectEspAppImage,
} from '../host/firmware-image.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { createFlashRecordStore } from '../host/flash-records.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { FLASH_LIVE_AUTH } from '../host/actions.js';
import {
  FLASH_BACKEND_CAPABILITIES,
  FLASH_BACKEND_REQUEST_FIELDS,
  normalizeFlashBackendRequest,
} from '../host/flash-backend-contract.js';
import {
  compareDebugElfWithFirmware,
  normalizeDebugLaunchAttachRequest,
} from '../host/debug-launch-attach-contract.js';
import { TOOLS, toolArgumentProblem, rpcRequest } from '../host/mcp-face.js';

const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-item265' });

/* 真实 ESP32-S3 Rust/esp-hal partitions.csv 样本（app 0x10000, 0x3e0000）。 */
const REAL_ESP32S3_PARTITIONS_CSV = `# Name, Type, SubType, Offset, Size, Flags
nvs,data,nvs,0x9000,0x6000,
phy_init,data,phy,0xf000,0x1000,
factory,app,factory,0x10000,0x3e0000,
thermal_base,data,undefined,0x3f0000,0x6000,
`;

const MULTI_APP_PARTITIONS_CSV = `# Name, Type, SubType, Offset, Size, Flags
nvs,data,nvs,0x9000,0x4000,
otadata,data,ota,0xd000,0x2000,
ota_0,app,ota_0,0x10000,0x1e0000,
ota_1,app,ota_1,0x1f0000,0x1e0000,
`;

const NO_APP_PARTITIONS_CSV = `# Name, Type, SubType, Offset, Size, Flags
nvs,data,nvs,0x9000,0x6000,
storage,data,spiffs,0x10000,0x100000,
`;

/* 真实 partition-table-rs.bin 前 160 字节（4 个表项 + 0xEBEB MD5 表项）。 */
const REAL_RS_TABLE_HEX = 'aa50010200900000006000006e76730000000000000000000000000000000000'
  + 'aa50010100f00000001000007068795f696e6974000000000000000000000000'
  + 'aa5000000000010000003e00666163746f727900000000000000000000000000'
  + 'aa50010600003f0000600000746865726d616c5f626173650000000000000000'
  + 'ebebffffffffffffffffffffffffffffdd727d847b9c66f0eff734ac13270ab4';

/**
 * 最小合成 32-bit LE ELF（504 B），同时可被 espflash 4.7.0 save-image 与 esptool elf2image 离线转换。
 * machine=94 (EM_XTENSA / ESP32-S3), machine=243 (EM_RISCV / ESP32-C3)。
 */
function buildMinimalEspElf({ machine = 94, entry = 0x40378000 } = {}) {
  const ehdrSize = 52;
  const phdrSize = 32;
  const shdrSize = 40;
  const codeOffset = 0x100;
  const codeLen = 64;
  const strOffset = 0x140;
  const shstrtab = Buffer.from('\0.text\0.shstrtab\0');
  const shoff = 0x180;
  const buf = Buffer.alloc(shoff + shdrSize * 3, 0);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]).copy(buf, 0);
  buf.writeUInt16LE(2, 16); // ET_EXEC
  buf.writeUInt16LE(machine, 18);
  buf.writeUInt32LE(1, 20); // EV_CURRENT
  buf.writeUInt32LE(entry, 24);
  buf.writeUInt32LE(ehdrSize, 28); // e_phoff
  buf.writeUInt32LE(shoff, 32); // e_shoff
  buf.writeUInt16LE(ehdrSize, 40);
  buf.writeUInt16LE(phdrSize, 42);
  buf.writeUInt16LE(1, 44);
  buf.writeUInt16LE(shdrSize, 46);
  buf.writeUInt16LE(3, 48);
  buf.writeUInt16LE(2, 50);
  // PT_LOAD
  buf.writeUInt32LE(1, ehdrSize + 0);
  buf.writeUInt32LE(codeOffset, ehdrSize + 4);
  buf.writeUInt32LE(entry, ehdrSize + 8);
  buf.writeUInt32LE(entry, ehdrSize + 12);
  buf.writeUInt32LE(codeLen, ehdrSize + 16);
  buf.writeUInt32LE(codeLen, ehdrSize + 20);
  buf.writeUInt32LE(5, ehdrSize + 24);
  buf.writeUInt32LE(4, ehdrSize + 28);
  Buffer.from([0x00, 0x41, 0x36, 0x0d, 0xf0, 0x00, 0x00, 0x00]).copy(buf, codeOffset);
  shstrtab.copy(buf, strOffset);
  // Section 1: .text
  const s1 = shoff + shdrSize;
  buf.writeUInt32LE(1, s1 + 0);
  buf.writeUInt32LE(1, s1 + 4);
  buf.writeUInt32LE(6, s1 + 8);
  buf.writeUInt32LE(entry, s1 + 12);
  buf.writeUInt32LE(codeOffset, s1 + 16);
  buf.writeUInt32LE(codeLen, s1 + 20);
  buf.writeUInt32LE(4, s1 + 32);
  // Section 2: .shstrtab
  const s2 = shoff + shdrSize * 2;
  buf.writeUInt32LE(7, s2 + 0);
  buf.writeUInt32LE(3, s2 + 4);
  buf.writeUInt32LE(strOffset, s2 + 16);
  buf.writeUInt32LE(shstrtab.length, s2 + 20);
  buf.writeUInt32LE(1, s2 + 32);
  return buf;
}

/* 对齐 espflash 4.7.0 save-image 产物头部的 144 字节 ESP32-S3 应用镜像样本（magic 0xE9, dio/8MB/80m, entry 0x40378000, chip 0x0009）。 */
function buildEsp32S3AppImageFixture() {
  const image = Buffer.alloc(144, 0);
  Buffer.from('e901023f00803740ee000000090000000063000000000001', 'hex').copy(image, 0);
  // 1 segment header (load_addr=0x40378000, len=64) + payload
  image.writeUInt32LE(0x40378000, 24);
  image.writeUInt32LE(64, 28);
  Buffer.from([0x00, 0x41, 0x36, 0x0d, 0xf0, 0x00, 0x00, 0x00]).copy(image, 32);
  return image;
}

/* 构造完整有效的 ESP32-S3 应用镜像（与 esptool 5.7.0 / espflash 4.7.0 字节布局一致：
 * 24 B 头 + 256 B esp_app_desc_t 段 + 可选额外段 + 16 B 零填充 + 0xEF XOR 校验和 + 可选 32 B 尾部 SHA-256）。
 * 默认双段（256 B app_desc + 64 B .text）+ hashAppended=1 → 精确 400 字节；hashAppended=0 → 368 字节。 */
function buildEsp32S3AppImageWithAppDesc({
  elfSha256Hex = null,
  hashAppended = 1,
  includeSecondSegment = true,
} = {}) {
  const seg0 = Buffer.alloc(256, 0);
  seg0.writeUInt32LE(0xabcd5432, 0); // ESP_APP_DESC_MAGIC_WORD
  Buffer.from('item271-app').copy(seg0, 48);
  if (typeof elfSha256Hex === 'string') {
    Buffer.from(elfSha256Hex, 'hex').copy(seg0, 144); // file offset 0x20 + 0x90 = 0xb0
  }
  const segments = [{ loadAddr: 0x3c020020, data: seg0 }];
  if (includeSecondSegment) {
    const seg1 = Buffer.alloc(64, 0);
    Buffer.from([0x00, 0x41, 0x36, 0x0d, 0xf0, 0x00, 0x00, 0x00]).copy(seg1, 0);
    segments.push({ loadAddr: 0x40378000, data: seg1 });
  }
  const header = Buffer.from('e901023f00803740ee000000090000000063000000000001', 'hex');
  header[1] = segments.length;
  header[23] = hashAppended ? 1 : 0;
  const parts = [header];
  let cursor = header.length;
  let checksum = 0xef;
  for (const seg of segments) {
    const segHeader = Buffer.alloc(8, 0);
    segHeader.writeUInt32LE(seg.loadAddr >>> 0, 0);
    segHeader.writeUInt32LE(seg.data.length >>> 0, 4);
    parts.push(segHeader, seg.data);
    for (const byte of seg.data) checksum ^= byte;
    cursor += 8 + seg.data.length;
  }
  const paddedEnd = (Math.floor(cursor / 16) + 1) * 16;
  const padAndChecksum = Buffer.alloc(paddedEnd - cursor, 0);
  padAndChecksum[padAndChecksum.length - 1] = checksum;
  parts.push(padAndChecksum);
  const body = Buffer.concat(parts);
  if (!hashAppended) return body;
  const trailer = createHash('sha256').update(body).digest();
  return Buffer.concat([body, trailer]);
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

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
    async readdir(dir) {
      if (dirs.has(dir)) return dirs.get(dir);
      const prefix = `${String(dir).replace(/[\\/]+$/, '')}/`;
      const names = new Set();
      for (const filePath of files.keys()) {
        const normalized = filePath.replace(/\\/g, '/');
        if (!normalized.startsWith(prefix)) continue;
        const rest = normalized.slice(prefix.length);
        if (rest !== '' && !rest.includes('/')) names.add(rest);
      }
      return [...names];
    },
    async mkdir() {},
    async unlink(target) { files.delete(target); },
  };
}

function createFakeService({ port = 'COM19', stableId = 'USB\\VID_303A&PID_1001\\ITEM265' } = {}) {
  let generation = 1;
  const session = {
    getInfo: () => ({ id: 's1', path: port, stableId, state: 'connected' }),
    getIdentity: () => ({ id: 's1', path: port, stableId, state: 'connected', generation }),
    getState: () => 'connected',
    getGeneration: () => generation,
  };
  return {
    findSerialSession: ({ sessionId }) => (sessionId === 's1' ? session : null),
    operationBindingOf: (sessionId) => (sessionId === 's1'
      ? { targetDeviceId: 'dev-esp32s3', channelId: 'ch-s1', generation }
      : null),
    withFlashSuspended: async (_action, fn) => {
      generation += 1;
      return fn({
        generation,
        event: () => {},
        output: () => {},
        markDeviceLost: () => {},
        identity: async () => session.getIdentity(),
      });
    },
    appendWorkflowEvent: () => {},
  };
}

function createFakeRunner({
  fs,
  calls,
  convertedImage = buildEsp32S3AppImageFixture(),
  chipOutput = 'Chip is ESP32-S3 (QFN56)\nMAC: cc:68:c7:8d:b4:0c\n',
  flashIdOutput = 'Chip is ESP32-S3 (QFN56)\nMAC: cc:68:c7:8d:b4:0c\nDetected flash size: 8MB\n',
} = {}) {
  return async (_command, args) => {
    const sub = ['elf2image', 'chip_id', 'flash_id', 'write_flash', 'erase_flash'].find((token) => args.includes(token)) ?? 'unknown';
    calls.push({ sub, args: [...args] });
    if (sub === 'elf2image') {
      const outIndex = args.indexOf('--output');
      if (outIndex >= 0 && typeof args[outIndex + 1] === 'string') {
        fs.files.set(args[outIndex + 1], convertedImage);
      }
      return { exitCode: 0, stdout: 'Creating ESP32-S3 image...\nSuccessfully created ESP32-S3 image.\n', stderr: '' };
    }
    if (sub === 'chip_id') return { exitCode: 0, stdout: chipOutput, stderr: '' };
    if (sub === 'flash_id') return { exitCode: 0, stdout: flashIdOutput, stderr: '' };
    if (sub === 'write_flash') return { exitCode: 0, stdout: 'Wrote 144 bytes\nHash of data verified.\n', stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

function createToolFor({ fs, runner, service = createFakeService(), records = createFlashRecordStore() }) {
  const tool = createSerialFlashTool({
    service,
    fileSystem: fs,
    processRunner: runner,
    records,
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'], supportsVerify: true }),
    now: () => 1_760_000_000_000,
  });
  return { tool, service, records };
}

test('item265: Rust/esp-hal ELF 缺少显式 layout 且无项目配置时仍报 flash/config-missing，绝不从常见 partitions.csv 猜布局', async () => {
  const elf = buildMinimalEspElf();
  const elfPath = 'C:/proj/rust-hal/target/xtensa-esp32s3-none-elf/release/app';
  const fs = createFakeFs({
    [elfPath]: elf,
    'C:/proj/rust-hal/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/rust-hal/target/xtensa-esp32s3-none-elf/release/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
  });
  const calls = [];
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });

  const result = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
  }, { scope: SCOPE });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/config-missing');
  assert.equal(result.executed, false);
  assert.equal(result.processesStarted, 0);
  assert.equal(calls.length, 0);
});

test('item265: Rust/esp-hal ELF 使用显式 layout（真实 ESP32-S3 partitions.csv + flashSize）生成完整计划并可烧录落记录', async () => {
  const elf = buildMinimalEspElf();
  const image = buildEsp32S3AppImageFixture();
  const elfPath = 'C:/proj/rust-hal/target/xtensa-esp32s3-none-elf/release/app';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const fs = createFakeFs({
    [elfPath]: elf,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
  });
  const calls = [];
  const records = createFlashRecordStore();
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls, convertedImage: image }), records });

  const plan = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: {
      partitionTablePath: partPath,
      flashSize: '8mb',
      flashMode: 'dio',
      flashFreq: '80mhz',
      appPartition: 'factory',
      appOffset: '0x10000',
    },
  }, { scope: SCOPE });

  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.format, 'elf');
  assert.equal(plan.chip, 'esp32s3');
  assert.equal(plan.offset, '0x10000');
  assert.deepEqual(plan.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(plan.flashParams, { flashMode: 'dio', flashSize: '8MB', flashFreq: '80m' });
  assert.equal(plan.sourceElfSha256, sha256(elf));
  assert.equal(plan.sourceElfSize, elf.length);
  assert.equal(plan.imageSha256, sha256(image));
  assert.equal(plan.imageSize, image.length);
  assert.equal(plan.mapping.configName, 'explicit-layout');
  assert.equal(plan.mapping.partitionTableName, 'partitions.csv');
  assert.equal(plan.mapping.partitionTableSha256, sha256(Buffer.from(REAL_ESP32S3_PARTITIONS_CSV)));
  assert.equal(plan.writes.length, 1);
  assert.equal(plan.writes[0].offset, '0x10000');
  assert.equal(plan.executed, false);
  assert.equal(plan.outcome, 'not-executed');
  // 不泄露任何宿主路径
  assert.equal(JSON.stringify(plan).includes('C:/proj/rust-hal'), false);
  assert.equal(JSON.stringify(plan).includes('C:\\proj\\rust-hal'), false);

  // 本地对照 espflash 4.7.0 save-image（若本机存在 espflash 则真跑离线 save-image 核对尺寸/魔数/分区预算）
  const probeEspflash = spawnSync('espflash', ['--version'], { encoding: 'utf8' });
  if (probeEspflash.status === 0) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'item265-espflash-'));
    try {
      const tmpElf = path.join(tmpDir, 'mini.elf');
      const tmpPart = path.join(tmpDir, 'partitions.csv');
      const tmpOut = path.join(tmpDir, 'espflash.bin');
      writeFileSync(tmpElf, elf);
      writeFileSync(tmpPart, REAL_ESP32S3_PARTITIONS_CSV);
      const saved = spawnSync('espflash', [
        'save-image', '--chip', 'esp32s3', '--flash-size', '8mb', '--flash-mode', 'dio',
        '--flash-freq', '80mhz', '--partition-table', tmpPart, '--ignore-app-descriptor', '-S',
        tmpElf, tmpOut,
      ], { encoding: 'utf8' });
      assert.equal(saved.status, 0, `espflash save-image failed: ${saved.stderr}`);
      const liveBin = readFileSync(tmpOut);
      assert.equal(liveBin[0], 0xe9);
      assert.equal(liveBin.length, plan.imageSize);
      assert.ok(liveBin.length <= plan.partition.size);
      assert.match(saved.stdout, /4,063,232 bytes/); // 0x3e0000
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 执行烧录：验证物理容量核验、写入偏移与历史记录完整性
  const flashed = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: {
      partitionTablePath: partPath,
      flashSize: '8MB',
    },
  }, { scope: SCOPE });

  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.executed, true);
  assert.equal(flashed.outcome, 'succeeded');
  assert.equal(flashed.verification, 'passed');
  assert.equal(flashed.offset, '0x10000');
  assert.equal(flashed.fingerprint.sourceElfSha256, sha256(elf));
  assert.equal(flashed.fingerprint.sourceElfSize, elf.length);
  assert.deepEqual(flashed.fingerprint.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  const writeCall = calls.find((entry) => entry.sub === 'write_flash');
  assert.ok(writeCall !== undefined);
  assert.equal(writeCall.args.includes('0x10000'), true);
  const listed = await records.list({ projectKey: SCOPE.projectKey });
  assert.equal(listed.records.length, 1);
  assert.equal(listed.records[0].firmware.sourceElfSha256, sha256(elf));
  assert.deepEqual(listed.records[0].firmware.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
});

test('item265: 显式 layout 支持二进制分区表及多 app 分区表按 appPartition 精确选择', async () => {
  const elf = buildMinimalEspElf();
  const elfPath = 'C:/proj/rust-hal/app.elf';
  const binTablePath = 'C:/proj/rust-hal/partition-table.bin';
  const multiCsvPath = 'C:/proj/rust-hal/partitions-ota.csv';
  const fs = createFakeFs({
    [elfPath]: elf,
    [binTablePath]: Buffer.from(REAL_RS_TABLE_HEX, 'hex'),
    [multiCsvPath]: MULTI_APP_PARTITIONS_CSV,
  });
  const calls = [];
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });

  const fromBinTable = await tool.execute({
    action: 'plan',
    dryRun: true,
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    layout: { partitionTablePath: binTablePath, flashSize: '8MB', chip: 'esp32s3' },
  }, { scope: SCOPE });
  assert.equal(fromBinTable.ok, true, JSON.stringify(fromBinTable));
  assert.deepEqual(fromBinTable.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });

  const selectedOta1 = await tool.execute({
    action: 'plan',
    dryRun: true,
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    layout: {
      partitionTablePath: multiCsvPath,
      flashSize: '8MB',
      chip: 'esp32s3',
      appPartition: 'ota_1',
      appOffset: '0x1f0000',
    },
  }, { scope: SCOPE });
  assert.equal(selectedOta1.ok, true, JSON.stringify(selectedOta1));
  assert.equal(selectedOta1.offset, '0x1f0000');
  assert.deepEqual(selectedOta1.partition, { label: 'ota_1', offset: '0x1f0000', size: 0x1e0000 });
});

test('item265: 显式 layout 缺失/歧义应用段、越界、布局不匹配与芯片/架构冲突全部在零进程阶段拒绝', async () => {
  const xtensaElf = buildMinimalEspElf({ machine: 94 });
  const riscvElf = buildMinimalEspElf({ machine: 243 });
  const elfPath = 'C:/proj/rust-hal/app.elf';
  const riscvPath = 'C:/proj/rust-hal/riscv.elf';
  const fs = createFakeFs({
    [elfPath]: xtensaElf,
    [riscvPath]: riscvElf,
    'C:/proj/rust-hal/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/rust-hal/multi.csv': MULTI_APP_PARTITIONS_CSV,
    'C:/proj/rust-hal/no-app.csv': NO_APP_PARTITIONS_CSV,
    'C:/proj/rust-hal/overlap.csv': 'nvs,data,nvs,0x9000,0x10000,\nfactory,app,factory,0x10000,0x100000,\n',
  });
  const calls = [];
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });

  const cases = [
    {
      name: 'no-app-partition',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/no-app.csv', flashSize: '8MB' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'ambiguous-multi-app',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/multi.csv', flashSize: '8MB' } },
      code: 'flash/partition-ambiguous',
    },
    {
      name: 'unknown-appPartition-label',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/multi.csv', flashSize: '8MB', appPartition: 'ota_9' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'appPartition-points-to-data',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', appPartition: 'nvs' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'appOffset-mismatch',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', appOffset: '0x20000' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'partition-exceeds-flashSize',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '2MB' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'partition-table-reserved-overlap',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', partitionTableOffset: '0x10000' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'overlapping-partitions',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/overlap.csv', flashSize: '8MB' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'missing-partition-file',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/nope.csv', flashSize: '8MB' } },
      code: 'flash/partition-invalid',
    },
    {
      name: 'missing-chip',
      args: { firmwarePath: elfPath, layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB' } },
      code: 'flash/config-invalid',
    },
    {
      name: 'layout-chip-vs-expectedChip-mismatch',
      args: { firmwarePath: elfPath, expectedChip: 'esp32c3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', chip: 'esp32s3' } },
      code: 'flash/chip-mismatch',
    },
    {
      name: 'elf-machine-vs-layout-chip-mismatch',
      args: { firmwarePath: riscvPath, layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', chip: 'esp32s3' } },
      code: 'flash/chip-mismatch',
    },
    {
      name: 'elf-with-top-level-offset-still-rejected',
      args: { firmwarePath: elfPath, offset: '0x10000', expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB' } },
      code: 'flash/invalid-plan',
    },
    {
      name: 'flashSize-detect-rejected',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: 'detect' } },
      code: 'flash/invalid-plan',
    },
    {
      name: 'unknown-layout-field-rejected',
      args: { firmwarePath: elfPath, expectedChip: 'esp32s3', layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB', bogus: true } },
      code: 'flash/invalid-plan',
    },
    {
      name: 'elf-with-sourceElf-rejected',
      args: {
        firmwarePath: elfPath,
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: 'C:/proj/rust-hal/partitions.csv', flashSize: '8MB' },
        sourceElf: { path: elfPath, generator: { tool: 'espflash' } },
      },
      code: 'flash/invalid-plan',
    },
  ];

  for (const item of cases) {
    const res = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'elf',
      ...item.args,
    }, { scope: SCOPE });
    assert.equal(res.ok, false, `${item.name}: expected failure, got ${JSON.stringify(res)}`);
    assert.equal(res.error.code, item.code, `${item.name}: got ${res.error.code} (${res.error.message})`);
    assert.equal(res.executed, false, item.name);
    assert.equal(res.processesStarted, 0, item.name);
    assert.equal(res.outcome, 'not-executed', item.name);
  }
  assert.equal(calls.length, 0, 'level-1 failures must start zero processes');
});

test('item265: BIN 绑定源 ELF（含 layout 与生成工具证据）在 plan/flash/history 保留完整溯源且不泄宿主路径', async () => {
  const elf = buildMinimalEspElf();
  const bin = buildEsp32S3AppImageFixture();
  const elfPath = 'C:/proj/rust-hal/target/xtensa-esp32s3-none-elf/release/app';
  const binPath = 'C:/proj/rust-hal/out/app.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const fs = createFakeFs({
    [elfPath]: elf,
    [binPath]: bin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
  });
  const calls = [];
  const records = createFlashRecordStore();
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });

  const generator = {
    tool: 'espflash',
    version: '4.7.0',
    command: 'save-image',
    args: ['--chip', 'esp32s3', '--flash-size', '8mb', '--flash-mode', 'dio', '--flash-freq', '80mhz'],
  };
  const baseRequest = {
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: {
      partitionTablePath: partPath,
      flashSize: '8MB',
      flashMode: 'dio',
      flashFreq: '80mhz',
    },
    sourceElf: {
      path: elfPath,
      sha256: sha256(elf),
      size: elf.length,
      generator,
    },
  };

  const plan = await tool.execute({ action: 'plan', ...baseRequest }, { scope: SCOPE });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.fingerprint.format, 'bin');
  // 无可信生成链证据时仅记录用户声明来源，不填充已证 sourceElfSha256
  assert.equal(plan.fingerprint.sourceElfSha256, null);
  assert.equal(plan.fingerprint.sourceElfSize, null);
  assert.deepEqual(plan.fingerprint.sourceElfProvenance, {
    relation: 'declared',
    verified: false,
    evidence: 'user-declared',
    sourceElfName: 'app',
  });
  assert.deepEqual(plan.fingerprint.declaredSourceElf, {
    name: 'app',
    sha256: sha256(elf),
    size: elf.length,
    relation: 'declared',
    verified: false,
    evidence: 'user-declared',
  });
  assert.equal(plan.fingerprint.imageSha256, sha256(bin));
  assert.equal(plan.fingerprint.imageSize, bin.length);
  assert.deepEqual(plan.fingerprint.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(plan.fingerprint.flashParams, { flashMode: 'dio', flashSize: '8MB', flashFreq: '80m' });
  assert.deepEqual(plan.fingerprint.generator, generator);
  assert.equal(plan.fingerprint.mapping.configName, 'explicit-layout');
  assert.equal(plan.fingerprint.mapping.partitionTableName, 'partitions.csv');
  assert.equal(plan.sourceElfSha256, undefined);
  assert.equal(plan.sourceElfSize, undefined);
  assert.deepEqual(plan.declaredSourceElf, plan.fingerprint.declaredSourceElf);
  assert.deepEqual(plan.sourceElfProvenance, plan.fingerprint.sourceElfProvenance);
  assert.deepEqual(plan.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(plan.generator, generator);
  assert.equal(plan.provenance.relation, 'declared');
  assert.equal(plan.provenance.verified, false);
  assert.equal(plan.provenance.evidence, 'user-declared');
  assert.equal(plan.provenance.sourceElfName, 'app');
  assert.equal(plan.provenance.sourceElfSha256, sha256(elf));
  assert.equal(plan.provenance.sourceElfSize, elf.length);
  assert.deepEqual(plan.provenance.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(plan.provenance.generator, generator);
  // fingerprint 与 provenance 不得包含源 ELF 或分区表宿主路径
  assert.equal(JSON.stringify(plan.fingerprint).includes('C:/proj'), false);
  assert.equal(JSON.stringify(plan.provenance).includes('C:/proj'), false);

  const flashed = await tool.execute({ action: 'flash', ...baseRequest }, { scope: SCOPE });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.executed, true);
  assert.equal(flashed.outcome, 'succeeded');
  assert.equal(flashed.fingerprint.sourceElfSha256, null);
  assert.equal(flashed.fingerprint.sourceElfSize, null);
  assert.deepEqual(flashed.fingerprint.sourceElfProvenance, plan.fingerprint.sourceElfProvenance);
  assert.deepEqual(flashed.fingerprint.declaredSourceElf, plan.fingerprint.declaredSourceElf);
  assert.deepEqual(flashed.fingerprint.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(flashed.fingerprint.generator, generator);
  assert.equal(flashed.sourceElfSha256, undefined);
  assert.equal(flashed.sourceElfSize, undefined);
  assert.deepEqual(flashed.declaredSourceElf, plan.declaredSourceElf);
  assert.deepEqual(flashed.sourceElfProvenance, plan.sourceElfProvenance);
  assert.deepEqual(flashed.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(flashed.generator, generator);
  assert.deepEqual(flashed.provenance, plan.provenance);

  const history = await tool.execute({ action: 'history', devSessionId: 's1' }, { scope: SCOPE });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].firmware.sourceElfSha256, null);
  assert.equal(history.records[0].firmware.sourceElfSize, null);
  assert.deepEqual(history.records[0].firmware.sourceElfProvenance, plan.fingerprint.sourceElfProvenance);
  assert.deepEqual(history.records[0].firmware.declaredSourceElf, plan.fingerprint.declaredSourceElf);
  assert.deepEqual(history.records[0].firmware.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(history.records[0].firmware.generator, generator);
  assert.equal(JSON.stringify(history.records[0]).includes('C:/proj'), false);
});

test('item265: BIN 绑定源 ELF 的越界、偏移冲突、哈希/大小/架构不匹配、非 0xE9 镜像与物理容量冲突均拒绝', async () => {
  const xtensaElf = buildMinimalEspElf({ machine: 94 });
  const riscvElf = buildMinimalEspElf({ machine: 243 });
  const bin = buildEsp32S3AppImageFixture();
  const nonImageBin = Buffer.from('not-an-esp-app-image-bytes');
  const elfPath = 'C:/proj/rust-hal/app.elf';
  const riscvPath = 'C:/proj/rust-hal/riscv.elf';
  const binPath = 'C:/proj/rust-hal/app.bin';
  const badBinPath = 'C:/proj/rust-hal/bad.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const tinyPartPath = 'C:/proj/rust-hal/tiny.csv';
  const fs = createFakeFs({
    [elfPath]: xtensaElf,
    [riscvPath]: riscvElf,
    [binPath]: bin,
    [badBinPath]: nonImageBin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    [tinyPartPath]: 'nvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,0x10000,0x40,\n',
  });
  const calls = [];
  const { tool } = createToolFor({
    fs,
    runner: createFakeRunner({
      fs,
      calls,
      flashIdOutput: 'Chip is ESP32-S3 (QFN56)\nMAC: cc:68:c7:8d:b4:0c\nDetected flash size: 4MB\n',
    }),
  });

  const validGenerator = { tool: 'espflash', version: '4.7.0', command: 'save-image' };
  const rejectCases = [
    {
      name: 'bin-offset-mismatch-layout',
      args: {
        firmwarePath: binPath,
        offset: '0x20000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: elfPath, generator: validGenerator },
      },
      code: 'flash/partition-invalid',
    },
    {
      name: 'bin-exceeds-app-partition-size',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: tinyPartPath, flashSize: '8MB' },
        sourceElf: { path: elfPath, generator: validGenerator },
      },
      code: 'flash/image-too-large',
    },
    {
      name: 'sourceElf-sha-mismatch',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: elfPath, sha256: '0'.repeat(64), generator: validGenerator },
      },
      code: 'flash/firmware-mismatch',
    },
    {
      name: 'sourceElf-size-mismatch',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: elfPath, size: xtensaElf.length + 1, generator: validGenerator },
      },
      code: 'flash/firmware-mismatch',
    },
    {
      name: 'sourceElf-missing-file',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: 'C:/proj/rust-hal/missing.elf', generator: validGenerator },
      },
      code: 'flash/firmware-missing',
    },
    {
      name: 'sourceElf-not-valid-elf',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: badBinPath, generator: validGenerator },
      },
      code: 'flash/format-invalid',
    },
    {
      name: 'sourceElf-arch-mismatch-chip',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: riscvPath, generator: validGenerator },
      },
      code: 'flash/chip-mismatch',
    },
    {
      name: 'bin-bad-magic-with-sourceElf',
      args: {
        firmwarePath: badBinPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: { path: elfPath, generator: validGenerator },
      },
      code: 'flash/image-invalid',
    },
    {
      name: 'sourceElf-missing-partition-and-layout',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        sourceElf: { path: elfPath, generator: validGenerator },
      },
      code: 'flash/invalid-plan',
    },
    {
      name: 'sourceElf-partition-conflicts-with-layout',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: {
          path: elfPath,
          partition: { label: 'ota_0', offset: '0x10000', size: 0x3e0000 },
          generator: validGenerator,
        },
      },
      code: 'flash/partition-invalid',
    },
    {
      name: 'sourceElf-generator-host-path-rejected',
      args: {
        firmwarePath: binPath,
        offset: '0x10000',
        expectedChip: 'esp32s3',
        layout: { partitionTablePath: partPath, flashSize: '8MB' },
        sourceElf: {
          path: elfPath,
          generator: { tool: 'espflash', args: ['C:\\secret\\app.elf'] },
        },
      },
      code: 'flash/invalid-plan',
    },
  ];

  for (const item of rejectCases) {
    const res = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'bin',
      ...item.args,
    }, { scope: SCOPE });
    assert.equal(res.ok, false, `${item.name}: expected failure, got ${JSON.stringify(res)}`);
    assert.equal(res.error.code, item.code, `${item.name}: got ${res.error.code} (${res.error.message})`);
    assert.equal(res.executed, false, item.name);
    assert.equal(res.processesStarted, 0, item.name);
  }
  assert.equal(calls.length, 0);

  // BIN + layout(8MB) 烧录到实测 4MB 芯片时，必须在写前拒绝 flash/capacity-conflict
  const capacityConflict = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: elfPath, generator: validGenerator },
  }, { scope: SCOPE });
  assert.equal(capacityConflict.ok, false);
  assert.equal(capacityConflict.error.code, 'flash/capacity-conflict');
  assert.equal(capacityConflict.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
});

test('item265: 与 #61/#62 契约兼容（launch 拒绝自带 sourceElf、flash-capability 保留 generator 与 executionPhase/cleanup）', async () => {
  assert.equal(FLASH_BACKEND_REQUEST_FIELDS.includes('layout'), true);
  assert.equal(FLASH_BACKEND_REQUEST_FIELDS.includes('sourceElf'), true);

  const normalizedReq = normalizeFlashBackendRequest({
    action: 'plan',
    firmwarePath: 'C:/proj/app.elf',
    format: 'elf',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: 'C:/proj/partitions.csv', flashSize: '8mb', flashFreq: '80mhz' },
  });
  assert.equal(normalizedReq.ok, true, JSON.stringify(normalizedReq));
  assert.equal(normalizedReq.value.layout.flashSize, '8MB');
  assert.equal(normalizedReq.value.layout.flashFreq, '80m');
  assert.deepEqual(normalizeFlashBackendRequest(normalizedReq.value).value, normalizedReq.value);

  // debug_session launch 仍拒绝调用方自带 sourceElf，不放松受控 ELF 绑定围栏
  const launchWithSourceElf = normalizeDebugLaunchAttachRequest({
    mode: 'launch',
    requestId: 'req-1',
    deviceRef: 'esp32s3:CC:68:C7:8D:B4:0C',
    probeRef: 'usb-jtag:CC:68:C7:8D:B4:0C',
    profileRef: 'esp32s3',
    elfRef: 'elf-1',
    flash: {
      backend: 'openocd-jtag',
      firmwarePath: 'C:/proj/app.bin',
      offset: '0x10000',
      sourceElf: {
        path: 'C:/proj/app.elf',
        partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
        generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
      },
    },
  });
  assert.equal(launchWithSourceElf.ok, false);
  assert.match(launchWithSourceElf.message, /sourceElf/);

  // flash-capability sanitizeFingerprint 保留 generator 且不破坏 executionPhase/open-only/cleanup
  const elfSha = 'a'.repeat(64);
  const imgSha = 'b'.repeat(64);
  const records = createFlashRecordStore();
  const fp = {
    format: 'bin',
    sourceElfSha256: elfSha,
    sourceElfSize: 504,
    imageSha256: imgSha,
    imageSize: 144,
    offset: '0x10000',
    partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
    chip: 'esp32s3',
    flashParams: { flashMode: 'dio', flashSize: '8MB', flashFreq: '80m' },
    mapping: {
      configName: 'explicit-layout',
      configSha256: 'c'.repeat(64),
      partitionTableName: 'partitions.csv',
      partitionTableSha256: 'd'.repeat(64),
    },
    generator: { tool: 'espflash', version: '4.7.0', command: 'save-image', args: ['--chip', 'esp32s3'] },
    chipObserved: 'esp32s3',
  };
  const cap = createFlashCapability({
    records,
    backends: [{
      id: 'esptool',
      transport: 'serial',
      capabilities: FLASH_BACKEND_CAPABILITIES.esptool,
      execute: async () => ({
        ok: true,
        action: 'flash',
        executed: true,
        submitted: true,
        executionPhase: 'committed',
        exitCode: 0,
        verification: 'passed',
        device: 'online',
        outcome: 'succeeded',
        processesStarted: 1,
        sessionId: 's1',
        deviceId: 'dev-1',
        offset: '0x10000',
        fingerprint: fp,
        cleanup: { ok: true, adapterClosed: true, targetStateUnknown: false },
      }),
    }],
  });
  const res = await cap.execute(
    { action: 'flash', backend: 'esptool', firmwarePath: 'C:/proj/app.bin', offset: '0x10000', devSessionId: 's1' },
    { scope: SCOPE, [FLASH_LIVE_AUTH]: async (_req, opts) => ({ ok: true, value: opts?.finalSubmit?.() }) },
  );
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.executionPhase, 'committed');
  assert.deepEqual(res.fingerprint, fp);
  const saved = await records.list({ projectKey: SCOPE.projectKey });
  assert.equal(saved.records.length, 1);
  assert.deepEqual(saved.records[0].firmware.generator, fp.generator);
});

test('item265: BIN 仅凭 sourceElf.partition（无 layout）与 ELF 显式 layout 产物越界/容量冲突均严格校验', async () => {
  const elf = buildMinimalEspElf();
  const bin = buildEsp32S3AppImageFixture();
  const oversizedImage = Buffer.concat([bin, Buffer.alloc(0x100, 0x55)]);
  const elfPath = 'C:/proj/rust-hal/app.elf';
  const binPath = 'C:/proj/rust-hal/app.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const tinyPartPath = 'C:/proj/rust-hal/tiny.csv';
  const fs = createFakeFs({
    [elfPath]: elf,
    [binPath]: bin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    [tinyPartPath]: 'nvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,0x10000,0x40,\n',
  });
  const calls = [];
  const { tool } = createToolFor({
    fs,
    runner: createFakeRunner({
      fs,
      calls,
      convertedImage: oversizedImage,
      flashIdOutput: 'Chip is ESP32-S3 (QFN56)\nMAC: cc:68:c7:8d:b4:0c\nDetected flash size: 4MB\n',
    }),
  });

  // 1) BIN + sourceElf.partition（无 layout、无可信生成链证据）仅记录用户声明来源
  const binWithPart = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    sourceElf: {
      path: elfPath,
      partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
      generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
    },
  }, { scope: SCOPE });
  assert.equal(binWithPart.ok, true, JSON.stringify(binWithPart));
  assert.equal(binWithPart.fingerprint.sourceElfSha256, null);
  assert.equal(binWithPart.fingerprint.sourceElfSize, null);
  assert.equal(binWithPart.fingerprint.sourceElfProvenance.relation, 'declared');
  assert.equal(binWithPart.fingerprint.sourceElfProvenance.verified, false);
  assert.equal(binWithPart.fingerprint.declaredSourceElf.sha256, sha256(elf));
  assert.equal(binWithPart.fingerprint.declaredSourceElf.size, elf.length);
  assert.deepEqual(binWithPart.fingerprint.partition, { label: 'factory', offset: '0x10000', size: 0x3e0000 });
  assert.deepEqual(binWithPart.fingerprint.generator, { tool: 'espflash', version: '4.7.0', command: 'save-image' });

  // 2) ELF 显式 layout 转换产物超出应用分区大小 → flash/image-too-large 且保留 conversion 证据
  const tooLarge = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: tinyPartPath, flashSize: '8MB' },
  }, { scope: SCOPE });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, 'flash/image-too-large');
  assert.equal(tooLarge.executed, false);
  assert.equal(tooLarge.conversion?.outputWritten, true);

  // 3) ELF 显式 layout(8MB) 烧录到实测 4MB 芯片 → 写前拒绝 flash/capacity-conflict
  const capConflict = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
  }, { scope: SCOPE });
  assert.equal(capConflict.ok, false);
  assert.equal(capConflict.error.code, 'flash/capacity-conflict');
  assert.equal(capConflict.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);

  // 4) MCP 面 schema 接收 layout/sourceElf 并透传至 serial.flash RPC
  const flashToolSchema = TOOLS.find((entry) => entry.name === 'serial_flash');
  assert.ok(flashToolSchema !== undefined);
  assert.equal(toolArgumentProblem(flashToolSchema, {
    project: 'proj-item265',
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
  }), null);
  const rpc = rpcRequest('serial_flash', {
    project: 'proj-item265',
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    sourceElf: { path: elfPath, generator: { tool: 'espflash' } },
  });
  assert.equal(rpc.action, 'serial.flash');
  assert.equal(rpc.params.sourceElf.generator.tool, 'espflash');
});

test('item265 review P1: 未知 ELF 架构（如 e_machine=62）在 sourceElf、显式 layout 与 ELF 直烧路径统一拒绝', async () => {
  const x86Elf = buildMinimalEspElf({ machine: 62 });
  const bin = buildEsp32S3AppImageFixture();
  const x86Path = 'C:/proj/rust-hal/x86_64.elf';
  const binPath = 'C:/proj/rust-hal/app.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const flasherArgs = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'x86_64.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  const fs = createFakeFs({
    [x86Path]: x86Elf,
    [binPath]: bin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/idf-x86/x86_64.elf': x86Elf,
    'C:/proj/idf-x86/flasher_args.json': flasherArgs,
    'C:/proj/idf-x86/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
  });
  const calls = [];
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });
  const generator = { tool: 'espflash', version: '4.7.0', command: 'save-image' };

  // 1) BIN + sourceElf + layout（esp32s3 要求 Xtensa，拒绝 e_machine=62）
  const binWithLayout = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: x86Path, generator },
  }, { scope: SCOPE });
  assert.equal(binWithLayout.ok, false);
  assert.equal(binWithLayout.error.code, 'flash/chip-mismatch');
  assert.equal(binWithLayout.executed, false);
  assert.equal(binWithLayout.processesStarted, 0);

  // 2) BIN + sourceElf.partition（即使未传 expectedChip，也拒绝未知 e_machine=62）
  const binNoChip = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    sourceElf: {
      path: x86Path,
      partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
      generator,
    },
  }, { scope: SCOPE });
  assert.equal(binNoChip.ok, false);
  assert.equal(binNoChip.error.code, 'flash/chip-mismatch');
  assert.equal(binNoChip.executed, false);
  assert.equal(binNoChip.processesStarted, 0);

  // 3) ELF + 显式 layout（esp32s3 拒绝 e_machine=62）
  const elfExplicitLayout = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: x86Path,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
  }, { scope: SCOPE });
  assert.equal(elfExplicitLayout.ok, false);
  assert.equal(elfExplicitLayout.error.code, 'flash/chip-mismatch');
  assert.equal(elfExplicitLayout.executed, false);
  assert.equal(elfExplicitLayout.processesStarted, 0);

  // 4) ELF 直烧（flasher_args.json 配置发现路径）同样零进程拒绝 e_machine=62
  const elfDirect = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: 'C:/proj/idf-x86/x86_64.elf',
    expectedChip: 'esp32s3',
  }, { scope: SCOPE });
  assert.equal(elfDirect.ok, false);
  assert.equal(elfDirect.error.code, 'flash/chip-mismatch');
  assert.equal(elfDirect.executed, false);
  assert.equal(elfDirect.processesStarted, 0);
  assert.equal(calls.length, 0);
});

test('item265 review P2: 显式 layout flashSize 按芯片物理上限校验（esp32s3 16MB 通过，32MB/64MB 与 esp32c3 8MB 拒绝）', async () => {
  const xtensaElf = buildMinimalEspElf({ machine: 94 });
  const riscvElf = buildMinimalEspElf({ machine: 243 });
  const bin = buildEsp32S3AppImageFixture();
  const elfPath = 'C:/proj/rust-hal/app.elf';
  const riscvPath = 'C:/proj/rust-hal/c3.elf';
  const binPath = 'C:/proj/rust-hal/app.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const c3PartPath = 'C:/proj/rust-hal/partitions-c3.csv';
  const fs = createFakeFs({
    [elfPath]: xtensaElf,
    [riscvPath]: riscvElf,
    [binPath]: bin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    [c3PartPath]: 'nvs,data,nvs,0x9000,0x6000,\nfactory,app,factory,0x10000,0x100000,\n',
  });
  const calls = [];
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });

  // 正例：esp32s3 + 16MB（恰好等于 16 MiB 上限）通过
  const ok16mb = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '16MB' },
  }, { scope: SCOPE });
  assert.equal(ok16mb.ok, true, JSON.stringify(ok16mb));
  assert.equal(ok16mb.flashParams.flashSize, '16MB');
  assert.equal(ok16mb.chip, 'esp32s3');

  // 正例：BIN + 显式 layout esp32s3 + 16MB 通过
  const okBin16mb = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '16MB' },
    sourceElf: { path: elfPath, generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' } },
  }, { scope: SCOPE });
  assert.equal(okBin16mb.ok, true, JSON.stringify(okBin16mb));
  assert.equal(okBin16mb.flashParams.flashSize, '16MB');

  const beforeRejectCalls = calls.length;

  // 负例：esp32s3 + 64MB 超出 16 MiB 上限拒绝
  const over64mb = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: elfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '64MB' },
  }, { scope: SCOPE });
  assert.equal(over64mb.ok, false);
  assert.equal(over64mb.error.code, 'flash/invalid-plan');
  assert.equal(over64mb.executed, false);
  assert.equal(over64mb.processesStarted, 0);

  // 负例：BIN + 显式 layout esp32s3 + 32MB 超出 16 MiB 上限拒绝
  const overBin32mb = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '32MB' },
    sourceElf: { path: elfPath, generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' } },
  }, { scope: SCOPE });
  assert.equal(overBin32mb.ok, false);
  assert.equal(overBin32mb.error.code, 'flash/invalid-plan');
  assert.equal(overBin32mb.executed, false);
  assert.equal(overBin32mb.processesStarted, 0);

  // 负例：esp32c3 + 8MB 超出 4 MiB 上限拒绝
  const overC3 = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: riscvPath,
    expectedChip: 'esp32c3',
    layout: { partitionTablePath: c3PartPath, flashSize: '8MB' },
  }, { scope: SCOPE });
  assert.equal(overC3.ok, false);
  assert.equal(overC3.error.code, 'flash/invalid-plan');
  assert.equal(overC3.executed, false);
  assert.equal(overC3.processesStarted, 0);
  assert.equal(calls.length, beforeRejectCalls, '超限负例不得启动任何转换进程');
});

test('item271 ADV-001: 异源 BIN/ELF 仅凭用户声明 sourceElf 不得标为已证生成一致，历史记录区分用户声明与已验证生成链', async () => {
  const appElf = buildMinimalEspElf({ machine: 94, entry: 0x40378000 });
  const unrelatedBin = buildEsp32S3AppImageFixture();
  unrelatedBin[32] = 0xde;
  unrelatedBin[33] = 0xad;
  const elfPath = 'C:/proj/rust-hal/target/xtensa-esp32s3-none-elf/release/app';
  const binPath = 'C:/proj/other-build/foreign-app.bin';
  const partPath = 'C:/proj/rust-hal/partitions.csv';
  const fs = createFakeFs({
    [elfPath]: appElf,
    [binPath]: unrelatedBin,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
  });
  const calls = [];
  const records = createFlashRecordStore();
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });
  const generator = { tool: 'espflash', version: '4.7.0', command: 'save-image' };

  const request = {
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: binPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: elfPath, sha256: sha256(appElf), size: appElf.length, generator },
  };

  const plan = await tool.execute({ action: 'plan', ...request }, { scope: SCOPE });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.provenance.relation, 'declared');
  assert.equal(plan.provenance.verified, false);
  assert.equal(plan.provenance.evidence, 'user-declared');
  assert.equal(plan.fingerprint.sourceElfSha256, null);
  assert.equal(plan.fingerprint.sourceElfSize, null);
  assert.equal(plan.fingerprint.sourceElfProvenance.relation, 'declared');
  assert.equal(plan.fingerprint.sourceElfProvenance.verified, false);
  assert.equal(plan.fingerprint.declaredSourceElf.sha256, sha256(appElf));
  assert.equal(plan.fingerprint.declaredSourceElf.verified, false);

  const flashed = await tool.execute({ action: 'flash', ...request }, { scope: SCOPE });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.fingerprint.sourceElfSha256, null);
  assert.equal(flashed.fingerprint.declaredSourceElf.sha256, sha256(appElf));

  const history = await tool.execute({ action: 'history', devSessionId: 's1' }, { scope: SCOPE });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 1);
  assert.equal(history.records[0].firmware.sourceElfSha256, null);
  assert.equal(history.records[0].firmware.sourceElfProvenance.relation, 'declared');
  assert.equal(history.records[0].firmware.sourceElfProvenance.verified, false);
  assert.equal(history.records[0].firmware.declaredSourceElf.sha256, sha256(appElf));

  // 调试符号一致性判断：仅用户声明的异源 BIN/ELF 绝不能判 match
  const compareHistory = compareDebugElfWithFirmware({
    elf: { sha256: sha256(appElf) },
    firmware: history.records[0].firmware,
  });
  assert.equal(compareHistory.status, 'unknown');
  const comparePlanned = compareDebugElfWithFirmware({
    elf: { sha256: sha256(appElf) },
    firmware: { imageSha256: sha256(unrelatedBin) },
    plannedFirmware: plan,
  });
  assert.equal(comparePlanned.status, 'unknown');
  assert.equal(comparePlanned.reason, 'elf-firmware-binding-unproven');
  const compareRawProvenance = compareDebugElfWithFirmware({
    elf: { sha256: sha256(appElf) },
    firmware: plan.provenance,
  });
  assert.equal(compareRawProvenance.status, 'unknown');
  const compareDeclaredObj = compareDebugElfWithFirmware({
    elf: { sha256: sha256(appElf) },
    firmware: plan.declaredSourceElf,
  });
  assert.equal(compareDeclaredObj.status, 'unknown');
});

test('item271 ADV-001: 优先复用可信构建清单与内嵌 esp_app_desc_t.app_elf_sha256 验证生成链，冲突异源零进程拒绝', async () => {
  const appElf = buildMinimalEspElf({ machine: 94, entry: 0x40378000 });
  const otherElf = buildMinimalEspElf({ machine: 94, entry: 0x40379000 });
  const appElfSha = sha256(appElf);
  const otherElfSha = sha256(otherElf);
  assert.notEqual(appElfSha, otherElfSha);

  // 1) BIN 内嵌 esp_app_desc_t.app_elf_sha256（对齐 esptool --elf-sha256-offset 0xb0 / espflash save-image）
  const binWithMatchingAppDesc = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: appElfSha });
  const binWithOtherAppDesc = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: otherElfSha });
  const binWithZeroAppDesc = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: null });

  // 2) 可信构建清单（复用 resolveTrustedImageBinding）
  const manifestBin = buildEsp32S3AppImageFixture();
  const flasherArgsText = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'app.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  const trustedManifest = JSON.stringify({
    chip: 'esp32s3',
    flashMode: 'dio',
    flashSize: '8MB',
    flashFreq: '80m',
    output: 'app.bin',
    imageSha256: sha256(manifestBin),
    imageSize: manifestBin.length,
    sourceElfSha256: appElfSha,
    sourceElfSize: appElf.length,
  });

  const appElfPath = 'C:/proj/item271/app.elf';
  const otherElfPath = 'C:/proj/item271/other.elf';
  const partPath = 'C:/proj/item271/partitions.csv';
  const appDescMatchPath = 'C:/proj/item271/match-appdesc.bin';
  const appDescMismatchPath = 'C:/proj/item271/other-appdesc.bin';
  const appDescZeroPath = 'C:/proj/item271/zero-appdesc.bin';
  const manifestBinPath = 'C:/proj/item271-manifest/app.bin';
  const staleManifestBinPath = 'C:/proj/item271-stale/app.bin';
  const staleBin = Buffer.concat([manifestBin.subarray(0, 140), Buffer.from([0xaa, 0xbb, 0xcc, 0xdd])]);

  const fs = createFakeFs({
    [appElfPath]: appElf,
    [otherElfPath]: otherElf,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    [appDescMatchPath]: binWithMatchingAppDesc,
    [appDescMismatchPath]: binWithOtherAppDesc,
    [appDescZeroPath]: binWithZeroAppDesc,
    [manifestBinPath]: manifestBin,
    'C:/proj/item271-manifest/flasher_args.json': flasherArgsText,
    'C:/proj/item271-manifest/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/item271-manifest/flash-manifest.json': trustedManifest,
    [staleManifestBinPath]: staleBin,
    'C:/proj/item271-stale/flasher_args.json': flasherArgsText,
    'C:/proj/item271-stale/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/item271-stale/flash-manifest.json': trustedManifest,
  });
  const calls = [];
  const records = createFlashRecordStore();
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });
  const generator = { tool: 'espflash', version: '4.7.0', command: 'save-image' };

  // A) 内嵌 app_elf_sha256 与声明源 ELF 一致 → 已验证生成关系
  const verifiedByAppDesc = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: appDescMatchPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: appElfPath, generator },
  }, { scope: SCOPE });
  assert.equal(verifiedByAppDesc.ok, true, JSON.stringify(verifiedByAppDesc));
  assert.equal(verifiedByAppDesc.provenance.relation, 'verified');
  assert.equal(verifiedByAppDesc.provenance.verified, true);
  assert.equal(verifiedByAppDesc.provenance.evidence, 'embedded-app-desc-elf-sha256');
  assert.equal(verifiedByAppDesc.fingerprint.sourceElfSha256, appElfSha);
  assert.equal(verifiedByAppDesc.fingerprint.sourceElfSize, appElf.length);
  assert.equal(verifiedByAppDesc.fingerprint.declaredSourceElf, undefined);
  assert.deepEqual(verifiedByAppDesc.fingerprint.sourceElfProvenance, {
    relation: 'verified',
    verified: true,
    evidence: 'embedded-app-desc-elf-sha256',
    sourceElfName: 'app.elf',
  });
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: appElfSha }, firmware: verifiedByAppDesc.fingerprint }).status,
    'match',
  );
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: otherElfSha }, firmware: verifiedByAppDesc.fingerprint }).status,
    'mismatch',
  );

  // B) 可信构建清单证实 BIN↔ELF 一致 → 优先复用 trusted-manifest 证据
  const verifiedByManifest = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: manifestBinPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: appElfPath, generator: { tool: 'esptool', command: 'elf2image' } },
  }, { scope: SCOPE });
  assert.equal(verifiedByManifest.ok, true, JSON.stringify(verifiedByManifest));
  assert.equal(verifiedByManifest.provenance.relation, 'verified');
  assert.equal(verifiedByManifest.provenance.verified, true);
  assert.equal(verifiedByManifest.provenance.evidence, 'trusted-manifest');
  assert.equal(verifiedByManifest.provenance.manifestName, 'flash-manifest.json');
  assert.equal(verifiedByManifest.fingerprint.sourceElfSha256, appElfSha);
  assert.equal(verifiedByManifest.fingerprint.declaredSourceElf, undefined);
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: appElfSha }, firmware: verifiedByManifest.fingerprint }).status,
    'match',
  );

  // C) 过期/不匹配清单或全零 app_elf_sha256 → 不得升格为已验证，保持 user-declared
  const staleRes = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: staleManifestBinPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: appElfPath, generator },
  }, { scope: SCOPE });
  assert.equal(staleRes.ok, true, JSON.stringify(staleRes));
  assert.equal(staleRes.provenance.relation, 'declared');
  assert.equal(staleRes.provenance.verified, false);
  assert.equal(staleRes.fingerprint.sourceElfSha256, null);
  assert.equal(staleRes.fingerprint.declaredSourceElf.sha256, appElfSha);
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: appElfSha }, firmware: staleRes.fingerprint }).status,
    'unknown',
  );

  const zeroDescRes = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: appDescZeroPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: appElfPath, generator },
  }, { scope: SCOPE });
  assert.equal(zeroDescRes.ok, true, JSON.stringify(zeroDescRes));
  assert.equal(zeroDescRes.provenance.relation, 'declared');
  assert.equal(zeroDescRes.provenance.verified, false);
  assert.equal(zeroDescRes.fingerprint.sourceElfSha256, null);

  // D) 异源冲突（内嵌 app_elf_sha256 或可信清单指向 otherElf / appElf 与声明矛盾）→ 零进程拒绝
  const beforeRejectCalls = calls.length;
  const embeddedConflict = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: appDescMismatchPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: appElfPath, generator },
  }, { scope: SCOPE });
  assert.equal(embeddedConflict.ok, false);
  assert.equal(embeddedConflict.error.code, 'flash/firmware-mismatch');
  assert.equal(embeddedConflict.executed, false);
  assert.equal(embeddedConflict.processesStarted, 0);

  const manifestConflict = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: manifestBinPath,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: otherElfPath, generator },
  }, { scope: SCOPE });
  assert.equal(manifestConflict.ok, false);
  assert.equal(manifestConflict.error.code, 'flash/firmware-mismatch');
  assert.equal(manifestConflict.executed, false);
  assert.equal(manifestConflict.processesStarted, 0);
  assert.equal(calls.length, beforeRejectCalls);

  // E) ELF 直烧与上述已验证 BIN 在历史记录里均标为 verified，且与用户声明记录明确可分
  const elfFlashed = await tool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'elf',
    firmwarePath: appElfPath,
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
  }, { scope: SCOPE });
  assert.equal(elfFlashed.ok, true, JSON.stringify(elfFlashed));
  assert.equal(elfFlashed.fingerprint.sourceElfSha256, appElfSha);
  assert.deepEqual(elfFlashed.fingerprint.sourceElfProvenance, {
    relation: 'verified',
    verified: true,
    evidence: 'elf2image',
  });

  const history = await tool.execute({ action: 'history', devSessionId: 's1' }, { scope: SCOPE });
  assert.equal(history.ok, true);
  assert.equal(history.records.length, 3);
  assert.deepEqual(
    history.records.map((entry) => entry.firmware.sourceElfProvenance),
    [
      { relation: 'verified', verified: true, evidence: 'elf2image' },
      { relation: 'verified', verified: true, evidence: 'trusted-manifest', manifestName: 'flash-manifest.json', sourceElfName: 'app.elf' },
      { relation: 'verified', verified: true, evidence: 'embedded-app-desc-elf-sha256', sourceElfName: 'app.elf' },
    ],
  );
  assert.equal(JSON.stringify(history.records).includes('C:/proj'), false);
});

test('item271 ADV-001: flash-capability 保留已验证与用户声明溯源字段，并拒绝 declared 伪装非空 sourceElfSha256', async () => {
  const elfSha = 'a'.repeat(64);
  const imgSha = 'b'.repeat(64);
  const records = createFlashRecordStore();
  const declaredFp = {
    format: 'bin',
    sourceElfSha256: null,
    sourceElfSize: null,
    sourceElfProvenance: {
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
      sourceElfName: 'app.elf',
    },
    declaredSourceElf: {
      name: 'app.elf',
      sha256: elfSha,
      size: 504,
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
    },
    imageSha256: imgSha,
    imageSize: 144,
    offset: '0x10000',
    partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
    chip: 'esp32s3',
    flashParams: { flashMode: 'dio', flashSize: '8MB', flashFreq: '80m' },
    mapping: null,
    generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
    chipObserved: 'esp32s3',
  };
  let returnedFp = declaredFp;
  const cap = createFlashCapability({
    records,
    backends: [{
      id: 'esptool',
      transport: 'serial',
      capabilities: FLASH_BACKEND_CAPABILITIES.esptool,
      execute: async () => ({
        ok: true,
        action: 'flash',
        executed: true,
        submitted: true,
        executionPhase: 'committed',
        exitCode: 0,
        verification: 'passed',
        device: 'online',
        outcome: 'succeeded',
        processesStarted: 1,
        sessionId: 's1',
        deviceId: 'dev-1',
        offset: '0x10000',
        fingerprint: returnedFp,
        cleanup: { ok: true, adapterClosed: true, targetStateUnknown: false },
      }),
    }],
  });

  const okDeclared = await cap.execute(
    { action: 'flash', backend: 'esptool', firmwarePath: 'C:/proj/app.bin', offset: '0x10000', devSessionId: 's1' },
    { scope: SCOPE, [FLASH_LIVE_AUTH]: async (_req, opts) => ({ ok: true, value: opts?.finalSubmit?.() }) },
  );
  assert.equal(okDeclared.ok, true, JSON.stringify(okDeclared));
  assert.deepEqual(okDeclared.fingerprint, declaredFp);
  const saved = await records.list({ projectKey: SCOPE.projectKey });
  assert.equal(saved.records.length, 1);
  assert.equal(saved.records[0].firmware.sourceElfSha256, null);
  assert.deepEqual(saved.records[0].firmware.declaredSourceElf, declaredFp.declaredSourceElf);
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: elfSha }, firmware: saved.records[0].firmware }).status,
    'unknown',
  );

  // 伪造：declared 关系却填了非空 sourceElfSha256 → sanitizeFingerprint 拒绝落盘到 history
  returnedFp = { ...declaredFp, sourceElfSha256: elfSha, sourceElfSize: 504 };
  const forged = await cap.execute(
    { action: 'flash', backend: 'esptool', firmwarePath: 'C:/proj/app.bin', offset: '0x10000', devSessionId: 's1' },
    { scope: SCOPE, [FLASH_LIVE_AUTH]: async (_req, opts) => ({ ok: true, value: opts?.finalSubmit?.() }) },
  );
  assert.equal(forged.flashId, undefined);
  const afterForged = await records.list({ projectKey: SCOPE.projectKey });
  assert.equal(afterForged.records.length, 1);
  // 即便绕过 sanitizeFingerprint 把伪造对象传入比较器，也不得判 match
  assert.equal(
    compareDebugElfWithFirmware({ elf: { sha256: elfSha }, firmware: returnedFp }).status,
    'unknown',
  );
});

test('item271 review P1: ELF 复用旧 BIN 前统一校验清单、内嵌摘要与实际 ELF，冲突时零进程零历史', async () => {
  const elfA = buildMinimalEspElf({ machine: 94, entry: 0x40378000 });
  const elfB = buildMinimalEspElf({ machine: 94, entry: 0x40379000 });
  const shaA = sha256(elfA);
  const shaB = sha256(elfB);
  const binB = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: shaB });
  assert.equal(binB.length, 400);

  const flasherArgs = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'app.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  const forgedManifestClaimingA = JSON.stringify({
    chip: 'esp32s3',
    flashMode: 'dio',
    flashSize: '8MB',
    flashFreq: '80m',
    output: 'app.bin',
    imageSha256: sha256(binB),
    imageSize: binB.length,
    sourceElfSha256: shaA,
    sourceElfSize: elfA.length,
  });

  // 1) ELF A 入口 + 清单把 B.bin 指向 A.elf + 已有 app.bin 内嵌 B 摘要 → 复用前直接拒绝，零进程、零历史
  {
    const fs = createFakeFs({
      'C:/proj/reuse-conflict/app.elf': elfA,
      'C:/proj/reuse-conflict/app.bin': binB,
      'C:/proj/reuse-conflict/flasher_args.json': flasherArgs,
      'C:/proj/reuse-conflict/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
      'C:/proj/reuse-conflict/flash-manifest.json': forgedManifestClaimingA,
    });
    const calls = [];
    const records = createFlashRecordStore();
    const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });
    const res = await tool.execute({
      action: 'flash',
      devSessionId: 's1',
      format: 'elf',
      firmwarePath: 'C:/proj/reuse-conflict/app.elf',
      expectedChip: 'esp32s3',
    }, { scope: SCOPE });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error.code, 'flash/firmware-mismatch');
    assert.equal(res.executed, false);
    assert.equal(res.processesStarted, 0);
    assert.equal(calls.length, 0, 'ELF 复用冲突不得启动 elf2image/chip_id/flash_id/write_flash');
    const history = await records.list({ projectKey: SCOPE.projectKey });
    assert.equal(history.records.length, 0, '冲突拒绝不得写入历史记录');
  }

  // 2) ELF A 入口 + 两份清单（一份指 A、一份指 B）均匹配已有 app.bin → 多清单冲突，零进程、零历史
  {
    const manifestB = JSON.stringify({
      chip: 'esp32s3',
      flashMode: 'dio',
      flashSize: '8MB',
      flashFreq: '80m',
      output: 'app.bin',
      imageSha256: sha256(binB),
      imageSize: binB.length,
      sourceElfSha256: shaB,
      sourceElfSize: elfB.length,
    });
    const binNoDesc = buildEsp32S3AppImageFixture();
    const manifestANoDesc = JSON.stringify({
      chip: 'esp32s3', flashMode: 'dio', flashSize: '8MB', flashFreq: '80m',
      output: 'app.bin', imageSha256: sha256(binNoDesc), imageSize: binNoDesc.length, sourceElfSha256: shaA,
    });
    const manifestBNoDesc = JSON.stringify({
      chip: 'esp32s3', flashMode: 'dio', flashSize: '8MB', flashFreq: '80m',
      output: 'app.bin', imageSha256: sha256(binNoDesc), imageSize: binNoDesc.length, sourceElfSha256: shaB,
    });
    const fs = createFakeFs({
      'C:/proj/reuse-ambig/app.elf': elfA,
      'C:/proj/reuse-ambig/app.bin': binNoDesc,
      'C:/proj/reuse-ambig/flasher_args.json': flasherArgs,
      'C:/proj/reuse-ambig/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
      'C:/proj/reuse-ambig/flash-manifest.json': manifestANoDesc,
      'C:/proj/reuse-ambig/firmware-manifest.json': manifestBNoDesc,
      'C:/proj/reuse-ambig/unused.json': manifestB,
    });
    const calls = [];
    const records = createFlashRecordStore();
    const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });
    const res = await tool.execute({
      action: 'flash',
      devSessionId: 's1',
      format: 'elf',
      firmwarePath: 'C:/proj/reuse-ambig/app.elf',
      expectedChip: 'esp32s3',
    }, { scope: SCOPE });
    assert.equal(res.ok, false, JSON.stringify(res));
    assert.equal(res.error.code, 'flash/firmware-mismatch');
    assert.equal(res.executed, false);
    assert.equal(res.processesStarted, 0);
    assert.equal(calls.length, 0);
    assert.equal((await records.list({ projectKey: SCOPE.projectKey })).records.length, 0);
  }
});

test('item271 review P1: 多清单冲突（A+B 与 B+C，无论有无内嵌描述符）在 runner 前拒绝，区分冲突与缺证', async () => {
  const elfA = buildMinimalEspElf({ machine: 94, entry: 0x40378000 });
  const elfB = buildMinimalEspElf({ machine: 94, entry: 0x40379000 });
  const elfC = buildMinimalEspElf({ machine: 94, entry: 0x4037a000 });
  const shaA = sha256(elfA);
  const shaB = sha256(elfB);
  const shaC = sha256(elfC);
  const binNoDesc = buildEsp32S3AppImageFixture();
  const binWithDescA = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: shaA });
  const flasherArgs = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'app.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  const mkManifest = (bin, elfSha) => JSON.stringify({
    chip: 'esp32s3',
    flashMode: 'dio',
    flashSize: '8MB',
    flashFreq: '80m',
    output: 'app.bin',
    imageSha256: sha256(bin),
    imageSize: bin.length,
    sourceElfSha256: elfSha,
  });
  const generator = { tool: 'esptool', command: 'elf2image' };

  const scenarios = [
    { name: 'A+B without app_desc', dir: 'C:/proj/mm-ab-nodesc', bin: binNoDesc, m1: shaA, m2: shaB },
    { name: 'A+B with embedded A', dir: 'C:/proj/mm-ab-desc', bin: binWithDescA, m1: shaA, m2: shaB },
    { name: 'B+C without app_desc', dir: 'C:/proj/mm-bc-nodesc', bin: binNoDesc, m1: shaB, m2: shaC },
    { name: 'B+C with embedded A', dir: 'C:/proj/mm-bc-desc', bin: binWithDescA, m1: shaB, m2: shaC },
  ];

  for (const item of scenarios) {
    const fs = createFakeFs({
      [`${item.dir}/app.elf`]: elfA,
      [`${item.dir}/app.bin`]: item.bin,
      [`${item.dir}/flasher_args.json`]: flasherArgs,
      [`${item.dir}/partitions.csv`]: REAL_ESP32S3_PARTITIONS_CSV,
      [`${item.dir}/flash-manifest.json`]: mkManifest(item.bin, item.m1),
      [`${item.dir}/firmware-manifest.json`]: mkManifest(item.bin, item.m2),
    });
    const calls = [];
    const records = createFlashRecordStore();
    const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });
    const res = await tool.execute({
      action: 'flash',
      devSessionId: 's1',
      format: 'bin',
      firmwarePath: `${item.dir}/app.bin`,
      offset: '0x10000',
      expectedChip: 'esp32s3',
      layout: { partitionTablePath: `${item.dir}/partitions.csv`, flashSize: '8MB' },
      sourceElf: { path: `${item.dir}/app.elf`, generator },
    }, { scope: SCOPE });
    assert.equal(res.ok, false, `${item.name}: expected rejection, got ${JSON.stringify(res)}`);
    assert.equal(res.error.code, 'flash/firmware-mismatch', item.name);
    assert.equal(res.error.details?.reason, 'binding-manifest-ambiguous', item.name);
    assert.equal(res.executed, false, item.name);
    assert.equal(res.processesStarted, 0, item.name);
    assert.equal(calls.length, 0, `${item.name}: 冲突必须在 runner 前拒绝`);
    assert.equal((await records.list({ projectKey: SCOPE.projectKey })).records.length, 0, item.name);
  }
});

test('item271 review P2: 采用内嵌证据前完整校验段数、边界、填充、XOR 校验和与尾部 SHA-256，损坏镜像绝不标 verified', async () => {
  const elfA = buildMinimalEspElf({ machine: 94, entry: 0x40378000 });
  const shaA = sha256(elfA);
  const valid400 = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: shaA, hashAppended: 1 });
  const valid368NoHash = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: shaA, hashAppended: 0 });
  assert.equal(valid400.length, 400);
  assert.equal(valid368NoHash.length, 368);

  // 正例：完整有效 400 B（含尾部 SHA-256）与 368 B（无尾部 SHA-256）均提取成功
  assert.equal(inspectEspAppImage(valid400).valid, true);
  assert.equal(extractEmbeddedAppElfSha256(valid400), shaA);
  assert.equal(inspectEspAppImage(valid368NoHash).valid, true);
  assert.equal(extractEmbeddedAppElfSha256(valid368NoHash), shaA);

  // 反例：截断至 288 B、偏移 306 翻转一位、尾部摘要翻转一位、校验和字节翻转一位、段数 255、非零填充、尾部多出未摘要字节
  const truncated288 = Buffer.from(valid400.subarray(0, 288));
  const flippedAt306 = Buffer.from(valid400);
  flippedAt306[306] ^= 0x01;
  const flippedTrailer = Buffer.from(valid400);
  flippedTrailer[399] ^= 0x01;
  const flippedChecksum = Buffer.from(valid400);
  flippedChecksum[367] ^= 0x01;
  const badSegCount255 = Buffer.from(valid400);
  badSegCount255[1] = 255;
  const badPadding = Buffer.from(valid400);
  badPadding[360] = 0xff;
  const extraTrailing = Buffer.concat([valid400, Buffer.from([0x00, 0x00, 0x00, 0x00])]);

  const corruptCases = [
    { name: 'truncated-288', buf: truncated288, reason: 'truncated-segment-header' },
    { name: 'flipped-offset-306', buf: flippedAt306, reason: 'checksum-mismatch' },
    { name: 'flipped-trailer-sha256', buf: flippedTrailer, reason: 'trailing-sha256-mismatch' },
    { name: 'flipped-checksum-byte', buf: flippedChecksum, reason: 'checksum-mismatch' },
    { name: 'segment-count-255', buf: badSegCount255, reason: 'invalid-segment-count' },
    { name: 'non-zero-padding', buf: badPadding, reason: 'invalid-padding' },
    { name: 'extra-trailing-bytes', buf: extraTrailing, reason: 'trailing-bytes-after-image' },
  ];

  const generator = { tool: 'espflash', version: '4.7.0', command: 'save-image' };
  const elfPath = 'C:/proj/corrupt/app.elf';
  const partPath = 'C:/proj/corrupt/partitions.csv';
  const files = {
    [elfPath]: elfA,
    [partPath]: REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/corrupt/valid-400.bin': valid400,
    'C:/proj/corrupt/valid-368.bin': valid368NoHash,
  };
  for (const item of corruptCases) {
    const inspected = inspectEspAppImage(item.buf);
    assert.equal(inspected.valid, false, `${item.name}: must fail inspectEspAppImage`);
    assert.equal(inspected.reason, item.reason, item.name);
    assert.equal(extractEmbeddedAppElfSha256(item.buf), null, `${item.name}: must never return embedded sha`);
    files[`C:/proj/corrupt/${item.name}.bin`] = item.buf;
  }

  const calls = [];
  const records = createFlashRecordStore();
  const fs = createFakeFs(files);
  const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }), records });

  // 正例：368 B 无尾部摘要的完整有效镜像同样验证通过
  const okNoHash = await tool.execute({
    action: 'plan',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: 'C:/proj/corrupt/valid-368.bin',
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: partPath, flashSize: '8MB' },
    sourceElf: { path: elfPath, generator },
  }, { scope: SCOPE });
  assert.equal(okNoHash.ok, true, JSON.stringify(okNoHash));
  assert.equal(okNoHash.provenance.relation, 'verified');
  assert.equal(okNoHash.provenance.verified, true);
  assert.equal(okNoHash.fingerprint.sourceElfSha256, shaA);

  // 反例：全部损坏镜像均不得标为 verified，且调试比较一律返回 unknown
  for (const item of corruptCases) {
    const res = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'bin',
      firmwarePath: `C:/proj/corrupt/${item.name}.bin`,
      offset: '0x10000',
      expectedChip: 'esp32s3',
      layout: { partitionTablePath: partPath, flashSize: '8MB' },
      sourceElf: { path: elfPath, generator },
    }, { scope: SCOPE });
    assert.equal(res.ok, true, `${item.name}: ${JSON.stringify(res)}`);
    assert.equal(res.provenance.relation, 'declared', item.name);
    assert.equal(res.provenance.verified, false, item.name);
    assert.equal(res.fingerprint.sourceElfSha256, null, item.name);
    assert.equal(
      compareDebugElfWithFirmware({ elf: { sha256: shaA }, firmware: res.fingerprint }).status,
      'unknown',
      item.name,
    );
  }

  // 反例：带 esp_app_desc_t 魔数的损坏镜像即便配了匹配其损坏哈希的清单，也拒绝作为可信绑定
  const flasherArgs = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'app.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  const corruptManifestFs = createFakeFs({
    'C:/proj/corrupt-manifest/app.elf': elfA,
    'C:/proj/corrupt-manifest/app.bin': truncated288,
    'C:/proj/corrupt-manifest/flasher_args.json': flasherArgs,
    'C:/proj/corrupt-manifest/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    'C:/proj/corrupt-manifest/flash-manifest.json': JSON.stringify({
      chip: 'esp32s3', flashMode: 'dio', flashSize: '8MB', flashFreq: '80m',
      output: 'app.bin', imageSha256: sha256(truncated288), imageSize: truncated288.length, sourceElfSha256: shaA,
    }),
  });
  const corruptCalls = [];
  const { tool: corruptTool } = createToolFor({
    fs: corruptManifestFs,
    runner: createFakeRunner({ fs: corruptManifestFs, calls: corruptCalls }),
  });
  const corruptWithManifest = await corruptTool.execute({
    action: 'flash',
    devSessionId: 's1',
    format: 'bin',
    firmwarePath: 'C:/proj/corrupt-manifest/app.bin',
    offset: '0x10000',
    expectedChip: 'esp32s3',
    layout: { partitionTablePath: 'C:/proj/corrupt-manifest/partitions.csv', flashSize: '8MB' },
    sourceElf: { path: 'C:/proj/corrupt-manifest/app.elf', generator },
  }, { scope: SCOPE });
  assert.equal(corruptWithManifest.ok, false);
  assert.equal(corruptWithManifest.error.code, 'flash/image-invalid');
  assert.equal(corruptWithManifest.executed, false);
  assert.equal(corruptWithManifest.processesStarted, 0);
  assert.equal(corruptCalls.length, 0);
});

test('item271 re-review P1: esptool --pad-to-size 全 0xFF 尾填充产物在 ELF 转换与显式 BIN+清单/内嵌路径均放行，非 0xFF 或未对齐尾随字节仍拒绝', async () => {
  // 构造含 .rodata_desc（esp_app_desc_t）+ .text 的最小双段 ELF，支持真实 esptool --pad-to-size 1MB 对照
  const buildTwoSegAppDescElf = () => {
    const ehdr = 52;
    const phdr = 32;
    const shdr = 40;
    const dOff = 0x100;
    const dLen = 256;
    const cOff = 0x200;
    const cLen = 64;
    const strOff = 0x240;
    const shoff = 0x280;
    const shstr = Buffer.from('\0.rodata_desc\0.text\0.shstrtab\0');
    const buf = Buffer.alloc(shoff + shdr * 4, 0);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]).copy(buf, 0);
    buf.writeUInt16LE(2, 16);
    buf.writeUInt16LE(94, 18);
    buf.writeUInt32LE(1, 20);
    buf.writeUInt32LE(0x40378000, 24);
    buf.writeUInt32LE(ehdr, 28);
    buf.writeUInt32LE(shoff, 32);
    buf.writeUInt16LE(ehdr, 40);
    buf.writeUInt16LE(phdr, 42);
    buf.writeUInt16LE(2, 44);
    buf.writeUInt16LE(shdr, 46);
    buf.writeUInt16LE(4, 48);
    buf.writeUInt16LE(3, 50);
    buf.writeUInt32LE(1, ehdr); buf.writeUInt32LE(dOff, ehdr + 4); buf.writeUInt32LE(0x3c020020, ehdr + 8);
    buf.writeUInt32LE(0x3c020020, ehdr + 12); buf.writeUInt32LE(dLen, ehdr + 16); buf.writeUInt32LE(dLen, ehdr + 20);
    buf.writeUInt32LE(4, ehdr + 24); buf.writeUInt32LE(4, ehdr + 28);
    const p1 = ehdr + phdr;
    buf.writeUInt32LE(1, p1); buf.writeUInt32LE(cOff, p1 + 4); buf.writeUInt32LE(0x40378000, p1 + 8);
    buf.writeUInt32LE(0x40378000, p1 + 12); buf.writeUInt32LE(cLen, p1 + 16); buf.writeUInt32LE(cLen, p1 + 20);
    buf.writeUInt32LE(5, p1 + 24); buf.writeUInt32LE(4, p1 + 28);
    buf.writeUInt32LE(0xabcd5432, dOff);
    Buffer.from([0x00, 0x41, 0x36, 0x0d, 0xf0, 0x00, 0x00, 0x00]).copy(buf, cOff);
    shstr.copy(buf, strOff);
    const s1 = shoff + shdr;
    buf.writeUInt32LE(1, s1); buf.writeUInt32LE(1, s1 + 4); buf.writeUInt32LE(2, s1 + 8);
    buf.writeUInt32LE(0x3c020020, s1 + 12); buf.writeUInt32LE(dOff, s1 + 16); buf.writeUInt32LE(dLen, s1 + 20); buf.writeUInt32LE(4, s1 + 32);
    const s2 = shoff + shdr * 2;
    buf.writeUInt32LE(14, s2); buf.writeUInt32LE(1, s2 + 4); buf.writeUInt32LE(6, s2 + 8);
    buf.writeUInt32LE(0x40378000, s2 + 12); buf.writeUInt32LE(cOff, s2 + 16); buf.writeUInt32LE(cLen, s2 + 20); buf.writeUInt32LE(4, s2 + 32);
    const s3 = shoff + shdr * 3;
    buf.writeUInt32LE(20, s3); buf.writeUInt32LE(3, s3 + 4);
    buf.writeUInt32LE(strOff, s3 + 16); buf.writeUInt32LE(shstr.length, s3 + 20); buf.writeUInt32LE(1, s3 + 32);
    return buf;
  };

  const appElf = buildTwoSegAppDescElf();
  const appElfSha = sha256(appElf);

  // 若本机可用 esptool，优先直接生成真实 `--pad-to-size 1MB` 产物；否则用等价 1 MiB 全 0xFF 填充夹具
  const unpadded400 = buildEsp32S3AppImageWithAppDesc({ elfSha256Hex: appElfSha, hashAppended: 1 });
  let padded1Mb = Buffer.concat([unpadded400, Buffer.alloc(1024 * 1024 - unpadded400.length, 0xff)]);
  const probeEsptool = spawnSync('python', ['-m', 'esptool', 'version'], { encoding: 'utf8' });
  if (probeEsptool.status === 0) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'item271-pad-'));
    try {
      const tmpElf = path.join(tmpDir, 'app.elf');
      const tmpBin = path.join(tmpDir, 'app-padded.bin');
      writeFileSync(tmpElf, appElf);
      const gen = spawnSync('python', [
        '-m', 'esptool', '--chip', 'esp32s3', 'elf2image',
        '--flash_mode', 'dio', '--flash_size', '8MB', '--flash_freq', '80m',
        '--elf-sha256-offset', '0xb0', '--pad-to-size', '1MB',
        '-o', tmpBin, tmpElf,
      ], { encoding: 'utf8' });
      assert.equal(gen.status, 0, `esptool --pad-to-size failed: ${gen.stderr}`);
      padded1Mb = readFileSync(tmpBin);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
  assert.equal(padded1Mb.length, 1024 * 1024);

  // 1) inspectEspAppImage 与 extractEmbeddedAppElfSha256 放行合法 1 MiB 全 0xFF 填充产物
  assert.equal(inspectEspAppImage(padded1Mb).valid, true);
  assert.equal(extractEmbeddedAppElfSha256(padded1Mb), appElfSha);

  // 2) convertElfImage（ELF 转换输出为 1 MiB padded 镜像）通过并标记 verified
  const flasherArgs = JSON.stringify({
    extra_esptool_args: { chip: 'esp32s3' },
    flash_settings: { flash_mode: 'dio', flash_size: '8MB', flash_freq: '80m' },
    flash_files: { '0x8000': 'partitions.csv', '0x10000': 'app.bin' },
    partition_table: { file: 'partitions.csv', offset: '0x8000' },
  });
  {
    const fs = createFakeFs({
      'C:/proj/pad-elf/app.elf': appElf,
      'C:/proj/pad-elf/flasher_args.json': flasherArgs,
      'C:/proj/pad-elf/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    });
    const calls = [];
    const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls, convertedImage: padded1Mb }) });
    const elfPlan = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'elf',
      firmwarePath: 'C:/proj/pad-elf/app.elf',
      expectedChip: 'esp32s3',
    }, { scope: SCOPE });
    assert.equal(elfPlan.ok, true, JSON.stringify(elfPlan));
    assert.equal(elfPlan.imageSize, 1024 * 1024);
    assert.equal(elfPlan.fingerprint.sourceElfSha256, appElfSha);
    assert.equal(elfPlan.fingerprint.sourceElfProvenance.verified, true);
  }

  // 3) 显式 BIN + 可信清单（1 MiB padded）与显式 BIN 仅内嵌摘要（无清单）均通过并标 verified
  const generator = { tool: 'esptool', command: 'elf2image', args: ['--pad-to-size', '1MB'] };
  {
    const fs = createFakeFs({
      'C:/proj/pad-bin/app.elf': appElf,
      'C:/proj/pad-bin/app.bin': padded1Mb,
      'C:/proj/pad-bin/flasher_args.json': flasherArgs,
      'C:/proj/pad-bin/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
      'C:/proj/pad-bin/flash-manifest.json': JSON.stringify({
        chip: 'esp32s3', flashMode: 'dio', flashSize: '8MB', flashFreq: '80m',
        output: 'app.bin', imageSha256: sha256(padded1Mb), imageSize: padded1Mb.length, sourceElfSha256: appElfSha,
      }),
      'C:/proj/pad-bin-nodesc/app.elf': appElf,
      'C:/proj/pad-bin-nodesc/app.bin': padded1Mb,
      'C:/proj/pad-bin-nodesc/partitions.csv': REAL_ESP32S3_PARTITIONS_CSV,
    });
    const calls = [];
    const { tool } = createToolFor({ fs, runner: createFakeRunner({ fs, calls }) });

    const withManifest = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'bin',
      firmwarePath: 'C:/proj/pad-bin/app.bin',
      offset: '0x10000',
      expectedChip: 'esp32s3',
      layout: { partitionTablePath: 'C:/proj/pad-bin/partitions.csv', flashSize: '8MB' },
      sourceElf: { path: 'C:/proj/pad-bin/app.elf', generator },
    }, { scope: SCOPE });
    assert.equal(withManifest.ok, true, JSON.stringify(withManifest));
    assert.equal(withManifest.provenance.relation, 'verified');
    assert.equal(withManifest.provenance.verified, true);
    assert.equal(withManifest.provenance.evidence, 'trusted-manifest');
    assert.equal(withManifest.fingerprint.sourceElfSha256, appElfSha);

    const embeddedOnly = await tool.execute({
      action: 'plan',
      devSessionId: 's1',
      format: 'bin',
      firmwarePath: 'C:/proj/pad-bin-nodesc/app.bin',
      offset: '0x10000',
      expectedChip: 'esp32s3',
      layout: { partitionTablePath: 'C:/proj/pad-bin-nodesc/partitions.csv', flashSize: '8MB' },
      sourceElf: { path: 'C:/proj/pad-bin-nodesc/app.elf', generator },
    }, { scope: SCOPE });
    assert.equal(embeddedOnly.ok, true, JSON.stringify(embeddedOnly));
    assert.equal(embeddedOnly.provenance.relation, 'verified');
    assert.equal(embeddedOnly.provenance.verified, true);
    assert.equal(embeddedOnly.provenance.evidence, 'embedded-app-desc-elf-sha256');
    assert.equal(embeddedOnly.fingerprint.sourceElfSha256, appElfSha);
  }

  // 4) 反例：尾填充中出现非 0xFF 字节或未按 1 KiB 对齐的 0xFF 尾随字节，仍判 trailing-bytes-after-image
  const taintedTail = Buffer.from(padded1Mb);
  taintedTail[taintedTail.length - 1] = 0xfe;
  assert.equal(inspectEspAppImage(taintedTail).valid, false);
  assert.equal(inspectEspAppImage(taintedTail).reason, 'trailing-bytes-after-image');
  assert.equal(extractEmbeddedAppElfSha256(taintedTail), null);

  const unalignedFf = Buffer.concat([unpadded400, Buffer.alloc(4, 0xff)]);
  assert.equal(inspectEspAppImage(unalignedFf).valid, false);
  assert.equal(inspectEspAppImage(unalignedFf).reason, 'trailing-bytes-after-image');
  assert.equal(extractEmbeddedAppElfSha256(unalignedFf), null);
});
