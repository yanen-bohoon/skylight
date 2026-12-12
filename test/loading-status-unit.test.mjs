import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ArchiveViewerModel } from '../client-src/model/archive-viewer-model.js';
import { HistoryBrowserModel } from '../client-src/model/history-browser-model.js';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function pageOf(records, eof = true) {
  const text = records.map(record => `${JSON.stringify(record)}\n`).join('');
  return {
    ok: true,
    value: {
      bytes: Buffer.from(text, 'utf8').toString('base64'),
      eof,
      nextOffsetBytes: text.length,
      badLines: 0,
    },
  };
}

// ─── ArchiveViewerModel：五态 ─────────────────────────────────────────────────────

test('ArchiveViewerModel: status is the one loading conclusion (idle/loading/ready-empty/ready/error)', async () => {
  const idle = new ArchiveViewerModel();
  assert.equal(idle.getSnapshot().status, 'idle');
  assert.equal(Object.prototype.hasOwnProperty.call(idle.getSnapshot(), 'loading'), false, 'the loading boolean is gone');

  const pending = deferred();
  const model = new ArchiveViewerModel({ fetchPage: () => pending.promise });
  const opening = model.open({ sessionId: 's1' });
  assert.equal(model.getSnapshot().status, 'loading');
  pending.resolve(pageOf([]));
  await opening;
  assert.equal(model.getSnapshot().status, 'ready-empty');
  assert.equal(model.getSnapshot().eof, true);
});

test('ArchiveViewerModel: a page with lines ends in ready; a failed page ends in error', async () => {
  const ready = new ArchiveViewerModel({
    fetchPage: async () => pageOf([{ t: 1, s: 'rx', x: 'hi\n' }], false),
  });
  await ready.open({ sessionId: 's1' });
  assert.equal(ready.getSnapshot().status, 'ready');
  assert.equal(ready.getSnapshot().loadedLines, 1);

  const failing = new ArchiveViewerModel({
    fetchPage: async () => { throw new Error('io'); },
  });
  await failing.open({ sessionId: 's1' });
  assert.equal(failing.getSnapshot().status, 'error');
  assert.equal(failing.getSnapshot().eof, true);
  assert.match(failing.getSnapshot().error, /log-read-failed/);
});

test('ArchiveViewerModel: loading a further page keeps status loading and returns to ready', async () => {
  let resolveSecond;
  let page = 0;
  const model = new ArchiveViewerModel({
    fetchPage: () => {
      page += 1;
      if (page === 1) return Promise.resolve(pageOf([{ t: 1, s: 'rx', x: 'hi\n' }], false));
      return new Promise((resolve) => { resolveSecond = resolve; });
    },
  });
  await model.open({ sessionId: 's1' });
  assert.equal(model.getSnapshot().status, 'ready');
  const more = model.loadMore();
  assert.equal(model.getSnapshot().status, 'loading');
  resolveSecond(pageOf([{ t: 2, s: 'rx', x: 'again\n' }]));
  await more;
  assert.equal(model.getSnapshot().status, 'ready');
  assert.equal(model.getSnapshot().loadedLines, 2);
});

// ─── HistoryBrowserModel：一个状态值，不再是一把布尔 ──────────────────────────────

function entry(key, overrides = {}) {
  return { key, transport: 'ssh', terminal: true, lastSessionId: `session-${key}`, ...overrides };
}

test('HistoryBrowserModel: status moves idle → loading → ready, and the dead booleans are gone', async () => {
  const pending = deferred();
  const model = new HistoryBrowserModel({
    entries: () => [entry('a')],
    fetchArchive: () => pending.promise,
  });

  model.open();
  assert.equal(model.getSnapshot().historyBrowser.status, 'loading');
  pending.resolve({ value: { archive: { sessionId: 'session-a' } } });
  await Promise.resolve();
  await Promise.resolve();
  const snapshot = model.getSnapshot().historyBrowser;
  assert.equal(snapshot.status, 'ready');
  for (const dead of ['loading', 'logArchiveLoaded', 'logArchiveLoading', 'deletedLedgerLoaded']) {
    assert.equal(Object.prototype.hasOwnProperty.call(snapshot, dead), false, `${dead} must be gone`);
  }
  assert.equal(Object.prototype.hasOwnProperty.call(snapshot, 'error'), true, 'the error message itself stays for the error copy');
});

test('HistoryBrowserModel: status is idle without a selected archive and error after a failed fetch', async () => {
  const idle = new HistoryBrowserModel({
    entries: () => [entry('serial', { transport: 'serial', terminal: false })],
  });
  idle.open();
  await Promise.resolve();
  assert.equal(idle.getSnapshot().historyBrowser.status, 'idle');

  const failing = new HistoryBrowserModel({
    entries: () => [entry('a')],
    fetchArchive: async () => { throw new Error('gone'); },
  });
  failing.open();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(failing.getSnapshot().historyBrowser.status, 'error');
  assert.equal(typeof failing.getSnapshot().historyBrowser.error, 'string');
});

// ─── serial-log-model 的会话记录面板：也只有状态 ─────────────────────────────────

/**
 * 传输接缝（U23）：模型只认 `rpc / events / stream` 三个能力，测试也照这三条供给。
 * 不需要真连主机时 `stream()` 交回一条不动任何事件的假连接。
 */
function createSeam(socket = { addEventListener() {}, close() {} }) {
  return {
    rpc: async () => ({ ok: false, error: { code: 'transport/not-connected', message: 'test seam' } }),
    events: () => ({ socket, close() {} }),
    stream: () => ({ socket, close() {} }),
  };
}
function createModel(overrides = {}) {
  const portModel = {
    getSnapshot: () => ({
      status: 'ready',
      ports: [],
      error: null,
      selectedStableId: null,
      lastUpdated: null,
    }),
    subscribe: () => () => {},
    refresh: () => {},
  };
  return new SerialLogModel({
    portModel,
    openSession: async () => ({ ok: true }),
    closeSession: async () => ({ ok: true }),
    transport: createSeam(),
    settingsStore: new SerialLogSettingsStore(createStorage()),
    historyStore: new SerialLogHistoryStore(createStorage()),
    projectKey: 'io-workbench-default',
    now: () => 1000,
    ...overrides,
  });
}

function seedHistory(items) {
  const store = new SerialLogHistoryStore(createStorage());
  for (const item of items) store.remember(item);
  return store;
}

const HISTORY_LINE = Object.freeze({ text: 'boot', hostTime: null, source: null, kind: null });
const HISTORY_ENTRY = Object.freeze({
  key: 'serial:record',
  transport: 'serial',
  path: 'COM7',
  archivedAt: 1,
  lastSessionId: 's1',
  lines: [HISTORY_LINE],
});

test('serial-log-model: a project-scope switch republishes historyBrowser with a legal status and no loading key', () => {
  const model = createModel({ historyStore: seedHistory([HISTORY_ENTRY]) });
  // setDshSessionId 会清掉旧 projectKey，并走 #publishLight 的轻量快照。
  model.setDshSessionId('session-2');
  const { historyBrowser } = model.getSnapshot();
  assert.equal(
    Object.prototype.hasOwnProperty.call(historyBrowser, 'loading'),
    false,
    'the light publish must not bring the loading boolean back',
  );
  assert.ok(
    ['idle', 'loading', 'ready', 'error'].includes(historyBrowser.status),
    `status must stay one of the four legal values, got ${historyBrowser.status}`,
  );
  model.dispose();
});

test('serial-log-model: the history record sheet exposes loading/ready/ready-empty/error as one status', async () => {
  const pending = deferred();
  const loadingModel = createModel({
    historyStore: seedHistory([HISTORY_ENTRY]),
    terminalArchive: () => pending.promise,
  });
  const opening = loadingModel.openHistoryRecord('serial:record');
  assert.equal(loadingModel.getSnapshot().archiveView.status, 'loading');
  assert.equal(Object.prototype.hasOwnProperty.call(loadingModel.getSnapshot().archiveView, 'loading'), false);
  pending.resolve({ value: { archive: { lines: [{ text: 'hi' }] } } });
  await opening;
  assert.equal(loadingModel.getSnapshot().archiveView.status, 'ready');
  loadingModel.dispose();

  const emptyModel = createModel({
    historyStore: seedHistory([HISTORY_ENTRY]),
    terminalArchive: async () => ({ value: { archive: { lines: [], ansi: '' } } }),
  });
  await emptyModel.openHistoryRecord('serial:record');
  assert.equal(emptyModel.getSnapshot().archiveView.status, 'ready-empty');
  emptyModel.dispose();

  const failingModel = createModel({
    historyStore: seedHistory([HISTORY_ENTRY]),
    terminalArchive: async () => { throw new Error('gone'); },
  });
  await failingModel.openHistoryRecord('serial:record');
  assert.equal(failingModel.getSnapshot().archiveView.status, 'error');
  assert.equal(typeof failingModel.getSnapshot().archiveView.error, 'string');
  failingModel.dispose();
});
