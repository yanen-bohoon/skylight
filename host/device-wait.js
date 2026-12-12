/**
 * 「等设备上线」的唯一判定口。
 *
 * 三个入口都在问同一个问题——这个会话现在有没有设备——然后各自等一会儿：
 * `serial_session wait-online`、`serial_flash`、`serial_log wait`。以前三处各写
 * 一遍「哪些状态算不在线」「不在线/超时/多设备各报哪个码」，同一个等待因此能
 * 在三处报出不一样的码。这里只留两张表：状态 → 结论，结论 → 码。入口保留的
 * 只有「等多久」和自己的文案（码与文案是既有行为，本模块不改）。
 *
 * L0：纯数据与纯函数，不碰会话、不做等待。等待本身要 await、要 signal，属于入口。
 */

/**
 * 等设备能报出的三个码。
 *
 * 让调用方读 `DEVICE_WAIT_CODES.timeout` 而不是再写一遍 `'device/timeout'`：
 * 字面量散在调用点就是下一个漂移点，上一个漂移点正是这里。
 */
export const DEVICE_WAIT_CODES = Object.freeze({
  offline: 'device/offline',
  timeout: 'device/timeout',
  ambiguous: 'device/ambiguous',
});

/**
 * 设备状态 → 结论。
 *
 * - `online`：有设备（`connected`）；
 * - `offline`：设备不在，但等一等可能回来——「等设备」唯一要等的结论；
 * - `ambiguous`：多个设备匹配，等下去不会自己变唯一，必须人工选端口；
 * - `suspended`：烧录窗口挂起了物理通道（`flashing` / `resuming`），不是设备消失；
 * - `unknown`：表里没有的状态（`disconnected` 以及将来新增的状态）。
 *
 * `suspended` 与 `unknown` 单独成档不是过度设计：烧录工具自己就活在烧录窗口里
 * （不能等自己），而 `serial_log wait` 要等窗口结束；`disconnected` 则是「会话都
 * 没了」。三处对这些状态的处理本来就不同，表只负责把这种不同叫出名字，不再让它
 * 继续藏在各调用点的状态字符串比较里。
 */
export const DEVICE_WAIT_STATUS = Object.freeze({
  online: 'online',
  offline: 'offline',
  ambiguous: 'ambiguous',
  suspended: 'suspended',
  unknown: 'unknown',
});

const STATUS_BY_STATE = Object.freeze({
  connected: DEVICE_WAIT_STATUS.online,
  'waiting-device': DEVICE_WAIT_STATUS.offline,
  connecting: DEVICE_WAIT_STATUS.offline,
  reconnecting: DEVICE_WAIT_STATUS.offline,
  error: DEVICE_WAIT_STATUS.offline,
  ambiguous: DEVICE_WAIT_STATUS.ambiguous,
  flashing: DEVICE_WAIT_STATUS.suspended,
  resuming: DEVICE_WAIT_STATUS.suspended,
});

/**
 * @param {string | null | undefined} state A `SerialSession` state.
 * @returns {string} One of `DEVICE_WAIT_STATUS`.
 */
export function deviceWaitStatus(state) {
  // 「不知道」不等于「离线」：不报状态的会话按在线处理，否则老会话会被当成掉线。
  // 这也是 `serial_log` 的 `online` 字段一直以来的算法，本模块只是把它写成一处。
  if (state === null || state === undefined) return DEVICE_WAIT_STATUS.online;
  return STATUS_BY_STATE[state] ?? DEVICE_WAIT_STATUS.unknown;
}
