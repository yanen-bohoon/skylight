import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_WAIT_CODES, DEVICE_WAIT_STATUS, deviceWaitStatus } from '../host/device-wait.js';
import { createSerialSessionTool } from '../host/session-tool.js';
import { createSerialFlashTool } from '../host/flash-tool.js';
import { createSerialLogTool } from '../host/agent-tool.js';

/**
 * 「等设备上线」只有一张表：状态 → 结论，结论 → 码。三个入口（serial_session
 * wait-online / serial_flash / serial_log wait）等多久、说什么话各不相同——这些
 * 是这个文件要钉住的部分：同一状态在三处给出同一个结论，同一结论在三处给出同一个码。
 */

test('deviceWaitStatus: 一个状态只有一个结论', () => {
  assert.equal(deviceWaitStatus(null), DEVICE_WAIT_STATUS.online);
  assert.equal(deviceWaitStatus(undefined), DEVICE_WAIT_STATUS.online);
  assert.equal(deviceWaitStatus('connected'), DEVICE_WAIT_STATUS.online);

  for (const state of ['waiting-device', 'connecting', 'reconnecting', 'error']) {
    assert.equal(deviceWaitStatus(state), DEVICE_WAIT_STATUS.offline, state);
  }
  assert.equal(deviceWaitStatus('ambiguous'), DEVICE_WAIT_STATUS.ambiguous);
  // 烧录窗口挂起的是物理通道，不是设备；会话已经没了是另一件事。
  for (const state of ['flashing', 'resuming']) {
    assert.equal(deviceWaitStatus(state), DEVICE_WAIT_STATUS.suspended, state);
  }
  for (const state of ['disconnected', 'closed', 'some-future-state']) {
    assert.equal(deviceWaitStatus(state), DEVICE_WAIT_STATUS.unknown, state);
  }
});

test('DEVICE_WAIT_CODES: 三个码的取值就是既有契约', () => {
  assert.deepEqual(DEVICE_WAIT_CODES, {
    offline: 'device/offline',
    timeout: 'device/timeout',
    ambiguous: 'device/ambiguous',
  });
  assert.equal(Object.isFrozen(DEVICE_WAIT_CODES), true);
});

/* ------------------------------------------------------------------ */
/* serial_flash：waitForDeviceMs=0 / 超时 / 多设备歧义                  */
/* ------------------------------------------------------------------ */

function flashTool({ state = 'connected', waitOnline = null } = {}) {
  let current = state;
  const session = {
    getInfo: () => ({
      id: 'flash-session',
      path: current === 'waiting-device' ? '' : 'COM7',
      baudRate: 115200,
      stableId: 'dw-stable',
      state: current,
    }),
    getState: () => current,
    async waitForOnline() {
      if (waitOnline === null) return { online: false, timeout: true, state: current };
      return waitOnline((next) => {
        current = next;
      });
    },
  };
  const process = { calls: 0 };
  return createSerialFlashTool({
    service: {
      findSerialSession: () => session,
      async withFlashSuspended(_label, work) {
        return work({ output: () => {}, event: () => {}, markDeviceLost: () => {} });
      },
    },
    processRunner: async () => {
      process.calls += 1;
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    fileSystem: {
      async stat() {
        return { isFile: () => true, size: 4 };
      },
      async readFile() {
        return Buffer.from('firmware');
      },
    },
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });
}

test('serial_flash: waitForDeviceMs=0 对离线设备立即报 device/offline，不碰串口', async () => {
  const tool = flashTool({ state: 'waiting-device' });
  const result = await tool.execute({ action: 'probe', sessionId: 'flash-session' }, { scope: { level: 'project', projectKey: 'test-project' } });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, DEVICE_WAIT_CODES.offline);
  assert.equal(result.state, 'waiting-device');
});

test('serial_flash: 等不到设备报 device/timeout，文案带等了多少毫秒', async () => {
  const tool = flashTool({ state: 'reconnecting' });
  const result = await tool.execute({ action: 'probe', sessionId: 'flash-session', waitForDeviceMs: 50 }, { scope: { level: 'project', projectKey: 'test-project' } });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, DEVICE_WAIT_CODES.timeout);
  assert.match(result.error.message, /50ms/);
});

test('serial_flash: 多设备歧义报 device/ambiguous，等下去也一样', async () => {
  for (const waitForDeviceMs of [undefined, 5000]) {
    const tool = flashTool({ state: 'ambiguous' });
    const result = await tool.execute({ action: 'probe', sessionId: 'flash-session', waitForDeviceMs }, { scope: { level: 'project', projectKey: 'test-project' } });
    assert.equal(result.ok, false, String(waitForDeviceMs));
    assert.equal(result.error.code, DEVICE_WAIT_CODES.ambiguous);
    assert.equal(result.state, 'ambiguous');
  }
});

/* ------------------------------------------------------------------ */
/* serial_session wait-online：等不到 / 等不了 / 歧义                  */
/* ------------------------------------------------------------------ */

function waitingSession({ state = 'waiting-device', onWait = null } = {}) {
  return {
    state,
    waitCalls: [],
    getInfo() {
      return { id: 'session-pending', path: 'COM18', baudRate: 115200, stableId: 'dw-stable', state: this.state };
    },
    getState() {
      return this.state;
    },
    async waitForOnline(options) {
      this.waitCalls.push(options);
      return onWait === null ? { online: false, timeout: true, state: this.state } : onWait(this);
    },
  };
}

function sessionTool(session) {
  return createSerialSessionTool({ service: { findSerialSession: () => session } });
}

test('serial_session wait-online: 已经在线时不进等待', async () => {
  const session = waitingSession({ state: 'connected' });
  const result = await sessionTool(session).execute({ action: 'wait-online', timeoutMs: 1000 }, {});

  assert.equal(result.ok, true);
  assert.equal(result.online, true);
  assert.equal(session.waitCalls.length, 0);
});

test('serial_session wait-online: 超时照旧是有界结果，不是错误', async () => {
  const session = waitingSession({ state: 'waiting-device' });
  const result = await sessionTool(session).execute({ action: 'wait-online', timeoutMs: 1000 }, {});

  assert.equal(result.ok, true);
  assert.equal(result.online, false);
  assert.equal(result.timeout, true);
  assert.equal(result.state, 'waiting-device');
  assert.equal(session.waitCalls[0].timeoutMs, 1000, 'wait-online 用 timeoutMs，不是 open 的 waitForDeviceMs');
});

test('serial_session wait-online: 歧义与「等不了」各自报既有的码', async () => {
  const ambiguous = waitingSession({
    onWait: async () => {
      throw Object.assign(new Error('multiple matches'), { code: DEVICE_WAIT_CODES.ambiguous });
    },
  });
  const ambiguousResult = await sessionTool(ambiguous).execute({ action: 'wait-online', timeoutMs: 1000 }, {});
  assert.equal(ambiguousResult.error.code, DEVICE_WAIT_CODES.ambiguous);

  const unsupported = waitingSession();
  delete unsupported.waitForOnline;
  const unsupportedResult = await sessionTool(unsupported).execute({ action: 'wait-online', timeoutMs: 1000 }, {});
  assert.equal(unsupportedResult.error.code, DEVICE_WAIT_CODES.offline);
});

/* ------------------------------------------------------------------ */
/* serial_log wait：离线不吃缓冲行 / 歧义 / 超时帧                      */
/* ------------------------------------------------------------------ */

function logSession({ state = 'waiting-device' } = {}) {
  const listeners = new Set();
  return {
    state,
    getState() {
      return this.state;
    },
    getInfo() {
      return { id: 'log-session', path: 'COM18', baudRate: 115200, stableId: 'dw-stable', state: this.state };
    },
    getSnapshot() {
      return { type: 'snapshot', session: this.getInfo(), lines: [], droppedLines: 0 };
    },
    getStats() {
      return { totalBytes: 0, totalLines: 0, currentBufferLines: 0, currentBufferBytes: 0, droppedLines: 0 };
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(this.getSnapshot());
      return () => listeners.delete(listener);
    },
    emit(frame) {
      for (const listener of [...listeners]) listener(frame);
    },
  };
}

function logTool(session) {
  return createSerialLogTool({ service: { findSerialSession: () => session }, catalog: { list: async () => [] } });
}

test('serial_log wait: 歧义会话立即报 device/ambiguous', async () => {
  const result = await logTool(logSession({ state: 'ambiguous' })).execute({ action: 'wait', query: 'x', timeoutMs: 1000 }, {});
  assert.equal(result.error.code, DEVICE_WAIT_CODES.ambiguous);
});

test('serial_log wait: 设备超时的状态帧报 device/timeout', async () => {
  const session = logSession({ state: 'waiting-device' });
  const pending = logTool(session).execute({ action: 'wait', query: 'x', waitForDevice: true, timeoutMs: 1000 }, {});
  await new Promise((resolve) => setTimeout(resolve, 0));
  session.emit({ type: 'state', state: 'error', code: DEVICE_WAIT_CODES.timeout, message: '设备离线超时' });

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.error.code, DEVICE_WAIT_CODES.timeout);
  assert.equal(result.error.message, '设备离线超时');
});
