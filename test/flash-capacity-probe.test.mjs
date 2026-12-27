/**
 * 项 5（item 196）：Rust ELF / 分区表 / Flash 物理容量探测与写入保护回归。
 *
 * 全部使用隔离替身（in-memory fs / fake processRunner / fake service），
 * 不接真机、不执行真实 esptool。分区表与 chip_id 样本字节/输出取自既有验收证据
 * deliverables/evidence/debug-d0/s3（Rust espflash 项目与 esptool v4.14.0）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as flashToolModule from '../host/flash-tool.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { parseBinaryPartitionTable } from '../host/firmware-image.js';

const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-item196' });
const BIN = Buffer.from([0xe9, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60, 0x70, 0x80, 0x90, 0xa0, 0xb0, 0xc0, 0xd0, 0xe0, 0xf0]);
const IMAGE = Buffer.from([0xe9, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x11, 0x22]);

/* ---- 真实样本：Rust espflash 项目文件（摘自 debug-d0/s3/rs-receiver） ---- */
const RUST_ESP_CONFIG = `# Keep user/runtime configuration values in this file.
[env]
ESP_LOG="info"
ESP_HAL_CONFIG_USE_XTAL32K="true"
`;

const RUST_CARGO_CONFIG = `# Keep compilation settings in this file and user/runtime settings in \`esp-config.toml\`.
include = ["esp-config.toml"]

[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --monitor --chip esp32s3 --flash-size 8mb --partition-table partitions.csv"

[build]
rustflags = [
  "-C", "link-arg=-nostartfiles",
]

target = "xtensa-esp32s3-none-elf"

[unstable]
build-std = ["core", "alloc"]
`;

const RUST_PARTITIONS = `# Name, Type, SubType, Offset, Size, Flags
nvs,data,nvs,0x9000,0x6000,
phy_init,data,phy,0xf000,0x1000,
factory,app,factory,0x10000,0x3e0000,
thermal_base,data,undefined,0x3f0000,0x6000,
`;

/* 真实 partition-table-rs.bin 前 160 字节（4 个表项 + 0xEBEB MD5 表项）。 */
const REAL_RS_TABLE_HEX = 'aa50010200900000006000006e76730000000000000000000000000000000000'
  + 'aa50010100f00000001000007068795f696e6974000000000000000000000000'
  + 'aa5000000000010000003e00666163746f727900000000000000000000000000'
  + 'aa50010600003f0000600000746865726d616c5f626173650000000000000000'
  + 'ebebffffffffffffffffffffffffffffdd727d847b9c66f0eff734ac13270ab4';

/* 真实 C 样本 partition-table.bin 前 128 字节（3 个表项 + 0xEBEB MD5 表项）。 */
const REAL_C_TABLE_HEX = 'aa50010200900000006000006e76730000000000000000000000000000000000'
  + 'aa50010100f00000001000007068795f696e6974000000000000000000000000'
  + 'aa5000000000010000001000666163746f727900000000000000000000000000'
  + 'ebebfffffffffffffffffffffffffffff4ad4f4538564b5d7435b62c75b69524';

/* 真实 esptool v4.14.0 chip_id 输出：报告芯片/MAC，但不包含 Flash size。 */
const REAL_CHIP_ID_OUTPUT = `esptool.py v4.14.0
Serial port COM19
Connecting...
Chip is ESP32-S3 (QFN56) (revision v0.2)
Features: WiFi, BLE, Embedded PSRAM 8MB (AP_3v3)
Crystal is 40MHz
USB mode: USB-Serial/JTAG
MAC: cc:68:c7:8d:b4:0c
Uploading stub...
Running stub...
Stub running...
Changing baud rate to 460800
Changed.
Warning: ESP32-S3 has no Chip ID. Reading MAC instead.
MAC: cc:68:c7:8d:b4:0c
Hard resetting via RTS pin...
`;

const DEFAULT_TABLE = 'Name,Type,SubType,Offset,Size,Flags\n'
  + 'nvs,data,nvs,0x9000,0x4000,\n'
  + 'factory,app,factory,0x10000,0x100000,\n'
  + 'storage,data,spiffs,0x110000,0x100000,\n';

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
  buffer.writeUInt16LE(segments.length + 1, 44);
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
  // 真实 Rust ELF 末尾还有非 PT_LOAD 的 GNU_STACK 程序头；解析器必须忽略它而非当段。
  const stack = 52 + segments.length * 32;
  buffer.writeUInt32LE(0x6474e551, stack);
  buffer.writeUInt32LE(6, stack + 4);
  buffer.writeUInt32LE(0, stack + 8);
  buffer.writeUInt32LE(0, stack + 12);
  buffer.writeUInt32LE(0, stack + 16);
  buffer.writeUInt32LE(0, stack + 20);
  buffer.writeUInt32LE(0, stack + 24);
  buffer.writeUInt32LE(0x10, stack + 28);
  return buffer;
}

function createFlasherElfFixture({
  prefix = 'C:/proj/build',
  elfName = 'app.elf',
  table = DEFAULT_TABLE,
  configFlashSize = '4MB',
  configChip = 'esp32s3',
  tableName = 'partition-table.csv',
  extraFiles = {},
  dirEntries = null,
} = {}) {
  const elfPath = `${prefix}/${elfName}`;
  const files = {
    [elfPath]: buildElf(),
    [`${prefix}/${tableName}`]: Buffer.from(table),
    [`${prefix}/flasher_args.json`]: Buffer.from(JSON.stringify({
      flash_files: { '0x8000': tableName, '0x9000': 'nvs.bin', '0x10000': 'app.bin' },
      flash_settings: { flash_mode: 'dio', flash_size: configFlashSize, flash_freq: '80m' },
      extra_esptool_args: { chip: configChip },
      partition_table: tableName,
    })),
    ...extraFiles,
  };
  const entries = dirEntries ?? [
    elfName, 'flasher_args.json', tableName,
    ...Object.keys(extraFiles).map((key) => (key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : key)),
  ];
  return { fs: createFakeFs(files, { [prefix]: entries }), prefix, elfPath, tableName };
}

function createRustElfFixture() {
  const prefix = 'C:/proj/rust/receiver';
  const elfPath = `${prefix}/receiver.elf`;
  const files = {
    [elfPath]: buildElf(),
    [`${prefix}/cargo-config.toml`]: Buffer.from(RUST_CARGO_CONFIG),
    [`${prefix}/cargo-esp-config.toml`]: Buffer.from(RUST_ESP_CONFIG),
    [`${prefix}/partitions.csv`]: Buffer.from(RUST_PARTITIONS),
  };
  const entries = ['receiver.elf', 'cargo-config.toml', 'cargo-esp-config.toml', 'partitions.csv'];
  return { fs: createFakeFs(files, { [prefix]: entries }), prefix, elfPath };
}

function createRunner({ calls = [], fs = null, image = IMAGE, handlers = {} } = {}) {
  return async (command, args, options) => {
    const sub = ['chip_id', 'flash_id', 'elf2image', 'write_flash', 'erase_flash']
      .find((name) => args.includes(name)) ?? 'other';
    calls.push({ command, args: [...args], sub });
    if (typeof handlers[sub] === 'function') return await handlers[sub]({ command, args, options, fs, image });
    if (handlers[sub] !== undefined) return handlers[sub];
    if (sub === 'elf2image') {
      const output = args[args.indexOf('--output') + 1];
      if (fs !== null && output !== undefined) fs.files.set(output, image);
      return { exitCode: 0, stdout: 'elf2image ok\n', stderr: '' };
    }
    if (sub === 'write_flash') return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    if (sub === 'chip_id') {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
}

function createService({ onIdentity = null } = {}) {
  const events = [];
  let active = true;
  let suspended = false;
  const state = { id: 'session-1', path: 'COM7', stableId: 'USB\\VID_303A&PID_1001\\CAP1', generation: 1, state: 'connected' };
  const binding = { targetDeviceId: 'board-test', channelId: 'session-1:serial', generation: 1 };
  const session = {
    getInfo: () => ({ id: state.id, path: state.path, baudRate: 115200, state: state.state, generation: state.generation }),
    getIdentity: () => ({ ...state }),
  };
  const service = {
    findSerialSession: ({ sessionId, scope } = {}) => {
      if (!active || sessionId !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return session;
    },
    operationBindingOf: (id, { scope } = {}) => {
      if (!active || id !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return { ...binding };
    },
    isSuspended: () => suspended,
    async close(id) {
      events.push(`close:${id}`);
      active = false;
      return true;
    },
    appendWorkflowEvent(text, kind) { events.push(`workflow:${kind}:${text}`); },
    async withFlashSuspended(_label, work, { sessionId, identity } = {}) {
      if (sessionId !== 'session-1' || identity?.id !== 'session-1') {
        throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      }
      events.push('suspend');
      suspended = true;
      const windowGeneration = state.generation;
      try {
        return await work({
          identity: async () => {
            const snapshot = { ...session.getIdentity() };
            if (typeof onIdentity === 'function') await onIdentity(snapshot);
            return snapshot;
          },
          generation: windowGeneration,
          output: (text) => events.push(`flash-output:${text}`),
          event: (text, kind) => events.push(`workflow:${kind}:${text}`),
          markDeviceLost: (reason) => events.push(`device-lost:${reason}`),
        });
      } finally {
        suspended = false;
        active = true;
        events.push('resume');
      }
    },
  };
  // DOT-001 换板夹具：同 COM 口但稳定身份、代次与操作绑定都已换成另一块板。
  const swapDevice = ({ path = state.path, stableId = 'device-board-B', targetDeviceId = 'board-B', generation = state.generation + 1 } = {}) => {
    state.path = path;
    state.stableId = stableId;
    state.generation = generation;
    binding.targetDeviceId = targetDeviceId;
    binding.generation = generation;
  };
  return { events, service, swapDevice };
}

function createToolFor({
  fs,
  runner,
  service = createService(),
  resolveEsptool = async () => ({ command: 'python', args: ['-m', 'esptool'] }),
}) {
  const tool = createSerialFlashTool({
    service: service.service,
    processRunner: runner,
    fileSystem: fs,
    resolveEsptool,
    now: () => 1000,
  });
  return { tool, events: service.events };
}

function binFixture(extraFiles = {}) {
  return { fs: createFakeFs({ 'C:/fw/app.bin': BIN, ...extraFiles }) };
}

test('项5 Rust espflash 项目：cargo-config runner 配置发现、真实 partitions.csv 与 ELF 应用分区确认', async () => {
  const { fs, elfPath } = createRustElfFixture();
  const calls = [];
  const runner = createRunner({ calls, fs });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.format, 'elf');
  assert.equal(result.chip, 'esp32s3');
  assert.equal(result.offset, '0x10000');
  assert.deepEqual(result.flashParams, { flashMode: 'dio', flashSize: '8MB', flashFreq: '80m' });
  assert.equal(result.partition.label, 'factory');
  assert.equal(result.partition.offset, '0x10000');
  assert.equal(result.partition.size, 0x3e0000);
  assert.equal(result.mapping.configName, 'cargo-config.toml');
  assert.equal(result.mapping.partitionTableName, 'partitions.csv');
  assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0].offset, '0x10000');
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
  assert.equal(calls.some((entry) => entry.sub === 'chip_id' || entry.sub === 'flash_id' || entry.sub === 'write_flash'), false);
});

test('项5 Rust 真实布局：目标 ELF 位于 target 深层、runner 配置位于项目根 .cargo/config.toml', async () => {
  const prefix = 'C:/proj/rs/workspace';
  const elfPath = `${prefix}/target/xtensa-esp32s3-none-elf/release/receiver.elf`;
  const fs = createFakeFs({
    [elfPath]: buildElf(),
    [`${prefix}/.cargo/config.toml`]: Buffer.from(RUST_CARGO_CONFIG),
    [`${prefix}/partitions.csv`]: Buffer.from(RUST_PARTITIONS),
  }, {});
  const calls = [];
  const runner = createRunner({ calls, fs });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chip, 'esp32s3');
  assert.equal(result.offset, '0x10000');
  assert.equal(result.partition.label, 'factory');
  assert.equal(result.partition.size, 0x3e0000);
  assert.equal(result.flashParams.flashSize, '8MB');
  assert.equal(result.mapping.configName, '.cargo/config.toml');
  assert.equal(result.mapping.partitionTableName, 'partitions.csv');
  assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
});

test('项5 分区表 CSV 空白偏移按当前行类型对齐（Rust 样本 phy_init 留空）', async () => {
  const table = 'Name,Type,SubType,Offset,Size,Flags\n'
    + 'nvs,data,nvs,0x9000,0x6000,\n'
    + 'phy_init,data,phy,,0x1000,\n'
    + 'factory,app,factory,0x10000,0x100000,\n';
  const { fs, elfPath } = createFlasherElfFixture({ table });
  const calls = [];
  const runner = createRunner({ calls, fs });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.offset, '0x10000');
  assert.equal(result.partition.label, 'factory');
  assert.equal(result.partition.size, 0x100000);
  assert.equal(result.fingerprint.offset, '0x10000');
});

test('项5 二进制分区表真实样本：tableSize 精确到 MD5 表项末尾，最小合法表不误拒', () => {
  const rs = parseBinaryPartitionTable(Buffer.from(REAL_RS_TABLE_HEX, 'hex'));
  assert.equal(rs.ok, true, rs.message);
  assert.equal(rs.tableSize, 160, '4 个 32 字节表项 + 32 字节 MD5 表项 = 160 字节');
  assert.deepEqual(rs.partitions.map(({ name, type, subtype, offset, size }) => ({ name, type, subtype, offset, size })), [
    { name: 'nvs', type: 'data', subtype: 'nvs', offset: 0x9000, size: 0x6000 },
    { name: 'phy_init', type: 'data', subtype: 'phy', offset: 0xf000, size: 0x1000 },
    { name: 'factory', type: 'app', subtype: 'factory', offset: 0x10000, size: 0x3e0000 },
    { name: 'thermal_base', type: 'data', subtype: 'undefined', offset: 0x3f0000, size: 0x6000 },
  ]);

  const c = parseBinaryPartitionTable(Buffer.from(REAL_C_TABLE_HEX, 'hex'));
  assert.equal(c.ok, true, c.message);
  assert.equal(c.tableSize, 128, '3 个 32 字节表项 + 32 字节 MD5 表项 = 128 字节');
  assert.equal(c.partitions.find((partition) => partition.name === 'factory').size, 0x100000);

  const entry = Buffer.alloc(32, 0);
  entry.writeUInt16LE(0x50aa, 0);
  entry[2] = 0;
  entry[3] = 0;
  entry.writeUInt32LE(0x10000, 4);
  entry.writeUInt32LE(0x100000, 8);
  entry.write('factory', 12, 'ascii');
  const md5Entry = Buffer.alloc(32, 0xff);
  md5Entry[0] = 0xeb;
  md5Entry[1] = 0xeb;
  createHash('md5').update(entry).digest().copy(md5Entry, 16);
  const minimal = parseBinaryPartitionTable(Buffer.concat([entry, md5Entry]));
  assert.equal(minimal.ok, true, minimal.message);
  assert.equal(minimal.tableSize, 64);
  assert.equal(minimal.partitions.length, 1);
});

test('项5 probe：真实 esptool v4.14 chip_id 无 Flash size 时回退 flash_id，并返回容量字节', async () => {
  const calls = [];
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' },
      flash_id: {
        exitCode: 0,
        stdout: 'esptool.py v4.14.0\nConnecting...\nDetecting chip type... ESP32-S3\n'
          + 'Chip is ESP32-S3 (QFN56) (revision v0.2)\nMAC: cc:68:c7:8d:b4:0c\n'
          + 'Detected flash size: 8MB\nHard resetting via RTS pin...\n',
        stderr: '',
      },
    },
  });
  const { tool } = createToolFor({ fs: createFakeFs(), runner });

  const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chip, 'ESP32-S3');
  assert.equal(result.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(result.flashSize, '8MB');
  assert.equal(result.flashSizeBytes, 8 * 1024 * 1024);
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
  assert.deepEqual(calls[0].args, ['-m', 'esptool', '--port', 'COM7', 'chip_id']);
  assert.deepEqual(calls[1].args, ['-m', 'esptool', '--port', 'COM7', 'flash_id']);
});

test('项5 probe：输出为 Flash memory size 时同样解析容量', async () => {
  const calls = [];
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash memory size: 4MB (32 Mbit)\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs: createFakeFs(), runner });

  const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.flashSize, '4MB');
  assert.equal(result.flashSizeBytes, 4 * 1024 * 1024);
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id']);
});

test('项5 flash：物理容量未知时拒绝写入（BIN 无 expectedChip 也不得猜测上限继续写）', async () => {
  const { fs } = binFixture();
  const calls = [];
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\n', stderr: '' },
      flash_id: { exitCode: 0, stdout: 'Detected flash size: unknown\n', stderr: '' },
      write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
    },
  });
  const { tool, events } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/capacity-unknown');
  assert.equal(result.error.details.reason, 'flash-capacity-not-reported');
  assert.equal(result.error.details.probe.chip, 'ESP32-S3');
  assert.equal(result.error.details.probe.flashSize, null);
  assert.equal(result.error.details.write.offset, '0x10000');
  assert.equal(result.error.details.write.size, BIN.length);
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false, '容量未知绝不允许启动 write_flash');
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
  assert.ok(events.some((event) => event.includes('blocked') || event.includes('failure')));
});

test('项5 flash：ELF 声明容量与探测物理容量冲突时拒绝写入并给出结构化原因', async () => {
  const { fs, elfPath } = createFlasherElfFixture({ configFlashSize: '8MB' });
  const calls = [];
  const runner = createRunner({
    calls,
    fs,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/capacity-conflict');
  assert.equal(result.error.details.reason, 'declared-flash-size-conflicts-with-detected');
  assert.equal(result.error.details.declaredFlashSize, '8MB');
  assert.equal(result.error.details.declaredFlashSizeBytes, 8 * 1024 * 1024);
  assert.equal(result.error.details.detectedFlashSize, '4MB');
  assert.equal(result.error.details.detectedFlashSizeBytes, 4 * 1024 * 1024);
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
  assert.deepEqual(calls.filter((entry) => entry.sub === 'chip_id').length, 1);
});

test('项5 flash：ELF 物理容量未知时同样拒绝写入', async () => {
  const { fs, elfPath } = createFlasherElfFixture();
  const calls = [];
  const runner = createRunner({
    calls,
    fs,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\n', stderr: '' },
      flash_id: { exitCode: 0, stdout: 'Detected flash size: unknown\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/capacity-unknown');
  assert.equal(result.error.details.reason, 'flash-capacity-not-reported');
  assert.equal(result.error.details.declaredFlashSize, '4MB');
  assert.equal(result.error.details.declaredFlashSizeBytes, 4 * 1024 * 1024);
  assert.equal(result.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
});

test('项5 flash：探测芯片与构建配置/期望芯片不一致时拒绝写入（即使未指定 expectedChip）', async () => {
  const { fs, elfPath } = createFlasherElfFixture();
  const calls = [];
  const runner = createRunner({
    calls,
    fs,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-C3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/chip-mismatch');
  assert.equal(result.error.details.expectedChip, 'esp32s3');
  assert.equal(result.error.details.detectedChip, 'ESP32-C3');
  assert.equal(result.error.details.probe.chip, 'ESP32-C3');
  assert.equal(result.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
});

test('项5 flash：BIN 写入范围超出物理容量（而非芯片猜测上限）时拒绝写入', async () => {
  const { fs } = binFixture();
  const calls = [];
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' },
      write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs, runner });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: '0x3ffff8',
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/image-too-large');
  assert.equal(result.error.details.reason, 'write-range-exceeds-detected-capacity');
  assert.equal(result.error.details.offset, '0x3ffff8');
  assert.equal(result.error.details.size, BIN.length);
  assert.equal(result.error.details.flashSizeBytes, 4 * 1024 * 1024);
  assert.equal(result.error.details.detectedFlashSize, '4MB');
  assert.equal(result.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
});

test('项5 flash：容量已知且范围匹配时允许写入；chip_id 无容量时 flash_id 回退后同样允许', async () => {
  // ① chip_id 直接报告容量，BIN 写入成功。
  {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x3fffc0',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.verification, 'passed');
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'write_flash']);
  }

  // ② 真实 chip_id 无容量 -> flash_id 报告 4MB -> 写入成功。
  {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' },
        flash_id: {
          exitCode: 0,
          stdout: 'Chip is ESP32-S3 (QFN56) (revision v0.2)\nMAC: cc:68:c7:8d:b4:0c\nDetected flash size: 4MB\n',
          stderr: '',
        },
      },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.verification, 'passed');
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id', 'write_flash']);
  }

  // ③ ELF：声明与探测容量一致 -> 写入应用分区成功。
  {
    const { fs, elfPath } = createFlasherElfFixture();
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.verification, 'passed');
    assert.equal(result.offset, '0x10000');
    assert.equal(result.fingerprint.chip, 'esp32s3');
    const write = calls.find((entry) => entry.sub === 'write_flash');
    assert.ok(write);
    assert.equal(write.args[write.args.indexOf('write_flash') + 1], '0x10000');
    assert.deepEqual(calls.filter((entry) => entry.sub === 'chip_id').length, 1);
  }
});

test('DOT-001 flash：chip_id 与 flash_id 报告不同 MAC 或芯片时拒绝写入（零 write_flash）', async () => {
  const cases = [
    {
      name: 'mac-mismatch',
      first: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:01\n',
      second: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:02\nDetected flash size: 8MB\n',
      conflicts: ['mac'],
    },
    {
      name: 'chip-mismatch',
      first: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:01\n',
      second: 'Chip is ESP32-C3\nMAC: aa:bb:cc:dd:ee:01\nDetected flash size: 8MB\n',
      conflicts: ['chip'],
    },
  ];
  for (const item of cases) {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, stdout: item.first, stderr: '' },
        flash_id: { exitCode: 0, stdout: item.second, stderr: '' },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });

    assert.equal(result.ok, false, `${item.name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, 'flash/probe-identity-conflict', item.name);
    assert.equal(result.error.details.reason, 'probe-target-identity-conflict', item.name);
    assert.deepEqual(result.error.details.conflicts, item.conflicts, item.name);
    assert.equal(result.executed, false, item.name);
    assert.equal(result.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false, `${item.name}: 异设备身份绝不允许写入`);
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id'], item.name);
  }
});

test('DOT-001 flash：chip_id 后、flash_id 前换板时第二次物理命令前重新核验绑定并零写入', async () => {
  const { fs } = binFixture();
  const serviceBundle = createService();
  const calls = [];
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: () => {
        // 端口与 chip_id 期间换成另一块板（同 COM 口，稳定身份/代次/绑定变化）。
        serviceBundle.swapDevice();
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:01\n', stderr: '' };
      },
      flash_id: {
        exitCode: 0,
        stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:01\nDetected flash size: 8MB\n',
        stderr: '',
      },
      write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs, runner, service: serviceBundle });
  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: SCOPE });

  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'device/stale', JSON.stringify(result));
  assert.equal(result.error.details.reason, 'target-mismatch');
  assert.equal(result.executed, false);
  assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
  assert.equal(calls.some((entry) => entry.sub === 'flash_id'), false, '换板后第二次物理探测不得继续发出');
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id']);
});

test('DOT-001 flash：flash_id 超时但输出容量时零写入；单独 probe 仅展示 partial 且标明不可写入', async () => {
  const timeoutFlash = {
    exitCode: null,
    stdout: 'Chip is ESP32-S3\nMAC: cc:68:c7:8d:b4:0c\nDetected flash size: 8MB\n',
    stderr: '',
    timedOut: true,
  };
  {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: { chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' }, flash_id: timeoutFlash },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/capacity-unverified');
    assert.equal(result.error.details.reason, 'flash-capacity-probe-incomplete');
    assert.equal(result.error.details.probe.timedOut, true);
    assert.equal(result.error.details.probe.capacityVerified, false);
    assert.equal(result.executed, false);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
  }
  {
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: { chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' }, flash_id: timeoutFlash },
    });
    const { tool } = createToolFor({ fs: createFakeFs(), runner });
    const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.chip, 'ESP32-S3');
    assert.equal(result.flashSize, '8MB');
    assert.equal(result.partial, true);
    assert.equal(result.timedOut, true);
    assert.equal(result.capacityVerified, false);
    assert.equal(result.usableForWrite, false);
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id']);
  }
});

test('DOT-001 flash：flash_id 缺少可核验身份时容量不得授权写入；单独 probe 可展示但标明未验证', async () => {
  const flashIdNoIdentity = { exitCode: 0, stdout: 'Detected flash size: 8MB\n', stderr: '' };
  {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: { chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' }, flash_id: flashIdNoIdentity },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/capacity-unverified');
    assert.equal(result.error.details.reason, 'flash-capacity-identity-unverified');
    assert.equal(result.error.details.probe.identityVerified, false);
    assert.equal(result.error.details.probe.capacityVerified, false);
    assert.equal(result.executed, false);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false);
  }
  {
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: { chip_id: { exitCode: 0, stdout: REAL_CHIP_ID_OUTPUT, stderr: '' }, flash_id: flashIdNoIdentity },
    });
    const { tool } = createToolFor({ fs: createFakeFs(), runner });
    const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.flashSize, '8MB');
    assert.equal(result.flashSizeBytes, 8 * 1024 * 1024);
    assert.equal(result.identityVerified, false);
    assert.equal(result.capacityVerified, false);
    assert.equal(result.usableForWrite, false);
  }
});

function createCargoTomlFixture({
  prefix = 'C:/proj/cargo-layout',
  elfSub = 'receiver.elf',
  toml,
  extraFiles = {},
}) {
  const elfPath = `${prefix}/${elfSub}`;
  const files = {
    [elfPath]: buildElf(),
    [`${prefix}/.cargo/config.toml`]: Buffer.from(toml),
  };
  for (const [relative, content] of Object.entries(extraFiles)) {
    files[`${prefix}/${relative}`] = Buffer.from(content);
  }
  return { fs: createFakeFs(files, {}), prefix, elfPath };
}

const CUSTOM_TABLE_OFFSET_TOML = `[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --monitor --chip esp32s3 --flash-size 8mb --partition-table partitions.csv --partition-table-offset 0x30000"

[build]
target = "xtensa-esp32s3-none-elf"
`;

test('DOT-002 非默认 table offset：CSV 空偏移按表后扇区推导到 0x40000，写入不落 0x10000', async () => {
  const fixture = createCargoTomlFixture({
    prefix: 'C:/proj/custom-offset',
    elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
    toml: CUSTOM_TABLE_OFFSET_TOML,
    extraFiles: {
      'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,,0x100000,\n',
    },
  });
  const planCalls = [];
  const planRunner = createRunner({ calls: planCalls, fs: fixture.fs });
  const { tool: planTool } = createToolFor({ fs: fixture.fs, runner: planRunner });
  const plan = await planTool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  assert.equal(plan.offset, '0x40000');
  assert.equal(plan.partition.label, 'factory');
  assert.equal(plan.partition.offset, '0x40000');

  const calls = [];
  const runner = createRunner({
    calls,
    fs: fixture.fs,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 8MB\n', stderr: '' },
    },
  });
  const { tool } = createToolFor({ fs: fixture.fs, runner });
  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.offset, '0x40000');
  const write = calls.find((entry) => entry.sub === 'write_flash');
  assert.ok(write);
  assert.equal(write.args[write.args.indexOf('write_flash') + 1], '0x40000');
  assert.equal(calls.some((entry) => entry.sub === 'write_flash' && entry.args.includes('0x10000')), false);
});

test('DOT-002 自定义 table offset：显式分区落入表保留扇区时拒绝，非对齐偏移同样拒绝', async () => {
  {
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/custom-reserved',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml: CUSTOM_TABLE_OFFSET_TOML,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\n'
          + 'early,data,nvs,0x30800,0x800,\n'
          + 'factory,app,factory,0x40000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/partition-invalid');
    assert.match(result.error.message, /reserved|overlaps the partition table/i);
    assert.equal(calls.length, 0);
  }
  {
    const misalignedToml = CUSTOM_TABLE_OFFSET_TOML.replace('0x30000', '0x30001');
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/custom-misaligned',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml: misalignedToml,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/partition-invalid');
    assert.match(result.error.message, /aligned|offset/i);
    assert.equal(calls.length, 0);
  }
});

test('DOT-002 默认 table offset 0x8000：CSV 空偏移仍按 0x9000 起算推断到 0x10000', async () => {
  const defaultToml = `[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions.csv"

[build]
target = "xtensa-esp32s3-none-elf"
`;
  const fixture = createCargoTomlFixture({
    prefix: 'C:/proj/default-offset',
    elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
    toml: defaultToml,
    extraFiles: {
      'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,,0x100000,\n',
    },
  });
  const calls = [];
  const runner = createRunner({ calls, fs: fixture.fs });
  const { tool } = createToolFor({ fs: fixture.fs, runner });
  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.offset, '0x10000');
});

test('DOT-003 多 target Cargo 配置：按 ELF 所在 target 选择 runner、分区与 table offset', async () => {
  const twoTargetToml = `[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-a.csv --partition-table-offset 0x8000"

[target.xtensa-esp32s3-other-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-b.csv --partition-table-offset 0x30000"
`;
  const tableA = 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,,0x100000,\n';
  const tableB = 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,,0x100000,\n';
  const fixture = createCargoTomlFixture({
    prefix: 'C:/proj/multi-target',
    elfSub: 'target/xtensa-esp32s3-other-elf/release/receiver.elf',
    toml: twoTargetToml,
    extraFiles: { 'partitions-a.csv': tableA, 'partitions-b.csv': tableB },
  });
  const calls = [];
  const runner = createRunner({ calls, fs: fixture.fs });
  const { tool } = createToolFor({ fs: fixture.fs, runner });
  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.chip, 'esp32s3');
  assert.equal(result.offset, '0x40000');
  assert.equal(result.partition.offset, '0x40000');
  assert.equal(result.mapping.partitionTableName, 'partitions-b.csv');
  assert.equal(result.mapping.cargoTarget, 'xtensa-esp32s3-other-elf');
});

test('DOT-003 多 target：首个 target runner 非 espflash 不占位，选实际 target 的合法 runner', async () => {
  const toml = `[target.xtensa-esp32c3-none-elf]
runner = "probe-rs run"

[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions.csv"
`;
  const fixture = createCargoTomlFixture({
    prefix: 'C:/proj/multi-target-first-other',
    elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
    toml,
    extraFiles: {
      'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
    },
  });
  const calls = [];
  const runner = createRunner({ calls, fs: fixture.fs });
  const { tool } = createToolFor({ fs: fixture.fs, runner });
  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.offset, '0x10000');
  assert.equal(result.mapping.configName, '.cargo/config.toml');
  assert.equal(result.mapping.cargoTarget, 'xtensa-esp32s3-none-elf');
});

test('DOT-003 非 target 节 runner 不占位，按 build.target 选择合法 target runner', async () => {
  const toml = `[build]
target = "xtensa-esp32s3-none-elf"
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-wrong.csv"

[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-right.csv"
`;
  const fixture = createCargoTomlFixture({
    prefix: 'C:/proj/non-target-runner',
    elfSub: 'release/receiver.elf',
    toml,
    extraFiles: {
      'partitions-wrong.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
      'partitions-right.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x20000,0x100000,\n',
    },
  });
  const calls = [];
  const runner = createRunner({ calls, fs: fixture.fs });
  const { tool } = createToolFor({ fs: fixture.fs, runner });
  const result = await tool.execute({
    action: 'plan',
    dryRun: true,
    firmwarePath: fixture.elfPath,
    timeoutMs: 5000,
  }, { scope: SCOPE });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.offset, '0x20000');
  assert.equal(result.mapping.partitionTableName, 'partitions-right.csv');
  assert.equal(result.mapping.cargoTarget, 'xtensa-esp32s3-none-elf');
});

test('DOT-003 多 target 缺少实际 target 线索时不猜选，cfg 条件 runner 明确拒绝', async () => {
  {
    const toml = `[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-a.csv"

[target.xtensa-esp32s3-other-elf]
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions-b.csv"
`;
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/multi-target-ambiguous',
      elfSub: 'receiver.elf',
      toml,
      extraFiles: {
        'partitions-a.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
        'partitions-b.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x20000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/config-ambiguous');
    assert.match(result.error.message, /target|runner/i);
    assert.equal(calls.length, 0);
  }
  {
    const toml = `[target.'cfg(unix)']
runner = "espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions.csv"
`;
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/cfg-runner',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/config-invalid');
    assert.match(result.error.message, /unsupported|cfg/i);
    assert.equal(calls.length, 0);
  }
});

test('项5 分区表越界/重叠：参数校验阶段拒绝，零外部进程零设备调用', async () => {
  const cases = [
    {
      name: 'overlap',
      table: 'Name,Type,SubType,Offset,Size,Flags\n'
        + 'nvs,data,nvs,0x9000,0x10000,\n'
        + 'factory,app,factory,0x10000,0x100000,\n',
    },
    {
      name: 'out-of-bounds',
      table: 'Name,Type,SubType,Offset,Size,Flags\n'
        + 'nvs,data,nvs,0x9000,0x4000,\n'
        + 'factory,app,factory,0x10000,0x400000,\n',
    },
  ];
  for (const item of cases) {
    const { fs, elfPath } = createFlasherElfFixture({ table: item.table });
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool, events } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, `${item.name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, 'flash/partition-invalid', item.name);
    assert.equal(result.executed, false, item.name);
    assert.equal(result.outcome, 'not-executed', item.name);
    assert.equal(calls.length, 0, `${item.name} 必须零外部进程`);
    assert.equal(events.includes('suspend'), false, `${item.name} 不得进入烧录窗口`);
  }
});

/* ---- 马天宇复审（2026-12-27）：完整身份、取消提交、显式分区保留区、配置来源与 runner、旧清单兼容 ---- */

test('复审1 完整 EUI64/BASE MAC：按字段解析不截短；同板双探测正例允许写入', async () => {
  const chipId = 'esptool.py v4.14.0\nConnecting...\nChip is ESP32-C6 (QFN40) (revision v0.0)\n'
    + 'MAC: 60:55:f9:ff:fe:f7:2c:a2\nBASE MAC: 60:55:f9:ff:fe:f7:2c:a2\n';
  const flashId = 'Chip is ESP32-C6 (QFN40) (revision v0.0)\n'
    + 'MAC: 60:55:f9:ff:fe:f7:2c:a2\nBASE MAC: 60:55:f9:ff:fe:f7:2c:a2\nDetected flash size: 4MB\n';

  // 单独 probe：完整字段必须原样返回，而不是只保留前六字节。
  {
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, stdout: chipId, stderr: '' },
        flash_id: { exitCode: 0, stdout: flashId, stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs: createFakeFs(), runner });
    const probe = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: SCOPE });
    assert.equal(probe.ok, true, JSON.stringify(probe));
    assert.equal(probe.mac, '60:55:f9:ff:fe:f7:2c:a2');
    assert.equal(probe.baseMac, '60:55:f9:ff:fe:f7:2c:a2');
    assert.equal(probe.identityVerified, true);
    assert.equal(probe.capacityVerified, true);
    assert.equal(probe.usableForWrite, true);
  }

  // 同板正例：两次进程的报告完全一致，容量可授权写入。
  {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, stdout: chipId, stderr: '' },
        flash_id: { exitCode: 0, stdout: flashId, stderr: '' },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.verification, 'passed');
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id', 'write_flash']);
    const write = calls.find((entry) => entry.sub === 'write_flash');
    assert.equal(write.args[write.args.indexOf('write_flash') + 1], '0x10000');
  }
});

test('复审1 完整 EUI64/BASE MAC：末字节换板、BASE MAC 冲突或身份缺失都拒绝写入（零 write_flash）', async () => {
  const base = '60:55:f9:ff:fe:f7:2c:a2';
  const swappedEui64 = '60:55:f9:ff:fe:f7:2c:a3';
  const swappedBase = '60:55:f9:ff:fe:f7:2c:a3';
  const cases = [
    {
      name: 'eui64-and-base-last-byte-swapped',
      first: { stdout: `Chip is ESP32-C6\nMAC: ${base}\nBASE MAC: ${base}\n` },
      second: { stdout: `Chip is ESP32-C6\nMAC: ${swappedEui64}\nBASE MAC: ${swappedBase}\nDetected flash size: 4MB\n` },
      code: 'flash/probe-identity-conflict',
      conflicts: ['mac', 'base-mac'],
    },
    {
      name: 'base-mac-only-conflict',
      first: { stdout: `Chip is ESP32-C6\nMAC: ${base}\nBASE MAC: ${base}\n` },
      second: { stdout: `Chip is ESP32-C6\nMAC: ${base}\nBASE MAC: ${swappedBase}\nDetected flash size: 4MB\n` },
      code: 'flash/probe-identity-conflict',
      conflicts: ['base-mac'],
    },
    {
      name: 'base-mac-missing-on-second-probe',
      first: { stdout: `Chip is ESP32-C6\nMAC: ${base}\nBASE MAC: ${base}\n` },
      second: { stdout: `Chip is ESP32-C6\nMAC: ${base}\nDetected flash size: 4MB\n` },
      code: 'flash/capacity-unverified',
      reason: 'flash-capacity-identity-unverified',
    },
  ];
  for (const item of cases) {
    const { fs } = binFixture();
    const calls = [];
    const runner = createRunner({
      calls,
      handlers: {
        chip_id: { exitCode: 0, ...item.first, stderr: '' },
        flash_id: { exitCode: 0, ...item.second, stderr: '' },
        write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
      },
    });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:/fw/app.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, `${item.name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.code, item.code, item.name);
    if (item.conflicts !== undefined) {
      assert.deepEqual(result.error.details.conflicts, item.conflicts, item.name);
      assert.equal(result.error.details.reason, 'probe-target-identity-conflict', item.name);
    } else {
      assert.equal(result.error.details.reason, item.reason, item.name);
      assert.equal(result.error.details.probe.identityVerified, false, item.name);
      assert.equal(result.error.details.probe.capacityVerified, false, item.name);
    }
    assert.equal(result.executed, false, item.name);
    assert.equal(result.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.sub === 'write_flash'), false, `${item.name}: 身份不足/冲突不得写入`);
    assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id', 'flash_id'], item.name);
  }
});

test('复审2 同步屏障：最后一次 identity 等待期间取消，提交前零写进程且 executed:false', async () => {
  const { fs } = binFixture();
  const calls = [];
  let probeReturned = false;
  let postProbeIdentityCalls = 0;
  const barrier = Promise.withResolvers();
  const release = Promise.withResolvers();
  const serviceBundle = createService({
    onIdentity: async () => {
      if (!probeReturned) return;
      postProbeIdentityCalls += 1;
      if (postProbeIdentityCalls === 2) {
        barrier.resolve();
        await release.promise;
      }
    },
  });
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: () => {
        probeReturned = true;
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' };
      },
      write_flash: { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' },
    },
  });
  const controller = new AbortController();
  const { tool } = createToolFor({ fs, runner, service: serviceBundle });
  const pending = tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: SCOPE, signal: controller.signal, operationId: 'op-cancel-before-submit' });

  await barrier.promise;
  assert.equal(probeReturned, true);
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id'], '同步屏障：取消发生在最终提交 identity 等待期间，尚未启动 write_flash');
  controller.abort();
  release.resolve();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'session/aborted');
  assert.equal(result.executed, false);
  assert.equal(result.processesStarted, 0);
  assert.equal(result.outcome, 'not-executed');
  assert.deepEqual(result.retry, { auto: false });
  assert.deepEqual(calls.map((entry) => entry.sub), ['chip_id'], '取消在提交前发生必须零写进程');
});

test('复审2 提交后取消：写入已启动不得误报未执行，保留 executed:true/outcome unknown', async () => {
  const { fs } = binFixture();
  const calls = [];
  const started = Promise.withResolvers();
  const runner = createRunner({
    calls,
    handlers: {
      chip_id: { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' },
      write_flash: ({ options }) => {
        started.resolve();
        return new Promise((resolve) => {
          const onAbort = () => resolve({ exitCode: null, aborted: true, stdout: 'wrote partial\n', stderr: '', timedOut: false });
          if (options?.signal?.aborted === true) onAbort();
          else options?.signal?.addEventListener('abort', onAbort, { once: true });
        });
      },
    },
  });
  const controller = new AbortController();
  const { tool } = createToolFor({ fs, runner });
  const pending = tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:/fw/app.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: SCOPE, signal: controller.signal, operationId: 'op-cancel-after-submit' });

  await started.promise;
  assert.equal(calls.filter((entry) => entry.sub === 'write_flash').length, 1);
  controller.abort();
  const result = await pending;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/aborted');
  assert.equal(result.executed, true, '提交后取消不得改写为未执行');
  assert.equal(result.exitCode, null);
  assert.equal(result.verification, 'unknown');
  assert.equal(result.outcome, 'unknown');
  assert.deepEqual(result.retry, { auto: false });
  assert.equal(calls.filter((entry) => entry.sub === 'write_flash').length, 1);
});

test('复审2 默认驱动入口：已取消的请求在 spawn 前被拒绝', async () => {
  assert.equal(typeof flashToolModule.defaultProcessRunner, 'function');
  const controller = new AbortController();
  controller.abort();
  const result = await flashToolModule.defaultProcessRunner('definitely-missing-item196-driver', ['write_flash'], {
    signal: controller.signal,
    timeoutMs: 1000,
  });
  assert.equal(result.aborted, true);
  assert.equal(result.notStarted, true, '取消在 spawn 前处理，没有启动进程');
  assert.equal(result.exitCode, null);
});

test('复审3 显式分区 0x0 占用表及前方保留区：拒绝写入；合法显式 0x40000 保留', async () => {
  {
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/review-explicit-zero',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml: CUSTOM_TABLE_OFFSET_TOML,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x0,0x10000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/partition-invalid');
    assert.match(result.error.message, /reserved|partition table/i);
    assert.equal(calls.length, 0);
  }
  {
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/review-explicit-legal',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml: CUSTOM_TABLE_OFFSET_TOML,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x40000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.offset, '0x40000');
    assert.equal(result.partition.offset, '0x40000');
    assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
  }
});

test('复审4 父目录 cargo-config 与工程 .cargo/config.toml 同文本各自引用 partitions.csv：拒绝自动选父表，单源绑定工程表', async () => {
  const parent = 'C:/proj';
  const project = 'C:/proj/workspace';
  const elfPath = `${project}/target/xtensa-esp32s3-none-elf/release/receiver.elf`;
  const toml = `[target.xtensa-esp32s3-none-elf]
runner = "espflash flash --monitor --chip esp32s3 --flash-size 8mb --partition-table partitions.csv"
`;
  const tableAt = (offset) => `Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,${offset},0x100000,\n`;
  const filesWithBoth = {
    [elfPath]: buildElf(),
    [`${parent}/cargo-config.toml`]: Buffer.from(toml),
    [`${parent}/partitions.csv`]: Buffer.from(tableAt('0x60000')),
    [`${project}/.cargo/config.toml`]: Buffer.from(toml),
    [`${project}/partitions.csv`]: Buffer.from(tableAt('0x40000')),
  };

  // 两个来源同时存在且各自相对路径落到不同布局：无法证明唯一来源，拒绝自动选父表。
  {
    const fs = createFakeFs(filesWithBoth);
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/config-ambiguous');
    assert.match(result.error.message, /multiple|source|config/i);
    assert.equal(calls.length, 0);
  }

  // 只有工程 .cargo/config.toml 时，相对 partitions.csv 必须绑定到工程目录（0x40000），不能取父目录 0x60000。
  {
    const filesProjectOnly = { ...filesWithBoth };
    delete filesProjectOnly[`${parent}/cargo-config.toml`];
    const fs = createFakeFs(filesProjectOnly);
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.offset, '0x40000');
    assert.equal(result.mapping.configName, '.cargo/config.toml');
    assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
  }
});

test('复审4 runner 真实可执行项：echo espflash flash 参数不采信；真实 espflash 可执行路径保留', async () => {
  {
    const toml = `[target.xtensa-esp32s3-none-elf]
runner = "echo espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions.csv --partition-table-offset 0x8000"
`;
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/review-echo-runner',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'flash/config-invalid');
    assert.match(result.error.message, /runner|executable|espflash/i);
    assert.equal(calls.length, 0);
  }
  {
    const toml = `[target.xtensa-esp32s3-none-elf]
runner = "/opt/tools/espflash flash --chip esp32s3 --flash-size 8mb --partition-table partitions.csv --partition-table-offset 0x8000"
`;
    const fixture = createCargoTomlFixture({
      prefix: 'C:/proj/review-real-runner',
      elfSub: 'target/xtensa-esp32s3-none-elf/release/receiver.elf',
      toml,
      extraFiles: {
        'partitions.csv': 'Name,Type,SubType,Offset,Size,Flags\nfactory,app,factory,0x10000,0x100000,\n',
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs: fixture.fs });
    const { tool } = createToolFor({ fs: fixture.fs, runner });
    const result = await tool.execute({
      action: 'plan',
      dryRun: true,
      firmwarePath: fixture.elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.offset, '0x10000');
    assert.equal(calls.filter((entry) => entry.sub === 'elf2image').length, 1);
  }
});

test('复审5 旧清单兼容：非 Cargo 配置不含 cargoTarget 的旧 configSha256 仍可信；篡改签名仍拒绝', async () => {
  const elfBuffer = buildElf();
  const oldConfigSha256 = createHash('sha256').update(JSON.stringify({
    chip: 'esp32s3',
    flashMode: 'dio',
    flashSizeBytes: 4 * 1024 * 1024,
    flashFreq: '80m',
    flashFiles: [
      [0x8000, 'partition-table.csv'],
      [0x9000, 'nvs.bin'],
      [0x10000, 'app.bin'],
    ],
    partitionTable: { file: 'partition-table.csv', offset: null },
    app: null,
    elf2imageOptions: ['--flash_mode', 'dio', '--flash_size', '4MB', '--flash_freq', '80m'],
  })).digest('hex');
  const manifest = {
    chip: 'esp32s3',
    flashMode: 'dio',
    flashSize: '4MB',
    flashFreq: '80m',
    sourceElfSha256: createHash('sha256').update(elfBuffer).digest('hex'),
    imageSha256: createHash('sha256').update(IMAGE).digest('hex'),
    imageSize: IMAGE.length,
    configSha256: oldConfigSha256,
  };
  const prefix = 'C:/proj/build';
  {
    const { fs, elfPath } = createFlasherElfFixture({
      extraFiles: {
        [`${prefix}/app.bin`]: IMAGE,
        [`${prefix}/flash-manifest.json`]: JSON.stringify(manifest),
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool } = createToolFor({ fs, runner });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.conversion.reusedExisting, true, '旧清单签名匹配时复用已有镜像');
    assert.equal(result.conversion.processStarted, false);
    assert.equal(result.conversion.verifiedByManifests.includes('flash-manifest.json'), true);
    assert.equal(result.fingerprint.imageSha256, createHash('sha256').update(IMAGE).digest('hex'));
    assert.equal(calls.some((entry) => entry.sub === 'elf2image'), false);
    assert.equal(calls.filter((entry) => entry.sub === 'write_flash').length, 1);
  }
  {
    const { fs, elfPath } = createFlasherElfFixture({
      extraFiles: {
        [`${prefix}/app.bin`]: IMAGE,
        [`${prefix}/flash-manifest.json`]: JSON.stringify({ ...manifest, configSha256: '0'.repeat(64) }),
      },
    });
    const calls = [];
    const runner = createRunner({ calls, fs });
    const { tool } = createToolFor({ fs, runner, resolveEsptool: async () => null });
    const result = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: elfPath,
      timeoutMs: 5000,
    }, { scope: SCOPE });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, false);
    assert.equal(calls.length, 0, '篡改配置签名的清单不得被采信，也不得回退启动进程');
  }
});
