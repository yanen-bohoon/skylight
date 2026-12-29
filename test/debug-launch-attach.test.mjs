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
import { PhysicalPortLock } from '../host/physical-port-lock.js';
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

const normFsPath = (filePath) => String(filePath).replace(/\\/g, '/');
const FW_CONFIG_PATH = 'C:/private/fw/skylight-flash-config.json';
const FW_MANIFEST_PATH = 'C:/private/fw/flash-manifest.json';

function createFileSystem(files = { [FW_PATH]: FIRMWARE }) {
  const store = new Map(Object.entries(files).map(([filePath, content]) => [normFsPath(filePath), content]));
  return {
    files: store,
    setFile(filePath, content) {
      store.set(normFsPath(filePath), content);
      return content;
    },
    deleteFile(filePath) {
      store.delete(normFsPath(filePath));
    },
    async stat(filePath) {
      const key = normFsPath(filePath);
      if (!store.has(key)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return { isFile: () => true, size: store.get(key).byteLength };
    },
    async readFile(filePath) {
      const key = normFsPath(filePath);
      if (!store.has(key)) throw Object.assign(new Error('file not found'), { code: 'ENOENT' });
      return store.get(key);
    },
  };
}

function boundFirmwareFiles({ elfSha = ELF_SHA, image = FIRMWARE } = {}) {
  const imageSha = createHash('sha256').update(image).digest('hex');
  return {
    [FW_PATH]: image,
    [FW_CONFIG_PATH]: Buffer.from(JSON.stringify({
      chip: 'esp32s3',
      flashMode: 'dio',
      flashSize: '4MB',
      flashFreq: '80m',
      flashFiles: [{ offset: '0x10000', file: 'app.bin' }],
    })),
    [FW_MANIFEST_PATH]: Buffer.from(JSON.stringify({
      chip: 'esp32s3',
      flashMode: 'dio',
      flashSize: '4MB',
      flashFreq: '80m',
      sourceElfSha256: elfSha,
      sourceElfSize: ELF_BUFFER.length,
      imageSha256: imageSha,
      imageSize: image.length,
    })),
  };
}

function makeFlashFixture({
  mode = 'normal',
  calls = [],
  records = createFlashRecordStore(),
  binding = true,
} = {}) {
  const fileSystem = createFileSystem(binding ? boundFirmwareFiles() : { [FW_PATH]: FIRMWARE });
  const flashAdapters = [];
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
      flashAdapters.push(adapter);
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
  return { capability, calls, backend, records, fileSystem, flashAdapters };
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
  enumerateProbes = null,
  physicalPortLock = null,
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
    enumerateProbes: enumerateProbes ?? probeEnumerator,
    ...(physicalPortLock === null ? {} : { physicalPortLock }),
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

const DIRECT_FLASH_REQUEST = Object.freeze({
  action: 'flash',
  backend: 'openocd-jtag',
  transport: 'jtag',
  firmwarePath: FW_PATH,
  offset: '0x10000',
  sha256: FW_SHA,
  expectedChip: 'esp32s3',
  probeSerial: MAC,
  expectedSerial: MAC,
  sourceElfSha256: ELF_SHA,
  verify: true,
  format: 'bin',
  timeoutMs: 3000,
});

function allowBackendHardware(calls = []) {
  return async (request, options) => {
    calls.push(request);
    const finalResult = options.finalSubmit({ ok: true });
    return { ok: true, finalResult };
  };
}

test('review #1: unbound BIN or missing verification cannot launch flash+debug; matched board still opens with zero flash', async () => {
  // 1) 无可信 ELF→BIN 绑定：plan 后、烧录前拒绝；零适配器/零写入/零调试打开。
  const unboundCalls = [];
  const unbound = makeFlashFixture({ calls: unboundCalls, binding: false });
  const h = makeHarness({
    flashCapability: unbound.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review1-unbound-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'invalid_argument');
    assert.equal(result.error.details?.reason, 'flash-elf-binding-unproven');
    assert.equal(result.error.executed, false);
    assert.deepEqual(unboundCalls.map((entry) => entry.action), ['plan'], '未绑定镜像不得进入 flash 执行');
    assert.equal(unbound.flashAdapters.length, 0, '不得创建烧录适配器');
    assert.equal(h.debugAdapters.length, 0, '未绑定镜像不得打开调试');
  } finally {
    await disposeHarness(h);
  }

  // 2) verify:false 在硬件前直接拒绝，连 plan 都不调用。
  const verifyCalls = [];
  const verifyFalse = makeFlashFixture({ calls: verifyCalls });
  const hv = makeHarness({
    flashCapability: verifyFalse.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await hv.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review1-verify-false-1',
      flash: { ...FLASH_PARAMS, verify: false },
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'invalid_argument');
    assert.equal(result.error.details?.reason, 'flash-verify-required');
    assert.equal(result.error.executed, false);
    assert.equal(verifyCalls.length, 0);
    assert.equal(verifyFalse.flashAdapters.length, 0);
    assert.equal(hv.debugAdapters.length, 0);
  } finally {
    await disposeHarness(hv);
  }

  // 3) 后端声称 succeeded 但 verification 不是 passed（如 skipped）时仍拒绝交付调试。
  const skippedCalls = [];
  const skippedFixture = makeFlashFixture({ calls: skippedCalls });
  const skippingCapability = {
    ...skippedFixture.capability,
    execute: async (request, context) => {
      const result = await skippedFixture.capability.execute(request, context);
      if (request.action !== 'flash' || result?.ok !== true) return result;
      return { ...result, verification: 'skipped' };
    },
  };
  const hs = makeHarness({
    flashCapability: skippingCapability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await hs.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review1-verify-skipped-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'state_unknown');
    assert.equal(result.error.details?.reason, 'flash-verification-not-passed');
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.deepEqual(skippedCalls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(hs.debugAdapters.length, 0, '写入校验未通过不得打开调试');
  } finally {
    await disposeHarness(hs);
  }

  // 4) 板载已与 ELF 一致：即使 BIN 没有 manifest 绑定也保持不烧录、只做离线 plan 后开调。
  const matchCalls = [];
  const matchFixture = makeFlashFixture({ calls: matchCalls, binding: false });
  const hm = makeHarness({
    flashCapability: matchFixture.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
  });
  try {
    const result = await hm.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review1-match-unbound-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.launch.comparison.status, 'match');
    assert.equal(result.value.launch.flash.performed, false);
    assert.deepEqual(matchCalls.map((entry) => entry.action), ['plan']);
    assert.equal(matchFixture.flashAdapters.length, 0);
    assert.equal(hm.debugAdapters.length, 1);
    await closeIfOpen(hm, result);
  } finally {
    await disposeHarness(hm);
  }

  // 5) OpenOCD BIN 后端自身也执行绑定校验：缺失 manifest 或源 ELF 不符均零适配器拒绝，
  //    且有效 manifest 会把 sourceElfSha256 写入 plan/fingerprint（不再恒为 null）。
  const backendUnbound = makeFlashFixture({ binding: false });
  const hardwareUnbound = [];
  const unboundBackend = await backendUnbound.backend.execute(DIRECT_FLASH_REQUEST, {
    scope: { level: 'project', projectKey: PROJECT },
    fileSystem: backendUnbound.fileSystem,
    beforeHardware: allowBackendHardware(hardwareUnbound),
  });
  assert.equal(unboundBackend.ok, false, JSON.stringify(unboundBackend));
  assert.equal(unboundBackend.executed, false);
  assert.equal(unboundBackend.error.details?.reason, 'elf-binding-unproven');
  assert.equal(backendUnbound.flashAdapters.length, 0);
  assert.equal(hardwareUnbound.length, 0);

  const backendBound = makeFlashFixture();
  const wrongSource = await backendBound.backend.execute(
    { ...DIRECT_FLASH_REQUEST, sourceElfSha256: OTHER_SHA },
    {
      scope: { level: 'project', projectKey: PROJECT },
      fileSystem: backendBound.fileSystem,
      beforeHardware: allowBackendHardware(),
    },
  );
  assert.equal(wrongSource.ok, false, JSON.stringify(wrongSource));
  assert.equal(wrongSource.executed, false);
  assert.equal(wrongSource.error.details?.reason, 'elf-binding-unproven');
  assert.equal(backendBound.flashAdapters.length, 0);

  const planBound = await backendBound.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'plan' },
    {
      scope: { level: 'project', projectKey: PROJECT },
      fileSystem: backendBound.fileSystem,
    },
  );
  assert.equal(planBound.ok, true, JSON.stringify(planBound));
  assert.equal(planBound.sourceElfSha256, ELF_SHA);
  assert.equal(planBound.sourceElfSize, ELF_BUFFER.length);
  assert.equal(planBound.fingerprint?.sourceElfSha256, ELF_SHA);
});

test('review #2: plan image is pinned; same-length BIN replacement or binding drift rejects before write/open', async () => {
  const { sha256: _omittedSha, ...withoutSha } = FLASH_PARAMS;
  const replacement = Buffer.concat([
    FIRMWARE.subarray(0, FIRMWARE.length - 1),
    Buffer.from('X'),
  ]);
  assert.equal(replacement.length, FIRMWARE.length);
  assert.notEqual(createHash('sha256').update(replacement).digest('hex'), FW_SHA);

  // 1) 计划后、身份读取期间把同长度 BIN 换成另一内容，并同步更新 manifest 仍绑定同一受控 ELF：
  //    执行请求必须使用 plan 固定的 sha256/sourceElfSha256/target，漂移在硬件前拒绝。
  const driftCalls = [];
  const drift = makeFlashFixture({ calls: driftCalls });
  let mutated = false;
  const hd = makeHarness({
    flashCapability: drift.capability,
    readFirmwareIdentity: async () => {
      if (!mutated) {
        mutated = true;
        const rebound = boundFirmwareFiles({ image: replacement });
        for (const [filePath, content] of Object.entries(rebound)) {
          drift.fileSystem.setFile(filePath, content);
        }
      }
      return { sourceElfSha256: OTHER_SHA };
    },
  });
  try {
    const result = await hd.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-drift-1', flash: withoutSha,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.executed, false);
    assert.equal(result.error.code, 'invalid_argument');
    assert.equal(result.error.details?.flashCode, 'flash/firmware-mismatch');
    assert.deepEqual(driftCalls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(driftCalls[1].request.sha256, FW_SHA, '执行请求必须固定 plan 的镜像摘要');
    assert.equal(driftCalls[1].request.expectedSha256, FW_SHA);
    assert.equal(driftCalls[1].request.sourceElfSha256, ELF_SHA);
    assert.equal(driftCalls[1].request.expectedChip, 'esp32s3');
    assert.equal(driftCalls[1].request.offset, '0x10000');
    assert.equal(driftCalls[1].request.backend, 'openocd-jtag');
    assert.equal(driftCalls[1].request.transport, 'jtag');
    assert.equal(drift.flashAdapters.length, 0, '镜像漂移必须在创建适配器/写入前拒绝');
    assert.equal(hd.debugAdapters.length, 0, '镜像漂移不得打开调试');
  } finally {
    await disposeHarness(hd);
  }

  // 2) plan 后移除可信 manifest/config（绑定证据消失）：执行前重查绑定失败，零写入零开调。
  const lostCalls = [];
  const lost = makeFlashFixture({ calls: lostCalls });
  let removed = false;
  const hl = makeHarness({
    flashCapability: lost.capability,
    readFirmwareIdentity: async () => {
      if (!removed) {
        removed = true;
        lost.fileSystem.deleteFile(FW_MANIFEST_PATH);
        lost.fileSystem.deleteFile(FW_CONFIG_PATH);
      }
      return { sourceElfSha256: OTHER_SHA };
    },
  });
  try {
    const result = await hl.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-binding-lost-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.executed, false);
    assert.equal(result.error.code, 'invalid_argument');
    assert.equal(result.error.details?.flashCode, 'flash/firmware-mismatch');
    assert.deepEqual(lostCalls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(lost.flashAdapters.length, 0);
    assert.equal(hl.debugAdapters.length, 0);
  } finally {
    await disposeHarness(hl);
  }
});

test('review2 #1: trusted app mapping offset is enforced and rechecked before write; missing/ambiguous/conflict/drift reject with zero write/open', async () => {
  const mutateConfig = (flash, mutate) => {
    const config = JSON.parse(flash.fileSystem.files.get(normFsPath(FW_CONFIG_PATH)).toString('utf8'));
    mutate(config);
    flash.fileSystem.setFile(FW_CONFIG_PATH, Buffer.from(JSON.stringify(config)));
  };

  // 1) 请求偏移与配置 app.bin @ 0x10000 不符：launch 在烧录前拒绝，零适配器/零开调。
  for (const offset of ['0x0', '0x20000']) {
    const calls = [];
    const flash = makeFlashFixture({ calls });
    const h = makeHarness({
      flashCapability: flash.capability,
      readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
    });
    try {
      const result = await h.call('debug.session', {
        action: 'launch', ...BASE, requestId: `review2-offset-${offset}`, flash: { ...FLASH_PARAMS, offset },
      });
      assert.equal(result.ok, false, `${offset}: ${JSON.stringify(result)}`);
      assert.equal(result.executed, false);
      assert.equal(result.error.code, 'invalid_argument');
      assert.equal(result.error.details?.reason, 'flash-elf-binding-unproven');
      assert.deepEqual(calls.map((entry) => entry.action), ['plan'], `${offset}: 偏移不符不得进入 flash`);
      assert.equal(flash.flashAdapters.length, 0);
      assert.equal(h.debugAdapters.length, 0);

      const directPlan = await flash.backend.execute(
        { ...DIRECT_FLASH_REQUEST, action: 'plan', offset },
        { scope: { level: 'project', projectKey: PROJECT }, fileSystem: flash.fileSystem },
      );
      assert.equal(directPlan.ok, false, `${offset}: ${JSON.stringify(directPlan)}`);
      assert.equal(directPlan.executed, false);
      assert.equal(directPlan.error.details?.reason, 'elf-binding-unproven');
      assert.equal(directPlan.error.details?.bindingReason, 'binding-offset-mismatch');
      assert.equal(flash.flashAdapters.length, 0);
    } finally {
      await disposeHarness(h);
    }
  }

  // 2) 板载已匹配时即使请求偏移与配置不符也不写板、照常免烧录打开。
  const matchCalls = [];
  const matchFlash = makeFlashFixture({ calls: matchCalls });
  const hm = makeHarness({
    flashCapability: matchFlash.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
  });
  try {
    const result = await hm.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-match-bad-offset',
      flash: { ...FLASH_PARAMS, offset: '0x0' },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.launch.comparison.status, 'match');
    assert.equal(result.value.launch.flash.performed, false);
    assert.deepEqual(matchCalls.map((entry) => entry.action), ['plan']);
    assert.equal(matchFlash.flashAdapters.length, 0);
    assert.equal(hm.debugAdapters.length, 1);
    await closeIfOpen(hm, result);
  } finally {
    await disposeHarness(hm);
  }

  // 3) 映射缺失/歧义/冲突：plan 阶段拿不到可信应用映射，launch 零写入零打开。
  const mappingCases = [
    {
      name: 'missing',
      offset: '0x10000',
      mutate(config) { config.flashFiles = [{ offset: '0x8000', file: 'partition-table.bin' }]; },
    },
    {
      name: 'ambiguous',
      offset: '0x10000',
      mutate(config) {
        config.flashFiles = [
          { offset: '0x10000', file: 'app.bin' },
          { offset: '0x20000', file: 'other/app.bin' },
        ];
      },
    },
    {
      name: 'conflict',
      offset: '0x20000',
      mutate(config) {
        config.app = { offset: 0x20000, file: 'other/app.bin' };
        config.flashFiles = [
          { offset: '0x10000', file: 'app.bin' },
          { offset: '0x20000', file: 'other/app.bin' },
        ];
      },
    },
  ];
  for (const entry of mappingCases) {
    const calls = [];
    const flash = makeFlashFixture({ calls });
    mutateConfig(flash, entry.mutate);
    const h = makeHarness({
      flashCapability: flash.capability,
      readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
    });
    try {
      const result = await h.call('debug.session', {
        action: 'launch', ...BASE, requestId: `review2-mapping-${entry.name}`,
        flash: { ...FLASH_PARAMS, offset: entry.offset },
      });
      assert.equal(result.ok, false, `${entry.name}: ${JSON.stringify(result)}`);
      assert.equal(result.executed, false);
      assert.equal(result.error.details?.reason, 'flash-elf-binding-unproven');
      assert.deepEqual(calls.map((called) => called.action), ['plan'], `${entry.name}: 不得进入 flash`);
      assert.equal(flash.flashAdapters.length, 0, entry.name);
      assert.equal(h.debugAdapters.length, 0, entry.name);
    } finally {
      await disposeHarness(h);
    }
  }

  // 4) plan 后、身份读取期间配置映射变到 0x20000：执行前重查映射失败，零适配器零开调。
  const driftCalls = [];
  const drift = makeFlashFixture({ calls: driftCalls });
  let drifted = false;
  const hd = makeHarness({
    flashCapability: drift.capability,
    readFirmwareIdentity: async () => {
      if (!drifted) {
        drifted = true;
        mutateConfig(drift, (config) => { config.flashFiles = [{ offset: '0x20000', file: 'app.bin' }]; });
      }
      return { sourceElfSha256: OTHER_SHA };
    },
  });
  try {
    const result = await hd.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-mapping-drift-1', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, false);
    assert.equal(result.error.code, 'invalid_argument');
    assert.equal(result.error.details?.flashCode, 'flash/firmware-mismatch');
    assert.deepEqual(driftCalls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(drift.flashAdapters.length, 0, '配置映射漂移必须在创建烧录适配器/写入前拒绝');
    assert.equal(hd.debugAdapters.length, 0, '配置映射漂移不得打开调试');
  } finally {
    await disposeHarness(hd);
  }
});

test('review3 #1: explicit app mapping must point to the same BIN file; borrowed address or same-offset file swap rejects with zero write/open', async () => {
  const mutateConfig = (flash, mutate) => {
    const config = JSON.parse(flash.fileSystem.files.get(normFsPath(FW_CONFIG_PATH)).toString('utf8'));
    mutate(config);
    flash.fileSystem.setFile(FW_CONFIG_PATH, Buffer.from(JSON.stringify(config)));
  };

  // 1) 显式 app 映射（offset+file / 仅 offset / 仅 file）选中 different.bin @0x20000，
  //    而请求与清单仍是 app.bin：不能借用不同文件的地址，零烧录适配器/零开调。
  const borrowedCases = [
    {
      name: 'app-offset-file',
      app: { offset: 0x20000, file: 'different.bin' },
    },
    {
      name: 'app-offset-only',
      app: { offset: 0x20000 },
    },
    {
      name: 'app-file-only',
      app: { file: 'different.bin' },
    },
  ];
  for (const entry of borrowedCases) {
    const calls = [];
    const flash = makeFlashFixture({ calls });
    mutateConfig(flash, (config) => {
      config.app = entry.app;
      config.flashFiles = [{ offset: '0x20000', file: 'different.bin' }];
    });
    const h = makeHarness({
      flashCapability: flash.capability,
      readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
    });
    try {
      const result = await h.call('debug.session', {
        action: 'launch', ...BASE, requestId: `review3-borrow-${entry.name}`,
        flash: { ...FLASH_PARAMS, offset: '0x20000' },
      });
      assert.equal(result.ok, false, `${entry.name}: ${JSON.stringify(result)}`);
      assert.equal(result.executed, false);
      assert.equal(result.error.details?.reason, 'flash-elf-binding-unproven');
      assert.deepEqual(calls.map((called) => called.action), ['plan'], `${entry.name}: 不得进入 flash`);
      assert.equal(flash.flashAdapters.length, 0, entry.name);
      assert.equal(h.debugAdapters.length, 0, entry.name);

      const directPlan = await flash.backend.execute(
        { ...DIRECT_FLASH_REQUEST, action: 'plan', offset: '0x20000' },
        { scope: { level: 'project', projectKey: PROJECT }, fileSystem: flash.fileSystem },
      );
      assert.equal(directPlan.ok, false, `${entry.name}: ${JSON.stringify(directPlan)}`);
      assert.equal(directPlan.executed, false);
      assert.equal(directPlan.error.details?.reason, 'elf-binding-unproven');
      assert.equal(directPlan.error.details?.bindingReason, 'binding-mapping-conflict');
    } finally {
      await disposeHarness(h);
    }
  }

  // 2) plan 后读取身份期间把配置应用文件换成 different.bin（同偏移 0x10000）：
  //    执行前复核同偏移换文件失败，零烧录适配器/零写入/零开调。
  for (const entry of [
    {
      name: 'implicit-file-swap',
      mutate(config) {
        config.flashFiles = [{ offset: '0x10000', file: 'different.bin' }];
      },
    },
    {
      name: 'explicit-app-file-swap',
      mutate(config) {
        config.app = { offset: 0x10000, file: 'different.bin' };
        config.flashFiles = [{ offset: '0x10000', file: 'different.bin' }];
      },
    },
  ]) {
    const calls = [];
    const flash = makeFlashFixture({ calls });
    let mutated = false;
    const h = makeHarness({
      flashCapability: flash.capability,
      readFirmwareIdentity: async () => {
        if (!mutated) {
          mutated = true;
          mutateConfig(flash, entry.mutate);
        }
        return { sourceElfSha256: OTHER_SHA };
      },
    });
    try {
      const result = await h.call('debug.session', {
        action: 'launch', ...BASE, requestId: `review3-swap-${entry.name}`, flash: FLASH_PARAMS,
      });
      assert.equal(result.ok, false, `${entry.name}: ${JSON.stringify(result)}`);
      assert.equal(result.executed, false);
      assert.equal(result.error.code, 'invalid_argument');
      assert.equal(result.error.details?.flashCode, 'flash/firmware-mismatch');
      assert.deepEqual(calls.map((called) => called.action), ['plan', 'flash']);
      assert.equal(flash.flashAdapters.length, 0, `${entry.name}: 同偏移换文件必须在写入前拒绝`);
      assert.equal(h.debugAdapters.length, 0, entry.name);
    } finally {
      await disposeHarness(h);
    }
  }

  // 3) 合法显式 app 映射正例（offset+file 或仅 file，均指向当前 app.bin @0x10000）：
  //    仍按原偏移烧录并打开调试。
  for (const entry of [
    { name: 'valid-offset-file', app: { offset: 0x10000, file: 'app.bin' } },
    { name: 'valid-file-only', app: { file: 'app.bin' } },
  ]) {
    const calls = [];
    const flash = makeFlashFixture({ calls });
    mutateConfig(flash, (config) => {
      config.app = entry.app;
      config.flashFiles = [{ offset: '0x10000', file: 'app.bin' }];
    });
    const h = makeHarness({
      flashCapability: flash.capability,
      readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
    });
    try {
      const result = await h.call('debug.session', {
        action: 'launch', ...BASE, requestId: `review3-valid-${entry.name}`, flash: FLASH_PARAMS,
      });
      assert.equal(result.ok, true, `${entry.name}: ${JSON.stringify(result)}`);
      assert.equal(result.value.launch.flash.performed, true);
      assert.equal(result.value.launch.flash.verification, 'passed');
      assert.deepEqual(calls.map((called) => called.action), ['plan', 'flash']);
      assert.equal(flash.flashAdapters.length > 0, true, entry.name);
      assert.equal(h.debugAdapters.length, 1, entry.name);
      await closeIfOpen(h, result);
    } finally {
      await disposeHarness(h);
    }
  }
});

test('review2 #2: launch propagates post-submit throw as possibly written/unknown with cleanup and no auto retry; only pre-submit evidence asserts not-executed', async () => {
  // 1) capability 在 flash 已返回 succeeded 后抛裸错：不得报告未执行，嵌套/顶层保留可能已写入。
  const calls = [];
  const flash = makeFlashFixture({ calls });
  let flashThrowAttempts = 0;
  const wrapped = {
    ...flash.capability,
    execute: async (request, context) => {
      const result = await flash.capability.execute(request, context);
      if (request.action === 'flash') {
        flashThrowAttempts += 1;
        throw new Error('wrapper threw after succeeded');
      }
      return result;
    },
  };
  const h = makeHarness({
    flashCapability: wrapped,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-throw-after-success', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'state_unknown');
    assert.equal(result.executed, true, '顶层不得把可能已写入报告为未执行');
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.retry?.auto, false);
    assert.equal(result.error.executed, true);
    assert.equal(result.error.retryable, false);
    assert.equal(result.error.details?.reason, 'flash-outcome-unknown');
    assert.equal(result.error.details?.executionPhase, 'phase-unknown');
    const nested = result.error.details?.launch?.flash;
    assert.equal(nested?.performed, true);
    assert.equal(nested?.executed, true);
    assert.equal(nested?.outcome, 'unknown');
    assert.equal(nested?.verification, 'unknown');
    assert.equal(nested?.retry?.auto, false);
    assert.equal(nested?.cleanup, null);
    assert.equal(flashThrowAttempts, 1, '禁止自动重试');
    assert.deepEqual(calls.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(h.debugAdapters.length, 0, '写入结果未知不得打开调试');
    const history = await flash.capability.execute(
      { action: 'history' },
      { scope: { level: 'project', projectKey: PROJECT } },
    );
    assert.equal(history.total, 1, '实际写入已发生，历史记录保留');
  } finally {
    await disposeHarness(h);
  }

  // 2) 抛错携带原结果与 cleanup 证据：保留清理与 flashId 引用，结局仍保守为 unknown。
  const calls2 = [];
  const flash2 = makeFlashFixture({ calls: calls2 });
  const wrapped2 = {
    ...flash2.capability,
    execute: async (request, context) => {
      const result = await flash2.capability.execute(request, context);
      if (request.action !== 'flash') return result;
      const error = new Error('wrapper threw with evidence');
      error.result = result;
      error.cleanup = { ok: false, adapterClosed: false, targetStateUnknown: true, reason: 'close-failed' };
      throw error;
    },
  };
  const h2 = makeHarness({
    flashCapability: wrapped2,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h2.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-throw-cleanup', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.retry?.auto, false);
    const nested = result.error.details?.launch?.flash;
    assert.equal(nested?.performed, true);
    assert.equal(nested?.executed, true);
    assert.equal(nested?.outcome, 'unknown');
    assert.deepEqual(nested?.cleanup, { ok: false, adapterClosed: false, targetStateUnknown: true });
    assert.match(result.error.reference ?? '', /^flash-/);
    assert.equal(nested?.flashId, result.error.reference);
    assert.deepEqual(calls2.map((entry) => entry.action), ['plan', 'flash']);
    assert.equal(h2.debugAdapters.length, 0);
  } finally {
    await disposeHarness(h2);
  }

  // 3) 返回条目携带 item 257 executionPhase=phase-unknown/executed=false 的旧式矛盾字段：
  //    launch 层仍按真实阶段证据保守保留 executed:true/outcome:unknown/cleanup 与禁止重试。
  const calls3 = [];
  const flash3 = makeFlashFixture({ calls: calls3 });
  const wrapped3 = {
    ...flash3.capability,
    execute: async (request, context) => {
      const result = await flash3.capability.execute(request, context);
      if (request.action !== 'flash') return result;
      return {
        ...result,
        ok: false,
        error: {
          code: 'device/outcome-unknown',
          message: 'execution phase unknown',
          details: { reason: 'execution-phase-unknown', executionPhase: 'phase-unknown', submitted: null },
        },
        executed: false,
        submitted: null,
        executionPhase: 'phase-unknown',
        outcome: 'not-executed',
        verification: 'skipped',
        cleanup: { ok: true, adapterClosed: true, targetStateUnknown: false },
        retry: { auto: true },
      };
    },
  };
  const h3 = makeHarness({
    flashCapability: wrapped3,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h3.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-phase-unknown-result', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'state_unknown');
    assert.equal(result.executed, true);
    assert.equal(result.outcome, 'unknown');
    assert.equal(result.retry?.auto, false);
    assert.equal(result.error.details?.executionPhase, 'phase-unknown');
    const nested = result.error.details?.launch?.flash;
    assert.equal(nested?.performed, true);
    assert.equal(nested?.executed, true);
    assert.equal(nested?.outcome, 'unknown');
    assert.equal(nested?.executionPhase, 'phase-unknown');
    assert.equal(nested?.retry?.auto, false);
    assert.deepEqual(nested?.cleanup, { ok: true, adapterClosed: true, targetStateUnknown: false });
    assert.equal(h3.debugAdapters.length, 0);
  } finally {
    await disposeHarness(h3);
  }

  // 4) 明确提交前证据（pre-submit）：只有此情形才断言未执行/未烧录，仍不自动重试。
  const calls4 = [];
  const flash4 = makeFlashFixture({ calls: calls4 });
  let preSubmitThrowAttempts = 0;
  const wrapped4 = {
    ...flash4.capability,
    execute: async (request, context) => {
      if (request.action === 'flash') {
        preSubmitThrowAttempts += 1;
        const error = new Error('capability denied before submit');
        Object.assign(error, {
          executionPhase: 'pre-submit',
          executed: false,
          submitted: false,
          processesStarted: 0,
          outcome: 'not-executed',
          verification: 'skipped',
          device: 'unverified',
          error: {
            code: 'session/scope-required',
            message: 'denied',
            details: { reason: 'scope-required', executionPhase: 'pre-submit' },
          },
        });
        throw error;
      }
      return flash4.capability.execute(request, context);
    },
  };
  const h4 = makeHarness({
    flashCapability: wrapped4,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const result = await h4.call('debug.session', {
      action: 'launch', ...BASE, requestId: 'review2-pre-submit-throw', flash: FLASH_PARAMS,
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.executed, false);
    assert.equal(result.outcome, 'not-executed');
    assert.equal(result.retry?.auto, false);
    assert.equal(result.error.details?.reason, 'flash-pre-submit-failed');
    assert.equal(result.error.details?.executionPhase, 'pre-submit');
    const nested = result.error.details?.launch?.flash;
    assert.equal(nested?.performed, false);
    assert.equal(nested?.executed, false);
    assert.equal(nested?.outcome, 'not-executed');
    assert.equal(nested?.retry?.auto, false);
    assert.equal(preSubmitThrowAttempts, 1);
    assert.deepEqual(calls4.map((entry) => entry.action), ['plan']);
    assert.equal(flash4.flashAdapters.length, 0);
    assert.equal(h4.debugAdapters.length, 0);
  } finally {
    await disposeHarness(h4);
  }
});

test('review #3: final re-enumeration onto a newly busy physical port rejects launch and attach and releases old reservation', async () => {
  const pathProbe = (portPath) => ({
    probeRef: PROBE,
    kind: 'usb-jtag',
    path: portPath,
    serial: MAC,
    serialNumber: MAC,
    mac: MAC,
    present: true,
    recognized: true,
  });
  for (const mode of ['attach', 'launch']) {
    const lock = new PhysicalPortLock();
    const externalToken = lock.acquire(['path:COM4'], { ownerId: 'external-owner' });
    assert.notEqual(externalToken, null);
    let enumCalls = 0;
    const enumerate = async () => {
      enumCalls += 1;
      return [pathProbe(enumCalls === 1 ? 'COM3' : 'COM4')];
    };
    const h = makeHarness({
      enumerateProbes: enumerate,
      physicalPortLock: lock,
      readFirmwareIdentity: async () => ({ sourceElfSha256: ELF_SHA }),
    });
    try {
      const result = await h.call('debug.session', {
        action: mode, ...BASE, requestId: `review3-${mode}-1`,
      });
      assert.equal(result.ok, false, `${mode}: ${JSON.stringify(result)}`);
      assert.equal(result.error.code, 'busy', `${mode}: ${JSON.stringify(result.error)}`);
      assert.equal(result.error.details?.reason, 'port-busy');
      assert.equal(result.error.executed, false);
      assert.equal(enumCalls, 2, `${mode}: 首次预占与最终复核各枚举一次`);
      assert.equal(h.debugAdapters.length, 0, `${mode}: 最终锁失败不得创建调试适配器`);
      assert.equal(lock.keysOf('external-owner').includes('path:COM4'), true, '外部 COM4 占用保持不动');
      const probeToken = lock.acquire(['path:COM3'], { ownerId: `released-check-${mode}` });
      assert.notEqual(probeToken, null, `${mode}: 失败后必须释放旧预占持有的 COM3 锁`);
      lock.release(`released-check-${mode}`, probeToken);
      lock.release('external-owner', externalToken);
    } finally {
      await disposeHarness(h);
    }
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


test('app composition root: production debug flash capability is constructed without injection; default unknown reader still flashes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'skylight-launch-attach-host-'));
  tempDirs.push(root);
  const env = { ...gateEnv(join(root, 'home')), SKYLIGHT_DEBUG_ELFS: JSON.stringify({ app: ELF_PATH }) };
  const flashFileSystem = createFileSystem(boundFirmwareFiles());
  const flashAdapterCalls = [];
  let services = null;
  try {
    services = createHostServices({
      env,
      dataDir: join(root, 'data'),
      logsDir: join(root, 'logs'),
      warn: () => {},
      debugEnumerateProbes: probeEnumerator,
      debugFlashFileSystem: flashFileSystem,
      debugFlashAdapterFactory: (options) => {
        flashAdapterCalls.push({ profile: options?.profile ?? null, expectedSerial: options?.expectedSerial ?? null });
        const adapter = createOpenOcdAdapter({
          ...options,
          command: process.execPath,
          prefixArgs: [FIXTURE],
          scriptsDir: process.cwd(),
          env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
          startupTimeoutMs: 5000,
          connectTimeoutMs: 1000,
          connectionLogSettleMs: 50,
          closeGraceMs: 300,
          killWaitMs: 2000,
        });
        adapters.add(adapter);
        return adapter;
      },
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
    const dispatch = (params) => harness.dispatcher.dispatchDebug(
      { action: 'debug.session', params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 1 } },
      { token },
    );
    const launch = await dispatch({
      action: 'launch', ...BASE, requestId: 'host-launch-1',
      flash: { ...FLASH_PARAMS, firmwarePath: FW_PATH, sha256: FW_SHA },
    });
    assert.equal(launch.ok, true, JSON.stringify(launch));
    assert.equal(launch.value.mode, 'launch');
    assert.equal(launch.value.launch.comparison.status, 'unknown', '缺省读取器未知时仍需按配置烧录对齐');
    assert.equal(launch.value.launch.flash.performed, true);
    assert.equal(launch.value.launch.flash.verification, 'passed');
    assert.equal(flashAdapterCalls.length > 0, true, '默认生产 PR-1 flash 能力必须通过替换的底层适配器执行烧录');
    assert.equal(flashAdapterCalls.every((entry) => entry.expectedSerial === MAC), true);
    const close = await dispatch({
      action: 'close',
      devSessionId: launch.value.session.sessionId,
      generation: launch.value.session.generation,
    });
    assert.equal(close.ok, true, JSON.stringify(close));
    const flashCountBeforeAttach = flashAdapterCalls.length;
    const attach = await dispatch({ action: 'attach', ...BASE, requestId: 'host-attach-1' });
    assert.equal(attach.ok, true, JSON.stringify(attach));
    assert.equal(attach.value.attach.neverFlashes, true);
    assert.equal(attach.value.attach.comparison.status, 'unknown');
    assert.equal(attach.value.warnings[0]?.code, 'firmware-identity-unknown');
    assert.equal(flashAdapterCalls.length, flashCountBeforeAttach, 'attach 在默认生产组合下仍绝不烧录');
    await dispatch({
      action: 'close',
      devSessionId: attach.value.session.sessionId,
      generation: attach.value.session.generation,
    });
  } finally {
    await services?.dispose?.();
  }
});

test('item271 review P1+P2: OpenOCD/调试入口拒绝清单与内嵌摘要冲突及多清单冲突，且旧声明/嵌套声明不误判 match', async () => {
  // 构造完整有效 400 B ESP32-S3 应用镜像（内嵌 OTHER_SHA，模拟 B.bin）
  const buildCompleteImage = (embeddedElfSha) => {
    const seg0 = Buffer.alloc(256, 0);
    seg0.writeUInt32LE(0xabcd5432, 0);
    Buffer.from(embeddedElfSha, 'hex').copy(seg0, 144);
    const seg1 = Buffer.alloc(64, 0);
    Buffer.from([0x00, 0x41, 0x36, 0x0d, 0xf0, 0x00, 0x00, 0x00]).copy(seg1, 0);
    const header = Buffer.from('e902023f00803740ee000000090000000063000000000001', 'hex');
    const s0h = Buffer.alloc(8); s0h.writeUInt32LE(0x3c020020, 0); s0h.writeUInt32LE(256, 4);
    const s1h = Buffer.alloc(8); s1h.writeUInt32LE(0x40378000, 0); s1h.writeUInt32LE(64, 4);
    let xor = 0xef;
    for (const b of seg0) xor ^= b;
    for (const b of seg1) xor ^= b;
    const pad = Buffer.alloc(8, 0);
    pad[7] = xor;
    const body = Buffer.concat([header, s0h, seg0, s1h, seg1, pad]);
    return Buffer.concat([body, createHash('sha256').update(body).digest()]);
  };

  const binEmbeddedB = buildCompleteImage(OTHER_SHA);
  const binEmbeddedBSha = createHash('sha256').update(binEmbeddedB).digest('hex');

  // 1) OpenOCD 后端直接 plan/flash（含未传 sourceElfSha256 场景）与 debug_session launch：
  //    清单把 B.bin 指向 A.elf（ELF_SHA），但 B.bin 内嵌 OTHER_SHA → 统一校验在适配器前拒绝，零进程、零历史
  const conflictFiles = boundFirmwareFiles({ elfSha: ELF_SHA, image: binEmbeddedB });
  const conflictFixture = makeFlashFixture({ binding: false });
  for (const [k, v] of Object.entries(conflictFiles)) conflictFixture.fileSystem.setFile(k, v);

  const directPlanNoSource = await conflictFixture.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'plan', sha256: binEmbeddedBSha, expectedSha256: binEmbeddedBSha, sourceElfSha256: null },
    { scope: { level: 'project', projectKey: PROJECT }, fileSystem: conflictFixture.fileSystem },
  );
  assert.equal(directPlanNoSource.ok, false, JSON.stringify(directPlanNoSource));
  assert.equal(directPlanNoSource.error.code, 'flash/firmware-mismatch');
  assert.equal(directPlanNoSource.error.details?.bindingReason, 'binding-embedded-elf-mismatch');
  assert.equal(conflictFixture.flashAdapters.length, 0);

  const directFlashNoSource = await conflictFixture.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'flash', sha256: binEmbeddedBSha, expectedSha256: binEmbeddedBSha, sourceElfSha256: null },
    {
      scope: { level: 'project', projectKey: PROJECT },
      fileSystem: conflictFixture.fileSystem,
      beforeHardware: allowBackendHardware(),
    },
  );
  assert.equal(directFlashNoSource.ok, false, JSON.stringify(directFlashNoSource));
  assert.equal(directFlashNoSource.error.code, 'flash/firmware-mismatch');
  assert.equal(directFlashNoSource.executed, false);
  assert.equal(conflictFixture.flashAdapters.length, 0);

  const launchConflictHm = makeHarness({
    flashCapability: conflictFixture.capability,
    readFirmwareIdentity: async () => ({ sourceElfSha256: OTHER_SHA }),
  });
  try {
    const launched = await launchConflictHm.call('debug.session', {
      action: 'launch',
      ...BASE,
      requestId: 'item271-openocd-embedded-conflict',
      flash: { ...FLASH_PARAMS, sha256: binEmbeddedBSha },
    });
    assert.equal(launched.ok, false, JSON.stringify(launched));
    assert.equal(conflictFixture.flashAdapters.length, 0, '清单与内嵌摘要冲突不得打开烧录适配器');
    assert.equal(launchConflictHm.debugAdapters.length, 0, '冲突不得打开调试会话');
    assert.equal((await conflictFixture.records.list({ projectKey: PROJECT })).records.length, 0);
  } finally {
    await disposeHarness(launchConflictHm);
  }

  // 2) OpenOCD + debug_session launch 多清单冲突（A+B）：两份有效清单分别指向 ELF_SHA 与 OTHER_SHA → 拒绝
  const multiFixture = makeFlashFixture({ binding: true });
  multiFixture.fileSystem.setFile('C:/private/fw/firmware-manifest.json', Buffer.from(JSON.stringify({
    chip: 'esp32s3', flashMode: 'dio', flashSize: '4MB', flashFreq: '80m',
    sourceElfSha256: OTHER_SHA, sourceElfSize: ELF_BUFFER.length, imageSha256: FW_SHA, imageSize: FIRMWARE.length,
  })));
  const multiPlan = await multiFixture.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'plan', sourceElfSha256: ELF_SHA },
    { scope: { level: 'project', projectKey: PROJECT }, fileSystem: multiFixture.fileSystem },
  );
  assert.equal(multiPlan.ok, false, JSON.stringify(multiPlan));
  assert.equal(multiPlan.error.code, 'flash/firmware-mismatch');
  assert.equal(multiPlan.error.details?.bindingReason, 'binding-manifest-ambiguous');
  assert.equal(multiFixture.flashAdapters.length, 0);

  // 3) 注入旧 serial BIN 声明历史与嵌套 declaredSourceElf 读取器：launch 拒绝直接打开、attach 带 unknown 告警
  const legacyRecord = {
    format: 'bin',
    sourceElfSha256: ELF_SHA,
    sourceElfSize: ELF_BUFFER.length,
    imageSha256: FW_SHA,
    imageSize: FIRMWARE.length,
    offset: '0x10000',
    partition: { label: 'factory', offset: '0x10000', size: 0x3e0000 },
    generator: { tool: 'espflash', version: '4.7.0', command: 'save-image' },
  };
  const nestedDeclared = {
    firmware: {
      name: 'app.elf',
      sha256: ELF_SHA,
      size: ELF_BUFFER.length,
      relation: 'declared',
      verified: false,
      evidence: 'user-declared',
    },
  };
  for (const [label, readerPayload] of [['legacy-history', legacyRecord], ['nested-declared', nestedDeclared]]) {
    const hm = makeHarness({
      readFirmwareIdentity: async () => readerPayload,
    });
    try {
      const launchNoFlash = await hm.call('debug.session', {
        action: 'launch', ...BASE, requestId: `item271-launch-${label}`,
      });
      assert.equal(launchNoFlash.ok, false, `${label}: launch 不得把旧/嵌套声明当 match 直接打开`);
      assert.equal(launchNoFlash.error.details?.reason, 'flash-config-required', label);
      assert.equal(launchNoFlash.error.details?.comparison?.status, 'unknown', label);
      assert.equal(hm.debugAdapters.length, 0, label);

      const attached = await hm.call('debug.session', {
        action: 'attach', ...BASE, requestId: `item271-attach-${label}`,
      });
      assert.equal(attached.ok, true, `${label}: ${JSON.stringify(attached)}`);
      assert.equal(attached.value.attach.comparison.status, 'unknown', label);
      assert.equal(attached.value.warnings[0]?.code, 'firmware-identity-unknown', label);
      await closeIfOpen(hm, attached);
    } finally {
      await disposeHarness(hm);
    }
  }

  // 4) OpenOCD plan 放行 --pad-to-size（1 MiB 全 0xFF 尾填充）合法镜像，拒绝尾部被篡改的非 0xFF 镜像
  const validEmbeddedA = buildCompleteImage(ELF_SHA);
  const padded1MbA = Buffer.concat([validEmbeddedA, Buffer.alloc(1024 * 1024 - validEmbeddedA.length, 0xff)]);
  const padded1MbASha = createHash('sha256').update(padded1MbA).digest('hex');
  const paddedFixture = makeFlashFixture({ binding: false });
  for (const [k, v] of Object.entries(boundFirmwareFiles({ elfSha: ELF_SHA, image: padded1MbA }))) {
    paddedFixture.fileSystem.setFile(k, v);
  }
  const paddedPlan = await paddedFixture.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'plan', sha256: padded1MbASha, expectedSha256: padded1MbASha, sourceElfSha256: ELF_SHA },
    { scope: { level: 'project', projectKey: PROJECT }, fileSystem: paddedFixture.fileSystem },
  );
  assert.equal(paddedPlan.ok, true, JSON.stringify(paddedPlan));
  assert.equal(paddedPlan.sourceElfSha256, ELF_SHA);
  assert.equal(paddedPlan.fingerprint?.sourceElfProvenance?.verified, true);

  const taintedPaddedA = Buffer.from(padded1MbA);
  taintedPaddedA[taintedPaddedA.length - 1] = 0x00;
  const taintedPaddedASha = createHash('sha256').update(taintedPaddedA).digest('hex');
  const taintedFixture = makeFlashFixture({ binding: false });
  for (const [k, v] of Object.entries(boundFirmwareFiles({ elfSha: ELF_SHA, image: taintedPaddedA }))) {
    taintedFixture.fileSystem.setFile(k, v);
  }
  const taintedPlan = await taintedFixture.backend.execute(
    { ...DIRECT_FLASH_REQUEST, action: 'plan', sha256: taintedPaddedASha, expectedSha256: taintedPaddedASha, sourceElfSha256: ELF_SHA },
    { scope: { level: 'project', projectKey: PROJECT }, fileSystem: taintedFixture.fileSystem },
  );
  assert.equal(taintedPlan.ok, false, JSON.stringify(taintedPlan));
  assert.equal(taintedPlan.error.code, 'flash/image-invalid');
  assert.equal(taintedPlan.error.details?.bindingReason, 'binding-image-corrupt');
});
