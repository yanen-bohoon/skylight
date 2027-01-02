import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ClientRegistry } from '../host/client-registry.js';
import { HostAuditLog } from '../host/host-audit.js';
import { ProjectRegistry } from '../host/project-registry.js';
import { createShellProjectBinding } from '../host/shell-project-binding.js';

function memory() {
  let value;
  return { read: async () => structuredClone(value), write: async data => { value = structuredClone(data); } };
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'shell-private-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'project');
  const folder = join(root, 'work');
  await mkdir(folder, { recursive: true });
  const projects = new ProjectRegistry({ documentStore: memory(), legacyKeys: async () => ['legacy'] });
  const { key } = await projects.create({ name: 'Alpha', folders: [root] });
  const connection = {};
  const controller = new AbortController();
  const session = Object.freeze({ actor: 'human', kind: 'shell', generation: 1, pid: 17,
    projectKey: key, folder, signal: controller.signal });
  const log = memory();
  const state = { session, access: true, commits: 0, prepares: 0 };
  const gate = createShellProjectBinding({
    authenticatedShell: socket => socket === connection ? state.session : null,
    projects, audit: new HostAuditLog({ documentStore: log }),
    hasAccess: (subject, ctx) => subject === state.session && ctx.projectKey === key && state.access
      && (!state.grant || (ctx.action === state.grant.action && ctx.operation === state.grant.operation)),
  });
  const handlers = {
    prepare(ctx) { state.prepares++; return { owner: ctx.projectKey }; },
    authorizeDevice(ctx, device) { return device.owner === ctx.projectKey; },
    commit(ctx) { state.commits++; return { ok: true, value: ctx.projectKey }; },
  };
  const run = (selector, extra) => gate.run(connection, gate.capture(connection, selector), { ...handlers, ...extra });
  return { gate, run, connection, session, state, handlers, projects, key, root, dir, controller, log };
}

function refused(result) {
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/scope-required');
  assert.ok(result.error.details.reason);
}

test('root plus claimed Shell, project tokens and serialized identities cannot supply a connection', async () => {
  const registry = new ClientRegistry();
  const gate = createShellProjectBinding();
  const selector = { action: 'bench.list' };
  for (const token of [registry.rootToken, registry.register({ kind: 'cli', projectKey: 'Alpha' }).token]) {
    const fake = { ...registry.authorize(token), kind: 'shell', actor: 'human', pid: 1, token };
    assert.equal(gate.capture(fake, selector), null);
    refused(await gate.run(fake, fake));
  }
  assert.deepEqual(registry.scopeOf(registry.rootToken), { level: 'global' });
});

for (const [family, list, control] of [
  ['bench', { action: 'bench.list' }, { action: 'bench.identify' }],
  ['logic', { action: 'logic.session', operation: 'list' }, { action: 'logic.capture', operation: 'start_burst' }],
]) {
  test(family + ' binds list and control to one request and writes only trusted human audit fields', async t => {
    const { run, key, state, gate, connection, handlers, log, session } = await fixture(t);
    const selector = { ...list };
    const ticket = gate.capture(connection, selector);
    Object.assign(selector, control);
    refused(await gate.run({}, ticket, handlers));
    refused(await gate.run(connection, structuredClone(ticket), handlers));
    assert.deepEqual(await gate.run(connection, ticket, { ...handlers, authorizeDevice: null }), { ok: true, value: key });
    refused(await gate.run(connection, ticket, handlers));
    assert.equal((await run(control)).ok, true);
    refused(await run(control, { prepare: () => ({ owner: 'private-other' }) }));
    refused(await run(control, { authorizeDevice: async () => true }));
    refused(await run({ ...list, projectKey: key, scope: 'global', token: 'private-token' }));
    assert.equal(state.commits, 2);
    await new Promise(resolve => setImmediate(resolve));
    const { entries } = await log.read();
    assert.equal(entries.length, 5);
    assert.equal(entries[0].action, list.action);
    assert.equal(entries.at(-1).outcome, 'blocked');
    assert.ok(entries.every(row => row.actor === 'human' && row.clientKind === 'shell' && row.project === key));
    assert.doesNotMatch(JSON.stringify(entries), /private-|global|token|folder/i);
    assert.deepEqual(getEventListeners(session.signal, 'abort'), []);
  });

  test(family + ' denies missing rights, legacy, mismatches, stale sessions and unsupported operations', async t => {
    const { run, state, session, gate, connection, handlers } = await fixture(t);
    state.access = false;
    const queued = gate.capture(connection, list);
    refused(await run(list));
    refused(await run(control));
    state.access = true;
    refused(await gate.run(connection, queued, handlers));
    for (const fields of [{ actor: 'agent' }, { kind: 'cli' }, { projectKey: 'legacy' },
      { projectKey: 'other' }, { folder: 'Alpha' }, { generation: undefined }]) {
      state.session = Object.freeze({ ...session, ...fields });
      refused(await run(list));
    }
    state.session = session;
    refused(await run({ action: 'serial.open' }));
    refused(await run({ action: 'bench.bind' }));
    refused(await run({ ...list, operation: 'invented' }));
    const old = gate.capture(connection, list);
    state.session = Object.freeze({ ...session, generation: 2 });
    refused(await gate.run(connection, old, handlers));
    assert.equal(state.prepares, 0);
  });

  test(family + ' a list grant cannot authorize another action or operation, even in the same project', async t => {
    const { run, state } = await fixture(t);
    state.grant = list;
    assert.equal((await run(list)).ok, true);
    refused(await run(control));
    refused(await run(family === 'logic'
      ? { action: 'logic.session', operation: 'open' }
      : { action: 'bench.resolve' }));
    assert.equal(state.prepares, 1);
  });

  test(family + ' disconnect during registry lookup prevents observation', { timeout: 5000 }, async t => {
    const { projects, state, run, controller } = await fixture(t);
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    projects.list = () => { started.resolve(); return pending.promise; };
    const response = run(list);
    await started.promise;
    state.session = null;
    controller.abort('disconnect');
    refused(await response);
    pending.resolve([]);
    assert.equal(state.prepares, 0);
  });

  test(family + ' rejects realpath ambiguity and escapes, and rechecks registration before commit', async t => {
    const { projects, session, run, state, dir, key, root } = await fixture(t);
    const alias = join(dir, 'alias');
    await symlink(root, alias, 'junction');
    const other = await projects.create({ name: 'Other', folders: [alias] });
    refused(await run(list));
    await projects.delete(other.key);
    const outside = join(dir, 'outside');
    await mkdir(outside);
    const escape = join(root, 'escape');
    await symlink(outside, escape, 'junction');
    state.session = Object.freeze({ ...session, folder: escape });
    refused(await run(list));
    state.session = session;
    refused(await run(list, { prepare: () => projects.delete(key) }));
    assert.equal(state.commits, 0);
  });

  test(family + ' revocation during prepare, device check or async return discards stale work', async t => {
    const { run, state, key } = await fixture(t);
    refused(await run(list, { prepare: async () => { state.access = false; } }));
    state.access = true;
    refused(await run(control, { authorizeDevice: () => { state.access = false; return true; } }));
    assert.equal(state.commits, 0);
    state.access = true;
    refused(await run(control, { commit: async () => { state.access = false; return { ok: true, value: key }; } }));
  });

  for (const stage of ['prepare', 'commit']) {
    test(family + ' cancels pending ' + stage + ' on generation abort and cleans up', { timeout: 5000 }, async t => {
      const { run, state, session, controller } = await fixture(t);
      const started = Promise.withResolvers();
      const pending = Promise.withResolvers();
      const response = run(control, { [stage](ctx) { started.resolve(ctx.signal); return pending.promise; } });
      assert.equal(await started.promise, controller.signal);
      controller.abort('emergency-stop');
      refused(await response);
      pending.resolve({ owner: session.projectKey });
      refused(await run(list));
      assert.equal(state.commits, 0);
      assert.deepEqual(getEventListeners(session.signal, 'abort'), []);
    });
  }
}

test('invalid selector is redacted and failed actions retain only recognized codes', async t => {
  const { run, log } = await fixture(t);
  refused(await run({ action: 'private-secret' }));
  for (const code of ['logic/timeout', 'logic/private-secret']) {
    await run({ action: 'logic.session', operation: 'list' }, {
      commit: () => ({ ok: false, error: { code, message: 'private-secret' } }),
    });
  }
  await new Promise(resolve => setImmediate(resolve));
  const { entries } = await log.read();
  assert.deepEqual(entries.map(row => [row.action, row.outcome, row.code]), [
    ['shell-rejected', 'blocked', 'session/scope-required'],
    ['logic.session', 'failed', 'logic/timeout'],
    ['logic.session', 'failed', 'host/internal'],
  ]);
  assert.doesNotMatch(JSON.stringify(entries), /private-secret/);
});
