#!/usr/bin/env node
/**
 * 从 main-push-ci 成功 run 下载 Windows 正式包产物，校验后作为正式包路径。
 *
 * 流程：
 * 1. `gh run list --branch main --commit <sha> --workflow main-push-ci.yml --status success`
 *    核对 headSha 与 attempt；
 * 2. `gh run download <runId> --name skylight-windows-release-<runId>-<attempt> --dir <out>`；
 * 3. 拒绝 sourceDirty=true 的产物（b7-build.json / package-manifest.json / payload/VERSION）；
 * 4. 导出目标提交的干净源码树，按目标源码树执行
 *    `node scripts/ci/validate-release-package.mjs <packageRoot> --from-build-json <out>/b7-build.json
 *    --repo <导出的目标源码树> --expected-head <sha>` 校验下载包并输出正式包路径。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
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

export class ReleasePackageError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReleasePackageError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new ReleasePackageError(code, message, details);
}

export function normalizeSha(value) {
  const sha = String(value ?? '').trim().toLowerCase();
  if (!SHA_RE.test(sha)) fail('INVALID_SHA', `提交 SHA 必须是完整 40 位十六进制：${value ?? ''}`, { value });
  return sha;
}

export function parseArgs(argv) {
  const options = {
    repoRoot: ROOT,
    commit: null,
    outDir: null,
    ghCommand: 'gh',
    force: false,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = () => {
      if (index + 1 >= argv.length) fail('INVALID_ARGUMENT', `${arg} 缺少参数值`, { arg });
      index += 1;
      return argv[index];
    };
    if (arg === '--commit' || arg === '--sha') options.commit = takeValue();
    else if (arg === '--out') options.outDir = takeValue();
    else if (arg === '--repo') options.repoRoot = path.resolve(takeValue());
    else if (arg === '--gh') options.ghCommand = takeValue();
    else if (arg === '--force') options.force = true;
    else if (arg === '--json') options.json = true;
    else fail('INVALID_ARGUMENT', `未知参数 ${arg}`, { arg });
  }
  if (options.ghCommand === null || String(options.ghCommand).trim() === '') {
    fail('INVALID_ARGUMENT', '--gh 不能为空', { arg: '--gh' });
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
  if (!/^\d+$/.test(runId)) fail('INVALID_RUN', `run databaseId 非法：${runId || '(空)'}`, { runId });
  if (!Number.isInteger(attempt) || attempt < 1) fail('INVALID_RUN', `run ${runId} 的 attempt 非法：${run?.attempt}`, { runId, attempt: run?.attempt });
  return `${ARTIFACT_PREFIX}${runId}-${attempt}`;
}

export function selectSuccessfulRun(runs, expectedSha, { branch = MAIN_BRANCH } = {}) {
  const sha = normalizeSha(expectedSha);
  if (!Array.isArray(runs)) fail('INVALID_GH_OUTPUT', 'gh run list 输出不是数组');
  const candidates = [];
  for (const run of runs) {
    if (run === null || typeof run !== 'object') continue;
    if (String(run.headSha ?? '').toLowerCase() !== sha) continue;
    if (String(run.headBranch ?? '') !== branch) continue;
    if (!['success', 'completed'].includes(String(run.status ?? ''))) continue;
    if (run.conclusion !== 'success') continue;
    const runId = String(run.databaseId ?? '').trim();
    if (!/^\d+$/.test(runId)) fail('INVALID_RUN', `匹配提交 ${sha} 的 run databaseId 非法：${run.databaseId}`, { sha, databaseId: run.databaseId });
    const attempt = Number(run.attempt);
    if (!Number.isInteger(attempt) || attempt < 1) {
      fail('INVALID_RUN', `匹配提交 ${sha} 的 run ${runId} 缺少有效 attempt：${run.attempt}`, { sha, runId, attempt: run.attempt });
    }
    candidates.push({ ...run, runId, attempt });
  }
  if (candidates.length === 0) {
    fail('NO_SUCCESSFUL_RUN', `未找到成功且匹配提交 ${sha} 的 ${WORKFLOW_FILE} @ ${branch} run`, {
      sha,
      branch,
      workflow: WORKFLOW_FILE,
      examined: runs.length,
    });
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
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail('MISSING_FILE', `缺少 ${label}：${file}`, { file, label });
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail('INVALID_JSON', `${label} 解析失败：${error.message}`, { file, label });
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
  if (nested.length > 1) fail('AMBIGUOUS_BUILD_JSON', `下载产物存在多个 ${BUILD_JSON_NAME}：${nested.join(', ')}`, { candidates: nested });
  fail('MISSING_BUILD_JSON', `下载产物缺少 ${BUILD_JSON_NAME}：${downloadRoot}`, { downloadRoot });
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
    fail('MISSING_PACKAGE_ROOT', `下载产物中找不到含 ${MANIFEST_NAME} 的正式包目录：${downloadRoot}`, { downloadRoot });
  }
  if (candidates.length > 1) {
    fail('AMBIGUOUS_PACKAGE_ROOT', `下载产物中存在多个正式包目录，无法确定：${candidates.join(', ')}`, { candidates });
  }
  return candidates[0];
}

function checkVersionSourceDirty(packageRoot) {
  const versionPath = path.join(packageRoot, 'payload', 'VERSION');
  if (!existsSync(versionPath) || !statSync(versionPath).isFile()) {
    fail('MISSING_FILE', `下载产物缺少 payload/VERSION：${versionPath}`, { file: versionPath });
  }
  const fields = new Map();
  for (const rawLine of readFileSync(versionPath, 'utf8').split(/\r?\n/)) {
    if (rawLine.trim() === '') continue;
    const separator = rawLine.indexOf('=');
    if (separator <= 0) continue;
    const key = rawLine.slice(0, separator).trim();
    if (fields.has(key)) fail('INVALID_VERSION', `payload/VERSION 字段重复：${key}`, { field: key });
    fields.set(key, rawLine.slice(separator + 1));
  }
  if (!fields.has('sourceDirty')) fail('MISSING_VERSION_FIELD', 'payload/VERSION 缺少 sourceDirty', { field: 'sourceDirty' });
  const value = fields.get('sourceDirty').trim();
  if (value.toLowerCase() !== 'false') {
    fail('SOURCE_DIRTY', `拒绝使用 payload/VERSION sourceDirty=${value} 的产物（必须来自干净源码）`, {
      source: 'payload/VERSION',
      value,
    });
  }
}

function assertSafeOutDir(outDir, repoRoot) {
  const resolved = path.resolve(outDir);
  const repoResolved = path.resolve(repoRoot);
  const root = path.parse(resolved).root;
  if (resolved === root) fail('UNSAFE_OUT_DIR', `拒绝把文件系统根目录作为输出目录：${resolved}`, { outDir: resolved });
  if (resolved === path.resolve(os.homedir())) fail('UNSAFE_OUT_DIR', `拒绝把用户主目录作为输出目录：${resolved}`, { outDir: resolved });
  const fromOutToRepo = path.relative(resolved, repoResolved);
  if (fromOutToRepo === '' || (!fromOutToRepo.startsWith('..') && !path.isAbsolute(fromOutToRepo))) {
    fail('UNSAFE_OUT_DIR', `输出目录不能是仓库根或其上级目录：${resolved}`, { outDir: resolved });
  }
  const fromRepoToOut = path.relative(repoResolved, resolved);
  const insideRepo = fromRepoToOut !== '' && !fromRepoToOut.startsWith('..') && !path.isAbsolute(fromRepoToOut);
  if (insideRepo && fromRepoToOut.split(path.sep)[0] !== 'dist') {
    fail('UNSAFE_OUT_DIR', `仓库内输出目录只允许 dist/ 下：${resolved}`, { outDir: resolved });
  }
  return resolved;
}

function prepareOutDir(outDir, { force, repoRoot, owned }) {
  const resolved = assertSafeOutDir(outDir, repoRoot);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) fail('UNSAFE_OUT_DIR', `输出路径不是目录：${resolved}`, { outDir: resolved });
    if (readdirSync(resolved).length > 0) {
      if (!force && !owned) {
        fail('OUT_DIR_NOT_EMPTY', `输出目录非空：${resolved}（传 --force 清除旧产物后重试）`, { outDir: resolved });
      }
      rmSync(resolved, { recursive: true, force: true });
    }
  }
  mkdirSync(resolved, { recursive: true });
  return resolved;
}

function errorText(error) {
  return [
    error?.message,
    error?.details?.stderr,
    error?.details?.stdout,
  ].filter(Boolean).join(' ');
}

function ghFailureDetails(error) {
  const details = error instanceof ReleasePackageError && error.details && typeof error.details === 'object'
    ? error.details
    : {};
  return {
    exitStatus: Number.isInteger(details.exitStatus) ? details.exitStatus : null,
    stderr: String(details.stderr ?? '').trim(),
    stdout: String(details.stdout ?? '').trim(),
  };
}

const GH_PERMISSION_ERROR_RE = /(?:HTTP(?:\/\d(?:\.\d)?)?\s*40[13]\b|\b40[13]\s+(?:Forbidden|Unauthorized)\b|permission\s+denied|permissions?\b|forbidden|unauthori[sz]ed|not authorized|access denied|authentication\s+(?:required|failed)|bad credentials|gh auth login|resource not accessible|must have (?:admin|write|read)\b)/i;
const GH_RUN_MISSING_ERROR_RE = /(?:could not resolve to an? (?:workflow )?run|no such (?:workflow )?run|run\s+(?:\d+|#[^\s]+)\s+(?:was\s+)?not found|run\s+not\s+found|workflow run[^\n]*not found|actions\/runs\/\d+[^\n]*\b404\b|http\s*404[^\n]*\/actions\/runs\/\d+)/i;
const GH_ARTIFACT_MISSING_ERROR_RE = /(?:no valid artifacts?\b|no artifacts? found|no artifacts? (?:named|with (?:the )?name|matching)\b|could not find artifact|artifact\b[^\n]*\b(?:not found|does not exist|missing|not available)\b)/i;

function isMissingArtifactError(detail) {
  if (GH_PERMISSION_ERROR_RE.test(detail) || GH_RUN_MISSING_ERROR_RE.test(detail)) return false;
  return GH_ARTIFACT_MISSING_ERROR_RE.test(detail);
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

function isolatedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (
      INHERITED_GIT_ENV_VARS.includes(key)
      || key.startsWith('GIT_CONFIG_KEY_')
      || key.startsWith('GIT_CONFIG_VALUE_')
    ) {
      delete env[key];
    }
  }
  return env;
}

function removeWorktree(repoRoot, treeDir) {
  return spawnSync('git', ['-C', repoRoot, 'worktree', 'remove', '--force', treeDir], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: isolatedGitEnv(),
  });
}

function defaultRunGhFactory(ghCommand) {
  return (args, { cwd }) => {
    const result = spawnSync(ghCommand, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      fail('GH_COMMAND_FAILED', `无法启动 gh（${ghCommand}）：${result.error.message}`, { command: ghCommand, args });
    }
    if (result.status !== 0) {
      const stderr = String(result.stderr ?? '').trim();
      const stdout = String(result.stdout ?? '').trim();
      const detail = stderr || stdout;
      fail('GH_COMMAND_FAILED', `gh ${args.slice(0, 2).join(' ')} 失败 (exit ${result.status})：${detail}`, {
        args,
        exitStatus: result.status,
        stderr,
        stdout,
      });
    }
    return result.stdout;
  };
}

function defaultRunValidatorFactory(repoRoot) {
  const script = path.join(repoRoot, 'scripts', 'ci', 'validate-release-package.mjs');
  return (args) => {
    if (!existsSync(script) || !statSync(script).isFile()) {
      fail('MISSING_VALIDATOR', `缺少校验脚本：${script}`, { script });
    }
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      fail('VALIDATOR_SPAWN_FAILED', `无法启动节点校验脚本：${result.error.message}`, { script });
    }
    return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
  };
}

function resolveHeadSha(repoRoot) {
  const result = spawnSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
    env: isolatedGitEnv(),
  });
  if (result.error) fail('GIT_HEAD_FAILED', `无法解析 HEAD：${result.error.message}`, { repoRoot });
  if (result.status !== 0) {
    fail('GIT_HEAD_FAILED', `git rev-parse HEAD 失败：${String(result.stderr ?? '').trim()}`, {
      repoRoot,
      exitStatus: result.status,
      stderr: String(result.stderr ?? '').trim(),
    });
  }
  return normalizeSha(result.stdout);
}

function exportTargetSourceTree(repoRoot, sha) {
  const baseDir = mkdtempSync(path.join(os.tmpdir(), 'skylight-release-src-'));
  const treeDir = path.join(baseDir, 'tree');
  const result = spawnSync('git', ['-C', repoRoot, '-c', 'core.autocrlf=false', '-c', 'core.eol=lf', 'worktree', 'add', '--detach', '--force', treeDir, sha], {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: isolatedGitEnv(),
  });
  if (result.error || result.status !== 0) {
    const stderr = String(result.stderr ?? '').trim();
    const detail = result.error ? result.error.message : (stderr || String(result.stdout ?? '').trim());
    const cleanup = removeWorktree(repoRoot, treeDir);
    const cleanupStderr = String(cleanup.stderr ?? '').trim();
    const cleanupStdout = String(cleanup.stdout ?? '').trim();
    const cleanupBenign = !cleanup.error && cleanup.status !== 0 && /is not a working tree/i.test(cleanupStderr);
    if (cleanup.error || (cleanup.status !== 0 && !cleanupBenign)) {
      const cleanupDetail = cleanup.error
        ? cleanup.error.message
        : (cleanupStderr || cleanupStdout || `exit ${cleanup.status}`);
      fail('SOURCE_TREE_CLEANUP_FAILED', `无法导出目标提交 ${sha} 的干净源码树，且清理临时 worktree 失败（${treeDir}）：${detail}；清理：${cleanupDetail}`, {
        sha,
        exitStatus: result.status ?? null,
        stderr,
        treeDir,
        cleanup: {
          exitStatus: cleanup.status ?? null,
          stderr: cleanupStderr,
          stdout: cleanupStdout,
        },
      });
    }
    rmSync(baseDir, { recursive: true, force: true });
    fail('SOURCE_TREE_UNAVAILABLE', `无法导出目标提交 ${sha} 的干净源码树（如本地缺少该提交请先 git fetch origin ${sha}）：${detail}`, {
      sha,
      exitStatus: result.status ?? null,
      stderr,
      cleanup: {
        removed: !cleanupBenign,
        exitStatus: cleanup.status ?? null,
      },
    });
  }
  return { baseDir, treeDir };
}

function removeTargetSourceTree(repoRoot, exported) {
  if (exported === null || exported === undefined) return;
  try {
    removeWorktree(repoRoot, exported.treeDir);
  } catch {
    // cleanup best effort
  }
  try {
    rmSync(exported.baseDir, { recursive: true, force: true });
  } catch {
    // cleanup best effort
  }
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
    fail('INVALID_GH_OUTPUT', `gh run list 输出不是合法 JSON：${error.message}`, { sha: targetSha });
  }
  const run = selectSuccessfulRun(runs, targetSha);
  const artifactName = artifactNameFor(run);

  const ownedOutDir = outDir === null;
  const requestedOutDir = ownedOutDir
    ? path.join(root, 'dist', 'ci-release', targetSha)
    : path.resolve(outDir);
  const resolvedOutDir = prepareOutDir(requestedOutDir, { force, repoRoot: root, owned: ownedOutDir });

  try {
    executeGh(
      ['run', 'download', run.runId, '--name', artifactName, '--dir', resolvedOutDir],
      { cwd: root },
    );
  } catch (error) {
    const ghFailure = ghFailureDetails(error);
    const isGhCommandFailure = error instanceof ReleasePackageError && error.code === 'GH_COMMAND_FAILED';
    const detail = isGhCommandFailure && (ghFailure.stderr || ghFailure.stdout)
      ? [ghFailure.stderr, ghFailure.stdout].filter(Boolean).join(' ')
      : errorText(error);
    if (isMissingArtifactError(detail)) {
      fail(
        'RELEASE_JOB_ARTIFACT_MISSING',
        `run ${run.runId} 的当前 attempt ${run.attempt} 缺少发布产物 ${artifactName}（通常只重跑了其他 job，未重跑 rune-windows-release）；请重跑该 run 的 rune-windows-release job 后重试${run.url ? `：${run.url}` : ''}`,
        {
          runId: run.runId,
          attempt: run.attempt,
          artifactName,
          runUrl: run.url ?? null,
          exitStatus: ghFailure.exitStatus,
          stderr: ghFailure.stderr,
          stdout: ghFailure.stdout,
          cause: error?.message ?? String(error),
        },
      );
    }
    if (error instanceof ReleasePackageError && !isGhCommandFailure) throw error;
    const exitText = ghFailure.exitStatus === null ? '' : ` (exit ${ghFailure.exitStatus})`;
    fail('GH_RUN_DOWNLOAD_FAILED', `gh run download 失败${exitText}：${detail}`, {
      runId: run.runId,
      attempt: run.attempt,
      artifactName,
      exitStatus: ghFailure.exitStatus,
      stderr: ghFailure.stderr,
      stdout: ghFailure.stdout,
      cause: detail,
    });
  }

  const buildJsonPath = findBuildJson(resolvedOutDir);
  const artifactRoot = path.dirname(buildJsonPath);
  const buildResult = readJson(buildJsonPath, BUILD_JSON_NAME);
  if (buildResult === null || typeof buildResult !== 'object') {
    fail('INVALID_BUILD_JSON', `${BUILD_JSON_NAME} 内容非法`, { file: buildJsonPath });
  }
  if (String(buildResult.sourceHead ?? '').toLowerCase() !== targetSha) {
    fail('SOURCE_HEAD_MISMATCH', `${BUILD_JSON_NAME} sourceHead=${buildResult.sourceHead ?? ''} 与期望提交 ${targetSha} 不一致`, {
      sourceHead: buildResult.sourceHead ?? null,
      expectedHead: targetSha,
    });
  }
  if (buildResult.sourceDirty !== false) {
    fail('SOURCE_DIRTY', `拒绝使用 ${BUILD_JSON_NAME} sourceDirty=${String(buildResult.sourceDirty)} 的产物（必须来自干净源码）`, {
      source: BUILD_JSON_NAME,
      value: buildResult.sourceDirty,
    });
  }

  const packageRoot = resolvePackageRoot(artifactRoot, buildResult);
  const manifest = readJson(path.join(packageRoot, MANIFEST_NAME), MANIFEST_NAME);
  if (manifest === null || typeof manifest !== 'object') {
    fail('INVALID_MANIFEST', `${MANIFEST_NAME} 内容非法`, { file: path.join(packageRoot, MANIFEST_NAME) });
  }
  if (manifest.sourceDirty !== false) {
    fail('SOURCE_DIRTY', `拒绝使用 ${MANIFEST_NAME} sourceDirty=${String(manifest.sourceDirty)} 的产物（必须来自干净源码）`, {
      source: MANIFEST_NAME,
      value: manifest.sourceDirty,
    });
  }
  checkVersionSourceDirty(packageRoot);

  const exported = exportTargetSourceTree(root, targetSha);
  let validation;
  try {
    const validationArgs = [
      packageRoot,
      '--from-build-json', buildJsonPath,
      '--repo', exported.treeDir,
      '--expected-head', targetSha,
    ];
    validation = executeValidator(validationArgs, { cwd: root, repoRoot: root, sourceTree: exported.treeDir });
  } finally {
    removeTargetSourceTree(root, exported);
  }
  if (validation === null || typeof validation !== 'object' || validation.status !== 0) {
    const stdout = String(validation?.stdout ?? '');
    const stderr = String(validation?.stderr ?? '');
    const detail = [stderr, stdout].filter(Boolean).join('\n').trim();
    fail('VALIDATION_FAILED', `validate-release-package.mjs 校验失败 (exit ${validation?.status ?? 'unknown'})：${detail}`, {
      exitStatus: validation?.status ?? null,
      stdout,
      stderr,
    });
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
    validatedSourceHead: targetSha,
    fileCount: manifest.fileCount,
    totalBytes: manifest.totalBytes,
    validation: {
      status: validation.status,
      output: String(validation.stdout ?? '').trim(),
    },
  };
}

function errorPayload(error) {
  const code = error instanceof ReleasePackageError ? error.code : 'FETCH_RELEASE_FAILED';
  const message = error instanceof Error ? error.message : String(error);
  const details = error instanceof ReleasePackageError ? error.details : null;
  return { ok: false, error: { code, message, details } };
}

function main() {
  const argv = process.argv.slice(2);
  const explicitJson = argv.includes('--json');
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (explicitJson) process.stdout.write(`${JSON.stringify(errorPayload(error), null, 2)}\n`);
    else console.error(`fetch-release-package: ${error instanceof Error ? error.message : String(error)}`);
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
    if (options.json) process.stdout.write(`${JSON.stringify(errorPayload(error), null, 2)}\n`);
    else console.error(`fetch-release-package: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
