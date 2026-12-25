import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISPLAY_SOCKET_HIGH_WATERMARK_BYTES,
  DISPLAY_PENDING_MAX_LINES,
  DISPLAY_PENDING_MAX_BYTES,
  registerSerialLogStream,
} from '../host/stream.js';

/**
 * 显示流隔离：慢消费者不再暂停串口读取，只在自己的连接上有界合帧/丢弃。
 * 缺口沿用既有 streamSeq/streamLines/streamDroppedFrames/streamDroppedLines 口径。
 */

const STALLED = DISPLAY_SOCKET_HIGH_WATERMARK_BYTES + 1;

class FakeSocket {
  constructor() {
    this.writes = [];
    this.destroyed = false;
    this.closeHandlers = [];
  }

  write(text) {
    this.writes.push(text);
  }

  once(event, handler) {
    if (event === 'close') this.closeHandlers.push(handler);
  }

  destroy() {
    this.destroyed = true;
    for (const handler of this.closeHandlers.splice(0)) handler();
  }
}

class FakeWebSocket {
  constructor() {
    this.sent = [];
    this.handlers = new Map();
    this.bufferedAmount = 0;
  }

  on(event, handler) {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  send(payload) {
    this.sent.push(payload);
  }

  close() {}

  emit(event) {
    for (const handler of this.handlers.get(event) ?? []) handler();
  }
}

class FakeWebSocketServer {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.lastSocket = null;
    FakeWebSocketServer.instances.push(this);
  }

  handleUpgrade(request, socket, head, callback) {
    const ws = new FakeWebSocket();
    this.lastSocket = ws;
    callback(ws);
  }

  close() {}
}

function createHarness() {
  const routes = [];
  const subscriptions = [];
  const webServer = {
    registerUpgrade(route) {
      routes.push(route);
      return () => {};
    },
  };
  const connection = {
    admitConnection() {
      return { peer: { id: 'peer-1' }, release: () => {} };
    },
  };
  const service = {
    subscribe(sessionId, listener) {
      subscriptions.push({ sessionId, listener });
      listener({ type: 'snapshot', session: { id: sessionId, path: 'COM3', baudRate: 115200 }, lines: [] });
      return () => {};
    },
  };
  registerSerialLogStream({
    webServer,
    connection,
    service,
    WebSocketServer: FakeWebSocketServer,
    flushPollMs: 5,
  });
  return { routes, subscriptions, wss: FakeWebSocketServer.instances.at(-1) };
}

async function connect(sessionId = 'session-1') {
  FakeWebSocketServer.instances.length = 0;
  const harness = createHarness();
  const socket = new FakeSocket();
  await harness.routes[0].handler({ url: `/serialLog/stream?devSessionId=${sessionId}&projectKey=proj-a` }, socket, Buffer.alloc(0));
  return { harness, ws: harness.wss.lastSocket, listener: harness.subscriptions[0].listener };
}

const linesOf = (count, prefix = 'line', width = 8) => Array.from(
  { length: count },
  (_, index) => ({ text: `${prefix}-${index}-${'x'.repeat(width)}`, hostTime: index }),
);
const statsFrame = (totalLines = 0) => ({
  type: 'stats',
  bytesPerSecond: 0,
  linesPerSecond: 0,
  totalBytes: totalLines,
  totalLines,
  droppedLines: 0,
});

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return false;
}

function parsed(ws) {
  return ws.sent.map((payload) => JSON.parse(payload));
}

function dataFrames(ws) {
  return parsed(ws).filter((frame) => frame.type === 'data');
}

/** 客户端口径：两帧之间缺了多少行。 */
function gapBetween(previous, next) {
  const nextLines = Array.isArray(next.lines) ? next.lines.length : 0;
  return next.streamLines - previous.streamLines - nextLines;
}

test('显示缓冲: 停摆时进入有界待发队列并合帧，恢复后不丢行、计数连续', async () => {
  const { ws, listener } = await connect();
  assert.equal(ws.sent.length, 1, '订阅先送快照');

  ws.bufferedAmount = STALLED;
  for (let batch = 0; batch < 5; batch += 1) {
    listener({ type: 'data', lines: linesOf(100, `b${batch}`) });
  }
  listener(statsFrame(500));
  assert.equal(ws.sent.length, 1, '停摆期间不发新帧，但进入待发队列而不是阻塞会话');
  assert.deepEqual(
    {
      seq: parsed(ws)[0].streamSeq,
      lines: parsed(ws)[0].streamLines,
      droppedFrames: parsed(ws)[0].streamDroppedFrames,
      droppedLines: parsed(ws)[0].streamDroppedLines,
    },
    { seq: 1, lines: 0, droppedFrames: 0, droppedLines: 0 },
  );

  ws.bufferedAmount = 0;
  assert.equal(await waitFor(() => ws.sent.length >= 2), true, '消费者排空后待发队列自动冲出');
  const frames = parsed(ws);
  const data = frames.filter((frame) => frame.type === 'data');
  assert.equal(data.length, 1, '5 个 100 行的小帧合并成 1 个 data 帧');
  assert.equal(data[0].lines.length, 500);
  assert.equal(data[0].streamSeq, 6, 'snapshot=1, 5 data=2..6 合并为一帧带最后序号 6');
  assert.equal(data[0].streamLines, 500);
  assert.equal(data[0].streamDroppedFrames, 0);
  assert.equal(data[0].streamDroppedLines, 0);
  assert.equal(frames.some((frame) => frame.type === 'stats'), true, '心跳帧也按序送达');
  assert.equal(gapBetween(frames[0], data[0]), 0, '恢复后算出的缺口为 0');
  assert.equal(data[0].lines[0].text.startsWith('b0-'), true, '行顺序与原始顺序一致');
  assert.equal(data[0].lines.at(-1).text.startsWith('b4-'), true);
});

test('显示缓冲: 超过行数上限丢弃最旧显示行，streamDroppedLines 与客户端缺口严格相等', async () => {
  const { ws, listener } = await connect();
  ws.bufferedAmount = STALLED;
  const offeredFrames = 12;
  const perFrame = 1000;
  for (let frame = 0; frame < offeredFrames; frame += 1) {
    listener({ type: 'data', lines: linesOf(perFrame, `f${frame}`) });
  }
  assert.equal(ws.sent.length, 1, '停摆期间不调用 send');

  ws.bufferedAmount = 0;
  assert.equal(await waitFor(() => dataFrames(ws).length > 0), true);
  await sleep(30);
  const frames = parsed(ws);
  const data = frames.filter((frame) => frame.type === 'data');
  const deliveredLines = data.reduce((sum, frame) => sum + frame.lines.length, 0);
  const expectedDropped = offeredFrames * perFrame - deliveredLines;
  const expectedKept = Math.min(DISPLAY_PENDING_MAX_LINES, offeredFrames * perFrame);

  assert.equal(deliveredLines, expectedKept, '待发行数封顶在 DISPLAY_PENDING_MAX_LINES');
  assert.equal(expectedDropped, 4000);
  assert.equal(data.at(-1).streamLines, offeredFrames * perFrame, 'provides 计数不因丢弃回退');
  assert.equal(data.at(-1).streamDroppedLines, expectedDropped, '显示丢弃显式记账');
  assert.ok(data.at(-1).streamDroppedFrames >= 4, '整帧被挤掉也计入 droppedFrames');

  // 第一帧缺口 + 后续帧缺口 = 总缺口 = streamDroppedLines。
  let previous = frames[0];
  let totalGap = 0;
  for (const frame of data) {
    totalGap += gapBetween(previous, frame);
    previous = frame;
  }
  assert.equal(totalGap, expectedDropped, '客户端用累计计数算出的缺口与 Host 账相等');
  assert.equal(data.flatMap((frame) => frame.lines).length, expectedKept);
  assert.equal(data.flatMap((frame) => frame.lines).at(-1).text.startsWith(`f${offeredFrames - 1}-`), true, '保留最新显示行');
});

test('显示缓冲: 超过字节上限时也按有界量裁剪并显式记账', async () => {
  const { ws, listener } = await connect();
  ws.bufferedAmount = STALLED;
  const perFrame = 100;
  const framesCount = 30;
  const width = 2000;
  for (let frame = 0; frame < framesCount; frame += 1) {
    listener({ type: 'data', lines: linesOf(perFrame, `big${frame}-`, width) });
  }
  ws.bufferedAmount = 0;
  assert.equal(await waitFor(() => dataFrames(ws).length > 0), true);
  await sleep(40);
  const frames = parsed(ws);
  const data = frames.filter((frame) => frame.type === 'data');
  const delivered = data.reduce((sum, frame) => sum + frame.lines.length, 0);
  const offered = perFrame * framesCount;
  const estimatedDeliveredBytes = data
    .flatMap((frame) => frame.lines)
    .reduce((sum, line) => sum + Buffer.byteLength(line.text, 'utf8'), 0);
  assert.ok(estimatedDeliveredBytes <= DISPLAY_PENDING_MAX_BYTES + 4096, `待发字节应被上限约束（实际 ${estimatedDeliveredBytes}）`);
  assert.ok(delivered < offered);
  assert.equal(data.at(-1).streamDroppedLines, offered - delivered);
  let previous = frames[0];
  let gap = 0;
  for (const frame of data) {
    gap += gapBetween(previous, frame);
    previous = frame;
  }
  assert.equal(gap, offered - delivered);
});

test('显示缓冲: 控制帧有界，快照只保留最新一份；正常速率字段不变不多发帧', async () => {
  const { ws, listener } = await connect();
  ws.bufferedAmount = STALLED;
  for (let index = 0; index < 200; index += 1) {
    listener({ type: 'state', state: 'connected' });
  }
  listener({ type: 'snapshot', session: { id: 'session-1' }, lines: linesOf(1, 'old') });
  listener({ type: 'snapshot', session: { id: 'session-1' }, lines: linesOf(2, 'new') });
  ws.bufferedAmount = 0;
  assert.equal(await waitFor(() => parsed(ws).some((frame) => frame.type === 'snapshot')), true);
  await sleep(30);
  const frames = parsed(ws);
  assert.equal(frames.filter((frame) => frame.type === 'snapshot').length, 2, '原快照 + 最新快照；旧的排队快照被替换');
  const latestSnapshot = frames.filter((frame) => frame.type === 'snapshot').at(-1);
  assert.equal(latestSnapshot.lines.length, 2);
  const last = frames.at(-1);
  assert.equal(last.streamDroppedFrames > 0, true, '被挤掉的控制帧有计数');
  const deliveredStates = frames.filter((frame) => frame.type === 'state').length;
  assert.ok(deliveredStates <= 128, '控制待发队列有上限');

  // 正常速率（bufferedAmount 未越线）：帧数与旧实现一致，不额外补帧。
  const normal = await connect('session-2');
  const before = normal.ws.sent.length;
  for (let index = 0; index < 20; index += 1) {
    normal.listener({ type: 'data', lines: linesOf(3) });
  }
  normal.listener(statsFrame(60));
  assert.equal(normal.ws.sent.length - before, 21);
  const normalFrames = parsed(normal.ws).slice(before);
  normalFrames.forEach((frame, index) => {
    assert.equal(frame.streamSeq, index + 2);
    assert.equal(frame.streamDroppedFrames, 0);
    assert.equal(frame.streamDroppedLines, 0);
  });
});

test('显示缓冲: 合帧与控制帧裁剪并存时 streamDroppedControlFrames 独立计数', async () => {
  const { ws, listener } = await connect();
  ws.bufferedAmount = STALLED;
  for (let batch = 0; batch < 5; batch += 1) {
    listener({ type: 'data', lines: linesOf(100, `m${batch}`) });
  }
  for (let index = 0; index < 129; index += 1) {
    listener({ type: 'state', state: 'connected' });
  }
  ws.bufferedAmount = 0;
  assert.equal(await waitFor(() => dataFrames(ws).length > 0), true);
  await sleep(30);
  const frames = parsed(ws);
  const data = dataFrames(ws);
  assert.equal(data.length, 1, '连续 data 合并成 1 帧');
  assert.equal(data[0].lines.length, 500);
  assert.equal(data[0].streamSeq, 6, '合并帧带最后 data 的序号');
  assert.equal(data[0].streamLines, 500);
  assert.equal(data[0].streamDroppedLines, 0);
  assert.equal(data[0].streamDroppedFrames, 1, '裁掉 1 条旧 state 控制帧');
  assert.equal(data[0].streamDroppedControlFrames, 1, '非计数控制帧丢弃单独计数');
  assert.equal(frames.filter((frame) => frame.type === 'state').length, 128, '控制队列上限 128');
  listener(statsFrame(500));
  await sleep(10);
  const last = parsed(ws).at(-1);
  assert.equal(last.type, 'stats');
  assert.equal(last.streamDroppedControlFrames, 1, '后续 counted 帧继续带控制帧丢弃计数');
  assert.equal(last.streamSeq, 7);
});
