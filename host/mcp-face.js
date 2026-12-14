/**
 * MCP 面：9 个工具的名字、参数 schema、`工具名 → 主机动作` 映射、结果与错误形状。
 *
 * 这是工具面唯一的一份定义（契约 §4.7、§9.1 第 8 条）：主机 `POST /mcp` 与 stdio
 * 代理都 import 这里，谁也不再抄第二份。L4，但只依赖 L0 的 `protocol.js` 与
 * `operation-result.js`——工具面不认识任何服务，也不认识会话。
 */
import { MCP_PROTOCOL_VERSIONS, MCP_SERVER_VERSION, ACTION_NAMES } from './protocol.js';
import { failure } from './operation-result.js';
import { DEFAULT_BAUD_RATE, DATA_BITS_VALUES, PARITY_VALUES, STOP_BITS_VALUES } from './serial-open-options.js';

/**
 * 串口 framing 枚举从 `serial-open-options.js` 取，不在这里再写一份数组。
 *
 * `parity` 只拼回 v0 的写法：MCP 面比串口词汇表多 `mark`/`space` 两个值，而这两个
 * 只会被 `serialport` 拒绝，不会让规则漂移；`dataBits`/`stopBits` 则与词汇表逐字相同。
 */
const PARITY_ENUM = [...PARITY_VALUES, 'mark', 'space'];

/** 工具名，顺序即 §4.7 表 1–9，也是 `tools/list` 交出去的顺序。 */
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

/**
 * 工具表（契约冻结）：名字、参数名、必填、枚举与 v0 逐字一致，只删了不再成立的
 * v0 limitation 段，并给两个 open 工具各加一个可选 `name`。
 */
export const TOOLS = Object.freeze([
  {
    name: 'serial_status',
    description: 'Report whether the Host is running and which serial/SSH sessions it holds for this '
      + 'project (each entry carries the device path, baud rate and state). Read-only. If the Host is not '
      + 'running this returns isError with code host-not-running; the proxy may try to start the Host once, '
      + 'and a failure to launch comes back as host-launch-failed. '
      + 'Example: serial_status({}) → { ok, host:{running}, sessions:[...] }. It is the check before '
      + `the open → write → read → close flow: serial_open({port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({sessionId,text:"help\\r\\n"}) → serial_read({sessionId}) → serial_close({sessionId}).',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'serial_list',
    description: 'List the serial and SSH sessions the Host holds for this project, exactly as the human '
      + 'panel sees them (pick a sessionId here instead of re-opening a port). Example: serial_list({}) → '
      + `{ ok, sessions:[...] }. Full flow: serial_open({port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({sessionId,text:"help\\r\\n"}) → serial_read({sessionId}) → serial_close({sessionId}).',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'serial_open',
    description: 'Open a serial port as a Host session shared with the human panel (never a second COM '
      + `handle). Example flow: serial_open({port: "COM3", baudRate: ${DEFAULT_BAUD_RATE}}) → `
      + 'serial_write({sessionId,text:"help\\r\\n"}) → serial_read({sessionId}) → serial_close({sessionId}). '
      + 'dataBits/stopBits/parity are applied to the port; omit them to open with the port defaults. '
      + 'name is an optional display name for the session in the panel. '
      + 'presencePolicy:"intermittent" plus stableId opens a session that waits for a device that comes '
      + 'and goes instead of failing when the port is absent. '
      + 'The result carries warnings, which is always an empty array in this version.',
    inputSchema: {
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
    },
  },
  {
    name: 'serial_write',
    description: 'Write text to an open serial session; the panel shows it as agent input. CR/LF is the '
      + "caller's job. Example flow: serial_open → serial_write({sessionId,text:\"help\\r\\n\"}) → "
      + 'serial_read({sessionId}) → serial_close({sessionId}).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        text: { type: 'string', description: 'UTF-8 text to write, e.g. "help\\r\\n".' },
      },
      required: ['sessionId', 'text'],
    },
  },
  {
    name: 'serial_read',
    description: 'Read session lines after an opaque cursor and return them as one text block plus the '
      + 'nextCursor to pass back on the next call. Example flow: serial_open → serial_write → '
      + 'serial_read({sessionId,cursor:0}) → serial_close({sessionId}); pass nextCursor in as cursor to '
      + 'get only new lines, or waitMs to block until something arrives.',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        cursor: { type: 'integer', description: 'Opaque cursor from the previous nextCursor; omit for all retained lines.' },
        maxBytes: { type: 'integer', description: 'Byte budget for text, default 8192, max 1048576; trimmed to whole lines.' },
        waitMs: { type: 'integer', description: 'How long to wait for new lines before returning, default 0, max 30000.' },
      },
      required: ['sessionId'],
    },
  },
  {
    name: 'serial_close',
    description: 'Close a serial session and hand the port back. Example flow: serial_open → serial_write → '
      + 'serial_read → serial_close({sessionId}).',
    inputSchema: { type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] },
  },
  {
    name: 'ssh_open',
    description: 'Open an SSH login terminal as a Host session shared with the human panel. '
      + 'name is an optional display name for the session in the panel. Example flow: '
      + 'ssh_open({host:"10.0.0.5",username:"root",keyPath:"C:\\\\keys\\\\id_ed25519"}) → '
      + 'ssh_exec({sessionId,command:"uname -a"}) → ssh_close({sessionId}).',
    inputSchema: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'Hostname or IP address.' },
        port: { type: 'integer', description: 'Optional, default 22.' },
        username: { type: 'string', description: 'Remote user.' },
        keyPath: { type: 'string', description: 'Optional identity file path; omit to use the Host managed key.' },
        name: nameSchema,
      },
      required: ['host', 'username'],
    },
  },
  {
    name: 'ssh_exec',
    description: 'Run one command in an open SSH session and return its real stdout, stderr, exitCode and '
      + 'exitCodeKnown. stderr is always empty: the command runs in the PTY, so stderr is merged into stdout. '
      + 'Example flow: ssh_open → ssh_exec({sessionId,command:"uname -a"}) → ssh_close({sessionId}).',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: sessionIdSchema,
        command: { type: 'string', description: 'One command line to run remotely.' },
        timeoutMs: { type: 'integer', description: 'Optional command timeout in milliseconds.' },
      },
      required: ['sessionId', 'command'],
    },
  },
  {
    name: 'ssh_close',
    description: 'Close an SSH terminal session. Example flow: ssh_open → ssh_exec → ssh_close({sessionId}).',
    inputSchema: { type: 'object', properties: { sessionId: sessionIdSchema }, required: ['sessionId'] },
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

/** MCP `initialize` 的 serverInfo：名字不变，版本随主机 `protocol=2` 升到 0.2.0。 */
export const SERVER_INFO = Object.freeze({ name: 'dsh-pane-serial', version: MCP_SERVER_VERSION });

export const PROTOCOL_VERSIONS = MCP_PROTOCOL_VERSIONS;

export const INSTRUCTIONS = 'Serial and SSH access always goes through the Host sessions the human panel '
  + 'shares; never open a second COM handle. serial_status only returns the sessions of your own project, '
  + 'and ssh_exec returns the real stdout and exitCode. If a call returns host-not-running, the proxy may '
  + 'start the Host once; if that returns host-launch-failed, tell the owner and wait for their decision.';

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

/** schema 表达不了的跨字段规则：serial_open 的 port 与间歇设备约束。 */
export function toolArgumentProblem(tool, args) {
  const problem = argumentProblem(tool?.inputSchema, args);
  if (problem !== null) return problem;
  if (tool?.name !== 'serial_open') return null;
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

/**
 * 工具调用 → `/rpc` 请求体。
 *
 * 参数映射按 §4.7：`port → path`、`text → data`（固定 `encoding:'utf8'`）、
 * `username → user`、`keyPath → identityFile`，`name` 其余同名透传；`project`/`agent`
 * 不进参数（K3：作用域由令牌决定）。
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} [args]
 */
export function rpcRequest(toolName, args = {}) {
  const action = TOOL_ACTIONS[toolName];
  if (action === undefined) throw new TypeError(`unknown tool ${String(toolName)}`);
  const params = { ...args };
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
 * @param {{ ok: boolean, value?: object, error?: object }} result 主机 `/rpc` 的回包
 * @param {string} [toolName] 有它才能知道要不要补 `warnings`
 */
export function mcpResult(result, toolName = undefined) {
  const error = result?.error ?? {};
  const payload = result?.ok === true
    ? { ok: true, ...result.value }
    : failure(mcpErrorCode(error.code), error.message, { details: error.details });
  if (result?.ok === true && (toolName === 'serial_open' || Object.hasOwn(payload, 'warnings'))) {
    payload.warnings = [];
  }
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    ...result?.ok === true ? {} : { isError: true },
  };
}
