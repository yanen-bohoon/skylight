#!/usr/bin/env node
// 为架构整改 A/B 复测导出只读源码快照。
//
// 与 dd57482:scripts/runtime-main-baseline/prepare.mjs 的差异（仅夹具适配）：
// 1. 提交由 --commit 指定，不再写死 ce1a8b4；
// 2. 快照目录由 --out 指定（否则临时目录），并写版本标记 version-marker.json；
// 3. .baseline-source.json 记录 commit/tree/archive SHA256/archive commit id/逐文件 SHA256；
// 4. 关键生产文件额外与 `git cat-file blob <commit>:<path>` 逐字节对照；
// 5. 快照写成只读（Windows 只读属性），运行期由 fixture/shell 断言实际加载文件哈希。
//
// 用法（Windows Node）：
//   node scripts/runtime-main-retest/prepare.mjs --commit ce1a8b4 --label A
//   node scripts/runtime-main-retest/prepare.mjs --commit f1630e0 --label B --out C:\Temp\skylight-retest-B

import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, chmodSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const WORKSPACE = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback;
}

const COMMIT_INPUT = arg('commit');
const LABEL = arg('label');
if (COMMIT_INPUT === null || LABEL === null) {
  console.error('用法: node prepare.mjs --commit <sha> --label <A|B> [--out <dir>]');
  process.exit(2);
}
if (!/^[A-Za-z0-9._-]+$/.test(LABEL)) {
  console.error('label 只允许字母、数字、点、下划线、横线');
  process.exit(2);
}

// 与正式基线 prepare.mjs 相同的运行时文件集合（不含历史 deliverables）。
const ARCHIVE_PATHS = [
  'app', 'host', 'shell', 'mcp', 'client-src', 'locale', 'scripts', 'test',
  'package.json', 'package-lock.json', 'client.js', 'icon.svg', 'build',
  'docs/ARCHITECTURE.md', 'CONTEXT.md', 'README.md',
];
// 运行期会实际加载、且在 A/B 之间必须可区分的生产文件。
// 这些文件在两个提交中都存在；manifest 构建时会断言至少一项哈希不同。
const ATTRIBUTION_FILES = [
  'app/main.mjs',
  'app/services.mjs',
  'host/serial-session.js',
  'host/serial-service.js',
  'host/host-server.js',
  'host/protocol.js',
  'host/actions.js',
  'shell/main.mjs',
  'shell/bridge.mjs',
  'mcp/proxy.mjs',
  'client.js',
  'client-src/ui/panel.js',
  'client-src/lib/i18n.js',
  'package.json',
];

const sha256 = buffer => createHash('sha256').update(buffer).digest('hex');
const git = (...gitArgs) => execFileSync('git', gitArgs, {
  cwd: WORKSPACE, encoding: 'buffer', maxBuffer: 256 * 1024 * 1024,
});
const gitText = (...gitArgs) => execFileSync('git', gitArgs, {
  cwd: WORKSPACE, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
}).trim();

const commit = gitText('rev-parse', `${COMMIT_INPUT}^{commit}`);
const tree = gitText('rev-parse', `${COMMIT_INPUT}^{tree}`);
const subject = gitText('log', '-1', '--format=%s', commit);

const output = arg('out');
const NODE_MODULES = resolve(arg('node-modules', join(WORKSPACE, 'node_modules')));
if (!statSync(NODE_MODULES).isDirectory()) {
  console.error(`node_modules 不存在或不是目录: ${NODE_MODULES}（干净检出请用 --node-modules 指向已有只读依赖）`);
  process.exit(5);
}
const snapshot = output === null
  ? mkdtempSync(join(tmpdir(), `skylight-retest-${LABEL}-`))
  : resolve(output);
mkdirSync(snapshot, { recursive: true });
// 目标必须为空，防止把上一轮快照/旧文件混进来。
const existing = readdirSync(snapshot);
if (existing.length !== 0) {
  console.error(`快照目录非空，拒绝复用: ${snapshot} -> ${existing.slice(0, 5).join(', ')}`);
  process.exit(3);
}

const archive = git('archive', '--format=tar', commit, ...ARCHIVE_PATHS);
const archiveSha256 = sha256(archive);
let archiveCommitId = null;
try {
  const got = spawnSync('git', ['get-tar-commit-id'], { cwd: WORKSPACE, input: archive });
  if (got.status === 0) archiveCommitId = got.stdout.toString('utf8').trim();
} catch {}
execFileSync('tar.exe', ['-xf', '-', '-C', snapshot], { input: archive, maxBuffer: 16 * 1024 * 1024 });
// 运行时依赖只读复用，不安装、不运行 postinstall、不改产品文件。
execFileSync(process.execPath, ['-e', `
  const { symlinkSync } = require('node:fs');
  symlinkSync(${JSON.stringify(NODE_MODULES)}, ${JSON.stringify(join(snapshot, 'node_modules'))}, 'junction');
`], { stdio: 'pipe' });

const files = [];
function walk(directory, relative) {
  for (const name of readdirSync(directory)) {
    const next = relative === '' ? name : `${relative}/${name}`;
    const full = join(directory, name);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, next);
    else files.push({ path: next, bytes: stat.size, sha256: sha256(readFileSync(full)) });
  }
}
for (const name of ['app', 'host', 'shell', 'mcp', 'client-src', 'locale']) walk(join(snapshot, name), name);
for (const name of ['client.js', 'package.json', 'package-lock.json']) {
  const full = join(snapshot, name);
  files.push({ path: name, bytes: statSync(full).size, sha256: sha256(readFileSync(full)) });
}

const attributionFiles = ATTRIBUTION_FILES.map(path => {
  const extracted = readFileSync(join(snapshot, path));
  const fromGit = git('cat-file', 'blob', `${commit}:${path}`);
  const row = {
    path,
    bytes: extracted.length,
    sha256: sha256(extracted),
    gitBlobSha256: sha256(fromGit),
    matchesGitBlob: extracted.equals(fromGit),
  };
  if (!row.matchesGitBlob) {
    console.error(`快照文件与 git blob 不一致: ${path}`);
    process.exit(4);
  }
  return row;
});

const packageJson = JSON.parse(readFileSync(join(snapshot, 'package.json'), 'utf8'));
const createdAt = new Date().toISOString();
const marker = {
  schema: 'skylight-runtime-retest/1',
  label: LABEL,
  commit,
  commitInput: COMMIT_INPUT,
  subject,
  tree,
  archiveSha256,
  archiveCommitId,
  createdAt,
  workspace: WORKSPACE,
  nodeModulesSource: NODE_MODULES,
  nodeModulesLockSha256: sha256(readFileSync(join(WORKSPACE, 'package-lock.json'))),
  archivePaths: ARCHIVE_PATHS,
  attributionFiles,
  fileCount: files.length,
  files,
};
writeFileSync(join(snapshot, '.baseline-source.json'), `${JSON.stringify(marker, null, 2)}\n`);
writeFileSync(join(snapshot, 'version-marker.json'), `${JSON.stringify({
  schema: 'skylight-runtime-retest-version/1',
  label: LABEL,
  commit,
  tree,
  archiveSha256,
  packageVersion: packageJson.version,
  productName: packageJson.productName,
  main: packageJson.main,
  createdAt,
  attributionHashes: Object.fromEntries(attributionFiles.map(row => [row.path, row.sha256])),
}, null, 2)}\n`);

// 只读快照：文件 0444、目录 0555（Windows 上表现为只读属性）。
const allFiles = [];
for (const name of ['app', 'host', 'shell', 'mcp', 'client-src', 'locale']) {
  const collect = (directory, relative) => {
    for (const entry of readdirSync(directory)) {
      const next = `${relative}/${entry}`;
      const full = join(directory, entry);
      if (statSync(full).isDirectory()) collect(full, next);
      else allFiles.push(full);
    }
  };
  collect(join(snapshot, name), name);
}
for (const name of ['client.js', 'package.json', 'package-lock.json', '.baseline-source.json', 'version-marker.json']) {
  allFiles.push(join(snapshot, name));
}
for (const file of allFiles) {
  try { chmodSync(file, 0o444); } catch {}
}
const readOnlySample = statSync(join(snapshot, 'app/main.mjs')).mode;
const readOnly = (readOnlySample & 0o200) === 0;

console.log(JSON.stringify({
  label: LABEL,
  commit,
  tree,
  archiveSha256,
  archiveCommitId,
  snapshot,
  fileCount: files.length,
  attributionFiles,
  readOnly,
}));
