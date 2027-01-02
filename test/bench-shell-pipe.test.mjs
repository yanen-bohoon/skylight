import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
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

  let project, controller, received, checks = 0;
  let allowed = true;
  let writable = false;
  function renew(ms) {
    controller = new AbortController();
    project = Object.freeze({
      projectKey: 'lab', folder: installRoot, signal: controller.signal,
      expiresAt: ms === undefined ? undefined : Date.now() + ms,
    });
    received = Promise.withResolvers();
  }
  function fixture(data = 's1 bench.list\n') {
    writeFileSync(path.join(installRoot, 'fixture.txt'), data);
  }
  const lookups = new WeakMap();
  const options = {
    installRoot, sha256,
    trustedInstall(file) { checks++; return file === image; },
    withExclusiveLaunch(launch) { launch(); return true; },
    currentProject: () => project,
    createGrants({ connection, authenticatedPipe, selector }) {
      lookups.set(connection, authenticatedPipe);
      const pipe = authenticatedPipe(connection);
      assert.ok(Object.isFrozen(pipe) && pipe.hostCreated && pipe.privatePipe && pipe.sameUser && pipe.sameLoginSession);
      assert.ok(Object.isFrozen(pipe.request) && Object.isFrozen(selector));
      assert.equal(pipe.request.connection, connection);
      assert.equal(pipe.request.session, pipe.session);
      assert.equal(pipe.request.selector, selector);
      assert.equal(authenticatedPipe(connection).request, pipe.request);
      let consumed = false;
      return {
        authenticatedShell: peer => authenticatedPipe(peer)?.session,
        hasAccess: (session, context) => pipe.isCurrent() && context.action === selector.action
          && session === pipe.session && options.hasAccess(session, context),
        hasWriteAccess: (session, context) => writable && pipe.isCurrent() && session === pipe.session
          && context.action === selector.action,
        commit(peer, context, start) {
          if (consumed || peer !== connection || !pipe.isCurrent()) return false;
          consumed = true;
          return start();
        },
      };
    },
    createBinding({ authenticatedShell, hasAccess }) {
      return {
        capture(peer, selector) {
          const session = authenticatedShell(peer);
          const { projectKey, generation, signal } = session;
          const context = Object.freeze({ projectKey, generation, signal, ...selector });
          return hasAccess(session, context) ? context : null;
        },
        async run(peer, ticket, handlers) {
          const prepared = await handlers.prepare(ticket);
          if (hasAccess(authenticatedShell(peer), ticket)) await handlers.commit(ticket, prepared);
        },
      };
    },
    hasAccess(session, context) {
      return allowed && session.generation === context.generation && session.signal === context.signal
        && session.projectKey === context.projectKey && session.actor === 'human' && session.kind === 'shell';
    },

    prepare(context) {
      received.resolve(context);
      return new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true }));
    },
    commit() { assert.fail('invalidated request reached commit'); },
  };
  const host = createBenchShellPipe(options);
  t.after(host.emergencyStop);
  renew();
  fixture();
  for (const change of [
    { installRoot: '.' }, { sha256: 'fake' }, { trustedInstall: () => false },
    { withExclusiveLaunch: () => true }, { withExclusiveLaunch: launch => { launch(); return false; } },
    { currentProject: () => ({ ...project }) }, { currentProject: () => ({ rootToken: 'fake' }) },
    ...[{ actor: 'agent' }, { agent: true }, { projectKey: ' lab' }, { folder: image }, { expiresAt: 0 }]
      .map(fields => {
        const invalid = Object.freeze({ ...project, ...fields });
        return { currentProject: () => invalid };
      }),
  ]) assert.throws(() => createBenchShellPipe({ ...options, ...change }).open(), /denied/);

  // Keep real process creation, corrupt only the child comparison evidence.
  const koffi = createRequire(import.meta.url)('koffi');
  const load = koffi.load;
  for (const mismatch of ['sid', 'logon', 'session']) {
    let injected = false;
    let queries = 0;
    const mock = t.mock.method(koffi, 'load', name => {
      const library = load(name);
      if (name !== 'advapi32.dll') return library;
      return { func(signature) {
        const native = library.func(signature);
        if (signature.includes('EqualSid') && mismatch === 'sid') return () => {
          injected = true;
          return 0;
        };
        if (!signature.includes('GetTokenInformation')) return native;
        return (...args) => {
          const ok = native(...args);
          if (++queries > 3 && args[1] === (mismatch === 'logon' ? 10 : 12) && mismatch !== 'sid') {
            injected = true;
            args[2][mismatch === 'logon' ? 8 : 0] ^= 1;
          }
          return ok;
        };
      } };
    });
    try {
      assert.throws(() => host.open(), /denied/);
      assert.ok(injected, mismatch);
    } finally { mock.mock.restore(); }
  }

  async function start(mode = 's', ms, frame = 'bench.list') {
    renew(ms);
    fixture(mode + '1 ' + frame + '\n');
    const before = checks;
    const session = host.open();
    assert.equal(checks, before + 1);
    assert.throws(() => host.open(), /denied/);
    const context = await Promise.race([received.promise, session.closed]);
    assert.equal(context.action, frame.split(' ')[0], String(context));
    assert.equal(context.operation, frame.split(' ')[1]);
    assert.equal(context.projectKey, 'lab');
    assert.equal(context.isCurrent(), true);
    const lookup = lookups.get(context.connection);
    const shell = lookup(context.connection).session;
    assert.ok(Object.isFrozen(shell) && shell.pid > 0 && shell.pid !== process.pid);
    assert.equal(shell.folder, installRoot);
    assert.equal(shell.generation, context.generation);
    assert.equal(lookup({ ...context.connection }), null);
    assert.equal(lookup({ ...shell, rootToken: 'fake' }), null);
    return { ...session, context };
  }
  // A second inheritable Host handle must not pass the launch allowlist.
  const kernel = koffi.load('kernel32.dll');
  const event = kernel.func('uint64 CreateEventW(void*, int, int, void*)')(null, 1, 0, null);
  assert.ok(event);
  const sentinel = path.join(installRoot, 'sentinel.txt');
  try {
    writeFileSync(sentinel, String(event));
    assert.ok(kernel.func('int SetHandleInformation(uint64, uint32, uint32)')(event, 1, 1));
    const isolated = await start();
    isolated.close();
    assert.equal(await isolated.closed, 'closed');
    assert.equal(kernel.func('uint32 WaitForSingleObject(uint64, uint32)')(event, 0), 258);
  } finally {
    kernel.func('int CloseHandle(uint64)')(event);
    rmSync(sentinel, { force: true });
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
  const next = await start('s', undefined, 'logic.session list');
  old.close();
  assert.equal(old.context.isCurrent(), false);
  assert.equal(lookups.get(old.context.connection)(old.context.connection), null);
  assert.ok(next.context.generation > old.context.generation);
  assert.equal(next.context.isCurrent(), true);
  project = Object.freeze({ ...project, projectKey: 'other' });
  assert.equal(next.context.isCurrent(), false);
  assert.equal(await next.closed, 'revoked');

  for (const data of ['{"rootToken":"fake"}', '{"kind":"shell","pid":1}', '{"event":"click","trusted":true}',
    'request 12', 'bench.list agent', 'logic.session', 'logic.capture fake', 'bench.list\nbench.bind', 'x'.repeat(1500)]) {
    renew();
    fixture('s1 ' + data + '\n');
    const session = host.open();
    assert.equal(await Promise.race([received.promise, session.closed]), 'protocol');
  }
  renew();
  fixture('s1 bench.bind\n');
  assert.equal(await Promise.race([received.promise, host.open().closed]), 'revoked');
  writable = true;
  const write = await start('s', undefined, 'bench.bind');
  writable = false;
  assert.equal(await write.closed, 'revoked');
  const invalid = await start();
  project = null;
  assert.equal(await invalid.closed, 'revoked');

  for (const race of ['none', 'prepare', 'commit', 'abort']) {
    renew();
    fixture();
    const gate = Promise.withResolvers();
    const finished = Promise.withResolvers();
    let commits = 0;
    const local = createBenchShellPipe({
      ...options,
      prepare(context) { received.resolve(context); return gate.promise; },
      commit(context, value) {
        assert.equal(context.start(() => ++commits), 1);
        assert.equal(context.start(() => ++commits), false);
        assert.equal(value, 123);
        assert.equal(context.isCurrent(), true);
        if (race === 'commit') allowed = false;
        finished.resolve();
      },
    });
    const run = local.open();
    const context = await received.promise;
    assert.equal(context.start(() => ++commits), false);
    if (race === 'prepare') allowed = false;
    if (race === 'abort') controller.abort();
    gate.resolve(123);
    if (race === 'none') {
      await finished.promise;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(context.isCurrent(), false);
      assert.equal(lookups.get(context.connection)(context.connection), null);
      run.close();
    }
    assert.equal(await run.closed, race === 'none' ? 'closed' : 'revoked');
    assert.equal(commits, ['none', 'commit'].includes(race) ? 1 : 0);
    allowed = true;
  }
  for (const frame of ['bench.list', '0 bench.list', '01 bench.list', '2 bench.list',
    '1 bench.list {"request":{}}', '1 bench.list {"selector":"bench.bind"}']) {
    renew();
    fixture('s' + frame + '\n');
    assert.equal(await Promise.race([received.promise, host.open().closed]), 'protocol');
  }

  // Repeat the same frame after commit, then send a genuine second request
  // for the same action. Reusing its number with another action must fail.
  renew();
  fixture('r1 bench.list\n1 bench.list\n2 bench.list\n2 bench.bind\n');
  const requests = [];
  const effects = [];
  const committed = [Promise.withResolvers(), Promise.withResolvers()];
  const replay = createBenchShellPipe({
    ...options,
    createGrants(deps) {
      requests.push(deps.authenticatedPipe(deps.connection).request);
      return options.createGrants(deps);
    },
    prepare: ctx => ctx.action,
    commit(ctx, action) {
      ctx.start(() => effects.push(action));
      ctx.start(() => effects.push('duplicate'));
      committed[effects.length - 1]?.resolve();
    },
  });
  const run = replay.open();
  const release = index => writeFileSync(path.join(installRoot, 'frame-' + index), '');
  try {
    release(0);
    await Promise.race([committed[0].promise, run.closed]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(effects, ['bench.list']);
    assert.equal(requests.length, 1);
    release(1);
    release(2);
    await Promise.race([committed[1].promise, run.closed]);
    await new Promise(resolve => setImmediate(resolve));
    release(3);
    assert.equal(await run.closed, 'protocol');
    assert.deepEqual(effects, ['bench.list', 'bench.list']);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[0], requests[1]);
    assert.equal(requests[0].connection, requests[1].connection);
    assert.equal(requests[0].session, requests[1].session);
  } finally { run.close(); }
  const last = await start();
  host.emergencyStop();
  assert.equal(last.context.signal.aborted, true);
  assert.equal(await last.closed, 'emergency-stop');
  assert.throws(() => host.open(), /denied/);
});
