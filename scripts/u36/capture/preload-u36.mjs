import { contextBridge, ipcRenderer } from 'electron';

/**
 * U36 截图驱动的 preload（**只在驱动窗口里用**，生产窗口用 `shell/preload.mjs`）。
 *
 * 与生产 preload 的差别只有一条：`/rpc` 与两条 WebSocket 不再连主机，而是交给主进程的
 * 剧本主机回答。形状逐字同 `shell/preload.mjs` 的 kernel，所以 `client.js` 认不出区别。
 */
contextBridge.exposeInMainWorld('__u36Drive', {
  rpc: (action, params, options) => ipcRenderer.invoke('u36:rpc', action, params, options ?? null),
  send: (channel, payload) => ipcRenderer.send(channel, payload),
  onChannel: (channel, listener) => {
    if (typeof listener !== 'function') return;
    ipcRenderer.on(channel, (_event, message) => listener(message));
  },
  /**
   * 驱动页要写回的那一段真窗口页（主进程给的 `window.__u36Remainder`）。
   *
   * 走 preload 而不是页面自己 `fetch`：壳的 CSP 是 `connect-src 'none'`，那条 CSP 是
   * 被测对象的一部分，不该为截图放宽。这个值在每次导航后重新问一次主进程。
   */
  remainder: () => ipcRenderer.sendSync('u36:remainder'),
});
