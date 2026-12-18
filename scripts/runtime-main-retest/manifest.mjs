#!/usr/bin/env node
// 证据包 SHA256 清单：逐文件记录路径、字节数、SHA256。可对任意交付目录运行。
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, join, relative } from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}
const evidence = resolve(option('evidence'));
const output = resolve(option('output', join(evidence, 'sha256-manifest.json')));
const extra = [];
for (let index = 0; index < args.length; index += 1) {
  if (args[index] === '--include' && index + 1 < args.length) extra.push(resolve(args[index + 1]));
}
const files = [];
function walk(directory) {
  for (const name of readdirSync(directory).sort()) {
    const full = join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else files.push(full);
  }
}
walk(evidence);
for (const file of extra) files.push(file);
const rows = files
  .filter(file => file !== output)
  .map(file => {
    const bytes = readFileSync(file);
    return { path: relative(evidence, file).replaceAll('\\', '/'), bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  });
const manifest = {
  schema: 'skylight-runtime-retest-sha256/1',
  generatedAt: new Date().toISOString(),
  root: evidence,
  fileCount: rows.length,
  totalBytes: rows.reduce((total, row) => total + row.bytes, 0),
  files: rows,
};
writeFileSync(output, JSON.stringify(manifest, null, 2));
console.log(JSON.stringify({ ok: true, output, fileCount: manifest.fileCount, totalBytes: manifest.totalBytes }));
