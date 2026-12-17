import { test } from 'node:test';
import assert from 'node:assert/strict';
import { actionHarness } from './action-harness.mjs';

function pendingSessionInfo(options) {
  return {
    id: 'session-pending',
    path: options.path ?? '',
    baudRate: options.baudRate,
    stableId: options.stableId,
    presencePolicy: 'intermittent',
    state: 'waiting-device',
    lastSeen: null,
    offlineSince: 1234,
    reconnectAttempt: 0,
  };
}

test('serial.open forwards intermittent presence options to the service', async () => {
  let openedOptions = null;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open(options) {
          openedOptions = options;
          return { getInfo: () => pendingSessionInfo(options) };
        },
        async close() {},
      },
    },
  });

  const result = await call('serial.open', {
    path: ' COM18 ',
    baudRate: 115200,
    stableId: ' rpc-stable-1 ',
    presencePolicy: 'intermittent',
    absenceTimeoutMs: 0,
    reconnectDelaysMs: [10, 20, 40],
    waitForDeviceMs: 0,
  });

  assert.deepEqual(openedOptions, {
    path: 'COM18',
    baudRate: 115200,
    stableId: 'rpc-stable-1',
    presencePolicy: 'intermittent',
    absenceTimeoutMs: 0,
    reconnectDelaysMs: [10, 20, 40],
    waitForDeviceMs: 0,
    channel: 'panel',
    scope: { level: 'global' },
  });
  assert.deepEqual(result, {
    ok: true,
    value: {
      session: {
        id: 'session-pending',
        path: 'COM18',
        baudRate: 115200,
        stableId: 'rpc-stable-1',
        presencePolicy: 'intermittent',
        state: 'waiting-device',
        lastSeen: null,
        offlineSince: 1234,
        reconnectAttempt: 0,
      },
    },
  });
});

test('serial.open allows an intermittent open without a port path but keeps strict path validation', async () => {
  let openedOptions = null;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open(options) {
          openedOptions = options;
          return { getInfo: () => pendingSessionInfo(options) };
        },
      },
    },
  });

  const result = await call('serial.open', {
    baudRate: 115200,
    stableId: 'rpc-stable-nopath',
    presencePolicy: 'intermittent',
    waitForDeviceMs: 0,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(openedOptions, {
    baudRate: 115200,
    stableId: 'rpc-stable-nopath',
    presencePolicy: 'intermittent',
    waitForDeviceMs: 0,
    channel: 'panel',
    scope: { level: 'global' },
  });
  assert.equal(result.value.session.path, '');
  assert.equal(result.value.session.state, 'waiting-device');

  const strict = await call('serial.open', { baudRate: 115200 });
  assert.equal(strict.ok, false);
  assert.equal(strict.error.code, 'session/validation-failed');
});

test('serial.open rejects invalid presence options before touching the service', async () => {
  let called = false;
  const { call } = actionHarness({
    services: {
      sessions: {
        async open() {
          called = true;
          throw new Error('must not be called');
        },
      },
    },
  });

  const invalidPayloads = [
    { path: 'COM3', baudRate: 115200, presencePolicy: 'intermittent' },
    { path: 'COM3', baudRate: 115200, presencePolicy: 'sleepy', stableId: 'x' },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', absenceTimeoutMs: -1 },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', absenceTimeoutMs: 1.5 },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', waitForDeviceMs: -5 },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', waitForDeviceMs: '0' },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', reconnectDelaysMs: [] },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', reconnectDelaysMs: 'fast' },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', reconnectDelaysMs: [10, -1] },
    { path: 'COM3', baudRate: 115200, stableId: 'x', presencePolicy: 'intermittent', reconnectDelaysMs: [10, '20'] },
    { path: 'COM3', baudRate: 115200, stableId: 42, presencePolicy: 'intermittent' },
  ];

  for (const payload of invalidPayloads) {
    const result = await call('serial.open', payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(result.error.code, 'session/validation-failed', JSON.stringify(payload));
  }
  assert.equal(called, false);
});

test('serial.open passes device/* codes through for offline, timeout, and ambiguous results', async () => {
  for (const code of ['device/offline', 'device/timeout', 'device/ambiguous']) {
    const { call } = actionHarness({
      services: {
        sessions: {
          async open() {
            throw Object.assign(new Error(`offline: ${code}`), { code });
          },
        },
      },
    });
    const result = await call('serial.open', {
      path: 'COM3',
      baudRate: 115200,
      stableId: 'rpc-stable-code',
      presencePolicy: 'intermittent',
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, code);
    assert.match(result.error.message, /offline/);
  }
});

test('serial.write passes device/* codes through; sessions.close keeps the session/ family', async () => {
  const serialSession = { id: 's1', sessionType: 'serial', state: 'open' };
  const write = actionHarness({
    services: {
      sessions: {
        listSessions: () => [serialSession],
        async write() {
          throw Object.assign(new Error('waiting for the device'), { code: 'device/offline' });
        },
      },
    },
  });
  const writeResult = await write.call('serial.write', { sessionId: 's1', data: 'AT' });
  assert.equal(writeResult.ok, false);
  assert.equal(writeResult.error.code, 'device/offline');

  // §4.4 B：`sessions.close` 的失败码收窄到 session/ 一族，device/* 折成兜底码。
  // 旧扁平 RPC 曾原样透传 device/*，动作面契约不保留这条；断言按冻结口径钉住。
  const close = actionHarness({
    services: {
      sessions: {
        listSessions: () => [serialSession],
        async close() {
          throw Object.assign(new Error('ambiguous device'), { code: 'device/ambiguous' });
        },
      },
    },
  });
  const closeResult = await close.call('sessions.close', { sessionId: 's1' });
  assert.equal(closeResult.ok, false);
  assert.equal(closeResult.error.code, 'session/close-failed');
});

test('sessions.list passes intermittent presence fields through unchanged', async () => {
  const sessions = [{
    id: 'session-pending',
    path: 'COM18',
    baudRate: 115200,
    kind: 'native',
    state: 'waiting-device',
    stableId: 'rpc-stable-list',
    presencePolicy: 'intermittent',
    lastSeen: null,
    offlineSince: 1234,
    reconnectAttempt: 2,
  }];
  const { call, tokenForProject } = actionHarness({
    services: {
      sessions: {
        listSessions: () => sessions,
      },
    },
  });

  const result = await call('sessions.list', {}, { token: tokenForProject('uncategorized') });
  assert.deepEqual(result, { ok: true, value: { projectKey: 'uncategorized', sessions } });
});