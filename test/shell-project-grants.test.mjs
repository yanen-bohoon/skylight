import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellProjectGrants } from '../host/shell-project-grants.js';
import { createBenchRegistry } from '../host/bench-registry.js';
import { createFakeFileSystem, makeBench, hostEvidenceFor } from './bench-registry-harness.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shell-grants-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const folder = join(dir, 'workspace');
  mkdirSync(folder);
  const connection = {};
  const controller = new AbortController();
  const scope = { generation: 7, signal: controller.signal, projectKey: 'alpha' };
  const session = Object.freeze({ ...scope, folder, pid: 42, actor: 'human', kind: 'shell' });
  const state = { live: true, projects: Object.freeze([{ key: 'alpha', folders: [dir] }]) };
  state.admission = Object.freeze({
    session, hostCreated: true,
    isCurrent: () => state.live,
  });
  const options = {
    connection,
    registeredProjects: () => state.projects,
  };
  function request(action = 'bench.list', operation, extra = {}) {
    const selector = Object.freeze({ action, operation });
    const launch = state.admission;
    const proof = Object.freeze({ connection, session: launch.session, selector });
    const admission = Object.freeze({ ...launch, request: proof });
    const authenticatedRequest = peer => peer === connection && state.admission === launch ? admission : null;
    const replay = overrides => createShellProjectGrants({ ...options, selector, authenticatedRequest, ...extra, ...overrides });
    const gate = replay();
    const context = Object.freeze({ ...scope, ...selector });
    return {
      gate, context, replay, admission,
      check: () => gate.hasAccess(session, context),
      write: () => gate.hasWriteAccess(session, context),
      commit: start => gate.commit(connection, context, start),
    };
  }
  return { connection, session, controller, state, request, folder, dir };
}

test('one private connection, immutable generation and exact request context, one commit', t => {
  const { connection, session, request } = fixture(t);
  const { gate, context, check, commit } = request();
  assert.equal(gate.authenticatedShell(connection), session);
  assert.equal(gate.authenticatedShell({}), null);
  assert.equal(commit(assert.fail), false);
  assert.equal(gate.hasAccess(Object.freeze({ ...session }), context), false);
  for (const changes of [{ generation: 8 }, { projectKey: 'beta' }, { signal: new AbortController().signal }]) {
    assert.equal(gate.hasAccess(session, Object.freeze({ ...context, ...changes })), false);
  }
  assert.equal(check(), true);
  assert.equal(check(), true);
  assert.equal(gate.hasAccess(session, Object.freeze({ ...context })), false);
  assert.equal(gate.commit({}, context, assert.fail), false);
  assert.equal(gate.commit(connection, Object.freeze({ ...context }), assert.fail), false);
  assert.equal(commit(() => {
    assert.equal(commit(assert.fail), false);
    return 'started';
  }), 'started');
  assert.equal(check(), true);
  assert.equal(commit(assert.fail), false);
});

test('Host selects one concrete operation, with separate first bind and unbind permissions', t => {
  const { session, request } = fixture(t);
  for (const action of ['bench.list', 'bench.resolve', 'bench.identify']) {
    const r = request(action);
    assert.equal(r.check(), true);
    assert.equal(r.write(), false);
    assert.equal(r.gate.hasWriteAccess(session, Object.freeze({ ...r.context, action: 'bench.bind' })), false);
  }
  for (const action of ['bench.bind', 'bench.unbind']) {
    const r = request(action);
    const other = action === 'bench.bind' ? 'bench.unbind' : 'bench.bind';
    assert.equal(r.gate.hasWriteAccess(session, Object.freeze({ ...r.context, action: other })), false);
    assert.equal(r.check(), false);
    assert.equal(r.write(), true);
    assert.equal(r.commit(() => true), true);
  }
  for (const [action, operation] of [['logic.session', 'list'], ['logic.session', 'open'],
    ['logic.capture', 'start_stream'], ['logic.read', 'samples'], ['logic.edges', 'measure']]) {
    const r = request(action, operation);
    const other = operation === 'open' ? 'list' : 'open';
    assert.equal(r.gate.hasAccess(session, Object.freeze({ ...r.context, operation: other })), false);
    assert.equal(r.check(), true);
  }
  assert.equal(request('logic.session').check(), false);
  assert.equal(request('logic.read', 'open').check(), false);
  assert.equal(request('bench.legacy').check(), false);
  assert.equal(request('bench.bind', 'list').write(), false);
});

test('no caller-selected identity, scope, root or fallback transport', t => {
  const { request, state, session } = fixture(t);
  const admission = state.admission;
  for (const extra of [{ authenticatedRequest: undefined }, { registeredProjects: undefined },
    { connection: { ...admission } }, { authenticatedRequest: async () => admission },
    { registeredProjects: () => { throw new Error('unavailable'); } },
    { selector: { action: 'bench.list', projectKey: 'alpha' } },
    { selector: { action: 'bench.list', root: true } }]) {
    assert.equal(request('bench.list', undefined, extra).check(), false);
  }
  for (const key of ['hostCreated']) {
    state.admission = Object.freeze({ ...admission, [key]: false });
    assert.equal(request().check(), false);
  }
  for (const changes of [{ kind: 'mcp' }, { actor: 'agent' }, { agent: 'cli' }, { root: true }, { token: 'root' }]) {
    state.admission = Object.freeze({ ...admission, session: Object.freeze({ ...session, ...changes }) });
    const { gate, context } = request();
    assert.equal(gate.hasAccess(state.admission.session, context), false);
  }
});

test('reject legacy, wrong key, ambiguous nested projects and unavailable directories', t => {
  const { state, request, dir, folder } = fixture(t);
  const row = state.projects[0];
  for (const rows of [[], [{ ...row, legacy: true }], [{ ...row, key: 'beta' }],
    [row, { key: 'beta', folders: [folder] }], [{ ...row, folders: [join(dir, 'missing')] }]]) {
    state.projects = Object.freeze(rows);
    assert.equal(request().check(), false);
  }
});

for (const [reason, invalidate] of [
  ['project switch', f => { f.state.admission = Object.freeze({ ...f.state.admission,
    session: Object.freeze({ ...f.session, generation: 8, projectKey: 'beta' }) }); }],
  ['project removal', f => { f.state.projects = Object.freeze([]); }],
  ['same-key re-registration', f => { f.state.projects = Object.freeze([...f.state.projects]); }],
  ['workspace replacement', f => { renameSync(f.folder, join(f.dir, 'old')); mkdirSync(f.folder); }],
  ['disconnect', f => { f.state.admission = null; }],
  ['revocation', f => { f.state.live = false; }],
  ['emergency stop', f => f.controller.abort()],
]) {
  test(reason + ' between preparation and commit blocks all side effects', async t => {
    const f = fixture(t);
    const read = f.request('logic.session', 'open');
    const write = f.request('bench.bind');
    assert.equal(read.check(), true);
    assert.equal(write.write(), true);
    await Promise.resolve().then(() => invalidate(f));
    assert.equal(read.commit(assert.fail), false);
    assert.equal(write.commit(assert.fail), false);
    f.state.live = true;
    assert.equal(read.check(), false);
    assert.equal(write.write(), false);
    assert.equal(write.replay().hasWriteAccess(f.session, write.context), false);
  });
}

test('one Host frame permits a single commit across competing gates, including reentry', async t => {
  const { request, session, connection } = fixture(t);
  const r = request('bench.bind');
  const gates = [r.gate, r.replay(), r.replay()];
  for (const gate of gates) assert.equal(gate.hasWriteAccess(session, r.context), true);
  let effects = 0;
  const results = await Promise.all(gates.map(async gate => {
    await Promise.resolve();
    return gate.commit(connection, r.context, () => {
      effects++;
      for (const other of gates) assert.equal(other.commit(connection, r.context, assert.fail), false);
      return true;
    });
  }));
  assert.equal(effects, 1);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(r.replay().hasWriteAccess(session, r.context), false);
  const next = request('bench.bind');
  assert.equal(next.write(), true);
  assert.equal(next.commit(() => true), true);
});

test('a new gate cannot rebase an admitted request onto a replacement registry snapshot', t => {
  const { request, state, session } = fixture(t);
  const r = request('bench.bind');
  assert.equal(r.write(), true);
  state.projects = Object.freeze([...state.projects]);
  assert.equal(r.replay().hasWriteAccess(session, r.context), false);
  assert.equal(r.commit(assert.fail), false);
});

test('the authenticated frame pins selector, connection and session before the first check', t => {
  const { session, request } = fixture(t);
  const r = request('bench.list');
  const bind = Object.freeze({ action: 'bench.bind' });
  const altered = r.replay({ selector: bind });
  assert.equal(altered.hasWriteAccess(session, Object.freeze({ ...r.context, ...bind })), false);
  const proof = r.admission.request;
  for (const bad of [undefined, { ...proof }, Object.freeze({ ...proof, connection: {} }),
    Object.freeze({ ...proof, session: Object.freeze({ ...session }) }), Object.freeze({ ...proof, selector: bind })]) {
    const admission = Object.freeze({ ...r.admission, request: bad });
    assert.equal(r.replay({ authenticatedRequest: () => admission }).hasAccess(session, r.context), false);
  }
  assert.equal(r.check(), true);
});

test('BenchRegistry final CAS veto after revocation leaves no committed file or revision', async t => {
  const { session, request, state } = fixture(t);
  const fs = createFakeFileSystem();
  const registry = createBenchRegistry({ path: '/virtual/benches.json', fs, platform: 'linux' });
  const projectKey = session.projectKey;
  const bench = makeBench({ projectKey });
  const args = { projectKey, expectedRevision: 0, bench, hostEvidence: hostEvidenceFor(bench) };
  const r = request('bench.bind');
  assert.equal(r.write(), true);
  let attempts = 0;
  const denied = await registry.put(args, async revision => {
    assert.equal(revision, 0);
    assert.equal(r.write(), true);
    state.live = false;
    return () => {
      attempts++;
      return r.commit(assert.fail);
    };
  });
  assert.equal(attempts, 1);
  assert.equal(denied.ok, false);
  assert.equal(fs.renames.length, 0);
  assert.equal(fs.files.size, 0);

  state.live = true;
  const next = request('bench.bind');
  assert.equal(next.write(), true);
  const accepted = await registry.put(args, async () => () => next.commit(() => true));
  assert.equal(accepted.ok, true);
  assert.equal(accepted.revision, 1);
  assert.equal(fs.renames.length, 1);
});

test('eight registered roots require one workspace and eight directory checks per grant pass', async t => {
  const { state, request, dir } = fixture(t);
  const roots = [dir];
  while (roots.length < 8) {
    const folder = join(dir, 'sibling-' + roots.length);
    mkdirSync(folder);
    roots.push(folder);
  }
  state.projects = Object.freeze([{ key: 'alpha', folders: roots }]);
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const stats = t.mock.method(fs, 'statSync');
  const paths = t.mock.method(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  try {
    const grant = request();
    assert.equal(grant.check(), true);
    assert.deepEqual([stats.mock.callCount(), paths.mock.callCount()], [18, 18]);
    assert.equal(grant.commit(() => true), true);
    assert.deepEqual([stats.mock.callCount(), paths.mock.callCount()], [27, 27]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
