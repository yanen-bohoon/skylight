#!/usr/bin/env node
/**
 * 明窗自动交付：Nightly 预发布与正式版 GitHub Release。
 *
 * 约束：
 * - 复用 main-push-ci 对同一提交的全绿 CI 产物，并由 validate-release-package.mjs 校验；
 * - pull_request 只做本地验证，不查询/写入 GitHub、不发布；
 * - stable 只接受 vX.Y.Z 标签，标签必须指向 main 且同 SHA 的 main-push-ci 全绿；
 * - nightly 每日仅在 main 相对最近一次 nightly 变更后发布；
 * - 公开附件严格白名单；同名 Release/附件已存在时拒绝覆盖；
 * - 可信 Ed25519 私钥/公钥缺一不可，清单与每个资产均签名，另生成 SHA256SUMS.txt；
 * - 正式清单契约：release-manifest.json（schemaVersion=1, version, sourceSha,
 *   channel, notes, assets:[{name,sha256,signature}]），签名文件为
 *   release-manifest.json.sig（原始 64 字节 Ed25519 分离签名，对清单精确字节签名）；
 * - `sign-without-publish` 是受保护环境中的生产签名入口：默认严格要求
 *   expectedSha/channel/tag/runId/runAttempt/fingerprint、sourceCi 与未过期 verifiedAt；
 *   仅显式 `--rehearsal` 允许一次性测试密钥演练省略来源绑定；两种模式都只在 `--bundle`
 *   内签名并输出四件资产，不查询也不写入 GitHub；密钥只经环境变量传入。
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';

import {
  buildRunListArgs,
  fetchReleasePackage,
  parseArtifactAttempt,
  selectSuccessfulRun,
} from './fetch-release-package.mjs';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const RELEASE_WORKFLOW_FILE = 'release-automation.yml';
export const MAIN_WORKFLOW_FILE = 'main-push-ci.yml';
export const MAIN_BRANCH = 'main';
export const VALIDATOR_SCRIPT = 'scripts/ci/validate-release-package.mjs';
export const WORKFLOW_DISPATCH_REF = `refs/heads/${MAIN_BRANCH}`;
export const WORKFLOW_DISPATCH_MAPPING = Object.freeze({
  event: 'workflow_dispatch',
  ref: WORKFLOW_DISPATCH_REF,
  channel: 'nightly',
  published: false,
  rehearsal: false,
  mode: 'sign-only',
});

export const MANIFEST_NAME = 'release-manifest.json';
export const MANIFEST_SIGNATURE_NAME = [MANIFEST_NAME, 'sig'].join('.');
export const CHECKSUMS_NAME = 'SHA256SUMS.txt';
export const METADATA_NAME = 'metadata.json';
export const BUNDLE_ARTIFACT_PREFIX = 'skylight-release-bundle-';

export const SHA_RE = /^[0-9a-f]{40}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const STABLE_TAG_RE = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const NIGHTLY_TAG_RE = /^nightly-(\d{8})-([0-9a-f]{40})$/;
export const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]*$/;
export const DATE_RE = /^\d{8}$/;
export const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const DEFAULT_SOURCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const EXPECTED_MAIN_CI_JOBS = Object.freeze([
  'node-product-regression',
  'repository-governance',
  'requirements-and-baseline',
  'resource-baseline',
  'rune-windows-release',
  'mcp-budget',
  'rune-cargo-test',
]);

export class ReleaseAutomationError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'ReleaseAutomationError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new ReleaseAutomationError(code, message, details);
}

function requireSha(value, label = 'SHA') {
  const sha = String(value ?? '').trim().toLowerCase();
  if (!SHA_RE.test(sha)) fail('INVALID_SHA', `${label} 必须是完整 40 位十六进制：${value ?? ''}`, { value });
  return sha;
}

function requireRepo(repo) {
  const value = String(repo ?? '').trim();
  if (!REPO_RE.test(value)) fail('INVALID_REPO', `仓库必须为 owner/name 形式：${repo ?? ''}`, { repo });
  return value;
}

function requireVersion(value, label = 'version') {
  const version = String(value ?? '').trim();
  if (!VERSION_RE.test(version)) fail('INVALID_VERSION', `${label} 非法：${value ?? ''}`, { value });
  return version;
}

function normalizeFingerprint(value, label = 'expectedFingerprint') {
  const fingerprint = String(value ?? '').trim().toLowerCase();
  if (!SHA256_RE.test(fingerprint)) {
    if (fingerprint === '') fail('EXPECTED_FINGERPRINT_MISSING', `${label} 不能为空（需要 SPKI SHA-256 公钥指纹）`, { label });
    fail('INVALID_FINGERPRINT', `${label} 必须是 64 位十六进制 SPKI SHA-256 指纹：${value ?? ''}`, { label, value });
  }
  return fingerprint;
}

function requirePositiveSafeInt(value, label) {
  const raw = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(raw)) {
    fail('INVALID_RUN', `${label} 必须是正整数：${value ?? ''}`, { label, value });
  }
  const number = Number(raw);
  if (!Number.isSafeInteger(number) || number < 1) {
    fail('INVALID_RUN', `${label} 必须是正整数：${value ?? ''}`, { label, value });
  }
  return number;
}

function requireRunId(value, label = 'runId') {
  const runId = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(runId)) {
    fail('INVALID_RUN', `${label} 必须为正整数数字字符串：${value ?? ''}`, { label, value });
  }
  return runId;
}

function resolveNowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = value instanceof Date
    ? value.getTime()
    : (typeof value === 'number' ? value : Date.parse(String(value ?? '')));
  if (!Number.isFinite(ms)) fail('INVALID_DATE', `now 非法：${String(value)}`);
  return ms;
}

function isIsoTimestampString(value) {
  return typeof value === 'string' && ISO_TIMESTAMP_RE.test(value) && Number.isFinite(Date.parse(value));
}

function requireIsoTimestamp(value, label, missingCode = 'INVALID_METADATA') {
  if (value === undefined || value === null) {
    fail(missingCode, `必须提供合法 ISO 时间字符串 ${label}，拒绝缺失`, { label });
  }
  if (typeof value !== 'string') {
    fail('INVALID_METADATA', `${label} 必须为合法 ISO 时间字符串，拒绝 ${typeof value} 隐式转换`, {
      label,
      valueType: typeof value,
    });
  }
  const text = value.trim();
  if (text === '') {
    fail('INVALID_METADATA', `${label} 必须为非空 ISO 时间字符串`, { label });
  }
  if (!isIsoTimestampString(text)) {
    fail('INVALID_METADATA', `${label} 必须为合法 ISO 时间字符串：${text}`, { label, value: text });
  }
  return text;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const entries = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${entries.join(',')}}`;
}

export function publicKeyFingerprint(publicKey) {
  let keyObj = publicKey;
  if (typeof publicKey === 'string' || Buffer.isBuffer(publicKey)) {
    keyObj = parseKeyMaterial(String(publicKey), 'public');
  }
  if (keyObj === null || typeof keyObj !== 'object' || keyObj.type !== 'public'
    || keyObj.asymmetricKeyType !== 'ed25519') {
    fail('SIGNING_PUBLIC_KEY_INVALID', '签名公钥必须是 Ed25519 公钥对象');
  }
  return sha256Hex(keyObj.export({ format: 'der', type: 'spki' }));
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(file) {
  return sha256Hex(readFileSync(file));
}

/* ── 标签与版本 ─────────────────────────────────────────────────────────── */

export function parseStableTag(tag) {
  const value = String(tag ?? '').trim();
  const match = STABLE_TAG_RE.exec(value);
  if (match === null) {
    fail('INVALID_TAG', `正式版标签必须为 vMAJOR.MINOR.PATCH（无前导零）：${tag ?? ''}`, { tag });
  }
  return {
    tag: value,
    version: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

export function formatUtcDate(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) fail('INVALID_DATE', `日期非法：${value}`, { value });
  return date.toISOString().slice(0, 10).replace(/-/g, '');
}

function requireDate(date) {
  const value = String(date ?? '').trim();
  if (!DATE_RE.test(value)) fail('INVALID_DATE', `日期必须为 YYYYMMDD：${date ?? ''}`, { date });
  return value;
}

export function nightlyVersion(packageVersion, date) {
  const base = requireVersion(packageVersion, 'packageVersion');
  const day = requireDate(date);
  return `${base}-nightly.${day}`;
}

export function nightlyTag(date, sha) {
  const day = requireDate(date);
  const sourceSha = requireSha(sha, 'sourceSha');
  return `nightly-${day}-${sourceSha}`;
}

export function parseNightlyTag(tag) {
  const value = String(tag ?? '').trim();
  const match = NIGHTLY_TAG_RE.exec(value);
  if (match === null) fail('INVALID_TAG', `nightly 标签格式非法：${tag ?? ''}`, { tag });
  return { tag: value, date: match[1], sourceSha: match[2] };
}

/* ── 附件白名单 ─────────────────────────────────────────────────────────── */

export function packageAssetName(version) {
  return `skylight-${requireVersion(version)}-windows-x64.zip`;
}

export function allowedPublicAssets(version) {
  return Object.freeze([
    packageAssetName(version),
    CHECKSUMS_NAME,
    MANIFEST_NAME,
    MANIFEST_SIGNATURE_NAME,
  ]);
}

function isSafeAssetName(name) {
  if (typeof name !== 'string' || name === '' || name.includes('\0')) return false;
  if (name.includes('/') || name.includes('\\') || name === '.' || name === '..') return false;
  return true;
}

export function assertAssetAllowlist(names, version, { exact = false } = {}) {
  if (!Array.isArray(names)) fail('ASSET_NOT_ALLOWED', '附件列表必须是数组', { names });
  const allowed = new Set(allowedPublicAssets(version));
  const seen = new Set();
  for (const name of names) {
    if (!isSafeAssetName(name)) fail('ASSET_NOT_ALLOWED', `附件名非法：${name ?? ''}`, { name });
    if (!allowed.has(name)) fail('ASSET_NOT_ALLOWED', `附件不在公开白名单内：${name}`, { name, allowed: [...allowed] });
    if (seen.has(name)) fail('DUPLICATE_ASSET_NAME', `附件名重复：${name}`, { name });
    seen.add(name);
  }
  if (exact) {
    for (const name of allowed) {
      if (!seen.has(name)) fail('ASSET_ALLOWLIST_INCOMPLETE', `缺少白名单附件：${name}`, { name, allowed: [...allowed] });
    }
  }
  return true;
}

/* ── GitHub Release 元数据 ──────────────────────────────────────────────── */

const ASSET_DIGEST_SHA256_RE = /^sha256:([0-9a-f]{64})$/;
const NORMALIZED_RELEASE = Symbol('normalizedRelease');

/**
 * 并发写入串行化边界说明：
 * - 同仓库同一 (event_name, ref) 的自动化运行由 workflow concurrency (cancel-in-progress: false) 串行化；
 * - GitHub Releases REST API 对 POST .../releases/{id}/assets 与 PATCH .../releases/{id}
 *   不提供条件 ETag/CAS 写锁，因此即使锁定 Release ID 并在每次写入与转正前重读，
 *   仍无法在协议层消除外部并发写入者在“重读→写入”间隙内的竞态；
 * - 有界恢复以单写者串行化为前提，并在转正后强制执行 verifyPublishedRelease 回读以捕获漂移。
 */
export const CONCURRENCY_SERIALIZATION_BOUNDARY = Object.freeze({
  workflowSerializedBy: 'release-automation-${github.event_name}-${github.ref} (cancel-in-progress: false)',
  remoteAtomicCasSupported: false,
  residualGap: 'Concurrent external mutations between pre-write GET and POST/PATCH cannot be prevented by GitHub Releases REST API without conditional write locks; post-publish readback detects drift.',
});

function isPositiveSafeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isValidAssetSize(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validateAssetEvidence(asset, expected = null, { requireEvidence = true } = {}) {
  const issues = [];
  const label = asset?.name ?? '(unknown)';
  if (requireEvidence || asset.state !== undefined) {
    if (typeof asset.state !== 'string' || asset.state !== 'uploaded') {
      issues.push(`附件 ${label} state=${String(asset.state)} (${typeof asset.state})，预期 uploaded`);
    }
  }
  if (requireEvidence || asset.size !== undefined) {
    if (!isValidAssetSize(asset.size)) {
      issues.push(`附件 ${label} size=${String(asset.size)} (${typeof asset.size}) 缺失或类型非法`);
    } else if (expected !== null && expected.size !== undefined && asset.size !== expected.size) {
      issues.push(`附件 ${label} size=${asset.size}，预期 ${expected.size}`);
    }
  }
  if (requireEvidence || asset.digest !== undefined) {
    if (typeof asset.digest !== 'string' || !ASSET_DIGEST_SHA256_RE.test(asset.digest)) {
      issues.push(`附件 ${label} digest=${String(asset.digest)} (${typeof asset.digest}) 缺失或非法`);
    } else if (expected !== null && expected.sha256 !== undefined) {
      const expectedDigest = `sha256:${String(expected.sha256).toLowerCase()}`;
      if (asset.digest !== expectedDigest) {
        issues.push(`附件 ${label} digest=${asset.digest}，预期 ${expectedDigest}`);
      }
    }
  }
  return issues;
}

export function normalizeReleaseRecord(release) {
  if (release === null || typeof release !== 'object' || Array.isArray(release)) return null;
  if (release[NORMALIZED_RELEASE] === true) return release;
  const rawTag = Object.hasOwn(release, 'tag_name') ? release.tag_name : release.tagName;
  const rawName = release.name;
  const rawPrerelease = Object.hasOwn(release, 'prerelease') ? release.prerelease : release.isPrerelease;
  const rawDraft = Object.hasOwn(release, 'draft') ? release.draft : release.isDraft;
  const hasTarget = Object.hasOwn(release, 'target_commitish') || Object.hasOwn(release, 'targetCommitish');
  const rawTarget = Object.hasOwn(release, 'target_commitish') ? release.target_commitish : release.targetCommitish;
  const hasUploadUrl = Object.hasOwn(release, 'upload_url') || Object.hasOwn(release, 'uploadUrl');
  const rawUploadUrl = Object.hasOwn(release, 'upload_url') ? release.upload_url : release.uploadUrl;
  const rawAssetsValid = Array.isArray(release.assets);
  const rawAssets = rawAssetsValid ? release.assets : [];
  let invalidAssetEntryCount = 0;
  const normalizedAssets = [];
  for (const asset of rawAssets) {
    if (asset === null || typeof asset !== 'object' || Array.isArray(asset) || typeof asset.name !== 'string') {
      invalidAssetEntryCount += 1;
      continue;
    }
    const entry = { name: asset.name };
    if (Object.hasOwn(asset, 'state')) {
      entry.state = typeof asset.state === 'string' ? asset.state.trim() : asset.state;
    }
    if (Object.hasOwn(asset, 'size')) {
      entry.size = asset.size;
    }
    if (Object.hasOwn(asset, 'digest')) {
      entry.digest = typeof asset.digest === 'string' ? asset.digest.trim().toLowerCase() : asset.digest;
    }
    normalizedAssets.push(entry);
  }
  const normalized = {
    id: Object.hasOwn(release, 'id') ? release.id : null,
    tagName: typeof rawTag === 'string' ? rawTag.trim() : '',
    rawTagValid: typeof rawTag === 'string' && rawTag.trim() !== '',
    targetCommitish: hasTarget
      ? (typeof rawTarget === 'string' ? rawTarget.trim() : rawTarget)
      : undefined,
    uploadUrl: hasUploadUrl
      ? (typeof rawUploadUrl === 'string' ? rawUploadUrl.trim() : rawUploadUrl)
      : undefined,
    name: typeof rawName === 'string' ? rawName.trim() : '',
    rawNameValid: typeof rawName === 'string',
    isPrerelease: Boolean(rawPrerelease),
    rawPrereleaseValid: typeof rawPrerelease === 'boolean',
    isDraft: Boolean(rawDraft),
    rawDraftValid: typeof rawDraft === 'boolean',
    publishedAt: String(release.published_at ?? release.publishedAt ?? release.created_at ?? release.createdAt ?? ''),
    rawAssetsValid,
    invalidAssetEntryCount,
    assets: normalizedAssets,
  };
  Object.defineProperty(normalized, NORMALIZED_RELEASE, { value: true });
  return normalized;
}

function inspectNightlyReleaseAssets(release) {
  const parsed = parseNightlyTag(release.tagName);
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const zipPattern = new RegExp(`^skylight-[0-9A-Za-z][0-9A-Za-z._-]*-nightly\\.${parsed.date}-windows-x64\\.zip$`);
  const seen = new Set();
  const unexpectedAssets = [];
  const duplicateAssets = [];
  const unreadyAssets = [];
  let zipCount = 0;
  for (const asset of assets) {
    if (!isSafeAssetName(asset.name)) {
      unexpectedAssets.push(asset.name);
      continue;
    }
    if (seen.has(asset.name)) {
      duplicateAssets.push(asset.name);
      continue;
    }
    seen.add(asset.name);
    const assetIssues = validateAssetEvidence(asset, null, { requireEvidence: false });
    if (assetIssues.length > 0) {
      unreadyAssets.push(...assetIssues);
    }
    if (zipPattern.test(asset.name)) {
      zipCount += 1;
      if (zipCount > 1) unexpectedAssets.push(asset.name);
    } else if (asset.name !== CHECKSUMS_NAME && asset.name !== MANIFEST_NAME && asset.name !== MANIFEST_SIGNATURE_NAME) {
      unexpectedAssets.push(asset.name);
    }
  }
  const missingAssets = [];
  if (zipCount === 0) missingAssets.push(`skylight-*-nightly.${parsed.date}-windows-x64.zip`);
  for (const required of [CHECKSUMS_NAME, MANIFEST_NAME, MANIFEST_SIGNATURE_NAME]) {
    if (!seen.has(required)) missingAssets.push(required);
  }
  const metadataValid = release.rawDraftValid !== false
    && release.rawPrereleaseValid !== false
    && release.rawAssetsValid !== false
    && (release.invalidAssetEntryCount ?? 0) === 0;
  const complete = metadataValid
    && release.isPrerelease
    && !release.isDraft
    && unexpectedAssets.length === 0
    && duplicateAssets.length === 0
    && unreadyAssets.length === 0
    && missingAssets.length === 0;
  return { complete, missingAssets, unexpectedAssets, duplicateAssets, unreadyAssets };
}

export function isCompleteNightlyRelease(release) {
  const normalized = release !== null && typeof release === 'object' && Object.hasOwn(release, 'tagName')
    ? release
    : normalizeReleaseRecord(release);
  if (normalized === null || !normalized.isPrerelease || normalized.isDraft) return false;
  if (!NIGHTLY_TAG_RE.test(normalized.tagName)) return false;
  return inspectNightlyReleaseAssets(normalized).complete;
}

export function normalizeReleaseList(raw) {
  let releases = raw;
  if (releases !== null && typeof releases === 'object' && !Array.isArray(releases)) {
    if (Array.isArray(releases.releases)) releases = releases.releases;
    else fail('INVALID_GH_OUTPUT', 'Release 列表不是数组', { rawType: typeof releases });
  }
  if (!Array.isArray(releases)) fail('INVALID_GH_OUTPUT', 'Release 列表不是数组', { rawType: typeof releases });
  if (releases.length > 0 && releases.every((item) => Array.isArray(item))) {
    releases = releases.flat(1);
  }
  const normalized = [];
  for (const item of releases) {
    const record = normalizeReleaseRecord(item);
    if (record !== null) normalized.push(record);
  }
  return normalized;
}

export function selectLatestNightlyRelease(releases) {
  const candidates = normalizeReleaseList(releases)
    .filter((release) => isCompleteNightlyRelease(release));
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.publishedAt) || 0;
    const rightTime = Date.parse(right.publishedAt) || 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return right.tagName.localeCompare(left.tagName);
  });
  const latest = candidates[0];
  const parsed = parseNightlyTag(latest.tagName);
  return {
    tag: latest.tagName,
    sourceSha: parsed.sourceSha,
    date: parsed.date,
    name: latest.name,
    publishedAt: latest.publishedAt,
  };
}

export function selectLatestStableRelease(releases, { excludeTag = null } = {}) {
  const candidates = normalizeReleaseList(releases)
    .filter((release) => !release.isPrerelease && !release.isDraft
      && STABLE_TAG_RE.test(release.tagName) && release.tagName !== excludeTag);
  if (candidates.length === 0) return null;
  candidates.sort((left, right) => {
    const leftTime = Date.parse(left.publishedAt) || 0;
    const rightTime = Date.parse(right.publishedAt) || 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return right.tagName.localeCompare(left.tagName);
  });
  return candidates[0];
}

export function nightlyChangeDecision({ mainSha, latestNightly }) {
  const sha = requireSha(mainSha, 'mainSha');
  if (latestNightly === null || latestNightly === undefined) {
    return { changed: true, previousSha: null, reason: 'NO_PREVIOUS_NIGHTLY' };
  }
  const previousSha = requireSha(latestNightly.sourceSha, 'latestNightly.sourceSha');
  if (previousSha === sha) {
    return { changed: false, previousSha, reason: 'NO_MAIN_CHANGES' };
  }
  return { changed: true, previousSha, reason: 'MAIN_CHANGED' };
}

export function findReleaseConflict(releases, { tag, name = null, payloadAssetNames = [] } = {}) {
  const normalized = normalizeReleaseList(releases);
  const payload = new Set(payloadAssetNames.filter((item) => typeof item === 'string' && item !== ''));
  for (const release of normalized) {
    if (release.tagName === tag) return { kind: 'tag', release, asset: null };
    if (name !== null && release.name === name) return { kind: 'name', release, asset: null };
    if (payload.size > 0) {
      for (const asset of release.assets) {
        if (payload.has(asset.name)) return { kind: 'asset', release, asset: asset.name };
      }
    }
  }
  return null;
}

export function assertNoConflictingRelease(releases, { tag, name = null, payloadAssetNames = [] } = {}) {
  const conflict = findReleaseConflict(releases, { tag, name, payloadAssetNames });
  if (conflict === null) return true;
  const release = conflict.release;
  if (conflict.kind === 'asset') {
    fail(
      'ASSET_ALREADY_EXISTS',
      `已存在同名公开附件 ${conflict.asset}（Release ${release.tagName}），拒绝覆盖`,
      { tag, name, conflict },
    );
  }
  fail(
    'RELEASE_ALREADY_EXISTS',
    `已存在同名 Release/标签（${conflict.kind}：${release.tagName} ${release.name}），拒绝覆盖`,
    { tag, name, conflict },
  );
}

export function planReleaseRecovery(releases, {
  tag,
  version,
  sourceSha,
  releaseName,
  prerelease,
  payloadAssetNames = null,
  expectedAssets = null,
  expectedReleaseId = null,
  repo = null,
} = {}) {
  const targetTag = requireTagName(tag);
  const targetVersion = requireVersion(version, 'version');
  const targetSha = requireSha(sourceSha, 'sourceSha');
  const targetName = String(releaseName ?? '').trim();
  if (targetName === '') fail('INVALID_ARGUMENT', 'planReleaseRecovery 需要非空 releaseName');
  const expectedPrerelease = Boolean(prerelease);
  const allowlist = allowedPublicAssets(targetVersion);
  const allowSet = new Set(allowlist);
  const payloadNames = Array.isArray(payloadAssetNames)
    ? payloadAssetNames
    : [packageAssetName(targetVersion)];

  const normalized = normalizeReleaseList(releases);
  const sameTag = normalized.filter((release) => release.tagName === targetTag);
  const others = normalized.filter((release) => release.tagName !== targetTag);
  assertNoConflictingRelease(others, {
    tag: targetTag,
    name: targetName,
    payloadAssetNames: payloadNames,
  });

  if (sameTag.length === 0) {
    if (expectedReleaseId !== null) {
      fail(
        'RELEASE_RECOVERY_REJECTED',
        `锁定草稿 Release ID=${expectedReleaseId}（${targetTag}）已不存在，拒绝写入`,
        {
          tag: targetTag,
          expectedReleaseId,
          releaseState: 'missing_locked_draft',
          recoveryAllowed: false,
        },
      );
    }
    return {
      mode: 'create',
      releaseId: null,
      existing: null,
      reusedAssets: [],
      missingAssets: [...allowlist],
    };
  }
  if (sameTag.length > 1) {
    fail(
      'RELEASE_RECOVERY_REJECTED',
      `标签 ${targetTag} 存在 ${sameTag.length} 个重复 Release，无法安全恢复，请人工清理`,
      { tag: targetTag, count: sameTag.length, releaseState: 'duplicate', recoveryAllowed: false },
    );
  }

  const existing = sameTag[0];
  const seenNames = new Set();
  const unexpectedAssets = [];
  const duplicateAssets = [];
  const unreadyAssets = [];
  for (const asset of existing.assets) {
    if (!isSafeAssetName(asset.name) || !allowSet.has(asset.name)) {
      unexpectedAssets.push(asset.name);
      continue;
    }
    if (seenNames.has(asset.name)) {
      duplicateAssets.push(asset.name);
      continue;
    }
    seenNames.add(asset.name);
    const nonStrictIssues = validateAssetEvidence(asset, null, { requireEvidence: false });
    if (nonStrictIssues.length > 0) {
      unreadyAssets.push(...nonStrictIssues);
    }
  }
  const missingAssets = allowlist.filter((name) => !seenNames.has(name));
  const nameMatches = existing.rawNameValid && existing.name === targetName;
  const prereleaseMatches = existing.rawPrereleaseValid && existing.isPrerelease === expectedPrerelease;

  if (!existing.isDraft) {
    if (nameMatches && prereleaseMatches
      && existing.rawDraftValid && existing.rawAssetsValid && existing.invalidAssetEntryCount === 0
      && unexpectedAssets.length === 0 && duplicateAssets.length === 0
      && unreadyAssets.length === 0 && missingAssets.length === 0) {
      fail(
        'RELEASE_ALREADY_EXISTS',
        `已存在完整发布的 Release（${existing.tagName} ${existing.name}），禁止覆盖`,
        {
          tag: targetTag,
          name: targetName,
          releaseState: 'complete',
          recoveryAllowed: false,
          expectedReleaseId,
          existing,
        },
      );
    }
    if (nameMatches && prereleaseMatches
      && existing.rawDraftValid && existing.rawAssetsValid && existing.invalidAssetEntryCount === 0
      && unexpectedAssets.length === 0 && duplicateAssets.length === 0
      && (missingAssets.length > 0 || unreadyAssets.length > 0)) {
      fail(
        'INCOMPLETE_PUBLISHED_RELEASE',
        `已存在未完成的公开 Release（${existing.tagName}），缺少附件或状态异常，禁止自动覆盖公开产物，请人工核查处理`,
        {
          tag: targetTag,
          name: targetName,
          releaseState: 'incomplete_published',
          recoveryAllowed: false,
          expectedReleaseId,
          missingAssets,
          unreadyAssets,
          existing,
        },
      );
    }
    fail(
      'RELEASE_ALREADY_EXISTS',
      `已存在同名 Release/标签（tag：${existing.tagName} ${existing.name}），拒绝覆盖`,
      {
        tag: targetTag,
        name: targetName,
        releaseState: 'conflict',
        recoveryAllowed: false,
        expectedReleaseId,
        existing,
        unexpectedAssets,
        duplicateAssets,
      },
    );
  }

  const issues = [];
  if (!isPositiveSafeInt(existing.id)) {
    issues.push(`草稿 Release id=${String(existing.id)} (${typeof existing.id}) 缺失或非法`);
  } else if (expectedReleaseId !== null && existing.id !== expectedReleaseId) {
    issues.push(`锁定草稿 Release ID=${expectedReleaseId} 已被替换为 ${existing.id}`);
  }
  if (!existing.rawDraftValid) issues.push('草稿 draft 字段类型非法');
  if (!existing.rawPrereleaseValid) issues.push('草稿 prerelease 字段类型非法');
  if (!existing.rawAssetsValid) issues.push('草稿 assets 字段不是数组');
  if (existing.invalidAssetEntryCount > 0) {
    issues.push(`草稿包含 ${existing.invalidAssetEntryCount} 个结构非法的附件条目`);
  }

  if (typeof existing.targetCommitish !== 'string' || existing.targetCommitish === '') {
    issues.push(`草稿缺少有效的 target_commitish（收到 ${String(existing.targetCommitish)}）`);
  } else if (existing.targetCommitish.toLowerCase() !== targetSha) {
    fail(
      'TAG_TARGET_MISMATCH',
      `草稿 Release ${targetTag} 的 target_commitish=${existing.targetCommitish} 与预期 ${targetSha} 不一致，拒绝恢复`,
      {
        phase: 'recovery-preflight',
        tag: targetTag,
        expectedSha: targetSha,
        observedSha: existing.targetCommitish,
        recoveryAllowed: false,
      },
    );
  }

  if (!nameMatches) issues.push(`name=${existing.name || '(empty)'} 预期 ${targetName}`);
  if (!prereleaseMatches) issues.push(`prerelease=${String(existing.isPrerelease)} 预期 ${expectedPrerelease}`);
  if (unexpectedAssets.length > 0) issues.push(`存在非白名单附件：${unexpectedAssets.join(',')}`);
  if (duplicateAssets.length > 0) issues.push(`存在重复附件：${duplicateAssets.join(',')}`);

  if (existing.uploadUrl !== undefined && isPositiveSafeInt(existing.id) && repo !== null) {
    try {
      buildAssetUploadUrl({
        repo: requireRepo(repo),
        releaseId: existing.id,
        uploadUrl: existing.uploadUrl,
        assetName: allowlist[0],
      });
    } catch (error) {
      issues.push(error.message);
    }
  }

  for (const asset of existing.assets) {
    if (!allowSet.has(asset.name)) continue;
    const expected = expectedAssets !== null && Object.hasOwn(expectedAssets, asset.name)
      ? expectedAssets[asset.name]
      : null;
    issues.push(...validateAssetEvidence(asset, expected, { requireEvidence: true }));
  }

  if (issues.length > 0) {
    fail(
      'RELEASE_RECOVERY_REJECTED',
      `草稿 Release ${targetTag} 不满足同一已验证版本的有界恢复条件，拒绝自动恢复（请人工清理）：${issues.join('；')}`,
      {
        tag: targetTag,
        expectedReleaseId,
        releaseId: existing.id,
        releaseState: 'unrecoverable_draft',
        recoveryAllowed: false,
        issues,
        existing,
      },
    );
  }

  return {
    mode: 'resume_draft',
    releaseId: existing.id,
    existing,
    reusedAssets: [...seenNames].sort(),
    missingAssets,
  };
}

/* ── gh 读取与 CI 全绿校验 ──────────────────────────────────────────────── */

export function defaultRunGhFactory(ghCommand = 'gh') {
  return (args, { cwd = ROOT } = {}) => {
    const result = spawnSync(ghCommand, args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error) {
      fail('GH_COMMAND_FAILED', `无法启动 gh（${ghCommand}）：${result.error.message}`, { args });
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
    return String(result.stdout ?? '');
  };
}

function parseGhJson(output, label) {
  try {
    return JSON.parse(String(output ?? ''));
  } catch (error) {
    fail('INVALID_GH_OUTPUT', `${label} 输出不是合法 JSON：${error.message}`, { label });
  }
}

export function listReleases({ repo, runGh, cwd = ROOT }) {
  const repository = requireRepo(repo);
  const output = runGh(
    ['api', '--paginate', '--slurp', `repos/${repository}/releases?per_page=100`],
    { cwd },
  );
  return normalizeReleaseList(parseGhJson(output, 'gh api releases'));
}

export const MAX_TAG_PEEL_DEPTH = 8;

function requireTagName(tag) {
  const value = String(tag ?? '').trim();
  if (value === '' || value.includes('/') || value.includes('\\') || value.includes('..') || /\s/.test(value)) {
    fail('INVALID_TAG', `标签名非法：${tag ?? ''}`, { tag });
  }
  return value;
}

export function resolveRemoteTagTarget({ repo, tag, runGh, cwd = ROOT }) {
  const repository = requireRepo(repo);
  const tagName = requireTagName(tag);
  if (typeof runGh !== 'function') fail('INVALID_ARGUMENT', 'resolveRemoteTagTarget 需要 runGh');
  const expectedRef = `refs/tags/${tagName}`;
  const endpoint = `repos/${repository}/git/matching-refs/tags/${encodeURIComponent(tagName)}`;
  let refs;
  try {
    refs = parseGhJson(runGh(['api', endpoint], { cwd }), 'gh api matching tag refs');
  } catch (error) {
    if (error instanceof ReleaseAutomationError && error.code === 'INVALID_GH_OUTPUT') throw error;
    fail('TAG_LOOKUP_FAILED', `无法读取远端标签 ${tagName} 指向：${error.message}`, { tag: tagName });
  }
  if (!Array.isArray(refs)) fail('INVALID_GH_OUTPUT', 'gh api matching tag refs 输出不是数组');
  const exact = refs.filter((item) => item !== null && typeof item === 'object' && item.ref === expectedRef);
  if (exact.length === 0) {
    return {
      exists: false,
      tag: tagName,
      ref: expectedRef,
      objectSha: null,
      peeledSha: null,
      peeledType: null,
      annotated: false,
    };
  }
  if (exact.length > 1) {
    fail('INVALID_TAG_REF', `远端标签 ${tagName} 返回多个同名引用`, { tag: tagName, count: exact.length });
  }
  const objectSha = String(exact[0].object?.sha ?? '').trim().toLowerCase();
  if (!SHA_RE.test(objectSha)) {
    fail('INVALID_TAG_REF', `远端标签 ${tagName} 的引用对象非法`, { tag: tagName, object: exact[0].object ?? null });
  }
  let object = exact[0].object;
  let depth = 0;
  while (true) {
    const type = String(object?.type ?? '').trim();
    const sha = String(object?.sha ?? '').trim().toLowerCase();
    if (!SHA_RE.test(sha)) {
      fail('INVALID_TAG_REF', `远端标签 ${tagName} 的对象 SHA 非法`, { tag: tagName, type, sha });
    }
    if (type === 'commit') {
      return {
        exists: true,
        tag: tagName,
        ref: expectedRef,
        objectSha,
        peeledSha: sha,
        peeledType: 'commit',
        annotated: depth > 0,
      };
    }
    if (type !== 'tag') {
      fail('INVALID_TAG_REF', `远端标签 ${tagName} 指向不支持的 Git 对象类型 ${type || 'unknown'}`, {
        tag: tagName, type, sha,
      });
    }
    depth += 1;
    if (depth > MAX_TAG_PEEL_DEPTH) {
      fail('INVALID_TAG_REF', `远端标签 ${tagName} 剥离层级超过 ${MAX_TAG_PEEL_DEPTH}`, { tag: tagName, depth });
    }
    let tagObject;
    try {
      tagObject = parseGhJson(runGh(['api', `repos/${repository}/git/tags/${sha}`], { cwd }), 'gh api tag object');
    } catch (error) {
      if (error instanceof ReleaseAutomationError && error.code === 'INVALID_GH_OUTPUT') throw error;
      fail('TAG_LOOKUP_FAILED', `无法剥离远端标签 ${tagName} 的标签对象 ${sha}：${error.message}`, {
        tag: tagName, sha,
      });
    }
    if (tagObject === null || typeof tagObject !== 'object' || tagObject.object === null || typeof tagObject.object !== 'object') {
      fail('INVALID_TAG_REF', `远端标签 ${tagName} 的标签对象缺少 object 字段`, { tag: tagName, sha });
    }
    object = tagObject.object;
  }
}

export function assertRemoteTagTarget({
  repo,
  tag,
  expectedSha,
  requireExists = true,
  runGh,
  cwd = ROOT,
  phase = 'preflight',
}) {
  const expected = requireSha(expectedSha, 'expectedSha');
  const observed = resolveRemoteTagTarget({ repo, tag, runGh, cwd });
  if (!observed.exists) {
    if (requireExists) {
      fail('TAG_NOT_FOUND', `[${phase}] 远端标签 ${observed.tag} 不存在，无法确认指向 ${expected}`, {
        phase, tag: observed.tag, expectedSha: expected,
      });
    }
    return observed;
  }
  if (observed.peeledSha !== expected) {
    fail(
      'TAG_TARGET_MISMATCH',
      `[${phase}] 远端标签 ${observed.tag} 剥离后指向 ${observed.peeledSha}，与预期 ${expected} 不一致，拒绝发布`,
      {
        phase,
        tag: observed.tag,
        expectedSha: expected,
        observedSha: observed.peeledSha,
        objectSha: observed.objectSha,
        annotated: observed.annotated,
      },
    );
  }
  return observed;
}

export function buildAssetUploadUrl({ repo, releaseId, uploadUrl = undefined, assetName }) {
  const repository = requireRepo(repo);
  if (!isPositiveSafeInt(releaseId)) {
    fail('RELEASE_RECOVERY_REJECTED', `上传目标 Release ID 非法：${String(releaseId)}`, { releaseId });
  }
  if (!isSafeAssetName(assetName)) {
    fail('ASSET_NOT_ALLOWED', `附件名非法：${assetName ?? ''}`, { assetName });
  }
  const expectedPath = `/repos/${repository}/releases/${releaseId}/assets`;
  const encodedName = encodeURIComponent(assetName);
  if (uploadUrl === undefined || uploadUrl === null) {
    return `https://uploads.github.com${expectedPath}?name=${encodedName}`;
  }
  if (typeof uploadUrl !== 'string' || uploadUrl.trim() === '') {
    fail('RELEASE_RECOVERY_REJECTED', `草稿 Release upload_url 类型非法`, { releaseId, uploadUrl });
  }
  const stripped = uploadUrl.trim().replace(/\{[^{}]*\}$/, '');
  let parsed;
  try {
    parsed = new URL(stripped);
  } catch (error) {
    fail('RELEASE_RECOVERY_REJECTED', `草稿 Release upload_url 非法：${error.message}`, { releaseId, uploadUrl });
  }
  if (parsed.protocol !== 'https:' || parsed.pathname !== expectedPath) {
    fail(
      'RELEASE_RECOVERY_REJECTED',
      `草稿 Release upload_url 路径 ${parsed.pathname} 与锁定 ID ${releaseId} 不一致`,
      { releaseId, uploadUrl, expectedPath },
    );
  }
  return `${parsed.origin}${parsed.pathname}?name=${encodedName}`;
}

export function getReleaseById({ repo, releaseId, runGh, cwd = ROOT }) {
  const repository = requireRepo(repo);
  if (!isPositiveSafeInt(releaseId)) {
    fail('INVALID_ARGUMENT', `releaseId 必须为正整数：${String(releaseId)}`, { releaseId });
  }
  let raw;
  try {
    raw = parseGhJson(
      runGh(['api', `repos/${repository}/releases/${releaseId}`], { cwd }),
      'gh api release by id',
    );
  } catch (error) {
    if (error instanceof ReleaseAutomationError && error.code === 'INVALID_GH_OUTPUT') throw error;
    fail(
      'RELEASE_RECOVERY_REJECTED',
      `无法按 ID 读取锁定草稿 Release ${releaseId}：${error.message}`,
      { releaseId, releaseState: 'locked_draft_unreachable', recoveryAllowed: false },
    );
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('INVALID_GH_OUTPUT', 'gh api release by id 输出不是对象');
  }
  return normalizeReleaseRecord(raw);
}

function reverifyLockedDraftRelease({
  repo,
  releaseId,
  metadata,
  expectedAssetDigests,
  requireExactAllAssets = false,
  runGh,
  cwd = ROOT,
  phase = 'recovery-preflight',
}) {
  const repository = requireRepo(repo);
  const requireExistingTag = metadata.channel === 'stable';
  const latestReleases = listReleases({ repo: repository, runGh, cwd });
  planReleaseRecovery(latestReleases, {
    tag: metadata.tag,
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    releaseName: metadata.releaseName,
    prerelease: metadata.prerelease,
    payloadAssetNames: [metadata.packageAsset.name],
    expectedAssets: expectedAssetDigests,
    expectedReleaseId: releaseId,
    repo: repository,
  });

  const byId = getReleaseById({ repo: repository, releaseId, runGh, cwd });
  if (!byId.rawDraftValid) {
    fail('RELEASE_RECOVERY_REJECTED', `[${phase}] 锁定 Release ${releaseId} 的 draft 字段类型非法，拒绝写入`, {
      phase, releaseId, recoveryAllowed: false,
    });
  }
  if (!byId.isDraft) {
    fail(
      'RELEASE_ALREADY_EXISTS',
      `[${phase}] 锁定 Release ${releaseId}（${byId.tagName}）已被公开，禁止覆盖或改写`,
      { phase, releaseId, tag: metadata.tag, releaseState: 'published_during_recovery', recoveryAllowed: false, existing: byId },
    );
  }

  const byIdPlan = planReleaseRecovery([byId], {
    tag: metadata.tag,
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    releaseName: metadata.releaseName,
    prerelease: metadata.prerelease,
    payloadAssetNames: [metadata.packageAsset.name],
    expectedAssets: expectedAssetDigests,
    expectedReleaseId: releaseId,
    repo: repository,
  });

  const allowlist = allowedPublicAssets(metadata.version);
  if (requireExactAllAssets) {
    const prePublishIssues = [];
    if (byId.assets.length !== allowlist.length) {
      prePublishIssues.push(`附件数量=${byId.assets.length}，预期恰好 ${allowlist.length} 件`);
    }
    if (byIdPlan.missingAssets.length > 0) {
      prePublishIssues.push(`缺少白名单附件：${byIdPlan.missingAssets.join(',')}`);
    }
    if (prePublishIssues.length > 0) {
      fail(
        'RELEASE_RECOVERY_REJECTED',
        `[${phase}] 转正前按 ID=${releaseId} 核对草稿附件不完整，保留草稿拒绝转正：${prePublishIssues.join('；')}`,
        {
          phase,
          releaseId,
          tag: metadata.tag,
          releaseState: 'incomplete_draft_before_publish',
          recoveryAllowed: false,
          missingAssets: byIdPlan.missingAssets,
          issues: prePublishIssues,
          existing: byId,
        },
      );
    }
  }

  assertRemoteTagTarget({
    repo: repository,
    tag: metadata.tag,
    expectedSha: metadata.sourceSha,
    requireExists: requireExistingTag,
    runGh,
    cwd,
    phase,
  });

  return {
    release: byId,
    reusedAssets: byIdPlan.reusedAssets,
    missingAssets: byIdPlan.missingAssets,
  };
}

export function verifyPublishedRelease({
  repo,
  tag,
  metadata,
  runGh,
  cwd = ROOT,
  expectedAssetDigests = null,
  expectedReleaseId = null,
}) {
  validateReleaseMetadata(metadata);
  const repository = requireRepo(repo);
  const tagName = requireTagName(tag ?? metadata.tag);
  if (tagName !== metadata.tag) {
    fail('INVALID_ARGUMENT', `回读标签 ${tagName} 与 metadata.tag ${metadata.tag} 不一致`, { tag: tagName });
  }
  let raw;
  try {
    raw = parseGhJson(
      runGh(['api', `repos/${repository}/releases/tags/${encodeURIComponent(tagName)}`], { cwd }),
      'gh api release readback',
    );
  } catch (error) {
    if (error instanceof ReleaseAutomationError && error.code === 'INVALID_GH_OUTPUT') throw error;
    fail('POST_PUBLISH_READBACK_FAILED', `发布后回读 Release ${tagName} 失败：${error.message}`, {
      tag: tagName,
      cause: error?.code ?? null,
    });
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('INVALID_GH_OUTPUT', 'gh api release readback 输出不是对象');
  }
  const normalized = normalizeReleaseRecord(raw);
  const issues = [];
  if (expectedReleaseId !== null && normalized.id !== expectedReleaseId) {
    issues.push(`id=${String(normalized.id)} 预期 ${expectedReleaseId}`);
  }
  if (!normalized.rawTagValid || normalized.tagName !== metadata.tag) {
    issues.push(`tag_name=${normalized.tagName || '(empty)'} 预期 ${metadata.tag}`);
  }
  if (!normalized.rawNameValid || normalized.name !== metadata.releaseName) {
    issues.push(`name=${normalized.name || '(empty)'} 预期 ${metadata.releaseName}`);
  }
  if (!normalized.rawDraftValid || normalized.isDraft !== false) {
    issues.push(`draft=${String(raw.draft)} 预期 false`);
  }
  if (!normalized.rawPrereleaseValid || normalized.isPrerelease !== metadata.prerelease) {
    issues.push(`prerelease=${String(raw.prerelease)} 预期 ${metadata.prerelease}`);
  }
  if (normalized.targetCommitish !== undefined) {
    if (typeof normalized.targetCommitish !== 'string' || normalized.targetCommitish.toLowerCase() !== metadata.sourceSha) {
      issues.push(`target_commitish=${String(normalized.targetCommitish)} 预期 ${metadata.sourceSha}`);
    }
  }
  if (!normalized.rawAssetsValid) {
    issues.push('assets 不是数组');
  }
  if (normalized.invalidAssetEntryCount > 0) {
    issues.push(`存在 ${normalized.invalidAssetEntryCount} 个结构非法的附件条目`);
  }
  const assetNames = normalized.assets.map((asset) => asset.name);
  try {
    assertAssetAllowlist(assetNames, metadata.version, { exact: true });
  } catch (error) {
    issues.push(`assets=${assetNames.join(',') || '(empty)'} 非法：${error.message}`);
  }
  const requireEvidence = expectedAssetDigests !== null;
  for (const asset of normalized.assets) {
    const expected = expectedAssetDigests !== null && Object.hasOwn(expectedAssetDigests, asset.name)
      ? expectedAssetDigests[asset.name]
      : null;
    issues.push(...validateAssetEvidence(asset, expected, { requireEvidence }));
  }
  if (issues.length > 0) {
    fail('POST_PUBLISH_READBACK_MISMATCH', `发布后回读 Release ${tagName} 与签名清单不一致：${issues.join('；')}`, {
      tag: tagName, issues, actualTag: normalized.tagName, actualName: normalized.name, assetNames,
    });
  }
  const tagTarget = assertRemoteTagTarget({
    repo: repository,
    tag: tagName,
    expectedSha: metadata.sourceSha,
    requireExists: true,
    runGh,
    cwd,
    phase: 'publish-readback',
  });
  return {
    release: normalized,
    tagTarget,
  };
}

export function verifyMainCiGreen({ sha, runGh, cwd = ROOT }) {
  const targetSha = requireSha(sha, 'sha');
  let runs;
  try {
    runs = parseGhJson(runGh(buildRunListArgs(targetSha), { cwd }), 'gh run list');
  } catch (error) {
    if (error instanceof ReleaseAutomationError && error.code === 'INVALID_GH_OUTPUT') throw error;
    fail('CI_NOT_GREEN', `无法确认提交 ${targetSha} 的 ${MAIN_WORKFLOW_FILE} 全绿：${error.message}`, { sha: targetSha });
  }
  if (!Array.isArray(runs)) fail('INVALID_GH_OUTPUT', 'gh run list 输出不是数组');

  let selected;
  try {
    selected = selectSuccessfulRun(runs, targetSha);
  } catch (error) {
    fail('CI_NOT_GREEN', `提交 ${targetSha} 没有全绿的 ${MAIN_WORKFLOW_FILE} @ ${MAIN_BRANCH} run：${error.message}`, {
      sha: targetSha,
      cause: error?.code ?? null,
    });
  }

  const view = parseGhJson(
    runGh(['run', 'view', selected.runId, '--json', 'status,conclusion,jobs'], { cwd }),
    'gh run view',
  );
  if (view === null || typeof view !== 'object') fail('INVALID_GH_OUTPUT', 'gh run view 输出不是对象');
  const jobs = Array.isArray(view.jobs) ? view.jobs : [];
  const jobsByName = new Map();
  const badJobs = [];
  for (const job of jobs) {
    const name = String(job?.name ?? '').trim();
    if (name === '') continue;
    jobsByName.set(name, job);
    if (job.status !== 'completed' || job.conclusion !== 'success') {
      badJobs.push(`${name}:${job.status ?? 'unknown'}/${job.conclusion ?? 'unknown'}`);
    }
  }
  const missingJobs = EXPECTED_MAIN_CI_JOBS.filter((name) => !jobsByName.has(name));
  if (view.status !== 'completed' || view.conclusion !== 'success' || badJobs.length > 0 || missingJobs.length > 0) {
    fail(
      'CI_NOT_GREEN',
      `提交 ${targetSha} 的 ${MAIN_WORKFLOW_FILE} 未全绿（run ${selected.runId}）`,
      {
        sha: targetSha,
        runId: selected.runId,
        status: view.status ?? null,
        conclusion: view.conclusion ?? null,
        badJobs,
        missingJobs,
      },
    );
  }
  return {
    sha: targetSha,
    runId: selected.runId,
    attempt: selected.attempt,
    jobs: [...jobsByName.keys()].sort(),
  };
}

export function assertTagOnMain({ tagSha, mainSha, isAncestor }) {
  const target = requireSha(tagSha, 'tagSha');
  const main = requireSha(mainSha, 'mainSha');
  if (target === main) return true;
  if (typeof isAncestor !== 'function' || !isAncestor(target, main)) {
    fail('TAG_NOT_ON_MAIN', `标签提交 ${target} 不指向 main（${main}）`, { tagSha: target, mainSha: main });
  }
  return true;
}

function defaultIsAncestor(repoRoot) {
  return (ancestor, descendant) => {
    const result = spawnSync('git', ['-C', repoRoot, 'merge-base', '--is-ancestor', ancestor, descendant], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (result.error) fail('GIT_COMMAND_FAILED', `无法启动 git：${result.error.message}`, { ancestor, descendant });
    return result.status === 0;
  };
}

function defaultCollectCommits({ fromSha = null, toSha, repoRoot = ROOT }) {
  const args = ['-C', repoRoot, 'log', '--format=%s', '-n', '100'];
  if (fromSha !== null && fromSha !== undefined) args.push(`${fromSha}..${toSha}`);
  else args.push(toSha);
  const result = spawnSync('git', args, {
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) fail('GIT_LOG_FAILED', `无法启动 git log：${result.error.message}`, { toSha });
  if (result.status !== 0) {
    fail('GIT_LOG_FAILED', `git log 失败 (exit ${result.status})：${String(result.stderr ?? '').trim()}`, { fromSha, toSha });
  }
  return String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/* ── 包校验与暂存（verify job） ─────────────────────────────────────────── */

function readJsonFile(file, label) {
  if (!existsSync(file) || !statSync(file).isFile()) {
    fail('MISSING_FILE', `缺少 ${label}：${file}`, { file, label });
  }
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail('INVALID_JSON', `${label} 解析失败：${error.message}`, { file, label });
  }
}

export function assertValidatedPackage({ packageResult, sha }) {
  const targetSha = requireSha(sha, 'sha');
  if (packageResult === null || typeof packageResult !== 'object') {
    fail('UNVALIDATED_PACKAGE', '缺少 main-push-ci 产物校验结果', { sha: targetSha });
  }
  if (packageResult.ok !== true
    || packageResult.branch !== MAIN_BRANCH
    || packageResult.workflow !== MAIN_WORKFLOW_FILE
    || normalizeMaybeSha(packageResult.validatedSourceHead) !== targetSha
    || packageResult.sourceDirty !== false
    || packageResult.validation?.status !== 0) {
    fail('UNVALIDATED_PACKAGE', '拒绝发布：产物不是 main 同 SHA 全绿 CI 经 validate-release-package.mjs 校验的正式包', {
      sha: targetSha,
      ok: packageResult.ok ?? null,
      branch: packageResult.branch ?? null,
      workflow: packageResult.workflow ?? null,
      validatedSourceHead: packageResult.validatedSourceHead ?? null,
      sourceDirty: packageResult.sourceDirty ?? null,
      validationStatus: packageResult.validation?.status ?? null,
    });
  }
  const packageRoot = String(packageResult.packageRoot ?? '');
  if (packageRoot === '' || !existsSync(packageRoot) || !statSync(packageRoot).isDirectory()) {
    fail('MISSING_PACKAGE_ROOT', `校验后的正式包目录不存在：${packageRoot}`, { packageRoot });
  }
  const manifestPath = path.join(packageRoot, 'package-manifest.json');
  const manifest = readJsonFile(manifestPath, 'package-manifest.json');
  if (manifest === null || typeof manifest !== 'object') {
    fail('INVALID_PACKAGE_MANIFEST', 'package-manifest.json 内容非法', { manifestPath });
  }
  if (manifest.product !== 'Skylight') {
    fail('INVALID_PACKAGE_MANIFEST', `package-manifest.json product=${manifest.product ?? ''}，期望 Skylight`, { manifestPath });
  }
  if (manifest.sourceDirty !== false) {
    fail('SOURCE_DIRTY', `拒绝发布 sourceDirty=${String(manifest.sourceDirty)} 的包`, { sourceDirty: manifest.sourceDirty });
  }
  if (normalizeMaybeSha(manifest.sourceHead) !== targetSha) {
    fail('SOURCE_HEAD_MISMATCH', `package-manifest.json sourceHead=${manifest.sourceHead ?? ''} 与目标 ${targetSha} 不一致`, {
      sourceHead: manifest.sourceHead ?? null,
      expected: targetSha,
    });
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    fail('INVALID_PACKAGE_MANIFEST', 'package-manifest.json files 必须为非空数组', { manifestPath });
  }
  requireVersion(manifest.version, 'package manifest version');
  return { manifest, packageRoot: path.resolve(packageRoot) };
}

function normalizeMaybeSha(value) {
  return String(value ?? '').trim().toLowerCase();
}

export function buildReleaseNotes({ channel, version, sourceSha, commits = [], previousSha = null }) {
  if (!['stable', 'nightly'].includes(channel)) fail('INVALID_CHANNEL', `未知 channel：${channel}`, { channel });
  const title = channel === 'nightly' ? `Skylight Nightly ${version}` : `Skylight ${version}`;
  const lines = [
    title,
    '',
    `Channel: ${channel}`,
    `Source: ${requireSha(sourceSha, 'sourceSha')}`,
  ];
  if (previousSha !== null && previousSha !== undefined) {
    lines.push(`Previous: ${requireSha(previousSha, 'previousSha')}`);
  }
  lines.push('', 'Changes:');
  const subjects = (Array.isArray(commits) ? commits : [])
    .map((subject) => String(subject).replace(/\r?\n/g, ' ').trim())
    .filter((subject) => subject !== '')
    .slice(0, 100);
  if (subjects.length === 0) {
    lines.push('- (no commit subjects recorded)');
  } else {
    for (const subject of subjects) lines.push(`- ${subject}`);
  }
  return `${lines.join('\n')}\n`;
}

/* ── 纯 Node ZIP（确定性时间戳，UTF-8 文件名） ──────────────────────────── */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC32_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function listRelativeFiles(root, base = root, out = []) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) listRelativeFiles(full, base, out);
    else if (entry.isFile()) out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

export function createZipFromDirectory(sourceDir, zipPath, { rootName = path.basename(sourceDir) } = {}) {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    fail('MISSING_PACKAGE_ROOT', `ZIP 源目录不存在：${sourceDir}`, { sourceDir });
  }
  const prefix = String(rootName ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (prefix !== '' && (prefix.includes('/') || prefix === '.' || prefix === '..')) {
    fail('INVALID_ZIP_ROOT', `ZIP 根目录名非法：${rootName}`, { rootName });
  }
  const files = listRelativeFiles(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  const DOS_TIME = 0;
  const DOS_DATE = 33; // 1980-01-01，固定时间戳保证可重复
  for (const relative of files) {
    const data = readFileSync(path.join(sourceDir, relative));
    const name = prefix === '' ? relative : `${prefix}/${relative}`;
    const nameBytes = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const deflated = deflateRawSync(data, { level: 6 });
    const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : data;
    const flags = 0x0800; // UTF-8 文件名

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  const archive = Buffer.concat([...localParts, ...centralParts, eocd]);
  mkdirSync(path.dirname(zipPath), { recursive: true });
  writeFileSync(zipPath, archive);
  return { path: zipPath, fileCount: files.length, bytes: archive.length, entries: files.length };
}

function prepareEmptyDir(dir, label = '输出目录') {
  const resolved = path.resolve(dir);
  if (existsSync(resolved)) {
    if (!statSync(resolved).isDirectory()) fail('OUT_DIR_INVALID', `${label}不是目录：${resolved}`, { dir: resolved });
    if (readdirSync(resolved).length > 0) {
      fail('OUT_DIR_NOT_EMPTY', `${label}非空，拒绝覆盖：${resolved}`, { dir: resolved });
    }
  } else {
    mkdirSync(resolved, { recursive: true });
  }
  return resolved;
}

function buildSourceCiMetadata(packageResult) {
  if (packageResult === null || typeof packageResult !== 'object' || Array.isArray(packageResult)) {
    fail('INVALID_RUN', 'packageResult 必须为对象并携带非空 runId，拒绝暂存');
  }
  const rawRunId = packageResult.runId ?? packageResult.databaseId;
  if (rawRunId === undefined || rawRunId === null || String(rawRunId).trim() === '') {
    fail('INVALID_RUN', 'packageResult.runId 缺失或为空，无法建立 sourceCi 绑定，拒绝暂存', {
      runId: rawRunId ?? null,
    });
  }
  const sourceCi = {
    runId: requireRunId(rawRunId, 'packageResult.runId'),
    attempt: Number(packageResult.attempt),
    runAttempt: Number(packageResult.runAttempt ?? packageResult.attempt),
  };
  const rawExpiresAt = packageResult.expiresAt ?? packageResult.expires_at;
  if (rawExpiresAt !== undefined && rawExpiresAt !== null) {
    if (typeof rawExpiresAt !== 'string') {
      fail('INVALID_METADATA', 'packageResult.expiresAt 必须为合法 ISO 时间字符串，拒绝数字/数组等隐式转换', {
        valueType: typeof rawExpiresAt,
      });
    }
    if (rawExpiresAt.trim() !== '') sourceCi.expiresAt = rawExpiresAt.trim();
  }
  return sourceCi;
}

export function stageReleaseBundle({
  packageResult,
  packageManifest = null,
  outDir,
  version,
  sourceSha,
  channel,
  tag,
  releaseName,
  prerelease,
  notes,
  packageVersion = null,
  verifiedAt = null,
  now = () => new Date(),
}) {
  const targetSha = requireSha(sourceSha, 'sourceSha');
  const validated = assertValidatedPackage({ packageResult, sha: targetSha });
  const manifest = packageManifest ?? validated.manifest;
  if (manifest !== validated.manifest) {
    fail('INVALID_PACKAGE_MANIFEST', '传入的 packageManifest 与产物目录内 package-manifest.json 不一致');
  }
  const pkgVersion = requireVersion(packageVersion ?? manifest.version, 'packageVersion');
  if (manifest.version !== pkgVersion) {
    fail('VERSION_MISMATCH', `package-manifest.json version=${manifest.version} 与期望 ${pkgVersion} 不一致`, {
      manifestVersion: manifest.version,
      packageVersion: pkgVersion,
    });
  }
  const releaseVersion = requireVersion(version, 'version');
  const nowMs = resolveNowMs(now);
  const sourceCi = buildSourceCiMetadata(packageResult);
  if (sourceCi.expiresAt === undefined) {
    fail('SOURCE_EXPIRY_MISSING', '上游 main-push-ci 产物缺少 expires_at/expiresAt，无法建立过期绑定，拒绝暂存', {
      runId: sourceCi.runId,
    });
  }
  const expiresAtText = requireIsoTimestamp(sourceCi.expiresAt, 'packageResult.expiresAt');
  const expiresMs = Date.parse(expiresAtText);
  if (expiresMs <= nowMs) {
    fail('SOURCE_BUNDLE_EXPIRED', `上游 expiresAt=${expiresAtText} 已过期，拒绝暂存`, {
      expiresAt: expiresAtText,
      now: new Date(nowMs).toISOString(),
    });
  }
  const verifiedAtText = requireIsoTimestamp(verifiedAt, 'verifiedAt', 'SOURCE_VERIFIED_AT_MISSING');
  const verifiedMs = Date.parse(verifiedAtText);
  if (verifiedMs > nowMs) {
    fail('SOURCE_BUNDLE_FUTURE', `verifiedAt=${verifiedAtText} 位于未来时间，拒绝暂存`, {
      verifiedAt: verifiedAtText,
      now: new Date(nowMs).toISOString(),
    });
  }
  sourceCi.expiresAt = expiresAtText;
  const zipName = packageAssetName(releaseVersion);
  const metadata = {
    schemaVersion: 1,
    channel,
    version: releaseVersion,
    packageVersion: pkgVersion,
    sourceSha: targetSha,
    tag: String(tag ?? '').trim(),
    releaseName: String(releaseName ?? '').trim(),
    prerelease: Boolean(prerelease),
    notes: String(notes ?? ''),
    validatedBy: VALIDATOR_SCRIPT,
    validationOk: true,
    packageAsset: { name: zipName, sha256: '0'.repeat(64) },
    sourceCi,
    expiresAt: expiresAtText,
    verifiedAt: verifiedAtText,
  };
  // 在创建输出目录/zip 前完成所有静态元数据校验，避免非法 expiresAt/verifiedAt 留下半成品。
  validateReleaseMetadata(metadata);
  const resolvedOut = prepareEmptyDir(outDir, 'Release 暂存目录');
  const zipPath = path.join(resolvedOut, zipName);
  createZipFromDirectory(validated.packageRoot, zipPath, { rootName: path.basename(validated.packageRoot) });
  const zipSha = sha256File(zipPath);
  metadata.packageAsset = { name: zipName, sha256: zipSha };
  validateReleaseMetadata(metadata);
  writeFileSync(path.join(resolvedOut, METADATA_NAME), `${JSON.stringify(metadata, null, 2)}\n`);
  return metadata;
}

/* ── 清单、校验和与 Ed25519 签名 ────────────────────────────────────────── */

export function validateReleaseManifest(manifest, { version = null, sourceSha = null, channel = null } = {}) {
  const violations = [];
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, violations: ['manifest 必须是对象'] };
  }
  if (manifest.schemaVersion !== 1) violations.push(`schemaVersion=${manifest.schemaVersion}，期望 1`);
  if (typeof manifest.version !== 'string' || manifest.version.trim() === '') {
    violations.push('version 必须是非空字符串');
  } else if (!VERSION_RE.test(manifest.version)) {
    violations.push(`version 非法：${manifest.version}`);
  } else if (version !== null && manifest.version !== version) {
    violations.push(`version=${manifest.version}，期望 ${version}`);
  }
  if (typeof manifest.sourceSha !== 'string' || !SHA_RE.test(manifest.sourceSha)) {
    violations.push('sourceSha 必须是 40 位小写十六进制');
  } else if (sourceSha !== null && manifest.sourceSha !== sourceSha) {
    violations.push(`sourceSha=${manifest.sourceSha}，期望 ${sourceSha}`);
  }
  if (!['stable', 'nightly'].includes(manifest.channel)) {
    violations.push(`channel=${manifest.channel}，期望 stable|nightly`);
  } else if (channel !== null && manifest.channel !== channel) {
    violations.push(`channel=${manifest.channel}，期望 ${channel}`);
  }
  if (typeof manifest.notes !== 'string') violations.push('notes 必须是字符串');
  if (!Array.isArray(manifest.assets) || manifest.assets.length === 0) {
    violations.push('assets 必须是非空数组');
    return { ok: violations.length === 0, violations };
  }
  const allowed = typeof manifest.version === 'string' && VERSION_RE.test(manifest.version)
    ? new Set(allowedPublicAssets(manifest.version))
    : null;
  const seen = new Set();
  for (const [index, asset] of manifest.assets.entries()) {
    if (asset === null || typeof asset !== 'object' || Array.isArray(asset)) {
      violations.push(`assets[${index}] 必须是对象`);
      continue;
    }
    if (!isSafeAssetName(asset.name)) violations.push(`assets[${index}].name 非法`);
    else {
      if (allowed !== null && !allowed.has(asset.name)) violations.push(`assets[${index}].name 不在白名单：${asset.name}`);
      if (seen.has(asset.name)) violations.push(`assets[${index}].name 重复：${asset.name}`);
      seen.add(asset.name);
    }
    if (typeof asset.sha256 !== 'string' || !SHA256_RE.test(asset.sha256)) {
      violations.push(`assets[${index}].sha256 必须是 64 位小写十六进制`);
    }
    if (typeof asset.signature !== 'string' || !isEd25519SignatureBase64(asset.signature)) {
      violations.push(`assets[${index}].signature 必须是 64 字节 Ed25519 签名的 base64`);
    }
  }
  return { ok: violations.length === 0, violations };
}

function isEd25519SignatureBase64(value) {
  const text = String(value ?? '').trim();
  if (text === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return false;
  try {
    return Buffer.from(text, 'base64').length === 64;
  } catch {
    return false;
  }
}

export function buildReleaseManifest({ version, sourceSha, channel, notes, assets }) {
  const manifest = {
    schemaVersion: 1,
    version: String(version ?? '').trim(),
    sourceSha: String(sourceSha ?? '').trim().toLowerCase(),
    channel,
    notes: String(notes ?? ''),
    assets: Array.isArray(assets)
      ? assets.map((asset) => ({
        name: String(asset?.name ?? ''),
        sha256: String(asset?.sha256 ?? '').toLowerCase(),
        signature: String(asset?.signature ?? ''),
      }))
      : assets,
  };
  const result = validateReleaseManifest(manifest);
  if (!result.ok) {
    fail('INVALID_MANIFEST', `Release 清单非法：${result.violations.join('；')}`, { violations: result.violations });
  }
  return manifest;
}

export function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export function validateReleaseMetadata(metadata) {
  const violations = [];
  if (metadata === null || typeof metadata !== 'object') {
    fail('INVALID_METADATA', 'Release metadata 必须是对象');
  }
  if (metadata.schemaVersion !== 1) violations.push('schemaVersion 必须为 1');
  if (!['stable', 'nightly'].includes(metadata.channel)) violations.push('channel 必须为 stable|nightly');
  if (typeof metadata.version !== 'string' || !VERSION_RE.test(metadata.version)) violations.push('version 非法');
  if (typeof metadata.packageVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(metadata.packageVersion)) {
    violations.push('packageVersion 非法');
  }
  if (typeof metadata.sourceSha !== 'string' || !SHA_RE.test(metadata.sourceSha)) violations.push('sourceSha 非法');
  if (typeof metadata.tag !== 'string' || metadata.tag.trim() === '') violations.push('tag 必须非空');
  if (typeof metadata.releaseName !== 'string' || metadata.releaseName.trim() === '') violations.push('releaseName 必须非空');
  if (typeof metadata.prerelease !== 'boolean') violations.push('prerelease 必须为布尔值');
  if (typeof metadata.notes !== 'string') violations.push('notes 必须为字符串');
  if (metadata.validatedBy !== VALIDATOR_SCRIPT || metadata.validationOk !== true) {
    fail('UNVALIDATED_PACKAGE', '拒绝发布：缺少 validate-release-package.mjs 校验标记（不得用测试包对外发版）', {
      validatedBy: metadata?.validatedBy ?? null,
      validationOk: metadata?.validationOk ?? null,
    });
  }
  if (metadata.packageAsset === null || typeof metadata.packageAsset !== 'object') {
    violations.push('packageAsset 必须为对象');
  } else {
    if (typeof metadata.version === 'string' && VERSION_RE.test(metadata.version)
      && metadata.packageAsset.name !== packageAssetName(metadata.version)) {
      violations.push(`packageAsset.name 必须为 ${packageAssetName(metadata.version)}`);
    }
    if (typeof metadata.packageAsset.sha256 !== 'string' || !SHA256_RE.test(metadata.packageAsset.sha256)) {
      violations.push('packageAsset.sha256 非法');
    }
  }
  if (metadata.sourceCi !== undefined) {
    const sourceCi = metadata.sourceCi;
    if (sourceCi === null || typeof sourceCi !== 'object' || Array.isArray(sourceCi)) {
      violations.push('sourceCi 必须为对象');
    } else {
      if (typeof sourceCi.runId !== 'string' || !/^[1-9]\d*$/.test(sourceCi.runId)) {
        violations.push('sourceCi.runId 必须为正整数数字字符串');
      }
      if (!Number.isSafeInteger(sourceCi.attempt) || sourceCi.attempt < 1) {
        violations.push('sourceCi.attempt 必须为正整数');
      }
      if (!Number.isSafeInteger(sourceCi.runAttempt) || sourceCi.runAttempt < 1) {
        violations.push('sourceCi.runAttempt 必须为正整数');
      }
      if (Number.isSafeInteger(sourceCi.attempt) && Number.isSafeInteger(sourceCi.runAttempt)
        && sourceCi.attempt > sourceCi.runAttempt) {
        violations.push('sourceCi.attempt 不得超过 sourceCi.runAttempt');
      }
      const sourceCiExpiryValid = typeof sourceCi.expiresAt === 'string'
        && Number.isFinite(Date.parse(sourceCi.expiresAt));
      if (!sourceCiExpiryValid) {
        violations.push('sourceCi.expiresAt 必须为合法 ISO 时间（上游 expires_at 不得缺失）');
      }
      const topExpiryValid = typeof metadata.expiresAt === 'string'
        && Number.isFinite(Date.parse(metadata.expiresAt));
      if (!topExpiryValid) {
        violations.push('expiresAt 必须为合法 ISO 时间且与 sourceCi.expiresAt 同步');
      } else if (sourceCiExpiryValid && metadata.expiresAt !== sourceCi.expiresAt) {
        violations.push('metadata.expiresAt 必须与 sourceCi.expiresAt 完全一致');
      }
    }
  } else if (metadata.expiresAt !== undefined) {
    if (typeof metadata.expiresAt !== 'string' || !Number.isFinite(Date.parse(metadata.expiresAt))) {
      violations.push('expiresAt 必须为合法 ISO 时间');
    }
  }
  if (metadata.verifiedAt !== undefined) {
    if (typeof metadata.verifiedAt !== 'string' || !Number.isFinite(Date.parse(metadata.verifiedAt))) {
      violations.push('verifiedAt 必须为合法 ISO 时间');
    }
  }
  if (violations.length === 0) {
    if (metadata.channel === 'stable') {
      if (metadata.prerelease !== false) violations.push('stable 不能标记 prerelease');
      try {
        const parsed = parseStableTag(metadata.tag);
        if (parsed.version !== metadata.version) violations.push('stable tag 与 version 不一致');
      } catch (error) {
        violations.push(error.message);
      }
    } else if (metadata.channel === 'nightly') {
      if (metadata.prerelease !== true) violations.push('nightly 必须标记 prerelease');
      try {
        const parsed = parseNightlyTag(metadata.tag);
        if (parsed.sourceSha !== metadata.sourceSha) violations.push('nightly tag 与 sourceSha 不一致');
        if (metadata.version !== nightlyVersion(metadata.packageVersion, parsed.date)) {
          violations.push('nightly version 与 tag 日期/packageVersion 不一致');
        }
      } catch (error) {
        violations.push(error.message);
      }
    }
  }
  if (violations.length > 0) fail('INVALID_METADATA', `Release metadata 非法：${violations.join('；')}`, { violations });
  return true;
}

function parseKeyMaterial(text, kind) {
  const raw = String(text ?? '').trim();
  if (raw === '') return null;
  const normalized = raw.replace(/\\n/g, '\n');
  try {
    if (normalized.includes('BEGIN')) {
      return kind === 'private'
        ? createPrivateKey({ key: normalized, format: 'pem' })
        : createPublicKey({ key: normalized, format: 'pem' });
    }
    const compact = normalized.replace(/\s+/g, '');
    const der = Buffer.from(compact, 'base64');
    if (der.length === 0) throw new Error('empty key material');
    if (kind === 'private') {
      const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
      const pkcs8 = der.length === 32 ? Buffer.concat([prefix, der]) : der;
      return createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
    }
    const prefix = Buffer.from('302a300506032b6570032100', 'hex');
    const spki = der.length === 32 ? Buffer.concat([prefix, der]) : der;
    return createPublicKey({ key: spki, format: 'der', type: 'spki' });
  } catch (error) {
    const code = kind === 'private' ? 'SIGNING_KEY_INVALID' : 'SIGNING_PUBLIC_KEY_INVALID';
    fail(code, `${kind === 'private' ? '签名私钥' : '签名公钥'}无法解析：${error.message}`, { kind });
  }
}

export function requireSigningKeys({ signingKey, publicKey }) {
  const signingKeyText = String(signingKey ?? '').trim();
  const publicKeyText = String(publicKey ?? '').trim();
  if (signingKeyText === '') {
    fail('SIGNING_KEY_MISSING', '未配置可信 Ed25519 签名私钥（RELEASE_SIGNING_KEY），禁止发布');
  }
  if (publicKeyText === '') {
    fail('SIGNING_PUBLIC_KEY_MISSING', '未配置可信 Ed25519 签名公钥（RELEASE_PUBLIC_KEY），禁止发布');
  }
  const signingKeyObj = parseKeyMaterial(signingKeyText, 'private');
  const publicKeyObj = parseKeyMaterial(publicKeyText, 'public');
  if (signingKeyObj.asymmetricKeyType !== 'ed25519') {
    fail('SIGNING_KEY_INVALID', `签名私钥必须为 Ed25519，实际 ${signingKeyObj.asymmetricKeyType ?? 'unknown'}`);
  }
  if (publicKeyObj.asymmetricKeyType !== 'ed25519') {
    fail('SIGNING_PUBLIC_KEY_INVALID', `签名公钥必须为 Ed25519，实际 ${publicKeyObj.asymmetricKeyType ?? 'unknown'}`);
  }
  const derived = createPublicKey(signingKeyObj).export({ format: 'der', type: 'spki' });
  const configured = publicKeyObj.export({ format: 'der', type: 'spki' });
  if (!Buffer.from(derived).equals(Buffer.from(configured))) {
    fail('SIGNING_KEY_MISMATCH', '配置的 Ed25519 签名私钥与公钥不匹配，禁止发布');
  }
  return { signingKeyObj, publicKeyObj };
}

export function signBytesEd25519(bytes, signingKeyObj) {
  return sign(null, Buffer.from(bytes), signingKeyObj).toString('base64');
}

export function verifyBytesEd25519(bytes, signature, publicKeyObj) {
  try {
    let signatureBytes;
    if (Buffer.isBuffer(signature)) {
      signatureBytes = signature;
    } else {
      const text = String(signature ?? '').trim();
      if (text === '') return false;
      signatureBytes = Buffer.from(text, 'base64');
    }
    if (signatureBytes.length !== 64) return false;
    return verify(null, Buffer.from(bytes), publicKeyObj, signatureBytes);
  } catch {
    return false;
  }
}

export function buildChecksumsText(entries) {
  if (!Array.isArray(entries) || entries.length === 0) fail('INVALID_CHECKSUMS', '校验和条目不能为空');
  const seen = new Set();
  for (const entry of entries) {
    if (!isSafeAssetName(entry?.name)) fail('INVALID_CHECKSUMS', `校验和文件名非法：${entry?.name ?? ''}`);
    if (typeof entry.sha256 !== 'string' || !SHA256_RE.test(entry.sha256)) {
      fail('INVALID_CHECKSUMS', `校验和 sha256 非法：${entry?.name}`);
    }
    if (seen.has(entry.name)) fail('INVALID_CHECKSUMS', `校验和文件名重复：${entry.name}`);
    seen.add(entry.name);
  }
  return [...entries]
    .sort((left, right) => left.name.localeCompare(right.name))
    .map((entry) => `${entry.sha256}  ${entry.name}\n`)
    .join('');
}

export function createSignedReleaseArtifacts({
  metadata,
  bundleDir,
  outDir,
  signingKey,
  publicKey,
}) {
  const keys = requireSigningKeys({ signingKey, publicKey });
  validateReleaseMetadata(metadata);

  const zipName = metadata.packageAsset.name;
  const sourceZip = path.join(path.resolve(bundleDir), zipName);
  if (!existsSync(sourceZip) || !statSync(sourceZip).isFile()) {
    fail('MISSING_PACKAGE_ASSET', `待发布包不存在：${sourceZip}`, { sourceZip });
  }
  const zipBytes = readFileSync(sourceZip);
  const zipSha = sha256Hex(zipBytes);
  if (zipSha !== metadata.packageAsset.sha256) {
    fail('PACKAGE_ASSET_MISMATCH', `待发布包 SHA-256 与校验阶段记录不一致：${zipName}`, {
      expected: metadata.packageAsset.sha256,
      actual: zipSha,
    });
  }

  const resolvedOut = prepareEmptyDir(outDir, 'Release 附件目录');
  copyFileSync(sourceZip, path.join(resolvedOut, zipName));
  const assetSignature = signBytesEd25519(zipBytes, keys.signingKeyObj);
  const manifest = buildReleaseManifest({
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    channel: metadata.channel,
    notes: metadata.notes,
    assets: [{ name: zipName, sha256: zipSha, signature: assetSignature }],
  });
  const manifestText = serializeManifest(manifest);
  const manifestBytes = Buffer.from(manifestText, 'utf8');
  const manifestSignature = signBytesEd25519(manifestBytes, keys.signingKeyObj);
  const manifestSignatureBytes = Buffer.from(manifestSignature, 'base64');

  writeFileSync(path.join(resolvedOut, MANIFEST_NAME), manifestBytes);
  writeFileSync(path.join(resolvedOut, MANIFEST_SIGNATURE_NAME), manifestSignatureBytes);
  const checksumText = buildChecksumsText([
    { name: zipName, sha256: zipSha },
    { name: MANIFEST_NAME, sha256: sha256Hex(manifestBytes) },
    { name: MANIFEST_SIGNATURE_NAME, sha256: sha256Hex(manifestSignatureBytes) },
  ]);
  writeFileSync(path.join(resolvedOut, CHECKSUMS_NAME), checksumText);

  const files = readdirSync(resolvedOut).sort();
  assertAssetAllowlist(files, metadata.version, { exact: true });
  const writtenManifest = readFileSync(path.join(resolvedOut, MANIFEST_NAME));
  const writtenSig = readFileSync(path.join(resolvedOut, MANIFEST_SIGNATURE_NAME));
  if (!verifyBytesEd25519(writtenManifest, writtenSig, keys.publicKeyObj)) {
    fail('SIGNATURE_VERIFY_FAILED', 'Release 清单 Ed25519 分离签名自检失败');
  }
  const parsedManifest = readJsonFile(path.join(resolvedOut, MANIFEST_NAME), MANIFEST_NAME);
  const manifestCheck = validateReleaseManifest(parsedManifest, {
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    channel: metadata.channel,
  });
  if (!manifestCheck.ok) {
    fail('INVALID_MANIFEST', `Release 清单自检失败：${manifestCheck.violations.join('；')}`, { violations: manifestCheck.violations });
  }
  for (const asset of parsedManifest.assets) {
    const bytes = readFileSync(path.join(resolvedOut, asset.name));
    if (sha256Hex(bytes) !== asset.sha256) {
      fail('ASSET_HASH_MISMATCH', `附件 ${asset.name} SHA-256 与清单不一致`);
    }
    if (!verifyBytesEd25519(bytes, asset.signature, keys.publicKeyObj)) {
      fail('SIGNATURE_VERIFY_FAILED', `附件 ${asset.name} Ed25519 签名自检失败`);
    }
  }
  return {
    manifest,
    manifestText,
    manifestSignature,
    manifestSignatureBytes,
    checksumText,
    files,
    assets: allowedPublicAssets(metadata.version),
  };
}

/* ── sign-without-publish（严格生产签名 / 显式演练，不接触 GitHub） ──────── */

/**
 * sign-without-publish：
 * - 默认严格生产模式：必须提供 expectedSha/channel/tag/runId/runAttempt/fingerprint，
 *   metadata 必须携带 sourceCi、嵌套与顶层一致的 expiresAt 与未过期的 verifiedAt；
 * - 一次性测试密钥演练必须显式传入布尔 rehearsal: true（CLI: --rehearsal），
 *   演练模式仅允许省略 expected 绑定；expiresAt 与 verifiedAt 新鲜度两种模式都必须校验；
 * - 复用 createSignedReleaseArtifacts 的完整校验与 Ed25519 签名链路；
 * - 不接收/不构造 runGh，不读取远端 Release/tag/CI，也不写入任何信任根；
 * - 任一校验失败均 fail-closed，且在创建输出目录前拒绝。
 */
export function signReleaseWithoutPublish({
  metadata,
  bundleDir,
  outDir,
  signingKey,
  publicKey,
  rehearsal = false,
  expectedSha = null,
  expectedChannel = null,
  expectedTag = null,
  expectedRunId = null,
  expectedRunAttempt = null,
  expectedFingerprint = null,
  maxSourceAgeSeconds = null,
  now = () => new Date(),
}) {
  if (rehearsal !== true && rehearsal !== false) {
    fail('INVALID_REHEARSAL', `rehearsal 必须是严格布尔值 true|false，实际 ${typeof rehearsal}：${String(rehearsal)}`, {
      rehearsalType: typeof rehearsal,
    });
  }
  const isRehearsal = rehearsal === true;
  if (bundleDir === null || bundleDir === undefined || String(bundleDir).trim() === '') {
    fail('INVALID_ARGUMENT', '必须提供 --bundle 暂存包目录');
  }
  if (outDir === null || outDir === undefined || String(outDir).trim() === '') {
    fail('INVALID_ARGUMENT', '必须提供 --out 输出目录');
  }
  const keys = requireSigningKeys({ signingKey, publicKey });
  validateReleaseMetadata(metadata);
  const actualFingerprint = publicKeyFingerprint(keys.publicKeyObj);
  const requireProductionExpectation = (value, code, label) => {
    if (value === null || value === undefined || String(value).trim() === '') {
      fail(code, `生产签名必须提供 ${label}，拒绝签名`, { label });
    }
  };
  if (!isRehearsal) {
    requireProductionExpectation(expectedSha, 'EXPECTED_SHA_MISSING', 'expectedSha（--expected-sha）');
    requireProductionExpectation(expectedChannel, 'EXPECTED_CHANNEL_MISSING', 'expectedChannel（--expected-channel）');
    requireProductionExpectation(expectedTag, 'EXPECTED_TAG_MISSING', 'expectedTag（--expected-tag）');
    requireProductionExpectation(expectedRunId, 'EXPECTED_RUN_ID_MISSING', 'expectedRunId（--expected-run-id）');
    requireProductionExpectation(expectedRunAttempt, 'EXPECTED_RUN_ATTEMPT_MISSING', 'expectedRunAttempt（--expected-run-attempt）');
    requireProductionExpectation(expectedFingerprint, 'EXPECTED_FINGERPRINT_MISSING', 'expectedFingerprint（--expected-fingerprint）');
  }

  if (expectedFingerprint !== null && expectedFingerprint !== undefined) {
    const expected = normalizeFingerprint(expectedFingerprint, 'expectedFingerprint');
    if (expected !== actualFingerprint) {
      fail('FINGERPRINT_MISMATCH', `公钥指纹不匹配：期望 ${expected}，实际 ${actualFingerprint}`, {
        expectedFingerprint: expected,
        actualFingerprint,
      });
    }
  }
  if (expectedSha !== null && expectedSha !== undefined) {
    const expected = requireSha(expectedSha, 'expectedSha');
    if (metadata.sourceSha !== expected) {
      fail('SOURCE_SHA_MISMATCH', `metadata.sourceSha=${metadata.sourceSha} 与期望 ${expected} 不一致，拒绝签名`, {
        expectedSha: expected,
        actualSha: metadata.sourceSha,
      });
    }
  }
  if (expectedChannel !== null && expectedChannel !== undefined) {
    const expected = String(expectedChannel).trim();
    if (!['stable', 'nightly'].includes(expected)) {
      fail('INVALID_CHANNEL', `expectedChannel 必须为 stable|nightly：${expectedChannel ?? ''}`, { expectedChannel });
    }
    if (metadata.channel !== expected) {
      fail('CHANNEL_MISMATCH', `metadata.channel=${metadata.channel} 与期望 ${expected} 不一致，拒绝签名`, {
        expectedChannel: expected,
        actualChannel: metadata.channel,
      });
    }
  }
  if (expectedTag !== null && expectedTag !== undefined) {
    const expected = String(expectedTag).trim();
    if (expected === '') fail('INVALID_TAG', 'expectedTag 不能为空', { expectedTag });
    if (metadata.tag !== expected) {
      fail('TAG_MISMATCH', `metadata.tag=${metadata.tag} 与期望 ${expected} 不一致，拒绝签名`, {
        expectedTag: expected,
        actualTag: metadata.tag,
      });
    }
  }
  const sourceCi = metadata.sourceCi ?? null;
  if (expectedRunId !== null && expectedRunId !== undefined) {
    const expected = requireRunId(expectedRunId, 'expectedRunId');
    if (sourceCi === null || sourceCi.runId !== expected) {
      fail('CI_RUN_MISMATCH', `metadata.sourceCi.runId=${sourceCi?.runId ?? '(缺失)'} 与期望 ${expected} 不一致，拒绝签名`, {
        expectedRunId: expected,
        actualRunId: sourceCi?.runId ?? null,
      });
    }
  }
  if (expectedRunAttempt !== null && expectedRunAttempt !== undefined) {
    const expected = requirePositiveSafeInt(expectedRunAttempt, 'expectedRunAttempt');
    if (sourceCi === null || sourceCi.runAttempt !== expected) {
      fail('CI_ATTEMPT_MISMATCH', `metadata.sourceCi.runAttempt=${sourceCi?.runAttempt ?? '(缺失)'} 与期望 ${expected} 不一致，拒绝签名`, {
        expectedRunAttempt: expected,
        actualRunAttempt: sourceCi?.runAttempt ?? null,
      });
    }
  }

  const nowMs = resolveNowMs(now);
  let maxAgeMs = DEFAULT_SOURCE_MAX_AGE_MS;
  if (maxSourceAgeSeconds !== null && maxSourceAgeSeconds !== undefined) {
    const seconds = Number(maxSourceAgeSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      fail('INVALID_ARGUMENT', `maxSourceAgeSeconds 必须为正数：${maxSourceAgeSeconds ?? ''}`, { maxSourceAgeSeconds });
    }
    maxAgeMs = seconds * 1000;
    if (metadata.verifiedAt === undefined) {
      fail('SOURCE_BINDING_MISSING', '指定 maxSourceAgeSeconds 时 metadata.verifiedAt 不能缺失，拒绝签名');
    }
  }
  if (sourceCi !== null) {
    const nestedExpiresAt = sourceCi.expiresAt;
    const topExpiresAt = metadata.expiresAt;
    if (nestedExpiresAt === undefined || topExpiresAt === undefined) {
      fail('SOURCE_EXPIRY_MISSING', 'metadata 必须同时提供 sourceCi.expiresAt 与顶层 expiresAt，拒绝签名', {
        nestedExpiresAt: nestedExpiresAt ?? null,
        topExpiresAt: topExpiresAt ?? null,
      });
    }
    if (nestedExpiresAt !== topExpiresAt) {
      fail('SOURCE_EXPIRY_MISMATCH', 'metadata.sourceCi.expiresAt 与顶层 expiresAt 不一致，拒绝签名', {
        nestedExpiresAt,
        topExpiresAt,
      });
    }
    const expiresMs = Date.parse(nestedExpiresAt);
    if (!Number.isFinite(expiresMs)) fail('INVALID_METADATA', `expiresAt 非法：${nestedExpiresAt}`);
    if (expiresMs <= nowMs) {
      fail('SOURCE_BUNDLE_EXPIRED', `已验证 bundle 已于 ${nestedExpiresAt} 过期，拒绝签名`, {
        expiresAt: nestedExpiresAt,
        now: new Date(nowMs).toISOString(),
      });
    }
  } else if (metadata.expiresAt !== undefined) {
    const expiresMs = Date.parse(metadata.expiresAt);
    if (expiresMs <= nowMs) {
      fail('SOURCE_BUNDLE_EXPIRED', `已验证 bundle 已于 ${metadata.expiresAt} 过期，拒绝签名`, {
        expiresAt: metadata.expiresAt,
        now: new Date(nowMs).toISOString(),
      });
    }
  } else {
    fail('SOURCE_EXPIRY_MISSING', '签名要求 metadata.sourceCi.expiresAt 与 expiresAt，拒绝签名');
  }
  if (metadata.verifiedAt === undefined) {
    fail('SOURCE_VERIFIED_AT_MISSING', '签名要求 metadata.verifiedAt（校验时间），拒绝签名');
  }
  if (metadata.verifiedAt !== undefined) {
    const verifiedMs = Date.parse(metadata.verifiedAt);
    if (!Number.isFinite(verifiedMs)) fail('INVALID_METADATA', `verifiedAt 非法：${metadata.verifiedAt}`);
    if (verifiedMs > nowMs) {
      fail('SOURCE_BUNDLE_FUTURE', `metadata.verifiedAt=${metadata.verifiedAt} 位于未来时间，拒绝签名`, {
        verifiedAt: metadata.verifiedAt,
        now: new Date(nowMs).toISOString(),
      });
    }
    if (nowMs - verifiedMs > maxAgeMs) {
      fail('SOURCE_BUNDLE_EXPIRED', `已验证 bundle 超过允许时限（${maxAgeMs}ms），拒绝签名`, {
        verifiedAt: metadata.verifiedAt,
        now: new Date(nowMs).toISOString(),
        maxAgeMs,
      });
    }
  }

  const bundledMetadataPath = path.join(path.resolve(bundleDir), METADATA_NAME);
  const bundledMetadata = readJsonFile(bundledMetadataPath, METADATA_NAME);
  if (canonicalJson(bundledMetadata) !== canonicalJson(metadata)) {
    fail('METADATA_MISMATCH', `传入 metadata 与 bundle 内 ${METADATA_NAME} 不一致，拒绝签名`, {
      metadataPath: bundledMetadataPath,
    });
  }

  const artifacts = createSignedReleaseArtifacts({
    metadata,
    bundleDir,
    outDir,
    signingKey,
    publicKey,
  });
  const resolvedOut = path.resolve(outDir);
  const artifactSha256 = {};
  for (const name of artifacts.assets) {
    artifactSha256[name] = sha256File(path.join(resolvedOut, name));
  }
  return {
    ok: true,
    mode: 'sign-without-publish',
    rehearsal: isRehearsal,
    published: false,
    tag: metadata.tag,
    releaseName: metadata.releaseName,
    channel: metadata.channel,
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    prerelease: metadata.prerelease,
    keyFingerprint: actualFingerprint,
    sourceCi,
    packageAsset: metadata.packageAsset,
    assets: artifacts.assets,
    artifactSha256,
    manifest: artifacts.manifest,
  };
}

/* ── verify→sign-only bundle 解析（支持 sign-only 单独重跑） ─────────────── */

/**
 * 部分重跑边界：
 * - verify 上传 `skylight-release-bundle-<run_id>-<run_attempt>`；仅重跑 sign-only 时
 *   github.run_attempt 已递增，但原 verify bundle 仍保留此前 attempt 的命名；
 * - sign-only 用 pattern 下载同一 run_id 下全部 bundle 候选，再由本解析器按产物名
 *   （run id / attempt）、metadata 内 sourceSha/tag/channel/sourceCi、过期时间与
 *   metadata 合法性逐项校验，选取当前 attempt 及之前最高可用 attempt；
 * - 不存在可用候选、下载动作失败、候选歧义或校验失败均 fail-closed 并输出结构化诊断；
 * - 解析器只读取已下载 bundle 的 metadata，不访问 GitHub；来源 SHA、CI run/attempt、
 *   指纹、过期与包摘要仍由后续 sign-without-publish 完成最终校验。
 */

export function parseBundleArtifactAttempt(artifactName, runId) {
  return parseArtifactAttempt(artifactName, BUNDLE_ARTIFACT_PREFIX, runId);
}

function publicBundleCandidate(candidate) {
  const metadata = candidate.metadata;
  const sourceCi = metadata !== null && typeof metadata === 'object'
    && metadata.sourceCi !== null && typeof metadata.sourceCi === 'object'
    ? metadata.sourceCi
    : null;
  return {
    name: candidate.name,
    attempt: candidate.attempt,
    eligible: candidate.eligible,
    reasons: [...candidate.reasons],
    sourceSha: typeof metadata?.sourceSha === 'string' ? metadata.sourceSha : null,
    tag: typeof metadata?.tag === 'string' ? metadata.tag : null,
    channel: typeof metadata?.channel === 'string' ? metadata.channel : null,
    sourceCi: sourceCi === null
      ? null
      : {
        runId: sourceCi.runId ?? null,
        attempt: sourceCi.attempt ?? null,
        runAttempt: sourceCi.runAttempt ?? null,
      },
    expiresAt: typeof metadata?.expiresAt === 'string' ? metadata.expiresAt : null,
    verifiedAt: typeof metadata?.verifiedAt === 'string' ? metadata.verifiedAt : null,
  };
}

function formatBundleCandidates(candidates) {
  if (candidates.length === 0) return '（无）';
  return candidates.map((candidate) => (
    candidate.reasons.length > 0
      ? `${candidate.name}（${candidate.reasons.join('；')}）`
      : candidate.name
  )).join('、');
}

export function resolveVerifiedBundleCandidates(candidates, {
  runId,
  runAttempt,
  expectedSha,
  expectedChannel,
  expectedTag,
  expectedCiRunId,
  expectedCiRunAttempt,
  downloadOutcome = null,
  now = () => new Date(),
} = {}) {
  const id = requireRunId(runId, 'runId');
  const attemptLimit = requirePositiveSafeInt(runAttempt, 'runAttempt');
  const sha = requireSha(expectedSha, 'expectedSha');
  const channel = String(expectedChannel ?? '').trim();
  if (!['stable', 'nightly'].includes(channel)) {
    fail('INVALID_CHANNEL', `expectedChannel 必须为 stable|nightly：${expectedChannel ?? ''}`, { expectedChannel });
  }
  const tag = requireTagName(expectedTag);
  const ciRunId = requireRunId(expectedCiRunId, 'expectedCiRunId');
  const ciRunAttempt = requirePositiveSafeInt(expectedCiRunAttempt, 'expectedCiRunAttempt');
  const nowMs = resolveNowMs(now);
  if (!Array.isArray(candidates)) {
    fail('INVALID_ARGUMENT', 'resolveVerifiedBundleCandidates 需要 candidates 数组');
  }

  const described = [];
  for (const raw of candidates) {
    if (raw === null || typeof raw !== 'object' || typeof raw.name !== 'string') continue;
    const name = raw.name;
    if (!name.startsWith(BUNDLE_ARTIFACT_PREFIX)) continue;
    const attempt = parseBundleArtifactAttempt(name, id);
    const reasons = [];
    if (attempt === null) reasons.push(`产物名不匹配 run ${id}`);
    else if (attempt > attemptLimit) reasons.push(`attempt ${attempt} 超过当前 run.attempt ${attemptLimit}`);

    const metadata = raw.metadata ?? null;
    let metadataValid = false;
    if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
      const metadataError = typeof raw.metadataError === 'string' && raw.metadataError.trim() !== ''
        ? raw.metadataError.trim()
        : '缺少或无法解析 metadata.json';
      reasons.push(metadataError);
    } else {
      try {
        validateReleaseMetadata(metadata);
        metadataValid = true;
      } catch (error) {
        reasons.push(`metadata 校验失败：${error.message}`);
      }
    }

    if (metadataValid) {
      if (metadata.sourceSha !== sha) {
        reasons.push(`sourceSha=${metadata.sourceSha} 与预期 ${sha} 不一致`);
      }
      if (metadata.channel !== channel) {
        reasons.push(`channel=${metadata.channel} 与预期 ${channel} 不一致`);
      }
      if (metadata.tag !== tag) {
        reasons.push(`tag=${metadata.tag} 与预期 ${tag} 不一致`);
      }
      const sourceCi = metadata.sourceCi !== null && typeof metadata.sourceCi === 'object' && !Array.isArray(metadata.sourceCi)
        ? metadata.sourceCi
        : null;
      if (sourceCi === null) {
        reasons.push('metadata 缺少 sourceCi');
      } else {
        if (sourceCi.runId !== ciRunId) {
          reasons.push(`sourceCi.runId=${sourceCi.runId ?? '(缺失)'} 与预期 ${ciRunId} 不一致`);
        }
        if (sourceCi.runAttempt !== ciRunAttempt) {
          reasons.push(`sourceCi.runAttempt=${sourceCi.runAttempt ?? '(缺失)'} 与预期 ${ciRunAttempt} 不一致`);
        }
        if (Number.isSafeInteger(sourceCi.attempt) && sourceCi.attempt > ciRunAttempt) {
          reasons.push(`sourceCi.attempt ${sourceCi.attempt} 超过上游 CI run.attempt ${ciRunAttempt}`);
        }
      }
      const expiresMs = Date.parse(metadata.expiresAt);
      if (!Number.isFinite(expiresMs)) reasons.push('缺少合法 expiresAt');
      else if (expiresMs <= nowMs) reasons.push('bundle 已过期');
      const verifiedMs = Date.parse(metadata.verifiedAt);
      if (!Number.isFinite(verifiedMs)) reasons.push('缺少合法 verifiedAt');
      else if (verifiedMs > nowMs) reasons.push('verifiedAt 位于未来');
    }

    described.push({
      name,
      attempt,
      eligible: reasons.length === 0,
      reasons,
      metadata: metadataValid ? metadata : null,
      bundleDir: typeof raw.bundleDir === 'string' ? raw.bundleDir : null,
    });
  }

  described.sort((left, right) => {
    const leftAttempt = left.attempt ?? -1;
    const rightAttempt = right.attempt ?? -1;
    if (leftAttempt !== rightAttempt) return rightAttempt - leftAttempt;
    return left.name.localeCompare(right.name);
  });

  const publicCandidates = () => described.map(publicBundleCandidate);
  const attemptedName = `${BUNDLE_ARTIFACT_PREFIX}${id}-${attemptLimit}`;
  const hasDownloadOutcome = downloadOutcome !== null && downloadOutcome !== undefined;
  const downloadText = hasDownloadOutcome ? String(downloadOutcome).trim().toLowerCase() : '';
  if (hasDownloadOutcome && downloadText === '') {
    fail('INVALID_ARGUMENT', 'downloadOutcome 不能为空（必须为 success|failure），拒绝按成功处理', { downloadOutcome });
  }
  const downloadFailed = hasDownloadOutcome && downloadText !== 'success';
  if (downloadFailed) {
    const code = described.length === 0 ? 'RELEASE_BUNDLE_UNAVAILABLE' : 'RELEASE_BUNDLE_DOWNLOAD_FAILED';
    fail(
      code,
      `下载 verified release bundle 失败（outcome=${downloadText}）：run ${id} attempt ${attemptLimit} 未获得完整候选；实际候选：${formatBundleCandidates(described)}；若仅重跑了 sign-only 而未重跑 verify，此前的 bundle 必须仍可用且与当前 verify 输出一致，否则请重跑 verify 或整个 run`,
      {
        runId: id,
        runAttempt: attemptLimit,
        expectedArtifactName: attemptedName,
        reason: described.length === 0 ? 'DOWNLOAD_FAILED_NO_BUNDLE' : 'DOWNLOAD_FAILED',
        downloadOutcome: downloadText,
        candidates: publicCandidates(),
      },
    );
  }

  const namedCandidates = described.filter((candidate) => candidate.attempt !== null);
  const latestAttempt = namedCandidates.length > 0 ? namedCandidates[0].attempt : null;
  const latestCandidates = latestAttempt === null
    ? []
    : described.filter((candidate) => candidate.attempt === latestAttempt);
  const latestEligible = latestCandidates.filter((candidate) => candidate.eligible);
  if (latestEligible.length === 0) {
    const olderEligible = described.some((candidate) => candidate.eligible);
    const reason = olderEligible
      ? 'LATEST_BUNDLE_INVALID'
      : (described.length === 0
        ? 'NO_BUNDLE_ARTIFACT'
        : (described.every((candidate) => candidate.reasons.includes('bundle 已过期'))
          ? 'BUNDLE_EXPIRED'
          : 'NO_USABLE_BUNDLE_ARTIFACT'));
    const rerunHint = attemptLimit > 1
      ? '；部分重跑（仅重跑 sign-only）要求此前 attempt 的 verify bundle 仍保留且来源 SHA/CI run/attempt/tag/channel 与当前 verify 输出一致，否则请重跑 verify 或整个 run'
      : '；请确认 verify job 已成功上传 bundle 后重试';
    const latestHint = olderEligible
      ? `；最新 attempt ${latestAttempt} 的 bundle 候选均不可用，拒绝回退更旧 attempt`
      : '';
    fail(
      'RELEASE_BUNDLE_UNAVAILABLE',
      `run ${id} attempt ${attemptLimit} 无法定位可用的 verified release bundle ${attemptedName}${latestHint}；实际候选：${formatBundleCandidates(described)}${rerunHint}`,
      {
        runId: id,
        runAttempt: attemptLimit,
        expectedArtifactName: attemptedName,
        reason,
        latestAttempt,
        downloadOutcome: downloadText || null,
        candidates: publicCandidates(),
      },
    );
  }

  if (latestCandidates.length > 1) {
    fail(
      'AMBIGUOUS_RELEASE_BUNDLE',
      `run ${id} 的 attempt ${latestAttempt} 存在多个 verified release bundle 候选：${latestCandidates.map((candidate) => candidate.name).join('、')}`,
      {
        runId: id,
        runAttempt: attemptLimit,
        attempt: latestAttempt,
        candidates: latestCandidates.map(publicBundleCandidate),
      },
    );
  }

  const selected = latestCandidates[0];
  return {
    ok: true,
    runId: id,
    runAttempt: attemptLimit,
    artifactName: selected.name,
    attempt: selected.attempt,
    reusedPreviousAttempt: selected.attempt !== attemptLimit,
    bundleDir: selected.bundleDir,
    metadata: selected.metadata,
    candidates: publicCandidates(),
  };
}

export function loadBundleCandidates(bundlesRoot) {
  if (bundlesRoot === null || bundlesRoot === undefined || String(bundlesRoot).trim() === '') {
    fail('INVALID_ARGUMENT', '必须提供 bundlesRoot（已下载的 bundle 候选目录）');
  }
  const root = path.resolve(String(bundlesRoot));
  if (!existsSync(root)) return [];
  if (!statSync(root).isDirectory()) {
    fail('INVALID_ARGUMENT', `bundlesRoot 不是目录：${root}`, { bundlesRoot: root });
  }
  const candidates = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith(BUNDLE_ARTIFACT_PREFIX)) continue;
    const bundleDir = path.join(root, entry.name);
    const metadataPath = path.join(bundleDir, METADATA_NAME);
    let metadata = null;
    let metadataError = null;
    try {
      const metadataStat = lstatSync(metadataPath);
      if (metadataStat.isSymbolicLink()) {
        metadataError = 'metadata.json 为符号链接，拒绝';
      } else if (!metadataStat.isFile()) {
        metadataError = 'metadata.json 不是普通文件，拒绝';
      } else {
        metadata = JSON.parse(readFileSync(metadataPath, 'utf8'));
      }
    } catch {
      metadata = null;
    }
    candidates.push({ name: entry.name, bundleDir, metadata, metadataError });
  }
  return candidates;
}

export function resolveVerifiedBundle({ bundlesRoot, ...options } = {}) {
  const candidates = loadBundleCandidates(bundlesRoot);
  return resolveVerifiedBundleCandidates(candidates, options);
}

/* ── verify 主流程（PR/schedule/tag） ───────────────────────────────────── */

export function verifyRelease({
  event,
  ref = null,
  sha = null,
  mainSha = null,
  tag = null,
  repo = null,
  outDir = null,
  date = null,
  repoRoot = ROOT,
  runGh = null,
  ghCommand = 'gh',
  fetchPackage = null,
  collectCommits = null,
  isAncestor = null,
  now = () => new Date(),
  ...overrides
} = {}) {
  if (!['pull_request', 'schedule', 'push', 'workflow_dispatch'].includes(event)) {
    fail('INVALID_EVENT', `未知事件类型：${event ?? ''}`, { event });
  }
  if (event === 'workflow_dispatch') {
    const overrideKeys = Object.keys(overrides).sort();
    if (date !== null && date !== undefined) overrideKeys.push('date');
    if (overrideKeys.length > 0) {
      fail(
        'WORKFLOW_DISPATCH_OVERRIDE_REJECTED',
        `workflow_dispatch 拒绝覆盖参数：${overrideKeys.join(', ')}`,
        { overrides: overrideKeys },
      );
    }
    const dispatchRef = ref === null || ref === undefined ? '' : String(ref);
    if (dispatchRef !== WORKFLOW_DISPATCH_REF) {
      fail(
        'WORKFLOW_DISPATCH_REF_REJECTED',
        `workflow_dispatch 仅允许 ${WORKFLOW_DISPATCH_REF}（不做 trim），拒绝 ${dispatchRef || '(missing)'}`,
        { ref: dispatchRef || null, expectedRef: WORKFLOW_DISPATCH_REF },
      );
    }
    const dispatchTag = tag === null || tag === undefined ? '' : String(tag);
    if (dispatchTag !== MAIN_BRANCH) {
      fail(
        'WORKFLOW_DISPATCH_OVERRIDE_REJECTED',
        `workflow_dispatch 仅接受 tag=${MAIN_BRANCH}（缺失/空/空白/其他均拒绝），收到 ${dispatchTag || '(missing)'}，固定映射为 nightly/sign-only`,
        { tag: dispatchTag, expectedTag: MAIN_BRANCH },
      );
    }
    const dispatchSha = requireSha(sha, 'sha');
    const dispatchMainSha = requireSha(mainSha, 'mainSha');
    if (dispatchSha !== dispatchMainSha) {
      const ancestor = isAncestor ?? defaultIsAncestor(path.resolve(repoRoot));
      if (!ancestor(dispatchSha, dispatchMainSha)) {
        fail(
          'WORKFLOW_DISPATCH_SHA_REJECTED',
          `workflow_dispatch 目标提交 ${dispatchSha} 必须等于 mainSha 或为 mainSha（${dispatchMainSha}）的祖先，拒绝`,
          { sha: dispatchSha, mainSha: dispatchMainSha, expected: 'equal-or-ancestor-of-main' },
        );
      }
    }
  }
  if (event === 'pull_request') {
    return {
      ok: true,
      event,
      publish: false,
      reason: 'PULL_REQUEST_VERIFY_ONLY',
      channel: null,
      tag: null,
      sourceSha: null,
    };
  }
  const repository = requireRepo(repo);
  const targetSha = requireSha(sha, 'sha');
  if (outDir === null || String(outDir).trim() === '') {
    fail('INVALID_ARGUMENT', '必须提供 --out 暂存目录');
  }
  const verifiedAt = new Date(resolveNowMs(now)).toISOString();
  const cwd = path.resolve(repoRoot);
  const gh = runGh ?? defaultRunGhFactory(ghCommand);
  const collect = collectCommits ?? defaultCollectCommits;

  const loadPackage = (target) => {
    if (fetchPackage !== null) return { packageResult: fetchPackage({ sha: target, repoRoot: cwd }) };
    const downloadDir = mkdtempSync(path.join(os.tmpdir(), 'skylight-release-download-'));
    try {
      return {
        packageResult: fetchReleasePackage({ repoRoot: cwd, commit: target, outDir: downloadDir, ghCommand }),
        cleanup: () => rmSync(downloadDir, { recursive: true, force: true }),
      };
    } catch (error) {
      rmSync(downloadDir, { recursive: true, force: true });
      throw error;
    }
  };

  const isManualDispatch = event === 'workflow_dispatch';
  const dispatchFields = isManualDispatch
    ? {
      dispatch: WORKFLOW_DISPATCH_MAPPING,
      published: false,
      rehearsal: false,
      mode: 'sign-only',
    }
    : {};
  if (event === 'schedule' || isManualDispatch) {
    const day = requireDate(date ?? formatUtcDate(verifiedAt));
    const releases = listReleases({ repo: repository, runGh: gh, cwd });
    const plannedTag = nightlyTag(day, targetSha);
    const sameTagReleases = releases.filter((release) => release.tagName === plannedTag);
    if (sameTagReleases.length > 1) {
      fail(
        'RELEASE_RECOVERY_REJECTED',
        `标签 ${plannedTag} 存在 ${sameTagReleases.length} 个重复 Release，无法安全恢复，请人工清理`,
        { tag: plannedTag, count: sameTagReleases.length, releaseState: 'duplicate', recoveryAllowed: false },
      );
    }
    if (sameTagReleases.length === 1) {
      const existing = sameTagReleases[0];
      if (!existing.isDraft) {
        const inspected = inspectNightlyReleaseAssets(existing);
        if (!inspected.complete) {
          if (existing.isPrerelease && inspected.unexpectedAssets.length === 0 && inspected.duplicateAssets.length === 0) {
            fail(
              'INCOMPLETE_PUBLISHED_RELEASE',
              `当日已存在未完成的公开 Nightly Release（${plannedTag}），缺少附件或状态异常，禁止静默跳过或覆盖，请人工核查处理`,
              {
                tag: plannedTag,
                releaseState: 'incomplete_published',
                recoveryAllowed: false,
                missingAssets: inspected.missingAssets,
                unreadyAssets: inspected.unreadyAssets,
                existing,
              },
            );
          }
          fail(
            'RELEASE_ALREADY_EXISTS',
            `已存在同名 Release/标签（tag：${existing.tagName} ${existing.name}），拒绝覆盖`,
            { tag: plannedTag, releaseState: 'conflict', recoveryAllowed: false, existing },
          );
        }
      } else {
        const draftIssues = [];
        if (!isPositiveSafeInt(existing.id)) {
          draftIssues.push(`草稿 Release id=${String(existing.id)} (${typeof existing.id}) 缺失或非法`);
        }
        if (!existing.rawDraftValid) draftIssues.push('草稿 draft 字段类型非法');
        if (!existing.rawPrereleaseValid) draftIssues.push('草稿 prerelease 字段类型非法');
        if (!existing.rawAssetsValid) draftIssues.push('草稿 assets 字段不是数组');
        if (existing.invalidAssetEntryCount > 0) {
          draftIssues.push(`草稿包含 ${existing.invalidAssetEntryCount} 个结构非法的附件条目`);
        }
        if (!existing.isPrerelease) draftIssues.push('prerelease=false 与 nightly 不一致');
        if (typeof existing.targetCommitish !== 'string' || existing.targetCommitish === '') {
          draftIssues.push(`草稿缺少有效的 target_commitish（收到 ${String(existing.targetCommitish)}）`);
        } else if (existing.targetCommitish.toLowerCase() !== targetSha) {
          fail(
            'TAG_TARGET_MISMATCH',
            `草稿 Release ${plannedTag} 的 target_commitish=${existing.targetCommitish} 与预期 ${targetSha} 不一致，拒绝恢复`,
            {
              phase: 'recovery-preflight',
              tag: plannedTag,
              expectedSha: targetSha,
              observedSha: existing.targetCommitish,
              recoveryAllowed: false,
            },
          );
        }
        const inspected = inspectNightlyReleaseAssets(existing);
        if (inspected.unexpectedAssets.length > 0) {
          draftIssues.push(`存在非白名单附件：${inspected.unexpectedAssets.join(',')}`);
        }
        if (inspected.duplicateAssets.length > 0) {
          draftIssues.push(`存在重复附件：${inspected.duplicateAssets.join(',')}`);
        }
        for (const asset of existing.assets) {
          draftIssues.push(...validateAssetEvidence(asset, null, { requireEvidence: true }));
        }
        if (draftIssues.length > 0) {
          fail(
            'RELEASE_RECOVERY_REJECTED',
            `草稿 Release ${plannedTag} 不满足同一已验证版本的有界恢复条件，拒绝自动恢复（请人工清理）：${draftIssues.join('；')}`,
            { tag: plannedTag, releaseState: 'unrecoverable_draft', recoveryAllowed: false, issues: draftIssues, existing },
          );
        }
      }
    }
    const latest = selectLatestNightlyRelease(releases);
    const decision = nightlyChangeDecision({ mainSha: targetSha, latestNightly: latest });
    if (!decision.changed) {
      return {
        ok: true,
        event,
        publish: false,
        reason: 'NO_MAIN_CHANGES',
        channel: 'nightly',
        tag: null,
        sourceSha: targetSha,
        latestNightly: latest,
        ...dispatchFields,
        ...(isManualDispatch ? { publish: false, bundleReady: false } : {}),
      };
    }
    assertRemoteTagTarget({
      repo: repository,
      tag: plannedTag,
      expectedSha: targetSha,
      requireExists: false,
      runGh: gh,
      cwd,
      phase: 'verify',
    });
    const ci = verifyMainCiGreen({ sha: targetSha, runGh: gh, cwd });
    const loaded = loadPackage(targetSha);
    try {
      const validated = assertValidatedPackage({ packageResult: loaded.packageResult, sha: targetSha });
      const packageRunId = requireRunId(
        loaded.packageResult.runId ?? loaded.packageResult.databaseId,
        'packageResult.runId',
      );
      const packageRunAttempt = Number(loaded.packageResult.runAttempt ?? loaded.packageResult.attempt);
      if (packageRunId !== String(ci.runId) || !Number.isInteger(packageRunAttempt) || packageRunAttempt !== ci.attempt) {
        fail(
          'CI_SOURCE_MISMATCH',
          `main-push-ci 产物来源 run ${packageRunId}/attempt ${packageRunAttempt} 与已验证 run ${ci.runId}/attempt ${ci.attempt} 不一致，拒绝暂存`,
          {
            packageRunId,
            packageRunAttempt,
            verifiedRunId: ci.runId,
            verifiedRunAttempt: ci.attempt,
          },
        );
      }
      const version = nightlyVersion(validated.manifest.version, day);
      const releaseName = `Skylight Nightly ${version}`;
      const plan = planReleaseRecovery(releases, {
        tag: plannedTag,
        version,
        sourceSha: targetSha,
        releaseName,
        prerelease: true,
        payloadAssetNames: [packageAssetName(version)],
      });
      const commits = collect({
        fromSha: latest?.sourceSha ?? null,
        toSha: targetSha,
        repoRoot: cwd,
      });
      const notes = buildReleaseNotes({
        channel: 'nightly',
        version,
        sourceSha: targetSha,
        commits,
        previousSha: latest?.sourceSha ?? null,
      });
      const metadata = stageReleaseBundle({
        packageResult: loaded.packageResult,
        outDir,
        version,
        sourceSha: targetSha,
        channel: 'nightly',
        tag: plannedTag,
        releaseName,
        prerelease: true,
        notes,
        packageVersion: validated.manifest.version,
        verifiedAt,
        now: verifiedAt,
      });
      if (plan.mode === 'resume_draft') {
        const zipSize = statSync(path.join(path.resolve(outDir), metadata.packageAsset.name)).size;
        try {
          planReleaseRecovery(releases, {
            tag: plannedTag,
            version,
            sourceSha: targetSha,
            releaseName,
            prerelease: true,
            payloadAssetNames: [packageAssetName(version)],
            expectedAssets: {
              [metadata.packageAsset.name]: { sha256: metadata.packageAsset.sha256, size: zipSize },
            },
          });
        } catch (error) {
          rmSync(path.resolve(outDir), { recursive: true, force: true });
          throw error;
        }
      }
      return {
        ok: true,
        event,
        publish: isManualDispatch ? false : true,
        channel: 'nightly',
        tag: plannedTag,
        version,
        sourceSha: targetSha,
        releaseName,
        prerelease: true,
        recovery: {
          mode: plan.mode,
          reusedAssets: plan.reusedAssets,
          missingAssets: plan.missingAssets,
        },
        ci,
        metadata,
        ...dispatchFields,
        ...(isManualDispatch ? { bundleReady: true } : {}),
      };
    } finally {
      if (typeof loaded.cleanup === 'function') loaded.cleanup();
    }
  }

  // push tag -> stable
  const parsedTag = parseStableTag(tag);
  const mainTarget = requireSha(mainSha, 'mainSha');
  const repoPackagePath = path.join(cwd, 'package.json');
  if (!existsSync(repoPackagePath) || !statSync(repoPackagePath).isFile()) {
    fail('PACKAGE_JSON_MISSING', `仓库缺少 package.json：${repoPackagePath}`);
  }
  const repoPackage = readJsonFile(repoPackagePath, 'package.json');
  if (parseStableTag(parsedTag.tag).version !== repoPackage.version) {
    fail('TAG_VERSION_MISMATCH', `标签 ${parsedTag.tag} 与 package.json version=${repoPackage.version ?? ''} 不一致`, {
      tagVersion: parsedTag.version,
      packageVersion: repoPackage.version ?? null,
    });
  }
  const ancestor = isAncestor ?? defaultIsAncestor(cwd);
  assertTagOnMain({ tagSha: targetSha, mainSha: mainTarget, isAncestor: ancestor });
  assertRemoteTagTarget({
    repo: repository,
    tag: parsedTag.tag,
    expectedSha: targetSha,
    requireExists: true,
    runGh: gh,
    cwd,
    phase: 'verify',
  });

  const releases = listReleases({ repo: repository, runGh: gh, cwd });
  const releaseName = `Skylight ${parsedTag.version}`;
  const plan = planReleaseRecovery(releases, {
    tag: parsedTag.tag,
    version: parsedTag.version,
    sourceSha: targetSha,
    releaseName,
    prerelease: false,
    payloadAssetNames: [packageAssetName(parsedTag.version)],
  });
  const ci = verifyMainCiGreen({ sha: targetSha, runGh: gh, cwd });
  const loaded = loadPackage(targetSha);
  try {
    const validated = assertValidatedPackage({ packageResult: loaded.packageResult, sha: targetSha });
    if (validated.manifest.version !== parsedTag.version) {
      fail('TAG_VERSION_MISMATCH', `标签 ${parsedTag.tag} 与构建包 version=${validated.manifest.version} 不一致`, {
        tagVersion: parsedTag.version,
        packageVersion: validated.manifest.version,
      });
    }
    const commits = collect({ fromSha: null, toSha: targetSha, repoRoot: cwd });
    const notes = buildReleaseNotes({
      channel: 'stable',
      version: parsedTag.version,
      sourceSha: targetSha,
      commits,
      previousSha: null,
    });
    const metadata = stageReleaseBundle({
      packageResult: loaded.packageResult,
      outDir,
      version: parsedTag.version,
      sourceSha: targetSha,
      channel: 'stable',
      tag: parsedTag.tag,
      releaseName,
      prerelease: false,
      notes,
      packageVersion: validated.manifest.version,
      verifiedAt,
      now: verifiedAt,
    });
    if (plan.mode === 'resume_draft') {
      const zipSize = statSync(path.join(path.resolve(outDir), metadata.packageAsset.name)).size;
      try {
        planReleaseRecovery(releases, {
          tag: parsedTag.tag,
          version: parsedTag.version,
          sourceSha: targetSha,
          releaseName,
          prerelease: false,
          payloadAssetNames: [packageAssetName(parsedTag.version)],
          expectedAssets: {
            [metadata.packageAsset.name]: { sha256: metadata.packageAsset.sha256, size: zipSize },
          },
        });
      } catch (error) {
        rmSync(path.resolve(outDir), { recursive: true, force: true });
        throw error;
      }
    }
    return {
      ok: true,
      event,
      publish: true,
      channel: 'stable',
      tag: parsedTag.tag,
      version: parsedTag.version,
      sourceSha: targetSha,
      releaseName,
      prerelease: false,
      recovery: {
        mode: plan.mode,
        reusedAssets: plan.reusedAssets,
        missingAssets: plan.missingAssets,
      },
      ci,
      metadata,
    };
  } finally {
    if (typeof loaded.cleanup === 'function') loaded.cleanup();
  }
}

/* ── publish（release job，最小写权限 + 签名密钥） ──────────────────────── */

export function publishRelease({
  metadata,
  bundleDir,
  outDir,
  repo,
  signingKey,
  publicKey,
  runGh,
  cwd = ROOT,
}) {
  requireSigningKeys({ signingKey, publicKey });
  validateReleaseMetadata(metadata);
  const repository = requireRepo(repo);
  if (typeof runGh !== 'function') fail('INVALID_ARGUMENT', 'publishRelease 需要 runGh');
  if (outDir === null || String(outDir).trim() === '') fail('INVALID_ARGUMENT', '必须提供 --out');

  const releases = listReleases({ repo: repository, runGh, cwd });
  const sourceZipPath = path.join(path.resolve(bundleDir), metadata.packageAsset.name);
  const preflightZipExpected = { sha256: metadata.packageAsset.sha256 };
  if (existsSync(sourceZipPath) && statSync(sourceZipPath).isFile()) {
    preflightZipExpected.size = statSync(sourceZipPath).size;
  }
  const preflightPlan = planReleaseRecovery(releases, {
    tag: metadata.tag,
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    releaseName: metadata.releaseName,
    prerelease: metadata.prerelease,
    payloadAssetNames: [metadata.packageAsset.name],
    expectedAssets: {
      [metadata.packageAsset.name]: preflightZipExpected,
    },
    repo: repository,
  });
  const requireExistingTag = metadata.channel === 'stable';
  assertRemoteTagTarget({
    repo: repository,
    tag: metadata.tag,
    expectedSha: metadata.sourceSha,
    requireExists: requireExistingTag,
    runGh,
    cwd,
    phase: 'publish-preflight',
  });

  const artifacts = createSignedReleaseArtifacts({
    metadata,
    bundleDir,
    outDir,
    signingKey,
    publicKey,
  });

  const resolvedOut = path.resolve(outDir);
  const expectedAssetDigests = {};
  const assetPaths = artifacts.assets.map((name) => {
    const assetPath = path.join(resolvedOut, name);
    if (!existsSync(assetPath) || !statSync(assetPath).isFile()) {
      fail('MISSING_RELEASE_ASSET', `待上传附件不存在：${assetPath}`, { assetPath });
    }
    const bytes = readFileSync(assetPath);
    expectedAssetDigests[name] = { sha256: sha256Hex(bytes), size: bytes.length };
    return assetPath;
  });

  let recoveryMode = preflightPlan.mode;
  let lockedReleaseId = preflightPlan.releaseId;
  let reusedAssets = preflightPlan.reusedAssets;
  let uploadedAssets = [];

  if (preflightPlan.mode === 'create') {
    assertRemoteTagTarget({
      repo: repository,
      tag: metadata.tag,
      expectedSha: metadata.sourceSha,
      requireExists: requireExistingTag,
      runGh,
      cwd,
      phase: 'publish-preflight',
    });
    const args = [
      'release', 'create', metadata.tag,
      '--repo', repository,
      '--target', metadata.sourceSha,
      '--title', metadata.releaseName,
      '--notes', metadata.notes,
    ];
    if (metadata.channel === 'stable') args.push('--verify-tag');
    if (metadata.prerelease) args.push('--prerelease');
    args.push(...assetPaths);
    runGh(args, { cwd });
    uploadedAssets = [...artifacts.assets];
  } else {
    let initialRecovery;
    try {
      planReleaseRecovery(releases, {
        tag: metadata.tag,
        version: metadata.version,
        sourceSha: metadata.sourceSha,
        releaseName: metadata.releaseName,
        prerelease: metadata.prerelease,
        payloadAssetNames: [metadata.packageAsset.name],
        expectedAssets: expectedAssetDigests,
        expectedReleaseId: lockedReleaseId,
        repo: repository,
      });
      initialRecovery = reverifyLockedDraftRelease({
        repo: repository,
        releaseId: lockedReleaseId,
        metadata,
        expectedAssetDigests,
        requireExactAllAssets: false,
        runGh,
        cwd,
        phase: 'recovery-before-upload',
      });
    } catch (error) {
      rmSync(resolvedOut, { recursive: true, force: true });
      throw error;
    }

    reusedAssets = [...initialRecovery.reusedAssets];
    let currentRecovery = initialRecovery;
    for (const assetName of initialRecovery.missingAssets) {
      if (uploadedAssets.length > 0) {
        currentRecovery = reverifyLockedDraftRelease({
          repo: repository,
          releaseId: lockedReleaseId,
          metadata,
          expectedAssetDigests,
          requireExactAllAssets: false,
          runGh,
          cwd,
          phase: 'recovery-before-upload',
        });
        if (!currentRecovery.missingAssets.includes(assetName)) continue;
      }
      const uploadUrl = buildAssetUploadUrl({
        repo: repository,
        releaseId: lockedReleaseId,
        uploadUrl: currentRecovery.release.uploadUrl,
        assetName,
      });
      runGh([
        'api',
        '--method', 'POST',
        '-H', 'Content-Type: application/octet-stream',
        '--input', path.join(resolvedOut, assetName),
        uploadUrl,
      ], { cwd });
      uploadedAssets.push(assetName);
    }

    try {
      reverifyLockedDraftRelease({
        repo: repository,
        releaseId: lockedReleaseId,
        metadata,
        expectedAssetDigests,
        requireExactAllAssets: true,
        runGh,
        cwd,
        phase: 'recovery-before-publish',
      });
    } catch (error) {
      if (uploadedAssets.length === 0) rmSync(resolvedOut, { recursive: true, force: true });
      throw error;
    }

    runGh([
      'api',
      '--method', 'PATCH',
      `repos/${repository}/releases/${lockedReleaseId}`,
      '-f', `tag_name=${metadata.tag}`,
      '-f', `target_commitish=${metadata.sourceSha}`,
      '-f', `name=${metadata.releaseName}`,
      '-f', `body=${metadata.notes}`,
      '-F', 'draft=false',
      '-F', `prerelease=${metadata.prerelease ? 'true' : 'false'}`,
    ], { cwd });
  }

  const readback = verifyPublishedRelease({
    repo: repository,
    tag: metadata.tag,
    metadata,
    runGh,
    cwd,
    expectedAssetDigests,
    expectedReleaseId: lockedReleaseId,
  });

  return {
    ok: true,
    tag: metadata.tag,
    releaseName: metadata.releaseName,
    channel: metadata.channel,
    version: metadata.version,
    sourceSha: metadata.sourceSha,
    prerelease: metadata.prerelease,
    assets: artifacts.assets,
    manifest: artifacts.manifest,
    recovery: {
      mode: recoveryMode,
      releaseId: lockedReleaseId,
      reusedAssets,
      uploadedAssets,
      serializationBoundary: CONCURRENCY_SERIALIZATION_BOUNDARY,
    },
    readback: {
      tag: readback.tagTarget.tag,
      sourceSha: readback.tagTarget.peeledSha,
      assets: readback.release.assets.map((asset) => asset.name).sort(),
    },
  };
}

/* ── CLI ────────────────────────────────────────────────────────────────── */

export function parseArgs(argv) {
  const args = argv.slice();
  const command = args.shift();
  if (!['verify', 'publish', 'sign-without-publish', 'resolve-bundle'].includes(command)) {
    fail('INVALID_ARGUMENT', `需要子命令 verify|publish|sign-without-publish|resolve-bundle，实际：${command ?? ''}`);
  }
  const options = {
    command,
    event: null,
    ref: null,
    sha: null,
    mainSha: null,
    tag: null,
    repo: null,
    out: null,
    bundle: null,
    bundlesRoot: null,
    runId: null,
    runAttempt: null,
    downloadOutcome: null,
    gh: 'gh',
    date: null,
    expectedSha: null,
    expectedChannel: null,
    expectedTag: null,
    expectedRunId: null,
    expectedRunAttempt: null,
    expectedFingerprint: null,
    maxSourceAgeSeconds: null,
    rehearsal: false,
  };
  const take = (flag) => {
    if (args.length === 0) fail('INVALID_ARGUMENT', `${flag} 缺少参数值`);
    return args.shift();
  };
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--event') options.event = take(arg);
    else if (arg === '--ref') options.ref = take(arg);
    else if (arg === '--sha') options.sha = take(arg);
    else if (arg === '--main-sha') options.mainSha = take(arg);
    else if (arg === '--tag') options.tag = take(arg);
    else if (arg === '--repo') options.repo = take(arg);
    else if (arg === '--out') options.out = take(arg);
    else if (arg === '--bundle') options.bundle = take(arg);
    else if (arg === '--bundles-root') options.bundlesRoot = take(arg);
    else if (arg === '--run-id') options.runId = take(arg);
    else if (arg === '--run-attempt') options.runAttempt = take(arg);
    else if (arg === '--download-outcome') options.downloadOutcome = take(arg);
    else if (arg === '--gh') options.gh = take(arg);
    else if (arg === '--date') options.date = take(arg);
    else if (arg === '--expected-sha') options.expectedSha = take(arg);
    else if (arg === '--expected-channel') options.expectedChannel = take(arg);
    else if (arg === '--expected-tag') options.expectedTag = take(arg);
    else if (arg === '--expected-run-id' || arg === '--expected-ci-run-id') options.expectedRunId = take(arg);
    else if (arg === '--expected-run-attempt' || arg === '--expected-ci-run-attempt') {
      options.expectedRunAttempt = take(arg);
    } else if (arg === '--expected-fingerprint' || arg === '--expected-key-fingerprint') {
      options.expectedFingerprint = take(arg);
    } else if (arg === '--max-source-age-seconds') options.maxSourceAgeSeconds = take(arg);
    else if (arg === '--rehearsal') options.rehearsal = true;
    else fail('INVALID_ARGUMENT', `未知参数：${arg}`);
  }
  if (options.rehearsal && command !== 'sign-without-publish') {
    fail('INVALID_ARGUMENT', `--rehearsal 仅适用于 sign-without-publish，${command} 拒绝覆盖参数`);
  }
  if (command === 'verify') {
    const disallowed = [
      ['bundle', '--bundle'],
      ['bundlesRoot', '--bundles-root'],
      ['runId', '--run-id'],
      ['runAttempt', '--run-attempt'],
      ['downloadOutcome', '--download-outcome'],
      ['expectedSha', '--expected-sha'],
      ['expectedChannel', '--expected-channel'],
      ['expectedTag', '--expected-tag'],
      ['expectedRunId', '--expected-run-id'],
      ['expectedRunAttempt', '--expected-run-attempt'],
      ['expectedFingerprint', '--expected-fingerprint'],
      ['maxSourceAgeSeconds', '--max-source-age-seconds'],
    ];
    for (const [key, flag] of disallowed) {
      if (options[key] !== null) {
        fail('INVALID_ARGUMENT', `${flag} 不适用于 verify，拒绝覆盖参数`);
      }
    }
  }
  return options;
}

function writeGithubOutput(values) {
  const target = process.env.GITHUB_OUTPUT;
  if (!target) return;
  const lines = Object.entries(values)
    .map(([key, value]) => `${key}=${String(value ?? '').replace(/\r?\n/g, ' ')}\n`)
    .join('');
  appendFileSync(target, lines);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`release-automation: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  try {
    if (options.command === 'verify') {
      const result = verifyRelease({
        event: options.event,
        ref: options.ref,
        sha: options.sha,
        mainSha: options.mainSha,
        tag: options.tag,
        repo: options.repo,
        outDir: options.out,
        date: options.date,
        ghCommand: options.gh,
      });
      writeGithubOutput({
        publish: result.publish ? 'true' : 'false',
        bundle_ready: (result.bundleReady === true || result.publish === true) ? 'true' : 'false',
        mode: result.mode ?? (result.publish ? 'publish' : 'none'),
        tag: result.tag ?? '',
        source_sha: result.sourceSha ?? '',
        channel: result.channel ?? '',
        ci_run_id: result.ci?.runId ?? '',
        ci_run_attempt: result.ci?.attempt ?? '',
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (options.command === 'resolve-bundle') {
      if (options.bundlesRoot === null) {
        fail('INVALID_ARGUMENT', 'resolve-bundle 需要 --bundles-root');
      }
      if (options.downloadOutcome === null || String(options.downloadOutcome).trim() === '') {
        fail('INVALID_ARGUMENT', 'resolve-bundle 需要非空 --download-outcome（success|failure）');
      }
      const result = resolveVerifiedBundle({
        bundlesRoot: options.bundlesRoot,
        runId: options.runId,
        runAttempt: options.runAttempt,
        expectedSha: options.expectedSha,
        expectedChannel: options.expectedChannel,
        expectedTag: options.expectedTag,
        expectedCiRunId: options.expectedRunId,
        expectedCiRunAttempt: options.expectedRunAttempt,
        downloadOutcome: options.downloadOutcome,
      });
      writeGithubOutput({
        bundle_dir: result.bundleDir ?? '',
        bundle_artifact: result.artifactName,
        bundle_attempt: result.attempt,
        bundle_reused_previous_attempt: result.reusedPreviousAttempt ? 'true' : 'false',
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (options.command === 'sign-without-publish') {
      if (options.bundle === null || options.out === null) {
        fail('INVALID_ARGUMENT', 'sign-without-publish 需要 --bundle、--out');
      }
      const metadataPath = path.join(path.resolve(options.bundle), METADATA_NAME);
      const metadata = readJsonFile(metadataPath, METADATA_NAME);
      const result = signReleaseWithoutPublish({
        metadata,
        bundleDir: options.bundle,
        outDir: options.out,
        signingKey: process.env.RELEASE_SIGNING_KEY,
        publicKey: process.env.RELEASE_PUBLIC_KEY,
        rehearsal: options.rehearsal,
        expectedSha: options.expectedSha,
        expectedChannel: options.expectedChannel,
        expectedTag: options.expectedTag,
        expectedRunId: options.expectedRunId,
        expectedRunAttempt: options.expectedRunAttempt,
        expectedFingerprint: options.expectedFingerprint,
        maxSourceAgeSeconds: options.maxSourceAgeSeconds,
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return;
    }
    if (options.bundle === null || options.out === null || options.repo === null) {
      fail('INVALID_ARGUMENT', 'publish 需要 --bundle、--out、--repo');
    }
    const metadataPath = path.join(path.resolve(options.bundle), METADATA_NAME);
    const metadata = readJsonFile(metadataPath, METADATA_NAME);
    const result = publishRelease({
      metadata,
      bundleDir: options.bundle,
      outDir: options.out,
      repo: options.repo,
      signingKey: process.env.RELEASE_SIGNING_KEY,
      publicKey: process.env.RELEASE_PUBLIC_KEY,
      runGh: defaultRunGhFactory(options.gh),
      cwd: ROOT,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const errorCode = typeof error?.code === 'string' ? error.code : '';
    const code = errorCode !== '' ? ` [${errorCode}]` : '';
    console.error(`release-automation: ${message}${code}`);
    if (['RELEASE_BUNDLE_UNAVAILABLE', 'RELEASE_BUNDLE_DOWNLOAD_FAILED', 'AMBIGUOUS_RELEASE_BUNDLE'].includes(errorCode)
      && error?.details !== null && typeof error?.details === 'object') {
      console.error(`release-automation-details: ${JSON.stringify(error.details)}`);
    }
    process.exit(1);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
