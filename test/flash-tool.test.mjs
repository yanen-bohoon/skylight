import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSerialFlashTool } from './flash-tool-live-auth.mjs';
import { createSerialFlashTool as createRawSerialFlashTool } from '../host/flash-tool.js';
import { FLASH_LIVE_AUTH } from '../host/actions.js';
import { SerialLogService } from '../host/serial-service.js';

const FIRMWARE = Buffer.from('firmware-image');
const FLASH_SCOPE = Object.freeze({ level: 'project', projectKey: 'test-project' });
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');

function createFileSystem(files = { 'C:\\firmware.bin': FIRMWARE }) {
  return {
    async stat(path) {
      if (!(path in files)) {
        const error = new Error('file not found');
        error.code = 'ENOENT';
        throw error;
      }
      return {
        isFile: () => true,
        size: files[path].byteLength,
      };
    },
    async readFile(path) {
      if (!(path in files)) {
        const error = new Error('file not found');
        error.code = 'ENOENT';
        throw error;
      }
      return files[path];
    },
  };
}

function createProcessRunner() {
  const calls = [];
  const writePayloads = [];
  const queue = [];
  const runner = async (command, args, options) => {
    calls.push({ command, args, options });
    const wIdx = args.indexOf('write_flash');
    if (wIdx !== -1) writePayloads.push(readFileSync(args[wIdx + 2]));
    if (queue.length === 0) {
      if (args.includes('chip_id') || args.includes('flash_id')) {
        return { exitCode: 0, stdout: 'Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n', stderr: '' };
      }
      return { exitCode: 0, stdout: 'Hash of data verified.\n', stderr: '' };
    }
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  return { runner, calls, queue, writePayloads };
}

function createService() {
  const events = [];
  let active = true;
  let suspended = false;
  const session = {
    getInfo: () => ({ id: 'session-1', path: 'COM7', baudRate: 115200, stableId: 'USB\\TEST\\STABLE1', state: 'connected', generation: 1 }),
    getIdentity: () => ({ id: 'session-1', path: 'COM7', stableId: 'USB\\TEST\\STABLE1', generation: 1, state: 'connected' }),
  };
  const service = {
    findSerialSession: ({ sessionId, scope } = {}) => {
      if (!active || sessionId !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return session;
    },
    operationBindingOf: (id, { scope } = {}) => {
      if (!active || id !== 'session-1') return null;
      if (scope && scope.level !== 'project') return null;
      return { targetDeviceId: 'board-test', channelId: 'session-1:serial', generation: 1 };
    },
    isSuspended: () => suspended,
    async close(id) {
      events.push(`close:${id}`);
      active = false;
      return true;
    },
    // Pre-window annotations (plan, esptool missing) still go through here.
    appendWorkflowEvent(text, kind) {
      events.push(`workflow:${kind}:${text}`);
    },
    // The suspend/resume protocol itself is covered by serial-service.test.mjs.
    // This fake only proves the tool does its work inside the window.
    async withFlashSuspended(_label, work, { sessionId, identity } = {}) {
      if (sessionId !== 'session-1' || identity?.id !== 'session-1') throw Object.assign(new Error('session/not-found'), { code: 'session/not-found' });
      events.push('suspend');
      suspended = true;
      try {
        return await work({
          identity: async () => ({ ...session.getIdentity() }),
          output: (text) => events.push(`flash-output:${text}`),
          event: (text, kind) => events.push(`workflow:${kind}:${text}`),
          markDeviceLost: (reason) => events.push(`device-lost:${reason}`),
        });
      } finally {
        suspended = false;
        active = true;
        events.push('resume');
      }
    },
  };
  return { events, service, session };
}

function createTool(overrides = {}) {
  const process = createProcessRunner();
  const service = createService();
  const tool = createSerialFlashTool({
    service: service.service,
    processRunner: process.runner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
    ...overrides,
  });
  return { tool, process, service };
}

test('serial_flash plan: hashes firmware, returns preview, and does not run a process', async () => {
  const { tool, process, service } = createTool();

  const result = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'plan');
  assert.equal(result.firmwarePath, 'C:\\firmware.bin');
  assert.equal(result.size, FIRMWARE.length);
  assert.equal(result.sha256, FIRMWARE_SHA);
  assert.deepEqual(result.firmware, {
    path: 'C:\\firmware.bin',
    size: FIRMWARE.length,
    sha256: FIRMWARE_SHA,
  });
  assert.equal(result.port, 'COM7');
  assert.equal(result.chip, 'esp32s3');
  assert.equal(result.offset, '0x10000');
  assert.match(result.commandPreview, /^python -m esptool --chip esp32s3 --port COM7 --baud 115200 write_flash 0x10000 C:\\firmware\.bin$/);
  assert.equal(process.calls.length, 0);
  assert.equal(service.events.length, 0);
});

test('serial_flash plan: uses the active session port and rejects missing/empty firmware and offsets', async () => {
  const { tool } = createTool();

  const activePort = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
  }, { scope: FLASH_SCOPE });
  assert.equal(activePort.ok, true);
  assert.equal(activePort.port, 'COM7');

  const missingOffset = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(missingOffset.ok, false);
  assert.equal(missingOffset.error.code, 'flash/invalid-plan');

  const invalidOffset = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: 'not-an-offset',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(invalidOffset.ok, false);
  assert.equal(invalidOffset.error.code, 'flash/invalid-plan');

  const missingFile = await tool.execute({
    action: 'plan',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\missing.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(missingFile.ok, false);
  assert.equal(missingFile.error.code, 'flash/firmware-missing');
});

test('serial_flash probe: returns parsed chip information and runs only while suspended', async () => {
  const { tool, process, service } = createTool();
  process.queue.push({
    exitCode: 0,
    stdout: 'Chip is ESP32-S3 (revision v0.2)\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 8MB',
    stderr: '',
  });

  const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'probe');
  assert.equal(result.chip, 'ESP32-S3');
  assert.equal(result.mac, 'aa:bb:cc:dd:ee:ff');
  assert.equal(result.flashSize, '8MB');
  assert.deepEqual(process.calls[0].args, ['-m', 'esptool', '--port', 'COM7', 'chip_id']);
  assert.ok(service.events.includes('suspend'));
  assert.ok(service.events.includes('resume'));
});

test('serial_flash probe: refuses to run without an active Host session', async () => {
  const { tool, process } = createTool({ service: { findSerialSession: () => null } });

  const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/not-found');
  assert.equal(process.calls.length, 0);
});

test('serial_flash probe: timeout with parsed chip is a partial success; empty timeout is still timeout', async () => {
  const { tool, process } = createTool();
  process.queue.push({
    exitCode: null,
    stdout: 'Chip is ESP32-S3 (revision v0.2)\nMAC: aa:bb:cc:dd:ee:ff\n',
    stderr: '',
    timedOut: true,
  });

  const partial = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(partial.ok, true);
  assert.equal(partial.chip, 'ESP32-S3');
  assert.equal(partial.partial, true);
  assert.equal(partial.timedOut, true);

  process.queue.push({ exitCode: null, stdout: '', stderr: '', timedOut: true });
  const timedOut = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'flash/timeout');
});

test('serial_flash probe: reports esptool missing when the resolver has no tool', async () => {
  const { tool } = createTool({ resolveEsptool: async () => null });

  const result = await tool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/esptool-missing');
});

test('serial_flash flash: executes directly without approval, closes/suspends the active session, then resumes', async () => {
  const { tool, process, service } = createTool();
  process.queue.push({ exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' });
  process.queue.push({ exitCode: 0, stdout: 'wrote 12 bytes\nHash of data verified.\n', stderr: '' });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    verify: true,
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'flash');
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.ok(service.events.includes('suspend'));
  assert.ok(service.events.includes('resume'));
  assert.ok(service.events.some((event) => event.startsWith('workflow:plan:')));
  assert.ok(service.events.some((event) => event.startsWith('workflow:success:')));
  const writeCall = process.calls.at(-1);
  assert.deepEqual(writeCall.args.slice(0, -1), [
    '-m', 'esptool',
    '--chip', 'esp32',
    '--port', 'COM7',
    '--baud', '115200',
    'write_flash',
    '0x10000',
  ]);
  // 驱动消费已核验的不可变快照文件，内容与发起固件逐字节一致。
  assert.equal(process.writePayloads.length, 1);
  assert.deepEqual(process.writePayloads[0], FIRMWARE);
});

test('serial_flash flash: refuses without an active Host session and never opens a port', async () => {
  const { tool, process } = createTool({ service: { findSerialSession: () => null } });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/not-found');
  assert.equal(process.calls.length, 0);
});

test('serial_flash erase: executes directly without approval and never invokes write_flash', async () => {
  const { tool, process, service } = createTool();
  process.queue.push({ exitCode: 0, stdout: 'erased', stderr: '' });

  const result = await tool.execute({ action: 'erase', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.action, 'erase');
  assert.deepEqual(process.calls[0].args, [
    '-m', 'esptool',
    '--chip', 'esp32',
    '--port', 'COM7',
    '--baud', '115200',
    'erase_flash',
  ]);
  assert.equal(process.calls.some((call) => call.args.includes('write_flash')), false);
  assert.ok(service.events.includes('suspend'));
  assert.ok(service.events.includes('resume'));
});

test('serial_flash flash with expectedChip: probe and write both run in the suspended window', async () => {
  const { service: serviceBundle, events } = createService();
  const callsWhileSuspended = [];
  const calls = [];
  const processRunner = async (command, args) => {
    callsWhileSuspended.push(serviceBundle.isSuspended());
    calls.push(args);
    if (args.includes('chip_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB', stderr: '' };
    }
    return { exitCode: 0, stdout: 'wrote firmware', stderr: '' };
  };
  const tool = createSerialFlashTool({
    service: serviceBundle,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.deepEqual(callsWhileSuspended, [true, true]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].includes('chip_id'), true);
  assert.equal(calls[1].includes('write_flash'), true);
  assert.ok(events.includes('suspend'));
  assert.ok(events.includes('resume'));
});

test('serial_flash flash: expected chip mismatch aborts the write and resumes', async () => {
  const { tool, process, service } = createTool();
  process.queue.push({ exitCode: 0, stdout: 'Chip is ESP32-S3 (revision v0.2)', stderr: '' });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
    expectedChip: 'esp32c3',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/chip-mismatch');
  assert.equal(process.calls.length, 1);
  assert.equal(process.calls[0].args.includes('write_flash'), false);
  assert.ok(service.events.includes('suspend'));
  assert.ok(service.events.includes('resume'));
});

test('serial_flash flash expectedChip: a partial probe still allows the write', async () => {
  const { service: serviceBundle } = createService();
  const calls = [];
  const processRunner = async (_command, args) => {
    calls.push([...args]);
    if (args.includes('chip_id')) {
      return { exitCode: null, stdout: 'Chip is ESP32-S3\nFlash size: 4MB', stderr: '', timedOut: true };
    }
    return { exitCode: 0, stdout: 'wrote firmware', stderr: '' };
  };
  const tool = createSerialFlashTool({
    service: serviceBundle,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    expectedChip: 'esp32s3',
  }, { scope: FLASH_SCOPE });

  // DOT-001：标题为 test-integrity 保持不变；超时/部分探测不再能作为可写容量证据。
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'flash/capacity-unverified');
  assert.equal(result.error.details.reason, 'flash-capacity-probe-incomplete');
  assert.equal(result.executed, false);
  assert.equal(calls.some((args) => args.includes('write_flash')), false);
});

test('serial_flash: truncates process output to a bounded tail', async () => {
  const { tool, process } = createTool();
  process.queue.push({ exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' });
  process.queue.push({
    exitCode: 0,
    stdout: `${'start'.repeat(5000)}TAIL-MARKER`,
    stderr: 'ERR-TAIL',
  });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.ok(result.stdout.length <= 8 * 1024);
  assert.match(result.stdout, /TAIL-MARKER$/);
  assert.equal(result.stderr, 'ERR-TAIL');
  assert.equal(result.outputTruncated, true);
});

test('serial_flash: maps timeout and process failures to distinct error codes', async () => {
  const { tool, process } = createTool();
  process.queue.push({ exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' });
  process.queue.push({ exitCode: null, stdout: 'partial', stderr: '', timedOut: true });

  const timedOut = await tool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'flash/timeout');

  const missingTool = createTool({ processRunner: async () => { throw Object.assign(new Error('not found'), { code: 'ENOENT' }); } }).tool;
  const missing = await missingTool.execute({ action: 'probe', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, 'flash/esptool-missing');

  const busyProcess = createProcessRunner();
  busyProcess.queue.push({ exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' });
  busyProcess.queue.push({ exitCode: 1, stdout: '', stderr: 'Opening COM7: Access denied' });
  const busyService = createService();
  const busyTool = createSerialFlashTool({
    service: busyService.service,
    processRunner: busyProcess.runner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });
  const busy = await busyTool.execute({
    action: 'flash',
    devSessionId: 'session-1',
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
    portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(busy.ok, false);
  assert.equal(busy.error.code, 'flash/port-busy');
});

test('flash: only one flash in flight per host', async () => {
  // 两个烧录同时打到同一台主机：esptool 只有一把端口，"后到的那个"必须先被挡下，
  // 而不是各自把会话挂起/恢复一次——那样第一个烧录的半截状态会被第二个的 resume 打翻。
  let release = null;
  let entered = null;
  const inEsptool = new Promise((resolve) => { entered = resolve; });
  // 第一次进 esptool 后挂住；放行之后的下一次（单飞已放行）立刻返回。
  let held = true;
  let inFlight = 0;
  let maxInFlight = 0;
  const processRunner = async (_command, args) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    if (held) {
      entered();
      await new Promise((resolve) => { release = resolve; });
    }
    inFlight -= 1;
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    return { exitCode: 0, stdout: 'wrote firmware', stderr: '' };
  };
  const { service, events } = createService();
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const first = tool.execute({ action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin', offset: '0x10000', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  // 等第一次真的进到 esptool（不是还在参数解析或建计划里）。
  await inEsptool;
  // 第二个必须**立刻**有结论。单飞被去掉时它会和第一个一起挂在这个 runner 上，
  // 所以这里给一个明确的"没被挡住"信号，而不是让变异体把整份文件拖成永远不结束。
  const NOT_BLOCKED = Symbol('second flash was not rejected');
  let timer = null;
  const bounded = Promise.race([
    tool.execute({ action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin', offset: '0x10000', portPath: 'COM7' }, {}),
    new Promise((resolve) => { timer = setTimeout(() => resolve(NOT_BLOCKED), 1000); }),
  ]);
  let second;
  try {
    second = await bounded;
  } finally {
    if (timer !== null) clearTimeout(timer);
    // 断言失败也必须放行，否则待决的 `first` 会让整份文件挂住（挂住比报红更难查）。
    held = false;
    release();
  }
  assert.notEqual(second, NOT_BLOCKED, '在飞时第二个烧录必须立刻被拒，不是和第一个一起并行跑');
  const firstResult = await first;

  // 第二个立刻被拒：码在契约的 flash/* 族里，且没有第二次 suspend/resume。
  assert.equal(second.ok, false, '在飞时第二个烧录必须被拒，不是排队也不是并行');
  assert.match(second.error.code, /^flash\//u, `拒绝必须落在 flash/* 族，实际 ${second.error?.code}`);
  assert.equal(events.filter((event) => event === 'suspend').length, 1, '第二个烧录不许再去挂起同一个会话');

  assert.equal(firstResult.ok, true, '第一个烧录原样完成');
  assert.equal(maxInFlight, 1, 'esptool 同时只许有一个在跑');

  // 前一次结束后，单飞放行：下一次烧录照常进得去（不是"一次之后永远卡住"）。
  const again = await tool.execute({ action: 'erase', devSessionId: 'session-1', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(again.ok, true, '在飞的那次结束后，下一烧录必须照常进行');
  assert.equal(events.filter((event) => event === 'suspend').length, 2);

  // 失败的烧录同样释放单飞位（finally 语义）：抛异常的那次不许把主机锁死。
  const throwing = createSerialFlashTool({
    service: createService().service,
    processRunner: async () => { throw new Error('spawn exploded'); },
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });
  const crashed = await throwing.execute({ action: 'probe', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(crashed.ok, false);
  const recovered = await throwing.execute({ action: 'probe', portPath: 'COM7' }, { scope: FLASH_SCOPE });
  assert.equal(recovered.ok, false, '第二次仍然走到 esptool（没被上一次的异常永久锁死）');
  assert.notEqual(recovered.error.code, 'flash/busy');
});

test('serial_flash: flash output and AI timeline share the serial buffer visible to serial_log', async () => {
  class SessionTransport {
    constructor() {
      this.dataListener = null;
      this.closeListener = null;
      this.opened = false;
      this.closed = false;
    }

    async open() {
      this.opened = true;
    }

    async close() {
      this.closed = true;
    }

    onData(listener) {
      this.dataListener = listener;
      return () => {
        this.dataListener = null;
      };
    }

    onError() {
      return () => {};
    }

    onClose(listener) {
      this.closeListener = listener;
      return () => {
        this.closeListener = null;
      };
    }

    async setSignals() {}
  }

  const transports = [];
  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM7', stableId: 'USB\\TEST\\COM7' }] },
    transportFactory: () => {
      const transport = new SessionTransport();
      transports.push(transport);
      return transport;
    },
  });
  const session = await service.open({ path: 'COM7', baudRate: 115200, projectKey: FLASH_SCOPE.projectKey });
  const openedId = session.getInfo().id;
  const processRunner = async (_command, args, options) => {
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    options.onStdout('Flashing...\n');
    options.onStderr('warning\n');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const result = await tool.execute({
    action: 'flash',
    devSessionId: openedId,
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
  }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true, JSON.stringify(result.error));
  const snapshot = session.getSnapshot();
  assert.ok(snapshot.lines.some((line) => line.source === 'flash' && line.text === 'Flashing...'));
  assert.ok(snapshot.lines.some((line) => line.source === 'flash' && line.text === 'warning'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'plan'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'start'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'success'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'resume'));
  assert.equal(session.getState(), 'connected');
  assert.equal(transports.length, 2, 'suspend must close and resume must reopen the same session');

});

test('serial_flash summary: compact result keeps readback refs and raw session log/history intact', async () => {
  class SummaryTransport {
    constructor() {
      this.closeListener = null;
    }

    async open() {}

    async close() {}

    onData() {
      return () => {};
    }

    onError() {
      return () => {};
    }

    onClose(listener) {
      this.closeListener = listener;
      return () => {
        this.closeListener = null;
      };
    }

    async setSignals() {}
  }

  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM7', stableId: 'USB\\TEST\\COM7' }] },
    transportFactory: () => new SummaryTransport(),
  });
  const session = await service.open({ path: 'COM7', baudRate: 115200, projectKey: FLASH_SCOPE.projectKey });
  const openedId = session.getInfo().id;
  const logLines = Array.from({ length: 100 }, (_, index) => `progress ${index} ${'payload'.repeat(8)}`);
  const hugeOutput = `${logLines.join('\n')}\n`;
  const processRunner = async (_command, args, options) => {
    if (args.includes('chip_id') || args.includes('flash_id')) {
      return { exitCode: 0, stdout: 'Chip is ESP32-S3\nFlash size: 4MB\n', stderr: '' };
    }
    options.onStdout(hugeOutput);
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const baseArgs = {
    action: 'flash',
    devSessionId: openedId,
    firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000',
  };
  const plain = await tool.execute(baseArgs, { scope: FLASH_SCOPE });
  assert.equal(plain.ok, true, JSON.stringify(plain.error));
  assert.equal(Object.hasOwn(plain, 'summary'), false, '默认模式不改既有回包形状');
  assert.equal(plain.stdout.includes('progress 0 '), true);
  assert.equal(plain.stdout.includes('progress 99 '), true);

  const summary = await tool.execute({ ...baseArgs, summary: true }, { scope: FLASH_SCOPE });
  assert.equal(summary.ok, true, JSON.stringify(summary.error));
  assert.equal(summary.summary, true);
  assert.ok(summary.stdout.length <= 512, `摘要 stdout 必须有界，实际 ${summary.stdout.length}`);
  assert.equal(summary.stdout.includes('progress 0 '), false, '摘要只保留尾部进展');
  assert.equal(summary.stdout.includes('progress 99 '), true);
  assert.ok(summary.summaryOutput.stdoutChars > 512);
  assert.equal(summary.summaryOutput.stdoutOmittedChars, summary.summaryOutput.stdoutChars - summary.stdout.length);
  assert.equal(summary.outputTruncated, true);
  assert.equal(summary.action, plain.action);
  assert.equal(summary.verification, plain.verification);
  assert.equal(summary.outcome, plain.outcome);
  assert.equal(summary.sessionId, openedId);
  assert.equal(summary.readback.sessionId, openedId);
  assert.equal(summary.readback.flashId, summary.flashId);
  assert.deepEqual(summary.readback.flashOutput, {
    tool: 'serial_read', devSessionId: openedId, source: 'flash',
  });
  assert.deepEqual(summary.readback.deviceLog, {
    tool: 'serial_read', devSessionId: openedId, source: 'device',
  });
  assert.deepEqual(summary.readback.history, {
    tool: 'serial_flash', action: 'history', devSessionId: openedId,
  });
  assert.equal(Array.isArray(summary.readback.evidenceRefs), true);
  assert.deepEqual(summary.evidenceRefs, plain.evidenceRefs, '摘要不得删改证据引用');

  // 原始证据仍在共享串口缓冲与历史记录中，未被摘要模式删除。
  const snapshot = session.getSnapshot();
  const rawFlashLines = snapshot.lines.filter((line) => line.source === 'flash' && line.text.startsWith('progress '));
  assert.equal(rawFlashLines.length, 200, '两次烧录的完整 esptool 输出都保留在会话日志中');
  assert.equal(rawFlashLines[0].text, logLines[0]);
  assert.equal(rawFlashLines[99].text, logLines[99]);
  assert.equal(rawFlashLines[199].text, logLines[99]);
  const history = await tool.execute({ action: 'history', devSessionId: openedId }, { scope: FLASH_SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history.error));
  assert.equal(history.records.length, 2);
  assert.equal(history.records.some((record) => record.flashId === plain.flashId), true);
  assert.equal(history.records.some((record) => record.flashId === summary.flashId), true);

  const invalid = await tool.execute({ ...baseArgs, summary: 'yes' }, { scope: FLASH_SCOPE });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error.message, /summary must be a boolean/);
});

test('serial_flash probe: output and workflow events are visible in the shared serial buffer', async () => {
  class ProbeTransport {
    constructor() {
      this.closeListener = null;
    }

    async open() {}

    async close() {}

    onData() {
      return () => {};
    }

    onError() {
      return () => {};
    }

    onClose(listener) {
      this.closeListener = listener;
      return () => {
        this.closeListener = null;
      };
    }

    async setSignals() {}
  }

  const service = new SerialLogService({
    catalog: { list: async () => [{ path: 'COM7', stableId: 'USB\\TEST\\COM7' }] },
    transportFactory: () => new ProbeTransport(),
  });
  const session = await service.open({ path: 'COM7', baudRate: 115200, projectKey: FLASH_SCOPE.projectKey });
  const openedId = session.getInfo().id;
  const processRunner = async (_command, _args, options) => {
    options.onStdout('Chip is ESP32-S3\nMAC: aa:bb:cc:dd:ee:ff\nFlash size: 4MB\n');
    return { exitCode: 0, stdout: '', stderr: '' };
  };
  const tool = createSerialFlashTool({
    service,
    processRunner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });

  const result = await tool.execute({ action: 'probe', devSessionId: openedId }, { scope: FLASH_SCOPE });

  assert.equal(result.ok, true);
  assert.equal(result.chip, 'ESP32-S3');
  const snapshot = session.getSnapshot();
  assert.ok(snapshot.lines.some((line) => line.source === 'flash' && line.text.includes('Chip is ESP32-S3')));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'plan'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'start'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'success'));
  assert.ok(snapshot.lines.some((line) => line.source === 'agent' && line.kind === 'resume'));
  assert.equal(session.getState(), 'connected');

});

test('serial_flash verify:false: omit --verify, never emit invalid --no-verify, report verification skipped', async () => {
  const { tool, process } = createTool();

  const planned = await tool.execute({
    action: 'plan', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7', verify: false,
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.verify, false);
  assert.match(
    planned.commandPreview,
    /^python -m esptool --chip esp32 --port COM7 --baud 115200 write_flash 0x10000 C:\\firmware\.bin$/,
    'commandPreview 省略 --verify 且不带无效的 --no-verify',
  );
  assert.deepEqual(
    planned.command.args.slice(planned.command.args.indexOf('write_flash'), planned.command.args.indexOf('write_flash') + 3),
    ['write_flash', '0x10000', 'C:\\firmware.bin'],
  );

  const flashed = await tool.execute({
    action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7', verify: false,
  }, { scope: FLASH_SCOPE });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.verification, 'skipped', 'verify:false 时 verification 为 skipped');
  assert.equal(flashed.plan.verify, false);
  const writeCall = process.calls.at(-1);
  const writeIndex = writeCall.args.indexOf('write_flash');
  assert.deepEqual(writeCall.args.slice(writeIndex, writeIndex + 2), ['write_flash', '0x10000']);
  assert.deepEqual(process.writePayloads.at(-1), FIRMWARE);
  assert.equal(writeCall.args.includes('--no-verify'), false);
  assert.equal(writeCall.args.includes('--verify'), false);
  assert.equal(process.calls.length, 2);
  assert.equal(process.calls[0].args.includes('chip_id'), true);
  assert.equal(process.calls[1].args.includes('write_flash'), true);

  const verified = await tool.execute({
    action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.verification, 'passed');
  assert.equal(process.calls.at(-1).args.includes('--no-verify'), false);
  const defaultPreview = await tool.execute({
    action: 'plan', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin', offset: '0x10000', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(defaultPreview.commandPreview.includes('--no-verify'), false);
});

test('serial_flash verify:false: esptool lacking --verify fails flash/invalid-plan before running or suspending', async () => {
  const unsupported = createTool({
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'], supportsVerify: false }),
  });
  const planned = await unsupported.tool.execute({
    action: 'plan', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7', verify: false,
  }, { scope: FLASH_SCOPE });
  assert.equal(planned.ok, false, '不支持 --verify 的 esptool 下 plan + verify:false 必须失败');
  assert.equal(planned.error.code, 'flash/invalid-plan');
  assert.equal(unsupported.process.calls.length, 0, 'plan 不运行进程');
  assert.equal(unsupported.service.events.some((event) => event.startsWith('suspend')), false);

  const flashed = await unsupported.tool.execute({
    action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7', verify: false,
  }, { scope: FLASH_SCOPE });
  assert.equal(flashed.ok, false);
  assert.equal(flashed.error.code, 'flash/invalid-plan');
  assert.match(flashed.error.message, /--verify/);
  assert.equal(unsupported.process.calls.length, 0, '失败发生在启动 esptool 之前');
  assert.equal(unsupported.service.events.includes('suspend'), false, '失败发生在挂起会话之前');
  assert.ok(unsupported.service.events.some((event) => event.includes('does not support --verify')));

  const stillWorks = await unsupported.tool.execute({
    action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin',
    offset: '0x10000', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(stillWorks.ok, true, JSON.stringify(stillWorks));
  assert.equal(stillWorks.verification, 'passed');
  assert.equal(unsupported.process.calls.at(-1).args.includes('--no-verify'), false);
});


test('DOT-002: live auth returning ok without invoking finalSubmit never reaches the driver', async () => {
  const { tool, process } = createTool();
  const noFinalSubmit = async () => ({ ok: true });
  for (const args of [
    { action: 'probe', devSessionId: 'session-1', portPath: 'COM7' },
    { action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin', offset: '0x10000', portPath: 'COM7' },
  ]) {
    const result = await tool.execute(args, { scope: FLASH_SCOPE, [FLASH_LIVE_AUTH]: noFinalSubmit });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, false, JSON.stringify(result));
    assert.equal(result.error?.details?.reason, 'final-submit-not-invoked', JSON.stringify(result));
  }
  assert.equal(process.calls.length, 0, '未调用 finalSubmit 时不得启动任何驱动');
});

test('DOT-002: missing live authorization callback refuses before any hardware driver call', async () => {
  const process = createProcessRunner();
  const service = createService();
  const tool = createRawSerialFlashTool({
    service: service.service,
    processRunner: process.runner,
    fileSystem: createFileSystem(),
    resolveEsptool: async () => ({ command: 'python', args: ['-m', 'esptool'] }),
    now: () => 1000,
  });
  const result = await tool.execute({
    action: 'flash', devSessionId: 'session-1', firmwarePath: 'C:\\firmware.bin', offset: '0x10000', portPath: 'COM7',
  }, { scope: FLASH_SCOPE });
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'session/scope-required', JSON.stringify(result));
  assert.equal(result.error.details?.reason, 'grant-source-unavailable', JSON.stringify(result.error));
  assert.equal(process.calls.length, 0, '缺活体授权回调不得启动 esptool');
});
