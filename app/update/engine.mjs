import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveStorageRoot } from '../../host/storage-paths.js';
import { extractZip, findPackageRoot } from './archive.mjs';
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

function writeFileAtomic(filePath, content) {
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content);
  try {
    renameSync(temp, filePath);
  } catch (error) {
    try { unlinkSync(temp); } catch { /* ignore */ }
    throw error;
  }
}

function writeStatus(updateRoot, result) {
  try {
    mkdirSync(updateRoot, { recursive: true });
    const text = `${JSON.stringify({ ...result, recordedAt: new Date().toISOString() }, null, 2)}\n`;
    writeFileAtomic(path.join(updateRoot, STATUS_FILE_NAME), text);
  } catch {
    // 状态报告是诊断信息，写失败不得变成执行更新的理由。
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

function isDirectory(filePath) {
  try {
    return statSync(filePath).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析更新配置：`<storageRoot>/update/config.json`（或 `SKYLIGHT_UPDATE_CONFIG`）为底，
 * 环境变量 `SKYLIGHT_UPDATE_FEED_URL` / `SKYLIGHT_UPDATE_PUBLIC_KEY` /
 * `SKYLIGHT_UPDATE_CHANNEL` 覆盖；`SKYLIGHT_UPDATE_TEST_MODE=1` 仅允许本机回环 HTTP
 * 假发布源，配置文件自身不能开启测试模式。
 */
export function loadUpdateConfig({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  configPath = null,
  storageRoot = null,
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
    try {
      const parsed = readJsonFile(source);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        fail('invalid-update-config', '更新配置文件必须是 JSON 对象');
      }
      fileConfig = parsed;
    } catch (error) {
      if (error instanceof UpdateError) throw error;
      fail('invalid-update-config', `更新配置文件解析失败：${error.message}`);
    }
  }

  const pick = (envValue, fileValue, fallback) => {
    if (typeof envValue === 'string' && envValue.trim() !== '') return envValue.trim();
    if (fileValue !== undefined && fileValue !== null) return fileValue;
    return fallback;
  };
  const feedUrl = pick(env?.SKYLIGHT_UPDATE_FEED_URL, fileConfig.feedUrl, '');
  const publicKey = pick(env?.SKYLIGHT_UPDATE_PUBLIC_KEY, fileConfig.publicKey, '');
  if (typeof feedUrl !== 'string' || typeof publicKey !== 'string') {
    fail('invalid-update-config', 'feedUrl/publicKey 必须是字符串');
  }
  const channel = resolveChannel(pick(env?.SKYLIGHT_UPDATE_CHANNEL, fileConfig.channel, DEFAULT_CHANNEL));
  const testMode = env?.SKYLIGHT_UPDATE_TEST_MODE === '1';
  return {
    storageRoot: root,
    updateRoot,
    configPath: source,
    feedUrl: feedUrl.trim(),
    publicKey: publicKey.trim(),
    channel,
    testMode,
  };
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
  } catch {
    // 记录只用于区分同基础版本的 nightly 顺序；写失败不得把成功安装改判为失败。
  }
}

function currentReleaseInfo(updateRoot, installDir, baseVersion) {
  const installId = tryReadInstallId(installDir);
  const recorded = loadInstalledReleaseRecord(updateRoot, installId);
  if (recorded !== null) {
    return { version: recorded.version, channel: recorded.channel, installId, baseVersion };
  }
  return { version: baseVersion, channel: null, installId, baseVersion };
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
      if (result.status !== 'ready') clearStaged(updateRoot);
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
  return state;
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
  const finish = (result) => {
    writeStatus(updateRoot, result);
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
  try {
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
    let installFailure = null;
    let installOutput = null;
    try {
      installOutput = runScriptResult(runPowerShell, {
        script: installScript,
        args: ['-Target', before.installDir, '-Force', '-NoShortcuts'],
        timeoutMs,
      });
      if (typeof hooks?.afterInstall === 'function') {
        hooks.afterInstall({ installDir: before.installDir, manifest, installOutput, packageRoot });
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
        try {
          rollbackInvoked = true;
          runScriptResult(runPowerShell, {
            script: rollbackScript,
            args: ['-Target', before.installDir],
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
    writeInstalledReleaseRecord(updateRoot, {
      schemaVersion: 1,
      version: manifest.version,
      channel: manifest.channel,
      sourceSha: manifest.sourceSha,
      installId: after.installId,
      installedAt: new Date().toISOString(),
    });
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
      executed: true,
    });
  } catch (error) {
    if (error instanceof UpdateError) {
      if (error.code.startsWith('trusted-public-key')) return unavailable(error.code, { detail: error.message });
      return rejected(error.code, { detail: error.message });
    }
    return rejected('update-apply-failed', { detail: error?.message ?? String(error) });
  } finally {
    if (extractDir !== null) {
      try {
        rmSync(extractDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}

