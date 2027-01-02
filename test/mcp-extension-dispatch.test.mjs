import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { ClientRegistry } from '../host/client-registry.js';
import { createHostServer } from '../host/host-server.js';
import { TOKEN_HEADER, TOKEN_QUERY } from '../host/protocol.js';
import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';
import { LOGIC_TOOLS, LOGIC_TOOL_NAMES } from '../host/logic-mcp-face.js';
import { POWER_TOOLS, POWER_TOOL_NAMES } from '../host/power-mcp-face.js';
import {
  BENCH_TOOL_NAMES,
  BENCH_MCP_ERROR_CODES,
  benchToolArgumentFailure,
} from '../host/bench-mcp-face.js';
import {
  ALL_EXTENSION_TOOL_NAMES,
  CORE_PAGE_TOOLS_BYTES,
  DEFAULT_DEPLOYMENT_POLICY,
  INVALID_TOOL_NAME_MESSAGE,
  JSONRPC_ENVELOPE_BASE_BYTES,
  LEGACY_CORE_TOOLS_BYTES,
  LEGACY_MCP_COMPATIBILITY_VERSION,
  MAX_PAGE_RESULT_BYTES,
  MAX_PAGE_TOOLS_BYTES,
  MAX_STANDARD_RESPONSE_BYTES,
  STDIO_LINE_DELIMITER_BYTES,
  catalogPages,
  jsonRpcIdBytes,
  maxResponseBytesForId,
  toolsListPage,
} from '../host/mcp-catalog.js';
import { createBenchDiscovery, createBenchListService } from '../host/bench-discovery.js';
import { createBenchRegistry } from '../host/bench-registry.js';
import { createFakeFileSystem, makeBench, makeDocument } from './bench-registry-harness.mjs';
import { createHostLink, createMcpServer, createStdioServer } from '../mcp/proxy.mjs';
import { importSpecifiers } from './architecture-guards.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOT_TOKEN = Buffer.alloc(32, 9).toString('base64url');
const PROJECT_A = 'extension-project-a';
const PROJECT_B = 'extension-project-b';
const BENCH_ID = `bench-${'b'.repeat(32)}`;
const FIXED_NOW = 1_760_000_000_000;
const ALL_POLICY = Object.freeze({
  benchList: true, benchResolve: true, benchBind: true, power: true, logic: true,
});

const TOKEN = (seed) => Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 5 + seed) & 0xff))
  .toString('base64url');

function validBindArguments(overrides = {}) {
  return {
    project: PROJECT_A,
    expectedRevision: 0,
    targetId: 'esp32s3:AA:BB:CC:DD:EE:01',
    alias: 'bench-atlas',
    profileRef: 'esp32s3',
    bindings: [{
      role: 'serial',
      stableDeviceId: 'bench-v1:serial:usb-serial:ABC123',
      identitySource: 'usb-descriptor-serial',
    }],
    ...overrides,
  };
}

function makeBenchService({ result = null } = {}) {
  const calls = [];
  return {
    calls,
    async list(request) {
      calls.push(request);
      if (typeof result === 'function') return result(request);
      if (result !== null) return result;
      return {
        ok: true,
        value: {
          projectKey: request.projectKey,
          observation: { generation: 1, observedAt: request.now ?? FIXED_NOW, stale: false },
          benches: [{
            benchId: BENCH_ID,
            alias: 'bench-atlas',
            status: 'bound-online',
            online: true,
            available: true,
          }],
          candidates: [],
          counts: { benches: 1, candidates: 0, availableCandidates: 0, unavailableCandidates: 0 },
        },
      };
    },
  };
}

function makeDispatcher() {
  const calls = [];
  const record = (kind) => async (body, options) => {
    calls.push({ kind, body, options });
    return { ok: true, value: { action: body.action, params: body.params, handledBy: kind } };
  };
  const dispatcher = {
    dispatch: record('dispatch'),
    dispatchDebug: record('dispatchDebug'),
    dispatchPower: record('dispatchPower'),
    dispatchLogic: record('dispatchLogic'),
    handlesPower: (action) => typeof action === 'string' && action.startsWith('power.'),
    handlesLogic: (action) => typeof action === 'string' && action.startsWith('logic.'),
    handlesDebug: (action) => typeof action === 'string' && action.startsWith('debug.'),
    handlesShell: () => false,
  };
  return { dispatcher, calls };
}

async function startHost(t, {
  policy = ALL_POLICY,
  bench = makeBenchService(),
  clients = null,
  now = () => FIXED_NOW,
  powerMcp = false,
  logicMcp = false,
  env = null,
} = {}) {
  const registry = clients ?? new ClientRegistry({ rootToken: ROOT_TOKEN });
  const granted = registry.register({ kind: 'mcp', projectKey: PROJECT_A, agent: 'extension-agent', pid: 777 });
  const { dispatcher, calls } = makeDispatcher();
  const server = createHostServer({
    dispatcher,
    clientRegistry: registry,
    ...(policy === null ? {} : { deploymentPolicy: policy }),
    env,
    bench,
    now,
    powerMcp,
    logicMcp,
  });
  const port = await server.listen();
  t.after(async () => { await server.close(); });
  return {
    server,
    baseUrl: `http://127.0.0.1:${port}`,
    clients: registry,
    token: granted.token,
    dispatches: calls,
    bench,
  };
}

async function postRpc(baseUrl, pathname, message, token) {
  const suffix = token === undefined ? '' : `?${TOKEN_QUERY}=${encodeURIComponent(token)}`;
  const response = await fetch(`${baseUrl}${pathname}${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [TOKEN_HEADER]: token ?? '' },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  let body = null;
  try { body = text === '' ? null : JSON.parse(text); } catch { body = text; }
  return { status: response.status, headers: response.headers, body, rawText: text };
}

const mcpCall = (baseUrl, token, name, args, id = 1) => postRpc(baseUrl, '/mcp', {
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args },
}, token);

const mcpList = (baseUrl, token, cursor = undefined, id = 1) => postRpc(baseUrl, '/mcp', {
  jsonrpc: '2.0',
  id,
  method: 'tools/list',
  ...(cursor === undefined ? {} : { params: { cursor } }),
}, token);

function resultPayload(response) {
  assert.ok(response.body && typeof response.body === 'object', JSON.stringify(response));
  assert.equal(response.body.jsonrpc, '2.0');
  assert.ok(Array.isArray(response.body.result?.content), JSON.stringify(response.body));
  const text = response.body.result.content[0].text;
  assert.equal(typeof text, 'string');
  return JSON.parse(text);
}

test('Host extension dispatch: extension calls work without prior tools/list and fail closed on disabled/unknown/bad params', async (t) => {
  const bench = makeBenchService();
  const host = await startHost(t, { policy: ALL_POLICY, bench });

  // First action on a fresh connection: no tools/list preceded this call.
  const listed = await mcpCall(host.baseUrl, host.token, 'bench_list', { project: PROJECT_A });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.result.isError, undefined);
  const payload = resultPayload(listed);
  assert.equal(payload.ok, true);
  assert.equal(payload.projectKey, PROJECT_A);
  assert.equal(payload.benches[0].benchId, BENCH_ID);
  assert.equal(bench.calls.length, 1);
  const request = bench.calls[0];
  assert.equal(request.projectKey, PROJECT_A);
  assert.deepEqual(request.args, { project: PROJECT_A });
  assert.equal(request.scope.level, 'project');
  assert.equal(request.scope.projectKey, PROJECT_A);
  assert.deepEqual(request.client, { kind: 'mcp', pid: 777, name: 'extension-agent' });
  assert.equal(request.now, FIXED_NOW);
  assert.equal(host.dispatches.length, 0, 'bench_list never touches the action dispatcher');

  // Host-side authoritative argument validation: invalid shapes never reach service or dispatcher.
  for (const [name, args, pattern] of [
    ['bench_list', {}, /missing required argument project/u],
    ['bench_list', { project: PROJECT_A, hostEvidence: { role: 'serial' } }, /not supported/u],
    ['bench_list', { project: 'uncategorized' }, /project/u],
    ['bench_bind', validBindArguments({ expectedRevision: -1 }), />= 0/u],
    ['bench_bind', validBindArguments({ bindings: [] }), /at least 1/u],
    ['bench_bind', validBindArguments({ bindings: [{ role: 'ssh', stableDeviceId: 'ssh', identitySource: 'ssh-configured-host-key' }] }), /credentialRef/u],
    ['bench_resolve', { project: PROJECT_A, benchId: 'bad' }, /format/u],
    ['bench_unbind', { project: PROJECT_A, benchId: BENCH_ID }, /expectedRevision/u],
  ]) {
    const response = await mcpCall(host.baseUrl, host.token, name, args);
    assert.equal(response.body.result.isError, true, `${name} invalid shape`);
    const failure = resultPayload(response);
    assert.equal(failure.ok, false);
    assert.equal(failure.error.code, 'tool/invalid-arguments', `${name}: ${pattern}`);
    assert.match(failure.error.message, pattern);
    assert.equal(failure.error.details.tool, name);
  }
  assert.equal(bench.calls.length, 1, 'invalid args did not reach bench service');
  assert.equal(host.dispatches.length, 0);

  // Project token scope mismatch is rejected before bench discovery and never leaks the other project.
  const cross = await mcpCall(host.baseUrl, host.token, 'bench_list', { project: PROJECT_B });
  assert.equal(cross.body.result.isError, true);
  const crossPayload = resultPayload(cross);
  assert.equal(crossPayload.ok, false);
  assert.equal(crossPayload.error.code, 'session/scope-required');
  assert.equal(bench.calls.length, 1);
  assert.equal(JSON.stringify(crossPayload).includes(PROJECT_B), false);

  // Enabled but unimplemented bench tools return a stable structured error and never call services.
  const unimplemented = [
    ['bench_identify', { project: PROJECT_A, candidateId: 'candidate-1' }],
    ['bench_bind', validBindArguments()],
    ['bench_unbind', { project: PROJECT_A, benchId: BENCH_ID, expectedRevision: 1 }],
  ];
  for (const [name, args] of unimplemented) {
    const response = await mcpCall(host.baseUrl, host.token, name, args);
    assert.equal(response.body.result.isError, true, name);
    const failure = resultPayload(response);
    assert.equal(failure.ok, false);
    assert.equal(failure.error.code, 'mcp/tool-not-implemented', name);
    assert.equal(failure.error.details.reason, 'tool-not-implemented');
    assert.equal(failure.error.details.tool, name);
    assert.ok(failure.error.details.module.startsWith('bench-'));
  }
  assert.equal(bench.calls.length, 1);
  assert.equal(host.dispatches.length, 0);

  // Unknown extension/core tool names are JSON-RPC -32602, not structured tool errors.
  const unknown = await mcpCall(host.baseUrl, host.token, 'bench_nope', { project: PROJECT_A });
  assert.equal(unknown.body.error.code, -32602);
  assert.match(unknown.body.error.message, /unknown tool/u);

  // Discovery unavailable is a stable structured error when no bench service is wired.
  const bare = await startHost(t, { policy: ALL_POLICY, bench: null });
  const unavailable = await mcpCall(bare.baseUrl, bare.token, 'bench_list', { project: PROJECT_A });
  assert.equal(unavailable.body.result.isError, true);
  const unavailablePayload = resultPayload(unavailable);
  assert.equal(unavailablePayload.error.code, 'bench/discovery-unavailable');
  assert.equal(unavailablePayload.error.details.reason, 'discovery-unavailable');

  // Service-level failure maps through the shared MCP result envelope.
  const failing = await startHost(t, {
    policy: ALL_POLICY,
    bench: makeBenchService({
      result: {
        ok: false,
        error: { code: 'bench/registry-unavailable', message: 'registry read failed', details: { reason: 'io' } },
      },
    }),
  });
  const failed = await mcpCall(failing.baseUrl, failing.token, 'bench_list', { project: PROJECT_A });
  assert.equal(failed.body.result.isError, true);
  const failedPayload = resultPayload(failed);
  assert.equal(failedPayload.ok, false);
  assert.equal(failedPayload.error.code, 'bench/registry-unavailable');
  assert.deepEqual(failedPayload.error.details, { reason: 'io' });
});

test('Host extension dispatch: disabled modules fail closed before touching bench service or dispatcher', async (t) => {
  const bench = makeBenchService();
  const host = await startHost(t, { policy: DEFAULT_DEPLOYMENT_POLICY, bench });
  const disabledCases = [
    ['bench_list', { project: PROJECT_A }, 'bench-list', 'benchList'],
    ['bench_resolve', { project: PROJECT_A }, 'bench-resolve', 'benchResolve'],
    ['bench_identify', { project: PROJECT_A, candidateId: 'candidate-1' }, 'bench-resolve', 'benchResolve'],
    ['bench_bind', validBindArguments(), 'bench-bind', 'benchBind'],
    ['bench_unbind', { project: PROJECT_A, benchId: BENCH_ID, expectedRevision: 0 }, 'bench-bind', 'benchBind'],
    ['power_session', { project: PROJECT_A, action: 'list' }, 'power', 'power'],
    ['logic_session', { project: PROJECT_A, action: 'list' }, 'logic', 'logic'],
  ];
  for (const [name, args, moduleId, policyKey] of disabledCases) {
    const response = await mcpCall(host.baseUrl, host.token, name, args);
    assert.equal(response.body.result.isError, true, `${name} disabled`);
    const payload = resultPayload(response);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, BENCH_MCP_ERROR_CODES.MODULE_DISABLED, name);
    assert.equal(payload.error.details.reason, 'module-disabled');
    assert.equal(payload.error.details.module, moduleId);
    assert.equal(payload.error.details.tool, name);
    assert.equal(policyKey.length > 0, true);
  }
  assert.equal(bench.calls.length, 0, 'disabled modules never touch bench service');
  assert.equal(host.dispatches.length, 0);

  // Default policy exposes only the core 17 tools: no bench_list and no second page.
  const listedDefault = await mcpList(host.baseUrl, host.token);
  assert.equal(listedDefault.status, 200);
  assert.deepEqual(listedDefault.body.result.tools, TOOLS);
  assert.equal(JSON.stringify(listedDefault.body.result.tools), JSON.stringify(TOOLS));
  assert.equal(Object.hasOwn(listedDefault.body.result, 'nextCursor'), false);
  assert.equal(JSON.stringify(listedDefault.body.result.tools).includes('bench_list'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(listedDefault.body.result), 'utf8') <= MAX_PAGE_TOOLS_BYTES);
  assert.ok(Buffer.byteLength(listedDefault.rawText, 'utf8') <= MAX_STANDARD_RESPONSE_BYTES);

  // Explicitly enabling benchList exposes only the bench_list module page and reaches the bench service.
  const enabled = await startHost(t, { policy: { ...DEFAULT_DEPLOYMENT_POLICY, benchList: true }, bench });
  const allowed = await mcpCall(enabled.baseUrl, enabled.token, 'bench_list', { project: PROJECT_A });
  assert.equal(allowed.body.result.isError, undefined);
  assert.equal(bench.calls.length, 1);
  assert.equal(enabled.dispatches.length, 0);
  const listed = await mcpList(enabled.baseUrl, enabled.token);
  assert.deepEqual(listed.body.result.tools.map((tool) => tool.name), [...TOOL_NAMES]);
  assert.equal(typeof listed.body.result.nextCursor, 'string');
  const second = await mcpList(enabled.baseUrl, enabled.token, listed.body.result.nextCursor);
  assert.deepEqual(second.body.result.tools.map((tool) => tool.name), ['bench_list']);
  assert.equal(Object.hasOwn(second.body.result, 'nextCursor'), false);
  const allPresent = new Set([
    ...listed.body.result.tools.map((tool) => tool.name),
    ...second.body.result.tools.map((tool) => tool.name),
  ]);
  for (const tool of [...BENCH_TOOL_NAMES.slice(1), ...POWER_TOOL_NAMES, ...LOGIC_TOOL_NAMES]) {
    assert.equal(allPresent.has(tool), false, `disabled tool ${tool} absent`);
  }
});

test('Host extension dispatch: power/logic unified validation routes to family dispatcher and legacy-compatible envelopes', async (t) => {
  const host = await startHost(t, { policy: ALL_POLICY });
  const power = await mcpCall(host.baseUrl, host.token, 'power_session', { project: PROJECT_A, action: 'list' });
  assert.equal(power.body.result.isError, undefined);
  const powerPayload = resultPayload(power);
  assert.equal(powerPayload.ok, true);
  assert.equal(powerPayload.action, 'power.session');
  assert.deepEqual(powerPayload.params, { projectKey: PROJECT_A, action: 'list' });
  assert.equal(host.dispatches.length, 1);
  assert.equal(host.dispatches[0].kind, 'dispatchPower');
  assert.equal(host.dispatches[0].body.action, 'power.session');
  assert.equal(host.dispatches[0].body.params.projectKey, PROJECT_A);
  assert.equal('project' in host.dispatches[0].body.params, false);
  assert.equal(host.dispatches[0].body.client.kind, 'mcp');

  const powerBad = await mcpCall(host.baseUrl, host.token, 'power_control', { project: PROJECT_A, action: 'stop_output' });
  assert.equal(powerBad.body.result.isError, true);
  const powerBadPayload = resultPayload(powerBad);
  assert.equal(powerBadPayload.error.code, 'tool/invalid-arguments');
  assert.equal(powerBadPayload.error.details.tool, 'power_control');
  assert.equal(host.dispatches.length, 1);

  const logic = await mcpCall(host.baseUrl, host.token, 'logic_session', { project: PROJECT_A, action: 'list' });
  assert.equal(logic.body.result.isError, undefined);
  const logicPayload = resultPayload(logic);
  assert.equal(logicPayload.ok, true);
  assert.equal(logicPayload.action, 'logic.session');
  assert.deepEqual(logicPayload.params, { projectKey: PROJECT_A, action: 'list' });
  assert.equal(host.dispatches.length, 2);
  assert.equal(host.dispatches[1].kind, 'dispatchLogic');
  assert.equal(host.dispatches[1].body.client.kind, 'mcp');
  const logicBad = await mcpCall(host.baseUrl, host.token, 'logic_capture', { project: PROJECT_A, action: 'config', sessionId: 's-1' });
  assert.equal(logicBad.body.result.isError, true);
  const logicBadPayload = resultPayload(logicBad);
  assert.equal(logicBadPayload.error.code, 'tool/invalid-arguments');
  assert.equal(logicBadPayload.error.details.tool, 'logic_capture');
  assert.equal(host.dispatches.length, 2);
});

test('proxy and Host extension dispatch agree on tools/list and calls (HTTP/stdio parity), without prior tools/list', async (t) => {
  // The proxy only knows pure static catalog modules, never optional service modules.
  const proxySource = readFileSync(path.join(ROOT, 'mcp/proxy.mjs'), 'utf8');
  const specs = importSpecifiers(proxySource);
  assert.ok(specs.includes('../host/mcp-catalog.js'));
  for (const spec of specs) {
    for (const forbidden of [
      'power-mcp-face', 'logic-mcp-face', 'bench-discovery', 'bench-registry',
      'power-service', 'logic-service', 'serialport', 'winusb',
    ]) {
      assert.equal(spec.includes(forbidden), false, `proxy must not import optional service ${spec}`);
    }
  }

  const host = await startHost(t, { policy: ALL_POLICY, bench: makeBenchService() });
  const link = createHostLink({
    env: { ...process.env },
    warn: () => {},
    fetchImpl: fetch,
  });
  assert.equal(link.primeLink({ url: host.baseUrl, token: ROOT_TOKEN, pid: process.pid }), true);
  t.after(async () => { await link.dispose(); });
  const server = createMcpServer({ host: link, policy: ALL_POLICY, now: () => FIXED_NOW });

  // initialize advertises static listChanged:false identically on both transports.
  const proxyInit = await server({
    jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' },
  });
  const httpInit = await postRpc(host.baseUrl, '/mcp', {
    jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' },
  }, host.token);
  assert.deepEqual(proxyInit.result, httpInit.body.result);
  assert.deepEqual(proxyInit.result.capabilities, { tools: { listChanged: false } });

  // First proxy request is tools/call bench_list, with no prior tools/list.
  const proxyCall = await server({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: PROJECT_A } },
  });
  assert.equal(proxyCall.result.isError, undefined);
  const proxyPayload = JSON.parse(proxyCall.result.content[0].text);
  assert.equal(proxyPayload.ok, true);
  assert.equal(proxyPayload.projectKey, PROJECT_A);
  assert.equal(proxyPayload.benches[0].benchId, BENCH_ID);

  // Direct HTTP Host call for the same tool returns the same payload shape.
  const httpCall = await mcpCall(host.baseUrl, host.token, 'bench_list', { project: PROJECT_A });
  assert.deepEqual(proxyPayload, resultPayload(httpCall));

  // Invalid extension args reach the Host for authoritative validation (no local schema reject).
  const invalid = await server({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'bench_bind', arguments: validBindArguments({ expectedRevision: -1 }) },
  });
  assert.equal(invalid.result.isError, true);
  const invalidPayload = JSON.parse(invalid.result.content[0].text);
  assert.equal(invalidPayload.error.code, 'tool/invalid-arguments');
  assert.equal(invalidPayload.error.details.tool, 'bench_bind');

  // tools/list pages are identical between stdio proxy and Host HTTP; cursors are
  // server-issued per process (opaque, not comparable across transports) and each
  // transport walks its own chain while full responses stay <= 18432 B.
  let proxyCursor;
  let httpCursor;
  let proxyPages = 0;
  let httpPages = 0;
  for (let pageIndex = 0; pageIndex < 8; pageIndex += 1) {
    const viaProxy = await server({
      jsonrpc: '2.0', id: 100 + pageIndex, method: 'tools/list',
      ...(proxyCursor === undefined ? {} : { params: { cursor: proxyCursor } }),
    });
    const viaHttp = await mcpList(host.baseUrl, host.token, httpCursor, 200 + pageIndex);
    if (pageIndex === 0) {
      assert.deepEqual(viaProxy.result.tools, TOOLS);
      assert.deepEqual(viaHttp.body.result.tools, TOOLS);
      assert.equal(JSON.stringify(viaProxy.result.tools), JSON.stringify(TOOLS));
      assert.equal(JSON.stringify(viaHttp.body.result.tools), JSON.stringify(TOOLS));
      assert.equal(Buffer.byteLength(JSON.stringify(viaProxy.result.tools), 'utf8'), LEGACY_CORE_TOOLS_BYTES);
      assert.equal(Buffer.byteLength(JSON.stringify(viaHttp.body.result.tools), 'utf8'), LEGACY_CORE_TOOLS_BYTES);
      assert.ok(CORE_PAGE_TOOLS_BYTES <= MAX_PAGE_TOOLS_BYTES);
      assert.ok(Buffer.byteLength(JSON.stringify(viaProxy), 'utf8') <= maxResponseBytesForId(100 + pageIndex),
        'stdio full JSON-RPC response must stay within deterministic id-parameterized budget');
      assert.ok(Buffer.byteLength(viaHttp.rawText, 'utf8') <= maxResponseBytesForId(200 + pageIndex),
        'HTTP full JSON-RPC response must stay within deterministic id-parameterized budget');
      assert.ok(Buffer.byteLength(JSON.stringify(viaProxy.result), 'utf8') <= MAX_PAGE_RESULT_BYTES);
    }
    assert.deepEqual(viaProxy.result.tools, viaHttp.body.result.tools, `page ${pageIndex} tools`);
    assert.equal(Object.hasOwn(viaProxy.result, 'nextCursor'), Object.hasOwn(viaHttp.body.result, 'nextCursor'));
    if (viaProxy.result.nextCursor === undefined) {
      assert.equal(viaHttp.body.result.nextCursor, undefined);
      proxyCursor = undefined;
      httpCursor = undefined;
      break;
    }
    proxyPages += 1;
    httpPages += 1;
    assert.equal(typeof viaProxy.result.nextCursor, 'string');
    assert.equal(typeof viaHttp.body.result.nextCursor, 'string');
    proxyCursor = viaProxy.result.nextCursor;
    httpCursor = viaHttp.body.result.nextCursor;
  }
  assert.equal(proxyCursor, undefined);
  assert.equal(httpCursor, undefined);
  assert.equal(proxyPages, 5);
  assert.equal(httpPages, 5);

  // Parity for structured errors: missing service, disabled, bad cursor.
  const unavailableResolve = await server({
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'bench_resolve', arguments: { project: PROJECT_A } },
  });
  const unavailableResolveHttp = await mcpCall(host.baseUrl, host.token, 'bench_resolve', { project: PROJECT_A });
  assert.deepEqual(unavailableResolve.result, unavailableResolveHttp.body.result);
  assert.equal(JSON.parse(unavailableResolve.result.content[0].text).error.code, 'bench/discovery-unavailable');

  const badCursor = await server({
    jsonrpc: '2.0', id: 4, method: 'tools/list', params: { cursor: 'bad' },
  });
  assert.equal(badCursor.error.code, -32602);
  const badCursorHttp = await mcpList(host.baseUrl, host.token, 'bad');
  assert.equal(badCursorHttp.body.error.code, -32602);

  // Disabled proxy module fails closed locally; enabled extension is forwarded to host.
  const proxyCalls = [];
  const stubHost = {
    async callTool(name, args) {
      proxyCalls.push({ name, args });
      return { ok: true, value: { echoed: name, args } };
    },
  };
  const disabledProxy = createMcpServer({
    host: stubHost,
    policy: { ...DEFAULT_DEPLOYMENT_POLICY, benchList: true },
    now: () => FIXED_NOW,
  });
  const disabled = await disabledProxy({
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'bench_resolve', arguments: { project: PROJECT_A } },
  });
  assert.equal(disabled.result.isError, true);
  const disabledPayload = JSON.parse(disabled.result.content[0].text);
  assert.equal(disabledPayload.error.code, 'mcp/module-disabled');
  assert.equal(disabledPayload.error.details.tool, 'bench_resolve');
  assert.equal(proxyCalls.length, 0);

  const forwarded = await disabledProxy({
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: PROJECT_A } },
  });
  assert.equal(forwarded.result.isError, undefined);
  assert.deepEqual(JSON.parse(forwarded.result.content[0].text), {
    ok: true, echoed: 'bench_list', args: { project: PROJECT_A },
  });
  assert.deepEqual(proxyCalls, [{ name: 'bench_list', args: { project: PROJECT_A } }]);

  const unknown = await disabledProxy({
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'not_a_tool', arguments: { project: PROJECT_A } },
  });
  assert.equal(unknown.error.code, -32602);
  assert.equal(proxyCalls.length, 1);
});

test('proxy maps old Host -32602, offline Host and disabled capability to stable structured errors', async (t) => {
  // Real HTTP old Host: /client/register succeeds, /mcp tools/call rejects unknown extension name with -32602.
  const oldRequests = [];
  const oldServer = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', () => {
      const body = raw === '' ? {} : JSON.parse(raw);
      const send = (status, payload) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      if (request.url?.startsWith('/client/register')) {
        send(200, {
          clientId: 1,
          token: TOKEN(41),
          scope: { level: 'project', projectKey: body.project },
        });
        return;
      }
      if (request.url?.startsWith('/client/revoke')) {
        send(200, { ok: true, value: { revoked: true } });
        return;
      }
      if (request.url?.startsWith('/mcp')) {
        oldRequests.push(body);
        send(200, {
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32602, message: `unknown tool ${body.params?.name}` },
        });
        return;
      }
      send(404, { ok: false, error: { code: 'host/not-found', message: 'not found' } });
    });
  });
  await new Promise((resolve) => oldServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    oldServer.closeAllConnections?.();
    await new Promise((resolve) => oldServer.close(resolve));
  });
  const oldUrl = `http://127.0.0.1:${oldServer.address().port}`;
  const oldLink = createHostLink({
    env: { ...process.env },
    warn: () => {},
    fetchImpl: fetch,
  });
  assert.equal(oldLink.primeLink({ url: oldUrl, token: ROOT_TOKEN, pid: 4242 }), true);
  t.after(async () => { await oldLink.dispose(); });
  const oldProxy = createMcpServer({ host: oldLink, policy: ALL_POLICY, now: () => FIXED_NOW });
  const oldHost = await oldProxy({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: PROJECT_A } },
  });
  assert.equal(oldHost.result.isError, true);
  const oldPayload = JSON.parse(oldHost.result.content[0].text);
  assert.equal(oldPayload.ok, false);
  assert.equal(oldPayload.error.code, BENCH_MCP_ERROR_CODES.EXTENSION_UNSUPPORTED);
  assert.equal(oldPayload.error.details.reason, 'extension-unsupported');
  assert.equal(oldPayload.error.details.hostCode, -32602);
  // No tools/list was sent first; the Host still received the extension tools/call.
  assert.equal(oldRequests.length, 1);
  assert.equal(oldRequests[0].method, 'tools/call');
  assert.equal(oldRequests[0].params.name, 'bench_list');
  assert.deepEqual(oldRequests[0].params.arguments, { project: PROJECT_A });

  // Offline proxy: the existing host-not-running error passes through as a stable structured tool error.
  const offlineProxy = createMcpServer({
    host: {
      async callTool() {
        return { ok: false, error: { code: 'host-not-running', message: 'host is not running' } };
      },
    },
    policy: ALL_POLICY,
    now: () => FIXED_NOW,
  });
  const offline = await offlineProxy({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'bench_list', arguments: { project: PROJECT_A } },
  });
  assert.equal(offline.result.isError, true);
  const offlinePayload = JSON.parse(offline.result.content[0].text);
  assert.equal(offlinePayload.ok, false);
  assert.equal(offlinePayload.error.code, 'host-not-running');
  assert.equal(offlinePayload.error.code === BENCH_MCP_ERROR_CODES.EXTENSION_UNSUPPORTED, false);
});

test('legacy /mcp/power and /mcp/logic stay compatible, mark compatibility version and match unified calls', async (t) => {
  const host = await startHost(t, { policy: ALL_POLICY });
  const compatHeader = String(LEGACY_MCP_COMPATIBILITY_VERSION);

  for (const [endpoint, expectedTools, expectedNames] of [
    ['/mcp/power', POWER_TOOLS, POWER_TOOL_NAMES],
    ['/mcp/logic', LOGIC_TOOLS, LOGIC_TOOL_NAMES],
  ]) {
    const listed = await postRpc(host.baseUrl, endpoint, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, host.token);
    assert.equal(listed.status, 200);
    assert.equal(listed.headers.get('x-skylight-mcp-compat-version'), compatHeader);
    assert.deepEqual(listed.body.result.tools, expectedTools);
    assert.deepEqual(listed.body.result.tools.map((tool) => tool.name), expectedNames);
  }

  // Same names/params/results on legacy and unified endpoints.
  for (const { endpoint, tool, args, action, kind } of [
    {
      endpoint: '/mcp/power',
      tool: 'power_session',
      args: { project: PROJECT_A, action: 'list' },
      action: 'power.session',
      kind: 'dispatchPower',
    },
    {
      endpoint: '/mcp/logic',
      tool: 'logic_session',
      args: { project: PROJECT_A, action: 'list' },
      action: 'logic.session',
      kind: 'dispatchLogic',
    },
  ]) {
    const before = host.dispatches.length;
    const legacy = await postRpc(host.baseUrl, endpoint, {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args },
    }, host.token);
    assert.equal(legacy.headers.get('x-skylight-mcp-compat-version'), compatHeader);
    const legacyPayload = resultPayload(legacy);
    assert.equal(legacyPayload.ok, true);
    assert.equal(legacyPayload.action, action);
    assert.deepEqual(legacyPayload.params, { projectKey: PROJECT_A, action: 'list' });

    const unifiedResponse = await mcpCall(host.baseUrl, host.token, tool, args);
    const unifiedPayload = resultPayload(unifiedResponse);
    assert.deepEqual(unifiedPayload, legacyPayload);
    assert.equal(host.dispatches.length, before + 2);
    assert.equal(host.dispatches[before].kind, kind);
    assert.equal(host.dispatches[before + 1].kind, kind);
    assert.deepEqual(host.dispatches[before].body, host.dispatches[before + 1].body);
  }

  // Invalid arguments keep the same structured validation error on both endpoints.
  const legacyInvalid = await postRpc(host.baseUrl, '/mcp/power', {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'power_control', arguments: { project: PROJECT_A, action: 'stop_output' } },
  }, host.token);
  assert.equal(legacyInvalid.headers.get('x-skylight-mcp-compat-version'), compatHeader);
  const unifiedInvalid = await mcpCall(host.baseUrl, host.token, 'power_control', {
    project: PROJECT_A, action: 'stop_output',
  });
  assert.deepEqual(resultPayload(legacyInvalid), resultPayload(unifiedInvalid));
  assert.equal(resultPayload(legacyInvalid).error.code, 'tool/invalid-arguments');

  // Core /mcp page stays the byte-identical 17-tool catalog even with modules enabled.
  const core = await mcpList(host.baseUrl, host.token);
  assert.deepEqual(core.body.result.tools, TOOLS);
  assert.equal(JSON.stringify(core.body.result.tools), JSON.stringify(TOOLS));
  assert.equal(Buffer.byteLength(JSON.stringify(core.body.result.tools), 'utf8'), CORE_PAGE_TOOLS_BYTES);
  assert.equal(Buffer.byteLength(JSON.stringify(TOOLS), 'utf8'), LEGACY_CORE_TOOLS_BYTES);
  assert.ok(Buffer.byteLength(core.rawText, 'utf8') <= MAX_STANDARD_RESPONSE_BYTES);
  assert.equal(core.body.result.nextCursor === undefined, false);

  // Legacy endpoints remain absent when their module is disabled, and still expose the compat marker.
  const disabledHost = await startHost(t, { policy: DEFAULT_DEPLOYMENT_POLICY });
  for (const endpoint of ['/mcp/power', '/mcp/logic']) {
    const absent = await postRpc(disabledHost.baseUrl, endpoint, {
      jsonrpc: '2.0', id: 1, method: 'tools/list',
    }, disabledHost.token);
    assert.equal(absent.status, 404);
    assert.equal(absent.headers.get('x-skylight-mcp-compat-version'), compatHeader);
  }
});

test('power and logic via the stdio executable match unified and legacy HTTP only on opt-in', async (t) => {
  const enabled = { SKYLIGHT_POWER_MCP: '1', SKYLIGHT_LOGIC_MCP: '1' };
  const host = await startHost(t, { policy: null, env: enabled });
  const register = t.mock.method(host.clients, 'register');
  const cases = [
    ['power_session', { action: 'list' }],
    ['power_control', { action: 'stop_output', sessionId: 'p' }],
    ['power_read', { action: 'raw', sessionId: 'p', limit: 10 }],
    ['power_events', { action: 'read' }],
    ['logic_session', { action: 'list' }],
    ['logic_capture', { action: 'stop', sessionId: 'l' }],
    ['logic_read', { action: 'samples', sessionId: 'l', limit: 10 }],
    ['logic_edges', { action: 'edges', sessionId: 'l' }],
  ];
  assert.deepEqual(cases.map(([name]) => name), [...POWER_TOOL_NAMES, ...LOGIC_TOOL_NAMES]);

  // Keep the Host enabled even for the default proxy so it cannot mask a local gate regression.
  for (const optIn of [false, true]) {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp/proxy.mjs'),
      '--url', host.baseUrl, '--root-token', ROOT_TOKEN, '--pid', String(process.pid)], {
      env: { SystemRoot: process.env.SystemRoot, ...(optIn ? enabled : {}) },
      timeout: 20_000,
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    let id = 0;
    const request = async (method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      const response = JSON.parse(line.value);
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    };
    const core = await request('tools/list');
    assert.deepEqual(core.tools, TOOLS);
    assert.equal(Buffer.byteLength(JSON.stringify(core.tools)), 18418);
    let cursor = core.nextCursor;
    if (optIn) {
      for (const names of [POWER_TOOL_NAMES, LOGIC_TOOL_NAMES]) {
        const page = await request('tools/list', { cursor });
        assert.deepEqual(page.tools.map((tool) => tool.name), names);
        assert.ok(Buffer.byteLength(JSON.stringify(page.tools)) <= MAX_PAGE_TOOLS_BYTES);
        cursor = page.nextCursor;
      }
    }
    assert.equal(cursor, undefined);
    assert.equal(register.mock.callCount(), 0, 'static listing must not register a Host client');
    assert.equal(host.dispatches.length, 0);
    for (const [name, args] of cases) {
      const params = { name, arguments: { project: PROJECT_A, ...args } };
      const result = await request('tools/call', params);
      if (!optIn) {
        assert.equal(result.isError, true);
        assert.equal(JSON.parse(result.content[0].text).error.code, 'mcp/module-disabled');
        assert.equal(host.dispatches.length, 0);
        continue;
      }
      const family = name.split('_')[0];
      assert.equal(result.isError, undefined, result.content[0].text);
      assert.equal(JSON.parse(result.content[0].text).action, name.replace('_', '.'));
      assert.equal(host.dispatches.at(-1).kind, family === 'power' ? 'dispatchPower' : 'dispatchLogic');
      for (const endpoint of ['/mcp', `/mcp/${family}`]) {
        const httpCall = await postRpc(host.baseUrl, endpoint, {
          jsonrpc: '2.0', id, method: 'tools/call', params,
        }, host.token);
        assert.deepEqual(result, httpCall.body.result, name);
      }
    }
    if (optIn) {
      for (const name of ['power_control', 'logic_capture']) {
        const args = { project: PROJECT_A, action: name === 'power_control' ? 'stop_output' : 'stop' };
        const invalid = await request('tools/call', { name, arguments: args });
        assert.equal(invalid.isError, true);
        assert.equal(JSON.parse(invalid.content[0].text).error.code, 'tool/invalid-arguments');
        assert.deepEqual(invalid, (await mcpCall(host.baseUrl, host.token, name, args)).body.result);
      }
    }
    assert.equal(register.mock.callCount(), optIn ? 1 : 0);
    const closed = once(child, 'close');
    child.stdin.end();
    assert.deepEqual(await closed, [0, null], stderr);
  }
  assert.equal(host.dispatches.length, cases.length * 3);
});

test('Host and proxy share one deployment policy source; default never advertises bench_list', async (t) => {
  const defaultHost = await startHost(t, { policy: null, bench: null, env: {} });
  const defaultList = await mcpList(defaultHost.baseUrl, defaultHost.token);
  assert.equal(defaultList.status, 200);
  assert.deepEqual(defaultList.body.result.tools, TOOLS);
  assert.equal(Object.hasOwn(defaultList.body.result, 'nextCursor'), false);
  assert.equal(JSON.stringify(defaultList.body).includes('bench_list'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(defaultList.body.result), 'utf8') <= MAX_PAGE_TOOLS_BYTES);
  assert.ok(Buffer.byteLength(defaultList.rawText, 'utf8') <= MAX_STANDARD_RESPONSE_BYTES);

  const stubHost = { async callTool() { throw new Error('tools/list must not call host'); } };
  const defaultProxy = createMcpServer({ host: stubHost, env: {}, now: () => FIXED_NOW });
  const defaultProxyList = await defaultProxy({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(defaultProxyList.result.tools, TOOLS);
  assert.equal(Object.hasOwn(defaultProxyList.result, 'nextCursor'), false);

  // Explicit SKYLIGHT_BENCH_LIST=1 enables the same bench-list page on Host and proxy.
  const env = { SKYLIGHT_BENCH_LIST: '1' };
  const benchHost = await startHost(t, { policy: null, bench: makeBenchService(), env });
  const hostPages = [];
  let hostCursor;
  for (let page = 0; page < 8; page += 1) {
    const response = await mcpList(benchHost.baseUrl, benchHost.token, hostCursor, 1);
    assert.equal(response.status, 200);
    assert.ok(Buffer.byteLength(response.rawText, 'utf8') <= MAX_STANDARD_RESPONSE_BYTES);
    hostPages.push(response.body.result.tools.map((tool) => tool.name));
    hostCursor = response.body.result.nextCursor;
    if (hostCursor === undefined) break;
  }
  assert.deepEqual(hostPages, [[...TOOL_NAMES], ['bench_list']]);
  const envProxyHost = {
    async callTool() { return { ok: false, error: { code: 'host-not-running', message: 'stub' } }; },
  };
  const envProxy = createMcpServer({ host: envProxyHost, env, now: () => FIXED_NOW });
  const proxyPages = [];
  let proxyCursor;
  for (let page = 0; page < 8; page += 1) {
    const response = await envProxy({
      jsonrpc: '2.0',
      id: page + 1,
      method: 'tools/list',
      ...(proxyCursor === undefined ? {} : { params: { cursor: proxyCursor } }),
    });
    proxyPages.push(response.result.tools.map((tool) => tool.name));
    proxyCursor = response.result.nextCursor;
    if (proxyCursor === undefined) break;
  }
  assert.deepEqual(proxyPages, hostPages);

  const offHost = await startHost(t, { policy: null, bench: null, env: { SKYLIGHT_BENCH_LIST: '0' } });
  const offList = await mcpList(offHost.baseUrl, offHost.token);
  assert.equal(offList.body.result.tools.some((tool) => tool.name === 'bench_list'), false);
  const offProxy = createMcpServer({ host: stubHost, env: { SKYLIGHT_BENCH_LIST: '0' }, now: () => FIXED_NOW });
  const offProxyList = await offProxy({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(offProxyList.result.tools.some((tool) => tool.name === 'bench_list'), false);
});

test('non-string tool names fail with fixed -32602 on Host /mcp, /mcp/logic, /mcp/power and stdio proxy', async (t) => {
  const host = await startHost(t, { policy: ALL_POLICY, bench: makeBenchService() });
  const hostileNames = [
    { toString: null },
    ['serial_list'],
    null,
    42,
    { valueOf: null, toString: null },
  ];
  for (const name of hostileNames) {
    const response = await postRpc(host.baseUrl, '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: { project: PROJECT_A } },
    }, host.token);
    assert.equal(response.status, 200, `HTTP status for ${JSON.stringify(name)}`);
    assert.equal(response.body.error?.code, -32602);
    assert.equal(response.body.error?.message, INVALID_TOOL_NAME_MESSAGE);
  }
  // Missing name is also a non-string.
  const missing = await postRpc(host.baseUrl, '/mcp', {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { arguments: { project: PROJECT_A } },
  }, host.token);
  assert.equal(missing.status, 200);
  assert.equal(missing.body.error?.code, -32602);
  assert.equal(missing.body.error?.message, INVALID_TOOL_NAME_MESSAGE);
  // Arbitrary strings (including empty) stay safe unknown-tool errors, never 500.
  for (const name of ['', 'nope']) {
    const unknown = await postRpc(host.baseUrl, '/mcp', {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: { project: PROJECT_A } },
    }, host.token);
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.error?.code, -32602);
    assert.match(String(unknown.body.error?.message), /^unknown tool /u);
  }

  for (const endpoint of ['/mcp/logic', '/mcp/power']) {
    for (const name of hostileNames) {
      const response = await postRpc(host.baseUrl, endpoint, {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name, arguments: { project: PROJECT_A } },
      }, host.token);
      assert.equal(response.status, 200, `${endpoint} status for ${JSON.stringify(name)}`);
      assert.equal(response.body.error?.code, -32602, `${endpoint} ${JSON.stringify(name)}`);
      assert.equal(response.body.error?.message, INVALID_TOOL_NAME_MESSAGE);
    }
  }

  const proxyCalls = [];
  const proxy = createMcpServer({
    host: {
      async callTool(name, args) {
        proxyCalls.push({ name, args });
        return { ok: true, value: {} };
      },
    },
    policy: ALL_POLICY,
    now: () => FIXED_NOW,
  });
  for (const name of hostileNames) {
    const response = await proxy({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name, arguments: { project: PROJECT_A } },
    });
    assert.equal(response.error?.code, -32602, `proxy ${JSON.stringify(name)}`);
    assert.equal(response.error?.message, INVALID_TOOL_NAME_MESSAGE);
    assert.equal(response.result, undefined);
  }
  assert.equal(proxyCalls.length, 0, 'malformed tool names never reach the host');

  // Real stdio transport frames the same call without a native TypeError.
  const input = new PassThrough();
  const output = new PassThrough();
  output.setEncoding('utf8');
  let stdioOut = '';
  output.on('data', (chunk) => { stdioOut += chunk; });
  const stdio = createStdioServer({
    host: { async callTool() { throw new Error('stdio must not call host'); } },
    input,
    output,
    stderr: new PassThrough(),
    policy: ALL_POLICY,
    now: () => FIXED_NOW,
  });
  input.write(`${JSON.stringify({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: { toString: null }, arguments: { project: PROJECT_A } },
  })}\n`);
  input.end();
  await stdio.done;
  const stdioResponse = JSON.parse(stdioOut.trim());
  assert.equal(stdioResponse.error?.code, -32602);
  assert.equal(stdioResponse.error?.message, INVALID_TOOL_NAME_MESSAGE);
  assert.equal(host.dispatches.length, 0);
  assert.equal(host.bench.calls.length, 0);
});

test('P1-1 transport budget: HTTP and stdio pin exact wire bytes across short, 128-CJK, 512-ASCII and escaped ids while keeping legacy 17 tools byte-identical', async (t) => {
  const probedIds = [
    ['short-numeric', 1],
    ['cjk-128', '汉'.repeat(128)],
    ['ascii-512', 'a'.repeat(512)],
    ['escaped-64', '"\\'.repeat(64)],
  ];
  for (const [policyName, policy] of [
    ['default', DEFAULT_DEPLOYMENT_POLICY],
    ['all', ALL_POLICY],
  ]) {
    const host = await startHost(t, { policy, bench: makeBenchService() });
    for (const [idLabel, id] of probedIds) {
      const idBytes = jsonRpcIdBytes(id);
      const httpCeiling = maxResponseBytesForId(id, { stdio: false });
      const stdioCeiling = maxResponseBytesForId(id, { stdio: true });

      // Real HTTP walk across all pages under this policy and id.
      let httpCursor;
      let pageIndex = 0;
      for (;;) {
        const res = await mcpList(host.baseUrl, host.token, httpCursor, id);
        assert.equal(res.status, 200, `${policyName}/${idLabel}/page${pageIndex}`);
        assert.equal(res.body.id, id);
        const toolsBytes = Buffer.byteLength(JSON.stringify(res.body.result.tools), 'utf8');
        const resultBytes = Buffer.byteLength(JSON.stringify(res.body.result), 'utf8');
        const wireBytes = Buffer.byteLength(res.rawText, 'utf8');
        assert.equal(Number(res.headers.get('content-length')), wireBytes);
        assert.ok(toolsBytes <= MAX_PAGE_TOOLS_BYTES, `${policyName}/${idLabel}/page${pageIndex} tools`);
        assert.ok(resultBytes <= MAX_PAGE_RESULT_BYTES, `${policyName}/${idLabel}/page${pageIndex} result`);
        assert.equal(wireBytes, resultBytes + JSONRPC_ENVELOPE_BASE_BYTES + idBytes);
        assert.ok(wireBytes <= httpCeiling, `${policyName}/${idLabel}/page${pageIndex} HTTP ${wireBytes} > ${httpCeiling}`);
        if (pageIndex === 0) {
          assert.deepEqual(res.body.result.tools, TOOLS);
          assert.equal(JSON.stringify(res.body.result.tools), JSON.stringify(TOOLS));
          assert.equal(toolsBytes, LEGACY_CORE_TOOLS_BYTES);
          if (policyName === 'default') assert.equal(resultBytes, 18428);
          else assert.equal(resultBytes, 18463);
        } else {
          // Every extension page stays <= 18432 B even with 128-CJK / 512-ASCII / escaped ids.
          assert.ok(wireBytes <= MAX_PAGE_TOOLS_BYTES, `${policyName}/${idLabel}/page${pageIndex} ext HTTP ${wireBytes} > 18432`);
        }
        httpCursor = res.body.result.nextCursor;
        if (httpCursor === undefined) break;
        pageIndex += 1;
      }

      // Real stdio framing walk across all pages under this policy and id.
      const input = new PassThrough();
      const output = new PassThrough();
      output.setEncoding('utf8');
      const lines = [];
      let remainder = '';
      const lineWaiters = [];
      output.on('data', (chunk) => {
        remainder += chunk;
        for (let nl = remainder.indexOf('\n'); nl >= 0; nl = remainder.indexOf('\n')) {
          const rawLine = remainder.slice(0, nl + 1);
          remainder = remainder.slice(nl + 1);
          const waiter = lineWaiters.shift();
          if (waiter !== undefined) waiter(rawLine);
          else lines.push(rawLine);
        }
      });
      const nextRawLine = () => (lines.length > 0
        ? Promise.resolve(lines.shift())
        : new Promise((resolve) => lineWaiters.push(resolve)));
      const stdio = createStdioServer({
        host: { async callTool() { throw new Error('tools/list must not call host'); } },
        input,
        output,
        stderr: new PassThrough(),
        policy,
        now: () => FIXED_NOW,
      });
      let stdioCursor;
      let stdioPageIndex = 0;
      for (;;) {
        input.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/list',
          ...(stdioCursor === undefined ? {} : { params: { cursor: stdioCursor } }),
        })}\n`);
        const rawLine = await nextRawLine();
        assert.ok(rawLine.endsWith('\n'));
        const parsed = JSON.parse(rawLine);
        assert.equal(parsed.id, id);
        const resultBytes = Buffer.byteLength(JSON.stringify(parsed.result), 'utf8');
        const lineBytes = Buffer.byteLength(rawLine, 'utf8');
        assert.equal(lineBytes, resultBytes + JSONRPC_ENVELOPE_BASE_BYTES + STDIO_LINE_DELIMITER_BYTES + idBytes);
        assert.ok(lineBytes <= stdioCeiling, `${policyName}/${idLabel}/stdio${stdioPageIndex} ${lineBytes} > ${stdioCeiling}`);
        if (stdioPageIndex === 0) {
          assert.deepEqual(parsed.result.tools, TOOLS);
          assert.equal(JSON.stringify(parsed.result.tools), JSON.stringify(TOOLS));
        } else {
          assert.ok(lineBytes <= MAX_PAGE_TOOLS_BYTES, `${policyName}/${idLabel}/stdio${stdioPageIndex} ext ${lineBytes} > 18432`);
        }
        stdioCursor = parsed.result.nextCursor;
        if (stdioCursor === undefined) break;
        stdioPageIndex += 1;
      }
      input.end();
      await stdio.done;
    }
  }
});

test('P1-3 instance isolation: cursor issued by Host A is rejected by Host B after close (and concurrently), and across MCP proxy instances', async (t) => {
  const env = { SKYLIGHT_BENCH_LIST: '1' };
  const hostA = await startHost(t, { policy: null, bench: makeBenchService(), env });
  const page0A = await mcpList(hostA.baseUrl, hostA.token);
  assert.equal(page0A.status, 200);
  const cursorFromA = page0A.body.result.nextCursor;
  assert.equal(typeof cursorFromA, 'string');

  // While Host A is still running, another Host instance in the same process rejects Host A's cursor.
  const hostConcurrent = await startHost(t, { policy: null, bench: makeBenchService(), env });
  const concurrentReplay = await mcpList(hostConcurrent.baseUrl, hostConcurrent.token, cursorFromA);
  assert.equal(concurrentReplay.status, 200);
  assert.equal(concurrentReplay.body.error?.code, -32602);
  assert.equal(concurrentReplay.body.result, undefined);

  // Close Host A, then start a new Host B in the same process with identical policy and clock: must reject cursorFromA.
  await hostA.server.close();
  const hostB = await startHost(t, { policy: null, bench: makeBenchService(), env });
  const replayAfterClose = await mcpList(hostB.baseUrl, hostB.token, cursorFromA);
  assert.equal(replayAfterClose.status, 200);
  assert.equal(replayAfterClose.body.error?.code, -32602);
  assert.equal(replayAfterClose.body.result, undefined);

  // Host B's own cursors still work normally.
  const page0B = await mcpList(hostB.baseUrl, hostB.token);
  const page1B = await mcpList(hostB.baseUrl, hostB.token, page0B.body.result.nextCursor);
  assert.equal(page1B.status, 200);
  assert.deepEqual(page1B.body.result.tools.map((tool) => tool.name), ['bench_list']);

  // Separate stdio proxy instances in the same process do not share cursor state either.
  const stubHost = { async callTool() { throw new Error('unused'); } };
  const proxyA = createMcpServer({ host: stubHost, env, now: () => FIXED_NOW });
  const proxyB = createMcpServer({ host: stubHost, env, now: () => FIXED_NOW });
  const proxyPage0A = await proxyA({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const proxyReplay = await proxyB({
    jsonrpc: '2.0', id: 2, method: 'tools/list', params: { cursor: proxyPage0A.result.nextCursor },
  });
  assert.equal(proxyReplay.error?.code, -32602);
  assert.equal(proxyReplay.result, undefined);
});

test('P2-1 Host authoritative scope mismatch rejection writes redacted failed audit before returning session/scope-required', async (t) => {
  const fs = createFakeFileSystem();
  const registryPath = '/virtual/skylight/benches.json';
  fs.setFile(registryPath, `${JSON.stringify(makeDocument({}, 1))}\n`);
  const registry = createBenchRegistry({
    path: registryPath,
    fs,
    platform: 'linux',
    now: () => FIXED_NOW,
    tmpIdFactory: () => 'tmp-audit',
  });
  let enumerateCalls = 0;
  const discovery = createBenchDiscovery({
    readDeviceDirectory: async () => {
      enumerateCalls += 1;
      return { interfaces: [], candidates: [] };
    },
    registry,
    now: () => FIXED_NOW,
  });
  const auditRecords = [];
  const audit = {
    async recordBestEffort(entry) {
      auditRecords.push(entry);
      return entry;
    },
  };
  const bench = createBenchListService({ discovery, registry, audit, now: () => FIXED_NOW });

  const clients = new ClientRegistry({ rootToken: ROOT_TOKEN });
  const alphaGranted = clients.register({
    kind: 'mcp',
    projectKey: 'project-alpha',
    agent: 'alpha-agent',
    pid: 888,
  });
  const server = createHostServer({
    dispatcher: makeDispatcher().dispatcher,
    clientRegistry: clients,
    deploymentPolicy: { ...DEFAULT_DEPLOYMENT_POLICY, benchList: true },
    bench,
    now: () => FIXED_NOW,
  });
  const port = await server.listen();
  t.after(async () => { await server.close(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  const enumBefore = enumerateCalls;

  const response = await mcpCall(baseUrl, alphaGranted.token, 'bench_list', { project: 'project-gamma' });
  assert.equal(response.status, 200);
  assert.equal(response.body.result.isError, true);
  const payload = resultPayload(response);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, 'session/scope-required');
  assert.equal(payload.error.details?.reason, 'scope-mismatch');
  assert.equal(enumerateCalls, enumBefore, 'scope mismatch rejected before bench discovery');

  // Redacted failed audit MUST be written by the Host gate before returning.
  assert.equal(auditRecords.length, 1);
  const row = auditRecords[0];
  assert.equal(row.action, 'bench.list');
  assert.equal(row.sessionId, 'bench_list');
  assert.equal(row.sessionType, 'bench');
  assert.equal(row.project, 'project-alpha');
  assert.equal(row.outcome, 'failed');
  assert.equal(row.code, 'session/scope-required');
  assert.deepEqual(row.details, { event: 'rejected', reason: 'scope-mismatch' });
  assert.deepEqual(row.client, { kind: 'mcp', pid: 888, name: 'alpha-agent' });
  const serializedAudit = JSON.stringify(auditRecords);
  for (const sensitive of [alphaGranted.token, ROOT_TOKEN, 'project-gamma', 'COM', 'USB']) {
    assert.equal(serializedAudit.includes(sensitive), false, `audit leaked ${sensitive}`);
  }
  assert.equal(JSON.stringify(payload).includes('project-gamma'), false);
  assert.equal(JSON.stringify(payload).includes(alphaGranted.token), false);
});

test('bench_resolve shares Host scope gates and leaves legacy debug params on the audited dispatcher', async (t) => {
  const calls = [];
  const refs = { profileRef: 'esp32s3', deviceRef: 'esp32s3:AA:BB:CC:DD:EE:01', probeRef: 'probe-1' };
  const host = await startHost(t, { bench: {
    async resolve(request) {
      calls.push(request);
      if (request.args.role === 'probe') throw new Error('private-path');
      return { ok: true, value: { ...refs, benchId: BENCH_ID, bindingRevision: 1, role: 'target' } };
    },
  } });
  const resolve = (args) => mcpCall(host.baseUrl, host.token, 'bench_resolve', args);
  assert.equal(resultPayload(await resolve({ project: PROJECT_B })).error.code, 'session/scope-required');
  assert.equal(calls.length, 0);
  assert.equal(resultPayload(await resolve({ project: PROJECT_A })).deviceRef, refs.deviceRef);
  assert.equal(calls[0].scope.projectKey, PROJECT_A);
  const failed = resultPayload(await resolve({ project: PROJECT_A, role: 'probe' }));
  assert.equal(failed.error.code, 'bench/discovery-unavailable');
  assert.equal(JSON.stringify(failed).includes('private-path'), false);
  assert.equal(host.dispatches.length, 0);
  const legacy = await mcpCall(host.baseUrl, host.token, 'debug_session', {
    project: PROJECT_A, action: 'open', requestId: 'legacy-open', ...refs,
  });
  assert.equal(resultPayload(legacy).ok, true, JSON.stringify(legacy.body));
  assert.equal(host.dispatches[0].body.params.deviceRef, refs.deviceRef);
  assert.equal(host.dispatches[0].body.client.kind, 'mcp');
  assert.equal(calls.length, 2);
});

test('Host bench_resolve accepts the same padded project as bench_list', async (t) => {
  const record = makeBench({ projectKey: PROJECT_A });
  const registry = { async list(projectKey) {
    assert.equal(projectKey, PROJECT_A);
    return { ok: true, benches: [record] };
  } };
  const discovery = createBenchDiscovery({
    now: () => FIXED_NOW,
    readDeviceDirectory: async () => ({ interfaces: [{
      channel: 'serial', online: true, capabilities: ['serial'],
      evidence: { role: 'serial', kind: 'usb-serial', identitySource: 'usb-descriptor-serial', serial: 'ABC123' },
    }] }),
  });
  const bench = createBenchListService({ registry, discovery, now: () => FIXED_NOW });
  const host = await startHost(t, { bench });
  const args = { project: `  ${PROJECT_A}  ` };
  const list = resultPayload(await mcpCall(host.baseUrl, host.token, 'bench_list', args));
  assert.equal(Object.hasOwn(list.benches[0], 'bindings'), false);
  const readback = resultPayload(await mcpCall(host.baseUrl, host.token, 'bench_list', { ...args, includeBindings: true }));
  assert.deepEqual(readback.benches[0].bindings, record.bindings);
  const resolved = resultPayload(await mcpCall(host.baseUrl, host.token, 'bench_resolve', args));
  assert.equal(list.projectKey, PROJECT_A);
  assert.equal(resolved.ok, true, JSON.stringify(resolved));
  assert.equal(resolved.benchId, list.benches[0].benchId);
});
