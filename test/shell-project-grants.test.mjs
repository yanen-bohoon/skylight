import test from 'node:test';
import assert from 'node:assert/strict';
import { ProjectRegistry } from '../host/project-registry.js';
import { createShellProjectGrants } from '../host/shell-project-grants.js';

function fixture(action = 'bench.list', operation, projectKey = 'alpha') {
  const controller = new AbortController();
  const scope = { generation: 7, projectKey, signal: controller.signal };
  const session = Object.freeze({ ...scope, kind: 'shell', actor: 'human', pid: 42 });
  const context = Object.freeze({ ...scope, action, operation });
  const grant = {
    actor: 'human', principalId: 'alice', projectKey, generation: 7,
    action, operation, revoked: false, expiresAt: 200,
  };
  const human = { session, actor: 'human', principalId: 'alice', grants: [grant] };
  const state = { human, projects: [{ key: projectKey }], time: 100 };
  const sources = {
    currentHuman: () => state.human,
    registeredProjects: () => state.projects,
    now: () => state.time,
  };
  const { hasAccess, hasWriteAccess } = createShellProjectGrants(sources);
  return {
    controller, session, context, grant, human, state, sources, hasAccess,
    read: changes => hasAccess(session, { ...context, ...changes }),
    write: changes => hasWriteAccess(session, { ...context, ...changes }),
  };
}

test('only explicitly granted persisted projects survive the live registry intersection', async () => {
  let document;
  const registry = new ProjectRegistry({
    documentStore: { read: async () => document, write: async value => { document = value; } },
    legacyKeys: async () => ['old'],
  });
  const { key } = await registry.create({ name: 'Alpha', folders: ['/work/alpha'] });
  const f = fixture('bench.list', undefined, key);
  const legacy = fixture('bench.list', undefined, 'old');
  legacy.state.projects = f.state.projects = await registry.list();
  assert.equal(f.read(), true);
  assert.equal(legacy.read(), false);
  await registry.delete(key);
  f.state.projects = await registry.list();
  assert.equal(f.read(), false);
});

test('missing, failed or asynchronous Host sources deny even with request claims', () => {
  const { session, context, sources, human } = fixture();
  const unavailable = () => { throw new Error('offline'); };
  for (const source of [{}, { currentHuman: undefined }, { registeredProjects: undefined },
    { currentHuman: unavailable }, { registeredProjects: unavailable },
    { currentHuman: async () => human }, { registeredProjects: async () => [{ key: 'alpha' }] },
    { now: () => NaN }]) {
    const gate = createShellProjectGrants(Object.keys(source).length ? { ...sources, ...source } : {});
    assert.equal(gate.hasAccess(session, { ...context, root: true, human }), false);
  }
});

test('only the exact live human session and its own grant count', () => {
  const { read, hasAccess, session, context, human, grant } = fixture();
  assert.equal(read(), true);
  assert.equal(hasAccess(Object.freeze({ ...session }), context), false);
  for (const override of [{ actor: 'agent' }, { agent: 'cli' }, { principalId: 'bob' },
    { projectKey: 'Alpha' }, { generation: 6 }, { action: '*' }, { revoked: undefined }]) {
    human.grants = [{ ...grant, ...override }];
    assert.equal(read(), false);
  }
  human.grants = [grant];
  human.actor = 'agent';
  assert.equal(read(), false);
  human.actor = 'human';
  human.session = Object.freeze({ ...session, generation: 8 });
  assert.equal(read(), false);
});

test('every decision rechecks generation, signal, expiry and revocation', () => {
  const { read, state, grant, controller } = fixture();
  assert.equal(read({ generation: 8 }), false);
  assert.equal(read({ signal: new AbortController().signal }), false);
  state.time = 199;
  assert.equal(read(), true);
  state.time = 200;
  assert.equal(read(), false);
  grant.expiresAt = 300;
  assert.equal(read(), true);
  grant.revoked = true;
  assert.equal(read(), false);
  grant.revoked = false;
  controller.abort();
  assert.equal(read(), false);
});

test('Logic requires the exact allowed operation and Bench rejects extra operations', () => {
  const { read } = fixture('logic.capture', 'config');
  assert.equal(read(), true);
  assert.equal(read({ operation: 'start_stream' }), false);
  assert.equal(read({ operation: undefined }), false);
  assert.equal(fixture('logic.capture', 'list').read(), false);
  assert.equal(fixture('bench.identify', 'config').read(), false);
  assert.equal(fixture('bench.legacy').read(), false);
  assert.equal(fixture('bench.resolve').read(), true);
});

test('first bind and unbind require separate live write grants without an existing binding', () => {
  for (const action of ['bench.bind', 'bench.unbind']) {
    const { grant, read, write } = fixture(action);
    assert.equal(write(), false);
    grant.impact = 'write';
    assert.equal(read(), false);
    assert.equal(write(), true);
    assert.equal(write({ action: action === 'bench.bind' ? 'bench.unbind' : 'bench.bind' }), false);
    assert.equal(write({ operation: 'list' }), false);
    grant.revoked = true;
    assert.equal(write(), false);
  }
  const list = fixture();
  list.grant.impact = 'write';
  assert.equal(list.write(), false);
});
