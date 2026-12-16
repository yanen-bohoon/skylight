// 变异验证用的一次性脚本：改一个字符串，跑完由调用方还原（备份在 tmp/）。
import fs from 'node:fs';

const [, , file, from, to] = process.argv;
const text = fs.readFileSync(file, 'utf8');
// 仓库里的源文件是 CRLF：锚点按 LF 写，这里按实际文件换成 CRLF 再找。
const crlf = text.includes('\r\n');
const anchor = crlf ? from.replace(/\n/g, '\r\n') : from;
const replacement = crlf ? to.replace(/\n/g, '\r\n') : to;
if (!text.includes(anchor)) {
  console.error(`anchor not found in ${file}: ${from}`);
  process.exit(1);
}
fs.writeFileSync(file, text.replace(anchor, replacement));
console.log(`mutated ${file}`);
