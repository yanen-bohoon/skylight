/**
 * WebSocket 路径的唯一定义。Host 注册路由与 Client 拼流地址都从这里取，
 * 任何一半都不许再写一份字面量——路径写错一侧不会报错，只会静默连不上。
 *
 * G3：串口日志流与 SSH 终端流合并为一条按 Channel 订阅的流入口；旧的两条
 * 重复流路径已删除（不保留兼容别名）。
 *
 * L0：没有 import，也不认识外部世界。
 */
export const CHANNEL_STREAM_PATH = '/channel/stream';
