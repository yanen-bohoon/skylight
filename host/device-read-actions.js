/**
 * 壳侧设备读取动作名（阶段 4，item 104）。
 *
 * 这两个名字**不属于** `host/protocol.js` 的公开 41 个动作，也不对应任何 MCP 工具或
 * CLI 命令：它们只在 Host 的 F7 能力声明里以 `entries: ['shell']` 注册，经 `/rpc`
 * 的壳专用分派口执行。渲染层的设备状态模型与 Host 的能力声明必须读同一份名字，
 * 所以常量放在这个 L0 纯数据模块里，由 `scripts/build-client.mjs` 内联进 `client.js`
 * （与 `host/protocol.js` 同一套共享内核规则：client-src 只许 import 白名单里的 host 模块）。
 *
 * L0：零 import、零副作用。
 */

/** 两个只读动作的稳定名字。改名字等于换一个动作，必须重新过能力装配校验。 */
export const DEVICE_READ_ACTION_NAMES = Object.freeze({
  LIST: 'devices.list',
  STATE: 'devices.state',
});

/** 扁平顺序表（阅读顺序：先目录，后单设备）。 */
export const DEVICE_READ_ACTION_LIST = Object.freeze(Object.values(DEVICE_READ_ACTION_NAMES));
