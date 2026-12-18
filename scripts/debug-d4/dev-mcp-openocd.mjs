#!/usr/bin/env node
/**
 * D4 隔离开发用 MCP 入口（**不是产品 MCP 面**）。
 *
 * 一个最小 stdio JSON-RPC 服务器，只暴露一个 dev-only `debug` 工具，把调用转发给真实
 * Host 的 `/rpc`（动作 `debug.openocd`），使用 discovery 文件里的 root token 与已验证的
 * `shell` 身份。它只用于 Phase A 假工具证据：证明隔离 MCP 请求/响应、Host RPC 与窗口
 * 看到同一个 operation id。它**不**注册进 `host/mcp-face.js` / `mcp/proxy.mjs`，
 * 不改 `TOOLS`（仍 12 个、11,791 B）或 `ACTION_LIST`（仍 41）。
 *
 * 门禁与真实调试能力一致：`SKYLIGHT_DEBUG_OPENOCD=1`、隔离 `SKYLIGHT_HOME`、显式
 * `SKYLIGHT_OPENOCD_PATH` 三条缺一退出码 2。它只读 discovery 文件、不写用户数据、
 * 不碰设备/驱动/串口。
 *
 * 用法（由 `scripts/debug-d4/run-d4-e2e.mjs` 以 stdio 拉起）：
 *   SKYLIGHT_HOME=<隔离根> SKYLIGHT_DEBUG_OPENOCD=1 SKYLIGHT_OPENOCD_PATH=<exe> \
 *     node scripts/debug-d4/dev-mcp-openocd.mjs
 */

import { readdir, readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { debugOpenOcdGateProblem } from '../../host/debug-openocd-service.js';

export const DEV_MCP_SERVER_NAME = 'skylight-debug-openocd-dev-mcp';
export const DEV_MCP_SERVER_VERSION = '0.0.0-dev';
export const DEV_MCP_TOOL_NAME = 'debug';
export const DEV_MCP_ACTION = 'debug.openocd';
const COMMANDS = Object.freeze(['open', 'state', 'read', 'cancel', 'close', 'run', 'stats']);
const PROTOCOL_VERSIONS = Object.freeze(['2024-11-05', '2025-03-26', '2025-06-18']);
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

export function devMcpOpenOcdProblem(env = process.env) {
  return debugOpenOcdGateProblem(env);
}

export function devMcpOpenOcdEnabled(env = process.env) {
  return devMcpOpenOcdProblem(env) === null;
}

const TOOL = Object.freeze({
  name: DEV_MCP_TOOL_NAME,
  description: 'Isolated development-only OpenOCD debug tool. It forwards one debug.openocd command to the real Host over /rpc with the shell identity and returns the Host result plus the operation id. Not part of the stable 12-tool MCP face; disabled unless SKYLIGHT_DEBUG_OPENOCD=1, an isolated SKYLIGHT_HOME and an explicit SKYLIGHT_OPENOCD_PATH are set.',
  inputSchema: Object.freeze({
    type: 'object',
    properties: {
      projectKey: { type: 'string' },
      command: { type: 'string', enum: [...COMMANDS] },
      deviceId: { type: 'string' },
      generation: { type: 'integer' },
      cursor: { type: 'integer' },
      maxEntries: { type: 'integer' },
      reason: { type: 'string' },
      operationId: { type: 'string', description: 'Dev-only: Host operation id header; echoed in the response.' },
    },
    required: ['projectKey', 'command'],
    additionalProperties: false,
  }),
});

async function discoverHost(directory, timeoutMs = 15_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const entries = await readdir(directory).catch(() => []);
    const name = entries.find((entry) => /^host-\d+-[0-9a-z]+\.json$/.test(entry));
    if (name !== undefined) {
      const file = join(directory, name);
      try {
        const parsed = JSON.parse(await readFile(file, 'utf8'));
        if (typeof parsed?.url === 'string' && typeof parsed?.token === 'string') {
          return { name, url: parsed.url, token: parsed.token, pid: parsed.pid };
        }
      } catch {
        // discovery 文件可能正在原子替换；重试。
      }
    }
    await sleep(50);
  }
  return null;
}

function reply(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function errorReply(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: isError === true,
  };
}

function normalizeArguments(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'arguments must be an object' };
  }
  if (typeof value.projectKey !== 'string' || value.projectKey.trim() === '') {
    return { error: 'projectKey must be a non-empty string' };
  }
  if (!COMMANDS.includes(value.command)) {
    return { error: `command must be one of ${COMMANDS.join(' / ')}` };
  }
  const operationId = typeof value.operationId === 'string' && value.operationId !== ''
    ? value.operationId
    : null;
  const params = { ...value };
  delete params.operationId;
  return { params, operationId };
}

async function main() {
  const problem = devMcpOpenOcdProblem(process.env);
  if (problem !== null) {
    process.stderr.write(`[dev-mcp-openocd] disabled: ${problem}\n`);
    process.exitCode = 2;
    return;
  }
  const host = await discoverHost(join(process.env.SKYLIGHT_HOME.trim(), 'skylight'));
  if (host === null) {
    process.stderr.write('[dev-mcp-openocd] no host discovery file under SKYLIGHT_HOME/skylight\n');
    process.exitCode = 2;
    return;
  }
  let sequence = 0;
  let closed = false;

  async function forward(args, operationId) {
    const response = await fetch(`${host.url}/rpc`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-skylight-token': host.token,
        ...operationId === null ? {} : { 'x-skylight-operation-id': operationId },
      },
      body: JSON.stringify({ action: DEV_MCP_ACTION, params: args, client: { kind: 'shell', pid: process.pid } }),
      signal: AbortSignal.timeout(120_000),
    });
    return response.json();
  }

  async function handle(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      process.stdout.write(`${JSON.stringify(errorReply(null, -32600, 'invalid request'))}\n`);
      return;
    }
    const { id, method, params } = message;
    if (typeof method !== 'string') {
      if (id !== undefined) process.stdout.write(`${JSON.stringify(errorReply(id, -32600, 'method is required'))}\n`);
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return;
    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      process.stdout.write(`${JSON.stringify(reply(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: DEV_MCP_SERVER_NAME, version: DEV_MCP_SERVER_VERSION },
        instructions: 'Isolated dev-only MCP entry for D4 evidence. It exposes one debug tool that forwards debug.openocd to the real Host; it is not the stable MCP surface.',
      }))}\n`);
      return;
    }
    if (method === 'tools/list') {
      process.stdout.write(`${JSON.stringify(reply(id, { tools: [TOOL] }))}\n`);
      return;
    }
    if (method === 'ping') {
      process.stdout.write(`${JSON.stringify(reply(id, {}))}\n`);
      return;
    }
    if (method === 'tools/call') {
      if (params?.name !== DEV_MCP_TOOL_NAME) {
        process.stdout.write(`${JSON.stringify(errorReply(id, -32602, `unknown tool ${String(params?.name)}`))}\n`);
        return;
      }
      const normalized = normalizeArguments(params.arguments);
      if (normalized.error !== undefined) {
        process.stdout.write(`${JSON.stringify(reply(id, toolResult({ error: normalized.error }, true)))}\n`);
        return;
      }
      const operationId = normalized.operationId ?? `dev-mcp-openocd-${process.pid}-${++sequence}`;
      try {
        const result = await forward(normalized.params, operationId);
        const payload = { operationId, tool: DEV_MCP_TOOL_NAME, action: DEV_MCP_ACTION, result };
        process.stdout.write(`${JSON.stringify(reply(id, toolResult(payload, result?.ok !== true)))}\n`);
      } catch (error) {
        const payload = {
          operationId,
          tool: DEV_MCP_TOOL_NAME,
          action: DEV_MCP_ACTION,
          error: { code: 'dev-mcp/host-unreachable', message: error instanceof Error ? error.message : String(error) },
        };
        process.stdout.write(`${JSON.stringify(reply(id, toolResult(payload, true)))}\n`);
      }
      return;
    }
    if (id !== undefined) process.stdout.write(`${JSON.stringify(errorReply(id, -32601, `unknown method ${method}`))}\n`);
  }

  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  lines.on('line', (line) => {
    if (closed || line.trim() === '') return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stdout.write(`${JSON.stringify(errorReply(null, -32700, 'parse error'))}\n`);
      return;
    }
    void handle(message);
  });
  const shutdown = () => {
    closed = true;
    lines.close();
  };
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', () => { shutdown(); process.exitCode = 0; });
  process.on('SIGINT', () => { shutdown(); process.exitCode = 0; });
}

const invokedDirectly = (() => {
  const invoked = process.argv[1];
  if (typeof invoked !== 'string' || invoked === '') return false;
  try {
    const self = realpathSync(fileURLToPath(import.meta.url));
    const entry = realpathSync(resolve(invoked));
    return process.platform === 'win32' ? self.toLowerCase() === entry.toLowerCase() : self === entry;
  } catch {
    return false;
  }
})();

if (invokedDirectly) await main();

export { TOOL as DEV_MCP_OPENOCD_TOOL, discoverHost };
