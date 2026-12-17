/**
 * 壳 IPC 的通道名（阶段 1B F2、阶段 2A F4/F5）。
 *
 * 这些名字在 preload 与壳主进程**各写一遍**过一次：任意一边拼错都会静默失效
 * （取消永远到不了主进程、ACK 永远减不掉额度、unsubscribe 永远关不掉 carrier），
 * 所以名字只在这里出现。流通道由 `streamChannelOf` 统一拼，避免两端各拼一份前缀。
 */
export const RPC_CHANNEL = 'skylight:rpc';
export const RPC_CANCEL_CHANNEL = 'skylight:rpc-cancel';

/** F5：订阅协议。preload 在订阅时带 `subscribeId`，关闭时按同一个号精确注销。 */
export const SUBSCRIBE_CHANNEL = 'skylight:subscribe';
export const UNSUBSCRIBE_CHANNEL = 'skylight:unsubscribe';

/** F4：渲染端确认「已把帧交给本层监听器」。载荷 `{subscribeId}`，按帧先进先出。 */
export const STREAM_ACK_CHANNEL = 'skylight:stream-ack';

/** `/events` 事件面的 IPC 通道名。 */
export const EVENTS_CHANNEL = 'skylight:events';

/** 数据面每个会话一条通道（`skylight:stream:<sessionId>`）。 */
export function streamChannelOf(sessionId) {
  return `skylight:stream:${sessionId ?? ''}`;
}
