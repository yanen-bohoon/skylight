import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  buildOpenOcdFlashEraseCommand,
  buildOpenOcdFlashProgramCommand,
  createOpenOcdAdapter,
  quoteOpenOcdTclWord,
} from '../host/debug-openocd-adapter.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { createFlashRecordStore } from '../host/flash-records.js';

/**
 * PR-1：OpenOCD/SWD Flash 后端 fixture 驱动单测。只用既有假 OpenOCD fixture，
 * 不接真实工具/探针/串口/板；覆盖 plan 零进程、活体授权 fail-closed、编程/校验/
 * 失败/超时/输出有界、probe/erase/reset 与记录历史的最小垂直切片。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const FIRMWARE = Buffer.from('firmware-image-openocd-backend');
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');
const FIRMWARE_PATH = 'C:\\firmware.bin';
const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-openocd-flash' });
const ELF_BUFFER = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);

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
      prefixArgs: [FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: mode },
      startupTimeoutMs: 5000,
      requestTimeoutMs: 1000,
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
    adapterFactory,
    fileSystem: fs,
    now: () => 1000,
    ...overrides,
  });
  return { backend, created };
}

function spyBackend(fs = createFileSystem()) {
  let calls = 0;
  const backend = createOpenOcdFlashBackend({
    fileSystem: fs,
    adapterFactory: () => {
      calls += 1;
      throw new Error('adapter should not be created');
    },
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

test('OpenOCD 后端：Tcl 命令构造对路径转义并拒绝控制字符/非法参数', () => {
  assert.equal(quoteOpenOcdTclWord('a"b$c[d]\\e'), String.raw`"a\"b\$c\[d\]\\e"`);
  const built = buildOpenOcdFlashProgramCommand({ imagePath: 'firmware.bin', offset: '0x10000', verify: true });
  assert.equal(built.command, 'program_esp "firmware.bin" 0x10000 1');
  assert.equal(built.offsetHex, '0x10000');
  assert.equal(built.verify, true);
  const noVerify = buildOpenOcdFlashProgramCommand({ imagePath: 'firmware.bin', offset: 0, verify: false });
  assert.equal(noVerify.command, 'program_esp "firmware.bin" 0x0 0');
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

test('OpenOCD 后端 plan：离线校验 SHA/格式/偏移/芯片范围，零进程零适配器', async () => {
  const spy = spyBackend();
  const planned = await spy.backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    sha256: FIRMWARE_SHA,
    expectedChip: 'esp32s3',
  }, {});
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.action, 'plan');
  assert.equal(planned.backend, 'openocd');
  assert.equal(planned.transport, 'swd');
  assert.equal(planned.firmware.format, 'bin');
  assert.equal(planned.firmware.size, FIRMWARE.byteLength);
  assert.equal(planned.firmware.sha256, FIRMWARE_SHA);
  assert.equal(planned.offset, '0x10000');
  assert.equal(planned.verify, true);
  assert.equal(planned.chip, 'esp32s3');
  assert.equal(planned.commandPreview, 'program_esp "<firmware>" 0x10000 1');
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

  const cases = [
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x10000', sha256: 'b'.repeat(64), format: 'bin' }, 'flash/firmware-mismatch'],
    [{ action: 'plan', firmwarePath: 'C:\\app.elf', offset: '0x0', format: 'bin' }, 'flash/format-invalid'],
    [{ action: 'plan', firmwarePath: 'C:\\app.elf', format: 'elf' }, 'flash/unsupported'],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH }, null],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x1ffff0', expectedChip: 'esp32c2' }, 'flash/invalid-plan'],
    [{ action: 'plan', firmwarePath: FIRMWARE_PATH, offset: '0x10000', expectedChip: 'stm32' }, 'flash/unsupported'],
  ];
  const elfFs = createFileSystem({ 'C:\\app.elf': ELF_BUFFER });
  for (const [request, expectedCode] of cases) {
    const backend = request.firmwarePath === 'C:\\app.elf' ? spyBackend(elfFs).backend : spy.backend;
    const result = await backend.execute(request, {});
    if (expectedCode === null) {
      assert.equal(result.ok, false, '缺 offset 应拒绝');
      assert.match(result.error.message, /explicit offset/);
    } else {
      assert.equal(result.ok, false, JSON.stringify(request));
      assert.equal(result.error.code, expectedCode, JSON.stringify(request));
      assert.equal(result.executed, false);
      assert.equal(result.outcome, 'not-executed');
    }
  }
  assert.equal(spy.calls(), 0);
});

test('OpenOCD 后端 flash：经活体授权 finalSubmit 烧录，校验通过并清理进程与快照', async () => {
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
  assert.equal(result.backend, 'openocd');
  assert.equal(result.transport, 'swd');
  assert.match(result.deviceId, /^esp32s3:/);
  assert.match(result.probeSerial, /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/);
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
  assert.match(result.stdout, /Verified OK/);
  assert.match(result.stdout, /program_esp image=<firmware> offset=0x10000/);
  assert.match(result.stderr, /cmd program_esp "<firmware>" 0x10000 1/);
  assert.equal(result.outputTruncated, false);
  assert.equal(JSON.stringify(result).includes('firmware.bin'), false, '结果不得带宿主固件路径');
  assert.equal(JSON.stringify(result).includes('skylight-flash-'), false, '结果不得带临时快照路径');

  assert.equal(authCalls.length, 1);
  assert.equal(authCalls[0].request.action, 'flash');
  assert.equal(authCalls[0].request.backend, 'openocd');
  assert.equal(authCalls[0].request.transport, 'swd');
  assert.equal(typeof authCalls[0].request.checkImage, 'function');
  assert.equal(authCalls[0].request.plan.offset, '0x10000');
  assert.equal(typeof authCalls[0].options.finalSubmit, 'function');
  assert.equal(fixture.created.length, 1);
  assert.equal(fixture.created[0].stats().processes, 0, '执行后适配器进程必须已回收');
});

test('OpenOCD 后端 flash verify:false：发 0 参数、跳过校验且不声称已校验', async () => {
  const fixture = fixtureBackend({ mode: 'normal' });
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    verify: false,
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verify, false);
  assert.equal(result.verification, 'skipped');
  assert.equal(result.outcome, 'succeeded');
  assert.match(result.stderr, /program_esp "<firmware>" 0x10000 0/);
  assert.equal(result.stdout.includes('Verify Started'), false);
  assert.equal(result.stdout.includes('Verified OK'), false);
  assert.equal(fixture.created[0].stats().processes, 0);
});

test('OpenOCD 后端 flash：编程/校验失败与超时映射为未知/失败且不自动重试', async () => {
  const errorFixture = fixtureBackend({ mode: 'flash-error' });
  const failed = await errorFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, 'device/outcome-unknown');
  assert.match(failed.error.message, /flash write failed/);
  assert.equal(failed.error.details.backend, 'openocd');
  assert.equal(failed.error.details.transport, 'swd');
  assert.equal(failed.error.details.stage, 'write');
  assert.equal(failed.executed, true);
  assert.equal(failed.exitCode, null);
  assert.equal(failed.verification, 'unknown');
  assert.equal(failed.outcome, 'unknown');
  assert.deepEqual(failed.retry, { auto: false });
  assert.equal(JSON.stringify(failed).includes('firmware.bin'), false);
  assert.equal(errorFixture.created[0].stats().processes, 0);

  const verifyFixture = fixtureBackend({ mode: 'flash-verify-fail' });
  const verifyFailed = await verifyFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(verifyFailed.ok, false);
  assert.equal(verifyFailed.executed, true);
  assert.equal(verifyFailed.verification, 'failed');
  assert.equal(verifyFailed.outcome, 'unknown');
  assert.match(verifyFailed.error.message, /Verify failed/);
  assert.deepEqual(verifyFailed.retry, { auto: false });
  assert.equal(verifyFixture.created[0].stats().processes, 0);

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
  assert.equal(timedOut.outcome, 'unknown');
  assert.deepEqual(timedOut.retry, { auto: false });
  assert.equal(hangFixture.created[0].stats().processes, 0);
});

test('OpenOCD 后端：输出边界复用 8 KiB 尾巴并累计省略计数', async () => {
  const fixture = fixtureBackend({ mode: 'flash-noisy' });
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x10000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.stdout.length, 8 * 1024);
  assert.equal(result.stdout.endsWith('TAIL-MARKER'), true);
  assert.equal(result.stderr.length, 8 * 1024);
  assert.equal(result.outputTruncated, true);
  assert.equal(Number.isInteger(result.outputOmittedChars) && result.outputOmittedChars > 0, true);
  assert.equal(result.verification, 'unknown');
  assert.equal(result.outcome, 'succeeded');
  assert.equal(fixture.created[0].stats().processes, 0);
});

test('OpenOCD 后端活体授权边界：缺回调/未同步 finalSubmit/拒绝/镜像变化都 fail-closed', async () => {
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
    async stat(filePath) {
      return { isFile: () => true, size: FIRMWARE.byteLength };
    },
    async readFile(filePath) {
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

test('OpenOCD 后端 probe/erase/reset：走同一授权/输出/回收边界', async () => {
  const probeFixture = fixtureBackend({ mode: 'normal' });
  const authCalls = [];
  const probed = await probeFixture.backend.execute({ action: 'probe', timeoutMs: 3000 }, {
    beforeHardware: allowHardware(authCalls),
  });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.action, 'probe');
  assert.equal(probed.backend, 'openocd');
  assert.equal(probed.transport, 'swd');
  assert.match(probed.deviceId, /^esp32s3:/);
  assert.match(probed.probeSerial, /^(?:[0-9A-F]{2}:){5}[0-9A-F]{2}$/);
  assert.equal(probed.chip, 'esp32s3');
  assert.equal(probed.target, 'esp32s3.cpu0');
  assert.equal(probed.targetState, 'running');
  assert.equal(probed.cpu0Examined, true);
  assert.equal(probed.toolVersion, 'v0.12.0-esp32-20240318');
  assert.equal(probed.executed, true);
  assert.equal(probed.exitCode, 0);
  assert.equal(probed.verification, 'skipped');
  assert.equal(probed.outcome, 'succeeded');
  assert.deepEqual(probed.retry, { auto: false });
  assert.equal(authCalls[0].request.action, 'probe');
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
  assert.equal(mismatch.outcome, 'failed');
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
  const erased = await eraseFixture.backend.execute({
    action: 'erase',
    offset: '0x0',
    size: '0x1000',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.action, 'erase');
  assert.equal(erased.offset, '0x0');
  assert.equal(erased.size, 4096);
  assert.equal(erased.executed, true);
  assert.equal(erased.exitCode, 0);
  assert.equal(erased.verification, 'skipped');
  assert.equal(erased.outcome, 'succeeded');
  assert.match(erased.stdout, /Erase Finished/);
  assert.match(erased.stderr, /cmd flash erase_address 0x0 0x1000/);
  assert.equal(eraseFixture.created[0].stats().processes, 0);

  const resetFixture = fixtureBackend({ mode: 'normal' });
  const reset = await resetFixture.backend.execute({ action: 'reset', timeoutMs: 3000 }, {
    beforeHardware: allowHardware(),
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.action, 'reset');
  assert.equal(reset.resetType, 'run');
  assert.equal(reset.state, 'running');
  assert.equal(reset.executed, true);
  assert.equal(reset.exitCode, 0);
  assert.equal(reset.verification, 'skipped');
  assert.equal(reset.outcome, 'succeeded');
  assert.match(reset.stderr, /cmd reset run/);
  assert.equal(resetFixture.created[0].stats().processes, 0);
});

test('Flash 能力垂直切片：OpenOCD 后端烧录写入 FlashRecord 白名单记录并可 history 回读', async () => {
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
  assert.equal(flashed.backend, 'openocd');
  assert.equal(flashed.transport, 'swd');
  assert.match(flashed.flashId, /^flash-[0-9a-f-]+$/);
  assert.equal(authCalls.length, 1);
  assert.equal(fixture.created[0].stats().processes, 0);

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.action, 'history');
  assert.equal(history.total, 1);
  assert.equal(history.truncated, false);
  assert.equal(history.records.length, 1);
  const record = history.records[0];
  assert.equal(record.flashId, flashed.flashId);
  assert.equal(record.backend, 'openocd');
  assert.equal(record.transport, 'swd');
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
