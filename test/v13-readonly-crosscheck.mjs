/**
 * v1.3 item 130 证据：同一 `snapshotId` 的 MCP `debug_inspect.read` 内容 / 窗口只读投影 /
 * UI DOM 三方对照，外加 UI / MCP / 归档（Host 审计）标识符对照。
 *
 * 真 `debugTools` + 隔离假 OpenOCD 子进程；不接真机、不打开真实串口。
 * 输出 JSON：内容对照（寄存器原值、变量值、PC/最近符号）与标识符对照
 * （operationId、snapshotId、sessionId、generation、action/phase/core/restore）。
 *
 * 用法：node test/v13-readonly-crosscheck.mjs
 */
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement as h, findAll, flattenText } from './client-harness.mjs';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { HostAuditLog } from '../host/host-audit.js';
import { JsonFileDocumentStore } from '../host/ssh-storage.js';
import { PaneDebugStatusModel } from '../client-src/model/device-status-model.js';
import { renderPaneDebugRecords } from '../client-src/ui/device-status.js';
import { translateZh } from '../client-src/lib/i18n.js';
import { actionHarness } from './action-harness.mjs';

const T0 = 1_760_000_000_000;
const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const PROJECT_B = 'project-b';
const MAC = 'CC:68:C7:8D:B4:0C';
const MAC_B = 'DD:55:AA:12:34:56';
const DEVICE = `esp32s3:${MAC}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const PROBE_REF_B = `usb-jtag:${MAC_B}`;
const S1 = Object.freeze({ id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX' });
const PC = '0x42015a2b';
const VARIABLE = 'rx_count';
const VARIABLE_ADDRESS = 0x3fcdb1a0;

function fakeAdapter(options = {}) {
  return createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: {
      ...process.env,
      FAKE_OPENOCD_MODE: 'normal',
      // 真适配器会把探针序列传给 OpenOCD；夹具用同一序列启动，两个设备各一条。
      FAKE_OPENOCD_MAC: options.expectedSerial ?? MAC,
    },
    requestTimeoutMs: 1000,
    expectedSerial: MAC,
    adapterSerial: MAC,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
    ...options,
  });
}

/** 合成最小 ELF32 Xtensa（仅符号表）；与 test/debug-five-tools.test.mjs 的夹具同口径。 */
function buildElf(symbols) {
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
    symtab[at + 12] = (1 << 4) | (symbol.type ?? 1);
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
    sections.writeUInt32LE(0, at + 8);
    sections.writeUInt32LE(0, at + 12);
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

const same = (values) => {
  const distinct = [...new Set(values.map((value) => JSON.stringify(value ?? null)))];
  return distinct.length === 1;
};

/** 从渲染树里按数据属性取值：跨 MCP / 投影 / DOM 同一字段的安全探针。 */
function propsWhere(tree, key, value) {
  return findAll(tree, (node) => node?.props?.[key] === value).map((node) => node.props);
}

const home = await mkdtemp(join(tmpdir(), 'skylight-v13-cross-'));
const elfPath = join(home, 'receiver.elf');
await writeFile(elfPath, buildElf([
  { name: 'app_main', address: 0x42015a00, size: 0x100, type: 2 },
  { name: VARIABLE, address: VARIABLE_ADDRESS, size: 4, type: 1 },
  { name: 'pxCurrentTCBs', address: 0x3fcdb120, size: 8, type: 1 },
]));
let clock = T0;
const adapters = [];
const devices = createDeviceService({ now: () => clock });
devices.addDevice({
  projectKey: PROJECT,
  deviceId: DEVICE,
  alias: 'ESP32-S3 fixture',
  identityEvidence: [{ kind: 'device-identity', value: MAC, source: 'test', observedAt: T0 }],
  createdAt: T0,
});
devices.addDevice({
  projectKey: PROJECT_B,
  deviceId: DEVICE_B,
  alias: 'ESP32-S3 truncation fixture',
  identityEvidence: [{ kind: 'device-identity', value: MAC_B, source: 'test', observedAt: T0 }],
  createdAt: T0,
});
const grant = {
  id: 'g-v13-cross', projectKey: PROJECT, deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 60 * 60 * 1000,
};
const grantB = { ...grant, id: 'g-v13-cross-b', projectKey: PROJECT_B, deviceId: DEVICE_B };
// 真实持久归档：HostAuditLog + JsonFileDocumentStore（临时目录里的 host-audit.json）。
// 不用内存替身——证据要能证明「离线写入、重新打开」后的归档行仍可按 snapshotId 解析。
const auditPath = join(home, 'host-audit.json');
const auditLog = new HostAuditLog({
  documentStore: new JsonFileDocumentStore({ path: auditPath }),
  now: () => clock,
});
const auditPending = [];
const audit = {
  recordBestEffort(entry) {
    const pending = auditLog.recordBestEffort(entry);
    auditPending.push(pending);
    return pending;
  },
};
const debugTools = createDebugToolService({
  enabled: true,
  devices,
  serial: null,
  audit,
  env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
  now: () => clock,
  grants: [grant, grantB],
  elfs: { receiver: elfPath },
  enumerateProbes: async () => [{
    probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
  }, {
    probeRef: PROBE_REF_B, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC_B}`,
    serial: MAC_B, serialNumber: MAC_B, mac: MAC_B, present: true, recognized: true,
  }],
  requestTimeoutMs: 500,
  closeTimeoutMs: 500,
  adapterFactory: (options) => {
    // 服务把自身 env（SKYLIGHT_*）交给适配器；夹具的 MAC/MODE 必须在合并后的 env 里，
    // 否则第二个探针会按默认 MAC 启动，adapter serial 对不上。
    const adapter = fakeAdapter({
      ...options,
      env: {
        ...process.env,
        ...(options.env ?? {}),
        FAKE_OPENOCD_MODE: 'normal',
        FAKE_OPENOCD_MAC: options.expectedSerial ?? MAC,
      },
    });
    adapters.push(adapter);
    return adapter;
  },
});
const harness = actionHarness({ services: { devices, debugTools }, now: () => clock });
const mcpToken = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
const mcpTokenB = harness.clients.register({ kind: 'mcp', projectKey: PROJECT_B }).token;
const dispatchFor = (projectKey, token, action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
  { action, params: { projectKey, ...params }, client: { kind: 'mcp', pid: 1 } },
  { token, ...(options.operationId === undefined ? {} : { operationId: options.operationId }) },
);
const dispatch = (action, params = {}, options = {}) => dispatchFor(PROJECT, mcpToken, action, params, options);

let output;
try {
  const opened = await dispatch('debug.session', {
    action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3',
    elfRef: 'receiver', requestId: 'cross-open-1', grantRef: grant.id,
  }, { operationId: 'op-cross-open' });
  if (opened.ok !== true) throw new Error(`open failed: ${JSON.stringify(opened)}`);
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  const captured = await dispatch('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cross-cap-1', core: 0,
    include: [
      { kind: 'registers', names: ['pc', 'ps', 'a1'] },
      { kind: 'variable', name: VARIABLE, frame: 0 },
    ],
    grantRef: grant.id,
  }, { operationId: 'op-cross-cap' });
  if (captured.ok !== true) throw new Error(`capture failed: ${JSON.stringify(captured)}`);
  const snapshotId = captured.value.snapshotId;
  devices.addEndpoint({
    projectKey: PROJECT,
    endpointId: 'serial:PNP-TX',
    kind: 'serial',
    locator: 'COM18',
    generation: 1,
    binding: 'confirmed',
    deviceId: DEVICE,
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-TX' }, { kind: 'session-port', value: 'COM18' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });

  // 1) MCP 侧：同一 snapshotId 的正文读取。
  const inspected = await dispatch('debug.inspect', {
    action: 'read', snapshotId,
    items: [
      { kind: 'registers', names: ['pc', 'ps', 'a1'] },
      { kind: 'variable', name: VARIABLE, frame: 0 },
    ],
  }, { operationId: 'op-cross-inspect' });
  if (inspected.ok !== true) throw new Error(`inspect failed: ${JSON.stringify(inspected)}`);
  const mcpRegisters = inspected.value.items.find((item) => item.kind === 'registers');
  const mcpVariable = inspected.value.items.find((item) => item.kind === 'variable');

  const windowCalls = [];
  const model = new PaneDebugStatusModel({
    rpc: async (action, params) => {
      windowCalls.push({ action, params });
      return action === 'devices.list'
        ? { ok: true, value: { devices: devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices } }
        : harness.callShell(action, params);
    },
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  model.toggleReadingRecord('s1', 'op:op-cross-cap', true);
  const captureView = model.getSnapshot().bySession.s1;
  const captureRecord = captureView.records.find((record) => record.operationId === 'op-cross-cap');
  const captureFeedback = captureView.feedback;
  const excerpt = captureRecord?.snapshotExcerpt ?? null;

  // 2) UI DOM：同一记录展开后的现场正文（渲染树，不启动 Electron）。
  const tree = renderPaneDebugRecords(h, captureView, { t: translateZh, onToggleRecord: () => {} });
  const scene = findAll(tree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')
    .find((node) => node?.props?.['data-dsh-debug-scene-operation-id'] === 'op-cross-cap') ?? null;
  const domRegisters = propsWhere(scene, 'data-dsh-scene-register', 'pc')[0] ?? null;
  const domRegisterRows = findAll(scene, (node) => typeof node?.props?.['data-dsh-scene-register'] === 'string')
    .map((node) => node.props);
  const domVariable = propsWhere(scene, 'data-dsh-scene-variable', VARIABLE)[0] ?? null;
  const domPc = findAll(scene, (node) => node?.props?.['data-dsh-scene-source-pc'] !== undefined)[0]?.props ?? null;
  const domLine = findAll(scene, (node) => node?.props?.['data-dsh-scene-source-line'] !== undefined)[0]?.props ?? null;
  const varsGap = findAll(scene, (node) => node?.props?.['data-dsh-scene-gap'] === 'variables')[0]?.props ?? null;
  const regsGap = findAll(scene, (node) => node?.props?.['data-dsh-scene-gap'] === 'registers')[0]?.props ?? null;

  const windowRegisterValues = Object.fromEntries(
    (Array.isArray(excerpt?.registers?.items) ? excerpt.registers.items : []).map((item) => [item.name, item.value]),
  );
  const windowVariableValue = (Array.isArray(excerpt?.variables?.items) ? excerpt.variables.items : [])
    .find((item) => item.name === VARIABLE)?.value ?? null;
  const domRegisterValues = Object.fromEntries(
    domRegisterRows.map((props) => [props['data-dsh-scene-register'], props['data-dsh-scene-register-value']]),
  );

  const closed = await dispatch('debug.session', { action: 'close', sessionId, generation }, { operationId: 'op-cross-close' });
  if (closed.ok !== true) throw new Error(`close failed: ${JSON.stringify(closed)}`);
  await model.refresh({ force: true });
  const closeView = model.getSnapshot().bySession.s1;
  const closeRecord = closeView.records.find((record) => record.operationId === 'op-cross-close');
  const captureAfterClose = closeView.records.find((record) => record.operationId === 'op-cross-cap');
  const afterCloseTree = renderPaneDebugRecords(h, closeView, { t: translateZh, onToggleRecord: () => {} });
  const afterCloseScene = findAll(afterCloseTree, (node) => node?.props?.['data-dsh-debug-scene'] === 'true')
    .find((node) => node?.props?.['data-dsh-debug-scene-operation-id'] === 'op-cross-cap') ?? null;
  const afterCloseRegister = findAll(afterCloseScene, (node) => node?.props?.['data-dsh-scene-register'] === 'pc')[0]?.props ?? null;
  const afterCloseVariable = findAll(afterCloseScene, (node) => node?.props?.['data-dsh-scene-variable'] === VARIABLE)[0]?.props ?? null;
  const afterCloseVarsGap = findAll(afterCloseScene, (node) => node?.props?.['data-dsh-scene-gap'] === 'variables')[0]?.props ?? null;
  const afterCloseRegsGap = findAll(afterCloseScene, (node) => node?.props?.['data-dsh-scene-gap'] === 'registers')[0]?.props ?? null;
  const projectedOperations = (await harness.callShell('devices.state', { deviceId: DEVICE })).value.recent?.debugOperations ?? null;
  // P1/P2 归档同源：等真实 host-audit.json 写盘完成，再换一个新的 document store 重新打开。
  // 归档按契约只存白名单元数据（operationId/snapshotId/core/stage…），正文在 Host 快照存储；
  // 因此结论要按「归档存引用、按 snapshotId 可解析回同一正文」来核对，不能拿内存替身冒充持久归档。
  await Promise.all(auditPending);
  const reopenedAuditStore = new JsonFileDocumentStore({ path: auditPath });
  const archiveDocument = await reopenedAuditStore.read();
  const archivedEntries = Array.isArray(archiveDocument?.entries) ? archiveDocument.entries : [];
  const captureAudit = archivedEntries.find((entry) => entry.action === 'debug.control'
    && entry.details?.operationId === 'op-cross-cap');
  const closeAudit = archivedEntries.find((entry) => entry.action === 'debug.session'
    && entry.details?.operationId === 'op-cross-close');
  const archivedSnapshotId = typeof captureAudit?.details?.snapshotId === 'string'
    ? captureAudit.details.snapshotId
    : null;
  // 按归档里的 snapshotId 重新走 MCP 读取：证明归档引用能解析回与窗口同源的正文。
  const archivedInspected = archivedSnapshotId === null ? null : await dispatch('debug.inspect', {
    action: 'read',
    snapshotId: archivedSnapshotId,
    items: [
      { kind: 'registers', names: ['pc', 'ps', 'a1'] },
      { kind: 'variable', name: VARIABLE, frame: 0 },
    ],
  }, { operationId: 'op-cross-archive-read' });
  const archivedRegisters = archivedInspected?.ok === true
    ? archivedInspected.value.items.find((item) => item.kind === 'registers') ?? null
    : null;
  const archivedVariable = archivedInspected?.ok === true
    ? archivedInspected.value.items.find((item) => item.kind === 'variable') ?? null
    : null;
  // 快照 TTL 过期后：同一操作仍可见，但摘要如实变 expired，不继续吐旧值。
  clock = T0 + 10 * 60 * 1000 + 1;
  const expiredState = await harness.callShell('devices.state', { deviceId: DEVICE });
  const expiredCapture = expiredState.value.recent?.debugOperations?.operations
    ?.find((operation) => operation.operationId === 'op-cross-cap') ?? null;

  // P2：17 条操作（open + 15 capture + close）与超 16 KiB 快照摘要预算。
  // 用独立项目/设备隔离，避免污染上面的 snap-1 三方同值断言。
  const openedB = await dispatchFor(PROJECT_B, mcpTokenB, 'debug.session', {
    action: 'open', deviceRef: DEVICE_B, probeRef: PROBE_REF_B, profileRef: 'esp32s3',
    elfRef: 'receiver', requestId: 'cross-trunc-open', grantRef: grantB.id,
  }, { operationId: 'op-trunc-open' });
  if (openedB.ok !== true) throw new Error(`truncation open failed: ${JSON.stringify(openedB)}`);
  const sessionIdB = openedB.value.session.sessionId;
  const generationB = openedB.value.session.generation;
  const bulkInclude = [
    { kind: 'registers', names: ['pc', 'ps', 'a1', 'a0', 'a15', 'epc1', 'exccause', 'excvaddr'] },
    { kind: 'memory', address: '0x3fcdb1a0', length: 16 },
    { kind: 'stack', depth: 4 },
  ];
  for (let index = 1; index <= 15; index += 1) {
    const extra = await dispatchFor(PROJECT_B, mcpTokenB, 'debug.control', {
      action: 'capture', sessionId: sessionIdB, generation: generationB,
      requestId: `cross-trunc-cap-${index}`, core: 0, include: bulkInclude, grantRef: grantB.id,
    }, { operationId: `op-trunc-cap-${index}` });
    if (extra.ok !== true) throw new Error(`truncation capture ${index} failed: ${JSON.stringify(extra)}`);
  }
  const closedB = await dispatchFor(PROJECT_B, mcpTokenB, 'debug.session', {
    action: 'close', sessionId: sessionIdB, generation: generationB,
  }, { operationId: 'op-trunc-close' });
  if (closedB.ok !== true) throw new Error(`truncation close failed: ${JSON.stringify(closedB)}`);
  devices.addEndpoint({
    projectKey: PROJECT_B,
    endpointId: 'serial:PNP-TRUNC',
    kind: 'serial',
    locator: 'COM19',
    generation: 1,
    binding: 'confirmed',
    deviceId: DEVICE_B,
    bindingEvidence: [{ kind: 'pnp', value: 'PNP-TRUNC' }, { kind: 'session-port', value: 'COM19' }],
    present: true,
    observedAt: T0,
    source: 'test',
  });
  const truncState = await harness.callShell('devices.state', { deviceId: DEVICE_B });
  const truncOperations = truncState.value.recent?.debugOperations ?? null;
  const includedExcerptBytes = Array.isArray(truncOperations?.operations)
    ? truncOperations.operations.reduce((sum, operation) => (
      sum + (Number.isFinite(operation.snapshotExcerpt?.sizeBytes) ? operation.snapshotExcerpt.sizeBytes : 0)
    ), 0)
    : 0;
  const omittedOperations = Array.isArray(truncOperations?.operations)
    ? truncOperations.operations.filter((operation) => operation.excerptOmitted === true)
    : [];
  const truncCalls = [];
  const truncModel = new PaneDebugStatusModel({
    rpc: async (action, params) => {
      truncCalls.push({ action, params });
      if (action === 'devices.list') {
        return { ok: true, value: { devices: devices.listDevices({ scope: { level: 'global' }, now: clock }).devices } };
      }
      if (action === 'devices.state') return harness.callShell(action, params);
      return { ok: false, error: { code: 'x', message: action } };
    },
    getSessions: () => [{ id: 'sB', transport: 'serial', terminal: false, path: 'COM19', stableId: 'PNP-TRUNC' }],
    now: () => clock,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await truncModel.refresh();
  const truncView = truncModel.getSnapshot().bySession.sB;
  const truncTree = renderPaneDebugRecords(h, truncView, { t: translateZh, onToggleRecord: () => {} });
  const truncNote = findAll(truncTree, (node) => node?.props?.['data-dsh-debug-records-truncated'] === 'true')[0] ?? null;
  const omittedRecord = truncView.records.find((record) => record.excerptOmitted === true) ?? null;
  const omittedScene = omittedRecord === null ? null
    : findAll(truncTree, (node) => node?.props?.['data-dsh-debug-scene-operation-id'] === omittedRecord.operationId)[0] ?? null;
  const omittedVariablesGap = omittedScene === null ? null
    : findAll(omittedScene, (node) => node?.props?.['data-dsh-scene-gap'] === 'variables')[0] ?? null;
  truncModel.dispose();
  await Promise.all(auditPending);
  model.dispose();

  output = {
    fixture: '真 debugTools + 假 OpenOCD 子进程；窗口模型只读 devices.list/devices.state；ELF 为合成符号表',
    content: {
      snapshotId: {
        mcp: inspected.value.snapshotId,
        excerpt: excerpt?.snapshotId ?? null,
        ui: scene?.props?.['data-dsh-debug-scene-snapshot-id'] ?? null,
        same: same([inspected.value.snapshotId, excerpt?.snapshotId, scene?.props?.['data-dsh-debug-scene-snapshot-id']]),
      },
      registers: {
        mcp: mcpRegisters?.values ?? null,
        excerpt: windowRegisterValues,
        ui: domRegisterValues,
        same: same([mcpRegisters?.values ?? null, windowRegisterValues, domRegisterValues]),
      },
      variable: {
        name: VARIABLE,
        mcp: mcpVariable?.value ?? null,
        excerpt: windowVariableValue,
        ui: domVariable?.['data-dsh-scene-variable-value'] ?? null,
        same: same([mcpVariable?.value ?? null, windowVariableValue, domVariable?.['data-dsh-scene-variable-value'] ?? null]),
      },
      source: {
        pc: { excerpt: excerpt?.source?.pc ?? null, ui: domPc?.['data-dsh-scene-source-pc'] ?? null },
        symbol: { excerpt: excerpt?.source?.symbol?.name ?? null, ui: domPc?.['data-dsh-scene-source-symbol'] ?? null },
        line: { excerpt: excerpt?.source?.line?.reason ?? null, ui: domLine?.['data-dsh-scene-source-line'] ?? null },
        // Host 没有 DWARF/行表：行号/上下文单独标未采集，不冒充变量/寄存器缺口。
        lineNotCapturedSeparate: excerpt?.source?.line?.available === false
          && domLine?.['data-dsh-scene-source-line'] === 'not-captured',
      },
      gaps: {
        variables: varsGap?.props?.['data-dsh-scene-gap-state'] ?? null,
        registers: regsGap?.props?.['data-dsh-scene-gap-state'] ?? null,
        absentWhenExcerptAvailable: varsGap === null && regsGap === null,
      },
      afterClose: {
        captureRecordStillVisible: captureAfterClose !== undefined,
        excerptAvailable: captureAfterClose?.snapshotExcerpt?.available ?? null,
        registerPc: afterCloseRegister?.['data-dsh-scene-register-value'] ?? null,
        variableValue: afterCloseVariable?.['data-dsh-scene-variable-value'] ?? null,
        variablesGap: afterCloseVarsGap?.['data-dsh-scene-gap-state'] ?? null,
        registersGap: afterCloseRegsGap?.['data-dsh-scene-gap-state'] ?? null,
        // S3 断言：结束后展开旧 capture 记录看到寄存器/变量原值，而不是 gap。
        showsContentNotGap: afterCloseRegister !== null && afterCloseVariable !== null
          && afterCloseVarsGap === null && afterCloseRegsGap === null,
      },
      expiredAfterTtl: {
        operationStillListed: expiredCapture !== null,
        snapshotState: expiredCapture?.snapshotState ?? null,
        excerptAvailable: expiredCapture?.snapshotExcerpt?.available ?? null,
        excerptState: expiredCapture?.snapshotExcerpt?.state ?? null,
        // 过期后不再返回正文（不把旧值冒充当前），UI 侧据 unavailable 显示已过期缺口。
        contentWithheld: expiredCapture?.snapshotState === 'expired'
          && expiredCapture?.snapshotExcerpt?.available === false
          && expiredCapture?.snapshotExcerpt?.state === 'expired',
      },
      zeroDebugCalls: windowCalls.every((call) => !call.action.startsWith('debug.')),
      windowCallActions: [...new Set(windowCalls.map((call) => call.action))],
      operationsProjected: Array.isArray(projectedOperations?.operations)
        ? projectedOperations.operations.map((operation) => operation.operationId)
        : null,
      excerptBytes: excerpt?.sizeBytes ?? null,
    },
    // P1：持久归档（host-audit.json）同源证据。归档按契约只存不透明引用；
    // 正文在 Host 快照存储，按归档 snapshotId 经 MCP 重新读取后与窗口/UI 同值。
    archive: {
      file: 'host-audit.json',
      reopened: archiveDocument !== null && archiveDocument !== undefined,
      persistedEntries: archivedEntries.length,
      captureEntry: {
        action: captureAudit?.action ?? null,
        outcome: captureAudit?.outcome ?? null,
        operationId: captureAudit?.details?.operationId ?? null,
        snapshotId: archivedSnapshotId,
        core: captureAudit?.details?.core ?? null,
        stage: captureAudit?.details?.stage ?? null,
      },
      closeEntry: {
        action: closeAudit?.action ?? null,
        outcome: closeAudit?.outcome ?? null,
        operationId: closeAudit?.details?.operationId ?? null,
      },
      sameSnapshotAsWindow: same([
        archivedSnapshotId,
        inspected.value.snapshotId,
        excerpt?.snapshotId ?? null,
        scene?.props?.['data-dsh-debug-scene-snapshot-id'] ?? null,
      ]),
      // 归档落盘的是引用而非正文：文件里的 capture 行不得出现寄存器/变量值。
      archiveStoresReferenceOnly: JSON.stringify(captureAudit ?? {}).includes('0x42015a2b') === false
        && JSON.stringify(captureAudit ?? {}).includes(VARIABLE) === false,
      bodyLocation: 'Host snapshot store (in-memory, bounded by snapshot TTL/count limits); the archive stores only whitelisted metadata (snapshotId/operationId/core/stage/grantId...)',
      resolvedByArchivedSnapshotId: {
        inspectOk: archivedInspected?.ok === true,
        registers: archivedRegisters?.values ?? null,
        variable: archivedVariable?.value ?? null,
        sameAsWindow: same([
          archivedRegisters?.values ?? null,
          windowRegisterValues,
          domRegisterValues,
        ]) && same([archivedVariable?.value ?? null, windowVariableValue, domVariable?.['data-dsh-scene-variable-value'] ?? null]),
      },
    },
    // P2：17 条与超 16 KiB 预算的截断证据（独立项目/设备，不污染 snap-1 对照）。
    truncation: {
      operationCount: truncView.recordsTotal,
      returned: truncOperations?.operations?.length ?? null,
      limit: truncOperations?.limit ?? null,
      truncated: truncOperations?.truncated === true,
      omittedByRing: truncOperations?.omitted ?? null,
      oldestDropped: Array.isArray(truncOperations?.operations)
        ? truncOperations.operations.some((operation) => operation.operationId === 'op-trunc-open') === false
        : null,
      budgetOmittedOperations: omittedOperations.length,
      includedExcerptBytes,
      budgetLimitBytes: 16 * 1024,
      budgetWithinLimit: includedExcerptBytes <= 16 * 1024,
      omittedRecordsKeepMetadata: omittedOperations.every((operation) => (
        operation.snapshotExcerpt === null && typeof operation.operationId === 'string' && typeof operation.snapshotId === 'string'
      )),
      window: {
        records: truncView.records.length,
        recordsTotal: truncView.recordsTotal,
        recordsTruncated: truncView.recordsTruncated,
        note: truncNote === null ? null : truncNote.props?.['data-dsh-debug-records-total'] ?? null,
        omittedGapState: omittedVariablesGap?.props?.['data-dsh-scene-gap-state'] ?? null,
        zeroDebugCalls: truncCalls.every((call) => !call.action.startsWith('debug.')),
      },
    },
    identifiers: {
      capture: {
        operationId: {
          mcp: captured.value.operationId,
          feedback: captureFeedback?.operationId ?? null,
          ui: captureRecord?.operationId ?? null,
          audit: captureAudit?.details?.operationId ?? null,
          same: same([captured.value.operationId, captureFeedback?.operationId, captureRecord?.operationId, captureAudit?.details?.operationId]),
        },
        snapshotId: {
          mcp: captured.value.snapshotId,
          feedback: captureFeedback?.snapshotId ?? null,
          ui: captureRecord?.feedback?.snapshotId ?? null,
          audit: captureAudit?.details?.snapshotId ?? null,
          same: same([captured.value.snapshotId, captureFeedback?.snapshotId, captureRecord?.feedback?.snapshotId, captureAudit?.details?.snapshotId]),
        },
        sessionId: {
          mcpOpen: sessionId,
          feedback: captureFeedback?.result?.sessionId ?? null,
          ui: captureRecord?.debugSessionId ?? null,
          same: same([sessionId, captureFeedback?.result?.sessionId, captureRecord?.debugSessionId]),
        },
        generation: {
          mcpOpen: generation,
          feedback: captureFeedback?.result?.generation ?? null,
          ui: captureRecord?.generation ?? null,
          same: same([generation, captureFeedback?.result?.generation, captureRecord?.generation]),
        },
        action: { mcp: 'debug.control/capture', feedback: captureFeedback?.action ?? null, ui: captureRecord?.action ?? null },
        phase: { mcp: captured.value.status ?? null, feedback: captureFeedback?.phase ?? null, ui: captureRecord?.phase ?? null },
        core: { mcp: captured.value.after ?? null, feedback: captureFeedback?.coreState ?? null, ui: captureRecord?.feedback?.coreState ?? null },
        restore: { mcp: captured.value.restore?.status ?? null, feedback: captureFeedback?.restore ?? null, ui: captureRecord?.feedback?.restore ?? null },
        auditOutcome: captureAudit?.outcome ?? null,
        auditClientKind: captureAudit?.client?.kind ?? null,
        auditPersisted: captureAudit !== undefined,
      },
      close: {
        operationId: {
          feedback: closeView.feedback?.operationId ?? closeRecord?.operationId ?? null,
          ui: closeRecord?.operationId ?? null,
          audit: closeAudit?.details?.operationId ?? null,
          same: same([closeRecord?.operationId, closeAudit?.details?.operationId]),
        },
        mcpClosed: closed.value.closed ?? true,
        uiStopState: closeRecord?.stop?.state ?? null,
        uiActiveRecord: closeView.active,
        recordsVisible: closeView.records.map((record) => record.operationId),
      },
      auditActions: archivedEntries.map((entry) => ({
        action: entry.action,
        outcome: entry.outcome,
        operationId: entry.details?.operationId ?? null,
        snapshotId: entry.details?.snapshotId ?? null,
      })),
    },
  };
  console.log(JSON.stringify(output, null, 2));
} finally {
  await debugTools.dispose().catch(() => {});
  for (const adapter of adapters) await adapter.close().catch(() => {});
  await rm(home, { recursive: true, force: true }).catch(() => {});
}
