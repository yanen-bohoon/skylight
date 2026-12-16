// 应用第 N 条变异（target 写在 specs 里；原文件另存为 .tmp/backup-<file>）
import { readFileSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';

const specs = JSON.parse(readFileSync('.tmp/mutation-specs.json', 'utf8'));
const spec = specs[Number(process.argv[2])];
if (spec === undefined) {
  console.error('no mutation at that index');
  process.exit(2);
}
const target = spec.target;
const backup = `.tmp/backup-${target.replace(/[\\/]/g, '_')}`;
if (!existsSync(backup)) copyFileSync(target, backup);
const original = readFileSync(backup, 'utf8');
if (!original.includes(spec.from)) {
  console.error(`${spec.id} 变异点找不到 in ${target}`);
  process.exit(3);
}
writeFileSync(target, original.replace(spec.from, spec.to));
console.log(`${spec.id} ${spec.name} (${target})`);
