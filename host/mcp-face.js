/**
 * MCP 面：12 个工具的名字、参数 schema、`工具名 → 主机动作` 映射、结果与错误形状。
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
  SERIAL_RAW_READ_MODES,
  SERIAL_READ_INCLUDE_VALUES,
} from './protocol.js';
import { failure } from './operation-result.js';
import { DEFAULT_BAUD_RATE, DATA_BITS_VALUES, PARITY_VALUES, STOP_BITS_VALUES } from './serial-open-options.js';
import { FLASH_PARAMETERS } from './flash-parameters.js';
import { mcpProjectKeyProblem } from './project-scope.js';
import { PRESENCE_EVENT_TYPES } from './serial-event.js';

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
]);

const sessionIdSchema = Object.freeze({
  type: 'string',
  description: 'Session id.',
});

/** v2 唯一新增的参数：给会话起一个人看得懂的名字（可选，§4.7 D1）。 */
const nameSchema = Object.freeze({
  type: 'string',
  description: 'Optional display name.',
});

// 描述预算：每个工具 ≤900 字符（细节在 docs/MCP-TOOLS.md），第三方 agent 会话每次都要付这份上下文。
const SERIAL_WAIT_DESCRIPTION = 'Wait for a presence event (online, offline, ambiguous, suspended) on an existing '
  + 'serial session (sessionId or stableId); it waits on presence transitions, not log lines, and never creates a '
  + 'session. If no session exists, first call serial_open with presencePolicy:"intermittent" plus stableId. event '
  + 'default online. afterCursor is the presence event.cursor from a previous serial_wait, never '
  + 'serial_read.nextCursor. Omitted afterCursor with a current match returns status:"current" with observedAt '
  + '(Host observation time); status:"event" is only a transition, and event.timestamp is the recorded transition '
  + 'time, never the call time. timeoutMs default 30000; timeout returns status:"timeout". Errors: session/closed, '
  + 'session/not-found, device/ambiguous, session/cursor-expired. Example: '
  + 'serial_wait({project:"demo", sessionId:"serial-1"}) → {ok:true, status:"current", observedAt}.';

// serial_flash 的字段级契约仍在 L0 的 flash-parameters.js；这里只放面向 agent 的短描述，参数原样直传动作层。
const SERIAL_FLASH_DESCRIPTION = 'Download firmware to an ESP32 through the Host shared serial session: "probe" '
  + 'detects the chip, "plan" builds a verified plan without writing, "flash" writes one raw .bin image to an '
  + 'explicit offset (flash to COM19 at 0x10000), and "erase" erases flash. .elf/.hex, merging and offset '
  + 'inference are unsupported. Requires an active session in this project (portPath defaults to its path); '
  + 'parameters pass straight through. While esptool runs, the shared session is suspended, esptool output streams '
  + 'to the same log, and the session resumes afterwards. verify defaults to true; verify:false passes --no-verify '
  + 'and reports verification:"skipped". No separate Host reset: esptool\'s default reset runs, then the Host '
  + 'reopens the session. Example: serial_flash({project:"demo", action:"plan", firmwarePath:"app.bin", '
  + 'offset:"0x10000"}) → {ok:true, action:"plan", port:"COM19", verify:true}.';

/**
 * 工具表（契约冻结）：名字、参数名、必填、枚举与 v0 逐字一致；v3 所有工具显式必填 `project`，
 * 追加 serial_flash 与 serial_wait。
 */
export const TOOLS = Object.freeze([
  {
    name: 'serial_status',
    description: 'Report whether the Host is running and which serial/SSH sessions it holds for this project. '
      + 'Read-only; project required. If the Host is not running it returns isError host-not-running; the proxy '
      + 'may try to start it once, and a failed launch returns host-launch-failed. Example: '
      + 'serial_status({project:"demo"}) → {ok, host:{running}, sessions:[...]}.',
    inputSchema: withProject({ type: 'object', properties: {}, required: [] }),
  },
  {
    name: 'serial_list',
    description: "List this project's serial and SSH sessions as the human panel sees them; reuse a "
      + 'sessionId here instead of re-opening a port. project required. Example: '
      + 'serial_list({project:"demo"}) → {ok, sessions:[...]}.',
    inputSchema: withProject({ type: 'object', properties: {}, required: [] }),
  },
  {
    name: 'serial_open',
    description: 'Open a serial port as a Host session shared with the human panel (never a second COM handle). '
      + 'project required. dataBits/stopBits/parity apply to the port; omit for defaults. name is '
      + 'optional. presencePolicy:"intermittent" plus stableId opens a session that survives device absences. '
      + 'warnings is always []. Errors include device/ambiguous and session/validation-failed. Example: '
      + `serial_open({project:"demo", port:"COM3", baudRate:${DEFAULT_BAUD_RATE}}) → {ok, session:{...}}.`,
    inputSchema: withProject({
      type: 'object',
      properties: {
        port: { type: 'string' },
        baudRate: { type: 'integer' },
        dataBits: { type: 'integer', enum: [...DATA_BITS_VALUES], description: 'Default 8.' },
        stopBits: { type: 'integer', enum: [...STOP_BITS_VALUES], description: 'Default 1.' },
        parity: { type: 'string', enum: PARITY_ENUM, description: 'Default "none".' },
        name: nameSchema,
        presencePolicy: {
          type: 'string',
          description: '"strict" (default) or "intermittent".',
        },
        stableId: {
          type: 'string',
          description: 'Required with intermittent.',
        },
      },
      // port 的必填性取决于 presencePolicy（间歇会话可只凭 stableId 等设备），在
      // toolArgumentProblem 里判；schema 的静态 required 只留 baudRate。
      required: ['baudRate'],
    }),
  },
  {
    name: 'serial_write',
    description: 'Write text to an open serial session. CR/LF is the '
      + "caller's job; project required. Example: "
      + 'serial_write({project:"demo", sessionId:"serial-1", text:"help\\r\\n"}) → {ok, bytesWritten}.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        text: { type: 'string' },
      },
      required: ['sessionId', 'text'],
    }),
  },
  {
    name: 'serial_read',
    description: 'Read session lines after an opaque cursor; pass nextCursor back as cursor for only new lines. '
      + 'project required. Returns text plus events (events.length === lineCount). include: "both" '
      + '(default), "text" (no events), "events" (no top-level text; events[].text keeps each line). maxBytes is '
      + 'a whole-line budget (default 8192, max 1048576): a first line over budget is UTF-8 truncated with '
      + 'truncated:true, and maxLines first. Errors include session/not-found, session/cursor-expired '
      + 'and session/closed. Example: serial_read({project:"demo", sessionId:"serial-1", cursor:0}) → '
      + '{ok, text, nextCursor}.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        cursor: { type: 'integer', description: 'Opaque nextCursor.' },
        maxBytes: {
          type: 'integer',
          description: 'Whole-line; default 8192, max 1048576.',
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
      },
      required: ['sessionId'],
    }),
  },
  {
    name: 'serial_close',
    description: 'Close a serial session and hand the port back. project is required (exact key). Example: '
      + 'serial_close({project:"demo", sessionId:"serial-1"}) → {ok, closed}.',
    inputSchema: withProject({ type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] }),
  },
  {
    name: 'ssh_open',
    description: 'Open an SSH login terminal as a Host session shared with the human panel. project required. '
      + 'name is optional; keyPath is optional; port defaults to 22. Errors include ssh/auth-failed. Example: '
      + 'ssh_open({project:"demo", host:"10.0.0.5", username:"root"}) → {ok, session:{...}}.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        host: { type: 'string' },
        port: { type: 'integer', description: 'Default 22.' },
        username: { type: 'string' },
        keyPath: { type: 'string', description: 'Optional identity file.' },
        name: nameSchema,
      },
      required: ['host', 'username'],
    }),
  },
  {
    name: 'ssh_exec',
    description: 'Run one command in an open SSH session; returns real stdout, stderr (always ""), exitCode and '
      + 'exitCodeKnown. project required. Example: '
      + 'ssh_exec({project:"demo", sessionId:"ssh-1", command:"uname -a"}) → '
      + '{ok, stdout, stderr:"", exitCode, exitCodeKnown}.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        command: { type: 'string' },
        timeoutMs: { type: 'integer', description: 'Optional, ms.' },
      },
      required: ['sessionId', 'command'],
    }),
  },
  {
    name: 'ssh_close',
    description: 'Close an SSH terminal session. project is required (exact key). Example: '
      + 'ssh_close({project:"demo", sessionId:"ssh-1"}) → {ok, closed}.',
    inputSchema: withProject({ type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] }),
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
        sessionId: {
          type: 'string',
          description: 'Exactly one of sessionId/stableId.',
        },
        stableId: {
          type: 'string',
          description: 'Exactly one of sessionId/stableId.',
        },
        event: {
          type: 'string',
          enum: [...PRESENCE_EVENT_TYPES],
          default: 'online',
          description: 'Default online.',
        },
        afterCursor: {
          type: 'integer',
          minimum: 0,
          description: 'From event.cursor, not nextCursor.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 60000,
          default: 30000,
          description: '1..60000; default 30000.',
        },
      },
      required: [],
    }),
  },
  {
    name: 'serial_raw_read',
    description: 'Read raw RX bytes captured for a serial session (verbatim transport chunks, no decoding, no line '
      + 'splitting, TX excluded) as base64. project and sessionId required. byteOffset is a FILE offset in raw.bin, '
      + 'not a stream offset: start at 0 and pass nextOffset back until eof:true. maxBytes default 65536 '
      + '(1..1048576). streamBytes/persistedBytes/lostBytes/lostChunks/gaps describe capture loss. mode default '
      + '"base64"; explicit mode:"file" returns no bytes, only host-local absolute paths of raw.bin, raw.index.ndjson '
      + 'and raw.meta.json for a local agent. Host paths appear only with mode:"file"; the default response and '
      + 'every error never contain them. Never pass a path (sessions resolve by project scope only); fileRef is '
      + 'opaque. Errors include session/not-found. Example: serial_raw_read({project:"demo", sessionId:"serial-1", '
      + 'byteOffset:0}) → {ok, bytes:"<base64>", nextOffset, eof:false}.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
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
        mode: {
          type: 'string',
          enum: [...SERIAL_RAW_READ_MODES],
          default: 'base64',
          description: '"base64" (default) | "file" (host paths).',
        },
      },
      required: ['sessionId'],
    }),
  },
]);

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
  + 'firmware and an explicit offset, suspends the shared session while esptool runs, honors verify:false via '
  + '--no-verify, and relies on esptool default reset (no separate reset option). serial_wait waits for presence '
  + 'events on an existing session and never creates one; its afterCursor uses event.cursor, not '
  + 'serial_read.nextCursor. serial_raw_read returns base64 RX bytes by raw.bin file offset by default (raw, '
  + 'undecoded, TX excluded); follow nextOffset until eof and treat fileRef as opaque. Only an explicit '
  + 'mode:"file" returns host-local absolute paths of raw.bin, raw.index.ndjson and raw.meta.json for a local '
  + 'agent to read directly; the default response and every error never contain host paths. If a call returns host-not-running, the proxy may start the Host once; if that '
  + 'returns host-launch-failed, tell the owner and wait for their decision.';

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
});

/** 只校验顶层必填与类型：够挡住 agent 传错的参数，又不为一个工具长一段校验代码。 */
export function argumentProblem(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  for (const key of schema.required ?? []) {
    if (args[key] === undefined || args[key] === null) return `missing required argument ${key}`;
  }
  for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
    if (args[key] === undefined) continue;
    const check = TYPES[propertySchema.type];
    if (check !== undefined && !check(args[key])) return `argument ${key} must be ${propertySchema.type}`;
  }
  return null;
}

/**
 * schema 表达不了的跨字段规则：显式 `project`、serial_open 的 port 与间歇设备约束、
 * serial_wait 的 sessionId/stableId 二选一与取值范围。
 */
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
  const problem = argumentProblem(tool?.inputSchema, args);
  if (problem !== null) return problem;
  if (tool?.name === 'serial_open') {
    const policy = args?.presencePolicy;
    if (policy !== undefined && policy !== 'strict' && policy !== 'intermittent') {
      return 'argument presencePolicy must be "strict" or "intermittent"';
    }
    // 间歇会话可以只凭 stableId 等设备；严格会话必须有端口。
    if (policy !== 'intermittent' && (typeof args?.port !== 'string' || args.port.trim() === '')) {
      return 'missing required argument port';
    }
    return null;
  }
  if (tool?.name === 'serial_read') {
    if (args.maxLines !== undefined && (!Number.isInteger(args.maxLines) || args.maxLines <= 0)) {
      return 'argument maxLines must be a positive integer';
    }
    if (args.include !== undefined && !SERIAL_READ_INCLUDE_VALUES.includes(args.include)) {
      return `argument include must be one of ${SERIAL_READ_INCLUDE_VALUES.join(', ')}`;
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
    if (args.mode !== undefined && !SERIAL_RAW_READ_MODES.includes(args.mode)) {
      return `argument mode must be one of ${SERIAL_RAW_READ_MODES.join(', ')}`;
    }
  }
  if (tool?.name === 'serial_wait') {
    const hasSessionId = typeof args.sessionId === 'string' && args.sessionId.trim() !== '';
    const hasStableId = typeof args.stableId === 'string' && args.stableId.trim() !== '';
    if (hasSessionId === hasStableId) return 'exactly one of sessionId or stableId is required';
    if (args.event !== undefined && !PRESENCE_EVENT_TYPES.includes(args.event)) {
      return `argument event must be one of ${PRESENCE_EVENT_TYPES.join(', ')}`;
    }
    if (args.afterCursor !== undefined && (!Number.isInteger(args.afterCursor) || args.afterCursor < 0)) {
      return 'argument afterCursor must be a non-negative integer';
    }
    if (args.timeoutMs !== undefined
      && (!Number.isInteger(args.timeoutMs) || args.timeoutMs < 1 || args.timeoutMs > 60000)) {
      return 'argument timeoutMs must be an integer between 1 and 60000';
    }
  }
  return null;
}

/**
 * 工具调用 → `/rpc` 请求体。
 *
 * 参数映射按 §4.7：`port → path`、`text → data`（固定 `encoding:'utf8'`）、
 * `username → user`、`keyPath → identityFile`，`name` 其余同名透传。
 * 身份字段（`project`/`projectKey`/`agent`/`scope`）一律不从工具参数透传：
 * `project` 先映射为 `params.projectKey`（trim 后），其余三个直接剥掉，防 `/mcp` HTTP 直连注入。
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
      if (Object.hasOwn(params, 'keyPath')) {
        params.identityFile = params.keyPath;
        delete params.keyPath;
      }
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
export function mcpResult(result, toolName = undefined) {
  const error = result?.error ?? {};
  const isRawFlashSuccess = toolName === 'serial_flash' && result?.ok === true && result.value === undefined;
  const payload = result?.ok === true
    ? (isRawFlashSuccess ? { ok: true, ...result } : { ok: true, ...result.value })
    : failure(mcpErrorCode(error.code), error.message, { details: error.details });
  if (result?.ok === true && (toolName === 'serial_open' || Object.hasOwn(payload, 'warnings'))) {
    payload.warnings = [];
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...result?.ok === true ? {} : { isError: true },
  };
}
