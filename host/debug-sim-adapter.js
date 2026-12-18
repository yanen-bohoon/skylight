/**
 * D1 模拟调试适配器：只产生**假证据**，不碰真实探针/串口/工具进程。
 *
 * 与 D2 的假进程适配器共用 `DebugSession` 的适配器接口（`request`/`close`/`stats`）。
 * 每个 `step` 请求等一个可注入的短延迟，用来让"进度 / 取消 / 超时"在真实时钟下可观察；
 * 默认关闭时这个类根本不会被构造（见 `host/debug-service.js`）。
 *
 * 取消/期限：请求监听 `signal`，中止时清掉计时器与监听并返回既有 `cancelledResult`；
 * 请求自己的 `timeoutMs` 到点返回 `deadlineExceededResult`。两种终态都只结算一次。
 *
 * L0：只 import `operation-result.js`。
 */

import { cancelledResult, deadlineExceededResult } from './operation-result.js';

const DEFAULT_LATENCY_MS = 40;

/**
 * @param {{
 *   now?: () => number,
 *   setTimer?: Function,
 *   clearTimer?: Function,
 *   latencyMs?: number,
 * }} [options]
 */
export function createSimDebugAdapter({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, latencyMs = DEFAULT_LATENCY_MS } = {}) {
  let closed = false;
  let pending = 0;
  let timers = 0;
  let listeners = 0;

  function request({ id = null, operationId = null, method = 'step', params = {}, signal = null, timeoutMs = 1000, latencyMs: latency = latencyMs } = {}) {
    if (closed) {
      return Promise.resolve(cancelledResult({ operationId: typeof operationId === 'string' ? operationId : typeof id === 'string' ? id : undefined, reason: 'close' }));
    }
    const terminalId = typeof operationId === 'string' && operationId !== ''
      ? operationId
      : typeof id === 'string' && id !== '' ? id : undefined;
    const wait = Number.isInteger(latency) && latency >= 0 ? latency : DEFAULT_LATENCY_MS;
    const limit = Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : Math.max(250, wait * 4);
    const timeoutFirst = limit < wait;
    pending += 1;
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let listener = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimer(timer);
          timer = null;
          timers -= 1;
        }
        if (listener !== null) {
          signal?.removeEventListener?.('abort', listener);
          listener = null;
          listeners -= 1;
        }
        pending -= 1;
      };
      const settle = (result) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      if (signal !== null && signal !== undefined && typeof signal.addEventListener === 'function') {
        listener = () => settle(cancelledResult({ operationId: terminalId, reason: 'caller' }));
        if (signal.aborted === true) {
          listener = null;
          settle(cancelledResult({ operationId: terminalId, reason: 'caller' }));
          return;
        }
        signal.addEventListener('abort', listener, { once: true });
        listeners += 1;
      }
      timer = setTimer(() => {
        timer = null;
        timers -= 1;
        if (timeoutFirst) {
          settle(deadlineExceededResult({ operationId: terminalId }));
          return;
        }
        settle({
          ok: true,
          simulated: true,
          value: {
            method,
            step: Number.isInteger(params.step) ? params.step : null,
            steps: Number.isInteger(params.steps) ? params.steps : null,
            at: now(),
            simulated: true,
          },
        });
      }, timeoutFirst ? limit : wait);
      timers += 1;
    });
  }

  async function close() {
    closed = true;
  }

  function stats() {
    return { timers, listeners, pending, processes: 0, closed };
  }

  return Object.freeze({ request, close, stats });
}
