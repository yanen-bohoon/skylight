import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { SerialSession } from '../host/serial-session.js';
import { attachLogPersister } from '../host/log-persister.js';
import {
  DEFAULT_FSYNC_INTERVAL_MS,
  MAX_PERSIST_BATCH_BYTES,
  SerialLogArchive,
} from '../host/log-archive.js';

/**
 * F6 / item 102：真实持久化水位。
 *
 * 这一组用例只回答一个问题：**「数据保存到了哪一步」是实测出来的，不是从配置
 * 推导的**。旧实现把 `crashWindowMs = fsync 间隔` 当成严格上界，但 fsync 会被
 * 在途批次后推（持续积压时甚至永远轮不到）。这里用可控延迟/可控失败的假 fs
 * 句柄把「慢盘」「磁盘满」「fsync 坏掉」三种现实造出来，断言：
 *
 * - `durabilityLag` 随实际等待时间增长，且能远大于配置周期；
 * - `lastDurableAt` 只在真正的 `handle.sync()` 成功后前移；
 * - `inFlightBytes` = 队列字节 + 已写未 sync 字节，flush/close 后归零；
 * - `accepted >= persisted >= durable`，收尾后三者相等；
 * - sync 只发生在安全串行点：不与 write 并发，且不等待队列排空；
 * - 关闭顺序仍是「排空 → fsync → 关句柄」。
 */

const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-log-durability-${label}-`));
}

function cleanup(directory) {
  try {
    fs.rmSync(directory, { recursive: true, force: true });
  } catch {
    // 临时目录清不掉不影响用例结论。
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(10);
  }
}

/** 真实文件系统的可替换视图：只有 `open()` 会被用例换掉。 */
function baseLogFs() {
  return {
    mkdir: (target, options) => fsp.mkdir(target, options),
    chmod: (target, mode) => fsp.chmod(target, mode),
    readdir: (target) => fsp.readdir(target),
    stat: (target) => fsp.stat(target),
    lstat: (target) => fsp.lstat(target),
    realpath: (target) => Promise.resolve(fs.realpathSync.native(target)),
    rm: (target, options) => fsp.rm(target, options),
    readFile: (target, options) => fsp.readFile(target, options),
    writeFile: (target, data, options) => fsp.writeFile(target, data, options),
    truncate: (target, length) => fsp.truncate(target, length),
    rename: (from, to) => fsp.rename(from, to),
    open: (target, flags, mode) => fsp.open(target, flags, mode),
    exists: (target) => fs.existsSync(target),
  };
}

/**
 * 可控慢盘/坏盘：write 可以延迟或失败，sync 可以失败，并把「sync 时是否有
 * write 在途 / 队列是否非空」记进 state。把真实句柄包一层，其余原样透传。
 */
function faultInjectingFs({
  writeDelayMs = 0,
  failWrite = null,
  failSync = null,
  state = {},
  onSync = null,
  writeGate = null,
  syncGate = null,
} = {}) {
  const fileSystem = baseLogFs();
  const open = fileSystem.open;
  return {
    ...fileSystem,
    open: async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') {
            return async (...args) => {
              state.writesInFlight = (state.writesInFlight ?? 0) + 1;
              state.maxWritesInFlight = Math.max(state.maxWritesInFlight ?? 0, state.writesInFlight);
              state.writeSizes = state.writeSizes ?? [];
              // 记录每次 write 请求的长度（writer 调 write(buffer, offset, length, position)）。
              state.writeSizes.push(Number.isInteger(args[2]) ? args[2] : (args[0]?.length ?? 0));
              try {
                if (typeof writeGate === 'function') await writeGate();
                if (typeof failWrite === 'function') throw failWrite();
                if (writeDelayMs > 0) await sleep(writeDelayMs);
                return await object.write(...args);
              } finally {
                state.writesInFlight -= 1;
              }
            };
          }
          if (property === 'sync') {
            return async (...args) => {
              state.syncs = (state.syncs ?? 0) + 1;
              if (state.writesInFlight > 0) state.syncsDuringWrite = (state.syncsDuringWrite ?? 0) + 1;
              if (typeof onSync === 'function') onSync();
              if (typeof syncGate === 'function') await syncGate();
              if (typeof failSync === 'function') throw failSync();
              return object.sync(...args);
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

/** 记录 write/sync/close 顺序的慢盘（关闭顺序用例）。 */
function orderedSlowFs(delayMs, events) {
  const fileSystem = baseLogFs();
  const open = fileSystem.open;
  return {
    ...fileSystem,
    open: async (target, flags, mode) => {
      const handle = await open(target, flags, mode);
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') {
            return async (...args) => {
              events.push('write:start');
              await sleep(delayMs);
              try {
                return await object.write(...args);
              } finally {
                events.push('write:end');
              }
            };
          }
          if (property === 'sync') {
            return async (...args) => {
              events.push('sync:start');
              try {
                return await object.sync(...args);
              } finally {
                events.push('sync:end');
              }
            };
          }
          if (property === 'close') {
            return async (...args) => {
              events.push('close');
              return object.close(...args);
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

function rows(count, prefix = 'line') {
  return Array.from({ length: count }, (_, index) => ({ text: `${prefix}-${index}`, hostTime: FIXED_NOW }));
}

test('F6 水位字段：configuredFsyncInterval / lastDurableAt / durabilityLag / inFlightBytes 与三层计数一致', async () => {
  const directory = tempDir('fields');
  try {
    let clock = 1_000_000;
    const archive = new SerialLogArchive({
      directory,
      now: () => clock,
      fsyncIntervalMs: DEFAULT_FSYNC_INTERVAL_MS,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-watermark',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });

    let stats = writer.stats();
    assert.equal(stats.configuredFsyncInterval, DEFAULT_FSYNC_INTERVAL_MS, '配置周期按实际生效值报告');
    assert.equal(stats.fsyncIntervalMs, stats.configuredFsyncInterval, '旧字段不破坏：两者同源');
    assert.equal(stats.lastDurableAt, null, '还没 sync 过：没有最后耐久时间');
    assert.equal(stats.durabilityLag, 0, '没有未确认的行：落后为 0');
    assert.equal(stats.inFlightBytes, 0, '没有在途字节');

    writer.appendLines(rows(5));
    clock += 750;
    await waitFor(() => writer.stats().linesPersisted === 5, '5 行写进文件');
    stats = writer.stats();
    assert.equal(stats.linesAccepted, 5);
    assert.equal(stats.linesPersisted, 5);
    assert.equal(stats.linesDurable, 0, '还没 fsync，durable 必须是 0');
    assert.equal(stats.durabilityLag, 750, '落后 = 现在 - 最老未 durable 行的接纳时刻（实测）');
    assert.equal(stats.inFlightBytes, stats.bytesQueued, '未 sync 前，已接纳字节全都在途');
    assert.ok(stats.linesDurable <= stats.linesPersisted && stats.linesPersisted <= stats.linesAccepted);

    await writer.flush();
    stats = writer.stats();
    assert.equal(stats.linesDurable, 5, 'flush 后 durable 追上');
    assert.equal(stats.lastDurableAt, clock, 'lastDurableAt 是这次成功 sync 的时钟');
    assert.equal(stats.durabilityLag, 0, '全部 durable 后落后归零');
    assert.equal(stats.inFlightBytes, 0, '全部 durable 后在途归零');

    writer.appendLines(rows(2, 'again'));
    clock += 400;
    stats = writer.stats();
    assert.equal(stats.durabilityLag, 400, '新接纳的行重新开始计落后');
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('durabilityLag 是实测落后，不是配置推导：配置 5000ms 时仍能报出更短/更长的真实值', async () => {
  const directory = tempDir('lag-not-config');
  try {
    let clock = 2_000_000;
    const archive = new SerialLogArchive({
      directory,
      now: () => clock,
      fsyncIntervalMs: 5000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-lag-config',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(3));
    clock += 125;
    const stats = writer.stats();
    assert.equal(stats.configuredFsyncInterval, 5000);
    assert.equal(stats.durabilityLag, 125, '配置 5000ms 不能变成「落后 5000ms」或反过来');
    assert.notEqual(stats.durabilityLag, stats.configuredFsyncInterval);
    assert.equal(stats.lastDurableAt, null);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('在途批次字节：write 在途且尚未 persisted 时，inFlightBytes 不漏整批', async () => {
  const directory = tempDir('inflight-batch');
  try {
    const state = {};
    let releaseWrite;
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({ state, writeGate: () => writeGate }),
      fsyncIntervalMs: 5000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-inflight-batch',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(10, 'inflight'));
    await waitFor(() => state.writesInFlight === 1, 'write 已进入在途');
    let stats = writer.stats();
    assert.equal(stats.linesAccepted, 10);
    assert.equal(stats.linesPersisted, 0, 'write 还没返回，persisted 必须还是 0');
    assert.equal(stats.linesDurable, 0);
    assert.equal(stats.queuedBytes, 0, '整批已被 #takeBatch 从队列取走');
    assert.equal(stats.bytesWritten, 0, '整批还没写进文件');
    assert.ok(stats.bytesQueued > 0);
    assert.equal(stats.inFlightBytes, stats.bytesQueued, '正在写的一批必须计入在途（健康路径无丢失）');
    assert.ok(stats.inFlightBytes > 0, '在途窗口里不许报 0 字节');

    releaseWrite();
    await waitFor(() => writer.stats().linesPersisted === 10, '整批写进文件');
    stats = writer.stats();
    assert.equal(stats.inFlightBytes, stats.bytesQueued, '写完后未 sync：字节从「正在写」转入「已写未 sync」');
    const final = await writer.flush();
    assert.equal(final.linesDurable, 10);
    assert.equal(final.inFlightBytes, 0);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('慢盘持续积压：write 延迟超过 fsync 周期，多次 tick 后 durabilityLag 真实增长', async () => {
  const directory = tempDir('lag-growth');
  try {
    const state = {};
    // 200ms 是 fsync 间隔的下限；write 每次 300ms，故意让盘比周期慢。
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({ writeDelayMs: 300, state }),
      fsyncIntervalMs: 200,
      drainTimeoutMs: 30000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-lag-growth',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });

    const appender = setInterval(() => writer.appendLines(rows(10, 'tick')), 10);
    const samples = [];
    const deadline = Date.now() + 1600;
    while (Date.now() < deadline) {
      samples.push(writer.stats());
      await sleep(25);
    }
    clearInterval(appender);

    const maxLag = Math.max(...samples.map((entry) => entry.durabilityLag));
    assert.ok(maxLag > 200, `落后必须超过配置周期 200ms（实测峰值 ${maxLag}ms）`);
    // 同一个 write 在途窗口内，落后要随时间增长（不是一次性的噪声）。
    const grew = samples.some((entry, index) => index > 0
      && entry.durabilityLag >= samples[index - 1].durabilityLag + 20);
    assert.equal(grew, true, '至少一次采样窗口内 durabilityLag 持续增长');
    for (const entry of samples) {
      assert.ok(entry.linesDurable <= entry.linesPersisted, JSON.stringify(entry));
      assert.ok(entry.linesPersisted <= entry.linesAccepted, JSON.stringify(entry));
      assert.ok(entry.inFlightBytes >= entry.queuedBytes, '在途字节必须覆盖队列字节');
    }

    const final = await writer.flush();
    assert.equal(final.linesDurable, final.linesPersisted, 'flush 后 durable 追上 persisted');
    assert.equal(final.linesDurable, final.linesAccepted, 'flush 后三层计数相等');
    assert.equal(final.durabilityLag, 0);
    assert.equal(final.inFlightBytes, 0);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('持续积压也在安全串行点 sync：不与 write 并发，且不等待队列排空', async () => {
  const directory = tempDir('safe-point');
  try {
    const state = { syncsWithBacklog: 0 };
    let writer = null;
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({
        writeDelayMs: 250,
        state,
        onSync: () => {
          // sync 开始时队列里还有行 = 没有「等排空才 sync」。
          if (writer !== null && writer.stats().queuedBytes > 0) state.syncsWithBacklog += 1;
        },
      }),
      fsyncIntervalMs: 200,
      drainTimeoutMs: 30000,
      compressOnClose: false,
    });
    writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-safe-point',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });

    const appender = setInterval(() => writer.appendLines(rows(20, 'backlog')), 5);
    try {
      // 事件驱动等待而不是固定睡 1.6s：全量并发时事件循环可能被其它用例压慢，
      // 固定墙钟窗口会偶发只赶上 1 次 sync。
      await waitFor(() => (state.syncs ?? 0) >= 2, '持续积压下至少发生两次 sync', 8000);
    } finally {
      clearInterval(appender);
    }

    assert.ok(state.syncs >= 2, `持续积压下至少发生两次 sync（实测 ${state.syncs ?? 0}）`);
    assert.equal(state.syncsDuringWrite ?? 0, 0, 'sync 不许与 write 并发');
    assert.ok(state.syncsWithBacklog >= 1, `至少一次 sync 时队列仍非空（实测 ${state.syncsWithBacklog}）`);

    const final = await writer.flush();
    assert.equal(final.linesDurable, final.linesAccepted);
    assert.equal(final.inFlightBytes, 0);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('关闭排空与 sync 顺序：慢盘下也是先写完队列、再 fsync、最后关句柄', async () => {
  const directory = tempDir('close-order');
  try {
    const events = [];
    const archive = new SerialLogArchive({
      directory,
      fileSystem: orderedSlowFs(40, events),
      fsyncIntervalMs: 5000,
      drainTimeoutMs: 30000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-close-order',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(120, 'close'));
    // 不等待：关闭必须自己排空在途批次（write 每次 40ms）。
    await sleep(30);
    const stats = await archive.closeSession('serial-log-1');

    assert.equal(events.at(-1), 'close', '关句柄必须是最后一步');
    const lastSyncStart = events.lastIndexOf('sync:start');
    const lastSyncEnd = events.lastIndexOf('sync:end');
    const lastWriteEnd = events.lastIndexOf('write:end');
    assert.ok(lastWriteEnd < lastSyncStart, `排空完成后才 fsync：${events.join(',')}`);
    assert.ok(lastSyncStart < lastSyncEnd && lastSyncEnd < events.length - 1, 'fsync 在关句柄之前完成');
    assert.equal(stats.linesAccepted, 120);
    assert.equal(stats.linesPersisted, 120);
    assert.equal(stats.linesDurable, 120, '关闭必须先 fsync 再关文件');
    assert.equal(stats.durabilityLag, 0);
    assert.equal(stats.inFlightBytes, 0);
    assert.ok(Number.isInteger(stats.lastDurableAt), '关闭时的 fsync 也要记下最后耐久时间');
  } finally {
    cleanup(directory);
  }
});

test('磁盘满：write 失败标记 logs/write-failed，未落盘的行算丢失而不是「等待 sync」', async () => {
  const directory = tempDir('write-fail');
  try {
    const failure = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({ failWrite: () => failure }),
      fsyncIntervalMs: 200,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-write-fail',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(4, 'lost'));
    const stats = await writer.flush();
    assert.equal(stats.failed?.code, 'logs/write-failed', '磁盘满必须留下失败标记');
    assert.equal(stats.linesAccepted, 4);
    assert.equal(stats.linesPersisted, 0);
    assert.equal(stats.linesDurable, 0);
    assert.equal(stats.linesLost, 4, '没写成的行必须计入 linesLost');
    assert.equal(stats.lastDurableAt, null);
    assert.equal(stats.inFlightBytes, 0, '队列被清空后不再冒充在途');
    assert.equal(stats.durabilityLag, 0, '已判丢失的行不该继续算「等待 sync」');
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('fsync 失败：标记 logs/fsync-failed，durable 停住，lag 与 inFlightBytes 如实报告', async () => {
  const directory = tempDir('sync-fail');
  try {
    const failure = Object.assign(new Error('fsync failed'), { code: 'EIO' });
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({ failSync: () => failure }),
      fsyncIntervalMs: 5000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-sync-fail',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(6, 'unconfirmed'));
    await waitFor(() => writer.stats().linesPersisted === 6, '6 行写进文件');
    const stats = await writer.flush();
    assert.equal(stats.failed?.code, 'logs/fsync-failed', 'fsync 失败必须留下失败标记');
    assert.equal(stats.linesPersisted, 6, '写进文件的行数不回退');
    assert.equal(stats.linesDurable, 0, 'fsync 没成功，durable 不许前进');
    assert.equal(stats.lastDurableAt, null, '没有成功 sync 就没有最后耐久时间');
    assert.ok(stats.inFlightBytes > 0, '已写未 sync 的字节仍在途');
    assert.ok(stats.durabilityLag > 0, '已写未 sync 的行仍算未确认区间');
    await writer.close();
    assert.equal(writer.stats().linesDurable, 0, '失败后关闭也不许假装 durable');
  } finally {
    cleanup(directory);
  }
});

test('内部状态接口：SerialSession.getPersistenceStats 原样带出新水位字段', async () => {
  const directory = tempDir('session-status');
  try {
    const transport = {
      opened: false,
      dataListener: null,
      async open() { this.opened = true; },
      async close() { this.closeListener?.(); },
      async write() { return { bytesWritten: 0 }; },
      async setSignals() {},
      pauseReading() { return true; },
      resumeReading() {},
      onData(listener) { this.dataListener = listener; return () => { this.dataListener = null; }; },
      onError() { return () => {}; },
      onClose(listener) { this.closeListener = listener; return () => { this.closeListener = null; }; },
      emitData(text) { this.dataListener?.(Buffer.from(text, 'utf8')); },
    };
    const session = new SerialSession({ id: 'serial-log-1', path: 'COM18', baudRate: 115200, transport });
    await session.open();
    const archive = new SerialLogArchive({ directory, now: () => FIXED_NOW, fsyncIntervalMs: 5000, compressOnClose: false });
    const writer = await attachLogPersister({
      archive,
      session,
      sessionId: 'serial-log-1',
      projectKey: 'proj-session-status',
      path: 'COM18',
      baudRate: 115200,
      createdAt: FIXED_NOW,
    });

    transport.emitData('a\nb\n');
    await writer.flush();
    const stats = session.getPersistenceStats();
    assert.equal(stats.attached, true);
    assert.equal(stats.acceptedLines, 2);
    assert.equal(stats.persistedLines, 2);
    assert.equal(stats.durableLines, 2);
    assert.equal(stats.configuredFsyncInterval, 5000);
    assert.equal(stats.fsyncIntervalMs, 5000, '旧字段仍在');
    assert.equal(stats.crashWindowMs, 5000, '旧字段仍在（语义=配置周期）');
    assert.equal(stats.lastDurableAt, FIXED_NOW);
    assert.equal(stats.durabilityLag, 0);
    assert.equal(stats.inFlightBytes, 0);
    assert.equal(stats.failure, null);
    await session.close();
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('空闲周期 fsync：不 flush 也会在一个周期后自动 durable 并记下 lastDurableAt', async () => {
  const directory = tempDir('idle-fsync');
  try {
    const archive = new SerialLogArchive({
      directory,
      fsyncIntervalMs: 200,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-idle-fsync',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    writer.appendLines(rows(8, 'idle'));
    await waitFor(() => {
      const stats = writer.stats();
      return stats.linesAccepted === 8 && stats.linesPersisted === 8;
    }, '8 行写进文件');
    // 不调用 flush / close：只靠空闲定时器到点自己 sync。
    await waitFor(() => writer.stats().lastDurableAt !== null, '空闲定时器到点自动 fsync', 8000);
    const stats = writer.stats();
    assert.equal(stats.linesDurable, 8, '空闲周期到点必须把 durable 追上 accepted');
    assert.equal(stats.linesDurable, stats.linesAccepted);
    assert.equal(stats.durabilityLag, 0);
    assert.equal(stats.inFlightBytes, 0);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('时间线从队头扣：两批接纳只 sync 第一批时，lag 按第二批的接纳时刻算', async () => {
  const directory = tempDir('timeline-head');
  try {
    let clock = 1_000_000;
    const state = {};
    let releaseSync;
    const syncGate = new Promise((resolve) => { releaseSync = resolve; });
    let syncGateArmed = true;
    const archive = new SerialLogArchive({
      directory,
      now: () => clock,
      fileSystem: faultInjectingFs({
        state,
        syncGate: () => (syncGateArmed ? syncGate : Promise.resolve()),
      }),
      fsyncIntervalMs: 200,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-timeline-head',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });

    writer.appendLines(rows(4, 'a'));
    await waitFor(() => writer.stats().linesPersisted === 4, '第一批写进文件');
    // 等空闲定时器到点，进入被 syncGate 卡住的 sync（快照只含第一批）。
    await waitFor(() => state.syncs === 1, '第一次 sync 开始', 8000);

    clock = 1_000_300;
    writer.appendLines(rows(4, 'b'));
    assert.equal(writer.stats().linesAccepted, 8, '第二批已接纳（sync 仍卡在途）');
    assert.equal(writer.stats().linesDurable, 0, 'sync 还没完成');

    syncGateArmed = false;
    releaseSync();
    await waitFor(() => writer.stats().linesDurable === 4, '只确认了第一批', 8000);
    clock = 1_000_700;
    const stats = writer.stats();
    assert.equal(stats.linesAccepted, 8);
    assert.equal(stats.linesDurable, 4, '第二批还没 durable');
    assert.ok(stats.linesPersisted >= 4);
    // 正确实现从队头扣掉第一批 → 最老未确认是第二批（1_000_300）；若从队尾 pop
    // 会把第一批留在时间线里，lag 变成 700。
    assert.equal(stats.durabilityLag, 400, 'lag 必须从第二批接纳时刻算（700 - 300）');
    assert.notEqual(stats.durabilityLag, 700, '不许把已 durable 的第一批继续算成未确认');
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

test('批次预算：单批不超过 MAX_PERSIST_BATCH_BYTES，积压再深也能在批边界 sync', async () => {
  assert.equal(MAX_PERSIST_BATCH_BYTES, 256 * 1024);
  const directory = tempDir('batch-budget');
  try {
    const state = {};
    const archive = new SerialLogArchive({
      directory,
      fileSystem: faultInjectingFs({ writeDelayMs: 5, state }),
      fsyncIntervalMs: 200,
      drainTimeoutMs: 30000,
      compressOnClose: false,
    });
    const writer = await archive.openSession({
      sessionId: 'serial-log-1',
      projectKey: 'proj-batch-budget',
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    // 每行约 1 KiB，总量 ~1 MiB（> 4 × 256 KiB 预算）：必须被切成多次 write。
    writer.appendLines(Array.from({ length: 1000 }, (_, index) => ({
      text: `batch-${index}-${'x'.repeat(1000)}`,
      hostTime: FIXED_NOW,
    })));
    const stats = await writer.flush();
    const sizes = state.writeSizes ?? [];
    assert.ok(sizes.length >= 2, `1 MiB 积压必须切成多批（实测 ${sizes.length} 次 write：${sizes.join(',')}）`);
    assert.ok(
      sizes.every((size) => size <= MAX_PERSIST_BATCH_BYTES),
      `除单行超预算外每次 write 不得超过 ${MAX_PERSIST_BATCH_BYTES}：${sizes.join(',')}`,
    );
    assert.equal(sizes.reduce((sum, size) => sum + size, 0), stats.bytesQueued, '切批不丢字节、不重复');
    assert.equal(stats.linesAccepted, 1000);
    assert.equal(stats.linesDurable, 1000);
    assert.equal(stats.durabilityLag, 0);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});
