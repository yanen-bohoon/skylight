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

import { traceEventSourceProblem } from './trace-event-source-contract.js';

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
  let sourceLostNotified = false;
  let cleanupError = null;

  // G4：串口流必须按**串口自己的 Channel 身份与串口权威 generation**绑定，绝不拿调用方
  // debug Channel 的 generation/channelId 过滤串口帧。串口掉线时 serial-session 先推进
  // generation 再发 waiting-device，因此状态丢失帧（waiting-device/error/disconnected）
  // 必须先触发 onSourceLost（不受代次比较拦截），随后立即停止接收该 trace 的事件。
  const hasStructuredChannelStream = typeof serial.subscribeChannel === 'function'
    && (typeof serial.serialStreamDescriptor === 'function' || typeof serial.channelDescriptor === 'function');
  let serialBinding = null;
  if (hasStructuredChannelStream) {
    try {
      serialBinding = typeof serial.serialStreamDescriptor === 'function'
        ? serial.serialStreamDescriptor({ streamRef, scope })
        : (serial.channelDescriptor({ devSessionId: streamRef, channelId, scope }) ?? null);
    } catch {
      serialBinding = null;
    }
  }
  const boundChannelId = typeof serialBinding?.channelId === 'string' && serialBinding.channelId !== ''
    ? serialBinding.channelId
    : (hasStructuredChannelStream ? null : channelId);
  const boundGeneration = Number.isInteger(serialBinding?.generation)
    ? serialBinding.generation
    : generation;

  const deliverLine = (line) => {
    // 同帧内的事件一次性交付（终态后同帧后续行由实验层做迟到审计计数，trace 层忽略）。
    if (Number.isInteger(boundGeneration) && Number.isInteger(line?.generation)
      && line.generation !== boundGeneration) return;
    if (line?.kind === 'tx' || line?.source === 'agent' || line?.source === 'flash') return;
    onEvent(line);
  };
  const handleLoss = (state) => {
    if (sourceLostNotified) return;
    sourceLostNotified = true;
    if (typeof onSourceLost === 'function') onSourceLost(state);
  };
  const frameIsCurrent = (frame, { allowAdvancedGeneration = false } = {}) => {
    if (typeof boundChannelId === 'string' && boundChannelId !== ''
      && typeof frame?.channelId === 'string' && frame.channelId !== '' && frame.channelId !== boundChannelId) return false;
    // 串口掉线先推进串口 generation 再发 waiting-device/error：allowAdvancedGeneration 时
    // 状态帧不因代次推进被丢（只拦低于绑定代次的历史旧帧）；普通路径严格比对代次。
    if (Number.isInteger(boundGeneration) && Number.isInteger(frame?.generation)) {
      // 串口路径：非丢失帧严格等于绑定的串口代次（掉线后新代次数据帧绝不进入旧 trace）；
      // 丢失状态帧（allowAdvancedGeneration）允许串口推进后的新代次（waiting-device 在递增后发出），
      // 但拦截低于绑定代次的历史状态帧。legacy 直订阅路径状态帧严格相等。
      if (allowAdvancedGeneration) {
        if (frame.generation < boundGeneration) return false;
      } else if (frame.generation !== boundGeneration) {
        return false;
      }
    }
    return true;
  };
  const receive = (frame) => {
    if (closed || frame === null || typeof frame !== 'object') return;
    if (frame.type === 'state' && LOST_STATES.includes(frame.state)) {
      if (!frameIsCurrent(frame, { allowAdvancedGeneration: hasStructuredChannelStream })) return;
      handleLoss(frame.state);
      return;
    }
    if (sourceLostNotified || !frameIsCurrent(frame)) return;
    if (frame.type === 'snapshot') {
      if (typeof onSnapshot === 'function') onSnapshot(frame);
      return;
    }
    if (frame.type === 'data' && Array.isArray(frame.lines)) {
      for (const line of frame.lines) deliverLine(line);
    }
  };

  const unsubscribe = hasStructuredChannelStream
    ? serial.subscribeChannel(streamRef, receive, {
      scope, channelId: boundChannelId ?? null, structured: true,
    })
    : serial.subscribe(streamRef, receive, { scope });
  const source = Object.freeze({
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
  const problem = traceEventSourceProblem(source);
  if (problem !== null) throw new TypeError(problem);
  return source;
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
