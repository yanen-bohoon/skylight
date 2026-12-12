import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EMPTY_SESSION_VIEW,
  buildSessionView,
  createEmptySessionView,
} from '../client-src/model/session-view.js';
import { EMPTY_SERIAL_SNAPSHOT } from '../client-src/lib/snapshots.js';
import { EMPTY_LINES } from '../client-src/lib/settings-constants.js';
import { boot, makeRouter, prepare, sessionList } from './client-harness.mjs';

/**
 * 会话视图的权威性：形状只由 `session-view.js` 定义一次。
 *
 * 这三条用例看守的是形状契约，不是某个内部实现细节：
 * - 空视图与 `buildSessionView` 的键集必须一致，否则空态会悄悄少字段；
 * - 同义字段只留一个名字，避免「两个都对、改一个漏一个」；
 * - `getSnapshot()` 顶层就是当前视图本身，而不是第二份手抄字段表。
 */
const VIEW_OPTIONS = { portFor: () => null, offlineDurationMs: () => 0 };

function record(overrides = {}) {
  return {
    id: 's1',
    transport: 'serial',
    path: 'COM18',
    label: '',
    baudRate: 115200,
    kind: 'native',
    stableId: 'COM18',
    presencePolicy: 'strict',
    absenceTimeoutMs: 0,
    reconnectDelaysMs: [250, 500],
    lastSeen: null,
    offlineSince: null,
    reconnectAttempt: null,
    restoredAt: null,
    restoredFromPath: '',
    state: 'connected',
    statusMessage: '',
    streamFrozen: false,
    frozenFrames: 0,
    frozenReconcile: null,
    closeFailure: null,
    error: null,
    external: false,
    socket: null,
    lines: EMPTY_LINES,
    paused: false,
    pendingLineCount: 0,
    autoScroll: true,
    hexView: false,
    logScrollTop: 0,
    logViewportHeight: 0,
    logRowHeight: 27,
    logTrimToken: 0,
    logFollow: true,
    droppedLines: 0,
    streamGapLines: 0,
    streamSilentMs: 0,
    streamStateStale: false,
    bytesPerSecond: 0,
    linesPerSecond: 0,
    rawMode: false,
    levelFilter: new Set(),
    tagFilter: '',
    tagMode: 'prefix',
    includeFilter: '',
    excludeFilter: '',
    search: '',
    selected: new Set(),
    copyStatus: '',
    filtersOpen: false,
    searchOpen: false,
    sendDraft: {
      text: '',
      mode: 'text',
      lineEnding: 'CRLF',
      encoding: 'UTF-8',
      charset: 'UTF-8',
      status: '',
      error: '',
      bytesWritten: null,
    },
    sendStatus: '',
    sendError: '',
    lastBytesWritten: null,
    dataBits: 8,
    parity: 'none',
    stopBits: 1,
    flow: 'none',
    rts: false,
    dtr: false,
    autoReconnect: true,
    maxLines: 100000,
    ...overrides,
  };
}

test('会话视图只有一份形状：空视图与构建出的视图键集一致', () => {
  const view = buildSessionView(record(), VIEW_OPTIONS);
  assert.deepEqual(Object.keys(view).sort(), Object.keys(EMPTY_SESSION_VIEW).sort());
  assert.equal(createEmptySessionView(), EMPTY_SESSION_VIEW, '空视图是同一个冻结对象，不是两份相等副本');
  assert.deepEqual(
    Object.keys(EMPTY_SERIAL_SNAPSHOT).filter(key => key in EMPTY_SESSION_VIEW).sort(),
    Object.keys(EMPTY_SESSION_VIEW).sort(),
    '空快照复合了视图的全部字段',
  );
  for (const key of Object.keys(EMPTY_SESSION_VIEW)) {
    assert.equal(EMPTY_SERIAL_SNAPSHOT[key], EMPTY_SESSION_VIEW[key], `EMPTY_SERIAL_SNAPSHOT.${key} 来自空视图`);
  }
});

test('同义字段只剩一个名字', () => {
  const view = buildSessionView(record({ levelFilter: new Set(['E']), external: true }), VIEW_OPTIONS);
  assert.deepEqual([...view.levelFilter], ['E']);
  assert.equal('levels' in view, false, 'levelFilter 与 levels 只留 levelFilter');
  assert.equal(view.external, true);
  assert.equal('externalSessionAttached' in view, false, 'external 与 externalSessionAttached 只留 external');
});

test('getSnapshot 顶层直接展开当前会话视图', async () => {
  const booted = await prepare(boot({
    router: makeRouter({
      'serialLog/session/list': { ok: true, value: { sessions: sessionList(['s1', 's2']) } },
    }),
  }));
  const snapshot = booted.logModel.getSnapshot();
  const active = snapshot.sessions.find(item => item.id === snapshot.activeSessionId);
  assert.ok(active, '有活动会话');
  // 不抽查几个键：快照顶层必须展开**整份**当前视图，键集合与空视图完全一致。
  const viewKeys = Object.keys(EMPTY_SESSION_VIEW);
  assert.deepEqual(Object.keys(active).sort(), [...viewKeys].sort(), '会话视图与空视图键集完全一致');
  assert.deepEqual(
    Object.keys(snapshot).filter(key => viewKeys.includes(key)).sort(),
    [...viewKeys].sort(),
    '快照顶层必须覆盖当前视图的全部字段（少一个就是第二份手抄字段表）',
  );
  for (const key of viewKeys) {
    assert.equal(snapshot[key], active[key], `snapshot.${key} 必须是当前视图的字段`);
  }
  assert.equal(snapshot.external, active.external);
  assert.equal(snapshot.state, active.state);
  assert.equal('levels' in snapshot, false);
  assert.equal('externalSessionAttached' in snapshot, false);
});

test('没有活动会话时，快照顶层就是空视图', async () => {
  const booted = await prepare(boot({
    router: makeRouter({ 'serialLog/session/list': { ok: true, value: { sessions: [] } } }),
  }));
  const snapshot = booted.logModel.getSnapshot();
  assert.equal(snapshot.sessions.length, 0);
  // 空态也必须是整份视图，而不是少了字段的近似物。
  const viewKeys = Object.keys(EMPTY_SESSION_VIEW);
  assert.deepEqual(
    Object.keys(snapshot).filter(key => viewKeys.includes(key)).sort(),
    [...viewKeys].sort(),
    '空快照要展开空视图的全部字段',
  );
  // 快照来自 bundle 内部的空视图，与上面测试直接 import 的源码模块不是同一个
  // realm；这里核对「空快照的会话字段互相是同一个对象」，即确实从一份空视图展开。
  assert.equal(snapshot.lines, snapshot.visibleLines);
  assert.equal(snapshot.levelFilter, snapshot.lines);
  assert.equal(snapshot.selectedLineIds, snapshot.lines);
  assert.equal(snapshot.lineCount, 0);
  assert.equal(snapshot.state, 'idle');
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.external, false);
  assert.equal('levels' in snapshot, false);
  assert.equal('externalSessionAttached' in snapshot, false);
});
