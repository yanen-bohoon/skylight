import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CHECKSUMS_NAME,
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
  buildReleaseManifest,
  buildReleaseNotes,
  createSignedReleaseArtifacts,
  createZipFromDirectory,
  formatUtcDate,
  nightlyChangeDecision,
  nightlyTag,
  nightlyVersion,
  packageAssetName,
  parseNightlyTag,
  parseStableTag,
  publishRelease,
  requireSigningKeys,
  selectLatestNightlyRelease,
  serializeManifest,
  sha256Hex,
  stageReleaseBundle,
  validateReleaseManifest,
  verifyMainCiGreen,
  verifyRelease,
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

function makePackageFixture(t, { sha = SHA, version = VERSION } = {}) {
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
    runId: '52228414005',
    attempt: 1,
    artifactName: 'skylight-windows-release-52228414005-1',
    packageRoot,
    sourceHead: sha,
    sourceDirty: false,
    validatedSourceHead: sha,
    fileCount: 1,
    totalBytes: 10,
    validation: { status: 0, output: 'release package ok' },
  };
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
  tag,
  name = tag,
  prerelease = false,
  draft = false,
  publishedAt = '2026-12-28T00:00:00Z',
  assets = [],
}) {
  return {
    tag_name: tag,
    name,
    prerelease,
    draft,
    published_at: publishedAt,
    assets: assets.map((assetName) => ({ name: assetName })),
  };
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
        tag_name: tag,
        name: optionValue(args, '--title'),
        prerelease: args.includes('--prerelease'),
        draft: false,
        published_at: '2026-12-29T00:00:00Z',
        assets: args
          .filter((arg) => typeof arg === 'string' && path.isAbsolute(arg))
          .map((arg) => ({ name: path.basename(arg) })),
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
} = {}) {
  const fixture = makePackageFixture(t, { sha: packageSha, version: packageVersion });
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
  });
  return { ...fixture, bundleDir, metadata };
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
  assert.match(source, /schedule:\s*\n\s*-\s*cron:\s*'[^']+'/);
  assert.match(source, /push:\s*\n\s*tags:\s*\n\s*-\s*'v\*\.\*\.\*'/);
  assert.match(source, /^permissions:\s*\n\s*contents:\s*read/m);

  const verifyJob = extractJob(source, 'verify');
  assert.match(verifyJob, /permissions:\s*\n\s*contents:\s*read\s*\n\s*actions:\s*read/);
  assert.doesNotMatch(verifyJob, /contents:\s*write/);
  assert.doesNotMatch(verifyJob, /actions:\s*write/);
  assert.doesNotMatch(verifyJob, /RELEASE_SIGNING_KEY/);
  assert.match(verifyJob, /if:\s*steps\.plan\.outputs\.publish == 'true'/);
  assert.match(verifyJob, /node scripts\/ci\/release-automation\.mjs verify/);

  const releaseJob = extractJob(source, 'release');
  assert.match(releaseJob, /needs:\s*verify/);
  assert.match(releaseJob, /if:\s*needs\.verify\.outputs\.publish == 'true'/);
  assert.match(releaseJob, /github\.event_name == 'schedule'/);
  assert.match(releaseJob, /startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.doesNotMatch(releaseJob, /pull_request/);
  assert.match(releaseJob, /environment:\s*release/);
  assert.match(releaseJob, /permissions:\s*\n\s*contents:\s*write/);
  assert.doesNotMatch(releaseJob, /actions:\s*write/);
  assert.match(releaseJob, /RELEASE_SIGNING_KEY:\s*\$\{\{\s*secrets\.RELEASE_SIGNING_KEY\s*\}\}/);
  assert.match(releaseJob, /RELEASE_PUBLIC_KEY:\s*\$\{\{\s*vars\.RELEASE_PUBLIC_KEY\s*\}\}/);

  for (const line of source.split(/\r?\n/).filter((item) => /^\s*-?\s*uses:/.test(item))) {
    assert.match(line, /@[0-9a-f]{40}\b/, `action 必须固定到 40 位提交：${line}`);
  }
  assert.equal(source.includes('--clobber'), false, 'workflow 不得覆盖已有附件');
  assert.equal(readFileSync(SCRIPT, 'utf8').includes('--clobber'), false, '发布脚本不得覆盖已有附件');
});

test('nightly 无变更跳过：最近 nightly 与 main 同 SHA 时不查 CI、不暂存、不发布', (t) => {
  const latest = releaseFixture({
    tag: `nightly-20261228-${SHA}`,
    name: `Skylight Nightly ${VERSION}-nightly.20261228`,
    prerelease: true,
    publishedAt: '2026-12-28T03:17:00Z',
  });
  const stable = releaseFixture({
    tag: 'v0.4.0',
    name: 'Skylight 0.4.0',
    prerelease: false,
    publishedAt: '2026-12-20T00:00:00Z',
  });
  const older = releaseFixture({
    tag: `nightly-20261227-${OTHER_SHA}`,
    name: `Skylight Nightly ${VERSION}-nightly.20261227`,
    prerelease: true,
    publishedAt: '2026-12-27T03:17:00Z',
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
  const bundle = makeBundle(t);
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
  });
  assert.equal(verified.publish, true);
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
