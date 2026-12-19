/**
 * v1.3 item 130 证据：同一操作的 UI / MCP / 归档（Host 审计）字段对照。
 *
 * 真 `debugTools` + 隔离假 OpenOCD 子进程；不接真机、不打开真实串口。
 * 输出 JSON：operationId、snapshotId、sessionId、generation、action/phase/core/restore
 * 在 MCP 返回、窗口只读反馈/过程记录、Host 审计三处的取值与一致性。
 *
 * 用法：node test/v13-readonly-crosscheck.mjs
 */
import { fileURLToPath } from 'node:url';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDeviceService } from '../host/device-service.js';
import { createDebugToolService } from '../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../host/debug-openocd-adapter.js';
import { PaneDebugStatusModel } from '../client-src/model/device-status-model.js';
import { actionHarness } from './action-harness.mjs';

const T0 = 1_760_000_000_000;
const FIXTURE = fileURLToPath(new URL('./fixtures/debug-fake-openocd.mjs', import.meta.url));
const PROJECT = 'project-a';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const S1 = Object.freeze({ id: 's1', transport: 'serial', terminal: false, path: 'COM18', stableId: 'PNP-TX' });

function fakeAdapter(options = {}) {
  return createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: 'normal' },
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

const same = (values) => {
  const distinct = [...new Set(values.map((value) => JSON.stringify(value ?? null)))];
  return distinct.length === 1;
};

const home = await mkdtemp(join(tmpdir(), 'skylight-v13-cross-'));
const adapters = [];
const devices = createDeviceService({ now: () => T0 });
devices.addDevice({
  projectKey: PROJECT,
  deviceId: DEVICE,
  alias: 'ESP32-S3 fixture',
  identityEvidence: [{ kind: 'device-identity', value: MAC, source: 'test', observedAt: T0 }],
  createdAt: T0,
});
const grant = {
  id: 'g-v13-cross', projectKey: PROJECT, deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 60 * 60 * 1000,
};
const auditEntries = [];
const audit = { recordBestEffort: (entry) => { auditEntries.push(entry); return null; } };
const debugTools = createDebugToolService({
  enabled: true,
  devices,
  serial: null,
  audit,
  env: { SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: home, SKYLIGHT_OPENOCD_PATH: process.execPath },
  now: () => T0,
  grants: [grant],
  enumerateProbes: async () => [{
    probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
  }],
  requestTimeoutMs: 500,
  closeTimeoutMs: 500,
  adapterFactory: (options) => {
    const adapter = fakeAdapter(options);
    adapters.push(adapter);
    return adapter;
  },
});
const harness = actionHarness({ services: { devices, debugTools }, now: () => T0 });
const mcpToken = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
const dispatch = (action, params = {}, options = {}) => harness.dispatcher.dispatchDebug(
  { action, params: { projectKey: PROJECT, ...params }, client: { kind: 'mcp', pid: 1 } },
  { token: mcpToken, ...(options.operationId === undefined ? {} : { operationId: options.operationId }) },
);

let output;
try {
  const opened = await dispatch('debug.session', {
    action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'cross-open-1', grantRef: grant.id,
  }, { operationId: 'op-cross-open' });
  if (opened.ok !== true) throw new Error(`open failed: ${JSON.stringify(opened)}`);
  const sessionId = opened.value.session.sessionId;
  const generation = opened.value.session.generation;
  const captured = await dispatch('debug.control', {
    action: 'capture', sessionId, generation, requestId: 'cross-cap-1', core: 0,
    include: [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }], grantRef: grant.id,
  }, { operationId: 'op-cross-cap' });
  if (captured.ok !== true) throw new Error(`capture failed: ${JSON.stringify(captured)}`);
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

  const model = new PaneDebugStatusModel({
    rpc: async (action, params) => (action === 'devices.list'
      ? { ok: true, value: { devices: devices.listDevices({ scope: { level: 'global' }, now: T0 }).devices } }
      : harness.callShell(action, params)),
    getSessions: () => [S1],
    now: () => T0,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
  });
  await model.refresh();
  const captureView = model.getSnapshot().bySession.s1;
  const captureRecord = captureView.records.find((record) => record.operationId === 'op-cross-cap');
  const captureAudit = auditEntries.find((entry) => entry.action === 'debug.control'
    && entry.details?.operationId === 'op-cross-cap');
  const captureFeedback = captureView.feedback;

  const closed = await dispatch('debug.session', { action: 'close', sessionId, generation }, { operationId: 'op-cross-close' });
  if (closed.ok !== true) throw new Error(`close failed: ${JSON.stringify(closed)}`);
  await model.refresh({ force: true });
  const closeView = model.getSnapshot().bySession.s1;
  const closeRecord = closeView.records.find((record) => record.operationId === 'op-cross-close');
  const closeAudit = auditEntries.find((entry) => entry.action === 'debug.session'
    && entry.details?.operationId === 'op-cross-close');
  model.dispose();

  output = {
    fixture: '真 debugTools + 假 OpenOCD 子进程；窗口模型只读 devices.list/devices.state',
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
    auditActions: auditEntries.map((entry) => ({
      action: entry.action,
      outcome: entry.outcome,
      operationId: entry.details?.operationId ?? null,
      snapshotId: entry.details?.snapshotId ?? null,
    })),
  };
  console.log(JSON.stringify(output, null, 2));
} finally {
  await debugTools.dispose().catch(() => {});
  for (const adapter of adapters) await adapter.close().catch(() => {});
  await rm(home, { recursive: true, force: true }).catch(() => {});
}
