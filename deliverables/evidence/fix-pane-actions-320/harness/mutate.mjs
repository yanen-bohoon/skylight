// 变异验证用的一次性脚本：改一个字符串，跑完由调用方还原（备份在 tmp/）。
import fs from 'node:fs';

const [, , file, from, to] = process.argv;
const text = fs.readFileSync(file, 'utf8');
if (!text.includes(from)) {
  console.error(`anchor not found in ${file}: ${from}`);
  process.exit(1);
}
fs.writeFileSync(file, text.replace(from, to));
console.log(`mutated ${file}`);
