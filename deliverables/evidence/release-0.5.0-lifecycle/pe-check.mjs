import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const file = process.argv[2];
if (!file) { console.error('usage: pe-check.mjs <exe>'); process.exit(2); }
const buf = readFileSync(file);
const sha256 = createHash('sha256').update(buf).digest('hex');
const peOff = buf.readUInt32LE(0x3c);
if (buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') throw new Error('not PE');
const machine = buf.readUInt16LE(peOff + 4);
const numSections = buf.readUInt16LE(peOff + 6);
const optSize = buf.readUInt16LE(peOff + 20);
const optOff = peOff + 24;
const magic = buf.readUInt16LE(optOff);
const subsystem = buf.readUInt16LE(optOff + 68);
const isPe32Plus = magic === 0x20b;
const dirOff = optOff + (isPe32Plus ? 112 : 96);
const resRva = buf.readUInt32LE(dirOff + 2 * 8);
const resSize = buf.readUInt32LE(dirOff + 2 * 8 + 4);
const secOff = optOff + optSize;
const sections = [];
for (let i = 0; i < numSections; i++) {
  const s = secOff + i * 40;
  sections.push({
    name: buf.toString('ascii', s, s + 8).replace(/\0+$/g, ''),
    vsize: buf.readUInt32LE(s + 8),
    vaddr: buf.readUInt32LE(s + 12),
    rawSize: buf.readUInt32LE(s + 16),
    rawPtr: buf.readUInt32LE(s + 20),
  });
}
function rvaToOff(rva) {
  for (const s of sections) {
    if (rva >= s.vaddr && rva < s.vaddr + Math.max(s.vsize, s.rawSize)) {
      return s.rawPtr + (rva - s.vaddr);
    }
  }
  throw new Error(`unmapped RVA 0x${rva.toString(16)}`);
}
const types = [];
if (resRva && resSize) {
  const r = rvaToOff(resRva);
  const named = buf.readUInt16LE(r + 12);
  const ids = buf.readUInt16LE(r + 14);
  for (let i = 0; i < named + ids; i++) {
    const entry = r + 16 + i * 8;
    const nameOrId = buf.readUInt32LE(entry);
    if (nameOrId & 0x80000000) types.push('named');
    else types.push(nameOrId);
  }
}
console.log(JSON.stringify({
  file,
  bytes: buf.length,
  sha256,
  machine: `0x${machine.toString(16)}`,
  magic: `0x${magic.toString(16)}`,
  subsystem,
  subsystemLabel: subsystem === 2 ? 'GUI' : subsystem === 3 ? 'CUI' : 'other',
  resourceTypes: types,
  resourceTypesHex: types.map((t) => typeof t === 'number' ? `0x${t.toString(16)}` : t),
}, null, 2));
