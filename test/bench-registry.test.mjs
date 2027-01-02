import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod as realChmod, mkdtemp, rm, stat, writeFile as realWriteFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix as pathPosix, win32 as pathWin32 } from 'node:path';

import {
  BENCH_ERROR_CODES,
  compareExpectedRevision,
  deriveBenchId,
  nextRevision,
  validateBenchRecord,
  validatePersistedBenchRecord,
} from '../host/bench-contract.js';
import { createHostEvidence } from '../host/bench-host-issuer.js';
import {
  BENCH_REGISTRY_DOCUMENT_FIELDS,
  BENCH_REGISTRY_ERROR_CODES,
  BENCH_REGISTRY_FILENAME,
  BENCH_REGISTRY_FILE_MODE,
  BENCH_REGISTRY_SECURITY_CONTRACT,
  BENCH_REGISTRY_VERSION,
  BenchRegistry,
  createBenchRegistry,
  isBenchRegistryDocument,
  isBenchRegistryFailure,
  parseBenchRegistryDocument,
  validateBenchRegistryDocument,
} from '../host/bench-registry.js';
import {
  MAC_A,
  MAC_B,
  MAC_C,
  PROJECT_A,
  PROJECT_B,
  createFakeClock,
  createFakeFileSystem,
  hostEvidenceFor,
  makeBench,
  makeDocument,
  withBindingRevision,
} from './bench-registry-harness.mjs';

const PATH = '/virtual/skylight/benches.json';

const makeStore = (fs, overrides = {}) => createBenchRegistry({
  path: PATH,
  fs,
  platform: 'linux',
  now: createFakeClock().now,
  tmpIdFactory: () => 'tmp-1',
  ...overrides,
});

const assertFailure = (result, code, reason = undefined) => {
  assert.equal(result?.ok, false, `expected failure ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.code, code, JSON.stringify(result));
  if (reason !== undefined) assert.equal(result.reason ?? result.details?.reason, reason, JSON.stringify(result));
  assert.equal(Object.isFrozen(result), true, 'failures are frozen');
  assert.doesNotThrow(() => JSON.stringify(result), 'failures are JSON safe');
};

const assertWriteFailure = (result, stage, extra = {}, reason = 'write-failed') => {
  assertFailure(result, BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, reason);
  assert.equal(result.details.stage, stage, JSON.stringify(result));
  for (const [key, value] of Object.entries(extra)) {
    assert.equal(result.details[key], value, `${key}: ${JSON.stringify(result)}`);
  }
};

const benchFor = (projectKey, mac, serial, alias) => makeBench({ projectKey, mac, serial, alias });

/* ─────────────────────────── 1. 公共模型与路径配置 ─────────────────────────── */

test('ownershipQuery reports the array that exceeds 1024 IDs', async () => {
  const store = makeStore(createFakeFileSystem());
  for (const field of ['stableDeviceIds', 'targetIds']) {
    const ids = Array.from({ length: 1024 }, (_, index) => `id-${index}`);
    assert.equal((await store.ownershipQuery(PROJECT_A, { [field]: ids })).ok, true);
    const result = await store.ownershipQuery(PROJECT_A, { [field]: [...ids, 'extra'] });
    assertFailure(result, BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(result.details.field, field);
  }
});

test('bench registry 常量与组合根：固定文件名/版本、路径必须显式传入且无默认根目录', () => {
  assert.equal(BENCH_REGISTRY_FILENAME, 'benches.json');
  assert.equal(BENCH_REGISTRY_VERSION, 1);
  assert.deepEqual(BENCH_REGISTRY_DOCUMENT_FIELDS, ['version', 'revision', 'projects']);
  assert.equal(BENCH_REGISTRY_FILE_MODE, 0o600);
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.posixFileMode, 0o600);
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsPerFileAcl, false);
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsAcl, 'inherited-from-parent-directory');
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsSameUserReadable, true);
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsFsyncDirectory, false);
  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.powerLossDurability, /posix/);
  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.powerLossDurability, /windows/);

  assert.throws(() => createBenchRegistry(), /path is required/);
  assert.throws(() => createBenchRegistry({}), TypeError);
  assert.throws(() => createBenchRegistry({ path: '' }), TypeError);
  assert.throws(() => createBenchRegistry({ path: '   ' }), TypeError);
  assert.throws(() => createBenchRegistry({ path: PATH, fs: {} }), TypeError);
  assert.throws(() => createBenchRegistry({ path: PATH, fs: createFakeFileSystem(), platform: '' }), TypeError);
  assert.throws(() => createBenchRegistry({ path: PATH, fs: createFakeFileSystem(), now: 1 }), TypeError);
  assert.throws(() => createBenchRegistry({ path: PATH, fs: createFakeFileSystem(), tmpIdFactory: 1 }), TypeError);
  assert.throws(() => createBenchRegistry({ path: PATH, fs: createFakeFileSystem(), serialize: 1 }), TypeError);

  const store = makeStore(createFakeFileSystem());
  assert.ok(store instanceof BenchRegistry);
  assert.equal(store.path, PATH, 'path is the exact injected file path');
});

test('bench registry 公共模型守卫：合法文档往返冻结，未知版本/未知字段/运行时字段 fail-closed', () => {
  const bench = makeBench();
  const raw = {
    version: 1,
    revision: 3,
    projects: { [PROJECT_A]: { [bench.benchId]: bench } },
  };
  const parsed = parseBenchRegistryDocument(`${JSON.stringify(raw)}\n`);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.document.version, 1);
  assert.equal(parsed.document.revision, 3);
  assert.equal(Object.isFrozen(parsed.document), true);
  assert.equal(Object.isFrozen(parsed.document.projects[PROJECT_A][bench.benchId]), true);
  assert.equal(Object.isFrozen(parsed.document.projects[PROJECT_A][bench.benchId].bindings[0]), true);
  assert.deepEqual(parsed.document.projects[PROJECT_A][bench.benchId], bench);
  assert.equal(isBenchRegistryDocument(raw), true);

  const validated = validateBenchRegistryDocument(raw);
  assert.equal(validated.ok, true);
  assert.equal(isBenchRegistryDocument({ ...raw, revision: -1 }), false);

  const baseFailures = [
    [null, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'document-not-object'],
    [[], BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'document-not-object'],
    [{ version: 1, revision: 0 }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'missing-field'],
    [{ version: 1, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'missing-field'],
    [{ revision: 0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'missing-field'],
    [{ version: 2, revision: 0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.UNSUPPORTED_VERSION, 'unsupported-version'],
    [{ version: 999, revision: 0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.UNSUPPORTED_VERSION, 'unsupported-version'],
    [{ version: '1', revision: 0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'version-invalid'],
    [{ version: 1.5, revision: 0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'version-invalid'],
    [{ version: 1, revision: -1, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'revision-invalid'],
    [{ version: 1, revision: -0, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'revision-invalid'],
    [{ version: 1, revision: 1.5, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'revision-invalid'],
    [{ version: 1, revision: Number.MAX_SAFE_INTEGER + 1, projects: {} }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'revision-invalid'],
    [{ version: 1, revision: 0, projects: [] }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'projects-invalid'],
    [{ version: 1, revision: 0, projects: {}, extra: true }, BENCH_REGISTRY_ERROR_CODES.UNKNOWN_FIELD, 'unknown-field'],
    [{ version: 1, revision: 0, projects: { '  ': {} } }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'invalid-project-key'],
    [{ version: 1, revision: 0, projects: JSON.parse('{"__proto__":{}}') }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'reserved-key'],
    [{ version: 1, revision: 0, projects: { [PROJECT_A]: [] } }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'project-bucket-invalid'],
    [{ version: 1, revision: 0, projects: { [PROJECT_A]: { notABenchId: bench } } }, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'invalid-bench-key'],
  ];
  for (const [input, code, reason] of baseFailures) {
    const result = validateBenchRegistryDocument(input);
    assertFailure(result, code, reason);
  }

  // 运行时字段（online / COM / 路径 / generation）与派生字段在文档任意层级被拒绝。
  const withRuntime = (field, value, where = 'record') => {
    const copy = structuredClone(raw);
    if (where === 'root') copy[field] = value;
    else if (where === 'record') copy.projects[PROJECT_A][bench.benchId][field] = value;
    else copy.projects[PROJECT_A][bench.benchId].bindings[0][field] = value;
    return copy;
  };
  for (const [field, value, where] of [
    ['online', true, 'record'],
    ['liveState', 'verified-online', 'record'],
    ['comPort', 'COM3', 'binding'],
    ['portPath', '/dev/ttyUSB0', 'binding'],
    ['devicePath', '\\\\?\\usb#vid_303a', 'record'],
    ['path', 'C:\\data\\benches.json', 'binding'],
    ['generation', 7, 'root'],
    ['status', 'online', 'binding'],
    ['reachability', 'online', 'record'],
    ['lastSeenAt', 123, 'record'],
  ]) {
    const result = validateBenchRegistryDocument(withRuntime(field, value, where));
    assertFailure(result, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD, 'runtime-field');
  }
  for (const field of ['ownershipKey', 'equivalenceKeys', 'benchCount', 'channelCards']) {
    const result = validateBenchRegistryDocument(withRuntime(field, 'x', 'record'));
    assertFailure(result, BENCH_REGISTRY_ERROR_CODES.DERIVED_FIELD, 'derived-field');
  }

  // 未知记录/绑定字段仍由 P1 校验器拒绝并保持稳定码。
  const unknownRecord = structuredClone(raw);
  unknownRecord.projects[PROJECT_A][bench.benchId].extra = 1;
  assertFailure(validateBenchRegistryDocument(unknownRecord), BENCH_ERROR_CODES.INVALID_BENCH, 'unknown-bench-field');
  const unknownBinding = structuredClone(raw);
  unknownBinding.projects[PROJECT_A][bench.benchId].bindings[0].extra = 1;
  assertFailure(validateBenchRegistryDocument(unknownBinding), BENCH_ERROR_CODES.INVALID_BINDING, 'unknown-binding-field');
  const secretRecord = structuredClone(raw);
  secretRecord.projects[PROJECT_A][bench.benchId].privateKey = 'redacted-value';
  assertFailure(validateBenchRegistryDocument(secretRecord), BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN);
});

test('bench registry 严格 JSON 解析：重复键（含转义/嵌套）、尾随内容、控制字符与非法字面量全部拒绝', () => {
  const bench = makeBench();
  const valid = JSON.stringify({ version: 1, revision: 0, projects: { [PROJECT_A]: { [bench.benchId]: bench } } });

  const duplicateCases = [
    '{"version":1,"revision":0,"projects":{},"version":1}',
    '{"version":1,"revision":0,"projects":{},"\\u0076ersion":1}',
    `{"version":1,"revision":0,"projects":{"${PROJECT_A}":{"${bench.benchId}":${JSON.stringify(bench)},"${bench.benchId}":${JSON.stringify(bench)}}}}`,
    `{"version":1,"revision":0,"projects":{"${PROJECT_A}":{"${bench.benchId}":{"benchId":"${bench.benchId}","benchId":"${bench.benchId}"}}}}`,
    `{"version":1,"revision":0,"projects":{"${PROJECT_A}":{"${bench.benchId}":{"benchId":"${bench.benchId}","projectKey":"${PROJECT_A}","targetId":"${bench.targetId}","alias":"a","profileRef":"esp32s3","bindings":[{"role":"serial","role":"probe"}],"bindingRevision":0}}}}`,
  ];
  for (const text of duplicateCases) {
    const result = parseBenchRegistryDocument(text);
    assertFailure(result, BENCH_REGISTRY_ERROR_CODES.DUPLICATE_KEY, 'duplicate-key');
    assert.ok(typeof result.details.path === 'string' && result.details.path.length > 0);
  }

  for (const [text, reason] of [
    ['', 'empty-file'],
    ['  \n\t\r ', 'empty-file'],
    ['not json', 'unexpected-token'],
    ['{"version":1,"revision":0,"projects":{},}', 'expected-object-key'],
    ['{"version":1,"revision":0,"projects":{} // comment\n}', 'expected-comma-or-brace'],
    [`${valid} trailing`, 'trailing-content'],
    ['\uFEFF{"version":1,"revision":0,"projects":{}}', 'unexpected-token'],
    ['{"version":1,"revision":0,"projects":{}}', undefined],
  ]) {
    if (reason === undefined) {
      assert.equal(parseBenchRegistryDocument(text).ok, true);
      continue;
    }
    const result = parseBenchRegistryDocument(text);
    const expectedCode = reason === 'empty-file'
      ? BENCH_REGISTRY_ERROR_CODES.DOCUMENT_EMPTY
      : BENCH_REGISTRY_ERROR_CODES.INVALID_JSON;
    assertFailure(result, expectedCode, reason);
  }

  assert.equal(parseBenchRegistryDocument(42).ok, false);
  assert.equal(parseBenchRegistryDocument(undefined).code, BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT);
  assert.equal(parseBenchRegistryDocument('{"version":1,"revision":0,"projects":{},"x":1e400}').code, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON);
  assert.equal(parseBenchRegistryDocument('{"version":1,"revision":0,"projects":{},"x":"a\\q"}').code, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON);
});

test('持久记录离线校验补充：持久记录无 live Host 证据也能校验 schema，live validateBenchRecord 仍默认要求证据', () => {
  const bench = makeBench({ roles: ['serial', 'probe'] });
  const persisted = validatePersistedBenchRecord(bench);
  assert.equal(persisted.ok, true, JSON.stringify(persisted));
  assert.equal(Object.isFrozen(persisted.bench), true);
  assert.deepEqual(persisted.bench, bench);

  const liveWithoutEvidence = validateBenchRecord(bench);
  assertFailure(liveWithoutEvidence, BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'identity-source-not-host-evidence');

  const serialEvidence = createHostEvidence({
    role: 'serial',
    kind: 'usb-serial',
    identitySource: 'usb-descriptor-serial',
    serial: 'ABC123',
  });
  const probeEvidence = createHostEvidence({
    role: 'probe',
    kind: 'usb-mac',
    identitySource: 'usb-mac',
    mac: MAC_A,
  });
  assert.equal(serialEvidence.ok, true);
  assert.equal(probeEvidence.ok, true);
  const liveWithEvidence = validateBenchRecord(bench, [serialEvidence, probeEvidence]);
  assert.equal(liveWithEvidence.ok, true, JSON.stringify(liveWithEvidence));

  const persistedUnknown = validatePersistedBenchRecord({ ...bench, online: true });
  assertFailure(persistedUnknown, BENCH_ERROR_CODES.INVALID_BENCH, 'unknown-bench-field');
  const persistedSecret = validatePersistedBenchRecord({ ...bench, password: 'redacted-value' });
  assertFailure(persistedSecret, BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN, 'secret-field-forbidden');
});

/* ─────────────────────────── 2. 损坏 fail-closed 与初次空状态 ─────────────────────────── */

test('文件缺失是首次空状态且不落盘；空文件/非 JSON/重复键/未知版本/未知字段全部 fail-closed 不覆盖', async () => {
  const missingFs = createFakeFileSystem();
  const missingStore = makeStore(missingFs);
  const initialList = await missingStore.list(PROJECT_A);
  assert.equal(initialList.ok, true);
  assert.equal(initialList.revision, 0);
  assert.deepEqual(initialList.benches, []);
  assert.equal(missingFs.hasFile(PATH), false, 'reading an absent file does not create it');
  assert.equal(missingFs.writes.length, 0);
  assert.equal(missingFs.renames.length, 0);

  const corruptCases = [
    ['', BENCH_REGISTRY_ERROR_CODES.DOCUMENT_EMPTY, 'empty-file'],
    [' \n\t ', BENCH_REGISTRY_ERROR_CODES.DOCUMENT_EMPTY, 'empty-file'],
    ['not-json', BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'unexpected-token'],
    ['{"version":1,"revision":0,"projects":{}', BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'unexpected-end'],
    ['{"version":2,"revision":0,"projects":{}}', BENCH_REGISTRY_ERROR_CODES.UNSUPPORTED_VERSION, 'unsupported-version'],
    ['{"version":"1","revision":0,"projects":{}}', BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'version-invalid'],
    ['{"version":1,"revision":0,"projects":{},"extra":true}', BENCH_REGISTRY_ERROR_CODES.UNKNOWN_FIELD, 'unknown-field'],
    ['{"version":1,"revision":0,"projects":{},"\\u0076ersion":1}', BENCH_REGISTRY_ERROR_CODES.DUPLICATE_KEY, 'duplicate-key'],
    ['{"version":1,"revision":0,"projects":{},"online":true}', BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD, 'runtime-field'],
  ];

  for (const [text, code, reason] of corruptCases) {
    const fs = createFakeFileSystem();
    fs.setFile(PATH, text);
    const store = makeStore(fs);
    assertFailure(await store.list(PROJECT_A), code, reason);
    assertFailure(await store.get(PROJECT_A, makeBench().benchId), code, reason);
    const bench = makeBench();
    assertFailure(await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  }), code, reason);
    assert.equal(fs.readText(PATH), text, 'corrupt document is never auto-repaired or overwritten');
    assert.equal(fs.writes.length, 0);
    assert.equal(fs.renames.length, 0);
    const cold = makeStore(fs);
    assertFailure(await cold.list(PROJECT_A), code, reason);
  }
});

test('存储读错误 fail-closed：非 ENOENT 读取失败不是空状态、不写盘；后续可恢复重读', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = makeBench();
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const before = fs.readText(PATH);
  const writesBefore = fs.writes.length;

  for (const code of ['EACCES', 'EIO', 'EBUSY']) {
    fs.failNext('readFile', { code });
    const failed = await store.list(PROJECT_A);
    assertFailure(failed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'read-failed');
    assert.equal(failed.details.cause, code);
    fs.failNext('readFile', { code });
    assertFailure(
      await store.put({ projectKey: PROJECT_A, bench: makeBench({ mac: MAC_B, serial: 'XYZ789' }), expectedRevision: 0,
    hostEvidence: hostEvidenceFor(makeBench({ mac: MAC_B, serial: 'XYZ789' })),
  }),
      BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE,
      'read-failed',
    );
    assert.equal(fs.readText(PATH), before);
    assert.equal(fs.writes.length, writesBefore);
  }
  const recovered = await store.list(PROJECT_A);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.benches.length, 1);
});

test('持久文档拒绝运行时/派生字段并保持原文件不变（doc/record/binding 三个层级）', async () => {
  const bench = makeBench();
  const base = makeDocument({ [PROJECT_A]: { [bench.benchId]: bench } });
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const seeded = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(seeded.ok, true);
  const persistedText = fs.readText(PATH);

  // 成功写入的持久模型只含封闭字段，重新解析校验通过。
  const parsedDisk = JSON.parse(persistedText);
  assert.deepEqual(Object.keys(parsedDisk).sort(), ['projects', 'revision', 'version']);
  assert.equal(parsedDisk.revision, 1);
  const diskBench = parsedDisk.projects[PROJECT_A][bench.benchId];
  assert.deepEqual(Object.keys(diskBench).sort(), [
    'alias', 'benchId', 'bindingRevision', 'bindings', 'profileRef', 'projectKey', 'targetId',
  ]);
  assert.deepEqual(Object.keys(diskBench.bindings[0]).sort(), ['identitySource', 'role', 'stableDeviceId']);
  assert.equal(parseBenchRegistryDocument(persistedText).ok, true);

  const mutations = [
    ['doc', (doc) => { doc.online = true; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['doc-derived', (doc) => { doc.ownershipKey = 'bench-owner-v1:x'; }, BENCH_REGISTRY_ERROR_CODES.DERIVED_FIELD],
    ['record', (doc) => { doc.projects[PROJECT_A][bench.benchId].online = true; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['record-com', (doc) => { doc.projects[PROJECT_A][bench.benchId].comPort = 'COM3'; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['record-path', (doc) => { doc.projects[PROJECT_A][bench.benchId].path = 'C:\\data'; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['record-generation', (doc) => { doc.projects[PROJECT_A][bench.benchId].generation = 2; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['record-derived', (doc) => { doc.projects[PROJECT_A][bench.benchId].equivalenceKeys = []; }, BENCH_REGISTRY_ERROR_CODES.DERIVED_FIELD],
    ['binding', (doc) => { doc.projects[PROJECT_A][bench.benchId].bindings[0].devicePath = '\\\\?\\usb'; }, BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD],
    ['binding-derived', (doc) => { doc.projects[PROJECT_A][bench.benchId].bindings[0].canonicalKey = 'x'; }, BENCH_REGISTRY_ERROR_CODES.DERIVED_FIELD],
  ];
  for (const [label, mutate, expectedCode] of mutations) {
    const doc = structuredClone(base);
    doc.revision = 1;
    mutate(doc);
    fs.setFile(PATH, JSON.stringify(doc));
    const fresh = makeStore(fs);
    const failure = await fresh.list(PROJECT_A);
    assert.equal(failure.ok, false, label);
    assert.equal(failure.code, expectedCode, `${label}: ${JSON.stringify(failure)}`);
    assert.equal((await fresh.put({ projectKey: PROJECT_A, bench, expectedRevision: 1,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, false, label);
    assert.equal(fs.readText(PATH), JSON.stringify(doc), `${label}: document unchanged`);
  }
});

test('持久 schema 违反：记录错位/派生不匹配/重复 target/重复 stableDeviceId/秘密字段均拒绝加载', () => {
  const benchA = makeBench();
  const benchB = makeBench({ mac: MAC_B, serial: 'XYZ789', alias: 'bench-beta' });

  const rejectDocument = (doc, expectedCode, expectedReason) => {
    const parsed = validateBenchRegistryDocument(doc);
    assertFailure(parsed, expectedCode, expectedReason);
  };

  const keyMismatch = makeDocument({ [PROJECT_A]: { [benchA.benchId]: benchA } });
  keyMismatch.projects[PROJECT_A] = { [benchB.benchId]: benchA };
  rejectDocument(keyMismatch, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'bench-id-mismatch');

  const projectMismatch = makeDocument({ [PROJECT_B]: { [benchA.benchId]: benchA } });
  rejectDocument(projectMismatch, BENCH_REGISTRY_ERROR_CODES.INVALID_SCHEMA, 'project-key-mismatch');

  const aliasOnly = structuredClone(makeDocument({ [PROJECT_A]: { [benchA.benchId]: benchA } }));
  aliasOnly.projects[PROJECT_A][benchA.benchId].alias = 'changed-alias'; // alias 不参与 benchId 派生，仍应通过
  assert.equal(validateBenchRegistryDocument(aliasOnly).ok, true);
  const forgedId = `bench-${'f'.repeat(32)}`;
  const badDerivation = makeDocument({
    [PROJECT_A]: { [forgedId]: { ...benchA, benchId: forgedId } },
  });
  rejectDocument(badDerivation, BENCH_ERROR_CODES.ID_COLLISION);

  // 同项目重复 target（角色集不同导致 benchId 不同）。
  const probeBench = makeBench({ roles: ['serial', 'probe'] });
  assert.notEqual(probeBench.benchId, benchA.benchId);
  const duplicateTarget = makeDocument({
    [PROJECT_A]: { [benchA.benchId]: benchA, [probeBench.benchId]: probeBench },
  });
  rejectDocument(duplicateTarget, BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate-target');

  // 跨项目重复 stableDeviceId（同 serial 绑定）。
  const benchOtherProjectSameSerial = makeBench({ projectKey: PROJECT_B, mac: MAC_B, serial: 'ABC123', alias: 'other' });
  const duplicateStable = makeDocument({
    [PROJECT_A]: { [benchA.benchId]: benchA },
    [PROJECT_B]: { [benchOtherProjectSameSerial.benchId]: benchOtherProjectSameSerial },
  });
  rejectDocument(duplicateStable, BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND, 'device-already-bound');

  const secretDoc = structuredClone(makeDocument({ [PROJECT_A]: { [benchA.benchId]: benchA } }));
  secretDoc.projects[PROJECT_A][benchA.benchId].bindings[0].privateKey = 'redacted';
  rejectDocument(secretDoc, BENCH_ERROR_CODES.SECRET_FIELD_FORBIDDEN);

  // 重复 keys 在 JSON.parse 已被覆盖，必须走严格文本解析。
  const rawDuplicated = `{"version":1,"revision":0,"projects":{"${PROJECT_A}":{"${benchA.benchId}":${JSON.stringify(benchA)},"${benchA.benchId}":${JSON.stringify(benchB)}}}}`;
  assertFailure(parseBenchRegistryDocument(rawDuplicated), BENCH_REGISTRY_ERROR_CODES.DUPLICATE_KEY, 'duplicate-key');
});

/* ─────────────────────────── 3. 事务/CAS/项目隔离 ─────────────────────────── */

test('bench 写事务：create/update/remove 的记录级 CAS 与失败零副作用', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');

  const created = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(created.created, true);
  assert.equal(created.revision, 1);
  assert.equal(created.bench.bindingRevision, 0);
  let disk = JSON.parse(fs.readText(PATH));
  assert.equal(disk.revision, 1);
  assert.deepEqual(disk.projects[PROJECT_A][bench.benchId], bench);

  // 同一 bench 重复 create（expected 0，但记录仍为 rev 0）→ 稳定冲突，不覆盖。
  const duplicateCreate = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assertFailure(duplicateCreate, BENCH_ERROR_CODES.REVISION_CONFLICT, 'binding-revision-mismatch');
  assert.equal(fs.readText(PATH), JSON.stringify(disk, null, 2) + '\n');

  // 缺少 expectedRevision 绝不关闭保护。
  const missingExpected = await store.put({
    projectKey: PROJECT_A,
    bench: withBindingRevision(bench, 1),
    hostEvidence: hostEvidenceFor(withBindingRevision(bench, 1)),
  });
  assertFailure(missingExpected, BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-required');

  // 错误的入参 bindingRevision（既不是当前也不是 next）也拒绝。
  const badNext = await store.put({
    projectKey: PROJECT_A,
    bench: withBindingRevision(bench, 2),
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(withBindingRevision(bench, 2)),
  });
  assertFailure(badNext, BENCH_ERROR_CODES.REVISION_CONFLICT, 'binding-revision-mismatch');

  // 正确的更新：expected 0 → 新记录 bindingRevision 1。
  const updatedBench = { ...withBindingRevision(bench, 1), alias: 'alpha-v2' };
  const updated = await store.put({ projectKey: PROJECT_A, bench: updatedBench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(updatedBench),
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.created, false);
  assert.equal(updated.revision, 2);
  assert.equal(updated.bench.bindingRevision, 1);
  assert.equal(updated.bench.alias, 'alpha-v2');

  // 陈旧 expectedRevision 更新失败且磁盘不变。
  const beforeStale = fs.readText(PATH);
  const staleUpdate = await store.put({
    projectKey: PROJECT_A,
    bench: { ...withBindingRevision(bench, 2), alias: 'stale' },
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor({ ...withBindingRevision(bench, 2), alias: 'stale' }),
  });
  assertFailure(staleUpdate, BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');
  assert.equal(fs.readText(PATH), beforeStale);

  // 删除：陈旧 revision 失败；正确 revision 成功并剪掉空项目桶。
  const staleRemove = await store.removeBench({ projectKey: PROJECT_A, benchId: bench.benchId, expectedRevision: 0 });
  assertFailure(staleRemove, BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');
  assert.equal(fs.readText(PATH), beforeStale);

  const removed = await store.removeBench({ projectKey: PROJECT_A, benchId: bench.benchId, expectedRevision: 1 });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.revision, 3);
  assert.equal(removed.removed.alias, 'alpha-v2');
  disk = JSON.parse(fs.readText(PATH));
  assert.deepEqual(disk.projects, {}, 'removing the last bench prunes the project bucket');
  assert.equal((await store.get(PROJECT_A, bench.benchId)).bench, null);
  assert.equal((await store.list(PROJECT_A)).benches.length, 0);
  assertFailure(
    await store.removeBench({ projectKey: PROJECT_A, benchId: bench.benchId, expectedRevision: 1 }),
    BENCH_REGISTRY_ERROR_CODES.BENCH_NOT_FOUND,
    'bench-not-found',
  );
});

test('读取只返回本项目可见记录；跨项目写入/删除被拒绝且不影响他项目', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const benchA = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const benchB = benchFor(PROJECT_B, MAC_B, 'XYZ789', 'beta');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench: benchA, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchA),
  })).ok, true);
  assert.equal((await store.put({ projectKey: PROJECT_B, bench: benchB, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchB),
  })).ok, true);

  const listA = await store.list(PROJECT_A);
  const listB = await store.list(PROJECT_B);
  assert.equal(listA.ok, true);
  assert.equal(listA.revision, 2);
  assert.deepEqual(listA.benches.map((bench) => bench.benchId), [benchA.benchId]);
  assert.deepEqual(listB.benches.map((bench) => bench.benchId), [benchB.benchId]);

  assert.equal((await store.get(PROJECT_A, benchB.benchId)).bench, null, 'other project bench is invisible');
  assert.equal((await store.get(PROJECT_B, benchA.benchId)).bench, null);
  assert.deepEqual((await store.get(PROJECT_A, benchA.benchId)).bench, benchA);

  // 用 A 的 scope 写/删 B 的记录都不生效。
  const crossWrite = await store.put({ projectKey: PROJECT_A, bench: benchB, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchB),
  });
  assertFailure(crossWrite, BENCH_ERROR_CODES.SCOPE_REQUIRED, 'project-scope-mismatch');
  const crossRemove = await store.removeBench({ projectKey: PROJECT_A, benchId: benchB.benchId, expectedRevision: 0 });
  assertFailure(crossRemove, BENCH_REGISTRY_ERROR_CODES.BENCH_NOT_FOUND, 'bench-not-found');

  const afterA = await store.list(PROJECT_A);
  const afterB = await store.list(PROJECT_B);
  assert.deepEqual(afterA.benches, [benchA]);
  assert.deepEqual(afterB.benches, [benchB]);
  assert.equal(afterA.revision, 2, 'failed cross-project operations do not increment revision');
  assert.equal(afterB.revision, 2);
});

test('读/写参数与可选读 revision 守卫：结构化失败、无副作用', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const created = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(created.ok, true);
  const revision = created.revision;

  assertFailure(await store.put(null), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'invalid-argument');
  assertFailure(await store.put({ projectKey: PROJECT_A }), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'missing-argument');
  assertFailure(await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0, extra: 1,
    hostEvidence: hostEvidenceFor(bench),
  }), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'unknown-argument');
  assertFailure(await store.put({ projectKey: '  ', bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  }), BENCH_ERROR_CODES.SCOPE_REQUIRED);
  assertFailure(await store.put({ projectKey: PROJECT_A, bench: { ...bench, bindingRevision: -0 }, expectedRevision: 0,
    hostEvidence: hostEvidenceFor({ ...bench, bindingRevision: -0 }),
  }), BENCH_ERROR_CODES.INVALID_BENCH);
  assertFailure(await store.get(PROJECT_A, 'not-a-bench-id'), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'invalid-bench-id');
  assertFailure(await store.list('   '), BENCH_ERROR_CODES.SCOPE_REQUIRED);
  assertFailure(await store.updateBench({ projectKey: PROJECT_A, benchId: bench.benchId, expectedRevision: 0 }), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'missing-argument');
  assertFailure(await store.updateBench({ projectKey: PROJECT_A, benchId: bench.benchId, expectedRevision: 0, apply: 1,
    hostEvidence: hostEvidenceFor(bench),
  }), BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'invalid-argument');

  const okRead = await store.list(PROJECT_A, { expectedRevision: revision });
  assert.equal(okRead.ok, true);
  assertFailure(await store.list(PROJECT_A, { expectedRevision: revision + 1 }), BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');
  assertFailure(await store.list(PROJECT_A, { expectedRevision: undefined, extra: true }), BENCH_REGISTRY_ERROR_CODES.INVALID_OPTIONS, 'unknown-option');
  assertFailure(await store.list(PROJECT_A, { expectedRevision: -1 }), BENCH_ERROR_CODES.REVISION_CONFLICT, 'invalid-revision');
  assertFailure(await store.list(PROJECT_A, 'bad'), BENCH_REGISTRY_ERROR_CODES.INVALID_OPTIONS, 'invalid-options');
  assert.equal((await store.get(PROJECT_A, bench.benchId, { expectedRevision: revision })).ok, true);
  assertFailure(await store.get(PROJECT_A, bench.benchId, { expectedRevision: revision + 3 }), BENCH_ERROR_CODES.REVISION_CONFLICT);

  // 可选的 live Host 证据写入路径：证据不匹配时由 P1 live 校验拒绝，不落盘。
  const wrongEvidence = createHostEvidence({
    role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'OTHER-SERIAL',
  });
  const liveFailure = await store.put({
    projectKey: PROJECT_A,
    bench: { ...withBindingRevision(bench, 1), alias: 'live-fail' },
    expectedRevision: 0,
    hostEvidence: [wrongEvidence],
  });
  assert.equal(liveFailure.ok, false);
  assert.equal(liveFailure.code, BENCH_ERROR_CODES.IDENTITY_MISMATCH);
  assert.equal((await store.list(PROJECT_A)).benches[0].alias, 'alpha');
});

test('并发 CAS：同一 bench 两次并发 compare-and-set 恰好一方成功，另一方稳定 bench/revision-conflict', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);

  const hold = fs.holdNext('writeFile', { write: 'full' });
  const first = store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'winner-first' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  await hold.entered;
  const second = store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'winner-second' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  hold.release();
  const results = await Promise.all([first, second]);
  const successes = results.filter((result) => result.ok);
  const conflicts = results.filter((result) => !result.ok);
  assert.equal(successes.length, 1, JSON.stringify(results));
  assert.equal(conflicts.length, 1, JSON.stringify(results));
  assertFailure(conflicts[0], BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');

  const winnerAlias = successes[0].bench.alias;
  const finalList = await store.list(PROJECT_A);
  assert.equal(finalList.ok, true);
  assert.equal(finalList.benches.length, 1);
  assert.equal(finalList.benches[0].alias, winnerAlias);
  assert.equal(finalList.benches[0].bindingRevision, 1);
  assert.equal(finalList.revision, 2, 'only the successful CAS increments document revision');
  const disk = JSON.parse(fs.readText(PATH));
  assert.equal(disk.revision, 2);
  assert.equal(disk.projects[PROJECT_A][bench.benchId].bindingRevision, 1);
});

test('并发 read-modify-write 不丢更新：不同 bench 的排队事务全部生效并递增文档 revision', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const benchA = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const benchB = benchFor(PROJECT_A, MAC_B, 'XYZ789', 'beta');

  // 两笔并发 create：第一笔写盘挂起时第二笔仍在队列里；第二笔必须在第一笔提交后重新读取磁盘。
  const hold = fs.holdNext('writeFile', { write: 'full' });
  const first = store.put({ projectKey: PROJECT_A, bench: benchA, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchA),
  });
  await hold.entered;
  const second = store.put({ projectKey: PROJECT_A, bench: benchB, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchB),
  });
  hold.release();
  const results = await Promise.all([first, second]);
  assert.equal(results[0].ok, true, JSON.stringify(results[0]));
  assert.equal(results[1].ok, true, JSON.stringify(results[1]));
  assert.equal(results[0].revision, 1);
  assert.equal(results[1].revision, 2);

  const listAfterCreate = await store.list(PROJECT_A);
  assert.deepEqual(
    listAfterCreate.benches.map((bench) => bench.benchId).sort(),
    [benchA.benchId, benchB.benchId].sort(),
    'the second queued write did not overwrite the first',
  );
  assert.equal(listAfterCreate.revision, 2);
  const diskAfterCreate = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(diskAfterCreate.projects[PROJECT_A]).sort(), [benchA.benchId, benchB.benchId].sort());

  // 两笔并发 updateBench 改不同记录：都成功，各自 bindingRevision 自增，文档 revision 连续 +2。
  const updateHold = fs.holdNext('writeFile', { write: 'full' });
  const updateA = store.updateBench({
    projectKey: PROJECT_A,
    benchId: benchA.benchId,
    expectedRevision: 0,
    apply: async (current) => ({ ...current, alias: 'alpha-updated' }),
    hostEvidence: hostEvidenceFor(benchA),
  });
  await updateHold.entered;
  const updateB = store.updateBench({
    projectKey: PROJECT_A,
    benchId: benchB.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'beta-updated' }),
    hostEvidence: hostEvidenceFor(benchB),
  });
  updateHold.release();
  const [resultA, resultB] = await Promise.all([updateA, updateB]);
  assert.equal(resultA.ok, true, JSON.stringify(resultA));
  assert.equal(resultB.ok, true, JSON.stringify(resultB));
  assert.equal(resultA.revision, 3);
  assert.equal(resultB.revision, 4);
  const finalList = await store.list(PROJECT_A);
  const byId = new Map(finalList.benches.map((bench) => [bench.benchId, bench]));
  assert.equal(byId.get(benchA.benchId).alias, 'alpha-updated');
  assert.equal(byId.get(benchB.benchId).alias, 'beta-updated');
  assert.equal(byId.get(benchA.benchId).bindingRevision, 1);
  assert.equal(byId.get(benchB.benchId).bindingRevision, 1);
  assert.equal(finalList.revision, 4);
  assert.equal(JSON.parse(fs.readText(PATH)).revision, 4);
});

test('updateBench 回调失败/越权/改 benchId 都返回结构化失败且不写盘', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const before = fs.readText(PATH);

  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: async () => { throw new Error('boom'); },
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.MUTATION_FAILED,
    'mutation-failed',
  );
  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: () => 42,
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.MUTATION_FAILED,
    'mutation-failed',
  );
  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, benchId: `bench-${'a'.repeat(32)}` }),
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT,
    'bench-id-immutable',
  );
  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, projectKey: PROJECT_B }),
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_ERROR_CODES.SCOPE_REQUIRED,
    'project-scope-mismatch',
  );
  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, online: true }),
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_ERROR_CODES.INVALID_BENCH,
    'unknown-bench-field',
  );
  assertFailure(
    await store.updateBench({
      projectKey: PROJECT_A,
      benchId: `bench-${'b'.repeat(32)}`,
      expectedRevision: 0,
      apply: (current) => current,
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.BENCH_NOT_FOUND,
    'bench-not-found',
  );
  assert.equal(fs.readText(PATH), before);
  assert.equal((await store.list(PROJECT_A)).benches[0].bindingRevision, 0);
});

/* ─────────────────────────── 4. 写失败回滚与原子可见 ─────────────────────────── */

test('写失败回滚矩阵：序列化失败不落盘、磁盘/同实例/冷启动都保持旧版', async () => {
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const seedFs = createFakeFileSystem();
  const seedStore = makeStore(seedFs);
  assert.equal((await seedStore.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const persistedText = seedFs.readText(PATH);

  const runUpdate = async (store, fs) => store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'should-not-commit' }),
    hostEvidence: hostEvidenceFor(bench),
  });

  const serializerCases = [
    ['throws', () => { const error = new Error('serialize boom'); error.code = 'ESERIALIZE'; throw error; }],
    ['invalid-json', () => '{"version":1,"revision":0,"projects":'],
    ['empty-string', () => ''],
    ['wrong-document', () => JSON.stringify(makeDocument({}, 1))],
    ['non-string', () => ({ not: 'text' })],
  ];
  for (const [label, serialize] of serializerCases) {
    const fs = createFakeFileSystem({ [PATH]: persistedText });
    const store = makeStore(fs, { serialize });
    const result = await runUpdate(store, fs);
    assertWriteFailure(result, 'serialize', { committed: false, visibility: 'old' }, 'serialize-failed');
    assert.equal(result.reason, 'serialize-failed', label);
    assert.equal(fs.readText(PATH), persistedText, label);
    assert.equal(fs.writes.length, 0, label);
    assert.equal(fs.renames.length, 0, label);
    const same = await store.list(PROJECT_A);
    assert.equal(same.benches[0].alias, 'alpha');
    const cold = await makeStore(fs).list(PROJECT_A);
    assert.equal(cold.benches[0].alias, 'alpha');
    assert.equal(cold.revision, 1);
  }
});

test('写失败回滚矩阵：mkdir/temp/写/权限/文件 fsync/rename/目录 fsync 任一点失败都回滚并清理临时文件', async () => {
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const seedFs = createFakeFileSystem();
  const seedStore = makeStore(seedFs);
  assert.equal((await seedStore.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const oldText = seedFs.readText(PATH);

  const stageCases = [
    ['mkdir', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'mkdir', { code: 'EACCES' }, { committed: false, visibility: 'old' }],
    ['write-temp', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'write-temp', { code: 'ENOSPC' }, { committed: false, visibility: 'old' }],
    ['write-temp-partial', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'write-temp', { code: 'EIO', after: 'partial' }, { committed: false, visibility: 'old' }],
    ['chmod', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'chmod', { code: 'EPERM' }, { committed: false, visibility: 'old' }],
    ['fsync-file', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'fsync-file', { code: 'EIO' }, { committed: false, visibility: 'old' }],
    ['rename', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'rename', { code: 'EXDEV' }, { committed: false, visibility: 'old' }],
    ['fsync-directory', BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'fsync-directory', { code: 'EIO' }, { committed: false, rolledBack: true, visibility: 'old' }],
  ];

  for (const [label, code, stage, fault, extra] of stageCases) {
    const fs = createFakeFileSystem({ [PATH]: oldText });
    const store = makeStore(fs);
    const faultOp = stage === 'write-temp' ? 'writeFile'
      : stage === 'fsync-file' ? 'fsyncFile'
        : stage === 'fsync-directory' ? 'fsyncDirectory'
          : stage;
    fs.failNext(faultOp, fault);
    const result = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: `${label}-should-fail` }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assertFailure(result, code, 'write-failed');
    assert.equal(result.details.stage, stage, `${label}: ${JSON.stringify(result)}`);
    for (const [key, value] of Object.entries(extra)) {
      assert.equal(result.details[key], value, `${label}.${key}: ${JSON.stringify(result)}`);
    }
    assert.equal(fs.readText(PATH), oldText, `${label}: target keeps old bytes`);
    assert.deepEqual(fs.tempFiles(), [], `${label}: temp files cleaned up`);
    const same = await store.list(PROJECT_A);
    assert.equal(same.ok, true, label);
    assert.equal(same.benches[0].alias, 'alpha', `${label}: memory/view matches old disk`);
    assert.equal(same.revision, 1, label);
    const coldList = await makeStore(fs).list(PROJECT_A);
    assert.equal(coldList.benches[0].alias, 'alpha', `${label}: cold start sees old`);
    assert.equal(coldList.revision, 1, label);

    // 故障解除后同一 expectedRevision 重试成功（失败事务未推进任何 revision）。
    fs.clearFaults();
    const retried = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'retried-ok' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assert.equal(retried.ok, true, `${label}: retry ${JSON.stringify(retried)}`);
    assert.equal(retried.bench.bindingRevision, 1);
    assert.equal(retried.revision, 2);
  }
});

test('临时标识失败与首次创建回滚：fsync 目录失败后不存在半文件/幽灵文档', async () => {
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');

  for (const tmpIdFactory of [
    () => { const error = new Error('tmp boom'); error.code = 'EINVAL'; throw error; },
    () => '',
    () => '../escape',
  ]) {
    const fs = createFakeFileSystem();
    const store = makeStore(fs, { tmpIdFactory });
    const result = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
    assertFailure(result, BENCH_REGISTRY_ERROR_CODES.WRITE_FAILED, 'write-failed');
    assert.equal(result.details.stage, 'temp-path');
    assert.equal(fs.hasFile(PATH), false);
    assert.deepEqual(fs.tempFiles(), []);
    const list = await makeStore(fs).list(PROJECT_A);
    assert.equal(list.ok, true);
    assert.deepEqual(list.benches, []);
  }

  // 首次写入时目录 fsync 失败：回滚删除新目标，不留文件。
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  fs.failNext('fsyncDirectory', { code: 'EIO' });
  const firstWrite = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assertWriteFailure(firstWrite, 'fsync-directory', { committed: false, rolledBack: true, visibility: 'old' });
  assert.equal(fs.hasFile(PATH), false, 'rollback removed the newly created target');
  assert.deepEqual(fs.tempFiles(), []);
  const after = await store.list(PROJECT_A);
  assert.equal(after.ok, true);
  assert.equal(after.revision, 0);
  assert.deepEqual(after.benches, []);
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
});

test('目录 fsync 持续失败与双重失败：可见旧版或完整新版二选一，绝不半文件', async () => {
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const seedFs = createFakeFileSystem();
  assert.equal((await makeStore(seedFs).put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const oldText = seedFs.readText(PATH);
  const oldDoc = JSON.parse(oldText);

  // 持续目录 fsync 失败：回滚恢复旧版并返回失败（可见旧版，不谎称持久化成功）。
  {
    const fs = createFakeFileSystem({ [PATH]: oldText });
    const store = makeStore(fs);
    fs.failAlways('fsyncDirectory', { code: 'EIO' });
    const result = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'dir-sync-persistent-fail' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assertWriteFailure(result, 'fsync-directory', { committed: false, rolledBack: true, visibility: 'old' });
    assert.equal(fs.readText(PATH), oldText);
    assert.deepEqual(fs.tempFiles(), []);
    const same = await store.list(PROJECT_A);
    assert.equal(same.benches[0].alias, 'alpha');
    assert.equal(same.revision, oldDoc.revision);
  }

  // 双重失败：目录 fsync 失败且回滚 rename 也失败 → 磁盘是完整新版，后续读取看到完整新版。
  {
    const fs = createFakeFileSystem({ [PATH]: oldText });
    const store = makeStore(fs);
    fs.failAlways('fsyncDirectory', { code: 'EIO' });
    fs.failNext('rename', { code: 'EIO', skipCount: 1 }); // 1st rename commits new; rollback rename fails
    const result = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'double-failure-visible-new' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assertWriteFailure(result, 'fsync-directory', { committed: true, rolledBack: false, visibility: 'new' });
    const diskText = fs.readText(PATH);
    assert.notEqual(diskText, oldText);
    const diskDoc = JSON.parse(diskText);
    assert.equal(diskDoc.revision, oldDoc.revision + 1);
    assert.equal(diskDoc.projects[PROJECT_A][bench.benchId].alias, 'double-failure-visible-new');
    assert.equal(parseBenchRegistryDocument(diskText).ok, true, 'disk holds a complete valid document');
    assert.deepEqual(fs.tempFiles(), [], 'rollback temp cleaned up');
    const same = await store.list(PROJECT_A);
    assert.equal(same.ok, true);
    assert.equal(same.benches[0].alias, 'double-failure-visible-new');
    assert.equal(same.revision, oldDoc.revision + 1);
    const cold = await makeStore(fs).list(PROJECT_A);
    assert.equal(cold.benches[0].alias, 'double-failure-visible-new');
  }
});

test('原子可见：临时文件半写期间目标仍是完整旧版，rename 后是完整新版', async () => {
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const oldText = fs.readText(PATH);
  const coldReader = makeStore(fs);

  const hold = fs.holdNext('writeFile', { write: 'partial' });
  const pending = store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'atomic-new' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  await hold.entered;
  // 临时文件只写了一半，目标还没有被 rename 替换；磁盘仍是完整旧版。同进程另一实例共享
  // 同一路径串行队列，会在提交完成后才读取，因此这里直接检查磁盘字节而不排队读。
  assert.equal(fs.readText(PATH), oldText);
  assert.equal(parseBenchRegistryDocument(oldText).ok, true);
  assert.equal(fs.tempFiles().length, 1, 'only the temp file is in flight');

  hold.release();
  const finished = await pending;
  assert.equal(finished.ok, true, JSON.stringify(finished));
  const newText = fs.readText(PATH);
  assert.notEqual(newText, oldText);
  assert.equal(parseBenchRegistryDocument(newText).ok, true);
  const finalRead = await coldReader.list(PROJECT_A);
  assert.equal(finalRead.benches[0].alias, 'atomic-new');
  assert.equal(finalRead.revision, 2);
  assert.deepEqual(fs.tempFiles(), []);
});

/* ─────────────────────────── 5. 重启/错误注入与大小写 ─────────────────────────── */

test('Host 重启重载：新实例读取已提交 revision/记录；截断/读失败 fail-closed 且无自动修复', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  assert.equal((await store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'before-restart' }),
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  const persistedText = fs.readText(PATH);

  const restarted = makeStore(fs);
  const list = await restarted.list(PROJECT_A);
  assert.equal(list.ok, true);
  assert.equal(list.revision, 2);
  assert.equal(list.benches[0].alias, 'before-restart');
  assert.equal(list.benches[0].bindingRevision, 1);
  const updateAfterRestart = await restarted.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 1,
    apply: (current) => ({ ...current, alias: 'after-restart' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(updateAfterRestart.ok, true, JSON.stringify(updateAfterRestart));
  assert.equal(updateAfterRestart.revision, 3);

  // 崩溃留下残留临时文件不影响读取；目标仍完整。
  fs.setFile(`${PATH}.stale-crash.tmp`, '{"version":1');
  const withStaleTemp = makeStore(fs);
  assert.equal((await withStaleTemp.list(PROJECT_A)).benches[0].alias, 'after-restart');

  // 半文件/截断目标必须 fail-closed，绝不当作空文档或自动修复。
  const truncated = fs.readText(PATH).slice(0, 40);
  fs.setFile(PATH, truncated);
  const brokenStore = makeStore(fs);
  assertFailure(await brokenStore.list(PROJECT_A), BENCH_REGISTRY_ERROR_CODES.INVALID_JSON);
  assertFailure(
    await brokenStore.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.INVALID_JSON,
  );
  assert.equal(fs.readText(PATH), truncated);
  assert.equal(fs.writes.length > 0, true);
  const writesBefore = fs.writes.length;
  const renamesBefore = fs.renames.length;

  // 重启时读错误：不是空状态，且不会被后续写覆盖。
  fs.setFile(PATH, persistedText);
  const errored = makeStore(fs);
  fs.failNext('readFile', { code: 'EIO' });
  assertFailure(await errored.list(PROJECT_A), BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'read-failed');
  fs.failNext('readFile', { code: 'EIO' });
  assertFailure(
    await errored.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  }),
    BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE,
    'read-failed',
  );
  assert.equal(fs.writes.length, writesBefore);
  assert.equal(fs.renames.length, renamesBefore);
  assert.equal(fs.readText(PATH), persistedText);
});

test('文件系统大小写差异：项目键大小写敏感；路径按注入值原样使用，Windows 风格大小写不敏感由文件系统解析', async () => {
  // 项目键逐字/大小写敏感，不折叠。
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const upper = makeBench({ projectKey: 'Project-A', mac: MAC_A, serial: 'ABC123', alias: 'upper' });
  const lower = makeBench({ projectKey: 'project-a', mac: MAC_B, serial: 'XYZ789', alias: 'lower' });
  assert.equal((await store.put({ projectKey: 'Project-A', bench: upper, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(upper),
  })).ok, true);
  assert.equal((await store.put({ projectKey: 'project-a', bench: lower, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(lower),
  })).ok, true);
  const disk = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(disk.projects).sort(), ['Project-A', 'project-a']);
  assert.equal((await store.list('Project-A')).benches[0].alias, 'upper');
  assert.equal((await store.list('project-a')).benches[0].alias, 'lower');
  assert.equal((await store.list('PROJECT-A')).benches.length, 0, 'case variants are distinct projects');

  const removed = await store.removeBench({ projectKey: 'Project-A', benchId: upper.benchId, expectedRevision: 0 });
  assert.equal(removed.ok, true);
  assert.equal((await store.list('project-a')).benches[0].alias, 'lower', 'case variant untouched');

  // 路径大小写：区分大小写的文件系统上，不同拼写是不同文件（模块不规范化路径）。
  {
    const caseFs = createFakeFileSystem();
    const upperPath = 'C:\\Skylight\\BENCHES.JSON';
    const lowerPath = 'c:\\skylight\\benches.json';
    const a = createBenchRegistry({ path: upperPath, fs: caseFs, platform: 'linux', tmpIdFactory: () => 'a' });
    const bench = makeBench({ projectKey: 'Case-Proj', mac: MAC_A, serial: 'ABC123', alias: 'case' });
    assert.equal((await a.put({ projectKey: 'Case-Proj', bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
    const b = createBenchRegistry({ path: lowerPath, fs: caseFs, platform: 'linux', tmpIdFactory: () => 'b' });
    assert.deepEqual((await b.list('Case-Proj')).benches, [], 'module passes path verbatim; no case folding');
    assert.ok(caseFs.hasFile(upperPath));
  }

  // Windows 风格大小写不敏感文件系统：两个拼写落到同一文档，项目键大小写仍原样保留。
  {
    const caseFs = createFakeFileSystem({}, { caseInsensitive: true });
    const upperPath = 'C:\\Skylight\\BENCHES.JSON';
    const lowerPath = 'c:\\skylight\\benches.json';
    const a = createBenchRegistry({ path: upperPath, fs: caseFs, platform: 'win32', tmpIdFactory: () => 'a' });
    const b = createBenchRegistry({ path: lowerPath, fs: caseFs, platform: 'win32', tmpIdFactory: () => 'b' });
    const bench = makeBench({ projectKey: 'Case-Proj', mac: MAC_A, serial: 'ABC123', alias: 'case' });
    assert.equal((await a.put({ projectKey: 'Case-Proj', bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);

    const readOtherSpelling = await b.list('Case-Proj');
    assert.equal(readOtherSpelling.ok, true);
    assert.equal(readOtherSpelling.benches[0].alias, 'case');
    assert.equal(readOtherSpelling.revision, 1);
    const updated = await b.updateBench({
      projectKey: 'Case-Proj',
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'case-updated' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal((await a.list('Case-Proj')).benches[0].alias, 'case-updated');
    const disk = JSON.parse(caseFs.readText(upperPath));
    assert.deepEqual(Object.keys(disk.projects), ['Case-Proj'], 'project key case preserved in JSON');
  }
});

/* ─────────────────────────── 6. 权限：POSIX 0600 与 Windows ACL ─────────────────────────── */

test('POSIX 权限：临时文件 0600 + chmod 先于 fsync/rename，目标最终 0600；默认临时名使用注入时钟', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const result = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(result.ok, true);

  const opOrder = fs.operations
    .filter((entry) => entry.op !== 'readFile')
    .map((entry) => entry.op);
  assert.deepEqual(opOrder, [
    'mkdir', 'writeFile', 'chmod', 'fsyncFile', 'rename',
    'fsyncDirectory', 'fsyncDirectory', 'fsyncDirectory',
  ]);
  assert.equal(fs.writes[0].mode, BENCH_REGISTRY_FILE_MODE);
  assert.equal(fs.chmods.length, 1);
  assert.match(fs.chmods[0].path, /\.tmp-1\.tmp$/u);
  assert.equal(fs.chmods[0].mode, 0o600);
  assert.equal(fs.fsyncFiles[0], fs.chmods[0].path);
  assert.equal(fs.renames[0][0], fs.chmods[0].path);
  assert.equal(fs.renames[0][1], PATH);
  assert.deepEqual(fs.fsyncDirs, [dirname(PATH), '/virtual', '/'], 'recursively created ancestors are fsynced leaf-to-root');
  assert.equal(fs.modeOf(PATH), 0o600);

  // 目标此前若权限更宽，原子替换后仍为 0600。
  const seededText = fs.readText(PATH);
  fs.setFile(PATH, seededText, 0o644);
  const updated = await store.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'mode-check' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(fs.modeOf(PATH), 0o600);

  // 默认 tmpIdFactory 使用注入的假时钟（可替换时钟依赖）。
  const clock = createFakeClock(1_700_000_000_000);
  const clockFs = createFakeFileSystem();
  const clockStore = createBenchRegistry({ path: PATH, fs: clockFs, platform: 'linux', now: clock.now });
  assert.equal((await clockStore.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  assert.match(clockFs.writes[0].path, new RegExp(`-${Math.trunc(1_700_000_000_000).toString(36)}-`, 'u'));
  const firstTempName = clockFs.writes[0].path;
  clock.advance(60_000);
  assert.equal((await clockStore.updateBench({
    projectKey: PROJECT_A,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'clock-2' }),
    hostEvidence: hostEvidenceFor(bench),
  })).ok, true);
  assert.notEqual(clockFs.writes[1].path, firstTempName, 'clock participates in default temp naming');
});

test('Windows 权限口径：不调用 chmod/不设置 per-file ACL，只 fsync 文件；契约明确同用户可读边界', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs, { platform: 'win32' });
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const result = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(fs.chmods, [], 'Windows branch never pretends chmod/mode sets ACL');
  assert.equal(fs.writes[0].mode, undefined, 'no POSIX mode passed on Windows');
  assert.deepEqual(fs.fsyncDirs, [], 'Windows does not attempt directory fsync');
  assert.equal(fs.fsyncFiles.length, 1);
  assert.deepEqual(
    fs.operations.filter((entry) => entry.op !== 'readFile').map((entry) => entry.op),
    ['mkdir', 'writeFile', 'fsyncFile', 'rename'],
  );
  // 文件由同一用户进程可读（持久化实际可用），但这是继承父目录 ACL 的结果，不是 0600 保护。
  const list = await store.list(PROJECT_A);
  assert.equal(list.ok, true);
  assert.equal(list.benches[0].alias, 'alpha');
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsAcl, 'inherited-from-parent-directory');
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsPerFileAcl, false);
  assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsSameUserReadable, true);
  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.powerLossDurability, /windows-file-only/u);
});

test('真实文件系统权限回归（POSIX 0600 / Windows 平台口径）：默认 fs 适配器可写读并保持权限', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bench-registry-fs-'));
  t.after(() => rm(directory, { recursive: true, force: true }).catch(() => {}));
  const documentPath = join(directory, 'benches.json');
  const bench = benchFor(PROJECT_A, MAC_A, 'ABC123', 'real-fs');
  const store = createBenchRegistry({ path: documentPath, platform: process.platform });

  if (process.platform !== 'win32') {
    // 先写一个更宽的权限，确认原子替换后是 0600。
    await realWriteFile(documentPath, `${JSON.stringify(makeDocument(), null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
    await realChmod(documentPath, 0o644);
  }
  const created = await store.put({ projectKey: PROJECT_A, bench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(created.ok, true, JSON.stringify(created));

  if (process.platform !== 'win32') {
    await realChmod(documentPath, 0o644);
    const updated = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'real-fs-updated' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    const fileStat = await stat(documentPath);
    assert.equal(fileStat.mode & 0o777, 0o600, 'POSIX target file is exactly 0600');
  } else {
    const updated = await store.updateBench({
      projectKey: PROJECT_A,
      benchId: bench.benchId,
      expectedRevision: 0,
      apply: (current) => ({ ...current, alias: 'real-fs-updated' }),
    hostEvidence: hostEvidenceFor(bench),
  });
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(BENCH_REGISTRY_SECURITY_CONTRACT.windowsPerFileAcl, false, 'Windows ACL is inherited, not set per file');
  }

  const cold = createBenchRegistry({ path: documentPath, platform: process.platform });
  const list = await cold.list(PROJECT_A);
  assert.equal(list.ok, true);
  assert.equal(list.benches[0].alias, 'real-fs-updated');
  assert.equal(list.revision, 2);
});

/* ─────────────────────────── 7. 项目生命周期 ─────────────────────────── */

test('项目生命周期：删除拒绝非空项目、同事务释放全部绑定、原子恢复旧项目', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const benchA1 = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha-1');
  const benchA2 = benchFor(PROJECT_A, MAC_B, 'XYZ789', 'alpha-2');
  const benchB = benchFor(PROJECT_B, MAC_C, 'SERIAL-C', 'beta');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench: benchA1, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchA1),
  })).ok, true);
  assert.equal((await store.put({ projectKey: PROJECT_A, bench: benchA2, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchA2),
  })).ok, true);
  assert.equal((await store.put({ projectKey: PROJECT_B, bench: benchB, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchB),
  })).ok, true);
  const seededText = fs.readText(PATH);
  const revision = (await store.list(PROJECT_A)).revision;
  assert.equal(revision, 3);

  // 陈旧文档 revision 被拒绝。
  assertFailure(
    await store.deleteProject({ projectKey: PROJECT_A, expectedRevision: revision - 1 }),
    BENCH_ERROR_CODES.REVISION_CONFLICT,
    'revision-mismatch',
  );

  // 默认拒绝删除仍有 bench 的项目，零副作用。
  const refused = await store.deleteProject({ projectKey: PROJECT_A, expectedRevision: revision });
  assertFailure(refused, BENCH_REGISTRY_ERROR_CODES.PROJECT_NOT_EMPTY, 'project-not-empty');
  assert.equal(refused.details.benchCount, 2);
  assert.equal(fs.readText(PATH), seededText);
  assert.equal((await store.list(PROJECT_A)).benches.length, 2);

  // 同一事务释放全部绑定。
  const released = await store.deleteProject({ projectKey: PROJECT_A, expectedRevision: revision, releaseBenches: true });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(released.deleted, true);
  assert.equal(released.revision, revision + 1);
  assert.equal(released.releasedBenches.length, 2);
  assert.deepEqual(
    released.releasedBenches.map((bench) => bench.benchId).sort(),
    [benchA1.benchId, benchA2.benchId].sort(),
  );
  const diskAfterDelete = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(diskAfterDelete.projects), [PROJECT_B], 'project bucket removed; other project intact');
  assert.equal(Object.isFrozen(released.releasedBenches[0]), true);
  assert.deepEqual((await store.list(PROJECT_A)).benches, []);
  assert.equal((await store.list(PROJECT_B)).benches.length, 1);

  // 恢复旧项目：原子恢复刚释放的记录（含 bindingRevision），且可正常参与后续 CAS。
  const restored = await store.restoreProject({
    projectKey: PROJECT_A,
    benches: released.releasedBenches,
    expectedRevision: released.revision,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal(restored.revision, released.revision + 1);
  assert.equal(restored.restored.length, 2);
  const restoredList = await store.list(PROJECT_A);
  assert.deepEqual(restoredList.benches, [benchA1, benchA2].sort((a, b) => (a.benchId < b.benchId ? -1 : a.benchId > b.benchId ? 1 : 0)));
  const updateRestored = await store.updateBench({
    projectKey: PROJECT_A,
    benchId: benchA1.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'restored-updated' }),
    hostEvidence: hostEvidenceFor(benchA1),
  });
  assert.equal(updateRestored.ok, true, JSON.stringify(updateRestored));

  // 恢复进非空项目被拒绝，零副作用。
  const beforeRefuseRestore = fs.readText(PATH);
  assertFailure(
    await store.restoreProject({
      projectKey: PROJECT_A,
      benches: released.releasedBenches,
      expectedRevision: updateRestored.revision,
    }),
    BENCH_REGISTRY_ERROR_CODES.PROJECT_NOT_EMPTY,
    'project-not-empty',
  );
  assert.equal(fs.readText(PATH), beforeRefuseRestore);

  // 旧项目键被占用设备保护：设备已在其它项目重新绑定时，整笔恢复失败且不写盘。
  const releaseAgain = await store.deleteProject({
    projectKey: PROJECT_A,
    expectedRevision: updateRestored.revision,
    releaseBenches: true,
  });
  assert.equal(releaseAgain.ok, true, JSON.stringify(releaseAgain));
  const archived = releaseAgain.releasedBenches;
  const rehomeBench = makeBench({ projectKey: 'project-gamma', mac: MAC_A, serial: 'ABC123', alias: 'rehomed' });
  const rehomed = await store.put({
    projectKey: 'project-gamma',
    bench: rehomeBench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(rehomeBench),
  });
  assert.equal(rehomed.ok, true, JSON.stringify(rehomed));
  const beforeConflictRestore = fs.readText(PATH);
  const conflictRestore = await store.restoreProject({
    projectKey: PROJECT_A,
    benches: archived,
    expectedRevision: rehomed.revision,
  });
  assertFailure(conflictRestore, BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND, 'device-already-bound');
  assert.equal(fs.readText(PATH), beforeConflictRestore, 'restore conflict is atomic');
  assert.deepEqual((await store.list(PROJECT_A)).benches, []);
  assert.equal((await store.list('project-gamma')).benches.length, 1);

  // 释放冲突设备后旧项目可以完整恢复（设备占用不被孤儿记录永久卡死）。
  const releasedGamma = await store.deleteProject({
    projectKey: 'project-gamma',
    expectedRevision: rehomed.revision,
    releaseBenches: true,
  });
  assert.equal(releasedGamma.ok, true);
  const restoreAfterFree = await store.restoreProject({
    projectKey: PROJECT_A,
    benches: archived,
    expectedRevision: releasedGamma.revision,
  });
  assert.equal(restoreAfterFree.ok, true, JSON.stringify(restoreAfterFree));
  assert.equal((await store.list(PROJECT_A)).benches.length, 2);

  // 恢复批次内部冲突（重复 target）被原子拒绝。
  const batchBenchA = makeBench({ projectKey: 'project-batch', mac: MAC_C, serial: 'BATCH-123', alias: 'batch-a' });
  const batchBenchB = makeBench({
    projectKey: 'project-batch', mac: MAC_C, serial: 'BATCH-123', roles: ['serial', 'probe'], alias: 'batch-b',
  });
  const beforeBatchConflict = fs.readText(PATH);
  const batchConflict = await store.restoreProject({
    projectKey: 'project-batch',
    benches: [batchBenchA, batchBenchB],
    expectedRevision: restoreAfterFree.revision,
  });
  assertFailure(batchConflict, BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate-target');
  assert.equal(fs.readText(PATH), beforeBatchConflict);
  assert.deepEqual((await store.list('project-batch')).benches, []);
});

test('项目删除幂等与孤立项目键：空项目桶保留直到显式清理；pruneOrphanProjects 同事务释放全部占用', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const benchA = benchFor(PROJECT_A, MAC_A, 'ABC123', 'alpha');
  const benchB = benchFor(PROJECT_B, MAC_B, 'XYZ789', 'beta');
  assert.equal((await store.put({ projectKey: PROJECT_A, bench: benchA, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchA),
  })).ok, true);
  assert.equal((await store.put({ projectKey: PROJECT_B, bench: benchB, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(benchB),
  })).ok, true);
  let revision = (await store.list(PROJECT_A)).revision;
  assert.equal(revision, 2);

  // 删除不存在项目：幂等成功，不写盘不递增 revision。
  const writesBefore = fs.writes.length;
  const absent = await store.deleteProject({ projectKey: 'project-missing', expectedRevision: revision });
  assert.equal(absent.ok, true);
  assert.equal(absent.deleted, false);
  assert.equal(absent.revision, revision);
  assert.equal(fs.writes.length, writesBefore);

  // 手工编辑产生的空项目桶：可读取、不自动修复、不挡后续写入，并可被显式清理。
  const docWithOrphan = JSON.parse(fs.readText(PATH));
  docWithOrphan.projects['orphan-empty'] = {};
  fs.setFile(PATH, JSON.stringify(docWithOrphan, null, 2) + '\n');
  const orphanStore = makeStore(fs);
  const listOrphan = await orphanStore.list('orphan-empty');
  assert.equal(listOrphan.ok, true);
  assert.deepEqual(listOrphan.benches, []);
  assert.equal(listOrphan.revision, revision);
  const emptyDelete = await orphanStore.deleteProject({ projectKey: 'orphan-empty', expectedRevision: revision });
  assert.equal(emptyDelete.ok, true, JSON.stringify(emptyDelete));
  assert.equal(emptyDelete.deleted, true);
  assert.equal(emptyDelete.revision, revision + 1);
  revision = emptyDelete.revision;
  assert.equal(Object.hasOwn(JSON.parse(fs.readText(PATH)).projects, 'orphan-empty'), false);

  // 孤立项目键清理：只保留已知项目键（逐字大小写敏感），释放其它项目全部 bench。
  const knownStale = await store.pruneOrphanProjects({ knownProjectKeys: [PROJECT_A], expectedRevision: revision - 1 });
  assertFailure(knownStale, BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');

  const invalidKnown = await store.pruneOrphanProjects({ knownProjectKeys: ['  '], expectedRevision: revision });
  assertFailure(invalidKnown, BENCH_REGISTRY_ERROR_CODES.INVALID_ARGUMENT, 'invalid-project-key');

  const pruned = await store.pruneOrphanProjects({ knownProjectKeys: [PROJECT_A], expectedRevision: revision });
  assert.equal(pruned.ok, true, JSON.stringify(pruned));
  assert.equal(pruned.revision, revision + 1);
  assert.deepEqual(pruned.removedProjectKeys, [PROJECT_B]);
  assert.equal(pruned.releasedBenches.length, 1);
  assert.equal(pruned.releasedBenches[0].benchId, benchB.benchId);
  const diskAfterPrune = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(diskAfterPrune.projects), [PROJECT_A]);
  revision = pruned.revision;

  // 无孤立键：无操作、不写盘、revision 不变。
  const writesAfterPrune = fs.writes.length;
  const noop = await store.pruneOrphanProjects({ knownProjectKeys: [PROJECT_A], expectedRevision: revision });
  assert.equal(noop.ok, true);
  assert.deepEqual(noop.removedProjectKeys, []);
  assert.deepEqual(noop.releasedBenches, []);
  assert.equal(noop.revision, revision);
  assert.equal(fs.writes.length, writesAfterPrune);

  // 被清理的孤立键记录可通过 restoreProject 显式恢复（不会被静默吞掉）。
  const restoredB = await store.restoreProject({
    projectKey: PROJECT_B,
    benches: pruned.releasedBenches,
    expectedRevision: revision,
  });
  assert.equal(restoredB.ok, true, JSON.stringify(restoredB));
  assert.equal((await store.list(PROJECT_B)).benches[0].alias, 'beta');
  revision = restoredB.revision;

  // 项目键大小写敏感：已知键的小写变体不会保护大写项目键。
  const caseProjectBench = makeBench({ projectKey: 'Project-Case', mac: MAC_C, serial: 'SERIAL-C', alias: 'case-c' });
  assert.equal((await store.put({ projectKey: 'Project-Case', bench: caseProjectBench, expectedRevision: 0,
    hostEvidence: hostEvidenceFor(caseProjectBench),
  })).ok, true);
  revision += 1;
  const casePruned = await store.pruneOrphanProjects({
    knownProjectKeys: [PROJECT_A, PROJECT_B, 'project-case'],
    expectedRevision: revision,
  });
  assert.equal(casePruned.ok, true);
  assert.deepEqual(casePruned.removedProjectKeys, ['Project-Case']);
  assert.equal((await store.list('Project-Case')).benches.length, 0);
  assert.equal((await store.list(PROJECT_A)).benches.length, 1);
  assert.equal((await store.list(PROJECT_B)).benches.length, 1);
});

/* ─────────────────────────── 8. 首审阻断回归（H1–H5 / M1–M4） ─────────────────────────── */

const withRenameBarrier = (base, waitMs = 25) => {
  let waiting = [];
  return {
    ...base,
    rename(from, to) {
      return new Promise((resolve, reject) => {
        const run = () => base.rename(from, to).then(resolve, reject);
        waiting.push(run);
        if (waiting.length === 2) {
          const batch = waiting;
          waiting = [];
          for (const item of batch) item();
          return;
        }
        setTimeout(() => {
          if (waiting.includes(run)) {
            waiting = waiting.filter((item) => item !== run);
            run();
          }
        }, waitMs);
      });
    },
  };
};

test('H1 写准入：put/updateBench 缺失、undefined、null 或空 hostEvidence 均 fail-closed，离线校验只用于重载与恢复', async () => {
  const bench = makeBench({ roles: ['serial', 'probe'] });
  const evidence = hostEvidenceFor(bench);

  // 伪造/无证据记录 live 校验本身拒绝。
  assertFailure(
    validateBenchRecord(bench),
    BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
    'identity-source-not-host-evidence',
  );

  for (const [label, extra] of [
    ['missing', {}],
    ['undefined', { hostEvidence: undefined }],
    ['null', { hostEvidence: null }],
    ['empty-array', { hostEvidence: [] }],
  ]) {
    const fs = createFakeFileSystem();
    const store = makeStore(fs);
    const result = await store.put({ projectKey: bench.projectKey, bench, expectedRevision: 0, ...extra });
    assertFailure(result, BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID, 'identity-source-not-host-evidence');
    assert.equal(fs.hasFile(PATH), false, `${label}: rejected create writes nothing`);
    assert.equal(fs.writes.length, 0, label);
  }

  // 已有记录：put 更新与 updateBench 省略/undefined/null 证据都拒绝，磁盘与 revision 不变。
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const created = await store.put({ projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: evidence });
  assert.equal(created.ok, true, JSON.stringify(created));
  const before = fs.readText(PATH);
  const nextBench = { ...withBindingRevision(bench, 1), alias: 'should-not-commit' };
  for (const extra of [{}, { hostEvidence: undefined }, { hostEvidence: null }]) {
    assertFailure(
      await store.put({ projectKey: bench.projectKey, bench: nextBench, expectedRevision: 0, ...extra }),
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'identity-source-not-host-evidence',
    );
    assertFailure(
      await store.updateBench({
        projectKey: bench.projectKey,
        benchId: bench.benchId,
        expectedRevision: 0,
        apply: (current) => ({ ...current, alias: 'should-not-commit' }),
        ...extra,
      }),
      BENCH_ERROR_CODES.UNSTABLE_DEVICE_ID,
      'identity-source-not-host-evidence',
    );
  }
  assert.equal(fs.readText(PATH), before);
  assert.equal((await store.get(bench.projectKey, bench.benchId)).bench.alias, bench.alias);

  // 带真实 Host 证据的更新成功；证据不匹配仍被 live 校验拒绝。
  const updated = await store.updateBench({
    projectKey: bench.projectKey,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'live-ok' }),
    hostEvidence: evidence,
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.bench.alias, 'live-ok');

  // 离线重载（新实例读取）与 restoreProject 不需要重新提供已不存在的 Host 证据。
  const cold = makeStore(fs);
  assert.equal((await cold.list(bench.projectKey)).benches[0].alias, 'live-ok');
  const released = await cold.deleteProject({
    projectKey: bench.projectKey,
    expectedRevision: updated.revision,
    releaseBenches: true,
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const restored = await cold.restoreProject({
    projectKey: bench.projectKey,
    benches: released.releasedBenches,
    expectedRevision: released.revision,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal((await cold.list(bench.projectKey)).benches[0].alias, 'live-ok');
});

test('H2 共享串行资源：大小写/相对路径/符号链接别名共享同一条队列，并发 RMW 不丢更新且同记录 CAS 恰好一方成功', async () => {
  const upper = 'C:\\Skylight\\BENCHES.JSON';
  const lower = 'c:\\skylight\\benches.json';

  // 不同记录并发 create（rename barrier 强制双方都先读到旧版）：串行后都保留，文档 revision=2。
  {
    const base = createFakeFileSystem({}, { caseInsensitive: true });
    const fs = withRenameBarrier(base);
    const a = createBenchRegistry({ path: upper, fs, platform: 'win32', tmpIdFactory: () => 'create-a' });
    const b = createBenchRegistry({ path: lower, fs, platform: 'win32', tmpIdFactory: () => 'create-b' });
    const benchA = makeBench({ mac: 'AA:BB:CC:DD:EE:11', serial: 'CREATE-A', alias: 'create-a' });
    const benchB = makeBench({ mac: 'AA:BB:CC:DD:EE:22', serial: 'CREATE-B', alias: 'create-b' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    assert.deepEqual(results.map((result) => result.revision).sort(), [1, 2]);
    const disk = JSON.parse(base.readText(lower));
    assert.equal(disk.revision, 2);
    assert.deepEqual(
      Object.keys(disk.projects[benchA.projectKey] ?? {}).sort(),
      [benchA.benchId, benchB.benchId].sort(),
    );
  }

  // 同记录并发 CAS（大小写别名两实例）：恰好一方成功，另一方 bench/revision-conflict。
  {
    const base = createFakeFileSystem({}, { caseInsensitive: true });
    const seed = createBenchRegistry({ path: upper, fs: base, platform: 'win32', tmpIdFactory: () => 'seed' });
    const bench = makeBench({ mac: 'AA:BB:CC:DD:EE:33', serial: 'CAS-1', alias: 'base' });
    assert.equal(
      (await seed.put({ projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench) })).ok,
      true,
    );
    const fs = withRenameBarrier(base);
    const a = createBenchRegistry({ path: upper, fs, platform: 'win32', tmpIdFactory: () => 'cas-a' });
    const b = createBenchRegistry({ path: lower, fs, platform: 'win32', tmpIdFactory: () => 'cas-b' });
    const evidence = hostEvidenceFor(bench);
    const results = await Promise.all([
      a.updateBench({
        projectKey: bench.projectKey,
        benchId: bench.benchId,
        expectedRevision: 0,
        apply: (current) => ({ ...current, alias: 'cas-a' }),
        hostEvidence: evidence,
      }),
      b.updateBench({
        projectKey: bench.projectKey,
        benchId: bench.benchId,
        expectedRevision: 0,
        apply: (current) => ({ ...current, alias: 'cas-b' }),
        hostEvidence: evidence,
      }),
    ]);
    const successes = results.filter((result) => result.ok);
    const conflicts = results.filter((result) => !result.ok);
    assert.equal(successes.length, 1, JSON.stringify(results));
    assert.equal(conflicts.length, 1, JSON.stringify(results));
    assertFailure(conflicts[0], BENCH_ERROR_CODES.REVISION_CONFLICT, 'revision-mismatch');
    const disk = JSON.parse(base.readText(lower));
    assert.equal(disk.revision, 2);
    assert.equal(disk.projects[bench.projectKey][bench.benchId].alias, successes[0].bench.alias);
    assert.equal(disk.projects[bench.projectKey][bench.benchId].bindingRevision, 1);
  }

  // 符号链接别名：真实路径与符号链接路径共享队列，且 I/O 落到同一目标文件。
  {
    const base = createFakeFileSystem();
    const real = '/virtual/real/benches.json';
    const link = '/virtual/link/benches.json';
    const symlinkMap = new Map([
      [link, real],
      ['/virtual/link', '/virtual/real'],
    ]);
    const fs = {
      ...base,
      async realpath(p) {
        if (symlinkMap.has(p)) return symlinkMap.get(p);
        if (p.startsWith(link + '.')) return `${real}${p.slice(link.length)}`;
        if (base.hasFile(p) || base.hasDirectory(p) || p === '/virtual' || p === '/' || p === '/virtual/real') return p;
        const error = new Error(`ENOENT: ${p}`);
        error.code = 'ENOENT';
        throw error;
      },
    };
    const barrierBase = withRenameBarrier(base);
    const wrapped = {
      ...fs,
      rename: barrierBase.rename,
    };
    const a = createBenchRegistry({ path: real, fs: wrapped, platform: 'linux', tmpIdFactory: () => 'link-a' });
    const b = createBenchRegistry({ path: link, fs: wrapped, platform: 'linux', tmpIdFactory: () => 'link-b' });
    const benchA = makeBench({ mac: 'AA:BB:CC:DD:EE:51', serial: 'ALIAS-A', alias: 'alias-a' });
    const benchB = makeBench({ mac: 'AA:BB:CC:DD:EE:52', serial: 'ALIAS-B', alias: 'alias-b' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    const disk = JSON.parse(base.readText(real));
    assert.equal(disk.revision, 2);
    assert.equal(Object.keys(disk.projects[benchA.projectKey] ?? {}).length, 2);
    assert.equal(base.hasFile(link), false, 'canonical realpath is used for storage I/O');
  }

  // 相对/点段别名：`/virtual/a/../doc/benches.json` 与 `/virtual/doc/./benches.json` 共享队列。
  {
    const fs = withRenameBarrier(createFakeFileSystem());
    const a = createBenchRegistry({ path: '/virtual/a/../doc/benches.json', fs, platform: 'linux', tmpIdFactory: () => 'dot-a' });
    const b = createBenchRegistry({ path: '/virtual/doc/./benches.json', fs, platform: 'linux', tmpIdFactory: () => 'dot-b' });
    const benchA = makeBench({ mac: 'AA:BB:CC:DD:EE:53', serial: 'DOT-A', alias: 'dot-a' });
    const benchB = makeBench({ mac: 'AA:BB:CC:DD:EE:54', serial: 'DOT-B', alias: 'dot-b' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    const disk = JSON.parse(fs.readText('/virtual/doc/benches.json'));
    assert.equal(disk.revision, 2);
    assert.equal(Object.keys(disk.projects[benchA.projectKey] ?? {}).length, 2);
  }

  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.concurrencyScope, /single-process/u);
  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.concurrencyScope, /cross-process-lock-not-provided/u);
});

test('H3 原型继承项目名：toString/valueOf/hasOwnProperty 落盘、重启、删除、恢复与孤儿清理全程一致且不污染内建原型', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const names = ['toString', 'valueOf', 'hasOwnProperty'];
  const benches = new Map();
  let macByte = 0x60;
  for (const projectKey of names) {
    macByte += 1;
    const mac = `AA:BB:CC:DD:EE:${macByte.toString(16).toUpperCase().padStart(2, '0')}`;
    const bench = makeBench({ projectKey, mac, serial: `PROTO-${projectKey}`, alias: `alias-${projectKey}` });
    benches.set(projectKey, bench);
    const result = await store.put({
      projectKey,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assert.equal(result.ok, true, `${projectKey}: ${JSON.stringify(result)}`);
    const listed = await store.list(projectKey);
    assert.equal(listed.ok, true, projectKey);
    assert.equal(listed.benches.length, 1, projectKey);
    assert.equal(listed.benches[0].alias, `alias-${projectKey}`);
    assert.equal((await store.get(projectKey, bench.benchId)).bench.alias, `alias-${projectKey}`);
  }
  const disk = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(disk.projects).sort(), [...names].sort());
  for (const builtin of [Object.prototype.toString, Object.prototype.valueOf, Object.prototype.hasOwnProperty]) {
    assert.equal(
      Object.getOwnPropertyNames(builtin).some((key) => key.startsWith('bench-')),
      false,
      'project records must never be defined on builtin prototype functions',
    );
  }
  const parsed = parseBenchRegistryDocument(fs.readText(PATH));
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(Object.getPrototypeOf(parsed.document.projects), null, 'public projects map is null-prototype');

  // 冷启动（新实例）重载仍可见。
  const restarted = makeStore(fs);
  for (const projectKey of names) {
    const listed = await restarted.list(projectKey);
    assert.equal(listed.ok, true, projectKey);
    assert.equal(listed.benches.length, 1, projectKey);
    assert.equal(listed.benches[0].benchId, benches.get(projectKey).benchId);
  }
  assert.equal((await restarted.list('other-project')).benches.length, 0);

  // 删除（含 releaseBenches）、恢复、孤儿清理都能正常定位项目桶。
  const revisionAfterWrites = (await restarted.list(names[0])).revision;
  const deleted = await restarted.deleteProject({
    projectKey: 'toString',
    expectedRevision: revisionAfterWrites,
    releaseBenches: true,
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  assert.equal(deleted.releasedBenches.length, 1);
  assert.equal(deleted.releasedBenches[0].alias, 'alias-toString');
  assert.deepEqual((await restarted.list('toString')).benches, []);

  const restored = await restarted.restoreProject({
    projectKey: 'toString',
    benches: deleted.releasedBenches,
    expectedRevision: deleted.revision,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
  assert.equal((await restarted.list('toString')).benches.length, 1);

  const pruned = await restarted.pruneOrphanProjects({
    knownProjectKeys: ['toString'],
    expectedRevision: restored.revision,
  });
  assert.equal(pruned.ok, true, JSON.stringify(pruned));
  assert.deepEqual(pruned.removedProjectKeys, ['hasOwnProperty', 'valueOf']);
  assert.equal(pruned.releasedBenches.length, 2);
  assert.deepEqual(Object.keys(JSON.parse(fs.readText(PATH)).projects), ['toString']);
  assert.equal((await restarted.list('toString')).benches.length, 1);
});

test('H4 非法 UTF-8 字节：截断多字节/孤立续字节/超长编码/损坏尾字节都稳定返回 bench-registry/invalid-json', async () => {
  const bench = makeBench({ projectKey: 'project-alpha', mac: 'AA:BB:CC:DD:EE:42', serial: 'UTF8-1', alias: 'café' });
  const text = `${JSON.stringify({
    version: 1,
    revision: 1,
    projects: { [bench.projectKey]: { [bench.benchId]: bench } },
  }, null, 2)}\n`;
  const bytes = Buffer.from(text, 'utf8');
  const needle = Buffer.from('café', 'utf8');
  const at = bytes.indexOf(needle);
  assert.ok(at > 0, 'fixture contains multibyte alias');
  const tail = at + needle.length - 1;

  const badTail = Buffer.from(bytes);
  badTail[tail] = 0xff;
  const cases = [
    ['bad-tail', badTail],
    ['truncated-multibyte', Buffer.from(bytes.subarray(0, tail))],
    ['lone-continuation', Buffer.concat([bytes.subarray(0, at), Buffer.from([0x80]), bytes.subarray(at)])],
    ['overlong-encoding', Buffer.concat([bytes.subarray(0, at), Buffer.from([0xc0, 0xaf]), bytes.subarray(at)])],
  ];
  for (const [label, corrupted] of cases) {
    const base = createFakeFileSystem();
    const fs = { ...base, async readFile() { return Buffer.from(corrupted); } };
    const store = makeStore(fs);
    const listed = await store.list(bench.projectKey);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'invalid-utf8');
    assert.equal(listed.details.cause, 'invalid-utf8', label);
    assert.equal(listed.benches, undefined, label);
    const putFailure = await store.put({
      projectKey: bench.projectKey,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assertFailure(putFailure, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'invalid-utf8');
    assert.equal(base.writes.length, 0, `${label}: corrupt bytes never overwritten`);
  }

  // 合法 UTF-8 字节（含多字节 alias）正常加载；UTF-8 BOM 仍按非法 JSON 拒绝且不被解码器吞掉。
  const validBase = createFakeFileSystem();
  const validFs = { ...validBase, async readFile() { return Buffer.from(bytes); } };
  const validListed = await makeStore(validFs).list(bench.projectKey);
  assert.equal(validListed.ok, true, JSON.stringify(validListed));
  assert.equal(validListed.benches[0].alias, 'café');
  const bomBase = createFakeFileSystem();
  const bomFs = { ...bomBase, async readFile() { return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]); } };
  assertFailure(await makeStore(bomFs).list(bench.projectKey), BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'unexpected-token');
});

test('H5 全局目标占用：跨项目相同 targetId 的角色/probe-serial 组合在装载、put、restore 全部被拒绝且不回显他项目标识', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const mac = 'AA:BB:CC:DD:EE:77';
  const probeBench = makeBench({ projectKey: 'project-alpha', mac, serial: 'CROSS-PROJECT-1', roles: ['probe'], alias: 'same-board-a' });
  const serialBench = makeBench({ projectKey: 'project-beta', mac, serial: 'CROSS-PROJECT-1', roles: ['serial'], alias: 'same-board-b' });
  assert.equal(probeBench.targetId, serialBench.targetId);
  assert.notEqual(probeBench.bindings[0].stableDeviceId, serialBench.bindings[0].stableDeviceId);

  const first = await store.put({
    projectKey: probeBench.projectKey,
    bench: probeBench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(probeBench),
  });
  assert.equal(first.ok, true, JSON.stringify(first));
  const before = fs.readText(PATH);
  const second = await store.put({
    projectKey: serialBench.projectKey,
    bench: serialBench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(serialBench),
  });
  assertFailure(second, BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate-target');
  assert.deepEqual(Object.keys(second.details).sort(), ['benchId', 'projectKey', 'reason', 'targetId']);
  assert.equal(fs.readText(PATH), before);
  assert.deepEqual(Object.keys(JSON.parse(before).projects), ['project-alpha']);

  // 反方向（先 serial 后 probe）同样拒绝。
  const reverseFs = createFakeFileSystem();
  const reverseStore = makeStore(reverseFs);
  assert.equal(
    (await reverseStore.put({
      projectKey: serialBench.projectKey,
      bench: serialBench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(serialBench),
    })).ok,
    true,
  );
  assertFailure(
    await reverseStore.put({
      projectKey: probeBench.projectKey,
      bench: probeBench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(probeBench),
    }),
    BENCH_ERROR_CODES.DUPLICATE_TARGET,
    'duplicate-target',
  );

  // 磁盘装载同样拒绝跨项目同 targetId 的文档。
  const tampered = {
    version: 1,
    revision: 2,
    projects: {
      'project-alpha': { [probeBench.benchId]: probeBench },
      'project-beta': { [serialBench.benchId]: serialBench },
    },
  };
  const loaded = validateBenchRegistryDocument(tampered);
  assertFailure(loaded, BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate-target');
  assert.equal(loaded.details.existingProjectKey, undefined);
  assert.equal(loaded.details.existingBenchId, undefined);

  // restoreProject 也检查全局目标占用：其它项目已占用该 targetId 时整笔拒绝且不写盘。
  const restoreFs = createFakeFileSystem();
  const restoreStore = makeStore(restoreFs);
  const seeded = await restoreStore.put({
    projectKey: serialBench.projectKey,
    bench: serialBench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(serialBench),
  });
  assert.equal(seeded.ok, true, JSON.stringify(seeded));
  const beforeRestore = restoreFs.readText(PATH);
  const restore = await restoreStore.restoreProject({
    projectKey: probeBench.projectKey,
    benches: [probeBench],
    expectedRevision: seeded.revision,
  });
  assertFailure(restore, BENCH_ERROR_CODES.DUPLICATE_TARGET, 'duplicate-target');
  assert.equal(restoreFs.readText(PATH), beforeRestore);
  assert.deepEqual((await restoreStore.list(probeBench.projectKey)).benches, []);
  // 释放后可以恢复（不会被永久占用）。
  const released = await restoreStore.deleteProject({
    projectKey: serialBench.projectKey,
    expectedRevision: seeded.revision,
    releaseBenches: true,
  });
  assert.equal(released.ok, true, JSON.stringify(released));
  const restored = await restoreStore.restoreProject({
    projectKey: probeBench.projectKey,
    benches: [probeBench],
    expectedRevision: released.revision,
  });
  assert.equal(restored.ok, true, JSON.stringify(restored));
});

test('M1 serializer 不能改写 expected 文档：冻结传参、失败不落盘，成功响应与磁盘严格同版', async () => {
  const bench = makeBench({ projectKey: 'project-alpha', mac: 'AA:BB:CC:DD:EE:43', serial: 'SERIALIZER-1', alias: 'requested' });

  // 严格模式下向冻结副本赋值抛错 → 序列化失败，磁盘保持旧版/不存在。
  {
    const fs = createFakeFileSystem();
    const serialize = (document) => {
      document.projects[bench.projectKey][bench.benchId].alias = 'serializer-mutated';
      return `${JSON.stringify(document, null, 2)}\n`;
    };
    const store = makeStore(fs, { serialize });
    const result = await store.put({
      projectKey: bench.projectKey,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assertWriteFailure(result, 'serialize', { committed: false, visibility: 'old' }, 'serialize-failed');
    assert.equal(fs.hasFile(PATH), false);
    assert.equal(fs.writes.length, 0);
  }

  // 捕获写错的 serializer（非严格环境/吞异常）也不能改变磁盘、响应或 expected 回环比较。
  {
    const fs = createFakeFileSystem();
    const serialize = (document) => {
      try {
        document.projects[bench.projectKey][bench.benchId].alias = 'serializer-mutated';
        document.revision = 999;
      } catch {
        // 冻结副本拒绝修改，继续正常序列化。
      }
      return `${JSON.stringify(document, null, 2)}\n`;
    };
    const store = makeStore(fs, { serialize });
    const result = await store.put({
      projectKey: bench.projectKey,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.bench.alias, 'requested');
    assert.equal(result.revision, 1);
    const disk = JSON.parse(fs.readText(PATH));
    assert.equal(disk.projects[bench.projectKey][bench.benchId].alias, 'requested');
    assert.equal(disk.revision, result.revision);
    assert.equal(disk.projects[bench.projectKey][bench.benchId].bindingRevision, result.bench.bindingRevision);
  }
});

test('M2 schema 关键字项目键：path/status 作为项目键合法且可落盘重载，记录字段仍拒绝运行时字段名', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const expectedKeys = ['path', 'status'];
  let macByte = 0x70;
  for (const projectKey of expectedKeys) {
    macByte += 1;
    const mac = `AA:BB:CC:DD:EE:${macByte.toString(16).toUpperCase().padStart(2, '0')}`;
    const bench = makeBench({ projectKey, mac, serial: `SCHEMA-KEY-${projectKey}`, alias: `${projectKey}-project` });
    const result = await store.put({
      projectKey,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assert.equal(result.ok, true, `${projectKey}: ${JSON.stringify(result)}`);
  }
  const disk = JSON.parse(fs.readText(PATH));
  assert.deepEqual(Object.keys(disk.projects).sort(), expectedKeys);
  const restarted = makeStore(fs);
  for (const projectKey of expectedKeys) {
    const listed = await restarted.list(projectKey);
    assert.equal(listed.ok, true, projectKey);
    assert.equal(listed.benches.length, 1, projectKey);
  }
  // 文档装载（parse/validate）同样接受这些项目键。
  assert.equal(parseBenchRegistryDocument(fs.readText(PATH)).ok, true);
  assert.equal(validateBenchRegistryDocument(disk).ok, true);

  // 记录/绑定 schema 字段层的运行时字段仍被拒绝，不因跳过 map key 而放宽。
  const badRecord = structuredClone(disk);
  const firstProject = Object.keys(badRecord.projects).sort()[0];
  const firstBenchId = Object.keys(badRecord.projects[firstProject])[0];
  badRecord.projects[firstProject][firstBenchId].path = 'C:\\data';
  assertFailure(validateBenchRegistryDocument(badRecord), BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD, 'runtime-field');
  const badBinding = structuredClone(disk);
  badBinding.projects[firstProject][firstBenchId].bindings[0].status = 'online';
  assertFailure(validateBenchRegistryDocument(badBinding), BENCH_REGISTRY_ERROR_CODES.RUNTIME_FIELD, 'runtime-field');
});

test('M3 递归新建目录逐级 fsync：按叶到根同步新建目录链及其父目录，既有目录只同步目标目录', async () => {
  const path = '/virtual/new-parent/level-two/benches.json';
  const fs = createFakeFileSystem();
  const store = createBenchRegistry({ path, fs, platform: 'linux', tmpIdFactory: () => 'nested-dir' });
  const bench = makeBench({ projectKey: 'project-alpha', mac: 'AA:BB:CC:DD:EE:47', serial: 'NESTED-1', alias: 'nested' });
  const created = await store.put({
    projectKey: bench.projectKey,
    bench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(fs.mkdirs.length, 1);
  assert.equal(fs.mkdirs[0].path, '/virtual/new-parent/level-two');
  assert.equal(fs.mkdirs[0].options.recursive, true);
  assert.deepEqual(fs.fsyncDirs, ['/virtual/new-parent/level-two', '/virtual/new-parent', '/virtual', '/']);
  assert.equal(fs.hasDirectory('/virtual/new-parent/level-two'), true);

  // 已存在目录树（seeded file 隐含父目录存在）：mkdir 返回 undefined，只 fsync 目标目录。
  const seededFs = createFakeFileSystem({ [path]: fs.readText(path) });
  const seededStore = createBenchRegistry({ path, fs: seededFs, platform: 'linux', tmpIdFactory: () => 'nested-update' });
  const updated = await seededStore.updateBench({
    projectKey: bench.projectKey,
    benchId: bench.benchId,
    expectedRevision: 0,
    apply: (current) => ({ ...current, alias: 'nested-updated' }),
    hostEvidence: hostEvidenceFor(bench),
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.deepEqual(seededFs.fsyncDirs, ['/virtual/new-parent/level-two']);

  // 新建目录链中途 fsync 失败也走回滚，磁盘不留半提交。
  const failFs = createFakeFileSystem();
  const failStore = createBenchRegistry({ path, fs: failFs, platform: 'linux', tmpIdFactory: () => 'nested-fail' });
  failFs.failNext('fsyncDirectory', { code: 'EIO', skipCount: 1 }); // 叶目录成功，父目录失败
  const failed = await failStore.put({
    projectKey: bench.projectKey,
    bench,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(bench),
  });
  assertWriteFailure(failed, 'fsync-directory', { committed: false, rolledBack: true, visibility: 'old' });
  assert.equal(failFs.hasFile(path), false);
  assert.deepEqual(failFs.tempFiles(), []);
});

test('M4 跨项目冲突错误不回显另一项目的 projectKey/benchId，只保留调用方输入与稳定原因', async () => {
  const fs = createFakeFileSystem();
  const store = makeStore(fs);
  const first = makeBench({ projectKey: 'project-alpha', mac: 'AA:BB:CC:DD:EE:45', serial: 'LEAK-1', alias: 'first' });
  const second = makeBench({ projectKey: 'project-gamma', mac: 'AA:BB:CC:DD:EE:46', serial: 'LEAK-1', alias: 'second' });
  assert.equal(
    (await store.put({ projectKey: first.projectKey, bench: first, expectedRevision: 0, hostEvidence: hostEvidenceFor(first) })).ok,
    true,
  );
  const conflict = await store.put({
    projectKey: second.projectKey,
    bench: second,
    expectedRevision: 0,
    hostEvidence: hostEvidenceFor(second),
  });
  assertFailure(conflict, BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND, 'device-already-bound');
  assert.deepEqual(Object.keys(conflict.details).sort(), ['benchId', 'projectKey', 'reason', 'stableDeviceId']);
  assert.equal(conflict.details.projectKey, second.projectKey);
  assert.equal(conflict.details.benchId, second.benchId);
  assert.equal(conflict.details.existingProjectKey, undefined);
  assert.equal(conflict.details.existingBenchId, undefined);
  const serialized = JSON.stringify(conflict);
  assert.equal(serialized.includes(first.projectKey), false, 'error must not enumerate other project key');
  assert.equal(serialized.includes(first.benchId), false, 'error must not enumerate other bench id');

  // 持久文档装载的跨项目 stableDeviceId 冲突同样不带 existing* 字段。
  const tampered = {
    version: 1,
    revision: 1,
    projects: {
      'project-alpha': { [first.benchId]: first },
      'project-gamma': { [second.benchId]: second },
    },
  };
  const loaded = validateBenchRegistryDocument(tampered);
  assertFailure(loaded, BENCH_ERROR_CODES.DEVICE_ALREADY_BOUND, 'device-already-bound');
  assert.equal(loaded.details.existingProjectKey, undefined);
  assert.equal(loaded.details.existingBenchId, undefined);
});

/* ─────────────────────────── 9. 复审 P1 回归（realpath 必需 / 字节读取入口） ─────────────────────────── */

// 模拟"适配器内部知道符号链接映射，但对外只暴露存储方法"的适配器：所有 I/O 都被映射到同一物理文件。
const makeSymlinkAliasAdapter = (base, { link, real, renameDelayMs = 25 }) => {
  const physical = (value) => {
    const text = String(value);
    if (text === link) return real;
    if (text === '/entry') return '/physical';
    if (text.startsWith(`${link}.`)) return `${real}${text.slice(link.length)}`;
    return text;
  };
  const aliasRealpath = async (value) => {
    const text = String(value);
    if (text === link) return real;
    if (text === '/entry') return '/physical';
    if (text.startsWith(`${link}.`)) return `${real}${text.slice(link.length)}`;
    if (text === real || text === '/physical' || text === '/') return text;
    const error = new Error(`ENOENT: ${text}`);
    error.code = 'ENOENT';
    throw error;
  };
  return {
    readFile: (value, ...rest) => base.readFile(physical(value), ...rest),
    writeFile: (value, ...rest) => base.writeFile(physical(value), ...rest),
    async rename(from, to) {
      if (renameDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, renameDelayMs));
      return base.rename(physical(from), physical(to));
    },
    mkdir: (value, ...rest) => base.mkdir(physical(value), ...rest),
    chmod: (value, ...rest) => base.chmod(physical(value), ...rest),
    unlink: (value, ...rest) => base.unlink(physical(value), ...rest),
    fsyncFile: (value, ...rest) => base.fsyncFile(physical(value), ...rest),
    fsyncDirectory: (value, ...rest) => base.fsyncDirectory(physical(value), ...rest),
    aliasRealpath,
  };
};

test('复审 P1(1)：realpath 是必需注入能力；缺失/无效/出错返回稳定存储错误，绝不退回未规范化键双成功', async () => {
  const real = '/physical/benches.json';
  const link = '/entry/benches.json';

  // 构造器拒绝缺 realpath 的适配器（九项必需方法逐一核验）。
  for (const method of ['readFile', 'writeFile', 'rename', 'mkdir', 'chmod', 'unlink', 'realpath', 'fsyncFile', 'fsyncDirectory']) {
    const fs = createFakeFileSystem();
    delete fs[method];
    assert.throws(
      () => createBenchRegistry({ path: real, fs, platform: 'linux' }),
      (error) => error instanceof TypeError && error.message.includes(`must provide ${method}()`),
      `missing ${method} must be rejected at construction`,
    );
  }

  // 专家反例：适配器内部把符号链接映射到同一物理文件，但没有 realpath → 构造拒绝，不可能创建实例。
  {
    const base = createFakeFileSystem();
    const noRealpath = makeSymlinkAliasAdapter(base, { link, real });
    delete noRealpath.aliasRealpath;
    assert.equal('realpath' in noRealpath, false);
    assert.throws(
      () => createBenchRegistry({ path: real, fs: noRealpath, platform: 'linux', tmpIdFactory: () => 'a' }),
      /must provide realpath\(\)/u,
      'adapter that hides symlink mapping without realpath is rejected at construction',
    );
    assert.equal(base.writes.length, 0);
    assert.equal(base.hasFile(real), false);
  }

  // 构造后能力被移除：两个别名实例的事务都返回稳定存储错误，不写盘、不双成功。
  {
    const base = createFakeFileSystem();
    const adapter = makeSymlinkAliasAdapter(base, { link, real });
    adapter.realpath = adapter.aliasRealpath;
    delete adapter.aliasRealpath;
    const a = createBenchRegistry({ path: real, fs: adapter, platform: 'linux', tmpIdFactory: () => 'a' });
    const b = createBenchRegistry({ path: link, fs: adapter, platform: 'linux', tmpIdFactory: () => 'b' });
    delete adapter.realpath;
    const benchA = makeBench({ projectKey: 'project-alias-a', mac: 'AA:BB:CC:DD:EE:F1', serial: 'ALIAS-A' });
    const benchB = makeBench({ projectKey: 'project-alias-b', mac: 'AA:BB:CC:DD:EE:F2', serial: 'ALIAS-B' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    for (const result of results) {
      assertFailure(result, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'canonicalize-failed');
      assert.equal(result.details.cause, 'missing-realpath');
    }
    assert.equal(base.writes.length, 0, 'no uncanonicalized transaction writes');
    assert.equal(base.hasFile(real), false);
  }

  // 适配器内部仍知道符号链接映射，但 realpath 抛非 ENOENT 错误：两个别名绝不双成功、不丢记录。
  {
    const base = createFakeFileSystem();
    const adapter = makeSymlinkAliasAdapter(base, { link, real });
    adapter.realpath = async () => {
      const error = new Error('injected EIO');
      error.code = 'EIO';
      throw error;
    };
    delete adapter.aliasRealpath;
    const a = createBenchRegistry({ path: real, fs: adapter, platform: 'linux', tmpIdFactory: () => 'a' });
    const b = createBenchRegistry({ path: link, fs: adapter, platform: 'linux', tmpIdFactory: () => 'b' });
    const benchA = makeBench({ projectKey: 'project-alias-a', mac: 'AA:BB:CC:DD:EE:F1', serial: 'ALIAS-A' });
    const benchB = makeBench({ projectKey: 'project-alias-b', mac: 'AA:BB:CC:DD:EE:F2', serial: 'ALIAS-B' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    assert.equal(results.some((result) => result.ok), false, 'cannot both (or either) report success');
    for (const result of results) {
      assertFailure(result, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'canonicalize-failed');
      assert.equal(result.details.cause, 'EIO');
    }
    assert.equal(base.writes.length, 0);
    assert.equal(base.hasFile(real), false);
  }

  // 返回值无效（空串/非字符串/相对路径/含 NUL）→ 稳定存储错误，不继续使用未规范化键。
  for (const [label, badValue] of [
    ['empty', ''], ['non-string', 42], ['relative', 'relative/benches.json'], ['nul', '/physical/benches\u0000.json'],
  ]) {
    const base = createFakeFileSystem();
    const fs = { ...base, async realpath() { return badValue; } };
    const store = makeStore(fs);
    const listed = await store.list(PROJECT_A);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'canonicalize-failed');
    assert.equal(listed.details.cause, 'invalid-realpath', label);
    const bench = makeBench();
    const putFailure = await store.put({
      projectKey: PROJECT_A,
      bench,
      expectedRevision: 0,
      hostEvidence: hostEvidenceFor(bench),
    });
    assertFailure(putFailure, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'canonicalize-failed');
    assert.equal(putFailure.details.cause, 'invalid-realpath', label);
    assert.equal(base.writes.length, 0, `${label}: no write with invalid canonical path`);
  }

  // 连根路径都报 ENOENT：无法规范化 → 稳定存储错误，不退回原路径。
  {
    const base = createFakeFileSystem();
    const fs = {
      ...base,
      async realpath(value) {
        const error = new Error(`ENOENT: ${value}`);
        error.code = 'ENOENT';
        throw error;
      },
    };
    const store = makeStore(fs);
    const listed = await store.list(PROJECT_A);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'canonicalize-failed');
    assert.equal(listed.details.cause, 'unresolvable-root');
    assert.equal(base.writes.length, 0);
  }

  // 有效 realpath 适配器行为保持：两个符号链接别名共享队列，两条记录都保留（revision 2）。
  {
    const base = createFakeFileSystem();
    const adapter = makeSymlinkAliasAdapter(base, { link, real });
    adapter.realpath = adapter.aliasRealpath;
    delete adapter.aliasRealpath;
    const a = createBenchRegistry({ path: real, fs: adapter, platform: 'linux', tmpIdFactory: () => 'a' });
    const b = createBenchRegistry({ path: link, fs: adapter, platform: 'linux', tmpIdFactory: () => 'b' });
    const benchA = makeBench({ projectKey: 'project-alias-a', mac: 'AA:BB:CC:DD:EE:F1', serial: 'ALIAS-A' });
    const benchB = makeBench({ projectKey: 'project-alias-b', mac: 'AA:BB:CC:DD:EE:F2', serial: 'ALIAS-B' });
    const results = await Promise.all([
      a.put({ projectKey: benchA.projectKey, bench: benchA, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchA) }),
      b.put({ projectKey: benchB.projectKey, bench: benchB, expectedRevision: 0, hostEvidence: hostEvidenceFor(benchB) }),
    ]);
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[1].ok, true, JSON.stringify(results[1]));
    const disk = JSON.parse(base.readText(real));
    assert.equal(disk.revision, 2);
    assert.deepEqual(Object.keys(disk.projects).sort(), ['project-alias-a', 'project-alias-b']);
  }

  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.pathCanonicalization, /required-realpath/u);
});

test('复审 P1(2)：readFile 只接受 Buffer/Uint8Array，字符串结果返回稳定适配器错误；byte-level 损坏走 fatal 解码', async () => {
  // 测试替身本身返回字节（Buffer），默认路径走 fatal 解码。
  {
    const fs = createFakeFileSystem();
    const store = makeStore(fs);
    const bench = makeBench({ mac: 'AA:BB:CC:DD:EE:43', serial: 'BYTES-1', alias: 'café' });
    assert.equal((await store.put({
      projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench),
    })).ok, true);
    const raw = await fs.readFile(PATH);
    assert.equal(raw instanceof Uint8Array, true, 'fake fs readFile returns bytes');
    assert.equal(Buffer.isBuffer(raw), true);
    assert.equal((await store.list(bench.projectKey)).benches[0].alias, 'café');
  }

  // 专家反例：上游适配器先用默认 UTF-8 解码，0xff 已变成 U+FFFD；字符串结果必须被拒绝。
  {
    const bench = makeBench({ projectKey: 'p', alias: 'café' });
    const payload = JSON.stringify({ version: 1, revision: 1, projects: { p: { [bench.benchId]: bench } } });
    const validBytes = Buffer.from(payload, 'utf8');
    const pos = validBytes.lastIndexOf(0xa9);
    const corrupt = Buffer.from(validBytes);
    corrupt[pos] = 0xff;
    const decoded = corrupt.toString('utf8');
    assert.equal(decoded.includes('\ufffd'), true, 'upstream non-fatal decode produced replacement char');

    const base = createFakeFileSystem();
    const stringFs = { ...base, async readFile() { return decoded; } };
    const store = createBenchRegistry({ path: '/string-adapter/benches.json', fs: stringFs, platform: 'linux' });
    const listed = await store.list('p');
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(listed.details.cause, 'string-read-result');
    assert.equal(listed.benches, undefined, 'corrupted text is never loaded as a record');
    const putFailure = await store.put({
      projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench),
    });
    assertFailure(putFailure, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(putFailure.details.cause, 'string-read-result');
    assert.equal(base.writes.length, 0, 'string adapter never writes');

    // 即使字符串内容是合法 JSON，也不提供隐式可信文本入口。
    const validStringFs = { ...base, async readFile() { return payload; } };
    const validListed = await createBenchRegistry({
      path: '/string-adapter/benches.json', fs: validStringFs, platform: 'linux',
    }).list('p');
    assertFailure(validListed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(validListed.details.cause, 'string-read-result');
  }

  // 其它非字节类型同样拒绝（不把 ArrayBuffer/DataView/普通对象当文本）。
  for (const [label, value] of [
    ['array-buffer', new ArrayBuffer(4)],
    ['uint16', new Uint16Array(2)],
    ['plain-object', {}],
    ['null', null],
    ['undefined', undefined],
  ]) {
    const base = createFakeFileSystem();
    const fs = { ...base, async readFile() { return value; } };
    const listed = await makeStore(fs).list(PROJECT_A);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(listed.details.cause, 'unsupported-read-result', label);
    assert.equal(base.writes.length, 0, label);
  }

  // byte-level 损坏（通过测试替身的原始字节存储）：fatal 解码拒绝且不覆盖原字节。
  {
    const bench = makeBench({ projectKey: 'project-alpha', mac: 'AA:BB:CC:DD:EE:44', serial: 'BYTES-2', alias: 'café' });
    const text = `${JSON.stringify({
      version: 1,
      revision: 1,
      projects: { [bench.projectKey]: { [bench.benchId]: bench } },
    }, null, 2)}\n`;
    const bytes = Buffer.from(text, 'utf8');
    const needle = Buffer.from('café', 'utf8');
    const at = bytes.indexOf(needle);
    assert.ok(at > 0, 'fixture contains multibyte alias');
    const corrupt = Buffer.from(bytes);
    corrupt[at + needle.length - 1] = 0xff;

    const fs = createFakeFileSystem();
    fs.setFileBytes(PATH, corrupt);
    const store = makeStore(fs);
    const listed = await store.list(bench.projectKey);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'invalid-utf8');
    assert.equal(listed.details.cause, 'invalid-utf8');
    assert.equal(listed.benches, undefined);
    const putFailure = await store.put({
      projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench),
    });
    assertFailure(putFailure, BENCH_REGISTRY_ERROR_CODES.INVALID_JSON, 'invalid-utf8');
    assert.deepEqual(fs.readBytes(PATH), corrupt, 'corrupt bytes are preserved, never rewritten');
    assert.equal(fs.writes.length, 0);

    // 对照：同一份合法字节经测试替身的 byte readFile 正常加载（含多字节 alias）。
    const goodFs = createFakeFileSystem();
    goodFs.setFileBytes(PATH, bytes);
    const good = await makeStore(goodFs).list(bench.projectKey);
    assert.equal(good.ok, true, JSON.stringify(good));
    assert.equal(good.benches[0].alias, 'café');
  }

  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.readFileResult, /buffer-or-uint8array-only/u);
});

/* ─────────────────────────── 10. 复审增量 P1/P2 回归（realpath 规范化 / 畸形字节结果） ─────────────────────────── */

// 适配器内部把多种拼写映射到同一物理文件；rawPaths 记录注册表实际传入 I/O 的路径。
const makeMappedAliasFs = (base, { mapPath, realpathFor, rawPaths, renameDelayMs = 25 }) => {
  const record = (value) => {
    if (rawPaths !== undefined) rawPaths.push(value);
    return value;
  };
  return {
    readFile: (value, ...rest) => base.readFile(mapPath(record(value)), ...rest),
    writeFile: (value, data, ...rest) => base.writeFile(mapPath(record(value)), data, ...rest),
    async rename(from, to) {
      record(from);
      record(to);
      if (renameDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, renameDelayMs));
      return base.rename(mapPath(from), mapPath(to));
    },
    mkdir: (value, ...rest) => base.mkdir(mapPath(record(value)), ...rest),
    chmod: (value, ...rest) => base.chmod(mapPath(record(value)), ...rest),
    unlink: (value, ...rest) => base.unlink(mapPath(record(value)), ...rest),
    fsyncFile: (value, ...rest) => base.fsyncFile(mapPath(record(value)), ...rest),
    fsyncDirectory: (value, ...rest) => base.fsyncDirectory(mapPath(record(value)), ...rest),
    realpath: async (value) => realpathFor(String(value)),
  };
};

const posixMapToPhysical = (value) => {
  const text = pathPosix.normalize(String(value)).replace(/(.)\/+$/u, '$1');
  if (text === '/entry/benches.json') return '/physical/benches.json';
  if (text === '/entry') return '/physical';
  return text;
};

const putBench = (registry, bench) => registry.put({
  projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench),
});

const assertConcurrentPutsPreserveBoth = async (results, base, physicalPath, projects) => {
  assert.equal(results[0].ok, true, JSON.stringify(results[0]));
  assert.equal(results[1].ok, true, JSON.stringify(results[1]));
  assert.deepEqual(results.map((result) => result.revision).sort(), [1, 2]);
  const disk = JSON.parse(base.readText(physicalPath));
  assert.equal(disk.revision, 2, 'both records retained in one shared queue');
  assert.deepEqual(Object.keys(disk.projects).sort(), [...projects].sort());
};

const assertPosixIoPathsNormalized = (rawPaths) => {
  assert.ok(rawPaths.length > 0, 'adapter must see the registry I/O');
  for (const raw of rawPaths) {
    assert.equal(typeof raw, 'string');
    assert.equal(raw, pathPosix.normalize(raw), `I/O must use the normalized realpath: ${raw}`);
    if (raw.length > 1) {
      assert.equal(raw.endsWith('/'), false, `I/O must not use a trailing separator: ${raw}`);
    }
  }
};

test('复审 P1(3)：realpath 返回值按平台规范化后同时用于 I/O 与共享队列键，绝不双成功丢记录', async () => {
  // 专家反例原文：一个适配器对两个别名分别返回 /physical/./benches.json 与 /physical//benches.json。
  {
    const base = createFakeFileSystem();
    const rawPaths = [];
    const fs = makeMappedAliasFs(base, {
      mapPath: posixMapToPhysical,
      rawPaths,
      realpathFor: async (value) => {
        if (value === '/physical/benches.json') return '/physical/./benches.json';
        if (value === '/entry/benches.json') return '/physical//benches.json';
        if (value === '/physical' || value === '/entry' || value === '/') return value;
        const error = new Error(`ENOENT: ${value}`);
        error.code = 'ENOENT';
        throw error;
      },
    });
    const [benchA, benchB] = [
      makeBench({ projectKey: 'project-a-mixed', mac: 'AA:BB:CC:DD:EE:81', serial: 'MIXED-A' }),
      makeBench({ projectKey: 'project-b-mixed', mac: 'AA:BB:CC:DD:EE:82', serial: 'MIXED-B' }),
    ];
    const results = await Promise.all([
      putBench(createBenchRegistry({ path: '/physical/benches.json', fs, platform: 'linux', tmpIdFactory: () => 'mixed-a' }), benchA),
      putBench(createBenchRegistry({ path: '/entry/benches.json', fs, platform: 'linux', tmpIdFactory: () => 'mixed-b' }), benchB),
    ]);
    await assertConcurrentPutsPreserveBoth(results, base, '/physical/benches.json', [benchA.projectKey, benchB.projectKey]);
    assertPosixIoPathsNormalized(rawPaths);
  }

  // 点段、重复分隔符、尾部分隔符、.. 段别名：同一物理文件必须共享队列。
  for (const [label, leftReal, rightReal] of [
    ['dot', '/physical/./benches.json', '/physical/benches.json'],
    ['double-slash', '/physical//benches.json', '/physical/benches.json'],
    ['trailing-slash', '/physical/benches.json/', '/physical/benches.json'],
    ['dotdot', '/physical/../physical/benches.json', '/physical/benches.json'],
  ]) {
    const base = createFakeFileSystem();
    const rawPaths = [];
    const returns = new Map([
      ['/physical/benches.json', leftReal],
      ['/entry/benches.json', rightReal],
    ]);
    const fs = makeMappedAliasFs(base, {
      mapPath: posixMapToPhysical,
      rawPaths,
      realpathFor: async (value) => {
        if (returns.has(value)) return returns.get(value);
        const normalized = pathPosix.normalize(value).replace(/(.)\/+$/u, '$1');
        if (normalized === '/physical' || normalized === '/entry' || normalized === '/') return normalized;
        const error = new Error(`ENOENT: ${value}`);
        error.code = 'ENOENT';
        throw error;
      },
    });
    const benchA = makeBench({ projectKey: `project-a-${label}`, mac: 'AA:BB:CC:DD:EE:83', serial: `ALIAS-A-${label}` });
    const benchB = makeBench({ projectKey: `project-b-${label}`, mac: 'AA:BB:CC:DD:EE:84', serial: `ALIAS-B-${label}` });
    const results = await Promise.all([
      putBench(createBenchRegistry({ path: '/physical/benches.json', fs, platform: 'linux', tmpIdFactory: () => `${label}-a` }), benchA),
      putBench(createBenchRegistry({ path: '/entry/benches.json', fs, platform: 'linux', tmpIdFactory: () => `${label}-b` }), benchB),
    ]);
    await assertConcurrentPutsPreserveBoth(results, base, '/physical/benches.json', [benchA.projectKey, benchB.projectKey]);
    assertPosixIoPathsNormalized(rawPaths);
  }

  // Windows 混合分隔符 + 大小写 + 点段 + 尾斜杠别名：规范化后 I/O 与队列键一致。
  {
    const base = createFakeFileSystem({}, { caseInsensitive: true });
    const rawPaths = [];
    const upper = 'C:\\Probe\\Benches.JSON';
    const lower = 'c:/probe/./benches.json';
    const norm = (value) => pathWin32.normalize(String(value)).toLowerCase();
    const physicalWin = (value) => {
      const normalized = pathWin32.normalize(String(value));
      const root = pathWin32.parse(normalized).root;
      return normalized === root ? normalized : normalized.replace(/[\\/]+$/u, '');
    };
    const fs = makeMappedAliasFs(base, {
      mapPath: physicalWin,
      rawPaths,
      realpathFor: async (value) => {
        if (norm(value) === norm(upper)) return 'C:/Probe//./Benches.JSON';
        if (norm(value) === norm(lower)) return 'c:\\PROBE\\benches.json\\';
        if (norm(value) === norm('C:\\Probe') || norm(value) === norm('C:\\')) return value;
        const error = new Error(`ENOENT: ${value}`);
        error.code = 'ENOENT';
        throw error;
      },
    });
    const benchA = makeBench({ projectKey: 'project-a-winmix', mac: 'AA:BB:CC:DD:EE:85', serial: 'WIN-A' });
    const benchB = makeBench({ projectKey: 'project-b-winmix', mac: 'AA:BB:CC:DD:EE:86', serial: 'WIN-B' });
    const results = await Promise.all([
      putBench(createBenchRegistry({ path: upper, fs, platform: 'win32', tmpIdFactory: () => 'win-a' }), benchA),
      putBench(createBenchRegistry({ path: lower, fs, platform: 'win32', tmpIdFactory: () => 'win-b' }), benchB),
    ]);
    await assertConcurrentPutsPreserveBoth(results, base, upper, [benchA.projectKey, benchB.projectKey]);
    assert.ok(rawPaths.length > 0);
    for (const raw of rawPaths) {
      assert.equal(raw, pathWin32.normalize(raw), `Windows I/O must use the normalized realpath: ${raw}`);
      assert.equal(raw.includes('/'), false, `Windows I/O must not keep mixed '/' separators: ${raw}`);
      const root = pathWin32.parse(raw).root;
      if (raw !== root) {
        assert.equal(/[\\/]$/u.test(raw), false, `Windows I/O must not keep a trailing separator: ${raw}`);
      }
    }
  }

  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.pathCanonicalization, /required-realpath/u);
  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.pathCanonicalization, /platform-normalized/u);
});

test('复审 P2(3)：伪原型/Proxy/抛错 Proxy/detached view 统一返回适配器错误；真实 Buffer/offset view/子类继续通过', async () => {
  const bench = makeBench({ projectKey: PROJECT_A, mac: 'AA:BB:CC:DD:EE:87', serial: 'MALFORMED-1', alias: 'café' });
  const payload = Buffer.from(`${JSON.stringify({
    version: 1,
    revision: 1,
    projects: { [bench.projectKey]: { [bench.benchId]: bench } },
  }, null, 2)}\n`, 'utf8');
  const emptyJson = new Uint8Array([0x7b, 0x7d]);
  const spoofPrototype = Object.setPrototypeOf({}, Uint8Array.prototype);
  const spoofCreate = Object.create(Uint8Array.prototype);
  const proxy = new Proxy(new Uint8Array(payload), {});
  const proxyThrows = new Proxy(new Uint8Array(payload), {
    getPrototypeOf() { throw new TypeError('proxy getPrototypeOf'); },
  });
  const detached = new Uint8Array(emptyJson);
  structuredClone(detached, { transfer: [detached.buffer] });
  assert.equal(detached.byteLength, 0, 'fixture view is really detached');

  const malformed = [
    ['spoof-prototype', spoofPrototype],
    ['spoof-prototype-create', spoofCreate],
    ['proxy-empty-handler', proxy],
    ['proxy-getPrototypeOf-throws', proxyThrows],
    ['detached-view', detached],
  ];
  for (const [label, value] of malformed) {
    const base = createFakeFileSystem();
    base.setFileBytes(PATH, payload); // 磁盘上是合法文档，畸形读取结果不能退化成空文件或正常加载
    const fs = { ...base, async readFile() { return value; } };
    const listed = await makeStore(fs).list(bench.projectKey);
    assertFailure(listed, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(listed.details.cause, 'unsupported-read-result', label);
    assert.equal(listed.benches, undefined, label);
    assert.equal(base.writes.length, 0, label);
    const putFailure = await makeStore(fs).put({
      projectKey: bench.projectKey, bench, expectedRevision: 0, hostEvidence: hostEvidenceFor(bench),
    });
    assertFailure(putFailure, BENCH_REGISTRY_ERROR_CODES.STORAGE_UNAVAILABLE, 'invalid-read-result');
    assert.equal(putFailure.details.cause, 'unsupported-read-result', label);
    assert.equal(base.writes.length, 0, label);
  }

  // 正控：真实 Buffer、带 byteOffset 的 Uint8Array view、Uint8Array 子类继续通过。
  class BytesSubclass extends Uint8Array {}
  const padded = Buffer.concat([Buffer.from([0x00, 0x01]), payload, Buffer.from([0x02])]);
  const positives = [
    ['buffer', Buffer.from(payload)],
    ['uint8-offset-view', new Uint8Array(padded.buffer, padded.byteOffset + 2, payload.length)],
    ['uint8-subclass', new BytesSubclass(payload)],
  ];
  for (const [label, value] of positives) {
    const base = createFakeFileSystem();
    const fs = { ...base, async readFile() { return value; } };
    const listed = await makeStore(fs).list(bench.projectKey);
    assert.equal(listed.ok, true, `${label}: ${JSON.stringify(listed)}`);
    assert.equal(listed.benches[0].alias, 'café', label);
  }

  assert.match(BENCH_REGISTRY_SECURITY_CONTRACT.readFileResult, /verified-bytes-copied-before-fatal-decode/u);
});
