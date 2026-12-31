import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildRunListArgs } from '../scripts/ci/fetch-release-package.mjs';
import {
  BUNDLE_ARTIFACT_PREFIX,
  CHECKSUMS_NAME,
  CONCURRENCY_SERIALIZATION_BOUNDARY,
  EXPECTED_MAIN_CI_JOBS,
  MANIFEST_NAME,
  MANIFEST_SIGNATURE_NAME,
  METADATA_NAME,
  ReleaseAutomationError,
  allowedPublicAssets,
  assertAssetAllowlist,
  assertNoConflictingRelease,
  assertRemoteTagTarget,
  assertTagOnMain,
  buildAssetUploadUrl,
  buildReleaseManifest,
  buildReleaseNotes,
  createSignedReleaseArtifacts,
  createZipFromDirectory,
  formatUtcDate,
  getReleaseById,
  nightlyChangeDecision,
  nightlyTag,
  nightlyVersion,
  packageAssetName,
  parseBundleArtifactAttempt,
  parseNightlyTag,
  parseStableTag,
  planReleaseRecovery,
  publishRelease,
  requireSigningKeys,
  resolveVerifiedBundle,
  resolveVerifiedBundleCandidates,
  selectLatestNightlyRelease,
  serializeManifest,
  sha256Hex,
  signReleaseWithoutPublish,
  stageReleaseBundle,
  validateReleaseManifest,
  verifyMainCiGreen,
  verifyPublishedRelease,
  verifyRelease,
  WORKFLOW_DISPATCH_MAPPING,
  WORKFLOW_DISPATCH_REF,
} from '../scripts/ci/release-automation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'release-automation.mjs');
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release-automation.yml');
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const VERSION = '0.5.0';
const REPO = 'example/skylight';
const NIGHTLY_DATE = '20261229';
const NIGHTLY_VERSION = `${VERSION}-nightly.${NIGHTLY_DATE}`;
const NIGHTLY_TAG = `nightly-${NIGHTLY_DATE}-${SHA}`;
const PACKAGE_NAME = '明窗 0.5.0 正式包';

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

function generateSigningKeys() {
  const pair = generateKeyPairSync('ed25519');
  return {
    signingKey: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey: pair.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
    signingKeyDer: pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'),
    publicKeyDer: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    publicKeyObj: pair.publicKey,
  };
}

function makePackageFixture(t, {
  sha = SHA,
  version = VERSION,
  runId = '52228414005',
  attempt = 1,
  runAttempt = attempt,
  expiresAt = '2099-01-01T00:00:00Z',
} = {}) {
  const base = tempDir(t, 'release-automation-pkg-');
  const packageRoot = path.join(base, PACKAGE_NAME);
  write(packageRoot, 'package-manifest.json', JSON.stringify({
    product: 'Skylight',
    version,
    sourceHead: sha,
    sourceDirty: false,
    files: [{ path: 'payload/VERSION', bytes: 10, sha256: 'c'.repeat(64) }],
    fileCount: 1,
    totalBytes: 10,
  }, null, 2));
  write(packageRoot, 'payload/VERSION', `version=${version}\nsourceHead=${sha}\nsourceDirty=false\n`);
  write(packageRoot, 'install.ps1', '# install.ps1\n');
  const packageResult = {
    ok: true,
    branch: 'main',
    workflow: 'main-push-ci.yml',
    headSha: sha,
    runId,
    attempt,
    runAttempt,
    artifactName: `skylight-windows-release-${runId}-${attempt}`,
    packageRoot,
    sourceHead: sha,
    sourceDirty: false,
    validatedSourceHead: sha,
    fileCount: 1,
    totalBytes: 10,
    validation: { status: 0, output: 'release package ok' },
  };
  if (expiresAt !== undefined) packageResult.expiresAt = expiresAt;
  return { packageRoot, packageResult };
}

function makeRepoRoot(t, version = VERSION) {
  const dir = tempDir(t, 'release-automation-repo-');
  write(dir, 'package.json', JSON.stringify({ name: '@local/skylight', version }));
  return dir;
}

function runFixture(sha = SHA, overrides = {}) {
  return {
    databaseId: '52228414005',
    headSha: sha,
    headBranch: 'main',
    attempt: 1,
    status: 'completed',
    conclusion: 'success',
    workflowName: 'Main Push CI',
    createdAt: '2026-12-29T01:00:00Z',
    url: 'https://github.com/example/skylight/actions/runs/52228414005',
    ...overrides,
  };
}

function jobsFixture(overrides = {}) {
  return EXPECTED_MAIN_CI_JOBS.map((name) => ({
    name,
    status: 'completed',
    conclusion: 'success',
    ...(overrides[name] ?? {}),
  }));
}

function releaseFixture({
  id = 1,
  tag,
  name = tag,
  targetCommitish = '',
  prerelease = false,
  draft = false,
  publishedAt = '2026-12-28T00:00:00Z',
  assets = [],
  uploadUrl = undefined,
}) {
  const record = {
    id,
    tag_name: tag,
    name,
    prerelease,
    draft,
    published_at: draft ? null : publishedAt,
    created_at: publishedAt,
    assets: Array.isArray(assets)
      ? assets.map((asset) => {
        if (typeof asset === 'string') return { name: asset };
        if (asset === null || typeof asset !== 'object') return asset;
        return { ...asset };
      })
      : assets,
  };
  if (targetCommitish !== undefined) record.target_commitish = targetCommitish;
  if (uploadUrl !== undefined) record.upload_url = uploadUrl;
  return record;
}

function makeGh({
  releases = [],
  runs = null,
  view = null,
  recorded = [],
  tagRefs = {},
  tagObjects = {},
  releaseReadbacks = null,
  mutateAfterReleaseCreate = null,
} = {}) {
  const state = {
    tagRefs: new Map(Object.entries(tagRefs).map(([tagName, ref]) => [tagName, { ...ref }])),
    published: new Map(),
  };
  const optionValue = (args, flag) => {
    const index = args.indexOf(flag);
    return index === -1 ? null : args[index + 1];
  };
  return (args) => {
    recorded.push(args);
    if (args[0] === 'api') {
      const endpoint = args.find((arg) => typeof arg === 'string' && arg.startsWith('repos/')) ?? '';
      if (endpoint.includes('/releases?per_page=')) return JSON.stringify([releases]);
      if (endpoint.includes('/git/matching-refs/tags/')) {
        const tag = decodeURIComponent(endpoint.split('/git/matching-refs/tags/')[1]);
        const ref = state.tagRefs.get(tag);
        if (!ref) return JSON.stringify([]);
        return JSON.stringify([{
          ref: `refs/tags/${tag}`,
          object: { sha: ref.sha, type: ref.type ?? 'commit' },
        }]);
      }
      if (/\/git\/tags\/[0-9a-f]{40}$/.test(endpoint)) {
        const objectSha = endpoint.split('/').pop();
        const tagObject = tagObjects[objectSha];
        if (!tagObject) throw new Error(`unexpected git tag object: ${objectSha}`);
        return JSON.stringify(tagObject);
      }
      if (endpoint.includes('/releases/tags/')) {
        const tag = decodeURIComponent(endpoint.split('/releases/tags/')[1]);
        if (releaseReadbacks !== null && Object.hasOwn(releaseReadbacks, tag)) {
          return JSON.stringify(releaseReadbacks[tag]);
        }
        const created = state.published.get(tag);
        if (!created) throw new Error(`release not found: ${tag}`);
        return JSON.stringify(created);
      }
      throw new Error(`unexpected gh api endpoint: ${endpoint}`);
    }
    if (args[0] === 'run' && args[1] === 'list') {
      return JSON.stringify(runs ?? [runFixture()]);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      return JSON.stringify(view ?? {
        status: 'completed',
        conclusion: 'success',
        jobs: jobsFixture(),
      });
    }
    if (args[0] === 'release' && args[1] === 'create') {
      const tag = args[2];
      const target = optionValue(args, '--target');
      if (!state.tagRefs.has(tag) && target) state.tagRefs.set(tag, { sha: target, type: 'commit' });
      const created = {
        id: state.published.size + 1,
        tag_name: tag,
        target_commitish: target ?? '',
        name: optionValue(args, '--title'),
        prerelease: args.includes('--prerelease'),
        draft: false,
        published_at: '2026-12-29T00:00:00Z',
        assets: args
          .filter((arg) => typeof arg === 'string' && path.isAbsolute(arg))
          .map((arg) => {
            const bytes = readFileSync(arg);
            return {
              name: path.basename(arg),
              state: 'uploaded',
              size: bytes.length,
              digest: `sha256:${sha256Hex(bytes)}`,
            };
          }),
      };
      state.published.set(tag, created);
      if (typeof mutateAfterReleaseCreate === 'function') {
        mutateAfterReleaseCreate({ state, created, tag });
      }
      return '';
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
}

function makeBundle(t, {
  channel = 'stable',
  version = VERSION,
  packageVersion = VERSION,
  sourceSha = SHA,
  tag = 'v0.5.0',
  releaseName = `Skylight ${VERSION}`,
  prerelease = false,
  packageSha = sourceSha,
  runId = '52228414005',
  attempt = 1,
  runAttempt = attempt,
  expiresAt = '2099-01-01T00:00:00Z',
  verifiedAt = new Date().toISOString(),
} = {}) {
  const fixture = makePackageFixture(t, {
    sha: packageSha,
    version: packageVersion,
    runId,
    attempt,
    runAttempt,
    expiresAt,
  });
  const bundleDir = path.join(tempDir(t, 'release-automation-bundle-'), 'bundle');
  const metadata = stageReleaseBundle({
    packageResult: fixture.packageResult,
    outDir: bundleDir,
    version,
    sourceSha,
    channel,
    tag,
    releaseName,
    prerelease,
    notes: buildReleaseNotes({
      channel,
      version,
      sourceSha,
      commits: ['feat: release test'],
      previousSha: null,
    }),
    packageVersion,
    verifiedAt,
  });
  return { ...fixture, bundleDir, metadata };
}

function placeBundle(root, artifactName, bundle) {
  const dir = path.join(root, artifactName);
  cpSync(bundle.bundleDir, dir, { recursive: true });
  return dir;
}

function extractJob(source, jobName) {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const start = lines.findIndex((line) => line === `  ${jobName}:`);
  assert.notEqual(start, -1, `缺少 job ${jobName}`);
  const body = [lines[start]];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line.trim() !== '' && /^\S/.test(line)) break;
    if (line.trim() !== '' && /^  [A-Za-z0-9_-]+:\s*$/.test(line)) break;
    body.push(line);
  }
  return body.join('\n');
}

function readZipEntries(zipPath) {
  const buffer = readFileSync(zipPath);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= 0; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  assert.notEqual(eocd, -1, 'ZIP 缺少 EOCD');
  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(cursor), 0x02014b50);
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const payload = buffer.subarray(dataStart, dataStart + compressedSize);
    entries.set(name, method === 8 ? inflateRawSync(payload) : Buffer.from(payload));
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test('标签与 nightly 版本解析严格：仅 vX.Y.Z 正式标签与 nightly-YYYYMMDD-<sha>', () => {
  assert.deepEqual(parseStableTag('v0.5.0'), {
    tag: 'v0.5.0', version: '0.5.0', major: 0, minor: 5, patch: 0,
  });
  for (const invalid of ['0.5.0', 'v0.5', 'v0.5.0-rc1', 'v01.2.3', `nightly-${NIGHTLY_DATE}-${SHA}`]) {
    assert.throws(() => parseStableTag(invalid), /INVALID_TAG|标签必须/, invalid);
  }
  assert.equal(nightlyVersion(VERSION, NIGHTLY_DATE), NIGHTLY_VERSION);
  assert.equal(nightlyTag(NIGHTLY_DATE, SHA), NIGHTLY_TAG);
  assert.deepEqual(parseNightlyTag(NIGHTLY_TAG), { tag: NIGHTLY_TAG, date: NIGHTLY_DATE, sourceSha: SHA });
  assert.throws(() => parseNightlyTag(`nightly-${NIGHTLY_DATE}-short`), /nightly 标签格式非法/);
  assert.throws(() => nightlyVersion(VERSION, '2026-12-29'), /YYYYMMDD/);
  assert.equal(formatUtcDate(new Date('2026-12-29T23:59:59Z')), NIGHTLY_DATE);
});

test('PR 只验证不发布：verifyRelease(pull_request) 不调用 gh，workflow 权限与 job 隔离', (t) => {
  const recorded = [];
  const result = verifyRelease({
    event: 'pull_request',
    sha: SHA,
    tag: 'v0.5.0',
    repo: REPO,
    outDir: path.join(tempDir(t, 'release-pr-'), 'out'),
    runGh: (args) => {
      recorded.push(args);
      throw new Error('PR 事件不得接触 GitHub 写接口');
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.publish, false);
  assert.equal(result.reason, 'PULL_REQUEST_VERIFY_ONLY');
  assert.deepEqual(recorded, []);

  const source = readFileSync(WORKFLOW, 'utf8');
  assert.match(source, /^on:\s*$/m);
  assert.match(source, /pull_request:\s*\n\s*branches:\s*\[main\]/);
  assert.match(source, /schedule:\s*\n\s*-\s*cron:\s*'17 3 \* \* \*'/);
  assert.match(source, /push:\s*\n\s*tags:\s*\n\s*-\s*'v\*\.\*\.\*'/);
  assert.match(source, /^permissions:\s*\n\s*contents:\s*read/m);

  const verifyJob = extractJob(source, 'verify');
  assert.match(verifyJob, /permissions:\s*\n\s*contents:\s*read\s*\n\s*actions:\s*read/);
  assert.doesNotMatch(verifyJob, /contents:\s*write/);
  assert.doesNotMatch(verifyJob, /actions:\s*write/);
  assert.doesNotMatch(verifyJob, /RELEASE_SIGNING_KEY/);
  assert.doesNotMatch(verifyJob, /RELEASE_PUBLIC_KEY/);
  assert.match(verifyJob, /if:\s*steps\.plan\.outputs\.bundle_ready == 'true'/);
  assert.match(verifyJob, /bundle_ready:\s*\$\{\{\s*steps\.plan\.outputs\.bundle_ready\s*\}\}/);
  assert.match(verifyJob, /mode:\s*\$\{\{\s*steps\.plan\.outputs\.mode\s*\}\}/);
  assert.match(verifyJob, /node scripts\/ci\/release-automation\.mjs verify/);

  const signJob = extractJob(source, 'sign-only');
  assert.match(signJob, /needs:\s*verify/);
  assert.match(signJob, /if:\s*needs\.verify\.outputs\.bundle_ready == 'true'/);
  assert.match(signJob, /github\.event_name == 'schedule'/);
  assert.match(signJob, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.doesNotMatch(signJob, /pull_request/);
  assert.match(signJob, /environment:\s*release/);
  assert.match(signJob, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(signJob, /contents:\s*write/);
  assert.doesNotMatch(signJob, /actions:\s*write/);
  assert.match(signJob, /RELEASE_SIGNING_KEY:\s*\$\{\{\s*secrets\.RELEASE_SIGNING_KEY\s*\}\}/);
  assert.match(signJob, /RELEASE_PUBLIC_KEY:\s*\$\{\{\s*vars\.RELEASE_PUBLIC_KEY\s*\}\}/);
  assert.match(signJob, /EXPECTED_KEY_FINGERPRINT:\s*\$\{\{\s*vars\.RELEASE_PUBLIC_KEY_FINGERPRINT\s*\}\}/);
  assert.match(signJob, /node scripts\/ci\/release-automation\.mjs sign-without-publish/);
  assert.match(signJob, /--expected-sha/);
  assert.match(signJob, /--expected-channel/);
  assert.match(signJob, /--expected-tag/);
  assert.match(signJob, /--expected-run-id/);
  assert.match(signJob, /--expected-run-attempt/);
  assert.match(signJob, /--expected-fingerprint/);
  assert.doesNotMatch(signJob, /release-automation\.mjs publish/);
  assert.doesNotMatch(signJob, /\bgh\s+(?:release|api)\b/);
  assert.doesNotMatch(signJob, /GH_TOKEN/);

  for (const line of source.split(/\r?\n/).filter((item) => /^\s*-?\s*uses:/.test(item))) {
    assert.match(line, /@[0-9a-f]{40}\b/, `action 必须固定到 40 位提交：${line}`);
  }
  assert.equal(source.includes('--clobber'), false, 'workflow 不得覆盖已有附件');
  assert.equal(readFileSync(SCRIPT, 'utf8').includes('--clobber'), false, '发布脚本不得覆盖已有附件');
});

test('workflow 秘密作用域：仅 sign-only job 引用签名材料且挂 environment: release、权限仅 contents: read', () => {
  const workflowDir = path.join(ROOT, '.github', 'workflows');
  const workflowFiles = readdirSync(workflowDir).filter((file) => /\.ya?ml$/i.test(file)).sort();
  assert.ok(workflowFiles.length >= 4, '必须扫描全部 workflow 文件');
  const signingMaterialJobs = [];
  const releaseEnvironmentJobs = [];
  for (const file of workflowFiles) {
    const source = readFileSync(path.join(workflowDir, file), 'utf8');
    const jobNames = [...source.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)].map((match) => match[1]);
    for (const jobName of jobNames) {
      const job = extractJob(source, jobName);
      if (/RELEASE_SIGNING_KEY|RELEASE_PUBLIC_KEY|RELEASE_PUBLIC_KEY_FINGERPRINT/.test(job)) {
        signingMaterialJobs.push(`${file}:${jobName}`);
      }
      if (/environment:\s*release\b/.test(job)) {
        releaseEnvironmentJobs.push(`${file}:${jobName}`);
      }
    }
  }
  assert.deepEqual(signingMaterialJobs, ['release-automation.yml:sign-only']);
  assert.deepEqual(releaseEnvironmentJobs, ['release-automation.yml:sign-only']);

  const source = readFileSync(WORKFLOW, 'utf8');
  const signJob = extractJob(source, 'sign-only');
  assert.match(signJob, /needs:\s*verify/);
  assert.match(signJob, /environment:\s*release/);
  const permissionsMatch = /^ {4}permissions:\s*\n((?:^ {6}[^\n]+\n?)+)/m.exec(signJob);
  assert.notEqual(permissionsMatch, null, 'sign-only 必须声明 permissions');
  const permissionLines = permissionsMatch[1].trim().split(/\r?\n/).map((line) => line.trim());
  assert.deepEqual(permissionLines, ['contents: read']);
  assert.doesNotMatch(signJob, /contents:\s*write/);
  assert.doesNotMatch(signJob, /actions:\s*write/);
  assert.doesNotMatch(signJob, /actions:\s*read/);
  assert.match(signJob, /pattern:\s*skylight-release-bundle-\$\{\{\s*github\.run_id\s*\}\}-\*/);
  assert.doesNotMatch(signJob, /name:\s*skylight-release-bundle-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/);
  assert.match(signJob, /id:\s*download-bundle/);
  assert.match(signJob, /continue-on-error:\s*true/);
  assert.match(signJob, /merge-multiple:\s*false/);
  assert.match(signJob, /id:\s*resolve-bundle/);
  assert.match(signJob, /release-automation\.mjs resolve-bundle/);
  assert.match(signJob, /--bundles-root/);
  assert.match(signJob, /--run-id/);
  assert.match(signJob, /--run-attempt/);
  assert.match(signJob, /--download-outcome/);
  assert.match(signJob, /--bundle "\$BUNDLE_DIR"/);
  assert.match(signJob, /BUNDLE_DIR:\s*\$\{\{\s*steps\.resolve-bundle\.outputs\.bundle_dir\s*\}\}/);
  assert.match(signJob, /--expected-sha/);
  assert.match(signJob, /--expected-channel/);
  assert.match(signJob, /--expected-tag/);
  assert.match(signJob, /--expected-run-id/);
  assert.match(signJob, /--expected-run-attempt/);
  assert.match(signJob, /--expected-fingerprint/);
  assert.match(signJob, /MAX_SOURCE_AGE_SECONDS:\s*'604800'/);
  assert.match(signJob, /--max-source-age-seconds/);
  assert.doesNotMatch(signJob, /--rehearsal/);
  assert.match(signJob, /sign-without-publish/);
  assert.doesNotMatch(signJob, /release-automation\.mjs publish/);
  assert.doesNotMatch(signJob, /\bgh\s+(?:release|api)\b/);
  assert.doesNotMatch(signJob, /GH_TOKEN/);
  assert.doesNotMatch(signJob, /actions\/github-script/);
  const uploads = [...signJob.matchAll(/uses:\s*actions\/upload-artifact@/g)];
  assert.equal(uploads.length, 2, '必须上传签名产物与 keyFingerprint/SHA-256 报告');
  assert.match(signJob, /skylight-signed-release-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/);
  assert.match(signJob, /sign-only-result\.json/);
  for (const line of source.split(/\r?\n/).filter((item) => /^\s*-?\s*uses:/.test(item))) {
    assert.match(line, /@[0-9a-f]{40}\b/, `action 必须固定到 40 位提交：${line}`);
  }
});

test('nightly 无变更跳过：最近 nightly 与 main 同 SHA 时不查 CI、不暂存、不发布', (t) => {
  const latest = releaseFixture({
    tag: `nightly-20261228-${SHA}`,
    name: `Skylight Nightly ${VERSION}-nightly.20261228`,
    prerelease: true,
    publishedAt: '2026-12-28T03:17:00Z',
    assets: allowedPublicAssets(`${VERSION}-nightly.20261228`),
  });
  const stable = releaseFixture({
    tag: 'v0.4.0',
    name: 'Skylight 0.4.0',
    prerelease: false,
    publishedAt: '2026-12-20T00:00:00Z',
    assets: allowedPublicAssets('0.4.0'),
  });
  const older = releaseFixture({
    tag: `nightly-20261227-${OTHER_SHA}`,
    name: `Skylight Nightly ${VERSION}-nightly.20261227`,
    prerelease: true,
    publishedAt: '2026-12-27T03:17:00Z',
    assets: allowedPublicAssets(`${VERSION}-nightly.20261227`),
  });
  const selected = selectLatestNightlyRelease([older, stable, latest]);
  assert.equal(selected.tag, latest.tag_name);
  assert.equal(selected.sourceSha, SHA);
  assert.deepEqual(nightlyChangeDecision({ mainSha: SHA, latestNightly: null }), {
    changed: true, previousSha: null, reason: 'NO_PREVIOUS_NIGHTLY',
  });
  assert.equal(nightlyChangeDecision({ mainSha: SHA, latestNightly: selected }).changed, false);
  assert.equal(nightlyChangeDecision({ mainSha: OTHER_SHA, latestNightly: selected }).changed, true);

  const recorded = [];
  const outDir = path.join(tempDir(t, 'release-nightly-skip-'), 'bundle');
  const result = verifyRelease({
    event: 'schedule',
    sha: SHA,
    repo: REPO,
    outDir,
    date: NIGHTLY_DATE,
    repoRoot: makeRepoRoot(t),
    runGh: makeGh({ releases: [older, stable, latest], recorded }),
    fetchPackage: () => {
      throw new Error('无变更时不得下载或校验发布包');
    },
    collectCommits: () => {
      throw new Error('无变更时不得收集更新说明');
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.publish, false);
  assert.equal(result.reason, 'NO_MAIN_CHANGES');
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0][0], 'api');
  assert.equal(existsSync(path.join(outDir, METADATA_NAME)), false);
});

test('nightly 有变更发布：校验同 SHA 全绿 CI、复用 main-push-ci 产物并暂存白名单包', (t) => {
  const previous = releaseFixture({
    tag: `nightly-20261228-${OTHER_SHA}`,
    name: `Skylight Nightly ${VERSION}-nightly.20261228`,
    prerelease: true,
    publishedAt: '2026-12-28T03:17:00Z',
    assets: allowedPublicAssets(`${VERSION}-nightly.20261228`),
  });
  const fixture = makePackageFixture(t, { sha: SHA, version: VERSION });
  const recorded = [];
  const fetchCalls = [];
  const outDir = path.join(tempDir(t, 'release-nightly-publish-'), 'bundle');
  const result = verifyRelease({
    event: 'schedule',
    sha: SHA,
    repo: REPO,
    outDir,
    date: NIGHTLY_DATE,
    repoRoot: makeRepoRoot(t),
    runGh: makeGh({ releases: [previous], recorded }),
    fetchPackage: (args) => {
      fetchCalls.push(args);
      return fixture.packageResult;
    },
    collectCommits: (args) => {
      assert.equal(args.fromSha, OTHER_SHA);
      return ['feat: nightly change'];
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.publish, true);
  assert.equal(result.channel, 'nightly');
  assert.equal(result.tag, NIGHTLY_TAG);
  assert.equal(result.version, NIGHTLY_VERSION);
  assert.equal(result.releaseName, `Skylight Nightly ${NIGHTLY_VERSION}`);
  assert.equal(result.prerelease, true);
  assert.equal(result.metadata.sourceSha, SHA);
  assert.equal(result.metadata.packageVersion, VERSION);
  assert.equal(result.metadata.packageAsset.name, packageAssetName(NIGHTLY_VERSION));
  assert.match(result.metadata.verifiedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'verify 流程必须写入 verifiedAt');
  assert.match(result.metadata.notes, /feat: nightly change/);
  assert.match(result.metadata.notes, new RegExp(OTHER_SHA));
  assert.equal(fetchCalls.length, 1);
  assert.equal(existsSync(path.join(outDir, METADATA_NAME)), true);
  assert.equal(existsSync(path.join(outDir, packageAssetName(NIGHTLY_VERSION))), true);
  assert.deepEqual(JSON.parse(readFileSync(path.join(outDir, METADATA_NAME), 'utf8')), result.metadata);

  const runList = recorded.find((args) => args[0] === 'run' && args[1] === 'list');
  assert.ok(runList, '必须查询 main-push-ci run');
  assert.equal(runList[runList.indexOf('--branch') + 1], 'main');
  assert.equal(runList[runList.indexOf('--commit') + 1], SHA);
  assert.equal(runList[runList.indexOf('--workflow') + 1], 'main-push-ci.yml');
  assert.equal(runList[runList.indexOf('--status') + 1], 'success');
  const runView = recorded.find((args) => args[0] === 'run' && args[1] === 'view');
  assert.ok(runView, '必须核对 run 全部 job 绿');
  const releaseWrites = recorded.filter((args) => args[0] === 'release');
  assert.deepEqual(releaseWrites, [], 'verify 阶段绝不创建 Release 或上传附件');
});

test('正式标签发布校验：标签格式、指向 main、同 SHA CI 全绿与版本一致', (t) => {
  let recorded = [];
  assert.throws(
    () => verifyRelease({
      event: 'push', tag: 'v0.5', sha: SHA, mainSha: SHA, repo: REPO,
      outDir: path.join(tempDir(t, 'tag-bad-'), 'bundle'), repoRoot: makeRepoRoot(t),
      runGh: makeGh({ recorded }),
    }),
    /INVALID_TAG|标签必须为/,
  );
  assert.deepEqual(recorded, []);

  recorded = [];
  assert.throws(
    () => verifyRelease({
      event: 'push', tag: 'v0.6.0', sha: SHA, mainSha: SHA, repo: REPO,
      outDir: path.join(tempDir(t, 'tag-version-'), 'bundle'), repoRoot: makeRepoRoot(t, VERSION),
      runGh: makeGh({ recorded }),
    }),
    (error) => error.code === 'TAG_VERSION_MISMATCH',
  );
  assert.deepEqual(recorded, []);

  recorded = [];
  assert.throws(
    () => verifyRelease({
      event: 'push', tag: 'v0.5.0', sha: SHA, mainSha: OTHER_SHA, repo: REPO,
      outDir: path.join(tempDir(t, 'tag-not-main-'), 'bundle'), repoRoot: makeRepoRoot(t),
      runGh: makeGh({ recorded }),
      isAncestor: () => false,
    }),
    (error) => error.code === 'TAG_NOT_ON_MAIN',
  );
  assert.deepEqual(recorded, []);

  assert.equal(
    assertTagOnMain({ tagSha: SHA, mainSha: OTHER_SHA, isAncestor: (a, b) => a === SHA && b === OTHER_SHA }),
    true,
  );

  const fixture = makePackageFixture(t, { sha: SHA, version: VERSION });
  recorded = [];
  let ancestorCalls = [];
  const stableOut = path.join(tempDir(t, 'tag-stable-'), 'bundle');
  const result = verifyRelease({
    event: 'push',
    tag: 'v0.5.0',
    sha: SHA,
    mainSha: OTHER_SHA,
    repo: REPO,
    outDir: stableOut,
    repoRoot: makeRepoRoot(t, VERSION),
    runGh: makeGh({
      recorded,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    }),
    fetchPackage: () => fixture.packageResult,
    collectCommits: () => ['feat: stable change'],
    isAncestor: (ancestor, descendant) => {
      ancestorCalls.push([ancestor, descendant]);
      return true;
    },
  });
  assert.deepEqual(ancestorCalls, [[SHA, OTHER_SHA]]);
  assert.equal(result.publish, true);
  assert.equal(result.channel, 'stable');
  assert.equal(result.tag, 'v0.5.0');
  assert.equal(result.version, VERSION);
  assert.equal(result.releaseName, `Skylight ${VERSION}`);
  assert.equal(result.prerelease, false);
  assert.equal(result.metadata.validationOk, true);
  assert.equal(existsSync(path.join(stableOut, packageAssetName(VERSION))), true);
  assert.equal(recorded.some((args) => args[0] === 'release'), false);
});

test('远端 peeled tag：轻量/注解标签剥离到 commit，错指与不存在按阶段拒绝', () => {
  const recorded = [];
  const annotatedObjectSha = 'e'.repeat(40);
  const gh = makeGh({
    recorded,
    tagRefs: {
      'v0.5.0': { sha: annotatedObjectSha, type: 'tag' },
      'v0.6.0': { sha: OTHER_SHA, type: 'commit' },
    },
    tagObjects: {
      [annotatedObjectSha]: { sha: annotatedObjectSha, object: { sha: SHA, type: 'commit' } },
    },
  });
  assert.deepEqual(
    assertRemoteTagTarget({ repo: REPO, tag: 'v0.5.0', expectedSha: SHA, runGh: gh, phase: 'verify' }),
    {
      exists: true,
      tag: 'v0.5.0',
      ref: 'refs/tags/v0.5.0',
      objectSha: annotatedObjectSha,
      peeledSha: SHA,
      peeledType: 'commit',
      annotated: true,
    },
  );
  assert.throws(
    () => assertRemoteTagTarget({ repo: REPO, tag: 'v0.6.0', expectedSha: SHA, runGh: gh, phase: 'publish-preflight' }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'publish-preflight',
  );
  assert.throws(
    () => assertRemoteTagTarget({ repo: REPO, tag: 'v0.7.0', expectedSha: SHA, runGh: gh, phase: 'verify' }),
    (error) => error.code === 'TAG_NOT_FOUND' && error.details.phase === 'verify',
  );
  const absent = assertRemoteTagTarget({
    repo: REPO,
    tag: 'v0.8.0',
    expectedSha: SHA,
    requireExists: false,
    runGh: gh,
  });
  assert.equal(absent.exists, false);
  assert.deepEqual(recorded.filter((args) => args[0] === 'release'), []);
});

test('标签错指零发布：stable 错指、注解标签错指与 nightly 孤立同名标签均在 verify 拒绝', (t) => {
  const fixture = makePackageFixture(t);
  let fetchCalls = 0;
  const stableOut = path.join(tempDir(t, 'tag-wrong-stable-'), 'bundle');
  const recordedStable = [];
  assert.throws(
    () => verifyRelease({
      event: 'push',
      tag: 'v0.5.0',
      sha: SHA,
      mainSha: SHA,
      repo: REPO,
      outDir: stableOut,
      repoRoot: makeRepoRoot(t, VERSION),
      runGh: makeGh({
        recorded: recordedStable,
        tagRefs: { 'v0.5.0': { sha: OTHER_SHA, type: 'commit' } },
      }),
      fetchPackage: () => {
        fetchCalls += 1;
        return fixture.packageResult;
      },
      collectCommits: () => ['must not collect'],
      isAncestor: () => true,
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'verify',
  );
  assert.equal(fetchCalls, 0);
  assert.equal(existsSync(stableOut), false);
  assert.equal(recordedStable.some((args) => args[0] === 'release'), false);

  const annotatedObjectSha = 'f'.repeat(40);
  const annotatedOut = path.join(tempDir(t, 'tag-wrong-annotated-'), 'bundle');
  assert.throws(
    () => verifyRelease({
      event: 'push',
      tag: 'v0.5.0',
      sha: SHA,
      mainSha: SHA,
      repo: REPO,
      outDir: annotatedOut,
      repoRoot: makeRepoRoot(t, VERSION),
      runGh: makeGh({
        tagRefs: { 'v0.5.0': { sha: annotatedObjectSha, type: 'tag' } },
        tagObjects: {
          [annotatedObjectSha]: { object: { sha: OTHER_SHA, type: 'commit' } },
        },
      }),
      fetchPackage: () => {
        fetchCalls += 1;
        return fixture.packageResult;
      },
      collectCommits: () => ['must not collect'],
      isAncestor: () => true,
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'verify',
  );
  assert.equal(fetchCalls, 0);
  assert.equal(existsSync(annotatedOut), false);

  const nightlyOut = path.join(tempDir(t, 'tag-wrong-nightly-'), 'bundle');
  const recordedNightly = [];
  assert.throws(
    () => verifyRelease({
      event: 'schedule',
      sha: SHA,
      repo: REPO,
      outDir: nightlyOut,
      date: NIGHTLY_DATE,
      repoRoot: makeRepoRoot(t),
      runGh: makeGh({
        recorded: recordedNightly,
        releases: [],
        tagRefs: { [NIGHTLY_TAG]: { sha: OTHER_SHA, type: 'commit' } },
      }),
      fetchPackage: () => {
        fetchCalls += 1;
        return fixture.packageResult;
      },
      collectCommits: () => ['must not collect'],
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'verify',
  );
  assert.equal(fetchCalls, 0);
  assert.equal(existsSync(nightlyOut), false);
  assert.equal(recordedNightly.some((args) => args[0] === 'release'), false);
});

test('改指零发布与发布后回读：verify 后标签改指拒绝发布，发布后回读不一致报错', (t) => {
  const keys = generateSigningKeys();
  const verifiedAt = '2026-12-30T00:00:00.000Z';
  const bundle = makeBundle(t, { verifiedAt });
  const verifyRecorded = [];
  const verified = verifyRelease({
    event: 'push',
    tag: 'v0.5.0',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'tag-moved-verify-'), 'bundle'),
    repoRoot: makeRepoRoot(t, VERSION),
    runGh: makeGh({
      recorded: verifyRecorded,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    }),
    fetchPackage: () => bundle.packageResult,
    collectCommits: () => ['feat: release test'],
    isAncestor: () => true,
    now: () => new Date(verifiedAt),
  });
  assert.equal(verified.publish, true);
  assert.equal(verified.metadata.verifiedAt, verifiedAt);
  assert.deepEqual(verified.metadata, bundle.metadata);
  assert.equal(verifyRecorded.some((args) => args[0] === 'release'), false);

  const movedRecorded = [];
  const movedOut = path.join(tempDir(t, 'tag-moved-publish-'), 'assets');
  assert.throws(
    () => publishRelease({
      metadata: verified.metadata,
      bundleDir: bundle.bundleDir,
      outDir: movedOut,
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: makeGh({
        recorded: movedRecorded,
        tagRefs: { 'v0.5.0': { sha: OTHER_SHA, type: 'commit' } },
      }),
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'publish-preflight',
  );
  assert.equal(movedRecorded.some((args) => args[0] === 'release' && args[1] === 'create'), false);
  assert.equal(existsSync(movedOut), false);

  const readbackOut = path.join(tempDir(t, 'tag-readback-wrong-'), 'assets');
  const readbackRecorded = [];
  assert.throws(
    () => publishRelease({
      metadata: verified.metadata,
      bundleDir: bundle.bundleDir,
      outDir: readbackOut,
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: makeGh({
        recorded: readbackRecorded,
        tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
        releaseReadbacks: {
          'v0.5.0': {
            tag_name: 'v0.5.0',
            name: 'Wrong title',
            prerelease: false,
            draft: false,
            assets: [
              ...allowedPublicAssets(VERSION).map((name) => ({ name })),
              { name: 'evil.exe' },
            ],
          },
        },
      }),
    }),
    (error) => error.code === 'POST_PUBLISH_READBACK_MISMATCH'
      && error.details.issues.some((line) => line.includes('name='))
      && error.details.issues.some((line) => line.includes('evil.exe')),
  );
  assert.equal(readbackRecorded.filter((args) => args[0] === 'release' && args[1] === 'create').length, 1);

  const movedAfterOut = path.join(tempDir(t, 'tag-readback-moved-'), 'assets');
  const movedAfterRecorded = [];
  assert.throws(
    () => publishRelease({
      metadata: verified.metadata,
      bundleDir: bundle.bundleDir,
      outDir: movedAfterOut,
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: makeGh({
        recorded: movedAfterRecorded,
        tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
        mutateAfterReleaseCreate: ({ state, tag }) => {
          state.tagRefs.set(tag, { sha: OTHER_SHA, type: 'commit' });
        },
      }),
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH' && error.details.phase === 'publish-readback',
  );
  assert.equal(movedAfterRecorded.filter((args) => args[0] === 'release' && args[1] === 'create').length, 1);
});

test('同 SHA CI 全绿校验：无成功 run、run 非成功或任一 job 非成功都拒绝', () => {
  const assertCiFailure = (gh, pattern) => {
    assert.throws(
      () => verifyMainCiGreen({ sha: SHA, runGh: gh, cwd: ROOT }),
      (error) => error instanceof ReleaseAutomationError
        && error.code === 'CI_NOT_GREEN'
        && pattern.test(error.message),
    );
  };
  assertCiFailure((args) => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([]);
    throw new Error('must not view run when no success run');
  }, /没有全绿/);
  assertCiFailure((args) => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([runFixture(OTHER_SHA)]);
    throw new Error('must not view mismatched run');
  }, /没有全绿/);
  assertCiFailure((args) => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([runFixture(SHA, { conclusion: 'failure' })]);
    throw new Error('must not view failed run');
  }, /没有全绿/);
  assertCiFailure((args) => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([runFixture(SHA)]);
    return JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: jobsFixture({ 'rune-windows-release': { conclusion: 'failure' } }),
    });
  }, /未全绿/);
  assertCiFailure((args) => {
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify([runFixture(SHA)]);
    return JSON.stringify({
      status: 'completed',
      conclusion: 'success',
      jobs: jobsFixture().filter((job) => job.name !== 'rune-cargo-test'),
    });
  }, /未全绿/);

  const recorded = [];
  const green = verifyMainCiGreen({
    sha: SHA,
    runGh: makeGh({ recorded }),
    cwd: ROOT,
  });
  assert.equal(green.sha, SHA);
  assert.equal(green.runId, '52228414005');
  assert.equal(green.attempt, 1);
  assert.deepEqual(green.jobs, [...EXPECTED_MAIN_CI_JOBS].sort());
});

test('附件白名单：只允许版本 Windows 包、SHA256SUMS、清单与分离签名，拒绝额外/路径/重复/缺项', () => {
  const allowed = allowedPublicAssets(VERSION);
  assert.deepEqual(allowed, [
    packageAssetName(VERSION),
    CHECKSUMS_NAME,
    MANIFEST_NAME,
    MANIFEST_SIGNATURE_NAME,
  ]);
  assert.equal(assertAssetAllowlist(allowed, VERSION, { exact: true }), true);
  for (const bad of ['evil.exe', '../release-manifest.json', 'nested/file.zip', '']) {
    assert.throws(() => assertAssetAllowlist([bad], VERSION), (error) => error.code === 'ASSET_NOT_ALLOWED', bad);
  }
  assert.throws(
    () => assertAssetAllowlist([allowed[0], allowed[0]], VERSION),
    (error) => error.code === 'DUPLICATE_ASSET_NAME',
  );
  assert.throws(
    () => assertAssetAllowlist(allowed.slice(0, 2), VERSION, { exact: true }),
    (error) => error.code === 'ASSET_ALLOWLIST_INCOMPLETE',
  );
  assert.throws(
    () => assertAssetAllowlist(['skylight-0.6.0-windows-x64.zip'], VERSION),
    (error) => error.code === 'ASSET_NOT_ALLOWED',
  );
  const manifest = buildReleaseManifest({
    version: VERSION,
    sourceSha: SHA,
    channel: 'stable',
    notes: 'notes',
    assets: [{
      name: packageAssetName(VERSION),
      sha256: 'd'.repeat(64),
      signature: Buffer.alloc(64, 1).toString('base64'),
    }],
  });
  assert.equal(validateReleaseManifest(manifest, { version: VERSION, sourceSha: SHA, channel: 'stable' }).ok, true);
  const badManifest = { ...manifest, assets: [{ ...manifest.assets[0], name: 'evil.exe' }] };
  assert.ok(validateReleaseManifest(badManifest).violations.some((line) => line.includes('白名单')));
  assert.ok(validateReleaseManifest({ ...manifest, schemaVersion: 2 }).violations.some((line) => line.includes('schemaVersion')));
  assert.equal(serializeManifest(manifest).endsWith('\n'), true);
});

test('防重复覆盖：同名 Release、同名标题或同名公开附件已存在时拒绝发布且不写 Release', (t) => {
  const keys = generateSigningKeys();
  const cases = [
    {
      label: '同名 tag',
      releases: [releaseFixture({ tag: 'v0.5.0', name: 'Other Title' })],
      code: 'RELEASE_ALREADY_EXISTS',
    },
    {
      label: '同名 Release 标题',
      releases: [releaseFixture({ tag: 'v0.5.1', name: `Skylight ${VERSION}` })],
      code: 'RELEASE_ALREADY_EXISTS',
    },
    {
      label: '同名公开附件',
      releases: [releaseFixture({
        tag: 'v0.4.0',
        name: 'Skylight 0.4.0',
        assets: [packageAssetName(VERSION)],
      })],
      code: 'ASSET_ALREADY_EXISTS',
    },
  ];
  for (const entry of cases) {
    const bundle = makeBundle(t);
    const recorded = [];
    const outDir = path.join(tempDir(t, 'publish-conflict-'), 'assets');
    assert.throws(
      () => publishRelease({
        metadata: bundle.metadata,
        bundleDir: bundle.bundleDir,
        outDir,
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: makeGh({ releases: entry.releases, recorded }),
      }),
      (error) => error.code === entry.code,
      entry.label,
    );
    assert.equal(recorded.length, 1, `${entry.label}: 只允许只读列举，不得调用 release create`);
    assert.equal(recorded[0][0], 'api');
    assert.equal(existsSync(outDir), false, `${entry.label}: 冲突时不得生成待上传附件`);
  }

  const bundle = makeBundle(t);
  const recorded = [];
  const outDir = path.join(tempDir(t, 'publish-ok-'), 'assets');
  const result = publishRelease({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir,
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: makeGh({
      releases: [],
      recorded,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.tag, 'v0.5.0');
  const create = recorded.find((args) => args[0] === 'release' && args[1] === 'create');
  assert.ok(create, '必须调用 gh release create');
  assert.equal(create[2], 'v0.5.0');
  assert.equal(create[create.indexOf('--repo') + 1], REPO);
  assert.equal(create[create.indexOf('--target') + 1], SHA);
  assert.equal(create[create.indexOf('--title') + 1], `Skylight ${VERSION}`);
  assert.match(create[create.indexOf('--notes') + 1], /feat: release test/);
  assert.equal(create.includes('--prerelease'), false);
  assert.equal(create.includes('--verify-tag'), true);
  assert.equal(create.includes('--clobber'), false);
  const uploaded = create.filter((arg) => path.isAbsolute(arg)).map((arg) => path.basename(arg)).sort();
  assert.deepEqual(uploaded, [...allowedPublicAssets(VERSION)].sort());
});

test('nightly 发布命令标记 prerelease，附件与签名清单一同公开', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });
  const recorded = [];
  const outDir = path.join(tempDir(t, 'publish-nightly-'), 'assets');
  const result = publishRelease({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir,
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: makeGh({ releases: [], recorded }),
  });
  assert.equal(result.ok, true);
  assert.equal(result.channel, 'nightly');
  assert.equal(result.prerelease, true);
  const create = recorded.find((args) => args[0] === 'release' && args[1] === 'create');
  assert.ok(create);
  assert.equal(create.includes('--prerelease'), true);
  assert.equal(create.includes('--verify-tag'), false);
  assert.equal(create[2], NIGHTLY_TAG);
  const uploaded = create.filter((arg) => path.isAbsolute(arg)).map((arg) => path.basename(arg)).sort();
  assert.deepEqual(uploaded, [...allowedPublicAssets(NIGHTLY_VERSION)].sort());
});

test('缺签名/密钥禁发：缺私钥、缺公钥、公私钥不匹配、非法密钥、未校验测试包都拒绝且零外部写', (t) => {
  const keysA = generateSigningKeys();
  const keysB = generateSigningKeys();
  const bundle = makeBundle(t);
  const assertNoCalls = (fn, code) => {
    const recorded = [];
    const outDir = path.join(tempDir(t, 'publish-keyfail-'), 'assets');
    assert.throws(
      () => fn({
        metadata: bundle.metadata,
        bundleDir: bundle.bundleDir,
        outDir,
        repo: REPO,
        runGh: makeGh({ recorded }),
      }),
      (error) => error.code === code,
    );
    assert.deepEqual(recorded, [], `${code}: 缺密钥时不得调用 gh`);
    assert.equal(existsSync(outDir), false, `${code}: 缺密钥时不得生成附件`);
  };
  assertNoCalls((base) => publishRelease({ ...base, signingKey: '', publicKey: keysA.publicKey }), 'SIGNING_KEY_MISSING');
  assertNoCalls((base) => publishRelease({ ...base, signingKey: keysA.signingKey, publicKey: '' }), 'SIGNING_PUBLIC_KEY_MISSING');
  assertNoCalls(
    (base) => publishRelease({ ...base, signingKey: keysA.signingKey, publicKey: keysB.publicKey }),
    'SIGNING_KEY_MISMATCH',
  );
  assertNoCalls(
    (base) => publishRelease({ ...base, signingKey: 'not-a-valid-key', publicKey: keysA.publicKey }),
    'SIGNING_KEY_INVALID',
  );
  assertNoCalls(
    (base) => publishRelease({
      ...base,
      metadata: { ...bundle.metadata, validationOk: false },
      signingKey: keysA.signingKey,
      publicKey: keysA.publicKey,
    }),
    'UNVALIDATED_PACKAGE',
  );
  assert.throws(
    () => requireSigningKeys({ signingKey: '', publicKey: keysA.publicKey }),
    (error) => error.code === 'SIGNING_KEY_MISSING',
  );
});

test('签名清单可被 Node crypto Ed25519 验签：清单字段、资产签名、SHA256SUMS 与防篡改', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t);
  const outDir = path.join(tempDir(t, 'signed-artifacts-'), 'assets');
  const artifacts = createSignedReleaseArtifacts({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
  });
  assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(VERSION)].sort());

  const manifestBytes = readFileSync(path.join(outDir, MANIFEST_NAME));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.version, VERSION);
  assert.equal(manifest.sourceSha, SHA);
  assert.equal(manifest.channel, 'stable');
  assert.equal(typeof manifest.notes, 'string');
  assert.ok(manifest.notes.length > 0);
  assert.equal(manifest.assets.length, 1);
  assert.equal(manifest.assets[0].name, packageAssetName(VERSION));
  const zipBytes = readFileSync(path.join(outDir, packageAssetName(VERSION)));
  assert.equal(manifest.assets[0].sha256, sha256Hex(zipBytes));
  assert.equal(manifest.assets[0].sha256, bundle.metadata.packageAsset.sha256);

  const publicKeyObj = createPublicKey(keys.publicKey);
  const manifestSigBytes = readFileSync(path.join(outDir, MANIFEST_SIGNATURE_NAME));
  assert.equal(manifestSigBytes.length, 64);
  assert.equal(cryptoVerify(null, manifestBytes, publicKeyObj, manifestSigBytes), true);
  assert.equal(
    cryptoVerify(null, zipBytes, publicKeyObj, Buffer.from(manifest.assets[0].signature, 'base64')),
    true,
  );

  const otherKeyObj = createPublicKey(generateSigningKeys().publicKey);
  assert.equal(cryptoVerify(null, manifestBytes, otherKeyObj, manifestSigBytes), false);
  const tampered = Buffer.concat([manifestBytes, Buffer.from(' ')]);
  assert.equal(cryptoVerify(null, tampered, publicKeyObj, manifestSigBytes), false);

  const checksumLines = readFileSync(path.join(outDir, CHECKSUMS_NAME), 'utf8').trim().split('\n');
  assert.equal(checksumLines.length, 3);
  const checksums = new Map();
  for (const line of checksumLines) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    assert.notEqual(match, null, `校验和行非法：${line}`);
    checksums.set(match[2], match[1]);
  }
  assert.equal(checksums.get(packageAssetName(VERSION)), sha256Hex(zipBytes));
  assert.equal(checksums.get(MANIFEST_NAME), sha256Hex(manifestBytes));
  assert.equal(checksums.get(MANIFEST_SIGNATURE_NAME), sha256Hex(manifestSigBytes));
  assert.equal(artifacts.manifestSignature, manifestSigBytes.toString('base64'));

  const derOut = path.join(tempDir(t, 'signed-der-'), 'assets');
  createSignedReleaseArtifacts({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir: derOut,
    signingKey: keys.signingKeyDer,
    publicKey: keys.publicKeyDer,
  });
  const derManifest = readFileSync(path.join(derOut, MANIFEST_NAME));
  const derSig = readFileSync(path.join(derOut, MANIFEST_SIGNATURE_NAME));
  assert.equal(cryptoVerify(null, derManifest, publicKeyObj, derSig), true);
});

test('sign-without-publish 演练：stable/nightly 完整签名产物、无发布字段且不包含私钥材料', (t) => {
  const keys = generateSigningKeys();
  const publicKeyObj = createPublicKey(keys.publicKey);
  const expectedFingerprint = sha256Hex(publicKeyObj.export({ format: 'der', type: 'spki' }));
  const nightlyBundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });
  const cases = [
    { label: 'stable', bundle: makeBundle(t), version: VERSION, channel: 'stable', prerelease: false, tag: 'v0.5.0' },
    {
      label: 'nightly',
      bundle: nightlyBundle,
      version: NIGHTLY_VERSION,
      channel: 'nightly',
      prerelease: true,
      tag: NIGHTLY_TAG,
    },
  ];
  for (const entry of cases) {
    const outDir = path.join(tempDir(t, `sign-only-${entry.label}-`), 'assets');
    const result = signReleaseWithoutPublish({
      metadata: entry.bundle.metadata,
      bundleDir: entry.bundle.bundleDir,
      outDir,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      rehearsal: true,
    });
    assert.equal(result.ok, true, entry.label);
    assert.equal(result.mode, 'sign-without-publish', entry.label);
    assert.equal(result.rehearsal, true, entry.label);
    assert.equal(result.published, false, entry.label);
    assert.equal(result.channel, entry.channel, entry.label);
    assert.equal(result.version, entry.version, entry.label);
    assert.equal(result.sourceSha, SHA, entry.label);
    assert.equal(result.tag, entry.tag, entry.label);
    assert.equal(result.prerelease, entry.prerelease, entry.label);
    assert.equal(result.keyFingerprint, expectedFingerprint, entry.label);
    assert.deepEqual([...result.assets].sort(), [...allowedPublicAssets(entry.version)].sort(), entry.label);
    assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(entry.version)].sort(), entry.label);
    assert.equal(existsSync(path.join(outDir, METADATA_NAME)), false, `${entry.label}: 演练输出不得混入 metadata.json`);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('PRIVATE KEY'), false, `${entry.label}: 结果不得包含私钥`);
    assert.equal(serialized.includes(keys.signingKey), false, `${entry.label}: 结果不得回显私钥`);

    const manifestBytes = readFileSync(path.join(outDir, MANIFEST_NAME));
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    assert.equal(manifest.channel, entry.channel, entry.label);
    assert.equal(manifest.version, entry.version, entry.label);
    assert.equal(manifest.sourceSha, SHA, entry.label);
    const manifestSig = readFileSync(path.join(outDir, MANIFEST_SIGNATURE_NAME));
    assert.equal(manifestSig.length, 64, entry.label);
    assert.equal(cryptoVerify(null, manifestBytes, publicKeyObj, manifestSig), true, entry.label);
    const zipName = packageAssetName(entry.version);
    const zipBytes = readFileSync(path.join(outDir, zipName));
    assert.equal(manifest.assets.length, 1, entry.label);
    assert.equal(manifest.assets[0].name, zipName, entry.label);
    assert.equal(manifest.assets[0].sha256, sha256Hex(zipBytes), entry.label);
    assert.equal(manifest.assets[0].sha256, entry.bundle.metadata.packageAsset.sha256, entry.label);
    assert.equal(
      cryptoVerify(null, zipBytes, publicKeyObj, Buffer.from(manifest.assets[0].signature, 'base64')),
      true,
      entry.label,
    );
    const checksumLines = readFileSync(path.join(outDir, CHECKSUMS_NAME), 'utf8').trim().split('\n');
    assert.equal(checksumLines.length, 3, entry.label);
  }

  const stable = cases[0];
  const otherOut = path.join(tempDir(t, 'sign-only-other-key-'), 'assets');
  const otherKeys = generateSigningKeys();
  const otherResult = signReleaseWithoutPublish({
    metadata: stable.bundle.metadata,
    bundleDir: stable.bundle.bundleDir,
    outDir: otherOut,
    signingKey: otherKeys.signingKey,
    publicKey: otherKeys.publicKey,
    rehearsal: true,
  });
  assert.notEqual(otherResult.keyFingerprint, expectedFingerprint);
  const otherManifestSig = readFileSync(path.join(otherOut, MANIFEST_SIGNATURE_NAME));
  assert.equal(cryptoVerify(null, readFileSync(path.join(otherOut, MANIFEST_NAME)), publicKeyObj, otherManifestSig), false);
  assert.equal(
    cryptoVerify(null, readFileSync(path.join(otherOut, MANIFEST_NAME)), createPublicKey(otherKeys.publicKey), otherManifestSig),
    true,
  );
});

test('sign-without-publish 演练模式：仅严格布尔 true 生效，非布尔真值/旧 bundle 缺过期校验均拒绝', (t) => {
  const keys = generateSigningKeys();
  const fingerprint = sha256Hex(createPublicKey(keys.publicKey).export({ format: 'der', type: 'spki' }));
  const bundle = makeBundle(t);
  const baseOptions = {
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
  };
  const invalidRehearsalValues = ['false', 'true', 1, 0, {}, [], null];
  invalidRehearsalValues.forEach((value, index) => {
    const outDir = path.join(tempDir(t, `sign-strict-rehearsal-${index}-`), 'assets');
    assert.throws(
      () => signReleaseWithoutPublish({ ...baseOptions, outDir, rehearsal: value }),
      (error) => error.code === 'INVALID_REHEARSAL',
      `rehearsal=${JSON.stringify(value)} 必须按非布尔值拒绝`,
    );
    assert.equal(existsSync(outDir), false, `rehearsal=${JSON.stringify(value)} 拒绝时不得创建输出目录`);
  });

  const expectedAll = {
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedRunId: '52228414005',
    expectedRunAttempt: 1,
    expectedFingerprint: fingerprint,
  };
  const typedRehearsalOut = path.join(tempDir(t, 'sign-strict-rehearsal-typed-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, ...expectedAll, outDir: typedRehearsalOut, rehearsal: 'true' }),
    (error) => error.code === 'INVALID_REHEARSAL',
    '即使 expected 绑定齐全，非布尔 rehearsal 仍必须拒绝',
  );
  assert.equal(existsSync(typedRehearsalOut), false);
  const typedFalseOut = path.join(tempDir(t, 'sign-strict-production-false-'), 'assets');
  const typedFalse = signReleaseWithoutPublish({
    ...baseOptions,
    ...expectedAll,
    outDir: typedFalseOut,
    rehearsal: false,
  });
  assert.equal(typedFalse.ok, true);
  assert.equal(typedFalse.rehearsal, false, '显式 rehearsal: false 走生产模式');

  const legacyNoExpiry = { ...bundle.metadata };
  delete legacyNoExpiry.expiresAt;
  delete legacyNoExpiry.sourceCi;
  const legacyNoExpiryOut = path.join(tempDir(t, 'sign-legacy-no-expiry-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, metadata: legacyNoExpiry, outDir: legacyNoExpiryOut, rehearsal: true }),
    (error) => error.code === 'SOURCE_EXPIRY_MISSING',
    '演练模式也不得接受 legacy 无 expiresAt bundle',
  );
  assert.equal(existsSync(legacyNoExpiryOut), false);

  const legacyNoVerified = { ...bundle.metadata };
  delete legacyNoVerified.verifiedAt;
  const legacyNoVerifiedOut = path.join(tempDir(t, 'sign-legacy-no-verified-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, metadata: legacyNoVerified, outDir: legacyNoVerifiedOut, rehearsal: true }),
    (error) => error.code === 'SOURCE_VERIFIED_AT_MISSING',
    '演练模式也不得接受 legacy 无 verifiedAt bundle',
  );
  assert.equal(existsSync(legacyNoVerifiedOut), false);

  const expiredMetadata = {
    ...bundle.metadata,
    sourceCi: { ...bundle.metadata.sourceCi, expiresAt: '2020-01-01T00:00:00Z' },
    expiresAt: '2020-01-01T00:00:00Z',
  };
  const expiredOut = path.join(tempDir(t, 'sign-rehearsal-expired-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({
      ...baseOptions,
      metadata: expiredMetadata,
      outDir: expiredOut,
      rehearsal: true,
    }),
    (error) => error.code === 'SOURCE_BUNDLE_EXPIRED',
    '演练模式也必须拒绝已过期 bundle',
  );
  assert.equal(existsSync(expiredOut), false);
});

test('stageReleaseBundle：严格原始类型/必填/时间边界失败时不创建输出目录、zip 或 metadata', (t) => {
  const fixedNow = '2026-12-30T00:00:00Z';
  const baseStageOptions = (outDir, overrides = {}) => {
    const fixture = makePackageFixture(t, overrides.packageFixture ?? {});
    if (overrides.mutatePackageResult) overrides.mutatePackageResult(fixture.packageResult);
    const options = {
      packageResult: fixture.packageResult,
      outDir,
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
      now: overrides.now ?? fixedNow,
    };
    if (!overrides.omitVerifiedAt) {
      options.verifiedAt = Object.hasOwn(overrides, 'verifiedAt') ? overrides.verifiedAt : fixedNow;
    }
    return options;
  };
  const attemptRejectedStage = (label, overrides, expectedCode) => {
    const outDir = path.join(tempDir(t, `stage-invalid-${label}-`), 'bundle');
    assert.throws(
      () => stageReleaseBundle(baseStageOptions(outDir, overrides)),
      (error) => error.code === expectedCode,
      label,
    );
    assert.equal(existsSync(outDir), false, `${label}: 失败时不得创建输出目录/zip/metadata.json`);
  };

  attemptRejectedStage('missing-expiry', { mutatePackageResult: (result) => { delete result.expiresAt; } }, 'SOURCE_EXPIRY_MISSING');
  attemptRejectedStage('null-expiry', { packageFixture: { expiresAt: null } }, 'SOURCE_EXPIRY_MISSING');
  attemptRejectedStage('blank-expiry', { packageFixture: { expiresAt: '   ' } }, 'SOURCE_EXPIRY_MISSING');
  attemptRejectedStage('invalid-expiry', { packageFixture: { expiresAt: 'not-a-date' } }, 'INVALID_METADATA');
  attemptRejectedStage('number-zero-expiry', { packageFixture: { expiresAt: 0 } }, 'INVALID_METADATA');
  attemptRejectedStage('number-expiry', { packageFixture: { expiresAt: 123 } }, 'INVALID_METADATA');
  attemptRejectedStage('array-expiry', { packageFixture: { expiresAt: [2026, 12, 30] } }, 'INVALID_METADATA');
  attemptRejectedStage('missing-verified-at', { omitVerifiedAt: true }, 'SOURCE_VERIFIED_AT_MISSING');
  attemptRejectedStage('undefined-verified-at', { verifiedAt: undefined }, 'SOURCE_VERIFIED_AT_MISSING');
  attemptRejectedStage('null-verified-at', { verifiedAt: null }, 'SOURCE_VERIFIED_AT_MISSING');
  attemptRejectedStage('invalid-verified-at', { verifiedAt: 'not-a-date' }, 'INVALID_METADATA');
  attemptRejectedStage('blank-verified-at', { verifiedAt: '' }, 'INVALID_METADATA');
  attemptRejectedStage('number-zero-verified-at', { verifiedAt: 0 }, 'INVALID_METADATA');
  attemptRejectedStage('number-verified-at', { verifiedAt: 123 }, 'INVALID_METADATA');
  attemptRejectedStage('array-verified-at', { verifiedAt: [2026, 12, 30] }, 'INVALID_METADATA');
  attemptRejectedStage(
    'past-expiry-past-verified',
    { packageFixture: { expiresAt: '2026-12-29T00:00:00Z' }, verifiedAt: '2026-12-28T00:00:00Z' },
    'SOURCE_BUNDLE_EXPIRED',
  );
  attemptRejectedStage(
    'past-expiry-future-verified',
    { packageFixture: { expiresAt: '2026-12-29T00:00:00Z' }, verifiedAt: '2026-12-31T00:00:00Z' },
    'SOURCE_BUNDLE_EXPIRED',
  );
  attemptRejectedStage('expiry-equals-now', { packageFixture: { expiresAt: fixedNow }, verifiedAt: fixedNow }, 'SOURCE_BUNDLE_EXPIRED');
  attemptRejectedStage(
    'future-verified',
    { packageFixture: { expiresAt: '2099-01-01T00:00:00Z' }, verifiedAt: '2026-12-30T00:00:00.001Z' },
    'SOURCE_BUNDLE_FUTURE',
  );
  attemptRejectedStage('missing-run-id', { mutatePackageResult: (result) => { delete result.runId; } }, 'INVALID_RUN');
  attemptRejectedStage('null-run-id', { packageFixture: { runId: null } }, 'INVALID_RUN');
  attemptRejectedStage('empty-run-id', { packageFixture: { runId: '' } }, 'INVALID_RUN');
  attemptRejectedStage('blank-run-id', { packageFixture: { runId: '   ' } }, 'INVALID_RUN');
  attemptRejectedStage('zero-run-id', { packageFixture: { runId: '0' } }, 'INVALID_RUN');

  const boundaryOut = path.join(tempDir(t, 'stage-boundary-ok-'), 'bundle');
  const boundary = stageReleaseBundle(baseStageOptions(boundaryOut, {
    packageFixture: { expiresAt: '2026-12-30T00:00:00.001Z' },
    verifiedAt: fixedNow,
    now: () => new Date(fixedNow),
  }));
  assert.equal(boundary.expiresAt, '2026-12-30T00:00:00.001Z');
  assert.equal(boundary.verifiedAt, fixedNow);
  assert.equal(boundary.sourceCi.expiresAt, boundary.expiresAt);
  assert.equal(existsSync(path.join(boundaryOut, METADATA_NAME)), true);
});

test('CLI sign-without-publish：缺密钥/错配/篡改/非空输出目录 fail-closed，成功路径不调用 gh', (t) => {
  const keys = generateSigningKeys();
  const otherKeys = generateSigningKeys();
  const stable = makeBundle(t);
  const nightly = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });
  const fakeGh = path.join(tempDir(t, 'sign-only-gh-'), 'gh-must-not-run');
  for (const [entry, version] of [[stable, VERSION], [nightly, NIGHTLY_VERSION]]) {
    const outDir = path.join(tempDir(t, 'sign-only-cli-'), 'assets');
    const run = spawnSync(
      process.execPath,
      [SCRIPT, 'sign-without-publish', '--bundle', entry.bundleDir, '--out', outDir, '--gh', fakeGh, '--rehearsal'],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...process.env,
          RELEASE_SIGNING_KEY: keys.signingKey,
          RELEASE_PUBLIC_KEY: keys.publicKey,
        },
      },
    );
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const result = JSON.parse(run.stdout);
    assert.equal(result.mode, 'sign-without-publish');
    assert.equal(result.published, false);
    assert.equal(result.version, version);
    assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(version)].sort());
  }

  const missingOut = path.join(tempDir(t, 'sign-only-missing-key-'), 'assets');
  const missing = spawnSync(
    process.execPath,
    [SCRIPT, 'sign-without-publish', '--bundle', stable.bundleDir, '--out', missingOut],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, RELEASE_SIGNING_KEY: '', RELEASE_PUBLIC_KEY: '' },
    },
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /未配置可信 Ed25519 签名私钥|SIGNING_KEY_MISSING/);
  assert.equal(existsSync(missingOut), false);

  const mismatchOut = path.join(tempDir(t, 'sign-only-mismatch-'), 'assets');
  const mismatch = spawnSync(
    process.execPath,
    [SCRIPT, 'sign-without-publish', '--bundle', stable.bundleDir, '--out', mismatchOut],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: {
        ...process.env,
        RELEASE_SIGNING_KEY: keys.signingKey,
        RELEASE_PUBLIC_KEY: otherKeys.publicKey,
      },
    },
  );
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /签名私钥与公钥不匹配|SIGNING_KEY_MISMATCH/);
  assert.equal(existsSync(mismatchOut), false);

  const unvalidatedOut = path.join(tempDir(t, 'sign-only-unvalidated-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({
      metadata: { ...stable.metadata, validationOk: false },
      bundleDir: stable.bundleDir,
      outDir: unvalidatedOut,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
    }),
    (error) => error.code === 'UNVALIDATED_PACKAGE',
  );
  assert.equal(existsSync(unvalidatedOut), false);

  const nonEmptyOut = tempDir(t, 'sign-only-nonempty-');
  write(nonEmptyOut, 'existing.txt', 'keep');
  assert.throws(
    () => signReleaseWithoutPublish({
      metadata: stable.metadata,
      bundleDir: stable.bundleDir,
      outDir: nonEmptyOut,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      rehearsal: true,
    }),
    (error) => error.code === 'OUT_DIR_NOT_EMPTY',
  );
  assert.equal(readFileSync(path.join(nonEmptyOut, 'existing.txt'), 'utf8'), 'keep');

  const tampered = makeBundle(t);
  const zipPath = path.join(tampered.bundleDir, packageAssetName(VERSION));
  writeFileSync(zipPath, Buffer.concat([readFileSync(zipPath), Buffer.from('tamper')]));
  const tamperedOut = path.join(tempDir(t, 'sign-only-tampered-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({
      metadata: tampered.metadata,
      bundleDir: tampered.bundleDir,
      outDir: tamperedOut,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      rehearsal: true,
    }),
    (error) => error.code === 'PACKAGE_ASSET_MISMATCH',
  );
  assert.equal(existsSync(tamperedOut), false, 'zip 哈希不匹配时不得提前创建空输出目录');
});

test('sign-without-publish 来源绑定：正例通过，错误 SHA/channel/tag/CI run/attempt/指纹/过期/篡改拒绝', (t) => {
  const keys = generateSigningKeys();
  const publicKeyObj = createPublicKey(keys.publicKey);
  const fingerprint = sha256Hex(publicKeyObj.export({ format: 'der', type: 'spki' }));
  const otherFingerprint = sha256Hex(createPublicKey(generateSigningKeys().publicKey).export({ format: 'der', type: 'spki' }));
  const now = '2026-12-30T00:00:00Z';
  const verifiedAt = '2026-12-29T00:00:00Z';
  const stable = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt });
  const baseOptions = {
    metadata: stable.metadata,
    bundleDir: stable.bundleDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedRunId: '52228414005',
    expectedRunAttempt: 1,
    expectedFingerprint: fingerprint,
    now,
  };

  const outDir = path.join(tempDir(t, 'sign-binding-ok-'), 'assets');
  const result = signReleaseWithoutPublish({ ...baseOptions, outDir });
  assert.equal(result.ok, true);
  assert.equal(result.published, false);
  assert.equal(result.mode, 'sign-without-publish');
  assert.equal(result.rehearsal, false);
  assert.equal(Object.hasOwn(result, 'outDir'), false, '生产报告不得包含 runner 临时绝对路径');
  assert.equal(result.keyFingerprint, fingerprint);
  assert.equal(result.sourceCi.runId, '52228414005');
  assert.equal(result.sourceCi.attempt, 1);
  assert.equal(result.sourceCi.runAttempt, 1);
  assert.deepEqual(Object.keys(result.artifactSha256).sort(), [...allowedPublicAssets(VERSION)].sort());
  for (const name of allowedPublicAssets(VERSION)) {
    assert.equal(result.artifactSha256[name], sha256Hex(readFileSync(path.join(outDir, name))), `报告 SHA-256 必须覆盖 ${name}`);
  }
  assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(VERSION)].sort());
  assert.equal(existsSync(path.join(outDir, METADATA_NAME)), false);
  assert.equal(JSON.stringify(result).includes(outDir), false, '生产报告不得包含输出绝对路径');

  const nightly = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
    verifiedAt,
  });
  const nightlyOut = path.join(tempDir(t, 'sign-binding-nightly-'), 'assets');
  const nightlyResult = signReleaseWithoutPublish({
    ...baseOptions,
    metadata: nightly.metadata,
    bundleDir: nightly.bundleDir,
    outDir: nightlyOut,
    expectedChannel: 'nightly',
    expectedTag: NIGHTLY_TAG,
  });
  assert.equal(nightlyResult.ok, true);
  assert.equal(nightlyResult.channel, 'nightly');
  assert.equal(nightlyResult.tag, NIGHTLY_TAG);
  assert.equal(nightlyResult.keyFingerprint, fingerprint);
  assert.equal(nightlyResult.rehearsal, false);

  const expectRejected = (overrides, code, label) => {
    const out = path.join(tempDir(t, `sign-binding-reject-${code.toLowerCase()}-`), 'assets');
    assert.throws(
      () => signReleaseWithoutPublish({ ...baseOptions, outDir: out, ...overrides }),
      (error) => error.code === code,
      label,
    );
    assert.equal(existsSync(out), false, `${label}: 拒绝时不得创建输出目录`);
  };
  expectRejected({ expectedSha: OTHER_SHA }, 'SOURCE_SHA_MISMATCH', '错误 sourceSha');
  expectRejected({ expectedSha: 'short' }, 'INVALID_SHA', '非法 sourceSha 格式');
  expectRejected({ expectedChannel: 'nightly' }, 'CHANNEL_MISMATCH', '错误 channel');
  expectRejected({ expectedChannel: 'beta' }, 'INVALID_CHANNEL', '非法 channel');
  expectRejected({ expectedTag: 'v0.5.1' }, 'TAG_MISMATCH', '错误 tag');
  expectRejected({ expectedRunId: '52228414006' }, 'CI_RUN_MISMATCH', '错误 CI run');
  expectRejected({ expectedRunAttempt: 2 }, 'CI_ATTEMPT_MISMATCH', '错误 CI attempt');
  expectRejected({ expectedRunAttempt: 0 }, 'INVALID_RUN', '非法 CI attempt');
  expectRejected({ expectedFingerprint: otherFingerprint }, 'FINGERPRINT_MISMATCH', '错误公钥指纹');
  expectRejected({ expectedFingerprint: 'not-a-fingerprint' }, 'INVALID_FINGERPRINT', '非法公钥指纹格式');
  expectRejected({ expectedFingerprint: '' }, 'EXPECTED_FINGERPRINT_MISSING', '缺失公钥指纹');
  expectRejected({ expectedSha: null }, 'EXPECTED_SHA_MISSING', '缺失 expectedSha');
  expectRejected({ expectedChannel: null }, 'EXPECTED_CHANNEL_MISSING', '缺失 expectedChannel');
  expectRejected({ expectedTag: null }, 'EXPECTED_TAG_MISSING', '缺失 expectedTag');
  expectRejected({ expectedRunId: null }, 'EXPECTED_RUN_ID_MISSING', '缺失 expectedRunId');
  expectRejected({ expectedRunAttempt: null }, 'EXPECTED_RUN_ATTEMPT_MISSING', '缺失 expectedRunAttempt');
  expectRejected({ expectedFingerprint: null }, 'EXPECTED_FINGERPRINT_MISSING', '缺失 expectedFingerprint');
  expectRejected({ expectedRunId: '0' }, 'INVALID_RUN', 'runId=0 必须拒绝');
  const noCiMetadata = { ...stable.metadata };
  delete noCiMetadata.sourceCi;
  expectRejected({ metadata: noCiMetadata }, 'CI_RUN_MISMATCH', 'metadata 缺少 sourceCi');
  const zeroRunMetadata = {
    ...stable.metadata,
    sourceCi: { ...stable.metadata.sourceCi, runId: '0' },
  };
  expectRejected({ metadata: zeroRunMetadata }, 'INVALID_METADATA', 'metadata sourceCi.runId=0 必须拒绝');
  const expiredMetadata = {
    ...stable.metadata,
    sourceCi: { ...stable.metadata.sourceCi, expiresAt: '2020-01-01T00:00:00Z' },
    expiresAt: '2020-01-01T00:00:00Z',
  };
  expectRejected({ metadata: expiredMetadata }, 'SOURCE_BUNDLE_EXPIRED', '过期 bundle');
  expectRejected(
    { metadata: { ...stable.metadata, verifiedAt: '2026-12-29T00:00:00Z' }, maxSourceAgeSeconds: 3600 },
    'SOURCE_BUNDLE_EXPIRED',
    'verifiedAt 超过最大时限',
  );
  expectRejected(
    { metadata: { ...stable.metadata, verifiedAt: '2026-12-30T00:00:01Z' }, maxSourceAgeSeconds: 604800 },
    'SOURCE_BUNDLE_FUTURE',
    '未来 verifiedAt 必须拒绝',
  );
  const noVerifiedMetadata = { ...stable.metadata };
  delete noVerifiedMetadata.verifiedAt;
  expectRejected({ metadata: noVerifiedMetadata }, 'SOURCE_VERIFIED_AT_MISSING', '生产缺少 verifiedAt');
  expectRejected({ metadata: noVerifiedMetadata, maxSourceAgeSeconds: 3600 }, 'SOURCE_BINDING_MISSING', '缺 verifiedAt 却要求时限');
  expectRejected({ maxSourceAgeSeconds: 86399 }, 'SOURCE_BUNDLE_EXPIRED', '超过 max-age 1 秒');
  const boundaryOut = path.join(tempDir(t, 'sign-binding-age-boundary-'), 'assets');
  const boundary = signReleaseWithoutPublish({ ...baseOptions, outDir: boundaryOut, maxSourceAgeSeconds: 86400 });
  assert.equal(boundary.ok, true, 'max-age 边界相等仍允许');

  const nestedFutureMetadata = {
    ...stable.metadata,
    sourceCi: { ...stable.metadata.sourceCi, expiresAt: '2099-01-01T00:00:00Z' },
    expiresAt: '2020-01-01T00:00:00Z',
  };
  expectRejected({ metadata: nestedFutureMetadata }, 'INVALID_METADATA', '嵌套未来过期值不得遮蔽顶层已过期值');
  const nestedMissingMetadata = {
    ...stable.metadata,
    sourceCi: { ...stable.metadata.sourceCi },
  };
  delete nestedMissingMetadata.sourceCi.expiresAt;
  expectRejected({ metadata: nestedMissingMetadata }, 'INVALID_METADATA', 'sourceCi.expiresAt 缺失必须拒绝');
  const topMissingMetadata = { ...stable.metadata };
  delete topMissingMetadata.expiresAt;
  expectRejected({ metadata: topMissingMetadata }, 'INVALID_METADATA', '顶层 expiresAt 缺失必须拒绝');
  const expiredBoundaryMetadata = {
    ...stable.metadata,
    sourceCi: { ...stable.metadata.sourceCi, expiresAt: '2026-12-30T00:00:00Z' },
    expiresAt: '2026-12-30T00:00:00Z',
  };
  expectRejected(
    { metadata: expiredBoundaryMetadata },
    'SOURCE_BUNDLE_EXPIRED',
    'expiresAt 等于当前时间必须拒绝',
  );

  const missingMetadataBundle = makeBundle(t, { verifiedAt });
  rmSync(path.join(missingMetadataBundle.bundleDir, METADATA_NAME));
  expectRejected(
    { metadata: missingMetadataBundle.metadata, bundleDir: missingMetadataBundle.bundleDir },
    'MISSING_FILE',
    '库路径缺少 metadata.json 必须拒绝',
  );
  const tamperedZip = makeBundle(t, { verifiedAt });
  const tamperedZipPath = path.join(tamperedZip.bundleDir, packageAssetName(VERSION));
  writeFileSync(tamperedZipPath, Buffer.concat([readFileSync(tamperedZipPath), Buffer.from('tamper')]));
  expectRejected({ metadata: tamperedZip.metadata, bundleDir: tamperedZip.bundleDir }, 'PACKAGE_ASSET_MISMATCH', '篡改 zip');
  const tamperedMetadata = makeBundle(t, { verifiedAt });
  writeFileSync(
    path.join(tamperedMetadata.bundleDir, METADATA_NAME),
    JSON.stringify({ ...tamperedMetadata.metadata, tag: 'v0.5.1' }, null, 2),
  );
  expectRejected(
    { metadata: tamperedMetadata.metadata, bundleDir: tamperedMetadata.bundleDir },
    'METADATA_MISMATCH',
    '篡改 metadata.json',
  );

  assert.throws(
    () => stageReleaseBundle({
      packageResult: makePackageFixture(t, { expiresAt: null }).packageResult,
      outDir: path.join(tempDir(t, 'stage-missing-expiry-'), 'bundle'),
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
    }),
    (error) => error.code === 'SOURCE_EXPIRY_MISSING',
    '上游 expires_at 缺失必须 fail-closed',
  );
  assert.throws(
    () => stageReleaseBundle({
      packageResult: makePackageFixture(t, { runId: '0' }).packageResult,
      outDir: path.join(tempDir(t, 'stage-zero-run-'), 'bundle'),
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
    }),
    (error) => error.code === 'INVALID_RUN',
    '上游 runId=0 必须拒绝',
  );
});

test('CLI sign-without-publish 来源绑定：--expected-* 正例输出 keyFingerprint 与四件 SHA-256，缺失/错误/过期/篡改拒绝', (t) => {
  const keys = generateSigningKeys();
  const fingerprint = sha256Hex(createPublicKey(keys.publicKey).export({ format: 'der', type: 'spki' }));
  const otherFingerprint = sha256Hex(createPublicKey(generateSigningKeys().publicKey).export({ format: 'der', type: 'spki' }));
  const verifiedAt = new Date().toISOString();
  const stable = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt });
  const baseEnv = {
    ...process.env,
    RELEASE_SIGNING_KEY: keys.signingKey,
    RELEASE_PUBLIC_KEY: keys.publicKey,
  };
  const expectedPairs = () => [
    ['--expected-sha', SHA],
    ['--expected-channel', 'stable'],
    ['--expected-tag', 'v0.5.0'],
    ['--expected-run-id', '52228414005'],
    ['--expected-run-attempt', '1'],
    ['--expected-fingerprint', fingerprint],
    ['--max-source-age-seconds', '604800'],
  ];
  const buildArgs = (bundleDir, outDir, { omit = null, extra = [] } = {}) => {
    const args = [SCRIPT, 'sign-without-publish', '--bundle', bundleDir, '--out', outDir];
    for (const [flag, value] of expectedPairs()) {
      if (flag !== omit) args.push(flag, value);
    }
    args.push(...extra);
    return args;
  };
  const baseArgs = (bundleDir, outDir, overrides = []) => buildArgs(bundleDir, outDir, { extra: overrides });

  const outDir = path.join(tempDir(t, 'sign-binding-cli-ok-'), 'assets');
  const positive = spawnSync(process.execPath, baseArgs(stable.bundleDir, outDir), {
    encoding: 'utf8',
    windowsHide: true,
    env: baseEnv,
  });
  assert.equal(positive.status, 0, `${positive.stdout}\n${positive.stderr}`);
  const result = JSON.parse(positive.stdout);
  assert.equal(result.ok, true);
  assert.equal(result.published, false);
  assert.equal(result.rehearsal, false);
  assert.equal(Object.hasOwn(result, 'outDir'), false, '生产报告不得包含 runner 临时绝对路径');
  assert.equal(result.keyFingerprint, fingerprint);
  assert.equal(result.sourceCi.runId, '52228414005');
  assert.deepEqual(Object.keys(result.artifactSha256).sort(), [...allowedPublicAssets(VERSION)].sort());
  for (const name of allowedPublicAssets(VERSION)) {
    assert.equal(result.artifactSha256[name], sha256Hex(readFileSync(path.join(outDir, name))), name);
  }
  assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(VERSION)].sort());
  assert.equal(positive.stdout.includes(keys.signingKey), false);
  assert.equal(positive.stdout.includes(outDir), false, '生产 CLI 报告不得包含输出绝对路径');

  const expectCliRejected = (bundleDir, code, overrides, label) => {
    const out = path.join(tempDir(t, `sign-binding-cli-reject-${code.toLowerCase()}-`), 'assets');
    const run = spawnSync(process.execPath, baseArgs(bundleDir, out, overrides), {
      encoding: 'utf8',
      windowsHide: true,
      env: baseEnv,
    });
    assert.equal(run.status, 1, `${label}: ${run.stderr}`);
    assert.match(run.stderr, new RegExp(code), label);
    assert.equal(existsSync(out), false, `${label}: 拒绝时不得创建输出目录`);
  };
  expectCliRejected(stable.bundleDir, 'SOURCE_SHA_MISMATCH', ['--expected-sha', OTHER_SHA], '错误 sha');
  expectCliRejected(stable.bundleDir, 'CHANNEL_MISMATCH', ['--expected-channel', 'nightly'], '错误 channel');
  expectCliRejected(stable.bundleDir, 'FINGERPRINT_MISMATCH', ['--expected-fingerprint', otherFingerprint], '错误指纹');
  expectCliRejected(stable.bundleDir, 'EXPECTED_FINGERPRINT_MISSING', ['--expected-fingerprint', ''], '空指纹');
  expectCliRejected(stable.bundleDir, 'INVALID_RUN', ['--expected-run-id', '0'], 'runId=0');
  const expired = makeBundle(t, { verifiedAt });
  const expiredMetadata = {
    ...expired.metadata,
    sourceCi: { ...expired.metadata.sourceCi, expiresAt: '2020-01-01T00:00:00Z' },
    expiresAt: '2020-01-01T00:00:00Z',
  };
  writeFileSync(path.join(expired.bundleDir, METADATA_NAME), `${JSON.stringify(expiredMetadata, null, 2)}\n`);
  expectCliRejected(expired.bundleDir, 'SOURCE_BUNDLE_EXPIRED', [], '过期 bundle');
  const future = makeBundle(t, { verifiedAt });
  const futureMetadata = { ...future.metadata, verifiedAt: '2099-01-01T00:00:00Z' };
  writeFileSync(path.join(future.bundleDir, METADATA_NAME), `${JSON.stringify(futureMetadata, null, 2)}\n`);
  expectCliRejected(future.bundleDir, 'SOURCE_BUNDLE_FUTURE', [], '未来 verifiedAt');
  const tampered = makeBundle(t, { verifiedAt });
  const zipPath = path.join(tampered.bundleDir, packageAssetName(VERSION));
  writeFileSync(zipPath, Buffer.concat([readFileSync(zipPath), Buffer.from('tamper')]));
  expectCliRejected(tampered.bundleDir, 'PACKAGE_ASSET_MISMATCH', [], '篡改 zip');

  const missingCases = [
    ['--expected-sha', 'EXPECTED_SHA_MISSING', '缺失 expected-sha'],
    ['--expected-channel', 'EXPECTED_CHANNEL_MISSING', '缺失 expected-channel'],
    ['--expected-tag', 'EXPECTED_TAG_MISSING', '缺失 expected-tag'],
    ['--expected-run-id', 'EXPECTED_RUN_ID_MISSING', '缺失 expected-run-id'],
    ['--expected-run-attempt', 'EXPECTED_RUN_ATTEMPT_MISSING', '缺失 expected-run-attempt'],
    ['--expected-fingerprint', 'EXPECTED_FINGERPRINT_MISSING', '缺失 expected-fingerprint'],
  ];
  for (const [flag, code, label] of missingCases) {
    const out = path.join(tempDir(t, `sign-binding-cli-missing-${code.toLowerCase()}-`), 'assets');
    const run = spawnSync(process.execPath, buildArgs(stable.bundleDir, out, { omit: flag }), {
      encoding: 'utf8',
      windowsHide: true,
      env: baseEnv,
    });
    assert.equal(run.status, 1, `${label}: ${run.stderr}`);
    assert.match(run.stderr, new RegExp(code), label);
    assert.equal(existsSync(out), false, `${label}: 拒绝时不得创建输出目录`);
  }
});

test('部分重跑边界：单独重跑 sign-only 解析旧 attempt bundle，verify 重跑/attempt 变化选最新 attempt', (t) => {
  const keys = generateSigningKeys();
  const publicKeyObj = createPublicKey(keys.publicKey);
  const fingerprint = sha256Hex(publicKeyObj.export({ format: 'der', type: 'spki' }));
  const now = '2026-12-30T00:00:00Z';
  const RUN = '90000000001';
  const CI_RUN = '52228414005';
  const baseExpect = {
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedCiRunId: CI_RUN,
    expectedCiRunAttempt: 1,
    now,
  };

  assert.equal(parseBundleArtifactAttempt(`${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`, RUN), 1);
  assert.equal(parseBundleArtifactAttempt(`${BUNDLE_ARTIFACT_PREFIX}${RUN}-12`, RUN), 12);
  assert.equal(parseBundleArtifactAttempt(`${BUNDLE_ARTIFACT_PREFIX}${RUN}-0`, RUN), null);
  assert.equal(parseBundleArtifactAttempt(`${BUNDLE_ARTIFACT_PREFIX}${RUN}-1-extra`, RUN), null);
  assert.equal(parseBundleArtifactAttempt(`${BUNDLE_ARTIFACT_PREFIX}99999999999-1`, RUN), null);
  assert.equal(parseBundleArtifactAttempt('skylight-signed-release-1-1', RUN), null);

  const root1 = tempDir(t, 'release-bundle-normal-');
  const artifact1 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`;
  const bundle1 = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T00:00:00Z' });
  const dir1 = placeBundle(root1, artifact1, bundle1);
  const normal = resolveVerifiedBundle({ bundlesRoot: root1, runId: RUN, runAttempt: 1, ...baseExpect });
  assert.equal(normal.ok, true);
  assert.equal(normal.artifactName, artifact1);
  assert.equal(normal.attempt, 1);
  assert.equal(normal.reusedPreviousAttempt, false);
  assert.equal(path.resolve(normal.bundleDir), path.resolve(dir1));
  assert.equal(normal.metadata.sourceSha, SHA);
  assert.equal(normal.metadata.sourceCi.runId, CI_RUN);
  assert.equal(normal.metadata.sourceCi.runAttempt, 1);
  assert.deepEqual(normal.candidates.map((candidate) => candidate.name), [artifact1]);

  // 只重跑 sign-only：run_attempt=2，但 verify 只在 attempt 1 上传过 bundle。
  const partial = resolveVerifiedBundle({ bundlesRoot: root1, runId: RUN, runAttempt: 2, ...baseExpect });
  assert.equal(partial.artifactName, artifact1);
  assert.equal(partial.attempt, 1);
  assert.equal(partial.reusedPreviousAttempt, true);
  assert.equal(partial.metadata.packageAsset.sha256, bundle1.metadata.packageAsset.sha256);
  const outDir = path.join(tempDir(t, 'release-bundle-partial-sign-'), 'assets');
  const signed = signReleaseWithoutPublish({
    metadata: partial.metadata,
    bundleDir: partial.bundleDir,
    outDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedRunId: CI_RUN,
    expectedRunAttempt: 1,
    expectedFingerprint: fingerprint,
    maxSourceAgeSeconds: 604800,
    now,
  });
  assert.equal(signed.ok, true);
  assert.equal(signed.sourceCi.runAttempt, 1);
  assert.equal(signed.keyFingerprint, fingerprint);
  for (const name of allowedPublicAssets(VERSION)) {
    assert.equal(signed.artifactSha256[name], sha256Hex(readFileSync(path.join(outDir, name))), name);
  }
  const otherFingerprint = sha256Hex(createPublicKey(generateSigningKeys().publicKey).export({ format: 'der', type: 'spki' }));
  const badFpOut = path.join(tempDir(t, 'release-bundle-partial-bad-fp-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({
      metadata: partial.metadata,
      bundleDir: partial.bundleDir,
      outDir: badFpOut,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      expectedSha: SHA,
      expectedChannel: 'stable',
      expectedTag: 'v0.5.0',
      expectedRunId: CI_RUN,
      expectedRunAttempt: 1,
      expectedFingerprint: otherFingerprint,
      maxSourceAgeSeconds: 604800,
      now,
    }),
    (error) => error.code === 'FINGERPRINT_MISMATCH',
  );
  assert.equal(existsSync(badFpOut), false);
  const tamperedOut = path.join(tempDir(t, 'release-bundle-partial-tampered-'), 'assets');
  const zipPath = path.join(dir1, packageAssetName(VERSION));
  writeFileSync(zipPath, Buffer.concat([readFileSync(zipPath), Buffer.from('tamper')]));
  assert.throws(
    () => signReleaseWithoutPublish({
      metadata: partial.metadata,
      bundleDir: partial.bundleDir,
      outDir: tamperedOut,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      expectedSha: SHA,
      expectedChannel: 'stable',
      expectedTag: 'v0.5.0',
      expectedRunId: CI_RUN,
      expectedRunAttempt: 1,
      expectedFingerprint: fingerprint,
      maxSourceAgeSeconds: 604800,
      now,
    }),
    (error) => error.code === 'PACKAGE_ASSET_MISMATCH',
  );
  assert.equal(existsSync(tamperedOut), false);

  // verify 重跑：attempt 1 与 attempt 2 的 bundle 都在，按当前 attempt 取最新。
  const root2 = tempDir(t, 'release-bundle-rerun-');
  const artifact2 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-2`;
  const bundleAttempt1 = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T00:00:00Z' });
  const bundleAttempt2 = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T12:00:00Z' });
  placeBundle(root2, artifact1, bundleAttempt1);
  placeBundle(root2, artifact2, bundleAttempt2);
  const rerun = resolveVerifiedBundle({ bundlesRoot: root2, runId: RUN, runAttempt: 2, ...baseExpect });
  assert.equal(rerun.artifactName, artifact2);
  assert.equal(rerun.attempt, 2);
  assert.equal(rerun.reusedPreviousAttempt, false);
  assert.equal(rerun.metadata.verifiedAt, '2026-12-29T12:00:00Z');
  assert.deepEqual(rerun.candidates.map((candidate) => candidate.name), [artifact2, artifact1]);

  // attempt 继续递增时仍回落到实际存在的最新 verify bundle。
  const changed = resolveVerifiedBundle({ bundlesRoot: root2, runId: RUN, runAttempt: 3, ...baseExpect });
  assert.equal(changed.artifactName, artifact2);
  assert.equal(changed.attempt, 2);
  assert.equal(changed.reusedPreviousAttempt, true);

  // 按来源 CI run/attempt 过滤：旧 sourceCi 的 bundle 不参与选择。
  const root3 = tempDir(t, 'release-bundle-sourceci-');
  const oldCi = makeBundle(t, {
    expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T00:00:00Z', runAttempt: 1, attempt: 1,
  });
  const newCi = makeBundle(t, {
    expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T12:00:00Z', runAttempt: 2, attempt: 2,
  });
  placeBundle(root3, artifact1, oldCi);
  placeBundle(root3, artifact2, newCi);
  const byCi = resolveVerifiedBundle({
    bundlesRoot: root3,
    runId: RUN,
    runAttempt: 2,
    ...baseExpect,
    expectedCiRunAttempt: 2,
  });
  assert.equal(byCi.artifactName, artifact2);
  const staleCandidate = byCi.candidates.find((candidate) => candidate.name === artifact1);
  assert.equal(staleCandidate.eligible, false);
  assert.ok(staleCandidate.reasons.some((reason) => reason.includes('sourceCi.runAttempt=')));
});

test('P1 回归：上游 sourceCi.attempt 不被 release run_attempt 1 误拒，sourceCi.attempt>runAttempt 仍拒绝', (t) => {
  const now = '2026-12-30T00:00:00Z';
  const RUN = '90000000004';
  const CI_RUN = '52228414005';
  const artifact = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`;
  const bundle = makeBundle(t, {
    expiresAt: '2099-01-01T00:00:00Z',
    verifiedAt: '2026-12-29T00:00:00Z',
    attempt: 2,
    runAttempt: 2,
  });
  assert.equal(bundle.metadata.sourceCi.attempt, 2);
  assert.equal(bundle.metadata.sourceCi.runAttempt, 2);
  const root = tempDir(t, 'release-bundle-p1-sourceci-');
  placeBundle(root, artifact, bundle);
  const base = {
    runId: RUN,
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedCiRunId: CI_RUN,
    expectedCiRunAttempt: 2,
    now,
  };
  const resolved = resolveVerifiedBundle({
    bundlesRoot: root,
    ...base,
    runAttempt: 1,
    downloadOutcome: 'success',
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.artifactName, artifact);
  assert.equal(resolved.attempt, 1);
  assert.equal(resolved.metadata.sourceCi.attempt, 2);
  assert.equal(resolved.metadata.sourceCi.runAttempt, 2);
  assert.equal(resolved.reusedPreviousAttempt, false);

  const badRoot = tempDir(t, 'release-bundle-p1-bad-sourceci-');
  const badDir = placeBundle(badRoot, artifact, bundle);
  const badMetadata = {
    ...bundle.metadata,
    sourceCi: { ...bundle.metadata.sourceCi, attempt: 3 },
  };
  writeFileSync(path.join(badDir, METADATA_NAME), `${JSON.stringify(badMetadata, null, 2)}\n`);
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: badRoot,
      ...base,
      runAttempt: 1,
      downloadOutcome: 'success',
    }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'NO_USABLE_BUNDLE_ARTIFACT'
      && error.details.candidates[0].eligible === false
      && error.details.candidates[0].reasons.some((reason) => /sourceCi\.attempt/.test(reason)),
  );
});

test('部分重跑边界：bundle 解析对错误来源/未来 attempt/过期/缺 metadata/下载失败/歧义给出结构化拒绝', (t) => {
  const now = '2026-12-30T00:00:00Z';
  const RUN = '90000000002';
  const artifact1 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`;
  const artifact2 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-2`;
  const base = {
    runId: RUN,
    expectedSha: SHA,
    expectedChannel: 'stable',
    expectedTag: 'v0.5.0',
    expectedCiRunId: '52228414005',
    expectedCiRunAttempt: 1,
    now,
  };
  const valid = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T00:00:00Z' });

  const emptyRoot = tempDir(t, 'release-bundle-empty-');
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: emptyRoot, ...base, runAttempt: 2, downloadOutcome: 'failure',
    }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'DOWNLOAD_FAILED_NO_BUNDLE'
      && error.details.downloadOutcome === 'failure'
      && error.details.runAttempt === 2
      && Array.isArray(error.details.candidates)
      && error.details.candidates.length === 0
      && /仅重跑了 sign-only/.test(error.message)
      && /重跑 verify 或整个 run/.test(error.message),
  );

  const root = tempDir(t, 'release-bundle-errors-');
  placeBundle(root, artifact1, valid);
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: root, ...base, runAttempt: 2, downloadOutcome: 'failure',
    }),
    (error) => error.code === 'RELEASE_BUNDLE_DOWNLOAD_FAILED'
      && error.details.candidates.some((candidate) => candidate.name === artifact1 && candidate.eligible === true),
  );

  const sourceMismatchCases = [
    { override: { expectedTag: 'v0.5.1' }, reason: /tag=/ },
    { override: { expectedChannel: 'nightly' }, reason: /channel=/ },
    { override: { expectedSha: OTHER_SHA }, reason: /sourceSha=/ },
    { override: { expectedCiRunId: '52228414006' }, reason: /sourceCi\.runId=/ },
    { override: { expectedCiRunAttempt: 2 }, reason: /sourceCi\.runAttempt=/ },
  ];
  for (const entry of sourceMismatchCases) {
    assert.throws(
      () => resolveVerifiedBundle({ bundlesRoot: root, ...base, ...entry.override, runAttempt: 1 }),
      (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
        && error.details.reason === 'NO_USABLE_BUNDLE_ARTIFACT'
        && error.details.candidates.length === 1
        && error.details.candidates[0].eligible === false
        && error.details.candidates[0].reasons.some((reason) => entry.reason.test(reason))
        && error.message.includes(artifact1),
      `expect source mismatch code for ${entry.reason}`,
    );
  }

  const futureRoot = tempDir(t, 'release-bundle-future-');
  placeBundle(futureRoot, artifact2, valid);
  assert.throws(
    () => resolveVerifiedBundle({ bundlesRoot: futureRoot, ...base, runAttempt: 1 }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.candidates[0].attempt === 2
      && error.details.candidates[0].reasons.some((reason) => /超过当前 run\.attempt 1/.test(reason)),
  );

  const expiredRoot = tempDir(t, 'release-bundle-expired-');
  const expiredDir = placeBundle(expiredRoot, artifact1, valid);
  const expiredMetadata = {
    ...valid.metadata,
    sourceCi: { ...valid.metadata.sourceCi, expiresAt: '2020-01-01T00:00:00Z' },
    expiresAt: '2020-01-01T00:00:00Z',
  };
  writeFileSync(path.join(expiredDir, METADATA_NAME), `${JSON.stringify(expiredMetadata, null, 2)}\n`);
  assert.throws(
    () => resolveVerifiedBundle({ bundlesRoot: expiredRoot, ...base, runAttempt: 1 }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'BUNDLE_EXPIRED'
      && error.details.candidates[0].reasons.includes('bundle 已过期'),
  );

  const missingMetaRoot = tempDir(t, 'release-bundle-missing-meta-');
  mkdirSync(path.join(missingMetaRoot, artifact1), { recursive: true });
  assert.throws(
    () => resolveVerifiedBundle({ bundlesRoot: missingMetaRoot, ...base, runAttempt: 1 }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'NO_USABLE_BUNDLE_ARTIFACT'
      && error.details.candidates[0].reasons.includes('缺少或无法解析 metadata.json'),
  );

  const badNameRoot = tempDir(t, 'release-bundle-bad-name-');
  mkdirSync(path.join(badNameRoot, `${BUNDLE_ARTIFACT_PREFIX}${RUN}-bad`), { recursive: true });
  assert.throws(
    () => resolveVerifiedBundle({ bundlesRoot: badNameRoot, ...base, runAttempt: 1 }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.candidates[0].attempt === null
      && error.details.candidates[0].reasons.some((reason) => /产物名不匹配/.test(reason)),
  );

  assert.throws(
    () => resolveVerifiedBundleCandidates([
      { name: artifact1, metadata: valid.metadata, bundleDir: '/candidate-a' },
      { name: artifact1, metadata: valid.metadata, bundleDir: '/candidate-b' },
    ], { ...base, runAttempt: 1 }),
    (error) => error.code === 'AMBIGUOUS_RELEASE_BUNDLE'
      && error.details.candidates.length === 2
      && error.details.attempt === 1
      && /多个 verified release bundle 候选/.test(error.message),
  );

  // 最高 attempt 存在但非法时 fail-closed，不得静默回退更旧 attempt。
  const latestInvalidRoot = tempDir(t, 'release-bundle-latest-invalid-');
  placeBundle(latestInvalidRoot, artifact1, valid);
  mkdirSync(path.join(latestInvalidRoot, artifact2), { recursive: true });
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: latestInvalidRoot, ...base, runAttempt: 2, downloadOutcome: 'success',
    }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'LATEST_BUNDLE_INVALID'
      && error.details.latestAttempt === 2
      && error.details.candidates.some((candidate) => candidate.name === artifact1 && candidate.eligible === true)
      && error.details.candidates.some((candidate) => candidate.name === artifact2 && candidate.eligible === false)
      && /拒绝回退更旧 attempt/.test(error.message),
  );

  // --download-outcome 显式为空不得当作成功；非 success 一律拒绝。
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: root, ...base, runAttempt: 1, downloadOutcome: '',
    }),
    (error) => error.code === 'INVALID_ARGUMENT' && /downloadOutcome 不能为空/.test(error.message),
  );
  assert.throws(
    () => resolveVerifiedBundle({
      bundlesRoot: root, ...base, runAttempt: 1, downloadOutcome: 'skipped',
    }),
    (error) => error.code === 'RELEASE_BUNDLE_DOWNLOAD_FAILED'
      && error.details.downloadOutcome === 'skipped'
      && error.details.candidates.some((candidate) => candidate.name === artifact1 && candidate.eligible === true),
  );

  // metadata.json 符号链接不得被跟随；平台不支持创建符号链接时跳过该断言。
  const symlinkRoot = tempDir(t, 'release-bundle-symlink-');
  const symlinkDir = path.join(symlinkRoot, artifact1);
  mkdirSync(symlinkDir, { recursive: true });
  const symlinkTarget = path.join(tempDir(t, 'release-bundle-symlink-target-'), METADATA_NAME);
  writeFileSync(symlinkTarget, `${JSON.stringify(valid.metadata, null, 2)}\n`);
  let symlinkCreated = false;
  try {
    symlinkSync(symlinkTarget, path.join(symlinkDir, METADATA_NAME), 'file');
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }
  if (symlinkCreated) {
    assert.throws(
      () => resolveVerifiedBundle({
        bundlesRoot: symlinkRoot, ...base, runAttempt: 1, downloadOutcome: 'success',
      }),
      (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
        && error.details.candidates[0].reasons.some((reason) => /符号链接/.test(reason)),
    );
  }
});

test('CLI resolve-bundle：写出选中 bundle 路径与来源报告，失败时 stderr 输出结构化诊断', (t) => {
  const RUN = '90000000003';
  const root = tempDir(t, 'release-bundle-cli-');
  const artifact = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`;
  const bundle = makeBundle(t, { expiresAt: '2099-01-01T00:00:00Z', verifiedAt: '2026-12-29T00:00:00Z' });
  placeBundle(root, artifact, bundle);
  const outputFile = path.join(tempDir(t, 'release-bundle-cli-out-'), 'github-output.txt');
  const ok = spawnSync(
    process.execPath,
    [
      SCRIPT, 'resolve-bundle',
      '--bundles-root', root,
      '--run-id', RUN,
      '--run-attempt', '2',
      '--expected-sha', SHA,
      '--expected-channel', 'stable',
      '--expected-tag', 'v0.5.0',
      '--expected-run-id', '52228414005',
      '--expected-run-attempt', '1',
      '--download-outcome', 'success',
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
    },
  );
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  const result = JSON.parse(ok.stdout);
  assert.equal(result.artifactName, artifact);
  assert.equal(result.attempt, 1);
  assert.equal(result.reusedPreviousAttempt, true);
  const outputs = readFileSync(outputFile, 'utf8').split(/\r?\n/);
  assert.ok(outputs.includes(`bundle_artifact=${artifact}`));
  assert.ok(outputs.includes('bundle_attempt=1'));
  assert.ok(outputs.includes('bundle_reused_previous_attempt=true'));
  assert.ok(outputs.some((line) => line.startsWith('bundle_dir=') && line.endsWith(artifact)));

  const emptyRoot = tempDir(t, 'release-bundle-cli-empty-');
  const failed = spawnSync(
    process.execPath,
    [
      SCRIPT, 'resolve-bundle',
      '--bundles-root', emptyRoot,
      '--run-id', RUN,
      '--run-attempt', '2',
      '--expected-sha', SHA,
      '--expected-channel', 'stable',
      '--expected-tag', 'v0.5.0',
      '--expected-run-id', '52228414005',
      '--expected-run-attempt', '1',
      '--download-outcome', 'failure',
    ],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GITHUB_OUTPUT: path.join(emptyRoot, 'never-written.txt') },
    },
  );
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /RELEASE_BUNDLE_UNAVAILABLE/);
  const detailsLine = failed.stderr.split(/\r?\n/).find((line) => line.startsWith('release-automation-details: '));
  assert.ok(detailsLine, failed.stderr);
  const details = JSON.parse(detailsLine.slice('release-automation-details: '.length));
  assert.equal(details.reason, 'DOWNLOAD_FAILED_NO_BUNDLE');
  assert.equal(details.runId, RUN);
  assert.equal(details.runAttempt, 2);
  assert.equal(details.downloadOutcome, 'failure');
  assert.deepEqual(details.candidates, []);

  for (const extraArgs of [['--download-outcome', ''], []]) {
    const badOutcome = spawnSync(
      process.execPath,
      [
        SCRIPT, 'resolve-bundle',
        '--bundles-root', root,
        '--run-id', RUN,
        '--run-attempt', '1',
        '--expected-sha', SHA,
        '--expected-channel', 'stable',
        '--expected-tag', 'v0.5.0',
        '--expected-run-id', '52228414005',
        '--expected-run-attempt', '1',
        ...extraArgs,
      ],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env } },
    );
    assert.equal(badOutcome.status, 1);
    assert.match(badOutcome.stderr, /INVALID_ARGUMENT/);
    assert.match(badOutcome.stderr, /--download-outcome/);
  }
});

test('ZIP 夹具：确定性目录归档保留 UTF-8 路径与文件内容', (t) => {
  const base = tempDir(t, 'release-zip-');
  const source = path.join(base, 'source');
  const zipPath = path.join(base, 'out.zip');
  write(source, 'package-manifest.json', '{"product":"Skylight"}\n');
  write(source, 'payload/明窗.exe', Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  write(source, 'payload/app/main.mjs', 'export const ready = true;\n');
  const result = createZipFromDirectory(source, zipPath, { rootName: PACKAGE_NAME });
  assert.equal(result.fileCount, 3);
  const entries = readZipEntries(zipPath);
  assert.deepEqual([...entries.keys()].sort(), [
    `${PACKAGE_NAME}/package-manifest.json`,
    `${PACKAGE_NAME}/payload/app/main.mjs`,
    `${PACKAGE_NAME}/payload/明窗.exe`,
  ].sort());
  assert.equal(entries.get(`${PACKAGE_NAME}/payload/app/main.mjs`).toString('utf8'), 'export const ready = true;\n');
  assert.deepEqual(entries.get(`${PACKAGE_NAME}/payload/明窗.exe`), Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
});

test('CLI：verify pull_request 输出 publish=false 且不接触 gh，publish 缺密钥直接失败', (t) => {
  const base = tempDir(t, 'release-cli-');
  const outputFile = path.join(base, 'github-output.txt');
  const pr = spawnSync(
    process.execPath,
    [SCRIPT, 'verify', '--event', 'pull_request', '--tag', 'v0.5.0', '--sha', SHA, '--repo', REPO, '--out', path.join(base, 'bundle')],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, GITHUB_OUTPUT: outputFile },
    },
  );
  assert.equal(pr.status, 0, pr.stderr);
  assert.match(pr.stdout, /PULL_REQUEST_VERIFY_ONLY/);
  assert.match(readFileSync(outputFile, 'utf8'), /^publish=false$/m);

  const bundle = makeBundle(t);
  const publishOut = path.join(base, 'publish-out');
  const missing = spawnSync(
    process.execPath,
    [SCRIPT, 'publish', '--bundle', bundle.bundleDir, '--out', publishOut, '--repo', REPO],
    {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, RELEASE_SIGNING_KEY: '', RELEASE_PUBLIC_KEY: '' },
    },
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /禁止发布|SIGNING_KEY_MISSING/);
  assert.equal(existsSync(publishOut), false);
});

test('Release 清单与 metadata 防篡改：缺校验标记、非白名单资产、sourceDirty 测试包被拒绝', (t) => {
  const fixture = makePackageFixture(t);
  const outDir = path.join(tempDir(t, 'stage-unvalidated-'), 'bundle');
  assert.throws(
    () => stageReleaseBundle({
      packageResult: { ...fixture.packageResult, workflow: 'not-main-push-ci.yml' },
      outDir,
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
    }),
    (error) => error.code === 'UNVALIDATED_PACKAGE',
  );
  assert.throws(
    () => stageReleaseBundle({
      packageResult: { ...fixture.packageResult, validation: { status: 1 } },
      outDir,
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
    }),
    (error) => error.code === 'UNVALIDATED_PACKAGE',
  );
  assert.throws(
    () => stageReleaseBundle({
      packageResult: { ...fixture.packageResult, sourceDirty: true },
      outDir,
      version: VERSION,
      sourceSha: SHA,
      channel: 'stable',
      tag: 'v0.5.0',
      releaseName: `Skylight ${VERSION}`,
      prerelease: false,
      notes: 'notes',
      packageVersion: VERSION,
    }),
    (error) => error.code === 'UNVALIDATED_PACKAGE' || error.code === 'SOURCE_DIRTY',
  );
  assert.equal(assertNoConflictingRelease([], { tag: 'v0.5.0' }), true);
});

function makeStatefulReleaseGh({
  initialReleases = [],
  tagRefs = {},
  runs = null,
  view = null,
  onListReleases = null,
  onGetReleaseById = null,
  onReleaseCreate = null,
  onReleaseUpload = null,
  onReleaseEdit = null,
  onReadback = null,
} = {}) {
  const state = {
    releases: initialReleases.map((release) => ({
      ...release,
      assets: Array.isArray(release.assets)
        ? release.assets.map((asset) => (asset !== null && typeof asset === 'object' ? { ...asset } : asset))
        : release.assets,
    })),
    tagRefs: new Map(Object.entries(tagRefs).map(([tagName, ref]) => [tagName, { ...ref }])),
    recorded: [],
    uploadedBytes: new Map(),
    listCalls: 0,
    getByIdCalls: 0,
    createCalls: 0,
    uploadCalls: 0,
    editCalls: 0,
    readbackCalls: 0,
  };
  const optionValue = (args, flag) => {
    const index = args.indexOf(flag);
    return index === -1 ? null : args[index + 1];
  };
  const apiFields = (args) => {
    const fields = {};
    for (let index = 0; index < args.length; index += 1) {
      if (args[index] === '-f' || args[index] === '-F') {
        const pair = String(args[index + 1] ?? '');
        const eq = pair.indexOf('=');
        if (eq !== -1) {
          const key = pair.slice(0, eq);
          const rawVal = pair.slice(eq + 1);
          if (args[index] === '-F') {
            if (rawVal === 'true') fields[key] = true;
            else if (rawVal === 'false') fields[key] = false;
            else if (rawVal === 'null') fields[key] = null;
            else fields[key] = rawVal;
          } else {
            fields[key] = rawVal;
          }
        }
        index += 1;
      }
    }
    return fields;
  };
  const recordAsset = (release, filePath, overrides = {}) => {
    const name = path.basename(filePath);
    if (release.assets.some((asset) => asset.name === name)) {
      throw new Error(`asset already exists on ${release.tag_name}: ${name}`);
    }
    const bytes = readFileSync(filePath);
    const asset = {
      name,
      state: 'uploaded',
      size: bytes.length,
      digest: `sha256:${sha256Hex(bytes)}`,
      ...overrides,
    };
    release.assets.push(asset);
    state.uploadedBytes.set(`${release.tag_name}:${name}`, Buffer.from(bytes));
    return asset;
  };
  const runGh = (args) => {
    state.recorded.push(args);
    if (args[0] === 'api') {
      const method = optionValue(args, '--method') ?? 'GET';
      const uploadTarget = args.find((arg) => typeof arg === 'string' && arg.startsWith('https://'));
      if (method === 'POST' && uploadTarget) {
        state.uploadCalls += 1;
        const parsedUrl = new URL(uploadTarget);
        const match = /^\/repos\/[^/]+\/[^/]+\/releases\/(\d+)\/assets$/.exec(parsedUrl.pathname);
        if (!match) throw new Error(`unexpected upload url: ${uploadTarget}`);
        const releaseId = Number(match[1]);
        const assetName = parsedUrl.searchParams.get('name');
        const inputPath = optionValue(args, '--input');
        const release = state.releases.find((item) => item.id === releaseId);
        if (!release) throw new Error(`release id not found for upload: ${releaseId}`);
        if (typeof onReleaseUpload === 'function') {
          const handled = onReleaseUpload({
            state, release, releaseId, assetName, files: [inputPath], tag: release.tag_name, recordAsset, call: state.uploadCalls,
          });
          if (handled === true) return JSON.stringify({});
        }
        const createdAsset = recordAsset(release, inputPath, { name: assetName });
        return JSON.stringify(createdAsset);
      }

      const endpoint = args.find((arg) => typeof arg === 'string' && arg.startsWith('repos/')) ?? '';
      if (endpoint.includes('/releases?per_page=')) {
        state.listCalls += 1;
        if (typeof onListReleases === 'function') {
          onListReleases({ state, call: state.listCalls });
        }
        return JSON.stringify([state.releases]);
      }
      if (endpoint.includes('/git/matching-refs/tags/')) {
        const tag = decodeURIComponent(endpoint.split('/git/matching-refs/tags/')[1]);
        const ref = state.tagRefs.get(tag);
        if (!ref) return JSON.stringify([]);
        return JSON.stringify([{
          ref: `refs/tags/${tag}`,
          object: { sha: ref.sha, type: ref.type ?? 'commit' },
        }]);
      }
      if (endpoint.includes('/releases/tags/')) {
        state.readbackCalls += 1;
        const tag = decodeURIComponent(endpoint.split('/releases/tags/')[1]);
        if (typeof onReadback === 'function') {
          const override = onReadback({ state, tag, call: state.readbackCalls });
          if (override !== undefined) return JSON.stringify(override);
        }
        const published = state.releases.find((release) => release.tag_name === tag && !release.draft);
        if (!published) throw new Error(`published release not found: ${tag}`);
        return JSON.stringify(published);
      }
      const byIdMatch = /\/releases\/(\d+)$/.exec(endpoint);
      if (byIdMatch) {
        const releaseId = Number(byIdMatch[1]);
        if (method === 'GET') {
          state.getByIdCalls += 1;
          if (typeof onGetReleaseById === 'function') {
            const override = onGetReleaseById({ state, releaseId, call: state.getByIdCalls });
            if (override !== undefined) return JSON.stringify(override);
          }
          const release = state.releases.find((item) => item.id === releaseId);
          if (!release) throw new Error(`release id not found: ${releaseId}`);
          return JSON.stringify(release);
        }
        if (method === 'PATCH') {
          state.editCalls += 1;
          const release = state.releases.find((item) => item.id === releaseId);
          if (!release) throw new Error(`release id not found for patch: ${releaseId}`);
          const fields = apiFields(args);
          if (typeof onReleaseEdit === 'function') {
            const handled = onReleaseEdit({
              state, release, releaseId, tag: release.tag_name, target: fields.target_commitish, fields, args, call: state.editCalls,
            });
            if (handled === true) return JSON.stringify(release);
          }
          if (fields.tag_name !== undefined) release.tag_name = fields.tag_name;
          if (fields.target_commitish !== undefined) release.target_commitish = fields.target_commitish;
          if (fields.name !== undefined) release.name = fields.name;
          if (fields.prerelease !== undefined) release.prerelease = fields.prerelease;
          const nextDraft = fields.draft !== undefined ? fields.draft : release.draft;
          if (!nextDraft && !state.tagRefs.has(release.tag_name) && release.target_commitish) {
            state.tagRefs.set(release.tag_name, { sha: release.target_commitish, type: 'commit' });
          }
          release.draft = nextDraft;
          if (!nextDraft) release.published_at = '2026-12-29T00:05:00Z';
          return JSON.stringify(release);
        }
      }
      throw new Error(`unexpected gh api call (${method}): ${endpoint || uploadTarget || args.join(' ')}`);
    }
    if (args[0] === 'run' && args[1] === 'list') {
      return JSON.stringify(runs ?? [runFixture()]);
    }
    if (args[0] === 'run' && args[1] === 'view') {
      return JSON.stringify(view ?? {
        status: 'completed',
        conclusion: 'success',
        jobs: jobsFixture(),
      });
    }
    if (args[0] === 'release' && args[1] === 'create') {
      state.createCalls += 1;
      const tag = args[2];
      const target = optionValue(args, '--target') ?? '';
      if (args.includes('--verify-tag') && !state.tagRefs.has(tag)) {
        throw new Error(`tag not found: ${tag}`);
      }
      const files = args.filter((arg) => typeof arg === 'string' && path.isAbsolute(arg));
      const releaseId = state.releases.length + 1;
      const release = {
        id: releaseId,
        tag_name: tag,
        target_commitish: target,
        upload_url: `https://uploads.github.com/repos/${REPO}/releases/${releaseId}/assets{?name,label}`,
        name: optionValue(args, '--title') ?? tag,
        prerelease: args.includes('--prerelease'),
        draft: true,
        published_at: null,
        created_at: '2026-12-29T00:00:00Z',
        assets: [],
      };
      state.releases.push(release);
      if (typeof onReleaseCreate === 'function') {
        const handled = onReleaseCreate({ state, release, files, tag, target, recordAsset, call: state.createCalls });
        if (handled === true) return '';
      }
      for (const file of files) recordAsset(release, file);
      if (!state.tagRefs.has(tag) && target) state.tagRefs.set(tag, { sha: target, type: 'commit' });
      release.draft = false;
      release.published_at = '2026-12-29T00:00:00Z';
      return '';
    }
    if (args[0] === 'release' && (args[1] === 'upload' || args[1] === 'edit')) {
      throw new Error(`recovery must write by release ID via gh api, not tag-based gh release ${args[1]}`);
    }
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
  return { state, runGh };
}

test('发布中断后重跑（stable）：草稿部分上传有界恢复、二次中断续传，完整发布后再次重跑严格拒绝且不覆盖', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t);
  const gh = makeStatefulReleaseGh({
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    onReleaseCreate: ({ release, files, recordAsset }) => {
      // 模拟第 1 次发布：仅上传首个 zip 后网络中断，遗留 draft=true
      recordAsset(release, files[0]);
      throw new Error('simulated network drop after uploading 1/4 assets');
    },
    onReleaseUpload: ({ release, files, recordAsset, call }) => {
      if (call === 1) {
        // 模拟第 2 次续传：补传第 2 个附件后再次中断
        recordAsset(release, files[0]);
        throw new Error('simulated network drop during recovery upload');
      }
      return false;
    },
  });

  // 第 1 次发布：中途失败，遗留 1 个已上传附件的 draft
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'interrupt-1-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: gh.runGh,
    }),
    /simulated network drop after uploading 1\/4 assets/,
  );
  assert.equal(gh.state.releases.length, 1);
  assert.equal(gh.state.releases[0].draft, true);
  assert.deepEqual(gh.state.releases[0].assets.map((a) => a.name), [packageAssetName(VERSION)]);
  const originalZipBytes = Buffer.from(gh.state.uploadedBytes.get(`v0.5.0:${packageAssetName(VERSION)}`));

  // 全流程重跑：verify 阶段允许同一已验证版本的可恢复草稿进入发布，不误拒
  const verifyOut = path.join(tempDir(t, 'interrupt-verify-'), 'bundle');
  const verified = verifyRelease({
    event: 'push',
    tag: 'v0.5.0',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir: verifyOut,
    repoRoot: makeRepoRoot(t, VERSION),
    runGh: gh.runGh,
    fetchPackage: () => bundle.packageResult,
    collectCommits: () => ['feat: release test'],
    isAncestor: () => true,
  });
  assert.equal(verified.publish, true);
  assert.equal(verified.recovery.mode, 'resume_draft');
  assert.deepEqual(verified.recovery.reusedAssets, [packageAssetName(VERSION)]);
  assert.equal(verified.recovery.missingAssets.length, 3);

  // 第 2 次重跑：仅补传缺失的 3 个附件（不覆盖 zip），补传 1 个后再次中断
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'interrupt-2-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: gh.runGh,
    }),
    /simulated network drop during recovery upload/,
  );
  assert.equal(gh.state.createCalls, 1, '恢复阶段不得重新 release create');
  assert.equal(gh.state.uploadCalls, 1);
  assert.equal(gh.state.releases[0].draft, true);
  assert.equal(gh.state.releases[0].assets.length, 2);

  // 第 3 次重跑：补传剩余 2 个附件、转正发布并通过发布后回读
  const recovered = publishRelease({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir: path.join(tempDir(t, 'interrupt-3-'), 'assets'),
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: gh.runGh,
  });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recovery.mode, 'resume_draft');
  assert.equal(recovered.recovery.releaseId, 1);
  assert.equal(recovered.recovery.reusedAssets.length, 2);
  assert.equal(recovered.recovery.uploadedAssets.length, 2);
  assert.equal(recovered.recovery.serializationBoundary.remoteAtomicCasSupported, false);
  assert.equal(gh.state.createCalls, 1);
  assert.equal(gh.state.uploadCalls, 3);
  assert.equal(gh.state.editCalls, 1);
  assert.equal(gh.state.releases[0].draft, false);
  assert.deepEqual(recovered.readback.assets, [...allowedPublicAssets(VERSION)].sort());
  assert.deepEqual(gh.state.uploadedBytes.get(`v0.5.0:${packageAssetName(VERSION)}`), originalZipBytes);

  // 第 4 次重跑：完整发布已存在，publish 与 verify 均必须明确拒绝且零写入、不覆盖
  const writesBefore = gh.state.createCalls + gh.state.uploadCalls + gh.state.editCalls;
  const rerunOut = path.join(tempDir(t, 'interrupt-4-'), 'assets');
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: rerunOut,
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: gh.runGh,
    }),
    (error) => error.code === 'RELEASE_ALREADY_EXISTS' && error.details.releaseState === 'complete',
  );
  assert.equal(existsSync(rerunOut), false, '完整发布已存在时不得生成新附件');
  assert.throws(
    () => verifyRelease({
      event: 'push',
      tag: 'v0.5.0',
      sha: SHA,
      mainSha: SHA,
      repo: REPO,
      outDir: path.join(tempDir(t, 'interrupt-4-verify-'), 'bundle'),
      repoRoot: makeRepoRoot(t, VERSION),
      runGh: gh.runGh,
      fetchPackage: () => {
        throw new Error('完整发布已存在时不得拉包');
      },
      collectCommits: () => ['must not collect'],
      isAncestor: () => true,
    }),
    (error) => error.code === 'RELEASE_ALREADY_EXISTS' && error.details.releaseState === 'complete',
  );
  assert.equal(gh.state.createCalls + gh.state.uploadCalls + gh.state.editCalls, writesBefore);
});

test('发布中断边界：全部附件已上传但仍为草稿时只转正不重传；回读瞬间失败后重跑不覆盖完整发布', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t);

  // 场景 A：4 个附件已上传完成，但在 draft=false 转正前中断
  const draftAllGh = makeStatefulReleaseGh({
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    onReleaseCreate: ({ release, files, recordAsset }) => {
      for (const file of files) recordAsset(release, file);
      throw new Error('simulated timeout before draft=false publish');
    },
  });
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'draft-all-1-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: draftAllGh.runGh,
    }),
    /simulated timeout before draft=false publish/,
  );
  const published = publishRelease({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir: path.join(tempDir(t, 'draft-all-2-'), 'assets'),
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: draftAllGh.runGh,
  });
  assert.equal(published.ok, true);
  assert.equal(published.recovery.mode, 'resume_draft');
  assert.equal(published.recovery.reusedAssets.length, 4);
  assert.deepEqual(published.recovery.uploadedAssets, []);
  assert.equal(draftAllGh.state.uploadCalls, 0, '已有全部已校验附件时不得重复上传');
  assert.equal(draftAllGh.state.editCalls, 1);

  // 场景 B：release create 已完整发布，但发布后回读瞬间失败 -> 重跑不得覆盖已完整发布的产物
  const readbackFailGh = makeStatefulReleaseGh({
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    onReadback: ({ call }) => {
      if (call === 1) throw new Error('simulated transient readback 502');
      return undefined;
    },
  });
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'readback-fail-1-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: readbackFailGh.runGh,
    }),
    (error) => error.code === 'POST_PUBLISH_READBACK_FAILED',
  );
  assert.equal(readbackFailGh.state.releases[0].draft, false);
  assert.equal(readbackFailGh.state.releases[0].assets.length, 4);
  const writesBefore = readbackFailGh.state.createCalls + readbackFailGh.state.uploadCalls + readbackFailGh.state.editCalls;
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'readback-fail-2-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: readbackFailGh.runGh,
    }),
    (error) => error.code === 'RELEASE_ALREADY_EXISTS' && error.details.releaseState === 'complete',
  );
  assert.equal(
    readbackFailGh.state.createCalls + readbackFailGh.state.uploadCalls + readbackFailGh.state.editCalls,
    writesBefore,
  );
});

test('发布中断后拒绝不安全恢复：已公开残缺、损坏/篡改/不可校验/额外附件、重复草稿与标签改指均零写入拒绝', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t);
  const validZipAsset = {
    name: packageAssetName(VERSION),
    state: 'uploaded',
    size: readFileSync(path.join(bundle.bundleDir, packageAssetName(VERSION))).length,
    digest: `sha256:${bundle.metadata.packageAsset.sha256}`,
  };

  const cases = [
    {
      label: '已公开但缺少附件（draft=false）',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: false,
        prerelease: false,
        assets: [validZipAsset],
      })],
      code: 'INCOMPLETE_PUBLISHED_RELEASE',
    },
    {
      label: '草稿包含 starter 未完成损坏附件',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: [{ ...validZipAsset, state: 'starter' }],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿已有附件缺少可校验 digest',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: [{ name: packageAssetName(VERSION), state: 'uploaded' }],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿已有附件 digest 与本次已验证构建不一致（篡改）',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: [{ ...validZipAsset, digest: `sha256:${'f'.repeat(64)}` }],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿已有清单附件 digest 被篡改（zip 正常但 manifest 不一致）',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: [
          validZipAsset,
          { name: MANIFEST_NAME, state: 'uploaded', size: 128, digest: `sha256:${'0'.repeat(64)}` },
        ],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿包含非白名单额外附件',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: [validZipAsset, { name: 'evil.exe', state: 'uploaded', digest: `sha256:${'e'.repeat(64)}` }],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿 prerelease 或标题不匹配',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: true,
        assets: [],
      })],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
    {
      label: '草稿 target_commitish 指向其他提交',
      releases: [releaseFixture({
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: OTHER_SHA,
        draft: true,
        prerelease: false,
        assets: [],
      })],
      code: 'TAG_TARGET_MISMATCH',
    },
    {
      label: '同标签存在重复草稿',
      releases: [
        releaseFixture({ id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true }),
        releaseFixture({ id: 2, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true }),
      ],
      code: 'RELEASE_RECOVERY_REJECTED',
    },
  ];

  for (const entry of cases) {
    const gh = makeStatefulReleaseGh({
      initialReleases: entry.releases,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    });
    const rejectOut = path.join(tempDir(t, 'reject-recovery-'), 'assets');
    assert.throws(
      () => publishRelease({
        metadata: bundle.metadata,
        bundleDir: bundle.bundleDir,
        outDir: rejectOut,
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: gh.runGh,
      }),
      (error) => error.code === entry.code,
      entry.label,
    );
    assert.equal(existsSync(rejectOut), false, `${entry.label}: 拒绝恢复后不得残留待上传附件目录`);
    assert.equal(
      gh.state.createCalls + gh.state.uploadCalls + gh.state.editCalls,
      0,
      `${entry.label}: 拒绝恢复时不得执行任何 GitHub 写操作`,
    );
  }

  // 0 附件空草稿（刚创建草稿即中断）：允许补传全部 4 个附件并转正
  const emptyDraftGh = makeStatefulReleaseGh({
    initialReleases: [releaseFixture({
      tag: 'v0.5.0',
      name: `Skylight ${VERSION}`,
      targetCommitish: SHA,
      draft: true,
      prerelease: false,
      assets: [],
    })],
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
  });
  const emptyDraftResult = publishRelease({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir: path.join(tempDir(t, 'empty-draft-resume-'), 'assets'),
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: emptyDraftGh.runGh,
  });
  assert.equal(emptyDraftResult.ok, true);
  assert.equal(emptyDraftResult.recovery.mode, 'resume_draft');
  assert.equal(emptyDraftResult.recovery.releaseId, 1);
  assert.deepEqual(emptyDraftResult.recovery.reusedAssets, []);
  assert.equal(emptyDraftResult.recovery.uploadedAssets.length, 4);
  assert.equal(emptyDraftGh.state.createCalls, 0);
  assert.equal(emptyDraftGh.state.uploadCalls, 4);
  assert.equal(emptyDraftGh.state.editCalls, 1);

  // 恢复补传期间远端标签被改指 -> 后续补传/转正前复验拦截，edit 不得执行，草稿不得转正
  const tagMovedDuringRecoveryGh = makeStatefulReleaseGh({
    initialReleases: [releaseFixture({
      tag: 'v0.5.0',
      name: `Skylight ${VERSION}`,
      targetCommitish: SHA,
      draft: true,
      prerelease: false,
      assets: [validZipAsset],
    })],
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    onReleaseUpload: ({ state, release, files, tag, recordAsset }) => {
      for (const file of files) recordAsset(release, file);
      state.tagRefs.set(tag, { sha: OTHER_SHA, type: 'commit' });
      return true;
    },
  });
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'tag-moved-recovery-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: tagMovedDuringRecoveryGh.runGh,
    }),
    (error) => error.code === 'TAG_TARGET_MISMATCH'
      && (error.details.phase === 'recovery-before-upload' || error.details.phase === 'recovery-before-publish'),
  );
  assert.equal(tagMovedDuringRecoveryGh.state.uploadCalls, 1);
  assert.equal(tagMovedDuringRecoveryGh.state.editCalls, 0);
  assert.equal(tagMovedDuringRecoveryGh.state.releases[0].draft, true);
});

test('nightly 中断恢复与残缺防护：同 SHA 孤立标签/草稿可恢复，已公开残缺 nightly 不误判 NO_MAIN_CHANGES', (t) => {
  const keys = generateSigningKeys();
  const fixture = makePackageFixture(t, { sha: SHA, version: VERSION });

  // 1) 当日已公开 nightly 缺少签名文件 -> verify 必须显式报错，不得静默 NO_MAIN_CHANGES
  assert.throws(
    () => verifyRelease({
      event: 'schedule',
      sha: SHA,
      repo: REPO,
      outDir: path.join(tempDir(t, 'nightly-partial-same-day-'), 'bundle'),
      date: NIGHTLY_DATE,
      repoRoot: makeRepoRoot(t),
      runGh: makeGh({
        releases: [releaseFixture({
          tag: NIGHTLY_TAG,
          name: `Skylight Nightly ${NIGHTLY_VERSION}`,
          prerelease: true,
          draft: false,
          assets: [packageAssetName(NIGHTLY_VERSION)],
        })],
      }),
      fetchPackage: () => fixture.packageResult,
      collectCommits: () => ['feat: nightly'],
    }),
    (error) => error.code === 'INCOMPLETE_PUBLISHED_RELEASE',
  );

  // 2) 前一日同 SHA nightly 残缺（非完整发布）-> selectLatestNightlyRelease 不当作有效基线，今日可正常发新包
  const prevPartialVerify = verifyRelease({
    event: 'schedule',
    sha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'nightly-prev-partial-'), 'bundle'),
    date: NIGHTLY_DATE,
    repoRoot: makeRepoRoot(t),
    runGh: makeGh({
      releases: [releaseFixture({
        tag: `nightly-20261228-${SHA}`,
        name: `Skylight Nightly ${VERSION}-nightly.20261228`,
        prerelease: true,
        draft: false,
        assets: [packageAssetName(`${VERSION}-nightly.20261228`)],
      })],
    }),
    fetchPackage: () => fixture.packageResult,
    collectCommits: () => ['feat: nightly'],
  });
  assert.equal(prevPartialVerify.publish, true);
  assert.equal(prevPartialVerify.tag, NIGHTLY_TAG);

  // 3) nightly 草稿部分上传中断 -> 重跑有界恢复并转正为 prerelease；完成后同日重跑跳过且不覆盖
  const nightlyGh = makeStatefulReleaseGh({
    onReleaseCreate: ({ release, files, recordAsset }) => {
      recordAsset(release, files[0]);
      throw new Error('simulated nightly upload drop');
    },
  });
  const nightlyBundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });
  assert.throws(
    () => publishRelease({
      metadata: nightlyBundle.metadata,
      bundleDir: nightlyBundle.bundleDir,
      outDir: path.join(tempDir(t, 'nightly-resume-1-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: nightlyGh.runGh,
    }),
    /simulated nightly upload drop/,
  );
  const nightlyRecovered = publishRelease({
    metadata: nightlyBundle.metadata,
    bundleDir: nightlyBundle.bundleDir,
    outDir: path.join(tempDir(t, 'nightly-resume-2-'), 'assets'),
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: nightlyGh.runGh,
  });
  assert.equal(nightlyRecovered.ok, true);
  assert.equal(nightlyRecovered.prerelease, true);
  assert.equal(nightlyRecovered.recovery.mode, 'resume_draft');
  assert.equal(nightlyGh.state.releases[0].draft, false);
  assert.equal(nightlyGh.state.releases[0].prerelease, true);
  assert.equal(nightlyGh.state.tagRefs.get(NIGHTLY_TAG)?.sha, SHA);

  // 完成后同日 schedule verify 返回 NO_MAIN_CHANGES 且不拉包、不覆盖
  const afterComplete = verifyRelease({
    event: 'schedule',
    sha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'nightly-after-complete-'), 'bundle'),
    date: NIGHTLY_DATE,
    repoRoot: makeRepoRoot(t),
    runGh: nightlyGh.runGh,
    fetchPackage: () => {
      throw new Error('完整 nightly 已存在时不得拉包');
    },
    collectCommits: () => ['must not collect'],
  });
  assert.equal(afterComplete.ok, true);
  assert.equal(afterComplete.publish, false);
  assert.equal(afterComplete.reason, 'NO_MAIN_CHANGES');

  // 4) nightly 创建同 SHA 标签后、创建 Release 前中断 -> 重跑安全恢复
  const orphanTagGh = makeStatefulReleaseGh({
    tagRefs: { [NIGHTLY_TAG]: { sha: SHA, type: 'commit' } },
  });
  const orphanVerified = verifyRelease({
    event: 'schedule',
    sha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'nightly-orphan-verify-'), 'bundle'),
    date: NIGHTLY_DATE,
    repoRoot: makeRepoRoot(t),
    runGh: orphanTagGh.runGh,
    fetchPackage: () => fixture.packageResult,
    collectCommits: () => ['feat: nightly orphan tag recovery'],
  });
  assert.equal(orphanVerified.publish, true);
  const orphanPublished = publishRelease({
    metadata: nightlyBundle.metadata,
    bundleDir: nightlyBundle.bundleDir,
    outDir: path.join(tempDir(t, 'nightly-orphan-publish-'), 'assets'),
    repo: REPO,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    runGh: orphanTagGh.runGh,
  });
  assert.equal(orphanPublished.ok, true);
  assert.equal(orphanPublished.recovery.mode, 'create');

  // 直接校验 planReleaseRecovery 导出契约
  const freshPlan = planReleaseRecovery([], {
    tag: 'v0.5.0',
    version: VERSION,
    sourceSha: SHA,
    releaseName: `Skylight ${VERSION}`,
    prerelease: false,
  });
  assert.equal(freshPlan.mode, 'create');
  assert.deepEqual(freshPlan.missingAssets, [...allowedPublicAssets(VERSION)]);
});

test('P1 回归：恢复期间草稿被公开改标题或被替换为另一 ID 时按 ID 锁拦截且后续零写（stable/nightly）', (t) => {
  const keys = generateSigningKeys();
  const stableBundle = makeBundle(t);
  const nightlyBundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });

  const channelConfigs = [
    {
      label: 'stable',
      bundle: stableBundle,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    },
    {
      label: 'nightly',
      bundle: nightlyBundle,
      tagRefs: {},
    },
  ];

  for (const cfg of channelConfigs) {
    const zipName = cfg.bundle.metadata.packageAsset.name;
    const zipBytes = readFileSync(path.join(cfg.bundle.bundleDir, zipName));
    const validZipAsset = {
      name: zipName,
      state: 'uploaded',
      size: zipBytes.length,
      digest: `sha256:${cfg.bundle.metadata.packageAsset.sha256}`,
    };

    // 1) 首次 listReleases 返回草稿 ID=1 后，草稿被转为公开并改标题 -> 后续零写，已公开对象不被改回
    const publishedMutatedGh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 1,
        tag: cfg.bundle.metadata.tag,
        name: cfg.bundle.metadata.releaseName,
        targetCommitish: SHA,
        draft: true,
        prerelease: cfg.bundle.metadata.prerelease,
        assets: [validZipAsset],
      })],
      tagRefs: cfg.tagRefs,
      onListReleases: ({ state, call }) => {
        if (call === 2) {
          state.releases[0].draft = false;
          state.releases[0].name = 'Manually Published Title';
        }
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: cfg.bundle.metadata,
        bundleDir: cfg.bundle.bundleDir,
        outDir: path.join(tempDir(t, `p1-pub-${cfg.label}-`), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: publishedMutatedGh.runGh,
      }),
      (error) => error.code === 'RELEASE_ALREADY_EXISTS',
      `${cfg.label}: 草稿转为公开并改标题后必须拒绝`,
    );
    assert.equal(publishedMutatedGh.state.uploadCalls, 0);
    assert.equal(publishedMutatedGh.state.editCalls, 0);
    assert.equal(publishedMutatedGh.state.releases[0].draft, false);
    assert.equal(publishedMutatedGh.state.releases[0].name, 'Manually Published Title');
    assert.equal(publishedMutatedGh.state.releases[0].assets.length, 1);

    // 2) 首次 listReleases 返回草稿 ID=1 后，被替换为同标签公开 Release ID=42 -> 后续零写，ID=42 不受影响
    const replacedPublishedGh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 1,
        tag: cfg.bundle.metadata.tag,
        name: cfg.bundle.metadata.releaseName,
        targetCommitish: SHA,
        draft: true,
        prerelease: cfg.bundle.metadata.prerelease,
        assets: [validZipAsset],
      })],
      tagRefs: cfg.tagRefs,
      onListReleases: ({ state, call }) => {
        if (call === 2) {
          state.releases = [releaseFixture({
            id: 42,
            tag: cfg.bundle.metadata.tag,
            name: cfg.bundle.metadata.releaseName,
            targetCommitish: SHA,
            draft: false,
            prerelease: cfg.bundle.metadata.prerelease,
            assets: [validZipAsset],
          })];
        }
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: cfg.bundle.metadata,
        bundleDir: cfg.bundle.bundleDir,
        outDir: path.join(tempDir(t, `p1-rep-pub-${cfg.label}-`), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: replacedPublishedGh.runGh,
      }),
      (error) => error.code === 'INCOMPLETE_PUBLISHED_RELEASE' || error.code === 'RELEASE_ALREADY_EXISTS',
      `${cfg.label}: 同标签替换为公开 ID=42 必须拒绝`,
    );
    assert.equal(replacedPublishedGh.state.uploadCalls, 0);
    assert.equal(replacedPublishedGh.state.editCalls, 0);
    assert.equal(replacedPublishedGh.state.releases[0].id, 42);
    assert.equal(replacedPublishedGh.state.releases[0].assets.length, 1);

    // 3) 首次 listReleases 返回草稿 ID=1 后，被替换为同标签新草稿 ID=42 -> 按 ID 锁拒绝，零写
    const replacedDraftGh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 1,
        tag: cfg.bundle.metadata.tag,
        name: cfg.bundle.metadata.releaseName,
        targetCommitish: SHA,
        draft: true,
        prerelease: cfg.bundle.metadata.prerelease,
        assets: [validZipAsset],
      })],
      tagRefs: cfg.tagRefs,
      onListReleases: ({ state, call }) => {
        if (call === 2) {
          state.releases = [releaseFixture({
            id: 42,
            tag: cfg.bundle.metadata.tag,
            name: cfg.bundle.metadata.releaseName,
            targetCommitish: SHA,
            draft: true,
            prerelease: cfg.bundle.metadata.prerelease,
            assets: [validZipAsset],
          })];
        }
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: cfg.bundle.metadata,
        bundleDir: cfg.bundle.bundleDir,
        outDir: path.join(tempDir(t, `p1-rep-draft-${cfg.label}-`), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: replacedDraftGh.runGh,
      }),
      (error) => error.code === 'RELEASE_RECOVERY_REJECTED' && error.details.expectedReleaseId === 1,
      `${cfg.label}: 草稿 ID 被替换后必须拒绝`,
    );
    assert.equal(replacedDraftGh.state.uploadCalls, 0);
    assert.equal(replacedDraftGh.state.editCalls, 0);

    // 4) 补传 1 件附件后、下一件补传前草稿被转为公开 -> 后续补传与转正均为零写
    const midUploadPublishedGh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 1,
        tag: cfg.bundle.metadata.tag,
        name: cfg.bundle.metadata.releaseName,
        targetCommitish: SHA,
        draft: true,
        prerelease: cfg.bundle.metadata.prerelease,
        assets: [validZipAsset],
      })],
      tagRefs: cfg.tagRefs,
      onReleaseUpload: ({ state, release, files, assetName, recordAsset, call }) => {
        recordAsset(release, files[0], { name: assetName });
        if (call === 1) {
          release.draft = false;
          release.name = 'Published Mid Upload';
        }
        return true;
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: cfg.bundle.metadata,
        bundleDir: cfg.bundle.bundleDir,
        outDir: path.join(tempDir(t, `p1-mid-upload-${cfg.label}-`), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: midUploadPublishedGh.runGh,
      }),
      (error) => error.code === 'RELEASE_ALREADY_EXISTS',
      `${cfg.label}: 补传间隙草稿被公开后后续补传与转正必须中止`,
    );
    assert.equal(midUploadPublishedGh.state.uploadCalls, 1);
    assert.equal(midUploadPublishedGh.state.editCalls, 0);
    assert.equal(midUploadPublishedGh.state.releases[0].name, 'Published Mid Upload');
    assert.equal(midUploadPublishedGh.state.releases[0].assets.length, 2);
  }

  assert.equal(CONCURRENCY_SERIALIZATION_BOUNDARY.remoteAtomicCasSupported, false);
  assert.throws(
    () => buildAssetUploadUrl({
      repo: REPO,
      releaseId: 1,
      uploadUrl: `https://uploads.github.com/repos/${REPO}/releases/42/assets{?name,label}`,
      assetName: CHECKSUMS_NAME,
    }),
    (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
  );
  assert.throws(
    () => getReleaseById({
      repo: REPO,
      releaseId: 999,
      runGh: makeStatefulReleaseGh({ initialReleases: [] }).runGh,
    }),
    (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
  );
});

test('P1 回归：补传路径与 4 件免上传路径转正前均按 ID 严检 4 件附件，异常保留草稿且 edit=0，并保留发布后回读', (t) => {
  const keys = generateSigningKeys();
  const bundle = makeBundle(t);
  const preSignedDir = path.join(tempDir(t, 'p1-presigned-'), 'assets');
  createSignedReleaseArtifacts({
    metadata: bundle.metadata,
    bundleDir: bundle.bundleDir,
    outDir: preSignedDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
  });
  const makeAssetRecords = () => allowedPublicAssets(VERSION).map((name) => {
    const bytes = readFileSync(path.join(preSignedDir, name));
    return {
      name,
      state: 'uploaded',
      size: bytes.length,
      digest: `sha256:${sha256Hex(bytes)}`,
    };
  });

  const anomalies = [
    {
      label: '删除签名文件',
      mutate: (release) => {
        release.assets = release.assets.filter((asset) => asset.name !== MANIFEST_SIGNATURE_NAME);
      },
    },
    {
      label: '删除 ZIP 主包',
      mutate: (release) => {
        release.assets = release.assets.filter((asset) => asset.name !== packageAssetName(VERSION));
      },
    },
    {
      label: '插入非白名单额外文件',
      mutate: (release) => {
        release.assets.push({ name: 'evil.exe', state: 'uploaded', size: 16, digest: `sha256:${'e'.repeat(64)}` });
      },
    },
    {
      label: '篡改清单摘要',
      mutate: (release) => {
        const target = release.assets.find((asset) => asset.name === MANIFEST_NAME);
        target.digest = `sha256:${'f'.repeat(64)}`;
      },
    },
    {
      label: '上传状态退化为 starter',
      mutate: (release) => {
        const target = release.assets.find((asset) => asset.name === CHECKSUMS_NAME);
        target.state = 'starter';
      },
    },
    {
      label: '附件大小异常',
      mutate: (release) => {
        const target = release.assets.find((asset) => asset.name === MANIFEST_NAME);
        target.size += 1;
      },
    },
  ];

  // 路径 A：补传 3 件后，在转正前发生附件异常 -> 按 ID 拦截，保留草稿，edit=0
  for (const anomaly of anomalies) {
    const zipOnly = makeAssetRecords().filter((asset) => asset.name === packageAssetName(VERSION));
    const gh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 7,
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: zipOnly,
      })],
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
      onReleaseUpload: ({ release, files, assetName, recordAsset, call }) => {
        recordAsset(release, files[0], { name: assetName });
        if (call === 3) anomaly.mutate(release);
        return true;
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: bundle.metadata,
        bundleDir: bundle.bundleDir,
        outDir: path.join(tempDir(t, 'p1-upload-prepub-'), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: gh.runGh,
      }),
      (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
      `补传路径(${anomaly.label}): 转正前必须拦截`,
    );
    assert.equal(gh.state.editCalls, 0, `补传路径(${anomaly.label}): 不得先转正再报错`);
    assert.equal(gh.state.releases[0].draft, true, `补传路径(${anomaly.label}): 必须保留草稿`);
  }

  // 路径 B：4 件齐全免上传路径，在转正前复读前发生异常 -> 按 ID 拦截，upload=0, edit=0, 保留草稿
  for (const anomaly of anomalies) {
    const gh = makeStatefulReleaseGh({
      initialReleases: [releaseFixture({
        id: 8,
        tag: 'v0.5.0',
        name: `Skylight ${VERSION}`,
        targetCommitish: SHA,
        draft: true,
        prerelease: false,
        assets: makeAssetRecords(),
      })],
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
      onGetReleaseById: ({ state, call }) => {
        if (call === 2) anomaly.mutate(state.releases[0]);
        return undefined;
      },
    });
    assert.throws(
      () => publishRelease({
        metadata: bundle.metadata,
        bundleDir: bundle.bundleDir,
        outDir: path.join(tempDir(t, 'p1-skipupload-prepub-'), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: gh.runGh,
      }),
      (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
      `免上传路径(${anomaly.label}): 转正前必须拦截`,
    );
    assert.equal(gh.state.uploadCalls, 0);
    assert.equal(gh.state.editCalls, 0, `免上传路径(${anomaly.label}): 不得先转正再报错`);
    assert.equal(gh.state.releases[0].draft, true);
  }

  // 保留发布后回读：转正后若远端回读被篡改，仍报 POST_PUBLISH_READBACK_MISMATCH
  const postDriftGh = makeStatefulReleaseGh({
    initialReleases: [releaseFixture({
      id: 9,
      tag: 'v0.5.0',
      name: `Skylight ${VERSION}`,
      targetCommitish: SHA,
      draft: true,
      prerelease: false,
      assets: makeAssetRecords(),
    })],
    tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    onReadback: ({ state }) => ({
      ...state.releases[0],
      assets: [
        ...state.releases[0].assets.slice(0, 3),
        { ...state.releases[0].assets[3], digest: `sha256:${'a'.repeat(64)}` },
      ],
    }),
  });
  assert.throws(
    () => publishRelease({
      metadata: bundle.metadata,
      bundleDir: bundle.bundleDir,
      outDir: path.join(tempDir(t, 'p1-post-readback-'), 'assets'),
      repo: REPO,
      signingKey: keys.signingKey,
      publicKey: keys.publicKey,
      runGh: postDriftGh.runGh,
    }),
    (error) => error.code === 'POST_PUBLISH_READBACK_MISMATCH',
  );
  assert.equal(postDriftGh.state.editCalls, 1);
  assert.equal(postDriftGh.state.readbackCalls, 1);
});

test('P2 回归：证据缺失或字段类型错误必须明确拒绝（target_commitish、id、state、digest、size 及回读校验）', (t) => {
  const keys = generateSigningKeys();
  const stableBundle = makeBundle(t);
  const nightlyBundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
  });
  const stableZipSize = readFileSync(path.join(stableBundle.bundleDir, packageAssetName(VERSION))).length;
  const validZip = {
    name: packageAssetName(VERSION),
    state: 'uploaded',
    size: stableZipSize,
    digest: `sha256:${stableBundle.metadata.packageAsset.sha256}`,
  };

  // 1) 缺 target_commitish 或类型错误的空草稿：stable 与无远端标签的 nightly 均必须明确拒绝
  for (const badTarget of [undefined, '', null, 123, {}]) {
    for (const cfg of [
      { label: 'stable', bundle: stableBundle, tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } } },
      { label: 'nightly(无远端标签)', bundle: nightlyBundle, tagRefs: {} },
    ]) {
      const gh = makeStatefulReleaseGh({
        initialReleases: [releaseFixture({
          id: 11,
          tag: cfg.bundle.metadata.tag,
          name: cfg.bundle.metadata.releaseName,
          targetCommitish: badTarget,
          draft: true,
          prerelease: cfg.bundle.metadata.prerelease,
          assets: [],
        })],
        tagRefs: cfg.tagRefs,
      });
      assert.throws(
        () => publishRelease({
          metadata: cfg.bundle.metadata,
          bundleDir: cfg.bundle.bundleDir,
          outDir: path.join(tempDir(t, 'p2-bad-target-'), 'assets'),
          repo: REPO,
          signingKey: keys.signingKey,
          publicKey: keys.publicKey,
          runGh: gh.runGh,
        }),
        (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
        `${cfg.label} target_commitish=${String(badTarget)}`,
      );
      assert.equal(gh.state.createCalls + gh.state.uploadCalls + gh.state.editCalls, 0);
    }

    // nightly verify 阶段也必须直接拒绝缺/错 target_commitish 草稿
    assert.throws(
      () => verifyRelease({
        event: 'schedule',
        sha: SHA,
        repo: REPO,
        outDir: path.join(tempDir(t, 'p2-nightly-verify-target-'), 'bundle'),
        date: NIGHTLY_DATE,
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({
          releases: [releaseFixture({
            id: 12,
            tag: NIGHTLY_TAG,
            name: `Skylight Nightly ${NIGHTLY_VERSION}`,
            targetCommitish: badTarget,
            draft: true,
            prerelease: true,
            assets: [],
          })],
        }),
        fetchPackage: () => {
          throw new Error('草稿 target_commitish 缺失时不得拉包');
        },
        collectCommits: () => ['must not collect'],
      }),
      (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
    );
  }

  // 2) 草稿缺失/错误类型的 id、size、state、digest 均拒绝且零写
  const malformedCases = [
    {
      label: '草稿缺少 id',
      release: releaseFixture({ id: null, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true }),
    },
    {
      label: '草稿 id 为字符串',
      release: releaseFixture({ id: '1', tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true }),
    },
    {
      label: '已有 ZIP 缺少 size',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ name: validZip.name, state: 'uploaded', digest: validZip.digest }],
      }),
    },
    {
      label: '已有 ZIP size 为字符串',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, size: String(stableZipSize) }],
      }),
    },
    {
      label: '已有 ZIP size 为负数',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, size: -1 }],
      }),
    },
    {
      label: '已有 ZIP state 类型错误（数字）',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, state: 123 }],
      }),
    },
    {
      label: '已有 ZIP state 为 null',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, state: null }],
      }),
    },
    {
      label: '已有 ZIP digest 类型错误（数字）',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, digest: 456 }],
      }),
    },
    {
      label: '已有 ZIP digest 为空字符串',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [{ ...validZip, digest: '' }],
      }),
    },
    {
      label: '草稿 assets 包含结构非法条目',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: [null],
      }),
    },
    {
      label: '草稿 draft 字段为字符串类型错误',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: 'true',
        assets: [],
      }),
    },
    {
      label: '草稿 assets 字段不是数组',
      release: releaseFixture({
        id: 1, tag: 'v0.5.0', name: `Skylight ${VERSION}`, targetCommitish: SHA, draft: true,
        assets: 'not-an-array',
      }),
    },
  ];
  for (const entry of malformedCases) {
    const gh = makeStatefulReleaseGh({
      initialReleases: [entry.release],
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    });
    assert.throws(
      () => publishRelease({
        metadata: stableBundle.metadata,
        bundleDir: stableBundle.bundleDir,
        outDir: path.join(tempDir(t, 'p2-malformed-'), 'assets'),
        repo: REPO,
        signingKey: keys.signingKey,
        publicKey: keys.publicKey,
        runGh: gh.runGh,
      }),
      (error) => error.code === 'RELEASE_RECOVERY_REJECTED',
      entry.label,
    );
    assert.equal(gh.state.createCalls + gh.state.uploadCalls + gh.state.editCalls, 0, entry.label);
  }

  // 3) verifyPublishedRelease 回读遇到缺失或类型错误的 state/size/digest/target_commitish 必须拒绝
  const signedDir = path.join(tempDir(t, 'p2-readback-signed-'), 'assets');
  createSignedReleaseArtifacts({
    metadata: stableBundle.metadata,
    bundleDir: stableBundle.bundleDir,
    outDir: signedDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
  });
  const expectedDigests = {};
  const validReadbackAssets = allowedPublicAssets(VERSION).map((name) => {
    const bytes = readFileSync(path.join(signedDir, name));
    expectedDigests[name] = { sha256: sha256Hex(bytes), size: bytes.length };
    return { name, state: 'uploaded', size: bytes.length, digest: `sha256:${sha256Hex(bytes)}` };
  });
  const badReadbacks = [
    {
      label: '回读缺少 size',
      mutate: (assets) => [{ name: assets[0].name, state: 'uploaded', digest: assets[0].digest }, ...assets.slice(1)],
    },
    {
      label: '回读 size 为字符串',
      mutate: (assets) => [{ ...assets[0], size: String(assets[0].size) }, ...assets.slice(1)],
    },
    {
      label: '回读缺少 digest',
      mutate: (assets) => [{ name: assets[0].name, state: 'uploaded', size: assets[0].size }, ...assets.slice(1)],
    },
    {
      label: '回读 digest 类型错误',
      mutate: (assets) => [{ ...assets[0], digest: 123 }, ...assets.slice(1)],
    },
    {
      label: '回读 state 类型错误',
      mutate: (assets) => [{ ...assets[0], state: null }, ...assets.slice(1)],
    },
    {
      label: '回读包含非法 null 附件条目',
      mutate: (assets) => [...assets, null],
    },
  ];
  for (const item of badReadbacks) {
    assert.throws(
      () => verifyPublishedRelease({
        repo: REPO,
        tag: 'v0.5.0',
        metadata: stableBundle.metadata,
        expectedAssetDigests: expectedDigests,
        runGh: makeGh({
          tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
          releaseReadbacks: {
            'v0.5.0': {
              id: 1,
              tag_name: 'v0.5.0',
              target_commitish: SHA,
              name: `Skylight ${VERSION}`,
              draft: false,
              prerelease: false,
              assets: item.mutate(validReadbackAssets),
            },
          },
        }),
      }),
      (error) => error.code === 'POST_PUBLISH_READBACK_MISMATCH',
      item.label,
    );
  }
});

test('workflow_dispatch 无 inputs：仅 refs/heads/main，固定 nightly/sign-only，保留受保护 Environment 与指纹校验', () => {
  const source = readFileSync(WORKFLOW, 'utf8').replace(/\r\n/g, '\n');
  const lines = source.split('\n');
  const onIndex = lines.findIndex((line) => line === 'on:');
  assert.notEqual(onIndex, -1, 'workflow 必须声明 on');
  const permissionsIndex = lines.findIndex((line) => line === 'permissions:');
  assert.notEqual(permissionsIndex, -1, 'workflow 必须声明 permissions');
  const onSection = lines.slice(onIndex, permissionsIndex).join('\n');
  assert.match(onSection, /^  workflow_dispatch:\s*$/m);
  assert.match(onSection, /pull_request:\s*\n\s*branches:\s*\[main\]/);
  assert.match(onSection, /schedule:\s*\n\s*-\s*cron:\s*'17 3 \* \* \*'/);
  assert.match(onSection, /push:\s*\n\s*tags:\s*\n\s*-\s*'v\*\.\*\.\*'/);
  assert.doesNotMatch(source, /^\s*inputs\s*:/m, 'workflow_dispatch 不得声明任何 inputs');
  assert.doesNotMatch(source, /github\.event\.inputs/, '不得读取 workflow_dispatch inputs');
  const dispatchIndex = lines.findIndex((line) => line === '  workflow_dispatch:');
  assert.notEqual(dispatchIndex, -1);
  let nextLine = dispatchIndex + 1;
  while (nextLine < lines.length && lines[nextLine].trim() === '') nextLine += 1;
  assert.match(lines[nextLine], /^\S/, 'workflow_dispatch 不得带子键或 inputs 覆盖项');
  assert.match(source, /^  workflow_dispatch:\s*$/m);
  assert.doesNotMatch(source, /^  publish:\s*$/m, '不得新增 publish job');

  const verifyJob = extractJob(source, 'verify');
  assert.match(verifyJob, /RELEASE_REF:\s*\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(verifyJob, /--ref "\$RELEASE_REF"/);
  assert.match(
    verifyJob,
    /if \[ "\$EVENT_NAME" = "workflow_dispatch" \] && \[ "\$RELEASE_REF" != "refs\/heads\/main" \]/,
  );
  const shellGuard = /if \[ "\$EVENT_NAME" = "workflow_dispatch" \] && \[ "\$RELEASE_REF" != "refs\/heads\/main" \]; then\n([\s\S]*?)\n\s*fi/.exec(verifyJob);
  assert.notEqual(shellGuard, null, '必须存在 workflow_dispatch shell 守卫');
  assert.match(shellGuard[1], /exit 1/, 'workflow_dispatch shell 守卫必须 fail-fast exit 1');
  assert.match(verifyJob, /publish:\s*\$\{\{\s*steps\.plan\.outputs\.publish\s*\}\}/);
  assert.match(verifyJob, /bundle_ready:\s*\$\{\{\s*steps\.plan\.outputs\.bundle_ready\s*\}\}/);
  assert.match(verifyJob, /mode:\s*\$\{\{\s*steps\.plan\.outputs\.mode\s*\}\}/);
  assert.match(verifyJob, /if:\s*steps\.plan\.outputs\.bundle_ready == 'true'/);
  assert.doesNotMatch(verifyJob, /steps\.plan\.outputs\.publish == 'true'/);
  assert.doesNotMatch(verifyJob, /contents:\s*write/);
  assert.doesNotMatch(verifyJob, /actions:\s*write/);
  assert.doesNotMatch(verifyJob, /RELEASE_SIGNING_KEY/);
  assert.doesNotMatch(verifyJob, /RELEASE_PUBLIC_KEY/);

  const signJob = extractJob(source, 'sign-only');
  assert.match(signJob, /needs:\s*verify/);
  assert.match(signJob, /if:\s*needs\.verify\.outputs\.bundle_ready == 'true'/);
  assert.match(signJob, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && needs\.verify\.outputs\.mode == 'sign-only'/);
  assert.doesNotMatch(signJob, /needs\.verify\.outputs\.publish == 'true'/);
  assert.match(signJob, /github\.event_name == 'schedule'/);
  assert.match(signJob, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(signJob, /environment:\s*release/);
  assert.match(signJob, /EXPECTED_KEY_FINGERPRINT:\s*\$\{\{\s*vars\.RELEASE_PUBLIC_KEY_FINGERPRINT\s*\}\}/);
  assert.match(signJob, /--expected-fingerprint/);
  assert.match(signJob, /--expected-sha/);
  assert.match(signJob, /--expected-channel/);
  assert.match(signJob, /--expected-tag/);
  assert.match(signJob, /--expected-run-id/);
  assert.match(signJob, /--expected-run-attempt/);
  assert.doesNotMatch(signJob, /--rehearsal/);
  assert.doesNotMatch(signJob, /release-automation\.mjs publish/);
  assert.doesNotMatch(signJob, /\bgh\s+(?:release|api)\b/);
  assert.match(signJob, /permissions:\s*\n\s*contents:\s*read/);
  assert.doesNotMatch(signJob, /contents:\s*write/);
  assert.doesNotMatch(signJob, /actions:\s*write/);
  assert.equal(WORKFLOW_DISPATCH_REF, 'refs/heads/main');
  assert.deepEqual(WORKFLOW_DISPATCH_MAPPING, {
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    channel: 'nightly',
    published: false,
    rehearsal: false,
    mode: 'sign-only',
  });
});

test('workflow_dispatch verify：main 固定映射 nightly/sign-only，拒绝未知事件/缺失畸形字段/覆盖参数（零 gh 零副作用）', (t) => {
  const fixture = makePackageFixture(t, { sha: SHA, version: VERSION });
  const recorded = [];
  const outDir = path.join(tempDir(t, 'dispatch-verify-'), 'bundle');
  const result = verifyRelease({
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    tag: 'main',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir,
    now: '2026-12-29T12:00:00Z',
    repoRoot: makeRepoRoot(t),
    runGh: makeGh({ releases: [], recorded }),
    fetchPackage: (args) => {
      assert.equal(args.sha, SHA);
      return fixture.packageResult;
    },
    collectCommits: () => ['feat: manual nightly candidate'],
  });
  assert.equal(result.ok, true);
  assert.equal(result.event, 'workflow_dispatch');
  assert.equal(result.publish, false, 'sign-only dispatch 不得声称 publish=true');
  assert.equal(result.bundleReady, true);
  assert.equal(result.channel, 'nightly');
  assert.equal(result.published, false);
  assert.equal(result.rehearsal, false);
  assert.equal(result.mode, 'sign-only');
  assert.deepEqual(result.dispatch, WORKFLOW_DISPATCH_MAPPING);
  assert.equal(result.tag, NIGHTLY_TAG);
  assert.equal(result.version, NIGHTLY_VERSION);
  assert.equal(result.releaseName, `Skylight Nightly ${NIGHTLY_VERSION}`);
  assert.equal(result.prerelease, true);
  assert.equal(result.metadata.channel, 'nightly');
  assert.equal(result.metadata.sourceSha, SHA);
  assert.equal(result.metadata.sourceCi.runId, '52228414005');
  assert.equal(result.metadata.sourceCi.runAttempt, 1);
  assert.equal(result.metadata.expiresAt, '2099-01-01T00:00:00Z');
  assert.equal(result.ci.runId, '52228414005');
  assert.equal(result.ci.attempt, 1);
  assert.equal(existsSync(path.join(outDir, METADATA_NAME)), true);
  assert.equal(recorded.some((args) => args[0] === 'release'), false, 'workflow_dispatch 不得写 Release');
  assert.deepEqual(recorded, [
    ['api', '--paginate', '--slurp', `repos/${REPO}/releases?per_page=100`],
    ['api', `repos/${REPO}/git/matching-refs/tags/${encodeURIComponent(NIGHTLY_TAG)}`],
    buildRunListArgs(SHA),
    ['run', 'view', '52228414005', '--json', 'status,conclusion,jobs'],
  ]);
  const runListArgs = recorded[2];
  assert.equal(runListArgs[runListArgs.indexOf('--workflow') + 1], 'main-push-ci.yml');
  assert.equal(runListArgs[runListArgs.indexOf('--branch') + 1], 'main');
  assert.equal(runListArgs[runListArgs.indexOf('--commit') + 1], SHA);
  assert.equal(runListArgs[runListArgs.indexOf('--status') + 1], 'success');
  assert.equal(recorded.some((args) => args.join(' ').includes('release-automation.yml')), false);
  assert.equal(recorded.some((args) => args.join(' ').includes(REPO + '/releases/')), false, 'verify 不得写 Release API');

  const noChanges = verifyRelease({
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    tag: 'main',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'dispatch-no-changes-'), 'bundle'),
    now: '2026-12-29T12:00:00Z',
    repoRoot: makeRepoRoot(t),
    runGh: makeGh({
      releases: [releaseFixture({
        tag: `nightly-20261228-${SHA}`,
        name: `Skylight Nightly ${VERSION}-nightly.20261228`,
        prerelease: true,
        assets: allowedPublicAssets(`${VERSION}-nightly.20261228`),
      })],
    }),
    fetchPackage: () => {
      throw new Error('无变更时不得拉包');
    },
    collectCommits: () => {
      throw new Error('无变更时不得收集提交');
    },
  });
  assert.equal(noChanges.publish, false);
  assert.equal(noChanges.bundleReady, false);
  assert.equal(noChanges.reason, 'NO_MAIN_CHANGES');
  assert.equal(noChanges.channel, 'nightly');
  assert.equal(noChanges.published, false);
  assert.equal(noChanges.rehearsal, false);
  assert.equal(noChanges.mode, 'sign-only');

  const rejectedEvents = ['release', 'push_tag', 'workflow_dispatch ', '', null, undefined];
  for (const badEvent of rejectedEvents) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-bad-event-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: badEvent,
        ref: 'refs/heads/main',
        tag: 'main',
        sha: SHA,
        mainSha: SHA,
        repo: REPO,
        outDir: badOut,
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
      }),
      (error) => error.code === 'INVALID_EVENT',
      `event=${String(badEvent)}`,
    );
    assert.deepEqual(badRecorded, [], `event=${String(badEvent)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false, `event=${String(badEvent)} 不得创建暂存目录`);
  }

  const rejectedRefs = [
    'refs/heads/feature',
    'refs/tags/v0.5.0',
    'refs/heads/main2',
    'main',
    SHA,
    ' refs/heads/main',
    'refs/heads/main ',
    ' refs/heads/main ',
    '\trefs/heads/main',
    'refs/heads/main\n',
    '',
    null,
    undefined,
  ];
  for (const badRef of rejectedRefs) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-bad-ref-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: badRef,
        tag: 'main',
        sha: SHA,
        mainSha: SHA,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
        fetchPackage: () => {
          throw new Error('非 main ref 不得拉包');
        },
        collectCommits: () => {
          throw new Error('非 main ref 不得收集提交');
        },
      }),
      (error) => error.code === 'WORKFLOW_DISPATCH_REF_REJECTED',
      `ref=${JSON.stringify(badRef)}`,
    );
    assert.deepEqual(badRecorded, [], `ref=${String(badRef)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false, `ref=${String(badRef)} 不得创建暂存目录`);
  }

  const rejectedTags = [
    'v0.5.0', NIGHTLY_TAG, 'nightly', 'feature',
    '', '   ', ' main ', 'main ', ' main', 'main\n', '\tmain',
    null, undefined,
  ];
  for (const badTag of rejectedTags) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-bad-tag-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        tag: badTag,
        sha: SHA,
        mainSha: SHA,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
      }),
      (error) => error.code === 'WORKFLOW_DISPATCH_OVERRIDE_REJECTED',
      `tag=${JSON.stringify(badTag)}`,
    );
    assert.deepEqual(badRecorded, [], `tag=${String(badTag)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false, `tag=${String(badTag)} 不得创建暂存目录`);
  }

  const badShas = ['', '   ', 'a'.repeat(39), 'g'.repeat(40), null, undefined];
  for (const badSha of badShas) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-bad-sha-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        tag: 'main',
        sha: badSha,
        mainSha: SHA,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
      }),
      (error) => error.code === 'INVALID_SHA',
      `sha=${JSON.stringify(badSha)}`,
    );
    assert.deepEqual(badRecorded, [], `sha=${String(badSha)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false);
  }

  const badMainShas = ['', '   ', 'a'.repeat(39), 'g'.repeat(40), null, undefined];
  for (const badMainSha of badMainShas) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-bad-main-sha-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        tag: 'main',
        sha: SHA,
        mainSha: badMainSha,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
      }),
      (error) => error.code === 'INVALID_SHA',
      `mainSha=${JSON.stringify(badMainSha)}`,
    );
    assert.deepEqual(badRecorded, [], `mainSha=${String(badMainSha)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false);
  }

  {
    const badRecorded = [];
    let ancestorCalled = false;
    const badOut = path.join(tempDir(t, 'dispatch-main-sha-mismatch-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        tag: 'main',
        sha: SHA,
        mainSha: OTHER_SHA,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
        isAncestor: (ancestor, descendant) => {
          ancestorCalled = true;
          assert.equal(ancestor, SHA);
          assert.equal(descendant, OTHER_SHA);
          return false;
        },
      }),
      (error) => error.code === 'WORKFLOW_DISPATCH_SHA_REJECTED'
        && error.details.sha === SHA
        && error.details.mainSha === OTHER_SHA,
    );
    assert.equal(ancestorCalled, true);
    assert.deepEqual(badRecorded, [], 'mainSha 不一致不得触碰 gh');
    assert.equal(existsSync(badOut), false);
  }

  {
    const ancestorCalls = [];
    const advancedRecorded = [];
    const advancedFixture = makePackageFixture(t, { sha: SHA, version: VERSION });
    const advancedOut = path.join(tempDir(t, 'dispatch-main-advanced-'), 'bundle');
    const advanced = verifyRelease({
      event: 'workflow_dispatch',
      ref: 'refs/heads/main',
      tag: 'main',
      sha: SHA,
      mainSha: OTHER_SHA,
      repo: REPO,
      outDir: advancedOut,
      now: '2026-12-29T12:00:00Z',
      repoRoot: makeRepoRoot(t),
      runGh: makeGh({ releases: [], recorded: advancedRecorded }),
      fetchPackage: () => advancedFixture.packageResult,
      collectCommits: () => ['feat: main advanced after dispatch'],
      isAncestor: (ancestor, descendant) => {
        ancestorCalls.push([ancestor, descendant]);
        return ancestor === SHA && descendant === OTHER_SHA;
      },
    });
    assert.equal(advanced.ok, true, 'main 前进时目标 SHA 为 main 祖先应允许');
    assert.deepEqual(ancestorCalls, [[SHA, OTHER_SHA]]);
    assert.equal(advanced.sourceSha, SHA);
    assert.equal(advanced.tag, NIGHTLY_TAG);
    assert.equal(advanced.publish, false);
    assert.equal(advanced.bundleReady, true);
  }

  for (const override of [
    { channel: 'stable' },
    { published: true },
    { rehearsal: true },
    { sourceSha: OTHER_SHA },
    { expiresAt: '2099-01-01T00:00:00Z' },
    { publicKey: 'override' },
    { date: '19990101' },
    { date: '' },
  ]) {
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-override-'), 'bundle');
    assert.throws(
      () => verifyRelease({
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        tag: 'main',
        sha: SHA,
        mainSha: SHA,
        repo: REPO,
        outDir: badOut,
        now: '2026-12-29T12:00:00Z',
        repoRoot: makeRepoRoot(t),
        runGh: makeGh({ recorded: badRecorded }),
        ...override,
      }),
      (error) => error.code === 'WORKFLOW_DISPATCH_OVERRIDE_REJECTED',
      JSON.stringify(override),
    );
    assert.deepEqual(badRecorded, [], `${JSON.stringify(override)} 不得触碰 gh`);
    assert.equal(existsSync(badOut), false);
  }

  const stableFixture = makePackageFixture(t, { sha: SHA, version: VERSION });
  const stableRecorded = [];
  const stableOut = path.join(tempDir(t, 'dispatch-stable-push-'), 'bundle');
  const stable = verifyRelease({
    event: 'push',
    tag: 'v0.5.0',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir: stableOut,
    repoRoot: makeRepoRoot(t, VERSION),
    runGh: makeGh({
      recorded: stableRecorded,
      tagRefs: { 'v0.5.0': { sha: SHA, type: 'commit' } },
    }),
    fetchPackage: () => stableFixture.packageResult,
    collectCommits: () => ['feat: stable tag push'],
    isAncestor: () => true,
  });
  assert.equal(stable.channel, 'stable');
  assert.equal(stable.publish, true);
  assert.equal(stable.tag, 'v0.5.0');
  assert.equal(stable.prerelease, false);
  assert.equal(Object.hasOwn(stable, 'dispatch'), false);
  assert.equal(Object.hasOwn(stable, 'mode'), false);
  assert.equal(Object.hasOwn(stable, 'bundleReady'), false);
  assert.equal(stableRecorded.some((args) => args[0] === 'release'), false);
});

test('workflow_dispatch 来源校验：仅接受 main-push-ci 全绿 run，完整 gh 序列、拒绝矩阵与 resolve-bundle 不回退旧 attempt', (t) => {
  const CI_RUN_ID = '52228414005';
  const RELEASE_RUN_ID = '90000000099';
  const fixture = makePackageFixture(t, { sha: SHA, version: VERSION, runId: CI_RUN_ID, attempt: 1, runAttempt: 1 });
  const baseArgs = (overrides = {}) => ({
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    tag: 'main',
    sha: SHA,
    mainSha: SHA,
    repo: REPO,
    outDir: path.join(tempDir(t, 'dispatch-source-'), 'bundle'),
    now: '2026-12-29T12:00:00Z',
    repoRoot: makeRepoRoot(t),
    fetchPackage: () => fixture.packageResult,
    collectCommits: () => ['feat: dispatch source ci'],
    ...overrides,
  });

  const recorded = [];
  const outDir = path.join(tempDir(t, 'dispatch-source-success-'), 'bundle');
  const result = verifyRelease(baseArgs({
    outDir,
    runGh: makeGh({
      releases: [],
      recorded,
      runs: [runFixture(SHA, { databaseId: CI_RUN_ID, workflowName: 'Main Push CI' })],
    }),
  }));
  assert.equal(result.ok, true);
  assert.equal(result.publish, false);
  assert.equal(result.bundleReady, true);
  assert.equal(result.mode, 'sign-only');
  assert.equal(result.published, false);
  assert.deepEqual(result.ci, {
    sha: SHA,
    runId: CI_RUN_ID,
    attempt: 1,
    jobs: [...EXPECTED_MAIN_CI_JOBS].sort(),
  });
  assert.equal(result.ci.runId, CI_RUN_ID);
  assert.notEqual(result.ci.runId, RELEASE_RUN_ID);
  assert.deepEqual(result.metadata.sourceCi, {
    runId: CI_RUN_ID,
    attempt: 1,
    runAttempt: 1,
    expiresAt: '2099-01-01T00:00:00Z',
  });
  assert.equal(result.metadata.sourceCi.runId, result.ci.runId, 'metadata.sourceCi 必须与 result.ci 同一 main-push-ci run');
  assert.equal(result.metadata.sourceCi.runAttempt, result.ci.attempt);
  assert.equal(result.metadata.sourceSha, SHA);
  assert.equal(existsSync(path.join(outDir, METADATA_NAME)), true);
  assert.deepEqual(recorded, [
    ['api', '--paginate', '--slurp', `repos/${REPO}/releases?per_page=100`],
    ['api', `repos/${REPO}/git/matching-refs/tags/${encodeURIComponent(NIGHTLY_TAG)}`],
    buildRunListArgs(SHA),
    ['run', 'view', CI_RUN_ID, '--json', 'status,conclusion,jobs'],
  ]);
  const runList = recorded[2];
  assert.equal(runList[runList.indexOf('--workflow') + 1], 'main-push-ci.yml');
  assert.equal(runList[runList.indexOf('--branch') + 1], 'main');
  assert.equal(runList[runList.indexOf('--commit') + 1], SHA);
  assert.equal(runList[runList.indexOf('--status') + 1], 'success');
  assert.equal(recorded[3][2], CI_RUN_ID);
  for (const args of recorded) {
    assert.equal(args.join(' ').includes('release-automation.yml'), false, '不得查询 release-automation.yml run');
    assert.equal(args.join(' ').includes(RELEASE_RUN_ID), false, '不得引用 release run id');
    assert.equal(args[0] === 'release', false, 'verify 不得写 Release');
    assert.equal(args.includes('--method'), false, 'verify 不得发写 HTTP 请求');
  }

  const runReject = ({ label, ghOptions = {}, expectCode, expectFetch, packageResult = fixture.packageResult, check = null }) => {
    let fetchCalls = 0;
    const badRecorded = [];
    const badOut = path.join(tempDir(t, 'dispatch-source-reject-'), 'bundle');
    assert.throws(
      () => verifyRelease(baseArgs({
        outDir: badOut,
        runGh: makeGh({
          releases: [],
          recorded: badRecorded,
          runs: [runFixture(SHA, { databaseId: CI_RUN_ID })],
          ...ghOptions,
        }),
        fetchPackage: () => {
          fetchCalls += 1;
          return packageResult;
        },
      })),
      (error) => {
        if (error.code !== expectCode) return false;
        if (typeof check === 'function') return check(error);
        return true;
      },
      label,
    );
    assert.equal(fetchCalls, expectFetch, `${label}: fetchPackage 调用次数`);
    assert.equal(existsSync(badOut), false, `${label}: 不得创建暂存目录`);
    assert.equal(badRecorded.some((args) => args[0] === 'release'), false, `${label}: 不得写 Release`);
    assert.equal(badRecorded.some((args) => args.includes('--method')), false, `${label}: 不得发写请求`);
    return badRecorded;
  };

  const missingRunRecorded = runReject({
    label: '缺 main-push-ci run',
    ghOptions: { runs: [] },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
  });
  assert.equal(missingRunRecorded.some((args) => args[0] === 'run' && args[1] === 'view'), false, '缺 run 时不得 run view');
  assert.ok(missingRunRecorded.some((args) => args[0] === 'run' && args[1] === 'list'));

  const failedRunRecorded = runReject({
    label: '非成功 run（run list conclusion=failure）',
    ghOptions: { runs: [runFixture(SHA, { databaseId: CI_RUN_ID, conclusion: 'failure' })] },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
  });
  assert.equal(failedRunRecorded.some((args) => args[0] === 'run' && args[1] === 'view'), false);

  runReject({
    label: '非成功 run（run list in_progress）',
    ghOptions: { runs: [runFixture(SHA, { databaseId: CI_RUN_ID, status: 'in_progress', conclusion: null })] },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
  });

  runReject({
    label: '非成功 run（run view conclusion=failure）',
    ghOptions: { view: { status: 'completed', conclusion: 'failure', jobs: jobsFixture() } },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
  });

  runReject({
    label: '任一 job 失败',
    ghOptions: {
      view: {
        status: 'completed',
        conclusion: 'success',
        jobs: jobsFixture({ 'rune-windows-release': { conclusion: 'failure' } }),
      },
    },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
    check: (error) => error.details.badJobs.some((line) => line.startsWith('rune-windows-release:')),
  });

  runReject({
    label: '缺少期望 job',
    ghOptions: {
      view: {
        status: 'completed',
        conclusion: 'success',
        jobs: jobsFixture().filter((job) => job.name !== EXPECTED_MAIN_CI_JOBS[0]),
      },
    },
    expectCode: 'CI_NOT_GREEN',
    expectFetch: 0,
    check: (error) => error.details.missingJobs.includes(EXPECTED_MAIN_CI_JOBS[0]),
  });

  runReject({
    label: 'artifact 过期',
    packageResult: { ...fixture.packageResult, expiresAt: '2000-01-01T00:00:00Z' },
    expectCode: 'SOURCE_BUNDLE_EXPIRED',
    expectFetch: 1,
  });

  runReject({
    label: '来源 workflow 非 main-push-ci',
    packageResult: { ...fixture.packageResult, workflow: 'release-automation.yml' },
    expectCode: 'UNVALIDATED_PACKAGE',
    expectFetch: 1,
  });

  runReject({
    label: '来源 branch 非 main',
    packageResult: { ...fixture.packageResult, branch: 'feature' },
    expectCode: 'UNVALIDATED_PACKAGE',
    expectFetch: 1,
  });

  runReject({
    label: '来源 validatedSourceHead 不匹配',
    packageResult: { ...fixture.packageResult, validatedSourceHead: OTHER_SHA },
    expectCode: 'UNVALIDATED_PACKAGE',
    expectFetch: 1,
  });

  runReject({
    label: '来源 sourceCi runId 与已验证 run 不符',
    packageResult: { ...fixture.packageResult, runId: RELEASE_RUN_ID },
    expectCode: 'CI_SOURCE_MISMATCH',
    expectFetch: 1,
    check: (error) => error.details.packageRunId === RELEASE_RUN_ID
      && error.details.verifiedRunId === CI_RUN_ID,
  });

  runReject({
    label: '来源 sourceCi runAttempt 与已验证 attempt 不符',
    packageResult: { ...fixture.packageResult, runAttempt: 2 },
    expectCode: 'CI_SOURCE_MISMATCH',
    expectFetch: 1,
    check: (error) => error.details.packageRunAttempt === 2
      && error.details.verifiedRunAttempt === 1,
  });

  // resolve-bundle：最新 attempt 无效时拒绝回退更旧 attempt，且来源必须匹配 main-push-ci run。
  const RUN = '90000000002';
  const artifact1 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-1`;
  const artifact2 = `${BUNDLE_ARTIFACT_PREFIX}${RUN}-2`;
  const nightlyBundle = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
    runId: CI_RUN_ID,
    attempt: 1,
    runAttempt: 1,
    expiresAt: '2099-01-01T00:00:00Z',
    verifiedAt: '2026-12-29T00:00:00Z',
  });
  const bundleRoot = tempDir(t, 'dispatch-resolve-bundle-');
  placeBundle(bundleRoot, artifact1, nightlyBundle);
  mkdirSync(path.join(bundleRoot, artifact2), { recursive: true });
  const resolveBase = {
    bundlesRoot: bundleRoot,
    runId: RUN,
    expectedSha: SHA,
    expectedChannel: 'nightly',
    expectedTag: NIGHTLY_TAG,
    expectedCiRunId: CI_RUN_ID,
    expectedCiRunAttempt: 1,
    now: '2026-12-30T00:00:00Z',
  };
  assert.throws(
    () => resolveVerifiedBundle({ ...resolveBase, runAttempt: 2, downloadOutcome: 'success' }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'LATEST_BUNDLE_INVALID'
      && error.details.latestAttempt === 2
      && error.details.candidates.some((candidate) => candidate.name === artifact1 && candidate.eligible === true)
      && error.details.candidates.some((candidate) => candidate.name === artifact2 && candidate.eligible === false)
      && /拒绝回退更旧 attempt/.test(error.message),
  );
  const sourceMismatchRoot = tempDir(t, 'dispatch-resolve-source-mismatch-');
  placeBundle(sourceMismatchRoot, artifact1, nightlyBundle);
  assert.throws(
    () => resolveVerifiedBundle({
      ...resolveBase,
      bundlesRoot: sourceMismatchRoot,
      runAttempt: 1,
      downloadOutcome: 'success',
      expectedCiRunId: RELEASE_RUN_ID,
    }),
    (error) => error.code === 'RELEASE_BUNDLE_UNAVAILABLE'
      && error.details.reason === 'NO_USABLE_BUNDLE_ARTIFACT'
      && error.details.candidates[0].eligible === false
      && error.details.candidates[0].reasons.some((reason) => /sourceCi\.runId=/.test(reason)),
  );
  const resolved = resolveVerifiedBundle({
    ...resolveBase,
    bundlesRoot: sourceMismatchRoot,
    runAttempt: 1,
    downloadOutcome: 'success',
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.artifactName, artifact1);
  assert.equal(resolved.attempt, 1);
  assert.equal(resolved.metadata.sourceCi.runId, CI_RUN_ID);
  assert.equal(resolved.metadata.channel, 'nightly');
});

test('workflow_dispatch sign-only 与 CLI：禁止覆盖参数、保留指纹/来源绑定，stable tag push 不受影响', (t) => {
  const keys = generateSigningKeys();
  const publicKeyObj = createPublicKey(keys.publicKey);
  const fingerprint = sha256Hex(publicKeyObj.export({ format: 'der', type: 'spki' }));
  const otherFingerprint = sha256Hex(createPublicKey(generateSigningKeys().publicKey).export({ format: 'der', type: 'spki' }));
  const verifiedAt = '2026-12-29T00:00:00Z';
  const nightly = makeBundle(t, {
    channel: 'nightly',
    version: NIGHTLY_VERSION,
    packageVersion: VERSION,
    sourceSha: SHA,
    tag: NIGHTLY_TAG,
    releaseName: `Skylight Nightly ${NIGHTLY_VERSION}`,
    prerelease: true,
    expiresAt: '2099-01-01T00:00:00Z',
    verifiedAt,
  });
  const baseOptions = {
    metadata: nightly.metadata,
    bundleDir: nightly.bundleDir,
    signingKey: keys.signingKey,
    publicKey: keys.publicKey,
    expectedSha: SHA,
    expectedChannel: 'nightly',
    expectedTag: NIGHTLY_TAG,
    expectedRunId: '52228414005',
    expectedRunAttempt: 1,
    expectedFingerprint: fingerprint,
    maxSourceAgeSeconds: 604800,
    now: '2026-12-30T00:00:00Z',
  };
  const outDir = path.join(tempDir(t, 'dispatch-sign-only-'), 'assets');
  const signed = signReleaseWithoutPublish({ ...baseOptions, outDir });
  assert.equal(signed.ok, true);
  assert.equal(signed.mode, 'sign-without-publish');
  assert.equal(signed.published, false);
  assert.equal(signed.rehearsal, false);
  assert.equal(signed.channel, 'nightly');
  assert.equal(signed.tag, NIGHTLY_TAG);
  assert.equal(signed.keyFingerprint, fingerprint);
  assert.equal(signed.sourceCi.runId, '52228414005');
  assert.equal(signed.sourceCi.runAttempt, 1);
  assert.deepEqual(readdirSync(outDir).sort(), [...allowedPublicAssets(NIGHTLY_VERSION)].sort());

  const missingFpOut = path.join(tempDir(t, 'dispatch-sign-no-fp-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, outDir: missingFpOut, expectedFingerprint: null }),
    (error) => error.code === 'EXPECTED_FINGERPRINT_MISSING',
  );
  assert.equal(existsSync(missingFpOut), false);
  const badFpOut = path.join(tempDir(t, 'dispatch-sign-bad-fp-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, outDir: badFpOut, expectedFingerprint: otherFingerprint }),
    (error) => error.code === 'FINGERPRINT_MISMATCH',
  );
  assert.equal(existsSync(badFpOut), false);
  const badChannelOut = path.join(tempDir(t, 'dispatch-sign-bad-channel-'), 'assets');
  assert.throws(
    () => signReleaseWithoutPublish({ ...baseOptions, outDir: badChannelOut, expectedChannel: 'stable' }),
    (error) => error.code === 'CHANNEL_MISMATCH',
  );
  assert.equal(existsSync(badChannelOut), false);

  const cliBase = [
    SCRIPT, 'verify',
    '--event', 'workflow_dispatch',
    '--ref', 'refs/heads/main',
    '--tag', 'main',
    '--sha', SHA,
    '--main-sha', SHA,
    '--repo', REPO,
  ];
  const overrideArgs = [
    ['--channel', 'stable'],
    ['--source-sha', OTHER_SHA],
    ['--expires-at', '2099-01-01T00:00:00Z'],
    ['--public-key', 'override-key'],
    ['--publish', 'true'],
    ['--rehearsal'],
    ['--expected-channel', 'stable'],
    ['--expected-fingerprint', fingerprint],
    ['--date', '19990101'],
  ];
  for (const extra of overrideArgs) {
    const cliOut = path.join(tempDir(t, 'dispatch-cli-override-'), 'bundle');
    const run = spawnSync(
      process.execPath,
      [...cliBase, '--out', cliOut, ...extra],
      { encoding: 'utf8', windowsHide: true, env: { ...process.env } },
    );
    assert.notEqual(run.status, 0, `${extra.join(' ')} 必须拒绝`);
    assert.match(run.stderr, /INVALID_ARGUMENT|未知参数|拒绝覆盖参数|仅适用于/, `${extra.join(' ')}: ${run.stderr}`);
    assert.equal(existsSync(cliOut), false, `${extra.join(' ')} 拒绝时不得创建输出目录`);
  }

  const badTagRun = spawnSync(
    process.execPath,
    [
      SCRIPT, 'verify',
      '--event', 'workflow_dispatch',
      '--ref', 'refs/heads/main',
      '--tag', 'v0.5.0',
      '--sha', SHA,
      '--main-sha', SHA,
      '--repo', REPO,
      '--out', path.join(tempDir(t, 'dispatch-cli-bad-tag-'), 'bundle'),
    ],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env } },
  );
  assert.equal(badTagRun.status, 1);
  assert.match(badTagRun.stderr, /WORKFLOW_DISPATCH_OVERRIDE_REJECTED/);

  const badRefRun = spawnSync(
    process.execPath,
    [
      SCRIPT, 'verify',
      '--event', 'workflow_dispatch',
      '--ref', 'refs/tags/v0.5.0',
      '--tag', 'main',
      '--sha', SHA,
      '--main-sha', SHA,
      '--repo', REPO,
      '--out', path.join(tempDir(t, 'dispatch-cli-bad-ref-'), 'bundle'),
    ],
    { encoding: 'utf8', windowsHide: true, env: { ...process.env } },
  );
  assert.equal(badRefRun.status, 1);
  assert.match(badRefRun.stderr, /WORKFLOW_DISPATCH_REF_REJECTED/);
});
