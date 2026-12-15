import { EMPTY_SNAPSHOT } from '../lib/snapshots.js';
import { normalizePorts, normalizeError, errorFromResult, errorFromThrow } from '../lib/errors.js';
import { PORT_POLL_INTERVAL_MS } from '../lib/model-constants.js';

/**
 * 列表自己不认识传输：调用方递进来的是接缝上的 `rpc`，动作名由装配处从冻结契约取
 * （§4.4 F `ports.list`）——这里不再抄一份字符串，G4 只允许动作名住在 `host/protocol.js`。
 */
export class PortListModel {
      #request = null;
      #controller = null;
      #requestId = 0;
      #disposed = false;
      #listeners = new Set();
      #snapshot = EMPTY_SNAPSHOT;
      #loadPorts;
      #now;
      #setInterval;
      #clearInterval;
      #pollTimer = null;
      #polling = false;

      constructor(loadPorts, now = () => Date.now(), timers = null) {
        if (typeof loadPorts !== 'function') throw new TypeError('PortListModel needs a load function');
        this.#loadPorts = loadPorts;
        this.#now = now;
        const injected = timers !== null && typeof timers === 'object' ? timers : null;
        // 包一层闭包再调用：浏览器里定时器方法脱离 window 调用会抛 Illegal invocation。
        this.#setInterval = injected !== null && typeof injected.setInterval === 'function'
          ? (callback, ms) => injected.setInterval(callback, ms)
          : (callback, ms) => (typeof setInterval === 'function' ? setInterval(callback, ms) : null);
        this.#clearInterval = injected !== null && typeof injected.clearInterval === 'function'
          ? (handle) => injected.clearInterval(handle)
          : (handle) => { if (typeof clearInterval === 'function') clearInterval(handle); };
      }

      getSnapshot = () => this.#snapshot;

      subscribe = (listener) => {
        if (this.#disposed || typeof listener !== 'function') return () => {};
        this.#listeners.add(listener);
        if (this.#snapshot.status === 'idle') void this.refresh();
        return () => {
          this.#listeners.delete(listener);
        };
      };

      refresh = () => {
        if (this.#disposed) return Promise.resolve();
        if (this.#request !== null) return this.#request;

        const requestId = this.#requestId + 1;
        this.#requestId = requestId;
        const controller = new AbortController();
        this.#controller = controller;

        let resolveRequest;
        let rejectRequest;
        const request = new Promise((resolve, reject) => {
          resolveRequest = resolve;
          rejectRequest = reject;
        });
        this.#request = request;
        request.then(
          () => {
            if (this.#request === request && this.#requestId === requestId) {
              this.#request = null;
              this.#controller = null;
            }
          },
          () => {
            if (this.#request === request && this.#requestId === requestId) {
              this.#request = null;
              this.#controller = null;
            }
          },
        );

        this.#publish({ ...this.#snapshot, status: 'loading', error: null });
        this.#load(requestId, controller).then(resolveRequest, rejectRequest);
        return request;
      };

      select = (stableId) => {
        if (this.#disposed) return;
        let next = null;
        if (typeof stableId === 'string' && stableId !== '') {
          next = this.#snapshot.ports.some(port => port.stableId === stableId)
            ? stableId
            : this.#snapshot.selectedStableId;
        }
        if (next === this.#snapshot.selectedStableId) return;
        this.#publish({ ...this.#snapshot, selectedStableId: next });
      };

      /** 对话框打开期间由模型启动：定时重拉端口目录，refresh 本身单飞，不会叠加请求。 */
      startPolling = (intervalMs = PORT_POLL_INTERVAL_MS) => {
        if (this.#disposed || this.#polling) return;
        const ms = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : PORT_POLL_INTERVAL_MS;
        this.#polling = true;
        this.#pollTimer = this.#setInterval(() => {
          if (this.#disposed || !this.#polling) return;
          void this.refresh();
        }, ms);
        this.#pollTimer?.unref?.();
      };

      stopPolling = () => {
        if (!this.#polling) return;
        this.#polling = false;
        if (this.#pollTimer !== null && this.#pollTimer !== undefined) this.#clearInterval(this.#pollTimer);
        this.#pollTimer = null;
      };

      dispose = () => {
        if (this.#disposed) return;
        this.#disposed = true;
        this.stopPolling();
        this.#requestId += 1;
        this.#controller?.abort();
        this.#controller = null;
        this.#request = null;
        this.#listeners.clear();
      };

      async #load(requestId, controller) {
        try {
          const result = await this.#loadPorts(controller.signal);
          if (this.#disposed || requestId !== this.#requestId) return;
          if (result === null || typeof result !== 'object' || result.ok !== true) {
            this.#publish({ ...this.#snapshot, status: 'error', error: errorFromResult(result) });
            return;
          }
          const ports = normalizePorts(result.value);
          if (ports === null) {
            this.#publish({
              ...this.#snapshot,
              status: 'error',
              error: normalizeError({ code: 'serialLog/invalid-response' }, 'serialLog/invalid-response'),
            });
            return;
          }
          const selectedStableId = this.#snapshot.selectedStableId !== null
            && ports.some(port => port.stableId === this.#snapshot.selectedStableId)
            ? this.#snapshot.selectedStableId
            : null;
          this.#publish({
            status: 'ready',
            ports,
            error: null,
            selectedStableId,
            lastUpdated: this.#now(),
          });
        } catch (error) {
          if (this.#disposed || requestId !== this.#requestId || controller.signal.aborted) return;
          this.#publish({ ...this.#snapshot, status: 'error', error: errorFromThrow(error) });
        }
      }

      #publish(snapshot) {
        if (this.#disposed) return;
        this.#snapshot = Object.freeze(snapshot);
        for (const listener of [...this.#listeners]) {
          try {
            listener();
          } catch {
            // A bad subscriber must not break the next refresh.
          }
        }
      }
    }
