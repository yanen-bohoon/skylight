import { contextBridge, ipcRenderer } from 'electron';
import { createPreloadKernel } from './preload-kernel.mjs';

/**
 * 渲染进程与主机之间唯一的桥（冻结契约 a00db21 §2.1、§4.1、§8.2）。
 *
 * `window.ioWorkbench` 只在**这一处**暴露，形状就是 `client-src/lib/transport.js` 要的那个
 * 接缝内核：`connect({url, token})` 交出 `{rpc, events, stream, onHostFailed, …}`。
 *
 * 根令牌**不出主进程**（`shell/main.mjs` 只把主机的 `{url, pid}` 交过来），所以三个能力都
 * 转发回主进程，由主进程里的 `shell/bridge.mjs` 发请求。代价是拿不到 `ws` 的 DOM WebSocket：
 * `events()` / `stream()` 交出来的是用 `addEventListener` 驱动的小适配器，帧是主进程转发的
 * UTF-8 文本——传输接缝在能跑真 Electron 的环境里再按需换成桥接直连（U36）。
 *
 * 形状本身住在 `shell/preload-kernel.mjs`：生产 preload、截图驱动与回归测试共用同一份工厂，
 * 避免「内核顶层有、connect() 里没有」这类断链（U36 K1）。
 */
contextBridge.exposeInMainWorld('ioWorkbench', createPreloadKernel(ipcRenderer));
