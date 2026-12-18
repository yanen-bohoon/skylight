#!/usr/bin/env node
/**
 * D4 端口/进程采样（Phase A 假工具）：打开、probe 在途、关闭后各采样若干次。
 *
 * 证明：活跃时只有一个 OpenOCD 子进程 + 一个 127.0.0.1 Tcl 监听；关闭后
 * processes/listeners/pending/timers/sessions 全 0，pid 不存在，端口不再接受连接。
 * 只使用假工具，不接板、不运行真实 OpenOCD。
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createDeviceService } from '../../host/device-service.js';
import { createOpenOcdDebugService } from '../../host/debug-openocd-service.js';
import { createOpenOcdAdapter } from '../../host/debug-openocd-adapter.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'deliverables', 'evidence', 'debug-d4');
const FIXTURE = resolve(ROOT, 'test', 'fixtures', 'debug-fake-openocd.mjs');
const PROJECT = 'debug-d4-sampling';
const MAC = 'CC:68:C7:8D:B4:0C';
const DEVICE = `esp32s3:${MAC}`;
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

const tcpProbe = (port) => new Promise((done) => {
  const socket = net.connect({ host: '127.0.0.1', port });
  const timer = setTimeout(() => { socket.destroy(); done('timeout'); }, 800);
  socket.once('connect', () => { clearTimeout(timer); socket.destroy(); done('open'); });
  socket.once('error', (error) => { clearTimeout(timer); done(error?.code ?? 'error'); });
});

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

const home = await mkdtemp(join(tmpdir(), 'skylight-debug-d4-sampling-'));
await mkdir(join(home, 'skylight'), { recursive: true });
const env = {
  ...process.env,
  SKYLIGHT_DEBUG_OPENOCD: '1',
  SKYLIGHT_HOME: home,
  SKYLIGHT_OPENOCD_PATH: process.execPath,
};
const devices = createDeviceService({ now: Date.now });
let adapter = null;
const service = createOpenOcdDebugService({
  enabled: true,
  devices,
  env,
  adapterFactory: () => {
    adapter = createOpenOcdAdapter({
      command: process.execPath,
      prefixArgs: [FIXTURE],
      scriptsDir: ROOT,
      env: { ...process.env, FAKE_OPENOCD_MODE: 'normal', FAKE_OPENOCD_MAC: MAC, FAKE_OPENOCD_DELAY_MS: '120' },
      requestTimeoutMs: 3_000,
      startupTimeoutMs: 8_000,
    });
    return adapter;
  },
});

const scope = { level: 'project', projectKey: PROJECT };
const samples = [];
let sequence = 0;
async function sample(phase, port, pid) {
  sequence += 1;
  const stats = service.stats();
  const record = {
    schema: 'skylight-debug-d4-port-process-sample/1',
    seq: sequence,
    at: new Date().toISOString(),
    phase,
    stats,
    pid,
    pidAlive: pid === null ? null : pidAlive(pid),
    tcp: port === null ? null : await tcpProbe(port),
  };
  samples.push(record);
  return record;
}

const summary = {
  schema: 'skylight-debug-d4-resource-sampling/1',
  generatedAt: new Date().toISOString(),
  tool: { kind: 'fake-openocd', fixture: 'test/fixtures/debug-fake-openocd.mjs', realOpenOcdExecuted: false, boardConnected: false },
  open: null,
  run: null,
  closed: null,
  verdict: {},
};

try {
  const opened = await service.command({
    ctx: { scope, operationId: 'op-sample-open', signal: null },
    params: { command: 'open', projectKey: PROJECT },
  });
  if (opened.ok !== true) throw new Error(`open failed: ${JSON.stringify(opened)}`);
  const pid = opened.value.runtime?.pid ?? null;
  const port = opened.value.runtime?.tclPort ?? null;
  summary.open = { deviceId: opened.value.target.deviceId, pid, tclPort: port, runtime: opened.value.runtime };
  for (let index = 0; index < 3; index += 1) {
    await sample('open-idle', port, pid);
    await sleep(80);
  }

  const running = service.command({
    ctx: { scope, operationId: 'op-sample-run', signal: null },
    params: { command: 'run', projectKey: PROJECT, deviceId: DEVICE },
  });
  for (let index = 0; index < 4; index += 1) {
    await sample('run-in-flight', port, pid);
    await sleep(80);
  }
  const run = await running;
  if (run.ok !== true) throw new Error(`run failed: ${JSON.stringify(run)}`);
  summary.run = { registers: run.value.registers, resumed: run.value.resumed };
  await sample('run-done', port, pid);

  const closed = await service.command({
    ctx: { scope, operationId: 'op-sample-close', signal: null },
    params: { command: 'close', projectKey: PROJECT, deviceId: DEVICE },
  });
  if (closed.ok !== true) throw new Error(`close failed: ${JSON.stringify(closed)}`);
  summary.closed = { targetState: closed.value.targetState, occupancy: closed.value.occupancy };
  for (let index = 0; index < 4; index += 1) {
    await sample('closed', port, pid);
    await sleep(80);
  }
} finally {
  await service.dispose();
}

const last = samples.at(-1);
const openSamples = samples.filter((row) => row.phase === 'open-idle' || row.phase === 'run-in-flight' || row.phase === 'run-done');
const closedSamples = samples.filter((row) => row.phase === 'closed');
summary.verdict = {
  exactlyOneProcessWhileOpen: openSamples.every((row) => row.stats.processes === 1),
  listenerWhileOpen: openSamples.every((row) => row.stats.listeners >= 1),
  pidAliveWhileOpen: openSamples.every((row) => row.pidAlive === true),
  portOpenWhileOpen: openSamples.every((row) => row.tcp === 'open'),
  zeroRuntimeAfterClose: closedSamples.every((row) => row.stats.sessions === 0 && row.stats.timers === 0
    && row.stats.listeners === 0 && row.stats.processes === 0 && row.stats.pending === 0
    && row.stats.stranded === 0),
  pidGoneAfterClose: closedSamples.every((row) => row.pidAlive === false),
  portClosedAfterClose: closedSamples.every((row) => row.tcp !== 'open'),
};
summary.last = last;
await writeFile(join(OUT, 'port-process-sampling.ndjson'), `${samples.map((row) => JSON.stringify(row)).join('\n')}\n`);
await writeFile(join(OUT, 'resource-sampling.json'), `${JSON.stringify(summary, null, 2)}\n`);
await rm(home, { recursive: true, force: true });

const ok = Object.values(summary.verdict).every((value) => value === true);
console.log(JSON.stringify({ ok, verdict: summary.verdict, file: join(OUT, 'resource-sampling.json') }));
process.exitCode = ok ? 0 : 1;
