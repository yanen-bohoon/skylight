// 把第 N 条变异应用到 host/serial-transport.js（原文件另存为 .tmp/serial-transport.js.bak）
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';

const FILE = 'host/serial-transport.js';
const BACKUP = '.tmp/serial-transport.js.bak';
if (!existsSync(BACKUP)) copyFileSync(FILE, BACKUP);

const specs = JSON.parse(readFileSync('.tmp/mutation-specs.json', 'utf8'));
const index = Number(process.argv[2]);
const spec = specs[index];
if (spec === undefined) {
  console.error(`no mutation at index ${process.argv[2]}`);
  process.exit(2);
}
const original = readFileSync(BACKUP, 'utf8');
if (!original.includes(spec.from)) {
  console.error(`${spec.id} 变异点找不到`);
  process.exit(3);
}
writeFileSync(FILE, original.replace(spec.from, spec.to));
console.log(`${spec.id} ${spec.name}`);
