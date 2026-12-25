/**
 * 独立主机的协议常量表——冻结契约 §2.1 §2.2 §4.1 §4.4 §4.5 §4.9 的唯一一份可 import 纯数据。
 *
 * 三个进程（主机、stdio 代理、壳主进程）
 * 同时读这一份：动作名、事件名、信封形状、协议版本、端点与超时。谁再抄一份字符串
 * 常量，一次改名就会在某一半静默失效（连不上、或认不出事件），所以名字只许从这里取。
 *
 * L0：只 import L0。
 */

// 流路径只存在一份（host/stream-paths.js），这里原样转出——禁止在这里再写字面量。
export { SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH } from './stream-paths.js';

/**
 * 主机对外协议版本，不是 MCP 协议版本。
 *
 * v2 的破坏性差异在错误面与字段值（`cli/*` 消失、`serial_open.warnings` 恒空、
 * `ssh_exec` 变成真实结果），按 §9.2 必须升版本。`/health`、管道 hello、
 * `host.status` 三处报的都是这一个数。
 */
export const PROTOCOL_VERSION = 3;

/**
 * MCP `initialize.protocolVersion` 接受的日期串，原样沿用 v0。
 *
 * 它和 `PROTOCOL_VERSION` 是两个东西：这里故意是字符串日期，写成数字 2 会让
 * 所有 agent 的 initialize 失败（§4.7 N2）。
 */
export const MCP_PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);

/** MCP 面 `initialize.serverInfo.version`；与主机代码版本无关（§4.7）。 */
export const MCP_SERVER_VERSION = '0.3.0';

/** P1/C1 DevSession 统一模型版本；与 PROTOCOL_VERSION 同时握手，跨版本壳/Host 一律拒绝。 */
export const DEV_SESSION_MODEL_VERSION = 1;

/** 主机 HTTP 端点（§4.1 端点表）。 */
export const ENDPOINTS = Object.freeze({
  HEALTH: '/health',
  RPC: '/rpc',
  CLIENT_REGISTER: '/client/register',
  EVENTS: '/events',
  MCP: '/mcp',
});

/** 监听地址与端口：回环、临时端口，真实端口只出现在发现文件里（§4.1）。 */
export const HOST_LISTEN_HOST = '127.0.0.1';
export const HOST_LISTEN_PORT = 0;

/** `/rpc` 的令牌请求头；WS 不能用自定义头，只能 `?token=`（§4.1）。 */
export const TOKEN_HEADER = 'x-skylight-token';
export const TOKEN_QUERY = 'token';

/**
 * `/rpc`（以及 `/mcp`）的操作上下文请求头（阶段 1B F2）。
 *
 * 它们**不是**请求体的键：`{action, params, client}` 的信封形状保持冻结（§4.1），操作号与
 * 期限只走 HTTP 头，缺省时行为与旧客户端逐字节相同。`operationId` 是调用方的请求号：
 * 主机用它登记进行中操作与已知终态，重试先核对参数摘要再回进行中/已知结果。
 * `deadlineAt` 是绝对毫秒时刻（同一台机器上的回环连接，时钟域相同）。
 */
export const OPERATION_ID_HEADER = 'x-skylight-operation-id';
export const OPERATION_DEADLINE_HEADER = 'x-skylight-deadline-at';
/** 请求号上限：超长按"没给"处理，免得一个头把登记表撑大。 */
export const OPERATION_ID_MAX_CHARS = 128;

/** `client.kind` 的全部取值；它只用于分类，不隐含任何权限（§4.1）。 */
export const CLIENT_KINDS = Object.freeze(['shell', 'mcp', 'cli']);

/** 请求、成功、失败三种信封的键（§4.1、§9.1 第 2 条）。 */
export const RPC_REQUEST_KEYS = Object.freeze(['action', 'params', 'client']);
export const RPC_SUCCESS_KEY = 'ok';
export const RPC_VALUE_KEY = 'value';
export const RPC_ERROR_KEY = 'error';
export const RPC_ERROR_KEYS = Object.freeze(['code', 'message']);
export const RPC_ERROR_OPTIONAL_KEYS = Object.freeze(['details']);

/** 事件帧信封（§4.5）：一行一帧，`seq` 跨类型全局单调。 */
export const EVENT_FRAME_KEYS = Object.freeze(['v', 'seq', 'at', 'type', 'data']);
export const EVENT_FRAME_VERSION = 1;
export const EVENT_REPLAY_RING_SIZE = 4096;
export const EVENT_REPLAY_WINDOW_MS = 15 * 60 * 1000;
export const EVENT_FRAME_MAX_BYTES = 256 * 1024;

/**
 * 30 个公开动作名（原 41 个中的 11 个 RETIRED 管理动作已按 U7 迁出到壳专用能力，
 * `ports.list`/`ssh.profiles.*`/`ssh.guard.*`/`ssh.hostkey.changes` 不再占公开表）。
 *
 * G4：动作名只许从这里取，`host/actions.js` 的登记表必须与这张表一一对应。
 */
export const ACTION_NAMES = Object.freeze({
  HOST: Object.freeze(['host.status', 'host.shutdown', 'host.window.show']),
  SESSIONS: Object.freeze([
    'sessions.list',
    'sessions.get',
    'sessions.activate',
    'sessions.rename',
    'sessions.close',
    'sessions.retry',
  ]),
  SERIAL: Object.freeze([
    'serial.open',
    'serial.write',
    'serial.read',
    'serial.snapshot',
    'serial.flash',
    'serial.wait',
    'serial.raw.read',
  ]),
  SSH: Object.freeze([
    'ssh.open',
    'ssh.write',
    'ssh.exec',
    'ssh.snapshot',
    'ssh.read',
    'ssh.wait',
    'ssh.interrupt',
    'ssh.resize',
  ]),
  LOGS: Object.freeze(['logs.sessions', 'logs.read', 'logs.prune', 'logs.settings', 'ssh.archive.get', 'ssh.archive.now']),
});

/** 30 个公开动作名的扁平顺序表（§4.4 表的阅读顺序，RETIRED 已迁出）。 */
export const ACTION_LIST = Object.freeze(Object.values(ACTION_NAMES).flat());

/**
 * 壳专用能力名冻结表（action: null、entries: ['shell']）：不是公开动作，不占
 * ACTION_LIST / MCP 工具面；旧 11 个 RETIRED 同名不再续命，壳仍需要的端口/SSH 只读
 * 与串口配置能力在这里以明确的新名字存在。
 */
export const SHELL_CAPABILITY_NAMES = Object.freeze({
  SERIAL_CONFIGURE: 'serial.configure',
  PORTS: 'shell.ports',
  SSH_PROFILES: 'shell.ssh.profiles',
  SSH_GUARD: 'shell.ssh.guard',
});

/**
 * 15 个事件名，E1–E15 顺序即 §4.5 表的顺序。
 *
 * 首帧恒为 `sessions.reset` 是 /events 的规则，与这张表的顺序无关；表在这里只定名字。
 */
export const EVENT_NAMES = Object.freeze([
  'host.state',
  'host.stopping',
  'host.stopped',
  'session.opening',
  'session.opened',
  'session.closing',
  'session.closed',
  'session.error',
  'session.state',
  'session.presence',
  'session.renamed',
  'session.active',
  'session.unread',
  'sessions.reset',
  'logs.pruned',
]);

/** 首帧事件名（§4.5 规则 2）。 */
export const RESET_EVENT_NAME = 'sessions.reset';

/**
 * 超时与去抖常量，全部来自契约正文。
 *
 * 它们以前散在启动器、会话服务、壳里各写一遍；同一件事（等多久算失败）有多个
 * 数字时，"为什么这次超时了"就没法回答了。
 */
export const TIMEOUTS = Object.freeze({
  /** L1/L2 连接与 hello 各 1.5s（§4.3）。 */
  PIPE_CONNECT_MS: 1500,
  PIPE_HELLO_MS: 1500,
  /** L3/L4 等就绪，到点 `host/start-timeout`（§4.3）；/health 轮询间隔 100ms。 */
  HOST_START_MS: 60_000,
  HOST_READY_POLL_MS: 100,
  /** L5 发现文件缺失但 /health 活着时重读一次（§4.3）。 */
  DISCOVERY_REREAD_MS: 1000,
  /** S4 关闭流程上限，到点发 `host.stopped{reason:'shutdown-timeout'}`（§4.3）。 */
  HOST_SHUTDOWN_MS: 60_000,
  /** `host.window.show` 的 30s spawn 去抖（§4.4 A）。 */
  WINDOW_SPAWN_DEBOUNCE_MS: 30_000,
  /** `serial.read` 的 waitMs 上限（§4.4 C），也是 MCP `serial_read` 的上限。 */
  SERIAL_READ_WAIT_MAX_MS: 30_000,
  /** `ssh.wait` 的 timeoutMs 上限（§4.4 D）。 */
  SSH_WAIT_MAX_MS: 60_000,
  /** `ssh.exec` 的 maxChars 默认值（§4.4 D 的 stdout 语义段）。 */
  SSH_EXEC_MAX_CHARS: 64 * 1024,
  /**
   * 一次 `/rpc` 的调用方等待上限（阶段 1B F2）。
   *
   * 缺省期限让"调用方停止等待"有明确时刻，而不是靠库/OS 的默认超时；到点后**调用方**不再
   * 等待，主机侧按操作类别收尾（烧录/关闭这类 `finish` 操作绝不在这里被粗暴中断）。
   */
  RPC_DEADLINE_MS: 300_000,
  /** 主机愿意接受的操作期限上限：调用方写得再大也只等到这里。 */
  RPC_DEADLINE_MAX_MS: 900_000,
  /** 默认等待设备上线时长（ms）；与总期限关系见 `operationDeadlineMs`。 */
  DEFAULT_WAIT_FOR_DEVICE_MS: 300_000,
  /** 总期限在「等上线 + 各阶段预算」之外保留的冗余（ms）。 */
  DEADLINE_MARGIN_MS: 10_000,
});

/**
 * 按调用参数动态计算代理/Host 统一操作总期限（阻断 2）：
 * 等上线 `waitForDeviceMs` + 准备/执行 `timeoutMs` + 恢复 `resumeTimeoutMs`
 * + 复位 `resetTimeoutMs` + 启动日志 `bootLogMs` + 余量；截断到主机上限。
 *
 * 工具内默认：waitForDeviceMs=0、timeoutMs=60000、resumeTimeoutMs=15000、
 * resetTimeoutMs=15000、bootLogMs=0；默认 waitForDeviceMs 取 300000，
 * 因此默认链路总期限为 410000ms，覆盖 300s 深睡 + 3s 窗口与全部后续阶段。
 */
export function operationDeadlineMs(params = {}) {
  const positive = (value, fallback) => (
    Number.isInteger(value) && value >= 0 ? value : fallback
  );
  const waitForDeviceMs = params.waitForDeviceMs === undefined
    ? TIMEOUTS.DEFAULT_WAIT_FOR_DEVICE_MS
    : positive(params.waitForDeviceMs, 0);
  const timeoutMs = positive(params.timeoutMs, 60_000);
  const resumeTimeoutMs = positive(params.resumeTimeoutMs, 15_000);
  const resetTimeoutMs = positive(params.resetTimeoutMs, 15_000);
  const bootLogMs = positive(params.bootLogMs, 0);
  const total = waitForDeviceMs + 60_000 + timeoutMs + resumeTimeoutMs + resetTimeoutMs
    + bootLogMs + TIMEOUTS.DEADLINE_MARGIN_MS;
  return Math.min(total, TIMEOUTS.RPC_DEADLINE_MAX_MS);
}

/**
 * `serial.read` / MCP `serial_read` 的 `include` 取值（§4.4 C）。
 *
 * 缺省 `both` 与旧回包逐字节相同；`text` 只是去掉 `events`，`events` 只是去掉
 * 顶层 `text`，其余字段（游标、行数、raw 摘要）一个不动。
 */
export const SERIAL_READ_INCLUDE_VALUES = Object.freeze(['text', 'events', 'both']);

/**
 * `serial.raw.read` / MCP `serial_raw_read` 的 `mode` 取值（§4.4 C）。
 *
 * 缺省 `base64` 是旧行为，且回包与错误消息都不含宿主路径；`file` 只在调用方
 * 显式要求时回宿主绝对路径，供本机 agent 直接读文件、不从 MCP 搬字节。
 */
export const SERIAL_RAW_READ_MODES = Object.freeze(['base64', 'file']);

/** 动作层判参数走这唯一一个码，不另写判据（§4.4 通用说明）。 */
export const VALIDATION_FAILED_CODE = 'session/validation-failed';

/** 越权专用的码：与绑定作用域冲突时用它，不是参数写错（§4.1 K3）。 */
export const SCOPE_REQUIRED_CODE = 'session/scope-required';
