import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as face from '../host/mcp-face.js';
import * as protocol from '../host/protocol.js';
import { SerialSession } from '../host/serial-session.js';
import { FLASH_PARAMETERS, FLASH_ACTION_VALUES } from '../host/flash-parameters.js';
import { PRESENCE_EVENT_TYPES, SERIAL_WAIT_EVENT_TYPES } from '../host/serial-event.js';
import { ClientRegistry } from '../host/client-registry.js';
import { createActionDispatcher } from '../host/actions.js';
import { createHostServer } from '../host/host-server.js';
import { failure } from '../host/operation-result.js';

/**
 * MCP 面（契约 §4.7、§9.1 第 8 条、§5.4.1「显式 project」、§1 serial_flash、§3 serial_wait）的
 * 唯一一份定义。
 *
 * 这里只认 `host/mcp-face.js` 导出的表与两个纯函数：工具面不认识会话，也不需要
 * 任何服务；代理与主机都把同一份表交出去。
 */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TOOL_NAMES = [
  'serial_status', 'serial_list', 'serial_open', 'serial_write', 'serial_read', 'serial_close',
  'ssh_open', 'ssh_exec', 'ssh_close', 'serial_flash', 'serial_wait', 'serial_raw_read',
  'debug_session', 'debug_inspect', 'debug_control', 'debug_trace', 'debug_experiment',
];

const TOOL_ACTIONS = {
  serial_status: protocol.ACTION_NAMES.HOST[0], // host.status
  serial_list: protocol.ACTION_NAMES.SESSIONS[0], // sessions.list
  serial_open: protocol.ACTION_NAMES.SERIAL[0], // serial.open
  serial_write: protocol.ACTION_NAMES.SERIAL[1], // serial.write
  serial_read: protocol.ACTION_NAMES.SERIAL[2], // serial.read
  serial_close: protocol.ACTION_NAMES.SESSIONS[4], // sessions.close
  ssh_open: protocol.ACTION_NAMES.SSH[0], // ssh.open
  ssh_exec: protocol.ACTION_NAMES.SSH[2], // ssh.exec
  ssh_close: protocol.ACTION_NAMES.SESSIONS[4], // sessions.close
  serial_flash: protocol.ACTION_NAMES.SERIAL[4], // serial.flash
  serial_wait: protocol.ACTION_NAMES.SERIAL[5], // serial.wait
  serial_raw_read: protocol.ACTION_NAMES.SERIAL[6], // serial.raw.read
  debug_session: 'debug.session',
  debug_inspect: 'debug.inspect',
  debug_control: 'debug.control',
  debug_trace: 'debug.trace',
  debug_experiment: 'debug.experiment',
};

/** §4.7 表 1–9 加 v3 的 serial_flash / serial_wait；所有工具显式 `project` 排第一。 */
const TOOL_PARAMETERS = {
  serial_status: ['project', 'deviceId', 'stableId', 'stableIds', 'from', 'to', 'sinceSeq', 'sinceCursor'],
  serial_list: ['project'],
  serial_open: ['project', 'port', 'baudRate', 'dataBits', 'stopBits', 'parity', 'name', 'stableId'],
  serial_write: ['project', 'devSessionId', 'text'],
  serial_read: ['project', 'devSessionId', 'cursor', 'maxBytes', 'offsetBytes', 'maxLines', 'waitMs', 'include'],
  serial_close: ['project', 'devSessionId'],
  ssh_open: ['project', 'host', 'port', 'username', 'keyPath', 'name'],
  ssh_exec: ['project', 'devSessionId', 'command', 'timeoutMs'],
  ssh_close: ['project', 'devSessionId'],
  serial_flash: [
    'project', 'action', 'portPath', 'devSessionId', 'firmwarePath', 'offset', 'format', 'dryRun',
    'sha256', 'expectedSha256', 'expectedChip', 'baudRate', 'verify', 'timeoutMs', 'waitForDeviceMs',
    'resetAfter', 'bootLogMs', 'resetTimeoutMs', 'resumeTimeoutMs',
  ],
  serial_wait: ['project', 'devSessionId', 'event', 'afterCursor', 'timeoutMs', 'match'],
  serial_raw_read: ['project', 'devSessionId', 'byteOffset', 'maxBytes', 'mode'],
  debug_session: [
    'project', 'action', 'requestId', 'deviceRef', 'probeRef', 'profileRef', 'grantRef', 'elfRef',
    'devSessionId', 'generation', 'refresh', 'onClose', 'reason',
  ],
  debug_inspect: ['project', 'action', 'snapshotId', 'devSessionId', 'generation', 'live', 'grantRef', 'runId', 'stopId', 'items'],
  debug_control: [
    'project', 'action', 'requestId', 'devSessionId', 'generation', 'runId', 'stopId', 'core', 'include',
    'resume', 'grantRef', 'cleanupGrantRef', 'maxPauseMs', 'maxItems', 'maxBytes', 'expectedState', 'actionName', 'address',
    'length', 'width', 'kind', 'type', 'resetType', 'level', 'stepLevel', 'access', 'handle',
  ],
  debug_trace: [
    'project', 'action', 'requestId', 'grantRef', 'devSessionId', 'generation', 'source', 'streamRef', 'filter',
    'durationMs', 'maxEvents', 'intervalMs', 'traceId', 'after', 'limit',
  ],
  debug_experiment: [
    'project', 'action', 'requestId', 'devSessionId', 'generation', 'planId', 'experimentId', 'trigger',
    'collect', 'compare', 'repeat', 'timeoutMs', 'onGap', 'grantRef',
  ],
};

const REQUIRED = {
  serial_status: ['project'],
  serial_list: ['project'],
  serial_open: ['project', 'baudRate'],
  serial_write: ['project', 'devSessionId', 'text'],
  serial_read: ['project', 'devSessionId'],
  serial_close: ['project', 'devSessionId'],
  ssh_open: ['project', 'host', 'username'],
  ssh_exec: ['project', 'devSessionId', 'command'],
  ssh_close: ['project', 'devSessionId'],
  serial_flash: ['project', 'action'],
  serial_wait: ['project', 'devSessionId'],
  serial_raw_read: ['project', 'devSessionId'],
  debug_session: ['project', 'action'],
  debug_inspect: ['project', 'action', 'items'],
  debug_control: ['project', 'action'],
  debug_trace: ['project', 'action'],
  debug_experiment: ['project', 'action'],
};

const PROJECT = 'proj-A';

const byName = () => new Map(face.TOOLS.map((tool) => [tool.name, tool]));

test('tools: exactly 17 names in v3 + v2.0 debug order', () => {
  assert.equal(face.TOOLS.length, 17);
  assert.deepEqual(face.TOOLS.map((tool) => tool.name), TOOL_NAMES);
  assert.deepEqual([...face.TOOL_NAMES], TOOL_NAMES);
  assert.ok(Object.isFrozen(face.TOOLS));
  for (const tool of face.TOOLS) assert.equal(tool.inputSchema.type, 'object');
});

test('tools: required arrays and enums are identical to the frozen contract for all 17', () => {
  const tools = byName();
  for (const name of TOOL_NAMES) {
    const tool = tools.get(name);
    assert.deepEqual(tool.inputSchema.required, REQUIRED[name], `${name} required`);
    assert.deepEqual(Object.keys(tool.inputSchema.properties), TOOL_PARAMETERS[name], `${name} properties`);
    for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(typeof property.type === 'string'
        || (Array.isArray(property.type) && property.type.every((entry) => typeof entry === 'string')),
      `${name}.${key} must declare a type`);
    }
    // 显式 project 必须是属性与 required 的第一项，所有 17 个工具一致。
    assert.equal(Object.keys(tool.inputSchema.properties)[0], 'project', `${name} project must be first property`);
    assert.equal(tool.inputSchema.required[0], 'project', `${name} project must be first required`);
  }
  const serial = tools.get('serial_open').inputSchema.properties;
  assert.deepEqual(serial.dataBits.enum, [5, 6, 7, 8]);
  assert.deepEqual(serial.stopBits.enum, [1, 2]);
  assert.deepEqual(serial.parity.enum, ['none', 'even', 'odd', 'mark', 'space']);
  assert.deepEqual(tools.get('serial_flash').inputSchema.properties.action.enum, [...FLASH_ACTION_VALUES]);
  assert.deepEqual(tools.get('serial_flash').inputSchema.properties.format.enum, ['auto', 'bin', 'elf']);
  assert.deepEqual(tools.get('serial_flash').inputSchema.properties.resetAfter.type, ['boolean', 'string']);
  assert.deepEqual(tools.get('serial_flash').inputSchema.properties.resetAfter.enum, [false, 'hard']);
  assert.deepEqual(tools.get('serial_wait').inputSchema.properties.event.enum, [...SERIAL_WAIT_EVENT_TYPES]);
  assert.equal(tools.get('serial_wait').inputSchema.properties.event.default, 'online');
  // 枚举只在冻结的这几处出现：不许多出第二个枚举。
  const enums = [];
  for (const tool of face.TOOLS) {
    for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
      if (Object.hasOwn(property, 'enum')) enums.push(`${tool.name}.${key}`);
    }
  }
  assert.deepEqual(enums, [
    'serial_open.dataBits', 'serial_open.stopBits', 'serial_open.parity',
    'serial_read.include', 'serial_flash.action', 'serial_flash.format', 'serial_flash.resetAfter',
    'serial_wait.event', 'serial_raw_read.mode',
    'debug_session.action', 'debug_session.onClose', 'debug_inspect.action', 'debug_control.action',
    'debug_control.actionName', 'debug_control.stepLevel', 'debug_trace.action',
    'debug_experiment.action',
  ]);
});

test('schema: withProject puts project first without mutating the source schema', () => {
  const base = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };
  const wrapped = face.withProject(base);
  assert.deepEqual(Object.keys(wrapped.properties), ['project', 'a']);
  assert.deepEqual(wrapped.required, ['project', 'a']);
  assert.deepEqual(Object.keys(base.properties), ['a'], 'withProject must not mutate its input');
  assert.deepEqual(base.required, ['a']);

  // serial_flash 的 schema 来自 withProject(FLASH_PARAMETERS)，但参数级 description 在
  // 导出时被剥掉以守住 18 KB；参数名/类型/必填/枚举仍逐项相等，共享的 L0 表本身不被改动。
  const flash = byName().get('serial_flash');
  const expectedFlash = face.withProject(FLASH_PARAMETERS);
  assert.deepEqual(Object.keys(flash.inputSchema.properties), Object.keys(expectedFlash.properties));
  assert.deepEqual(flash.inputSchema.required, expectedFlash.required);
  for (const [key, property] of Object.entries(expectedFlash.properties)) {
    const actual = flash.inputSchema.properties[key];
    assert.deepEqual(actual.type, property.type, key);
    assert.deepEqual(actual.enum, property.enum, key);
    assert.equal(actual.default, property.default, key);
    assert.equal(actual.minimum, property.minimum, key);
  }
  assert.deepEqual(
    Object.keys(FLASH_PARAMETERS.properties),
    Object.keys(expectedFlash.properties).filter((key) => key !== 'project'),
    'FLASH_PARAMETERS 未被改写',
  );
  assert.equal(flash.inputSchema.additionalProperties, false);
  assert.ok(!Object.hasOwn(FLASH_PARAMETERS.properties, 'project'), 'FLASH_PARAMETERS 保持 L0 原样');
  assert.deepEqual(FLASH_PARAMETERS.required, ['action']);
  assert.deepEqual(
    flash.inputSchema.oneOf,
    FLASH_PARAMETERS.oneOf,
    'serial_flash 的逐 action oneOf 原样随 schema 输出',
  );
});

test('tools: serial_flash requires devSessionId per action (history optional)', () => {
  const tool = byName().get('serial_flash');
  const flash = (extra) => face.toolArgumentProblem(tool, { project: PROJECT, ...extra });
  for (const action of ['probe', 'plan', 'flash', 'erase', 'reset']) {
    assert.equal(flash({ action }), 'missing required argument devSessionId', action);
    assert.equal(flash({ action, devSessionId: 's1' }), null, action);
    assert.equal(flash({ action, devSessionId: '   ' }), 'argument devSessionId must be a non-empty string', action);
    assert.equal(flash({ action: action, devSessionId: 42 }), 'argument devSessionId must be string', action);
  }
  assert.equal(flash({ action: 'history' }), null, 'history 可不带 devSessionId');
  assert.equal(flash({ action: 'history', devSessionId: 's1' }), null);
  assert.equal(flash({ action: 'history', devSessionId: '   ' }), 'argument devSessionId must be a non-empty string');
  // 逐 action 允许同一 action 的其他契约字段（oneOf 分支不封闭其他属性）。
  assert.equal(flash({
    action: 'plan', devSessionId: 's1', firmwarePath: 'f.bin', offset: '0x10000', format: 'bin', expectedChip: 'esp32s3',
  }), null);
});

test('tools: explicit project is required and validated on every tool', () => {
  const tools = byName();
  for (const tool of face.TOOLS) {
    assert.equal(face.toolArgumentProblem(tool, {}), 'missing required argument project', `${tool.name} missing project`);
    assert.equal(
      face.toolArgumentProblem(tool, { project: '   ' }),
      'project: projectKey must be a non-empty string',
      `${tool.name} blank project`,
    );
    assert.equal(
      face.toolArgumentProblem(tool, { project: 42 }),
      'project: projectKey must be a non-empty string',
      `${tool.name} non-string project`,
    );
    assert.equal(
      face.toolArgumentProblem(tool, { project: '__proto__' }),
      'project: projectKey is not allowed',
      `${tool.name} reserved project`,
    );
    assert.equal(
      face.toolArgumentProblem(tool, { project: 'uncategorized' }),
      'project: projectKey is not allowed',
      `${tool.name} uncategorized project`,
    );
    assert.equal(
      face.toolArgumentProblem(tool, { project: '  uncategorized  ' }),
      'project: projectKey is not allowed',
      `${tool.name} padded uncategorized project`,
    );
    assert.equal(
      face.toolArgumentProblem(tool, { project: 'x'.repeat(513) }),
      'project: projectKey is too long',
      `${tool.name} overlong project`,
    );
  }
  // 逐字比较、不规范化：trim 后是什么就是什么。
  assert.equal(face.toolArgumentProblem(tools.get('serial_list'), { project: ' C:/work/demo ' }), null);
  assert.equal(face.toolArgumentProblem(tools.get('serial_list'), { project: 'C:\\work\\demo' }), null);
  assert.equal(face.toolArgumentProblem(tools.get('serial_list'), { project: 'constructor' }), 'project: projectKey is not allowed');
  assert.equal(face.toolArgumentProblem(tools.get('serial_list'), { project: 'prototype' }), 'project: projectKey is not allowed');
  // uncategorized 只按 trim 后逐字匹配；大小写不同是另一个项目键。
  assert.equal(face.toolArgumentProblem(tools.get('serial_list'), { project: 'UNCategorized' }), null);
  assert.equal(face.rpcRequest('serial_list', { project: ' UNCategorized ' }).params.projectKey, 'UNCategorized');
});

test('tools: serial_open exposes one persistent session with identity binding', () => {
  const tool = byName().get('serial_open');
  const props = tool.inputSchema.properties;
  assert.equal(props.stableId.type, 'string');
  assert.ok(!tool.inputSchema.required.includes('stableId'));

  // 端口与稳定身份至少给一个，且没有第二个在线策略开关。
  assert.equal(face.toolArgumentProblem(tool, { project: PROJECT, baudRate: 115200 }), 'missing required argument port or stableId');
  assert.equal(
    face.toolArgumentProblem(tool, { project: PROJECT, baudRate: 115200, stableId: 'USB\\VID_303A&PID_1001\\X' }),
    null,
  );
  assert.equal(face.toolArgumentProblem(tool, { project: PROJECT, port: 'COM20', baudRate: 115200 }), null);
  assert.equal('presencePolicy' in props, false);

  // 两个字段原样进 serial.open 的参数（port → path 的改名照旧，project → projectKey）。
  const rpc = face.rpcRequest('serial_open', {
    project: PROJECT,
    port: 'COM20', baudRate: 115200, stableId: 'USB\\VID_303A&PID_1001\\X',
  });
  assert.equal(rpc.action, 'serial.open');
  assert.equal(rpc.params.projectKey, PROJECT);
  assert.ok(!Object.hasOwn(rpc.params, 'project'));
  assert.equal(rpc.params.path, 'COM20');
  assert.equal(rpc.params.stableId, 'USB\\VID_303A&PID_1001\\X');
});

test('tools: only serial_open and ssh_open gained an optional name', () => {
  const tools = byName();
  for (const name of ['serial_open', 'ssh_open']) {
    const tool = tools.get(name);
    assert.ok(Object.hasOwn(tool.inputSchema.properties, 'name'), `${name} must declare name`);
    assert.equal(tool.inputSchema.properties.name.type, 'string');
    assert.ok(!tool.inputSchema.required.includes('name'), `${name}.name must stay optional`);
    // 契约 JSON 里不许出现「新增」之外的任何键（additionalProperties:false 之类都没有）。
    assert.equal(tool.inputSchema.additionalProperties, undefined);
  }
  // 其余 9 个工具一个字段都不许多（serial_flash 只带冻结的 FLASH_PARAMETERS）。
  for (const name of TOOL_NAMES) {
    if (name === 'serial_open' || name === 'ssh_open') continue;
    assert.ok(!Object.hasOwn(tools.get(name).inputSchema.properties, 'name'), `${name} must not take name`);
  }
});

test('tools: serial_read maxLines must be a positive integer and stays optional', () => {
  const tool = byName().get('serial_read');
  assert.equal(tool.inputSchema.properties.maxLines.type, 'integer');
  assert.equal(tool.inputSchema.properties.maxLines.minimum, 1);
  assert.ok(!tool.inputSchema.required.includes('maxLines'));
  for (const bad of [0, -1]) {
    assert.equal(
      face.toolArgumentProblem(tool, { project: PROJECT, devSessionId: 's1', maxLines: bad }),
      'argument maxLines must be a positive integer',
      `maxLines ${JSON.stringify(bad)}`,
    );
  }
  // 非整数先被通用类型校验挡住（同样是工具层 invalid-arguments）。
  for (const bad of [1.5, '3']) {
    assert.equal(
      face.toolArgumentProblem(tool, { project: PROJECT, devSessionId: 's1', maxLines: bad }),
      'argument maxLines must be integer',
      `maxLines ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(face.toolArgumentProblem(tool, { project: PROJECT, devSessionId: 's1' }), null);
  assert.equal(face.toolArgumentProblem(tool, { project: PROJECT, devSessionId: 's1', maxLines: 1 }), null);
});

test('tools: serial_wait requires explicit devSessionId and validates enum/ranges', () => {
  const tool = byName().get('serial_wait');
  const wait = (extra) => face.toolArgumentProblem(tool, { project: PROJECT, ...extra });

  assert.equal(wait({}), 'missing required argument devSessionId');
  assert.equal(wait({ devSessionId: '   ' }), 'argument devSessionId must be a non-empty string');
  assert.equal(wait({ devSessionId: 's1' }), null);

  assert.match(wait({ devSessionId: 's1', event: 'gone' }) ?? '', /argument event must be one of/);
  for (const event of PRESENCE_EVENT_TYPES) assert.equal(wait({ devSessionId: 's1', event }), null, event);

  for (const bad of [-1]) {
    assert.equal(
      wait({ devSessionId: 's1', afterCursor: bad }),
      'argument afterCursor must be a non-negative integer',
      `afterCursor ${JSON.stringify(bad)}`,
    );
  }
  for (const bad of [1.5, '0']) {
    assert.equal(
      wait({ devSessionId: 's1', afterCursor: bad }),
      'argument afterCursor must be integer',
      `afterCursor ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(wait({ devSessionId: 's1', afterCursor: 0 }), null);
  assert.equal(wait({ devSessionId: 's1', afterCursor: 12 }), null);

  for (const bad of [0, 60001]) {
    assert.equal(
      wait({ devSessionId: 's1', timeoutMs: bad }),
      'argument timeoutMs must be an integer between 1 and 60000',
      `timeoutMs ${JSON.stringify(bad)}`,
    );
  }
  assert.equal(
    wait({ devSessionId: 's1', timeoutMs: 1.5 }),
    'argument timeoutMs must be integer',
    'timeoutMs non-integer is rejected by the base type check',
  );
  assert.equal(
    wait({ devSessionId: 's1', timeoutMs: '30000' }),
    'argument timeoutMs must be integer',
    'timeoutMs string is rejected by the base type check',
  );
  assert.equal(wait({ devSessionId: 's1', timeoutMs: 1 }), null);
  assert.equal(wait({ devSessionId: 's1', timeoutMs: 60000 }), null);
  // 缺 project 先报 project。
  assert.equal(face.toolArgumentProblem(tool, { devSessionId: 's1' }), 'missing required argument project');
});

test('tools: serial_read.include and serial_raw_read.mode enums keep the old defaults', () => {
  const read = byName().get('serial_read');
  assert.deepEqual(read.inputSchema.properties.include.enum, ['text', 'events', 'both']);
  assert.equal(read.inputSchema.properties.include.default, 'both');
  assert.ok(!read.inputSchema.required.includes('include'), 'include 必须可选（缺省 both 就是旧行为）');
  assert.equal(face.toolArgumentProblem(read, { project: PROJECT, devSessionId: 's1' }), null, '缺省 both');
  for (const include of ['text', 'events', 'both']) {
    assert.equal(face.toolArgumentProblem(read, { project: PROJECT, devSessionId: 's1', include }), null, include);
  }
  assert.equal(
    face.toolArgumentProblem(read, { project: PROJECT, devSessionId: 's1', include: 'none' }),
    'argument include must be one of text, events, both',
  );
  assert.equal(
    face.toolArgumentProblem(read, { project: PROJECT, devSessionId: 's1', include: 1 }),
    'argument include must be string',
    '非字符串先被通用类型校验挡住',
  );

  const raw = byName().get('serial_raw_read');
  assert.deepEqual(raw.inputSchema.properties.mode.enum, ['base64', 'file']);
  assert.equal(raw.inputSchema.properties.mode.default, 'base64');
  assert.ok(!raw.inputSchema.required.includes('mode'), 'mode 必须可选（缺省 base64 不回宿主路径）');
  assert.equal(face.toolArgumentProblem(raw, { project: PROJECT, devSessionId: 's1' }), null, '缺省 base64');
  for (const mode of ['base64', 'file']) {
    assert.equal(face.toolArgumentProblem(raw, { project: PROJECT, devSessionId: 's1', mode }), null, mode);
  }
  assert.equal(
    face.toolArgumentProblem(raw, { project: PROJECT, devSessionId: 's1', mode: 'paths' }),
    'argument mode must be one of base64, file',
  );
  assert.equal(
    face.toolArgumentProblem(raw, { project: PROJECT, devSessionId: 's1', mode: true }),
    'argument mode must be string',
    '非字符串先被通用类型校验挡住',
  );

  // /rpc 参数同名透传：新参数不改变 project → projectKey 的映射，也不新增身份字段。
  assert.deepEqual(face.rpcRequest('serial_read', { project: PROJECT, devSessionId: 's1', include: 'events' }), {
    action: protocol.ACTION_NAMES.SERIAL[2],
    params: { projectKey: PROJECT, devSessionId: 's1', include: 'events' },
  });
  assert.deepEqual(face.rpcRequest('serial_raw_read', { project: PROJECT, devSessionId: 's1', mode: 'file' }), {
    action: protocol.ACTION_NAMES.SERIAL[6],
    params: { projectKey: PROJECT, devSessionId: 's1', mode: 'file' },
  });
});

test('tools: the v0 limitation paragraph is gone from every description', () => {
  const banned = [
    /v0 limitation/i,
    /cli\/invalid-action/,
    /no ssh-exec action yet/i,
    /8-N-1/,
    /never starts the desktop/i,
    /not yet/i,
    /cannot (?:return|run)/i,
    /known limitation/i,
  ];
  for (const tool of face.TOOLS) {
    for (const pattern of banned) {
      assert.doesNotMatch(tool.description, pattern, `${tool.name} still carries v0 limitation text ${pattern}`);
    }
    const properties = Object.values(tool.inputSchema.properties);
    for (const property of properties) {
      for (const pattern of banned) assert.doesNotMatch(property.description ?? '', pattern, `${tool.name} property`);
    }
    assert.match(tool.description, /Example/, `${tool.name} must keep its usage example`);
  }
  // v2 的口径要写出来：serial_open 的 warnings 恒空、参数真正生效。
  const tools = byName();
  assert.match(tools.get('serial_open').description, /warnings/);
  assert.match(tools.get('serial_open').description, /name/);
  assert.match(tools.get('ssh_open').description, /name/);
  assert.match(tools.get('ssh_exec').description, /stdout/);
  assert.match(tools.get('ssh_exec').description, /stderr/);

  // v3 口径：serial_flash 覆盖烧录入口、raw .bin、verify、复位、共享会话挂起/恢复；
  // serial_read 写明 events 与 maxLines；serial_wait 写明 presence 事件与 afterCursor 游标空间。
  const flash = tools.get('serial_flash').description;
  assert.match(flash, /BIN\/ELF/);
  assert.match(flash, /probe\/plan\/flash\/erase\/reset\/history/);
  assert.match(flash, /sha256/);
  assert.match(flash, /partition table/);
  assert.match(flash, /offset rejected/);
  assert.match(flash, /four-axis/);
  assert.match(flash, /executed/);
  assert.match(flash, /verification/);
  assert.match(flash, /sessionRecovery/);
  assert.match(flash, /no auto-retry/);
  assert.doesNotMatch(flash, /raw \.bin only|COM19|no separate reset option/i);
  const read = tools.get('serial_read').description;
  assert.match(read, /events/);
  assert.match(read, /maxLines/);
  assert.match(read, /include/);
  assert.match(tools.get('serial_raw_read').description, /mode:"file"/);
  assert.match(tools.get('serial_raw_read').description, /local agent/i);
  const waitDesc = tools.get('serial_wait').description;
  assert.match(waitDesc, /presence/);
  assert.match(waitDesc, /never creates/i);
  assert.match(waitDesc, /event\.cursor/);
  assert.match(waitDesc, /serial_read\.nextCursor/);
  // MCP 面没有 serial_session 入口：等一个可能尚无会话的设备必须走
  // serial_open(stableId) → serial_wait 两步。
  assert.doesNotMatch(waitDesc, /serial_session/);
  assert.match(waitDesc, /serial_open/);
  assert.match(waitDesc, /recover automatically/);
  assert.match(waitDesc, /status:"current"/);
  assert.match(waitDesc, /observedAt/);
  assert.match(waitDesc, /never the call time/);
});

test('tools: description budget stays compressed (≤1200 chars each, TOOLS JSON ≤18KB)', () => {
  // 防反弹：每个接入的 agent 会话都要为 tools/list 付一次上下文成本。阈值按本卡压缩后的
  // 实测量（最长 887 字符、JSON 11791 字节）留余量；长流程与完整字段在 docs/MCP-TOOLS.md。
  // 工具名集合与 required 的契约断言由上面的「exactly 12 names」和「required arrays」两条复用，不在这里重复。
  const over = face.TOOLS.filter((tool) => tool.description.length > 1200);
  assert.deepEqual(
    over.map((tool) => `${tool.name}:${tool.description.length}`),
    [],
    '每个工具描述必须 ≤1200 字符',
  );
  for (const tool of face.TOOLS) {
    assert.ok(tool.description.trim().length > 0, `${tool.name} 必须有描述`);
  }
  const bytes = Buffer.byteLength(JSON.stringify(face.TOOLS));
  assert.ok(bytes <= 18 * 1024, `tools/list 的 JSON 为 ${bytes} 字节，超过 18KB 预算`);
});

test('map: each tool maps to the frozen host action', () => {
  const expected = {
    serial_status: 'host.status',
    serial_list: 'sessions.list',
    serial_open: 'serial.open',
    serial_write: 'serial.write',
    serial_read: 'serial.read',
    serial_close: 'sessions.close',
    ssh_open: 'ssh.open',
    ssh_exec: 'ssh.exec',
    ssh_close: 'sessions.close',
    serial_flash: 'serial.flash',
    serial_wait: 'serial.wait',
    serial_raw_read: 'serial.raw.read',
    debug_session: 'debug.session',
    debug_inspect: 'debug.inspect',
    debug_control: 'debug.control',
    debug_trace: 'debug.trace',
    debug_experiment: 'debug.experiment',
  };
  assert.deepEqual({ ...face.TOOL_ACTIONS }, expected);
  assert.deepEqual({ ...TOOL_ACTIONS }, expected);
  assert.deepEqual(Object.keys(face.TOOL_ACTIONS), TOOL_NAMES);
  // 既有 12 个动作名来自 host/protocol.js；五个 debug 动作是 v2.0 独立的 debug.* 表，
  // 不占 41 个公开动作，也不存在第六个万能入口。
  for (const [name, action] of Object.entries(face.TOOL_ACTIONS)) {
    if (name.startsWith('debug_')) {
      assert.match(action, /^debug\./);
      assert.equal(protocol.ACTION_LIST.includes(action), false, `${name} 不得挤进 41 个公开动作`);
    } else {
      assert.ok(protocol.ACTION_LIST.includes(action), `${name} → ${action} is not a frozen action`);
    }
  }
  assert.equal(face.TOOL_ACTIONS.serial_flash, protocol.ACTION_NAMES.SERIAL[4]);
  assert.equal(face.TOOL_ACTIONS.serial_wait, protocol.ACTION_NAMES.SERIAL[5]);
  assert.equal(face.TOOL_ACTIONS.serial_raw_read, protocol.ACTION_NAMES.SERIAL[6]);
  assert.equal(protocol.ACTION_NAMES.SERIAL.length, 7);
});

test('errors: mapping table is exact', () => {
  assert.equal(face.mcpErrorCode('host/start-failed'), 'host-launch-failed');
  assert.equal(face.mcpErrorCode('host/start-timeout'), 'host-launch-failed');
  assert.equal(face.mcpErrorCode('host/unauthorized'), 'host-unauthorized');
  for (const code of [
    'host/not-running',
    'host/shutting-down',
    'session/not-found',
    'session/validation-failed',
    'session/scope-required',
    'ssh/auth-failed',
    'serial/timeout',
    'device/busy',
    'logs/read-failed',
    'tool/invalid-arguments',
  ]) {
    assert.equal(face.mcpErrorCode(code), code, `${code} must pass through`);
  }
  assert.equal(face.mcpErrorCode(undefined), undefined);
  // details 原样带过去，只在码被换掉时一并换。
  const mapped = face.mcpError({ code: 'host/start-timeout', message: 'timed out', details: { reason: 'timeout' } });
  assert.deepEqual(mapped, { code: 'host-launch-failed', message: 'timed out', details: { reason: 'timeout' } });
  assert.deepEqual(face.mcpError({ code: 'session/not-found', message: 'gone' }), { code: 'session/not-found', message: 'gone' });
});

test('errors: host-launch-failed never leaks to /rpc and host/start-failed never leaks to MCP', () => {
  const hostCodes = ['host/start-failed', 'host/start-timeout', 'host/unauthorized', 'host/not-running', 'ssh/auth-failed'];
  for (const code of hostCodes) {
    const body = face.mcpResult({ ok: false, error: { code, message: 'x' } });
    assert.equal(body.isError, true, code);
    const payload = JSON.parse(body.content[0].text);
    assert.doesNotMatch(payload.error.code, /^host\/start-failed$|^host\/start-timeout$/);
  }
  // 两个方向各一段：MCP 结果里没有主机面的拉起着码，/rpc 请求与错误体里没有 MCP 面的码。
  const rpc = face.rpcRequest('serial_open', { project: PROJECT, port: 'COM3', baudRate: 115200 });
  assert.equal(rpc.action, 'serial.open');
  assert.doesNotMatch(JSON.stringify(rpc), /host-launch-failed/);
  const rpcError = face.rpcError({ ok: false, error: { code: 'host/start-failed', message: 'exit 3' } });
  assert.equal(rpcError.code, 'host/start-failed');
  assert.doesNotMatch(JSON.stringify(rpcError), /host-launch-failed/);
});

test('tools: serial_flash / serial_wait / serial_raw_read are the v3 additions in order', () => {
  assert.equal(face.TOOLS.length, 17, 'MCP 面 17 个工具（12 旧 + v2.0 五工具）');
  assert.equal(face.TOOL_NAMES.length, 17);
  assert.deepEqual([...face.TOOL_NAMES], TOOL_NAMES, '顺序：9 旧工具后追加 serial_flash、serial_wait，第二批追加 serial_raw_read');

  // ① 名字层面：唯一的烧录形态工具是 serial_flash；唯一的原始字节导出工具是 serial_raw_read。
  const flashing = /flash|firmware|esptool|burn/i;
  assert.deepEqual(face.TOOL_NAMES.filter((name) => flashing.test(name)), ['serial_flash']);
  const rawish = /raw|bytes|hex/i;
  assert.deepEqual(face.TOOL_NAMES.filter((name) => rawish.test(name)), ['serial_raw_read'], '原始字节导出只有 serial_raw_read');
  assert.ok(face.TOOL_NAMES.includes('serial_raw_read'));
  assert.ok(!face.TOOL_NAMES.includes('serial.raw.read'), '工具名不用动作名');

  // ② 动作层面：serial.flash / serial.wait / serial.raw.read 各自一一映射。
  const flashAction = protocol.ACTION_NAMES.SERIAL[4];
  const waitAction = protocol.ACTION_NAMES.SERIAL[5];
  const rawAction = protocol.ACTION_NAMES.SERIAL[6];
  assert.deepEqual(
    Object.entries(face.TOOL_ACTIONS).filter(([, action]) => action === flashAction).map(([name]) => name),
    ['serial_flash'],
  );
  assert.deepEqual(
    Object.entries(face.TOOL_ACTIONS).filter(([, action]) => action === waitAction).map(([name]) => name),
    ['serial_wait'],
  );
  assert.deepEqual(
    Object.entries(face.TOOL_ACTIONS).filter(([, action]) => action === rawAction).map(([name]) => name),
    ['serial_raw_read'],
  );
  assert.equal(protocol.ACTION_NAMES.SERIAL.length, 7, 'serial 动作 7 个（第二批追加 serial.raw.read）');
  assert.ok(protocol.ACTION_LIST.includes('serial.raw.read'));
  assert.deepEqual({ ...face.TOOL_ACTIONS }, TOOL_ACTIONS);

  // ③ 参数层面：烧录字段只出现在 serial_flash；参数 schema 不带内联原始字节字段。
  // `action` 是所有工具共有的动作词，不算烧录专属字段；这里只查烧录独有的四个。
  const flashFieldNames = ['portPath', 'firmwarePath', 'offset', 'expectedChip'];
  for (const tool of face.TOOLS) {
    for (const field of flashFieldNames) {
      const shouldHave = tool.name === 'serial_flash';
      assert.equal(Object.hasOwn(tool.inputSchema.properties, field), shouldHave, `${tool.name} flash field ${field}`);
    }
  }
  const rawFieldNames = ['raw', 'rawBytes', 'encoding', 'bytes', 'hex', 'base64'];
  for (const tool of face.TOOLS) {
    for (const field of rawFieldNames) {
      assert.ok(!Object.hasOwn(tool.inputSchema.properties, field), `${tool.name} 不许带内联原始字节字段 ${field}`);
    }
  }
  // 参数映射：serial_flash / serial_wait / serial_raw_read 的字段同名透传，project 映射为 projectKey。
  const flashRpc = face.rpcRequest('serial_flash', {
    project: PROJECT, action: 'plan', firmwarePath: 'C:\\build\\app.bin', offset: '0x10000', verify: false,
  });
  assert.deepEqual(flashRpc, {
    action: 'serial.flash',
    params: { projectKey: PROJECT, action: 'plan', firmwarePath: 'C:\\build\\app.bin', offset: '0x10000', verify: false },
  });
  const waitRpc = face.rpcRequest('serial_wait', {
    project: PROJECT, devSessionId: 'serial-1', event: 'offline', afterCursor: 3, timeoutMs: 1000,
  });
  assert.deepEqual(waitRpc, {
    action: 'serial.wait',
    params: { projectKey: PROJECT, devSessionId: 'serial-1', event: 'offline', afterCursor: 3, timeoutMs: 1000 },
  });
  const rawRpc = face.rpcRequest('serial_raw_read', {
    project: PROJECT, devSessionId: 'serial-1', byteOffset: 1024, maxBytes: 4096,
  });
  assert.deepEqual(rawRpc, {
    action: 'serial.raw.read',
    params: { projectKey: PROJECT, devSessionId: 'serial-1', byteOffset: 1024, maxBytes: 4096 },
  });
});

test('results: serial_open carries warnings and it is always empty', () => {
  const opened = face.mcpResult({ ok: true, value: { sessionId: 'serial-1', sessionType: 'serial', path: 'COM7', warnings: ['x'] } });
  const payload = JSON.parse(opened.content[0].text);
  assert.equal(opened.isError, undefined);
  assert.deepEqual(payload, { ok: true, sessionId: 'serial-1', sessionType: 'serial', path: 'COM7', warnings: [] });

  const plain = JSON.parse(face.mcpResult({ ok: true, value: { sessionId: 'serial-2' } }, 'serial_open').content[0].text);
  assert.deepEqual(plain.warnings, []);
  // 只有 serial_open 有这个字段。
  const listed = JSON.parse(face.mcpResult({ ok: true, value: { sessions: [] } }, 'serial_list').content[0].text);
  assert.ok(!Object.hasOwn(listed, 'warnings'));
});

test('results: serial_flash raw success envelope is expanded without a value wrapper', () => {
  const raw = {
    ok: true, action: 'plan', port: 'COM19', firmware: { path: 'app.bin', size: 3 }, verify: true,
  };
  const body = face.mcpResult(raw, 'serial_flash');
  assert.equal(body.isError, undefined);
  const payload = JSON.parse(body.content[0].text);
  assert.deepEqual(payload, raw);
  assert.ok(!Object.hasOwn(payload, 'value'), 'serial_flash 成功不包 value');
  assert.equal(payload.ok, true);

  // 没有 value 的 ok:true 只对 serial_flash 展开；其它工具仍按 {ok, ...value} 投影。
  const listed = JSON.parse(face.mcpResult({ ok: true, value: { sessions: [] } }, 'serial_list').content[0].text);
  assert.deepEqual(listed, { ok: true, sessions: [] });
  const nonFlash = JSON.parse(face.mcpResult(raw, 'serial_list').content[0].text);
  assert.deepEqual(nonFlash, { ok: true }, '非 serial_flash 不把裸结果展开');

  // 失败仍是 isError 信封，码与 details 走同一张映射表。
  const failed = face.mcpResult({
    ok: false, error: { code: 'session/validation-failed', message: 'bad plan', details: { reason: 'x' } },
  }, 'serial_flash');
  assert.equal(failed.isError, true);
  assert.deepEqual(JSON.parse(failed.content[0].text), {
    ok: false, error: { code: 'session/validation-failed', message: 'bad plan', details: { reason: 'x' } },
  });
});

test('init: serverInfo.version is 0.3.0, protocolVersion is still a date string, instructions mention the v3 changes', () => {
  assert.equal(face.SERVER_INFO.version, '0.3.0');
  assert.equal(face.SERVER_INFO.name, 'skylight');
  assert.deepEqual(face.initializeResult({ protocolVersion: '2024-11-05' }).protocolVersion, '2024-11-05');
  assert.deepEqual(face.initializeResult({ protocolVersion: '1999-01-01' }).protocolVersion, '2025-06-18');
  const init = face.initializeResult();
  assert.equal(init.serverInfo.version, '0.3.0');
  assert.match(init.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(typeof protocol.PROTOCOL_VERSION, 'number');
  assert.equal(protocol.PROTOCOL_VERSION, 3, 'P1：协议版本随 DevSession 模型升到 3，devSessionModelVersion=1');
  assert.equal(protocol.DEV_SESSION_MODEL_VERSION, 1);
  assert.deepEqual([...face.PROTOCOL_VERSIONS], [...protocol.MCP_PROTOCOL_VERSIONS]);
  assert.deepEqual(init.capabilities, { tools: { listChanged: false } });
  // §4.7 N2：agent 侧能看到的两条 v1 变更写进 instructions——serial_status 收窄到本项目、
  // ssh_exec 返回真实 stdout/exitCode。描述改了而 instructions 没改，agent 会按旧行为理解。
  assert.match(face.INSTRUCTIONS, /serial_status[^.]*own project/i, 'instructions 必须写明 serial_status 只返回本项目会话');
  assert.match(face.INSTRUCTIONS, /ssh_exec[^.]*stdout/i, 'instructions 必须写明 ssh_exec 返回真实 stdout');
  assert.match(face.INSTRUCTIONS, /exitCode/i, 'instructions 必须点名 exitCode');
  // v3：显式 project、serial_read events、serial_flash、serial_wait；第二批 serial_raw_read。
  assert.match(face.INSTRUCTIONS, /explicit project/i);
  assert.match(face.INSTRUCTIONS, /serial_read[^.]*events/i);
  assert.match(face.INSTRUCTIONS, /serial_flash[^.]*verify/i);
  assert.match(face.INSTRUCTIONS, /serial_wait[^.]*presence/i);
  assert.match(face.INSTRUCTIONS, /never creates/i);
  assert.match(face.INSTRUCTIONS, /serial_raw_read[^.]*base64/i, 'instructions 必须写明 serial_raw_read 返回 base64 原始字节');
  assert.match(face.INSTRUCTIONS, /serial_read[^.]*include/i, 'instructions 必须写明 serial_read 的 include');
  assert.match(face.INSTRUCTIONS, /mode:"file"/i, 'instructions 必须写明显式 mode:"file" 才回宿主路径');
});

/* ─────────────────────── 结果字段：会话投影穿过 MCP 面 ─────────────────────── */

/** 一条会话的投影（§3.1）：`sessionType` 说会话种类，`kind` 说芯片形态（K1/D3/D10）。 */
const SESSION_ROWS = Object.freeze([
  {
    id: 'serial-1', sessionType: 'serial', kind: 'native', name: 'COM3 #1', project: 'uncategorized',
    openedBy: 'agent', openedAt: 1, state: 'open', active: false, unread: false, presence: 'online',
    path: 'COM3', baudRate: 115200, dataBits: 8, parity: 'none', stopBits: 1, flow: 'none', rts: false, dtr: false,
  },
  {
    id: 'ssh-1', sessionType: 'ssh', kind: 'bridge', name: 'dev #1', project: 'uncategorized',
    openedBy: 'agent', openedAt: 1, state: 'open', active: false, unread: false, presence: 'online',
    host: 'dev.example', user: 'dev', port: 22,
  },
]);

/** M6/M9/M13：真分派器 + 只回答数据的会话桩（鉴权、参数校验、投影仍走动作层）。 */
function mcpHarness(services, { rootToken = HTTP_ROOT_TOKEN, project = PROJECT } = {}) {
  const clients = new ClientRegistry({ rootToken });
  const granted = clients.register({ kind: 'mcp', projectKey: project });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services });
  const call = (toolName, args = {}, token = granted.token) => dispatcher.dispatch(
    { ...face.rpcRequest(toolName, { project, ...args }), client: { kind: 'mcp' } },
    { token },
  );
  return { clients, granted, dispatcher, call, token: granted.token, rootToken };
}

const listOnly = () => ({
  listSessions: () => SESSION_ROWS.map((entry) => ({ ...entry })),
  activeSessions: { current: () => null },
});

test('results: entries carry sessionType and keep kind as the chip class', async () => {
  // D10：`serial_open`/`ssh_open`/`serial_status`/`serial_list` 的结果条目都新增
  // `sessionType`，而 D3 的 `kind`（芯片分类）原样保留——两个键并存，不互相顶替。
  const services = {
    sessions: {
      ...listOnly(),
      async open() { return { getInfo: () => ({ id: 'serial-1' }) }; },
    },
    ssh: { async open() { return { getInfo: () => ({ id: 'ssh-1' }) }; } },
  };
  const { call } = mcpHarness(services);

  // 列表类：`serial_status`（host.status）与 `serial_list`（sessions.list）的条目。
  for (const toolName of ['serial_status', 'serial_list']) {
    const result = await call(toolName);
    assert.equal(result.ok, true, `${toolName}: ${JSON.stringify(result.error)}`);
    const payload = JSON.parse(face.mcpResult(result, toolName).content[0].text);
    const serial = payload.sessions.find((entry) => entry.id === 'serial-1');
    const ssh = payload.sessions.find((entry) => entry.id === 'ssh-1');
    assert.equal(serial.sessionType, 'serial', `${toolName} 必须带会话种类 sessionType`);
    assert.equal(serial.kind, 'native', `${toolName} 的 kind 仍是芯片分类，不能被会话种类顶掉`);
    assert.equal(ssh.sessionType, 'ssh');
    assert.equal(ssh.kind, 'bridge', 'ssh 会话同样保留芯片分类 kind');
  }

  // 打开类：动作返回 `{session}`，投影同样来自 `listSessions`，两个键都在。
  for (const [toolName, args, expectedId] of [
    ['serial_open', { port: 'COM3', baudRate: 115200 }, 'serial-1'],
    ['ssh_open', { host: 'dev.example', username: 'dev' }, 'ssh-1'],
  ]) {
    const result = await call(toolName, args);
    assert.equal(result.ok, true, `${toolName}: ${JSON.stringify(result.error)}`);
    const payload = JSON.parse(face.mcpResult(result, toolName).content[0].text);
    const entry = payload.session;
    assert.equal(entry.id, expectedId);
    assert.ok(['serial', 'ssh'].includes(entry.sessionType), `${toolName} 结果条目必须带 sessionType`);
    assert.ok(['native', 'bridge', 'unknown'].includes(entry.kind), `${toolName} 结果条目必须保留芯片分类 kind`);
  }
});

/** serial_wait 立即命中的真实会话：只替换传输层，presence/状态机仍走 SerialSession。 */
class WaitTestTransport {
  async open() {}
  async write(data) { return { bytesWritten: data.length }; }
  async close() {}
  onData() { return () => {}; }
  onError() { return () => {}; }
  onClose() { return () => {}; }
  async setSignals() {}
}

test('results: serial_wait immediate hit flattens to status:current with observedAt and no event', async (t) => {
  const session = new SerialSession({ id: 'serial-1', path: 'COM19', baudRate: 115200, transport: new WaitTestTransport() });
  await session.open();
  t.after(() => session.close());
  const services = {
    sessions: {
      listSessions: () => [{
        id: 'serial-1', sessionType: 'serial', kind: 'native', name: 'COM19 #1', project: PROJECT,
        state: 'open', presence: 'online', path: 'COM19', baudRate: 115200,
      }],
      getSession: () => session,
    },
  };
  const { call } = mcpHarness(services);

  const before = Date.now();
  const result = await call('serial_wait', { devSessionId: 'serial-1', event: 'online' });
  const after = Date.now();
  assert.equal(result.ok, true, JSON.stringify(result.error));

  const body = face.mcpResult(result, 'serial_wait');
  assert.equal(body.isError, undefined, 'current 是成功结局，不是 isError');
  const payload = JSON.parse(body.content[0].text);
  const { observedAt, ...rest } = payload;
  const { connectedAt, onlineAt, firstByteAt, stateReason, stateMessage, ...sessionCore } = rest.session;
  for (const value of [connectedAt, onlineAt, firstByteAt]) {
    assert.equal(value === undefined || value === null || Number.isFinite(value), true);
  }
  assert.deepEqual({ ...rest, session: sessionCore }, {
    ok: true,
    status: 'current',
    elapsedMs: 0,
    state: 'connected',
    presence: 'online',
    session: { id: 'serial-1', path: 'COM19', state: 'open', presence: 'online' },
  });
  assert.equal(Object.hasOwn(payload, 'event'), false, 'current 不伪造迁移事件');
  assert.equal(Object.hasOwn(payload, 'timeout'), false);
  assert.match(observedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  const observed = Date.parse(observedAt);
  assert.equal(observed >= before && observed <= after, true, 'observedAt 是调用时的 Host 观测时刻');
});

test('errors: cli/* never appears in an MCP result', async () => {
  // D4：`cli/*` 只属于 CLI 桥；12 个工具都走主机动作，失败码只能是主机域码。
  assert.doesNotMatch(readFileSync(path.join(ROOT, 'host/mcp-face.js'), 'utf8'), /['"`]cli\//, '工具面不许出现 cli/* 字面量');
  const { call } = mcpHarness({}); // 服务全缺席：每个动作都会给出最直接的失败码
  const validArgs = {
    serial_status: {},
    serial_list: {},
    serial_open: { port: 'COM3', baudRate: 115200 },
    serial_write: { devSessionId: 's1', text: 'x' },
    serial_read: { devSessionId: 's1' },
    serial_close: { devSessionId: 's1' },
    ssh_open: { host: 'dev.example', username: 'dev' },
    ssh_exec: { devSessionId: 's1', command: 'ls' },
    ssh_close: { devSessionId: 's1' },
    serial_flash: { action: 'probe', devSessionId: 's1' },
    serial_wait: { devSessionId: 's1' },
    serial_raw_read: { devSessionId: 's1' },
  };
  for (const name of TOOL_NAMES) {
    const result = await call(name, validArgs[name]);
    if (result.ok === true) continue; // 只有不依赖服务的 serial_status 会成功
    const code = JSON.parse(face.mcpResult(result, name).content[0].text).error.code;
    assert.doesNotMatch(code, /^cli\//, `${name} 的 MCP 结果不许出现 CLI 桥的码，实得 ${code}`);
  }
});

const EXEC_SCREEN = Object.freeze({
  cols: 80, rows: 24, cursor: { x: 0, y: 0 }, altScreen: false, title: '',
  lines: ['ready $ '], lineCount: 1, totalLines: 1, truncated: false, truncatedRows: 0, truncatedChars: false,
});

/** ssh.exec 的会话桩：只给 execCommand 需要的通道与屏幕（不重演命令判定）。 */
const execSshSession = () => ({
  id: 'ssh-1',
  getState: () => 'connected',
  getInfo: () => ({ id: 'ssh-1', cols: 80, rows: 24, host: 'dev.example', user: 'dev', port: 22 }),
  getShellIntegrationState: () => null,
  getSnapshot: () => ({ lines: [{ text: 'ready $' }] }),
  getScreenSnapshot: async () => EXEC_SCREEN,
  subscribeOutput(handler) { queueMicrotask(() => handler({ type: 'output' })); return () => {}; },
  async write() { return { bytesWritten: 1 }; },
  getBlockedNotices: () => [],
  getBlockedNoticeSeq: () => 0,
});

test('results: ssh_exec returns stdout, stderr:\'\', exitCode, exitCodeKnown', async () => {
  // D6：ssh_exec 不再恒报 cli/invalid-action，返回真实四键（PTY 合并流：stderr 恒空）。
  const session = execSshSession();
  const services = {
    sessions: {
      listSessions: () => [{ ...SESSION_ROWS[1] }],
      getSshTerminalSession: () => session,
    },
    audit: { async recordBestEffort() {} },
  };
  const { dispatcher, token } = mcpHarness(services);
  const rpc = face.rpcRequest('ssh_exec', { project: PROJECT, devSessionId: 'ssh-1', command: 'uname -a' });
  const result = await dispatcher.dispatch(
    { action: rpc.action, params: { ...rpc.params, sentinel: false }, client: { kind: 'mcp' } },
    { token },
  );
  assert.equal(result.ok, true, `ssh_exec 必须成功：${JSON.stringify(result.error)}`);
  const payload = JSON.parse(face.mcpResult(result, 'ssh_exec').content[0].text);
  assert.equal(typeof payload.stdout, 'string', 'stdout 是命令区间的屏幕文本');
  assert.equal(payload.stderr, '', 'PTY 合并流：stderr 恒为空字符串');
  assert.ok(payload.exitCode === null || Number.isInteger(payload.exitCode), 'exitCode 是整数或 null');
  assert.equal(typeof payload.exitCodeKnown, 'boolean', 'exitCodeKnown 是布尔');
  assert.deepEqual(Object.keys(payload).sort(), ['completion', 'exitCode', 'exitCodeKnown', 'ok', 'screen', 'stderr', 'stdout']);
});

test('requests: project is explicit on every tool, identity fields never pass through', async () => {
  // §5.4.1：12 个工具都显式必填 project；projectKey/agent/scope 永不暴露为工具参数。
  for (const tool of face.TOOLS) {
    assert.ok(Object.hasOwn(tool.inputSchema.properties, 'project'), `${tool.name} 必须声明 project`);
    assert.ok(tool.inputSchema.required.includes('project'), `${tool.name} 必须必填 project`);
    for (const field of ['projectKey', 'agent', 'scope']) {
      assert.ok(
        !Object.hasOwn(tool.inputSchema.properties, field),
        `${tool.name} 不许把身份字段 ${field} 做成工具参数`,
      );
    }
  }
  // rpcRequest 把 project 映射为 params.projectKey（trim，逐字），并剥掉 projectKey/agent/scope。
  for (const name of TOOL_NAMES) {
    const rpc = face.rpcRequest(name, {
      project: '  C:/work/a  ',
      projectKey: 'C:/work/evil',
      agent: 'evil',
      scope: { level: 'global' },
    });
    assert.equal(rpc.params.projectKey, 'C:/work/a', `${name} project → projectKey`);
    assert.ok(!Object.hasOwn(rpc.params, 'project'), `${name} 不把 project 透传给 /rpc`);
    assert.ok(!Object.hasOwn(rpc.params, 'agent'));
    assert.ok(!Object.hasOwn(rpc.params, 'scope'));
    // 不传 project 时也不产生任何身份字段。
    const bare = face.rpcRequest(name);
    for (const field of ['project', 'projectKey', 'agent', 'scope']) {
      assert.ok(!Object.hasOwn(bare.params, field), `${name} bare rpc must not carry ${field}`);
    }
  }
  // 不规范化路径：反斜杠原样保留。
  assert.equal(face.rpcRequest('serial_list', { project: ' C:\\work\\a ' }).params.projectKey, 'C:\\work\\a');

  // 真分派器：项目级令牌 + 一致提示才放行；提示不一致/缺失/root token 都拒成 session/scope-required。
  const { dispatcher, token, rootToken } = mcpHarness({ sessions: listOnly() });
  const allowed = await dispatcher.dispatch(
    { action: face.TOOL_ACTIONS.serial_list, params: { projectKey: PROJECT }, client: { kind: 'mcp' } },
    { token },
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed.error));
  assert.equal(allowed.value.projectKey, PROJECT, '令牌绑定的项目才是权威');

  const mismatch = await dispatcher.dispatch(
    { action: face.TOOL_ACTIONS.serial_list, params: { projectKey: 'proj-B' }, client: { kind: 'mcp' } },
    { token },
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'session/scope-required', 'params 提示与令牌绑定不一致必须拒绝');

  const noHint = await dispatcher.dispatch(
    { action: face.TOOL_ACTIONS.serial_list, params: {}, client: { kind: 'mcp' } },
    { token },
  );
  assert.equal(noHint.ok, false);
  assert.equal(noHint.error.code, 'session/scope-required', 'mcp 调用必须有 params.projectKey 提示');

  const root = await dispatcher.dispatch(
    { action: face.TOOL_ACTIONS.serial_list, params: { projectKey: PROJECT }, client: { kind: 'mcp' } },
    { token: rootToken },
  );
  assert.equal(root.ok, false);
  assert.equal(root.error.code, 'session/scope-required', 'root token 不能当 mcp 调用令牌');
});

/* ─────────────────────────── 主机 `POST /mcp`（U21） ─────────────────────────── */

/** 43 字符 base64url 的假 root token（与 `app/announce.mjs` 生成的一致）。 */
const HTTP_ROOT_TOKEN = Buffer.from(Array.from({ length: 32 }, (_, index) => (index * 23 + 7) & 0xff)).toString('base64url');

/** 空会话服务：`serial_status` / `sessions.list` 不需要真设备。 */
const emptySessions = () => ({ listSessions: () => [], getSession: () => null, getState: () => null, getStats: () => null });

/** 真 HTTP 的 `/mcp`：注册表与分派器按生产形状装配，只有服务是空桩。
 *  返回 `{ url, dispatcher, token }`——U21 N1 的对照用例需要拿同一个分派器直接出参照载荷。
 *  token 是按 §5.4.3 注册出来的项目级令牌，`/mcp` 的 tools/call 必须带它。 */
async function startMcpHost(t, project = PROJECT) {
  const clients = new ClientRegistry({ rootToken: HTTP_ROOT_TOKEN });
  const granted = clients.register({ kind: 'mcp', projectKey: project });
  const dispatcher = createActionDispatcher({ clientRegistry: clients, services: { sessions: emptySessions() } });
  const host = createHostServer({ dispatcher, clientRegistry: clients });
  const port = await host.listen();
  t.after(() => host.close());
  return { url: `http://127.0.0.1:${port}${protocol.ENDPOINTS.MCP}`, dispatcher, token: granted.token };
}

/** 一次 `/mcp` 调用；`NO_TOKEN` 表示故意不带令牌（`undefined` 会触发默认参数）。 */
const NO_TOKEN = Symbol('no token');
function postMcp(url, message, token = HTTP_ROOT_TOKEN) {
  const suffix = token === NO_TOKEN ? '' : `?${protocol.TOKEN_QUERY}=${encodeURIComponent(token)}`;
  return fetch(`${url}${suffix}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof message === 'string' ? message : JSON.stringify(message),
  });
}

test('http: /mcp tools/list equals the proxy\'s', async (t) => {
  const { url } = await startMcpHost(t);
  const response = await postMcp(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.jsonrpc, '2.0');
  assert.equal(body.id, 1);
  // stdio 代理把 `face.TOOLS` 原样交出去；HTTP 这一份必须与它逐字相等（名字、必填、枚举一个不差）。
  assert.deepEqual(body.result.tools, face.TOOLS);
  assert.deepEqual(body.result.tools.map((tool) => tool.name), [...face.TOOL_NAMES]);
  assert.ok(body.result.tools.some((tool) => tool.name === 'serial_flash'), 'serial_flash 是 MCP 工具');
  assert.ok(body.result.tools.some((tool) => tool.name === 'serial_wait'), 'serial_wait 是 MCP 工具');
  assert.ok(body.result.tools.some((tool) => tool.name === 'serial_raw_read'), 'serial_raw_read 是 MCP 工具');
});

test('http: /mcp without a token answers host/unauthorized with HTTP 401, and so does a wrong token', async (t) => {
  const { url } = await startMcpHost(t);
  for (const token of [NO_TOKEN, 'x'.repeat(43)]) {
    const response = await postMcp(url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, token);
    assert.equal(response.status, 401);
    const body = await response.json();
    assert.equal(body.error.code, 'host/unauthorized');
    assert.ok(!JSON.stringify(body).includes(HTTP_ROOT_TOKEN), '令牌绝不出现在错误里');
  }
});

test('http: tools/call returns the same JSON-RPC error codes as stdio', async (t) => {
  const { url, token, dispatcher } = await startMcpHost(t);
  let dispatchCalls = 0;
  const realDispatch = dispatcher.dispatch.bind(dispatcher);
  dispatcher.dispatch = async (...args) => {
    dispatchCalls += 1;
    return realDispatch(...args);
  };

  // ① 协议错误：未知工具在 stdio 与 HTTP 都是 -32602（工具名不落适配层）。
  const unknownTool = await (await postMcp(url, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'serial_raw_export', arguments: {} },
  }, token)).json();
  assert.equal(unknownTool.error.code, -32602);

  // ② 工具参数错：两条路径都由工具层（mcp-face.toolArgumentProblem）出 `tool/invalid-arguments`，载荷逐字相等。
  // 第一条：缺显式 project。
  const args = { devSessionId: 'serial-1' };
  const tool = face.TOOLS.find((entry) => entry.name === 'serial_write');
  const problem = face.toolArgumentProblem(tool, args);
  assert.equal(problem, 'missing required argument project');
  const stdio = face.mcpResult(failure('tool/invalid-arguments', `${tool.name}: ${problem}`), tool.name);
  const http = await (await postMcp(url, {
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'serial_write', arguments: args },
  }, token)).json();
  assert.equal(http.result.isError, true);
  assert.deepEqual(JSON.parse(http.result.content[0].text), JSON.parse(stdio.content[0].text));
  assert.equal(JSON.parse(http.result.content[0].text).error.code, 'tool/invalid-arguments');

  // 第二条：带了 project 但缺 text；第三条：project 非法。
  for (const [id, badArgs, expectedProblem] of [
    [31, { project: PROJECT, devSessionId: 'serial-1' }, 'missing required argument text'],
    [32, { project: '   ', devSessionId: 'serial-1', text: 'x' }, 'project: projectKey must be a non-empty string'],
    [33, { project: 'uncategorized', devSessionId: 'serial-1', text: 'x' }, 'project: projectKey is not allowed'],
    [34, { project: '  uncategorized  ', devSessionId: 'serial-1', text: 'x' }, 'project: projectKey is not allowed'],
  ]) {
    const problemForCase = face.toolArgumentProblem(tool, badArgs);
    assert.equal(problemForCase, expectedProblem);
    const expected = face.mcpResult(failure('tool/invalid-arguments', `${tool.name}: ${problemForCase}`), tool.name);
    const answered = await (await postMcp(url, {
      jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'serial_write', arguments: badArgs },
    }, token)).json();
    assert.equal(answered.result.isError, true);
    assert.deepEqual(JSON.parse(answered.result.content[0].text), JSON.parse(expected.content[0].text));
  }
  assert.equal(dispatchCalls, 0, '工具参数错（含 uncategorized）不触碰主机动作层');

  // ③ 未知方法同 stdio：-32601（通知类方法不在此列，它们被静默吸收）。
  const unknownMethod = await (await postMcp(url, {
    jsonrpc: '2.0', id: 4, method: 'resources/list',
  })).json();
  assert.equal(unknownMethod.error.code, -32601);
});

test('http: tools/call runs through the host action dispatcher', async (t) => {
  const { url, token } = await startMcpHost(t);
  const response = await postMcp(url, {
    jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'serial_status', arguments: { project: PROJECT } },
  }, token);
  const body = await response.json();
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.ok, true, 'serial_status 走的是 host.status 动作，不是 /mcp 自己的实现');
  assert.deepEqual(payload.sessions, []);
  assert.equal(payload.host.protocol, protocol.PROTOCOL_VERSION);
  assert.equal(body.result.isError, undefined);

  // sessions.list 回显令牌绑定的项目键（host.status 保持 host/sessions 两键）。
  const listed = await (await postMcp(url, {
    jsonrpc: '2.0', id: 55, method: 'tools/call', params: { name: 'serial_list', arguments: { project: PROJECT } },
  }, token)).json();
  const listedPayload = JSON.parse(listed.result.content[0].text);
  assert.equal(listedPayload.ok, true);
  assert.equal(listedPayload.projectKey, PROJECT, '项目级令牌绑定的项目进入 sessions.list 结果');
});

test('http: tools/call requires a project-scoped token and matching explicit project', async (t) => {
  const { url, token } = await startMcpHost(t);
  // root token 虽然能过 HTTP 鉴权，但 mcp 调用必须项目级令牌 → session/scope-required。
  const withRoot = await (await postMcp(url, {
    jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'serial_status', arguments: { project: PROJECT } },
  })).json();
  assert.equal(withRoot.result.isError, true);
  assert.equal(JSON.parse(withRoot.result.content[0].text).error.code, 'session/scope-required');

  // 项目级令牌 + 不同项目（经 rpcRequest 映射成 projectKey 提示）→ 仍被主机拒。
  const mismatch = await (await postMcp(url, {
    jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'serial_status', arguments: { project: 'proj-B' } },
  }, token)).json();
  assert.equal(mismatch.result.isError, true);
  assert.equal(JSON.parse(mismatch.result.content[0].text).error.code, 'session/scope-required');

  // 项目级令牌 + 未传 project → 工具层直接拒，不落主机。
  const missing = await (await postMcp(url, {
    jsonrpc: '2.0', id: 53, method: 'tools/call', params: { name: 'serial_status', arguments: {} },
  }, token)).json();
  assert.equal(missing.result.isError, true);
  assert.equal(JSON.parse(missing.result.content[0].text).error.code, 'tool/invalid-arguments');
});

test('http: initialize answers with the mcp-face initializeResult', async (t) => {
  const { url } = await startMcpHost(t);
  const requested = '2024-11-05';
  const body = await (await postMcp(url, {
    jsonrpc: '2.0', id: 6, method: 'initialize', params: { protocolVersion: requested },
  })).json();
  assert.deepEqual(body.result, face.initializeResult({ protocolVersion: requested }));
  assert.equal(body.result.serverInfo.version, '0.3.0');
});

// U21 N1：主机域错误必须有常驻用例——`/mcp` 的载荷与 `face.mcpResult(dispatcher 结果)`
// 逐字相等，缺口才不会随重构漂移。`serial_write` 打不存在的会话是最低成本的主机域失败。
test('http: a host-domain error through /mcp is byte-identical to face.mcpResult of the dispatcher result', async (t) => {
  const { url, dispatcher, token } = await startMcpHost(t);
  const args = { project: PROJECT, devSessionId: 'serial-404', text: 'ping' };
  // 同一个分派器先走一遍参照路径：这就是 stdio 面将会拿到的载荷。
  const dispatchResult = await dispatcher.dispatch(
    { ...face.rpcRequest('serial_write', args), client: { kind: 'mcp' } },
    { token },
  );
  assert.equal(dispatchResult.ok, false, '空会话服务下 serial_write 必然失败，先自证参照物是失败结果');
  const stdio = face.mcpResult(dispatchResult, 'serial_write');

  const body = await (await postMcp(url, {
    jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'serial_write', arguments: args },
  }, token)).json();
  assert.equal(body.result.isError, true, '主机域错误也是 isError:true，不是 JSON-RPC error');
  assert.equal(body.result.content[0].text, stdio.content[0].text, '/mcp 与 stdio 参照载荷逐字相等');
  const payload = JSON.parse(body.result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error.code, dispatchResult.error.code, 'error.code 来自动作层，与分派器同源');
  assert.equal(typeof payload.error.code, 'string');
  assert.ok(payload.error.code.startsWith('session/'), `主机域错误码应在 session/ 域，实得 ${payload.error.code}`);
});
