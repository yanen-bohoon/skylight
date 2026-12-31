/**
 * 第二阶段：固件校验与 ELF 直烧的离线准备（Host 进程内解析 + 离线 elf2image）。
 *
 * 关键约束（方案 §2.5）：
 * - ESP32 ELF 段加载地址（VMA/LMA）不是 Flash 物理偏移；绝不把段地址或 ELF 起始地址
 *   当写入位置，也绝不逐段分配物理偏移或逐段写入。
 * - 写入单位是 `esptool elf2image` 生成的一个完整应用镜像；目标位置由项目烧录配置与
 *   分区表共同确认的**应用分区**决定。
 * - 目标配置/分区无法确认 → 参数校验阶段拒绝（零外部进程、零设备调用）。
 * - 已调用 elf2image 后转换/核对/芯片/范围检查失败 → 不启动烧录进程、零设备调用，
 *   并保留转换结果（退出码、输出、产物与摘要），不删除不覆盖。
 * - 指纹不出现宿主路径：配置来源只记文件名与摘要。
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { failure } from './operation-result.js';

export const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
export const APP_IMAGE_MAGIC = 0xe9;

/** 常见 ESP32 芯片的片上/外置 Flash 可寻址上限（字节），用于独立 BIN 范围校验。 */
export const ESP32_FLASH_LIMITS = Object.freeze({
  esp32: 0x1000000,        // 16 MiB
  esp32s2: 0x1000000,      // 16 MiB
  esp32s3: 0x1000000,      // 16 MiB
  esp32c2: 0x200000,       // 2 MiB
  esp32c3: 0x400000,       // 4 MiB
  esp32c5: 0x800000,       // 8 MiB
  esp32c6: 0x800000,       // 8 MiB
  esp32h2: 0x800000,       // 8 MiB
  esp32p4: 0x1000000,      // 16 MiB
});

const MAX_CONVERSION_OUTPUT_CHARS = 8 * 1024;
const CONFIG_FILE_NAMES = Object.freeze([
  'skylight-flash-config.json',
  'flasher_args.json',
  'flash_project_args',
]);
/** Rust / espflash 项目配置：与 ESP-IDF flasher_args.json 并列发现，不要求 flash_files。 */
const ESPFLASH_CONFIG_FILE_NAMES = Object.freeze([
  'cargo-config.toml',
  'cargo-esp-config.toml',
  'espflash.toml',
]);
const ESPFLASH_DOT_CARGO_CONFIG = '.cargo/config.toml';
const MANIFEST_FILE_NAMES = Object.freeze([
  'flash-manifest.json',
  'firmware-manifest.json',
  'skylight-flash-manifest.json',
]);
/** 可信构建清单的签名字段：当前源 ELF 摘要 + 当前构建配置摘要（阻断 4）。 */
const MANIFEST_TRUSTED_FIELDS = Object.freeze([
  'sourceElfSha256',
  'configSha256',
  'buildParamsSha256',
]);
const PARTITION_TABLE_PATTERN = /partition[-_]?table/i;
const CONFIG_UNSUPPORTED_FLAGS = Object.freeze([
  'signed', 'secureBoot', 'secure_boot', 'compressed', 'compress', 'merged', 'encrypted',
]);

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function baseName(value) {
  const text = String(value ?? '').replace(/\\/g, '/');
  const index = text.lastIndexOf('/');
  return index >= 0 ? text.slice(index + 1) : text;
}

function dirName(value) {
  const text = String(value ?? '').replace(/\\/g, '/');
  const index = text.lastIndexOf('/');
  return index >= 0 ? text.slice(0, index) : '';
}

function joinPath(base, relative) {
  if (typeof relative !== 'string' || relative === '') return base;
  if (isAbsoluteLike(relative)) return relative;
  if (base === '') return relative;
  const left = base.replace(/[\\/]+$/, '');
  return `${left}/${relative.replace(/^[\\/]+/, '')}`;
}

function isAbsoluteLike(value) {
  return typeof value === 'string' && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value));
}

function looksLikeProjectPath(value) {
  return typeof value === 'string' && value.trim() !== ''
    && (isAbsoluteLike(value.trim()) || /[\\/]/.test(value.trim()));
}

function normalizedComparablePath(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
}

function normalizedFileName(value) {
  return baseName(value).toLowerCase();
}

function boundedOutput(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length <= MAX_CONVERSION_OUTPUT_CHARS) return { text, truncated: false };
  return { text: text.slice(-MAX_CONVERSION_OUTPUT_CHARS), truncated: true };
}

function serializeConversion({ result, outputName, image, extra = {} }) {
  const stdout = boundedOutput(result?.stdout ?? '');
  const stderr = boundedOutput(result?.stderr ?? '');
  const notStarted = result?.notStarted === true;
  return {
    tool: 'elf2image',
    processStarted: !notStarted,
    processesStarted: notStarted ? 0 : 1,
    exitCode: typeof result?.exitCode === 'number' ? result.exitCode : null,
    timedOut: result?.timedOut === true,
    aborted: result?.aborted === true,
    stdout: stdout.text,
    stderr: stderr.text,
    outputTruncated: stdout.truncated || stderr.truncated || result?.outputTruncated === true,
    outputName: typeof outputName === 'string' ? baseName(outputName) : null,
    outputWritten: image !== null && image !== undefined,
    image: image ?? null,
    ...extra,
  };
}

function levelTwoFailure(code, message, { conversion, details, ...extra }) {
  return {
    ok: false,
    result: failure(code, message, {
      ...details === undefined ? {} : { details },
      executed: false,
      processesStarted: conversion?.processesStarted ?? 0,
      conversion: conversion ?? { processStarted: false, processesStarted: 0 },
      outcome: 'not-executed',
      retry: { auto: false },
      ...extra,
    }),
  };
}

function levelOneFailure(code, message, details, extra = {}) {
  return {
    ok: false,
    result: failure(code, message, {
      ...details === undefined ? {} : { details },
      executed: false,
      processesStarted: 0,
      outcome: 'not-executed',
      retry: { auto: false },
      ...extra,
    }),
  };
}

/** 芯片名归一：小写并去掉 `-`/`_`/空白（`ESP32-S3` → `esp32s3`）。 */
export function normalizeChipName(value) {
  return String(value ?? '').toLowerCase().replace(/[\s_-]+/g, '');
}

export function isSupportedEsp32Chip(chip) {
  const normalized = normalizeChipName(chip);
  return /^esp32[a-z0-9]*$/.test(normalized);
}

function chipFamily(chip) {
  const normalized = normalizeChipName(chip);
  if (normalized === 'esp32' || normalized === 'esp32s2' || normalized === 'esp32s3') return 'xtensa';
  if (/^esp32(?:c|h|p)/.test(normalized)) return 'riscv';
  if (normalized === 'stm32u5a5') return 'arm';
  return null;
}

function elfMachineFamily(machine) {
  if (machine === 94) return 'xtensa';
  if (machine === 243) return 'riscv';
  if (machine === 40) return 'arm';
  return null;
}

/** 统一校验 ELF e_machine 与目标 ESP32 芯片架构家族：未知 e_machine 一律拒绝。 */
function validateElfMachineForChip(machine, chip, label = 'ELF') {
  const machineFamily = elfMachineFamily(machine);
  if (machineFamily === null) {
    return {
      ok: false,
      code: 'flash/chip-mismatch',
      message: `${label} machine ${machine} is not a supported architecture (expected xtensa=94, riscv=243 or arm=40)`,
    };
  }
  if (typeof chip === 'string' && chip.trim() !== '') {
    const targetFamily = chipFamily(chip);
    if (targetFamily === null) {
      return {
        ok: false,
        code: 'flash/unsupported',
        message: `Target chip ${chip} has no known ESP32 architecture family`,
      };
    }
    if (machineFamily !== targetFamily) {
      return {
        ok: false,
        code: 'flash/chip-mismatch',
        message: `${label} machine family ${machineFamily} does not match target chip ${chip} (${targetFamily})`,
      };
    }
  }
  return { ok: true, machineFamily };
}

/** 文件头识别：ELF magic → elf；Intel HEX/S-record → unsupported；其余按裸 bin。 */
export function detectFirmwareFormat(buffer) {
  if (!Buffer.isBuffer(buffer)) return { format: 'unsupported', reason: 'not-buffer' };
  if (buffer.length >= 4 && buffer.subarray(0, 4).equals(ELF_MAGIC)) return { format: 'elf' };
  const head = buffer.subarray(0, Math.min(64, buffer.length)).toString('latin1');
  if (/^:[0-9A-Fa-f]{8,}/.test(head) || /^S[0-9]/.test(head)) {
    return { format: 'unsupported', reason: 'hex-or-srec' };
  }
  return { format: 'bin' };
}

/**
 * 结合显式 `format` 与文件头确定格式并校验一致性。
 *
 * @returns {{ok:true, format:'elf'|'bin'} | {ok:false, result:object}}
 */
export function classifyFirmwareFormat(buffer, requested = 'auto') {
  const detected = detectFirmwareFormat(buffer);
  if (requested === 'elf') {
    if (detected.format !== 'elf') {
      return levelOneFailure('flash/format-invalid', 'firmware is not an ELF file (format:"elf" was requested)');
    }
    return { ok: true, format: 'elf' };
  }
  if (requested === 'bin') {
    if (detected.format === 'elf') {
      return levelOneFailure('flash/format-invalid', 'firmware is an ELF file but format:"bin" was requested');
    }
    if (detected.format === 'unsupported') {
      return levelOneFailure('flash/unsupported', 'firmware format is not supported (Intel HEX/S-record)');
    }
    return { ok: true, format: 'bin' };
  }
  if (detected.format === 'unsupported') {
    return levelOneFailure('flash/unsupported', 'firmware format is not supported (Intel HEX/S-record)');
  }
  if (detected.format !== 'elf' && detected.format !== 'bin') {
    return levelOneFailure('flash/format-invalid', 'firmware format could not be identified');
  }
  return { ok: true, format: detected.format };
}

/**
 * 解析 ELF 头与程序头（仅用于格式校验与诊断；段地址绝不作为 Flash 写入偏移）。
 */
export function parseElf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16 || !buffer.subarray(0, 4).equals(ELF_MAGIC)) {
    return { ok: false, reason: 'bad-magic' };
  }
  const bits = buffer[4];
  if (bits !== 1 && bits !== 2) return { ok: false, reason: 'bad-class' };
  if (buffer[5] !== 1) return { ok: false, reason: 'not-little-endian' };
  const headerSize = bits === 1 ? 52 : 64;
  if (buffer.length < headerSize) return { ok: false, reason: 'truncated-header' };
  const type = bits === 1 ? buffer.readUInt16LE(16) : buffer.readUInt16LE(16);
  if (type !== 2 && type !== 3) return { ok: false, reason: 'not-executable' };
  const machine = buffer.readUInt16LE(18);
  let entry;
  let phoff;
  let phentsize;
  let phnum;
  if (bits === 1) {
    entry = buffer.readUInt32LE(24);
    phoff = buffer.readUInt32LE(28);
    phentsize = buffer.readUInt16LE(42);
    phnum = buffer.readUInt16LE(44);
  } else {
    entry = Number(buffer.readBigUInt64LE(24));
    phoff = Number(buffer.readBigUInt64LE(32));
    phentsize = buffer.readUInt16LE(54);
    phnum = buffer.readUInt16LE(56);
  }
  const expectedPhentsize = bits === 1 ? 32 : 56;
  if (!Number.isSafeInteger(phoff) || !Number.isSafeInteger(phnum) || phnum <= 0 || phnum > 1024) {
    return { ok: false, reason: 'bad-program-header-count' };
  }
  if (phentsize < expectedPhentsize) return { ok: false, reason: 'bad-program-header-size' };
  if (phoff + phentsize * phnum > buffer.length) return { ok: false, reason: 'truncated-program-headers' };
  const segments = [];
  for (let index = 0; index < phnum; index += 1) {
    const start = phoff + phentsize * index;
    const pType = buffer.readUInt32LE(start);
    if (pType !== 1) continue; // PT_LOAD
    let pOffset;
    let pVaddr;
    let pPaddr;
    let pFilesz;
    let pMemsz;
    if (bits === 1) {
      pOffset = buffer.readUInt32LE(start + 4);
      pVaddr = buffer.readUInt32LE(start + 8);
      pPaddr = buffer.readUInt32LE(start + 12);
      pFilesz = buffer.readUInt32LE(start + 16);
      pMemsz = buffer.readUInt32LE(start + 20);
    } else {
      pOffset = Number(buffer.readBigUInt64LE(start + 8));
      pVaddr = Number(buffer.readBigUInt64LE(start + 16));
      pPaddr = Number(buffer.readBigUInt64LE(start + 24));
      pFilesz = Number(buffer.readBigUInt64LE(start + 32));
      pMemsz = Number(buffer.readBigUInt64LE(start + 40));
    }
    if (!Number.isSafeInteger(pOffset) || !Number.isSafeInteger(pFilesz) || pOffset < 0 || pFilesz < 0) {
      return { ok: false, reason: 'bad-segment-offset' };
    }
    if (pOffset + pFilesz > buffer.length) return { ok: false, reason: 'truncated-segment' };
    segments.push({ fileOffset: pOffset, vaddr: pVaddr, paddr: pPaddr, filesz: pFilesz, memsz: pMemsz });
  }
  if (segments.length === 0) return { ok: false, reason: 'no-load-segments' };
  return { ok: true, bits, machine, entry, segments };
}

export function parseOffsetValue(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^0x[0-9a-f]+$/i.test(text)) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  if (/^[0-9]+$/.test(text)) {
    const parsed = Number.parseInt(text, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

export function parseSizeValue(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (/^0x[0-9a-f]+$/i.test(text)) {
    const parsed = Number.parseInt(text.slice(2), 16);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  const match = /^([0-9]+(?:\.[0-9]+)?)\s*(K|KB|M|MB|G|GB)?$/i.exec(text);
  if (match === null) return null;
  const base = Number.parseFloat(match[1]);
  const unit = (match[2] ?? '').toUpperCase();
  const factor = unit === 'G' || unit === 'GB' ? 1024 ** 3
    : unit === 'M' || unit === 'MB' ? 1024 ** 2
      : unit === 'K' || unit === 'KB' ? 1024 : 1;
  const parsed = Math.round(base * factor);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseFlashSizeBytes(value) {
  if (typeof value !== 'string' || value.trim() === '' || /^detect$/i.test(value.trim())) return null;
  return parseSizeValue(value);
}

/**
 * 解析 esptool 探测输出中的物理 Flash 容量文本（如 ``8MB``、``8MB (64 Mbit)``、
 * ``Flash memory size: 4MB``）。未知/未报告/非法值一律返回 ``null``，绝不回退到
 * 芯片最大容量猜测。
 */
export function parseFlashCapacityBytes(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || /^(?:detect|unknown|n\/a|none)\b/i.test(text)) return null;
  const match = /([0-9]+(?:\.[0-9]+)?)\s*(KiB|KB|MiB|MB|GiB|GB|K|M|G)\b/i.exec(text);
  if (match === null) return null;
  const base = Number.parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  const factor = unit === 'GIB' || unit === 'GB' || unit === 'G' ? 1024 ** 3
    : unit === 'MIB' || unit === 'MB' || unit === 'M' ? 1024 ** 2
      : 1024;
  const parsed = Math.round(base * factor);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function formatFlashSizeLabel(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
  if (bytes % (1024 ** 2) === 0) return `${bytes / (1024 ** 2)}MB`;
  if (bytes % 1024 === 0) return `${bytes / 1024}KB`;
  return `${bytes}B`;
}

export function formatOffsetHex(value) {
  return `0x${Number(value).toString(16)}`;
}

async function readTextFile(fileSystem, filePath) {
  try {
    const content = await fileSystem.readFile(filePath);
    const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content);
    return { ok: true, buffer, text: buffer.toString('utf8') };
  } catch {
    return { ok: false };
  }
}

async function fileExists(fileSystem, filePath) {
  try {
    const info = await fileSystem.stat(filePath);
    if (typeof info?.isFile === 'function' && !info.isFile()) return null;
    return info;
  } catch {
    return null;
  }
}

async function listDirectory(fileSystem, directory) {
  if (typeof fileSystem.readdir !== 'function') return [];
  try {
    const entries = await fileSystem.readdir(directory);
    if (!Array.isArray(entries)) return [];
    return entries.map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter((name) => typeof name === 'string');
  } catch {
    return [];
  }
}

function searchDirectories({ firmwarePath, scope }) {
  const dirs = [];
  const seen = new Set();
  const add = (directory) => {
    if (typeof directory !== 'string' || directory.trim() === '') return;
    const normalized = directory.replace(/\\/g, '/');
    const key = normalized.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    dirs.push(directory);
  };
  if (typeof firmwarePath === 'string' && firmwarePath !== '') add(dirName(firmwarePath));
  const projectKey = scope?.projectKey;
  if (looksLikeProjectPath(projectKey)) {
    add(projectKey);
    add(joinPath(projectKey, 'build'));
  } else if (typeof projectKey === 'string' && projectKey.trim() !== '') {
    // 非路径项目键不能拿来猜宿主目录；只允许在固件所在目录（或它的 build 子目录）找。
    if (typeof firmwarePath === 'string' && firmwarePath !== '') add(joinPath(dirName(firmwarePath), 'build'));
  }
  return dirs;
}

function collectUnsupportedFlags(source) {
  const flags = [];
  if (source === null || typeof source !== 'object') return flags;
  for (const key of CONFIG_UNSUPPORTED_FLAGS) {
    if (source[key] === true || source[key] === 'true') flags.push(key);
  }
  const flashSettings = source.flash_settings ?? source.flashSettings ?? {};
  if (flashSettings !== null && typeof flashSettings === 'object') {
    for (const key of CONFIG_UNSUPPORTED_FLAGS) {
      if (flashSettings[key] === true || flashSettings[key] === 'true') flags.push(key);
    }
    if (flashSettings.compress === true || flashSettings.compress === 'true') flags.push('compress');
  }
  return flags;
}

function parseFlasherArgsJson(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, message: 'flasher_args.json is not valid JSON' };
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, message: 'flasher_args.json must be a JSON object' };
  }
  const flashFilesRaw = document.flash_files ?? document.flashFiles;
  if (flashFilesRaw === null || typeof flashFilesRaw !== 'object' || Array.isArray(flashFilesRaw)) {
    return { ok: false, message: 'flasher_args.json is missing flash_files' };
  }
  const flashSettings = document.flash_settings ?? document.flashSettings ?? {};
  const extra = document.extra_esptool_args ?? document.extraEsptoolArgs ?? {};
  const flashFiles = [];
  for (const [offsetText, file] of Object.entries(flashFilesRaw)) {
    const offset = parseOffsetValue(offsetText);
    if (offset === null || typeof file !== 'string' || file.trim() === '') {
      return { ok: false, message: 'flasher_args.json has an invalid flash_files entry' };
    }
    flashFiles.push({ offset, file: file.trim() });
  }
  const chip = extra.chip ?? document.chip;
  const flashMode = flashSettings.flash_mode ?? flashSettings.flashMode ?? document.flashMode;
  const flashSize = flashSettings.flash_size ?? flashSettings.flashSize ?? document.flashSize;
  const flashFreq = flashSettings.flash_freq ?? flashSettings.flashFreq ?? document.flashFreq;
  if (typeof chip !== 'string' || chip.trim() === '') {
    return { ok: false, message: 'flasher_args.json is missing extra_esptool_args.chip' };
  }
  if (typeof flashMode !== 'string' || flashMode.trim() === ''
    || typeof flashSize !== 'string' || flashSize.trim() === ''
    || typeof flashFreq !== 'string' || flashFreq.trim() === '') {
    return { ok: false, message: 'flasher_args.json is missing flash_mode/flash_size/flash_freq' };
  }
  const partitionTable = document.partition_table ?? document.partitionTable;
  let partitionTableRef = null;
  if (typeof partitionTable === 'string' && partitionTable.trim() !== '') {
    partitionTableRef = { file: partitionTable.trim() };
  } else if (partitionTable !== null && typeof partitionTable === 'object') {
    partitionTableRef = {
      ...typeof partitionTable.file === 'string' && partitionTable.file.trim() !== ''
        ? { file: partitionTable.file.trim() } : {},
      ...partitionTable.offset !== undefined && parseOffsetValue(partitionTable.offset) !== null
        ? { offset: parseOffsetValue(partitionTable.offset) } : {},
    };
  }
  const app = document.app ?? document.app_partition ?? null;
  return {
    ok: true,
    value: {
      chip: chip.trim(),
      flashMode: flashMode.trim(),
      flashSize: flashSize.trim(),
      flashFreq: flashFreq.trim(),
      flashFiles,
      partitionTable: partitionTableRef,
      app: app !== null && typeof app === 'object' ? {
        ...typeof app.file === 'string' && app.file.trim() !== '' ? { file: app.file.trim() } : {},
        ...parseOffsetValue(app.offset) !== null ? { offset: parseOffsetValue(app.offset) } : {},
        ...parseSizeValue(app.size) !== null ? { size: parseSizeValue(app.size) } : {},
        ...typeof app.label === 'string' && app.label.trim() !== '' ? { label: app.label.trim() } : {},
      } : null,
      unsupportedFlags: collectUnsupportedFlags(document),
    },
  };
}

/**
 * esptool 参数位置规则（v4.8.1 argparse）：
 * 全局选项必须出现在子命令之前；子命令选项（elf2image/write_flash 之后的参数）
 * 绝不能出现在子命令前。对错误顺序返回拒绝原因，不宽松放行。
 */
const GLOBAL_ESPTOOL_OPTIONS = new Set([
  '--chip', '--port', '--baud', '--before', '--after', '--connect-attempts', '--no-stub',
  '--trace', '--override-vddsdio', '--compat', '-p', '-b',
]);
const SUBCOMMAND_OPTION_VALUES = new Set([
  '--flash_mode', '--flash-mode', '--flash-size', '--flash_size', '--flash_freq', '--flash-freq',
  '--output', '--elf-sha256-offset',
  '--pad-to-size', '--pad-to', '--encrypt', '--encrypt-key-file', '--min-rev', '--secure-boot-key-file',
  '--flash-mmu-page-size', '--use-elffile-as-base', '--append-dio', '--dio', '--qio', '--dout', '--qout',
  '--spi-connection', '--verify', '--no-verify', '--force', '--compress', '--no-compress',
  '--input', '--secure-boot-key', '--chip-id', '--flash-size-detection',
]);
const SUBCOMMAND_VALUED_OPTIONS = new Set([
  '--flash_mode', '--flash-mode', '--flash-size', '--flash_size', '--flash_freq', '--flash-freq',
  '--output', '--elf-sha256-offset',
  '--pad-to-size', '--pad-to', '--encrypt-key-file', '--min-rev', '--secure-boot-key-file',
  '--flash-mmu-page-size', '--spi-connection', '--input', '--secure-boot-key',
]);

/** esptool v5 废弃选项名 -> 新拼写；仅在已证实 v5 时改写发送给工具的 argv。 */
const ESPTOOL_V5_OPTION_RENAMES = Object.freeze({
  '--flash_mode': '--flash-mode',
  '--flash_size': '--flash-size',
  '--flash_freq': '--flash-freq',
  '--use_segments': '--use-segments',
  '--ignore_flash_encryption_efuse_setting': '--ignore-flash-enc-efuse',
  '--fill-flash-size': '--pad-to-size',
  '--no-diff-verify': '--trust-flash-content',
});

const ESPTOOL_FLASH_OPTION_CANONICAL = Object.freeze({
  '--flash-mode': '--flash_mode',
  '--flash-size': '--flash_size',
  '--flash-freq': '--flash_freq',
});

export function adaptEsptoolSubcommandOptions(options, commandStyle) {
  const list = Array.isArray(options) ? options : [];
  if (commandStyle !== 'v5') return [...list];
  return list.map((token) => {
    if (typeof token !== 'string' || !token.startsWith('--')) return token;
    const equal = token.indexOf('=');
    const key = equal >= 0 ? token.slice(0, equal) : token;
    const renamed = ESPTOOL_V5_OPTION_RENAMES[key];
    if (renamed === undefined) return token;
    return equal >= 0 ? `${renamed}${token.slice(equal)}` : renamed;
  });
}

export function checkEsptoolArgvOrder(args, { requireSubcommand = true } = {}) {
  const list = Array.isArray(args) ? args : [];
  const subcommandIndex = list.findIndex((token) => typeof token === 'string'
    && ['elf2image', 'write_flash', 'write-flash', 'erase_flash', 'erase-flash', 'chip_id', 'chip-id', 'flash_id', 'flash-id'].includes(token));
  const limit = subcommandIndex >= 0 ? subcommandIndex : list.length;
  for (let index = 0; index < limit; index += 1) {
    const token = list[index];
    if (typeof token !== 'string') continue;
    const key = token.includes('=') ? token.slice(0, token.indexOf('=')) : token;
    if (SUBCOMMAND_OPTION_VALUES.has(key)) {
      return { ok: false, message: `esptool option ${key} must follow the elf2image/write_flash subcommand` };
    }
    if (GLOBAL_ESPTOOL_OPTIONS.has(key)) {
      if (!token.includes('=') && SUBCOMMAND_VALUED_OPTIONS.has(key)) continue;
      index += 1;
      continue;
    }
    if (key.startsWith('--')) {
      return { ok: false, message: `unknown esptool global option ${key}` };
    }
  }
  if (subcommandIndex < 0 && requireSubcommand) return { ok: false, message: 'esptool subcommand is missing' };
  return { ok: true, subcommand: subcommandIndex >= 0 ? list[subcommandIndex] : null, subcommandIndex };
}

function parseFlashProjectArgs(text, { requireChip = true } = {}) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const canonicalFlashKey = (token) => ESPTOOL_FLASH_OPTION_CANONICAL[token] ?? token;
  const withValue = new Set([
    '--flash_mode', '--flash-mode', '--flash_size', '--flash-size', '--flash_freq', '--flash-freq',
    '--chip', '--before', '--after', '--port', '--baud', '--flash-spi-pins', '--elf-sha256-offset',
  ]);
  const globalOptions = [];
  const elf2imageOptions = [];
  const flashFiles = [];
  let inWrite = false;
  let inElf2Image = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.startsWith('--') && token.includes('=')) {
      const [rawKey, ...rest] = token.split('=');
      const key = canonicalFlashKey(rawKey);
      (inElf2Image ? elf2imageOptions : globalOptions).push(key, rest.join('='));
      continue;
    }
    if (token === 'write_flash' || token === 'write-flash') {
      inWrite = true;
      inElf2Image = false;
      continue;
    }
    if (token === 'elf2image') {
      inElf2Image = true;
      inWrite = false;
      continue;
    }
    // IDF v5.4.2 主参数文件：`--chip` 与全局选项可在 `write_flash`/`write-flash` 之前或之后出现，
    // 但子命令选项（--flash_mode/--elf-sha256-offset 等）不得出现在 `elf2image` 之前。
    if (withValue.has(token)) {
      const value = tokens[index + 1];
      if (typeof value !== 'string' || value === '') {
        return { ok: false, message: `${token} is missing its value` };
      }
      globalOptions.push(canonicalFlashKey(token), value);
      index += 1;
      continue;
    }
    // 子命令选项（例如 --elf-sha256-offset 0xb0）必须透传到 elf2image 参数。
    if (SUBCOMMAND_OPTION_VALUES.has(token)) {
      if (inElf2Image) {
        if (SUBCOMMAND_VALUED_OPTIONS.has(token)) {
          const value = tokens[index + 1];
          if (typeof value !== 'string' || value.startsWith('-')) {
            return { ok: false, message: `${token} is missing its value` };
          }
          elf2imageOptions.push(token, value);
          index += 1;
        } else {
          elf2imageOptions.push(token);
        }
      } else {
        globalOptions.push(token);
      }
      continue;
    }
    if (token.startsWith('-')) continue;
    if (!inWrite) continue;
    const offset = parseOffsetValue(token);
    if (offset !== null) {
      const file = tokens[index + 1];
      if (typeof file !== 'string' || file.startsWith('-')) {
        return { ok: false, message: 'flash_project_args has an offset without a firmware file' };
      }
      flashFiles.push({ offset, file });
      index += 1;
    }
  }
  const values = {};
  for (let index = 0; index < globalOptions.length; index += 1) {
    if (globalOptions[index].startsWith('--')) values[globalOptions[index]] = globalOptions[index + 1];
  }
  // IDF v5.4.2 主参数文件里的 --flash_mode/--flash_size/--flash_freq 是 elf2image 选项，
  // 不属于 esptool 全局选项；移到 elf2image 之后，避免位置规则误判。
  const fromMain = [];
  const keptGlobal = [];
  for (let index = 0; index < globalOptions.length; index += 1) {
    const token = globalOptions[index];
    if (SUBCOMMAND_OPTION_VALUES.has(token)) {
      if (SUBCOMMAND_VALUED_OPTIONS.has(token)) {
        fromMain.push(token, globalOptions[index + 1]);
        index += 1;
      } else {
        fromMain.push(token);
      }
    } else {
      keptGlobal.push(token);
    }
  }
  // 顺序校验：子命令选项不得落在子命令前（esptool v4.8.1 argparse 位置规则）。
  const grammar = checkEsptoolArgvOrder(keptGlobal, { requireSubcommand: false });
  if (!grammar.ok) return { ok: false, message: `flash_project_args: ${grammar.message}` };
  const chip = values['--chip'];
  const flashMode = values['--flash_mode'];
  const flashSize = values['--flash_size'];
  const flashFreq = values['--flash_freq'];
  if (!flashMode || !flashSize || !flashFreq || (requireChip && !chip)) {
    return { ok: false, message: 'flash_project_args is missing --chip/--flash_mode/--flash_size/--flash_freq' };
  }
  const partitionTable = flashFiles.find((entry) => PARTITION_TABLE_PATTERN.test(entry.file) || /partition/i.test(baseName(entry.file)));
  return {
    ok: true,
    value: {
      chip,
      flashMode,
      flashSize,
      flashFreq,
      flashFiles,
      globalOptions: keptGlobal,
      elf2imageOptions: [...fromMain, ...elf2imageOptions],
      partitionTable: partitionTable === undefined ? null : { file: partitionTable.file, offset: partitionTable.offset },
      app: null,
      unsupportedFlags: [],
    },
  };
}

function parseExplicitFlashConfig(text) {
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    return { ok: false, message: 'project flash config is not valid JSON' };
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { ok: false, message: 'project flash config must be a JSON object' };
  }
  const flashFilesRaw = document.flashFiles ?? document.flash_files;
  const flashFiles = [];
  if (Array.isArray(flashFilesRaw)) {
    for (const entry of flashFilesRaw) {
      const offset = parseOffsetValue(entry?.offset);
      if (offset === null || typeof entry?.file !== 'string' || entry.file.trim() === '') {
        return { ok: false, message: 'project flash config has an invalid flashFiles entry' };
      }
      flashFiles.push({ offset, file: entry.file.trim() });
    }
  } else if (flashFilesRaw !== null && typeof flashFilesRaw === 'object') {
    for (const [offsetText, file] of Object.entries(flashFilesRaw)) {
      const offset = parseOffsetValue(offsetText);
      if (offset === null || typeof file !== 'string' || file.trim() === '') {
        return { ok: false, message: 'project flash config has an invalid flashFiles entry' };
      }
      flashFiles.push({ offset, file: file.trim() });
    }
  }
  const chip = document.chip;
  const flashMode = document.flashMode ?? document.flash_mode;
  const flashSize = document.flashSize ?? document.flash_size;
  const flashFreq = document.flashFreq ?? document.flash_freq;
  if (typeof chip !== 'string' || chip.trim() === ''
    || typeof flashMode !== 'string' || flashMode.trim() === ''
    || typeof flashSize !== 'string' || flashSize.trim() === ''
    || typeof flashFreq !== 'string' || flashFreq.trim() === '') {
    return { ok: false, message: 'project flash config requires chip, flashMode, flashSize and flashFreq' };
  }
  const tableRaw = document.partitionTable ?? document.partition_table;
  let partitionTable = null;
  if (typeof tableRaw === 'string' && tableRaw.trim() !== '') {
    partitionTable = {
      file: tableRaw.trim(),
      ...parseOffsetValue(document.partitionTableOffset ?? document.partition_table_offset) !== null
        ? { offset: parseOffsetValue(document.partitionTableOffset ?? document.partition_table_offset) } : {},
    };
  } else if (tableRaw !== null && typeof tableRaw === 'object') {
    partitionTable = {
      ...typeof tableRaw.file === 'string' && tableRaw.file.trim() !== '' ? { file: tableRaw.file.trim() } : {},
      ...parseOffsetValue(tableRaw.offset) !== null ? { offset: parseOffsetValue(tableRaw.offset) } : {},
    };
  } else if (parseOffsetValue(document.partitionTableOffset ?? document.partition_table_offset) !== null) {
    partitionTable = { offset: parseOffsetValue(document.partitionTableOffset ?? document.partition_table_offset) };
  }
  const appRaw = document.app ?? null;
  const app = appRaw !== null && typeof appRaw === 'object' ? {
    ...typeof appRaw.file === 'string' && appRaw.file.trim() !== '' ? { file: appRaw.file.trim() } : {},
    ...parseOffsetValue(appRaw.offset) !== null ? { offset: parseOffsetValue(appRaw.offset) } : {},
    ...parseSizeValue(appRaw.size) !== null ? { size: parseSizeValue(appRaw.size) } : {},
    ...typeof appRaw.label === 'string' && appRaw.label.trim() !== '' ? { label: appRaw.label.trim() } : {},
  } : null;
  return {
    ok: true,
    value: {
      chip: chip.trim(),
      flashMode: flashMode.trim(),
      flashSize: flashSize.trim(),
      flashFreq: flashFreq.trim(),
      flashFiles,
      partitionTable,
      app,
      unsupportedFlags: collectUnsupportedFlags(document),
    },
  };
}

function isEspflashConfigName(fileName) {
  const normalized = String(fileName ?? '').replace(/\\/g, '/').toLowerCase();
  return normalized === ESPFLASH_DOT_CARGO_CONFIG
    || ESPFLASH_CONFIG_FILE_NAMES.some((name) => normalized === name || normalized.endsWith(`/${name}`));
}

function splitRunnerCommandLine(text) {
  const tokens = [];
  let current = '';
  let quote = null;
  for (const ch of String(text ?? '')) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current !== '') {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current !== '') tokens.push(current);
  return tokens;
}

function stripTomlComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote !== null) {
      if (ch === quote && line[index - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, index);
  }
  return line;
}

function parseTomlStringValue(raw) {
  const text = String(raw ?? '').trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(text)) {
    try {
      const parsed = JSON.parse(text);
      return typeof parsed === 'string' ? parsed : null;
    } catch {
      return null;
    }
  }
  if (/^'[^']*'$/.test(text)) return text.slice(1, -1);
  return null;
}

function parseCargoTargetSection(sectionName) {
  if (!sectionName.startsWith('target.')) return { kind: 'other' };
  const rawKey = sectionName.slice('target.'.length).trim();
  if (rawKey === '') return { kind: 'unsupported', raw: rawKey };
  let key = rawKey;
  if ((rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))) {
    key = rawKey.slice(1, -1);
  }
  if (key === '' || /^cfg\s*\(/i.test(key) || !/^[A-Za-z0-9_.-]+$/.test(key)) {
    return { kind: 'unsupported', raw: rawKey };
  }
  return { kind: 'target', key };
}

function normalizeCargoTargetKey(value) {
  return String(value ?? '').trim().toLowerCase();
}

/** 从 Cargo 交叉目标输出路径 target/<triple>/<profile>/... 推断 ELF 所属 target。 */
function cargoTargetFromFirmwarePath(firmwarePath) {
  if (typeof firmwarePath !== 'string' || firmwarePath.trim() === '') return null;
  const parts = firmwarePath.replace(/\\/g, '/').split('/').filter(Boolean);
  let targetIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    if (parts[index].toLowerCase() === 'target') targetIndex = index;
  }
  if (targetIndex < 0 || targetIndex + 1 >= parts.length) return null;
  const candidate = parts[targetIndex + 1];
  if (candidate === '' || /^(?:debug|release|doc|package)$/i.test(candidate)) return null;
  if (!/^[A-Za-z0-9_.-]+$/.test(candidate)) return null;
  return candidate;
}

/**
 * Rust / espflash（cargo-esp-config / .cargo/config.toml）runner 配置解析：
 * - 只从 `[target.<triple>]` 节读取 runner；非 target 节（如 `[build]`）的 runner 不占位；
 * - 按 ELF 所属 target（`target/<triple>/...`）或 `[build].target` 选择唯一 runner；
 *   两者冲突、多个 target 且无线索、cfg/数组等不支持语法都明确拒绝，禁止猜选；
 * - 只从所选 espflash runner 读取 --chip / --flash-size / --flash-mode / --flash-freq /
 *   --partition-table / --partition-table-offset；
 * - 缺 --chip 时才从所选 Cargo target triple（如 xtensa-esp32s3-none-elf）推断；
 * - 缺 --flash-size 拒绝（不猜容量）；flash_mode/flash_freq 采用 espflash 默认 dio/80m；
 * - 没有 espflash runner 的 TOML（例如只放 [env] 的 cargo-esp-config.toml）返回
 *   value:null，由发现阶段跳过，不算损坏配置。
 */
function parseEspflashTomlConfig(text, { firmwarePath = null } = {}) {
  const targetRunners = new Map();
  const conditionalRunners = [];
  const nonTargetEspflashRunners = [];
  let buildTarget = null;
  let buildTargetUnsupported = null;
  let buildTargetSeen = false;
  const targetSectionsSeen = new Set();
  let active = { kind: 'other', section: '', target: null, rawTarget: null, runnerSeen: false };

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (line === '') continue;
    const section = /^\[([^\[\]]+)\]$/.exec(line);
    if (section !== null) {
      const name = section[1].trim();
      const parsedTarget = parseCargoTargetSection(name);
      active = {
        kind: parsedTarget.kind,
        section: name,
        target: parsedTarget.key ?? null,
        rawTarget: parsedTarget.raw ?? null,
        runnerSeen: false,
      };
      if (parsedTarget.kind === 'target') {
        const key = normalizeCargoTargetKey(parsedTarget.key);
        if (targetSectionsSeen.has(key)) {
          return { ok: false, message: `duplicate Cargo target section [${name}]` };
        }
        targetSectionsSeen.add(key);
      }
      continue;
    }
    if (/^runner\s*=/.test(line)) {
      const runnerValue = parseTomlStringValue(line.replace(/^runner\s*=\s*/, ''));
      if (active.kind === 'other') {
        if (runnerValue !== null && /espflash/i.test(runnerValue)) {
          nonTargetEspflashRunners.push({ section: active.section === '' ? '(root)' : active.section, runner: runnerValue });
        }
        continue;
      }
      const value = runnerValue;
      if (value === null) {
        return { ok: false, message: `unsupported TOML runner assignment in [${active.section}] (single-line string required)` };
      }
      if (active.runnerSeen) {
        return { ok: false, message: `duplicate runner assignment in [${active.section}]` };
      }
      active.runnerSeen = true;
      if (active.kind === 'target') {
        targetRunners.set(normalizeCargoTargetKey(active.target), { target: active.target, runner: value });
      } else {
        conditionalRunners.push({ target: active.rawTarget ?? active.section, runner: value });
      }
      continue;
    }
    if (active.kind === 'other' && active.section === 'build' && /^target\s*=/.test(line)) {
      if (buildTargetSeen) return { ok: false, message: 'duplicate Cargo [build].target assignment' };
      buildTargetSeen = true;
      const rhs = line.replace(/^target\s*=\s*/, '').trim();
      if (rhs.startsWith('[')) {
        buildTargetUnsupported = 'Cargo [build].target arrays are not supported; cannot choose a single ELF target';
        continue;
      }
      const value = parseTomlStringValue(rhs);
      if (value === null || value.trim() === '') {
        buildTargetUnsupported = 'Cargo [build].target must be a single string';
        continue;
      }
      buildTarget = value.trim();
    }
  }

  if (buildTargetUnsupported !== null) return { ok: false, message: buildTargetUnsupported };
  if (conditionalRunners.some((entry) => /espflash/i.test(entry.runner))) {
    return {
      ok: false,
      message: `unsupported Cargo runner target selector (${conditionalRunners.map((entry) => entry.target).join(', ')}); cannot bind espflash layout to the ELF target`,
    };
  }
  const pathTarget = cargoTargetFromFirmwarePath(firmwarePath);
  if (pathTarget !== null && buildTarget !== null
    && normalizeCargoTargetKey(pathTarget) !== normalizeCargoTargetKey(buildTarget)) {
    return {
      ok: false,
      message: `ELF target ${pathTarget} does not match Cargo [build].target ${buildTarget}; refusing to guess flash layout`,
    };
  }
  const actualTarget = pathTarget ?? buildTarget ?? null;
  let selected = null;
  if (actualTarget !== null) {
    selected = targetRunners.get(normalizeCargoTargetKey(actualTarget)) ?? null;
    if (selected === null) {
      if (targetRunners.size === 0) {
        if (nonTargetEspflashRunners.length > 0) {
          return {
            ok: false,
            message: `espflash runner outside [target.<triple>] is not supported (${nonTargetEspflashRunners.map((entry) => entry.section).join(', ')})`,
          };
        }
        return { ok: true, value: null };
      }
      return {
        ok: false,
        message: `no Cargo runner for ELF target ${actualTarget}; configured targets: ${[...targetRunners.values()].map((entry) => entry.target).join(', ')}`,
      };
    }
  } else if (targetRunners.size === 0) {
    if (nonTargetEspflashRunners.length > 0) {
      return {
        ok: false,
        message: `espflash runner outside [target.<triple>] is not supported (${nonTargetEspflashRunners.map((entry) => entry.section).join(', ')})`,
      };
    }
    return { ok: true, value: null };
  } else if (targetRunners.size > 1) {
    return {
      ok: false,
      ambiguous: true,
      message: `multiple Cargo target runners (${[...targetRunners.values()].map((entry) => entry.target).join(', ')}) and no ELF target or build.target to choose one`,
    };
  } else {
    selected = [...targetRunners.values()][0];
  }
  const runner = selected.runner;
  if (!/espflash/i.test(runner)) return { ok: true, value: null };
  const tokens = splitRunnerCommandLine(runner);
  // 复审4：必须校验真实 runner 可执行项（首个 argv），不能只在参数串里搜 espflash 子串；
  // 允许 espflash/cargo-espflash，或 `cargo espflash`；echo/sh/wrapper 等一律拒绝。
  const executableName = (token) => String(token ?? '').replace(/\\/g, '/').split('/').pop().toLowerCase();
  let espflashIndex = -1;
  if (tokens.length > 0 && /^(?:cargo-)?espflash(?:\.exe)?$/.test(executableName(tokens[0]))) {
    espflashIndex = 0;
  } else if (tokens.length > 1 && /^cargo(?:\.exe)?$/.test(executableName(tokens[0]))
    && /^espflash(?:\.exe)?$/.test(executableName(tokens[1]))) {
    espflashIndex = 1;
  }
  if (espflashIndex < 0) {
    return {
      ok: false,
      message: `unsupported espflash runner executable for [target.${selected.target}]: runner must invoke espflash or cargo espflash`,
    };
  }
  const options = {};
  for (let index = espflashIndex + 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('-')) continue;
    const equal = token.indexOf('=');
    const key = equal >= 0 ? token.slice(0, equal) : token;
    let value = equal >= 0 ? token.slice(equal + 1) : undefined;
    const takesValue = ['--chip', '-c', '--flash-size', '--flash_mode', '--flash-mode',
      '--flash-freq', '--flash_freq', '--partition-table', '--partition-table-offset'].includes(key);
    if (!takesValue) continue;
    if (value === undefined) {
      const next = tokens[index + 1];
      if (typeof next !== 'string' || next.startsWith('-')) {
        return { ok: false, message: `espflash runner option ${key} is missing its value` };
      }
      value = next;
      index += 1;
    }
    if (key === '--chip' || key === '-c') options.chip = value;
    else if (key === '--flash-size') options.flashSize = value;
    else if (key === '--flash_mode' || key === '--flash-mode') options.flashMode = value;
    else if (key === '--flash-freq' || key === '--flash_freq') options.flashFreq = value;
    else if (key === '--partition-table') options.partitionTable = value;
    else if (key === '--partition-table-offset') options.partitionTableOffset = value;
  }
  const targetTriple = selected.target ?? actualTarget ?? '';
  let inferredChip = null;
  if (targetTriple !== '') {
    const inferred = /^(?:xtensa|riscv32[a-z0-9]*)-(esp32[a-z0-9]*)-/i.exec(targetTriple);
    if (inferred !== null) inferredChip = inferred[1];
  }
  if (options.chip !== undefined && inferredChip !== null
    && normalizeChipName(options.chip) !== normalizeChipName(inferredChip)) {
    return {
      ok: false,
      message: `espflash runner --chip ${options.chip} conflicts with Cargo target ${targetTriple} (${inferredChip})`,
    };
  }
  const chip = options.chip ?? inferredChip;
  if (chip === null || chip.trim() === '') {
    return { ok: false, message: 'espflash runner is missing --chip (and no ESP32 Cargo target triple was found)' };
  }
  if (typeof options.flashSize !== 'string' || options.flashSize.trim() === '') {
    return { ok: false, message: 'espflash runner is missing --flash-size; physical/declared flash size cannot be guessed' };
  }
  const flashSizeBytes = parseFlashSizeBytes(options.flashSize);
  if (flashSizeBytes === null || flashSizeBytes <= 0) {
    return { ok: false, message: `espflash runner has an invalid --flash-size ${options.flashSize}` };
  }
  let partitionOffset = 0x8000;
  if (options.partitionTableOffset !== undefined) {
    const parsedOffset = parseOffsetValue(options.partitionTableOffset);
    if (parsedOffset === null) {
      return { ok: false, message: `espflash runner has an invalid --partition-table-offset ${options.partitionTableOffset}` };
    }
    partitionOffset = parsedOffset;
  }
  const partitionTable = {
    ...(typeof options.partitionTable === 'string' && options.partitionTable.trim() !== ''
      ? { file: options.partitionTable.trim() } : {}),
    offset: partitionOffset,
  };
  return {
    ok: true,
    value: {
      chip: chip.trim(),
      flashMode: options.flashMode ?? 'dio',
      flashSize: formatFlashSizeLabel(flashSizeBytes),
      flashFreq: options.flashFreq ?? '80m',
      flashFiles: [],
      partitionTable,
      app: null,
      unsupportedFlags: [],
      espflash: true,
      cargoTarget: selected.target,
    },
  };
}

function parseConfigDocument(fileName, text, options = {}) {
  if (fileName === 'flasher_args.json') return parseFlasherArgsJson(text);
  if (fileName === 'flash_project_args') return parseFlashProjectArgs(text, options);
  if (fileName === 'skylight-flash-config.json') return parseExplicitFlashConfig(text);
  if (isEspflashConfigName(fileName)) return parseEspflashTomlConfig(text, options);
  return { ok: false, message: `unsupported config file ${fileName}` };
}

function normalizeConfigParsed(parsed, { configName, configPath, configDir, configSha256, allowSubArgs = false }) {
  if (parsed.flashFiles.length === 0 && !allowSubArgs && parsed.espflash !== true) {
    return { ok: false, message: `${configName} has no flash files` };
  }
  const seenOffsets = new Set();
  const seenFiles = new Set();
  const flashFiles = [];
  for (const entry of parsed.flashFiles) {
    if (seenOffsets.has(entry.offset)) {
      return { ok: false, message: `${configName} maps two files to offset ${formatOffsetHex(entry.offset)}` };
    }
    seenOffsets.add(entry.offset);
    const fileKey = normalizedComparablePath(entry.file);
    if (seenFiles.has(fileKey)) {
      return { ok: false, message: `${configName} maps file ${entry.file} to multiple offsets` };
    }
    seenFiles.add(fileKey);
    flashFiles.push({ offset: entry.offset, offsetHex: formatOffsetHex(entry.offset), file: entry.file });
  }
  // 显式 skylight-flash-config.json 允许 U5（OpenOCD SWD 烧录绑定）；其余 ESP-IDF/espflash
  // 配置仍只接受 ESP32 系列，避免把普通构建配置误当 ARM 目标。
  const explicitArmChip = configName === 'skylight-flash-config.json'
    && normalizeChipName(parsed.chip) === 'stm32u5a5';
  if (!allowSubArgs && !isSupportedEsp32Chip(parsed.chip) && !explicitArmChip) {
    return { ok: false, unsupported: true, message: `chip ${parsed.chip} is not a supported ESP32 series chip` };
  }
  const flashSizeBytes = parseFlashSizeBytes(parsed.flashSize);
  if (flashSizeBytes === null || flashSizeBytes <= 0) {
    return { ok: false, message: `${configName} has an invalid flash_size ${parsed.flashSize}` };
  }
  if (!/^(?:dio|qio|dout|qout|opi|fast_read|slow_read)$/i.test(parsed.flashMode)) {
    return { ok: false, message: `${configName} has an unsupported flash_mode ${parsed.flashMode}` };
  }
  if (!/^[0-9]+[mk]$/i.test(parsed.flashFreq)) {
    return { ok: false, message: `${configName} has an invalid flash_freq ${parsed.flashFreq}` };
  }
  if (parsed.unsupportedFlags.length > 0) {
    return {
      ok: false,
      unsupported: true,
      message: `compressed/signed/merged firmware is not supported (${parsed.unsupportedFlags.join(', ')})`,
    };
  }
  return {
    ok: true,
    value: {
      configName,
      configPath,
      configDir,
      configSha256,
      chip: parsed.chip,
      chipNormalized: allowSubArgs ? null : normalizeChipName(parsed.chip),
      flashMode: parsed.flashMode,
      flashSize: parsed.flashSize,
      flashSizeBytes,
      flashFreq: parsed.flashFreq,
      flashFiles: flashFiles.sort((left, right) => left.offset - right.offset),
      partitionTable: parsed.partitionTable,
      app: parsed.app,
      espflash: parsed.espflash === true,
      cargoTarget: parsed.cargoTarget ?? null,
      globalOptions: allowSubArgs ? null : parsed.globalOptions ?? null,
      elf2imageOptions: parsed.elf2imageOptions ?? null,
    },
  };
}

function configSignature(config) {
  return JSON.stringify({
    chip: config.chipNormalized,
    flashMode: config.flashMode.toLowerCase(),
    flashSizeBytes: config.flashSizeBytes,
    flashFreq: config.flashFreq.toLowerCase(),
    flashFiles: config.flashFiles.map((entry) => [entry.offset, normalizedComparablePath(entry.file)]),
    // 复审5：非 Cargo 配置不写入 cargoTarget 键，保持旧 configSha256 字节级兼容；
    // 只有真正的 Cargo 目标配置才把 cargoTarget 绑定进签名。
    ...(typeof config.cargoTarget === 'string' && config.cargoTarget !== '' ? { cargoTarget: config.cargoTarget } : {}),
    partitionTable: config.partitionTable === null ? null : {
      file: config.partitionTable.file === undefined ? null : normalizedComparablePath(config.partitionTable.file),
      offset: config.partitionTable.offset ?? null,
    },
    app: config.app === null ? null : {
      file: config.app.file === undefined ? null : normalizedComparablePath(config.app.file),
      offset: config.app.offset ?? null,
      size: config.app.size ?? null,
      label: config.app.label ?? null,
    },
    elf2imageOptions: config.elf2imageOptions === null ? null : [...config.elf2imageOptions],
  });
}

/**
 * IDF v5.4.2 将主参数与子参数分文件生成（`flasher_args.json` + `flash_project_args` 的
 * `write_flash_args` 等）。主参数文件提供 flash_files/chip/全局选项，子参数文件提供
 * elf2image 构建参数；两者合并成一份构建配置，避免邻接文件互相判冲突。
 */
function dedupeSubcommandOptions(options) {
  const result = [];
  const seen = new Set();
  for (let index = 0; index < options.length; index += 1) {
    const key = options[index];
    if (SUBCOMMAND_VALUED_OPTIONS.has(key)) {
      const pair = `${key}=${options[index + 1] ?? ''}`;
      if (!seen.has(pair)) {
        seen.add(pair);
        result.push(key, options[index + 1]);
      }
      index += 1;
    } else if (!seen.has(key)) {
      seen.add(key);
      result.push(key);
    }
  }
  return result;
}

async function discoverConfigs({ fileSystem, firmwarePath, scope }) {
  const directories = searchDirectories({ firmwarePath, scope });
  const candidates = [];
  const seenPaths = new Set();
  for (const directory of directories) {
    const entries = new Set(await listDirectory(fileSystem, directory));
    for (const name of CONFIG_FILE_NAMES) {
      let found = entries.size === 0 ? name : (entries.has(name) ? name : null);
      if (found === null) continue;
      const configPath = joinPath(directory, found);
      const key = configPath.replace(/\\/g, '/').toLowerCase();
      if (seenPaths.has(key)) continue;
      if (entries.size === 0) {
        const exists = await fileExists(fileSystem, configPath);
        if (exists === null) continue;
      }
      seenPaths.add(key);
      candidates.push({ configPath, configName: found, configDir: directory });
    }
  }
  // Rust/espflash 配置常见于工程根目录或 .cargo/config.toml，而 ELF 常在 target/ 深层；
  // 额外向上查找有限层（只认 espflash 配置文件名，不扩大 ESP-IDF 配置发现范围）。
  const espflashDirectories = [];
  const seenEspflashDirs = new Set();
  const addEspflashDirectory = (directory) => {
    if (typeof directory !== 'string' || directory.trim() === '') return;
    const normalized = directory.replace(/\\/g, '/');
    const key = normalized.toLowerCase();
    if (seenEspflashDirs.has(key)) return;
    seenEspflashDirs.add(key);
    espflashDirectories.push(directory);
  };
  for (const directory of directories) {
    addEspflashDirectory(directory);
    let parent = dirName(directory);
    for (let depth = 0; depth < 4 && parent !== '' && parent !== directory; depth += 1) {
      addEspflashDirectory(parent);
      const next = dirName(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  for (const directory of espflashDirectories) {
    const entries = new Set(await listDirectory(fileSystem, directory));
    const names = [
      ...ESPFLASH_CONFIG_FILE_NAMES.filter((name) => entries.size === 0 || entries.has(name)),
      ESPFLASH_DOT_CARGO_CONFIG,
    ];
    for (const name of names) {
      const configPath = joinPath(directory, name);
      const key = configPath.replace(/\\/g, '/').toLowerCase();
      if (seenPaths.has(key)) continue;
      // 文件名命中也需要实际存在（尤其是 entries.size === 0 的替身/残缺目录枚举）。
      const exists = await fileExists(fileSystem, configPath);
      if (exists === null) continue;
      seenPaths.add(key);
      candidates.push({ configPath, configName: name, configDir: directory });
    }
  }
  if (candidates.length === 0) {
    return levelOneFailure(
      'flash/config-missing',
      'project flash configuration (flasher_args.json / flash_project_args / skylight-flash-config.json / cargo-config.toml) was not found',
    );
  }
  const parsedConfigs = [];
  for (const candidate of candidates) {
    const read = await readTextFile(fileSystem, candidate.configPath);
    if (!read.ok) {
      return levelOneFailure('flash/config-invalid', `${candidate.configName} cannot be read`);
    }
    // 主参数文件（含 --chip）与子参数文件（只有 elf2image/子命令选项）分开解析。
    const isSubArgs = candidate.configName === 'flash_project_args' && !read.text.includes('--chip');
    if (isSubArgs) {
      const tokens = read.text.split(/\s+/).filter(Boolean);
      if (tokens.length > 0 && !GLOBAL_ESPTOOL_OPTIONS.has(tokens[0]) && !SUBCOMMAND_OPTION_VALUES.has(tokens[0])) {
        return levelOneFailure('flash/config-invalid', `${candidate.configName}: invalid leading token ${tokens[0]}`);
      }
    }
    const parsed = parseConfigDocument(candidate.configName, read.text, { requireChip: !isSubArgs, firmwarePath });
    if (!parsed.ok) {
      return levelOneFailure(
        parsed.ambiguous ? 'flash/config-ambiguous' : 'flash/config-invalid',
        `${candidate.configName}: ${parsed.message}`,
      );
    }
    if (parsed.value === null) continue;
    const normalized = normalizeConfigParsed(parsed.value, {
      configName: candidate.configName,
      configPath: candidate.configPath,
      configDir: candidate.configDir,
      configSha256: sha256Hex(read.buffer),
      allowSubArgs: isSubArgs,
    });
    if (!normalized.ok) {
      return levelOneFailure(
        normalized.unsupported ? 'flash/unsupported' : 'flash/config-invalid',
        normalized.message,
      );
    }
    parsedConfigs.push(normalized.value);
  }
  if (parsedConfigs.length === 0) {
    return levelOneFailure(
      'flash/config-missing',
      'project flash configuration (flasher_args.json / flash_project_args / skylight-flash-config.json / cargo-config.toml) was not found',
    );
  }
  // 主参数文件优先；子参数文件只提供 elf2image 选项，不参与等价性判冲突。
  const primaryCandidates = parsedConfigs.filter((config) => config.configName !== 'flash_project_args');
  const subCandidates = parsedConfigs.filter((config) => config.configName === 'flash_project_args');
  if (primaryCandidates.length === 0) {
    return levelOneFailure('flash/config-invalid', 'flash_project_args is missing --chip/--flash_mode/--flash_size/--flash_freq');
  }
  const signatures = new Set(primaryCandidates.map(configSignature));
  if (signatures.size > 1) {
    return levelOneFailure(
      'flash/config-ambiguous',
      `multiple project flash configs disagree: ${primaryCandidates.map((config) => config.configName).join(', ')}`,
    );
  }
  // 复审4：相对路径（如 partitions.csv）必须绑定到实际有效配置来源目录；多个独立
  // 配置来源即使文本/摘要相同也无法证明唯一来源，禁止按文件名优先级替用户选布局。
  if (primaryCandidates.length > 1) {
    return levelOneFailure(
      'flash/config-ambiguous',
      `multiple project flash config sources found (${primaryCandidates.map((config) => config.configName).join(', ')}); refusing to choose a flash layout automatically`,
    );
  }
  const priority = [...CONFIG_FILE_NAMES, ...ESPFLASH_CONFIG_FILE_NAMES, ESPFLASH_DOT_CARGO_CONFIG];
  primaryCandidates.sort((left, right) => priority.indexOf(left.configName) - priority.indexOf(right.configName));
  const config = primaryCandidates[0];
  config.elf2imageOptions = dedupeSubcommandOptions([
    '--flash_mode', config.flashMode,
    '--flash_size', config.flashSize,
    '--flash_freq', config.flashFreq,
    ...config.elf2imageOptions ?? [],
  ]);
  for (const sub of subCandidates) {
    if (sub.chipNormalized !== null && sub.chipNormalized !== config.chipNormalized) {
      return levelOneFailure(
        'flash/config-ambiguous',
        `project flash configs disagree: ${config.configName}, ${sub.configName}`,
      );
    }
    if (sub.flashMode.toLowerCase() !== config.flashMode.toLowerCase()
      || sub.flashSizeBytes !== config.flashSizeBytes
      || sub.flashFreq.toLowerCase() !== config.flashFreq.toLowerCase()) {
      return levelOneFailure(
        'flash/config-ambiguous',
        `project flash configs disagree: ${config.configName}, ${sub.configName}`,
      );
    }
    const baseOptions = dedupeSubcommandOptions(config.elf2imageOptions ?? []);
    const subOptions = dedupeSubcommandOptions(sub.elf2imageOptions ?? []);
    const baseKeys = new Set(baseOptions.filter((t) => t.startsWith('--')));
    const extra = [];
    for (let index = 0; index < subOptions.length; index += 1) {
      const key = subOptions[index];
      if (baseKeys.has(key)) {
        if (SUBCOMMAND_VALUED_OPTIONS.has(key)) index += 1;
        continue;
      }
      extra.push(key);
      if (SUBCOMMAND_VALUED_OPTIONS.has(key)) extra.push(subOptions[index + 1]), index += 1;
    }
    config.elf2imageOptions = [...baseOptions, ...extra];
  }
  const configSources = [...primaryCandidates, ...subCandidates].map((entry) => ({
    name: entry.configName,
    sha256: entry.configSha256,
  }));
  return { ok: true, value: { config, configSources } };
}

async function discoverManifests({ fileSystem, directories }) {
  const manifests = [];
  const seen = new Set();
  for (const directory of directories) {
    const entries = new Set(await listDirectory(fileSystem, directory));
    for (const name of MANIFEST_FILE_NAMES) {
      const found = entries.size === 0 ? (await fileExists(fileSystem, joinPath(directory, name)) !== null ? name : null)
        : (entries.has(name) ? name : null);
      if (found === null) continue;
      const manifestPath = joinPath(directory, found);
      const key = manifestPath.replace(/\\/g, '/').toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const read = await readTextFile(fileSystem, manifestPath);
      if (!read.ok) {
        manifests.push({ name: found, sha256: null, invalid: 'unreadable' });
        continue;
      }
      manifests.push({ name: found, sha256: sha256Hex(read.buffer), text: read.text, path: manifestPath });
    }
  }
  return manifests;
}

/**
 * 可信来源判据：邻接清单不得冒充当前 ELF 产物。
 * 清单必须带当前源 ELF SHA-256 与当前构建参数/配置签名（至少一个可信绑定字段），
 * 且所有已提供绑定字段必须与当前构建严格一致；只允许本工具生成的可信清单文件名。
 */
function trustedManifestProblem(manifest, { config, sourceElfSha256, imageSha256, imageSize, mapping }) {
  const baseProblem = imageSha256 === null
    ? null
    : manifestProblem(manifest, { config, imageSha256, imageSize, mapping });
  if (baseProblem !== null) return baseProblem;
  const document = JSON.parse(manifest.text);
  let documentSha256;
  try {
    documentSha256 = sha256Hex(Buffer.from(JSON.stringify(document)));
  } catch {
    return 'manifest cannot be canonicalized';
  }
  const expectedConfigSha256 = sha256Hex(Buffer.from(configSignature(config)));
  const expectedBuildParamsSha256 = sha256Hex(Buffer.from(JSON.stringify({
    sourceElfSha256,
    chip: config.chipNormalized,
    flashMode: config.flashMode,
    flashSize: config.flashSize,
    flashFreq: config.flashFreq,
    elf2imageOptions: config.elf2imageOptions,
    partitionTableName: config.partitionTable?.file ?? null,
    partitionTableSha256: config.partitionTableSha256 ?? null,
  })));
  const provided = [];
  if (document.sourceElfSha256 !== undefined) {
    if (String(document.sourceElfSha256).trim().toLowerCase() !== sourceElfSha256) {
      return 'manifest sourceElfSha256 does not match the current source ELF';
    }
    provided.push('sourceElfSha256');
  }
  if (document.configSha256 !== undefined) {
    if (String(document.configSha256).trim().toLowerCase() !== expectedConfigSha256) {
      return 'manifest configSha256 does not match the current flash configuration';
    }
    provided.push('configSha256');
  }
  if (document.buildParamsSha256 !== undefined) {
    if (String(document.buildParamsSha256).trim().toLowerCase() !== expectedBuildParamsSha256) {
      return 'manifest buildParamsSha256 does not match the current build parameters';
    }
    provided.push('buildParamsSha256');
  }
  if (document.signatureSha256 !== undefined) {
    if (String(document.signatureSha256).trim().toLowerCase() !== documentSha256) {
      return 'manifest signatureSha256 does not match the manifest content';
    }
    provided.push('signatureSha256');
  }
  // 至少要有绑定当前源 ELF 或当前构建参数的可信字段，否则只是邻接清单。
  if (!provided.some((field) => MANIFEST_TRUSTED_FIELDS.includes(field) || field === 'signatureSha256')) {
    return 'manifest lacks a trusted binding to the current source ELF and build parameters';
  }
  if (document.sourceElfSha256 === undefined) {
    return 'manifest lacks sourceElfSha256 binding to the current source ELF';
  }
  return null;
}

/**
 * 判断配置选中的应用条目是否确实指向请求中的 BIN 文件（路径按配置目录解析后比较）。
 * 不能只看文件名 basename，否则不同目录/不同文件名可以借用同一写入地址。
 */
function mappingFileMatchesFirmware(mapping, config, firmwarePath) {
  const relative = String(mapping?.file ?? '').replace(/^(?:\.\/|\.\\)/, '');
  const configDir = typeof config?.configDir === 'string' ? config.configDir : '';
  const resolved = configDir === '' ? relative : joinPath(configDir, relative);
  return normalizedComparablePath(resolved) === normalizedComparablePath(firmwarePath)
    && normalizedFileName(mapping?.file) === normalizedFileName(firmwarePath);
}

/**
 * 从可信构建配置推导当前 BIN 对应的应用映射，并按数值核对请求偏移。
 *
 * 只认配置里明确的 flash_files/app 映射：配置选中的应用条目、请求的 BIN 文件必须
 * 是同一可核验文件；同一文件名命中多个条目（歧义）、显式 app 映射与文件名映射冲突、
 * 映射缺失或请求偏移与配置数值不一致均拒绝。
 */
function trustedImageMappingOf(config, firmwarePath, expectedOffset = null) {
  const flashFiles = Array.isArray(config?.flashFiles) ? config.flashFiles : [];
  const fileName = normalizedFileName(firmwarePath);
  const byName = flashFiles.filter((entry) => normalizedFileName(entry.file) === fileName);
  const app = config?.app !== null && typeof config?.app === 'object' ? config.app : null;
  let mapping = null;
  if (app !== null && app.offset !== undefined) {
    const byOffset = flashFiles.filter((entry) => entry.offset === app.offset);
    if (byOffset.length !== 1) {
      return { ok: false, reason: byOffset.length > 1 ? 'binding-mapping-ambiguous' : 'binding-mapping-missing' };
    }
    mapping = byOffset[0];
    if (typeof app.file === 'string' && app.file.trim() !== ''
      && normalizedComparablePath(mapping.file) !== normalizedComparablePath(app.file)) {
      return { ok: false, reason: 'binding-mapping-conflict' };
    }
  } else if (app !== null && typeof app.file === 'string' && app.file.trim() !== '') {
    const matches = flashFiles.filter((entry) => normalizedComparablePath(entry.file)
      === normalizedComparablePath(app.file));
    if (matches.length !== 1) {
      return { ok: false, reason: matches.length > 1 ? 'binding-mapping-ambiguous' : 'binding-mapping-missing' };
    }
    mapping = matches[0];
  } else {
    if (byName.length === 0) return { ok: false, reason: 'binding-mapping-missing' };
    if (byName.length > 1) return { ok: false, reason: 'binding-mapping-ambiguous' };
    mapping = byName[0];
  }
  // 配置选中的条目必须与请求 BIN 的文件映射唯一且指向同一文件；显式 app 分支
  // 不允许在 byName 为空（借用其他文件名地址）或同名冲突时放行。
  if (byName.length === 0) return { ok: false, reason: 'binding-mapping-conflict' };
  if (byName.length > 1) return { ok: false, reason: 'binding-mapping-ambiguous' };
  if (byName[0].offset !== mapping.offset
    || normalizedComparablePath(byName[0].file) !== normalizedComparablePath(mapping.file)) {
    return { ok: false, reason: 'binding-mapping-conflict' };
  }
  if (!mappingFileMatchesFirmware(mapping, config, firmwarePath)) {
    return { ok: false, reason: 'binding-mapping-conflict' };
  }
  if (expectedOffset !== null && expectedOffset !== undefined) {
    const parsedOffset = parseOffsetValue(expectedOffset);
    if (parsedOffset === null) return { ok: false, reason: 'binding-offset-invalid' };
    if (parsedOffset !== mapping.offset) {
      return {
        ok: false,
        reason: 'binding-offset-mismatch',
        expectedOffset: formatOffsetHex(parsedOffset),
        mappingOffset: formatOffsetHex(mapping.offset),
      };
    }
  }
  return {
    ok: true,
    value: {
      offset: mapping.offset,
      offsetHex: formatOffsetHex(mapping.offset),
      file: mapping.file,
    },
  };
}

/**
 * 校验受控 ELF 与独立 BIN 的可信绑定：只认现有可信构建清单口径，并与镜像内嵌摘要交叉校验。
 *
 * 必须存在可解析的构建配置与可信清单，清单同时绑定 sourceElfSha256、imageSha256、
 * imageSize 以及 chip/flashMode/flashSize/flashFreq，并与当前 BIN 摘要/大小一致；
 * 当提供 expectedOffset 时还必须与配置中的可信应用映射按数值一致。
 * 区分“缺证/无匹配清单”（conflict:false）与“明确冲突”（conflict:true，包括多清单分歧、
 * 与 expectedSourceElfSha256 冲突、与镜像内嵌 app_elf_sha256 冲突、或带 app_desc 魔数的损坏镜像）。
 * 该函数只读文件系统，不启动进程。
 */
export async function resolveTrustedImageBinding({
  fileSystem = null,
  firmwarePath,
  imageBuffer = null,
  imageSha256,
  imageSize,
  expectedSourceElfSha256 = null,
  expectedChip = null,
  expectedOffset = null,
  scope = null,
} = {}) {
  if (fileSystem === null || typeof fileSystem !== 'object'
    || typeof fileSystem.stat !== 'function' || typeof fileSystem.readFile !== 'function') {
    return { ok: false, reason: 'binding-fs-unavailable', conflict: false };
  }
  if (typeof firmwarePath !== 'string' || firmwarePath.trim() === '') {
    return { ok: false, reason: 'firmware-path-invalid', conflict: false };
  }
  const imageSha = typeof imageSha256 === 'string' && /^[0-9a-f]{64}$/i.test(imageSha256.trim())
    ? imageSha256.trim().toLowerCase()
    : null;
  if (imageSha === null || !Number.isInteger(imageSize) || imageSize <= 0) {
    return { ok: false, reason: 'binding-image-invalid', conflict: false };
  }
  const expectedSource = typeof expectedSourceElfSha256 === 'string' && expectedSourceElfSha256.trim() !== ''
    ? (String(expectedSourceElfSha256).trim().toLowerCase())
    : null;
  if (expectedSource !== null && !/^[0-9a-f]{64}$/.test(expectedSource)) {
    return { ok: false, reason: 'binding-source-invalid', conflict: false };
  }
  const configResult = await discoverConfigs({ fileSystem, firmwarePath, scope });
  if (!configResult.ok) return { ok: false, reason: 'binding-config-unavailable', conflict: false };
  const config = configResult.value.config;
  if (typeof expectedChip === 'string' && expectedChip.trim() !== ''
    && normalizeChipName(expectedChip) !== config.chipNormalized) {
    return { ok: false, reason: 'binding-chip-mismatch', conflict: false };
  }
  const mappingResult = trustedImageMappingOf(config, firmwarePath, expectedOffset);
  if (!mappingResult.ok) return { ...mappingResult, conflict: false };
  const imageMapping = mappingResult.value;
  const directories = searchDirectories({ firmwarePath, scope });
  const manifests = await discoverManifests({ fileSystem, directories });
  if (manifests.length === 0) return { ok: false, reason: 'binding-manifest-missing', conflict: false };
  const mapping = { file: baseName(firmwarePath) };
  const matches = [];
  for (const manifest of manifests) {
    if (typeof manifest.text !== 'string') continue;
    let document;
    try {
      document = JSON.parse(manifest.text);
    } catch {
      continue;
    }
    if (document === null || typeof document !== 'object' || Array.isArray(document)) continue;
    const source = typeof document.sourceElfSha256 === 'string'
      && /^[0-9a-f]{64}$/i.test(document.sourceElfSha256.trim())
      ? document.sourceElfSha256.trim().toLowerCase()
      : null;
    if (source === null) continue;
    const problem = trustedManifestProblem(manifest, {
      config,
      sourceElfSha256: source,
      imageSha256: imageSha,
      imageSize,
      mapping,
    });
    if (problem !== null) continue;
    matches.push({
      sourceElfSha256: source,
      sourceElfSize: Number.isInteger(document.sourceElfSize) && document.sourceElfSize > 0
        ? document.sourceElfSize
        : null,
      manifestName: manifest.name,
      configName: config.configName,
      configSha256: config.configSha256,
      mappingOffset: imageMapping.offset,
      mappingOffsetHex: imageMapping.offsetHex,
      mappingFile: imageMapping.file,
    });
  }
  if (matches.length === 0) return { ok: false, reason: 'binding-manifest-untrusted', conflict: false };
  const hashes = [...new Set(matches.map((entry) => entry.sourceElfSha256))];
  if (hashes.length > 1) {
    return {
      ok: false,
      reason: 'binding-manifest-ambiguous',
      conflict: true,
      sourceElfSha256s: hashes,
      manifestNames: matches.map((entry) => entry.manifestName),
    };
  }
  const bound = matches[0];
  if (expectedSource !== null && bound.sourceElfSha256 !== expectedSource) {
    return {
      ok: false,
      reason: 'binding-source-mismatch',
      conflict: true,
      expectedSourceElfSha256: expectedSource,
      actualSourceElfSha256: bound.sourceElfSha256,
      manifestName: bound.manifestName,
    };
  }
  let resolvedBuffer = Buffer.isBuffer(imageBuffer) ? imageBuffer : null;
  if (resolvedBuffer === null) {
    const read = await readTextFile(fileSystem, firmwarePath);
    if (read.ok && read.buffer.length === imageSize && sha256Hex(read.buffer) === imageSha) {
      resolvedBuffer = read.buffer;
    }
  }
  if (resolvedBuffer !== null) {
    const embeddedCheck = checkImageEmbeddedElfConflict(resolvedBuffer, bound.sourceElfSha256);
    if (!embeddedCheck.ok) {
      return {
        ok: false,
        reason: embeddedCheck.reason,
        conflict: true,
        manifestName: bound.manifestName,
        manifestSourceElfSha256: bound.sourceElfSha256,
        ...(embeddedCheck.embeddedSourceElfSha256 === undefined
          ? {}
          : { embeddedSourceElfSha256: embeddedCheck.embeddedSourceElfSha256 }),
        ...(embeddedCheck.detail === undefined ? {} : { detail: embeddedCheck.detail }),
      };
    }
  }
  return { ok: true, value: bound };
}

const PARTITION_MAGIC = 0x50aa;
const PARTITION_MD5_MAGIC = 0xeb;
const PARTITION_MD5_OFFSET = 0xb0;
const PARTITION_ENTRY_BYTES = 32;
const PARTITION_MAX_ENTRIES = 95;
const APP_PARTITION_ALIGNMENT = 0x10000;
const PARTITION_TABLE_SECTOR_BYTES = 0x1000;

export function parseBinaryPartitionTable(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 2 * PARTITION_ENTRY_BYTES) {
    return { ok: false, message: 'partition table is too short' };
  }
  const entryCount = Math.floor(buffer.length / PARTITION_ENTRY_BYTES);
  if (entryCount > PARTITION_MAX_ENTRIES + 1) {
    return { ok: false, message: 'partition table has too many entries' };
  }
  const partitions = [];
  let sawTable = false;
  let md5Offset = -1;
  for (let offset = 0; offset + PARTITION_ENTRY_BYTES <= buffer.length; offset += PARTITION_ENTRY_BYTES) {
    const chunk = buffer.subarray(offset, offset + PARTITION_ENTRY_BYTES);
    if (chunk[0] === PARTITION_MD5_MAGIC && chunk[1] === PARTITION_MD5_MAGIC) {
      md5Offset = offset;
      break;
    }
    if (chunk[0] === 0xaa && chunk[1] === 0x50) {
      sawTable = true;
      const typeByte = chunk[2];
      const subtypeByte = chunk[3];
      const address = chunk.readUInt32LE(4);
      const size = chunk.readUInt32LE(8);
      const labelEnd = chunk.indexOf(0, 12);
      const label = chunk.subarray(12, labelEnd >= 0 && labelEnd < 28 ? labelEnd : 28)
        .toString('utf8').replace(/\0+$/u, '').trim();
      const flags = chunk.readUInt32LE(28);
      const type = typeByte === 0 ? 'app' : typeByte === 1 ? 'data' : `type-${typeByte}`;
      let subtype;
      if (typeByte === 0) {
        subtype = subtypeByte === 0 ? 'factory'
          : subtypeByte >= 0x10 && subtypeByte <= 0x1f ? `ota_${subtypeByte - 0x10}`
            : subtypeByte === 0x20 ? 'test'
              : `app-${subtypeByte}`;
      } else if (typeByte === 1) {
        const dataSubtypes = { 0x00: 'ota', 0x01: 'phy', 0x02: 'nvs', 0x03: 'coredump', 0x04: 'nvs_keys', 0x05: 'efuse', 0x06: 'undefined', 0x80: 'esphttpd', 0x81: 'fat', 0x82: 'spiffs', 0x83: 'littlefs' };
        subtype = dataSubtypes[subtypeByte] ?? `data-${subtypeByte}`;
      } else {
        subtype = String(subtypeByte);
      }
      partitions.push({
        name: label,
        type,
        subtype,
        offset: address,
        size,
        flags,
        encrypted: (flags & 0x1) === 1,
      });
      continue;
    }
    if (sawTable && chunk.every((byte) => byte === 0xff)) break;
    if (!sawTable && chunk.every((byte) => byte === 0)) continue;
    // 非表项填充：全 0/全 0xFF 允许，其余视为损坏。
    if (!chunk.every((byte) => byte === 0 || byte === 0xff)) {
      return { ok: false, message: 'partition table contains an invalid entry' };
    }
  }
  if (!sawTable) return { ok: false, message: 'partition table magic 0xAA50 was not found' };
  if (partitions.length === 0) return { ok: false, message: 'partition table has no entries' };
  if (partitions.length > PARTITION_MAX_ENTRIES) {
    return { ok: false, message: 'partition table exceeds the maximum entry count' };
  }
  // 校验 0xEBEB 表项内的 16 字节 MD5：gen_esp32part.py 规范把 MD5 放在 32 字节
  // 0xEBEB 表项的偏移 +16 处，表长应精确到该表项末尾（md5Offset + 32）；同时兼容
  // 旧夹具把 MD5 放在表项之后（+32）或紧贴标记（+2）的写法，表长随实际命中位置。
  if (md5Offset < 0 || md5Offset + PARTITION_ENTRY_BYTES > buffer.length) {
    return { ok: false, message: 'partition table MD5 marker 0xEBEB is missing' };
  }
  const expectedMd5 = createHash('md5').update(buffer.subarray(0, md5Offset)).digest();
  const candidates = [
    { actual: buffer.subarray(md5Offset + 16, md5Offset + 32), end: md5Offset + 32 },
    { actual: buffer.subarray(md5Offset + PARTITION_ENTRY_BYTES, md5Offset + PARTITION_ENTRY_BYTES + 16), end: md5Offset + 48 },
    { actual: buffer.subarray(md5Offset + 2, md5Offset + 18), end: md5Offset + 18 },
  ].filter((candidate) => candidate.actual.length === 16);
  const matched = candidates.find((candidate) => expectedMd5.equals(candidate.actual));
  if (matched === undefined) {
    return { ok: false, message: 'partition table MD5 checksum mismatch' };
  }
  return { ok: true, partitions, tableSize: matched.end };
}

function parseCsvPartitionTable(text, options = {}) {
  const { startOffset = null, tableOffset = null, tableReservedBytes = null } = options ?? {};
  const partitions = [];
  const lines = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/^\uFEFF/u, '').trim();
    if (line === '' || line.startsWith('#')) continue;
    const fields = line.split(',').map((field) => field.trim());
    if (fields.length < 5) return { ok: false, message: `invalid partition CSV line: ${line}` };
    if (fields[0].toLowerCase() === 'name' && fields[1].toLowerCase() === 'type') continue;
    lines.push(fields);
  }
  // DOT-002：CSV 自动偏移从已确认的分区表偏移 + 保留扇区起算（默认 0x8000 + 0x1000 = 0x9000）。
  const reserved = Number.isSafeInteger(tableReservedBytes) && tableReservedBytes >= PARTITION_TABLE_SECTOR_BYTES
    ? tableReservedBytes
    : PARTITION_TABLE_SECTOR_BYTES;
  const resolvedStart = Number.isSafeInteger(startOffset) && startOffset >= 0
    ? startOffset
    : Number.isSafeInteger(tableOffset) && tableOffset >= 0
      ? tableOffset + reserved
      : 0x9000;
  let nextOffset = resolvedStart;
  for (const fields of lines) {
    const [name, typeRaw, subtypeRaw, offsetRaw, sizeRaw, flagsRaw] = fields;
    if (!name) return { ok: false, message: 'partition CSV entry has an empty name' };
    const type = typeRaw.toLowerCase();
    if (type !== 'app' && type !== 'data') return { ok: false, message: `partition CSV has unknown type ${typeRaw}` };
    let offset;
    if (offsetRaw === '') {
      // IDF gen_esp32part.py：空白偏移按「当前行」类型对齐（app 64 KiB，data 4 KiB）。
      const align = type === 'app' ? APP_PARTITION_ALIGNMENT : 0x1000;
      offset = Math.ceil(nextOffset / align) * align;
    } else {
      offset = parseOffsetValue(offsetRaw);
      if (offset === null) return { ok: false, message: `partition CSV has invalid offset ${offsetRaw}` };
    }
    const size = parseSizeValue(sizeRaw);
    if (size === null || size <= 0) return { ok: false, message: `partition CSV has invalid size ${sizeRaw}` };
    const flags = (flagsRaw ?? '').split(':').map((flag) => flag.trim()).filter(Boolean);
    partitions.push({
      name,
      type,
      subtype: subtypeRaw.toLowerCase(),
      offset,
      size,
      flags: flags.join(':'),
      encrypted: flags.includes('encrypted'),
    });
    // 下一行留空偏移时，从本行原始结束地址按下一行自身类型对齐（gen_esp32part.py 语义）。
    nextOffset = offset + size;
  }
  if (partitions.length === 0) return { ok: false, message: 'partition CSV has no entries' };
  return { ok: true, partitions };
}

function validatePartitions(partitions, flashSizeBytes) {
  for (const partition of partitions) {
    if (!partition.name) return `partition at ${formatOffsetHex(partition.offset)} has an empty label`;
    if (!Number.isSafeInteger(partition.offset) || partition.offset < 0) return 'partition offset is invalid';
    if (!Number.isSafeInteger(partition.size) || partition.size <= 0) return `partition ${partition.name} has an invalid size`;
    if (partition.offset + partition.size > flashSizeBytes) {
      return `partition ${partition.name} exceeds flash size ${formatOffsetHex(flashSizeBytes)}`;
    }
    // IDF gen_esp32part.py：应用分区起始偏移必须 64 KiB 对齐。
    if (partition.type === 'app' && partition.offset % APP_PARTITION_ALIGNMENT !== 0) {
      return `app partition ${partition.name} offset ${formatOffsetHex(partition.offset)} is not ${formatOffsetHex(APP_PARTITION_ALIGNMENT)}-aligned`;
    }
  }
  const sorted = [...partitions].sort((left, right) => left.offset - right.offset);
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous.offset + previous.size > current.offset) {
      return `partitions ${previous.name} and ${current.name} overlap`;
    }
  }
  return null;
}

function tableSemanticSignature(partitions) {
  return JSON.stringify(partitions.map((partition) => [
    partition.name, partition.type, partition.subtype, partition.offset, partition.size, partition.flags,
  ]));
}

async function resolvePartitionTable({ fileSystem, config, configSources, directories, firmwarePath }) {
  const tableEntries = config.flashFiles.filter((entry) => PARTITION_TABLE_PATTERN.test(entry.file)
    || /partition/i.test(baseName(entry.file)));
  if (tableEntries.length > 1) {
    return levelOneFailure(
      'flash/partition-ambiguous',
      `flash config maps multiple partition table files: ${tableEntries.map((entry) => entry.file).join(', ')}`,
    );
  }
  const tableEntry = tableEntries[0];
  const explicit = config.partitionTable ?? null;
  if (tableEntry !== undefined && explicit?.file !== undefined
    && normalizedComparablePath(baseName(tableEntry.file)) !== normalizedComparablePath(baseName(explicit.file))) {
    return levelOneFailure(
      'flash/partition-invalid',
      `flash config references conflicting partition table files (${tableEntry.file} vs ${explicit.file})`,
    );
  }
  const tableFileRef = explicit?.file ?? tableEntry?.file ?? null;
  const tableOffset = explicit?.offset ?? tableEntry?.offset ?? null;
  if (tableOffset !== null && (!Number.isSafeInteger(tableOffset) || tableOffset < 0
    || tableOffset % PARTITION_TABLE_SECTOR_BYTES !== 0)) {
    return levelOneFailure(
      'flash/partition-invalid',
      `partition table offset ${typeof tableOffset === 'number' ? formatOffsetHex(tableOffset) : String(tableOffset)} must be ${formatOffsetHex(PARTITION_TABLE_SECTOR_BYTES)}-aligned`,
    );
  }
  const csvStartOffset = tableOffset === null ? undefined : tableOffset + PARTITION_TABLE_SECTOR_BYTES;
  const candidates = [];
  if (tableFileRef !== null) {
    // 复审4：相对分区表路径只从该有效配置来源所在目录解析，不跨到其它目录猜表。
    const baseDirs = [config.configDir];
    const tried = new Set();
    for (const base of baseDirs) {
      const candidatePath = joinPath(base, tableFileRef);
      const key = candidatePath.replace(/\\/g, '/').toLowerCase();
      if (tried.has(key)) continue;
      tried.add(key);
      const info = await fileExists(fileSystem, candidatePath);
      if (info !== null) {
        candidates.push({ tablePath: candidatePath, tableName: baseName(tableFileRef) });
        break;
      }
    }
    if (candidates.length === 0) {
      return levelOneFailure(
        'flash/partition-invalid',
        `partition table ${baseName(tableFileRef)} referenced by flash config was not found`,
      );
    }
  } else {
    const patterns = [/partition[-_]?table.*\.(?:bin|csv)$/i, /^partitions?\.csv$/i];
    const seen = new Set();
    for (const directory of directories) {
      for (const subdir of [directory, joinPath(directory, 'partition_table')]) {
        const entries = await listDirectory(fileSystem, subdir);
        for (const name of entries) {
          if (!patterns.some((pattern) => pattern.test(name))) continue;
          const candidatePath = joinPath(subdir, name);
          const key = candidatePath.replace(/\\/g, '/').toLowerCase();
          if (seen.has(key)) continue;
          seen.add(key);
          candidates.push({ tablePath: candidatePath, tableName: name });
        }
      }
    }
    if (candidates.length === 0) {
      return levelOneFailure('flash/partition-invalid', 'partition table (binary or CSV) was not found');
    }
  }
  const parsedTables = [];
  for (const candidate of candidates) {
    const read = await readTextFile(fileSystem, candidate.tablePath);
    if (!read.ok) {
      return levelOneFailure('flash/partition-invalid', `partition table ${candidate.tableName} cannot be read`);
    }
    let parsed;
    if (/\.csv$/i.test(candidate.tableName)) {
      parsed = parseCsvPartitionTable(read.text, csvStartOffset === undefined ? undefined : { startOffset: csvStartOffset });
    } else {
      parsed = parseBinaryPartitionTable(read.buffer);
      if (!parsed.ok && read.text.includes(',') && !read.text.includes('\0')) {
        parsed = parseCsvPartitionTable(read.text, csvStartOffset === undefined ? undefined : { startOffset: csvStartOffset });
      }
    }
    if (!parsed.ok) {
      return levelOneFailure(
        'flash/partition-invalid',
        `partition table ${candidate.tableName} is invalid: ${parsed.message}`,
      );
    }
    const validationError = validatePartitions(parsed.partitions, config.flashSizeBytes);
    if (validationError !== null) {
      return levelOneFailure('flash/partition-invalid', `${candidate.tableName}: ${validationError}`);
    }
    parsedTables.push({
      tableName: candidate.tableName,
      tablePath: candidate.tablePath,
      tableSha256: sha256Hex(read.buffer),
      tableSize: Number.isSafeInteger(parsed.tableSize) ? parsed.tableSize : (parsed.partitions.length + 1) * 32,
      partitions: parsed.partitions,
      tableFormat: /\.csv$/i.test(candidate.tableName) ? 'csv' : 'bin',
    });
  }
  const signatures = new Set(parsedTables.map((table) => tableSemanticSignature(table.partitions)));
  if (signatures.size > 1) {
    return levelOneFailure(
      'flash/partition-ambiguous',
      `multiple partition tables disagree: ${parsedTables.map((table) => table.tableName).join(', ')}`,
    );
  }
  const table = parsedTables[0];
  if (tableOffset === null) {
    return levelOneFailure(
      'flash/partition-invalid',
      'partition table flash offset is not confirmed by project flash config',
    );
  }
  // 分区表占用至少一个完整 flash 扇区（默认表偏移 0x8000 → 首分区默认 0x9000），
  // 不能只按逻辑 MD5 表长判断保留区。
  const tableReservedBytes = Math.max(
    PARTITION_TABLE_SECTOR_BYTES,
    Math.ceil(table.tableSize / PARTITION_TABLE_SECTOR_BYTES) * PARTITION_TABLE_SECTOR_BYTES,
  );
  const tableReservedEnd = tableOffset + tableReservedBytes;
  if (tableOffset < 0 || tableReservedEnd > config.flashSizeBytes) {
    return levelOneFailure('flash/partition-invalid', 'partition table lies outside the configured flash size');
  }
  for (const partition of table.partitions) {
    // 复审3：显式与自动偏移共用同一布局校验；分区必须整体位于表保留区之后，
    // 任何占用 [0, tableReservedEnd)（表本体及其前方保留区）的分区都拒绝。
    if (partition.offset < tableReservedEnd) {
      return levelOneFailure(
        'flash/partition-invalid',
        `partition ${partition.name} occupies the reserved partition table region before ${formatOffsetHex(tableReservedEnd)}`,
      );
    }
  }
  return {
    ok: true,
    value: {
      table,
      tableOffset,
      tableReservedBytes,
      tableReservedEnd,
      tableEntryFile: tableFileRef,
      tableOffsetHex: formatOffsetHex(tableOffset),
    },
  };
}

function resolveAppPartition({ config, table }) {
  const appPartitions = table.partitions.filter((partition) => partition.type === 'app');
  if (appPartitions.length === 0) {
    return levelOneFailure('flash/partition-invalid', 'partition table has no application partition');
  }
  const elfBase = normalizedFileName(baseName(config.elfPath).replace(/\.[^.]+$/u, ''));
  const expectedAppFile = `${elfBase}.bin`;
  let mapping = null;
  if (config.espflash === true) {
    if (appPartitions.length !== 1) {
      return levelOneFailure(
        appPartitions.length > 1 ? 'flash/partition-ambiguous' : 'flash/partition-invalid',
        'espflash partition table must contain exactly one application partition to confirm the ELF target',
      );
    }
    mapping = {
      offset: appPartitions[0].offset,
      offsetHex: formatOffsetHex(appPartitions[0].offset),
      file: null,
    };
  } else if (config.app !== null && config.app.offset !== undefined) {
    mapping = config.flashFiles.find((entry) => entry.offset === config.app.offset) ?? null;
    if (mapping === null) {
      return levelOneFailure(
        'flash/partition-invalid',
        `explicit app offset ${formatOffsetHex(config.app.offset)} is not present in flash_files`,
      );
    }
  } else if (config.app !== null && config.app.file !== undefined) {
    const matches = config.flashFiles.filter((entry) => normalizedComparablePath(entry.file)
      === normalizedComparablePath(config.app.file));
    if (matches.length !== 1) {
      return levelOneFailure(
        matches.length > 1 ? 'flash/partition-ambiguous' : 'flash/partition-invalid',
        `explicit app file ${config.app.file} does not map to exactly one flash_files entry`,
      );
    }
    mapping = matches[0];
  } else {
    let matches = config.flashFiles.filter((entry) => normalizedFileName(entry.file) === expectedAppFile);
    if (matches.length > 1) {
      return levelOneFailure(
        'flash/partition-ambiguous',
        `multiple flash_files entries match ${expectedAppFile}`,
      );
    }
    if (matches.length === 0) {
      matches = config.flashFiles.filter((entry) => appPartitions.some((partition) => partition.offset === entry.offset));
      if (matches.length > 1) {
        return levelOneFailure(
          'flash/partition-ambiguous',
          'flash_files maps multiple app images to app partitions; cannot confirm which image belongs to the ELF',
        );
      }
      if (matches.length === 0) {
        return levelOneFailure(
          'flash/partition-invalid',
          `no flash_files entry maps ${expectedAppFile} (or an app partition offset) to an application partition`,
        );
      }
    }
    mapping = matches[0];
  }
  const matchingPartitions = appPartitions.filter((partition) => partition.offset === mapping.offset);
  if (matchingPartitions.length !== 1) {
    return levelOneFailure(
      'flash/partition-invalid',
      `app image offset ${formatOffsetHex(mapping.offset)} does not match exactly one application partition`,
    );
  }
  const partition = matchingPartitions[0];
  if (config.app !== null && config.app.size !== undefined && config.app.size !== partition.size) {
    return levelOneFailure(
      'flash/partition-invalid',
      `app partition size mismatch: flash config ${config.app.size} vs partition table ${partition.size}`,
    );
  }
  if (config.app !== null && config.app.label !== undefined && config.app.label !== partition.name) {
    return levelOneFailure(
      'flash/partition-invalid',
      `app partition label mismatch: flash config ${config.app.label} vs partition table ${partition.name}`,
    );
  }
  if (partition.encrypted) {
    return levelOneFailure('flash/unsupported', 'encrypted application partition is not supported');
  }
  for (const entry of config.flashFiles) {
    if (entry === mapping) continue;
    if (entry.offset > partition.offset && entry.offset < partition.offset + partition.size) {
      return levelOneFailure(
        'flash/partition-invalid',
        `flash_files entry ${entry.file} at ${entry.offsetHex} lies inside the application partition`,
      );
    }
  }
  // 隐含/留空应用偏移：按前一条目结束位置向上对齐到 64 KiB（IDF gen_esp32part.py）。
  const sortedPartitions = [...table.partitions].sort((left, right) => left.offset - right.offset);
  const previous = sortedPartitions.filter((entry) => entry.offset < partition.offset).at(-1);
  const expectedOffset = previous === undefined
    ? partition.offset
    : Math.ceil((previous.offset + previous.size) / APP_PARTITION_ALIGNMENT) * APP_PARTITION_ALIGNMENT;
  if (partition.offset !== expectedOffset) {
    return levelOneFailure(
      'flash/partition-invalid',
      `app partition ${partition.name} offset ${formatOffsetHex(partition.offset)} is not aligned to ${formatOffsetHex(expectedOffset)}`,
    );
  }
  return {
    ok: true,
    value: {
      partition,
      mapping,
    },
  };
}

async function resolveManifestAndExisting({ fileSystem, config, mapping, directories }) {
  const manifests = await discoverManifests({ fileSystem, directories });
  if (mapping.file === null) return { manifests, existingPath: null, existingStat: null };
  const baseDirs = [config.configDir, ...directories];
  let existingPath = null;
  let existingStat = null;
  const tried = new Set();
  for (const base of baseDirs) {
    const candidatePath = joinPath(base, mapping.file);
    const key = candidatePath.replace(/\\/g, '/').toLowerCase();
    if (tried.has(key)) continue;
    tried.add(key);
    const info = await fileExists(fileSystem, candidatePath);
    if (info !== null) {
      existingPath = candidatePath;
      existingStat = info;
      break;
    }
  }
  return { manifests, existingPath, existingStat };
}

function manifestProblem(manifest, { config, imageSha256, imageSize, mapping }) {
  if (typeof manifest.text !== 'string') return 'manifest is unreadable';
  let document;
  try {
    document = JSON.parse(manifest.text);
  } catch {
    return 'manifest is not valid JSON';
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return 'manifest must be a JSON object';
  }
  const chip = document.chip;
  const flashMode = document.flashMode ?? document.flash_mode;
  const flashSize = document.flashSize ?? document.flash_size;
  const flashFreq = document.flashFreq ?? document.flash_freq;
  const expectedSha = document.imageSha256 ?? document.sha256;
  const expectedSize = document.imageSize ?? document.size;
  if (typeof chip !== 'string' || typeof flashMode !== 'string'
    || typeof flashSize !== 'string' || typeof flashFreq !== 'string'
    || typeof expectedSha !== 'string' || !Number.isInteger(expectedSize)) {
    return 'manifest is missing chip/flashMode/flashSize/flashFreq/imageSha256/imageSize';
  }
  if (normalizeChipName(chip) !== config.chipNormalized) return 'manifest chip does not match flash config';
  if (flashMode.trim().toLowerCase() !== config.flashMode.trim().toLowerCase()) return 'manifest flashMode does not match flash config';
  if (flashSize.trim().toLowerCase() !== config.flashSize.trim().toLowerCase()) return 'manifest flashSize does not match flash config';
  if (flashFreq.trim().toLowerCase() !== config.flashFreq.trim().toLowerCase()) return 'manifest flashFreq does not match flash config';
  if (expectedSha.trim().toLowerCase() !== imageSha256) return 'manifest imageSha256 does not match the generated image';
  if (expectedSize !== imageSize) return 'manifest imageSize does not match the generated image';
  const output = document.output ?? document.file;
  if (typeof output === 'string' && output.trim() !== ''
    && mapping.file !== null
    && normalizedFileName(output) !== normalizedFileName(mapping.file)) {
    return 'manifest output does not match the application image file';
  }
  return null;
}

async function pickArtifactPath({ fileSystem, config, firmwarePath, now, nextArtifact }) {
  const directory = joinPath(dirName(firmwarePath), '.skylight-flash');
  try {
    if (typeof fileSystem.mkdir === 'function') await fileSystem.mkdir(directory, { recursive: true });
  } catch {
    // 目录已存在或无权限创建时仍尝试用同级唯一文件名，不在这里掩盖转换失败。
  }
  const base = baseName(firmwarePath).replace(/\.[^.]+$/u, '') || 'app';
  const stamp = typeof now === 'function' && Number.isFinite(now()) ? now() : Date.now();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const sequence = typeof nextArtifact === 'function' ? nextArtifact() : attempt;
    const name = `${base}-${stamp}-${sequence}.bin`;
    const candidate = joinPath(directory, name);
    if (await fileExists(fileSystem, candidate) === null) return { directory, outputPath: candidate, outputName: name };
  }
  return { directory, outputPath: joinPath(directory, `${base}-${stamp}-fallback.bin`), outputName: `${base}-${stamp}-fallback.bin` };
}

const EXPLICIT_LAYOUT_FIELDS = Object.freeze([
  'partitionTablePath',
  'partitionTableOffset',
  'flashSize',
  'chip',
  'flashMode',
  'flashFreq',
  'appPartition',
  'appOffset',
]);
const EXPLICIT_LAYOUT_FIELD_SET = new Set(EXPLICIT_LAYOUT_FIELDS);
const SOURCE_ELF_FIELDS = Object.freeze(['path', 'sha256', 'size', 'partition', 'generator']);
const SOURCE_ELF_FIELD_SET = new Set(SOURCE_ELF_FIELDS);
const SOURCE_ELF_PARTITION_FIELDS = Object.freeze(['label', 'offset', 'size']);
const SOURCE_ELF_PARTITION_FIELD_SET = new Set(SOURCE_ELF_PARTITION_FIELDS);
const GENERATOR_FIELDS = Object.freeze(['tool', 'version', 'command', 'args']);
const GENERATOR_FIELD_SET = new Set(GENERATOR_FIELDS);
export const SOURCE_ELF_RELATIONS = Object.freeze(['verified', 'declared']);
export const SOURCE_ELF_EVIDENCE_KINDS = Object.freeze([
  'elf2image',
  'trusted-manifest',
  'embedded-app-desc-elf-sha256',
  'user-declared',
]);
const SOURCE_ELF_PROVENANCE_FIELDS = Object.freeze([
  'relation', 'verified', 'evidence', 'manifestName', 'sourceElfName',
]);
const SOURCE_ELF_PROVENANCE_FIELD_SET = new Set(SOURCE_ELF_PROVENANCE_FIELDS);
const DECLARED_SOURCE_ELF_FIELDS = Object.freeze([
  'name', 'sha256', 'size', 'relation', 'verified', 'evidence',
]);
const DECLARED_SOURCE_ELF_FIELD_SET = new Set(DECLARED_SOURCE_ELF_FIELDS);
const SAFE_LABEL_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,128}$/;
const SAFE_NAME_PATTERN = /^[^\\/\u0000-\u001f\u007f]{1,128}$/;
const SAFE_TOOL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_VERSION_PATTERN = /^[a-z0-9][a-z0-9.+_-]{0,63}$/i;
const SAFE_COMMAND_PATTERN = /^[a-z0-9][a-z0-9._ -]{0,63}$/i;
const UNSAFE_ARG_PATTERN = /[\\/:\u0000-\u001f\u007f]/;
const DEFAULT_EXPLICIT_PARTITION_TABLE_OFFSET = 0x8000;
const MIN_EXPLICIT_FLASH_SIZE_BYTES = 0x10000;
const MAX_EXPLICIT_FLASH_SIZE_BYTES = 0x100000000;
const ESP_IMAGE_HEADER_BYTES = 24;
const ESP_IMAGE_SEGMENT_HEADER_BYTES = 8;
const ESP_IMAGE_MAX_SEGMENTS = 16;
const ESP_IMAGE_CHECKSUM_MAGIC = 0xef;
const ESP_IMAGE_TRAILER_SHA256_LEN = 32;
const ESP_IMAGE_PAD_BLOCK_BYTES = 1024;
const ESP_APP_DESC_OFFSET = 32;
const ESP_APP_DESC_SIZE = 256;
const ESP_APP_DESC_MAGIC = 0xabcd5432;
const ESP_APP_DESC_ELF_SHA256_OFFSET = 0xb0;
const ESP_APP_DESC_ELF_SHA256_LEN = 32;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeFlashFreqValue(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim().toLowerCase();
  const match = /^([0-9]+)(mhz|khz|m|k)$/.exec(text);
  if (match === null) return null;
  const unit = match[2] === 'mhz' || match[2] === 'm' ? 'm' : 'k';
  return `${match[1]}${unit}`;
}

function parseExplicitFlashSizeBytes(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= MIN_EXPLICIT_FLASH_SIZE_BYTES
      && value <= MAX_EXPLICIT_FLASH_SIZE_BYTES
      ? value
      : null;
  }
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || /^detect$/i.test(text)) return null;
  const bytes = parseSizeValue(text);
  if (bytes === null || bytes < MIN_EXPLICIT_FLASH_SIZE_BYTES || bytes > MAX_EXPLICIT_FLASH_SIZE_BYTES) {
    return null;
  }
  return bytes;
}

/**
 * 严格校验并归一化显式布局输入（幂等）。
 * 绝不从文件名猜分区表、绝不接受 flashSize:"detect"、拒绝未知字段。
 */
export function normalizeExplicitLayout(raw) {
  if (!isPlainObject(raw)) return { ok: false, message: 'layout must be an object' };
  const unknown = Object.keys(raw).filter((key) => !EXPLICIT_LAYOUT_FIELD_SET.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `layout contains unknown field(s): ${unknown.join(', ')}` };
  }
  if (typeof raw.partitionTablePath !== 'string' || raw.partitionTablePath.trim() === '') {
    return { ok: false, message: 'layout.partitionTablePath must be a non-empty string' };
  }
  const partitionTablePath = raw.partitionTablePath.trim();
  const flashSizeBytes = parseExplicitFlashSizeBytes(raw.flashSize);
  if (flashSizeBytes === null) {
    return { ok: false, message: 'layout.flashSize must be a positive flash size such as "8MB" (detect is not allowed)' };
  }
  const flashSize = formatFlashSizeLabel(flashSizeBytes);
  let partitionTableOffset = DEFAULT_EXPLICIT_PARTITION_TABLE_OFFSET;
  if (raw.partitionTableOffset !== undefined && raw.partitionTableOffset !== null) {
    const parsedOffset = parseOffsetValue(raw.partitionTableOffset);
    if (parsedOffset === null || parsedOffset % PARTITION_TABLE_SECTOR_BYTES !== 0) {
      return {
        ok: false,
        message: `layout.partitionTableOffset must be a ${formatOffsetHex(PARTITION_TABLE_SECTOR_BYTES)}-aligned offset`,
      };
    }
    partitionTableOffset = parsedOffset;
  }
  let chip = null;
  if (raw.chip !== undefined && raw.chip !== null) {
    if (typeof raw.chip !== 'string' || raw.chip.trim() === '') {
      return { ok: false, message: 'layout.chip must be a non-empty string' };
    }
    chip = raw.chip.trim();
  }
  let flashMode = 'dio';
  if (raw.flashMode !== undefined && raw.flashMode !== null) {
    if (typeof raw.flashMode !== 'string'
      || !/^(?:dio|qio|dout|qout|opi|fast_read|slow_read)$/i.test(raw.flashMode.trim())) {
      return { ok: false, message: `layout.flashMode is unsupported: ${String(raw.flashMode)}` };
    }
    flashMode = raw.flashMode.trim().toLowerCase();
  }
  let flashFreq = '80m';
  if (raw.flashFreq !== undefined && raw.flashFreq !== null) {
    const normalizedFreq = normalizeFlashFreqValue(raw.flashFreq);
    if (normalizedFreq === null) {
      return { ok: false, message: `layout.flashFreq is invalid: ${String(raw.flashFreq)}` };
    }
    flashFreq = normalizedFreq;
  }
  let appPartition = null;
  if (raw.appPartition !== undefined && raw.appPartition !== null) {
    if (typeof raw.appPartition !== 'string' || !SAFE_LABEL_PATTERN.test(raw.appPartition.trim())) {
      return { ok: false, message: 'layout.appPartition must be a valid partition label' };
    }
    appPartition = raw.appPartition.trim();
  }
  let appOffset = null;
  if (raw.appOffset !== undefined && raw.appOffset !== null) {
    const parsedAppOffset = parseOffsetValue(raw.appOffset);
    if (parsedAppOffset === null || parsedAppOffset % APP_PARTITION_ALIGNMENT !== 0) {
      return {
        ok: false,
        message: `layout.appOffset must be a ${formatOffsetHex(APP_PARTITION_ALIGNMENT)}-aligned hex offset`,
      };
    }
    appOffset = formatOffsetHex(parsedAppOffset);
  }
  return {
    ok: true,
    value: {
      partitionTablePath,
      partitionTableOffset: formatOffsetHex(partitionTableOffset),
      flashSize,
      flashMode,
      flashFreq,
      ...(chip === null ? {} : { chip }),
      ...(appPartition === null ? {} : { appPartition }),
      ...(appOffset === null ? {} : { appOffset }),
    },
  };
}

/**
 * 校验并净化生成工具证据（不允许宿主路径或控制字符进入 fingerprint/记录）。
 */
export function sanitizeGeneratorEvidence(raw) {
  if (!isPlainObject(raw)) return { ok: false, message: 'generator must be an object' };
  const unknown = Object.keys(raw).filter((key) => !GENERATOR_FIELD_SET.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `generator contains unknown field(s): ${unknown.join(', ')}` };
  }
  if (typeof raw.tool !== 'string' || !SAFE_TOOL_PATTERN.test(raw.tool.trim())) {
    return { ok: false, message: 'generator.tool must be a safe tool name without host paths' };
  }
  const tool = raw.tool.trim();
  let version = null;
  if (raw.version !== undefined && raw.version !== null) {
    if (typeof raw.version !== 'string' || !SAFE_VERSION_PATTERN.test(raw.version.trim())) {
      return { ok: false, message: 'generator.version must be a safe version string' };
    }
    version = raw.version.trim();
  }
  let command = null;
  if (raw.command !== undefined && raw.command !== null) {
    if (typeof raw.command !== 'string' || !SAFE_COMMAND_PATTERN.test(raw.command.trim())) {
      return { ok: false, message: 'generator.command must be a safe subcommand name without host paths' };
    }
    command = raw.command.trim();
  }
  let args = null;
  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args) || raw.args.length > 32) {
      return { ok: false, message: 'generator.args must be an array of at most 32 tokens' };
    }
    const cleaned = [];
    for (const token of raw.args) {
      if (typeof token !== 'string') {
        return { ok: false, message: 'generator.args entries must be strings' };
      }
      const trimmed = token.trim();
      if (trimmed === '' || trimmed.length > 64 || UNSAFE_ARG_PATTERN.test(trimmed)) {
        return { ok: false, message: 'generator.args must not contain host paths or control characters' };
      }
      cleaned.push(trimmed);
    }
    args = cleaned;
  }
  return {
    ok: true,
    value: {
      tool,
      ...(version === null ? {} : { version }),
      ...(command === null ? {} : { command }),
      ...(args === null ? {} : { args }),
    },
  };
}

/**
 * 校验并净化源 ELF 生成关系记录（区分 verified 生成链证据与 user-declared 声明，绝不含宿主路径）。
 */
export function sanitizeSourceElfProvenance(raw) {
  if (!isPlainObject(raw)) return { ok: false, message: 'sourceElfProvenance must be an object' };
  const unknown = Object.keys(raw).filter((key) => !SOURCE_ELF_PROVENANCE_FIELD_SET.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `sourceElfProvenance contains unknown field(s): ${unknown.join(', ')}` };
  }
  if (!SOURCE_ELF_RELATIONS.includes(raw.relation)) {
    return { ok: false, message: 'sourceElfProvenance.relation must be "verified" or "declared"' };
  }
  const expectedVerified = raw.relation === 'verified';
  if (raw.verified !== expectedVerified) {
    return { ok: false, message: 'sourceElfProvenance.verified must match relation' };
  }
  if (!SOURCE_ELF_EVIDENCE_KINDS.includes(raw.evidence)) {
    return { ok: false, message: 'sourceElfProvenance.evidence is unsupported' };
  }
  if (expectedVerified && raw.evidence === 'user-declared') {
    return { ok: false, message: 'verified sourceElfProvenance cannot use user-declared evidence' };
  }
  if (!expectedVerified && raw.evidence !== 'user-declared') {
    return { ok: false, message: 'declared sourceElfProvenance must use user-declared evidence' };
  }
  let manifestName = null;
  if (raw.manifestName !== undefined && raw.manifestName !== null) {
    if (typeof raw.manifestName !== 'string' || !SAFE_NAME_PATTERN.test(raw.manifestName.trim())) {
      return { ok: false, message: 'sourceElfProvenance.manifestName must be a safe file name' };
    }
    manifestName = raw.manifestName.trim();
  }
  let sourceElfName = null;
  if (raw.sourceElfName !== undefined && raw.sourceElfName !== null) {
    if (typeof raw.sourceElfName !== 'string' || !SAFE_NAME_PATTERN.test(raw.sourceElfName.trim())) {
      return { ok: false, message: 'sourceElfProvenance.sourceElfName must be a safe file name' };
    }
    sourceElfName = raw.sourceElfName.trim();
  }
  return {
    ok: true,
    value: {
      relation: raw.relation,
      verified: raw.verified,
      evidence: raw.evidence,
      ...(manifestName === null ? {} : { manifestName }),
      ...(sourceElfName === null ? {} : { sourceElfName }),
    },
  };
}

/**
 * 校验并净化用户声明源 ELF 记录（仅记录声明输入，不代表已证实 BIN 由该 ELF 生成）。
 */
export function sanitizeDeclaredSourceElf(raw) {
  if (!isPlainObject(raw)) return { ok: false, message: 'declaredSourceElf must be an object' };
  const unknown = Object.keys(raw).filter((key) => !DECLARED_SOURCE_ELF_FIELD_SET.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `declaredSourceElf contains unknown field(s): ${unknown.join(', ')}` };
  }
  if (typeof raw.name !== 'string' || !SAFE_NAME_PATTERN.test(raw.name.trim())) {
    return { ok: false, message: 'declaredSourceElf.name must be a safe file name' };
  }
  if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256.trim())) {
    return { ok: false, message: 'declaredSourceElf.sha256 must be a 64-character hex SHA-256' };
  }
  if (!Number.isInteger(raw.size) || raw.size <= 0) {
    return { ok: false, message: 'declaredSourceElf.size must be a positive integer' };
  }
  if (raw.relation !== 'declared' || raw.verified !== false || raw.evidence !== 'user-declared') {
    return { ok: false, message: 'declaredSourceElf must mark relation:"declared", verified:false, evidence:"user-declared"' };
  }
  return {
    ok: true,
    value: {
      name: raw.name.trim(),
      sha256: raw.sha256.trim().toLowerCase(),
      size: raw.size,
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
    },
  };
}

/**
 * 完整校验 ESP32 应用镜像二进制结构（魔数 0xE9、段数 1..16、逐段边界、16 字节对齐填充与
 * 0xEF XOR 校验和、精确长度边界，以及 hash_appended=1 时的尾部 32 字节 SHA-256），
 * 并仅在镜像完全有效时提取内嵌 `esp_app_desc_t.app_elf_sha256`（偏移 0xB0）。
 */
export function inspectEspAppImage(binBuffer) {
  if (!Buffer.isBuffer(binBuffer)) {
    return { valid: false, reason: 'not-buffer', hasAppDescMagic: false, embeddedElfSha256: null };
  }
  const hasAppDescMagic = binBuffer.length >= ESP_APP_DESC_OFFSET + 4
    && binBuffer.readUInt32LE(ESP_APP_DESC_OFFSET) === ESP_APP_DESC_MAGIC;
  if (binBuffer.length < ESP_IMAGE_HEADER_BYTES || binBuffer[0] !== APP_IMAGE_MAGIC) {
    return { valid: false, reason: 'bad-magic-or-header', hasAppDescMagic, embeddedElfSha256: null };
  }
  const segmentCount = binBuffer[1];
  if (segmentCount < 1 || segmentCount > ESP_IMAGE_MAX_SEGMENTS) {
    return { valid: false, reason: 'invalid-segment-count', hasAppDescMagic, embeddedElfSha256: null };
  }
  const hashAppended = binBuffer[23];
  if (hashAppended !== 0 && hashAppended !== 1) {
    return { valid: false, reason: 'invalid-hash-appended', hasAppDescMagic, embeddedElfSha256: null };
  }
  let cursor = ESP_IMAGE_HEADER_BYTES;
  let checksum = ESP_IMAGE_CHECKSUM_MAGIC;
  let firstSegmentLen = 0;
  for (let index = 0; index < segmentCount; index += 1) {
    if (cursor + ESP_IMAGE_SEGMENT_HEADER_BYTES > binBuffer.length) {
      return { valid: false, reason: 'truncated-segment-header', hasAppDescMagic, embeddedElfSha256: null };
    }
    const dataLen = binBuffer.readUInt32LE(cursor + 4);
    const dataStart = cursor + ESP_IMAGE_SEGMENT_HEADER_BYTES;
    if (dataLen > binBuffer.length - dataStart) {
      return { valid: false, reason: 'truncated-segment-data', hasAppDescMagic, embeddedElfSha256: null };
    }
    if (index === 0) firstSegmentLen = dataLen;
    for (let offset = 0; offset < dataLen; offset += 1) {
      checksum ^= binBuffer[dataStart + offset];
    }
    cursor = dataStart + dataLen;
  }
  const paddedEnd = (Math.floor(cursor / 16) + 1) * 16;
  const checksumOffset = paddedEnd - 1;
  if (paddedEnd > binBuffer.length) {
    return { valid: false, reason: 'truncated-checksum-padding', hasAppDescMagic, embeddedElfSha256: null };
  }
  for (let offset = cursor; offset < checksumOffset; offset += 1) {
    if (binBuffer[offset] !== 0x00) {
      return { valid: false, reason: 'invalid-padding', hasAppDescMagic, embeddedElfSha256: null };
    }
  }
  if (binBuffer[checksumOffset] !== checksum) {
    return { valid: false, reason: 'checksum-mismatch', hasAppDescMagic, embeddedElfSha256: null };
  }
  const expectedTotalLength = paddedEnd + (hashAppended === 1 ? ESP_IMAGE_TRAILER_SHA256_LEN : 0);
  if (binBuffer.length < expectedTotalLength) {
    return { valid: false, reason: 'truncated-trailing-digest', hasAppDescMagic, embeddedElfSha256: null };
  }
  if (binBuffer.length > expectedTotalLength) {
    // 允许 esptool `--pad-to-size <N>KB|<N>MB` 在完整镜像（含校验和及尾摘要）之后
    // 按 1 KiB flash 块边界追加的全 0xFF 填充；非对齐长度或任一非 0xFF 尾字节一律判损坏。
    if (binBuffer.length % ESP_IMAGE_PAD_BLOCK_BYTES !== 0) {
      return { valid: false, reason: 'trailing-bytes-after-image', hasAppDescMagic, embeddedElfSha256: null };
    }
    for (let offset = expectedTotalLength; offset < binBuffer.length; offset += 1) {
      if (binBuffer[offset] !== 0xff) {
        return { valid: false, reason: 'trailing-bytes-after-image', hasAppDescMagic, embeddedElfSha256: null };
      }
    }
  }
  if (hashAppended === 1) {
    const expectedDigest = createHash('sha256').update(binBuffer.subarray(0, paddedEnd)).digest();
    const actualDigest = binBuffer.subarray(paddedEnd, paddedEnd + ESP_IMAGE_TRAILER_SHA256_LEN);
    if (!expectedDigest.equals(actualDigest)) {
      return { valid: false, reason: 'trailing-sha256-mismatch', hasAppDescMagic, embeddedElfSha256: null };
    }
  }
  if (!hasAppDescMagic || firstSegmentLen < ESP_APP_DESC_SIZE) {
    return { valid: true, reason: null, hasAppDescMagic: false, embeddedElfSha256: null };
  }
  const digest = binBuffer.subarray(
    ESP_APP_DESC_ELF_SHA256_OFFSET,
    ESP_APP_DESC_ELF_SHA256_OFFSET + ESP_APP_DESC_ELF_SHA256_LEN,
  );
  if (digest.every((byte) => byte === 0x00) || digest.every((byte) => byte === 0xff)) {
    return { valid: true, reason: null, hasAppDescMagic: true, embeddedElfSha256: null };
  }
  return { valid: true, reason: null, hasAppDescMagic: true, embeddedElfSha256: digest.toString('hex') };
}

/**
 * 从完整有效的 ESP32 应用镜像内嵌 `esp_app_desc_t` 提取实际生成链写入的源 ELF SHA-256；
 * 镜像损坏、未内嵌或全 0/全 0xFF 时一律返回 null，绝不采信残缺/损坏镜像。
 */
export function extractEmbeddedAppElfSha256(binBuffer) {
  const inspected = inspectEspAppImage(binBuffer);
  return inspected.valid === true ? inspected.embeddedElfSha256 : null;
}

/**
 * 统一校验镜像内嵌 `esp_app_desc_t.app_elf_sha256` 与目标源 ELF 是否存在明确冲突：
 * - 带 `esp_app_desc_t` 魔数的损坏镜像不得被清单或复用路径当作已验证一致；
 * - 完整有效镜像若内嵌非零 `app_elf_sha256` 且与目标 ELF 不一致，直接判定冲突。
 */
function checkImageEmbeddedElfConflict(imageBuffer, expectedSourceElfSha256) {
  const inspected = inspectEspAppImage(imageBuffer);
  if (!inspected.valid && inspected.hasAppDescMagic) {
    return { ok: false, reason: 'binding-image-corrupt', detail: inspected.reason };
  }
  if (inspected.valid && inspected.embeddedElfSha256 !== null
    && typeof expectedSourceElfSha256 === 'string' && expectedSourceElfSha256 !== ''
    && inspected.embeddedElfSha256 !== expectedSourceElfSha256.toLowerCase()) {
    return {
      ok: false,
      reason: 'binding-embedded-elf-mismatch',
      embeddedSourceElfSha256: inspected.embeddedElfSha256,
    };
  }
  return { ok: true, embeddedElfSha256: inspected.valid ? inspected.embeddedElfSha256 : null };
}

/**
 * 严格校验并归一化 BIN 源 ELF 溯源输入（幂等）。
 * 必须提供可验证的源 ELF 路径与不含宿主路径的生成工具证据。
 */
export function normalizeSourceElf(raw) {
  if (!isPlainObject(raw)) return { ok: false, message: 'sourceElf must be an object' };
  const unknown = Object.keys(raw).filter((key) => !SOURCE_ELF_FIELD_SET.has(key));
  if (unknown.length > 0) {
    return { ok: false, message: `sourceElf contains unknown field(s): ${unknown.join(', ')}` };
  }
  if (typeof raw.path !== 'string' || raw.path.trim() === '') {
    return { ok: false, message: 'sourceElf.path must be a non-empty string' };
  }
  const elfPath = raw.path.trim();
  let sha256 = null;
  if (raw.sha256 !== undefined && raw.sha256 !== null) {
    if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(raw.sha256.trim())) {
      return { ok: false, message: 'sourceElf.sha256 must be a 64-character hex SHA-256' };
    }
    sha256 = raw.sha256.trim().toLowerCase();
  }
  let size = null;
  if (raw.size !== undefined && raw.size !== null) {
    if (!Number.isInteger(raw.size) || raw.size <= 0) {
      return { ok: false, message: 'sourceElf.size must be a positive integer' };
    }
    size = raw.size;
  }
  let partition = null;
  if (raw.partition !== undefined && raw.partition !== null) {
    if (!isPlainObject(raw.partition)) {
      return { ok: false, message: 'sourceElf.partition must be an object' };
    }
    const partUnknown = Object.keys(raw.partition).filter((key) => !SOURCE_ELF_PARTITION_FIELD_SET.has(key));
    if (partUnknown.length > 0) {
      return { ok: false, message: `sourceElf.partition contains unknown field(s): ${partUnknown.join(', ')}` };
    }
    if (typeof raw.partition.label !== 'string' || !SAFE_LABEL_PATTERN.test(raw.partition.label.trim())) {
      return { ok: false, message: 'sourceElf.partition.label must be a valid partition label' };
    }
    const partOffset = parseOffsetValue(raw.partition.offset);
    if (partOffset === null) {
      return { ok: false, message: 'sourceElf.partition.offset must be a valid offset' };
    }
    const partSize = parseSizeValue(raw.partition.size);
    if (partSize === null || partSize <= 0) {
      return { ok: false, message: 'sourceElf.partition.size must be a positive size' };
    }
    partition = {
      label: raw.partition.label.trim(),
      offset: formatOffsetHex(partOffset),
      size: partSize,
    };
  }
  const generator = sanitizeGeneratorEvidence(raw.generator);
  if (!generator.ok) return { ok: false, message: `sourceElf.${generator.message}` };
  return {
    ok: true,
    value: {
      path: elfPath,
      ...(sha256 === null ? {} : { sha256 }),
      ...(size === null ? {} : { size }),
      ...(partition === null ? {} : { partition }),
      generator: generator.value,
    },
  };
}

/**
 * 解析并验证显式布局输入：读取指定的分区表文件，校验芯片、Flash 容量、分区表保留区、
 * 分区越界/重叠、唯一应用分区及可选显式偏移。绝不按文件名猜布局或放松芯片校验。
 */
export async function resolveExplicitLayout({
  fileSystem,
  layout,
  expectedChip = null,
}) {
  const normalized = normalizeExplicitLayout(layout);
  if (!normalized.ok) {
    return levelOneFailure('flash/invalid-plan', normalized.message);
  }
  const spec = normalized.value;
  const requestedChip = typeof expectedChip === 'string' && expectedChip.trim() !== '' ? expectedChip.trim() : null;
  if (spec.chip !== undefined && requestedChip !== null
    && normalizeChipName(spec.chip) !== normalizeChipName(requestedChip)) {
    return levelOneFailure(
      'flash/chip-mismatch',
      `Expected chip ${requestedChip}, explicit layout targets ${spec.chip}`,
    );
  }
  const effectiveChip = spec.chip ?? requestedChip;
  if (effectiveChip === null) {
    return levelOneFailure(
      'flash/config-invalid',
      'explicit layout requires layout.chip or expectedChip; chip cannot be guessed',
    );
  }
  if (!isSupportedEsp32Chip(effectiveChip)) {
    return levelOneFailure(
      'flash/unsupported',
      `chip ${effectiveChip} is not a supported ESP32 series chip`,
    );
  }
  const chipNormalized = normalizeChipName(effectiveChip);
  const flashSizeBytes = parseExplicitFlashSizeBytes(spec.flashSize);
  const chipLimit = ESP32_FLASH_LIMITS[chipNormalized];
  if (chipLimit === undefined) {
    return levelOneFailure(
      'flash/unsupported',
      `chip ${effectiveChip} has no confirmed physical flash size limit`,
    );
  }
  if (flashSizeBytes > chipLimit) {
    return levelOneFailure(
      'flash/invalid-plan',
      `explicit layout flashSize ${spec.flashSize} (${flashSizeBytes} bytes) exceeds the physical flash size limit of ${effectiveChip} (${formatFlashSizeLabel(chipLimit)})`,
      { chip: chipNormalized, flashSize: spec.flashSize, flashSizeBytes, maxFlashSizeBytes: chipLimit },
    );
  }
  const tableOffset = parseOffsetValue(spec.partitionTableOffset);
  const tablePath = spec.partitionTablePath;
  const tableName = baseName(tablePath);
  const exists = await fileExists(fileSystem, tablePath);
  if (exists === null) {
    return levelOneFailure(
      'flash/partition-invalid',
      `partition table ${tableName} referenced by explicit layout was not found`,
    );
  }
  const read = await readTextFile(fileSystem, tablePath);
  if (!read.ok) {
    return levelOneFailure('flash/partition-invalid', `partition table ${tableName} cannot be read`);
  }
  const csvStartOffset = tableOffset + PARTITION_TABLE_SECTOR_BYTES;
  let parsed;
  if (/\.csv$/i.test(tableName)) {
    parsed = parseCsvPartitionTable(read.text, { startOffset: csvStartOffset });
  } else {
    parsed = parseBinaryPartitionTable(read.buffer);
    if (!parsed.ok && read.text.includes(',') && !read.text.includes('\0')) {
      parsed = parseCsvPartitionTable(read.text, { startOffset: csvStartOffset });
    }
  }
  if (!parsed.ok) {
    return levelOneFailure(
      'flash/partition-invalid',
      `partition table ${tableName} is invalid: ${parsed.message}`,
    );
  }
  const validationError = validatePartitions(parsed.partitions, flashSizeBytes);
  if (validationError !== null) {
    return levelOneFailure('flash/partition-invalid', `${tableName}: ${validationError}`);
  }
  const tableSize = Number.isSafeInteger(parsed.tableSize) ? parsed.tableSize : (parsed.partitions.length + 1) * 32;
  const tableReservedBytes = Math.max(
    PARTITION_TABLE_SECTOR_BYTES,
    Math.ceil(tableSize / PARTITION_TABLE_SECTOR_BYTES) * PARTITION_TABLE_SECTOR_BYTES,
  );
  const tableReservedEnd = tableOffset + tableReservedBytes;
  if (tableOffset < 0 || tableReservedEnd > flashSizeBytes) {
    return levelOneFailure('flash/partition-invalid', 'partition table lies outside the declared flash size');
  }
  for (const partition of parsed.partitions) {
    if (partition.offset < tableReservedEnd) {
      return levelOneFailure(
        'flash/partition-invalid',
        `partition ${partition.name} occupies the reserved partition table region before ${formatOffsetHex(tableReservedEnd)}`,
      );
    }
  }
  const appPartitions = parsed.partitions.filter((partition) => partition.type === 'app');
  if (appPartitions.length === 0) {
    return levelOneFailure('flash/partition-invalid', 'partition table has no application partition');
  }
  let partition;
  if (spec.appPartition !== undefined) {
    const matches = appPartitions.filter((entry) => entry.name === spec.appPartition);
    if (matches.length === 0) {
      return levelOneFailure(
        'flash/partition-invalid',
        `app partition "${spec.appPartition}" was not found in partition table ${tableName}`,
      );
    }
    if (matches.length > 1) {
      return levelOneFailure(
        'flash/partition-ambiguous',
        `multiple app partitions match "${spec.appPartition}" in partition table ${tableName}`,
      );
    }
    partition = matches[0];
  } else {
    if (appPartitions.length > 1) {
      return levelOneFailure(
        'flash/partition-ambiguous',
        `partition table ${tableName} has multiple application partitions (${appPartitions.map((entry) => entry.name).join(', ')}); specify layout.appPartition`,
      );
    }
    partition = appPartitions[0];
  }
  if (spec.appOffset !== undefined) {
    const expectedAppOffset = parseOffsetValue(spec.appOffset);
    if (expectedAppOffset !== partition.offset) {
      return levelOneFailure(
        'flash/partition-invalid',
        `explicit layout.appOffset ${spec.appOffset} does not match app partition ${partition.name} offset ${formatOffsetHex(partition.offset)}`,
      );
    }
  }
  if (partition.encrypted) {
    return levelOneFailure('flash/unsupported', 'encrypted application partition is not supported');
  }
  const tableSha256 = sha256Hex(read.buffer);
  const configSha256 = sha256Hex(Buffer.from(JSON.stringify({
    kind: 'explicit-layout',
    chip: chipNormalized,
    flashMode: spec.flashMode,
    flashSizeBytes,
    flashFreq: spec.flashFreq,
    partitionTableName: tableName,
    partitionTableSha256: tableSha256,
    partitionTableOffset: tableOffset,
    appPartition: partition.name,
    appOffset: partition.offset,
  })));
  const table = {
    tableName,
    tablePath,
    tableSha256,
    tableSize,
    partitions: parsed.partitions,
    tableFormat: /\.csv$/i.test(tableName) ? 'csv' : 'bin',
  };
  const config = {
    configName: 'explicit-layout',
    configPath: null,
    configDir: dirName(tablePath),
    configSha256,
    chip: effectiveChip,
    chipNormalized,
    flashMode: spec.flashMode,
    flashSize: spec.flashSize,
    flashSizeBytes,
    flashFreq: spec.flashFreq,
    flashFiles: [],
    partitionTable: { file: tableName, offset: tableOffset },
    partitionTableSha256: tableSha256,
    app: { label: partition.name, offset: partition.offset, size: partition.size },
    espflash: true,
    explicitLayout: true,
    cargoTarget: null,
    globalOptions: null,
    elf2imageOptions: dedupeSubcommandOptions([
      '--flash_mode', spec.flashMode,
      '--flash_size', spec.flashSize,
      '--flash_freq', spec.flashFreq,
    ]),
  };
  const configSources = [{ name: 'explicit-layout', sha256: configSha256 }];
  const mapping = {
    offset: partition.offset,
    offsetHex: formatOffsetHex(partition.offset),
    file: null,
  };
  const mappingRecord = {
    configName: 'explicit-layout',
    configSha256,
    partitionTableName: tableName,
    partitionTableSha256: tableSha256,
  };
  return {
    ok: true,
    value: {
      spec,
      config,
      configSources,
      table,
      tableOffset,
      partition,
      mapping,
      mappingRecord,
    },
  };
}

/**
 * 解析并校验 BIN 的显式布局与源 ELF 溯源绑定（纯离线、零进程）。
 * - 校验分区表/偏移/大小越界；
 * - 读取真实源 ELF 文件校验魔数/架构/哈希/大小；
 * - 优先复用实际生成链可验证证据（可信构建清单 `resolveTrustedImageBinding` 或
 *   镜像内嵌 `esp_app_desc_t.app_elf_sha256`）证实 BIN↔ELF 生成关系；
 *   若可验证证据指向不同源 ELF 则直接拒绝；无生成链证据时仅记录用户声明来源
 *   （`relation:'declared', verified:false`，不填充已证 `sourceElfSha256`）。
 * - 返回不含宿主路径的 fingerprint/provenance 字段。
 */
export async function resolveBinProvenance({
  fileSystem,
  binPath = null,
  binBuffer,
  binOffset,
  expectedChip = null,
  layout = null,
  sourceElf = null,
  scope = null,
}) {
  let layoutResolved = null;
  if (layout !== null && layout !== undefined) {
    const resolved = await resolveExplicitLayout({ fileSystem, layout, expectedChip });
    if (!resolved.ok) return resolved;
    layoutResolved = resolved.value;
    const { partition, config } = layoutResolved;
    if (binOffset !== partition.offset) {
      return levelOneFailure(
        'flash/partition-invalid',
        `BIN offset ${formatOffsetHex(binOffset)} does not match confirmed app partition ${partition.name} offset ${formatOffsetHex(partition.offset)}`,
      );
    }
    if (binBuffer.length > partition.size) {
      return levelOneFailure(
        'flash/image-too-large',
        `BIN image (${binBuffer.length} bytes) exceeds confirmed app partition ${partition.name} size (${partition.size} bytes)`,
      );
    }
    if (binOffset + binBuffer.length > config.flashSizeBytes) {
      return levelOneFailure(
        'flash/image-too-large',
        `BIN write range ${formatOffsetHex(binOffset)} + ${binBuffer.length} bytes exceeds declared flash size ${config.flashSize}`,
      );
    }
  }

  let confirmedChipNormalized = layoutResolved !== null
    ? layoutResolved.config.chipNormalized
    : (typeof expectedChip === 'string' && expectedChip.trim() !== '' ? normalizeChipName(expectedChip) : null);
  let confirmedPartition = layoutResolved === null
    ? null
    : {
      label: layoutResolved.partition.name,
      offset: formatOffsetHex(layoutResolved.partition.offset),
      size: layoutResolved.partition.size,
    };
  const flashParams = layoutResolved === null
    ? null
    : {
      flashMode: layoutResolved.config.flashMode,
      flashSize: layoutResolved.config.flashSize,
      flashFreq: layoutResolved.config.flashFreq,
    };
  const mapping = layoutResolved === null ? null : { ...layoutResolved.mappingRecord };
  const declaredFlashSizeBytes = layoutResolved === null ? null : layoutResolved.config.flashSizeBytes;

  if (sourceElf === null || sourceElf === undefined) {
    return {
      ok: true,
      value: {
        chip: confirmedChipNormalized,
        partition: confirmedPartition,
        flashParams,
        mapping,
        declaredFlashSizeBytes,
        sourceElfName: null,
        sourceElfSha256: null,
        sourceElfSize: null,
        declaredSourceElf: null,
        sourceElfProvenance: null,
        generator: null,
        provenance: null,
      },
    };
  }

  const normalizedSource = normalizeSourceElf(sourceElf);
  if (!normalizedSource.ok) {
    return levelOneFailure('flash/invalid-plan', normalizedSource.message);
  }
  const sourceSpec = normalizedSource.value;
  if (confirmedPartition === null && sourceSpec.partition === undefined) {
    return levelOneFailure(
      'flash/invalid-plan',
      'BIN sourceElf binding requires layout or sourceElf.partition to confirm the target partition',
    );
  }
  if (sourceSpec.partition !== undefined) {
    const partOffset = parseOffsetValue(sourceSpec.partition.offset);
    if (confirmedPartition !== null) {
      if (sourceSpec.partition.label !== confirmedPartition.label
        || sourceSpec.partition.offset !== confirmedPartition.offset
        || sourceSpec.partition.size !== confirmedPartition.size) {
        return levelOneFailure(
          'flash/partition-invalid',
          `sourceElf.partition (${sourceSpec.partition.label} ${sourceSpec.partition.offset} ${sourceSpec.partition.size}) conflicts with explicit layout partition (${confirmedPartition.label} ${confirmedPartition.offset} ${confirmedPartition.size})`,
        );
      }
    } else {
      if (partOffset !== binOffset) {
        return levelOneFailure(
          'flash/partition-invalid',
          `BIN offset ${formatOffsetHex(binOffset)} does not match sourceElf.partition offset ${sourceSpec.partition.offset}`,
        );
      }
      if (binBuffer.length > sourceSpec.partition.size) {
        return levelOneFailure(
          'flash/image-too-large',
          `BIN image (${binBuffer.length} bytes) exceeds sourceElf.partition ${sourceSpec.partition.label} size (${sourceSpec.partition.size} bytes)`,
        );
      }
      if (confirmedChipNormalized !== null) {
        const chipLimit = ESP32_FLASH_LIMITS[confirmedChipNormalized];
        if (chipLimit !== undefined && partOffset + sourceSpec.partition.size > chipLimit) {
          return levelOneFailure(
            'flash/image-too-large',
            `sourceElf.partition ${sourceSpec.partition.label} exceeds the flash size limit of ${confirmedChipNormalized}`,
          );
        }
      }
      confirmedPartition = { ...sourceSpec.partition };
    }
  }
  if (binBuffer.length === 0 || binBuffer[0] !== APP_IMAGE_MAGIC) {
    return levelOneFailure(
      'flash/image-invalid',
      'BIN bound to source ELF must start with the ESP application image magic 0xE9',
    );
  }
  const elfInfo = await fileExists(fileSystem, sourceSpec.path);
  if (elfInfo === null) {
    return levelOneFailure(
      'flash/firmware-missing',
      `Source ELF ${baseName(sourceSpec.path)} was not found`,
    );
  }
  const elfRead = await readTextFile(fileSystem, sourceSpec.path);
  if (!elfRead.ok || elfRead.buffer.length === 0) {
    return levelOneFailure(
      'flash/firmware-missing',
      `Source ELF ${baseName(sourceSpec.path)} cannot be read or is empty`,
    );
  }
  const parsedElf = parseElf(elfRead.buffer);
  if (!parsedElf.ok) {
    return levelOneFailure(
      'flash/format-invalid',
      `Source ELF ${baseName(sourceSpec.path)} is invalid (${parsedElf.reason})`,
    );
  }
  const elfSha256 = sha256Hex(elfRead.buffer);
  const elfSize = elfRead.buffer.byteLength;
  if (sourceSpec.sha256 !== undefined && sourceSpec.sha256 !== elfSha256) {
    return levelOneFailure(
      'flash/firmware-mismatch',
      `Source ELF SHA-256 mismatch: expected ${sourceSpec.sha256}, actual ${elfSha256}`,
      { expectedSourceElfSha256: sourceSpec.sha256, actualSourceElfSha256: elfSha256 },
    );
  }
  if (sourceSpec.size !== undefined && sourceSpec.size !== elfSize) {
    return levelOneFailure(
      'flash/firmware-mismatch',
      `Source ELF size mismatch: expected ${sourceSpec.size}, actual ${elfSize}`,
      { expectedSourceElfSize: sourceSpec.size, actualSourceElfSize: elfSize },
    );
  }
  const machineCheck = validateElfMachineForChip(parsedElf.machine, confirmedChipNormalized, 'Source ELF');
  if (!machineCheck.ok) {
    return levelOneFailure(machineCheck.code, machineCheck.message);
  }
  const sourceElfName = baseName(sourceSpec.path);
  const generator = { ...sourceSpec.generator };

  // 优先复用实际生成链可验证证据：
  // 1) 可信构建清单（resolveTrustedImageBinding，区分明确冲突与缺证）；
  // 2) 完整有效 BIN 内嵌 esp_app_desc_t.app_elf_sha256。
  let verifiedEvidence = null;
  if (typeof binPath === 'string' && binPath.trim() !== '') {
    const trustedBinding = await resolveTrustedImageBinding({
      fileSystem,
      firmwarePath: binPath,
      imageBuffer: binBuffer,
      imageSha256: sha256Hex(binBuffer),
      imageSize: binBuffer.length,
      expectedSourceElfSha256: elfSha256,
      expectedChip: confirmedChipNormalized,
      expectedOffset: binOffset,
      scope,
    });
    if (trustedBinding.ok === true) {
      verifiedEvidence = {
        relation: 'verified',
        verified: true,
        evidence: 'trusted-manifest',
        manifestName: trustedBinding.value.manifestName,
      };
    } else if (trustedBinding.conflict === true) {
      if (trustedBinding.reason === 'binding-image-corrupt') {
        return levelOneFailure(
          'flash/image-invalid',
          `BIN image with esp_app_desc_t failed integrity check (${trustedBinding.detail ?? 'corrupt'}) and cannot be verified by manifest ${trustedBinding.manifestName}`,
          {
            reason: trustedBinding.reason,
            detail: trustedBinding.detail ?? null,
            manifestName: trustedBinding.manifestName,
          },
        );
      }
      if (trustedBinding.reason === 'binding-manifest-ambiguous') {
        return levelOneFailure(
          'flash/firmware-mismatch',
          `Multiple trusted build manifests disagree on the source ELF for this BIN (${(trustedBinding.manifestNames ?? []).join(', ')})`,
          {
            reason: trustedBinding.reason,
            manifestNames: trustedBinding.manifestNames ?? [],
            sourceElfSha256s: trustedBinding.sourceElfSha256s ?? [],
            declaredSourceElfSha256: elfSha256,
          },
        );
      }
      if (trustedBinding.reason === 'binding-embedded-elf-mismatch') {
        return levelOneFailure(
          'flash/firmware-mismatch',
          `BIN embedded app_elf_sha256 (${trustedBinding.embeddedSourceElfSha256}) conflicts with trusted build manifest ${trustedBinding.manifestName} (${trustedBinding.manifestSourceElfSha256})`,
          {
            reason: trustedBinding.reason,
            manifestName: trustedBinding.manifestName,
            expectedSourceElfSha256: trustedBinding.manifestSourceElfSha256,
            embeddedSourceElfSha256: trustedBinding.embeddedSourceElfSha256,
            declaredSourceElfSha256: elfSha256,
          },
        );
      }
      return levelOneFailure(
        'flash/firmware-mismatch',
        `Trusted build manifest ${trustedBinding.manifestName} binds this BIN to source ELF ${trustedBinding.actualSourceElfSha256}, which conflicts with declared source ELF ${elfSha256}`,
        {
          reason: trustedBinding.reason,
          expectedSourceElfSha256: trustedBinding.actualSourceElfSha256,
          declaredSourceElfSha256: elfSha256,
          manifestName: trustedBinding.manifestName,
        },
      );
    }
  }
  const embeddedElfSha256 = extractEmbeddedAppElfSha256(binBuffer);
  if (embeddedElfSha256 !== null) {
    if (embeddedElfSha256 !== elfSha256) {
      return levelOneFailure(
        'flash/firmware-mismatch',
        `BIN embedded app_elf_sha256 (${embeddedElfSha256}) does not match declared source ELF (${elfSha256})`,
        {
          embeddedSourceElfSha256: embeddedElfSha256,
          declaredSourceElfSha256: elfSha256,
        },
      );
    }
    if (verifiedEvidence === null) {
      verifiedEvidence = {
        relation: 'verified',
        verified: true,
        evidence: 'embedded-app-desc-elf-sha256',
      };
    }
  }

  const isVerified = verifiedEvidence !== null;
  const sourceElfProvenance = isVerified
    ? {
      relation: 'verified',
      verified: true,
      evidence: verifiedEvidence.evidence,
      ...(verifiedEvidence.manifestName === undefined ? {} : { manifestName: verifiedEvidence.manifestName }),
      sourceElfName,
    }
    : {
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
      sourceElfName,
    };
  const declaredSourceElf = isVerified
    ? null
    : {
      name: sourceElfName,
      sha256: elfSha256,
      size: elfSize,
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
    };
  const provenance = {
    ...sourceElfProvenance,
    sourceElfSha256: elfSha256,
    sourceElfSize: elfSize,
    partition: { ...confirmedPartition },
    generator,
    ...(mapping === null ? {} : { mapping: { ...mapping } }),
    ...(flashParams === null ? {} : { flashParams: { ...flashParams } }),
  };
  return {
    ok: true,
    value: {
      chip: confirmedChipNormalized,
      partition: confirmedPartition,
      flashParams,
      mapping,
      declaredFlashSizeBytes,
      sourceElfName,
      sourceElfSha256: isVerified ? elfSha256 : null,
      sourceElfSize: isVerified ? elfSize : null,
      declaredSourceElf,
      sourceElfProvenance,
      generator,
      provenance,
    },
  };
}

/**
 * 第一级：在进程内解析项目烧录配置（或显式 layout）与分区表，确认应用分区与构建参数。
 * 任何失败都返回 executed:false / processesStarted:0 / outcome:not-executed。
 */
export async function resolveElfTarget({
  fileSystem,
  firmwarePath,
  firmwareBuffer,
  firmwareSha256,
  scope,
  expectedChip = null,
  layout = null,
}) {
  const elf = parseElf(firmwareBuffer);
  if (!elf.ok) {
    return levelOneFailure('flash/format-invalid', `ELF file is invalid (${elf.reason})`);
  }
  const directories = searchDirectories({ firmwarePath, scope });
  let config;
  let configSources;
  let table;
  let tableOffset;
  let partition;
  let mapping;
  let mappingRecord;
  if (layout !== null && layout !== undefined) {
    const resolvedLayout = await resolveExplicitLayout({ fileSystem, layout, expectedChip });
    if (!resolvedLayout.ok) return resolvedLayout;
    ({ config, configSources, table, tableOffset, partition, mapping, mappingRecord } = resolvedLayout.value);
    config.elfPath = firmwarePath;
    config.sources = configSources;
  } else {
    const configResult = await discoverConfigs({ fileSystem, firmwarePath, scope });
    if (!configResult.ok) return configResult;
    ({ config, configSources } = configResult.value);
    // 阻断 6：芯片冲突在启动任何转换进程之前拒绝（零进程、零设备调用）。
    if (typeof expectedChip === 'string' && expectedChip.trim() !== ''
      && normalizeChipName(expectedChip) !== config.chipNormalized) {
      return levelOneFailure(
        'flash/chip-mismatch',
        `Expected chip ${expectedChip}, build config targets ${config.chip}`,
      );
    }
    config.elfPath = firmwarePath;
    config.sources = configSources;
    const tableResult = await resolvePartitionTable({
      fileSystem, config, configSources, directories, firmwarePath,
    });
    if (!tableResult.ok) return tableResult;
    const appResult = resolveAppPartition({ config, table: tableResult.value.table });
    if (!appResult.ok) return appResult;
    table = tableResult.value.table;
    tableOffset = tableResult.value.tableOffset;
    ({ partition, mapping } = appResult.value);
    mappingRecord = {
      configName: config.configName,
      configSha256: config.configSha256,
      partitionTableName: table.tableName,
      partitionTableSha256: table.tableSha256,
      ...(typeof config.cargoTarget === 'string' && config.cargoTarget !== '' ? { cargoTarget: config.cargoTarget } : {}),
    };
    config.partitionTableSha256 = table.tableSha256;
  }
  // 第一级即校验 ELF 架构与芯片家族一致性（零进程拒绝未知 e_machine 与 Xtensa/RISC-V 错配）。
  const machineCheck = validateElfMachineForChip(elf.machine, config.chip, 'ELF');
  if (!machineCheck.ok) {
    return levelOneFailure(machineCheck.code, machineCheck.message);
  }
  // 阻断 4：清单绑定必须基于当前源 ELF 与当前构建参数，先算绑定再读清单；
  // 显式 layout 不猜目录内邻接清单，始终按确认布局执行离线转换。
  const { manifests, existingPath, existingStat } = config.explicitLayout === true
    ? { manifests: [], existingPath: null, existingStat: null }
    : await resolveManifestAndExisting({ fileSystem, config, mapping, directories });
  const trustedManifests = manifests.filter((manifest) => trustedManifestProblem(manifest, {
    config, sourceElfSha256: firmwareSha256, imageSha256: null, imageSize: 0, mapping,
  }) === null);
  const fingerprint = {
    format: 'elf',
    sourceElfSha256: firmwareSha256,
    sourceElfSize: firmwareBuffer.length,
    imageSha256: null,
    imageSize: null,
    offset: formatOffsetHex(partition.offset),
    partition: {
      label: partition.name,
      offset: formatOffsetHex(partition.offset),
      size: partition.size,
    },
    chip: config.chipNormalized,
    flashParams: {
      flashMode: config.flashMode,
      flashSize: config.flashSize,
      flashFreq: config.flashFreq,
    },
    mapping: mappingRecord,
    chipObserved: null,
  };
  return {
    ok: true,
    value: {
      elf,
      config,
      configSources,
      partitionTable: table,
      tableOffset,
      appPartition: partition,
      appMapping: mapping,
      appMappingPath: existingPath,
      appMappingExists: existingStat !== null,
      manifests: trustedManifests,
      allManifests: manifests,
      fingerprint,
      mappingRecord,
      buildParams: {
        chip: config.chipNormalized,
        flashMode: config.flashMode,
        flashSize: config.flashSize,
        flashFreq: config.flashFreq,
        elf2imageOptions: config.elf2imageOptions === null ? null : [...config.elf2imageOptions],
      },
      elfPath: firmwarePath,
      expectedChip,
      outputSegments: elf.segments.map((segment) => ({
        vaddr: segment.vaddr,
        paddr: segment.paddr,
        filesz: segment.filesz,
      })),
    },
  };
}

/**
 * 第二级：离线生成/核对完整应用镜像，检查清单、芯片与范围。
 * 一旦调用 elf2image，失败结果保留 conversion（不删除不覆盖，不标零进程）。
 */
export async function convertElfImage({
  target,
  fileSystem,
  esptool,
  runTool,
  now,
  nextArtifact,
  timeoutMs,
  signal,
}) {
  const { config, appPartition, appMapping, manifests, allManifests, fingerprint } = target;
  const elfPath = target.elfPath;

  const readExistingImage = async () => {
    if (target.appMappingPath === null) return null;
    const read = await readTextFile(fileSystem, target.appMappingPath);
    if (!read.ok) return { ok: false };
    if (read.buffer.length === 0) return { ok: false, empty: true };
    return { ok: true, size: read.buffer.length, sha256: sha256Hex(read.buffer), buffer: read.buffer };
  };

  const sourceElfSha256 = fingerprint.sourceElfSha256;
  const trustedCheck = (manifest) => trustedManifestProblem(manifest, {
    config, sourceElfSha256, imageSha256: null, imageSize: 0, mapping: appMapping,
  });

  // 可信构建清单与已有应用镜像完全一致时直接复用，不再运行 elf2image（也无需依赖
  // 同参数重新生成）。复用前必须统一校验：所有匹配清单不得分歧/指向异源 ELF，
  // 镜像魔数有效，且镜像内嵌 esp_app_desc_t.app_elf_sha256 不得与当前 ELF 冲突或损坏。
  const existingBeforeConvert = await readExistingImage();
  if (existingBeforeConvert?.ok === true && (allManifests?.length ?? 0) > 0) {
    const existingManifestMatches = [];
    for (const manifest of allManifests) {
      if (typeof manifest.text !== 'string') continue;
      let document;
      try {
        document = JSON.parse(manifest.text);
      } catch {
        continue;
      }
      if (document === null || typeof document !== 'object' || Array.isArray(document)) continue;
      const declaredSource = typeof document.sourceElfSha256 === 'string'
        && /^[0-9a-f]{64}$/i.test(document.sourceElfSha256.trim())
        ? document.sourceElfSha256.trim().toLowerCase()
        : null;
      if (declaredSource === null) continue;
      const problem = trustedManifestProblem(manifest, {
        config,
        sourceElfSha256: declaredSource,
        imageSha256: existingBeforeConvert.sha256,
        imageSize: existingBeforeConvert.size,
        mapping: appMapping,
      });
      if (problem === null) {
        existingManifestMatches.push({ name: manifest.name, sourceElfSha256: declaredSource });
      }
    }
    const existingMatchedSources = [...new Set(existingManifestMatches.map((entry) => entry.sourceElfSha256))];
    const zeroProcessConversion = {
      tool: 'elf2image',
      processStarted: false,
      processesStarted: 0,
      outputWritten: false,
      image: { size: existingBeforeConvert.size, sha256: existingBeforeConvert.sha256 },
    };
    if (existingMatchedSources.length > 1) {
      return levelTwoFailure(
        'flash/firmware-mismatch',
        `multiple trusted build manifests disagree on the source ELF for existing application image (${existingManifestMatches.map((entry) => entry.name).join(', ')})`,
        {
          conversion: zeroProcessConversion,
          details: {
            reason: 'binding-manifest-ambiguous',
            manifestNames: existingManifestMatches.map((entry) => entry.name),
            sourceElfSha256s: existingMatchedSources,
          },
        },
      );
    }
    if (existingMatchedSources.length === 1 && existingMatchedSources[0] !== sourceElfSha256) {
      return levelTwoFailure(
        'flash/firmware-mismatch',
        `trusted build manifest ${existingManifestMatches[0].name} binds existing application image to a different source ELF (${existingMatchedSources[0]})`,
        {
          conversion: zeroProcessConversion,
          details: {
            reason: 'binding-source-mismatch',
            manifestName: existingManifestMatches[0].name,
            expectedSourceElfSha256: sourceElfSha256,
            actualSourceElfSha256: existingMatchedSources[0],
          },
        },
      );
    }
    if (manifests.length > 0) {
      const manifestIssues = manifests.map((manifest) => {
        const trust = trustedCheck(manifest);
        if (trust !== null) return trust;
        return manifestProblem(manifest, {
          config, imageSha256: existingBeforeConvert.sha256, imageSize: existingBeforeConvert.size, mapping: appMapping,
        });
      });
      if (manifestIssues.every((issue) => issue === null)) {
        if (existingBeforeConvert.buffer[0] !== APP_IMAGE_MAGIC) {
          return levelTwoFailure(
            'flash/image-invalid',
            'existing application image does not start with the ESP application image magic 0xE9',
            { conversion: zeroProcessConversion },
          );
        }
        const embeddedCheck = checkImageEmbeddedElfConflict(existingBeforeConvert.buffer, sourceElfSha256);
        if (!embeddedCheck.ok) {
          return levelTwoFailure(
            embeddedCheck.reason === 'binding-image-corrupt' ? 'flash/image-invalid' : 'flash/firmware-mismatch',
            embeddedCheck.reason === 'binding-image-corrupt'
              ? `existing application image failed integrity check (${embeddedCheck.detail ?? 'corrupt'}) and cannot be reused via trusted manifest`
              : `existing application image embedded app_elf_sha256 (${embeddedCheck.embeddedSourceElfSha256}) conflicts with source ELF (${sourceElfSha256})`,
            {
              conversion: zeroProcessConversion,
              details: {
                reason: embeddedCheck.reason,
                expectedSourceElfSha256: sourceElfSha256,
                ...(embeddedCheck.embeddedSourceElfSha256 === undefined
                  ? {}
                  : { embeddedSourceElfSha256: embeddedCheck.embeddedSourceElfSha256 }),
                ...(embeddedCheck.detail === undefined ? {} : { detail: embeddedCheck.detail }),
              },
            },
          );
        }
        const conversion = {
          tool: 'elf2image',
          processStarted: false,
          processesStarted: 0,
          exitCode: null,
          timedOut: false,
          aborted: false,
          stdout: '',
          stderr: '',
          outputTruncated: false,
          outputName: baseName(target.appMappingPath),
          outputWritten: true,
          image: { size: existingBeforeConvert.size, sha256: existingBeforeConvert.sha256 },
          reusedExisting: true,
          verifiedByManifests: manifests.map((manifest) => manifest.name),
        };
        return finalizeElfImage({
          target,
          imagePath: target.appMappingPath,
          imageSize: existingBeforeConvert.size,
          imageSha256: existingBeforeConvert.sha256,
          conversion,
          reusedExisting: true,
          expectedChip: target.expectedChip,
        });
      }
    }
  }

  if (esptool === null) {
    if (existingBeforeConvert?.ok === true) {
      return levelTwoFailure(
        'flash/esptool-missing',
        'esptool is not available and the existing application image cannot be verified by a trusted build manifest',
        {
          conversion: {
            tool: 'elf2image',
            processStarted: false,
            processesStarted: 0,
            outputWritten: false,
            image: { size: existingBeforeConvert.size, sha256: existingBeforeConvert.sha256 },
          },
        },
      );
    }
    return levelTwoFailure('flash/esptool-missing', 'esptool is not available for offline elf2image conversion', {
      conversion: { tool: 'elf2image', processStarted: false, processesStarted: 0, outputWritten: false },
    });
  }

  const artifact = await pickArtifactPath({ fileSystem, config, firmwarePath: elfPath, now, nextArtifact });
  // 阻断 3：按 esptool 位置规则，--chip 与全局选项在 elf2image 前，
  // --flash_mode/--flash_size/--flash_freq 与项目构建参数（如 --elf-sha256-offset）在 elf2image 后。
  // 已证实为 esptool v5 时改用新选项拼写（--flash-mode/--flash-size/--flash-freq），
  // 未验证或 v4 保持旧下划线拼写不变。
  const commandStyle = esptool?.commandStyle === 'v5' ? 'v5' : 'legacy';
  const extraArgs = [
    '--chip', target.buildParams.chip,
    'elf2image',
    ...adaptEsptoolSubcommandOptions(
      dedupeSubcommandOptions(target.buildParams.elf2imageOptions ?? []),
      commandStyle,
    ),
    '--output', artifact.outputPath,
    elfPath,
  ];
  const grammar = checkEsptoolArgvOrder(extraArgs);
  if (!grammar.ok) {
    return levelTwoFailure('flash/config-invalid', `invalid elf2image argv: ${grammar.message}`, {
      conversion: { tool: 'elf2image', processStarted: false, processesStarted: 0, outputWritten: false },
    });
  }
  let result;
  try {
    result = await runTool(extraArgs, { timeoutMs, signal });
  } catch (error) {
    const conversion = serializeConversion({
      result: { exitCode: null, stdout: '', stderr: error instanceof Error ? error.message : String(error) },
      outputName: artifact.outputName,
      image: null,
    });
    return levelTwoFailure('flash/elf2image-failed', 'elf2image could not be started', { conversion });
  }
  const bounded = serializeConversion({ result, outputName: artifact.outputName, image: null });
  if (result.timedOut) {
    return levelTwoFailure('flash/timeout', 'elf2image timed out', { conversion: bounded });
  }
  if (result.aborted) {
    return levelTwoFailure('flash/aborted', 'elf2image was aborted', { conversion: bounded });
  }
  if (result.exitCode !== 0) {
    return levelTwoFailure(
      'flash/elf2image-failed',
      `elf2image failed with exit code ${String(result.exitCode)}`,
      { conversion: bounded },
    );
  }
  const outputInfo = await fileExists(fileSystem, artifact.outputPath);
  if (outputInfo === null) {
    return levelTwoFailure(
      'flash/elf2image-failed',
      'elf2image exited 0 but produced no application image',
      { conversion: bounded },
    );
  }
  const outputRead = await readTextFile(fileSystem, artifact.outputPath);
  if (!outputRead.ok || outputRead.buffer.length === 0) {
    return levelTwoFailure(
      'flash/elf2image-failed',
      'elf2image application image is empty or unreadable',
      { conversion: bounded },
    );
  }
  const image = {
    size: outputRead.buffer.length,
    sha256: sha256Hex(outputRead.buffer),
  };
  const conversion = serializeConversion({
    result, outputName: artifact.outputName, image, extra: { outputWritten: true },
  });
  if (outputRead.buffer[0] !== APP_IMAGE_MAGIC) {
    return levelTwoFailure(
      'flash/image-invalid',
      'generated application image does not start with the ESP application image magic 0xE9',
      { conversion },
    );
  }
  const generatedEmbeddedCheck = checkImageEmbeddedElfConflict(outputRead.buffer, sourceElfSha256);
  if (!generatedEmbeddedCheck.ok) {
    return levelTwoFailure(
      generatedEmbeddedCheck.reason === 'binding-image-corrupt' ? 'flash/image-invalid' : 'flash/firmware-mismatch',
      generatedEmbeddedCheck.reason === 'binding-image-corrupt'
        ? `generated application image failed integrity check (${generatedEmbeddedCheck.detail ?? 'corrupt'})`
        : `generated application image embedded app_elf_sha256 (${generatedEmbeddedCheck.embeddedSourceElfSha256}) conflicts with source ELF (${sourceElfSha256})`,
      { conversion },
    );
  }
  for (const manifest of allManifests ?? manifests) {
    const trust = trustedCheck(manifest);
    const problem = trust === null
      ? manifestProblem(manifest, {
        config, imageSha256: image.sha256, imageSize: image.size, mapping: appMapping,
      })
      : trust;
    if (problem !== null) {
      return levelTwoFailure(
        'flash/firmware-mismatch',
        `trusted build manifest ${manifest.name} does not match: ${problem}`,
        { conversion },
      );
    }
  }
  const manifestVerified = manifests.length > 0 ? manifests.map((manifest) => manifest.name) : undefined;

  const existing = await readExistingImage();
  if (existing !== null) {
    if (!existing.ok || existing.sha256 !== image.sha256 || existing.size !== image.size) {
      return levelTwoFailure(
        'flash/firmware-mismatch',
        'existing application image does not match the image generated with the same build parameters',
        { conversion },
      );
    }
  }
  const imagePath = existing?.ok === true ? target.appMappingPath : artifact.outputPath;
  return finalizeElfImage({
    target,
    imagePath,
    imageSize: image.size,
    imageSha256: image.sha256,
    conversion: manifestVerified === undefined ? conversion : { ...conversion, verifiedByManifests: manifestVerified },
    reusedExisting: existing?.ok === true,
    expectedChip: target.expectedChip,
  });
}

function finalizeElfImage({
  target, imagePath, imageSize, imageSha256, conversion, reusedExisting = false, expectedChip = undefined,
}) {
  const { config, appPartition, appMapping, fingerprint, elf } = target;
  if (typeof expectedChip === 'string' && expectedChip.trim() !== ''
    && normalizeChipName(expectedChip) !== config.chipNormalized) {
    return levelTwoFailure(
      'flash/chip-mismatch',
      `Expected chip ${expectedChip}, build config targets ${config.chip}`,
      { conversion, reusedExisting },
    );
  }
  const machineCheck = validateElfMachineForChip(elf.machine, config.chip, 'ELF');
  if (!machineCheck.ok) {
    return levelTwoFailure(
      machineCheck.code,
      machineCheck.message,
      { conversion, reusedExisting },
    );
  }
  if (imageSize <= 0) {
    return levelTwoFailure('flash/image-invalid', 'application image is empty', { conversion });
  }
  if (imageSize > appPartition.size) {
    return levelTwoFailure(
      'flash/image-too-large',
      `application image (${imageSize} bytes) exceeds the confirmed app partition size (${appPartition.size} bytes)`,
      { conversion, reusedExisting },
    );
  }
  if (appPartition.offset + imageSize > config.flashSizeBytes) {
    return levelTwoFailure(
      'flash/image-too-large',
      'application image write range exceeds the configured flash size',
      { conversion, reusedExisting },
    );
  }
  const verifiedByManifest = reusedExisting === true
    && Array.isArray(conversion?.verifiedByManifests)
    && conversion.verifiedByManifests.length > 0;
  const sourceElfProvenance = {
    relation: 'verified',
    verified: true,
    evidence: verifiedByManifest ? 'trusted-manifest' : 'elf2image',
    ...(verifiedByManifest ? { manifestName: conversion.verifiedByManifests[0] } : {}),
  };
  const finalFingerprint = {
    ...fingerprint,
    sourceElfProvenance,
    imageSha256,
    imageSize,
    chip: config.chipNormalized,
  };
  const offsetHex = formatOffsetHex(appPartition.offset);
  const planFields = {
    format: 'elf',
    offset: offsetHex,
    chip: config.chipNormalized,
    flashParams: { ...finalFingerprint.flashParams },
    partition: { ...finalFingerprint.partition },
    mapping: { ...finalFingerprint.mapping },
    firmware: finalFingerprint,
    fingerprint: finalFingerprint,
    sourceElfSha256: fingerprint.sourceElfSha256,
    sourceElfSize: fingerprint.sourceElfSize,
    sourceElfProvenance,
    imageSha256,
    imageSize,
    // 只生成一项完整应用镜像写入计划；多加载段 ELF 也始终只有这一项。
    writes: [{
      offset: offsetHex,
      size: imageSize,
      sha256: imageSha256,
      format: 'bin',
    }],
    elfLoadSegmentCount: Array.isArray(elf.segments) ? elf.segments.length : 0,
  };
  return {
    ok: true,
    value: {
      imagePath,
      imageSize,
      imageSha256,
      conversion: { ...conversion, reusedExisting },
      fingerprint: finalFingerprint,
      planFields,
      offsetHex,
      writeFile: imagePath,
      replay: { existing: reusedExisting === true },
    },
  };
}

export { CONFIG_FILE_NAMES, MANIFEST_FILE_NAMES, parseCsvPartitionTable };
