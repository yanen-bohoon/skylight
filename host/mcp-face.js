/**
 * MCP 面：17 个工具（12 既有 + v2.0 五工具）的名字、参数 schema、`工具名 → 主机动作` 映射、结果与错误形状。
 *
 * 这是工具面唯一的一份定义（契约 §4.7、§9.1 第 8 条）：主机 `POST /mcp` 与 stdio
 * 代理都 import 这里，谁也不再抄第二份。L4，但只依赖 L0 的 `protocol.js`、
 * `operation-result.js`、`serial-open-options.js`、`flash-parameters.js`、
 * `project-scope.js`、`serial-event.js`——工具面不认识任何服务，也不认识会话。
 */
import {
  MCP_PROTOCOL_VERSIONS,
  MCP_SERVER_VERSION,
  ACTION_NAMES,
  SERIAL_READ_INCLUDE_VALUES,
} from './protocol.js';
import { failure } from './operation-result.js';
import { DEFAULT_BAUD_RATE, DATA_BITS_VALUES, PARITY_VALUES, STOP_BITS_VALUES } from './serial-open-options.js';
import { FLASH_PARAMETERS } from './flash-parameters.js';
import { mcpProjectKeyProblem } from './project-scope.js';
import { SERIAL_EVENT_SOURCE_VALUES, SERIAL_WAIT_EVENT_TYPES } from './serial-event.js';
import {
  DEBUG_ACTIONS,
  DEBUG_CONTROL_PLAN_ACTION_NAMES,
  DEBUG_FIVE_TOOL_ACTIONS,
  DEBUG_TOOL_ACTIONS,
  DEBUG_TOOL_NAMES,
  debugFiveToolActionProblem,
} from './debug-tools-contract.js';

// 代理与工具层共用同一份 MCP 项目键判据（不重抄规则；G2 允许 proxy 只 import mcp-face）。
export { mcpProjectKeyProblem };

/**
 * 串口 framing 枚举从 `serial-open-options.js` 取，不在这里再写一份数组。
 *
 * `parity` 只拼回 v0 的写法：MCP 面比串口词汇表多 `mark`/`space` 两个值，而这两个
 * 只会被 `serialport` 拒绝，不会让规则漂移；`dataBits`/`stopBits` 则与词汇表逐字相同。
 */
const PARITY_ENUM = [...PARITY_VALUES, 'mark', 'space'];

/** 所有工具共用的显式 `project` 参数（§5.4.1；Host 按逐字比较，不做路径规范化）。 */
const projectSchema = Object.freeze({
  type: 'string',
  description: 'Required literal project key.',
});

/**
 * 给工具 schema 加上必填的 `project`：属性放第一项，required 放第一项，其余原样保留。
 * 不改动传入的 schema（`FLASH_PARAMETERS` 是冻结共享对象）。
 */
export function withProject(schema) {
  return {
    ...schema,
    properties: { project: projectSchema, ...(schema?.properties ?? {}) },
    required: ['project', ...(schema?.required ?? [])],
  };
}

/**
 * 五工具逐 action `oneOf`：分支直接从 `DEBUG_FIVE_TOOL_ACTIONS`（debug_control 复用
 * `DEBUG_CONTROL_ACTIONS`）生成，与后端校验、capabilities、docs 同源。每分支
 * `const action` + 允许参数（true schema，类型/范围由顶层 properties 统一约束）+
 * `required`/`anyOf` + `additionalProperties:false`，「某参数只属于哪些 action」由
 * `tools/list` 自身说清（例如 `maxPauseMs` 只在 capture 分支允许）。
 */
function debugToolOneOf(toolName) {
  return Object.entries(DEBUG_FIVE_TOOL_ACTIONS[toolName]).map(([action, entry]) => {
    const properties = { project: true, action: { const: action } };
    for (const key of entry.allowed) properties[key] = true;
    const branch = { properties };
    if (entry.required.length > 0) branch.required = [...entry.required];
    if (entry.oneOfRequired.length > 0) {
      branch.anyOf = entry.oneOfRequired.map((group) => ({ required: [...group] }));
    }
    branch.additionalProperties = false;
    return branch;
  });
}

/** 工具名，顺序即 §4.7 表 1–9 后追加 serial_flash / serial_wait / serial_raw_read，也是 `tools/list` 交出去的顺序。 */
export const TOOL_NAMES = Object.freeze([
  'serial_status',
  'serial_list',
  'serial_open',
  'serial_write',
  'serial_read',
  'serial_close',
  'ssh_open',
  'ssh_exec',
  'ssh_close',
  'serial_flash',
  'serial_wait',
  'serial_raw_read',
  ...DEBUG_TOOL_NAMES,
]);

const devSessionIdSchema = Object.freeze({
  type: 'string',
  description: 'Explicit DevSession id.',
});

/** v2 唯一新增的参数：给会话起一个人看得懂的名字（可选，§4.7 D1）。 */
const nameSchema = Object.freeze({
  type: 'string',
  description: 'Optional display name.',
});

// 描述预算：每个工具 ≤900 字符（细节在 docs/MCP-TOOLS.md），第三方 agent 会话每次都要付这份上下文。
// serial_flash 的字段级契约仍在 L0 的 flash-parameters.js；这里只放面向 agent 的短描述，参数原样直传动作层。
const SERIAL_FLASH_DESCRIPTION = 'BIN/ELF flash; devSessionId; ELF layout/config (no offset); BIN sourceElf; '
  + 'executed/exitCode/sessionRecovery; no auto-retry.';

const SERIAL_WAIT_DESCRIPTION = 'Wait existing session presence; never creates one; afterCursor=event.cursor; '
  + 'event:"line"+match.contains; no serial_read cursor. Example: serial_wait({project:"d"}).';

/**
 * 工具表（契约冻结）：名字、参数名、必填、枚举与 v0 逐字一致；v3 所有工具显式必填 `project`，
 * 追加 serial_flash、serial_wait 与 v2.0 五工具。
 *
 * 参数级 `description` 在导出前统一剥掉：12 KB 预算按 `tools/list` 的全量序列化字节算，
 * 字段含义、长示例与动态能力放在 `docs/MCP-TOOLS.md` 与 `debug_session.capabilities`，
 * 参数名/类型/必填/枚举仍逐字保留。`FLASH_PARAMETERS` 是共享冻结对象，这里只读它。
 */
const debugItemProperties = Object.freeze({
  kind: { type: 'string', enum: ['registers', 'memory', 'stack', 'fault', 'variable', 'tasks'] },
  core: { type: 'integer', enum: [0, 1] },
  names: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string' } },
  address: { type: 'string' },
  length: { type: 'integer', minimum: 1, maximum: 256 },
  depth: { type: 'integer', minimum: 1, maximum: 16 },
  name: { type: 'string' },
  frame: { type: 'integer', minimum: 0, maximum: 16 },
});
const debugItemsSchema = (maxItems) => ({
  type: 'array',
  minItems: 1,
  maxItems,
  items: {
    type: 'object',
    required: ['kind'],
    properties: debugItemProperties,
  },
});
const debugTraceFilterSchema = {
  type: 'object',
  required: ['contains'],
  properties: {
    contains: { type: 'string', minLength: 1, maxLength: 128 },
  },
};
const debugExperimentTriggerSchema = {
  type: 'object',
  required: ['source', 'streamRef', 'contains'],
  properties: {
    source: { type: 'string', enum: ['serial_event'] },
    streamRef: { type: 'string', minLength: 1 },
    contains: { type: 'string', minLength: 1, maxLength: 128 },
    gapThresholdMs: { type: 'integer', minimum: 1, maximum: 600000 },
  },
};
const debugExperimentCollectSchema = {
  type: 'array',
  minItems: 1,
  maxItems: 24,
  items: {
    type: 'object',
    required: ['kind'],
    properties: {
      kind: { type: 'string', enum: ['event_interval_ms', 'capture', 'snapshot'] },
    },
  },
};
const debugExperimentCompareSchema = {
  type: 'object',
  required: ['metric', 'op', 'threshold'],
  properties: {
    metric: { type: 'string', enum: ['event_interval_ms'] },
    op: { type: 'string', enum: ['gt', 'gte', 'lt', 'lte', 'eq'] },
    threshold: { type: 'number' },
  },
};

const TOOL_DEFINITIONS = [
  {
    name: 'serial_status',
    description: 'Host status; read-only; cycles/flashes/firmware; no transport.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        deviceId: { type: 'string' },
        stableId: { type: 'string' },
        stableIds: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'string' } },
        from: { type: ['string', 'integer'] },
        to: { type: ['string', 'integer'] },
        sinceSeq: { type: 'integer', minimum: 0 },
        sinceCursor: { type: 'integer', minimum: 0 },
        verifyEvidence: { type: 'boolean' },
        expectedFirmwareSha256: { type: 'string', minLength: 64, maxLength: 64 },
      },
      required: [],
    }),
  },
  {
    name: 'serial_list',
    description: 'List sessions; groupByWorkspace groups channels.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        groupByWorkspace: { type: 'boolean' },
        devSessionId: { type: 'string', description: 'Persistent session id to list rounds for.' },
        cursor: { type: 'string', description: 'Opaque persistent page cursor.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Persistent page size.' },
      },
      required: [],
    }),
  },
  {
    name: 'serial_open',
    description: 'Open/reuse persistent session; name/stableId optional; warnings []; offline recovers. '
      + 'Example: serial_open({project:"d",port:"COM3",baudRate:' + DEFAULT_BAUD_RATE + '}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        port: { type: 'string' },
        baudRate: { type: 'integer' },
        dataBits: { type: 'integer', enum: [...DATA_BITS_VALUES], description: 'Default 8.' },
        stopBits: { type: 'integer', enum: [...STOP_BITS_VALUES], description: 'Default 1.' },
        parity: { type: 'string', enum: PARITY_ENUM, description: 'Default "none".' },
        name: nameSchema,
        stableId: {
          type: 'string',
          description: 'Stable device identity used for reuse and reconnect.',
        },
        workspaceDevSessionId: { type: 'string' },
        targetDeviceId: { type: 'string' },
      },
      // port 与 stableId 至少给一个，在 toolArgumentProblem 里判；
      // schema 的静态 required 只留 baudRate。
      required: ['baudRate'],
    }),
  },
  {
    name: 'serial_write',
    description: "Write text; CR/LF caller. Example: serial_write({project:\"d\",devSessionId:\"s\",text:\"x\"}).",
    inputSchema: withProject({
      type: 'object',
      properties: {
        devSessionId: devSessionIdSchema,
        text: { type: 'string' },
      },
      required: ['devSessionId', 'text'],
    }),
  },
  {
    name: 'serial_read',
    description: 'Read after cursor; nextCursor; include both|text|events; maxLines; offsetBytes archive EvidenceRef.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        devSessionId: devSessionIdSchema,
        cursor: { type: 'integer', description: 'Opaque nextCursor.' },
        maxBytes: {
          type: 'integer',
          description: 'Whole-line; default 8192, max 1048576.',
        },
        offsetBytes: {
          type: 'integer',
          minimum: 0,
          description: 'EvidenceRef archive offset in lines.ndjson.',
        },
        maxLines: {
          type: 'integer',
          minimum: 1,
          description: 'Optional, >0.',
        },
        waitMs: { type: 'integer', description: 'Default 0, max 30000.' },
        include: {
          type: 'string',
          enum: [...SERIAL_READ_INCLUDE_VALUES],
          default: 'both',
          description: '"both" (default) | "text" | "events".',
        },
        source: {
          type: 'string',
          enum: [...SERIAL_EVENT_SOURCE_VALUES],
          description: 'Only lines normalized to this source (device/human/agent/flash).',
        },
        roundId: { type: 'string', description: 'Persistent round id to lazy-load timeline.' },
        eventCursor: { type: 'string', description: 'Opaque round events page cursor.' },
        eventLimit: { type: 'integer', minimum: 1, maximum: 200, description: 'Round events page size.' },
      },
      required: ['devSessionId'],
    }),
  },
  {
    name: 'serial_close',
    description: 'Close serial session; devSessionId.',
    inputSchema: withProject({ type: 'object', properties: { devSessionId: devSessionIdSchema }, required: ['devSessionId'] }),
  },
  {
    name: 'ssh_open',
    description: 'Open SSH; name optional; profileId for managed credentials. Example: ssh_open({project:"d",host:"h",username:"root"}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer', description: 'Default 22.' },
        username: { type: 'string' },
        profileId: { type: 'string', description: 'Managed profile id; no key paths.' },
        name: nameSchema,
        workspaceDevSessionId: { type: 'string' },
        targetDeviceId: { type: 'string' },
      },
      required: ['host', 'username'],
    }),
  },
  {
    name: 'ssh_exec',
    description: 'Run command; stdout/stderr and exitCode. Example: ssh_exec({project:"d",devSessionId:"s",command:"uname"}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        devSessionId: devSessionIdSchema,
        command: { type: 'string' },
        timeoutMs: { type: 'integer', description: 'Optional, ms.' },
      },
      required: ['devSessionId', 'command'],
    }),
  },
  {
    name: 'ssh_close',
    description: 'Close SSH; devSessionId.',
    inputSchema: withProject({ type: 'object', properties: { devSessionId: devSessionIdSchema }, required: ['devSessionId'] }),
  },
  {
    name: 'serial_flash',
    description: SERIAL_FLASH_DESCRIPTION,
    inputSchema: withProject(FLASH_PARAMETERS),
  },
  {
    name: 'serial_wait',
    description: SERIAL_WAIT_DESCRIPTION,
    inputSchema: withProject({
      type: 'object',
      properties: {
        devSessionId: {
          type: 'string',
          description: 'Explicit DevSession id of the existing serial session.',
        },
        event: {
          type: 'string',
          enum: [...SERIAL_WAIT_EVENT_TYPES],
          default: 'online',
          description: 'Presence event or "line" keyword wait.',
        },
        afterCursor: {
          type: 'integer',
          minimum: 0,
          description: 'event.cursor, or line cursor for event "line".',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 60000,
          default: 30000,
          description: '1..60000; default 30000.',
        },
        match: {
          type: 'object',
          properties: {
            contains: { type: 'string', minLength: 1, maxLength: 128 },
          },
          required: ['contains'],
          description: 'Required for event "line": exact substring.',
        },
      },
      required: ['devSessionId'],
    }),
  },
  {
    name: 'serial_raw_read',
    description: 'Read raw RX bytes (base64) by offset; nextOffset until eof; no host paths. '
      + 'Example: serial_raw_read({project:"d"}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        devSessionId: devSessionIdSchema,
        byteOffset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'raw.bin file offset; use nextOffset.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1,
          maximum: 1048576,
          default: 65536,
          description: '1..1048576; default 65536.',
        },
      },
      required: ['devSessionId'],
    }),
  },
  {
    name: 'debug_session',
    description: 'Debug gate:SKYLIGHT_DEBUG_OPENOCD=1; token-auto; profileRef:esp32s3|stm32u5a5; elfRef.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...DEBUG_ACTIONS.debug_session] },
        requestId: { type: 'string' },
        deviceRef: { type: 'string' },
        probeRef: { type: 'string' },
        profileRef: { type: 'string', enum: ['esp32s3', 'stm32u5a5'] },
        elfRef: { type: 'string' },
        flash: { type: 'object' },
        devSessionId: devSessionIdSchema,
        generation: { type: 'integer', minimum: 0 },
        refresh: { type: 'boolean' },
        onClose: { type: 'string', enum: ['leave', 'resume_if_host_paused'] },
        reason: { type: 'string' },
        workspaceDevSessionId: { type: 'string' },
        accessPolicy: { type: 'object' },
        securityPolicy: { type: 'object' },
      },
      oneOf: debugToolOneOf('debug_session'),
      required: ['action'],
    }),
  },
  {
    name: 'debug_inspect',
    description: 'Read snapshotId or devSessionId+generation.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...DEBUG_ACTIONS.debug_inspect] },
        snapshotId: { type: 'string' },
        devSessionId: devSessionIdSchema,
        generation: { type: 'integer', minimum: 0 },
        live: { type: 'boolean' },
        runId: { type: 'string' },
        stopId: { type: 'string' },
        items: debugItemsSchema(32),
      },
      oneOf: debugToolOneOf('debug_inspect'),
      required: ['action', 'items'],
    }),
  },
  {
    name: 'debug_control',
    description: 'Debug control; plan pure; token-auto.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...DEBUG_ACTIONS.debug_control] },
        requestId: { type: 'string' },
        devSessionId: devSessionIdSchema,
        generation: { type: 'integer', minimum: 0 },
        runId: { type: 'string' },
        stopId: { type: 'string' },
        core: { type: 'integer', minimum: 0, maximum: 1 },
        include: debugItemsSchema(24),
        resume: { type: 'string' },
        maxPauseMs: { type: 'integer', minimum: 50, maximum: 5000 },
        maxItems: { type: 'integer', minimum: 1, maximum: 32 },
        maxBytes: { type: 'integer', minimum: 4, maximum: 4096 },
        expectedState: { type: 'string' },
        actionName: { type: 'string', enum: [...DEBUG_CONTROL_PLAN_ACTION_NAMES] },
        address: { type: 'string' },
        length: { type: 'integer', minimum: 1, maximum: 256 },
        width: { type: 'integer', minimum: 1, maximum: 8 },
        kind: { type: 'string' },
        type: { type: 'string' },
        resetType: { type: 'string' },
        level: { type: 'string' },
        stepLevel: { type: 'string', enum: ['instruction', 'source'] },
        access: { type: 'string' },
        handle: { type: 'string' },
      },
      oneOf: debugToolOneOf('debug_control'),
      required: ['action'],
    }),
  },
  {
    name: 'debug_trace',
    description: 'Trace: source serial_event, streamRef, filter.contains; read nextCursor+gaps; stop idempotent.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...DEBUG_ACTIONS.debug_trace] },
        requestId: { type: 'string' },
        devSessionId: devSessionIdSchema,
        generation: { type: 'integer', minimum: 0 },
        source: { type: 'string' },
        streamRef: { type: 'string' },
        filter: debugTraceFilterSchema,
        durationMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        maxEvents: { type: 'integer', minimum: 4, maximum: 4096 },
        intervalMs: { type: 'integer', minimum: 1 },
        traceId: { type: 'string' },
        after: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 512 },
      },
      oneOf: debugToolOneOf('debug_trace'),
      required: ['action'],
    }),
  },
  {
    name: 'debug_experiment',
    description: 'Experiment plan/start; gaps invalid. Example: debug_experiment({project:"d",action:"plan",'
      + 'devSessionId:"s",generation:1,trigger:{contains:"RX"}}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...DEBUG_ACTIONS.debug_experiment] },
        requestId: { type: 'string' },
        devSessionId: devSessionIdSchema,
        generation: { type: 'integer', minimum: 0 },
        planId: { type: 'string' },
        experimentId: { type: 'string' },
        trigger: debugExperimentTriggerSchema,
        collect: debugExperimentCollectSchema,
        compare: debugExperimentCompareSchema,
        repeat: { type: 'integer', minimum: 1, maximum: 100 },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        onGap: { type: 'string' },
      },
      oneOf: debugToolOneOf('debug_experiment'),
      required: ['action'],
    }),
  },
];

/** 只剥参数级 description，不动工具说明与任何校验字段。 */
function withoutPropertyDescriptions(schema) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const result = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'description') continue;
    result[key] = Array.isArray(value)
      ? value.map((item) => withoutPropertyDescriptions(item))
      : value !== null && typeof value === 'object' ? withoutPropertyDescriptions(value) : value;
  }
  return result;
}

export const TOOLS = Object.freeze(TOOL_DEFINITIONS.map((tool) => Object.freeze({
  ...tool,
  inputSchema: Object.freeze(withoutPropertyDescriptions(tool.inputSchema)),
})));

/**
 * 工具名 → 冻结动作名（§4.7 表）。动作名只从 `protocol.js` 取，不在这里写字面量（G4）。
 */
export const TOOL_ACTIONS = Object.freeze({
  serial_status: ACTION_NAMES.HOST[0], // host.status
  serial_list: ACTION_NAMES.SESSIONS[0], // sessions.list
  serial_open: ACTION_NAMES.SERIAL[0], // serial.open
  serial_write: ACTION_NAMES.SERIAL[1], // serial.write
  serial_read: ACTION_NAMES.SERIAL[2], // serial.read
  serial_close: ACTION_NAMES.SESSIONS[4], // sessions.close
  ssh_open: ACTION_NAMES.SSH[0], // ssh.open
  ssh_exec: ACTION_NAMES.SSH[2], // ssh.exec
  ssh_close: ACTION_NAMES.SESSIONS[4], // sessions.close
  serial_flash: ACTION_NAMES.SERIAL[4], // serial.flash
  serial_wait: ACTION_NAMES.SERIAL[5], // serial.wait
  serial_raw_read: ACTION_NAMES.SERIAL[6], // serial.raw.read
  ...DEBUG_TOOL_ACTIONS,
});

/**
 * 主机错误码 → MCP 面错误码（§4.7 错误码映射表）。
 *
 * `host-launch-failed` 只作为 MCP 面对外码存在；主机面同义码是 `host/start-failed`，
 * 两个名字不混用（§4.7 v4-H）。表里没有的码原样透传。
 */
const ERROR_CODE_MAP = Object.freeze({
  'host/start-failed': 'host-launch-failed',
  'host/start-timeout': 'host-launch-failed',
  'host/unauthorized': 'host-unauthorized',
});

/** @param {unknown} code @returns {unknown} */
export function mcpErrorCode(code) {
  return typeof code === 'string' && Object.hasOwn(ERROR_CODE_MAP, code) ? ERROR_CODE_MAP[code] : code;
}

/**
 * 五工具边界：把动作层/工具层的两个前置码折进 v2.0 的错误集合。
 * 其余码原样保留；`host/internal` 仍是主机内部缺陷，不伪装成领域错误。
 */
function debugErrorCode(code) {
  if (code === 'session/scope-required' || code === 'host/unauthorized') return 'permission_denied';
  if (code === 'tool/invalid-arguments') return 'invalid_argument';
  return code;
}

/**
 * 主机错误对象 → MCP 面错误对象。码按 `ERROR_CODE_MAP` 换，其余字段（message、details）
 * 原样带过去。
 *
 * @param {{ code?: unknown, message?: unknown, [extra: string]: unknown }} error
 */
export function mcpError(error) {
  const source = error !== null && typeof error === 'object' ? error : {};
  const mapped = { ...source, code: mcpErrorCode(source.code) };
  if (mapped.details === undefined) delete mapped.details;
  return mapped;
}

/** MCP `initialize` 的 serverInfo：改名 Skylight 后名字为 `skylight`，版本随 v3 升到 0.3.0。 */
export const SERVER_INFO = Object.freeze({ name: 'skylight', version: MCP_SERVER_VERSION });

export const PROTOCOL_VERSIONS = MCP_PROTOCOL_VERSIONS;

export const INSTRUCTIONS = 'Every tool call requires an explicit project argument: the exact project key '
  + '(literal comparison, no path normalization) for the call; never omit it and never pass projectKey, agent or '
  + 'scope. Serial and SSH access always goes through the Host sessions the human panel shares; never open a '
  + 'second COM handle. serial_status only returns the sessions of your own project, and ssh_exec returns the '
  + 'real stdout and exitCode. serial_read returns normalized events alongside text unless include selects '
  + 'text-only or events-only; serial_flash validates '
  + 'firmware and an explicit BIN offset, converts ELF via project flash config and partition table to one complete '
  + 'app image for the confirmed app partition, suspends the shared session while esptool runs, honors verify:false '
  + 'by omitting --verify, and reports executed/exitCode/verification/device/outcome with no auto-retry; action reset or '
  + 'resetAfter:"hard" performs an independent Host reset and bounded boot-log capture. serial_wait waits for presence '
  + 'events on an existing session and never creates one; its afterCursor uses event.cursor, not '
  + 'serial_read.nextCursor; serial_wait also supports event:"line" with match.contains and a line afterCursor. '
  + 'serial_status with deviceId/stableId/stableIds (+from/to/sinceSeq) returns a read-only cross-cycle report '
  + '(cycles, flashes, firmware, unverified, evidenceRefs) without touching transport; serial_read offsetBytes '
  + 'fetches archived log lines at an EvidenceRef byte offset. serial_raw_read returns base64 RX bytes by raw.bin file offset '
  + '(raw, undecoded, TX excluded); follow nextOffset until eof and treat fileRef as opaque; the response and every '
  + 'error never contain host paths. Real debugging is '
  + 'available only through the five independent tools debug_session, debug_inspect, debug_control, debug_trace and '
  + 'debug_experiment; it is off by default, and open returns unsupported without starting a process until the '
  + 'isolated debug gate is enabled; Host authorizes from the project token. No human approval; debug.* is not a public /rpc action. Never use Host logs as hardware trace. If a call returns host-not-running, the proxy may start the Host once; if that '
  + 'returns host-launch-failed, tell the owner and wait for their decision. tools/list is a static '
  + 'non-project catalog: follow nextCursor pages in order, send cursor unchanged, and expect -32602 for invalid, '
  + 'expired or cross-version cursors.';

/**
 * `initialize` 的应答体：`protocolVersion` 仍是日期串（N2），不认识的版本回落到最新一个。
 *
 * @param {{ protocolVersion?: unknown }} [params]
 */
export function initializeResult(params = {}) {
  const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
  return {
    protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS.at(-1),
    capabilities: { tools: { listChanged: false } },
    serverInfo: SERVER_INFO,
    instructions: INSTRUCTIONS,
  };
}

const TYPES = Object.freeze({
  string: (value) => typeof value === 'string',
  integer: (value) => Number.isInteger(value),
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  boolean: (value) => typeof value === 'boolean',
  object: (value) => value !== null && typeof value === 'object' && !Array.isArray(value),
  array: (value) => Array.isArray(value),
});

/** 递归校验嵌套 schema（items/include/filter/trigger/collect/compare 等）：类型、枚举、上下限、必填。 */
export function nestedSchemaProblem(schema, value, path) {
  if (schema === null || typeof schema !== 'object') return null;
  if (schema.type !== undefined) {
    const check = TYPES[schema.type];
    if (check !== undefined && !check(value)) return `argument ${path} must be ${schema.type}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return `argument ${path} must be one of ${schema.enum.join(', ')}`;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) {
      return `argument ${path} must be >= ${schema.minimum}`;
    }
    if (Number.isFinite(schema.maximum) && value > schema.maximum) {
      return `argument ${path} must be <= ${schema.maximum}`;
    }
  }
  if (typeof value === 'string') {
    if (Number.isInteger(schema.minLength) && value.length < schema.minLength) {
      return `argument ${path} must be at least ${schema.minLength} chars`;
    }
    if (Number.isInteger(schema.maxLength) && value.length > schema.maxLength) {
      return `argument ${path} must be at most ${schema.maxLength} chars`;
    }
  }
  if (Array.isArray(value)) {
    if (Number.isInteger(schema.minItems) && value.length < schema.minItems) {
      return `argument ${path} must have at least ${schema.minItems} items`;
    }
    if (Number.isInteger(schema.maxItems) && value.length > schema.maxItems) {
      return `argument ${path} must have at most ${schema.maxItems} items`;
    }
    if (schema.items !== undefined) {
      for (let index = 0; index < value.length; index += 1) {
        const problem = nestedSchemaProblem(schema.items, value[index], `${path}[${index}]`);
        if (problem !== null) return problem;
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required ?? []) {
      if (value[key] === undefined || value[key] === null) {
        return `argument ${path} missing required field ${key}`;
      }
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (value[key] === undefined) continue;
      const problem = nestedSchemaProblem(propertySchema, value[key], `${path}.${key}`);
      if (problem !== null) return problem;
    }
  }
  return null;
}

/** 顶层校验：必填与类型（消息保持既有口径）；对象/数组属性的内部形状递归校验。 */
export function argumentProblem(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) return `missing required argument ${key}`;
  }
  for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
    if (args[key] === undefined) continue;
    const typeSpec = propertySchema.type;
    if (Array.isArray(typeSpec)) {
      const checks = typeSpec.map((name) => TYPES[name]).filter((check) => check !== undefined);
      if (checks.length > 0 && !checks.some((check) => check(args[key]))) {
        return `argument ${key} must be ${typeSpec.join(' or ')}`;
      }
      if (Array.isArray(propertySchema.enum) && !propertySchema.enum.includes(args[key])) {
        return `argument ${key} must be one of ${propertySchema.enum.join(', ')}`;
      }
      continue;
    }
    const check = TYPES[typeSpec];
    if (check !== undefined && !check(args[key])) return `argument ${key} must be ${propertySchema.type}`;
    if (propertySchema.type === 'object' || propertySchema.type === 'array') {
      const nested = nestedSchemaProblem(propertySchema, args[key], key);
      if (nested !== null) return nested;
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0 && typeof args.action === 'string') {
    const match = schema.oneOf.find((branch) => branch.properties?.action?.const === args.action);
    if (match !== undefined) {
      for (const key of match.required ?? []) {
        if (args[key] === undefined || args[key] === null) return `missing required argument ${key}`;
      }
      if (match.additionalProperties === false) {
        for (const key of Object.keys(args)) {
          if (key === 'project' || key === 'projectKey' || key === 'action') continue;
          if (!Object.hasOwn(match.properties, key)) {
            return `argument ${key} is not supported by ${args.action}`;
          }
        }
      }
    }
  }
  return null;
}

/** 五工具顶层枚举/上下限在工具层也拒绝（在触碰任何资源之前）；既有工具保留原有跨字段文案。 */
function debugScalarProblem(schema, args) {
  for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
    const value = args[key];
    if (value === undefined) continue;
    if (Array.isArray(propertySchema.enum) && !propertySchema.enum.includes(value)) {
      return `argument ${key} must be one of ${propertySchema.enum.join(', ')}`;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isFinite(propertySchema.minimum) && value < propertySchema.minimum) {
        return `argument ${key} must be >= ${propertySchema.minimum}`;
      }
      if (Number.isFinite(propertySchema.maximum) && value > propertySchema.maximum) {
        return `argument ${key} must be <= ${propertySchema.maximum}`;
      }
    }
    if (typeof value === 'string') {
      if (Number.isInteger(propertySchema.minLength) && value.length < propertySchema.minLength) {
        return `argument ${key} must be at least ${propertySchema.minLength} chars`;
      }
      if (Number.isInteger(propertySchema.maxLength) && value.length > propertySchema.maxLength) {
        return `argument ${key} must be at most ${propertySchema.maxLength} chars`;
      }
    }
  }
  return null;
}

/**
 * schema 表达不了的跨字段规则：显式 `project`、serial_open 的 port/stableId 至少其一、
 * serial_wait 的必填 devSessionId 与取值范围。
 */
/** D7：MCP 面永不接受的宿主凭据/口令参数（只允许 profileId 等受控引用）。 */
const MCP_FORBIDDEN_ARGUMENTS = Object.freeze(new Set([
  'keyPath', 'identityFile', 'password', 'passphrase', 'privateKey', 'privateKeyPath', 'keyContent', 'passphraseFile',
]));

function debugSchemaProblem(tool, args) {
  const actionProblem = typeof tool?.name === 'string' && tool.name.startsWith('debug_')
    ? debugFiveToolActionProblem(tool.name, args)
    : null;
  if (actionProblem !== null && actionProblem.code === 'unsupported'
    && tool.name === 'debug_session' && actionProblem.argument === 'profileRef') {
    const withoutBadProfile = { ...args, profileRef: 'esp32s3' };
    const schemaProblem = argumentProblem(tool?.inputSchema, withoutBadProfile);
    if (schemaProblem !== null) return schemaProblem;
    const scalarProblem = debugScalarProblem(tool?.inputSchema, withoutBadProfile);
    if (scalarProblem !== null) return scalarProblem;
    if (typeof args.profileRef !== 'string') {
      return argumentProblem(tool?.inputSchema, args) ?? debugScalarProblem(tool?.inputSchema, args);
    }
    return null;
  }
  const problem = argumentProblem(tool?.inputSchema, args);
  if (problem !== null) return problem;
  if (typeof tool?.name === 'string' && tool.name.startsWith('debug_')) {
    const scalar = debugScalarProblem(tool.inputSchema, args);
    if (scalar !== null) return scalar;
  }
  return null;
}

export function toolArgumentFailure(tool, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return failure('tool/invalid-arguments', `${tool.name}: arguments must be an object`);
  }
  if (Object.hasOwn(args, 'project') && args.project !== undefined && args.project !== null) {
    const projectProblem = typeof args.project === 'string'
      ? mcpProjectKeyProblem(args.project)
      : 'projectKey must be a non-empty string';
    if (projectProblem !== null) {
      return failure('tool/invalid-arguments', `${tool.name}: project: ${projectProblem}`);
    }
  }
  if (typeof tool?.name === 'string' && tool.name.startsWith('debug_')) {
    const schemaProblem = debugSchemaProblem(tool, args);
    const actionProblem = debugFiveToolActionProblem(tool.name, args);
    if (schemaProblem !== null) {
      if (actionProblem !== null && actionProblem.code === 'invalid_argument') {
        const hasStructuredGuidance = actionProblem.details !== undefined || actionProblem.next !== undefined;
        const message = hasStructuredGuidance ? actionProblem.message : schemaProblem;
        return {
          ok: false,
          error: {
            code: 'tool/invalid-arguments',
            message: `${tool.name}: ${message}`,
            stage: 'validate',
            executed: false,
            retryable: false,
            ...(actionProblem.next === undefined ? {} : { next: actionProblem.next }),
            details: {
              reason: actionProblem.reason,
              action: tool.name,
              ...(actionProblem.argument === undefined ? {} : { argument: actionProblem.argument }),
              ...(actionProblem.details === undefined ? {} : actionProblem.details),
            },
          },
        };
      }
      return failure('tool/invalid-arguments', `${tool.name}: ${schemaProblem}`);
    }
    if (actionProblem !== null && actionProblem.code === 'invalid_argument') {
      return {
        ok: false,
        error: {
          code: 'tool/invalid-arguments',
          message: `${tool.name}: ${actionProblem.message}`,
          stage: 'validate',
          executed: false,
          retryable: false,
          ...(actionProblem.next === undefined ? {} : { next: actionProblem.next }),
          details: {
            reason: actionProblem.reason,
            action: tool.name,
            ...(actionProblem.argument === undefined ? {} : { argument: actionProblem.argument }),
            ...(actionProblem.details === undefined ? {} : actionProblem.details),
          },
        },
      };
    }
    if (actionProblem !== null && actionProblem.code === 'unsupported') {
      return null;
    }
  }
  const problem = toolArgumentProblem(tool, args);
  if (problem !== null) return failure('tool/invalid-arguments', `${tool.name}: ${problem}`);
  return null;
}

export function toolArgumentProblem(tool, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  // `project` 的类型错也走项目键判据（消息统一为 project: projectKey ...），
  // 未传时交给 argumentProblem 报 missing required argument project。
  if (Object.hasOwn(args, 'project') && args.project !== undefined && args.project !== null) {
    const problem = typeof args.project === 'string'
      ? mcpProjectKeyProblem(args.project)
      : 'projectKey must be a non-empty string';
    if (problem !== null) return `project: ${problem}`;
  }
  const problem = debugSchemaProblem(tool, args);
  if (problem !== null) return problem;
  if (typeof tool?.name === 'string' && tool.name.startsWith('debug_')) {
    // 五工具逐 action 的未知参数/必填/别名/取值约束走同一张表；unsupported 留给后端返回
    // 领域错误（如 core=1 / source step / 软件断点），不在工具层改写成 invalid_argument。
    const actionProblem = debugFiveToolActionProblem(tool.name, args);
    if (actionProblem !== null && actionProblem.code === 'invalid_argument') return actionProblem.message;
  }
  if (tool?.name === 'serial_flash') {
    if (args.devSessionId !== undefined
      && (typeof args.devSessionId !== 'string' || args.devSessionId.trim() === '')) {
      return 'argument devSessionId must be a non-empty string';
    }
  }
  if (tool?.name === 'serial_open') {
    for (const legacy of ['presencePolicy', 'autoReconnect']) {
      if (args[legacy] !== undefined) {
        return `argument ${legacy} is no longer supported: persistent sessions always recover`;
      }
    }
    const hasPort = typeof args?.port === 'string' && args.port.trim() !== '';
    const hasStableId = typeof args?.stableId === 'string' && args.stableId.trim() !== '';
    if (!hasPort && !hasStableId) return 'missing required argument port or stableId';
    return null;
  }
  if (tool?.name === 'serial_status') {
    const scalar = debugScalarProblem(tool.inputSchema, args);
    if (scalar !== null) return scalar;
  }
  if (tool?.name === 'serial_list') {
    if (args.devSessionId !== undefined
      && (typeof args.devSessionId !== 'string' || args.devSessionId.trim() === '')) {
      return 'argument devSessionId must be a non-empty string';
    }
    if (args.cursor !== undefined
      && (typeof args.cursor !== 'string' || args.cursor.trim() === '' || args.cursor.length > 4096)) {
      return 'argument cursor must be a non-empty string';
    }
    if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) {
      return 'argument limit must be an integer between 1 and 200';
    }
  }
  if (tool?.name === 'serial_read') {
    if (args.maxBytes !== undefined && (!Number.isInteger(args.maxBytes) || args.maxBytes < 1 || args.maxBytes > 1048576)) {
      return 'argument maxBytes must be an integer between 1 and 1048576';
    }
    if (args.maxLines !== undefined && (!Number.isInteger(args.maxLines) || args.maxLines <= 0)) {
      return 'argument maxLines must be a positive integer';
    }
    if (args.offsetBytes !== undefined && (!Number.isInteger(args.offsetBytes) || args.offsetBytes < 0)) {
      return 'argument offsetBytes must be a non-negative integer';
    }
    if (args.include !== undefined && !SERIAL_READ_INCLUDE_VALUES.includes(args.include)) {
      return `argument include must be one of ${SERIAL_READ_INCLUDE_VALUES.join(', ')}`;
    }
    if (args.source !== undefined && !SERIAL_EVENT_SOURCE_VALUES.includes(args.source)) {
      return `argument source must be one of ${SERIAL_EVENT_SOURCE_VALUES.join(', ')}`;
    }
    if (args.roundId !== undefined && (typeof args.roundId !== 'string' || args.roundId.trim() === '')) {
      return 'argument roundId must be a non-empty string';
    }
    if (args.eventCursor !== undefined
      && (typeof args.eventCursor !== 'string' || args.eventCursor.trim() === '' || args.eventCursor.length > 4096)) {
      return 'argument eventCursor must be a non-empty string';
    }
    if (args.eventLimit !== undefined
      && (!Number.isInteger(args.eventLimit) || args.eventLimit < 1 || args.eventLimit > 200)) {
      return 'argument eventLimit must be an integer between 1 and 200';
    }
    if (args.roundId === undefined && (args.eventCursor !== undefined || args.eventLimit !== undefined)) {
      return 'arguments eventCursor/eventLimit require roundId';
    }
    if (args.roundId !== undefined
      && (args.cursor !== undefined || args.maxLines !== undefined || args.waitMs !== undefined || args.include !== undefined)) {
      return 'argument roundId cannot be combined with cursor/maxLines/waitMs/include';
    }
    if (args.roundId !== undefined && args.source !== undefined) {
      return 'argument roundId cannot be combined with source';
    }
    if (args.offsetBytes !== undefined && args.source !== undefined) {
      return 'argument source cannot be combined with offsetBytes';
    }
  }
  if (tool?.name === 'serial_raw_read') {
    if (args.byteOffset !== undefined && (!Number.isInteger(args.byteOffset) || args.byteOffset < 0)) {
      return 'argument byteOffset must be a non-negative integer';
    }
    if (args.maxBytes !== undefined
      && (!Number.isInteger(args.maxBytes) || args.maxBytes < 1 || args.maxBytes > 1048576)) {
      return 'argument maxBytes must be an integer between 1 and 1048576';
    }
  }
  if (tool?.name === 'serial_wait') {
    if (typeof args.devSessionId !== 'string' || args.devSessionId.trim() === '') {
      return 'argument devSessionId must be a non-empty string';
    }
    if (args.event !== undefined && !SERIAL_WAIT_EVENT_TYPES.includes(args.event)) {
      return `argument event must be one of ${SERIAL_WAIT_EVENT_TYPES.join(', ')}`;
    }
    if (args.event === 'line') {
      if (args.match === undefined) return 'event "line" requires match.contains';
      if (args.match !== null && typeof args.match === 'object' && !Array.isArray(args.match)
        && typeof args.match.contains === 'string'
        && (args.match.contains.length < 1 || args.match.contains.length > 128)) {
        return 'argument match.contains must be at least 1 chars';
      }
    } else if (args.match !== undefined) {
      return 'argument match is only valid with event "line"';
    }
    if (args.afterCursor !== undefined && (!Number.isInteger(args.afterCursor) || args.afterCursor < 0)) {
      return 'argument afterCursor must be a non-negative integer';
    }
    if (args.timeoutMs !== undefined
      && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > 60000)) {
      return 'argument timeoutMs must be an integer between 1 and 60000';
    }
  }
  // D7：凭据路径/口令与 raw 宿主路径模式一律拒绝（不能借透传混入 /rpc）；其余未知参数
  // 保持旧口径交给动作/工具层给出领域错误（例如 legacy stableId → flash/invalid-plan）。
  for (const key of Object.keys(args)) {
    if (MCP_FORBIDDEN_ARGUMENTS.has(key)) return `argument ${key} is not supported`;
    if (tool?.name === 'serial_raw_read' && key === 'mode') return 'argument mode is not supported';
  }
  return null;
}

/**
 * 工具调用 → `/rpc` 请求体。
 *
 * 参数映射按 §4.7：`port → path`、`text → data`（固定 `encoding:'utf8'`）、
 * `username → user`，`name` 其余同名透传。
 * 身份字段（`project`/`projectKey`/`agent`/`scope`）与凭据路径/口令一律不从工具参数透传：
 * `project` 先映射为 `params.projectKey`（trim 后），其余直接剥掉，防 `/mcp` HTTP 直连注入。
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} [args]
 */
export function rpcRequest(toolName, args = {}) {
  const action = TOOL_ACTIONS[toolName];
  if (action === undefined) throw new TypeError(`unknown tool ${String(toolName)}`);
  const source = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const project = typeof source.project === 'string' ? source.project.trim() : undefined;
  const params = { ...source };
  delete params.project;
  delete params.projectKey;
  delete params.agent;
  delete params.scope;
  if (project !== undefined) params.projectKey = project;
  switch (toolName) {
    case 'serial_flash':
      // 烧录会话身份只能来自可信作用域（令牌 + 显式 devSessionId），禁止工具参数注入 scope。
      delete params.scope;
      break;
    case 'serial_open':
      if (Object.hasOwn(params, 'port')) {
        params.path = params.port;
        delete params.port;
      }
      break;
    case 'serial_write':
      if (Object.hasOwn(params, 'text')) {
        params.data = params.text;
        delete params.text;
      }
      params.encoding = 'utf8';
      break;
    case 'ssh_open':
      if (Object.hasOwn(params, 'username')) {
        params.user = params.username;
        delete params.username;
      }
      // D7：私钥路径/口令/内容永不经过 MCP；只允许 profileId 等受控引用。
      for (const credential of ['keyPath', 'identityFile', 'password', 'passphrase', 'privateKey']) {
        delete params[credential];
      }
      break;
    case 'serial_raw_read':
      // D7：raw 读取只回 base64 页与不透明引用，永不回宿主路径。
      delete params.mode;
      break;
    default:
      break;
  }
  return { action, params };
}

/** `/rpc` 的错误体：主机码原样写回，`host-launch-failed` 永不出现（v4-H）。 */
export function rpcError(result) {
  const error = result?.error ?? {};
  const body = { code: error.code, message: error.message };
  if (error.details !== null && typeof error.details === 'object') body.details = error.details;
  return body;
}

/**
 * 一次工具调用的 MCP 结果（`content` + 可选 `isError`）。
 *
 * `serial_open` 的结果恒带 `warnings`，且 v2 下恒为 `[]`（D2：字段不消失，
 * `warnings.length === 0` 即"参数已生效"）。
 *
 * `serial_flash` 的成功结果是工具级对象（`{ok:true, action, ...}`，没有 `value` 包装）：
 * 这里原样展开为 `{ok:true, ...result}`，不丢字段、不重复 ok、不额外包 value。
 *
 * @param {{ ok: boolean, value?: object, error?: object }} result 主机 `/rpc` 的回包
 * @param {string} [toolName] 有它才能知道要不要补 `warnings` / 展开 flash 结果
 */
/** 仅用于 MCP/Agent 返回面：剥掉固件宿主路径，保留摘要、偏移、命令语义。 */
function redactMcpFirmwarePaths(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return value.replace(/[A-Za-z]:[\\/][^\s"'<>|,;]*/g, '<path>')
      .replace(/(^|[\s"'(=\[{,:])\/(?:[^\s"'<>|,;]*)/g, '$1<path>');
  }
  if (value === null || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || value instanceof Date) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map((entry) => redactMcpFirmwarePaths(entry, seen));
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    // 仅有宿主路径形态的值才脱敏；裸文件名（如 "app.bin"，既有单测契约）原样保留。
    const looksLikeHostPath = typeof entry === 'string'
      && /(?:[A-Za-z]:[\\/]|\/(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_.-]+/.test(entry);
    if (looksLikeHostPath && (key === 'commandPreview' || key === 'path' || key === 'firmwarePath' || key === 'text')) {
      continue;
    }
    out[key] = redactMcpFirmwarePaths(entry, seen);
  }
  return out;
}

export function mcpResult(result, toolName = undefined) {
  const error = result?.error ?? {};
  const isDebugTool = typeof toolName === 'string' && toolName.startsWith('debug_');
  const isRawFlashSuccess = toolName === 'serial_flash' && result?.ok === true && result.value === undefined;
  const isFlashFailure = toolName === 'serial_flash' && result?.ok !== true;
  let payload;
  if (result?.ok === true) {
    payload = isRawFlashSuccess ? { ok: true, ...result } : { ok: true, ...result.value };
  } else if (isDebugTool) {
    // 五工具的错误除 code/message 外还要保留 stage/executed/reference/next 与
    // operationId/snapshotId 等顶层证据；既有工具的错误形状不变。
    payload = { ...result, error: { ...mcpError(error), code: debugErrorCode(mcpErrorCode(error.code)) } };
  } else {
    payload = failure(mcpErrorCode(error.code), error.message, { details: error.details });
    if (isFlashFailure) {
      // serial_flash 执行后的失败（退出码非 0 / 超时 / 掉线）同样要带「是否已执行 /
      // 退出码 / 会话恢复情况」；信封保留 ok:false + error，其余证据原样透出。
      const { ok: _ok, value: _value, error: _error, ...extra } = result;
      if (Object.keys(extra).length > 0) payload = { ...payload, ...extra };
    }
  }
  if (toolName === 'serial_flash' && JSON.stringify(payload).match(/(?:[A-Za-z]:[\\/]|\/(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_.-]+/)) {
    payload = redactMcpFirmwarePaths(payload);
  }
  if (result?.ok === true && (toolName === 'serial_open' || Object.hasOwn(payload, 'warnings'))) {
    payload.warnings = [];
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...result?.ok === true ? {} : { isError: true },
  };
}
