import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionRegistry, SESSION_KINDS } from '../host/session-registry.js';
import { resolveScope } from '../host/project-scope.js';

const fakeSession = (id) => ({ id, getInfo: () => ({ id }) });

// Every lookup names its scope. "All projects" is a scope you write out, never
// an omission: the registry throws on a missing one.
const GLOBAL = resolveScope({ level: 'global' });

const add = (registry, id, kind = SESSION_KINDS.SERIAL) => registry.add({
  id,
  kind,
  session: fakeSession(id),
  meta: { origin: 'human' },
});

test('SessionRegistry: keeps open order and returns the session itself', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');

  assert.deepEqual(registry.entries({ scope: GLOBAL }).map((entry) => entry.id), ['s1', 's2']);
  assert.equal(registry.size, 2);
  assert.equal(registry.session('s1', { scope: GLOBAL }).id, 's1');
  assert.equal(registry.session('missing', { scope: GLOBAL }), null);
  assert.equal(registry.get('missing', { scope: GLOBAL }), null);
});

test('SessionRegistry: active() is the newest session of that kind', () => {
  const registry = new SessionRegistry();
  add(registry, 'serial-1');
  add(registry, 'ssh-1', SESSION_KINDS.SSH_TERMINAL);
  add(registry, 'serial-2');
  add(registry, 'ssh-2', SESSION_KINDS.SSH_TERMINAL);

  assert.equal(registry.active(SESSION_KINDS.SERIAL, { scope: GLOBAL }).id, 'serial-2');
  assert.equal(registry.active(SESSION_KINDS.SSH_TERMINAL, { scope: GLOBAL }).id, 'ssh-2');
  assert.deepEqual(
    registry.byKind(SESSION_KINDS.SERIAL, { scope: GLOBAL }).map((entry) => entry.id),
    ['serial-1', 'serial-2'],
  );
});

test('SessionRegistry: active() is null when that kind has no sessions', () => {
  const registry = new SessionRegistry();
  assert.equal(registry.active(SESSION_KINDS.SERIAL, { scope: GLOBAL }), null);
  add(registry, 'ssh-1', SESSION_KINDS.SSH_TERMINAL);
  assert.equal(registry.active(SESSION_KINDS.SERIAL, { scope: GLOBAL }), null);
  assert.equal(registry.active(SESSION_KINDS.SSH_TERMINAL, { scope: GLOBAL }).id, 'ssh-1');
});

test('SessionRegistry: a kind mismatch reads as absent, never as the other kind', () => {
  const registry = new SessionRegistry();
  add(registry, 'ssh-1', SESSION_KINDS.SSH_TERMINAL);

  assert.equal(registry.sessionOfKind('ssh-1', SESSION_KINDS.SERIAL, { scope: GLOBAL }), null);
  assert.equal(registry.sessionOfKind('ssh-1', SESSION_KINDS.SSH_TERMINAL, { scope: GLOBAL }).id, 'ssh-1');
  assert.equal(registry.ofKind('ssh-1', SESSION_KINDS.SERIAL, { scope: GLOBAL }), null);
});

test('SessionRegistry: a lookup without a scope is a TypeError', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');

  for (const lookup of [
    () => registry.get('s1'),
    () => registry.ofKind('s1', SESSION_KINDS.SERIAL),
    () => registry.session('s1'),
    () => registry.sessionOfKind('s1', SESSION_KINDS.SERIAL),
    () => registry.entries(),
    () => registry.byKind(SESSION_KINDS.SERIAL),
    () => registry.active(SESSION_KINDS.SERIAL),
    () => registry.get('s1', { scope: null }),
    () => registry.get('s1', { scope: 'project-a' }),
  ]) {
    assert.throws(lookup, TypeError, 'a missing or bare-string scope must not read as "every project"');
  }
});

test('SessionRegistry: a project scope only matches its own entries', () => {
  const registry = new SessionRegistry();
  registry.add({
    id: 'a-1',
    kind: SESSION_KINDS.SERIAL,
    session: fakeSession('a-1'),
    meta: { projectKey: 'project-a' },
  });
  registry.add({
    id: 'b-1',
    kind: SESSION_KINDS.SERIAL,
    session: fakeSession('b-1'),
    meta: { projectKey: 'project-b' },
  });

  const fromA = resolveScope({ level: 'project', projectKey: 'project-a' });
  assert.deepEqual(registry.entries({ scope: fromA }).map((entry) => entry.id), ['a-1']);
  assert.equal(registry.get('b-1', { scope: fromA }), null);
});

test('SessionRegistry: removal frees the id and shrinks the active pointer', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');

  assert.equal(registry.remove('s1'), true);
  assert.equal(registry.remove('s1'), false);
  assert.equal(registry.active(SESSION_KINDS.SERIAL, { scope: GLOBAL }).id, 's2');

  registry.remove('s2');
  assert.equal(registry.active(SESSION_KINDS.SERIAL, { scope: GLOBAL }), null);
  assert.equal(registry.size, 0);
});

test('SessionRegistry: uniqueId suffixes a colliding factory result', () => {
  const registry = new SessionRegistry();
  add(registry, 'fixed');

  assert.equal(registry.uniqueId(() => 'fixed'), 'fixed-1');
  add(registry, 'fixed-1');
  assert.equal(registry.uniqueId(() => 'fixed'), 'fixed-2');
  assert.equal(registry.uniqueId(() => 'fresh'), 'fresh');
});

test('SessionRegistry: rejects a duplicate id and malformed entries', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');

  assert.throws(() => add(registry, 's1'), /already registered/);
  assert.throws(() => registry.add({ kind: 'serial', session: fakeSession('x') }), TypeError);
  assert.throws(() => registry.add({ id: 'x', session: fakeSession('x') }), TypeError);
  assert.throws(() => registry.add({ id: 'x', kind: 'serial', session: null }), TypeError);
});

test('SessionRegistry: entries are frozen so a kind cannot be rewritten later', () => {
  const registry = new SessionRegistry();
  const entry = add(registry, 's1');
  assert.equal(Object.isFrozen(entry), true);
  assert.throws(() => { 'use strict'; entry.kind = SESSION_KINDS.SSH_TERMINAL; }, TypeError);
  assert.equal(registry.get('s1', { scope: GLOBAL }).kind, SESSION_KINDS.SERIAL);
});

test('SessionRegistry: clear() drops every entry', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');
  registry.clear();
  assert.equal(registry.size, 0);
  assert.deepEqual(registry.entries({ scope: GLOBAL }), []);
});
