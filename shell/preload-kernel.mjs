/**
 * 生产 preload 的内核工厂（U36 K1）。
 *
 * 为什么单独一个模块：渲染层拿到的是 `window.ioWorkbench`，而 P12 的启动失败通道挂在
 * `connect()` 返回的**接缝对象**上（`shell/preload.mjs:connect()` → `build-client` 的
 * `windowBridge`）。原来 `onHostFailed` 只挂在顶层 kernel 上，`connect()` 里没有，于是生产
 * 壳里 `subscribeHostFailure()` 恒为空操作。
 *
 * 这里把「形状」收成一份纯工厂：生产 preload、截图驱动的 preload 与回归测试都拿同一个
 * `connect()` 结果断言，不再各造一份假接缝。`ipcRenderer` 注入进来，模块本身不 import
 * electron，Node 测试才能直接构造它。
 */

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

/** 主进程转发过来的帧只有两种：文本帧与关闭。事件对象只补 `data`，接缝照 DOM 的样子读。 */
function createChannel(ipcRenderer, channel) {
  const listeners = new Map();
  const emit = (type, event) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  };
  ipcRenderer.on(channel, (_sender, message) => {
    if (message !== null && typeof message === 'object' && message.close === true) {
      emit('close', { code: message.code ?? 1000, reason: message.reason ?? '' });
      return;
    }
    // 二进制帧（PTY 字节）不能走 JSON.stringify：IPC 把主进程的 Buffer 交给 preload 是
    // Uint8Array，stringify 会变成 `{"0":101,...}` 的索引对象，xterm 一个字节都拿不到，
    // 实时回显与命令输出就永远不显示。这里还原成 ArrayBuffer，接缝形状与浏览器
    // WebSocket（binaryType='arraybuffer'）一致。
    const binary = binaryFrameOf(message);
    if (binary !== null) {
      emit('message', { data: binary });
      return;
    }
    emit('message', { data: typeof message === 'string' ? message : JSON.stringify(message) });
  });
  const socket = {
    readyState: 1,
    addEventListener(type, listener) {
      listeners.set(type, [...(listeners.get(type) ?? []), listener]);
    },
    removeEventListener(type, listener) {
      listeners.set(type, (listeners.get(type) ?? []).filter((item) => item !== listener));
    },
    send(data) {
      // 数据面只往上传输入事件；主进程知道往哪条流里写（会话 id 在 stream() 时就定死了）。
      ipcRenderer.send(`${channel}:send`, data);
    },
    close() {
      ipcRenderer.send(`${channel}:close`);
      emit('close', { code: 1000, reason: '' });
    },
  };
  return { socket, close: () => socket.close() };
}

/**
 * 建一份 preload 内核（`window.ioWorkbench` 的形状）。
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
  ipcRenderer.on('io-workbench:host-failed', (_event, message) => {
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
    titleBarTheme: (theme) => ipcRenderer.send('io-workbench:titlebar-theme', { theme }),
    connect: () => Object.freeze({
      /**
       * U36 K1：P12 的启动失败通道必须挂在这个接缝对象上——`build-client` 拿 `connect()`
       * 的结果当 `windowBridge`，`shutdown.js` 只认 `windowBridge.onHostFailed`。委托给同一份
       * 「最后一帧补发」，不复制逻辑。
       */
      onHostFailed,
      rpc: (action, params, options) => ipcRenderer.invoke('io-workbench:rpc', action, params, {
        signal: options?.signal === undefined ? null : true,
      }),
      events: (options) => {
        const channel = 'io-workbench:events';
        ipcRenderer.send('io-workbench:subscribe', { kind: 'events', since: options?.since, query: options?.query });
        return createChannel(ipcRenderer, channel);
      },
      stream: (options) => {
        const channel = `io-workbench:stream:${options?.sessionId ?? ''}`;
        ipcRenderer.send('io-workbench:subscribe', { kind: 'stream', ...options });
        return createChannel(ipcRenderer, channel);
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
        ipcRenderer.on('io-workbench:window', handler);
        return () => ipcRenderer.removeListener('io-workbench:window', handler);
      },
      windowCommand(command) {
        ipcRenderer.send('io-workbench:window-command', { command });
      },
    }),
  });
}
