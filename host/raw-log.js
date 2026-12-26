/**
 * 原始 RX 字节落盘（MCP v3 §4）。
 *
 * 与 `lines.ndjson` 完全独立的一条管线：`SerialSession.#handleData` 同步入队，异步
 * 批量写 `raw.bin`，每批写一条 `raw.index.ndjson`。这里不认识串口、不认识项目，
 * 只认一个会话目录；目录分配、租约、清理仍由 `SerialLogArchive` 负责。
 *
 * 文件格式是冻结契约（§4.2）：
 *
 * ```
 * raw.bin         只追加 RX 原始字节（未解码/未换行/未截断），fileOffset 从 0 递增
 * raw.index.ndjson 一行一批 {"t":ms,"o":逻辑流偏移,"f":文件偏移,"l":字节数}
 * raw.meta.json   {version:1, sessionId, enabled, streamBytes, persistedBytes,
 *                  lostBytes, lostChunks, gaps, truncated?, repairedBytes?,
 *                  createdAt, updatedAt, closedAt?}
 * ```
 *
 * 两套偏移必须分清：`streamOffset` 是逻辑 RX 流（含丢失字节），`fileOffset` 是
 * `raw.bin` 里的位置。无丢失时两者相等；丢失时只能靠索引把逻辑区间映射到文件区间。
 */

import { join } from 'node:path';
import * as nodeFs from 'node:fs/promises';
import { createHash } from 'node:crypto';

export const RAW_BIN_FILE = 'raw.bin';
export const RAW_INDEX_FILE = 'raw.index.ndjson';
export const RAW_META_FILE = 'raw.meta.json';

/** owner 决定：每会话 256 MiB；项目总容量仍与文本日志共用 2 GiB。 */
export const DEFAULT_RAW_MAX_BYTES_PER_SESSION = 256 * 1024 * 1024;

/** raw 写队列的硬上限：8 MiB。装不下时整块明确拒收并记入 lostBytes/gaps，不暂停串口读。 */
export const RAW_QUEUE_MAX_BYTES = 8 * 1024 * 1024;

/** 单次 `serial_raw_read` 的默认/最大块；base64 后仍受 MCP 报文大小约束。 */
export const DEFAULT_RAW_READ_BYTES = 64 * 1024;
export const MAX_RAW_READ_BYTES = 1024 * 1024;

/** 最近 raw 字节的有界证据环：只用于给刚产生的日志行计算 raw evidenceRef 摘要，不改变落盘。 */
export const RAW_EVIDENCE_RING_MAX_BYTES = 4 * 1024 * 1024;
export const EMPTY_RAW_SHA256 = createHash('sha256').update(Buffer.alloc(0)).digest('hex');

/** 统一摘要函数：raw 字节证据与归档索引共用。 */
export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

const LOG_DIRECTORY_MODE = 0o700;
const LOG_FILE_MODE = 0o600;

/**
 * 解析 raw 开关与每会话上限。
 *
 * 默认开启是 owner 的裁定；`DSH_SERIAL_RAW_ENABLED` 只认 `1`/`0`，别的值不静默，
 * 打一条告警后按默认（开）处理。上限非法时同样告警并回默认 256 MiB。
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ enabled: boolean, maxBytesPerSession: number, warnings: string[] }}
 */
export function resolveRawLogSettings(env = process.env) {
  const warnings = [];
  const rawEnabled = typeof env?.DSH_SERIAL_RAW_ENABLED === 'string'
    ? env.DSH_SERIAL_RAW_ENABLED.trim()
    : '';
  let enabled = true;
  if (rawEnabled !== '') {
    if (rawEnabled === '0') enabled = false;
    else if (rawEnabled !== '1') {
      warnings.push(`DSH_SERIAL_RAW_ENABLED=${rawEnabled} 不是 1/0，已按默认值 1（开启）处理`);
    }
  }

  const rawCap = typeof env?.DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION === 'string'
    ? env.DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION.trim()
    : '';
  let maxBytesPerSession = DEFAULT_RAW_MAX_BYTES_PER_SESSION;
  if (rawCap !== '') {
    const parsed = Number(rawCap);
    if (Number.isSafeInteger(parsed) && parsed >= 1) maxBytesPerSession = parsed;
    else {
      warnings.push(
        `DSH_SERIAL_RAW_MAX_BYTES_PER_SESSION=${rawCap} 不是正整数，已按默认值 ${DEFAULT_RAW_MAX_BYTES_PER_SESSION} 处理`,
      );
    }
  }

  return { enabled, maxBytesPerSession, warnings };
}

/** 原始字节 writer。所有 fs 原语可注入，打开/写失败只影响 raw 自身。 */
export class RawLogWriter {
  #fs;
  #directory;
  #sessionId;
  #maxBytes;
  #maxQueueBytes;
  #fsyncIntervalMs;
  #now;
  #createdAt;
  #binHandle = null;
  #indexHandle = null;
  #queue = [];
  #queuedBytes = 0;
  #draining = false;
  #drainPromise = null;
  #fsyncTimer = null;
  #dirty = false;
  #closed = false;
  #failed = null;
  #fileOffset = 0;
  #streamOffset = 0;
  #lostBytes = 0;
  #lostChunks = 0;
  #gaps = [];
  #truncated = false;
  #repairedBytes = 0;
  #metaChain = Promise.resolve();
  #closedAt = null;
  #evidenceRing = [];
  #evidenceRingBytes = 0;
  #evidenceRingMaxBytes;

  /**
   * @param {{
   *   directory: string,
   *   sessionId: string,
   *   fileSystem?: object,
   *   maxBytes?: number,
   *   maxQueueBytes?: number,
   *   fsyncIntervalMs?: number,
   *   evidenceRingMaxBytes?: number,
   *   now?: () => number,
   * }} options
   */
  constructor({
    directory,
    sessionId,
    fileSystem = nodeFs,
    maxBytes = DEFAULT_RAW_MAX_BYTES_PER_SESSION,
    maxQueueBytes = RAW_QUEUE_MAX_BYTES,
    fsyncIntervalMs = 1000,
    evidenceRingMaxBytes = RAW_EVIDENCE_RING_MAX_BYTES,
    now = Date.now,
  } = {}) {
    if (typeof directory !== 'string' || directory.trim() === '') {
      throw new TypeError('RawLogWriter requires a session directory');
    }
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new TypeError('RawLogWriter requires a sessionId');
    }
    this.#directory = directory;
    this.#sessionId = sessionId;
    this.#fs = fileSystem;
    this.#maxBytes = Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : DEFAULT_RAW_MAX_BYTES_PER_SESSION;
    this.#maxQueueBytes = Number.isSafeInteger(maxQueueBytes) && maxQueueBytes >= 1024
      ? maxQueueBytes
      : RAW_QUEUE_MAX_BYTES;
    this.#fsyncIntervalMs = Number.isInteger(fsyncIntervalMs) && fsyncIntervalMs >= 200 && fsyncIntervalMs <= 5000
      ? fsyncIntervalMs
      : 1000;
    this.#now = typeof now === 'function' ? now : Date.now;
    this.#evidenceRingMaxBytes = Number.isSafeInteger(evidenceRingMaxBytes) && evidenceRingMaxBytes >= 1024
      ? evidenceRingMaxBytes
      : RAW_EVIDENCE_RING_MAX_BYTES;
    this.#createdAt = this.#now();
  }

  get directory() {
    return this.#directory;
  }

  get fileRef() {
    return `raw://${this.#sessionId}/raw.bin`;
  }

  /**
   * 打开并修复已有文件。失败**不抛**：raw 不可用只回 `available:false`，会话照开。
   */
  async open() {
    if (this.#binHandle !== null) return this;
    try {
      await this.#fs.mkdir(this.#directory, { recursive: true, mode: LOG_DIRECTORY_MODE });
      await this.#chmod(this.#directory, LOG_DIRECTORY_MODE);
      const repaired = await repairRawFiles({
        fileSystem: this.#fs,
        directory: this.#directory,
        sessionId: this.#sessionId,
        now: this.#now,
      });
      if (repaired !== null) this.#applyRepair(repaired);
      const binPath = join(this.#directory, RAW_BIN_FILE);
      try {
        this.#binHandle = await this.#fs.open(binPath, 'r+', LOG_FILE_MODE);
      } catch (error) {
        if (!isMissing(error)) throw error;
        this.#binHandle = await this.#fs.open(binPath, 'w+', LOG_FILE_MODE);
      }
      await this.#chmod(binPath, LOG_FILE_MODE);
      const indexPath = join(this.#directory, RAW_INDEX_FILE);
      this.#indexHandle = await this.#fs.open(indexPath, 'a', LOG_FILE_MODE);
      await this.#chmod(indexPath, LOG_FILE_MODE);
      await this.#writeMeta(null);
      return this;
    } catch (error) {
      this.#failed = { code: 'logs/raw-open-failed', message: errorMessage(error) };
      await this.#closeHandles();
      return this;
    }
  }

  /**
   * 同步入队；**绝不抛、绝不阻塞串口读**（§4.5）。
   *
   * 每个 chunk 先推进逻辑流偏移（含随后丢失的字节），再尝试持久化；越过每会话上限
   * 时只写放得下的前缀，余下记 gap 并按块计数，`truncated` 从此为 true。
   */
  append(chunk) {
    if (chunk === null || chunk === undefined) return;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buffer.length === 0) return;
    const start = this.#streamOffset;
    this.#streamOffset += buffer.length;
    if (this.#closed || this.#failed !== null || this.#binHandle === null) {
      this.#recordLoss(start, buffer.length);
      return;
    }
    if (this.#truncated) {
      this.#recordLoss(start, buffer.length);
      return;
    }

    let accepted = buffer.length;
    if (this.#fileOffset + this.#queuedBytes + accepted > this.#maxBytes) {
      const room = Math.max(0, this.#maxBytes - (this.#fileOffset + this.#queuedBytes));
      accepted = room;
      this.#truncated = true;
      this.#queueMeta();
    }
    if (accepted > 0) {
      if (this.#queuedBytes + accepted > this.#maxQueueBytes) {
        // 硬上限：整块丢，内存不许无限涨。丢的是真正收到的字节；置 0 后由下面的
        // 统一收尾一次性记 gap，避免和「上限截断」各记一遍造成重复计数。
        accepted = 0;
      } else {
        const acceptedBuffer = accepted === buffer.length ? buffer : buffer.subarray(0, accepted);
        this.#queue.push({
          buffer: acceptedBuffer,
          streamOffset: start,
          hostTime: this.#now(),
        });
        this.#rememberEvidence(start, acceptedBuffer);
        this.#queuedBytes += accepted;
        this.#dirty = true;
        this.#scheduleDrain();
        this.#scheduleFsync();
      }
    }
    if (accepted < buffer.length) this.#recordLoss(start + accepted, buffer.length - accepted);
  }

  /**
   * 排空并 fsync（有界等待由归档的 close 兜底；这里只等写循环）。
   */
  async flush() {
    for (;;) {
      const running = this.#drainPromise;
      if (running !== null) {
        await running;
        continue;
      }
      if (this.#queue.length === 0) break;
      this.#scheduleDrain();
    }
    await this.#syncNow();
  }

  /** 排空、fsync、写 closedAt、关句柄；raw 失败只回 stats，不往外抛。 */
  async close() {
    if (this.#closed) return this.stats();
    await this.flush().catch(() => {});
    this.#clearFsyncTimer();
    this.#closedAt = this.#now();
    this.#closed = true;
    await this.#writeMeta(this.#closedAt);
    await this.#closeHandles();
    return this.stats();
  }

  /** 插件卸载：不等落盘，清空待写队列并关句柄。 */
  dispose() {
    this.#clearFsyncTimer();
    this.#closed = true;
    this.#queue = [];
    this.#queuedBytes = 0;
    const bin = this.#binHandle;
    const index = this.#indexHandle;
    this.#binHandle = null;
    this.#indexHandle = null;
    for (const handle of [bin, index]) {
      if (handle !== null) void Promise.resolve(handle.close()).catch(() => {});
    }
  }

  /** 契约摘要的来源：计数一律现算，不读磁盘（活跃会话读已持久化部分即可）。 */
  stats() {
    const available = this.#failed === null && !this.#closed;
    return {
      available,
      reason: available ? null : 'open-failed',
      fileRef: this.fileRef,
      streamBytes: this.#streamOffset,
      persistedBytes: this.#fileOffset,
      lostBytes: this.#lostBytes,
      lostChunks: this.#lostChunks,
      gaps: this.#gaps.map((gap) => ({ streamOffset: gap.streamOffset, bytes: gap.bytes })),
      truncated: this.#truncated,
      repairedBytes: this.#repairedBytes,
      queuedBytes: this.#queuedBytes,
      maxQueuedBytes: this.#maxQueueBytes,
      closed: this.#closed,
      failed: this.#failed === null ? null : { ...this.#failed },
    };
  }

  /** 读取活跃会话的持久化字节（不强制 flush；调用方保证 offset/length 不越过持久化末端）。 */
  async readRange(byteOffset, maxBytes) {
    return readRawRange({
      fileSystem: this.#fs,
      directory: this.#directory,
      byteOffset,
      maxBytes,
    });
  }

  /**
   * 最近已接收 raw 字节的只读证据查询（同步）：返回逻辑流偏移、长度与 sha256。
   * 区间跨越丢失段或已滑出有界环时返回 null —— 宁可无证据也不给错的摘要。
   */
  evidenceAt(streamOffset, length) {
    if (!Number.isSafeInteger(streamOffset) || streamOffset < 0) return null;
    if (!Number.isSafeInteger(length) || length < 0) return null;
    if (length === 0) {
      return { byteOffset: streamOffset, length: 0, sha256: EMPTY_RAW_SHA256 };
    }
    const end = streamOffset + length;
    const collected = [];
    let cursor = streamOffset;
    let total = 0;
    for (const entry of this.#evidenceRing) {
      const entryStart = entry.streamOffset;
      const entryEnd = entryStart + entry.buffer.length;
      if (entryEnd <= cursor) continue;
      if (cursor >= end) break;
      if (entryStart > cursor) break; // 中间有丢失/缺口，无法连成完整区间
      const sliceStart = cursor - entryStart;
      const sliceEnd = Math.min(entry.buffer.length, end - entryStart);
      const slice = entry.buffer.subarray(sliceStart, sliceEnd);
      collected.push(slice);
      total += slice.length;
      cursor = entryStart + sliceEnd;
      if (cursor >= end) break;
    }
    if (cursor < end || total !== length) return null;
    const joined = collected.length === 1 ? collected[0] : Buffer.concat(collected, length);
    return { byteOffset: streamOffset, length, sha256: sha256Hex(joined) };
  }

  #rememberEvidence(streamOffset, buffer) {
    this.#evidenceRing.push({ streamOffset, buffer });
    this.#evidenceRingBytes += buffer.length;
    while (this.#evidenceRingBytes > this.#evidenceRingMaxBytes && this.#evidenceRing.length > 1) {
      const dropped = this.#evidenceRing.shift();
      this.#evidenceRingBytes -= dropped.buffer.length;
    }
  }

  #applyRepair(repaired) {
    this.#fileOffset = repaired.persistedBytes;
    this.#streamOffset = repaired.streamBytes;
    this.#lostBytes = repaired.lostBytes;
    this.#lostChunks = repaired.lostChunks;
    this.#gaps = repaired.gaps;
    this.#truncated = repaired.truncated;
    this.#repairedBytes = repaired.repairedBytes;
    this.#createdAt = repaired.createdAt;
  }

  #recordLoss(offset, bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const count = Math.round(bytes);
    this.#lostBytes += count;
    this.#lostChunks += 1;
    const last = this.#gaps[this.#gaps.length - 1];
    if (last !== undefined && offset <= last.streamOffset + last.bytes) {
      const end = Math.max(last.streamOffset + last.bytes, offset + count);
      last.bytes = end - last.streamOffset;
    } else {
      this.#gaps.push({ streamOffset: offset, bytes: count });
    }
    this.#queueMeta();
  }

  #scheduleDrain() {
    if (this.#drainPromise !== null || this.#closed) return;
    if (this.#queue.length === 0) return;
    this.#drainPromise = this.#drainLoop().finally(() => {
      this.#drainPromise = null;
      if (!this.#closed && this.#queue.length > 0) this.#scheduleDrain();
    });
  }

  async #drainLoop() {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#queue.length > 0 && this.#failed === null && this.#binHandle !== null) {
        const batch = this.#queue;
        this.#queue = [];
        const first = batch[0];
        const data = Buffer.concat(batch.map((item) => item.buffer));
        try {
          await writeAll(this.#binHandle, data, this.#fileOffset);
          const record = {
            t: first.hostTime,
            o: first.streamOffset,
            f: this.#fileOffset,
            l: data.length,
          };
          await writeAll(this.#indexHandle, Buffer.from(`${JSON.stringify(record)}\n`, 'utf8'));
          this.#fileOffset += data.length;
          this.#queuedBytes = Math.max(0, this.#queuedBytes - data.length);
          this.#dirty = true;
        } catch (error) {
          // 已写进 bin 但索引没写成的尾巴，下次修复会按未索引尾部截掉，不会错位读。
          this.#fail(error, batch);
          break;
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  #fail(error, pendingBatch) {
    if (this.#failed !== null) return;
    this.#failed = { code: 'logs/raw-write-failed', message: errorMessage(error) };
    // 失败后不可能再落盘：正在写的那批与 IO 窗口里新入队的块都要记丢失，
    // 否则 streamBytes ≠ persistedBytes + lostBytes（§4.3/§6.3）。
    // 两者不相交（`#drainLoop` 取批时已把队列摘空），不会重复计数。
    for (const item of pendingBatch ?? []) this.#recordLoss(item.streamOffset, item.buffer.length);
    const queued = this.#queue;
    this.#queue = [];
    this.#queuedBytes = 0;
    for (const item of queued) this.#recordLoss(item.streamOffset, item.buffer.length);
    this.#queueMeta();
  }

  #scheduleFsync() {
    if (this.#fsyncTimer !== null || this.#closed || this.#failed !== null) return;
    if (!this.#dirty) return;
    const timer = setTimeout(() => {
      this.#fsyncTimer = null;
      if (this.#draining || this.#queue.length > 0) {
        this.#scheduleFsync();
        return;
      }
      void this.#syncNow();
    }, this.#fsyncIntervalMs);
    timer.unref?.();
    this.#fsyncTimer = timer;
  }

  #clearFsyncTimer() {
    if (this.#fsyncTimer !== null) {
      clearTimeout(this.#fsyncTimer);
      this.#fsyncTimer = null;
    }
  }

  async #syncNow() {
    if (this.#failed !== null || !this.#dirty) {
      if (this.#failed === null) await this.#writeMeta(this.#closedAt);
      return;
    }
    const bin = this.#binHandle;
    const index = this.#indexHandle;
    this.#dirty = false;
    try {
      if (bin !== null) await bin.sync();
      if (index !== null) await index.sync();
    } catch (error) {
      this.#dirty = true;
      this.#fail(error, []);
      return;
    }
    await this.#writeMeta(this.#closedAt);
  }

  #queueMeta() {
    void this.#writeMeta(this.#closedAt);
  }

  /** meta 写入串行化：同一时刻只允许一个临时文件，避免两次 rename 互相踩。 */
  #writeMeta(closedAt) {
    const value = {
      version: 1,
      sessionId: this.#sessionId,
      enabled: true,
      streamBytes: this.#streamOffset,
      persistedBytes: this.#fileOffset,
      lostBytes: this.#lostBytes,
      lostChunks: this.#lostChunks,
      gaps: this.#gaps.map((gap) => ({ streamOffset: gap.streamOffset, bytes: gap.bytes })),
      createdAt: this.#createdAt,
      updatedAt: this.#now(),
    };
    if (this.#truncated) value.truncated = true;
    if (this.#repairedBytes > 0) value.repairedBytes = this.#repairedBytes;
    if (closedAt !== null && closedAt !== undefined) value.closedAt = closedAt;
    const body = `${JSON.stringify(value)}\n`;
    this.#metaChain = this.#metaChain
      .then(async () => {
        const target = join(this.#directory, RAW_META_FILE);
        const temporary = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
        try {
          await this.#fs.writeFile(temporary, body, { encoding: 'utf8', mode: LOG_FILE_MODE });
          await this.#fs.rename(temporary, target);
          await this.#chmod(target, LOG_FILE_MODE);
        } catch {
          // meta 只是诊断/统计；写不出来不让 bin/index 的可用性跟着降级。
          if (typeof this.#fs.rm === 'function') {
            try {
              await this.#fs.rm(temporary, { force: true });
            } catch {
              // 临时文件交系统清理。
            }
          }
        }
      })
      .catch(() => {});
    return this.#metaChain;
  }

  async #closeHandles() {
    const bin = this.#binHandle;
    const index = this.#indexHandle;
    this.#binHandle = null;
    this.#indexHandle = null;
    for (const handle of [bin, index]) {
      if (handle === null) continue;
      try {
        await handle.close();
      } catch {
        // 关句柄失败不影响已写入的数据；下一次修复仍以文件内容为准。
      }
    }
  }

  async #chmod(path, mode) {
    try {
      await this.#fs.chmod(path, mode);
    } catch {
      // Windows 用 ACL 继承，没有 POSIX mode。
    }
  }
}

/**
 * 崩溃修复（§4.2）：坏索引行截断、索引与 bin 对齐、重算计数。
 *
 * 只对**没有活跃 writer** 的目录调用：截断未索引尾部会把活跃写入的进行中批次
 * 当成崩溃残片丢掉。
 *
 * @returns {Promise<null | object>} `raw.bin` 不存在时返回 null
 */
export async function repairRawFiles({ fileSystem = nodeFs, directory, sessionId, now = Date.now } = {}) {
  const binPath = join(directory, RAW_BIN_FILE);
  let binStat;
  try {
    binStat = await fileSystem.stat(binPath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const binSize = Number.isFinite(binStat?.size) ? binStat.size : 0;
  const indexPath = join(directory, RAW_INDEX_FILE);
  let indexText = '';
  try {
    const content = await fileSystem.readFile(indexPath, 'utf8');
    indexText = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const meta = await readRawMetaFile(fileSystem, directory);
  const parsed = parseRawIndex(indexText, binSize);

  // 索引先截，bin 后截：即使两步之间崩溃，下次仍能按「索引未覆盖的尾部」重做。
  let indexTrimmed = false;
  try {
    const stat = await fileSystem.stat(indexPath);
    if (Number.isFinite(stat?.size) && stat.size > parsed.validBytes) {
      await fileSystem.truncate(indexPath, parsed.validBytes);
      indexTrimmed = true;
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  let repairedBytes = 0;
  if (binSize > parsed.persistedBytes) {
    repairedBytes = binSize - parsed.persistedBytes;
    await fileSystem.truncate(binPath, parsed.persistedBytes);
  }

  const derivedGaps = gapsFromIndex(parsed.records);
  const gaps = mergeGaps(meta?.gaps, derivedGaps);
  const gapBytes = gaps.reduce((sum, gap) => sum + gap.bytes, 0);
  const metaLost = Number.isFinite(meta?.lostBytes) && meta.lostBytes > 0 ? Math.round(meta.lostBytes) : 0;
  const metaChunks = Number.isInteger(meta?.lostChunks) && meta.lostChunks > 0 ? meta.lostChunks : 0;
  const streamBytes = Math.max(parsed.streamBytes, Number.isFinite(meta?.streamBytes) ? meta.streamBytes : 0);
  const createdAt = Number.isFinite(meta?.createdAt)
    ? meta.createdAt
    : (Number.isFinite(binStat?.birthtimeMs) ? Math.floor(binStat.birthtimeMs) : now());
  const repaired = {
    sessionId,
    persistedBytes: parsed.persistedBytes,
    streamBytes,
    lostBytes: Math.max(metaLost, gapBytes),
    lostChunks: Math.max(metaChunks, gaps.length),
    gaps,
    truncated: meta?.truncated === true,
    repairedBytes: (Number.isFinite(meta?.repairedBytes) && meta.repairedBytes > 0 ? meta.repairedBytes : 0) + repairedBytes,
    createdAt,
    closedAt: Number.isFinite(meta?.closedAt) ? meta.closedAt : null,
    changed: indexTrimmed || repairedBytes > 0 || meta === null
      || (Number.isFinite(meta?.persistedBytes) && meta.persistedBytes !== parsed.persistedBytes),
  };

  if (repaired.changed) {
    const value = {
      version: 1,
      sessionId,
      enabled: true,
      streamBytes: repaired.streamBytes,
      persistedBytes: repaired.persistedBytes,
      lostBytes: repaired.lostBytes,
      lostChunks: repaired.lostChunks,
      gaps: repaired.gaps.map((gap) => ({ streamOffset: gap.streamOffset, bytes: gap.bytes })),
      createdAt: repaired.createdAt,
      updatedAt: now(),
    };
    if (repaired.truncated) value.truncated = true;
    if (repaired.repairedBytes > 0) value.repairedBytes = repaired.repairedBytes;
    if (repaired.closedAt !== null) value.closedAt = repaired.closedAt;
    try {
      await writeMetaAtomic(fileSystem, directory, value);
    } catch {
      // 修好的内存视图仍可读；meta 写不出去只影响诊断一致性，下次再修。
    }
  }
  return repaired;
}

/**
 * 只读检查 raw 文件（回放/证据解析路径）：与 repairRawFiles 同一套解析规则，
 * 但**绝不截断、绝不补写 meta**；文件与 meta 原样不变。
 */
export async function inspectRawFiles({ fileSystem = nodeFs, directory, sessionId, now = Date.now } = {}) {
  const binPath = join(directory, RAW_BIN_FILE);
  let binStat;
  try {
    binStat = await fileSystem.stat(binPath);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  const binSize = Number.isFinite(binStat?.size) ? binStat.size : 0;
  let indexText = '';
  try {
    const content = await fileSystem.readFile(join(directory, RAW_INDEX_FILE), 'utf8');
    indexText = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  const meta = await readRawMetaFile(fileSystem, directory);
  const parsed = parseRawIndex(indexText, binSize);
  const derivedGaps = gapsFromIndex(parsed.records);
  const gaps = mergeGaps(meta?.gaps, derivedGaps);
  const gapBytes = gaps.reduce((sum, gap) => sum + gap.bytes, 0);
  const metaLost = Number.isFinite(meta?.lostBytes) && meta.lostBytes > 0 ? Math.round(meta.lostBytes) : 0;
  const metaChunks = Number.isInteger(meta?.lostChunks) && meta.lostChunks > 0 ? meta.lostChunks : 0;
  const streamBytes = Math.max(parsed.streamBytes, Number.isFinite(meta?.streamBytes) ? meta.streamBytes : 0);
  const createdAt = Number.isFinite(meta?.createdAt)
    ? meta.createdAt
    : (Number.isFinite(binStat?.birthtimeMs) ? Math.floor(binStat.birthtimeMs) : now());
  const unindexedTailBytes = Math.max(0, binSize - parsed.persistedBytes);
  return {
    sessionId,
    persistedBytes: parsed.persistedBytes,
    streamBytes,
    lostBytes: Math.max(metaLost, gapBytes),
    lostChunks: Math.max(metaChunks, gaps.length),
    gaps,
    truncated: meta?.truncated === true,
    repairedBytes: (Number.isFinite(meta?.repairedBytes) && meta.repairedBytes > 0 ? meta.repairedBytes : 0) + unindexedTailBytes,
    createdAt,
    closedAt: Number.isFinite(meta?.closedAt) ? meta.closedAt : null,
    unindexedTailBytes,
    records: parsed.records,
  };
}

/** 读 `raw.meta.json`；不存在/坏 JSON 都回 null（调用方按「无 meta」重建）。 */
export async function readRawMetaFile(fileSystem, directory) {
  try {
    const content = await fileSystem.readFile(join(directory, RAW_META_FILE), 'utf8');
    const text = Buffer.isBuffer(content) ? content.toString('utf8') : String(content);
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** 按文件偏移读一段：只读请求的长度，不把整个 raw.bin 拉进内存（§4.5）。 */
export async function readRawRange({ fileSystem = nodeFs, directory, byteOffset, maxBytes }) {
  const handle = await fileSystem.open(join(directory, RAW_BIN_FILE), 'r');
  try {
    const length = Math.max(0, Math.floor(maxBytes));
    if (length === 0) return Buffer.alloc(0);
    const buffer = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, byteOffset + filled);
      if (!Number.isFinite(bytesRead) || bytesRead <= 0) break;
      filled += bytesRead;
    }
    return buffer.subarray(0, filled);
  } finally {
    try {
      await handle.close();
    } catch {
      // 读句柄关不掉不影响已读到的字节。
    }
  }
}

/**
 * 解析索引：只接受「连续、且每条 f+l <= binSize」的前缀。
 *
 * 末尾半行、坏 JSON、偏移错位、越过 bin 末端，都在第一条坏记录处截断——宁可
 * 少认一条，也不让后面的记录错位读出别人的字节。
 */
function parseRawIndex(text, binSize) {
  const records = [];
  let position = 0;
  let validBytes = 0;
  let expectedFile = 0;
  let streamEnd = 0;
  while (position < text.length) {
    const newline = text.indexOf('\n', position);
    if (newline === -1) break;
    const line = text.slice(position, newline);
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      break;
    }
    if (record === null || typeof record !== 'object' || Array.isArray(record)) break;
    const { t, o, f, l } = record;
    const valid = Number.isFinite(t)
      && Number.isSafeInteger(o) && o >= 0
      && Number.isSafeInteger(f) && f === expectedFile
      && Number.isSafeInteger(l) && l > 0
      && o >= streamEnd
      && f + l <= binSize;
    if (!valid) break;
    records.push({ t, o, f, l });
    expectedFile += l;
    streamEnd = o + l;
    position = newline + 1;
    validBytes += lineBytes;
  }
  return { records, persistedBytes: expectedFile, streamBytes: streamEnd, validBytes };
}

/** 索引里相邻记录的逻辑流跳跃 = 已知丢失区间。 */
function gapsFromIndex(records) {
  const gaps = [];
  let end = 0;
  for (const record of records) {
    if (record.o > end) gaps.push({ streamOffset: end, bytes: record.o - end });
    end = record.o + record.l;
  }
  return gaps;
}

/** 合并 meta 与索引推导出的 gap：按逻辑流排序，重叠/相邻的并成一段。 */
function mergeGaps(left, right) {
  const all = [];
  for (const gap of Array.isArray(left) ? left : []) {
    if (Number.isSafeInteger(gap?.streamOffset) && gap.streamOffset >= 0
      && Number.isSafeInteger(gap?.bytes) && gap.bytes > 0) {
      all.push({ streamOffset: gap.streamOffset, bytes: gap.bytes });
    }
  }
  all.push(...right);
  all.sort((a, b) => a.streamOffset - b.streamOffset);
  const merged = [];
  for (const gap of all) {
    const last = merged[merged.length - 1];
    if (last !== undefined && gap.streamOffset <= last.streamOffset + last.bytes) {
      last.bytes = Math.max(last.bytes, gap.streamOffset + gap.bytes - last.streamOffset);
    } else {
      merged.push({ ...gap });
    }
  }
  return merged;
}

async function writeMetaAtomic(fileSystem, directory, value) {
  const target = join(directory, RAW_META_FILE);
  const temporary = `${target}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  await fileSystem.writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: LOG_FILE_MODE });
  await fileSystem.rename(temporary, target);
}

async function writeAll(handle, buffer, position = null) {
  let written = 0;
  while (written < buffer.length) {
    const result = position === null
      ? await handle.write(buffer, written, buffer.length - written)
      : await handle.write(buffer, written, buffer.length - written, position + written);
    const bytesWritten = Number.isFinite(result?.bytesWritten) ? result.bytesWritten : 0;
    if (bytesWritten <= 0) throw new Error('raw write made no progress');
    written += bytesWritten;
  }
}

function isMissing(error) {
  return error?.code === 'ENOENT';
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
