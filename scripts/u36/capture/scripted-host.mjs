import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { ENDPOINTS } from '../../../host/protocol.js';

/**
 * 剧本主机：`/rpc`、`/events`、两条数据面流的**回放器**。
 *
 * 它只回答、不决定——每个用例自带一份剧本，这一层按剧本给信封。为什么需要它：U36 要的
 * 许多状态（改名 3s 无回执、退出超时、运行中崩溃）在真主机上要么要等 60 秒、要么要把
 * 进程杀掉，而截图脚本不该有"等待"以外的能力。真主机能演的那两条（P12 启动失败 /
 * P12 运行中崩溃）另走 `live-host.mjs`，不在这里假装。
 *
 * 动作名与端点从 `host/protocol.js` 取（G4），这里不抄字面量。
 */

/** 剧本里没写的动作：成功但什么都没有（免得替身比真主机更严格）。 */
const EMPTY = Object.freeze({ ok: true, value: {} });

export class ScriptedHost {
  #server = null;
  #sockets = new Set();
  #port = 0;
  #seq = 0;
  #baseSessions = [];
  #overrides = new Map();
  #calls = [];
  #listeners = new Map();
  #holdEvents = false;
  #streams = null;
  #script = {};
  #crashed = false;

  constructor() {
    this.token = 'u36-drive-token';
  }

  /** 主机是否已经"进程级消失"：崩溃之后订阅一律被拒（连 reset 都不发）。 */
  get crashed() {
    return this.#crashed;
  }

  get url() {
    return `http://127.0.0.1:${this.#port}`;
  }

  /** 收到的动作（截图记录里可以写清"这一张点了什么、问了主机什么"）。 */
  get calls() {
    return this.#calls.slice();
  }

  async start({ sessions = [], script = {}, holdEvents = false, streams = null } = {}) {
    this.#baseSessions = sessions;
    this.#script = script;
    this.#holdEvents = holdEvents;
    this.#streams = typeof streams === 'function' ? streams : null;
    const sockets = new WebSocketServer({ noServer: true });
    const server = createServer((request, response) => {
      if (request.url?.startsWith(ENDPOINTS.HEALTH) === true) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: true, pid: process.pid, state: 'running', protocol: 2 }));
        return;
      }
      if (request.url?.startsWith(ENDPOINTS.RPC) !== true) {
        response.writeHead(404);
        response.end('not found');
        return;
      }
      let raw = '';
      request.setEncoding('utf8');
      request.on('data', (chunk) => { raw += chunk; });
      request.on('end', () => {
        void this.#answer(raw, response);
      });
    });
    server.on('upgrade', (request, socket, head) => {
      if (request.url?.startsWith(ENDPOINTS.EVENTS) !== true && !request.url?.startsWith('/serialLog') && !request.url?.startsWith('/sshTerminal')) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(request, socket, head, (client) => {
        this.#sockets.add(client);
        client.on('close', () => this.#sockets.delete(client));
        // §4.5 规则 2：首帧恒为 sessions.reset（`holdEvents` 时故意不发，用来停在加载画面）。
        if (this.#holdEvents !== true) client.send(JSON.stringify(this.#resetFrame()));
      });
    });
    this.#server = server;
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    this.#port = server.address().port;
    return this;
  }

  async #answer(raw, response) {
    let body = {};
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    const action = String(body?.action ?? '');
    const params = body?.params !== null && typeof body?.params === 'object' ? body.params : {};
    this.#calls.push({ action, params });
    const handler = this.#script[action];
    let envelope = EMPTY;
    if (typeof handler === 'function') {
      const answer = await handler(params, this);
      if (answer !== null && typeof answer === 'object' && Number.isInteger(answer.delayMs)) {
        await new Promise((resolve) => { setTimeout(resolve, answer.delayMs); });
        envelope = answer.envelope ?? EMPTY;
      } else {
        envelope = answer ?? EMPTY;
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(envelope));
  }

  /** 直接给一份信封（主进程的 `u36:rpc` 用）。 */
  rpc(action, params) {
    this.#calls.push({ action, params });
    const handler = this.#script[action];
    return Promise.resolve(typeof handler === 'function' ? handler(params, this) : EMPTY)
      .then(async (answer) => {
        if (answer !== null && typeof answer === 'object' && Number.isInteger(answer.delayMs)) {
          await new Promise((resolve) => { setTimeout(resolve, answer.delayMs); });
          return answer.envelope ?? EMPTY;
        }
        return answer ?? EMPTY;
      });
  }

  /**
   * 数据面心跳：给某会话推一条无副作用的 `ping` 帧。
   *
   * 客户端只把任何帧当作"链路还活着"的证据（重置静默计时），不认识 `ping` 类型，
   * 不改状态也不重绘。长步骤/稳定等待期间用它避免把正常空闲误演成「数据流已中断」。
   */
  pingStream(sessionId) {
    this.#deliver(`u36:stream:${sessionId}`, JSON.stringify({ type: 'ping' }));
  }

  /** 订阅一条通道（主进程把帧转给渲染层）。 */
  subscribe(channel, listener) {
    // 崩溃之后没有"新连接"：不注册、也不发 reset。调用方按 close 处理这条连接。
    if (this.#crashed) return () => {};
    if (!this.#listeners.has(channel)) this.#listeners.set(channel, new Set());
    this.#listeners.get(channel).add(listener);
    if (channel === 'u36:events' && this.#holdEvents !== true) {
      // 首帧照 §4.5 规则 2：一条新连接的第一帧是 sessions.reset。
      listener(JSON.stringify(this.#resetFrame()));
      return () => this.#listeners.get(channel)?.delete(listener);
    }
    // 数据面（§4.8 每会话一条）：订阅即先发一帧快照，真主机就是这么做的。
    if (channel.startsWith('u36:stream:') && this.#streams !== null) {
      const sessionId = channel.slice('u36:stream:'.length);
      for (const frame of this.#streams(sessionId) ?? []) listener(JSON.stringify(frame));
    }
    return () => this.#listeners.get(channel)?.delete(listener);
  }

  #deliver(channel, message) {
    for (const listener of this.#listeners.get(channel) ?? []) listener(message);
  }

  #resetFrame() {
    this.#seq += 1;
    return {
      v: 1,
      seq: this.#seq,
      at: Date.now(),
      type: 'sessions.reset',
      data: { sessions: this.#projections(), projectKey: 'dsh-io-workbench', head: this.#seq },
    };
  }

  #projections() {
    return this.#baseSessions.map((row) => (this.#overrides.has(row.id) ? { ...row, ...this.#overrides.get(row.id) } : row));
  }

  /** 推一帧到 `/events`（形状按 §4.5，`data` 原样）。 */
  publish(type, data = {}) {
    this.#seq += 1;
    const frame = JSON.stringify({ v: 1, seq: this.#seq, at: Date.now(), type, data });
    this.#deliver('u36:events', frame);
    for (const client of this.#sockets) {
      if (client.readyState === 1) client.send(frame);
    }
    return frame;
  }

  /**
   * 让所有事件订阅**失联**（`/events` 的 close，以及数据面的 socket 断开）。
   *
   * 这是"主机那一侧没了"：客户端的重连退避、重试上限与崩溃判定照常跑，不伪造任何帧。
   * 数据面也必须断——否则壳会一直等一条永远不来的帧，崩溃态反而画不出来。
   */
  cutEvents() {
    for (const listener of this.#listeners.get('u36:events') ?? []) listener({ close: true, code: 1006 });
    for (const [channel, listeners] of this.#listeners) {
      if (!channel.startsWith('u36:stream:')) continue;
      for (const listener of listeners) listener({ close: true, code: 1006 });
    }
    for (const client of this.#sockets) client.terminate();
    this.#sockets.clear();
  }

  /** 改一份会话投影（下一帧起生效），并补一条 `session.state`。 */
  patchSession(id, patch) {
    this.#overrides.set(id, { ...(this.#overrides.get(id) ?? {}), ...patch });
    const row = this.#projections().find((entry) => entry.id === id);
    if (row !== undefined) this.publish('session.state', { session: row });
    return row;
  }

  /**
   * 主机进程级消失（运行中崩溃）：**连监听一起关**，之后的重连必然被拒。
   *
   * `cutEvents` 只掐现有连接，服务器还在，客户端下一次退避重连就会成功——那演不出
   * §11.8 的崩溃判定。这里把 server 也关掉，客户端的重连退避、重试上限、`crashed`
   * 判定全按真实那套跑。
   */
  async crash() {
    this.#crashed = true;
    for (const listener of this.#listeners.get('u36:events') ?? []) listener({ close: true, code: 1006 });
    for (const [channel, listeners] of this.#listeners) {
      if (!channel.startsWith('u36:stream:')) continue;
      for (const listener of listeners) listener({ close: true, code: 1006 });
    }
    for (const client of this.#sockets) client.terminate();
    this.#sockets.clear();
    const server = this.#server;
    this.#server = null;
    if (server === null) return;
    server.closeAllConnections?.();
    await new Promise((resolve) => { server.close(() => resolve()); });
  }

  /** 断开所有 `/events` 连接（= 主机那一侧没了；客户端的重连与崩溃判定照常跑）。 */
  dropEventSockets() {
    for (const client of this.#sockets) client.terminate();
    this.#sockets.clear();
  }

  async stop() {
    this.dropEventSockets();
    this.#listeners.clear();
    await new Promise((resolve) => {
      if (this.#server === null) {
        resolve();
        return;
      }
      this.#server.closeAllConnections?.();
      this.#server.close(() => resolve());
    });
    this.#server = null;
  }
}
