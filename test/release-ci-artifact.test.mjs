import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RUN_LIST_FIELDS,
  ReleasePackageError,
  artifactNameFor,
  fetchReleasePackage,
  normalizeSha,
  parseArgs,
  parseRunArtifactsOutput,
  selectSuccessfulRun,
} from '../scripts/ci/fetch-release-package.mjs';
import { MIN_EXE_BYTES, sha256Of, validateReleasePackage } from '../scripts/ci/validate-release-package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'fetch-release-package.mjs');
const PR_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'pr-ci.yml');
const PUSH_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'main-push-ci.yml');
const PACKAGE_NAME = '明窗 0.5.0 正式包';
const SHA = 'a'.repeat(40);
const PROD_DEPS = Object.freeze({
  koffi: '^3.4.0',
  serialport: '^13.0.0',
  ssh2: '^1.17.0',
  ws: '^8.23.1',
});
const LOCK_VERSIONS = Object.freeze({
  koffi: '3.4.0',
  serialport: '13.0.0',
  ssh2: '1.17.0',
  ws: '8.23.1',
});
const FIXTURE_NODE = 'FAKE-NODE-RUNTIME';
const FIXTURE_LICENSE = 'FAKE-NODE-LICENSE';
const FIXTURE_NODE_SHA = sha256Of(Buffer.from(FIXTURE_NODE));
const FIXTURE_LICENSE_SHA = sha256Of(Buffer.from(FIXTURE_LICENSE));

function write(root, relative, content) {
  const full = path.join(root, relative);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function tempDir(t, prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function extractStep(source, stepName) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.notEqual(start, -1, `缺少步骤 ${stepName}`);
  const stepIndent = /^(\s*)/.exec(lines[start])[1].length;
  const body = [lines[start]];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() !== '' && /^(\s*)/.exec(line)[1].length <= stepIndent) break;
    body.push(line);
  }
  return body.join('\n');
}

function flagValue(args, flag) {
  const index = args.indexOf(flag);
  assert.notEqual(index, -1, `缺少参数 ${flag}: ${args.join(' ')}`);
  return args[index + 1];
}

const INHERITED_GIT_ENV_VARS = Object.freeze([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_COMMON_DIR',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_ATTR_NOSYSTEM',
]);

function gitEnv(extraEnv = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      INHERITED_GIT_ENV_VARS.includes(key)
      || key.startsWith('GIT_CONFIG_KEY_')
      || key.startsWith('GIT_CONFIG_VALUE_')
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extraEnv };
}

function git(cwd, args, extraEnv = {}) {
  const result = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: gitEnv(extraEnv),
  });
  assert.equal(result.status, 0, `git ${args.join(' ')} 失败：${result.stderr}`);
  return result.stdout;
}

function createGitRepo(t, files = { 'mcp/proxy.mjs': '// target\n' }) {
  const base = tempDir(t, 'fetch-release-repo-');
  const repoRoot = path.join(base, 'repo');
  mkdirSync(repoRoot);
  git(repoRoot, ['init', '-q']);
  git(repoRoot, ['config', 'user.name', 'Test']);
  git(repoRoot, ['config', 'user.email', 'test@example.com']);
  git(repoRoot, ['config', 'commit.gpgsign', 'false']);
  git(repoRoot, ['config', 'core.autocrlf', 'false']);
  git(repoRoot, ['config', 'core.eol', 'lf']);
  for (const [relative, content] of Object.entries(files)) write(repoRoot, relative, content);
  git(repoRoot, ['add', '-A']);
  git(repoRoot, ['commit', '-q', '-m', 'target']);
  const sha = git(repoRoot, ['rev-parse', 'HEAD']).trim();
  return { base, repoRoot, sha };
}

function fakePe() {
  const buffer = Buffer.alloc(MIN_EXE_BYTES);
  buffer.write('MZ', 0, 'ascii');
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.write('PE\0\0', 0x80, 'ascii');
  buffer.writeUInt16LE(0x8664, 0x80 + 4);
  buffer.writeUInt16LE(0x20b, 0x80 + 24);
  buffer.writeUInt16LE(2, 0x80 + 24 + 68);
  return buffer;
}

function listFiles(root, base = root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    const relative = path.relative(base, full).split(path.sep).join('/');
    if (entry.isDirectory()) listFiles(full, base, out);
    else out.push(relative);
  }
  return out.sort();
}

function repoFixtureFiles(proxyContent = '// proxy\n') {
  return {
    'package.json': JSON.stringify({ name: '@local/skylight', version: '0.5.0', dependencies: PROD_DEPS }),
    'package-lock.json': JSON.stringify({
      name: '@local/skylight',
      version: '0.5.0',
      lockfileVersion: 3,
      requires: true,
      packages: {
        '': { name: '@local/skylight', version: '0.5.0', dependencies: PROD_DEPS },
        ...Object.fromEntries(Object.entries(LOCK_VERSIONS).map(([name, version]) => [`node_modules/${name}`, { version }])),
      },
    }),
    'app/main.mjs': '// app\n',
    'host/actions.js': 'export const value = 1;\n',
    'mcp/proxy.mjs': proxyContent,
    'scripts/serial-cli.mjs': '// cli\n',
    'build/icon.ico': Buffer.from('ICO-FAKE'),
    'icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
    'deliverables/rune-prototype/scripts/b7-package/install.ps1': '# install.ps1\n',
    'deliverables/rune-prototype/scripts/b7-package/uninstall.ps1': '# uninstall.ps1\n',
    'deliverables/rune-prototype/scripts/b7-package/rollback.ps1': '# rollback.ps1\n',
  };
}

function writeArtifact(downloadRoot, {
  sha = SHA,
  buildSourceHead = sha,
  buildSourceDirty = false,
  manifestSourceDirty = false,
  versionSourceDirty = 'False',
} = {}) {
  mkdirSync(downloadRoot, { recursive: true });
  const packageRoot = path.join(downloadRoot, PACKAGE_NAME);
  write(packageRoot, 'payload/明窗.exe', fakePe());
  write(packageRoot, 'payload/runtime/node.exe', FIXTURE_NODE);
  write(packageRoot, 'payload/runtime/LICENSE', FIXTURE_LICENSE);
  write(packageRoot, 'payload/app/main.mjs', '// app\n');
  write(packageRoot, 'payload/host/actions.js', 'export const value = 1;\n');
  write(packageRoot, 'payload/mcp/proxy.mjs', '// proxy\n');
  write(packageRoot, 'payload/scripts/serial-cli.mjs', '// cli\n');
  write(packageRoot, 'payload/icon/icon.ico', Buffer.from('ICO-FAKE'));
  write(packageRoot, 'payload/icon/icon.svg', '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  for (const installer of ['install.ps1', 'uninstall.ps1', 'rollback.ps1']) {
    write(packageRoot, installer, `# ${installer}\n`);
  }
  write(packageRoot, 'payload/package.json', JSON.stringify({
    name: '@local/skylight', version: '0.5.0', private: true, productName: 'Skylight',
    type: 'module', main: 'app/main.mjs', dependencies: PROD_DEPS,
  }));
  write(packageRoot, 'payload/VERSION', [
    'product=Skylight',
    'version=0.5.0',
    `sourceHead=${sha}`,
    `sourceDirty=${versionSourceDirty}`,
    'nodeVersion=v24.15.0',
    `nodeExeSha256=${FIXTURE_NODE_SHA}`,
    `nodeLicenseSha256=${FIXTURE_LICENSE_SHA}`,
  ].join('\n') + '\n');
  for (let index = 0; index < 8; index += 1) {
    write(packageRoot, `payload/node_modules/pkg${index}/index.js`, `export default ${index};\n`);
  }
  for (const [name, version] of Object.entries(LOCK_VERSIONS)) {
    write(packageRoot, `payload/node_modules/${name}/package.json`, JSON.stringify({ name, version }));
  }
  write(packageRoot, 'payload/node_modules/@koromix/koffi-win32-x64/win32_x64/koffi.node', 'native-koffi');
  write(packageRoot, 'payload/node_modules/@serialport/bindings-cpp/prebuilds/win32-x64/@serialport+bindings-cpp.node', 'native-serialport');
  write(packageRoot, 'payload/node_modules/cpu-features/build/Release/cpufeatures.node', 'native-cpu');
  write(packageRoot, 'payload/node_modules/ssh2/lib/protocol/crypto/build/Release/sshcrypto.node', 'native-ssh');

  const files = listFiles(packageRoot).filter((file) => file !== 'package-manifest.json');
  const entries = files.map((relative) => {
    const bytes = readFileSync(path.join(packageRoot, relative));
    return { path: relative, bytes: bytes.length, sha256: sha256Of(bytes) };
  });
  const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  const exe = entries.find((entry) => entry.path === 'payload/明窗.exe');
  const manifest = {
    product: 'Skylight',
    version: '0.5.0',
    packageName: PACKAGE_NAME,
    builtAt: '2026-12-28T00:00:00.000Z',
    sourceHead: sha,
    sourceDirty: manifestSourceDirty,
    nodeVersion: 'v24.15.0',
    nodeExeSha256: FIXTURE_NODE_SHA,
    nodeLicenseSha256: FIXTURE_LICENSE_SHA,
    exeName: '明窗.exe',
    exeSha256: exe?.sha256 ?? null,
    files: entries,
    fileCount: entries.length,
    totalBytes,
  };
  write(packageRoot, 'package-manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
  write(downloadRoot, 'b7-build.json', JSON.stringify({
    ok: true,
    packageRoot: `C:\\Users\\runneradmin\\AppData\\Local\\Temp\\rune-release\\${PACKAGE_NAME}`,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    exeSha256: manifest.exeSha256,
    sourceHead: buildSourceHead,
    sourceDirty: buildSourceDirty,
  }, null, 2));
  return { packageRoot, manifest };
}

function runEntry(sha, overrides = {}) {
  return {
    databaseId: 52228414005,
    headSha: sha,
    headBranch: 'main',
    attempt: 1,
    status: 'completed',
    conclusion: 'success',
    workflowName: 'Main Push CI',
    createdAt: '2026-12-28T05:00:00Z',
    url: 'https://github.com/yanen-bohoon/skylight/actions/runs/52228414005',
    ...overrides,
  };
}

const DEFAULT_RUN_ID = 52228414005;
// 固定且相对夹具有效的时间：晚于 created_at（2026-12-30T08:25:05Z）且早于默认 expires_at。
const FIXTURE_NOW = '2026-12-30T12:00:00Z';
const FIXTURE_ARTIFACT_EXPIRES_AT = '2027-01-06T08:24:59Z';

function fixedNow() {
  return FIXTURE_NOW;
}

function artifactEntry(name, sha = SHA, overrides = {}) {
  const {
    runId = DEFAULT_RUN_ID,
    expired = false,
    expiresAt = FIXTURE_ARTIFACT_EXPIRES_AT,
    ...rest
  } = overrides;
  return {
    id: 18223762658,
    name,
    size_in_bytes: 68349289,
    expired,
    created_at: '2026-12-30T08:25:05Z',
    expires_at: expiresAt,
    workflow_run: {
      id: Number(runId),
      head_sha: sha,
      head_branch: 'main',
    },
    ...rest,
  };
}

function artifactListOutput(artifacts) {
  return JSON.stringify([{ total_count: artifacts.length, artifacts }]);
}

function fakeGh({ sha = SHA, runs = null, artifact = {}, artifacts = null, observed = [] }) {
  const runList = runs ?? [runEntry(sha)];
  const responseArtifacts = artifacts ?? [
    artifactEntry(`skylight-windows-release-${DEFAULT_RUN_ID}-1`, sha),
  ];
  return (args) => {
    observed.push(args);
    if (args[0] === 'run' && args[1] === 'list') {
      return JSON.stringify(runList);
    }
    if (args[0] === 'api') {
      const endpoint = args.find((arg) => typeof arg === 'string' && arg.startsWith('repos/')) ?? '';
      assert.match(endpoint, /\/actions\/runs\/\d+\/artifacts\?per_page=\d+$/, '应枚举该 run 的 artifacts');
      return artifactListOutput(responseArtifacts);
    }
    if (args[0] === 'run' && args[1] === 'download') {
      const dirIndex = args.indexOf('--dir');
      assert.notEqual(dirIndex, -1, 'gh run download 缺少 --dir');
      writeArtifact(args[dirIndex + 1], { sha, ...artifact });
      return '';
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
}

test('CI rune-windows-release 上传保留点文件，构建步骤要求干净来源且不跳过编译', () => {
  for (const file of [PR_WORKFLOW, PUSH_WORKFLOW]) {
    const source = readFileSync(file, 'utf8');
    const upload = extractStep(source, 'Upload restricted release artifact');
    assert.match(upload, /include-hidden-files:\s*true\b/, `${path.basename(file)} 上传必须保留点文件`);
    assert.match(upload, /path:\s*\$\{\{ runner\.temp \}\}\/rune-release\b/);
    assert.match(upload, /if-no-files-found:\s*error\b/);
    const build = extractStep(source, 'Build Rune Windows release package');
    assert.match(build, /b7-build-release\.ps1/);
    assert.match(build, /-RequireCleanSource\b/, `${path.basename(file)} 构建必须要求干净来源`);
    assert.doesNotMatch(build, /-SkipBuild\b/, `${path.basename(file)} 不得用旧 target 跳编`);
  }
  const ps1 = readFileSync(path.join(ROOT, 'deliverables', 'rune-prototype', 'scripts', 'b7-build-release.ps1'), 'utf8');
  assert.match(ps1, /\[switch\]\$RequireCleanSource\b/);
  assert.match(ps1, /if \(\$RequireCleanSource -and \$SkipBuild\)/);
  assert.match(ps1, /if \(\$headExit -ne 0\)/);
  assert.match(ps1, /if \(\$statusExit -ne 0\)/);
  assert.match(ps1, /status --porcelain --untracked-files=all/);
  assert.match(ps1, /sourceDirty=\$\(\$status\.Count -gt 0\)/, 'sourceDirty 必须继续来自真实 git status');
});

test('临时 git 仓库测试清除继承的 GIT_DIR/GIT_WORK_TREE 等变量，不污染主仓库', (t) => {
  const sentinel = tempDir(t, 'fetch-release-git-env-');
  const saved = {};
  const injected = {
    GIT_DIR: path.join(sentinel, 'gitdir'),
    GIT_WORK_TREE: path.join(sentinel, 'worktree'),
    GIT_INDEX_FILE: path.join(sentinel, 'index'),
    GIT_OBJECT_DIRECTORY: path.join(sentinel, 'objects'),
    GIT_COMMON_DIR: path.join(sentinel, 'common'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(sentinel, 'alternates'),
  };
  for (const [key, value] of Object.entries(injected)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const source = createGitRepo(t);
    assert.equal(git(source.repoRoot, ['rev-parse', '--is-inside-work-tree']).trim(), 'true');
    assert.equal(existsSync(path.join(sentinel, 'gitdir')), false, '不得在主仓库或继承 GIT_DIR 下初始化临时仓库');
    assert.equal(existsSync(path.join(sentinel, 'worktree')), false);
  } finally {
    for (const key of Object.keys(injected)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('继承的 GIT_DIR 指向另一仓库时仍从目标仓库完整导出并清理源码树（旧红新绿）', (t) => {
  const source = createGitRepo(t, repoFixtureFiles('// target proxy\n'));
  const sentinel = createGitRepo(t, repoFixtureFiles('// sentinel proxy\n'));
  assert.notEqual(sentinel.sha, source.sha, '哨兵仓库与目标仓库提交必须不同');
  const outDir = path.join(tempDir(t, 'fetch-release-gitdir-'), 'download');
  const injected = {
    GIT_DIR: path.join(sentinel.repoRoot, '.git'),
    GIT_WORK_TREE: sentinel.repoRoot,
    GIT_INDEX_FILE: path.join(sentinel.repoRoot, '.git', 'index'),
    GIT_OBJECT_DIRECTORY: path.join(sentinel.repoRoot, '.git', 'objects'),
    GIT_COMMON_DIR: path.join(sentinel.repoRoot, '.git'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(sentinel.repoRoot, '.git', 'objects'),
  };
  const saved = {};
  let exportedTree = null;

  try {
    for (const [key, value] of Object.entries(injected)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    const result = fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({ sha: source.sha, observed: [] }),
      runValidator: (args) => {
        assert.equal(flagValue(args, '--expected-head'), source.sha);
        exportedTree = path.resolve(flagValue(args, '--repo'));
        assert.notEqual(exportedTree, path.resolve(source.repoRoot));
        assert.equal(existsSync(exportedTree), true, '校验前必须已导出目标源码树');
        assert.equal(readFileSync(path.join(exportedTree, 'mcp/proxy.mjs'), 'utf8'), '// target proxy\n');
        assert.equal(git(exportedTree, ['rev-parse', 'HEAD']).trim(), source.sha);
        const sourceWorktreesDuring = git(source.repoRoot, ['worktree', 'list', '--porcelain'])
          .split(/\r?\n/).filter((line) => line.startsWith('worktree '));
        assert.equal(sourceWorktreesDuring.length, 2, '目标仓库应登记一个临时导出 worktree');
        const sentinelWorktreesDuring = git(sentinel.repoRoot, ['worktree', 'list', '--porcelain'])
          .split(/\r?\n/).filter((line) => line.startsWith('worktree '));
        assert.equal(sentinelWorktreesDuring.length, 1, '哨兵仓库不得被创建临时 worktree');
        return { status: 0, stdout: 'release package ok', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.headSha, source.sha);
    assert.equal(result.validatedSourceHead, source.sha);
    assert.equal(process.env.GIT_DIR, injected.GIT_DIR, '调用方父环境不得被修改');
  } finally {
    for (const key of Object.keys(injected)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }

  assert.ok(exportedTree, '校验器必须收到导出的目标源码树');
  assert.equal(existsSync(exportedTree), false, '临时导出的目标源码树必须在校验后清理');
  const sourceWorktrees = git(source.repoRoot, ['worktree', 'list', '--porcelain']);
  assert.equal(
    sourceWorktrees.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length,
    1,
    `清理后只应保留目标仓库主 worktree：\n${sourceWorktrees}`,
  );
  assert.doesNotMatch(sourceWorktrees, /prunable/, '清理后不得残留 prunable 登记');
  const sentinelWorktrees = git(sentinel.repoRoot, ['worktree', 'list', '--porcelain']);
  assert.equal(
    sentinelWorktrees.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length,
    1,
    `哨兵仓库不得被误操作：\n${sentinelWorktrees}`,
  );
  assert.equal(git(sentinel.repoRoot, ['rev-parse', 'HEAD']).trim(), sentinel.sha);
  assert.equal(git(source.repoRoot, ['rev-parse', 'HEAD']).trim(), source.sha);
});

test('打包生成的 .rune 快照被仓库 .gitignore 忽略（干净 checkout 不再出现未跟踪生成物）', (t) => {
  const temp = tempDir(t, 'rune-gitignore-');
  const init = spawnSync('git', ['init', '-q', temp], { encoding: 'utf8', windowsHide: true, env: gitEnv() });
  assert.equal(init.status, 0, init.stderr);
  copyFileSync(path.join(ROOT, '.gitignore'), path.join(temp, '.gitignore'));
  const ignored = spawnSync(
    'git',
    ['-C', temp, 'check-ignore', '-v', 'deliverables/rune-prototype/.rune/crates/rune/Cargo.toml'],
    { encoding: 'utf8', windowsHide: true, env: gitEnv() },
  );
  assert.equal(ignored.status, 0, `生成 .rune 必须被 .gitignore 忽略：${ignored.stderr}`);
  assert.match(ignored.stdout, /\.gitignore:/);
  const source = spawnSync(
    'git',
    ['-C', temp, 'check-ignore', '-q', 'deliverables/rune-prototype/app/src/main.rs'],
    { encoding: 'utf8', windowsHide: true, env: gitEnv() },
  );
  assert.equal(source.status, 1, '真实源码不得被误忽略');
});

test('gh run 选择核 headSha/attempt/成功状态，产物名包含 runId 与 attempt', () => {
  const runs = [
    { databaseId: 100, headSha: 'b'.repeat(40), headBranch: 'main', attempt: 1, status: 'completed', conclusion: 'success', createdAt: '2026-12-28T01:00:00Z' },
    { databaseId: 101, headSha: SHA, headBranch: 'main', attempt: 1, status: 'completed', conclusion: 'failure', createdAt: '2026-12-28T02:00:00Z' },
    { databaseId: 102, headSha: SHA, headBranch: 'main', attempt: 1, status: 'completed', conclusion: 'success', createdAt: '2026-12-28T03:00:00Z' },
    { databaseId: 103, headSha: SHA, headBranch: 'main', attempt: 2, status: 'completed', conclusion: 'success', createdAt: '2026-12-28T04:00:00Z' },
  ];
  const selected = selectSuccessfulRun(runs, SHA);
  assert.equal(selected.runId, '103');
  assert.equal(selected.attempt, 2);
  assert.equal(artifactNameFor(selected), 'skylight-windows-release-103-2');
  assert.ok(RUN_LIST_FIELDS.split(',').includes('headSha'));
  assert.ok(RUN_LIST_FIELDS.split(',').includes('attempt'));
  assert.throws(() => selectSuccessfulRun([], SHA), /未找到成功且匹配提交/);
  assert.throws(
    () => selectSuccessfulRun([{ databaseId: 104, headSha: SHA, headBranch: 'main', status: 'completed', conclusion: 'success' }], SHA),
    /attempt/,
  );
  assert.throws(() => normalizeSha('abc123'), /40 位/);
  assert.equal(normalizeSha(SHA.toUpperCase()), SHA);
  const parsed = parseArgs(['--commit', SHA, '--out', 'out-dir', '--force', '--json']);
  assert.equal(parsed.commit, SHA);
  assert.equal(parsed.outDir, 'out-dir');
  assert.equal(parsed.force, true);
  assert.equal(parsed.json, true);
  assert.throws(() => parseArgs(['--bogus']), /未知参数/);
  assert.throws(() => parseArgs(['--commit']), /缺少参数值/);
});

test('下载→核 headSha/attempt→拒绝脏包→按下载目录解析包根→针对目标源码树校验通过', (t) => {
  const source = createGitRepo(t, { 'mcp/proxy.mjs': '// target\n' });
  const sourceSha = source.sha;
  const outDir = path.join(tempDir(t, 'fetch-release-ok-'), 'download');
  const observed = [];
  const validationCalls = [];
  const result = fetchReleasePackage({
    repoRoot: source.repoRoot,
    commit: sourceSha,
    outDir,
    now: fixedNow,
    runGh: fakeGh({ sha: sourceSha, observed }),
    runValidator: (args) => {
      validationCalls.push(args);
      return { status: 0, stdout: 'release package ok: files=1062 bytes=184875340 exe=1234 B', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.headSha, sourceSha);
  assert.equal(result.runId, '52228414005');
  assert.equal(result.attempt, 1);
  assert.equal(result.runAttempt, 1);
  assert.equal(result.artifactName, 'skylight-windows-release-52228414005-1');
  assert.equal(result.packageRoot, path.join(path.resolve(outDir), PACKAGE_NAME));
  assert.equal(result.sourceDirty, false);
  assert.equal(result.validatedSourceHead, sourceSha);
  assert.match(result.validation.output, /release package ok/);

  const listArgs = observed[0];
  assert.equal(listArgs[0], 'run');
  assert.equal(listArgs[1], 'list');
  assert.equal(flagValue(listArgs, '--branch'), 'main');
  assert.equal(flagValue(listArgs, '--commit'), sourceSha);
  assert.equal(flagValue(listArgs, '--workflow'), 'main-push-ci.yml');
  assert.equal(flagValue(listArgs, '--status'), 'success');

  const artifactsArgs = observed[1];
  assert.equal(artifactsArgs[0], 'api');
  assert.ok(artifactsArgs.includes('--paginate'));
  assert.ok(artifactsArgs.includes('--slurp'));
  const artifactEndpoint = artifactsArgs.find((arg) => arg.startsWith('repos/'));
  assert.match(artifactEndpoint, /\/actions\/runs\/52228414005\/artifacts\?per_page=\d+$/);

  const downloadArgs = observed[2];
  assert.deepEqual(downloadArgs, [
    'run', 'download', '52228414005',
    '--name', 'skylight-windows-release-52228414005-1',
    '--dir', path.resolve(outDir),
  ]);

  assert.equal(validationCalls.length, 1);
  const validationArgs = validationCalls[0];
  assert.equal(validationArgs[0], path.join(path.resolve(outDir), PACKAGE_NAME));
  assert.equal(flagValue(validationArgs, '--from-build-json'), path.join(path.resolve(outDir), 'b7-build.json'));
  assert.equal(flagValue(validationArgs, '--expected-head'), sourceSha);
  const checkedRepo = path.resolve(flagValue(validationArgs, '--repo'));
  assert.notEqual(checkedRepo, path.resolve(source.repoRoot));
  assert.equal(existsSync(checkedRepo), false, '临时导出的目标源码树必须在校验后清理');
});

test('当前树与目标 SHA 不一致时仍按目标提交源码树校验通过（旧红新绿）', (t) => {
  const source = createGitRepo(t, repoFixtureFiles('// proxy\n'));
  const targetSha = source.sha;
  write(source.repoRoot, 'mcp/proxy.mjs', '// proxy changed on later main commit\n');
  git(source.repoRoot, ['add', '-A']);
  git(source.repoRoot, ['commit', '-q', '-m', 'later main change']);
  assert.notEqual(git(source.repoRoot, ['rev-parse', 'HEAD']).trim(), targetSha);

  const outDir = path.join(tempDir(t, 'fetch-release-mismatch-'), 'download');
  let validatedRepo = null;
  let validatedProxy = null;
  const result = fetchReleasePackage({
    repoRoot: source.repoRoot,
    commit: targetSha,
    outDir,
    now: fixedNow,
    runGh: fakeGh({ sha: targetSha, observed: [] }),
    runValidator: (args) => {
      validatedRepo = path.resolve(flagValue(args, '--repo'));
      validatedProxy = readFileSync(path.join(validatedRepo, 'mcp/proxy.mjs'), 'utf8');
      const buildResult = JSON.parse(readFileSync(flagValue(args, '--from-build-json'), 'utf8'));
      const validation = validateReleasePackage(args[0], {
        repoRoot: validatedRepo,
        expectedHead: flagValue(args, '--expected-head'),
        expectedNodeSha256: FIXTURE_NODE_SHA,
        expectedLicenseSha256: FIXTURE_LICENSE_SHA,
        buildResult,
      });
      return {
        status: validation.ok ? 0 : 1,
        stdout: validation.ok ? 'release package ok: files=1062' : '',
        stderr: validation.violations.join('\n'),
      };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.validatedSourceHead, targetSha);
  assert.equal(validatedProxy, '// proxy\n');
  assert.notEqual(validatedRepo, path.resolve(source.repoRoot));
  assert.equal(existsSync(validatedRepo), false);

  const buildResult = JSON.parse(readFileSync(path.join(outDir, 'b7-build.json'), 'utf8'));
  const usingCurrentTree = validateReleasePackage(path.join(outDir, PACKAGE_NAME), {
    repoRoot: source.repoRoot,
    expectedHead: targetSha,
    expectedNodeSha256: FIXTURE_NODE_SHA,
    expectedLicenseSha256: FIXTURE_LICENSE_SHA,
    buildResult,
  });
  assert.equal(usingCurrentTree.ok, false, '用当前树校验旧 SHA 包必须失败（正是本次修复的回归）');
  assert.ok(usingCurrentTree.violations.some((line) => line.includes('payload/mcp/proxy.mjs')));
});

test('三处 sourceDirty 任一为真都拒绝下载包，不进入校验', (t) => {
  const cases = [
    { label: 'b7-build.json', artifact: { buildSourceDirty: true }, pattern: /b7-build\.json sourceDirty=true/ },
    { label: 'package-manifest.json', artifact: { manifestSourceDirty: true }, pattern: /package-manifest\.json sourceDirty=true/ },
    { label: 'payload/VERSION', artifact: { versionSourceDirty: 'True' }, pattern: /payload\/VERSION sourceDirty=True/ },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-dirty-'), 'download');
    const observed = [];
    let validatorCalled = false;
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: fakeGh({ sha: source.sha, artifact: entry.artifact, observed }),
        runValidator: () => {
          validatorCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      (error) => {
        assert.equal(error.code, 'SOURCE_DIRTY');
        assert.match(error.message, entry.pattern);
        return true;
      },
      `${entry.label} 脏标记必须被拒绝`,
    );
    assert.equal(validatorCalled, false, `${entry.label} 脏包不得进入校验`);
  }
});

test('构建结果 sourceHead 不匹配或校验失败都失败，非空输出目录默认拒绝覆盖', (t) => {
  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-fail-'), 'download');
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({ sha: source.sha, artifact: { buildSourceHead: 'c'.repeat(40) }, observed: [] }),
      runValidator: () => ({ status: 0, stdout: '', stderr: '' }),
    }),
    (error) => {
      assert.equal(error.code, 'SOURCE_HEAD_MISMATCH');
      assert.match(error.message, /sourceHead/);
      return true;
    },
  );

  const validationSource = createGitRepo(t);
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: validationSource.repoRoot,
      commit: validationSource.sha,
      outDir: path.join(tempDir(t, 'fetch-release-badvalidate-'), 'download'),
      now: fixedNow,
      runGh: fakeGh({ sha: validationSource.sha, observed: [] }),
      runValidator: () => ({ status: 1, stdout: '', stderr: '- payload/明窗.exe: 缺失' }),
    }),
    (error) => {
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.match(error.message, /校验失败/);
      assert.match(error.message, /payload\/明窗\.exe/);
      return true;
    },
  );

  const nonEmptySource = createGitRepo(t);
  const nonEmptyOut = path.join(tempDir(t, 'fetch-release-nonempty-'), 'download');
  mkdirSync(nonEmptyOut, { recursive: true });
  writeFileSync(path.join(nonEmptyOut, 'stale.txt'), 'stale');
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: nonEmptySource.repoRoot,
      commit: nonEmptySource.sha,
      outDir: nonEmptyOut,
      now: fixedNow,
      runGh: fakeGh({ sha: nonEmptySource.sha, observed: [] }),
      runValidator: () => ({ status: 0, stdout: '', stderr: '' }),
    }),
    (error) => {
      assert.equal(error.code, 'OUT_DIR_NOT_EMPTY');
      assert.match(error.message, /输出目录非空/);
      return true;
    },
  );
});

function ghCommandFailure(detail, { exitStatus = 1, stdout = '' } = {}) {
  return new ReleasePackageError('GH_COMMAND_FAILED', `gh run download 失败 (exit ${exitStatus})：${detail || stdout}`, {
    args: ['run', 'download', '52228414005', '--name', 'skylight-windows-release-52228414005-1', '--dir', '/tmp/out'],
    exitStatus,
    stderr: detail,
    stdout,
  });
}

test('attempt 2 仅残留 attempt 1 有效产物时选择 attempt 1，保留产物命名并完成全部校验', (t) => {
  const source = createGitRepo(t, repoFixtureFiles('// proxy\n'));
  const outDir = path.join(tempDir(t, 'fetch-release-attempt1-'), 'download');
  const observed = [];
  let validatorCalled = false;
  const result = fetchReleasePackage({
    repoRoot: source.repoRoot,
    commit: source.sha,
    outDir,
    now: fixedNow,
    runGh: fakeGh({
      sha: source.sha,
      runs: [runEntry(source.sha, { attempt: 2 })],
      artifacts: [artifactEntry('skylight-windows-release-52228414005-1', source.sha)],
      observed,
    }),
    runValidator: () => {
      validatorCalled = true;
      return { status: 0, stdout: 'release package ok', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.runId, '52228414005');
  assert.equal(result.attempt, 1);
  assert.equal(result.runAttempt, 2);
  assert.equal(result.artifactName, 'skylight-windows-release-52228414005-1');
  assert.equal(result.validatedSourceHead, source.sha);
  assert.equal(validatorCalled, true);
  const downloadArgs = observed.find((args) => args[0] === 'run' && args[1] === 'download');
  assert.ok(downloadArgs, '必须执行 gh run download');
  assert.equal(flagValue(downloadArgs, '--name'), 'skylight-windows-release-52228414005-1');
});

test('同一 run 的 attempt 1 与 attempt 2 都有产物时按最高可用 attempt 确定，过期 attempt 不参与', (t) => {
  for (const entry of [
    {
      label: '两个 attempt 均有效时选 attempt 2',
      artifacts: (sha) => [
        artifactEntry('skylight-windows-release-52228414005-1', sha),
        artifactEntry('skylight-windows-release-52228414005-2', sha),
      ],
      expectedAttempt: 2,
      expectedName: 'skylight-windows-release-52228414005-2',
    },
    {
      label: 'attempt 2 已过期时回退到有效 attempt 1',
      artifacts: (sha) => [
        artifactEntry('skylight-windows-release-52228414005-1', sha),
        artifactEntry('skylight-windows-release-52228414005-2', sha, { expired: true }),
      ],
      expectedAttempt: 1,
      expectedName: 'skylight-windows-release-52228414005-1',
    },
  ]) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-both-attempts-'), 'download');
    const observed = [];
    const result = fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({
        sha: source.sha,
        runs: [runEntry(source.sha, { attempt: 2 })],
        artifacts: entry.artifacts(source.sha),
        observed,
      }),
      runValidator: () => ({ status: 0, stdout: 'release package ok', stderr: '' }),
    });
    assert.equal(result.ok, true, entry.label);
    assert.equal(result.attempt, entry.expectedAttempt, entry.label);
    assert.equal(result.artifactName, entry.expectedName, entry.label);
    assert.equal(result.runAttempt, 2, entry.label);
    const downloadArgs = observed.find((args) => args[0] === 'run' && args[1] === 'download');
    assert.equal(flagValue(downloadArgs, '--name'), entry.expectedName, entry.label);
  }
});

test('产物全部过期时拒绝下载并输出 run ID、尝试产物名、实际候选与重跑提示', (t) => {
  const cases = [
    {
      label: 'expired=true',
      entry: (sha) => artifactEntry('skylight-windows-release-52228414005-1', sha, { expired: true }),
    },
    {
      label: 'expires_at 已过期',
      entry: (sha) => artifactEntry('skylight-windows-release-52228414005-1', sha, {
        expired: false,
        expiresAt: '2026-12-30T08:00:00Z',
      }),
    },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-expired-'), 'download');
    const observed = [];
    let validatorCalled = false;
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: fakeGh({
          sha: source.sha,
          artifacts: [entry.entry(source.sha)],
          observed,
        }),
        runValidator: () => {
          validatorCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      (error) => {
        assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING', entry.label);
        assert.equal(error.details.reason, 'RELEASE_ARTIFACT_EXPIRED', entry.label);
        assert.equal(error.details.runId, '52228414005', entry.label);
        assert.equal(error.details.artifactName, 'skylight-windows-release-52228414005-1', entry.label);
        assert.equal(error.details.candidates[0].name, 'skylight-windows-release-52228414005-1', entry.label);
        assert.equal(error.details.candidates[0].expired, true, entry.label);
        assert.ok(error.details.candidates[0].reasons.includes('已过期'), entry.label);
        assert.ok(error.message.includes('52228414005'), entry.label);
        assert.ok(error.message.includes('skylight-windows-release-52228414005-1'), entry.label);
        assert.match(error.message, /已过期/, entry.label);
        assert.match(error.message, /rune-windows-release/, entry.label);
        assert.match(error.message, /重跑/, entry.label);
        return true;
      },
      entry.label,
    );
    assert.equal(observed.some((args) => args[0] === 'run' && args[1] === 'download'), false, entry.label);
    assert.equal(validatorCalled, false, entry.label);
  }
});

test('上游产物缺少合法 expires_at 时 fail-closed，不下载也不进入校验', (t) => {
  const cases = [
    { label: 'expires_at=null', expiresAt: null },
    { label: 'expires_at 非法', expiresAt: 'not-a-date' },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-no-expiry-'), 'download');
    const observed = [];
    let validatorCalled = false;
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: fakeGh({
          sha: source.sha,
          artifacts: [artifactEntry('skylight-windows-release-52228414005-1', source.sha, { expiresAt: entry.expiresAt })],
          observed,
        }),
        runValidator: () => {
          validatorCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      (error) => {
        assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING', entry.label);
        assert.equal(error.details.reason, 'NO_USABLE_RELEASE_ARTIFACT', entry.label);
        assert.equal(error.details.candidates.length, 1, entry.label);
        assert.equal(error.details.candidates[0].eligible, false, entry.label);
        assert.equal(error.details.candidates[0].expiresAt, null, entry.label);
        assert.ok(error.details.candidates[0].reasons.some((reason) => reason.includes('缺少合法 expires_at')), entry.label);
        return true;
      },
      entry.label,
    );
    assert.equal(observed.some((args) => args[0] === 'run' && args[1] === 'download'), false, entry.label);
    assert.equal(validatorCalled, false, entry.label);
  }
});

test('本 run 候选过期且混有其他 run 候选时 reason 仍归类 RELEASE_ARTIFACT_EXPIRED', (t) => {
  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-expired-mixed-'), 'download');
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({
        sha: source.sha,
        artifacts: [
          artifactEntry('skylight-windows-release-52228414005-1', source.sha, { expired: true }),
          artifactEntry('skylight-windows-release-52228414005-1', source.sha, { runId: 99999999999 }),
        ],
      }),
      runValidator: () => {
        throw new Error('validator must not run when artifact is expired');
      },
    }),
    (error) => {
      assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING');
      assert.equal(error.details.reason, 'RELEASE_ARTIFACT_EXPIRED');
      assert.equal(error.details.candidates.length, 2);
      return true;
    },
  );
});

test('默认夹具产物在 expires_at 边界前有效，到达与超过 expires_at 均判过期', (t) => {
  const cases = [
    { label: '到期前 1 秒', now: '2027-01-06T08:24:58Z', expired: false },
    { label: '到达到期时刻', now: '2027-01-06T08:24:59Z', expired: true },
    { label: '到期后 1 秒', now: '2027-01-06T08:25:00Z', expired: true },
    { label: '远期时间 2030', now: '2030-01-01T00:00:00Z', expired: true },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-expiry-boundary-'), 'download');
    let validatorCalled = false;
    const run = () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: () => entry.now,
      runGh: fakeGh({ sha: source.sha, observed: [] }),
      runValidator: () => {
        validatorCalled = true;
        return { status: 0, stdout: 'release package ok', stderr: '' };
      },
    });
    if (entry.expired) {
      assert.throws(run, (error) => {
        assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING', entry.label);
        assert.equal(error.details.reason, 'RELEASE_ARTIFACT_EXPIRED', entry.label);
        return true;
      }, entry.label);
      assert.equal(validatorCalled, false, entry.label);
    } else {
      const result = run();
      assert.equal(result.ok, true, entry.label);
      assert.equal(validatorCalled, true, entry.label);
    }
  }
});

test('run 没有任何发布产物时在下载前失败并列出空候选', (t) => {
  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-none-'), 'download');
  const observed = [];
  let validatorCalled = false;
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({ sha: source.sha, artifacts: [], observed }),
      runValidator: () => {
        validatorCalled = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    }),
    (error) => {
      assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING');
      assert.equal(error.details.reason, 'NO_RELEASE_ARTIFACT');
      assert.deepEqual(error.details.candidates, []);
      assert.deepEqual(error.details.candidateArtifactNames, []);
      assert.match(error.message, /52228414005/);
      assert.match(error.message, /skylight-windows-release-52228414005-1/);
      assert.match(error.message, /实际候选：（无）/);
      assert.match(error.message, /重跑/);
      return true;
    },
  );
  assert.equal(observed.some((args) => args[0] === 'run' && args[1] === 'download'), false);
  assert.equal(validatorCalled, false);
});

test('拒绝其他 run、其他 SHA 或不匹配 runId 命名的产物', (t) => {
  const cases = [
    {
      label: '其他 run 的产物',
      artifact: (sha) => artifactEntry('skylight-windows-release-52228414005-1', sha, { runId: 99999999999 }),
      reason: /其他 run 99999999999/,
    },
    {
      label: '其他 SHA 的产物',
      artifact: () => artifactEntry('skylight-windows-release-52228414005-1', 'b'.repeat(40)),
      reason: /headSha 不匹配 b{40}/,
    },
    {
      label: '其他 run 命名的产物',
      artifact: (sha) => artifactEntry('skylight-windows-release-99999999999-1', sha),
      reason: /产物名不匹配 run 52228414005/,
    },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-other-'), 'download');
    const observed = [];
    let validatorCalled = false;
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: fakeGh({
          sha: source.sha,
          runs: [runEntry(source.sha, { attempt: 2 })],
          artifacts: [entry.artifact(source.sha)],
          observed,
        }),
        runValidator: () => {
          validatorCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      (error) => {
        assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING', entry.label);
        assert.equal(error.details.candidates[0].eligible, false, entry.label);
        assert.match(error.details.candidates[0].reasons.join('；'), entry.reason, entry.label);
        assert.match(error.message, /52228414005/, entry.label);
        assert.match(error.message, /重跑/, entry.label);
        return true;
      },
      entry.label,
    );
    assert.equal(observed.some((args) => args[0] === 'run' && args[1] === 'download'), false, entry.label);
    assert.equal(validatorCalled, false, entry.label);
  }
});

test('分页 --slurp 页对象数组展开后可选到后续页产物，混排畸形数组拒绝', (t) => {
  const pages = [
    {
      total_count: 2,
      artifacts: [
        artifactEntry('skylight-windows-release-52228414005-1', SHA, { expired: true }),
      ],
    },
    {
      total_count: 2,
      artifacts: [
        artifactEntry('skylight-windows-release-52228414005-1', SHA),
      ],
    },
  ];
  assert.equal(parseRunArtifactsOutput(JSON.stringify(pages)).length, 2);
  assert.throws(
    () => parseRunArtifactsOutput(JSON.stringify([{ artifacts: [] }, { name: 'x' }])),
    (error) => error.code === 'INVALID_GH_OUTPUT',
  );

  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-pages-'), 'download');
  const observed = [];
  let validatorCalled = false;
  const result = fetchReleasePackage({
    repoRoot: source.repoRoot,
    commit: source.sha,
    outDir,
    now: fixedNow,
    runGh: (args) => {
      observed.push(args);
      if (args[0] === 'run' && args[1] === 'list') {
        return JSON.stringify([runEntry(source.sha, { attempt: 2 })]);
      }
      if (args[0] === 'api') {
        return JSON.stringify([
          {
            total_count: 2,
            artifacts: [artifactEntry('skylight-windows-release-52228414005-1', source.sha, { expired: true })],
          },
          {
            total_count: 2,
            artifacts: [artifactEntry('skylight-windows-release-52228414005-1', source.sha)],
          },
        ]);
      }
      if (args[0] === 'run' && args[1] === 'download') {
        writeArtifact(flagValue(args, '--dir'), { sha: source.sha });
        return '';
      }
      throw new Error(`unexpected gh args: ${args.join(' ')}`);
    },
    runValidator: () => {
      validatorCalled = true;
      return { status: 0, stdout: 'release package ok', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempt, 1);
  assert.equal(result.artifactName, 'skylight-windows-release-52228414005-1');
  assert.equal(validatorCalled, true);
  const downloadArgs = observed.find((args) => args[0] === 'run' && args[1] === 'download');
  assert.equal(flagValue(downloadArgs, '--name'), 'skylight-windows-release-52228414005-1');
});

test('产物列表失败归类 GH_ARTIFACT_LIST_FAILED 并保留 run 与原始诊断', (t) => {
  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-list-fail-'), 'download');
  const observed = [];
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: (args) => {
        observed.push(args);
        if (args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([runEntry(source.sha, { attempt: 2 })]);
        }
        if (args[0] === 'api') {
          throw new ReleasePackageError('GH_COMMAND_FAILED', 'gh api 失败 (exit 1)：HTTP 500', {
            args,
            exitStatus: 1,
            stderr: 'HTTP 500: Internal Server Error',
            stdout: '',
          });
        }
        throw new Error(`unexpected gh args: ${args.join(' ')}`);
      },
      runValidator: () => {
        throw new Error('validator must not run when artifact listing fails');
      },
    }),
    (error) => {
      assert.equal(error.code, 'GH_ARTIFACT_LIST_FAILED');
      assert.match(error.message, /52228414005/);
      assert.match(error.message, /HTTP 500: Internal Server Error/);
      assert.equal(error.details.runId, '52228414005');
      assert.equal(error.details.attempt, 2);
      assert.equal(error.details.exitStatus, 1);
      assert.equal(error.details.stderr, 'HTTP 500: Internal Server Error');
      assert.ok(Array.isArray(error.details.artifactListArgs));
      return true;
    },
  );
  assert.equal(observed.some((args) => args[0] === 'run' && args[1] === 'download'), false);
});

test('同一 attempt 多个候选拒绝歧义，超过 run.attempt 的产物被拒绝', (t) => {
  const source = createGitRepo(t);
  const duplicateOut = path.join(tempDir(t, 'fetch-release-duplicate-'), 'download');
  const duplicateObserved = [];
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir: duplicateOut,
      now: fixedNow,
      runGh: fakeGh({
        sha: source.sha,
        runs: [runEntry(source.sha, { attempt: 2 })],
        artifacts: [
          artifactEntry('skylight-windows-release-52228414005-2', source.sha, { id: 1 }),
          artifactEntry('skylight-windows-release-52228414005-2', source.sha, { id: 2 }),
        ],
        observed: duplicateObserved,
      }),
      runValidator: () => {
        throw new Error('validator must not run on ambiguous artifact');
      },
    }),
    (error) => {
      assert.equal(error.code, 'AMBIGUOUS_RELEASE_ARTIFACT');
      assert.equal(error.details.attempt, 2);
      assert.equal(error.details.candidates.length, 2);
      return true;
    },
  );
  assert.equal(duplicateObserved.some((args) => args[0] === 'run' && args[1] === 'download'), false);

  const futureOut = path.join(tempDir(t, 'fetch-release-future-attempt-'), 'download');
  const futureObserved = [];
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir: futureOut,
      now: fixedNow,
      runGh: fakeGh({
        sha: source.sha,
        runs: [runEntry(source.sha, { attempt: 2 })],
        artifacts: [artifactEntry('skylight-windows-release-52228414005-3', source.sha)],
        observed: futureObserved,
      }),
      runValidator: () => {
        throw new Error('validator must not run on future attempt');
      },
    }),
    (error) => {
      assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING');
      assert.match(error.details.candidates[0].reasons.join('；'), /attempt 3 超过当前 run\.attempt 2/);
      assert.equal(error.details.candidates[0].eligible, false);
      return true;
    },
  );
  assert.equal(futureObserved.some((args) => args[0] === 'run' && args[1] === 'download'), false);
});

test('选中同 run 较早 attempt 后仍执行摘要与包内容校验，非法包内容被拒绝', (t) => {
  const source = createGitRepo(t, repoFixtureFiles('// proxy\n'));
  const outDir = path.join(tempDir(t, 'fetch-release-invalid-content-'), 'download');
  let downloadCount = 0;
  const runGh = (args) => {
    if (args[0] === 'run' && args[1] === 'list') {
      return JSON.stringify([runEntry(source.sha, { attempt: 2 })]);
    }
    if (args[0] === 'api') {
      return artifactListOutput([artifactEntry('skylight-windows-release-52228414005-1', source.sha)]);
    }
    if (args[0] === 'run' && args[1] === 'download') {
      downloadCount += 1;
      const target = flagValue(args, '--dir');
      writeArtifact(target, { sha: source.sha });
      writeFileSync(path.join(target, PACKAGE_NAME, 'payload/app/main.mjs'), '// tampered after build\n');
      return '';
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh,
      runValidator: (args) => {
        const buildResult = JSON.parse(readFileSync(flagValue(args, '--from-build-json'), 'utf8'));
        const validation = validateReleasePackage(args[0], {
          repoRoot: flagValue(args, '--repo'),
          expectedHead: flagValue(args, '--expected-head'),
          expectedNodeSha256: FIXTURE_NODE_SHA,
          expectedLicenseSha256: FIXTURE_LICENSE_SHA,
          buildResult,
        });
        return {
          status: validation.ok ? 0 : 1,
          stdout: validation.ok ? 'release package ok' : '',
          stderr: validation.violations.join('\n'),
        };
      },
    }),
    (error) => {
      assert.equal(error.code, 'VALIDATION_FAILED');
      assert.match(error.message, /payload\/app\/main\.mjs/);
      assert.match(error.message, /sha256 与 manifest 不一致|内容与仓库不一致/);
      return true;
    },
  );
  assert.equal(downloadCount, 1);
});

test('当前 attempt 缺发布产物时明确要求重跑 rune-windows-release job', (t) => {
  const source = createGitRepo(t);
  const outDir = path.join(tempDir(t, 'fetch-release-missing-artifact-'), 'download');
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: (args) => {
        if (args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([runEntry(source.sha, { attempt: 2 })]);
        }
        if (args[0] === 'api') {
          return artifactListOutput([]);
        }
        throw new Error(`unexpected gh args: ${args.join(' ')}`);
      },
      runValidator: () => {
        throw new Error('validator must not run when artifact is missing');
      },
    }),
    (error) => {
      assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING');
      assert.match(error.message, /rune-windows-release/);
      assert.match(error.message, /重跑/);
      assert.match(error.message, /52228414005/);
      assert.match(error.message, /skylight-windows-release-52228414005-2/);
      assert.equal(error.details.attempt, 2);
      assert.equal(error.details.artifactName, 'skylight-windows-release-52228414005-2');
      return true;
    },
  );
});

test('默认 gh 执行器同型 GH_COMMAND_FAILED 异常：明确缺件仍归类 RELEASE_JOB_ARTIFACT_MISSING 并保留退出码与原始诊断（旧红新绿）', (t) => {
  const artifactsMissing = [
    'no artifact matches any of the names or patterns provided',
    'no valid artifacts found to download',
    'no valid artifacts found',
    'artifact skylight-windows-release-52228414005-2 not found',
    'could not find artifact skylight-windows-release-52228414005-2',
  ];
  for (const detail of artifactsMissing) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-missing-artifact-'), 'download');
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: (args) => {
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([runEntry(source.sha, { attempt: 2 })]);
          }
          if (args[0] === 'api') {
            return artifactListOutput([
              artifactEntry('skylight-windows-release-52228414005-2', source.sha),
            ]);
          }
          throw ghCommandFailure(detail);
        },
        runValidator: () => {
          throw new Error('validator must not run when artifact is missing');
        },
      }),
      (error) => {
        assert.equal(error.code, 'RELEASE_JOB_ARTIFACT_MISSING', detail);
        assert.match(error.message, /rune-windows-release/);
        assert.match(error.message, /重跑/);
        assert.match(error.message, /52228414005/);
        assert.match(error.message, /skylight-windows-release-52228414005-2/);
        assert.match(error.message, /实际候选/);
        assert.ok(error.message.includes(detail), '错误消息必须保留真实 gh 诊断');
        assert.equal(error.details.attempt, 2);
        assert.equal(error.details.artifactName, 'skylight-windows-release-52228414005-2');
        assert.equal(error.details.candidates[0].name, 'skylight-windows-release-52228414005-2');
        assert.equal(error.details.exitStatus, 1);
        assert.equal(error.details.stderr, detail);
        return true;
      },
      detail,
    );
  }
});

test('默认 gh 执行器同型 GH_COMMAND_FAILED 异常：权限/鉴权/run 不存在归一为 GH_RUN_DOWNLOAD_FAILED（旧红新绿）', (t) => {
  const cases = [
    { label: '私有仓库/权限不足 404', detail: 'gh: Not Found (HTTP 404)' },
    { label: 'API 403 权限不足', detail: 'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/yanen-bohoon/skylight/actions/runs/52228414005/artifacts)' },
    { label: 'run 不存在 404', detail: 'HTTP 404: Not Found (https://api.github.com/repos/yanen-bohoon/skylight/actions/runs/52228414005/artifacts)' },
    { label: 'run 不存在描述', detail: 'run 52228414005 not found' },
    { label: '缺少鉴权', detail: 'gh: To get started with GitHub CLI, please run: gh auth login' },
  ];
  for (const entry of cases) {
    const source = createGitRepo(t);
    const outDir = path.join(tempDir(t, 'fetch-release-gh-error-'), 'download');
    assert.throws(
      () => fetchReleasePackage({
        repoRoot: source.repoRoot,
        commit: source.sha,
        outDir,
        now: fixedNow,
        runGh: (args) => {
          if (args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([runEntry(source.sha)]);
          }
          if (args[0] === 'api') {
            return artifactListOutput([
              artifactEntry('skylight-windows-release-52228414005-1', source.sha),
            ]);
          }
          throw ghCommandFailure(entry.detail);
        },
        runValidator: () => {
          throw new Error('validator must not run on gh download error');
        },
      }),
      (error) => {
        assert.equal(error.code, 'GH_RUN_DOWNLOAD_FAILED', `${entry.label}：${entry.detail}`);
        assert.equal(error.details.exitStatus, 1, entry.label);
        assert.equal(error.details.stderr, entry.detail, entry.label);
        assert.match(error.message, /gh run download 失败 \(exit 1\)/, entry.label);
        assert.ok(error.message.includes(entry.detail), `${entry.label} 应保留原始诊断`);
        assert.doesNotMatch(error.message, /RELEASE_JOB_ARTIFACT_MISSING|缺少发布产物|重跑/, `${entry.label} 不应给出重跑发布 job 指引`);
        return true;
      },
      entry.label,
    );
  }
});

test('git worktree add 因 post-checkout 钩子失败时清理 worktree 登记，不残留 prunable（旧红新绿）', (t) => {
  const source = createGitRepo(t);
  const hookPath = path.join(source.repoRoot, '.git', 'hooks', 'post-checkout');
  mkdirSync(path.dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, '#!/bin/sh\nexit 1\n');
  chmodSync(hookPath, 0o755);

  const outDir = path.join(tempDir(t, 'fetch-release-hook-'), 'download');
  let validatorCalled = false;
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: source.repoRoot,
      commit: source.sha,
      outDir,
      now: fixedNow,
      runGh: fakeGh({ sha: source.sha, observed: [] }),
      runValidator: () => {
        validatorCalled = true;
        return { status: 0, stdout: '', stderr: '' };
      },
    }),
    (error) => {
      assert.equal(error.code, 'SOURCE_TREE_UNAVAILABLE');
      assert.equal(error.details.exitStatus, 1, '应由 post-checkout 钩子导致 worktree add 退出 1');
      return true;
    },
  );
  assert.equal(validatorCalled, false);
  const worktrees = git(source.repoRoot, ['worktree', 'list', '--porcelain']);
  const entries = worktrees.split(/\r?\n/).filter((line) => line.startsWith('worktree '));
  assert.equal(entries.length, 1, `失败后只应保留主 worktree：\n${worktrees}`);
  assert.doesNotMatch(worktrees, /prunable/, `失败后不得残留 prunable 登记：\n${worktrees}`);
});

test('CLI：--json 失败输出结构化错误 JSON，非 --json 保持纯文本错误', () => {
  const jsonInvalidSha = spawnSync(process.execPath, [SCRIPT, '--json', '--commit', 'not-a-sha'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(jsonInvalidSha.status, 1);
  assert.equal(jsonInvalidSha.stderr, '');
  const invalidShaPayload = JSON.parse(jsonInvalidSha.stdout);
  assert.equal(invalidShaPayload.ok, false);
  assert.equal(invalidShaPayload.error.code, 'INVALID_SHA');
  assert.match(invalidShaPayload.error.message, /40 位/);

  const jsonBadArg = spawnSync(process.execPath, [SCRIPT, '--json', '--bogus'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(jsonBadArg.status, 2);
  assert.equal(jsonBadArg.stderr, '');
  const badArgPayload = JSON.parse(jsonBadArg.stdout);
  assert.equal(badArgPayload.ok, false);
  assert.equal(badArgPayload.error.code, 'INVALID_ARGUMENT');
  assert.match(badArgPayload.error.message, /未知参数/);

  const plain = spawnSync(process.execPath, [SCRIPT, '--commit', 'not-a-sha'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /fetch-release-package:.*40 位/);
});
