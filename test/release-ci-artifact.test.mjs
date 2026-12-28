import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RUN_LIST_FIELDS,
  artifactNameFor,
  fetchReleasePackage,
  normalizeSha,
  parseArgs,
  selectSuccessfulRun,
} from '../scripts/ci/fetch-release-package.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'fetch-release-package.mjs');
const PR_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'pr-ci.yml');
const PUSH_WORKFLOW = path.join(ROOT, '.github', 'workflows', 'main-push-ci.yml');
const PACKAGE_NAME = '明窗 0.5.0 正式包';
const SHA = 'a'.repeat(40);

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

function writeArtifact(downloadRoot, {
  sha = SHA,
  buildSourceHead = sha,
  buildSourceDirty = false,
  manifestSourceDirty = false,
  versionSourceDirty = 'False',
} = {}) {
  mkdirSync(downloadRoot, { recursive: true });
  const packageRoot = path.join(downloadRoot, PACKAGE_NAME);
  write(downloadRoot, 'b7-build.json', JSON.stringify({
    ok: true,
    packageRoot: `C:\\Users\\runneradmin\\AppData\\Local\\Temp\\rune-release\\${PACKAGE_NAME}`,
    fileCount: 1062,
    totalBytes: 184875340,
    exeSha256: 'b'.repeat(64),
    sourceHead: buildSourceHead,
    sourceDirty: buildSourceDirty,
  }, null, 2));
  write(packageRoot, 'package-manifest.json', JSON.stringify({
    product: 'Skylight',
    version: '0.5.0',
    packageName: PACKAGE_NAME,
    sourceHead: sha,
    sourceDirty: manifestSourceDirty,
    fileCount: 1062,
    totalBytes: 184875340,
  }, null, 2));
  write(packageRoot, 'payload/VERSION', [
    'product=Skylight',
    'version=0.5.0',
    `sourceHead=${sha}`,
    `sourceDirty=${versionSourceDirty}`,
    'nodeVersion=v24.15.0',
  ].join('\n') + '\n');
  return packageRoot;
}

function fakeGh({ sha = SHA, runId = '52228414005', attempt = 1, runs = null, artifact = {}, observed }) {
  return (args) => {
    observed.push(args);
    if (args[0] === 'run' && args[1] === 'list') {
      const list = runs ?? [{
        databaseId: Number(runId),
        headSha: sha,
        headBranch: 'main',
        attempt,
        status: 'completed',
        conclusion: 'success',
        workflowName: 'Main Push CI',
        createdAt: '2026-12-28T05:00:00Z',
        url: `https://example.invalid/${runId}`,
      }];
      return JSON.stringify(list);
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
  assert.match(ps1, /if \(\$RequireCleanSource -and \$status\.Count -gt 0\)/);
  assert.match(ps1, /sourceDirty=\$\(\$status\.Count -gt 0\)/, 'sourceDirty 必须继续来自真实 git status');
});

test('打包生成的 .rune 快照被仓库 .gitignore 忽略（干净 checkout 不再出现未跟踪生成物）', (t) => {
  const temp = tempDir(t, 'rune-gitignore-');
  const init = spawnSync('git', ['init', '-q', temp], { encoding: 'utf8', windowsHide: true });
  assert.equal(init.status, 0, init.stderr);
  copyFileSync(path.join(ROOT, '.gitignore'), path.join(temp, '.gitignore'));
  const ignored = spawnSync(
    'git',
    ['-C', temp, 'check-ignore', '-v', 'deliverables/rune-prototype/.rune/crates/rune/Cargo.toml'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(ignored.status, 0, `生成 .rune 必须被 .gitignore 忽略：${ignored.stderr}`);
  assert.match(ignored.stdout, /\.gitignore:/);
  const source = spawnSync(
    'git',
    ['-C', temp, 'check-ignore', '-q', 'deliverables/rune-prototype/app/src/main.rs'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(source.status, 1, '真实源码不得被误忽略');
});

test('gh run 选择核 headSha/attempt/成功状态，产物名包含 runId 与 attempt', () => {
  const runs = [
    { databaseId: 100, headSha: 'b'.repeat(40), headBranch: 'main', attempt: 1, status: 'success', conclusion: 'success', createdAt: '2026-12-28T01:00:00Z' },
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
  const parsed = parseArgs(['--commit', SHA, '--out', 'out-dir', '--force']);
  assert.equal(parsed.commit, SHA);
  assert.equal(parsed.outDir, 'out-dir');
  assert.equal(parsed.force, true);
  assert.throws(() => parseArgs(['--bogus']), /未知参数/);
});

test('下载→核 headSha/attempt→拒绝脏包→按下载目录解析包根→校验通过', (t) => {
  const base = tempDir(t, 'fetch-release-ok-');
  const repoRoot = path.join(base, 'repo');
  mkdirSync(repoRoot);
  const outDir = path.join(base, 'download');
  const observed = [];
  const validationCalls = [];
  const result = fetchReleasePackage({
    repoRoot,
    commit: SHA,
    outDir,
    runGh: fakeGh({ sha: SHA, observed }),
    runValidator: (args) => {
      validationCalls.push(args);
      return { status: 0, stdout: 'release package ok: files=1062 bytes=184875340 exe=1234 B', stderr: '' };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.headSha, SHA);
  assert.equal(result.runId, '52228414005');
  assert.equal(result.attempt, 1);
  assert.equal(result.artifactName, `skylight-windows-release-52228414005-1`);
  assert.equal(result.packageRoot, path.join(path.resolve(outDir), PACKAGE_NAME));
  assert.equal(result.sourceDirty, false);
  assert.equal(result.fileCount, 1062);
  assert.match(result.validation.output, /release package ok/);

  const listArgs = observed[0];
  const flagValue = (args, flag) => args[args.indexOf(flag) + 1];
  assert.equal(listArgs[0], 'run');
  assert.equal(listArgs[1], 'list');
  assert.equal(flagValue(listArgs, '--branch'), 'main');
  assert.equal(flagValue(listArgs, '--commit'), SHA);
  assert.equal(flagValue(listArgs, '--workflow'), 'main-push-ci.yml');
  assert.equal(flagValue(listArgs, '--status'), 'success');

  const downloadArgs = observed[1];
  assert.deepEqual(downloadArgs, [
    'run', 'download', '52228414005',
    '--name', 'skylight-windows-release-52228414005-1',
    '--dir', path.resolve(outDir),
  ]);

  assert.equal(validationCalls.length, 1);
  const validationArgs = validationCalls[0];
  assert.equal(validationArgs[0], path.join(path.resolve(outDir), PACKAGE_NAME));
  assert.equal(flagValue(validationArgs, '--from-build-json'), path.join(path.resolve(outDir), 'b7-build.json'));
  assert.equal(flagValue(validationArgs, '--repo'), path.resolve(repoRoot));
  assert.equal(flagValue(validationArgs, '--expected-head'), SHA);
});

test('三处 sourceDirty 任一为真都拒绝下载包，不进入校验', (t) => {
  const cases = [
    { label: 'b7-build.json', artifact: { buildSourceDirty: true }, pattern: /b7-build\.json sourceDirty=true/ },
    { label: 'package-manifest.json', artifact: { manifestSourceDirty: true }, pattern: /package-manifest\.json sourceDirty=true/ },
    { label: 'payload/VERSION', artifact: { versionSourceDirty: 'True' }, pattern: /payload\/VERSION sourceDirty=True/ },
  ];
  for (const entry of cases) {
    const base = tempDir(t, 'fetch-release-dirty-');
    const repoRoot = path.join(base, 'repo');
    mkdirSync(repoRoot);
    const observed = [];
    let validatorCalled = false;
    assert.throws(
      () => fetchReleasePackage({
        repoRoot,
        commit: SHA,
        outDir: path.join(base, 'download'),
        runGh: fakeGh({ sha: SHA, artifact: entry.artifact, observed }),
        runValidator: () => {
          validatorCalled = true;
          return { status: 0, stdout: '', stderr: '' };
        },
      }),
      entry.pattern,
      `${entry.label} 脏标记必须被拒绝`,
    );
    assert.equal(validatorCalled, false, `${entry.label} 脏包不得进入校验`);
  }
});

test('构建结果 sourceHead 不匹配或校验失败都非零失败，非空输出目录默认拒绝覆盖', (t) => {
  const base = tempDir(t, 'fetch-release-fail-');
  const repoRoot = path.join(base, 'repo');
  mkdirSync(repoRoot);
  const outDir = path.join(base, 'download');
  const observed = [];
  assert.throws(
    () => fetchReleasePackage({
      repoRoot,
      commit: SHA,
      outDir,
      runGh: fakeGh({ sha: SHA, artifact: { buildSourceHead: 'c'.repeat(40) }, observed }),
      runValidator: () => ({ status: 0, stdout: '', stderr: '' }),
    }),
    /sourceHead/,
  );

  const validationBase = tempDir(t, 'fetch-release-badvalidate-');
  const validationRepo = path.join(validationBase, 'repo');
  mkdirSync(validationRepo);
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: validationRepo,
      commit: SHA,
      outDir: path.join(validationBase, 'download'),
      runGh: fakeGh({ sha: SHA, observed: [] }),
      runValidator: () => ({ status: 1, stdout: '', stderr: '- payload/明窗.exe: 缺失' }),
    }),
    /校验失败.*payload\/明窗\.exe/s,
  );

  const nonEmptyBase = tempDir(t, 'fetch-release-nonempty-');
  const nonEmptyRepo = path.join(nonEmptyBase, 'repo');
  mkdirSync(nonEmptyRepo);
  const nonEmptyOut = path.join(nonEmptyBase, 'download');
  mkdirSync(nonEmptyOut);
  writeFileSync(path.join(nonEmptyOut, 'stale.txt'), 'stale');
  assert.throws(
    () => fetchReleasePackage({
      repoRoot: nonEmptyRepo,
      commit: SHA,
      outDir: nonEmptyOut,
      runGh: fakeGh({ sha: SHA, observed: [] }),
      runValidator: () => ({ status: 0, stdout: '', stderr: '' }),
    }),
    /输出目录非空/,
  );

  const cli = spawnSync(process.execPath, [SCRIPT, '--commit', 'not-a-sha'], { encoding: 'utf8', windowsHide: true });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /40 位/);
});
