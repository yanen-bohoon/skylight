import { contextBridge, ipcRenderer } from 'electron';
import { createPreloadKernel } from '../../../shell/preload-kernel.mjs';

/**
 * U36 截图驱动的 preload（**只在驱动窗口里用**，生产窗口用 `shell/preload.mjs`）。
 *
 * 它暴露的 `window.ioWorkbench` **就是生产 preload 的同一份 kernel**：形状、启动失败通道、
 * 资产基址全都来自 `shell/preload-kernel.mjs`，区别只在主进程那一侧——`main.mjs` 用剧本主机
 * 回答同一组 `io-workbench:*` IPC。
 *
 * 评审 K1 的教训：驱动页曾经自己拼一份 `ioWorkbench`（并在里面补 `onHostFailed`），于是
 * 生产 `connect()` 少了键也照样能拍出 S45。现在没有第二份接缝，S45 走的是生产路径。
 */
contextBridge.exposeInMainWorld('ioWorkbench', createPreloadKernel(ipcRenderer));
