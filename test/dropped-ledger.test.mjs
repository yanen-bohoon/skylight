import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DroppedLineLedger } from '../host/dropped-ledger.js';
import { SerialSession } from '../host/serial-session.js';

/**
 * 丢行账本：一个口径，两个数。
 *
 * - 可补回（归档）= 已落盘：环形缓冲挤出，但该行已经先写进归档文件。
 * - 真丢（丢弃）= 不可补回：暂停溢出、暂停中被清空、落盘失败，以及任何
 *   「没进归档就被挤出」的行。
 *
 * 顺序本身是口径的一半：`#appendLines` 先 `#persistLines` 再 `buffer.append`，
 * 所以同一批行「写盘成功 / 写盘失败」会把被挤出的那一行分到两个不同的数里。
 */

class FakeTransport {
  constructor() {
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.signals = [];
  }

  async open() {
    this.opened = true;
  }

  async write(data) {
    return { bytesWritten: data.length };
  }

  async close() {
    this.closed = true;
    this.closeListener?.();
  }

  onData(listener) {
    this.dataListener = listener;
    return () => {
      this.dataListener = null;
    };
  }

  onError(listener) {
    this.errorListener = listener;
    return () => {
      this.errorListener = null;
    };
  }

  onClose(listener) {
    this.closeListener = listener;
    return () => {
      this.closeListener = null;
    };
  }

  async setSignals(signals) {
    this.signals.push(signals);
  }

  /**
   * 与真实 `SerialPortTransport` 同形：暂停只是让下一次交货车停在驱动里。
   * 这里的假传输会「照做但仍能读到」，所以暂停窗口里的到达量全靠估算式。
   */
  pauseReading() {
    this.paused = true;
    this.pauseCount = (this.pauseCount ?? 0) + 1;
    return true;
  }

  resumeReading() {
    this.paused = false;
    this.resumeCount = (this.resumeCount ?? 0) + 1;
  }

  emitData(chunk) {
    this.dataListener?.(chunk);
  }
}

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

/**
 * 最小写入器：只回答「这批收下没有」。`accept` 与 `reject` 对应真实写入器的
 * 两种结果，`reported: false` 让会话按自己的账记——这条路径正是
 * `#persistLines` 的既有分支。
 */
function memoryPersister({ accept = true } = {}) {
  const state = { batches: [], rejected: 0 };
  return {
    state,
    appendLines(lines) {
      state.batches.push(lines.length);
      if (accept) return { accepted: lines.length, rejected: 0 };
      state.rejected += lines.length;
      return { accepted: 0, rejected: lines.length, reported: false };
    },
    stats() {
      return {
        linesAccepted: state.batches.reduce((sum, value) => sum + value, 0),
        linesPersisted: 0,
        linesRejected: state.rejected,
      };
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('condition not met in time');
}

async function sessionWith({ id, persister, maxLines, statsIntervalMs, baudRate }) {
  const transport = new FakeTransport();
  const session = new SerialSession({
    id,
    path: 'COM30',
    baudRate: baudRate ?? 115200,
    transport,
    maxLines,
    ...statsIntervalMs === undefined ? {} : { statsIntervalMs },
  });
  await session.open();
  if (persister !== undefined) session.setLinePersister(persister);
  return { session, transport };
}

test('DroppedLineLedger: 归档只在挤出时结算，未挤出的行一个数都不加', () => {
  const ledger = new DroppedLineLedger();
  ledger.decide('archived', 2);
  ledger.decide('lost', 1);
  ledger.notePersistLost(1);

  assert.equal(ledger.archived, 0, '还在环里、没被挤出：不算「已补回」');
  assert.equal(ledger.dropped, 1, '写入器一报「这批没写成」，真丢当场就涨，不必等挤出');

  ledger.evict(2);
  assert.equal(ledger.archived, 2, '被挤出的两行已经先落盘：计归档');

  ledger.evict(3);
  assert.equal(ledger.dropped, 1, '同一行不许在两个口径里各算一次');
  assert.equal(ledger.archived, 2);
});

test('DroppedLineLedger: 没有写入器裁定的行被挤出时直接计入真丢', () => {
  const ledger = new DroppedLineLedger();
  ledger.evict(2);
  assert.equal(ledger.archived, 0, '没进归档就没有「可补回」');
  assert.equal(ledger.dropped, 2);
});

test('DroppedLineLedger: 暂停溢出与暂停中清空直接计入真丢，不进归档', () => {
  const ledger = new DroppedLineLedger();
  ledger.decide('archived', 2);
  ledger.evict(2);
  ledger.lose(3);
  assert.equal(ledger.archived, 2);
  assert.equal(ledger.dropped, 3, '暂停里丢的字节没有归档副本，只能算真丢');

  ledger.lose(0);
  assert.equal(ledger.dropped, 3, '0 不制造一次假账');
});

test('DroppedLineLedger: 写入器上报的累计丢失取地板，重复上报不重复加', () => {
  const ledger = new DroppedLineLedger();
  ledger.notePersistLost(2);
  ledger.notePersistLost(2);
  ledger.notePersistLost(5);
  assert.equal(ledger.dropped, 5, '上报的是累计值，不是增量');
  assert.equal(ledger.persistLost, 5);
});

test('丢行口径·顺序：同一批行，先落盘成功与先落盘失败，两个数的去向不同', async () => {
  // 三行、环只能装两行：被挤出的 `one` 属于哪一边，只取决于它有没有先写进归档。
  const accepted = await sessionWith({ id: 'ledger-order-ok', persister: memoryPersister({ accept: true }), maxLines: 2 });
  accepted.transport.emitData(Buffer.from('one\r\ntwo\r\nthree\r\n'));
  const okHealth = accepted.session.getStats();
  assert.equal(okHealth.droppedLines, 0, '已经落盘的行再被环挤出，不是「真丢」');
  assert.equal(okHealth.archivedLines, 1, '被挤出一行：可补回');
  await accepted.session.close();

  const rejected = await sessionWith({ id: 'ledger-order-fail', persister: memoryPersister({ accept: false }), maxLines: 2 });
  rejected.transport.emitData(Buffer.from('one\r\ntwo\r\nthree\r\n'));
  const failHealth = rejected.session.getStats();
  assert.equal(failHealth.archivedLines, 0, '写盘失败的行没有归档副本，不许算成可补回');
  assert.equal(failHealth.droppedLines, 3, '三行全没写成：真丢');
  await rejected.session.close();
});

test('丢行口径·无落盘：归档恒为 0，真丢与今天一致（被挤出的行）', async () => {
  const { session, transport } = await sessionWith({ id: 'ledger-no-persister', maxLines: 2 });
  transport.emitData(Buffer.from('one\r\ntwo\r\nthree\r\n'));
  const health = session.getStats();
  assert.equal(health.archivedLines, 0);
  assert.equal(health.droppedLines, 1);
  await session.close();
});

test('丢行口径·落盘失败：失败当场进真丢，被挤出时不再重复计', async () => {
  const persister = memoryPersister({ accept: false });
  const { session, transport } = await sessionWith({ id: 'ledger-persist-failed', persister, maxLines: 2 });
  transport.emitData(Buffer.from('one\r\ntwo\r\nthree\r\n'));
  assert.equal(session.getStats().droppedLines, 3);

  // 之后又一行失败：它自己也要进真丢；而被挤出的那两行不再重复计，也不许变成归档。
  transport.emitData(Buffer.from('four\r\n'));
  const health = session.getStats();
  assert.equal(health.droppedLines, 4, '三行 + 新的一行各记一次，被挤出时不重复');
  assert.equal(health.archivedLines, 0, '写盘失败的行永远不算「可补回」');
  assert.equal(health.currentBufferLines, 2, '环里确实只剩两行');
  await session.close();
});

test('丢行口径·帧：dropped 帧与快照、stats 都带 archivedLines，droppedLines 只剩真丢', async () => {
  const persister = memoryPersister({ accept: true });
  const { session, transport } = await sessionWith({
    id: 'ledger-frames',
    persister,
    maxLines: 2,
    statsIntervalMs: 10,
  });
  const frames = [];
  session.subscribe(frame => frames.push(frame));

  transport.emitData(Buffer.from('one\r\ntwo\r\nthree\r\n'));
  session.flushPendingData();
  await waitFor(() => frames.some(frame => frame.type === 'stats'));

  const dropped = frames.find(frame => frame.type === 'dropped');
  assert.deepEqual(
    { count: dropped.count, total: dropped.total, archivedLines: dropped.archivedLines },
    { count: 1, total: 0, archivedLines: 1 },
    '挤出的是已归档行：dropped 帧要如实给出另一个数',
  );

  // 新订阅者拿到的快照同样只有两个数，不必另开一条协议。
  const late = [];
  session.subscribe(frame => late.push(frame));
  const snapshot = late[0];
  assert.equal(snapshot.type, 'snapshot');
  assert.equal(snapshot.droppedLines, 0);
  assert.equal(snapshot.archivedLines, 1);

  const stats = frames.find(frame => frame.type === 'stats');
  assert.equal(stats.droppedLines, 0);
  assert.equal(stats.archivedLines, 1);

  await session.close();
});

test('暂停溢出：真实会话停摆到安全窗口上限，丢的字节只进真丢，归档不涨', async () => {
  // 5 Mbaud：安全窗口 ≈139 ms，吸收容量 69632 B（500 B/ms × 139 ms ≈ 69500 B）。
  //
  // 为什么不再拿「暂停恰好顶到窗口的那一刻」当断言对象：到点会先放行 100 ms 再按回
  // 来，第一段到点时到达量 69500 B 反而比 69632 B 容量少 132 B——生产公式在这条边界
  // 上算 0 是**对的**（刚好到窗口 ＝ 还没溢出），能不能算出正数全看 setTimeout 实际
  // 晚了 0.1 ms 还是 0.9 ms。拿它当被测行为，测的其实是调度抖动（实测 100 次里有
  // 23 次算出 0）。现在等第二段：这一段区间 ≈250 ms、起点余量 0，到达量 ≈123500 B
  // 远过 69632 B 容量，溢出是确定发生的，与调度抖动无关。
  const persister = memoryPersister({ accept: true });
  const { session, transport } = await sessionWith({
    id: 'ledger-paused-overflow',
    persister,
    baudRate: 5000000,
  });
  const overflowFrames = [];
  session.subscribe(frame => {
    if (frame.cause === 'read-paused-overflow') overflowFrames.push(frame);
  });

  assert.equal(session.holdReading('slow-consumer'), true, '消费者停摆 → 真的按住了读取');
  assert.equal(transport.paused, true);

  // 起点余量 0 ⇒ 这一段是从「放行那一刻驱动还满着」起算的，跨过了整个安全窗口。
  await waitFor(() => overflowFrames.some(frame => frame.freeCapacityBytes === 0), 4000);
  const warning = overflowFrames.find(frame => frame.freeCapacityBytes === 0);

  assert.equal(warning.intervalMs > warning.safePauseMs, true, '这一段跨过整个安全窗口：溢出是确定的，不是边界抖动');
  assert.equal(warning.estimatedBytes, Math.max(0, warning.arrivedBytes - warning.readBytes - warning.freeCapacityBytes), '丢字节 = 到达 − 读走 − 起点余量');
  assert.equal(warning.estimatedBytes > 0, true, '这一段到达量远过容量，必须算出正数');
  assert.equal(warning.count > 0, true, '算出来的字节要折成行数进真丢');

  const health = session.getStats();
  const accounted = overflowFrames.reduce((sum, frame) => sum + frame.count, 0);
  assert.equal(health.archivedLines, 0, '驱动侧丢的字节没有归档副本，不许算成可补回');
  assert.equal(warning.archivedLines, 0);
  assert.equal(health.droppedLines, accounted, '同一个数：条条告警帧之和 ＝ 会话总账，不重不漏');
  assert.equal(health.droppedLines > 0, true, '按码率估算出来的行数必须进真丢');

  session.releaseReading('slow-consumer');
  await session.close();
});

test('暂停中关闭：驱动里被清空的尾巴只进真丢，归档不涨', async () => {
  const persister = memoryPersister({ accept: true });
  const { session } = await sessionWith({
    id: 'ledger-paused-close',
    persister,
    baudRate: 5000000,
  });
  const frames = [];
  session.subscribe(frame => frames.push(frame));

  assert.equal(session.holdReading('slow-consumer'), true);
  // 让暂停时长确定大于 0（估算才有正数），又远不到安全窗口上限。
  await sleep(20);
  const before = session.getStats();
  await session.close();

  const purge = frames.find(frame => frame.cause === 'close-while-paused');
  assert.ok(purge, '暂停中关闭必须留下一条记账，不许静默');
  assert.equal(purge.count > 0, true, '至少要记一行');
  assert.equal(purge.archivedLines, before.archivedLines, '告警帧里的归档数就是当时的数');
  const after = session.getStats();
  assert.equal(after.archivedLines, before.archivedLines, '清空的尾巴没有归档副本');
  assert.equal(after.droppedLines, before.droppedLines + purge.count, '只加真丢，且只加这一笔');
});
