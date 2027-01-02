import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBenchShellPipe } from '../host/bench-shell-pipe.js';

test('unverified launch has no fallback or request entry', () => {
  const host = createBenchShellPipe({});
  assert.deepEqual(Object.keys(host), ['open', 'emergencyStop']);
  assert.throws(() => host.open({ rootToken: 'fake', kind: 'shell' }), /denied/);
  assert.throws(() => host.open(), /denied/);
});

test('private shell with a real, device-free Windows child', {
  timeout: 30000,
}, async t => {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    return t.skip('The private pipe launcher uses Windows x64 STARTUPINFOEXW layouts');
  }
  const compiler = spawnSync('gcc', ['-dumpmachine'], { encoding: 'utf8' });
  if (compiler.error?.code === 'ENOENT') {
    return t.skip('GCC is required to compile the device-free Windows child fixture');
  }
  assert.ifError(compiler.error);
  assert.equal(compiler.status, 0, compiler.stderr);
  const installRoot = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'bench-shell-')));
  const image = path.join(installRoot, 'SkylightShell.exe');
  t.after(() => rmSync(installRoot, { recursive: true, force: true, maxRetries: 10 }));
  execFileSync('gcc', [path.join(import.meta.dirname, 'bench-shell-child.c'), '-o', image]);
  const sha256 = createHash('sha256').update(readFileSync(image)).digest('hex');
  const previous = process.env.BENCH_TEST_SECRET;
  process.env.BENCH_TEST_SECRET = 'must not leak';
  t.after(() => {
    if (previous === undefined) delete process.env.BENCH_TEST_SECRET;
    else process.env.BENCH_TEST_SECRET = previous;
  });

  let grant, controller, received, checks = 0;
  function renew(ms = 8000) {
    controller = new AbortController();
    grant = { project: 'lab', expiresAt: Date.now() + ms, signal: controller.signal };
    received = Promise.withResolvers();
  }
  function fixture(data = 'srequest 12\n') {
    writeFileSync(path.join(installRoot, 'fixture.txt'), data);
  }
  const options = {
    installRoot, sha256,
    trustedInstall(file) { checks++; return file === image; },
    withExclusiveLaunch: launch => launch(),
    currentGrant: () => grant,
    onRequest(choice, context) {
      received.resolve({ choice, context });
      return new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
    },
  };
  const host = createBenchShellPipe(options);
  t.after(host.emergencyStop);
  renew();
  fixture();
  for (const change of [
    { installRoot: '.' }, { sha256: 'fake' }, { trustedInstall: () => false },
    { withExclusiveLaunch: () => {} }, { currentGrant: () => ({ ...grant }) },
    { currentGrant: () => ({ rootToken: 'fake' }) },
  ]) assert.throws(() => createBenchShellPipe({ ...options, ...change }).open(), /denied/);

  async function start(mode = 's', ms) {
    renew(ms);
    fixture(mode + 'request 12\n');
    const before = checks;
    const session = host.open();
    assert.equal(checks, before + 1);
    assert.throws(() => host.open(), /denied/);
    const request = await Promise.race([received.promise, session.closed]);
    assert.equal(request.choice, 12, String(request));
    assert.equal(request.context.project, 'lab');
    assert.equal(request.context.isCurrent(), true);
    return { ...session, ...request };
  }
  for (const [mode, reason] of [['d', 'disconnect'], ['x', 'exit'], ['s', 'expired']]) {
    const session = await start(mode, reason === 'expired' ? 700 : undefined);
    assert.equal(await session.closed, reason);
    assert.equal(session.context.signal.aborted, true);
    assert.equal(session.context.isCurrent(), false);
  }
  const old = await start();
  controller.abort();
  assert.equal(old.context.signal.aborted, true);
  assert.equal(await old.closed, 'revoked');
  const next = await start();
  old.close();
  assert.equal(old.context.isCurrent(), false);
  assert.equal(next.context.isCurrent(), true);
  grant = { ...grant, project: 'other' };
  assert.equal(next.context.isCurrent(), false);
  assert.equal(await next.closed, 'revoked');

  for (const data of ['{"rootToken":"fake"}', '{"kind":"shell","pid":1}', '{"event":"click","trusted":true}', 'request 1 extra', 'x'.repeat(1500)]) {
    renew();
    fixture('s' + data + '\n');
    const session = host.open();
    assert.equal(await Promise.race([received.promise, session.closed]), 'protocol');
  }
  const last = await start();
  host.emergencyStop();
  assert.equal(last.context.signal.aborted, true);
  assert.equal(await last.closed, 'emergency-stop');
  assert.throws(() => host.open(), /denied/);
});
