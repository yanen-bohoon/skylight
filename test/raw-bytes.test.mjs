import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promises as fsp } from 'node:fs';

import { SerialSession } from '../host/serial-session.js';
import { attachLogPersister } from '../host/log-persister.js';
import { ChannelArchiveWriter } from '../host/log-archive.js';
import { ACTION_PARAMS, runSerialRead, runSerialRawRead } from '../host/actions.js';
import { mcpResult } from '../host/mcp-face.js';
import {
  DEFAULT_RAW_MAX_BYTES_PER_SESSION,
  MAX_RAW_READ_BYTES,
  RAW_BIN_FILE,
  RAW_INDEX_FILE,
  RAW_META_FILE,
  RawLogWriter,
  repairRawFiles,
  resolveRawLogSettings,
} from '../host/raw-log.js';

/**
 * 原始字节导出（§4.2–§4.5）的自证用例。
 *
 * 每条都对着 §6.2 D3 的变异编号（M3-1…M3-10）写，自测记录里逐条给出
 * 「备份 → 破坏 → 红 → 还原 → cmp」的证据。
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const FIXED_NOW = Date.parse('2025-03-10T08:00:00.000Z');
const PROJECT = 'proj-raw';

function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-raw-${label}-`));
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
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(10);
  }
}

/** 真实文件系统的可替换视图（补上 raw 修复需要的 truncate）。 */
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

/** raw 打开失败：只有 raw.bin 的 open 会炸，行日志与 meta 完全不受影响。 */
function fsWithRawOpenFailure() {
  const base = baseLogFs();
  return {
    ...base,
    open: async (target, flags, mode) => {
      if (path.basename(target) === RAW_BIN_FILE) {
        const error = new Error('raw open refused');
        error.code = 'EACCES';
        throw error;
      }
      return base.open(target, flags, mode);
    },
  };
}

/** raw 写失败：raw.bin 句柄的 write 抛 ENOSPC；行日志句柄照常。 */
function fsWithRawWriteFailure() {
  const base = baseLogFs();
  return {
    ...base,
    open: async (target, flags, mode) => {
      const handle = await base.open(target, flags, mode);
      if (path.basename(target) !== RAW_BIN_FILE) return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') {
            return async () => {
              const error = new Error('raw disk full');
              error.code = 'ENOSPC';
              throw error;
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

/** raw 读失败：raw.bin 句柄的 read 抛错；索引/meta 的读不受影响。 */
function fsWithRawReadFailure(message = 'raw read failed', code = 'EIO') {
  const base = baseLogFs();
  return {
    ...base,
    open: async (target, flags, mode) => {
      const handle = await base.open(target, flags, mode);
      if (path.basename(target) !== RAW_BIN_FILE) return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'read') {
            return async () => {
              const error = new Error(message);
              error.code = code;
              throw error;
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

/** raw 读前 lstat 失败：只有 raw.bin 的 lstat 抛错，其余路径照常。 */
function fsWithRawLstatFailure(message) {
  const base = baseLogFs();
  return {
    ...base,
    lstat: async (target) => {
      if (path.basename(target) === RAW_BIN_FILE) {
        const error = new Error(message);
        error.code = 'EACCES';
        throw error;
      }
      return base.lstat(target);
    },
  };
}

/** raw 读前修复失败：读索引文件时抛 EACCES，消息里带绝对路径。 */
function fsWithRawRepairFailure(message) {
  const base = baseLogFs();
  return {
    ...base,
    readFile: async (target, options) => {
      if (path.basename(target) === RAW_INDEX_FILE) {
        const error = new Error(message);
        error.code = 'EACCES';
        throw error;
      }
      return base.readFile(target, options);
    },
  };
}

/** 只把 raw.bin 的写变慢：用来验证落盘积压不反向暂停采集。 */
function fsWithSlowRawWrite(delayMs) {
  const base = baseLogFs();
  return {
    ...base,
    open: async (target, flags, mode) => {
      const handle = await base.open(target, flags, mode);
      if (path.basename(target) !== RAW_BIN_FILE) return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') {
            return async (...args) => {
              await sleep(delayMs);
              return object.write(...args);
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
}

/**
 * gated raw 写：首次 write 挂起，测试再 append 一批后才放行，并抛 ENOSPC。
 *
 * 复现 `#drainLoop` 的 await 窗口：批次已取走、写还没回，期间 `append()` 仍会
 * 把新 chunk 放进队列。写失败时这些字节也必须记丢失（§4.3）。
 */
function fsWithGatedRawWriteFailure() {
  const base = baseLogFs();
  let releaseGate;
  let startedResolve;
  let first = true;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const fileSystem = {
    ...base,
    open: async (target, flags, mode) => {
      const handle = await base.open(target, flags, mode);
      if (path.basename(target) !== RAW_BIN_FILE) return handle;
      return new Proxy(handle, {
        get(object, property) {
          if (property === 'write') {
            return async () => {
              if (first) {
                first = false;
                startedResolve();
                await gate;
              }
              const error = new Error('raw disk full');
              error.code = 'ENOSPC';
              throw error;
            };
          }
          const value = object[property];
          return typeof value === 'function' ? value.bind(object) : value;
        },
      });
    },
  };
  return { fileSystem, started, release: () => releaseGate() };
}

/** 假串口：支持打开即吐 boot log（验证 raw 在 session.open() 之前已挂上）。 */
class RawTransport {
  constructor({ boot = null } = {}) {
    this.boot = boot;
    this.opened = false;
    this.closed = false;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
  }

  async open() {
    this.opened = true;
    if (this.boot !== null) this.emitBytes(this.boot);
  }

  async close() {
    this.closed = true;
    this.closeListener?.();
  }

  async write() {
    return { bytesWritten: 0 };
  }

  async setSignals() {}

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

  emitBytes(chunk) {
    this.dataListener?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
}

function makeArchive(directory, options = {}) {
  return new ChannelArchiveWriter({
    directory,
    now: () => FIXED_NOW,
    fsyncIntervalMs: 60000,
    rawFsyncIntervalMs: 60000,
    compressOnClose: false,
    rawEnabled: true,
    ...options,
  });
}

async function attachRawSession(archive, { sessionId, projectKey = PROJECT, boot = null } = {}) {
  const transport = new RawTransport({ boot });
  const session = new SerialSession({ id: sessionId, path: 'COM18', baudRate: 115200, transport });
  const writer = await attachLogPersister({
    archive,
    session,
    sessionId,
    projectKey,
    path: 'COM18',
    baudRate: 115200,
    createdAt: FIXED_NOW,
  });
  assert.notEqual(writer, null, '日志挂接必须成功（raw 打开失败也不许拖垮行日志）');
  await session.open();
  return { transport, session, writer };
}

function rawPath(sessionDir, name = RAW_BIN_FILE) {
  return path.join(sessionDir, name);
}

function readJsonLines(file) {
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text.endsWith('\n'), true, `${path.basename(file)} 必须以完整行结尾`);
  const rows = text.split('\n');
  assert.equal(rows.pop(), '', `${path.basename(file)} 末尾不许有半行残留`);
  return rows.map((row) => JSON.parse(row));
}

function backdateClosedAt(sessionDir, closedAt) {
  const metaPath = path.join(sessionDir, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  fs.writeFileSync(metaPath, `${JSON.stringify({ ...meta, closedAt })}\n`);
}

/** 项目目录下所有文件的字节和（prune 的容量口径就是整目录）。 */
function directoryBytes(directory) {
  let sum = 0;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) sum += directoryBytes(target);
    else if (entry.isFile()) sum += fs.statSync(target).size;
  }
  return sum;
}

function actionContext({ session, archive, sessionId, params = {}, action = 'serial.read' }) {
  return {
    action,
    params: { projectKey: PROJECT, devSessionId: sessionId, ...params },
    scope: { level: 'project', projectKey: PROJECT },
    services: {
      sessions: {
        listSessions: () => [{ id: sessionId, sessionType: 'serial' }],
        getSession: () => session,
      },
      logs: { archive },
    },
    now: () => FIXED_NOW,
  };
}

/* ───────────────────────── 开关与默认值 ───────────────────────── */

test('raw 开关：默认开、0 才关、非法值告警后按默认（owner 裁定）', () => {
  const defaults = resolveRawLogSettings({});
  assert.deepEqual(defaults, {
    enabled: true,
    maxBytesPerSession: DEFAULT_RAW_MAX_BYTES_PER_SESSION,
    warnings: [],
  }, 'owner 裁定：不写环境变量就是开启，每会话 256 MiB');

  assert.equal(resolveRawLogSettings({ DSH_SERIAL_RAW_ENABLED: '0' }).enabled, false);
  assert.equal(resolveRawLogSettings({ DSH_SERIAL_RAW_ENABLED: ' 0 ' }).enabled, false);
  assert.equal(resolveRawLogSettings({ DSH_SERIAL_RAW_ENABLED: '1' }).enabled, true);

  const noisy = resolveRawLogSettings({ DSH_SERIAL_RAW_ENABLED: 'yes' });
  assert.equal(noisy.enabled, true, '非法开关不静默关闭');
  assert.equal(noisy.warnings.length, 1);

  assert.equal(
    resolveRawLogSettings({ DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION: '1024' }).maxBytesPerSession,
    1024,
  );
  const badCap = resolveRawLogSettings({ DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION: '0' });
  assert.equal(badCap.maxBytesPerSession, DEFAULT_RAW_MAX_BYTES_PER_SESSION);
  assert.equal(badCap.warnings.length, 1);
});

/* ───────────────────────── M3-1 / M3-2 ───────────────────────── */

test('M3-1 raw.bin 与 RX chunk 逐字节相等：二进制不转码、TX 与工作流行不混入', async () => {
  const directory = tempDir('exact');
  const archive = makeArchive(directory);
  try {
    // boot log 在 session.open() 里同步吐出：raw 必须先挂上，第一包不许漏。
    const boot = Buffer.from([0x42, 0x4f, 0x4f, 0x54, 0x3a, 0x00, 0xff, 0x0a]);
    const { transport, session, writer } = await attachRawSession(archive, {
      sessionId: 'serial-raw-1',
      boot,
    });
    const chunks = [
      Buffer.from([0xc3, 0x28, 0x80, 0xfe]), // 非法 UTF-8 与裸二进制
      Buffer.from('line-with-crlf\r\n', 'utf8'),
      Buffer.from([0x00, 0x01, 0x02, 0x7f, 0xf0, 0x9f]),
    ];
    for (const chunk of chunks) transport.emitBytes(chunk);
    // TX 与工作流事件都只进文本日志，raw 只认 RX。
    await session.write('TX-ONLY\n');
    session.appendWorkflowEvent('WORKFLOW-EVENT');

    const expected = Buffer.concat([boot, ...chunks]);
    const persister = archive.rawPersisterOf('serial-raw-1');
    await waitFor(() => persister.stats().persistedBytes === expected.length, 'raw 落盘');

    await session.close();
    await archive.closeSession('serial-raw-1');

    const raw = fs.readFileSync(rawPath(writer.directory));
    assert.equal(raw.equals(expected), true, 'raw.bin 必须与 RX chunk 逐字节相等');
    assert.equal(raw.includes(Buffer.from('TX-ONLY')), false, 'TX 不许进 raw');
    assert.equal(raw.includes(Buffer.from('WORKFLOW-EVENT')), false, '工作流事件不许进 raw');
    assert.equal(raw.length, expected.length, 'raw 不许被换行/拼接改变长度');

    const index = readJsonLines(rawPath(writer.directory, RAW_INDEX_FILE));
    assert.equal(index.reduce((sum, row) => sum + row.l, 0), expected.length, '索引字节和必须等于文件长度');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-2 raw 单独成文件：lines.ndjson 格式不变，index/meta 是冻结格式', async () => {
  const directory = tempDir('formats');
  const archive = makeArchive(directory);
  try {
    const { transport, session, writer } = await attachRawSession(archive, { sessionId: 'serial-raw-2' });
    transport.emitBytes(Buffer.from('HELLO\n'));
    transport.emitBytes(Buffer.from([0x00, 0xff, 0x01, 0x80]));
    const expected = Buffer.from([...Buffer.from('HELLO\n'), 0x00, 0xff, 0x01, 0x80]);
    const persister = archive.rawPersisterOf('serial-raw-2');
    await waitFor(() => persister.stats().persistedBytes === expected.length, 'raw 落盘');
    await session.close();
    await archive.closeSession('serial-raw-2');

    // 既有行格式零变化：每行仍然只有 s/t/x 三个键。
    const linesText = fs.readFileSync(path.join(writer.directory, 'lines.ndjson'), 'utf8');
    const rows = readJsonLines(path.join(writer.directory, 'lines.ndjson'));
    assert.ok(rows.length >= 1, '文本日志照常出行');
    for (const row of rows) {
      assert.deepEqual(Object.keys(row).sort(), ['s', 't', 'x'], 'lines.ndjson 行格式不许被 raw 改动');
      assert.equal(typeof row.x, 'string');
    }
    assert.equal(linesText.includes(expected.toString('base64')), false, 'raw 不许被 base64 塞进行日志');

    // 索引：一行一批，恰好 t/o/f/l 四个字段，f/o 连续。
    const index = readJsonLines(rawPath(writer.directory, RAW_INDEX_FILE));
    assert.ok(index.length >= 1);
    let fileOffset = 0;
    let streamOffset = 0;
    for (const row of index) {
      assert.deepEqual(Object.keys(row).sort(), ['f', 'l', 'o', 't']);
      assert.equal(row.t, FIXED_NOW);
      assert.equal(row.f, fileOffset, 'f 必须连续');
      assert.equal(row.o, streamOffset, '无丢失时 o 必须与 f 同步');
      fileOffset += row.l;
      streamOffset += row.l;
    }
    assert.equal(fileOffset, expected.length);

    // meta：冻结字段，无丢失时不写 truncated/repairedBytes。
    const meta = JSON.parse(fs.readFileSync(rawPath(writer.directory, RAW_META_FILE), 'utf8'));
    assert.deepEqual(meta, {
      version: 1,
      sessionId: 'serial-raw-2',
      enabled: true,
      streamBytes: expected.length,
      persistedBytes: expected.length,
      lostBytes: 0,
      lostChunks: 0,
      gaps: [],
      createdAt: FIXED_NOW,
      updatedAt: FIXED_NOW,
      closedAt: FIXED_NOW,
    });
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-10 ───────────────────────── */

test('M3-10 serial_read.raw 与 serial_raw_read / 归档摘要完全一致', async () => {
  const directory = tempDir('summary');
  const archive = makeArchive(directory);
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-3' });
    transport.emitBytes(Buffer.from('abc'));
    const persister = archive.rawPersisterOf('serial-raw-3');
    await waitFor(() => persister.stats().persistedBytes === 3, 'raw 落盘');

    const status = session.getRawStatus();
    assert.deepEqual(status, {
      available: true,
      fileRef: 'raw://serial-raw-3/raw.bin',
      streamBytes: 3,
      persistedBytes: 3,
      lostBytes: 0,
      lostChunks: 0,
      gaps: [],
    });
    assert.deepEqual(archive.rawSummary(PROJECT, 'serial-raw-3'), status, '归档摘要不许与会话摘要不一致');

    const page = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-3', byteOffset: 0, maxBytes: 16 });
    for (const key of ['fileRef', 'streamBytes', 'persistedBytes', 'lostBytes', 'lostChunks', 'gaps']) {
      assert.deepEqual(page[key], status[key], `serial_raw_read.${key} 必须与 serial_read.raw.${key} 一致`);
    }

    // 动作层：serial.read 只新增一个 raw 字段，原有字段原样保留。
    const readCtx = actionContext({ session, archive, sessionId: 'serial-raw-3' });
    const read = await runSerialRead(readCtx);
    assert.equal(read.ok, true);
    assert.deepEqual(
      Object.keys(read.value).sort(),
      ['dropped', 'events', 'lineCount', 'nextCursor', 'raw', 'text', 'totalLines'],
      'serial.read 的返回只许多出 raw',
    );
    assert.deepEqual(read.value.raw, status, 'serial_read.raw 必须来自会话的同一份计数');

    const rawCtx = actionContext({
      session,
      archive,
      sessionId: 'serial-raw-3',
      action: 'serial.raw.read',
      params: { byteOffset: 0, maxBytes: 16 },
    });
    const rawResult = await runSerialRawRead(rawCtx);
    assert.equal(rawResult.ok, true);
    assert.deepEqual(
      Object.keys(rawResult.value).sort(),
      ['byteLength', 'byteOffset', 'bytes', 'eof', 'fileRef', 'gaps', 'lostBytes', 'lostChunks',
        'nextOffset', 'persistedBytes', 'sessionId', 'streamBytes'],
      'serial_raw_read 的返回字段是冻结契约',
    );
    assert.equal(rawResult.value.sessionId, 'serial-raw-3');
    assert.equal(Buffer.from(rawResult.value.bytes, 'base64').toString('utf8'), 'abc');
    assert.equal(rawResult.value.nextOffset, 3);
    assert.equal(rawResult.value.eof, true);
    for (const key of ['fileRef', 'streamBytes', 'persistedBytes', 'lostBytes', 'lostChunks', 'gaps']) {
      assert.deepEqual(rawResult.value[key], read.value.raw[key], `动作层 ${key} 必须一致`);
    }

    await session.close();
    await archive.closeSession('serial-raw-3');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-8 ───────────────────────── */

test('M3-8 分页：byteOffset/maxBytes/nextOffset/eof 按文件偏移逐页推进', async () => {
  const directory = tempDir('paging');
  const archive = makeArchive(directory);
  try {
    const writer = await archive.openSession({
      sessionId: 'serial-raw-page',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = archive.rawPersisterOf('serial-raw-page');
    persister.append(Buffer.from('0123456789'));
    await waitFor(() => persister.stats().persistedBytes === 10, 'raw 落盘');
    await archive.closeSession('serial-raw-page');

    const read = (byteOffset, maxBytes) => archive.readRaw({
      projectKey: PROJECT,
      sessionId: 'serial-raw-page',
      ...byteOffset === undefined ? {} : { byteOffset },
      ...maxBytes === undefined ? {} : { maxBytes },
    });

    const first = await read(0, 4);
    assert.deepEqual(
      [first.byteOffset, Buffer.from(first.bytes, 'base64').toString('utf8'), first.byteLength, first.nextOffset, first.eof],
      [0, '0123', 4, 4, false],
    );
    const second = await read(first.nextOffset, 4);
    assert.deepEqual(
      [second.byteOffset, Buffer.from(second.bytes, 'base64').toString('utf8'), second.nextOffset, second.eof],
      [4, '4567', 8, false],
    );
    const third = await read(second.nextOffset, 4);
    assert.deepEqual(
      [third.byteOffset, Buffer.from(third.bytes, 'base64').toString('utf8'), third.nextOffset, third.eof],
      [8, '89', 10, true],
      '最后一页只回剩余字节，不许补齐',
    );
    const past = await read(10, 4);
    assert.deepEqual(
      [past.bytes, past.byteLength, past.nextOffset, past.eof],
      ['', 0, 10, true],
      'offset == persistedBytes 回空页而不是错误',
    );
    const far = await read(99, 4);
    assert.deepEqual([far.bytes, far.nextOffset, far.eof], ['', 99, true]);

    const defaults = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-page' });
    assert.equal(Buffer.from(defaults.bytes, 'base64').toString('utf8'), '0123456789');
    assert.equal(defaults.byteOffset, 0);
    assert.equal(defaults.nextOffset, 10);
    assert.equal(defaults.eof, true);

    assert.equal(fs.readFileSync(rawPath(writer.directory)).length, 10, '分页读不许改动 raw.bin');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-8 边界：byteOffset/maxBytes 非整数或越界一律 validation-failed', async () => {
  const directory = tempDir('paging-bad');
  const archive = makeArchive(directory);
  try {
    await archive.openSession({
      sessionId: 'serial-raw-bad',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const cases = [
      { byteOffset: -1 },
      { byteOffset: 1.5 },
      { byteOffset: '0' },
      { maxBytes: 0 },
      { maxBytes: MAX_RAW_READ_BYTES + 1 },
      { maxBytes: 1.5 },
      { maxBytes: '64' },
    ];
    for (const params of cases) {
      await assert.rejects(
        () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-bad', ...params }),
        (error) => error.code === 'session/validation-failed',
        `参数 ${JSON.stringify(params)} 必须被拒`,
      );
    }
    await archive.closeSession('serial-raw-bad');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-3 ───────────────────────── */

test('M3-3 每会话上限：只写前缀，余下计 lost/gap/truncated，文本日志继续', async () => {
  const directory = tempDir('cap');
  const archive = makeArchive(directory, { rawMaxBytesPerSession: 8 });
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-cap' });
    transport.emitBytes(Buffer.from('AAAAA'));
    transport.emitBytes(Buffer.from('BBBBB'));
    const persister = archive.rawPersisterOf('serial-raw-cap');
    await waitFor(() => persister.stats().persistedBytes === 8, '上限内的前缀落盘');

    // 到达上限后文本日志仍要完整出行（raw 截断不许影响行管线）。
    transport.emitBytes(Buffer.from('\n'));

    const stats = persister.stats();
    assert.equal(stats.streamBytes, 11, '逻辑流偏移必须包含被截掉的字节');
    assert.equal(stats.persistedBytes, 8);
    assert.equal(stats.lostBytes, 3);
    assert.equal(stats.lostChunks, 2);
    assert.deepEqual(stats.gaps, [{ streamOffset: 8, bytes: 3 }], '丢失必须落成连续 gap');
    assert.equal(stats.truncated, true);

    const status = session.getRawStatus();
    assert.deepEqual(status, {
      available: true,
      fileRef: 'raw://serial-raw-cap/raw.bin',
      streamBytes: 11,
      persistedBytes: 8,
      lostBytes: 3,
      lostChunks: 2,
      gaps: [{ streamOffset: 8, bytes: 3 }],
    });

    await session.close();
    await archive.closeSession('serial-raw-cap');

    const sessionDir = path.join(archive.projectDirectory(PROJECT), 'serial-raw-cap');
    assert.match(
      fs.readFileSync(path.join(sessionDir, 'lines.ndjson'), 'utf8'),
      /AAAAABBBBB/,
      'raw 截断后文本日志必须继续写',
    );

    const raw = fs.readFileSync(rawPath(sessionDir));
    assert.equal(raw.toString('utf8'), 'AAAAABBB', 'raw 只保留放得下的前缀');
    const meta = JSON.parse(fs.readFileSync(rawPath(sessionDir, RAW_META_FILE), 'utf8'));
    assert.equal(meta.truncated, true);
    assert.equal(meta.lostBytes, 3);
    assert.deepEqual(meta.gaps, [{ streamOffset: 8, bytes: 3 }]);

    const page = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-cap', maxBytes: 1024 });
    assert.equal(page.persistedBytes, 8);
    assert.equal(page.eof, true);
    assert.equal(Buffer.from(page.bytes, 'base64').toString('utf8'), 'AAAAABBB');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-3 队列硬上限：整块丢弃也必须计数，不许静默', async () => {
  const directory = tempDir('queue-cap');
  const writer = new RawLogWriter({
    directory,
    sessionId: 'raw-queue-cap',
    fsyncIntervalMs: 60000,
    maxQueueBytes: 1024,
  });
  try {
    await writer.open();
    // 同一 tick 内两次 append：第一次把队列占满，第二次必然越过硬上限。
    writer.append(Buffer.alloc(1024, 0x41));
    writer.append(Buffer.alloc(100, 0x42));
    const stats = writer.stats();
    assert.equal(stats.streamBytes, 1124);
    assert.equal(stats.persistedBytes, 0);
    assert.equal(stats.lostBytes, 100, '硬上限丢的字节必须进 lostBytes');
    assert.equal(stats.lostChunks, 1);
    assert.deepEqual(stats.gaps, [{ streamOffset: 1024, bytes: 100 }]);

    await writer.flush();
    assert.equal(writer.stats().persistedBytes, 1024);
    await writer.close();
    const raw = fs.readFileSync(rawPath(directory));
    assert.equal(raw.length, 1024);
    assert.equal(raw[0], 0x41);
  } finally {
    cleanup(directory);
  }
});

/* ───────────────────────── M3-4 ───────────────────────── */

test('M3-4 落盘积压隔离：raw 写慢不暂停采集，队列有界，排空后无缺口', async () => {
  const directory = tempDir('raw-slow-write');
  const archive = makeArchive(directory, { fileSystem: fsWithSlowRawWrite(150) });
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-bp' });
    const chunk = Buffer.alloc(300 * 1024, 0x61);
    const tail = Buffer.from('tail');
    const persister = archive.rawPersisterOf('serial-raw-bp');
    transport.emitBytes(chunk);

    const during = persister.stats();
    assert.equal(during.queuedBytes <= during.maxQueuedBytes, true, 'raw 待写队列必须有界');
    assert.equal(typeof session.getReadBackpressure, 'undefined', 'raw 积压不再反向按读取');
    assert.equal(typeof transport.pauseReading, 'undefined', '传输层没有暂停读接口');

    // 采集继续：写盘还没完时再喂一段也能收下，队列仍受上限约束。
    transport.emitBytes(tail);
    assert.equal(persister.stats().queuedBytes <= persister.stats().maxQueuedBytes, true);

    await waitFor(
      () => persister.stats().persistedBytes === chunk.length + tail.length,
      '队列排空、全部落盘',
      8000,
    );
    const done = persister.stats();
    assert.equal(done.streamBytes, chunk.length + tail.length);
    assert.equal(done.lostBytes, 0, '正常慢盘不丢字节');
    assert.deepEqual(done.gaps, []);

    await session.close();
    await archive.closeSession('serial-raw-bp');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-4 raw 队列硬上限：装不下时记 stale gap，后续按流偏移继续且可从摘要读出', async () => {
  const directory = tempDir('raw-queue-loss');
  const writer = new RawLogWriter({
    directory,
    sessionId: 'raw-queue-loss',
    fsyncIntervalMs: 60000,
    maxQueueBytes: 1024,
  });
  try {
    await writer.open();
    writer.append(Buffer.alloc(1024, 0x41));
    writer.append(Buffer.alloc(100, 0x42));
    writer.append(Buffer.from('CC'));
    await writer.flush();
    const stats = writer.stats();
    assert.equal(stats.streamBytes, 1126);
    assert.equal(stats.persistedBytes, 1024);
    assert.equal(stats.lostBytes, 102, '装不下的 100B 与新到的 2B 都必须计入 lostBytes');
    assert.equal(stats.lostChunks, 2);
    assert.deepEqual(stats.gaps, [{ streamOffset: 1024, bytes: 102 }]);
    await writer.close();
  } finally {
    cleanup(directory);
  }
});

/* ───────────────────────── M3-5 ───────────────────────── */

test('M3-5 崩溃修复：半行索引、错位记录、未索引尾部都截掉并重算', async () => {
  const directory = tempDir('repair');
  const writer = new RawLogWriter({ directory, sessionId: 'raw-repair', fsyncIntervalMs: 60000 });
  try {
    await writer.open();
    writer.append(Buffer.from('HELLO'));
    await writer.flush();
    await writer.close();

    const indexPath = rawPath(directory, RAW_INDEX_FILE);
    const binPath = rawPath(directory, RAW_BIN_FILE);
    const validIndex = fs.readFileSync(indexPath, 'utf8');
    assert.ok(validIndex.length > 0);

    // ① 半行索引（没有换行）：整行丢弃。
    fs.appendFileSync(indexPath, '{"t":1,"o":5,"f":5,"l":');
    let repaired = await repairRawFiles({ directory, sessionId: 'raw-repair', now: () => FIXED_NOW });
    assert.equal(repaired.persistedBytes, 5);
    assert.equal(repaired.streamBytes, 5);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), validIndex, '半行必须被截回上一条完整记录');

    // ② 偏移错位（f 不为期望值）：从这条起整段不认。
    fs.appendFileSync(indexPath, '{"t":1,"o":5,"f":9,"l":2}\n');
    repaired = await repairRawFiles({ directory, sessionId: 'raw-repair', now: () => FIXED_NOW });
    assert.equal(repaired.persistedBytes, 5);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), validIndex);

    // ③ 索引越过 bin 末端（f+l > binSize）：同样不认。
    fs.appendFileSync(indexPath, '{"t":1,"o":5,"f":5,"l":100}\n');
    repaired = await repairRawFiles({ directory, sessionId: 'raw-repair', now: () => FIXED_NOW });
    assert.equal(repaired.persistedBytes, 5);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), validIndex);

    // ④ 合法 JSON 但缺换行：一样算半行。
    fs.appendFileSync(indexPath, '{"t":1,"o":5,"f":5,"l":1}');
    repaired = await repairRawFiles({ directory, sessionId: 'raw-repair', now: () => FIXED_NOW });
    assert.equal(fs.readFileSync(indexPath, 'utf8'), validIndex);

    // ⑤ 未索引尾部：截掉并记 repairedBytes，绝不把残片当数据读出去。
    fs.appendFileSync(binPath, 'TAIL!');
    repaired = await repairRawFiles({ directory, sessionId: 'raw-repair', now: () => FIXED_NOW });
    assert.equal(repaired.persistedBytes, 5);
    assert.equal(repaired.repairedBytes, 5, '未索引尾部 5 字节必须记进 repairedBytes');
    assert.equal(fs.statSync(binPath).size, 5);
    assert.equal(fs.readFileSync(binPath, 'utf8'), 'HELLO');
    const meta = JSON.parse(fs.readFileSync(rawPath(directory, RAW_META_FILE), 'utf8'));
    assert.equal(meta.repairedBytes, 5);

    // 修复后索引与 bin 仍一一对应。
    const index = readJsonLines(indexPath);
    assert.equal(index.reduce((sum, row) => sum + row.l, 0), 5);
  } finally {
    cleanup(directory);
  }
});

test('G3 回放只读：已关闭会话读 raw 不补写/截断坏索引，仍按有效前缀读取', async () => {
  const directory = tempDir('repair-read');
  const archive = makeArchive(directory);
  try {
    const writer = await archive.openSession({
      sessionId: 'serial-raw-repair',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = archive.rawPersisterOf('serial-raw-repair');
    persister.append(Buffer.from('REPAIR-ME'));
    await waitFor(() => persister.stats().persistedBytes === 9, 'raw 落盘');
    await archive.closeSession('serial-raw-repair');

    const indexPath = rawPath(writer.directory, RAW_INDEX_FILE);
    fs.appendFileSync(indexPath, '{"t":0,"o":11,"f":11,"l":');

    const indexBefore = fs.readFileSync(indexPath, 'utf8');
    const page = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-repair', maxBytes: 64 });
    assert.equal(Buffer.from(page.bytes, 'base64').toString('utf8'), 'REPAIR-ME');
    assert.equal(page.persistedBytes, 9);
    assert.equal(page.eof, true);
    assert.equal(fs.readFileSync(indexPath, 'utf8'), indexBefore, '回放接口只读：不得补写或截断索引');
    const index = await archive.rebuildIndex({ projectKey: PROJECT, sessionId: 'serial-raw-repair' });
    assert.equal(fs.readFileSync(indexPath, 'utf8'), indexBefore, 'rebuildIndex 也只读，不写回索引');
    assert.equal(index.raw.available, true);
    assert.equal(index.raw.persistedBytes, 9);
    assert.equal(index.raw.records.length, 1);
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-6 ───────────────────────── */

test('M3-6 prune：raw 在会话目录内，整目录删除时一起清掉，活动会话不动', async () => {
  const directory = tempDir('prune');
  const archive = makeArchive(directory);
  try {
    const closed = await archive.openSession({
      sessionId: 'serial-raw-prune',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const closedPersister = archive.rawPersisterOf('serial-raw-prune');
    closedPersister.append(Buffer.alloc(4096, 0x7a));
    await waitFor(() => closedPersister.stats().persistedBytes === 4096, 'raw 落盘');
    await archive.closeSession('serial-raw-prune');
    // raw 必须与 meta.json/lines.ndjson 同目录（这是「整目录清理顺带清 raw」的前提）。
    assert.equal(path.dirname(rawPath(closed.directory)), closed.directory);
    assert.equal(fs.existsSync(rawPath(closed.directory)), true);

    const live = await archive.openSession({
      sessionId: 'serial-raw-live',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const livePersister = archive.rawPersisterOf('serial-raw-live');
    livePersister.append(Buffer.from('LIVE'));
    await waitFor(() => livePersister.stats().persistedBytes === 4, '活动会话 raw 落盘');

    backdateClosedAt(closed.directory, FIXED_NOW - 10 * DAY_MS);
    const summary = await archive.prune({ projectKey: PROJECT, days: 3 });
    assert.equal(summary.deleted, 1);
    assert.equal(summary.removed[0].directoryName, 'serial-raw-prune');
    assert.ok(summary.keptActive >= 1, '活动会话不许被清理');
    assert.equal(fs.existsSync(closed.directory), false);
    assert.equal(fs.existsSync(rawPath(closed.directory)), false, 'raw.bin 必须随目录一起消失');
    assert.equal(fs.existsSync(rawPath(live.directory)), true, '活动会话的 raw 不许动');

    await archive.closeSession('serial-raw-live');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-6 容量：raw 字节计入项目容量，最旧的已收尾会话按整目录淘汰', async () => {
  const directory = tempDir('capacity');
  const archive = makeArchive(directory);
  try {
    const openAndFill = async (sessionId, ageDays) => {
      const writer = await archive.openSession({
        sessionId,
        projectKey: PROJECT,
        kind: 'serial',
        createdAt: FIXED_NOW - ageDays * DAY_MS,
      });
      const persister = archive.rawPersisterOf(sessionId);
      persister.append(Buffer.alloc(8 * 1024, 0x61));
      await waitFor(() => persister.stats().persistedBytes === 8 * 1024, `${sessionId} raw 落盘`);
      await archive.closeSession(sessionId);
      backdateClosedAt(writer.directory, FIXED_NOW - ageDays * DAY_MS);
      return writer.directory;
    };

    const oldest = await openAndFill('serial-raw-old', 10);
    const newest = await openAndFill('serial-raw-new', 1);

    // 用真实目录字节定上限：raw 被算进去时至少要淘汰一个目录；没算进去则一个都不用删。
    const totalBytes = directoryBytes(archive.projectDirectory(PROJECT));
    const maxBytes = Math.floor(totalBytes * 0.7);
    const summary = await archive.prune({ projectKey: PROJECT, days: 0, maxBytes });
    assert.equal(summary.evicted, 1, 'raw 字节必须计入项目容量');
    assert.equal(summary.removed[0].directoryName, 'serial-raw-old');
    assert.ok(summary.freedBytes >= 8 * 1024);
    assert.equal(fs.existsSync(oldest), false);
    assert.equal(fs.existsSync(newest), true);

    const page = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-new', maxBytes: 16 });
    assert.equal(page.persistedBytes, 8 * 1024, '未被淘汰的会话 raw 仍可读');
    assert.equal(Buffer.from(page.bytes, 'base64').length, 16);
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-7 ───────────────────────── */

test('M3-7 安全：路径穿越/非法 sessionId 一律 validation-failed', async () => {
  const directory = tempDir('traversal');
  const archive = makeArchive(directory);
  try {
    await archive.openSession({
      sessionId: 'serial-raw-safe',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    for (const sessionId of ['..', '.', '../evil', 'a/b', 'a\\b', '']) {
      await assert.rejects(
        () => archive.readRaw({ projectKey: PROJECT, sessionId }),
        (error) => error.code === 'session/validation-failed',
        `sessionId ${JSON.stringify(sessionId)} 必须被拒`,
      );
    }
    await archive.closeSession('serial-raw-safe');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-7 安全：跨项目不可见，响应与错误里不出现宿主绝对路径', async () => {
  const directory = tempDir('cross-project');
  const archive = makeArchive(directory);
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-sec' });
    transport.emitBytes(Buffer.from('TOP-SECRET'));
    const persister = archive.rawPersisterOf('serial-raw-sec');
    await waitFor(() => persister.stats().persistedBytes === 10, 'raw 落盘');

    assert.deepEqual(
      archive.rawSummary('proj-other', 'serial-raw-sec'),
      { available: false, reason: 'disabled' },
      '别的项目看不到这条会话的 raw 摘要',
    );
    await assert.rejects(
      () => archive.readRaw({ projectKey: 'proj-other', sessionId: 'serial-raw-sec' }),
      (error) => error.code === 'session/not-found',
    );

    const page = await archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-sec' });
    assert.equal(Buffer.from(page.bytes, 'base64').toString('utf8'), 'TOP-SECRET');
    const payload = JSON.stringify(page);
    assert.equal(payload.includes(directory), false, 'fileRef/响应里绝不许出现宿主绝对路径');
    assert.equal(payload.includes(archive.projectDirectory(PROJECT)), false, '项目 hash 目录也不许外泄');

    await session.close();
    await archive.closeSession('serial-raw-sec');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-7 安全：raw.bin 被换成符号链接时按「没有 raw」处理，不顺着链读', async (t) => {
  const directory = tempDir('symlink');
  const archive = makeArchive(directory);
  try {
    const writer = await archive.openSession({
      sessionId: 'serial-raw-link',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = archive.rawPersisterOf('serial-raw-link');
    persister.append(Buffer.from('INNER'));
    await waitFor(() => persister.stats().persistedBytes === 5, 'raw 落盘');
    await archive.closeSession('serial-raw-link');

    const outside = path.join(directory, 'outside-secret.bin');
    fs.writeFileSync(outside, 'OUTSIDE-SECRET');
    const binPath = rawPath(writer.directory);
    fs.rmSync(binPath);
    try {
      fs.symlinkSync(outside, binPath);
    } catch (error) {
      t.skip(`当前文件系统不支持符号链接：${error.code ?? error.message}`);
      return;
    }

    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-link' }),
      (error) => {
        assert.equal(error.code, 'logs/raw-not-found');
        assert.equal(String(error.message).includes(directory), false, '错误里不许出现宿主路径');
        return true;
      },
    );
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── 异常口径 ───────────────────────── */

test('异常：raw.bin 被清理/不存在时报 logs/raw-not-found，会话不存在报 session/not-found', async () => {
  const directory = tempDir('raw-missing');
  const archive = makeArchive(directory);
  try {
    await archive.openSession({
      sessionId: 'serial-raw-gone',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = archive.rawPersisterOf('serial-raw-gone');
    persister.append(Buffer.from('WILL-BE-PRUNED'));
    await waitFor(() => persister.stats().persistedBytes === 14, 'raw 落盘');
    await archive.closeSession('serial-raw-gone');
    fs.rmSync(path.join(archive.projectDirectory(PROJECT), 'serial-raw-gone', RAW_BIN_FILE));

    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-gone' }),
      (error) => error.code === 'logs/raw-not-found',
    );
    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-ghost' }),
      (error) => error.code === 'session/not-found',
    );
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('异常：raw.bin 读 IO 错误按 logs/read-failed 透出，不崩宿主', async () => {
  const directory = tempDir('read-fail');
  const writer = makeArchive(directory);
  try {
    await writer.openSession({
      sessionId: 'serial-raw-eio',
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = writer.rawPersisterOf('serial-raw-eio');
    persister.append(Buffer.from('EIO-BYTES'));
    await waitFor(() => persister.stats().persistedBytes === 9, 'raw 落盘');
    await writer.closeSession('serial-raw-eio');
  } finally {
    writer.dispose();
  }

  const reader = makeArchive(directory, { fileSystem: fsWithRawReadFailure() });
  try {
    await assert.rejects(
      () => reader.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-eio' }),
      (error) => error.code === 'logs/read-failed',
    );
  } finally {
    reader.dispose();
    cleanup(directory);
  }
});

/** 造一个已关闭、raw.bin 已落盘的会话；返回 raw.bin 的绝对路径。 */
async function writeClosedRawSession(directory, { sessionId, bytes }) {
  const archive = makeArchive(directory);
  try {
    await archive.openSession({
      sessionId,
      projectKey: PROJECT,
      kind: 'serial',
      createdAt: FIXED_NOW,
    });
    const persister = archive.rawPersisterOf(sessionId);
    assert.notEqual(persister, null, 'raw 写入器必须可用');
    persister.append(Buffer.from(bytes));
    await waitFor(() => persister.stats().persistedBytes === Buffer.byteLength(bytes), 'raw 落盘');
    await archive.closeSession(sessionId);
    return path.join(archive.projectDirectory(PROJECT), sessionId, RAW_BIN_FILE);
  } finally {
    archive.dispose();
  }
}

test('B-1 安全：logs/read-failed 的动作与 MCP 回包都不带宿主绝对路径（lstat/修复/分页读三处）', async () => {
  const directory = tempDir('read-leak');
  const leakedPath = path.join(directory, 'secret-raw.bin');
  const leakyMessage = `EACCES: permission denied, open '${leakedPath}'`;
  try {
    await writeClosedRawSession(directory, { sessionId: 'serial-raw-leak', bytes: 'LEAK-BYTES' });

    const scenarios = [
      { label: 'lstat', fileSystem: fsWithRawLstatFailure(leakyMessage) },
      { label: 'repair', fileSystem: fsWithRawRepairFailure(leakyMessage) },
      { label: 'read', fileSystem: fsWithRawReadFailure(leakyMessage, 'EACCES') },
    ];
    for (const scenario of scenarios) {
      const reader = makeArchive(directory, { fileSystem: scenario.fileSystem });
      try {
        const actionResult = await runSerialRawRead(actionContext({
          session: null,
          archive: reader,
          sessionId: 'serial-raw-leak',
          action: 'serial.raw.read',
        }));
        assert.equal(actionResult.ok, false, `${scenario.label}: 必须报失败`);
        assert.equal(actionResult.error.code, 'logs/read-failed', `${scenario.label}: 错误码保持冻结值`);
        assert.equal(
          actionResult.error.message,
          'Raw byte read failed (EACCES)',
          `${scenario.label}: 只能是固定文案 + errno`,
        );

        const actionJson = JSON.stringify(actionResult);
        assert.equal(actionJson.includes(directory), false, `${scenario.label}: 动作回包不许出现日志根目录`);
        assert.equal(actionJson.includes(leakedPath), false, `${scenario.label}: 动作回包不许出现绝对路径`);

        const mcp = mcpResult(actionResult, 'serial_raw_read');
        assert.equal(mcp.isError, true, `${scenario.label}: MCP 面必须标 isError`);
        const text = mcp.content[0].text;
        assert.equal(text.includes(directory), false, `${scenario.label}: MCP 回包不许出现日志根目录`);
        assert.equal(text.includes(leakedPath), false, `${scenario.label}: MCP 回包不许出现绝对路径`);
      } finally {
        reader.dispose();
      }
    }
  } finally {
    cleanup(directory);
  }
});

test('B-1 安全：真实 EACCES 的 fs 错误同样不进动作与 MCP 回包', async (t) => {
  const directory = tempDir('read-leak-real');
  const archive = makeArchive(directory);
  let binPath;
  try {
    binPath = await writeClosedRawSession(directory, { sessionId: 'serial-raw-leak-real', bytes: 'REAL-EACCES' });
    fs.chmodSync(binPath, 0o000);

    // root / 不强制 POSIX 权限的挂载点读得动 000 文件，此时这条用例没有意义。
    let enforced = false;
    try {
      const probe = await fsp.open(binPath, 'r');
      await probe.close();
    } catch (error) {
      enforced = error.code === 'EACCES' || error.code === 'EPERM';
    }
    if (!enforced) {
      t.skip('当前环境不强制 POSIX 文件权限（可能以 root 运行）');
      return;
    }

    const actionResult = await runSerialRawRead(actionContext({
      session: null,
      archive,
      sessionId: 'serial-raw-leak-real',
      action: 'serial.raw.read',
    }));
    assert.equal(actionResult.ok, false);
    assert.equal(actionResult.error.code, 'logs/read-failed');
    assert.match(actionResult.error.message, /^Raw byte read failed(?: \([A-Z0-9_]+\))?$/);
    const actionJson = JSON.stringify(actionResult);
    assert.equal(actionJson.includes(directory), false, '动作回包不许出现日志根目录');
    assert.equal(actionJson.includes(binPath), false, '动作回包不许出现 raw.bin 绝对路径');

    const mcp = mcpResult(actionResult, 'serial_raw_read');
    assert.equal(mcp.isError, true);
    const text = mcp.content[0].text;
    assert.equal(text.includes(directory), false, 'MCP 回包不许出现日志根目录');
    assert.equal(text.includes(binPath), false, 'MCP 回包不许出现 raw.bin 绝对路径');
  } finally {
    if (binPath !== undefined) {
      try {
        fs.chmodSync(binPath, 0o600);
      } catch {
        // 恢复不了权限只影响清理。
      }
    }
    archive.dispose();
    cleanup(directory);
  }
});

/* ───────────────────────── M3-9 ───────────────────────── */

test('M3-9 失败隔离：raw 打开失败只让 raw 不可用，会话与文本日志照常', async () => {
  const directory = tempDir('open-fail');
  const archive = makeArchive(directory, { fileSystem: fsWithRawOpenFailure() });
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-openfail' });
    assert.equal(fs.existsSync(rawPath(path.join(archive.projectDirectory(PROJECT), 'serial-raw-openfail'))), false);

    transport.emitBytes(Buffer.from('TEXT-OK\n'));
    await waitFor(
      () => session.getPersistenceStats().persistedLines >= 1,
      'raw 打不开时文本日志仍要落盘',
    );
    assert.deepEqual(session.getRawStatus(), { available: false, reason: 'open-failed' });
    assert.equal(session.getState(), 'connected', 'raw 打开失败不许影响会话状态');

    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-openfail' }),
      (error) => error.code === 'logs/raw-unavailable',
    );

    const read = await runSerialRead(actionContext({ session, archive, sessionId: 'serial-raw-openfail' }));
    assert.deepEqual(read.value.raw, { available: false, reason: 'open-failed' }, 'serial_read.raw 必须如实报 open-failed');
    const rawAction = await runSerialRawRead(actionContext({
      session,
      archive,
      sessionId: 'serial-raw-openfail',
      action: 'serial.raw.read',
    }));
    assert.equal(rawAction.ok, false);
    assert.equal(rawAction.error.code, 'logs/raw-unavailable');

    await session.close();
    await archive.closeSession('serial-raw-openfail');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('M3-9 失败隔离：raw 写失败只停 raw，行日志与串口继续工作', async () => {
  const directory = tempDir('write-fail');
  const archive = makeArchive(directory, { fileSystem: fsWithRawWriteFailure() });
  try {
    const { transport, session, writer } = await attachRawSession(archive, { sessionId: 'serial-raw-writefail' });
    transport.emitBytes(Buffer.from('BEFORE-FAIL\n'));

    const persister = archive.rawPersisterOf('serial-raw-writefail');
    await waitFor(() => persister.stats().available === false, 'raw 写失败被捕获', 8000);
    const failed = persister.stats();
    assert.equal(failed.failed.code, 'logs/raw-write-failed');
    assert.equal(failed.persistedBytes, 0);
    assert.ok(failed.lostBytes >= 'BEFORE-FAIL\n'.length, '写失败的批次必须计入 lostBytes');

    // 之后的文本、TX 都不受影响。
    transport.emitBytes(Buffer.from('AFTER-FAIL\n'));
    await session.write('TX-AFTER');
    await writer.flush();
    assert.match(fs.readFileSync(path.join(writer.directory, 'lines.ndjson'), 'utf8'), /BEFORE-FAIL/);
    assert.match(fs.readFileSync(path.join(writer.directory, 'lines.ndjson'), 'utf8'), /AFTER-FAIL/);
    assert.equal(session.getState(), 'connected');
    assert.deepEqual(session.getRawStatus(), { available: false, reason: 'open-failed' });

    await session.close();
    await archive.closeSession('serial-raw-writefail');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('B-2 写失败：IO 窗口内新入队的字节也计入丢失，计数关系自洽', async () => {
  const directory = tempDir('loss-race');
  const gated = fsWithGatedRawWriteFailure();
  const archive = makeArchive(directory, { fileSystem: gated.fileSystem });
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-raw-race' });
    const persister = archive.rawPersisterOf('serial-raw-race');

    // 第一批被 #drainLoop 取走、写 IO 挂起；第二批在这段窗口里入队。
    transport.emitBytes(Buffer.from('AAAA'));
    await gated.started;
    transport.emitBytes(Buffer.from('BBBB'));
    // queuedBytes 是「已接收未落盘」，包含正在写的那批，所以这里是 8 而不是 4。
    assert.equal(persister.stats().queuedBytes, 8, '第二批必须真的在队列里等写');
    gated.release();

    await waitFor(() => persister.stats().available === false, 'raw 写失败被捕获', 8000);
    const failed = persister.stats();
    assert.equal(failed.failed.code, 'logs/raw-write-failed');
    assert.equal(failed.streamBytes, 8, '逻辑流已收到 8B');
    assert.equal(failed.persistedBytes, 0, 'bin 一个字节都没写成');
    assert.equal(failed.lostBytes, 8, '在写批次 4B + IO 窗口入队 4B 都要记丢失');
    assert.equal(failed.lostChunks, 2);
    assert.equal(
      failed.streamBytes,
      failed.persistedBytes + failed.lostBytes,
      '§4.3：streamBytes 必须等于 persistedBytes + lostBytes',
    );
    assert.deepEqual(failed.gaps, [{ streamOffset: 0, bytes: 8 }], 'gaps 必须覆盖 [0, 8)');

    await session.close();
    await archive.closeSession('serial-raw-race');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('raw 未启用：serial_read.raw 报 disabled，readRaw 报 logs/raw-unavailable', async () => {
  const directory = tempDir('disabled');
  const archive = makeArchive(directory, { rawEnabled: false });
  try {
    const { transport, session, writer } = await attachRawSession(archive, { sessionId: 'serial-raw-off' });
    transport.emitBytes(Buffer.from('NO-RAW\n'));
    await waitFor(() => session.getPersistenceStats().persistedLines >= 1, '文本日志落盘');

    assert.deepEqual(session.getRawStatus(), { available: false, reason: 'disabled' });
    assert.equal(archive.rawPersisterOf('serial-raw-off'), null);
    assert.equal(fs.existsSync(rawPath(writer.directory)), false, '开关关掉时不许凭空多出 raw.bin');

    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-raw-off' }),
      (error) => error.code === 'logs/raw-unavailable',
    );

    const read = await runSerialRead(actionContext({ session, archive, sessionId: 'serial-raw-off' }));
    assert.deepEqual(read.value.raw, { available: false, reason: 'disabled' });

    await session.close();
    await archive.closeSession('serial-raw-off');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

/* ─────────────────── 成本优化：serial_read.include / serial_raw_read.mode ─────────────────── */

test('include：缺省 both 与旧回包一致，text 只去 events，events 只去顶层 text', async () => {
  const directory = tempDir('include');
  const archive = makeArchive(directory);
  try {
    const { transport, session } = await attachRawSession(archive, { sessionId: 'serial-include' });
    transport.emitBytes(Buffer.from('L1\nL2\n'));
    await waitFor(() => session.getStats().totalLines === 2, '行缓冲收齐');
    const read = (params) => runSerialRead(actionContext({
      session, archive, sessionId: 'serial-include', params,
    }));

    const base = await read({});
    assert.equal(base.ok, true, JSON.stringify(base.error));
    assert.deepEqual(
      Object.keys(base.value).sort(),
      ['dropped', 'events', 'lineCount', 'nextCursor', 'raw', 'text', 'totalLines'],
      '缺省 include 必须就是旧回包的七个字段',
    );
    assert.equal(base.value.text, 'L1\nL2');
    assert.equal(base.value.events.length, 2);

    const both = await read({ include: 'both' });
    assert.deepEqual(both.value, base.value, 'include:"both" 与缺省逐字段相同');

    const textOnly = await read({ include: 'text' });
    assert.deepEqual(
      Object.keys(textOnly.value).sort(),
      ['dropped', 'lineCount', 'nextCursor', 'raw', 'text', 'totalLines'],
    );
    assert.equal(Object.hasOwn(textOnly.value, 'events'), false, 'text 模式不重复搬 events');
    for (const key of ['text', 'nextCursor', 'lineCount', 'totalLines', 'dropped', 'raw']) {
      assert.deepEqual(textOnly.value[key], base.value[key], `include:"text" 的 ${key} 不许变化`);
    }

    const eventsOnly = await read({ include: 'events' });
    assert.deepEqual(
      Object.keys(eventsOnly.value).sort(),
      ['dropped', 'events', 'lineCount', 'nextCursor', 'raw', 'totalLines'],
    );
    assert.equal(Object.hasOwn(eventsOnly.value, 'text'), false, 'events 模式不重复搬顶层 text');
    assert.deepEqual(eventsOnly.value.events, base.value.events, 'events[].text 仍是一行一条');
    assert.equal(eventsOnly.value.events.map((event) => event.text).join('\n'), 'L1\nL2');

    // 动作层参数表：非法值只给判据（分派器统一包成 session/validation-failed，host-contract 覆盖）。
    assert.equal(ACTION_PARAMS['serial.read'].include({ include: 'none' }), 'include 必须是 text/events/both 之一');
    assert.equal(ACTION_PARAMS['serial.read'].include({ include: 'events' }), null);
    assert.equal(ACTION_PARAMS['serial.read'].include({}), null);

    await session.close();
    await archive.closeSession('serial-include');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('mode：缺省 base64 不回路径；显式 file 回真实存在的会话文件且不含 base64 字节（活跃会话）', async () => {
  const directory = tempDir('mode-active');
  const archive = makeArchive(directory);
  try {
    const { transport, session, writer } = await attachRawSession(archive, { sessionId: 'serial-mode-active' });
    const payload = Buffer.from('ACTIVE-RAW\n');
    transport.emitBytes(payload);
    const persister = archive.rawPersisterOf('serial-mode-active');
    await waitFor(() => persister.stats().persistedBytes === payload.length, 'raw 落盘');
    const read = (params) => runSerialRawRead(actionContext({
      session, archive, sessionId: 'serial-mode-active', action: 'serial.raw.read', params,
    }));

    const base = await read({});
    assert.deepEqual(
      Object.keys(base.value).sort(),
      ['byteLength', 'byteOffset', 'bytes', 'eof', 'fileRef', 'gaps', 'lostBytes', 'lostChunks',
        'nextOffset', 'persistedBytes', 'sessionId', 'streamBytes'],
      '缺省 mode 仍是冻结的 base64 页',
    );
    assert.equal(Object.hasOwn(base.value, 'paths'), false);
    assert.equal(Object.hasOwn(base.value, 'mode'), false);
    assert.equal(JSON.stringify(base.value).includes(directory), false, '缺省回包绝不带宿主路径');

    const explicit = await read({ mode: 'base64' });
    assert.deepEqual(explicit.value, base.value, '显式 mode:"base64" 与缺省逐字段相同');

    const file = await read({ mode: 'file' });
    assert.equal(file.ok, true, JSON.stringify(file.error));
    assert.deepEqual(
      Object.keys(file.value).sort(),
      ['fileRef', 'gaps', 'lostBytes', 'lostChunks', 'mode', 'paths', 'persistedBytes', 'sessionId', 'streamBytes'],
      'file 模式只回路径与同一份计数',
    );
    assert.equal(file.value.mode, 'file');
    assert.equal(Object.hasOwn(file.value, 'bytes'), false, 'file 模式不搬 base64');
    assert.equal(JSON.stringify(file.value).includes(payload.toString('base64')), false, 'file 回包不含 base64 字节');
    assert.deepEqual(file.value.paths, {
      rawBin: path.join(writer.directory, RAW_BIN_FILE),
      rawIndex: path.join(writer.directory, RAW_INDEX_FILE),
      rawMeta: path.join(writer.directory, RAW_META_FILE),
    });
    for (const [name, filePath] of Object.entries(file.value.paths)) {
      assert.equal(path.isAbsolute(filePath), true, `${name} 必须是宿主绝对路径`);
      assert.equal(path.dirname(filePath), writer.directory, `${name} 必须在会话日志目录下`);
      assert.equal(fs.statSync(filePath).isFile(), true, `${name} 必须是已落盘的真实文件`);
    }
    // 计数与 base64 页同一口径（同一次请求族的同一份 stats）。
    for (const key of ['fileRef', 'streamBytes', 'persistedBytes', 'lostBytes', 'lostChunks', 'gaps']) {
      assert.deepEqual(file.value[key], base.value[key], `file 模式的 ${key} 必须与 base64 页一致`);
    }
    // MCP 面原样投影：路径只出现在显式 file 的成功回包里。
    const fileMcp = JSON.parse(mcpResult(file, 'serial_raw_read').content[0].text);
    assert.deepEqual(fileMcp.paths, file.value.paths);
    assert.equal(
      JSON.stringify(JSON.parse(mcpResult(base, 'serial_raw_read').content[0].text)).includes(directory),
      false,
      'MCP 的 base64 回包同样不带宿主路径',
    );

    assert.equal(ACTION_PARAMS['serial.raw.read'].mode({ mode: 'paths' }), 'mode 必须是 base64/file 之一');
    assert.equal(ACTION_PARAMS['serial.raw.read'].mode({ mode: 'file' }), null);
    assert.equal(ACTION_PARAMS['serial.raw.read'].mode({}), null);

    await session.close();
    await archive.closeSession('serial-mode-active');
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});

test('mode:file 对已关闭会话同样回真实文件；缺省 base64 仍无路径', async () => {
  const directory = tempDir('mode-closed');
  const binPath = await writeClosedRawSession(directory, { sessionId: 'serial-mode-closed', bytes: 'CLOSED-RAW' });
  const sessionDir = path.dirname(binPath);
  const archive = makeArchive(directory);
  try {
    const read = (params) => runSerialRawRead(actionContext({
      session: null, archive, sessionId: 'serial-mode-closed', action: 'serial.raw.read', params,
    }));

    const base = await read({});
    assert.equal(base.ok, true, JSON.stringify(base.error));
    assert.equal(Buffer.from(base.value.bytes, 'base64').toString('utf8'), 'CLOSED-RAW');
    assert.equal(Object.hasOwn(base.value, 'paths'), false);
    assert.equal(JSON.stringify(base.value).includes(sessionDir), false, 'base64 回包不带会话目录');

    const file = await read({ mode: 'file' });
    assert.equal(file.ok, true, JSON.stringify(file.error));
    assert.equal(file.value.mode, 'file');
    assert.equal(Object.hasOwn(file.value, 'bytes'), false, 'file 模式不搬 base64');
    assert.equal(file.value.paths.rawBin, binPath);
    for (const [name, filePath] of Object.entries(file.value.paths)) {
      assert.equal(path.dirname(filePath), sessionDir, `${name} 必须在已关闭会话目录下`);
      assert.equal(fs.statSync(filePath).isFile(), true, `${name} 必须是真实存在的文件`);
    }
    assert.equal(file.value.streamBytes, Buffer.byteLength('CLOSED-RAW'));
    assert.equal(file.value.persistedBytes, file.value.streamBytes);
    assert.equal(file.value.lostBytes, 0);
    assert.equal(file.value.lostChunks, 0);
    assert.deepEqual(file.value.gaps, []);

    // 归档层自己也判 mode：非法值同样是 session/validation-failed，不落到 base64 分支。
    await assert.rejects(
      () => archive.readRaw({ projectKey: PROJECT, sessionId: 'serial-mode-closed', mode: 'paths' }),
      (error) => error.code === 'session/validation-failed' && /mode/.test(error.message),
    );
  } finally {
    archive.dispose();
    cleanup(directory);
  }
});
