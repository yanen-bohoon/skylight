import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildOpenOcdFlashEraseCommand,
  buildOpenOcdFlashProgramCommand,
  buildOpenOcdSwdVerifyCommand,
  buildOpenOcdSwdWriteCommand,
  createOpenOcdAdapter,
  quoteOpenOcdTclWord,
} from '../host/debug-openocd-adapter.js';
import {
  FLASH_OPENOCD_JTAG_BACKEND_ID,
  FLASH_OPENOCD_JTAG_TRANSPORT,
  createOpenOcdFlashBackend,
} from '../host/flash-openocd-backend.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { createFlashRecordStore } from '../host/flash-records.js';

/**
 * PR-1 返修：OpenOCD ESP32-S3 JTAG profile（`openocd-jtag`）与通用 SWD/JTAG 边界回归。
 * 只使用离线假 OpenOCD fixture 与注入适配器，不连接真实工具/探针/串口/板。
 * 通用 SWD 的真实命令/夹具在 `flash-openocd-swd.test.mjs`。
 */

const ESP_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const FIRMWARE = Buffer.from('firmware-image-openocd-backend');
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');
const FIRMWARE_PATH = 'C:\\firmware.bin';
const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-openocd-flash' });
const ELF_BUFFER = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const ESP_SERIAL = 'CC:68:C7:8D:B4:0C';
const ESP_PROFILE = 'esp32-jtag';
const SWD_SERIAL = 'SN-SWD-0001';

const createdAdapters = new Set();
after(async () => {
  for (const adapter of createdAdapters) await adapter.close().catch(() => {});
});

function createFileSystem(files = { [FIRMWARE_PATH]: FIRMWARE }) {
  return {
    async stat(filePath) {
      if (!(filePath in files)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return { isFile: () => true, size: files[filePath].byteLength };
    },
    async readFile(filePath) {
      if (!(filePath in files)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return files[filePath];
    },
  };
}

function fixtureBackend({ mode = 'normal', fs = createFileSystem(), ...overrides } = {}) {
  const created = [];
  const adapterFactory = (options) => {
    const adapter = createOpenOcdAdapter({
      ...options,
      command: process.execPath,
      prefixArgs: [ESP_FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: mode },
      startupTimeoutMs: 5000,
      requestTimeoutMs: 1200,
      connectTimeoutMs: 1000,
      connectionLogSettleMs: 50,
      closeGraceMs: 300,
      killWaitMs: 2000,
    });
    created.push(adapter);
    createdAdapters.add(adapter);
    return adapter;
  };
  const backend = createOpenOcdFlashBackend({
    profile: ESP_PROFILE,
    expectedSerial: ESP_SERIAL,
    adapterFactory,
    fileSystem: fs,
    now: () => 1000,
    ...overrides,
  });
  return { backend, created };
}

function spyBackend(fs = createFileSystem(), overrides = {}) {
  let calls = 0;
  const backend = createOpenOcdFlashBackend({
    profile: ESP_PROFILE,
    expectedSerial: ESP_SERIAL,
    fileSystem: fs,
    adapterFactory: () => {
      calls += 1;
      throw new Error('adapter should not be created');
    },
    ...overrides,
  });
  return { backend, calls: () => calls };
}

function allowHardware(calls = []) {
  return async (request, options) => {
    calls.push({ request, options });
    const finalResult = options.finalSubmit({ ok: true });
    return { ok: true, finalResult };
  };
}

function espOpenValue(overrides = {}) {
  return {
    probeSerial: ESP_SERIAL,
    mac: ESP_SERIAL,
    target: 'esp32s3.cpu0',
    targets: ['esp32s3.cpu0'],
    chip: 'esp32s3',
    deviceId: `esp32s3:${ESP_SERIAL}`,
    toolVersion: 'v0.12.0-esp32-20240318',
    endpointLocator: `usb-jtag://303A:1001/${ESP_SERIAL}`,
    cpu0Examined: true,
    dualCoreClaim: false,
    ...overrides,
  };
}

function scriptedAdapter({ open = null, request = null, close = null, output = null } = {}) {
  const adapter = {
    openCalls: [],
    commands: [],
    closeCalls: 0,
    async request(input) {
      if (input?.method === 'open') {
        adapter.openCalls.push({ operationId: input.operationId, params: input.params, timeoutMs: input.timeoutMs });
        if (typeof open === 'function') return open(input);
        if (open !== null) return open;
        return { ok: true, value: espOpenValue() };
      }
      adapter.commands.push({ method: input?.method, params: input?.params, operationId: input?.operationId });
      if (typeof request === 'function') return request(input, adapter);
      if (request !== null) return request;
      if (input?.method === 'flash-program') return { ok: true, value: { output: '', outputBefore: { stdout: '', stderr: '' } } };
      if (input?.method === 'state') return { ok: true, value: { cores: [{ state: 'running' }] } };
      if (input?.method === 'reset') return { ok: true, value: { state: 'running' } };
      return { ok: true, value: { output: '' } };
    },
    async close() {
      adapter.closeCalls += 1;
      if (typeof close === 'function') return close(inputOfClose(adapter));
      if (close !== null) return close;
      return { ok: true, value: { closed: true, targetStateUnknown: false } };
    },
    output() {
      if (typeof output === 'function') return output(adapter);
      if (output !== null) return output;
      return { stdout: '', stderr: '', stdoutChars: 0, stdoutOmittedChars: 0, stderrChars: 0, stderrOmittedChars: 0 };
    },
  };
  return adapter;
}

function inputOfClose(adapter) {
  return { openCalls: adapter.openCalls, commands: adapter.commands };
}

function swdOpenValue(overrides = {}) {
  return {
    probeSerial: SWD_SERIAL,
    mac: SWD_SERIAL,
    target: 'stm32f4x.cpu',
    targets: ['stm32f4x.cpu'],
    chip: 'stm32f4x',
    deviceId: `stm32f4x:${SWD_SERIAL}`,
    identity: {
      source: 'memory-register',
      register: '0xe0042000',
      width: 32,
      mask: '0xfff',
      rawValue: '0x10036413',
      deviceId: '0x413',
      chip: 'stm32f4x',
    },
    dpidr: '0x2ba01477',
    swdTransport: 'swd',
    toolVersion: 'v0.12.0-esp32-20240318',
    endpointLocator: `swd://${SWD_SERIAL}`,
    cpu0Examined: true,
    dualCoreClaim: false,
    ...overrides,
  };
}

function scriptedBackend({
  expectedSerial = ESP_SERIAL,
  adapterOptions = null,
  fs = createFileSystem(),
  profile = ESP_PROFILE,
  ...overrides
} = {}) {
  const adapters = [];
  const backend = createOpenOcdFlashBackend({
    profile,
    expectedSerial,
    fileSystem: fs,
    adapterFactory: (options) => {
      const adapter = scriptedAdapter(adapterOptions ?? {});
      adapter.options = options;
      adapters.push(adapter);
      return adapter;
    },
    ...overrides,
  });
  return { backend, adapters };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('OpenOCD 命令构造：program_esp 只使用真实 verify 选项，SWD 使用 write/verify_image', () => {
  assert.equal(quoteOpenOcdTclWord('a"b$c[d]\\e'), String.raw`"a\"b\$c\[d\]\\e"`);
  const built = buildOpenOcdFlashProgramCommand({ imagePath: 'firmware.bin', offset: '0x10000', verify: true });
  assert.equal(built.command, 'program_esp "firmware.bin" 0x10000 verify');
  assert.equal(built.offsetHex, '0x10000');
  assert.equal(built.verify, true);
  const noVerify = buildOpenOcdFlashProgramCommand({ imagePath: 'firmware.bin', offset: 0, verify: false });
  assert.equal(noVerify.command, 'program_esp "firmware.bin" 0x0');
  assert.equal(noVerify.verify, false);
  for (const text of [built.command, noVerify.command]) {
    assert.equal(/program_esp\s+"[^"]+"\s+0x[0-9a-f]+\s+[01]\b/.test(text), false, '不得在末尾追加 1/0 覆盖地址');
  }
  assert.equal(buildOpenOcdSwdWriteCommand({ imagePath: 'firmware.bin', offset: '0x08000000' }).command,
    'flash write_image erase "firmware.bin" 0x8000000 bin');
  assert.equal(buildOpenOcdSwdVerifyCommand({ imagePath: 'firmware.bin', offset: '0x08000000' }).command,
    'flash verify_image "firmware.bin" 0x8000000 bin');
  assert.throws(() => buildOpenOcdFlashProgramCommand({ imagePath: '', offset: 0 }), /non-empty/);
  assert.throws(() => buildOpenOcdFlashProgramCommand({ imagePath: 'bad\x1apath.bin', offset: 0 }), /control characters/);
  assert.throws(() => buildOpenOcdFlashProgramCommand({ imagePath: 'a\nb.bin', offset: 0 }), /control characters/);
  assert.throws(() => buildOpenOcdFlashProgramCommand({ imagePath: 'a.bin', offset: 'nope' }), /offset/);
  assert.throws(() => buildOpenOcdFlashProgramCommand({ imagePath: 'a.bin', offset: 0, verify: 'yes' }), /boolean/);
  const erase = buildOpenOcdFlashEraseCommand({ offset: '0x0', size: '0x1000' });
  assert.equal(erase.command, 'flash erase_address 0x0 0x1000');
  assert.equal(erase.size, 4096);
  assert.throws(() => buildOpenOcdFlashEraseCommand({ offset: '0x0', size: 0 }), /positive size/);
  assert.throws(() => buildOpenOcdFlashEraseCommand({ offset: 'nope', size: 4096 }), /offset/);
});

test('openocd-jtag plan：离线校验 SHA/格式/偏移/芯片范围，零进程零适配器，预览不追加 1/0', async () => {
  const spy = spyBackend();
  assert.equal(spy.backend.id, FLASH_OPENOCD_JTAG_BACKEND_ID);
  assert.equal(spy.backend.transport, FLASH_OPENOCD_JTAG_TRANSPORT);
  const planned = await spy.backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
    expectedChip: 'esp32s3',
  }, {});
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.action, 'plan');
  assert.equal(planned.backend, 'openocd-jtag');
  assert.equal(planned.transport, 'jtag');
  assert.equal(planned.profile, ESP_PROFILE);
  assert.equal(planned.firmware.format, 'bin');
  assert.equal(planned.firmware.size, FIRMWARE.byteLength);
  assert.equal(planned.firmware.sha256, FIRMWARE_SHA);
  assert.equal(planned.offset, '0x10000');
  assert.equal(planned.verify, true);
  assert.equal(planned.chip, 'esp32s3');
  assert.equal(planned.commandPreview, 'program_esp "<firmware>" 0x10000 verify');
  assert.equal(planned.fingerprint.imageSha256, FIRMWARE_SHA);
  assert.equal(planned.fingerprint.imageSize, FIRMWARE.byteLength);
  assert.equal(planned.fingerprint.offset, '0x10000');
  assert.equal(planned.fingerprint.chip, 'esp32s3');
  assert.equal(planned.executed, false);
  assert.equal(planned.processesStarted, 0);
  assert.equal(planned.verification, 'skipped');
  assert.equal(planned.exitCode, null);
  assert.equal(planned.outcome, 'not-executed');
  assert.deepEqual(planned.retry, { auto: false });
  assert.equal(JSON.stringify(planned).includes('firmware.bin'), false, 'plan 结果不得带宿主固件路径');
  assert.equal(spy.calls(), 0, 'plan 不创建适配器/进程');

  const noVerify = await spy.backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    verify: false,
  }, {});
  assert.equal(noVerify.ok, true, JSON.stringify(noVerify));
  assert.equal(noVerify.commandPreview, 'program_esp "<firmware>" 0x10000');
  assert.equal(noVerify.verify, false);

  const cases = [
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x10000', sha256: 'b'.repeat(64), format: 'bin' }, 'flash/firmware-mismatch'],
    [{ action: 'plan', firmwarePath: 'C:\\app.elf', offset: '0x0', format: 'bin' }, 'flash/format-invalid'],
    [{ action: 'plan', firmwarePath: 'C:\\app.elf', format: 'elf' }, 'flash/unsupported'],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH }, null],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x1ffff0', expectedChip: 'esp32c2' }, 'flash/invalid-plan'],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x10000', expectedChip: 'stm32' }, 'flash/unsupported'],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x10000', expectedChip: 'esp32c3' }, null],
  ];
  const elfFs = createFileSystem({ 'C:\\app.elf': ELF_BUFFER });
  for (const [request, expectedCode] of cases) {
    const backend = request.firmwarePath === 'C:\\app.elf' ? spyBackend(elfFs).backend : spy.backend;
    const result = await backend.execute(request, {});
    if (expectedCode === null && request.offset === undefined) {
      assert.equal(result.ok, false, '缺 offset 应拒绝');
      assert.match(result.error.message, /explicit offset/);
    } else if (expectedCode === null) {
      assert.equal(result.ok, true, JSON.stringify(request));
    } else {
      assert.equal(result.ok, false, JSON.stringify(request));
      assert.equal(result.error.code, expectedCode, JSON.stringify(request));
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
    }
  }
  assert.equal(spy.calls(), 0);
});

test('openocd-jtag flash：真实 program_esp 参数、空返回日志校验、二次授权与清理', async () => {
  const fixture = fixtureBackend({ mode: 'normal' });
  const authCalls = [];
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
    timeoutMs: 3000,
  }, {
    beforeHardware: allowHardware(authCalls),
    operationId: 'op-flash-1',
    fileSystem: createFileSystem(),
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'flash');
  assert.equal(result.backend, 'openocd-jtag');
  assert.equal(result.transport, 'jtag');
  assert.equal(result.profile, ESP_PROFILE);
  assert.equal(result.deviceId, `esp32s3:${ESP_SERIAL}`);
  assert.equal(result.probeSerial, ESP_SERIAL);
  assert.equal(result.offset, '0x10000');
  assert.equal(result.verify, true);
  assert.equal(result.fingerprint.imageSha256, FIRMWARE_SHA);
  assert.equal(result.plan.offset, '0x10000');
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.device, 'online');
  assert.equal(result.processesStarted, 1);
  assert.equal(result.outcome, 'succeeded');
  assert.deepEqual(result.retry, { auto: false });
  assert.deepEqual(result.cleanup, {
    ok: true,
    adapterClosed: true,
    targetStateUnknown: false,
    snapshotRemoved: true,
  });
  assert.match(result.stderr, /cmd program_esp "<firmware>" 0x10000 verify/);
  assert.match(result.stderr, /\*\* program_esp input args <0x10000 verify> \*\*/);
  assert.match(result.stderr, /program_esp address=0x10000 verify=1/);
  assert.match(result.stderr, /\*\* Verify OK \*\*/);
  assert.equal(result.stderr.includes('Verified OK'), false, '真实 OpenOCD 输出是 ** Verify OK **');
  assert.equal(result.stdout.includes('Verified OK'), false);
  assert.equal(result.outputTruncated, false);
  assert.equal(JSON.stringify(result).includes('firmware.bin'), false, '结果不得带宿主固件路径');
  assert.equal(JSON.stringify(result).includes('skylight-flash-'), false, '结果不得带临时快照路径');

  assert.equal(authCalls.length, 2, '启动 open 与最终设备提交各有一次活体授权');
  for (const call of authCalls) {
    assert.equal(call.request.action, 'flash');
    assert.equal(call.request.backend, 'openocd-jtag');
    assert.equal(call.request.transport, 'jtag');
    assert.equal(typeof call.request.checkImage, 'function');
    assert.equal(call.request.plan.offset, '0x10000');
    assert.equal(typeof call.options.finalSubmit, 'function');
  }
  assert.equal(fixture.created.length, 1);
  assert.equal(fixture.created[0].stats().processes, 0, '执行后适配器进程必须已回收');
});

test('openocd-jtag flash verify:false：省略 verify 选项而不是传 0，且不声称已校验', async () => {
  const fixture = fixtureBackend({ mode: 'normal' });
  const authCalls = [];
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    verify: false,
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware(authCalls) });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verify, false);
  assert.equal(result.verification, 'skipped');
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.cleanup.ok, true);
  assert.match(result.stderr, /cmd program_esp "<firmware>" 0x10000 examined=1/);
  assert.match(result.stderr, /\*\* program_esp input args <0x10000> \*\*/);
  assert.match(result.stderr, /program_esp address=0x10000 verify=0/);
  assert.equal(/program_esp "<firmware>" 0x10000 0/.test(result.stderr), false);
  assert.equal(result.stdout.includes('Verify Started'), false);
  assert.equal(result.stdout.includes('Verify OK'), false);
  assert.equal(authCalls.length, 2);
  assert.equal(fixture.created[0].stats().processes, 0);
});

test('openocd-jtag flash：校验失败/缺证据/空返回/过期证据/程序失败均不伪装成功', async () => {
  const verifyFailedFixture = fixtureBackend({ mode: 'flash-verify-fail' });
  const verifyFailed = await verifyFailedFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(verifyFailed.ok, false);
  assert.equal(verifyFailed.error.code, 'device/outcome-unknown');
  assert.match(verifyFailed.error.message, /Verify Failed/);
  assert.equal(verifyFailed.error.details.backend, 'openocd-jtag');
  assert.equal(verifyFailed.error.details.transport, 'jtag');
  assert.equal(verifyFailed.error.details.stage, 'write');
  assert.equal(verifyFailed.executed, true);
  assert.equal(verifyFailed.exitCode, null);
  assert.equal(verifyFailed.verification, 'failed');
  assert.equal(verifyFailed.outcome, 'failed');
  assert.deepEqual(verifyFailed.retry, { auto: false });
  assert.equal(verifyFailedFixture.created[0].stats().processes, 0);

  for (const mode of ['flash-verify-missing', 'flash-empty-return', 'flash-stale-verify']) {
    const fixture = fixtureBackend({ mode });
    const result = await fixture.backend.execute({
      action: 'flash',
      firmwarePath: FIRMWARE_PATH,
      offset: '0x10000',
      timeoutMs: 3000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.error?.code, undefined, `${mode} command returned ok: ${JSON.stringify(result)}`);
    assert.equal(result.executed, true, mode);
    assert.equal(result.verification, 'unknown', `${mode} 缺本次可核验证据`);
    assert.equal(result.outcome, 'unknown', `${mode} 不得判为 succeeded`);
    assert.notEqual(result.outcome, 'succeeded', mode);
    assert.equal(/verified OK/i.test(result.stdout), false, mode);
    if (mode === 'flash-stale-verify') {
      assert.match(result.stderr, /\*\* Verify OK \*\*/, '启动期过期标记存在但必须被排除');
      assert.equal(result.verification, 'unknown');
    }
    assert.equal(fixture.created[0].stats().processes, 0);
  }

  const programFailedFixture = fixtureBackend({ mode: 'flash-error' });
  const programFailed = await programFailedFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(programFailed.ok, false);
  assert.equal(programFailed.error.code, 'device/outcome-unknown');
  assert.match(programFailed.error.message, /Programming Failed/);
  assert.equal(programFailed.executed, true);
  assert.equal(programFailed.verification, 'unknown');
  assert.equal(programFailed.outcome, 'unknown');
  assert.deepEqual(programFailed.retry, { auto: false });
  assert.equal(JSON.stringify(programFailed).includes('firmware.bin'), false);
  assert.equal(programFailedFixture.created[0].stats().processes, 0);

  const hangFixture = fixtureBackend({ mode: 'flash-hang' });
  const timedOut = await hangFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 250,
  }, { beforeHardware: allowHardware() });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.error.code, 'session/aborted');
  assert.equal(timedOut.timeout, true);
  assert.equal(timedOut.executed, true);
  assert.equal(timedOut.verification, 'unknown');
  assert.equal(timedOut.outcome, 'unknown');
  assert.deepEqual(timedOut.retry, { auto: false });
  assert.equal(hangFixture.created[0].stats().processes, 0);
});

test('openocd-jtag 输出边界：8 KiB 尾巴、省略计数、校验缺证据仍为 unknown', async () => {
  const fixture = fixtureBackend({ mode: 'flash-noisy' });
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stdout.length, 8 * 1024);
  assert.equal(result.stdout.trimEnd().endsWith('TAIL-MARKER'), true);
  assert.equal(result.stderr.length, 8 * 1024);
  assert.equal(result.stderr.includes('TAIL-MARKER'), true);
  assert.equal(result.stderr.endsWith('shutdown command invoked (fake)\n'), true, '关闭日志在噪声之后仍保留在尾巴');
  assert.equal(result.outputTruncated, true);
  assert.equal(Number.isInteger(result.outputOmittedChars) && result.outputOmittedChars > 0, true);
  assert.equal(result.verification, 'unknown');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.cleanup.ok, true);
  assert.equal(fixture.created[0].stats().processes, 0);
});

test('OpenOCD 活体授权 fail-closed：缺回调/未同步 finalSubmit/拒绝/接管/镜像变化均零进程', async () => {
  const missing = spyBackend();
  const noCallback = await missing.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
  }, {});
  assert.equal(noCallback.ok, false);
  assert.equal(noCallback.error.code, 'session/scope-required');
  assert.equal(noCallback.error.details.reason, 'grant-source-unavailable');
  assert.equal(noCallback.executed, false);
  assert.equal(noCallback.outcome, 'not-executed');
  assert.deepEqual(noCallback.retry, { auto: false });
  assert.equal(noCallback.cleanup.snapshotRemoved, true);
  assert.equal(missing.calls(), 0);

  const noSubmit = spyBackend();
  const notSubmitted = await noSubmit.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
  }, { beforeHardware: async () => ({ ok: true }) });
  assert.equal(notSubmitted.ok, false);
  assert.equal(notSubmitted.error.code, 'session/scope-required');
  assert.equal(notSubmitted.error.details.reason, 'final-submit-not-invoked');
  assert.equal(notSubmitted.executed, false);
  assert.equal(noSubmit.calls(), 0);

  const denied = spyBackend();
  const rejected = await denied.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
  }, { beforeHardware: async () => ({ ok: false, reason: 'authorization-revoked' }) });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'session/scope-required');
  assert.equal(rejected.error.details.reason, 'authorization-revoked');
  assert.equal(rejected.executed, false);
  assert.equal(denied.calls(), 0);

  const busy = spyBackend();
  const takenOver = await busy.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
  }, {
    beforeHardware: async () => ({
      ok: false,
      code: 'device/busy',
      reason: 'session-taken-over',
      conflictDetails: { owner: 'operator' },
    }),
  });
  assert.equal(takenOver.ok, false);
  assert.equal(takenOver.error.code, 'device/busy');
  assert.equal(takenOver.error.details.reason, 'session-taken-over');
  assert.equal(takenOver.error.details.owner, 'operator');
  assert.equal(busy.calls(), 0);

  let reads = 0;
  const changingFs = {
    async stat() {
      return { isFile: () => true, size: FIRMWARE.byteLength };
    },
    async readFile() {
      reads += 1;
      if (reads <= 2) return FIRMWARE;
      return Buffer.from('firmware-changed-after-auth-check');
    },
  };
  const changed = spyBackend(changingFs);
  const mismatch = await changed.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
  }, {
    beforeHardware: async (request, options) => {
      const image = await request.checkImage();
      if (image.ok !== true) return { ok: false, reason: image.reason };
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'flash/firmware-mismatch');
  assert.equal(mismatch.error.details.reason, 'firmware-mismatch');
  assert.equal(mismatch.executed, false);
  assert.equal(changed.calls(), 0, '镜像在提交前变化不得创建适配器/进程');
});

test('目标绑定：缺失或冲突的探针序列号在创建适配器前拒绝（probe/flash/erase/reset 零提交）', async () => {
  const actions = [
    { action: 'probe' },
    { action: 'flash', firmwarePath: FIRMWARE_PATH, offset: '0x10000' },
    { action: 'erase', offset: '0x0', size: '0x1000' },
    { action: 'reset' },
  ];
  for (const request of actions) {
    const missing = scriptedBackend({ expectedSerial: null });
    const missingResult = await missing.backend.execute({ ...request, timeoutMs: 1000 }, { beforeHardware: allowHardware() });
    assert.equal(missingResult.ok, false, request.action);
    assert.equal(missingResult.error.code, 'flash/invalid-plan');
    assert.equal(missingResult.error.details.reason, 'probe-binding-required');
    assert.equal(missingResult.executed, false);
    assert.equal(missingResult.outcome, 'not-executed');
    assert.equal(missing.adapters.length, 0, `${request.action} 缺绑定不得创建适配器`);

    const conflict = scriptedBackend({ expectedSerial: 'SN-BOUND-A' });
    const conflictResult = await conflict.backend.execute({
      ...request,
      probeSerial: 'SN-REQUEST-B',
      timeoutMs: 1000,
    }, { beforeHardware: allowHardware() });
    assert.equal(conflictResult.ok, false, request.action);
    assert.equal(conflictResult.error.code, 'flash/invalid-plan');
    assert.equal(conflictResult.error.details.reason, 'probe-binding-conflict');
    assert.equal(conflictResult.error.details.expectedSerial, 'SN-BOUND-A');
    assert.equal(conflictResult.error.details.requestedSerial, 'SN-REQUEST-B');
    assert.equal(conflictResult.executed, false);
    assert.equal(conflictResult.outcome, 'not-executed');
    assert.equal(conflict.adapters.length, 0, `${request.action} 冲突绑定不得创建适配器`);
  }
});

test('目标绑定：open 返回缺序列号/序列号不符/目标不符/目标歧义都零提交并清理', async () => {
  const cases = [
    {
      name: 'missing serial',
      openValue: espOpenValue({ probeSerial: undefined, mac: undefined }),
      code: 'device/probe-identity-missing',
      reason: 'probe-serial-missing',
    },
    {
      name: 'serial mismatch',
      openValue: espOpenValue({ probeSerial: 'AA:BB:CC:DD:EE:FF', mac: 'AA:BB:CC:DD:EE:FF' }),
      code: 'device/probe-identity-mismatch',
      reason: 'probe-serial-mismatch',
    },
    {
      name: 'target mismatch',
      openValue: espOpenValue({ target: 'esp32s3.cpu1' }),
      code: 'device/target-binding-mismatch',
      reason: 'target-binding-mismatch',
    },
    {
      name: 'target not listed',
      openValue: espOpenValue({ targets: ['nrf52.cpu'] }),
      code: 'device/target-not-found',
      reason: 'target-not-found',
    },
    {
      name: 'target ambiguous',
      openValue: espOpenValue({ targets: ['esp32s3.cpu0', 'esp32s3.cpu0'] }),
      code: 'device/target-ambiguous',
      reason: 'target-ambiguous',
    },
    {
      name: 'chip missing',
      openValue: espOpenValue({ chip: undefined, deviceId: undefined }),
      code: 'device/target-not-found',
      reason: 'chip-missing',
    },
    {
      name: 'profile chip mismatch',
      openValue: espOpenValue({ chip: 'esp32c3', deviceId: 'esp32c3:CC:68:C7:8D:B4:0C' }),
      code: 'flash/chip-mismatch',
      reason: 'chip-mismatch',
    },
  ];
  for (const entry of cases) {
    const { backend, adapters } = scriptedBackend({
      adapterOptions: { open: { ok: true, value: entry.openValue } },
    });
    const result = await backend.execute({
      action: 'erase',
      offset: '0x0',
      size: '0x1000',
      timeoutMs: 1000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, entry.name);
    assert.equal(result.error.code, entry.code, entry.name);
    assert.equal(result.error.details.reason, entry.reason, entry.name);
    assert.equal(result.executed, false, entry.name);
    assert.equal(result.verification, 'skipped', entry.name);
    assert.equal(result.outcome, 'not-executed', entry.name);
    assert.deepEqual(result.retry, { auto: false }, entry.name);
    assert.equal(result.cleanup.ok, true, entry.name);
    assert.equal(adapters.length, 1, entry.name);
    assert.equal(adapters[0].commands.length, 0, `${entry.name}: open 复核失败不得发 state/flash-erase`);
    assert.equal(adapters[0].closeCalls, 1, entry.name);
  }
});

test('目标绑定：请求 expectedChip 与 open 实际芯片不符，在写/擦/复位/探测提交前拒绝', async () => {
  for (const request of [
    { action: 'probe' },
    { action: 'flash', firmwarePath: FIRMWARE_PATH, offset: '0x10000' },
    { action: 'erase', offset: '0x0', size: '0x1000' },
    { action: 'reset' },
  ]) {
    const { backend, adapters } = scriptedBackend({
      adapterOptions: { open: { ok: true, value: espOpenValue({ chip: 'esp32s3', deviceId: 'esp32s3:CC:68:C7:8D:B4:0C' }) } },
    });
    const result = await backend.execute({
      ...request,
      expectedChip: 'esp32c3',
      timeoutMs: 1000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, request.action);
    assert.equal(result.error.code, 'flash/chip-mismatch', request.action);
    assert.equal(result.error.details.reason, 'chip-mismatch', request.action);
    assert.equal(result.error.details.expectedChip, 'esp32c3', request.action);
    assert.equal(result.error.details.observedChip, 'esp32s3', request.action);
    assert.equal(result.executed, false, request.action);
    assert.equal(result.outcome, 'not-executed', request.action);
    assert.equal(result.verification, 'skipped', request.action);
    assert.equal(adapters[0].commands.length, 0, `${request.action}: 不得发任何设备提交命令`);
    assert.equal(adapters[0].closeCalls, 1, request.action);
    assert.equal(result.cleanup.ok, true, request.action);
  }
});

test('SWD 后端独立复核硬件识别证据：不信配置芯片字段/标签，同配置不同器件与证据不足均零命令拒绝', async () => {
  const cases = [
    {
      name: 'same config but forged label without raw identity',
      openValue: swdOpenValue({ identity: undefined }),
      code: 'device/unverified',
      reason: 'chip-identity-missing',
    },
    {
      name: 'same config stm32f4x but actual hardware device id differs',
      openValue: swdOpenValue({
        identity: {
          source: 'memory-register',
          register: '0xe0042000',
          width: 32,
          mask: '0xfff',
          rawValue: '0x10036410',
          deviceId: '0x410',
          chip: 'stm32f4x',
        },
      }),
      code: 'device/target-absent',
      reason: 'chip-identity-mismatch',
      observedDeviceId: '0x410',
      rawIdcode: '0x10036410',
    },
    {
      name: 'hardware raw identity differs but chip label stays stm32f4x',
      openValue: swdOpenValue({
        identity: {
          source: 'memory-register',
          register: '0xe0042000',
          width: 32,
          mask: '0xfff',
          rawValue: '0x10000000',
          deviceId: '0x0',
          chip: 'stm32f4x',
        },
      }),
      code: 'device/target-absent',
      reason: 'chip-identity-mismatch',
      observedDeviceId: '0x0',
      rawIdcode: '0x10000000',
    },
    {
      name: 'raw identity is malformed',
      openValue: swdOpenValue({
        identity: {
          source: 'memory-register',
          register: '0xe0042000',
          width: 32,
          mask: '0xfff',
          rawValue: 'not-a-word',
          deviceId: '0x413',
          chip: 'stm32f4x',
        },
      }),
      code: 'device/unverified',
      reason: 'chip-identity-malformed',
    },
    {
      name: 'identity register differs from bound descriptor',
      openValue: swdOpenValue({
        identity: {
          source: 'memory-register',
          register: '0xe0042004',
          width: 32,
          mask: '0xfff',
          rawValue: '0x10036413',
          deviceId: '0x413',
          chip: 'stm32f4x',
        },
      }),
      code: 'device/unverified',
      reason: 'chip-identity-register-mismatch',
    },
    {
      name: 'chip label contradicts hardware device id',
      openValue: swdOpenValue({ chip: 'esp32s3' }),
      code: 'device/unverified',
      reason: 'chip-identity-label-mismatch',
    },
  ];
  for (const entry of cases) {
    const { backend, adapters } = scriptedBackend({
      profile: 'swd',
      expectedSerial: SWD_SERIAL,
      adapterOptions: { open: { ok: true, value: entry.openValue } },
    });
    const result = await backend.execute({
      action: 'erase',
      offset: '0x08000000',
      size: '0x1000',
      timeoutMs: 1000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, entry.name);
    assert.equal(result.backend, 'openocd', entry.name);
    assert.equal(result.transport, 'swd', entry.name);
    assert.equal(result.error.code, entry.code, `${entry.name}: ${JSON.stringify(result.error)}`);
    assert.equal(result.error.details.reason, entry.reason, entry.name);
    if (entry.observedDeviceId !== undefined) {
      assert.equal(result.error.details.observedDeviceId, entry.observedDeviceId, entry.name);
      assert.equal(result.error.details.rawIdcode, entry.rawIdcode, entry.name);
      assert.equal(result.error.details.expectedChip, 'stm32f4x', entry.name);
    }
    assert.equal(result.executed, false, entry.name);
    assert.equal(result.outcome, 'not-executed', entry.name);
    assert.equal(result.verification, 'skipped', entry.name);
    assert.equal(result.device, 'unverified', entry.name);
    assert.deepEqual(result.retry, { auto: false }, entry.name);
    assert.equal(result.cleanup.ok, true, entry.name);
    assert.equal(adapters.length, 1, entry.name);
    assert.equal(adapters[0].commands.length, 0, `${entry.name}: 不得发 state/flash-erase/reset`);
    assert.equal(adapters[0].closeCalls, 1, entry.name);
  }

  const matching = scriptedBackend({
    profile: 'swd',
    expectedSerial: SWD_SERIAL,
    adapterOptions: { open: { ok: true, value: swdOpenValue() } },
  });
  const probed = await matching.backend.execute({ action: 'probe', timeoutMs: 1000 }, {
    beforeHardware: allowHardware(),
  });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.chip, 'stm32f4x');
  assert.equal(probed.deviceId, `stm32f4x:${SWD_SERIAL}`);
  assert.equal(probed.chipIdentity.source, 'memory-register');
  assert.equal(probed.chipIdentity.register, '0xe0042000');
  assert.equal(probed.chipIdentity.rawValue, '0x10036413');
  assert.equal(probed.chipIdentity.deviceId, '0x413');
  assert.equal(matching.adapters[0].options.chipIdentity.register, '0xe0042000');
  assert.equal(matching.adapters[0].options.chipIdentity.ids['0x413'], 'stm32f4x');
});

test('openocd-jtag probe/erase/reset 走同一授权、二次提交复核、输出与回收边界', async () => {
  const probeFixture = fixtureBackend({ mode: 'normal' });
  const probeAuth = [];
  const probed = await probeFixture.backend.execute({ action: 'probe', timeoutMs: 3000 }, {
    beforeHardware: allowHardware(probeAuth),
  });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.action, 'probe');
  assert.equal(probed.backend, 'openocd-jtag');
  assert.equal(probed.transport, 'jtag');
  assert.equal(probed.deviceId, `esp32s3:${ESP_SERIAL}`);
  assert.equal(probed.probeSerial, ESP_SERIAL);
  assert.equal(probed.chip, 'esp32s3');
  assert.equal(probed.target, 'esp32s3.cpu0');
  assert.equal(probed.targetState, 'running');
  assert.equal(probed.cpu0Examined, true);
  assert.equal(probed.toolVersion, 'v0.12.0-esp32-20240318');
  assert.equal(probed.executed, true);
  assert.equal(probed.exitCode, 0);
  assert.equal(probed.verification, 'skipped');
  assert.equal(probed.outcome, 'succeeded');
  assert.equal(probed.cleanup.ok, true);
  assert.deepEqual(probed.retry, { auto: false });
  assert.equal(probeAuth.length, 1, 'probe 只启动一次会话，无设备写提交');
  assert.equal(probeAuth[0].request.action, 'probe');
  assert.equal(probeAuth[0].request.backend, 'openocd-jtag');
  assert.equal(probeFixture.created[0].stats().processes, 0);

  const chipMismatchFixture = fixtureBackend({ mode: 'normal' });
  const mismatch = await chipMismatchFixture.backend.execute({
    action: 'probe',
    expectedChip: 'esp32',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'flash/chip-mismatch');
  assert.equal(mismatch.error.details.expectedChip, 'esp32');
  assert.equal(mismatch.error.details.observedChip, 'esp32s3');
  assert.equal(mismatch.executed, false);
  assert.equal(mismatch.outcome, 'not-executed');
  assert.equal(mismatch.cleanup.ok, true);
  assert.equal(chipMismatchFixture.created[0].stats().processes, 0);

  const rangeMissing = spyBackend();
  const noRange = await rangeMissing.backend.execute({ action: 'erase' }, {
    beforeHardware: allowHardware(),
  });
  assert.equal(noRange.ok, false);
  assert.equal(noRange.error.code, 'flash/invalid-plan');
  assert.equal(noRange.error.details.reason, 'erase-range-required');
  assert.equal(noRange.executed, false);
  assert.equal(rangeMissing.calls(), 0);

  const eraseFixture = fixtureBackend({ mode: 'normal' });
  const eraseAuth = [];
  const erased = await eraseFixture.backend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware(eraseAuth) });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.action, 'erase');
  assert.equal(erased.backend, 'openocd-jtag');
  assert.equal(erased.transport, 'jtag');
  assert.equal(erased.offset, '0x0');
  assert.equal(erased.size, 4096);
  assert.equal(erased.executed, true);
  assert.equal(erased.exitCode, 0);
  assert.equal(erased.verification, 'skipped');
  assert.equal(erased.outcome, 'succeeded');
  assert.equal(erased.cleanup.ok, true);
  assert.match(erased.stdout, /Erase Finished/);
  assert.match(erased.stderr, /cmd flash erase_address 0x0 0x1000/);
  assert.equal(eraseAuth.length, 2);
  assert.equal(eraseFixture.created[0].stats().processes, 0);

  const resetFixture = fixtureBackend({ mode: 'normal' });
  const resetAuth = [];
  const reset = await resetFixture.backend.execute({ action: 'reset', timeoutMs: 3000 }, {
    beforeHardware: allowHardware(resetAuth),
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.action, 'reset');
  assert.equal(reset.backend, 'openocd-jtag');
  assert.equal(reset.transport, 'jtag');
  assert.equal(reset.resetType, 'run');
  assert.equal(reset.state, 'running');
  assert.equal(reset.executed, true);
  assert.equal(reset.exitCode, 0);
  assert.equal(reset.verification, 'skipped');
  assert.equal(reset.outcome, 'succeeded');
  assert.equal(reset.cleanup.ok, true);
  assert.match(reset.stderr, /cmd reset run/);
  assert.equal(resetAuth.length, 2);
  assert.equal(resetFixture.created[0].stats().processes, 0);
});

test('提交后异常：已收到命令再抛错保留 executed/结果未知/禁止自动重试，不归为 unsupported', async () => {
  for (const [request, method] of [
    [{ action: 'erase', offset: '0x0', size: '0x1000' }, 'flash-erase'],
    [{ action: 'flash', firmwarePath: FIRMWARE_PATH, offset: '0x10000', expectedChip: 'esp32s3' }, 'flash-program'],
    [{ action: 'reset' }, 'reset'],
  ]) {
    const { backend, adapters } = scriptedBackend({
      adapterOptions: {
        request: async (input) => {
          if (input.method === method) throw new Error('socket closed after command received');
          return { ok: true, value: {} };
        },
        output: { stdout: 'partial-output', stderr: '', stdoutChars: 14, stdoutOmittedChars: 0, stderrChars: 0, stderrOmittedChars: 0 },
      },
    });
    const result = await backend.execute({ ...request, timeoutMs: 1000 }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, method);
    assert.equal(result.error.code, 'device/outcome-unknown', method);
    assert.notEqual(result.error.code, 'flash/unsupported', method);
    assert.equal(result.error.details.reason, 'post-submit-exception', method);
    assert.equal(result.error.details.submitted, true, method);
    assert.match(result.error.message, /禁止自动重试/, method);
    assert.equal(result.executed, true, method);
    assert.equal(result.submitted, true, method);
    assert.equal(result.executionPhase, 'committed', method);
    assert.equal(result.exitCode, null, method);
    assert.equal(result.outcome, 'unknown', method);
    assert.equal(result.retry.auto, false, method);
    assert.equal(result.verification, method === 'flash-program' ? 'unknown' : 'skipped', method);
    assert.equal(result.cleanup.ok, true, method);
    assert.equal(adapters[0].commands.filter((entry) => entry.method === method).length, 1, method);
    assert.equal(adapters[0].closeCalls, 1, method);
    assert.match(result.stdout, /partial-output/, method);
  }
});

test('提交后授权回调异常：第二次 await finalSubmit 后抛错仍保留已提交/未知结局/清理证据，不报未执行', async () => {
  const { backend, adapters } = scriptedBackend();
  let authCalls = 0;
  const result = await backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, {
    beforeHardware: async (request, options) => {
      authCalls += 1;
      if (authCalls === 2) {
        await options.finalSubmit({ ok: true });
        throw new Error('authorization callback failed after submit');
      }
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  assert.equal(authCalls, 2);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'device/outcome-unknown');
  assert.equal(result.error.details.reason, 'post-submit-exception');
  assert.equal(result.error.details.submitted, true);
  assert.equal(result.error.details.executionPhase, 'committed');
  assert.match(result.error.message, /禁止自动重试/);
  assert.equal(result.executed, true);
  assert.equal(result.submitted, true);
  assert.equal(result.executionPhase, 'committed');
  assert.equal(result.outcome, 'unknown');
  assert.equal(result.exitCode, null);
  assert.equal(result.verification, 'unknown');
  assert.equal(result.retry.auto, false);
  assert.equal(result.cleanup.ok, true);
  assert.equal(adapters[0].commands.filter((entry) => entry.method === 'flash-program').length, 1);
  assert.equal(adapters[0].closeCalls, 1);
});

test('仅打开阶段授权回调异常：已打开但未提交变更，归类 open-only 并保留清理证据', async () => {
  const { backend, adapters } = scriptedBackend();
  let authCalls = 0;
  const result = await backend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 1000,
  }, {
    beforeHardware: async (request, options) => {
      authCalls += 1;
      await options.finalSubmit({ ok: true });
      throw new Error('open authorization callback failed');
    },
  });
  assert.equal(authCalls, 1);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'session/scope-required');
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(result.executionPhase, 'open-only');
  assert.equal(result.processesStarted, 1);
  assert.equal(result.retry.auto, false);
  assert.equal(result.cleanup.ok, true);
  assert.equal(adapters[0].commands.length, 0);
  assert.equal(adapters[0].closeCalls, 1);
});

test('结果阶段分类：提交前拒绝为 pre-submit，open 成功后复核失败为 open-only 并保留清理证据', async () => {
  const missing = scriptedBackend({ expectedSerial: null });
  const denied = await missing.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, { beforeHardware: allowHardware() });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.details.reason, 'probe-binding-required');
  assert.equal(denied.executed, false);
  assert.equal(denied.outcome, 'not-executed');
  assert.equal(denied.executionPhase, 'pre-submit');
  assert.equal(denied.retry.auto, false);

  const { backend, adapters } = scriptedBackend({
    adapterOptions: { open: { ok: true, value: espOpenValue({ chip: 'esp32c3', deviceId: 'esp32c3:CC:68:C7:8D:B4:0C' }) } },
  });
  const openOnly = await backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, { beforeHardware: allowHardware() });
  assert.equal(openOnly.ok, false);
  assert.equal(openOnly.error.code, 'flash/chip-mismatch');
  assert.equal(openOnly.executed, false);
  assert.equal(openOnly.outcome, 'not-executed');
  assert.equal(openOnly.executionPhase, 'open-only');
  assert.equal(openOnly.retry.auto, false);
  assert.equal(openOnly.cleanup.ok, true);
  assert.equal(adapters[0].commands.length, 0);
  assert.equal(adapters[0].closeCalls, 1);
});

test('清理失败：close 返回 ok=false 或抛错时单独暴露，不得让已执行操作保持 succeeded', async () => {
  const closeFailed = scriptedBackend({
    adapterOptions: {
      request: async (input) => {
        if (input.method === 'flash-erase') return { ok: true, value: { output: 'erase-ok' } };
        return { ok: true, value: {} };
      },
      close: { ok: false, reason: 'process-kill-timeout', value: { closed: false, targetStateUnknown: true } },
      output: { stdout: 'erase-log-after-close', stderr: '', stdoutChars: 21, stdoutOmittedChars: 0, stderrChars: 0, stderrOmittedChars: 0 },
    },
  });
  const failed = await closeFailed.backend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 1000,
  }, { beforeHardware: allowHardware() });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/outcome-unknown');
  assert.equal(failed.error.details.reason, 'cleanup-failed');
  assert.equal(failed.error.details.cleanupReason, 'process-kill-timeout');
  assert.equal(failed.executed, true);
  assert.equal(failed.outcome, 'unknown');
  assert.equal(failed.device, 'unverified');
  assert.equal(failed.retry.auto, false);
  assert.deepEqual(failed.cleanup, {
    ok: false,
    reason: 'process-kill-timeout',
    adapterClosed: false,
    targetStateUnknown: true,
  });
  assert.match(failed.stdout, /erase-log-after-close/);

  const closeThrew = scriptedBackend({
    adapterOptions: {
      request: async (input) => {
        if (input.method === 'flash-program') {
          return {
            ok: true,
            value: { output: '', outputBefore: { stdout: '', stderr: '', stdoutOmittedChars: 0, stderrOmittedChars: 0 } },
          };
        }
        return { ok: true, value: {} };
      },
      close: async () => { throw new Error('close failed'); },
      output: {
        stdout: '',
        stderr: '** Verify OK **',
        stdoutChars: 0,
        stdoutOmittedChars: 0,
        stderrChars: 16,
        stderrOmittedChars: 0,
      },
    },
  });
  const verifiedButCleanupFailed = await closeThrew.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    expectedChip: 'esp32s3',
    timeoutMs: 1000,
  }, { beforeHardware: allowHardware() });
  assert.equal(verifiedButCleanupFailed.ok, false);
  assert.equal(verifiedButCleanupFailed.error.code, 'device/outcome-unknown');
  assert.equal(verifiedButCleanupFailed.error.details.reason, 'cleanup-failed');
  assert.equal(verifiedButCleanupFailed.error.details.cleanupReason, 'close-threw');
  assert.equal(verifiedButCleanupFailed.verification, 'passed');
  assert.equal(verifiedButCleanupFailed.executed, true);
  assert.equal(verifiedButCleanupFailed.outcome, 'unknown', '清理失败降级为结果未知');
  assert.equal(verifiedButCleanupFailed.device, 'unverified');
  assert.equal(verifiedButCleanupFailed.retry.auto, false);
  assert.equal(verifiedButCleanupFailed.cleanup.ok, false);
  assert.equal(verifiedButCleanupFailed.cleanup.reason, 'close-threw');
  assert.equal(verifiedButCleanupFailed.cleanup.adapterClosed, false);
  assert.equal(verifiedButCleanupFailed.cleanup.targetStateUnknown, true);
});

test('最终互斥复核：open 挂起期间接管/取消，或提交点撤销授权，均零写入且清理会话', async () => {
  const actions = [
    { action: 'flash', firmwarePath: FIRMWARE_PATH, offset: '0x10000' },
    { action: 'erase', offset: '0x0', size: '0x1000' },
    { action: 'reset' },
  ];
  for (const request of actions) {
    const openDeferred = deferred();
    let openStartedResolve;
    const openStarted = new Promise((resolve) => { openStartedResolve = resolve; });
    const adapter = scriptedAdapter({
      open: () => {
        openStartedResolve();
        return openDeferred.promise;
      },
      request: async () => ({ ok: true, value: {} }),
    });
    let authCalls = 0;
    const backend = createOpenOcdFlashBackend({
      profile: ESP_PROFILE,
      expectedSerial: ESP_SERIAL,
      fileSystem: createFileSystem(),
      adapterFactory: () => adapter,
    });
    const beforeHardware = async (authRequest, options) => {
      authCalls += 1;
      if (authCalls === 1) {
        const finalResult = options.finalSubmit({ ok: true });
        return { ok: true, finalResult };
      }
      return {
        ok: false,
        code: 'device/busy',
        reason: 'session-taken-over',
        conflictDetails: { owner: 'operator' },
      };
    };
    const execution = backend.execute({ ...request, timeoutMs: 1000 }, { beforeHardware });
    await openStarted;
    assert.equal(authCalls, 1, `${request.action}: open 尚未完成时只有启动授权`);
    openDeferred.resolve({ ok: true, value: espOpenValue() });
    const result = await execution;
    assert.equal(authCalls, 2, `${request.action}: 提交前必须再次复核互斥/操作权`);
    assert.equal(result.ok, false, request.action);
    assert.equal(result.error.code, 'device/busy', request.action);
    assert.equal(result.error.details.reason, 'session-taken-over', request.action);
    assert.equal(result.executed, false, request.action);
    assert.equal(result.outcome, 'not-executed', request.action);
    assert.equal(result.verification, 'skipped', request.action);
    assert.equal(adapter.commands.length, 0, `${request.action}: 接管后不得发写/擦/复位命令`);
    assert.equal(adapter.closeCalls, 1, request.action);
    assert.equal(result.cleanup.ok, true, request.action);
  }

  const cancelOpenDeferred = deferred();
  let cancelOpenStartedResolve;
  const cancelOpenStarted = new Promise((resolve) => { cancelOpenStartedResolve = resolve; });
  const cancelAdapter = scriptedAdapter({
    open: () => {
      cancelOpenStartedResolve();
      return cancelOpenDeferred.promise;
    },
    request: async () => ({ ok: true, value: {} }),
  });
  const cancelAuthCalls = [];
  const cancelBackend = createOpenOcdFlashBackend({
    profile: ESP_PROFILE,
    expectedSerial: ESP_SERIAL,
    fileSystem: createFileSystem(),
    adapterFactory: () => cancelAdapter,
  });
  const controller = new AbortController();
  const cancelExecution = cancelBackend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 1000,
  }, {
    beforeHardware: allowHardware(cancelAuthCalls),
    signal: controller.signal,
  });
  await cancelOpenStarted;
  controller.abort();
  cancelOpenDeferred.resolve({ ok: true, value: espOpenValue() });
  const cancelled = await cancelExecution;
  assert.equal(cancelAuthCalls.length, 1, 'open 完成前后续授权不得被调用');
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, 'session/aborted');
  assert.equal(cancelled.error.details.reason, 'cancelled-during-open');
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.executed, false);
  assert.equal(cancelled.outcome, 'not-executed');
  assert.equal(cancelAdapter.commands.length, 0, '取消后不得发 flash-erase');
  assert.equal(cancelAdapter.closeCalls, 1);
  assert.equal(cancelled.cleanup.ok, true);

  const pointOpenDeferred = deferred();
  let pointOpenStartedResolve;
  const pointOpenStarted = new Promise((resolve) => { pointOpenStartedResolve = resolve; });
  const pointAdapter = scriptedAdapter({
    open: () => {
      pointOpenStartedResolve();
      return pointOpenDeferred.promise;
    },
    request: async () => ({ ok: true, value: {} }),
  });
  const pointBackend = createOpenOcdFlashBackend({
    profile: ESP_PROFILE,
    expectedSerial: ESP_SERIAL,
    fileSystem: createFileSystem(),
    adapterFactory: () => pointAdapter,
  });
  const pointController = new AbortController();
  let pointAuthCalls = 0;
  const pointExecution = pointBackend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 1000,
  }, {
    signal: pointController.signal,
    beforeHardware: async (authRequest, options) => {
      pointAuthCalls += 1;
      if (pointAuthCalls === 2) pointController.abort();
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  await pointOpenStarted;
  pointOpenDeferred.resolve({ ok: true, value: espOpenValue() });
  const pointCancelled = await pointExecution;
  assert.equal(pointAuthCalls, 2);
  assert.equal(pointCancelled.error.code, 'session/aborted');
  assert.equal(pointCancelled.error.details.reason, 'cancelled-before-submit');
  assert.equal(pointCancelled.executed, false);
  assert.equal(pointCancelled.outcome, 'not-executed');
  assert.equal(pointAdapter.commands.length, 0, '提交点 finalSubmit 内取消不得发命令');
  assert.equal(pointAdapter.closeCalls, 1);
});

test('镜像在 open 期间变化：最终提交点复核拒绝，零写入并清理', async () => {
  let reads = 0;
  let current = FIRMWARE;
  const fs = {
    async stat() { return { isFile: () => true, size: current.byteLength }; },
    async readFile() { reads += 1; return current; },
  };
  let authCalls = 0;
  const adapter = scriptedAdapter({ open: { ok: true, value: espOpenValue() } });
  const backend = createOpenOcdFlashBackend({
    profile: ESP_PROFILE,
    expectedSerial: ESP_SERIAL,
    fileSystem: fs,
    adapterFactory: () => adapter,
  });
  const result = await backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, {
    beforeHardware: async (request, options) => {
      authCalls += 1;
      const image = await request.checkImage();
      if (image.ok !== true) return { ok: false, reason: image.reason };
      if (authCalls === 1) current = Buffer.from('mutated-during-open');
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  assert.equal(authCalls, 2, '两次授权都复核了镜像');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'flash/firmware-mismatch');
  assert.equal(result.error.details.reason, 'firmware-mismatch');
  assert.equal(result.executed, false);
  assert.equal(result.outcome, 'not-executed');
  assert.equal(adapter.commands.length, 0, '镜像变化后不得提交 flash-program');
  assert.equal(adapter.closeCalls, 1);
  assert.equal(result.cleanup.ok, true);
  assert.equal(result.cleanup.snapshotRemoved, true);
});

test('Flash 能力垂直切片：openocd-jtag 烧录写入 FlashRecord 白名单记录并可 history 回读', async () => {
  const fixture = fixtureBackend({ mode: 'normal', fs: createFileSystem() });
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [fixture.backend],
    records,
    fileSystem: createFileSystem(),
    now: () => 1_800_000_000_000,
  });
  const authCalls = [];
  const scopeExec = { scope: SCOPE, beforeHardware: allowHardware(authCalls), operationId: 'op-cap-1' };
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
    timeoutMs: 3000,
  }, scopeExec);
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.backend, 'openocd-jtag');
  assert.equal(flashed.transport, 'jtag');
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(flashed.submitted, true);
  assert.equal(authCalls.length, 2);
  assert.equal(flashed.cleanup.ok, true);
  assert.equal(fixture.created[0].stats().processes, 0);

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.action, 'history');
  assert.equal(history.total, 1);
  assert.equal(history.truncated, false);
  assert.equal(history.records.length, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.backend, 'openocd-jtag');
  assert.equal(record.transport, 'jtag');
  assert.equal(record.deviceKey.projectKey, SCOPE.projectKey);
  assert.match(record.deviceKey.deviceId, /^esp32s3:/);
  assert.equal(record.firmware.imageSha256, FIRMWARE_SHA);
  assert.equal(record.firmware.imageSize, FIRMWARE.byteLength);
  assert.equal(record.firmware.offset, '0x10000');
  assert.equal(record.offset, '0x10000');
  assert.equal(record.executed, true);
  assert.equal(record.exitCode, 0);
  assert.equal(record.verification, 'passed');
  assert.equal(record.deviceAfter, 'online');
  assert.equal(record.outcome, 'succeeded');
  assert.equal(record.submitted, true);
  assert.equal(record.submitted, flashed.submitted, '正常成功回包与历史 submitted 必须一致');
  assert.deepEqual(record.evidenceRefs, []);
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes('firmware.bin'), false, '记录不得含宿主固件路径');
  assert.equal(serialized.includes('skylight-flash-'), false, '记录不得含临时快照路径');
  assert.equal(Object.hasOwn(record, 'firmwarePath'), false);

  const otherProject = await capability.execute({ action: 'history' }, {
    scope: { level: 'project', projectKey: 'proj-other' },
  });
  assert.equal(otherProject.ok, true);
  assert.equal(otherProject.total, 0);
  assert.deepEqual(otherProject.records, []);
});

test('Flash 能力：提交后授权回调异常的上层回包与历史记录一致（executed/outcome/阶段/清理证据）', async () => {
  const { backend, adapters } = scriptedBackend();
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [backend],
    records,
    fileSystem: createFileSystem(),
    now: () => 1_800_000_000_000,
  });
  let authCalls = 0;
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, {
    scope: SCOPE,
    operationId: 'op-post-submit-auth',
    beforeHardware: async (request, options) => {
      authCalls += 1;
      if (authCalls === 2) {
        await options.finalSubmit({ ok: true });
        throw new Error('authorization callback failed after submit');
      }
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  assert.equal(flashed.ok, false);
  assert.equal(flashed.error.code, 'device/outcome-unknown');
  assert.equal(flashed.error.details.reason, 'post-submit-exception');
  assert.equal(flashed.executed, true);
  assert.equal(flashed.submitted, true);
  assert.equal(flashed.executionPhase, 'committed');
  assert.equal(flashed.outcome, 'unknown');
  assert.equal(flashed.verification, 'unknown');
  assert.equal(flashed.retry.auto, false);
  assert.equal(flashed.cleanup.ok, true);
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(adapters[0].commands.filter((entry) => entry.method === 'flash-program').length, 1);
  assert.equal(adapters[0].closeCalls, 1);

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.records.length, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.executed, flashed.executed);
  assert.equal(record.exitCode, flashed.exitCode);
  assert.equal(record.verification, flashed.verification);
  assert.equal(record.deviceAfter, flashed.device);
  assert.equal(record.outcome, flashed.outcome);
  assert.equal(record.executionPhase, flashed.executionPhase);
  assert.equal(record.submitted, flashed.submitted);
  assert.equal(record.errorCode, flashed.error.code);
  assert.equal(record.errorReason, flashed.error.details.reason);
  assert.deepEqual(record.cleanup, {
    ok: true,
    adapterClosed: true,
    targetStateUnknown: false,
    snapshotRemoved: true,
  });
  assert.equal(record.retry?.auto ?? false, false);
  assert.equal(JSON.stringify(record).includes('firmware.bin'), false, '记录不得含宿主固件路径');
  assert.equal(JSON.stringify(record).includes('skylight-flash-'), false, '记录不得含临时快照路径');
});

test('Flash 能力：包装后端在 open-only 结果后抛错时保留仅打开证据/指纹/清理，不误报已提交且历史一致', async () => {
  const { backend, adapters } = scriptedBackend();
  const renderedCleanup = {
    ok: true,
    adapterClosed: true,
    targetStateUnknown: false,
    snapshotRemoved: true,
  };
  const wrapped = {
    ...backend,
    async execute(request, context) {
      const result = await backend.execute(request, context);
      throw Object.assign(new Error('after backend'), { result });
    },
  };
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [wrapped],
    records,
    fileSystem: createFileSystem(),
    now: () => 1_800_000_000_000,
  });
  let authCalls = 0;
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, {
    scope: SCOPE,
    operationId: 'op-wrapped-open-only',
    beforeHardware: async (request, options) => {
      authCalls += 1;
      if (authCalls === 2) return { ok: false, reason: 'authorization-revoked' };
      const finalResult = options.finalSubmit({ ok: true });
      return { ok: true, finalResult };
    },
  });
  assert.equal(authCalls, 2);
  assert.equal(flashed.ok, false);
  assert.equal(flashed.error.code, 'session/scope-required');
  assert.equal(flashed.error.details.reason, 'authorization-revoked');
  assert.equal(flashed.executionPhase, 'open-only');
  assert.equal(flashed.executed, false);
  assert.equal(flashed.submitted, false);
  assert.equal(flashed.outcome, 'not-executed');
  assert.equal(flashed.device, 'unverified');
  assert.equal(flashed.processesStarted, 1);
  assert.equal(flashed.retry.auto, false);
  assert.equal(flashed.fingerprint.imageSha256, FIRMWARE_SHA);
  assert.equal(flashed.fingerprint.imageSize, FIRMWARE.byteLength);
  assert.equal(flashed.fingerprint.offset, '0x10000');
  assert.deepEqual(flashed.cleanup, renderedCleanup);
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(adapters[0].commands.length, 0, '仅打开不得发写命令');
  assert.equal(adapters[0].closeCalls, 1);
  assert.equal(JSON.stringify(flashed).includes('after backend'), false, '回包不得回传原始异常');

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.total, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.executed, flashed.executed);
  assert.equal(record.submitted, flashed.submitted);
  assert.equal(record.outcome, flashed.outcome);
  assert.equal(record.executionPhase, flashed.executionPhase);
  assert.equal(record.deviceAfter, flashed.device);
  assert.equal(record.exitCode, flashed.exitCode);
  assert.equal(record.verification, flashed.verification);
  assert.equal(record.errorCode, flashed.error.code);
  assert.equal(record.errorReason, flashed.error.details.reason);
  assert.deepEqual(record.cleanup, renderedCleanup);
  assert.equal(record.firmware.imageSha256, FIRMWARE_SHA);
  assert.equal(record.firmware.imageSize, FIRMWARE.byteLength);
  assert.equal(record.firmware.offset, '0x10000');
  assert.equal(record.offset, '0x10000');
  assert.equal(record.retry.auto, false);
  const serializedRecord = JSON.stringify(record);
  assert.equal(serializedRecord.includes('after backend'), false, '记录不得含原始异常');
  assert.equal(serializedRecord.includes('firmware.bin'), false, '记录不得含宿主固件路径');
  assert.equal(serializedRecord.includes('skylight-flash-'), false, '记录不得含临时快照路径');
});

test('Flash 能力：包装后端在已提交结果后抛错时保留指纹/清理并保持未知结局，历史与回包一致', async () => {
  const { backend, adapters } = scriptedBackend();
  const expectedCleanup = {
    ok: true,
    adapterClosed: true,
    targetStateUnknown: false,
    snapshotRemoved: true,
  };
  const wrapped = {
    ...backend,
    async execute(request, context) {
      const result = await backend.execute(request, context);
      throw Object.assign(new Error('after backend'), { result });
    },
  };
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [wrapped],
    records,
    fileSystem: createFileSystem(),
    now: () => 1_800_000_000_000,
  });
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 1000,
  }, {
    scope: SCOPE,
    operationId: 'op-wrapped-committed',
    beforeHardware: allowHardware(),
  });
  assert.equal(flashed.ok, false);
  assert.equal(flashed.error.code, 'device/outcome-unknown');
  assert.equal(flashed.error.details.reason, 'post-submit-exception');
  assert.match(flashed.error.message, /禁止自动重试/);
  assert.equal(flashed.executionPhase, 'committed');
  assert.equal(flashed.executed, true);
  assert.equal(flashed.submitted, true);
  assert.equal(flashed.outcome, 'unknown');
  assert.equal(flashed.retry.auto, false);
  assert.equal(flashed.fingerprint.imageSha256, FIRMWARE_SHA);
  assert.equal(flashed.fingerprint.imageSize, FIRMWARE.byteLength);
  assert.equal(flashed.fingerprint.offset, '0x10000');
  assert.deepEqual(flashed.cleanup, expectedCleanup);
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(adapters[0].commands.filter((entry) => entry.method === 'flash-program').length, 1);
  assert.equal(adapters[0].closeCalls, 1);
  assert.equal(JSON.stringify(flashed).includes('after backend'), false, '回包不得回传原始异常');

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.total, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.executed, flashed.executed);
  assert.equal(record.submitted, flashed.submitted);
  assert.equal(record.outcome, flashed.outcome);
  assert.equal(record.outcome, 'unknown');
  assert.equal(record.executionPhase, flashed.executionPhase);
  assert.equal(record.deviceAfter, flashed.device);
  assert.equal(record.exitCode, flashed.exitCode);
  assert.equal(record.verification, flashed.verification);
  assert.equal(record.errorCode, flashed.error.code);
  assert.equal(record.errorReason, flashed.error.details.reason);
  assert.deepEqual(record.cleanup, expectedCleanup);
  assert.equal(record.firmware.imageSha256, FIRMWARE_SHA);
  assert.equal(record.firmware.imageSize, FIRMWARE.byteLength);
  assert.equal(record.firmware.offset, '0x10000');
  assert.equal(record.offset, '0x10000');
  assert.equal(record.retry.auto, false);
  const serializedRecord = JSON.stringify(record);
  assert.equal(serializedRecord.includes('after backend'), false, '记录不得含原始异常');
  assert.equal(serializedRecord.includes('firmware.bin'), false, '记录不得含宿主固件路径');
  assert.equal(serializedRecord.includes('skylight-flash-'), false, '记录不得含临时快照路径');
});
