import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHostServices } from '../app/services.mjs';
import { createActionDispatcher } from '../host/actions.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';
import { maxResponseBytesForId } from '../host/mcp-catalog.js';
import { TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';
import { createFakeProbeTransport, sampleDevice, SERIAL_A } from './logic-test-helpers.mjs';
import { createFakeTransport, emkResponder, fakeDevice } from './power-test-helpers.mjs';

const project = 'analyzer-a';
const power = { SKYLIGHT_POWER_MCP: '1' };
const logic = { SKYLIGHT_LOGIC_MCP: '1' };
const both = { ...power, ...logic };

async function bench(t, env, proxyEnv = env) {
  const dataDir = await mkdtemp(join(tmpdir(), 'analyzer-mcp-'));
  const rootToken = randomBytes(32).toString('base64url');
  const clientRegistry = new ClientRegistry({ rootToken });
  const probe = createFakeProbeTransport();
  const meter = createFakeTransport({ responder: emkResponder() });
  const enumerated = [];
  const services = createHostServices({
    dataDir, logsDir: join(dataDir, 'logs'), clientRegistry, env,
    catalog: { list: async () => [] },
    powerEnumerateDevices: async () => { enumerated.push('power'); return [fakeDevice()]; },
    logicEnumerateDevices: async () => { enumerated.push('logic'); return [sampleDevice()]; },
    powerTransportFactory: async () => meter,
    logicTransportFactory: async () => probe.transport,
  });
  const server = createHostServer({
    env, clientRegistry, dispatcher: createActionDispatcher({ clientRegistry, services }),
    powerMcp: services.powerMcpEnabled, logicMcp: services.logicMcpEnabled,
    powerProfile: services.power.profile, audit: services.audit,
  });
  const url = 'http://127.0.0.1:' + await server.listen();
  const child = spawn(process.execPath, [fileURLToPath(new URL('../mcp/proxy.mjs', import.meta.url)),
    '--url', url, '--root-token', rootToken, '--pid', String(process.pid)], {
    env: { SystemRoot: process.env.SystemRoot, ...proxyEnv }, timeout: 30_000,
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  t.after(async () => {
    child.stdin.end();
    await closed;
    await server.close();
    await services.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  let id = 0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await lines.next();
    assert.equal(line.done, false, stderr);
    if (method === 'tools/list') {
      assert.ok(Buffer.byteLength(line.value) + 1 <= maxResponseBytesForId(id, { stdio: true }));
    }
    const response = JSON.parse(line.value);
    assert.equal(response.id, id);
    assert.equal(response.error, undefined);
    return response.result;
  }
  async function call(name, args, error) {
    const result = await request('tools/call', { name, arguments: { project, ...args } });
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.error?.code, error, result.content[0].text);
    assert.equal(result.isError === true, Boolean(error));
    assert.equal(payload.ok, !error, result.content[0].text);
    return payload;
  }
  return { call, request, services, probe, meter, enumerated, dataDir, url, rootToken };
}

for (const [env, modules] of [[{}, []], [power, ['power']], [logic, ['logic']], [both, ['power', 'logic']]]) {
  test('Host and stdio agree on analyzer pages and calls with ' + (modules.join('+') || 'defaults'), async t => {
    const h = await bench(t, env);
    // Cursors are opaque and local to each catalog.
    let cursor, hostCursor;
    for (const family of ['core', ...modules]) {
      const params = cursor ? { cursor } : {};
      const page = await h.request('tools/list', params);
      const response = await fetch(h.url + '/mcp?' + TOKEN_QUERY + '=' + h.rootToken, {
        method: 'POST', headers: { [TOKEN_HEADER]: h.rootToken, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { cursor: hostCursor } }),
      });
      assert.equal(response.status, 200);
      const hostPage = (await response.json()).result;
      assert.deepEqual(hostPage.tools, page.tools);
      hostCursor = hostPage.nextCursor;
      assert.equal(Boolean(hostCursor), Boolean(page.nextCursor));
      const bytes = Buffer.byteLength(JSON.stringify(page.tools));
      if (family === 'core') {
        assert.equal(page.tools.length, 17);
        assert.equal(bytes, 18418);
      } else {
        assert.equal(page.tools.length, 4);
        assert.ok(page.tools.every(tool => tool.name.startsWith(family + '_')));
        assert.ok(bytes <= 6000);
      }
      cursor = page.nextCursor;
    }
    assert.equal(cursor, undefined);
    assert.deepEqual(h.enumerated, []);
    for (const family of ['power', 'logic']) {
      const enabled = modules.includes(family);
      assert.equal(h.services[family + 'McpEnabled'], enabled);
      await h.call(family + '_session', { action: 'list' }, enabled ? undefined : 'mcp/module-disabled');
    }
    assert.deepEqual(h.enumerated, modules);
  });
}

for (const family of ['power', 'logic']) {
  test(family + ' stdio enforces project, physical lease, STOP, revocation and durable audit', async t => {
    const h = await bench(t, both);
    const isPower = family === 'power';
    const session = family + '_session';
    const control = isPower ? 'power_control' : 'logic_capture';
    const open = isPower ? { action: 'open', path: 'COM_TEST_A' }
      : { action: 'open', deviceRef: 'skylight-probe:' + SERIAL_A };
    const { sessionId, deviceRef, leaseId, revision } = await h.call(session, open);
    assert.equal(typeof leaseId, 'string');
    const writes = isPower ? h.meter.writes : h.probe.writes;
    const before = writes.length;
    const stop = { action: isPower ? 'stop_output' : 'stop', sessionId };
    await h.call(session, { ...open, project: 'other' }, family + '/lease-conflict');
    await h.call(control, { ...stop, project: 'other' }, family + '/session-unknown');
    const start = {
      sessionId, expectedDeviceRef: deviceRef, revision, leaseId,
      ...(isPower ? { action: 'start', voltage: '3.3' }
        : { action: 'start_stream', config: { width: 8, clkSrc: 1, sampleCount: 64 } }),
    };
    await h.call(control, { ...start, leaseId: 'stale' }, family + '/lease-conflict');
    await h.call(control, { ...start, revision: revision + 1 }, family + '/lease-conflict');
    assert.equal(writes.length, before);
    const failPreflight = () => t.mock.method(h.services.audit, 'ensureWritable', async () => {
      throw new Error('disk offline');
    });
    const ensure = failPreflight();
    const blocked = await h.call(control, start, isPower ? 'host/internal' : 'logic/audit-unavailable');
    assert.equal(blocked.error.details.reason, 'audit-unavailable');
    assert.equal(writes.length, before);
    ensure.mock.restore();
    await h.call(control, start);
    // Characterize the current STOP boundary during audit preflight failure.
    const outage = failPreflight();
    if (isPower) {
      const running = writes.length;
      const denied = await h.call(control, stop, 'power/audit-unavailable');
      assert.equal(denied.executed, false);
      assert.equal(writes.length, running);
      outage.mock.restore();
    }
    const stopped = await h.call(control, stop);
    if (!isPower) outage.mock.restore();
    if (isPower) {
      assert.equal(stopped.outputState, 'off');
      assert.equal(writes.at(-1)[3], 0x5f);
    } else {
      assert.equal(stopped.captureState, 'stream_stopped');
      assert.equal(h.probe.countRequests(0x24), 1);
    }
    const restarted = await h.call(control, { ...start, revision: stopped.revision });
    const after = writes.length;
    h.services.controlAuthorizer.revoke({ level: 'project', projectKey: project });
    const revoked = await h.call(control, { ...start, revision: restarted.revision }, family + '/authorization-denied');
    assert.equal(revoked.error.details.reason, 'authorization-revoked');
    const deniedStop = await h.call(control, stop, family + '/authorization-denied');
    assert.equal(deniedStop.executed, false);
    assert.equal(writes.length, after);
    const raw = await readFile(join(h.dataDir, 'host-audit.json'), 'utf8');
    assert.ok(!raw.includes(h.rootToken));
    const { entries } = JSON.parse(raw);
    for (const command of [start.action, stop.action]) {
      const entry = entries.find(row => row.details?.[family + 'Command'] === command && row.outcome === 'succeeded');
      assert.ok(entry, JSON.stringify(entries));
      assert.equal(entry.project, project);
      assert.equal(entry.sessionId, sessionId);
      assert.equal(entry.details.leaseId, leaseId);
      assert.equal(entry.clientKind, 'mcp');
    }
  });
}

for (const [hostEnv, proxyEnv, disabled] of [[{}, both, 'Host'], [both, {}, 'stdio']]) {
  test(disabled + ' gate prevents enumeration when the other side opts in', async t => {
    const h = await bench(t, hostEnv, proxyEnv);
    for (const family of ['power', 'logic']) {
      await h.call(family + '_session', { action: 'list' }, 'mcp/module-disabled');
    }
    assert.deepEqual(h.enumerated, []);
  });
}
