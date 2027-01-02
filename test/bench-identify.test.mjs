import assert from 'node:assert/strict';
import test from 'node:test';
import { createBenchControl } from '../host/bench-control.js';
import { createBenchDiscovery, createBenchListService } from '../host/bench-discovery.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';
import { TOKEN_HEADER } from '../host/protocol.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { BENCH_AUDIT_ACTION_LIST, BENCH_IDENTIFY_AUDIT_ACTION, benchAuditAction } from '../host/bench-audit-actions.js';
import { HostAuditLog } from '../host/host-audit.js';
import { authorizeHostAction } from '../host/actions.js';
import { createBenchIdentifyAdapter, createBenchIdentifyService } from '../host/bench-identify.js';

const args = { project: 'project-a', candidateId: 'candidate-secret' };
const candidate = {
  ...args, online: true, profileRef: 'stm32u5a5', vid: '1209', pid: '0001', serial: 'ABC123',
  probeRef: 'winusb:1209:0001:ABC123',
};
const probe = {
  profileRef: 'stm32u5a5', probeRef: candidate.probeRef, physicalId: 'usb:1209:0001:ABC123', version: 'v0.12.0',
};
const uid = '0x12345678 0x1 0x9abcdef0';

function setup() {
  const controller = new AbortController();
  const ctx = { liveAuthorize: () => ({ scope: ctx.scope }), scope: { level: 'project', projectKey: args.project }, signal: controller.signal };
  const events = [];
  const audits = [];
  const grants = [];
  const tree = {
    version: probe.version,
    read(command) {
      events.push(command);
      return events.filter(e => typeof e === 'string' && e.startsWith('read_memory')).length === 1 ? '0x10000481' : uid;
    },
    killTree() { events.push('kill'); },
    exited: Promise.resolve(true),
  };
  const deps = {
    debugEnabled: () => true,
    authorize: (_, request) => { grants.push(request); return { ok: true }; },
    resolveCandidate: () => candidate,
    audit: { recordBestEffort(entry) { audits.push(entry); events.push(entry.details.reason); return true; } },
    reserve(plan) {
      events.push(['reserve', plan]);
      return { release() { events.push('release'); } };
    },
    backend: {
      version: probe.version, zeroSideEffectVerified: true,
      start(plan) { events.push(['start', plan]); return tree; },
    },
  };
  const run = (input = args) => createBenchIdentifyAdapter(deps)(input, ctx);
  return { controller, ctx, events, audits, grants, tree, deps, run };
}

test('only reads chip and UID on the reserved probe and redacts audits', async () => {
  const { run, events, grants, audits } = setup();
  assert.deepEqual(await run({ ...args, profileRef: candidate.profileRef, probeRef: candidate.probeRef }), {
    ok: true, value: { targetId: 'stm32u5a5:12345678000000019abcdef0', profileRef: 'stm32u5a5', verified: true },
  });
  assert.deepEqual(events, [
    'probe-read-authorized', ['reserve', probe], ['start', probe],
    'read_memory 0xe0044000 32 1', 'read_memory 0x0bfa0700 32 3', 'kill', 'identified', 'release',
  ]);
  assert.ok(grants.length >= 5);
  for (const request of grants) assert.deepEqual(request, { action: 'probe', impacts: ['read'], deviceId: probe.probeRef });
  assert.ok(audits.every(entry => entry.action === 'bench.identify'));
  assert.doesNotMatch(JSON.stringify(audits), /ABC123|12345678|candidate-secret|read_memory/u);
});

test('schema, scope, probe and trusted preconditions fail before launch', async () => {
  for (const [change, input, reason] of [
    [() => {}, { ...args, tcl: 'reset halt' }, 'invalid-arguments'],
    [() => {}, { ...args, project: 'project-b' }, 'scope-mismatch'],
    [() => {}, { ...args, probeRef: 'other' }, 'candidate-unverified'],
    [() => {}, { ...args, profileRef: 'esp32s3' }, 'candidate-unverified'],
    [d => { d.resolveCandidate = () => ({ ...candidate, serial: 'x;halt' }); }, args, 'candidate-unverified'],
    [d => { d.debugEnabled = () => false; }, args, 'debug-disabled'],
    [d => { d.authorize = () => ({ ok: false }); }, args, 'probe-read-denied'],
    [d => { d.audit.recordBestEffort = () => false; }, args, 'audit-unavailable'],
    [d => { d.reserve = () => null; }, args, 'probe-busy'],
    [d => { delete d.backend; }, args, 'backend-unverified'],
    [d => { d.backend.version += '-custom'; }, args, 'backend-unverified'],
    [d => { d.backend.zeroSideEffectVerified = false; }, args, 'backend-unverified'],
  ]) {
    const { deps, run, events } = setup();
    change(deps);
    const { error } = await run(input);
    assert.equal(error.details.reason, reason);
    if (reason === 'backend-unverified') {
      assert.equal(error.code, 'bench/target-unverified');
      assert.equal(error.details.manualConfirmationRequired, true);
    }
    assert.ok(!events.some(e => e[0] === 'start'));
  }
});

test('rechecks live permission after reservation before starting', async () => {
  const { deps, run, events } = setup();
  const reserve = deps.reserve;
  let allowed = true;
  deps.authorize = () => ({ ok: allowed });
  deps.reserve = plan => { allowed = false; return reserve(plan); };
  assert.equal((await run()).error.details.reason, 'probe-read-denied');
  assert.deepEqual(events, ['probe-read-authorized', ['reserve', probe], 'release', 'probe-read-denied']);
});

for (const cause of ['revoked', 'cancelled', 'timeout']) {
  test(`${cause} interrupts a hung read, waits for tree exit, and suppresses late reads`, async () => {
    const { controller, deps, run, tree, events } = setup();
    const killed = Promise.withResolvers();
    const exit = Promise.withResolvers();
    const read = Promise.withResolvers();
    let live = true;
    deps.authorize = () => ({ ok: live });
    if (cause === 'timeout') deps.timeoutMs = 50;
    tree.read = command => {
      events.push(command);
      if (cause === 'revoked') live = false;
      if (cause === 'cancelled') controller.abort();
      return read.promise;
    };
    tree.killTree = () => killed.resolve();
    tree.exited = exit.promise;
    const result = run();
    await killed.promise;
    assert.ok(!events.includes('release'));
    exit.resolve(true);
    assert.equal((await result).error.details.reason, cause === 'revoked' ? 'probe-read-denied' : cause);
    read.resolve('0x481');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.filter(e => e === 'release').length, 1);
    assert.ok(!events.includes('read_memory 0x0bfa0700 32 3'));
  });
}

test('unconfirmed exit holds reservation even when kill fails', async () => {
  const { tree, run, events, deps } = setup();
  deps.timeoutMs = 30;
  tree.killTree = () => { throw new Error('sensitive'); };
  const exit = Promise.withResolvers();
  tree.exited = exit.promise;
  assert.equal((await run()).error.details.reason, 'tree-exit-unconfirmed');
  assert.ok(!events.includes('release'));
  exit.resolve(true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.at(-1), 'release');
});

test('runtime version, chip and exact word count are required', async () => {
  for (const [version, chip, raw, expectedReads] of [
    ['v0.12.0-extra', '0x481', uid, 0],
    [probe.version, '0x482', uid, 1],
    [probe.version, '0x481', uid + ' 0x0', 2],
    [probe.version, '0x481', '0x0 0x0 0x0', 2],
  ]) {
    const { run, tree, events } = setup();
    let reads = 0;
    tree.version = version;
    tree.read = () => ++reads === 1 ? chip : raw;
    assert.equal((await run()).error.code, 'bench/target-unverified');
    assert.equal(reads, expectedReads);
    assert.deepEqual(events.slice(-3, -1), ['kill', 'release']);
  }
});

test('Host token revocation between chip and UID prevents the second read', async () => {
  const { ctx, deps, tree, events, run } = setup();
  deps.authorize = authorizeHostAction;
  ctx.controlAuthorizer = { authorize: () => ({ ok: true }) };
  tree.read = command => {
    events.push(command);
    ctx.liveAuthorize = () => null;
    return '0x481';
  };
  assert.equal((await run()).error.details.reason, 'probe-read-denied');
  assert.deepEqual(events.slice(-4), ['read_memory 0xe0044000 32 1', 'kill', 'release', 'probe-read-denied']);
});

test('a refused launch releases its lease and redacts the error', async () => {
  const { deps, events, run, audits } = setup();
  deps.backend.start = () => { throw new Error('secret path'); };
  const result = await run();
  assert.equal(result.error.details.reason, 'backend-failed');
  assert.deepEqual(events.slice(-2), ['release', 'backend-failed']);
  assert.doesNotMatch(JSON.stringify({ result, audits }), /secret/u);
});

test('null and undefined launch handles release the unused reservation exactly once', async () => {
  for (const handle of [null, undefined]) {
    const { deps, run, events } = setup();
    deps.backend.start = () => handle;
    assert.equal((await run()).error.details.reason, 'backend-failed');
    assert.deepEqual(events, ['probe-read-authorized', ['reserve', probe], 'release', 'backend-failed']);
  }
});

test('successful reads retain the reservation until the entire tree exits', async () => {
  const { tree, events, run } = setup();
  const exit = Promise.withResolvers();
  const killed = Promise.withResolvers();
  tree.killTree = () => killed.resolve();
  tree.exited = exit.promise;
  const result = run();
  await killed.promise;
  assert.ok(!events.includes('release'));
  exit.resolve(true);
  assert.equal((await result).ok, true);
  assert.equal(events.filter(event => event === 'release').length, 1);
});

test('revocation or cancellation during pre-audit prevents even a busy reservation', async () => {
  for (const cancel of [false, true]) {
    const { deps, run, controller } = setup();
    let live = true;
    let reservations = 0;
    deps.authorize = () => ({ ok: live });
    deps.audit.recordBestEffort = async () => {
      if (cancel) controller.abort();
      else live = false;
      return true;
    };
    deps.reserve = () => { reservations++; return null; };
    assert.equal((await run()).error.code, cancel ? 'operation/cancelled' : 'permission_denied');
    assert.equal(reservations, 0);
  }
});

test('HostAuditLog accepts identify and records scope and validation codes without disclosing identity', async () => {
  const { deps, ctx, run } = setup();
  let document;
  deps.audit = new HostAuditLog({ documentStore: {
    read: () => structuredClone(document),
    write: value => { document = structuredClone(value); },
  } });
  assert.equal((await run()).ok, true);
  assert.equal((await run({ ...args, project: 'other' })).error.code, 'bench/scope-required');
  ctx.scope = { level: 'global' };
  assert.equal((await run()).error.code, 'bench/scope-required');
  delete ctx.scope;
  assert.equal((await run({ project: args.project })).error.code, 'tool/invalid-arguments');
  assert.equal((await run({})).error.code, 'tool/invalid-arguments');
  assert.deepEqual(document.entries.map(row => row.code), [
    null, null, 'bench/scope-required', 'bench/scope-required', 'tool/invalid-arguments',
  ]);
  assert.ok(document.entries.every(row => row.action === 'bench.identify' && row.project === args.project));
  assert.doesNotMatch(JSON.stringify(document), /ABC123|12345678|candidate-secret|read_memory/u);
});

test('ambiguous and non-allowlisted probes cannot reserve', async () => {
  for (const fields of [{ ambiguous: true }, { vid: 'FFFF', probeRef: 'winusb:FFFF:0001:ABC123' }]) {
    const { deps, run, events } = setup();
    deps.resolveCandidate = () => ({ ...candidate, ...fields });
    assert.equal((await run()).error.details.reason, 'candidate-unverified');
    assert.deepEqual(events, ['candidate-unverified']);
  }
});

test('identify keeps lowercase USB aliases locked through confirmed tree exit', async () => {
  const { deps, tree, run } = setup();
  assert.equal(benchAuditAction('bench_identify'), BENCH_IDENTIFY_AUDIT_ACTION);
  assert.equal(BENCH_AUDIT_ACTION_LIST.filter(a => a === BENCH_IDENTIFY_AUDIT_ACTION).length, 1);
  const serial = 'abc123';
  const lock = new PhysicalPortLock();
  const inventory = createBenchDiscovery({
    readDeviceDirectory: async () => [{
      role: 'serial', online: true, clues: { probeRef: candidate.probeRef, comPort: 'COM7' },
      evidence: { kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial },
    }],
  });
  await inventory.refresh();
  assert.equal(inventory.snapshot().records[0].clues.probeRef, candidate.probeRef);
  deps.resolveCandidate = () => ({ ...candidate, serial });
  deps.reserve = createBenchControl({ inventory, physicalPortLock: lock, occupied: () => false }).reserve;
  const exited = Promise.withResolvers();
  const killed = Promise.withResolvers();
  tree.exited = exited.promise;
  tree.killTree = () => killed.resolve();
  const pending = run();
  await Promise.race([killed.promise, pending.then(result => assert.fail(JSON.stringify(result)))]);
  const keys = ['id:abc123', 'path:COM7', 'probeRef:' + candidate.probeRef];
  for (const key of keys) assert.equal(lock.acquire([key], { ownerId: 'competitor' }), null, key);
  exited.resolve(true);
  assert.equal((await pending).ok, true);
  const token = lock.acquire(keys, { ownerId: 'competitor' });
  assert.ok(token);
  lock.release('competitor', token);
});

async function connected({ backend, change, publish, extra = [], occupied = false } = {}) {
  const fixture = setup();
  const { deps, ctx } = fixture;
  const lock = new PhysicalPortLock();
  const published = [];
  const raw = {
    role: 'probe', online: true,
    clues: { probeRef: candidate.probeRef, profileRef: candidate.profileRef },
    evidence: { kind: 'usb-serial', identitySource: 'usb-descriptor-serial',
      serial: candidate.serial, vid: candidate.vid, pid: candidate.pid },
  };
  change?.(raw);
  const discovery = createBenchDiscovery({ readDeviceDirectory: async () => [raw, ...extra] });
  const registry = {
    list: () => ({ ok: true, benches: [] }),
    ownershipQuery: (_, { stableDeviceIds }) => ({ ok: true,
      stableDeviceIds: { [stableDeviceIds[0]]: occupied ? 'other-project' : 'free' } }),
  };
  const inventory = createBenchListService({ discovery, registry, audit: deps.audit });
  const control = createBenchControl({ inventory, physicalPortLock: lock, occupied: () => false });
  const bench = createBenchIdentifyService({
    control, debugEnabled: deps.debugEnabled, audit: deps.audit,
    authorizeHostAction, controlAuthorizer: { authorize: deps.authorize },
    backend: backend === undefined ? deps.backend : backend,
    publishEvidence(entry) {
      assert.equal(lock.acquire(['probeRef:' + candidate.probeRef], { ownerId: 'other' }), null);
      if (publish && !publish(entry)) return false;
      published.push(entry);
      return true;
    },
  });
  const selector = async project => {
    const listed = await bench.list({ projectKey: project, scope: { level: 'project', projectKey: project } });
    return { project, candidateId: listed.value.candidates[0].candidateId };
  };
  const input = await selector(args.project);
  const identify = (inputArgs = input) => bench.identify({ ...ctx, projectKey: args.project, args: inputArgs });
  return { ...fixture, input, selector, bench, published, identify, lock };
}

test('project candidate lookup rejects foreign IDs, unavailable observations and untrusted backends', async () => {
  for (const options of [
    { backend: null }, { occupied: true }, { change: raw => { raw.ambiguous = true; } },
    { change: raw => { raw.clues.probeRef = 'winusb:1209:0001:OTHER'; } },
    { change: raw => { raw.online = false; } }, { change: raw => { raw.clues.profileRef = 'esp32s3'; } },
    { foreign: true },
  ]) {
    const { identify, events, published, selector, input } = await connected(options);
    if (options.foreign) input.candidateId = (await selector('project-b')).candidateId;
    const result = await identify();
    assert.equal(result.error.code, 'bench/target-unverified');
    assert.equal(result.error.details.reason, options.backend === null ? 'backend-unverified' : 'candidate-unverified');
    assert.equal(events.some(event => event[0] === 'start'), false);
    assert.deepEqual(published, []);
  }
});

test('stale snapshot, revoked access, failed audit or refused evidence cannot return identity', async () => {
  for (const cause of ['stale', 'revoked', 'audit', 'refused']) {
    const { bench, deps, ctx, published, identify, lock } = await connected({ publish: () => cause !== 'refused' });
    deps.audit.recordBestEffort = async entry => {
      if (entry.details.reason === 'identified') {
        if (cause === 'stale') await bench.refresh();
        if (cause === 'revoked') ctx.scope.level = 'global';
        if (cause === 'audit') return false;
      }
      return true;
    };
    const result = await identify();
    assert.equal(result.ok, false, cause);
    assert.deepEqual(published, []);
    assert.ok(lock.acquire(['probeRef:' + candidate.probeRef], { ownerId: 'other' }));
  }
});

test('MCP identify requires project scope and returns evidence under the shared reservation', async t => {
  const { bench, published, input, deps } = await connected({ change(raw) {
    delete raw.clues.profileRef;
    raw.evidence.kind = 'pnp-serial';
    raw.evidence.identitySource = 'pnp-serial-verified';
  } });
  deps.backend.profileRef = candidate.profileRef;
  const rootToken = Buffer.alloc(32, 7).toString('base64url');
  const clientRegistry = new ClientRegistry({ rootToken });
  const { token } = clientRegistry.register({ kind: 'mcp', projectKey: args.project, pid: 777, agent: 'test' });
  const server = createHostServer({ bench, clientRegistry, deploymentPolicy: { benchResolve: true } });
  const port = await server.listen();
  t.after(() => server.close());
  async function call(auth, params) {
    const response = await fetch('http://127.0.0.1:' + port + '/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', [TOKEN_HEADER]: auth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'bench_identify', arguments: params } }),
    });
    const body = await response.json();
    assert.ok(body.result, JSON.stringify(body));
    return JSON.parse(body.result.content[0].text);
  }
  assert.equal((await call(token, { ...input, project: 'project-b' })).error.code, 'session/scope-required');
  assert.equal((await call(rootToken, input)).error.code, 'bench/scope-required');
  const result = await call(token, { ...input, project: '  ' + input.project + '  ' });
  assert.deepEqual(result, { ok: true, verified: true, profileRef: candidate.profileRef,
    targetId: 'stm32u5a5:12345678000000019abcdef0' });
  assert.deepEqual(published, [{
    projectKey: args.project, candidateId: input.candidateId, observation: bench.snapshot().records[0],
    verified: true, profileRef: result.profileRef, targetId: result.targetId, probeRef: candidate.probeRef,
  }]);
  assert.equal(published[0].observation.clues.probeRef, candidate.probeRef);
  assert.doesNotMatch(JSON.stringify(result), /ABC123|candidate-/u);
});

test('a second container with the same USB selector and no probeRef vetoes launch and publication', async () => {
  for (const reverse of [false, true]) {
    const usb = { kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'abc123',
      vid: '1209', pid: '0001', containerId: '11111111-1111-4111-8111-111111111111' };
    const pnp = { ...usb, kind: 'pnp-serial', identitySource: 'pnp-serial-verified', serial: 'ABC123',
      containerId: '22222222-2222-4222-8222-222222222222' };
    const { identify, bench, events, published } = await connected({
      change: raw => { raw.evidence = reverse ? pnp : usb; },
      extra: [{ role: 'probe', online: true, evidence: reverse ? usb : pnp }],
    });
    const rows = (await bench.list({ projectKey: args.project })).value.candidates;
    const chosen = rows.find(r => r.stableDeviceId === bench.snapshot().records[0].stableDeviceId);
    assert.ok(chosen.available);
    const result = await identify({ ...args, candidateId: chosen.candidateId });
    assert.equal(result.error.details.reason, 'candidate-unverified');
    assert.equal(events.some(e => e[0] === 'start'), false);
    assert.deepEqual(published, []);
  }
});

test('standalone adapter rechecks live grants after final audit', async () => {
  const { deps, ctx, run } = setup();
  deps.authorize = authorizeHostAction;
  ctx.controlAuthorizer = { authorize: () => ({ ok: true }) };
  deps.audit.recordBestEffort = entry => {
    if (entry.details.reason === 'identified') ctx.liveAuthorize = () => null;
    return true;
  };
  assert.equal((await run()).error.details.reason, 'probe-read-denied');
});

test('confirmed exit bounds final audit and releases once without late publication', { timeout: 3000 }, async () => {
  for (const abort of [true, false]) {
    const { deps, run, events, controller } = setup();
    const stalled = Promise.withResolvers();
    const reached = Promise.withResolvers();
    deps.timeoutMs = abort ? 1000 : 30;
    deps.publishEvidence = () => events.push('published');
    deps.audit.recordBestEffort = entry => {
      if (entry.details.reason !== 'identified') return true;
      reached.resolve();
      return stalled.promise;
    };
    const pending = run();
    await reached.promise;
    assert.ok(events.includes('kill') && !events.includes('release'));
    if (abort) controller.abort();
    assert.equal((await pending).error.details.reason, abort ? 'cancelled' : 'audit-unavailable');
    stalled.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.filter(e => e === 'release').length, 1);
    assert.ok(!events.includes('published'));
  }
});

test('stalled pre-audit is bounded and cancellation never reserves, starts or publishes', { timeout: 3000 }, async () => {
  for (const mode of ['deadline', 'abort', 'poll']) {
    const { deps, controller, ctx, run, events, audits } = setup();
    const stalled = Promise.withResolvers();
    const entered = Promise.withResolvers();
    deps.timeoutMs = mode === 'deadline' ? 40 : 2000;
    let cancelled = false;
    ctx.cancelRequested = () => cancelled;
    deps.publishEvidence = () => events.push('published');
    deps.audit.recordBestEffort = entry => {
      audits.push(entry);
      entered.resolve();
      return stalled.promise;
    };
    const pending = run();
    await entered.promise;
    if (mode === 'abort') controller.abort();
    if (mode === 'poll') cancelled = true;
    const result = await Promise.race([pending, new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('pre-audit did not stop')), 700);
      pending.finally(() => clearTimeout(timer));
    })]);
    assert.equal(result.error.details.reason, mode === 'deadline' ? 'audit-unavailable' : 'cancelled');
    assert.equal(audits.at(-1).outcome, 'failed');
    assert.equal(audits.at(-1).code, result.error.code);
    stalled.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, []);
  }
});

test('failed post-audit decisions append the actual terminal outcome after releasing the probe', async () => {
  for (const reason of ['probe-read-denied', 'cancelled', 'evidence-rejected']) {
    const { deps, controller, run, events, audits } = setup();
    let live = true;
    deps.authorize = () => ({ ok: live });
    deps.audit.recordBestEffort = entry => {
      audits.push(entry);
      events.push(entry.details.reason);
      if (entry.details.reason === 'identified') {
        if (reason === 'probe-read-denied') live = false;
        if (reason === 'cancelled') controller.abort();
      }
      return true;
    };
    deps.publishEvidence = () => { events.push('publish-attempt'); return false; };
    const result = await run();
    assert.equal(result.error.details.reason, reason);
    assert.equal(events.includes('publish-attempt'), reason === 'evidence-rejected');
    assert.deepEqual(events.slice(-2), ['release', reason]);
    assert.equal(audits.at(-1).outcome, 'failed');
    assert.equal(audits.at(-1).code, result.error.code);
    assert.equal(audits.at(-1).details.reason, reason);
    assert.doesNotMatch(JSON.stringify(audits), /ABC123|12345678|candidate-secret/u);
  }
});
