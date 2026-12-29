/**
 * P1 debug_control 逐 action Schema 一致性：
 * 单一同源表 `DEBUG_CONTROL_ACTIONS` ↔ tools/list（顶层 + oneOf）↔ 工具层校验
 * （toolArgumentProblem）↔ 后端实现（command）↔ capabilities/docs。
 *
 * 断言：
 *  1. tools/list 的 debug_control oneOf 分支与表逐字段一致（const/允许参数/required/anyOf/
 *     additionalProperties:false），顶层属性覆盖全部 allowed 且无孤儿参数（planId 已删）；
 *  2. 每个 action 的合法参数、缺必填、未知参数、越权参数、非法约束在工具层与后端都给出一致结果；
 *     unsupported 约束（core=1 / source step / 软件断点）由后端返回 unsupported 而非被工具层改码；
 *  3. plan 不再静默忽略 core/include/actionName：actionName 默认 capture、非法值/与 include 组合显式拒绝；
 *  4. capabilities.parameters.controlActions 与表逐字相等；
 *  5. 变异红证：oneOf 与表不一致（少分支/多参数/少 required）时一致性判据必须报错。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS, TOOL_NAMES, toolArgumentProblem } from '../host/mcp-face.js';
import {
  DEBUG_CONTROL_ACTIONS,
  DEBUG_CONTROL_ACTION_NAMES,
  DEBUG_CONTROL_PLAN_ACTION_NAMES,
  DEBUG_FIVE_TOOL_ACTIONS,
  DEBUG_TOOL_ACTIONS,
  DEBUG_TOOL_NAMES,
  debugControlActionProblem,
  debugFiveToolActionProblem,
} from '../host/debug-tools-contract.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createDeviceService } from '../host/device-service.js';

const PROJECT = 'project-schema';
const T0 = 1_760_000_000_000;
const LIMIT = 18 * 1024;
const ROOT_TOKEN = 'root-token-for-schema-test';

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));
const controlTool = byName.get('debug_control');

const SAMPLE_VALUES = Object.freeze({
  requestId: 'req-1',
  devSessionId: 'sess-1',
  generation: 1,
  runId: 'run-1',
  stopId: 'stop-1',
  core: 0,
  include: [{ kind: 'registers', names: ['pc'] }],
  resume: 'if_running',
  maxPauseMs: 1500,
  maxItems: 32,
  maxBytes: 4096,
  expectedState: 'halted',
  actionName: 'capture',
  address: '0x42000000',
  length: 4,
  width: 4,
  kind: 'hw',
  type: 'hw',
  resetType: 'halt',
  level: 'instruction',
  stepLevel: 'instruction',
  access: 'w',
  handle: 'bp-1',
});

/** 按表构造某 action 的“全部允许参数都出现”的合法参数；别名成对给同值，避免 alias-conflict。 */
function validArgsFor(action) {
  const entry = DEBUG_CONTROL_ACTIONS[action];
  const args = { project: PROJECT, action };
  for (const key of entry.allowed) {
    if (args[key] === undefined) args[key] = structuredClone(SAMPLE_VALUES[key]);
  }
  // 别名对给同值：resetType/type、level/stepLevel、type/kind、length/width、access/type。
  if (action === 'reset') args.type = args.resetType;
  if (action === 'step') args.stepLevel = args.level;
  if (action === 'breakpoint_set') { args.kind = args.type; args.address = '0x42000000'; }
  if (action === 'watchpoint_set') {
    args.type = args.access;
    args.width = args.length;
    args.address = '0x3fc88000';
  }
  return args;
}

/** 只带必填参数的最小合法参数（用于叠加单点约束/别名冲突用例，避免基础值干扰）。 */
function minimalArgsFor(action) {
  const entry = DEBUG_CONTROL_ACTIONS[action];
  const args = { project: PROJECT, action };
  for (const key of entry.required) args[key] = structuredClone(SAMPLE_VALUES[key]);
  return args;
}

/** 与生产 `debugControlOneOf()` 同口径的期望分支（从表推导）。 */
function expectedBranches(table = DEBUG_CONTROL_ACTIONS) {
  return Object.entries(table).map(([action, entry]) => {
    const properties = { project: true, action: { const: action } };
    for (const key of entry.allowed) properties[key] = true;
    const branch = { properties };
    if (entry.required.length > 0) branch.required = [...entry.required];
    if (entry.oneOfRequired.length > 0) branch.anyOf = entry.oneOfRequired.map((group) => ({ required: [...group] }));
    branch.additionalProperties = false;
    return branch;
  });
}

/** 一致性判据（纯函数，便于变异红证）：返回差异列表。 */
function schemaTableMismatches(tool, table) {
  const problems = [];
  const schema = tool?.inputSchema ?? {};
  const props = Object.keys(schema.properties ?? {});
  const branches = Array.isArray(schema.oneOf) ? schema.oneOf : [];
  const actions = Object.keys(table);
  if (branches.length !== actions.length) problems.push(`oneOf branches ${branches.length} != actions ${actions.length}`);
  for (const action of actions) {
    const entry = table[action];
    const branch = branches.find((item) => item?.properties?.action?.const === action);
    if (branch === undefined) {
      problems.push(`missing oneOf branch for ${action}`);
      continue;
    }
    const expectedProps = ['project', 'action', ...entry.allowed];
    const actualProps = Object.keys(branch.properties ?? {});
    if (JSON.stringify(actualProps) !== JSON.stringify(expectedProps)) {
      problems.push(`${action} branch properties mismatch: ${JSON.stringify(actualProps)} != ${JSON.stringify(expectedProps)}`);
    }
    if (JSON.stringify(branch.required ?? []) !== JSON.stringify(entry.required)) {
      problems.push(`${action} branch required mismatch`);
    }
    if (branch.additionalProperties !== false) problems.push(`${action} branch must set additionalProperties:false`);
    if (entry.oneOfRequired.length > 0) {
      const expectedAnyOf = entry.oneOfRequired.map((group) => ({ required: [...group] }));
      if (JSON.stringify(branch.anyOf ?? []) !== JSON.stringify(expectedAnyOf)) {
        problems.push(`${action} branch anyOf mismatch`);
      }
    }
    for (const key of entry.allowed) {
      if (!props.includes(key)) problems.push(`${action} allowed ${key} missing from top-level properties`);
    }
  }
  const allAllowed = new Set(actions.flatMap((action) => table[action].allowed));
  for (const key of props) {
    if (key === 'project' || key === 'action') continue;
    if (!allAllowed.has(key)) problems.push(`top-level property ${key} is not allowed by any action`);
  }
  return problems;
}

let debugTools = null;
after(async () => { if (debugTools !== null) await debugTools.dispose().catch(() => {}); });

function makeService() {
  const devices = createDeviceService({ now: () => T0 });
  debugTools = createDebugToolService({
    enabled: true,
    devices,
    env: {},
    now: () => T0,
    enumerateProbes: async () => [],
  });
  const ctx = {
    scope: { level: 'project', projectKey: PROJECT },
    identity: { actor: 'schema-test', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
  };
  const control = (params) => debugTools.command({
    ctx,
    action: 'debug.control',
    params: { projectKey: PROJECT, ...params },
  });
  const debug = (action, params) => debugTools.command({
    ctx,
    action: 'debug.session',
    params: { projectKey: PROJECT, action, ...params },
  });
  return { control, debug };
}

test('P1 schema: all five debug tools expose full per-action oneOf; budget ≤18,432 B', () => {
  const bytes = Buffer.byteLength(JSON.stringify(TOOLS));
  assert.ok(bytes <= LIMIT, `TOOLS ${bytes} > ${LIMIT}`);
  assert.equal(TOOL_NAMES.length, 17);
  for (const toolName of DEBUG_TOOL_NAMES) {
    const tool = byName.get(toolName);
    const table = DEBUG_FIVE_TOOL_ACTIONS[toolName];
    assert.deepEqual(schemaTableMismatches(tool, table), [], `${toolName} oneOf ↔ table mismatch`);
    assert.deepEqual(tool.inputSchema.oneOf, expectedBranches(table), `${toolName} branches`);
  }
  assert.deepEqual(schemaTableMismatches(controlTool, DEBUG_CONTROL_ACTIONS), []);
  assert.deepEqual(controlTool.inputSchema.oneOf, expectedBranches());
  assert.equal(DEBUG_CONTROL_ACTION_NAMES.length, 10);
  assert.deepEqual(DEBUG_CONTROL_PLAN_ACTION_NAMES, [
    'capture', 'halt', 'resume', 'reset', 'step',
    'breakpoint_set', 'breakpoint_remove', 'watchpoint_set', 'watchpoint_remove',
  ]);

  const props = controlTool.inputSchema.properties;
  assert.equal(Object.hasOwn(props, 'planId'), false, 'planId 不被任何 action 接受，必须从 tools/list 删除');
  assert.deepEqual(props.action.enum, [...DEBUG_CONTROL_ACTION_NAMES]);
  assert.deepEqual(props.actionName.enum, [...DEBUG_CONTROL_PLAN_ACTION_NAMES]);
  assert.deepEqual(props.stepLevel.enum, ['instruction', 'source']);
  // 顶层范围与表一致（未与任何 action 冲突的通用约束保留在顶层）。
  assert.equal(props.maxPauseMs.minimum, DEBUG_CONTROL_ACTIONS.capture.constraints.maxPauseMs.minimum);
  assert.equal(props.maxPauseMs.maximum, DEBUG_CONTROL_ACTIONS.capture.constraints.maxPauseMs.maximum);
  assert.equal(props.maxItems.maximum, DEBUG_CONTROL_ACTIONS.capture.constraints.maxItems.maximum);
  assert.equal(props.maxBytes.maximum, DEBUG_CONTROL_ACTIONS.capture.constraints.maxBytes.maximum);
  // maxPauseMs 只属于 capture：其他 action 的 oneOf 分支不允许它。
  for (const [action, entry] of Object.entries(DEBUG_CONTROL_ACTIONS)) {
    const branch = controlTool.inputSchema.oneOf.find((item) => item.properties.action.const === action);
    assert.equal(Object.hasOwn(branch.properties, 'maxPauseMs'), entry.allowed.includes('maxPauseMs'), action);
  }
  // 安全：schema 不默认开启调试门（默认关闭由 gate 测试与后端门负责）。
  assert.equal(JSON.stringify(controlTool.inputSchema).includes('SKYLIGHT_DEBUG_OPENOCD'), false);
});

test('P1 schema: validation layer per-action — allowed/required/unknown/constraints/aliases', () => {
  for (const action of Object.keys(DEBUG_CONTROL_ACTIONS)) {
    const entry = DEBUG_CONTROL_ACTIONS[action];
    const valid = validArgsFor(action);
    assert.equal(toolArgumentProblem(controlTool, valid), null, `${action} valid rejected: ${toolArgumentProblem(controlTool, valid)}`);
    assert.equal(debugControlActionProblem(valid), null, `${action} table helper rejected valid`);
    for (const key of entry.required) {
      const missing = structuredClone(valid);
      delete missing[key];
      assert.notEqual(toolArgumentProblem(controlTool, missing), null, `${action} missing ${key} accepted`);
    }
    const unknown = { ...valid, bogusParam: 1 };
    assert.match(toolArgumentProblem(controlTool, unknown) ?? '', /bogusParam/);
    assert.equal(debugControlActionProblem(unknown)?.reason, 'unknown-argument');
  }
  // 跨 action 越权参数：maxPauseMs 只属于 capture；include 只属于 plan/capture；address 只属于 bp/wp set。
  const captureOnly = ['maxPauseMs', 'maxItems', 'maxBytes', 'resume', 'cleanupGrantRef', 'include'];
  for (const action of Object.keys(DEBUG_CONTROL_ACTIONS)) {
    if (action === 'capture' || action === 'plan') continue;
    for (const key of captureOnly) {
      if (key === 'include' && action === 'plan') continue;
      const args = { ...validArgsFor(action), [key]: SAMPLE_VALUES[key] };
      assert.notEqual(toolArgumentProblem(controlTool, args), null, `${action} must reject ${key}`);
    }
  }
  for (const action of ['plan', 'halt', 'resume', 'reset', 'step', 'breakpoint_remove', 'watchpoint_remove']) {
    const args = { ...validArgsFor(action), address: '0x42000000' };
    assert.notEqual(toolArgumentProblem(controlTool, args), null, `${action} must reject address`);
  }
  // 非法约束（工具层 invalid_argument）。
  const invalidCases = [
    ['capture', { core: 9 }, 'core-invalid'],
    ['capture', { maxPauseMs: 10 }, 'pause-budget'],
    ['capture', { maxPauseMs: 5001 }, 'pause-budget'],
    ['capture', { maxItems: 0 }, 'items-limit'],
    ['capture', { maxBytes: 3 }, 'bytes-limit'],
    ['capture', { resume: 'always' }, 'resume-policy-unsupported'],
    ['halt', { expectedState: 'running' }, null],
    ['reset', { resetType: 'bogus' }, 'reset-type-invalid'],
    ['reset', { resetType: 'halt', expectedState: 'bogus' }, 'expected-state-invalid'],
    ['step', { level: 'bogus' }, 'step-level-invalid'],
    ['breakpoint_set', { address: 'nope' }, 'breakpoint-address-invalid'],
    ['breakpoint_set', { length: 3 }, 'breakpoint-length-invalid'],
    ['watchpoint_set', { address: '0x3fc88001' }, 'watchpoint-alignment'],
    ['watchpoint_set', { length: 3 }, 'watchpoint-length-invalid'],
    ['watchpoint_set', { access: 'x' }, 'watchpoint-access-invalid'],
    ['plan', { actionName: 'plan' }, 'action-name-invalid'],
    ['plan', { actionName: 'bogus' }, 'action-name-invalid'],
    ['step', { level: 'instruction', stepLevel: 'source' }, 'alias-conflict'],
    ['reset', { resetType: 'halt', type: 'run' }, 'alias-conflict'],
    ['breakpoint_set', { type: 'hw', kind: 'sw' }, 'alias-conflict'],
    ['watchpoint_set', { length: 4, width: 2 }, 'alias-conflict'],
    ['watchpoint_set', { access: 'w', type: 'r' }, 'alias-conflict'],
  ];
  for (const [action, override, reason] of invalidCases) {
    const args = { ...minimalArgsFor(action), ...override };
    const problem = toolArgumentProblem(controlTool, args);
    if (override.expectedState === 'running' && action === 'halt') {
      assert.equal(problem, null, 'halt.expectedState 是运行态比对值，不在工具层枚举');
      continue;
    }
    assert.notEqual(problem, null, `${action} ${JSON.stringify(override)} accepted`);
    if (reason !== null) {
      assert.equal(debugControlActionProblem(args)?.reason, reason, `${action} ${JSON.stringify(override)}`);
    }
  }
  // unsupported 约束：工具层放行（不改写成 invalid_argument），由后端返回 unsupported。
  const unsupportedCases = [
    ['capture', { core: 1 }, 'core-not-examined'],
    ['halt', { core: 1 }, 'core-not-examined'],
    ['resume', { core: 1 }, 'core-not-examined'],
    ['reset', { core: 1 }, 'core-not-examined'],
    ['step', { core: 1 }, 'core-not-examined'],
    ['step', { level: 'source' }, 'source-level-step-requires-dwarf'],
    ['breakpoint_set', { type: 'sw' }, 'software-breakpoint-not-allowed'],
    ['watchpoint_set', { core: 1 }, 'core-not-examined'],
    ['plan', { core: 1 }, 'core-not-examined'],
  ];
  for (const [action, override, reason] of unsupportedCases) {
    const args = { ...minimalArgsFor(action), ...(action === 'reset' ? { resetType: 'halt' } : {}), ...override };
    const helper = debugControlActionProblem(args);
    assert.equal(helper?.code, 'unsupported', `${action} ${JSON.stringify(override)}`);
    assert.equal(helper?.reason, reason);
    assert.equal(toolArgumentProblem(controlTool, args), null, `${action} unsupported must pass tool layer to backend`);
  }
  // 别名同值/归一：rw 归一为 a，同值别名不冲突。
  assert.equal(toolArgumentProblem(controlTool, { ...validArgsFor('watchpoint_set'), access: 'rw', type: 'rw' }), null);
  assert.equal(debugControlActionProblem({ ...validArgsFor('step'), level: 'instruction', stepLevel: 'instruction' }), null);
});

test('P1 schema: backend command uses the same table (invalid/unsupported/plan/include/aliases)', async () => {
  const { control, debug } = makeService();
  for (const action of Object.keys(DEBUG_CONTROL_ACTIONS)) {
    const entry = DEBUG_CONTROL_ACTIONS[action];
    // 未知参数：先于 session/grant/active 检查。
    const unknown = await control({ ...validArgsFor(action), bogusParam: 1 });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.code, 'invalid_argument');
    assert.equal(unknown.error.details?.reason, 'unknown-argument');
    assert.equal(unknown.error.executed, false);
    // 缺必填：同样在资源之前拒绝（devSessionId 缺失时不会进入会话查找）。
    for (const key of entry.required) {
      const missing = structuredClone(validArgsFor(action));
      delete missing[key];
      const result = await control(missing);
      assert.equal(result.ok, false, `${action} missing ${key}`);
      assert.equal(result.error.code, 'invalid_argument');
      assert.equal(result.error.executed, false);
    }
  }
  const bad = [
    [{ action: 'capture', devSessionId: 's', requestId: 'r', include: [{ kind: 'registers', names: ['pc'] }], core: 9 }, 'invalid_argument', 'core-invalid'],
    [{ action: 'capture', devSessionId: 's', requestId: 'r', include: [{ kind: 'registers', names: ['pc'] }], maxPauseMs: 10 }, 'invalid_argument', 'pause-budget'],
    [{ action: 'capture', devSessionId: 's', requestId: 'r', include: [{ kind: 'registers', names: ['pc'] }], resume: 'always' }, 'invalid_argument', 'resume-policy-unsupported'],
    [{ action: 'capture', devSessionId: 's', requestId: 'r', include: [{ kind: 'registers', names: ['pc'] }], core: 1 }, 'unsupported', 'core-not-examined'],
    [{ action: 'halt', devSessionId: 's', requestId: 'r', core: 1 }, 'unsupported', 'core-not-examined'],
    [{ action: 'halt', devSessionId: 's', requestId: 'r', maxPauseMs: 1500 }, 'invalid_argument', 'unknown-argument'],
    [{ action: 'reset', devSessionId: 's', requestId: 'r', resetType: 'bogus' }, 'invalid_argument', 'reset-type-invalid'],
    [{ action: 'reset', devSessionId: 's', requestId: 'r', resetType: 'halt', type: 'run' }, 'invalid_argument', 'alias-conflict'],
    [{ action: 'step', devSessionId: 's', requestId: 'r', level: 'source' }, 'unsupported', 'source-level-step-requires-dwarf'],
    [{ action: 'breakpoint_set', devSessionId: 's', requestId: 'r', address: '0x42000000', type: 'sw' }, 'unsupported', 'software-breakpoint-not-allowed'],
    [{ action: 'breakpoint_set', devSessionId: 's', requestId: 'r', address: '0x42000000', length: 3 }, 'invalid_argument', 'breakpoint-length-invalid'],
    [{ action: 'watchpoint_set', devSessionId: 's', requestId: 'r', address: '0x3fc88001' }, 'invalid_argument', 'watchpoint-alignment'],
    [{ action: 'watchpoint_set', devSessionId: 's', requestId: 'r', address: '0x3fc88000', access: 'x' }, 'invalid_argument', 'watchpoint-access-invalid'],
    [{ action: 'plan', actionName: 'bogus' }, 'invalid_argument', 'action-name-invalid'],
    [{ action: 'plan', actionName: 'halt', include: [{ kind: 'registers', names: ['pc'] }] }, 'invalid_argument', 'include-not-applicable'],
  ];
  for (const [params, code, reason] of bad) {
    const result = await control(params);
    assert.equal(result.ok, false, JSON.stringify(params));
    assert.equal(result.error.code, code, `${JSON.stringify(params)} => ${JSON.stringify(result.error)}`);
    assert.equal(result.error.details?.reason, reason, `${JSON.stringify(params)}`);
  }
  // plan 默认 actionName=capture；include 被规范化并回显，不再静默忽略。
  const planDefault = await control({ action: 'plan' });
  assert.equal(planDefault.ok, true, JSON.stringify(planDefault));
  assert.equal(planDefault.value.actionName, 'capture');
  assert.equal(planDefault.value.include, null);
  const planInclude = await control({
    action: 'plan',
    actionName: 'capture',
    include: [{ kind: 'registers', names: ['pc'] }, { kind: 'memory', address: '0x3fc88000', length: 8 }, { kind: 'stack', depth: 4 }],
  });
  assert.equal(planInclude.ok, true, JSON.stringify(planInclude));
  assert.equal(planInclude.value.actionName, 'capture');
  assert.deepEqual(planInclude.value.include.registers, ['pc']);
  assert.equal(planInclude.value.include.memory.length, 1);
  assert.equal(planInclude.value.include.stackDepth, 4);
  assert.equal(planInclude.value.include.requiredItems, 3);
  // capabilities 与表同源。
  const capabilities = await debug('capabilities');
  assert.equal(capabilities.ok, true, JSON.stringify(capabilities));
  for (const [toolName, table] of Object.entries(DEBUG_FIVE_TOOL_ACTIONS)) {
    assert.deepEqual(capabilities.value.parameters[toolName], table, `capabilities.parameters.${toolName} 与单一同源表一致`);
  }
  for (const action of Object.keys(DEBUG_CONTROL_ACTIONS)) {
    const auth = DEBUG_CONTROL_ACTIONS[action].authorization;
    if (action === 'plan') assert.equal(auth, null);
    else {
      assert.equal('grantRef' in auth, false, 'no human grantRef dependency');
      assert.equal(typeof auth.grantAction, 'string');
      assert.equal(typeof auth.impact, 'string');
    }
  }
});

test('P1 schema: mutation red proof — divergent oneOf/table must be caught', () => {
  for (const toolName of DEBUG_TOOL_NAMES) {
    const tool = byName.get(toolName);
    const table = structuredClone(DEBUG_FIVE_TOOL_ACTIONS[toolName]);
    const firstAction = Object.keys(table)[0];
    table[firstAction].allowed.push('__mutated__');
    assert.ok(schemaTableMismatches(tool, table).some((item) => item.includes('mismatch') || item.includes('not allowed')),
      `${toolName} mutation must be caught`);
  }
  const mutatedTable = structuredClone(DEBUG_CONTROL_ACTIONS);
  mutatedTable.halt.allowed.push('maxPauseMs');
  assert.ok(schemaTableMismatches(controlTool, mutatedTable).some((item) => item.includes('halt branch properties mismatch')));

  const droppedAction = structuredClone(DEBUG_CONTROL_ACTIONS);
  delete droppedAction.watchpoint_remove;
  assert.ok(schemaTableMismatches(controlTool, droppedAction).some((item) => item.includes('oneOf branches')));

  const mutatedTool = structuredClone(controlTool);
  const haltBranch = mutatedTool.inputSchema.oneOf.find((item) => item.properties.action.const === 'halt');
  haltBranch.properties.maxPauseMs = true;
  assert.ok(schemaTableMismatches(mutatedTool, DEBUG_CONTROL_ACTIONS).some((item) => item.includes('halt branch properties mismatch')));

  const missingRequired = structuredClone(controlTool);
  const bpBranch = missingRequired.inputSchema.oneOf.find((item) => item.properties.action.const === 'breakpoint_set');
  bpBranch.required = bpBranch.required.filter((key) => key !== 'address');
  assert.ok(schemaTableMismatches(missingRequired, DEBUG_CONTROL_ACTIONS).some((item) => item.includes('breakpoint_set branch required mismatch')));

  const orphanProp = structuredClone(controlTool);
  orphanProp.inputSchema.properties.planId = { type: 'string' };
  assert.ok(schemaTableMismatches(orphanProp, DEBUG_CONTROL_ACTIONS).some((item) => item.includes('planId is not allowed')));
});

test('P1 schema: five-tool per-action consistency — tools/list ↔ tool validation ↔ backend ↔ table', async () => {
  const fiveSamples = {
    debug_session: {
      probes: { action: 'probes' },
      open: { action: 'open', requestId: 'r1', deviceRef: `esp32s3:${'AA'.repeat(6)}`, probeRef: `usb-jtag:${'AA'.repeat(6)}`, profileRef: 'esp32s3', elfRef: 'elf-1', onClose: 'leave' },
      launch: {
        action: 'launch', requestId: 'r1', deviceRef: `esp32s3:${'AA'.repeat(6)}`, probeRef: `usb-jtag:${'AA'.repeat(6)}`,
        profileRef: 'esp32s3', elfRef: 'elf-1', onClose: 'leave',
        flash: { backend: 'openocd-jtag', firmwarePath: 'fw.bin', offset: '0x10000', format: 'bin' },
      },
      attach: { action: 'attach', requestId: 'r1', deviceRef: `esp32s3:${'AA'.repeat(6)}`, probeRef: `usb-jtag:${'AA'.repeat(6)}`, profileRef: 'esp32s3', elfRef: 'elf-1', onClose: 'leave' },
      state: { action: 'state', devSessionId: 'sess-1', generation: 1, refresh: true },
      capabilities: { action: 'capabilities', devSessionId: 'sess-1', generation: 1 },
      close: { action: 'close', devSessionId: 'sess-1', generation: 1, reason: 'done' },
    },
    debug_inspect: {
      read: { action: 'read', snapshotId: 'snap-1', items: [{ kind: 'registers', names: ['pc'] }] },
    },
    debug_trace: {
      start: { action: 'start', requestId: 'r1', devSessionId: 'sess-1', generation: 1, source: 'serial_event', streamRef: 's1', durationMs: 30000, maxEvents: 64, filter: { contains: 'RX' } },
      status: { action: 'status', traceId: 't1' },
      read: { action: 'read', traceId: 't1', after: 0, limit: 16 },
      stop: { action: 'stop', traceId: 't1' },
    },
    debug_experiment: {
      plan: { action: 'plan', devSessionId: 'sess-1', generation: 1, trigger: { source: 'serial_event', streamRef: 's1', contains: 'RX' }, collect: [{ kind: 'event_interval_ms' }], compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 }, repeat: 2, timeoutMs: 30000 },
      start: { action: 'start', planId: 'p1', devSessionId: 'sess-1', generation: 1, requestId: 'r1' },
      status: { action: 'status', planId: 'p1', experimentId: 'e1' },
      result: { action: 'result', experimentId: 'e1', planId: 'p1' },
      cancel: { action: 'cancel', planId: 'p1', experimentId: 'e1' },
    },
  };

  for (const [toolName, samples] of Object.entries(fiveSamples)) {
    const tool = byName.get(toolName);
    const table = DEBUG_FIVE_TOOL_ACTIONS[toolName];
    assert.deepEqual(Object.keys(samples).sort(), Object.keys(table).sort(), `${toolName} action coverage`);
    for (const [action, valid] of Object.entries(samples)) {
      const args = { project: PROJECT, ...valid };
      // tools/list 逐 action oneOf 与参数表一致
      const branch = tool.inputSchema.oneOf.find((item) => item.properties.action.const === action);
      assert.ok(branch, `${toolName}.${action} missing oneOf branch`);
      assert.equal(branch.additionalProperties, false);
      // 工具层：全部合法参数必须过，未知参数与缺必填必须拒
      assert.equal(toolArgumentProblem(tool, args), null, `${toolName}.${action} valid rejected: ${toolArgumentProblem(tool, args)}`);
      assert.equal(debugFiveToolActionProblem(toolName, args), null, `${toolName}.${action} table helper rejected`);
      const unknown = { ...args, __foreign__: 1 };
      assert.match(toolArgumentProblem(tool, unknown) ?? '', /not supported|__foreign__/, `${toolName}.${action} unknown accepted`);
      for (const key of table[action].required) {
        const missing = { ...args };
        delete missing[key];
        assert.match(toolArgumentProblem(tool, missing) ?? '', /missing required argument|需要/, `${toolName}.${action} missing ${key} accepted`);
      }
    }
  }
  // 后端逐 action 分派与表同源：未知参数/缺必填在进入资源前拒
  const devices = createDeviceService({ now: () => T0 });
  const service = createDebugToolService({
    enabled: true, devices, env: {}, now: () => T0, grants: [], enumerateProbes: async () => [],
  });
  const ctx = {
    scope: { level: 'project', projectKey: PROJECT },
    identity: { actor: 'schema-test', kind: 'mcp' },
    client: { kind: 'mcp', pid: 1 },
  };
  const cases = [
    ['debug_session', 'open', { unknown: 1 }],
    ['debug_session', 'state', {}],
    ['debug_session', 'close', {}],
    ['debug_inspect', 'read', { items: [] }],
    ['debug_trace', 'status', {}],
    ['debug_experiment', 'plan', { devSessionId: 'sess-1' }],
  ];
  for (const [toolName, action, params] of cases) {
    const result = await service.command({
      ctx,
      action: DEBUG_TOOL_ACTIONS[toolName],
      params: { projectKey: PROJECT, action, ...params },
    });
    assert.equal(result.ok, false, `${toolName}.${action} should reject`);
    assert.equal(result.error.code, 'invalid_argument', `${toolName}.${action}: ${JSON.stringify(result.error)}`);
    assert.equal(result.error.details?.action, toolName, `${toolName}.${action} details.action: ${JSON.stringify(result.error)}`);
  }
  await service.dispose();
});
