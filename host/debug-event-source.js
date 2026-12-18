/**
 * 真实串口事件源（L3）：trace 与 experiment 共用的采集骨架。
 *
 * 只订阅既有串口会话的帧，不打开 COM 口、不新建事件总线、不写第二条日志：
 * - 默认不消费历史：`serial.subscribe` 先给一帧 snapshot，这里忽略它；
 * - 只把 RX 行交给调用方；TX/agent/flash 行不是设备事件，直接跳过；
 * - 会话进入 error/disconnected/waiting-device 时通知 sourceLost，调用方自己决定
 *   如何记账（trace 停止并记 sourceLost，experiment 记缺口/无效）。
 *
 * 事件时间只来自行的 hostTime 或调用时刻（主机时钟）；没有设备时间就不推断。
 *
 * L3：不 import 服务，只调用传入的 serial 小接口（listSessions/subscribe）。
 */

export const SERIAL_EVENT_SOURCE = 'serial_event';

/** 会话状态帧里视为“源丢失”的状态。 */
const LOST_STATES = Object.freeze(['error', 'disconnected', 'waiting-device']);

/**
 * @param {{
 *   serial: { subscribe: Function },
 *   scope: object,
 *   streamRef: string,
 *   onEvent: (line: object) => void,
 *   onSourceLost?: (state: string) => void,
 *   onSnapshot?: (frame: object) => void,
 * }} options
 */
export function createSerialEventSource({ serial, scope, streamRef, onEvent, onSourceLost = null, onSnapshot = null } = {}) {
  if (serial === null || typeof serial?.subscribe !== 'function') {
    throw new TypeError('串口事件源需要 serial.subscribe');
  }
  if (typeof streamRef !== 'string' || streamRef.trim() === '') throw new TypeError('串口事件源需要 streamRef');
  if (typeof onEvent !== 'function') throw new TypeError('串口事件源需要 onEvent');
  let closed = false;
  const unsubscribe = serial.subscribe(streamRef, (frame) => {
    if (closed) return;
    if (frame?.type === 'snapshot') {
      if (typeof onSnapshot === 'function') onSnapshot(frame);
      return;
    }
    if (frame?.type === 'data' && Array.isArray(frame.lines)) {
      for (const line of frame.lines) {
        if (line?.kind === 'tx' || line?.source === 'agent' || line?.source === 'flash') continue;
        onEvent(line);
      }
    }
    if (frame?.type === 'state' && LOST_STATES.includes(frame.state) && typeof onSourceLost === 'function') {
      onSourceLost(frame.state);
    }
  }, { scope });
  return Object.freeze({
    streamRef,
    close() {
      if (closed) return;
      closed = true;
      try {
        unsubscribe?.();
      } catch {
        // 断开订阅失败不改变调用方的停止结论。
      }
    },
  });
}

/** 一行串口数据 → trace 事件视图；序号由调用方分配。 */
export function serialTraceEventOf(line, { streamRef, generation, runId, evidenceRef, now = Date.now, monotonic = null } = {}) {
  return {
    source: SERIAL_EVENT_SOURCE,
    streamRef,
    generation,
    runId,
    hostTime: Number.isFinite(line?.hostTime) ? line.hostTime : now(),
    // 主机单调时间与墙上时间分开：跨时钟缺同步依据时只比较同源单调时间。
    hostMonotonic: Number.isFinite(monotonic) ? monotonic : (typeof performance !== 'undefined' ? performance.now() : now()),
    clock: 'host-monotonic',
    deviceTime: null,
    evidenceRef,
    text: typeof line?.text === 'string' ? line.text : String(line?.text ?? ''),
  };
}
