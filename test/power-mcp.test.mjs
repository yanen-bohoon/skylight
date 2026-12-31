import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';
import {
  POWER_TOOLS,
  POWER_TOOL_NAMES,
  powerMcpResult,
  powerRpcRequest,
  powerToolArgumentFailure,
  powerToolArgumentProblem,
  powerToolsSerializedBytes,
} from '../host/power-mcp-face.js';
import { POWER_ACTION_LIST, POWER_TOOL_ACTIONS } from '../host/power-contract.js';
import { PowerAnalyzerService } from '../host/power-service.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';
import { createFakeTransport, emkResponder, fakeDevice } from './power-test-helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PROJECT = 'project-mcp-test';
const ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 29 + 11) & 0xff)).toString('base64url');

/* Recorded budget facts (measured separately; asserts use actual serialized bytes). */
const CORE_TOOLS_BASELINE_BYTES = 18388;
const CORE_TOOLS_CAP_BYTES = 18432;
const POWER_TOOLS_BASELINE_BYTES = 4504;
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

function makePowerService() {
  return new PowerAnalyzerService({
    physicalPortLock: new PhysicalPortLock(),
    enumerateDevices: async () => [fakeDevice()],
    transportFactory: async () => createFakeTransport({ responder: emkResponder() }),
    commandTimeoutMs: 100,
    handshakeTimeoutMs: 100,
  });
}

async function startHost(t, { powerMcp = false, withPower = false } = {}) {
  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT });
  const services = {};
  const power = withPower ? makePowerService() : null;
  if (power !== null) services.power = power;
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services });
  const server = createHostServer({ dispatcher, clientRegistry: clients, powerMcp });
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
    assert.equal(Buffer.byteLength(serialized, 'utf8'), CORE_TOOLS_BASELINE_BYTES);
    assert.equal(serialized, JSON.stringify(TOOLS));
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

test('HTTP /rpc: optional power actions route through dispatchPower without changing the public 30-action table', async (t) => {
  const { port } = await startHost(t, { withPower: true });
  const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: ROOT_TOKEN },
    body: JSON.stringify({ action: 'power.session', params: { projectKey: PROJECT, action: 'list' }, client: { kind: 'shell', pid: process.pid } }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.value.devices.length, 1);
});
