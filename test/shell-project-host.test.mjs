import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProjectRegistry } from '../host/project-registry.js';
import { createShellProjectHost } from '../host/shell-project-host.js';

async function fixture(t) {
  const folder = realpathSync.native(mkdtempSync(join(tmpdir(), 'shell-host-')));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10 }));
  let data;
  const projects = new ProjectRegistry({ documentStore: {
    read: async () => structuredClone(data), write: async value => { data = structuredClone(value); },
  } });
  const { key: projectKey } = await projects.create({ name: 'Lab', folders: [folder] });
  const project = Object.freeze({ projectKey, folder, signal: new AbortController().signal });
  const events = [], effects = [], cleaned = [];
  const options = {
    projects, currentProject: () => project,
    audit: { recordBestEffort: event => events.push(event) },
    prepare: ctx => ({ key: ctx.projectKey }),
    authorizeDevice: (ctx, device) => device.key === ctx.projectKey,
    commit: (ctx, device) => ctx.start(() => {
      effects.push([ctx.action, ctx.operation, device.key]);
      return { ok: true };
    }),
    cleanup: session => cleaned.push(session),
    createBenchShellPipe() { throw new Error('unexpected launch'); },
    createShellProjectGrants() { throw new Error('unexpected grant'); },
  };
  return { options, project, events, effects, cleaned };
}

test('no defaults, caller project, or launch across pending registry changes', async t => {
  assert.throws(() => createShellProjectHost(), /incomplete/);
  const { options, project } = await fixture(t);
  const host = createShellProjectHost(options);
  await assert.rejects(host.open({ projectKey: project.projectKey }), /denied/);
  const pending = host.open();
  const change = host.registry.rename({ key: project.projectKey, name: 'Other' });
  await assert.rejects(host.open(), /denied/);
  await assert.rejects(pending, /registration changed/);
  await change;
  host.emergencyStop();
  await assert.rejects(host.open(), /denied/);
});

test('one frozen registration per launch, revoked before even a rejected write', async t => {
  const { options, project, cleaned } = await fixture(t);
  let hooks, read;
  const closed = Promise.withResolvers();
  const controller = new AbortController();
  const session = { signal: controller.signal };
  const host = createShellProjectHost({
    ...options,
    createBenchShellPipe(input) {
      hooks = input;
      return { open: () => ({ closed: closed.promise, close() {
        controller.abort();
        closed.resolve();
      } }) };
    },
    createShellProjectGrants({ registeredProjects }) { read = registeredProjects; return {}; },
  });
  await host.open();
  hooks.createGrants({ authenticatedPipe: () => ({ session }) });
  const rows = read();
  assert.equal(read(), rows);
  assert.ok(Object.isFrozen(rows) && Object.isFrozen(rows[0]) && Object.isFrozen(rows[0].folders));
  assert.deepEqual(rows[0].folders, [project.folder]);
  const rejected = host.registry.delete('missing');
  assert.equal(read(), null);
  assert.equal(hooks.currentProject(), null);
  assert.deepEqual(cleaned, [session]);
  await assert.rejects(rejected);
});

test('cleanup starts synchronously and unconfirmed release prevents reuse', async t => {
  const { options } = await fixture(t);
  const pending = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const host = createShellProjectHost({
    ...options,
    cleanup() { calls++; return pending.promise; },
    createShellProjectGrants: () => ({}),
    createBenchShellPipe({ createGrants }) {
      const session = { signal: controller.signal };
      return { open() {
        for (let i = 0; i < 2; i++) createGrants({ authenticatedPipe: () => ({ session }) });
        return { closed: closed.promise, close() { controller.abort(); closed.resolve(); } };
      } };
    },
  });
  await host.open();
  host.invalidate();
  assert.equal(calls, 1);
  await assert.rejects(host.open(), /denied/);
  pending.reject(new Error('release failed'));
  await closed.promise;
  await assert.rejects(host.open(), /denied/);
});

const available = process.platform === 'win32' && process.arch === 'x64'
  && ['../host/bench-shell-pipe.js', '../host/shell-project-grants.js', 'bench-shell-child.c']
    .every(file => existsSync(new URL(file, import.meta.url)));

test('private Windows child through local grants and binding to isolated handlers', {
  skip: available ? false : 'requires Windows x64 and both private Shell modules with child fixture',
  timeout: 20000,
}, async t => {
  const { createBenchShellPipe } = await import('../host/bench-shell-pipe.js');
  const { createShellProjectGrants } = await import('../host/shell-project-grants.js');
  const { options, project, effects, events, cleaned } = await fixture(t);
  const installRoot = project.folder;
  const image = join(installRoot, 'SkylightShell.exe');
  execFileSync('gcc', [join(import.meta.dirname, 'bench-shell-child.c'), '-o', image]);
  let recorded, entered, checks, mode;
  const host = createShellProjectHost({
    ...options, createBenchShellPipe, createShellProjectGrants, installRoot,
    sha256: createHash('sha256').update(readFileSync(image)).digest('hex'),
    trustedInstall: path => path === image,
    withExclusiveLaunch(launch) { launch(); return true; },
    audit: { recordBestEffort(event) { events.push(event); recorded.resolve(event); } },
    prepare(ctx) {
      entered.resolve(ctx);
      return mode === 'wait' ? new Promise(() => {}) : options.prepare(ctx);
    },
    authorizeDevice(ctx, device) {
      checks++;
      return mode !== 'deny' && (mode !== 'revoke' || checks === 1) && options.authorizeDevice(ctx, device);
    },
  });
  t.after(() => host.emergencyStop());
  async function frame(action, behavior) {
    checks = 0;
    mode = behavior;
    entered = Promise.withResolvers();
    recorded = Promise.withResolvers();
    writeFileSync(join(installRoot, 'fixture.txt'), 's1 ' + action + '\n');
    const handle = await host.open();
    if (behavior === 'wait') {
      const ctx = await entered.promise;
      assert.equal(ctx.start, undefined);
      const change = options.projects.rename({ key: project.projectKey, name: 'Changed' });
      assert.ok(ctx.signal.aborted);
      await change;
    }
    const event = await recorded.promise;
    handle.close();
    await handle.closed;
    assert.equal(event.project, project.projectKey);
    assert.equal(event.client.kind, 'shell');
    assert.equal(event.action, action.split(' ')[0]);
    assert.equal(cleaned.length, events.length);
    return event.outcome;
  }
  for (const action of ['bench.identify', 'logic.session open']) {
    assert.equal(await frame(action), 'succeeded');
    assert.equal(checks, 2);
    assert.equal(await frame(action, 'deny'), 'blocked');
    assert.equal(await frame(action, 'revoke'), 'blocked');
  }
  assert.equal(await frame('bench.bind'), 'blocked');
  assert.equal(await frame('bench.unbind'), 'blocked');
  assert.equal(await frame('logic.read samples', 'wait'), 'blocked');
  assert.deepEqual(effects, [['bench.identify', undefined, project.projectKey],
    ['logic.session', 'open', project.projectKey]]);
  assert.equal(events.length, 9);
});

test('a throwing emergency stop still aborts the session and closes once', async t => {
  const { options, cleaned } = await fixture(t);
  const controller = new AbortController();
  const closed = Promise.withResolvers();
  const session = { signal: controller.signal };
  const host = createShellProjectHost({
    ...options, createShellProjectGrants: () => ({}),
    createBenchShellPipe({ createGrants }) {
      return {
        open() {
          createGrants({ authenticatedPipe: () => ({ session }) });
          return { closed: closed.promise, close() { controller.abort(); closed.resolve(); } };
        },
        emergencyStop() { throw new Error('stop failed'); },
      };
    },
  });
  await host.open();
  assert.throws(() => host.emergencyStop(), /stop failed/);
  assert.equal(session.signal.aborted, true);
  assert.deepEqual(cleaned, [session]);
  await assert.rejects(host.open(), /denied/);
});

test('final device revocation independently blocks all effects and records one denial', { skip: !available }, async t => {
  const { options, project, events, effects } = await fixture(t);
  const installRoot = project.folder;
  const image = join(installRoot, 'SkylightShell.exe');
  execFileSync('gcc', [join(import.meta.dirname, 'bench-shell-child.c'), '-o', image]);
  writeFileSync(join(installRoot, 'fixture.txt'), 's1 bench.identify\n');
  const done = Promise.withResolvers();
  let checks = 0;
  const host = createShellProjectHost({
    ...options, createBenchShellPipe: undefined, createShellProjectGrants: undefined,
    installRoot, sha256: createHash('sha256').update(readFileSync(image)).digest('hex'),
    trustedInstall: file => file === image, withExclusiveLaunch(run) { run(); return true; },
    authorizeDevice: () => ++checks === 1,
    audit: { recordBestEffort(event) { events.push(event); done.resolve(); } },
  });
  t.after(() => host.emergencyStop());
  const handle = await host.open();
  await Promise.race([handle.closed, done.promise]);
  handle.close();
  await handle.closed;
  assert.equal(checks, 2);
  assert.deepEqual(effects, []);
  assert.deepEqual(events.map(e => [e.outcome, e.code]), [['blocked', 'session/scope-required']]);
});

test('unconfirmed Windows cleanup aborts the signal and poisons all factories in that process', {
  skip: !available, timeout: 20000,
}, async t => {
  const { project } = await fixture(t);
  const image = join(project.folder, 'SkylightShell.exe');
  execFileSync('gcc', [join(import.meta.dirname, 'bench-shell-child.c'), '-o', image]);
  writeFileSync(join(project.folder, 'fixture.txt'), 's1 bench.list\n');
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { createRequire } from 'node:module';
    import assert from 'node:assert/strict';
    import { createShellProjectHost } from './host/shell-project-host.js';
    const require = createRequire(import.meta.url);
    const koffi = require('koffi');
    const load = koffi.load;
    koffi.load = (...args) => {
      const lib = load(...args);
      return { func(signature) {
        const fn = lib.func(signature);
        if (!signature.includes('WaitForSingleObject')) return fn;
        return (handle, ms) => {
          const actual = fn(handle, ms);
          return ms === 1000 ? 258 : actual;
        };
      } };
    };
    const folder = process.argv[1];
    const project = Object.freeze({ projectKey: 'lab', folder, signal: new AbortController().signal });
    let signal, launches = 0;
    const ready = Promise.withResolvers();
    const options = {
      installRoot: folder, sha256: process.argv[2], trustedInstall: () => true,
      withExclusiveLaunch(run) { launches++; run(); return true; },
      projects: { list: () => [{ key: 'lab', folders: [folder] }] },
      currentProject: () => project, cleanup() {}, audit: { recordBestEffort() {} },
      prepare(ctx) { signal = ctx.signal; ready.resolve(); }, authorizeDevice: () => true,
      commit(ctx) { return ctx.start(() => ({ ok: true })); },
    };
    const host = createShellProjectHost(options);
    const handle = await host.open();
    await Promise.race([ready.promise, handle.closed]);
    handle.close();
    assert.equal(await handle.closed, 'cleanup-unconfirmed');
    assert.equal(signal.aborted, true);
    await assert.rejects(createShellProjectHost(options).open(), /denied/);
    assert.equal(launches, 1);
  `, project.folder, createHash('sha256').update(readFileSync(image)).digest('hex')],
  { cwd: join(import.meta.dirname, '..'), timeout: 15000 });
});
