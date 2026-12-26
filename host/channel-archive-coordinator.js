/**
 * Channel 归档编排（RFC §3.1 D2：从 SerialLogService 按职责拆出）。
 *
 * 归档唯一写入源是 ChannelArchiveWriter：本模块只管「会话开/关时挂载写入器、记住
 * archiveId、收尾排空并关闭」，文件格式与保留期仍由 `host/log-archive.js` 负责。
 * 串口、SSH、debug 通道走同一份 attach/close 路径，不另建第二套落盘或第二份归档身份。
 *
 * L2：只 import L0–L2（log-persister）。
 */

import { attachLogPersister } from './log-persister.js';

export class ChannelArchiveCoordinator {
  #archive = null;
  #writers = new Map();
  #archiveIds = new Map();

  /** 挂上日志归档（null 表示禁用落盘）。 */
  setArchive(archive) {
    if (archive !== null && archive !== undefined && (typeof archive !== 'object'
      || typeof archive.openSession !== 'function'
      || typeof archive.closeSession !== 'function')) {
      throw new TypeError('logArchive must provide openSession() and closeSession()');
    }
    this.#archive = archive ?? null;
  }

  get archive() {
    return this.#archive;
  }

  get available() {
    return this.#archive !== null;
  }

  writerOf(sessionId) {
    return this.#writers.get(sessionId);
  }

  /**
   * 归档身份：写入器创建时记录的 archiveId 优先；没有时由调用方按当前权威身份派生。
   * generation 会随 open/close 推进，不能拿实时代次重算已有写入器。
   */
  archiveIdOf(sessionId, deriveFallback) {
    const stored = this.#archiveIds.get(sessionId);
    if (typeof stored === 'string' && stored !== '') return stored;
    return typeof deriveFallback === 'function' ? deriveFallback() : undefined;
  }

  /** 会话打开时挂载唯一写入器；写入器建立后立即登记，供关闭/失败收尾统一释放。 */
  async attach(options) {
    const writer = await attachLogPersister({ archive: this.#archive, ...options });
    if (writer !== null) {
      this.#writers.set(options.sessionId, writer);
      if (typeof writer.archiveId === 'string') this.#archiveIds.set(options.sessionId, writer.archiveId);
    }
    return writer;
  }

  clearArchiveIds() {
    this.#archiveIds.clear();
  }

  /**
   * 会话收尾时关写入器：等队列写完 → fsync → 关句柄 → 记 closedAt。
   *
   * 这里吞掉异常是刻意的：会话已经真的断了，把「写日志收尾失败」变成一个失败的
   * 断开会让用户以为端口还占着。失败原因在写入器里已经按 `persist-failed` 上报过。
   */
  async close(sessionId) {
    this.#writers.delete(sessionId);
    if (this.#archive === null) {
      this.#archiveIds.delete(sessionId);
      return null;
    }
    try {
      return await this.#archive.closeSession(sessionId);
    } catch {
      return null;
    } finally {
      this.#archiveIds.delete(sessionId);
    }
  }

  dispose() {
    this.clearArchiveIds();
    this.#archive?.dispose?.();
    this.#writers.clear();
  }
}
