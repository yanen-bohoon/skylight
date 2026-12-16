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
  // 兜底时钟注入：服务传自己的 `#now`，测试不依赖真实时间。
  now = Date.now,
}) {
  if (archive === null || archive === undefined || typeof session?.setLinePersister !== 'function') return null;
  const persistToken = 'log-persist';
  let writer;
  try {
    writer = await archive.openSession({
      sessionId,
      projectKey,
      kind: 'serial',
      path: typeof path === 'string' ? path : '',
      baudRate,
      createdAt: Number.isFinite(createdAt) ? createdAt : now(),
      // 队列满时按住串口读（复用既有源头回压），一行不丢；排空后放开。
      onBackpressure: (stalled) => {
        if (stalled === true) session.holdReading?.(persistToken);
        else session.releaseReading?.(persistToken);
      },
      // raw 队列有独立回压令牌：两条管线的排空速度不同，共用一个令牌会互相拖死。
      onRawBackpressure: (stalled) => {
        if (stalled === true) session.holdReading?.('raw-persist');
        else session.releaseReading?.('raw-persist');
      },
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
    appendLines: (lines) => writer.appendLines(lines),
    stats: () => writer.stats(),
  });
  // raw 与行日志同目录不同 writer；打开失败时 archival 会给一个不可用替身，
  // 挂上它才能让 `serial_read.raw` 如实报 `open-failed`（失败隔离，§4.5）。
  const rawPersister = archive.rawPersisterOf?.(sessionId) ?? null;
  if (rawPersister !== null && typeof session.setRawPersister === 'function') {
    session.setRawPersister(rawPersister);
  }
  return writer;
}
