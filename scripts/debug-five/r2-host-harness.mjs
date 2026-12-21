/**
 * R2 离线证据共享夹具：临时隔离 HOME + 假 OpenOCD 的隔离 Host + MCP/RPC 小客户端。
 * 只操作 os.tmpdir() 与假夹具，不接真机/真实 OpenOCD/COM19/生产 Host。
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeGrantsFile } from '../../host/debug-grants.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const PROJECT = 'debug-five-r2';
export const MAC = 'CC:68:C7:8D:B4:0C';
export const DEVICE = `esp32s3:${MAC}`;
export const PROBE_REF = `usb-jtag:${MAC}`;
export const GRANT_ID = 'g-r2-offline';
export const T0 = Date.now();
export const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

export async function createHome(prefix = 'skylight-r2-') {
  const home = await mkdtemp(join(tmpdir(), prefix));
  for (const name of ['tmp', 'appdata', 'localappdata', 'skylight']) await mkdir(join(home, name), { recursive: true });
  writeGrantsFile(home, [{
    id: GRANT_ID, projectKey: PROJECT, deviceId: DEVICE,
    actions: ['connect', 'capture', 'halt', 'resume', 'reset', 'step', 'breakpoint', 'watchpoint', 'inspect', 'trace', 'experiment'],
    impact: ['all'], scope: 'device', issuedAt: T0, expiresAt: T0 + 24 * 60 * 60 * 1000,
  }]);
  return home;
}

export function hostEnv(home, extra = {}) {
  const env = {
    ...process.env,
    SKYLIGHT_HOME: home,
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'appdata'),
    LOCALAPPDATA: join(home, 'localappdata'),
    TEMP: join(home, 'tmp'),
    TMP: join(home, 'tmp'),
    IO_WORKBENCH_SHELL_SPAWN: 'never',
    SKYLIGHT_DEBUG_OPENOCD: '1',
    SKYLIGHT_OPENOCD_PATH: process.execPath,
    SKYLIGHT_OPENOCD_SCRIPTS: ROOT,
    FAKE_OPENOCD_MODE: 'normal',
    ...extra,
  };
  for (const key of ['SKYLIGHT_DEBUG_SIM', 'SKYLIGHT_DEBUG_GRANTS', 'SKYLIGHT_OPENOCD_PREFIX_ARGS']) delete env[key];
  return env;
}

async function discover(directory) {
  const entries = await readdir(directory).catch(() => []);
  const name = entries.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
  if (name === undefined) return null;
  const parsed = JSON.parse(await readFile(join(directory, name), 'utf8'));
  return typeof parsed?.url === 'string' && typeof parsed?.token === 'string'
    ? { name, url: parsed.url, token: parsed.token, pid: parsed.pid }
    : null;
}

export async function waitFor(predicate, label, timeoutMs = 30_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await predicate();
    if (value) return value;
    await sleep(25);
  }
  throw new Error(`timeout waiting for ${label}`);
}

export async function launchFixtureHost(home, envExtra = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'scripts', 'debug-five', 'r2-fixture-host.mjs')], {
    cwd: ROOT,
    env: hostEnv(home, envExtra),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { logs.stdout = (logs.stdout + chunk).slice(-64 * 1024); });
  child.stderr.on('data', (chunk) => { logs.stderr = (logs.stderr + chunk).slice(-64 * 1024); });
  const discovery = await waitFor(() => discover(join(home, 'skylight')), 'r2 fixture host discovery', 30_000).catch((error) => {
    throw new Error(`${error.message}\nstdout: ${logs.stdout}\nstderr: ${logs.stderr}`);
  });
  await waitFor(async () => {
    try { return (await fetch(`${discovery.url}/health`)).ok; } catch { return false; }
  }, 'r2 fixture host health', 10_000);
  const host = { child, logs, discovery, home };
  host.rpc = (body, { token = discovery.token, operationId = null, timeoutMs = 20_000 } = {}) => {
    const headers = { 'content-type': 'application/json', 'x-skylight-token': token };
    if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
    return fetch(`${discovery.url}/rpc`, {
      method: 'POST', headers,
      body: JSON.stringify({ ...body, client: { kind: 'shell', pid: process.pid } }),
      signal: AbortSignal.timeout(timeoutMs),
    }).then((response) => response.json());
  };
  host.registerMcp = async () => {
    const response = await fetch(`${discovery.url}/client/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-skylight-token': discovery.token },
      body: JSON.stringify({ kind: 'mcp', project: PROJECT, pid: process.pid }),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json();
    if (typeof body?.token !== 'string') throw new Error(`register failed: ${JSON.stringify(body)}`);
    return body.token;
  };
  host.mcp = async (token, toolName, args, { operationId = null, timeoutMs = 30_000 } = {}) => {
    const headers = { 'content-type': 'application/json', 'x-skylight-token': token };
    if (operationId !== null) headers['x-skylight-operation-id'] = operationId;
    const response = await fetch(`${discovery.url}/mcp`, {
      method: 'POST', headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = await response.json();
    if (payload?.error !== undefined) return { ok: false, error: { code: 'mcp-protocol', message: payload.error.message ?? 'mcp error' } };
    const text = payload?.result?.content?.[0]?.text;
    if (typeof text !== 'string') return { ok: false, error: { code: 'mcp-shape', message: 'no content' } };
    const parsed = JSON.parse(text);
    if (parsed?.ok === true) { const { ok, ...value } = parsed; return { ok: true, value }; }
    return parsed;
  };
  host.stop = async () => {
    let shutdown = null;
    try {
      shutdown = await host.rpc({ action: 'host.shutdown', params: {} }, { timeoutMs: 10_000 });
    } catch (error) {
      shutdown = { error: error instanceof Error ? error.message : String(error) };
    }
    let exit = child.exitCode;
    if (exit === null) {
      exit = await Promise.race([
        new Promise((resolveExit) => child.once('exit', resolveExit)),
        sleep(10_000).then(() => 'timeout'),
      ]);
      if (exit === 'timeout') {
        child.kill('SIGKILL');
        await new Promise((resolveExit) => child.once('exit', resolveExit));
      }
    }
    return { shutdown, exit };
  };
  return host;
}

export async function removeHome(home) {
  try { await rm(home, { recursive: true, force: true }); } catch { /* ignore */ }
}
