/**
 * 生产 preload 的内核工厂（U36 K1）。
 *
 * 为什么单独一个模块：渲染层拿到的是 `window.skylight`，而 P12 的启动失败通道挂在
 * `connect()` 返回的**接缝对象**上（`shell/preload.mjs:connect()` → `build-client` 的
 * `windowBridge`）。原来 `onHostFailed` 只挂在顶层 kernel 上，`connect()` 里没有，于是生产
 * 壳里 `subscribeHostFailure()` 恒为空操作。
 *
 * 这里把「形状」收成一份纯工厂：生产 preload、截图驱动的 preload 与回归测试都拿同一个
 * `connect()` 结果断言，不再各造一份假接缝。`ipcRenderer` 注入进来，模块本身不 import
 * electron，Node 测试才能直接构造它。
 */

import { cancelledResult } from '../host/operation-result.js';
import {
  EVENTS_CHANNEL,
  RPC_CANCEL_CHANNEL,
  RPC_CHANNEL,
  STREAM_ACK_CHANNEL,
  SUBSCRIBE_CHANNEL,
  streamChannelOf,
  UNSUBSCRIBE_CHANNEL,
} from './ipc-channels.mjs';

/**
 * IPC 里的二进制帧还原成 ArrayBuffer（Buffer 在 preload 是 Uint8Array）。
 * 返回 null 表示这不是二进制帧，按文本/信封处理。
 */
function binaryFrameOf(message) {
  if (message instanceof ArrayBuffer) return message;
  if (ArrayBuffer.isView(message)) {
    return message.buffer.slice(message.byteOffset, message.byteOffset + message.byteLength);
  }
  return null;
}

/**
 * F2：一次 RPC 的请求号。取消通道只带这个号回主进程，不再用 `signal: true` 这种占位——
 * 主进程拿它建 `AbortController`，转成 HTTP 操作号与断连取消。
 */
let rpcSequence = 0;
function nextRequestId() {
  rpcSequence += 1;
  return `rpc-${Date.now().toString(36)}-${rpcSequence}`;
}

/**
 * F4/F5：一次订阅的本地号。preload 生成、主进程只读；关闭时按这个号精确注销，
 * 不再用「通道名」当身份——同一 sender 的同一通道重订阅后，旧号不能误关新 carrier。
 */
let subscribeSequence = 0;
function nextSubscribeId(kind) {
  subscribeSequence += 1;
  return `${kind}-${Date.now().toString(36)}-${subscribeSequence}`;
}

/**
 * F4：一帧在 IPC 上占的 UTF-8 字节数。用逐码元累加而不是 `TextEncoder.encode()`
 * 再取长度：后者会为每个 256 KiB 的日志帧再复制一份；这里只走一遍字符串。
 * 孤立代理项按 UTF-8 替换字符的 3 字节计，与主机 `Buffer.byteLength` 同口径。
 */
function utf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length
      && text.charCodeAt(index + 1) >= 0xdc00 && text.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4;
      index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function messageByteLength(message) {
  if (typeof message === 'string') return utf8ByteLength(message);
  if (message instanceof ArrayBuffer) return message.byteLength;
  if (ArrayBuffer.isView(message)) return message.byteLength;
  return 0;
}

/**
 * 一条订阅通道。
 *
 * F5 修的就是这里：旧实现每次 `createChannel` 都 `ipcRenderer.on(channel, …)`，而
 * `close()` 只发一条没人监听的 `${channel}:close` 并本地 emit——主进程的 Host carrier
 * 与 preload 的 IPC 监听都留到下一次导航/窗口销毁才清。现在：
 *
 * - 关闭是**幂等**的：本地 close、主进程发来的 `{close:true}`、重复调用都只派发一次
 *   `close` 事件，并移除这一条 `ipcRenderer` 监听；
 * - 关闭会显式发 `skylight:unsubscribe {subscribeId}`，主进程按号关掉那一条 carrier
 *   （不碰同 sender 的其它流）；
 * - 每收到一帧、交给本层监听器之后发 `skylight:stream-ack {subscribeId}`，让主进程
 *   扣掉这一帧的在途字节（F4 的 credit）。ACK 的边界是「桥接层已接纳」。
 *
 * `send` 死接口已删除：主进程从来没有 `${channel}:send` 的 handler，SSH 输入走
 * `ssh.write` RPC。保留一个永远静默丢数据的 `send` 比删掉更危险。
 */
function createChannel(ipcRenderer, channel, subscribeId) {
  const listeners = new Map();
  let listening = true;
  let closed = false;
  const emit = (type, event) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  };
  const detach = () => {
    if (!listening) return;
    listening = false;
    try {
      ipcRenderer.removeListener(channel, onMessage);
    } catch {
      // 渲染进程正在销毁：摘监听失败不改变「这条订阅已结束」。
    }
  };
  const ack = (bytes) => {
    try {
      ipcRenderer.send(STREAM_ACK_CHANNEL, { subscribeId, bytes });
    } catch {
      // 主进程已经走了：ACK 没有意义，也不该把渲染层的收帧路径弄断。
    }
  };
  const closeOnce = (code, reason, notifyMain) => {
    if (closed) return;
    closed = true;
    detach();
    if (notifyMain) {
      try {
        ipcRenderer.send(UNSUBSCRIBE_CHANNEL, { subscribeId });
      } catch {
        // 同上：注销消息送不出去时，主进程侧还有 sender destroyed / 导航收尾。
      }
    }
    emit('close', { code, reason });
  };
  /** 主进程 → preload 的唯一帧入口。 */
  const onMessage = (_sender, message) => {
    if (closed) return;
    if (message !== null && typeof message === 'object' && message.close === true) {
      // 主进程主动断开（例如 events 因 credit 用尽）：本地收尾同样只派发一次 close。
      // 仍发一条 unsubscribe：主进程可能已经先释放，重复号在那边是 no-op。
      closeOnce(message.code ?? 1000, message.reason ?? '', true);
      return;
    }
    // 二进制帧（PTY 字节）不能走 JSON.stringify：IPC 把主进程的 Buffer 交给 preload 是
    // Uint8Array，stringify 会变成 `{"0":101,...}` 的索引对象，xterm 一个字节都拿不到，
    // 实时回显与命令输出就永远不显示。这里还原成 ArrayBuffer，接缝形状与浏览器
    // WebSocket（binaryType='arraybuffer'）一致。
    const binary = binaryFrameOf(message);
    const payload = binary !== null
      ? binary
      : (typeof message === 'string' ? message : JSON.stringify(message));
    const bytes = payload instanceof ArrayBuffer ? payload.byteLength : utf8ByteLength(payload);
    try {
      emit('message', { data: payload });
    } finally {
      // 即使某个监听器抛错，这一帧已经交给了本层：ACK 必须发出去，否则主进程的
      // credit 会被一帧永远占着，慢一点就会把整条订阅拖进限流。
      if (!closed) ack(bytes);
    }
  };
  ipcRenderer.on(channel, onMessage);
  const socket = {
    get readyState() {
      return closed ? 3 : 1;
    },
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener));
    },
    close() {
      // 调用方主动关闭：纯本地收尾 + 一条 unsubscribe；不把 close 再送回主进程。
      closeOnce(1000, '', true);
    },
  };
  return { socket, close: () => socket.close(), subscribeId };
}

/**
 * 建一份 preload 内核（`window.skylight` 的形状）。
 *
 * @param {{ on: Function, removeListener: Function, send: Function, invoke: Function }} ipcRenderer
 * @returns {Readonly<{ assets: object, onHostFailed: Function, titleBarTheme: Function, connect: Function }>}
 */
export function createPreloadKernel(ipcRenderer) {
  if (ipcRenderer === null || typeof ipcRenderer !== 'object'
    || typeof ipcRenderer.on !== 'function'
    || typeof ipcRenderer.send !== 'function'
    || typeof ipcRenderer.invoke !== 'function') {
    throw new TypeError('createPreloadKernel needs an ipcRenderer-like {on, removeListener, send, invoke}');
  }

  /**
   * U36 B3：启动失败（主进程 `HOST_FAILED_CHANNEL`，载荷 `{code, message}`）。
   *
   * 只留最后一帧：主进程在窗口 `did-finish-load` 之后才发，而渲染层的 effect 订阅可能晚
   * 一拍——补发这一条，P12 的 `code · message` 才不会因时序永远为空。
   */
  const hostFailureListeners = new Set();
  let lastHostFailure = null;
  ipcRenderer.on('skylight:host-failed', (_event, message) => {
    lastHostFailure = message !== null && typeof message === 'object'
      ? Object.freeze({ code: typeof message.code === 'string' ? message.code : '', message: typeof message.message === 'string' ? message.message : '' })
      : Object.freeze({ code: '', message: '' });
    for (const listener of [...hostFailureListeners]) listener(lastHostFailure);
  });

  /** 订阅启动失败：已有那一条先补发；返回清理函数。 */
  function onHostFailed(listener) {
    if (typeof listener !== 'function') return () => {};
    if (lastHostFailure !== null) listener(lastHostFailure);
    hostFailureListeners.add(listener);
    return () => hostFailureListeners.delete(listener);
  }

  return Object.freeze({
    /**
     * U36：xterm 资产的同源基址。DSH 宿主有 `/serialLog/vendor/*` 路由，standalone 壳没有
     * HTTP 源，只能从随仓库交付的 `shell/vendor/xterm/` 同源加载（CSP connect-src 仍是 none）。
     * 渲染层（`ssh-terminal-viewport-constants.js`）把它拼到四个资产路径上；插件路径不变。
     */
    assets: Object.freeze({ vendorBase: './vendor/xterm' }),
    onHostFailed,
    /**
     * 壳自绘顶栏与 Windows 原生标题栏按钮的配色之间的一条本地通知（`dark|light`）。
     * 只是外观，不碰主机；`shell/theme.js` 在每次落主题后调用。
     */
    titleBarTheme: (theme) => ipcRenderer.send('skylight:titlebar-theme', { theme }),
    connect: () => Object.freeze({
      /**
       * U36 K1：P12 的启动失败通道必须挂在这个接缝对象上——`build-client` 拿 `connect()`
       * 的结果当 `windowBridge`，`shutdown.js` 只认 `windowBridge.onHostFailed`。委托给同一份
       * 「最后一帧补发」，不复制逻辑。
       */
      onHostFailed,
      rpc: (action, params, options) => {
        const source = options !== null && typeof options === 'object' ? options : {};
        const signal = source.signal;
        // 调用方给了请求号就复用（同一逻辑操作的重试才能被判成"同一次"），否则每次现生成。
        const requestId = typeof source.requestId === 'string' && source.requestId !== ''
          ? source.requestId
          : nextRequestId();
        const invokeOptions = { requestId };
        if (Number.isInteger(source.deadlineMs) && source.deadlineMs > 0) {
          invokeOptions.deadlineMs = source.deadlineMs;
        }
        // 已经取消的调用不再进主进程：回统一取消终态，事件/计时器一个都不建。
        if (signal !== null && signal !== undefined && signal.aborted === true) {
          return Promise.resolve(cancelledResult({ operationId: requestId, reason: 'caller' }));
        }
        const onAbort = () => ipcRenderer.send(RPC_CANCEL_CHANNEL, { requestId });
        const listening = signal !== null && signal !== undefined && typeof signal.addEventListener === 'function';
        if (listening) signal.addEventListener('abort', onAbort, { once: true });
        let answer;
        try {
          answer = ipcRenderer.invoke(RPC_CHANNEL, action, params, invokeOptions);
        } catch (error) {
          // invoke 同步抛（通道没注册/参数不可序列化）：别把 abort 监听留在调用方 signal 上。
          if (listening) signal.removeEventListener('abort', onAbort);
          throw error;
        }
        return Promise.resolve(answer).finally(() => {
          if (listening) signal.removeEventListener('abort', onAbort);
        });
      },
      events: (options) => {
        const subscribeId = nextSubscribeId('events');
        // 先挂监听再发订阅：主进程可能立刻推首帧（reset/snapshot），监听晚一步就会
        // 丢掉「这条连接已经建立」的证据。
        const channel = createChannel(ipcRenderer, EVENTS_CHANNEL, subscribeId);
        ipcRenderer.send(SUBSCRIBE_CHANNEL, {
          kind: 'events',
          subscribeId,
          // F4：声明本端会按帧回 ACK；主进程只对声明了的订阅计 credit，旧 driver 不受影响。
          credit: true,
          since: options?.since,
          query: options?.query,
        });
        return channel;
      },
      stream: (options) => {
        const subscribeId = nextSubscribeId('stream');
        const channel = createChannel(ipcRenderer, streamChannelOf(options?.sessionId), subscribeId);
        ipcRenderer.send(SUBSCRIBE_CHANNEL, {
          ...options,
          kind: 'stream',
          subscribeId,
          credit: true,
        });
        return channel;
      },
      /**
       * U29：窗口 × 与渲染层窗口动作的**本地**通道，与主机无关。
       *
       * `onWindowEvent` 收主进程发来的 "open-shutdown-confirm"（窗口 × 需要进 P6 时）；
       * `windowCommand` 只有最小化与真关窗两件事——关主机不在这里，只有 `host.shutdown`。
       */
      onWindowEvent(listener) {
        if (typeof listener !== 'function') return () => {};
        const handler = (_event, message) => listener(message);
        ipcRenderer.on('skylight:window', handler);
        return () => ipcRenderer.removeListener('skylight:window', handler);
      },
      windowCommand(command) {
        ipcRenderer.send('skylight:window-command', { command });
      },
    }),
  });
}
