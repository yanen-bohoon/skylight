// Node 24. Each phase is a separate Host process. Intercept only OS USB and process boundaries.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import cp from 'node:child_process';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const [, , phase, home] = process.argv;
if (!phase) {
  const root = mkdtempSync(join(tmpdir(), 'offline-A-'));
  const isolated = new Set(['wideAll', 'wideMixed', 'persistedAll', 'persistedMixed',
    'oldMain', 'oldCleanup', 'oldRevoke', 'oldOrdinary']);
  try {
    for (const name of ['disabled', 'scope', 'external', 'race', 'restart', 'eio', 'reordered',
      ...['entry', 'before', 'halt', 'read'].flatMap(key => [key + '-none', key + '-clean']), 'halt-resume',
      ...isolated]) {
      const result = cp.spawnSync(process.execPath, [fileURLToPath(import.meta.url), name,
        name.includes('-') || isolated.has(name) ? join(root, name) : root],
        { stdio: 'inherit', timeout: 35000 });
      if (result.status !== 0) process.exitCode = 1;
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
} else {
  fs.mkdirSync(home, { recursive: true });
  const ledger = join(home, 'debug-request-ledger.json');
  const original = fs.readFileSync;
  const bytes = () => original(ledger);
  const previous = phase === 'eio' ? bytes() : null;
  if (previous) fs.readFileSync = (file, ...args) => {
    if (file === ledger) throw Object.assign(new Error('read fault'), { code: 'EIO' });
    return original(file, ...args);
  };
  const [point, right] = phase.split('-');
  const trigger = { before: 'esp32s3.cpu0 curstate', halt: 'halt', read: 'reg pc',
    wideAll: 'halt', wideMixed: 'halt', persistedAll: 'halt', persistedMixed: 'halt',
    oldCleanup: 'halt' }[point];
  const mac = 'CC:68:C7:8D:B4:0C', deviceId = 'esp32s3:' + mac, projectKey = 'project-a';
  const port = { path: 'COM91', vendorId: '303A', productId: '1001', serialNumber: mac };
  let ports = [port, { ...port, path: 'COM92', serialNumber: 'AA:BB:CC:DD:EE:FF' },
    { ...port, path: 'COM93', vendorId: '1234' }];
  let lists = 0, starts = 0;
  globalThis.fakeList = async () => { lists++; return ports; };
  registerHooks({ resolve(specifier, context, next) {
    if (specifier === 'serialport') return { shortCircuit: true,
      url: 'data:text/javascript,export class SerialPort { static list() {return globalThis.fakeList()} }' };
    return next(specifier, context);
  } });
  const command = join(home, 'offline-only.exe'), commands = [];
  const spawn = cp.spawn;
  cp.spawn = (exe, args, opts) => {
    starts++;
    assert.equal(exe, command);
    assert.ok(args.includes('adapter serial ' + mac));
    const child = spawn(process.execPath, [resolve('test/fixtures/debug-fake-openocd.mjs'), ...args], { ...opts, env: { ...opts.env, FAKE_DELAY_COMMAND: trigger ?? '' } });
    let buffer = '';
    child.stderr.on('data', data => {
      buffer += data;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) if (line.includes('[fake] cmd ')) commands.push(line.split('[fake] cmd ')[1].split(' examined=')[0]);
    });
    return child;
  };
  syncBuiltinESMExports();
  const { createHostServices } = await import('../../../app/services.mjs');
  const { createHostServer } = await import('../../../host/host-server.js');
  const { actionHarness, ROOT_TOKEN } = await import('../../../test/action-harness.mjs');
  const grant = { id: 'test-A', projectKey, deviceId, actions: ['connect','capture'], impact: ['connect','capture'],
    expiresAt: Date.now() + 300000 };
  const env = { SKYLIGHT_HOME: home, SKYLIGHT_DEBUG_GRANTS: JSON.stringify([{ ...grant, id: 'dev' }]),
    FAKE_OPENOCD_MODE: phase === 'external' ? 'split-race-probe' : phase === 'unknown' ? 'hang-read' : 'normal',
    SKYLIGHT_DEBUG_OPENOCD: phase === 'disabled' ? '0' : '1', SKYLIGHT_OPENOCD_PATH: command };
  const services = createHostServices({ env, dataDir: home, logsDir: join(home, 'logs') });
  const { dispatcher, clients, tokenForProject } = actionHarness({ services });
  if (phase === 'reordered') tokenForProject('other', 'mcp');
  const token = tokenForProject(projectKey, 'mcp');
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const url = 'http://127.0.0.1:' + await host.listen();
  const post = async (path, body, auth) => (await fetch(url + path, { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-skylight-token': auth }, body: JSON.stringify(body) })).json();
  const rpc = (decision, auth = ROOT_TOKEN, kind = 'shell', approval = grant) => post('/rpc',
    { action: 'debug.approval', client: { kind, pid: 1 }, params: { projectKey, decision, grant: approval } }, auth);
  let seq = 0;
  const call = async (args, project = projectKey, auth = token) => {
    const result = await post('/mcp?token=' + encodeURIComponent(auth), { jsonrpc: '2.0', id: ++seq, method: 'tools/call',
      params: { name: args.action === 'capture' ? 'debug_control' : 'debug_session', arguments: { project, ...args } } }, auth);
    assert.ok(result.result, JSON.stringify(result));
    return JSON.parse(result.result.content[0].text);
  };
  const probes = { action: 'probes' };
  const open = { action: 'open', deviceRef: deviceId, probeRef: 'usb-serial:COM91', profileRef: 'esp32s3',
    grantRef: grant.id, requestId: 'open-' + phase };
  const check = r => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
  const deny = r => { assert.equal(r.ok, false, JSON.stringify(r)); return r.error; };
  const disk = file => JSON.parse(readFileSync(join(home, file + '.json'), 'utf8')).entries;
  const log = details => console.log(JSON.stringify({ phase, pid: process.pid, lists, starts, commands, ...details }));
  try {
    if (phase === 'race') {
      // Construct loser first, hold winner bind across the loser shutdown.
      const winner = net.createServer();
      const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\offline-A-' + process.pid : join(home, 'host.sock');
      await new Promise(done => winner.listen(pipe, done));
      try {
        const run = cp.spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'unknown', home],
          { stdio: 'inherit', timeout: 35000 });
        assert.equal(run.status, 0);
        const snapshot = bytes();
        const loser = net.createServer();
        await assert.rejects(new Promise((done, reject) => {
          loser.on('error', reject).listen(pipe, done);
        }), { code: 'EADDRINUSE' });
        await services.dispose();
        assert.deepEqual(bytes(), snapshot);
        log({ bind: 'EADDRINUSE', unchanged: true });
      } finally { winner.close(); }
    } else if (phase === 'eio' || phase === 'contender') {
      const reason = deny(await call(open)).details.reason;
      assert.equal(reason, 'request-ledger-unreadable');
      assert.equal(starts, 0);
      log({ reason });
    } else if (right) {
      check(await rpc('approve'));
      let cleanApproval = null;
      if (right !== 'none') {
        cleanApproval = await rpc('approve', ROOT_TOKEN, 'shell', {
          ...grant, id: 'clean', actions: [right === 'resume' ? 'resume' : 'cleanup'], impact: ['control'],
        });
        if (cleanApproval.ok !== true) log({ cleanApproval: cleanApproval.error?.code ?? 'rejected' });
        else check(cleanApproval);
      }
      const { sessionId, generation } = check(await call(open)).session;
      const request = { action: 'capture', sessionId, generation, requestId: phase, grantRef: grant.id,
        ...(right === 'none' ? {} : { cleanupGrantRef: 'clean' }),
        maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] };
      let pending;
      if (trigger) {
        pending = call(request);
        const deadline = Date.now() + 3000;
        while (!commands.includes(trigger) && Date.now() < deadline) await new Promise(done => setTimeout(done, 2));
        assert.ok(commands.includes(trigger));
      }
      check(await rpc('revoke'));
      const boundary = commands.length;
      if (trigger) assert.equal(commands.at(-1), trigger);
      const result = await (pending ?? call(request));
      const tail = commands.slice(boundary);
      log({ tail, after: result.after, restore: result.restore, reason: result.error?.details?.reason });
      deny(result);
      const cleanup = right === 'clean' && ['halt','read'].includes(point);
      if (right !== 'none') assert.equal(cleanApproval.ok, true, JSON.stringify(cleanApproval));
      const state = 'esp32s3.cpu0 curstate';
      assert.deepEqual(tail, cleanup ? [...(point === 'halt' ? [state] : []), state, 'resume', state] : []);
      if (cleanup) assert.equal(result.restore, 'resumed');
      else if (['halt','read'].includes(point)) assert.equal(result.error.details.warning, 'manual-intervention-required');
    } else if (phase === 'disabled' || phase === 'scope') {
      const visible = check(await call(probes)).probes;
      log({ visible });
      assert.deepEqual(visible, []);
      if (phase === 'disabled') {
        deny(await call(open));
        assert.equal(lists, 0);
      } else {
        assert.equal(deny(await call({ ...open, grantRef: 'dev' })).details.reason, 'grant-not-found');
        assert.equal(deny(await rpc('approve', token)).code, 'host/unauthorized');
        assert.equal(deny(await rpc('approve', ROOT_TOKEN, 'cli')).code, 'host/unauthorized');
        check(await rpc('approve'));
        const allowed = check(await call(probes)).probes;
        assert.deepEqual(allowed.map(p => p.probeRef), [open.probeRef]);
        assert.deepEqual(check(await call(probes, 'other', tokenForProject('other','mcp'))).probes, []);
        for (const [name, candidates] of Object.entries({
          wrong: [ { ...port, serialNumber: 'AA:BB:CC:DD:EE:FF' } ], missing: [{ ...port, serialNumber: null }],
          wrongVendor: [{ ...port, vendorId: '1234' }], duplicate: [port, port], ambiguous: [port, { ...port, path: 'COM94' }],
        })) {
          ports = candidates;
          const error = deny(await call({ ...open, requestId: name }));
          log({ name, reason: error.details.reason });
          assert.equal(error.code, 'permission_denied');
          assert.deepEqual(check(await call(probes)).probes, []);
        }
        check(await rpc('revoke'));
      }
      assert.equal(starts, 0);
      assert.equal(commands.length, 0);
    } else if (['wideAll', 'wideMixed', 'persistedAll', 'persistedMixed'].includes(phase)) {
      // 宽影响清理授权负例：签发拒绝（wide*）与已落盘宽授权使用时拒绝（persisted*）。
      const persisted = phase.startsWith('persisted');
      const impact = phase.endsWith('All') ? ['all'] : ['capture', 'control'];
      check(await rpc('approve'));
      if (persisted) {
        const approvalsFile = join(home, 'debug-approvals.json');
        const rows = JSON.parse(readFileSync(approvalsFile, 'utf8'));
        const at = Date.now();
        const wide = { id: 'clean', projectKey, deviceId, actions: ['cleanup'], impact,
          scope: 'device', issuedAt: at, expiresAt: at + 300000 };
        writeFileSync(approvalsFile, JSON.stringify([...rows, wide]) + '\n');
      } else {
        const denied = deny(await rpc('approve', ROOT_TOKEN, 'shell', {
          ...grant, id: 'clean', actions: ['cleanup'], impact,
        }));
        assert.equal(denied.code, 'invalid_argument');
        const approvalAudit = disk('host-audit').filter(row => row.action === 'debug.approval'
          && row.details.grantId === 'clean' && row.outcome === 'blocked');
        assert.ok(approvalAudit.length >= 1);
        assert.equal(approvalAudit.at(-1).details.grantResult, 'invalid-approval');
        const rows = JSON.parse(readFileSync(join(home, 'debug-approvals.json'), 'utf8'));
        assert.ok(!rows.some(row => row.id === 'clean'));
      }
      const { sessionId, generation } = check(await call(open)).session;
      const request = { action: 'capture', sessionId, generation, requestId: phase, grantRef: grant.id,
        cleanupGrantRef: 'clean', maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] };
      const pending = call(request);
      const deadline = Date.now() + 3000;
      while (!commands.includes('halt') && Date.now() < deadline) await new Promise(done => setTimeout(done, 2));
      assert.ok(commands.includes('halt'));
      check(await rpc('revoke'));
      const boundary = commands.length;
      assert.equal(commands.at(-1), 'halt');
      const result = await pending;
      const tail = commands.slice(boundary);
      const used = disk('host-audit').filter(row => row.details.grantId === 'clean' && row.details.grantResult === 'used');
      log({ persisted, impact, tail, after: result.after, restore: result.restore,
        warning: result.error?.details?.warning, reason: result.error?.details?.reason, cleanupUses: used.length });
      deny(result);
      assert.deepEqual(tail, []);
      assert.equal(result.after, 'unknown');
      assert.equal(result.restore, 'preserved');
      assert.equal(result.error.details.reason, 'capture-authorization-lost');
      assert.equal(result.error.details.warning, 'manual-intervention-required');
      assert.equal(used.length, 0);
      assert.ok(!commands.some(command => /^reg /.test(command)));
      assert.ok(!commands.includes('resume'));
      if (persisted) {
        const rows = JSON.parse(readFileSync(join(home, 'debug-approvals.json'), 'utf8'));
        assert.ok(rows.some(row => row.id === 'clean' && row.impact.join(',') === impact.join(',')));
      }
    } else if (['oldMain', 'oldCleanup', 'oldRevoke', 'oldOrdinary'].includes(phase)) {
      // 旧版签出的多动作清理授权 [cleanup,capture]+[all]：新版生产 grants() 不得让其作为
      // 普通 grantRef 或 cleanupGrantRef 使用；原始落盘记录保留，撤销仍可用。
      const approvalsFile = join(home, 'debug-approvals.json');
      const oldRecord = () => {
        const at = Date.now();
        return { id: 'clean', projectKey, deviceId, actions: ['cleanup', 'capture'], impact: ['all'],
          scope: 'device', issuedAt: at, expiresAt: at + 300000 };
      };
      const seedOld = () => {
        const rows = JSON.parse(readFileSync(approvalsFile, 'utf8'));
        const record = oldRecord();
        writeFileSync(approvalsFile, JSON.stringify([...rows.filter(row => row.id !== 'clean'), record]) + '\n');
        return record;
      };
      if (phase === 'oldRevoke') {
        writeFileSync(approvalsFile, JSON.stringify([oldRecord()]) + '\n');
        const revoked = check(await rpc('revoke', ROOT_TOKEN, 'shell', { id: 'clean' }));
        assert.equal(revoked.value.revoked, 'clean');
        const audit = disk('host-audit').filter(row => row.action === 'debug.approval'
          && row.outcome === 'succeeded' && row.details.grantResult === 'revoked');
        assert.equal(audit.length, 1);
        assert.equal(audit[0].details.grantId, 'clean');
        assert.equal(audit[0].details.actions, 'cleanup,capture');
        assert.equal(audit[0].details.impact, 'all');
        const remaining = JSON.parse(readFileSync(approvalsFile, 'utf8'));
        assert.ok(!remaining.some(row => row.id === 'clean'));
        const exact = check(await rpc('approve', ROOT_TOKEN, 'shell', {
          ...grant, id: 'clean', actions: ['cleanup'], impact: ['control'],
        }));
        assert.equal(exact.value.grant.id, 'clean');
        log({ revoked: revoked.value.revoked, auditActions: audit[0].details.actions,
          auditImpact: audit[0].details.impact, reapproved: exact.value.grant.actions });
      } else if (phase === 'oldOrdinary') {
        check(await rpc('approve'));
        check(await rpc('approve', ROOT_TOKEN, 'shell', {
          ...grant, id: 'clean', actions: ['capture'], impact: ['all'],
        }));
        const { sessionId, generation } = check(await call(open)).session;
        check(await rpc('revoke'));
        const boundary = commands.length;
        const result = await call({ action: 'capture', sessionId, generation, requestId: phase,
          grantRef: 'clean', maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] });
        const tail = commands.slice(boundary);
        const stored = JSON.parse(readFileSync(approvalsFile, 'utf8')).find(row => row.id === 'clean').actions;
        log({ tail, stored, ok: result.ok, after: result.after, restore: result.restore?.status });
        check(result);
        assert.deepEqual(stored, ['capture']);
        assert.equal(result.after, 'running');
        assert.equal(result.restore.status, 'resumed');
        assert.ok(tail.includes('halt') && tail.includes('reg pc') && tail.includes('resume'));
      } else {
        check(await rpc('approve'));
        seedOld();
        const { sessionId, generation } = check(await call(open)).session;
        if (phase === 'oldMain') {
          check(await rpc('revoke'));
          const boundary = commands.length;
          const result = await call({ action: 'capture', sessionId, generation, requestId: phase,
            grantRef: 'clean', maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] });
          const tail = commands.slice(boundary);
          const stored = JSON.parse(readFileSync(approvalsFile, 'utf8')).find(row => row.id === 'clean');
          const used = disk('host-audit').filter(row => row.details.grantId === 'clean'
            && row.details.grantResult === 'used' && row.details.stage === 'authorize-cleanup');
          log({ tail, ok: result.ok, code: result.error?.code, reason: result.error?.details?.reason,
            next: result.error?.next, storedActions: stored.actions, storedImpact: stored.impact,
            cleanupUses: used.length });
          const error = deny(result);
          assert.equal(error.code, 'permission_denied');
          assert.equal(error.details.reason, 'grant-not-found');
          assert.match(error.next, /request human approval/);
          assert.deepEqual(tail, []);
          assert.ok(!commands.some(command => /^(halt|reg |resume)/.test(command)));
          assert.deepEqual(stored.actions, ['cleanup', 'capture']);
          assert.deepEqual(stored.impact, ['all']);
          assert.equal(used.length, 0);
          let blocked = [];
          for (let attempt = 0; attempt < 100; attempt += 1) {
            blocked = disk('host-audit').filter(row => row.action === 'debug.control'
              && row.outcome === 'blocked' && row.details.grantId === 'clean');
            if (blocked.some(row => row.details.grantResult === 'grant-not-found')) break;
            await new Promise(done => setTimeout(done, 2));
          }
          assert.ok(blocked.some(row => row.details.grantResult === 'grant-not-found'));
        } else {
          const pending = call({ action: 'capture', sessionId, generation, requestId: phase,
            grantRef: grant.id, cleanupGrantRef: 'clean', maxPauseMs: 800,
            include: [{ kind: 'registers', names: ['pc'] }] });
          const deadline = Date.now() + 3000;
          while (!commands.includes('halt') && Date.now() < deadline) await new Promise(done => setTimeout(done, 2));
          assert.ok(commands.includes('halt'));
          check(await rpc('revoke'));
          const boundary = commands.length;
          assert.equal(commands.at(-1), 'halt');
          const result = await pending;
          const tail = commands.slice(boundary);
          const stored = JSON.parse(readFileSync(approvalsFile, 'utf8')).find(row => row.id === 'clean');
          const used = disk('host-audit').filter(row => row.details.grantId === 'clean'
            && row.details.grantResult === 'used' && row.details.stage === 'authorize-cleanup');
          log({ tail, after: result.after, restore: result.restore, warning: result.error?.details?.warning,
            reason: result.error?.details?.reason, storedActions: stored.actions,
            storedImpact: stored.impact, cleanupUses: used.length });
          deny(result);
          assert.deepEqual(tail, []);
          assert.equal(result.after, 'unknown');
          assert.equal(result.restore, 'preserved');
          assert.equal(result.error.details.reason, 'capture-authorization-lost');
          assert.equal(result.error.details.warning, 'manual-intervention-required');
          assert.equal(used.length, 0);
          assert.ok(!commands.some(command => /^reg /.test(command)));
          assert.ok(!commands.includes('resume'));
          assert.deepEqual(stored.actions, ['cleanup', 'capture']);
          assert.deepEqual(stored.impact, ['all']);
        }
      }
    } else {
      if (['external','unknown'].includes(phase)) check(await rpc('approve'));
      assert.equal(starts, 0);
      if (phase === 'restart' || phase === 'reordered') {
        const stale = deny(await call({ action: 'capture', sessionId: 'dbg-1', generation: 1,
          requestId: 'retry-A', grantRef: grant.id, maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] }));
        assert.equal(stale.code, 'stale_session');
        assert.equal(starts + commands.length, 0);
        log({ beforeExplicitOpen: stale.code });
      }
      const { sessionId, generation } = check(await call(open)).session;
      const capture = { action: 'capture', sessionId, generation, requestId: phase === 'external' ? 'external' : 'retry-A',
        grantRef: grant.id, maxPauseMs: 800, include: [{ kind: 'registers', names: ['pc'] }] };
      const before = commands.length;
      const result = await call(capture);
      const delta = commands.length - before;
      log({ delta, code: result.error?.code, reason: result.error?.details?.reason, ownership: result.ownership,
        after: result.after, restore: result.restore });
      const error = deny(result);
      if (phase === 'external') {
        assert.deepEqual([result.ownership, result.after, result.restore], ['external','halted','preserved']);
        check(await rpc('revoke'));
        const count = commands.length;
        assert.equal(deny(await call({ ...capture, requestId: 'revoked' })).details.reason, 'grant-not-found');
        assert.equal(commands.length, count);
        assert.deepEqual(check(await call(probes)).probes, []);
        const closed = check(await call({ action: 'close', sessionId, generation }));
        assert.equal(closed.finalCores[0].state, 'halted');
        assert.equal(commands.filter(c => /^halt/.test(c)).length, 1);
        assert.ok(!commands.some(c => /^(resume|reg |reset)/.test(c)));
        log({ cleanup: closed.cleanup, final: closed.finalCores[0].state });
      } else if (phase === 'unknown') {
        const snapshot = bytes();
        const contender = cp.spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'contender', home],
          { stdio: 'inherit', timeout: 15000 });
        assert.equal(contender.status, 0);
        assert.deepEqual(bytes(), snapshot);
        const row = disk('debug-request-ledger').find(r => r.requestId === 'retry-A');
        assert.deepEqual([error.code, result.after, result.restore, row.state], ['restore_failed','unknown','unverified','unknown']);
      } else {
        assert.equal(delta, 0);
        assert.equal(error.details.reason, 'operation-reconciliation-required');
        assert.equal(starts, 1);
      }
    }
  } finally { await host.close(); await services.dispose(); }
  if (previous) {
    assert.deepEqual(bytes(), previous);
    log({ unchanged: true });
  }
  if (right) {
    const used = disk('host-audit').filter(r => r.details.grantId === 'clean' && r.details.grantResult === 'used');
    assert.equal(used.length, Number(right === 'clean' && ['halt','read'].includes(point)));
    log({ cleanupUses: used.length });
  }
  if (phase === 'external') {
    const records = disk('host-audit');
    const decisions = records.filter(r => r.action === 'debug.approval' && r.outcome === 'succeeded');
    assert.deepEqual(decisions.map(r => r.details.grantResult), ['approved','revoked','approved','revoked']);
    for (const row of decisions) {
      assert.equal(row.actor, 'human');
      assert.equal(row.project, projectKey);
      assert.equal(row.details.deviceId, deviceId);
      assert.equal(row.details.scope, 'device');
      assert.equal(row.details.actions, 'connect,capture');
      assert.equal(row.details.impact, 'connect,capture');
      assert.ok(row.details.expiresAt > row.at);
    }
    const audit = records.map(({ actor, action, outcome, details }) =>
      [actor, action, outcome, details.grantId, details.grantResult, details.requestId]);
    log({ audit });
    for (const expected of ['approved','used','revoked','grant-not-found']) assert.ok(audit.some(row => row[4] === expected));
  }
}
