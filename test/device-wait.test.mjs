import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_WAIT_CODES, DEVICE_WAIT_STATUS, deviceWaitStatus } from '../host/device-wait.js';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';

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
  const result = await tool.execute({ action: 'probe', devSessionId: 'flash-session' }, { scope: { level: 'project', projectKey: 'test-project' } });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, DEVICE_WAIT_CODES.offline);
  assert.equal(result.state, 'waiting-device');
});

test('serial_flash: 等不到设备报 device/timeout，文案带等了多少毫秒', async () => {
  const tool = flashTool({ state: 'reconnecting' });
  const result = await tool.execute({ action: 'probe', devSessionId: 'flash-session', waitForDeviceMs: 50 }, { scope: { level: 'project', projectKey: 'test-project' } });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, DEVICE_WAIT_CODES.timeout);
  assert.match(result.error.message, /50ms/);
});

test('serial_flash: 多设备歧义报 device/ambiguous，等下去也一样', async () => {
  for (const waitForDeviceMs of [undefined, 5000]) {
    const tool = flashTool({ state: 'ambiguous' });
    const result = await tool.execute({ action: 'probe', devSessionId: 'flash-session', waitForDeviceMs }, { scope: { level: 'project', projectKey: 'test-project' } });
    assert.equal(result.ok, false, String(waitForDeviceMs));
    assert.equal(result.error.code, DEVICE_WAIT_CODES.ambiguous);
    assert.equal(result.state, 'ambiguous');
  }
});
