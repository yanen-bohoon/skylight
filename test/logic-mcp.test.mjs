import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createHostServer, STATUS_NOT_FOUND } from '../host/host-server.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { PhysicalPortLock } from '../host/physical-port-lock.js';
import { TOOLS as CORE_TOOLS } from '../host/mcp-face.js';
import {
  LOGIC_TOOLS,
  logicMcpResult,
  logicRpcArgumentProblem,
  logicRpcRequest,
  logicToolArgumentFailure,
  logicToolArgumentProblem,
  logicToolsSerializedBytes,
} from '../host/logic-mcp-face.js';
import { LogicAnalyzerService } from '../host/logic-service.js';
import {
  LOGIC_FIRMWARE_HAZARDS,
  LOGIC_FIRMWARE_HAZARD_IDS,
} from '../host/logic-firmware-hazards.js';
import {
  LOGIC_ERROR_CODES,
  LOGIC_TOOL_ACTIONS,
  encodeEdgeCursor,
  LOGIC_TOOL_NAMES,
} from '../host/logic-contract.js';
import {
  createFakeProbeTransport,
  sampleDevice,
  SERIAL_A,
} from './logic-test-helpers.mjs';

const PROJECT = 'demo';
const DEVICE_REF = `skylight-probe:${SERIAL_A}`;
const CONFIG = { width: 8, clkSrc: 1, sampleCount: 64 };

function createAudit() {
  const records = [];
  return {
    records,
    async ensureWritable() { return true; },
    async record(entry) { records.push(entry); return entry; },
  };
}

test('core 17-tool MCP budget stays byte-identical while optional logic face stays under 6000 bytes', () => {
  assert.equal(CORE_TOOLS.length, 17);
  const coreBytes = Buffer.byteLength(JSON.stringify(CORE_TOOLS), 'utf8');
  assert.equal(coreBytes, 18418, `core tools/list must stay at the measured baseline (got ${coreBytes})`);
  assert.ok(coreBytes <= 18432);
  assert.equal(CORE_TOOLS.some((tool) => LOGIC_TOOL_NAMES.includes(tool.name)), false);
  assert.equal(LOGIC_TOOLS.length, 4);
  assert.deepEqual(LOGIC_TOOLS.map((tool) => tool.name), [...LOGIC_TOOL_NAMES]);
  const logicBytes = logicToolsSerializedBytes();
  assert.ok(logicBytes <= 6000, `logic tool face ${logicBytes}B exceeds 6000B budget`);
  assert.equal(Buffer.byteLength(JSON.stringify(LOGIC_TOOLS), 'utf8'), logicBytes);
  for (const tool of LOGIC_TOOLS) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual([...tool.inputSchema.required].slice(0, 2), ['project', 'action']);
    assert.equal(tool.inputSchema.properties.project.description, 'Required literal project key.');
  }
});

test('logic face validates tools with own schema and cross-field rules before dispatch', () => {
  const [sessionTool, captureTool, readTool, edgesTool] = LOGIC_TOOLS;
  assert.equal(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'list' }), null);
  assert.equal(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'open', deviceRef: DEVICE_REF }), null);
  assert.equal(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'status', sessionId: 's1', refresh: true }), null);
  assert.match(logicToolArgumentProblem(sessionTool, { action: 'list' }), /missing required argument project/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: '', action: 'list' }), /project/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: 'uncategorized', action: 'list' }), /project/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'bogus' }), /must be one of/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'list', extra: 1 }), /not supported/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'list', sessionId: 's1' }), /sessionId is not supported/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'open', deviceRef: DEVICE_REF, stableId: 'x' }), /at most one/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'list', deviceRef: DEVICE_REF }), /only supported by open/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'close' }), /requires sessionId/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'list', approved: true }), /not supported/);

  assert.equal(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'config', sessionId: 's1', config: CONFIG }), null);
  assert.equal(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'stop', sessionId: 's1' }), null);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'config', sessionId: 's1' }), /requires config/);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'stop', sessionId: 's1', config: CONFIG }), /does not accept config/);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'config', sessionId: 's1', config: { ...CONFIG, width: 12 } }), /must be one of/);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'config', sessionId: 's1', config: { ...CONFIG, extra: 1 } }), /not supported/);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'config', sessionId: 's1', config: { ...CONFIG, width: '8' } }), /must be integer/);
  assert.match(logicToolArgumentProblem(captureTool, { project: PROJECT, action: 'start_burst', sessionId: 's1', revision: -1 }), />= 0/);

  assert.equal(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'samples', sessionId: 's1', limit: 4096, cursor: 'abc' }), null);
  assert.equal(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'events', sessionId: 's1', afterCursor: 0, limit: 512 }), null);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'samples', sessionId: 's1', limit: 16385 }), /<= 16384/);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'samples', sessionId: 's1', cursor: 1 }), /opaque string/);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'events', sessionId: 's1', cursor: 'x' }), /integer/);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'events', sessionId: 's1', fromMs: 10, toMs: 5 }), /toMs/);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'events', sessionId: 's1', cursor: 1, afterCursor: 2 }), /must agree/);
  assert.match(logicToolArgumentProblem(readTool, { project: PROJECT, action: 'events', sessionId: 's1', limit: 513 }), /maxEventsLimit/);

  assert.equal(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', channels: [0, 7], edge: 'both', limit: 1024 }), null);
  assert.equal(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'measure', sessionId: 's1', channelMask: 0xff }), null);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', channels: [0, 0] }), /duplicates/);
  assert.equal(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', cursor: encodeEdgeCursor(1, 0, { channels: [0] }) }), null);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', cursor: 'xyz' }), /opaque edge cursor/);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', cursor: 1 }), /must be string/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'close', sessionId: 's1', refresh: true }), /refresh is not supported/);
  assert.match(logicToolArgumentProblem(sessionTool, { project: PROJECT, action: 'status', sessionId: 's1', refresh: 'yes' }), /must be boolean/);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', channels: [16] }), /<= 15/);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'edges', sessionId: 's1', limit: 1025 }), /<= 1024/);
  assert.match(logicToolArgumentProblem(edgesTool, { project: PROJECT, action: 'measure', sessionId: 's1', edge: 'rising' }), /only supported by edges/);

  const invalid = logicToolArgumentFailure(sessionTool, { project: PROJECT, action: 'list', extra: 1 });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, 'tool/invalid-arguments');
  assert.equal(invalid.error.details.tool, 'logic_session');
  assert.equal(logicToolArgumentFailure(sessionTool, { project: PROJECT, action: 'list' }), null);
});

test('RPC/frontend mapping and result preserve error code, executed/outcome and details', () => {
  const rpc = logicRpcRequest('logic_capture', {
    project: PROJECT, action: 'start_burst', sessionId: 's1', config: CONFIG,
  });
  assert.equal(rpc.action, LOGIC_TOOL_ACTIONS.logic_capture);
  assert.equal(rpc.params.projectKey, PROJECT);
  assert.equal(rpc.params.action, 'start_burst');
  assert.equal('project' in rpc.params, false);
  assert.throws(() => logicRpcRequest('logic_unknown', {}), /unknown logic tool/);

  const forgedRpc = logicRpcRequest('logic_capture', {
    project: PROJECT, action: 'start_burst', sessionId: 's1', config: CONFIG, agent: 'forged', scope: 'forge',
  });
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_capture, forgedRpc.params), /not supported/);

  assert.equal(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, action: 'list' }), null);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, action: 'list', bogus: 1 }), /not supported/);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, project: PROJECT, action: 'list' }), /not supported by RPC/);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, action: 'list', agent: 'forged' }), /agent is not supported/);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_session, { projectKey: PROJECT, action: 'list', scope: { level: 'project', projectKey: PROJECT } }), /scope is not supported/);
  assert.equal(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_read, { projectKey: PROJECT, action: 'events', sessionId: 's1', cursor: 1 }), null);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_edges, { projectKey: PROJECT, action: 'edges', sessionId: 's1', cursor: 'xyz' }), /opaque edge cursor/);
  assert.match(logicRpcArgumentProblem(LOGIC_TOOL_ACTIONS.logic_edges, { projectKey: PROJECT, action: 'edges', sessionId: 's1', cursor: 1 }), /must be string/);

  const failureResult = logicMcpResult({
    ok: false,
    error: { code: LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE, message: 'audit down', details: { reason: 'audit-unavailable', stopOk: true } },
    executed: true,
    outcome: 'succeeded',
  }, 'logic_capture');
  assert.equal(failureResult.isError, true);
  const payload = JSON.parse(failureResult.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, LOGIC_ERROR_CODES.AUDIT_UNAVAILABLE);
  assert.equal(payload.error.details.reason, 'audit-unavailable');
  assert.equal(payload.executed, true);
  assert.equal(payload.outcome, 'succeeded');
  const successResult = logicMcpResult({ ok: true, value: { sessions: [] } }, 'logic_session');
  assert.equal(successResult.isError, undefined);
  assert.deepEqual(JSON.parse(successResult.content[0].text), { ok: true, sessions: [] });
});

test('high-risk firmware findings are exposed as a structured record without firmware edits', () => {
  assert.equal(LOGIC_FIRMWARE_HAZARDS.length, 5);
  assert.deepEqual(LOGIC_FIRMWARE_HAZARD_IDS, ['FW-LA-01', 'FW-LA-02', 'FW-LA-03', 'FW-LA-04', 'FW-LA-05']);
  const text = JSON.stringify(LOGIC_FIRMWARE_HAZARDS);
  for (const term of ['drop_to', 'restore_pins', 'start_stream', 'STOP', 'READ_BURST', 'DWT', '25 MSPS']) {
    assert.ok(text.includes(term) || text.toLowerCase().includes(term.toLowerCase()), term);
  }
  const fw3 = LOGIC_FIRMWARE_HAZARDS.find((item) => item.id === 'FW-LA-03');
  assert.equal(fw3.finding.includes('reset_stats clears PSSI_OVR/DMA_ERR counters'), true);
  assert.equal(fw3.finding.includes('STAT_FLAGS and the PSSI overflow counter are not cleared'), false);
  assert.equal(fw3.hostMitigation.some((line) => line.includes('reported as status facts, not all used as ok gates')), true);
  for (const item of LOGIC_FIRMWARE_HAZARDS) {
    assert.equal(item.severity, 'high');
    assert.equal(item.requiresFirmwareConfirmation, true);
    assert.equal(item.firmwareChangeAllowedInThisItem, false);
    assert.ok(Array.isArray(item.hostMitigation) && item.hostMitigation.length > 0);
  }
});

function createLivenessStub() {
  const calls = { touch: [], begin: [], end: [], admits: 0, forget: [] };
  return {
    calls,
    admitsNewConnection() { calls.admits += 1; return true; },
    touch(token, info) { calls.touch.push({ token, info }); },
    operationBegin(id, info) { calls.begin.push({ id, info }); },
    operationEnd(id) { calls.end.push(id); },
    forgetClients(ids) { calls.forget.push(ids); },
  };
}

function createLogicHarness({ enabled = true, fakeOptions = {} } = {}) {
  const fake = createFakeProbeTransport(fakeOptions);
  const audit = createAudit();
  const controlAuthorizer = createControlAuthorizer();
  let transportCalls = 0;
  const service = new LogicAnalyzerService({
    enumerateDevices: async () => [sampleDevice()],
    transportFactory: async () => { transportCalls += 1; return fake.transport; },
    physicalPortLock: new PhysicalPortLock(),
    sessions: { listSessions: () => [] },
    audit,
    controlAuthorizer,
    sessionOptions: { readPollMs: 2, stopTimeoutMs: 60, commandTimeoutMs: 80 },
  });
  const rootToken = randomBytes(32).toString('base64url');
  const clients = new ClientRegistry({ rootToken });
  const granted = clients.register({ kind: 'mcp', projectKey: PROJECT, agent: 'agent-mcp', pid: 5151 });
  const dispatcher = createActionDispatcher({
    clientRegistry: clients,
    services: { logic: service, controlAuthorizer },
    controlAuthorizer,
  });
  return {
    fake, audit, service, clients, rootToken, granted, dispatcher,
    get transportCalls() { return transportCalls; },
  };
}

async function postJson(url, body, headers = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

test('disabled by default: /mcp/logic 404 and /rpc logic.* 404 before transient registration/enumeration/transport', async () => {
  const h = createLogicHarness();
  const liveness = createLivenessStub();
  const host = createHostServer({
    dispatcher: h.dispatcher,
    clientRegistry: h.clients,
    liveness,
  });
  const port = await host.listen();
  const token = h.granted.token;
  const rpcUrl = `http://127.0.0.1:${port}/rpc`;
  const mcpLogicUrl = `http://127.0.0.1:${port}/mcp/logic?token=${encodeURIComponent(token)}`;
  const coreMcpUrl = `http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(token)}`;
  try {
    const rpc = await postJson(rpcUrl, {
      action: "logic.session",
      params: { projectKey: PROJECT, action: 'list' },
      client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpc.status, STATUS_NOT_FOUND);
    assert.equal(rpc.body.ok, false);
    assert.equal(rpc.body.error.code, 'host/internal');
    assert.equal(rpc.body.error.details.reason, 'logic-module-disabled');
    assert.equal(liveness.calls.begin.length, 0, 'no transient operation registration');
    assert.equal(liveness.calls.end.length, 0);
    assert.equal(liveness.calls.touch.length, 0, 'no client touch for disabled logic action');
    assert.equal(h.service.sessions().length, 0);
    assert.equal(h.transportCalls, 0);
    assert.equal(h.fake.requests.length, 0);

    // Root token path also leaves no transient operation.
    const rpcRoot = await postJson(`http://127.0.0.1:${port}/rpc`, {
      action: 'logic.capture',
      params: { projectKey: PROJECT, action: 'stop', sessionId: 'x' },
      client: { kind: 'mcp' },
    }, { 'x-skylight-token': h.rootToken });
    assert.equal(rpcRoot.status, 404);
    assert.equal(liveness.calls.begin.length, 0);
    assert.equal(liveness.calls.end.length, 0);

    const mcpDisabled = await postJson(mcpLogicUrl, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal(mcpDisabled.status, 404);
    assert.equal(mcpDisabled.body.ok, false);
    // Core /mcp remains the 17-tool face, unchanged and without logic tools.
    const coreList = await postJson(coreMcpUrl, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(coreList.status, 200);
    assert.equal(coreList.body.result.tools.length, 17);
    assert.equal(coreList.body.result.tools.some((tool) => LOGIC_TOOL_NAMES.includes(tool.name)), false);
  } finally {
    await host.close();
    await h.service.dispose();
  }
});

test('enabled: /mcp/logic and /rpc share face validation, authorization and result shapes', async () => {
  const h = createLogicHarness();
  const host = createHostServer({
    dispatcher: h.dispatcher,
    clientRegistry: h.clients,
    logicMcp: true,
  });
  const port = await host.listen();
  const token = h.granted.token;
  const mcpUrl = `http://127.0.0.1:${port}/mcp/logic?token=${encodeURIComponent(token)}`;
  const rpcUrl = `http://127.0.0.1:${port}/rpc`;
  const callMcp = async (message) => (await postJson(mcpUrl, message)).body;
  try {
    const initialized = await callMcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initialized.result.protocolVersion !== undefined, true);
    const ping = await callMcp({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(ping.result, {});
    const listed = await callMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.deepEqual(listed.result.tools.map((tool) => tool.name), [...LOGIC_TOOL_NAMES]);
    assert.ok(Buffer.byteLength(JSON.stringify(listed.result.tools), 'utf8') <= 6000);
    assert.equal(logicToolsSerializedBytes(listed.result.tools), logicToolsSerializedBytes());

    const invalid = await callMcp({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'logic_session', arguments: { project: PROJECT, action: 'list', approved: true } },
    });
    assert.equal(invalid.result.isError, true);
    const invalidPayload = JSON.parse(invalid.result.content[0].text);
    assert.equal(invalidPayload.ok, false);
    assert.equal(invalidPayload.error.code, 'tool/invalid-arguments');

    const unknownTool = await callMcp({
      jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'logic_extra', arguments: { project: PROJECT, action: 'list' } },
    });
    assert.equal(unknownTool.error.code, -32602);

    const list = await callMcp({
      jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'logic_session', arguments: { project: PROJECT, action: 'list' } },
    });
    const listPayload = JSON.parse(list.result.content[0].text);
    assert.equal(listPayload.ok, true, JSON.stringify(listPayload));
    assert.equal(listPayload.devices.length, 1);
    assert.equal(listPayload.devices[0].deviceRef, DEVICE_REF);

    const deniedOpen = await postJson(rpcUrl, {
      action: 'logic.session', params: { projectKey: 'other', action: 'open', deviceRef: DEVICE_REF }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(deniedOpen.body.error.code, 'session/scope-required');
    assert.equal(deniedOpen.body.value, undefined);
    assert.equal(h.transportCalls, 0);

    const opened = await callMcp({
      jsonrpc: '2.0', id: 7, method: 'tools/call',
      params: { name: 'logic_session', arguments: { project: PROJECT, action: 'open', deviceRef: DEVICE_REF } },
    });
    const openedPayload = JSON.parse(opened.result.content[0].text);
    assert.equal(openedPayload.ok, true, JSON.stringify(openedPayload));
    assert.equal(openedPayload.projectKey, PROJECT);
    const sessionId = openedPayload.sessionId;

    const burst = await callMcp({
      jsonrpc: '2.0', id: 8, method: 'tools/call',
      params: { name: 'logic_capture', arguments: { project: PROJECT, action: 'start_burst', sessionId, config: CONFIG } },
    });
    const burstPayload = JSON.parse(burst.result.content[0].text);
    assert.equal(burstPayload.ok, true, JSON.stringify(burstPayload));
    assert.equal(burstPayload.complete, true);
    assert.equal(burstPayload.integrity.ok, true);

    const samples = await callMcp({
      jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'logic_read', arguments: { project: PROJECT, action: 'samples', sessionId, limit: 16 } },
    });
    const samplesPayload = JSON.parse(samples.result.content[0].text);
    assert.equal(samplesPayload.ok, true);
    assert.equal(samplesPayload.sampleCount, 16);
    assert.equal(typeof samplesPayload.dataBase64, 'string');
    assert.equal(samplesPayload.dataBase64.length > 0, true);

    const edges = await callMcp({
      jsonrpc: '2.0', id: 10, method: 'tools/call',
      params: { name: 'logic_edges', arguments: { project: PROJECT, action: 'edges', sessionId, channels: [0], limit: 4 } },
    });
    assert.equal(JSON.parse(edges.result.content[0].text).ok, true);

    for (const extra of [{ agent: 'forged' }, { scope: { level: 'project', projectKey: PROJECT } }, { projectKey: PROJECT }]) {
      const mcpExtra = await callMcp({
        jsonrpc: '2.0', id: 20, method: 'tools/call',
        params: { name: 'logic_session', arguments: { project: PROJECT, action: 'status', sessionId, ...extra } },
      });
      assert.equal(mcpExtra.result.isError, true, JSON.stringify(mcpExtra));
      const mcpExtraPayload = JSON.parse(mcpExtra.result.content[0].text);
      assert.equal(mcpExtraPayload.error.code, 'tool/invalid-arguments');
    }
    for (const cursor of ['xyz', 1]) {
      const mcpBadCursor = await callMcp({
        jsonrpc: '2.0', id: 21, method: 'tools/call',
        params: { name: 'logic_edges', arguments: { project: PROJECT, action: 'edges', sessionId, channels: [0], cursor } },
      });
      assert.equal(mcpBadCursor.result.isError, true, JSON.stringify(mcpBadCursor));
      assert.equal(JSON.parse(mcpBadCursor.result.content[0].text).error.code, 'tool/invalid-arguments');
    }

    // /rpc uses the same dispatcher path, token scope and face validation.
    const rpcList = await postJson(rpcUrl, {
      action: 'logic.session', params: { projectKey: PROJECT, action: 'status', sessionId }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcList.status, 200);
    assert.equal(rpcList.body.ok, true, JSON.stringify(rpcList.body));
    assert.equal(rpcList.body.value.sessionId, sessionId);

    const rpcInvalid = await postJson(rpcUrl, {
      action: 'logic.capture', params: { projectKey: PROJECT, action: 'config', sessionId, config: { ...CONFIG, width: 12 } }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcInvalid.body.ok, false);
    assert.equal(rpcInvalid.body.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rpcInvalid.body.error.details.reason, 'invalid-arguments');

    const rpcAgent = await postJson(rpcUrl, {
      action: 'logic.session', params: { projectKey: PROJECT, action: 'status', sessionId, agent: 'forged' }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcAgent.status, 400);
    assert.equal(rpcAgent.body.ok, false);
    assert.equal(rpcAgent.body.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rpcAgent.body.error.details.reason, 'invalid-arguments');
    assert.equal(rpcAgent.body.executed, false);
    assert.equal(rpcAgent.body.outcome, 'not-executed');

    const rpcScope = await postJson(rpcUrl, {
      action: 'logic.session', params: { projectKey: PROJECT, action: 'status', sessionId, scope: { level: 'project', projectKey: PROJECT } }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcScope.status, 400);
    assert.equal(rpcScope.body.ok, false);
    assert.equal(rpcScope.body.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rpcScope.body.error.details.reason, 'invalid-arguments');

    const rpcEdgesBadCursor = await postJson(rpcUrl, {
      action: 'logic.edges', params: { projectKey: PROJECT, action: 'edges', sessionId, channels: [0], cursor: 'xyz' }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcEdgesBadCursor.status, 400);
    assert.equal(rpcEdgesBadCursor.body.ok, false);
    assert.equal(rpcEdgesBadCursor.body.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rpcEdgesBadCursor.body.error.details.reason, 'invalid-arguments');

    const rpcSamplesBadCursor = await postJson(rpcUrl, {
      action: 'logic.read', params: { projectKey: PROJECT, action: 'samples', sessionId, cursor: 'bad' }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcSamplesBadCursor.status, 400);
    assert.equal(rpcSamplesBadCursor.body.ok, false);
    assert.equal(rpcSamplesBadCursor.body.error.code, LOGIC_ERROR_CODES.INVALID_ARGUMENT);
    assert.equal(rpcSamplesBadCursor.body.executed, false);
    assert.equal(rpcSamplesBadCursor.body.outcome, 'not-executed');

    const rpcUnknown = await postJson(rpcUrl, {
      action: 'logic.junk', params: { projectKey: PROJECT, action: 'list' }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': token });
    assert.equal(rpcUnknown.body.ok, false);
    assert.equal(rpcUnknown.body.error.code, 'host/internal');

    const rpcUnauthorized = await postJson(rpcUrl, {
      action: 'logic.session', params: { projectKey: PROJECT, action: 'list' }, client: { kind: 'mcp' },
    }, { 'x-skylight-token': randomBytes(32).toString('base64url') });
    assert.equal(rpcUnauthorized.status, 401);
    assert.equal(rpcUnauthorized.body.error.code, 'host/unauthorized');

    const closed = await callMcp({
      jsonrpc: '2.0', id: 11, method: 'tools/call',
      params: { name: 'logic_session', arguments: { project: PROJECT, action: 'close', sessionId } },
    });
    const closedPayload = JSON.parse(closed.result.content[0].text);
    assert.equal(closedPayload.ok, true, JSON.stringify(closedPayload));
    assert.equal(closedPayload.leaseReleased, true);

    // Core /mcp never gains the logic tools even when enabled.
    const coreUrl = `http://127.0.0.1:${port}/mcp?token=${encodeURIComponent(token)}`;
    const coreList = await postJson(coreUrl, { jsonrpc: '2.0', id: 12, method: 'tools/list' });
    assert.equal(coreList.body.result.tools.length, 17);
    assert.equal(coreList.body.result.tools.some((tool) => LOGIC_TOOL_NAMES.includes(tool.name)), false);
  } finally {
    await host.close();
    await h.service.dispose();
  }
});
