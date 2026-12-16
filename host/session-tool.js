import {
  errorDetails,
  executionAgentName,
  executionScope,
  executionSessionMeta,
  failure,
  operationErrorMessage,
  serviceErrorCode,
  sessionInfo,
  sessionState,
} from './operation-result.js';
import { DEVICE_WAIT_CODES, DEVICE_WAIT_STATUS, deviceWaitStatus } from './device-wait.js';
import { decodeWriteData, WRITE_ENCODINGS } from './write-data.js';
import {
  DATA_BITS_VALUES,
  DEFAULT_BAUD_RATE,
  FLOW_VALUES,
  PARITY_VALUES,
  PRESENCE_POLICIES,
  SERIAL_KINDS,
  STOP_BITS_VALUES,
  parseSerialOpenOptions,
} from './serial-open-options.js';

const ACTIONS = ['open', 'close', 'status', 'list', 'wait-online', 'write'];
const DEFAULT_WAIT_ONLINE_MS = 60000;
const MIN_WAIT_ONLINE_MS = 1000;
const MAX_WAIT_ONLINE_MS = 2 * 60 * 60 * 1000;

const TOOL_DESCRIPTION = 'Connect, disconnect, wait for, inspect, or write to Serial Log sessions. AI has the same serial-session privileges as the human panel: open, close and write use the same single SerialLogService and shared log buffer, with no human-only gate. An intermittent device (a sender that sleeps and disappears from USB) is opened with presencePolicy=intermittent plus a stableId; when it is offline the session is a preserved waiting-device session instead of an error, and wait-online waits for the next wake-up. Opening a port does not require DSH approval.';

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'open creates a serial session (multiple ports may stay open at once); close disconnects the given sessionId or the most recent session; status returns the active session or null; list returns every session; wait-online waits for an intermittent device to come online; write sends data through an existing session as source=agent.',
    },
    portPath: {
      type: 'string',
      description: 'Serial port path, such as COM7. Required for open unless presencePolicy=intermittent with a stableId.',
    },
    baudRate: {
      type: 'integer',
      default: DEFAULT_BAUD_RATE,
      description: `Baud rate used when opening the port. Defaults to ${DEFAULT_BAUD_RATE}.`,
    },
    kind: {
      type: 'string',
      enum: SERIAL_KINDS,
      description: 'Optional port kind: native, bridge, or unknown.',
    },
    stableId: {
      type: 'string',
      description: 'Stable port identity (PnP id or serial number) used for discovery and reconnect. Required for presencePolicy=intermittent.',
    },
    autoReconnect: {
      type: 'boolean',
      description: 'Enable automatic reconnect after a transport loss.',
    },
    presencePolicy: {
      type: 'string',
      enum: PRESENCE_POLICIES,
      description: 'strict (device must be online) or intermittent (device may sleep and disappear; the session survives offline). Defaults to strict.',
    },
    absenceTimeoutMs: {
      type: 'integer',
      minimum: 0,
      description: 'How long an intermittent session may stay offline before it reports device/timeout. 0 waits forever. Defaults to 0.',
    },
    reconnectDelaysMs: {
      type: 'array',
      items: { type: 'integer', minimum: 0 },
      description: 'Backoff delays for intermittent device discovery. Defaults to [250,500,1000,2000,5000,10000].',
    },
    waitForDeviceMs: {
      type: 'integer',
      minimum: 0,
      description: 'How long open waits for the device to appear. 0 returns a pending waiting-device session for intermittent devices.',
    },
    maxLines: {
      type: 'integer',
      minimum: 1,
      description: 'Maximum log lines kept by the session buffer.',
    },
    maxBytes: {
      type: 'integer',
      minimum: 1,
      description: 'Maximum log bytes kept by the session buffer.',
    },
    dataBits: {
      type: 'integer',
      enum: DATA_BITS_VALUES,
      description: 'Serial data bits: 5, 6, 7, or 8. Defaults to 8.',
    },
    parity: {
      type: 'string',
      enum: PARITY_VALUES,
      description: 'Serial parity: none, even, or odd. Defaults to none.',
    },
    stopBits: {
      type: 'integer',
      enum: STOP_BITS_VALUES,
      description: 'Serial stop bits: 1 or 2. Defaults to 1.',
    },
    flow: {
      type: 'string',
      enum: FLOW_VALUES,
      description: 'Flow control: none or rtscts. Defaults to none.',
    },
    rts: {
      type: 'boolean',
      description: 'Initial RTS (request-to-send) line state.',
    },
    dtr: {
      type: 'boolean',
      description: 'Initial DTR (data-terminal-ready) line state.',
    },
    sessionId: {
      type: 'string',
      description: 'Optional session id to target with wait-online or write.',
    },
    data: {
      type: 'string',
      description: 'Data to send with action=write. Text by default, or bytes when encoding=hex/base64.',
    },
    encoding: {
      type: 'string',
      enum: WRITE_ENCODINGS,
      default: 'utf8',
      description: 'How to interpret data for action=write. text is the old name for utf8 (the default); hex tolerates whitespace.',
    },
    timeoutMs: {
      type: 'integer',
      minimum: MIN_WAIT_ONLINE_MS,
      maximum: MAX_WAIT_ONLINE_MS,
      description: 'wait-online timeout in milliseconds, from 1000 to 7200000. Defaults to 60000.',
    },
  },
};

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  properties: {},
};

function parseArgs(args = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, result: failure('session/validation-failed', 'arguments must be an object') };
  }
  if (!ACTIONS.includes(args.action)) {
    return { ok: false, result: failure('session/validation-failed', `action must be one of ${ACTIONS.join(', ')}`) };
  }
  if (args.sessionId !== undefined && typeof args.sessionId !== 'string') {
    return { ok: false, result: failure('session/validation-failed', 'sessionId must be a string') };
  }

  // open 的全部入参只由词汇表裁决；wait-online 只有在可能按设备身份查/建会话时
  // 才走同一套规则，纯 sessionId 查询不该因为没给 path 被拒。
  const openRequest = {
    path: args.portPath,
    baudRate: args.baudRate,
    kind: args.kind,
    stableId: args.stableId,
    autoReconnect: args.autoReconnect,
    presencePolicy: args.presencePolicy,
    absenceTimeoutMs: args.absenceTimeoutMs,
    waitForDeviceMs: args.waitForDeviceMs,
    reconnectDelaysMs: args.reconnectDelaysMs,
    maxLines: args.maxLines,
    maxBytes: args.maxBytes,
    dataBits: args.dataBits,
    parity: args.parity,
    stopBits: args.stopBits,
    flow: args.flow,
    rts: args.rts,
    dtr: args.dtr,
  };
  const validatesOpen = args.action === 'open'
    || (args.action === 'wait-online' && (args.presencePolicy !== undefined || args.stableId !== undefined));
  let open;
  if (validatesOpen) {
    const request = args.action === 'wait-online' && args.presencePolicy === undefined
      ? { ...openRequest, presencePolicy: 'intermittent' }
      : openRequest;
    const validation = parseSerialOpenOptions(request);
    if (!validation.ok) return { ok: false, result: failure('session/validation-failed', validation.message) };
    open = validation.options;
  }

  let timeoutMs = DEFAULT_WAIT_ONLINE_MS;
  if (args.action === 'wait-online') {
    timeoutMs = args.timeoutMs === undefined ? DEFAULT_WAIT_ONLINE_MS : args.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_WAIT_ONLINE_MS || timeoutMs > MAX_WAIT_ONLINE_MS) {
      return {
        ok: false,
        result: failure('session/validation-failed', `timeoutMs must be an integer between ${MIN_WAIT_ONLINE_MS} and ${MAX_WAIT_ONLINE_MS}`),
      };
    }
  }

  let data;
  if (args.action === 'write') {
    // 解码在这里做：先验 data 再看会话，和改前「hex 先校验、再找会话」的顺序一致。
    const decoded = decodeWriteData({ data: args.data, encoding: args.encoding });
    if (!decoded.ok) return { ok: false, result: failure('session/validation-failed', decoded.message) };
    data = decoded.bytes;
  }

  return {
    ok: true,
    value: {
      action: args.action,
      open,
      sessionId: typeof args.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : undefined,
      timeoutMs,
      data,
    },
  };
}

async function waitOnline({ service, values, exec, scope }) {
  let session;
  try {
    session = service.findSerialSession({ sessionId: values.sessionId, ...values.open, scope });
  } catch (error) {
    return failure(serviceErrorCode(error, DEVICE_WAIT_CODES.ambiguous), operationErrorMessage(error), {
      details: errorDetails(error),
    });
  }
  let created = false;

  if (session === null && values.open?.stableId !== undefined && values.open.presencePolicy !== 'strict' && typeof service.open === 'function') {
    const active = typeof service.findSerialSession === 'function' ? service.findSerialSession({ scope }) : null;
    if (active === null || active === undefined) {
      // 建会话也只有一套规则：wait-online 固定 intermittent、不等待设备。
      const validation = parseSerialOpenOptions({
        ...values.open,
        presencePolicy: 'intermittent',
        waitForDeviceMs: 0,
      });
      if (!validation.ok) return failure('session/validation-failed', validation.message);
      try {
        session = await service.open({
          ...validation.options,
          // 工具开的会话同样属于 agent：channel 决定 openedBy，agent 决定徽标来源名。
          ...executionSessionMeta(exec),
          // 落点要跟着调用方项目走：否则自己开的会话落在默认项目，随后
          // status/write 被隔离挡住，再调一次 wait-online 还会重复开门。
          projectKey: scope.projectKey,
          ...scope.dshSessionId === null ? {} : { dshSessionId: scope.dshSessionId },
          agent: executionAgentName(exec),
        });
        created = true;
      } catch (error) {
        return failure(serviceErrorCode(error, 'session/open-failed'), operationErrorMessage(error), {
          details: errorDetails(error),
        });
      }
    }
  }

  if (session === null) {
    return failure(
      'session/not-found',
      '没有可等待的串口会话；请先 open，或提供 stableId 创建等待设备会话',
    );
  }

  const base = {
    ok: true,
    action: 'wait-online',
    created,
    session: sessionInfo(session),
  };

  if (deviceWaitStatus(sessionState(session)) === DEVICE_WAIT_STATUS.online) {
    return { ...base, online: true, timeout: false, state: 'connected' };
  }
  if (typeof session.waitForOnline !== 'function') {
    // 码不跟着 flash 一起改：这条路径一直报 device/offline，本卡只搬判定。
    return failure(DEVICE_WAIT_CODES.offline, '当前会话不支持等待设备上线', { state: sessionState(session), session: sessionInfo(session) });
  }

  try {
    const result = await session.waitForOnline({ timeoutMs: values.timeoutMs, signal: exec?.signal });
    return {
      ...base,
      // The path may have migrated while waiting, so read the session again.
      session: sessionInfo(session),
      online: result?.online === true,
      timeout: result?.timeout === true,
      state: result?.state ?? sessionState(session),
    };
  } catch (error) {
    return failure(
      serviceErrorCode(error, DEVICE_WAIT_CODES.timeout),
      error instanceof Error ? error.message : String(error),
      { state: sessionState(session), session: sessionInfo(session) },
    );
  }
}

export function createSerialSessionTool({ service, resolveCallerScope = null } = {}) {
  return {
    name: 'serial_session',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }];
      },
    },
    async execute(args, exec = {}) {
      const parsed = parseArgs(args);
      if (!parsed.ok) return parsed.result;
      const values = parsed.value;
      // The project this agent is working in; every lookup below is filtered by it.
      const scope = executionScope(exec, resolveCallerScope);
      if (service === null || typeof service !== 'object') {
        return failure('session/unavailable', 'Serial Log service is unavailable');
      }

      if (values.action === 'status') {
        const active = typeof service.findSerialSession === 'function' ? service.findSerialSession({ scope }) : null;
        return {
          ok: true,
          action: 'status',
          session: active === null || active === undefined ? null : sessionInfo(active),
        };
      }

      if (values.action === 'list') {
        const sessions = typeof service.listSessions === 'function' ? service.listSessions({ scope }) : [];
        return { ok: true, action: 'list', sessions: Array.isArray(sessions) ? sessions : [] };
      }

      if (values.action === 'wait-online') {
        return waitOnline({ service, values, exec, scope });
      }

      if (values.action === 'open') {
        if (typeof service.open !== 'function') {
          return failure('session/unavailable', 'Serial Log service cannot open a session');
        }
        try {
          const session = await service.open({
            ...values.open,
            ...executionSessionMeta(exec),
            // 工具提交的来源名要落在会话投影上，壳里的徽标才不是清一色 ai。
            agent: executionAgentName(exec),
            // 冲突判定与 status/list/close 同一 scope：看不见、也关不掉的旧会话
            // 不能把新打开挡在 already-active 上。
            scope,
          });
          return { ok: true, action: 'open', session: sessionInfo(session) };
        } catch (error) {
          return failure(serviceErrorCode(error, 'session/open-failed'), error instanceof Error ? error.message : String(error));
        }
      }

      if (values.action === 'write') {
        const target = service.findSerialSession({ ...values, scope });
        if (target === null) {
          return failure('session/not-found', values.sessionId !== undefined
            ? `No serial session ${values.sessionId}`
            : 'No active serial session');
        }
        if (typeof target.write !== 'function') {
          return failure('session/unavailable', 'Serial session cannot write');
        }
        const buffer = values.data;
        try {
          const result = await target.write(buffer, { source: 'agent' });
          return {
            ok: true,
            action: 'write',
            session: sessionInfo(target),
            bytesWritten: result?.bytesWritten ?? buffer.length,
          };
        } catch (error) {
          return failure(
            serviceErrorCode(error, 'session/write-failed'),
            error instanceof Error ? error.message : String(error),
            { session: sessionInfo(target) },
          );
        }
      }

      const target = values.sessionId !== undefined
        ? service.findSerialSession({ sessionId: values.sessionId, scope })
        : service.findSerialSession({ scope });
      if (target === null || target === undefined) {
        return failure('session/not-found', values.sessionId !== undefined
          ? `No serial session ${values.sessionId}`
          : 'No active serial session');
      }
      if (typeof service.close !== 'function') {
        return failure('session/unavailable', 'Serial Log service cannot close a session');
      }
      try {
        const id = sessionInfo(target)?.id;
        const closed = await service.close(id, { scope });
        if (closed === false) return failure('session/not-found', `No active session ${String(id)}`);
        return { ok: true, action: 'close', session: null, sessionId: id, closed: true };
      } catch (error) {
        return failure(serviceErrorCode(error, 'session/close-failed'), operationErrorMessage(error), {
          details: errorDetails(error),
        });
      }
    },
  };
}

export function registerSerialSessionTool(ctx, deps = {}) {
  if (ctx === null || typeof ctx !== 'object') return undefined;
  const tool = createSerialSessionTool(deps);

  if (typeof ctx.inject === 'function') {
    return ctx.inject(['tools'], (toolsCtx) => {
      if (toolsCtx === null || typeof toolsCtx !== 'object') return undefined;
      if (toolsCtx.tools !== null && typeof toolsCtx.tools?.register === 'function') {
        if (typeof toolsCtx.effect === 'function') {
          return toolsCtx.effect(
            () => toolsCtx.tools.register(tool),
            'serial-log: session tool',
          );
        }
        return toolsCtx.tools.register(tool);
      }
      return undefined;
    });
  }

  if (ctx.tools !== null && typeof ctx.tools?.register === 'function') {
    if (typeof ctx.effect === 'function') {
      return ctx.effect(() => ctx.tools.register(tool), 'serial-log: session tool');
    }
    return ctx.tools.register(tool);
  }

  return undefined;
}