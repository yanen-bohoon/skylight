/**
 * 会话 ↔ 日志归档的挂接。服务与测试共用这一段，测试不再手抄一遍挂接过程
 * （手抄的那份曾漏掉 `logs/open-failed` 分支，等于没穿过接口）。
 *
 * **调用方必须在 `session.open()` 之前调用**：端口一打开设备就会吐 boot log，
 * 那时候写队列必须已经在（否则「最想留住的几十行」落在窗口外，而且还静默）。
 * 打不开日志文件同样是「落盘失败」，必须如实上报；但会话本身照常可用——这条
 * 选择与理由写在 `SerialSession.notePersistFailure`。
 */

/**
 * @param {{
 *   archive: object | null,
 *   session: object,
 *   sessionId: string,
 *   projectKey: string,
 *   path?: string,
 *   baudRate?: number,
 *   createdAt?: number,
 *   kind?: 'serial' | 'ssh' | 'debug',
 *   source?: string,
 *   channelId?: string,
 *   generation?: number,
 *   archiveId?: string,
 *   devSessionId?: string,
 *   targetDeviceId?: string | null,
 *   now?: () => number,
 * }} options
 * @returns {Promise<object | null>} 写入器；没有归档或挂接失败时为 null
 */
export async function attachLogPersister({
  archive,
  session,
  sessionId,
  projectKey,
  path,
  baudRate,
  createdAt,
  kind = 'serial',
  source = null,
  channelId = null,
  generation = null,
  archiveId = null,
  devSessionId = null,
  targetDeviceId = null,
  // 兜底时钟注入：服务传自己的 `#now`，测试不依赖真实时间。
  now = Date.now,
}) {
  if (archive === null || archive === undefined || typeof session?.setLinePersister !== 'function') return null;
  let writer;
  try {
    writer = await archive.openSession({
      sessionId,
      projectKey,
      kind,
      path: typeof path === 'string' ? path : '',
      baudRate,
      createdAt: Number.isFinite(createdAt) ? createdAt : now(),
      channelId,
      generation,
      source,
      archiveId,
      devSessionId,
      targetDeviceId,
      // 落盘积压只留在有界写队列里：装不下时明确拒收并记账，不再反向暂停串口采集。
      onFailure: (failure) => {
        session.notePersistFailure?.(failure, failure?.lostLines ?? 0);
      },
    });
  } catch (error) {
    session.notePersistFailure?.({
      code: 'logs/open-failed',
      message: error instanceof Error ? error.message : String(error),
    }, 0);
    return null;
  }
  session.setLinePersister({
    appendLines: (lines, meta) => writer.appendLines(lines, meta),
    stats: () => writer.stats(),
    offsetOfLine: (cursor) => (typeof writer.offsetOfLine === 'function' ? writer.offsetOfLine(cursor) : null),
    recordOfLine: (cursor) => (typeof writer.recordOfLine === 'function' ? writer.recordOfLine(cursor) : null),
    endOffset: () => (typeof writer.endOffset === 'function' ? writer.endOffset() : null),
  });
  // raw 与行日志同目录不同 writer；打开失败时 archival 会给一个不可用替身，
  // 挂上它才能让 `serial_read.raw` 如实报 `open-failed`（失败隔离，§4.5）。
  const rawPersister = archive.rawPersisterOf?.(sessionId) ?? null;
  if (rawPersister !== null && typeof session.setRawPersister === 'function') {
    session.setRawPersister(rawPersister);
  }
  return writer;
}
