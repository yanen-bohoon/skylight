/**
 * 明窗 Debug 五工具 整改 R2 离线回归（S5/S6/S9/S10/S11/S12/S13）。
 *
 * 只用假 OpenOCD 进程 + 合成串口/数据/可控注入；不接真机、不跑真实 OpenOCD/COM19、
 * 不签发真实 grant、不启动生产 Host。
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createDeviceService } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/device-service.js';
import { createDebugToolService } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/debug-tool-service.js';
import { createOpenOcdAdapter } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/debug-openocd-adapter.js';
import { DEBUG_LIMITS, DEBUG_ACTIONS } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/debug-tools-contract.js';
import { summarizeExperiment, intervalsFromEvents } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/debug-experiment-math.js';
import { TOOLS, TOOL_NAMES, toolArgumentProblem } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/host/mcp-face.js';
import { actionHarness } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/test/action-harness.mjs';
import { createElement as h, findAll, flattenText } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/test/client-harness.mjs';
import { renderDeviceStatusSummary } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/client-src/ui/device-status.js';
import { translateZh } from 'file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/client-src/lib/i18n.js';

const FIXTURE = fileURLToPath(new URL('file:///mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/debug-d0/test/fixtures/debug-fake-openocd.mjs'));
const PROJECT = 'project-a';
const T0 = 1_760_000_000_000;
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const OPEN_ARGS = Object.freeze({
  action: 'open', deviceRef: DEVICE, probeRef: PROBE_REF, profileRef: 'esp32s3', requestId: 'open-r2',
});
const DEFAULT_GRANT = Object.freeze({
  id: 'g-r2-all', projectKey: PROJECT, deviceId: DEVICE,
  actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
  impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 24 * 60 * 60 * 1000,
});
const includeRegs = [{ kind: 'registers', names: ['pc', 'ps', 'a1'] }];
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
const tempDirs = [];
const adapters = new Set();
function tempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'skylight-debug-r2-'));
  tempDirs.push(dir);
  return dir;
}
after(async () => {
  for (const adapter of adapters) await adapter.adapter.close().catch(() => {});
  for (const dir of tempDirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});
const defaultProbeEnumerator = async () => [{
  probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
}];
function fakeAdapter(mode, options = {}) {
  const adapter = createOpenOcdAdapter({
    command: process.execPath,
    prefixArgs: [FIXTURE],
    scriptsDir: process.cwd(),
    env: { ...process.env, FAKE_OPENOCD_MODE: mode },
    requestTimeoutMs: options.requestTimeoutMs ?? 1000,
    expectedSerial: options.expectedSerial ?? null,
    adapterSerial: options.adapterSerial ?? options.expectedSerial ?? null,
    startupTimeoutMs: 5000,
    connectTimeoutMs: 1000,
    connectionLogSettleMs: 100,
    closeGraceMs: 300,
    killWaitMs: 2000,
  });
  adapters.add({ adapter });
  let requests = 0;
  return {
    adapter: {
      request(opts) { requests += 1; return adapter.request(opts); },
      close: () => adapter.close(),
      stats: () => adapter.stats(),
      output: () => adapter.output(),
      diagnostics: () => adapter.diagnostics(),
    },
    raw: adapter,
    count: () => requests,
    log: () => adapter.output().stderr,
  };
}
function makeHarness({ enabled = true, mode = 'normal', now = () => T0, grants = undefined, serial = null, audit = null, home = null, autoGrant = true, adapterFactory = null } = {}) {
  const isolated = home ?? tempHome();
  const env = {
    SKYLIGHT_DEBUG_OPENOCD: '1', SKYLIGHT_HOME: isolated, SKYLIGHT_OPENOCD_PATH: process.execPath,
  };
  const devices = createDeviceService({ now });
  const created = [];
  const debugTools = createDebugToolService({
    enabled,
    devices,
    serial,
    audit,
    env,
    now,
    grants: grants === undefined ? [DEFAULT_GRANT] : grants,
    elfs: null,
    enumerateProbes: defaultProbeEnumerator,
    requestTimeoutMs: 500,
    closeTimeoutMs: 500,
    adapterFactory: adapterFactory ?? ((adapterOptions) => {
      const fake = fakeAdapter(mode, adapterOptions);
      created.push(fake);
      return fake.adapter;
    }),
  });
  const harness = actionHarness({ services: { devices, debugTools }, now });
  const token = harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token;
  const makeCall = (tok) => async (action, params = {}, options = {}) => {
    const needGrant = params.grantRef === undefined && (
      (action === 'debug.session' && params.action === 'open')
      || action === 'debug.control'
      || action === 'debug.inspect'
      || (action === 'debug.trace' && params.action === 'start')
      || (action === 'debug.experiment' && params.action === 'start')
    );
    return harness.dispatcher.dispatchDebug(
      { action, params: { projectKey: PROJECT, ...(needGrant && autoGrant ? { grantRef: DEFAULT_GRANT.id } : {}), ...params }, client: { kind: 'mcp', pid: 1 } },
      {
        token: options.token ?? tok,
        ...options.operationId === undefined ? {} : { operationId: options.operationId },
        ...options.signal === undefined ? {} : { signal: options.signal },
      },
    );
  };
  return {
    debugTools, devices, created, clients: harness.clients, dispatcher: harness.dispatcher,
    token, home: isolated, env, call: makeCall(token), rawCall: makeCall(token),
    callWithToken: makeCall, registerToken: () => harness.clients.register({ kind: 'mcp', projectKey: PROJECT }).token,
  };
}
function serialFake({ ids = ['serial-1'], unsubscribe = null, onSubscribe = null } = {}) {
  const listeners = new Map();
  return {
    listeners,
    serial: {
      listSessions: ({ scope }) => (scope.projectKey === PROJECT ? ids.map((id) => ({ id })) : []),
      subscribe: (id, listener, { scope }) => {
        assert.equal(scope.projectKey, PROJECT);
        listeners.set(id, listener);
        if (typeof onSubscribe === 'function') onSubscribe(id);
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe(id);
          listeners.delete(id);
        };
      },
    },
  };
}
async function openSession(h, extra = {}) {
  const opened = await h.call('debug.session', { ...OPEN_ARGS, ...extra });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  return {
    sessionId: opened.value.session.sessionId,
    generation: opened.value.session.generation,
    runId: opened.value.session.runId,
    opened,
  };
}
async function planExperiment(h, sessionId, generation, extra = {}) {
  const plan = await h.call('debug.experiment', {
    action: 'plan', sessionId, generation,
    trigger: { source: 'serial_event', streamRef: 'serial-1', contains: 'RX' },
    collect: [{ kind: 'event_interval_ms' }],
    compare: { metric: 'event_interval_ms', op: 'gt', threshold: 2000 },
    repeat: 2, timeoutMs: 30_000,
    ...extra,
  });
  assert.equal(plan.ok, true, JSON.stringify(plan));
  return plan.value;
}

/* ───────────────────────── S5 ───────────────────────── */

test('review S10 boundary: maxRetainedExperiments + 1 simultaneously armed', async () => {
 const sf=serialFake(); const h=makeHarness({serial:sf.serial});
 try { const s=await openSession(h); let accepted=0;
 for(let i=0;i<=DEBUG_LIMITS.maxRetainedExperiments;i++) {
 const p=await planExperiment(h,s.sessionId,s.generation);
 const r=await h.call('debug.experiment',{action:'start',planId:p.planId,sessionId:s.sessionId,generation:s.generation,requestId:`review-exp-${i}`});
 if(r.ok) accepted++; else break;
 }
 console.log('REVIEW_EXP_LIMIT',JSON.stringify({accepted,stats:h.debugTools.stats()}));
 assert.ok(accepted<=DEBUG_LIMITS.maxRetainedExperiments,'active experiments exceed declared retained bound');
 } finally {await h.debugTools.dispose();}
});
test('review S6: completed unknown capture remains reconcilable after restart',async()=>{
 const home=tempHome(); const h1=makeHarness({home,mode:'hang-read'}); let h2;
 try {
 const s1=await openSession(h1); const args={action:'capture',sessionId:s1.sessionId,generation:s1.generation,requestId:'review-unknown',maxPauseMs:1200,include:includeRegs};
 const r1=await h1.call('debug.control',args);
 const ledger=JSON.parse(readFileSync(join(home,'debug-request-ledger.json'),'utf8'));
 h2=makeHarness({home,mode:'normal'}); const s2=await openSession(h2);
 const before=h2.created[0].count(); const r2=await h2.call('debug.control',{...args,sessionId:s2.sessionId,generation:s2.generation});
 console.log('REVIEW_UNKNOWN_RESTART',JSON.stringify({first:{ok:r1.ok,code:r1.error?.code,after:r1.after,restore:r1.restore},ledger,second:{ok:r2.ok,code:r2.error?.code,reason:r2.error?.details?.reason},requests:h2.created[0].count()-before}));
 assert.equal(r2.error?.details?.reason,'operation-reconciliation-required');
 assert.equal(h2.created[0].count(),before);
 } finally {await h1.debugTools.dispose(); if(h2) await h2.debugTools.dispose();}
});