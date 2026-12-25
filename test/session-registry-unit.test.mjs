import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionRegistry, CHANNEL_ROLE } from '../host/session-registry.js';
import { GLOBAL_SCOPE, resolveScope } from '../host/project-scope.js';

const fakeSession = (id) => ({ id, getInfo: () => ({ id }) });

// Every lookup names its scope. "All projects" is a scope you write out, never
// an omission: the registry throws on a missing one.
const GLOBAL = GLOBAL_SCOPE;

const add = (registry, devSessionId, role = CHANNEL_ROLE.SERIAL, extra = {}) => registry.add({
  devSessionId,
  channelId: `${devSessionId}:${role}`,
  role,
  projectKey: 'project-a',
  session: fakeSession(devSessionId),
  meta: { origin: 'human', ...(extra.meta ?? {}) },
  ...extra,
});

test('SessionRegistry: keeps open order and returns the session itself', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');

  assert.deepEqual(registry.entries({ scope: GLOBAL }).map((entry) => entry.devSessionId), ['s1', 's2']);
  assert.equal(registry.size, 2);
  assert.equal(registry.session('s1', { scope: GLOBAL }).id, 's1');
  assert.equal(registry.session('missing', { scope: GLOBAL }), null);
  assert.equal(registry.get('missing', { scope: GLOBAL }), null);
});

test('SessionRegistry: DevSession + Channel identity is explicit and frozen on the entry', () => {
  const registry = new SessionRegistry();
  const entry = add(registry, 's1', CHANNEL_ROLE.SERIAL, {
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-local',
    generation: 2,
    meta: { projectKey: 'project-a' },
  });
  assert.equal(entry.devSessionId, 's1');
  assert.equal(entry.channelId, 's1:serial');
  assert.equal(entry.role, CHANNEL_ROLE.SERIAL);
  assert.equal(entry.projectKey, 'project-a');
  assert.equal(entry.targetDeviceId, 'board-a');
  assert.equal(entry.executionHostId, 'host-local');
  assert.equal(entry.generation, 2);
  assert.equal(Object.isFrozen(entry), true);
  // 显式 resolve 带 channelId；不匹配即 null，绝不按「最新一条」兜底。
  assert.equal(registry.resolve('s1', { scope: GLOBAL, channelId: 's1:serial' }).devSessionId, 's1');
  assert.equal(registry.resolve('s1', { scope: GLOBAL, channelId: 'other' }), null);
  assert.equal(typeof registry.active, 'undefined', '默认最新会话查找已删除（RFC §1.3）');
});

test('SessionRegistry: rejects missing devSessionId / channelId / unknown role / missing generation', () => {
  const registry = new SessionRegistry();
  assert.throws(() => registry.add({ role: CHANNEL_ROLE.SERIAL, session: fakeSession('x') }), TypeError);
  assert.throws(() => registry.add({ devSessionId: 'x', role: CHANNEL_ROLE.SERIAL, session: fakeSession('x'), channelId: 'bad channel' }), TypeError);
  assert.throws(() => registry.add({ devSessionId: 'x', role: 'transport', session: fakeSession('x') }), TypeError);
  assert.throws(() => registry.add({ devSessionId: 'x', role: CHANNEL_ROLE.SERIAL, session: fakeSession('x'), generation: -1 }), TypeError);
  assert.throws(() => registry.add({ devSessionId: 'x', role: CHANNEL_ROLE.SERIAL, session: null }), TypeError);
});

test('SessionRegistry: byRole / ofRole / sessionOfRole filter by Channel role', () => {
  const registry = new SessionRegistry();
  add(registry, 'serial-1');
  add(registry, 'ssh-1', CHANNEL_ROLE.SSH);
  add(registry, 'serial-2');
  add(registry, 'ssh-2', CHANNEL_ROLE.SSH);

  assert.deepEqual(registry.byRole(CHANNEL_ROLE.SERIAL, { scope: GLOBAL }).map((entry) => entry.devSessionId), ['serial-1', 'serial-2']);
  assert.deepEqual(registry.byRole(CHANNEL_ROLE.SSH, { scope: GLOBAL }).map((entry) => entry.devSessionId), ['ssh-1', 'ssh-2']);
  assert.equal(registry.ofRole('ssh-1', CHANNEL_ROLE.SERIAL, { scope: GLOBAL }), null);
  assert.equal(registry.sessionOfRole('ssh-1', CHANNEL_ROLE.SSH, { scope: GLOBAL }).id, 'ssh-1');
  assert.equal(registry.sessionOfRole('serial-1', CHANNEL_ROLE.SSH, { scope: GLOBAL }), null);
});

test('SessionRegistry: a lookup without a scope is a TypeError', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');

  for (const lookup of [
    () => registry.get('s1'),
    () => registry.resolve('s1'),
    () => registry.ofRole('s1', CHANNEL_ROLE.SERIAL),
    () => registry.session('s1'),
    () => registry.sessionOfRole('s1', CHANNEL_ROLE.SERIAL),
    () => registry.entries(),
    () => registry.byRole(CHANNEL_ROLE.SERIAL),
    () => registry.get('s1', { scope: null }),
    () => registry.get('s1', { scope: 'project-a' }),
  ]) {
    assert.throws(lookup, TypeError, 'a missing or bare-string scope must not read as "every project"');
  }
});

test('SessionRegistry: a project scope only matches its own entries', () => {
  const registry = new SessionRegistry();
  registry.add({
    devSessionId: 'a-1',
    channelId: 'a-1:serial',
    role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-a',
    session: fakeSession('a-1'),
    meta: { projectKey: 'project-a' },
  });
  registry.add({
    devSessionId: 'b-1',
    channelId: 'b-1:serial',
    role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-b',
    session: fakeSession('b-1'),
    meta: { projectKey: 'project-b' },
  });

  const fromA = resolveScope({ level: 'project', projectKey: 'project-a' });
  assert.deepEqual(registry.entries({ scope: fromA }).map((entry) => entry.devSessionId), ['a-1']);
  assert.equal(registry.get('b-1', { scope: fromA }), null);
});

test('SessionRegistry: cross-project reuse of devSessionId / channelId is rejected', () => {
  const registry = new SessionRegistry();
  add(registry, 'a-1', CHANNEL_ROLE.SERIAL, { projectKey: 'project-a' });
  assert.throws(() => add(registry, 'a-1', CHANNEL_ROLE.SERIAL, { projectKey: 'project-b' }), /already registered/);
  registry.remove('a-1');
  assert.throws(() => add(registry, 'a-1', CHANNEL_ROLE.SERIAL, { projectKey: 'project-b' }), /another project/);
  assert.throws(() => registry.add({
    devSessionId: 'b-1',
    channelId: 'a-1:serial',
    role: CHANNEL_ROLE.SERIAL,
    projectKey: 'project-b',
    session: fakeSession('b-1'),
    meta: { projectKey: 'project-b' },
  }), /another project/);
});

test('SessionRegistry: removal frees the id and shrinks the active list', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');

  assert.equal(registry.remove('s1'), true);
  assert.equal(registry.remove('s1'), false);
  assert.equal(registry.byRole(CHANNEL_ROLE.SERIAL, { scope: GLOBAL }).length, 1);

  registry.remove('s2');
  assert.equal(registry.byRole(CHANNEL_ROLE.SERIAL, { scope: GLOBAL }).length, 0);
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
  assert.throws(() => registry.add({ devSessionId: 'x', role: CHANNEL_ROLE.SERIAL, session: null }), TypeError);
});

test('SessionRegistry: entries are frozen so a role cannot be rewritten later', () => {
  const registry = new SessionRegistry();
  const entry = add(registry, 's1');
  assert.equal(Object.isFrozen(entry), true);
  assert.throws(() => { 'use strict'; entry.role = CHANNEL_ROLE.SSH; }, TypeError);
  assert.equal(registry.get('s1', { scope: GLOBAL }).role, CHANNEL_ROLE.SERIAL);
});

test('SessionRegistry: clear() drops every entry', () => {
  const registry = new SessionRegistry();
  add(registry, 's1');
  add(registry, 's2');
  registry.clear();
  assert.equal(registry.size, 0);
  assert.deepEqual(registry.entries({ scope: GLOBAL }), []);
});

test('name: setName is idempotent and only touches the name', () => {
  const registry = new SessionRegistry();
  const entry = add(registry, 's1');
  const metaBefore = structuredClone(entry.meta);

  assert.equal(registry.setName('s1', '车间串口'), true);
  assert.equal(registry.setName('s1', '车间串口'), false);
  assert.equal(registry.nameOf('s1'), '车间串口');
  assert.deepEqual(registry.get('s1', { scope: GLOBAL }).meta, metaBefore);
  assert.equal(Object.isFrozen(registry.get('s1', { scope: GLOBAL })), true);
  assert.equal(Object.isFrozen(registry.get('s1', { scope: GLOBAL }).meta), false);
  assert.equal(registry.get('s1', { scope: GLOBAL }), entry);
  assert.deepEqual(registry.entries({ scope: GLOBAL }).map((e) => e.devSessionId), ['s1']);
  assert.throws(() => registry.setName('s1', ''), TypeError);
});

test('name: nameOf returns undefined before setName', () => {
  const registry = new SessionRegistry();
  assert.equal(registry.nameOf('s1'), undefined);
  add(registry, 's1');
  assert.equal(registry.nameOf('s1'), undefined);
  assert.equal(registry.nameOf('missing'), undefined);
});

test('fallback name: nextFallbackName is ${endpointBase} #${n} and n never recycles', () => {
  const registry = new SessionRegistry();
  assert.equal(registry.nextFallbackName('serial', 'COM3'), 'COM3 #1');
  assert.equal(registry.nextFallbackName('serial', 'COM3'), 'COM3 #2');
  assert.equal(registry.nextFallbackName('serial', 'COM3'), 'COM3 #3');

  add(registry, 's2');
  registry.setName('s2', 'COM3 #2');
  registry.remove('s2');
  assert.equal(registry.nextFallbackName('serial', 'COM3'), 'COM3 #4');
});

test('fallback name: different sessionType or endpointBase gets its own counter', () => {
  const registry = new SessionRegistry();
  registry.nextFallbackName('serial', 'COM3');
  assert.equal(registry.nextFallbackName('ssh', 'COM3'), 'COM3 #1');
  assert.equal(registry.nextFallbackName('serial', 'COM4'), 'COM4 #1');
  // 复合键是 "sessionType\0endpointBase"：分隔符让两个参数不会串号
  assert.equal(registry.nextFallbackName('serial\u0000COM3', 'x'), 'x #1');
  assert.equal(registry.nextFallbackName('serial\u0000COM3', 'x'), 'x #2');
  assert.equal(registry.nextFallbackName('serial', 'COM3'), 'COM3 #2');
  assert.throws(() => registry.nextFallbackName('', 'COM3'), TypeError);
  assert.throws(() => registry.nextFallbackName('serial', ''), TypeError);
});

test('has(id) reflects add/remove', () => {
  const registry = new SessionRegistry();
  assert.equal(registry.has('s1'), false);
  add(registry, 's1');
  assert.equal(registry.has('s1'), true);
  assert.equal(registry.remove('s1'), true);
  assert.equal(registry.has('s1'), false);
  assert.equal(registry.nameOf('s1'), undefined);
});

test('B1: add rejects missing/blank/uncategorized projectKey and locator-like targetDeviceId', () => {
  const registry = new SessionRegistry();
  const base = {
    devSessionId: 's1',
    channelId: 's1:serial',
    role: CHANNEL_ROLE.SERIAL,
    session: fakeSession('s1'),
    meta: {},
  };
  assert.throws(() => registry.add(base), /real projectKey/);
  assert.throws(() => registry.add({ ...base, projectKey: '   ' }), /real projectKey/);
  assert.throws(() => registry.add({ ...base, projectKey: 'uncategorized' }), /uncategorized/);
  assert.throws(() => registry.add({ ...base, meta: { projectKey: 'uncategorized' } }), /uncategorized/);
  assert.throws(() => registry.add({ ...base, projectKey: 'project-a', targetDeviceId: 'COM7' }), /transport locator/);
  assert.throws(() => registry.add({ ...base, projectKey: 'project-a', targetDeviceId: 'stableId:PNP-1' }), /transport locator/);
  assert.equal(registry.size, 0, '拒绝不得留下半条登记');
});

test('B1: devSessionIndex stays synced on add/remove/clear and forbids target/execution identity collapse', () => {
  const registry = new SessionRegistry();
  assert.equal(typeof registry.devSessionIndex?.registerDevSession, 'function');
  const entry = add(registry, 'ds-1', CHANNEL_ROLE.SSH, {
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-a',
  });
  assert.equal(registry.devSessionIndex.devSession('ds-1')?.projectKey, 'project-a');
  assert.equal(registry.devSessionIndex.devSession('ds-1')?.targetDeviceId, 'board-a');
  assert.equal(registry.devSessionIndex.channel(entry.channelId)?.devSessionId, 'ds-1');
  assert.equal(registry.devSessionIndex.activeDevSessionForTarget('project-a', 'board-a'), 'ds-1');
  // SSH 主机身份不能当 MCU 目标身份
  assert.throws(() => add(registry, 'ds-bad', CHANNEL_ROLE.SSH, {
    projectKey: 'project-b',
    targetDeviceId: 'host-b',
    executionHostId: 'host-b',
  }), /executionHostId must not be used as targetDeviceId/);
  // U8：同一 targetDeviceId 不能同时有两个 opening/active DevSession
  assert.throws(() => add(registry, 'ds-2', CHANNEL_ROLE.SSH, {
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-b',
  }), /already has an open DevSession/);
  assert.equal(registry.remove('ds-1'), true);
  assert.equal(registry.devSessionIndex.devSession('ds-1')?.state, 'closed');
  assert.equal(registry.devSessionIndex.activeDevSessionForTarget('project-a', 'board-a'), null);
  // closed 的 devSessionId 不可复活（即使同项目）
  assert.throws(() => add(registry, 'ds-1', CHANNEL_ROLE.SSH, {
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-a',
  }), /already belongs to project/);
  // 同目标在旧 DevSession 关闭后可被新 DevSession 使用
  add(registry, 'ds-3', CHANNEL_ROLE.SSH, {
    projectKey: 'project-a',
    targetDeviceId: 'board-a',
    executionHostId: 'host-a',
  });
  registry.clear();
  assert.equal(registry.size, 0);
  assert.equal(registry.devSessionIndex.devSession('ds-3'), null, 'teardown clear 复位索引');
});

test('G2 registry: channel generation sync is scoped, monotonic and updates DevSessionIndex', () => {
  const registry = new SessionRegistry();
  const entry = add(registry, 'ds-g2', CHANNEL_ROLE.SERIAL, { projectKey: 'project-a', generation: 1 });
  const scope = { level: 'project', projectKey: 'project-a' };
  assert.equal(registry.devSessionIndex.channelGenerationVerdict(entry.channelId, 1).ok, true);
  const advanced = registry.advanceChannelGeneration('ds-g2', 2, { scope });
  assert.deepEqual(advanced, { ok: true, changed: true, generation: 2 });
  assert.equal(registry.get('ds-g2', { scope }).generation, 2);
  assert.equal(registry.devSessionIndex.channel(entry.channelId).generation, 2);
  assert.equal(registry.devSessionIndex.channelGenerationVerdict(entry.channelId, 1).stale, true);
  assert.equal(registry.advanceChannelGeneration('ds-g2', 2, { scope }).changed, false);
  const stale = registry.advanceChannelGeneration('ds-g2', 1, { scope });
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  // 作用域错误不能读/改别的项目的 Channel。
  const other = registry.advanceChannelGeneration('ds-g2', 3, { scope: { level: 'project', projectKey: 'project-b' } });
  assert.equal(other.ok, false);
  assert.equal(other.code, 'session/not-found');
  assert.throws(() => registry.advanceChannelGeneration('ds-g2', 3), /scope/i);
});
