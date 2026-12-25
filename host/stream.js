import { DroppedLineLedger } from './dropped-ledger.js';
import { resolveScope, UNCATEGORIZED_PROJECT_KEY } from './project-scope.js';
import { SERIAL_LOG_STREAM_PATH } from './stream-paths.js';

export { SERIAL_LOG_STREAM_PATH };

// 慢消费者只影响它自己的显示流：串口读取永不因为某个 WebSocket 收得慢而暂停。
// 本连接有界待发缓冲 + WebSocket 自身发送缓冲共同封顶内存；超过待发上限时丢弃
// 最旧的显示行（保留最新），缺口通过既有 streamSeq/streamLines/streamDroppedLines
// 在后续任何计数帧上显式带出，客户端据此算出缺失行数。显示丢弃只进本连接的
// streamLedger，绝不混进会话的归档/环形缓冲 droppedLines。
//
// 正常速率下帧与字段与旧实现逐字相同（计数只是附加字段）。只有当 socket 的
// bufferedAmount 越过发送高水位时，后续帧才进入本连接待发队列并按帧合帧、按
// 行数/字节数裁剪；消费者恢复排空后，待发队列立即冲刷。
const MAX_DATA_FRAME_LINES = 2000;
const MAX_DATA_FRAME_BYTES = 256 * 1024;

/** WebSocket 发送缓冲高水位：达到后停止本连接继续 send，转入有界待发队列。 */
export const DISPLAY_SOCKET_HIGH_WATERMARK_BYTES = 1024 * 1024;
/** 单连接待发显示队列上限（data 帧的行数与估算 JSON 文本字节）。 */
export const DISPLAY_PENDING_MAX_LINES = 8000;
export const DISPLAY_PENDING_MAX_BYTES = 1024 * 1024;
/** 控制帧（state/event/error/dropped/stats 等）待发上限；快照单独最多保留一份。 */
export const DISPLAY_CONTROL_MAX_ENTRIES = 128;
export const DISPLAY_CONTROL_MAX_BYTES = 256 * 1024;
/** 待发队列非空且消费者尚未排空时的排空检查周期（只驱动本连接发送，不碰串口）。 */
export const DISPLAY_FLUSH_POLL_MS = 20;

/**
 * The frames that carry the per-connection stream accounting.
 *
 * A stalled consumer drops display lines, so the gap must not live in a message
 * of its own: every counted frame carries the cumulative `streamSeq`/
 * `streamLines` of the connection, and the client subtracts two of them to get
 * the missing lines. `state`/`event`/`error`/`dropped` frames stay out of
 * `streamSeq`/`streamLines` — they carry no log lines, and numbering them would
 * let a dropped one look like lost data. They are still counted in
 * `streamDroppedFrames`, so the drop tally stays honest.
 *
 * `stats` is counted as well: the session emits it once a second even while
 * the port is idle, which is what guarantees that a connection that recovers
 * from a stall receives the accounting within one stats interval.
 *
 * `streamDroppedControlFrames` is additive: it counts only dropped frames that
 * do not occupy `streamSeq` (state/event/error/dropped). Coalesced data frames
 * advance `streamSeq` over several offered entries, so the old
 * `seqDelta - 1` estimate can no longer tell whether `streamDroppedFrames`
 * grew because of non-counted control frames; clients use this counter for
 * `streamStateStale`.
 */
const COUNTED_FRAME_TYPES = Object.freeze(['data', 'snapshot', 'stats']);

function isCountedFrame(frame) {
  return frame !== null && typeof frame === 'object'
    && typeof frame.type === 'string'
    && COUNTED_FRAME_TYPES.includes(frame.type);
}

/** Log lines one frame carries. Only `data` frames add to the accounting. */
function frameLineCount(frame) {
  if (frame.type !== 'data' || !Array.isArray(frame.lines)) return 0;
  return frame.lines.length;
}

function lineByteLength(line) {
  const text = line !== null && typeof line === 'object' && typeof line.text === 'string'
    ? line.text
    : String(line ?? '');
  return Buffer.byteLength(text, 'utf8');
}

function frameWireBytes(frame) {
  try {
    return Buffer.byteLength(JSON.stringify(frame), 'utf8');
  } catch {
    return 0;
  }
}

export function rejectUpgrade(socket, status) {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Forbidden';
  try {
    if (typeof socket.write === 'function') {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } finally {
    if (typeof socket.destroy === 'function') socket.destroy();
  }
}

/**
 * 升级准入的两种 dsh 形态，两个流共用这一处判断。
 *
 * dsh 0.2.x：WebServer 只把 `(req, socket, head)` 交给 handler，准入是插件的
 * 责任——`connection.admitConnection(request)` 拒绝时返回 `{ rejection }`，
 * 允许时返回 `{ peer, release }`；release 必须由插件挂在 socket close 上恰好
 * 调用一次（它同时负责撤销 Peer 的 socket 所有权）。
 *
 * dsh 0.3.x：Connection 删掉了 admitConnection；WebServer 在调用 handler 之前
 * 已经通过 `webserver/authorize` 完成准入，被拒的请求根本进不到 handler，并把
 * 选中的 peer 作为第 4 个参数传入。这里只认「第 4 个参数位是否存在」，不检查
 * peer 的值（声明为 anonymous 的路由可以没有 peer）。框架已准入，插件也不再
 * release——框架拥有 Peer 的生命周期，重复释放会提前 dispose 别人的 Peer。
 *
 * 两种能力都拿不到时无法安全准入，抛 TypeError 说明缺的是哪一种，而不是把
 * 未准入的连接当已准入放行。
 *
 * @param {{
 *   connection: object | null | undefined,
 *   request: object,
 *   socket: object,
 *   hasPeerArgument: boolean,
 *   name: string,
 * }} options
 * @returns {Promise<{ release: (() => void) | null } | null>} null 表示已拒绝并写完响应。
 */
export async function admitUpgrade({ connection, request, socket, hasPeerArgument, name }) {
  const admit = connection !== null && typeof connection === 'object'
    ? connection.admitConnection
    : undefined;
  if (typeof admit === 'function') {
    let admission;
    try {
      admission = await admit.call(connection, request);
    } catch {
      rejectUpgrade(socket, 403);
      return null;
    }
    if (admission === null || typeof admission !== 'object' || 'rejection' in admission) {
      rejectUpgrade(socket, admission?.rejection === 401 ? 401 : 403);
      return null;
    }
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      try {
        void admission.release?.();
      } catch {
        // Releasing an already-closed peer is harmless.
      }
    };
    if (typeof socket.once === 'function') socket.once('close', release);
    return { release };
  }
  if (hasPeerArgument === true) return { release: null };
  throw new TypeError(
    `${name} requires connection.admitConnection (dsh 0.2.x) `
    + 'or a fourth peer argument from webServer.registerUpgrade (dsh 0.3.x)',
  );
}

function closeWithoutSession(ws) {
  try {
    if (typeof ws.close === 'function') ws.close(1008, 'session not found');
  } catch {
    // The peer may already have gone away.
  }
}

/**
 * Register the authenticated WebSocket log stream.
 *
 * The upgrade is admitted through Connection's existing authenticated bridge on
 * dsh 0.2.x, or by the WebServer before this handler runs on 0.3.x (see
 * {@link admitUpgrade}); the WebSocket server itself is `noServer`, so the only
 * HTTP entry point is this exact upgrade route registered on the DSH web server.
 *
 * @param {{
 *   webServer: { registerUpgrade: (route: { path: string, handler: Function }) => Function },
 *   connection?: { admitConnection?: (request: object) => { peer?: unknown, release?: Function, rejection?: number } } | null,
 *   service: { subscribe: (sessionId: string, listener: (frame: object) => void) => Function },
 *   WebSocketServer: new (options: { noServer: true }) => { handleUpgrade: Function, close?: Function },
 *   scopeOfRequest?: ((request: object) => object | null) | null,
 * }} options
 * @returns {() => void}
 */
export function registerSerialLogStream({
  webServer,
  connection,
  service,
  WebSocketServer,
  resolveCallerScope = null,
  scopeOfRequest = null,
  flushPollMs = DISPLAY_FLUSH_POLL_MS,
} = {}) {
  if (webServer === null || typeof webServer !== 'object' || typeof webServer.registerUpgrade !== 'function') {
    throw new TypeError('registerSerialLogStream requires webServer.registerUpgrade');
  }
  if (service === null || typeof service !== 'object' || typeof service.subscribe !== 'function') {
    throw new TypeError('registerSerialLogStream requires service.subscribe');
  }
  if (typeof WebSocketServer !== 'function') {
    throw new TypeError('registerSerialLogStream requires a WebSocketServer constructor');
  }

  const wss = new WebSocketServer({ noServer: true });
  const pollIntervalMs = Number.isFinite(flushPollMs) && flushPollMs > 0
    ? Math.floor(flushPollMs)
    : DISPLAY_FLUSH_POLL_MS;

  // 0.3.x 的框架用 `(req, socket, head, peer)` 调用，0.2.x 只给前三个参数；
  // 用 rest 只为判断第 4 个参数位是否存在（peer 本身可能为 undefined）。
  const handler = async (request, socket, head, ...peerArguments) => {
    const admitted = await admitUpgrade({
      connection,
      request,
      socket,
      hasPeerArgument: peerArguments.length > 0,
      name: 'registerSerialLogStream',
    });
    if (admitted === null) return;
    const { release } = admitted;

    let sessionId = null;
    let projectKey = null;
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      sessionId = url.searchParams.get('sessionId');
      // The caller names a DSH Session; the Host derives the project from it so
      // a client that sends no key, or a stale one, cannot stream across projects.
      const derived = typeof resolveCallerScope === 'function'
        ? resolveCallerScope(url.searchParams.get('dshSessionId'))
        : null;
      projectKey = typeof derived === 'string' && derived !== '' ? derived : url.searchParams.get('projectKey');
    } catch {
      sessionId = null;
      projectKey = null;
    }

    try {
      // 流也是读：作用域与列表/详情同一套；调用方没给项目就是默认项目。
      // 独立主机按**令牌**定作用域（root=global），查询串里的 projectKey 不生效；
      // 没有注入口（DSH 路径）时仍按 dshSessionId / 查询串派生，行为不变。
      const providedScope = typeof scopeOfRequest === 'function' ? scopeOfRequest(request) : null;
      const scope = providedScope !== null && providedScope !== undefined
        ? providedScope
        : resolveScope({ projectKey, fallback: UNCATEGORIZED_PROJECT_KEY });
      wss.handleUpgrade(request, socket, head, (ws) => {
        let unsubscribe = null;
        let cleanedUp = false;
        let flushTimer = null;
        let sendBroken = false;

        // Per-connection stream accounting. `streamSeq`/`streamLines` count what
        // this socket was *offered* (sent plus dropped), so any frame that does
        // arrive reveals how much went missing right before it. The counters
        // restart with every upgrade: a new WebSocket arrives with a fresh
        // snapshot, which is a baseline, not a continuation.
        let streamSeq = 0;
        let streamLines = 0;
        let streamDroppedFrames = 0;
        let streamDroppedControlFrames = 0;
        // 本连接显示层丢行账本：只影响这条显示流，绝不写进会话归档账本。
        const streamLedger = new DroppedLineLedger();
        const accountingOf = () => ({
          streamSeq,
          streamLines,
          streamDroppedFrames,
          streamDroppedControlFrames,
          streamDroppedLines: streamLedger.dropped,
        });

        // 本连接待发队列（有界）。条目按到达顺序保存，只有 data 条目在冲刷时
        // 合并成不超过协议硬上限的一帧；控制帧保持原样以便客户端看到状态迁移。
        // data: { type:'data', lines, lineBytes, head, remainingLines, remainingBytes, seq, linesTotal }
        // control/snapshot: { type:'control'|'snapshot', frame, bytes, counted, seq, linesTotal }
        const pending = [];
        let pendingDataLines = 0;
        let pendingDataBytes = 0;
        let pendingControlEntries = 0;
        let pendingControlBytes = 0;
        let pendingSnapshot = null;

        const stopFlushTimer = () => {
          if (flushTimer !== null) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
        };

        const clearPending = () => {
          stopFlushTimer();
          pending.length = 0;
          pendingDataLines = 0;
          pendingDataBytes = 0;
          pendingControlEntries = 0;
          pendingControlBytes = 0;
          pendingSnapshot = null;
        };

        const scheduleFlush = () => {
          if (sendBroken || cleanedUp || pending.length === 0 || flushTimer !== null) return;
          flushTimer = setTimeout(() => {
            flushTimer = null;
            flushPending();
          }, pollIntervalMs);
          flushTimer.unref?.();
        };

        const bufferedBytes = () => (typeof ws.bufferedAmount === 'number' && Number.isFinite(ws.bufferedAmount)
          ? ws.bufferedAmount
          : 0);

        const sendFrame = (frame) => {
          try {
            ws.send(JSON.stringify(frame));
            return true;
          } catch {
            sendBroken = true;
            clearPending();
            return false;
          }
        };

        const dropDataLines = (entry, count) => {
          let removed = 0;
          while (removed < count && entry.head < entry.lines.length) {
            const index = entry.head;
            const bytes = entry.lineBytes[index] ?? 0;
            entry.lines[index] = undefined;
            entry.lineBytes[index] = 0;
            entry.head += 1;
            entry.remainingLines -= 1;
            entry.remainingBytes -= bytes;
            pendingDataLines -= 1;
            pendingDataBytes -= bytes;
            removed += 1;
          }
          if (entry.remainingLines <= 0) {
            const at = pending.indexOf(entry);
            if (at >= 0) pending.splice(at, 1);
            streamDroppedFrames += 1;
          }
          if (removed > 0) streamLedger.lose(removed);
        };

        const trimPendingData = () => {
          while (pendingDataLines > DISPLAY_PENDING_MAX_LINES
            || pendingDataBytes > DISPLAY_PENDING_MAX_BYTES) {
            const index = pending.findIndex((entry) => entry.type === 'data' && entry.remainingLines > 0);
            if (index < 0) break;
            const entry = pending[index];
            const excessLines = Math.max(0, pendingDataLines - DISPLAY_PENDING_MAX_LINES);
            const excessBytes = Math.max(0, pendingDataBytes - DISPLAY_PENDING_MAX_BYTES);
            let removeCount = excessLines;
            if (removeCount <= 0 || excessBytes > 0) {
              // 按字节裁剪时从最旧行开始，直到字节缺口填平或条目耗尽。
              let freed = 0;
              let count = 0;
              while (entry.head + count < entry.lines.length && (removeCount > count || freed < excessBytes)) {
                freed += entry.lineBytes[entry.head + count] ?? 0;
                count += 1;
              }
              removeCount = Math.max(removeCount, count);
            }
            dropDataLines(entry, Math.min(removeCount, entry.remainingLines));
          }
        };

        const trimPendingControls = () => {
          while (pendingControlEntries > DISPLAY_CONTROL_MAX_ENTRIES
            || pendingControlBytes > DISPLAY_CONTROL_MAX_BYTES) {
            const index = pending.findIndex((entry) => entry.type === 'control');
            if (index < 0) break;
            const [entry] = pending.splice(index, 1);
            pendingControlEntries -= 1;
            pendingControlBytes -= entry.bytes;
            // 整帧被显示缓冲挤掉：控制帧不带 data 行，只计帧数，行账不动；
            // 不占 streamSeq 的控制帧另计，供客户端 stale 判据在合帧后仍准确。
            streamDroppedFrames += 1;
            if (!entry.counted) streamDroppedControlFrames += 1;
          }
        };

        const enqueueData = (frame, counted) => {
          const lines = Array.isArray(frame.lines) ? frame.lines : [];
          if (lines.length === 0) return;
          const lineBytes = new Array(lines.length);
          let bytes = 0;
          for (let index = 0; index < lines.length; index += 1) {
            const size = lineByteLength(lines[index]);
            lineBytes[index] = size;
            bytes += size;
          }
          const entry = {
            type: 'data',
            lines: lines.slice(),
            lineBytes,
            head: 0,
            remainingLines: lines.length,
            remainingBytes: bytes,
            seq: streamSeq,
            linesTotal: streamLines,
            counted,
          };
          pending.push(entry);
          pendingDataLines += lines.length;
          pendingDataBytes += bytes;
          trimPendingData();
        };

        const enqueueControl = (frame, counted) => {
          const bytes = frameWireBytes(frame);
          if (frame.type === 'snapshot') {
            if (pendingSnapshot !== null) {
              const at = pending.indexOf(pendingSnapshot);
              if (at >= 0) pending.splice(at, 1);
              pendingSnapshot = null;
              streamDroppedFrames += 1;
            }
            const entry = {
              type: 'snapshot',
              frame,
              bytes,
              counted,
              seq: streamSeq,
              linesTotal: streamLines,
            };
            pending.push(entry);
            pendingSnapshot = entry;
            return;
          }
          const entry = {
            type: 'control',
            frame,
            bytes,
            counted,
            seq: streamSeq,
            linesTotal: streamLines,
          };
          pending.push(entry);
          pendingControlEntries += 1;
          pendingControlBytes += bytes;
          trimPendingControls();
        };

        function flushPending() {
          if (sendBroken || cleanedUp) return;
          while (pending.length > 0) {
            if (bufferedBytes() >= DISPLAY_SOCKET_HIGH_WATERMARK_BYTES) break;
            const first = pending[0];
            if (first.type === 'data') {
              let count = 1;
              let frameLines = first.remainingLines;
              let frameBytes = first.remainingBytes;
              let last = first;
              while (count < pending.length && pending[count].type === 'data') {
                const next = pending[count];
                if (frameLines + next.remainingLines > MAX_DATA_FRAME_LINES) break;
                if (frameBytes + next.remainingBytes > MAX_DATA_FRAME_BYTES) break;
                frameLines += next.remainingLines;
                frameBytes += next.remainingBytes;
                last = next;
                count += 1;
              }
              let lines;
              if (count === 1) {
                lines = first.head === 0 ? first.lines.slice() : first.lines.slice(first.head);
              } else {
                lines = [];
                for (let index = 0; index < count; index += 1) {
                  const entry = pending[index];
                  for (let line = entry.head; line < entry.lines.length; line += 1) lines.push(entry.lines[line]);
                }
              }
              pending.splice(0, count);
              pendingDataLines -= frameLines;
              pendingDataBytes -= frameBytes;
              const frame = {
                type: 'data',
                lines,
                ...accountingOf(),
                streamSeq: last.seq,
                streamLines: last.linesTotal,
              };
              if (!sendFrame(frame)) return;
              continue;
            }
            pending.shift();
            if (first.type === 'snapshot') {
              pendingSnapshot = null;
            } else {
              pendingControlEntries -= 1;
              pendingControlBytes -= first.bytes;
            }
            const frame = first.counted
              ? {
                ...first.frame,
                streamSeq: first.seq,
                streamLines: first.linesTotal,
                streamDroppedFrames,
                streamDroppedControlFrames,
                streamDroppedLines: streamLedger.dropped,
              }
              : first.frame;
            if (!sendFrame(frame)) return;
          }
          if (pending.length > 0) scheduleFlush();
        }

        const cleanup = () => {
          if (cleanedUp) return;
          cleanedUp = true;
          clearPending();
          try {
            unsubscribe?.();
          } catch {
            // Subscription cleanup must not break the WebSocket close path.
          }
          release?.();
        };

        if (typeof ws.on === 'function') {
          ws.on('close', cleanup);
          ws.on('error', cleanup);
        }

        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          closeWithoutSession(ws);
          cleanup();
          return;
        }

        const accept = (frame) => {
          if (cleanedUp || sendBroken) return;
          if (frame === null || typeof frame !== 'object') return;
          const counted = isCountedFrame(frame);
          if (counted) {
            streamSeq += 1;
            // A snapshot re-baselines the client's line list from the ring
            // buffer, so its lines are re-deliveries, not new lines.
            streamLines += frameLineCount(frame);
          }
          if (frame.type === 'data') {
            enqueueData(frame, counted);
          } else {
            enqueueControl(frame, counted);
          }
          flushPending();
        };

        try {
          unsubscribe = service.subscribe(sessionId, (frame) => {
            try {
              accept(frame);
            } catch {
              // A malformed frame must never break the serial pipeline.
            }
          }, { scope });
        } catch {
          closeWithoutSession(ws);
          cleanup();
        }
      });
    } catch {
      release?.();
      rejectUpgrade(socket, 400);
    }
  };

  const disposeRoute = webServer.registerUpgrade({
    path: SERIAL_LOG_STREAM_PATH,
    handler,
  });

  return () => {
    try {
      wss.close?.();
    } catch {
      // A server with no listening socket may throw on close.
    }
    disposeRoute?.();
  };
}
