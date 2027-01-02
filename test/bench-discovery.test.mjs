import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNEL_CARD_STATUSES,
  DISCOVERY_STATUSES,
  channelCardProblem,
  deriveBenchId,
} from '../host/bench-contract.js';
import { parseTargetDeviceRef, STM32U5A5_TARGET_PROFILE } from '../host/target-profile-registry.js';
import { parseBenchResolveArguments } from '../host/bench-mcp-face.js';
import { createHostEvidence } from '../host/bench-host-issuer.js';
import { createStableDeviceId } from '../host/bench-identity.js';
import { createBenchRegistry } from '../host/bench-registry.js';
import {
  createBenchDiscovery,
  createBenchListService,
} from '../host/bench-discovery.js';
import {
  MAC_A,
  MAC_B,
  PROJECT_A,
  PROJECT_B,
  createFakeClock,
  createFakeFileSystem,
  makeBench,
  makeDocument,
} from './bench-registry-harness.mjs';

const PATH = '/virtual/skylight/benches.json';
const FINGERPRINT = `SHA256:${'A'.repeat(43)}`;
const CREDENTIAL = 'credref:v1:ssh-credential-1';

const serialEvidence = (serial) => ({
  role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial,
});
const probeEvidence = (mac) => ({
  role: 'probe', kind: 'usb-mac', identitySource: 'usb-mac', mac,
});
const powerEvidence = (serial) => ({
  role: 'power', kind: 'pnp-serial', identitySource: 'emk-pnp-serial', serial,
});
const sshEvidence = (hostRef = 'bench-host-1', fingerprint = FINGERPRINT) => ({
  role: 'ssh', kind: 'ssh-host', identitySource: 'ssh-configured-host-key', hostRef, hostKeyFingerprint: fingerprint,
});

function stableIdFor(evidenceInput) {
  const evidence = createHostEvidence(evidenceInput);
  assert.equal(evidence.ok, true, JSON.stringify(evidence));
  const derived = createStableDeviceId({ role: evidenceInput.role, hostEvidence: evidence });
  assert.equal(derived.ok, true, JSON.stringify(derived));
  return derived.stableDeviceId;
}

function createRegistryWith(projects) {
  const fs = createFakeFileSystem();
  fs.setFile(PATH, `${JSON.stringify(makeDocument(projects, 1))}\n`);
  const clock = createFakeClock();
  const registry = createBenchRegistry({
    path: PATH,
    fs,
    platform: 'linux',
    now: clock.now,
    tmpIdFactory: () => 'tmp-1',
  });
  return { fs, registry, clock };
}

function createFakeAudit() {
  const records = [];
  return {
    records,
    async recordBestEffort(entry) { records.push(entry); return entry; },
    async record(entry) { records.push(entry); return entry; },
  };
}

function createFakeScheduler() {
  const intervals = [];
  const timeouts = [];
  return {
    intervals,
    timeouts,
    setInterval(fn, ms) {
      const handle = { fn, ms, cleared: false };
      intervals.push(handle);
      return handle;
    },
    clearInterval(handle) { if (handle !== null && typeof handle === 'object') handle.cleared = true; },
    setTimeout(fn, ms) {
      const handle = { fn, ms, cleared: false };
      timeouts.push(handle);
      return handle;
    },
    clearTimeout(handle) { if (handle !== null && typeof handle === 'object') handle.cleared = true; },
  };
}

function baseDirectory() {
  return {
    interfaces: [
      {
        channel: 'serial',
        role: 'serial',
        evidence: serialEvidence('ABC123'),
        clues: {
          comPort: 'COM42',
          token: 'secret-token-abc',
          interfacePath: '\\\\?\\USB#VID_303A&PID_1001#ABC123',
          pnpPath: 'USB\\VID_303A&PID_1001\\5&1a2b3c&0&1',
        },
        online: true,
        capabilities: ['serial', 'stream'],
      },
      {
        channel: 'debug',
        role: 'probe',
        evidence: probeEvidence(MAC_A),
        clues: { interfacePath: '\\\\?\\USB#VID_303A&PID_1001#{debug}' },
        online: true,
        debug: {
          active: true,
          debugSessionActive: true,
          targetVerified: true,
          probeProtocolSupportsRtt: true,
          controlBlockFound: true,
          debugSessionRef: 'dbg-session-1',
          targetRef: `esp32s3:${MAC_A}`,
        },
        capabilities: ['debug', 'control'],
      },
      // Observed interface whose stable identity is bound by PROJECT_B.
      {
        channel: 'serial',
        role: 'serial',
        evidence: serialEvidence('BSERIAL'),
        clues: { comPort: 'COM77' },
        online: true,
        capabilities: ['serial', 'stream'],
      },
      // Trusted, configured SSH candidate (identity evidence from Host issuer).
      {
        channel: 'ssh',
        role: 'ssh',
        evidence: sshEvidence(),
        clues: { ip: '192.168.50.10', hostname: 'trusted-host.local' },
        online: true,
        capabilities: ['ssh', 'shell', 'control'],
        ssh: {
          configured: true,
          trustedDiscovery: true,
          reachable: true,
          hostKeyVerified: true,
          authReady: true,
          credentialRef: CREDENTIAL,
        },
      },
      {
        channel: 'power',
        role: 'power',
        evidence: powerEvidence('EMK-77'),
        clues: { comPort: 'COM99' },
        online: true,
        capabilities: ['power', 'measure'],
      },
    ],
    candidates: [
      {
        channel: 'ssh',
        candidateSource: 'mdns-discovery',
        clues: { ip: '10.0.0.55', hostname: 'ghost.local' },
        online: true,
        ssh: { configured: false, trustedDiscovery: false, reachable: true },
      },
      {
        channel: 'serial',
        clues: { comPort: 'COM88' },
        online: true,
      },
    ],
  };
}

function setup({ directory = baseDirectory(), projects = null, clock: providedClock = null } = {}) {
  const benchA = makeBench({ projectKey: PROJECT_A, mac: MAC_A, serial: 'ABC123', alias: 'bench-alpha', roles: ['serial', 'probe'] });
  const benchB = makeBench({ projectKey: PROJECT_B, mac: MAC_B, serial: 'BSERIAL', alias: 'bench-beta', roles: ['serial'] });
  const resolvedProjects = projects ?? {
    [PROJECT_A]: { [benchA.benchId]: benchA },
    [PROJECT_B]: { [benchB.benchId]: benchB },
  };
  const { fs, registry, clock } = createRegistryWith(resolvedProjects);
  const fakeClock = providedClock ?? clock;
  let enumerationCalls = 0;
  let currentDirectory = directory;
  const enumerator = async () => {
    enumerationCalls += 1;
    return currentDirectory;
  };
  const scheduler = createFakeScheduler();
  const audit = createFakeAudit();
  const discovery = createBenchDiscovery({
    readDeviceDirectory: enumerator,
    registry,
    now: fakeClock.now,
    scheduler,
    rescanIntervalMs: 60_000,
    hotplugDebounceMs: 250,
  });
  const service = createBenchListService({ discovery, registry, audit, now: fakeClock.now });
  return {
    fs,
    registry,
    clock: fakeClock,
    audit,
    scheduler,
    discovery,
    service,
    benchA,
    benchB,
    setDirectory(next) { currentDirectory = next; },
    get enumerationCalls() { return enumerationCalls; },
  };
}

function assertAllCardsValid(channels, label) {
  assert.deepEqual(Object.keys(channels).sort(), ['debug', 'logic', 'power', 'rtt', 'serial', 'ssh'], label);
  for (const [channel, card] of Object.entries(channels)) {
    assert.equal(card.channel, channel, `${label}.${channel}: channel field`);
    assert.equal(channelCardProblem(card), null, `${label}.${channel}: ${JSON.stringify(card)}`);
    assert.ok(CHANNEL_CARD_STATUSES.includes(card.status), `${label}.${channel}: status`);
  }
}

test('bench_list opt-in returns only persisted physical slots offline, without changing legacy inventory', async () => {
  const physical = [
    probeEvidence(MAC_A), serialEvidence('ABC123'), powerEvidence('EMK123'),
    { ...probeEvidence(MAC_B), role: 'logic' },
  ].map((evidence) => ({
    role: evidence.role, stableDeviceId: stableIdFor(evidence), identitySource: evidence.identitySource,
  }));
  const ssh = sshEvidence();
  const bench = makeBench({ bindingRevision: 7, bindings: [
    { ...physical[0], probeRef: 'private-probe-ref' }, ...physical.slice(1),
    { role: 'ssh', stableDeviceId: stableIdFor(ssh), identitySource: ssh.identitySource,
      hostRef: ssh.hostRef, hostKeyFingerprint: FINGERPRINT, credentialRef: CREDENTIAL },
  ] });
  const other = makeBench({ projectKey: PROJECT_B, mac: MAC_B, serial: 'BSERIAL' });
  const s = setup({ directory: { interfaces: [] }, projects: {
    [PROJECT_A]: { [bench.benchId]: bench }, [PROJECT_B]: { [other.benchId]: other },
  } });
  const scope = { level: 'project', projectKey: PROJECT_A };
  const list = (args, projectKey = PROJECT_A) => s.service.list({ projectKey, scope, args });
  const legacy = await list({});
  assert.equal(legacy.ok, true, JSON.stringify(legacy));
  assert.equal(Object.hasOwn(legacy.value.benches[0], 'bindings'), false);
  assert.deepEqual(await list({ includeBindings: false }), legacy);
  const result = await list({ includeBindings: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  const [entry] = result.value.benches;
  assert.equal(entry.online, false);
  assert.equal(entry.bindingRevision, 7);
  assert.deepEqual(entry.bindings, physical);
  assert.equal(result.value.benches.length, 1);
  assertAllCardsValid(entry.channels, 'offline');
  for (const secret of ['private-probe-ref', CREDENTIAL, FINGERPRINT, ssh.hostRef, PROJECT_B, 'BSERIAL']) {
    assert.equal(JSON.stringify(result).includes(secret), false, secret);
  }
  assert.equal((await list({ includeBindings: true }, PROJECT_B)).error.code, 'session/scope-required');
  assert.equal(JSON.stringify(s.audit.records).includes(physical[0].stableDeviceId), false);
});

test('bench_list physical readback keeps other-project and SSH candidate identities private', async () => {
  const s = setup();
  const result = await s.service.list({ projectKey: PROJECT_A, args: { includeBindings: true } });
  assert.equal(result.ok, true);
  assert.doesNotMatch(JSON.stringify(result), /BSERIAL|bench-host-1|credref:|private-probe-ref/u);
  assert.equal(result.value.candidates.some((candidate) => candidate.status === 'occupied'), true);
  assert.equal(result.value.benches[0].bindings.length, 2);
});

test('bench_list rejects foreign or malformed persisted identities before projecting them', async () => {
  const s = setup();
  for (const record of [s.benchB, { ...s.benchA, bindings: [
    { ...s.benchA.bindings[0], stableDeviceId: 'private-path' },
  ] }]) {
    const registry = { list: async () => ({ ok: true, benches: [s.benchA, record] }) };
    const service = createBenchListService({ discovery: s.discovery, registry, now: s.clock.now });
    const result = await service.list({ projectKey: PROJECT_A, args: { includeBindings: true } });
    assert.equal(result.error.code, 'bench/discovery-unavailable');
    assert.doesNotMatch(JSON.stringify(result), /private-path|BSERIAL|ABC123/u);
  }
});

test('bench discovery: project-scoped inventory, cards, isolation, occupancy, redaction and read-only side effects', async () => {
  const s = setup();
  const listed = await s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 5151, name: 'agent' },
  });
  assert.equal(listed.ok, true, JSON.stringify(listed));
  const value = listed.value;
  assert.equal(value.projectKey, PROJECT_A);
  assert.equal(value.observation.generation, 1);
  assert.equal(value.observation.stale, false);

  // Bound bench for the current project only.
  assert.equal(value.benches.length, 1);
  const bench = value.benches[0];
  assert.equal(bench.benchId, s.benchA.benchId);
  assert.equal(bench.alias, 'bench-alpha');
  assert.equal(bench.status, DISCOVERY_STATUSES.BOUND_ONLINE);
  assert.equal(bench.online, true);
  assert.equal(bench.available, true);
  assertAllCardsValid(bench.channels, 'bench');
  assert.equal(bench.channels.serial.status, 'online');
  assert.equal(bench.channels.serial.available, true);
  assert.ok(bench.channels.serial.verifiedCapabilities.includes('serial'));
  assert.ok(bench.channels.serial.availableActions.includes('open'));
  assert.deepEqual(bench.channels.serial.preconditions, []);
  assert.equal(bench.channels.debug.status, 'online');
  assert.ok(bench.channels.debug.availableActions.includes('debug-open'));
  assert.ok(bench.channels.debug.availableActions.includes('debug-close'));
  // RTT is derived from the active debug session + verified target + control block.
  assert.equal(bench.channels.rtt.status, 'online');
  assert.equal(bench.channels.rtt.derived, true);
  assert.equal(bench.channels.rtt.bindable, false);
  assert.deepEqual(bench.channels.rtt.dependsOn, {
    debugSessionRef: 'dbg-session-1',
    targetRef: `esp32s3:${MAC_A}`,
  });
  assert.equal(bench.channels.logic.status, 'offline');
  assert.equal(bench.channels.power.status, 'offline');
  assert.equal(bench.channels.ssh.status, 'offline');
  assert.ok(Array.isArray(bench.channels.logic.preconditions));

  // Candidates: current project candidates only; other-project occupancy is unavailable without keys.
  const byStatus = Object.groupBy(value.candidates, (entry) => entry.status);
  assert.equal(value.candidates.some((entry) => entry.candidateId === s.benchA.benchId), false);
  const occupied = byStatus.occupied ?? [];
  assert.equal(occupied.length, 1, JSON.stringify(value.candidates.map((entry) => entry.status)));
  assert.equal(occupied[0].available, false);
  assert.equal(occupied[0].allowedToBind, false);
  assert.equal(occupied[0].reason, 'other-project-occupied');
  assert.equal(occupied[0].occupied, true);
  assert.equal(Object.hasOwn(occupied[0], 'stableDeviceId'), false);
  assert.equal(Object.hasOwn(occupied[0], 'identitySource'), false);
  const verified = byStatus['identity-verified'] ?? [];
  assert.equal(verified.length, 2, 'trusted SSH + power candidates');
  const sshCandidate = verified.find((entry) => entry.channel === 'ssh');
  assert.ok(sshCandidate, 'trusted configured SSH candidate');
  assert.equal(sshCandidate.available, true);
  assert.equal(sshCandidate.channels.ssh.status, 'online');
  assert.equal(sshCandidate.channels.ssh.liveState, 'verified-online');
  assert.ok(sshCandidate.channels.ssh.verifiedCapabilities.includes('ssh'));
  assert.equal(sshCandidate.channels.ssh.preconditions.length, 0);
  assertAllCardsValid(occupied[0].channels, 'occupied');
  assertAllCardsValid(sshCandidate.channels, 'ssh-candidate');
  assertAllCardsValid(verified.find((entry) => entry.channel === 'power').channels, 'power-candidate');
  const unverifiedSsh = (byStatus.candidate ?? []).find((entry) => entry.channel === 'ssh');
  assert.ok(unverifiedSsh, 'unverified mDNS SSH candidate');
  assert.equal(unverifiedSsh.available, false);
  assert.equal(unverifiedSsh.identityVerified, false);
  assert.equal(unverifiedSsh.channels.ssh.status, 'unverified');
  assert.equal(unverifiedSsh.channels.ssh.liveState, 'candidate');
  assert.equal(unverifiedSsh.channels.ssh.reason, 'ssh-discovery-untrusted');
  assert.ok(unverifiedSsh.channels.ssh.preconditions.includes('trusted-discovery'));
  const seenOnly = (byStatus['host-interface-seen'] ?? []);
  assert.equal(seenOnly.length, 1);
  assert.equal(seenOnly[0].available, false);
  assert.equal(seenOnly[0].reason, 'identity-unverified');
  assertAllCardsValid(seenOnly[0].channels, 'seen-only');

  // Redaction: no COM, interface/PnP paths, IPs, hostnames, other project keys/benchIds.
  const serialized = JSON.stringify(listed);
  for (const needle of [
    'COM42', 'COM77', 'COM88', 'COM99', '192.168.50.10', '10.0.0.55', 'ghost.local', 'secret-token-abc',
    'trusted-host.local', 'USB#VID_303A', 'USB\\\\VID_303A', '5&1a2b3c', PROJECT_B, s.benchB.benchId,
  ]) {
    assert.equal(serialized.includes(needle), false, `bench_list leaked ${needle}`);
  }

  // Read-only: registry operations only read; no write/rename/unlink/mkdir; audit only bench.list read rows.
  const ops = new Set(s.fs.operations.map((entry) => entry.op));
  for (const forbidden of ['writeFile', 'rename', 'unlink', 'mkdir', 'create', 'chmod', 'fsyncFile']) {
    assert.equal(ops.has(forbidden), false, `bench_list performed ${forbidden}`);
  }
  assert.ok(s.audit.records.length >= 1);
  for (const row of s.audit.records) {
    assert.equal(row.action, 'bench.list');
    assert.equal(row.sessionType, 'bench');
    assert.equal(row.outcome, 'succeeded');
    assert.equal(JSON.stringify(row).includes(PROJECT_B), false);
    assert.equal(JSON.stringify(row).includes('COM42'), false);
  }
  // No session/event/claim mutation helpers exist on the service surface.
  assert.deepEqual(Object.keys(s.service).sort(), ['discovery', 'list', 'refresh', 'resolve', 'snapshot', 'start', 'stop']);
});

test('bench discovery: other-project occupancy error path does not leak project keys or benchIds', async () => {
  const s = setup();
  // Direct registry ownership query classifies free/current/other without leaking keys.
  const ownStable = stableIdFor(serialEvidence('ABC123'));
  const otherStable = stableIdFor(serialEvidence('BSERIAL'));
  const query = await s.registry.ownershipQuery(PROJECT_A, {
    stableDeviceIds: [ownStable, otherStable, stableIdFor(serialEvidence('NOPE'))],
    targetIds: [`esp32s3:${MAC_B}`],
  });
  assert.equal(query.ok, true);
  assert.equal(query.stableDeviceIds[ownStable], 'current-project');
  assert.equal(query.stableDeviceIds[otherStable], 'other-project');
  assert.equal(query.stableDeviceIds[stableIdFor(serialEvidence('NOPE'))], 'free');
  assert.equal(query.targetIds[`esp32s3:${MAC_B}`], 'other-project');
  const serialized = JSON.stringify(query);
  assert.equal(serialized.includes(PROJECT_B), false);
  assert.equal(serialized.includes(s.benchB.benchId), false);

  // Project B sees its own bench; project A's bench is not visible to B.
  const listedB = await s.service.list({ projectKey: PROJECT_B, scope: { level: 'project', projectKey: PROJECT_B } });
  assert.equal(listedB.ok, true);
  assert.equal(listedB.value.benches.length, 1);
  assert.equal(listedB.value.benches[0].benchId, s.benchB.benchId);
  assert.equal(JSON.stringify(listedB).includes(PROJECT_A), false);
  // Project token cannot list another project's inventory.
  const cross = await s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_B },
  });
  assert.equal(cross.ok, false);
  assert.equal(cross.error.code, 'session/scope-required');
  assert.equal(JSON.stringify(cross).includes(PROJECT_B), false);
});

test('bench discovery: RTT derived capability rules and SSH unverified/configured states follow addendum', async () => {
  const s = setup();
  const first = await s.service.list({ projectKey: PROJECT_A, scope: { level: 'project', projectKey: PROJECT_A } });
  assert.equal(first.value.benches[0].channels.rtt.status, 'online');

  const base = baseDirectory();
  const debugObs = base.interfaces.find((entry) => entry.channel === 'debug');
  const runWithDebug = async (patch) => {
    debugObs.debug = { ...debugObs.debug, ...patch };
    s.setDirectory(base);
    const refreshed = await s.discovery.refresh();
    assert.equal(refreshed.ok, true);
    const result = await s.service.list({ projectKey: PROJECT_A, scope: { level: 'project', projectKey: PROJECT_A } });
    assert.equal(result.ok, true);
    const card = result.value.benches[0].channels.rtt;
    assert.equal(channelCardProblem(card), null, JSON.stringify(card));
    return card;
  };

  const noSession = await runWithDebug({ active: false, debugSessionActive: false });
  assert.equal(noSession.status, 'offline');
  assert.equal(noSession.liveState, 'offline');
  assert.equal(noSession.reason, 'probe-capability-only');
  assert.equal(noSession.available, false);
  assert.deepEqual(noSession.verifiedCapabilities, []);
  assert.ok(noSession.preconditions.includes('debug-session-active'));

  const targetReset = await runWithDebug({ active: true, debugSessionActive: true, targetReset: true });
  assert.equal(targetReset.status, 'unverified');
  assert.equal(targetReset.reason, 'target-reset');
  assert.equal(targetReset.available, false);

  const noControl = await runWithDebug({ targetReset: false, controlBlockFound: false });
  assert.equal(noControl.status, 'unverified');
  assert.equal(noControl.reason, 'control-block-not-found');
  assert.ok(noControl.preconditions.includes('control-block-found'));

  const noProtocol = await runWithDebug({ controlBlockFound: true, probeProtocolSupportsRtt: false });
  assert.equal(noProtocol.status, 'offline');
  assert.equal(noProtocol.reason, 'probe-capability-missing');
});

test('bench discovery: start/hotplug/low-frequency rescan observation uses injected scheduler only', async () => {
  const s = setup();
  const initial = await s.discovery.start();
  assert.equal(initial.ok, true);
  assert.equal(s.enumerationCalls, 1);
  assert.equal(s.scheduler.intervals.length, 1);
  assert.equal(s.scheduler.intervals[0].ms, 60_000);
  assert.equal(await s.discovery.start().then((result) => result.alreadyRunning), true);
  assert.equal(s.enumerationCalls, 1);

  // Hotplug debounce schedules a bounded rescan; repeated notifications merge.
  assert.equal(s.discovery.noteHotplug(), true);
  assert.equal(s.discovery.noteHotplug(), false);
  assert.equal(s.scheduler.timeouts.length, 1);
  assert.equal(s.scheduler.timeouts[0].ms, 250);
  s.scheduler.timeouts[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.enumerationCalls, 2);

  // Low-frequency interval callback rescans.
  s.scheduler.intervals[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.enumerationCalls, 3);
  s.discovery.stop();
  assert.equal(s.scheduler.intervals[0].cleared, true);
});

test('bench discovery: audit merge records first and boundary events, merges intervening reads', async () => {
  const s = setup();
  const list = () => s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 99 },
  });
  await list();
  assert.equal(s.audit.records.length, 1);
  assert.equal(s.audit.records[0].details.event, 'first');
  assert.equal(s.audit.records[0].details.generation, 1);

  // Same snapshot within the merge window: merged (no new row).
  s.clock.advance(1_000);
  await list();
  assert.equal(s.audit.records.length, 1);

  // Boundary event: observation generation changes even inside the merge window.
  s.setDirectory({ interfaces: baseDirectory().interfaces.slice(0, 1), candidates: [] });
  await s.discovery.refresh();
  await list();
  assert.equal(s.audit.records.length, 2);
  assert.equal(s.audit.records[1].details.event, 'boundary');
  assert.equal(s.audit.records[1].details.generation, 2);

  // After the merge window with no boundary, a refresh event is recorded.
  s.clock.advance(31_000);
  await list();
  assert.equal(s.audit.records.length, 3);
  assert.equal(s.audit.records[2].details.event, 'refresh');
});

test('bench discovery: empty device directory yields an understandable empty inventory', async () => {
  const s = setup({ directory: { interfaces: [], candidates: [] } });
  const listed = await s.service.list({ projectKey: PROJECT_A, scope: { level: 'project', projectKey: PROJECT_A } });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.benches.length, 1);
  assert.equal(listed.value.benches[0].status, DISCOVERY_STATUSES.BOUND_OFFLINE);
  assert.equal(listed.value.candidates.length, 0);
  assert.deepEqual(listed.value.counts, {
    benches: 1, candidates: 0, availableCandidates: 0, unavailableCandidates: 0,
  });
  assert.equal(listed.value.benches[0].reason, 'bound-offline');
  assertAllCardsValid(listed.value.benches[0].channels, 'offline-bench');
});

test('bench discovery: ambiguous devices surface structured ambiguous state on benches and candidates, never bindable', async () => {
  const directory = baseDirectory();
  // Same trusted serial identity observed ambiguously (conflicting record) => bench and candidate ambiguous.
  directory.interfaces.push({
    channel: 'serial',
    role: 'serial',
    evidence: serialEvidence('ABC123'),
    clues: { comPort: 'COM43' },
    online: true,
    ambiguous: true,
  });
  directory.interfaces.push({
    channel: 'serial',
    role: 'serial',
    evidence: serialEvidence('AMBIG1'),
    clues: { comPort: 'COM44' },
    online: true,
    ambiguous: true,
  });
  const s = setup({ directory });
  const listed = await s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
  });
  assert.equal(listed.ok, true);
  const bench = listed.value.benches[0];
  assert.equal(bench.status, DISCOVERY_STATUSES.AMBIGUOUS);
  assert.equal(bench.online, false);
  assert.equal(bench.available, false);
  assert.equal(bench.reason, 'device-ambiguous');
  assert.equal(bench.channels.serial.status, 'unverified');
  assert.equal(bench.channels.serial.liveState, 'ambiguous');
  assert.equal(bench.channels.serial.available, false);
  assert.equal(bench.channels.serial.reason, 'device-ambiguous');
  assert.ok(bench.channels.serial.preconditions.includes('resolve-ambiguity'));
  assertAllCardsValid(bench.channels, 'ambiguous-bench');

  const ambiguousCandidates = listed.value.candidates.filter((entry) => entry.status === DISCOVERY_STATUSES.AMBIGUOUS);
  assert.equal(ambiguousCandidates.length, 1, JSON.stringify(listed.value.candidates.map((entry) => [entry.channel, entry.status])));
  const candidate = ambiguousCandidates[0];
  assert.equal(candidate.available, false);
  assert.equal(candidate.allowedToBind, false);
  assert.equal(candidate.reason, 'device-ambiguous');
  assert.equal(candidate.channels.serial.liveState, 'ambiguous');
  assert.equal(candidate.channels.serial.reason, 'device-ambiguous');
  assert.ok(candidate.preconditions.includes('resolve-ambiguity'));
  assertAllCardsValid(candidate.channels, 'ambiguous-candidate');

  // Clues are never part of the output at any depth.
  const serialized = JSON.stringify(listed);
  assert.equal(serialized.includes('"clues"'), false);
  assert.equal(serialized.includes('COM43'), false);
  assert.equal(serialized.includes('COM44'), false);
});

test('host lifecycle starts injected bench discovery on listen and stops it on close', async () => {
  const { createHostServer } = await import('../host/host-server.js');
  const events = [];
  const bench = {
    start() { events.push('start'); },
    stop() { events.push('stop'); },
  };
  const server = createHostServer({ dispatcher: null, clientRegistry: null, bench });
  await server.listen();
  assert.deepEqual(events, ['start']);
  await server.close();
  assert.deepEqual(events, ['start', 'stop']);
});

test('P1-5 host close aborts active discovery enumeration and late resolve never pollutes closed snapshot', async () => {
  const { createHostServer } = await import('../host/host-server.js');
  const { registry } = createRegistryWith({});
  let capturedSignal = null;
  let resolveEnumeration = null;
  const enumeratorStarted = new Promise((resolve) => {
    resolveEnumeration = resolve;
  });
  let finishPending = null;
  const enumerator = ({ signal }) => {
    capturedSignal = signal;
    resolveEnumeration();
    return new Promise((resolve) => {
      finishPending = resolve;
    });
  };
  const scheduler = createFakeScheduler();
  const discovery = createBenchDiscovery({
    readDeviceDirectory: enumerator,
    registry,
    scheduler,
    rescanIntervalMs: 60_000,
    enumerateTimeoutMs: 10_000,
  });
  const bench = createBenchListService({ discovery, registry });
  const server = createHostServer({ dispatcher: null, clientRegistry: null, bench });
  await server.listen();
  await enumeratorStarted;
  assert.ok(capturedSignal !== null, 'active enumeration must receive an AbortSignal');
  assert.equal(capturedSignal.aborted, false, 'signal is active before host.close()');
  assert.equal(discovery.snapshot(), null);

  await server.close();
  assert.equal(capturedSignal.aborted, true, 'host.close() must abort active enumeration signal');
  assert.equal(discovery.snapshot(), null, 'closed discovery snapshot stays null');
  assert.equal(discovery.stats().running, false);

  // Late resolution of the aborted enumerator promise must NOT populate a healthy snapshot.
  finishPending(baseDirectory());
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(discovery.snapshot(), null, 'late enumerator resolve must not write snapshot after close');
  assert.equal(discovery.stats().generation, 0, 'closed discovery generation must remain 0');
  assert.equal(scheduler.intervals.length, 0, 'aborted startup must not schedule rescan interval after close');

  // Refresh after stop stays fail-closed and never writes a snapshot.
  const afterStop = await discovery.refresh();
  assert.equal(afterStop.ok, false);
  assert.equal(afterStop.error.details.reason, 'cancelled');
  assert.equal(discovery.snapshot(), null);
});

test('bench discovery: duplicate trusted observations with the same stableDeviceId are ambiguous', async () => {
  const directory = baseDirectory();
  directory.interfaces.push({ ...directory.interfaces[0], clues: { comPort: 'COM43' } });
  directory.interfaces.push({
    channel: 'serial',
    role: 'serial',
    evidence: serialEvidence('UDUP1'),
    clues: { comPort: 'COM45' },
    online: true,
    capabilities: ['serial', 'stream'],
  });
  directory.interfaces.push({
    channel: 'serial',
    role: 'serial',
    evidence: serialEvidence('UDUP1'),
    clues: { comPort: 'COM46' },
    online: true,
    capabilities: ['serial', 'stream'],
  });
  const s = setup({ directory });
  const listed = await s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
  });
  assert.equal(listed.ok, true);
  const bench = listed.value.benches[0];
  assert.equal(bench.status, DISCOVERY_STATUSES.AMBIGUOUS);
  assert.equal(bench.ambiguous, true);
  assert.equal(bench.online, false);
  assert.equal(bench.available, false);
  assert.equal(bench.reason, 'device-ambiguous');
  assert.equal(bench.channels.serial.liveState, 'ambiguous');
  assert.equal(bench.channels.serial.available, false);
  assert.equal(channelCardProblem(bench.channels.serial), null);
  const duplicateCandidate = listed.value.candidates.find(
    (entry) => entry.channel === 'serial' && entry.status === DISCOVERY_STATUSES.AMBIGUOUS,
  );
  assert.ok(duplicateCandidate, 'duplicate unbound stable identity must surface as ambiguous');
  assert.equal(duplicateCandidate.available, false);
  assert.equal(duplicateCandidate.allowedToBind, false);
  assert.equal(duplicateCandidate.ambiguous, true);
  assert.equal(duplicateCandidate.reason, 'device-ambiguous');
  assert.equal(channelCardProblem(duplicateCandidate.channels.serial), null);
});

test('bench discovery: empty capabilities stay unverified and never claim executable online state', async () => {
  const directory = {
    interfaces: [{
      channel: 'serial',
      role: 'serial',
      evidence: serialEvidence('ABC123'),
      clues: { comPort: 'COM42' },
      online: true,
      capabilities: [],
    }],
    candidates: [],
  };
  const s = setup({ directory });
  const listed = await s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
  });
  assert.equal(listed.ok, true);
  const bench = listed.value.benches[0];
  const card = bench.channels.serial;
  assert.equal(card.status, 'unverified');
  assert.equal(card.liveState, 'unverified');
  assert.equal(card.available, false);
  assert.deepEqual(card.verifiedCapabilities, []);
  assert.deepEqual(card.unverifiedCapabilities, ['control']);
  assert.deepEqual(card.availableActions, []);
  assert.equal(card.reason, 'capabilities-unverified');
  assert.ok(card.preconditions.includes('verified-capabilities'));
  assert.equal(channelCardProblem(card), null);
  assert.equal(bench.status, DISCOVERY_STATUSES.BOUND_OFFLINE);
  assert.equal(bench.online, false);
  assert.equal(bench.available, false);
});

test('bench discovery: missing enumerator throws and partial/error/timeout/cancel/failure never report healthy snapshots', async () => {
  assert.throws(() => createBenchDiscovery({}), TypeError);
  assert.throws(() => createBenchDiscovery({ readDeviceDirectory: null }), TypeError);
  let mode = 'healthy';
  let currentNow = 1_000;
  const healthyDirectory = baseDirectory();
  const enumerator = async () => {
    if (mode === 'partial') return { interfaces: [], candidates: [], partial: true };
    if (mode === 'errors') return { interfaces: [], candidates: [], errors: ['boom SECRET_ENUM_VALUE'] };
    if (mode === 'throw') {
      const error = new Error('SECRET_THROWN_MESSAGE');
      error.code = 'EIO';
      throw error;
    }
    if (mode === 'never') return new Promise(() => {});
    return healthyDirectory;
  };
  const benchA = makeBench({ projectKey: PROJECT_A, mac: MAC_A, serial: 'ABC123', alias: 'bench-alpha', roles: ['serial', 'probe'] });
  const { registry } = createRegistryWith({ [PROJECT_A]: { [benchA.benchId]: benchA } });
  const audit = createFakeAudit();
  const scheduler = createFakeScheduler();
  const discovery = createBenchDiscovery({
    readDeviceDirectory: enumerator,
    now: () => currentNow,
    scheduler,
    rescanIntervalMs: 1_000,
    hotplugDebounceMs: 100,
    staleAfterMs: 100,
    enumerateTimeoutMs: 30,
  });
  const service = createBenchListService({ discovery, registry, audit, now: () => currentNow });
  const list = (signal = null) => service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 33, name: 'neg-agent' },
    signal,
  });

  const good = await list();
  assert.equal(good.ok, true);
  assert.equal(good.value.benches[0].status, DISCOVERY_STATUSES.BOUND_ONLINE);

  mode = 'partial';
  const partial = await discovery.refresh();
  assert.equal(partial.ok, false);
  assert.equal(partial.error.code, 'bench/discovery-unavailable');
  assert.equal(partial.error.details.reason, 'enumeration-partial');
  assert.equal(discovery.snapshot(), null);
  const partialList = await list();
  assert.equal(partialList.ok, false);
  assert.equal(partialList.error.details.reason, 'enumeration-partial');

  mode = 'errors';
  const errored = await discovery.refresh();
  assert.equal(errored.ok, false);
  assert.equal(errored.error.details.reason, 'enumeration-errors');
  assert.equal(JSON.stringify(errored).includes('SECRET_ENUM_VALUE'), false);

  mode = 'throw';
  const thrown = await discovery.refresh();
  assert.equal(thrown.ok, false);
  assert.equal(thrown.error.details.reason, 'enumeration-failed');
  assert.equal(JSON.stringify(thrown).includes('SECRET_THROWN_MESSAGE'), false);
  assert.equal(discovery.snapshot(), null);
  const failedList = await list();
  assert.equal(failedList.ok, false);
  assert.equal(failedList.error.code, 'bench/discovery-unavailable');
  assert.equal(failedList.error.details.reason, 'enumeration-failed');

  // Healthy snapshot must not keep claiming online after a later refresh failure.
  mode = 'healthy';
  assert.equal((await discovery.refresh()).ok, true);
  assert.equal((await list()).value.benches[0].status, DISCOVERY_STATUSES.BOUND_ONLINE);
  mode = 'throw';
  assert.equal((await discovery.refresh()).ok, false);
  assert.equal((await list()).ok, false);
  assert.equal(discovery.snapshot(), null);

  // Timed out observation clears in-flight state and leaves no stale snapshot.
  mode = 'never';
  const startedAt = Date.now();
  const timedOut = await discovery.refresh();
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.details.reason, 'enumeration-timeout');
  assert.ok(Date.now() - startedAt < 500, 'observation timeout must be bounded');
  assert.equal(discovery.snapshot(), null);
  const timedOutList = await list();
  assert.equal(timedOutList.ok, false);
  assert.equal(timedOutList.error.details.reason, 'enumeration-timeout');

  // Stale snapshot triggers refresh; failure returns unavailable instead of old online data.
  mode = 'healthy';
  currentNow = 2_000;
  assert.equal((await discovery.refresh()).ok, true);
  currentNow = 2_500;
  mode = 'throw';
  const staleList = await list();
  assert.equal(staleList.ok, false);
  assert.equal(staleList.error.details.reason, 'enumeration-failed');
  assert.equal(discovery.snapshot(), null);

  // Cancelled observation resolves promptly even when the enumerator never settles.
  const cancelDiscovery = createBenchDiscovery({
    readDeviceDirectory: async () => new Promise(() => {}),
    now: () => currentNow,
    enumerateTimeoutMs: 5_000,
  });
  const cancelService = createBenchListService({ discovery: cancelDiscovery, registry, audit, now: () => currentNow });
  const controller = new AbortController();
  const pending = cancelService.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 34, name: 'cancel-agent' },
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 5);
  const cancelled = await Promise.race([
    pending,
    new Promise((resolve) => setTimeout(() => resolve({ outcome: 'pending' }), 50)),
  ]);
  assert.notEqual(cancelled.outcome, 'pending', 'cancelled request must not stay pending');
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.details.reason, 'cancelled');
  const preAborted = new AbortController();
  preAborted.abort();
  const immediate = await cancelService.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    signal: preAborted.signal,
  });
  assert.equal(immediate.ok, false);
  assert.equal(immediate.error.details.reason, 'cancelled');
  assert.ok(audit.records.some((row) => row.outcome === 'failed' && row.details?.event === 'rejected'));
});

test('bench discovery: candidateIds are project-scoped and unlinkable across projects for the same device', async () => {
  const directory = {
    interfaces: [{
      channel: 'serial',
      role: 'serial',
      evidence: serialEvidence('BSERIAL'),
      clues: { comPort: 'COM77' },
      online: true,
      capabilities: ['serial', 'stream'],
    }],
    candidates: [],
  };
  const s = setup({ directory });
  const listFor = (projectKey) => s.service.list({
    projectKey,
    scope: { level: 'project', projectKey },
  });
  const alpha = await listFor(PROJECT_A);
  const gammaProject = 'project-gamma';
  const gamma = await listFor(gammaProject);
  assert.equal(alpha.ok, true);
  assert.equal(gamma.ok, true);
  const occupiedAlpha = alpha.value.candidates.filter((entry) => entry.status === DISCOVERY_STATUSES.OCCUPIED);
  const occupiedGamma = gamma.value.candidates.filter((entry) => entry.status === DISCOVERY_STATUSES.OCCUPIED);
  assert.equal(occupiedAlpha.length, 1);
  assert.equal(occupiedGamma.length, 1);
  assert.match(occupiedAlpha[0].candidateId, /^candidate-[0-9a-f]{16}$/u);
  assert.match(occupiedGamma[0].candidateId, /^candidate-[0-9a-f]{16}$/u);
  assert.notEqual(occupiedAlpha[0].candidateId, occupiedGamma[0].candidateId,
    'same physical device must not correlate across projects');
  assert.equal(occupiedAlpha[0].reason, 'other-project-occupied');
  assert.equal(occupiedGamma[0].reason, 'other-project-occupied');
  const alphaAgain = await listFor(PROJECT_A);
  const occupiedAgain = alphaAgain.value.candidates.filter((entry) => entry.status === DISCOVERY_STATUSES.OCCUPIED);
  assert.equal(occupiedAgain[0].candidateId, occupiedAlpha[0].candidateId,
    'project-scoped candidateId stays stable within one project/service');
});

test('bench discovery: audit merge is actor-scoped, retries failed writes and records redacted rejection audits', async () => {
  const s = setup();
  const listAs = (name, pid) => s.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid, name },
  });
  await listAs('alice', 11);
  await listAs('bob', 12);
  assert.equal(s.audit.records.length, 2);
  assert.deepEqual(s.audit.records.map((row) => row.client.name), ['alice', 'bob']);
  assert.equal(s.audit.records[0].details.event, 'first');
  assert.equal(s.audit.records[1].details.event, 'first');
  s.clock.advance(1_000);
  await listAs('alice', 11);
  assert.equal(s.audit.records.length, 2, 'same actor inside merge window still merges');
  await listAs('alice', 99);
  assert.equal(s.audit.records.length, 2, 'authenticated actor name keeps one merge window across pids');

  // Failed writes (throw or null) must not advance the merge window; next reads retry.
  const retry = setup();
  let attempts = 0;
  retry.audit.recordBestEffort = async (entry) => {
    attempts += 1;
    if (attempts === 1) throw new Error('SECRET_AUDIT_WRITE_ERROR');
    if (attempts === 2) return null;
    retry.audit.records.push(entry);
    return entry;
  };
  const retryList = () => retry.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 21, name: 'retry-agent' },
  });
  assert.equal((await retryList()).ok, true);
  assert.equal(attempts, 1);
  assert.equal(retry.audit.records.length, 0);
  assert.equal((await retryList()).ok, true);
  assert.equal(attempts, 2);
  assert.equal(retry.audit.records.length, 0);
  assert.equal((await retryList()).ok, true);
  assert.equal(attempts, 3);
  assert.equal(retry.audit.records.length, 1);
  assert.equal(retry.audit.records[0].details.event, 'first');
  assert.equal((await retryList()).ok, true);
  assert.equal(attempts, 3, 'successful write advances the merge window');
  assert.equal(JSON.stringify(retry.audit.records).includes('SECRET_AUDIT_WRITE_ERROR'), false);

  // Rejection paths emit whitelisted redacted failure audits.
  const rejecting = setup();
  const cross = await rejecting.service.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_B },
    client: { kind: 'mcp', pid: 31, name: 'scope-agent' },
  });
  assert.equal(cross.ok, false);
  assert.equal(rejecting.audit.records.length, 1);
  assert.equal(rejecting.audit.records[0].outcome, 'failed');
  assert.equal(rejecting.audit.records[0].details.event, 'rejected');
  assert.equal(rejecting.audit.records[0].details.reason, 'scope-mismatch');
  assert.equal(rejecting.audit.records[0].code, 'session/scope-required');

  const noRegistryService = createBenchListService({
    discovery: rejecting.discovery,
    registry: null,
    audit: rejecting.audit,
  });
  const noRegistry = await noRegistryService.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 31, name: 'scope-agent' },
  });
  assert.equal(noRegistry.ok, false);
  assert.equal(noRegistry.error.details.reason, 'registry-unavailable');
  assert.equal(rejecting.audit.records.at(-1).outcome, 'failed');
  assert.equal(rejecting.audit.records.at(-1).details.reason, 'registry-unavailable');

  const throwingRegistry = {
    async list() { throw new Error('SECRET_REGISTRY_MESSAGE'); },
    async ownershipQuery() { throw new Error('SECRET_OWNERSHIP_MESSAGE'); },
  };
  const registryThrowService = createBenchListService({
    discovery: rejecting.discovery,
    registry: throwingRegistry,
    audit: rejecting.audit,
  });
  const registryFailed = await registryThrowService.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 31, name: 'scope-agent' },
  });
  assert.equal(registryFailed.ok, false);
  assert.equal(registryFailed.error.code, 'bench/discovery-unavailable');
  assert.equal(registryFailed.error.details.reason, 'registry-read-failed');
  assert.equal(rejecting.audit.records.at(-1).outcome, 'failed');
  assert.equal(rejecting.audit.records.at(-1).details.reason, 'registry-read-failed');
  assert.equal(JSON.stringify(rejecting.audit.records).includes('SECRET_'), false);

  const failingDirectory = {
    interfaces: [],
    candidates: [],
    errors: ['SECRET_ENUM_AUDIT_VALUE'],
  };
  const failingDiscovery = createBenchDiscovery({ readDeviceDirectory: async () => failingDirectory });
  const failingAudit = createFakeAudit();
  const enumFailService = createBenchListService({
    discovery: failingDiscovery,
    registry: rejecting.registry,
    audit: failingAudit,
  });
  const enumFailed = await enumFailService.list({
    projectKey: PROJECT_A,
    scope: { level: 'project', projectKey: PROJECT_A },
    client: { kind: 'mcp', pid: 41, name: 'enum-agent' },
  });
  assert.equal(enumFailed.ok, false);
  assert.equal(enumFailed.error.details.reason, 'enumeration-errors');
  assert.equal(failingAudit.records.length, 1);
  assert.equal(failingAudit.records[0].outcome, 'failed');
  assert.equal(failingAudit.records[0].details.event, 'rejected');
  assert.equal(failingAudit.records[0].details.reason, 'enumeration-errors');
  for (const row of [...rejecting.audit.records, ...failingAudit.records]) {
    for (const key of Object.keys(row.details)) {
      assert.ok(['event', 'generation', 'benchCount', 'candidateCount', 'reason'].includes(key), `unexpected audit detail ${key}`);
    }
  }
  assert.equal(JSON.stringify(failingAudit.records).includes('SECRET_'), false);
  assert.equal(JSON.stringify(enumFailed).includes('SECRET_'), false);
});

test('bench_resolve uses only current-project bindings and emits reusable target references', async () => {
  const s = setup();
  const resolve = (args) => s.service.resolve({ projectKey: PROJECT_A, args });
  const result = await resolve({});
  assert.deepEqual(result, { ok: true, value: {
    benchId: s.benchA.benchId, bindingRevision: 0, role: 'target',
    profileRef: 'esp32s3', deviceRef: s.benchA.targetId, probeRef: `probe-ref-${MAC_A}`,
  } });
  assert.equal(parseTargetDeviceRef(result.value.deviceRef).mac, MAC_A);
  assert.equal((await resolve({ role: 'probe' })).value.probeRef, result.value.probeRef);
  assert.equal((await resolve({ role: 'serial' })).value.probeRef, undefined);
  assert.equal((await resolve({ role: 'logic' })).error.code, 'bench/offline');
  assert.equal((await resolve({ benchId: s.benchB.benchId })).error.code, 'bench/not-found');
  assert.equal(s.enumerationCalls, 1);
  assert.equal(s.audit.records.length, 5);
  for (const row of s.audit.records) {
    assert.equal(row.action, 'bench.resolve');
    assert.equal(JSON.stringify(row).includes(MAC_A), false);
  }
});

test('bench_resolve passes a confirmed STM32 UID to the existing debug parser', async () => {
  const record = makeBench();
  record.profileRef = 'stm32u5a5';
  record.targetId = 'stm32u5a5:aa11223344556677889900ff';
  record.benchId = deriveBenchId({ ...record, roles: ['serial'], verified: true }).benchId;
  const s = setup({ projects: { [PROJECT_A]: { [record.benchId]: record } } });
  const result = await s.service.resolve({ projectKey: PROJECT_A });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.value.deviceRef, record.targetId);
  assert.equal(parseTargetDeviceRef(result.value.deviceRef, STM32U5A5_TARGET_PROFILE).serial, 'AA11223344556677889900FF');
});

test('bench_resolve never picks among multiple records even when only one is online', async () => {
  const a = makeBench();
  const b = makeBench({ mac: MAC_B, serial: 'OFFLINE', alias: 'other' });
  const s = setup({ projects: { [PROJECT_A]: { [a.benchId]: a, [b.benchId]: b } } });
  const resolve = (args) => s.service.resolve({ projectKey: PROJECT_A, args });
  assert.equal((await resolve({})).error.code, 'bench/device-ambiguous');
  assert.equal((await resolve({ benchId: a.benchId })).value.deviceRef, a.targetId);
  assert.equal((await resolve({ benchId: b.benchId })).error.code, 'bench/offline');
});

test('bench_resolve fails closed on ambiguous observations, offline, empty and invalid requests', async () => {
  const directory = baseDirectory();
  directory.interfaces[0].ambiguous = true;
  for (const [options, code] of [
    [{ directory }, 'bench/device-ambiguous'],
    [{ directory: { interfaces: [] } }, 'bench/offline'],
    [{ projects: {} }, 'bench/not-found'],
  ]) {
    const s = setup(options);
    assert.equal((await s.service.resolve({ projectKey: PROJECT_A })).error.code, code);
  }
  const s = setup();
  for (const args of [null, [], { project: PROJECT_B }, { role: 'rtt' }, { benchId: null }, { deviceRef: 'forged' }, { role: [] }]) {
    assert.equal((await s.service.resolve({ projectKey: PROJECT_A, args })).error.code, 'tool/invalid-arguments');
  }
  assert.equal(s.enumerationCalls, 0);
});

test('bench_resolve rejects a replaced snapshot and inconsistent target references', async () => {
  const s = setup();
  const record = structuredClone(s.benchA);
  const registry = {
    async list() { return { ok: true, benches: [record] }; },
  };
  const service = createBenchListService({ discovery: s.discovery, registry, now: s.clock.now });
  const resolve = () => service.resolve({ projectKey: PROJECT_A });
  record.bindings[0].deviceRef = `esp32s3:${MAC_B}`;
  assert.equal((await resolve()).error.code, 'bench/identity-mismatch');
  delete record.bindings[0].deviceRef;
  registry.list = async () => {
    await s.discovery.refresh();
    return { ok: true, benches: [record] };
  };
  assert.equal((await resolve()).error.details.reason, 'stale-observation');
  const cancelled = await service.resolve({ projectKey: PROJECT_A, signal: AbortSignal.abort() });
  assert.equal(cancelled.error.details.reason, 'cancelled');
});

test('bench_resolve rejects hidden, inherited and accessor selectors before discovery', async () => {
  const s = setup();
  let reads = 0;
  for (const args of [
    Object.create({ role: 'rtt' }), Object.create({ role: 'debug' }),
    Object.create({ benchId: s.benchA.benchId }),
    Object.defineProperty({}, 'role', { value: 'rtt' }),
    Object.defineProperty({}, 'benchId', { value: s.benchA.benchId }),
    { get role() { return ++reads === 1 ? 'target' : 'rtt'; } },
    { get benchId() { reads += 1; return s.benchA.benchId; } },
    { set role(value) { reads += 1; } },
    { [Symbol('selector')]: true },
  ]) {
    const result = await s.service.resolve({ projectKey: PROJECT_A, args });
    assert.equal(result.error.code, 'tool/invalid-arguments');
  }
  assert.equal(reads, 0);
  assert.equal(s.enumerationCalls, 0);
});

test('bench_resolve retains the validated selectors across async inventory reads', async () => {
  const a = makeBench();
  const b = makeBench({ mac: MAC_B, serial: 'OFFLINE', alias: 'other' });
  const s = setup({ projects: { [PROJECT_A]: { [a.benchId]: a, [b.benchId]: b } } });
  const args = Object.create(null);
  args.project = ` ${PROJECT_A} `;
  const pending = s.service.resolve({ projectKey: PROJECT_A, args });
  args.benchId = a.benchId;
  args.role = 'debug';
  assert.equal((await pending).error.details.reason, 'multiple-benches');
  let polluted;
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'benchId');
  try {
    Object.defineProperty(Object.prototype, 'benchId', { configurable: true, value: a.benchId });
    polluted = parseBenchResolveArguments({}, PROJECT_A);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, 'benchId', previous);
    else delete Object.prototype.benchId;
  }
  assert.equal(polluted.ok, true);
  assert.equal(Object.getPrototypeOf(polluted.value), null);
  assert.equal(polluted.value.benchId, undefined);
  delete args.role;
  assert.equal((await s.service.resolve({ projectKey: PROJECT_A, args })).value.benchId, a.benchId);
});

test('bench_resolve rechecks refreshed observations against the caller clock', async () => {
  const s = setup();
  const now = s.clock.now() + s.discovery.staleAfterMs + 1;
  const result = await s.service.resolve({ projectKey: PROJECT_A, now });
  assert.equal(s.discovery.isStale(), false);
  assert.equal(s.discovery.isStale(now), true);
  assert.equal(result.error.code, 'bench/discovery-unavailable');
  assert.equal(result.error.details.reason, 'stale-observation');
});

test('fresh commit scan waits out a pre-existing refresh and re-enumerates', async () => {
  const pending = Promise.withResolvers();
  let scans = 0;
  const discovery = createBenchDiscovery({
    readDeviceDirectory: async () => ++scans === 1 ? pending.promise : [],
  });
  const background = discovery.refresh();
  const commit = discovery.refresh({ fresh: true });
  pending.resolve([{ role: 'serial', online: true }]);
  assert.equal((await background).snapshot.records.length, 1);
  assert.equal((await commit).snapshot.records.length, 0);
  assert.equal(scans, 2);
});
