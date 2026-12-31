/**
 * 最小 ELF32 符号读取（L1，供 debug_inspect 的变量/任务符号匹配使用）。
 *
 * 只解析 ELF32 little-endian（ESP32-S3 Xtensa / ARM Cortex-M）的 `.symtab`/`.strtab` 与 build-id；
 * 不执行任何代码、不做 DWARF 展开。无法证明与设备固件匹配时由服务层标
 * `symbolMatch.verified:false`，这里只提供 ELF 自身的事实（sha256/symbols/build-id）。
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';

export const ELF_MAX_BYTES = 16 * 1024 * 1024;
export const ELF_MAX_SYMBOLS = 20_000;
export const EM_XTENSA = 94;
export const EM_ARM = 40;
const MACHINE_NAMES = Object.freeze({ [EM_XTENSA]: 'xtensa', [EM_ARM]: 'arm' });
const ELF_MAGIC = 0x7f454c46;
const SHT_SYMTAB = 2;
const SHT_STRTAB = 3;
const SHT_NOTE = 7;

const typeName = (type) => ({
  0: 'NOTYPE', 1: 'OBJECT', 2: 'FUNC', 3: 'SECTION', 4: 'FILE', 5: 'COMMON', 6: 'TLS',
})[type] ?? `TYPE_${type}`;

function cString(buffer, offset, limit) {
  if (offset < 0 || offset >= limit) return null;
  let end = offset;
  while (end < limit && buffer[end] !== 0) end += 1;
  return buffer.toString('utf8', offset, end);
}

/**
 * @param {Buffer} buffer
 * @returns {{ format: string, machine: number, machineName: string, entry: number, buildId: string|null, symbols: Array<object>, symbolCount: number }}
 */
export function parseElfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 52) throw new Error('ELF 文件过短');
  if (buffer.readUInt32BE(0) !== ELF_MAGIC) throw new Error('不是 ELF 文件');
  const elfClass = buffer[4];
  const elfData = buffer[5];
  if (elfClass !== 1) throw new Error(`只支持 ELF32，收到 class=${elfClass}`);
  if (elfData !== 1) throw new Error(`只支持 little-endian ELF，收到 data=${elfData}`);
  const machine = buffer.readUInt16LE(18);
  if (machine !== EM_XTENSA && machine !== EM_ARM) {
    throw new Error(`只支持 Xtensa (e_machine=94) 或 ARM (e_machine=40) ELF，收到 ${machine}`);
  }
  const entry = buffer.readUInt32LE(24);
  const shoff = buffer.readUInt32LE(32);
  const shentsize = buffer.readUInt16LE(46);
  const shnum = buffer.readUInt16LE(48);
  const shstrndx = buffer.readUInt16LE(50);
  if (shnum === 0 || shoff === 0) {
    return { format: 'elf32-le', machine, machineName: MACHINE_NAMES[machine], entry, buildId: null, symbols: [], symbolCount: 0 };
  }
  if (shentsize < 40 || shoff + shnum * shentsize > buffer.length) throw new Error('ELF section table 越界');
  const sections = [];
  for (let index = 0; index < shnum; index += 1) {
    const at = shoff + index * shentsize;
    sections.push({
      index,
      nameOffset: buffer.readUInt32LE(at),
      type: buffer.readUInt32LE(at + 4),
      flags: buffer.readUInt32LE(at + 8),
      address: buffer.readUInt32LE(at + 12),
      offset: buffer.readUInt32LE(at + 16),
      size: buffer.readUInt32LE(at + 20),
      link: buffer.readUInt32LE(at + 24),
      info: buffer.readUInt32LE(at + 28),
      alignment: buffer.readUInt32LE(at + 32),
      entsize: buffer.readUInt32LE(at + 36),
    });
  }
  const shstr = shstrndx < sections.length ? sections[shstrndx] : null;
  const sectionName = (section) => (shstr === null
    ? null
    : cString(buffer, shstr.offset + section.nameOffset, Math.min(buffer.length, shstr.offset + shstr.size)));
  for (const section of sections) section.name = sectionName(section);

  let buildId = null;
  for (const section of sections) {
    if (section.type !== SHT_NOTE || section.offset + section.size > buffer.length) continue;
    if (section.name !== '.note.gnu.build-id' && buildId !== null) continue;
    let at = section.offset;
    const end = section.offset + section.size;
    while (at + 12 <= end) {
      const namesz = buffer.readUInt32LE(at);
      const descsz = buffer.readUInt32LE(at + 4);
      const noteType = buffer.readUInt32LE(at + 8);
      const nameStart = at + 12;
      const descStart = nameStart + ((namesz + 3) & ~3);
      if (descStart + descsz > end) break;
      const name = cString(buffer, nameStart, nameStart + namesz);
      if (name === 'GNU' && noteType === 3 && descsz > 0) {
        buildId = buffer.toString('hex', descStart, descStart + descsz);
        break;
      }
      at = descStart + ((descsz + 3) & ~3);
    }
    if (buildId !== null) break;
  }

  const symtab = sections.find((section) => section.type === SHT_SYMTAB)
    ?? sections.find((section) => section.type === 11);
  const symbols = [];
  if (symtab !== undefined && symtab.entsize >= 16 && symtab.offset + symtab.size <= buffer.length) {
    const strtab = sections[symtab.link];
    if (strtab !== undefined && strtab.type === SHT_STRTAB && strtab.offset + strtab.size <= buffer.length) {
      const strEnd = strtab.offset + strtab.size;
      const count = Math.floor(symtab.size / symtab.entsize);
      for (let index = 1; index < count && symbols.length < ELF_MAX_SYMBOLS; index += 1) {
        const at = symtab.offset + index * symtab.entsize;
        const nameOffset = buffer.readUInt32LE(at);
        const value = buffer.readUInt32LE(at + 4);
        const size = buffer.readUInt32LE(at + 8);
        const info = buffer[at + 12];
        const other = buffer[at + 13];
        const shndx = buffer.readUInt16LE(at + 14);
        const name = cString(buffer, strtab.offset + nameOffset, strEnd);
        if (name === null || name === '') continue;
        const type = info & 0x0f;
        const bind = info >> 4;
        if (shndx === 0 || value === 0) continue;
        symbols.push({ name, address: value, size, type: typeName(type), bind, shndx, other });
      }
    }
  }
  return {
    format: 'elf32-le',
    machine,
    machineName: MACHINE_NAMES[machine],
    entry,
    buildId,
    symbols,
    symbolCount: symbols.length,
  };
}

/** 读受控配置指向的 ELF 文件（调用方负责把 ref 解析成路径；这里只做大小/哈希/解析）。 */
export function loadElfFile(filePath) {
  const stat = statSync(filePath);
  if (!stat.isFile()) throw new Error('ELF 路径不是文件');
  if (stat.size > ELF_MAX_BYTES) throw new Error(`ELF 超过上限 ${ELF_MAX_BYTES} 字节`);
  const buffer = readFileSync(filePath);
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const parsed = parseElfBuffer(buffer);
  return { ...parsed, size: buffer.length, sha256 };
}
