import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { createOpenOcdFlashBackend } from '../host/flash-openocd-backend.js';
import { createFlashCapability } from '../host/flash-capability.js';
import { createFlashRecordStore } from '../host/flash-records.js';
import { createControlAuthorizer } from '../host/control-authorizer.js';
import { createHostServices } from '../app/services.mjs';
import { actionHarness } from './action-harness.mjs';

/**
 * item 251 PR-2：debug_session launch/attach 垂直切片（fixture 驱动，不接真机/实烧/窗口）。
 * 真实 Debug/Flash OpenOCD 夹具均只起离线假进程；flash 请求走 PR-1 多后端契约与能力层。
 */

const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-launch-attach';
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE = `usb-jtag:${MAC}`;
const FW_PATH = 'C:\\private\\fw\\app.bin';
const FIRMWARE = Buffer.from('firmware-image-launch-attach-fixture');
const FW_SHA = createHash('sha256').update(FIRMWARE).digest('hex');
const OTHER_SHA = 'd'.repeat(64);

const tempDirs = [];
const adapters = new Set();
after(async () => {
  for (const adapter of adapters) await adapter.close().catch(() => {});
  for (const dir of tempDirs) await rmSync(dir, { recursive: true, force: true });
});

/** 合成最小 ELF32 Xtensa（仅符号表与可哈希文件体；不是真实固件）。 */
function buildElf(symbols = [{ name: 'app_main', address: 0x42000000, size: 4, type: 2 }]) {
  const shstr = Buffer.from('\0.shstrtab\0.strtab\0.symtab\0', 'utf8');
  const shstrOff = (name) => shstr.indexOf(Buffer.from(`\0${name}\0`)) + 1;
  const names = symbols.map((symbol) => symbol.name);
  const strtab = Buffer.concat([Buffer.from([0]), ...names.map((name) => Buffer.from(`${name}\0`, 'utf8'))]);
  const nameOffsets = new Map();
  let cursor = 1;
  for (const name of names) { nameOffsets.set(name, cursor); cursor += Buffer.byteLength(name) + 1; }
  const symtab = Buffer.alloc(16 * (symbols.length + 1));
  symbols.forEach((symbol, index) => {
    const at = 16 * (index + 1);
    symtab.writeUInt32LE(nameOffsets.get(symbol.name), at);
    symtab.writeUInt32LE(symbol.address >>> 0, at + 4);
    symtab.writeUInt32LE(symbol.size ?? 0, at + 8);
    symtab[at + 12] = (1 << 4) | (symbol.type ?? 2);
    symtab[at + 13] = 0;
    symtab.writeUInt16LE(1, at + 14);
  });
  const shstrOffValue = 52;
  const strtabOffValue = shstrOffValue + shstr.length;
  const symtabOffValue = strtabOffValue + strtab.length;
  const shoff = symtabOffValue + symtab.length;
  const header = Buffer.alloc(52);
  header[0] = 0x7f; header[1] = 0x45; header[2] = 0x4c; header[3] = 0x46;
  header[4] = 1; header[5] = 1; header[6] = 1;
  header.writeUInt16LE(2, 16);
  header.writeUInt16LE(94, 18);
  header.writeUInt32LE(1, 20);
  header.writeUInt32LE(shoff, 32);
  header.writeUInt16LE(52, 40);
  header.writeUInt16LE(40, 46);
  header.writeUInt16LE(4, 48);
  header.writeUInt16LE(1, 50);
  const sections = Buffer.alloc(40 * 4);
  const writeSection = (index, nameOffset, type, offset, size, link = 0, entsize = 0) => {
    const at = 40 * index;
    sections.writeUInt32LE(nameOffset, at);
    sections.writeUInt32LE(type, at + 4);
    sections.writeUInt32LE(offset, at + 16);
    sections.writeUInt32LE(size, at + 20);
    sections.writeUInt32LE(link, at + 24);
    sections.writeUInt32LE(1, at + 32);
    sections.writeUInt32LE(entsize, at + 36);
  };
  writeSection(1, shstrOff('.shstrtab'), 3, shstrOffValue, shstr.length, 0, 0);
  writeSection(2, shstrOff('.strtab'), 3, strtabOffValue, strtab.length, 0, 0);
  writeSection(3, shstrOff('.symtab'), 2, symtabOffValue, symtab.length, 2, 16);
  return Buffer.concat([header, shstr, strtab, symtab, sections]);
}

const tempWork = mkdtempSync(join(tmpdir(), 'skylight-launch-attach-elf-'));
tempDirs.push(tempWork);
const ELF_PATH = join(tempWork, 'app.elf');
const ELF_BUFFER = buildElf();
writeFileSync(ELF_PATH, ELF_BUFFER);
const ELF_SHA = createHash('sha256').update(ELF_BUFFER).digest('hex');

function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-launch-attach-home-'));
  tempDirs.push(dir);
  return dir;
}

function gateEnv(home = tempHome()) {
  return {
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_HOME: home,
    SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
}

function createFileSystem(files = { [FW_PATH]: FIRMWARE }) {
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

function makeFlashFixture({ mode = 'normal', calls = [], records = createFlashRecordStore() } = {}) {
  const fileSystem = createFileSystem();
  const backend = createOpenOcdFlashBackend({
    profile: 'esp32-jtag',
    expectedSerial: MAC,
    adapterFactory: (options) => {
      const adapter = createOpenOcdAdapter({
        ...options,
        command: process.execPath,
        prefixArgs: [FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: mode },
        startupTimeoutMs: 5000,
        requestTimeoutMs: 2000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 50,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      adapters.add(adapter);
      return adapter;
    },
    fileSystem,
    now: () => T0,
  });
  const wrapped = {
    id: backend.id,
    transport: backend.transport,
    capabilities: backend.capabilities,
    execute: async (request, context) => {
      calls.push({ action: request.action, request, context });
      return backend.execute(request, context);
    },
  };
  const capability = createFlashCapability({
    backends: [wrapped],
    records,
    fileSystem,
    now: () => T0,
  });
  return { capability, calls, backend, records };
}

const probeEnumerator = async () => [{
  probeRef: PROBE,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
}];

function makeHarness({
  flashCapability = null,
  readFirmwareIdentity = null,
  controlAuthorizer = null,
  debugFixtureMode = 'normal',
  flashCalls = null,
} = {}) {
  const home = tempHome();
  const devices = createDeviceService({ now: () => T0 });
  const debugAdapters = [];
  const readerCalls = [];
  const debugTools = createDebugToolService({
    enabled: true,
    devices,
    env: gateEnv(home),
    now: () => T0,
    elfs: { app: ELF_PATH },
    enumerateProbes: probeEnumerator,
    requestTimeoutMs: 1000,
    closeTimeoutMs: 800,
    openTimeoutMs: 15_000,
    flashCapability,
    ...(readFirmwareIdentity === null ? {} : {
      readFirmwareIdentity: async (input) => {
        readerCalls.push(input);
        return await readFirmwareIdentity(input);
      },
    }),
    adapterFactory: (options) => {
      const adapter = createOpenOcdAdapter({
        ...options,
        command: process.execPath,
        prefixArgs: [FIXTURE],
        scriptsDir: process.cwd(),
        env: { ...process.env, FAKE_OPENOCD_MODE: debugFixtureMode },
        expectedSerial: options.expectedSerial ?? MAC,
        adapterSerial: options.adapterSerial ?? MAC,
        requestTimeoutMs: 1000,
        startupTimeoutMs: 5000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 100,
        closeGraceMs: 300,
        killWaitMs: 2000,
      });
      adapters.add(adapter);
      debugAdapters.push(adapter);
      return adapter;
    },
  });
  const harness = actionHarness({
    services: { devices, debugTools },
    now: () => T0,
    ...(controlAuthorizer === null ? {} : { controlAuthorizer }),
  });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const call = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
    {
      action,
      params: { projectKey: PROJECT, ...params },
      client: { kind: 'mcp', pid: 1 },
    },
    {
      token: options.token ?? token,
      ...(options.operationId === undefined ? {} : { operationId: options.operationId }),
    },
  );
  return { ...harness, home, devices, debugTools, call, token, debugAdapters, readerCalls, flashCalls };
}

async function closeIfOpen(h, result) {
  if (result?.ok !== true) return;
  const sessionId = result.value?.session?.sessionId;
  const generation = result.value?.session?.generation;
  if (typeof sessionId !== 'string') return;
  await h.call('debug.session', {
    action: 'close', devSessionId: sessionId, generation, reason: 'test-cleanup',
  });
}

async function disposeHarness(h) {
  await h.debugTools.dispose();
}

const BASE = Object.freeze({
  deviceRef: DEVICE,
  probeRef: PROBE,
  profileRef: 'esp32s3',
  elfRef: 'app',
  onClose: 'leave',
});

const FLASH_PARAMS = Object.freeze({
  backend: 'openocd-jtag',
  transport: 'jtag',
  firmwarePath: FW_PATH,
  offset: '0x10000',
  sha256: FW_SHA,
  expectedChip: 'esp32s3',
  probeSerial: MAC,
  expectedSerial: MAC,
  verify: true,
  timeoutMs: 3000,
});

test('launch: mismatch pre-validates via flash plan, flashes aligned firmware, then opens debug', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const h = makeHarness({
    flashCapability: flash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-flash-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.mode, 'launch');
    assert.equal(result.value.session?.sessionId?.startsWith('dbg-'), true);
    assert.equal(result.value.launch.comparison.status, 'mismatch');
    assert.equal(result.value.launch.comparison.basis, 'source-elf-sha256');
    assert.equal(result.value.launch.flash.performed, true);
    assert.equal(result.value.launch.flash.outcome, 'succeeded');
    assert.equal(result.value.launch.flash.executed, true);
    assert.equal(result.value.launch.flash.verification, 'passed');
    assert.equal(result.value.launch.flash.device, 'online');
    assert.equal(result.value.launch.flash.backend, 'openocd-jtag');
    assert.equal(result.value.launch.flash.transport, 'jtag');
    assert.match(result.value.launch.flash.flashId, /^flash-/);
    assert.equal(result.value.launch.flash.fingerprint.imageSha256, FW_SHA);
    assert.deepEqual(result.value.warnings, []);
    assert.deepEqual(calls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(h.debugAdapters.length, 1, 'flash 完成后才打开调试适配器');
    assert.equal(h.readerCalls.length, 1);
    assert.equal(h.readerCalls[0].target.deviceId, DEVICE);
    assert.equal(h.readerCalls[0].elf.sha256, ELF_SHA);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('app.bin'), false, '回包不得泄露宿主固件路径');
    assert.equal(serialized.includes('skylight-flash-'), false, '回包不得泄露临时快照路径');
    const history = await flash.capability.execute({ action: 'history' }, { scope: { level: 'project', projectKey: PROJECT } });
    assert.equal(history.total, 1);
    assert.equal(history.records[0].firmware.imageSha256, FW_SHA);
    assert.equal(history.records[0].outcome, 'succeeded');
    await closeIfOpen(h, result);
  } finally {
    await disposeHarness(h);
  }
});

test('launch: matching onboard ELF opens without flash; mismatch without flash config fails before open', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const matching = makeHarness({
    flashCapability: flash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
  });
  try {
    const result = await matching.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-match-1',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.mode, 'launch');
    assert.equal(result.value.launch.comparison.status, 'match');
    assert.equal(result.value.launch.flash.performed, false);
    assert.equal(calls.length, 0, '无需烧录且未配置 flash 时不得调用 flash 能力');
    assert.equal(matching.debugAdapters.length, 1);
    assert.equal(result.value.elf.match.verified, true);
    await closeIfOpen(matching, result);
  } finally {
    await disposeHarness(matching);
  }

  const calls2 = [];
  const flash2 = makeFlashFixture({ calls: calls2 });
  const mismatch = makeHarness({
    flashCapability: flash2.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await mismatch.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-no-flash-1',
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'unsupported');
    assert.equal(result.error.details?.reason, 'flash-config-required');
    assert.equal(result.error.executed, false);
    assert.equal(calls2.length, 0, '无 flash 配置不得启动烧录计划/烧录');
    assert.equal(mismatch.debugAdapters.length, 0, '校验失败不得打开调试适配器');
  } finally {
    await disposeHarness(mismatch);
  }

  const calls3 = [];
  const flash3 = makeFlashFixture({ calls: calls3 });
  const unknown = makeHarness({
    flashCapability: flash3.capability,
    readFirmwareIdentity: async () => null,
  });
  try {
    const result = await unknown.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-unknown-no-flash-1',
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.details?.reason, 'flash-config-required');
    assert.equal(result.error.executed, false);
    assert.equal(calls3.length, 0);
    assert.equal(unknown.debugAdapters.length, 0);
  } finally {
    await disposeHarness(unknown);
  }
});

test('launch: matching board with flash config only pre-validates plan; implicit binding fills debug target', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const h = makeHarness({
    flashCapability: flash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
  });
  try {
    const { probeSerial: _probeSerial, expectedSerial: _expectedSerial, expectedChip: _expectedChip, ...withoutBinding } = FLASH_PARAMS;
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-match-plan-1', flash: withoutBinding,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.launch.comparison.status, 'match');
    assert.equal(result.value.launch.flash.performed, false);
    assert.equal(result.value.launch.flash.phase, 'not-needed');
    assert.deepEqual(calls.map((entry) => entry.action), ['plan'], '一致时只做离线 plan 校验，绝不提交 flash');
    assert.equal(calls[0].request.expectedChip, 'esp32s3');
    assert.equal(calls[0].request.probeSerial, MAC);
    assert.equal(calls[0].request.expectedSerial, MAC);
    assert.equal(h.debugAdapters.length, 1);
    await closeIfOpen(h, result);
  } finally {
    await disposeHarness(h);
  }
});

test('launch: unknown onboard firmware flashes, and post-flash debug open failure still reports flash success', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const h = makeHarness({
    flashCapability: flash.capability,
    debugFixtureMode: 'crash-on-open',
    readFirmwareIdentity: async () => null,
  });
  try {
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-flash-open-fail-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true, 'flash 已执行，后续 open 失败不得报 not-executed');
    assert.notEqual(result.outcome, 'not-executed');
    assert.equal(result.error.details?.launch?.comparison?.status, 'unknown');
    assert.equal(result.error.details?.launch?.flash?.performed, true);
    assert.equal(result.error.details?.launch?.flash?.outcome, 'succeeded');
    assert.equal(result.error.details?.launch?.flash?.executed, true);
    assert.deepEqual(calls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(h.debugAdapters.length, 1, 'flash 后确实尝试过打开调试适配器');
    const history = await flash.capability.execute({ action: 'history' }, { scope: { level: 'project', projectKey: PROJECT } });
    assert.equal(history.total, 1);
    assert.equal(history.records[0].outcome, 'succeeded');
  } finally {
    await disposeHarness(h);
  }
});

test('launch: failed flash verification does not open debug and reports flash outcome', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls, mode: 'flash-verify-fail' });
  const h = makeHarness({
    flashCapability: flash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-verify-fail-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'failed');
    assert.equal(result.error.executed, true);
    assert.equal(result.error.details?.reason, 'flash-not-confirmed');
    assert.equal(result.error.details?.launch?.flash?.performed, true);
    assert.equal(result.error.details?.launch?.flash?.outcome, 'failed');
    assert.equal(result.error.details?.launch?.flash?.verification, 'failed');
    assert.deepEqual(calls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(h.debugAdapters.length, 0, '烧录未确认成功不得打开调试');
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('app.bin'), false);
  } finally {
    await disposeHarness(h);
  }
});

test('attach: mismatch never flashes and warns; match has no warning; attach rejects flash params', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const mismatch = makeHarness({
    flashCapability: flash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await mismatch.call('debug.session', {
      action: 'attach', ...BASE, requestId: 'attach-mismatch-1',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.mode, 'attach');
    assert.equal(result.value.attach.neverFlashes, true);
    assert.equal(result.value.attach.comparison.status, 'mismatch');
    assert.equal(result.value.warnings.length, 1);
    assert.equal(result.value.warnings[0].code, 'elf-firmware-mismatch');
    assert.equal(result.warnings[0].code, 'elf-firmware-mismatch');
    assert.match(result.value.warnings[0].message, /attach 绝不会烧录/);
    assert.equal(result.value.elf.match.verified, false);
    assert.equal(calls.length, 0, 'attach 即使不一致也绝不调用 flash 能力');
    assert.equal(mismatch.debugAdapters.length, 1);
    await closeIfOpen(mismatch, result);

    const rejected = await mismatch.call('debug.session', {
      action: 'attach', ...BASE, requestId: 'attach-flash-reject-1', flash: FLASH_PARAMS,
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.error.code, 'invalid_argument');
    assert.equal(rejected.error.details?.reason, 'attach-never-flashes');
    assert.equal(rejected.error.executed, false);
    assert.equal(calls.length, 0, 'attach 带 flash 参数在硬件前拒绝');
    assert.equal(mismatch.debugAdapters.length, 1, '拒绝请求不得打开第二个调试适配器');
  } finally {
    await disposeHarness(mismatch);
  }

  const calls2 = [];
  const flash2 = makeFlashFixture({ calls: calls2 });
  const match = makeHarness({
    flashCapability: flash2.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
  });
  try {
    const result = await match.call('debug.session', {
      action: 'attach', ...BASE, requestId: 'attach-match-1',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.attach.comparison.status, 'match');
    assert.deepEqual(result.value.warnings, []);
    assert.equal(result.value.elf.match.verified, true);
    assert.equal(calls2.length, 0);
    await closeIfOpen(match, result);
  } finally {
    await disposeHarness(match);
  }

  const calls3 = [];
  const flash3 = makeFlashFixture({ calls: calls3 });
  const unknown = makeHarness({
    flashCapability: flash3.capability,
    readFirmwareIdentity: async () => { throw new Error('probe read failed'); },
  });
  try {
    const result = await unknown.call('debug.session', {
      action: 'attach', ...BASE, requestId: 'attach-read-failed-1',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.attach.comparison.status, 'unknown');
    assert.equal(result.value.warnings.length, 1);
    assert.equal(result.value.warnings[0].code, 'firmware-identity-read-failed');
    assert.equal(calls3.length, 0);
    assert.equal(unknown.debugAdapters.length, 1);
    await closeIfOpen(unknown, result);
  } finally {
    await disposeHarness(unknown);
  }
});

test('attach: missing firmware identity reader opens with unknown warning and zero flash calls', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const h = makeHarness({ flashCapability: flash.capability, readFirmwareIdentity: null });
  try {
    const result = await h.call('debug.session', {
      action: 'attach', ...BASE, requestId: 'attach-no-reader-1',
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.attach.comparison.status, 'unknown');
    assert.equal(result.value.warnings.length, 1);
    assert.equal(result.value.warnings[0].code, 'firmware-identity-unknown');
    assert.equal(calls.length, 0);
    assert.equal(h.debugAdapters.length, 1);
    await closeIfOpen(h, result);
  } finally {
    await disposeHarness(h);
  }
});

test('host authority and existing mutex: revoked flash live auth or active debug session blocks launch', async () => {
  const authorizer = createControlAuthorizer({ now: () => T0 });
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const h = makeHarness({
    flashCapability: flash.capability,
    controlAuthorizer: authorizer,
    readFirmwareIdentity: async () => {
      // 进入烧录前（plan 之后、真实 flash 提交前）撤销项目授权；flash 活体回调必须拒绝。
      authorizer.revoke({ level: 'project', projectKey: PROJECT });
      return { sourceElfSha256: OTHER_SHA };
    },
  });
  try {
    const revoked = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-revoked-1', flash: FLASH_PARAMS,
    });
    assert.equal(revoked.ok, false, JSON.stringify(revoked));
    assert.equal(revoked.error.code, 'permission_denied');
    assert.equal(revoked.error.executed, false);
    assert.equal(revoked.error.details?.launch?.flash?.executed, false);
    assert.equal(h.debugAdapters.length, 0, '授权撤销后不得打开调试');
  } finally {
    await disposeHarness(h);
  }

  const calls2 = [];
  const flash2 = makeFlashFixture({ calls: calls2 });
  const active = makeHarness({
    flashCapability: flash2.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const opened = await active.call('debug.session', {
      action: 'open', ...BASE, requestId: 'open-existing-1',
    });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const before = active.debugAdapters.length;
    const blocked = await active.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'launch-busy-1', flash: FLASH_PARAMS,
    });
    assert.equal(blocked.ok, false, JSON.stringify(blocked));
    assert.equal(blocked.error.code, 'busy', JSON.stringify(blocked.error));
    assert.equal(blocked.error.executed, false);
    assert.equal(calls2.length, 0, '既有调试会话互斥在烧录前拒绝');
    assert.equal(active.debugAdapters.length, before, '不得新建第二个调试适配器');
    await closeIfOpen(active, opened);
  } finally {
    await disposeHarness(active);
  }
});

test('MCP tool schema: attach rejects flash and launch.elfRef is required', async () => {
  const { TOOLS, toolArgumentProblem } = await import('../host/mcp-face.js');
  const tool = TOOLS.find((entry) => entry.name === 'debug_session');
  const attach = {
    project: PROJECT, action: 'attach', ...BASE, requestId: 'attach-schema-1',
  };
  assert.equal(toolArgumentProblem(tool, attach), null);
  const attachFlash = { ...attach, flash: FLASH_PARAMS };
  assert.match(toolArgumentProblem(tool, attachFlash) ?? '', /flash/);
  const launchNoElf = {
    project: PROJECT, action: 'launch', deviceRef: DEVICE, probeRef: PROBE, profileRef: 'esp32s3', requestId: 'r-1',
  };
  assert.match(toolArgumentProblem(tool, launchNoElf) ?? '', /elfRef|missing required/);
  const launch = {
    project: PROJECT, action: 'launch', ...BASE, requestId: 'r-1', flash: FLASH_PARAMS,
  };
  assert.equal(toolArgumentProblem(tool, launch), null);
});


test('app composition root: debug flash capability and firmware identity reader are wired into debug tools', async () => {
  const calls = [];
  const flash = makeFlashFixture({ calls });
  const root = mkdtempSync(join(tmpdir(), 'skylight-launch-attach-host-'));
  tempDirs.push(root);
  const env = { ...gateEnv(join(root, 'home')), SKYLIGHT_DEBUG_ELFS: JSON.stringify({ app: ELF_PATH }) };
  let services = null;
  try {
    services = createHostServices({
      env,
      dataDir: join(root, 'data'),
      logsDir: join(root, 'logs'),
      warn: () => {},
      debugEnumerateProbes: probeEnumerator,
      debugFlashCapability: flash.capability,
      debugReadFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
      debugAdapterFactory: (options) => {
        const adapter = createOpenOcdAdapter({
          ...options,
          command: process.execPath,
          prefixArgs: [FIXTURE],
          scriptsDir: process.cwd(),
          env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
          expectedSerial: MAC,
          adapterSerial: MAC,
          requestTimeoutMs: 1000,
          startupTimeoutMs: 5000,
          connectTimeoutMs: 1000,
          connectionLogSettleMs: 100,
          closeGraceMs: 300,
          killWaitMs: 2000,
        });
        adapters.add(adapter);
        return adapter;
      },
    });
    const harness = actionHarness({ services, now: () => T0 });
    const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
    const result = await harness.dispatcher.dispatchDebug(
      {
        action: 'debug.session',
        params: {
          projectKey: PROJECT, action: 'launch', ...BASE, requestId: 'host-launch-1',
          flash: { ...FLASH_PARAMS, firmwarePath: FW_PATH, sha256: FW_SHA },
        },
        client: { kind: 'mcp', pid: 1 },
      },
      { token },
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.mode, 'launch');
    assert.equal(result.value.launch.flash.performed, true);
    assert.deepEqual(calls.map((entry) => entry.action), ['plan', 'flash']);
    const sessionId = result.value.session.sessionId;
    await harness.dispatcher.dispatchDebug(
      {
        action: 'debug.session',
        params: { projectKey: PROJECT, action: 'close', devSessionId: sessionId, generation: result.value.session.generation },
        client: { kind: 'mcp', pid: 1 },
      },
      { token },
    );
  } finally {
    await services?.dispose?.();
  }
});
