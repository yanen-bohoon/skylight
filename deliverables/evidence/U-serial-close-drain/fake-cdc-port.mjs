/**
 * 临时实验脚本（不进入产品代码）：模拟一个 Windows USB CDC 串口。
 *
 * 为什么要自己写：本机没有 com0com/socat 之类的虚拟串口对，而唯一真实串口
 * COM18 上接着 ESP32，按任务边界不允许向真实设备写入。所以用这个替身精确
 * 复刻三层现实：
 *   1. JS 层 write() 立刻返回（Node Writable 只是把字节放进缓冲，不等驱动）；
 *   2. 驱动/硬件按波特率把字节一点点发出去（线速率 = baudRate/10 B/s）；
 *   3. close 有三种真实世界里都出现过的语义：
 *      - cancel-close  : CancelIoEx 立刻打断 + CloseHandle 立即返回（理想路径）
 *      - wait-tx       : 驱动在 CloseHandle 里等 TX 排空才返回（"缓存慢慢吐"）
 *      - hang          : close 回调与 close 事件永远不回来（ESP32 原生 USB 已知症状）
 *   destroy() 只销毁 JS 流对象，不释放原生句柄 —— 与 serialport 的实际行为一致
 *   （@serialport/stream 没有实现 _destroy → 不会调用 binding.close）。
 */

export class FakeCdcPort {
  /**
   * @param {{path: string, baudRate: number, closeMode: 'cancel-close'|'wait-tx'|'hang', bytesPerSecond?: number}} options
   */
  constructor({ path = 'COM18', baudRate = 115200, closeMode = 'cancel-close', bytesPerSecond = null, closeDelayMs = 0 } = {}) {
    this.path = path;
    this.baudRate = baudRate;
    this.bytesPerSecond = bytesPerSecond ?? baudRate / 10;
    this.closeMode = closeMode;
    // closeMode 'delay'：驱动在 CloseHandle 里固定卡 N 毫秒才回来（RX 侧积压时的手感）
    this.closeDelayMs = closeDelayMs;

    this.isOpen = true;
    // serialport 的 SerialPortStream 把原生句柄放在 .port 上，native close 读 .port.fd
    this.port = { fd: 0x1a2b, isOpen: true };
    this.handlers = new Map();

    this.acceptedBytes = 0;    // 应用/OS 已接收、还没发到线上的字节
    this.transmittedBytes = 0;
    this.pending = 0;
    this.destroyed = false;
    this.closeCalledAt = null;
    this.closedAt = null;
    this.handleReleasedAt = null;
    this.destroyCalledAt = null;
    this.closeCallbackFired = false;
    this.closeEventFired = false;
    this._pump = setInterval(() => this.#drainTick(), 5);
    this._pump.unref?.();
    this._lastTick = Date.now();
  }

  #drainTick() {
    const now = Date.now();
    const dt = (now - this._lastTick) / 1000;
    this._lastTick = now;
    if (this.pending <= 0) return;
    const budget = Math.max(1, Math.floor(this.bytesPerSecond * dt));
    const moved = Math.min(budget, this.pending);
    this.pending -= moved;
    this.transmittedBytes += moved;
    if (this.pending === 0) this.#maybeFinishClose();
  }

  #maybeFinishClose() {
    if (this.closeCalledAt === null || this.closedAt !== null) return;
    if (this.closeMode !== 'wait-tx' || this.pending > 0) return;
    this.#releaseHandle();
  }

  #releaseHandle() {
    if (this.closedAt !== null) return;
    this.closedAt = Date.now();
    this.handleReleasedAt = this.closedAt;
    this.isOpen = false;
    if (this.port !== null) this.port.isOpen = false;
    this.closeCallbackFired = true;
    if (typeof this._closeCallback === 'function') {
      const cb = this._closeCallback;
      this._closeCallback = null;
      cb(null);
    }
    this.closeEventFired = true;
    for (const handler of [...(this.handlers.get('close') ?? [])]) handler();
  }

  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  once(event, handler) {
    const wrapper = (...args) => {
      this.off(event, wrapper);
      handler(...args);
    };
    this.on(event, wrapper);
  }

  off(event, handler) {
    const list = (this.handlers.get(event) ?? []).filter((entry) => entry !== handler);
    this.handlers.set(event, list);
  }

  emit(event, ...args) {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(...args);
  }

  open(callback) {
    this.isOpen = true;
    queueMicrotask(() => callback(null));
  }

  set(_options, callback) {
    queueMicrotask(() => callback(null));
  }

  /** 与 Node Writable 的 write() 语义一致：收下字节立刻返回，不等驱动。 */
  write(data, callback) {
    const length = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(String(data ?? ''));
    this.acceptedBytes += length;
    this.pending += length;
    this._lastTick = Date.now();
    if (typeof callback === 'function') queueMicrotask(() => callback(null));
    return this.pending < 64 * 1024;
  }

  close(callback) {
    this.closeCalledAt = Date.now();
    this._closeCallback = typeof callback === 'function' ? callback : null;
    if (this.closeMode === 'hang') return;                       // 回调与事件永不到来
    if (this.closeMode === 'delay') {
      setTimeout(() => this.#releaseHandle(), this.closeDelayMs);
      return;
    }
    if (this.closeMode === 'wait-tx' && this.pending > 0) return; // 等 TX 排空
    queueMicrotask(() => this.#releaseHandle());
  }

  /** Node Duplex.destroy()：只销毁 JS 流对象，不碰原生句柄。 */
  destroy() {
    this.destroyCalledAt = Date.now();
    this.destroyed = true;
    queueMicrotask(() => this.emit('close'));
    return this;
  }

  /** 供实验报告用：把时间线摊平成相对毫秒。 */
  timeline(t0) {
    const rel = (value) => (value === null ? null : Number((value - t0).toFixed(1)));
    return {
      closeMode: this.closeMode,
      closeCalledMs: rel(this.closeCalledAt),
      destroyCalledMs: rel(this.destroyCalledAt),
      closedMs: rel(this.closedAt),
      closeCallbackFired: this.closeCallbackFired,
      closeEventFired: this.closeEventFired,
      handleReleased: this.handleReleasedAt !== null,
      pendingBytesAtEnd: this.pending,
      acceptedBytes: this.acceptedBytes,
      transmittedBytes: this.transmittedBytes,
    };
  }
}
