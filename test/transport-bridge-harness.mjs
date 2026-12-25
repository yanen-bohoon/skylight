import { WebSocket } from 'ws';
import {
  ENDPOINTS,
  OPERATION_DEADLINE_HEADER,
  OPERATION_ID_HEADER,
  SERIAL_LOG_STREAM_PATH,
  SSH_TERMINAL_STREAM_PATH,
  TOKEN_HEADER,
  TOKEN_QUERY,
} from '../host/protocol.js';

/**
 * 传输接缝在宿主侧的实现（冻结契约 a00db21 §2.1、§4.1、§4.8；原 `shell/bridge.mjs`，随旧壳退役留作测试夹具）。
 *
 * 它只做「怎么连」：回环 HTTP `/rpc` + WebSocket `/events` 与两条数据面流，令牌取
 * `{url, token}`。**发现/拉起主机不在这里**（那是 U24 的活，走 `app/lock.mjs` /
 * `app/launch.mjs`）：桥接拿到的永远是一份已经就绪的 `{url, token}`。
 *
 * 渲染层那份接缝（`client-src/lib/transport.js`）负责信封、首帧与游标；这里负责把它们
 * 变成字节：发什么、连哪条路径、令牌放在头还是查询串。两半都只从 `host/protocol.js`
 * 取常量，路径与端点不许在这里再写一遍。
 */

/** `/rpc` 的端口是 `{url}` 的一部分；`127.0.0.1` 由发现文件给，这里不改写、不猜默认值。 */
function endpointOf(base, pathname) {
  return new URL(pathname, base);
}

function tokenHeaders(token) {
  return { [TOKEN_HEADER]: token, 'content-type': 'application/json' };
}

/** WS 只能用 `?token=`（浏览器与 Node 的 WebSocket 都不能给握手设自定义头，§4.1）。 */
function socketUrl(base, pathname, query, token) {
  const url = endpointOf(base, pathname);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  url.searchParams.set(TOKEN_QUERY, token);
  return url;
}

/**
 * TLS 无关：主机只监听回环明文 HTTP（§4.1），所以 `ws://` 对 `http://`、`wss://` 对
 * `https://`——两者必须同源，否则令牌会跨过一条没加密的连接。
 */
function websocketUrl(httpUrl) {
  return httpUrl.replace(/^http:/, 'ws:').replace(/^https:/, 'wss:');
}

/**
 * 一条数据面连接：`transport` 选路径，`sessionId` 必填（§4.8 每会话一条）。
 * 实现不合并、不缓存——"同一会话只开一条"由接缝判定，这里只负责把这一条连起来。
 */
function streamPathOf(transport) {
  return transport === 'ssh' ? SSH_TERMINAL_STREAM_PATH : SERIAL_LOG_STREAM_PATH;
}

/**
 * `ws` 的 message 事件给 Buffer；模型层只认 DOM 的字符串帧（它自己解析 JSON），
 * 所以在这条边界上就转成 utf8 文本，Buffer/Blob 的差异不外溢。
 */
function openSocket(url) {
  const socket = new WebSocket(websocketUrl(url.toString()), { perMessageDeflate: false });
  const listeners = new Map();
  const emit = (type, event) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  };
  let opened = false;
  const carrier = {
    socket: {
      addEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      },
      removeEventListener(type, listener) {
        const list = listeners.get(type) ?? [];
        listeners.set(type, list.filter(item => item !== listener));
      },
      send(data) {
        if (!opened) return;
        socket.send(typeof data === 'string' ? data : JSON.stringify(data));
      },
      close,
      get readyState() {
        return socket.readyState;
      },
    },
    close,
  };
  function close() {
    // 握手还没完成就要断：`ws.close()` 会等握手再关，那段窗口里主机仍会把这一条当成
    // 活订阅记着；`terminate()` 立刻断开，关会话后不会再有迟到的帧进来。
    if (!opened) {
      socket.terminate();
      return;
    }
    socket.close();
    opened = false;
  }
  socket.on('open', () => {
    opened = true;
    emit('open', {});
  });
  socket.on('message', (data, isBinary) => {
    emit('message', { data: isBinary ? data : data.toString('utf8') });
  });
  socket.on('error', (error) => {
    opened = false;
    emit('error', { error });
  });
  socket.on('close', (code, reason) => {
    opened = false;
    emit('close', { code, reason: reason.toString('utf8') });
  });
  return carrier;
}

/**
 * 建一份桥接。
 *
 * @param {{ url: string, token: string, fetch?: typeof fetch }} discovery
 *   发现文件里的 `{url, token}`（root token，只有壳持有）。`fetch` 只为测试注入。
 * @returns {{ connect: (options: {url: string, token: string}) => object, discovery: Readonly<{url: string, token: string}> }}
 */
export function createHostBridge(discovery) {
  const given = discovery !== null && typeof discovery === 'object' ? discovery : {};
  const fetchImpl = typeof given.fetch === 'function' ? given.fetch : globalThis.fetch;

  const bridgeFor = ({ url, token }) => {
    if (typeof url !== 'string' || url === '') throw new TypeError('host bridge needs the discovery url');
    if (typeof token !== 'string' || token === '') throw new TypeError('host bridge needs the root token');

    // §4.1 请求信封逐字：`{action, params, client}`。`params` 是调用方在契约动作里的参数，
    // 不许被实现改写；多一个键、少一个键都不是契约里那个形状。
    //
    // F2 的操作号/期限只走请求头：信封不动，旧调用方少这两个头时行为逐字节相同。
    const rpc = async (action, params, options = {}) => {
      const headers = tokenHeaders(token);
      if (typeof options?.operationId === 'string' && options.operationId !== '') {
        headers[OPERATION_ID_HEADER] = options.operationId;
      }
      if (Number.isFinite(options?.deadlineAt)) {
        headers[OPERATION_DEADLINE_HEADER] = String(Math.floor(options.deadlineAt));
      }
      const response = await fetchImpl(endpointOf(url, ENDPOINTS.RPC), {
        method: 'POST',
        headers,
        body: JSON.stringify({ action, params, client: { kind: 'shell' } }),
        ...(options && options.signal ? { signal: options.signal } : {}),
      });
      // 200 成功 / 400 领域失败 / 401 令牌不对 / 500 内部异常——四种都带同一个失败信封，
      // 所以这里不看状态码分支，只看 JSON 里有什么；解析不出信封才是"答非所问"。
      const text = await response.text();
      try {
        return JSON.parse(text);
      } catch {
        return {
          ok: false,
          error: {
            code: response.ok ? 'transport/rpc-failed' : 'transport/rpc-http-error',
            message: `HTTP ${response.status}: ${text.slice(0, 200)}`,
          },
        };
      }
    };

    const events = ({ since, query }) => {
      // §4.8 启动序列第 5 步：`since` 查询串 + `client=shell` + `shellPid` + `window`。
      // 后三个由 U24 的窗口生命周期带过来，这里只把它们与 `since` 一起送上。
      const url_ = socketUrl(url, ENDPOINTS.EVENTS, { ...query, since }, token);
      return openSocket(url_);
    };

    const stream = ({ sessionId, transport, query }) => {
      const url_ = socketUrl(url, streamPathOf(transport), { ...query, sessionId }, token);
      return openSocket(url_);
    };

    return { rpc, events, stream };
  };

  const current = given.url !== undefined || given.token !== undefined
    ? bridgeFor({ url: given.url, token: given.token })
    : null;

  return Object.freeze({
    /** 接缝侧 `transport().connect(...)` 调的就是这里；换一份发现文件 = 换一份实现。 */
    connect: options => {
      const next = options !== null && typeof options === 'object'
        ? { url: options.url, token: options.token }
        : { url: undefined, token: undefined };
      const bound = bridgeFor(next);
      return {
        rpc: bound.rpc,
        events: bound.events,
        stream: bound.stream,
      };
    },
    /** 已带着发现文件构造时，直接就是一条可用实现（壳主进程在启动序列第 3–4 步之后用它）。 */
    ...(current ?? {}),
  });
}
