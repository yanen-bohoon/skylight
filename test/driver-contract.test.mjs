import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ENTRY_POINTS,
  IDENTITY_CAPABILITY_KEYS,
  assembleDriverRegistry,
  defineCapability,
  defineDriver,
  isCapability,
  isDriver,
} from '../host/driver-contract.js';
import { ACTION_LIST, ACTION_NAMES, CLIENT_KINDS } from '../host/protocol.js';
import { ACTION_PARAMS } from '../host/actions.js';
import { DRIVER_REGISTRY, DRIVERS } from '../host/driver-catalog.js';

/** 冻结动作名：`ports.list` 是 RETIRED 族的第一个动作。 */
const PORT_LIST_ACTION = ACTION_NAMES.RETIRED[0];
import { TOOL_ACTIONS, TOOL_NAMES, TOOLS } from '../host/mcp-face.js';

/**
 * F7 契约（item 103）：`defineCapability` / `defineDriver` 的完整性校验、装配期
 * 拒绝、能力 → 动作/MCP/前端映射，以及模拟驱动的可达性与默认不暴露。
 */

const handler = async (ctx) => ({ ok: true, value: { echoed: ctx?.params?.value ?? null } });

/** 一份最小合法能力；每个负例只改一个字段。 */
const baseSpec = (overrides = {}) => ({
  name: 'test.capability',
  params: { schema: { type: 'object', properties: {}, required: [] }, checks: {} },
  result: { type: 'object', properties: {}, required: [] },
  impact: { scope: 'project', sessions: 'none', logs: 'none' },
  resources: { transports: [], exclusive: false },
  entries: [],
  handler,
  ...overrides,
});

const definedCapability = (overrides = {}) => defineCapability(baseSpec(overrides));

const syntheticAction = 'synth.read';

test('contract: entry points are exactly the frozen client kinds', () => {
  assert.deepEqual([...ENTRY_POINTS], [...CLIENT_KINDS]);
  assert.deepEqual([...ENTRY_POINTS], ['shell', 'mcp', 'cli']);
  // 权限声明只能引用身份层已经发过的能力键。
  for (const key of ['shutdownHost', 'humanTerminalInput', 'agentWriteAudit', 'mcpProjectHint']) {
    assert.ok(IDENTITY_CAPABILITY_KEYS.includes(key), `missing identity capability ${key}`);
  }
});

test('contract: a valid capability is frozen, branded and carries every declared field', () => {
  const capability = definedCapability({
    name: 'test.frozen',
    params: {
      schema: {
        type: 'object',
        properties: { limit: { type: 'integer' } },
        required: [],
      },
      checks: { limit: (params) => (params?.limit === undefined || Number.isInteger(params.limit) ? null : 'limit 必须是整数') },
    },
    result: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object' } } }, required: ['rows'] },
    impact: { scope: 'global', sessions: 'serial', logs: 'read' },
    resources: { transports: ['serial'], exclusive: true, hostPaths: true },
  });
  assert.equal(isCapability(capability), true);
  assert.equal(Object.isFrozen(capability), true);
  assert.equal(Object.isFrozen(capability.params), true);
  assert.equal(Object.isFrozen(capability.params.schema), true);
  assert.equal(Object.isFrozen(capability.params.checks), true);
  assert.equal(Object.isFrozen(capability.impact), true);
  assert.equal(Object.isFrozen(capability.resources), true);
  assert.equal(Object.isFrozen(capability.entries), true);
  assert.equal(capability.resources.hostPaths, true);
  assert.equal(capability.handler, handler);
});

test('contract: missing required fields are rejected at declaration time', () => {
  for (const field of ['name', 'params', 'result', 'impact', 'resources', 'entries', 'handler']) {
    const spec = baseSpec();
    delete spec[field];
    assert.throws(() => defineCapability(spec), TypeError, `missing ${field} must throw`);
  }
  assert.throws(() => defineCapability('not an object'), /plain object/);
});

test('contract: illegal or duplicate entries are rejected', () => {
  assert.throws(() => definedCapability({ entries: ['panel'] }), /illegal entry/);
  assert.throws(() => definedCapability({ entries: ['shell', 'shell'] }), /duplicates/);
  assert.throws(
    () => definedCapability({ action: ACTION_NAMES.RETIRED[1], entries: [] }),
    /at least one entry/,
  );
});

test('contract: schema declarations are structurally validated', () => {
  assert.throws(
    () => definedCapability({ params: { schema: { type: 'map', properties: {} }, checks: {} } }),
    /type must be one of/,
  );
  assert.throws(
    () => definedCapability({ params: { schema: { type: 'array', items: { type: 'string' } }, checks: {} } }),
    /must be "object"/,
  );
  assert.throws(
    () => definedCapability({ params: { schema: { type: 'object', properties: {}, required: ['x'] }, checks: {} } }),
    /properties does not declare it/,
  );
  assert.throws(
    () => definedCapability({ params: { schema: { type: 'object', properties: {}, required: [] }, checks: { x: () => null } } }),
    /not declared in params\.schema\.properties/,
  );
  assert.throws(
    () => definedCapability({ params: { schema: { type: 'object', properties: { x: { type: 'string' } }, required: [] }, checks: { x: 'nope' } } }),
    /must be a function/,
  );
  assert.throws(
    () => definedCapability({ result: { type: 'object', properties: {}, required: [], extra: true } }),
    /unknown field/,
  );
});

test('contract: impact, resources and requires use closed vocabularies', () => {
  assert.throws(() => definedCapability({ impact: { scope: 'machine', sessions: 'none', logs: 'none' } }), /impact\.scope/);
  assert.throws(() => definedCapability({ impact: { scope: 'project', sessions: 'tcp', logs: 'none' } }), /impact\.sessions/);
  assert.throws(() => definedCapability({ impact: { scope: 'project', sessions: 'none', logs: 'append' } }), /impact\.logs/);
  assert.throws(() => definedCapability({ resources: { transports: ['tcp'], exclusive: false } }), /transports/);
  assert.throws(() => definedCapability({ resources: { transports: [], exclusive: 'yes' } }), /exclusive/);
  assert.throws(() => definedCapability({ requires: { root: true } }), /not an identity capability/);
  assert.throws(() => definedCapability({ requires: { shutdownHost: 'yes' } }), /must be a boolean/);
  assert.throws(() => definedCapability({ unknownField: true }), /unknown field/);
});

test('contract: MCP and front mappings must agree with the action and entries', () => {
  const action = ACTION_NAMES.RETIRED[1];
  assert.throws(
    () => definedCapability({ action, entries: ['shell'], mcp: { tool: 'serial_list' } }),
    /"mcp" entry/,
  );
  assert.throws(
    () => definedCapability({ mcp: { tool: 'serial_list' }, entries: ['mcp'] }),
    /requires an action/,
  );
  assert.throws(
    () => definedCapability({ action, entries: ['shell'], front: { action: ACTION_NAMES.RETIRED[2] } }),
    /front\.action must equal/,
  );
  assert.throws(
    () => definedCapability({ action, entries: ['mcp'], front: { action } }),
    /"shell" entry/,
  );
});

test('driver: id, capabilities and duplicates are validated', () => {
  const capability = definedCapability();
  assert.equal(isDriver(defineDriver({ id: 'test-driver', capabilities: [capability] })), true);
  assert.throws(() => defineDriver({ capabilities: [capability] }), /id/);
  assert.throws(() => defineDriver({ id: 'Bad_ID', capabilities: [capability] }), /invalid shape/);
  assert.throws(() => defineDriver({ id: 'test-driver', capabilities: [] }), /non-empty array/);
  assert.throws(() => defineDriver({ id: 'test-driver', capabilities: [{ name: 'plain' }] }), /defineCapability/);
  assert.throws(
    () => defineDriver({ id: 'test-driver', capabilities: [capability, definedCapability()] }),
    /duplicate capability/,
  );
});

test('assembly: duplicate ids, names, actions, unknown actions and MCP tools are rejected', () => {
  const capability = definedCapability();
  const driver = (id, capabilities) => defineDriver({ id, capabilities });

  assert.throws(
    () => assembleDriverRegistry({ drivers: 'nope', actionNames: ACTION_LIST }),
    /must be an array/,
  );
  assert.throws(
    () => assembleDriverRegistry({ drivers: [{}], actionNames: ACTION_LIST }),
    /defineDriver/,
  );
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('same-id', [capability]), driver('same-id', [definedCapability({ name: 'test.other' })])],
      actionNames: ACTION_LIST,
    }),
    /duplicate driver id/,
  );
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('one', [capability]), driver('two', [definedCapability()])],
      actionNames: ACTION_LIST,
    }),
    /duplicate capability/,
  );

  const action = ACTION_NAMES.RETIRED[1];
  const actionCapability = (name, overrides = {}) => definedCapability({
    name,
    action,
    entries: ['shell'],
    ...overrides,
  });
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('one', [actionCapability('test.action-a')]), driver('two', [actionCapability('test.action-b')])],
      actionNames: ACTION_LIST,
    }),
    /claimed by both/,
  );
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('one', [definedCapability({ name: 'test.unknown-action', action: 'test.teleport', entries: ['shell'] })])],
      actionNames: ACTION_LIST,
    }),
    /not in the frozen action table/,
  );
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('one', [actionCapability('test.mcp', { entries: ['shell', 'mcp'], mcp: { tool: 'serial_list' } })])],
      actionNames: ACTION_LIST,
      toolNames: [],
      toolActions: {},
    }),
    /does not exist/,
  );
  assert.throws(
    () => assembleDriverRegistry({
      drivers: [driver('one', [actionCapability('test.mcp', { entries: ['shell', 'mcp'], mcp: { tool: 'serial_list' } })])],
      actionNames: ACTION_LIST,
      toolNames: [...TOOL_NAMES],
      toolActions: { ...TOOL_ACTIONS, serial_list: ACTION_NAMES.SESSIONS[0] },
    }),
    /does not already map/,
  );
});

test('assembly: a capability can own a synthetic action without any driver-side registry', async () => {
  const capability = defineCapability(baseSpec({
    name: 'synth.read',
    action: syntheticAction,
    entries: ['cli'],
    params: {
      schema: { type: 'object', properties: { limit: { type: 'integer' } }, required: [] },
      checks: { limit: (params) => (params?.limit === undefined || Number.isInteger(params.limit) ? null : 'limit 必须是整数') },
    },
    result: { type: 'object', properties: { rows: { type: 'array', items: { type: 'object' } } }, required: ['rows'] },
    handler: async () => ({ ok: true, value: { rows: [] } }),
  }));
  const registry = assembleDriverRegistry({
    drivers: [defineDriver({ id: 'synth', capabilities: [capability] })],
    actionNames: [syntheticAction],
  });
  const row = registry.actionRowFor(syntheticAction);
  assert.ok(row !== null);
  assert.equal(row.P.limit({ limit: 2 }), null);
  assert.match(row.P.limit({ limit: 'x' }), /limit/);
  assert.deepEqual(await row.run({ params: { limit: 2 } }), { ok: true, value: { rows: [] } });
});

test('assembly: a valid MCP mapping may only reuse an existing tool-action pair', () => {
  const action = ACTION_NAMES.SESSIONS[0]; // sessions.list ← serial_list
  const capability = definedCapability({
    name: 'test.mcp-existing',
    action,
    entries: ['shell', 'mcp'],
    mcp: { tool: 'serial_list' },
  });
  const registry = assembleDriverRegistry({
    drivers: [defineDriver({ id: 'test-mcp', capabilities: [capability] })],
    actionNames: ACTION_LIST,
    toolNames: [...TOOL_NAMES],
    toolActions: TOOL_ACTIONS,
  });
  assert.deepEqual(registry.mcpMapping(), [{
    capability: 'test.mcp-existing',
    tool: 'serial_list',
    action,
  }]);
});

test('assembly: requires denies before the driver handler and allows when satisfied', async () => {
  let calls = 0;
  const capability = definedCapability({
    name: 'test.guarded',
    requires: { humanTerminalInput: true },
    handler: async () => {
      calls += 1;
      return { ok: true, value: { calls } };
    },
  });
  const registry = assembleDriverRegistry({
    drivers: [defineDriver({ id: 'test-guarded', capabilities: [capability] })],
    actionNames: ACTION_LIST,
  });
  const denied = await registry.invoke('test.guarded', { capabilities: { humanTerminalInput: false } });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'host/unauthorized');
  assert.equal(calls, 0, '被拒的能力不许执行驱动处理器');
  const allowed = await registry.invoke('test.guarded', { capabilities: { humanTerminalInput: true } });
  assert.equal(allowed.ok, true);
  assert.equal(calls, 1);
  assert.throws(() => registry.invoke('test.missing', {}), /unknown capability/);
});

/* ───────────────────────── 生产装配 ───────────────────────── */

test('production: the port capability owns the frozen action and keeps the frozen param table', () => {
  const capability = DRIVER_REGISTRY.getCapability('port-catalog.read');
  assert.ok(capability !== null);
  assert.equal(capability.action, PORT_LIST_ACTION);
  assert.equal(capability.action, ACTION_NAMES.RETIRED[0]);
  assert.equal(ACTION_PARAMS[capability.action], capability.params.checks, '导出的参数表必须就是能力声明的那一张');
  assert.deepEqual(Object.keys(ACTION_PARAMS[capability.action]), [], 'ports.list 没有参数');
  assert.deepEqual([...capability.entries], ['shell']);
  assert.equal(capability.mcp, null);
  assert.deepEqual({ ...capability.front }, { action: PORT_LIST_ACTION });
  assert.equal(capability.impact.scope, 'global');
  assert.equal(capability.resources.exclusive, false);
  assert.ok(DRIVERS.some((driver) => driver.id === 'serial-port-catalog'));
});

test('production: no MCP tool is added and the description budget is untouched', () => {
  assert.deepEqual(DRIVER_REGISTRY.mcpMapping(), [], '默认不向 MCP/Agent 暴露能力');
  assert.equal(TOOL_NAMES.length, 17, '冻结算术：12 既有 + v2.0 五工具');
  for (const tool of TOOL_NAMES) {
    assert.ok(Object.hasOwn(TOOL_ACTIONS, tool), `工具 ${tool} 必须有动作映射`);
  }
  assert.equal(TOOL_ACTIONS.serial_list, ACTION_NAMES.SESSIONS[0], 'serial_list 仍映射 sessions.list，入口不变');
  const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
  assert.ok(bytes <= 12 * 1024, `tools/list 的 JSON 为 ${bytes} 字节，超过 12KB 预算`);
});

test('production: the front mapping is read-only and equals the existing client seam', () => {
  assert.equal(PORT_LIST_ACTION, ACTION_NAMES.RETIRED[0]);
  assert.deepEqual(DRIVER_REGISTRY.frontMapping(), [{
    capability: 'port-catalog.read',
    action: PORT_LIST_ACTION,
  }]);
});
