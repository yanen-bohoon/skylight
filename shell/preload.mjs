import { contextBridge, ipcRenderer } from 'electron';

/**
 * 渲染进程与主机之间唯一的桥（冻结契约 a00db21 §2.1、§4.1、§8.2）。
 *
 * `window.ioWorkbench` 只在**这一处**暴露，形状就是 `client-src/lib/transport.js` 要的那个
 * 接缝内核：`connect({url, token})` 交出 `{rpc, events, stream}`。
 *
 * 根令牌**不出主进程**（`shell/main.mjs` 只把主机的 `{url, pid}` 交过来），所以三个能力都
 * 转发回主进程，由主进程里的 `shell/bridge.mjs` 发请求。代价是拿不到 `ws` 的 DOM WebSocket：
 * `events()` / `stream()` 交出来的是用 `addEventListener` 驱动的小适配器，帧是主进程转发的
 * UTF-8 文本——传输接缝在能跑真 Electron 的环境里再按需换成桥接直连（U36）。
 */

/** 主进程转发过来的帧只有两种：文本帧与关闭。事件对象只补 `data`，接缝照 DOM 的样子读。 */
function createChannel(channel) {
  const listeners = new Map();
  const emit = (type, event) => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  };
  ipcRenderer.on(channel, (_sender, message) => {
    if (message !== null && typeof message === 'object' && message.close === true) {
      emit('close', { code: message.code ?? 1000, reason: message.reason ?? '' });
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
 * U36 B3：启动失败（主进程的 `HOST_FAILED_CHANNEL`，载荷 `{code, message}`）。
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

const kernel = Object.freeze({
  /**
   * U36：xterm 资产的同源基址。DSH 宿主有 `/serialLog/vendor/*` 路由，standalone 壳没有
   * HTTP 源，只能从随仓库交付的 `shell/vendor/xterm/` 同源加载（CSP connect-src 仍是 none）。
   * 渲染层（`ssh-terminal-viewport-constants.js`）把它拼到四个资产路径上；插件路径不变。
   */
  assets: Object.freeze({ vendorBase: './vendor/xterm' }),
  /**
   * U36 B3：启动失败（`host/start-failed`）只有这一条本地通道能到 P12。
   *
   * 主进程在窗口加载完成后才发；React 的 effect 订阅可能晚一拍，所以这里**留最后一条**，
   * 订阅时先把已经到的那条补给它——否则 P12 的 `code · message` 会因时序永远为空。
   */
  onHostFailed(listener) {
    if (typeof listener !== 'function') return () => {};
    if (lastHostFailure !== null) listener(lastHostFailure);
    hostFailureListeners.add(listener);
    return () => hostFailureListeners.delete(listener);
  },
  connect: () => Object.freeze({
    rpc: (action, params, options) => ipcRenderer.invoke('io-workbench:rpc', action, params, {
      signal: options?.signal === undefined ? null : true,
    }),
    events: (options) => {
      const channel = 'io-workbench:events';
      ipcRenderer.send('io-workbench:subscribe', { kind: 'events', since: options?.since, query: options?.query });
      return createChannel(channel);
    },
    stream: (options) => {
      const channel = `io-workbench:stream:${options?.sessionId ?? ''}`;
      ipcRenderer.send('io-workbench:subscribe', { kind: 'stream', ...options });
      return createChannel(channel);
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

contextBridge.exposeInMainWorld('ioWorkbench', kernel);
