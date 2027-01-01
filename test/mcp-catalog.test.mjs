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
  sha256Hex,
} from '../host/bench-contract.js';
import {
  BENCH_TOOLS,
  BENCH_TOOL_NAMES,
  benchRpcRequest,
  benchToolArgumentFailure,
  benchToolArgumentProblem,
} from '../host/bench-mcp-face.js';
import {
  ALL_EXTENSION_TOOL_NAMES,
  CATALOG_VERSION,
  CORE_PAGE_TOOLS_BYTES,
  CURSOR_MAX_LENGTH,
  CURSOR_TTL_MS,
  DEFAULT_DEPLOYMENT_POLICY,
  JSONRPC_INVALID_PARAMS,
  MAX_PAGE_TOOLS_BYTES,
  MODULES,
  MODULE_ORDER,
  POWER_MAX_PROFILE,
  catalogPages,
  catalogSummary,
  catalogTool,
  deploymentPolicyFromEnv,
  enabledModuleIds,
  extensionToolEntry,
  isCoreToolName,
  isExtensionToolName,
  measureCatalogPages,
  normalizeDeploymentPolicy,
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

const cursorChecksum = (domainVersion, moduleSet, payloadText) =>
  sha256Hex(`skylight-mcp-cursor-v${domainVersion}\n${moduleSet}\n${payloadText}`).slice(0, 16);

function craftCursor({
  v = CATALOG_VERSION, m, p, e, domainVersion = CATALOG_VERSION, checksumModuleSet = m,
}) {
  const payloadText = JSON.stringify({ v, m, p, e });
  const token = Buffer.from(payloadText, 'utf8').toString('base64url');
  return `${token}.${cursorChecksum(domainVersion, checksumModuleSet, payloadText)}`;
}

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
    './bench-contract.js',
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
  // Hardware independence: identical static pages regardless of calls/time (tools never vary).
  const first = catalogPages(ALL_POLICY);
  const second = catalogPages(ALL_POLICY);
  assert.deepEqual(first.map((page) => page.moduleId), second.map((page) => page.moduleId));
  assert.deepEqual(first.map((page) => JSON.stringify(page.tools)), second.map((page) => JSON.stringify(page.tools)));
});

test('core 17 first page is byte-exact 18418 B and schemas are the unchanged mcp-face definitions', () => {
  assert.equal(TOOL_NAMES.length, 17);
  assert.equal(TOOLS.length, 17);
  const serialized = JSON.stringify(TOOLS);
  assert.equal(Buffer.byteLength(serialized, 'utf8'), CORE_PAGE_TOOLS_BYTES);
  assert.equal(CORE_PAGE_TOOLS_BYTES, 18418);
  assert.equal(MAX_PAGE_TOOLS_BYTES, 18432);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= MAX_PAGE_TOOLS_BYTES);
  const page = catalogPages(DEFAULT_DEPLOYMENT_POLICY)[0];
  assert.equal(page.moduleId, 'core');
  assert.equal(page.family, 'core');
  assert.deepEqual(page.tools, TOOLS);
  assert.equal(JSON.stringify(page.tools), serialized);
  const first = toolsListPage({ now: FIXED_NOW, policy: { ...ALL_POLICY } });
  assert.equal(first.ok, true);
  assert.equal(JSON.stringify(first.result.tools), serialized);
  assert.equal(Buffer.byteLength(JSON.stringify(first.result.tools), 'utf8'), 18418);
  assert.ok(Buffer.byteLength(JSON.stringify(first.result), 'utf8') <= 18432 + 1024);
  for (const tool of first.result.tools) {
    assert.deepEqual(Object.keys(tool), ['name', 'description', 'inputSchema']);
    assert.equal(isCoreToolName(tool.name), true);
    assert.equal(isExtensionToolName(tool.name), false);
  }
});

test('module pages have fixed order, independent byte pins (tools bytes and full result bytes including nextCursor) and complete static schemas', () => {
  assert.deepEqual(MODULE_ORDER, ['bench-list', 'bench-resolve', 'bench-bind', 'power', 'logic']);
  const rows = measureCatalogPages();
  const byModule = Object.fromEntries(rows.map((row) => [row.moduleId, row]));
  assert.deepEqual(rows.map((row) => row.moduleId), ['core', ...MODULE_ORDER]);
  const expected = {
    core: { toolCount: 17, toolsBytes: 18418, fullResultBytes: 18581 },
    'bench-list': { toolCount: 1, toolsBytes: 482, fullResultBytes: 645 },
    'bench-resolve': { toolCount: 2, toolsBytes: 1317, fullResultBytes: 1480 },
    'bench-bind': { toolCount: 2, toolsBytes: 2484, fullResultBytes: 2647 },
    power: { toolCount: 4, toolsBytes: 4812, fullResultBytes: 4975 },
    logic: { toolCount: 4, toolsBytes: 4436, fullResultBytes: 4446 },
  };
  for (const moduleId of ['core', ...MODULE_ORDER]) {
    assert.equal(byModule[moduleId].toolCount, expected[moduleId].toolCount, moduleId);
    assert.equal(byModule[moduleId].toolsBytes, expected[moduleId].toolsBytes, `${moduleId} tools bytes`);
    assert.equal(byModule[moduleId].fullResultBytes, expected[moduleId].fullResultBytes, `${moduleId} full bytes`);
    assert.ok(byModule[moduleId].toolsBytes <= MAX_PAGE_TOOLS_BYTES, `${moduleId} within 18432 B`);
  }
  // Per-module page maxima are recorded independently in a data baseline and pinned exactly.
  const recorded = JSON.parse(readFileSync(path.join(ROOT, 'scripts/perf/catalog-baseline.json'), 'utf8'));
  assert.equal(recorded.schema, 1);
  assert.equal(recorded.maxPageToolsBytes, MAX_PAGE_TOOLS_BYTES);
  assert.equal(recorded.toleranceBytes, 0);
  assert.equal(recorded.pages.length, rows.length);
  for (let index = 0; index < rows.length; index += 1) {
    const pin = recorded.pages[index];
    assert.equal(pin.moduleId, rows[index].moduleId);
    assert.equal(pin.toolCount, rows[index].toolCount, `${pin.moduleId} recorded toolCount`);
    assert.equal(pin.toolsBytes, rows[index].toolsBytes, `${pin.moduleId} recorded toolsBytes`);
    assert.equal(pin.fullResultBytes, rows[index].fullResultBytes, `${pin.moduleId} recorded fullResultBytes`);
    assert.equal(pin.toolsBytes, expected[pin.moduleId].toolsBytes);
    assert.equal(pin.fullResultBytes, expected[pin.moduleId].fullResultBytes);
    assert.ok(pin.toolsBytes <= recorded.maxPageToolsBytes, `${pin.moduleId} recorded cap`);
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
  }
  assert.deepEqual(byName.bench_list.inputSchema.required, ['project']);
  assert.deepEqual(Object.keys(byName.bench_list.inputSchema.properties), ['project']);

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

test('deployment policy is static: default exposes only implemented read tools, flags/env enable modules', () => {
  assert.deepEqual(DEFAULT_DEPLOYMENT_POLICY, {
    benchList: true, benchResolve: false, benchBind: false, power: false, logic: false,
  });
  assert.deepEqual(enabledModuleIds(DEFAULT_DEPLOYMENT_POLICY), ['bench-list']);
  assert.deepEqual(catalogPages().map((page) => page.moduleId), ['core', 'bench-list']);
  const defaultSummary = catalogSummary();
  assert.equal(defaultSummary.coreToolCount, 17);
  assert.equal(defaultSummary.coreBytes, 18418);
  assert.deepEqual(defaultSummary.modules, ['bench-list']);
  assert.equal(defaultSummary.extensionToolCount, 13);

  assert.deepEqual(normalizeDeploymentPolicy({ power: true, logic: true }), {
    benchList: true, benchResolve: false, benchBind: false, power: true, logic: true,
  });
  assert.deepEqual(normalizeDeploymentPolicy({ modules: ['power', 'bench-bind'] }), {
    benchList: false, benchResolve: false, benchBind: true, power: true, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_BENCH_LIST: '0' }, {}), {
    benchList: false, benchResolve: false, benchBind: false, power: false, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({
    SKYLIGHT_BENCH_LIST: '0', SKYLIGHT_BENCH_RESOLVE: '1', SKYLIGHT_BENCH_BIND: '1',
  }, {}), {
    benchList: false, benchResolve: true, benchBind: true, power: false, logic: false,
  });
  assert.deepEqual(deploymentPolicyFromEnv({ SKYLIGHT_POWER_MCP: '1', SKYLIGHT_LOGIC_MCP: '1' }, {}), {
    benchList: true, benchResolve: false, benchBind: false, power: true, logic: true,
  });
  assert.deepEqual(deploymentPolicyFromEnv({}, { powerMcp: true, logicMcp: true }), {
    benchList: true, benchResolve: false, benchBind: false, power: true, logic: true,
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
  let cursor;
  const collected = [];
  const pageToolsBytes = [];
  const seenCursors = new Set();
  for (let guard = 0; guard < 16; guard += 1) {
    const page = toolsListPage({ ...(cursor === undefined ? {} : { cursor }), policy: ALL_POLICY, now: FIXED_NOW });
    assert.equal(page.ok, true, JSON.stringify(page));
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
  assert.deepEqual(pageToolsBytes, [18418, 482, 1317, 2484, 4812, 4436]);
  const last = toolsListPage({
    cursor: craftCursor({
      m: `core+${MODULE_ORDER.join(',')}`,
      p: 5,
      e: FIXED_NOW + CURSOR_TTL_MS,
    }),
    policy: ALL_POLICY,
    now: FIXED_NOW,
  });
  assert.equal(last.ok, true);
  assert.equal(Object.hasOwn(last.result, 'nextCursor'), false);
  assert.deepEqual(last.result.tools, LOGIC_TOOLS);
});

test('cursors reject invalid, oversized, corrupt, cross-version, cross-module, expired and out-of-range tokens with -32602', () => {
  const moduleSet = `core+${MODULE_ORDER.join(',')}`;
  const invalidCases = [
    [null, 'invalid-cursor'],
    [123, 'invalid-cursor'],
    [{}, 'invalid-cursor'],
    ['', 'cursor-length'],
    ['a'.repeat(CURSOR_MAX_LENGTH + 1), 'cursor-length'],
    ['abc', 'corrupt-cursor'],
    ['a.b', 'corrupt-cursor'],
    [`${'a'.repeat(8)}.${'0'.repeat(16)}`, 'corrupt-cursor'],
  ];
  for (const [cursor, reason] of invalidCases) {
    const result = toolsListPage({ cursor, policy: ALL_POLICY, now: FIXED_NOW });
    assert.equal(result.ok, false, `cursor ${String(cursor).slice(0, 24)} should fail`);
    assert.equal(result.error.code, JSONRPC_INVALID_PARAMS);
    assert.equal(result.error.details.reason, reason);
  }

  // Tampered issued cursor (payload or checksum) is corrupt.
  const issued = toolsListPage({ policy: ALL_POLICY, now: FIXED_NOW }).result.nextCursor;
  assert.ok(issued.length <= CURSOR_MAX_LENGTH);
  const [token, checksum] = issued.split('.');
  const tamperedPayload = Buffer.from(JSON.stringify({
    v: CATALOG_VERSION, m: moduleSet, p: 2, e: FIXED_NOW + CURSOR_TTL_MS,
  })).toString('base64url');
  for (const bad of [`${token}.${'f'.repeat(16)}`, `${tamperedPayload}.${checksum}`, `${token}.${checksum}0`]) {
    const result = toolsListPage({ cursor: bad, policy: ALL_POLICY, now: FIXED_NOW });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, -32602);
    assert.equal(result.error.details.reason, 'corrupt-cursor');
  }

  // Cross-version cursor carries a valid checksum but a different catalog version.
  const oldVersion = craftCursor({
    v: CATALOG_VERSION + 1, m: moduleSet, p: 1, e: FIXED_NOW + CURSOR_TTL_MS, domainVersion: CATALOG_VERSION,
  });
  const versionResult = toolsListPage({ cursor: oldVersion, policy: ALL_POLICY, now: FIXED_NOW });
  assert.equal(versionResult.ok, false);
  assert.equal(versionResult.error.code, -32602);
  assert.equal(versionResult.error.details.reason, 'cursor-version');

  // Cursor minted under a different module set is rejected with -32602.
  const moduleSetCursor = craftCursor({
    m: 'core+power', p: 1, e: FIXED_NOW + CURSOR_TTL_MS, checksumModuleSet: moduleSet,
  });
  const moduleResult = toolsListPage({ cursor: moduleSetCursor, policy: ALL_POLICY, now: FIXED_NOW });
  assert.equal(moduleResult.ok, false);
  assert.equal(moduleResult.error.code, -32602);
  assert.equal(moduleResult.error.details.reason, 'cursor-module-set');
  // A cursor from a wider policy is not accepted under the default deployment policy.
  const crossPolicy = toolsListPage({ cursor: issued, policy: DEFAULT_DEPLOYMENT_POLICY, now: FIXED_NOW });
  assert.equal(crossPolicy.ok, false);
  assert.equal(crossPolicy.error.code, -32602);

  // Expiry boundary and out-of-range page positions.
  const expired = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW + CURSOR_TTL_MS + 1 });
  assert.equal(expired.ok, false);
  assert.equal(expired.error.code, -32602);
  assert.equal(expired.error.details.reason, 'cursor-expired');
  const boundary = toolsListPage({ cursor: issued, policy: ALL_POLICY, now: FIXED_NOW + CURSOR_TTL_MS });
  assert.equal(boundary.ok, true);
  for (const p of [0, 6, 99, -1]) {
    const cursor = craftCursor({ m: moduleSet, p, e: FIXED_NOW + CURSOR_TTL_MS });
    const result = toolsListPage({ cursor, policy: ALL_POLICY, now: FIXED_NOW });
    assert.equal(result.ok, false, `position ${p}`);
    assert.equal(result.error.code, -32602);
    assert.equal(result.error.details.reason, 'cursor-position');
  }
  // Cursor is bounded by construction.
  for (const [label, policy] of [['default', DEFAULT_DEPLOYMENT_POLICY], ['all', ALL_POLICY]]) {
    const result = toolsListPage({ policy, now: FIXED_NOW });
    assert.equal(result.ok, true);
    assert.ok((result.result.nextCursor ?? '').length <= CURSOR_MAX_LENGTH, label);
  }
});
