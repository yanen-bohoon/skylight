/**
 * 无板 Agent Loop 的故事脚本（只经真实公开面）：
 *
 *   ① 设备未接 → ② 设备出现/识别 → ③ 打开会话 → ④ 读启动日志 → ⑤ 写命令读响应
 *   → ⑥ 注入异常/断连 → ⑦ 状态失效、最后观测、重连重识别 → ⑧ 导出证据引用
 *   → ⑨ 明示验证未执行。
 *
 * 所有 Agent 侧动作都是 HTTP `/mcp` 的 JSON-RPC 工具调用；公开动作面里没有对应 MCP
 * 工具的少数动作（`ports.list` / `sessions.retry` / `logs.read`）走真实 HTTP `/rpc`，
 * `client.kind:'mcp'`、项目级 token、与绑定项目一致的 `projectKey` 提示。
 * 这里没有任何 `createActionDispatcher()` / `dispatchInternal()` 调用。
 */

import { createHash } from 'node:crypto';

const MCP_BOOT_MARKER = '[boot] ready';
const ABSENCE_TIMEOUT_MS = 1200;

const delay = (ms) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
});

function assert(condition, message) {
  if (condition !== true) throw new Error(message);
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  throw new Error(`等待超时：${label}`);
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function sessionOf(payload, sessionId) {
  const sessions = Array.isArray(payload?.sessions) ? payload.sessions : [];
  return sessions.find((session) => session.id === sessionId) ?? null;
}

function shortSession(session) {
  if (session === null || session === undefined) return null;
  return {
    id: session.id,
    sessionType: session.sessionType,
    state: session.state,
    presence: session.presence,
    project: session.project,
    name: session.name,
    openedBy: session.openedBy,
    agent: session.agent,
    stableId: session.stableId ?? null,
    path: session.path ?? null,
    kind: session.kind ?? null,
    chip: session.chip ?? null,
    presencePolicy: session.presencePolicy ?? null,
    lastSeen: session.lastSeen ?? null,
    offlineSince: session.offlineSince ?? null,
    reconnectAttempt: session.reconnectAttempt ?? null,
  };
}

/**
 * @param {{
 *   face: object,
 *   rig: object,
 *   projectKey: string,
 *   log?: (line: string) => void,
 * }} options
 */
export async function runStory({ face, rig, projectKey, log = () => {} }) {
  const steps = [];
  let sessionId = null;

  const callTool = (name, args = {}) => face.callTool(name, { ...args, project: projectKey });
  const expectToolOk = async (name, args = {}) => {
    const exchange = await callTool(name, args);
    assert(exchange.ok === true, `${name} 失败：${JSON.stringify(exchange.toolPayload ?? exchange.response)}`);
    return exchange;
  };
  const rpc = async (action, params = {}) => {
    const exchange = await face.rpc(action, params);
    assert(exchange.ok === true, `${action} 失败：${JSON.stringify(exchange.response)}`);
    return exchange;
  };
  const listSessions = async () => {
    const exchange = await expectToolOk('serial_list');
    return { exchange, payload: exchange.toolPayload };
  };
  const status = async () => {
    const exchange = await expectToolOk('serial_status');
    return { exchange, payload: exchange.toolPayload };
  };
  const read = async (args) => {
    const exchange = await expectToolOk('serial_read', args);
    return { exchange, payload: exchange.toolPayload };
  };

  const runStep = async (id, title, body) => {
    const startExchange = face.exchanges.length;
    const startEvent = face.events.length;
    const startRig = rig.actions.length;
    const startedAt = Date.now();
    log(`\n[step ${id}] ${title}`);
    try {
      const detail = await body();
      await delay(30);
      const record = {
        id,
        title,
        status: 'succeeded',
        startedAt,
        endedAt: Date.now(),
        summary: detail?.summary ?? '',
        data: detail?.data ?? {},
        exchangeIds: face.exchanges.slice(startExchange).map((exchange) => exchange.id),
        eventSeqs: face.events.slice(startEvent).map((frame) => frame.seq).filter(Number.isInteger),
        rigActions: rig.actions.slice(startRig),
      };
      steps.push(record);
      log(`[step ${id}] ok — ${record.summary}`);
      return detail;
    } catch (error) {
      const record = {
        id,
        title,
        status: 'failed',
        startedAt,
        endedAt: Date.now(),
        summary: error?.message ?? String(error),
        data: {},
        exchangeIds: face.exchanges.slice(startExchange).map((exchange) => exchange.id),
        eventSeqs: face.events.slice(startEvent).map((frame) => frame.seq).filter(Number.isInteger),
        rigActions: rig.actions.slice(startRig),
      };
      steps.push(record);
      throw error;
    }
  };

  /* ① 设备未接：状态 unknown/无探针（公开面证据：无会话、端口目录为空、打开被拒）。 */
  await runStep('1', '设备未接（unknown / 无探针）', async () => {
    const before = await status();
    assert(Array.isArray(before.payload.sessions) && before.payload.sessions.length === 0,
      '设备未接时应没有会话');

    const portsBefore = await rpc('ports.list');
    const ports = portsBefore.response?.value?.ports ?? [];
    assert(ports.length === 0, '设备未接时端口目录应为空');

    const listBefore = await listSessions();
    assert(listBefore.payload.sessions.length === 0, 'sessions.list 应为空');

    const openAttempt = await callTool('serial_open', {
      port: 'COM7',
      baudRate: 115200,
      name: 'NUCLEO-F411RE 虚拟板',
    });
    openAttempt.expected = true;
    openAttempt.expectedReason = '设备未接，打开被拒';
    assert(openAttempt.ok === false, '设备未接时 serial_open 必须失败，不能假装打开成功');
    const failureCode = openAttempt.toolPayload?.error?.code ?? openAttempt.toolPayload?.code ?? null;
    assert(typeof failureCode === 'string' && failureCode !== '',
      '打开失败必须带公开错误码');

    return {
      summary: `Host 运行中、无会话、ports=[]；serial_open 按预期失败（${failureCode}）`,
      data: {
        host: before.payload.host,
        sessionCount: 0,
        ports,
        openFailure: {
          code: failureCode,
          message: openAttempt.toolPayload?.error?.message ?? openAttempt.toolPayload?.message ?? null,
          expected: true,
        },
      },
    };
  });

  /* ② 设备出现、识别/绑定线索：端口目录出现 stableId（COM 号不是设备身份）。 */
  await runStep('2', '设备出现与端口识别（stableId ↔ 端口候选）', async () => {
    rig.plug({ path: 'COM7' });
    const portsExchange = await rpc('ports.list');
    const ports = portsExchange.response?.value?.ports ?? [];
    const port = ports.find((entry) => entry.path === 'COM7');
    assert(port !== undefined, '插板后 ports.list 应出现 COM7');
    assert(port.stableId === rig.stableId, '端口目录应带稳定的 stableId');
    assert(port.inUse === false, '尚未打开会话，inUse 应为 false');

    const listNow = await listSessions();
    assert(listNow.payload.sessions.length === 0, '识别端口不等于已打开会话');

    return {
      summary: `COM7 出现；stableId=${port.stableId}，kind=${port.kind}，inUse=false（尚未开会话）`,
      data: { port, note: 'COM 号只是 locator；绑定线索用 stableId（PnP/序列号）。' },
    };
  });

  /* ③ 打开会话：间歇会话按 stableId 解析端口；绑定由会话投影的 stableId+path 证明。 */
  await runStep('3', '打开会话（stableId → COM7，Agent 操作者）', async () => {
    const open = await expectToolOk('serial_open', {
      port: 'COM7',
      baudRate: 115200,
      presencePolicy: 'intermittent',
      stableId: rig.stableId,
      absenceTimeoutMs: ABSENCE_TIMEOUT_MS,
      reconnectDelaysMs: [100, 200, 300],
      name: 'NUCLEO-F411RE 虚拟板',
    });
    const session = open.toolPayload?.session;
    assert(session !== null && typeof session === 'object', 'serial_open 必须返回会话投影');
    sessionId = session.id;
    assert(session.path === 'COM7', `会话应解析到 COM7，实际 ${session.path}`);
    assert(session.stableId === rig.stableId, '会话投影应保留 stableId');
    assert(session.kind === 'bridge', `会话应按端口目录识别为 bridge，实际 ${session.kind}`);
    assert(session.openedBy === 'agent', `openedBy 应为 agent，实际 ${session.openedBy}`);
    assert(session.agent === face.agent, `会话 agent 应来自令牌记录 ${face.agent}，实际 ${session.agent}`);

    const online = await expectToolOk('serial_wait', {
      sessionId,
      event: 'online',
      afterCursor: 0,
      timeoutMs: 5000,
    });
    assert(online.toolPayload?.status === 'event', 'serial_wait online 应返回真实 presence 事件');
    assert(online.toolPayload.event?.type === 'online', 'presence 事件类型应为 online');
    const onlineCursor = online.toolPayload.event.cursor;

    const listed = await listSessions();
    const current = sessionOf(listed.payload, sessionId);
    assert(current !== null, 'sessions.list 应能看到刚打开的会话');
    assert(current.state === 'open' && current.presence === 'online',
      `会话应为 open/online，实际 ${current.state}/${current.presence}`);

    return {
      summary: `会话 ${sessionId} 打开：COM7 ↔ ${rig.stableId}，state=open/online，openedBy=agent(${face.agent})`,
      data: {
        session: shortSession(current),
        presence: online.toolPayload.event,
      },
    };
  });

  /* ④ 读启动日志：公开 serial_read 的行游标。 */
  await runStep('4', '读启动日志（serial_read 行游标）', async () => {
    const boot = await read({ sessionId, cursor: 0, waitMs: 1000, maxBytes: 65536 });
    const payload = boot.payload;
    assert(typeof payload.text === 'string' && payload.text.includes(MCP_BOOT_MARKER),
      '启动日志应包含虚拟板的 ready 行');
    assert(payload.text.includes('connection generation: 1'), '启动日志应标明第 1 个连接代次');
    assert(payload.text.includes('probe: none'), '虚拟板应自报无探针');
    return {
      summary: `读到 ${payload.lineCount} 行启动日志，nextCursor=${payload.nextCursor}，totalLines=${payload.totalLines}`,
      data: {
        cursor: 0,
        nextCursor: payload.nextCursor,
        lineCount: payload.lineCount,
        totalLines: payload.totalLines,
        text: payload.text,
        events: payload.events,
        raw: payload.raw,
      },
    };
  });

  const bootCursor = steps.find((step) => step.id === '4')?.data?.nextCursor ?? null;
  assert(Number.isInteger(bootCursor), '步骤④应给出 boot 游标');

  /* ⑤ 写命令并读响应：先看 TX 行，再从 TX 之后等待设备响应。 */
  await runStep('5', '写命令并读响应（serial_write → serial_read）', async () => {
    const write = await expectToolOk('serial_write', { sessionId, text: 'status\r\n' });
    assert(write.toolPayload?.bytesWritten === 8, `bytesWritten 应为 8，实际 ${write.toolPayload?.bytesWritten}`);

    // 真实串口的设备响应与 TX 行谁先落进缓冲由时序决定；从 boot 游标连续读，直到
    // 响应出现（或预算耗尽）。这样两次复跑不会因为 0ms 定时器的先后而不同。
    let cursor = bootCursor;
    const texts = [];
    const seenEvents = [];
    let txEvent = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const page = await read({ sessionId, cursor, waitMs: 1000, maxBytes: 65536 });
      if (typeof page.payload.text === 'string' && page.payload.text !== '') texts.push(page.payload.text);
      seenEvents.push(...(page.payload.events ?? []));
      txEvent ??= (page.payload.events ?? []).find((event) => event.kind === 'tx') ?? null;
      cursor = page.payload.nextCursor;
      const joined = texts.join('\n');
      if (joined.includes('demo> status') && joined.includes('OK')) break;
      await delay(40);
    }
    const combinedText = texts.join('\n');
    assert(txEvent !== null, 'serial_read 的事件面应包含 TX 行');
    assert(combinedText.includes('demo> status'), `设备响应应回显命令，实际：${combinedText}`);
    assert(combinedText.includes('probe=none'), '设备状态应回显 probe=none');
    assert(combinedText.includes('OK'), '设备响应应以 OK 收尾');
    const rxEvents = seenEvents.filter((event) => event.kind === 'rx');
    assert(rxEvents.length > 0, '响应应作为 RX 事件出现');

    return {
      summary: `写入 8 字节；TX 行 source=${txEvent.source}；设备回 ${rxEvents.length} 个 RX 事件（含 OK），续读游标=${cursor}`,
      data: {
        write: write.toolPayload,
        tx: { event: txEvent },
        response: {
          cursor,
          lineCount: rxEvents.length,
          text: combinedText,
          events: seenEvents,
        },
        note: '既有动作层把串口 TX 行记为 source=human；Agent 身份来自令牌记录与会话投影 openedBy/agent。',
        lastCursor: cursor,
      },
    };
  });

  let lastCursor = steps.find((step) => step.id === '5')?.data?.lastCursor ?? null;
  assert(Number.isInteger(lastCursor), '步骤⑤应给出续读游标');
  const onlineCursor = steps.find((step) => step.id === '3')?.data?.presence?.cursor ?? null;
  assert(Number.isInteger(onlineCursor), '步骤③应给出 online presence 游标');

  /* ⑥ 注入故障/断连：异常输出 + transport error → offline；absenceTimeout 后状态失效。 */
  await runStep('6', '注入异常与断连（presence offline → state error）', async () => {
    rig.injectAnomaly();
    const anomaly = await read({ sessionId, cursor: lastCursor, waitMs: 1000, maxBytes: 65536 });
    assert(anomaly.payload.text.includes('simulated sensor fault'), '应读到注入的异常输出');
    lastCursor = anomaly.payload.nextCursor;

    const offlineWait = callTool('serial_wait', {
      sessionId,
      event: 'offline',
      afterCursor: onlineCursor,
      timeoutMs: 6000,
    });
    await delay(150);
    rig.unplug();
    const offline = await offlineWait;
    assert(offline.ok === true, `serial_wait offline 失败：${JSON.stringify(offline.toolPayload)}`);
    assert(offline.toolPayload?.status === 'event', 'serial_wait offline 应返回 presence 事件');
    assert(offline.toolPayload.event?.type === 'offline', 'presence 事件类型应为 offline');
    const offlineCursor = offline.toolPayload.event.cursor;
    assert(offlineCursor > onlineCursor, 'offline 游标应单调前进');

    const retained = await read({ sessionId, cursor: 0, maxBytes: 1048576 });
    assert(retained.payload.text.includes('[boot] ready'), '断连后会话缓冲应保留启动日志');
    assert(retained.payload.text.includes('simulated sensor fault'), '断连后应保留异常输出');
    assert(retained.payload.text.includes('设备离线'), '断连应留下可见的离线工作流事件');
    lastCursor = retained.payload.nextCursor;

    const errorFrame = await face.waitForFrame(
      (frame) => frame.type === 'session.error' && frame.data?.session?.id === sessionId,
      6000,
    );
    assert(errorFrame !== null, 'absenceTimeout 后应收到 session.error 事件');
    assert(errorFrame.data?.error?.code === 'device/timeout',
      `离线超时应报 device/timeout，实际 ${errorFrame.data?.error?.code}`);

    const listed = await listSessions();
    const current = sessionOf(listed.payload, sessionId);
    assert(current !== null, 'error 态会话仍应可读（最后观测与日志保留）');
    assert(current.state === 'error', `会话公开状态应为 error，实际 ${current.state}`);
    assert(current.presence === 'offline', `会话 presence 应为 offline，实际 ${current.presence}`);

    return {
      summary: `异常输出已读；断连 → event offline(cursor=${offlineCursor}) → device/timeout → state=error；缓冲保留 ${retained.payload.totalLines} 行`,
      data: {
        anomaly: {
          cursor: anomaly.payload.nextCursor,
          lineCount: anomaly.payload.lineCount,
          text: anomaly.payload.text,
        },
        offline: {
          event: offline.toolPayload.event,
          session: offline.toolPayload.session,
          elapsedMs: offline.toolPayload.elapsedMs,
        },
        errorEvent: {
          seq: errorFrame.seq,
          at: errorFrame.at,
          error: errorFrame.data?.error,
          sessionState: errorFrame.data?.session?.state,
        },
        retained: {
          cursor: 0,
          nextCursor: retained.payload.nextCursor,
          totalLines: retained.payload.totalLines,
          lineCount: retained.payload.lineCount,
        },
        session: shortSession(current),
        offlineCursor,
      },
    };
  });

  lastCursor = steps.find((step) => step.id === '6')?.data?.retained?.nextCursor ?? null;
  const offlineCursor = steps.find((step) => step.id === '6')?.data?.offlineCursor ?? null;
  assert(Number.isInteger(lastCursor) && Number.isInteger(offlineCursor), '步骤⑥应给出断连后游标');

  /* ⑦ 最后观测与重连重识别：同一 stableId，新 COM 路径 → 新连接代次。 */
  await runStep('7', '最后观测与重连重识别（COM7 → COM9，generation 2）', async () => {
    const beforeReplug = await status();
    const errored = sessionOf(beforeReplug.payload, sessionId);
    assert(errored?.state === 'error', '重插前会话应仍处于 error（状态已失效）');

    const retained = await read({ sessionId, cursor: 0, maxBytes: 1048576 });
    assert(retained.payload.totalLines === steps.find((step) => step.id === '6')?.data?.retained?.totalLines,
      '失效后不应丢行：最后观测的行数应保持不变');

    rig.replug({ path: 'COM9' });
    const portsExchange = await rpc('ports.list');
    const ports = portsExchange.response?.value?.ports ?? [];
    const port = ports.find((entry) => entry.path === 'COM9');
    assert(port !== undefined, '重新插板后 ports.list 应出现 COM9');
    assert(port.stableId === rig.stableId, '换 COM 号后 stableId 应保持不变');

    const retry = await rpc('sessions.retry', { sessionId });
    const retried = retry.response?.value?.session;
    assert(retried !== null && typeof retried === 'object', 'sessions.retry 应返回会话投影');
    assert(retried.path === 'COM9', `重连后应重新识别到 COM9，实际 ${retried.path}`);
    assert(retried.stableId === rig.stableId, '重连后 stableId 应保持不变');

    const online = await expectToolOk('serial_wait', {
      sessionId,
      event: 'online',
      afterCursor: offlineCursor,
      timeoutMs: 5000,
    });
    assert(online.toolPayload?.status === 'event' && online.toolPayload.event?.type === 'online',
      '重连后应收到 online presence 事件');
    const onlineCursor2 = online.toolPayload.event.cursor;

    const boot2 = await read({ sessionId, cursor: lastCursor, waitMs: 1500, maxBytes: 65536 });
    assert(boot2.payload.text.includes('connection generation: 2'),
      '重连后的启动日志应标明第 2 个连接代次');
    assert(boot2.payload.text.includes('port: COM9'), '重连后的启动日志应带新端口');
    lastCursor = boot2.payload.nextCursor;

    const listed = await listSessions();
    const current = sessionOf(listed.payload, sessionId);
    assert(current?.state === 'open' && current?.presence === 'online',
      `重连后会话应为 open/online，实际 ${current?.state}/${current?.presence}`);
    assert(current?.path === 'COM9' && current?.stableId === rig.stableId,
      '重连后会话投影应保留 stableId 并更新 path');

    return {
      summary: `error 态保留 ${retained.payload.totalLines} 行；重插 COM9 → sessions.retry → online(cursor=${onlineCursor2}) → boot generation 2`,
      data: {
        before: shortSession(errored),
        retainedLines: retained.payload.totalLines,
        port,
        retrySession: shortSession(retried),
        online: online.toolPayload.event,
        boot2: {
          cursor: boot2.payload.nextCursor,
          lineCount: boot2.payload.lineCount,
          text: boot2.payload.text,
        },
        finalSession: shortSession(current),
        onlineCursor: onlineCursor2,
      },
    };
  });

  lastCursor = steps.find((step) => step.id === '7')?.data?.boot2?.cursor ?? null;
  const onlineCursor2 = steps.find((step) => step.id === '7')?.data?.onlineCursor ?? null;
  assert(Number.isInteger(lastCursor) && Number.isInteger(onlineCursor2), '步骤⑦应给出重连后游标');

  /* ⑧ 导出证据引用：行游标、日志字节偏移、raw 字节偏移；只保存游标/摘要，不保存宿主路径。 */
  let evidence = null;
  await runStep('8', '导出证据引用（log/raw 游标）', async () => {
    const full = await read({ sessionId, cursor: 0, maxBytes: 4194304 });
    const lineCursor = full.payload.nextCursor;
    const totalLines = full.payload.totalLines;
    assert(full.payload.text.includes('connection generation: 2'), '全量日志应包含重连后的启动日志');

    // 文本日志：公开动作 `logs.read` 的字节偏移。2B F6 之后，writer 按 256 KiB 批次
    // 写盘并在批次边界 fsync；文件末尾可能先于队列里的行可见，所以不能只看“连续两次
    // 偏移相同”。公开面能拿到的完成信号是：eof=true、badLines=0，且已落盘行数等于
    // `serial_read.totalLines`（不读内部 writer 计数）。
    let logPage = null;
    let logBytes = null;
    let logLineCount = 0;
    let previousComplete = null;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      const exchange = await rpc('logs.read', { sessionId, offsetBytes: 0, maxBytes: 4194304 });
      exchange.poll = true;
      logPage = exchange.response?.value;
      assert(logPage !== null && typeof logPage === 'object', 'logs.read 应返回值');
      assert(typeof logPage.bytes === 'string', 'logs.read 应返回日志文本');
      // `logs.read.bytes` 是 base64（契约 item 27：按字节分页，页边界落在换行上）。
      logBytes = Buffer.from(logPage.bytes, 'base64');
      logLineCount = logBytes.toString('utf8').split('\n').filter((line) => line.trim() !== '').length;
      const complete = logPage.eof === true && logPage.badLines === 0 && logLineCount === totalLines;
      // 连续两次读到同一份“完整日志”才收工：既确认行数追平，也确认文件在两次读之间
      // 没有再增长（2B 的批次写盘可能让第一次完整读之后还有尾批在飞）。
      if (complete && previousComplete !== null
        && previousComplete.nextOffsetBytes === logPage.nextOffsetBytes
        && previousComplete.lineCount === logLineCount) break;
      previousComplete = complete
        ? { nextOffsetBytes: logPage.nextOffsetBytes, lineCount: logLineCount }
        : null;
      await delay(50);
    }
    assert(logPage.eof === true, '日志应在有限次重读后到达 eof');
    assert(logPage.badLines === 0, `日志落盘出现坏行：${logPage.badLines}`);
    assert(logLineCount === totalLines,
      `日志落盘行数未追平会话行数：落盘 ${logLineCount} / 会话 ${totalLines}`);

    // raw：等 raw writer 的 persistedBytes 追上 streamBytes，再按文件偏移整段读回。
    let rawPage = null;
    let persistedReady = false;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const exchange = await expectToolOk('serial_raw_read', { sessionId, byteOffset: 0, maxBytes: 65536 });
      exchange.poll = true;
      rawPage = exchange.toolPayload;
      if (rawPage.persistedBytes === rawPage.streamBytes) {
        persistedReady = true;
        break;
      }
      await delay(50);
    }
    assert(persistedReady, 'raw 写入未在限定时间内追平 streamBytes');

    const rawChunks = [];
    let offset = 0;
    let pageCount = 0;
    let lastRaw = rawPage;
    for (;;) {
      const exchange = await expectToolOk('serial_raw_read', { sessionId, byteOffset: offset, maxBytes: 65536 });
      pageCount += 1;
      lastRaw = exchange.toolPayload;
      const chunk = Buffer.from(lastRaw.bytes ?? '', 'base64');
      rawChunks.push(chunk);
      offset = lastRaw.nextOffset;
      if (lastRaw.eof === true) break;
      assert(pageCount < 32, 'raw 分页次数异常');
    }
    assert(offset === lastRaw.persistedBytes, 'raw 游标应停在 persistedBytes');
    const rawBytes = Buffer.concat(rawChunks);

    const finalStatus = await status();
    const finalSession = sessionOf(finalStatus.payload, sessionId);
    assert(finalSession?.state === 'open' && finalSession?.presence === 'online',
      '证据导出时会话应为 open/online');

    const finalPorts = await rpc('ports.list');
    const finalPort = (finalPorts.response?.value?.ports ?? []).find((entry) => entry.path === 'COM9');

    evidence = {
      sessionId,
      line: {
        kind: 'log-line-cursor',
        sessionId,
        cursor: 0,
        nextCursor: lineCursor,
        totalLines,
        lineCount: full.payload.lineCount,
        source: 'mcp:serial_read',
      },
      logBytes: {
        kind: 'log-byte-offset',
        sessionId,
        offsetBytes: 0,
        nextOffsetBytes: logPage.nextOffsetBytes,
        encoding: 'base64',
        eof: logPage.eof,
        badLines: logPage.badLines,
        lineCount: logLineCount,
        byteLength: logBytes.length,
        sha256: sha256(logBytes),
        source: 'rpc:logs.read',
      },
      rawBytes: {
        kind: 'raw-byte-offset',
        sessionId,
        byteOffset: 0,
        nextOffset: offset,
        fileRef: lastRaw.fileRef,
        streamBytes: lastRaw.streamBytes,
        persistedBytes: lastRaw.persistedBytes,
        lostBytes: lastRaw.lostBytes,
        lostChunks: lastRaw.lostChunks,
        gaps: lastRaw.gaps,
        pageCount,
        byteLength: rawBytes.length,
        sha256: sha256(rawBytes),
        source: 'mcp:serial_raw_read',
      },
      presence: [
        steps.find((step) => step.id === '3')?.data?.presence,
        steps.find((step) => step.id === '6')?.data?.offline?.event,
        steps.find((step) => step.id === '7')?.data?.online,
      ].filter(Boolean),
      session: shortSession(finalSession),
      port: finalPort ?? null,
    };

    return {
      summary: `行游标 ${lineCursor}/${totalLines}；日志 ${logPage.nextOffsetBytes}B；raw ${offset}B（sha256 ${evidence.rawBytes.sha256.slice(0, 12)}…）；无宿主路径`,
      data: {
        evidence,
        finalSession: shortSession(finalSession),
        finalPort: finalPort ?? null,
        finalHost: finalStatus.payload.host,
      },
    };
  });

  /* ⑨ 明示验证未执行 / 模拟未验证。 */
  let verification = null;
  await runStep('9', '明示「验证未执行 / 模拟未验证」', async () => {
    const internal = face.exchanges.filter((exchange) => typeof exchange.action === 'string'
      && (exchange.action.startsWith('devices.') || exchange.action.startsWith('runs.')));
    assert(internal.length === 0, '故事不得调用 devices.* / runs.* 内部动作');
    const internalTools = face.exchanges.filter((exchange) => typeof exchange.toolName === 'string'
      && (exchange.toolName.startsWith('devices') || exchange.toolName.startsWith('runs')));
    assert(internalTools.length === 0, '故事不得调用内部设备工具');

    verification = {
      status: 'not-executed',
      verdict: '未验证',
      statement: '本次只验证「无板条件下，真实 HTTP MCP/动作公开面能走完 Agent Loop 的九个步骤」；不声明任何实机、固件、采集或外部仪器验证通过。',
      reasons: [
        '未连接真实 NUCLEO/串口；所有设备反馈来自 demo/agent-loop 的虚拟板。',
        '未接 ST-Link 探针/调试器；探针、目标可达性与 CPU 状态均未观测（虚拟板自报 probe=none）。',
        '未烧录固件、未运行真实固件/采集验证；serial_flash 未调用，复位/掉电/启动代次均为模拟。',
        '未接编译、IDE、外部时序/测量仪器；没有修复前后对比。',
        '未验证真实 USB 枚举、PnP、驱动断开/重连语义与 Windows 串口行为。',
        '未验证产品 UI；本文件是演示产物（静态 HTML 任务日志），不是前端观测窗口实现。',
      ],
      notClaimed: ['实机通过', '固件验证通过', '采集验证通过', '外部仪器验证通过', '驱动/硬件兼容性通过'],
    };

    return {
      summary: '验证未执行；模拟未验证；未调用任何内部设备动作',
      data: verification,
    };
  });

  return {
    steps,
    sessionId,
    evidence,
    verification,
  };
}
