#!/usr/bin/env node
// 证据目录 SHA256 清单：逐文件记录相对路径、字节数与哈希（清单自身不列入）。
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const root = resolve(option('dir', 'deliverables/evidence/runtime-gpu-diagnose'));
const out = resolve(option('out', join(root, 'sha256-manifest.json')));
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const files = [];
const walk = directory => {
  for (const name of readdirSync(directory).sort()) {
    const full = join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else if (full !== out) files.push({ path: relative(root, full).replaceAll('\\', '/'), bytes: stat.size, sha256: sha256(readFileSync(full)) });
  }
};
walk(root);
writeFileSync(out, `${JSON.stringify({ schema: 'skylight-gpu-diagnose-manifest/1', generatedAt: new Date().toISOString(), root: '<evidence>', files }, null, 2)}\n`);
console.log(JSON.stringify({ files: files.length, out }));
