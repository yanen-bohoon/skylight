import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';
import { CORE_PAGE_TOOLS_BYTES, MAX_PAGE_TOOLS_BYTES } from '../host/mcp-catalog.js';
import {
  POWER_TOOLS,
  POWER_TOOL_NAMES,
  createPowerTools,
  powerMcpResult,
  powerRpcRequest,
  powerToolArgumentFailure,
  powerToolArgumentProblem,
  powerToolsSerializedBytes,
} from '../host/power-mcp-face.js';
import { POWER_ACTION_LIST, POWER_TOOL_ACTIONS } from '../host/power-contract.js';
import { PowerAnalyzerService } from '../host/power-service.js';
import { createEmk850Adapter, EMK850_PROFILE } from '../host/power-emk850-adapter.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';
import { createHostLiveness } from '../host/host-liveness.js';
import { createFakeTransport, emkResponder, fakeDevice } from './power-test-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'project-mcp-test';
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 29 + 11) & 0xff)).toString('base64url');

/* Recorded budget facts (measured separately; asserts use actual serialized bytes). */
const CORE_TOOLS_BASELINE_BYTES = 18418;
const CORE_TOOLS_CAP_BYTES = 18432;
const POWER_TOOLS_BASELINE_BYTES = 4583;
const POWER_TOOLS_CAP_BYTES = 6000;

test('budget: default core tools/list is byte-identical to baseline with power module unloaded/disabled', () => {
  assert.equal(TOOL_NAMES.length, 17);
  assert.equal(TOOLS.length, 17);
  assert.equal(TOOLS.some((tool) => POWER_TOOL_NAMES.includes(tool.name)), false);
  const actualBytes = Buffer.byteLength(JSON.stringify(TOOLS), 'utf8');
  assert.equal(actualBytes, CORE_TOOLS_BASELINE_BYTES, 'measured core baseline must not change');
  assert.ok(actualBytes <= CORE_TOOLS_CAP_BYTES, 'core 18432 cap still constrains core tools');
  const perfBaseline = JSON.parse(readFileSync(path.join(ROOT, 'scripts/perf/baseline.json'), 'utf8'));
  assert.equal(perfBaseline.metrics['mcp.toolCount'].baseline, 17);
  assert.equal(perfBaseline.metrics['mcp.toolCount'].mode, 'exact');
  const capFromBaseline = perfBaseline.metrics['mcp.toolsBytes'].baseline + perfBaseline.metrics['mcp.toolsBytes'].tolerance;
  assert.equal(CORE_TOOLS_CAP_BYTES, capFromBaseline);
  assert.ok(actualBytes <= capFromBaseline);
  for (const name of POWER_TOOL_NAMES) {
    assert.ok(TOOL_NAMES.includes(name) === false);
  }
});

test('budget: independent power module has 4 tools with separately recorded baseline and cap', () => {
  assert.deepEqual([...POWER_TOOL_NAMES], ['power_session', 'power_control', 'power_read', 'power_events']);
  assert.equal(POWER_TOOLS.length, 4);
  assert.deepEqual(POWER_TOOLS.map((tool) => tool.name), [...POWER_TOOL_NAMES]);
  const actualBytes = powerToolsSerializedBytes();
  assert.equal(actualBytes, POWER_TOOLS_BASELINE_BYTES, 'measured power module baseline');
  assert.ok(actualBytes <= POWER_TOOLS_CAP_BYTES, 'power module stays within its own cap');
  assert.ok(actualBytes > 0);
  for (const tool of POWER_TOOLS) {
    assert.equal(tool.inputSchema.required[0], 'project');
    assert.equal(tool.inputSchema.properties.project.description, 'Required literal project key.');
    assert.ok(tool.description.length <= 900, `${tool.name} description budget`);
  }
});

test('power MCP validation structurally rejects unknown actions, missing preconditions and identity injection', () => {
  const byName = Object.fromEntries(POWER_TOOLS.map((tool) => [tool.name, tool]));
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: PROJECT, action: 'raw_write' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_control, { project: PROJECT, action: 'raw_write', sessionId: 's' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_read, { project: PROJECT, action: 'memory', sessionId: 's' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: '', action: 'list' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: 'uncategorized', action: 'list' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { action: 'list' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: PROJECT, action: 'open', deviceRef: 'x', path: 'y' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: PROJECT, action: 'close' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, { project: PROJECT, action: 'set_rate', sessionId: 's' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_control, { project: PROJECT, action: 'start', sessionId: 's', voltage: '9.6' }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_control, {
    project: PROJECT, action: 'start', sessionId: 's', voltage: '9.6', expectedDeviceRef: 'ref',
  }) !== null, true, 'requires leaseId or revision');
  const okStart = powerToolArgumentProblem(byName.power_control, {
    project: PROJECT, action: 'start', sessionId: 's', voltage: '9.6', expectedDeviceRef: 'ref', revision: 0,
  });
  assert.equal(okStart, null);
  const stop = powerToolArgumentProblem(byName.power_control, {
    project: PROJECT, action: 'stop_output', sessionId: 's',
  });
  assert.equal(stop, null, 'stop_output one-call schema needs no extra confirmation fields');
  assert.equal(powerToolArgumentProblem(byName.power_control, {
    project: PROJECT, action: 'stop_output', sessionId: 's', voltage: '1',
  }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'list', projectKey: 'injected',
  }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'list', agent: 'x',
  }) !== null, true);

  const failure = powerToolArgumentFailure(byName.power_session, { project: PROJECT, action: 'nope' });
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, 'tool/invalid-arguments');
});

test('power MCP request mapping uses independent actions and strips identity/credential fields', () => {
  assert.deepEqual([...POWER_ACTION_LIST], ['power.session', 'power.control', 'power.read', 'power.events']);
  for (const [tool, action] of Object.entries(POWER_TOOL_ACTIONS)) {
    const request = powerRpcRequest(tool, {
      project: ` ${PROJECT} `, projectKey: 'evil', agent: 'evil', scope: { level: 'global' }, action: 'list',
    });
    assert.equal(request.action, action);
    assert.equal(request.params.projectKey, PROJECT);
    assert.equal('project' in request.params, false);
    assert.equal(Object.keys(request.params).filter((key) => key === 'projectKey').length, 1);
    assert.equal('agent' in request.params, false);
    assert.equal('scope' in request.params, false);
  }
  const result = powerMcpResult({
    ok: false,
    error: { code: 'power/timeout', message: 'timed out' },
    executed: true,
    outcome: 'unknown',
  }, 'power_control');
  assert.equal(result.isError, true);
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'power/timeout');
  assert.equal(payload.executed, true);
  assert.equal(payload.outcome, 'unknown');
  const success = powerMcpResult({ ok: true, value: { sessionId: 's', outputState: 'off' } }, 'power_control');
  assert.equal(success.isError, undefined);
  assert.equal(JSON.parse(success.content[0].text).outputState, 'off');
});

function makePowerService({ eventsCapacity = 32 } = {}) {
  return new PowerAnalyzerService({
    adapter: createEmk850Adapter(),
    physicalPortLock: new PhysicalPortLock(),
    enumerateDevices: async () => [fakeDevice()],
    transportFactory: async () => createFakeTransport({ responder: emkResponder() }),
    commandTimeoutMs: 100,
    handshakeTimeoutMs: 100,
    eventsCapacity,
  });
}

async function startHost(t, {
  powerMcp = false,
  withPower = false,
  eventsCapacity = 32,
  powerProfile = null,
  liveness = null,
} = {}) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const services = {};
  const power = withPower ? makePowerService({ eventsCapacity }) : null;
  if (power !== null) services.power = power;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services });
  const server = createHostServer({
    dispatcher,
    clientRegistry: clients,
    powerMcp,
    powerProfile,
    ...(liveness === null ? {} : { liveness }),
  });
  const port = await server.listen();
  t.after(async () => {
    await server.close();
    await power?.dispose();
  });
  return { port, server, clients, granted, dispatcher, power, token: granted.token };
}

function post(url, message, token = undefined) {
  const suffix = token === undefined ? '' : `?${TOKEN_QUERY}=${encodeURIComponent(token)}`;
  return fetch(`${url}${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });
}

test('HTTP: core /mcp tools/list stays byte-identical whether power module is disabled or enabled', async (t) => {
  for (const powerMcp of [false, true]) {
    const { port } = await startHost(t, { powerMcp });
    const response = await post(`http://127.0.0.1:${port}/mcp`, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ROOT_TOKEN);
    assert.equal(response.status, 200);
    const body = await response.json();
    const serialized = JSON.stringify(body.result.tools);
    assert.equal(Buffer.byteLength(serialized, 'utf8'), CORE_PAGE_TOOLS_BYTES);
    assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_PAGE_TOOLS_BYTES);
    assert.deepEqual(body.result.tools.map((tool) => tool.name), TOOLS.map((tool) => tool.name));
    assert.deepEqual(body.result.tools.map((tool) => tool.inputSchema), TOOLS.map((tool) => tool.inputSchema));
    assert.equal(Buffer.byteLength(JSON.stringify(TOOLS), 'utf8'), CORE_TOOLS_BASELINE_BYTES);
    assert.equal(body.result.tools.some((tool) => tool.name.startsWith('power_')), false);
  }
});

test('HTTP: /mcp/power is absent when disabled and requires token when enabled; exposes only the 4 power tools', async (t) => {
  const disabled = await startHost(t, { powerMcp: false });
  const disabledResponse = await post(
    `http://127.0.0.1:${disabled.port}/mcp/power`,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ROOT_TOKEN,
  );
  assert.equal(disabledResponse.status, 404);

  const enabled = await startHost(t, { powerMcp: true });
  const noToken = await post(`http://127.0.0.1:${enabled.port}/mcp/power`, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(noToken.status, 401);
  const list = await post(
    `http://127.0.0.1:${enabled.port}/mcp/power`,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ROOT_TOKEN,
  );
  assert.equal(list.status, 200);
  const body = await list.json();
  assert.deepEqual(body.result.tools, POWER_TOOLS);
  assert.deepEqual(body.result.tools.map((tool) => tool.name), [...POWER_TOOL_NAMES]);
  assert.equal(body.result.tools.some((tool) => tool.name === 'serial_open'), false);
  const init = await post(
    `http://127.0.0.1:${enabled.port}/mcp/power`,
    { jsonrpc: '2.0', id: 3, method: 'initialize', params: {} },
    ROOT_TOKEN,
  );
  const initBody = await init.json();
  assert.equal(initBody.result.serverInfo.name, 'skylight');
});

test('HTTP: /mcp/power tools/call reaches the real power actions end-to-end with fake transport', async (t) => {
  const { port, token } = await startHost(t, { powerMcp: true, withPower: true });
  const url = `http://127.0.0.1:${port}/mcp/power`;
  const call = async (id, name, args) => {
    const response = await post(url, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }, token);
    assert.equal(response.status, 200);
    const body = await response.json();
    return body;
  };

  const unknown = await call(1, 'power_raw', { project: PROJECT, action: 'list' });
  assert.equal(unknown.error.code, -32602);

  const structurallyRejected = await call(2, 'power_control', {
    project: PROJECT, action: 'raw_write', sessionId: 'x',
  });
  const rejectedPayload = JSON.parse(structurallyRejected.result.content[0].text);
  assert.equal(structurallyRejected.result.isError, true);
  assert.equal(rejectedPayload.error.code, 'tool/invalid-arguments');

  const listed = await call(3, 'power_session', { project: PROJECT, action: 'list' });
  const listPayload = JSON.parse(listed.result.content[0].text);
  assert.equal(listPayload.ok, true);
  assert.equal(listPayload.devices.length, 1);
  assert.equal(listPayload.devices[0].matchedProfile, true);

  const opened = await call(4, 'power_session', { project: PROJECT, action: 'open', path: 'COM_TEST_A' });
  const openPayload = JSON.parse(opened.result.content[0].text);
  assert.equal(openPayload.ok, true);
  const sessionId = openPayload.sessionId;
  assert.equal(typeof openPayload.leaseId, 'string');

  const stopped = await call(5, 'power_control', {
    project: PROJECT, action: 'stop_output', sessionId, expectedDeviceRef: openPayload.deviceRef, revision: 0,
  });
  const stopPayload = JSON.parse(stopped.result.content[0].text);
  assert.equal(stopPayload.ok, true);
  assert.equal(stopPayload.outputState, 'off');

  const raw = await call(6, 'power_read', { project: PROJECT, action: 'raw', sessionId, limit: 10 });
  const rawPayload = JSON.parse(raw.result.content[0].text);
  assert.equal(rawPayload.ok, true);
  assert.ok(Array.isArray(rawPayload.samples));

  const events = await call(7, 'power_events', { project: PROJECT, sessionId, limit: 50 });
  const eventsPayload = JSON.parse(events.result.content[0].text);
  assert.equal(eventsPayload.ok, true);
  assert.ok(eventsPayload.events.some((event) => event.type === 'control-output'));

  const closed = await call(8, 'power_session', { project: PROJECT, action: 'close', sessionId });
  assert.equal(JSON.parse(closed.result.content[0].text).leaseReleased, true);
});

test('HTTP /rpc: power actions are rejected by default and only reachable when powerMcp is enabled explicitly', async (t) => {
  const disabled = await startHost(t, { withPower: true, powerMcp: false });
  const listResponse = await fetch(`http://127.0.0.1:${disabled.port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: disabled.token },
    body: JSON.stringify({ action: 'power.session', params: { projectKey: PROJECT, action: 'list' }, client: { kind: 'shell', pid: 111 } }),
  });
  assert.equal(listResponse.status, 404);
  const listBody = await listResponse.json();
  assert.equal(listBody.ok, false);
  assert.equal(listBody.error.details.reason, 'power-module-disabled');
  assert.equal('value' in listBody, false);

  const openResponse = await fetch(`http://127.0.0.1:${disabled.port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: disabled.token },
    body: JSON.stringify({
      action: 'power.session',
      params: { projectKey: PROJECT, action: 'open', path: 'COM_TEST_A' },
      client: { kind: 'shell', pid: 111 },
    }),
  });
  assert.equal(openResponse.status, 404);
  const openBody = await openResponse.json();
  assert.equal(openBody.ok, false);
  assert.equal('sessionId' in openBody, false);
  assert.equal('leaseId' in openBody, false);
  assert.equal('revision' in openBody, false);
  const afterReject = await disabled.power.listDevices({ scope: { level: 'project', projectKey: PROJECT } });
  assert.equal(afterReject.ok, true);
  assert.equal(afterReject.value.sessions.length, 0, 'rejected /rpc open must not create a session');

  const enabled = await startHost(t, { withPower: true, powerMcp: true });
  const response = await fetch(`http://127.0.0.1:${enabled.port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: enabled.token },
    body: JSON.stringify({ action: 'power.session', params: { projectKey: PROJECT, action: 'list' }, client: { kind: 'shell', pid: process.pid } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.value.devices.length, 1);
});

test('power MCP tools are generated from the enabled profile without hardcoded EMK ranges or channel names', () => {
  const genericDescriptions = POWER_TOOLS.map((tool) => tool.description).join('\n')
    .replaceAll('set_voltage', '')
    .replaceAll('voltage_upload', '');
  for (const forbidden of ['20 V', '0.1 V', '10000', 'voltage', 'current']) {
    assert.equal(genericDescriptions.includes(forbidden), false, `generic power descriptions must not hardcode ${forbidden}`);
  }
  const profileTools = createPowerTools(EMK850_PROFILE);
  const profileText = JSON.stringify(profileTools);
  assert.equal(profileText.includes('0..20 V'), true);
  assert.equal(profileText.includes('0.1 V resolution'), true);
  assert.equal(profileText.includes('1..10000'), true);
  assert.equal(profileText.includes('current (mA)'), true);
  assert.equal(profileText.includes('voltage (V)'), true);
  assert.equal(profileText.includes('computed power (mW from voltage * current)'), true);
  assert.ok(Buffer.byteLength(profileText, 'utf8') <= POWER_TOOLS_CAP_BYTES);
  const byName = Object.fromEntries(profileTools.map((tool) => [tool.name, tool]));
  assert.equal(byName.power_session.inputSchema.properties.rateHz.minimum, 1);
  assert.equal(byName.power_session.inputSchema.properties.rateHz.maximum, 10000);
});

test('power MCP schema accepts close expectedDeviceRef and rejects blank selectors and dead read cursor', () => {
  const byName = Object.fromEntries(POWER_TOOLS.map((tool) => [tool.name, tool]));
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'close', sessionId: 's', expectedDeviceRef: 'ref',
  }), null);
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'status', sessionId: 's', expectedDeviceRef: 'ref',
  }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'open', path: '   ',
  }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_session, {
    project: PROJECT, action: 'open', deviceRef: ' ',
  }) !== null, true);
  assert.equal(powerToolArgumentProblem(byName.power_read, {
    project: PROJECT, action: 'raw', sessionId: 's', cursor: '1',
  }) !== null, true, 'power_read does not declare a dead string cursor');
  assert.equal(powerToolArgumentProblem(byName.power_events, {
    project: PROJECT, cursor: '1',
  }) !== null, true, 'power_events cursor must be an integer');
  assert.equal(powerToolArgumentProblem(byName.power_events, { project: PROJECT, cursor: 0 }), null);
  assert.equal(powerToolArgumentProblem(byName.power_events, {
    project: PROJECT, cursor: 1, afterCursor: 2,
  }) !== null, true);
});


test('HTTP /mcp/power: power_events cursor continuation, time filter, expiry and cross-project isolation', async (t) => {
  const { port, token, clients } = await startHost(t, { powerMcp: true, withPower: true, eventsCapacity: 3 });
  const url = `http://127.0.0.1:${port}/mcp/power`;
  const call = async (id, name, args, callToken = token) => {
    const response = await post(url, {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }, callToken);
    assert.equal(response.status, 200);
    const body = await response.json();
    return JSON.parse(body.result.content[0].text);
  };
  const opened = await call(1, 'power_session', { project: PROJECT, action: 'open', path: 'COM_TEST_A' });
  assert.equal(opened.ok, true);
  const sessionId = opened.sessionId;
  const stopped = await call(2, 'power_control', { project: PROJECT, action: 'stop_output', sessionId });
  assert.equal(stopped.ok, true);

  const first = await call(3, 'power_events', {
    project: PROJECT, sessionId, cursor: 0, limit: 2,
  });
  assert.equal(first.ok, true);
  assert.equal(first.events.length, 2);
  assert.equal(first.nextCursor, first.events[1].seq);
  assert.equal(Number.isInteger(first.nextCursor), true);
  const second = await call(4, 'power_events', {
    project: PROJECT, sessionId, afterCursor: first.nextCursor, limit: 1,
  });
  assert.equal(second.ok, true);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].seq > first.events[1].seq, true, 'continuation must not skip events');
  assert.equal(second.events[0].type, 'control-output');

  const future = await call(5, 'power_events', {
    project: PROJECT, sessionId, fromMs: Date.now() + 100_000_000,
  });
  assert.equal(future.ok, true);
  assert.equal(future.events.length, 0);
  const past = await call(6, 'power_events', {
    project: PROJECT, sessionId, fromMs: 0, toMs: 1,
  });
  assert.equal(past.ok, true);
  assert.equal(past.events.length, 0);

  const paused = await call(7, 'power_session', { project: PROJECT, action: 'pause', sessionId });
  assert.equal(paused.ok, true);
  const expired = await call(8, 'power_events', { project: PROJECT, sessionId, cursor: 0 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, 'power/cursor-expired');

  const otherProject = 'project-mcp-other';
  const other = clients.register({ kind: 'mcp', projectKey: otherProject });
  const otherEvents = await call(9, 'power_events', { project: otherProject, limit: 50 }, other.token);
  assert.equal(otherEvents.ok, true);
  assert.deepEqual(otherEvents.events, []);
  assert.equal(JSON.stringify(otherEvents).includes(sessionId), false);
  const foreign = await call(10, 'power_events', {
    project: otherProject, sessionId, limit: 50,
  }, other.token);
  assert.equal(foreign.ok, false);
  assert.equal(foreign.error.code, 'power/session-unknown');
});


test('HTTP /rpc: disabled power 404s from root cli/mcp clients leave no phantom liveness occupancy', async (t) => {
  const liveness = createHostLiveness({ now: () => 1_000 });
  const { port } = await startHost(t, { withPower: true, powerMcp: false, liveness });
  for (const kind of ['cli', 'mcp']) {
    for (let index = 0; index < 3; index += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: ROOT_TOKEN },
        body: JSON.stringify({
          action: 'power.session',
          params: { action: 'list' },
          client: { kind },
        }),
      });
      assert.equal(response.status, 404);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.details.reason, 'power-module-disabled');
      assert.equal('sessionId' in body, false);
    }
  }
  const snapshot = liveness.snapshot({});
  assert.equal(snapshot.clients.length, 0, 'disabled power requests must not leak transient ops');
  assert.equal(snapshot.exclusive, true);
  assert.deepEqual(snapshot.reasons, []);
  const stop = liveness.beginStop({});
  assert.equal(stop.ok, true, JSON.stringify(stop));
  assert.equal(liveness.gateClosed, true);
  liveness.cancelStop();
  assert.equal(liveness.gateClosed, false);
  assert.equal(liveness.snapshot({}).exclusive, true, 'liveness releases normally after the disabled requests');
});

test('HTTP /mcp/power: injected powerProfile drives tools/list schema and argument validation', async (t) => {
  const benchProfile = Object.freeze({
    id: 'bench-vi',
    displayName: 'Bench V/I',
    channels: Object.freeze([
      Object.freeze({ id: 'i', role: 'primary', unit: 'A', scale: 1000, decimals: 3 }),
      Object.freeze({ id: 'v', role: 'secondary', unit: 'V', scale: 1000, decimals: 3 }),
    ]),
    power: Object.freeze({ unit: 'W', from: Object.freeze(['v', 'i']), decimals: 3 }),
    safety: Object.freeze({
      rateHz: Object.freeze({ min: 1, max: 50, default: 50 }),
      voltageSet: Object.freeze({ unit: 'V', scale: 100, precision: 2, minRaw: 0, maxRaw: 500, minV: 0, maxV: 5 }),
    }),
    filterReasons: Object.freeze(['bench-glitch']),
  });
  const { port, token } = await startHost(t, {
    powerMcp: true,
    withPower: true,
    powerProfile: benchProfile,
  });
  const url = `http://127.0.0.1:${port}/mcp/power`;
  const postMcp = async (message) => {
    const response = await post(url, message, token);
    assert.equal(response.status, 200);
    return response.json();
  };
  const list = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const toolsText = JSON.stringify(list.result.tools);
  assert.equal(toolsText.includes('1..50'), true, 'rate range comes from injected profile');
  assert.equal(toolsText.includes('0..5 V'), true, 'voltage range comes from injected profile');
  assert.equal(toolsText.includes('0.01 V resolution'), true);
  assert.equal(toolsText.includes('bench-glitch'), true, 'profile filter reasons included');
  assert.equal(toolsText.includes('1..10000'), false, 'must not fall back to EMK schema');
  assert.equal(toolsText.includes('0..20 V'), false, 'must not fall back to EMK voltage range');
  const sessionTool = list.result.tools.find((tool) => tool.name === 'power_session');
  assert.equal(sessionTool.inputSchema.properties.rateHz.minimum, 1);
  assert.equal(sessionTool.inputSchema.properties.rateHz.maximum, 50);

  const openedBody = await postMcp({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'power_session',
      arguments: { project: PROJECT, action: 'open', path: 'COM_TEST_A' },
    },
  });
  const opened = JSON.parse(openedBody.result.content[0].text);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const rejectedBody = await postMcp({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'power_session',
      arguments: { project: PROJECT, action: 'set_rate', sessionId: opened.sessionId, rateHz: 51 },
    },
  });
  assert.equal(rejectedBody.result.isError, true);
  const rejected = JSON.parse(rejectedBody.result.content[0].text);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'tool/invalid-arguments');
  assert.equal(rejected.error.message.includes('50'), true, 'profile max rejects before dispatch');
});
