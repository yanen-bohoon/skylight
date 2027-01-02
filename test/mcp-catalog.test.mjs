import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { TOOLS, TOOL_NAMES } from '../host/mcp-face.js';
import { LOGIC_TOOLS, LOGIC_TOOL_NAMES } from '../host/logic-mcp-face.js';
import { createPowerTools, POWER_TOOL_NAMES } from '../host/power-mcp-face.js';
import {
  BINDABLE_CHANNEL_ROLES,
  TARGET_PROFILES,
  TRUSTED_IDENTITY_SOURCES,
} from '../host/bench-contract.js';
import {
  BENCH_LEGACY_PASS_THROUGH_DESCRIPTION,
  BENCH_TOOL_PHASE,
  BENCH_TOOLS,
  BENCH_TOOL_NAMES,
  benchRpcRequest,
  benchToolArgumentFailure,
  benchToolArgumentProblem,
} from '../host/bench-mcp-face.js';
import {
  ALL_EXTENSION_TOOL_NAMES,
  CORE_PAGE_TOOLS_BYTES,
  CURSOR_MAX_LENGTH,
  CURSOR_TOKEN_LENGTH,
  CURSOR_TTL_MS,
  DEFAULT_DEPLOYMENT_POLICY,
  JSONRPC_ENVELOPE_BASE_BYTES,
  JSONRPC_INVALID_PARAMS,
  LEGACY_CORE_TOOLS_BYTES,
  MAX_PAGE_RESULT_BYTES,
  MAX_PAGE_TOOLS_BYTES,
  MAX_STANDARD_RESPONSE_BYTES,
  MODULES,
  MODULE_ORDER,
  POWER_MAX_PROFILE,
  RESULT_METADATA_NO_CURSOR_BYTES,
  RESULT_METADATA_WITH_CURSOR_BYTES,
  STDIO_LINE_DELIMITER_BYTES,
  catalogPages,
  catalogSummary,
  catalogTool,
  createCatalogCursorStore,
  deploymentPolicyFromEnv,
  enabledModuleIds,
  extensionToolEntry,
  isCoreToolName,
  isExtensionToolName,
  jsonRpcIdBytes,
  maxResponseBytesForId,
  measureCatalogPages,
  normalizeDeploymentPolicy,
  toolNameOf,
  toolsListPage,
} from '../host/mcp-catalog.js';
import { importSpecifiers, stripJsComments } from './architecture-guards.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_SOURCE = readFileSync(path.join(ROOT, 'host/mcp-catalog.js'), 'utf8');
const FIXED_NOW = 1_760_000_000_000;
const PROJECT = 'catalog-project';
const BENCH_ID = `bench-${'a'.repeat(32)}`;
const ALL_POLICY = Object.freeze({
  benchList: true,
  benchResolve: true,
  benchBind: true,
  power: true,
  logic: true,
});

function assertExtendedInputSchema(tool) {
  assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema.type`);
  assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} must be closed`);
  assert.ok(Array.isArray(tool.inputSchema.required), `${tool.name} required`);
  assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, 'hostEvidence'), false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, 'projectKey'), false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, 'agent'), false);
  assert.equal(Object.hasOwn(tool.inputSchema.properties ?? {}, 'scope'), false);
  assert.equal(typeof tool.description, 'string');
  assert.ok(tool.description.length > 40);
}

function validBindArguments(overrides = {}) {
  return {
    project: PROJECT,
    expectedRevision: 0,
    targetId: 'esp32s3:AA:BB:CC:DD:EE:01',
    alias: 'bench-atlas',
    profileRef: TARGET_PROFILES[0],
    bindings: [
      {
        role: 'serial',
        stableDeviceId: 'bench-v1:serial:usb-serial:ABC123',
        identitySource: 'usb-descriptor-serial',
      },
    ],
    ...overrides,
  };
}

test('catalog module is pure static data: no I/O, Host requests, hardware enumeration or native imports', () => {
  const specs = importSpecifiers(CATALOG_SOURCE);
  assert.deepEqual([...specs].sort(), [
    './bench-mcp-face.js',
    './logic-mcp-face.js',
    './mcp-face.js',
    './power-mcp-face.js',
  ]);
  const stripped = stripJsComments(CATALOG_SOURCE);
  assert.equal(/\bimport\s*\(/u.test(stripped), false, 'catalog must not dynamically import');
  assert.equal(/\brequire\s*\(/u.test(stripped), false, 'catalog must not require');
  assert.equal(/\bprocess\./u.test(stripped), false, 'catalog must not read process state');
  assert.equal(/\bDate\.now\b/u.test(stripped), true, 'only default clock parameter; callers inject now');
  // No optional service modules; only static pure schema/contract modules are reachable.
  for (const forbidden of [
    'bench-discovery', 'bench-registry', 'power-service', 'logic-service', 'serialport', 'winusb', 'fetch(',
  ]) {
    assert.equal(stripped.includes(forbidden), false, `catalog must not reference ${forbidden}`);
  }
  // No module-global mutable cursorRecords Map: cursors belong to per-instance stores.
  assert.equal(/\bconst\s+cursorRecords\s*=\s*new\s+Map\b/u.test(stripped), false,
    'catalog must not keep a module-global cursorRecords Map');
  // Hardware independence: identical static pages regardless of calls/time (tools never vary).
  const first = catalogPages(ALL_POLICY);
  const second = catalogPages(ALL_POLICY);
  assert.deepEqual(first.map((page) => page.moduleId), second.map((page) => page.moduleId));
  assert.deepEqual(first.map((page) => JSON.stringify(page.tools)), second.map((page) => JSON.stringify(page.tools)));
});

test('core 17 legacy tools stay byte-identical (18418 B) and multi-tier result/response budgets are explicitly pinned', () => {
  assert.equal(TOOL_NAMES.length, 17);
  assert.equal(TOOLS.length, 17);
  const serialized = JSON.stringify(TOOLS);
  assert.equal(Buffer.byteLength(serialized, 'utf8'), LEGACY_CORE_TOOLS_BYTES);
  assert.equal(LEGACY_CORE_TOOLS_BYTES, 18418);
  assert.equal(CORE_PAGE_TOOLS_BYTES, LEGACY_CORE_TOOLS_BYTES);
  assert.equal(MAX_PAGE_TOOLS_BYTES, 18432);
  assert.equal(CURSOR_TOKEN_LENGTH, 19);
  assert.equal(RESULT_METADATA_NO_CURSOR_BYTES, 10);
  assert.equal(RESULT_METADATA_WITH_CURSOR_BYTES, 45);
  assert.equal(MAX_PAGE_RESULT_BYTES, 18477);
  assert.equal(JSONRPC_ENVELOPE_BASE_BYTES, 33);
  assert.equal(STDIO_LINE_DELIMITER_BYTES, 1);
  assert.equal(MAX_STANDARD_RESPONSE_BYTES, 18511);

  const page = catalogPages(DEFAULT_DEPLOYMENT_POLICY)[0];
  assert.equal(page.moduleId, 'core');
  assert.equal(page.family, 'core');
  assert.equal(page.tools.length, 17);
  // Full core 17 tool objects (names, descriptions, inputSchemas) must remain byte-identical to legacy TOOLS.
  assert.deepEqual(page.tools, TOOLS);
  assert.equal(JSON.stringify(page.tools), serialized);
  for (let index = 0; index < page.tools.length; index += 1) {
    assert.deepEqual(page.tools[index], TOOLS[index], `${TOOLS[index].name} must be byte-identical to legacy TOOLS`);
    assert.equal(page.tools[index].description, TOOLS[index].description, `${TOOLS[index].name} description must not change`);
    assert.equal(JSON.stringify(page.tools[index]), JSON.stringify(TOOLS[index]));
  }
  assert.equal(CORE_PAGE_TOOLS_BYTES, Buffer.byteLength(JSON.stringify(page.tools), 'utf8'));

  const cursorStore = createCatalogCursorStore();
  const first = toolsListPage({ now: FIXED_NOW, policy: { ...ALL_POLICY }, cursorStore });
  assert.equal(first.ok, true);
  assert.deepEqual(first.result.tools, TOOLS);
  assert.equal(JSON.stringify(first.result.tools), serialized);
  assert.equal(Buffer.byteLength(JSON.stringify(first.result.tools), 'utf8'), LEGACY_CORE_TOOLS_BYTES);
  assert.ok(CORE_PAGE_TOOLS_BYTES <= MAX_PAGE_TOOLS_BYTES);
  const fullResultBytes = Buffer.byteLength(JSON.stringify(first.result), 'utf8');
  assert.equal(fullResultBytes, 18463);
  assert.ok(fullResultBytes <= MAX_PAGE_RESULT_BYTES, `full result ${fullResultBytes} > ${MAX_PAGE_RESULT_BYTES}`);
  const standardResponseBytes = Buffer.byteLength(JSON.stringify({
    jsonrpc: '2.0', id: 1, result: first.result,
  }), 'utf8');
  assert.equal(standardResponseBytes, 18497);
  assert.ok(standardResponseBytes <= MAX_STANDARD_RESPONSE_BYTES);
  // Deterministic wire byte check across standard, 128-CJK, 512-ASCII and escaped caller ids.
  for (const id of [1, '汉'.repeat(128), 'a'.repeat(512), '"\\'.repeat(64)]) {
    const httpBytes = Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id, result: first.result }), 'utf8');
    const stdioBytes = httpBytes + STDIO_LINE_DELIMITER_BYTES;
    assert.equal(httpBytes, fullResultBytes + JSONRPC_ENVELOPE_BASE_BYTES + jsonRpcIdBytes(id));
    assert.ok(httpBytes <= maxResponseBytesForId(id), `HTTP response ${httpBytes} > ceiling for id`);
    assert.ok(stdioBytes <= maxResponseBytesForId(id, { stdio: true }), `stdio response ${stdioBytes} > ceiling for id`);
  }
  for (const tool of first.result.tools) {
    assert.equal(isCoreToolName(tool.name), true);
    assert.equal(isExtensionToolName(tool.name), false);
  }
  // Default policy has no modules, so its first page has no nextCursor and full result stays <= 18432 B.
  const defaultFirst = toolsListPage({ now: FIXED_NOW, policy: DEFAULT_DEPLOYMENT_POLICY, cursorStore });
  assert.equal(defaultFirst.ok, true);
  assert.deepEqual(defaultFirst.result.tools, TOOLS);
  assert.equal(Object.hasOwn(defaultFirst.result, 'nextCursor'), false);
  assert.equal(Buffer.byteLength(JSON.stringify(defaultFirst.result), 'utf8'), 18428);
  assert.ok(Buffer.byteLength(JSON.stringify(defaultFirst.result), 'utf8') <= MAX_PAGE_TOOLS_BYTES);
});

test('module pages have fixed order, independent byte pins (tools, full result, standard response) and complete static schemas', () => {
  assert.deepEqual(MODULE_ORDER, ['bench-list', 'bench-resolve', 'bench-bind', 'power', 'logic']);
  const rows = measureCatalogPages();
  const defaultRows = measureCatalogPages({ policy: DEFAULT_DEPLOYMENT_POLICY });
  const byModule = Object.fromEntries(rows.map((row) => [row.moduleId, row]));
  assert.deepEqual(rows.map((row) => row.moduleId), ['core', ...MODULE_ORDER]);
  const expected = {
    core: { toolCount: 17, toolsBytes: 18418, fullResultBytes: 18463, standardResponseBytes: 18497, standardStdioLineBytes: 18498 },
    'bench-list': { toolCount: 1, toolsBytes: 623, fullResultBytes: 668, standardResponseBytes: 702, standardStdioLineBytes: 703 },
    'bench-resolve': { toolCount: 2, toolsBytes: 1785, fullResultBytes: 1830, standardResponseBytes: 1864, standardStdioLineBytes: 1865 },
    'bench-bind': { toolCount: 2, toolsBytes: 2766, fullResultBytes: 2811, standardResponseBytes: 2845, standardStdioLineBytes: 2846 },
    power: { toolCount: 4, toolsBytes: 4812, fullResultBytes: 4857, standardResponseBytes: 4891, standardStdioLineBytes: 4892 },
    logic: { toolCount: 4, toolsBytes: 4436, fullResultBytes: 4446, standardResponseBytes: 4480, standardStdioLineBytes: 4481 },
  };
  for (const moduleId of ['core', ...MODULE_ORDER]) {
    assert.equal(byModule[moduleId].toolCount, expected[moduleId].toolCount, moduleId);
    assert.equal(byModule[moduleId].toolsBytes, expected[moduleId].toolsBytes, `${moduleId} tools bytes`);
    assert.equal(byModule[moduleId].fullResultBytes, expected[moduleId].fullResultBytes, `${moduleId} full bytes`);
    assert.equal(byModule[moduleId].standardResponseBytes, expected[moduleId].standardResponseBytes, `${moduleId} standard response bytes`);
    assert.equal(byModule[moduleId].standardStdioLineBytes, expected[moduleId].standardStdioLineBytes, `${moduleId} standard stdio bytes`);
    assert.ok(byModule[moduleId].toolsBytes <= MAX_PAGE_TOOLS_BYTES, `${moduleId} within 18432 B`);
    assert.ok(byModule[moduleId].fullResultBytes <= MAX_PAGE_RESULT_BYTES, `${moduleId} full result within cap`);
    assert.ok(byModule[moduleId].standardResponseBytes <= MAX_STANDARD_RESPONSE_BYTES, `${moduleId} standard response within cap`);
    if (moduleId !== 'core') {
      assert.ok(byModule[moduleId].standardResponseBytes <= MAX_PAGE_TOOLS_BYTES, `${moduleId} extension full response <= 18432 B`);
    }
  }
  assert.equal(defaultRows.length, 1);
  assert.equal(defaultRows[0].toolsBytes, 18418);
  assert.equal(defaultRows[0].fullResultBytes, 18428);
  assert.equal(defaultRows[0].standardResponseBytes, 18462);
  assert.equal(defaultRows[0].standardStdioLineBytes, 18463);

  // Per-module page maxima are recorded independently in a data baseline and pinned exactly.
  const recorded = JSON.parse(readFileSync(path.join(ROOT, 'scripts/perf/catalog-baseline.json'), 'utf8'));
  assert.equal(recorded.schema, 1);
  assert.equal(recorded.maxPageToolsBytes, MAX_PAGE_TOOLS_BYTES);
  assert.equal(recorded.maxPageResultBytes, MAX_PAGE_RESULT_BYTES);
  assert.equal(recorded.maxStandardResponseBytes, MAX_STANDARD_RESPONSE_BYTES);
  assert.equal(recorded.jsonRpcEnvelopeBaseBytes, JSONRPC_ENVELOPE_BASE_BYTES);
  assert.equal(recorded.stdioDelimiterBytes, STDIO_LINE_DELIMITER_BYTES);
  assert.equal(recorded.toleranceBytes, 0);
  assert.deepEqual(recorded.defaultPolicyCore, {
    moduleId: 'core',
    toolCount: 17,
    toolsBytes: 18418,
    fullResultBytes: 18428,
    standardResponseBytes: 18462,
    standardStdioLineBytes: 18463,
  });
  assert.equal(recorded.pages.length, rows.length);
  for (let index = 0; index < rows.length; index += 1) {
    const pin = recorded.pages[index];
    assert.equal(pin.moduleId, rows[index].moduleId);
    assert.equal(pin.toolCount, rows[index].toolCount, `${pin.moduleId} recorded toolCount`);
    assert.equal(pin.toolsBytes, rows[index].toolsBytes, `${pin.moduleId} recorded toolsBytes`);
    assert.equal(pin.fullResultBytes, rows[index].fullResultBytes, `${pin.moduleId} recorded fullResultBytes`);
    assert.equal(pin.standardResponseBytes, rows[index].standardResponseBytes, `${pin.moduleId} recorded standardResponseBytes`);
    assert.equal(pin.standardStdioLineBytes, rows[index].standardStdioLineBytes, `${pin.moduleId} recorded standardStdioLineBytes`);
    assert.equal(pin.toolsBytes, expected[pin.moduleId].toolsBytes);
    assert.equal(pin.fullResultBytes, expected[pin.moduleId].fullResultBytes);
    assert.equal(pin.standardResponseBytes, expected[pin.moduleId].standardResponseBytes);
    assert.equal(pin.standardStdioLineBytes, expected[pin.moduleId].standardStdioLineBytes);
    assert.ok(pin.toolsBytes <= recorded.maxPageToolsBytes, `${pin.moduleId} recorded cap`);
    assert.ok(pin.fullResultBytes <= recorded.maxPageResultBytes, `${pin.moduleId} full result cap`);
    assert.ok(pin.standardResponseBytes <= recorded.maxStandardResponseBytes, `${pin.moduleId} standard response cap`);
  }
  assert.equal(byModule.logic.hasNextCursor, false);
  for (const moduleId of ['core', 'bench-list', 'bench-resolve', 'bench-bind', 'power']) {
    assert.equal(byModule[moduleId].hasNextCursor, true);
  }
  // Each enabled module page is exactly that module's static tool set (all modules on).
  const pages = catalogPages(ALL_POLICY);
  const coreNames = new Set(TOOL_NAMES);
  const seen = new Set(coreNames);
  for (let index = 1; index < pages.length; index += 1) {
    const page = pages[index];
    assert.equal(page.moduleId, MODULE_ORDER[index - 1]);
    assert.deepEqual(page.tools, MODULES[page.moduleId].tools);
    for (const tool of page.tools) {
      assert.equal(seen.has(tool.name), false, `duplicate tool ${tool.name}`);
      seen.add(tool.name);
    }
  }
  assert.deepEqual([...seen], [
    ...TOOL_NAMES,
    ...BENCH_TOOL_NAMES,
    ...POWER_TOOL_NAMES,
    ...LOGIC_TOOL_NAMES,
  ]);
  assert.deepEqual([...ALL_EXTENSION_TOOL_NAMES], [
    ...BENCH_TOOL_NAMES, ...POWER_TOOL_NAMES, ...LOGIC_TOOL_NAMES,
  ]);
  for (const name of ALL_EXTENSION_TOOL_NAMES) {
    const entry = extensionToolEntry(name);
    assert.ok(entry);
    assert.equal(entry.tool.name, name);
    assert.equal(catalogTool(name), entry.tool);
    assert.equal(isExtensionToolName(name), true);
    assert.equal(isCoreToolName(name), false);
    assertExtendedInputSchema(entry.tool);
  }
});

test('bench tools have complete static schemas designed against P1/P2 and HNQ decisions', () => {
  assert.deepEqual(BENCH_TOOL_NAMES, ['bench_list', 'bench_resolve', 'bench_identify', 'bench_bind', 'bench_unbind']);
  assert.equal(BENCH_TOOLS.length, 5);
  const byName = Object.fromEntries(BENCH_TOOLS.map((tool) => [tool.name, tool]));
  for (const tool of BENCH_TOOLS) {
    assertExtendedInputSchema(tool);
    assert.equal(tool.inputSchema.properties.project.type, 'string');
    assert.match(tool.description, /permissive convenience directory/u, `${tool.name} must state permissive legacy policy`);
    assert.match(tool.description, /unbound bare devices/u, `${tool.name} must state bare device legacy pass-through`);
    assert.match(tool.description, /legacy non-Bench/u, `${tool.name} must state legacy non-Bench pass-through`);
    assert.ok(tool.description.includes(BENCH_LEGACY_PASS_THROUGH_DESCRIPTION), `${tool.name} legacy contract text`);
  }
  assert.equal(byName.bench_list.phase, BENCH_TOOL_PHASE.IMPLEMENTED);
  assert.equal(byName.bench_resolve.phase, BENCH_TOOL_PHASE.IMPLEMENTED);
  assert.equal(byName.bench_bind.phase, BENCH_TOOL_PHASE.IMPLEMENTED);
  assert.equal(byName.bench_unbind.phase, BENCH_TOOL_PHASE.IMPLEMENTED);
  for (const placeholderName of ['bench_identify']) {
    const placeholder = byName[placeholderName];
    assert.equal(placeholder.phase, BENCH_TOOL_PHASE.PLACEHOLDER, `${placeholderName} must be marked P3 placeholder`);
    assert.match(placeholder.description, /P3 placeholder/u, `${placeholderName} description placeholder marker`);
    assert.match(placeholder.description, /handler not implemented/u, `${placeholderName} must not claim implementation`);
    assert.match(placeholder.description, /mcp\/tool-not-implemented/u, `${placeholderName} fail-closed code`);
  }
  assert.deepEqual(byName.bench_list.inputSchema.required, ['project']);
  assert.deepEqual(Object.keys(byName.bench_list.inputSchema.properties), ['project', 'includeBindings']);

  const resolve = byName.bench_resolve;
  assert.deepEqual(resolve.inputSchema.required, ['project']);
  assert.ok(resolve.inputSchema.properties.benchId.pattern.includes('bench-'));
  assert.ok(resolve.inputSchema.properties.role.enum.includes('target'));
  for (const role of BINDABLE_CHANNEL_ROLES) {
    assert.ok(resolve.inputSchema.properties.role.enum.includes(role));
  }
  assert.match(resolve.description, /Omit benchId/u);
  assert.match(resolve.description, /unique online Bench/u);
  assert.match(resolve.description, /two or more/u);
  assert.match(resolve.description, /ambiguity/u);
  assert.match(resolve.description, /never blind-picks/u);

  const identify = byName.bench_identify;
  assert.deepEqual(identify.inputSchema.required, ['project', 'candidateId']);
  assert.deepEqual(identify.inputSchema.properties.profileRef.enum, TARGET_PROFILES);
  assert.match(identify.description, /never opens a debug session/u);
  assert.match(identify.description, /bench\/target-unverified/u);

  const bind = byName.bench_bind;
  assert.deepEqual(bind.inputSchema.required, [
    'project', 'expectedRevision', 'targetId', 'alias', 'profileRef', 'bindings',
  ]);
  assert.equal(bind.inputSchema.properties.expectedRevision.type, 'integer');
  assert.equal(bind.inputSchema.properties.expectedRevision.minimum, 0);
  assert.deepEqual(bind.inputSchema.properties.profileRef.enum, TARGET_PROFILES);
  const binding = bind.inputSchema.properties.bindings.items;
  assert.equal(binding.additionalProperties, false);
  assert.deepEqual(binding.required, ['role', 'stableDeviceId', 'identitySource']);
  assert.deepEqual(binding.properties.role.enum, BINDABLE_CHANNEL_ROLES);
  assert.deepEqual(binding.properties.identitySource.enum, TRUSTED_IDENTITY_SOURCES);
  assert.equal(binding.properties.credentialRef.pattern, '^credref:v1:[A-Za-z0-9_-]{8,128}$');
  for (const field of [
    'role', 'stableDeviceId', 'identitySource', 'deviceRef', 'probeRef', 'credentialRef',
    'hostRef', 'hostKeyFingerprint', 'vendorId', 'productId',
  ]) {
    assert.ok(Object.hasOwn(binding.properties, field), `binding field ${field}`);
  }
  assert.equal(bind.inputSchema.properties.bindings.minItems, 1);
  assert.equal(bind.inputSchema.properties.bindings.maxItems, 8);
  assert.match(bind.description, /CAS expectedRevision/u);
  assert.match(bind.description, /client-supplied evidence\/keys\/passwords are rejected/u);

  const unbind = byName.bench_unbind;
  assert.deepEqual(unbind.inputSchema.required, ['project', 'benchId', 'expectedRevision']);
  assert.equal(unbind.inputSchema.properties.benchId.type, 'string');
  assert.equal(unbind.inputSchema.properties.expectedRevision.type, 'integer');

  // Pure validation is static and shared: valid shapes pass, invalid shapes fail deterministically.
  assert.equal(benchToolArgumentProblem('bench_list', { project: PROJECT }), null);
  assert.equal(benchToolArgumentProblem('bench_list', { project: PROJECT, includeBindings: true }), null);
  assert.equal(benchToolArgumentProblem('bench_list', { project: PROJECT, includeBindings: false }), null);
  assert.match(benchToolArgumentProblem('bench_list', { project: PROJECT, includeBindings: 'true' }), /boolean/u);
  assert.equal(benchToolArgumentProblem('bench_resolve', { project: PROJECT }), null);
  assert.equal(benchToolArgumentProblem('bench_resolve', { project: PROJECT, benchId: BENCH_ID, role: 'serial' }), null);
  assert.equal(benchToolArgumentProblem('bench_identify', { project: PROJECT, candidateId: 'candidate-1' }), null);
  assert.equal(benchToolArgumentProblem('bench_bind', validBindArguments()), null);
  assert.equal(benchToolArgumentProblem('bench_unbind', {
    project: PROJECT, benchId: BENCH_ID, expectedRevision: 3,
  }), null);

  const failures = [
    ['bench_list', {}, /missing required argument project/u],
    ['bench_list', { project: PROJECT, hostEvidence: { role: 'serial' } }, /not supported/u],
    ['bench_list', { project: PROJECT, projectKey: 'evil' }, /not supported/u],
    ['bench_resolve', { project: PROJECT, benchId: 'bench-nope' }, /format/u],
    ['bench_identify', { project: PROJECT }, /missing required field candidateId/u],
    ['bench_identify', { project: PROJECT, candidateId: 'candidate-1', profileRef: 'unknown' }, /must be one of/u],
    ['bench_bind', validBindArguments({ expectedRevision: -1 }), />= 0/u],
    ['bench_bind', validBindArguments({ bindings: [] }), /at least 1/u],
    ['bench_bind', validBindArguments({ bindings: [null].map(() => ({
      role: 'serial', stableDeviceId: 's', identitySource: 'usb-descriptor-serial',
    })).concat([{
      role: 'power', stableDeviceId: 's', identitySource: 'emk-pnp-serial',
    }]) }), /repeat stableDeviceId/u],
    ['bench_bind', validBindArguments({ bindings: [
      { role: 'serial', stableDeviceId: 's1', identitySource: 'usb-descriptor-serial' },
      { role: 'serial', stableDeviceId: 's2', identitySource: 'usb-descriptor-serial' },
    ] }), /repeat role/u],
    ['bench_bind', validBindArguments({ bindings: [{
      role: 'ssh', stableDeviceId: 'ssh-1', identitySource: 'ssh-configured-host-key',
      hostRef: 'bench-host', hostKeyFingerprint: 'SHA256:abc',
    }] }), /requires credentialRef/u],
    ['bench_bind', validBindArguments({ bindings: [{
      role: 'ssh', stableDeviceId: 'ssh-1', identitySource: 'ssh-configured-host-key',
      credentialRef: 'credref:v1:ssh-credential-1',
    }] }), /requires hostRef and hostKeyFingerprint/u],
    ['bench_unbind', { project: PROJECT, benchId: BENCH_ID }, /missing required field expectedRevision/u],
  ];
  for (const [name, args, pattern] of failures) {
    const problem = benchToolArgumentProblem(name, args);
    assert.ok(problem !== null, `${name} should fail`);
    assert.match(problem, pattern);
    const failure = benchToolArgumentFailure(name, args);
    assert.equal(failure.ok, false);
    assert.equal(failure.error.code, 'tool/invalid-arguments');
    assert.equal(failure.error.details.reason, 'invalid-arguments');
    assert.equal(failure.error.details.tool, name);
  }

  // Future Host RPC mapping strips identity fields and keeps the explicit project key.
  assert.deepEqual(benchRpcRequest('bench_list', {
    project: ` ${PROJECT} `, projectKey: 'evil', agent: 'evil', scope: { level: 'global' },
  }), { action: 'bench.list', params: { projectKey: PROJECT } });
  assert.deepEqual(benchRpcRequest('bench_resolve', { project: PROJECT, benchId: BENCH_ID }), {
    action: 'bench.resolve', params: { projectKey: PROJECT, benchId: BENCH_ID },
  });
  assert.throws(() => benchRpcRequest('nope', {}), TypeError);
});

test('power page uses max-profile descriptions and logic/power pages stay static pure definitions', () => {
  const powerTools = createPowerTools(POWER_MAX_PROFILE);
  assert.deepEqual(powerTools.map((tool) => tool.name), POWER_TOOL_NAMES);
  const page = catalogPages(ALL_POLICY).find((entry) => entry.moduleId === 'power');
  assert.deepEqual(page.tools, powerTools);
  const byName = Object.fromEntries(page.tools.map((tool) => [tool.name, tool]));
  assert.match(byName.power_session.description, /Supported rateHz: 1\.\.10000/u);
  assert.match(byName.power_session.description, /zero-voltage-glitch/u);
  assert.match(byName.power_session.description, /Active profile: PA-EMK850\+/u);
  assert.match(byName.power_control.description, /0\.\.20 V with 0\.1 V resolution/u);
  assert.match(byName.power_read.description, /current \(mA\), voltage \(V\), computed power \(mW from voltage \* current\)/u);
  assert.match(byName.power_events.description, /Active profile: PA-EMK850\+/u);
  assert.equal(byName.power_session.inputSchema.properties.rateHz.minimum, 1);
  assert.equal(byName.power_session.inputSchema.properties.rateHz.maximum, 10000);
  const logicPage = catalogPages(ALL_POLICY).find((entry) => entry.moduleId === 'logic');
  assert.deepEqual(logicPage.tools, LOGIC_TOOLS);
  assert.deepEqual(LOGIC_TOOLS.map((tool) => tool.name), LOGIC_TOOL_NAMES);
  for (const tool of logicPage.tools) assertExtendedInputSchema(tool);
});

test('deployment policy is static: default exposes only core 17, flags/env enable modules', () => {
  assert.deepEqual(DEFAULT_DEPLOYMENT_POLICY, {
    benchList: false, benchResolve: false, benchBind: false, power: false, logic: false,
  });
  assert.deepEqual(enabledModuleIds(DEFAULT_DEPLOYMENT_POLICY), []);
  assert.deepEqual(catalogPages().map((page) => page.moduleId), ['core']);
  const defaultSummary = catalogSummary();
  assert.equal(defaultSummary.coreToolCount, 17);
  assert.equal(defaultSummary.coreBytes, CORE_PAGE_TOOLS_BYTES);
  assert.equal(CORE_PAGE_TOOLS_BYTES, 18418);
  assert.deepEqual(defaultSummary.modules, []);
  assert.equal(defaultSummary.extensionToolCount, 13);
  // Default catalog never advertises bench_list without an explicitly configured bench service.
  const defaultNames = catalogPages().flatMap((page) => page.tools.map((tool) => tool.name));
  assert.equal(defaultNames.includes('bench_list'), false);

  assert.deepEqual(normalizeDeploymentPolicy({ power: true, logic: true }), {
    benchList: false, benchResolve: false, benchBind: false, power: true, logic: true,
  });
  assert.deepEqual(normalizeDeploymentPolicy({ modules: ['power', 'bench-bind'] }), {
    benchList: false, benchResolve: false, benchBind: true, power: true, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_BENCH_LIST: '0' }, {}), {
    benchList: false, benchResolve: false, benchBind: false, power: false, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_BENCH_LIST: '1' }, {}), {
    benchList: true, benchResolve: false, benchBind: false, power: false, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({
    SKYLIGHT_BENCH_LIST: '0', SKYLIGHT_BENCH_RESOLVE: '1', SKYLIGHT_BENCH_BIND: '1',
  }, {}), {
    benchList: false, benchResolve: true, benchBind: true, power: false, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_POWER_MCP: '1', SKYLIGHT_LOGIC_MCP: '1' }, {}), {
    benchList: false, benchResolve: false, benchBind: false, power: true, logic: true,
  });
  assert.deepEqual(deploymentPolicyFromEnv({}, { powerMcp: true, logicMcp: true }), {
    benchList: false, benchResolve: false, benchBind: false, power: true, logic: true,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_POWER_MCP: '1' }, {
    deploymentPolicy: { benchList: false, logic: true },
  }), {
    benchList: false, benchResolve: false, benchBind: false, power: false, logic: true,
  });
  // Disabled pages absent: no enabled module and none of its tools in any page.
  for (const policy of [
    { benchList: false, benchResolve: false, benchBind: false, power: false, logic: false },
    { benchList: true, benchResolve: false, benchBind: false, power: false, logic: false },
    { benchList: false, benchResolve: true, benchBind: false, power: false, logic: false },
    { benchList: false, benchResolve: false, benchBind: false, power: true, logic: false },
  ]) {
    const moduleIds = enabledModuleIds(policy);
    const pages = catalogPages(policy);
    assert.deepEqual(pages.map((page) => page.moduleId), ['core', ...moduleIds]);
    const names = new Set(pages.flatMap((page) => page.tools.map((tool) => tool.name)));
    for (const moduleId of MODULE_ORDER) {
      if (!moduleIds.includes(moduleId)) {
        for (const tool of MODULES[moduleId].tools) {
          assert.equal(names.has(tool.name), false, `${tool.name} absent when ${moduleId} disabled`);
        }
      }
    }
  }
});

test('cursor paging walks every page in fixed order without duplicates or omissions', () => {
  const cursorStore = createCatalogCursorStore();
  let cursor;
  let lastResult = null;
  const collected = [];
  const pageToolsBytes = [];
  const seenCursors = new Set();
  for (let guard = 0; guard < 16; guard += 1) {
    const page = toolsListPage({
      ...(cursor === undefined ? {} : { cursor }),
      policy: ALL_POLICY,
      now: FIXED_NOW,
      cursorStore,
    });
    assert.equal(page.ok, true, JSON.stringify(page));
    lastResult = page.result;
    const toolsBytes = Buffer.byteLength(JSON.stringify(page.result.tools), 'utf8');
    assert.ok(toolsBytes <= MAX_PAGE_TOOLS_BYTES, `page tools ${toolsBytes} > ${MAX_PAGE_TOOLS_BYTES}`);
    pageToolsBytes.push(toolsBytes);
    collected.push(...page.result.tools.map((tool) => tool.name));
    if (page.result.nextCursor === undefined) {
      assert.equal(Object.hasOwn(page.result, 'nextCursor'), false);
      cursor = undefined;
      break;
    }
    assert.equal(typeof page.result.nextCursor, 'string');
    assert.equal(seenCursors.has(page.result.nextCursor), false);
    assert.ok(page.result.nextCursor.length <= CURSOR_MAX_LENGTH);
    seenCursors.add(page.result.nextCursor);
    cursor = page.result.nextCursor;
  }
  assert.equal(cursor, undefined, 'paging must terminate on a page without nextCursor');
  assert.deepEqual(collected, [
    ...TOOL_NAMES,
    ...BENCH_TOOL_NAMES,
    ...POWER_TOOL_NAMES,
    ...LOGIC_TOOL_NAMES,
  ]);
  assert.equal(new Set(collected).size, collected.length);
  assert.deepEqual(pageToolsBytes, [18418, 623, 1785, 2766, 4812, 4436]);
  assert.ok(lastResult !== null);
  assert.equal(Object.hasOwn(lastResult, 'nextCursor'), false);
  assert.deepEqual(lastResult.tools, LOGIC_TOOLS);
  // Every collected cursor has exact fixed 19-byte opaque token length.
  for (const value of seenCursors) {
    assert.equal(value.length, CURSOR_TOKEN_LENGTH, `cursor ${value.length} != ${CURSOR_TOKEN_LENGTH}`);
  }
});

test('cursors are instance-isolated and reject invalid, oversized, corrupt, unissued, tampered, cross-instance, cross-policy and expired tokens with -32602', () => {
  const storeA = createCatalogCursorStore();
  const storeB = createCatalogCursorStore();
  const invalidCases = [
    [null, 'invalid-cursor'],
    [123, 'invalid-cursor'],
    [{}, 'invalid-cursor'],
    [[], 'invalid-cursor'],
    ['', 'cursor-length'],
    ['a'.repeat(CURSOR_MAX_LENGTH + 1), 'cursor-length'],
    ['abc', 'corrupt-cursor'],
    ['a.b', 'corrupt-cursor'],
    [`${'a'.repeat(8)}.${'0'.repeat(16)}`, 'corrupt-cursor'],
    ['c1.short', 'corrupt-cursor'],
    [`c1.${'0'.repeat(15)}`, 'corrupt-cursor'],
    [`c1.${'0'.repeat(17)}`, 'corrupt-cursor'],
  ];
  for (const [cursor, reason] of invalidCases) {
    const result = toolsListPage({ cursor, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
    assert.equal(result.ok, false, `cursor ${String(cursor).slice(0, 24)} should fail`);
    assert.equal(result.error.code, JSONRPC_INVALID_PARAMS);
    assert.equal(result.error.details.reason, reason);
  }

  // Correct-format tokens that the server never issued are rejected (no forgeable payload).
  for (const token of ['c1.AAAAAAAAAAAAAAAA', 'c1.0123456789abcdef', 'c1.________________']) {
    const forged = toolsListPage({ cursor: token, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
    assert.equal(forged.ok, false, `${token} must be rejected`);
    assert.equal(forged.error.code, -32602);
    assert.equal(forged.error.details.reason, 'corrupt-cursor');
  }

  // Issued cursor is opaque random; tampering any character is rejected.
  const issuedFirst = toolsListPage({ policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(issuedFirst.ok, true);
  const issued = issuedFirst.result.nextCursor;
  assert.equal(typeof issued, 'string');
  assert.ok(issued.length <= CURSOR_MAX_LENGTH);
  assert.match(issued, /^c1\.[A-Za-z0-9_-]{16}$/u);
  assert.equal(issued.length, CURSOR_TOKEN_LENGTH);
  const tamperedTail = `${issued.slice(0, -1)}${issued.endsWith('A') ? 'B' : 'A'}`;
  for (const bad of [
    tamperedTail,
    `c1.${issued.slice(3).split('').reverse().join('')}`,
    `${issued}0`,
    `${issued.slice(0, -1)}`,
  ]) {
    const result = toolsListPage({ cursor: bad, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, -32602);
    assert.equal(result.error.details.reason, 'corrupt-cursor');
  }

  // Cross-instance isolation: store B rejects store A's valid cursor, and omitted store rejects too.
  const crossInstance = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeB });
  assert.equal(crossInstance.ok, false);
  assert.equal(crossInstance.error.code, -32602);
  assert.equal(crossInstance.error.details.reason, 'corrupt-cursor');
  const withoutStore = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW });
  assert.equal(withoutStore.ok, false);
  assert.equal(withoutStore.error.code, -32602);
  assert.equal(withoutStore.error.details.reason, 'corrupt-cursor');

  // Issued cursor still works within TTL on its owning store, and the page position is server-bound.
  const second = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(second.ok, true);
  assert.deepEqual(second.result.tools.map((tool) => tool.name), [
    ...BENCH_TOOL_NAMES.slice(0, 1),
  ]);

  // A cursor from a wider policy is not accepted under the default deployment policy.
  const crossPolicy = toolsListPage({ cursor: issued, policy: DEFAULT_DEPLOYMENT_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(crossPolicy.ok, false);
  assert.equal(crossPolicy.error.code, -32602);
  assert.equal(crossPolicy.error.details.reason, 'cursor-module-set');

  // Expiry boundary: still valid at TTL, expired one millisecond later.
  const boundary = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW + CURSOR_TTL_MS, cursorStore: storeA });
  assert.equal(boundary.ok, true);
  const expired = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW + CURSOR_TTL_MS + 1, cursorStore: storeA });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, -32602);
  assert.equal(expired.error.details.reason, 'cursor-expired');
  // Expired token stays rejected even if an earlier clock is presented later.
  const expiredReplay = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(expiredReplay.ok, false);
  assert.equal(expiredReplay.error.details.reason, 'corrupt-cursor');

  // Clearing a store invalidates all previously issued cursors from that store.
  const fresh = toolsListPage({ policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(fresh.ok, true);
  assert.ok(storeA.size() > 0);
  storeA.clear();
  assert.equal(storeA.size(), 0);
  const afterClear = toolsListPage({ cursor: fresh.result.nextCursor, policy: ALL_POLICY, now: FIXED_NOW, cursorStore: storeA });
  assert.equal(afterClear.ok, false);
  assert.equal(afterClear.error.code, -32602);
  assert.equal(afterClear.error.details.reason, 'corrupt-cursor');

  // Cursor is bounded by construction; module pages with nextCursor stay fixed length.
  for (const [label, policy] of [
    ['default', DEFAULT_DEPLOYMENT_POLICY],
    ['bench-list', { benchList: true }],
    ['all', ALL_POLICY],
  ]) {
    const result = toolsListPage({ policy, now: FIXED_NOW, cursorStore: storeA });
    assert.equal(result.ok, true, label);
    assert.ok((result.result.nextCursor ?? '').length <= CURSOR_MAX_LENGTH, label);
    if (policy === DEFAULT_DEPLOYMENT_POLICY) {
      assert.equal(result.result.nextCursor, undefined, 'default core-only page has no next cursor');
    } else {
      assert.equal(result.result.nextCursor.length, CURSOR_TOKEN_LENGTH, label);
    }
  }

  // Shared tool-name validation never stringifies hostile non-string values.
  assert.equal(toolNameOf({ name: 'serial_list' }), 'serial_list');
  assert.equal(toolNameOf({ name: { toString: null } }), null);
  assert.equal(toolNameOf({ name: ['serial_list'] }), null);
  assert.equal(toolNameOf({ name: null }), null);
  assert.equal(toolNameOf({ name: undefined }), null);
  assert.equal(toolNameOf({ name: 42 }), null);
  assert.equal(toolNameOf(null), null);
  assert.equal(toolNameOf([]), null);
});
