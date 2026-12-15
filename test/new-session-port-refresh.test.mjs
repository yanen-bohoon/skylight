import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PortListModel } from '../client-src/model/port-list-model.js';
import { SerialLogModel } from '../client-src/model/serial-log-model.js';
import { SerialLogSettingsStore } from '../client-src/model/serial-log-settings-store.js';
import { SerialLogHistoryStore } from '../client-src/model/serial-log-history-store.js';
import { PORT_POLL_INTERVAL_MS } from '../client-src/lib/model-constants.js';

function createStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function port(path, kind = 'native') {
  return { path, name: path, kind, stableId: path };
}

function createFakeTimers() {
  let nextId = 1;
  const intervals = new Map();
  const timers = {
    setInterval(callback, ms) {
      const id = nextId++;
      const handle = { id, unrefed: false, unref() { this.unrefed = true; } };
      intervals.set(id, { callback, ms, handle });
      return handle;
    },
    clearInterval(handle) {
      if (handle !== null && handle !== undefined) intervals.delete(handle.id);
    },
  };
  return {
    timers,
    intervals,
    tickAll() {
      for (const entry of [...intervals.values()]) entry.callback();
    },
  };
}

function createWorkbench(loadPorts, fakeTimers, overrides = {}) {
  const portModel = new PortListModel(loadPorts, () => 1000, fakeTimers.timers);
  const model = new SerialLogModel({
    portModel,
    openSession: async () => ({ ok: false, error: { code: 'test/not-open', message: 'test' } }),
    closeSession: async () => ({ ok: true }),
    transport: {
      rpc: async () => ({ ok: false, error: { code: 'transport/not-connected', message: 'test seam' } }),
      events: () => ({ socket: { addEventListener() {}, close() {} }, close() {} }),
      stream: () => ({ socket: { addEventListener() {}, close() {} }, close() {} }),
    },
    settingsStore: new SerialLogSettingsStore(createStorage()),
    historyStore: new SerialLogHistoryStore(createStorage()),
    now: () => 1000,
    ...overrides,
  });
  return { portModel, model };
}

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() >= deadline) throw new Error(`waitFor: timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => { setImmediate(resolve); });
  }
}

test('opening the new-session dialog refreshes ports immediately and starts the poller', async () => {
  let ports = [port('COM18')];
  let loads = 0;
  const fake = createFakeTimers();
  const { model } = createWorkbench(async () => {
    loads += 1;
    return { ok: true, value: { ports } };
  }, fake);

  await model.refreshPorts();
  assert.equal(loads, 1);

  ports = [port('COM18'), port('COM19')];
  assert.equal(model.newSession(), 'new-session');
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM19'));
  assert.ok(loads >= 2, 'opening the dialog triggers a fresh ports.list call');
  assert.equal(fake.intervals.size, 1, 'the dialog starts exactly one poller');
  const [timer] = [...fake.intervals.values()];
  assert.equal(timer.ms, PORT_POLL_INTERVAL_MS);
  assert.equal(timer.handle.unrefed, true, 'the interval is unref-ed so it cannot hold the process open');

  model.dispose();
  assert.equal(fake.intervals.size, 0);
});

test('openNewSession and entering the COM step also refresh ports', async () => {
  let ports = [port('COM18')];
  let loads = 0;
  const fake = createFakeTimers();
  const { model } = createWorkbench(async () => {
    loads += 1;
    return { ok: true, value: { ports } };
  }, fake);

  await model.refreshPorts();
  ports = [port('COM18'), port('COM20')];
  model.openNewSession();
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM20')
    && model.getSnapshot().portsStatus === 'ready');
  assert.equal(loads, 2);

  model.closeNewSession();
  ports = [port('COM18'), port('COM20'), port('COM21')];
  model.newSession();
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM21'));
  assert.ok(loads >= 3);
  ports = [port('COM18'), port('COM20'), port('COM21'), port('COM22')];
  model.chooseNewSessionKind('com');
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM22'));
  assert.ok(loads >= 4);
  model.dispose();
});

test('polling while the dialog is open discovers plugged ports, drops unplugged ones and keeps the draft', async () => {
  let ports = [port('COM18')];
  let loads = 0;
  const fake = createFakeTimers();
  const { model } = createWorkbench(async () => {
    loads += 1;
    return { ok: true, value: { ports } };
  }, fake);

  await model.refreshPorts();
  const unsubscribe = model.subscribe(() => {});
  ports = [port('COM18'), port('COM20')];
  model.newSession();
  model.chooseNewSessionKind('com');
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM20') && fake.intervals.size === 1);
  model.selectNewSessionPort('COM18');
  let card = model.getSnapshot().sessionCards.find((item) => item.cardId === 'new-session');
  assert.equal(card.path, 'COM18');

  ports = [port('COM19')];
  fake.tickAll();
  await waitFor(() => {
    const snapshot = model.getSnapshot();
    return snapshot.ports.length === 1 && snapshot.ports[0].path === 'COM19';
  });
  const snapshot = model.getSnapshot();
  assert.equal(snapshot.ports.some((item) => item.path === 'COM18'), false, 'unplugged port leaves the list');
  assert.equal(snapshot.ports.some((item) => item.path === 'COM19'), true, 'plugged port enters the list');
  card = snapshot.sessionCards.find((item) => item.cardId === 'new-session');
  assert.equal(card.path, 'COM18', 'polling does not clear the selected port');
  assert.equal(card.error, null, 'polling does not surface a validation error');

  model.closeNewSession();
  assert.equal(fake.intervals.size, 0, 'closing the dialog stops polling');
  unsubscribe();
  model.dispose();
});

test('a poll tick while a ports refresh is in flight does not stack requests', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let loads = 0;
  const fake = createFakeTimers();
  const { model } = createWorkbench(() => {
    loads += 1;
    if (loads === 1) return Promise.resolve({ ok: true, value: { ports: [port('COM18')] } });
    return pending;
  }, fake);

  await model.refreshPorts();
  model.newSession();
  await waitFor(() => fake.intervals.size === 1);
  fake.tickAll();
  fake.tickAll();
  await waitFor(() => loads === 2);
  assert.equal(loads, 2, 'the in-flight refresh is reused instead of stacking another request');

  release({ ok: true, value: { ports: [port('COM18'), port('COM22')] } });
  await waitFor(() => model.getSnapshot().ports.some((item) => item.path === 'COM22'));
  model.closeNewSession();
  model.dispose();
});

test('closing the dialog, unsubscribing the last panel or disposing stops the port poller', async () => {
  const fake = createFakeTimers();
  const { portModel, model } = createWorkbench(async () => ({
    ok: true,
    value: { ports: [port('COM18')] },
  }), fake);

  const unsubscribe = model.subscribe(() => {});
  model.newSession();
  await waitFor(() => fake.intervals.size === 1);
  model.closeNewSession();
  assert.equal(fake.intervals.size, 0, 'closing the dialog stops the poller');

  model.newSession();
  assert.equal(fake.intervals.size, 1, 'reopening starts a fresh poller');
  unsubscribe();
  assert.equal(fake.intervals.size, 0, 'unsubscribing the last panel listener stops the poller');

  const unsubscribeAgain = model.subscribe(() => {});
  assert.equal(fake.intervals.size, 1, 'remounting with the dialog still open resumes polling');
  model.dispose();
  assert.equal(fake.intervals.size, 0, 'disposing the model stops the poller');
  unsubscribeAgain();
  portModel.dispose();
  assert.equal(fake.intervals.size, 0);
});
