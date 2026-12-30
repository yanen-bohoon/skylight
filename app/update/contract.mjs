import { createHash, createPublicKey, verify } from 'node:crypto';

/**
 * 客户端自动更新清单/签名契约（与 item 259 发布端共享）。
 *
 * `release-manifest.json` 至少包含：
 *   { schemaVersion: 1, version, sourceSha, channel: 'stable' | 'nightly', notes,
 *     assets: [{ name, sha256, signature }] }
 *
 * 签名口径（客户端 fail-closed 校验）：
 * - 清单分离签名：`release-manifest.json.sig` 是原始 64 字节 Ed25519 分离签名，
 *   对 `release-manifest.json` 精确字节签名（兼容 base64 文本载荷）；
 * - 每个附件：`assets[].signature` 是对该附件原始字节的 Ed25519 签名（base64），
 *   同时校验 `assets[].sha256` 与附件字节的 SHA-256；
 * - 可信公钥未配置、格式非法或任何验签/摘要失败都只报告不可用/拒绝，不执行安装。
 */

export const MANIFEST_SCHEMA_VERSION = 1;
export const SUPPORTED_CHANNELS = Object.freeze(['stable', 'nightly']);
export const DEFAULT_CHANNEL = 'stable';
export const MAX_MANIFEST_BYTES = 1024 * 1024;
export const MAX_ASSET_BYTES = 512 * 1024 * 1024;

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const SHA256_RE = /^[0-9a-f]{64}$/i;
const SOURCE_SHA_RE = /^[0-9a-f]{40}$/i;
const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// RFC 8410 Ed25519 SPKI 前缀（固定 12 字节）+ 32 字节裸公钥。
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export class UpdateError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details = null) {
  throw new UpdateError(code, message, details);
}

/** 默认稳定版；显式 nightly 才进入夜间通道；其它值一律拒绝。 */
export function resolveChannel(value) {
  if (value === undefined || value === null) return DEFAULT_CHANNEL;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === '') return DEFAULT_CHANNEL;
  if (!SUPPORTED_CHANNELS.includes(normalized)) {
    fail('channel-invalid', `不支持的更新通道：${value}`, { value });
  }
  return normalized;
}

/** 解析可信 Ed25519 公钥：SPKI PEM、64 位十六进制裸公钥或 32 字节 base64 裸公钥。 */
export function parseTrustedPublicKey(raw) {
  // 与发布端（RELEASE_PUBLIC_KEY）同口径：PEM（允许环境变量里的字面量 \n）、
  // 32 字节裸 Ed25519 公钥 base64/hex，或完整 SPKI DER base64。
  const value = typeof raw === 'string' ? raw.trim().replace(/\\n/g, '\n') : '';
  if (value === '') fail('trusted-public-key-invalid', '未配置可信更新公钥', { reason: 'empty' });
  try {
    if (value.includes('-----BEGIN PUBLIC KEY-----')) {
      const key = createPublicKey({ key: value, format: 'pem', type: 'spki' });
      if (key.asymmetricKeyType !== 'ed25519') {
        fail('trusted-public-key-invalid', '可信更新公钥必须是 Ed25519', { type: key.asymmetricKeyType });
      }
      return key;
    }
    let rawBytes;
    if (/^[0-9a-fA-F]{64}$/.test(value)) {
      rawBytes = Buffer.from(value, 'hex');
    } else if (BASE64_RE.test(value)) {
      rawBytes = Buffer.from(value, 'base64');
    } else {
      fail('trusted-public-key-invalid', '可信更新公钥格式非法', { reason: 'format' });
    }
    const der = rawBytes.length === 32
      ? Buffer.concat([ED25519_SPKI_PREFIX, rawBytes])
      : rawBytes;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') {
      fail('trusted-public-key-invalid', '可信更新公钥必须是 Ed25519', { type: key.asymmetricKeyType });
    }
    return key;
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    fail('trusted-public-key-invalid', `可信更新公钥无法解析：${error.message}`);
  }
}

/** 公钥指纹（SPKI DER 的 SHA-256），只用于状态/诊断，不落盘私钥材料。 */
export function keyFingerprint(key) {
  const der = key.export({ format: 'der', type: 'spki' });
  return createHash('sha256').update(der).digest('hex');
}

/** 解码 Ed25519 独立签名（64 字节；base64 或 128 位十六进制）。 */
export function decodeEd25519Signature(value) {
  if (Buffer.isBuffer(value) && value.length === 64) return Buffer.from(value);
  const text = Buffer.isBuffer(value)
    ? value.toString('utf8').trim()
    : (typeof value === 'string' ? value.trim() : '');
  if (text === '') fail('signature-invalid', '签名为空');
  let bytes;
  if (/^[0-9a-fA-F]{128}$/.test(text)) {
    bytes = Buffer.from(text, 'hex');
  } else if (BASE64_RE.test(text)) {
    bytes = Buffer.from(text, 'base64');
  } else {
    fail('signature-invalid', '签名不是有效 base64/hex 或 64 字节原始签名');
  }
  if (bytes.length !== 64) {
    fail('signature-invalid', `Ed25519 签名长度必须为 64 字节，实际 ${bytes.length}`);
  }
  return bytes;
}

/** 纯验签：任何异常都按验签失败返回 false。 */
export function verifyEd25519Signature(publicKey, message, signature) {
  try {
    const key = typeof publicKey === 'string' ? parseTrustedPublicKey(publicKey) : publicKey;
    const sig = Buffer.isBuffer(signature) ? signature : decodeEd25519Signature(signature);
    return verify(null, Buffer.from(message), key, sig) === true;
  } catch {
    return false;
  }
}

function validateAsset(asset, index) {
  if (asset === null || typeof asset !== 'object' || Array.isArray(asset)) {
    fail('manifest-schema-invalid', `assets[${index}] 必须是对象`);
  }
  const name = typeof asset.name === 'string' ? asset.name : '';
  if (name === '' || !ASSET_NAME_RE.test(name) || name === '.' || name === '..') {
    fail('manifest-schema-invalid', `assets[${index}].name 非法`, { name: asset.name });
  }
  const sha256 = typeof asset.sha256 === 'string' ? asset.sha256.trim().toLowerCase() : '';
  if (!SHA256_RE.test(sha256)) {
    fail('manifest-schema-invalid', `assets[${index}].sha256 非法`, { name });
  }
  const signature = typeof asset.signature === 'string' ? asset.signature.trim() : '';
  if (signature === '') {
    fail('manifest-schema-invalid', `assets[${index}].signature 为空`, { name });
  }
  return { name, sha256, signature };
}

/** 清单结构校验（不验签；调用方必须先用 parseSignedReleaseManifest 验签）。 */
export function validateReleaseManifest(value, { expectedChannel = null } = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('manifest-schema-invalid', 'release-manifest.json 必须是对象');
  }
  if (value.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    fail('manifest-schema-invalid', `不支持的清单 schemaVersion：${value.schemaVersion}`, { schemaVersion: value.schemaVersion });
  }
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  if (version === '' || !SEMVER_RE.test(version)) {
    fail('manifest-schema-invalid', `清单 version 非法：${value.version}`, { version: value.version });
  }
  const sourceSha = typeof value.sourceSha === 'string' ? value.sourceSha.trim().toLowerCase() : '';
  if (!SOURCE_SHA_RE.test(sourceSha)) {
    fail('manifest-schema-invalid', '清单 sourceSha 必须是 40 位十六进制提交', { sourceSha: value.sourceSha });
  }
  const channel = typeof value.channel === 'string' ? value.channel.trim().toLowerCase() : '';
  if (!SUPPORTED_CHANNELS.includes(channel)) {
    fail('manifest-schema-invalid', `清单 channel 非法：${value.channel}`, { channel: value.channel });
  }
  if (typeof value.notes !== 'string') {
    fail('manifest-schema-invalid', '清单 notes 必须是字符串');
  }
  if (!Array.isArray(value.assets) || value.assets.length === 0) {
    fail('manifest-schema-invalid', '清单 assets 必须是非空数组');
  }
  const assets = value.assets.map(validateAsset);
  const seen = new Set();
  for (const asset of assets) {
    if (seen.has(asset.name)) fail('manifest-schema-invalid', `清单资产名重复：${asset.name}`, { name: asset.name });
    seen.add(asset.name);
  }
  if (expectedChannel !== null && expectedChannel !== undefined) {
    const expected = resolveChannel(expectedChannel);
    if (channel !== expected) {
      fail('channel-mismatch', `清单通道 ${channel} 与请求通道 ${expected} 不一致`, { expected, actual: channel });
    }
  }
  return { schemaVersion: MANIFEST_SCHEMA_VERSION, version, sourceSha, channel, notes: value.notes, assets };
}

/** 先验清单分离签名，再解析/校验清单。 */
export function parseSignedReleaseManifest(manifestBytes, signatureBytes, publicKey, { expectedChannel = null } = {}) {
  const bytes = Buffer.isBuffer(manifestBytes) ? manifestBytes : Buffer.from(manifestBytes ?? '');
  if (bytes.length === 0 || bytes.length > MAX_MANIFEST_BYTES) {
    fail('manifest-schema-invalid', `清单大小非法：${bytes.length}`);
  }
  const key = typeof publicKey === 'string' ? parseTrustedPublicKey(publicKey) : publicKey;
  if (key === null || typeof key !== 'object' || key.asymmetricKeyType !== 'ed25519') {
    fail('trusted-public-key-invalid', '可信更新公钥无效');
  }
  let signature;
  try {
    signature = decodeEd25519Signature(signatureBytes);
  } catch (error) {
    if (error instanceof UpdateError) throw error;
    fail('signature-invalid', '清单签名无法解码');
  }
  if (!verifyEd25519Signature(key, bytes, signature)) {
    fail('manifest-signature-invalid', 'release-manifest.json 的 Ed25519 分离签名校验失败');
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    fail('manifest-schema-invalid', `release-manifest.json 不是有效 JSON：${error.message}`);
  }
  return validateReleaseManifest(parsed, { expectedChannel });
}

/** 按平台选择 Windows x64 发布包（zip）；无匹配或匹配多个都失败关闭。 */
export function selectWindowsAsset(manifest, { platform = 'win32', arch = 'x64' } = {}) {
  if (manifest === null || typeof manifest !== 'object' || !Array.isArray(manifest.assets)) {
    fail('manifest-schema-invalid', '清单缺少 assets');
  }
  if (platform !== 'win32' || arch !== 'x64') {
    fail('asset-not-found', `不支持的更新平台：${platform}/${arch}`);
  }
  const zips = manifest.assets.filter((asset) => typeof asset?.name === 'string' && asset.name.toLowerCase().endsWith('.zip'));
  const matches = zips.filter((asset) => /(?:windows|win)[-_.]?(?:x64|amd64)|(?:x64|amd64)[-_.]?(?:windows|win)/i.test(asset.name));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    fail('asset-ambiguous', '清单中存在多个 Windows x64 发布包附件', {
      assets: matches.map((asset) => asset.name),
    });
  }
  // 兼容发布端只放一个无平台后缀 zip 的清单（清单本身已由可信公钥签名）。
  if (zips.length === 1) return zips[0];
  fail('asset-not-found', '清单中没有唯一的 Windows x64 发布包附件', {
    assets: manifest.assets.map((asset) => asset?.name),
  });
}

function parseSemver(value) {
  const text = String(value ?? '').trim();
  const match = SEMVER_RE.exec(text);
  if (match === null) fail('version-invalid', `版本号非法：${value}`, { value });
  return {
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(left, right) {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  const count = Math.max(left.length, right.length);
  for (let index = 0; index < count; index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const diff = BigInt(a) - BigInt(b);
      if (diff !== 0n) return diff < 0n ? -1 : 1;
    } else if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1;
    } else if (a !== b) {
      return a < b ? -1 : 1;
    }
  }
  return 0;
}

/** SemVer 2.0 顺序比较（忽略 build metadata）。 */
export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  for (const field of ['major', 'minor', 'patch']) {
    if (a[field] !== b[field]) return a[field] < b[field] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

export function parseVersionFile(text) {
  const result = {};
  const seen = new Set();
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    if (seen.has(key)) {
      fail('package-version-invalid', `VERSION 字段重复：${key}`, { field: key });
    }
    seen.add(key);
    result[key] = trimmed.slice(separator + 1).trim();
  }
  return result;
}

/** 夜间版清单版本 `X.Y.Z-nightly.YYYYMMDD` 对应的发布包基础版本 `X.Y.Z`。 */
export function releaseBaseVersion(version) {
  const text = String(version ?? '').trim();
  const match = /^(.+)-nightly\.[0-9A-Za-z.-]+$/.exec(text);
  return match === null ? text : match[1];
}

/** 清单版本允许的发布包 payload/VERSION 版本集合（nightly 沿用 package.json 基础版本）。 */
export function packageVersionsForManifest(manifest) {
  const versions = new Set([manifest.version]);
  if (manifest.channel === 'nightly') {
    const base = releaseBaseVersion(manifest.version);
    if (base !== manifest.version) versions.add(base);
  }
  return [...versions];
}

/**
 * 锁定发布包 payload/VERSION 与已签名清单的一致性：
 * - stable: version 必须等于清单 version；nightly: 接受清单 version 或基础版本 X.Y.Z
 *   （item 259 nightly 产物 payload/VERSION/package-manifest 仍是 package.json 的 X.Y.Z）；
 * - sourceDirty 必须是 false（大小写不敏感：b7-build-release.ps1 在 PowerShell 中输出
 *   `False`，fetch-release-package 也按大小写不敏感校验；true/缺失一律拒绝）；
 * - sourceHead 必须存在且等于清单 sourceSha。
 */
export function validatePackageVersion({ versionText, manifest }) {
  const parsed = parseVersionFile(versionText);
  if (parsed.product !== undefined && parsed.product !== 'Skylight') {
    fail('package-version-mismatch', `发布包 product 非法：${parsed.product}`);
  }
  if (String(parsed.sourceDirty ?? '').trim().toLowerCase() !== 'false') {
    fail('package-release-dirty', '发布包不是干净工作树正式包（sourceDirty 必须为 false）', {
      sourceDirty: parsed.sourceDirty ?? null,
    });
  }
  const sourceHead = String(parsed.sourceHead ?? '').trim().toLowerCase();
  if (!SOURCE_SHA_RE.test(sourceHead) || sourceHead !== String(manifest.sourceSha).toLowerCase()) {
    fail('package-source-mismatch', '发布包 sourceHead 与已签名清单 sourceSha 不一致', {
      sourceHead: parsed.sourceHead ?? null,
    });
  }
  const allowed = packageVersionsForManifest(manifest);
  if (!allowed.includes(parsed.version)) {
    fail('package-version-mismatch', `发布包 version ${parsed.version} 与清单 ${manifest.version} 不一致`, {
      packageVersion: parsed.version ?? null,
      allowed,
    });
  }
  return parsed;
}

/**
 * 清单版本相对当前安装版本的顺序（>0 才更新）：
 * - 同一通道按 SemVer（nightly 日期序号可比较）；
 * - stable → nightly 显式切换：同基础版本也允许一次升级（Nightly 可选 opt-in）；
 * - nightly → stable：SemVer 认为 stable 高于同基础版本 prerelease，允许切回稳定版。
 */
export function compareReleaseVersions(manifest, current) {
  const currentVersion = typeof current === 'string'
    ? current
    : String(current?.version ?? '');
  const currentChannel = typeof current === 'object' && current !== null ? current.channel ?? null : null;
  const order = compareSemver(manifest.version, currentVersion);
  if (order !== 0) {
    if (manifest.channel === 'nightly' && currentChannel !== 'nightly'
      && order < 0 && manifest.version !== currentVersion) {
      const baseOrder = compareSemver(releaseBaseVersion(manifest.version), releaseBaseVersion(currentVersion));
      if (baseOrder > 0) return 1;
      if (baseOrder === 0) return 1;
    }
    return order;
  }
  return 0;
}

/** 清单 URL：feedUrl 支持 `{channel}` 占位；否则为 `<feedUrl>/<channel>/release-manifest.json`。 */
export function manifestUrlForChannel(feedUrl, channel) {
  const selected = resolveChannel(channel);
  const base = String(feedUrl ?? '').trim().replace(/\/+$/, '');
  if (base === '') fail('feed-url-missing', '未配置更新源地址');
  if (base.includes('{channel}')) return base.split('{channel}').join(selected);
  return `${base}/${selected}/release-manifest.json`;
}

function isLoopbackHostname(hostname) {
  const value = String(hostname ?? '').trim().toLowerCase();
  return value === 'localhost' || value === '127.0.0.1' || value === '::1' || value === '[::1]';
}

/**
 * 生产更新源必须 HTTPS；只有显式 testMode 且指向本机回环地址时允许 HTTP
 * （隔离演练的本地假发布源；禁止 HTTP 公网/局域网源）。
 */
export function assertFeedUrlAllowed(raw, { testMode = false } = {}) {
  let url;
  try {
    url = raw instanceof URL ? raw : new URL(String(raw ?? '').trim());
  } catch (error) {
    fail('feed-url-invalid', `更新源地址非法：${error.message}`);
  }
  if (url.username !== '' || url.password !== '') {
    fail('feed-url-insecure', '更新源地址不得携带凭据');
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol === 'http:' && testMode === true && isLoopbackHostname(url.hostname)) return url;
  fail('feed-url-insecure', `更新源必须使用 HTTPS${testMode ? '（测试模式仅允许本机回环 HTTP）' : ''}`, {
    protocol: url.protocol,
    hostname: url.hostname,
  });
}
