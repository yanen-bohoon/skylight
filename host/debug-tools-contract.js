/**
 * 明窗 Debug 五工具 v2.0 的冻结词汇（L0）。
 *
 * 五个公开 MCP 工具各自有独立名字与独立动作；它们**不**并入一个万能 `debug`
 * 命令串，也不占用既有 41 个公开动作的位置。动作名只在这里出现一次：MCP 面、
 * 动作分派行与测试都从这里取，避免三个地方各写一份字符串。
 *
 * 错误码采用 v2.0 第 2 节的建议集合（`invalid_argument` … `restore_failed`）。
 * 五工具在自己的边界上把内部 `device/*` / `session/*` 码显式映射一次；v1.3 起
 * 旧 D1/D4 壳入口已删除，不再保留旧入口的错误码兼容分支。
 *
 * L0：不 import 任何 host 服务，只放常量与小工具。
 */

/** 五个公开工具名，顺序即 `tools/list` 中追加的顺序。 */
export const DEBUG_TOOL_NAMES = Object.freeze([
  'debug_session',
  'debug_inspect',
  'debug_control',
  'debug_trace',
  'debug_experiment',
]);

/** 工具名 → 独立动作名。一个工具一个动作；没有第六个万能入口。 */
export const DEBUG_TOOL_ACTIONS = Object.freeze({
  debug_session: 'debug.session',
  debug_inspect: 'debug.inspect',
  debug_control: 'debug.control',
  debug_trace: 'debug.trace',
  debug_experiment: 'debug.experiment',
});

/** 五个动作名的扁平表（阅读顺序 = 工具顺序）。 */
export const DEBUG_ACTION_LIST = Object.freeze(Object.values(DEBUG_TOOL_ACTIONS));

/** v2.0 §2 的建议错误码；`cancelled` 是本仓库对“调用方取消”的补充，语义不与前者冲突。 */
export const DEBUG_ERROR_CODES = Object.freeze([
  'invalid_argument',
  'unsupported',
  'permission_denied',
  'request_conflict',
  'busy',
  'stale_session',
  'stale_stop',
  'needs_halt',
  'unsafe_read',
  'not_captured',
  'expired',
  'timeout',
  'disconnected',
  'state_unknown',
  'restore_failed',
  'cancelled',
]);

/** 每个工具允许的动作词表；服务在触碰任何资源前先按这张表判。 */
export const DEBUG_ACTIONS = Object.freeze({
  debug_session: Object.freeze(['probes', 'open', 'launch', 'attach', 'state', 'capabilities', 'close']),
  debug_inspect: Object.freeze(['read']),
  debug_control: Object.freeze([
    'plan', 'capture', 'halt', 'resume', 'reset', 'step',
    'breakpoint_set', 'breakpoint_remove', 'watchpoint_set', 'watchpoint_remove',
  ]),
  debug_trace: Object.freeze(['start', 'status', 'read', 'stop']),
  debug_experiment: Object.freeze(['plan', 'start', 'status', 'result', 'cancel']),
});

/**
 * 调试并发不设固定会话台数上限：有界准入由实际可用探针、独立控制端口组与 Host
 * 资源预算共同决定（见 debug-tool-service 的预占/准入实现）。这里只保留显式配置入口
 * 与预算依据常量；构造参数 `sessionBudget` / `portGroupBudget` 可覆盖，未配置时按
 * Host 实际资源推导，不拍脑袋写死台数。
 */
export const DEBUG_RESOURCE_ADMISSION = Object.freeze({
  sessionBudgetEnv: 'SKYLIGHT_DEBUG_SESSION_BUDGET',
  portGroupBudgetEnv: 'SKYLIGHT_DEBUG_PORT_GROUP_BUDGET',
  // 每个调试会话对应一个 OpenOCD 子进程与独立的本机控制端口组；预算推导时按每会话
  // 保守预留 256 MiB 内存与 1 个并行单元（CPU 并行度）计量。
  memoryBytesPerSession: 256 * 1024 * 1024,
});

/** 五个工具共用的上限；超过时在触碰硬件前拒绝（不含固定调试会话台数上限）。 */
export const DEBUG_LIMITS = Object.freeze({
  maxSnapshots: 16,
  snapshotTtlMs: 10 * 60 * 1000,
  maxItems: 32,
  maxRegistersPerItem: 16,
  maxMemoryBytesPerItem: 256,
  maxCaptureBytes: 4096,
  maxCaptureItems: 24,
  pauseBudgetDefaultMs: 1500,
  pauseBudgetMaxMs: 5000,
  maxTracesPerSession: 2,
  maxTraceEvents: 4096,
  maxTraceRead: 512,
  traceDurationDefaultMs: 30_000,
  traceDurationMaxMs: 600_000,
  planTtlMs: 5 * 60 * 1000,
  // S10 历史保留预算：活动任务与历史字节分开计量；历史按 TTL 与全局字节/条数封顶。
  maxRetainedTraces: 64,
  maxRetainedPlans: 64,
  maxRetainedExperiments: 64,
  maxHistoryBytes: 1024 * 1024,
  traceRetentionMs: 5 * 60 * 1000,
  experimentRetentionMs: 5 * 60 * 1000,
  planRetentionMs: 5 * 60 * 1000,
  // S9 迟到审计窗口：终态后同帧/短窗口内的迟到事件单独记账，不改写已冻结样本。
  experimentLateAuditWindowMs: 1_000,
  requestCacheSize: 64,
  closedSessionCacheSize: 16,
  maxStopEvents: 32,
  maxBreakpointsOwned: 16,
  maxWatchpointsOwned: 8,
});

/**
 * `debug_session.probes` 的五种枚举状态（响应 `enumeration.state`、capabilities 与 docs 同源）：
 *  1. `debug-disabled`：调试门未启用，**未执行**枚举（不是没有探针）；
 *  2. `no-probe`：已执行只读系统枚举，没有发现可用探针；
 *  3. `unauthorized`：发现设备但当前项目/设备没有连接授权；
 *  4. `connectable`：发现可用探针，可显式发起 open（仍需显式授权）；
 *  5. `target-offline`：已有目标串口会话但当前离线/深睡，枚举不到探针（等待自动重连）。
 */
export const DEBUG_PROBE_ENUMERATION_STATES = Object.freeze({
  'debug-disabled': Object.freeze({
    executed: false,
    meaning: '调试门未启用，未执行探针枚举；不代表没有探针或驱动异常',
  }),
  'no-probe': Object.freeze({
    executed: true,
    meaning: '已执行只读系统枚举，未发现可用探针',
  }),
  unauthorized: Object.freeze({
    executed: true,
    meaning: '已发现设备，但当前项目/设备没有连接授权；不是没有探针',
  }),
  connectable: Object.freeze({
    executed: true,
    meaning: '已发现可用探针，可显式发起 debug_session.open（仍需显式授权）',
  }),
  'target-offline': Object.freeze({
    executed: true,
    meaning: '已有目标串口会话但当前离线/深睡，系统枚举不到探针；等待自动重连，不要判定为无探针或驱动异常',
  }),
});

/**
 * 隔离调试门与 `debug_session` 关键引用的机器可读契约（L0 单一事实源）。
 * - 门禁保留 `SKYLIGHT_DEBUG_OPENOCD=1` + 隔离 `SKYLIGHT_HOME` + 绝对路径 `SKYLIGHT_OPENOCD_PATH`，
 *   不提供一键绕过；
 * - 零人工审批：Host 从项目令牌自动授权，`grantRef` 既非必填也不被接受；
 * - `profileRef`：`open`/`launch`/`attach` 必填，支持 `esp32s3` 与 `stm32u5a5`；
 * - `elfRef`：`launch`/`attach` 必填，`open` 可选（仅符号查询需要），须来自受控 ELF 配置表。
 */
export const DEBUG_GATE_REQUIREMENTS = freezeDeep({
  enabledFlag: 'SKYLIGHT_DEBUG_OPENOCD',
  enabledValue: '1',
  isolatedHomeEnv: 'SKYLIGHT_HOME',
  openOcdPathEnv: 'SKYLIGHT_OPENOCD_PATH',
  forbiddenFlag: 'SKYLIGHT_DEBUG_SIM',
  requiredEnv: [
    'SKYLIGHT_DEBUG_OPENOCD=1',
    'SKYLIGHT_HOME=<isolated-abs-dir>',
    'SKYLIGHT_OPENOCD_PATH=<abs-path>',
  ],
  enableHint: 'SKYLIGHT_DEBUG_OPENOCD=1 + isolated SKYLIGHT_HOME + SKYLIGHT_OPENOCD_PATH',
  minimalCalls: {
    probes: { project: '<project>', action: 'probes' },
    open: {
      project: '<project>',
      action: 'open',
      requestId: '<req-id>',
      deviceRef: '<device-ref>',
      probeRef: '<probe-ref>',
      profileRef: 'esp32s3',
    },
    launch: {
      project: '<project>',
      action: 'launch',
      requestId: '<req-id>',
      deviceRef: '<device-ref>',
      probeRef: '<probe-ref>',
      profileRef: 'esp32s3',
      elfRef: '<elf-ref>',
    },
    attach: {
      project: '<project>',
      action: 'attach',
      requestId: '<req-id>',
      deviceRef: '<device-ref>',
      probeRef: '<probe-ref>',
      profileRef: 'esp32s3',
      elfRef: '<elf-ref>',
    },
  },
  refs: {
    grantRef: {
      required: false,
      accepted: false,
      mode: 'host-token-auto',
      note: 'Host auto-authorizes from project token; do not pass grantRef',
    },
    profileRef: {
      requiredFor: ['open', 'launch', 'attach'],
      enum: ['esp32s3', 'stm32u5a5'],
    },
    elfRef: {
      requiredFor: ['launch', 'attach'],
      optionalFor: ['open'],
      source: 'controlled-elf-registry',
    },
  },
});

/** `debug_control` 的动作名（阅读顺序 = tools/list enum 顺序）。 */
export const DEBUG_CONTROL_ACTION_NAMES = DEBUG_ACTIONS.debug_control;

/**
 * 各控制动作在短时在线窗口内的保守时间预算（毫秒）。
 *
 * 只用于执行前的在线窗口预检警告，不是硬质执行门禁；真实连接/授权仍由显式门与
 * grant 决定，预检绝不自动 reset/halt/改固件，也不放宽授权。
 */
export const DEBUG_CONTROL_ESTIMATED_DURATION_MS = Object.freeze({
  plan: 0,
  capture: 1500,
  halt: 500,
  resume: 500,
  reset: 1000,
  step: 500,
  breakpoint_set: 500,
  breakpoint_remove: 500,
  watchpoint_set: 500,
  watchpoint_remove: 500,
});

/** `plan.actionName` 可规划的控制动作（不含 plan 自身）；也是 tools/list actionName 的枚举。 */
export const DEBUG_CONTROL_PLAN_ACTION_NAMES = Object.freeze(
  DEBUG_CONTROL_ACTION_NAMES.filter((name) => name !== 'plan'),
);

/**
 * `debug_control` 逐 action 的单一同源定义（L0）：允许参数、必填参数、别名、默认值、
 * 取值约束与授权要求都在这里写一次。
 *
 * 使用方：
 *  - `host/mcp-face.js`：`tools/list` 的 per-action `oneOf` 分支与工具层参数校验；
 *  - `host/debug-tool-service.js`：后端动作的 unknown/required/别名/默认值/约束校验；
 *  - `debug_session.capabilities.parameters.controlActions`：能力查询直接透出这张表；
 *  - `docs/MCP-TOOLS.md`：逐 action 参数表与文档说明。
 *
 * 约束字段：`enum`（非法 → invalid_argument；`unsupported`/`unsupportedOthers` 命中 →
 * unsupported）、`pattern`、`minimum`/`maximum`、`normalize`（别名值归一）、`reason`/`message`。
 * `authorization` 声明 Host 自动判定的绑定动作/影响；判定由项目令牌作用域、
 * 真实发展目标、动作影响与有效期/撤权记录在后端执行，不自报批准、不索要人工 grantRef。
 */
function freezeDeep(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeDeep(child);
  return Object.freeze(value);
}

const CORE0_CONSTRAINT = {
  enum: [0, 1],
  unsupported: [1],
  unsupportedReason: 'core-not-examined',
  unsupportedMessage: 'CPU1 未确认可达，只支持 CPU0',
  reason: 'core-invalid',
  message: 'core 必须是 0 或 1',
};

export const DEBUG_CONTROL_ACTIONS = freezeDeep({
  plan: {
    allowed: ['devSessionId', 'generation', 'core', 'include', 'actionName'],
    required: [],
    oneOfRequired: [],
    aliases: {},
    defaults: { actionName: 'capture' },
    constraints: {
      core: CORE0_CONSTRAINT,
      actionName: {
        enum: DEBUG_CONTROL_PLAN_ACTION_NAMES,
        reason: 'action-name-invalid',
        message: `actionName 必须是 ${DEBUG_CONTROL_PLAN_ACTION_NAMES.join(' / ')} 之一`,
      },
    },
    authorization: null,
  },
  capture: {
    allowed: [
      'requestId', 'devSessionId', 'generation', 'runId', 'stopId', 'core', 'include', 'resume',
      'maxPauseMs', 'maxItems', 'maxBytes',
    ],
    required: ['requestId', 'devSessionId', 'include'],
    oneOfRequired: [],
    aliases: {},
    defaults: {
      core: 0,
      resume: 'if_running',
      maxPauseMs: DEBUG_LIMITS.pauseBudgetDefaultMs,
      maxItems: DEBUG_LIMITS.maxItems,
      maxBytes: DEBUG_LIMITS.maxCaptureBytes,
    },
    constraints: {
      core: CORE0_CONSTRAINT,
      resume: {
        enum: ['if_running'],
        reason: 'resume-policy-unsupported',
        message: 'resume 必须是 if_running',
      },
      maxPauseMs: {
        minimum: 50,
        maximum: DEBUG_LIMITS.pauseBudgetMaxMs,
        reason: 'pause-budget',
        message: `maxPauseMs 必须是 50–${DEBUG_LIMITS.pauseBudgetMaxMs}`,
      },
      maxItems: {
        minimum: 1,
        maximum: DEBUG_LIMITS.maxItems,
        reason: 'items-limit',
        message: `maxItems 必须是 1–${DEBUG_LIMITS.maxItems}`,
      },
      maxBytes: {
        minimum: 4,
        maximum: DEBUG_LIMITS.maxCaptureBytes,
        reason: 'bytes-limit',
        message: `maxBytes 必须是 4–${DEBUG_LIMITS.maxCaptureBytes}`,
      },
    },
    authorization: { grantAction: 'capture', impact: 'capture', cleanupAction: 'cleanup' },
  },
  halt: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'expectedState', 'runId', 'stopId'],
    required: ['requestId', 'devSessionId'],
    oneOfRequired: [],
    aliases: {},
    defaults: { core: 0 },
    constraints: { core: CORE0_CONSTRAINT },
    authorization: { grantAction: 'halt', impact: 'control' },
  },
  resume: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'stopId', 'runId'],
    required: ['requestId', 'devSessionId'],
    oneOfRequired: [],
    aliases: {},
    defaults: { core: 0 },
    constraints: { core: CORE0_CONSTRAINT },
    authorization: { grantAction: 'resume', impact: 'control' },
  },
  reset: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'resetType', 'type', 'expectedState', 'runId'],
    required: ['requestId', 'devSessionId'],
    oneOfRequired: [['resetType', 'type']],
    aliases: { resetType: ['type'] },
    defaults: { core: 0 },
    constraints: {
      core: CORE0_CONSTRAINT,
      resetType: {
        enum: ['halt', 'run', 'init'],
        reason: 'reset-type-invalid',
        message: 'reset 需要 resetType: halt | run | init',
      },
      expectedState: {
        enum: ['halted', 'running', 'unknown'],
        reason: 'expected-state-invalid',
        message: 'expectedState 必须是 halted / running / unknown',
      },
    },
    authorization: { grantAction: 'reset', impact: 'reset' },
  },
  step: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'level', 'stepLevel', 'stopId', 'runId'],
    required: ['requestId', 'devSessionId'],
    oneOfRequired: [],
    aliases: { level: ['stepLevel'] },
    defaults: { core: 0, level: 'instruction' },
    constraints: {
      core: CORE0_CONSTRAINT,
      level: {
        enum: ['instruction', 'source'],
        unsupported: ['source'],
        unsupportedReason: 'source-level-step-requires-dwarf',
        unsupportedMessage: '源码级 step 需要 DWARF 行表，当前未解析；拒绝静默降级为指令级',
        reason: 'step-level-invalid',
        message: 'level 必须是 instruction 或 source',
      },
    },
    authorization: { grantAction: 'step', impact: 'step' },
  },
  breakpoint_set: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'address', 'length', 'type', 'kind', 'runId'],
    required: ['requestId', 'devSessionId', 'address'],
    oneOfRequired: [],
    aliases: { type: ['kind'] },
    defaults: { core: 0, length: 4, type: 'hw' },
    constraints: {
      core: CORE0_CONSTRAINT,
      address: {
        pattern: '^0x[0-9a-fA-F]+$',
        reason: 'breakpoint-address-invalid',
        message: '断点地址无效：address must be hex (0x...)',
      },
      length: {
        enum: [2, 4],
        reason: 'breakpoint-length-invalid',
        message: 'breakpoint length must be 2 or 4',
      },
      type: {
        enum: ['hw'],
        unsupportedOthers: {
          reason: 'software-breakpoint-not-allowed',
          message: '只允许硬件断点；软件断点会改写内存数据',
        },
        reason: 'breakpoint-type-invalid',
        message: 'breakpoint type 只支持 hw',
      },
    },
    authorization: { grantAction: 'breakpoint', impact: 'breakpoint' },
  },
  breakpoint_remove: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'handle', 'runId'],
    required: ['requestId', 'devSessionId', 'handle'],
    oneOfRequired: [],
    aliases: {},
    defaults: { core: 0 },
    constraints: { core: CORE0_CONSTRAINT },
    authorization: { grantAction: 'breakpoint', impact: 'breakpoint' },
  },
  watchpoint_set: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'address', 'length', 'width', 'access', 'type', 'runId'],
    required: ['requestId', 'devSessionId', 'address'],
    oneOfRequired: [],
    aliases: { length: ['width'], access: ['type'] },
    defaults: { core: 0, length: 4, access: 'w' },
    constraints: {
      core: CORE0_CONSTRAINT,
      address: {
        pattern: '^0x[0-9a-fA-F]+$',
        reason: 'watchpoint-address-invalid',
        message: 'watchpoint address 必须是 hex (0x...)',
      },
      length: {
        enum: [1, 2, 4],
        reason: 'watchpoint-length-invalid',
        message: 'watchpoint length 必须是 1/2/4',
      },
      access: {
        enum: ['r', 'w', 'a'],
        normalize: { rw: 'a' },
        reason: 'watchpoint-access-invalid',
        message: 'watchpoint access 必须是 r / w / a',
      },
    },
    authorization: { grantAction: 'watchpoint', impact: 'watchpoint' },
  },
  watchpoint_remove: {
    allowed: ['requestId', 'devSessionId', 'generation', 'core', 'handle', 'runId'],
    required: ['requestId', 'devSessionId', 'handle'],
    oneOfRequired: [],
    aliases: {},
    defaults: { core: 0 },
    constraints: { core: CORE0_CONSTRAINT },
    authorization: { grantAction: 'watchpoint', impact: 'watchpoint' },
  },
});

/**
 * 五工具逐 action 的单一同源定义（L0）：允许参数、必填参数、别名、默认值与约束只写一次。
 *
 * 与 `DEBUG_CONTROL_ACTIONS` 同构，供 `host/mcp-face.js` 生成所有五工具的 `tools/list`
 * per-action `oneOf` 分支（const + required + 允许属性 + additionalProperties:false），
 * 并由 `host/debug-tool-service.js`、`capabilities.parameters` 与 `docs/MCP-TOOLS.md` 共用。
 * 每条目字段：`allowed` / `required` / `oneOfRequired` / `aliases` / `defaults` / `constraints` /
 * `authorization`。`required` 不含人工 grantRef（授权由后端自动判定）。
 */
export const DEBUG_FIVE_TOOL_ACTIONS = freezeDeep({
  debug_session: {
    probes: { allowed: [], required: [], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    open: {
      allowed: ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef', 'onClose', 'workspaceDevSessionId', 'accessPolicy', 'securityPolicy'],
      required: ['requestId', 'deviceRef', 'probeRef', 'profileRef'],
      oneOfRequired: [], aliases: {},
      defaults: { onClose: 'leave' },
      constraints: {
        profileRef: {
          enum: ['esp32s3', 'stm32u5a5'],
          unsupportedOthers: { reason: 'profile-unsupported', message: '不支持的调试配置' },
          reason: 'profile-unsupported',
          message: '不支持的调试配置',
        },
        onClose: { enum: ['leave', 'resume_if_host_paused'], unsupported: [], reason: 'on-close-invalid', message: 'onClose 必须是 leave / resume_if_host_paused' },
      },
      authorization: { grantAction: 'connect', impact: 'control' },
    },
    launch: {
      allowed: ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef', 'onClose', 'workspaceDevSessionId', 'flash', 'accessPolicy', 'securityPolicy'],
      required: ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef'],
      oneOfRequired: [], aliases: {},
      defaults: { onClose: 'leave' },
      constraints: {
        profileRef: {
          enum: ['esp32s3', 'stm32u5a5'],
          unsupportedOthers: { reason: 'profile-unsupported', message: '不支持的调试配置' },
          reason: 'profile-unsupported',
          message: '不支持的调试配置',
        },
        onClose: { enum: ['leave', 'resume_if_host_paused'], unsupported: [], reason: 'on-close-invalid', message: 'onClose 必须是 leave / resume_if_host_paused' },
      },
      authorization: { grantAction: 'connect', impact: 'control', flashGrantAction: 'flash', flashImpact: 'write' },
    },
    attach: {
      allowed: ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef', 'onClose', 'workspaceDevSessionId', 'accessPolicy', 'securityPolicy'],
      required: ['requestId', 'deviceRef', 'probeRef', 'profileRef', 'elfRef'],
      oneOfRequired: [], aliases: {},
      defaults: { onClose: 'leave' },
      constraints: {
        profileRef: {
          enum: ['esp32s3', 'stm32u5a5'],
          unsupportedOthers: { reason: 'profile-unsupported', message: '不支持的调试配置' },
          reason: 'profile-unsupported',
          message: '不支持的调试配置',
        },
        onClose: { enum: ['leave', 'resume_if_host_paused'], unsupported: [], reason: 'on-close-invalid', message: 'onClose 必须是 leave / resume_if_host_paused' },
      },
      authorization: { grantAction: 'connect', impact: 'control' },
    },
    state: { allowed: ['devSessionId', 'generation', 'refresh'], required: ['devSessionId'], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    capabilities: { allowed: ['devSessionId', 'generation'], required: [], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    close: { allowed: ['devSessionId', 'generation', 'reason'], required: ['devSessionId'], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
  },
  debug_inspect: {
    read: {
      allowed: ['snapshotId', 'devSessionId', 'generation', 'items', 'live', 'runId', 'stopId'],
      required: ['items'],
      oneOfRequired: [], aliases: {}, defaults: {}, constraints: {},
      authorization: { grantAction: 'inspect', impact: 'read' },
    },
  },
  debug_control: DEBUG_CONTROL_ACTIONS,
  debug_trace: {
    start: {
      allowed: ['requestId', 'devSessionId', 'generation', 'source', 'streamRef', 'filter', 'durationMs', 'maxEvents', 'intervalMs'],
      required: ['requestId', 'devSessionId', 'source', 'streamRef'],
      oneOfRequired: [], aliases: {}, defaults: {},
      constraints: {
        source: {
          enum: ['serial_event', 'rtt', 'swo'],
          unsupported: ['rtt', 'swo'],
          unsupportedReason: 'trace-source-unavailable',
          unsupportedMessage: 'trace 来源不可用',
          reason: 'trace-source-invalid',
          message: 'source 必须是 serial_event',
        },
      },
      authorization: { grantAction: 'trace', impact: 'trace' },
    },
    status: { allowed: ['traceId'], required: ['traceId'], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    read: { allowed: ['traceId', 'after', 'limit'], required: ['traceId'], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    stop: { allowed: ['traceId'], required: ['traceId'], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
  },
  debug_experiment: {
    plan: {
      allowed: ['devSessionId', 'generation', 'trigger', 'collect', 'compare', 'repeat', 'timeoutMs', 'onGap'],
      required: ['devSessionId', 'trigger', 'collect', 'compare'],
      oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null,
    },
    start: {
      allowed: ['planId', 'devSessionId', 'generation', 'requestId'],
      required: [],
      oneOfRequired: [], aliases: {}, defaults: {}, constraints: {},
      authorization: { grantAction: 'experiment', impact: 'experiment' },
    },
    status: { allowed: ['planId', 'experimentId'], required: [], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    result: { allowed: ['experimentId', 'planId'], required: [], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
    cancel: { allowed: ['planId', 'experimentId'], required: [], oneOfRequired: [], aliases: {}, defaults: {}, constraints: {}, authorization: null },
  },
});

const CONTROL_TEXT = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

/** 取 action 的有效参数值：主名 → 别名（按表顺序）→ 默认值。 */
export function debugFiveToolValue(toolName, action, params, key) {
  const table = Object.hasOwn(DEBUG_FIVE_TOOL_ACTIONS, toolName) ? DEBUG_FIVE_TOOL_ACTIONS[toolName] : undefined;
  const entry = table !== undefined && Object.hasOwn(table, action) ? table[action] : undefined;
  if (entry === undefined) return undefined;
  const source = params !== null && typeof params === 'object' ? params : {};
  if (source[key] !== undefined && source[key] !== null) return source[key];
  for (const alias of entry.aliases[key] ?? []) {
    if (source[alias] !== undefined && source[alias] !== null) return source[alias];
  }
  return entry.defaults[key];
}

export function debugControlValue(action, params, key) {
  return debugFiveToolValue('debug_control', action, params, key);
}

export function debugControlActionProblem(params) {
  return debugFiveToolActionProblem('debug_control', params);
}

function controlRequiredProblem(toolName, action, key) {
  if (key === 'requestId') return { reason: 'request-id-required', message: `${action} 需要 requestId` };
  if (key === 'devSessionId') return { reason: 'session-id-required', message: 'devSessionId 必须是非空字符串' };
  if (key === 'include') return { reason: 'include-required', message: 'capture 需要非空 include' };
  if (key === 'handle') return { reason: 'handle-required', message: `${action} 需要 handle` };
  if (key === 'address') {
    return {
      reason: action === 'watchpoint_set' ? 'watchpoint-address-invalid' : 'breakpoint-address-invalid',
      message: `${action} 需要 address（hex 0x...）`,
    };
  }
  if (key === 'items') return { reason: 'items-required', message: 'read 需要非空 items' };
  if (key === 'profileRef') return { reason: 'profile-ref-required', message: `${action} 需要 profileRef（支持: esp32s3, stm32u5a5）` };
  if (key === 'elfRef') return { reason: 'elf-ref-required', message: `${action} 需要受控 elfRef` };
  if (key === 'probeRef') return { reason: 'probe-ref-required', message: `${action} 需要 probeRef` };
  if (key === 'deviceRef') return { reason: 'device-ref-required', message: `${action} 需要 deviceRef` };
  if (key === 'planId') return { reason: 'plan-id-required', message: `${action} 需要 planId/experimentId` };
  if (key === 'traceId') return { reason: 'trace-id-required', message: `${action} 需要 traceId` };
  if (key === 'streamRef') return { reason: 'stream-ref-required', message: `${action} 需要 streamRef` };
  if (key === 'trigger') return { reason: 'trigger-required', message: 'plan 需要 trigger' };
  if (key === 'collect') return { reason: 'collect-required', message: 'plan 需要 collect' };
  if (key === 'compare') return { reason: 'compare-required', message: 'plan 需要 compare' };
  return { reason: `${key}-required`, message: `${toolName}.${action} 需要 ${key}` };
}

/**
 * `debug_control` 逐 action 参数校验（纯函数，L0）：unknown/required/oneOfRequired/别名冲突/
 * 取值约束。返回 `null`（通过）或 `{ code, reason, message, argument? }`；`code` 为
 * `invalid_argument` 或 `unsupported`（后端领域限制，工具层放行给后端返回 unsupported）。
 */
export function debugFiveToolActionProblem(toolName, params) {
  if (params === null || typeof params !== 'object' || Array.isArray(params)) return null;
  const action = typeof params.action === 'string' ? params.action : null;
  const table = Object.hasOwn(DEBUG_FIVE_TOOL_ACTIONS, toolName) ? DEBUG_FIVE_TOOL_ACTIONS[toolName] : undefined;
  const entry = action !== null && table !== undefined && Object.hasOwn(table, action) ? table[action] : undefined;
  if (entry === undefined) return null;
  const allowed = ['project', 'projectKey', 'action', ...entry.allowed];
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      if (toolName === 'debug_session' && key === 'grantRef') {
        const minimalCall = Object.hasOwn(DEBUG_GATE_REQUIREMENTS.minimalCalls, action)
          ? DEBUG_GATE_REQUIREMENTS.minimalCalls[action]
          : undefined;
        return {
          code: 'invalid_argument',
          reason: 'unknown-argument',
          argument: key,
          message: `argument grantRef is not supported by ${toolName} action ${action}; Host auto-authorizes from project token`,
          details: {
            accepted: false,
            mode: DEBUG_GATE_REQUIREMENTS.refs.grantRef.mode,
            ...(minimalCall === undefined ? {} : { minimalCall }),
          },
          next: 'omit grantRef; Host auto-authorizes from the project token',
        };
      }
      return {
        code: 'invalid_argument',
        reason: 'unknown-argument',
        argument: key,
        message: `argument ${key} is not supported by ${toolName} action ${action}`,
      };
    }
  }
  for (const key of entry.required) {
    const present = key === 'include' || key === 'items'
      ? Array.isArray(params[key]) && params[key].length > 0
      : key === 'trigger' || key === 'collect' || key === 'compare' || key === 'filter'
        ? params[key] !== null && typeof params[key] === 'object'
        : CONTROL_TEXT(params[key]) !== null;
    if (!present) {
      const detail = controlRequiredProblem(toolName, action, key);
      const minimalCall = toolName === 'debug_session' ? DEBUG_GATE_REQUIREMENTS.minimalCalls[action] : undefined;
      const extraDetails = toolName === 'debug_session' && key === 'profileRef'
        ? {
          allowed: [...DEBUG_GATE_REQUIREMENTS.refs.profileRef.enum],
          ...(minimalCall === undefined ? {} : { minimalCall }),
        }
        : toolName === 'debug_session' && key === 'elfRef'
          ? {
            source: DEBUG_GATE_REQUIREMENTS.refs.elfRef.source,
            ...(minimalCall === undefined ? {} : { minimalCall }),
          }
          : minimalCall !== undefined
            ? { minimalCall }
            : undefined;
      return {
        code: 'invalid_argument',
        reason: detail.reason,
        argument: key,
        message: detail.message,
        ...(extraDetails === undefined ? {} : { details: extraDetails }),
        ...(toolName === 'debug_session' && key === 'profileRef'
          ? { next: 'set profileRef:"esp32s3" or "stm32u5a5" and retry with the minimalCall shape' }
          : toolName === 'debug_session' && key === 'elfRef'
            ? { next: 'provide a controlled elfRef from the configured ELF registry' }
            : {}),
      };
    }
  }
  for (const group of entry.oneOfRequired) {
    if (!group.some((key) => CONTROL_TEXT(params[key]) !== null)) {
      return {
        code: 'invalid_argument',
        reason: 'reset-type-invalid',
        argument: group[0],
        message: 'reset 需要 resetType: halt | run | init',
      };
    }
  }
  for (const [primary, aliases] of Object.entries(entry.aliases)) {
    const values = [params[primary], ...aliases.map((alias) => params[alias])]
      .map((value) => (typeof value === 'string' ? value.trim() : value))
      .filter((value) => value !== undefined && value !== null && value !== '');
    if (values.length > 1 && new Set(values.map((value) => String(value))).size > 1) {
      return {
        code: 'invalid_argument',
        reason: 'alias-conflict',
        argument: aliases[0],
        message: `arguments ${primary} and ${aliases[0]} conflict`,
      };
    }
  }
  for (const [key, constraint] of Object.entries(entry.constraints)) {
    let value = debugFiveToolValue(toolName, action, params, key);
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && constraint.normalize !== undefined && Object.hasOwn(constraint.normalize, value)) {
      value = constraint.normalize[value];
    }
    if (Array.isArray(constraint.unsupported) && constraint.unsupported.includes(value)) {
      return {
        code: 'unsupported',
        reason: constraint.unsupportedReason ?? `${action}-${key}-unsupported`,
        argument: key,
        message: constraint.unsupportedMessage ?? `${key} ${String(value)} is not supported`,
      };
    }
    if (Array.isArray(constraint.enum) && !constraint.enum.includes(value)) {
      const profileExtra = toolName === 'debug_session' && key === 'profileRef'
        ? {
          details: {
            allowed: [...constraint.enum],
            ...(DEBUG_GATE_REQUIREMENTS.minimalCalls[action] === undefined
              ? {}
              : { minimalCall: DEBUG_GATE_REQUIREMENTS.minimalCalls[action] }),
          },
          next: 'set profileRef:"esp32s3" or "stm32u5a5" (supported profiles)',
        }
        : {};
      if (constraint.unsupportedOthers !== undefined) {
        return {
          code: 'unsupported',
          reason: constraint.unsupportedOthers.reason,
          argument: key,
          message: toolName === 'debug_session' && key === 'profileRef'
            ? `不支持的调试配置 ${value}`
            : constraint.unsupportedOthers.message,
          ...profileExtra,
        };
      }
      return {
        code: 'invalid_argument',
        reason: constraint.reason ?? `${action}-${key}-invalid`,
        argument: key,
        message: constraint.message ?? `${key} must be one of ${constraint.enum.join(', ')}`,
        ...profileExtra,
      };
    }
    if (typeof constraint.pattern === 'string' && (typeof value !== 'string' || !new RegExp(constraint.pattern).test(value))) {
      return {
        code: 'invalid_argument',
        reason: constraint.reason ?? `${action}-${key}-invalid`,
        argument: key,
        message: constraint.message ?? `${key} must match ${constraint.pattern}`,
      };
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (Number.isFinite(constraint.minimum) && value < constraint.minimum) {
        return {
          code: 'invalid_argument',
          reason: constraint.reason ?? `${action}-${key}-range`,
          argument: key,
          message: constraint.message ?? `${key} must be >= ${constraint.minimum}`,
        };
      }
      if (Number.isFinite(constraint.maximum) && value > constraint.maximum) {
        return {
          code: 'invalid_argument',
          reason: constraint.reason ?? `${action}-${key}-range`,
          argument: key,
          message: constraint.message ?? `${key} must be <= ${constraint.maximum}`,
        };
      }
    }
  }
  if (action === 'watchpoint_set') {
    const address = params.address;
    const length = debugControlValue(action, params, 'length');
    if (typeof address === 'string' && /^0x[0-9a-fA-F]+$/.test(address) && Number.isInteger(length)) {
      const parsed = Number.parseInt(address.slice(2), 16);
      if (!Number.isSafeInteger(parsed) || parsed % length !== 0) {
        return {
          code: 'invalid_argument',
          reason: 'watchpoint-alignment',
          argument: 'address',
          message: `watchpoint address 必须对齐到 ${length}`,
        };
      }
    }
  }
  return null;
}

/** 可读内存区：只声明 S3 内部 SRAM；未知 MMIO 一律 `unsafe_read`。 */
export const DEBUG_READ_RANGES = Object.freeze([
  Object.freeze({ start: 0x3fc88000, end: 0x3fcf0000, label: 'dram' }),
  Object.freeze({ start: 0x40370000, end: 0x403e0000, label: 'iram' }),
]);

/** 首批支持读取的寄存器名（只读、无副作用）。 */
export const DEBUG_REGISTER_NAMES = Object.freeze([
  'pc', 'ps', 'sp', 'a0', 'a1', 'a2', 'a3', 'a4', 'a5',
  'epc1', 'exccause', 'excvaddr',
]);

/** 名字看起来有读副作用（FIFO 弹出、读清零）的寄存器/内存标签直接拒绝。 */
const SIDE_EFFECT_PATTERN = /(fifo|pop|rxd|txd|w1c|read.?clear|clear.?on.?read)/i;

export function registerNameHasSideEffect(name) {
  return typeof name === 'string' && SIDE_EFFECT_PATTERN.test(name);
}

/** 地址/长度/对齐与区域检查；返回原因或 null；ranges 缺省为 ESP32-S3 可读区。 */
export function memoryRangeProblem(address, length, ranges = DEBUG_READ_RANGES) {
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]+$/.test(address)) return 'address must be a hex string (0x...)';
  if (!Number.isInteger(length) || length <= 0 || length > DEBUG_LIMITS.maxMemoryBytesPerItem) {
    return `length must be an integer between 1 and ${DEBUG_LIMITS.maxMemoryBytesPerItem}`;
  }
  if (length % 4 !== 0) return 'length must be a multiple of 4';
  const start = Number.parseInt(address.slice(2), 16);
  if (!Number.isSafeInteger(start)) return 'address is out of range';
  if (start % 4 !== 0) return 'address must be 4-byte aligned';
  const end = start + length;
  if (!Number.isSafeInteger(end)) return 'address range overflows';
  const allowedRanges = Array.isArray(ranges) && ranges.length > 0 ? ranges : DEBUG_READ_RANGES;
  const inRange = allowedRanges.some((range) => start >= range.start && end <= range.end);
  return inRange ? null : 'address is outside the declared readable SRAM ranges';
}

/** v2 错误信封：阶段、是否可能已执行、可复查引用与安全下一步都在错误里。 */
export function debugError(code, message, {
  stage = 'preflight',
  executed = false,
  retryable = false,
  reference = null,
  next = null,
  details = undefined,
  ...extra
} = {}) {
  const error = {
    code,
    message,
    stage,
    executed: executed === true,
    retryable: retryable === true,
  };
  if (reference !== null && reference !== undefined) error.reference = reference;
  if (next !== null && next !== undefined) error.next = next;
  if (details !== null && typeof details === 'object') error.details = details;
  return { ok: false, error, ...extra };
}

/** 成功信封：值原样放在 `value`，与既有主机动作同形。 */
export function debugOk(value, extra = {}) {
  return { ok: true, value, ...extra };
}

/** 稳定指纹：键排序后 JSON；用于实验计划与请求幂等摘要，不用于安全哈希。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}
