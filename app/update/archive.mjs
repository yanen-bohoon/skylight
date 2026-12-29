import { lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

import { MAX_ASSET_BYTES, UpdateError } from './contract.mjs';

/**
 * 最小安全 ZIP 解包（只读发布包资产，不执行其中的任何内容）。
 *
 * 拒绝：路径穿越（`..` / 绝对路径 / 盘符 / 反斜杠规范化后越界）、符号链接、
 * 重复路径、加密条目、非 stored/deflate 压缩、CRC/长度不符与解压炸弹上限。
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function invalid(message) {
  throw new UpdateError('archive-invalid', message);
}

function unsafe(message, details = null) {
  throw new UpdateError('archive-unsafe-entry', message, details);
}

function findEndOfCentralDirectory(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) invalid('ZIP 文件过短');
  const minimum = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  invalid('ZIP 缺少结束目录记录');
}

function safeSegments(rawName, isDirectoryEntry) {
  if (rawName.includes('\0')) unsafe('ZIP 条目名包含 NUL', { name: rawName });
  const normalized = rawName.split('\\').join('/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    unsafe('ZIP 条目使用绝对路径', { name: rawName });
  }
  const trailingSlash = normalized.endsWith('/');
  const trimmed = normalized.replace(/\/+$/, '');
  if (trimmed === '') unsafe('ZIP 条目名为空', { name: rawName });
  const segments = trimmed.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      unsafe('ZIP 条目路径越界', { name: rawName });
    }
  }
  return {
    segments,
    directory: isDirectoryEntry || trailingSlash,
    normalized: `${segments.join('/')}${isDirectoryEntry || trailingSlash ? '/' : ''}`,
  };
}

function parseCentralEntries(buffer, { maxEntries, maxEntryBytes, maxTotalBytes }) {
  const eocd = findEndOfCentralDirectory(buffer);
  const disk = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  if (disk !== 0 || centralDisk !== 0) invalid('不支持分卷 ZIP');
  const entriesDisk = buffer.readUInt16LE(eocd + 8);
  const entriesTotal = buffer.readUInt16LE(eocd + 10);
  if (entriesDisk !== entriesTotal) invalid('ZIP 条目计数不一致');
  if (entriesTotal > maxEntries) unsafe(`ZIP 条目过多：${entriesTotal}`);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize > buffer.length) invalid('ZIP 中央目录越界');

  const entries = [];
  const seen = new Set();
  let cursor = centralOffset;
  let totalBytes = 0;
  const end = centralOffset + centralSize;
  for (let index = 0; index < entriesTotal; index += 1) {
    if (cursor + 46 > end) invalid('ZIP 中央目录条目截断');
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) invalid('ZIP 中央目录签名非法');
    const flags = buffer.readUInt16LE(cursor + 8);
    const method = buffer.readUInt16LE(cursor + 10);
    const expectedCrc = buffer.readUInt32LE(cursor + 16);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const externalAttrs = buffer.readUInt32LE(cursor + 38);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const recordEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (recordEnd > end) invalid('ZIP 中央目录条目越界');
    if ((flags & 0x0001) !== 0) unsafe('不支持的加密 ZIP 条目');
    if (method !== 0 && method !== 8) invalid(`不支持的 ZIP 压缩方法：${method}`);
    if (uncompressedSize > maxEntryBytes) unsafe(`ZIP 条目解压后过大：${uncompressedSize}`);
    totalBytes += uncompressedSize;
    if (totalBytes > maxTotalBytes) unsafe(`ZIP 解压总量过大：${totalBytes}`);

    const rawName = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const mode = (externalAttrs >>> 16) & 0xffff;
    const fileType = mode & 0xf000;
    if (fileType === 0xa000) unsafe('ZIP 条目是符号链接', { name: rawName });
    if (fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000) {
      unsafe('ZIP 条目类型不受支持', { name: rawName, mode: mode.toString(8) });
    }
    // 非 Unix 工具写出的 ZIP 可能把 externalAttrs 高 16 位留空或写成目录位；以名字尾斜杠与
    // 文件类型位共同判定，符号链接位始终拒绝。
    const isDir = rawName.endsWith('/') || fileType === 0x4000;
    const safe = safeSegments(rawName, isDir);
    if (safe.directory && uncompressedSize !== 0) unsafe('ZIP 目录条目携带数据', { name: rawName });
    if (seen.has(safe.normalized)) {
      throw new UpdateError('archive-duplicate-entry', `ZIP 存在重复条目：${safe.normalized}`, { name: rawName });
    }
    seen.add(safe.normalized);

    entries.push({
      index,
      rawName,
      normalized: safe.normalized,
      segments: safe.segments,
      directory: safe.directory,
      method,
      flags,
      expectedCrc,
      compressedSize,
      uncompressedSize,
      localOffset,
    });
    cursor = recordEnd;
  }
  if (cursor !== end) invalid('ZIP 中央目录尾部有多余数据');
  return entries;
}

export function extractZip(buffer, destDir, options = {}) {
  const maxEntries = Number.isInteger(options.maxEntries) ? options.maxEntries : 10000;
  const maxAssetBytes = Number.isInteger(options.maxAssetBytes) ? options.maxAssetBytes : MAX_ASSET_BYTES;
  const maxEntryBytes = Number.isInteger(options.maxEntryBytes) ? options.maxEntryBytes : maxAssetBytes;
  const maxTotalBytes = Number.isInteger(options.maxTotalBytes) ? options.maxTotalBytes : maxAssetBytes * 4;
  const entries = parseCentralEntries(buffer, { maxEntries, maxEntryBytes, maxTotalBytes });

  const destRoot = path.resolve(destDir);
  mkdirSync(destRoot, { recursive: true });
  const names = [];
  let totalBytes = 0;
  for (const entry of entries) {
    const target = path.resolve(destRoot, ...entry.segments);
    if (target === destRoot || !target.startsWith(`${destRoot}${path.sep}`)) {
      unsafe('ZIP 条目解析后越出目标目录', { name: entry.rawName });
    }
    if (entry.directory) {
      mkdirSync(target, { recursive: true });
      names.push(entry.normalized);
      continue;
    }
    const local = entry.localOffset;
    if (local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      invalid('ZIP 本地文件头缺失或非法');
    }
    const localNameLength = buffer.readUInt16LE(local + 26);
    const localExtraLength = buffer.readUInt16LE(local + 28);
    const localName = buffer.toString('utf8', local + 30, local + 30 + localNameLength);
    if (localName !== entry.rawName) invalid('ZIP 本地文件头与中央目录条目名不一致');
    const dataStart = local + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) invalid('ZIP 条目压缩数据越界');
    const compressed = buffer.subarray(dataStart, dataEnd);
    let data;
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) invalid('ZIP stored 条目长度不一致');
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: maxEntryBytes + 1 });
      } catch (error) {
        invalid(`ZIP 解压失败：${error.message}`);
      }
      if (data.length > maxEntryBytes) unsafe('ZIP 条目解压后超过上限');
    }
    if (data.length !== entry.uncompressedSize) invalid('ZIP 条目解压长度与目录不一致');
    if (crc32(data) !== entry.expectedCrc) invalid('ZIP 条目 CRC32 校验失败');
    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) unsafe('ZIP 解压总量超过上限');
    mkdirSync(path.dirname(target), { recursive: true });
    try {
      writeFileSync(target, data, { flag: 'wx' });
    } catch (error) {
      if (error?.code === 'EEXIST') {
        throw new UpdateError('archive-duplicate-entry', `ZIP 条目与已有文件冲突：${entry.normalized}`);
      }
      throw error;
    }
    names.push(entry.normalized);
  }
  return { entries: names, bytes: totalBytes };
}

/** 发布包根目录：安装脚本在 ZIP 根，或 ZIP 只有一个顶层目录且其中包含 install 脚本。 */
export function findPackageRoot(extractDir) {
  const root = path.resolve(extractDir);
  const installBase = 'install';
  const installScript = `${installBase}.ps1`;
  const direct = path.join(root, installScript);
  try {
    if (lstatSync(direct).isFile()) return root;
  } catch {
    // fall through
  }
  const entries = readdirSync(root, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) {
    throw new UpdateError('archive-package-root-invalid', '发布包根目录结构不符合 b7 包布局', {
      entries: entries.map((entry) => entry.name),
    });
  }
  const nested = path.join(root, entries[0].name);
  const nestedInstall = path.join(nested, installScript);
  try {
    if (lstatSync(nestedInstall).isFile()) return nested;
  } catch {
    // fall through
  }
  throw new UpdateError('archive-package-root-invalid', '发布包内缺少 install.ps1');
}
