import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHANNEL_CARD_STATUSES,
  DISCOVERY_STATUSES,
  channelCardProblem,
} from '../host/bench-contract.js';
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
      },
      // Trusted, configured SSH candidate (identity evidence from Host issuer).
      {
        channel: 'ssh',
        role: 'ssh',
        evidence: sshEvidence(),
        clues: { ip: '192.168.50.10', hostname: 'trusted-host.local' },
        online: true,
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
  assert.deepEqual(Object.keys(s.service).sort(), ['discovery', 'list', 'refresh', 'snapshot', 'start', 'stop']);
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
