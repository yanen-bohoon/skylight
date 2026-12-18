#!/usr/bin/env node
// 生成可写的诊断副本：只改 shell/window.html 注入一段诊断 CSS（不改产品 JS/数据）。
// 用于回答“某组件从首屏就不存在时，GPU 进程还分配多少”，避免 reload 残留干扰。
import { cpSync, mkdirSync, readFileSync, writeFileSync, chmodSync, readdirSync, statSync, symlinkSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const source = resolve(arg('snapshot'));
const out = resolve(arg('out'));
const css = arg('css', '');
const label = arg('label', 'variant');
const sourceMarker = JSON.parse(readFileSync(join(source, '.baseline-source.json'), 'utf8'));
if (existsSync(out) && readdirSync(out).length > 0) {
  console.error(`输出目录非空: ${out}`);
  process.exit(3);
}
mkdirSync(out, { recursive: true });
cpSync(source, out, {
  recursive: true,
  filter: path => !path.includes(`${join(source, 'node_modules')}`),
});
// 只读复用依赖：复制出来的副本不再继承源快照的 junction。
symlinkSync(join(source, 'node_modules'), join(out, 'node_modules'), 'junction');

const walk = directory => {
  for (const name of readdirSync(directory)) {
    const full = join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full);
    else { try { chmodSync(full, 0o666); } catch {} }
  }
};
walk(out);
const htmlPath = join(out, 'shell/window.html');
const before = readFileSync(htmlPath);
let after = before;
if (css !== '') {
  const text = before.toString('utf8');
  const style = `<style id="gpu-diag-variant">\n${css}\n</style>`;
  const injected = text.includes('<head>') ? text.replace('<head>', `<head>\n${style}`) : `${style}\n${text}`;
  after = Buffer.from(injected, 'utf8');
  writeFileSync(htmlPath, after);
}
const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
writeFileSync(join(out, 'variant.json'), `${JSON.stringify({
  schema: 'skylight-gpu-diagnose-variant/1',
  label,
  source,
  sourceCommit: sourceMarker.commit,
  sourceTree: sourceMarker.tree,
  css,
  windowHtmlSha256Before: sha256(before),
  windowHtmlSha256After: sha256(after),
  createdAt: new Date().toISOString(),
}, null, 2)}\n`);
console.log(JSON.stringify({ out, label, css, windowHtmlSha256Before: sha256(before), windowHtmlSha256After: sha256(after) }));
