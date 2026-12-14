import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  actionButton,
  boot,
  byClass,
  emitData,
  findAll,
  flattenText,
  makeRouter,
  prepare,
  renderPanel,
  sessionById,
  singleton,
  waitForStreamSilent,
} from './client-harness.mjs';

const WAITING_FIELDS = Object.freeze({
  transport: 'serial',
  presencePolicy: 'intermittent',
  stableId: 'USB\\VID_303A&PID_1001',
  lastSeen: null,
  offlineSince: null,
  reconnectAttempt: null,
});

function intermittentSession(overrides = {}) {
  return {
    id: 's-intermittent',
    path: 'COM18',
    baudRate: 115200,
    kind: 'native',
    transport: 'serial',
    stableId: 'USB\\VID_303A&PID_1001',
    presencePolicy: 'intermittent',
    state: 'waiting-device',
    lastSeen: Date.now() - 5000,
    offlineSince: Date.now() - 65000,
    reconnectAttempt: 2,
    ...overrides,
  };
}

function sessionsRouter(sessions) {
  return makeRouter({
    'serialLog/session/list': { ok: true, value: { sessions } },
  });
}

function sleeps(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

test('intermittent open sends presencePolicy/stableId/absence/reconnect and keeps a waiting-device session', async () => {
  let payload = null;
  const router = makeRouter({
    'serialLog/session/open': request => {
      payload = { ...request };
      return {
        ok: true,
        value: {
          session: {
            ...WAITING_FIELDS,
            id: 's-offline',
            path: request.path,
            baudRate: request.baudRate,
            kind: request.kind,
            stableId: request.stableId,
            state: 'waiting-device',
            lastSeen: Date.now() - 4000,
            offlineSince: Date.now() - 9000,
            reconnectAttempt: 1,
          },
        },
      };
    },
  });
  const booted = await prepare(boot({ router }));
  const { logModel } = booted;
  logModel.newSession();
  logModel.chooseNewSessionKind('com');
  logModel.selectNewSessionPort('COM18');
  logModel.updateNewSessionDraft({ presencePolicy: 'intermittent' });
  let draftTree = renderPanel(booted, 'zh').tree;
  const presenceSelect = findAll(draftTree, node => node.props?.['data-dsl-new-presence'] === 'true')[0];
  assert.ok(presenceSelect, 'the new-session card exposes a presence policy control');
  assert.equal(presenceSelect.props.value, 'intermittent');

  const result = await logModel.submitNewSession();
  assert.equal(result.ok, true);
  assert.equal(payload.presencePolicy, 'intermittent');
  assert.equal(payload.stableId, 'COM18');
  assert.equal(payload.absenceTimeoutMs, 0);
  assert.deepEqual([...payload.reconnectDelaysMs], [250, 500, 1000, 2000, 5000, 10000]);
  assert.equal(payload.waitForDeviceMs, 0);
  // Existing framing fields stay untouched.
  assert.equal(payload.path, 'COM18');
  assert.equal(payload.baudRate, 115200);
  assert.equal(payload.kind, 'native');
  assert.equal(payload.dataBits, 8);
  assert.equal(payload.parity, 'none');
  assert.equal(payload.stopBits, 1);
  assert.equal(payload.flow, 'none');

  const snapshot = logModel.getSnapshot();
  const session = sessionById(snapshot, 's-offline');
  assert.ok(session);
  assert.equal(session.state, 'waiting-device');
  assert.equal(session.presencePolicy, 'intermittent');
  assert.equal(session.error, null);
  assert.deepEqual([...snapshot.tabs], ['s-offline']);
  assert.equal(snapshot.activeSessionId, 's-offline');

  const { tree } = renderPanel(booted, 'zh');
  const text = flattenText(tree);
  assert.match(text, /等待设备唤醒/);
  assert.match(text, /最后在线/);
  assert.match(text, /已离线/);
  assert.doesNotMatch(text, /无法打开会话|连接错误|connection failed/i);
  assert.equal(byClass(tree, 'dsl-pane-error').length, 0);
  const pane = singleton(byClass(tree, 'dsl-pane'), () => true, 'terminal pane');
  assert.equal(pane.props['data-dsl-presence'], 'waiting-device');
  assert.equal(byClass(pane, 'dsl-presence').length, 1);
});

test('intermittent presence requires a non-empty stableId before any RPC', async () => {
  const booted = await prepare(boot());
  const { logModel } = booted;
  const callsBefore = booted.calls.filter(call => call.endpoint === 'serialLog/session/open').length;

  const result = await logModel.openPort({
    path: 'COM18',
    stableId: '',
    presencePolicy: 'intermittent',
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/stable-id-required');
  assert.equal(
    booted.calls.filter(call => call.endpoint === 'serialLog/session/open').length,
    callsBefore,
    'validation must not reach session/open',
  );
  const snapshot = logModel.getSnapshot();
  assert.equal(snapshot.sessions.length, 0);
  const failed = snapshot.sessionCards.find(item => item.cardId === 'port:COM18');
  assert.ok(failed);
  assert.equal(failed.state, 'error');
  assert.equal(failed.error.code, 'device/stable-id-required');

  const { tree } = renderPanel(booted, 'zh');
  assert.match(flattenText(tree), /稳定 ID/);

  const explicit = await logModel.openPort({
    path: 'COM18',
    stableId: '',
    presencePolicy: 'intermittent',
  });
  assert.equal(explicit.ok, false);
  assert.equal(explicit.error.code, 'device/stable-id-required');
});

test('waiting-device keeps logs, filters, selection and shows localized lastSeen/offline duration while it ticks', async () => {
  const offlineSince = Date.now() - 65000;
  const router = sessionsRouter([intermittentSession({ offlineSince })]);
  const booted = await prepare(boot({ router }));
  const { logModel } = booted;
  emitData(booted, 's-intermittent', [
    { text: 'I (1) app: before sleep', hostTime: Date.now() },
    { text: 'I (2) app: last line', hostTime: Date.now() + 1 },
  ]);
  logModel.setSearch('app', 's-intermittent');
  logModel.setTagFilter('app', 'prefix', 's-intermittent');
  let tree = renderPanel(booted, 'zh').tree;
  const row = byClass(tree, 'dsl-log-row').find(item => flattenText(item).includes('before sleep'));
  assert.ok(row);
  row.props.onClick();

  let snapshot = logModel.getSnapshot();
  let session = sessionById(snapshot, 's-intermittent');
  assert.equal(session.selectedCount, 1);
  assert.equal(session.visibleLines.length, 2);
  assert.ok(session.offlineDurationMs >= 65000);

  const socket = booted.sockets.find(item => item.path.includes('sessionId=s-intermittent'));
  assert.ok(socket);
  socket.message({
    type: 'state',
    state: 'waiting-device',
    message: 'device asleep',
    path: 'COM18',
    lastSeen: Date.now() - 5000,
    offlineSince,
    reconnectAttempt: 2,
  });
  snapshot = logModel.getSnapshot();
  session = sessionById(snapshot, 's-intermittent');
  assert.equal(session.state, 'waiting-device');
  assert.equal(session.error, null);
  assert.equal(session.selectedCount, 1, 'selection survives the offline transition');
  assert.equal(session.visibleLines.length, 2, 'logs and filters survive');
  assert.equal(session.tagFilter, 'app');
  assert.equal(session.search, 'app');
  assert.deepEqual([...snapshot.tabs], ['s-intermittent']);
  assert.equal(booted.sockets.length, 1, 'offline does not open a second stream');

  tree = renderPanel(booted, 'zh').tree;
  const text = flattenText(tree);
  assert.match(text, /等待设备唤醒/);
  assert.match(text, /最后在线 \d{2}:\d{2}:\d{2}/);
  assert.match(text, /已离线 1 分 \d+ 秒/);
  assert.match(text, /重连尝试 2/);
  assert.equal(byClass(tree, 'dsl-pane-error').length, 0);

  let publishes = 0;
  const unsubscribe = logModel.subscribe(() => { publishes += 1; });
  const before = session.offlineDurationMs;
  await sleeps(1100);
  const after = sessionById(logModel.getSnapshot(), 's-intermittent').offlineDurationMs;
  assert.ok(publishes > 0, 'offline duration publishes without a page refresh');
  assert.ok(after >= before + 900, `duration must tick (${before} -> ${after})`);
  unsubscribe();
});

test('offline write and flash actions are disabled with a reason and recover on the same tab after a path change', async () => {
  const router = sessionsRouter([intermittentSession({ reconnectAttempt: 1 })]);
  const booted = await prepare(boot({ router }));
  const { logModel } = booted;
  const socket = booted.sockets.find(item => item.path.includes('sessionId=s-intermittent'));
  assert.ok(socket);

  let tree = renderPanel(booted, 'zh').tree;
  let pane = singleton(byClass(tree, 'dsl-pane'), () => true, 'terminal pane');
  let send = findAll(pane, node => node.type === 'button'
    && node.props?.['data-dsl-action'] === 'send')[0];
  assert.ok(send);
  assert.equal(send.props.disabled, true);
  assert.match(send.props.title, /设备离线，等待唤醒后才能/);
  const composerInput = byClass(pane, 'dsl-term-composer')[0].props.children[0];
  assert.equal(composerInput.props.disabled, true);
  assert.match(composerInput.props.title, /设备离线，等待唤醒后才能/);

  const writesBefore = booted.calls.filter(call => call.endpoint === 'serialLog/session/write').length;
  const blocked = await logModel.writeSession('s-intermittent');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'device/offline');
  assert.equal(
    booted.calls.filter(call => call.endpoint === 'serialLog/session/write').length,
    writesBefore,
    'offline writes never reach session/write',
  );
  assert.equal(sessionById(logModel.getSnapshot(), 's-intermittent').sendError, 'device/offline');

  // Recovery reuses the same session id/tab/pane but the COM path migrated.
  socket.message({
    type: 'state',
    state: 'connected',
    path: 'COM21',
    lastSeen: Date.now(),
    offlineSince: null,
    reconnectAttempt: 0,
  });
  const recovered = logModel.getSnapshot();
  const session = sessionById(recovered, 's-intermittent');
  assert.equal(session.state, 'connected');
  assert.equal(session.path, 'COM21');
  assert.equal(session.reconnectAttempt, 0);
  assert.equal(session.offlineSince, null);
  assert.notEqual(session.restoredAt, null);
  assert.equal(session.restoredFromPath, 'COM18');
  assert.deepEqual([...recovered.tabs], ['s-intermittent']);
  assert.equal(recovered.sessions.length, 1);
  assert.equal(booted.sockets.length, 1, 'recovery reuses the existing stream');

  tree = renderPanel(booted, 'zh').tree;
  pane = singleton(byClass(tree, 'dsl-pane'), () => true, 'terminal pane');
  send = findAll(pane, node => node.type === 'button'
    && node.props?.['data-dsl-action'] === 'send')[0];
  assert.equal(send.props.disabled, false);
  assert.equal(byClass(pane, 'dsl-term-composer')[0].props.children[0].props.disabled, false);
  assert.match(flattenText(tree), /COM21/);
  assert.match(flattenText(tree), /已恢复/);

  const written = await logModel.writeSession('s-intermittent');
  assert.equal(written.ok, true);
  const writeCall = booted.calls.filter(call => call.endpoint === 'serialLog/session/write').at(-1);
  assert.equal(writeCall.payload.sessionId, 's-intermittent');

  // The Host writes this workflow event to the transcript as source agent +
  // kind presence; the panel localizes it and shows the path migration.
  socket.message({
    type: 'data',
    lines: [{
      text: '设备重新上线，路径 COM18 → COM21',
      hostTime: Date.now(),
      source: 'agent',
      kind: 'presence',
    }],
  });
  tree = renderPanel(booted, 'zh').tree;
  let eventRows = byClass(tree, 'dsl-log-event');
  assert.equal(eventRows.length, 1);
  assert.match(flattenText(eventRows[0]), /已恢复/);
  assert.match(flattenText(eventRows[0]), /COM18 → COM21/);
  assert.doesNotMatch(flattenText(eventRows[0]), /设备重新上线/);

  const english = flattenText(renderPanel(booted, 'en').tree);
  assert.match(english, /Restored · COM18 → COM21/);

  // A structured event frame is supported too.
  socket.message({
    type: 'event',
    event: 'device-restored',
    fromPath: 'COM18',
    toPath: 'COM21',
    hostTime: Date.now(),
  });
  eventRows = byClass(renderPanel(booted, 'zh').tree, 'dsl-log-event');
  assert.equal(eventRows.length, 2);
  assert.match(flattenText(eventRows[1]), /已恢复/);
  assert.match(flattenText(eventRows[1]), /COM18 → COM21/);
});

test('ambiguous device stays non-terminal, never auto-picks and exposes a refresh action', async () => {
  const router = sessionsRouter([
    intermittentSession({ state: 'ambiguous', reconnectAttempt: 0 }),
  ]);
  const booted = await prepare(boot({ router }));
  const { logModel } = booted;
  // U23：端口列表走冻结动作名（§4.4 F `ports.list`），不再用旧的端点字符串。
  const listsBefore = booted.calls.filter(call => call.endpoint === 'ports.list').length;

  let snapshot = logModel.getSnapshot();
  let session = sessionById(snapshot, 's-intermittent');
  assert.equal(session.state, 'ambiguous');
  assert.equal(session.error, null);
  assert.deepEqual([...snapshot.tabs], ['s-intermittent']);

  const { tree } = renderPanel(booted, 'zh');
  const pane = singleton(byClass(tree, 'dsl-pane'), () => true, 'terminal pane');
  assert.equal(pane.props['data-dsl-presence'], 'ambiguous');
  const text = flattenText(tree);
  assert.match(text, /多设备匹配歧义/);
  assert.doesNotMatch(text, /无法打开会话|连接错误/);
  const refresh = findAll(pane, node => node.type === 'button'
    && node.props?.['data-dsl-action'] === 'refresh-ports')[0];
  assert.ok(refresh);
  refresh.props.onClick();
  await sleeps(10);
  assert.ok(
    booted.calls.filter(call => call.endpoint === 'ports.list').length > listsBefore,
    'ambiguous offers a manual refresh instead of guessing',
  );
  session = sessionById(logModel.getSnapshot(), 's-intermittent');
  assert.equal(session.state, 'ambiguous');
  assert.equal(session.path, 'COM18');

  const blocked = await logModel.writeSession('s-intermittent');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'device/ambiguous');
});

test('polling session/list adopts presence sessions without duplicates and never erases state/error/attempt fields', async () => {
  let current = [intermittentSession({ reconnectAttempt: 2 })];
  const router = makeRouter({
    'serialLog/session/list': () => ({ ok: true, value: { sessions: current } }),
  });
  const booted = await prepare(boot({ router }));
  const { logModel } = booted;
  const initial = logModel.getSnapshot();
  assert.deepEqual([...initial.tabs], ['s-intermittent']);
  assert.equal(booted.sockets.length, 1);
  const session = sessionById(initial, 's-intermittent');
  assert.equal(session.presencePolicy, 'intermittent');
  assert.equal(session.reconnectAttempt, 2);
  assert.notEqual(session.lastSeen, null);

  // Sparse poll: only id/path/state; presence policy, timestamps and attempt
  // must be preserved instead of being reset.
  current = [{
    id: 's-intermittent',
    path: 'COM18',
    baudRate: 115200,
    kind: 'native',
    stableId: 'USB\\VID_303A&PID_1001',
    state: 'waiting-device',
  }];
  await logModel.refreshSessions();
  let snapshot = logModel.getSnapshot();
  let record = sessionById(snapshot, 's-intermittent');
  assert.equal(record.state, 'waiting-device');
  assert.equal(record.presencePolicy, 'intermittent');
  assert.equal(record.reconnectAttempt, 2);
  assert.notEqual(record.lastSeen, null);
  assert.deepEqual([...snapshot.tabs], ['s-intermittent']);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(booted.sockets.length, 1, 'polling reuses the stream');

  // A poll without a state must not reset the non-terminal offline state to connected.
  current = [{
    id: 's-intermittent',
    path: 'COM18',
    baudRate: 115200,
    kind: 'native',
    stableId: 'USB\\VID_303A&PID_1001',
  }];
  await logModel.refreshSessions();
  snapshot = logModel.getSnapshot();
  record = sessionById(snapshot, 's-intermittent');
  assert.equal(record.state, 'waiting-device');
  assert.equal(record.presencePolicy, 'intermittent');
  assert.deepEqual([...snapshot.tabs], ['s-intermittent']);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(booted.sockets.length, 1);

  // The device comes back on a different COM path: same tab, no duplicate.
  current = [{
    ...WAITING_FIELDS,
    id: 's-intermittent',
    path: 'COM21',
    baudRate: 115200,
    kind: 'native',
    state: 'connected',
  }];
  await logModel.refreshSessions();
  snapshot = logModel.getSnapshot();
  record = sessionById(snapshot, 's-intermittent');
  assert.equal(record.state, 'connected');
  assert.equal(record.path, 'COM21');
  assert.deepEqual([...snapshot.tabs], ['s-intermittent']);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(booted.sockets.length, 1);
});

test('presence labels are localized in Chinese and English', async () => {
  const sessions = [
    intermittentSession({ id: 's-wait', path: 'COM18' }),
    // A second waiting session keeps the offline label visible after s-wait recovers.
    intermittentSession({ id: 's-wait-2', path: 'COM23', stableId: 'WAIT23' }),
    intermittentSession({
      id: 's-ambiguous',
      path: 'COM19',
      stableId: 'AMB19',
      state: 'ambiguous',
      offlineSince: Date.now() - 4000,
    }),
    intermittentSession({
      id: 's-reconnect',
      path: 'COM20',
      stableId: 'REC20',
      state: 'reconnecting',
      offlineSince: Date.now() - 2000,
    }),
  ];
  const booted = await prepare(boot({ router: sessionsRouter(sessions) }));
  const socket = booted.sockets.find(item => item.path.includes('sessionId=s-wait'));
  assert.ok(socket);

  const zhBefore = flattenText(renderPanel(booted, 'zh').tree);
  for (const label of [
    '等待设备唤醒',
    '正在重连',
    '多设备匹配歧义',
    '最后在线',
    '已离线',
  ]) {
    assert.ok(zhBefore.includes(label), `zh UI must contain ${label}`);
  }

  const enBefore = flattenText(renderPanel(booted, 'en').tree);
  for (const label of [
    'Waiting for device',
    'Reconnecting',
    'Ambiguous device',
  ]) {
    assert.ok(enBefore.includes(label), `en UI must contain ${label}`);
  }

  socket.message({ type: 'state', state: 'connected', path: 'COM22', lastSeen: Date.now() });
  assert.ok(flattenText(renderPanel(booted, 'zh').tree).includes('已恢复'), 'zh restored label');
  assert.ok(flattenText(renderPanel(booted, 'en').tree).includes('Restored'), 'en restored label');
});

test('the AI summary reports presence policy, stable id, state, lastSeen, offlineSince and reconnectAttempt', async () => {
  const session = intermittentSession({ id: 's-summary' });
  const booted = await prepare(boot({ router: sessionsRouter([session]) }));
  const summary = booted.logModel.getAiSummary({ limit: 5 }, 's-summary');
  assert.match(summary, /presencePolicy: intermittent/);
  assert.match(summary, /stableId: USB\\VID_303A&PID_1001/);
  assert.match(summary, /state: waiting-device/);
  assert.match(summary, /lastSeen: \d+/);
  assert.match(summary, /offlineSince: \d+/);
  assert.match(summary, /reconnectAttempt: 2/);
  assert.match(summary, /offlineForMs: \d+/);

  const none = booted.logModel.getAiSummary({}, 'missing');
  assert.match(none, /presencePolicy: none/);
  assert.match(none, /lastSeen: none/);
});

// ──── Host 契约形状（state/presence 两轴）下的等待设备 ────────────────────────────
// 实测现场（pid 57752，serial-log-1 / COM20 #1）：Host 的 session/list 报
// `state: 'open', presence: 'offline', presencePolicy: 'intermittent'`。面板只读 state
// 会归一成 connected；等待设备期间 Host 又停了 stats 心跳，3 秒后顶部就误报
// 「数据流已中断 N 秒（收不到 Host 任何帧）……等待不会自己恢复」。

function hostListedIntermittent(overrides = {}) {
  return {
    id: 's-intermittent',
    sessionType: 'serial',
    path: 'COM20',
    baudRate: 115200,
    kind: 'native',
    stableId: 'USB\\VID_303A&PID_1001',
    presencePolicy: 'intermittent',
    state: 'open',
    presence: 'offline',
    lastSeen: Date.now() - 5000,
    offlineSince: Date.now() - 215000,
    reconnectAttempt: 0,
    ...overrides,
  };
}

function hostListedStrict(overrides = {}) {
  return {
    id: 's-strict',
    sessionType: 'serial',
    path: 'COM7',
    baudRate: 115200,
    kind: 'native',
    stableId: 'COM7',
    state: 'open',
    presence: 'online',
    ...overrides,
  };
}

function streamOf(booted, sessionId) {
  const socket = booted.sockets.find(item => item.path.includes(`sessionId=${sessionId}`));
  assert.ok(socket, `missing stream for ${sessionId}`);
  return socket;
}

function paneOf(tree, sessionId) {
  return byClass(tree, 'dsl-pane').find(node => node.props['data-dsl-pane'] === sessionId);
}

const streamSnapshot = (sessionId, path) => ({
  type: 'snapshot',
  session: { id: sessionId, path, baudRate: 115200 },
  lines: [],
  droppedLines: 0,
  streamSeq: 1,
  streamLines: 0,
  streamDroppedFrames: 0,
  streamDroppedLines: 0,
});

test('间歇设备离线：list 的 presence=offline 归一成等待设备，静默 3 秒不报数据流卡死；严格会话照旧报中断', async () => {
  const offlineSince = Date.now() - 215000;
  const router = makeRouter({
    'serialLog/session/list': {
      ok: true,
      value: { sessions: [hostListedIntermittent({ offlineSince }), hostListedStrict()] },
    },
  });
  const booted = await prepare(boot({ router }));
  booted.logModel.subscribe(() => {});

  // ⅲ 状态对齐：Host 报的是 open+offline 两轴，面板必须读成等待设备而不是已连接。
  const offline = sessionById(booted.logModel.getSnapshot(), 's-intermittent');
  assert.equal(offline.state, 'waiting-device');
  assert.equal(offline.presencePolicy, 'intermittent');
  assert.equal(offline.error, null);
  assert.ok(offline.offlineSince <= offlineSince, 'list 报的离线起点要保留');
  // 红线：严格会话的 state 不受 presence 两轴影响（它掉线是终态 error）。
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's-strict').state, 'connected');

  // 两条流各先到一帧，静默从这一刻起算（等待设备期间 Host 不再发 stats 心跳）。
  streamOf(booted, 's-intermittent').message(streamSnapshot('s-intermittent', 'COM20'));
  streamOf(booted, 's-strict').message(streamSnapshot('s-strict', 'COM7'));
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's-intermittent').streamSilentMs, 0);

  // 静默值由 1 s ticker 采样：等它真的越过阈值，而不是赌固定睡眠的长度。
  const strictSilentMs = await waitForStreamSilent(booted, 's-strict', 3000);

  // ⅰ 间歇 + presence offline + 3 秒无帧：等待/自动重连，不出「卡死」横幅。
  const waiting = sessionById(booted.logModel.getSnapshot(), 's-intermittent');
  assert.equal(waiting.state, 'waiting-device');
  assert.equal(waiting.streamSilentMs, 0, '等待设备不算数据流中断');
  const waitingPane = paneOf(renderPanel(booted, 'zh').tree, 's-intermittent');
  assert.ok(waitingPane, 'missing pane for s-intermittent');
  assert.equal(byClass(waitingPane, 'dsl-presence-stream-silent').length, 0);
  assert.equal(byClass(waitingPane, 'dsl-pane-error').length, 0);
  const waitingText = flattenText(waitingPane);
  assert.match(waitingText, /等待设备唤醒/);
  assert.match(waitingText, /已离线 3 分/);
  assert.doesNotMatch(waitingText, /数据流已中断|不会自己恢复|卡死/);

  // ⅱ 严格 + 3 秒无帧：红线不变，横幅照旧。
  assert.ok(strictSilentMs >= 3000, `silentMs=${strictSilentMs}`);
  // 只画当前会话的 pane：切到严格那条再断言，避免把「没渲染」当成「没提示」。
  booted.logModel.activateSession('s-strict');
  const strictPane = paneOf(renderPanel(booted, 'zh').tree, 's-strict');
  assert.ok(strictPane, 'missing pane for s-strict');
  assert.equal(byClass(strictPane, 'dsl-presence-stream-silent').length, 1);
  assert.match(flattenText(strictPane), /数据流已中断 \d+ 秒/);
});

test('间歇设备状态对齐：presence 回到 online 才归一回已连接，稀疏轮询不抹掉等待设备', async () => {
  let current = [hostListedIntermittent()];
  const router = makeRouter({
    'serialLog/session/list': () => ({ ok: true, value: { sessions: current } }),
  });
  const booted = await prepare(boot({ router }));
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's-intermittent').state, 'waiting-device');

  // 稀疏轮询（不带 state/presence）不许把等待设备改回已连接。
  current = [{ id: 's-intermittent', path: 'COM20', baudRate: 115200, kind: 'native', stableId: 'USB\\VID_303A&PID_1001' }];
  await booted.logModel.refreshSessions();
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's-intermittent').state, 'waiting-device');

  // 设备回来：同一会话 state 仍是 open，只有 presence 回 online。
  current = [hostListedIntermittent({
    path: 'COM21',
    presence: 'online',
    offlineSince: null,
    lastSeen: Date.now(),
  })];
  await booted.logModel.refreshSessions();
  const restored = sessionById(booted.logModel.getSnapshot(), 's-intermittent');
  assert.equal(restored.state, 'connected');
  assert.equal(restored.path, 'COM21');
  assert.notEqual(restored.restoredAt, null, '恢复横幅走既有等待设备 → 已连接路径');

  // 再来一次离线：仍按两轴归一成等待设备，不是「已连接但没数据」。
  // 同一次回答里带上一条严格会话：presence 两轴只对 intermittent 生效，严格会话的
  // 状态一字不改（红线）——它的掉线由 Host 落成终态 error，不由面板猜。
  current = [
    hostListedIntermittent({ presence: 'offline', offlineSince: Date.now() - 1000 }),
    hostListedStrict({ presence: 'offline' }),
  ];
  await booted.logModel.refreshSessions();
  const snapshot = booted.logModel.getSnapshot();
  assert.equal(sessionById(snapshot, 's-intermittent').state, 'waiting-device');
  assert.equal(sessionById(snapshot, 's-strict').state, 'connected', '严格会话不受 presence 影响');
});
