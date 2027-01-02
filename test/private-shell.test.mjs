import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHostServices } from '../app/services.mjs';
import { createFakeProbeTransport, sampleDevice, SERIAL_A } from './logic-test-helpers.mjs';
import { makeBench } from './bench-registry-harness.mjs';

test('production Host private frames bind, read back four slots, unbind and STOP Logic', {
  skip: process.platform !== 'win32' || process.arch !== 'x64' ? 'Requires Windows x64 private pipe' : false, timeout: 30000,
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shell-services-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
  const image = join(root, 'SkylightShell.exe');
  execFileSync('gcc', [join(import.meta.dirname, 'bench-shell-child.c'), '-o', image]);
  const actions = ['bench.bind', 'bench.list', 'bench.unbind', 'logic.session open',
    'logic.capture start_stream', 'logic.capture stop', 'logic.read samples', 'logic.session close', 'logic.session open', 'logic.capture start_stream'];
  writeFileSync(join(root, 'fixture.txt'), 'r' + actions.map((a, i) => (i + 1) + ' ' + a + '\n').join(''));
  let project, selection, reply, cleaned = 0;
  const transport = () => createFakeProbeTransport().transport;
  const roles = ['probe', 'serial', 'power', 'logic'];
  const ids = roles.map((role, i) => 'UNIT00' + i);
  const bindings = roles.map((role, i) => ({ role, stableDeviceId: 'bench-v1:' + role + ':usb-serial:' + ids[i],
    identitySource: 'usb-descriptor-serial' }));
  const { targetId, profileRef, alias } = makeBench();
  const services = createHostServices({
    dataDir: join(root, 'data'), logsDir: join(root, 'logs'),
    env: { SKYLIGHT_BENCH_LIST: '1', SKYLIGHT_BENCH_BIND: '1', DSH_REAL_SERIAL_PORT: '__SKYLIGHT_CI_NO_DEVICE__' },
    benchReadDeviceDirectory: async () => roles.map((role, i) => ({ role, online: true,
      evidence: { kind: 'usb-serial', serial: ids[i], identitySource: 'usb-descriptor-serial' },
      debug: { targetRef: targetId, targetVerified: true } })),
    logicMcpEnabled: true, logicEnumerateDevices: async () => [sampleDevice()],
    logicTransportFactory: async () => transport(),
    privateShell: {
      installRoot: root, sha256: createHash('sha256').update(readFileSync(image)).digest('hex'),
      trustedInstall: file => file === image, withExclusiveLaunch(run) { run(); return true; },
      currentProject: () => project, selectedArguments: () => selection,
      authorizeDevice: ctx => ctx.projectKey === project.projectKey, cleanup: () => { cleaned++; },
      publish: event => reply.resolve(event),
    },
  });
  t.after(() => services.dispose());
  const { key } = await services.projects.create({ name: 'Lab', folders: [root] });
  project = Object.freeze({ projectKey: key, folder: root, signal: new AbortController().signal });
  const handle = await services.privateShell.open();
  let index = 0;
  async function send(args) {
    selection = args;
    reply = Promise.withResolvers();
    writeFileSync(join(root, 'frame-' + index), '');
    const event = await Promise.race([reply.promise, handle.closed]);
    assert.equal(event.projectKey, key, JSON.stringify(event));
    assert.equal([event.action, event.operation].filter(Boolean).join(' '), actions[index++]);
    assert.equal(event.result.ok, true, JSON.stringify(event.result));
    return event.result;
  }
  const bound = await send({ targetId, profileRef, alias, bindings, expectedRevision: 0 });
  assert.equal(bound.inventory.value.benches[0].bindings.length, 4);
  const listed = await send({});
  assert.deepEqual(listed.value.benches[0].bindings, bound.inventory.value.benches[0].bindings);
  const removed = await send({ benchId: bound.value.benchId, expectedRevision: bound.value.bindingRevision });
  assert.deepEqual(removed.inventory.value.benches, []);
  const { sessionId } = (await send({ deviceRef: 'skylight-probe:' + SERIAL_A })).value;
  await send({ sessionId, config: { width: 8, clkSrc: 1, sampleCount: 64 } });
  assert.equal((await send({ sessionId })).value.captureState, 'stream_stopped');
  await send({ sessionId, limit: 16 });
  await send({ sessionId });
  const reopened = await send({ deviceRef: 'skylight-probe:' + SERIAL_A });
  await send({ sessionId: reopened.value.sessionId, config: { width: 8, clkSrc: 1, sampleCount: 64 } });
  assert.equal(services.logic.sessions().length, 1);
  services.controlAuthorizer.revoke({ level: 'project', projectKey: 'another' });
  assert.equal(cleaned, 0);
  services.controlAuthorizer.revoke({ level: 'project', projectKey: key });
  assert.equal(cleaned, 1);
  assert.equal(services.logic.sessions().length, 0);
  await handle.closed;
  await assert.rejects(services.privateShell.open());
});
