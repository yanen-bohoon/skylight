import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { actionHarness } from './action-harness.mjs';
import { createHostServices } from '../app/services.mjs';
import {
  adaptEsptoolSubcommandOptions,
  checkEsptoolArgvOrder,
} from '../host/firmware-image.js';

const FIRMWARE = Buffer.from('firmware-image');
const FLASH_SCOPE = Object.freeze({ level: 'project', projectKey: 'test-project' });
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');

const V5_FLASH_ID_OUTPUT = `esptool v5.7.0
Serial port COM7
Connecting...
Connected to ESP32-S3 on COM7:
Chip type:          ESP32-S3 (QFN56) (revision v0.2)
Features:           WiFi, BLE
Crystal frequency:  40MHz
USB mode:           USB-Serial/JTAG
MAC:                cc:68:c7:8d:b4:0c
Manufacturer: ef
Device: 4016
Detected flash size: 8MB
Hard resetting via RTS pin...
`;

const V5_CHIP_ID_OUTPUT = `esptool v5.7.0
Connected to ESP32-S3 on COM7:
Chip type:          ESP32-S3 (QFN56) (revision v0.2)
MAC:                cc:68:c7:8d:b4:0c
Hard resetting via RTS pin...
`;

const V4_CHIP_ID_OUTPUT = `esptool.py v4.14.0
Connecting...
Chip is ESP32-S3 (QFN56) (revision v0.2)
MAC: cc:68:c7:8d:b4:0c
Hard resetting via RTS pin...
`;

const V4_FLASH_ID_OUTPUT = `esptool.py v4.14.0
Chip is ESP32-S3 (QFN56) (revision v0.2)
MAC: cc:68:c7:8d:b4:0c
Detected flash size: 8MB
Hard resetting via RTS pin...
`;

const V5_HELP_OUTPUT = `esptool v5.7.0
Basic commands:
  write-flash
  erase-flash
  flash-id
  chip-id
`;

const V5_SECURE_DOWNLOAD_OUTPUT = `esptool v5.7.0
Connected to ESP32-S3 on COM7:
Chip type:          ESP32-S3 (QFN56) (revision v0.2)
Manufacturer: ef
Device: 4016
Detected flash size: 8MB
Hard resetting via RTS pin...
`;

function v5FlashIdOutputWithMacLines(extraLines) {
  return V5_FLASH_ID_OUTPUT.replace(
    /^MAC:                cc:68:c7:8d:b4:0c$/m,
    extraLines,
  );
}

function streamOutputChunks(text) {
  const chunks = [];
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\n') {
      chunks.push(text.slice(start, index));
      chunks.push('\n');
      start = index + 1;
    }
  }
  if (start < text.length) chunks.push(text.slice(start));
  return chunks;
}

const V5_APP_IMAGE = Buffer.alloc(256, 0x55);
V5_APP_IMAGE[0] = 0xe9;

function buildMinimalEspElf() {
  const ehdrSize = 52;
  const phdrSize = 32;
  const shdrSize = 40;
  const codeOffset = 0x100;
  const codeLen = 64;
  const strOffset = 0x140;
  const shstrtab = Buffer.from('\0.text\0.shstrtab\0');
  const shoff = 0x180;
  const entry = 0x40378000;
  const buf = Buffer.alloc(shoff + shdrSize * 3, 0);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1, 0]).copy(buf, 0);
  buf.writeUInt16LE(2, 16);
  buf.writeUInt16LE(94, 18);
  buf.writeUInt32LE(1, 20);
  buf.writeUInt32LE(entry, 24);
  buf.writeUInt32LE(ehdrSize, 28);
  buf.writeUInt32LE(shoff, 32);
  buf.writeUInt16LE(ehdrSize, 40);
  buf.writeUInt16LE(phdrSize, 42);
  buf.writeUInt16LE(1, 44);
  buf.writeUInt16LE(shdrSize, 46);
  buf.writeUInt16LE(3, 48);
  buf.writeUInt16LE(2, 50);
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
  const s1 = shoff + shdrSize;
  buf.writeUInt32LE(1, s1 + 0);
  buf.writeUInt32LE(1, s1 + 4);
  buf.writeUInt32LE(6, s1 + 8);
  buf.writeUInt32LE(entry, s1 + 12);
  buf.writeUInt32LE(codeOffset, s1 + 16);
  buf.writeUInt32LE(codeLen, s1 + 20);
  buf.writeUInt32LE(4, s1 + 32);
  const s2 = shoff + shdrSize * 2;
  buf.writeUInt32LE(7, s2 + 0);
  buf.writeUInt32LE(3, s2 + 4);
  buf.writeUInt32LE(strOffset, s2 + 16);
  buf.writeUInt32LE(shstrtab.length, s2 + 20);
  buf.writeUInt32LE(1, s2 + 32);
  return buf;
}

async function writeElfProject(dir) {
  const csv = '# Name,Type,SubType,Offset,Size,Flags\n'
    + 'nvs,data,nvs,0x9000,0x6000,\n'
    + 'factory,app,factory,0x10000,1M,\n';
  await nodeFs.writeFile(path.join(dir, 'partition-table.csv'), csv);
  await nodeFs.writeFile(path.join(dir, 'flasher_args.json'), JSON.stringify({
    flash_settings: { flash_mode: 'dio', flash_size: '4MB', flash_freq: '80m' },
    extra_esptool_args: { chip: 'esp32s3' },
    flash_files: { '0x8000': 'partition-table.csv', '0x10000': 'fw.bin' },
    partition_table: 'partition-table.csv',
  }));
  const elfPath = path.join(dir, 'fw.elf');
  await nodeFs.writeFile(elfPath, buildMinimalEspElf());
  return elfPath;
}

function createTool({ version, autoDetect = false, detectFromOutput = false, runner, now = () => 1000, fileSystem, resolveEsptool } = {}) {
  const calls = [];
  const queue = [];
  const defaultRunner = async (command, args) => {
    if (args.includes('version')) return { exitCode: 0, stdout: 'esptool v5.7.0\n5.7.0\n', stderr: '' };
    if (args.includes('--help')) return { exitCode: 0, stdout: V5_HELP_OUTPUT, stderr: '' };
    const sub = ['flash-id', 'chip-id', 'write-flash', 'erase-flash', 'flash_id', 'chip_id', 'write_flash', 'erase_flash']
      .find((name) => args.includes(name)) ?? null;
    if (sub === 'flash-id') return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
    if (sub === 'chip-id') return { exitCode: 0, stdout: V5_CHIP_ID_OUTPUT, stderr: '' };
    if (sub === 'chip_id') return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
    if (sub === 'flash_id') return { exitCode: 0, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
    if (sub === 'write-flash' || sub === 'write_flash') {
      return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
    }
    if (sub === 'erase-flash' || sub === 'erase_flash') return { exitCode: 0, stdout: 'Erasing flash\n', stderr: '' };
    if (queue.length > 0) {
      const next = queue.shift();
      if (next instanceof Error) throw next;
      return next;
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const processRunner = async (command, args, options) => {
    calls.push({ command, args: [...args] });
    if (runner !== undefined) {
      const handled = await runner({ command, args: [...args], options, calls, queue });
      if (handled !== undefined) return handled;
    }
    return await defaultRunner(command, args, options);
  };
  const session = {
    getInfo: () => ({ id: 'session-1', path: 'COM7', baudRate: 115200, stableId: 'USB\\TEST\\STABLE1', state: 'connected', generation: 1 }),
    getIdentity: () => ({ id: 'session-1', path: 'COM7', stableId: 'USB\\TEST\\STABLE1', generation: 1, state: 'connected' }),
  };
  let suspended = false;
  const service = {
    findSerialSession: ({ sessionId, scope } = {}) => {
      if (sessionId !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return session;
    },
    operationBindingOf: (id, { scope } = {}) => {
      if (id !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return { targetDeviceId: 'board-test', channelId: 'session-1:serial', generation: 1 };
    },
    isSuspended: () => suspended,
    appendWorkflowEvent() {},
    async withFlashSuspended(_label, work, { sessionId, identity } = {}) {
      if (sessionId !== 'session-1' || identity?.id !== 'session-1') {
        throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      }
      suspended = true;
      try {
        return await work({
          identity: async () => ({ ...session.getIdentity() }),
          generation: 1,
          output() {},
          event() {},
          markDeviceLost() {},
        });
      } finally {
        suspended = false;
      }
    },
  };
  const esptool = version !== undefined
    ? { command: 'python', args: ['-m', 'esptool'], version, ...(detectFromOutput ? { detectFromOutput: true } : {}) }
    : {
      command: 'python',
      args: ['-m', 'esptool'],
      ...(autoDetect ? { autoDetect: true } : {}),
      ...(detectFromOutput ? { detectFromOutput: true } : {}),
    };
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem: fileSystem ?? {
      async stat(path) {
        if (path !== 'C:\\firmware.bin') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return { isFile: () => true, size: FIRMWARE.length };
      },
      async readFile(path) {
        if (path !== 'C:\\firmware.bin') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return FIRMWARE;
      },
    },
    resolveEsptool: resolveEsptool ?? (async () => esptool),
    now,
  });
  return { tool, calls };
}

function versionedModeRunner(getMode) {
  return async ({ args }) => {
    const sub = ['version', '--help', 'flash-id', 'chip-id', 'write-flash', 'write_flash',
      'erase-flash', 'erase_flash', 'flash_id', 'chip_id']
      .find((name) => args.includes(name)) ?? null;
    const mode = getMode();
    if (sub === 'version') {
      if (mode === 'v5') return { exitCode: 0, stdout: 'esptool v5.7.0\n5.7.0\n', stderr: '' };
      if (mode === 'v4') return { exitCode: 0, stdout: 'esptool.py v4.14.0\n4.14.0\n', stderr: '' };
      return { exitCode: 0, stdout: 'esptool development build\nunknown\n', stderr: '' };
    }
    if (sub === '--help') {
      if (mode === 'v5') return { exitCode: 0, stdout: V5_HELP_OUTPUT, stderr: '' };
      if (mode === 'v4') return { exitCode: 0, stdout: 'esptool.py v4.14.0\nwrite_flash erase_flash flash_id chip_id\n', stderr: '' };
      return { exitCode: 2, stdout: '', stderr: 'unknown command: --help\n' };
    }
    const hyphen = ['flash-id', 'chip-id', 'write-flash', 'erase-flash'].includes(sub);
    if (mode === 'v4' && hyphen) {
      return {
        exitCode: 2,
        stdout: 'esptool.py v4.14.0\n',
        stderr: `usage: esptool [-h]\nesptool: error: invalid choice: '${sub}'\n`,
      };
    }
    if (mode === 'unknown') {
      return { exitCode: 2, stdout: 'esptool development build\n', stderr: `unknown command: '${sub}'\n` };
    }
    if (mode === 'v5') {
      if (sub === 'flash-id') return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
      if (sub === 'chip-id') return { exitCode: 0, stdout: V5_CHIP_ID_OUTPUT, stderr: '' };
      if (sub === 'chip_id') return { exitCode: 0, stdout: V5_CHIP_ID_OUTPUT, stderr: 'Deprecated: use chip-id\n' };
      if (sub === 'flash_id') return { exitCode: 0, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
      if (sub === 'write-flash' || sub === 'write_flash') {
        return { exitCode: 0, stdout: 'Wrote\nHash of data verified.\n', stderr: '' };
      }
      if (sub === 'erase-flash' || sub === 'erase_flash') return { exitCode: 0, stdout: 'Erasing flash\n', stderr: '' };
    }
    if (mode === 'v4') {
      if (sub === 'chip_id') return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
      if (sub === 'flash_id') return { exitCode: 0, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
      if (sub === 'write_flash' || sub === 'erase_flash') return { exitCode: 0, stdout: 'done\n', stderr: '' };
    }
    return undefined;
  };
}

function subcommandsOf(calls) {
  return calls.map((entry) => entry.args.find((token) => [
    'version', '--help', 'flash-id', 'chip-id', 'write-flash', 'erase-flash',
    'flash_id', 'chip_id', 'write_flash', 'erase_flash', 'elf2image',
  ].includes(token)) ?? 'other');
}

test('v5 probe：已识别版本时用单次 flash-id 取芯片/MAC/容量，不省复位也不丢芯片证据', async () => {
  const { tool, calls } = createTool({ version: '5.7.0' });

  const result = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'probe');
  assert.equal(result.chip, 'ESP32-S3');
  assert.equal(result.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(result.flashSize, '8MB');
  assert.equal(result.flashSizeBytes, 8 * 1024 * 1024);
  assert.equal(result.capacitySource, 'flash-id');
  assert.equal(result.capacityVerified, true);
  assert.equal(result.identityVerified, true);
  assert.equal(result.usableForWrite, true);
  assert.equal(result.probeCommands.length, 1);
  assert.deepEqual(result.probeCommands, ['flash-id']);
  assert.equal(result.probeProcesses, 1);
  assert.equal(result.commandStyle, 'v5');
  assert.equal(result.esptoolVersion, '5.7.0');
  assert.deepEqual(result.probeEvidence, {
    singleProcess: true,
    command: 'flash-id',
    identity: { chip: 'ESP32-S3', mac: 'cc:68:c7:8d:b4:0c', baseMac: null },
  });
  assert.deepEqual(calls.map((entry) => entry.args), [
    ['-m', 'esptool', '--port', 'COM7', 'flash-id'],
  ]);
  const allArgs = calls.flatMap((entry) => entry.args);
  assert.equal(allArgs.includes('--after'), false, '不得用 --after 跳过复位换取速度');
  assert.equal(allArgs.includes('--before'), false, '不得用 --before 跳过复位换取速度');
  assert.equal(allArgs.includes('--no-verify'), false, '不得关闭校验');
  assert.equal(allArgs.some((token) => /no-reset/i.test(token)), false, '不得以省复位换取诊断信息丢失');
});

test('v5 能力探测：autoDetect 先离线跑 version，再选新命令并缓存；未验证默认保持旧命令', async () => {
  const detected = createTool({ autoDetect: true });
  const first = await detected.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(subcommandsOf(detected.calls), ['version', 'flash-id']);
  assert.equal(first.commandStyle, 'v5');
  assert.equal(first.verified, undefined);

  const second = await detected.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(subcommandsOf(detected.calls), ['version', 'flash-id', 'flash-id'],
    '同一工具实例内版本能力探测结果应缓存，不重复拉起 version');
  assert.equal(detected.calls.filter((entry) => entry.args.includes('version')).length, 1);

  // 版本命令失败后按 --help 能力探测确认新命令存在，才切到 v5。
  const helpDetected = createTool({
    autoDetect: true,
    runner: async ({ args, calls }) => {
      if (args.includes('version')) return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      if (args.includes('--help')) return { exitCode: 0, stdout: V5_HELP_OUTPUT, stderr: '' };
      const sub = ['flash-id', 'chip-id'].find((name) => args.includes(name));
      if (sub === 'flash-id') return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
      return undefined;
    },
  });
  const helpResult = await helpDetected.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(helpResult.ok, true, JSON.stringify(helpResult));
  assert.equal(helpResult.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(helpDetected.calls), ['version', '--help', 'flash-id']);

  // 未提供版本且未启用自动探测：新命令不得作为默认，仍走旧下划线命令。
  const unknown = createTool();
  const legacy = await unknown.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(legacy.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(unknown.calls), ['chip_id', 'flash_id']);
  assert.equal(unknown.calls.some((entry) => entry.args.includes('flash-id')), false);

  // 自动探测版本命令与 help 都无法证实 v5：仍回退旧命令。
  const fallback = createTool({
    autoDetect: true,
    runner: async ({ args }) => {
      if (args.includes('version')) return { exitCode: 1, stdout: 'not version', stderr: '' };
      if (args.includes('--help')) return { exitCode: 0, stdout: 'usage: legacy-esptool', stderr: '' };
      return undefined;
    },
  });
  const fallbackResult = await fallback.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(fallbackResult.ok, true, JSON.stringify(fallbackResult));
  assert.equal(fallbackResult.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(fallback.calls), ['version', '--help', 'chip_id', 'flash_id']);
});

test('v5 缓存命中优先于 capabilityProbe:false：plan/dry-run/ELF 转换沿用 v5 命令与选项', async (t) => {
  const dir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'flash-v5-cache-'));
  t.after(() => nodeFs.rm(dir, { recursive: true, force: true }));
  const binPath = path.join(dir, 'firmware.bin');
  await nodeFs.writeFile(binPath, FIRMWARE);
  const elfPath = await writeElfProject(dir);
  const { tool, calls } = createTool({
    autoDetect: true,
    fileSystem: nodeFs,
    runner: async ({ args }) => {
      if (args.includes('elf2image')) {
        const outputPath = args[args.indexOf('--output') + 1];
        await nodeFs.writeFile(outputPath, V5_APP_IMAGE);
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return undefined;
    },
  });

  const probed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id']);
  assert.equal(probed.commandStyle, 'v5');

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan', devSessionId: 'session-1', firmwarePath: binPath, offset: '0x10000', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(planned.command.args.includes('write_flash'), false);
  assert.match(planned.commandPreview, /write-flash 0x10000/);
  assert.equal(calls.length, 0, '已缓存能力后 plan 不拉起探测或写入进程');

  calls.length = 0;
  const dryBin = await tool.execute({
    action: 'flash', dryRun: true, devSessionId: 'session-1', firmwarePath: binPath, offset: '0x10000',
  }, { scope: FLASH_SCOPE });
  assert.equal(dryBin.ok, true, JSON.stringify(dryBin));
  assert.equal(dryBin.action, 'plan');
  assert.equal(dryBin.command.args.includes('write-flash'), true);
  assert.equal(calls.length, 0, '已缓存能力后 dry-run 不拉起探测或写入进程');

  calls.length = 0;
  const dryElf = await tool.execute({
    action: 'flash', dryRun: true, devSessionId: 'session-1', firmwarePath: elfPath,
  }, { scope: FLASH_SCOPE });
  assert.equal(dryElf.ok, true, JSON.stringify(dryElf));
  const elfCall = calls.find((entry) => entry.args.includes('elf2image'));
  assert.ok(elfCall, 'ELF dry-run 应触发离线转换');
  const elfTail = elfCall.args.slice(elfCall.args.indexOf('elf2image') + 1);
  assert.equal(elfTail.includes('--flash-mode'), true);
  assert.equal(elfTail.includes('--flash-size'), true);
  assert.equal(elfTail.includes('--flash-freq'), true);
  assert.equal(elfTail.includes('--flash_mode'), false);
  assert.equal(elfTail.includes('--flash_size'), false);
  assert.equal(elfTail.includes('--flash_freq'), false);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false,
    '缓存命中后 ELF 转换不再重新探测 version');
});

test('v5 输出观察：默认不额外探测，从真实输出观察到 v5 后缓存并升级后续连接', async () => {
  const { tool, calls } = createTool({
    detectFromOutput: true,
    runner: async ({ args }) => {
      if (args.includes('chip_id')) return { exitCode: 0, stdout: V5_CHIP_ID_OUTPUT, stderr: '' };
      if (args.includes('flash_id')) return { exitCode: 0, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
      return undefined;
    },
  });

  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false);

  const second = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id', 'flash-id']);
  assert.equal(second.commandStyle, 'v5');
  assert.equal(second.esptoolVersion, '5.7.0');
  assert.equal(second.probeProcesses, 1);
  assert.deepEqual(second.probeCommands, ['flash-id']);
  assert.equal(second.capacitySource, 'flash-id');
});

test('能力缓存失效：autoDetect 同键 v5→v4 换版后当前 probe 不重试，下一次独立操作重新识别并回退旧命令', async () => {
  const state = { mode: 'v5' };
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: versionedModeRunner(() => state.mode),
  });
  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id']);

  state.mode = 'v4';
  calls.length = 0;
  const failed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/probe-failed');
  assert.deepEqual(subcommandsOf(calls), ['flash-id'],
    '当前 probe 只按已缓存 v5 执行一次，不得自动重试旧命令也不得重新探测版本');
  assert.equal(calls.some((entry) => entry.args.includes('version')), false);

  // 明确 invalid choice 诊断后缓存失效：plan 不再生成过期的 write-flash。
  calls.length = 0;
  const plannedAfterFailure = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(plannedAfterFailure.ok, true, JSON.stringify(plannedAfterFailure));
  assert.equal(plannedAfterFailure.command.args.includes('write_flash'), true);
  assert.equal(plannedAfterFailure.command.args.includes('write-flash'), false);
  assert.equal(calls.length, 0);

  calls.length = 0;
  const recovered = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.commandStyle, 'legacy');
  assert.equal(recovered.esptoolVersion, '4.14.0');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id'],
    '失败输出里的 v4 独立横幅已把缓存更新为 legacy，下一次操作直接复用');
  assert.equal(calls.some((entry) => entry.args.includes('flash-id')), false);
});

test('能力缓存失效：detectFromOutput 同键 v5→v4 换版后失效缓存，当前 probe 不重试且 plan 回退旧命令', async () => {
  const state = { mode: 'v5' };
  const { tool, calls } = createTool({
    detectFromOutput: true,
    runner: versionedModeRunner(() => state.mode),
  });
  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);

  const cached = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(cached.ok, true, JSON.stringify(cached));
  assert.equal(cached.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id', 'flash-id']);

  state.mode = 'v4';
  calls.length = 0;
  const failed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/probe-failed');
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false);

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write_flash'), true);
  assert.equal(planned.command.args.includes('write-flash'), false);
  assert.equal(calls.length, 0, '失效后 plan 不得拉起探测进程');

  const recovered = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
});

test('能力缓存失效：autoDetect 同键 v5→未知版本诊断后下一次独立操作重新探测，不沿用 v5 命令', async () => {
  const state = { mode: 'v5' };
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: versionedModeRunner(() => state.mode),
  });
  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(calls.filter((entry) => entry.args.includes('version')).length, 1);

  state.mode = 'unknown';
  calls.length = 0;
  const failed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/probe-failed');
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);
  assert.equal(calls.filter((entry) => entry.args.includes('version')).length, 0,
    '当前 probe 不得在同一操作内重新探测或重试');

  calls.length = 0;
  const retried = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(retried.ok, false);
  assert.deepEqual(subcommandsOf(calls), ['version', '--help', 'chip_id']);
  assert.equal(calls.some((entry) => entry.args.includes('flash-id')), false);
  assert.equal(calls.some((entry) => entry.args.includes('version')), true);

  calls.length = 0;
  await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.deepEqual(subcommandsOf(calls), ['version', '--help', 'chip_id'],
    '未知工具诊断后仍保持失效，不粘住任何旧 v5 能力');
});

test('能力缓存更新：autoDetect 同键 legacy→v5 观察到新版后更新缓存，下一次独立操作切到 v5 命令', async () => {
  const state = { mode: 'v4' };
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: versionedModeRunner(() => state.mode),
  });
  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.commandStyle, 'legacy');
  assert.equal(first.esptoolVersion, '4.14.0');
  assert.deepEqual(subcommandsOf(calls), ['version', 'chip_id', 'flash_id']);

  state.mode = 'v5';
  calls.length = 0;
  const transitioning = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(transitioning.ok, true, JSON.stringify(transitioning));
  assert.equal(transitioning.commandStyle, 'legacy', '当前操作保持已选命令，不在中途切换');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);

  calls.length = 0;
  const upgraded = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
  assert.equal(upgraded.commandStyle, 'v5');
  assert.equal(upgraded.esptoolVersion, '5.7.0');
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false,
    '已从输出观察到 v5 后直接复用更新后的缓存，不重复探测版本');

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(planned.command.args.includes('write_flash'), false);
  assert.equal(calls.length, 0);
});

test('能力缓存与显式配置：显式 version/commandStyle 继续优先，换版证据同步更新既有缓存', async () => {
  const state = { mode: 'v5' };
  let configMode = 'auto';
  const { tool, calls } = createTool({
    runner: versionedModeRunner(() => state.mode),
    resolveEsptool: async () => {
      const base = { command: 'python', args: ['-m', 'esptool'] };
      if (configMode === 'auto') return { ...base, autoDetect: true };
      if (configMode === 'explicit-version') {
        return { ...base, version: state.mode === 'v5' ? '5.7.0' : '4.14.0' };
      }
      return { ...base, commandStyle: state.mode === 'v5' ? 'v5' : 'legacy' };
    },
  });
  const detected = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(detected.ok, true, JSON.stringify(detected));
  assert.equal(detected.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id']);

  // 显式 version 优先于既有 v5 缓存，且不拉起版本探测。
  state.mode = 'v4';
  configMode = 'explicit-version';
  calls.length = 0;
  const explicitVersion = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(explicitVersion.ok, true, JSON.stringify(explicitVersion));
  assert.equal(explicitVersion.commandStyle, 'legacy');
  assert.equal(explicitVersion.esptoolVersion, '4.14.0');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);

  // 显式 commandStyle 同样优先，且观察到 v4 后旧 v5 缓存已更新为 legacy。
  configMode = 'explicit-style';
  calls.length = 0;
  const explicitStyle = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(explicitStyle.ok, true, JSON.stringify(explicitStyle));
  assert.equal(explicitStyle.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);

  configMode = 'auto';
  calls.length = 0;
  const autoAfterExplicit = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(autoAfterExplicit.ok, true, JSON.stringify(autoAfterExplicit));
  assert.equal(autoAfterExplicit.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false,
    '显式探测已把缓存更新为 legacy，切回 auto 不应复活旧 v5 缓存');
});

test('能力缓存失效：当前烧录/擦除遇到明确不支持命令时不自动重试，后续独立操作恢复', async () => {
  const flashState = { mode: 'v5' };
  const flash = createTool({
    autoDetect: true,
    runner: versionedModeRunner(() => flashState.mode),
  });
  const flashProbed = await flash.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(flashProbed.ok, true, JSON.stringify(flashProbed));

  flashState.mode = 'v4';
  flash.calls.length = 0;
  const failedFlash = await flash.tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(failedFlash.ok, false);
  assert.equal(failedFlash.error.code, 'flash/probe-failed');
  assert.equal(failedFlash.executed, false);
  assert.deepEqual(subcommandsOf(flash.calls), ['flash-id'],
    '当前烧录失败后不得自动重试 legacy 探测或写入');

  flash.calls.length = 0;
  const recoveredProbe = await flash.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(recoveredProbe.ok, true, JSON.stringify(recoveredProbe));
  assert.equal(recoveredProbe.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(flash.calls), ['chip_id', 'flash_id']);

  const eraseState = { mode: 'v5' };
  const erase = createTool({
    autoDetect: true,
    runner: versionedModeRunner(() => eraseState.mode),
  });
  const eraseProbed = await erase.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(eraseProbed.ok, true, JSON.stringify(eraseProbed));

  eraseState.mode = 'v4';
  erase.calls.length = 0;
  const failedErase = await erase.tool.execute({
    action: 'erase', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(failedErase.ok, false);
  assert.deepEqual(subcommandsOf(erase.calls), ['erase-flash'],
    '当前擦除遇到 invalid choice 只返回失败一次，不自动重试 erase_flash');

  erase.calls.length = 0;
  const recoveredEraseProbe = await erase.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(recoveredEraseProbe.ok, true, JSON.stringify(recoveredEraseProbe));
  assert.equal(recoveredEraseProbe.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(erase.calls), ['chip_id', 'flash_id']);
});

test('能力缓存：detectFromOutput 首次 probe 失败输出含 v5 独立横幅时仍升级缓存而非被诊断挡住', async () => {
  const { tool, calls } = createTool({
    detectFromOutput: true,
    runner: async ({ args }) => {
      if (args.includes('chip_id')) {
        return {
          exitCode: 2,
          stdout: V5_CHIP_ID_OUTPUT,
          stderr: "usage: esptool [-h] ...\nesptool: error: invalid choice: 'chip_id' (choose from 'flash-id')\n",
        };
      }
      if (args.includes('flash-id')) return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
      return undefined;
    },
  });

  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, false);
  assert.equal(first.error.code, 'flash/probe-failed');
  assert.deepEqual(subcommandsOf(calls), ['chip_id'],
    '当前失败只执行一次已选旧命令，不自动重试 flash-id');

  calls.length = 0;
  const second = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['flash-id'],
    '失败输出里的 v5 独立横幅应已把默认观察路径升级为 v5');

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(planned.command.args.includes('write_flash'), false);
  assert.equal(calls.length, 0);
});

test('能力缓存失效：v5 缓存遇到无横幅的泛化失败或子命令不支持诊断后失效，带 v5 横幅的普通失败保持缓存', async () => {
  const state = { failOutput: null, bannerFailure: false };
  const baseRunner = versionedModeRunner(() => 'v5');
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async (context) => {
      if (context.args.includes('flash-id') && state.failOutput !== null) {
        return { exitCode: 2, stdout: '', stderr: state.failOutput };
      }
      if (context.args.includes('flash-id') && state.bannerFailure) {
        return {
          exitCode: 1,
          stdout: V5_FLASH_ID_OUTPUT,
          stderr: 'A fatal error occurred: Failed to connect\n',
        };
      }
      return await baseRunner(context);
    },
  });
  const initial = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.commandStyle, 'v5');

  for (const failOutput of [
    'tool backend unavailable\n',
    "error: unsupported command 'flash-id'\n",
    "error: command not found 'flash-id'\n",
    "'flash-id' is not supported\n",
  ]) {
    state.failOutput = failOutput;
    calls.length = 0;
    const failed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(failed.ok, false, failOutput);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], `当前失败不得重试: ${failOutput}`);

    calls.length = 0;
    const planned = await tool.execute({
      action: 'plan',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    assert.equal(planned.command.args.includes('write_flash'), true, failOutput);
    assert.equal(calls.length, 0);

    state.failOutput = null;
    calls.length = 0;
    const recovered = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.commandStyle, 'v5');
    assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id'],
      `无横幅失败应失效缓存并在下一次独立操作重新探测: ${failOutput}`);
  }

  state.bannerFailure = true;
  calls.length = 0;
  const bannerFailed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(bannerFailed.ok, false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  calls.length = 0;
  const plannedAfterBannerFailure = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(plannedAfterBannerFailure.ok, true, JSON.stringify(plannedAfterBannerFailure));
  assert.equal(plannedAfterBannerFailure.command.args.includes('write-flash'), true,
    '带正向 v5 独立横幅的普通串口失败不得失效缓存');
  assert.equal(calls.length, 0);

  state.bannerFailure = false;
  calls.length = 0;
  const reused = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(reused.ok, true, JSON.stringify(reused));
  assert.deepEqual(subcommandsOf(calls), ['flash-id'], '缓存保持 v5，不重新探测 version');
});

test('能力缓存：只认行首独立版本横幅，包装器提示不降级，多冲突横幅失效缓存', async () => {
  const state = { output: null };
  const baseRunner = versionedModeRunner(() => 'v5');
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async (context) => {
      if (context.args.includes('flash-id') && state.output !== null) {
        return { exitCode: 0, stdout: state.output, stderr: '' };
      }
      return await baseRunner(context);
    },
  });
  const initial = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.commandStyle, 'v5');

  state.output = `compat note: esptool.py v4.14.0 syntax is translated by wrapper\n${V5_FLASH_ID_OUTPUT}`;
  calls.length = 0;
  const wrapped = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(wrapped.ok, true, JSON.stringify(wrapped));
  assert.equal(wrapped.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true,
    '包装器提示里的嵌入式旧版本串不得把 v5 缓存降级为 legacy');
  assert.equal(calls.length, 0);

  state.output = `esptool.py v4.14.0\n${V5_FLASH_ID_OUTPUT}`;
  calls.length = 0;
  const conflicted = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(conflicted.ok, true, JSON.stringify(conflicted));
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  state.output = null;
  calls.length = 0;
  const reidentified = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(reidentified.ok, true, JSON.stringify(reidentified));
  assert.equal(reidentified.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id'],
    '多冲突独立横幅应失效缓存，下一次独立操作重新探测能力');
});

test('能力缓存：选项错误不使 v5 缓存失效，同风格横幅加子命令诊断才失效', async () => {
  const state = { flashId: null };
  const baseRunner = versionedModeRunner(() => 'v5');
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async (context) => {
      if (context.args.includes('flash-id') && state.flashId !== null) return state.flashId;
      return await baseRunner(context);
    },
  });
  const initial = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(initial.ok, true, JSON.stringify(initial));

  for (const optionError of [
    "Error: No such option '--bogus' for command 'flash-id'\n",
    "Usage: esptool [OPTIONS] COMMAND [ARGS]...\n  write-flash  Write flash\nTry 'esptool --help' for help.\n\nError: No such option '--no-verify'.\n",
  ]) {
    state.flashId = { exitCode: 2, stdout: '', stderr: optionError };
    calls.length = 0;
    const failed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(failed.ok, false);
    assert.deepEqual(subcommandsOf(calls), ['flash-id']);

    calls.length = 0;
    const planned = await tool.execute({
      action: 'plan',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    assert.equal(planned.command.args.includes('write-flash'), true,
      `选项错误不得作为能力失效依据: ${optionError.trim()}`);
    assert.equal(calls.length, 0);
  }

  state.flashId = {
    exitCode: 2,
    stdout: V5_FLASH_ID_OUTPUT,
    stderr: "unknown command: 'flash-id'\n",
  };
  calls.length = 0;
  const unsupported = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(unsupported.ok, false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  calls.length = 0;
  const plannedAfterUnsupported = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(plannedAfterUnsupported.ok, true, JSON.stringify(plannedAfterUnsupported));
  assert.equal(plannedAfterUnsupported.command.args.includes('write_flash'), true,
    '同风格横幅下确有不支持所选子命令诊断时才失效 v5 缓存');
  assert.equal(calls.length, 0);

  state.flashId = null;
  calls.length = 0;
  const recovered = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['version', 'flash-id']);
});

test('能力缓存更新：同一 probe 第二个子命令的独立新版横幅仍立即升级缓存', async () => {
  const state = { mode: 'v4' };
  const baseRunner = versionedModeRunner(() => state.mode);
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async (context) => {
      if (state.mode === 'v5') {
        if (context.args.includes('chip_id')) return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
        if (context.args.includes('flash_id')) {
          return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: 'Deprecated: use flash-id\n' };
        }
        if (context.args.includes('flash-id')) return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
      }
      return await baseRunner(context);
    },
  });
  const initial = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(calls), ['version', 'chip_id', 'flash_id']);

  state.mode = 'v5';
  calls.length = 0;
  const transitioning = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(transitioning.ok, true, JSON.stringify(transitioning));
  assert.equal(transitioning.commandStyle, 'legacy');
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id'],
    '首个 chip_id 输出仍是旧横幅，不得屏蔽第二个 flash_id 的独立 v5 横幅');

  calls.length = 0;
  const upgraded = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
  assert.equal(upgraded.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(calls), ['flash-id'],
    '同一 probe 第二个子命令的 v5 横幅应立即升级缓存，不推迟一次完整操作');
  assert.equal(calls.some((entry) => entry.args.includes('version')), false);
});

test('能力缓存：version 失败后 --help 确认 v5，后续同风格横幅回填 esptoolVersion', async () => {
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async ({ args }) => {
      if (args.includes('version')) return { exitCode: 1, stdout: 'not version', stderr: '' };
      if (args.includes('--help')) return { exitCode: 0, stdout: V5_HELP_OUTPUT, stderr: '' };
      if (args.includes('flash-id')) return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
      return undefined;
    },
  });
  const first = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.commandStyle, 'v5');
  assert.equal(first.esptoolVersion, undefined);
  assert.deepEqual(subcommandsOf(calls), ['version', '--help', 'flash-id']);

  calls.length = 0;
  const second = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.commandStyle, 'v5');
  assert.equal(second.esptoolVersion, '5.7.0');
  assert.deepEqual(subcommandsOf(calls), ['flash-id'],
    'version 为 null 的 v5 缓存应由后续同风格横幅回填版本并继续复用');

  calls.length = 0;
  const planned = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(calls.length, 0);
});

test('能力识别：官方 dev/pre-release 版本写法在横幅、version 探测与显式配置下均识别为 v5', async () => {
  const devVersion = '5.0.dev0';
  const devBanner = `esptool v${devVersion}`;
  const devFlashIdOutput = V5_FLASH_ID_OUTPUT.replace('esptool v5.7.0', devBanner);
  const devChipIdOutput = V5_CHIP_ID_OUTPUT.replace('esptool v5.7.0', devBanner);

  const detect = createTool({
    detectFromOutput: true,
    runner: async ({ args }) => {
      if (args.includes('chip_id')) return { exitCode: 0, stdout: devChipIdOutput, stderr: '' };
      if (args.includes('flash_id')) return { exitCode: 0, stdout: devFlashIdOutput, stderr: '' };
      if (args.includes('flash-id')) return { exitCode: 0, stdout: devFlashIdOutput, stderr: '' };
      return undefined;
    },
  });
  const detected = await detect.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(detected.ok, true, JSON.stringify(detected));
  assert.deepEqual(subcommandsOf(detect.calls), ['chip_id', 'flash_id']);

  detect.calls.length = 0;
  const upgraded = await detect.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
  assert.equal(upgraded.commandStyle, 'v5');
  assert.equal(upgraded.esptoolVersion, devVersion);
  assert.deepEqual(subcommandsOf(detect.calls), ['flash-id']);

  detect.calls.length = 0;
  const detectPlan = await detect.tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(detectPlan.ok, true, JSON.stringify(detectPlan));
  assert.equal(detectPlan.command.args.includes('write-flash'), true);
  assert.equal(detectPlan.command.args.includes('write_flash'), false);
  assert.equal(detect.calls.length, 0);

  const autoState = { failure: null };
  const auto = createTool({
    autoDetect: true,
    runner: async ({ args }) => {
      if (args.includes('version')) return { exitCode: 0, stdout: `${devBanner}\n${devVersion}\n`, stderr: '' };
      if (args.includes('flash-id') && autoState.failure !== null) return autoState.failure;
      if (args.includes('flash-id')) return { exitCode: 0, stdout: devFlashIdOutput, stderr: '' };
      return undefined;
    },
  });
  const probed = await auto.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.commandStyle, 'v5');
  assert.equal(probed.esptoolVersion, devVersion);
  assert.deepEqual(subcommandsOf(auto.calls), ['version', 'flash-id']);

  auto.calls.length = 0;
  const autoReused = await auto.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(autoReused.ok, true, JSON.stringify(autoReused));
  assert.equal(autoReused.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(auto.calls), ['flash-id'],
    'dev 版本确认后的 v5 能力应缓存复用，不在普通失败后反复重探');

  autoState.failure = {
    exitCode: 1,
    stdout: devFlashIdOutput,
    stderr: 'A fatal error occurred: Failed to connect\n',
  };
  auto.calls.length = 0;
  const portFailed = await auto.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(portFailed.ok, false);
  assert.deepEqual(subcommandsOf(auto.calls), ['flash-id']);

  auto.calls.length = 0;
  const planAfterPortFailure = await auto.tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planAfterPortFailure.ok, true, JSON.stringify(planAfterPortFailure));
  assert.equal(planAfterPortFailure.command.args.includes('write-flash'), true,
    'dev 版本横幅确认的普通串口失败不得清空 v5 缓存');
  assert.equal(auto.calls.length, 0);

  autoState.failure = null;
  auto.calls.length = 0;
  const autoRecovered = await auto.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(autoRecovered.ok, true, JSON.stringify(autoRecovered));
  assert.equal(autoRecovered.commandStyle, 'v5');
  assert.deepEqual(subcommandsOf(auto.calls), ['flash-id'],
    '普通失败后继续复用 dev 版本 v5 缓存，不重跑 version/--help/flash-id 探测链');

  for (const [version, expected] of [
    ['5.0.dev0', '5.0.dev0'],
    ['5.0.0.dev0', '5.0.0.dev0'],
    ['5.0rc1', '5.0rc1'],
    ['5.0.0.post1', '5.0.0.post1'],
    ['v5.0.dev0', '5.0.dev0'],
    ['esptool v5.0.dev0', '5.0.dev0'],
  ]) {
    const explicit = createTool({ version });
    const result = await explicit.tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(result.ok, true, `${version}: ${JSON.stringify(result)}`);
    assert.equal(result.commandStyle, 'v5', version);
    assert.equal(result.esptoolVersion, expected, version);
    assert.deepEqual(subcommandsOf(explicit.calls), ['flash-id'], version);
  }
});

test('能力识别：本地版本标量合法分段识别为 v5，空分段不视为有效版本或横幅', async () => {
  for (const [version, expected] of [
    ['5.7.0', '5.7.0'],
    ['5.0.0+foo', '5.0.0+foo'],
    ['5.0.0+foo.bar', '5.0.0+foo.bar'],
    ['5.0.0+build-1.2', '5.0.0+build-1.2'],
    ['5.0.0.dev0+foo.bar', '5.0.0.dev0+foo.bar'],
    ['5.0.0-rc1+build.1', '5.0.0-rc1+build.1'],
    ['esptool v5.0.0+foo.bar', '5.0.0+foo.bar'],
  ]) {
    const explicit = createTool({ version });
    const result = await explicit.tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(result.ok, true, `${version}: ${JSON.stringify(result)}`);
    assert.equal(result.commandStyle, 'v5', version);
    assert.equal(result.esptoolVersion, expected, version);
    assert.deepEqual(subcommandsOf(explicit.calls), ['flash-id'], version);
  }

  const validBanner = '5.0.0+foo.bar';
  const validChipIdOutput = V5_CHIP_ID_OUTPUT.replace('esptool v5.7.0', `esptool v${validBanner}`);
  const validOutput = V5_FLASH_ID_OUTPUT.replace('esptool v5.7.0', `esptool v${validBanner}`);
  const validDetect = createTool({
    detectFromOutput: true,
    runner: async ({ args }) => {
      if (args.includes('chip_id')) return { exitCode: 0, stdout: validChipIdOutput, stderr: '' };
      if (args.includes('flash_id')) return { exitCode: 0, stdout: validOutput, stderr: '' };
      if (args.includes('flash-id')) return { exitCode: 0, stdout: validOutput, stderr: '' };
      return undefined;
    },
  });
  const validFirst = await validDetect.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(validFirst.ok, true, JSON.stringify(validFirst));
  assert.deepEqual(subcommandsOf(validDetect.calls), ['chip_id', 'flash_id']);

  validDetect.calls.length = 0;
  const validSecond = await validDetect.tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(validSecond.ok, true, JSON.stringify(validSecond));
  assert.equal(validSecond.commandStyle, 'v5');
  assert.equal(validSecond.esptoolVersion, validBanner);
  assert.deepEqual(subcommandsOf(validDetect.calls), ['flash-id']);

  for (const invalid of [
    '5.0.0+.',
    '5.0.0+foo..bar',
    '5.0.0+.foo',
    '5.0.0+foo.',
    '5.0.0+foo...bar',
    '5.0.0+foo-',
    '5.0.0+foo--bar',
    '5.0.0+-',
    '5.0.0+-foo',
    '5.0.0+foo.-bar',
    '5.0.0+foo-.bar',
  ]) {
    for (const version of [invalid, `esptool v${invalid}`]) {
      const explicit = createTool({ version });
      const result = await explicit.tool.execute({
        action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
      }, { scope: FLASH_SCOPE });
      assert.equal(result.ok, true, `${version}: ${JSON.stringify(result)}`);
      assert.equal(result.commandStyle, 'legacy', version);
      assert.equal(result.esptoolVersion, undefined, version);
      assert.deepEqual(subcommandsOf(explicit.calls), ['chip_id', 'flash_id'], version);
    }

    const invalidBanner = V5_CHIP_ID_OUTPUT.replace('esptool v5.7.0', `esptool v${invalid}`);
    const invalidFlashIdOutput = V5_FLASH_ID_OUTPUT.replace('esptool v5.7.0', `esptool v${invalid}`);
    const invalidDetect = createTool({
      detectFromOutput: true,
      runner: async ({ args }) => {
        if (args.includes('chip_id')) {
          return { exitCode: 0, stdout: invalidBanner, stderr: '' };
        }
        if (args.includes('flash_id')) {
          return { exitCode: 0, stdout: invalidFlashIdOutput, stderr: '' };
        }
        if (args.includes('flash-id')) {
          return { exitCode: 0, stdout: invalidFlashIdOutput, stderr: '' };
        }
        return undefined;
      },
    });
    const first = await invalidDetect.tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(first.ok, true, `${invalid}: ${JSON.stringify(first)}`);
    assert.deepEqual(subcommandsOf(invalidDetect.calls), ['chip_id', 'flash_id'], invalid);

    invalidDetect.calls.length = 0;
    const second = await invalidDetect.tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(second.ok, true, `${invalid}: ${JSON.stringify(second)}`);
    assert.equal(second.commandStyle, 'legacy', invalid);
    assert.equal(second.esptoolVersion, undefined, invalid);
    assert.deepEqual(subcommandsOf(invalidDetect.calls), ['chip_id', 'flash_id'],
      `${invalid} 横幅不得让下次 probe 改用 flash-id`);
  }
});

test('能力缓存：timeout/aborted 等非能力失败不失效已确认 v5 缓存', async () => {
  const state = { failure: null };
  const baseRunner = versionedModeRunner(() => 'v5');
  const { tool, calls } = createTool({
    autoDetect: true,
    runner: async (context) => {
      if (context.args.includes('flash-id') && state.failure !== null) return state.failure;
      return await baseRunner(context);
    },
  });
  const initial = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(initial.ok, true, JSON.stringify(initial));
  assert.equal(initial.commandStyle, 'v5');

  for (const failure of [
    { exitCode: null, stdout: 'Connecting...\n', stderr: 'timed out\n', timedOut: true },
    { exitCode: 1, stdout: 'Connecting...\n', stderr: 'timed out\n', timedOut: true },
    { exitCode: 2, stdout: '', stderr: "unknown command: 'flash-id'\n", timedOut: true },
    { exitCode: null, stdout: 'Connecting...\n', stderr: 'aborted\n', aborted: true },
    { exitCode: 1, stdout: '', stderr: 'aborted\n', aborted: true },
  ]) {
    state.failure = failure;
    calls.length = 0;
    const failed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(failed.ok, false);
    assert.deepEqual(subcommandsOf(calls), ['flash-id']);

    calls.length = 0;
    const planned = await tool.execute({
      action: 'plan',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(planned.ok, true, JSON.stringify(planned));
    assert.equal(planned.command.args.includes('write-flash'), true,
      'timeout/aborted 后已确认的 v5 缓存不得降级为 legacy');
    assert.equal(calls.length, 0);

    state.failure = null;
    calls.length = 0;
    const reused = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(reused.ok, true, JSON.stringify(reused));
    assert.equal(reused.commandStyle, 'v5');
    assert.deepEqual(subcommandsOf(calls), ['flash-id'],
      'timeout/aborted 后下一次操作继续复用 v5 缓存，不重跑 version/--help');
  }
});

test('v5 flash：单次 flash-id 探测后 write-flash，保留写前容量/写后校验与失败结局证据', async () => {
  const { tool, calls } = createTool({ version: '5.7.0' });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'flash');
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.outcome, 'succeeded');
  assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash']);
  const writeCall = calls.find((entry) => entry.args.includes('write-flash'));
  const writeIndex = writeCall.args.indexOf('write-flash');
  assert.equal(writeCall.args[writeIndex + 1], '0x10000');
  assert.equal(writeCall.args[writeIndex + 2].endsWith('.bin'), true);
  assert.equal(writeCall.args.includes('--no-verify'), false);
  assert.equal(writeCall.args.includes('--trust-flash-content'), false);
  assert.equal(result.plan.command.args.includes('write-flash'), true);
  assert.equal(result.plan.commandPreview.includes('write-flash'), true);
  assert.equal(result.probe.chip, 'ESP32-S3');
  assert.equal(result.probe.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(result.probe.flashSize, '8MB');
  assert.equal(result.probe.capacityVerified, true);
  assert.equal(result.probe.identityVerified, true);
  assert.deepEqual(result.probe.probeCommands, ['flash-id']);
  assert.equal(result.probe.probeProcesses, 1);

  // 写失败：退出码、输出、校验结局、探测证据都保留，且不自动重试。
  const failing = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('write-flash')) {
        return { exitCode: 1, stdout: 'partial write\n', stderr: 'Hash mismatch\n', timedOut: false, aborted: false };
      }
      return undefined;
    },
  });
  const failed = await failing.tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/write-failed');
  assert.equal(failed.executed, true);
  assert.equal(failed.exitCode, 1);
  assert.equal(failed.verification, 'failed');
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.stdout, 'partial write\n');
  assert.equal(failed.stderr, 'Hash mismatch\n');
  assert.equal(failed.probe.chip, 'ESP32-S3');
  assert.equal(failed.probe.probeProcesses, 1);
  assert.deepEqual(failed.retry, { auto: false });
  assert.equal(failing.calls.filter((entry) => entry.args.includes('write-flash')).length, 1);
});

test('v5 flash/flash-id 失败与身份缺失：保留失败结局证据并零写入', async () => {
  // 探测进程失败：只跑一次 flash-id，零 write-flash，保留 stdout/stderr/执行轴与耗时证据。
  const probeFailed = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('flash-id')) {
        return { exitCode: 1, stdout: 'Connecting...\n', stderr: 'A fatal error occurred: packet corrupted\n', timedOut: false, aborted: false };
      }
      return undefined;
    },
  });
  const failed = await probeFailed.tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'flash/probe-failed');
  assert.equal(failed.executed, false);
  assert.equal(failed.outcome, 'not-executed');
  assert.equal(failed.stdout, 'Connecting...\n');
  assert.equal(failed.stderr, 'A fatal error occurred: packet corrupted\n');
  assert.deepEqual(failed.probeCommands, ['flash-id']);
  assert.equal(failed.probeProcesses, 1);
  assert.equal(typeof failed.probeDurationMs, 'number');
  assert.deepEqual(subcommandsOf(probeFailed.calls), ['flash-id']);

  // 单次 flash-id 没有芯片识别字段：容量不可授权写入，零 write-flash。
  const noIdentity = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('flash-id')) {
        return { exitCode: 0, stdout: 'Manufacturer: ef\nDetected flash size: 8MB\n', stderr: '' };
      }
      return undefined;
    },
  });
  const unverified = await noIdentity.tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.error.code, 'flash/capacity-unverified');
  assert.equal(unverified.error.details.probe.identityVerified, false);
  assert.equal(unverified.executed, false);
  assert.equal(noIdentity.calls.some((entry) => entry.args.includes('write-flash')), false);
  assert.deepEqual(subcommandsOf(noIdentity.calls), ['flash-id']);
});

test('v5 secure download 缺 MAC：单连接探测可展示芯片/容量但身份未验证，写入有界拒绝', async () => {
  const { tool, calls } = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('flash-id')) return { exitCode: 0, stdout: V5_SECURE_DOWNLOAD_OUTPUT, stderr: '' };
      return undefined;
    },
  });
  const probed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.chip, 'ESP32-S3');
  assert.equal(probed.mac, null);
  assert.equal(probed.flashSize, '8MB');
  assert.equal(probed.flashSizeBytes, 8 * 1024 * 1024);
  assert.equal(probed.identityVerified, false);
  assert.equal(probed.capacityVerified, false);
  assert.equal(probed.usableForWrite, false);
  assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified');
  assert.deepEqual(probed.probeEvidence.missing, ['mac']);
  assert.equal(probed.probeProcesses, 1);

  calls.length = 0;
  const blocked = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/capacity-unverified');
  assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified');
  assert.equal(blocked.error.details.probe.identityVerified, false);
  assert.equal(blocked.error.details.probe.capacityVerified, false);
  assert.equal(blocked.executed, false);
  assert.equal(blocked.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);
});

test('非标准 MAC 矩阵：截断/7 字节/非法尾部/非十六进制均不视为有效身份并零写入', async () => {
  const cases = [
    { name: '7-byte MAC', lines: 'MAC: cc:68:c7:8d:b4:0c:de', missing: ['mac'] },
    { name: 'invalid-tail MAC', lines: 'MAC: cc:68:c7:8d:b4:0cg', missing: ['mac'] },
    { name: 'truncated MAC', lines: 'MAC: cc:68:c7:8d:b4', missing: ['mac'] },
    { name: 'non-hex MAC', lines: 'MAC: cc:68:c7:8d:b4:gg', missing: ['mac'] },
    { name: 'empty MAC', lines: 'MAC: ', missing: ['mac'] },
    {
      name: 'valid BASE MAC plus empty MAC',
      lines: 'MAC: \nBASE MAC: cc:68:c7:8d:b4:0c',
      missing: ['mac'],
    },
    {
      name: 'valid BASE MAC plus bare empty MAC label',
      lines: 'MAC:\nBASE MAC: cc:68:c7:8d:b4:0c',
      missing: ['mac'],
    },
    {
      name: 'valid MAC plus empty BASE MAC',
      lines: 'MAC: cc:68:c7:8d:b4:0c\nBASE MAC: ',
      missing: ['base-mac'],
    },
    { name: '7-byte BASE MAC', lines: 'BASE MAC: cc:68:c7:8d:b4:0c:de', missing: ['base-mac'] },
    { name: 'invalid-tail BASE MAC', lines: 'BASE MAC: cc:68:c7:8d:b4:0cg', missing: ['base-mac'] },
    {
      name: 'valid MAC plus 7-byte BASE MAC',
      lines: 'MAC: cc:68:c7:8d:b4:0c\nBASE MAC: cc:68:c7:8d:b4:0c:de',
      missing: ['base-mac'],
    },
    {
      name: '7-byte MAC plus valid BASE MAC',
      lines: 'MAC: cc:68:c7:8d:b4:0c:de\nBASE MAC: cc:68:c7:8d:b4:0c',
      missing: ['mac'],
    },
  ];
  for (const item of cases) {
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args }) => {
        if (args.includes('flash-id')) {
          return { exitCode: 0, stdout: v5FlashIdOutputWithMacLines(item.lines), stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', item.name);
    assert.equal(blocked.error.details.probe.identityVerified, false, item.name);
    assert.equal(blocked.error.details.probe.capacityVerified, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(blocked.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
});

test('跨 8192 字符单行分块：MAC 尾部落在下一块的 Z/:de 仍判非法并零写入', async () => {
  for (const tail of ['Z', ':de']) {
    const hugePrefix = `${'x'.repeat(8192)} MAC: cc:68:c7:8d:b4:0c`;
    const chunks = [
      `Chip type:          ESP32-S3 (QFN56) (revision v0.2)\n${hugePrefix}`,
      tail,
      '\nDetected flash size: 8MB\n',
    ];
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${tail}: ${JSON.stringify(probed)}`);
    assert.equal(probed.chip, 'ESP32-S3', tail);
    assert.equal(probed.flashSize, '8MB', tail);
    assert.equal(probed.mac, null, tail);
    assert.equal(probed.identityVerified, false, tail);
    assert.equal(probed.capacityVerified, false, tail);
    assert.equal(probed.usableForWrite, false, tail);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', tail);
    assert.deepEqual(probed.probeEvidence.missing, ['mac'], tail);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, tail);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', tail);
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', tail);
    assert.equal(blocked.error.details.probe.identityVerified, false, tail);
    assert.equal(blocked.error.details.probe.capacityVerified, false, tail);
    assert.equal(blocked.executed, false, tail);
    assert.equal(blocked.outcome, 'not-executed', tail);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, tail);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], tail);
  }
});

test('8193 空白填充 MAC/BASE MAC：保留真实字段类型，合法身份可写且不误归类', async () => {
  const pad = ' '.repeat(8193);
  const mac = 'cc:68:c7:8d:b4:0c';
  const cases = [
    { name: 'padded MAC', lines: `${pad}MAC: ${mac}`, expectMac: mac, expectBase: null },
    { name: 'padded BASE MAC', lines: `${pad}BASE MAC: ${mac}`, expectMac: null, expectBase: mac },
  ];
  for (const item of cases) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.chip, 'ESP32-S3', item.name);
    assert.equal(probed.mac, item.expectMac, item.name);
    assert.equal(probed.baseMac, item.expectBase, item.name);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, true, item.name);
    assert.equal(probed.capacityVerified, true, item.name);
    assert.equal(probed.usableForWrite, true, item.name);

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, `${item.name}: ${JSON.stringify(flashed)}`);
    assert.equal(flashed.executed, true, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash'], item.name);
  }
});

test('legacy v4 8193 空白填充：MAC 对 BASE MAC 同值拒绝写入，BASE MAC 对 BASE MAC 同值允许', async () => {
  const pad = ' '.repeat(8193);
  const mac = 'cc:68:c7:8d:b4:0c';
  const streamResult = (options, text) => {
    for (const chunk of streamOutputChunks(text)) options.onStdout(chunk);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  {
    const first = `Chip is ESP32-S3\nMAC: ${mac}\n`;
    const second = `Chip is ESP32-S3\n${pad}BASE MAC: ${mac}\nDetected flash size: 8MB\n`;
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args, options }) => {
        if (args.includes('chip_id')) return streamResult(options, first);
        if (args.includes('flash_id')) return streamResult(options, second);
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.flashSize, '8MB');
    assert.equal(probed.identityVerified, false);
    assert.equal(probed.capacityVerified, false);
    assert.equal(probed.usableForWrite, false);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified');
    assert.ok(probed.probeEvidence.missing.includes('second-mac'), JSON.stringify(probed.probeEvidence));
    assert.ok(probed.probeEvidence.missing.includes('first-base-mac'), JSON.stringify(probed.probeEvidence));

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'flash/capacity-unverified');
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified');
    assert.equal(blocked.executed, false);
    assert.equal(blocked.outcome, 'not-executed');
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false);
    assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
  }
  {
    const first = `Chip is ESP32-S3\nBASE MAC: ${mac}\n`;
    const second = `Chip is ESP32-S3\n${pad}BASE MAC: ${mac}\nDetected flash size: 8MB\n`;
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args, options }) => {
        if (args.includes('chip_id')) return streamResult(options, first);
        if (args.includes('flash_id')) return streamResult(options, second);
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.chip, 'ESP32-S3');
    assert.equal(probed.mac, null);
    assert.equal(probed.baseMac, mac);
    assert.equal(probed.flashSize, '8MB');
    assert.equal(probed.identityVerified, true);
    assert.equal(probed.capacityVerified, true);
    assert.equal(probed.usableForWrite, true);

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, JSON.stringify(flashed));
    assert.equal(flashed.executed, true);
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), true);
    assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id', 'write_flash']);
  }
});

test('8193 边界成对身份：另一字段 7 字节/非法尾部/空值仍阻止识别并零写入', async () => {
  const pad = ' '.repeat(8193);
  const mac = 'cc:68:c7:8d:b4:0c';
  const cases = [
    {
      name: 'valid MAC plus padded 7-byte BASE MAC',
      lines: `MAC: ${mac}\n${pad}BASE MAC: ${mac}:de`,
      missing: ['base-mac'],
    },
    {
      name: 'valid MAC plus padded invalid-tail BASE MAC',
      lines: `MAC: ${mac}\n${pad}BASE MAC: ${mac}g`,
      missing: ['base-mac'],
    },
    {
      name: 'valid MAC plus padded empty BASE MAC',
      lines: `MAC: ${mac}\n${pad}BASE MAC: `,
      missing: ['base-mac'],
    },
    {
      name: 'padded 7-byte MAC plus valid BASE MAC',
      lines: `${pad}MAC: ${mac}:de\nBASE MAC: ${mac}`,
      missing: ['mac'],
    },
    {
      name: 'padded invalid-tail MAC plus valid BASE MAC',
      lines: `${pad}MAC: ${mac}g\nBASE MAC: ${mac}`,
      missing: ['mac'],
    },
    {
      name: 'padded empty MAC plus valid BASE MAC',
      lines: `${pad}MAC: \nBASE MAC: ${mac}`,
      missing: ['mac'],
    },
  ];
  for (const item of cases) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', item.name);
    assert.equal(blocked.error.details.probe.identityVerified, false, item.name);
    assert.equal(blocked.error.details.probe.capacityVerified, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(blocked.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
});

test('legacy v4 超长 BASE 间隙 8423 空格：保留 BASE MAC 类型并阻断跨类型写入', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const streamResult = (options, text) => {
    for (const chunk of streamOutputChunks(text)) options.onStdout(chunk);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  for (const spaces of [8422, 8423]) {
    {
      const first = `Chip is ESP32-S3\nMAC: ${mac}\n`;
      const second = `Chip is ESP32-S3\nBASE${' '.repeat(spaces)}MAC: ${mac}\nDetected flash size: 8MB\n`;
      const { tool, calls } = createTool({
        version: '4.14.0',
        runner: async ({ args, options }) => {
          if (args.includes('chip_id')) return streamResult(options, first);
          if (args.includes('flash_id')) return streamResult(options, second);
          return undefined;
        },
      });
      const probed = await tool.execute({
        action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
      }, { scope: FLASH_SCOPE });
      assert.equal(probed.ok, true, `${spaces}: ${JSON.stringify(probed)}`);
      assert.equal(probed.flashSize, '8MB', String(spaces));
      assert.equal(probed.identityVerified, false, String(spaces));
      assert.equal(probed.capacityVerified, false, String(spaces));
      assert.equal(probed.usableForWrite, false, String(spaces));
      assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', String(spaces));
      assert.ok(probed.probeEvidence.missing.includes('second-mac'), String(spaces));
      assert.ok(probed.probeEvidence.missing.includes('first-base-mac'), String(spaces));

      calls.length = 0;
      const blocked = await tool.execute({
        action: 'flash',
        devSessionId: 'session-1',
        firmwarePath: 'C:\\firmware.bin',
        offset: '0x10000',
        timeoutMs: 5000,
      }, { scope: FLASH_SCOPE });
      assert.equal(blocked.ok, false, String(spaces));
      assert.equal(blocked.error.code, 'flash/capacity-unverified', String(spaces));
      assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', String(spaces));
      assert.equal(blocked.executed, false, String(spaces));
      assert.equal(blocked.outcome, 'not-executed', String(spaces));
      assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false, String(spaces));
      assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id'], String(spaces));
    }
    {
      const first = `Chip is ESP32-S3\nBASE MAC: ${mac}\n`;
      const second = `Chip is ESP32-S3\nBASE${' '.repeat(spaces)}MAC: ${mac}\nDetected flash size: 8MB\n`;
      const { tool, calls } = createTool({
        version: '4.14.0',
        runner: async ({ args, options }) => {
          if (args.includes('chip_id')) return streamResult(options, first);
          if (args.includes('flash_id')) return streamResult(options, second);
          return undefined;
        },
      });
      const probed = await tool.execute({
        action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
      }, { scope: FLASH_SCOPE });
      assert.equal(probed.ok, true, `${spaces}: ${JSON.stringify(probed)}`);
      assert.equal(probed.chip, 'ESP32-S3', String(spaces));
      assert.equal(probed.mac, null, String(spaces));
      assert.equal(probed.baseMac, mac, String(spaces));
      assert.equal(probed.flashSize, '8MB', String(spaces));
      assert.equal(probed.identityVerified, true, String(spaces));
      assert.equal(probed.capacityVerified, true, String(spaces));
      assert.equal(probed.usableForWrite, true, String(spaces));

      calls.length = 0;
      const flashed = await tool.execute({
        action: 'flash',
        devSessionId: 'session-1',
        firmwarePath: 'C:\\firmware.bin',
        offset: '0x10000',
        timeoutMs: 5000,
      }, { scope: FLASH_SCOPE });
      assert.equal(flashed.ok, true, `${spaces}: ${JSON.stringify(flashed)}`);
      assert.equal(flashed.executed, true, String(spaces));
      assert.equal(calls.some((entry) => entry.args.includes('write_flash')), true, String(spaces));
      assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id', 'write_flash'], String(spaces));
    }
  }
});

test('v5 冒号后长空白：配对 MAC 非法值仍阻断，8206/8207 空格合法 MAC 通过', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const invalidCases = [
    { name: '33 spaces plus 7-byte MAC', spaces: 33, bad: `${mac}:de` },
    { name: '8300 spaces plus 7-byte MAC', spaces: 8300, bad: `${mac}:de` },
    { name: '8300 spaces plus invalid-tail MAC', spaces: 8300, bad: `${mac}g` },
  ];
  for (const item of invalidCases) {
    const output = v5FlashIdOutputWithMacLines(
      `BASE MAC: ${mac}\nMAC:${' '.repeat(item.spaces)}${item.bad}`,
    );
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, ['mac'], item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', item.name);
    assert.equal(blocked.error.details.probe.identityVerified, false, item.name);
    assert.equal(blocked.error.details.probe.capacityVerified, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(blocked.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
  for (const spaces of [8206, 8207]) {
    const output = v5FlashIdOutputWithMacLines(
      `BASE MAC: ${mac}\nMAC:${' '.repeat(spaces)}${mac}`,
    );
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${spaces}: ${JSON.stringify(probed)}`);
    assert.equal(probed.chip, 'ESP32-S3', String(spaces));
    assert.equal(probed.mac, mac, String(spaces));
    assert.equal(probed.baseMac, mac, String(spaces));
    assert.equal(probed.flashSize, '8MB', String(spaces));
    assert.equal(probed.identityVerified, true, String(spaces));
    assert.equal(probed.capacityVerified, true, String(spaces));
    assert.equal(probed.usableForWrite, true, String(spaces));

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, `${spaces}: ${JSON.stringify(flashed)}`);
    assert.equal(flashed.executed, true, String(spaces));
    assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash'], String(spaces));
  }
});

test('跨块未定案畸形身份不丢失：有效 BASE/MAC 后超长畸形行仍阻断并零写入', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const cases = [
    {
      name: 'valid MAC plus cross-block MAC:xxxx',
      lines: `MAC: ${mac}\nMAC:${'x'.repeat(8200)}`,
      missing: ['mac'],
    },
    {
      name: 'valid BASE MAC plus cross-block MAC:xxxx',
      lines: `BASE MAC: ${mac}\nMAC:${'x'.repeat(8200)}`,
      missing: ['mac'],
    },
    {
      name: 'valid BASE MAC plus cross-block BASE MAC:xxxx',
      lines: `BASE MAC: ${mac}\nBASE MAC: ${'x'.repeat(8200)}`,
      missing: ['base-mac'],
    },
    {
      name: 'valid MAC plus cross-block BASE MAC:xxxx',
      lines: `MAC: ${mac}\nBASE MAC: ${'x'.repeat(8200)}`,
      missing: ['base-mac'],
    },
  ];
  for (const item of cases) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified', item.name);
    assert.equal(blocked.error.details.probe.identityVerified, false, item.name);
    assert.equal(blocked.error.details.probe.capacityVerified, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(blocked.outcome, 'not-executed', item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
});

test('P2-1 超长 token 截断不吞 MAC/BASE MAC 标签：v5 与 v4 均阻断并零写入', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  {
    const output = v5FlashIdOutputWithMacLines(
      `BASE MAC: ${mac}\n${' '.repeat(8192)}${'x'.repeat(252)}-MAC:bad`,
    );
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.flashSize, '8MB');
    assert.equal(probed.identityVerified, false);
    assert.equal(probed.capacityVerified, false);
    assert.equal(probed.usableForWrite, false);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified');
    assert.deepEqual(probed.probeEvidence.missing, ['mac']);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'flash/capacity-unverified');
    assert.equal(blocked.executed, false);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false);
    assert.deepEqual(subcommandsOf(calls), ['flash-id']);
  }
  {
    const first = `Chip is ESP32-S3\nMAC: ${mac}\n`;
    const second = `Chip is ESP32-S3\n${' '.repeat(8192)}${'x'.repeat(252)}-BASE MAC: ${mac}\nDetected flash size: 8MB\n`;
    const streamResult = (options, text) => {
      for (const chunk of streamOutputChunks(text)) options.onStdout(chunk);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args, options }) => {
        if (args.includes('chip_id')) return streamResult(options, first);
        if (args.includes('flash_id')) return streamResult(options, second);
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, JSON.stringify(probed));
    assert.equal(probed.flashSize, '8MB');
    assert.equal(probed.identityVerified, false);
    assert.equal(probed.capacityVerified, false);
    assert.equal(probed.usableForWrite, false);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified');
    assert.ok(probed.probeEvidence.missing.includes('second-mac'));
    assert.ok(probed.probeEvidence.missing.includes('first-base-mac'));

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error.code, 'flash/capacity-unverified');
    assert.equal(blocked.executed, false);
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false);
    assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
  }
});

test('P2-2 超长行 MAC/BASE MAC 与冒号间空白仍判畸形并零写入', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const bad = 'aa:bb:cc:dd:ee:ff:de';
  const cases = [
    {
      name: 'padded MAC : 7-byte with valid BASE',
      lines: `BASE MAC: ${mac}\n${' '.repeat(8192)}MAC : ${bad}`,
      missing: ['mac'],
    },
    {
      name: 'padded BASE MAC : 7-byte with valid MAC',
      lines: `MAC: ${mac}\n${' '.repeat(8192)}BASE MAC : ${bad}`,
      missing: ['base-mac'],
    },
  ];
  for (const item of cases) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', item.name);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
});

test('P2-3 短行后续畸形 MAC/BASE MAC 标签不被忽略并零写入', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const cases = [
    { name: 'MAC valid then MAC bad same line', lines: `MAC: ${mac} MAC:bad`, missing: ['mac'] },
    { name: 'BASE MAC valid then BASE MAC bad same line', lines: `BASE MAC: ${mac} BASE MAC:bad`, missing: ['base-mac'] },
    { name: 'MAC valid then BASE MAC bad same line', lines: `MAC: ${mac} BASE MAC:bad`, missing: ['base-mac'] },
    { name: 'BASE MAC valid then MAC bad same line', lines: `BASE MAC: ${mac} MAC:bad`, missing: ['mac'] },
  ];
  for (const item of cases) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args }) => {
        if (args.includes('flash-id')) return { exitCode: 0, stdout: output, stderr: '' };
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
});

test('P2-4 同类型重复身份冲突值被拒绝，v5/v4 同值与异类型对照保持通过', async () => {
  const macA = 'cc:68:c7:8d:b4:0c';
  const macB = 'aa:bb:cc:dd:ee:ff';
  const v5Conflicts = [
    { name: 'same-line MAC conflict', lines: `MAC: ${macA} MAC: ${macB}`, missing: ['mac'] },
    { name: 'cross-line MAC conflict', lines: `MAC: ${macA}\nMAC: ${macB}`, missing: ['mac'] },
    { name: 'same-line BASE conflict', lines: `BASE MAC: ${macA} BASE MAC: ${macB}`, missing: ['base-mac'] },
    { name: 'cross-line BASE conflict', lines: `BASE MAC: ${macA}\nBASE MAC: ${macB}`, missing: ['base-mac'] },
  ];
  for (const item of v5Conflicts) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args }) => {
        if (args.includes('flash-id')) return { exitCode: 0, stdout: output, stderr: '' };
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.identityVerified, false, item.name);
    assert.equal(probed.capacityVerified, false, item.name);
    assert.equal(probed.usableForWrite, false, item.name);
    assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-identity-unverified', item.name);
    assert.deepEqual(probed.probeEvidence.missing, item.missing, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/capacity-unverified', item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], item.name);
  }
  const v5Positive = [
    { name: 'same MAC twice', lines: `MAC: ${macA} MAC: ${macA}` },
    { name: 'same BASE MAC twice', lines: `BASE MAC: ${macA}\nBASE MAC: ${macA}` },
    { name: 'different MAC and BASE MAC types', lines: `MAC: ${macA}\nBASE MAC: ${macB}` },
  ];
  for (const item of v5Positive) {
    const output = v5FlashIdOutputWithMacLines(item.lines);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args }) => {
        if (args.includes('flash-id')) return { exitCode: 0, stdout: output, stderr: '' };
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.identityVerified, true, item.name);
    assert.equal(probed.capacityVerified, true, item.name);
    assert.equal(probed.usableForWrite, true, item.name);

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, `${item.name}: ${JSON.stringify(flashed)}`);
    assert.equal(flashed.executed, true, item.name);
    assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash'], item.name);
  }

  const v4Conflicts = [
    {
      name: 'v4 duplicate MAC conflict',
      first: `Chip is ESP32-S3\nMAC: ${macA}\nMAC: ${macB}\n`,
      second: `Chip is ESP32-S3\nMAC: ${macA}\nMAC: ${macB}\nDetected flash size: 8MB\n`,
      conflicts: ['mac'],
    },
    {
      name: 'v4 duplicate BASE MAC conflict',
      first: `Chip is ESP32-S3\nBASE MAC: ${macA}\nBASE MAC: ${macB}\n`,
      second: `Chip is ESP32-S3\nBASE MAC: ${macA}\nBASE MAC: ${macB}\nDetected flash size: 8MB\n`,
      conflicts: ['base-mac'],
    },
  ];
  for (const item of v4Conflicts) {
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args }) => {
        if (args.includes('chip_id')) return { exitCode: 0, stdout: item.first, stderr: '' };
        if (args.includes('flash_id')) return { exitCode: 0, stdout: item.second, stderr: '' };
        return undefined;
      },
    });
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, `${item.name}: ${JSON.stringify(blocked)}`);
    assert.equal(blocked.error.code, 'flash/probe-identity-conflict', item.name);
    assert.equal(blocked.error.details.reason, 'probe-target-identity-conflict', item.name);
    assert.deepEqual(blocked.error.details.conflicts, item.conflicts, item.name);
    assert.equal(blocked.error.details.probe.identityVerified, false, item.name);
    assert.equal(blocked.error.details.probe.usableForWrite, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id'], item.name);
  }
  {
    const first = `Chip is ESP32-S3\nMAC: ${macA}\n`;
    const second = `Chip is ESP32-S3\nMAC: ${macA}\nDetected flash size: 8MB\n`;
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args }) => {
        if (args.includes('chip_id')) return { exitCode: 0, stdout: first, stderr: '' };
        if (args.includes('flash_id')) return { exitCode: 0, stdout: second, stderr: '' };
        return undefined;
      },
    });
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, JSON.stringify(flashed));
    assert.equal(flashed.executed, true);
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), true);
  }
});

test('P3-1 长前导空白容量行：容量语法与普通路径一致并可写', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const capacityLines = [
    'Detected flash size: 8 MB',
    'Flash size: 8 MB',
    'Flash memory size: 8 MB',
    'Detected flash size:8MB',
  ];
  for (const capacityLine of capacityLines) {
    const output = v5FlashIdOutputWithMacLines(
      `MAC: ${mac}\n${' '.repeat(8193)}${capacityLine}`,
    );
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${capacityLine}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8MB', capacityLine);
    assert.equal(probed.flashSizeBytes, 8 * 1024 * 1024, capacityLine);
    assert.equal(probed.identityVerified, true, capacityLine);
    assert.equal(probed.capacityVerified, true, capacityLine);
    assert.equal(probed.usableForWrite, true, capacityLine);

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, `${capacityLine}: ${JSON.stringify(flashed)}`);
    assert.equal(flashed.executed, true, capacityLine);
    assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash'], capacityLine);
  }
});

test('P2 容量单位尾随标点：合法标点保留容量证据并可写，非法单位拒绝', async () => {
  const mac = 'cc:68:c7:8d:b4:0c';
  const validCases = [
    { capacityLine: 'Detected flash size: 8 MB.', flashSize: '8MB', bytes: 8 * 1024 * 1024 },
    { capacityLine: 'Detected flash size: 8 MiB,', flashSize: '8MiB', bytes: 8 * 1024 * 1024 },
    { capacityLine: 'Detected flash size: 8 MB;', flashSize: '8MB', bytes: 8 * 1024 * 1024 },
    { capacityLine: 'Detected flash size: 8.5 MB.', flashSize: '8.5MB', bytes: 8.5 * 1024 * 1024 },
    { capacityLine: 'Detected flash size: 8MB.', flashSize: '8MB', bytes: 8 * 1024 * 1024 },
  ];
  for (const item of validCases) {
    const output = V5_FLASH_ID_OUTPUT.replace('Detected flash size: 8MB', item.capacityLine);
    const chunks = streamOutputChunks(output);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args, options }) => {
        if (args.includes('flash-id')) {
          for (const chunk of chunks) options.onStdout(chunk);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${item.capacityLine}: ${JSON.stringify(probed)}`);
    assert.equal(probed.mac, mac, item.capacityLine);
    assert.equal(probed.flashSize, item.flashSize, item.capacityLine);
    assert.equal(probed.flashSizeBytes, item.bytes, item.capacityLine);
    assert.equal(probed.identityVerified, true, item.capacityLine);
    assert.equal(probed.capacityVerified, true, item.capacityLine);
    assert.equal(probed.usableForWrite, true, item.capacityLine);

    calls.length = 0;
    const flashed = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(flashed.ok, true, `${item.capacityLine}: ${JSON.stringify(flashed)}`);
    assert.equal(flashed.executed, true, item.capacityLine);
    assert.deepEqual(subcommandsOf(calls), ['flash-id', 'write-flash'], item.capacityLine);
  }

  const invalidCases = [
    'Detected flash size: 8 MX',
    'Detected flash size: 8 MBX',
    'Detected flash size: 8 MiB2',
  ];
  for (const capacityLine of invalidCases) {
    const output = V5_FLASH_ID_OUTPUT.replace('Detected flash size: 8MB', capacityLine);
    const { tool, calls } = createTool({
      version: '5.7.0',
      runner: async ({ args }) => {
        if (args.includes('flash-id')) return { exitCode: 0, stdout: output, stderr: '' };
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, true, `${capacityLine}: ${JSON.stringify(probed)}`);
    assert.equal(probed.flashSize, '8', capacityLine);
    assert.equal(probed.flashSizeBytes, null, capacityLine);
    assert.equal(probed.identityVerified, true, capacityLine);
    assert.equal(probed.capacityVerified, false, capacityLine);
    assert.equal(probed.usableForWrite, false, capacityLine);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, `${capacityLine}: ${JSON.stringify(blocked)}`);
    assert.equal(blocked.error.code, 'flash/capacity-unknown', capacityLine);
    assert.equal(blocked.executed, false, capacityLine);
    assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false, capacityLine);
    assert.deepEqual(subcommandsOf(calls), ['flash-id'], capacityLine);
  }
});

test('P3-2 v4 身份冲突早返回保留 timedOut/partial/exitCode 与 usableForWrite', async () => {
  const macA = 'cc:68:c7:8d:b4:0c';
  const macB = 'aa:bb:cc:dd:ee:ff';
  const cases = [
    {
      name: 'timedOut conflict',
      second: {
        exitCode: null,
        timedOut: true,
        stdout: `Chip is ESP32-S3\nMAC: ${macB}\nDetected flash size: 8MB\n`,
        stderr: '',
      },
      expectTimedOut: true,
      expectPartial: true,
      expectExitCode: null,
    },
    {
      name: 'nonzero conflict',
      second: {
        exitCode: 1,
        timedOut: false,
        stdout: `Chip is ESP32-S3\nMAC: ${macB}\nDetected flash size: 8MB\n`,
        stderr: 'probe failed\n',
      },
      expectTimedOut: undefined,
      expectPartial: true,
      expectExitCode: 1,
    },
  ];
  for (const item of cases) {
    const { tool, calls } = createTool({
      version: '4.14.0',
      runner: async ({ args }) => {
        if (args.includes('chip_id')) {
          return { exitCode: 0, stdout: `Chip is ESP32-S3\nMAC: ${macA}\n`, stderr: '' };
        }
        if (args.includes('flash_id')) return item.second;
        return undefined;
      },
    });
    const probed = await tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    assert.equal(probed.ok, false, `${item.name}: ${JSON.stringify(probed)}`);
    assert.equal(probed.error.code, 'flash/probe-identity-conflict', item.name);
    assert.equal(probed.error.details.reason, 'probe-target-identity-conflict', item.name);
    assert.deepEqual(probed.error.details.conflicts, ['mac'], item.name);
    assert.equal(probed.error.details.probe.usableForWrite, false, item.name);
    assert.equal(probed.error.details.probe.identityVerified, false, item.name);
    assert.equal(probed.exitCode, item.expectExitCode, item.name);
    assert.equal(probed.partial, item.expectPartial, item.name);
    assert.equal(probed.timedOut, item.expectTimedOut, item.name);

    calls.length = 0;
    const blocked = await tool.execute({
      action: 'flash',
      devSessionId: 'session-1',
      firmwarePath: 'C:\\firmware.bin',
      offset: '0x10000',
      timeoutMs: 5000,
    }, { scope: FLASH_SCOPE });
    assert.equal(blocked.ok, false, item.name);
    assert.equal(blocked.error.code, 'flash/probe-identity-conflict', item.name);
    assert.equal(blocked.error.details.probe.usableForWrite, false, item.name);
    assert.equal(blocked.executed, false, item.name);
    assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false, item.name);
    assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id'], item.name);
  }
});

test('legacy v4 第二次 flash_id 非零退出：合并已解析容量并标失败 partial，零写入', async () => {
  const { tool, calls } = createTool({
    version: '4.14.0',
    runner: async ({ args }) => {
      if (args.includes('chip_id')) return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
      if (args.includes('flash_id')) {
        return {
          exitCode: 1,
          stdout: V4_FLASH_ID_OUTPUT,
          stderr: 'flash_id failed after size\n',
          timedOut: false,
          aborted: false,
        };
      }
      return undefined;
    },
  });
  const probed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, false, JSON.stringify(probed));
  assert.equal(probed.error.code, 'flash/probe-failed');
  assert.equal(probed.exitCode, 1);
  assert.equal(probed.partial, true);
  assert.equal(probed.chip, 'ESP32-S3');
  assert.equal(probed.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(probed.flashSize, '8MB');
  assert.equal(probed.flashSizeBytes, 8 * 1024 * 1024);
  assert.equal(probed.capacitySource, 'flash_id');
  assert.equal(probed.capacityVerified, false);
  assert.equal(probed.identityVerified, false);
  assert.equal(probed.usableForWrite, false);
  assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-probe-incomplete');
  assert.equal(probed.stdout.includes('Detected flash size: 8MB'), true);
  assert.equal(probed.stderr, 'flash_id failed after size\n');
  assert.deepEqual(probed.probeCommands, ['chip_id', 'flash_id']);
  assert.equal(probed.probeProcesses, 2);
  assert.equal(probed.probeEvidence.first.chip, 'ESP32-S3');
  assert.equal(probed.probeEvidence.second.mac, 'cc:68:c7:8d:b4:0c');

  calls.length = 0;
  const blocked = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/probe-failed');
  assert.equal(blocked.exitCode, 1);
  assert.equal(blocked.partial, true);
  assert.equal(blocked.chip, 'ESP32-S3');
  assert.equal(blocked.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(blocked.flashSize, '8MB');
  assert.equal(blocked.executed, false);
  assert.equal(blocked.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
});

test('legacy v4 第二次 flash_id exitCode 为 null：按未知失败处理，不冒充成功', async () => {
  const { tool, calls } = createTool({
    version: '4.14.0',
    runner: async ({ args }) => {
      if (args.includes('chip_id')) return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
      if (args.includes('flash_id')) {
        return { exitCode: null, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
      }
      return undefined;
    },
  });
  const probed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, false, JSON.stringify(probed));
  assert.equal(probed.error.code, 'flash/probe-failed');
  assert.equal(probed.exitCode, null);
  assert.equal(probed.partial, true);
  assert.equal(probed.chip, 'ESP32-S3');
  assert.equal(probed.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(probed.flashSize, '8MB');
  assert.equal(probed.flashSizeBytes, 8 * 1024 * 1024);
  assert.equal(probed.capacitySource, 'flash_id');
  assert.equal(probed.capacityVerified, false);
  assert.equal(probed.identityVerified, false);
  assert.equal(probed.usableForWrite, false);
  assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-probe-incomplete');

  calls.length = 0;
  const blocked = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/probe-failed');
  assert.equal(blocked.exitCode, null);
  assert.equal(blocked.partial, true);
  assert.equal(blocked.chip, 'ESP32-S3');
  assert.equal(blocked.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(blocked.flashSize, '8MB');
  assert.equal(blocked.executed, false);
  assert.equal(blocked.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.args.includes('write_flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['chip_id', 'flash_id']);
});

test('v5 非零退出：保留已解析 chip/MAC/flashSize 证据并标明 partial 部分失败', async () => {
  const { tool, calls } = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('flash-id')) {
        return {
          exitCode: 1,
          stdout: V5_FLASH_ID_OUTPUT,
          stderr: 'probe interrupted after identity\n',
          timedOut: false,
          aborted: false,
        };
      }
      return undefined;
    },
  });
  const probed = await tool.execute({
    action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(probed.ok, false);
  assert.equal(probed.error.code, 'flash/probe-failed');
  assert.equal(probed.chip, 'ESP32-S3');
  assert.equal(probed.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(probed.flashSize, '8MB');
  assert.equal(probed.flashSizeBytes, 8 * 1024 * 1024);
  assert.equal(probed.capacitySource, 'flash-id');
  assert.equal(probed.partial, true);
  assert.equal(probed.capacityVerified, false);
  assert.equal(probed.identityVerified, false);
  assert.equal(probed.usableForWrite, false);
  assert.equal(probed.capacityUnverifiedReason, 'flash-capacity-probe-incomplete');
  assert.equal(probed.exitCode, 1);
  assert.equal(probed.stdout, V5_FLASH_ID_OUTPUT);
  assert.equal(probed.stderr, 'probe interrupted after identity\n');
  assert.deepEqual(probed.probeCommands, ['flash-id']);
  assert.equal(probed.probeProcesses, 1);
  assert.equal(probed.probeEvidence.singleProcess, true);

  calls.length = 0;
  const blocked = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    timeoutMs: 5000,
  }, { scope: FLASH_SCOPE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/probe-failed');
  assert.equal(blocked.chip, 'ESP32-S3');
  assert.equal(blocked.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(blocked.flashSize, '8MB');
  assert.equal(blocked.partial, true);
  assert.equal(blocked.executed, false);
  assert.equal(blocked.outcome, 'not-executed');
  assert.equal(calls.some((entry) => entry.args.includes('write-flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);
});

test('v5 erase/expectedChip：使用 chip-id 与 erase-flash，芯片不匹配时零擦除', async () => {
  const matched = createTool({ version: '5.7.0' });
  const erased = await matched.tool.execute({
    action: 'erase', devSessionId: 'session-1', portPath: 'COM7', expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.action, 'erase');
  assert.deepEqual(subcommandsOf(matched.calls), ['chip-id', 'erase-flash']);
  assert.equal(erased.probe.chip, 'ESP32-S3');

  const mismatched = createTool({
    version: '5.7.0',
    runner: async ({ args }) => {
      if (args.includes('chip-id')) {
        return {
          exitCode: 0,
          stdout: 'Chip type:          ESP32-C3 (QFN32)\nMAC: aa:bb:cc:dd:ee:ff\n',
          stderr: '',
        };
      }
      return undefined;
    },
  });
  const blocked = await mismatched.tool.execute({
    action: 'erase', devSessionId: 'session-1', portPath: 'COM7', expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/chip-mismatch');
  assert.equal(blocked.executed, false);
  assert.deepEqual(subcommandsOf(mismatched.calls), ['chip-id']);
});

test('v5 plan：command/commandPreview 使用 write-flash，不启动进程并保持旧默认回退', async () => {
  const v5 = createTool({ version: '5.7.0' });
  const planned = await v5.tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.sha256, FIRMWARE_SHA);
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(planned.command.args.includes('write_flash'), false);
  assert.match(planned.commandPreview, /^python -m esptool --chip esp32 --port COM7 --baud 115200 write-flash 0x10000 C:\\firmware\.bin$/);
  assert.equal(v5.calls.length, 0, '显式版本信息下的 plan 不启动任何进程');

  const legacy = createTool();
  const legacyPlanned = await legacy.tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(legacyPlanned.ok, true, JSON.stringify(legacyPlanned));
  assert.match(legacyPlanned.commandPreview, /write_flash 0x10000/);

  // autoDetect 但尚未验证：plan 保持零进程，未验证的新命令不作默认。
  const auto = createTool({ autoDetect: true });
  const autoPlanned = await auto.tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(autoPlanned.ok, true, JSON.stringify(autoPlanned));
  assert.equal(auto.calls.length, 0, 'plan 不得为能力探测额外拉起进程');
  assert.match(autoPlanned.commandPreview, /write_flash 0x10000/);
});

test('重复连接优化量测：v5 单次 flash-id 探测比旧双命令探测少一次连接耗时，同时保留全部证据', async () => {
  const runProbe = async (version) => {
    let clock = 1000;
    const toolBundle = createTool({
      version,
      now: () => clock,
      runner: async ({ args }) => {
        const sub = ['flash-id', 'chip-id', 'chip_id', 'flash_id', 'version', '--help']
          .find((name) => args.includes(name));
        if (sub === undefined) return undefined;
        clock += 350;
        if (sub === 'flash-id') return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
        if (sub === 'chip-id') return { exitCode: 0, stdout: V5_CHIP_ID_OUTPUT, stderr: '' };
        if (sub === 'chip_id') return { exitCode: 0, stdout: V4_CHIP_ID_OUTPUT, stderr: '' };
        if (sub === 'flash_id') return { exitCode: 0, stdout: V4_FLASH_ID_OUTPUT, stderr: '' };
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    const result = await toolBundle.tool.execute({
      action: 'probe', devSessionId: 'session-1', portPath: 'COM7',
    }, { scope: FLASH_SCOPE });
    return { result, calls: toolBundle.calls };
  };

  const v5 = await runProbe('5.7.0');
  const legacy = await runProbe('4.14.0');
  assert.equal(v5.result.ok, true, JSON.stringify(v5.result));
  assert.equal(legacy.result.ok, true, JSON.stringify(legacy.result));
  assert.equal(v5.result.probeProcesses, 1);
  assert.equal(legacy.result.probeProcesses, 2);
  assert.equal(v5.result.probeDurationMs, 350);
  assert.equal(legacy.result.probeDurationMs, 700);
  assert.equal(legacy.result.probeDurationMs - v5.result.probeDurationMs, 350,
    '省掉一次 chip_id/chip-id 连接即省一次连接/复位耗时');
  assert.equal(v5.result.chip, legacy.result.chip);
  assert.equal(v5.result.mac, legacy.result.mac);
  assert.equal(v5.result.flashSize, legacy.result.flashSize);
  assert.equal(v5.result.capacityVerified, true);
  assert.equal(v5.result.identityVerified, true);
  assert.deepEqual(v5.result.probeCommands, ['flash-id']);
  assert.deepEqual(legacy.result.probeCommands, ['chip_id', 'flash_id']);
  const probeArgs = [...v5.calls, ...legacy.calls].flatMap((entry) => entry.args);
  assert.equal(probeArgs.some((token) => /no-reset/i.test(token)), false);
});

test('esptool v5 argv：识别连字符子命令，并按已证实 v5 改写 elf2image 废弃选项', () => {
  assert.equal(checkEsptoolArgvOrder([
    '-m', 'esptool', '--chip', 'esp32s3', '--port', 'COM7', '--baud', '460800', 'write-flash', '0x10000', 'app.bin',
  ]).ok, true);
  assert.equal(checkEsptoolArgvOrder([
    '-m', 'esptool', '--chip', 'esp32s3', '--port', 'COM7', 'erase-flash',
  ]).subcommand, 'erase-flash');
  assert.equal(checkEsptoolArgvOrder(['--chip', 'esp32s3', 'chip-id']).subcommand, 'chip-id');
  assert.equal(checkEsptoolArgvOrder(['--chip', 'esp32s3', 'flash-id']).subcommand, 'flash-id');
  assert.equal(checkEsptoolArgvOrder([
    '--chip', 'esp32s3', 'elf2image', '--flash-mode', 'dio', '--flash-size', '4MB', '--flash-freq', '80m', '--output', 'a.bin',
  ]).ok, true);
  assert.equal(checkEsptoolArgvOrder(['--flash-mode', 'dio', 'elf2image']).ok, false);

  const legacyOptions = ['--flash_mode', 'dio', '--flash_size', '4MB', '--flash_freq', '80m', '--elf-sha256-offset', '0xb0', '--pad-to-size', '1MB'];
  assert.deepEqual(adaptEsptoolSubcommandOptions(legacyOptions, 'legacy'), legacyOptions);
  assert.deepEqual(adaptEsptoolSubcommandOptions(legacyOptions, 'v5'), [
    '--flash-mode', 'dio', '--flash-size', '4MB', '--flash-freq', '80m', '--elf-sha256-offset', '0xb0', '--pad-to-size', '1MB',
  ]);
  assert.deepEqual(adaptEsptoolSubcommandOptions(['--use_segments', '--fill-flash-size', '8MB'], 'v5'), [
    '--use-segments', '--pad-to-size', '8MB',
  ]);
});

test('实工具 esptool v5.7.0 对照：v5 适配参数转换合成 ESP32-S3 ELF 无 Deprecated 警告', async (t) => {
  const probe = spawnSync('python', ['-m', 'esptool', 'version'], { encoding: 'utf8' });
  if (probe.status !== 0 || !/esptool v5\.7\./.test(probe.stdout)) {
    t.skip('当前环境无真实 esptool 5.7.x');
    return;
  }
  const dir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'flash-v5-real-'));
  t.after(() => nodeFs.rm(dir, { recursive: true, force: true }));
  const elfPath = path.join(dir, 'app.elf');
  await nodeFs.writeFile(elfPath, buildMinimalEspElf());
  const legacyArgs = ['-m', 'esptool', '--chip', 'esp32s3', 'elf2image',
    '--flash_mode', 'dio', '--flash_size', '4MB', '--flash_freq', '80m',
    '--output', path.join(dir, 'legacy.bin'), elfPath];
  const legacyRun = spawnSync('python', legacyArgs, { encoding: 'utf8' });
  assert.equal(legacyRun.status, 0, `legacy esptool conversion failed: ${legacyRun.stderr}`);
  assert.match(`${legacyRun.stdout}\n${legacyRun.stderr}`, /Deprecated/,
    '旧式选项拼写在实工具 v5 上应暴露 Deprecated 警告作为对照');

  const adaptedOptions = adaptEsptoolSubcommandOptions(
    ['--flash_mode', 'dio', '--flash_size', '4MB', '--flash_freq', '80m'],
    'v5',
  );
  const adaptedArgs = ['-m', 'esptool', '--chip', 'esp32s3', 'elf2image',
    ...adaptedOptions, '--output', path.join(dir, 'adapted.bin'), elfPath];
  const adaptedRun = spawnSync('python', adaptedArgs, { encoding: 'utf8' });
  assert.equal(adaptedRun.status, 0, `adapted esptool conversion failed: ${adaptedRun.stderr}`);
  assert.doesNotMatch(`${adaptedRun.stdout}\n${adaptedRun.stderr}`, /Deprecated/i,
    'v5 适配后的连字符选项不应再产生 Deprecated 警告');
});

test('生产入口回归：autoDetect 缓存命中、secure download 缺 MAC 零写入与非零退出证据保留', async (t) => {
  const dir = await nodeFs.mkdtemp(path.join(os.tmpdir(), 'flash-v5-prod-'));
  t.after(() => nodeFs.rm(dir, { recursive: true, force: true }));
  const binPath = path.join(dir, 'firmware.bin');
  await nodeFs.writeFile(binPath, FIRMWARE);
  const elfPath = await writeElfProject(dir);
  const project = 'prod-v5-project';
  let mode = 'normal';
  const calls = [];
  const processRunner = async (command, args) => {
    calls.push({ command, args: [...args] });
    if (args.includes('version')) return { exitCode: 0, stdout: 'esptool v5.7.0\n5.7.0\n', stderr: '' };
    if (args.includes('flash-id')) {
      if (mode === 'no-mac') return { exitCode: 0, stdout: V5_SECURE_DOWNLOAD_OUTPUT, stderr: '' };
      if (mode === 'invalid-mac') {
        return {
          exitCode: 0,
          stdout: v5FlashIdOutputWithMacLines('MAC: cc:68:c7:8d:b4:0c:de'),
          stderr: '',
        };
      }
      if (mode === 'nonzero') {
        return { exitCode: 1, stdout: V5_FLASH_ID_OUTPUT, stderr: 'probe interrupted after identity\n' };
      }
      return { exitCode: 0, stdout: V5_FLASH_ID_OUTPUT, stderr: '' };
    }
    if (args.includes('elf2image')) {
      await nodeFs.writeFile(args[args.indexOf('--output') + 1], V5_APP_IMAGE);
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (args.includes('write-flash') || args.includes('write_flash')) {
      return { exitCode: 0, stdout: 'Wrote 16 bytes\nHash of data verified.\n', stderr: '' };
    }
    if (args.includes('erase-flash') || args.includes('erase_flash')) {
      return { exitCode: 0, stdout: 'Erasing flash\n', stderr: '' };
    }
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const root = createHostServices({
    env: {},
    dataDir: path.join(dir, 'data'),
    logsDir: path.join(dir, 'logs'),
    warn: () => {},
    now: () => 1_760_000_000_000,
    catalog: {
      list: async () => [{ stableId: 'A', path: 'COM7', pnpId: 'A' }],
      discover: async () => [{ stableId: 'A', path: 'COM7', pnpId: 'A' }],
      dispose() {},
    },
    transportFactory: () => ({
      async open() {},
      async close() {},
      onClose() { return () => {}; },
      onError() { return () => {}; },
      onData() { return () => {}; },
      async write() {},
      async setSignals() {},
    }),
    flashToolOptions: {
      resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'], autoDetect: true }),
      processRunner,
    },
  });
  t.after(() => root.dispose().catch(() => {}));
  const harness = actionHarness({ services: root });
  const token = harness.clients.register({ kind: 'mcp', projectKey: project }).token;
  const call = (action, params = {}) => harness.dispatcher.dispatch(
    { action, params: { projectKey: project, ...params }, client: { kind: 'mcp', pid: 9 } },
    { token },
  );
  const opened = await call('serial.open', { path: 'COM7', stableId: 'A', baudRate: 115200 });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const devSessionId = opened.value.session.id;

  const probed = await call('serial.flash', { action: 'probe', devSessionId, timeoutMs: 5000 });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.probeProcesses, 1);
  assert.equal(calls.some((entry) => entry.args.includes('version')), true, 'autoDetect 应先做版本探测');
  assert.equal(calls.some((entry) => entry.args.includes('flash-id')), true);

  calls.length = 0;
  const planned = await call('serial.flash', {
    action: 'plan', devSessionId, firmwarePath: binPath, offset: '0x10000', timeoutMs: 5000,
  });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.command.args.includes('write-flash'), true);
  assert.equal(planned.commandPreview.includes('write-flash'), true);
  assert.equal(calls.length, 0, '缓存命中后生产入口 plan 不拉起探测或写入进程');

  calls.length = 0;
  const dryRun = await call('serial.flash', {
    action: 'flash', dryRun: true, devSessionId, firmwarePath: binPath, offset: '0x10000', timeoutMs: 5000,
  });
  assert.equal(dryRun.ok, true, JSON.stringify(dryRun));
  assert.equal(dryRun.action, 'plan');
  assert.equal(dryRun.command.args.includes('write-flash'), true);
  assert.equal(calls.length, 0, '缓存命中后生产入口 dry-run 不拉起探测或写入进程');

  calls.length = 0;
  const dryElf = await call('serial.flash', {
    action: 'flash', dryRun: true, devSessionId, firmwarePath: elfPath, timeoutMs: 5000,
  });
  assert.equal(dryElf.ok, true, JSON.stringify(dryElf));
  const elfCall = calls.find((entry) => entry.args.includes('elf2image'));
  assert.ok(elfCall, '生产入口 ELF dry-run 应执行离线转换');
  const elfTail = elfCall.args.slice(elfCall.args.indexOf('elf2image') + 1);
  assert.equal(elfTail.includes('--flash-mode'), true);
  assert.equal(elfTail.includes('--flash-size'), true);
  assert.equal(elfTail.includes('--flash-freq'), true);
  assert.equal(elfTail.includes('--flash_mode'), false);
  assert.equal(calls.some((entry) => entry.args.includes('version')), false);

  mode = 'no-mac';
  calls.length = 0;
  const blocked = await call('serial.flash', {
    action: 'flash', devSessionId, firmwarePath: binPath, offset: '0x10000', expectedChip: 'esp32s3', timeoutMs: 5000,
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'flash/capacity-unverified');
  assert.equal(blocked.error.details.reason, 'flash-capacity-identity-unverified');
  assert.equal(blocked.error.details.probe.identityVerified, false);
  assert.equal(blocked.error.details.probe.capacityVerified, false);
  assert.equal(blocked.executed, false);
  assert.equal(calls.some((entry) => entry.args.includes('write-flash') || entry.args.includes('write_flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  mode = 'invalid-mac';
  calls.length = 0;
  const malformedBlocked = await call('serial.flash', {
    action: 'flash', devSessionId, firmwarePath: binPath, offset: '0x10000', expectedChip: 'esp32s3', timeoutMs: 5000,
  });
  assert.equal(malformedBlocked.ok, false);
  assert.equal(malformedBlocked.error.code, 'flash/capacity-unverified');
  assert.equal(malformedBlocked.error.details.reason, 'flash-capacity-identity-unverified');
  assert.equal(malformedBlocked.error.details.probe.identityVerified, false);
  assert.equal(malformedBlocked.error.details.probe.capacityVerified, false);
  assert.equal(malformedBlocked.executed, false);
  assert.equal(calls.some((entry) => entry.args.includes('write-flash') || entry.args.includes('write_flash')), false);
  assert.deepEqual(subcommandsOf(calls), ['flash-id']);

  mode = 'nonzero';
  calls.length = 0;
  const broken = await call('serial.flash', { action: 'probe', devSessionId, timeoutMs: 5000 });
  assert.equal(broken.ok, false);
  assert.equal(broken.error.code, 'flash/probe-failed');
  assert.equal(broken.chip, 'ESP32-S3');
  assert.equal(broken.mac, 'cc:68:c7:8d:b4:0c');
  assert.equal(broken.flashSize, '8MB');
  assert.equal(broken.partial, true);
  assert.equal(broken.capacityVerified, false);
  assert.equal(broken.usableForWrite, false);
  assert.equal(broken.capacityUnverifiedReason, 'flash-capacity-probe-incomplete');
  assert.equal(calls.some((entry) => entry.args.includes('write-flash') || entry.args.includes('write_flash')), false);
});
