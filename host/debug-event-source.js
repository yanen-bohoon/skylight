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
export function createSerialEventSource({
  serial, scope, streamRef, onEvent, onSourceLost = null, onSnapshot = null,
  generation = null, channelId = null,
} = {}) {
  if (serial === null || typeof serial?.subscribe !== 'function') {
    throw new TypeError('串口事件源需要 serial.subscribe');
  }
  if (typeof streamRef !== 'string' || streamRef.trim() === '') throw new TypeError('串口事件源需要 streamRef');
  if (typeof onEvent !== 'function') throw new TypeError('串口事件源需要 onEvent');
  let closed = false;
  let cleanupError = null;
  // G2/G4：过期代次的事件一律隔离，绝不写入 trace/实验缓冲或当前投影；未来代次同样按协议错误忽略。
  const frameIsCurrent = (frame) => {
    if (typeof channelId === 'string' && channelId !== ''
      && typeof frame?.channelId === 'string' && frame.channelId !== '' && frame.channelId !== channelId) return false;
    if (Number.isInteger(generation) && Number.isInteger(frame?.generation) && frame.generation !== generation) return false;
    return true;
  };
  const unsubscribe = serial.subscribe(streamRef, (frame) => {
    if (closed) return;
    if (!frameIsCurrent(frame)) return;
    if (frame?.type === 'snapshot') {
      if (typeof onSnapshot === 'function') onSnapshot(frame);
      return;
    }
    if (frame?.type === 'data' && Array.isArray(frame.lines)) {
      for (const line of frame.lines) {
        if (Number.isInteger(generation) && Number.isInteger(line?.generation) && line.generation !== generation) continue;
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
      if (closed) return cleanupError;
      closed = true;
      try {
        const result = unsubscribe?.();
        if (typeof result === 'string' && result.trim() !== '') cleanupError = result.trim();
        else if (result !== null && typeof result === 'object' && typeof result.message === 'string') cleanupError = result.message;
      } catch (error) {
        // 不吞释放失败：调用方（trace/experiment）据此保留 cleaning 与失败原因。
        cleanupError = typeof error?.message === 'string' && error.message !== '' ? error.message : 'unsubscribe-failed';
      }
      return cleanupError;
    },
    get cleanupError() { return cleanupError; },
  });
}

/** 一行串口数据 → trace 事件视图；序号由调用方分配。 */
export function serialTraceEventOf(line, { streamRef, generation, runId, evidenceRef, now = Date.now, monotonic = null } = {}) {
  const hostMonotonic = Number.isFinite(monotonic)
    ? monotonic
    : (Number.isFinite(line?.hostMonotonic) ? line.hostMonotonic : null);
  // 时钟域与真实携带的时间一致：有单调时间才标 host-monotonic，否则如实标 host-observed 墙钟。
  return {
    source: SERIAL_EVENT_SOURCE,
    streamRef,
    generation,
    runId,
    hostTime: Number.isFinite(line?.hostTime) ? line.hostTime : now(),
    hostMonotonic,
    clock: hostMonotonic !== null ? 'host-monotonic' : 'host-observed',
    deviceTime: null,
    evidenceRef,
    text: typeof line?.text === 'string' ? line.text : String(line?.text ?? ''),
  };
}
