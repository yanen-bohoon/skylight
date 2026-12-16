// 交付自证：本卡有没有影响 client.js？
// 先干跑构建（不写盘），再真跑一次构建（up-to-date 时会明确说没写）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import { buildClient, CLIENT_REGIONS } from '../../scripts/build-client.mjs';

const clientPath = new URL('../../client.js', import.meta.url);
const sha = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');

const before = fs.readFileSync(clientPath);
const current = before.toString('utf8');
const sources = new Map(CLIENT_REGIONS.map((region) => [
  region.id,
  fs.readFileSync(new URL(`../../${region.file}`, import.meta.url), 'utf8'),
]));
const { contents, changed } = buildClient(current, sources);

console.log(JSON.stringify({
  sha256Before: sha(before),
  sha256AfterDryRun: sha(Buffer.from(contents, 'utf8')),
  bytesIdentical: contents === current,
  regionsWouldChange: changed,
  // 本卡改的文件是不是构建输入：client.js 的生成区只内联 CLIENT_REGIONS 里的文件。
  buildInputs: CLIENT_REGIONS.map((region) => region.file),
}, null, 2));
