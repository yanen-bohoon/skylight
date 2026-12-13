#!/usr/bin/env node
/**
 * stdio 薄代理（U20）：把 v0 的 MCP stdio 协议原样接回来，一次 tools/call 落到主机 `POST /rpc`。
 *
 * 工具面只有一份，在 `host/mcp-face.js`：工具名、参数校验、`工具名 → 动作名`、结果与错误
 * 形状都从那里取，本文件不写第二份表（G2 / §4.7）。本文件只多两件代理专属的事：
 *   1. stdio 分帧与三条 JSON-RPC 方法（`createStdioServer` / `createMcpServer` 搬自 v0）；
 *   2. “第一次连不上主机时拉一次”的连接管理（§4.7“代理能拉主机”）。
 *
 * 拉主机一行都不重写：L1–L5 在 `app/lock.mjs`（管道 hello / 接管 / spawn / 等就绪）与
 * `app/launch.mjs`（就绪三证 / 发现文件）里（§5 写明这是壳与代理共用的唯一实现）。代理只把
 * 壳开关写成 `--shell=auto`：主机 ready 后由主机自己 spawn 壳，代理**不调** `host.window.show`
 * （N5：避免“壳还没 attach 又 spawn 一个”的双壳竞态）。
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { errorMessage, failure } from '../host/operation-result.js';
import { ENDPOINTS, PROTOCOL_VERSION, TOKEN_HEADER } from '../host/protocol.js';
import {
  TOOLS,
  argumentProblem,
  initializeResult,
  mcpError,
  mcpResult,
  rpcRequest,
} from '../host/mcp-face.js';
import { probeHostHealth, resolveHostDirectory, resolveLockPaths } from '../app/announce.mjs';
import { findDiscoveryForPid, readDiscovery, waitForHost } from '../app/launch.mjs';
import { acquireInstance, buildHostSpawn, helloOnPipe } from '../app/lock.mjs';

/** `/health` 的等待上限：与 `app/announce.mjs` 的探活同一个口径（1.5s）。 */
const HEALTH_TIMEOUT_MS = 1500;

/** `host-not-running` 的对外文案（§4.7：保留“先问 owner”，并说明代理已经尝试过一次）。 */
const NOT_RUNNING_MESSAGE = '主机没有在运行（代理最多只尝试启动一次）；请把这件事告诉 owner，并等他决定。';

/** 拉过一次但没成功时的文案：与“没开”区分开（§4.7：文案改为“已尝试启动但失败”）。 */
const LAUNCH_ATTEMPTED_MESSAGE = '已尝试启动主机但没有成功；请把这件事告诉 owner，并等他决定。';

/** 启动失败的对外文案（v4-H：MCP 面说“已尝试启动但失败”，不是“没开”）。 */
const LAUNCH_FAILED_PREFIX = '已尝试启动主机但失败：';

/**
 * `/health` 的探活：pid 说明“是谁在服务”，protocol 说明“是不是这一代主机”。
 *
 * 两个都拿全才允许 `serial_status` 报 `running`——进程在、端口通都不算（§4.7 第四条）。
 * 与 `app/announce.mjs` 的 `probeHostHealth` 不同处只有“把 protocol 也交出来”：这里判的
 * 正是这一条，不能只看 pid。探测失败一律按“没证明活着”处理。
 *
 * @param {string} url
 * @param {{ fetchImpl?: Function, timeoutMs?: number }} [options]
 */
export async function probeLiveHost(url, { fetchImpl = fetch, timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  let response;
  try {
    response = await fetchImpl(`${url}${ENDPOINTS.HEALTH}`, { signal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return { alive: false };
  }
  if (!response.ok) return { alive: false };
  let body;
  try {
    body = await response.json();
  } catch {
    return { alive: false };
  }
  if (body?.ok !== true || !Number.isInteger(body.pid)) return { alive: false };
  return { alive: true, pid: body.pid, protocol: body.protocol, state: body.state };
}

/** 一次工具调用要用的连接信息。 */
const linkOf = ({ url, token, pid, protocol }) => ({ url, token, pid, protocol });

/**
 * 主机连接（代理专属的“连不上就拉一次”）。
 *
 * 状态机只有三格：没有连接 → 发现（管道 hello + 发现文件 + 就绪三证）→ 失败时**最多**拉起
 * 一次。拉起之后无论成败都不再拉：R9 明令只拉一次，避免 agent 把桌面端变成循环拉起的开关。
 *
 * 并发调用共享同一个 `launch` Promise：两个 tools/call 同时发现主机没开，也只会 spawn 一个。
 *
 * @param {{
 *   directory?: string,
 *   pipe?: string,
 *   lockFile?: string,
 *   hello?: Function,         管道 hello（注入给测试；生产是 app/lock.mjs 的 helloOnPipe）
 *   readLock?: Function,
 *   probeHealth?: Function,   app/announce.mjs 形状的 /health 探针（等就绪用）
 *   probeLive?: Function,     pid + protocol 探针（serial_status 用）
 *   spawn?: Function,         acquireInstance 的 spawn（默认 buildHostSpawn()）
 *   settle?: Function,        等子进程/就绪的注入点（默认 app/lock.mjs 的 settleProcess）
 *   now?: () => number,
 *   sleep?: Function,
 *   warn?: (message: string) => void,
 *   fetchImpl?: Function,
 * }} [options]
 */
export function createHostLink({
  directory = resolveHostDirectory(),
  pipe,
  lockFile,
  hello = helloOnPipe,
  readLock,
  probeHealth = probeHostHealth,
  probeLive = (url) => probeLiveHost(url, { fetchImpl }),
  spawn,
  settle,
  now = Date.now,
  sleep,
  warn = (message) => process.stderr.write(`${message}\n`),
  fetchImpl = fetch,
} = {}) {
  const paths = resolveLockPaths({ directory });
  const pipePath = pipe ?? paths.pipe;
  const lockPath = lockFile ?? paths.lockFile;

  let link = null;
  let launched = false;
  let launchInFlight = null;
  let connectedOnce = false;

  const optionsFor = (extra) => ({ ...extra, ...(sleep === undefined ? {} : { sleep }) });

  const notRunning = () => failure('host-not-running', NOT_RUNNING_MESSAGE);

  /**
   * 只读发现：管道 hello（L1）→ 发现文件（L5）→ 就绪三证（L4）。
   * 任何一步不成立都返回 null——对调用方只有“能连”与“连不上”两种答案，细节写 stderr。
   */
  async function discover() {
    let answer;
    try {
      answer = await hello(pipePath);
    } catch (error) {
      warn(`[mcp] 管道 hello 失败：${errorMessage(error)}`);
      return null;
    }
    if (answer === null || answer === undefined || answer.state !== 'running' || !Number.isInteger(answer.pid)) {
      return null;
    }
    const discoveryFile = typeof answer.discoveryFile === 'string' && answer.discoveryFile !== ''
      ? answer.discoveryFile
      : undefined;
    let discovery = discoveryFile === undefined
      ? null
      : await readDiscovery(discoveryFile, optionsFor({ attempts: 1 }));
    if (discovery === null) discovery = await findDiscoveryForPid(directory, answer.pid);
    if (discovery === null) {
      warn('[mcp] 主机在管道上，但没有可用的发现文件');
      return null;
    }
    const checked = await waitForHost(optionsFor({
      url: discovery.url,
      hello: answer,
      ...(discoveryFile === undefined ? {} : { discoveryFile }),
      mustRegister: true,
      probeHealth,
    }));
    if (checked.ok === false) {
      warn(`[mcp] 主机未通过就绪三证：${checked.error.code} ${checked.error.message}`);
      return null;
    }
    return linkOf({ url: discovery.url, token: discovery.token, pid: checked.hello.pid, protocol: checked.hello.protocol });
  }

  /** 一次启动尝试：`--shell=auto`；失败码按 §4.7 的错误映射表换面。 */
  async function launchHost() {
    launched = true;
    warn('[mcp] 主机没有在运行，按 --shell=auto 尝试启动一次');
    let acquired;
    try {
      acquired = await acquireInstance(optionsFor({
        pipe: pipePath,
        lockFile: lockPath,
        shellMode: 'auto',
        spawn: spawn ?? buildHostSpawn(),
        hello,
        readLock,
        probeHealth,
        now,
        mustRegister: true,
        warn,
        ...(settle === undefined ? {} : { settle }),
      }));
    } catch (error) {
      // spawn 本身抛错（EPERM、找不到 node）：这也是一次“已尝试启动但失败”，带原因回去。
      return failure(
        'host-launch-failed',
        `${LAUNCH_FAILED_PREFIX}${errorMessage(error)}`,
        { details: { reason: 'spawn' } },
      );
    }
    if (acquired.ok === false) return launchFailure(acquired.error);
    const discoveryFile = typeof acquired.hello?.discoveryFile === 'string' && acquired.hello.discoveryFile !== ''
      ? acquired.hello.discoveryFile
      : undefined;
    let discovery = acquired.discovery ?? null;
    if (discovery === null && discoveryFile !== undefined) {
      discovery = await readDiscovery(discoveryFile, optionsFor({ attempts: 2 }));
    }
    if (discovery === null) discovery = await findDiscoveryForPid(directory, acquired.pid);
    if (discovery === null) {
      return launchFailure({
        code: 'host/start-failed',
        message: '主机回应正常，但发现文件缺失（起来了却没发通告）',
        details: { reason: 'no-discovery' },
      });
    }
    const checked = await waitForHost(optionsFor({
      url: discovery.url,
      hello: acquired.hello,
      ...(discoveryFile === undefined ? {} : { discoveryFile }),
      mustRegister: true,
      probeHealth,
    }));
    if (checked.ok === false) return launchFailure(checked.error);
    link = linkOf({ url: discovery.url, token: discovery.token, pid: checked.hello.pid, protocol: checked.hello.protocol });
    connectedOnce = true;
    warn(`[mcp] 主机已就绪（pid ${link.pid}）`);
    return { ok: true, ...link };
  }

  /**
   * 启动失败的码只在这里换面：`host/start-failed` / `host/start-timeout` → `host-launch-failed`
   * （v4-H：主机面与 MCP 面各叫各的），`host/not-running` → MCP 稳定码 `host-not-running`
   * （§4.7 错误映射表第一行）；details 与 stderr 尾行原样带回，别的 host/* 原样透传。
   */
  function launchFailure(error) {
    const mapped = mcpError(error);
    const source = typeof mapped.message === 'string' ? mapped.message : '未知原因';
    const details = mapped.details === undefined ? {} : { details: mapped.details };
    if (mapped.code === 'host/not-running') {
      return failure('host-not-running', `${LAUNCH_ATTEMPTED_MESSAGE}（${source}）`, details);
    }
    const code = typeof mapped.code === 'string' ? mapped.code : 'host-launch-failed';
    const message = code === 'host-launch-failed' ? `${LAUNCH_FAILED_PREFIX}${source}` : source;
    return failure(code, message, details);
  }

  /** 并发共享同一次拉起：第二个调用者等的是同一个 Promise，不会再 spawn 一个。 */
  function launchOnce() {
    if (launchInFlight === null) {
      launchInFlight = launchHost().finally(() => { launchInFlight = null; });
    }
    return launchInFlight;
  }

  /** 拿到一个可用连接：已有缓存 → 发现 → （只允许时）拉起一次。 */
  async function ensureLink() {
    if (link !== null) return { ok: true, ...link };
    if (launchInFlight !== null) return launchInFlight;
    const found = await discover();
    if (found !== null) {
      link = found;
      connectedOnce = true;
      return { ok: true, ...found };
    }
    // 发现期间别的调用已经起了一次拉起：挂到同一次上，绝不再 spawn（并发共享一次拉起）。
    if (launchInFlight !== null) return launchInFlight;
    // 已经连上过或已经拉过一次：再失败只回 host-not-running，不再拉第二个进程。
    if (launched || connectedOnce) return notRunning();
    return launchOnce();
  }

  /** pid + protocol 都符合才叫 live；state 若给了也必须是 running。 */
  const liveOk = (probe, target) => probe.alive === true
    && Number.isInteger(target.pid)
    && probe.pid === target.pid
    && probe.protocol === PROTOCOL_VERSION
    && (probe.state === undefined || probe.state === 'running');

  /**
   * `serial_status` 专用：先探活再报 running（§4.7 第四条）。
   *
   * 发现/拉起走与其它工具同一条 `ensureLink`，但回包前必须再从 `/health` 拿到 pid + protocol；
   * 拿不到就不报 running——即便 `host.status` 自己说 running，也不认。
   */
  async function ensureLiveLink() {
    const ensured = await ensureLink();
    if (ensured.ok !== true) return ensured;
    const first = await probeLive(ensured.url);
    if (liveOk(first, ensured)) return { ...ensured, probe: first };
    warn('[mcp] /health 没有给出 pid + protocol 的活证，serial_status 不报 running');
    link = null;
    const again = await discover();
    if (again !== null) {
      const probe = await probeLive(again.url);
      if (liveOk(probe, again)) {
        link = again;
        connectedOnce = true;
        return { ok: true, ...again, probe };
      }
    }
    return notRunning();
  }

  /**
   * 一次 `/rpc`。只有“连不上/回的不是契约信封”算连接失败（`unreachable`）；主机回了
   * `{ok:false,error}` 就是领域结果，原样交给 MCP 面映射，不触发拉起。
   */
  async function postRpc(target, action, params) {
    let response;
    try {
      response = await fetchImpl(`${target.url}${ENDPOINTS.RPC}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TOKEN_HEADER]: target.token },
        // §4.1 信封；`kind:'mcp'` 只用于分类，权限仍由令牌决定（K3）。
        body: JSON.stringify({ action, params, client: { kind: 'mcp', pid: process.pid } }),
      });
    } catch (error) {
      warn(`[mcp] /rpc 连不上：${errorMessage(error)}`);
      return { kind: 'unreachable' };
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (body !== null && typeof body === 'object' && typeof body.ok === 'boolean') {
      return { kind: 'response', result: body };
    }
    warn(`[mcp] /rpc 回了非契约信封（HTTP ${response.status}）`);
    return { kind: 'unreachable' };
  }

  return Object.freeze({
    /**
     * 一次工具调用 → 主机 `/rpc` 的 `{ok, value}` / `{ok:false, error}`（与主机信封同形）。
     * 参数校验不在这里：工具层已经用 `argumentProblem` 拒过，不落主机。
     *
     * @param {string} toolName
     * @param {Record<string, unknown>} [args]
     */
    async callTool(toolName, args = {}) {
      const request = rpcRequest(toolName, args);
      if (toolName === 'serial_status') {
        const live = await ensureLiveLink();
        if (live.ok !== true) return live;
        const outcome = await postRpc(live, request.action, request.params);
        if (outcome.kind === 'unreachable') return notRunning();
        if (outcome.result.ok !== true) return outcome.result;
        const value = outcome.result.value !== null && typeof outcome.result.value === 'object' ? outcome.result.value : {};
        // §4.7 结果映射：`{ok, host:{running}, sessions}`；running 由上面的 /health 探活担保。
        return {
          ok: true,
          value: { host: { running: true }, sessions: Array.isArray(value.sessions) ? value.sessions : [] },
        };
      }
      const ensured = await ensureLink();
      if (ensured.ok !== true) return ensured;
      const outcome = await postRpc(ensured, request.action, request.params);
      if (outcome.kind === 'response') return outcome.result;
      // 主机在拿连接之后死掉：清缓存，但绝不第二次拉起（R9）。
      link = null;
      return notRunning();
    },
    /** 供测试与诊断观察：这一次进程是否已经尝试过拉起。 */
    launched: () => launched,
  });
}

const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
const rpcError = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/**
 * 一条 JSON-RPC 消息 → 一条响应（通知返回 null）。stdio 协议部分逐行搬自 v0 的
 * `mcp-server:scripts/mcp-server.mjs`，只把适配层换成 `host.callTool`。
 *
 * @param {{ host: { callTool: Function } }} options
 */
export function createMcpServer({ host } = {}) {
  if (host === null || typeof host !== 'object' || typeof host.callTool !== 'function') {
    throw new TypeError('the MCP proxy needs a host link with callTool()');
  }

  async function callTool(id, params) {
    const args = params?.arguments ?? {};
    const tool = TOOLS.find((entry) => entry.name === params?.name);
    if (tool === undefined) return rpcError(id, -32602, `unknown tool ${String(params?.name)}`);
    const problem = argumentProblem(tool.inputSchema, args);
    if (problem !== null) {
      // 参数错在工具层直接拒，不落主机（§4.7 错误表最后一行）。
      return reply(id, mcpResult(failure('tool/invalid-arguments', `${tool.name}: ${problem}`), tool.name));
    }
    return reply(id, mcpResult(await host.callTool(tool.name, args), tool.name));
  }

  return async function handle(message) {
    if (message === null || typeof message !== 'object' || Array.isArray(message)) {
      return rpcError(null, -32600, 'invalid request');
    }
    const isRequest = Object.hasOwn(message, 'id');
    const { id, method, params } = message;
    if (typeof method !== 'string') return isRequest ? rpcError(id, -32600, 'invalid request: missing method') : null;
    switch (method) {
      case 'initialize':
        return reply(id, initializeResult(params));
      case 'ping':
        return isRequest ? reply(id, {}) : null;
      case 'tools/list':
        return reply(id, { tools: TOOLS });
      case 'tools/call':
        return callTool(id, params);
      default:
        // 通知类方法（initialized / cancelled / progress）一律静默吸收，未知请求才报错。
        return isRequest && !method.startsWith('notifications/') ? rpcError(id, -32601, `unknown method ${method}`) : null;
    }
  };
}

/**
 * stdio 传输：按行切 JSON-RPC 消息（MCP 的 stdio 是换行分隔，不是 Content-Length 分帧）。
 *
 * stdout 只允许承载协议消息；所有诊断都走 stderr，否则 agent 侧会解析失败。
 *
 * @param {{ host: object, input?: object, output?: object, stderr?: object }} options
 */
export function createStdioServer({
  host,
  input = process.stdin,
  output = process.stdout,
  stderr = process.stderr,
} = {}) {
  const handle = createMcpServer({ host });
  const diagnose = (message) => {
    try {
      stderr.write(`${message}\n`);
    } catch {
      // 诊断写不出去不能反过来打断协议。
    }
  };
  const inflight = new Set();
  const waiting = [];
  let ended = false;

  const send = (response) => {
    if (response !== null) output.write(`${JSON.stringify(response)}\n`);
  };
  const settleIfIdle = () => {
    if (ended && inflight.size === 0) for (const resolve of waiting.splice(0)) resolve();
  };
  const track = (id, task) => {
    inflight.add(task);
    task
      .then(send, (error) => send(rpcError(id ?? null, -32603, errorMessage(error))))
      .finally(() => {
        inflight.delete(task);
        settleIfIdle();
      });
  };

  let buffer = '';
  input.setEncoding('utf8');
  input.on('data', (chunk) => {
    buffer += chunk;
    for (let index = buffer.indexOf('\n'); index >= 0; index = buffer.indexOf('\n')) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line === '') continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        diagnose('[mcp] 收到一行不是 JSON，回 -32700');
        send(rpcError(null, -32700, 'parse error'));
        continue;
      }
      track(message?.id, Promise.resolve(handle(message)));
    }
  });
  // stdin 结束（被重定向成文件时就是 EOF）后先把在飞请求做完再退出，别截断响应。
  input.on('end', () => {
    ended = true;
    settleIfIdle();
  });

  return { handle, done: new Promise((resolve) => { waiting.push(resolve); settleIfIdle(); }) };
}

const invokedDirectly = process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  const server = createStdioServer({ host: createHostLink() });
  server.done.then(() => {
    process.exitCode = 0;
  }, (error) => {
    console.error(errorMessage(error));
    process.exitCode = 1;
  });
}
