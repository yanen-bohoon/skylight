import { ACTION_NAMES, ENDPOINTS, EVENT_FRAME_VERSION, RESET_EVENT_NAME } from '../../host/protocol.js';
// 流路径与 `host/protocol.js` 同源（它也转出这一份）：再接缝里抄一遍地址就是第二条路由。
// `protocol.js` 是再导出，不能当生成区内联，所以这里直接取声明模块。
import { SERIAL_LOG_STREAM_PATH, SSH_TERMINAL_STREAM_PATH } from '../../host/stream-paths.js';
import { textValue } from './values.js';

/**
 * 渲染层到主机的**唯一**接缝（冻结契约 a00db21 §2.1 的 C 层、§2.2 的模块表）。
 *
 * 模型层只认识三个能力，不再认识 URL、令牌、宿主：
 *
 *   rpc(action, params, { signal })      一问一答，信封 `{action, params, client}`（§4.1）
 *   events({ since })                    `/events` 事件面，首帧恒为 sessions.reset（§4.5）
 *   stream(sessionId, { transport })     每会话一条私有快通道（§4.8）
 *
 * 实现只接手「怎么连」：`transport().connect({url, token})` 给进来一份 `{rpc, events, stream}`
 * 内核（现由 `shell/bridge.mjs` 提供），信封、首帧校验、`since` 游标、每会话一条连接都在
 * 这里判。换掉实现（壳主进程转发 / 直连 HTTP）时这三条契约不会各自漂移一份。
 *
 * 这个模块要能被 `scripts/build-client.mjs` 内联进 `client.js`，所以不许碰 Node 与宿主：
 * 不 import `fs`/`ws`，也不读 `window`。
 */

/** 数据面按会话只开一条；SSH 终端画面走另一条路径，帧形状归主机，这里只负责选路。 */
const STREAM_TRANSPORT = Object.freeze({ serial: 'serial', ssh: 'ssh' });

/**
 * 端口列表要调的那个动作（§4.4 F）。
 *
 * 按**名字**查而不是按位置取（`RETIRED[0]`）：位置会在常量表扩容或重排时静默指向另一个
 * 动作——那种错不会红，只会让端口列表收到别人的回包。名字本身也不在接缝里抄一份字面量
 * （G4 只允许动作名住在 `host/protocol.js`），所以这里在族表里按名字挑。
 *
 * 别名（`PROTOCOL_ACTIONS` 而不是 `ACTION_NAMES`）：`host/protocol.js` 没有单独内联，
 * 内联后的生成区若与它同名，协作的内联顺序会静默压掉这份声明。
 */
const PROTOCOL_ACTIONS = ACTION_NAMES;

/**
 * 把契约里的动作名钉成表里的那一个：名字必须出现在某张族表里，否则说明契约里已经没有它了。
 * 查不到就抛——让它炸在装配处，而不是变成一次静默的错误回包。
 *
 * @param {string} action
 * @returns {string}
 */
export function frozenAction(action) {
  const name = textValue(action);
  const known = Object.values(PROTOCOL_ACTIONS).some(family => family.includes(name));
  if (!known) {
    throw new Error(`transport: ${name || '(empty)'} is not in the frozen action table (§4.4)`);
  }
  return name;
}

/** 端口列表要调的动作。按名字在族里挑，不写下标：族表重排、扩容都不会让调用改指向。 */
export const PORT_LIST_ACTION = frozenAction(
  (PROTOCOL_ACTIONS.RETIRED ?? []).find(name => name.startsWith('ports') && name.endsWith('.list')),
);

/** 失败信封只有一个形状（§4.1）：`{ok:false, error:{code, message}}`。 */
function transportFailure(code, message) {
  return { ok: false, error: { code, message } };
}

/**
 * 接缝自己的两个码只覆盖"宿主没接上/答非所问"这一层。领域失败一律原样透传主机的码
 * （§4.1：400 领域失败，401 `host/unauthorized`，500 `host/internal`），接缝不改写。
 */
const TRANSPORT_CODES = Object.freeze({
  RPC_FAILED: 'transport/rpc-failed',
  NOT_CONNECTED: 'transport/not-connected',
});

function errorMessageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** 事件帧一律 JSON 一行一帧（§4.5 信封）；认不出来的帧不参与游标推进。 */
function parseFrame(event) {
  const data = event !== null && typeof event === 'object' ? event.data : event;
  if (typeof data !== 'string') {
    return data !== null && typeof data === 'object' && typeof data.type === 'string' ? data : null;
  }
  try {
    const frame = JSON.parse(data);
    return frame !== null && typeof frame === 'object' && typeof frame.type === 'string' ? frame : null;
  } catch {
    return null;
  }
}

/**
 * 一份接缝实现的内核形状（`shell/bridge.mjs` 与测试都照它实现）：
 *
 *   rpc(action, params, { signal })             → Promise<{ok:true,value}|{ok:false,error}>
 *   events({since, query})                      → {socket, close?, path?}
 *   stream({sessionId, transport, query})       → {socket, close?, path?}
 *
 * 信封在这里组：实现只拿 `(action, params)` 去发，不负责拼 `{action, params, client}`
 * ——否则「信封长什么样」会有两份，而它正是契约里最不该各写各的那一步。
 *
 * `socket` 按 DOM `WebSocket` 的接口驱动（`addEventListener` / `send` / `close`）——模型层
 * 早就只认它，Buffer/Blob 的差异由实现抹平。
 *
 * 闭包里的每个绑定都取 `seam*` 前缀：生成区共用一个 factory 作用域，而 `architecture`
 * 的「借名必须 import」守卫按**文件**认名字——叫 `failure`/`current`/`kernel` 会把无关
 * 模块里同名的局部量记到这个文件头上。
 */
export function createTransportSeam(seamKernel) {
  if (seamKernel === null || typeof seamKernel !== 'object' || typeof seamKernel.connect !== 'function') {
    throw new TypeError('createTransportSeam needs a kernel with connect({url, token})');
  }
  let seamImpl = null;
  /** `seq` 全局单调（§4.5 规则 1）：断线后从最后一条续接，而不是又回到 0。 */
  let seamCursor = 0;
  /** 每个 sessionId 至多一条连接（§4.8）；关掉立刻出表，重连重新开一条。 */
  const seamCarriers = new Map();

  const seamConnected = () => {
    if (seamImpl === null) {
      throw new Error(`${TRANSPORT_CODES.NOT_CONNECTED}: call transport().connect({url, token}) first`);
    }
    return seamImpl;
  };

  // §4.1：信封 `{action, params, client}` 在这里组一次；实现照 `(action, params, options)` 接。
  // `client.kind` 只用于分类，根令牌在这里等于壳；令牌由实现加在请求头上——接缝不碰它，
  // 也就不可能把它带进模型或日志。
  const seamRpc = async (action, params = {}, options = {}) => {
    const seamSignal = options !== null && typeof options === 'object' ? options.signal : undefined;
    try {
      const answer = await seamConnected().rpc(
        String(action),
        params !== null && typeof params === 'object' ? params : {},
        seamSignal ? { signal: seamSignal } : {},
      );
      if (answer === null || typeof answer !== 'object' || typeof answer.ok !== 'boolean') {
        return transportFailure(TRANSPORT_CODES.RPC_FAILED, 'the host answer is not an RPC envelope');
      }
      if (answer.ok === true) return { ok: true, value: answer.value };
      const seamError = answer.error !== null && typeof answer.error === 'object' ? answer.error : {};
      const mapped = {
        code: textValue(seamError.code) || TRANSPORT_CODES.RPC_FAILED,
        message: typeof seamError.message === 'string' ? seamError.message : '',
      };
      if (seamError.details !== null && typeof seamError.details === 'object') mapped.details = seamError.details;
      return { ok: false, error: mapped };
    } catch (seamError) {
      // 取消是调用方的决定（断了就断了），不许被包成一次"失败回执"去写进会话状态。
      if (seamSignal !== undefined && seamSignal.aborted) throw seamError;
      return transportFailure(TRANSPORT_CODES.RPC_FAILED, errorMessageOf(seamError));
    }
  };

  const seamEvents = (options = {}) => {
    const seamQuery = options !== null && typeof options === 'object' ? options.query ?? {} : {};
    const explicit = options !== null && typeof options === 'object' ? options.since : undefined;
    const since = Number.isInteger(explicit) && explicit >= 0 ? explicit : seamCursor;
    const seamConnection = seamConnected().events({ since, query: { ...seamQuery } });
    return trackEvents(seamConnection);
  };

  /**
   * 游标只能跟着主机真正发过的那一帧走：否则重连会把 `since` 送到主机没发过的位置，
   * 回放段静默缺一截。首帧不是 `sessions.reset` 就说明对面不是事件面（§4.5 规则 2），
   * 这条连接立刻关掉，不让壳拿着一条"看着连着、永远收不到 reset"的流继续跑。
   */
  const trackEvents = (seamConnection) => {
    const seamSocket = seamConnection !== null && typeof seamConnection === 'object' ? seamConnection.socket : null;
    let seamResolveReset;
    const seamReset = new Promise((resolve) => { seamResolveReset = resolve; });
    if (seamSocket === null || typeof seamSocket.addEventListener !== 'function') {
      seamResolveReset(null);
      return { ...seamConnection, reset: seamReset };
    }
    let seamFrames = 0;
    seamSocket.addEventListener('message', (seamEvent) => {
      const seamFrame = parseFrame(seamEvent);
      if (seamFrame === null) return;
      seamFrames += 1;
      if (seamFrames === 1) {
        if (seamFrame.type !== RESET_EVENT_NAME) {
          seamResolveReset(null);
          try { seamConnection.close?.(); } catch { /* already gone */ }
          seamSocket.close?.();
          return;
        }
        seamResolveReset(seamFrame);
      }
      if (seamFrame.v !== undefined && seamFrame.v !== EVENT_FRAME_VERSION) return;
      const head = seamFrame.data !== null && typeof seamFrame.data === 'object' ? seamFrame.data.head : undefined;
      if (seamFrame.type === RESET_EVENT_NAME && Number.isInteger(head) && head >= 0) {
        // reset 带的是**当前运行期**的头（§4.5 规则 1：seq 每个运行期从 1 单调递增，重启就
        // 从头来过）。所以这里直接赋值而不是取 max：取 max 会让主机重启（head 100 → 3）之后
        // 客户端永远发 101，服务端每次都判"越过头部"只发 reset，重放能力就此丢失。
        seamCursor = head;
        return;
      }
      if (Number.isInteger(seamFrame.seq) && seamFrame.seq >= 0) {
        seamCursor = Math.max(seamCursor, seamFrame.seq);
      }
    });
    seamSocket.addEventListener('close', () => seamResolveReset(null));
    return { ...seamConnection, reset: seamReset };
  };

  const seamStream = (sessionId, options = {}) => {
    // §4.8：一条连接订阅一个 sessionId。没有 id 的"全量日志连接"会让背压失去按会话
    // 隔离的能力，所以它在接缝处就被拒，连不到主机。
    const seamId = textValue(sessionId);
    if (seamId === '') {
      throw new TypeError(
        'transport: stream(sessionId) takes exactly one sessionId — an all-sessions stream is forbidden (§4.8)',
      );
    }
    const seamOptions = options !== null && typeof options === 'object' ? options : {};
    const seamKind = textValue(seamOptions.transport) === STREAM_TRANSPORT.ssh
      ? STREAM_TRANSPORT.ssh
      : STREAM_TRANSPORT.serial;
    const seamExisting = seamCarriers.get(seamId);
    if (seamExisting !== undefined && seamExisting.kind === seamKind) return seamExisting.connection;
    const seamConnection = seamConnected().stream({
      sessionId: seamId,
      transport: seamKind,
      query: { ...(seamOptions.query ?? {}) },
    });
    seamCarriers.set(seamId, { kind: seamKind, connection: seamConnection });
    const seamSocket = seamConnection !== null && typeof seamConnection === 'object' ? seamConnection.socket : null;
    if (seamSocket !== null && typeof seamSocket.addEventListener === 'function') {
      // 一条连接倒下就出表：同会话再取会重新开一条，并由主机重新给 snapshot 基线（§4.8）。
      const seamDrop = () => {
        const held = seamCarriers.get(seamId);
        if (held !== undefined && held.connection === seamConnection) seamCarriers.delete(seamId);
      };
      seamSocket.addEventListener('close', seamDrop);
      seamSocket.addEventListener('error', seamDrop);
    }
    return seamConnection;
  };

  return Object.freeze({
    /** 壳在启动序列第 3–4 步拿到 `{url, token}`，交给接缝；接缝之外没有第二处知道它们。 */
    connect(discovery) {
      seamImpl = seamKernel.connect(discovery);
    },
    rpc: seamRpc,
    events: seamEvents,
    stream: seamStream,
    /** 下一次 `events()` 会用的 `since`（不传参时）；调用方只读，不推进。 */
    since: () => seamCursor,
    paths: Object.freeze({
      events: ENDPOINTS.EVENTS,
      rpc: ENDPOINTS.RPC,
    }),
  });
}

/** DSH 宿主的 RPC 通道名：`rpc.call` 把它与动作名拼成 `${channel}/${endpoint}`。 */
const DSH_RPC_CHANNEL = '/api';

/**
 * DSH 0.3 渲染层 connection 服务的接缝内核。
 *
 * 0.2 的宿主在 `connection.transport` 上直接给现成接缝（装配处原样用，不经过这里）；
 * 0.3 只给原语：`rpc.call(channel, endpoint, payload, signal)` 与 `openWebSocket(path)`。
 * 这里把原语包成 `createTransportSeam` 认的 `{connect() => {rpc, events, stream}}`。
 *
 * 信封不在这里组：`rpc.call` 自己发 `{type:'client-request', rpcId, method, payload}`，
 * 并把 `{type:'server-response', rpcId, result}` 解成 `result`（就是 `{ok,value|error}`）。
 * 流地址仍从 `host/stream-paths.js` 取，作用域参数原样进查询串。
 * DSH 半边没有 `/events` 路由（事件面只在壳路径用），所以 `events()` 明确抛错——
 * 不返回空 socket，避免上层把「没有事件面」当成「连着但没帧」。
 */
export function connectionKernel(connection) {
  if (connection === null || typeof connection !== 'object'
    || connection.rpc === null || typeof connection.rpc !== 'object'
    || typeof connection.rpc.call !== 'function'
    || typeof connection.openWebSocket !== 'function') {
    throw new TypeError('connectionKernel needs a DSH connection with rpc.call() and openWebSocket()');
  }
  return {
    connect: () => ({
      rpc: (action, params, options) => connection.rpc.call(
        DSH_RPC_CHANNEL,
        String(action),
        params,
        options !== null && typeof options === 'object' ? options.signal : undefined,
      ),
      events: () => {
        throw new Error('connectionKernel: the DSH host has no /events surface; events exist only on the shell path');
      },
      stream: (request = {}) => {
        const path = textValue(request.transport) === STREAM_TRANSPORT.ssh
          ? SSH_TERMINAL_STREAM_PATH
          : SERIAL_LOG_STREAM_PATH;
        const search = new URLSearchParams();
        search.set('sessionId', textValue(request.sessionId));
        for (const [key, value] of Object.entries(request.query ?? {})) {
          if (value === undefined || value === null) continue;
          search.set(key, String(value));
        }
        return { socket: connection.openWebSocket(`${path}?${search.toString()}`) };
      },
    }),
  };
}

/**
 * 模块级接缝：模型注入的 `transport()` 拿到的就是这一份。
 *
 * `hooks` 只在装配处（手写半或测试）给一次，之后所有调用共用同一份实现——第二份实现
 * 就是第二条传输路径，guard 也拦不住它。没有实现时任何能力都以 `transport/not-connected`
 * 失败信封作答，模型层不必再判一次"接缝装没装"。
 */
const notConnected = {
  connect: () => {
    throw new Error(`${TRANSPORT_CODES.NOT_CONNECTED}: nothing can connect this renderer to a host`);
  },
  rpc: () => Promise.resolve(transportFailure(
    TRANSPORT_CODES.NOT_CONNECTED,
    'no host bridge is attached; the shell connects the seam before the first action',
  )),
  events: () => {
    throw new Error(`${TRANSPORT_CODES.NOT_CONNECTED}: call transport().connect({url, token}) first`);
  },
  stream: () => {
    throw new Error(`${TRANSPORT_CODES.NOT_CONNECTED}: call transport().connect({url, token}) first`);
  },
};

let seamStore = null;

export function transport(hooks) {
  if (hooks !== undefined && hooks !== null) seamStore = createTransportSeam(hooks);
  if (seamStore === null) seamStore = createTransportSeam(notConnected);
  return seamStore;
}
