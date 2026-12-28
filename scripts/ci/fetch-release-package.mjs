#!/usr/bin/env node
/**
 * 从 main-push-ci 成功 run 下载 Windows 正式包产物，校验后作为正式包路径。
 *
 * 流程：
 * 1. `gh run list --branch main --commit <sha> --workflow main-push-ci.yml --status success`
 *    核对 headSha 与 attempt；
 * 2. `gh run download <runId> --name skylight-windows-release-<runId>-<attempt> --dir <out>`；
 * 3. 拒绝 sourceDirty=true 的产物（b7-build.json / package-manifest.json / payload/VERSION）；
 * 4. `node scripts/ci/validate-release-package.mjs <packageRoot> --from-build-json <out>/b7-build.json
 *    --repo <repoRoot> --expected-head <sha>` 校验下载包并输出正式包路径。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const WORKFLOW_FILE = 'main-push-ci.yml';
export const MAIN_BRANCH = 'main';
export const ARTIFACT_PREFIX = 'skylight-windows-release-';
export const RUN_LIST_FIELDS = 'databaseId,headSha,headBranch,attempt,status,conclusion,workflowName,createdAt,url';
export const MANIFEST_NAME = 'package-manifest.json';
export const BUILD_JSON_NAME = 'b7-build.json';

const SHA_RE = /^[0-9a-f]{40}$/;

export function normalizeSha(value) {
  const sha = String(value ?? '').trim().toLowerCase();
  if (!SHA_RE.test(sha)) throw new Error(`提交 SHA 必须是完整 40 位十六进制：${value ?? ''}`);
  return sha;
}

export function parseArgs(argv) {
  const options = {
    repoRoot: ROOT,
    commit: null,
    outDir: null,
    ghCommand: 'gh',
    force: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--commit' || arg === '--sha') options.commit = argv[++index] ?? null;
    else if (arg === '--out') options.outDir = argv[++index] ?? null;
    else if (arg === '--repo') options.repoRoot = path.resolve(argv[++index] ?? '.');
    else if (arg === '--gh') options.ghCommand = argv[++index] ?? null;
    else if (arg === '--force') options.force = true;
    else if (arg === '--json') continue;
    else throw new Error(`未知参数 ${arg}`);
  }
  if (options.ghCommand === null || String(options.ghCommand).trim() === '') {
    throw new Error('--gh 不能为空');
  }
  return options;
}

export function buildRunListArgs(sha) {
  return [
    'run', 'list',
    '--branch', MAIN_BRANCH,
    '--commit', sha,
    '--workflow', WORKFLOW_FILE,
    '--status', 'success',
    '--limit', '20',
    '--json', RUN_LIST_FIELDS,
  ];
}

export function artifactNameFor(run) {
  const runId = String(run?.runId ?? run?.databaseId ?? '').trim();
  const attempt = Number(run?.attempt);
  if (!/^\d+$/.test(runId)) throw new Error(`run databaseId 非法：${runId || '(空)'}`);
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error(`run ${runId} 的 attempt 非法：${run?.attempt}`);
  return `${ARTIFACT_PREFIX}${runId}-${attempt}`;
}

export function selectSuccessfulRun(runs, expectedSha, { branch = MAIN_BRANCH } = {}) {
  const sha = normalizeSha(expectedSha);
  if (!Array.isArray(runs)) throw new Error('gh run list 输出不是数组');
  const candidates = [];
  for (const run of runs) {
    if (run === null || typeof run !== 'object') continue;
    if (String(run.headSha ?? '').toLowerCase() !== sha) continue;
    if (String(run.headBranch ?? '') !== branch) continue;
    if (!['success', 'completed'].includes(String(run.status ?? ''))) continue;
    if (run.conclusion !== 'success') continue;
    const runId = String(run.databaseId ?? '').trim();
    if (!/^\d+$/.test(runId)) throw new Error(`匹配提交 ${sha} 的 run databaseId 非法：${run.databaseId}`);
    const attempt = Number(run.attempt);
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new Error(`匹配提交 ${sha} 的 run ${runId} 缺少有效 attempt：${run.attempt}`);
    }
    candidates.push({ ...run, runId, attempt });
  }
  if (candidates.length === 0) {
    throw new Error(`未找到成功且匹配提交 ${sha} 的 ${WORKFLOW_FILE} @ ${branch} run`);
  }
  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.createdAt ?? '') || 0;
    const rightTime = Date.parse(right.createdAt ?? '') || 0;
    if (leftTime !== rightTime) return leftTime - rightTime;
    const leftId = BigInt(left.runId);
    const rightId = BigInt(right.runId);
    if (leftId !== rightId) return leftId < rightId ? -1 : 1;
    return left.attempt - right.attempt;
  });
  return candidates[candidates.length - 1];
}

function readJson(file, label) {
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`缺少 ${label}：${file}`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`${label} 解析失败：${error.message}`);
  }
}

function findBuildJson(downloadRoot) {
  const direct = path.join(downloadRoot, BUILD_JSON_NAME);
  if (existsSync(direct) && statSync(direct).isFile()) return direct;
  const nested = [];
  for (const entry of readdirSync(downloadRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(downloadRoot, entry.name, BUILD_JSON_NAME);
    if (existsSync(candidate) && statSync(candidate).isFile()) nested.push(candidate);
  }
  if (nested.length === 1) return nested[0];
  if (nested.length > 1) throw new Error(`下载产物存在多个 ${BUILD_JSON_NAME}：${nested.join(', ')}`);
  throw new Error(`下载产物缺少 ${BUILD_JSON_NAME}：${downloadRoot}`);
}

export function resolvePackageRoot(downloadRoot, buildResult) {
  const candidates = [];
  const add = (relative) => {
    if (typeof relative !== 'string' || relative.trim() === '') return;
    const full = path.resolve(downloadRoot, relative);
    if (existsSync(full) && statSync(full).isDirectory() && existsSync(path.join(full, MANIFEST_NAME))) {
      if (!candidates.includes(full)) candidates.push(full);
    }
  };
  if (typeof buildResult?.packageRoot === 'string') {
    const flattened = buildResult.packageRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    add(path.posix.basename(flattened));
  }
  for (const entry of readdirSync(downloadRoot, { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(path.join(downloadRoot, entry.name, MANIFEST_NAME))) {
      add(entry.name);
    }
  }
  if (candidates.length === 0) {
    throw new Error(`下载产物中找不到含 ${MANIFEST_NAME} 的正式包目录：${downloadRoot}`);
  }
  if (candidates.length > 1) {
    throw new Error(`下载产物中存在多个正式包目录，无法确定：${candidates.join(', ')}`);
  }
  return candidates[0];
}

function checkVersionSourceDirty(packageRoot) {
  const versionPath = path.join(packageRoot, 'payload', 'VERSION');
  if (!existsSync(versionPath) || !statSync(versionPath).isFile()) {
    throw new Error(`下载产物缺少 payload/VERSION：${versionPath}`);
  }
  const fields = new Map();
  for (const rawLine of readFileSync(versionPath, 'utf8').split(/\r?\n/)) {
    if (rawLine.trim() === '') continue;
    const separator = rawLine.indexOf('=');
    if (separator <= 0) continue;
    const key = rawLine.slice(0, separator).trim();
    if (fields.has(key)) throw new Error(`payload/VERSION 字段重复：${key}`);
    fields.set(key, rawLine.slice(separator + 1));
  }
  if (!fields.has('sourceDirty')) throw new Error('payload/VERSION 缺少 sourceDirty');
  const value = fields.get('sourceDirty').trim();
  if (value.toLowerCase() !== 'false') {
    throw new Error(`拒绝使用 payload/VERSION sourceDirty=${value} 的产物`);
  }
}

function assertSafeOutDir(outDir, repoRoot) {
  const resolved = path.resolve(outDir);
  const repoResolved = path.resolve(repoRoot);
  const root = path.parse(resolved).root;
  if (resolved === root) throw new Error(`拒绝把文件系统根目录作为输出目录：${resolved}`);
  if (resolved === path.resolve(os.homedir())) throw new Error(`拒绝把用户主目录作为输出目录：${resolved}`);
  const fromOutToRepo = path.relative(resolved, repoResolved);
  if (fromOutToRepo === '' || (!fromOutToRepo.startsWith('..') && !path.isAbsolute(fromOutToRepo))) {
    throw new Error(`输出目录不能是仓库根或其上级目录：${resolved}`);
  }
  const fromRepoToOut = path.relative(repoResolved, resolved);
  const insideRepo = fromRepoToOut !== '' && !fromRepoToOut.startsWith('..') && !path.isAbsolute(fromRepoToOut);
  if (insideRepo && fromRepoToOut.split(path.sep)[0] !== 'dist') {
    throw new Error(`仓库内输出目录只允许 dist/ 下：${resolved}`);
  }
  return resolved;
}

function prepareOutDir(outDir, { force, repoRoot, owned }) {
  const resolved = assertSafeOutDir(outDir, repoRoot);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) throw new Error(`输出路径不是目录：${resolved}`);
    if (readdirSync(resolved).length > 0) {
      if (!force && !owned) throw new Error(`输出目录非空：${resolved}（传 --force 清除旧产物后重试）`);
      rmSync(resolved, { recursive: true, force: true });
    }
  }
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

function defaultRunGhFactory(ghCommand) {
  return (args, { cwd }) => {
    const result = spawnSync(ghCommand, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw new Error(`无法启动 gh（${ghCommand}）：${result.error.message}`);
    if (result.status !== 0) {
      const detail = String(result.stderr || result.stdout || '').trim();
      throw new Error(`gh ${args.slice(0, 2).join(' ')} 失败 (exit ${result.status})：${detail}`);
    }
    return result.stdout;
  };
}

function defaultRunValidatorFactory(repoRoot) {
  const script = path.join(repoRoot, 'scripts', 'ci', 'validate-release-package.mjs');
  return (args) => {
    if (!existsSync(script) || !statSync(script).isFile()) {
      throw new Error(`缺少校验脚本：${script}`);
    }
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) throw new Error(`无法启动节点校验脚本：${result.error.message}`);
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

function resolveHeadSha(repoRoot) {
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (result.error) throw new Error(`无法解析 HEAD：${result.error.message}`);
  if (result.status !== 0) throw new Error(`git rev-parse HEAD 失败：${String(result.stderr ?? '').trim()}`);
  return normalizeSha(result.stdout);
}

export function fetchReleasePackage({
  repoRoot = ROOT,
  commit = null,
  outDir = null,
  force = false,
  ghCommand = 'gh',
  runGh = null,
  runValidator = null,
} = {}) {
  const root = path.resolve(repoRoot);
  const targetSha = commit === null ? resolveHeadSha(root) : normalizeSha(commit);
  const executeGh = runGh ?? defaultRunGhFactory(ghCommand);
  const executeValidator = runValidator ?? defaultRunValidatorFactory(root);

  const listArgs = buildRunListArgs(targetSha);
  const listOutput = executeGh(listArgs, { cwd: root });
  let runs;
  try {
    runs = JSON.parse(listOutput);
  } catch (error) {
    throw new Error(`gh run list 输出不是合法 JSON：${error.message}`);
  }
  const run = selectSuccessfulRun(runs, targetSha);
  const artifactName = artifactNameFor(run);

  const ownedOutDir = outDir === null;
  const requestedOutDir = ownedOutDir
    ? path.join(root, 'dist', 'ci-release', targetSha)
    : path.resolve(outDir);
  const resolvedOutDir = prepareOutDir(requestedOutDir, { force, repoRoot: root, owned: ownedOutDir });

  executeGh(
    ['run', 'download', run.runId, '--name', artifactName, '--dir', resolvedOutDir],
    { cwd: root },
  );

  const buildJsonPath = findBuildJson(resolvedOutDir);
  const artifactRoot = path.dirname(buildJsonPath);
  const buildResult = readJson(buildJsonPath, BUILD_JSON_NAME);
  if (buildResult === null || typeof buildResult !== 'object') {
    throw new Error(`${BUILD_JSON_NAME} 内容非法`);
  }
  if (String(buildResult.sourceHead ?? '').toLowerCase() !== targetSha) {
    throw new Error(`${BUILD_JSON_NAME} sourceHead=${buildResult.sourceHead ?? ''} 与期望提交 ${targetSha} 不一致`);
  }
  if (buildResult.sourceDirty !== false) {
    throw new Error(`拒绝使用 ${BUILD_JSON_NAME} sourceDirty=${String(buildResult.sourceDirty)} 的产物（必须来自干净源码）`);
  }

  const packageRoot = resolvePackageRoot(artifactRoot, buildResult);
  const manifest = readJson(path.join(packageRoot, MANIFEST_NAME), MANIFEST_NAME);
  if (manifest === null || typeof manifest !== 'object') {
    throw new Error(`${MANIFEST_NAME} 内容非法`);
  }
  if (manifest.sourceDirty !== false) {
    throw new Error(`拒绝使用 ${MANIFEST_NAME} sourceDirty=${String(manifest.sourceDirty)} 的产物（必须来自干净源码）`);
  }
  checkVersionSourceDirty(packageRoot);

  const validationArgs = [
    packageRoot,
    '--from-build-json', buildJsonPath,
    '--repo', root,
    '--expected-head', targetSha,
  ];
  const validation = executeValidator(validationArgs, { cwd: root, repoRoot: root });
  if (validation === null || typeof validation !== 'object' || validation.status !== 0) {
    const detail = [validation?.stderr, validation?.stdout].filter(Boolean).join('\n').trim();
    throw new Error(`validate-release-package.mjs 校验失败 (exit ${validation?.status ?? 'unknown'})：${detail}`);
  }

  return {
    ok: true,
    headSha: targetSha,
    branch: MAIN_BRANCH,
    workflow: WORKFLOW_FILE,
    runId: run.runId,
    attempt: run.attempt,
    artifactName,
    downloadRoot: resolvedOutDir,
    packageRoot,
    sourceHead: manifest.sourceHead,
    sourceDirty: false,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    validation: {
      status: validation.status,
      output: String(validation.stdout ?? '').trim(),
    },
  };
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`fetch-release-package: ${error.message}`);
    process.exit(2);
  }
  try {
    const result = fetchReleasePackage({
      repoRoot: options.repoRoot,
      commit: options.commit,
      outDir: options.outDir,
      force: options.force,
      ghCommand: options.ghCommand,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    console.error(`fetch-release-package: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
