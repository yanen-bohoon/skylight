#!/usr/bin/env node
// 当前版本核对：确认交付时 main 的产品代码与复测快照 B 一致，并记录 A/B 差异文件。
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
};
const repo = resolve(option('repo', '.'));
const current = option('current', 'HEAD');
const base = option('base', 'f1630e0252bc4f6054f33adf46f40b464a3259e3');
const before = option('before', 'ce1a8b47ddeb6390a5899f0d9d76cbbeee4afc40');
const out = resolve(option('out', 'version-check.json'));
const PRODUCT_PATHS = ['app', 'host', 'mcp', 'shell', 'client-src', 'package.json', 'package-lock.json'];
const git = (...gitArgs) => execFileSync('git', gitArgs, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
const result = {
  schema: 'skylight-gpu-diagnose-version-check/1',
  generatedAt: new Date().toISOString(),
  repo: '<main-repo>',
  current: { input: current, commit: git('rev-parse', `${current}^{commit}`), subject: git('log', '-1', '--format=%s', current) },
  base: { input: base, commit: git('rev-parse', `${base}^{commit}`) },
  before: { input: before, commit: git('rev-parse', `${before}^{commit}`) },
  productPaths: PRODUCT_PATHS,
  productDiffStat: git('diff', '--stat', `${base}..${current}`, '--', ...PRODUCT_PATHS),
  productDiffNameOnly: git('diff', '--name-only', `${base}..${current}`, '--', ...PRODUCT_PATHS).split('\n').filter(Boolean),
  frontendDiffStat: git('diff', '--stat', `${before}..${base}`, '--', 'client-src'),
  frontendDiffNameOnly: git('diff', '--name-only', `${before}..${base}`, '--', 'client-src').split('\n').filter(Boolean),
  attributionHashes: Object.fromEntries(['client.js', 'shell/main.mjs', 'client-src/ui/panel.js', 'client-src/ui/device-status.js'].map(path => {
    const bytes = execFileSync('git', ['cat-file', 'blob', `${base}:${path}`], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
    return [path, createHash('sha256').update(bytes).digest('hex')];
  })),
};
result.productTreeEqual = result.productDiffNameOnly.length === 0;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({ productTreeEqual: result.productTreeEqual, current: result.current.commit, base: result.base.commit, differingProductFiles: result.productDiffNameOnly.length }));
