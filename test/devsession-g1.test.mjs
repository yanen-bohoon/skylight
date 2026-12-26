import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNEL_FIELDS,
  CHANNEL_REACHABILITY,
  CHANNEL_ROLE,
  CHANNEL_ROLES,
  CHANNEL_STATES,
  DEV_SESSION_FIELDS,
  DEV_SESSION_MODEL_VERSION,
  DEV_SESSION_STATES,
  ENDPOINT_BINDING,
  ENDPOINT_FIELDS,
  ENDPOINT_KINDS,
  EVENT_FIELDS,
  EVENT_KINDS,
  EVENT_SOURCES,
  EVENT_VALIDITY,
  EVIDENCE_REF_KINDS,
  EXECUTION_HOST_FIELDS,
  IMPACT_KINDS,
  OPERATION_FIELDS,
  OPERATION_PHASES,
  PROJECT_FIELDS,
  TARGET_DEVICE_FIELDS,
  TARGET_IDENTITY_EVIDENCE,
  DevSessionIndex,
  bindingAllowsControl,
  channelShapeProblem,
  devSessionIdProblem,
  devSessionProjectKeyProblem,
  devSessionShapeProblem,
  endpointShapeProblem,
  eventShapeProblem,
  evidenceRefProblem,
  executionHostShapeProblem,
  generationVerdict,
  identitySeparationProblem,
  operationShapeProblem,
  projectShapeProblem,
  targetDeviceIdProblem,
  targetDeviceShapeProblem,
} from '../host/devsession-contract.js';
import { SessionRegistry } from '../host/session-registry.js';
import { DEV_SESSION_MODEL_VERSION as PROTOCOL_MODEL_VERSION, PROTOCOL_VERSION } from '../host/protocol.js';
import { GLOBAL_SCOPE } from '../host/project-scope.js';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForHost } from '../app/launch.mjs';

const T0 = 1_700_000_000_000;

test('G1 contract: seven frozen field sets match RFC §2.1 exactly', () => {
  assert.deepEqual(PROJECT_FIELDS, ['projectKey', 'sourceFolder', 'createdAt']);
  assert.deepEqual(TARGET_DEVICE_FIELDS, ['targetDeviceId', 'projectKey', 'identityEvidence', 'binding']);
  assert.deepEqual(EXECUTION_HOST_FIELDS, ['executionHostId', 'projectKey', 'endpoints']);
  assert.deepEqual(DEV_SESSION_FIELDS, [
    'devSessionId', 'projectKey', 'targetDeviceId', 'executionHostIds', 'goal', 'owner',
    'state', 'createdAt', 'updatedAt', 'closedAt', 'runIds', 'generation',
  ]);
  assert.deepEqual(ENDPOINT_FIELDS, [
    'endpointId', 'kind', 'locator', 'generation', 'binding', 'executionHostId', 'targetDeviceId',
  ]);
  assert.deepEqual(CHANNEL_FIELDS, [
    'channelId', 'devSessionId', 'role', 'endpoint', 'generation', 'state', 'reachability',
    'capabilities', 'lease',
  ]);
  assert.deepEqual(OPERATION_FIELDS, [
    'operationId', 'requestId', 'projectKey', 'devSessionId', 'channelId', 'runId', 'generation',
    'actor', 'authorization', 'impact', 'resources', 'timeoutMs', 'deadlineAt', 'startedAt',
    'finishedAt', 'cancelPolicy', 'phase', 'progress', 'waitingReason', 'result',
  ]);
  assert.deepEqual(EVENT_FIELDS, [
    'seq', 'at', 'clock', 'source', 'projectKey', 'devSessionId', 'targetDeviceId',
    'executionHostId', 'channelId', 'endpointId', 'operationId', 'runId', 'generation',
    'kind', 'validity', 'evidenceRefs',
  ]);
});

test('G1 contract: role/state/event vocabularies are frozen', () => {
  assert.deepEqual(CHANNEL_ROLES, ['serial', 'ssh', 'debug', 'flash', 'observe']);
  assert.deepEqual(DEV_SESSION_STATES, ['opening', 'active', 'closing', 'closed']);
  assert.deepEqual(ENDPOINT_KINDS, ['serial', 'ssh', 'probe', 'flash']);
  assert.deepEqual(CHANNEL_STATES, ['opening', 'open', 'suspended', 'isolated', 'closing', 'closed', 'error']);
  assert.deepEqual(CHANNEL_REACHABILITY, ['online', 'offline', 'ambiguous', 'unknown']);
  assert.deepEqual(ENDPOINT_BINDING, ['confirmed', 'candidate', 'ambiguous', 'offline']);
  assert.deepEqual(OPERATION_PHASES, [
    'planned', 'preflight', 'acquiring', 'executing', 'observing', 'releasing',
    'succeeded', 'failed', 'unknown', 'cancelled',
  ]);
  assert.deepEqual(EVENT_SOURCES, ['devsession', 'channel', 'operation', 'device', 'evidence']);
  assert.deepEqual(EVENT_VALIDITY, ['observed', 'unverified', 'ambiguous', 'expired']);
  assert.deepEqual(EVIDENCE_REF_KINDS, ['log', 'raw']);
  assert.deepEqual(TARGET_IDENTITY_EVIDENCE, ['device-identity', 'board-id', 'probe-serial', 'user-binding']);
  assert.deepEqual(IMPACT_KINDS, ['read', 'write', 'control', 'pause', 'reset', 'power']);
  assert.deepEqual(EVENT_KINDS, [
    'online', 'offline', 'migrated', 'boot', 'sleep-enter', 'wake-boot',
    'flash', 'reset', 'ambiguous', 'gap', 'session-closed',
  ]);
  assert.equal(EVENT_KINDS.includes('boot-cycle'), false, '派生 boot-cycle 不进入事实事件白名单');
  assert.equal(EVENT_KINDS.includes('deep-sleep'), false, '派生 deep-sleep 不进入事实事件白名单');
});

test('G1 identity: explicit projectKey required; uncategorized is only a migration source', () => {
  assert.equal(devSessionProjectKeyProblem('project-a'), null);
  assert.notEqual(devSessionProjectKeyProblem(undefined), null);
  assert.notEqual(devSessionProjectKeyProblem(''), null);
  assert.notEqual(devSessionProjectKeyProblem('uncategorized'), null);
  assert.notEqual(devSessionProjectKeyProblem('__proto__'), null);
  assert.equal(projectShapeProblem({ projectKey: 'project-a', sourceFolder: null, createdAt: T0 }), null);
  assert.match(projectShapeProblem({ projectKey: 'uncategorized', sourceFolder: null, createdAt: T0 }), /uncategorized/);
});

test('G1 identity: targetDeviceId is logical identity, never a transport locator', () => {
  assert.equal(targetDeviceIdProblem('board-esp32s3-a'), null);
  assert.equal(targetDeviceIdProblem(null), null);
  for (const locator of ['COM7', 'com3', '/dev/ttyUSB0', '\\\\?\\USB#VID_303A', 'user@host:22', 'host:2222', 'profile:default', 'stableId:abc', 'serial-log-1', 'ssh-2']) {
    assert.notEqual(targetDeviceIdProblem(locator), null, `locator must be rejected: ${locator}`);
  }
  assert.equal(bindingAllowsControl('confirmed', ['probe-serial']), false, 'probe-serial alone cannot confirm');
  assert.equal(bindingAllowsControl('confirmed', ['device-identity']), true);
  assert.equal(bindingAllowsControl('candidate', ['device-identity']), false);
  assert.match(
    targetDeviceShapeProblem({ targetDeviceId: 'board-a', projectKey: 'project-a', identityEvidence: ['probe-serial'], binding: 'confirmed' }),
    /probe-serial alone/,
  );
  assert.equal(
    targetDeviceShapeProblem({ targetDeviceId: 'board-a', projectKey: 'project-a', identityEvidence: ['board-id'], binding: 'confirmed' }),
    null,
  );
});

test('G1 identity: SSH executionHostId and MCU targetDeviceId are separated', () => {
  assert.equal(identitySeparationProblem({ targetDeviceId: 'board-a', executionHostId: 'host-ssh-1' }), null);
  assert.notEqual(identitySeparationProblem({ targetDeviceId: 'host-ssh-1', executionHostId: 'host-ssh-1' }), null);
  assert.notEqual(identitySeparationProblem({ targetDeviceId: 'board-a', executionHostIds: ['board-a'] }), null);
  assert.match(
    devSessionShapeProblem({
      devSessionId: 'ds-1',
      projectKey: 'project-a',
      targetDeviceId: 'host-ssh-1',
      executionHostIds: ['host-ssh-1'],
      goal: 'flash board',
      owner: { actor: 'agent', clientKind: 'mcp', clientId: 'c1' },
      state: 'active',
      createdAt: T0,
      updatedAt: T0,
      closedAt: null,
      runIds: [],
      generation: 0,
    }),
    /executionHostId must not be used as targetDeviceId/,
  );
  assert.equal(executionHostShapeProblem({ executionHostId: 'host-ssh-1', projectKey: 'project-a', endpoints: ['ep-1'] }), null);
});

test('G1 shapes: DevSession / Channel / Operation / Event validators accept frozen shapes and reject drift', () => {
  const session = {
    devSessionId: 'ds-1',
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostIds: ['host-local'],
    goal: 'capture boot log',
    owner: { actor: 'human', clientKind: 'shell', clientId: 'root' },
    state: 'active',
    createdAt: T0,
    updatedAt: T0,
    closedAt: null,
    runIds: [],
    generation: 1,
  };
  assert.equal(devSessionShapeProblem(session), null);
  assert.match(devSessionShapeProblem({ ...session, state: 'isolated' }), /DevSession.state/);
  assert.match(devSessionShapeProblem({ ...session, owner: { actor: 'robot' } }), /owner/);
  assert.match(devSessionShapeProblem({ ...session, extra: true }), /unknown field extra/);
  assert.match(devSessionIdProblem('../escape'), /opaque identifier/);

  const channel = {
    channelId: 'ds-1:serial',
    devSessionId: 'ds-1',
    role: CHANNEL_ROLE.SERIAL,
    endpoint: { endpointId: 'ep-1', kind: 'serial', locator: 'COM7', generation: 0, binding: 'candidate', targetDeviceId: 'board-a' },
    generation: 0,
    state: 'open',
    reachability: 'online',
    capabilities: ['read', 'write'],
    lease: null,
  };
  assert.equal(channelShapeProblem(channel), null);
  assert.match(channelShapeProblem({ ...channel, state: 'isolated' }), /only allowed for role 'debug'/);
  assert.equal(channelShapeProblem({ ...channel, role: 'debug', state: 'isolated' }), null);
  assert.match(channelShapeProblem({ ...channel, reachability: 'connected' }), /reachability/);
  assert.match(endpointShapeProblem({ ...channel.endpoint, targetDeviceId: 'COM7' }), /targetDeviceId/);

  const operation = {
    operationId: 'op-1',
    requestId: null,
    projectKey: 'project-a',
    devSessionId: 'ds-1',
    channelId: 'ds-1:serial',
    runId: null,
    generation: 0,
    actor: 'agent',
    authorization: { scope: 'project-a', impact: ['write'] },
    impact: ['write'],
    resources: ['serial:ds-1:serial'],
    timeoutMs: 30_000,
    deadlineAt: null,
    startedAt: T0,
    finishedAt: null,
    cancelPolicy: { mode: 'cooperative' },
    phase: 'executing',
    progress: {},
    waitingReason: null,
    result: { ok: null },
  };
  assert.equal(operationShapeProblem(operation), null);
  assert.match(operationShapeProblem({ ...operation, phase: 'running' }), /phase/);
  assert.match(operationShapeProblem({ ...operation, impact: ['explode'] }), /impact/);

  const logRef = {
    kind: 'log', archiveId: 'ds-1:serial:0', channelId: 'ds-1:serial', sessionId: 'ds-1',
    source: 'serial', lineCursor: 12, offsetBytes: 1024, length: 64, sha256: 'a'.repeat(64), at: T0,
  };
  const event = {
    seq: 1,
    at: T0,
    clock: 'host',
    source: 'device',
    projectKey: 'project-a',
    devSessionId: 'ds-1',
    targetDeviceId: 'board-a',
    executionHostId: 'host-local',
    channelId: 'ds-1:serial',
    endpointId: 'ep-1',
    operationId: 'op-1',
    runId: null,
    generation: 1,
    kind: 'boot',
    validity: 'observed',
    evidenceRefs: [logRef],
  };
  assert.equal(eventShapeProblem(event), null);
  assert.match(eventShapeProblem({ ...event, kind: 'boot-cycle' }), /Event.kind/);
  assert.match(eventShapeProblem({ ...event, extra: 1 }), /unknown field extra/);
  assert.match(eventShapeProblem({ ...event, targetDeviceId: 'host-local', executionHostId: 'host-local' }), /executionHostId/);
});

test('G1 evidenceRef: unified log/raw mapping forbids cross-kind fields and host paths', () => {
  const log = {
    kind: 'log', archiveId: 'ds-1:serial:0', channelId: 'ds-1:serial', sessionId: 'ds-1',
    source: 'serial', lineCursor: 0, offsetBytes: 0, length: 10, sha256: 'a'.repeat(64), at: T0,
  };
  const raw = {
    kind: 'raw', archiveId: 'ds-1:serial:0', channelId: 'ds-1:serial', sessionId: 'ds-1',
    source: 'serial', byteOffset: 0, length: 10, sha256: 'a'.repeat(64), at: T0,
  };
  assert.equal(evidenceRefProblem(log), null);
  assert.equal(evidenceRefProblem(raw), null);
  assert.match(evidenceRefProblem({ ...log, byteOffset: 1 }), /byteOffset/);
  assert.match(evidenceRefProblem({ ...raw, offsetBytes: 1 }), /offsetBytes/);
  assert.match(evidenceRefProblem({ ...raw, lineCursor: 1 }), /lineCursor/);
  assert.match(evidenceRefProblem({ ...raw, kind: 'file' }), /kind/);
  assert.match(evidenceRefProblem({ ...log, archiveId: 'C:\\Users\\a\\raw.bin' }), /absolute path/);
  assert.match(evidenceRefProblem({ ...log, archiveId: '/home/a/raw.bin' }), /absolute path/);
});

test('G1 generation: stale is dropped, future is a protocol error, closed does not revive', () => {
  assert.deepEqual(generationVerdict(3, 2), { ok: false, reason: 'stale-generation', stale: true });
  assert.deepEqual(generationVerdict(3, 3), { ok: true, reason: null, stale: false });
  assert.deepEqual(generationVerdict(3, 4), { ok: false, reason: 'future-generation', stale: false });
  assert.equal(generationVerdict(3, -1).ok, false);
});

test('G1 uniqueness: DevSessionIndex enforces identity, U8 one-target-one-session, generation and operation uniqueness', () => {
  const index = new DevSessionIndex();
  assert.equal(index.registerDevSession({ devSessionId: 'ds-1', projectKey: 'project-a', targetDeviceId: 'board-a', executionHostIds: ['host-local'] }).ok, true);
  // devSessionId 全局唯一（跨项目复用重建也拒绝）
  assert.equal(index.registerDevSession({ devSessionId: 'ds-1', projectKey: 'project-b' }).code, 'session/validation-failed');
  // 同一 targetDeviceId 同时至多一个 active/opening DevSession（U8）
  assert.equal(index.registerDevSession({ devSessionId: 'ds-2', projectKey: 'project-a', targetDeviceId: 'board-a' }).code, 'session/conflict');
  assert.equal(index.registerDevSession({ devSessionId: 'ds-3', projectKey: 'project-b', targetDeviceId: 'board-a' }).code, 'session/scope-required');
  // 新项目新目标可以
  assert.equal(index.registerDevSession({ devSessionId: 'ds-4', projectKey: 'project-b', targetDeviceId: 'board-b' }).ok, true);
  // Channel 必须归属同项目 DevSession
  assert.equal(index.registerChannel({ channelId: 'ds-1:serial', devSessionId: 'ds-1', projectKey: 'project-a', role: 'serial' }).ok, true);
  assert.equal(index.registerChannel({ channelId: 'ds-1:ssh', devSessionId: 'ds-1', projectKey: 'project-b', role: 'ssh' }).code, 'session/scope-required');
  assert.equal(index.registerChannel({ channelId: 'ds-1:serial', devSessionId: 'ds-4', projectKey: 'project-b', role: 'serial' }).code, 'session/validation-failed');
  // 每个 Channel 独立 generation
  assert.equal(index.advanceChannel('ds-1:serial', 1).ok, true);
  assert.deepEqual(index.channelGenerationVerdict('ds-1:serial', 0), { ok: false, reason: 'stale-generation', stale: true });
  assert.deepEqual(index.channelGenerationVerdict('ds-1:serial', 2), { ok: false, reason: 'future-generation', stale: false });
  assert.equal(index.advanceChannel('ds-1:serial', 1).ok, false, 'generation 必须严格递增');
  // closed 不可复活
  assert.equal(index.transitionDevSession('ds-1', { state: 'closed' }).ok, true);
  assert.equal(index.transitionDevSession('ds-1', { state: 'active' }).code, 'session/closed');
  assert.equal(index.transitionDevSession('ds-1', { targetDeviceId: 'board-x' }).code, 'session/closed');
  // 关闭后目标可被新 DevSession 使用
  assert.equal(index.registerDevSession({ devSessionId: 'ds-5', projectKey: 'project-a', targetDeviceId: 'board-a' }).ok, true);
  // operationId 全局唯一
  assert.equal(index.registerOperation('op-1').ok, true);
  assert.equal(index.registerOperation('op-1').code, 'session/conflict');
  assert.equal(index.registerOperation('').ok, false);
});

test('G1 registry: SessionRegistry replaces SESSION_KINDS with DevSession/Channel roles and no default-latest', async () => {
  const mod = await import('../host/session-registry.js');
  assert.equal('SESSION_KINDS' in mod, false, 'D1：传输种类身份 SESSION_KINDS 已删除');
  assert.equal('active' in SessionRegistry.prototype, false, '默认最新会话查找已删除');
  const registry = new SessionRegistry();
  registry.add({
    devSessionId: 'ds-1',
    channelId: 'ds-1:serial',
    role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-local',
    generation: 0,
    session: { getInfo: () => ({ id: 'ds-1' }) },
    meta: { projectKey: 'project-a' },
  });
  const scope = { level: 'project', projectKey: 'project-a' };
  assert.equal(registry.resolve('ds-1', { scope, channelId: 'ds-1:serial' }).devSessionId, 'ds-1');
  assert.equal(registry.resolve('ds-1', { scope: { level: 'project', projectKey: 'project-b' } }), null);
  assert.equal(registry.byRole(CHANNEL_ROLE.SERIAL, { scope }).length, 1);
  assert.equal(registry.byRole(CHANNEL_ROLE.SSH, { scope }).length, 0);
  registry.remove('ds-1');
  assert.throws(() => registry.add({
    devSessionId: 'ds-1', channelId: 'ds-1:serial', role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-b', session: {}, meta: { projectKey: 'project-b' },
  }), /another project/);
  // 即便全局作用域也拿不到「最新会话」入口
  assert.equal(registry.entries({ scope: GLOBAL_SCOPE }).length, 0);
});

test('G1 protocol: Host and Rune shell share protocol version 3 + devSessionModelVersion 1', () => {
  assert.equal(PROTOCOL_VERSION, 3);
  assert.equal(DEV_SESSION_MODEL_VERSION, 1);
  assert.equal(PROTOCOL_MODEL_VERSION, DEV_SESSION_MODEL_VERSION);
});


test('G1 handshake: cross-version Host/shell pairing is rejected (both protocol and model version)', async () => {
  let probed = 0;
  const probeHealth = async () => { probed += 1; throw new Error('mismatched host must not be probed'); };
  const oldHost = await waitForHost({
    hello: { state: 'running', pid: 1, protocol: PROTOCOL_VERSION - 1, devSessionModelVersion: DEV_SESSION_MODEL_VERSION },
    probeHealth,
  });
  assert.equal(oldHost.ok, false);
  assert.equal(oldHost.error.code, 'host/protocol-mismatch');
  assert.equal(oldHost.error.details.reason, 'protocol-mismatch');

  const oldModel = await waitForHost({
    hello: { state: 'running', pid: 1, protocol: PROTOCOL_VERSION, devSessionModelVersion: DEV_SESSION_MODEL_VERSION + 1 },
    probeHealth,
  });
  assert.equal(oldModel.ok, false);
  assert.equal(oldModel.error.code, 'host/protocol-mismatch');
  assert.equal(oldModel.error.details.reason, 'dev-session-model-mismatch');
  assert.equal(oldModel.error.details.expected, DEV_SESSION_MODEL_VERSION);
  assert.equal(probed, 0, 'mismatch must be rejected before /health');
});

test('G1 handshake: Rune shell source pins the same protocol/model version and rejects discovery drift', {
  skip: (!existsSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'deliverables/rune-prototype/app/src/host_lifecycle.rs')) || !existsSync(path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'deliverables/rune-prototype/scripts/b2-fake-host.mjs'))) && 'Rune 源码与假 Host 只在 split/c-rune-ci 层提供',
}, () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const lifecycle = readFileSync(path.join(root, 'deliverables/rune-prototype/app/src/host_lifecycle.rs'), 'utf8');
  assert.match(lifecycle, /const PROTOCOL_VERSION: u64 = 3;/);
  assert.match(lifecycle, /const DEV_SESSION_MODEL_VERSION: u64 = 1;/);
  assert.match(lifecycle, /DEV_SESSION_MODEL_FIELD: &str = "devSessionModelVersion"/);
  assert.match(lifecycle, /hello_model_version\(&answer\) == Some\(DEV_SESSION_MODEL_VERSION\)/);
  assert.match(lifecycle, /value\.get\(DEV_SESSION_MODEL_FIELD\)/);
  const fake = readFileSync(path.join(root, 'deliverables/rune-prototype/scripts/b2-fake-host.mjs'), 'utf8');
  assert.match(fake, /protocol: 3/);
  assert.match(fake, /devSessionModelVersion: 1/);
});
