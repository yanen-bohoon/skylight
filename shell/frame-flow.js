/**
 * Electron 桥的传递背压（阶段 2A F4）。
 *
 * 审计 F4 的断点：Host 的 `/serialLog/stream`、`/ssh/terminal/stream` 与 `/events` 都在
 * WebSocket 上做了源头水位，但 `shell/main.mjs` 的 `WebContents.send` 只把帧往渲染进程
 * 一推就返回——Electron 的 IPC 队列对主进程是不可见的，渲染进程一卡，主进程就可能在
 * 不知情的情况下堆住任意多帧。这里补的是**最后一段**：按订阅记「已送出但渲染端还没
 * 确认的字节」，到上限就不再转发可丢帧，并在恢复时用 Host 自己的快照/游标把视图补齐。
 *
 * 额度为什么按字节而不是帧：一帧 `data` 可以到 256 KiB，按帧记会让 1 个上限对应到
 * 几十 MiB 的实际内存；按字节才和内存上界说同一件事。ACK 由 preload 在把帧交给渲染层
 * 监听器之后发回（`skylight:stream-ack`）——这是「桥接层已接纳」的边界，不是「xterm/模型
 * 已经画完」；更下游的队列仍由渲染层自己的虚拟视口与模型节流限制。
 *
 * 上限的取值只看两件事：单帧最大 256 KiB（Host 的三条流都按这个切帧）与 8 MiB 的
 * Host 侧兜底闸门。流（logs/terminal）给 4 MiB = 16 个满帧，事件面给 2 MiB = 8 个满帧；
 * 两者都明显小于 Host 的 8 MiB，桥先于 Host 兜底动作，恢复路径才能由桥自己选
 * （日志用新快照，事件用 since 重连）。低水位取高水位的 1/4，避免 ACK 回来几帧就
 * 再次触顶、在阈值上抖动。
 *
 * 这不是「全链路没有背压」的对立说法：源头回压（`host/read-backpressure.js`）仍然
 * 负责串口读取，本模块只管 Electron 桥这一段。
 */

const FRAME_BYTES = 256 * 1024;

export const STREAM_FLOW_LIMITS = Object.freeze({
  highWatermarkBytes: 16 * FRAME_BYTES,
  lowWatermarkBytes: 4 * FRAME_BYTES,
});

export const EVENTS_FLOW_LIMITS = Object.freeze({
  highWatermarkBytes: 8 * FRAME_BYTES,
  lowWatermarkBytes: 2 * FRAME_BYTES,
});

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInteger(value, fallback) {
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * 归一一组水位配置。低水位不得高于高水位；测试注入短上限时也只走这一处校验，
 * 免得 `high: 100, low: 200` 这种配置让状态机永远回不到低水位。
 */
export function normalizeFlowLimits(limits, fallback = STREAM_FLOW_LIMITS) {
  const source = limits !== null && typeof limits === 'object' ? limits : {};
  const high = positiveInteger(source.highWatermarkBytes, fallback.highWatermarkBytes);
  const low = nonNegativeInteger(source.lowWatermarkBytes, fallback.lowWatermarkBytes);
  return Object.freeze({
    highWatermarkBytes: high,
    lowWatermarkBytes: Math.min(low, high),
  });
}

/**
 * 一帧在 IPC 上占多少字节。文本按 UTF-8 而不是 `String.length`：中文日志行在
 * UTF-16 里是 1 个码元、在 UTF-8 里是 3 个字节，用码元会把内存上界低报 3 倍。
 */
export function payloadByteLength(payload) {
  if (typeof payload === 'string') return Buffer.byteLength(payload, 'utf8');
  if (payload instanceof ArrayBuffer) return payload.byteLength;
  if (ArrayBuffer.isView(payload)) return payload.byteLength;
  if (payload === null || payload === undefined) return 0;
  try {
    return Buffer.byteLength(JSON.stringify(payload), 'utf8');
  } catch {
    return 0;
  }
}

/** 主进程自己构造的关闭信封：控制帧，不占数据 credit。 */
export function isCloseEnvelope(payload) {
  return payload !== null && typeof payload === 'object' && payload.close === true;
}

/**
 * 帧分类只看「能不能在额度用尽时丢」：
 * - `data`（串口日志行）与二进制（SSH PTY 字节）可丢——恢复靠 Host 的快照/屏幕重放；
 * - `snapshot`/`screen`/`state`/`error`/`exit`/`stats`/`dropped` 等控制帧不可丢，
 *   它们是恢复本身与操作终态，丢了就没有别的路径补回来。
 *
 * 这段只在「额度不够」或「已经限流」时才被调用，正常路径不做 JSON.parse，
 * 不让桥为背压多付一次全量解析。
 */
export function classifyStreamPayload(payload) {
  if (typeof payload === 'string') {
    if (payload.length === 0 || payload.charCodeAt(0) !== 0x7b) {
      return { kind: 'control', droppable: false, lines: 0 };
    }
    try {
      const parsed = JSON.parse(payload);
      if (parsed === null || typeof parsed !== 'object') return { kind: 'control', droppable: false, lines: 0 };
      if (parsed.type === 'data') {
        return {
          kind: 'data',
          droppable: true,
          lines: Array.isArray(parsed.lines) ? parsed.lines.length : 0,
        };
      }
      return {
        kind: typeof parsed.type === 'string' && parsed.type !== '' ? parsed.type : 'control',
        droppable: false,
        lines: 0,
      };
    } catch {
      // 不是 JSON：接缝本来只转字符串，认不出来就按控制帧保守放行。
      return { kind: 'control', droppable: false, lines: 0 };
    }
  }
  if (payload instanceof ArrayBuffer || ArrayBuffer.isView(payload)) {
    return { kind: 'binary', droppable: true, lines: 0 };
  }
  if (payload !== null && typeof payload === 'object' && payload.type === 'data') {
    return { kind: 'data', droppable: true, lines: Array.isArray(payload.lines) ? payload.lines.length : 0 };
  }
  return { kind: 'control', droppable: false, lines: 0 };
}

/**
 * 一条订阅的字节额度。
 *
 * 语义是「已送出、等 ACK」的在途字节：
 * - `canSend`：在途为 0 时总放行（否则一个比上限还大的单帧会永远发不出去）；
 *   其余情况要求「在途 + 本帧 <= 高水位」。因此队列最大值 ≤ max(高水位, 单帧)。
 * - `noteSent` 必须在 `send()` **之前**调用：测试里的同步 IPC 替身与真实 Electron 的
 *   异步送达都只会让 ACK 晚于 noteSent；先记后发还能在 send 失败时用 `noteAck` 回滚。
 * - ACK 带的是**字节数**，主进程直接扣减，不保存每帧大小的队列：SSH PTY 的 chunk 可以
 *   小到几个字节，按帧存大小会让 4 MiB 额度对应几百万个 JS 数字，字节额度反而被元数据
 *   撑破。IPC 对同一 sender/通道保序，ACK 不需要帧号；扣到负数按 0 夹住。
 */
export class FrameCredit {
  #highWatermarkBytes;
  #lowWatermarkBytes;
  #outstandingBytes = 0;
  #maxOutstandingBytes = 0;
  #sentFrames = 0;
  #ackedFrames = 0;

  constructor(limits) {
    const normalized = normalizeFlowLimits(limits);
    this.#highWatermarkBytes = normalized.highWatermarkBytes;
    this.#lowWatermarkBytes = normalized.lowWatermarkBytes;
  }

  get highWatermarkBytes() {
    return this.#highWatermarkBytes;
  }

  get lowWatermarkBytes() {
    return this.#lowWatermarkBytes;
  }

  get outstandingBytes() {
    return this.#outstandingBytes;
  }

  get maxOutstandingBytes() {
    return this.#maxOutstandingBytes;
  }

  get sentFrames() {
    return this.#sentFrames;
  }

  get ackedFrames() {
    return this.#ackedFrames;
  }

  canSend(bytes) {
    const size = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
    if (this.#outstandingBytes === 0) return true;
    return this.#outstandingBytes + size <= this.#highWatermarkBytes;
  }

  noteSent(bytes) {
    const size = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
    this.#outstandingBytes += size;
    this.#sentFrames += 1;
    if (this.#outstandingBytes > this.#maxOutstandingBytes) {
      this.#maxOutstandingBytes = this.#outstandingBytes;
    }
    return this.#outstandingBytes;
  }

  /** 渲染端确认了 `bytes` 字节；迟到/重复 ACK 只会把余额夹在 0，不会变成负数。 */
  noteAck(bytes) {
    this.#ackedFrames += 1;
    const size = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0;
    this.#outstandingBytes = Math.max(0, this.#outstandingBytes - size);
    return this.#outstandingBytes;
  }

  atLowWater() {
    return this.#outstandingBytes <= this.#lowWatermarkBytes;
  }

  snapshot() {
    return {
      outstandingBytes: this.#outstandingBytes,
      maxOutstandingBytes: this.#maxOutstandingBytes,
      highWatermarkBytes: this.#highWatermarkBytes,
      lowWatermarkBytes: this.#lowWatermarkBytes,
      sentFrames: this.#sentFrames,
      ackedFrames: this.#ackedFrames,
    };
  }
}
