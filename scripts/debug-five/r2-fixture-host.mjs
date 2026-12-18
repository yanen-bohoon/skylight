#!/usr/bin/env node
/**
 * R2 离线证据用的隔离 Host 夹具：真实 `createMainHost` + 真实 HTTP/MCP/事件面，
 * 只把调试适配器/探针枚举换成假 OpenOCD（`test/fixtures/debug-fake-openocd.mjs`）。
 * 不读真实设备、不打开串口、不连 OpenOCD；只写调用方给的临时 HOME。
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createMainHost } from '../../app/main.mjs';
import { createHostServices } from '../../app/services.mjs';
import { createDebugToolService } from '../../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../../host/debug-openocd-adapter.js';
import { ROOT_SHELL_IDENTITY } from '../../host/client-identity.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'debug-fake-openocd.mjs');
const MAC = process.env.R2_FIXTURE_MAC ?? 'CC:68:C7:8D:B4:0C';
const PROBE_REF = `usb-jtag:${MAC}`;
const probeEnumerator = async () => [{
  probeRef: PROBE_REF,
  kind: 'usb-jtag',
  locator: `usb-jtag://303A:1001/${MAC}`,
  serial: MAC,
  serialNumber: MAC,
  mac: MAC,
  present: true,
  recognized: true,
}];

function requireWrite(file, text) {
  try { writeFileSync(file, text, 'utf8'); } catch { /* fixture only */ }
}

function fixtureServices() {
  return (options = {}) => {
    const env = options.env ?? process.env;
    const disabledEnv = { ...env };
    delete disabledEnv.SKYLIGHT_DEBUG_OPENOCD;
    delete disabledEnv.SKYLIGHT_DEBUG_SIM;
    const wired = createHostServices({ ...options, env: disabledEnv });
    const fakeSerialEnabled = env.R2_ENABLE_FAKE_SERIAL === '1';
    let fakeListener = null;
    let fakeTimer = null;
    let fakeSeq = 0;
    const fakeSerial = {
      listSessions: ({ scope }) => (fakeSerialEnabled && scope?.projectKey ? [{ id: 'serial-1' }] : []),
      subscribe: (id, listener, { scope } = {}) => {
        if (!fakeSerialEnabled || id !== 'serial-1') throw new Error('fake serial stream not found');
        fakeListener = listener;
        const ms = Math.max(50, Number(env.R2_FAKE_SERIAL_MS) || 1000);
        if (fakeTimer !== null) clearInterval(fakeTimer);
        fakeTimer = setInterval(() => {
          if (typeof fakeListener !== 'function') return;
          fakeSeq += 1;
          try {
            fakeListener({
              type: 'data',
              lines: [{ text: env.R2_FAKE_SERIAL_TEXT ?? 'RX ready', hostTime: Date.now(), seq: fakeSeq }],
            });
          } catch { /* fixture only */ }
        }, ms);
        fakeTimer.unref?.();
        return () => {
          if (fakeTimer !== null) { clearInterval(fakeTimer); fakeTimer = null; }
          if (fakeListener === listener) fakeListener = null;
        };
      },
    };
    const debugEnabled = env.R2_FIXTURE_DISABLED !== '1';
    const debugTools = createDebugToolService({
      enabled: debugEnabled,
      devices: wired.devices,
      serial: fakeSerialEnabled ? fakeSerial : wired.sessions,
      audit: wired.audit,
      env,
      now: options.now,
      enumerateProbes: probeEnumerator,
      adapterFactory: (adapterOptions) => createOpenOcdAdapter({
        command: process.execPath,
        prefixArgs: [FIXTURE],
        scriptsDir: ROOT,
        env: { ...env, FAKE_OPENOCD_MODE: env.FAKE_OPENOCD_MODE ?? 'normal' },
        expectedSerial: adapterOptions.expectedSerial,
        adapterSerial: adapterOptions.adapterSerial,
        requestTimeoutMs: Number(env.R2_FAKE_TIMEOUT_MS ?? 1500) || 1500,
        startupTimeoutMs: 5000,
        connectTimeoutMs: 1000,
        connectionLogSettleMs: 100,
        closeGraceMs: 300,
        killWaitMs: 2000,
      }),
    });
    if (fakeTimer !== null) clearInterval(fakeTimer);
    const originalDispose = wired.dispose;
    wired.debugTools = debugTools;
    wired.dispose = async () => {
      if (fakeTimer !== null) { clearInterval(fakeTimer); fakeTimer = null; }
      await debugTools.dispose().catch(() => {});
      await originalDispose?.();
    };
    const statsFile = env.R2_HOST_STATS_FILE;
    if (typeof statsFile === 'string' && statsFile !== '') {
      const timer = setInterval(() => {
        try {
          const stats = debugTools.stats();
          const payload = {
            at: Date.now(),
            stats,
            runtimeActiveHandles: typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : null,
          };
          requireWrite(statsFile, JSON.stringify(payload));
        } catch { /* fixture only */ }
      }, 100);
      timer.unref?.();
      wired.dispose = (() => {
        const previous = wired.dispose;
        return async () => {
          clearInterval(timer);
          await previous();
        };
      })();
    }
    return wired;
  };
}

function installShutdownRunner(host) {
  const request = host.shutdown.request;
  const run = (client, options) => {
    host.runShutdown(client, options).then(
      (result) => { process.exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : 0; },
      (error) => {
        process.stderr.write(`[r2-host] 关闭流程失败：${error?.code ?? error?.message ?? error}\n`);
        process.exitCode = 1;
      },
    );
  };
  host.shutdown.request = async (caller, options) => {
    const accepted = await request(caller, options);
    if (accepted?.ok === true && accepted.value?.alreadyStopping !== true) setImmediate(() => run(caller, options));
    return accepted;
  };
  if (host.shutdown.stopping) setImmediate(() => run(ROOT_SHELL_IDENTITY, {}));
}

const host = await createMainHost({
  shellMode: 'never',
  acquire: async () => ({ ok: true, mode: 'spawn', pid: process.pid, takeover: false }),
  services: fixtureServices(),
  migrate: null,
  launcherMigration: null,
  storageMigration: null,
});
installShutdownRunner(host);
if (host.state === 'error') {
  process.stderr.write(`[r2-host] 启动失败：${JSON.stringify(host.acquireError ?? null)}\n`);
  process.exitCode = 1;
}
