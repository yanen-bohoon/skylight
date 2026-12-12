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
 * 端口列表就是冻结动作 `ports.list`（§4.4 F）。名字只许住在 `host/protocol.js`（G4），
 * 所以渲染层要调它时从这里取，不在任何别的地方再写一遍字符串。
 *
 * 别名（`PROTOCOL_ACTIONS` 而不是 `ACTION_NAMES`）：`host/protocol.js` 没有单独内联，
 * 内联后的生成区若与它同名，协作的内联顺序会静默压掉这份声明。
 */
const PROTOCOL_ACTIONS = ACTION_NAMES;
export const PORT_LIST_ACTION = PROTOCOL_ACTIONS.RETIRED[0];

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
      if (Number.isInteger(seamFrame.seq) && seamFrame.seq >= 0) {
        seamCursor = Math.max(seamCursor, seamFrame.seq);
      }
      const head = seamFrame.data !== null && typeof seamFrame.data === 'object' ? seamFrame.data.head : undefined;
      if (Number.isInteger(head) && head >= 0) seamCursor = Math.max(seamCursor, head);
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
