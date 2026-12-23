#!/usr/bin/env node
/**
 * B6 隔离 Host 夹具（Rune 只读观测 / 历史 / 归档 E2E 专用）。
 *
 * 真实 `createMainHost` + 真实 HTTP `/rpc`、`/mcp`、事件面；只替换：
 * - 调试适配器 → 现有假 OpenOCD 夹具（`test/fixtures/debug-fake-openocd.mjs`），
 *   两台模拟探针（MAC / MAC_B），不接真实硬件；
 * - 串口传输 → 内存假传输（真实 `SerialLogService`、真实日志归档落盘）；
 * - SSH 终端会话/归档 → 内存夹具投影（不发起任何 SSH 连接）。
 *
 * 额外能力（仅夹具控制面，不是 Host 动作）：
 * - `GET /stats`：调试工具统计、适配器拉起次数、动作计数；
 * - `POST /clock {offsetMs}`：调试时钟偏移，用于「跨最近 16 条」到期撤回用例；
 * - `POST /shutdown`：退出夹具。
 *
 * 所有动作经 dispatcher 包装写入 `<home>/actions.log`（区分 rpc/shell/debug-mcp），
 * 供证据统计窗口侧是否出现任何 `debug.*` 请求。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { createMainHost } from '../../../app/main.mjs';
import { createHostServices } from '../../../app/services.mjs';
import { createDebugToolService } from '../../../host/debug-tool-service.js';
import { createOpenOcdAdapter } from '../../../host/debug-openocd-adapter.js';
import { writeGrantsFile } from '../../../host/debug-grants.js';
import { ROOT_SHELL_IDENTITY } from '../../../host/client-identity.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'debug-fake-openocd.mjs');
const HOME = process.env.SKYLIGHT_HOME;
if (typeof HOME !== 'string' || HOME === '') {
  process.stderr.write('[b6-host] 需要隔离 SKYLIGHT_HOME\n');
  process.exit(2);
}
for (const name of ['tmp', 'appdata', 'localappdata', 'skylight']) {
  try { mkdirSync(join(HOME, name), { recursive: true }); } catch { /* isolated home */ }
}

const PROJECT = process.env.B6_PROJECT ?? 'rune-b6';
const MAC = process.env.B6_MAC ?? 'CC:68:C7:8D:B4:0C';
const MAC_B = process.env.B6_MAC_B ?? 'D4:11:22:33:44:55';
const DEVICE = `esp32s3:${MAC}`;
const DEVICE_B = `esp32s3:${MAC_B}`;
const PROBE_REF = `usb-jtag:${MAC}`;
const PROBE_REF_B = `usb-jtag:${MAC_B}`;
const GRANT_ID = 'g-b6-a';
const GRANT_ID_B = 'g-b6-b';
const SSH_SESSION_ID = 'ssh-fixture-1';
const LOG_FILE = join(HOME, 'actions.log');
const INFO_FILE = join(HOME, 'b6-fixture.json');
const STATS_FILE = join(HOME, 'b6-stats.json');

let clockOffsetMs = Number(process.env.B6_CLOCK_OFFSET_MS ?? 0) || 0;
const debugNow = () => Date.now() + clockOffsetMs;

writeGrantsFile(HOME, [
  {
    id: GRANT_ID, projectKey: PROJECT, deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'], scope: 'device', issuedAt: Date.now(), expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  },
  {
    id: GRANT_ID_B, projectKey: PROJECT, deviceId: DEVICE_B,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'], scope: 'device', issuedAt: Date.now(), expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  },
]);

const probeEnumerator = async () => [
  {
    probeRef: PROBE_REF, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC}`,
    serial: MAC, serialNumber: MAC, mac: MAC, present: true, recognized: true,
  },
  {
    probeRef: PROBE_REF_B, kind: 'usb-jtag', locator: `usb-jtag://303A:1001/${MAC_B}`,
    serial: MAC_B, serialNumber: MAC_B, mac: MAC_B, present: true, recognized: true,
  },
];

const ports = [
  { path: 'COM7', name: 'COM7', stableId: MAC, vendorId: '303A', productId: '1001', kind: 'usb-cdc', chip: 'ESP32-S3' },
  { path: 'COM11', name: 'COM11', stableId: MAC_B, vendorId: '303A', productId: '1001', kind: 'usb-cdc', chip: 'ESP32-S3' },
];
const catalog = { list: async () => ports.map((port) => ({ ...port })) };

class FakeTransport {
  constructor(path) {
    this.path = path;
    this.dataListener = null;
    this.errorListener = null;
    this.closeListener = null;
    this.opened = false;
    this.writes = [];
  }
  async open() { this.opened = true; }
  async close() { this.opened = false; this.closeListener?.(); }
  onData(listener) { this.dataListener = listener; return () => { if (this.dataListener === listener) this.dataListener = null; }; }
  onError(listener) { this.errorListener = listener; return () => { if (this.errorListener === listener) this.errorListener = null; }; }
  onClose(listener) { this.closeListener = listener; return () => { if (this.closeListener === listener) this.closeListener = null; }; }
  async setSignals() {}
  async write(data) { this.writes.push(data); return { bytesWritten: data?.length ?? 0 }; }
  pauseReading() { return false; }
  resumeReading() {}
  emit(text) { this.dataListener?.(Buffer.from(text, 'utf8')); }
}

const transports = new Map();
const transportFactory = (options) => {
  const key = String(options?.path ?? '').trim().toUpperCase();
  const transport = new FakeTransport(options?.path ?? '');
  transports.set(key, transport);
  return transport;
};

let adapterSpawns = 0;
let debugTools = null;
const actionCounts = { rpc: {}, shell: {}, debug: {}, internal: {} };

function fixtureServices() {
  return (options = {}) => {
    const env = options.env ?? process.env;
    const disabledEnv = { ...env };
    delete disabledEnv.SKYLIGHT_DEBUG_OPENOCD;
    delete disabledEnv.SKYLIGHT_DEBUG_SIM;
    const wired = createHostServices({
      ...options,
      env: disabledEnv,
      catalog,
      transportFactory,
    });
    const debugEnv = {
      ...env,
      SKYLIGHT_DEBUG_OPENOCD: '1',
      SKYLIGHT_OPENOCD_PATH: env.SKYLIGHT_OPENOCD_PATH ?? process.execPath,
      SKYLIGHT_OPENOCD_SCRIPTS: env.SKYLIGHT_OPENOCD_SCRIPTS ?? ROOT,
    };
    delete debugEnv.SKYLIGHT_DEBUG_SIM;
    debugTools = createDebugToolService({
      enabled: true,
      devices: wired.devices,
      serial: wired.sessions,
      audit: wired.audit,
      env: debugEnv,
      now: debugNow,
      enumerateProbes: probeEnumerator,
      adapterFactory: (adapterOptions) => {
        adapterSpawns += 1;
        const adapterMac = typeof adapterOptions.expectedSerial === 'string' && adapterOptions.expectedSerial !== ''
          ? adapterOptions.expectedSerial
          : MAC;
        return createOpenOcdAdapter({
          command: process.execPath,
          prefixArgs: [FIXTURE],
          scriptsDir: ROOT,
          env: {
            ...env,
            FAKE_OPENOCD_MODE: env.FAKE_OPENOCD_MODE ?? 'normal',
            FAKE_OPENOCD_MAC: adapterMac,
          },
          expectedSerial: adapterOptions.expectedSerial,
          adapterSerial: adapterOptions.adapterSerial,
          requestTimeoutMs: 1500,
          startupTimeoutMs: 5000,
          connectTimeoutMs: 1000,
          connectionLogSettleMs: 100,
          closeGraceMs: 300,
          killWaitMs: 2000,
        });
      },
    });
    const originalDispose = wired.dispose;
    wired.debugTools = debugTools;
    // SSH 归档夹具：不打开真实 SSH，只给 Host 一个已存在的终端归档与会话投影。
    const archive = {
      sessionId: SSH_SESSION_ID,
      transport: 'ssh',
      host: '127.0.0.1',
      user: 'fixture',
      port: 22,
      name: 'SSH 夹具终端',
      label: 'B6 fixture',
      profileId: null,
      identityFile: null,
      origin: 'human',
      dshSessionId: null,
      projectKey: PROJECT,
      createdAt: Date.now() - 60_000,
      closedAt: Date.now() - 30_000,
      cols: 100,
      rows: 30,
      title: 'fixture shell',
      ansi: '',
      lines: ['fixture login: ok', '$ uname -a', 'Linux fixture 6.0', '$ exit'],
      inputEvents: [{ actor: 'human', text: 'uname -a\r', at: Date.now() - 45_000 }],
    };
    const originalListSessions = wired.sessions.listSessions.bind(wired.sessions);
    wired.sessions.listSessions = (options = {}) => {
      const rows = originalListSessions(options);
      return [
        ...rows,
        {
          id: SSH_SESSION_ID,
          name: 'SSH 夹具终端',
          path: 'fixture@127.0.0.1:22',
          baudRate: 0,
          project: PROJECT,
          sessionType: 'ssh',
          state: 'open',
          presence: 'online',
          active: false,
          unread: false,
          stableId: null,
        },
      ];
    };
    wired.sessions.getSshTerminalSession = (sessionId, options = {}) => {
      if (sessionId !== SSH_SESSION_ID) return null;
      const scope = options?.scope;
      if (scope?.level === 'project' && scope.projectKey !== PROJECT) return null;
      return { id: SSH_SESSION_ID, getInfo: () => ({ id: SSH_SESSION_ID, name: 'SSH 夹具终端', state: 'open' }) };
    };
    wired.sessions.getSshTerminalArchive = async (sessionId) => (sessionId === SSH_SESSION_ID ? archive : null);
    wired.sessions.archiveSshTerminal = async (sessionId) => {
      if (sessionId !== SSH_SESSION_ID) throw new Error('fixture ssh session not found');
      archive.closedAt = Date.now();
      return archive;
    };
    wired.dispose = async () => {
      await debugTools.dispose().catch(() => {});
      await originalDispose?.();
    };
    return wired;
  };
}

function recordAction(entry, body, result, startedAt, options = {}) {
  const counts = actionCounts[entry];
  const action = typeof body?.action === 'string' ? body.action : '<none>';
  counts[action] = (counts[action] ?? 0) + 1;
  let params = body?.params;
  if (params !== null && typeof params === 'object' && !Array.isArray(params)) {
    if (typeof params.password === 'string') params = { ...params, password: '***' };
  }
  const line = JSON.stringify({
    at: startedAt,
    entry,
    action,
    params: params ?? null,
    clientKind: body?.client?.kind ?? null,
    operationId: typeof options?.operationId === 'string' ? options.operationId : null,
    ok: result?.ok ?? null,
    errorCode: result?.error?.code ?? null,
  });
  try { appendFileSync(LOG_FILE, `${line}\n`, 'utf8'); } catch { /* fixture only */ }
}

function wrapDispatcher(host) {
  const dispatcher = host.dispatcher;
  const wrap = (name, entry) => {
    const original = dispatcher[name].bind(dispatcher);
    dispatcher[name] = async (body, options = {}) => {
      const startedAt = Date.now();
      const result = await original(body, options);
      recordAction(entry, body, result, startedAt, options);
      return result;
    };
  };
  wrap('dispatch', 'rpc');
  wrap('dispatchShell', 'shell');
  wrap('dispatchDebug', 'debug');
  wrap('dispatchInternal', 'internal');
}

function installShutdownRunner(host) {
  const request = host.shutdown.request;
  const run = (client, options) => {
    host.runShutdown(client, options).then(
      (result) => { process.exitCode = Number.isInteger(result?.exitCode) ? result.exitCode : 0; },
      (error) => {
        process.stderr.write(`[b6-host] shutdown failed: ${error?.code ?? error?.message ?? error}\n`);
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

function writeStats() {
  const payload = {
    at: Date.now(),
    debugNow: debugNow(),
    clockOffsetMs,
    adapterSpawns,
    stats: debugTools?.stats?.() ?? null,
    actionCounts,
  };
  try { writeFileSync(STATS_FILE, `${JSON.stringify(payload)}\n`, 'utf8'); } catch { /* fixture only */ }
}

function startControl(host) {
  const timers = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (request.method === 'GET' && url.pathname === '/stats') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        at: Date.now(), debugNow: debugNow(), clockOffsetMs, adapterSpawns,
        stats: debugTools?.stats?.() ?? null, actionCounts,
      }));
      return;
    }
    if (request.method === 'POST' && url.pathname === '/clock') {
      let body = '';
      request.on('data', (chunk) => { body += chunk; });
      request.on('end', () => {
        try {
          const value = JSON.parse(body || '{}');
          if (Number.isFinite(value?.offsetMs)) clockOffsetMs = Number(value.offsetMs);
          writeStats();
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: true, clockOffsetMs }));
        } catch (error) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ ok: false, error: String(error) }));
        }
      });
      return;
    }
    if (request.method === 'POST' && url.pathname === '/shutdown') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true }));
      for (const timer of timers) clearInterval(timer);
      server.close();
      host.services?.dispose?.().finally(() => process.exit(0));
      setTimeout(() => process.exit(0), 3000).unref?.();
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: false, error: 'not-found' }));
  });
  return new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const timer = setInterval(writeStats, 200);
      timer.unref?.();
      timers.push(timer);
      resolveListen({ server, url: `http://127.0.0.1:${address.port}` });
    });
  });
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
  process.stderr.write(`[b6-host] 启动失败：${JSON.stringify(host.acquireError ?? null)}\n`);
  process.exit(1);
}
wrapDispatcher(host);

const openedA = await host.services.sessions.open({
  path: 'COM7', baudRate: 115200, stableId: MAC, projectKey: PROJECT, name: '板卡 A',
});
const openedB = await host.services.sessions.open({
  path: 'COM11', baudRate: 115200, stableId: MAC_B, projectKey: PROJECT, name: '板卡 B',
});
await new Promise((done) => setTimeout(done, 100));
for (const [path, text] of [
  ['COM7', 'A boot: fixture serial A\r\nA ready\r\n'],
  ['COM11', 'B boot: fixture serial B\r\nB ready\r\n'],
]) {
  transports.get(path)?.emit(text);
}
await new Promise((done) => setTimeout(done, 300));

const control = await startControl(host);
const info = {
  pid: process.pid,
  url: host.url,
  token: host.token,
  controlUrl: control.url,
  home: HOME,
  project: PROJECT,
  mac: MAC,
  macB: MAC_B,
  deviceA: DEVICE,
  deviceB: DEVICE_B,
  probeA: PROBE_REF,
  probeB: PROBE_REF_B,
  grantA: GRANT_ID,
  grantB: GRANT_ID_B,
  sessionA: openedA.getInfo().id,
  sessionB: openedB.getInfo().id,
  sshSessionId: SSH_SESSION_ID,
  startedAt: Date.now(),
};
writeFileSync(INFO_FILE, JSON.stringify(info, null, 2), 'utf8');
writeStats();
process.stdout.write(`[b6-host] ready ${JSON.stringify({ url: host.url, controlUrl: control.url, info: INFO_FILE })}\n`);
