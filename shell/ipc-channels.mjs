/**
 * 壳 IPC 的通道名（阶段 1B F2）。
 *
 * `/rpc` 的请求号与取消通道由 preload 与壳主进程**各写一遍**过一次：`skylight:rpc-cancel`
 * 只要一边拼错就静默失效（取消永远到不了主进程），所以名字只在这里出现。
 * 其余窗口/订阅通道仍留在各自的模块里（它们本来就只有一端实现）。
 */
export const RPC_CHANNEL = 'skylight:rpc';
export const RPC_CANCEL_CHANNEL = 'skylight:rpc-cancel';
