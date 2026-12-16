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
import { FLASH_PARAMETERS, FLASH_TOOL_DESCRIPTION } from './flash-parameters.js';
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
  description: 'Required exact project key (workspace key) for this call. The Host compares it literally (no path normalization). Use the key shown by the panel or serial_list; the proxy exchanges it for a project-scoped token bound to this project.',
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
  description: 'Session id returned by serial_open or ssh_open.',
});

/** v2 唯一新增的参数：给会话起一个人看得懂的名字（可选，§4.7 D1）。 */
const nameSchema = Object.freeze({
  type: 'string',
  description: 'Optional display name for the session (1–40 characters after trimming); omit to keep the default.',
});

const SERIAL_WAIT_DESCRIPTION = 'Wait for a presence event (online, offline, ambiguous, or suspended) on an existing '
  + 'serial session, selected by sessionId or stableId in the required project. This waits on presence state '
  + 'transitions, not on log lines, and it never creates a session or opens a port. If the device may not have a '
  + 'session yet, first call serial_open with presencePolicy:"intermittent" plus stableId to keep an intermittent '
  + 'session, then call serial_wait on that session. event defaults to online. afterCursor is the presence event '
  + 'cursor: pass event.cursor from the previous serial_wait result to wait for a strictly newer matching event; do '
  + 'not pass serial_read.nextCursor, which is a line cursor in a different cursor space. When afterCursor is omitted '
  + 'and the current presence already matches, the call returns status:"current" immediately with observedAt (the '
  + 'Host observation time) and no event field. status:"event" is reserved for real presence transitions, and its '
  + 'event.timestamp is the recorded transition time, never the call time. timeoutMs defaults to 30000 (1..60000). '
  + 'Outcomes: status:"current" with observedAt, elapsedMs, state, presence and session; status:"event" with event '
  + '{cursor,type,timestamp,hostTime,clock:"host",port,state,presence,reason,lineCursor}, elapsedMs and session; '
  + 'status:"timeout" with timeout:true, elapsedMs, state, presence and session; or isError with session/closed when '
  + 'the session closes (details.status:"session-closed"). Errors also include session/not-found, device/ambiguous, '
  + 'session/aborted, session/cursor-expired and session/validation-failed. Example: serial_wait('
  + '{project:"C:\\\\work\\\\demo", sessionId:"serial-1", event:"online", afterCursor:6, timeoutMs:30000}) → '
  + '{ok:true, status:"event", event:{cursor:7, type:"online", ...}, elapsedMs:1820, session:{...}}.';

/**
 * 工具表（契约冻结）：名字、参数名、必填、枚举与 v0 逐字一致；v3 所有工具显式必填 `project`，
 * 追加 serial_flash 与 serial_wait。
 */
export const TOOLS = Object.freeze([
  {
    name: 'serial_status',
    description: 'Report whether the Host is running and which serial/SSH sessions it holds for this '
      + 'project (each entry carries the device path, baud rate and state). Read-only. project is required and '
      + 'selects the project scope. If the Host is not running this returns isError with code host-not-running; '
      + 'the proxy may try to start the Host once, and a failure to launch comes back as host-launch-failed. '
      + 'Example: serial_status({project:"C:\\\\work\\\\demo"}) → { ok, host:{running}, sessions:[...] }. It is '
      + 'the check before the open → write → read → close flow: '
      + `serial_open({project:"C:\\\\work\\\\demo", port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({project:"C:\\\\work\\\\demo", sessionId, text:"help\\r\\n"}) → '
      + 'serial_read({project:"C:\\\\work\\\\demo", sessionId}) → serial_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({ type: 'object', properties: {}, required: [] }),
  },
  {
    name: 'serial_list',
    description: 'List the serial and SSH sessions the Host holds for this project, exactly as the human '
      + 'panel sees them (pick a sessionId here instead of re-opening a port). project is required. '
      + 'Example: serial_list({project:"C:\\\\work\\\\demo"}) → { ok, sessions:[...] }. Full flow: '
      + `serial_open({project:"C:\\\\work\\\\demo", port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({project:"C:\\\\work\\\\demo", sessionId, text:"help\\r\\n"}) → '
      + 'serial_read({project:"C:\\\\work\\\\demo", sessionId}) → serial_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({ type: 'object', properties: {}, required: [] }),
  },
  {
    name: 'serial_open',
    description: 'Open a serial port as a Host session shared with the human panel (never a second COM '
      + 'handle). project is required and selects the project scope. Example flow: '
      + `serial_open({project:"C:\\\\work\\\\demo", port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({project:"C:\\\\work\\\\demo", sessionId, text:"help\\r\\n"}) → '
      + 'serial_read({project:"C:\\\\work\\\\demo", sessionId}) → serial_close({project:"C:\\\\work\\\\demo", sessionId}). '
      + 'dataBits/stopBits/parity are applied to the port; omit them to open with the port defaults. '
      + 'name is an optional display name for the session in the panel. '
      + 'presencePolicy:"intermittent" plus stableId opens a session that waits for a device that comes '
      + 'and goes instead of failing when the port is absent. '
      + 'The result carries warnings, which is always an empty array in this version.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        port: { type: 'string', description: 'Port path, e.g. "COM3".' },
        baudRate: { type: 'integer', description: `Baud rate, e.g. ${DEFAULT_BAUD_RATE}.` },
        dataBits: { type: 'integer', enum: [...DATA_BITS_VALUES], description: 'Optional, default 8.' },
        stopBits: { type: 'integer', enum: [...STOP_BITS_VALUES], description: 'Optional, default 1.' },
        parity: { type: 'string', enum: PARITY_ENUM, description: 'Optional, default "none".' },
        name: nameSchema,
        presencePolicy: {
          type: 'string',
          description: 'Optional: "strict" (default) or "intermittent". Intermittent keeps the session '
            + 'open across device absences and requires stableId.',
        },
        stableId: {
          type: 'string',
          description: 'Stable device identity (serial number or PnP id). Required when presencePolicy is '
            + '"intermittent"; the Host matches the device by it across appearances.',
        },
      },
      // port 的必填性取决于 presencePolicy（间歇会话可只凭 stableId 等设备），在
      // toolArgumentProblem 里判；schema 的静态 required 只留 baudRate。
      required: ['baudRate'],
    }),
  },
  {
    name: 'serial_write',
    description: 'Write text to an open serial session; the panel shows it as agent input. CR/LF is the '
      + "caller's job. project is required. Example flow: serial_open → "
      + 'serial_write({project:"C:\\\\work\\\\demo", sessionId, text:"help\\r\\n"}) → '
      + 'serial_read({project:"C:\\\\work\\\\demo", sessionId}) → serial_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        text: { type: 'string', description: 'UTF-8 text to write, e.g. "help\\r\\n".' },
      },
      required: ['sessionId', 'text'],
    }),
  },
  {
    name: 'serial_read',
    description: 'Read session lines after an opaque cursor and return them as one text block plus the '
      + 'nextCursor to pass back on the next call. project is required. Each returned line also appears in '
      + 'events (cursor, timestamp, hostTime, clock:"host", kind, port, source, text, optional truncated/detail); '
      + 'events.length equals lineCount. include selects the payload: "both" (default) returns text and events, '
      + '"text" omits events, "events" omits the top-level text while events[].text keeps each line. maxBytes is a '
      + 'whole-line budget: newlines count, complete lines are '
      + 'returned until the next would exceed it, and a first line over budget is truncated on a UTF-8 boundary '
      + 'with truncated:true. maxLines limits returned lines before the byte budget. The response also carries a '
      + 'raw summary ({available, fileRef, streamBytes, persistedBytes, lostBytes, lostChunks, gaps}) for the '
      + 'session\'s byte capture; use serial_raw_read to fetch those bytes. Example flow: serial_open → '
      + 'serial_write → serial_read({project:"C:\\\\work\\\\demo", sessionId, cursor:0}) → serial_close; pass '
      + 'nextCursor in as cursor to get only new lines, or waitMs to block until something arrives.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        cursor: { type: 'integer', description: 'Opaque cursor from the previous nextCursor; omit for all retained lines.' },
        maxBytes: {
          type: 'integer',
          description: 'Whole-line byte budget for the returned lines, default 8192, max 1048576; newlines count; a first line over budget is truncated on a UTF-8 boundary and marked truncated.',
        },
        maxLines: {
          type: 'integer',
          minimum: 1,
          description: 'Optional maximum number of returned lines (>0), applied before the maxBytes whole-line budget.',
        },
        waitMs: { type: 'integer', description: 'How long to wait for new lines before returning, default 0, max 30000.' },
        include: {
          type: 'string',
          enum: [...SERIAL_READ_INCLUDE_VALUES],
          default: 'both',
          description: 'Payload selection: "both" (default) returns text and events, "text" omits events, "events" omits the top-level text (events[].text still carries each line).',
        },
      },
      required: ['sessionId'],
    }),
  },
  {
    name: 'serial_close',
    description: 'Close a serial session and hand the port back. project is required. Example flow: serial_open → '
      + 'serial_write → serial_read → serial_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({ type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] }),
  },
  {
    name: 'ssh_open',
    description: 'Open an SSH login terminal as a Host session shared with the human panel. project is '
      + 'required. name is an optional display name for the session in the panel. Example flow: '
      + 'ssh_open({project:"C:\\\\work\\\\demo", host:"10.0.0.5", username:"root", '
      + 'keyPath:"C:\\\\keys\\\\id_ed25519"}) → '
      + 'ssh_exec({project:"C:\\\\work\\\\demo", sessionId, command:"uname -a"}) → '
      + 'ssh_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Hostname or IP address.' },
        port: { type: 'integer', description: 'Optional, default 22.' },
        username: { type: 'string', description: 'Remote user.' },
        keyPath: { type: 'string', description: 'Optional identity file path; omit to use the Host managed key.' },
        name: nameSchema,
      },
      required: ['host', 'username'],
    }),
  },
  {
    name: 'ssh_exec',
    description: 'Run one command in an open SSH session and return its real stdout, stderr, exitCode and '
      + 'exitCodeKnown. stderr is always empty: the command runs in the PTY, so stderr is merged into stdout. '
      + 'project is required. Example flow: ssh_open → '
      + 'ssh_exec({project:"C:\\\\work\\\\demo", sessionId, command:"uname -a"}) → '
      + 'ssh_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        command: { type: 'string', description: 'One command line to run remotely.' },
        timeoutMs: { type: 'integer', description: 'Optional command timeout in milliseconds.' },
      },
      required: ['sessionId', 'command'],
    }),
  },
  {
    name: 'ssh_close',
    description: 'Close an SSH terminal session. project is required. Example flow: ssh_open → ssh_exec → '
      + 'ssh_close({project:"C:\\\\work\\\\demo", sessionId}).',
    inputSchema: withProject({ type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] }),
  },
  {
    name: 'serial_flash',
    description: FLASH_TOOL_DESCRIPTION,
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
          description: 'Target serial session id in the caller project. Provide exactly one of sessionId or stableId.',
        },
        stableId: {
          type: 'string',
          description: 'Stable device id to find an existing serial session in the caller project (never creates one). Provide exactly one of sessionId or stableId.',
        },
        event: {
          type: 'string',
          enum: [...PRESENCE_EVENT_TYPES],
          default: 'online',
          description: 'Presence event to wait for; defaults to online.',
        },
        afterCursor: {
          type: 'integer',
          minimum: 0,
          description: 'Presence event cursor from a previous serial_wait event.cursor; only events with cursor strictly greater are matched. Omit to start from now. Do not pass serial_read.nextCursor.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1,
          maximum: 60000,
          default: 30000,
          description: 'Wait timeout in milliseconds, 1..60000; defaults to 30000.',
        },
      },
      required: [],
    }),
  },
  {
    name: 'serial_raw_read',
    description: 'Read a page of raw RX bytes captured for a serial session (verbatim transport.onData chunks, '
      + 'no decoding, no line splitting, TX excluded) as base64. project and sessionId are required. '
      + 'byteOffset is a FILE offset in raw.bin, not a stream offset; start at 0 and pass nextOffset back until '
      + 'eof:true. maxBytes defaults to 65536 (1..1048576). streamBytes/persistedBytes/lostBytes/lostChunks/gaps '
      + 'describe capture loss: gaps are logical stream ranges whose bytes were never persisted, so the returned '
      + 'bytes may be shorter than the stream range they cover. mode defaults to "base64"; an explicit mode:"file" '
      + 'returns no bytes, only the host-local absolute paths of raw.bin, raw.index.ndjson and raw.meta.json plus '
      + 'the same counters, for a local agent to read the files directly. Paths appear only with mode:"file" and '
      + 'are for local agents only; the default response and every error never contain host paths. Never pass a '
      + 'path: sessions are resolved by project scope only. The fileRef is opaque; never turn it into a host '
      + 'path. Works for open and closed sessions of the caller project. Example: serial_raw_read({'
      + 'project:"C:\\\\work\\\\demo", sessionId:"serial-1", byteOffset:0, maxBytes:65536}) → '
      + '{ ok, bytes:"<base64>", nextOffset, eof:false, ... }.',
    inputSchema: withProject({
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        byteOffset: {
          type: 'integer',
          minimum: 0,
          default: 0,
          description: 'Start offset in raw.bin (file offset, 0-based); use nextOffset from the previous page.',
        },
        maxBytes: {
          type: 'integer',
          minimum: 1,
          maximum: 1048576,
          default: 65536,
          description: 'Maximum bytes to return, 1..1048576; defaults to 65536.',
        },
        mode: {
          type: 'string',
          enum: [...SERIAL_RAW_READ_MODES],
          default: 'base64',
          description: 'Response form: "base64" (default) returns a bytes page and never host paths; "file" returns host-local absolute paths of raw.bin, raw.index.ndjson and raw.meta.json for a local agent, with no base64 payload.',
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
