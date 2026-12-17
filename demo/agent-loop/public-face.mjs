/**
 * 演示用的真实公开面客户端：只走 HTTP（`/health`、`/client/register`、`/rpc`、`/mcp`）
 * 与 WS（`/events`）。不 import 动作分派器、不调用 `dispatchInternal()`。
 *
 * 所有请求/响应都留一份给 HTML 报告；令牌一律以 `<redacted>` 记录，绝不写进产物。
 */

import { WebSocket } from 'ws';
import { TOKEN_HEADER } from '../../host/protocol.js';

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function redactValue(value) {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value === null || typeof value !== 'object') return value;
  const copy = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = key === 'token' ? '<redacted>' : redactValue(entry);
  }
  return copy;
}

function parseMcpPayload(response) {
  const content = response?.result?.content;
  if (!Array.isArray(content) || content.length === 0) return null;
  const text = content[0]?.text;
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

/**
 * @param {{
 *   baseUrl: string,
 *   rootToken: string,
 *   projectKey: string,
 *   agent?: string,
 *   onLog?: (line: string) => void,
 * }} options
 */
export function createPublicFace({ baseUrl, rootToken, projectKey, agent = 'agent-loop-demo', onLog = () => {} }) {
  let projectToken = null;
  let nextExchangeId = 1;
  let nextJsonRpcId = 1;
  const exchanges = [];
  const events = [];
  let eventsSocket = null;
  let eventsClosePromise = null;

  const url = (pathname) => new URL(pathname, baseUrl).toString();

  function recordExchange(entry, rawResponse = undefined) {
    const exchange = {
      id: `x-${nextExchangeId++}`,
      at: Date.now(),
      ...entry,
      request: redactValue(entry.request),
      response: redactValue(entry.response),
    };
    // 未脱敏的原始响应只给调用方内部使用（例如登记令牌）；不可枚举，报告/JSON 序列化看不到它。
    Object.defineProperty(exchange, 'rawResponse', { value: clone(rawResponse), enumerable: false });
    exchanges.push(exchange);
    return exchange;
  }

  function announce(exchange) {
    const state = exchange.ok === true ? 'ok' : `FAIL(${exchange.errorCode ?? exchange.httpStatus})`;
    onLog(`[public] ${exchange.channel} ${exchange.target} → ${state} (${exchange.durationMs}ms)`);
  }

  async function postJson(pathname, body, { token, label, channel }) {
    const startedAt = Date.now();
    const headers = { 'content-type': 'application/json' };
    if (token !== undefined) headers[TOKEN_HEADER] = token;
    let httpStatus = null;
    let responseBody = null;
    let thrown = null;
    try {
      const response = await fetch(url(pathname), { method: 'POST', headers, body: JSON.stringify(body) });
      httpStatus = response.status;
      responseBody = await response.json();
    } catch (error) {
      thrown = error;
    }
    const durationMs = Date.now() - startedAt;
    if (thrown !== null) {
      return recordExchange({
        channel,
        target: label,
        httpStatus: null,
        durationMs,
        ok: false,
        errorCode: 'demo/http-failed',
        request: { method: 'POST', path: pathname, headers: { ...headers, [TOKEN_HEADER]: '<redacted>' }, body },
        response: { error: thrown.message },
      });
    }
    return recordExchange({
      channel,
      target: label,
      httpStatus,
      durationMs,
      request: { method: 'POST', path: pathname, headers: { ...headers, [TOKEN_HEADER]: '<redacted>' }, body },
      response: responseBody,
      ok: httpStatus >= 200 && httpStatus < 300,
    }, responseBody);
  }

  async function health() {
    const startedAt = Date.now();
    const response = await fetch(url('/health'));
    const body = await response.json();
    const exchange = recordExchange({
      channel: 'http',
      target: 'GET /health',
      httpStatus: response.status,
      durationMs: Date.now() - startedAt,
      ok: response.ok && body?.ok === true,
      request: { method: 'GET', path: '/health' },
      response: body,
    });
    announce(exchange);
    return exchange;
  }

  async function register() {
    const exchange = await postJson('/client/register', { kind: 'mcp', projectKey, agent }, {
      token: rootToken,
      label: 'POST /client/register',
      channel: 'http',
    });
    if (exchange.ok === true && typeof exchange.rawResponse?.token === 'string') {
      projectToken = exchange.rawResponse.token;
      exchange.response.token = '<redacted>';
    }
    if (projectToken === null) throw new Error(`注册 MCP 项目令牌失败：${JSON.stringify(exchange.response)}`);
    announce(exchange);
    return exchange;
  }

  async function mcp(method, params, label = `mcp:${method}`) {
    if (projectToken === null) throw new Error('MCP 项目令牌尚未注册');
    const body = { jsonrpc: '2.0', id: nextJsonRpcId++, method, ...(params === undefined ? {} : { params }) };
    const exchange = await postJson('/mcp', body, { token: projectToken, label, channel: 'mcp' });
    const protocolError = exchange.response?.error;
    exchange.ok = exchange.httpStatus === 200 && protocolError === undefined;
    exchange.errorCode = protocolError?.code ?? null;
    return exchange;
  }

  async function callTool(name, args) {
    const exchange = await mcp('tools/call', { name, arguments: args }, `mcp:${name}`);
    const response = exchange.response ?? {};
    const payload = parseMcpPayload(response);
    const isError = response?.result?.isError === true;
    exchange.toolName = name;
    exchange.toolIsError = isError;
    exchange.toolPayload = payload;
    exchange.ok = exchange.ok === true && isError !== true;
    exchange.errorCode = isError
      ? payload?.error?.code ?? payload?.code ?? 'tool/isError'
      : exchange.errorCode;
    if (isError) exchange.errorMessage = payload?.error?.message ?? payload?.message ?? null;
    announce(exchange);
    return exchange;
  }

  async function rpc(action, params = {}) {
    if (projectToken === null) throw new Error('MCP 项目令牌尚未注册');
    // 公开动作面：项目级 token + 与绑定项目一致的 projectKey 提示；`client.kind:'mcp'`
    // 让身份/能力与 MCP 面一致（不是直接调 dispatcher）。
    const body = {
      action,
      params: { ...params, projectKey },
      client: { kind: 'mcp', name: agent },
    };
    const exchange = await postJson('/rpc', body, { token: projectToken, label: `rpc:${action}`, channel: 'rpc' });
    exchange.ok = exchange.httpStatus === 200 && exchange.response?.ok === true;
    exchange.action = action;
    exchange.errorCode = exchange.ok === true ? null : exchange.response?.error?.code ?? 'host/internal';
    exchange.errorMessage = exchange.ok === true ? null : exchange.response?.error?.message ?? null;
    announce(exchange);
    return exchange;
  }

  /**
   * 订阅 `/events`（项目级 token）。首帧 `sessions.reset` 与后续事件都原样保存；
   * `waitFor` 只在限定时间内等某一帧，避免把演示挂死。
   */
  async function openEvents({ timeoutMs = 5000 } = {}) {
    if (projectToken === null) throw new Error('MCP 项目令牌尚未注册');
    const wsUrl = new URL('/events', baseUrl);
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    wsUrl.searchParams.set('token', projectToken);
    const socket = new WebSocket(wsUrl);
    eventsSocket = socket;
    socket.on('message', (data) => {
      let frame = null;
      try {
        frame = JSON.parse(data.toString('utf8'));
      } catch {
        frame = { type: 'unparseable', raw: data.toString('utf8') };
      }
      events.push({ receivedAt: Date.now(), ...frame });
    });
    const closed = new Promise((resolve) => {
      socket.once('close', resolve);
      socket.once('error', resolve);
    });
    eventsClosePromise = closed;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WS /events 连接超时')), timeoutMs);
      timer.unref?.();
      socket.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    return {
      frames: events,
      waitFor(predicate, waitMs = 5000) {
        return waitForFrame(predicate, waitMs);
      },
    };
  }

  async function waitForFrame(predicate, timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const found = events.find((frame) => predicate(frame));
      if (found !== undefined) return found;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return null;
  }

  async function closeEvents() {
    if (eventsSocket === null) return;
    try {
      eventsSocket.close();
    } catch {
      // 已经断开：无需再关。
    }
    await Promise.race([
      eventsClosePromise ?? Promise.resolve(),
      new Promise((resolve) => setTimeout(resolve, 1000)),
    ]);
    eventsSocket = null;
  }

  return {
    baseUrl,
    projectKey,
    agent,
    get projectToken() {
      return projectToken;
    },
    get exchanges() {
      return exchanges;
    },
    get events() {
      return events;
    },
    health,
    register,
    mcp,
    callTool,
    rpc,
    openEvents,
    waitForFrame,
    closeEvents,
    /** 报告用的公开面统计（不暴露令牌）。 */
    summary() {
      const byChannel = {};
      for (const exchange of exchanges) {
        byChannel[exchange.channel] = (byChannel[exchange.channel] ?? 0) + 1;
      }
      return {
        baseUrl,
        exchanges: exchanges.length,
        byChannel,
        failures: exchanges.filter((exchange) => exchange.ok !== true).map((exchange) => ({
          id: exchange.id,
          channel: exchange.channel,
          target: exchange.target,
          code: exchange.errorCode ?? null,
          expected: exchange.expected === true,
        })),
        eventFrames: events.length,
        eventTypes: [...new Set(events.map((frame) => frame.type))],
      };
    },
  };
}
