/**
 * WebSocket 路径的唯一定义。Host 注册路由与 Client 拼流地址都从这里取，
 * 任何一半都不许再写一份字面量——路径写错一侧不会报错，只会静默连不上。
 *
 * L0：没有 import，也不认识外部世界。
 */
export const SERIAL_LOG_STREAM_PATH = '/serialLog/stream';

export const SSH_TERMINAL_STREAM_PATH = '/serialLog/ssh/terminal/stream';
