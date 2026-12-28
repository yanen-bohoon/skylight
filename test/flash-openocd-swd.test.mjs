import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DEBUG_OPENOCD_BOARD_CONFIG,
  DEBUG_OPENOCD_PROFILE_ESP32_JTAG,
  DEBUG_OPENOCD_PROFILE_SWD,
  buildOpenOcdArgs,
  createOpenOcdAdapter,
} from '../host/debug-openocd-adapter.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { createFlashRecordStore } from '../host/flash-records.js';

/**
 * 非 ESP 通用 SWD 离线夹具测试：使用 `debug-fake-openocd-swd.mjs`，验证真实参数
 * 选择（CMSIS-DAP + `transport select swd` + target cfg）、目标识别、BIN 写/校验
 * 证据与 JTAG profile 的真实区分。不连接真实探针/硬件。
 */

const SWD_FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd-swd.mjs', import.meta.url));
const FIRMWARE = Buffer.from('firmware-image-generic-swd');
const FIRMWARE_SHA = createHash('sha256').update(FIRMWARE).digest('hex');
const FIRMWARE_PATH = 'C:\\firmware-swd.bin';
const SWD_SERIAL = 'SN-SWD-0001';
const SWD_PROFILE = 'swd';
const SCOPE = Object.freeze({ level: 'project', projectKey: 'proj-openocd-swd' });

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

function swdFixtureBackend({ mode = 'normal', fs = createFileSystem(), env = {}, ...overrides } = {}) {
  const created = [];
  const factoryOptions = [];
  const adapterFactory = (options) => {
    factoryOptions.push(options);
    const adapter = createOpenOcdAdapter({
      ...options,
      command: process.execPath,
      prefixArgs: [SWD_FIXTURE],
      scriptsDir: process.cwd(),
      env: { ...process.env, FAKE_OPENOCD_MODE: mode, ...env },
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
    expectedSerial: SWD_SERIAL,
    adapterFactory,
    fileSystem: fs,
    now: () => 1000,
    ...overrides,
  });
  return { backend, created, factoryOptions };
}

function allowHardware(calls = []) {
  return async (request, options) => {
    calls.push({ request, options });
    const finalResult = options.finalSubmit({ ok: true });
    return { ok: true, finalResult };
  };
}

test('SWD 参数构造：默认 profile 使用 CMSIS-DAP + transport select swd + 非 ESP 目标，不复用 JTAG', () => {
  const espArgs = buildOpenOcdArgs({ scriptsDir: '/scripts', adapterSerial: 'SN-1' });
  assert.equal(espArgs.includes('-f'), true);
  assert.equal(espArgs.includes(DEBUG_OPENOCD_BOARD_CONFIG), true);
  assert.equal(espArgs.includes('transport select swd'), false);

  const swdArgs = buildOpenOcdArgs({
    scriptsDir: '/scripts',
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    adapterSerial: 'SN-SWD-0001',
  });
  assert.deepEqual(swdArgs, [
    '-s', '/scripts',
    '-c', 'gdb_port disabled',
    '-c', 'telnet_port disabled',
    '-c', 'tcl_port 0',
    '-c', 'bindto 127.0.0.1',
    '-f', 'interface/cmsis-dap.cfg',
    '-c', 'adapter serial SN-SWD-0001',
    '-c', 'transport select swd',
    '-f', 'target/stm32f4x.cfg',
  ]);
  assert.equal(swdArgs.includes(DEBUG_OPENOCD_BOARD_CONFIG), false);
  assert.equal(swdArgs.includes('transport select jtag'), false);

  const customArgs = buildOpenOcdArgs({
    scriptsDir: '/scripts',
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    interfaceConfig: 'interface/cmsis-dap-custom.cfg',
    targetConfig: 'target/custom.cfg',
  });
  assert.equal(customArgs.includes('interface/cmsis-dap-custom.cfg'), true);
  assert.equal(customArgs.includes('target/custom.cfg'), true);
  assert.equal(customArgs.includes('adapter serial '), false);
  assert.equal(customArgs.some((entry) => entry.startsWith('adapter serial ')), false);

  assert.throws(() => buildOpenOcdArgs({ scriptsDir: '/scripts', profile: 'bogus' }), /profile/);
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    transport: 'jtag',
  }), /transport swd/);
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    interfaceConfig: '',
  }), /non-empty/);
  assert.throws(() => buildOpenOcdArgs({
    scriptsDir: '/scripts',
    profile: DEBUG_OPENOCD_PROFILE_SWD,
    targetConfig: '',
  }), /non-empty/);
});

test('SWD plan：默认非 ESP 芯片/偏移/校验预览正确，离线零进程', async () => {
  let adapterCalls = 0;
  const backend = createOpenOcdFlashBackend({
    expectedSerial: SWD_SERIAL,
    fileSystem: createFileSystem(),
    adapterFactory: () => {
      adapterCalls += 1;
      throw new Error('adapter should not be created');
    },
  });
  assert.equal(backend.id, 'openocd');
  assert.equal(backend.transport, 'swd');
  assert.equal(backend.profile, SWD_PROFILE);
  const planned = await backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    sha256: FIRMWARE_SHA,
    expectedChip: 'stm32f4x',
  }, {});
  assert.equal(planned.ok, true, JSON.stringify(planned));
  assert.equal(planned.action, 'plan');
  assert.equal(planned.backend, 'openocd');
  assert.equal(planned.transport, 'swd');
  assert.equal(planned.profile, SWD_PROFILE);
  assert.equal(planned.commandPreview, 'flash write_image erase "<firmware>" 0x8000000 bin');
  assert.equal(planned.verifyCommandPreview, 'flash verify_image "<firmware>" 0x8000000 bin');
  assert.equal(planned.offset, '0x8000000');
  assert.equal(planned.verify, true);
  assert.equal(planned.chip, 'stm32f4x');
  assert.equal(planned.executed, false);
  assert.equal(planned.processesStarted, 0);
  assert.equal(planned.outcome, 'not-executed');
  assert.equal(JSON.stringify(planned).includes('firmware-swd.bin'), false);

  const noVerify = await backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    verify: false,
    expectedChip: 'stm32f4x',
  }, {});
  assert.equal(noVerify.ok, true, JSON.stringify(noVerify));
  assert.equal(noVerify.verifyCommandPreview, undefined);
  assert.equal(noVerify.commandPreview, 'flash write_image erase "<firmware>" 0x8000000 bin');

  const mismatch = await backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'stm32f1',
  }, {});
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error.code, 'flash/chip-mismatch');
  assert.equal(mismatch.error.details.expectedChip, 'stm32f1');
  assert.equal(mismatch.error.details.configuredChip, 'stm32f4x');
  assert.equal(adapterCalls, 0);

  const unsupported = await backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'esp32c3',
  }, {});
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error.code, 'flash/chip-mismatch');
  assert.equal(adapterCalls, 0);
});

test('SWD flash：真实 CMSIS-DAP 参数、flash write_image/verify_image、本次 Tcl 回执校验证据与清理', async () => {
  const fixture = swdFixtureBackend({ mode: 'normal' });
  const authCalls = [];
  const result = await fixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    sha256: FIRMWARE_SHA,
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, {
    beforeHardware: allowHardware(authCalls),
    operationId: 'op-swd-flash-1',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.action, 'flash');
  assert.equal(result.backend, 'openocd');
  assert.equal(result.transport, 'swd');
  assert.equal(result.profile, SWD_PROFILE);
  assert.equal(result.deviceId, `stm32f4x:${SWD_SERIAL}`);
  assert.equal(result.probeSerial, SWD_SERIAL);
  assert.equal(result.offset, '0x8000000');
  assert.equal(result.verify, true);
  assert.equal(result.executed, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.verification, 'passed');
  assert.equal(result.outcome, 'succeeded');
  assert.equal(result.device, 'online');
  assert.deepEqual(result.retry, { auto: false });
  assert.deepEqual(result.cleanup, {
    ok: true,
    adapterClosed: true,
    targetStateUnknown: false,
    snapshotRemoved: true,
  });
  assert.match(result.stderr, /cmd flash write_image erase "<firmware>" 0x8000000 bin/);
  assert.match(result.stderr, /cmd flash verify_image "<firmware>" 0x8000000 bin/);
  assert.match(result.stdout, /wrote \d+ bytes from file <firmware>/);
  assert.match(result.stdout, /verified \d+ bytes from file <firmware>/);
  assert.equal(result.stderr.includes('verified '), false, 'command_print 结果走本次 Tcl 回执而非 echo 日志');
  assert.equal(result.stderr.includes('program_esp'), false, 'SWD 不使用 ESP program_esp');
  assert.equal(result.stdout.includes('program_esp'), false);
  assert.equal(result.stderr.includes('esp32s3'), false, 'SWD 不伪装成 ESP32-S3 JTAG');
  assert.equal(result.stderr.includes('board/esp32s3-builtin.cfg'), false);
  assert.match(result.stderr, /cmd dap info/);
  assert.match(result.stderr, /cmd read_memory 0xe0042000 32 1/);
  assert.equal(fixture.created[0].diagnostics().evidence.dapInfo.recognized, true);
  assert.equal(fixture.created[0].diagnostics().evidence.dapInfo.apId, '0x24770011');
  assert.deepEqual(fixture.created[0].diagnostics().evidence.chipIdentity, {
    source: 'memory-register',
    register: '0xe0042000',
    width: 32,
    mask: '0xfff',
    rawValue: '0x10036413',
    deviceId: '0x413',
    chip: 'stm32f4x',
  });
  assert.equal(JSON.stringify(result).includes('firmware-swd.bin'), false, '结果不得带宿主固件路径');
  assert.equal(JSON.stringify(result).includes('skylight-flash-'), false, '结果不得带临时快照路径');

  assert.equal(fixture.factoryOptions.length, 1);
  assert.equal(fixture.factoryOptions[0].profile, DEBUG_OPENOCD_PROFILE_SWD);
  assert.equal(fixture.factoryOptions[0].transport, 'swd');
  assert.equal(fixture.factoryOptions[0].interfaceConfig, 'interface/cmsis-dap.cfg');
  assert.equal(fixture.factoryOptions[0].targetConfig, 'target/stm32f4x.cfg');
  assert.equal(fixture.factoryOptions[0].targetName, 'stm32f4x.cpu');
  assert.equal(fixture.factoryOptions[0].targetChip, 'stm32f4x');
  const args = fixture.created[0].diagnostics().args;
  assert.deepEqual(args.slice(args.indexOf('-f')), [
    '-f', 'interface/cmsis-dap.cfg',
    '-c', `adapter serial ${SWD_SERIAL}`,
    '-c', 'transport select swd',
    '-f', 'target/stm32f4x.cfg',
  ]);
  assert.equal(args.includes(DEBUG_OPENOCD_BOARD_CONFIG), false);
  assert.equal(args.includes('transport select jtag'), false);
  assert.equal(fixture.created[0].diagnostics().evidence.swdTransport, 'swd');
  assert.equal(fixture.created[0].diagnostics().evidence.serial, SWD_SERIAL);
  assert.equal(fixture.created[0].diagnostics().evidence.dpidr, '0x2ba01477');
  assert.equal(authCalls.length, 2);
  for (const call of authCalls) {
    assert.equal(call.request.backend, 'openocd');
    assert.equal(call.request.transport, 'swd');
    assert.equal(typeof call.request.checkImage, 'function');
  }
  assert.equal(fixture.created[0].stats().processes, 0);
});

test('SWD verify:false 只写不校验；校验失败/缺证据/计数不符/过期标记/噪声都不伪装成功', async () => {
  const noVerifyFixture = swdFixtureBackend({ mode: 'normal' });
  const noVerify = await noVerifyFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    verify: false,
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(noVerify.ok, true, JSON.stringify(noVerify));
  assert.equal(noVerify.verify, false);
  assert.equal(noVerify.verification, 'skipped');
  assert.equal(noVerify.outcome, 'succeeded');
  assert.match(noVerify.stderr, /cmd flash write_image erase "<firmware>" 0x8000000 bin/);
  assert.equal(/cmd flash verify_image/.test(noVerify.stderr), false, 'verify:false 不得发 verify_image');
  assert.equal(noVerifyFixture.created[0].stats().processes, 0);

  const verifyFailedFixture = swdFixtureBackend({ mode: 'flash-verify-fail' });
  const verifyFailed = await verifyFailedFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(verifyFailed.ok, false);
  assert.equal(verifyFailed.error.code, 'device/outcome-unknown');
  assert.equal(verifyFailed.error.details.reason, 'tcl-command-failed');
  assert.equal(verifyFailed.error.details.flashPhase, 'verify');
  assert.match(verifyFailed.error.message, /verify_image failed/);
  assert.equal(verifyFailed.executed, true);
  assert.equal(verifyFailed.verification, 'failed');
  assert.equal(verifyFailed.outcome, 'failed');
  assert.deepEqual(verifyFailed.retry, { auto: false });
  assert.equal(verifyFailedFixture.created[0].stats().processes, 0);

  const wrongCountFixture = swdFixtureBackend({ mode: 'flash-verify-wrong-count' });
  const wrongCount = await wrongCountFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(wrongCount.error?.code, undefined, JSON.stringify(wrongCount));
  assert.equal(wrongCount.executed, true);
  assert.equal(wrongCount.verification, 'failed', 'verified 字节数与固件长度不符');
  assert.equal(wrongCount.outcome, 'failed');
  assert.notEqual(wrongCount.outcome, 'succeeded');
  assert.match(wrongCount.stdout, new RegExp(`verified ${FIRMWARE.byteLength - 1} bytes from file <firmware>`));
  assert.equal(wrongCountFixture.created[0].stats().processes, 0);

  for (const mode of ['flash-verify-missing', 'flash-stale-verify']) {
    const fixture = swdFixtureBackend({ mode });
    const result = await fixture.backend.execute({
      action: 'flash',
      firmwarePath: FIRMWARE_PATH,
      offset: '0x08000000',
      expectedChip: 'stm32f4x',
      timeoutMs: 3000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.error?.code, undefined, `${mode}: ${JSON.stringify(result)}`);
    assert.equal(result.executed, true, mode);
    assert.equal(result.verification, 'unknown', mode);
    assert.equal(result.outcome, 'unknown', `${mode} 无本次 verified 证据不得成功`);
    assert.equal(fixture.created[0].stats().processes, 0);
  }

  const noisyFixture = swdFixtureBackend({ mode: 'flash-noisy' });
  const noisy = await noisyFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(noisy.ok, true, JSON.stringify(noisy));
  assert.equal(noisy.verification, 'unknown');
  assert.equal(noisy.outcome, 'unknown');
  assert.equal(noisy.stdout.length, 8 * 1024);
  assert.equal(noisy.stdout.trimEnd().endsWith('TAIL-MARKER'), true);
  assert.equal(noisy.stderr.length <= 8 * 1024 && noisy.stderr.length > 7 * 1024, true, 'stderr 同样有界');
  assert.equal(noisy.stderr.includes('TAIL-MARKER'), true);
  assert.equal(noisy.outputTruncated, true);
  assert.equal(noisy.outputOmittedChars > 0, true);
  assert.equal(noisyFixture.created[0].stats().processes, 0);
});

test('SWD probe/erase/reset：真实目标的识别字段、授权、输出与回收', async () => {
  const probeFixture = swdFixtureBackend({ mode: 'normal' });
  const probeAuth = [];
  const probed = await probeFixture.backend.execute({
    action: 'probe',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware(probeAuth) });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.action, 'probe');
  assert.equal(probed.backend, 'openocd');
  assert.equal(probed.transport, 'swd');
  assert.equal(probed.profile, SWD_PROFILE);
  assert.equal(probed.deviceId, `stm32f4x:${SWD_SERIAL}`);
  assert.equal(probed.probeSerial, SWD_SERIAL);
  assert.equal(probed.chip, 'stm32f4x');
  assert.equal(probed.target, 'stm32f4x.cpu');
  assert.equal(probed.targetType, 'cortex_m');
  assert.equal(probed.targetState, 'running');
  assert.equal(probed.dpidr, '0x2ba01477');
  assert.equal(probed.swdTransport, 'swd');
  assert.deepEqual(probed.chipIdentity, {
    source: 'memory-register',
    register: '0xe0042000',
    width: 32,
    mask: '0xfff',
    rawValue: '0x10036413',
    deviceId: '0x413',
    chip: 'stm32f4x',
  });
  assert.equal(probed.cpu0Examined, true);
  assert.equal(probed.dualCoreClaim, false);
  assert.equal(probed.toolVersion, 'v0.12.0-esp32-20240318');
  assert.equal(probed.executed, true);
  assert.equal(probed.exitCode, 0);
  assert.equal(probed.verification, 'skipped');
  assert.equal(probed.outcome, 'succeeded');
  assert.equal(probed.cleanup.ok, true);
  assert.equal(probeAuth.length, 1);
  assert.match(probed.stderr, /CMSIS-DAP: Serial# = SN-SWD-0001/);
  assert.match(probed.stderr, /SWD DPIDR 0x2ba01477/);
  assert.match(probed.stderr, /cmd transport select/);
  assert.match(probed.stderr, /cmd dap info/);
  assert.match(probed.stderr, /cmd read_memory 0xe0042000 32 1/);
  assert.equal(probed.stderr.includes('esp32s3'), false);
  assert.equal(probeFixture.created[0].stats().processes, 0);

  const chipMismatchFixture = swdFixtureBackend({ mode: 'normal' });
  const chipMismatch = await chipMismatchFixture.backend.execute({
    action: 'probe',
    expectedChip: 'stm32f1',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(chipMismatch.ok, false);
  assert.equal(chipMismatch.error.code, 'flash/chip-mismatch');
  assert.equal(chipMismatch.error.details.expectedChip, 'stm32f1');
  assert.equal(chipMismatch.error.details.observedChip, 'stm32f4x');
  assert.equal(chipMismatch.executed, false);
  assert.equal(chipMismatch.outcome, 'not-executed');
  assert.equal((chipMismatch.stderr.match(/curstate/g) ?? []).length, 1, 'open 后复核失败不得再发 probe state 查询');
  assert.equal(chipMismatchFixture.created[0].stats().processes, 0);

  const eraseFixture = swdFixtureBackend({ mode: 'normal' });
  const eraseAuth = [];
  const erased = await eraseFixture.backend.execute({
    action: 'erase',
    offset: '0x08000000',
    size: '0x1000',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware(eraseAuth) });
  assert.equal(erased.ok, true, JSON.stringify(erased));
  assert.equal(erased.action, 'erase');
  assert.equal(erased.backend, 'openocd');
  assert.equal(erased.transport, 'swd');
  assert.equal(erased.offset, '0x8000000');
  assert.equal(erased.size, 4096);
  assert.equal(erased.executed, true);
  assert.equal(erased.verification, 'skipped');
  assert.equal(erased.outcome, 'succeeded');
  assert.equal(erased.cleanup.ok, true);
  assert.match(erased.stderr, /cmd flash erase_address 0x8000000 0x1000/);
  assert.equal(eraseAuth.length, 2);
  assert.equal(eraseFixture.created[0].stats().processes, 0);

  const resetFixture = swdFixtureBackend({ mode: 'normal' });
  const resetAuth = [];
  const reset = await resetFixture.backend.execute({ action: 'reset', timeoutMs: 3000 }, {
    beforeHardware: allowHardware(resetAuth),
  });
  assert.equal(reset.ok, true, JSON.stringify(reset));
  assert.equal(reset.action, 'reset');
  assert.equal(reset.backend, 'openocd');
  assert.equal(reset.transport, 'swd');
  assert.equal(reset.resetType, 'run');
  assert.equal(reset.state, 'running');
  assert.equal(reset.executed, true);
  assert.equal(reset.outcome, 'succeeded');
  assert.equal(reset.cleanup.ok, true);
  assert.match(reset.stderr, /cmd reset run/);
  assert.equal(resetAuth.length, 2);
  assert.equal(resetFixture.created[0].stats().processes, 0);
});

test('SWD open 阶段失败：wrong-transport/无序列号/无 DPIDR/目标缺失或歧义/dap 失败都不写且不报成功', async () => {
  const cases = [
    ['wrong-transport', 'swd-not-selected'],
    ['no-serial', null],
    ['no-dpidr', 'swd-dpidr-missing'],
    ['target-missing', 'target-not-found'],
    ['target-multi', 'target-not-found'],
    ['target-duplicate', 'target-ambiguous'],
    ['dap-fail', null],
  ];
  for (const [mode, expectedReason] of cases) {
    const fixture = swdFixtureBackend({ mode });
    const result = await fixture.backend.execute({
      action: 'flash',
      firmwarePath: FIRMWARE_PATH,
      offset: '0x08000000',
      expectedChip: 'stm32f4x',
      timeoutMs: 3000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, mode);
    assert.equal(result.backend, 'openocd', mode);
    assert.equal(result.transport, 'swd', mode);
    assert.equal(result.executed, false, mode);
    assert.equal(result.outcome, 'not-executed', mode);
    assert.equal(result.verification, 'skipped', mode);
    assert.deepEqual(result.retry, { auto: false }, mode);
    assert.equal(result.cleanup.ok, true, mode);
    if (expectedReason !== null) {
      assert.equal(result.error.details.reason, expectedReason, `${mode}: ${JSON.stringify(result.error)}`);
    }
    assert.equal(/cmd flash write_image/.test(result.stderr ?? ''), false, `${mode}: 不得发写入命令`);
    assert.equal(fixture.created[0].stats().processes, 0, mode);
  }
});

test('SWD 配置可选：自定义 CMSIS-DAP 接口/目标配置/目标名/芯片均真实传入夹具', async () => {
  const fixture = swdFixtureBackend({
    mode: 'normal',
    interfaceConfig: 'interface/cmsis-dap-custom.cfg',
    targetConfig: 'target/custom.cfg',
    targetName: 'custom.cpu',
    chipIdentity: {
      register: '0xE0042000',
      mask: '0xfff',
      ids: { '0x413': 'custom' },
    },
    env: {
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap-custom.cfg',
      FAKE_SWD_EXPECT_TARGET: 'target/custom.cfg',
      FAKE_SWD_TARGET_NAME: 'custom.cpu',
    },
  });
  const planned = await fixture.backend.execute({
    action: 'plan',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'custom',
  }, {});
  assert.equal(planned.ok, true, JSON.stringify(planned));
  const probed = await fixture.backend.execute({
    action: 'probe',
    expectedChip: 'custom',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(probed.ok, true, JSON.stringify(probed));
  assert.equal(probed.chip, 'custom');
  assert.equal(probed.target, 'custom.cpu');
  assert.equal(probed.targetType, 'cortex_m');
  assert.equal(probed.probeSerial, SWD_SERIAL);
  const args = fixture.created[0].diagnostics().args;
  assert.equal(args.includes('interface/cmsis-dap-custom.cfg'), true);
  assert.equal(args.includes('target/custom.cfg'), true);
  assert.equal(args.includes('interface/cmsis-dap.cfg'), false);
  assert.equal(args.includes('target/stm32f4x.cfg'), false);
  assert.match(probed.stderr, /custom\.cpu/);
  assert.equal(fixture.created[0].stats().processes, 0);

  const flashFixture = swdFixtureBackend({
    mode: 'normal',
    interfaceConfig: 'interface/cmsis-dap-custom.cfg',
    targetConfig: 'target/custom.cfg',
    targetName: 'custom.cpu',
    targetChip: 'customchip',
    chipIdentity: {
      register: '0xe0042000',
      mask: '0xfff',
      ids: { '0x413': 'customchip' },
    },
    env: {
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap-custom.cfg',
      FAKE_SWD_EXPECT_TARGET: 'target/custom.cfg',
      FAKE_SWD_TARGET_NAME: 'custom.cpu',
    },
  });
  const flashed = await flashFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'customchip',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.chip, 'customchip');
  assert.equal(flashed.verification, 'passed');
  assert.equal(flashed.outcome, 'succeeded');
  assert.match(flashed.stderr, /cmd flash write_image erase "<firmware>" 0x8000000 bin/);
  assert.match(flashed.stdout, /verified \d+ bytes from file <firmware>/);
  assert.equal(flashFixture.created[0].stats().processes, 0);

  const unconfiguredFixture = swdFixtureBackend({
    mode: 'normal',
    interfaceConfig: 'interface/cmsis-dap-custom.cfg',
    targetConfig: 'target/custom.cfg',
    targetName: 'custom.cpu',
    targetChip: 'customchip',
    env: {
      FAKE_SWD_EXPECT_INTERFACE: 'interface/cmsis-dap-custom.cfg',
      FAKE_SWD_EXPECT_TARGET: 'target/custom.cfg',
      FAKE_SWD_TARGET_NAME: 'custom.cpu',
    },
  });
  const unconfigured = await unconfiguredFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'customchip',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(unconfigured.ok, false);
  assert.equal(unconfigured.error.code, 'device/unverified');
  assert.equal(unconfigured.error.details.reason, 'chip-identity-unconfigured');
  assert.equal(unconfigured.executed, false);
  assert.equal(unconfigured.outcome, 'not-executed');
  assert.equal(unconfigured.device, 'unverified');
  assert.equal(/cmd flash/.test(unconfigured.stderr ?? ''), false);
  assert.equal(/cmd read_memory/.test(unconfigured.stderr ?? ''), false, '无硬件识别描述时不得猜读或自证');
  assert.equal(unconfiguredFixture.created[0].stats().processes, 0);
});

test('SWD 独立硬件识别：同探针/通用 DPIDR、配置仍为 stm32f4x 但实际器件不同，在写擦复位前拒绝', async () => {
  const actions = [
    { action: 'probe', expectedChip: 'stm32f4x' },
    { action: 'flash', firmwarePath: FIRMWARE_PATH, offset: '0x08000000', expectedChip: 'stm32f4x' },
    { action: 'erase', offset: '0x08000000', size: '0x1000', expectedChip: 'stm32f4x' },
    { action: 'reset', expectedChip: 'stm32f4x' },
  ];
  for (const request of actions) {
    const fixture = swdFixtureBackend({ mode: 'chip-id-mismatch' });
    const result = await fixture.backend.execute({
      ...request,
      timeoutMs: 3000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, request.action);
    assert.equal(result.backend, 'openocd', request.action);
    assert.equal(result.transport, 'swd', request.action);
    assert.equal(result.error.code, 'device/target-absent', request.action);
    assert.equal(result.error.details.reason, 'chip-identity-mismatch', request.action);
    assert.equal(result.error.details.expectedChip, 'stm32f4x', request.action);
    assert.equal(result.error.details.observedDeviceId, '0x410', request.action);
    assert.equal(result.error.details.rawIdcode, '0x10036410', request.action);
    assert.equal(result.error.details.source, 'memory-register', request.action);
    assert.equal(result.error.details.register, '0xe0042000', request.action);
    assert.equal(result.error.details.expectedDeviceIds.includes('0x413'), true, request.action);
    assert.equal(result.executed, false, request.action);
    assert.equal(result.outcome, 'not-executed', request.action);
    assert.equal(result.verification, 'skipped', request.action);
    assert.equal(result.device, 'unverified', request.action);
    assert.deepEqual(result.retry, { auto: false }, request.action);
    assert.equal(result.cleanup.ok, true, request.action);
    assert.match(result.stderr, /CMSIS-DAP: Serial# = SN-SWD-0001/);
    assert.match(result.stderr, /SWD DPIDR 0x2ba01477/);
    assert.match(result.stderr, /cmd read_memory 0xe0042000 32 1/);
    assert.equal(/cmd flash write_image|cmd flash verify_image|cmd flash erase_address|cmd reset/.test(result.stderr ?? ''), false, `${request.action}: 实际器件不符不得写擦或复位`);
    assert.equal(fixture.factoryOptions[0].profile, DEBUG_OPENOCD_PROFILE_SWD);
    assert.equal(fixture.factoryOptions[0].targetChip, 'stm32f4x');
    assert.equal(fixture.created[0].stats().processes, 0, request.action);
  }

  const zeroFixture = swdFixtureBackend({ mode: 'chip-id-zero' });
  const zero = await zeroFixture.backend.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(zero.ok, false);
  assert.equal(zero.error.code, 'device/target-absent');
  assert.equal(zero.error.details.reason, 'chip-identity-mismatch');
  assert.equal(zero.error.details.observedDeviceId, '0x0');
  assert.equal(zero.error.details.rawIdcode, '0x00000000');
  assert.equal(zero.executed, false);
  assert.equal(zero.outcome, 'not-executed');
  assert.equal(/cmd flash write_image|cmd flash verify_image|cmd flash erase_address|cmd reset/.test(zero.stderr ?? ''), false);
  assert.equal(zeroFixture.created[0].stats().processes, 0);
});

test('SWD 硬件识别证据不足：读失败/空回包/畸形/dap 无可识别证据均保持零写擦', async () => {
  const cases = [
    ['chip-id-read-fail', 'chip-identity-read-failed'],
    ['chip-id-missing', 'chip-identity-missing'],
    ['chip-id-malformed', 'chip-identity-malformed'],
    ['dap-empty', 'swd-dap-info-unrecognized'],
  ];
  for (const [mode, expectedReason] of cases) {
    const fixture = swdFixtureBackend({ mode });
    const result = await fixture.backend.execute({
      action: 'flash',
      firmwarePath: FIRMWARE_PATH,
      offset: '0x08000000',
      expectedChip: 'stm32f4x',
      timeoutMs: 3000,
    }, { beforeHardware: allowHardware() });
    assert.equal(result.ok, false, mode);
    assert.equal(result.error.code, 'device/unverified', mode);
    assert.equal(result.error.details.reason, expectedReason, `${mode}: ${JSON.stringify(result.error)}`);
    assert.equal(result.executed, false, mode);
    assert.equal(result.outcome, 'not-executed', mode);
    assert.equal(result.verification, 'skipped', mode);
    assert.equal(result.device, 'unverified', mode);
    assert.deepEqual(result.retry, { auto: false }, mode);
    assert.equal(result.cleanup.ok, true, mode);
    assert.equal(/cmd flash write_image|cmd flash verify_image|cmd flash erase_address|cmd reset/.test(result.stderr ?? ''), false, `${mode}: 证据不足不得写擦或复位`);
    if (mode === 'dap-empty') {
      assert.equal(/cmd read_memory/.test(result.stderr ?? ''), false, mode);
    } else {
      assert.match(result.stderr, /cmd read_memory 0xe0042000 32 1/, mode);
    }
    assert.equal(fixture.created[0].stats().processes, 0, mode);
  }
});

test('SWD 绑定：缺序列号/冲突绑定零适配器；目标与预期不符在 open 后零命令拒绝', async () => {
  let created = 0;
  const missing = createOpenOcdFlashBackend({
    fileSystem: createFileSystem(),
    adapterFactory: () => { created += 1; throw new Error('should not create'); },
  });
  const missingResult = await missing.execute({ action: 'probe', timeoutMs: 1000 }, { beforeHardware: allowHardware() });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.error.code, 'flash/invalid-plan');
  assert.equal(missingResult.error.details.reason, 'probe-binding-required');
  assert.equal(created, 0);

  const conflictFixture = swdFixtureBackend({ mode: 'normal' });
  const conflict = await conflictFixture.backend.execute({
    action: 'probe',
    probeSerial: 'SN-OTHER',
    timeoutMs: 1000,
  }, { beforeHardware: allowHardware() });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.error.code, 'flash/invalid-plan');
  assert.equal(conflict.error.details.reason, 'probe-binding-conflict');
  assert.equal(conflictFixture.created.length, 0);

  const serialMismatchFixture = swdFixtureBackend({
    mode: 'serial-mismatch',
    expectedSerial: 'SN-EXPECTED-OTHER',
  });
  const serialMismatch = await serialMismatchFixture.backend.execute({
    action: 'probe',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(serialMismatch.ok, false);
  assert.equal(serialMismatch.error.details.reason, 'probe-serial-mismatch');
  assert.equal(serialMismatch.executed, false);
  assert.equal(serialMismatch.outcome, 'not-executed');
  assert.equal(/cmd flash/.test(serialMismatch.stderr ?? ''), false);
  assert.equal(serialMismatchFixture.created[0].stats().processes, 0);

  const mismatchedOpenFixture = swdFixtureBackend({ mode: 'normal' });
  // stm32f1 与配置目标 stm32f4x 在 plan 就拒绝；probe 则在 open 后统一复核真实芯片时拒绝。
  const probeMismatch = await mismatchedOpenFixture.backend.execute({
    action: 'probe',
    expectedChip: 'stm32f1',
    timeoutMs: 3000,
  }, { beforeHardware: allowHardware() });
  assert.equal(probeMismatch.ok, false);
  assert.equal(probeMismatch.error.code, 'flash/chip-mismatch');
  assert.equal(probeMismatch.executed, false);
  assert.equal(probeMismatch.outcome, 'not-executed');
  assert.equal(mismatchedOpenFixture.created[0].stats().processes, 0);
});

test('SWD 能力垂直切片：烧录写入 FlashRecord 白名单记录并可 history 回读', async () => {
  const fixture = swdFixtureBackend({ mode: 'normal' });
  const records = createFlashRecordStore();
  const capability = createFlashCapability({
    backends: [fixture.backend],
    records,
    fileSystem: createFileSystem(),
    now: () => 1_800_000_000_000,
  });
  const authCalls = [];
  const flashed = await capability.execute({
    action: 'flash',
    firmwarePath: FIRMWARE_PATH,
    offset: '0x08000000',
    sha256: FIRMWARE_SHA,
    expectedChip: 'stm32f4x',
    timeoutMs: 3000,
  }, { scope: SCOPE, beforeHardware: allowHardware(authCalls), operationId: 'op-swd-cap-1' });
  assert.equal(flashed.ok, true, JSON.stringify(flashed));
  assert.equal(flashed.backend, 'openocd');
  assert.equal(flashed.transport, 'swd');
  assert.equal(flashed.verification, 'passed');
  assert.equal(flashed.outcome, 'succeeded');
  assert.equal(flashed.cleanup.ok, true);
  assert.equal(authCalls.length, 2);
  assert.equal(fixture.created[0].stats().processes, 0);

  const history = await capability.execute({ action: 'history' }, { scope: SCOPE });
  assert.equal(history.ok, true, JSON.stringify(history));
  assert.equal(history.total, 1);
  const record = history.records[0];
  assert.equal(record.backend, 'openocd');
  assert.equal(record.transport, 'swd');
  assert.equal(record.deviceKey.deviceId, `stm32f4x:${SWD_SERIAL}`);
  assert.equal(record.verification, 'passed');
  assert.equal(record.outcome, 'succeeded');
  assert.equal(JSON.stringify(record).includes('firmware-swd.bin'), false);
  assert.equal(JSON.stringify(record).includes('skylight-flash-'), false);
});
