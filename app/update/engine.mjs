import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveStorageRoot } from '../../host/storage-paths.js';
import {
  acquireUpdateActivityLease,
  getUpdateActivityLeasePendingSnapshot,
  handoffUpdateActivityLease,
  isProcessAlive,
  isUpdateActivityLeaseHandedOff,
  isUpdateActivityLeaseOwnedBy,
  markUpdateActivityLease,
  markUpdateActivityLeaseReleasePending,
  readUpdateActivityLease,
  releaseUpdateActivityLease,
  takeoverUpdateActivityLease,
  updateActivityPaths,
  withUpdateActivityLock,
} from '../../host/update-activity-lease.js';
import { extractZip, findPackageRoot } from './archive.mjs';
import { isEmptyBuiltinUpdateConfig, loadBuiltinUpdateConfig, parseStrictJson } from './builtin-config.mjs';
import {
  DEFAULT_CHANNEL,
  MAX_ASSET_BYTES,
  MAX_MANIFEST_BYTES,
  UpdateError,
  assertFeedUrlAllowed,
  compareReleaseVersions,
  compareSemver,
  keyFingerprint,
  manifestUrlForChannel,
  packageVersionsForManifest,
  parseSignedReleaseManifest,
  parseTrustedPublicKey,
  parseVersionFile,
  resolveChannel,
  selectWindowsAsset,
  validatePackageVersion,
  verifyEd25519Signature,
} from './contract.mjs';

/**
 * 客户端自动更新引擎（Node 侧执行 I/O / 验签 / 下载 / 复用 b7-package 脚本）。
 *
 * 边界：
 * - 只下载并校验已签名清单与附件；`applyStagedUpdate` 只在调用方显式传入 `idle: true`
 *   时执行，且执行前重新验签/校验资产与发布包 `payload/VERSION`；
 * - 只调用同包内的 `install.ps1 -Target <installDir> -Force -NoShortcuts` 与失败时的
 *   `rollback.ps1 -Target <installDir>`，不改安装/回滚脚本自身边界；
 * - 用户配置/历史位于 `%LOCALAPPDATA%\\skylight`（或 `SKYLIGHT_HOME`）下的存储根，
 *   更新只写 `<storageRoot>/update/` 与临时安装目录，不触碰其它用户数据。
 */

export const UPDATE_DIR_NAME = 'update';
export const STAGED_FILE_NAME = 'staged.json';
export const STATUS_FILE_NAME = 'status.json';
export const INSTALLED_RELEASE_FILE = 'installed-release.json';
export const INSTALLED_TREE_RELEASE_FILE = 'update-release.json';
export const TRANSACTION_FILE_NAME = 'update-transaction.json';
export const RECOVERY_ROLLBACK_BASE = 'recovery-rollback';
export const EXE_NAME = '\u660e\u7a97.exe';
const SCRIPT_SUFFIX = '.ps1';
const scriptFile = (base) => `${base}${SCRIPT_SUFFIX}`;
const MANIFEST_FILE = 'release-manifest.json';
const SIGNATURE_FILE = `${MANIFEST_FILE}.sig`;
const ASSET_BASE = 'asset';
const ASSET_FILE = `${ASSET_BASE}.bin`;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;

const sha256Hex = (buffer) => createHash('sha256').update(buffer).digest('hex');
const STAGE_DIR_RE = /^stage-[A-Za-z0-9_-]+$/;
const INSTALL_ID_RE = /^[0-9a-f]{32}$/;

function fail(code, message, details = null) {
  throw new UpdateError(code, message, details);
}

function updateRootOf(config) {
  if (config && typeof config.updateRoot === 'string' && config.updateRoot !== '') {
    return path.resolve(config.updateRoot);
  }
  if (config && typeof config.storageRoot === 'string' && config.storageRoot !== '') {
    return path.join(path.resolve(config.storageRoot), UPDATE_DIR_NAME);
  }
  fail('invalid-update-config', '更新配置缺少存储根目录');
}

let atomicWriteSequence = 0;

function writeFileAtomic(filePath, content) {
  atomicWriteSequence += 1;
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${atomicWriteSequence}`;
  let committed = false;
  try {
    writeFileSync(temp, content);
    renameSync(temp, filePath);
    committed = true;
  } catch (error) {
    if (!committed) {
      try { unlinkSync(temp); } catch { /* ignore */ }
    }
    throw error;
  }
}

function statusLockPathsOf(updateRoot) {
  return { lockDir: path.join(updateRoot, `${STATUS_FILE_NAME}.lock`) };
}

function statusDigest(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function readStatusDocument(statusPath) {
  let text;
  try {
    text = readFileSync(statusPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { exists: false, readable: true, operationId: null, digest: null, status: null, text: null };
    }
    return { exists: true, readable: false, operationId: null, digest: null, status: null, text: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { exists: true, readable: false, operationId: null, digest: statusDigest(text), status: null, text };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { exists: true, readable: false, operationId: null, digest: statusDigest(text), status: null, text };
  }
  return {
    exists: true,
    readable: true,
    operationId: typeof parsed.operationId === 'string' ? parsed.operationId : null,
    digest: statusDigest(text),
    status: typeof parsed.status === 'string' ? parsed.status : null,
    text,
  };
}

function baselineFromStatusDocument(document) {
  if (document === null || typeof document !== 'object') return null;
  return {
    exists: document.exists === true,
    readable: document.readable === true,
    operationId: typeof document.operationId === 'string' ? document.operationId : null,
    digest: typeof document.digest === 'string' ? document.digest : null,
    status: typeof document.status === 'string' ? document.status : null,
  };
}

/**
 * 返回阻止首次写失败修复的主动保护原因；null 表示允许修复。
 * 与旧版 allow 判定保持一致：未变化的基线（含上一操作已完成的文档）可覆盖，
 * 后继 operationId、摘要变化、不可读文档和不可用/已变基线一律保护性跳过。
 */
function repairStatusSkipReason(current, { baseline, baselineCaptured, expectedDigest, onlyIfOperation }) {
  if (!current.readable) return 'status-unreadable';
  if (!current.exists) return null;
  if (expectedDigest !== null && current.digest !== null && current.digest === expectedDigest) {
    return null;
  }
  if (baselineCaptured && baseline !== null) {
    if (!baseline.exists) return 'baseline-changed';
    if (!baseline.readable || baseline.digest === null) return 'baseline-unavailable';
    if (current.digest !== null && current.digest === baseline.digest) return null;
    if (current.operationId !== null && current.operationId !== onlyIfOperation) {
      return 'successor-operation';
    }
    return 'baseline-changed';
  }
  // 兼容首写因锁忙未取得基线时的旧 ready 文档；已有基线但摘要变化视为后继。
  const legacyReady = current.status === 'ready' && current.operationId === null;
  if (!baselineCaptured && legacyReady) return null;
  return 'baseline-unavailable';
}

function statusText(result, operationId) {
  return `${JSON.stringify({
    ...result,
    ...(typeof operationId === 'string' && operationId !== '' ? { operationId } : {}),
    recordedAt: new Date().toISOString(),
  }, null, 2)}\n`;
}

function writeStatus(updateRoot, result, options = {}) {
  const outcome = {
    written: false,
    skipped: false,
    skipReason: null,
    failed: false,
    digest: null,
    attemptedDigest: null,
    baseline: null,
    errorCode: null,
  };
  const skip = (reason) => {
    outcome.skipped = true;
    outcome.skipReason = reason;
    return outcome;
  };
  try {
    mkdirSync(updateRoot, { recursive: true });
    const statusPath = path.join(updateRoot, STATUS_FILE_NAME);
    const operationId = typeof options?.operationId === 'string' && options.operationId !== ''
      ? options.operationId
      : null;
    const onlyIfOperation = typeof options?.onlyIfOperation === 'string' && options.onlyIfOperation !== ''
      ? options.onlyIfOperation
      : null;
    const expectedDigest = typeof options?.expectedDigest === 'string' && options.expectedDigest !== ''
      ? options.expectedDigest
      : null;
    const repairInitialWrite = options?.repairInitialWrite === true;
    const baseline = options?.baseline !== null && typeof options?.baseline === 'object'
      ? options.baseline
      : null;
    const baselineCaptured = baseline !== null && typeof baseline.exists === 'boolean';
    if (onlyIfOperation !== null) {
      if (operationId === null || operationId !== onlyIfOperation) {
        return skip('operation-id-mismatch');
      }
      atomicWriteSequence += 1;
      const temp = `${statusPath}.supplement-${process.pid}-${Date.now()}-${atomicWriteSequence}`;
      const text = statusText(result, operationId);
      outcome.attemptedDigest = statusDigest(text);
      let committed = false;
      try {
        writeFileSync(temp, text);
        withUpdateActivityLock(statusLockPathsOf(updateRoot), () => {
          const current = readStatusDocument(statusPath);
          if (!current.readable) {
            skip('status-unreadable');
            return;
          }
          let rejectReason = null;
          if (current.operationId === onlyIfOperation) {
            // 同 UUID 始终要求摘要匹配，首次写失败后的修复也不得放行任意同 operationId 文档。
            const digestMatches = expectedDigest !== null
              && current.digest !== null
              && current.digest === expectedDigest;
            if (!digestMatches) rejectReason = 'status-digest-mismatch';
          } else if (repairInitialWrite) {
            rejectReason = repairStatusSkipReason(current, {
              baseline,
              baselineCaptured,
              expectedDigest,
              onlyIfOperation,
            });
          } else if (current.operationId !== null) {
            rejectReason = 'successor-operation';
          } else {
            rejectReason = 'operation-id-mismatch';
          }
          if (rejectReason !== null) {
            skip(rejectReason);
            return;
          }
          renameSync(temp, statusPath);
          committed = true;
        });
      } finally {
        if (!committed) {
          try { unlinkSync(temp); } catch { /* ignore */ }
        }
      }
      if (committed) {
        outcome.written = true;
        outcome.digest = outcome.attemptedDigest;
      }
      return outcome;
    }
    const text = statusText(result, operationId);
    outcome.attemptedDigest = statusDigest(text);
    withUpdateActivityLock(statusLockPathsOf(updateRoot), () => {
      const baselineDocument = readStatusDocument(statusPath);
      outcome.baseline = baselineFromStatusDocument(baselineDocument);
      writeFileAtomic(statusPath, text);
    });
    outcome.written = true;
    outcome.digest = outcome.attemptedDigest;
    return outcome;
  } catch (error) {
    outcome.skipped = false;
    outcome.skipReason = null;
    outcome.failed = true;
    outcome.errorCode = error?.code ?? 'status-write-failed';
    // 状态报告是诊断信息，写失败不得变成执行更新的理由。
    return outcome;
  }
}

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/** 严格区分 ENOENT 与权限/I/O 错误或非普通文件，避免把不可读事务误判为已消失。 */
function probeRegularFile(filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, reason: 'enoent', error: null };
    return { exists: true, reason: 'unreadable', error };
  }
  if (!stat.isFile()) {
    return { exists: true, reason: 'not-regular-file', error: null };
  }
  return { exists: true, reason: 'file', error: null };
}

function isDirectory(filePath) {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析更新配置（只读）：内置配置（`app/update/builtin-config.json` 或显式注入）一旦
 * 填有 feed/publicKey 即锁定为不可被运行期覆盖的信任根；占位为空时按开发/演练回退到
 * 运行配置 `<storageRoot>/update/config.json`（或 `SKYLIGHT_UPDATE_CONFIG`），再由环境
 * 变量 `SKYLIGHT_UPDATE_FEED_URL` / `SKYLIGHT_UPDATE_PUBLIC_KEY` 覆盖。通道优先级为
 * 环境变量 `SKYLIGHT_UPDATE_CHANNEL` > 运行配置 > 内置配置 > `stable`。配置 JSON 拒绝
 * 重复键与非字符串值；`SKYLIGHT_UPDATE_TEST_MODE=1` 仅允许本机回环 HTTP 假发布源，
 * 配置文件自身不能开启测试模式。内置配置默认按生产模式读取（缺失/损坏都 fail-closed），
 * 仅显式 `mode: 'development' | 'rehearsal'` 时缺失才允许空占位回退。
 */
export function loadUpdateConfig({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  configPath = null,
  storageRoot = null,
  builtinConfigPath = null,
  builtinConfig = null,
  mode = undefined,
} = {}) {
  const root = storageRoot !== null && String(storageRoot).trim() !== ''
    ? path.resolve(String(storageRoot))
    : resolveStorageRoot({ env, platform, home });
  const updateRoot = path.join(root, UPDATE_DIR_NAME);
  const configuredPath = env && typeof env.SKYLIGHT_UPDATE_CONFIG === 'string' && env.SKYLIGHT_UPDATE_CONFIG.trim() !== ''
    ? env.SKYLIGHT_UPDATE_CONFIG.trim()
    : path.join(updateRoot, 'config.json');
  const source = configPath ?? configuredPath;

  let fileConfig = {};
  if (existsSync(source)) {
    let parsed;
    try {
      parsed = parseStrictJson(readFileSync(source, 'utf8'), { label: '更新配置文件' });
    } catch (error) {
      if (error instanceof UpdateError) throw error;
      fail('invalid-update-config', `更新配置文件解析失败：${error.message}`);
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      fail('invalid-update-config', '更新配置文件必须是 JSON 对象');
    }
    if (parsed.testMode !== undefined) {
      fail('invalid-update-config', '更新配置文件不得开启 testMode');
    }
    if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== 1) {
      fail('invalid-update-config', `更新配置文件不支持的 schemaVersion：${parsed.schemaVersion}`);
    }
    for (const field of ['feedUrl', 'publicKey']) {
      if (parsed[field] !== undefined && parsed[field] !== null && typeof parsed[field] !== 'string') {
        fail('invalid-update-config', `${field} 必须是字符串`);
      }
    }
    if (parsed.channel !== undefined && parsed.channel !== null && typeof parsed.channel !== 'string') {
      fail('invalid-update-config', 'channel 必须是字符串');
    }
    fileConfig = parsed;
  }

  const builtin = loadBuiltinUpdateConfig({
    path: builtinConfigPath,
    injected: builtinConfig,
    mode,
  });

  const pick = (envValue, fileValue, fallback) => {
    if (typeof envValue === 'string' && envValue.trim() !== '') return envValue.trim();
    if (typeof fileValue === 'string' && fileValue.trim() !== '') return fileValue.trim();
    return fallback;
  };
  const builtinTrustRoot = !isEmptyBuiltinUpdateConfig(builtin);
  const feedUrl = builtinTrustRoot
    ? builtin.feedUrl
    : pick(env?.SKYLIGHT_UPDATE_FEED_URL, fileConfig.feedUrl, '');
  const publicKey = builtinTrustRoot
    ? builtin.publicKey
    : pick(env?.SKYLIGHT_UPDATE_PUBLIC_KEY, fileConfig.publicKey, '');
  const channel = resolveChannel(
    pick(env?.SKYLIGHT_UPDATE_CHANNEL, fileConfig.channel, builtin.channel),
  );
  const testMode = env?.SKYLIGHT_UPDATE_TEST_MODE === '1';
  return Object.freeze({
    storageRoot: root,
    updateRoot,
    configPath: source,
    feedUrl,
    publicKey,
    channel,
    testMode,
  });
}

export function readInstalledVersion(installDir) {
  const versionPath = path.join(path.resolve(installDir), 'VERSION');
  let text;
  try {
    if (!isRegularFile(versionPath)) fail('install-version-missing', `安装目录缺少 VERSION：${versionPath}`);
    text = readFileSync(versionPath, 'utf8');
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    fail('install-version-missing', `无法读取安装版本：${error.message}`);
  }
  const parsed = parseVersionFile(text);
  const version = typeof parsed.version === 'string' ? parsed.version.trim() : '';
  try {
    compareSemver(version, version);
  } catch {
    fail('install-version-missing', `安装目录 VERSION 版本号非法：${parsed.version ?? '(空)'}`);
  }
  return version;
}

function readInstallState(installDir) {
  const root = path.resolve(installDir);
  if (!isDirectory(root)) fail('install-not-managed', `安装目录不存在：${root}`);
  const manifestPath = path.join(root, 'install-manifest.json');
  if (!isRegularFile(manifestPath)) fail('install-not-managed', '安装目录缺少 install-manifest.json');
  let manifest;
  try {
    manifest = readJsonFile(manifestPath);
  } catch (error) {
    fail('install-not-managed', `install-manifest.json 解析失败：${error.message}`);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    fail('install-not-managed', 'install-manifest.json 不是对象');
  }
  if (manifest.schemaVersion !== 2 || manifest.product !== 'Skylight') {
    fail('install-not-managed', 'install-manifest.json 不是受管 Skylight 安装');
  }
  if (typeof manifest.installId !== 'string' || !INSTALL_ID_RE.test(manifest.installId)) {
    fail('install-not-managed', 'install-manifest.json installId 非法');
  }
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    fail('install-not-managed', 'install-manifest.json 缺少 version');
  }
  if (manifest.backup !== null && manifest.backup !== undefined && typeof manifest.backup !== 'string') {
    fail('install-not-managed', 'install-manifest.json backup 字段非法');
  }
  // b7 install.ps1 把 payload/ 下的内容复制到 target 根（明窗.exe、VERSION、app/... 都在根）。
  const exePath = path.join(root, EXE_NAME);
  if (!isRegularFile(exePath)) fail('install-not-managed', '安装目录缺少可执行文件');
  const versionPath = path.join(root, 'VERSION');
  let version = null;
  if (isRegularFile(versionPath)) {
    const parsed = parseVersionFile(readFileSync(versionPath, 'utf8'));
    version = typeof parsed.version === 'string' ? parsed.version.trim() : null;
  }
  if (version === null) {
    fail('install-not-managed', '安装目录缺少可识别的 VERSION');
  }
  try {
    compareSemver(version, version);
  } catch {
    fail('install-not-managed', `安装版本号非法：${version}`);
  }
  return {
    installDir: root,
    installId: manifest.installId,
    version,
    manifestVersion: manifest.version.trim(),
    backup: typeof manifest.backup === 'string' && manifest.backup.trim() !== '' ? manifest.backup : null,
  };
}

function tryReadInstallState(installDir) {
  try {
    return readInstallState(installDir);
  } catch {
    return null;
  }
}

function tryReadInstallId(installDir) {
  try {
    const manifest = readJsonFile(path.join(path.resolve(installDir), 'install-manifest.json'));
    if (manifest !== null && typeof manifest === 'object' && typeof manifest.installId === 'string'
      && INSTALL_ID_RE.test(manifest.installId)) {
      return manifest.installId;
    }
  } catch {
    // 未受管/最小夹具目录没有 manifest 时仅按 VERSION 判断当前版本。
  }
  return null;
}

function loadInstalledReleaseRecord(updateRoot, installId) {
  if (typeof installId !== 'string' || !INSTALL_ID_RE.test(installId)) return null;
  try {
    const record = readJsonFile(path.join(path.resolve(updateRoot), INSTALLED_RELEASE_FILE));
    if (record === null || typeof record !== 'object' || record.schemaVersion !== 1) return null;
    if (record.installId !== installId) return null;
    if (typeof record.version !== 'string' || record.version.trim() === '') return null;
    compareSemver(record.version, record.version);
    if (record.channel !== null && record.channel !== 'stable' && record.channel !== 'nightly') return null;
    return {
      version: record.version.trim(),
      channel: record.channel ?? null,
      sourceSha: typeof record.sourceSha === 'string' ? record.sourceSha : null,
      installId,
    };
  } catch {
    return null;
  }
}

function writeInstalledReleaseRecord(updateRoot, record) {
  try {
    mkdirSync(updateRoot, { recursive: true });
    writeFileAtomic(path.join(updateRoot, INSTALLED_RELEASE_FILE), `${JSON.stringify(record, null, 2)}\n`);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: error?.message ?? String(error) };
  }
}

/** 读取安装树内由 install 事务原子写入的精确发布元数据（nightly 版本/通道唯一事实来源）。 */
function loadInstalledReleaseFromTree(installDir, installId) {
  if (typeof installId !== 'string' || !INSTALL_ID_RE.test(installId)) return null;
  try {
    const record = readJsonFile(path.join(path.resolve(installDir), INSTALLED_TREE_RELEASE_FILE));
    if (record === null || typeof record !== 'object' || record.schemaVersion !== 1 || record.product !== 'Skylight') return null;
    if (typeof record.installId !== 'string' || record.installId.toLowerCase() !== installId.toLowerCase()) return null;
    if (typeof record.version !== 'string' || record.version.trim() === '') return null;
    compareSemver(record.version, record.version);
    if (record.channel !== 'stable' && record.channel !== 'nightly') return null;
    if (typeof record.sourceSha !== 'string' || !/^[0-9a-f]{40}$/i.test(record.sourceSha)) return null;
    return {
      version: record.version.trim(),
      channel: record.channel,
      sourceSha: record.sourceSha.toLowerCase(),
      installId,
    };
  } catch {
    return null;
  }
}

function syncInstalledReleaseMirror(updateRoot, treeRelease) {
  const existing = loadInstalledReleaseRecord(updateRoot, treeRelease.installId);
  if (existing !== null
    && existing.version === treeRelease.version
    && existing.channel === treeRelease.channel
    && String(existing.sourceSha ?? '').toLowerCase() === treeRelease.sourceSha) {
    return { ok: true, error: null };
  }
  return writeInstalledReleaseRecord(updateRoot, {
    schemaVersion: 1,
    version: treeRelease.version,
    channel: treeRelease.channel,
    sourceSha: treeRelease.sourceSha,
    installId: treeRelease.installId,
    installedAt: new Date().toISOString(),
  });
}

function currentReleaseInfo(updateRoot, installDir, baseVersion) {
  const installId = tryReadInstallId(installDir);
  const treeRelease = loadInstalledReleaseFromTree(installDir, installId);
  if (treeRelease !== null) {
    syncInstalledReleaseMirror(updateRoot, treeRelease);
    return {
      version: treeRelease.version,
      channel: treeRelease.channel,
      sourceSha: treeRelease.sourceSha,
      installId,
      baseVersion,
      fromInstallTree: true,
    };
  }
  const recorded = loadInstalledReleaseRecord(updateRoot, installId);
  if (recorded !== null) {
    return { version: recorded.version, channel: recorded.channel, installId, baseVersion, fromInstallTree: false };
  }
  return { version: baseVersion, channel: null, installId, baseVersion, fromInstallTree: false };
}

function leasePathsOf(updateRoot) {
  const directory = path.resolve(updateRoot);
  return updateActivityPaths(path.dirname(directory));
}

function parseJsonOutput(stdout) {
  const text = String(stdout ?? '').replace(/^\uFEFF/, '').trim();
  if (text === '') throw new Error('empty output');
  try {
    return JSON.parse(text);
  } catch {
    // fall through
  }
  const lines = text.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // keep scanning
    }
  }
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(text.slice(first, last + 1));
    } catch {
      // fall through
    }
  }
  throw new Error(`invalid JSON output: ${text.slice(0, 200)}`);
}

function removeStage(updateRoot, stageDirName) {
  const root = path.resolve(updateRoot);
  if (typeof stageDirName !== 'string' || !STAGE_DIR_RE.test(stageDirName)) return;
  const target = path.resolve(root, stageDirName);
  if (!target.startsWith(`${root}${path.sep}`)) return;
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // best effort cleanup; staged.json is removed separately
  }
  try {
    const stagedPath = path.join(root, STAGED_FILE_NAME);
    if (existsSync(stagedPath)) unlinkSync(stagedPath);
  } catch {
    // ignore
  }
}

function clearStaged(updateRoot) {
  let entries = [];
  try {
    entries = readdirSync(updateRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('stage-')) removeStage(updateRoot, entry.name);
  }
  try {
    const stagedPath = path.join(path.resolve(updateRoot), STAGED_FILE_NAME);
    if (existsSync(stagedPath)) unlinkSync(stagedPath);
  } catch {
    // ignore
  }
}

async function fetchBytes(fetchImpl, url, { maxBytes, timeoutMs = DEFAULT_FETCH_TIMEOUT_MS }) {
  if (typeof fetchImpl !== 'function') fail('feed-unreachable', '缺少 fetch 实现');
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    fail('feed-unreachable', `更新源请求失败：${error?.message ?? error}`);
  }
  if (!response || typeof response.ok !== 'boolean') fail('feed-unreachable', '更新源返回无效响应');
  if (!response.ok) fail('feed-unreachable', `更新源返回 HTTP ${response.status}`, { url, status: response.status });
  const declared = Number(response.headers?.get?.('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    fail('feed-response-too-large', `更新源响应过大：${declared} > ${maxBytes}`);
  }
  let buffer;
  try {
    buffer = Buffer.from(await response.arrayBuffer());
  } catch (error) {
    fail('feed-unreachable', `读取更新源响应失败：${error?.message ?? error}`);
  }
  if (buffer.length > maxBytes) fail('feed-response-too-large', `更新源响应过大：${buffer.length} > ${maxBytes}`);
  return buffer;
}

function validateStageFiles(packageRoot, manifest) {
  for (const relative of [scriptFile('install'), scriptFile('rollback'), scriptFile('uninstall'), path.join('payload', EXE_NAME), path.join('payload', 'VERSION')]) {
    const full = path.join(packageRoot, relative);
    if (!isRegularFile(full)) fail('package-layout-invalid', `发布包缺少必需文件：${relative}`);
  }
  const versionText = readFileSync(path.join(packageRoot, 'payload', 'VERSION'), 'utf8');
  validatePackageVersion({ versionText, manifest });
}

function copyStageFiles(stageDir, manifestBytes, signatureBytes, assetBytes) {
  writeFileSync(path.join(stageDir, MANIFEST_FILE), manifestBytes);
  writeFileSync(path.join(stageDir, SIGNATURE_FILE), signatureBytes);
  writeFileSync(path.join(stageDir, ASSET_FILE), assetBytes);
}

/**
 * 查验更新：未配置可信公钥/更新源或验签失败时只返回 unavailable/rejected，不执行任何脚本。
 */
export async function checkForUpdate({
  config,
  installDir,
  currentVersion = null,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  const updateRoot = (() => {
    try { return updateRootOf(config); } catch { return null; }
  })();
  const finish = (result) => {
    if (updateRoot !== null) {
      if (result.status !== 'ready' && result.status !== 'deferred') clearStaged(updateRoot);
      writeStatus(updateRoot, result);
    }
    return result;
  };
  const unavailable = (reason, extra = {}) => finish({
    ok: true,
    status: 'unavailable',
    reason,
    channel: config?.channel ?? DEFAULT_CHANNEL,
    executed: false,
    ...extra,
  });
  const rejected = (reason, extra = {}) => finish({
    ok: false,
    status: 'rejected',
    reason,
    channel: config?.channel ?? DEFAULT_CHANNEL,
    executed: false,
    ...extra,
  });

  try {
    if (updateRoot === null) return unavailable('invalid-update-config');
    try {
      const recovered = await recoverPendingUpdate({ updateRoot, installDir });
      if (recovered !== null) return finish(recovered);
    } catch (error) {
      return finish({
        ok: false,
        status: 'rollback-failed',
        reason: error?.code ?? 'update-recovery-failed',
        detail: error?.message ?? String(error),
        restored: false,
        rollbackInvoked: false,
        executed: false,
      });
    }
    if (!config || typeof config.publicKey !== 'string' || config.publicKey.trim() === '') {
      return unavailable('trusted-public-key-missing');
    }
    let publicKey;
    try {
      publicKey = parseTrustedPublicKey(config.publicKey);
    } catch (error) {
      return unavailable(error?.code ?? 'trusted-public-key-invalid', { detail: error.message });
    }
    if (typeof config.feedUrl !== 'string' || config.feedUrl.trim() === '') {
      return unavailable('feed-url-missing');
    }
    let channel;
    let manifestUrl;
    try {
      channel = resolveChannel(config.channel);
      manifestUrl = assertFeedUrlAllowed(manifestUrlForChannel(config.feedUrl, channel), {
        testMode: config.testMode === true,
      }).href;
    } catch (error) {
      if (error instanceof UpdateError) return unavailable(error.code);
      throw error;
    }

    let current;
    try {
      const baseVersion = currentVersion ?? readInstalledVersion(installDir);
      compareSemver(baseVersion, baseVersion);
      current = currentVersion !== null
        ? { version: currentVersion, channel: null, installId: null, baseVersion }
        : currentReleaseInfo(updateRoot, installDir, baseVersion);
    } catch (error) {
      if (error instanceof UpdateError) return unavailable(error.code);
      return unavailable('install-version-missing');
    }

    let manifestBytes;
    let signatureBytes;
    try {
      manifestBytes = await fetchBytes(fetchImpl, manifestUrl, { maxBytes: MAX_MANIFEST_BYTES });
      signatureBytes = await fetchBytes(fetchImpl, `${manifestUrl}.sig`, { maxBytes: 64 * 1024 });
    } catch (error) {
      if (error instanceof UpdateError) {
        return unavailable(error.code === 'feed-response-too-large' ? 'feed-response-too-large' : error.code, {
          detail: error.message,
        });
      }
      return unavailable('feed-unreachable', { detail: error?.message ?? String(error) });
    }

    let manifest;
    let asset;
    try {
      manifest = parseSignedReleaseManifest(manifestBytes, signatureBytes, publicKey, { expectedChannel: channel });
      asset = selectWindowsAsset(manifest);
    } catch (error) {
      if (error instanceof UpdateError) return rejected(error.code);
      return rejected('manifest-invalid', { detail: error?.message ?? String(error) });
    }

    let order;
    try {
      order = compareReleaseVersions(manifest, { version: current.version, channel: current.channel });
    } catch (error) {
      return rejected('version-invalid', { detail: error?.message ?? String(error) });
    }
    if (order <= 0) {
      return finish({
        ok: true,
        status: 'up-to-date',
        currentVersion: current.version,
        version: manifest.version,
        channel: manifest.channel,
        executed: false,
      });
    }

    let assetUrl;
    try {
      assetUrl = assertFeedUrlAllowed(new URL(asset.name, manifestUrl), { testMode: config.testMode === true }).href;
    } catch (error) {
      if (error instanceof UpdateError) return rejected(error.code);
      throw error;
    }

    let assetBytes;
    try {
      assetBytes = await fetchBytes(fetchImpl, assetUrl, { maxBytes: MAX_ASSET_BYTES });
    } catch (error) {
      if (error instanceof UpdateError) {
        return unavailable(error.code, { detail: error.message });
      }
      return unavailable('feed-unreachable', { detail: error?.message ?? String(error) });
    }
    if (sha256Hex(assetBytes) !== asset.sha256) {
      return rejected('asset-sha256-mismatch', { asset: asset.name });
    }
    if (!verifyEd25519Signature(publicKey, assetBytes, asset.signature)) {
      return rejected('asset-signature-invalid', { asset: asset.name });
    }

    let stageDir = null;
    try {
      mkdirSync(updateRoot, { recursive: true });
      stageDir = mkdtempSync(path.join(updateRoot, 'stage-'));
      copyStageFiles(stageDir, manifestBytes, signatureBytes, assetBytes);
      const extractDir = mkdtempSync(path.join(stageDir, 'extract-'));
      try {
        extractZip(assetBytes, extractDir, { maxAssetBytes: MAX_ASSET_BYTES });
        const packageRoot = findPackageRoot(extractDir);
        validateStageFiles(packageRoot, manifest);
      } finally {
        rmSync(extractDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
      const stageName = path.basename(stageDir);
      const stagedMeta = {
        schemaVersion: 1,
        version: manifest.version,
        channel: manifest.channel,
        sourceSha: manifest.sourceSha,
        asset: { name: asset.name, sha256: asset.sha256 },
        manifestSha256: sha256Hex(manifestBytes),
        keyFingerprint: keyFingerprint(publicKey),
        stageDir: stageName,
        stagedAt: new Date(now()).toISOString(),
      };
      // 清理旧 staging 目录（只清 updateRoot 下由本引擎创建的 stage-*）。
      for (const entry of readdirSync(updateRoot, { withFileTypes: true })) {
        if (entry.name.startsWith('stage-') && entry.name !== stageName) {
          const old = path.resolve(updateRoot, entry.name);
          if (old.startsWith(`${path.resolve(updateRoot)}${path.sep}`)) {
            rmSync(old, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
          }
        }
      }
      writeFileAtomic(path.join(updateRoot, STAGED_FILE_NAME), `${JSON.stringify(stagedMeta, null, 2)}\n`);
      return finish({
        ok: true,
        status: 'ready',
        version: manifest.version,
        channel: manifest.channel,
        sourceSha: manifest.sourceSha,
        currentVersion: current.version,
        asset: { name: asset.name, sha256: asset.sha256 },
        staged: true,
        executed: false,
      });
    } catch (error) {
      if (stageDir !== null) removeStage(updateRoot, path.basename(stageDir));
      if (error instanceof UpdateError) return rejected(error.code);
      return rejected('staging-failed', { detail: error?.message ?? String(error) });
    }
  } catch (error) {
    return unavailable('update-check-failed', { detail: error?.message ?? String(error) });
  }
}

function transactionFileOf(updateRoot) {
  return path.join(path.resolve(updateRoot), TRANSACTION_FILE_NAME);
}

function recoveryRollbackFileOf(updateRoot) {
  return path.join(path.resolve(updateRoot), scriptFile(RECOVERY_ROLLBACK_BASE));
}

function readUpdateTransaction(updateRoot) {
  const txPath = transactionFileOf(updateRoot);
  const probe = probeRegularFile(txPath);
  if (!probe.exists) return null;
  if (probe.reason === 'unreadable') {
    fail('update-transaction-invalid', `更新事务文件不可读：${probe.error?.message ?? 'stat failed'}`);
  }
  if (probe.reason !== 'file') {
    fail('update-transaction-invalid', '更新事务路径不是常规文件');
  }
  let text;
  try {
    text = readFileSync(txPath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    fail('update-transaction-invalid', `更新事务文件读取失败：${error.message}`);
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch (error) {
    fail('update-transaction-invalid', `更新事务文件解析失败：${error.message}`);
  }
  const validStates = new Set(['prepared', 'tree-moved', 'backup-ready', 'target-created', 'copying', 'installed']);
  if (record === null || typeof record !== 'object' || Array.isArray(record)
    || record.schemaVersion !== 1 || record.product !== 'Skylight'
    || typeof record.target !== 'string' || record.target.trim() === ''
    || typeof record.oldVersion !== 'string'
    || typeof record.newInstallId !== 'string' || !INSTALL_ID_RE.test(record.newInstallId)
    || !(typeof record.oldInstallId === 'string' && (record.oldInstallId === '' || INSTALL_ID_RE.test(record.oldInstallId)))
    || typeof record.backup !== 'string' || record.backup.trim() === ''
    || typeof record.sourcePackage !== 'string'
    || typeof record.treeIdentity !== 'string' || record.treeIdentity.trim() === ''
    || typeof record.backupContainerIdentity !== 'string' || record.backupContainerIdentity.trim() === ''
    || typeof record.state !== 'string' || !validStates.has(record.state)) {
    fail('update-transaction-invalid', '更新事务文件字段非法');
  }
  return record;
}

function removeFileQuiet(filePath) {
  try { unlinkSync(filePath); } catch { /* ignore */ }
}

function removeTransaction(updateRoot) {
  removeFileQuiet(transactionFileOf(updateRoot));
  removeFileQuiet(recoveryRollbackFileOf(updateRoot));
}

function sameInstallId(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
}

function stripExtendedWinPrefix(value) {
  if (typeof value !== 'string') return '';
  if (value.startsWith('\\\\?\\UNC\\')) return `\\\\${value.slice(8)}`;
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

function pathExistsNoFollow(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function hasSymlinkAncestor(existingPath, pathImpl) {
  let current = existingPath;
  const parsedRoot = pathImpl.parse(current).root;
  for (;;) {
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return true;
    }
    if (current === parsedRoot) return false;
    const parent = pathImpl.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * 规范化安装目标路径以便跨 Node/PowerShell 比较（处理大小写、斜杠、末尾分隔符与
 * Windows 8.3 短路径，如 CI runner 的 RUNNER~1 <-> runneradmin）；当目标目录在安装中断时
 * 已被移走或不存在时，回溯到最长存在的无符号链接祖先目录做 native realpath 展开，
 * 不追随符号链接/目录联接以避免跨目标别名绕过。
 */
export function canonicalizeTargetPath(rawPath, { platform = process.platform } = {}) {
  const input = stripExtendedWinPrefix(String(rawPath ?? '').trim());
  const pathImpl = platform === 'win32' ? path.win32 : path;
  let resolved = stripExtendedWinPrefix(pathImpl.resolve(input));
  if (platform === process.platform) {
    const tail = [];
    let probe = resolved;
    const root = pathImpl.parse(probe).root;
    while (probe !== root && !pathExistsNoFollow(probe)) {
      tail.unshift(pathImpl.basename(probe));
      const parent = pathImpl.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    if (pathExistsNoFollow(probe) && !hasSymlinkAncestor(probe, pathImpl)) {
      try {
        const realBase = stripExtendedWinPrefix(
          typeof realpathSync.native === 'function' ? realpathSync.native(probe) : realpathSync(probe),
        );
        resolved = tail.length > 0 ? pathImpl.join(realBase, ...tail) : realBase;
      } catch {
        // 无法展开时回退到 path.resolve 结果，避免误放行。
      }
    }
  }
  const root = pathImpl.parse(resolved).root;
  if (resolved !== root) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function sameTargetPath(left, right, options = {}) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  if (left.trim() === '' || right.trim() === '') return false;
  return canonicalizeTargetPath(left, options) === canonicalizeTargetPath(right, options);
}

function isDeadLeaseOwnerPid(pid, aliveCheck) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    return aliveCheck(pid) === false;
  } catch {
    return false;
  }
}

function leaseReleaseFailureReason(releaseError, released) {
  if (releaseError?.code === 'update-lease-lock-busy' || releaseError?.code === 'update-lease-lock-lost') {
    return releaseError.code;
  }
  return released?.reason === 'owner-mismatch' ? 'update-lease-lost' : 'update-lease-release-failed';
}

function leaseReleaseFailureDetail(releaseError, released) {
  return releaseError?.message ?? released?.reason ?? 'update-lease-release-failed';
}

/**
 * 将收尾释放结果转换为可写入结果/状态文件的诊断字段：
 * 仅当释放未确认且复核后租约仍归当前 owner 时报告 leaseReleasePending:true 并附带 handoff 持久化状态；
 * released/confirmedAbsent 视为已完成，lostToOtherOwner 保留新 owner 并报告 lost。
 */
function leaseReleaseDiagnostics(outcome) {
  if (outcome?.pending !== true) {
    if (outcome?.outcome === 'lostToOtherOwner') {
      return {
        leaseReleasePending: false,
        leaseReleaseOutcome: 'lostToOtherOwner',
        leaseReleaseLost: true,
        leaseReleaseReason: outcome.reason,
        ...(outcome.detail ? { leaseReleaseDetail: outcome.detail } : {}),
      };
    }
    if (outcome?.outcome === 'ownershipUnconfirmed') {
      return {
        leaseReleasePending: false,
        leaseReleaseOutcome: 'ownershipUnconfirmed',
        leaseReleaseUnconfirmed: true,
        ...(outcome.reason ? { leaseReleaseReason: outcome.reason } : {}),
        ...(outcome.detail ? { leaseReleaseDetail: outcome.detail } : {}),
      };
    }
    return {
      leaseReleasePending: false,
      ...(outcome?.outcome ? { leaseReleaseOutcome: outcome.outcome } : {}),
    };
  }
  return {
    leaseReleasePending: true,
    leaseReleaseOutcome: 'pendingForCaller',
    leaseReleaseStillOwnedByCaller: outcome.stillOwnedByCaller === true,
    leaseReleaseReason: outcome.reason,
    leaseReleaseDetail: outcome.detail,
    ...(outcome.handoffAttempted
      ? {
        leaseReleaseHandoffPersisted: outcome.handoffPersisted === true,
        ...(outcome.handoffPersisted === true ? {} : { leaseReleaseHandoffReason: outcome.handoffReason }),
      }
      : {}),
  };
}

/**
 * 释放确认无未决事务后的恢复租约：
 * 仅当 release 明确返回 released:true 或 not-found（ENOENT）时返回 null；
 * 若遇到异常、锁忙或 released:false，在确认仍持有时显式写回 handoff:true 并返回 deferred，
 * 避免吞掉释放失败并消耗后续重试所需的交接条件。
 */
function releaseRecoveryLeaseOrDefer(leasePaths, ownerId, fallbackState = 'recovering') {
  let released = null;
  let releaseError = null;
  try {
    released = releaseUpdateActivityLease(leasePaths, { ownerId });
  } catch (error) {
    releaseError = error;
  }
  if (releaseError === null && (released?.released === true || released?.reason === 'not-found')) {
    return null;
  }
  const reason = leaseReleaseFailureReason(releaseError, released);
  const detail = leaseReleaseFailureDetail(releaseError, released);
  const currentLease = readUpdateActivityLease(leasePaths);
  if (!currentLease.active) {
    return null;
  }
  const stillOwned = currentLease.active
    && currentLease.record !== null
    && currentLease.record.ownerId === ownerId;
  if (stillOwned) {
    try {
      handoffUpdateActivityLease(leasePaths, currentLease.record.state ?? fallbackState, {}, { ownerId });
    } catch {
      // handoffUpdateActivityLease records in-process handoff fallback when still owned on disk
    }
  }
  return {
    ok: true,
    status: 'deferred',
    reason,
    detail,
    recovered: false,
    pendingRecovery: true,
    executed: false,
  };
}

/**
 * 事务已移除后的收尾释放：释放未确认时在交接锁内获取最新可确认租约状态：
 * - 仍归当前 owner 且成功交接（或写入失败但已核实本进程持有）=> pendingForCaller；
 * - 锁内确认已不存在 => confirmedAbsent；
 * - 锁内确认已归其他 owner => lostToOtherOwner（不触碰后继租约）；
 * - 读失败/损坏等不可确认 => ownershipUnconfirmed（保留阻塞保护，登记本次 ownerId 以便恢复可读后核实重试）。
 */
function releaseCompletedLeaseOrHandoff(leasePaths, ownerId, leaseIdentity = null) {
  let released = null;
  let releaseError = null;
  try {
    released = releaseUpdateActivityLease(leasePaths, { ownerId });
  } catch (error) {
    releaseError = error;
  }
  if (releaseError === null && released?.released === true) {
    return {
      outcome: 'released',
      pending: false,
      stillOwnedByCaller: false,
      reason: null,
      detail: null,
      handoffAttempted: false,
      handoffPersisted: null,
      handoffReason: null,
    };
  }
  if (releaseError === null && released?.reason === 'not-found') {
    return {
      outcome: 'confirmedAbsent',
      pending: false,
      stillOwnedByCaller: false,
      reason: null,
      detail: null,
      handoffAttempted: false,
      handoffPersisted: null,
      handoffReason: null,
    };
  }
  const reason = leaseReleaseFailureReason(releaseError, released);
  const detail = leaseReleaseFailureDetail(releaseError, released);
  let handoff;
  try {
    handoff = handoffUpdateActivityLease(leasePaths, 'recovering', {}, { ownerId });
  } catch (error) {
    handoff = {
      handedOff: false,
      persisted: false,
      reason: 'owner-unconfirmed',
      error,
      latest: { state: 'unconfirmed', reason: 'update-lease-unconfirmed', ownerId: null },
    };
  }
  if (handoff?.handedOff === true) {
    const handoffPersisted = handoff?.persisted === true;
    return {
      outcome: 'pendingForCaller',
      pending: true,
      stillOwnedByCaller: true,
      reason,
      detail,
      handoffAttempted: true,
      handoffPersisted,
      handoffReason: handoffPersisted
        ? null
        : (handoff?.error?.code ?? handoff?.error?.message ?? handoff?.reason ?? 'handoff-not-persisted'),
    };
  }
  const latest = handoff?.latest ?? { state: 'unconfirmed', reason: 'update-lease-unconfirmed', ownerId: null };
  if (latest.state === 'absent') {
    return {
      outcome: 'confirmedAbsent',
      pending: false,
      stillOwnedByCaller: false,
      reason: null,
      detail: null,
      handoffAttempted: true,
      handoffPersisted: null,
      handoffReason: null,
    };
  }
  if (latest.state === 'present' && latest.ownerId !== ownerId) {
    return {
      outcome: 'lostToOtherOwner',
      pending: false,
      stillOwnedByCaller: false,
      reason: 'update-lease-lost',
      detail,
      handoffAttempted: true,
      handoffPersisted: null,
      handoffReason: null,
    };
  }
  markUpdateActivityLeaseReleasePending(ownerId, leaseIdentity);
  const unconfirmedReason = latest.reason && latest.reason !== 'update-in-progress'
    ? latest.reason
    : (handoff?.reason && handoff.reason !== 'owner-mismatch' ? handoff.reason : 'update-lease-unconfirmed');
  return {
    outcome: 'ownershipUnconfirmed',
    pending: false,
    stillOwnedByCaller: false,
    reason: unconfirmedReason,
    detail: handoff?.error?.message ?? detail,
    handoffAttempted: true,
    handoffPersisted: null,
    handoffReason: handoff?.reason ?? null,
  };
}

/**
 * 重启/崩溃后的未决更新事务恢复：安装已完成则补齐精确发布记录；否则用事务 + rollback.ps1
 * 在目标缺失或新清单未产生时恢复旧树。恢复期间持有活动租约阻止新硬件操作，成功后释放。
 */
export async function recoverPendingUpdate({
  updateRoot,
  installDir,
  runPowerShell = defaultRunPowerShell,
  platform = process.platform,
  timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS,
  isProcessAlive: aliveProbe = isProcessAlive,
} = {}) {
  const aliveCheck = typeof aliveProbe === 'function' ? aliveProbe : isProcessAlive;
  const txPath = transactionFileOf(updateRoot);
  const leasePaths = leasePathsOf(updateRoot);
  const initialProbe = probeRegularFile(txPath);
  if (!initialProbe.exists) {
    // 当事务已确认 ENOENT 时，若磁盘仍留有针对本目标的：
    // 1) 交接中 recovering 租约（handoff），或
    // 2) 前任在 removeTransaction 后、release 前崩溃遗留的已死所有者租约（PID 探针严格 false），
    // 则原子接管并二次确认 ENOENT 后安全自清；存活所有者、非 false 探针、跨目标或损坏租约一律不触碰。
    if (typeof installDir === 'string' && installDir.trim() !== '') {
      const resolvedInstall = path.resolve(installDir);
      const existingLease = readUpdateActivityLease(leasePaths);
      if (existingLease.active
        && existingLease.record !== null
        && sameTargetPath(existingLease.record.target, resolvedInstall, { platform })) {
        const pendingSnapshot = getUpdateActivityLeasePendingSnapshot(existingLease.record.ownerId);
        const pendingMatches = pendingSnapshot !== null
          && pendingSnapshot.ownerId === existingLease.record.ownerId
          && pendingSnapshot.pid !== null
          && existingLease.record.pid === pendingSnapshot.pid
          && (pendingSnapshot.startedAt === null
            || existingLease.record.startedAt === pendingSnapshot.startedAt)
          && pendingSnapshot.target !== null
          && sameTargetPath(existingLease.record.target, pendingSnapshot.target, { platform });
        if (pendingSnapshot !== null && !pendingMatches) {
          // 本进程 pending 快照与首次读取到的目标/PID/记录身份不一致：不得按现值回填后清理。
          return {
            ok: true,
            status: 'deferred',
            reason: 'update-lease-changed',
            recovered: false,
            pendingRecovery: true,
            executed: false,
          };
        }
        // 持久化的 handoff 记录通常为 recovering；本进程在磁盘写回失败时会登记内存交接回退，
        // 此时磁盘 state 可能仍为 applying/rolling-back，同一进程重试也必须允许接管自清。
        const handedOff = isUpdateActivityLeaseHandedOff(existingLease.record);
        const handedOffRecovering = handedOff
          && (existingLease.record.state === 'recovering' || existingLease.record.pid === process.pid);
        const deadOrphanOwner = pendingSnapshot === null
          && isDeadLeaseOwnerPid(existingLease.record.pid, aliveCheck);
        if (pendingMatches || handedOffRecovering || deadOrphanOwner) {
          const expectedLease = pendingMatches
            ? {
              ownerId: pendingSnapshot.ownerId,
              pid: pendingSnapshot.pid,
              target: pendingSnapshot.target,
              ...(pendingSnapshot.startedAt !== null ? { startedAt: pendingSnapshot.startedAt } : {}),
            }
            : {
              ownerId: existingLease.record.ownerId,
              pid: existingLease.record.pid,
              target: existingLease.record.target,
              ...(typeof existingLease.record.startedAt === 'string'
                ? { startedAt: existingLease.record.startedAt }
                : {}),
            };
          let cleanupTakeover;
          try {
            cleanupTakeover = takeoverUpdateActivityLease(
              leasePaths,
              {
                state: 'recovering',
                target: resolvedInstall,
              },
              {
                isProcessAlive: aliveCheck,
                expectedLease,
                allowLiveOwner: pendingMatches === true,
                matchesTarget: (left, right) => sameTargetPath(left, right, { platform }),
                verifyLocked: () => !probeRegularFile(txPath).exists,
                verifyFailureReason: 'update-transaction-changed',
              },
            );
          } catch (error) {
            return {
              ok: true,
              status: 'deferred',
              reason: error?.code === 'update-lease-lock-busy' || error?.code === 'update-lease-lock-lost'
                ? error.code
                : 'host-operation-in-progress',
              recovered: false,
              pendingRecovery: true,
              executed: false,
            };
          }
          if (cleanupTakeover.ok !== true) {
            return {
              ok: true,
              status: 'deferred',
              reason: cleanupTakeover.reason ?? 'update-in-progress',
              recovered: false,
              pendingRecovery: true,
              executed: false,
            };
          }
          const cleanupOwnerId = cleanupTakeover.ownerId;
          const confirmProbe = probeRegularFile(txPath);
          if (!confirmProbe.exists) {
            return releaseRecoveryLeaseOrDefer(leasePaths, cleanupOwnerId, 'recovering');
          }
          try {
            handoffUpdateActivityLease(leasePaths, 'recovering', {}, { ownerId: cleanupOwnerId });
          } catch { /* keep lease as-is */ }
          return {
            ok: false,
            status: 'rollback-failed',
            reason: 'update-transaction-invalid',
            detail: confirmProbe.error?.message ?? '自清复核期间发现事务仍存在或不可读',
            restored: false,
            rollbackInvoked: false,
            executed: false,
          };
        }
      }
    }
    return null;
  }
  let tx;
  try {
    tx = readUpdateTransaction(updateRoot);
  } catch (error) {
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-invalid',
      detail: error?.message ?? String(error),
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  if (tx === null) return null;
  const resolvedInstall = path.resolve(installDir);
  const targetMatches = sameTargetPath(tx.target, resolvedInstall, { platform });
  if (!targetMatches) {
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-target-mismatch',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  // 在同一把锁内检查在途硬件操作与存活租约所有者，仅在无存活所有者时原子接管恢复租约。
  let takeover;
  try {
    takeover = takeoverUpdateActivityLease(
      leasePaths,
      {
        state: 'recovering',
        target: resolvedInstall,
        newInstallId: tx.newInstallId,
        oldInstallId: tx.oldInstallId,
        version: tx.newVersion ?? null,
        channel: tx.newChannel ?? null,
      },
      {
        isProcessAlive: aliveCheck,
        matchesTarget: (left, right) => sameTargetPath(left, right, { platform }),
        verifyLocked: () => {
          let currentTx;
          try {
            currentTx = readUpdateTransaction(updateRoot);
          } catch {
            return false;
          }
          return currentTx !== null
            && sameTargetPath(currentTx.target, resolvedInstall, { platform })
            && sameTargetPath(currentTx.target, tx.target, { platform });
        },
        verifyFailureReason: 'update-transaction-target-mismatch',
      },
    );
  } catch (error) {
    return {
      ok: true,
      status: 'deferred',
      reason: error?.code === 'update-lease-lock-busy' || error?.code === 'update-lease-lock-lost'
        ? error.code
        : 'host-operation-in-progress',
      recovered: false,
      pendingRecovery: true,
      executed: false,
    };
  }
  if (takeover.ok !== true) {
    return {
      ok: true,
      status: 'deferred',
      reason: takeover.reason ?? 'host-operation-in-progress',
      recovered: false,
      pendingRecovery: true,
      executed: false,
    };
  }
  const leaseOwnerId = takeover.ownerId;
  const leaseIdentity = {
    ownerId: leaseOwnerId,
    pid: typeof takeover.record?.pid === 'number' ? takeover.record.pid : process.pid,
    target: typeof takeover.record?.target === 'string' ? takeover.record.target : resolvedInstall,
    startedAt: typeof takeover.record?.startedAt === 'string' ? takeover.record.startedAt : null,
  };
  const handoffRecoveryLease = (state) => {
    try {
      handoffUpdateActivityLease(leasePaths, state, {}, { ownerId: leaseOwnerId });
    } catch {
      // keep lease as-is
    }
  };
  // 取得恢复租约后复核事务文件：仅明确确认 ENOENT 且租约释放确认成功时才返回 null；
  // 释放失败时保留 handoff:true 并返回 deferred，其他异常、异常文件类型或二次读取为空时均保留门禁并交接以支持重试。
  const postProbe = probeRegularFile(txPath);
  if (!postProbe.exists) {
    return releaseRecoveryLeaseOrDefer(leasePaths, leaseOwnerId, 'recovering');
  }
  if (postProbe.reason !== 'file') {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-invalid',
      detail: postProbe.error?.message ?? '更新事务路径不是常规文件',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  try {
    tx = readUpdateTransaction(updateRoot);
  } catch (error) {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-invalid',
      detail: error?.message ?? String(error),
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  if (tx === null) {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-invalid',
      detail: '接管后二次读取更新事务为空',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  if (!sameTargetPath(tx.target, resolvedInstall, { platform })) {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-transaction-target-mismatch',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }

  const current = tryReadInstallState(resolvedInstall);
  const installedComplete = current !== null && sameInstallId(current.installId, tx.newInstallId);
  const alreadyOld = current !== null && tx.oldInstallId !== '' && sameInstallId(current.installId, tx.oldInstallId);
  if (installedComplete) {
    const treeRelease = loadInstalledReleaseFromTree(resolvedInstall, current.installId);
    const expectedVersion = typeof tx.newVersion === 'string' ? tx.newVersion : null;
    const expectedChannel = typeof tx.newChannel === 'string' ? tx.newChannel : null;
    const expectedSource = typeof tx.sourceSha === 'string' ? tx.sourceSha.toLowerCase() : null;
    const releaseMatches = treeRelease !== null
      && (expectedVersion === null || treeRelease.version === expectedVersion)
      && (expectedChannel === null || treeRelease.channel === expectedChannel)
      && (expectedSource === null || treeRelease.sourceSha === expectedSource);
    if (releaseMatches) {
      if (!isUpdateActivityLeaseOwnedBy(leasePaths, leaseOwnerId)) {
        return {
          ok: true,
          status: 'deferred',
          reason: 'update-lease-lost',
          recovered: false,
          pendingRecovery: true,
          executed: false,
        };
      }
      const mirror = syncInstalledReleaseMirror(updateRoot, treeRelease);
      removeTransaction(updateRoot);
      try {
        const stagedPath = path.join(path.resolve(updateRoot), STAGED_FILE_NAME);
        if (isRegularFile(stagedPath)) {
          const staged = readJsonFile(stagedPath);
          if (staged && typeof staged.stageDir === 'string') removeStage(updateRoot, staged.stageDir);
        }
      } catch {
        // Stage cleanup is best effort after the install tree and release record are durable.
      }
      const leaseRelease = releaseCompletedLeaseOrHandoff(leasePaths, leaseOwnerId, leaseIdentity);
      return {
        ok: true,
        status: 'applied',
        recovered: true,
        version: treeRelease.version,
        currentVersion: treeRelease.version,
        channel: treeRelease.channel,
        sourceSha: treeRelease.sourceSha,
        installDir: resolvedInstall,
        installId: current.installId,
        backup: current.backup,
        rollbackInvoked: false,
        restartRequired: true,
        executed: true,
        mirrorPersisted: mirror.ok,
        ...(mirror.ok ? {} : { warning: 'release-record-mirror-failed' }),
        ...leaseReleaseDiagnostics(leaseRelease),
      };
    }
  }
  if (alreadyOld) {
    if (!isUpdateActivityLeaseOwnedBy(leasePaths, leaseOwnerId)) {
      return {
        ok: true,
        status: 'deferred',
        reason: 'update-lease-lost',
        recovered: false,
        pendingRecovery: true,
        executed: false,
      };
    }
    removeTransaction(updateRoot);
    const leaseRelease = releaseCompletedLeaseOrHandoff(leasePaths, leaseOwnerId, leaseIdentity);
    return {
      ok: false,
      status: 'rolled-back',
      recovered: true,
      reason: 'update-recovered-old-tree',
      restored: true,
      rollbackInvoked: false,
      restoredVersion: current.version,
      currentVersion: current.version,
      version: typeof tx.newVersion === 'string' ? tx.newVersion : tx.newInstallId,
      channel: typeof tx.newChannel === 'string' ? tx.newChannel : null,
      executed: true,
      ...leaseReleaseDiagnostics(leaseRelease),
    };
  }

  if (platform !== 'win32') {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'unsupported-platform',
      detail: '未决更新事务只能在 Windows 上通过 rollback.ps1 恢复',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  const sourceRollback = path.join(path.resolve(tx.sourcePackage), scriptFile('rollback'));
  const savedRollback = recoveryRollbackFileOf(updateRoot);
  const rollbackScript = isRegularFile(sourceRollback) ? sourceRollback : savedRollback;
  if (!isRegularFile(rollbackScript)) {
    handoffRecoveryLease('recovering');
    return {
      ok: false,
      status: 'rollback-failed',
      reason: 'update-rollback-script-missing',
      restored: false,
      rollbackInvoked: false,
      executed: false,
    };
  }
  let marked = false;
  let markError = null;
  try {
    marked = markUpdateActivityLease(
      leasePaths,
      'rolling-back',
      { newInstallId: tx.newInstallId, oldInstallId: tx.oldInstallId },
      { ownerId: leaseOwnerId },
    );
  } catch (error) {
    markError = error;
    marked = false;
  }
  if (!marked) {
    if (markError !== null) {
      const currentLease = readUpdateActivityLease(leasePaths);
      if (currentLease.active && currentLease.record !== null && currentLease.record.ownerId === leaseOwnerId) {
        handoffRecoveryLease(currentLease.record.state);
        return {
          ok: true,
          status: 'deferred',
          reason: 'update-lease-write-failed',
          detail: markError?.message ?? String(markError),
          recovered: false,
          pendingRecovery: true,
          executed: false,
        };
      }
    }
    return {
      ok: true,
      status: 'deferred',
      reason: 'update-lease-lost',
      recovered: false,
      pendingRecovery: true,
      executed: false,
    };
  }
  let rollbackInvoked = false;
  try {
    rollbackInvoked = true;
    runScriptResult(runPowerShell, {
      script: rollbackScript,
      args: ['-Target', resolvedInstall, '-Transaction', txPath],
      timeoutMs,
    });
    const restored = readInstallState(resolvedInstall);
    if (tx.oldInstallId !== '' && !sameInstallId(restored.installId, tx.oldInstallId)) {
      fail('rollback-failed', '事务恢复后 installId 未回到旧安装');
    }
    if (typeof tx.oldVersion === 'string' && tx.oldVersion !== '' && restored.version !== tx.oldVersion) {
      fail('rollback-failed', '事务恢复后版本未回到旧安装');
    }
    if (!isUpdateActivityLeaseOwnedBy(leasePaths, leaseOwnerId)) {
      return {
        ok: true,
        status: 'deferred',
        reason: 'update-lease-lost',
        recovered: false,
        pendingRecovery: true,
        executed: false,
      };
    }
    removeTransaction(updateRoot);
    const leaseRelease = releaseCompletedLeaseOrHandoff(leasePaths, leaseOwnerId, leaseIdentity);
    return {
      ok: false,
      status: 'rolled-back',
      recovered: true,
      reason: 'update-transaction-recovered',
      rollbackInvoked,
      restored: true,
      restoredVersion: restored.version,
      currentVersion: restored.version,
      version: typeof tx.newVersion === 'string' ? tx.newVersion : tx.newInstallId,
      channel: typeof tx.newChannel === 'string' ? tx.newChannel : null,
      installDir: resolvedInstall,
      installId: restored.installId,
      executed: true,
      ...leaseReleaseDiagnostics(leaseRelease),
    };
  } catch (error) {
    handoffRecoveryLease('rolling-back');
    return {
      ok: false,
      status: 'rollback-failed',
      recovered: true,
      reason: 'rollback-failed',
      failure: 'update-transaction-recovery-failed',
      detail: error?.message ?? String(error),
      rollbackInvoked,
      restored: false,
      currentVersion: typeof tx.oldVersion === 'string' ? tx.oldVersion : null,
      version: typeof tx.newVersion === 'string' ? tx.newVersion : null,
      channel: typeof tx.newChannel === 'string' ? tx.newChannel : null,
      executed: true,
    };
  }
}

function defaultRunPowerShell({ script, args, timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS }) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const bundled = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const program = existsSync(bundled) ? bundled : 'powershell.exe';
  return spawnSync(program, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: process.env,
  });
}

function runScriptResult(runPowerShell, { script, args, timeoutMs }) {
  let result;
  try {
    result = runPowerShell({ script, args, timeoutMs });
  } catch (error) {
    fail('script-run-failed', `脚本启动失败：${error?.message ?? error}`);
  }
  if (!result || result.status !== 0) {
    const stderr = String(result?.stderr ?? '').trim();
    const stdout = String(result?.stdout ?? '').trim();
    fail('script-run-failed', `脚本退出码 ${result?.status ?? 'null'}：${(stderr || stdout).slice(0, 500)}`);
  }
  let output;
  try {
    output = parseJsonOutput(result.stdout);
  } catch (error) {
    fail('script-run-failed', `脚本输出不是有效 JSON：${error.message}`);
  }
  if (!output || output.ok !== true) {
    fail('script-run-failed', '脚本报告失败');
  }
  return output;
}

function verifyPostInstall(installDir, manifest, before) {
  const state = readInstallState(installDir);
  const allowedVersions = packageVersionsForManifest(manifest);
  if (!allowedVersions.includes(state.version) || !allowedVersions.includes(state.manifestVersion)) {
    fail(
      'post-install-verification-failed',
      `安装后版本不一致：${state.version}/${state.manifestVersion} 不在 ${allowedVersions.join('/')} 内`,
    );
  }
  if (state.installId === before.installId) {
    fail('post-install-verification-failed', '安装后 installId 未更新');
  }
  if (state.backup === null || !isDirectory(state.backup)) {
    fail('post-install-verification-failed', '安装后缺少可回滚的上一版本备份');
  }
  const treeRelease = loadInstalledReleaseFromTree(installDir, state.installId);
  if (treeRelease === null) {
    fail('post-install-verification-failed', '安装树内缺少精确发布元数据 update-release.json');
  }
  if (treeRelease.version !== manifest.version
    || treeRelease.channel !== manifest.channel
    || treeRelease.sourceSha !== String(manifest.sourceSha).toLowerCase()) {
    fail(
      'post-install-verification-failed',
      `安装树发布元数据不一致：${treeRelease.version}/${treeRelease.channel} != ${manifest.version}/${manifest.channel}`,
    );
  }
  return { ...state, treeRelease };
}

/**
 * 执行已暂存更新：idle !== true 时只返回 deferred；执行前重新验签/校验资产与发布包，
 * 复用现有 `install.ps1 -Force -NoShortcuts`；安装失败或装后校验失败时调用 `rollback.ps1`。
 */
export async function applyStagedUpdate({
  config,
  installDir,
  idle = false,
  channel = null,
  runPowerShell = defaultRunPowerShell,
  hooks = {},
  platform = process.platform,
  timeoutMs = DEFAULT_INSTALL_TIMEOUT_MS,
} = {}) {
  let updateRoot;
  try {
    updateRoot = updateRootOf(config);
  } catch (error) {
    return { ok: true, status: 'unavailable', reason: error?.code ?? 'invalid-update-config', executed: false };
  }
  const operationId = randomUUID();
  let finalResult = null;
  let initialStatusDigest = null;
  let initialStatusWriteFailed = false;
  let initialStatusBaseline = null;
  let attemptedStatusDigest = null;
  let initialStatusOutcome = null;
  const finish = (result) => {
    finalResult = result;
    const statusWrite = writeStatus(updateRoot, result, { operationId });
    initialStatusOutcome = statusWrite;
    initialStatusBaseline = statusWrite.baseline ?? null;
    attemptedStatusDigest = typeof statusWrite.attemptedDigest === 'string' ? statusWrite.attemptedDigest : null;
    initialStatusDigest = statusWrite.written === true ? statusWrite.digest : null;
    initialStatusWriteFailed = statusWrite.written !== true;
    return result;
  };
  const unavailable = (reason, extra = {}) => finish({
    ok: true,
    status: 'unavailable',
    reason,
    channel: config?.channel ?? DEFAULT_CHANNEL,
    executed: false,
    ...extra,
  });
  const rejected = (reason, extra = {}) => finish({
    ok: false,
    status: 'rejected',
    reason,
    channel: config?.channel ?? DEFAULT_CHANNEL,
    executed: false,
    ...extra,
  });

  let extractDir = null;
  let stageName = null;
  let packageRoot = null;
  let leasePaths = null;
  let leaseOwnerId = null;
  let leaseIdentity = null;
  let leaseHeld = false;
  let keepLease = false;
  try {
    try {
      const recovered = await recoverPendingUpdate({
        updateRoot,
        installDir,
        runPowerShell,
        platform,
        timeoutMs,
      });
      if (recovered !== null) return finish(recovered);
    } catch (error) {
      return finish({
        ok: false,
        status: 'rollback-failed',
        reason: error?.code ?? 'update-recovery-failed',
        detail: error?.message ?? String(error),
        restored: false,
        rollbackInvoked: false,
        executed: false,
      });
    }
    if (!config || typeof config.publicKey !== 'string' || config.publicKey.trim() === '') {
      return unavailable('trusted-public-key-missing');
    }
    let publicKey;
    try {
      publicKey = parseTrustedPublicKey(config.publicKey);
    } catch (error) {
      return unavailable(error?.code ?? 'trusted-public-key-invalid', { detail: error.message });
    }
    const stagedPath = path.join(updateRoot, STAGED_FILE_NAME);
    if (!isRegularFile(stagedPath)) {
      return finish({ ok: true, status: 'nothing-staged', executed: false });
    }
    let stagedMeta;
    try {
      stagedMeta = readJsonFile(stagedPath);
    } catch (error) {
      return rejected('staged-update-invalid', { detail: error.message });
    }
    if (stagedMeta === null || typeof stagedMeta !== 'object' || stagedMeta.schemaVersion !== 1
      || typeof stagedMeta.stageDir !== 'string' || !STAGE_DIR_RE.test(stagedMeta.stageDir)) {
      return rejected('staged-update-invalid');
    }
    stageName = stagedMeta.stageDir;
    let expectedChannel;
    try {
      expectedChannel = resolveChannel(channel ?? config.channel);
    } catch (error) {
      return rejected(error?.code ?? 'channel-invalid');
    }

    // 安全空闲门：调用方未明确声明当前空闲时只延后，不执行任何脚本。
    if (idle !== true) {
      return finish({
        ok: true,
        status: 'deferred',
        reason: 'deferred-activity-busy',
        version: typeof stagedMeta.version === 'string' ? stagedMeta.version : null,
        channel: stagedMeta.channel ?? expectedChannel,
        executed: false,
      });
    }

    const stageDir = path.resolve(updateRoot, stageName);
    if (!stageDir.startsWith(`${path.resolve(updateRoot)}${path.sep}`) || !isDirectory(stageDir)) {
      return rejected('staged-update-invalid');
    }
    const manifestPath = path.join(stageDir, MANIFEST_FILE);
    const signaturePath = path.join(stageDir, SIGNATURE_FILE);
    const assetPath = path.join(stageDir, ASSET_FILE);
    if (!isRegularFile(manifestPath) || !isRegularFile(signaturePath) || !isRegularFile(assetPath)) {
      return rejected('staged-update-invalid');
    }
    const manifestBytes = readFileSync(manifestPath);
    const signatureBytes = readFileSync(signaturePath);
    const assetBytes = readFileSync(assetPath);

    let manifest;
    let asset;
    try {
      manifest = parseSignedReleaseManifest(manifestBytes, signatureBytes, publicKey, { expectedChannel });
      asset = selectWindowsAsset(manifest);
      if (stagedMeta.version !== manifest.version
        || stagedMeta.channel !== manifest.channel
        || stagedMeta.sourceSha !== manifest.sourceSha
        || stagedMeta.asset?.name !== asset.name
        || String(stagedMeta.asset?.sha256 ?? '').toLowerCase() !== asset.sha256
        || stagedMeta.manifestSha256 !== sha256Hex(manifestBytes)) {
        return rejected('staged-update-mismatch');
      }
    } catch (error) {
      if (error instanceof UpdateError) return rejected(error.code);
      return rejected('staged-update-invalid', { detail: error?.message ?? String(error) });
    }
    if (sha256Hex(assetBytes) !== asset.sha256) {
      return rejected('asset-sha256-mismatch', { asset: asset.name });
    }
    if (!verifyEd25519Signature(publicKey, assetBytes, asset.signature)) {
      return rejected('asset-signature-invalid', { asset: asset.name });
    }

    extractDir = mkdtempSync(path.join(stageDir, 'extract-'));
    try {
      extractZip(assetBytes, extractDir, { maxAssetBytes: MAX_ASSET_BYTES });
      packageRoot = findPackageRoot(extractDir);
      validateStageFiles(packageRoot, manifest);
    } catch (error) {
      if (error instanceof UpdateError) return rejected(error.code);
      return rejected('package-invalid', { detail: error?.message ?? String(error) });
    }

    let before;
    try {
      before = readInstallState(installDir);
    } catch (error) {
      if (error instanceof UpdateError) return rejected(error.code);
      return rejected('install-not-managed', { detail: error?.message ?? String(error) });
    }
    const currentRelease = currentReleaseInfo(updateRoot, before.installDir, before.version);
    let installedOrder;
    try {
      // compareReleaseVersions(manifest,current) > 0 = manifest 更新；这里反过来看已安装版本。
      installedOrder = -compareReleaseVersions(manifest, {
        version: currentRelease.version,
        channel: currentRelease.channel,
      });
    } catch (error) {
      return rejected('install-not-managed', { detail: error?.message ?? String(error) });
    }
    if (installedOrder > 0) {
      return rejected('downgrade-refused', { currentVersion: currentRelease.version, version: manifest.version });
    }
    if (installedOrder === 0) {
      return finish({
        ok: true,
        status: 'up-to-date',
        currentVersion: currentRelease.version,
        version: manifest.version,
        channel: manifest.channel,
        executed: false,
      });
    }
    if (platform !== 'win32') {
      return rejected('unsupported-platform', { platform });
    }

    const installScript = path.join(packageRoot, scriptFile('install'));
    const rollbackScript = path.join(packageRoot, scriptFile('rollback'));
    const txPath = transactionFileOf(updateRoot);
    const recoveryRollback = recoveryRollbackFileOf(updateRoot);
    leasePaths = leasePathsOf(updateRoot);
    const lease = acquireUpdateActivityLease(leasePaths, {
      state: 'applying',
      target: before.installDir,
      oldInstallId: before.installId,
      version: manifest.version,
      channel: manifest.channel,
      sourceSha: manifest.sourceSha,
    });
    if (lease.ok !== true) {
      if (lease.reason === 'host-operation-in-progress') {
        return finish({
          ok: true,
          status: 'deferred',
          reason: 'host-operation-in-progress',
          version: manifest.version,
          channel: manifest.channel,
          executed: false,
        });
      }
      return finish({
        ok: false,
        status: 'rejected',
        reason: lease.reason === 'update-in-progress' ? 'update-in-progress' : 'update-lease-unavailable',
        detail: lease.reason ?? 'update-lease-unavailable',
        version: manifest.version,
        channel: manifest.channel,
        executed: false,
      });
    }
    leaseHeld = true;
    leaseOwnerId = lease.ownerId;
    leaseIdentity = {
      ownerId: lease.ownerId,
      pid: typeof lease.record?.pid === 'number' ? lease.record.pid : process.pid,
      target: typeof lease.record?.target === 'string' ? lease.record.target : before.installDir,
      startedAt: typeof lease.record?.startedAt === 'string' ? lease.record.startedAt : null,
    };
    try {
      copyFileSync(rollbackScript, recoveryRollback);
    } catch (error) {
      return finish({
        ok: false,
        status: 'rejected',
        reason: 'update-rollback-persist-failed',
        detail: error?.message ?? String(error),
        executed: false,
      });
    }
    let installFailure = null;
    let installOutput = null;
    try {
      installOutput = runScriptResult(runPowerShell, {
        script: installScript,
        args: [
          '-Target', before.installDir,
          '-Force',
          '-NoShortcuts',
          '-Transaction', txPath,
          '-ReleaseVersion', manifest.version,
          '-ReleaseChannel', manifest.channel,
          '-SourceSha', manifest.sourceSha,
        ],
        timeoutMs,
      });
      if (typeof hooks?.afterInstall === 'function') {
        hooks.afterInstall({ installDir: before.installDir, manifest, installOutput, packageRoot, transaction: txPath });
      }
      verifyPostInstall(before.installDir, manifest, before);
    } catch (error) {
      installFailure = error;
    }

    if (installFailure !== null) {
      const current = tryReadInstallState(before.installDir);
      const needsRollback = current === null
        || current.installId !== before.installId
        || current.version !== before.version;
      let rollbackInvoked = false;
      let restored = false;
      let rollbackFailure = null;
      if (needsRollback) {
        let marked = false;
        let markError = null;
        if (leasePaths !== null && leaseOwnerId !== null) {
          try {
            marked = markUpdateActivityLease(
              leasePaths,
              'rolling-back',
              { target: before.installDir },
              { ownerId: leaseOwnerId },
            );
          } catch (error) {
            markError = error;
            marked = false;
          }
        }
        if (!marked) {
          // 未确认仍持有租约（失主或租约写失败）前，不得执行回滚或删除事务/暂存。
          keepLease = true;
          let abortReason = 'update-lease-lost';
          let abortDetail = installFailure?.message ?? String(installFailure);
          if (markError !== null && leasePaths !== null && leaseOwnerId !== null) {
            const currentLease = readUpdateActivityLease(leasePaths);
            if (currentLease.active && currentLease.record !== null && currentLease.record.ownerId === leaseOwnerId) {
              abortReason = 'update-lease-write-failed';
              abortDetail = `${abortDetail} / ${markError?.message ?? markError}`;
              try {
                handoffUpdateActivityLease(
                  leasePaths,
                  currentLease.record.state,
                  { target: before.installDir },
                  { ownerId: leaseOwnerId },
                );
              } catch { /* keep lease */ }
            }
          }
          return finish({
            ok: false,
            status: 'rollback-failed',
            reason: abortReason,
            failure: installFailure?.code ?? 'install-failed',
            detail: abortDetail,
            rollbackInvoked: false,
            restored: false,
            currentVersion: before.version,
            version: manifest.version,
            channel: manifest.channel,
            executed: true,
          });
        }
        try {
          rollbackInvoked = true;
          const rollbackArgs = ['-Target', before.installDir];
          if (isRegularFile(txPath)) rollbackArgs.push('-Transaction', txPath);
          runScriptResult(runPowerShell, {
            script: rollbackScript,
            args: rollbackArgs,
            timeoutMs,
          });
          const restoredState = readInstallState(before.installDir);
          if (restoredState.installId !== before.installId || restoredState.version !== before.version) {
            fail('rollback-failed', '回滚后安装状态未恢复为上一版本');
          }
          restored = true;
        } catch (error) {
          rollbackFailure = error;
        }
      } else {
        // install.ps1 在失败路径已自行把旧树恢复到 target（现有脚本边界），当前版本保持完整。
        restored = true;
      }
      if (rollbackFailure !== null) {
        // 回滚未完成时保留事务与租约，阻止新硬件操作，并在仍持有时标记交接供下次恢复入口接管。
        keepLease = true;
        if (leasePaths !== null && leaseOwnerId !== null) {
          try {
            handoffUpdateActivityLease(
              leasePaths,
              'rolling-back',
              { target: before.installDir },
              { ownerId: leaseOwnerId },
            );
          } catch { /* keep lease */ }
        }
        return finish({
          ok: false,
          status: 'rollback-failed',
          reason: 'rollback-failed',
          failure: installFailure?.code ?? 'install-failed',
          detail: `${installFailure?.message ?? installFailure} / ${rollbackFailure?.message ?? rollbackFailure}`,
          rollbackInvoked,
          restored: false,
          currentVersion: before.version,
          version: manifest.version,
          channel: manifest.channel,
          executed: true,
        });
      }
      if (leasePaths !== null && leaseOwnerId !== null && !isUpdateActivityLeaseOwnedBy(leasePaths, leaseOwnerId)) {
        keepLease = true;
        return finish({
          ok: false,
          status: 'rollback-failed',
          reason: 'update-lease-lost',
          failure: installFailure?.code ?? 'install-failed',
          detail: installFailure?.message ?? String(installFailure),
          rollbackInvoked,
          restored: false,
          currentVersion: before.version,
          version: manifest.version,
          channel: manifest.channel,
          executed: true,
        });
      }
      removeTransaction(updateRoot);
      removeStage(updateRoot, stageName);
      return finish({
        ok: false,
        status: 'rolled-back',
        reason: installFailure?.code ?? 'install-failed',
        detail: installFailure?.message ?? String(installFailure),
        rollbackInvoked,
        restored: true,
        restoredVersion: before.version,
        currentVersion: before.version,
        version: manifest.version,
        channel: manifest.channel,
        executed: true,
      });
    }

    const after = verifyPostInstall(before.installDir, manifest, before);
    if (leasePaths !== null && leaseOwnerId !== null && !isUpdateActivityLeaseOwnedBy(leasePaths, leaseOwnerId)) {
      keepLease = true;
      return finish({
        ok: false,
        status: 'rollback-failed',
        reason: 'update-lease-lost',
        rollbackInvoked: false,
        restored: false,
        currentVersion: before.version,
        version: manifest.version,
        channel: manifest.channel,
        executed: true,
      });
    }
    const mirror = writeInstalledReleaseRecord(updateRoot, {
      schemaVersion: 1,
      version: after.treeRelease.version,
      channel: after.treeRelease.channel,
      sourceSha: after.treeRelease.sourceSha,
      installId: after.installId,
      installedAt: new Date().toISOString(),
    });
    removeTransaction(updateRoot);
    removeStage(updateRoot, stageName);
    return finish({
      ok: true,
      status: 'applied',
      version: manifest.version,
      previousVersion: currentRelease.version,
      currentVersion: manifest.version,
      channel: manifest.channel,
      sourceSha: manifest.sourceSha,
      installDir: before.installDir,
      installId: after.installId,
      backup: after.backup,
      rollbackInvoked: false,
      restartRequired: true,
      recordPersisted: true,
      mirrorPersisted: mirror.ok,
      ...(mirror.ok ? {} : { warning: 'release-record-mirror-failed' }),
      executed: true,
    });
  } catch (error) {
    if (error instanceof UpdateError) {
      if (error.code.startsWith('trusted-public-key')) return unavailable(error.code, { detail: error.message });
      return rejected(error.code, { detail: error.message });
    }
    return rejected('update-apply-failed', { detail: error?.message ?? String(error) });
  } finally {
    let supplementStatusOutcome = null;
    let supplementHadLeaseDiagnostics = false;
    if (leaseHeld && !keepLease && leasePaths !== null && leaseOwnerId !== null) {
      const leaseRelease = releaseCompletedLeaseOrHandoff(leasePaths, leaseOwnerId, leaseIdentity);
      leaseHeld = false;
      if (finalResult !== null) {
        Object.assign(finalResult, leaseReleaseDiagnostics(leaseRelease));
        supplementStatusOutcome = writeStatus(updateRoot, finalResult, {
          operationId,
          onlyIfOperation: operationId,
          expectedDigest: initialStatusWriteFailed ? attemptedStatusDigest : initialStatusDigest,
          baseline: initialStatusBaseline,
          repairInitialWrite: initialStatusWriteFailed,
        });
        supplementHadLeaseDiagnostics = true;
      }
    } else if (initialStatusWriteFailed && finalResult !== null) {
      supplementStatusOutcome = writeStatus(updateRoot, finalResult, {
        operationId,
        onlyIfOperation: operationId,
        expectedDigest: attemptedStatusDigest,
        baseline: initialStatusBaseline,
        repairInitialWrite: true,
      });
    }
    if (finalResult !== null) {
      const initialError = initialStatusOutcome?.failed === true
        ? (initialStatusOutcome.errorCode ?? 'status-write-failed')
        : null;
      const supplement = supplementStatusOutcome;
      const supplementSkipped = supplement?.skipped === true;
      const supplementSkipReason = supplementSkipped ? (supplement.skipReason ?? 'status-skip') : null;
      const supplementError = supplement?.failed === true
        ? (supplement.errorCode ?? 'status-write-failed')
        : null;
      // 业务终态由首次落盘或失败后的修复写入确认；含 lease 诊断的补写单独报告。
      const businessPersisted = initialStatusWriteFailed
        ? supplement?.written === true
        : true;
      finalResult.statusPersisted = businessPersisted;
      if (initialStatusWriteFailed) {
        // 即使修复成功或后续被后继保护跳过，也保留首次写失败的根因错误码。
        finalResult.statusInitialWriteError = initialError
          ?? initialStatusOutcome?.skipReason
          ?? 'status-write-failed';
      }
      if (supplementHadLeaseDiagnostics) {
        finalResult.statusSupplementPersisted = supplement?.written === true;
      }
      if (!businessPersisted) {
        finalResult.statusWriteError = initialError
          ?? supplementError
          ?? 'status-write-failed';
        if (supplementSkipReason !== null) finalResult.statusSkipReason = supplementSkipReason;
        if (supplementError !== null && supplementError !== finalResult.statusWriteError) {
          finalResult.statusSupplementWriteError = supplementError;
        }
      } else if (supplement !== null && supplement.written !== true) {
        if (supplementSkipReason !== null) finalResult.statusSkipReason = supplementSkipReason;
        if (supplementError !== null) {
          finalResult.statusWriteError = supplementError;
          finalResult.statusSupplementWriteError = supplementError;
        }
      }
    }
    if (extractDir !== null) {
      try {
        rmSync(extractDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}
