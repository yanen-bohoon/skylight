import test from 'node:test';
import assert from 'node:assert/strict';
import { createBenchControl } from '../host/bench-control.js';
import { createBenchDiscovery } from '../host/bench-discovery.js';
import { createBenchRegistry } from '../host/bench-registry.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { createFakeFileSystem, makeBench } from './bench-registry-harness.mjs';

const { projectKey, benchId, targetId, profileRef, alias, bindings } = makeBench();
const bind = { project: projectKey, targetId, profileRef, alias, bindings, expectedRevision: 0 };
const remove = { project: projectKey, benchId, expectedRevision: 0 };

function fixture() {
  const fs = createFakeFileSystem();
  const registry = createBenchRegistry({ path: '/virtual/benches.json', fs, platform: 'linux' });
  const signal = new AbortController().signal;
  const session = Object.freeze({ projectKey, generation: 1, signal });
  const connection = {};
  const rows = [];
  const state = { device: true, busy: false, writable: true };
  const inventory = createBenchDiscovery({ readDeviceDirectory: async () => {
    return [{
      role: 'serial', online: true,
      evidence: { kind: 'usb-serial', serial: 'ABC123', identitySource: 'usb-descriptor-serial' },
      debug: { targetRef: targetId, targetVerified: true },
    }];
  } });
  const control = createBenchControl({
    inventory, registry, allowWrites: true, physicalPortLock: new PhysicalPortLock(),
    occupied: () => state.busy, authorizeHostAction: () => ({ ok: state.device }),
    audit: { ensureWritable: () => state.writable, recordBestEffort: row => rows.push(row) },
    shellGrant: () => state.frame,
  });
  function frame(action = 'bench.bind') {
    const context = Object.freeze({ ...session, action });
    const grant = { live: true, consumed: false, attempts: 0 };
    const gate = {
      authenticatedShell: peer => peer === connection && grant.live ? session : null,
      hasWriteAccess: (candidate, ctx) => candidate === session && ctx === context && grant.live,
      commit(peer, ctx, start) {
        grant.attempts++;
        if (peer !== connection || ctx !== context || !grant.live || grant.consumed) return false;
        grant.consumed = true;
        return start();
      },
    };
    state.frame = { connection, context, gate };
    return grant;
  }
  const write = (args = bind, tool = 'bench_bind') => control.write({ projectKey, tool, args, signal, client: { kind: 'shell' } });
  return { fs, state, rows, frame, write, unbind: () => write(remove, 'bench_unbind') };
}

test('the Host frame must match the project, signal, generation and exact write action', async () => {
  const { state, frame, write, fs } = fixture();
  for (const mismatch of [{ projectKey: 'other' }, { signal: new AbortController().signal },
    { generation: 2 }, { action: 'bench.list' }, { operation: 'list' }]) {
    frame();
    state.frame.context = Object.freeze({ ...state.frame.context, ...mismatch });
    state.frame.gate.hasWriteAccess = () => true;
    assert.equal((await write()).error.code, 'host/unauthorized');
  }
  assert.equal(fs.writes.length, 0);
});

test('first bind, rebind and unbind each require their own action and one fresh claim', async () => {
  const { fs, rows, frame, write, unbind } = fixture();
  assert.equal((await write()).error.code, 'host/unauthorized');
  frame('bench.unbind');
  assert.equal((await write()).error.code, 'host/unauthorized');
  assert.equal(fs.writes.length, 0);
  const grant = frame();
  assert.deepEqual((await write()).value, { benchId, bindingRevision: 0, revision: 1, created: true });
  const saved = [...fs.files];
  assert.equal((await unbind()).error.code, 'host/unauthorized');
  assert.equal((await write({ ...bind, benchId, alias: 'changed' })).error.code, 'host/unauthorized');
  assert.equal(grant.attempts, 2);
  assert.deepEqual([...fs.files], saved);
  frame('bench.unbind');
  assert.equal((await unbind()).value.revision, 2);
  assert.equal(fs.renames.length, 2);
  assert.deepEqual(rows.filter(row => row.outcome === 'succeeded').map(row => row.action),
    ['bench.bind', 'bench.unbind']);
});

for (const action of ['bench.bind', 'bench.unbind']) {
  test(action + ' revocation during staged I/O vetoes final rename and cleans up', async () => {
    const { fs, rows, frame, write, unbind } = fixture();
    if (action === 'bench.unbind') {
      frame();
      assert.equal((await write()).ok, true);
    }
    const saved = [...fs.files];
    const count = fs.renames.length;
    const grant = frame(action);
    const hold = fs.holdNext('writeFile');
    const change = action === 'bench.bind' ? write : unbind;
    const pending = change();
    await hold.entered;
    assert.equal(grant.attempts, 0);
    assert.equal((await change()).error.code, 'bench/device-in-use');
    grant.live = false;
    hold.release();
    assert.equal((await pending).error.code, 'host/unauthorized');
    assert.equal(grant.attempts, 1);
    assert.equal(fs.renames.length, count);
    assert.deepEqual([...fs.files], saved);
    assert.equal(rows.at(-1).outcome, 'blocked');
    assert.equal(rows.at(-1).code, 'host/unauthorized');
    frame(action);
    assert.equal((await change()).value.revision, count + 1);
  });
}

test('audit, device authorization, exclusion and CAS precede consumption', async () => {
  const { fs, state, frame, write } = fixture();
  const grant = frame();
  state.writable = false;
  assert.equal((await write()).error.code, 'host/internal');
  state.writable = true;
  assert.equal((await write({ ...bind, expectedRevision: 1 })).error.code, 'bench/revision-conflict');
  for (const [key, value, code] of [['device', false, 'host/unauthorized'], ['busy', true, 'bench/device-in-use']]) {
    const hold = fs.holdNext('writeFile');
    const pending = write();
    await hold.entered;
    state[key] = value;
    hold.release();
    assert.equal((await pending).error.code, code);
    state[key] = !value;
  }
  assert.equal(grant.attempts, 0);
  assert.equal(fs.files.size, 0);
  assert.equal((await write()).ok, true);
  assert.equal(grant.consumed, true);
});

test('a bare approval or a deferred start cannot commit staged bytes', async () => {
  const { fs, state, frame, write } = fixture();
  frame();
  let late;
  state.frame.gate.commit = (_, __, start) => { late = start; return true; };
  assert.equal((await write()).ok, false);
  state.frame.gate.commit = () => late();
  assert.equal((await write()).ok, false);
  state.frame.gate.commit = async (_, __, start) => start();
  assert.equal((await write()).ok, false);
  assert.equal(fs.files.size, 0);
  assert.equal(fs.renames.length, 0);
});
