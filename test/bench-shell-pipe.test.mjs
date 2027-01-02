import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, renameSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createHostServices } from '../app/services.mjs';
import { createHostServer } from '../host/host-server.js';
import { createFakeProbeTransport, sampleDevice, SERIAL_A } from './logic-test-helpers.mjs';

async function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ui-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }));
  const folder = join(dir, 'workspace');
  mkdirSync(folder);
  const other = join(dir, 'other');
  mkdirSync(other);
  let now = Date.now(), reads = 0, opens = 0, closes = 0;
  const blocked = Promise.withResolvers(), released = Promise.withResolvers();
  const services = createHostServices({
    dataDir: join(dir, 'data'), logsDir: join(dir, 'logs'), now: () => now,
    env: { DSH_REAL_SERIAL_PORT: '__SKYLIGHT_CI_NO_DEVICE__', SKYLIGHT_BENCH_LIST: '1' },
    benchReadDeviceDirectory: async () => { reads++; return []; },
    logicMcpEnabled: true,
    logicSessionOptions: { closeTimeoutMs: 60 },
    logicEnumerateDevices: async () => {
      if (opens && !options.close) { blocked.resolve(); await released.promise; }
      return [sampleDevice()];
    },
    logicTransportFactory: async () => {
      opens++;
      await options.beforeOpen?.();
      const { transport } = createFakeProbeTransport();
      return { ...transport, resourceStatus: options.status,
        close() { closes++; released.resolve(); return options.close ? options.close() : transport.close(); },
      };
    },
  });
  t.after(() => services.dispose());
  const { key } = await services.projects.create({ name: 'Lab', folders: [folder] });
  const second = await services.projects.create({ name: 'Other', folders: [other] });
  const ui = services.uiSession;
  const params = { project: key };
  const request = (token, action, generation = 0, args = params) => ui.dispatch(token, { action, generation, params: args });
  const select = (token, project = key) => request(token, 'select', 0, { key: project });
  const launch = () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'] });
    t.after(() => child.kill());
    return { child, token: ui.attach(child) };
  };
  return { ui, services, launch, request, select, key, second, folder, blocked, params, released,
    async stopAudit() {
      await services.audit.ensureWritable();
      return JSON.parse(readFileSync(join(dir, 'data', 'host-audit.json'), 'utf8')).entries
        .filter(e => e.action === 'shell-emergency-stop').map(e => [e.details.reason, e.outcome]);
    },
    expire() { now += 600000; }, counts: () => ({ reads, opens, closes }) };
}

test('unverified launch has no fallback or request entry', async t => {
  const { ui, request, select, counts, key } = await fixture(t);
  assert.throws(() => ui.attach({ pid: process.pid, kind: 'shell' }));
  assert.throws(() => ui.attach(null));
  assert.equal((await select(undefined)).ok, false);
  assert.equal((await select('root')).ok, false);
  assert.equal((await request('', 'bench.list')).ok, false);
  assert.equal((await request('agent', 'bench.list', 1, { project: key, kind: 'shell' })).ok, false);
  assert.equal((await ui.stop(undefined)).ok, false);
  assert.deepEqual(counts(), { reads: 0, opens: 0, closes: 0 });
});

test('private shell with a real, device-free Windows child', { timeout: 30000 }, async t => {
  const { ui, launch, key, request, select, counts, second } = await fixture(t);
  const { token, child } = launch();
  assert.ok(child.pid > 0);
  assert.notEqual(child.pid, process.pid);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(child.spawnargs.includes(token), false);
  assert.throws(() => ui.attach(child));
  assert.equal((await request(token, 'bench.list')).ok, false);
  assert.equal((await select(token, 'missing')).ok, false);
  const first = await select(token);
  assert.equal(first.ok, true);
  assert.equal(first.value.projectKey, key);
  const epoch = first.value.generation;
  assert.ok(epoch > 0);
  assert.equal((await request('root', 'bench.list', epoch)).ok, false);
  assert.equal((await request(token, 'bench.list', epoch + 1)).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: second.key })).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: key, agent: 'cli' })).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: key, root: true })).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: key, client: { kind: 'shell' } })).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: key, scope: 'global' })).ok, false);
  assert.equal((await request(token, 'bench.list', epoch, { project: key, token })).ok, false);
  assert.equal((await request(token, 'host.shutdown', epoch)).ok, false);
  assert.equal((await request(token, 'bench.bind', epoch)).ok, false);
  assert.equal((await request(token, 'logic.capture', epoch, { action: 'stop', projectKey: key })).ok, false);
  assert.equal(counts().reads, 0);
  const list = await request(token, 'bench.list', epoch);
  assert.equal(list.ok, true);
  assert.equal(list.value.projectKey, key);
  assert.deepEqual(list.value.benches, []);
  assert.deepEqual(list.value.candidates, []);
  assert.ok(counts().reads > 0);
  const switched = await select(token, second.key);
  assert.equal(switched.ok, true);
  assert.equal(switched.value.projectKey, second.key);
  assert.ok(switched.value.generation > epoch);
  assert.equal((await request(token, 'bench.list', epoch)).ok, false);
  assert.equal((await request(token, 'bench.list', switched.value.generation)).ok, false);
  const exited = once(child, 'exit');
  child.stdin.end();
  await exited;
  assert.equal((await select(token)).ok, false);
  assert.equal((await ui.stop(token)).ok, false);
  const next = launch();
  assert.notEqual(next.token, token);
  assert.equal((await select(token)).ok, false);
  assert.equal((await select(next.token)).ok, true);
});

test('expiry, directory replacement, registration changes and revocation invalidate live grants', async t => {
  const { ui, services, launch, request, select, key, folder, expire, counts } = await fixture(t);
  const { token } = launch();
  const first = await select(token);
  assert.equal(first.ok, true);
  renameSync(folder, folder + '-old');
  mkdirSync(folder);
  assert.equal((await request(token, 'bench.list', first.value.generation)).ok, false);
  const next = await select(token);
  assert.equal(next.ok, true);
  await services.projects.rename({ key, name: 'Changed' });
  assert.equal((await request(token, 'bench.list', next.value.generation)).ok, false);
  const live = await select(token);
  assert.equal(live.ok, true);
  services.controlAuthorizer.revoke({ level: 'project', projectKey: key });
  assert.equal((await request(token, 'bench.list', live.value.generation)).ok, false);
  assert.equal((await select(token)).ok, false);
  expire();
  assert.equal((await ui.stop(token)).ok, false);
  assert.equal(counts().reads, 0);
});

test('STOP bypasses a blocked enumeration and closes only the launched session', { timeout: 10000 }, async t => {
  const { ui, services, launch, request, select, key, blocked, counts } = await fixture(t);
  const { token } = launch();
  const { generation } = (await select(token)).value;
  const logic = args => request(token, 'logic.session', generation, { projectKey: key, ...args });
  const opened = await logic({ action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A });
  assert.equal(opened.ok, true);
  assert.equal(services.logic.sessions().length, 1);
  assert.equal(counts().opens, 1);
  const waiting = logic({ action: 'list' });
  await blocked.promise;
  assert.equal((await logic({ action: 'list' })).ok, false);
  assert.equal((await ui.stop('root')).ok, false);
  assert.equal(counts().closes, 0);
  const stopped = await ui.stop(token);
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.stopped, true);
  assert.equal((await waiting).ok, false);
  assert.equal(counts().closes, 1);
  assert.equal(services.logic.sessions().length, 0);
  assert.equal((await select(token)).ok, false);
  assert.equal((await ui.stop(token)).ok, true);
  assert.equal(counts().closes, 1);
});

test('project revocation cancels a blocked request and releases the owned Logic lease', { timeout: 10000 }, async t => {
  const { services, launch, request, select, key, second, blocked, counts } = await fixture(t);
  const { token } = launch();
  const { generation } = (await select(token)).value;
  const logic = args => request(token, 'logic.session', generation, { projectKey: key, ...args });
  const opened = await logic({ action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A });
  assert.equal(opened.ok, true);
  const waiting = logic({ action: 'list' });
  await blocked.promise;
  services.controlAuthorizer.revoke({ level: 'project', projectKey: second.key });
  assert.equal(services.logic.sessions().length, 1);
  services.controlAuthorizer.revoke({ level: 'project', projectKey: key });
  assert.equal((await waiting).ok, false);
  assert.equal((await select(token)).ok, false);
  assert.equal(counts().closes, 1);
  assert.equal(services.logic.sessions().length, 0);
  assert.equal((await select(token, second.key)).ok, false);
});

test('UI cannot take over or stop another client’s Logic session in the same project', async t => {
  const { services, launch, request, select, key, counts, ui } = await fixture(t);
  const scope = { level: 'project', projectKey: key };
  const client = { kind: 'mcp', pid: process.pid };
  const opened = await services.logic.command({
    action: 'logic.session', client,
    ctx: { scope, controlAuthorizer: services.controlAuthorizer, liveAuthorize: () => ({ scope, record: client }) },
    params: { projectKey: key, action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A },
  });
  assert.equal(opened.ok, true);
  const { token } = launch();
  const { generation } = (await select(token)).value;
  const denied = await request(token, 'logic.session', generation,
    { action: 'close', projectKey: key, sessionId: opened.value.sessionId });
  assert.equal(denied.ok, false);
  assert.equal((await ui.stop(token)).ok, true);
  assert.equal(counts().closes, 0);
  assert.equal(services.logic.sessions().length, 1);
});

test('ordinary Host endpoints cannot mint or substitute a UI session', async t => {
  const { ui, launch, key, counts } = await fixture(t);
  const server = createHostServer({ uiSession: ui });
  const port = await server.listen();
  t.after(() => server.close());
  const send = (route, token, body) => fetch('http://127.0.0.1:' + port + route, {
    method: 'POST', headers: { 'x-skylight-token': token }, body: JSON.stringify(body),
  });
  const { token } = launch();
  const select = { action: 'select', generation: 0, params: { key } };
  assert.equal((await send('/ui/issue', token, {})).status, 404);
  assert.equal((await send('/ui/session', 'root', select)).status, 401);
  assert.equal((await send('/ui/stop', 'agent', {})).status, 401);
  assert.equal((await send('/ui/session', token, select)).status, 200);
  assert.equal((await send('/ui/session', token, { ...select, kind: 'shell' })).status, 401);
  assert.equal((await send('/ui/stop', token, {})).status, 200);
  assert.equal((await send('/ui/session', token, select)).status, 401);
  assert.equal(counts().opens, 0);
});

test('ordinary close cannot hide unconfirmed transport release from STOP or free the probe', { timeout: 15000 }, async t => {
  for (const options of [
    { close: () => new Promise(() => {}) },
    { close: () => { throw new Error('close failed'); } },
    { close: () => ({ transportUnconfirmed: true }) },
    { close: () => true, status: () => ({ resourceReclaim: 'requires-process-restart' }) },
    { close: () => true, status: () => ({ nativeHandlesReclaimPending: true }) },
  ]) {
    const { ui, services, launch, request, select, key, counts, second, stopAudit } = await fixture(t, options);
    const { token } = launch();
    const { generation } = (await select(token)).value;
    const logic = args => request(token, 'logic.session', generation, { projectKey: key, ...args });
    const open = () => logic({ action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A });
    const opened = await open();
    assert.equal(opened.ok, true);
    const closed = await logic({ action: 'close', sessionId: opened.value.sessionId });
    assert.equal(closed.ok, false);
    assert.equal(closed.error.code, 'logic/state-unknown');
    assert.equal(services.logic.sessions().length, 1);
    assert.equal((await open()).ok, false);
    assert.equal((await select(token, second.key)).ok, false);
    const stop = await ui.stop(token);
    assert.equal(stop.ok, false);
    assert.equal(stop.value.accepted, true);
    assert.equal(stop.value.stopped, false);
    assert.deepEqual(await ui.stop(token), stop);
    assert.equal(services.logic.sessions()[0].quarantined, true);
    assert.deepEqual((await stopAudit()).sort(), [['accepted', 'succeeded'], ['unconfirmed', 'failed']]);
    assert.equal(services.logic.sessions().length, 1);
    assert.deepEqual(counts(), { reads: 0, opens: 1, closes: 1 });
  }
});

test('STOP is accepted during a hung open and expiry or switch also fence late transports', { timeout: 10000 }, async t => {
  for (const reason of ['stop', 'expire', 'switch']) {
    const entered = Promise.withResolvers(), resume = Promise.withResolvers();
    const { ui, services, launch, request, select, key, counts, second, expire, released } = await fixture(t, {
      beforeOpen() { entered.resolve(); return resume.promise; },
    });
    const { token } = launch();
    const { generation } = (await select(token)).value;
    const opening = request(token, 'logic.session', generation,
      { projectKey: key, action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A });
    await entered.promise;
    if (reason === 'stop') {
      const accepted = await ui.stop(token);
      assert.equal(accepted.value.accepted, true);
      assert.equal(accepted.value.stopped, false);
      assert.equal(accepted.value.captureState, 'stopping');
      assert.equal((await select(token)).ok, false);
    } else {
      if (reason === 'expire') expire();
      assert.equal((await select(token, second.key)).ok, false);
    }
    assert.equal(counts().closes, 0);
    resume.resolve();
    assert.equal((await opening).ok, false);
    await released.promise;
    assert.equal(services.logic.sessions().length, 0);
    assert.equal(counts().closes, 1);
    assert.equal((await request(token, 'bench.list', generation)).ok, false);
    if (reason === 'stop') assert.equal((await ui.stop(token)).value.stopped, true);
    if (reason === 'switch') assert.equal((await select(token, second.key)).ok, true);
  }
});
