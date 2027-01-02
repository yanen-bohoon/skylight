import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShellProjectGrants } from '../host/shell-project-grants.js';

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
  state.pipe = Object.freeze({
    session, hostCreated: true, privatePipe: true, sameUser: true, sameLoginSession: true,
    isCurrent: () => state.live,
  });
  const options = {
    connection, authenticatedPipe: peer => peer === connection ? state.pipe : null,
    registeredProjects: () => state.projects,
  };
  function request(action = 'bench.list', operation, extra = {}) {
    const selector = { action, operation };
    const gate = createShellProjectGrants({ ...options, selector, ...extra });
    const context = Object.freeze({ ...scope, ...selector });
    return {
      gate, context,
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
  const pipe = state.pipe;
  for (const extra of [{ authenticatedPipe: undefined }, { registeredProjects: undefined },
    { connection: { ...pipe } }, { authenticatedPipe: async () => pipe },
    { registeredProjects: () => { throw new Error('unavailable'); } },
    { selector: { action: 'bench.list', projectKey: 'alpha' } },
    { selector: { action: 'bench.list', root: true } }]) {
    assert.equal(request('bench.list', undefined, extra).check(), false);
  }
  for (const key of ['hostCreated', 'privatePipe', 'sameUser', 'sameLoginSession']) {
    state.pipe = Object.freeze({ ...pipe, [key]: false });
    assert.equal(request().check(), false);
  }
  for (const changes of [{ kind: 'mcp' }, { actor: 'agent' }, { agent: 'cli' }, { root: true }, { token: 'root' }]) {
    state.pipe = Object.freeze({ ...pipe, session: Object.freeze({ ...session, ...changes }) });
    const { gate, context } = request();
    assert.equal(gate.hasAccess(state.pipe.session, context), false);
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
  ['project switch', f => { f.state.pipe = Object.freeze({ ...f.state.pipe,
    session: Object.freeze({ ...f.session, generation: 8, projectKey: 'beta' }) }); }],
  ['project removal', f => { f.state.projects = Object.freeze([]); }],
  ['same-key re-registration', f => { f.state.projects = Object.freeze([...f.state.projects]); }],
  ['workspace replacement', f => { renameSync(f.folder, join(f.dir, 'old')); mkdirSync(f.folder); }],
  ['disconnect', f => { f.state.pipe = null; }],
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
  });
}
